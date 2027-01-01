'use client';

import {
  buildWebhookProviderSampleEnvelope,
  evaluateKernelExpr,
  evaluateKernelFilter,
  getWebhookProvider,
  validateKernelFilter,
} from '@archwayai/flows-config';
import type { PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import { useEffect, useState } from 'react';
import type { ExtensionManifest, StudioFlow, StudioNode, StudioObservedSchemas, StudioRunStep } from './types';
import {
  isEligibleRecordedStep,
  isNodePinEligible,
  resolveStudioToolOutputSchema,
  upstreamIds,
  validateExpressionPreview,
} from './upstream-schema';

const MAX_WASM_INPUT_BYTES = 16 * 1024 * 1024;

type Operation = 'eval_expr_json' | 'eval_filter_json' | 'validate_flow_json';

type KernelExports = Record<Operation, (ptr: number, len: number) => bigint> & {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
};

type KernelEnvelope<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } };

export interface BrowserWasmKernel {
  evaluateExpr(expr: string, context: Record<string, unknown>): unknown;
  evaluateFilter(filter: unknown, context: unknown): boolean;
  validateFlow(flow: unknown): { valid: boolean; errors: unknown[]; warnings: unknown[] };
}

export type PreviewEngine = 'wasm' | 'ts';

export type ExpressionPreviewResult =
  | {
      readonly ok: true;
      readonly value: unknown;
      readonly valueType: string;
      readonly formatted: string;
      readonly engine: PreviewEngine;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly engine: PreviewEngine;
    };

export type FilterPreviewResult =
  | {
      readonly ok: true;
      readonly matched: boolean;
      readonly engine: PreviewEngine;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly engine: PreviewEngine;
    };

export interface PreviewContextBundle {
  readonly context: Record<string, unknown>;
  readonly triggerPayload: unknown;
  readonly sources: Record<string, 'pinned' | 'recorded' | 'schema'>;
}

const kernelSubscribers = new Set<() => void>();
let cachedPromise: Promise<BrowserWasmKernel | null> | null = null;
let cachedInstance: BrowserWasmKernel | null = null;
let cachedSha256: string | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let kernelGeneration = 0;

function scheduleTransientRetry(): void {
  if (retryTimer !== null || kernelSubscribers.size === 0) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (!cachedInstance && kernelSubscribers.size > 0) {
      notifyKernelSubscribers();
    }
  }, 3_000);
}

