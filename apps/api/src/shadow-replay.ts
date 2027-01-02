import type { Pool, PoolClient } from 'pg';
import { withOrgTx } from '@archwayai/flows-db';
import {
  DEFAULT_CHAT_MAX_MESSAGE_BYTES,
  PureTsFlowValidator,
  canonicalDigest,
  canonicalizeJson,
  evaluateFilter,
  scanRawSecrets,
  sha256Hex,
  simulateFlowDryRun,
  validateFlowDefinition,
  type FlowDefinition,
} from '@archwayai/flows-config';
import {
  collectFlowDefinitionNodes,
  collectScopedFlowNodes,
  flowToMcpToolDescriptor,
  hasMintedFlowsCredential,
  matchesJsonSchema,
  type JsonSchema,
} from '@archwayai/flows-extensions';
import type { AuthIdentity } from './auth.js';
import { canAuthor, recordAuditEvent } from './governance.js';
import { definitionRequiresV2Bridge } from './starter-http.js';
import {
  CHILD_SUBFLOW_RUN_NAMESPACE,
  SAFE_RESOURCE_ID_RE,
  SLUG_RE,
  SYNC_OUTPUT_VALIDATION_NAMESPACE,
  TERMINAL_RUN_STATUSES,
  toIsoTimestamp,
} from './wave4-context.js';

type ObjectValue = Record<string, unknown>;

function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface ShadowReplayDeps {
  readonly pool: Pool;
  readonly strictHttpActivation: boolean;
  readonly nowSec?: () => number;
  readonly resolveStrictHttpV1: (
    definition: Record<string, unknown>,
    subflows: Record<string, Record<string, unknown>>,
    versionPublishedAt?: unknown,
    hasStrictMarker?: boolean,
  ) => boolean;
  readonly hasStrictHttpV1Marker: (client: PoolClient, versionId: string) => Promise<boolean>;
  readonly validateFormSubmission: (
    trigger: Record<string, unknown>,
    fields: Record<string, unknown>,
  ) => { readonly ok: true } | { readonly ok: false; readonly error: string };
  readonly resolveExternalSubflowPin: (
    node: Record<string, unknown>,
  ) => { readonly slug: string; readonly versionId: string; readonly pin: string } | null;
  readonly hasExternalSubflowRef: (def: unknown, depth?: number) => boolean;
}

export const SHADOW_REPLAY_MAX_RUNS = 20;
const SHADOW_REPLAY_MAX_STEPS_PER_RUN = 200;
const SHADOW_REPLAY_OUTPUT_MAX_BYTES = 65_536;
const SHADOW_REPLAY_RUN_OUTPUT_BUDGET_BYTES = 196_608;
const SHADOW_REPLAY_AGGREGATE_OUTPUT_BUDGET_BYTES = SHADOW_REPLAY_RUN_OUTPUT_BUDGET_BYTES * SHADOW_REPLAY_MAX_RUNS;
const SHADOW_REPLAY_TRIGGER_MAX_BYTES = 262_144;
const SHADOW_REPLAY_AGGREGATE_TRIGGER_BUDGET_BYTES = 4_194_304;
const SHADOW_SUBFLOW_MAX_DEPTH = 8;
const SIMULATION_STEP_LIMIT_MESSAGE = 'Simulation step limit exceeded';
const SHADOW_REPLAY_FAILED_STATUSES = new Set(['failed', 'timed_out', 'start_failed']);
const compareTimestamps = (a: string | null, b: string | null): number => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1);
export type ShadowReplayRequest = { definition?: ObjectValue; versionId?: string; limit?: number; runIds?: string[] };
const SHADOW_REPLAY_KEYS = new Set(['definition', 'versionId', 'limit', 'runIds']);
export const parseShadowReplayRequest = (
  body: unknown,
  strictHttpActivation = false,
): { ok: true; value: ShadowReplayRequest } | { ok: false; error: string; findings?: unknown } => {
  if (!object(body)) return { ok: false, error: 'invalid_shadow_replay_request' };
  const unknownKey = Object.keys(body).find(key => !SHADOW_REPLAY_KEYS.has(key));
  if (unknownKey !== undefined) return { ok: false, error: 'unknown_field' };
  const { definition: bodyDefinition, ...bodyRest } = body;
  if (scanRawSecrets(bodyRest).length > 0 || hasMintedFlowsCredential(bodyRest)) return { ok: false, error: 'raw_secrets_forbidden' };
  if (bodyDefinition !== undefined && (scanRawSecrets(bodyDefinition).length > 0 || hasMintedFlowsCredential(bodyDefinition))) return { ok: false, error: 'raw_secrets_forbidden' };
  if (body.definition !== undefined && !object(body.definition)) return { ok: false, error: 'invalid_definition' };
  if (body.versionId !== undefined && (typeof body.versionId !== 'string' || !SAFE_RESOURCE_ID_RE.test(body.versionId))) return { ok: false, error: 'invalid_version_id' };
  if (body.definition !== undefined && body.versionId !== undefined) return { ok: false, error: 'definition_and_version_conflict' };
  if (body.limit !== undefined && (typeof body.limit !== 'number' || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > SHADOW_REPLAY_MAX_RUNS)) {
    return { ok: false, error: 'invalid_limit' };
  }
  let runIds: string[] | undefined;
  if (body.runIds !== undefined) {
    if (
      !Array.isArray(body.runIds) ||
      body.runIds.length < 1 ||
      body.runIds.length > SHADOW_REPLAY_MAX_RUNS ||
      body.runIds.some(id => typeof id !== 'string' || !SAFE_RESOURCE_ID_RE.test(id))
    ) {
      return { ok: false, error: 'invalid_run_ids' };
    }
    runIds = [...new Set(body.runIds as string[])];
  }
  if (object(body.definition)) {
    const inlineLegacyHttpCompat = !strictHttpActivation && !definitionRequiresV2Bridge(body.definition);
    const validation = validateFlowDefinition(body.definition, { strict: true, legacyHttpCompat: inlineLegacyHttpCompat });
    if (!validation.ok) return { ok: false, error: 'invalid_definition', findings: validation.findings };
  }
  return {
    ok: true,
    value: {
      ...(object(body.definition) ? { definition: body.definition } : {}),
      ...(typeof body.versionId === 'string' ? { versionId: body.versionId } : {}),
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
      ...(runIds ? { runIds } : {}),
    },
  };
};
const isReadOnlyShadowNode = (node: ObjectValue): boolean =>
  node.type === 'query' ||
  node.type === 'refresh_entity' ||
  (node.type === 'connect_tool' && node.sideEffects === 'none') ||
  (node.type === 'http_request' &&
    typeof node.method === 'string' &&
    /^(?:GET|HEAD|OPTIONS)$/i.test(node.method) &&
    (node.sideEffects === undefined || node.sideEffects === 'none'));
const shadowSideEffectOf = (node: ObjectValue): string | null => {
  const declared = node.sideEffects === 'idempotent' || node.sideEffects === 'non_idempotent' ? node.sideEffects : null;
  if (node.type === 'query' || node.type === 'refresh_entity') return null;
  if (node.type === 'connect_tool') return node.sideEffects === 'none' ? null : declared ?? 'non_idempotent';
  if (node.type === 'http_request') return isReadOnlyShadowNode(node) ? null : declared ?? 'non_idempotent';
  if (node.type === 'approval') return 'governed';
  if (node.type === 'cli') return declared ?? 'non_idempotent';
  if (node.type === 'agent') return node.sideEffects === 'none' ? null : declared ?? 'non_idempotent';
  return declared;
};
const isScopedDedupeNode = (node: ObjectValue): boolean =>
  node.type === 'dedupe' && ((node.scopeKey !== undefined && node.scopeKey !== null) || (node.scope !== undefined && node.scope !== null));
