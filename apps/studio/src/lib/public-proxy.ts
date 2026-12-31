import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { isLoopbackHost } from './request-guard';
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

export type BoundedRead = { ok: true; bytes: Uint8Array } | { ok: false; reason: 'too_large' | 'timeout' };

export const BODY_READ_TIMEOUT_MS = 10_000;

export async function readBoundedBytes(body: ReadableStream<Uint8Array> | null, maxBytes: number, timeoutMs?: number): Promise<BoundedRead> {
  if (!body) return { ok: true, bytes: new Uint8Array(0) };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline =
    timeoutMs === undefined
      ? undefined
      : new Promise<'timeout'>(resolve => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs);
        });
  try {
    for (;;) {
      const next = deadline ? await Promise.race([reader.read(), deadline]) : await reader.read();
      if (next === 'timeout') {
        void reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'timeout' };
      }
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(next.value);
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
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
export const MAX_TRUSTED_PROXY_HOPS = 16;
export const DIRECT_CLIENT = 'direct';

export type TrustedProxyConfig =
  | { kind: 'header'; header: string }
  | { kind: 'hops'; hops: number }
  | { kind: 'unset' }
  | { kind: 'invalid' };

type Env = Record<string, string | undefined>;

export function trustedProxyConfig(env: Env = process.env): TrustedProxyConfig {
  const header = env.ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER?.trim().toLowerCase() ?? '';
  if (header) return TRUSTED_PROXY_HEADERS.includes(header) ? { kind: 'header', header } : { kind: 'invalid' };
  const rawHops = env.ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS?.trim() ?? '';
  if (!rawHops) return { kind: 'unset' };
  const hops = /^\d{1,2}$/.test(rawHops) ? Number(rawHops) : 0;
  return hops >= 1 && hops <= MAX_TRUSTED_PROXY_HOPS ? { kind: 'hops', hops } : { kind: 'invalid' };
}

export function trustedProxyReady(config: TrustedProxyConfig, env: Env = process.env): boolean {
  if (config.kind === 'header' || config.kind === 'hops') return true;
  return config.kind === 'unset' && env.NODE_ENV !== 'production';
}

export const FORWARDED_CLIENT_HEADER = 'x-archway-forwarded-for';
export const FORWARDED_CLIENT_SIGNATURE_HEADER = 'x-archway-forwarded-signature';
export const MIN_FORWARDED_IP_SECRET_BYTES = 32;

export function signForwardedClient(address: string, secret: string, timestampSec: number): string {
  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0 || !secret) throw new Error('Invalid forwarded client signature parameters');
  const subkey = createHmac('sha256', secret).update('archway.flows.forwarded_client.v1').digest('hex');
  const digest = createHmac('sha256', subkey).update(`${timestampSec}.forwarded-client:${address}`).digest('hex');
  return `t=${timestampSec},v1=${digest}`;
}

export type ForwardedIpSecretConfig = { kind: 'set'; secret: string } | { kind: 'unset' } | { kind: 'invalid' };

export function forwardedIpSecretConfig(env: Env = process.env): ForwardedIpSecretConfig {
  const secret = env.ARCHWAY_FLOWS_FORWARDED_IP_SECRET?.trim() ?? '';
  if (!secret) return { kind: 'unset' };
  if (Buffer.byteLength(secret, 'utf8') < MIN_FORWARDED_IP_SECRET_BYTES) return { kind: 'invalid' };
  return { kind: 'set', secret };
}

export function forwardedIpSecretReady(config: ForwardedIpSecretConfig, env: Env = process.env): boolean {
  if (config.kind === 'set') return true;
  if (config.kind === 'invalid') return false;
  return env.NODE_ENV !== 'production';
}

export function isSingleTenantLoopbackProxyAllowed(
  headers: Headers,
  proxyConfig: TrustedProxyConfig,
  secretConfig: ForwardedIpSecretConfig,
  env: Env = process.env,
): boolean {
  if (env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY !== '1') return false;
  if (proxyConfig.kind === 'invalid' || secretConfig.kind === 'invalid') return false;
  const host = headers.get('host');
  if (!host || !isLoopbackHost(host)) return false;
  const forwardedHost = headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  if (forwardedHost && !isLoopbackHost(forwardedHost)) return false;
  return true;
}