function notifyKernelSubscribers(): void {
  for (const listener of [...kernelSubscribers]) {
    try {
      listener();
    } catch {}
  }
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string | null> {
  if (typeof globalThis.crypto?.subtle?.digest !== 'function') return null;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const SAFE_INT_MIN_BI = -9007199254740991n;
const SAFE_INT_MAX_BI = 9007199254740991n;

function assertJsonNumbersSafe(rawJson: string): void {
  let i = 0;
  const len = rawJson.length;
  while (i < len) {
    const ch = rawJson[i]!;
    if (ch === '"') {
      i += 1;
      while (i < len) {
        const c = rawJson[i]!;
        if (c === '\\') {
          i += 2;
        } else if (c === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const start = i;
      if (ch === '-') i += 1;
      while (i < len && rawJson[i]! >= '0' && rawJson[i]! <= '9') i += 1;
      let isFloat = false;
      if (i < len && rawJson[i] === '.') {
        isFloat = true;
        i += 1;
        while (i < len && rawJson[i]! >= '0' && rawJson[i]! <= '9') i += 1;
      }
      if (i < len && (rawJson[i] === 'e' || rawJson[i] === 'E')) {
        isFloat = true;
        i += 1;
        if (i < len && (rawJson[i] === '+' || rawJson[i] === '-')) i += 1;
        while (i < len && rawJson[i]! >= '0' && rawJson[i]! <= '9') i += 1;
      }
      const token = rawJson.slice(start, i);
      if (token === '-0' || (isFloat && Object.is(Number(token), -0))) {
        throw new Error('INVALID_CANONICAL_NUMBER: Negative zero is not canonical JSON');
      }
      if (!isFloat) {
        const bi = BigInt(token);
        if (bi < SAFE_INT_MIN_BI || bi > SAFE_INT_MAX_BI) {
          throw new Error('INVALID_CANONICAL_NUMBER: Integer result exceeds JavaScript safe range (use str(...) for 64-bit integers)');
        }
      } else {
        const num = Number(token);
        if (!Number.isFinite(num) || Math.abs(num) > Number.MAX_SAFE_INTEGER) {
          throw new Error('INVALID_CANONICAL_NUMBER: Numeric result exceeds safe canonical range');
        }
      }
      continue;
    }
    i += 1;
  }
}

function wrapExports(wasm: KernelExports, onTrap: () => void): BrowserWasmKernel {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let poisoned = false;

  function invoke<T>(fn: () => T): T {
    if (poisoned) throw new Error('Kernel instance trapped');
    try {
      return fn();
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        poisoned = true;
        onTrap();
      }
      throw error;
    }
  }

  function call<T>(operation: Operation, input: unknown): T {
    const json = JSON.stringify(input);
    if (!json || json.length > MAX_WASM_INPUT_BYTES) {
      throw new Error('Kernel preview input exceeds size limit');
    }
    const bytes = encoder.encode(json);
    if (bytes.length > MAX_WASM_INPUT_BYTES) {
      throw new Error('Kernel preview input exceeds byte limit');
    }
    const ptr = invoke(() => wasm.alloc(bytes.length)) >>> 0;
    if (!ptr) throw new Error('Unable to allocate kernel memory');
    try {
      new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
      const packed = BigInt.asUintN(64, invoke(() => wasm[operation](ptr, bytes.length)));
      const out = Number(packed >> 32n);
      const len = Number(packed & 0xffffffffn);
      if (!out) throw new Error('Unable to allocate kernel output');
      try {
        const view = new Uint8Array(wasm.memory.buffer, out, len);
        const decodedText = decoder.decode(view);
        const result = JSON.parse(decodedText) as KernelEnvelope<T>;
        if (!result.ok) throw new Error(result.error.message || result.error.code);
        if (operation === 'eval_expr_json') {
          assertJsonNumbersSafe(decodedText);
        }
        return result.value;
      } finally {
        invoke(() => wasm.dealloc(out, len));
      }
    } finally {
      if (!poisoned) invoke(() => wasm.dealloc(ptr, bytes.length));
    }
  }

  return {
    evaluateExpr: (expr, context) => call('eval_expr_json', { expr, context }),
    evaluateFilter: (filter, context) => call<boolean>('eval_filter_json', { filter, context }),
    validateFlow: flow => call('validate_flow_json', flow),
  };
}

export async function loadBrowserWasmKernel(
  source: string | BufferSource = '/api/kernel-wasm',
  options: { expectedSha256?: string } = {},
): Promise<BrowserWasmKernel | null> {
  if (options.expectedSha256 !== undefined && !/^[0-9a-f]{64}$/i.test(options.expectedSha256)) {
    return null;
  }
  if (typeof source !== 'string') {
    try {
      const bytes = source instanceof ArrayBuffer
        ? new Uint8Array(source)
        : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
      if (options.expectedSha256) {
        const actual = await sha256HexBytes(bytes);
        if (!actual || actual !== options.expectedSha256.toLowerCase()) return null;
      }
      const { instance } = await WebAssembly.instantiate(source);
      return wrapExports(instance.exports as unknown as KernelExports, () => {});
    } catch {
      return null;
    }
  }
  if (cachedInstance) {
    if (options.expectedSha256 && cachedSha256 !== options.expectedSha256.toLowerCase()) {
      return null;
    }
    return cachedInstance;
  }
  if (cachedPromise) {
    const loaded = await cachedPromise;
    if (!loaded) return null;
    if (options.expectedSha256 && cachedSha256 !== options.expectedSha256.toLowerCase()) {
      return null;
    }
    return loaded;
  }

  const gen = ++kernelGeneration;
  let pending: Promise<BrowserWasmKernel | null> | null = null;
  pending = (async () => {
    try {
      if (typeof globalThis.fetch !== 'function' || typeof WebAssembly === 'undefined') return null;
      const response = await globalThis.fetch(source, { headers: { Accept: 'application/wasm' } });
      if (!response.ok) {
        if (cachedPromise === pending) cachedPromise = null;
        scheduleTransientRetry();
        return null;
      }
      const buffer = await response.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const actualHash = await sha256HexBytes(bytes);
      const expectedHash = options.expectedSha256 ?? response.headers.get('x-kernel-wasm-sha256')?.trim();
      if (expectedHash && /^[0-9a-f]{64}$/i.test(expectedHash)) {
        if (!actualHash || actualHash !== expectedHash.toLowerCase()) {
          if (cachedPromise === pending) cachedPromise = null;
          return null;
        }
      }
      const { instance } = await WebAssembly.instantiate(buffer);
      const wrapped = wrapExports(instance.exports as unknown as KernelExports, () => {
        if (cachedInstance === wrapped) {
          cachedInstance = null;
          cachedSha256 = null;
        }
        if (cachedPromise === pending) cachedPromise = null;
        notifyKernelSubscribers();
      });
      if (gen === kernelGeneration) {
        cachedInstance = wrapped;
        cachedSha256 = actualHash;
        notifyKernelSubscribers();
      }
      return wrapped;
    } catch {
      if (cachedPromise === pending) cachedPromise = null;
      scheduleTransientRetry();
      return null;
    }
  })();
  cachedPromise = pending;
  return pending;
}

export function resetBrowserWasmKernelForTests(): void {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  kernelGeneration += 1;
  cachedPromise = null;
  cachedInstance = null;
  cachedSha256 = null;
  notifyKernelSubscribers();
}

export function useBrowserWasmKernel(): { kernel: BrowserWasmKernel | null; engine: PreviewEngine } {
  const [kernel, setKernel] = useState<BrowserWasmKernel | null>(() => cachedInstance);

  useEffect(() => {
    let mounted = true;
    const sync = () => {
      if (!mounted) return;
      if (cachedInstance) {
        setKernel(cachedInstance);
      } else {
        setKernel(null);
        void loadBrowserWasmKernel().then(loaded => {
          if (mounted && loaded) setKernel(loaded);
        });
      }
    };
    kernelSubscribers.add(sync);
    sync();
    return () => {
      mounted = false;
      kernelSubscribers.delete(sync);
    };
  }, []);

  return { kernel, engine: kernel ? 'wasm' : 'ts' };
}

function sampleFromSchema(schema: unknown, depth = 0): unknown {
  if (!schema || typeof schema !== 'object' || depth > 5) return undefined;
  const obj = schema as {
    type?: string;
    default?: unknown;
    enum?: unknown[];
    properties?: Record<string, unknown>;
    items?: unknown;
  };
  if (obj.default !== undefined) return structuredClone(obj.default);
  if (Array.isArray(obj.enum) && obj.enum.length > 0) return structuredClone(obj.enum[0]);
  if (obj.type === 'boolean') return true;
  if (obj.type === 'integer' || obj.type === 'number') return 1;
  if (obj.type === 'string') return 'sample';
  if (obj.type === 'array') {
    const item = sampleFromSchema(obj.items, depth + 1);
    return item === undefined ? [] : [item];
  }
  if (obj.type === 'object' || obj.properties) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(obj.properties ?? {})) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
      out[key] = sampleFromSchema(child, depth + 1);
    }
    return out;
  }
  return undefined;
}