const isPinnableShadowNode = (node: ObjectValue): boolean => isReadOnlyShadowNode(node) || isScopedDedupeNode(node);
const SHADOW_CONNECT_READ_TYPES = new Set(['connect_tool', 'query', 'refresh_entity']);
const SHADOW_CONNECT_BOUND_TYPES = new Set(['connect_tool', 'query', 'refresh_entity', 'approval', 'agent', 'agent_loop']);
const SHADOW_COSMETIC_NODE_KEYS = new Set(['title', 'description', 'notes', 'ui']);
const SHADOW_COSMETIC_FLOW_KEYS = new Set(['pinData', 'ui', 'title', 'description', 'notes']);
const SHADOW_FILTERED_TRIGGER_TYPES = new Set(['connections_event', 'webhook', 'form', 'chat', 'poll']);
const WORKER_OUTPUT_EXTERNALIZE_MAX_BYTES = 65_536;
const SHADOW_SIM_TOTAL_OUTPUT_MAX_BYTES = 1_048_576;
const SHADOW_MAX_SUBFLOW_DEFINITIONS = 16;
const SHADOW_MAX_SUBFLOW_QUERIES = 16;
const SHADOW_MAX_SUBFLOW_BYTES = 512 * 1024;
const loadBoundedShadowSubflows = async (
  deps: ShadowReplayDeps,
  orgId: string,
  rootDefinition: ObjectValue,
): Promise<{ subflows: Record<string, ObjectValue>; budgetExceeded: boolean }> => {
  if (!deps.hasExternalSubflowRef(rootDefinition)) return { subflows: {}, budgetExceeded: false };
  const resolved: Record<string, ObjectValue> = {};
  const state = { definitions: 0, queries: 0, bytes: 0, budgetExceeded: false };
  await withOrgTx(deps.pool, orgId, async client => {
    const visit = async (definition: ObjectValue, depth: number): Promise<void> => {
      if (depth >= SHADOW_SUBFLOW_MAX_DEPTH || state.budgetExceeded) return;
      const pending: ObjectValue[] = [];
      const collect = (nodes: unknown) => {
        if (!Array.isArray(nodes)) return;
        for (const raw of nodes) {
          if (!object(raw)) continue;
          pending.push(raw);
          if (raw.type === 'for_each') {
            if (Array.isArray(raw.body)) collect(raw.body);
            else if (object(raw.body) && Array.isArray(raw.body.nodes)) collect(raw.body.nodes);
          } else if (raw.type === 'subflow' && object(raw.definition)) {
            collect(raw.definition.nodes);
          }
        }
      };
      collect(definition.nodes);
      for (const node of pending) {
        if (state.budgetExceeded) break;
        if (node.type !== 'subflow' || object(node.definition)) continue;
        const ref = deps.resolveExternalSubflowPin(node);
        if (!ref || Object.hasOwn(resolved, ref.pin)) continue;
        if (state.queries >= SHADOW_MAX_SUBFLOW_QUERIES || state.definitions >= SHADOW_MAX_SUBFLOW_DEFINITIONS) {
          state.budgetExceeded = true;
          break;
        }
        state.queries += 1;
        const row = await client.query<{ definition_json: ObjectValue }>(
          'SELECT v.definition_json FROM fl_flow_versions v JOIN fl_flows f ON f.org_id=v.org_id AND f.id=v.flow_id WHERE f.slug=$1 AND v.id=$2 AND v.org_id=$3 AND f.org_id=$3',
          [ref.slug, ref.versionId, orgId],
        );
        const snapshot = row.rows[0]?.definition_json;
        if (!snapshot || !object(snapshot)) continue;
        let snapshotBytes = SHADOW_MAX_SUBFLOW_BYTES + 1;
        try {
          snapshotBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
        } catch {
          snapshotBytes = SHADOW_MAX_SUBFLOW_BYTES + 1;
        }
        if (state.bytes + snapshotBytes > SHADOW_MAX_SUBFLOW_BYTES) {
          state.budgetExceeded = true;
          break;
        }
        state.definitions += 1;
        state.bytes += snapshotBytes;
        resolved[ref.pin] = snapshot;
        await visit(snapshot, depth + 1);
      }
    };
    await visit(rootDefinition, 0);
  });
  return { subflows: resolved, budgetExceeded: state.budgetExceeded };
};
const WORKER_SANITIZED_KEY_SUFFIXES = [
  'authorization',
  'cookie',
  'passwd',
  'password',
  'passphrase',
  'secret',
  'token',
  'apikey',
  'privatekey',
];
const isWorkerSanitizedKey = (key: string): boolean => {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype' || key === '$expr' || key === '$secretRef') {
    return true;
  }
  const normalized = key.replace(/[-_]/g, '').toLowerCase();
  return WORKER_SANITIZED_KEY_SUFFIXES.some(suffix => normalized.endsWith(suffix)) || scanRawSecrets(key).length > 0;
};
const sanitizeWorkerOutput = (value: unknown, depth = 0): unknown => {
  if (depth > 64 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return scanRawSecrets(value).length > 0 ||
      hasMintedFlowsCredential(value) ||
      /\b(?:Bearer|Basic)\s+\S+/i.test(value) ||
      /war_v1\./.test(value)
      ? null
      : value;
  }
  if (Array.isArray(value)) {
    return value.map(item => sanitizeWorkerOutput(item, depth + 1));
  }
  if (object(value)) {
    const out: ObjectValue = {};
    for (const [k, v] of Object.entries(value)) {
      if (isWorkerSanitizedKey(k)) continue;
      out[k] = sanitizeWorkerOutput(v, depth + 1);
    }
    return out;
  }
  return value;
};
const pollFilterMayBeSanitized = (filter: unknown, payload: unknown): boolean => {
  const checkPath = (value: unknown, segments: readonly string[]): boolean => {
    let current: unknown = value;
    for (const seg of segments) {
      if (isWorkerSanitizedKey(seg)) return true;
      if (!object(current) || !Object.hasOwn(current, seg)) return true;
      current = current[seg];
    }
    return current === null || current === undefined;
  };
  const visit = (node: unknown, value: unknown, depth: number): boolean => {
    if (depth > 12 || !object(node) || typeof node.op !== 'string') return false;
    if (node.op === 'and' || node.op === 'or') {
      return Array.isArray(node.children) && node.children.some(child => visit(child, value, depth + 1));
    }
    if (node.op === 'not') {
      return visit(node.child, value, depth + 1);
    }
    if (typeof node.path !== 'string' || node.path.length === 0) return false;
    const segments = node.path.split('.');
    if (node.op === 'any' || node.op === 'all' || node.op === 'none') {
      if (checkPath(value, segments)) return true;
      let arr: unknown = value;
      for (const seg of segments) {
        arr = object(arr) ? arr[seg] : undefined;
      }
      if (!Array.isArray(arr)) return true;
      return arr.some(item => visit(node.where, item, depth + 1));
    }
    return checkPath(value, segments);
  };
  return visit(filter, payload, 0);
};
const pollSourceSignature = (trigger: ObjectValue, definition: unknown): string | null => {
  const src = object(trigger.source) ? trigger.source : null;
  const usesConnect = src !== null && src.kind === 'connect_tool';
  try {
    return canonicalizeJson({
      source: trigger.source ?? null,
      url: trigger.url ?? null,
      tool: trigger.tool ?? null,
      itemsPath: trigger.itemsPath ?? null,
      cursorPath: trigger.cursorPath ?? null,
      dedupeKeyPath: trigger.dedupeKeyPath ?? null,
      ...(usesConnect ? { connectProfileSlug: connectProfileSlugOf(definition) } : {}),
    });
  } catch {
    return null;
  }
};
const collectOutgoingEdgeNodeIds = (definition: unknown): Set<string> => {
  const out = new Set<string>();
  const visit = (rawNodes: unknown, rawEdges: unknown, depth: number): void => {
    if (depth > 16) return;
    const nodes = Array.isArray(rawNodes) ? rawNodes.filter(object) : [];
    const edges = Array.isArray(rawEdges) ? rawEdges.filter(object) : [];
    for (const edge of edges) {
      if (typeof edge.from === 'string') out.add(edge.from);
    }
    for (const node of nodes) {
      if (node.type !== 'for_each') continue;
      if (Array.isArray(node.body)) {
        const bodyNodes = node.body.filter(object);
        for (let i = 0; i + 1 < bodyNodes.length; i++) {
          if (typeof bodyNodes[i]!.id === 'string') out.add(bodyNodes[i]!.id as string);
        }
        visit(bodyNodes, [], depth + 1);
      } else if (object(node.body) && Array.isArray(node.body.nodes)) {
        const bodyNodes = node.body.nodes.filter(object);
        const bodyEdges = Array.isArray(node.body.edges) ? node.body.edges : [];
        if (bodyEdges.length === 0) {
          for (let i = 0; i + 1 < bodyNodes.length; i++) {
            if (typeof bodyNodes[i]!.id === 'string') out.add(bodyNodes[i]!.id as string);
          }
        }
        visit(bodyNodes, bodyEdges, depth + 1);
      }
    }
  };
  if (object(definition)) visit(definition.nodes, definition.edges, 0);
  return out;
};
const readTargetSignature = (node: ObjectValue): string | null => {
  const type = typeof node.type === 'string' ? node.type : '';
  if (!SHADOW_CONNECT_READ_TYPES.has(type) && type !== 'http_request' && !isScopedDedupeNode(node)) return null;
  const picked: ObjectValue = {};
  for (const [key, value] of Object.entries(node)) {
    if (SHADOW_COSMETIC_NODE_KEYS.has(key) || value === undefined) continue;
    picked[key] = key === 'method' && typeof value === 'string' ? value.toUpperCase() : value;
  }
  try {
    return canonicalizeJson(picked);
  } catch {
    return null;
  }
};
const readTargetsEquivalent = (historical: ObjectValue, candidate: ObjectValue): boolean => {
  if (historical.type !== candidate.type) return false;
  const a = readTargetSignature(historical);
  const b = readTargetSignature(candidate);
  return a !== null && b !== null && a === b;
};
const collectLoopBodyNodeIds = (definition: unknown): Set<string> => {
  const out = new Set<string>();
  if (!object(definition)) return out;
  const nodes = Array.isArray(definition.nodes) ? definition.nodes.filter(object) : [];
  const edges = Array.isArray(definition.edges) ? definition.edges.filter(object) : [];
  for (const node of nodes) {
    if (node.type !== 'for_each' || typeof node.id !== 'string') continue;
    const inlineBody = Array.isArray(node.body) ? node.body : object(node.body) && Array.isArray(node.body.nodes) ? node.body.nodes : null;
    if (inlineBody) {
      for (const scoped of collectScopedFlowNodes({ nodes: inlineBody })) out.add(String(scoped.node.id));
      continue;
    }
    const queue = edges
      .filter(edge => edge.from === node.id && (edge.port === 'item' || edge.port === 'body') && typeof edge.to === 'string')
      .map(edge => edge.to as string);
    const seen = new Set<string>(queue);
    while (queue.length > 0) {
      const current = queue.pop()!;
      for (const edge of edges) {
        if (edge.from === current && typeof edge.to === 'string' && edge.to !== node.id && !seen.has(edge.to)) {
          seen.add(edge.to);
          queue.push(edge.to);
        }
      }
    }
    for (const id of seen) out.add(id);
  }
  return out;
};
type ShadowRewrite = { flow: (definition: ObjectValue) => ObjectValue; node: (node: ObjectValue) => ObjectValue };
const omitKeys = (value: ObjectValue, keys: ReadonlySet<string>): ObjectValue => {
  const out: ObjectValue = {};
  for (const [key, inner] of Object.entries(value)) if (!keys.has(key)) out[key] = inner;
  return out;
};
const rewriteShadowNode = (value: unknown, rewrite: ShadowRewrite): unknown => {
  if (!object(value)) return value;
  const next = rewrite.node(value);
  if (next.type === 'subflow' && object(next.definition)) next.definition = rewriteShadowFlow(next.definition, rewrite);
  if (next.type === 'for_each') {
    if (Array.isArray(next.body)) next.body = next.body.map(inner => rewriteShadowNode(inner, rewrite));
    else if (object(next.body) && Array.isArray(next.body.nodes)) next.body = { ...next.body, nodes: next.body.nodes.map(inner => rewriteShadowNode(inner, rewrite)) };
  }
  return next;
};
const rewriteShadowFlow = (value: unknown, rewrite: ShadowRewrite): unknown => {
  if (!object(value)) return value;
  const next = rewrite.flow(value);
  if (Array.isArray(next.nodes)) next.nodes = next.nodes.map(inner => rewriteShadowNode(inner, rewrite));
  return next;
};
const SHADOW_COSMETIC_REWRITE: ShadowRewrite = {
  flow: definition => omitKeys(definition, SHADOW_COSMETIC_FLOW_KEYS),
  node: node => omitKeys(node, SHADOW_COSMETIC_NODE_KEYS),
};
const SHADOW_PIN_REWRITE: ShadowRewrite = {
  flow: definition => omitKeys(definition, new Set(['pinData'])),
  node: node => ({ ...node }),
};
const stripShadowCosmetic = (value: unknown): unknown => rewriteShadowNode(value, SHADOW_COSMETIC_REWRITE);
const stripPinData = (value: unknown): unknown => rewriteShadowFlow(value, SHADOW_PIN_REWRITE);
const containsBlobRef = (value: unknown, depth = 0): boolean => {
  if (depth > 64) return true;
  if (Array.isArray(value)) return value.some(inner => containsBlobRef(inner, depth + 1));
  if (!object(value)) return false;
  if (Object.hasOwn(value, '$blobRef')) return true;
  return Object.values(value).some(inner => containsBlobRef(inner, depth + 1));
};
const connectProfileSlugOf = (definition: unknown): string | null =>
  object(definition) && object(definition.tenant) && typeof definition.tenant.connectProfileSlug === 'string' ? definition.tenant.connectProfileSlug : null;
const shadowEdgesOf = (definition: unknown): ObjectValue[] =>
  object(definition) && Array.isArray(definition.edges) ? definition.edges.filter(object) : [];
const shadowTriggerIdOf = (definition: unknown): string | null =>
  object(definition) && object(definition.trigger) && typeof definition.trigger.id === 'string' ? definition.trigger.id : null;
