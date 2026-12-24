import { createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalDigest, canonicalizeJson, scanRawSecrets, sha256Hex } from '@archwayai/flows-config';

export const PROVENANCE_BUNDLE_SCHEMA = 'archway.flows.provenance-bundle.v1' as const;
export const PROVENANCE_BUNDLE_DIGEST_DOMAIN = 'archway-provenance-bundle/v1';
export const PROVENANCE_STEP_CHAIN_DOMAIN = 'archway-provenance-step/v1';
export const PROVENANCE_MAX_STEPS = 5_000;
export const PROVENANCE_MAX_CALLBACKS = 500;
export const PROVENANCE_MAX_PINS = 2_000;
export const PROVENANCE_MAX_CAPTURED_STEPS = 500;
export const PROVENANCE_MAX_VERIFICATION_ERRORS = 64;
const MAX_BUNDLE_TRAVERSAL_NODES = 120_000;
const MAX_BUILDER_TRAVERSAL_NODES = 250_000;
const MAX_BUNDLE_TRAVERSAL_DEPTH = 16;

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const RAW_DIGEST_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const UNSAFE_WORKFLOW_ID_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\s\u2028\u2029]/;
const MAX_WORKFLOW_ID_BYTES = 512;
const KEY_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const HEX_HMAC_RE = /^[0-9a-f]{64}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MIN_HMAC_KEY_BYTES = 16;
const MINTED_FLOWS_CREDENTIAL_RE = /(?<![A-Za-z0-9_-])(?:flcb|fl[wfc])_[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/;
const DIGEST_ENCODINGS = new Set(['canonical_json', 'postgres_jsonb_text']);
const STEP_OUTPUT_DIGEST_ENCODINGS = new Set(['canonical_json', 'postgres_jsonb_text', 'archway.flows.output.v1']);
const SEEDED_STEPS_DIGEST_ENCODINGS = new Set(['canonical_json', 'postgres_jsonb_text', 'per_step_canonical_sha256']);
const CONNECT_TOOL_NODE_TYPES = new Set(['connect_tool', 'query', 'refresh_entity']);
const MICROSECOND_UTC_ISO_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/;

const ALLOWED_CALLBACK_STATUSES = new Set([
  'delivered',
  'failed',
  'pending',
  'dead_letter',
  'blocked',
  'snapshot_blocked',
  'dropped',
  'skipped',
]);

export type ProvenanceDigestEncoding = 'canonical_json' | 'postgres_jsonb_text';
export type ProvenanceStepOutputDigestEncoding = ProvenanceDigestEncoding | 'archway.flows.output.v1';
export type ProvenanceSeededStepsDigestEncoding = ProvenanceDigestEncoding | 'per_step_canonical_sha256';

export interface ProvenanceStepInput {
  readonly nodeId: string;
  readonly nodeType?: string | null;
  readonly attempt?: number | null;
  readonly status: string;
  readonly startedAt?: string | Date | null;
  readonly finishedAt?: string | Date | null;
  readonly inputSha256?: string | null;
  readonly outputSha256?: string | null;
  readonly outputDigestEncoding?: ProvenanceStepOutputDigestEncoding | null;
  readonly output?: unknown;
  readonly toolName?: string | null;
  readonly schemaHash?: string | null;
  readonly actionId?: string | null;
  readonly warrantId?: string | null;
  readonly receiptId?: string | null;
  readonly receiptHash?: string | null;
  readonly errorCode?: string | null;
}

export interface ProvenanceCallbackInput {
  readonly deliveryId: string;
  readonly eventType: string;
  readonly status: string;
  readonly payload?: unknown;
  readonly payloadSha256?: string | null;
  readonly payloadHashUnavailable?: boolean;
  readonly deliveredAt?: string | Date | null;
}

export interface ProvenanceSigningKey {
  readonly keyId: string;
  readonly secret: string | Uint8Array;
}

export interface ProvenanceReplayAuditInput {
  readonly sourceRunId: string;
  readonly fromNodeId: string;
  readonly actorId?: string | null;
  readonly orgRole?: string | null;
  readonly overridePolicy?: boolean | null;
  readonly blockedNodes?: readonly string[] | null;
  readonly snapshotCutoffIso?: string | Date | null;
  readonly seededStepsSha256?: string | null;
  readonly seededStepsDigestEncoding?: ProvenanceSeededStepsDigestEncoding | null;
  readonly capturedStepAttempts?: Readonly<Record<string, number>> | null;
}

export interface ProvenanceReplayAuditRecord {
  readonly sourceRunId: string;
  readonly fromNodeId: string;
  readonly actorId?: string;
  readonly orgRole?: string;
  readonly overridePolicy?: boolean;
  readonly blockedNodes?: readonly string[];
  readonly snapshotCutoffIso?: string;
  readonly seededStepsSha256?: string;
  readonly seededStepsDigestEncoding?: ProvenanceSeededStepsDigestEncoding;
  readonly capturedStepAttempts?: Readonly<Record<string, number>>;
}

export interface BuildProvenanceBundleInput {
  readonly orgId: string;
  readonly flowSlug: string;
  readonly flowId: string;
  readonly flowVersionId: string;
  readonly runId: string;
  readonly workflowId: string;
  readonly runStatus: string;
  readonly startedAt?: string | Date | null;
  readonly finishedAt?: string | Date | null;
  readonly definition?: unknown;
  readonly storedContentSha256?: string | null;
  readonly triggerPayload?: unknown;
  readonly triggerPayloadSha256?: string | null;
  readonly triggerPayloadDigestEncoding?: ProvenanceDigestEncoding | null;
  readonly triggerPayloadSanitized?: boolean;
  readonly triggerHashUnavailable?: boolean;
  readonly replayAudit?: ProvenanceReplayAuditInput | null;
  readonly steps: readonly ProvenanceStepInput[];
  readonly callbacks?: readonly ProvenanceCallbackInput[];
  readonly signingKey?: ProvenanceSigningKey;
}

export interface ProvenanceConnectToolPin {
  readonly nodeId: string;
  readonly tool: string;
  readonly schemaHash: string;
}

export interface ProvenanceStepRecord {
  readonly seq: number;
  readonly nodeId: string;
  readonly nodeType: string | null;
  readonly attempt: number;
  readonly status: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly inputSha256: string | null;
  readonly outputSha256: string | null;
  readonly outputDigestEncoding?: ProvenanceStepOutputDigestEncoding;
  readonly toolName?: string;
  readonly schemaHash?: string;
  readonly actionId?: string;
  readonly warrantId?: string;
  readonly receiptHash?: string;
  readonly errorCode?: string;
  readonly prevChainHash: string;
  readonly chainHash: string;
}

export interface ProvenanceCallbackRecord {
  readonly deliveryId: string;
  readonly eventType: string;
  readonly status: string;
  readonly payloadSha256: string | null;
  readonly payloadHashUnavailable?: true;
  readonly deliveredAt: string | null;
}

export interface ProvenanceBundleSignature {
  readonly algorithm: 'hmac-sha256';
  readonly keyId: string;
  readonly digest: string;
}

export interface RunProvenanceBundle {
  readonly schema: typeof PROVENANCE_BUNDLE_SCHEMA;
  readonly digestAlgorithm: 'sha256';
  readonly orgId: string;
  readonly flowSlug: string;
  readonly flowId: string;
  readonly flowVersionId: string;
  readonly runId: string;
  readonly workflowId: string;
  readonly runStatus: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly definitionSha256: string;
  readonly triggerPayloadSha256: string;
  readonly triggerPayloadDigestEncoding?: ProvenanceDigestEncoding;
  readonly triggerPayloadSanitized?: true;
  readonly triggerHashUnavailable?: true;
  readonly replayAudit?: ProvenanceReplayAuditRecord;
  readonly connectToolPins: readonly ProvenanceConnectToolPin[];
  readonly genesisHash: string;
  readonly steps: readonly ProvenanceStepRecord[];
  readonly callbacks: readonly ProvenanceCallbackRecord[];
  readonly finalChainHash: string;
  readonly bundleDigest: string;
  readonly signature?: ProvenanceBundleSignature;
}

export interface VerifyBundleOptions {
  readonly hmacKey?: string | Uint8Array;
  readonly expectedKeyId?: string;
  readonly requireSignature?: boolean;
}

export interface ProvenanceVerificationError {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface ProvenanceBundleSummary {
  readonly orgId: string | null;
  readonly flowSlug: string | null;
  readonly runId: string | null;
  readonly workflowId: string | null;
  readonly stepCount: number;
  readonly actionCount: number;
  readonly warrantCount: number;
  readonly receiptCount: number;
  readonly callbackCount: number;
  readonly bundleDigest: string | null;
  readonly signatureVerified: boolean;
}

export interface ProvenanceBundleVerification {
  readonly ok: boolean;
  readonly errors: readonly ProvenanceVerificationError[];
  readonly summary: ProvenanceBundleSummary;
}

export class ProvenanceBundleError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'ProvenanceBundleError';
  }
}

type RecordValue = Record<string, unknown>;

const isRecord = (value: unknown): value is RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const digestOf = (value: unknown): string => `sha256:${sha256Hex(canonicalizeJson(value))}`;

function findForbiddenKey(value: unknown, path: string, depth = 0, seen = new Set<object>()): string | null {
  if (depth > 64) return path;
  if (value === null || typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return `${path}.[symbol]`;
    if (Array.isArray(value) && key === 'length') continue;
    if (FORBIDDEN_KEYS.has(key)) return `${path}.${key}`;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) return `${path}.${key}`;
    const nested = findForbiddenKey(descriptor.value, `${path}.${key}`, depth + 1, seen);
    if (nested) return nested;
  }
  seen.delete(value);
  return null;
}

