import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalizeJson } from '@archwayai/flows-config';
import { isObject } from '@archwayai/flows-extensions';
import type { AgentWarrant, WarrantVerifier } from './connect-tools.js';
import { AgentError } from './provider.js';
import { assertSafeObject, raceAbort, readJson, safeUrl } from './util.js';

export const STANDALONE_ACTION_PREFIX = 'local_act_' as const;
export const STANDALONE_WARRANT_AGENT_ID = 'archway-flows-standalone' as const;

export type GovernanceMode = 'action_ledger' | 'standalone' | 'disabled';
export type ActionCompletionStatus = 'succeeded' | 'failed' | 'unknown';

export type ActionCompleter = (
  params: { orgId: string; actionId: string; warrant: AgentWarrant; status: ActionCompletionStatus },
  signal?: AbortSignal,
) => Promise<void>;

export interface WarrantClaims {
  warrantId: string;
  actionId: string;
  orgId: string;
  agentId: string;
  action: string;
  payloadSha256: string;
  issuedAt: string;
  expiresAt: string;
  nbf?: string | number;
  exp?: string | number;
  tool?: string;
  schemaHash?: string;
}

export interface StandaloneActionCompletionRecord {
  readonly actionId: string;
  readonly orgId: string;
  readonly status: 'in_flight' | ActionCompletionStatus;
  readonly verifiedAt: string;
  readonly completedAt?: string;
}

export interface GovernanceAdapter {
  readonly mode: GovernanceMode;
  readonly warrantVerifier?: WarrantVerifier;
  readonly completeAction?: ActionCompleter;
  readonly getStandaloneRecord?: (actionId: string) => StandaloneActionCompletionRecord | undefined;
}

export interface VerifyWarrantTokenOptions {
  readonly nowMs?: number;
  readonly expectedOrgId?: string;
  readonly expectedActionId?: string;
  readonly expectedAgentId?: string;
  readonly expectedPayloadSha256?: string;
  readonly expectedTool?: string;
  readonly expectedSchemaHash?: string;
}

export interface StandaloneGovernanceOptions {
  readonly internalAuthSecret: string;
  readonly expectedAgentId?: string;
  readonly now?: () => number;
  readonly maxConsumedEntries?: number;
}

export interface ActionLedgerGovernanceOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly allowLoopbackHttp?: boolean;
  readonly allowInsecureLocalhostForTests?: boolean;
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

const ACTION_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const ALLOWED_CLAIM_KEYS = new Set([
  'warrantId',
  'actionId',
  'orgId',
  'agentId',
  'action',
  'payloadSha256',
  'issuedAt',
  'expiresAt',
  'nbf',
  'exp',
  'tool',
  'schemaHash',
]);

function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function parseStrictBase64Url(segment: string): Buffer | null {
  if (!segment || !BASE64URL_RE.test(segment)) return null;
  const decoded = Buffer.from(segment, 'base64url');
  return decoded.toString('base64url') === segment ? decoded : null;
}

function parseRfc3339Ms(value: unknown): number | null {
  if (typeof value !== 'string' || !RFC3339_RE.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseEpochOrRfc3339Ms(value: unknown): number | null {
  if (typeof value === 'string') return parseRfc3339Ms(value);
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1_000_000_000_000 ? Math.trunc(value * 1000) : Math.trunc(value);
  }
  return null;
}

function parseHeaderToken(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`${label} is invalid`);
  }
  return trimmed;
}

/**
 * Derive the built-in standalone approval HMAC-SHA256 key identically to
 * `crates/flows-worker/src/ledger.rs::derive_standalone_approval_secret`.
 */
export function deriveStandaloneApprovalSecret(internalAuthSecret: string): string {
  if (typeof internalAuthSecret !== 'string' || internalAuthSecret.length === 0) {
    throw new Error('Internal authentication secret is required');
  }
  return createHash('sha256')
    .update('archway-flows-standalone-warrant-v1:', 'utf8')
    .update(internalAuthSecret, 'utf8')
    .digest('hex');
}

