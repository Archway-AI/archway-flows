import { isIP } from 'node:net';
import {
  FIELD_NAME_PATTERN,
  extractChatReply,
  isFormFieldType,
  normalizeBrand,
  normalizeFormMeta,
  type FormFieldType,
} from './wave5b-forms';

export const MAX_REQUEST_BYTES = 65536;
export const MAX_UPSTREAM_BYTES = 1_048_576;
export const MAX_REPLY_CHARS = 8000;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

type Row = Record<string, unknown>;
const isRow = (x: unknown): x is Row => typeof x === 'object' && x !== null && !Array.isArray(x);

export async function readBoundedBytes(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function declaredLengthExceeds(header: string | null, maxBytes: number): boolean {
  if (header === null) return false;
  const parsed = Number(header.trim());
  return Number.isFinite(parsed) && parsed > maxBytes;
}

export interface SlidingWindowLimiter {
  check(key: string, nowMs?: number): { allowed: boolean; retryAfterSec: number };
}

export function createSlidingWindowLimiter(options: { limit: number; windowMs: number; maxKeys?: number }): SlidingWindowLimiter {
  const hits = new Map<string, number[]>();
  const maxKeys = options.maxKeys ?? 10_000;
  const sweepIntervalMs = Math.min(1000, options.windowMs);
  let lastSweepMs = Number.NEGATIVE_INFINITY;
  const liveCount = (stamps: readonly number[], cutoff: number): number => {
    let count = 0;
    for (let index = stamps.length - 1; index >= 0 && stamps[index]! > cutoff; index -= 1) count += 1;
    return count;
  };
  const sweepExpired = (cutoff: number): void => {
    for (const [existing, stamps] of hits) if (liveCount(stamps, cutoff) === 0) hits.delete(existing);
  };
  const evictOldestUnblocked = (cutoff: number): boolean => {
    for (const [existing, stamps] of hits) {
      if (liveCount(stamps, cutoff) < options.limit) {
        hits.delete(existing);
        return true;
      }
    }
    return false;
  };
  return {
    check(key, nowMs = Date.now()) {
      const cutoff = nowMs - options.windowMs;
      if (hits.size >= maxKeys && !hits.has(key)) {
        if (nowMs - lastSweepMs >= sweepIntervalMs) {
          lastSweepMs = nowMs;
          sweepExpired(cutoff);
        }
        if (hits.size >= maxKeys && !evictOldestUnblocked(cutoff)) {
          return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(options.windowMs / 1000)) };
        }
      }
      const recent = (hits.get(key) ?? []).filter(stamp => stamp > cutoff);
      if (recent.length >= options.limit) {
        hits.set(key, recent);
        return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((recent[0]! + options.windowMs - nowMs) / 1000)) };
      }
      recent.push(nowMs);
      hits.set(key, recent);
      return { allowed: true, retryAfterSec: 0 };
    },
  };
}

export const TRUSTED_PROXY_HEADERS: readonly string[] = ['cf-connecting-ip', 'do-connecting-ip', 'true-client-ip', 'x-real-ip'];
export const DIRECT_CLIENT = 'direct';

export interface TrustedProxyConfig {
  header?: string;
  hops: number;
}

export function trustedProxyConfig(env: Record<string, string | undefined> = process.env): TrustedProxyConfig {
  const header = env.ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER?.trim().toLowerCase();
  const rawHops = env.ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS?.trim() ?? '';
  const parsedHops = /^\d{1,3}$/.test(rawHops) ? Number(rawHops) : 1;
  return {
    ...(header && TRUSTED_PROXY_HEADERS.includes(header) ? { header } : {}),
    hops: parsedHops >= 1 ? parsedHops : 1,
  };
}

export function normalizeIp(raw: string | null | undefined): string | null {
  let candidate = raw?.trim() ?? '';
  if (!candidate || candidate.length > 64) return null;
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(candidate);
  if (bracketed) candidate = bracketed[1]!;
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(candidate)) candidate = candidate.slice(0, candidate.lastIndexOf(':'));
  candidate = candidate.toLowerCase();
  return isIP(candidate) === 0 ? null : candidate;
}

export function trustedClientIp(headers: Headers, config: TrustedProxyConfig = trustedProxyConfig()): string | null {
  if (config.header) return normalizeIp(headers.get(config.header));
  const forwarded = headers.get('x-forwarded-for');
  if (forwarded === null) return null;
  const entries = forwarded.split(',').map(entry => entry.trim());
  return normalizeIp(entries[Math.max(0, entries.length - config.hops)]);
}

export function clientAddress(headers: Headers, config: TrustedProxyConfig = trustedProxyConfig()): string {
  return trustedClientIp(headers, config) ?? DIRECT_CLIENT;
}

export interface ProjectedField {
  name: string;
  label: string;
  type: FormFieldType;
  required: boolean;
  placeholder?: string;
  options?: string[];
}

function hasUnsupportedRequiredField(raw: Row): boolean {
  return Array.isArray(raw.fields) && raw.fields.some(field => isRow(field) && field.required === true && !isFormFieldType(field.type));
}