function normalizeDigest(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = RAW_DIGEST_RE.exec(value.trim());
  return match ? `sha256:${match[1]!.toLowerCase()}` : null;
}

function optionalStrictDigest(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  const normalized = normalizeDigest(value);
  if (normalized === null) throw new ProvenanceBundleError('invalid_input', `Invalid ${field}`);
  return normalized;
}

function isValidWorkflowId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_WORKFLOW_ID_BYTES &&
    Buffer.byteLength(value, 'utf8') <= MAX_WORKFLOW_ID_BYTES &&
    !UNSAFE_WORKFLOW_ID_CHAR_RE.test(value)
  );
}

function normalizeTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : typeof value === 'string' || typeof value === 'number' ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function normalizePreciseTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const match = MICROSECOND_UTC_ISO_RE.exec(trimmed);
    if (match) {
      const prefix = match[1]!;
      const frac = match[2];
      const probe = new Date(`${prefix}Z`);
      if (Number.isNaN(probe.getTime()) || probe.toISOString().slice(0, 19) !== prefix) return null;
      return frac !== undefined ? `${prefix}.${frac}Z` : `${prefix}Z`;
    }
  }
  return normalizeTimestamp(value);
}

function findMintedFlowsCredentials(value: unknown, path = '$', depth = 0, seen = new Set<object>()): string[] {
  const paths: string[] = [];
  const visit = (current: unknown, currentPath: string, currentDepth: number): void => {
    if (paths.length >= 20) return;
    if (currentDepth > 64) {
      paths.push(currentPath);
      return;
    }
    if (typeof current === 'string') {
      if (MINTED_FLOWS_CREDENTIAL_RE.test(current)) paths.push(currentPath);
      return;
    }
    if (current === null || typeof current !== 'object') return;
    if (seen.has(current)) return;
    seen.add(current);
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i++) {
        visit(current[i], `${currentPath}[${i}]`, currentDepth + 1);
      }
    } else {
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(current))) {
        const secretKey = MINTED_FLOWS_CREDENTIAL_RE.test(key);
        const childPath = `${currentPath}.${secretKey ? '[REDACTED_KEY]' : key}`;
        if (secretKey) paths.push(childPath);
        if ('value' in descriptor) visit(descriptor.value, childPath, currentDepth + 1);
      }
    }
    seen.delete(current);
  };
  visit(value, path, depth);
  return paths;
}

export function hasMintedFlowsCredential(value: unknown): boolean {
  return findMintedFlowsCredentials(value).length > 0;
}

function hasRawOrMintedSecret(value: unknown): boolean {
  return scanRawSecrets(value).length > 0 || findMintedFlowsCredentials(value).length > 0;
}

function safeLabel(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!SAFE_ID_RE.test(trimmed) || hasRawOrMintedSecret(trimmed)) return fallback;
  return trimmed;
}

function optionalSafeId(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (SAFE_ID_RE.test(value) && !hasRawOrMintedSecret(value)) return value;
  return `sha256:${sha256Hex(value)}`;
}

function compareNullableStrings(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareStepOrder(
  a: { startedAt: string | null; finishedAt: string | null; attempt: number; nodeId: string },
  b: { startedAt: string | null; finishedAt: string | null; attempt: number; nodeId: string },
): number {
  return (
    compareNullableStrings(a.startedAt, b.startedAt) ||
    compareNullableStrings(a.finishedAt, b.finishedAt) ||
    a.attempt - b.attempt ||
    compareStrings(a.nodeId, b.nodeId)
  );
}

function comparePins(a: ProvenanceConnectToolPin, b: ProvenanceConnectToolPin): number {
  return compareStrings(a.nodeId, b.nodeId) || compareStrings(a.tool, b.tool) || compareStrings(a.schemaHash, b.schemaHash);
}

function compareCallbacks(a: ProvenanceCallbackRecord, b: ProvenanceCallbackRecord): number {
  return (
    compareNullableStrings(a.deliveredAt, b.deliveredAt) ||
    compareStrings(a.deliveryId, b.deliveryId) ||
    compareStrings(a.eventType, b.eventType) ||
    compareStrings(a.status, b.status)
  );
}

function childNodeLists(node: RecordValue): unknown[] {
  if (node.type === 'for_each') {
    if (Array.isArray(node.body)) return [node.body];
    if (isRecord(node.body) && Array.isArray(node.body.nodes)) return [node.body.nodes];
    return [];
  }
  if (node.type === 'subflow' && isRecord(node.definition) && Array.isArray(node.definition.nodes)) return [node.definition.nodes];
  return [];
}

export interface ScopedFlowNode {
  readonly scopedId: string;
  readonly scope: string;
  readonly node: RecordValue;
  readonly ancestors: readonly RecordValue[];
}

function walkScopedNodes(nodes: unknown, scope: string, out: ScopedFlowNode[], depth: number, ancestors: readonly RecordValue[]): void {
  if (!Array.isArray(nodes) || depth > 16) return;
  for (const node of nodes) {
    if (!isRecord(node) || typeof node.id !== 'string') continue;
    out.push({ scopedId: scope ? `${scope}/${node.id}` : node.id, scope, node, ancestors });
    for (const list of childNodeLists(node)) walkScopedNodes(list, scope ? `${scope}/${node.id}` : node.id, out, depth + 1, [...ancestors, node]);
  }
}

export function collectScopedFlowNodes(definition: unknown): ScopedFlowNode[] {
  const out: ScopedFlowNode[] = [];
  if (isRecord(definition)) walkScopedNodes(definition.nodes, '', out, 0, []);
  return out;
}

export function collectFlowDefinitionNodes(definition: unknown): Map<string, RecordValue> {
  const out = new Map<string, RecordValue>();
  if (!isRecord(definition) || !Array.isArray(definition.nodes)) return out;
  for (const node of definition.nodes) {
    if (isRecord(node) && typeof node.id === 'string' && !out.has(node.id)) out.set(node.id, node);
  }
  return out;
}

function resolveApprovalPinFields(node: RecordValue): { tool: string | undefined; schemaHash: string | undefined } {
  const input = isRecord(node.input) ? node.input : null;
  const pickStr = (candidates: readonly unknown[]): string | undefined => {
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate;
    }
    return undefined;
  };
  return {
    tool: pickStr([node.governedTool, node.tool, input?.governedTool, input?.tool, input?._governed_tool]),
    schemaHash: pickStr([
      node.governedSchemaHash,
      node.schemaHash,
      input?.governedSchemaHash,
      input?.schemaHash,
      input?._governed_schema_hash,
    ]),
  };
}

export function extractConnectToolPins(definition: unknown): ProvenanceConnectToolPin[] {
  const pins: ProvenanceConnectToolPin[] = [];
  if (!isRecord(definition)) return pins;
  const push = (nodeId: unknown, tool: unknown, schemaHash: unknown) => {
    if (typeof nodeId !== 'string' || typeof tool !== 'string' || typeof schemaHash !== 'string') return;
    if (!tool.trim() || !DIGEST_RE.test(schemaHash)) return;
    pins.push({ nodeId, tool, schemaHash });
  };
  if (
    isRecord(definition.trigger) &&
    definition.trigger.type === 'poll' &&
    isRecord(definition.trigger.source) &&
    definition.trigger.source.kind === 'connect_tool'
  ) {
    push(definition.trigger.id, definition.trigger.source.tool, definition.trigger.source.schemaHash);
  }
  for (const { scopedId, node } of collectScopedFlowNodes(definition)) {
    if (typeof node.type === 'string' && CONNECT_TOOL_NODE_TYPES.has(node.type)) {
      push(scopedId, node.tool, node.schemaHash);
    } else if (node.type === 'approval') {
      const resolved = resolveApprovalPinFields(node);
      push(scopedId, resolved.tool, resolved.schemaHash);
    } else if ((node.type === 'agent' || node.type === 'agent_loop') && isRecord(node.schemaHashes)) {
      for (const [toolName, schemaHash] of Object.entries(node.schemaHashes)) {
        push(scopedId, toolName, schemaHash);
      }
    }
  }
  const unique = new Map<string, ProvenanceConnectToolPin>();
  for (const pin of pins) unique.set(`${pin.nodeId}\0${pin.tool}\0${pin.schemaHash}`, pin);
  return [...unique.values()].sort(comparePins);
}

function genesisHashFor(fields: {
  orgId: string;
  runId: string;
  workflowId: string;
  definitionSha256: string;
  triggerPayloadSha256: string;
}): string {
  return digestOf({
    orgId: fields.orgId,
    runId: fields.runId,
    workflowId: fields.workflowId,
    definitionSha256: fields.definitionSha256,
    triggerPayloadSha256: fields.triggerPayloadSha256,
  });
}

function stepChainHash(prevChainHash: string, fields: Omit<ProvenanceStepRecord, 'prevChainHash' | 'chainHash'>): string {
  return digestOf({ domain: PROVENANCE_STEP_CHAIN_DOMAIN, prevChainHash, ...fields });
}

function bundleDigestFor(bundle: RecordValue): string {
  const { bundleDigest: _digest, signature: _signature, ...rest } = bundle;
  return `sha256:${canonicalDigest(PROVENANCE_BUNDLE_DIGEST_DOMAIN, rest)}`;
}

function keyBytes(secret: string | Uint8Array): Buffer {
  return typeof secret === 'string' ? Buffer.from(secret, 'utf8') : Buffer.from(secret);
}

