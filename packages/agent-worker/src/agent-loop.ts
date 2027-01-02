import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  AGENT_LOOP_EXECUTION_LIMITS,
  AGENT_LOOP_STOP_PHRASE_MAX_CODE_POINTS,
  canonicalDigest,
  canonicalizeJson,
  evaluateKernelFilter,
  isValidAgentModel,
  scanRawSecrets,
  sha256Hex,
  validFormInputSchema,
  validateKernelFilter,
} from '@archwayai/flows-config';
import {
  computeToolDigest,
  isObject,
  matchesJsonSchema,
  validateJsonSchema,
  type JsonSchema,
} from '@archwayai/flows-extensions';
import {
  assertNoSelfApprovalInArgs,
  isSelfApprovalForbidden,
  type AgentToolContext,
  type ConnectMcpToolDescriptor,
} from './connect-tools.js';
import {
  AgentError,
  chatCompletionsPrompt,
  type ModelMessage,
  type ModelToolCall,
  type ModelToolDefinition,
  type ModelTurnResponse,
} from './provider.js';
import { sanitizeTelemetryAttributes, type OtelAttributes, type OtelSpan } from './otel.js';
import { isFlowsShadowModeEnabled, type AgentWorkerDeps } from './runner.js';
import { assertSafeObject, raceAbort } from './util.js';

export const AGENT_LOOP_TRANSCRIPT_DOMAIN = 'archway.flows.agent-loop.transcript.v1';

export const AGENT_LOOP_ERROR_CODES = [
  'AGENT_LOOP_INVALID_REQUEST',
  'AGENT_LOOP_MAX_TURNS_EXCEEDED',
  'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED',
  'AGENT_LOOP_TIMEOUT_EXCEEDED',
  'AGENT_LOOP_CANCELLED',
  'AGENT_TOOL_LIMIT_EXCEEDED',
  'AGENT_TOOL_NOT_ALLOWED',
  'AGENT_TOOL_ERROR',
  'AGENT_MUTATION_FORBIDDEN',
  'AGENT_WARRANT_REQUIRED',
  'AGENT_WARRANT_MISMATCH',
  'AGENT_SELF_APPROVAL_BLOCKED',
  'AGENT_SECRET_LEAK_BLOCKED',
  'AGENT_OUTPUT_SCHEMA_INVALID',
  'AGENT_MODEL_ERROR',
] as const;

export type AgentLoopErrorCode = typeof AGENT_LOOP_ERROR_CODES[number];

export class AgentLoopError extends Error {
  constructor(readonly code: AgentLoopErrorCode, message: string) {
    super(message);
    this.name = 'AgentLoopError';
  }
}

export type AgentLoopMutationPolicy = 'read_only' | 'warrant_required';

export interface AgentLoopWarrant {
  actionId: string;
  warrantToken: string;
  orgId: string;
  tool: string;
  expiresAt: string;
  schemaHash: string;
  argsSha256: string;
}

export type AgentLoopStopCondition = string | Record<string, unknown>;

export interface AgentLoopRequest {
  mode: 'agent_loop';
  orgId: string;
  connectProfileSlug: string;
  instructions: string;
  input?: unknown;
  allowedTools: string[];
  maxTurns: number;
  maxTokens: number;
  timeoutMs: number;
  mutationPolicy?: AgentLoopMutationPolicy;
  resolvedWarrants?: Record<string, AgentLoopWarrant>;
  outputSchema?: JsonSchema;
  stopCondition?: AgentLoopStopCondition;
  model?: string;
  workflowId?: string;
  nodeId?: string;
  invocationId?: string;
  idempotencyKey?: string;
  temperature?: number;
  maxToolOutputBytes?: number;
}

export interface AgentLoopDeps extends AgentWorkerDeps {
  now?: () => number;
}

export interface AgentLoopRunOptions {
  signal?: AbortSignal;
}

export interface AgentLoopToolCallRecord {
  turn: number;
  tool: string;
  mutating: boolean;
  ok: boolean;
  argsSha256: string;
  errorCode?: AgentLoopErrorCode;
  warrantActionId?: string;
}

export interface AgentLoopTranscriptToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AgentLoopTranscriptEntry {
  turn: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string;
  toolCalls?: AgentLoopTranscriptToolCall[];
  toolCallId?: string;
  tool?: string;
  isError?: boolean;
  mutating?: true;
  redacted?: true;
  truncated?: true;
  contentSha256?: string;
}

export type AgentLoopResult =
  | {
      ok: true;
      status: 'completed';
      output: unknown;
      turnsUsed: number;
      totalTokens: number;
      toolCalls: AgentLoopToolCallRecord[];
      transcript: AgentLoopTranscriptEntry[];
      transcriptSha256: string;
      stopReason: 'final_output' | 'stop_condition';
      traceId: string;
    }
  | {
      ok: false;
      status: 'failed';
      code: AgentLoopErrorCode;
      message: string;
      turnsUsed: number;
      totalTokens: number;
      toolCalls: AgentLoopToolCallRecord[];
      transcript: AgentLoopTranscriptEntry[];
      transcriptSha256: string;
      completedActionIds: string[];
      uncertainActionIds: string[];
      traceId: string;
    };

