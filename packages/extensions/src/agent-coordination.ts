import { Buffer } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalDigest, canonicalizeJson, scanRawSecrets, sha256Hex } from '@archwayai/flows-config';
import { isObject, matchesJsonSchema, validateJsonSchema, type JsonSchema } from './json-schema.js';

export const AGENT_HANDOFF_SCHEMA = 'archway.flows.agent-handoff.v1';
export const AGENT_REPLY_SCHEMA = 'archway.flows.agent-reply.v1';
export const AGENT_WAKEUP_SCHEMA = 'archway.flows.agent-wakeup.v1';

export const AGENT_COORDINATION_CODES = [
  'UNSAFE_OBJECT_KEY',
  'RAW_SECRET_FORBIDDEN',
  'SIGNING_SECRET_INVALID',
  'HANDOFF_SCHEMA_INVALID',
  'HANDOFF_FIELD_INVALID',
  'HANDOFF_TARGET_INVALID',
  'HANDOFF_REPLY_CHANNEL_INVALID',
  'HANDOFF_OUTPUT_SCHEMA_INVALID',
  'HANDOFF_HOP_LIMIT_EXCEEDED',
  'HANDOFF_CYCLE_DETECTED',
  'HANDOFF_NOT_FORWARDABLE',
  'HANDOFF_DEADLINE_EXCEEDS_PARENT',
  'HANDOFF_DIGEST_MISMATCH',
  'HANDOFF_SIGNATURE_INVALID',
  'HANDOFF_EXPIRED',
  'REPLY_SCHEMA_INVALID',
  'REPLY_FIELD_INVALID',
  'REPLY_CORRELATION_MISMATCH',
  'REPLY_RESPONDER_MISMATCH',
  'REPLY_OUTPUT_INVALID',
  'REPLY_OUTPUT_DIGEST_MISMATCH',
  'REPLY_DIGEST_MISMATCH',
  'REPLY_SIGNATURE_INVALID',
  'REPLY_WINDOW_CLOSED',
  'WAKEUP_SCHEMA_INVALID',
  'WAKEUP_FIELD_INVALID',
  'WAKEUP_SIGNATURE_INVALID',
  'WAKEUP_STALE',
] as const;

export type AgentCoordinationCode = typeof AGENT_COORDINATION_CODES[number];

export class AgentCoordinationError extends Error {
  readonly code: AgentCoordinationCode;

