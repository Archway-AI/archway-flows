import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import { lookup as dnsLookupPromise } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { canonicalizeJson, scanRawSecrets, sha256Hex } from '@archwayai/flows-config';

export const AGENT_CALLBACKS_NAMESPACE = '_agent_callbacks';
export const AGENT_CALLBACK_OUTBOX_NAMESPACE = '_agent_cb_outbox';
export const AGENT_CALLBACK_CURSOR_NAMESPACE = '_agent_cb_cursor';
export const AGENT_CALLBACK_APPROVAL_TS_NAMESPACE = '_agent_cb_approval_ts';
export const AGENT_CALLBACK_PENDING_TX_NAMESPACE = '_agent_cb_pending_tx';
export const SYSTEM_CALLBACK_REGISTRY_ORG_ID = '_sys_agent_callbacks';
export const SYSTEM_CALLBACK_REGISTRY_NAMESPACE = '_sys_callback_orgs';
export const AGENT_CALLBACK_EVENTS = ['run.completed', 'run.failed', 'run.waiting_approval'] as const;
export type AgentCallbackEvent = (typeof AGENT_CALLBACK_EVENTS)[number];

export interface CallbackKeyring {
  readonly primaryKeyId: string;
  readonly keys: Readonly<Record<string, string>>;
  readonly decryptFallbackSecrets?: readonly string[];
}

export type CallbackDeliveryBuildResult =
  | { readonly ok: true; readonly delivery: AgentCallbackDelivery }
  | { readonly ok: false; readonly reason: 'secret_decrypt_failed' | 'payload_blocked' };

export const MAX_CALLBACKS_PER_ORG = 16;
export const MAX_IN_FLIGHT_CALLBACKS = 16;
export const MAX_IN_FLIGHT_CALLBACKS_PER_ORG = 4;
export const MAX_CALLBACK_ATTEMPTS = 5;
export const CALLBACK_LEASE_SECONDS = 30;
export const CALLBACK_TIMEOUT_MS = 5_000;
export const CALLBACK_TOTAL_TIMEOUT_MS = 10_000;

export class CallbackDeliveryError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly retryable = true,
  ) {
    super(message);
    this.name = 'CallbackDeliveryError';
  }
}

export interface StoredAgentCallback {
  readonly id: string;
  readonly version: string;
  readonly url: string;
  readonly events: readonly AgentCallbackEvent[];
  readonly flow_slug: string | null;
  readonly created_at: string;
  readonly created_at_ms: number;
  readonly created_by: string;
  readonly secret_kid?: string;
  readonly secret_iv: string;
  readonly secret_tag: string;
  readonly secret_ct: string;
}

export interface PublicAgentCallback {
  readonly id: string;
  readonly url: string;
  readonly events: readonly AgentCallbackEvent[];
  readonly flow_slug: string | null;
  readonly created_at: string;
  readonly created_by: string;
  readonly signing_secret_configured: true;
}

export interface CallbackRunSnapshot {
  readonly run_record_id: string | null;
  readonly run_id: string | null;
  readonly workflow_id: string | null;
  readonly flow_slug: string | null;
  readonly status: string | null;
  readonly step_id?: string | null;
  readonly error_summary: string | null;
  readonly started_at: string | null;
  readonly finished_at: string | null;
}

export interface AgentCallbackOutboxItem {
  readonly callback_id: string;
  readonly callback_version: string;
  readonly run_record_id: string;
  readonly event: AgentCallbackEvent;
  readonly dedupe_key: string;
  readonly delivery_id: string;
  readonly payload_snapshot: CallbackRunSnapshot;
  readonly attempts: number;
  readonly next_attempt_at: number;
  readonly lease_until: number;
  readonly lease_owner: string | null;
  readonly created_at_sec: number;
}

