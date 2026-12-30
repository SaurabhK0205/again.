import { AwsClient } from 'aws4fetch';

export interface B2Config {
  endpoint: string;
  region: string;
  bucket: string;
  keyId: string;
  appKey: string;
}

export class B2Storage {
  private client: AwsClient;
  private baseUrl: string;

  constructor(cfg: B2Config) {
    this.client = new AwsClient({
      accessKeyId: cfg.keyId,
      secretAccessKey: cfg.appKey,
      service: 's3',
      region: cfg.region,
    });
    this.baseUrl = `https://${cfg.endpoint}/${cfg.bucket}`;
  }

  private objectUrl(key: string): string {
    const cleanKey = key.replace(/^\/+/, '');
    return `${this.baseUrl}/${cleanKey}`;
  }

  async putObject(key: string, body: Uint8Array | string, contentType: string): Promise<void> {
    const res = await this.client.fetch(this.objectUrl(key), {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength),
      },
      body: typeof body === 'string' ? body : Buffer.from(body),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`B2 PUT ${key} failed (${res.status}): ${errText.slice(0, 200)}`);
    }
  }

  async headObject(key: string): Promise<{ exists: boolean; contentLength: number; contentType: string | null }> {
    const res = await this.client.fetch(this.objectUrl(key), { method: 'HEAD' });
    if (res.status === 404) {
      return { exists: false, contentLength: 0, contentType: null };
    }
    if (!res.ok) {
      throw new Error(`B2 HEAD ${key} failed (${res.status})`);
    }
    return {
      exists: true,
      contentLength: Number(res.headers.get('content-length') ?? '0'),
      contentType: res.headers.get('content-type'),
    };
  }

  async getObject(key: string, rangeHeader?: string): Promise<Response> {
    const headers: Record<string, string> = {};
    if (rangeHeader) {
      headers.Range = rangeHeader;
    }
    return this.client.fetch(this.objectUrl(key), {
      method: 'GET',
      headers,
    });
  }

  async deleteObject(key: string): Promise<void> {
    const res = await this.client.fetch(this.objectUrl(key), {
      method: 'DELETE',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok && res.status !== 204 && res.status !== 404) {
      const errText = await res.text().catch(() => '');
      throw new Error(`B2 DELETE ${key} failed (${res.status}): ${errText.slice(0, 200)}`);
    }
  }
}