interface PlannedToolCall {
  call: ModelToolCall;
  argsSha256: string;
}

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const ORG_ID_RE = /^[^\s\x00-\x1f\x7f]{1,128}$/;
const PROFILE_SLUG_RE = /^[a-z][a-z0-9_-]{1,62}$/;
const FINISH_REASONS: readonly string[] = ['stop', 'tool_calls', 'length'];
const MAX_TOOL_CALLS_PER_TURN = 16;
const MAX_TOTAL_TOOL_CALLS = 200;
const MAX_INSTRUCTION_CODE_POINTS = AGENT_LOOP_EXECUTION_LIMITS.maxInstructionCodePoints;
const CANONICAL_MAX_DEPTH = 64;
export const MIN_MAX_TOKENS = AGENT_LOOP_EXECUTION_LIMITS.minTokens;
const MESSAGE_FRAMING_TOKENS = 16;
const TOOL_FRAMING_TOKENS = 16;
const REQUEST_FRAMING_TOKENS = 64;
const MAX_INVOCATION_ID_LENGTH = 512;
export const MAX_EVIDENCE_BYTES = 1_500_000;
const MAX_TRANSCRIPT_RESULT_BYTES = 131_072;
const EVIDENCE_ENTRY_OVERHEAD_BYTES = 512;
const MAX_STOP_PHRASE_CODE_POINTS = AGENT_LOOP_STOP_PHRASE_MAX_CODE_POINTS;
const MAX_TOOL_RESULT_PROMPT_BYTES = 4096;
const TOOL_RESULT_TRUNCATION_MARKER = ' [truncated]';

const PROMPT_BYTES_PER_TOKEN = 4;

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

function boundPromptContent(content: string, maxJsonBytes: number): string {
  if (jsonBytes(content) <= maxJsonBytes) return content;
  const markerBytes = jsonBytes(TOOL_RESULT_TRUNCATION_MARKER) - 2;
  const marker = maxJsonBytes - 2 >= markerBytes ? TOOL_RESULT_TRUNCATION_MARKER : '';
  const budget = maxJsonBytes - 2 - (marker === '' ? 0 : markerBytes);
  let used = 0;
  let end = 0;
  for (const char of content) {
    const size = jsonBytes(char) - 2;
    if (used + size > budget) break;
    used += size;
    end += char.length;
  }
  return content.slice(0, end) + marker;
}

const isBoundedInteger = (value: unknown, min: number, max: number): boolean =>
  Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;

const isTokenCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

const digestArguments = (args: unknown): string => `sha256:${sha256Hex(canonicalizeJson(args))}`;

function digestsEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function deriveAgentLoopIdempotencyKey(idempotencyKey: string, tool: string, argsSha256: string): string {
  return `agent-loop:${sha256Hex(JSON.stringify(['agent_loop', idempotencyKey, tool, argsSha256]))}`;
}

function isValidWarrant(value: unknown, tool: string): value is AgentLoopWarrant {
  return (
    isObject(value) &&
    assertSafeObject(value) &&
    typeof value.actionId === 'string' &&
    value.actionId.length > 0 &&
    value.actionId.length <= 256 &&
    value.actionId.trim() === value.actionId &&
    typeof value.warrantToken === 'string' &&
    value.warrantToken.trim().length > 0 &&
    typeof value.orgId === 'string' &&
    value.orgId.length > 0 &&
    value.tool === tool &&
    typeof value.expiresAt === 'string' &&
    Number.isFinite(new Date(value.expiresAt).getTime()) &&
    typeof value.schemaHash === 'string' &&
    DIGEST_RE.test(value.schemaHash) &&
    typeof value.argsSha256 === 'string' &&
    DIGEST_RE.test(value.argsSha256)
  );
}

function warrantMatches(params: {
  warrant: AgentLoopWarrant;
  tool: string;
  argsSha256: string;
  descriptor: ConnectMcpToolDescriptor;
  orgId: string;
  nowMs: number;
}): boolean {
  const { warrant, tool, argsSha256, descriptor, orgId, nowMs } = params;
  if (warrant.orgId !== orgId || warrant.tool !== tool) return false;
  const expiresAt = new Date(warrant.expiresAt).getTime();
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) return false;
  let digest: string;
  try {
    digest = computeToolDigest(descriptor);
  } catch {
    return false;
  }
  return digestsEqual(digest, warrant.schemaHash) && digestsEqual(argsSha256, warrant.argsSha256);
}

function isMutatingTool(descriptor: ConnectMcpToolDescriptor): boolean {
  return descriptor.annotations?.readOnlyHint !== true || descriptor.annotations?.destructiveHint === true;
}

function exceedsKernelNumericBounds(value: unknown, depth = 0): boolean {
  if (depth > CANONICAL_MAX_DEPTH) return true;
  if (typeof value === 'number') {
    return !Number.isFinite(value) || Object.is(value, -0) || Math.abs(value) > Number.MAX_SAFE_INTEGER;
  }
  if (Array.isArray(value)) return value.some(item => exceedsKernelNumericBounds(item, depth + 1));
  if (isObject(value)) return Object.values(value).some(item => exceedsKernelNumericBounds(item, depth + 1));
  return false;
}

function parseToolCalls(value: unknown): PlannedToolCall[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_TOOL_CALLS_PER_TURN) {
    throw new AgentLoopError('AGENT_MODEL_ERROR', 'Model returned invalid tool calls');
  }
  const planned = value.map((entry: unknown): PlannedToolCall => {
    if (
      !isObject(entry) ||
      typeof entry.id !== 'string' ||
      entry.id.trim().length === 0 ||
      typeof entry.name !== 'string' ||
      entry.name.trim().length === 0 ||
      !isObject(entry.arguments) ||
      !assertSafeObject(entry.arguments)
    ) {
      throw new AgentLoopError('AGENT_MODEL_ERROR', 'Model returned an invalid tool call');
    }
    const args = entry.arguments;
    let argsSha256: string;
    try {
      argsSha256 = digestArguments(args);
    } catch {
      throw new AgentLoopError('AGENT_MODEL_ERROR', 'Model returned an invalid tool call');
    }
    if (exceedsKernelNumericBounds(args)) {
      throw new AgentLoopError('AGENT_MODEL_ERROR', 'Model returned a tool call number outside the canonical range');
    }
    return { call: { id: entry.id, name: entry.name, arguments: args }, argsSha256 };
  });
  if (new Set(planned.map(item => item.call.id)).size !== planned.length) {
    throw new AgentLoopError('AGENT_MODEL_ERROR', 'Model returned duplicate tool call ids');
  }
  return planned;
}

