import { stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type {
  DryRunSimulationResult,
  ToolSchemaPinDescriptor,
} from '@archwayai/flows-config';
import {
  getPlaygroundEvaluationTimeoutMs,
  PlaygroundEvaluationTimeoutError,
  registerPlaygroundTestResetHook,
} from './playground-route-guard';
import {
  MAX_PLAYGROUND_DECODED_SOURCE_BYTES,
  MAX_PLAYGROUND_TRIGGER_BYTES,
  type PlaygroundAssessmentStatus,
  type PlaygroundBlockerItem,
  type PlaygroundDetectedFormat,
  type PlaygroundEvaluationResponse,
  type PlaygroundFormat,
  type PlaygroundMigrationWarning,
  type PlaygroundValidationSummary,
} from './playground-samples';

export const PLAYGROUND_WORKER_RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 128,
  maxYoungGenerationSizeMb: 32,
} as const;

export interface PlaygroundWorkerEvaluateRequest {
  readonly format?: PlaygroundFormat;
  readonly source?: string;
  readonly sourceBase64?: string;
  readonly sourceBytes?: Uint8Array;
  readonly triggerInputJson?: string;
  readonly pinData?: Readonly<Record<string, unknown>>;
  readonly ignorePins?: boolean;
}

export interface PlaygroundWorkerErrorResult {
  readonly kind: 'error';
  readonly httpStatus: number;
  readonly body: PlaygroundEvaluationResponse;
}

export interface PlaygroundWorkerSuccessResult {
  readonly kind: 'ok';
  readonly detectedFormat: PlaygroundDetectedFormat;
  readonly sourceName: string;
  readonly importOk: boolean;
  readonly definition: Record<string, unknown>;
  readonly effectiveDefinition: Record<string, unknown>;
  readonly triggerPayload: unknown;
  readonly strippedCredentials: number;
  readonly translatedExpressions: number;
  readonly rawWarnings: readonly PlaygroundMigrationWarning[];
  readonly importAssessmentPlaceholders: number;
  readonly importAssessmentManualReview: number;
  readonly importAssessmentBlocked: boolean;
  readonly importAssessmentTotalSteps: number;
  readonly importAssessmentTranslatedSteps: number;
  readonly importAssessmentManualReviewSteps: number;
  readonly importAssessmentUnsupportedSteps: number;
  readonly mappedTargetNodeIds: readonly string[];
  readonly importAssessmentStatus: PlaygroundAssessmentStatus;
  readonly validation: PlaygroundValidationSummary;
  readonly blockers: readonly PlaygroundBlockerItem[];
  readonly simResult: DryRunSimulationResult;
}

export type PlaygroundWorkerCoreResult =
  | PlaygroundWorkerErrorResult
  | PlaygroundWorkerSuccessResult;

export class PlaygroundWorkerExecutionError extends Error {
  readonly resourceLimitExceeded: boolean;

  constructor(message: string, resourceLimitExceeded = false) {
    super(message);
    this.name = 'PlaygroundWorkerExecutionError';
    this.resourceLimitExceeded = resourceLimitExceeded;
  }
}

let cachedConfigModuleUrl: string | null = null;
let testWorkerScriptOverride: string | null = null;

export function setPlaygroundWorkerScriptOverrideForTest(script: string | null): void {
  testWorkerScriptOverride = script;
}

registerPlaygroundTestResetHook(() => {
  testWorkerScriptOverride = null;
});

async function resolveConfigModuleUrl(): Promise<string> {
  if (cachedConfigModuleUrl) return cachedConfigModuleUrl;
  const cwd = process.cwd();
  const candidates = [
    path.resolve(cwd, '../../packages/config/dist/index.js'),
    path.resolve(cwd, 'packages/config/dist/index.js'),
    path.resolve(cwd, 'node_modules/@archwayai/flows-config/dist/index.js'),
  ];
  for (const candidate of candidates) {
    try {
      await stat(candidate);
      cachedConfigModuleUrl = pathToFileURL(candidate).href;
      return cachedConfigModuleUrl;
    } catch {
      continue;
    }
  }
  cachedConfigModuleUrl = '@archwayai/flows-config';
  return cachedConfigModuleUrl;
}

