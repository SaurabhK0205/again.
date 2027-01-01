import { randomUUID } from 'node:crypto';
import type { B2Storage } from '../b2.ts';
import type { InstagramClient } from '../channels/instagram/client.ts';
import type { Repository } from '../db/repository.ts';
import type { IncomingAudioPayload, IncomingCommandPayload } from '../types.ts';
import { detectAudioMagic, fetchMetaAudio, transcodeOggToM4a } from '../utils/audio.ts';
import { sha256Hex } from '../utils/crypto.ts';
import { logEvent } from '../utils/logger.ts';
import type { CommandService } from './commandService.ts';

export class IngestionService {
  private draining = false;
  private repo: Repository;
  private storage: B2Storage;
  private ig: InstagramClient;
  private commands: CommandService;
  private metaAccessToken: string;

  constructor(
    repo: Repository,
    storage: B2Storage,
    ig: InstagramClient,
    commands: CommandService,
    metaAccessToken: string
  ) {
    this.repo = repo;
    this.storage = storage;
    this.ig = ig;
    this.commands = commands;
    this.metaAccessToken = metaAccessToken;
  }

  private async sendTextOrThrow(igAccountId: string, recipientId: string, text: string): Promise<void> {
    const res = await this.ig.sendTextReply(igAccountId, recipientId, text);
    if (!res.ok && (res.status === 429 || res.status >= 500)) {
      throw new Error(`ig_send_failed_${res.status}`);
    }
  }

  async drainWebhookInbox(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    let claimedCount = 0;
    try {
      const events = await this.repo.claimPendingWebhookEvents(20, 120);
      claimedCount = events.length;
      for (const ev of events) {
        if (!ev.lease_token) continue;
        try {
          if (ev.event_type === 'audio') {
            await this.processAudioEvent(ev.id, ev.lease_token, ev.payload_meta as unknown as IncomingAudioPayload);
          } else if (ev.event_type === 'command') {
            await this.processCommandEvent(
              ev.id,
              ev.lease_token,
              ev.created_at,
              ev.payload_meta as unknown as IncomingCommandPayload
            );
          } else {
            await this.repo.completeWebhookEvent(ev.id, ev.lease_token, 'completed');
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logEvent('error', 'webhook_event_failed', { eventId: ev.id, error: msg });
          const isExpired = msg.includes('download-failed-403') || msg.includes('download-failed-410') || msg.includes('html-login-wall');
          if (isExpired && ev.event_type === 'audio') {
            const payload = ev.payload_meta as unknown as IncomingAudioPayload;
            await this.ig
              .sendTextReply(
                payload.igAccountId,
                payload.senderId,
                'I could not retrieve that audio before the link expired. Please send it again.'
              )
              .catch(() => {});
          }
          const status = isExpired ? 'failed_expired' : ev.attempts >= 5 ? 'failed' : 'pending';
          await this.repo.completeWebhookEvent(ev.id, ev.lease_token, status, msg.slice(0, 80)).catch(() => {});
        }
      }
    } finally {
      this.draining = false;
    }

    await this.commands.drainStorageDeletions().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      logEvent('error', 'storage_deletion_drain_failed', { error: msg });
    });

