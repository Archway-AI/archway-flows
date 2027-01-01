import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_COMMERCE_TOOL_DESCRIPTORS,
  findUnresolvedMigrationBlockers,
  importN8nWorkflow,
  importShopifyFlow,
  isN8nWorkflowDocument,
  parseJsonPreservingUnsafeIds,
  PureTsFlowValidator,
  scanRawSecrets,
  simulateFlowDryRun,
  validateFlowDefinition,
  type DryRunStepExecutionKind,
  type DryRunStepTrace,
  type FlowValidationFinding,
  type SecretFinding,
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
  type PlaygroundEvaluationError,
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
  type PlaygroundSecretFinding,
  type PlaygroundSimulationSummary,
  type PlaygroundTraceStep,
  type PlaygroundValidationSummary,
  type PlaygroundWasmValidationIssue,
} from './playground-samples';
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
  'Custom JavaScript `code` nodes are disabled in the public playground; run `flows dry-run --strict` locally or in the QuickJS worker sandbox to execute code nodes.';

export interface PlaygroundEvaluateRequest {
  readonly format?: PlaygroundFormat;
  readonly source?: string;
  readonly sourceBase64?: string;
  readonly sourceBytes?: Uint8Array;
  readonly triggerInputJson?: string;
  readonly pinData?: Readonly<Record<string, unknown>>;
  readonly ignorePins?: boolean;
}

