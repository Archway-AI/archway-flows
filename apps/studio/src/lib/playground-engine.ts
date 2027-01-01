import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_COMMERCE_TOOL_DESCRIPTORS,
  isN8nWorkflowDocument,
  parseJsonPreservingUnsafeIds,
  type DryRunSimulationResult,
  type DryRunStepExecutionKind,
  type DryRunStepTrace,
  type ShopifyToolDescriptorPin,
  type ToolSchemaPinDescriptor,
} from '@archwayai/flows-config';
import { exportTop25ConnectTools, ExtensionRegistry } from '@archwayai/flows-extensions';
import { appName } from './app-names';
import { DEFAULT_STUDIO_MANIFESTS } from './capabilities';
import { buildPreActivationSummary } from './merchant-config-checklist';
import {
  MAX_PLAYGROUND_DECODED_SOURCE_BYTES,
  MAX_PLAYGROUND_HTTP_BODY_BYTES,
  MAX_PLAYGROUND_PAYLOAD_BYTES,
  MAX_PLAYGROUND_TRIGGER_BYTES,
  type PlaygroundAssessmentStatus,
  type PlaygroundBlockerItem,
  type PlaygroundDetectedFormat,
  type PlaygroundEvaluationResponse,
  type PlaygroundEvaluationSuccess,
  type PlaygroundFormat,
  type PlaygroundGraph,
  type PlaygroundGraphEdge,
  type PlaygroundGraphNode,
  type PlaygroundMigrationAssessment,
  type PlaygroundMigrationWarning,
  type PlaygroundNodeRole,
  type PlaygroundProvenanceKind,
  type PlaygroundSimulationSummary,
  type PlaygroundTraceStep,
} from './playground-samples';
import { runPlaygroundCoreInWorker } from './playground-worker-runner';
import { stepName } from './run-words';
import type { StudioFlow } from './types';

export {
  MAX_PLAYGROUND_DECODED_SOURCE_BYTES,
  MAX_PLAYGROUND_HTTP_BODY_BYTES,
  MAX_PLAYGROUND_PAYLOAD_BYTES,
  MAX_PLAYGROUND_TRIGGER_BYTES,
};

export const PUBLIC_PLAYGROUND_CODE_DISABLED_CODE = 'code_execution_disabled_in_public_playground';
export const PUBLIC_PLAYGROUND_CODE_DISABLED_MESSAGE =
  'Custom JavaScript `code` nodes are disabled in the public playground; run `archway-flows test <file> --dry-run --strict` locally or in the QuickJS worker sandbox to execute code nodes.';
export const PUBLIC_PLAYGROUND_LOCAL_CLI_EXECUTION_NOTE =
  'Custom JavaScript `code` nodes are disabled fail-closed in the public playground. Running `archway-flows test <file> --dry-run --strict` locally executes `code` nodes in a local bounded JS evaluator, so local branch decisions may differ from this public simulation.';

export interface PlaygroundEvaluateRequest {
  readonly format?: PlaygroundFormat;
  readonly source?: string;
  readonly sourceBase64?: string;
  readonly sourceBytes?: Uint8Array;
  readonly triggerInputJson?: string;
  readonly pinData?: Readonly<Record<string, unknown>>;
  readonly ignorePins?: boolean;
}

export interface PlaygroundEvaluateOptions {
  readonly timeoutMs?: number;
}

export interface PlaygroundEvaluateOutcome {
  readonly httpStatus: number;
  readonly body: PlaygroundEvaluationResponse;
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SHA256_HASH_RE = /^sha256:[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function deepStableEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (a === 0 && b === 0) return true;
  if (depth > 64) return false;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepStableEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA)
    .filter(key => recA[key] !== undefined)
    .sort();
  const keysB = Object.keys(recB)
    .filter(key => recB[key] !== undefined)
    .sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]!;
    if (key !== keysB[i]) return false;
    if (!deepStableEqual(recA[key], recB[key], depth + 1)) return false;
  }
  return true;
}

function normalizeSchemaObj(raw: unknown): Record<string, unknown> {
  if (raw === true) return {};
  if (isRecord(raw)) return raw;
  return { type: 'object', properties: {}, additionalProperties: false };
}