export function buildHoldUntilPreviewPayload(
  node: StudioNode,
  triggerPayload: unknown,
  options: {
    context?: Record<string, unknown>;
    pinData?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  const eventName = typeof node.eventName === 'string' && node.eventName.trim()
    ? node.eventName.trim()
    : 'event';
  let correlationKey: string | null = null;
  if (typeof node.correlationKey === 'string' && node.correlationKey.trim()) {
    correlationKey = node.correlationKey.trim();
  } else if (
    node.correlationKey !== null &&
    typeof node.correlationKey === 'object' &&
    !Array.isArray(node.correlationKey) &&
    typeof (node.correlationKey as Record<string, unknown>).$expr === 'string' &&
    options.context
  ) {
    try {
      const evaluated = evaluateKernelExpr(String((node.correlationKey as Record<string, unknown>).$expr), options.context);
      if (typeof evaluated === 'string' && evaluated.trim()) correlationKey = evaluated.trim();
    } catch {
      correlationKey = null;
    }
  }
  const pinnedEvent =
    options.pinData && Object.hasOwn(options.pinData, node.id)
      ? options.pinData[node.id]
      : undefined;
  let effectiveEventName = eventName;
  let effectiveCorrelationKey = correlationKey;
  let effectivePayload = pinnedEvent !== undefined ? pinnedEvent : triggerPayload;
  if (
    pinnedEvent !== null &&
    typeof pinnedEvent === 'object' &&
    !Array.isArray(pinnedEvent) &&
    typeof (pinnedEvent as Record<string, unknown>).matched === 'boolean' &&
    Object.hasOwn(pinnedEvent as Record<string, unknown>, 'payload')
  ) {
    const envelope = pinnedEvent as Record<string, unknown>;
    effectivePayload = envelope.payload;
    if (typeof envelope.eventName === 'string' && envelope.eventName.trim()) {
      effectiveEventName = envelope.eventName.trim();
    } else if (typeof envelope.event_name === 'string' && envelope.event_name.trim()) {
      effectiveEventName = envelope.event_name.trim();
    }
    if (typeof envelope.correlationKey === 'string' && envelope.correlationKey.trim()) {
      effectiveCorrelationKey = envelope.correlationKey.trim();
    } else if (typeof envelope.correlation_key === 'string' && envelope.correlation_key.trim()) {
      effectiveCorrelationKey = envelope.correlation_key.trim();
    }
  }
  const basePayload =
    effectivePayload !== null && typeof effectivePayload === 'object' && !Array.isArray(effectivePayload)
      ? structuredClone(effectivePayload as Record<string, unknown>)
      : {};
  const normalizedPayload = effectivePayload === undefined ? {} : structuredClone(effectivePayload);
  return {
    ...basePayload,
    payload: normalizedPayload,
    event: {
      event_name: effectiveEventName,
      correlation_key: effectiveCorrelationKey,
      payload: effectivePayload === undefined ? {} : structuredClone(effectivePayload),
    },
    event_name: effectiveEventName,
    eventName: effectiveEventName,
    correlation_key: effectiveCorrelationKey,
    correlationKey: effectiveCorrelationKey,
  };
}

export function buildPreviewContext(
  flow: StudioFlow,
  nodeId: string,
  manifests: readonly ExtensionManifest[],
  runSteps: readonly StudioRunStep[] = [],
  connectTools: readonly PinnedConnectToolDescriptor[] = [],
  observedSchemas?: StudioObservedSchemas | null,
): PreviewContextBundle {
  const ancestors = upstreamIds(flow, nodeId);
  const sources: Record<string, 'pinned' | 'recorded' | 'schema'> = {};

  let triggerPayload: unknown = {};
  if (Object.hasOwn(flow.pinData ?? {}, flow.trigger.id)) {
    triggerPayload = structuredClone(flow.pinData![flow.trigger.id]);
    if (
      flow.trigger.type === 'webhook' &&
      typeof flow.trigger.provider === 'string' &&
      triggerPayload &&
      typeof triggerPayload === 'object' &&
      !Array.isArray(triggerPayload) &&
      Object.hasOwn(triggerPayload, 'deliveryId')
    ) {
      const providerMeta = getWebhookProvider(flow.trigger.provider);
      if (providerMeta && !providerMeta.supportsDeliveryId) {
        delete (triggerPayload as Record<string, unknown>).deliveryId;
      }
    }
    sources[flow.trigger.id] = 'pinned';
  } else if (flow.trigger.type === 'connections_event') {
    let propsSample: unknown = {};
    for (const manifest of manifests) {
      const match = (manifest.triggers ?? []).find(t => t.eventName === flow.trigger.eventName);
      if (match) {
        propsSample = structuredClone(match.samplePayload);
        break;
      }
    }
    triggerPayload = {
      event_id: 'evt_preview_001',
      occurred_at: '2026-01-01T00:00:00Z',
      person_id: 'per_preview_001',
      properties: propsSample,
    };
    sources[flow.trigger.id] = 'schema';
  } else if (flow.trigger.type === 'webhook') {
    const providerMeta = typeof flow.trigger.provider === 'string' ? getWebhookProvider(flow.trigger.provider) : undefined;
    triggerPayload = providerMeta
      ? buildWebhookProviderSampleEnvelope(providerMeta)
      : { body: {}, headers: {}, query: {} };
    sources[flow.trigger.id] = 'schema';
  } else {
    triggerPayload = {};
    sources[flow.trigger.id] = 'schema';
  }

  const steps: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const node of flow.nodes) {
    if (!ancestors.has(node.id)) continue;
    if (['__proto__', 'constructor', 'prototype'].includes(node.id)) continue;
    if (
      isNodePinEligible(node, flow, {
        suppressedPinNodeIds: observedSchemas?.suppressedPinNodeIds,
      })
    ) {
      steps[node.id] = { output: structuredClone(flow.pinData![node.id]) };
      sources[node.id] = 'pinned';
      continue;
    }
    let latestRecorded: StudioRunStep | undefined;
    for (const step of runSteps) {
      if (
        step.nodeId !== node.id ||
        step.usedPinData ||
        step.skippedWrite ||
        step.status === 'skipped' ||
        (step.output &&
          typeof step.output === 'object' &&
          !Array.isArray(step.output) &&
          (step.output as Record<string, unknown>).dryRun === true &&
          (step.output as Record<string, unknown>).simulated === true)
      ) {
        continue;
      }
      if (!latestRecorded || (step.attempt ?? 1) >= (latestRecorded.attempt ?? 1)) {
        latestRecorded = step;
      }
    }
    if (latestRecorded && isEligibleRecordedStep(latestRecorded)) {
      steps[node.id] = { output: structuredClone(latestRecorded.output) };
      sources[node.id] = 'recorded';
      continue;
    }
    if (node.type === 'approval') {
      steps[node.id] = {
        output: {
          decision: 'approved',
          actionId: 'act_preview_001',
          receiptId: 'rcpt_preview_001',
          warrant: { actionId: 'act_preview_001', warrantId: 'war_preview_001' },
        },
      };
      sources[node.id] = 'schema';
      continue;
    }
    if (node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity') {
      const resolvedOutput =
        typeof node.tool === 'string'
          ? resolveStudioToolOutputSchema(
              node.tool,
              manifests,
              connectTools,
              typeof node.schemaHash === 'string' ? node.schemaHash : undefined,
            )
          : undefined;
      if (resolvedOutput) {
        steps[node.id] = { output: sampleFromSchema(resolvedOutput) ?? {} };
        sources[node.id] = 'schema';
      }
    } else if (node.type === 'agent' || node.type === 'llm') {
      const nestedLlm =
        node.llm && typeof node.llm === 'object' && !Array.isArray(node.llm)
          ? (node.llm as Record<string, unknown>)
          : undefined;
      const outSchema = node.outputSchema ?? nestedLlm?.responseSchema ?? nestedLlm?.outputSchema;
      if (outSchema) {
        steps[node.id] = { output: sampleFromSchema(outSchema) ?? {} };
        sources[node.id] = 'schema';
      }
    }
  }

  return {
    context: { trigger: triggerPayload, steps, vars: {}, loop: {} },
    triggerPayload,
    sources,
  };
}

