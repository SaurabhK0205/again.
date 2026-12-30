import type { B2Storage } from '../b2.ts';
import type { InstagramClient } from '../channels/instagram/client.ts';
import type { Repository } from '../db/repository.ts';
import type { UserRow } from '../types.ts';
import { signReplayToken } from '../utils/crypto.ts';

const CODE_RE = /^AG-\d{4,}$/i;

export class CommandService {
  private drainingDeletions = false;
  private repo: Repository;
  private storage: B2Storage;
  private ig: InstagramClient;
  private signingSecret: string;
  private publicBaseUrl: string;

  constructor(
    repo: Repository,
    storage: B2Storage,
    ig: InstagramClient,
    signingSecret: string,
    publicBaseUrl: string
  ) {
    this.repo = repo;
    this.storage = storage;
    this.ig = ig;
    this.signingSecret = signingSecret;
    this.publicBaseUrl = publicBaseUrl;
  }

  private async sendTextOrThrow(igAccountId: string, recipientId: string, text: string): Promise<void> {
    const res = await this.ig.sendTextReply(igAccountId, recipientId, text);
    if (!res.ok && (res.status === 429 || res.status >= 500)) {
      throw new Error(`ig_send_failed_${res.status}`);
    }
  }

  async drainStorageDeletions(): Promise<{ allDrained: boolean }> {
    if (this.drainingDeletions) {
      return { allDrained: false };
    }
    this.drainingDeletions = true;
    const batchLimit = 20;
    let failed = 0;
    let batchCount = 0;
    try {
      const pending = await this.repo.listPendingStorageDeletions(batchLimit);
      batchCount = pending.length;
      for (const row of pending) {
        try {
          await this.storage.deleteObject(row.orig_key);
          if (row.replay_key && row.replay_key !== row.orig_key) {
            await this.storage.deleteObject(row.replay_key);
          }
          await this.repo.completeStorageDeletion(row.id);
        } catch (err) {
          failed += 1;
          const msg = err instanceof Error ? err.message : String(err);
          await this.repo.markStorageDeletionFailed(row.id, row.attempts, msg.slice(0, 120)).catch(() => {});
        }
      }
      if (failed > 0) {
        return { allDrained: false };
      }
      if (batchCount < batchLimit) {
        return { allDrained: true };
      }
      const remaining = await this.repo.listPendingStorageDeletions(1);
      return { allDrained: remaining.length === 0 };
    } finally {
      this.drainingDeletions = false;
    }
  }

  async handleCommand(
    user: UserRow,
    igAccountId: string,
    rawText: string,
    eventCreatedAt?: string
  ): Promise<void> {
    const text = rawText.trim();
    const lower = text.toLowerCase();

    if (lower === 'help' || lower === 'hi' || lower === 'hello' || lower === 'start') {
      await this.sendTextOrThrow(
        igAccountId,
        user.platform_user_id,
        [
          'Send or forward a voice note here to keep it.',
          'Commands:',
          'recent - your last 5 saved clips',
          'play AG-0001 - replay a saved clip',
          'delete AG-0001 - permanently delete a clip',
          'delete all - permanently delete all clips',
        ].join('\n')
      );
      return;
    }

    if (lower === 'recent') {
      const clips = await this.repo.listRecentRecordings(user.id, 5);
      if (clips.length === 0) {
        await this.sendTextOrThrow(
          igAccountId,
          user.platform_user_id,
          'No saved voice notes yet. Forward or send a voice note here to save your first one.'
        );
        return;
      }
      const lines = clips.map((c) => {
        const label = c.person_label ?? c.title ?? 'Voice note';
        const date = c.created_at.slice(0, 10);
        return `${c.code}: ${label} (${date})`;
      });
      await this.sendTextOrThrow(igAccountId, user.platform_user_id, lines.join('\n'));
      return;
    }

    if (lower.startsWith('play ')) {
      const code = text.slice(5).trim().toUpperCase();
      if (!CODE_RE.test(code)) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, 'Send "play AG-0001" with a valid recording ID.');
        return;
      }
      const rec = await this.repo.getRecordingByCode(user.id, code);
      if (!rec) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, `Recording ${code} was not found.`);
        return;
      }
      const token = signReplayToken(rec.id, user.id, this.signingSecret, 120, 'v1');
      if (!token) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, 'Replay is temporarily unavailable.');
        return;
      }
      const replayUrl = `${this.publicBaseUrl.replace(/\/+$/, '')}/media/r/${token}`;
      const res = await this.ig.sendAudioReply(igAccountId, user.platform_user_id, replayUrl);
      if (res.ok) {
        await this.repo.recordAuditEvent(user.id, 'replay', rec.code);
      } else {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, `Could not send ${rec.code} right now.`);
      }
      return;
    }

    if (lower.startsWith('delete all')) {
      if (lower === 'delete all') {
        await this.sendTextOrThrow(
          igAccountId,
          user.platform_user_id,
          'This will permanently delete all your saved recordings. Reply "confirm delete all" to proceed.'
        );
        return;
      }
      return;
    }

    if (lower === 'confirm delete all') {
      const cutoff = eventCreatedAt ?? new Date().toISOString();
      await this.repo.deleteAllRecordingsAtomic(user.id, cutoff);
      const { allDrained } = await this.drainStorageDeletions();
      const msg = allDrained
        ? 'All your saved recordings have been permanently deleted.'
        : 'All your saved recordings have been removed from your vault. Storage cleanup is queued.';
      await this.sendTextOrThrow(igAccountId, user.platform_user_id, msg);
      return;
    }

    if (lower.startsWith('delete ')) {
      const code = text.slice(7).trim().toUpperCase();
      if (!CODE_RE.test(code)) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, 'Send "delete AG-0001" with a valid recording ID.');
        return;
      }
      const rec = await this.repo.getRecordingByCode(user.id, code);
      if (!rec) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, `Recording ${code} was not found.`);
        return;
      }
      await this.sendTextOrThrow(
        igAccountId,
        user.platform_user_id,
        `Permanently delete ${rec.code}? This cannot be undone. Reply "confirm delete ${rec.code}" to proceed.`
      );
      return;
    }

    if (lower.startsWith('confirm delete ')) {
      const code = text.slice('confirm delete '.length).trim().toUpperCase();
      if (!CODE_RE.test(code)) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, 'Send "confirm delete AG-0001" with a valid recording ID.');
        return;
      }
      const result = await this.repo.deleteRecordingAtomic(user.id, code);
      if (!result.deleted) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, `Recording ${code} was not found.`);
        return;
      }
      const { allDrained } = await this.drainStorageDeletions();
      const msg = allDrained
        ? `${code} has been permanently deleted.`
        : `${code} has been removed from your vault. Storage cleanup is queued.`;
      await this.sendTextOrThrow(igAccountId, user.platform_user_id, msg);
      return;
    }

    await this.sendTextOrThrow(
      igAccountId,
      user.platform_user_id,
      'Forward or send a voice note to save it, or type "help" for commands.'
    );
  }
}