interface DescriptorCatalog {
  readonly byName: Readonly<Record<string, ToolSchemaPinDescriptor>>;
  readonly schemaMap: ReadonlyMap<string, ToolSchemaPinDescriptor>;
  readonly shopifyList: readonly ShopifyToolDescriptorPin[];
}

let cachedCatalog: DescriptorCatalog | null = null;

function getPlaygroundDescriptorCatalog(): DescriptorCatalog {
  if (cachedCatalog) return cachedCatalog;
  const byName = new Map<string, ToolSchemaPinDescriptor>();

  // Base fallback for Shopify Flow actions not in TOP25, then authoritative TOP25 overlay.
  for (const desc of DEFAULT_COMMERCE_TOOL_DESCRIPTORS) {
    if (!desc.name || FORBIDDEN_KEYS.has(desc.name) || !SHA256_HASH_RE.test(desc.schemaHash)) continue;
    byName.set(desc.name, {
      name: desc.name,
      schemaHash: desc.schemaHash,
      inputSchema: normalizeSchemaObj(desc.inputSchema),
      readOnly: desc.readOnly === true,
      idempotent: desc.idempotent === true,
      nonIdempotent: desc.nonIdempotent === true,
    });
  }

  for (const tool of exportTop25ConnectTools()) {
    if (!tool.name || FORBIDDEN_KEYS.has(tool.name) || !SHA256_HASH_RE.test(tool.schemaHash)) continue;
    const readOnly = tool.sideEffects === 'none' && tool.annotations?.destructiveHint !== true;
    const nonIdempotent =
      tool.sideEffects === 'non_idempotent' ||
      tool.annotations?.destructiveHint === true ||
      tool.annotations?.idempotentHint === false;
    const idempotent = !nonIdempotent && (tool.sideEffects === 'idempotent' || readOnly);
    byName.set(tool.name, {
      name: tool.name,
      schemaHash: tool.schemaHash,
      inputSchema: normalizeSchemaObj(tool.inputSchema),
      ...(isRecord(tool.outputSchema) ? { outputSchema: tool.outputSchema } : {}),
      readOnly,
      idempotent,
      nonIdempotent,
    });
  }

  const registry = new ExtensionRegistry();
  for (const manifest of DEFAULT_STUDIO_MANIFESTS) {
    registry.register(manifest);
  }
  for (const descriptor of Object.values(registry.exportConnectToolDescriptors())) {
    if (!descriptor.name || FORBIDDEN_KEYS.has(descriptor.name) || byName.has(descriptor.name)) continue;
    if (!SHA256_HASH_RE.test(descriptor.schemaHash)) continue;
    const readOnly = descriptor.sideEffects === 'none';
    const idempotent = descriptor.sideEffects === 'idempotent' || readOnly;
    byName.set(descriptor.name, {
      name: descriptor.name,
      schemaHash: descriptor.schemaHash,
      inputSchema: normalizeSchemaObj(descriptor.inputSchema),
      ...(isRecord(descriptor.outputSchema) ? { outputSchema: descriptor.outputSchema } : {}),
      readOnly,
      idempotent,
      nonIdempotent: descriptor.sideEffects === 'non_idempotent',
    });
  }

  const shopifyList: ShopifyToolDescriptorPin[] = [...byName.values()];
  cachedCatalog = {
    byName: Object.fromEntries(byName),
    schemaMap: byName,
    shopifyList,
  };
  return cachedCatalog;
}

interface CachedWasmModule {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly module: WebAssembly.Module;
}

let cachedWasmModule: CachedWasmModule | null = null;

function isValidWasmHeader(buf: Uint8Array): boolean {
  return (
    buf.byteLength >= 8 &&
    buf[0] === 0x00 &&
    buf[1] === 0x61 &&
    buf[2] === 0x73 &&
    buf[3] === 0x6d &&
    buf[4] === 0x01 &&
    buf[5] === 0x00 &&
    buf[6] === 0x00 &&
    buf[7] === 0x00
  );
}