function hmacDigest(secret: string | Uint8Array, bundleDigest: string): string {
  return createHmac('sha256', keyBytes(secret)).update(PROVENANCE_BUNDLE_DIGEST_DOMAIN, 'utf8').update('\0').update(bundleDigest, 'utf8').digest('hex');
}

function requireSafeId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value) || hasRawOrMintedSecret(value)) {
    throw new ProvenanceBundleError('invalid_input', `Invalid ${field}`);
  }
  return value;
}

function requireWorkflowId(value: unknown): string {
  if (!isValidWorkflowId(value) || hasRawOrMintedSecret(value)) {
    throw new ProvenanceBundleError('invalid_input', 'Invalid workflowId');
  }
  return value;
}

function normalizeReplayAudit(value: unknown): ProvenanceReplayAuditRecord | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new ProvenanceBundleError('invalid_input', 'Invalid replayAudit');
  if (hasRawOrMintedSecret(value)) throw new ProvenanceBundleError('raw_secret_detected', 'Replay audit contains a raw secret');
  for (const key of Object.keys(value)) {
    if (!REPLAY_AUDIT_KEYS.has(key)) throw new ProvenanceBundleError('invalid_input', `Unknown replayAudit field: ${key}`);
  }
  const sourceRunId = requireSafeId(value.sourceRunId, 'replayAudit.sourceRunId');
  const fromNodeId = requireSafeId(value.fromNodeId, 'replayAudit.fromNodeId');
  let actorId: string | undefined;
  if (value.actorId !== undefined && value.actorId !== null) {
    if (typeof value.actorId !== 'string') throw new ProvenanceBundleError('invalid_input', 'Invalid replayAudit.actorId');
    if (value.actorId.length > 0) actorId = optionalSafeId(value.actorId);
  }
  let orgRole: string | undefined;
  if (value.orgRole !== undefined && value.orgRole !== null) {
    if (typeof value.orgRole !== 'string') throw new ProvenanceBundleError('invalid_input', 'Invalid replayAudit.orgRole');
    if (value.orgRole.length > 0) orgRole = requireSafeId(value.orgRole, 'replayAudit.orgRole');
  }
  let overridePolicy: boolean | undefined;
  if (value.overridePolicy !== undefined && value.overridePolicy !== null) {
    if (typeof value.overridePolicy !== 'boolean') throw new ProvenanceBundleError('invalid_input', 'Invalid replayAudit.overridePolicy');
    overridePolicy = value.overridePolicy;
  }
  let blockedNodes: string[] | undefined;
  if (value.blockedNodes !== undefined && value.blockedNodes !== null) {
    if (!Array.isArray(value.blockedNodes) || value.blockedNodes.length > PROVENANCE_MAX_STEPS) {
      throw new ProvenanceBundleError('invalid_input', 'Invalid replayAudit.blockedNodes');
    }
    const validated = value.blockedNodes.map((nodeId, index) => requireSafeId(nodeId, `replayAudit.blockedNodes[${index}]`));
    blockedNodes = [...new Set(validated)].sort(compareStrings);
  }
  let snapshotCutoffIso: string | undefined;
  if (value.snapshotCutoffIso !== undefined && value.snapshotCutoffIso !== null) {
    const normalizedCutoff = normalizePreciseTimestamp(value.snapshotCutoffIso);
    if (normalizedCutoff === null) {
      throw new ProvenanceBundleError('invalid_input', 'Invalid replayAudit.snapshotCutoffIso');
    }
    snapshotCutoffIso = normalizedCutoff;
  }
  const seededStepsSha256 = optionalStrictDigest(value.seededStepsSha256, 'replayAudit.seededStepsSha256') ?? undefined;
  const seededStepsDigestEncoding = normalizeSeededStepsDigestEncoding(
    value.seededStepsDigestEncoding,
    'replayAudit.seededStepsDigestEncoding',
  );
  if (seededStepsDigestEncoding !== undefined && seededStepsSha256 === undefined) {
    throw new ProvenanceBundleError('invalid_input', 'replayAudit.seededStepsDigestEncoding requires seededStepsSha256');
  }
  let capturedStepAttempts: Record<string, number> | undefined;
  if (value.capturedStepAttempts !== undefined && value.capturedStepAttempts !== null) {
    if (!isRecord(value.capturedStepAttempts)) {
      throw new ProvenanceBundleError('invalid_input', 'Invalid replayAudit.capturedStepAttempts');
    }
    const keys = Object.keys(value.capturedStepAttempts).sort(compareStrings);
    if (keys.length > PROVENANCE_MAX_CAPTURED_STEPS) {
      throw new ProvenanceBundleError('invalid_input', 'Too many replayAudit.capturedStepAttempts entries');
    }
    const normalizedAttempts: Record<string, number> = {};
    for (const key of keys) {
      const safeKey = requireSafeId(key, `replayAudit.capturedStepAttempts.${key}`);
      const attempt = value.capturedStepAttempts[key];
      if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 1) {
        throw new ProvenanceBundleError('invalid_input', `Invalid replayAudit.capturedStepAttempts.${key}`);
      }
      normalizedAttempts[safeKey] = attempt;
    }
    capturedStepAttempts = normalizedAttempts;
  }
  return {
    sourceRunId,
    fromNodeId,
    ...(actorId !== undefined ? { actorId } : {}),
    ...(orgRole !== undefined ? { orgRole } : {}),
    ...(overridePolicy !== undefined ? { overridePolicy } : {}),
    ...(blockedNodes !== undefined ? { blockedNodes } : {}),
    ...(snapshotCutoffIso !== undefined ? { snapshotCutoffIso } : {}),
    ...(seededStepsSha256 !== undefined ? { seededStepsSha256 } : {}),
    ...(seededStepsDigestEncoding !== undefined ? { seededStepsDigestEncoding } : {}),
    ...(capturedStepAttempts !== undefined ? { capturedStepAttempts } : {}),
  };
}

function resolveDefinitionSha256(input: BuildProvenanceBundleInput): string {
  const stored = input.storedContentSha256 === undefined || input.storedContentSha256 === null ? null : normalizeDigest(input.storedContentSha256);
  if (input.storedContentSha256 !== undefined && input.storedContentSha256 !== null && stored === null) {
    throw new ProvenanceBundleError('invalid_input', 'Invalid stored content_sha256');
  }
  if (input.definition !== undefined) {
    const computed = digestOf(input.definition);
    if (stored !== null && stored !== computed) {
      throw new ProvenanceBundleError('definition_hash_mismatch', 'Flow definition does not match stored content_sha256');
    }
    return computed;
  }
  if (stored === null) throw new ProvenanceBundleError('invalid_input', 'Flow definition or content_sha256 is required');
  return stored;
}

function normalizeDigestEncoding(value: unknown, field: string): ProvenanceDigestEncoding | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !DIGEST_ENCODINGS.has(value)) {
    throw new ProvenanceBundleError('invalid_input', `Invalid ${field}`);
  }
  return value as ProvenanceDigestEncoding;
}

function normalizeStepOutputDigestEncoding(value: unknown, field: string): ProvenanceStepOutputDigestEncoding | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !STEP_OUTPUT_DIGEST_ENCODINGS.has(value)) {
    throw new ProvenanceBundleError('invalid_input', `Invalid ${field}`);
  }
  return value as ProvenanceStepOutputDigestEncoding;
}

function normalizeSeededStepsDigestEncoding(value: unknown, field: string): ProvenanceSeededStepsDigestEncoding | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !SEEDED_STEPS_DIGEST_ENCODINGS.has(value)) {
    throw new ProvenanceBundleError('invalid_input', `Invalid ${field}`);
  }
  return value as ProvenanceSeededStepsDigestEncoding;
}

function resolveTriggerDigest(input: BuildProvenanceBundleInput): {
  sha256: string;
  encoding?: ProvenanceDigestEncoding;
} {
  const explicitEncoding = normalizeDigestEncoding(input.triggerPayloadDigestEncoding, 'triggerPayloadDigestEncoding');
  if (input.triggerPayloadSha256 !== undefined && input.triggerPayloadSha256 !== null) {
    const supplied = normalizeDigest(input.triggerPayloadSha256);
    if (!supplied) throw new ProvenanceBundleError('invalid_input', 'Invalid triggerPayloadSha256');
    if (input.triggerPayload !== undefined) {
      if (explicitEncoding === 'postgres_jsonb_text') {
        throw new ProvenanceBundleError('invalid_input', 'Inline triggerPayload uses canonical_json digest encoding');
      }
      if (digestOf(input.triggerPayload) !== supplied) {
        throw new ProvenanceBundleError('trigger_hash_mismatch', 'Trigger payload does not match triggerPayloadSha256');
      }
      return { sha256: supplied, encoding: 'canonical_json' };
    }
    return { sha256: supplied, ...(explicitEncoding ? { encoding: explicitEncoding } : {}) };
  }
  if (explicitEncoding === 'postgres_jsonb_text') {
    throw new ProvenanceBundleError('invalid_input', 'Inline triggerPayload uses canonical_json digest encoding');
  }
  return {
    sha256: digestOf(input.triggerPayload === undefined ? null : input.triggerPayload),
    encoding: 'canonical_json',
  };
}