/**
 * Static ESM script executed inside an isolated Node.js worker_threads Worker with V8 heap
 * resource limits and hard worker.terminate() timeout enforcement. Untrusted workflow inputs
 * are NEVER interpolated into this source string; they cross strictly as structured-cloned
 * workerData payloads.
 */
export const PLAYGROUND_EVALUATION_WORKER_SCRIPT = `
import { parentPort, workerData } from 'node:worker_threads';

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_WASM_INPUT_BYTES = 2 * 1024 * 1024;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function utf8ByteLength(value) {
  return UTF8_ENCODER.encode(value).byteLength;
}

function containsForbiddenKey(value, depth = 0) {
  if (depth > 32 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(item => containsForbiddenKey(item, depth + 1));
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (containsForbiddenKey(child, depth + 1)) return true;
  }
  return false;
}

function makeErrorResult(httpStatus, errorCode, error, extra) {
  return {
    kind: 'error',
    httpStatus,
    body: {
      ok: false,
      errorCode,
      error,
      ...(extra && extra.detectedFormat ? { detectedFormat: extra.detectedFormat } : {}),
      executedExternalWrites: 0,
      liveProviderVerified: false,
      secretFindings: (extra && extra.secretFindings) || [],
    },
  };
}

function decodeBase64Strict(raw, maxDecodedBytes) {
  const cleaned = raw.replace(/\\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    return { ok: false, reason: 'invalid' };
  }
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const decodedByteLength = (cleaned.length / 4) * 3 - padding;
  if (decodedByteLength > maxDecodedBytes) {
    return { ok: false, reason: 'too_large' };
  }
  const buf = Buffer.from(cleaned, 'base64');
  return { ok: true, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
}

function sanitizeSecretFindings(findings) {
  const seen = new Set();
  const out = [];
  for (const finding of findings) {
    const key = finding.path + '\\u0000' + finding.message;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path: finding.path, message: finding.message });
  }
  return out;
}

function tryExtractJsonObjectForDetection(sourceText, sourceBytes, parseJsonPreservingUnsafeIds) {
  if (sourceBytes) {
    const braceIdx = sourceBytes.indexOf(0x7b);
    if (braceIdx > 0) return undefined;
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

function detectPlaygroundFormat(input, parseJsonPreservingUnsafeIds, isN8nWorkflowDocument) {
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

  const parsed = tryExtractJsonObjectForDetection(
    input.source ?? null,
    input.sourceBytes,
    parseJsonPreservingUnsafeIds,
  );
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

function scanSourceForRawSecrets(
  sourceText,
  parsedJson,
  binaryPrefixBytes,
  scanRawSecrets,
  parseJsonPreservingUnsafeIds,
) {
  const collected = [];
  if (parsedJson !== undefined) {
    collected.push(...scanRawSecrets(parsedJson));
  }
  if (sourceText !== null) {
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

function normalizeTriggerPayloadForDefinition(definition, parsedTrigger) {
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

async function runWasmFlowValidation(definition, wasmModule) {
  const unavailable = {
    available: false,
    valid: null,
    errorCount: 0,
    warningCount: 0,
    errors: [],
    warnings: [],
  };
  if (!wasmModule) return unavailable;
  try {
    const instance = await WebAssembly.instantiate(wasmModule, {});
    const exports = instance.exports;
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
    let responseText;
    try {
      const slice = new Uint8Array(exports.memory.buffer, outPtr, outLen);
      responseText = UTF8_DECODER.decode(slice);
    } finally {
      exports.dealloc(outPtr, outLen);
    }

    const envelope = JSON.parse(responseText);
    if (!envelope || envelope.ok !== true || !isRecord(envelope.value)) {
      const errCode =
        envelope && 'error' in envelope && isRecord(envelope.error) && typeof envelope.error.code === 'string'
          ? envelope.error.code
          : 'WASM_VALIDATION_ERROR';
      const errMsg =
        envelope && 'error' in envelope && isRecord(envelope.error) && typeof envelope.error.message === 'string'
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

    const normalizeIssues = rawList => {
      if (!Array.isArray(rawList)) return [];
      const out = [];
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

async function main() {
  const {
    configModuleUrl,
    wasmModule,
    catalogByName,
    request,
    maxDecodedSourceBytes,
    maxTriggerBytes,
  } = workerData;

  const configMod = await import(configModuleUrl);
  const {
    findUnresolvedMigrationBlockers,
    importN8nWorkflow,
    importShopifyFlow,
    isN8nWorkflowDocument,
    parseJsonPreservingUnsafeIds,
    PureTsFlowValidator,
    scanRawSecrets,
    simulateFlowDryRun,
    validateFlowDefinition,
  } = configMod;

  const format = request.format ?? 'auto';
  if (format !== 'auto' && format !== 'shopify_flow' && format !== 'n8n') {
    parentPort.postMessage(
      makeErrorResult(400, 'INVALID_FORMAT', 'Format must be "auto", "shopify_flow", or "n8n".'),
    );
    return;
  }

  let sourceBytes = request.sourceBytes;
  if (!sourceBytes && typeof request.sourceBase64 === 'string' && request.sourceBase64.trim().length > 0) {
    const decoded = decodeBase64Strict(request.sourceBase64, maxDecodedSourceBytes);
    if (!decoded.ok) {
      if (decoded.reason === 'too_large') {
        parentPort.postMessage(
          makeErrorResult(
            413,
            'PAYLOAD_TOO_LARGE',
            'Decoded workflow source exceeds the 512 KiB playground limit.',
          ),
        );
        return;
      }
      parentPort.postMessage(
        makeErrorResult(400, 'INVALID_REQUEST', 'Encoded workflow file is not valid base64.'),
      );
      return;
    }
    sourceBytes = decoded.bytes;
  }

  const rawSource = typeof request.source === 'string' ? request.source : '';
  const hasSourceBytes = sourceBytes !== undefined && sourceBytes.byteLength > 0;
  const hasSourceText = rawSource.trim().length > 0;
  if (!hasSourceBytes && !hasSourceText) {
    parentPort.postMessage(
      makeErrorResult(
        400,
        'EMPTY_SOURCE',
        'Paste or drop a Shopify Flow (.flow) or n8n (.json) workflow to evaluate.',
      ),
    );
    return;
  }

  const sourceByteSize = hasSourceBytes ? sourceBytes.byteLength : utf8ByteLength(rawSource);
  const triggerText = typeof request.triggerInputJson === 'string' ? request.triggerInputJson : '';
  const triggerByteSize = utf8ByteLength(triggerText);

  if (sourceByteSize > maxDecodedSourceBytes) {
    parentPort.postMessage(
      makeErrorResult(
        413,
        'PAYLOAD_TOO_LARGE',
        'Decoded workflow source exceeds the 512 KiB playground limit.',
      ),
    );
    return;
  }
  if (triggerByteSize > maxTriggerBytes) {
    parentPort.postMessage(
      makeErrorResult(
        413,
        'PAYLOAD_TOO_LARGE',
        'Trigger input JSON exceeds the 128 KiB playground limit.',
      ),
    );
    return;
  }

  const detectedFormat =
    format === 'auto'
      ? detectPlaygroundFormat(
          hasSourceBytes ? { sourceBytes } : { source: rawSource },
          parseJsonPreservingUnsafeIds,
          isN8nWorkflowDocument,
        )
      : format;

  let parsedTrigger = undefined;
  if (triggerText.trim().length > 0) {
    const rawTriggerSecrets = sanitizeSecretFindings(scanRawSecrets(triggerText));
    if (rawTriggerSecrets.length > 0) {
      parentPort.postMessage(
        makeErrorResult(
          400,
          'RAW_SECRET_DETECTED',
          'Trigger payload contains a raw secret literal. Remove secrets or replace them with placeholder test data before simulating.',
          { detectedFormat, secretFindings: rawTriggerSecrets },
        ),
      );
      return;
    }
    try {
      parsedTrigger = parseJsonPreservingUnsafeIds(triggerText);
    } catch (error) {
      parentPort.postMessage(
        makeErrorResult(
          400,
          'INVALID_TRIGGER_JSON',
          'Trigger JSON is invalid: ' + (error instanceof Error ? error.message : 'Unable to parse JSON.'),
          { detectedFormat },
        ),
      );
      return;
    }
    if (containsForbiddenKey(parsedTrigger)) {
      parentPort.postMessage(
        makeErrorResult(
          400,
          'INVALID_TRIGGER_JSON',
          'Trigger JSON contains a forbidden property key (__proto__, prototype, or constructor).',
          { detectedFormat },
        ),
      );
      return;
    }
    const parsedTriggerSecrets = sanitizeSecretFindings(scanRawSecrets(parsedTrigger));
    if (parsedTriggerSecrets.length > 0) {
      parentPort.postMessage(
        makeErrorResult(
          400,
          'RAW_SECRET_DETECTED',
          'Trigger payload contains a raw secret literal. Remove secrets before simulating.',
          { detectedFormat, secretFindings: parsedTriggerSecrets },
        ),
      );
      return;
    }
  }

  let validatedPinData;
  if (request.pinData !== undefined) {
    if (!isRecord(request.pinData) || containsForbiddenKey(request.pinData)) {
      parentPort.postMessage(
        makeErrorResult(400, 'INVALID_REQUEST', 'Field "pinData" must be a safe JSON object.', {
          detectedFormat,
        }),
      );
      return;
    }
    const pinSecrets = sanitizeSecretFindings(scanRawSecrets(request.pinData));
    if (pinSecrets.length > 0) {
      parentPort.postMessage(
        makeErrorResult(
          400,
          'RAW_SECRET_DETECTED',
          'Pinned fixture data contains raw secret literal(s). Remove secrets before simulating.',
          { detectedFormat, secretFindings: pinSecrets },
        ),
      );
      return;
    }
    validatedPinData = { ...request.pinData };
  }

  const parsedForPreScan = tryExtractJsonObjectForDetection(
    hasSourceBytes ? null : rawSource,
    hasSourceBytes ? sourceBytes : undefined,
    parseJsonPreservingUnsafeIds,
  );
  if (parsedForPreScan !== undefined && containsForbiddenKey(parsedForPreScan)) {
    parentPort.postMessage(
      makeErrorResult(
        400,
        'INVALID_REQUEST',
        'Workflow document contains a forbidden property key (__proto__, prototype, or constructor).',
        { detectedFormat },
      ),
    );
    return;
  }
  const inputSecretFindings = scanSourceForRawSecrets(
    hasSourceBytes ? null : rawSource,
    parsedForPreScan,
    hasSourceBytes ? sourceBytes : undefined,
    scanRawSecrets,
    parseJsonPreservingUnsafeIds,
  );
  if (inputSecretFindings.length > 0) {
    parentPort.postMessage(
      makeErrorResult(
        400,
        'RAW_SECRET_DETECTED',
        'Workflow input contains raw secret literal(s). Archway Flows never stores credentials inline; strip secrets and use Connect profiles or $secretRef instead.',
        { detectedFormat, secretFindings: inputSecretFindings },
      ),
    );
    return;
  }

  const schemaMap = new Map(Object.entries(catalogByName));
  const shopifyList = Object.values(catalogByName);

  let importOk = false;
  let sourceName = '';
  let definition = null;
  let strippedCredentials = 0;
  let translatedExpressions = 0;
  let rawWarnings = [];
  let importAssessmentPlaceholders = 0;
  let importAssessmentManualReview = 0;
  let importAssessmentBlocked = false;
  let importAssessmentTotalSteps = 0;
  let importAssessmentTranslatedSteps = 0;
  let importAssessmentManualReviewSteps = 0;
  let importAssessmentUnsupportedSteps = 0;
  const mappedTargetNodeIds = new Set();
  let importAssessmentStatus = 'ready';

  try {
    if (detectedFormat === 'shopify_flow') {
      const shopifyInput = hasSourceBytes ? sourceBytes : rawSource;
      const res = importShopifyFlow(shopifyInput, {
        toolDescriptors: shopifyList,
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
      let parsedN8n;
      if (parsedForPreScan !== undefined) {
        parsedN8n = parsedForPreScan;
      } else {
        const text = hasSourceBytes ? UTF8_DECODER.decode(sourceBytes) : rawSource;
        parsedN8n = parseJsonPreservingUnsafeIds(text);
      }
      if (!isRecord(parsedN8n) || !Array.isArray(parsedN8n.nodes)) {
        parentPort.postMessage(
          makeErrorResult(
            400,
            'IMPORT_FAILED',
            'Expected an n8n workflow JSON object with a nodes array.',
            { detectedFormat },
          ),
        );
        return;
      }
      const res = importN8nWorkflow(parsedN8n, {
        toolDescriptors: catalogByName,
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
    parentPort.postMessage(
      makeErrorResult(
        400,
        'IMPORT_FAILED',
        error instanceof Error ? error.message : 'Unable to parse or translate this workflow.',
        { detectedFormat },
      ),
    );
    return;
  }

  if (!definition || !isRecord(definition)) {
    parentPort.postMessage(
      makeErrorResult(400, 'IMPORT_FAILED', 'Importer did not produce a workflow definition.', {
        detectedFormat,
      }),
    );
    return;
  }

  const existingPinData = isRecord(definition.pinData) ? definition.pinData : undefined;
  const effectiveDefinition =
    validatedPinData !== undefined
      ? {
          ...definition,
          pinData: existingPinData ? { ...existingPinData, ...validatedPinData } : validatedPinData,
        }
      : definition;

  const defSecretFindings = sanitizeSecretFindings(scanRawSecrets(effectiveDefinition));
  if (defSecretFindings.length > 0) {
    parentPort.postMessage(
      makeErrorResult(
        400,
        'RAW_SECRET_DETECTED',
        'Translated workflow contained raw secret literal(s) and was rejected.',
        { detectedFormat, secretFindings: defSecretFindings },
      ),
    );
    return;
  }

  const profileSlug =
    isRecord(effectiveDefinition.tenant) && typeof effectiveDefinition.tenant.connectProfileSlug === 'string'
      ? effectiveDefinition.tenant.connectProfileSlug
      : 'default';
  const toolSchemasByProfile = new Map([
    [profileSlug, schemaMap],
    ['default', schemaMap],
  ]);

  const tsValidation = validateFlowDefinition(effectiveDefinition, {
    strict: true,
    toolSchemasByProfile,
  });
  const wasmValidation = await runWasmFlowValidation(effectiveDefinition, wasmModule);

  const tsErrors = tsValidation.findings.filter(f => f.severity === 'error');
  const tsWarnings = tsValidation.findings.filter(f => f.severity === 'warning');
  const validationOk =
    tsValidation.ok && (!wasmValidation.available || wasmValidation.valid === true);

  const validation = {
    ok: validationOk,
    errorCount: tsErrors.length + (wasmValidation.available ? wasmValidation.errorCount : 0),
    warningCount: tsWarnings.length + (wasmValidation.available ? wasmValidation.warningCount : 0),
    findings: tsValidation.findings,
    wasm: wasmValidation,
  };

  const blockers = findUnresolvedMigrationBlockers(effectiveDefinition).map(blocker => ({
    scope: blocker.scope,
    nodeId: blocker.nodeId,
    kind: blocker.kind,
    reasons: [...blocker.reasons],
  }));

  const triggerPayload = normalizeTriggerPayloadForDefinition(effectiveDefinition, parsedTrigger);
  const simValidator = new PureTsFlowValidator({
    strict: true,
    toolSchemasByProfile,
  });
  const simResult = await simulateFlowDryRun(effectiveDefinition, {
    validator: simValidator,
    ...(triggerPayload !== undefined ? { triggerPayload } : {}),
    ignorePins: request.ignorePins === true,
    strictKernelExpr: true,
    allowCodeExecution: false,
    disableDefaultCodeEvaluator: true,
  });

  parentPort.postMessage({
    kind: 'ok',
    detectedFormat,
    sourceName,
    importOk,
    definition,
    effectiveDefinition,
    triggerPayload,
    strippedCredentials,
    translatedExpressions,
    rawWarnings,
    importAssessmentPlaceholders,
    importAssessmentManualReview,
    importAssessmentBlocked,
    importAssessmentTotalSteps,
    importAssessmentTranslatedSteps,
    importAssessmentManualReviewSteps,
    importAssessmentUnsupportedSteps,
    mappedTargetNodeIds: [...mappedTargetNodeIds],
    importAssessmentStatus,
    validation,
    blockers,
    simResult,
  });
}

main().catch(error => {
  throw error;
});
`;