export interface PlaygroundEvaluateOutcome {
  readonly httpStatus: number;
  readonly body: PlaygroundEvaluationResponse;
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SHA256_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const MAX_WASM_INPUT_BYTES = 2 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

function containsForbiddenKey(value: unknown, depth = 0): boolean {
  if (depth > 32 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(item => containsForbiddenKey(item, depth + 1));
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (containsForbiddenKey(child, depth + 1)) return true;
  }
  return false;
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

interface WasmKernelExports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  validate_flow_json(ptr: number, len: number): bigint;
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

async function runWasmFlowValidation(
  definition: unknown,
): Promise<PlaygroundValidationSummary['wasm']> {
  const unavailable: PlaygroundValidationSummary['wasm'] = {
    available: false,
    valid: null,
    errorCount: 0,
    warningCount: 0,
    errors: [],
    warnings: [],
  };
  try {
    const wasmModule = await loadWasmModule();
    if (!wasmModule) return unavailable;
    const instance = await WebAssembly.instantiate(wasmModule, {});
    const exports = instance.exports as unknown as WasmKernelExports;
    if (
      typeof exports.alloc !== 'function' ||
      typeof exports.dealloc !== 'function' ||
      typeof exports.validate_flow_json !== 'function' ||
      !(exports.memory instanceof WebAssembly.Memory)
    ) {
      return unavailable;
    }

    const serialized = JSON.stringify(definition);
    if (!serialized) return unavailable;
    const inputBytes = UTF8_ENCODER.encode(serialized);
    if (inputBytes.byteLength > MAX_WASM_INPUT_BYTES) return unavailable;

    const ptr = exports.alloc(inputBytes.byteLength) >>> 0;
    if (!ptr) return unavailable;
    let outPtr = 0;
    let outLen = 0;
    try {
      new Uint8Array(exports.memory.buffer, ptr, inputBytes.byteLength).set(inputBytes);
      const packed = BigInt.asUintN(64, exports.validate_flow_json(ptr, inputBytes.byteLength));
      outPtr = Number(packed >> 32n);
      outLen = Number(packed & 0xffffffffn);
    } finally {
      exports.dealloc(ptr, inputBytes.byteLength);
    }

    if (!outPtr || !outLen) return unavailable;
    let responseText: string;
    try {
      const slice = new Uint8Array(exports.memory.buffer, outPtr, outLen);
      responseText = UTF8_DECODER.decode(slice);
    } finally {
      exports.dealloc(outPtr, outLen);
    }

    const envelope = JSON.parse(responseText) as
      | { ok: true; value: { valid?: boolean; errors?: unknown[]; warnings?: unknown[] } }
      | { ok: false; error?: { code?: string; message?: string } };
    if (!envelope || envelope.ok !== true || !isRecord(envelope.value)) {
      const errCode = envelope && 'error' in envelope && isRecord(envelope.error) && typeof envelope.error.code === 'string'
        ? envelope.error.code
        : 'WASM_VALIDATION_ERROR';
      const errMsg = envelope && 'error' in envelope && isRecord(envelope.error) && typeof envelope.error.message === 'string'
        ? envelope.error.message
        : 'WASM kernel validation failed.';
      return {
        available: true,
        valid: false,
        errorCount: 1,
        warningCount: 0,
        errors: [{ code: errCode, path: '$', message: errMsg }],
        warnings: [],
      };
    }

    const normalizeIssues = (rawList: unknown): PlaygroundWasmValidationIssue[] => {
      if (!Array.isArray(rawList)) return [];
      const out: PlaygroundWasmValidationIssue[] = [];
      for (const item of rawList) {
        if (!isRecord(item)) continue;
        const code = typeof item.code === 'string' ? item.code : 'WASM_ISSUE';
        const issuePath = typeof item.path === 'string' ? item.path : '$';
        const message = typeof item.message === 'string' ? item.message : 'Validation issue';
        out.push({ code, path: issuePath, message });
      }
      return out;
    };

    const errors = normalizeIssues(envelope.value.errors);
    const warnings = normalizeIssues(envelope.value.warnings);
    const valid = envelope.value.valid === true && errors.length === 0;
    return {
      available: true,
      valid,
      errorCount: errors.length,
      warningCount: warnings.length,
      errors,
      warnings,
    };
  } catch {
    return unavailable;
  }
}

function sanitizeSecretFindings(findings: readonly SecretFinding[]): PlaygroundSecretFinding[] {
  const seen = new Set<string>();
  const out: PlaygroundSecretFinding[] = [];
  for (const finding of findings) {
    const key = `${finding.path}\u0000${finding.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path: finding.path, message: finding.message });
  }
  return out;
}

function scanSourceForRawSecrets(
  sourceText: string | null,
  parsedJson: unknown,
  binaryPrefixBytes?: Uint8Array,
): PlaygroundSecretFinding[] {
  const collected: SecretFinding[] = [];
  if (parsedJson !== undefined) {
    collected.push(...scanRawSecrets(parsedJson));
  }
  if (sourceText !== null) {
    // Also scan raw text (covers checksum-prefixed .flow files, non-JSON strings, and embedded literals).
    collected.push(...scanRawSecrets(sourceText));
  } else if (binaryPrefixBytes) {
    const braceIdx = binaryPrefixBytes.indexOf(0x7b);
    if (braceIdx >= 0) {
      try {
        const jsonPart = UTF8_DECODER.decode(binaryPrefixBytes.subarray(braceIdx));
        collected.push(...scanRawSecrets(jsonPart));
        try {
          collected.push(...scanRawSecrets(parseJsonPreservingUnsafeIds(jsonPart)));
        } catch {
          // Raw text scan already covered.
        }
      } catch {
        // Non-UTF8 payload fails later during import parsing.
      }
    }
  }
  return sanitizeSecretFindings(collected);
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

function makeErrorOutcome(
  httpStatus: number,
  errorCode: PlaygroundEvaluationError['errorCode'],
  error: string,
  extra?: {
    readonly detectedFormat?: PlaygroundDetectedFormat;
    readonly secretFindings?: readonly PlaygroundSecretFinding[];
  },
): PlaygroundEvaluateOutcome {
  return {
    httpStatus,
    body: {
      ok: false,
      errorCode,
      error,
      ...(extra?.detectedFormat ? { detectedFormat: extra.detectedFormat } : {}),
      executedExternalWrites: 0,
      liveProviderVerified: false,
      secretFindings: extra?.secretFindings ?? [],
    },
  };
}

function decodeBase64Strict(
  raw: string,
): { readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly reason: 'invalid' | 'too_large' } {
  const cleaned = raw.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    return { ok: false, reason: 'invalid' };
  }
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const decodedByteLength = (cleaned.length / 4) * 3 - padding;
  if (decodedByteLength > MAX_PLAYGROUND_DECODED_SOURCE_BYTES) {
    return { ok: false, reason: 'too_large' };
  }
  const buf = Buffer.from(cleaned, 'base64');
  return { ok: true, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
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

function normalizeTriggerPayloadForDefinition(
  definition: Record<string, unknown>,
  parsedTrigger: unknown,
): unknown {
  if (parsedTrigger === undefined) return undefined;
  const trigger = isRecord(definition.trigger) ? definition.trigger : null;
  if (!trigger || trigger.type !== 'webhook') return parsedTrigger;
  if (!isRecord(parsedTrigger)) return parsedTrigger;

  if (isRecord(parsedTrigger.payload)) {
    return {
      deliveryId:
        typeof parsedTrigger.deliveryId === 'string' && parsedTrigger.deliveryId.trim()
          ? parsedTrigger.deliveryId
          : 'playground-dry-run-1',
      receivedAt:
        typeof parsedTrigger.receivedAt === 'string' && parsedTrigger.receivedAt.trim()
          ? parsedTrigger.receivedAt
          : '2026-12-27T12:00:00.000Z',
      ...parsedTrigger,
    };
  }
  return {
    deliveryId: 'playground-dry-run-1',
    receivedAt: '2026-12-27T12:00:00.000Z',
    payload: parsedTrigger,
  };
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
  sim: Awaited<ReturnType<typeof simulateFlowDryRun>>,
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
): Promise<PlaygroundEvaluateOutcome> {
  const format: PlaygroundFormat = request.format ?? 'auto';
  if (format !== 'auto' && format !== 'shopify_flow' && format !== 'n8n') {
    return makeErrorOutcome(400, 'INVALID_FORMAT', 'Format must be "auto", "shopify_flow", or "n8n".');
  }

  let sourceBytes: Uint8Array | undefined = request.sourceBytes;
  if (!sourceBytes && typeof request.sourceBase64 === 'string' && request.sourceBase64.trim().length > 0) {
    const decoded = decodeBase64Strict(request.sourceBase64);
    if (!decoded.ok) {
      if (decoded.reason === 'too_large') {
        return makeErrorOutcome(
          413,
          'PAYLOAD_TOO_LARGE',
          'Decoded workflow source exceeds the 512 KiB playground limit.',
        );
      }
      return makeErrorOutcome(400, 'INVALID_REQUEST', 'Encoded workflow file is not valid base64.');
    }
    sourceBytes = decoded.bytes;
  }

  const rawSource = typeof request.source === 'string' ? request.source : '';
  const hasSourceBytes = sourceBytes !== undefined && sourceBytes.byteLength > 0;
  const hasSourceText = rawSource.trim().length > 0;
  if (!hasSourceBytes && !hasSourceText) {
    return makeErrorOutcome(
      400,
      'EMPTY_SOURCE',
      'Paste or drop a Shopify Flow (.flow) or n8n (.json) workflow to evaluate.',
    );
  }

  const sourceByteSize = hasSourceBytes ? sourceBytes!.byteLength : utf8ByteLength(rawSource);
  const triggerText = typeof request.triggerInputJson === 'string' ? request.triggerInputJson : '';
  const triggerByteSize = utf8ByteLength(triggerText);

  if (sourceByteSize > MAX_PLAYGROUND_DECODED_SOURCE_BYTES) {
    return makeErrorOutcome(
      413,
      'PAYLOAD_TOO_LARGE',
      'Decoded workflow source exceeds the 512 KiB playground limit.',
    );
  }
  if (triggerByteSize > MAX_PLAYGROUND_TRIGGER_BYTES) {
    return makeErrorOutcome(
      413,
      'PAYLOAD_TOO_LARGE',
      'Trigger input JSON exceeds the 128 KiB playground limit.',
    );
  }

  const detectedFormat: PlaygroundDetectedFormat =
    format === 'auto'
      ? detectPlaygroundFormat({
          ...(hasSourceBytes ? { sourceBytes } : { source: rawSource }),
        })
      : format;

  // Fail closed on malformed trigger JSON or raw secrets in trigger payload.
  let parsedTrigger: unknown = undefined;
  if (triggerText.trim().length > 0) {
    const rawTriggerSecrets = sanitizeSecretFindings(scanRawSecrets(triggerText));
    if (rawTriggerSecrets.length > 0) {
      return makeErrorOutcome(
        400,
        'RAW_SECRET_DETECTED',
        'Trigger payload contains a raw secret literal. Remove secrets or replace them with placeholder test data before simulating.',
        { detectedFormat, secretFindings: rawTriggerSecrets },
      );
    }
    try {
      parsedTrigger = parseJsonPreservingUnsafeIds(triggerText);
    } catch (error) {
      return makeErrorOutcome(
        400,
        'INVALID_TRIGGER_JSON',
        `Trigger JSON is invalid: ${error instanceof Error ? error.message : 'Unable to parse JSON.'}`,
        { detectedFormat },
      );
    }
    if (containsForbiddenKey(parsedTrigger)) {
      return makeErrorOutcome(
        400,
        'INVALID_TRIGGER_JSON',
        'Trigger JSON contains a forbidden property key (__proto__, prototype, or constructor).',
        { detectedFormat },
      );
    }
    const parsedTriggerSecrets = sanitizeSecretFindings(scanRawSecrets(parsedTrigger));
    if (parsedTriggerSecrets.length > 0) {
      return makeErrorOutcome(
        400,
        'RAW_SECRET_DETECTED',
        'Trigger payload contains a raw secret literal. Remove secrets before simulating.',
        { detectedFormat, secretFindings: parsedTriggerSecrets },
      );
    }
  }

  let validatedPinData: Record<string, unknown> | undefined;
  if (request.pinData !== undefined) {
    if (!isRecord(request.pinData) || containsForbiddenKey(request.pinData)) {
      return makeErrorOutcome(400, 'INVALID_REQUEST', 'Field "pinData" must be a safe JSON object.', {
        detectedFormat,
      });
    }
    const pinSecrets = sanitizeSecretFindings(scanRawSecrets(request.pinData));
    if (pinSecrets.length > 0) {
      return makeErrorOutcome(
        400,
        'RAW_SECRET_DETECTED',
        'Pinned fixture data contains raw secret literal(s). Remove secrets before simulating.',
        { detectedFormat, secretFindings: pinSecrets },
      );
    }
    validatedPinData = { ...request.pinData };
  }

  // Scan raw workflow input for embedded secrets BEFORE translation/simulation (fail closed without echoing values).
  const parsedForPreScan = tryExtractJsonObjectForDetection(
    hasSourceBytes ? null : rawSource,
    hasSourceBytes ? sourceBytes : undefined,
  );
  if (parsedForPreScan !== undefined && containsForbiddenKey(parsedForPreScan)) {
    return makeErrorOutcome(
      400,
      'INVALID_REQUEST',
      'Workflow document contains a forbidden property key (__proto__, prototype, or constructor).',
      { detectedFormat },
    );
  }
  const inputSecretFindings = scanSourceForRawSecrets(
    hasSourceBytes ? null : rawSource,
    parsedForPreScan,
    hasSourceBytes ? sourceBytes : undefined,
  );
  if (inputSecretFindings.length > 0) {
    return makeErrorOutcome(
      400,
      'RAW_SECRET_DETECTED',
      'Workflow input contains raw secret literal(s). Archway Flows never stores credentials inline; strip secrets and use Connect profiles or $secretRef instead.',
      { detectedFormat, secretFindings: inputSecretFindings },
    );
  }

  const catalog = getPlaygroundDescriptorCatalog();

  let importOk = false;
  let sourceName = '';
  let definition: Record<string, unknown> | null = null;
  let strippedCredentials = 0;
  let translatedExpressions = 0;
  let rawWarnings: PlaygroundMigrationWarning[] = [];
  let importAssessmentPlaceholders = 0;
  let importAssessmentManualReview = 0;
  let importAssessmentBlocked = false;
  let importAssessmentTotalSteps = 0;
  let importAssessmentTranslatedSteps = 0;
  let importAssessmentManualReviewSteps = 0;
  let importAssessmentUnsupportedSteps = 0;
  const mappedTargetNodeIds = new Set<string>();
  let importAssessmentStatus: PlaygroundAssessmentStatus = 'ready';

  try {
    if (detectedFormat === 'shopify_flow') {
      const shopifyInput = hasSourceBytes ? sourceBytes! : rawSource;
      const res = importShopifyFlow(shopifyInput, {
        toolDescriptors: catalog.shopifyList,
        useDefaultCommerceDescriptors: true,
        autoRefreshAfterWait: true,
      });
      importOk = res.ok;
      sourceName = res.report.sourceName;
      definition = res.definition;
      strippedCredentials = res.report.strippedCredentials;
      translatedExpressions = res.report.translatedExpressions;
      rawWarnings = res.report.warnings.map(warning => ({
        code: warning.code,
        message: warning.message,
        ...(warning.nodeId ? { nodeId: warning.nodeId } : {}),
      }));
      importAssessmentPlaceholders = res.report.migrationAssessment.unresolvedPlaceholderCount;
      importAssessmentManualReview = res.report.migrationAssessment.manualReviewCount;
      importAssessmentBlocked = res.report.migrationAssessment.activationBlocked;
      importAssessmentTotalSteps = res.report.migrationAssessment.totalSteps;
      importAssessmentTranslatedSteps = res.report.migrationAssessment.translatedSteps;
      importAssessmentManualReviewSteps = res.report.migrationAssessment.stepDiffs.filter(
        diff => diff.status === 'manual_review',
      ).length;
      importAssessmentUnsupportedSteps = res.report.migrationAssessment.stepDiffs.filter(
        diff => diff.status === 'placeholder' || diff.status === 'skipped',
      ).length;
      for (const diff of res.report.migrationAssessment.stepDiffs) {
        if (typeof diff.targetNodeId === 'string' && diff.targetNodeId) {
          mappedTargetNodeIds.add(diff.targetNodeId);
        }
      }
      importAssessmentStatus = res.report.migrationAssessment.status;
    } else {
      let parsedN8n: unknown;
      if (parsedForPreScan !== undefined) {
        parsedN8n = parsedForPreScan;
      } else {
        const text = hasSourceBytes ? UTF8_DECODER.decode(sourceBytes!) : rawSource;
        parsedN8n = parseJsonPreservingUnsafeIds(text);
      }
      if (!isRecord(parsedN8n) || !Array.isArray(parsedN8n.nodes)) {
        return makeErrorOutcome(
          400,
          'IMPORT_FAILED',
          'Expected an n8n workflow JSON object with a nodes array.',
          { detectedFormat },
        );
      }
      const res = importN8nWorkflow(parsedN8n, {
        toolDescriptors: catalog.byName,
      });
      importOk = res.ok;
      sourceName = res.report.sourceName;
      definition = res.definition;
      strippedCredentials = res.report.strippedCredentials;
      translatedExpressions = res.report.translatedExpressions;
      rawWarnings = res.report.warnings.map(warning => ({
        code: warning.code,
        message: warning.message,
        ...(warning.nodeId ? { nodeId: warning.nodeId } : {}),
      }));
      importAssessmentPlaceholders = res.report.migrationAssessment.unresolvedPlaceholderCount;
      importAssessmentManualReview = res.report.migrationAssessment.manualReviewCount;
      importAssessmentBlocked = res.report.migrationAssessment.activationBlocked;
      importAssessmentTotalSteps = res.report.migrationAssessment.totalSteps;
      importAssessmentTranslatedSteps = res.report.migrationAssessment.translatedSteps;
      importAssessmentManualReviewSteps = res.report.migrationAssessment.stepDiffs.filter(
        diff => diff.status === 'manual_review',
      ).length;
      importAssessmentUnsupportedSteps = res.report.migrationAssessment.stepDiffs.filter(
        diff => diff.status === 'placeholder' || diff.status === 'dropped',
      ).length;
      for (const diff of res.report.migrationAssessment.stepDiffs) {
        if (typeof diff.translatedId === 'string' && diff.translatedId) {
          mappedTargetNodeIds.add(diff.translatedId);
        }
      }
      importAssessmentStatus = res.report.migrationAssessment.status;
    }
  } catch (error) {
    return makeErrorOutcome(
      400,
      'IMPORT_FAILED',
      error instanceof Error ? error.message : 'Unable to parse or translate this workflow.',
      { detectedFormat },
    );
  }

  if (!definition || !isRecord(definition)) {
    return makeErrorOutcome(400, 'IMPORT_FAILED', 'Importer did not produce a workflow definition.', {
      detectedFormat,
    });
  }

  // Defense-in-depth secret check on the translated definition.
  const defSecretFindings = sanitizeSecretFindings(scanRawSecrets(definition));
  if (defSecretFindings.length > 0) {
    return makeErrorOutcome(
      400,
      'RAW_SECRET_DETECTED',
      'Translated workflow contained raw secret literal(s) and was rejected.',
      { detectedFormat, secretFindings: defSecretFindings },
    );
  }

  // TS + WASM validation.
  const profileSlug =
    isRecord(definition.tenant) && typeof definition.tenant.connectProfileSlug === 'string'
      ? definition.tenant.connectProfileSlug
      : 'default';
  const toolSchemasByProfile = new Map<string, ReadonlyMap<string, ToolSchemaPinDescriptor>>([
    [profileSlug, catalog.schemaMap],
    ['default', catalog.schemaMap],
  ]);

  const tsValidation = validateFlowDefinition(definition, {
    strict: true,
    toolSchemasByProfile,
  });
  const wasmValidation = await runWasmFlowValidation(definition);

  const tsErrors = tsValidation.findings.filter(f => f.severity === 'error');
  const tsWarnings = tsValidation.findings.filter(f => f.severity === 'warning');
  const validationOk =
    tsValidation.ok && (!wasmValidation.available || wasmValidation.valid === true);

  const validation: PlaygroundValidationSummary = {
    ok: validationOk,
    errorCount: tsErrors.length + (wasmValidation.available ? wasmValidation.errorCount : 0),
    warningCount: tsWarnings.length + (wasmValidation.available ? wasmValidation.warningCount : 0),
    findings: tsValidation.findings as readonly FlowValidationFinding[],
    wasm: wasmValidation,
  };

  // Durable migration blockers.
  const blockers: PlaygroundBlockerItem[] = findUnresolvedMigrationBlockers(definition).map(
    blocker => ({
      scope: blocker.scope,
      nodeId: blocker.nodeId,
      kind: blocker.kind,
      reasons: [...blocker.reasons],
    }),
  );
  const blockersByNodeId = new Map<string, PlaygroundBlockerItem>(
    blockers.map(blocker => [blocker.nodeId, blocker]),
  );

  // Auto-inserted post-wait refresh_entity tracking.
  const autoInsertedRefreshIds = new Set<string>();
  for (const warning of rawWarnings) {
    if (warning.code === 'SHOPIFY_POST_WAIT_REFRESH_INSERTED' && warning.nodeId) {
      autoInsertedRefreshIds.add(warning.nodeId);
    }
  }
  if (Array.isArray(definition.nodes)) {
    for (const rawNode of definition.nodes) {
      if (isRecord(rawNode) && rawNode.type === 'refresh_entity' && typeof rawNode.id === 'string') {
        autoInsertedRefreshIds.add(rawNode.id);
      }
    }
  }

  // Visual graph.
  const graph = buildPlaygroundGraph(definition, autoInsertedRefreshIds, blockersByNodeId);

  // Pre-Activation Merchant Checklist.
  const checklist = buildPreActivationSummary(definition as unknown as StudioFlow, null);

  // Strict zero-write dry-run simulation with custom JavaScript execution disabled in public mode (no node:vm).
  const triggerPayload = normalizeTriggerPayloadForDefinition(definition, parsedTrigger);
  const definitionForSimulation =
    validatedPinData !== undefined ? { ...definition, pinData: validatedPinData } : definition;
  const simValidator = new PureTsFlowValidator({
    strict: true,
    toolSchemasByProfile,
  });
  const simResult = await simulateFlowDryRun(definitionForSimulation, {
    validator: simValidator,
    ...(triggerPayload !== undefined ? { triggerPayload } : {}),
    ignorePins: request.ignorePins === true,
    strictKernelExpr: true,
    allowCodeExecution: false,
    disableDefaultCodeEvaluator: true,
  });
  const simulation = buildSimulationSummary(definition, simResult, graph);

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

  // Final Migration Assessment preserving authoritative importer counts and separating generated helper steps.
  const placeholderBlockers = blockers.filter(item => item.kind === 'placeholder').length;
  const manualReviewBlockers = blockers.filter(item => item.kind === 'manual_review').length;
  const unresolvedPlaceholderCount = Math.max(importAssessmentPlaceholders, placeholderBlockers);
  const manualReviewCount = Math.max(importAssessmentManualReview, manualReviewBlockers);
  const activationBlocked =
    !importOk ||
    !validationOk ||
    blockers.length > 0 ||
    unresolvedPlaceholderCount > 0 ||
    importAssessmentBlocked;

  // Trust the importer's authoritative migrationAssessment.status, upgrading only for blocking validation/migration findings.
  const assessmentStatus: PlaygroundAssessmentStatus = activationBlocked
    ? 'blocked'
    : manualReviewCount > 0 || importAssessmentStatus === 'needs_review'
      ? 'needs_review'
      : 'ready';
  const assessmentLabel: PlaygroundMigrationAssessment['label'] =
    assessmentStatus === 'blocked'
      ? 'Activation blocked'
      : assessmentStatus === 'needs_review'
        ? 'Needs review'
        : 'Migration complete';

  const generatedHelperStepIds: string[] = [];
  if (Array.isArray(definition.nodes)) {
    for (const rawNode of definition.nodes) {
      if (!isRecord(rawNode) || typeof rawNode.id !== 'string' || !rawNode.id) continue;
      if (autoInsertedRefreshIds.has(rawNode.id) || !mappedTargetNodeIds.has(rawNode.id)) {
        generatedHelperStepIds.push(rawNode.id);
      }
    }
  }

  const sourceStepCount = importAssessmentTotalSteps;
  const totalSteps = sourceStepCount;
  const translatedSteps = importAssessmentTranslatedSteps;
  const manualReviewSteps = importAssessmentManualReviewSteps;
  const unsupportedSteps = importAssessmentUnsupportedSteps;

  const assessment: PlaygroundMigrationAssessment = {
    status: assessmentStatus,
    label: assessmentLabel,
    sourceStepCount,
    totalSteps,
    translatedSteps,
    manualReviewSteps,
    unsupportedSteps,
    generatedHelperSteps: generatedHelperStepIds.length,
    generatedHelperStepIds,
    autoInsertedRefreshCount: autoInsertedRefreshIds.size,
    autoInsertedRefreshIds: [...autoInsertedRefreshIds],
    unresolvedPlaceholderCount,
    manualReviewCount,
    blockerCount: blockers.length,
    activationBlocked,
    blockers,
    warnings: rawWarnings,
    strippedCredentials,
    translatedExpressions,
  };

  const slug =
    typeof definition.slug === 'string' && /^[a-z][a-z0-9-]{1,62}$/.test(definition.slug)
      ? definition.slug
      : 'migrated-flow';
  const exportFilename = `${slug}.flow.json`;
  const triggerFixtureJson =
    triggerPayload !== undefined ? JSON.stringify(triggerPayload, null, 2) : undefined;
  const exportTriggerFilename = triggerFixtureJson !== undefined ? 'trigger.json' : undefined;
  const cliParts = [`node packages/cli/dist/index.js test ${exportFilename}`];
  if (exportTriggerFilename) {
    cliParts.push(`--trigger ./${exportTriggerFilename}`);
  }
  if (request.ignorePins === true) {
    cliParts.push('--ignore-pins');
  }
  cliParts.push('--dry-run --strict');
  const cliCommand = cliParts.join(' ');
  const definitionJson = JSON.stringify(definition, null, 2);

  const body: PlaygroundEvaluationSuccess = {
    ok: true,
    detectedFormat,
    sourceName: sourceName || (typeof definition.title === 'string' ? definition.title : slug),
    slug,
    executedExternalWrites: 0,
    simulatedDecisionPathVerified: simulation.simulatedDecisionPathVerified,
    liveProviderVerified: false,
    codeExecutionDisabled: simulation.codeExecutionDisabled,
    assessment,
    validation,
    secretFindings: [],
    graph,
    simulation,
    checklist,
    definition,
    definitionJson,
    exportFilename,
    ...(exportTriggerFilename ? { exportTriggerFilename } : {}),
    ...(triggerFixtureJson !== undefined ? { triggerFixtureJson } : {}),
    cliCommand,
  };

  return { httpStatus: 200, body };
}