export function buildRunProvenanceBundle(input: BuildProvenanceBundleInput): RunProvenanceBundle {
  if (!isRecord(input)) throw new ProvenanceBundleError('invalid_input', 'Invalid bundle input');
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key) || !readOwnDataProperty(input, key).ok) {
      throw new ProvenanceBundleError('forbidden_key', `Forbidden property at $.${String(key)}`);
    }
  }
  if (!Array.isArray(input.steps)) throw new ProvenanceBundleError('invalid_input', 'steps must be an array');
  if (input.steps.length > PROVENANCE_MAX_STEPS) throw new ProvenanceBundleError('too_many_steps', 'Run has too many steps');
  const callbacksIn = input.callbacks ?? [];
  if (!Array.isArray(callbacksIn) || callbacksIn.length > PROVENANCE_MAX_CALLBACKS) {
    throw new ProvenanceBundleError('invalid_input', 'Invalid callbacks');
  }
  if (isRecord(input.replayAudit)) {
    const blockedProp = readOwnDataProperty(input.replayAudit, 'blockedNodes');
    if (!blockedProp.ok) throw new ProvenanceBundleError('forbidden_key', 'Forbidden property at $.replayAudit.blockedNodes');
    if (Array.isArray(blockedProp.value) && blockedProp.value.length > PROVENANCE_MAX_STEPS) {
      throw new ProvenanceBundleError('invalid_input', 'Invalid replayAudit.blockedNodes');
    }
    const attemptsProp = readOwnDataProperty(input.replayAudit, 'capturedStepAttempts');
    if (!attemptsProp.ok) throw new ProvenanceBundleError('forbidden_key', 'Forbidden property at $.replayAudit.capturedStepAttempts');
    if (isRecord(attemptsProp.value) && Reflect.ownKeys(attemptsProp.value).length > PROVENANCE_MAX_CAPTURED_STEPS) {
      throw new ProvenanceBundleError('invalid_input', 'Too many replayAudit.capturedStepAttempts entries');
    }
  }
  const builderBudget = checkStructuralBudget(input, MAX_BUILDER_TRAVERSAL_NODES, 64);
  if (!builderBudget.ok) {
    throw new ProvenanceBundleError(
      builderBudget.code === 'forbidden_key' ? 'forbidden_key' : 'input_too_large',
      builderBudget.message,
    );
  }
  const forbidden = findForbiddenKey(input, '$');
  if (forbidden) throw new ProvenanceBundleError('forbidden_key', `Forbidden property at ${forbidden}`);
  const orgId = requireSafeId(input.orgId, 'orgId');
  const flowSlug = requireSafeId(input.flowSlug, 'flowSlug');
  const flowId = requireSafeId(input.flowId, 'flowId');
  const flowVersionId = requireSafeId(input.flowVersionId, 'flowVersionId');
  const runId = requireSafeId(input.runId, 'runId');
  const workflowId = requireWorkflowId(input.workflowId);
  const runStatus = safeLabel(input.runStatus, 'unknown');
  const definitionSha256 = resolveDefinitionSha256(input);
  const triggerDigest = resolveTriggerDigest(input);
  const triggerPayloadSha256 = triggerDigest.sha256;
  const triggerPayloadDigestEncoding = triggerDigest.encoding;
  if (input.triggerPayloadSanitized !== undefined && typeof input.triggerPayloadSanitized !== 'boolean') {
    throw new ProvenanceBundleError('invalid_input', 'Invalid triggerPayloadSanitized');
  }
  if (input.triggerHashUnavailable !== undefined && typeof input.triggerHashUnavailable !== 'boolean') {
    throw new ProvenanceBundleError('invalid_input', 'Invalid triggerHashUnavailable');
  }
  if (input.triggerPayloadSanitized === true && input.triggerHashUnavailable === false) {
    throw new ProvenanceBundleError('invalid_input', 'Sanitized trigger payload requires triggerHashUnavailable');
  }
  const triggerPayloadSanitized = input.triggerPayloadSanitized === true;
  const triggerHashUnavailable = triggerPayloadSanitized || input.triggerHashUnavailable === true;
  const replayAudit = normalizeReplayAudit(input.replayAudit);
  const nodes = collectFlowDefinitionNodes(input.definition);
  const triggerRecord = isRecord(input.definition) && isRecord(input.definition.trigger) ? input.definition.trigger : null;
  const seenStepAttempts = new Set<string>();
  const normalized = input.steps.map((step, index) => {
    if (!isRecord(step)) throw new ProvenanceBundleError('invalid_input', `Invalid step at ${index}`);
    const nodeId = requireSafeId(step.nodeId, `steps[${index}].nodeId`);
    const attempt = typeof step.attempt === 'number' && Number.isSafeInteger(step.attempt) && step.attempt > 0 ? step.attempt : 1;
    const attemptKey = `${nodeId}\0${attempt}`;
    if (seenStepAttempts.has(attemptKey)) {
      throw new ProvenanceBundleError('duplicate_step_attempt', `Duplicate step (${nodeId}, attempt ${attempt})`);
    }
    seenStepAttempts.add(attemptKey);
    const node = nodes.get(nodeId);
    const triggerType = triggerRecord && triggerRecord.id === nodeId && typeof triggerRecord.type === 'string' ? triggerRecord.type : null;
    const nodeType = safeLabel(step.nodeType ?? (typeof node?.type === 'string' ? node.type : triggerType), '') || null;
    let inferredTool: unknown;
    let inferredSchema: unknown;
    if (node && typeof node.type === 'string' && CONNECT_TOOL_NODE_TYPES.has(node.type)) {
      inferredTool = node.tool;
      inferredSchema = node.schemaHash;
    } else if (node?.type === 'approval') {
      const resolvedApproval = resolveApprovalPinFields(node);
      inferredTool = resolvedApproval.tool;
      inferredSchema = resolvedApproval.schemaHash;
    } else if (
      triggerRecord !== null &&
      triggerRecord.id === nodeId &&
      triggerRecord.type === 'poll' &&
      isRecord(triggerRecord.source) &&
      triggerRecord.source.kind === 'connect_tool'
    ) {
      inferredTool = triggerRecord.source.tool;
      inferredSchema = triggerRecord.source.schemaHash;
    }
    const toolCandidate = step.toolName ?? (typeof inferredTool === 'string' ? inferredTool : undefined);
    const schemaCandidate = step.schemaHash ?? (typeof inferredSchema === 'string' ? inferredSchema : undefined);
    const suppliedOutputSha = optionalStrictDigest(step.outputSha256, `steps[${index}].outputSha256`);
    const hasInlineOutput = step.output !== undefined && step.output !== null;
    const explicitOutputEncoding = normalizeStepOutputDigestEncoding(step.outputDigestEncoding, `steps[${index}].outputDigestEncoding`);
    if (hasInlineOutput && explicitOutputEncoding === 'postgres_jsonb_text') {
      throw new ProvenanceBundleError('invalid_input', `steps[${index}] inline output uses canonical_json digest encoding`);
    }
    let resolvedInlineEncoding: ProvenanceStepOutputDigestEncoding | undefined;
    if (suppliedOutputSha !== null && hasInlineOutput) {
      const plainDigest = digestOf(step.output);
      const workerDigest = `sha256:${canonicalDigest('archway.flows.output.v1', step.output)}`;
      if (explicitOutputEncoding === 'canonical_json') {
        if (suppliedOutputSha !== plainDigest) {
          throw new ProvenanceBundleError('step_output_hash_mismatch', `steps[${index}] output does not match outputSha256`);
        }
        resolvedInlineEncoding = 'canonical_json';
      } else if (explicitOutputEncoding === 'archway.flows.output.v1') {
        if (suppliedOutputSha !== workerDigest) {
          throw new ProvenanceBundleError('step_output_hash_mismatch', `steps[${index}] output does not match outputSha256`);
        }
        resolvedInlineEncoding = 'archway.flows.output.v1';
      } else if (suppliedOutputSha === workerDigest) {
        resolvedInlineEncoding = 'archway.flows.output.v1';
      } else if (suppliedOutputSha === plainDigest) {
        resolvedInlineEncoding = 'canonical_json';
      } else {
        throw new ProvenanceBundleError('step_output_hash_mismatch', `steps[${index}] output does not match outputSha256`);
      }
    }
    const computedInlineOutput = suppliedOutputSha === null && hasInlineOutput;
    const outputSha256 =
      suppliedOutputSha ??
      (computedInlineOutput
        ? explicitOutputEncoding === 'archway.flows.output.v1'
          ? `sha256:${canonicalDigest('archway.flows.output.v1', step.output)}`
          : digestOf(step.output)
        : null);
    if (explicitOutputEncoding !== undefined && outputSha256 === null) {
      throw new ProvenanceBundleError('invalid_input', `steps[${index}].outputDigestEncoding requires outputSha256`);
    }
    const outputDigestEncoding: ProvenanceStepOutputDigestEncoding | undefined =
      resolvedInlineEncoding ??
      (computedInlineOutput ? (explicitOutputEncoding ?? 'canonical_json') : explicitOutputEncoding);
    const suppliedReceiptHash = optionalStrictDigest(step.receiptHash, `steps[${index}].receiptHash`);
    const hasReceiptId = typeof step.receiptId === 'string' && step.receiptId.length > 0;
    if (suppliedReceiptHash !== null && hasReceiptId) {
      if (`sha256:${sha256Hex(step.receiptId as string)}` !== suppliedReceiptHash) {
        throw new ProvenanceBundleError('receipt_hash_mismatch', `steps[${index}] receiptId does not match receiptHash`);
      }
    }
    const receiptHash = suppliedReceiptHash ?? (hasReceiptId ? `sha256:${sha256Hex(step.receiptId as string)}` : null);
    const toolName = typeof toolCandidate === 'string' ? safeLabel(toolCandidate, '') : '';
    const schemaHash = typeof schemaCandidate === 'string' ? normalizeDigest(schemaCandidate) : null;
    const actionId = optionalSafeId(step.actionId);
    const warrantId = optionalSafeId(step.warrantId);
    const errorCode = typeof step.errorCode === 'string' && step.errorCode.length > 0 ? safeLabel(step.errorCode, 'STEP_ERROR') : '';
    return {
      nodeId,
      nodeType,
      attempt,
      status: safeLabel(step.status, 'unknown'),
      startedAt: normalizeTimestamp(step.startedAt),
      finishedAt: normalizeTimestamp(step.finishedAt),
      inputSha256: optionalStrictDigest(step.inputSha256, `steps[${index}].inputSha256`),
      outputSha256,
      ...(outputDigestEncoding ? { outputDigestEncoding } : {}),
      ...(toolName ? { toolName } : {}),
      ...(schemaHash ? { schemaHash } : {}),
      ...(actionId ? { actionId } : {}),
      ...(warrantId ? { warrantId } : {}),
      ...(receiptHash ? { receiptHash } : {}),
      ...(errorCode ? { errorCode } : {}),
    };
  });
  normalized.sort(compareStepOrder);
  const genesisHash = genesisHashFor({ orgId, runId, workflowId, definitionSha256, triggerPayloadSha256 });
  let prevChainHash = genesisHash;
  const steps: ProvenanceStepRecord[] = normalized.map((fields, index) => {
    const withSeq = { seq: index + 1, ...fields };
    const chainHash = stepChainHash(prevChainHash, withSeq);
    const record: ProvenanceStepRecord = { ...withSeq, prevChainHash, chainHash };
    prevChainHash = chainHash;
    return record;
  });
  const seenCallbackDeliveryIds = new Set<string>();
  const callbacks: ProvenanceCallbackRecord[] = callbacksIn.map((cb, index) => {
    if (!isRecord(cb)) throw new ProvenanceBundleError('invalid_input', `Invalid callback at ${index}`);
    if (cb.payloadHashUnavailable !== undefined && typeof cb.payloadHashUnavailable !== 'boolean') {
      throw new ProvenanceBundleError('invalid_input', `Invalid callbacks[${index}].payloadHashUnavailable`);
    }
    const status = safeLabel(cb.status, 'unknown');
    if (!ALLOWED_CALLBACK_STATUSES.has(status)) {
      throw new ProvenanceBundleError('invalid_input', `Invalid callbacks[${index}].status`);
    }
    const suppliedCbSha = optionalStrictDigest(cb.payloadSha256, `callbacks[${index}].payloadSha256`);
    if (suppliedCbSha !== null && cb.payload !== undefined) {
      if (digestOf(cb.payload) !== suppliedCbSha) {
        throw new ProvenanceBundleError('callback_payload_hash_mismatch', `callbacks[${index}] payload does not match payloadSha256`);
      }
    }
    const payloadSha256 = suppliedCbSha ?? (cb.payload !== undefined ? digestOf(cb.payload) : null);
    const payloadHashUnavailable = cb.payloadHashUnavailable === true;
    const deliveredAt = normalizeTimestamp(cb.deliveredAt);
    if (payloadHashUnavailable && (status !== 'delivered' || payloadSha256 !== null)) {
      throw new ProvenanceBundleError(
        'invalid_input',
        `callbacks[${index}].payloadHashUnavailable is only valid for delivered callbacks without payloadSha256`,
      );
    }
    if (!callbackStateCoherent(status, payloadSha256, deliveredAt, payloadHashUnavailable ? true : undefined)) {
      throw new ProvenanceBundleError(
        'invalid_input',
        `callbacks[${index}] status does not match its payload digest and delivery time`,
      );
    }
    const deliveryId = optionalSafeId(cb.deliveryId) ?? `sha256:${sha256Hex(String(index))}`;
    if (seenCallbackDeliveryIds.has(deliveryId)) {
      throw new ProvenanceBundleError('duplicate_callback_delivery', `Duplicate callback deliveryId: ${deliveryId}`);
    }
    seenCallbackDeliveryIds.add(deliveryId);
    return {
      deliveryId,
      eventType: safeLabel(cb.eventType, 'unknown'),
      status,
      payloadSha256,
      ...(payloadHashUnavailable ? { payloadHashUnavailable: true as const } : {}),
      deliveredAt,
    };
  });
  callbacks.sort(compareCallbacks);
  const connectToolPins = extractConnectToolPins(input.definition);
  if (connectToolPins.length > PROVENANCE_MAX_PINS) {
    throw new ProvenanceBundleError('too_many_pins', 'Flow has too many connect tool pins');
  }
  const body = {
    schema: PROVENANCE_BUNDLE_SCHEMA,
    digestAlgorithm: 'sha256' as const,
    orgId,
    flowSlug,
    flowId,
    flowVersionId,
    runId,
    workflowId,
    runStatus,
    startedAt: normalizeTimestamp(input.startedAt),
    finishedAt: normalizeTimestamp(input.finishedAt),
    definitionSha256,
    triggerPayloadSha256,
    ...(triggerPayloadDigestEncoding ? { triggerPayloadDigestEncoding } : {}),
    ...(triggerPayloadSanitized ? { triggerPayloadSanitized: true as const } : {}),
    ...(triggerHashUnavailable ? { triggerHashUnavailable: true as const } : {}),
    ...(replayAudit ? { replayAudit } : {}),
    connectToolPins,
    genesisHash,
    steps,
    callbacks,
    finalChainHash: prevChainHash,
  };
  const bundleDigest = bundleDigestFor(body);
  let signature: ProvenanceBundleSignature | undefined;
  if (input.signingKey !== undefined) {
    const { keyId, secret } = input.signingKey;
    if (typeof keyId !== 'string' || !KEY_ID_RE.test(keyId) || hasRawOrMintedSecret(keyId)) {
      throw new ProvenanceBundleError('invalid_signing_key', 'Invalid signing key id');
    }
    if (keyBytes(secret).length < MIN_HMAC_KEY_BYTES) throw new ProvenanceBundleError('invalid_signing_key', 'Signing key is too short');
    signature = { algorithm: 'hmac-sha256', keyId, digest: hmacDigest(secret, bundleDigest) };
  }
  const bundle: RunProvenanceBundle = { ...body, bundleDigest, ...(signature ? { signature } : {}) };
  if (hasRawOrMintedSecret(bundle)) throw new ProvenanceBundleError('raw_secret_detected', 'Provenance bundle contains a raw secret');
  return bundle;
}