export interface RunPlaygroundCoreInWorkerOptions {
  readonly request: PlaygroundWorkerEvaluateRequest;
  readonly catalogByName: Readonly<Record<string, ToolSchemaPinDescriptor>>;
  readonly wasmModule: WebAssembly.Module | null;
  readonly timeoutMs?: number;
}

export async function runPlaygroundCoreInWorker(
  options: RunPlaygroundCoreInWorkerOptions,
): Promise<PlaygroundWorkerCoreResult> {
  const timeoutMs = options.timeoutMs ?? getPlaygroundEvaluationTimeoutMs();
  const configModuleUrl = await resolveConfigModuleUrl();
  const script = testWorkerScriptOverride ?? PLAYGROUND_EVALUATION_WORKER_SCRIPT;

  return new Promise<PlaygroundWorkerCoreResult>((resolve, reject) => {
    const worker = new Worker(script, {
      eval: true,
      workerData: {
        configModuleUrl,
        wasmModule: options.wasmModule,
        catalogByName: options.catalogByName,
        request: options.request,
        maxDecodedSourceBytes: MAX_PLAYGROUND_DECODED_SOURCE_BYTES,
        maxTriggerBytes: MAX_PLAYGROUND_TRIGGER_BYTES,
      },
      resourceLimits: { ...PLAYGROUND_WORKER_RESOURCE_LIMITS },
    });

    let settled = false;
    let terminationPromise: Promise<number> | null = null;
    const ensureTerminated = (): Promise<number> => {
      if (!terminationPromise) {
        terminationPromise = worker.terminate().catch(() => 0);
      }
      return terminationPromise;
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void ensureTerminated().finally(() => {
        reject(new PlaygroundEvaluationTimeoutError(timeoutMs));
      });
    }, timeoutMs);

    worker.once('message', (message: PlaygroundWorkerCoreResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void ensureTerminated().finally(() => {
        resolve(message);
      });
    });

    worker.once('error', (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const errCode =
        error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      const errMsg = error instanceof Error ? error.message : String(error);
      const resourceLimitExceeded =
        errCode === 'ERR_WORKER_OUT_OF_MEMORY' || /heap limit|out of memory/i.test(errMsg);
      void ensureTerminated().finally(() => {
        reject(
          new PlaygroundWorkerExecutionError(
            resourceLimitExceeded
              ? 'Playground evaluation exceeded isolated worker memory limits.'
              : `Playground worker failed: ${errMsg}`,
            resourceLimitExceeded,
          ),
        );
      });
    });

    worker.once('exit', (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new PlaygroundWorkerExecutionError(
          `Playground worker exited unexpectedly with code ${code}.`,
          false,
        ),
      );
    });
  });
}
