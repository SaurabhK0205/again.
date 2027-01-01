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
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`B2 PUT ${key} failed (${res.status}): ${errText.slice(0, 200)}`);
    }
  }

  async headObject(key: string): Promise<{ exists: boolean; contentLength: number; contentType: string | null }> {
    const res = await this.client.fetch(this.objectUrl(key), {
      method: 'HEAD',
      signal: AbortSignal.timeout(15_000),
    });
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

  async getObject(key: string, rangeHeader?: string, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {};
    if (rangeHeader) {
      headers.Range = rangeHeader;
    }
    // Bound only the wait for response headers so slow-consumer body backpressure is not aborted.
    const headerTimeout = new AbortController();
    const timer = setTimeout(() => headerTimeout.abort(new Error('B2 GET headers timeout')), 30_000);
    const combinedSignal = signal ? AbortSignal.any([signal, headerTimeout.signal]) : headerTimeout.signal;
    try {
      return await this.client.fetch(this.objectUrl(key), {
        method: 'GET',
        headers,
        signal: combinedSignal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async deleteObject(key: string): Promise<void> {
    const cleanKey = key.replace(/^\/+/, '');
    const listUrl = `${this.baseUrl}?versions&prefix=${encodeURIComponent(cleanKey)}`;
    const listRes = await this.client.fetch(listUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(10_000),
    });

    if (!listRes.ok) {
      const errText = await listRes.text().catch(() => '');
      throw new Error(`B2 LIST VERSIONS ${cleanKey} failed (${listRes.status}): ${errText.slice(0, 200)}`);
    }

    const xml = await listRes.text();
    const versionIds = extractMatchingVersionIds(xml, cleanKey);

    if (versionIds.length === 0) {
      const res = await this.client.fetch(this.objectUrl(cleanKey), {
        method: 'DELETE',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok && res.status !== 204 && res.status !== 404) {
        const errText = await res.text().catch(() => '');
        throw new Error(`B2 DELETE ${cleanKey} failed (${res.status}): ${errText.slice(0, 200)}`);
      }
      return;
    }

    for (const versionId of versionIds) {
      const delUrl =
        versionId === 'null'
          ? this.objectUrl(cleanKey)
          : `${this.objectUrl(cleanKey)}?versionId=${encodeURIComponent(versionId)}`;
      const res = await this.client.fetch(delUrl, {
        method: 'DELETE',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok && res.status !== 204 && res.status !== 404) {
        const errText = await res.text().catch(() => '');
        throw new Error(`B2 DELETE ${cleanKey} (${versionId}) failed (${res.status}): ${errText.slice(0, 200)}`);
      }
    }
  }
}

function unescapeXml(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

function extractMatchingVersionIds(xml: string, targetKey: string): string[] {
  const ids: string[] = [];
  const blockRe = /<(?:Version|DeleteMarker)>([\s\S]*?)<\/(?:Version|DeleteMarker)>/g;
  for (const match of xml.matchAll(blockRe)) {
    const block = match[1] ?? '';
    const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(block);
    const verMatch = /<VersionId>([\s\S]*?)<\/VersionId>/.exec(block);
    if (!keyMatch?.[1] || !verMatch?.[1]) continue;
    const key = unescapeXml(keyMatch[1]);
    const versionId = unescapeXml(verMatch[1]);
    if (key === targetKey && versionId) {
      ids.push(versionId);
    }
  }
  return ids;
}