export interface AgentCallbackDelivery {
  readonly callbackId: string;
  readonly url: string;
  readonly event: AgentCallbackEvent;
  readonly deliveryId: string;
  readonly timestamp: number;
  readonly signature: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type CallbackDnsLookup = (
  hostname: string,
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

export type CallbackSender = (delivery: AgentCallbackDelivery) => Promise<void>;

const CALLBACK_EVENT_SET = new Set<string>(AGENT_CALLBACK_EVENTS);
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.localdomain'];
const SENSITIVE_QUERY_KEY_RE =
  /(?:^|[_\-.])(token|secret|key|apikey|api_key|password|passwd|pwd|auth|sig|signature|jwt|bearer|credential|access_token|private_key)(?:$|[_\-.])/i;
const MINTED_FLOWS_CREDENTIAL_RE = /(?<![A-Za-z0-9_-])(?:flcb|fl[wfc])_[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/;

export function containsMintedFlowsCredential(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (typeof value === 'string') return MINTED_FLOWS_CREDENTIAL_RE.test(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsMintedFlowsCredential(item, depth + 1)) return true;
    }
    return false;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (MINTED_FLOWS_CREDENTIAL_RE.test(k) || containsMintedFlowsCredential(v, depth + 1)) return true;
    }
  }
  return false;
}

export function isValidCallbackEvent(value: unknown): value is AgentCallbackEvent {
  return typeof value === 'string' && CALLBACK_EVENT_SET.has(value);
}

export function callbackEventForStatus(status: string): AgentCallbackEvent | null {
  if (status === 'succeeded') return 'run.completed';
  if (status === 'failed' || status === 'cancelled' || status === 'timed_out' || status === 'start_failed') {
    return 'run.failed';
  }
  if (status === 'waiting_approval') return 'run.waiting_approval';
  return null;
}

export function computeCallbackRetryDelayMs(attempt: number, baseDelayMs = 1_000): number {
  const safeBase = Number.isFinite(baseDelayMs) && baseDelayMs >= 1 ? baseDelayMs : 1_000;
  const factor = Math.min(60, Math.pow(4, Math.max(0, attempt - 1)));
  return Math.round(safeBase * factor);
}

export function extractCallbackRunSnapshot(run: Record<string, unknown>): CallbackRunSnapshot | null {
  const snapshot: CallbackRunSnapshot = {
    run_record_id: typeof run.id === 'string' ? run.id : null,
    run_id: typeof run.run_id === 'string' ? run.run_id : null,
    workflow_id: typeof run.workflow_id === 'string' ? run.workflow_id : null,
    flow_slug: typeof run.flow_slug === 'string' ? run.flow_slug : null,
    status: typeof run.status === 'string' ? run.status : null,
    error_summary: typeof run.error_summary === 'string' ? run.error_summary : null,
    started_at: run.started_at instanceof Date ? run.started_at.toISOString() : typeof run.started_at === 'string' ? run.started_at : null,
    finished_at: run.finished_at instanceof Date ? run.finished_at.toISOString() : typeof run.finished_at === 'string' ? run.finished_at : null,
  };
  if (scanRawSecrets(snapshot).length > 0 || containsMintedFlowsCredential(snapshot)) return null;
  return snapshot;
}

function isPublicIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map(p => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some(n => n < 0 || n > 255)) return false;
  const [a, b, c] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

function parseIpv6Groups(ip: string): number[] | null {
  if (ip.includes('%')) return null;
  let normalized = ip.toLowerCase();
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const v4 = normalized.slice(lastColon + 1);
    const parts = v4.split('.');
    if (parts.length !== 4) return null;
    const octets = parts.map(p => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
    if (octets.some(n => n < 0 || n > 255)) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const segs = part.split(':');
    const out: number[] = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(parseInt(seg, 16));
    }
    return out;
  };
  const left = parsePart(halves[0] ?? '');
  const right = halves.length === 2 ? parsePart(halves[1] ?? '') : [];
  if (!left || !right) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPublicIpv6(ip: string): boolean {
  const groups = parseIpv6Groups(ip);
  if (!groups || groups.length !== 8) return false;
  const g0 = groups[0]!;
  const g1 = groups[1]!;
  if ((g0 & 0xe000) !== 0x2000) return false;
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0002 || g1 === 0x0db8 || (g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) return false;
  if (g0 === 0x2002) return false;
  if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return false;
  return true;
}

export function isPublicIpAddress(rawIp: string): boolean {
  const stripped = rawIp.startsWith('[') && rawIp.endsWith(']') ? rawIp.slice(1, -1) : rawIp;
  const version = isIP(stripped);
  if (version === 4) return isPublicIpv4(stripped);
  if (version === 6) return isPublicIpv6(stripped);
  return false;
}