function validateClaimsObject(
  raw: unknown,
): { ok: true; claims: WarrantClaims; startMs: number; endMs: number } | { ok: false; reason: string } {
  if (!isObject(raw) || !assertSafeObject(raw)) {
    return { ok: false, reason: 'invalid_payload_shape' };
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CLAIM_KEYS.has(key)) {
      return { ok: false, reason: 'invalid_payload_shape' };
    }
  }
  const requiredFields = [
    ['warrantId', 'missing_warrantId'],
    ['actionId', 'missing_actionId'],
    ['orgId', 'missing_orgId'],
    ['agentId', 'missing_agentId'],
    ['action', 'missing_action'],
    ['payloadSha256', 'missing_payloadSha256'],
  ] as const;
  for (const [field, reason] of requiredFields) {
    const value = raw[field];
    if (typeof value !== 'string' || value.length === 0) {
      return { ok: false, reason };
    }
  }
  const payloadSha256 = raw.payloadSha256 as string;
  if (!HEX64_RE.test(payloadSha256)) {
    return { ok: false, reason: 'invalid_payload_sha256' };
  }

  let issuedAtMs: number | null = null;
  if (raw.issuedAt !== undefined) {
    if (typeof raw.issuedAt !== 'string' || raw.issuedAt.length === 0) {
      return { ok: false, reason: 'missing_issuedAt' };
    }
    issuedAtMs = parseRfc3339Ms(raw.issuedAt);
    if (issuedAtMs === null) return { ok: false, reason: 'invalid_issued_at' };
  }
  let nbfMs: number | null = null;
  if (raw.nbf !== undefined) {
    nbfMs = parseEpochOrRfc3339Ms(raw.nbf);
    if (nbfMs === null) return { ok: false, reason: 'invalid_issued_at' };
  }
  if (issuedAtMs === null && nbfMs === null) {
    return { ok: false, reason: 'missing_issuedAt' };
  }

  let expiresAtMs: number | null = null;
  if (raw.expiresAt !== undefined) {
    if (typeof raw.expiresAt !== 'string' || raw.expiresAt.length === 0) {
      return { ok: false, reason: 'missing_expiresAt' };
    }
    expiresAtMs = parseRfc3339Ms(raw.expiresAt);
    if (expiresAtMs === null) return { ok: false, reason: 'invalid_expires_at' };
  }
  let expMs: number | null = null;
  if (raw.exp !== undefined) {
    expMs = parseEpochOrRfc3339Ms(raw.exp);
    if (expMs === null) return { ok: false, reason: 'invalid_expires_at' };
  }
  if (expiresAtMs === null && expMs === null) {
    return { ok: false, reason: 'missing_expiresAt' };
  }

  const startMs = issuedAtMs !== null && nbfMs !== null
    ? Math.max(issuedAtMs, nbfMs)
    : (issuedAtMs ?? nbfMs)!;
  const endMs = expiresAtMs !== null && expMs !== null
    ? Math.min(expiresAtMs, expMs)
    : (expiresAtMs ?? expMs)!;
  if (startMs >= endMs) {
    return { ok: false, reason: 'invalid_warrant_window' };
  }

  if (raw.tool !== undefined && (typeof raw.tool !== 'string' || raw.tool.trim().length === 0)) {
    return { ok: false, reason: 'invalid_payload_shape' };
  }
  if (raw.schemaHash !== undefined && (typeof raw.schemaHash !== 'string' || !SHA256_DIGEST_RE.test(raw.schemaHash))) {
    return { ok: false, reason: 'invalid_payload_shape' };
  }

  const claims: WarrantClaims = {
    warrantId: raw.warrantId as string,
    actionId: raw.actionId as string,
    orgId: raw.orgId as string,
    agentId: raw.agentId as string,
    action: raw.action as string,
    payloadSha256,
    issuedAt: typeof raw.issuedAt === 'string' ? raw.issuedAt : new Date(startMs).toISOString(),
    expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : new Date(endMs).toISOString(),
    ...(raw.nbf !== undefined ? { nbf: raw.nbf as string | number } : {}),
    ...(raw.exp !== undefined ? { exp: raw.exp as string | number } : {}),
    ...(typeof raw.tool === 'string' ? { tool: raw.tool } : {}),
    ...(typeof raw.schemaHash === 'string' ? { schemaHash: raw.schemaHash } : {}),
  };
  return { ok: true, claims, startMs, endMs };
}

