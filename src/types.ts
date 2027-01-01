export type Platform = 'instagram' | 'whatsapp';

export type WebhookStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'failed_expired';

export type WebhookEventType = 'audio' | 'command' | 'ignored';

export interface UserRow {
  id: string;
  platform: Platform;
  platform_user_id: string;
  display_label: string | null;
  next_recording_seq: number;
  storage_used_bytes: number;
  storage_quota_bytes: number;
  recording_count: number;
  max_recordings: number;
  recovery_lookup_id?: string | null;
  recovery_code_hash?: string | null;
  recovery_code_created_at?: string | null;
  created_at: string;
  updated_at: string;
}

export type RecoverAccountOutcome = 'recovered' | 'invalid_code' | 'same_account' | 'target_not_empty';

export interface RecordingRow {
  id: string;
  user_id: string;
  code: string;
  source_mid: string;
  orig_key: string;
  replay_key: string;
  content_sha256: string;
  orig_mime_type: string;
  mime_type: string;
  size_bytes: number;
  replay_size_bytes: number;
  duration_seconds: number | null;
  title: string | null;
  person_label: string | null;
  tags: string[];
  is_favorite: boolean;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WebhookEventRow {
  id: string;
  event_key: string;
  platform: Platform;
  platform_user_id: string;
  event_type: WebhookEventType;
  status: WebhookStatus;
  attempts: number;
  lease_token: string | null;
  lease_expires_at: string | null;
  payload_meta: Record<string, unknown>;
  error_code: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateRecordingResult {
  outcome:
    | 'created'
    | 'duplicate_mid'
    | 'duplicate_mid_deleted'
    | 'duplicate_hash'
    | 'quota_exceeded_bytes'
    | 'quota_exceeded_count'
    | 'user_not_found';
  recording_id: string | null;
  code: string | null;
}

export interface StorageDeletionRow {
  id: string;
  orig_key: string;
  replay_key: string;
  attempts: number;
}

export interface DeleteRecordingResult {
  deleted: boolean;
  orig_key: string | null;
  replay_key: string | null;
}

export interface IncomingAudioPayload {
  platform: Platform;
  igAccountId: string;
  senderId: string;
  mid: string;
  attachmentIndex: number;
  mediaUrl: string;
}

export interface IncomingCommandPayload {
  platform: Platform;
  igAccountId: string;
  senderId: string;
  mid: string;
  text: string;
  favoriteOutcome?: boolean;
  favoriteCode?: string;
}