const TOP_LEVEL_KEYS = new Set([
  'schema', 'digestAlgorithm', 'orgId', 'flowSlug', 'flowId', 'flowVersionId', 'runId', 'workflowId', 'runStatus',
  'startedAt', 'finishedAt', 'definitionSha256', 'triggerPayloadSha256', 'triggerPayloadDigestEncoding',
  'triggerPayloadSanitized', 'triggerHashUnavailable', 'replayAudit', 'connectToolPins', 'genesisHash', 'steps',
  'callbacks', 'finalChainHash', 'bundleDigest', 'signature',
]);
const REPLAY_AUDIT_KEYS = new Set([
  'sourceRunId',
  'fromNodeId',
  'actorId',
  'orgRole',
  'overridePolicy',
  'blockedNodes',
  'snapshotCutoffIso',
  'seededStepsSha256',
  'seededStepsDigestEncoding',
  'capturedStepAttempts',
]);
const STEP_REQUIRED_KEYS = [
  'seq', 'nodeId', 'nodeType', 'attempt', 'status', 'startedAt', 'finishedAt', 'inputSha256', 'outputSha256', 'prevChainHash', 'chainHash',
] as const;
const STEP_OPTIONAL_KEYS = ['outputDigestEncoding', 'toolName', 'schemaHash', 'actionId', 'warrantId', 'receiptHash', 'errorCode'] as const;
const STEP_KEYS = new Set<string>([...STEP_REQUIRED_KEYS, ...STEP_OPTIONAL_KEYS]);
const CALLBACK_KEYS = new Set(['deliveryId', 'eventType', 'status', 'payloadSha256', 'payloadHashUnavailable', 'deliveredAt']);
const PIN_KEYS = new Set(['nodeId', 'tool', 'schemaHash']);
const SIGNATURE_KEYS = new Set(['algorithm', 'keyId', 'digest']);

const nullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';
const nullableDigest = (value: unknown): boolean => value === null || (typeof value === 'string' && DIGEST_RE.test(value));
const nullableTimestamp = (value: unknown): boolean => value === null || (typeof value === 'string' && normalizeTimestamp(value) === value);

function readOwnDataProperty(target: RecordValue, key: string): { ok: true; value: unknown } | { ok: false } {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (!descriptor) return { ok: true, value: undefined };
  if (!('value' in descriptor)) return { ok: false };
  return { ok: true, value: descriptor.value };
}