function projectFields(raw: Row): ProjectedField[] | null {
  if (hasUnsupportedRequiredField(raw)) return null;
  const meta = normalizeFormMeta(raw);
  if (!meta) return null;
  return meta.fields.map(field => ({
    name: field.name,
    label: field.label,
    type: field.type,
    required: field.required,
    ...(field.placeholder ? { placeholder: field.placeholder } : {}),
    ...(field.type === 'select' ? { options: field.options.map(option => option.value) } : {}),
  }));
}

const shortText = (value: unknown, max: number): string | undefined => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined);

export type MetadataProjection = { title: string; brandName?: string; brandLogoUrl?: string; description?: string; submitLabel?: string; welcomeMessage?: string; fields?: ProjectedField[]; requiresSignature?: true; hostable: true };

export function projectMetadata(kind: 'form' | 'chat', raw: unknown): MetadataProjection | null {
  if (!isRow(raw) || raw.ok !== true || raw.kind !== kind || raw.authMode !== 'public_signed' || raw.active !== true) return null;
  const description = shortText(raw.description, 2000);
  const title = shortText(raw.title, 200) ?? (kind === 'form' ? 'Form' : 'Chat');
  const brand = normalizeBrand(raw);
  const branding = {
    ...(brand?.name ? { brandName: brand.name } : {}),
    ...(brand?.logoUrl ? { brandLogoUrl: brand.logoUrl } : {}),
    ...(raw.requiresSignature === true ? { requiresSignature: true as const } : {}),
  };
  if (kind === 'form') {
    const fields = projectFields(raw);
    if (!fields) return null;
    const submitLabel = shortText(raw.submitLabel, 60);
    return { title, ...branding, ...(description ? { description } : {}), ...(submitLabel ? { submitLabel } : {}), fields, hostable: true };
  }
  const welcomeMessage = shortText(raw.welcomeMessage, 1000);
  return { title, ...branding, ...(description ? { description } : {}), ...(welcomeMessage ? { welcomeMessage } : {}), hostable: true };
}

export type SubmitRequest = { ok: true; body: string } | { ok: false };

export function projectSubmitRequest(kind: 'form' | 'chat', bytes: Uint8Array): SubmitRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { ok: false };
  }
  if (!isRow(parsed)) return { ok: false };
  if (kind === 'form') {
    if (!isRow(parsed.fields)) return { ok: false };
    for (const key of Object.keys(parsed.fields)) if (!FIELD_NAME_PATTERN.test(key)) return { ok: false };
    if (parsed.submissionId !== undefined && (typeof parsed.submissionId !== 'string' || !ID_PATTERN.test(parsed.submissionId))) return { ok: false };
    return { ok: true, body: JSON.stringify({ fields: parsed.fields, ...(typeof parsed.submissionId === 'string' ? { submissionId: parsed.submissionId } : {}) }) };
  }
  if (typeof parsed.message !== 'string' || parsed.message.trim() === '') return { ok: false };
  if (parsed.messageId !== undefined && (typeof parsed.messageId !== 'string' || !ID_PATTERN.test(parsed.messageId))) return { ok: false };
  if (parsed.sessionId !== undefined && (typeof parsed.sessionId !== 'string' || parsed.sessionId.trim() === '' || parsed.sessionId.length > 128)) return { ok: false };
  return {
    ok: true,
    body: JSON.stringify({
      message: parsed.message,
      ...(typeof parsed.messageId === 'string' ? { messageId: parsed.messageId } : {}),
      ...(typeof parsed.sessionId === 'string' ? { sessionId: parsed.sessionId } : {}),
    }),
  };
}

export interface ProjectedResponse {
  status: number;
  body: Record<string, unknown>;
  retryAfter?: string;
}

const UNAVAILABLE: Record<string, unknown> = { ok: false, error: 'unavailable' };

export function projectSubmitResponse(kind: 'form' | 'chat', status: number, text: string, retryAfter: string | null): ProjectedResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const code = isRow(parsed) && typeof parsed.error === 'string' ? parsed.error : undefined;
  if (status >= 200 && status < 300) {
    if (kind === 'chat' && status === 200) {
      const reply = (parsed === undefined ? text.trim() : extractChatReply(parsed)) ?? '';
      if (reply) return { status: 200, body: { ok: true, reply: reply.slice(0, MAX_REPLY_CHARS) } };
    }
    return { status: 200, body: { ok: true, accepted: true } };
  }
  if (status === 409 && code === 'duplicate_submission') return { status: 200, body: { ok: true, duplicate: true } };
  if (status === 503) return { status: 503, body: { ok: false, retryable: true }, retryAfter: '1' };
  if (status === 429) return { status: 429, body: { ok: false, error: 'rate_limited' }, ...(retryAfter && /^\d{1,4}$/.test(retryAfter) ? { retryAfter } : {}) };
  if (status === 400 || status === 422) return { status: 422, body: { ok: false, error: 'invalid_submission' } };
  if (status >= 500) return { status: 502, body: UNAVAILABLE };
  return { status: 404, body: UNAVAILABLE };
}
