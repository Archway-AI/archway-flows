import { scanRawSecrets } from '@archwayai/flows-config';
import { AgentError } from './provider.js';

export function safeUrl(value: string, local = false, allowLoopbackHttp = false): URL {
  if (local && process.env.NODE_ENV === 'production') throw new Error('Insecure test endpoints are disabled in production');
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Invalid endpoint URL'); }
  const loopbackPermitted = (local || allowLoopbackHttp) && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopbackPermitted))) throw new Error('Endpoint must use HTTPS');
  return url;
}
export function assertSafeObject(value: unknown): boolean {
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): boolean => {
    if (depth > 64) return false;
    if (!v || typeof v !== 'object') return true;
    if (seen.has(v)) return false;
    seen.add(v);
    const ok = Object.entries(Object.getOwnPropertyDescriptors(v)).every(([k, d]) => !['__proto__', 'constructor', 'prototype'].includes(k) && 'value' in d && walk(d.value, depth + 1));
    seen.delete(v); return ok;
  };
  return walk(value, 0);
}
export function cleanValue(value: unknown, depth = 0): unknown {
  if (depth > 60) return '[REDACTED]';
  if (typeof value === 'string') return scanRawSecrets(value).length ? '[REDACTED]' : value;
  if (Array.isArray(value)) return value.map(v => cleanValue(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, v] of Object.entries(value)) {
      if (!assertSafeObject({ [key]: null }) || scanRawSecrets(key).length) continue;
      const sanitized = cleanValue(v, depth + 1);
      out[key] = scanRawSecrets({ [key]: sanitized }).length ? '[REDACTED]' : sanitized;
      if (scanRawSecrets({ [key]: out[key] }).length) delete out[key];
    }
    return out;
  }
  return value;
}
export function truncateUtf8(value: string, limit: number): string {
  const data = Buffer.from(value);
  if (data.length <= limit) return value;
  return new TextDecoder('utf-8', { fatal: false }).decode(data.subarray(0, limit)).replace(/\ufffd$/, '');
}
export async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new AgentError('AGENT_TIMEOUT', 'Operation timed out');
  return await new Promise<T>((resolve, reject) => {
    const abort = () => reject(new AgentError('AGENT_TIMEOUT', 'Operation timed out'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
export async function readJson(response: Response, limit: number, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new Error('Empty response');
  const reader = response.body.getReader(); const parts: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const part = await raceAbort(reader.read(), signal);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) { void reader.cancel().catch(() => {}); throw new Error('Response too large'); }
      parts.push(part.value);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
  } catch (error) { await reader.cancel().catch(() => {}); throw error; } finally { reader.releaseLock(); }
}