function checkStructuralBudget(
  root: unknown,
  maxNodes = MAX_BUNDLE_TRAVERSAL_NODES,
  maxDepth = MAX_BUNDLE_TRAVERSAL_DEPTH,
): { ok: true } | { ok: false; code: 'forbidden_key' | 'bundle_too_large'; path: string; message: string } {
  let visited = 0;
  const active = new Set<object>();
  const stack: Array<{ value: unknown; path: string; depth: number; exiting?: boolean }> = [{ value: root, path: '$', depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.exiting) {
      if (frame.value !== null && typeof frame.value === 'object') active.delete(frame.value);
      continue;
    }
    if (++visited > maxNodes) {
      return { ok: false, code: 'bundle_too_large', path: frame.path, message: 'Bundle exceeds structural node limit' };
    }
    if (frame.depth > maxDepth) {
      return { ok: false, code: 'bundle_too_large', path: frame.path, message: 'Bundle exceeds structural depth limit' };
    }
    const current = frame.value;
    if (current === null || typeof current !== 'object') continue;
    if (active.has(current)) {
      return { ok: false, code: 'bundle_too_large', path: frame.path, message: 'Bundle contains a circular reference' };
    }
    active.add(current);
    stack.push({ value: current, path: frame.path, depth: frame.depth, exiting: true });
    if (Array.isArray(current)) {
      if (current.length > maxNodes - visited) {
        return { ok: false, code: 'bundle_too_large', path: frame.path, message: 'Bundle exceeds structural node limit' };
      }
      for (const key of Reflect.ownKeys(current)) {
        if (typeof key !== 'string') {
          return { ok: false, code: 'forbidden_key', path: `${frame.path}.[symbol]`, message: 'Prototype pollution key or accessor is forbidden' };
        }
        if (key === 'length') continue;
        if (FORBIDDEN_KEYS.has(key)) {
          return { ok: false, code: 'forbidden_key', path: `${frame.path}.${key}`, message: 'Prototype pollution key or accessor is forbidden' };
        }
        const desc = Object.getOwnPropertyDescriptor(current, key);
        if (!desc || !('value' in desc)) {
          return { ok: false, code: 'forbidden_key', path: `${frame.path}.${key}`, message: 'Prototype pollution key or accessor is forbidden' };
        }
        stack.push({ value: desc.value, path: `${frame.path}[${key}]`, depth: frame.depth + 1 });
      }
    } else {
      const keys = Reflect.ownKeys(current);
      if (keys.length > maxNodes - visited) {
        return { ok: false, code: 'bundle_too_large', path: frame.path, message: 'Bundle exceeds structural node limit' };
      }
      for (const key of keys) {
        if (typeof key !== 'string') {
          return { ok: false, code: 'forbidden_key', path: `${frame.path}.[symbol]`, message: 'Prototype pollution key or accessor is forbidden' };
        }
        if (FORBIDDEN_KEYS.has(key)) {
          return { ok: false, code: 'forbidden_key', path: `${frame.path}.${key}`, message: 'Prototype pollution key or accessor is forbidden' };
        }
        const desc = Object.getOwnPropertyDescriptor(current, key);
        if (!desc || !('value' in desc)) {
          return { ok: false, code: 'forbidden_key', path: `${frame.path}.${key}`, message: 'Prototype pollution key or accessor is forbidden' };
        }
        stack.push({ value: desc.value, path: `${frame.path}.${key}`, depth: frame.depth + 1 });
      }
    }
  }
  return { ok: true };
}

function callbackStateCoherent(
  status: string,
  payloadSha256: string | null,
  deliveredAt: string | null,
  payloadHashUnavailable: unknown,
): boolean {
  if (!ALLOWED_CALLBACK_STATUSES.has(status)) return false;
  if (payloadHashUnavailable !== undefined && payloadHashUnavailable !== true) return false;
  if (payloadHashUnavailable === true) return status === 'delivered' && payloadSha256 === null && deliveredAt !== null;
  if (status === 'delivered') return payloadSha256 !== null && deliveredAt !== null;
  if (status === 'pending') return payloadSha256 === null && deliveredAt === null;
  return deliveredAt === null;
}