/**
 * Sign a `war_v1.<base64url(canonical_json)>.<base64url(hmac_sha256)>` warrant token
 * matching `crates/flows-worker/src/ledger.rs::sign_warrant` bit-for-bit.
 */
export function signWarrantToken(claims: WarrantClaims, secret: string): string {
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) {
    throw new Error('Warrant signing secret must be at least 32 bytes');
  }
  const validated = validateClaimsObject(claims);
  if (!validated.ok) {
    throw new Error(`Invalid warrant claims: ${validated.reason}`);
  }
  const canonical = canonicalizeJson(claims);
  const encoded = Buffer.from(canonical, 'utf8').toString('base64url');
  const body = `war_v1.${encoded}`;
  const signature = createHmac('sha256', secret).update(body, 'utf8').digest('base64url');
  return `${body}.${signature}`;
}

/**
 * Sign a built-in standalone approval warrant using the key derived from `ARCHWAY_FLOWS_INTERNAL_SECRET`.
 */
export function signStandaloneWarrant(
  claims: Omit<WarrantClaims, 'agentId'> & { agentId?: string },
  internalAuthSecret: string,
): string {
  if (!claims.actionId.startsWith(STANDALONE_ACTION_PREFIX) || !ACTION_ID_RE.test(claims.actionId)) {
    throw new Error(`Standalone warrant actionId must start with "${STANDALONE_ACTION_PREFIX}"`);
  }
  const fullClaims: WarrantClaims = {
    ...claims,
    agentId: claims.agentId ?? STANDALONE_WARRANT_AGENT_ID,
  };
  return signWarrantToken(fullClaims, deriveStandaloneApprovalSecret(internalAuthSecret));
}

/**
 * Verify a `war_v1.*` warrant token identically to
 * `crates/flows-worker/src/ledger.rs::verify_warrant_token` using constant-time HMAC verification.
 */
export function verifyWarrantToken(
  token: string,
  secret: string,
  options: VerifyWarrantTokenOptions = {},
): { ok: true; claims: WarrantClaims; startMs: number; endMs: number } | { ok: false; reason: string } {
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) {
    return { ok: false, reason: 'invalid_secret' };
  }
  if (typeof token !== 'string' || !token.startsWith('war_v1.')) {
    return { ok: false, reason: 'malformed_warrant' };
  }
  const rest = token.slice('war_v1.'.length);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot === rest.length - 1) {
    return { ok: false, reason: 'malformed_warrant' };
  }
  const encoded = rest.slice(0, dot);
  const signature = rest.slice(dot + 1);
  if (signature.includes('.')) {
    return { ok: false, reason: 'malformed_warrant' };
  }

  const providedSig = parseStrictBase64Url(signature);
  if (!providedSig) {
    return { ok: false, reason: 'invalid_signature' };
  }
  const expectedSig = createHmac('sha256', secret)
    .update('war_v1.', 'utf8')
    .update(encoded, 'utf8')
    .digest();
  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  const payloadBytes = parseStrictBase64Url(encoded);
  if (!payloadBytes) {
    return { ok: false, reason: 'invalid_payload_json' };
  }
  const payloadText = payloadBytes.toString('utf8');
  if (payloadText.trimStart().startsWith('[')) {
    return { ok: false, reason: 'invalid_payload_shape' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText) as unknown;
  } catch {
    return { ok: false, reason: 'invalid_payload_json' };
  }
  const validated = validateClaimsObject(parsed);
  if (!validated.ok) return validated;

  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    return { ok: false, reason: 'invalid_now' };
  }
  if (nowMs < validated.startMs) {
    return { ok: false, reason: 'warrant_not_yet_valid' };
  }
  if (nowMs >= validated.endMs) {
    return { ok: false, reason: 'warrant_expired' };
  }

  const { claims } = validated;
  if (options.expectedOrgId !== undefined && claims.orgId !== options.expectedOrgId) {
    return { ok: false, reason: 'org_mismatch' };
  }
  if (options.expectedActionId !== undefined && claims.actionId !== options.expectedActionId) {
    return { ok: false, reason: 'action_id_mismatch' };
  }
  if (options.expectedAgentId !== undefined && claims.agentId !== options.expectedAgentId) {
    return { ok: false, reason: 'agent_id_mismatch' };
  }
  if (
    options.expectedPayloadSha256 !== undefined &&
    !constantTimeEqual(claims.payloadSha256, options.expectedPayloadSha256)
  ) {
    return { ok: false, reason: 'payload_digest_mismatch' };
  }
  if (options.expectedTool !== undefined && claims.tool !== undefined && claims.tool !== options.expectedTool) {
    return { ok: false, reason: 'tool_mismatch' };
  }
  if (
    options.expectedSchemaHash !== undefined &&
    claims.schemaHash !== undefined &&
    !constantTimeEqual(claims.schemaHash, options.expectedSchemaHash)
  ) {
    return { ok: false, reason: 'schema_hash_mismatch' };
  }

  return validated;
}