export function formatPreviewValue(value: unknown, maxChars = 140): string {
  if (value === undefined) return 'null';
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 3)}...`;
}

export function describeValueType(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

export function previewExpression(
  expr: string,
  context: Record<string, unknown>,
  allowedIds: Iterable<string>,
  kernel?: BrowserWasmKernel | null,
): ExpressionPreviewResult {
  const engine: PreviewEngine = kernel ? 'wasm' : 'ts';
  const staticCheck = validateExpressionPreview(expr, allowedIds);
  if (!staticCheck.ok) {
    return { ok: false, error: staticCheck.error ?? 'Invalid expression', engine };
  }
  try {
    const value = kernel ? kernel.evaluateExpr(expr, context) : evaluateKernelExpr(expr, context);
    return {
      ok: true,
      value,
      valueType: describeValueType(value),
      formatted: formatPreviewValue(value),
      engine,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unable to evaluate expression',
      engine,
    };
  }
}

export function previewFilter(
  filter: unknown,
  context: unknown,
  kernel?: BrowserWasmKernel | null,
): FilterPreviewResult {
  const engine: PreviewEngine = kernel ? 'wasm' : 'ts';
  const valid = validateKernelFilter(filter);
  if (!valid.ok) {
    return { ok: false, error: valid.error, engine };
  }
  try {
    const matched = kernel ? kernel.evaluateFilter(filter, context) : evaluateKernelFilter(filter, context);
    return { ok: true, matched: Boolean(matched), engine };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unable to evaluate filter',
      engine,
    };
  }
}