export function parseAndValidateCallbackUrl(
  rawUrl: unknown,
): { ok: true; url: URL; hostname: string } | { ok: false; error: string } {
  if (typeof rawUrl !== 'string' || rawUrl.length < 12 || rawUrl.length > 512 || /[\s\x00-\x1f\x7f]/.test(rawUrl)) {
    return { ok: false, error: 'invalid_callback_url' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'invalid_callback_url' };
  }
  if (parsed.protocol !== 'https:') return { ok: false, error: 'callback_https_required' };
  if (parsed.username !== '' || parsed.password !== '') return { ok: false, error: 'callback_credentials_forbidden' };
  if (parsed.port !== '' && parsed.port !== '443') return { ok: false, error: 'callback_port_forbidden' };
  if (parsed.hash !== '') return { ok: false, error: 'invalid_callback_url' };
  const canonical = parsed.toString();
  if (canonical.length < 12 || canonical.length > 512) {
    return { ok: false, error: 'invalid_callback_url' };
  }
  if (
    scanRawSecrets(rawUrl).length > 0 ||
    scanRawSecrets(canonical).length > 0 ||
    containsMintedFlowsCredential(rawUrl) ||
    containsMintedFlowsCredential(canonical)
  ) {
    return { ok: false, error: 'callback_credentials_forbidden' };
  }
  for (const [paramName, paramVal] of parsed.searchParams.entries()) {
    if (
      SENSITIVE_QUERY_KEY_RE.test(paramName) ||
      scanRawSecrets(paramVal).length > 0 ||
      containsMintedFlowsCredential(paramVal)
    ) {
      return { ok: false, error: 'callback_credentials_forbidden' };
    }
  }
  const host = parsed.hostname.replace(/\.+$/, '').toLowerCase();
  if (!host || host === 'localhost' || BLOCKED_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) {
    return { ok: false, error: 'callback_host_forbidden' };
  }
  const ipLiteral = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(ipLiteral) !== 0) {
    if (!isPublicIpAddress(ipLiteral)) return { ok: false, error: 'callback_host_forbidden' };
    return { ok: true, url: parsed, hostname: ipLiteral };
  }
  if (!host.includes('.')) return { ok: false, error: 'callback_host_forbidden' };
  return { ok: true, url: parsed, hostname: host };
}

export function verifyPublicDnsRecords(
  records: ReadonlyArray<{ address: string; family: number }> | null | undefined,
): { ok: true; addresses: Array<{ address: string; family: 4 | 6 }> } | { ok: false; error: CallbackDeliveryError } {
  if (!records || records.length === 0) {
    return { ok: false, error: new CallbackDeliveryError('callback_dns_unresolved', undefined, true) };
  }
  const verified: Array<{ address: string; family: 4 | 6 }> = [];
  for (const record of records) {
    if (!isPublicIpAddress(record.address)) {
      return { ok: false, error: new CallbackDeliveryError('callback_host_forbidden', undefined, false) };
    }
    const fam = isIP(record.address);
    if (fam !== 4 && fam !== 6) {
      return { ok: false, error: new CallbackDeliveryError('callback_host_forbidden', undefined, false) };
    }
    verified.push({ address: record.address, family: fam });
  }
  return { ok: true, addresses: verified };
}

export async function resolveAndAssertPublicAddresses(
  hostname: string,
  lookupFn?: CallbackDnsLookup,
  timeoutMs = CALLBACK_TIMEOUT_MS,
): Promise<Array<{ address: string; family: 4 | 6 }>> {
  const literalVersion = isIP(hostname);
  if (literalVersion !== 0) {
    if (!isPublicIpAddress(hostname)) throw new CallbackDeliveryError('callback_host_forbidden', undefined, false);
    return [{ address: hostname, family: literalVersion as 4 | 6 }];
  }
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : CALLBACK_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const lookupPromise = lookupFn
    ? lookupFn(hostname)
    : dnsLookupPromise(hostname, { all: true, verbatim: true });
  const records = await Promise.race([
    lookupPromise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new CallbackDeliveryError('callback_dns_timeout', undefined, true)), safeTimeout);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  const checked = verifyPublicDnsRecords(records);
  if (!checked.ok) throw checked.error;
  return checked.addresses;
}

function deriveCallbackKey(masterSecret: string): Buffer {
  return createHmac('sha256', masterSecret).update('archway.flows.agent_callback_key.v1').digest();
}