interface InternalStandaloneRecord {
  actionId: string;
  orgId: string;
  status: 'in_flight' | ActionCompletionStatus;
  verifiedAt: string;
  completedAt?: string;
  expiresAtMs: number;
  tokenSha256: string;
}

/**
 * Mode B: Built-in standalone HMAC-SHA256 approval governance with bounded
 * single-use replay protection and local completion sealing.
 */
export function createStandaloneGovernance(options: StandaloneGovernanceOptions): GovernanceAdapter {
  const secret = deriveStandaloneApprovalSecret(options.internalAuthSecret);
  const expectedAgentId = options.expectedAgentId ?? STANDALONE_WARRANT_AGENT_ID;
  const now = options.now ?? Date.now;
  const maxEntries = options.maxConsumedEntries ?? 10_000;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new Error('maxConsumedEntries must be a positive integer');
  }
  const records = new Map<string, InternalStandaloneRecord>();

  const STALE_IN_FLIGHT_GRACE_MS = 300_000;
  const pruneExpired = (nowMs: number): void => {
    for (const [key, entry] of records) {
      const expiredCompleted = entry.status !== 'in_flight' && entry.expiresAtMs <= nowMs;
      const staleInFlight = entry.status === 'in_flight' && entry.expiresAtMs + STALE_IN_FLIGHT_GRACE_MS <= nowMs;
      if (expiredCompleted || staleInFlight) {
        records.delete(key);
      }
    }
  };

  const warrantVerifier: WarrantVerifier = async (params) => {
    const actionId = params.warrant.actionId;
    const warrantToken = params.warrant.warrantToken;
    if (!ACTION_ID_RE.test(actionId) || !actionId.startsWith(STANDALONE_ACTION_PREFIX)) {
      return { ok: false, reason: 'invalid_standalone_action_id' };
    }
    if (typeof warrantToken !== 'string' || !warrantToken.trim()) {
      return { ok: false, reason: 'missing_warrant_token' };
    }
    const nowMs = now();
    const verified = verifyWarrantToken(warrantToken, secret, {
      nowMs,
      expectedOrgId: params.orgId,
      expectedActionId: actionId,
      expectedAgentId,
      expectedPayloadSha256: params.warrant.payloadSha256,
      expectedTool: params.toolName,
      expectedSchemaHash: params.schemaHash,
    });
    if (!verified.ok) {
      return { ok: false, reason: verified.reason };
    }
    if (params.warrant.warrantId !== undefined && verified.claims.warrantId !== params.warrant.warrantId) {
      return { ok: false, reason: 'warrant_id_mismatch' };
    }
    pruneExpired(nowMs);
    if (records.has(actionId)) {
      return { ok: false, reason: 'warrant_already_consumed' };
    }
    if (records.size >= maxEntries) {
      return { ok: false, reason: 'standalone_store_capacity_exceeded' };
    }
    records.set(actionId, {
      actionId,
      orgId: params.orgId,
      status: 'in_flight',
      verifiedAt: new Date(nowMs).toISOString(),
      expiresAtMs: verified.endMs,
      tokenSha256: sha256Hex(warrantToken),
    });
    return { ok: true, actionId };
  };

  const completeAction: ActionCompleter = async (params) => {
    const record = records.get(params.actionId);
    if (
      !record ||
      record.orgId !== params.orgId ||
      record.status !== 'in_flight' ||
      typeof params.warrant.warrantToken !== 'string' ||
      !constantTimeEqual(sha256Hex(params.warrant.warrantToken), record.tokenSha256) ||
      (params.status !== 'succeeded' && params.status !== 'failed' && params.status !== 'unknown')
    ) {
      throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Standalone action completion rejected');
    }
    record.status = params.status;
    record.completedAt = new Date(now()).toISOString();
  };

  const getStandaloneRecord = (actionId: string): StandaloneActionCompletionRecord | undefined => {
    const entry = records.get(actionId);
    if (!entry) return undefined;
    return {
      actionId: entry.actionId,
      orgId: entry.orgId,
      status: entry.status,
      verifiedAt: entry.verifiedAt,
      ...(entry.completedAt !== undefined ? { completedAt: entry.completedAt } : {}),
    };
  };

  return {
    mode: 'standalone',
    warrantVerifier,
    completeAction,
    getStandaloneRecord,
  };
}

