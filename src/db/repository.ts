import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  CreateRecordingResult,
  DeleteRecordingResult,
  Platform,
  RecoverAccountOutcome,
  RecordingRow,
  StorageDeletionRow,
  UserRow,
  WebhookEventRow,
  WebhookEventType,
  WebhookStatus,
} from '../types.ts';

export function buildIlikeContainsPattern(term: string): string {
  const escaped = term.trim().replace(/[\\%_]/g, (ch) => `\\${ch}`);
  return `%${escaped}%`;
}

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

  async getRecordingBySourceMid(userId: string, sourceMid: string): Promise<RecordingRow | null> {
    const { data, error } = await this.db
      .from('recordings')
      .select('*')
      .eq('user_id', userId)
      .eq('source_mid', sourceMid)
      .maybeSingle();
    if (error) throw new Error(`getRecordingBySourceMid failed: ${error.message}`);
    return (data as RecordingRow | null) ?? null;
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

  async renameRecording(userId: string, code: string, label: string): Promise<RecordingRow | null> {
    const { data, error } = await this.db
      .from('recordings')
      .update({ person_label: label.trim(), updated_at: new Date().toISOString() })
      .eq('user_id', userId)
      .ilike('code', code.trim())
      .is('deleted_at', null)
      .select('*')
      .maybeSingle();
    if (error) throw new Error(`renameRecording failed: ${error.message}`);
    return (data as RecordingRow | null) ?? null;
  }

  async toggleFavoriteEventAtomic(
    eventId: string | null,
    userId: string,
    code: string
  ): Promise<{ found: boolean; is_favorite: boolean; display_target: string | null }> {
    const { data, error } = await this.db.rpc('toggle_favorite_event_atomic', {
      p_event_id: eventId,
      p_user_id: userId,
      p_code: code.trim(),
    });
    if (error || !Array.isArray(data) || data.length === 0) {
      throw new Error(`toggleFavoriteEventAtomic failed: ${error?.message ?? 'empty'}`);
    }
    return data[0] as { found: boolean; is_favorite: boolean; display_target: string | null };
  }

  async toggleFavorite(userId: string, code: string): Promise<{ found: boolean; is_favorite: boolean }> {
    const { data, error } = await this.db.rpc('toggle_favorite_atomic', {
      p_user_id: userId,
      p_code: code.trim(),
    });
    if (error || !Array.isArray(data) || data.length === 0) {
      throw new Error(`toggleFavorite failed: ${error?.message ?? 'empty'}`);
    }
    return data[0] as { found: boolean; is_favorite: boolean };
  }

  async findRecordingsByLabel(userId: string, label: string, limit = 10): Promise<RecordingRow[]> {
    const { data, error } = await this.db.rpc('find_recordings_by_label', {
      p_user_id: userId,
      p_label: label.trim(),
      p_limit: limit,
    });
    if (error) throw new Error(`findRecordingsByLabel failed: ${error.message}`);
    return (data ?? []) as RecordingRow[];
  }

  async searchRecordings(userId: string, term: string, limit = 10): Promise<RecordingRow[]> {
    const { data, error } = await this.db.rpc('search_recordings', {
      p_user_id: userId,
      p_term: term.trim(),
      p_limit: limit,
    });
    if (error) throw new Error(`searchRecordings failed: ${error.message}`);
    return (data ?? []) as RecordingRow[];
  }

  async listAllActiveRecordings(userId: string, limit = 500): Promise<RecordingRow[]> {
    const { data, error } = await this.db
      .from('recordings')
      .select('*')
      .eq('user_id', userId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw new Error(`listAllActiveRecordings failed: ${error.message}`);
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

  async deleteAllRecordingsAtomic(userId: string, beforeIso: string): Promise<void> {
    const { error } = await this.db.rpc('delete_all_recordings_atomic', {
      p_user_id: userId,
      p_before_ts: beforeIso,
    });
    if (error) throw new Error(`deleteAllRecordingsAtomic failed: ${error.message}`);
  }

  async enqueueStorageDeletion(origKey: string, replayKey: string): Promise<void> {
    const { error } = await this.db.from('storage_deletions').insert({
      orig_key: origKey,
      replay_key: replayKey,
    });
    if (error) throw new Error(`enqueueStorageDeletion failed: ${error.message}`);
  }

  async listPendingStorageDeletions(limit = 20): Promise<StorageDeletionRow[]> {
    const { data, error } = await this.db
      .from('storage_deletions')
      .select('id, orig_key, replay_key, attempts')
      .order('attempts', { ascending: true })
      .order('created_at', { ascending: true })
      .limit(limit);
    if (error) throw new Error(`listPendingStorageDeletions failed: ${error.message}`);
    return (data ?? []) as StorageDeletionRow[];
  }

  async completeStorageDeletion(id: string): Promise<void> {
    const { error } = await this.db.from('storage_deletions').delete().eq('id', id);
    if (error) throw new Error(`completeStorageDeletion failed: ${error.message}`);
  }

  async markStorageDeletionFailed(id: string, attempts: number, lastError: string): Promise<void> {
    const { error } = await this.db
      .from('storage_deletions')
      .update({ attempts: attempts + 1, last_error: lastError.slice(0, 120) })
      .eq('id', id);
    if (error) throw new Error(`markStorageDeletionFailed failed: ${error.message}`);
  }

  async recordAuditEvent(
    userId: string,
    action: 'save' | 'replay' | 'delete' | 'delete_all' | 'export' | 'recovery_generated' | 'recover',
    code?: string
  ): Promise<void> {
    const { error } = await this.db.from('audit_events').insert({
      user_id: userId,
      action,
      recording_code: code ?? null,
    });
    if (error) throw new Error(`recordAuditEvent failed: ${error.message}`);
  }

  async saveWebhookCommandMeta(eventId: string, patch: Record<string, unknown>): Promise<void> {
    const { data, error: readErr } = await this.db
      .from('webhook_events')
      .select('payload_meta')
      .eq('id', eventId)
      .maybeSingle();
    if (readErr) throw new Error(`saveWebhookCommandMeta read failed: ${readErr.message}`);
    const existing = ((data as { payload_meta?: Record<string, unknown> } | null)?.payload_meta ?? {}) as Record<
      string,
      unknown
    >;
    const { error } = await this.db
      .from('webhook_events')
      .update({ payload_meta: { ...existing, ...patch }, updated_at: new Date().toISOString() })
      .eq('id', eventId);
    if (error) throw new Error(`saveWebhookCommandMeta failed: ${error.message}`);
  }

  async setRecoveryCodeAtomic(userId: string, lookupId: string, hash: string): Promise<boolean> {
    const { data, error } = await this.db.rpc('set_recovery_code_atomic', {
      p_user_id: userId,
      p_lookup_id: lookupId,
      p_hash: hash,
    });
    if (error) throw new Error(`setRecoveryCodeAtomic failed: ${error.message}`);
    return Boolean(data);
  }

  async getUserByRecoveryLookupId(lookupId: string): Promise<UserRow | null> {
    const { data, error } = await this.db
      .from('users')
      .select('*')
      .eq('recovery_lookup_id', lookupId)
      .maybeSingle();
    if (error) throw new Error(`getUserByRecoveryLookupId failed: ${error.message}`);
    return (data as UserRow | null) ?? null;
  }

  async recoverAccountAtomic(
    newUserId: string,
    newPlatform: Platform,
    newPlatformUserId: string,
    lookupId: string,
    expectedHash: string
  ): Promise<RecoverAccountOutcome> {
    const { data, error } = await this.db.rpc('recover_account_atomic', {
      p_new_user_id: newUserId,
      p_new_platform: newPlatform,
      p_new_platform_user_id: newPlatformUserId,
      p_lookup_id: lookupId,
      p_expected_hash: expectedHash,
    });
    if (error) throw new Error(`recoverAccountAtomic failed: ${error.message}`);
    return data as RecoverAccountOutcome;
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