const staticDedupeScopeOf = (node: ObjectValue): string | null => {
  const raw = node.scopeKey !== undefined && node.scopeKey !== null ? node.scopeKey : node.scope;
  return typeof raw === 'string' ? raw : null;
};
type ScopedDedupeEntry = {
  readonly scopedId: string;
  readonly topLevelOwnerId: string;
  readonly staticScope: string | null;
  readonly strippedCanonical: string;
};
type ShadowDefinitionIndex = {
  readonly definition: ObjectValue;
  readonly nodes: Map<string, ObjectValue>;
  readonly triggerId: string | null;
  readonly incoming: Map<string, ObjectValue[]>;
  readonly outgoing: Map<string, ObjectValue[]>;
  readonly edgeCanonical: Map<ObjectValue, string>;
  readonly strippedCanonicalById: Map<string, string>;
  readonly referencedStepIdsById: Map<string, readonly string[]>;
  readonly connectBoundIds: Set<string>;
  readonly scopedDedupes: readonly ScopedDedupeEntry[];
  readonly baseSignatureCache: Map<string, string | null>;
  readonly fullSignatureCache: Map<string, string | null>;
};
const STEP_REF_DOT_RE = /\bsteps\.([A-Za-z0-9_-]+)/g;
const STEP_REF_BRACKET_RE = /\bsteps\[['"]([A-Za-z0-9_-]+)['"]\]/g;
const STEP_REF_EXPR_KEYS = new Set([
  '$expr',
  'path',
  'items',
  'field',
  'key',
  'keyExpr',
  'source',
  'input',
  'left',
  'right',
  'valuePath',
  'expression',
  'idempotencyKey',
]);
const collectReferencedStepIds = (
  value: unknown,
  knownNodeIds: ReadonlySet<string>,
  out: Set<string>,
  inExprContext = false,
  depth = 0,
): void => {
  if (depth > 32 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (!value.includes('steps')) return;
    for (const re of [STEP_REF_DOT_RE, STEP_REF_BRACKET_RE]) {
      re.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(value)) !== null) {
        const id = match[1];
        if (id && (inExprContext || knownNodeIds.has(id))) out.add(id);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectReferencedStepIds(item, knownNodeIds, out, inExprContext, depth + 1);
    return;
  }
  if (object(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (depth === 0 && (k === 'id' || k === 'type')) continue;
      collectReferencedStepIds(v, knownNodeIds, out, inExprContext || STEP_REF_EXPR_KEYS.has(k), depth + 1);
    }
  }
};
const shadowDefIndexCache = new WeakMap<ObjectValue, ShadowDefinitionIndex>();
const getShadowDefinitionIndex = (definition: unknown): ShadowDefinitionIndex | null => {
  if (!object(definition)) return null;
  const cached = shadowDefIndexCache.get(definition);
  if (cached) return cached;
  const nodes = collectFlowDefinitionNodes(definition);
  const scopedEntries = collectScopedFlowNodes(definition);
  const knownNodeIds = new Set<string>(nodes.keys());
  for (const entry of scopedEntries) {
    if (entry.ancestors.length > 0 && entry.ancestors.every(a => a.type === 'for_each') && typeof entry.node.id === 'string') {
      knownNodeIds.add(entry.node.id);
    }
  }
  const triggerId = shadowTriggerIdOf(definition);
  const incoming = new Map<string, ObjectValue[]>();
  const outgoing = new Map<string, ObjectValue[]>();
  const edgeCanonical = new Map<ObjectValue, string>();
  for (const edge of shadowEdgesOf(definition)) {
    if (typeof edge.to === 'string') {
      const list = incoming.get(edge.to) ?? [];
      list.push(edge);
      incoming.set(edge.to, list);
    }
    if (typeof edge.from === 'string') {
      const list = outgoing.get(edge.from) ?? [];
      list.push(edge);
      outgoing.set(edge.from, list);
    }
    try {
      edgeCanonical.set(edge, canonicalizeJson(edge));
    } catch {
      return null;
    }
  }
  const strippedCanonicalById = new Map<string, string>();
  const referencedStepIdsById = new Map<string, readonly string[]>();
  const connectBoundIds = new Set<string>();
  const isConnectBoundNode = (node: ObjectValue | undefined): boolean => {
    if (!node) return false;
    if (typeof node.type === 'string' && SHADOW_CONNECT_BOUND_TYPES.has(node.type)) return true;
    if (node.type === 'for_each') {
      const inlineBody = Array.isArray(node.body)
        ? node.body
        : object(node.body) && Array.isArray(node.body.nodes)
          ? node.body.nodes
          : null;
      if (
        inlineBody &&
        collectScopedFlowNodes({ nodes: inlineBody }).some(
          entry => typeof entry.node.type === 'string' && SHADOW_CONNECT_BOUND_TYPES.has(entry.node.type),
        )
      ) {
        return true;
      }
    }
    if (node.type === 'subflow' && object(node.definition)) {
      if (
        collectScopedFlowNodes(node.definition).some(
          entry => typeof entry.node.type === 'string' && SHADOW_CONNECT_BOUND_TYPES.has(entry.node.type),
        )
      ) {
        return true;
      }
    }
    return false;
  };
  try {
    if (triggerId !== null) {
      const strippedTrigger = stripShadowCosmetic({ ...(object(definition.trigger) ? definition.trigger : {}), id: triggerId });
      strippedCanonicalById.set(triggerId, canonicalizeJson(strippedTrigger));
    }
    for (const [id, node] of nodes.entries()) {
      const strippedNode = stripShadowCosmetic(node);
      strippedCanonicalById.set(id, canonicalizeJson(strippedNode));
      const refs = new Set<string>();
      collectReferencedStepIds(strippedNode, knownNodeIds, refs);
      refs.delete(id);
      if (refs.size > 0) referencedStepIdsById.set(id, [...refs].sort());
      if (isConnectBoundNode(node)) connectBoundIds.add(id);
    }
    for (const entry of scopedEntries) {
      if (entry.ancestors.length === 0 || !entry.ancestors.every(a => a.type === 'for_each')) continue;
      if (typeof entry.node.id !== 'string' || strippedCanonicalById.has(entry.node.id)) continue;
      const id = entry.node.id;
      const strippedNode = stripShadowCosmetic(entry.node);
      strippedCanonicalById.set(id, canonicalizeJson(strippedNode));
      const refs = new Set<string>();
      collectReferencedStepIds(strippedNode, knownNodeIds, refs);
      const parentLoop = entry.ancestors[entry.ancestors.length - 1];
      if (parentLoop && typeof parentLoop.id === 'string') refs.add(parentLoop.id);
      refs.delete(id);
      if (refs.size > 0) referencedStepIdsById.set(id, [...refs].sort());
      if (isConnectBoundNode(entry.node)) connectBoundIds.add(id);
    }
  } catch {
    return null;
  }
  const scopedDedupes: ScopedDedupeEntry[] = [];
  for (const entry of scopedEntries) {
    if (!isScopedDedupeNode(entry.node)) continue;
    const topOwner = entry.ancestors.length > 0 && typeof entry.ancestors[0]?.id === 'string'
      ? (entry.ancestors[0].id as string)
      : String(entry.node.id);
    try {
      scopedDedupes.push({
        scopedId: entry.scopedId,
        topLevelOwnerId: topOwner,
        staticScope: staticDedupeScopeOf(entry.node),
        strippedCanonical: canonicalizeJson(stripShadowCosmetic(entry.node)),
      });
    } catch {
      return null;
    }
  }
  scopedDedupes.sort((a, b) => (a.scopedId < b.scopedId ? -1 : a.scopedId > b.scopedId ? 1 : 0));
  const built: ShadowDefinitionIndex = {
    definition,
    nodes,
    triggerId,
    incoming,
    outgoing,
    edgeCanonical,
    strippedCanonicalById,
    referencedStepIdsById,
    connectBoundIds,
    scopedDedupes,
    baseSignatureCache: new Map(),
    fullSignatureCache: new Map(),
  };
  shadowDefIndexCache.set(definition, built);
  return built;
};
const baseUpstreamSignature = (index: ShadowDefinitionIndex, nodeId: string): string | null => {
  if (index.baseSignatureCache.has(nodeId)) return index.baseSignatureCache.get(nodeId) ?? null;
  const seen = new Set<string>();
  const expanded = new Set<string>();
  const usedEdges = new Set<string>();
  const recordEdge = (edge: ObjectValue): void => {
    const encoded = index.edgeCanonical.get(edge);
    if (encoded !== undefined) usedEdges.add(encoded);
  };
  const queue = [nodeId];
  try {
    while (queue.length > 0) {
      const current = queue.pop()!;
      if (expanded.has(current)) continue;
      expanded.add(current);
      for (const edge of index.incoming.get(current) ?? []) {
        recordEdge(edge);
        if (typeof edge.from === 'string' && !seen.has(edge.from)) {
          seen.add(edge.from);
          queue.push(edge.from);
        }
      }
      for (const refId of index.referencedStepIdsById.get(current) ?? []) {
        if (refId !== current && !seen.has(refId)) {
          seen.add(refId);
          queue.push(refId);
        }
      }
      if (index.nodes.get(current)?.type === 'for_each') {
        const loopQueue: string[] = [];
        for (const outEdge of index.outgoing.get(current) ?? []) {
          if (outEdge.port !== 'item' && outEdge.port !== 'body') continue;
          recordEdge(outEdge);
          if (typeof outEdge.to === 'string' && !seen.has(outEdge.to)) {
            seen.add(outEdge.to);
            loopQueue.push(outEdge.to);
          }
        }
        while (loopQueue.length > 0) {
          const bodyId = loopQueue.pop()!;
          queue.push(bodyId);
          for (const bodyEdge of index.outgoing.get(bodyId) ?? []) {
            recordEdge(bodyEdge);
            if (typeof bodyEdge.to === 'string' && bodyEdge.to !== current && !seen.has(bodyEdge.to)) {
              seen.add(bodyEdge.to);
              loopQueue.push(bodyEdge.to);
            }
          }
        }
      }
    }
    if (index.triggerId !== null) seen.add(index.triggerId);
    const usesConnectProfile =
      index.connectBoundIds.has(nodeId) || [...seen].some(id => index.connectBoundIds.has(id));
    const ancestors = [...seen].sort().map(id => index.strippedCanonicalById.get(id) ?? canonicalizeJson({ id, missing: true }));
    const sig = canonicalizeJson({
      ancestors,
      edges: [...usedEdges].sort(),
      vars: index.definition.vars ?? null,
      ...(usesConnectProfile ? { connectProfileSlug: connectProfileSlugOf(index.definition) } : {}),
    });
    index.baseSignatureCache.set(nodeId, sig);
    return sig;
  } catch {
    index.baseSignatureCache.set(nodeId, null);
    return null;
  }
};
const upstreamSignature = (definition: unknown, nodeId: string): string | null => {
  const index = getShadowDefinitionIndex(definition);
  if (!index) return null;
  if (index.fullSignatureCache.has(nodeId)) return index.fullSignatureCache.get(nodeId) ?? null;
  const base = baseUpstreamSignature(index, nodeId);
  if (base === null) {
    index.fullSignatureCache.set(nodeId, null);
    return null;
  }
  const targetNode = index.nodes.get(nodeId);
  if (!targetNode || !isScopedDedupeNode(targetNode)) {
    index.fullSignatureCache.set(nodeId, base);
    return base;
  }
  const targetScope = staticDedupeScopeOf(targetNode);
  const interacting = index.scopedDedupes
    .filter(entry => targetScope === null || entry.staticScope === null || entry.staticScope === targetScope)
    .map(entry => ({
      scopedId: entry.scopedId,
      node: entry.strippedCanonical,
      upstream: baseUpstreamSignature(index, entry.topLevelOwnerId),
    }));
  try {
    const full = canonicalizeJson({ base, interactingDedupes: interacting });
    index.fullSignatureCache.set(nodeId, full);
    return full;
  } catch {
    index.fullSignatureCache.set(nodeId, null);
    return null;
  }
};
const shadowReadInputsUnchanged = (historical: ObjectValue, candidate: ObjectValue, historicalDefinition: unknown, candidateDefinition: unknown): boolean => {
  if (typeof candidate.id !== 'string') return false;
  if (typeof candidate.type === 'string' && SHADOW_CONNECT_READ_TYPES.has(candidate.type) && connectProfileSlugOf(historicalDefinition) !== connectProfileSlugOf(candidateDefinition)) return false;
  const a = upstreamSignature(historicalDefinition, candidate.id);
  const b = upstreamSignature(candidateDefinition, candidate.id);
  return a !== null && b !== null && a === b && historical.id === candidate.id;
};
const topologicalRanks = (definition: unknown): Map<string, number> => {
  const ranks = new Map<string, number>();
  const triggerId = shadowTriggerIdOf(definition);
  if (triggerId === null) return ranks;
  const edges = shadowEdgesOf(definition).filter(edge => typeof edge.from === 'string' && typeof edge.to === 'string') as Array<{ from: string; to: string }>;
  const reachable = new Set<string>([triggerId]);
  const frontier = [triggerId];
  while (frontier.length > 0) {
    const current = frontier.pop()!;
    for (const edge of edges) {
      if (edge.from === current && !reachable.has(edge.to)) {
        reachable.add(edge.to);
        frontier.push(edge.to);
      }
    }
  }
  const indegree = new Map<string, number>([...reachable].map(id => [id, 0]));
  const scoped = edges.filter(edge => reachable.has(edge.from) && reachable.has(edge.to));
  for (const edge of scoped) indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  const ready = [...reachable].filter(id => (indegree.get(id) ?? 0) === 0).sort();
  while (ready.length > 0) {
    const current = ready.shift()!;
    ranks.set(current, ranks.size);
    for (const edge of scoped) {
      if (edge.from !== current) continue;
      const remaining = (indegree.get(edge.to) ?? 0) - 1;
      indegree.set(edge.to, remaining);
      if (remaining === 0) {
        ready.push(edge.to);
        ready.sort();
      }
    }
  }
  return ranks;
};
type ShadowSubflowWrite = { node: ObjectValue; scopedId: string };
type ShadowSubflowInspection = { writes: ShadowSubflowWrite[]; unknown: boolean };
type ShadowSubflowBudget = { visitedNodes: number; maxNodes: number; emittedWrites: number; maxWrites: number; exceeded: boolean };
const newShadowSubflowBudget = (): ShadowSubflowBudget => ({ visitedNodes: 0, maxNodes: 500, emittedWrites: 0, maxWrites: 100, exceeded: false });
const inspectShadowSubflow = (
  node: ObjectValue,
  resolved: Record<string, ObjectValue>,
  depth: number,
  trail: readonly string[],
  budget: ShadowSubflowBudget,
  resolveExternalSubflowPin: ShadowReplayDeps['resolveExternalSubflowPin'],
): ShadowSubflowInspection => {
  if (budget.exceeded) return { writes: [], unknown: true };
  if (depth > SHADOW_SUBFLOW_MAX_DEPTH) return { writes: [], unknown: true };
  let definition: unknown = object(node.definition) ? node.definition : null;
  let nextTrail = trail;
  if (!definition) {
    const ref = resolveExternalSubflowPin(node);
    if (!ref || trail.includes(ref.pin)) return { writes: [], unknown: true };
    definition = Object.hasOwn(resolved, ref.pin) ? resolved[ref.pin] : null;
    nextTrail = [...trail, ref.pin];
  }
  if (!object(definition)) return { writes: [], unknown: true };
  const writes: ShadowSubflowWrite[] = [];
  let unknown = false;
  for (const { scopedId, node: inner } of collectScopedFlowNodes(definition)) {
    if (++budget.visitedNodes > budget.maxNodes) {
      budget.exceeded = true;
      return { writes, unknown: true };
    }
    if (inner.type === 'subflow' && !object(inner.definition)) {
      const nested = inspectShadowSubflow(inner, resolved, depth + 1, nextTrail, budget, resolveExternalSubflowPin);
      writes.push(...nested.writes.map(write => ({ node: write.node, scopedId: `${scopedId}/${write.scopedId}` })));
      unknown = unknown || nested.unknown;
      if (budget.exceeded) return { writes, unknown: true };
      continue;
    }
    if (shadowSideEffectOf(inner) !== null) {
      if (++budget.emittedWrites > budget.maxWrites) {
        budget.exceeded = true;
        return { writes, unknown: true };
      }
      writes.push({ node: inner, scopedId });
    }
  }
  return { writes, unknown };
};
const workerOutputDigestMatches = (output: unknown, recorded: string): boolean => {
  try {
    return canonicalDigest('archway.flows.output.v1', output) === recorded.trim().toLowerCase().replace(/^sha256:/, '');
  } catch {
    return false;
  }
};
const parallelBranchEdgesOf = (node: ObjectValue, edges: readonly ObjectValue[]): ObjectValue[] => {
  const routesErrors = object(node.onError) && node.onError.strategy === 'route';
  const outgoing = edges.filter(edge => edge.from === node.id && typeof edge.to === 'string' && !(routesErrors && edge.port === 'error'));
  if (Array.isArray(node.branches)) {
    const names = new Set(
      node.branches
        .map(entry =>
          typeof entry === 'string'
            ? entry
            : object(entry) && typeof entry.name === 'string'
              ? entry.name
              : object(entry) && typeof entry.port === 'string'
                ? entry.port
                : null,
        )
        .filter((name): name is string => name !== null),
    );
    return outgoing.filter(edge => typeof edge.port === 'string' && names.has(edge.port));
  }
  const branchPrefixed = outgoing.filter(edge => typeof edge.port === 'string' && edge.port.startsWith('branch_') && edge.port.length > 'branch_'.length);
  return branchPrefixed.length > 0 ? branchPrefixed : outgoing.filter(edge => edge.port === 'out');
};
const findParallelMergeId = (parallelNode: ObjectValue, nodes: ReadonlyMap<string, ObjectValue>, edges: readonly ObjectValue[]): string | null => {
  const branchEdges = parallelBranchEdgesOf(parallelNode, edges);
  const targets = [...new Set(branchEdges.map(edge => edge.to as string))];
  if (targets.length < 2) return null;
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) {
    if (typeof edge.from !== 'string' || typeof edge.to !== 'string') continue;
    const src = nodes.get(edge.from);
    if (src?.type === 'for_each' && (edge.port === 'item' || edge.port === 'body')) continue;
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge.to);
    outgoing.set(edge.from, list);
  }
  const subNodes = new Set<string>(targets);
  const queue = [...targets];
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const next of outgoing.get(current) ?? []) {
      if (!subNodes.has(next)) {
        subNodes.add(next);
        queue.push(next);
      }
    }
  }
  const indegree = new Map<string, number>([...subNodes].map(id => [id, 0]));
  for (const from of subNodes) {
    for (const to of outgoing.get(from) ?? []) {
      if (subNodes.has(to)) indegree.set(to, (indegree.get(to) ?? 0) + 1);
    }
  }
  const ready = [...subNodes].filter(id => (indegree.get(id) ?? 0) === 0).sort();
  const ordered: string[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    ordered.push(current);
    for (const to of outgoing.get(current) ?? []) {
      if (!subNodes.has(to)) continue;
      const remaining = (indegree.get(to) ?? 0) - 1;
      indegree.set(to, remaining);
      if (remaining === 0) {
        ready.push(to);
        ready.sort();
      }
    }
  }
  const reachableFrom = new Map<string, Set<string>>();
  for (const target of targets) reachableFrom.set(target, new Set([target]));
  for (const candidateId of ordered) {
    const sources = reachableFrom.get(candidateId);
    if (!sources) continue;
    reachableFrom.delete(candidateId);
    if (sources.size === targets.length && nodes.get(candidateId)?.type === 'merge') return candidateId;
    for (const next of outgoing.get(candidateId) ?? []) {
      const nextSources = reachableFrom.get(next) ?? new Set<string>();
      for (const source of sources) nextSources.add(source);
      reachableFrom.set(next, nextSources);
    }
  }
  return null;
};
type ShadowScopeGraph = { nodes: Map<string, ObjectValue>; edges: ObjectValue[] };
const collectShadowScopeGraphs = (definition: unknown): Map<string, ShadowScopeGraph> => {
  const byParallelId = new Map<string, ShadowScopeGraph>();
  const visitScope = (rawNodes: unknown, rawEdges: unknown, depth: number): void => {
    if (depth > 16 || !Array.isArray(rawNodes)) return;
    const nodes = new Map<string, ObjectValue>();
    for (const item of rawNodes) {
      if (object(item) && typeof item.id === 'string' && !nodes.has(item.id)) nodes.set(item.id, item);
    }
    const edges = Array.isArray(rawEdges) ? rawEdges.filter(object) : [];
    const scope: ShadowScopeGraph = { nodes, edges };
    for (const node of nodes.values()) {
      if (node.type === 'parallel' && typeof node.id === 'string' && !byParallelId.has(node.id)) {
        byParallelId.set(node.id, scope);
      }
      if (node.type === 'for_each' && object(node.body) && Array.isArray(node.body.nodes)) {
        visitScope(node.body.nodes, node.body.edges, depth + 1);
      }
    }
  };
  if (object(definition)) visitScope(definition.nodes, definition.edges, 0);
  return byParallelId;
};
const safeShadowCode = (value: unknown): string =>
  typeof value === 'string' && /^[A-Za-z0-9_.: -]{1,120}$/.test(value) && scanRawSecrets(value).length === 0 && !hasMintedFlowsCredential(value) ? value : 'SIMULATION_ERROR';