function buildLedgerEndpoint(baseUrl: URL, v1Suffix: string): URL {
  const endpoint = new URL(baseUrl.toString());
  const trimmed = endpoint.pathname.replace(/\/+$/, '');
  const prefix = trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
  endpoint.pathname = `${prefix}/v1/${v1Suffix}`;
  endpoint.search = '';
  endpoint.hash = '';
  return endpoint;
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number | undefined): AbortSignal {
  if (signal && timeoutMs !== undefined) {
    return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  }
  if (signal) return signal;
  return AbortSignal.timeout(timeoutMs ?? 15_000);
}

/**
 * Mode A: External Archway Action Ledger HTTP governance adapter
 * (`POST /v1/warrants/verify` and `POST /v1/actions/:id/complete`).
 */
export function createActionLedgerGovernance(options: ActionLedgerGovernanceOptions): GovernanceAdapter {
  const baseUrl = safeUrl(options.baseUrl, options.allowInsecureLocalhostForTests, options.allowLoopbackHttp);
  baseUrl.search = '';
  baseUrl.hash = '';
  const apiKey = parseHeaderToken(options.apiKey, 'ACTION_LEDGER_API_KEY');
  const fetchImpl = options.fetch ?? fetch;
  const maxResponseBytes = options.maxResponseBytes ?? 512 * 1024;
  const requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  const now = options.now ?? Date.now;
  const verifyUrl = buildLedgerEndpoint(baseUrl, 'warrants/verify');

  const warrantVerifier: WarrantVerifier = async (params, signal) => {
    const actionId = params.warrant.actionId;
    const warrantToken = params.warrant.warrantToken;
    if (!ACTION_ID_RE.test(actionId)) {
      return { ok: false, reason: 'invalid_action_id' };
    }
    if (typeof warrantToken !== 'string' || !warrantToken.trim()) {
      return { ok: false, reason: 'missing_warrant_token' };
    }
    const nowMs = now();
    const outerExpMs = params.warrant.expiresAt !== undefined
      ? new Date(params.warrant.expiresAt).getTime()
      : NaN;
    if (!Number.isFinite(outerExpMs) || outerExpMs <= nowMs) {
      return { ok: false, reason: 'warrant_expired' };
    }

    const combined = combineSignal(signal, requestTimeoutMs);
    let response: Response | undefined;
    try {
      response = await raceAbort(
        fetchImpl(verifyUrl, {
          method: 'POST',
          redirect: 'error',
          signal: combined,
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ warrant: warrantToken }),
        }),
        combined,
      );
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        return { ok: false, reason: `ledger_http_${response.status}` };
      }
      const data = await readJson(response, maxResponseBytes, combined);
      if (!isObject(data) || !assertSafeObject(data) || data.ok !== true) {
        return { ok: false, reason: 'warrant_rejected' };
      }

      let claims: Record<string, unknown>;
      if (data.claims !== undefined) {
        if (!isObject(data.claims)) {
          return { ok: false, reason: 'invalid_verify_response' };
        }
        for (const field of ['orgId', 'org_id', 'actionId', 'warrantId', 'payloadSha256'] as const) {
          if (data[field] !== undefined && data.claims[field] !== undefined && data[field] !== data.claims[field]) {
            return { ok: false, reason: 'conflicting_verify_response' };
          }
        }
        claims = data.claims;
      } else {
        claims = data;
      }

      const verifiedOrgId = typeof claims.orgId === 'string'
        ? claims.orgId
        : typeof claims.org_id === 'string'
          ? claims.org_id
          : undefined;
      if (!verifiedOrgId || verifiedOrgId !== params.orgId) {
        return { ok: false, reason: 'org_mismatch' };
      }

      const verifiedActionId = typeof claims.actionId === 'string' ? claims.actionId : undefined;
      if (!verifiedActionId || !ACTION_ID_RE.test(verifiedActionId) || verifiedActionId !== actionId) {
        return { ok: false, reason: 'action_id_mismatch' };
      }

      if (claims.warrantId !== undefined) {
        if (typeof claims.warrantId !== 'string' || !claims.warrantId.trim()) {
          return { ok: false, reason: 'invalid_warrant_id' };
        }
        if (params.warrant.warrantId !== undefined && claims.warrantId !== params.warrant.warrantId) {
          return { ok: false, reason: 'warrant_id_mismatch' };
        }
      }

      if (claims.payloadSha256 !== undefined) {
        if (typeof claims.payloadSha256 !== 'string' || !HEX64_RE.test(claims.payloadSha256)) {
          return { ok: false, reason: 'invalid_payload_sha256' };
        }
        if (
          params.warrant.payloadSha256 !== undefined &&
          !constantTimeEqual(claims.payloadSha256, params.warrant.payloadSha256)
        ) {
          return { ok: false, reason: 'payload_digest_mismatch' };
        }
      }

      let startMs: number | null = null;
      if (claims.issuedAt !== undefined) {
        startMs = parseRfc3339Ms(claims.issuedAt);
        if (startMs === null) return { ok: false, reason: 'invalid_issued_at' };
      }
      if (claims.nbf !== undefined) {
        const nbfMs = parseEpochOrRfc3339Ms(claims.nbf);
        if (nbfMs === null) return { ok: false, reason: 'invalid_issued_at' };
        startMs = startMs === null ? nbfMs : Math.max(startMs, nbfMs);
      }

      let endMs: number | null = null;
      if (claims.expiresAt !== undefined) {
        endMs = parseRfc3339Ms(claims.expiresAt);
        if (endMs === null) return { ok: false, reason: 'invalid_expires_at' };
      }
      if (claims.exp !== undefined) {
        const expMs = parseEpochOrRfc3339Ms(claims.exp);
        if (expMs === null) return { ok: false, reason: 'invalid_expires_at' };
        endMs = endMs === null ? expMs : Math.min(endMs, expMs);
      }

      if (startMs !== null && endMs !== null && startMs >= endMs) {
        return { ok: false, reason: 'invalid_warrant_window' };
      }
      if (startMs !== null && nowMs < startMs) {
        return { ok: false, reason: 'warrant_not_yet_valid' };
      }
      if (endMs !== null && nowMs >= endMs) {
        return { ok: false, reason: 'warrant_expired' };
      }

      if (claims.tool !== undefined && (typeof claims.tool !== 'string' || claims.tool !== params.toolName)) {
        return { ok: false, reason: 'tool_mismatch' };
      }
      if (
        claims.schemaHash !== undefined &&
        (typeof claims.schemaHash !== 'string' ||
          !SHA256_DIGEST_RE.test(claims.schemaHash) ||
          !constantTimeEqual(claims.schemaHash, params.schemaHash))
      ) {
        return { ok: false, reason: 'schema_hash_mismatch' };
      }

      return { ok: true, actionId: verifiedActionId };
    } catch (error) {
      await response?.body?.cancel().catch(() => {});
      if (combined.aborted || (error instanceof AgentError && error.code === 'AGENT_TIMEOUT')) {
        throw new AgentError('AGENT_TIMEOUT', 'Action Ledger verification timed out');
      }
      return { ok: false, reason: 'ledger_verify_failed' };
    }
  };

  const completeAction: ActionCompleter = async (params, signal) => {
    if (!ACTION_ID_RE.test(params.actionId)) {
      throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Invalid actionId');
    }
    const warrantToken = params.warrant.warrantToken;
    if (typeof warrantToken !== 'string' || !warrantToken.trim()) {
      throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Missing warrant token');
    }
    if (params.status !== 'succeeded' && params.status !== 'failed' && params.status !== 'unknown') {
      throw new AgentError('AGENT_MODEL_ERROR', 'Invalid completion status');
    }
    const expectedStatus = params.status === 'unknown' ? 'outcome_unknown' : params.status;
    const completeUrl = buildLedgerEndpoint(baseUrl, `actions/${encodeURIComponent(params.actionId)}/complete`);
    const combined = combineSignal(signal, requestTimeoutMs);
    let response: Response | undefined;
    try {
      response = await raceAbort(
        fetchImpl(completeUrl, {
          method: 'POST',
          redirect: 'error',
          signal: combined,
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            warrant: warrantToken,
            outcome: params.status,
          }),
        }),
        combined,
      );
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        throw new AgentError('AGENT_MODEL_ERROR', `Action Ledger completion refused (HTTP ${response.status})`);
      }
      const data = await readJson(response, maxResponseBytes, combined);
      if (!isObject(data) || !assertSafeObject(data) || !isObject(data.action)) {
        throw new AgentError('AGENT_MODEL_ERROR', 'Invalid Action Ledger completion response');
      }
      if (
        data.action.id !== params.actionId ||
        data.action.orgId !== params.orgId ||
        data.action.status !== expectedStatus
      ) {
        throw new AgentError('AGENT_MODEL_ERROR', 'Action Ledger completion confirmation mismatch');
      }
      if (
        data.receipt !== undefined &&
        (!isObject(data.receipt) || typeof data.receipt.id !== 'string' || !data.receipt.id.trim())
      ) {
        throw new AgentError('AGENT_MODEL_ERROR', 'Invalid Action Ledger completion receipt');
      }
    } catch (error) {
      await response?.body?.cancel().catch(() => {});
      if (combined.aborted || (error instanceof AgentError && error.code === 'AGENT_TIMEOUT')) {
        throw new AgentError('AGENT_TIMEOUT', 'Action Ledger completion timed out');
      }
      if (error instanceof AgentError) throw error;
      throw new AgentError('AGENT_MODEL_ERROR', 'Action Ledger completion failed');
    }
  };

  return {
    mode: 'action_ledger',
    warrantVerifier,
    completeAction,
  };
}

