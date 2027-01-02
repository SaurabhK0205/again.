import type { B2Storage } from '../b2.ts';
import type { InstagramClient } from '../channels/instagram/client.ts';
import type { Repository } from '../db/repository.ts';
import type { RecordingRow, UserRow } from '../types.ts';
import {
  generateRecoveryCode,
  parseRecoveryCode,
  signExportToken,
  signReplayToken,
  verifyRecoverySecret,
} from '../utils/crypto.ts';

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

  private formatClipLine(c: RecordingRow): string {
    const label = c.person_label ?? c.title ?? 'Voice note';
    const date = c.created_at.slice(0, 10);
    const fav = c.is_favorite ? ' [fav]' : '';
    return `${c.code}: ${label} (${date})${fav}`;
  }

  private async sendRecordingAudio(user: UserRow, igAccountId: string, rec: RecordingRow): Promise<boolean> {
    const token = signReplayToken(rec.id, user.id, this.signingSecret, 120, 'v1');
    if (!token) {
      await this.sendTextOrThrow(igAccountId, user.platform_user_id, 'Replay is temporarily unavailable.');
      return false;
    }
    const replayUrl = `${this.publicBaseUrl.replace(/\/+$/, '')}/media/r/${token}`;
    const res = await this.ig.sendAudioReply(igAccountId, user.platform_user_id, replayUrl);
    if (res.ok) {
      await this.repo.recordAuditEvent(user.id, 'replay', rec.code);
      return true;
    }
    if (res.status === 429 || res.status >= 500) {
      throw new Error(`ig_send_audio_failed_${res.status}`);
    }
    await this.sendTextOrThrow(igAccountId, user.platform_user_id, `Could not send ${rec.code} right now.`);
    return false;
  }

  private async sendLinesInChunks(
    igAccountId: string,
    recipientId: string,
    lines: string[],
    maxChars = 900
  ): Promise<void> {
    let buffer = '';
    for (const line of lines) {
      const candidate = buffer ? `${buffer}\n${line}` : line;
      if (candidate.length > maxChars && buffer) {
        await this.sendTextOrThrow(igAccountId, recipientId, buffer);
        buffer = line.slice(0, maxChars);
      } else {
        buffer = candidate.length > maxChars ? candidate.slice(0, maxChars) : candidate;
      }
    }
    if (buffer) {
      await this.sendTextOrThrow(igAccountId, recipientId, buffer);
    }
  }

  async handleCommand(
    user: UserRow,
    igAccountId: string,
    rawText: string,
    eventCreatedAt?: string,
    eventId?: string,
    cachedFavoriteOutcome?: boolean,
    cachedFavoriteCode?: string
  ): Promise<void> {
    const text = rawText.trim();
    const lower = text.toLowerCase();
    const cmd = lower.replace(/\s+/g, ' ');

    if (lower === 'help' || lower === 'hi' || lower === 'hello' || lower === 'start') {
      await this.sendTextOrThrow(
        igAccountId,
        user.platform_user_id,
        [
          'Send or forward a voice note here to keep it.',
          'Commands:',
          'recent - your last 5 saved clips',
          'play AG-0001 - replay a saved clip',
          'play <name> [latest|all] - replay by label',
          'rename AG-0001 <name> - label a clip',
          'favorite AG-0001 - toggle favorite',
          'search <term> - search saved clips',
          'export - export your vault',
          'recovery - generate a one-time account recovery code',
          'recover <code> - transfer a vault to this account',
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
      await this.sendTextOrThrow(
        igAccountId,
        user.platform_user_id,
        clips.map((c) => this.formatClipLine(c)).join('\n')
      );
      return;
    }

    if (lower.startsWith('rename ')) {
      const rest = text.slice('rename '.length).trim();
      const spaceIdx = rest.search(/\s+/);
      if (spaceIdx <= 0) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, 'Send "rename AG-0001 Mom" to label a clip.');
        return;
      }
      const code = rest.slice(0, spaceIdx).trim().toUpperCase();
      const label = rest.slice(spaceIdx).trim();
      if (!CODE_RE.test(code) || label.length === 0 || label.length > 80) {
        await this.sendTextOrThrow(
          igAccountId,
          user.platform_user_id,
          'Send "rename AG-0001 Mom" with a valid ID and a label up to 80 characters.'
        );
        return;
      }
      const updated = await this.repo.renameRecording(user.id, code, label);
      if (!updated) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, `Recording ${code} was not found.`);
        return;
      }
      await this.sendTextOrThrow(igAccountId, user.platform_user_id, `Updated ${updated.code} to "${label}".`);
      return;
    }

    if (cmd === 'favorite' || cmd === 'favourite') {
      await this.sendTextOrThrow(
        igAccountId,
        user.platform_user_id,
        'Send "favorite AG-0001" or "favorite mom" to toggle favorite.'
      );
      return;
    }

    if (lower.startsWith('favorite ') || lower.startsWith('favourite ')) {
      const rawTarget = text.slice(text.indexOf(' ') + 1).trim();
      if (!rawTarget) {
        await this.sendTextOrThrow(
          igAccountId,
          user.platform_user_id,
          'Send "favorite AG-0001" or "favorite mom" to toggle favorite.'
        );
        return;
      }

      if (typeof cachedFavoriteOutcome === 'boolean') {
        const fallbackTarget = CODE_RE.test(rawTarget) ? rawTarget.toUpperCase() : rawTarget;
        const displayTarget = cachedFavoriteCode || fallbackTarget;
        await this.sendTextOrThrow(
          igAccountId,
          user.platform_user_id,
          cachedFavoriteOutcome
            ? `${displayTarget} added to favorites.`
            : `${displayTarget} removed from favorites.`
        );
        return;
      }

      let targetCode: string;
      if (CODE_RE.test(rawTarget)) {
        targetCode = rawTarget.toUpperCase();
      } else {
        const matches = await this.repo.findRecordingsByLabel(user.id, rawTarget, 10);
        if (matches.length === 0) {
          await this.sendTextOrThrow(igAccountId, user.platform_user_id, `No recordings found for "${rawTarget}".`);
          return;
        }
        if (matches.length > 1) {
          const listLines = matches.slice(0, 5).map((c) => this.formatClipLine(c));
          await this.sendTextOrThrow(
            igAccountId,
            user.platform_user_id,
            [
              `Found ${matches.length} clips for "${rawTarget}":`,
              ...listLines,
              `Reply with an ID (e.g. "favorite ${matches[0]!.code}").`,
            ].join('\n')
          );
          return;
        }
        targetCode = matches[0]!.code;
      }

      const res = await this.repo.toggleFavoriteEventAtomic(eventId ?? null, user.id, targetCode);
      if (!res.found) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, `Recording ${targetCode} was not found.`);
        return;
      }
      const displayTarget = res.display_target ?? targetCode;
      await this.sendTextOrThrow(
        igAccountId,
        user.platform_user_id,
        res.is_favorite ? `${displayTarget} added to favorites.` : `${displayTarget} removed from favorites.`
      );
      return;
    }

    if (lower.startsWith('search ')) {
      const term = text.slice('search '.length).trim();
      if (term.length === 0 || term.length > 80) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, 'Send "search mom" with a search term.');
        return;
      }
      const matches = await this.repo.searchRecordings(user.id, term, 10);
      if (matches.length === 0) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, `No recordings found matching "${term}".`);
        return;
      }
      await this.sendLinesInChunks(
        igAccountId,
        user.platform_user_id,
        matches.map((c) => this.formatClipLine(c))
      );
      return;
    }

    if (lower === 'export') {
      const active = await this.repo.listAllActiveRecordings(user.id);
      if (active.length === 0) {
        await this.sendTextOrThrow(
          igAccountId,
          user.platform_user_id,
          'No saved voice notes yet. Forward or send a voice note here to save your first one.'
        );
        return;
      }
      const token = signExportToken(user.id, this.signingSecret, 900, 'v1');
      if (!token) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, 'Export is temporarily unavailable.');
        return;
      }
      await this.repo.recordAuditEvent(user.id, 'export');
      const exportUrl = `${this.publicBaseUrl.replace(/\/+$/, '')}/export/${token}`;
      await this.sendTextOrThrow(
        igAccountId,
        user.platform_user_id,
        `Your archive is ready (expires in 15 minutes): ${exportUrl}`
      );
      return;
    }

    if (cmd === 'recovery') {
      const { fullCode, lookupId, storedHash } = generateRecoveryCode();
      await this.repo.setRecoveryCodeAtomic(user.id, lookupId, storedHash);
      await this.sendTextOrThrow(
        igAccountId,
        user.platform_user_id,
        [
          `Recovery code: ${fullCode}`,
          'Save this somewhere private. It is shown once and cannot be viewed again.',
          'If you ever lose this Instagram account, message "recover <your-code>" from your new account to transfer your vault.',
        ].join('\n')
      );
      return;
    }

    if (cmd === 'recover') {
      await this.sendTextOrThrow(
        igAccountId,
        user.platform_user_id,
        'Send "recover AG-REC-..." with your one-time recovery code.'
      );
      return;
    }

    if (lower.startsWith('recover ')) {
      const allowed = await this.repo.checkRateLimit(`recover:${user.id}`, 3600, 5);
      if (!allowed) {
        await this.sendTextOrThrow(
          igAccountId,
          user.platform_user_id,
          'Too many recovery attempts. Please wait an hour before trying again.'
        );
        return;
      }
      const rawCode = text.slice('recover '.length).trim();
      const parsed = parseRecoveryCode(rawCode);
      if (!parsed) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, 'Invalid recovery code format.');
        return;
      }
      const oldUser = await this.repo.getUserByRecoveryLookupId(parsed.lookupId);
      if (!oldUser?.recovery_code_hash || !verifyRecoverySecret(parsed.secret, oldUser.recovery_code_hash)) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, 'Invalid or expired recovery code.');
        return;
      }
      const outcome = await this.repo.recoverAccountAtomic(
        user.id,
        user.platform,
        user.platform_user_id,
        parsed.lookupId,
        oldUser.recovery_code_hash
      );
      if (outcome === 'recovered') {
        await this.sendTextOrThrow(
          igAccountId,
          user.platform_user_id,
          'Your vault has been transferred to this account. Type "recent" to view your clips.'
        );
      } else if (outcome === 'same_account') {
        await this.sendTextOrThrow(
          igAccountId,
          user.platform_user_id,
          'This recovery code already belongs to this account.'
        );
      } else if (outcome === 'target_not_empty') {
        await this.sendTextOrThrow(
          igAccountId,
          user.platform_user_id,
          'Please clear recordings on this account ("delete all") before recovering another vault.'
        );
      } else {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, 'Invalid or expired recovery code.');
      }
      return;
    }

    if (lower.startsWith('play ')) {
      const rawTarget = text.slice(5).trim();
      if (!rawTarget) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, 'Send "play AG-0001" or "play mom".');
        return;
      }
      if (CODE_RE.test(rawTarget)) {
        const code = rawTarget.toUpperCase();
        const rec = await this.repo.getRecordingByCode(user.id, code);
        if (!rec) {
          await this.sendTextOrThrow(igAccountId, user.platform_user_id, `Recording ${code} was not found.`);
          return;
        }
        await this.sendRecordingAudio(user, igAccountId, rec);
        return;
      }

      const lowerTarget = rawTarget.toLowerCase();
      let mode: 'default' | 'latest' | 'all' = 'default';
      let label = rawTarget;
      if (lowerTarget.endsWith(' latest') && rawTarget.length > 7) {
        mode = 'latest';
        label = rawTarget.slice(0, -7).trim();
      } else if (lowerTarget.endsWith(' all') && rawTarget.length > 4) {
        mode = 'all';
        label = rawTarget.slice(0, -4).trim();
      }

      const matches = await this.repo.findRecordingsByLabel(user.id, label, 10);
      if (matches.length === 0) {
        await this.sendTextOrThrow(igAccountId, user.platform_user_id, `No recordings found for "${label}".`);
        return;
      }
      if (mode === 'latest' || matches.length === 1) {
        await this.sendRecordingAudio(user, igAccountId, matches[0]!);
        return;
      }
      if (mode === 'all') {
        const toSend = matches.slice(0, 5);
        let sentCount = 0;
        for (const rec of toSend) {
          if (await this.sendRecordingAudio(user, igAccountId, rec)) {
            sentCount += 1;
          }
        }
        if (matches.length > 5) {
          await this.sendTextOrThrow(
            igAccountId,
            user.platform_user_id,
            `Sent ${sentCount} of ${matches.length} clips for "${label}". Use "search ${label}" to list all.`
          );
        }
        return;
      }

      const listLines = matches.slice(0, 5).map((c) => this.formatClipLine(c));
      await this.sendTextOrThrow(
        igAccountId,
        user.platform_user_id,
        [
          `Found ${matches.length} clips for "${label}":`,
          ...listLines,
          `Reply with an ID (e.g. "play ${matches[0]!.code}") or "play ${label} latest".`,
        ].join('\n')
      );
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

    const allowFallback = await this.repo.checkRateLimit(`unknown_cmd:${user.id}`, 60, 2);
    if (!allowFallback) {
      return;
    }

    await this.sendTextOrThrow(
      igAccountId,
      user.platform_user_id,
      'Forward or send a voice note to save it, or type "help" for commands.'
    );
  }
}