  constructor(code: AgentCoordinationCode, message: string) {
    super(message);
    this.name = 'AgentCoordinationError';
    this.code = code;
  }
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface AgentRef {
  readonly id: string;
  readonly kind: string;
}

export interface SourceAgentRef extends AgentRef {
  readonly runId?: string;
  readonly workflowId?: string;
}

export type ReplyChannel =
  | {
      readonly kind: 'flow_signal';
      readonly target: string;
      readonly signalName: string;
      readonly expiresAt: string;
    }
  | { readonly kind: 'signed_webhook'; readonly target: string; readonly expiresAt: string }
  | { readonly kind: 'kv_mailbox'; readonly target: string; readonly expiresAt: string };

export interface AgentHandoffCommon {
  readonly schema: typeof AGENT_HANDOFF_SCHEMA;
  readonly handoffId: string;
  readonly correlationId: string;
  readonly orgId: string;
  readonly sourceAgent: SourceAgentRef;
  readonly replyChannel: ReplyChannel;
  readonly input: JsonValue;
  readonly expectedOutputSchema?: JsonSchema;
  readonly deadlineIso: string;
  readonly maxHops: number;
  readonly hopCount: number;
  readonly visitedAgents: readonly string[];
}

export type AgentHandoffTarget =
  | { readonly targetFlowSlug: string; readonly targetAgent?: undefined }
  | { readonly targetAgent: AgentRef; readonly targetFlowSlug?: undefined };

export type AgentHandoffBody = AgentHandoffCommon & AgentHandoffTarget;

export type AgentHandoffEnvelope = AgentHandoffBody & {
  readonly envelopeDigest: string;
  readonly signature?: string;
};

export type AgentReplyStatus = 'completed' | 'failed' | 'rejected';

export interface AgentReplyBody {
  readonly schema: typeof AGENT_REPLY_SCHEMA;
  readonly handoffId: string;
  readonly handoffEnvelopeDigest: string;
  readonly correlationId: string;
  readonly orgId: string;
  readonly responderAgent: AgentRef;
  readonly status: AgentReplyStatus;
  readonly output: JsonValue;
  readonly outputSha256: string;
}

export type AgentReplyEnvelope = AgentReplyBody & {
  readonly replyDigest: string;
  readonly signature?: string;
};

export interface SignedWakeupPayload {
  readonly schema: typeof AGENT_WAKEUP_SCHEMA;
  readonly handoffId: string;
  readonly correlationId: string;
  readonly orgId: string;
  readonly replyDigest: string;
  readonly issuedAt: string;
  readonly signature: string;
}

export interface CreateAgentHandoffInput {
  readonly handoffId: string;
  readonly correlationId: string;
  readonly orgId: string;
  readonly sourceAgent: SourceAgentRef;
  readonly targetFlowSlug?: string;
  readonly targetAgent?: AgentRef;
  readonly replyChannel: ReplyChannel;
  readonly input: unknown;
  readonly expectedOutputSchema?: unknown;
  readonly deadlineIso: string;
  readonly maxHops: number;
  readonly hopCount?: number;
  readonly visitedAgents?: readonly string[];
}

export interface ForwardAgentHandoffInput {
  readonly handoffId: string;
  readonly targetFlowSlug?: string;
  readonly targetAgent?: AgentRef;
  readonly runId?: string;
  readonly workflowId?: string;
  readonly replyChannel?: ReplyChannel;
  readonly input?: unknown;
  readonly expectedOutputSchema?: unknown;
  readonly deadlineIso?: string;
}

export interface CreateAgentReplyInput {
  readonly handoffId: string;
  readonly handoffEnvelopeDigest: string;
  readonly correlationId: string;
  readonly orgId: string;
  readonly responderAgent: AgentRef;
  readonly status: AgentReplyStatus;
  readonly output: unknown;
}

export interface CreateSignedWakeupInput {
  readonly handoffId: string;
  readonly correlationId: string;
  readonly orgId: string;
  readonly replyDigest: string;
  readonly issuedAt: string;
}

export interface AgentSigningOptions {
  readonly hmacSecret?: string | Uint8Array;
}

export interface VerifyAgentHandoffOptions {
  readonly hmacSecret?: string | Uint8Array;
  readonly allowUnsigned?: boolean;
  readonly now?: string;
}

export interface ForwardAgentHandoffOptions {
  readonly now: string;
  readonly hmacSecret?: string | Uint8Array;
  readonly incomingHmacSecret?: string | Uint8Array;
  readonly allowUnsigned?: boolean;
}

export interface VerifyAgentReplyOptions {
  readonly hmacSecret?: string | Uint8Array;
  readonly handoffHmacSecret?: string | Uint8Array;
  readonly allowUnsigned?: boolean;
  readonly now?: string;
}

export interface SignedWakeupOptions {
  readonly hmacSecret: string | Uint8Array;
  readonly now: string;
  readonly toleranceSec?: number;
}

export interface AgentCoordinationFailure {
  readonly ok: false;
  readonly code: AgentCoordinationCode;
  readonly message: string;
}

export type VerifyAgentHandoffResult =
  | { readonly ok: true; readonly envelope: AgentHandoffEnvelope }
  | AgentCoordinationFailure;

export type VerifyAgentReplyResult =
  | { readonly ok: true; readonly reply: AgentReplyEnvelope }
  | AgentCoordinationFailure;

export type SignedWakeupResult =
  | { readonly ok: true; readonly payload: SignedWakeupPayload }
  | AgentCoordinationFailure;

const MIN_HOPS = 1;
const MAX_HOPS = 8;
const MIN_SECRET_BYTES = 16;
const MAX_SECRET_BYTES = 1024;
const MAX_TARGET_LENGTH = 192;
const MAX_WEBHOOK_LENGTH = 1024;
const DEFAULT_WAKEUP_TOLERANCE_SEC = 300;
const MAX_WAKEUP_TOLERANCE_SEC = 3600;

const AGENT_ID_RE = /^[a-z0-9][a-z0-9_.-]{1,62}$/;
const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const WORKFLOW_ID_RE = /^[\x21-\x7e]{1,512}$/;
const FLOW_SLUG_RE = /^[a-z][a-z0-9-]{1,62}$/;
const SIGNAL_NAME_RE = /^[a-z][a-z0-9_.-]{1,62}$/;
const CHANNEL_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{1,191}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const HEX_SIGNATURE_RE = /^[0-9a-f]{64}$/;
const INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor']);
const REPLY_STATUSES: readonly AgentReplyStatus[] = ['completed', 'failed', 'rejected'];

const isReplyStatus = (value: string): value is AgentReplyStatus =>
  REPLY_STATUSES.some(status => status === value);

const SOURCE_AGENT_KEYS = ['id', 'kind', 'runId', 'workflowId'] as const;
const AGENT_REF_KEYS = ['id', 'kind'] as const;
const REPLY_CHANNEL_KEYS = ['kind', 'target', 'signalName', 'expiresAt'] as const;
const HANDOFF_BODY_KEYS = [
  'schema', 'handoffId', 'correlationId', 'orgId', 'sourceAgent', 'targetFlowSlug', 'targetAgent',
  'replyChannel', 'input', 'expectedOutputSchema', 'deadlineIso', 'maxHops', 'hopCount', 'visitedAgents',
] as const;
const HANDOFF_ENVELOPE_KEYS = [...HANDOFF_BODY_KEYS, 'envelopeDigest', 'signature'] as const;
const REPLY_BODY_KEYS = [
  'schema', 'handoffId', 'handoffEnvelopeDigest', 'correlationId', 'orgId', 'responderAgent', 'status', 'output',
  'outputSha256',
] as const;
const REPLY_ENVELOPE_KEYS = [...REPLY_BODY_KEYS, 'replyDigest', 'signature'] as const;
const WAKEUP_BODY_KEYS = [
  'schema', 'handoffId', 'correlationId', 'orgId', 'replyDigest', 'issuedAt',
] as const;
const WAKEUP_PAYLOAD_KEYS = [...WAKEUP_BODY_KEYS, 'signature'] as const;

function fail(code: AgentCoordinationCode, message: string): never {
  throw new AgentCoordinationError(code, message);
}

function captured<T extends object>(run: () => T): ({ readonly ok: true } & T) | AgentCoordinationFailure {
  try {
    return { ok: true, ...run() };
  } catch (error) {
    if (error instanceof AgentCoordinationError) {
      return { ok: false, code: error.code, message: error.message };
    }
    throw error;
  }
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function assertSafeKeys(value: JsonValue, field: string): void {
  if (Array.isArray(value)) {
    for (const item of value) assertSafeKeys(item, field);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) fail('UNSAFE_OBJECT_KEY', `${field} carries the forbidden property name ${key}`);
    assertSafeKeys(child, field);
  }
}

function toJsonValue(value: unknown, field: string, code: AgentCoordinationCode): JsonValue {
  let canonical: string;
  try {
    canonical = canonicalizeJson(value);
  } catch {
    fail(code, `${field} must be bounded, plain JSON`);
  }
  const clone = JSON.parse(canonical) as JsonValue;
  assertSafeKeys(clone, field);
  return clone;
}

function assertSecretFree(value: unknown, field: string): void {
  if (scanRawSecrets(value).length > 0) fail('RAW_SECRET_FORBIDDEN', `${field} must not carry raw credentials`);
}

function requireObject(
  value: unknown,
  allowed: readonly string[],
  field: string,
  code: AgentCoordinationCode,
): Record<string, unknown> {
  if (!isObject(value)) fail(code, `${field} must be a plain object`);
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) fail('UNSAFE_OBJECT_KEY', `${field}.${key} is a forbidden property name`);
    if (!allowed.includes(key)) fail(code, `${field}.${key} is not part of ${field}`);
  }
  return value;
}