export function verifyRunProvenanceBundle(bundle: unknown, options: VerifyBundleOptions = {}): ProvenanceBundleVerification {
  const errors: ProvenanceVerificationError[] = [];
  const fail = (code: string, path: string, message: string) => {
    if (errors.length < PROVENANCE_MAX_VERIFICATION_ERRORS) {
      errors.push({ code, path, message });
    }
  };
  const errorsCapped = (): boolean => errors.length >= PROVENANCE_MAX_VERIFICATION_ERRORS;
  let signatureVerified = false;
  const pick = (key: string): string | null => {
    if (!isRecord(bundle)) return null;
    const prop = readOwnDataProperty(bundle, key);
    return prop.ok && typeof prop.value === 'string' ? prop.value : null;
  };
  const safeArrayProp = (key: string): unknown[] | null => {
    if (!isRecord(bundle)) return null;
    const prop = readOwnDataProperty(bundle, key);
    return prop.ok && Array.isArray(prop.value) ? prop.value : null;
  };
  const countSteps = (predicate: (step: RecordValue) => boolean): number => {
    const stepArr = safeArrayProp('steps');
    if (!stepArr || stepArr.length > PROVENANCE_MAX_STEPS) return 0;
    let total = 0;
    for (const step of stepArr) {
      if (isRecord(step) && predicate(step)) total += 1;
    }
    return total;
  };
  const summary = (): ProvenanceBundleSummary => {
    const stepArr = safeArrayProp('steps');
    const cbArr = safeArrayProp('callbacks');
    return {
      orgId: pick('orgId'),
      flowSlug: pick('flowSlug'),
      runId: pick('runId'),
      workflowId: pick('workflowId'),
      stepCount: stepArr ? stepArr.length : 0,
      actionCount: countSteps(step => {
        const prop = readOwnDataProperty(step, 'actionId');
        return prop.ok && typeof prop.value === 'string';
      }),
      warrantCount: countSteps(step => {
        const prop = readOwnDataProperty(step, 'warrantId');
        return prop.ok && typeof prop.value === 'string';
      }),
      receiptCount: countSteps(step => {
        const prop = readOwnDataProperty(step, 'receiptHash');
        return prop.ok && typeof prop.value === 'string';
      }),
      callbackCount: cbArr ? cbArr.length : 0,
      bundleDigest: pick('bundleDigest'),
      signatureVerified,
    };
  };
  try {
    if (!isRecord(bundle)) {
      fail('invalid_bundle', '$', 'Bundle must be a JSON object');
      return { ok: false, errors, summary: summary() };
    }
    const topKeys = Reflect.ownKeys(bundle);
    if (topKeys.length > TOP_LEVEL_KEYS.size + 32) {
      fail('bundle_too_large', '$', 'Bundle has too many top-level fields');
      return { ok: false, errors, summary: summary() };
    }
    for (const key of topKeys) {
      if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) {
        fail('forbidden_key', typeof key === 'string' ? `$.${key}` : '$.[symbol]', 'Prototype pollution key or accessor is forbidden');
        return { ok: false, errors, summary: summary() };
      }
      if (!readOwnDataProperty(bundle, key).ok) {
        fail('forbidden_key', `$.${key}`, 'Prototype pollution key or accessor is forbidden');
        return { ok: false, errors, summary: summary() };
      }
    }
    if (Array.isArray(bundle.steps) && bundle.steps.length > PROVENANCE_MAX_STEPS) {
      fail('too_many_steps', '$.steps', 'Too many steps');
      return { ok: false, errors, summary: summary() };
    }
    if (Array.isArray(bundle.callbacks) && bundle.callbacks.length > PROVENANCE_MAX_CALLBACKS) {
      fail('too_many_callbacks', '$.callbacks', 'Too many callbacks');
      return { ok: false, errors, summary: summary() };
    }
    if (Array.isArray(bundle.connectToolPins) && bundle.connectToolPins.length > PROVENANCE_MAX_PINS) {
      fail('too_many_pins', '$.connectToolPins', 'Too many connect tool pins');
      return { ok: false, errors, summary: summary() };
    }
    if (isRecord(bundle.replayAudit)) {
      const blockedProp = readOwnDataProperty(bundle.replayAudit, 'blockedNodes');
      if (!blockedProp.ok) {
        fail('forbidden_key', '$.replayAudit.blockedNodes', 'Prototype pollution key or accessor is forbidden');
        return { ok: false, errors, summary: summary() };
      }
      if (Array.isArray(blockedProp.value) && blockedProp.value.length > PROVENANCE_MAX_STEPS) {
        fail('invalid_replay_audit', '$.replayAudit.blockedNodes', 'Too many blocked nodes');
        return { ok: false, errors, summary: summary() };
      }
      const attemptsProp = readOwnDataProperty(bundle.replayAudit, 'capturedStepAttempts');
      if (!attemptsProp.ok) {
        fail('forbidden_key', '$.replayAudit.capturedStepAttempts', 'Prototype pollution key or accessor is forbidden');
        return { ok: false, errors, summary: summary() };
      }
      if (isRecord(attemptsProp.value) && Reflect.ownKeys(attemptsProp.value).length > PROVENANCE_MAX_CAPTURED_STEPS) {
        fail('invalid_replay_audit', '$.replayAudit.capturedStepAttempts', 'Too many captured step attempts');
        return { ok: false, errors, summary: summary() };
      }
    }
    const budgetCheck = checkStructuralBudget(bundle);
    if (!budgetCheck.ok) {
      fail(budgetCheck.code, budgetCheck.path, budgetCheck.message);
      return { ok: false, errors, summary: summary() };
    }
    const forbidden = findForbiddenKey(bundle, '$');
    if (forbidden) {
      fail('forbidden_key', forbidden, 'Prototype pollution key or accessor is forbidden');
      return { ok: false, errors, summary: summary() };
    }
    const findings = scanRawSecrets(bundle);
    const mintedPaths = findMintedFlowsCredentials(bundle);
    if (findings.length > 0 || mintedPaths.length > 0) {
      for (const finding of findings.slice(0, 20)) fail('raw_secret_detected', finding.path, finding.message);
      for (const mintedPath of mintedPaths.slice(0, 20)) fail('raw_secret_detected', mintedPath, 'Minted Flows credential is forbidden');
      return { ok: false, errors, summary: summary() };
    }
    try {
      canonicalizeJson(bundle);
    } catch {
      fail('invalid_bundle', '$', 'Bundle is not canonical JSON');
      return { ok: false, errors, summary: summary() };
    }
    if (bundle.schema !== PROVENANCE_BUNDLE_SCHEMA) fail('unsupported_schema', '$.schema', 'Unsupported bundle schema');
    if (bundle.digestAlgorithm !== 'sha256') fail('unsupported_digest', '$.digestAlgorithm', 'Unsupported digest algorithm');
    for (const key of Object.keys(bundle)) {
      if (errorsCapped()) break;
      if (!TOP_LEVEL_KEYS.has(key)) fail('unknown_field', `$.${key}`, 'Unknown bundle field');
    }
    for (const key of ['orgId', 'flowSlug', 'flowId', 'flowVersionId', 'runId', 'workflowId', 'runStatus'] as const) {
      const value = bundle[key];
      const valid = key === 'workflowId' ? isValidWorkflowId(value) : typeof value === 'string' && SAFE_ID_RE.test(value);
      if (!valid) fail('invalid_field', `$.${key}`, `Invalid ${key}`);
    }
    for (const key of ['startedAt', 'finishedAt'] as const) {
      if (!nullableTimestamp(bundle[key])) fail('invalid_field', `$.${key}`, `Invalid ${key}`);
    }
    for (const key of ['definitionSha256', 'triggerPayloadSha256', 'genesisHash', 'finalChainHash', 'bundleDigest'] as const) {
      const value = bundle[key];
      if (typeof value !== 'string' || !DIGEST_RE.test(value)) fail('invalid_digest', `$.${key}`, `Invalid ${key}`);
    }
    if (
      bundle.triggerPayloadDigestEncoding !== undefined &&
      (typeof bundle.triggerPayloadDigestEncoding !== 'string' || !DIGEST_ENCODINGS.has(bundle.triggerPayloadDigestEncoding))
    ) {
      fail('invalid_field', '$.triggerPayloadDigestEncoding', 'Invalid triggerPayloadDigestEncoding');
    }
    if (bundle.triggerPayloadSanitized !== undefined && bundle.triggerPayloadSanitized !== true) {
      fail('invalid_field', '$.triggerPayloadSanitized', 'Invalid triggerPayloadSanitized');
    }
    if (bundle.triggerHashUnavailable !== undefined && bundle.triggerHashUnavailable !== true) {
      fail('invalid_field', '$.triggerHashUnavailable', 'Invalid triggerHashUnavailable');
    }
    if (bundle.triggerPayloadSanitized === true && bundle.triggerHashUnavailable !== true) {
      fail('invalid_field', '$.triggerHashUnavailable', 'Sanitized trigger payload requires triggerHashUnavailable');
    }
    if (bundle.replayAudit !== undefined && !errorsCapped()) {
      const replayAudit = bundle.replayAudit;
      if (!isRecord(replayAudit)) {
        fail('invalid_replay_audit', '$.replayAudit', 'replayAudit must be an object');
      } else {
        for (const key of Object.keys(replayAudit)) {
          if (errorsCapped()) break;
          if (!REPLAY_AUDIT_KEYS.has(key)) fail('unknown_field', `$.replayAudit.${key}`, 'Unknown replayAudit field');
        }
        if (typeof replayAudit.sourceRunId !== 'string' || !SAFE_ID_RE.test(replayAudit.sourceRunId)) {
          fail('invalid_replay_audit', '$.replayAudit.sourceRunId', 'Invalid replayAudit.sourceRunId');
        }
        if (typeof replayAudit.fromNodeId !== 'string' || !SAFE_ID_RE.test(replayAudit.fromNodeId)) {
          fail('invalid_replay_audit', '$.replayAudit.fromNodeId', 'Invalid replayAudit.fromNodeId');
        }
        if (replayAudit.actorId !== undefined && (typeof replayAudit.actorId !== 'string' || !SAFE_ID_RE.test(replayAudit.actorId))) {
          fail('invalid_replay_audit', '$.replayAudit.actorId', 'Invalid replayAudit.actorId');
        }
        if (replayAudit.orgRole !== undefined && (typeof replayAudit.orgRole !== 'string' || !SAFE_ID_RE.test(replayAudit.orgRole))) {
          fail('invalid_replay_audit', '$.replayAudit.orgRole', 'Invalid replayAudit.orgRole');
        }
        if (replayAudit.overridePolicy !== undefined && typeof replayAudit.overridePolicy !== 'boolean') {
          fail('invalid_replay_audit', '$.replayAudit.overridePolicy', 'Invalid replayAudit.overridePolicy');
        }
        if (replayAudit.blockedNodes !== undefined) {
          if (!Array.isArray(replayAudit.blockedNodes) || replayAudit.blockedNodes.length > PROVENANCE_MAX_STEPS) {
            fail('invalid_replay_audit', '$.replayAudit.blockedNodes', 'Invalid replayAudit.blockedNodes');
          } else {
            for (let index = 0; index < replayAudit.blockedNodes.length && !errorsCapped(); index++) {
              const nodeId = replayAudit.blockedNodes[index];
              if (typeof nodeId !== 'string' || !SAFE_ID_RE.test(nodeId)) {
                fail('invalid_replay_audit', `$.replayAudit.blockedNodes[${index}]`, 'Invalid blocked node id');
                continue;
              }
              const prior = index > 0 ? replayAudit.blockedNodes[index - 1] : undefined;
              if (typeof prior === 'string' && compareStrings(prior, nodeId) >= 0) {
                fail('invalid_replay_audit', `$.replayAudit.blockedNodes[${index}]`, 'blockedNodes must be strictly sorted');
              }
            }
          }
        }
        if (
          replayAudit.snapshotCutoffIso !== undefined &&
          (typeof replayAudit.snapshotCutoffIso !== 'string' || normalizePreciseTimestamp(replayAudit.snapshotCutoffIso) !== replayAudit.snapshotCutoffIso)
        ) {
          fail('invalid_replay_audit', '$.replayAudit.snapshotCutoffIso', 'Invalid replayAudit.snapshotCutoffIso');
        }
        if (
          replayAudit.seededStepsSha256 !== undefined &&
          (typeof replayAudit.seededStepsSha256 !== 'string' || !DIGEST_RE.test(replayAudit.seededStepsSha256))
        ) {
          fail('invalid_replay_audit', '$.replayAudit.seededStepsSha256', 'Invalid replayAudit.seededStepsSha256');
        }
        if (replayAudit.seededStepsDigestEncoding !== undefined) {
          if (
            typeof replayAudit.seededStepsDigestEncoding !== 'string' ||
            !SEEDED_STEPS_DIGEST_ENCODINGS.has(replayAudit.seededStepsDigestEncoding) ||
            replayAudit.seededStepsSha256 === undefined
          ) {
            fail('invalid_replay_audit', '$.replayAudit.seededStepsDigestEncoding', 'Invalid replayAudit.seededStepsDigestEncoding');
          }
        }
        if (replayAudit.capturedStepAttempts !== undefined) {
          if (!isRecord(replayAudit.capturedStepAttempts)) {
            fail('invalid_replay_audit', '$.replayAudit.capturedStepAttempts', 'Invalid replayAudit.capturedStepAttempts');
          } else {
            const entries = Object.entries(replayAudit.capturedStepAttempts);
            if (entries.length > PROVENANCE_MAX_CAPTURED_STEPS) {
              fail('invalid_replay_audit', '$.replayAudit.capturedStepAttempts', 'Too many captured step attempts');
            } else {
              for (let i = 0; i < entries.length && !errorsCapped(); i++) {
                const [nodeId, attempt] = entries[i]!;
                if (!SAFE_ID_RE.test(nodeId) || typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 1) {
                  fail('invalid_replay_audit', `$.replayAudit.capturedStepAttempts.${nodeId}`, 'Invalid captured step attempt');
                }
              }
            }
          }
        }
      }
    }
    if (!Array.isArray(bundle.connectToolPins)) {
      fail('invalid_field', '$.connectToolPins', 'connectToolPins must be an array');
    } else if (!errorsCapped()) {
      for (let index = 0; index < bundle.connectToolPins.length && !errorsCapped(); index++) {
        const pin = bundle.connectToolPins[index];
        const path = `$.connectToolPins[${index}]`;
        if (!isRecord(pin) || Object.keys(pin).some(k => !PIN_KEYS.has(k)) || typeof pin.nodeId !== 'string' || typeof pin.tool !== 'string' || typeof pin.schemaHash !== 'string' || !DIGEST_RE.test(pin.schemaHash)) {
          fail('invalid_pin', path, 'Invalid connect tool pin');
          continue;
        }
        const prior = index > 0 ? bundle.connectToolPins[index - 1] : undefined;
        if (isRecord(prior) && typeof prior.nodeId === 'string' && typeof prior.tool === 'string' && typeof prior.schemaHash === 'string' && comparePins(prior as unknown as ProvenanceConnectToolPin, pin as unknown as ProvenanceConnectToolPin) >= 0) {
          fail('pin_order', path, 'connectToolPins must be strictly sorted');
        }
      }
    }
    if (!Array.isArray(bundle.callbacks)) {
      fail('invalid_field', '$.callbacks', 'callbacks must be an array');
    } else if (!errorsCapped()) {
      const seenDeliveryIds = new Set<string>();
      for (let index = 0; index < bundle.callbacks.length && !errorsCapped(); index++) {
        const cb = bundle.callbacks[index];
        const path = `$.callbacks[${index}]`;
        if (
          !isRecord(cb) ||
          Object.keys(cb).some(k => !CALLBACK_KEYS.has(k)) ||
          typeof cb.deliveryId !== 'string' || !SAFE_ID_RE.test(cb.deliveryId) ||
          typeof cb.eventType !== 'string' || !SAFE_ID_RE.test(cb.eventType) ||
          typeof cb.status !== 'string' || !SAFE_ID_RE.test(cb.status) ||
          !nullableDigest(cb.payloadSha256) ||
          (cb.payloadHashUnavailable !== undefined && cb.payloadHashUnavailable !== true) ||
          !nullableTimestamp(cb.deliveredAt)
        ) {
          fail('invalid_callback', path, 'Invalid callback digest');
          continue;
        }
        if (seenDeliveryIds.has(cb.deliveryId)) {
          fail('duplicate_callback_delivery', path, 'Duplicate callback deliveryId');
        } else {
          seenDeliveryIds.add(cb.deliveryId);
        }
        if (!callbackStateCoherent(cb.status as string, cb.payloadSha256 as string | null, cb.deliveredAt as string | null, cb.payloadHashUnavailable)) {
          fail('invalid_callback_state', path, 'Callback status does not match its payload digest and delivery time');
          continue;
        }
        const prior = bundle.callbacks[index - 1];
        if (index > 0 && isRecord(prior) && typeof prior.deliveryId === 'string' && compareCallbacks(prior as unknown as ProvenanceCallbackRecord, cb as unknown as ProvenanceCallbackRecord) > 0) {
          fail('callback_order', path, 'callbacks must be sorted');
        }
      }
    }
    const definitionSha256 = typeof bundle.definitionSha256 === 'string' ? bundle.definitionSha256 : '';
    const triggerPayloadSha256 = typeof bundle.triggerPayloadSha256 === 'string' ? bundle.triggerPayloadSha256 : '';
    const expectedGenesis = genesisHashFor({
      orgId: typeof bundle.orgId === 'string' ? bundle.orgId : '',
      runId: typeof bundle.runId === 'string' ? bundle.runId : '',
      workflowId: typeof bundle.workflowId === 'string' ? bundle.workflowId : '',
      definitionSha256,
      triggerPayloadSha256,
    });
    if (bundle.genesisHash !== expectedGenesis) fail('genesis_mismatch', '$.genesisHash', 'Genesis hash does not match run identity, definition and trigger digests');
    let prevChainHash = expectedGenesis;
    if (!Array.isArray(bundle.steps)) {
      fail('invalid_field', '$.steps', 'steps must be an array');
    } else if (!errorsCapped()) {
      let previousOrder: { startedAt: string | null; finishedAt: string | null; attempt: number; nodeId: string } | null = null;
      const seenStepAttempts = new Set<string>();
      for (let index = 0; index < bundle.steps.length && !errorsCapped(); index++) {
        const step = bundle.steps[index];
        const path = `$.steps[${index}]`;
        if (!isRecord(step)) {
          fail('invalid_step', path, 'Step must be an object');
          continue;
        }
        for (const key of Object.keys(step)) if (!STEP_KEYS.has(key)) fail('unknown_field', `${path}.${key}`, 'Unknown step field');
        for (const key of STEP_REQUIRED_KEYS) if (!Object.hasOwn(step, key)) fail('missing_field', `${path}.${key}`, 'Missing step field');
        if (step.seq !== index + 1) fail('step_sequence', `${path}.seq`, 'Step sequence is not contiguous');
        if (typeof step.nodeId !== 'string' || !SAFE_ID_RE.test(step.nodeId)) fail('invalid_field', `${path}.nodeId`, 'Invalid nodeId');
        if (!nullableString(step.nodeType)) fail('invalid_field', `${path}.nodeType`, 'Invalid nodeType');
        if (typeof step.attempt !== 'number' || !Number.isSafeInteger(step.attempt) || step.attempt < 1) fail('invalid_field', `${path}.attempt`, 'Invalid attempt');
        if (typeof step.nodeId === 'string' && typeof step.attempt === 'number' && Number.isSafeInteger(step.attempt) && step.attempt >= 1) {
          const attemptKey = `${step.nodeId}\0${step.attempt}`;
          if (seenStepAttempts.has(attemptKey)) {
            fail('duplicate_step_attempt', path, 'Duplicate step nodeId and attempt');
          } else {
            seenStepAttempts.add(attemptKey);
          }
        }
        if (typeof step.status !== 'string') fail('invalid_field', `${path}.status`, 'Invalid status');
        if (!nullableTimestamp(step.startedAt)) fail('invalid_field', `${path}.startedAt`, 'Invalid startedAt');
        if (!nullableTimestamp(step.finishedAt)) fail('invalid_field', `${path}.finishedAt`, 'Invalid finishedAt');
        if (!nullableDigest(step.inputSha256)) fail('invalid_digest', `${path}.inputSha256`, 'Invalid inputSha256');
        if (!nullableDigest(step.outputSha256)) fail('invalid_digest', `${path}.outputSha256`, 'Invalid outputSha256');
        if (step.outputDigestEncoding !== undefined) {
          if (typeof step.outputDigestEncoding !== 'string' || !STEP_OUTPUT_DIGEST_ENCODINGS.has(step.outputDigestEncoding)) {
            fail('invalid_field', `${path}.outputDigestEncoding`, 'Invalid outputDigestEncoding');
          } else if (step.outputSha256 === null) {
            fail('invalid_field', `${path}.outputDigestEncoding`, 'outputDigestEncoding requires outputSha256');
          }
        }
        if (step.schemaHash !== undefined && (typeof step.schemaHash !== 'string' || !DIGEST_RE.test(step.schemaHash))) fail('invalid_digest', `${path}.schemaHash`, 'Invalid schemaHash');
        if (step.receiptHash !== undefined && (typeof step.receiptHash !== 'string' || !DIGEST_RE.test(step.receiptHash))) fail('invalid_digest', `${path}.receiptHash`, 'Invalid receiptHash');
        for (const key of ['toolName', 'actionId', 'warrantId', 'errorCode'] as const) {
          if (step[key] !== undefined && (typeof step[key] !== 'string' || !SAFE_ID_RE.test(step[key] as string))) fail('invalid_field', `${path}.${key}`, `Invalid ${key}`);
        }
        if (step.prevChainHash !== prevChainHash) fail('chain_link_broken', `${path}.prevChainHash`, 'Step does not link to the previous chain hash');
        const order = {
          startedAt: typeof step.startedAt === 'string' ? step.startedAt : null,
          finishedAt: typeof step.finishedAt === 'string' ? step.finishedAt : null,
          attempt: typeof step.attempt === 'number' ? step.attempt : 0,
          nodeId: typeof step.nodeId === 'string' ? step.nodeId : '',
        };
        if (previousOrder && compareStepOrder(previousOrder, order) > 0) fail('step_order', path, 'Steps are not in canonical order');
        previousOrder = order;
        const { prevChainHash: _prev, chainHash: _chain, ...fields } = step;
        const recomputed = digestOf({ domain: PROVENANCE_STEP_CHAIN_DOMAIN, prevChainHash, ...fields });
        if (step.chainHash !== recomputed) fail('chain_hash_mismatch', `${path}.chainHash`, 'Step chain hash does not match step contents');
        prevChainHash = typeof step.chainHash === 'string' ? step.chainHash : recomputed;
      }
    }
    if (!errorsCapped()) {
      if (bundle.finalChainHash !== prevChainHash) fail('final_chain_mismatch', '$.finalChainHash', 'finalChainHash does not match the last step');
      const recomputedDigest = bundleDigestFor(bundle);
      if (bundle.bundleDigest !== recomputedDigest) fail('bundle_digest_mismatch', '$.bundleDigest', 'bundleDigest does not match bundle contents');
      const signature = bundle.signature;
      if (signature !== undefined) {
        if (
          !isRecord(signature) ||
          Object.keys(signature).some(k => !SIGNATURE_KEYS.has(k)) ||
          signature.algorithm !== 'hmac-sha256' ||
          typeof signature.keyId !== 'string' || !KEY_ID_RE.test(signature.keyId) ||
          typeof signature.digest !== 'string' || !HEX_HMAC_RE.test(signature.digest)
        ) {
          fail('invalid_signature', '$.signature', 'Malformed signature');
        } else if (options.hmacKey !== undefined) {
          if (options.expectedKeyId !== undefined && signature.keyId !== options.expectedKeyId) {
            fail('signature_key_mismatch', '$.signature.keyId', 'Signature key id does not match');
          } else {
            const expected = Buffer.from(hmacDigest(options.hmacKey, recomputedDigest), 'hex');
            const actual = Buffer.from(signature.digest, 'hex');
            if (expected.length === actual.length && timingSafeEqual(expected, actual)) signatureVerified = true;
            else fail('signature_mismatch', '$.signature.digest', 'HMAC signature is invalid');
          }
        }
      }
      if (options.hmacKey !== undefined && signature === undefined) fail('signature_missing', '$.signature', 'Bundle is not signed');
      else if (options.requireSignature === true && !signatureVerified && !errors.some(e => e.path.startsWith('$.signature'))) {
        fail('signature_unverified', '$.signature', 'Signature verification requires an HMAC key');
      }
    }
  } catch {
    fail('invalid_bundle', '$', 'Bundle could not be verified');
  }
  return { ok: errors.length === 0, errors, summary: summary() };
}