function canonicalizeInput(value: unknown): string {
  try {
    return canonicalizeJson(value ?? null);
  } catch {
    throw new AgentLoopError('AGENT_LOOP_INVALID_REQUEST', 'Invalid agent loop request');
  }
}

function filterReadsRoot(filter: Record<string, unknown>, root: string): boolean {
  if (Array.isArray(filter.children)) {
    return filter.children.some((child: unknown) => isObject(child) && filterReadsRoot(child, root));
  }
  if (isObject(filter.child)) return filterReadsRoot(filter.child, root);
  return typeof filter.path === 'string' && filter.path.split('.')[0] === root;
}

function redactEntry(entry: AgentLoopTranscriptEntry): AgentLoopTranscriptEntry {
  const minimal: AgentLoopTranscriptEntry = {
    turn: entry.turn,
    role: entry.role,
    content: '[REDACTED]',
    redacted: true,
  };
  const safe: AgentLoopTranscriptEntry = { ...minimal };
  if (typeof entry.toolCallId === 'string' && scanRawSecrets(entry.toolCallId).length === 0) {
    safe.toolCallId = entry.toolCallId;
  }
  if (typeof entry.tool === 'string' && scanRawSecrets(entry.tool).length === 0) {
    safe.tool = entry.tool;
  }
  if (entry.isError === true) safe.isError = true;
  if (entry.mutating === true) safe.mutating = true;
  return scanRawSecrets(safe).length === 0 ? safe : minimal;
}

function overflowEntry(entry: AgentLoopTranscriptEntry): AgentLoopTranscriptEntry {
  return { turn: entry.turn, role: entry.role, content: '', truncated: true };
}