function deriveKeyFingerprint(secret: string): string {
  return `k1_${createHash('sha256').update('archway.flows.cb_kid.v1:').update(secret, 'utf8').digest('hex').slice(0, 16)}`;
}

export function buildCallbackKeyring(
  primarySecret: string,
  previousSecrets?: readonly string[],
  explicit?: CallbackKeyring,
): CallbackKeyring {
  const keys: Record<string, string> = {};
  const decryptFallbackSecrets: string[] = [];
  let primaryKeyId: string;
  if (explicit !== undefined) {
    if (
      typeof explicit.primaryKeyId !== 'string' ||
      explicit.primaryKeyId.length === 0 ||
      typeof explicit.keys[explicit.primaryKeyId] !== 'string' ||
      explicit.keys[explicit.primaryKeyId]!.length === 0
    ) {
      throw new Error('Callback encryption keyring must include a non-empty primaryKeyId and matching key');
    }
    primaryKeyId = explicit.primaryKeyId;
    for (const [kid, secret] of Object.entries(explicit.keys)) {
      if (kid.length === 0 || typeof secret !== 'string' || secret.length === 0) {
        throw new Error('Callback encryption keyring contains an invalid key entry');
      }
      keys[kid] = secret;
    }
    if (explicit.decryptFallbackSecrets) {
      for (const secret of explicit.decryptFallbackSecrets) {
        if (typeof secret === 'string' && secret.length > 0 && !decryptFallbackSecrets.includes(secret)) {
          decryptFallbackSecrets.push(secret);
        }
      }
    }
    if (typeof primarySecret === 'string' && primarySecret.length > 0 && !decryptFallbackSecrets.includes(primarySecret)) {
      decryptFallbackSecrets.push(primarySecret);
    }
  } else {
    primaryKeyId = deriveKeyFingerprint(primarySecret);
    keys[primaryKeyId] = primarySecret;
  }
  if (previousSecrets) {
    for (const prev of previousSecrets) {
      if (typeof prev === 'string' && prev.length > 0) {
        if (explicit !== undefined) {
          if (!decryptFallbackSecrets.includes(prev)) decryptFallbackSecrets.push(prev);
        } else {
          const fp = deriveKeyFingerprint(prev);
          if (!keys[fp]) keys[fp] = prev;
        }
      }
    }
  }
  return {
    primaryKeyId,
    keys,
    ...(decryptFallbackSecrets.length > 0 ? { decryptFallbackSecrets } : {}),
  };
}

export function parseCallbackEncryptionKeyringEnv(
  rawKeys: string | undefined,
  rawPrimaryKeyId: string | undefined,
): CallbackKeyring | undefined {
  const trimmedKeys = rawKeys?.trim() || undefined;
  const trimmedPrimaryId = rawPrimaryKeyId?.trim() || undefined;
  if (!trimmedKeys) {
    if (trimmedPrimaryId) {
      throw new Error('ARCHWAY_FLOWS_CALLBACK_ENCRYPTION_KEY_ID requires ARCHWAY_FLOWS_CALLBACK_ENCRYPTION_KEYS');
    }
    return undefined;
  }
  const keys: Record<string, string> = {};
  for (const entry of trimmedKeys.split(',')) {
    const idx = entry.indexOf('=');
    if (idx <= 0) throw new Error('Invalid ARCHWAY_FLOWS_CALLBACK_ENCRYPTION_KEYS entry');
    const kid = entry.slice(0, idx).trim();
    const secret = entry.slice(idx + 1).trim();
    if (!kid || !secret) throw new Error('Invalid ARCHWAY_FLOWS_CALLBACK_ENCRYPTION_KEYS entry');
    keys[kid] = secret;
  }
  const primaryKeyId = trimmedPrimaryId ?? Object.keys(keys)[0];
  if (!primaryKeyId || !keys[primaryKeyId]) {
    throw new Error('ARCHWAY_FLOWS_CALLBACK_ENCRYPTION_KEY_ID must match a key in ARCHWAY_FLOWS_CALLBACK_ENCRYPTION_KEYS');
  }
  return { primaryKeyId, keys };
}

function resolveKeyring(secretOrKeyring: string | CallbackKeyring): CallbackKeyring {
  return typeof secretOrKeyring === 'string' ? buildCallbackKeyring(secretOrKeyring) : secretOrKeyring;
}