    if (claimedCount === 20) {
      setImmediate(() => {
        void this.drainWebhookInbox().catch((err) => {
          logEvent('error', 'inbox_drain_followup_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      });
    }
  }

  private async processCommandEvent(
    eventId: string,
    leaseToken: string,
    eventCreatedAt: string,
    payload: IncomingCommandPayload
  ): Promise<void> {
    const user = await this.repo.upsertUser(payload.platform, payload.senderId);
    await this.commands.handleCommand(
      user,
      payload.igAccountId,
      payload.text,
      eventCreatedAt,
      eventId,
      payload.favoriteOutcome,
      payload.favoriteCode
    );
    await this.repo.completeWebhookEvent(eventId, leaseToken, 'completed');
  }

  private async enqueueOrDeleteOrphan(origKey: string, replayKey: string): Promise<void> {
    try {
      await this.storage.deleteObject(origKey);
      if (replayKey !== origKey) {
        await this.storage.deleteObject(replayKey);
      }
    } catch {
      await this.repo.enqueueStorageDeletion(origKey, replayKey).catch((err) => {
        logEvent('warn', 'orphan_cleanup_enqueue_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  private async processAudioEvent(eventId: string, leaseToken: string, payload: IncomingAudioPayload): Promise<void> {
    const user = await this.repo.upsertUser(payload.platform, payload.senderId);
    const sourceMid = `${payload.mid}:${payload.attachmentIndex}`;

    // Retry confirmation without re-downloading Meta's temporary URL if already saved
    const existingByMid = await this.repo.getRecordingBySourceMid(user.id, sourceMid);
    if (existingByMid) {
      if (!existingByMid.deleted_at) {
        await this.sendTextOrThrow(
          payload.igAccountId,
          payload.senderId,
          `Saved as ${existingByMid.code}. Reply "play ${existingByMid.code}" anytime to hear it again.`
        );
      }
      await this.repo.completeWebhookEvent(eventId, leaseToken, 'completed');
      return;
    }

    const bytes = await fetchMetaAudio(payload.mediaUrl, this.metaAccessToken);
    const magic = detectAudioMagic(bytes);

    if (magic.kind === 'unknown') {
      await this.sendTextOrThrow(
        payload.igAccountId,
        payload.senderId,
        'That attachment is not a supported audio format.'
      );
      await this.repo.completeWebhookEvent(eventId, leaseToken, 'failed', 'unsupported_audio_magic');
      return;
    }

    const sha256 = sha256Hex(bytes);
    const recUuid = randomUUID();
    const origKey = `v1/${user.id}/${recUuid}.orig.${magic.ext}`;
    let replayKey = origKey;
    let replayBytes = bytes;
    let replayMime = magic.mime;
    let dbCommitted = false;

    await this.storage.putObject(origKey, bytes, magic.mime);

    try {
      if (magic.kind === 'ogg') {
        replayBytes = await transcodeOggToM4a(bytes);
        replayKey = `v1/${user.id}/${recUuid}.replay.m4a`;
        replayMime = 'audio/mp4';
        await this.storage.putObject(replayKey, replayBytes, replayMime);
      }

      const result = await this.repo.createRecordingAtomic({
        userId: user.id,
        sourceMid,
        origKey,
        replayKey,
        contentSha256: sha256,
        origMimeType: magic.mime,
        mimeType: replayMime,
        sizeBytes: bytes.byteLength,
        replaySizeBytes: replayBytes.byteLength,
      });

      if (result.outcome === 'created') {
        dbCommitted = true;
      } else {
        await this.enqueueOrDeleteOrphan(origKey, replayKey);
      }

      if ((result.outcome === 'created' || result.outcome === 'duplicate_mid') && result.code) {
        await this.sendTextOrThrow(
          payload.igAccountId,
          payload.senderId,
          `Saved as ${result.code}. Reply "play ${result.code}" anytime to hear it again.`
        );
      } else if (result.outcome === 'duplicate_hash' && result.code) {
        await this.sendTextOrThrow(
          payload.igAccountId,
          payload.senderId,
          `Already saved as ${result.code}.`
        );
      } else if (result.outcome === 'quota_exceeded_bytes') {
        await this.sendTextOrThrow(
          payload.igAccountId,
          payload.senderId,
          'Your vault has reached its 250 MB free limit. Existing recordings are safe, but new saves are paused until you delete older clips.'
        );
      } else if (result.outcome === 'quota_exceeded_count') {
        await this.sendTextOrThrow(
          payload.igAccountId,
          payload.senderId,
          'Your vault has reached its 500-recording free limit. Existing recordings are safe, but new saves are paused until you delete older clips.'
        );
      }

      await this.repo.completeWebhookEvent(eventId, leaseToken, 'completed');
    } catch (err) {
      if (!dbCommitted) {
        // Fail closed: only delete/enqueue if DB is confirmed uncommitted
        const committedRow = await this.repo.getRecordingBySourceMid(user.id, sourceMid).catch((lookupErr) => {
          logEvent('warn', 'commit_verification_failed', {
            eventId,
            error: lookupErr instanceof Error ? lookupErr.message : String(lookupErr),
          });
          return 'unknown' as const;
        });
        if (committedRow === null) {
          await this.enqueueOrDeleteOrphan(origKey, replayKey);
        }
      }
      throw err;
    }
  }
}