function requireId(value: unknown, field: string, code: AgentCoordinationCode): string {
  if (typeof value !== 'string' || !AGENT_ID_RE.test(value)) {
    fail(code, `${field} must match ${AGENT_ID_RE.source}`);
  }
  return value;
}

function requireOrgId(value: unknown, field: string, code: AgentCoordinationCode): string {
  if (typeof value !== 'string' || !ORG_ID_RE.test(value)) {
    fail(code, `${field} must match ${ORG_ID_RE.source}`);
  }
  return value;
}

function currentMs(now: string | undefined, code: AgentCoordinationCode): number {
  return now === undefined ? Date.now() : parseInstant(now, 'options.now', code).ms;
}

function requireWorkflowId(value: unknown, field: string, code: AgentCoordinationCode): string {
  if (typeof value !== 'string' || !WORKFLOW_ID_RE.test(value)) {
    fail(code, `${field} must be 1 to 512 printable ASCII characters without whitespace`);
  }
  return value;
}

function requireInt(value: unknown, min: number, max: number, field: string, code: AgentCoordinationCode): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail(code, `${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

interface Instant {
  readonly iso: string;
  readonly ms: number;
}

function parseInstant(value: unknown, field: string, code: AgentCoordinationCode): Instant {
  if (typeof value !== 'string') fail(code, `${field} must be a UTC instant string`);
  const match = INSTANT_RE.exec(value);
  if (!match) fail(code, `${field} must be a UTC instant such as 2026-12-23T12:00:00Z`);
  const [, year, month, day, hour, minute, second, millis] = match;
  const y = Number(year);
  const mo = Number(month);
  const d = Number(day);
  const h = Number(hour);
  const mi = Number(minute);
  const s = Number(second);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const monthLengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const length = mo >= 1 && mo <= 12 ? monthLengths[mo - 1] ?? 0 : 0;
  if (d < 1 || d > length || h > 23 || mi > 59 || s > 59) {
    fail(code, `${field} is not a real UTC instant`);
  }
  return { iso: value, ms: Date.UTC(y, mo - 1, d, h, mi, s, millis === undefined ? 0 : Number(millis)) };
}

function requireSigningSecret(secret: string | Uint8Array): string | Uint8Array {
  const bytes = typeof secret === 'string' ? Buffer.byteLength(secret, 'utf8') : secret.byteLength;
  if (bytes < MIN_SECRET_BYTES || bytes > MAX_SECRET_BYTES) {
    fail('SIGNING_SECRET_INVALID', `the signing secret must be ${MIN_SECRET_BYTES} to ${MAX_SECRET_BYTES} bytes`);
  }
  return secret;
}

function digestOf(domain: string, body: unknown): string {
  return `sha256:${canonicalDigest(domain, body)}`;
}

function signCanonical(domain: string, body: unknown, secret: string | Uint8Array): string {
  return createHmac('sha256', requireSigningSecret(secret))
    .update(domain, 'utf8')
    .update('\0')
    .update(canonicalizeJson(body), 'utf8')
    .digest('hex');
}

function requireSignatureFormat(signature: unknown, field: string, code: AgentCoordinationCode): string | undefined {
  if (signature === undefined) return undefined;
  if (typeof signature !== 'string' || !HEX_SIGNATURE_RE.test(signature)) {
    fail(code, `${field} must be 64 lowercase hex characters`);
  }
  return signature;
}

function requireUnsignedAllowed(
  signature: string | undefined,
  allowUnsigned: boolean | undefined,
  label: string,
  code: AgentCoordinationCode,
): void {
  if (signature !== undefined) {
    fail(code, `the ${label} is signed but no hmacSecret was supplied to verify it`);
  }
  if (allowUnsigned !== true) {
    fail(code, `the ${label} is unsigned and unsigned envelopes were not explicitly allowed`);
  }
}

function requireSignatureMatch(
  domain: string,
  body: unknown,
  signature: string | undefined,
  secret: string | Uint8Array,
  code: AgentCoordinationCode,
): string {
  if (signature === undefined) fail(code, 'a signature is required but absent');
  const expected = Buffer.from(signCanonical(domain, body, secret), 'hex');
  const actual = Buffer.from(signature, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    fail(code, 'the signature does not match the signing secret');
  }
  return signature;
}

function parseAgentRef(value: unknown, field: string, code: AgentCoordinationCode): AgentRef {
  const raw = requireObject(value, AGENT_REF_KEYS, field, code);
  return { id: requireId(raw.id, `${field}.id`, code), kind: requireId(raw.kind, `${field}.kind`, code) };
}

function parseSourceAgent(value: unknown): SourceAgentRef {
  const field = 'handoff.sourceAgent';
  const raw = requireObject(value, SOURCE_AGENT_KEYS, field, 'HANDOFF_FIELD_INVALID');
  const id = requireId(raw.id, `${field}.id`, 'HANDOFF_FIELD_INVALID');
  const kind = requireId(raw.kind, `${field}.kind`, 'HANDOFF_FIELD_INVALID');
  const runId = raw.runId === undefined ? undefined : requireId(raw.runId, `${field}.runId`, 'HANDOFF_FIELD_INVALID');
  const workflowId = raw.workflowId === undefined
    ? undefined
    : requireWorkflowId(raw.workflowId, `${field}.workflowId`, 'HANDOFF_FIELD_INVALID');
  return {
    id,
    kind,
    ...(runId === undefined ? {} : { runId }),
    ...(workflowId === undefined ? {} : { workflowId }),
  };
}

function requireChannelTarget(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_TARGET_LENGTH || !CHANNEL_TARGET_RE.test(value)) {
    fail('HANDOFF_REPLY_CHANNEL_INVALID', `handoff.replyChannel.target must match ${CHANNEL_TARGET_RE.source}`);
  }
  return value;
}

function requireWebhookTarget(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_WEBHOOK_LENGTH || !URL.canParse(value)) {
    fail('HANDOFF_REPLY_CHANNEL_INVALID', 'handoff.replyChannel.target must be an https URL');
  }
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname === '' || url.username !== '' || url.password !== '') {
    fail('HANDOFF_REPLY_CHANNEL_INVALID', 'handoff.replyChannel.target must be a credential-free https URL');
  }
  return value;
}

function parseReplyChannel(value: unknown): ReplyChannel {
  const field = 'handoff.replyChannel';
  const raw = requireObject(value, REPLY_CHANNEL_KEYS, field, 'HANDOFF_REPLY_CHANNEL_INVALID');
  const expiresAt = parseInstant(raw.expiresAt, `${field}.expiresAt`, 'HANDOFF_REPLY_CHANNEL_INVALID').iso;
  const kind: string = typeof raw.kind === 'string'
    ? raw.kind
    : fail('HANDOFF_REPLY_CHANNEL_INVALID', `${field}.kind must be a string`);
  if (kind === 'flow_signal') {
    const signalName = raw.signalName;
    if (typeof signalName !== 'string' || !SIGNAL_NAME_RE.test(signalName)) {
      fail('HANDOFF_REPLY_CHANNEL_INVALID', `${field}.signalName must match ${SIGNAL_NAME_RE.source}`);
    }
    const target = requireWorkflowId(raw.target, `${field}.target`, 'HANDOFF_REPLY_CHANNEL_INVALID');
    return { kind, target, signalName, expiresAt };
  }
  if (raw.signalName !== undefined) {
    fail('HANDOFF_REPLY_CHANNEL_INVALID', `${field}.signalName belongs to a flow_signal channel only`);
  }
  if (kind === 'signed_webhook') return { kind, target: requireWebhookTarget(raw.target), expiresAt };
  if (kind === 'kv_mailbox') return { kind, target: requireChannelTarget(raw.target), expiresAt };
  return fail('HANDOFF_REPLY_CHANNEL_INVALID', `${field}.kind is not a supported reply channel`);
}

type ParsedTarget = { readonly targetFlowSlug: string } | { readonly targetAgent: AgentRef };

function parseHandoffTarget(raw: Record<string, unknown>): ParsedTarget {
  const hasSlug = raw.targetFlowSlug !== undefined;
  const hasAgent = raw.targetAgent !== undefined;
  if (hasSlug === hasAgent) {
    fail('HANDOFF_TARGET_INVALID', 'a handoff needs exactly one of targetFlowSlug or targetAgent');
  }
  if (hasSlug) {
    if (typeof raw.targetFlowSlug !== 'string' || !FLOW_SLUG_RE.test(raw.targetFlowSlug)) {
      fail('HANDOFF_TARGET_INVALID', `handoff.targetFlowSlug must match ${FLOW_SLUG_RE.source}`);
    }
    return { targetFlowSlug: raw.targetFlowSlug };
  }
  return { targetAgent: parseAgentRef(raw.targetAgent, 'handoff.targetAgent', 'HANDOFF_TARGET_INVALID') };
}

function parseVisitedAgents(value: unknown, maxHops: number): readonly string[] {
  if (!Array.isArray(value)) fail('HANDOFF_FIELD_INVALID', 'handoff.visitedAgents must be an array');
  const entries: readonly unknown[] = value;
  if (entries.length > maxHops) {
    fail('HANDOFF_FIELD_INVALID', 'handoff.visitedAgents must hold at most maxHops entries');
  }
  const ids = entries.map((entry, index) =>
    requireId(entry, `handoff.visitedAgents[${index}]`, 'HANDOFF_FIELD_INVALID'));
  if (new Set(ids).size !== ids.length) {
    fail('HANDOFF_CYCLE_DETECTED', 'handoff.visitedAgents lists the same agent twice');
  }
  return ids;
}

function parseExpectedOutputSchema(value: unknown): JsonSchema | undefined {
  if (value === undefined) return undefined;
  const candidate: unknown = toJsonValue(value, 'handoff.expectedOutputSchema', 'HANDOFF_OUTPUT_SCHEMA_INVALID');
  if (!validateJsonSchema(candidate)) {
    fail('HANDOFF_OUTPUT_SCHEMA_INVALID', 'handoff.expectedOutputSchema is not a supported JSON Schema');
  }
  return candidate;
}

function parseHandoffBody(value: unknown): AgentHandoffBody {
  const raw = requireObject(value, HANDOFF_BODY_KEYS, 'handoff', 'HANDOFF_FIELD_INVALID');
  if (raw.schema !== AGENT_HANDOFF_SCHEMA) {
    fail('HANDOFF_SCHEMA_INVALID', `handoff.schema must be ${AGENT_HANDOFF_SCHEMA}`);
  }
  const sourceAgent = parseSourceAgent(raw.sourceAgent);
  const target = parseHandoffTarget(raw);
  const maxHops = requireInt(raw.maxHops, MIN_HOPS, MAX_HOPS, 'handoff.maxHops', 'HANDOFF_FIELD_INVALID');
  const hopCount = requireInt(
    raw.hopCount, 0, Number.MAX_SAFE_INTEGER, 'handoff.hopCount', 'HANDOFF_FIELD_INVALID');
  if (hopCount >= maxHops) {
    fail('HANDOFF_HOP_LIMIT_EXCEEDED', `handoff.hopCount ${hopCount} has reached maxHops ${maxHops}`);
  }
  const visitedAgents = parseVisitedAgents(raw.visitedAgents, maxHops);
  if (!visitedAgents.includes(sourceAgent.id)) {
    fail('HANDOFF_FIELD_INVALID', 'handoff.visitedAgents must include the source agent');
  }
  if ('targetAgent' in target) {
    if (target.targetAgent.id === sourceAgent.id) {
      fail('HANDOFF_CYCLE_DETECTED', 'a handoff cannot target its own source agent');
    }
    if (visitedAgents.includes(target.targetAgent.id)) {
      fail('HANDOFF_CYCLE_DETECTED', `agent ${target.targetAgent.id} is already on this handoff chain`);
    }
  }
  const expectedOutputSchema = parseExpectedOutputSchema(raw.expectedOutputSchema);
  const common: AgentHandoffCommon = {
    schema: AGENT_HANDOFF_SCHEMA,
    handoffId: requireId(raw.handoffId, 'handoff.handoffId', 'HANDOFF_FIELD_INVALID'),
    correlationId: requireId(raw.correlationId, 'handoff.correlationId', 'HANDOFF_FIELD_INVALID'),
    orgId: requireOrgId(raw.orgId, 'handoff.orgId', 'HANDOFF_FIELD_INVALID'),
    sourceAgent,
    replyChannel: parseReplyChannel(raw.replyChannel),
    input: toJsonValue(raw.input, 'handoff.input', 'HANDOFF_FIELD_INVALID'),
    ...(expectedOutputSchema === undefined ? {} : { expectedOutputSchema }),
    deadlineIso: parseInstant(raw.deadlineIso, 'handoff.deadlineIso', 'HANDOFF_FIELD_INVALID').iso,
    maxHops,
    hopCount,
    visitedAgents,
  };
  const body: AgentHandoffBody = 'targetAgent' in target
    ? { ...common, targetAgent: target.targetAgent }
    : { ...common, targetFlowSlug: target.targetFlowSlug };
  assertSecretFree(body, 'handoff');
  return body;
}

function assertWithinVerifierLimits(envelope: unknown, field: string, code: AgentCoordinationCode): void {
  toJsonValue(envelope, field, code);
}

function sealHandoff(body: AgentHandoffBody, secret: string | Uint8Array | undefined): AgentHandoffEnvelope {
  const envelopeDigest = digestOf(AGENT_HANDOFF_SCHEMA, body);
  const envelope: AgentHandoffEnvelope = secret === undefined
    ? { ...body, envelopeDigest }
    : { ...body, envelopeDigest, signature: signCanonical(AGENT_HANDOFF_SCHEMA, body, secret) };
  assertWithinVerifierLimits(envelope, 'handoff', 'HANDOFF_FIELD_INVALID');
  return deepFreeze(envelope);
}

function seedVisitedAgents(sourceAgent: unknown, visitedAgents: unknown): unknown {
  if (visitedAgents !== undefined && !Array.isArray(visitedAgents)) return visitedAgents;
  const visited: readonly unknown[] = visitedAgents ?? [];
  const sourceId: unknown = isObject(sourceAgent) ? sourceAgent.id : undefined;
  return typeof sourceId !== 'string' || visited.includes(sourceId) ? visited : [sourceId, ...visited];
}

export function createAgentHandoffEnvelope(
  input: CreateAgentHandoffInput,
  options: AgentSigningOptions = {},
): AgentHandoffEnvelope {
  const body = parseHandoffBody({
    schema: AGENT_HANDOFF_SCHEMA,
    handoffId: input.handoffId,
    correlationId: input.correlationId,
    orgId: input.orgId,
    sourceAgent: input.sourceAgent,
    ...(input.targetFlowSlug === undefined ? {} : { targetFlowSlug: input.targetFlowSlug }),
    ...(input.targetAgent === undefined ? {} : { targetAgent: input.targetAgent }),
    replyChannel: input.replyChannel,
    input: input.input,
    ...(input.expectedOutputSchema === undefined ? {} : { expectedOutputSchema: input.expectedOutputSchema }),
    deadlineIso: input.deadlineIso,
    maxHops: input.maxHops,
    hopCount: input.hopCount ?? 0,
    visitedAgents: seedVisitedAgents(input.sourceAgent, input.visitedAgents),
  });
  return sealHandoff(body, options.hmacSecret);
}

function openHandoffEnvelope(
  envelope: unknown,
  options: Pick<VerifyAgentHandoffOptions, 'hmacSecret' | 'allowUnsigned'>,
): AgentHandoffEnvelope {
  const raw = requireObject(
    toJsonValue(envelope, 'handoff', 'HANDOFF_FIELD_INVALID'),
    HANDOFF_ENVELOPE_KEYS,
    'handoff',
    'HANDOFF_FIELD_INVALID',
  );
  const { envelopeDigest, signature, ...rest } = raw;
  if (typeof envelopeDigest !== 'string' || !DIGEST_RE.test(envelopeDigest)) {
    fail('HANDOFF_DIGEST_MISMATCH', 'handoff.envelopeDigest must be sha256:<64 hex>');
  }
  const checked = requireSignatureFormat(signature, 'handoff.signature', 'HANDOFF_SIGNATURE_INVALID');
  const body = parseHandoffBody(rest);
  if (digestOf(AGENT_HANDOFF_SCHEMA, body) !== envelopeDigest) {
    fail('HANDOFF_DIGEST_MISMATCH', 'handoff.envelopeDigest does not bind the handoff fields');
  }
  if (options.hmacSecret !== undefined) {
    requireSignatureMatch(
      AGENT_HANDOFF_SCHEMA, body, checked, options.hmacSecret, 'HANDOFF_SIGNATURE_INVALID');
  } else {
    requireUnsignedAllowed(checked, options.allowUnsigned, 'handoff', 'HANDOFF_SIGNATURE_INVALID');
  }
  const verified: AgentHandoffEnvelope = checked === undefined
    ? { ...body, envelopeDigest }
    : { ...body, envelopeDigest, signature: checked };
  return deepFreeze(verified);
}

export function verifyAgentHandoffEnvelope(
  envelope: unknown,
  options: VerifyAgentHandoffOptions = {},
): VerifyAgentHandoffResult {
  return captured(() => {
    const verified = openHandoffEnvelope(envelope, options);
    const now = currentMs(options.now, 'HANDOFF_FIELD_INVALID');
    if (now > parseInstant(verified.deadlineIso, 'handoff.deadlineIso', 'HANDOFF_FIELD_INVALID').ms) {
      fail('HANDOFF_EXPIRED', 'the handoff deadline has passed');
    }
    if (now > parseInstant(
      verified.replyChannel.expiresAt, 'handoff.replyChannel.expiresAt', 'HANDOFF_FIELD_INVALID').ms) {
      fail('HANDOFF_EXPIRED', 'the reply channel has expired');
    }
    return { envelope: verified };
  });
}

export function forwardAgentHandoff(
  envelope: unknown,
  next: ForwardAgentHandoffInput,
  options: ForwardAgentHandoffOptions,
): AgentHandoffEnvelope {
  const { iso: now, ms: nowMs } = parseInstant(options?.now, 'options.now', 'HANDOFF_FIELD_INVALID');
  const incomingSecret = options.incomingHmacSecret ?? options.hmacSecret;
  const previous = verifyAgentHandoffEnvelope(envelope, {
    now,
    ...(incomingSecret === undefined ? {} : { hmacSecret: incomingSecret }),
    ...(options.allowUnsigned === undefined ? {} : { allowUnsigned: options.allowUnsigned }),
  });
  if (!previous.ok) fail(previous.code, previous.message);
  const current = previous.envelope;
  if (current.signature !== undefined && options.hmacSecret === undefined) {
    fail('HANDOFF_SIGNATURE_INVALID', 'a signed handoff cannot be forwarded without an hmacSecret to sign the child');
  }
  const handed = current.targetAgent;
  if (handed === undefined) {
    fail('HANDOFF_NOT_FORWARDABLE', 'only a handoff addressed to an agent can be forwarded');
  }
  if (next.handoffId === current.handoffId) {
    fail('HANDOFF_FIELD_INVALID', 'a forwarded handoff needs its own handoffId');
  }
  const parentDeadlineMs = parseInstant(current.deadlineIso, 'handoff.deadlineIso', 'HANDOFF_FIELD_INVALID').ms;
  const forwardedDeadlineMs = next.deadlineIso === undefined
    ? parentDeadlineMs
    : parseInstant(next.deadlineIso, 'handoff.deadlineIso', 'HANDOFF_FIELD_INVALID').ms;
  if (forwardedDeadlineMs > parentDeadlineMs) {
    fail('HANDOFF_DEADLINE_EXCEEDS_PARENT', 'a forwarded handoff cannot outlive the deadline it was handed');
  }
  const parentReplyExpiresMs = parseInstant(
    current.replyChannel.expiresAt,
    'handoff.replyChannel.expiresAt',
    'HANDOFF_FIELD_INVALID',
  ).ms;
  const forwardedReplyExpiresMs = next.replyChannel === undefined
    ? parentReplyExpiresMs
    : parseInstant(
      parseReplyChannel(next.replyChannel).expiresAt,
      'handoff.replyChannel.expiresAt',
      'HANDOFF_REPLY_CHANNEL_INVALID',
    ).ms;
  if (forwardedReplyExpiresMs > parentReplyExpiresMs) {
    fail(
      'HANDOFF_DEADLINE_EXCEEDS_PARENT',
      'a forwarded reply channel cannot outlive the reply channel it was handed',
    );
  }
  if (forwardedDeadlineMs <= nowMs) {
    fail('HANDOFF_EXPIRED', 'a forwarded handoff needs a deadline after options.now');
  }
  if (forwardedReplyExpiresMs <= nowMs) {
    fail('HANDOFF_EXPIRED', 'a forwarded reply channel must expire after options.now');
  }
  return createAgentHandoffEnvelope({
    handoffId: next.handoffId,
    correlationId: current.correlationId,
    orgId: current.orgId,
    sourceAgent: {
      id: handed.id,
      kind: handed.kind,
      ...(next.runId === undefined ? {} : { runId: next.runId }),
      ...(next.workflowId === undefined ? {} : { workflowId: next.workflowId }),
    },
    ...(next.targetFlowSlug === undefined ? {} : { targetFlowSlug: next.targetFlowSlug }),
    ...(next.targetAgent === undefined ? {} : { targetAgent: next.targetAgent }),
    replyChannel: next.replyChannel ?? current.replyChannel,
    input: next.input === undefined ? current.input : next.input,
    ...(next.expectedOutputSchema === undefined
      ? current.expectedOutputSchema === undefined
        ? {}
        : { expectedOutputSchema: current.expectedOutputSchema }
      : { expectedOutputSchema: next.expectedOutputSchema }),
    deadlineIso: next.deadlineIso ?? current.deadlineIso,
    maxHops: current.maxHops,
    hopCount: current.hopCount + 1,
    visitedAgents: [...current.visitedAgents, handed.id],
  }, options.hmacSecret === undefined ? {} : { hmacSecret: options.hmacSecret });
}

function outputDigestOf(output: JsonValue): string {
  return `sha256:${sha256Hex(canonicalizeJson(output))}`;
}

function parseReplyBody(value: unknown): AgentReplyBody {
  const raw = requireObject(value, REPLY_BODY_KEYS, 'reply', 'REPLY_FIELD_INVALID');
  if (raw.schema !== AGENT_REPLY_SCHEMA) {
    fail('REPLY_SCHEMA_INVALID', `reply.schema must be ${AGENT_REPLY_SCHEMA}`);
  }
  const status: string = typeof raw.status === 'string'
    ? raw.status
    : fail('REPLY_FIELD_INVALID', 'reply.status must be a string');
  if (!isReplyStatus(status)) {
    fail('REPLY_FIELD_INVALID', 'reply.status must be completed, failed or rejected');
  }
  const output = toJsonValue(raw.output, 'reply.output', 'REPLY_FIELD_INVALID');
  const outputSha256 = outputDigestOf(output);
  if (raw.outputSha256 !== outputSha256) {
    fail('REPLY_OUTPUT_DIGEST_MISMATCH', 'reply.outputSha256 does not bind reply.output');
  }
  if (typeof raw.handoffEnvelopeDigest !== 'string' || !DIGEST_RE.test(raw.handoffEnvelopeDigest)) {
    fail('REPLY_FIELD_INVALID', 'reply.handoffEnvelopeDigest must be sha256:<64 hex>');
  }
  const body: AgentReplyBody = {
    schema: AGENT_REPLY_SCHEMA,
    handoffId: requireId(raw.handoffId, 'reply.handoffId', 'REPLY_FIELD_INVALID'),
    handoffEnvelopeDigest: raw.handoffEnvelopeDigest,
    correlationId: requireId(raw.correlationId, 'reply.correlationId', 'REPLY_FIELD_INVALID'),
    orgId: requireOrgId(raw.orgId, 'reply.orgId', 'REPLY_FIELD_INVALID'),
    responderAgent: parseAgentRef(raw.responderAgent, 'reply.responderAgent', 'REPLY_FIELD_INVALID'),
    status,
    output,
    outputSha256,
  };
  assertSecretFree(body, 'reply');
  return body;
}

export function createAgentReplyEnvelope(
  input: CreateAgentReplyInput,
  options: AgentSigningOptions = {},
): AgentReplyEnvelope {
  const output = toJsonValue(input.output, 'reply.output', 'REPLY_FIELD_INVALID');
  const body = parseReplyBody({
    schema: AGENT_REPLY_SCHEMA,
    handoffId: input.handoffId,
    handoffEnvelopeDigest: input.handoffEnvelopeDigest,
    correlationId: input.correlationId,
    orgId: input.orgId,
    responderAgent: input.responderAgent,
    status: input.status,
    output,
    outputSha256: outputDigestOf(output),
  });
  const replyDigest = digestOf(AGENT_REPLY_SCHEMA, body);
  const reply: AgentReplyEnvelope = options.hmacSecret === undefined
    ? { ...body, replyDigest }
    : { ...body, replyDigest, signature: signCanonical(AGENT_REPLY_SCHEMA, body, options.hmacSecret) };
  assertWithinVerifierLimits(reply, 'reply', 'REPLY_FIELD_INVALID');
  return deepFreeze(reply);
}

export function verifyAgentReplyEnvelope(
  reply: unknown,
  handoff: unknown,
  options: VerifyAgentReplyOptions = {},
): VerifyAgentReplyResult {
  const handoffSecret = options.handoffHmacSecret ?? options.hmacSecret;
  const checkedHandoff = captured(() => ({
    envelope: openHandoffEnvelope(handoff, {
      ...(handoffSecret === undefined ? {} : { hmacSecret: handoffSecret }),
      ...(options.allowUnsigned === undefined ? {} : { allowUnsigned: options.allowUnsigned }),
    }),
  }));
  if (!checkedHandoff.ok) return checkedHandoff;
  const target = checkedHandoff.envelope;
  return captured(() => {
    const raw = requireObject(
      toJsonValue(reply, 'reply', 'REPLY_FIELD_INVALID'),
      REPLY_ENVELOPE_KEYS,
      'reply',
      'REPLY_FIELD_INVALID',
    );
    const { replyDigest, signature, ...rest } = raw;
    if (typeof replyDigest !== 'string' || !DIGEST_RE.test(replyDigest)) {
      fail('REPLY_DIGEST_MISMATCH', 'reply.replyDigest must be sha256:<64 hex>');
    }
    const checked = requireSignatureFormat(signature, 'reply.signature', 'REPLY_SIGNATURE_INVALID');
    const body = parseReplyBody(rest);
    if (digestOf(AGENT_REPLY_SCHEMA, body) !== replyDigest) {
      fail('REPLY_DIGEST_MISMATCH', 'reply.replyDigest does not bind the reply fields');
    }
    if (options.hmacSecret !== undefined) {
      requireSignatureMatch(AGENT_REPLY_SCHEMA, body, checked, options.hmacSecret, 'REPLY_SIGNATURE_INVALID');
    } else {
      requireUnsignedAllowed(checked, options.allowUnsigned, 'reply', 'REPLY_SIGNATURE_INVALID');
    }
    if (body.handoffId !== target.handoffId) {
      fail('REPLY_CORRELATION_MISMATCH', 'reply.handoffId does not match the handoff');
    }
    if (body.correlationId !== target.correlationId) {
      fail('REPLY_CORRELATION_MISMATCH', 'reply.correlationId does not match the handoff');
    }
    if (body.orgId !== target.orgId) {
      fail('REPLY_CORRELATION_MISMATCH', 'reply.orgId does not match the handoff');
    }
    if (body.handoffEnvelopeDigest !== target.envelopeDigest) {
      fail('REPLY_CORRELATION_MISMATCH', 'reply.handoffEnvelopeDigest does not match the handoff envelope');
    }
    const responder = target.targetAgent;
    if (responder !== undefined
      && (responder.id !== body.responderAgent.id || responder.kind !== body.responderAgent.kind)) {
      fail('REPLY_RESPONDER_MISMATCH', `only agent ${responder.id} may answer this handoff`);
    }
    if (body.status === 'completed' && target.expectedOutputSchema !== undefined
      && !matchesJsonSchema(body.output, target.expectedOutputSchema)) {
      fail('REPLY_OUTPUT_INVALID', 'reply.output does not satisfy handoff.expectedOutputSchema');
    }
    const now = currentMs(options.now, 'REPLY_FIELD_INVALID');
    const deadline = parseInstant(target.deadlineIso, 'handoff.deadlineIso', 'REPLY_FIELD_INVALID').ms;
    const expiry = parseInstant(
      target.replyChannel.expiresAt, 'handoff.replyChannel.expiresAt', 'REPLY_FIELD_INVALID').ms;
    if (now > Math.min(deadline, expiry)) {
      fail('REPLY_WINDOW_CLOSED', 'the reply window for this handoff has closed');
    }
    const verified: AgentReplyEnvelope = checked === undefined
      ? { ...body, replyDigest }
      : { ...body, replyDigest, signature: checked };
    return { reply: deepFreeze(verified) };
  });
}

interface WakeupBody {
  readonly schema: typeof AGENT_WAKEUP_SCHEMA;
  readonly handoffId: string;
  readonly correlationId: string;
  readonly orgId: string;
  readonly replyDigest: string;
  readonly issuedAt: string;
}

function parseWakeupBody(value: unknown): WakeupBody {
  const raw = requireObject(value, WAKEUP_BODY_KEYS, 'wakeup', 'WAKEUP_FIELD_INVALID');
  if (raw.schema !== AGENT_WAKEUP_SCHEMA) {
    fail('WAKEUP_SCHEMA_INVALID', `wakeup.schema must be ${AGENT_WAKEUP_SCHEMA}`);
  }
  if (typeof raw.replyDigest !== 'string' || !DIGEST_RE.test(raw.replyDigest)) {
    fail('WAKEUP_FIELD_INVALID', 'wakeup.replyDigest must be sha256:<64 hex>');
  }
  const body: WakeupBody = {
    schema: AGENT_WAKEUP_SCHEMA,
    handoffId: requireId(raw.handoffId, 'wakeup.handoffId', 'WAKEUP_FIELD_INVALID'),
    correlationId: requireId(raw.correlationId, 'wakeup.correlationId', 'WAKEUP_FIELD_INVALID'),
    orgId: requireOrgId(raw.orgId, 'wakeup.orgId', 'WAKEUP_FIELD_INVALID'),
    replyDigest: raw.replyDigest,
    issuedAt: parseInstant(raw.issuedAt, 'wakeup.issuedAt', 'WAKEUP_FIELD_INVALID').iso,
  };
  assertSecretFree(body, 'wakeup');
  return body;
}

export function createSignedWakeupPayload(
  input: CreateSignedWakeupInput,
  options: { readonly hmacSecret: string | Uint8Array },
): SignedWakeupPayload {
  const body = parseWakeupBody({
    schema: AGENT_WAKEUP_SCHEMA,
    handoffId: input.handoffId,
    correlationId: input.correlationId,
    orgId: input.orgId,
    replyDigest: input.replyDigest,
    issuedAt: input.issuedAt,
  });
  return deepFreeze({ ...body, signature: signCanonical(AGENT_WAKEUP_SCHEMA, body, options.hmacSecret) });
}

export function validateSignedWakeupPayload(payload: unknown, options: SignedWakeupOptions): SignedWakeupResult {
  return captured(() => {
    const raw = requireObject(
      toJsonValue(payload, 'wakeup', 'WAKEUP_FIELD_INVALID'),
      WAKEUP_PAYLOAD_KEYS,
      'wakeup',
      'WAKEUP_FIELD_INVALID',
    );
    const { signature, ...rest } = raw;
    const checked = requireSignatureFormat(signature, 'wakeup.signature', 'WAKEUP_SIGNATURE_INVALID');
    const body = parseWakeupBody(rest);
    const signed = requireSignatureMatch(
      AGENT_WAKEUP_SCHEMA, body, checked, options.hmacSecret, 'WAKEUP_SIGNATURE_INVALID');
    const toleranceSec = requireInt(
      options.toleranceSec ?? DEFAULT_WAKEUP_TOLERANCE_SEC,
      1,
      MAX_WAKEUP_TOLERANCE_SEC,
      'options.toleranceSec',
      'WAKEUP_FIELD_INVALID',
    );
    const now = parseInstant(options.now, 'options.now', 'WAKEUP_FIELD_INVALID').ms;
    const issued = parseInstant(body.issuedAt, 'wakeup.issuedAt', 'WAKEUP_FIELD_INVALID').ms;
    if (Math.abs(now - issued) > toleranceSec * 1000) {
      fail('WAKEUP_STALE', `wakeup.issuedAt is outside the ${toleranceSec}s tolerance`);
    }
    return { payload: deepFreeze({ ...body, signature: signed }) };
  });
}