async function loadWasmModule(): Promise<WebAssembly.Module | null> {
  const cwd = process.cwd();
  const candidates = [
    path.resolve(cwd, '../../packages/kernel-wasm/dist/flows_kernel.wasm'),
    path.resolve(cwd, 'packages/kernel-wasm/dist/flows_kernel.wasm'),
    path.resolve(cwd, '../../target/wasm32-unknown-unknown/release/flows_kernel.wasm'),
    path.resolve(cwd, 'target/wasm32-unknown-unknown/release/flows_kernel.wasm'),
  ];
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (
        cachedWasmModule &&
        cachedWasmModule.filePath === candidate &&
        cachedWasmModule.mtimeMs === info.mtimeMs &&
        cachedWasmModule.size === info.size
      ) {
        return cachedWasmModule.module;
      }
      const raw = await readFile(candidate);
      const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      if (!isValidWasmHeader(bytes)) continue;
      const compiled = await WebAssembly.compile(bytes);
      cachedWasmModule = {
        filePath: candidate,
        mtimeMs: info.mtimeMs,
        size: info.size,
        module: compiled,
      };
      return compiled;
    } catch {
      continue;
    }
  }
  return null;
}

function tryExtractJsonObjectForDetection(
  sourceText: string | null,
  sourceBytes?: Uint8Array,
): unknown | undefined {
  if (sourceBytes) {
    const braceIdx = sourceBytes.indexOf(0x7b);
    if (braceIdx > 0) return undefined; // Binary or checksum prefix -> Shopify Flow
    if (braceIdx === 0) {
      try {
        return parseJsonPreservingUnsafeIds(UTF8_DECODER.decode(sourceBytes));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  if (!sourceText) return undefined;
  const trimmed = sourceText.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    return parseJsonPreservingUnsafeIds(trimmed);
  } catch {
    return undefined;
  }
}

export function detectPlaygroundFormat(input: {
  readonly source?: string;
  readonly sourceBytes?: Uint8Array;
}): PlaygroundDetectedFormat {
  if (input.sourceBytes) {
    const firstNonWs = input.sourceBytes.find(
      byte => byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d,
    );
    if (firstNonWs !== undefined && firstNonWs !== 0x7b) {
      return 'shopify_flow';
    }
  } else if (typeof input.source === 'string') {
    const trimmed = input.source.trim();
    if (trimmed.length > 0 && !trimmed.startsWith('{')) {
      return 'shopify_flow';
    }
  }

  const parsed = tryExtractJsonObjectForDetection(input.source ?? null, input.sourceBytes);
  if (isRecord(parsed)) {
    if (isN8nWorkflowDocument(parsed)) return 'n8n';
    if (
      isRecord(parsed.__metadata) ||
      (isRecord(parsed.root) && Array.isArray(parsed.root.steps)) ||
      Array.isArray(parsed.steps) ||
      isRecord(parsed.workflow) ||
      isRecord(parsed.flow)
    ) {
      return 'shopify_flow';
    }
    if (Array.isArray(parsed.nodes) && isRecord(parsed.connections)) {
      return 'n8n';
    }
  }
  return 'shopify_flow';
}

function portDisplayLabel(port: string): string {
  switch (port) {
    case 'out':
      return 'Next';
    case 'true':
      return 'Yes';
    case 'false':
      return 'No';
    case 'approved':
      return 'Approved';
    case 'rejected':
      return 'Declined';
    case 'expired':
      return 'No answer';
    case 'matched':
      return 'It happened';
    case 'timeout':
      return 'Time ran out';
    case 'default':
      return 'Anything else';
    case 'error':
      return 'If it fails';
    case 'item':
    case 'body':
      return 'Each item';
    case 'done':
    case 'after_loop':
      return 'When all are done';
    default:
      return stepName(port);
  }
}

function classifyPlaygroundNodeRole(node: Record<string, unknown>, isTrigger: boolean): PlaygroundNodeRole {
  if (isTrigger) return 'trigger';
  const type = typeof node.type === 'string' ? node.type : '';
  if (type === 'refresh_entity') return 'refresh';
  if (type === 'branch' || type === 'switch') return 'check';
  if (type === 'wait' || type === 'hold_until') return 'wait';
  if (type === 'approval') return 'approval';
  if (
    type === 'code' ||
    type === 'transform' ||
    type === 'split_out' ||
    type === 'aggregate' ||
    type === 'sort' ||
    type === 'limit' ||
    type === 'dedupe' ||
    type === 'compare_datasets' ||
    type === 'file_transform'
  ) {
    return 'code';
  }
  if (type === 'stop_and_error' || type === 'respond_to_webhook') return 'done';
  if (type === 'noop') {
    const cfg = isRecord(node.config) ? node.config : null;
    const isPlaceholder = node.migrationPlaceholder === true || cfg?.migrationPlaceholder === true;
    return isPlaceholder ? 'action' : 'done';
  }
  return 'action';
}

function inferAppLabel(node: Record<string, unknown>, isTrigger: boolean): string | undefined {
  if (isTrigger) {
    if (typeof node.provider === 'string' && node.provider.trim()) {
      return appName(node.provider.trim());
    }
    if (typeof node.topic === 'string' && node.topic.trim()) {
      return 'Shopify';
    }
    return undefined;
  }
  if (typeof node.tool === 'string' && node.tool.trim()) {
    const tool = node.tool.trim().toLowerCase();
    const prefix = tool.startsWith('google_sheets_')
      ? 'google_sheets'
      : tool.startsWith('loop_returns_')
        ? 'loop_returns'
        : tool.split(/[._:-]/)[0] ?? tool;
    const named = appName(prefix);
    return named === prefix ? stepName(prefix) : named;
  }
  if (node.type === 'http_request') return 'HTTP';
  if (node.type === 'approval') return 'Action Ledger';
  return undefined;
}

function formatNodeSubtitle(node: Record<string, unknown>, isTrigger: boolean): string | undefined {
  if (isTrigger) {
    if (typeof node.topic === 'string' && node.topic.trim()) return `Webhook · ${node.topic.trim()}`;
    if (Array.isArray(node.eventTypes) && node.eventTypes.length > 0) {
      return `Webhook · ${node.eventTypes.filter(v => typeof v === 'string').join(', ')}`;
    }
    if (typeof node.eventName === 'string' && node.eventName.trim()) return `Event · ${node.eventName.trim()}`;
    if (typeof node.cron === 'string' && node.cron.trim()) return `Schedule · ${node.cron.trim()}`;
    return typeof node.type === 'string' ? stepName(node.type) : 'Trigger';
  }
  if (node.type === 'wait' && typeof node.durationSec === 'number') {
    const sec = node.durationSec;
    if (sec >= 86_400 && sec % 86_400 === 0) return `Wait ${sec / 86_400}d`;
    if (sec >= 3_600 && sec % 3_600 === 0) return `Wait ${sec / 3_600}h`;
    if (sec >= 60 && sec % 60 === 0) return `Wait ${sec / 60}m`;
    return `Wait ${sec}s`;
  }
  if (typeof node.tool === 'string' && node.tool.trim()) return node.tool.trim();
  if (node.type === 'code') return 'Custom JS code (disabled in public playground)';
  if (node.type === 'http_request' && typeof node.method === 'string') {
    return `${node.method.toUpperCase()} request`;
  }
  return undefined;
}

function formatTriggerTitle(raw: Record<string, unknown>): string {
  if (typeof raw.title === 'string' && raw.title.trim()) return raw.title.trim();
  if (typeof raw.name === 'string' && raw.name.trim()) return raw.name.trim();
  const topic =
    typeof raw.topic === 'string' && raw.topic.trim()
      ? raw.topic.trim()
      : Array.isArray(raw.eventTypes) && typeof raw.eventTypes[0] === 'string'
        ? raw.eventTypes[0].trim()
        : undefined;
  if (topic) {
    const clean = topic.replace(/[/_.:-]+/g, ' ').trim();
    if (clean) return clean.charAt(0).toUpperCase() + clean.slice(1);
  }
  if (typeof raw.eventName === 'string' && raw.eventName.trim()) {
    return stepName(raw.eventName.trim());
  }
  if (typeof raw.type === 'string' && raw.type.trim()) {
    return `${stepName(raw.type.trim())} trigger`;
  }
  return 'Start';
}

function buildPlaygroundGraph(
  definition: Record<string, unknown>,
  autoInsertedRefreshIds: ReadonlySet<string>,
  blockersByNodeId: ReadonlyMap<string, PlaygroundBlockerItem>,
): PlaygroundGraph {
  const rawEdges = Array.isArray(definition.edges) ? definition.edges : [];
  const edges: PlaygroundGraphEdge[] = [];
  const outgoingByFrom = new Map<string, PlaygroundGraphEdge[]>();

  for (const rawEdge of rawEdges) {
    if (!isRecord(rawEdge)) continue;
    const from = typeof rawEdge.from === 'string' ? rawEdge.from : '';
    const to = typeof rawEdge.to === 'string' ? rawEdge.to : '';
    const port = typeof rawEdge.port === 'string' ? rawEdge.port : 'out';
    if (!from || !to) continue;
    const edge: PlaygroundGraphEdge = { from, to, port, label: portDisplayLabel(port) };
    edges.push(edge);
    const list = outgoingByFrom.get(from) ?? [];
    list.push(edge);
    outgoingByFrom.set(from, list);
  }

  const nodes: PlaygroundGraphNode[] = [];
  const addNode = (raw: Record<string, unknown>, isTrigger: boolean): void => {
    const id = typeof raw.id === 'string' ? raw.id : isTrigger ? 'trigger' : 'step';
    const type = typeof raw.type === 'string' ? raw.type : 'unknown';
    const title = isTrigger
      ? formatTriggerTitle(raw)
      : typeof raw.title === 'string' && raw.title.trim()
        ? raw.title.trim()
        : typeof raw.name === 'string' && raw.name.trim()
          ? raw.name.trim()
          : stepName(id);
    const role = classifyPlaygroundNodeRole(raw, isTrigger);
    const tool = typeof raw.tool === 'string' && raw.tool.trim() ? raw.tool.trim() : undefined;
    const appLabel = inferAppLabel(raw, isTrigger);
    const subtitle = formatNodeSubtitle(raw, isTrigger);
    const sideEffects =
      typeof raw.sideEffects === 'string' && raw.sideEffects.trim() ? raw.sideEffects.trim() : undefined;
    const blocker = blockersByNodeId.get(id);
    const outgoingEdges = (outgoingByFrom.get(id) ?? []).map(edge => ({
      to: edge.to,
      port: edge.port,
      label: edge.label,
    }));

    nodes.push({
      id,
      title,
      type,
      role,
      ...(tool ? { tool } : {}),
      ...(appLabel ? { appLabel } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(sideEffects ? { sideEffects } : {}),
      autoInsertedRefresh: !isTrigger && autoInsertedRefreshIds.has(id),
      ...(blocker ? { blockerKind: blocker.kind, blockerReasons: blocker.reasons } : {}),
      outgoingEdges,
    });
  };

  if (isRecord(definition.trigger)) {
    addNode(definition.trigger, true);
  }
  if (Array.isArray(definition.nodes)) {
    for (const rawNode of definition.nodes) {
      if (isRecord(rawNode)) addNode(rawNode, false);
    }
  }
  return { nodes, edges };
}

function mapExecutionKindToProvenance(
  step: DryRunStepTrace,
  nodeDef: Record<string, unknown> | undefined,
): PlaygroundProvenanceKind {
  if (step.usedPinData || step.executionKind === 'pinned') return 'pinned';
  const kind: DryRunStepExecutionKind | undefined = step.executionKind;
  if (kind === 'executed' || kind === 'simulated' || kind === 'suppressed' || kind === 'skipped') {
    return kind;
  }
  if (step.skippedWrite || step.paused || step.type === 'approval') return 'suppressed';
  if (step.type === 'connect_tool') {
    return nodeDef?.sideEffects === 'none' ? 'simulated' : 'suppressed';
  }
  if (step.type === 'wait' || step.type === 'hold_until' || step.type === 'refresh_entity' || step.type === 'query') {
    return 'simulated';
  }
  return 'executed';
}

function buildSimulationSummary(
  definition: Record<string, unknown>,
  sim: DryRunSimulationResult,
  graph: PlaygroundGraph,
): PlaygroundSimulationSummary {
  const graphById = new Map(graph.nodes.map(node => [node.id, node]));
  const rawNodeById = new Map<string, Record<string, unknown>>();
  if (Array.isArray(definition.nodes)) {
    for (const rawNode of definition.nodes) {
      if (isRecord(rawNode) && typeof rawNode.id === 'string') {
        rawNodeById.set(rawNode.id, rawNode);
      }
    }
  }

  const reachedIds = new Set<string>();
  const inconclusiveSet = new Set<string>(sim.provenanceSummary?.inconclusive ?? []);
  const steps: PlaygroundTraceStep[] = [];

  for (const step of sim.steps) {
    reachedIds.add(step.nodeId);
    const nodeMeta = graphById.get(step.nodeId);
    const nodeDef = rawNodeById.get(step.nodeId);
    const provenance = mapExecutionKindToProvenance(step, nodeDef);
    const isInconclusive = step.inconclusive === true || inconclusiveSet.has(step.nodeId);
    if (isInconclusive) inconclusiveSet.add(step.nodeId);
    steps.push({
      nodeId: step.nodeId,
      title: nodeMeta?.title ?? stepName(step.nodeId),
      type: step.type,
      role: nodeMeta?.role ?? classifyPlaygroundNodeRole(nodeDef ?? { type: step.type }, false),
      status: step.status,
      provenance,
      usedPinData: step.usedPinData === true,
      inconclusive: isInconclusive,
      skippedWrite: step.skippedWrite === true || provenance === 'suppressed',
      paused: step.paused === true,
      ...(step.output !== undefined ? { output: step.output } : {}),
      ...(step.error !== undefined ? { error: step.error } : {}),
    });
  }

  if (Array.isArray(definition.nodes)) {
    for (const rawNode of definition.nodes) {
      if (!isRecord(rawNode) || typeof rawNode.id !== 'string') continue;
      if (reachedIds.has(rawNode.id)) continue;
      const nodeMeta = graphById.get(rawNode.id);
      steps.push({
        nodeId: rawNode.id,
        title: nodeMeta?.title ?? stepName(rawNode.id),
        type: typeof rawNode.type === 'string' ? rawNode.type : 'unknown',
        role: nodeMeta?.role ?? classifyPlaygroundNodeRole(rawNode, false),
        status: 'unreached',
        provenance: 'skipped',
        usedPinData: false,
        inconclusive: false,
        skippedWrite: false,
        paused: false,
      });
    }
  }

  const provenanceCounts: Record<PlaygroundProvenanceKind, number> = {
    executed: 0,
    simulated: 0,
    pinned: 0,
    suppressed: 0,
    skipped: 0,
  };
  for (const step of steps) {
    provenanceCounts[step.provenance] += 1;
  }

  const inconclusiveSteps = [...inconclusiveSet];
  const pinWarnings = [...(sim.pinWarnings ?? [])];
  const disabledCodeStepIds = steps
    .filter(
      step =>
        step.type === 'code' &&
        step.status !== 'unreached' &&
        (!step.usedPinData ||
          (isRecord(step.output) && step.output.codeExecutionDisabled === true)),
    )
    .map(step => step.nodeId);
  const codeExecutionDisabled = disabledCodeStepIds.length > 0;
  const simulatedDecisionPathVerified =
    sim.ok && !codeExecutionDisabled && inconclusiveSteps.length === 0 && pinWarnings.length === 0;

  return {
    ok: sim.ok,
    finalStatus: sim.finalStatus,
    executedExternalWrites: 0,
    simulatedDecisionPathVerified,
    liveProviderVerified: false,
    codeExecutionDisabled,
    ...(codeExecutionDisabled
      ? { codeExecutionWarning: PUBLIC_PLAYGROUND_CODE_DISABLED_MESSAGE }
      : {}),
    inconclusiveSteps,
    pinWarnings,
    provenanceCounts,
    steps,
    ...(sim.error ? { error: sim.error } : {}),
  };
}

export async function evaluatePlaygroundWorkflow(
  request: PlaygroundEvaluateRequest,
  options?: PlaygroundEvaluateOptions,
): Promise<PlaygroundEvaluateOutcome> {
  const catalog = getPlaygroundDescriptorCatalog();
  const wasmModule = await loadWasmModule();

  const core = await runPlaygroundCoreInWorker({
    request,
    catalogByName: catalog.byName,
    wasmModule,
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  if (core.kind === 'error') {
    return {
      httpStatus: core.httpStatus,
      body: core.body,
    };
  }

  const effectiveDefinition = core.effectiveDefinition;
  const rawWarnings: PlaygroundMigrationWarning[] = [...core.rawWarnings];
  const blockersByNodeId = new Map<string, PlaygroundBlockerItem>(
    core.blockers.map(blocker => [blocker.nodeId, blocker]),
  );

  // Auto-inserted post-wait refresh_entity tracking.
  const autoInsertedRefreshIds = new Set<string>();
  for (const warning of rawWarnings) {
    if (warning.code === 'SHOPIFY_POST_WAIT_REFRESH_INSERTED' && warning.nodeId) {
      autoInsertedRefreshIds.add(warning.nodeId);
    }
  }
  if (Array.isArray(effectiveDefinition.nodes)) {
    for (const rawNode of effectiveDefinition.nodes) {
      if (isRecord(rawNode) && rawNode.type === 'refresh_entity' && typeof rawNode.id === 'string') {
        autoInsertedRefreshIds.add(rawNode.id);
      }
    }
  }

  const graph = buildPlaygroundGraph(effectiveDefinition, autoInsertedRefreshIds, blockersByNodeId);
  const checklist = buildPreActivationSummary(effectiveDefinition as unknown as StudioFlow, null);
  const simulation = buildSimulationSummary(effectiveDefinition, core.simResult, graph);

  if (simulation.codeExecutionDisabled) {
    for (const step of simulation.steps) {
      if (
        step.type === 'code' &&
        step.status !== 'unreached' &&
        (!step.usedPinData ||
          (isRecord(step.output) && step.output.codeExecutionDisabled === true))
      ) {
        rawWarnings.push({
          code: PUBLIC_PLAYGROUND_CODE_DISABLED_CODE,
          message: PUBLIC_PLAYGROUND_CODE_DISABLED_MESSAGE,
          nodeId: step.nodeId,
        });
      }
    }
  }

  const placeholderBlockers = core.blockers.filter(item => item.kind === 'placeholder').length;
  const manualReviewBlockers = core.blockers.filter(item => item.kind === 'manual_review').length;
  const unresolvedPlaceholderCount = Math.max(core.importAssessmentPlaceholders, placeholderBlockers);
  const manualReviewCount = Math.max(core.importAssessmentManualReview, manualReviewBlockers);
  const activationBlocked =
    !core.importOk ||
    !core.validation.ok ||
    core.blockers.length > 0 ||
    unresolvedPlaceholderCount > 0 ||
    core.importAssessmentBlocked;

  const assessmentStatus: PlaygroundAssessmentStatus = activationBlocked
    ? 'blocked'
    : manualReviewCount > 0 || core.importAssessmentStatus === 'needs_review'
      ? 'needs_review'
      : 'ready';
  const assessmentLabel: PlaygroundMigrationAssessment['label'] =
    assessmentStatus === 'blocked'
      ? 'Activation blocked'
      : assessmentStatus === 'needs_review'
        ? 'Needs review'
        : 'Migration complete';

  const mappedTargetNodeIds = new Set(core.mappedTargetNodeIds);
  const generatedHelperStepIds: string[] = [];
  if (Array.isArray(effectiveDefinition.nodes)) {
    for (const rawNode of effectiveDefinition.nodes) {
      if (!isRecord(rawNode) || typeof rawNode.id !== 'string' || !rawNode.id) continue;
      if (autoInsertedRefreshIds.has(rawNode.id) || !mappedTargetNodeIds.has(rawNode.id)) {
        generatedHelperStepIds.push(rawNode.id);
      }
    }
  }

  const sourceStepCount = core.importAssessmentTotalSteps;
  const assessment: PlaygroundMigrationAssessment = {
    status: assessmentStatus,
    label: assessmentLabel,
    sourceStepCount,
    totalSteps: sourceStepCount,
    translatedSteps: core.importAssessmentTranslatedSteps,
    manualReviewSteps: core.importAssessmentManualReviewSteps,
    unsupportedSteps: core.importAssessmentUnsupportedSteps,
    generatedHelperSteps: generatedHelperStepIds.length,
    generatedHelperStepIds,
    autoInsertedRefreshCount: autoInsertedRefreshIds.size,
    autoInsertedRefreshIds: [...autoInsertedRefreshIds],
    unresolvedPlaceholderCount,
    manualReviewCount,
    blockerCount: core.blockers.length,
    activationBlocked,
    blockers: core.blockers,
    warnings: rawWarnings,
    strippedCredentials: core.strippedCredentials,
    translatedExpressions: core.translatedExpressions,
  };

  const slug =
    typeof effectiveDefinition.slug === 'string' && /^[a-z][a-z0-9-]{1,62}$/.test(effectiveDefinition.slug)
      ? effectiveDefinition.slug
      : 'migrated-flow';
  const exportFilename = `${slug}.flow.json`;
  const triggerFixtureJson =
    core.triggerPayload !== undefined ? JSON.stringify(core.triggerPayload, null, 2) : undefined;
  const exportTriggerFilename = triggerFixtureJson !== undefined ? 'trigger.json' : undefined;
  const effectiveTriggerId =
    isRecord(effectiveDefinition.trigger) && typeof effectiveDefinition.trigger.id === 'string'
      ? effectiveDefinition.trigger.id
      : undefined;
  const effectivePins = isRecord(effectiveDefinition.pinData) ? effectiveDefinition.pinData : undefined;
  const embeddedTriggerMatchesSubmitted =
    request.ignorePins !== true &&
    effectiveTriggerId !== undefined &&
    effectivePins !== undefined &&
    Object.hasOwn(effectivePins, effectiveTriggerId) &&
    deepStableEqual(core.triggerPayload, effectivePins[effectiveTriggerId]);
  const cliParts = [`node packages/cli/dist/index.js test ${exportFilename}`];
  if (exportTriggerFilename && !embeddedTriggerMatchesSubmitted) {
    cliParts.push(`--trigger ./${exportTriggerFilename}`);
  }
  if (request.ignorePins === true) {
    cliParts.push('--ignore-pins');
  }
  cliParts.push('--dry-run --strict');
  const cliCommand = cliParts.join(' ');

  // Export the effective simulated definition (including any request-supplied pinData) so local CLI runs reproduce this simulation.
  const definitionJson = JSON.stringify(effectiveDefinition, null, 2);

  const body: PlaygroundEvaluationSuccess = {
    ok: true,
    detectedFormat: core.detectedFormat,
    sourceName:
      core.sourceName || (typeof effectiveDefinition.title === 'string' ? effectiveDefinition.title : slug),
    slug,
    executedExternalWrites: 0,
    simulatedDecisionPathVerified: simulation.simulatedDecisionPathVerified,
    liveProviderVerified: false,
    codeExecutionDisabled: simulation.codeExecutionDisabled,
    assessment,
    validation: core.validation,
    secretFindings: [],
    graph,
    simulation,
    checklist,
    definition: effectiveDefinition,
    definitionJson,
    exportFilename,
    ...(exportTriggerFilename ? { exportTriggerFilename } : {}),
    ...(triggerFixtureJson !== undefined ? { triggerFixtureJson } : {}),
    cliCommand,
    ...(simulation.codeExecutionDisabled
      ? { localCliExecutionNote: PUBLIC_PLAYGROUND_LOCAL_CLI_EXECUTION_NOTE }
      : {}),
  };

  return { httpStatus: 200, body };
}
