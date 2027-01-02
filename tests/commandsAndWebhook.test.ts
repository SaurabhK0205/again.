import { createHmac } from 'node:crypto';
import { strFromU8, unzipSync } from 'fflate';
import { describe, it, expect, vi } from 'vitest';

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn().mockResolvedValue([{ address: '157.240.22.35', family: 4 }]),
}));
import { createApp } from '../src/app.ts';
import { parseInstagramWebhook } from '../src/channels/instagram/webhook.ts';
import { CommandService } from '../src/services/commandService.ts';
import { IngestionService } from '../src/services/ingestionService.ts';
import type { RecordingRow, UserRow } from '../src/types.ts';
import { generateRecoveryCode, signExportToken, signReplayToken, verifyReplayToken } from '../src/utils/crypto.ts';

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
      deleteAllRecordingsAtomic: vi.fn().mockResolvedValue(1),
      listPendingStorageDeletions: vi
        .fn()
        .mockResolvedValueOnce([
          {
            id: 'del-1',
            orig_key: rec.orig_key,
            replay_key: rec.replay_key,
            attempts: 0,
            last_error: null,
            created_at: '2026-12-30T10:00:00Z',
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'del-2',
            orig_key: rec.orig_key,
            replay_key: rec.replay_key,
            attempts: 0,
            last_error: null,
            created_at: '2026-12-30T10:00:00Z',
          },
        ]),
      completeStorageDeletion: vi.fn().mockResolvedValue(undefined),
      markStorageDeletionFailed: vi.fn().mockResolvedValue(undefined),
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
    expect(repo.completeStorageDeletion).toHaveBeenCalledWith('del-1');
    expect(sendTextReply).toHaveBeenLastCalledWith(
      'ig-bot-1',
      'igsid-123',
      'AG-0001 has been permanently deleted.'
    );

    await svc.handleCommand(user, 'ig-bot-1', 'confirm delete all', '2026-12-30T10:05:00Z');
    expect(repo.deleteAllRecordingsAtomic).toHaveBeenCalledWith(user.id, '2026-12-30T10:05:00Z');
    expect(repo.completeStorageDeletion).toHaveBeenCalledWith('del-2');
    expect(sendTextReply).toHaveBeenLastCalledWith(
      'ig-bot-1',
      'igsid-123',
      'All your saved recordings have been permanently deleted.'
    );
  });

  it('uses pending-cleanup wording and passes row.attempts once when B2 delete fails', async () => {
    const rec = makeRecording();
    const sendTextReply = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const deleteObject = vi.fn().mockRejectedValue(new Error('b2 timeout'));
    const repo = {
      deleteRecordingAtomic: vi.fn().mockResolvedValue({
        deleted: true,
        orig_key: rec.orig_key,
        replay_key: rec.replay_key,
      }),
      listPendingStorageDeletions: vi.fn().mockResolvedValue([
        {
          id: 'del-fail',
          orig_key: rec.orig_key,
          replay_key: rec.replay_key,
          attempts: 2,
          last_error: null,
          created_at: '2026-12-30T10:00:00Z',
        },
      ]),
      completeStorageDeletion: vi.fn(),
      markStorageDeletionFailed: vi.fn().mockResolvedValue(undefined),
    } as any;

    const svc = new CommandService(
      repo,
      { deleteObject } as any,
      { sendTextReply, sendAudioReply: vi.fn() } as any,
      'signing-secret-v1',
      'https://again.example.com'
    );

    await svc.handleCommand(makeUser(), 'ig-bot-1', 'confirm delete AG-0001');
    expect(repo.markStorageDeletionFailed).toHaveBeenCalledWith('del-fail', 2, 'b2 timeout');
    expect(sendTextReply).toHaveBeenLastCalledWith(
      'ig-bot-1',
      'igsid-123',
      'AG-0001 has been removed from your vault. Storage cleanup is queued.'
    );
  });

  it('reports permanent deletion when an exact batch of 20 rows drains with 0 remaining', async () => {
    const sendTextReply = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const deleteObject = vi.fn().mockResolvedValue(undefined);
    const twentyRows = Array.from({ length: 20 }, (_, idx) => ({
      id: `del-${idx}`,
      orig_key: `v1/u/r-${idx}.orig.m4a`,
      replay_key: `v1/u/r-${idx}.orig.m4a`,
      attempts: 0,
      last_error: null,
      created_at: '2026-12-30T10:00:00Z',
    }));
    const repo = {
      deleteAllRecordingsAtomic: vi.fn().mockResolvedValue(20),
      listPendingStorageDeletions: vi.fn().mockResolvedValueOnce(twentyRows).mockResolvedValueOnce([]),
      completeStorageDeletion: vi.fn().mockResolvedValue(undefined),
      markStorageDeletionFailed: vi.fn(),
    } as any;

    const svc = new CommandService(
      repo,
      { deleteObject } as any,
      { sendTextReply, sendAudioReply: vi.fn() } as any,
      'signing-secret-v1',
      'https://again.example.com'
    );

    await svc.handleCommand(makeUser(), 'ig-bot-1', 'confirm delete all', '2026-12-30T10:05:00Z');
    expect(deleteObject).toHaveBeenCalledTimes(20);
    expect(repo.listPendingStorageDeletions).toHaveBeenCalledTimes(2);
    expect(sendTextReply).toHaveBeenLastCalledWith(
      'ig-bot-1',
      'igsid-123',
      'All your saved recordings have been permanently deleted.'
    );
  });

  it('handles P1 rename, favorite, search, label playback, and export commands', async () => {
    const rec1 = makeRecording({ id: 'r1', code: 'AG-0001', person_label: 'Mom', is_favorite: false });
    const rec2 = makeRecording({ id: 'r2', code: 'AG-0002', person_label: 'Mom', is_favorite: true });
    const sendTextReply = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const sendAudioReply = vi.fn().mockResolvedValue({ ok: true, status: 200 });

    const repo = {
      renameRecording: vi.fn().mockResolvedValue(rec1),
      toggleFavoriteEventAtomic: vi
        .fn()
        .mockResolvedValue({ found: true, is_favorite: true, display_target: 'Mom (AG-0001)' }),
      searchRecordings: vi.fn().mockResolvedValue([rec2, rec1]),
      findRecordingsByLabel: vi
        .fn()
        .mockResolvedValueOnce([rec2, rec1]) // play mom -> multiple matches
        .mockResolvedValueOnce([rec2, rec1]) // play mom latest -> sends rec2
        .mockResolvedValueOnce([rec2, rec1]), // play mom all -> sends rec2 and rec1
      listAllActiveRecordings: vi.fn().mockResolvedValue([rec2, rec1]),
      recordAuditEvent: vi.fn().mockResolvedValue(undefined),
    } as any;

    const svc = new CommandService(
      repo,
      {} as any,
      { sendTextReply, sendAudioReply } as any,
      'signing-secret-v1',
      'https://again.example.com'
    );
    const user = makeUser();

    await svc.handleCommand(user, 'ig-bot-1', 'rename AG-0001 Mom');
    expect(repo.renameRecording).toHaveBeenCalledWith(user.id, 'AG-0001', 'Mom');
    expect(sendTextReply).toHaveBeenLastCalledWith('ig-bot-1', 'igsid-123', 'Updated AG-0001 to "Mom".');

    await svc.handleCommand(user, 'ig-bot-1', 'favorite AG-0001');
    expect(sendTextReply).toHaveBeenLastCalledWith('ig-bot-1', 'igsid-123', 'Mom (AG-0001) added to favorites.');

    await svc.handleCommand(user, 'ig-bot-1', 'search mom');
    expect(sendTextReply).toHaveBeenLastCalledWith(
      'ig-bot-1',
      'igsid-123',
      expect.stringContaining('AG-0002: Mom (2026-12-30) [fav]')
    );

    await svc.handleCommand(user, 'ig-bot-1', 'play mom');
    expect(sendTextReply).toHaveBeenLastCalledWith(
      'ig-bot-1',
      'igsid-123',
      expect.stringContaining('Found 2 clips for "mom":')
    );

    await svc.handleCommand(user, 'ig-bot-1', 'play mom latest');
    expect(sendAudioReply).toHaveBeenCalledTimes(1);

    await svc.handleCommand(user, 'ig-bot-1', 'play mom all');
    expect(sendAudioReply).toHaveBeenCalledTimes(3);

    await svc.handleCommand(user, 'ig-bot-1', 'export');
    expect(repo.recordAuditEvent).toHaveBeenCalledWith(user.id, 'export');
    expect(sendTextReply).toHaveBeenLastCalledWith(
      'ig-bot-1',
      'igsid-123',
      expect.stringMatching(/^Your archive is ready \(expires in 15 minutes\): https:\/\/again\.example\.com\/export\/v1\.v1\./)
    );
  });

  it('chunks long search results, keeps favorite idempotent on retry, and counts actual audio sends', async () => {
    const longLabel = 'A'.repeat(80);
    const tenClips = Array.from({ length: 10 }, (_, i) =>
      makeRecording({
        id: `r-${i}`,
        code: `AG-${String(i + 1).padStart(4, '0')}`,
        person_label: longLabel,
        is_favorite: true,
      })
    );
    const sendTextReply = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const sendAudioReply = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: false, status: 400 })
      .mockResolvedValueOnce({ ok: false, status: 400 })
      .mockResolvedValueOnce({ ok: false, status: 400 })
      .mockResolvedValueOnce({ ok: true, status: 200 });

    const repo = {
      searchRecordings: vi.fn().mockResolvedValue(tenClips),
      toggleFavoriteEventAtomic: vi.fn(),
      findRecordingsByLabel: vi.fn().mockResolvedValue(tenClips.slice(0, 6)),
      recordAuditEvent: vi.fn().mockResolvedValue(undefined),
    } as any;

    const svc = new CommandService(
      repo,
      {} as any,
      { sendTextReply, sendAudioReply } as any,
      'signing-secret-v1',
      'https://again.example.com'
    );
    const user = makeUser();

    await svc.handleCommand(user, 'ig-bot-1', 'search A');
    expect(sendTextReply).toHaveBeenCalledTimes(2);
    expect(sendTextReply.mock.calls[0]?.[2].length).toBeLessThanOrEqual(900);
    expect(sendTextReply.mock.calls[1]?.[2]).toContain('AG-0010');

    // Legacy outcome-only cachedFavoriteOutcome without cachedFavoriteCode must still be honored
    await svc.handleCommand(user, 'ig-bot-1', 'favorite AG-0001', undefined, 'ev-fav', true);
    expect(repo.toggleFavoriteEventAtomic).not.toHaveBeenCalled();
    expect(sendTextReply).toHaveBeenLastCalledWith('ig-bot-1', 'igsid-123', 'AG-0001 added to favorites.');

    await svc.handleCommand(user, 'ig-bot-1', 'play A all');
    expect(sendTextReply).toHaveBeenLastCalledWith(
      'ig-bot-1',
      'igsid-123',
      'Sent 2 of 6 clips for "A". Use "search A" to list all.'
    );
  });

  it('supports case-insensitive commands, UK favourite spelling, preserved internal spaces, and favorite by label', async () => {
    const rec = makeRecording({ id: 'r1', code: 'AG-0002', person_label: 'Mom  Dad' });
    const sendTextReply = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const repo = {
      findRecordingsByLabel: vi.fn().mockResolvedValue([rec]),
      toggleFavoriteEventAtomic: vi
        .fn()
        .mockResolvedValueOnce({ found: true, is_favorite: true, display_target: 'Mom  Dad (AG-0002)' })
        .mockResolvedValueOnce({ found: true, is_favorite: false, display_target: 'Mom  Dad (AG-0002)' }),
    } as any;

    const svc = new CommandService(
      repo,
      {} as any,
      { sendTextReply, sendAudioReply: vi.fn() } as any,
      'signing-secret-v1',
      'https://again.example.com'
    );
    const user = makeUser();

    await svc.handleCommand(user, 'ig-bot-1', '  Favorite Mom  Dad ', undefined, 'ev-1');
    expect(repo.findRecordingsByLabel).toHaveBeenCalledWith(user.id, 'Mom  Dad', 10);
    expect(repo.toggleFavoriteEventAtomic).toHaveBeenCalledWith('ev-1', user.id, 'AG-0002');
    expect(sendTextReply).toHaveBeenLastCalledWith('ig-bot-1', 'igsid-123', 'Mom  Dad (AG-0002) added to favorites.');

    await svc.handleCommand(user, 'ig-bot-1', 'favourite ag-0002', undefined, 'ev-2');
    expect(repo.toggleFavoriteEventAtomic).toHaveBeenLastCalledWith('ev-2', user.id, 'AG-0002');
    expect(sendTextReply).toHaveBeenLastCalledWith('ig-bot-1', 'igsid-123', 'Mom  Dad (AG-0002) removed from favorites.');
  });

  it('generates and verifies P2 account recovery codes with rate limiting', async () => {
    const { fullCode, lookupId, storedHash } = generateRecoveryCode();
    const oldUser = { ...makeUser(), id: 'old-user-uuid', recovery_lookup_id: lookupId, recovery_code_hash: storedHash };
    const newUser = { ...makeUser(), id: 'new-user-uuid', platform_user_id: 'igsid-new' };
    const sendTextReply = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const repo = {
      setRecoveryCodeAtomic: vi.fn().mockResolvedValue(true),
      checkRateLimit: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
      getUserByRecoveryLookupId: vi.fn().mockResolvedValue(oldUser),
      recoverAccountAtomic: vi.fn().mockResolvedValue('recovered'),
    } as any;

    const svc = new CommandService(
      repo,
      {} as any,
      { sendTextReply, sendAudioReply: vi.fn() } as any,
      'signing-secret-v1',
      'https://again.example.com'
    );

    await svc.handleCommand(oldUser, 'ig-bot-1', 'recovery');
    expect(repo.setRecoveryCodeAtomic).toHaveBeenCalledWith('old-user-uuid', expect.any(String), expect.stringMatching(/^v1\$/));
    expect(sendTextReply).toHaveBeenLastCalledWith('ig-bot-1', 'igsid-123', expect.stringContaining('Recovery code: AG-REC-'));

    await svc.handleCommand(newUser, 'ig-bot-1', `recover ${fullCode}`);
    expect(repo.recoverAccountAtomic).toHaveBeenCalledWith(
      'new-user-uuid',
      'instagram',
      'igsid-new',
      lookupId,
      storedHash
    );
    expect(sendTextReply).toHaveBeenLastCalledWith(
      'ig-bot-1',
      'igsid-new',
      expect.stringContaining('transferred to this account')
    );

    await svc.handleCommand(newUser, 'ig-bot-1', `recover ${fullCode}`);
    expect(sendTextReply).toHaveBeenLastCalledWith(
      'ig-bot-1',
      'igsid-new',
      expect.stringContaining('Too many recovery attempts')
    );
  });

  it('suppresses unknown-command fallback replies when DB rate limit is exceeded', async () => {
    const sendTextReply = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const repo = {
      checkRateLimit: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
    } as any;
    const svc = new CommandService(
      repo,
      {} as any,
      { sendTextReply, sendAudioReply: vi.fn() } as any,
      'signing-secret-v1',
      'https://again.example.com'
    );
    const user = makeUser();

    await svc.handleCommand(user, 'ig-bot-1', 'hello bot');
    expect(sendTextReply).toHaveBeenCalledTimes(1);

    await svc.handleCommand(user, 'ig-bot-1', 'hello bot again');
    expect(sendTextReply).toHaveBeenCalledTimes(1);
    expect(repo.checkRateLimit).toHaveBeenCalledWith(`unknown_cmd:${user.id}`, 60, 2);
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
      getObject: vi.fn().mockResolvedValueOnce(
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

    const oversizedRes = await app.request('/api/instagram/webhook', {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=bad' },
      body: 'x'.repeat(1024 * 1024 + 10),
    });
    expect(oversizedRes.status).toBe(413);

    const mediaDeleted = await app.request(`/media/r/${token}`);
    expect(mediaDeleted.status).toBe(404);
  });

  it('returns 502 when B2 upstream returns a non-2xx status', async () => {
    const rec = makeRecording();
    const repo = {
      getRecordingForReplay: vi.fn().mockResolvedValue(rec),
    } as any;
    const storage = {
      getObject: vi.fn().mockResolvedValue(new Response('Upstream Error', { status: 503 })),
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

    const token = signReplayToken(rec.id, rec.user_id, 'signing-secret-v1', 120, 'v1')!;
    const mediaErr = await app.request(`/media/r/${token}`);
    expect(mediaErr.status).toBe(502);
  });

  it('serves authenticated ZIP export at /export/:token containing original audio and metadata.json', async () => {
    const rec = makeRecording({ person_label: 'Mom', size_bytes: 4, replay_size_bytes: 8 });
    const repo = {
      listAllActiveRecordings: vi.fn().mockResolvedValue([rec]),
    } as any;
    const storage = {
      getObject: vi.fn().mockResolvedValue(new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), { status: 200 })),
    } as any;
    const app = createApp({
      repo,
      storage,
      ingestion: { drainWebhookInbox: vi.fn().mockResolvedValue(undefined) } as any,
      metaAppSecret: 'app-secret',
      metaVerifyToken: 'verify-tok',
      defaultIgAccountId: 'ig-bot-1',
      signingSecretsByKid: { v2: 'signing-secret-v2' },
      publicBaseUrl: 'https://again.example.com',
    });

    const replayToken = signReplayToken(rec.id, rec.user_id, 'signing-secret-v2', 120, 'v2')!;
    const wrongAud = await app.request(`/export/${replayToken}`);
    expect(wrongAud.status).toBe(401);

    const exportToken = signExportToken(rec.user_id, 'signing-secret-v2', 900, 'v2')!;
    const res = await app.request(`/export/${exportToken}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0');

    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(files['AG-0001-Mom.ogg']).toEqual(new Uint8Array([0x4f, 0x67, 0x67, 0x53]));
    const meta = JSON.parse(strFromU8(files['metadata.json']!)) as { count: number; recordings: Array<{ file: string }> };
    expect(meta.count).toBe(1);
    expect(meta.recordings[0]?.file).toBe('AG-0001-Mom.ogg');
  });

  it('completes ZIP export cleanly for a slow consumer reading multi-chunk B2 streams', async () => {
    const rec = makeRecording({ person_label: 'Mom', size_bytes: 4, replay_size_bytes: 8 });
    const repo = {
      listAllActiveRecordings: vi.fn().mockResolvedValue([rec]),
    } as any;
    const multiChunkStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0x4f, 0x67]));
        controller.enqueue(new Uint8Array([0x67, 0x53]));
        controller.close();
      },
    });
    const storage = {
      getObject: vi.fn().mockResolvedValue(new Response(multiChunkStream, { status: 200 })),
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

    const exportToken = signExportToken(rec.user_id, 'signing-secret-v1', 900, 'v1')!;
    const res = await app.request(`/export/${exportToken}`);
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    const out: Uint8Array[] = [];
    while (true) {
      await new Promise((r) => setTimeout(r, 15));
      const { done, value } = await reader.read();
      if (done) break;
      if (value) out.push(value);
    }
    const combined = Buffer.concat(out.map((c) => Buffer.from(c)));
    const files = unzipSync(new Uint8Array(combined));
    expect(files['AG-0001-Mom.ogg']).toEqual(new Uint8Array([0x4f, 0x67, 0x67, 0x53]));
  });

  it('serves P2 privacy, terms, and data-deletion pages', async () => {
    const app = createApp({
      repo: {} as any,
      storage: {} as any,
      ingestion: { drainWebhookInbox: vi.fn().mockResolvedValue(undefined) } as any,
      metaAppSecret: 'app-secret',
      metaVerifyToken: 'verify-tok',
      defaultIgAccountId: 'ig-bot-1',
      signingSecretsByKid: { v1: 'signing-secret-v1' },
    });

    for (const path of ['/privacy', '/terms', '/data-deletion']) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      if (path === '/privacy') {
        expect(await res.text()).toContain('not end-to-end encrypted');
      }
    }
  });
});

describe('IngestionService recovery & quota handling', () => {
  it('does not delete B2 objects if sendTextReply fails after DB commit and sends confirmation on duplicate_mid retry', async () => {
    const m4aBytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0]);
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation(
      async () =>
        new Response(m4aBytes, {
          status: 200,
          headers: { 'content-type': 'audio/mp4' },
        })
    ) as any;

    try {
      const user = makeUser();
      const deleteObject = vi.fn().mockResolvedValue(undefined);
      const putObject = vi.fn().mockResolvedValue(undefined);
      const sendTextReply = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 500 })
        .mockResolvedValueOnce({ ok: true, status: 200 })
        .mockResolvedValueOnce({ ok: true, status: 200 });

      const repo = {
        upsertUser: vi.fn().mockResolvedValue(user),
        getRecordingBySourceMid: vi.fn().mockResolvedValue(null),
        enqueueStorageDeletion: vi.fn().mockResolvedValue(undefined),
        claimPendingWebhookEvents: vi
          .fn()
          .mockResolvedValueOnce([
            {
              id: 'ev-1',
              lease_token: 'lease-1',
              event_type: 'audio',
              attempts: 1,
              created_at: '2026-12-30T10:00:00Z',
              payload_meta: {
                platform: 'instagram',
                igAccountId: 'ig-bot-1',
                senderId: 'igsid-123',
                mid: 'mid-1',
                attachmentIndex: 0,
                mediaUrl: 'https://lookaside.fbsbx.com/a1',
              },
            },
          ])
          .mockResolvedValueOnce([
            {
              id: 'ev-1',
              lease_token: 'lease-2',
              event_type: 'audio',
              attempts: 2,
              created_at: '2026-12-30T10:00:00Z',
              payload_meta: {
                platform: 'instagram',
                igAccountId: 'ig-bot-1',
                senderId: 'igsid-123',
                mid: 'mid-1',
                attachmentIndex: 0,
                mediaUrl: 'https://lookaside.fbsbx.com/a1',
              },
            },
          ])
          .mockResolvedValueOnce([
            {
              id: 'ev-2',
              lease_token: 'lease-3',
              event_type: 'audio',
              attempts: 1,
              created_at: '2026-12-30T10:01:00Z',
              payload_meta: {
                platform: 'instagram',
                igAccountId: 'ig-bot-1',
                senderId: 'igsid-123',
                mid: 'mid-2',
                attachmentIndex: 0,
                mediaUrl: 'https://lookaside.fbsbx.com/a2',
              },
            },
          ]),
        createRecordingAtomic: vi
          .fn()
          .mockResolvedValueOnce({ outcome: 'created', code: 'AG-0002' })
          .mockResolvedValueOnce({ outcome: 'duplicate_mid', code: 'AG-0002' })
          .mockResolvedValueOnce({ outcome: 'quota_exceeded_count', code: null })
          .mockResolvedValueOnce({ outcome: 'duplicate_mid_deleted', code: 'AG-0003' }),
        completeWebhookEvent: vi.fn().mockResolvedValue(undefined),
      } as any;

      const commands = { drainStorageDeletions: vi.fn().mockResolvedValue(undefined) } as any;
      const ingestion = new IngestionService(
        repo,
        { putObject, deleteObject } as any,
        { sendTextReply } as any,
        commands,
        'meta-token'
      );

      // First attempt: DB commits, sendTextReply returns 500 -> B2 object must NOT be deleted
      await ingestion.drainWebhookInbox();
      expect(deleteObject).not.toHaveBeenCalled();
      expect(repo.completeWebhookEvent).toHaveBeenCalledWith('ev-1', 'lease-1', 'pending', 'ig_send_failed_500');

      // Retry: duplicate_mid triggers confirmation reply cleanly
      await ingestion.drainWebhookInbox();
      expect(sendTextReply).toHaveBeenNthCalledWith(
        2,
        'ig-bot-1',
        'igsid-123',
        expect.stringContaining('Saved as AG-0002.')
      );
      expect(repo.completeWebhookEvent).toHaveBeenCalledWith('ev-1', 'lease-2', 'completed');

      // Quota exceeded count
      await ingestion.drainWebhookInbox();
      expect(sendTextReply).toHaveBeenNthCalledWith(
        3,
        'ig-bot-1',
        'igsid-123',
        expect.stringContaining('500-recording free limit')
      );

      // Deleted duplicate mid: cleans up B2 and does not send "Saved as"
      repo.claimPendingWebhookEvents.mockResolvedValueOnce([
        {
          id: 'ev-3',
          lease_token: 'lease-4',
          event_type: 'audio',
          attempts: 1,
          created_at: '2026-12-30T10:02:00Z',
          payload_meta: {
            platform: 'instagram',
            igAccountId: 'ig-bot-1',
            senderId: 'igsid-123',
            mid: 'mid-3',
            attachmentIndex: 0,
            mediaUrl: 'https://lookaside.fbsbx.com/a3',
          },
        },
      ]);
      await ingestion.drainWebhookInbox();
      expect(deleteObject).toHaveBeenCalledTimes(3);
      expect(sendTextReply).toHaveBeenCalledTimes(3);
      expect(repo.completeWebhookEvent).toHaveBeenCalledWith('ev-3', 'lease-4', 'completed');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
