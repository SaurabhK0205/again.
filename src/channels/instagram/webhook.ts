import type { IncomingAudioPayload, IncomingCommandPayload } from '../../types.ts';

export type ParsedInstagramEvent =
  | { kind: 'audio'; payload: IncomingAudioPayload }
  | { kind: 'command'; payload: IncomingCommandPayload };

export function parseInstagramWebhook(body: unknown, defaultIgAccountId = ''): ParsedInstagramEvent[] {
  const results: ParsedInstagramEvent[] = [];
  if (!body || typeof body !== 'object') return results;

  const entries = (body as { entry?: unknown[] }).entry;
  if (!Array.isArray(entries)) return results;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as { id?: unknown; messaging?: unknown[] };
    const igAccountId = typeof e.id === 'string' && e.id ? e.id : defaultIgAccountId;
    if (!Array.isArray(e.messaging)) continue;

    for (const item of e.messaging) {
      if (!item || typeof item !== 'object') continue;
      const m = item as {
        sender?: { id?: unknown };
        message?: { mid?: unknown; is_echo?: unknown; text?: unknown; attachments?: unknown[] };
      };
      const msg = m.message;
      if (!msg || msg.is_echo === true) continue;

      const senderId = typeof m.sender?.id === 'string' ? m.sender.id : '';
      const mid = typeof msg.mid === 'string' ? msg.mid : '';
      if (!senderId || !mid) continue;

      const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
      let foundAudio = false;

      for (let i = 0; i < attachments.length; i++) {
        const att = attachments[i] as { type?: unknown; payload?: { url?: unknown } } | null;
        if (att?.type === 'audio' && typeof att.payload?.url === 'string' && att.payload.url) {
          foundAudio = true;
          results.push({
            kind: 'audio',
            payload: {
              platform: 'instagram',
              igAccountId,
              senderId,
              mid,
              attachmentIndex: i,
              mediaUrl: att.payload.url,
            },
          });
        }
      }

      if (!foundAudio && typeof msg.text === 'string' && msg.text.trim()) {
        results.push({
          kind: 'command',
          payload: {
            platform: 'instagram',
            igAccountId,
            senderId,
            mid,
            text: msg.text.trim(),
          },
        });
      }
    }
  }

  return results;
}