export async function runAgentLoop(
  request: AgentLoopRequest,
  deps: AgentLoopDeps,
  options: AgentLoopRunOptions = {},
): Promise<AgentLoopResult> {
  const now = typeof deps?.now === 'function' ? deps.now : Date.now;
  const started = now();
  const traceId = randomBytes(16).toString('hex');
  const rootSpanId = randomBytes(8).toString('hex');
  const transcript: AgentLoopTranscriptEntry[] = [];
  const toolCalls: AgentLoopToolCallRecord[] = [];
  const spans: OtelSpan[] = [];
  const controller = new AbortController();
  const externalSignal = options?.signal instanceof AbortSignal ? options.signal : undefined;
  let cancelled = false;
  const cancel = (): void => {
    cancelled = true;
    controller.abort();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolvedModel = '';
  let turnsUsed = 0;
  let totalTokens = 0;
  let transcriptBytes = 0;
  let toolCallBytes = 0;
  let outputReserveBytes = 0;
  const completedActionIds = new Set<string>();
  const uncertainActionIds = new Set<string>();
  const markUncertain = (actionId: string | undefined): void => {
    if (actionId !== undefined && !completedActionIds.has(actionId)) uncertainActionIds.add(actionId);
  };
  const markSealedFailed = (actionId: string): void => {
    uncertainActionIds.delete(actionId);
  };
  const markCompleted = (actionId: string): void => {
    uncertainActionIds.delete(actionId);
    completedActionIds.add(actionId);
  };

  const nanos = (): string => (BigInt(Date.now()) * 1_000_000n).toString();
  const baseAttributes = (): OtelAttributes => ({
    'gen_ai.system': deps?.provider?.system ?? 'unknown',
    'gen_ai.request.model': resolvedModel,
    'archway.org_id': typeof request?.orgId === 'string' ? request.orgId : '',
    'archway.workflow_id': typeof request?.workflowId === 'string' ? request.workflowId : '',
    'archway.node_id': typeof request?.nodeId === 'string' ? request.nodeId : '',
    'archway.connect_profile_slug': typeof request?.connectProfileSlug === 'string' ? request.connectProfileSlug : '',
    'archway.agent_loop.turns': turnsUsed,
  });
  const rootSpan: OtelSpan = {
    traceId,
    spanId: rootSpanId,
    name: 'flows.agent_loop.run',
    startTimeUnixNano: nanos(),
    endTimeUnixNano: '',
    attributes: {},
    status: { code: 1 },
  };
  const childSpan = (name: string, attributes: OtelAttributes, kind: 1 | 3): OtelSpan => ({
    kind,
    traceId,
    spanId: randomBytes(8).toString('hex'),
    parentSpanId: rootSpanId,
    name,
    startTimeUnixNano: nanos(),
    endTimeUnixNano: '',
    attributes: sanitizeTelemetryAttributes({ ...baseAttributes(), ...attributes }),
  });

  const digestTranscript = (entries: readonly AgentLoopTranscriptEntry[]): string =>
    `sha256:${canonicalDigest(AGENT_LOOP_TRANSCRIPT_DOMAIN, entries)}`;

  const minimalFailure = (code: AgentLoopErrorCode, message: string): AgentLoopResult => ({
    ok: false,
    status: 'failed',
    code,
    message,
    turnsUsed,
    totalTokens,
    toolCalls: [],
    transcript: [],
    transcriptSha256: digestTranscript([]),
    completedActionIds: [...completedActionIds],
    uncertainActionIds: [...uncertainActionIds],
    traceId,
  });

  const sealed = (value: AgentLoopResult): AgentLoopResult =>
    scanRawSecrets(value).length === 0
      ? value
      : minimalFailure('AGENT_SECRET_LEAK_BLOCKED', 'Agent loop result contained a secret');

  const failure = (code: AgentLoopErrorCode, message: string): AgentLoopResult => {
    try {
      return sealed({
        ok: false,
        status: 'failed',
        code,
        message,
        turnsUsed,
        totalTokens,
        toolCalls,
        transcript,
        transcriptSha256: digestTranscript(transcript),
        completedActionIds: [...completedActionIds],
        uncertainActionIds: [...uncertainActionIds],
        traceId,
      });
    } catch {
      return minimalFailure(code, message);
    }
  };

  const completed = (output: unknown, stopReason: 'final_output' | 'stop_condition'): AgentLoopResult =>
    sealed({
      ok: true,
      status: 'completed',
      output,
      turnsUsed,
      totalTokens,
      toolCalls,
      transcript,
      transcriptSha256: digestTranscript(transcript),
      stopReason,
      traceId,
    });

  const evidenceBytes = (): number => transcriptBytes + toolCallBytes + outputReserveBytes;

  const record = (entry: AgentLoopTranscriptEntry, knownTainted = false): boolean => {
    const tainted = knownTainted || scanRawSecrets(entry).length > 0;
    const safe = tainted ? redactEntry(entry) : entry;
    const reserve = safe.role === 'assistant' ? jsonBytes(safe.content ?? null) : outputReserveBytes;
    const fits = transcriptBytes + toolCallBytes + jsonBytes(safe) + 1 + reserve <= MAX_EVIDENCE_BYTES;
    const stored = fits ? safe : overflowEntry(safe);
    transcript.push(stored);
    transcriptBytes += jsonBytes(stored) + 1;
    if (stored.role === 'assistant') outputReserveBytes = jsonBytes(stored.content ?? null);
    if (tainted) return true;
    if (!fits) {
      throw new AgentLoopError('AGENT_LOOP_TOKEN_BUDGET_EXCEEDED', 'Agent loop evidence budget exceeded');
    }
    return false;
  };

  const recordToolCall = (call: AgentLoopToolCallRecord): void => {
    toolCalls.push(call);
    toolCallBytes += jsonBytes(call) + 1;
  };

  const mapError = (error: unknown, fallback: AgentLoopErrorCode, message: string): AgentLoopError => {
    if (error instanceof AgentLoopError) return error;
    if (cancelled) return new AgentLoopError('AGENT_LOOP_CANCELLED', 'Agent loop was cancelled');
    if (controller.signal.aborted) return new AgentLoopError('AGENT_LOOP_TIMEOUT_EXCEEDED', 'Agent loop timed out');
    if (error instanceof AgentError) {
      if (error.code === 'AGENT_TIMEOUT') {
        return new AgentLoopError('AGENT_LOOP_TIMEOUT_EXCEEDED', 'Agent loop timed out');
      }
      if (error.code === 'AGENT_SECRET_DETECTED') {
        return new AgentLoopError('AGENT_SECRET_LEAK_BLOCKED', 'Tool call contained a secret');
      }
      if (error.code === 'AGENT_SELF_APPROVAL_BLOCKED') {
        return new AgentLoopError('AGENT_SELF_APPROVAL_BLOCKED', 'Self-approval is forbidden');
      }
      if (error.code === 'AGENT_TOOL_NOT_ALLOWED') {
        return new AgentLoopError('AGENT_TOOL_NOT_ALLOWED', 'Tool is not allowed');
      }
    }
    return new AgentLoopError(fallback, message);
  };

  const mapToolError = (error: unknown, mutating: boolean): AgentLoopError => {
    if (!(error instanceof AgentLoopError) && error instanceof AgentError && error.code === 'AGENT_TOOL_NOT_READ_ONLY') {
      return mutating
        ? new AgentLoopError('AGENT_WARRANT_MISMATCH', 'Warrant was rejected for the tool call')
        : new AgentLoopError('AGENT_MUTATION_FORBIDDEN', 'Mutating tool calls are forbidden');
    }
    return mapError(error, 'AGENT_TOOL_ERROR', 'Tool call failed');
  };

  try {
    if (externalSignal?.aborted) cancel();
    else externalSignal?.addEventListener('abort', cancel, { once: true });
    const invalid = (): never => {
      throw new AgentLoopError('AGENT_LOOP_INVALID_REQUEST', 'Invalid agent loop request');
    };
    if (!isObject(request) || !assertSafeObject(request) || request.mode !== 'agent_loop') invalid();
    if (
      typeof request.orgId !== 'string' ||
      !ORG_ID_RE.test(request.orgId) ||
      typeof request.connectProfileSlug !== 'string' ||
      !PROFILE_SLUG_RE.test(request.connectProfileSlug) ||
      typeof request.instructions !== 'string' ||
      request.instructions.trim().length === 0 ||
      Array.from(request.instructions).length > MAX_INSTRUCTION_CODE_POINTS ||
      !Array.isArray(request.allowedTools) ||
      request.allowedTools.length < 1 ||
      request.allowedTools.length > AGENT_LOOP_EXECUTION_LIMITS.maxTools ||
      request.allowedTools.some(name => typeof name !== 'string' || !TOOL_NAME_RE.test(name)) ||
      new Set(request.allowedTools).size !== request.allowedTools.length ||
      !isBoundedInteger(request.maxTurns, AGENT_LOOP_EXECUTION_LIMITS.minTurns, AGENT_LOOP_EXECUTION_LIMITS.maxTurns) ||
      !isBoundedInteger(request.maxTokens, MIN_MAX_TOKENS, AGENT_LOOP_EXECUTION_LIMITS.maxTokens) ||
      !isBoundedInteger(request.timeoutMs, AGENT_LOOP_EXECUTION_LIMITS.minTimeoutMs, AGENT_LOOP_EXECUTION_LIMITS.maxTimeoutMs) ||
      (request.mutationPolicy !== undefined &&
        request.mutationPolicy !== 'read_only' &&
        request.mutationPolicy !== 'warrant_required') ||
      (request.model !== undefined && !isValidAgentModel(request.model)) ||
      (request.workflowId !== undefined && typeof request.workflowId !== 'string') ||
      (request.nodeId !== undefined && typeof request.nodeId !== 'string') ||
      (request.invocationId !== undefined &&
        (typeof request.invocationId !== 'string' ||
          request.invocationId.length === 0 ||
          request.invocationId.length > MAX_INVOCATION_ID_LENGTH)) ||
      (request.idempotencyKey !== undefined &&
        (typeof request.idempotencyKey !== 'string' || request.idempotencyKey.trim().length === 0)) ||
      (request.temperature !== undefined &&
        (typeof request.temperature !== 'number' ||
          !Number.isFinite(request.temperature) ||
          request.temperature < AGENT_LOOP_EXECUTION_LIMITS.minTemperature ||
          request.temperature > AGENT_LOOP_EXECUTION_LIMITS.maxTemperature)) ||
      (request.maxToolOutputBytes !== undefined &&
        !isBoundedInteger(
          request.maxToolOutputBytes,
          AGENT_LOOP_EXECUTION_LIMITS.minToolOutputBytes,
          AGENT_LOOP_EXECUTION_LIMITS.maxToolOutputBytes,
        ))
    ) {
      invalid();
    }

    const allowedTools: readonly string[] = [...request.allowedTools];
    if (allowedTools.some(name => isSelfApprovalForbidden(name))) {
      throw new AgentLoopError('AGENT_SELF_APPROVAL_BLOCKED', 'Self-approval tools are forbidden');
    }

    const outputSchema = request.outputSchema;
    if (
      outputSchema !== undefined &&
      (!validFormInputSchema(outputSchema) || !validateJsonSchema(outputSchema))
    ) {
      throw new AgentLoopError('AGENT_OUTPUT_SCHEMA_INVALID', 'Invalid output schema');
    }

    if (request.input !== undefined && !assertSafeObject(request.input)) invalid();
    const secretInInstructions = scanRawSecrets(request.instructions).length > 0;
    const secretInInput = scanRawSecrets(request.input ?? null).length > 0;
    const userContent = canonicalizeInput(request.input);

    const stopPhrase = typeof request.stopCondition === 'string' ? request.stopCondition : undefined;
    const stopFilter = isObject(request.stopCondition) ? request.stopCondition : undefined;
    if (request.stopCondition !== undefined && stopPhrase === undefined && stopFilter === undefined) invalid();
    if (stopPhrase !== undefined && (stopPhrase.trim().length === 0 || Array.from(stopPhrase).length > MAX_STOP_PHRASE_CODE_POINTS)) invalid();
    if (stopFilter !== undefined && !validateKernelFilter(stopFilter).ok) invalid();

    const shadowMode = deps?.shadowMode ?? isFlowsShadowModeEnabled();
    const requestedPolicy: AgentLoopMutationPolicy = request.mutationPolicy ?? 'read_only';
    const mutationPolicy: AgentLoopMutationPolicy = shadowMode ? 'read_only' : requestedPolicy;
    const resolvedWarrants = new Map<string, AgentLoopWarrant>();
    if (request.resolvedWarrants !== undefined) {
      if (!isObject(request.resolvedWarrants) || requestedPolicy !== 'warrant_required') invalid();
      for (const [tool, warrant] of Object.entries(request.resolvedWarrants)) {
        if (!allowedTools.includes(tool) || !isValidWarrant(warrant, tool)) invalid();
        resolvedWarrants.set(tool, warrant);
      }
    }
    const warrants = mutationPolicy === 'warrant_required' ? resolvedWarrants : new Map<string, AgentLoopWarrant>();
    const usedActionIds = new Set<string>();

    const taintedInstructions = record(
      { turn: 0, role: 'system', content: request.instructions },
      secretInInstructions,
    );
    const taintedInput = record({ turn: 0, role: 'user', content: userContent }, secretInInput);
    if (taintedInstructions || taintedInput || scanRawSecrets(allowedTools).length > 0) {
      throw new AgentLoopError('AGENT_SECRET_LEAK_BLOCKED', 'Agent loop request contained a secret');
    }

    resolvedModel = request.model?.trim() || deps?.provider?.defaultModel?.trim() || '';
    if (!resolvedModel) throw new AgentLoopError('AGENT_MODEL_ERROR', 'Model is required');

    const messages: ModelMessage[] = [
      { role: 'system', content: request.instructions },
      { role: 'user', content: userContent },
    ];
    const toolDefinitions: ModelToolDefinition[] = allowedTools.map(name => ({
      name,
      parameters: { type: 'object', additionalProperties: true },
    }));

    const readContext: AgentToolContext = {
      orgId: request.orgId,
      connectProfileSlug: request.connectProfileSlug,
      allowedTools,
      allowGovernedWrites: false,
      maxToolOutputBytes: request.maxToolOutputBytes,
      toolResultSecretPolicy: 'fail_closed',
    };
    let descriptors: readonly ConnectMcpToolDescriptor[] | undefined;
    const listTools = async (): Promise<readonly ConnectMcpToolDescriptor[]> => {
      if (descriptors === undefined) {
        descriptors = await raceAbort(deps.toolExecutor.listTools(readContext, controller.signal), controller.signal);
      }
      return descriptors;
    };

    const checkActive = (): void => {
      if (cancelled) throw new AgentLoopError('AGENT_LOOP_CANCELLED', 'Agent loop was cancelled');
      if (controller.signal.aborted || now() - started > request.timeoutMs) {
        throw new AgentLoopError('AGENT_LOOP_TIMEOUT_EXCEEDED', 'Agent loop timed out');
      }
    };

    const requestFramingTokens = REQUEST_FRAMING_TOKENS + toolDefinitions.length * TOOL_FRAMING_TOKENS;
    const estimatePromptTokens = (pending: readonly ModelMessage[] = [], reservedBytes = 0): number =>
      Math.ceil(
        (jsonBytes(chatCompletionsPrompt({ messages: [...messages, ...pending], tools: toolDefinitions, outputSchema })) +
          reservedBytes) /
          PROMPT_BYTES_PER_TOKEN,
      ) +
      (messages.length + pending.length) * MESSAGE_FRAMING_TOKENS +
      requestFramingTokens;
    const mutationResultPromptBytes = Math.max(
      2,
      Math.min(MAX_TOOL_RESULT_PROMPT_BYTES, request.maxToolOutputBytes ?? MAX_TOOL_RESULT_PROMPT_BYTES),
    );

    const buildOutput = (content: string | undefined): unknown => {
      if (outputSchema === undefined) {
        const text = typeof content === 'string' ? content.trim() : null;
        if (scanRawSecrets(text).length > 0) {
          throw new AgentLoopError('AGENT_SECRET_LEAK_BLOCKED', 'Agent output contained a secret');
        }
        return text;
      }
      if (typeof content !== 'string' || content.trim().length === 0) {
        throw new AgentLoopError('AGENT_OUTPUT_SCHEMA_INVALID', 'Agent output does not match the output schema');
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(content.trim()) as unknown;
      } catch {
        throw new AgentLoopError('AGENT_OUTPUT_SCHEMA_INVALID', 'Agent output is not valid JSON');
      }
      if (!assertSafeObject(parsed) || !matchesJsonSchema(parsed, outputSchema)) {
        throw new AgentLoopError('AGENT_OUTPUT_SCHEMA_INVALID', 'Agent output does not match the output schema');
      }
      if (scanRawSecrets(parsed).length > 0) {
        throw new AgentLoopError('AGENT_SECRET_LEAK_BLOCKED', 'Agent output contained a secret');
      }
      return parsed;
    };

    const finish = (content: string | undefined, stopReason: 'final_output' | 'stop_condition'): AgentLoopResult => {
      const output = buildOutput(content);
      checkActive();
      return completed(output, stopReason);
    };

    timer = setTimeout(() => controller.abort(), request.timeoutMs);

    let toolCallCount = 0;
    let lastAssistantContent: string | undefined;
    let lastToolResult: unknown;

    const stopsAfterMutation = (turn: number): boolean | undefined => {
      if (stopFilter === undefined) return false;
      if (filterReadsRoot(stopFilter, 'lastToolResult')) return undefined;
      return evaluateKernelFilter(stopFilter, {
        turn,
        totalTokens,
        toolCallCount: toolCallCount + 1,
        lastMessage: lastAssistantContent ?? null,
        lastToolResult: null,
      });
    };

    while (true) {
      checkActive();
      if (turnsUsed >= request.maxTurns) {
        throw new AgentLoopError('AGENT_LOOP_MAX_TURNS_EXCEEDED', 'Agent loop turn limit exceeded');
      }
      const remainingTokens = request.maxTokens - totalTokens;
      const promptTokens = estimatePromptTokens();
      if (remainingTokens <= promptTokens) {
        throw new AgentLoopError('AGENT_LOOP_TOKEN_BUDGET_EXCEEDED', 'Agent loop token budget exceeded');
      }
      const turn = ++turnsUsed;

      const chatSpan = childSpan(`chat ${resolvedModel}`, { 'gen_ai.operation.name': 'chat' }, 3);
      let response: ModelTurnResponse;
      try {
        response = await raceAbort(
          deps.provider.complete(
            {
              model: resolvedModel,
              messages,
              tools: toolDefinitions,
              outputSchema,
              maxOutputTokens: Math.max(1, remainingTokens - promptTokens),
              temperature: request.temperature,
            },
            controller.signal,
          ),
          controller.signal,
        );
        chatSpan.status = { code: 1 };
      } catch (error) {
        const mapped = mapError(error, 'AGENT_MODEL_ERROR', 'Model request failed');
        chatSpan.status = { code: 2, message: mapped.code };
        chatSpan.attributes = sanitizeTelemetryAttributes({ ...chatSpan.attributes, 'error.type': mapped.code });
        throw mapped;
      } finally {
        chatSpan.endTimeUnixNano = nanos();
        spans.push(chatSpan);
      }

      if (
        !isObject(response) ||
        !isObject(response.usage) ||
        !isTokenCount(response.usage.inputTokens) ||
        !isTokenCount(response.usage.outputTokens) ||
        !FINISH_REASONS.includes(String(response.finishReason)) ||
        (response.content !== undefined && typeof response.content !== 'string')
      ) {
        throw new AgentLoopError('AGENT_MODEL_ERROR', 'Model returned an invalid response');
      }

      totalTokens += response.usage.inputTokens + response.usage.outputTokens;
      chatSpan.attributes = sanitizeTelemetryAttributes({
        ...chatSpan.attributes,
        'gen_ai.usage.input_tokens': response.usage.inputTokens,
        'gen_ai.usage.output_tokens': response.usage.outputTokens,
        'gen_ai.response.finish_reasons': [String(response.finishReason)],
      });
      if (response.finishReason === 'length') {
        throw new AgentLoopError('AGENT_LOOP_TOKEN_BUDGET_EXCEEDED', 'Model response was truncated');
      }

      const planned = parseToolCalls(response.toolCalls);
      if ((planned.length > 0) !== (response.finishReason === 'tool_calls')) {
        throw new AgentLoopError('AGENT_MODEL_ERROR', 'Model returned tool calls that contradict its finish reason');
      }
      const content = typeof response.content === 'string' ? response.content : undefined;

      const assistantEntry: AgentLoopTranscriptEntry = { turn, role: 'assistant' };
      if (content !== undefined) assistantEntry.content = content;
      if (planned.length > 0) {
        assistantEntry.toolCalls = planned.map(item => ({
          id: item.call.id,
          name: item.call.name,
          arguments: item.call.arguments,
        }));
      }
      if (record(assistantEntry)) {
        throw new AgentLoopError('AGENT_SECRET_LEAK_BLOCKED', 'Model output contained a secret');
      }
      if (content !== undefined) lastAssistantContent = content;
      messages.push(
        planned.length > 0
          ? { role: 'assistant', content, toolCalls: planned.map(item => item.call) }
          : { role: 'assistant', content },
      );

      if (totalTokens > request.maxTokens) {
        throw new AgentLoopError('AGENT_LOOP_TOKEN_BUDGET_EXCEEDED', 'Agent loop token budget exceeded');
      }

      if (stopPhrase !== undefined && content !== undefined && content.includes(stopPhrase)) {
        return finish(content, 'stop_condition');
      }

      if (planned.length === 0) return finish(content, 'final_output');

      let mutatedThisTurn = false;
      for (const { call, argsSha256 } of planned) {
        if (toolCalls.length >= MAX_TOTAL_TOOL_CALLS) {
          throw new AgentLoopError('AGENT_TOOL_LIMIT_EXCEEDED', 'Agent loop tool call limit exceeded');
        }
        const toolEvidenceBytes =
          MAX_TRANSCRIPT_RESULT_BYTES +
          2 * (jsonBytes(call.id) + jsonBytes(call.name)) +
          2 * EVIDENCE_ENTRY_OVERHEAD_BYTES;
        const toolSpan = childSpan(
          'gen_ai.execute_tool',
          { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': call.name, 'gen_ai.tool.call.id': call.id },
          3,
        );
        let mutating = false;
        let warrantActionId: string | undefined;
        let dispatchBlocked: AgentLoopError | undefined;
        try {
          checkActive();
          if (isSelfApprovalForbidden(call.name)) {
            throw new AgentLoopError('AGENT_SELF_APPROVAL_BLOCKED', 'Self-approval is forbidden');
          }
          assertNoSelfApprovalInArgs(call.arguments);
          if (!allowedTools.includes(call.name)) {
            throw new AgentLoopError('AGENT_TOOL_NOT_ALLOWED', 'Tool is not allowed');
          }
          if (scanRawSecrets([call.name, call.arguments]).length > 0) {
            throw new AgentLoopError('AGENT_SECRET_LEAK_BLOCKED', 'Tool call contained a secret');
          }
          const descriptor = (await listTools()).find(tool => tool.name === call.name);
          if (descriptor === undefined) {
            throw new AgentLoopError('AGENT_TOOL_NOT_ALLOWED', 'Tool is not available on the Connect profile');
          }
          mutating = isMutatingTool(descriptor);
          if (evidenceBytes() + toolEvidenceBytes > MAX_EVIDENCE_BYTES) {
            throw new AgentLoopError('AGENT_TOOL_LIMIT_EXCEEDED', 'Tool call would exceed the evidence budget');
          }

          let context: AgentToolContext = readContext;
          if (mutating) {
            if (mutationPolicy === 'read_only') {
              throw new AgentLoopError('AGENT_MUTATION_FORBIDDEN', 'Mutating tool calls are forbidden');
            }
            if (planned.length !== 1) {
              throw new AgentLoopError(
                'AGENT_MUTATION_FORBIDDEN',
                'A mutating tool call must be the only tool call in its turn',
              );
            }
            const warrant = warrants.get(call.name);
            if (warrant === undefined || usedActionIds.has(warrant.actionId)) {
              throw new AgentLoopError('AGENT_WARRANT_REQUIRED', 'A resolved warrant is required for this tool');
            }
            if (
              !warrantMatches({
                warrant,
                tool: call.name,
                argsSha256,
                descriptor,
                orgId: request.orgId,
                nowMs: now(),
              })
            ) {
              throw new AgentLoopError('AGENT_WARRANT_MISMATCH', 'Warrant does not match the tool call');
            }
            const stops = stopsAfterMutation(turn);
            if (stops !== true) {
              if (turn >= request.maxTurns) {
                throw new AgentLoopError(
                  'AGENT_LOOP_MAX_TURNS_EXCEEDED',
                  'A mutating tool call needs a follow-up turn beyond the turn limit',
                );
              }
              const followUpTokens = estimatePromptTokens(
                [{ role: 'tool', toolCallId: call.id, name: call.name, content: '' }],
                mutationResultPromptBytes - 2,
              );
              if (request.maxTokens - totalTokens <= followUpTokens) {
                throw new AgentLoopError(
                  'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED',
                  'A mutating tool call needs a follow-up turn beyond the token budget',
                );
              }
            }
            if (stops === true) buildOutput(content);
            warrantActionId = warrant.actionId;
            usedActionIds.add(warrant.actionId);
            context = {
              orgId: request.orgId,
              connectProfileSlug: request.connectProfileSlug,
              allowedTools,
              allowGovernedWrites: true,
              warrant: {
                actionId: warrant.actionId,
                warrantToken: warrant.warrantToken,
                orgId: warrant.orgId,
                tool: warrant.tool,
                expiresAt: warrant.expiresAt,
              },
              schemaHashes: { [call.name]: warrant.schemaHash },
              consumedActionIds: new Set<string>(),
              idempotencyKey:
                request.idempotencyKey === undefined
                  ? undefined
                  : deriveAgentLoopIdempotencyKey(request.idempotencyKey, call.name, argsSha256),
              maxToolOutputBytes: request.maxToolOutputBytes,
              toolResultSecretPolicy: 'fail_closed',
            };
          }

          checkActive();
          const onBeforeDispatch = (): void => {
            try {
              controller.signal.throwIfAborted();
              checkActive();
            } catch (error) {
              dispatchBlocked = mapError(error, 'AGENT_LOOP_TIMEOUT_EXCEEDED', 'Agent loop timed out');
              throw dispatchBlocked;
            }
            markUncertain(warrantActionId);
          };
          const onConfirmedWrite = (actionId: string): void => {
            if (actionId === warrantActionId) markCompleted(actionId);
          };
          if (warrantActionId !== undefined && deps.toolExecutor.tracksPreDispatch !== true) {
            markUncertain(warrantActionId);
          }
          const result = await raceAbort(
            deps.toolExecutor.callTool(context, call, controller.signal, onBeforeDispatch, onConfirmedWrite),
            controller.signal,
          );
          if (
            warrantActionId !== undefined &&
            isObject(result) &&
            result.isError === true &&
            result.ledgerSealed === 'failed'
          ) {
            markSealedFailed(warrantActionId);
          } else {
            markUncertain(warrantActionId);
          }
          if (!isObject(result) || !assertSafeObject(result) || typeof result.content !== 'string') {
            throw new AgentLoopError('AGENT_TOOL_ERROR', 'Tool returned an invalid result');
          }
          const isError = result.isError === true;
          if (warrantActionId !== undefined && !isError) markCompleted(warrantActionId);
          const storedContent = boundPromptContent(result.content, MAX_TRANSCRIPT_RESULT_BYTES);
          const toolEntry: AgentLoopTranscriptEntry = {
            turn,
            role: 'tool',
            toolCallId: call.id,
            tool: call.name,
            content: storedContent,
          };
          if (isError) toolEntry.isError = true;
          if (mutating) toolEntry.mutating = true;
          const locallyTruncated = storedContent !== result.content;
          if (result.truncated === true || locallyTruncated) toolEntry.truncated = true;
          if (locallyTruncated) toolEntry.contentSha256 = `sha256:${sha256Hex(result.content)}`;
          if (record(toolEntry, scanRawSecrets(result).length > 0)) {
            throw new AgentLoopError('AGENT_SECRET_LEAK_BLOCKED', 'Tool result contained a secret');
          }
          if (mutating && isError) {
            throw new AgentLoopError('AGENT_TOOL_ERROR', 'Mutating tool call failed');
          }
          if (mutating) mutatedThisTurn = true;
          toolCallCount++;
          lastToolResult = result.structuredContent === undefined ? result.content : result.structuredContent;
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: mutating ? boundPromptContent(result.content, mutationResultPromptBytes) : result.content,
          });
          recordToolCall({
            turn,
            tool: call.name,
            mutating,
            ok: !isError,
            argsSha256,
            ...(warrantActionId === undefined ? {} : { warrantActionId }),
          });
          toolSpan.status = { code: isError ? 2 : 1 };
        } catch (error) {
          const mapped = dispatchBlocked ?? mapToolError(error, mutating);
          toolSpan.status = { code: 2, message: mapped.code };
          toolSpan.attributes = sanitizeTelemetryAttributes({ ...toolSpan.attributes, 'error.type': mapped.code });
          recordToolCall({
            turn,
            tool: call.name,
            mutating,
            ok: false,
            argsSha256,
            errorCode: mapped.code,
            ...(warrantActionId === undefined ? {} : { warrantActionId }),
          });
          if (mutating || mapped.code !== 'AGENT_TOOL_ERROR') throw mapped;
          toolCallCount++;
          lastToolResult = null;
          if (record({ turn, role: 'tool', toolCallId: call.id, tool: call.name, content: 'Tool call failed', isError: true })) {
            throw new AgentLoopError('AGENT_SECRET_LEAK_BLOCKED', 'Tool result contained a secret');
          }
          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: 'Tool call failed' });
        } finally {
          toolSpan.endTimeUnixNano = nanos();
          spans.push(toolSpan);
        }
      }

      if (
        stopFilter !== undefined &&
        evaluateKernelFilter(stopFilter, {
          turn,
          totalTokens,
          toolCallCount,
          lastMessage: lastAssistantContent ?? null,
          lastToolResult: lastToolResult ?? null,
        })
      ) {
        if (!mutatedThisTurn) return finish(content, 'stop_condition');
        try {
          return finish(content, 'stop_condition');
        } catch (error) {
          if (!(error instanceof AgentLoopError) || error.code !== 'AGENT_OUTPUT_SCHEMA_INVALID') throw error;
        }
      }
    }
  } catch (error) {
    const mapped = mapError(error, 'AGENT_MODEL_ERROR', 'Agent loop failed');
    rootSpan.status = { code: 2, message: mapped.code };
    rootSpan.attributes = sanitizeTelemetryAttributes({ ...rootSpan.attributes, 'error.type': mapped.code });
    return failure(mapped.code, mapped.message);
  } finally {
    if (timer) clearTimeout(timer);
    externalSignal?.removeEventListener('abort', cancel);
    controller.abort();
    rootSpan.endTimeUnixNano = nanos();
    rootSpan.attributes = sanitizeTelemetryAttributes({
      ...rootSpan.attributes,
      ...baseAttributes(),
      'archway.agent_loop.total_tokens': totalTokens,
    });
    try {
      if (deps?.otelExporter) {
        const budget = Math.max(
          1,
          Math.min(1000, (typeof request?.timeoutMs === 'number' ? request.timeoutMs : 1000) - (now() - started)),
        );
        await raceAbort(Promise.resolve(deps.otelExporter.export([rootSpan, ...spans])), AbortSignal.timeout(budget));
      }
    } catch {}
  }
}
