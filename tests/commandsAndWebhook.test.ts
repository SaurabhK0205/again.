import { createHmac } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { parseInstagramWebhook } from '../src/channels/instagram/webhook.ts';
import { CommandService } from '../src/services/commandService.ts';
import type { RecordingRow, UserRow } from '../src/types.ts';
import { signReplayToken } from '../src/utils/crypto.ts';

function makeUser(): UserRow {
  return {
    id: 'user-uuid-1',
    platform: 'instagram',
    platform_user_id: 'igsid-123',
    display_label: null,
    next_recording_seq: 2,
    storage_used_bytes: 30_000,
    storage_quota_bytes: 262_144_000,
    recording_count: 1,
    max_recordings: 500,
    created_at: '2026-12-30T10:00:00Z',
    updated_at: '2026-12-30T10:00:00Z',
  };
}

function makeRecording(overrides: Partial<RecordingRow> = {}): RecordingRow {
  return {
    id: 'rec-uuid-1',
    user_id: 'user-uuid-1',
    code: 'AG-0001',
    source_mid: 'mid-1:0',
    orig_key: 'v1/user-uuid-1/rec-uuid-1.orig.ogg',
    replay_key: 'v1/user-uuid-1/rec-uuid-1.replay.m4a',
    content_sha256: 'abc123',
    orig_mime_type: 'audio/ogg',
    mime_type: 'audio/mp4',
    size_bytes: 23445,
    replay_size_bytes: 70351,
    duration_seconds: null,
    title: null,
    person_label: null,
    tags: [],
    is_favorite: false,
    deleted_at: null,
    created_at: '2026-12-30T10:00:00Z',
    updated_at: '2026-12-30T10:00:00Z',
    ...overrides,
  };
}

describe('Instagram webhook parser', () => {
  it('parses multi-attachment audio and ignores echo messages', () => {
    const events = parseInstagramWebhook({
      object: 'instagram',
      entry: [
        {
          id: 'ig-bot-1',
          messaging: [
            { sender: { id: 'ig-bot-1' }, message: { mid: 'm-echo', is_echo: true, text: 'echo' } },
            {
              sender: { id: 'user-1' },
              message: {
                mid: 'm-audio',
                attachments: [
                  { type: 'audio', payload: { url: 'https://lookaside.fbsbx.com/a1' } },
                  { type: 'audio', payload: { url: 'https://lookaside.fbsbx.com/a2' } },
                ],
              },
            },
            { sender: { id: 'user-1' }, message: { mid: 'm-cmd', text: 'recent' } },
          ],
        },
      ],
    });

    expect(events).toHaveLength(3);
    expect(events[0]?.kind).toBe('audio');
    expect(events[1]?.kind).toBe('audio');
    if (events[1]?.kind === 'audio') expect(events[1].payload.attachmentIndex).toBe(1);
    expect(events[2]?.kind).toBe('command');
  });
});

describe('CommandService P0 commands', () => {
  it('handles recent, play, and 2-step delete confirmation', async () => {
    const sendTextReply = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const sendAudioReply = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const deleteObject = vi.fn().mockResolvedValue(undefined);
    const rec = makeRecording();

    const repo = {
      listRecentRecordings: vi.fn().mockResolvedValue([rec]),
      getRecordingByCode: vi.fn().mockResolvedValue(rec),
      recordAuditEvent: vi.fn().mockResolvedValue(undefined),
      deleteRecordingAtomic: vi.fn().mockResolvedValue({
        deleted: true,
        orig_key: rec.orig_key,
        replay_key: rec.replay_key,
      }),
    } as any;

    const svc = new CommandService(
      repo,
      { deleteObject } as any,
      { sendTextReply, sendAudioReply } as any,
      'signing-secret-v1',
      'https://again.example.com'
    );

    const user = makeUser();

    await svc.handleCommand(user, 'ig-bot-1', 'recent');
    expect(sendTextReply).toHaveBeenLastCalledWith('ig-bot-1', 'igsid-123', expect.stringContaining('AG-0001'));

    await svc.handleCommand(user, 'ig-bot-1', 'play AG-0001');
    expect(sendAudioReply).toHaveBeenCalledWith(
      'ig-bot-1',
      'igsid-123',
      expect.stringMatching(/^https:\/\/again\.example\.com\/media\/r\/v1\.v1\./)
    );

    await svc.handleCommand(user, 'ig-bot-1', 'delete AG-0001');
    expect(sendTextReply).toHaveBeenLastCalledWith(
      'ig-bot-1',
      'igsid-123',
      expect.stringContaining('confirm delete AG-0001')
    );

    await svc.handleCommand(user, 'ig-bot-1', 'confirm delete AG-0001');
    expect(deleteObject).toHaveBeenCalledWith(rec.orig_key);
    expect(deleteObject).toHaveBeenCalledWith(rec.replay_key);
    expect(sendTextReply).toHaveBeenLastCalledWith(
      'ig-bot-1',
      'igsid-123',
      'AG-0001 has been permanently deleted.'
    );
  });
});

describe('Hono app routes (webhook + /media/r/:token)', () => {
  it('enforces webhook signature, persists before 200, and revokes deleted recordings on replay', async () => {
    const rec = makeRecording();
    const repo = {
      checkRateLimit: vi.fn().mockResolvedValue(true),
      enqueueWebhookEvent: vi.fn().mockResolvedValue({ inserted: true, id: 'ev-1' }),
      getRecordingForReplay: vi.fn().mockResolvedValueOnce(rec).mockResolvedValueOnce(null),
    } as any;

    const storage = {
      getObject: vi.fn().mockResolvedValue(
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'content-length': '4' },
        })
      ),
      headObject: vi.fn(),
    } as any;

    const app = createApp({
      repo,
      storage,
      ingestion: { drainWebhookInbox: vi.fn().mockResolvedValue(undefined) } as any,
      metaAppSecret: 'app-secret',
      metaVerifyToken: 'verify-tok',
      defaultIgAccountId: 'ig-bot-1',
      signingSecretsByKid: { v1: 'signing-secret-v1' },
    });

    const badSigRes = await app.request('/api/instagram/webhook', {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=bad' },
      body: '{}',
    });
    expect(badSigRes.status).toBe(401);

    const body = JSON.stringify({
      object: 'instagram',
      entry: [{ id: 'ig-bot-1', messaging: [{ sender: { id: 'u1' }, message: { mid: 'm1', text: 'help' } }] }],
    });
    const sig = createHmac('sha256', 'app-secret').update(body).digest('hex');
    const okRes = await app.request('/api/instagram/webhook', {
      method: 'POST',
      headers: { 'x-hub-signature-256': `sha256=${sig}` },
      body,
    });
    expect(okRes.status).toBe(200);
    expect(repo.enqueueWebhookEvent).toHaveBeenCalledTimes(1);

    const token = signReplayToken(rec.id, rec.user_id, 'signing-secret-v1', 120, 'v1')!;
    const mediaOk = await app.request(`/media/r/${token}`);
    expect(mediaOk.status).toBe(200);
    expect(mediaOk.headers.get('cache-control')).toBe('private, no-store, max-age=0');

    const mediaDeleted = await app.request(`/media/r/${token}`);
    expect(mediaDeleted.status).toBe(404);
  });
});