const firstOccurrenceOrder = (ids: readonly string[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) if (!seen.has(id)) { seen.add(id); out.push(id); }
  return out;
};
export const runShadowReplayForOrg = async (
  deps: ShadowReplayDeps,
  identity: AuthIdentity,
  slug: string,
  request: ShadowReplayRequest,
) => {
  if (!canAuthor(identity)) return { kind: 'forbidden' as const };
  if (!SLUG_RE.test(slug)) return { kind: 'missing' as const, error: 'not_found' };
  if (request.definition && request.definition.slug !== slug) return { kind: 'invalid' as const, error: 'definition_slug_mismatch' };
  type ShadowRunRow = {
    id: string;
    workflow_id: string;
    run_id: string | null;
    flow_version_id: string;
    status: string;
    output_validation_failed: boolean | null;
    is_replay_run: boolean | null;
    is_error_handler: boolean | null;
    is_child_subflow: boolean | null;
    mcp_execution_mode: string | null;
    trigger_payload_json: unknown;
    trigger_payload_oversized: boolean | null;
    started_at: unknown;
    finished_at: unknown;
  };
  type ShadowStepRow = {
    run_record_id: string;
    node_id: string;
    attempt: number | null;
    status: string;
    output_sha256: string | null;
    output_json: unknown;
    output_truncated: boolean | null;
    budget_exhausted: boolean | null;
    output_externalized: boolean | null;
    rn: number | string;
    started_at: unknown;
    finished_at: unknown;
  };
  const loaded = await withOrgTx(deps.pool, identity.orgId, async client => {
    const flow = await client.query<{ id: string; slug: string }>('SELECT id,slug FROM fl_flows WHERE org_id=$1 AND slug=$2', [identity.orgId, slug]);
    const flowRow = flow.rows[0];
    if (!flowRow) return { kind: 'missing' as const, error: 'not_found' };
    let candidate: unknown = request.definition;
    let candidateVersionId: string | null = null;
    let candidatePublishedAt: unknown = null;
    let candidateStrictMarker = false;
    if (candidate === undefined) {
      const version = request.versionId
        ? await client.query<{ id: string; definition_json: unknown; published_at: unknown }>(
            'SELECT id,definition_json,published_at FROM fl_flow_versions WHERE org_id=$1 AND flow_id=$2 AND id=$3',
            [identity.orgId, flowRow.id, request.versionId],
          )
        : await client.query<{ id: string; definition_json: unknown; published_at: unknown }>(
            'SELECT id,definition_json,published_at FROM fl_flow_versions WHERE org_id=$1 AND flow_id=$2 ORDER BY version_num DESC LIMIT 1',
            [identity.orgId, flowRow.id],
          );
      const versionRow = version.rows[0];
      if (!versionRow) return { kind: 'missing' as const, error: request.versionId ? 'version_not_found' : 'no_version' };
      candidate = versionRow.definition_json;
      candidateVersionId = versionRow.id;
      candidatePublishedAt = versionRow.published_at ?? null;
      candidateStrictMarker = await deps.hasStrictHttpV1Marker(client, versionRow.id);
    }
    const runLimit = request.limit ?? (request.runIds ? SHADOW_REPLAY_MAX_RUNS : 5);
    const nowSec = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    const runParams: unknown[] = request.runIds
      ? [identity.orgId, flowRow.id, request.runIds, runLimit, SYNC_OUTPUT_VALIDATION_NAMESPACE, nowSec, CHILD_SUBFLOW_RUN_NAMESPACE]
      : [identity.orgId, flowRow.id, runLimit, SYNC_OUTPUT_VALIDATION_NAMESPACE, nowSec, CHILD_SUBFLOW_RUN_NAMESPACE];
    const runIdFilter = request.runIds
      ? 'AND r.id = ANY($3::text[])'
      : '';
    const terminalFilter = request.runIds ? '' : "WHERE status IN ('succeeded','failed','cancelled','timed_out','start_failed')";
    const runLimitParam = request.runIds ? '$4' : '$3';
    const namespaceParam = request.runIds ? '$5' : '$4';
    const nowParam = request.runIds ? '$6' : '$5';
    const childNsParam = request.runIds ? '$7' : '$6';
    const triggerWithinBudget = `(trigger_bytes <= ${SHADOW_REPLAY_TRIGGER_MAX_BYTES} AND SUM(CASE WHEN trigger_bytes <= ${SHADOW_REPLAY_TRIGGER_MAX_BYTES} THEN trigger_bytes ELSE 0 END) OVER (ORDER BY started_at DESC, id DESC) <= ${SHADOW_REPLAY_AGGREGATE_TRIGGER_BUDGET_BYTES})`;
    const runs = await client.query<ShadowRunRow>(
      `WITH masked AS (
         SELECT r.id,r.workflow_id,r.run_id,r.flow_version_id,r.started_at,r.finished_at,r.trigger_payload_json,
                CASE
                  WHEN r.status = 'succeeded' AND k.value_json IS NOT NULL THEN
                    CASE
                      WHEN k.value_json->>'rejected' = 'true' THEN 'failed'
                      WHEN COALESCE((k.value_json->>'lease_until')::double precision, 0) > ${nowParam}::double precision THEN 'running'
                      ELSE 'failed'
                    END
                  ELSE r.status
                END AS status,
                CASE
                  WHEN r.status = 'failed' AND r.error_summary IN ('output_rejected', 'output_validation_incomplete') THEN TRUE
                  WHEN r.status = 'succeeded' AND k.value_json IS NOT NULL THEN
                    CASE
                      WHEN k.value_json->>'rejected' = 'true' THEN TRUE
                      WHEN COALESCE((k.value_json->>'lease_until')::double precision, 0) > ${nowParam}::double precision THEN FALSE
                      ELSE TRUE
                    END
                  ELSE FALSE
                END AS output_validation_failed,
                EXISTS (
                  SELECT 1 FROM fl_audit_log a
                  WHERE a.org_id = r.org_id
                    AND a.action = 'run.replayed'
                    AND a.resource_type = 'run'
                    AND a.resource_id = r.id
                ) AS is_replay_run,
                COALESCE(r.is_error_handler, FALSE) AS is_error_handler,
                (
                  EXISTS (
                    SELECT 1 FROM fl_state_kv ck
                    WHERE ck.org_id = r.org_id
                      AND ck.namespace = ${childNsParam}
                      AND ck.key = r.id
                  )
                  OR (
                    right(r.workflow_id, 8) = ':subflow'
                    AND r.trigger_event_id IS NOT NULL
                    AND EXISTS (
                      SELECT 1 FROM fl_runs p
                      WHERE p.org_id = r.org_id
                        AND p.id = r.trigger_event_id
                        AND starts_with(r.workflow_id, p.workflow_id || ':')
                    )
                  )
                ) AS is_child_subflow
         FROM fl_runs r
         LEFT JOIN fl_state_kv k ON k.org_id = r.org_id AND k.namespace = ${namespaceParam} AND k.key = r.id
         WHERE r.org_id=$1 AND r.flow_id=$2 AND NOT COALESCE(r.is_embedded_child, FALSE) ${runIdFilter}
       ), picked AS (
         SELECT id,workflow_id,run_id,flow_version_id,status,output_validation_failed,is_replay_run,is_error_handler,is_child_subflow,started_at,finished_at,trigger_payload_json,
                COALESCE(octet_length(trigger_payload_json::text),0) AS trigger_bytes
         FROM masked
         ${terminalFilter}
         ORDER BY started_at DESC, id DESC LIMIT ${runLimitParam}
       )
       SELECT id,workflow_id,run_id,flow_version_id,status,output_validation_failed,is_replay_run,is_error_handler,is_child_subflow,started_at,finished_at,
              (
                SELECT a.metadata_json->>'mode'
                FROM fl_audit_log a
                WHERE a.org_id = $1
                  AND a.action = 'run.triggered_by_agent'
                  AND a.resource_type = 'run'
                  AND a.resource_id = picked.id
                ORDER BY a.created_at DESC, a.id DESC
                LIMIT 1
              ) AS mcp_execution_mode,
              CASE WHEN ${triggerWithinBudget} THEN trigger_payload_json END AS trigger_payload_json,
              NOT ${triggerWithinBudget} AS trigger_payload_oversized
       FROM picked ORDER BY started_at DESC, id DESC`,
      runParams,
    );
    const runRows = runs.rows.slice(0, SHADOW_REPLAY_MAX_RUNS);
    const runIdsLoaded = runRows.map(row => row.id);
    const versionIds = [...new Set(runRows.map(row => row.flow_version_id))];
    const versions = versionIds.length === 0
      ? { rows: [] as Array<{ id: string; definition_json: unknown }> }
      : await client.query<{ id: string; definition_json: unknown }>(
          'SELECT id,definition_json FROM fl_flow_versions WHERE org_id=$1 AND flow_id=$2 AND id = ANY($3::text[])',
          [identity.orgId, flowRow.id, versionIds],
        );
    const steps = runRows.length === 0
      ? { rows: [] as ShadowStepRow[] }
      : await client.query<ShadowStepRow>(
          `WITH windowed AS (
             SELECT id,run_record_id,
                    ROW_NUMBER() OVER (PARTITION BY run_record_id ORDER BY started_at ASC NULLS LAST, id ASC) AS rn
             FROM fl_run_steps WHERE org_id=$1 AND run_record_id = ANY($2::text[])
           ), bounded AS (
             SELECT s.id,s.run_record_id,s.node_id,s.attempt,s.status,s.output_sha256,s.started_at,s.finished_at,s.output_json,
                    (s.output_blob_ref IS NOT NULL) AS output_externalized,w.rn,
                    CASE WHEN s.output_json IS NULL THEN 0 ELSE octet_length(s.output_json::text) END AS out_bytes
             FROM windowed w JOIN fl_run_steps s ON s.id = w.id
             WHERE w.rn <= $3
           ), per_run AS (
             SELECT bounded.*,
                    (out_bytes <= $4 AND SUM(CASE WHEN out_bytes <= $4 THEN out_bytes ELSE 0 END) OVER (PARTITION BY run_record_id ORDER BY rn) <= $5) AS run_admitted
             FROM bounded
           ), sized AS (
             SELECT per_run.*,
                    SUM(CASE WHEN run_admitted THEN out_bytes ELSE 0 END) OVER (ORDER BY run_record_id, rn) AS all_cum
             FROM per_run
           )
           SELECT run_record_id,node_id,attempt,status,output_sha256,started_at,finished_at,rn,output_externalized,
                  CASE WHEN run_admitted AND all_cum <= $6 THEN output_json END AS output_json,
                  (output_json IS NOT NULL AND out_bytes > $4) AS output_truncated,
                  (output_json IS NOT NULL AND out_bytes <= $4 AND NOT (run_admitted AND all_cum <= $6)) AS budget_exhausted
           FROM sized ORDER BY run_record_id, rn`,
          [
            identity.orgId,
            runIdsLoaded,
            SHADOW_REPLAY_MAX_STEPS_PER_RUN + 1,
            SHADOW_REPLAY_OUTPUT_MAX_BYTES,
            SHADOW_REPLAY_RUN_OUTPUT_BUDGET_BYTES,
            SHADOW_REPLAY_AGGREGATE_OUTPUT_BUDGET_BYTES,
          ],
        );
    const historicalDefinitions = new Map<string, unknown>(versions.rows.map(row => [row.id, row.definition_json]));
    return {
      kind: 'ok' as const,
      flowSlug: flowRow.slug,
      candidate,
      candidateVersionId,
      candidatePublishedAt,
      candidateStrictMarker,
      runs: runRows,
      steps: steps.rows,
      historicalDefinitions,
    };
  });
  if (loaded.kind !== 'ok') return loaded;
  const candidate = loaded.candidate;
  let candidateDefinitionSha256: string;
  try {
    candidateDefinitionSha256 = `sha256:${sha256Hex(canonicalizeJson(candidate))}`;
  } catch {
    return { kind: 'invalid' as const, error: 'invalid_definition' };
  }
  const candidateNodes = collectFlowDefinitionNodes(candidate);
  const candidateLoopBodyIds = collectLoopBodyNodeIds(candidate);
  const candidateOutgoingEdgeNodeIds = collectOutgoingEdgeNodeIds(candidate);
  const executableNodeLookup = (definition: unknown): Map<string, ObjectValue> => {
    const lookup = collectFlowDefinitionNodes(definition);
    for (const { node, ancestors } of collectScopedFlowNodes(definition)) {
      if (ancestors.length > 0 && ancestors.every(ancestor => ancestor.type === 'for_each') && typeof node.id === 'string' && !lookup.has(node.id)) lookup.set(node.id, node);
    }
    return lookup;
  };
  const candidateExecutableNodes = executableNodeLookup(candidate);
  const candidateParallelScopes = collectShadowScopeGraphs(candidate);
  const simulationCandidate = stripPinData(candidate);
  let resolvedSubflows: Record<string, ObjectValue> = {};
  let subflowLoadBudgetExceeded = false;
  if (loaded.runs.length > 0 && object(candidate)) {
    try {
      const subflowLoaded = await loadBoundedShadowSubflows(deps, identity.orgId, candidate);
      resolvedSubflows = subflowLoaded.subflows;
      subflowLoadBudgetExceeded = subflowLoaded.budgetExceeded;
    } catch {
      resolvedSubflows = {};
    }
  }
  const candidateStrictHttpV1 = !object(candidate)
    ? true
    : loaded.candidateVersionId !== null
      ? deps.resolveStrictHttpV1(candidate, resolvedSubflows, loaded.candidatePublishedAt, loaded.candidateStrictMarker)
      : deps.strictHttpActivation || definitionRequiresV2Bridge(candidate, resolvedSubflows);
  const simulationValidator =
    !candidateStrictHttpV1 || loaded.candidateVersionId !== null
      ? new PureTsFlowValidator({
          strict: true,
          ...(loaded.candidateVersionId !== null ? { allowLegacyPatterns: true } : {}),
          ...(!candidateStrictHttpV1 ? { legacyHttpCompat: true } : {}),
        })
      : undefined;
  const stepsByRun = new Map<string, ShadowStepRow[]>();
  for (const step of loaded.steps) {
    const list = stepsByRun.get(step.run_record_id) ?? [];
    list.push(step);
    stepsByRun.set(step.run_record_id, list);
  }
  let zeroExternalWritesVerified = true;
  const results: Record<string, unknown>[] = [];
  for (const run of loaded.runs) {
    const runSteps = stepsByRun.get(run.id) ?? [];
    const overflowed = runSteps.some(step => Number(step.rn) > SHADOW_REPLAY_MAX_STEPS_PER_RUN);
    const budgetExhausted = runSteps.some(step => step.budget_exhausted === true);
    const incompleteHistory = overflowed || budgetExhausted;
    const inconclusiveReasons: string[] = [];
    if (overflowed) {
      inconclusiveReasons.push('HISTORY_STEP_LIMIT_EXCEEDED');
      inconclusiveReasons.push('HISTORY_TRUNCATED');
    }
    if (budgetExhausted) inconclusiveReasons.push('HISTORY_BYTE_BUDGET_EXCEEDED');
    const historicalDefinition = loaded.historicalDefinitions.get(run.flow_version_id);
    if (historicalDefinition === undefined) inconclusiveReasons.push('HISTORICAL_DEFINITION_UNAVAILABLE');
    const historicalDefinitionNodes = collectFlowDefinitionNodes(historicalDefinition);
    const historicalLoopBodyIds = collectLoopBodyNodeIds(historicalDefinition);
    const historicalRanks = topologicalRanks(historicalDefinition);
    const rankOf = (nodeId: string): number => historicalRanks.get(nodeId) ?? Number.MAX_SAFE_INTEGER;
    const replayedHistorical = run.is_replay_run === true;
    if (replayedHistorical) inconclusiveReasons.push('HISTORICAL_REPLAY_RUN');
    const historicalSteps = runSteps
      .filter(step => Number(step.rn) <= SHADOW_REPLAY_MAX_STEPS_PER_RUN)
      .map(step => ({ ...step, startedIso: toIsoTimestamp(step.started_at), finishedIso: toIsoTimestamp(step.finished_at), attemptNum: Number(step.attempt ?? 1) }))
      .sort((a, b) =>
        compareTimestamps(a.startedIso, b.startedIso) ||
        rankOf(a.node_id) - rankOf(b.node_id) ||
        compareTimestamps(a.finishedIso, b.finishedIso) ||
        a.attemptNum - b.attemptNum ||
        (a.node_id < b.node_id ? -1 : a.node_id > b.node_id ? 1 : 0),
      );
    const pinData: ObjectValue = {};
    const seededReadOnlyNodes: string[] = [];
    const externalizedReadNodes = new Set<string>();
    const sanitizedReadNodes = new Set<string>();
    const latestStepByNode = new Map<string, (typeof historicalSteps)[number]>();
    for (const step of historicalSteps) {
      const prev = latestStepByNode.get(step.node_id);
      if (
        !prev ||
        step.attemptNum > prev.attemptNum ||
        (step.attemptNum === prev.attemptNum && compareTimestamps(prev.startedIso, step.startedIso) <= 0)
      ) {
        latestStepByNode.set(step.node_id, step);
      }
    }
    const evaluatedPinNodes = new Set<string>();
    if (!overflowed) {
      for (const step of historicalSteps) {
        if (evaluatedPinNodes.has(step.node_id)) continue;
        evaluatedPinNodes.add(step.node_id);
        const authoritative = latestStepByNode.get(step.node_id);
        if (!authoritative) continue;
        const node = candidateNodes.get(authoritative.node_id);
        const historicalNode = historicalDefinitionNodes.get(authoritative.node_id);
        if (!node || !historicalNode || !isPinnableShadowNode(node) || !isPinnableShadowNode(historicalNode)) continue;
        if (candidateLoopBodyIds.has(authoritative.node_id) || historicalLoopBodyIds.has(authoritative.node_id)) continue;
        if (authoritative.output_externalized === true || containsBlobRef(authoritative.output_json)) {
          externalizedReadNodes.add(authoritative.node_id);
          continue;
        }
        if (authoritative.status !== 'succeeded' || authoritative.output_truncated === true || authoritative.output_json === null || authoritative.output_json === undefined) continue;
        if (!readTargetsEquivalent(historicalNode, node)) continue;
        if (!shadowReadInputsUnchanged(historicalNode, node, historicalDefinition, candidate)) continue;
        if (typeof authoritative.output_sha256 !== 'string' || authoritative.output_sha256.trim().length === 0) continue;
        if (!workerOutputDigestMatches(authoritative.output_json, authoritative.output_sha256)) {
          sanitizedReadNodes.add(authoritative.node_id);
          continue;
        }
        if (scanRawSecrets(authoritative.output_json).length > 0 || hasMintedFlowsCredential(authoritative.output_json)) continue;
        pinData[authoritative.node_id] = authoritative.output_json;
        if (isReadOnlyShadowNode(node) && !seededReadOnlyNodes.includes(authoritative.node_id)) seededReadOnlyNodes.push(authoritative.node_id);
      }
    }
    const triggerOversized = run.trigger_payload_oversized === true;
    const nonObjectTrigger = !triggerOversized && run.trigger_payload_json !== undefined && !object(run.trigger_payload_json);
    const rawTrigger = object(run.trigger_payload_json) ? { ...run.trigger_payload_json } : {};
    if (replayedHistorical) delete rawTrigger._replayAudit;
    const triggerHasBlobRef = !triggerOversized && !nonObjectTrigger && containsBlobRef(rawTrigger);
    let simTrigger: ObjectValue = rawTrigger;
    const historicalNodes = firstOccurrenceOrder(historicalSteps.filter(step => !historicalLoopBodyIds.has(step.node_id)).map(step => step.node_id));
    let simulated: Awaited<ReturnType<typeof simulateFlowDryRun>>;
    const nonTerminalHistorical = !TERMINAL_RUN_STATUSES.has(run.status);
    const historicalTrigger = object(historicalDefinition) && object(historicalDefinition.trigger) ? historicalDefinition.trigger : null;
    const scheduledInvocationHistorical =
      typeof run.workflow_id === 'string' && run.workflow_id.startsWith('sched:');
    const historicalTriggerType = ((): string | null => {
      if (scheduledInvocationHistorical) return 'schedule';
      if (historicalTrigger && typeof historicalTrigger.type === 'string') {
        return historicalTrigger.type;
      }
      if (typeof rawTrigger.trigger === 'string') return rawTrigger.trigger;
      if (typeof rawTrigger.event_name === 'string') return 'connections_event';
      if (typeof rawTrigger.provider === 'string' && typeof rawTrigger.eventType === 'string') return 'webhook';
      if (rawTrigger.type === 'schedule') return 'schedule';
      return null;
    })();
    const childTriggerSanitized =
      run.is_child_subflow === true ||
      (historicalTrigger !== null && historicalTrigger.type === 'subflow');
    const candidateTrigger = object(candidate) && object(candidate.trigger) ? candidate.trigger : null;
    const candidateTriggerType = candidateTrigger && typeof candidateTrigger.type === 'string' ? candidateTrigger.type : null;
    let candidateMcpOutputSchema: JsonSchema | undefined;
    let triggerFilteredOut = false;
    let webhookEventTypeUnavailable = false;
    let webhookBatchItemsUnavailable = false;
    let hubspotBatchIncomplete = false;
    let webhookEnvelopeChanged = false;
    let pollSourceChangedOrUnavailable = false;
    let pollFilterInputUnavailable = false;
    let authModeChangedUnverifiable = false;
    const hubspotEntryEventType = (entry: unknown): string | null => {
      if (!object(entry)) return null;
      if (typeof entry.subscriptionType === 'string' && entry.subscriptionType.trim().length > 0) return entry.subscriptionType.trim();
      if (typeof entry.eventType === 'string' && entry.eventType.trim().length > 0) return entry.eventType.trim();
      return null;
    };
    const errorHandlerHistorical = run.is_error_handler === true;
    if (
      scheduledInvocationHistorical &&
      !errorHandlerHistorical &&
      !replayedHistorical &&
      !nonTerminalHistorical &&
      !triggerOversized &&
      !nonObjectTrigger &&
      !childTriggerSanitized &&
      !triggerHasBlobRef &&
      candidateTriggerType === 'poll'
    ) {
      triggerFilteredOut = true;
    } else if (
      triggerHasBlobRef &&
      !errorHandlerHistorical &&
      !replayedHistorical &&
      !nonTerminalHistorical &&
      !childTriggerSanitized &&
      candidateTrigger &&
      candidateTriggerType !== null
    ) {
      if (candidateTriggerType === 'webhook' && candidateTrigger.provider === 'hubspot') {
        webhookBatchItemsUnavailable = true;
      } else if (candidateTriggerType === 'poll') {
        pollSourceChangedOrUnavailable = true;
      }
    } else if (
      !scheduledInvocationHistorical &&
      !errorHandlerHistorical &&
      !replayedHistorical &&
      !nonTerminalHistorical &&
      !triggerOversized &&
      !nonObjectTrigger &&
      !childTriggerSanitized &&
      !triggerHasBlobRef &&
      candidateTrigger &&
      candidateTriggerType !== null
    ) {
      if (historicalTriggerType !== null && candidateTriggerType !== historicalTriggerType) {
        triggerFilteredOut = true;
      } else if (
        candidateTriggerType === 'connections_event' &&
        typeof candidateTrigger.eventName === 'string' &&
        rawTrigger.event_name !== candidateTrigger.eventName
      ) {
        triggerFilteredOut = true;
      } else if (candidateTriggerType === 'form') {
        const histAuthMode =
          historicalTrigger && typeof historicalTrigger.authMode === 'string'
            ? historicalTrigger.authMode
            : 'public_signed';
        const candAuthMode =
          typeof candidateTrigger.authMode === 'string' ? candidateTrigger.authMode : 'public_signed';
        if (histAuthMode !== 'authenticated' && candAuthMode === 'authenticated') {
          authModeChangedUnverifiable = true;
        } else {
          if (histAuthMode === 'authenticated' && candAuthMode !== 'authenticated') {
            const { actor: _removedActor, ...withoutActor } = simTrigger;
            simTrigger = withoutActor;
          }
          if (!object(rawTrigger.fields)) {
            triggerFilteredOut = true;
          } else {
            const checked = deps.validateFormSubmission(candidateTrigger, rawTrigger.fields);
            if (!checked.ok) triggerFilteredOut = true;
          }
        }
      } else if (candidateTriggerType === 'chat') {
        const histAuthMode =
          historicalTrigger && typeof historicalTrigger.authMode === 'string'
            ? historicalTrigger.authMode
            : 'public_signed';
        const candAuthMode =
          typeof candidateTrigger.authMode === 'string' ? candidateTrigger.authMode : 'public_signed';
        if (histAuthMode !== 'authenticated' && candAuthMode === 'authenticated') {
          authModeChangedUnverifiable = true;
        } else {
          if (histAuthMode === 'authenticated' && candAuthMode !== 'authenticated') {
            const { actor: _removedActor, ...withoutActor } = simTrigger;
            simTrigger = withoutActor;
          }
          const maxBytes =
            typeof candidateTrigger.maxMessageBytes === 'number' && Number.isSafeInteger(candidateTrigger.maxMessageBytes)
              ? candidateTrigger.maxMessageBytes
              : DEFAULT_CHAT_MAX_MESSAGE_BYTES;
          if (
            typeof rawTrigger.message !== 'string' ||
            !rawTrigger.message.trim() ||
            Buffer.byteLength(rawTrigger.message, 'utf8') > maxBytes
          ) {
            triggerFilteredOut = true;
          }
        }
      } else if (candidateTriggerType === 'mcp_tool') {
        try {
          const mcpDescriptor = flowToMcpToolDescriptor({
            flow: candidate as FlowDefinition,
            published: true,
            enabled: true,
          });
          candidateMcpOutputSchema = mcpDescriptor.outputSchema;
          const mcpArgs = object(rawTrigger.arguments) ? rawTrigger.arguments : {};
          if (
            (typeof rawTrigger.toolName === 'string' && rawTrigger.toolName !== mcpDescriptor.name) ||
            !matchesJsonSchema(mcpArgs, mcpDescriptor.inputSchema)
          ) {
            triggerFilteredOut = true;
          }
        } catch {
          triggerFilteredOut = true;
        }
      } else if (candidateTriggerType === 'poll') {
        const histSig = historicalTrigger !== null ? pollSourceSignature(historicalTrigger, historicalDefinition) : null;
        const candSig = pollSourceSignature(candidateTrigger, candidate);
        if (
          Object.keys(rawTrigger).length === 0 ||
          containsBlobRef(rawTrigger) ||
          histSig === null ||
          candSig === null ||
          histSig !== candSig
        ) {
          pollSourceChangedOrUnavailable = true;
        }
      } else if (candidateTriggerType === 'webhook') {
        const historicalExplicitProvider =
          historicalTrigger !== null
            ? historicalTrigger.provider !== undefined
            : typeof rawTrigger.provider === 'string' && typeof rawTrigger.eventType === 'string' && object(rawTrigger.payload);
        const candidateExplicitProvider = candidateTrigger.provider !== undefined;
        if (historicalExplicitProvider !== candidateExplicitProvider) {
          webhookEnvelopeChanged = true;
        } else if (
          typeof candidateTrigger.provider === 'string' &&
          typeof rawTrigger.provider === 'string' &&
          rawTrigger.provider !== candidateTrigger.provider
        ) {
          triggerFilteredOut = true;
        } else {
          const candidateEventTypes = Array.isArray(candidateTrigger.eventTypes)
            ? candidateTrigger.eventTypes.filter((item): item is string => typeof item === 'string')
            : [];
          const historicalEventTypes =
            historicalTrigger && Array.isArray(historicalTrigger.eventTypes)
              ? historicalTrigger.eventTypes.filter((item): item is string => typeof item === 'string')
              : [];
          const isHubspotWebhook = candidateTrigger.provider === 'hubspot';
          if (isHubspotWebhook) {
            const historicalFilterNarrower =
              historicalEventTypes.length > 0 &&
              (candidateEventTypes.length === 0 || candidateEventTypes.some(eventType => !historicalEventTypes.includes(eventType)));
            if (historicalFilterNarrower) hubspotBatchIncomplete = true;
            const envelopePayload = object(rawTrigger.payload) ? rawTrigger.payload : null;
            const envelopeItems = envelopePayload ? envelopePayload.items : undefined;
            const directItems = !envelopePayload ? rawTrigger.items : undefined;
            const batchItems = Array.isArray(envelopeItems) ? envelopeItems : Array.isArray(directItems) ? directItems : null;
            const payloadBlobRef =
              (envelopePayload !== null && containsBlobRef(envelopePayload)) ||
              (envelopePayload === null && directItems !== undefined && containsBlobRef(directItems));
            if (candidateEventTypes.length > 0) {
              if (payloadBlobRef) {
                webhookBatchItemsUnavailable = true;
              } else if (batchItems !== null) {
                const matchedItems = batchItems.filter(entry => {
                  const entryType = hubspotEntryEventType(entry);
                  return entryType !== null && candidateEventTypes.includes(entryType);
                });
                if (matchedItems.length > 0) {
                  const firstMatchedType = hubspotEntryEventType(matchedItems[0]);
                  simTrigger = envelopePayload
                    ? {
                        ...rawTrigger,
                        ...(firstMatchedType ? { eventType: firstMatchedType } : {}),
                        payload: { ...envelopePayload, items: matchedItems },
                      }
                    : {
                        ...rawTrigger,
                        ...(firstMatchedType ? { eventType: firstMatchedType } : {}),
                        items: matchedItems,
                      };
                } else if (historicalFilterNarrower) {
                  webhookBatchItemsUnavailable = true;
                } else {
                  triggerFilteredOut = true;
                }
              } else {
                const singleEventType = envelopePayload
                  ? hubspotEntryEventType(envelopePayload)
                  : hubspotEntryEventType(rawTrigger);
                if (singleEventType === null) {
                  webhookBatchItemsUnavailable = true;
                } else if (!candidateEventTypes.includes(singleEventType)) {
                  if (historicalFilterNarrower) webhookBatchItemsUnavailable = true;
                  else triggerFilteredOut = true;
                }
              }
            } else if (payloadBlobRef) {
              webhookBatchItemsUnavailable = true;
            }
          } else if (candidateEventTypes.length > 0) {
            let webhookEventType: string | null;
            if (candidateTrigger.provider === undefined) {
              const rawImplicitEvent = rawTrigger.type ?? rawTrigger.event_name;
              const cleanedImplicit =
                typeof rawImplicitEvent === 'string' &&
                rawImplicitEvent.trim().length > 0 &&
                rawImplicitEvent.trim().length <= 128
                  ? rawImplicitEvent.trim()
                  : null;
              webhookEventType = cleanedImplicit ?? 'webhook';
            } else {
              webhookEventType =
                typeof rawTrigger.eventType === 'string' && rawTrigger.eventType.trim().length > 0
                  ? rawTrigger.eventType.trim()
                  : null;
            }
            if (webhookEventType === null) {
              webhookEventTypeUnavailable = true;
            } else if (!candidateEventTypes.includes(webhookEventType)) {
              triggerFilteredOut = true;
            }
          }
        }
      }
      if (
        !triggerFilteredOut &&
        !authModeChangedUnverifiable &&
        !webhookEventTypeUnavailable &&
        !webhookBatchItemsUnavailable &&
        !webhookEnvelopeChanged &&
        !pollSourceChangedOrUnavailable &&
        SHADOW_FILTERED_TRIGGER_TYPES.has(candidateTriggerType) &&
        candidateTrigger.filter !== undefined
      ) {
        if (candidateTriggerType === 'poll' && pollFilterMayBeSanitized(candidateTrigger.filter, simTrigger)) {
          pollFilterInputUnavailable = true;
        } else {
          try {
            triggerFilteredOut = !evaluateFilter(candidateTrigger.filter, simTrigger);
          } catch {
            triggerFilteredOut = true;
          }
        }
      }
    }
    const simulationSkipped =
      replayedHistorical ||
      nonTerminalHistorical ||
      triggerOversized ||
      nonObjectTrigger ||
      triggerHasBlobRef ||
      childTriggerSanitized ||
      authModeChangedUnverifiable ||
      webhookEventTypeUnavailable ||
      webhookBatchItemsUnavailable ||
      webhookEnvelopeChanged ||
      pollFilterInputUnavailable;
    if (nonTerminalHistorical) inconclusiveReasons.push('NON_TERMINAL_HISTORICAL_RUN');
    if (triggerOversized) inconclusiveReasons.push('TRIGGER_PAYLOAD_TOO_LARGE');
    if (nonObjectTrigger) inconclusiveReasons.push('NON_OBJECT_TRIGGER_NOT_SIMULATED');
    if (triggerHasBlobRef) inconclusiveReasons.push('BLOB_REF_NOT_HYDRATED');
    if (childTriggerSanitized) inconclusiveReasons.push('CHILD_TRIGGER_INPUT_SANITIZED');
    if (authModeChangedUnverifiable) inconclusiveReasons.push('AUTH_MODE_CHANGED_UNVERIFIABLE');
    if (webhookEventTypeUnavailable) inconclusiveReasons.push('WEBHOOK_EVENT_TYPE_UNAVAILABLE');
    if (webhookBatchItemsUnavailable || hubspotBatchIncomplete) inconclusiveReasons.push('WEBHOOK_BATCH_ITEMS_UNAVAILABLE');
    if (webhookEnvelopeChanged) inconclusiveReasons.push('WEBHOOK_ENVELOPE_CHANGED');
    if (pollSourceChangedOrUnavailable) inconclusiveReasons.push('POLL_SOURCE_CHANGED_OR_UNAVAILABLE');
    if (pollFilterInputUnavailable) inconclusiveReasons.push('POLL_FILTER_INPUT_UNAVAILABLE');
    if (run.output_validation_failed === true) inconclusiveReasons.push('SYNC_OUTPUT_VALIDATION_NOT_SIMULATED');
    if (simulationSkipped || triggerFilteredOut) {
      simulated = { ok: true, dryRun: true, executedExternalWrites: 0, executedReadOnlyHooks: 0, finalStatus: 'succeeded', steps: [] };
    } else {
      try {
        simulated = await simulateFlowDryRun(simulationCandidate, {
          triggerPayload: simTrigger,
          pinData,
          strictKernelExpr: true,
          maxSteps: 2_000,
          maxStepOutputBytes: WORKER_OUTPUT_EXTERNALIZE_MAX_BYTES,
          maxTotalOutputBytes: SHADOW_SIM_TOTAL_OUTPUT_MAX_BYTES,
          ...(simulationValidator ? { validator: simulationValidator } : {}),
        });
      } catch {
        simulated = { ok: false, dryRun: true, executedExternalWrites: 0, executedReadOnlyHooks: 0, finalStatus: 'failed', steps: [], error: 'SIMULATION_ERROR' };
      }
    }
    let outputBudgetExceeded = false;
    if (!simulationSkipped && !triggerFilteredOut) {
      const externalizedSimNodes = new Set<string>();
      if (
        typeof simulated.error === 'string' &&
        (simulated.error.startsWith('SIMULATION_STEP_OUTPUT_TOO_LARGE:') ||
          simulated.error.startsWith('SIMULATION_TOTAL_OUTPUT_TOO_LARGE:'))
      ) {
        outputBudgetExceeded = true;
        const offendingNode = simulated.error.slice(simulated.error.indexOf(':') + 1);
        if (offendingNode.length > 0) {
          externalizedSimNodes.add(offendingNode);
          inconclusiveReasons.push(`OUTPUT_EXTERNALIZATION_NOT_SIMULATED:${offendingNode}`);
        }
      }
      for (const step of simulated.steps) {
        if (step.output === undefined || step.output === null || externalizedSimNodes.has(step.nodeId)) continue;
        let serialized: string | undefined;
        try {
          serialized = JSON.stringify(step.output);
        } catch {
          serialized = undefined;
        }
        if (typeof serialized === 'string' && Buffer.byteLength(serialized, 'utf8') > WORKER_OUTPUT_EXTERNALIZE_MAX_BYTES) {
          externalizedSimNodes.add(step.nodeId);
          inconclusiveReasons.push(`OUTPUT_EXTERNALIZATION_NOT_SIMULATED:${step.nodeId}`);
        }
      }
    }
    if (simulated.executedExternalWrites !== 0 || simulated.executedReadOnlyHooks !== 0) zeroExternalWritesVerified = false;
    const unverifiedReads = firstOccurrenceOrder(
      simulated.steps
        .filter(step => {
          const node = candidateExecutableNodes.get(step.nodeId);
          return node !== undefined && isReadOnlyShadowNode(node) && !step.usedPinData;
        })
        .map(step => step.nodeId),
    );
    for (const nodeId of unverifiedReads) {
      inconclusiveReasons.push(`UNVERIFIED_READ:${nodeId}`);
      if (externalizedReadNodes.has(nodeId)) inconclusiveReasons.push(`EXTERNALIZED_READ_OUTPUT:${nodeId}`);
      if (sanitizedReadNodes.has(nodeId)) inconclusiveReasons.push(`SANITIZED_READ_OUTPUT:${nodeId}`);
    }
    const unverifiedScopedDedupes = firstOccurrenceOrder(
      simulated.steps
        .filter(step => {
          const node = candidateExecutableNodes.get(step.nodeId);
          return node !== undefined && isScopedDedupeNode(node) && !step.usedPinData;
        })
        .map(step => step.nodeId),
    );
    for (const nodeId of unverifiedScopedDedupes) {
      inconclusiveReasons.push(`PERSISTENT_DEDUPE_NOT_SIMULATED:${nodeId}`);
      if (externalizedReadNodes.has(nodeId)) inconclusiveReasons.push(`EXTERNALIZED_READ_OUTPUT:${nodeId}`);
      if (sanitizedReadNodes.has(nodeId)) inconclusiveReasons.push(`SANITIZED_READ_OUTPUT:${nodeId}`);
    }
    const candidateRoute = firstOccurrenceOrder(simulated.steps.filter(step => !candidateLoopBodyIds.has(step.nodeId)).map(step => step.nodeId));
    const historicalSet = new Set(historicalNodes);
    const candidateSet = new Set(candidateRoute);
    let divergedAtNodeId: string | null = null;
    for (let i = 0; i < Math.max(historicalNodes.length, candidateRoute.length); i++) {
      if (historicalNodes[i] !== candidateRoute[i]) {
        divergedAtNodeId = candidateRoute[i] ?? historicalNodes[i] ?? null;
        break;
      }
    }
    type PredictedSideEffect = {
      nodeId: string;
      nodeType: string;
      tool?: string;
      subflowNodeId?: string;
      sideEffects: string;
      wouldExecuteWrite: true;
      executed: false;
      count: number;
      staticEstimate?: true;
      potential?: true;
    };
    const predictedByKey = new Map<string, PredictedSideEffect>();
    const addPredicted = (key: string, entry: Omit<PredictedSideEffect, 'count' | 'wouldExecuteWrite' | 'executed'>): void => {
      const existing = predictedByKey.get(key);
      if (existing) existing.count += 1;
      else predictedByKey.set(key, { ...entry, wouldExecuteWrite: true, executed: false, count: 1 });
    };
    const describeWrite = (node: ObjectValue, subflowNodeId?: string, scopedId?: string): Omit<PredictedSideEffect, 'count' | 'wouldExecuteWrite' | 'executed'> => {
      const tool =
        typeof node.tool === 'string'
          ? node.tool
          : typeof node.governedTool === 'string'
            ? node.governedTool
            : node.type === 'approval'
              ? 'ledger.propose_action'
              : undefined;
      return {
        nodeId: scopedId ?? String(node.id),
        nodeType: String(node.type),
        ...(tool ? { tool } : {}),
        ...(subflowNodeId ? { subflowNodeId } : {}),
        sideEffects: shadowSideEffectOf(node) ?? 'non_idempotent',
      };
    };
    const subflowReasons = new Set<string>();
    const parallelReasons = new Set<string>();
    const subflowBudget = newShadowSubflowBudget();
    const visitedParallelIds: string[] = [];
    const simulatedSubflowIds = new Set<string>();
    for (const step of simulated.steps) {
      const node = candidateExecutableNodes.get(step.nodeId);
      if (!node) continue;
      if (node.type === 'parallel') {
        if (!visitedParallelIds.includes(step.nodeId)) visitedParallelIds.push(step.nodeId);
        continue;
      }
      if (node.type === 'subflow') {
        if (step.status === 'failed' && step.skippedWrite !== true) continue;
        simulatedSubflowIds.add(step.nodeId);
        subflowReasons.add(`SUBFLOW_NOT_SIMULATED:${step.nodeId}`);
        const inspected = inspectShadowSubflow(node, resolvedSubflows, 0, [], subflowBudget, deps.resolveExternalSubflowPin);
        for (const inner of inspected.writes) addPredicted(`${step.nodeId}\0${inner.scopedId}`, { ...describeWrite(inner.node, step.nodeId, inner.scopedId), staticEstimate: true, potential: true });
        if (inspected.unknown) {
          addPredicted(`${step.nodeId}\0unknown`, { nodeId: step.nodeId, nodeType: 'subflow', sideEffects: 'unknown', staticEstimate: true, potential: true });
          subflowReasons.add(`UNRESOLVED_SUBFLOW:${step.nodeId}`);
        }
        if (subflowBudget.exceeded || subflowLoadBudgetExceeded) subflowReasons.add(`SUBFLOW_EXPANSION_BUDGET_EXCEEDED:${step.nodeId}`);
        if (inspected.writes.length > 0) subflowReasons.add(`SUBFLOW_SIDE_EFFECTS_ESTIMATED:${step.nodeId}`);
        continue;
      }
      if (shadowSideEffectOf(node) !== null && (step.skippedWrite === true || step.status !== 'failed')) {
        addPredicted(step.nodeId, describeWrite(node));
      }
    }
    for (const parallelId of visitedParallelIds) {
      parallelReasons.add(`PARALLEL_BRANCHES_NOT_CONCURRENTLY_SIMULATED:${parallelId}`);
      const scope = candidateParallelScopes.get(parallelId);
      const parallelNode = scope?.nodes.get(parallelId) ?? candidateExecutableNodes.get(parallelId);
      if (!scope || !parallelNode) continue;
      const mergeId = findParallelMergeId(parallelNode, scope.nodes, scope.edges);
      const outgoingByNode = new Map<string, string[]>();
      for (const edge of scope.edges) {
        if (typeof edge.from !== 'string' || typeof edge.to !== 'string') continue;
        const list = outgoingByNode.get(edge.from) ?? [];
        list.push(edge.to);
        outgoingByNode.set(edge.from, list);
      }
      const inspectBranchNode = (branchNode: ObjectValue): void => {
        if (branchNode.type === 'subflow') {
          const subId = String(branchNode.id);
          if (simulatedSubflowIds.has(subId)) return;
          subflowReasons.add(`SUBFLOW_NOT_SIMULATED:${subId}`);
          const inspected = inspectShadowSubflow(branchNode, resolvedSubflows, 0, [], subflowBudget, deps.resolveExternalSubflowPin);
          for (const inner of inspected.writes) {
            const key = `${subId}\0${inner.scopedId}`;
            if (!predictedByKey.has(key)) addPredicted(key, { ...describeWrite(inner.node, subId, inner.scopedId), staticEstimate: true, potential: true });
          }
          if (inspected.unknown) {
            const key = `${subId}\0unknown`;
            if (!predictedByKey.has(key)) addPredicted(key, { nodeId: subId, nodeType: 'subflow', sideEffects: 'unknown', staticEstimate: true, potential: true });
            subflowReasons.add(`UNRESOLVED_SUBFLOW:${subId}`);
          }
          if (subflowBudget.exceeded || subflowLoadBudgetExceeded) subflowReasons.add(`SUBFLOW_EXPANSION_BUDGET_EXCEEDED:${subId}`);
          if (inspected.writes.length > 0) subflowReasons.add(`SUBFLOW_SIDE_EFFECTS_ESTIMATED:${subId}`);
          return;
        }
        if (shadowSideEffectOf(branchNode) !== null) {
          const key = String(branchNode.id);
          if (!predictedByKey.has(key)) {
            if (++subflowBudget.emittedWrites > subflowBudget.maxWrites) {
              subflowBudget.exceeded = true;
              return;
            }
            addPredicted(key, { ...describeWrite(branchNode), staticEstimate: true, potential: true });
          }
        }
      };
      const branchStarts = parallelBranchEdgesOf(parallelNode, scope.edges).map(edge => edge.to as string);
      const seenBranchNodes = new Set<string>([parallelId]);
      const queue = [...branchStarts];
      while (queue.length > 0 && !subflowBudget.exceeded) {
        const currentId = queue.shift()!;
        if (currentId === mergeId || seenBranchNodes.has(currentId)) continue;
        seenBranchNodes.add(currentId);
        const currentNode = scope.nodes.get(currentId);
        if (!currentNode) continue;
        if (++subflowBudget.visitedNodes > subflowBudget.maxNodes) {
          subflowBudget.exceeded = true;
          break;
        }
        inspectBranchNode(currentNode);
        if (subflowBudget.exceeded) break;
        if (currentNode.type === 'for_each') {
          const inlineBody = Array.isArray(currentNode.body)
            ? currentNode.body
            : object(currentNode.body) && Array.isArray(currentNode.body.nodes)
              ? currentNode.body.nodes
              : null;
          if (inlineBody) {
            for (const { node: innerNode } of collectScopedFlowNodes({ nodes: inlineBody })) {
              if (++subflowBudget.visitedNodes > subflowBudget.maxNodes) {
                subflowBudget.exceeded = true;
                break;
              }
              inspectBranchNode(innerNode);
              if (subflowBudget.exceeded) break;
            }
          }
        }
        for (const nextId of outgoingByNode.get(currentId) ?? []) {
          if (nextId !== mergeId && !seenBranchNodes.has(nextId)) queue.push(nextId);
        }
      }
      if (subflowBudget.exceeded) {
        parallelReasons.add(`PARALLEL_EXPANSION_BUDGET_EXCEEDED:${parallelId}`);
        const unknownKey = `${parallelId}\0unknown`;
        if (!predictedByKey.has(unknownKey)) {
          addPredicted(unknownKey, { nodeId: parallelId, nodeType: 'parallel', sideEffects: 'unknown', staticEstimate: true, potential: true });
        }
      }
    }
    for (const reason of subflowReasons) inconclusiveReasons.push(reason);
    for (const reason of parallelReasons) inconclusiveReasons.push(reason);
    const predictedSideEffects = [...predictedByKey.values()];
    const historicalFailedNodeIds = new Set(
      historicalSteps.filter(step => step.status === 'failed' || step.status === 'timed_out' || step.status === 'error').map(step => step.node_id),
    );
    const predictedNodeIds = new Set(predictedSideEffects.flatMap(entry => [entry.nodeId, ...(entry.subflowNodeId ? [entry.subflowNodeId] : [])]));
    const failedAtSkippedSideEffect = simulated.steps.some(step => {
      if (!historicalFailedNodeIds.has(step.nodeId)) return false;
      const node = candidateExecutableNodes.get(step.nodeId);
      return step.skippedWrite === true || predictedNodeIds.has(step.nodeId) || node?.type === 'approval' || node?.type === 'subflow';
    });
    if (failedAtSkippedSideEffect) inconclusiveReasons.push('HISTORICAL_FAILURE_AT_SKIPPED_SIDE_EFFECT');
    const historicalFailed = SHADOW_REPLAY_FAILED_STATUSES.has(run.status);
    const SYNTHETIC_RESULT_NODE_TYPES = new Set(['approval', 'agent', 'agent_loop', 'cli', 'code', 'hold_until', 'wait']);
    simulated.steps.forEach((step, index) => {
      if (step.usedPinData) return;
      const node = candidateExecutableNodes.get(step.nodeId);
      if (!node || node.type === 'subflow' || isReadOnlyShadowNode(node)) return;
      const synthetic = step.skippedWrite === true || SYNTHETIC_RESULT_NODE_TYPES.has(String(node.type));
      if (!synthetic) return;
      const hasDownstream = index < simulated.steps.length - 1;
      const hasConfiguredOutgoing = candidateOutgoingEdgeNodeIds.has(step.nodeId);
      const historicalIdx = historicalNodes.indexOf(step.nodeId);
      const hasHistoricalDownstream = historicalIdx >= 0 && historicalIdx < historicalNodes.length - 1;
      if (hasDownstream || historicalFailed || hasConfiguredOutgoing || hasHistoricalDownstream) {
        inconclusiveReasons.push(`SIMULATED_EXTERNAL_RESULT:${step.nodeId}`);
      }
    });
    const stepLimitExceeded =
      !simulationSkipped &&
      !triggerFilteredOut &&
      (simulated.error === SIMULATION_STEP_LIMIT_MESSAGE || simulated.steps.some(step => step.status === 'failed' && step.error === SIMULATION_STEP_LIMIT_MESSAGE));
    if (stepLimitExceeded) inconclusiveReasons.push('SIMULATION_STEP_LIMIT_EXCEEDED');
    const preExecutionFailure = run.status === 'start_failed' || (run.status === 'timed_out' && (String(run.run_id ?? '').startsWith('pending:') || historicalSteps.length === 0));
    if (preExecutionFailure) inconclusiveReasons.push('PRE_EXECUTION_FAILURE');
    if (run.status === 'timed_out') inconclusiveReasons.push('EXECUTION_TIMEOUT_NOT_SIMULATED');
    if (run.status === 'cancelled') inconclusiveReasons.push('CANCELLATION_NOT_SIMULATED');
    if (historicalFailed && historicalSteps.length === 0) inconclusiveReasons.push('MISSING_HISTORICAL_STEPS');
    const hasLatestFailedStep = [...latestStepByNode.values()].some(
      step => step.status === 'failed' || step.status === 'timed_out' || step.status === 'error',
    );
    if (
      run.status === 'failed' &&
      historicalSteps.length > 0 &&
      !hasLatestFailedStep &&
      run.output_validation_failed !== true
    ) {
      inconclusiveReasons.push('UNATTRIBUTED_HISTORICAL_FAILURE');
    }
    const blockedExternalWrites = predictedSideEffects.reduce((sum, entry) => sum + entry.count, 0);
    const failedSteps = simulated.steps.filter(step => step.status === 'failed');
    const candidateErrors = failedSteps.length > 0
      ? failedSteps.map(step => ({ nodeId: step.nodeId, code: safeShadowCode(step.error) }))
      : simulated.error ? [{ nodeId: null, code: safeShadowCode(simulated.error) }] : [];
    let candidateFailed = !simulationSkipped && !triggerFilteredOut && !stepLimitExceeded && !outputBudgetExceeded && simulated.finalStatus === 'failed';
    const routeSkipped = simulationSkipped || triggerFilteredOut;
    let inconclusive = inconclusiveReasons.length > 0;
    let mcpOutputRejected = false;
    if (!routeSkipped && !candidateFailed && !inconclusive && candidateMcpOutputSchema !== undefined) {
      const mcpMode = run.mcp_execution_mode === 'sync' || run.mcp_execution_mode === 'async' ? run.mcp_execution_mode : null;
      if (mcpMode === 'sync') {
        const lastStep = simulated.steps.length > 0 ? simulated.steps[simulated.steps.length - 1] : undefined;
        const lastNode = lastStep ? candidateExecutableNodes.get(lastStep.nodeId) : undefined;
        const lastStepSynthetic =
          lastStep !== undefined &&
          !lastStep.usedPinData &&
          (lastStep.skippedWrite === true ||
            (lastNode !== undefined &&
              (lastNode.type === 'subflow' ||
                SYNTHETIC_RESULT_NODE_TYPES.has(String(lastNode.type)) ||
                shadowSideEffectOf(lastNode) !== null)));
        if (lastStepSynthetic) {
          inconclusiveReasons.push('SYNTHETIC_OUTPUT_NOT_VALIDATED');
          inconclusive = true;
        } else {
          const rawFinalOutput = lastStep ? (lastStep.output ?? null) : null;
          const sanitizedFinalOutput = sanitizeWorkerOutput(rawFinalOutput);
          if (
            scanRawSecrets(sanitizedFinalOutput).length > 0 ||
            hasMintedFlowsCredential(sanitizedFinalOutput) ||
            !matchesJsonSchema(sanitizedFinalOutput, candidateMcpOutputSchema)
          ) {
            mcpOutputRejected = true;
            candidateFailed = true;
          }
        }
      } else if (mcpMode === null) {
        inconclusiveReasons.push('MCP_EXECUTION_MODE_UNKNOWN');
        inconclusive = true;
      }
    }
    if (!routeSkipped) {
      const skippedHttpWriteNodes = firstOccurrenceOrder(
        simulated.steps
          .filter(step => {
            const node = candidateExecutableNodes.get(step.nodeId);
            return step.skippedWrite === true && !step.usedPinData && node?.type === 'http_request' && !isReadOnlyShadowNode(node);
          })
          .map(step => step.nodeId),
      );
      for (const nodeId of skippedHttpWriteNodes) {
        inconclusiveReasons.push(`HTTP_REQUEST_PREFLIGHT_NOT_SIMULATED:${nodeId}`);
      }
      const skippedConnectWriteNodes = firstOccurrenceOrder(
        simulated.steps
          .filter(step => {
            const node = candidateExecutableNodes.get(step.nodeId);
            return (
              step.skippedWrite === true &&
              !step.usedPinData &&
              node !== undefined &&
              (node.type === 'connect_tool' || node.type === 'cli' || node.type === 'agent') &&
              !isReadOnlyShadowNode(node)
            );
          })
          .map(step => step.nodeId),
      );
      for (const nodeId of skippedConnectWriteNodes) {
        inconclusiveReasons.push(`CONNECT_WRITE_PREFLIGHT_NOT_SIMULATED:${nodeId}`);
      }
      if (skippedHttpWriteNodes.length > 0 || skippedConnectWriteNodes.length > 0) inconclusive = true;
    }
    const effectiveCandidateErrors = mcpOutputRejected
      ? [{ nodeId: null, code: 'output_rejected' }]
      : candidateErrors;
    const effectiveCandidateStatus = triggerFilteredOut
      ? 'filtered_out'
      : simulationSkipped
        ? 'skipped'
        : mcpOutputRejected
          ? 'failed'
          : simulated.finalStatus;
    results.push({
      runId: run.id,
      workflowId: run.workflow_id,
      historicalVersionId: run.flow_version_id,
      startedAt: toIsoTimestamp(run.started_at),
      seededReadOnlyNodes,
      incompleteHistory,
      inconclusive,
      inconclusiveReasons,
      triggerFilteredOut,
      branchRouteDiff: triggerFilteredOut
        ? {
            historicalNodes,
            candidateNodes: [],
            addedNodes: [],
            removedNodes: historicalNodes,
            divergedAtNodeId: historicalNodes[0] ?? null,
            routesMatch: historicalNodes.length === 0,
          }
        : {
            historicalNodes,
            candidateNodes: simulationSkipped ? [] : candidateRoute,
            addedNodes: simulationSkipped ? [] : candidateRoute.filter(id => !historicalSet.has(id)),
            removedNodes: simulationSkipped ? [] : historicalNodes.filter(id => !candidateSet.has(id)),
            divergedAtNodeId: simulationSkipped ? null : divergedAtNodeId,
            routesMatch: simulationSkipped ? null : divergedAtNodeId === null,
          },
      statusDiff: {
        historicalStatus: run.status,
        candidateStatus: effectiveCandidateStatus,
        newError: !routeSkipped && candidateFailed && !historicalFailed && !inconclusive,
        resolvedError: !routeSkipped && historicalFailed && !candidateFailed && !inconclusive,
        candidateErrors: routeSkipped ? [] : effectiveCandidateErrors,
      },
      predictedSideEffects,
      blockedExternalWrites,
      executedExternalWrites: 0,
    });
  }
  if (!zeroExternalWritesVerified) return { kind: 'unsafe' as const };
  const summary = {
    totalReplayed: results.length,
    matchingRoutes: results.filter(r => (r.branchRouteDiff as { routesMatch: boolean | null }).routesMatch === true).length,
    divergedRoutes: results.filter(r => (r.branchRouteDiff as { routesMatch: boolean | null }).routesMatch === false).length,
    newErrors: results.filter(r => (r.statusDiff as { newError: boolean }).newError).length,
    resolvedErrors: results.filter(r => (r.statusDiff as { resolvedError: boolean }).resolvedError).length,
    inconclusiveRuns: results.filter(r => r.inconclusive === true).length,
    totalBlockedExternalWrites: results.reduce((sum, r) => sum + Number(r.blockedExternalWrites), 0),
  };
  const response = {
    ok: true,
    flowSlug: loaded.flowSlug,
    candidateDefinitionSha256,
    candidateSource: request.definition ? 'draft' : request.versionId ? 'version' : 'latest',
    ...(loaded.candidateVersionId ? { candidateVersionId: loaded.candidateVersionId } : {}),
    zeroExternalWritesVerified: true as const,
    summary,
    results,
  };
  if (scanRawSecrets(response).length > 0 || hasMintedFlowsCredential(response)) return { kind: 'unsafe' as const };
  await withOrgTx(deps.pool, identity.orgId, client =>
    recordAuditEvent(client, {
      orgId: identity.orgId,
      actorId: identity.actorId,
      actorRole: identity.orgRole ?? 'editor',
      action: 'flow.shadow_replayed',
      resourceType: 'flow',
      resourceId: loaded.flowSlug,
      summary: `Shadow replayed ${summary.totalReplayed} runs of ${loaded.flowSlug}`,
      metadata: {
        candidate_definition_sha256: candidateDefinitionSha256,
        candidate_source: response.candidateSource,
        ...(loaded.candidateVersionId ? { candidate_version_id: loaded.candidateVersionId } : {}),
        run_ids: results.map(r => r.runId),
        total_replayed: summary.totalReplayed,
        diverged_routes: summary.divergedRoutes,
        new_errors: summary.newErrors,
        resolved_errors: summary.resolvedErrors,
        inconclusive_runs: summary.inconclusiveRuns,
        blocked_external_writes: summary.totalBlockedExternalWrites,
        zero_external_writes_verified: true,
      },
    }),
  );
  return { kind: 'ok' as const, response };
};
