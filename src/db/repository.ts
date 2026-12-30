import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  CreateRecordingResult,
  DeleteRecordingResult,
  Platform,
  RecordingRow,
  UserRow,
  WebhookEventRow,
  WebhookEventType,
  WebhookStatus,
} from '../types.ts';

export class Repository {
  private db: SupabaseClient;

  constructor(db: SupabaseClient) {
    this.db = db;
  }

  async upsertUser(platform: Platform, platformUserId: string): Promise<UserRow> {
    const { data, error } = await this.db.rpc('upsert_user', {
      p_platform: platform,
      p_platform_user_id: platformUserId,
    });
    if (error || !data) throw new Error(`upsertUser failed: ${error?.message ?? 'no data'}`);
    return data as UserRow;
  }

  async enqueueWebhookEvent(params: {
    eventKey: string;
    platform: Platform;
    platformUserId: string;
    eventType: WebhookEventType;
    payloadMeta: Record<string, unknown>;
  }): Promise<{ inserted: boolean; id: string | null }> {
    const { data, error } = await this.db
      .from('webhook_events')
      .upsert(
        {
          event_key: params.eventKey,
          platform: params.platform,
          platform_user_id: params.platformUserId,
          event_type: params.eventType,
          payload_meta: params.payloadMeta,
        },
        { onConflict: 'event_key', ignoreDuplicates: true }
      )
      .select('id')
      .maybeSingle();

    if (error) throw new Error(`enqueueWebhookEvent failed: ${error.message}`);
    return { inserted: Boolean(data?.id), id: data?.id ?? null };
  }

  async claimPendingWebhookEvents(limit = 20, leaseSeconds = 120): Promise<WebhookEventRow[]> {
    const { data, error } = await this.db.rpc('claim_pending_webhook_events', {
      p_limit: limit,
      p_lease_seconds: leaseSeconds,
    });
    if (error) throw new Error(`claimPendingWebhookEvents failed: ${error.message}`);
    return (data ?? []) as WebhookEventRow[];
  }

  async completeWebhookEvent(
    eventId: string,
    leaseToken: string,
    status: WebhookStatus,
    errorCode?: string
  ): Promise<boolean> {
    const { data, error } = await this.db.rpc('complete_webhook_event', {
      p_event_id: eventId,
      p_lease_token: leaseToken,
      p_status: status,
      p_error_code: errorCode ?? null,
    });
    if (error) throw new Error(`completeWebhookEvent failed: ${error.message}`);
    return Boolean(data);
  }

  async createRecordingAtomic(params: {
    userId: string;
    sourceMid: string;
    origKey: string;
    replayKey: string;
    contentSha256: string;
    origMimeType: string;
    mimeType: string;
    sizeBytes: number;
    replaySizeBytes: number;
  }): Promise<CreateRecordingResult> {
    const { data, error } = await this.db.rpc('create_recording_atomic', {
      p_user_id: params.userId,
      p_source_mid: params.sourceMid,
      p_orig_key: params.origKey,
      p_replay_key: params.replayKey,
      p_content_sha256: params.contentSha256,
      p_orig_mime_type: params.origMimeType,
      p_mime_type: params.mimeType,
      p_size_bytes: params.sizeBytes,
      p_replay_size_bytes: params.replaySizeBytes,
    });
    if (error || !Array.isArray(data) || data.length === 0) {
      throw new Error(`createRecordingAtomic failed: ${error?.message ?? 'empty'}`);
    }
    return data[0] as CreateRecordingResult;
  }

  async getRecordingByCode(userId: string, code: string): Promise<RecordingRow | null> {
    const { data, error } = await this.db
      .from('recordings')
      .select('*')
      .eq('user_id', userId)
      .ilike('code', code.trim())
      .is('deleted_at', null)
      .maybeSingle();
    if (error) throw new Error(`getRecordingByCode failed: ${error.message}`);
    return (data as RecordingRow | null) ?? null;
  }

  async getRecordingForReplay(recordingId: string, userId: string): Promise<RecordingRow | null> {
    const { data, error } = await this.db
      .from('recordings')
      .select('*')
      .eq('id', recordingId)
      .eq('user_id', userId)
      .is('deleted_at', null)
      .maybeSingle();
    if (error) throw new Error(`getRecordingForReplay failed: ${error.message}`);
    return (data as RecordingRow | null) ?? null;
  }

  async listRecentRecordings(userId: string, limit = 5): Promise<RecordingRow[]> {
    const { data, error } = await this.db
      .from('recordings')
      .select('*')
      .eq('user_id', userId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw new Error(`listRecentRecordings failed: ${error.message}`);
    return (data ?? []) as RecordingRow[];
  }

  async deleteRecordingAtomic(userId: string, code: string): Promise<DeleteRecordingResult> {
    const { data, error } = await this.db.rpc('delete_recording_atomic', {
      p_user_id: userId,
      p_code: code.trim(),
    });
    if (error || !Array.isArray(data) || data.length === 0) {
      throw new Error(`deleteRecordingAtomic failed: ${error?.message ?? 'empty'}`);
    }
    return data[0] as DeleteRecordingResult;
  }

  async listAllActiveRecordingKeys(userId: string): Promise<{ orig_key: string; replay_key: string }[]> {
    const { data, error } = await this.db
      .from('recordings')
      .select('orig_key, replay_key')
      .eq('user_id', userId)
      .is('deleted_at', null);
    if (error) throw new Error(`listAllActiveRecordingKeys failed: ${error.message}`);
    return (data ?? []) as { orig_key: string; replay_key: string }[];
  }

  async deleteAllUserRecordings(userId: string): Promise<void> {
    const { error: recErr } = await this.db
      .from('recordings')
      .update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('user_id', userId)
      .is('deleted_at', null);
    if (recErr) throw new Error(`deleteAllUserRecordings failed: ${recErr.message}`);

    const { error: usrErr } = await this.db
      .from('users')
      .update({ recording_count: 0, storage_used_bytes: 0, updated_at: new Date().toISOString() })
      .eq('id', userId);
    if (usrErr) throw new Error(`resetUserCounters failed: ${usrErr.message}`);

    const { error: audErr } = await this.db.from('audit_events').insert({
      user_id: userId,
      action: 'delete_all',
      recording_code: null,
    });
    if (audErr) throw new Error(`audit delete_all failed: ${audErr.message}`);
  }

  async recordAuditEvent(userId: string, action: 'save' | 'replay' | 'delete' | 'delete_all', code?: string): Promise<void> {
    const { error } = await this.db.from('audit_events').insert({
      user_id: userId,
      action,
      recording_code: code ?? null,
    });
    if (error) throw new Error(`recordAuditEvent failed: ${error.message}`);
  }

  async checkRateLimit(rateKey: string, windowSeconds: number, maxRequests: number): Promise<boolean> {
    const { data, error } = await this.db.rpc('check_rate_limit', {
      p_rate_key: rateKey,
      p_window_seconds: windowSeconds,
      p_max_requests: maxRequests,
    });
    if (error) throw new Error(`checkRateLimit failed: ${error.message}`);
    return Boolean(data);
  }
}