export interface ResolveGovernanceConfig {
  readonly internalAuthSecret: string;
  readonly actionLedgerUrl?: string;
  readonly actionLedgerApiKey?: string;
  readonly standaloneApprovals?: boolean;
  readonly allowLoopbackHttp?: boolean;
  readonly allowInsecureLocalhostForTests?: boolean;
  readonly requestTimeoutMs?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

/**
 * Create the appropriate governance adapter matching `crates/flows-worker` precedence:
 * - Mode A (`action_ledger`): both `ACTION_LEDGER_URL` and `ACTION_LEDGER_API_KEY` set (fail closed if half-configured).
 * - Mode B (`standalone`): Action Ledger unset AND `ARCHWAY_FLOWS_STANDALONE_APPROVALS` enabled (default `true`).
 * - Mode C (`disabled`): Action Ledger unset AND `ARCHWAY_FLOWS_STANDALONE_APPROVALS=0`.
 */
export function createGovernanceAdapter(config: ResolveGovernanceConfig): GovernanceAdapter {
  const ledgerUrl = config.actionLedgerUrl?.trim() || undefined;
  const ledgerKey = config.actionLedgerApiKey?.trim() || undefined;
  if ((ledgerUrl && !ledgerKey) || (!ledgerUrl && ledgerKey)) {
    throw new Error('ACTION_LEDGER_URL and ACTION_LEDGER_API_KEY must either both be set or both be unset');
  }
  if (ledgerUrl && ledgerKey) {
    return createActionLedgerGovernance({
      baseUrl: ledgerUrl,
      apiKey: ledgerKey,
      allowLoopbackHttp: config.allowLoopbackHttp,
      allowInsecureLocalhostForTests: config.allowInsecureLocalhostForTests,
      requestTimeoutMs: config.requestTimeoutMs,
      fetch: config.fetch,
      now: config.now,
    });
  }
  if (config.standaloneApprovals !== false) {
    return createStandaloneGovernance({
      internalAuthSecret: config.internalAuthSecret,
      now: config.now,
    });
  }
  return { mode: 'disabled' };
}
