type LogLevel = 'info' | 'warn' | 'error';

function sanitizeValue(val: unknown): unknown {
  if (Buffer.isBuffer(val) || val instanceof Uint8Array || val instanceof ArrayBuffer) {
    return '[REDACTED]';
  }
  if (typeof val === 'string') {
    return val
      .replace(/\/media\/r\/[^\s"'?&]+/g, '/media/r/[REDACTED]')
      .replace(/\/export\/[^\s"'?&]+/g, '/export/[REDACTED]')
      .replace(/AG-REC-[A-Za-z0-9-]+/gi, 'AG-REC-[REDACTED]')
      .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
  }
  if (Array.isArray(val)) {
    return val.map(sanitizeValue);
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      if (/secret|token|password|key|url/i.test(k) && !/^key_?id$/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeValue(v);
      }
    }
    return out;
  }
  return val;
}

export function logEvent(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(sanitizeValue(fields) as Record<string, unknown>),
  };
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}