export function generateCallbackSigningSecret(): string {
  return `flcb_${randomBytes(24).toString('base64url')}`;
}

export function encryptCallbackSecret(
  signingSecret: string,
  masterSecretOrKeyring: string | CallbackKeyring,
  orgId: string,
  callbackId: string,
): { secret_kid: string; secret_iv: string; secret_tag: string; secret_ct: string } {
  const keyring = resolveKeyring(masterSecretOrKeyring);
  const activeSecret = keyring.keys[keyring.primaryKeyId];
  if (!activeSecret) throw new Error('Primary callback encryption key is missing');
  const key = deriveCallbackKey(activeSecret);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${orgId}:${callbackId}`, 'utf8'));
  const ct = Buffer.concat([cipher.update(signingSecret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    secret_kid: keyring.primaryKeyId,
    secret_iv: iv.toString('base64url'),
    secret_tag: tag.toString('base64url'),
    secret_ct: ct.toString('base64url'),
  };
}

function decryptWithSingleSecret(
  stored: Pick<StoredAgentCallback, 'id' | 'secret_iv' | 'secret_tag' | 'secret_ct'>,
  masterSecret: string,
  orgId: string,
): string | null {
  try {
    const key = deriveCallbackKey(masterSecret);
    const iv = Buffer.from(stored.secret_iv, 'base64url');
    const tag = Buffer.from(stored.secret_tag, 'base64url');
    const ct = Buffer.from(stored.secret_ct, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`${orgId}:${stored.id}`, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function decryptCallbackSecret(
  stored: Pick<StoredAgentCallback, 'id' | 'secret_kid' | 'secret_iv' | 'secret_tag' | 'secret_ct'>,
  masterSecretOrKeyring: string | CallbackKeyring,
  orgId: string,
): string | null {
  const keyring = resolveKeyring(masterSecretOrKeyring);
  const tried = new Set<string>();
  const tryKey = (secret: string | undefined): string | null => {
    if (!secret || tried.has(secret)) return null;
    tried.add(secret);
    return decryptWithSingleSecret(stored, secret, orgId);
  };
  if (stored.secret_kid) {
    const direct = tryKey(keyring.keys[stored.secret_kid]);
    if (direct !== null) return direct;
  }
  const primary = tryKey(keyring.keys[keyring.primaryKeyId]);
  if (primary !== null) return primary;
  for (const secret of Object.values(keyring.keys)) {
    const candidate = tryKey(secret);
    if (candidate !== null) return candidate;
  }
  if (keyring.decryptFallbackSecrets) {
    for (const secret of keyring.decryptFallbackSecrets) {
      const candidate = tryKey(secret);
      if (candidate !== null) return candidate;
    }
  }
  return null;
}

export function toPublicAgentCallback(stored: StoredAgentCallback): PublicAgentCallback {
  let publicUrl = stored.url;
  try {
    const parsed = new URL(stored.url);
    publicUrl = `${parsed.origin}${parsed.pathname}`;
  } catch {
  }
  return {
    id: stored.id,
    url: publicUrl,
    events: stored.events,
    flow_slug: stored.flow_slug,
    created_at: stored.created_at,
    created_by: stored.created_by,
    signing_secret_configured: true,
  };
}

export function signCallbackPayload(rawBody: string, signingSecret: string, timestampSec: number): string {
  const sig = createHmac('sha256', signingSecret).update(`${timestampSec}.${rawBody}`).digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

export function callbackPayloadSha256(payload: unknown): string {
  return `sha256:${sha256Hex(canonicalizeJson(payload))}`;
}

export function buildSignedCallbackDeliveryFromSnapshot(
  stored: StoredAgentCallback,
  masterSecretOrKeyring: string | CallbackKeyring,
  orgId: string,
  event: AgentCallbackEvent,
  snapshot: CallbackRunSnapshot,
  nowSec: number,
  explicitDeliveryId?: string,
): CallbackDeliveryBuildResult {
  const signingSecret = decryptCallbackSecret(stored, masterSecretOrKeyring, orgId);
  if (!signingSecret) return { ok: false, reason: 'secret_decrypt_failed' };
  const deliveryId = explicitDeliveryId ?? `cbdel_${randomUUID()}`;
  const payload: Record<string, unknown> = {
    event,
    delivery_id: deliveryId,
    timestamp: nowSec,
    org_id: orgId,
    ...snapshot,
  };
  if (scanRawSecrets(payload).length > 0 || containsMintedFlowsCredential(payload)) return { ok: false, reason: 'payload_blocked' };
  const body = JSON.stringify(payload);
  const signature = signCallbackPayload(body, signingSecret, nowSec);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': 'Archway-Flows-Callback/1.0',
    'x-archway-event': event,
    'x-archway-delivery-id': deliveryId,
    'x-archway-signature': signature,
  };
  return {
    ok: true,
    delivery: {
      callbackId: stored.id,
      url: stored.url,
      event,
      deliveryId,
      timestamp: nowSec,
      signature,
      headers,
      body,
      payload,
    },
  };
}

export function isRetryableCallbackError(error: unknown): boolean {
  if (error instanceof CallbackDeliveryError) return error.retryable;
  if (error instanceof Error && error.message === 'callback_host_forbidden') return false;
  return true;
}

export function sendSignedCallbackHttps(
  delivery: AgentCallbackDelivery,
  lookupFn?: CallbackDnsLookup,
  options?: { totalTimeoutMs?: number },
): Promise<void> {
  const validated = parseAndValidateCallbackUrl(delivery.url);
  if (!validated.ok) return Promise.reject(new CallbackDeliveryError(validated.error, undefined, false));
  const { url, hostname } = validated;
  const totalTimeoutMs =
    options?.totalTimeoutMs !== undefined && Number.isFinite(options.totalTimeoutMs) && options.totalTimeoutMs >= 10
      ? Math.min(CALLBACK_TOTAL_TIMEOUT_MS, Math.round(options.totalTimeoutMs))
      : CALLBACK_TOTAL_TIMEOUT_MS;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let totalTimer: ReturnType<typeof setTimeout> | null = null;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (totalTimer) clearTimeout(totalTimer);
      if (err) reject(err);
      else resolve();
    };
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
        headers: {
          ...delivery.headers,
          'content-length': String(Buffer.byteLength(delivery.body, 'utf8')),
        },
        timeout: Math.min(CALLBACK_TIMEOUT_MS, totalTimeoutMs),
        lookup: (host, lookupOpts, cb) => {
          const allRequested = typeof lookupOpts === 'object' && lookupOpts !== null && lookupOpts.all === true;
          const finish = (err: NodeJS.ErrnoException | null, addresses?: Array<{ address: string; family: 4 | 6 }>) => {
            if (settled) return;
            if (err || !addresses || addresses.length === 0) {
              cb(err ?? new CallbackDeliveryError('callback_host_forbidden', undefined, false), '', 4);
              return;
            }
            if (allRequested) {
              cb(null, addresses);
            } else {
              cb(null, addresses[0]!.address, addresses[0]!.family);
            }
          };
          const handleRecords = (records: ReadonlyArray<{ address: string; family: number }>) => {
            const checked = verifyPublicDnsRecords(records);
            if (!checked.ok) {
              finish(checked.error);
              return;
            }
            finish(null, checked.addresses);
          };
          if (lookupFn) {
            void lookupFn(host).then(handleRecords, err => finish(err instanceof Error ? err : new CallbackDeliveryError('callback_dns_unresolved', undefined, true)));
          } else {
            dnsLookup(host, { all: true, verbatim: true }, (err, records) => {
              if (err) {
                finish(err);
                return;
              }
              handleRecords(records);
            });
          }
        },
      },
      res => {
        const status = res.statusCode ?? 0;
        res.destroy();
        if (status >= 200 && status < 300) {
          done();
        } else {
          const retryable = status === 408 || status === 429 || status >= 500;
          done(new CallbackDeliveryError(`callback_http_${status}`, status, retryable));
        }
      },
    );
    totalTimer = setTimeout(() => {
      const err = new CallbackDeliveryError('callback_timeout', undefined, true);
      req.destroy(err);
      done(err);
    }, totalTimeoutMs);
    totalTimer.unref?.();
    req.once('timeout', () => {
      const err = new CallbackDeliveryError('callback_timeout', undefined, true);
      req.destroy(err);
      done(err);
    });
    req.once('error', err => {
      done(err instanceof Error ? err : new CallbackDeliveryError('callback_request_error', undefined, true));
    });
    req.end(delivery.body);
  });
}