function expandIpv6(address: string): number[] | null {
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (!part) return [];
    const groups: number[] = [];
    for (const piece of part.split(':')) {
      if (piece.includes('.')) {
        const octets = piece.split('.').map(Number);
        if (octets.length !== 4 || octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
        groups.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
        groups.push(parseInt(piece, 16));
      }
    }
    return groups;
  };
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  return [...head, ...Array<number>(halves.length === 2 ? missing : 0).fill(0), ...tail];
}

function mappedIpv4(groups: readonly number[]): string | null {
  if (groups.slice(0, 5).some(group => group !== 0) || groups[5] !== 0xffff) return null;
  return [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join('.');
}

export function normalizeIp(raw: string | null | undefined): string | null {
  let candidate = raw?.trim() ?? '';
  if (!candidate || candidate.length > 64) return null;
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(candidate);
  if (bracketed) candidate = bracketed[1]!;
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(candidate)) candidate = candidate.slice(0, candidate.lastIndexOf(':'));
  candidate = candidate.toLowerCase();
  const family = isIP(candidate);
  if (family === 4) return candidate;
  if (family !== 6) return null;
  const unzoned = candidate.split('%')[0]!;
  const groups = expandIpv6(unzoned);
  if (!groups) return null;
  return mappedIpv4(groups) ?? unzoned;
}

export function addressBucket(address: string): string {
  if (isIP(address) !== 6) return address;
  const groups = expandIpv6(address);
  if (!groups) return address;
  return `${groups
    .slice(0, 4)
    .map(group => group.toString(16).padStart(4, '0'))
    .join(':')}::/64`;
}

export function trustedClientIp(headers: Headers, config: TrustedProxyConfig = trustedProxyConfig()): string | null {
  if (config.kind === 'invalid') return null;
  if (config.kind === 'header') return normalizeIp(headers.get(config.header));
  const hops = config.kind === 'hops' ? config.hops : 1;
  const forwarded = headers.get('x-forwarded-for');
  if (forwarded === null) return null;
  const entries = forwarded.split(',').map(entry => entry.trim());
  if (entries.length < hops) return null;
  return normalizeIp(entries[entries.length - hops]);
}

export function clientAddress(headers: Headers, config: TrustedProxyConfig = trustedProxyConfig()): string {
  const address = trustedClientIp(headers, config);
  return address === null ? DIRECT_CLIENT : addressBucket(address);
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

export type SubmitRequest = { ok: true; body: string } | { ok: false; reason: 'malformed' | 'invalid' };

const INVALID: SubmitRequest = { ok: false, reason: 'invalid' };

function projectParsedSubmit(kind: 'form' | 'chat', parsed: unknown): SubmitRequest {
  if (!isRow(parsed)) return INVALID;
  if (kind === 'form') {
    if (!isRow(parsed.fields)) return INVALID;
    for (const key of Object.keys(parsed.fields)) if (!FIELD_NAME_PATTERN.test(key)) return INVALID;
    if (parsed.submissionId !== undefined && (typeof parsed.submissionId !== 'string' || !ID_PATTERN.test(parsed.submissionId))) return INVALID;
    return { ok: true, body: JSON.stringify({ fields: parsed.fields, ...(typeof parsed.submissionId === 'string' ? { submissionId: parsed.submissionId } : {}) }) };
  }
  if (typeof parsed.message !== 'string' || parsed.message.trim() === '') return INVALID;
  if (parsed.messageId !== undefined && (typeof parsed.messageId !== 'string' || !ID_PATTERN.test(parsed.messageId))) return INVALID;
  if (parsed.sessionId !== undefined && (typeof parsed.sessionId !== 'string' || parsed.sessionId.trim() === '' || parsed.sessionId.length > 128)) return INVALID;
  return {
    ok: true,
    body: JSON.stringify({
      message: parsed.message,
      ...(typeof parsed.messageId === 'string' ? { messageId: parsed.messageId } : {}),
      ...(typeof parsed.sessionId === 'string' ? { sessionId: parsed.sessionId } : {}),
    }),
  };
}

export const MAX_JSON_DEPTH = 32;

export function exceedsJsonDepth(value: unknown, maxDepth: number): boolean {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (typeof node !== 'object' || node === null) continue;
    if (depth >= maxDepth) return true;
    for (const child of Array.isArray(node) ? node : Object.values(node)) stack.push({ node: child, depth: depth + 1 });
  }
  return false;
}

export function projectSubmitRequest(kind: 'form' | 'chat', bytes: Uint8Array): SubmitRequest {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (exceedsJsonDepth(parsed, MAX_JSON_DEPTH)) return { ok: false, reason: 'malformed' };
    return projectParsedSubmit(kind, parsed);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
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
