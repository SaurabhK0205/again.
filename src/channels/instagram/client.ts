export class InstagramClient {
  private accessToken: string;
  private graphApiVersion: string;

  constructor(accessToken: string, graphApiVersion = 'v21.0') {
    this.accessToken = accessToken;
    this.graphApiVersion = graphApiVersion;
  }

  async sendTextReply(igAccountId: string, recipientId: string, text: string): Promise<{ ok: boolean; status: number }> {
    const res = await fetch(`https://graph.facebook.com/${this.graphApiVersion}/${igAccountId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recipient: { id: recipientId },
        message: { text: text.slice(0, 950) },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    await res.body?.cancel().catch(() => {});
    return { ok: res.ok, status: res.status };
  }

  async sendAudioReply(igAccountId: string, recipientId: string, mediaUrl: string): Promise<{ ok: boolean; status: number }> {
    const res = await fetch(`https://graph.facebook.com/${this.graphApiVersion}/${igAccountId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recipient: { id: recipientId },
        message: {
          attachment: {
            type: 'audio',
            payload: { url: mediaUrl },
          },
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    await res.body?.cancel().catch(() => {});
    return { ok: res.ok, status: res.status };
  }
}
