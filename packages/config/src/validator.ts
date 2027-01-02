import { z } from 'zod';
import { ALLOWED_SECRET_PREFIXES, isValidSecretRef, scanRawSecrets } from './secret-scanner.js';
import { canonicalizeJson } from './canonical-json.js';
import { checkSchemaPattern, compileSchemaPattern, findSchemaPatternIssue, formatSchemaPatternIssue, matchesStaticType, validFormInputSchema, validJsonSchemaSubset, type SchemaPatternOptions } from './form-schema.js';
import { validateFilterAst } from './filter.js';
import { isWebhookProviderId } from './webhook-providers.js';
import {
  isPublicHttpsUrl,
  isValidConnectCredentialRef,
  isValidConnectSecretKey,
  isValidEnvCredentialRef,
  isValidLlmModelName,
  isValidLlmResponseSchema,
  LLM_MAX_COST_USD,
  LLM_MAX_TOKENS,
  LLM_PROVIDERS,
  validateWave4Contracts,
} from './wave4-contracts.js';
import {
  AGENT_EXECUTION_LIMITS,
  AGENT_LOOP_EXECUTION_LIMITS,
  isValidAgentModel,
  isValidAgentTaskQueue,
} from './agent-limits.js';
import { evaluateKernelExpr, KERNEL_EXPR_FUNCTIONS, parseKernelExpr, validateKernelFilter, type KernelExprTerm, type ParsedKernelExpr } from './kernel-expr.js';

export interface FlowValidationFinding { readonly rule: string; readonly severity: 'error' | 'warning'; readonly path: string; readonly message: string }
export interface FlowValidationResult { readonly ok: boolean; readonly findings: readonly FlowValidationFinding[] }
export interface FlowValidatorPort { validateFlow(definition: unknown): FlowValidationResult }
const id = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);
const slug = z.string().regex(/^[a-z][a-z0-9-]{1,62}$/);
const triggerTypes = ['connections_event', 'webhook', 'schedule', 'manual', 'subflow', 'mcp_tool', 'poll', 'form', 'chat', 'email', 'error'] as const;
const nodeTypes = ['branch', 'switch', 'connect_tool', 'query', 'refresh_entity', 'approval', 'wait', 'hold_until', 'transform', 'http_request', 'for_each', 'parallel', 'merge', 'subflow', 'code', 'agent', 'agent_loop', 'llm', 'cli', 'respond_to_webhook', 'stop_and_error', 'noop', 'split_out', 'aggregate', 'sort', 'limit', 'dedupe', 'compare_datasets', 'file_transform'] as const;
const record = z.record(z.unknown());
export const flowDefinitionSchema = z.object({
  schema: z.literal('archway.flows.definition.v1'), slug, title: z.string().min(1).max(160),
  description: z.string().max(1000).optional(), tenant: z.object({ connectProfileSlug: z.string().regex(/^[a-z][a-z0-9_-]{1,62}$/), consentPolicy: z.object({ cancelOnWithdrawal: z.boolean().optional() }).strict().optional() }).strict(),
  errorFlowSlug: slug.optional(),
  trigger: z.object({ id, type: z.enum(triggerTypes), eventName: z.string().regex(/^[a-z][a-z0-9_]{0,127}$/).optional(), cron: z.string().min(5).max(128).optional(), timezone: z.string().min(1).max(64).optional() }).passthrough(),
  nodes: z.array(z.object({ id, type: z.enum(nodeTypes) }).passthrough()).min(1).max(200),
  edges: z.array(z.object({ from: id, port: z.string().min(1).max(64), to: id }).strict()).max(400),
  pinData: record.optional(), ui: record.optional(),
}).strict();
export type FlowDefinition = z.infer<typeof flowDefinitionSchema>;

function expressionPaths(source: string): string[][] {
  if (source.length > 2048 || !source.trim()) throw new Error('Empty or oversized expression');
  const tokens: string[] = [];
  let pos = 0;
  const token = /\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|([A-Za-z_][A-Za-z0-9_]*)|(===|!==|==|!=|<=|>=|&&|\|\||[.,()+\-*/%!<>]))/y;
  while (pos < source.length) {
    if (!source.slice(pos).trim()) break;
    token.lastIndex = pos; const m = token.exec(source);
    if (!m) throw new Error('Invalid expression token');
    tokens.push(m[1] ?? m[2] ?? m[3] ?? m[4] ?? ''); pos = token.lastIndex;
    if (tokens.length > 1024) throw new Error('Expression too complex');
  }
  let i = 0; let nesting = 0; const paths: string[][] = [];
  const current = (): string | undefined => tokens[i];
  const accept = (t: string): boolean => { if (current() === t) { i++; return true; } return false; };
  const isLiteralToken = (t: string): boolean => /^(?:\d|'|")/.test(t) || ['true', 'false', 'null'].includes(t);
  const primary = (): void => {
    if (++nesting > 64) throw new Error('Expression too deep');
    try {
      if (accept('!') || accept('-') || accept('+')) { primary(); return; }
      if (accept('(')) { expr(0); if (!accept(')')) throw new Error('Missing closing parenthesis'); return; }
      const t = current();
      if (!t) throw new Error('Missing operand');
      i++;
      if (isLiteralToken(t)) return;
      if (!/^[A-Za-z_]/.test(t)) throw new Error('Invalid operand');
      if (accept('(')) {
        if (![...KERNEL_EXPR_FUNCTIONS, 'length', 'string', 'number', 'startsWith', 'endsWith'].includes(t)) throw new Error('Unknown function');
        if (!accept(')')) { do { expr(0); } while (accept(',')); if (!accept(')')) throw new Error('Missing closing parenthesis'); }
        return;
      }
      const path = [t];
      while (accept('.')) { const part = current(); if (!part || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(part)) throw new Error('Invalid path'); path.push(part); i++; }
      if (path.some(p => ['__proto__', 'prototype', 'constructor'].includes(p))) throw new Error('Forbidden path');
      paths.push(path);
    } finally {
      nesting--;
    }
  };
  const precedence: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3, '===': 3, '!==': 3, '<': 4, '<=': 4, '>': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 };
  const expr = (min: number): void => {
    primary();
    while (current() !== undefined) { const op = current() ?? ''; const p = precedence[op]; if (p === undefined || p < min) break; i++; expr(p + 1); }
  };
  expr(0); if (i !== tokens.length) throw new Error('Unexpected expression token'); return paths;
}

const MAX_SUBFLOW_DEPTH = 4;
const MAX_INLINE_CODE_BYTES = 512 * 1024;
export const DEFAULT_CHAT_MAX_MESSAGE_BYTES = 4096;
const trimAsciiWs = (s: string): string => s.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
const UTF8_ENCODER = new TextEncoder();
const utf8ByteLength = (s: string): number => UTF8_ENCODER.encode(s).byteLength;

function validCronAtom(atom: string, min: number, max: number): boolean {
  if (!atom) return false;
  const slashIdx = atom.indexOf('/');
  let rangePart = atom;
  if (slashIdx !== -1) {
    if (atom.indexOf('/', slashIdx + 1) !== -1) return false;
    rangePart = atom.slice(0, slashIdx);
    const stepStr = atom.slice(slashIdx + 1);
    if (!/^\d+$/.test(stepStr)) return false;
    const step = Number(stepStr);
    if (!Number.isSafeInteger(step) || step <= 0 || step > Math.max(1, max - min)) return false;
  }
  if (rangePart === '*') return true;
  const dashIdx = rangePart.indexOf('-');
  if (dashIdx !== -1) {
    if (rangePart.indexOf('-', dashIdx + 1) !== -1) return false;
    const startStr = rangePart.slice(0, dashIdx);
    const endStr = rangePart.slice(dashIdx + 1);
    if (!/^\d+$/.test(startStr) || !/^\d+$/.test(endStr)) return false;
    const start = Number(startStr);
    const end = Number(endStr);
    return start >= min && end <= max && start <= end;
  }
  if (!/^\d+$/.test(rangePart)) return false;
  const val = Number(rangePart);
  return val >= min && val <= max;
}

export function isValidFiveFieldCron(expr: string): boolean {
  const trimmed = trimAsciiWs(expr);
  const codepoints = [...expr].length;
  if (!trimmed || codepoints < 5 || codepoints > 128 || /[\x00-\x1f\x7f]/.test(expr)) return false;
  const parts = trimmed.split(/[ \t\r\n]+/);
  if (parts.length !== 5) return false;
  const bounds: ReadonlyArray<readonly [number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  return parts.every((field, idx) => {
    if (!field) return false;
    const [min, max] = bounds[idx]!;
    return field.split(',').every(atom => validCronAtom(atom, min, max));
  });
}

const FORBIDDEN_POLL_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'forwarded', 'via',
  'te', 'trailer', 'upgrade', 'proxy-connection', '__proto__', 'prototype', 'constructor',
]);
function isForbiddenPollHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return FORBIDDEN_POLL_HEADERS.has(lower) || lower.startsWith('x-forwarded-') || lower.startsWith('cf-');
}


function isRuntimeTemplateValue(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec);
  return keys.length === 1 && (typeof rec.$expr === 'string' || typeof rec.$secretRef === 'string');
}

function containsRuntimeTemplate(value: unknown, depth = 0): boolean {
  if (depth > 64 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(item => containsRuntimeTemplate(item, depth + 1));
  const rec = value as Record<string, unknown>;
  if (Object.hasOwn(rec, '$expr') || Object.hasOwn(rec, '$secretRef')) return true;
  return Object.values(rec).some(child => containsRuntimeTemplate(child, depth + 1));
}

function matchesStaticStringConstraints(
  value: string,
  rec: Record<string, unknown>,
  nonEmpty = false,
): boolean {
  const len = [...value].length;
  if (nonEmpty && len < 1) return false;
  if (typeof rec.minLength === 'number' && len < rec.minLength) return false;
  if (typeof rec.maxLength === 'number' && len > rec.maxLength) return false;
  const maxUtf8Bytes = rec['x-maxUtf8Bytes'];
  if (
    typeof maxUtf8Bytes === 'number' &&
    (!Number.isFinite(maxUtf8Bytes) || utf8ByteLength(value) > maxUtf8Bytes)
  ) {
    return false;
  }
  if (typeof rec.pattern === 'string') {
    if (len > 4096) return false;
    if (rec.pattern.length > 0) {
      const compiled = compileSchemaPattern(rec.pattern, { allowLegacyPatterns: true });
      if (!compiled || !compiled.test(value)) return false;
    }
  }
  return true;
}

function matchesStaticToolSchema(value: unknown, schema: unknown, depth = 0, allowRuntimeTemplates = true): boolean {
  if (depth > 64) return false;
  if (allowRuntimeTemplates && isRuntimeTemplateValue(value)) return true;
  if (typeof schema === 'boolean') return schema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  const rec = schema as Record<string, unknown>;
  if (rec.type !== undefined) {
    const types = Array.isArray(rec.type) ? rec.type : [rec.type];
    if (!types.every(t => typeof t === 'string') || !types.some(t => matchesStaticType(value, t as string))) return false;
  }
  if (Array.isArray(rec.enum)) {
    const eq = (a: unknown, b: unknown): boolean => {
      try { return canonicalizeJson(a) === canonicalizeJson(b); } catch { return Object.is(a, b); }
    };
    if (!rec.enum.some(choice => eq(value, choice))) return false;
  }
  if (Object.hasOwn(rec, 'const')) {
    try { if (canonicalizeJson(value) !== canonicalizeJson(rec.const)) return false; } catch { return false; }
  }
  if (typeof value === 'string') {
    return matchesStaticStringConstraints(value, rec);
  }
  if (typeof value === 'number') {
    if (typeof rec.minimum === 'number' && value < rec.minimum) return false;
    if (typeof rec.maximum === 'number' && value > rec.maximum) return false;
    return true;
  }
  if (Array.isArray(value)) {
    if (typeof rec.minItems === 'number' && value.length < rec.minItems) return false;
    if (typeof rec.maxItems === 'number' && value.length > rec.maxItems) return false;
    return rec.items === undefined || value.every(item => matchesStaticToolSchema(item, rec.items, depth + 1, allowRuntimeTemplates));
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(rec.required)) {
      for (const reqKey of rec.required) {
        if (typeof reqKey !== 'string' || !Object.hasOwn(obj, reqKey)) return false;
      }
    }
    const props = rec.properties && typeof rec.properties === 'object' && !Array.isArray(rec.properties)
      ? (rec.properties as Record<string, unknown>)
      : undefined;
    for (const [key, child] of Object.entries(obj)) {
      if (props && Object.hasOwn(props, key)) {
        if (!matchesStaticToolSchema(child, props[key], depth + 1, allowRuntimeTemplates)) return false;
      } else if (rec.additionalProperties === false) {
        return false;
      } else if (rec.additionalProperties !== undefined && rec.additionalProperties !== true) {
        if (!matchesStaticToolSchema(child, rec.additionalProperties, depth + 1, allowRuntimeTemplates)) return false;
      }
    }
    return true;
  }
  return true;
}


export const AGENT_LOOP_LIMITS = {
  maxInstructionChars: AGENT_LOOP_EXECUTION_LIMITS.maxInstructionCodePoints,
  maxTools: AGENT_LOOP_EXECUTION_LIMITS.maxTools,
  maxStopPhraseChars: AGENT_LOOP_EXECUTION_LIMITS.maxStopPhraseCodePoints,
  maxTurns: [AGENT_LOOP_EXECUTION_LIMITS.minTurns, AGENT_LOOP_EXECUTION_LIMITS.maxTurns],
  maxTokens: [AGENT_LOOP_EXECUTION_LIMITS.minTokens, AGENT_LOOP_EXECUTION_LIMITS.maxTokens],
  timeoutMs: [AGENT_LOOP_EXECUTION_LIMITS.minTimeoutMs, AGENT_LOOP_EXECUTION_LIMITS.maxTimeoutMs],
  maxToolOutputBytes: [AGENT_LOOP_EXECUTION_LIMITS.minToolOutputBytes, AGENT_LOOP_EXECUTION_LIMITS.maxToolOutputBytes],
  temperature: [AGENT_LOOP_EXECUTION_LIMITS.minTemperature, AGENT_LOOP_EXECUTION_LIMITS.maxTemperature],
} as const;
const AGENT_LOOP_TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const AGENT_LOOP_SCHEMA_HASH = /^sha256:[0-9a-f]{64}$/;
const AGENT_LOOP_WARRANT_REF = /^steps\.([a-z_][a-z0-9_]{0,62})\.output\.warrant$/;
export interface AgentLoopIssue { readonly field: string; readonly message: string }

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function kernelExprSource(value: unknown): string | null {
  if (!isPlainRecord(value)) return null;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === '$expr' && typeof value.$expr === 'string' ? value.$expr : null;
}

function agentLoopText(value: unknown, maxChars: number, allowLegacy = false): boolean {
  if (typeof value === 'string') return value.trim().length > 0 && Array.from(value).length <= maxChars;
  if (allowLegacy) return kernelExprSource(value) !== null;
  const inspected = inspectApprovalExpr(value);
  if (inspected.kind === 'dynamic') return true;
  if (inspected.kind === 'static') {
    return (
      typeof inspected.value === 'string' &&
      inspected.value.trim().length > 0 &&
      Array.from(inspected.value).length <= maxChars
    );
  }
  return false;
}

function agentLoopExprsParse(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (Array.isArray(value)) return value.every(child => agentLoopExprsParse(child, depth + 1));
  if (!isPlainRecord(value)) return true;
  if (Object.hasOwn(value, '$expr')) {
    const source = kernelExprSource(value);
    if (source === null) return false;
    try { parseKernelExpr(source); } catch { return false; }
  }
  return Object.entries(value).every(([key, child]) => key === '$expr' || agentLoopExprsParse(child, depth + 1));
}

function agentLoopDynamicKey(value: unknown): boolean {
  const source = kernelExprSource(value);
  if (source === null) return false;
  try {
    return parseKernelExpr(source).paths.some(path => path[0] === 'trigger' || path[0] === 'steps' || path[0] === 'loop');
  } catch {
    return false;
  }
}

export type ApprovalNodes = ReadonlyMap<string, Record<string, unknown>>;

export interface AgentLoopValidationOptions extends SchemaPatternOptions {
  readonly allowLegacyApprovals?: boolean;
  readonly isApprovedDominator?: (approvalId: string) => boolean;
}

const APPROVAL_EXPIRY_MIN_SEC = 1;
const APPROVAL_EXPIRY_MAX_SEC = 604_800;
const AGENT_MAX_TOOLS = AGENT_EXECUTION_LIMITS.maxTools;
const AGENT_MIN_STEPS = AGENT_EXECUTION_LIMITS.minSteps;
const AGENT_MAX_STEPS = AGENT_EXECUTION_LIMITS.maxSteps;
const AGENT_MIN_TIMEOUT_MS = AGENT_EXECUTION_LIMITS.minTimeoutMs;
const AGENT_MAX_TIMEOUT_MS = AGENT_EXECUTION_LIMITS.maxTimeoutMs;
const AGENT_MIN_TOTAL_TOKENS = AGENT_EXECUTION_LIMITS.minTotalTokens;
const AGENT_MAX_TOTAL_TOKENS = AGENT_EXECUTION_LIMITS.maxTotalTokens;
const AGENT_MIN_OUTPUT_TOKENS = AGENT_EXECUTION_LIMITS.minOutputTokens;
const AGENT_MAX_OUTPUT_TOKENS = AGENT_EXECUTION_LIMITS.maxOutputTokens;
const AGENT_MIN_TOOL_OUTPUT_BYTES = AGENT_EXECUTION_LIMITS.minToolOutputBytes;
const AGENT_MAX_TOOL_OUTPUT_BYTES = AGENT_EXECUTION_LIMITS.maxToolOutputBytes;
const AGENT_MIN_TOOL_CALLS_PER_TURN = AGENT_EXECUTION_LIMITS.minToolCallsPerTurn;
const AGENT_MAX_TOOL_CALLS_PER_TURN = AGENT_EXECUTION_LIMITS.maxToolCallsPerTurn;
const AGENT_MIN_TEMPERATURE = AGENT_EXECUTION_LIMITS.minTemperature;
const AGENT_MAX_TEMPERATURE = AGENT_EXECUTION_LIMITS.maxTemperature;
const AGENT_TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;

type StaticApprovalExprResult =
  | { readonly kind: 'invalid' }
  | { readonly kind: 'dynamic' }
  | { readonly kind: 'static'; readonly value: unknown };

function inspectApprovalExpr(value: unknown): StaticApprovalExprResult {
  const source = kernelExprSource(value);
  if (source === null) return { kind: 'invalid' };
  let parsed: ParsedKernelExpr;
  try {
    parsed = parseKernelExpr(source);
  } catch {
    return { kind: 'invalid' };
  }
  if (parsed.paths.length > 0) return { kind: 'dynamic' };
  try {
    return { kind: 'static', value: evaluateKernelExpr(source, {}) };
  } catch {
    return { kind: 'invalid' };
  }
}

function staticApprovalString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  const inspected = inspectApprovalExpr(value);
  return inspected.kind === 'static' && typeof inspected.value === 'string' ? inspected.value : undefined;
}

function validNonEmptyStringOrExpr(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  const inspected = inspectApprovalExpr(value);
  if (inspected.kind === 'dynamic') return true;
  if (inspected.kind === 'static') return typeof inspected.value === 'string' && inspected.value.trim().length > 0;
  return false;
}

function validSchemaHashOrExpr(value: unknown): boolean {
  if (typeof value === 'string') return AGENT_LOOP_SCHEMA_HASH.test(value);
  const inspected = inspectApprovalExpr(value);
  if (inspected.kind === 'dynamic') return true;
  if (inspected.kind === 'static') return typeof inspected.value === 'string' && AGENT_LOOP_SCHEMA_HASH.test(inspected.value);
  return false;
}

function validApprovalTarget(value: unknown): boolean {
  return validNonEmptyStringOrExpr(value);
}

function validApprovalExpiry(value: unknown): boolean {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    !Object.is(value, -0) &&
    value >= APPROVAL_EXPIRY_MIN_SEC &&
    value <= APPROVAL_EXPIRY_MAX_SEC
  );
}

function validSafeNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0) && value >= 0;
}

function validSafeIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0) && value >= min && value <= max;
}

function validApprovalInputObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value) || Object.hasOwn(value, '$secretRef')) return false;
  if (Object.hasOwn(value, '$expr')) {
    const inspected = inspectApprovalExpr(value);
    if (inspected.kind === 'dynamic') return true;
    if (inspected.kind === 'static') return isPlainRecord(inspected.value);
    return false;
  }
  return true;
}

function approvalInputAliasRecord(approval: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!validApprovalInputObject(approval.input)) return undefined;
  if (Object.hasOwn(approval.input, '$expr')) return undefined;
  return approval.input;
}

type ApprovalBindingFieldResult =
  | { readonly state: 'absent' }
  | { readonly state: 'present'; readonly value: unknown }
  | { readonly state: 'invalid'; readonly reason: 'null' | 'type' | 'conflict' };

/**
 * Unified approval field alias, null, and conflict policy matching `crates/flows-kernel` and
 * `crates/flows-worker/src/workflow/approval.rs` (`Binding::resolve`):
 * 1. Explicit `null` at top-level or in any `input` alias is ALWAYS rejected (never falls back).
 * 2. Wrong value kind / empty string / invalid or statically-mistyped `$expr` is ALWAYS rejected.
 * 3. Multiple present sources (top-level + `input` canonical/legacy aliases) must be structurally
 *    equal under canonical JSON; any mismatch is rejected as a conflicting alias.
 * 4. If a single value (or multiple structurally equal values) is present and valid, resolves it.
 */
function resolveApprovalBindingField(
  approval: Record<string, unknown>,
  name: string,
  aliases: readonly string[],
  kind: 'string_or_expr' | 'schema_hash_or_expr' | 'object_or_expr',
): ApprovalBindingFieldResult {
  const candidates: unknown[] = [];
  if (Object.hasOwn(approval, name) && approval[name] !== undefined) {
    candidates.push(approval[name]);
  }
  const input = approvalInputAliasRecord(approval);
  if (input) {
    if (Object.hasOwn(input, name) && input[name] !== undefined) {
      candidates.push(input[name]);
    }
    for (const alias of aliases) {
      if (Object.hasOwn(input, alias) && input[alias] !== undefined) {
        candidates.push(input[alias]);
      }
    }
  }
  if (candidates.length === 0) return { state: 'absent' };

  let firstValue: unknown;
  let firstCanon: string | undefined;
  for (const candidate of candidates) {
    if (candidate === null) return { state: 'invalid', reason: 'null' };
    if (kind === 'string_or_expr') {
      if (!validNonEmptyStringOrExpr(candidate)) return { state: 'invalid', reason: 'type' };
    } else if (kind === 'schema_hash_or_expr') {
      if (!validSchemaHashOrExpr(candidate)) return { state: 'invalid', reason: 'type' };
    } else {
      if (!validApprovalInputObject(candidate)) {
        return { state: 'invalid', reason: 'type' };
      }
    }
    let canon: string;
    try {
      canon = canonicalizeJson(candidate);
    } catch {
      return { state: 'invalid', reason: 'type' };
    }
    if (firstCanon === undefined) {
      firstCanon = canon;
      firstValue = candidate;
    } else if (canon !== firstCanon) {
      return { state: 'invalid', reason: 'conflict' };
    }
  }
  return { state: 'present', value: firstValue };
}

function approvalWarrantRefId(value: unknown): string | undefined {
  return AGENT_LOOP_WARRANT_REF.exec(kernelExprSource(value) ?? '')?.[1];
}

function approvalHasGovernedArgs(approval: Record<string, unknown>): boolean {
  const resolved = resolveApprovalBindingField(approval, 'governedArgs', ['_governed_args'], 'object_or_expr');
  if (resolved.state !== 'present') return false;
  const candidate = resolved.value;
  return isPlainRecord(candidate)
    && Object.keys(candidate).length > 0
    && !Object.hasOwn(candidate, '$expr')
    && !Object.hasOwn(candidate, '$secretRef');
}

function warrantRefApproval(value: unknown, approvals: ApprovalNodes): Record<string, unknown> | undefined {
  const step = approvalWarrantRefId(value);
  return step === undefined ? undefined : approvals.get(step);
}

function warrantBindingConflict(
  tool: string,
  warrant: Record<string, unknown>,
  approvals: ApprovalNodes,
  allowLegacyApprovals = false,
): boolean {
  const approval = warrantRefApproval(warrant.warrantRef, approvals);
  if (approval === undefined) return false;
  const toolRes = resolveApprovalBindingField(approval, 'governedTool', ['tool', '_governed_tool'], 'string_or_expr');
  const hashRes = resolveApprovalBindingField(approval, 'governedSchemaHash', ['schemaHash', '_governed_schema_hash'], 'schema_hash_or_expr');
  const resolvedTool = toolRes.state === 'present' ? staticApprovalString(toolRes.value) : undefined;
  const resolvedHash = hashRes.state === 'present' ? staticApprovalString(hashRes.value) : undefined;
  if (allowLegacyApprovals) {
    const toolBad = resolvedTool !== undefined && resolvedTool !== tool;
    const hashBad = resolvedHash !== undefined && resolvedHash !== warrant.schemaHash;
    return toolBad || hashBad;
  }
  if (resolvedTool !== tool) return true;
  if (resolvedHash === undefined || resolvedHash !== warrant.schemaHash) return true;
  return false;
}

function warrantMissingGovernedArgs(warrant: Record<string, unknown>, approvals: ApprovalNodes): boolean {
  const approval = warrantRefApproval(warrant.warrantRef, approvals);
  if (approval === undefined) return false;
  return !approvalHasGovernedArgs(approval);
}

export function agentLoopIssues(node: Record<string, unknown>, approvals: ApprovalNodes = new Map(), options: AgentLoopValidationOptions = {}): AgentLoopIssue[] {
  const issues: AgentLoopIssue[] = [];
  const reject = (field: string, message: string): void => { issues.push({ field, message }); };
  if (!agentLoopText(node.instructions, AGENT_LOOP_LIMITS.maxInstructionChars, options.allowLegacyApprovals === true)) {
    reject('instructions', 'Expected non-empty instructions of at most 16000 characters or one $expr.');
  }
  const names = Array.isArray(node.allowedTools) ? node.allowedTools : [];
  const tools = new Set(names.filter((name): name is string => typeof name === 'string' && AGENT_LOOP_TOOL_NAME.test(name)));
  const toolsValid = names.length >= 1 && names.length <= AGENT_LOOP_LIMITS.maxTools && tools.size === names.length;
  if (!toolsValid) reject('allowedTools', 'Expected 1 to 32 unique Connect tool names.');
  const bounds = [
    ['maxTurns', AGENT_LOOP_LIMITS.maxTurns, 'Expected an integer turn bound from 1 to 25.'],
    ['maxTokens', AGENT_LOOP_LIMITS.maxTokens, 'Expected an integer token budget from 512 to 200000.'],
    ['timeoutMs', AGENT_LOOP_LIMITS.timeoutMs, 'Expected an integer timeout from 1000 to 300000 milliseconds.'],
  ] as const;
  for (const [field, [min, max], message] of bounds) {
    const bound =
      field === 'maxTokens' && node.maxTokens === undefined && isPlainRecord(node.llm) && Object.hasOwn(node.llm, 'maxTokens')
        ? node.llm.maxTokens
        : node[field];
    if (typeof bound !== 'number' || !Number.isSafeInteger(bound) || bound < min || bound > max) reject(field, message);
  }
  const [minOutput, maxOutput] = AGENT_LOOP_LIMITS.maxToolOutputBytes;
  if (node.maxToolOutputBytes !== undefined
    && (typeof node.maxToolOutputBytes !== 'number' || !Number.isSafeInteger(node.maxToolOutputBytes)
      || node.maxToolOutputBytes < minOutput || node.maxToolOutputBytes > maxOutput)) {
    reject('maxToolOutputBytes', 'Expected an integer tool output limit from 1 to 524288 bytes.');
  }
  const [minTemperature, maxTemperature] = AGENT_LOOP_LIMITS.temperature;
  if (node.temperature !== undefined
    && (typeof node.temperature !== 'number' || !Number.isFinite(node.temperature)
      || node.temperature < minTemperature || node.temperature > maxTemperature)) {
    reject('temperature', 'Expected a finite temperature from 0 to 2.');
  }
  if (options.allowLegacyApprovals !== true && Object.hasOwn(node, 'model') && node.model !== undefined && !isValidAgentModel(node.model)) {
    reject('model', 'Expected model to be a non-empty string without control characters.');
  }
  if (options.allowLegacyApprovals !== true && Object.hasOwn(node, 'taskQueue') && node.taskQueue !== undefined && !isValidAgentTaskQueue(node.taskQueue)) {
    reject('taskQueue', 'Expected taskQueue to be "flows-agent" when specified.');
  }
  if (
    options.allowLegacyApprovals !== true &&
    node.mutationPolicy !== 'warrant_required' &&
    Object.hasOwn(node, 'idempotencyKey') &&
    node.idempotencyKey !== undefined &&
    node.idempotencyKey !== null &&
    !validNonEmptyStringOrExpr(node.idempotencyKey)
  ) {
    reject('idempotencyKey', 'Expected idempotencyKey to be a non-empty string or valid $expr.');
  }
  const policy = node.mutationPolicy;
  if (policy === undefined || policy === 'read_only') {
    if (node.warrants !== undefined) reject('warrants', 'Warrants are only accepted with mutationPolicy warrant_required.');
    if (node.sideEffects !== undefined && node.sideEffects !== 'none') reject('sideEffects', 'A read_only agent loop must declare sideEffects none.');
  } else if (policy === 'warrant_required') {
    const warrants = isPlainRecord(node.warrants) ? Object.entries(node.warrants) : [];
    const warrantsValid = warrants.length > 0 && warrants.every(([tool, warrant]) =>
      toolsValid && tools.has(tool) && isPlainRecord(warrant) && Object.keys(warrant).length === 2 &&
      warrantRefApproval(warrant.warrantRef, approvals) !== undefined &&
      typeof warrant.schemaHash === 'string' && AGENT_LOOP_SCHEMA_HASH.test(warrant.schemaHash));
    if (!warrantsValid) reject('warrants', 'Expected an approval warrantRef such as steps.<approvalId>.output.warrant and a pinned sha256 schemaHash for each warranted allowed tool.');
    else if (warrants.some(([tool, warrant]) => warrantBindingConflict(tool, warrant as Record<string, unknown>, approvals, options.allowLegacyApprovals === true))) {
      reject('warrants', 'Warranted tool and schemaHash must match the approval governedTool and governedSchemaHash it references.');
    } else if (options.allowLegacyApprovals !== true && warrants.some(([, warrant]) => warrantMissingGovernedArgs(warrant as Record<string, unknown>, approvals))) {
      reject('warrants', 'An approval gating a warrant_required agent_loop must declare a non-empty governedArgs object.');
    } else if (
      options.allowLegacyApprovals !== true &&
      options.isApprovedDominator !== undefined &&
      warrants.some(([, warrant]) => {
        const approvalId = approvalWarrantRefId((warrant as Record<string, unknown>).warrantRef);
        return approvalId !== undefined && !options.isApprovedDominator!(approvalId);
      })
    ) {
      reject('warrants', 'A warrant_required agent_loop must be reached exclusively through the approved port of each referenced approval node.');
    }
    if (node.sideEffects !== 'non_idempotent') reject('sideEffects', 'A warrant_required agent loop must declare sideEffects non_idempotent.');
    if (!agentLoopDynamicKey(node.idempotencyKey)) reject('idempotencyKey', 'A warrant_required agent loop requires a dynamic $expr idempotencyKey.');
  } else {
    reject('mutationPolicy', 'Expected read_only or warrant_required.');
  }
  if (node.outputSchema !== undefined && !validFormInputSchema(node.outputSchema, 0, options)) {
    const patternIssue = findSchemaPatternIssue(node.outputSchema, options);
    reject(
      'outputSchema',
      patternIssue
        ? formatSchemaPatternIssue(patternIssue)
        : 'Expected an object schema in the safe Connect JSON Schema subset.',
    );
  }
  const stop = node.stopCondition;
  if (typeof stop === 'string') {
    if (stop.trim().length === 0 || [...stop].length > AGENT_LOOP_LIMITS.maxStopPhraseChars) reject('stopCondition', 'Expected a stop phrase of 1 to 256 characters or a filter.');
  } else if (stop !== undefined && !validateKernelFilter(stop).ok) {
    reject('stopCondition', 'Expected a stop phrase of 1 to 256 characters or a filter.');
  }
  if (!agentLoopExprsParse(node)) reject('$expr', 'Expected valid expression strings.');
  return issues;
}

export const LLM_NODE_LIMITS = {
  maxInstructionChars: 16_000,
  maxSystemChars: 16_000,
  maxTokens: [1, LLM_MAX_TOKENS],
  temperature: [0, 2],
  maxCostUsd: [0, LLM_MAX_COST_USD],
  timeoutMs: [1_000, 300_000],
} as const;
const LLM_NODE_NESTED_KEYS: ReadonlySet<string> = new Set([
  'provider',
  'model',
  'credentialRef',
  'endpointUrl',
  'baseUrl',
  'systemPrompt',
  'system',
  'maxTokens',
  'maxCostUsd',
  'temperature',
  'responseSchema',
]);
export interface LlmNodeIssue { readonly field: string; readonly message: string }
export interface LlmNodeValidationOptions extends SchemaPatternOptions {
  readonly allowLegacyWave4?: boolean;
  readonly allowLegacyApprovals?: boolean;
}

function validLlmCredentialRef(value: unknown, connectProfileSlug: string): boolean {
  if (isValidEnvCredentialRef(value)) return true;
  if (connectProfileSlug.trim()) return isValidConnectCredentialRef(value, connectProfileSlug);
  if (typeof value !== 'string' || !value.startsWith('connect:')) return false;
  const rest = value.slice('connect:'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return false;
  const profile = rest.slice(0, slash);
  return /^[a-z][a-z0-9_-]{1,62}$/.test(profile) && isValidConnectCredentialRef(value, profile);
}

export function llmNodeIssues(
  node: Record<string, unknown>,
  connectProfileSlug = '',
  options: LlmNodeValidationOptions = {},
): LlmNodeIssue[] {
  const issues: LlmNodeIssue[] = [];
  const reject = (field: string, message: string): void => { issues.push({ field, message }); };

  if (node.allowedTools !== undefined) {
    reject('allowedTools', 'type: "llm" nodes are single-shot LLM calls without tools; use type: "agent" or type: "agent_loop" when tool calling is needed.');
  }
  if (node.mutationPolicy !== undefined) {
    reject('mutationPolicy', 'type: "llm" nodes cannot declare mutationPolicy; use type: "agent" or type: "agent_loop" when tool calling or governed mutations are needed.');
  }
  if (node.warrants !== undefined) {
    reject('warrants', 'type: "llm" nodes cannot declare warrants; use type: "agent_loop" when governed tool mutations are needed.');
  }
  if (node.sideEffects !== undefined && node.sideEffects !== 'none') {
    reject('sideEffects', 'type: "llm" nodes are strictly pure LLM calls and only allow sideEffects: "none".');
  }
  const allowLegacyLlmInstructions =
    options.allowLegacyWave4 === true || options.allowLegacyApprovals === true;
  if (!agentLoopText(node.instructions, LLM_NODE_LIMITS.maxInstructionChars, allowLegacyLlmInstructions)) {
    reject('instructions', 'Expected non-empty instructions of at most 16000 characters or one $expr.');
  }

  const hasNestedLlm = node.llm !== undefined;
  let llmObj: Record<string, unknown> | null = null;
  if (hasNestedLlm) {
    if (!isPlainRecord(node.llm)) {
      reject('llm', 'llm must be an object.');
    } else {
      llmObj = node.llm;
      if (Object.keys(llmObj).some(key => !LLM_NODE_NESTED_KEYS.has(key))) {
        reject('llm', 'llm contains an unsupported key.');
      }
      if (node.provider !== undefined) {
        reject('provider', 'Set provider either at top-level or inside llm, not both.');
      }
      if (node.model !== undefined) {
        reject('model', 'Set model either at top-level or inside llm, not both.');
      }
      for (const field of ['credentialRef', 'maxTokens', 'temperature', 'maxCostUsd'] as const) {
        if (llmObj[field] !== undefined && node[field] !== undefined) {
          reject(`llm.${field}`, `Set ${field} either at top-level or inside llm, not both.`);
        }
      }
    }
  }

  if (!(hasNestedLlm && llmObj === null)) {
    const provider = llmObj !== null ? llmObj.provider : node.provider;
    const providerField = llmObj !== null ? 'llm.provider' : 'provider';
    if (typeof provider !== 'string' || !(LLM_PROVIDERS as readonly string[]).includes(provider)) {
      reject(providerField, `Expected provider to be one of: ${LLM_PROVIDERS.join(', ')}.`);
    }
    const model = llmObj !== null ? llmObj.model : node.model;
    const modelField = llmObj !== null ? 'llm.model' : 'model';
    if (!isValidLlmModelName(model)) {
      reject(modelField, 'Expected a non-empty valid model name (1..=128 safe characters).');
    }

    const endpointEntries: Array<readonly [string, unknown]> = [];
    if (node.endpointUrl !== undefined) endpointEntries.push(['endpointUrl', node.endpointUrl]);
    if (node.baseUrl !== undefined) endpointEntries.push(['baseUrl', node.baseUrl]);
    if (llmObj?.endpointUrl !== undefined) endpointEntries.push(['llm.endpointUrl', llmObj.endpointUrl]);
    if (llmObj?.baseUrl !== undefined) endpointEntries.push(['llm.baseUrl', llmObj.baseUrl]);
    if (endpointEntries.length > 1) {
      reject(endpointEntries[endpointEntries.length - 1]![0], 'Specify only one of endpointUrl or baseUrl (either at top-level or inside llm).');
    } else if (provider === 'gateway') {
      if (endpointEntries.length === 0) {
        reject(llmObj !== null ? 'llm.endpointUrl' : 'endpointUrl', 'The gateway provider requires a public https endpointUrl or baseUrl.');
      } else if (!isPublicHttpsUrl(endpointEntries[0]![1])) {
        reject(endpointEntries[0]![0], 'endpointUrl/baseUrl must be a public https URL without credentials or secret query parameters.');
      }
    } else if (endpointEntries.length === 1) {
      reject(endpointEntries[0]![0], 'endpointUrl/baseUrl is only allowed with the gateway provider.');
    }
  }

  const systemEntries: Array<readonly [string, unknown]> = [];
  if (node.system !== undefined) systemEntries.push(['system', node.system]);
  if (node.systemPrompt !== undefined) systemEntries.push(['systemPrompt', node.systemPrompt]);
  if (llmObj?.system !== undefined) systemEntries.push(['llm.system', llmObj.system]);
  if (llmObj?.systemPrompt !== undefined) systemEntries.push(['llm.systemPrompt', llmObj.systemPrompt]);
  if (systemEntries.length > 1) {
    reject(systemEntries[systemEntries.length - 1]![0], 'Specify only one of system or systemPrompt (either at top-level or inside llm).');
  } else if (systemEntries.length === 1) {
    const [sysField, sysVal] = systemEntries[0]!;
    const validSystem =
      (typeof sysVal === 'string' && [...sysVal].length <= LLM_NODE_LIMITS.maxSystemChars)
      || kernelExprSource(sysVal) !== null;
    if (!validSystem) {
      reject(sysField, 'Expected system prompt string of at most 16000 characters or one $expr.');
    }
  }

  const [credVal, credField] = llmObj?.credentialRef !== undefined
    ? [llmObj.credentialRef, 'llm.credentialRef']
    : [node.credentialRef, 'credentialRef'];
  if (credVal !== undefined && !validLlmCredentialRef(credVal, connectProfileSlug)) {
    reject(credField, 'credentialRef must be connect:<tenant.connectProfileSlug>/<key> or env:<NAME>, never a raw API key.');
  }

  const [maxTokensVal, maxTokensField] = llmObj?.maxTokens !== undefined
    ? [llmObj.maxTokens, 'llm.maxTokens']
    : [node.maxTokens, 'maxTokens'];
  if (maxTokensVal !== undefined
    && (typeof maxTokensVal !== 'number' || !Number.isSafeInteger(maxTokensVal) || Object.is(maxTokensVal, -0)
      || maxTokensVal < LLM_NODE_LIMITS.maxTokens[0] || maxTokensVal > LLM_NODE_LIMITS.maxTokens[1])) {
    reject(maxTokensField, `Expected an integer maxTokens from ${LLM_NODE_LIMITS.maxTokens[0]} to ${LLM_NODE_LIMITS.maxTokens[1]}.`);
  }

  const [tempVal, tempField] = llmObj?.temperature !== undefined
    ? [llmObj.temperature, 'llm.temperature']
    : [node.temperature, 'temperature'];
  if (tempVal !== undefined
    && (typeof tempVal !== 'number' || !Number.isFinite(tempVal)
      || tempVal < LLM_NODE_LIMITS.temperature[0] || tempVal > LLM_NODE_LIMITS.temperature[1])) {
    reject(tempField, 'Expected a finite temperature from 0 to 2.');
  }

  const [costVal, costField] = llmObj?.maxCostUsd !== undefined
    ? [llmObj.maxCostUsd, 'llm.maxCostUsd']
    : [node.maxCostUsd, 'maxCostUsd'];
  if (costVal !== undefined
    && (typeof costVal !== 'number' || !Number.isFinite(costVal)
      || costVal <= LLM_NODE_LIMITS.maxCostUsd[0] || costVal > LLM_NODE_LIMITS.maxCostUsd[1])) {
    reject(costField, `Expected a positive finite maxCostUsd up to ${LLM_NODE_LIMITS.maxCostUsd[1]}.`);
  }

  if (node.timeoutMs !== undefined
    && (typeof node.timeoutMs !== 'number' || !Number.isSafeInteger(node.timeoutMs) || Object.is(node.timeoutMs, -0)
      || node.timeoutMs < LLM_NODE_LIMITS.timeoutMs[0] || node.timeoutMs > LLM_NODE_LIMITS.timeoutMs[1])) {
    reject('timeoutMs', `Expected an integer timeout from ${LLM_NODE_LIMITS.timeoutMs[0]} to ${LLM_NODE_LIMITS.timeoutMs[1]} milliseconds.`);
  }

  if (node.outputSchema !== undefined && llmObj?.responseSchema !== undefined) {
    reject('llm.responseSchema', 'Set either outputSchema or llm.responseSchema, not both.');
  } else {
    const schemaEntry = node.outputSchema !== undefined
      ? (['outputSchema', node.outputSchema] as const)
      : llmObj?.responseSchema !== undefined
        ? (['llm.responseSchema', llmObj.responseSchema] as const)
        : null;
    if (schemaEntry !== null && !isValidLlmResponseSchema(schemaEntry[1], options)) {
      const patternIssue = findSchemaPatternIssue(schemaEntry[1], options);
      reject(
        schemaEntry[0],
        patternIssue
          ? formatSchemaPatternIssue(patternIssue)
          : 'Expected an object schema in the safe Connect JSON Schema subset.',
      );
    }
  }

  if (!agentLoopExprsParse(node)) reject('$expr', 'Expected valid expression strings.');
  return issues;
}

function validTransformSpec(spec: unknown): boolean {
  if (spec === 'Identity') return true;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return false;
  const entries = Object.entries(spec as Record<string, unknown>);
  if (entries.length !== 1) return false;
  const [variant, body] = entries[0]!;
  if (variant === 'Constant') return true;
  if (variant === 'Wrap') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    const keys = Object.keys(body as Record<string, unknown>);
    return keys.length === 1 && typeof (body as Record<string, unknown>).key === 'string' && ((body as Record<string, unknown>).key as string).length > 0;
  }
  if (variant === 'IntArithmetic') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    const obj = body as Record<string, unknown>;
    return Object.keys(obj).length === 2
      && (obj.op === 'Add' || obj.op === 'Sub' || obj.op === 'Mul')
      && typeof obj.operand === 'number'
      && Number.isSafeInteger(obj.operand);
  }
  return false;
}

export interface ToolSchemaPinDescriptor {
  readonly name: string;
  readonly schemaHash: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly readOnly?: boolean;
  readonly idempotent?: boolean;
  readonly nonIdempotent?: boolean;
}

function canonicalValuesEqual(a: unknown, b: unknown): boolean {
  try {
    return canonicalizeJson(a) === canonicalizeJson(b);
  } catch {
    return Object.is(a, b);
  }
}

export function schemaAllowsType(schema: unknown, target: string, nonEmptyString = false): boolean {
  if (typeof schema === 'boolean') return schema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  const rec = schema as Record<string, unknown>;
  if (rec.type !== undefined) {
    const typeMatches =
      typeof rec.type === 'string'
        ? rec.type === target
        : Array.isArray(rec.type) && rec.type.includes(target);
    if (!typeMatches) return false;
  }
  if (target === 'string') {
    const minLen = typeof rec.minLength === 'number' && Number.isSafeInteger(rec.minLength) ? rec.minLength : undefined;
    const maxLen = typeof rec.maxLength === 'number' && Number.isSafeInteger(rec.maxLength) ? rec.maxLength : undefined;
    const maxUtf8Bytes =
      typeof rec['x-maxUtf8Bytes'] === 'number' && Number.isSafeInteger(rec['x-maxUtf8Bytes'])
        ? rec['x-maxUtf8Bytes']
        : undefined;
    if (minLen !== undefined && maxLen !== undefined && minLen > maxLen) return false;
    if (minLen !== undefined && maxUtf8Bytes !== undefined && minLen > maxUtf8Bytes) return false;
    if (nonEmptyString && maxLen !== undefined && maxLen < 1) return false;
    if (nonEmptyString && maxUtf8Bytes !== undefined && maxUtf8Bytes < 1) return false;
  } else if (target === 'integer' || target === 'number') {
    const min = typeof rec.minimum === 'number' && Number.isFinite(rec.minimum) ? rec.minimum : undefined;
    const max = typeof rec.maximum === 'number' && Number.isFinite(rec.maximum) ? rec.maximum : undefined;
    if (min !== undefined && max !== undefined && min > max) return false;
  } else if (target === 'array') {
    const minItems = typeof rec.minItems === 'number' && Number.isSafeInteger(rec.minItems) ? rec.minItems : undefined;
    const maxItems = typeof rec.maxItems === 'number' && Number.isSafeInteger(rec.maxItems) ? rec.maxItems : undefined;
    if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) return false;
  }
  const valueFits = (value: unknown): boolean => {
    if (!matchesStaticType(value, target)) return false;
    if (typeof value === 'string') {
      if (!matchesStaticStringConstraints(value, rec, nonEmptyString)) return false;
    } else if (typeof value === 'number') {
      if (typeof rec.minimum === 'number' && value < rec.minimum) return false;
      if (typeof rec.maximum === 'number' && value > rec.maximum) return false;
    } else if (Array.isArray(value)) {
      if (typeof rec.minItems === 'number' && value.length < rec.minItems) return false;
      if (typeof rec.maxItems === 'number' && value.length > rec.maxItems) return false;
    }
    return true;
  };
  const hasConst = Object.hasOwn(rec, 'const');
  const hasEnum = Array.isArray(rec.enum);
  if (hasConst && hasEnum) {
    return (rec.enum as unknown[]).some(v => canonicalValuesEqual(v, rec.const)) && valueFits(rec.const);
  }
  if (hasConst) return valueFits(rec.const);
  if (hasEnum) return (rec.enum as unknown[]).some(valueFits);
  return true;
}

export function schemaAllowsScalarKey(schema: unknown): boolean {
  return (
    schemaAllowsType(schema, 'string', true) ||
    schemaAllowsType(schema, 'integer') ||
    schemaAllowsType(schema, 'number')
  );
}

function resolveSchemaDotPath(root: unknown, dotPath: string): { ok: true; schema: unknown } | { ok: false } {
  if (dotPath === '$') return { ok: true, schema: root };
  let current: unknown = root;
  for (const seg of dotPath.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return { ok: false };
    const rec = current as Record<string, unknown>;
    if (!schemaAllowsType(rec, 'object')) return { ok: false };
    const props = rec.properties && typeof rec.properties === 'object' && !Array.isArray(rec.properties)
      ? (rec.properties as Record<string, unknown>)
      : undefined;
    if (props && Object.hasOwn(props, seg)) {
      current = props[seg];
    } else if (rec.additionalProperties === false) {
      return { ok: false };
    } else if (rec.additionalProperties && typeof rec.additionalProperties === 'object' && !Array.isArray(rec.additionalProperties)) {
      current = rec.additionalProperties;
    } else {
      return { ok: true, schema: undefined };
    }
  }
  return { ok: true, schema: current };
}

export interface CallerLoopContext {
  readonly depth: number;
  readonly ambiguousScope: boolean;
  readonly varyingTriggerPaths: readonly (readonly string[])[];
  readonly nestedVaryingTriggerPaths: readonly (readonly string[])[];
  readonly literalOnlyTriggerPaths?: readonly (readonly string[])[];
}

export interface PureTsValidatorOptions {
  readonly strict?: boolean;
  readonly legacyHttpCompat?: boolean;
  readonly allowLegacyPatterns?: boolean;
  readonly allowLegacyApprovals?: boolean;
  readonly allowLegacyWave4?: boolean;
  readonly toolSchemas?: ReadonlyMap<string, ToolSchemaPinDescriptor>;
  readonly toolSchemasByProfile?: ReadonlyMap<string, ReadonlyMap<string, ToolSchemaPinDescriptor>>;
  readonly incompleteDiscoveryProfiles?: ReadonlySet<string>;
  readonly requireLiveReadOnlyVerification?: boolean;
  readonly externalSubflows?: Readonly<Record<string, unknown>>;
}

function isAlwaysNonNullTerm(term: KernelExprTerm): boolean {
  switch (term.kind) {
    case 'literal':
      return term.value !== null;
    case 'path':
      return term.segments.length === 2 && term.segments[0] === 'loop' && term.segments[1] === 'index';
    case 'concat':
    case 'unary':
      return true;
    case 'call':
      return term.fn !== 'at';
    case 'coalesce':
      return term.args.some(isAlwaysNonNullTerm);
  }
}

function isStaticallyNonStringTerm(term: KernelExprTerm): boolean {
  switch (term.kind) {
    case 'literal':
      return typeof term.value !== 'string';
    case 'path':
      return term.segments.length === 2 && term.segments[0] === 'loop' && term.segments[1] === 'index';
    case 'concat':
      return false;
    case 'coalesce': {
      if (term.args.length === 0) return false;
      for (const arg of term.args) {
        if (arg.kind === 'literal' && arg.value === null) continue;
        if (!isStaticallyNonStringTerm(arg)) return false;
        if (isAlwaysNonNullTerm(arg)) return true;
      }
      return true;
    }
    case 'unary':
      return term.fn === 'len' || term.fn === 'int';
    case 'call':
      return (
        term.fn === 'split' ||
        term.fn === 'contains' ||
        term.fn === 'starts_with' ||
        term.fn === 'ends_with' ||
        term.fn === 'add' ||
        term.fn === 'sub' ||
        term.fn === 'mul' ||
        term.fn === 'div' ||
        term.fn === 'round' ||
        term.fn === 'parse_float'
      );
  }
}

function termGuarantees(term: KernelExprTerm, matcher: (segments: readonly string[]) => boolean): boolean {
  switch (term.kind) {
    case 'literal':
      return false;
    case 'path':
      return matcher(term.segments);
    case 'concat':
      return term.args.some(arg => termGuarantees(arg, matcher));
    case 'coalesce': {
      let sawNonNull = false;
      for (const arg of term.args) {
        if (arg.kind === 'literal' && arg.value === null) continue;
        sawNonNull = true;
        if (!termGuarantees(arg, matcher)) return false;
        if (isAlwaysNonNullTerm(arg)) return true;
      }
      return sawNonNull;
    }
    case 'unary':
      return (term.fn === 'lower' || term.fn === 'upper' || term.fn === 'str') && termGuarantees(term.arg, matcher);
    case 'call':
      return (
        (term.fn === 'trim' || term.fn === 'json_stringify') &&
        term.args.length > 0 &&
        termGuarantees(term.args[0]!, matcher)
      );
  }
}

function exprGuaranteesDynamicIdentity(
  parsed: ParsedKernelExpr,
  literalOnlyItemPaths: readonly (readonly string[])[] = [],
  literalOnlyTriggerPaths: readonly (readonly string[])[] = [],
): boolean {
  return termGuarantees(parsed.root, segments => {
    if (segments[0] === 'trigger') {
      const rest = segments.slice(1);
      return !literalOnlyTriggerPaths.some(
        lit => lit.length <= rest.length && lit.every((part, idx) => rest[idx] === part),
      );
    }
    if (segments[0] === 'steps') return true;
    if (segments[0] !== 'loop') return false;
    if (segments[1] === 'item') {
      const rest = segments.slice(2);
      return !literalOnlyItemPaths.some(
        lit => lit.length <= rest.length && lit.every((part, idx) => rest[idx] === part),
      );
    }
    return true;
  });
}

function collectStaticLeafCanon(
  value: unknown,
  prefix: string[],
  depth: number,
  out: Map<string, { path: string[]; canon: string; isExpr: boolean; nonEmptyLit: boolean }>,
): void {
  if (depth > 12) return;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 1 && typeof rec.$expr === 'string') {
      try {
        out.set(JSON.stringify(prefix), { path: [...prefix], canon: canonicalizeJson(rec), isExpr: true, nonEmptyLit: false });
      } catch {
        // Ignore uncanonicalizable fragments; reported separately.
      }
      return;
    }
    if (Object.hasOwn(rec, '$expr') || Object.hasOwn(rec, '$secretRef')) return;
    for (const [k, v] of Object.entries(rec)) {
      collectStaticLeafCanon(v, [...prefix, k], depth + 1, out);
    }
    return;
  }
  const nonEmptyLit =
    (typeof value === 'string' && value.trim().length > 0) ||
    typeof value === 'number' ||
    typeof value === 'boolean';
  try {
    out.set(JSON.stringify(prefix), { path: [...prefix], canon: canonicalizeJson(value), isExpr: false, nonEmptyLit });
  } catch {
    // Ignore uncanonicalizable fragments; reported separately.
  }
}

function analyzeInlineArrayItemPaths(itemsVal: unknown): { excluded: string[][]; literalOnly: string[][] } {
  if (!Array.isArray(itemsVal) || itemsVal.length === 0) return { excluded: [], literalOnly: [] };
  const byPath = new Map<string, { path: string[]; count: number; uniq: Set<string>; hasExpr: boolean; hasLiteral: boolean; allNonEmptyLit: boolean }>();
  for (const item of itemsVal) {
    const leaves = new Map<string, { path: string[]; canon: string; isExpr: boolean; nonEmptyLit: boolean }>();
    collectStaticLeafCanon(item, [], 0, leaves);
    for (const [key, { path, canon, isExpr, nonEmptyLit }] of leaves) {
      let slot = byPath.get(key);
      if (!slot) {
        slot = { path, count: 0, uniq: new Set(), hasExpr: false, hasLiteral: false, allNonEmptyLit: true };
        byPath.set(key, slot);
      }
      slot.count += 1;
      slot.uniq.add(canon);
      if (isExpr) {
        slot.hasExpr = true;
      } else {
        slot.hasLiteral = true;
        if (!nonEmptyLit) slot.allNonEmptyLit = false;
      }
    }
  }
  const elemCount = itemsVal.length;
  const excluded: string[][] = [];
  const literalOnly: string[][] = [];
  for (const { path, count, uniq, hasExpr, hasLiteral, allNonEmptyLit } of byPath.values()) {
    if (!hasExpr) literalOnly.push(path);
    const mixed = hasExpr && hasLiteral;
    const missing = count < elemCount;
    const duplicate = elemCount >= 2 && uniq.size < elemCount;
    const emptyLit = !hasExpr && !allNonEmptyLit;
    if (mixed || missing || duplicate || emptyLit) excluded.push(path);
  }
  return { excluded, literalOnly };
}

function itemsOuterIndependent(itemsVal: unknown): boolean {
  const hasOuterDep = (val: unknown, depth: number): boolean => {
    if (depth > 12) return true;
    if (Array.isArray(val)) return val.some(item => hasOuterDep(item, depth + 1));
    if (val && typeof val === 'object') {
      const rec = val as Record<string, unknown>;
      if (typeof rec.$expr === 'string') {
        try {
          const parsed = parseKernelExpr(rec.$expr);
          return parsed.paths.some(p => p[0] === 'loop' || p[0] === 'steps');
        } catch {
          return true;
        }
      }
      return Object.values(rec).some(v => hasOuterDep(v, depth + 1));
    }
    return false;
  };
  return itemsVal !== undefined && !hasOuterDep(itemsVal, 0);
}

function exprGuaranteesLoopIdentity(
  parsed: ParsedKernelExpr,
  requireLoopItem: boolean,
  excludedItemPaths: readonly (readonly string[])[] = [],
): boolean {
  return termGuarantees(parsed.root, segments => {
    if (segments[0] !== 'loop') return false;
    if (segments[1] === 'item') {
      const rest = segments.slice(2);
      return !excludedItemPaths.some(
        excl => excl.length <= rest.length && excl.every((seg, idx) => rest[idx] === seg),
      );
    }
    return !requireLoopItem;
  });
}

function exprGuaranteesTriggerPaths(
  parsed: ParsedKernelExpr,
  varyingPaths: readonly (readonly string[])[],
): boolean {
  if (varyingPaths.length === 0) return false;
  return termGuarantees(parsed.root, segments => {
    if (segments[0] !== 'trigger') return false;
    const suffix = segments.slice(1);
    return varyingPaths.some(
      prefix => suffix.length >= prefix.length && prefix.every((part, idx) => suffix[idx] === part),
    );
  });
}

function intersectPrefixAware(left: readonly string[][], right: readonly string[][]): string[][] {
  const out = new Map<string, string[]>();
  const isPrefix = (a: readonly string[], b: readonly string[]) =>
    a.length <= b.length && a.every((seg, idx) => seg === b[idx]);
  for (const p of left) {
    if (right.some(q => isPrefix(q, p))) out.set(JSON.stringify(p), p);
  }
  for (const q of right) {
    if (left.some(p => isPrefix(p, q))) out.set(JSON.stringify(q), q);
  }
  return [...out.values()];
}

function forwardedTriggerDescendants(
  term: KernelExprTerm,
  varyingPaths: readonly (readonly string[])[],
): string[][] {
  if (varyingPaths.length === 0) return [];
  if (term.kind === 'path') {
    if (term.segments[0] !== 'trigger') return [];
    const src = term.segments.slice(1);
    const out = new Map<string, string[]>();
    for (const p of varyingPaths) {
      if (p.length <= src.length && p.every((seg, idx) => src[idx] === seg)) {
        out.set('[]', []);
      } else if (p.length > src.length && src.every((seg, idx) => p[idx] === seg)) {
        const tail = p.slice(src.length);
        out.set(JSON.stringify(tail), tail);
      }
    }
    return [...out.values()];
  }
  if (term.kind === 'coalesce') {
    let acc: string[][] | null = null;
    for (const arg of term.args) {
      if (arg.kind === 'literal' && arg.value === null) continue;
      const nextList = forwardedTriggerDescendants(arg, varyingPaths);
      acc = acc === null ? nextList : intersectPrefixAware(acc, nextList);
      if (isAlwaysNonNullTerm(arg)) break;
    }
    return acc ?? [];
  }
  return [];
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

function extractSubflowCallerLoop(
  rawInput: unknown,
  localLoopDepth: number,
  totalAmbiguous: boolean,
  callerLoop: CallerLoopContext | undefined,
  localExcluded: readonly (readonly string[])[] = [],
  localLiteralOnly: readonly (readonly string[])[] = [],
  localOuterIndependent = false,
): CallerLoopContext | undefined {
  const totalDepth = localLoopDepth + (callerLoop?.depth ?? 0);
  if (totalDepth === 0 && !totalAmbiguous) return undefined;
  const varying: string[][] = [];
  const nestedVarying: string[][] = [];
  const literalOnlyTriggers: string[][] = [];
  const callerLit = callerLoop?.literalOnlyTriggerPaths ?? [];
  const walk = (value: unknown, prefix: string[], depth: number): void => {
    if (depth > 8) return;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      if (prefix.length > 0) literalOnlyTriggers.push([...prefix]);
      return;
    }
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 1 && typeof rec.$expr === 'string') {
      try {
        const parsed = parseKernelExpr(rec.$expr);
        const callerPaths = callerLoop
          ? (callerLoop.depth >= 2 ? callerLoop.nestedVaryingTriggerPaths : callerLoop.varyingTriggerPaths)
          : undefined;
        const uniqueLocal = !localOuterIndependent && exprGuaranteesLoopIdentity(parsed, true, localExcluded);
        const localAny = exprGuaranteesLoopIdentity(parsed, false, localExcluded);
        let varies1 = false;
        let variesNested = false;
        if (localLoopDepth === 0) {
          varies1 = callerPaths ? exprGuaranteesTriggerPaths(parsed, callerPaths) : false;
          variesNested = varies1;
        } else if (!callerPaths) {
          varies1 = localLoopDepth === 1 ? localAny : uniqueLocal;
          variesNested = uniqueLocal;
        } else if (localLoopDepth === 1) {
          const outerAndInner =
            exprGuaranteesTriggerPaths(parsed, callerPaths) && localAny;
          varies1 = uniqueLocal || outerAndInner;
          variesNested = varies1;
        } else {
          varies1 = uniqueLocal;
          variesNested = uniqueLocal;
        }
        if (varies1) varying.push([...prefix]);
        if (variesNested) nestedVarying.push([...prefix]);
        if (prefix.length > 0 && !exprGuaranteesDynamicIdentity(parsed, localLiteralOnly, callerLit)) {
          literalOnlyTriggers.push([...prefix]);
        }
        if (localLoopDepth === 0 && callerPaths) {
          for (const tail of forwardedTriggerDescendants(parsed.root, callerPaths)) {
            const dest = [...prefix, ...tail];
            varying.push(dest);
            nestedVarying.push(dest);
          }
        }
      } catch {
        // Expression syntax errors are reported by inspect().
      }
      return;
    }
    if (Object.hasOwn(rec, '$expr') || Object.hasOwn(rec, '$secretRef')) return;
    for (const [k, child] of Object.entries(rec)) {
      walk(child, [...prefix, k], depth + 1);
    }
  };
  if (rawInput !== undefined) walk(rawInput, [], 0);
  return {
    depth: totalDepth,
    ambiguousScope: totalAmbiguous,
    varyingTriggerPaths: varying,
    nestedVaryingTriggerPaths: nestedVarying,
    literalOnlyTriggerPaths: literalOnlyTriggers,
  };
}

function extractParallelBranchName(entry: unknown): string | null {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const rec = entry as Record<string, unknown>;
    if (typeof rec.name === 'string') return rec.name;
    if (typeof rec.port === 'string') return rec.port;
  }
  return null;
}

interface SubflowValidationMemo {
  expansions: number;
  readonly cache: Map<string, FlowValidationResult>;
}

const MAX_SUBFLOW_EXPANSIONS = 64;
const MAX_SUBFLOW_FINDINGS = 200;

function callerLoopMemoKey(callerLoop: CallerLoopContext | undefined): string {
  if (!callerLoop) return 'null';
  const sortPaths = (paths: readonly (readonly string[])[]): string[] =>
    paths.map(p => JSON.stringify(p)).sort();
  return JSON.stringify([
    callerLoop.depth,
    callerLoop.ambiguousScope,
    sortPaths(callerLoop.varyingTriggerPaths),
    sortPaths(callerLoop.nestedVaryingTriggerPaths),
    sortPaths(callerLoop.literalOnlyTriggerPaths ?? []),
  ]);
}

export class PureTsFlowValidator implements FlowValidatorPort {
  constructor(private readonly options: PureTsValidatorOptions = {}) {}

  validateFlow(
    definition: unknown,
    depth = 0,
    callerLoop?: CallerLoopContext,
    memo?: SubflowValidationMemo,
  ): FlowValidationResult {
    const activeMemo: SubflowValidationMemo = memo ?? { expansions: 0, cache: new Map() };
    const findings: FlowValidationFinding[] = [];
    let forcedInvalid = false;
    const add = (rule: string, path: string, message: string, severity: 'error' | 'warning' = 'error'): void => { findings.push({ rule, severity, path, message }); };
    try { canonicalizeJson(definition); } catch (e) { add('R10_NO_RAW_SECRETS', '$', e instanceof Error ? e.message : 'Invalid JSON'); return { ok: false, findings }; }
    for (const f of scanRawSecrets(definition)) add('R10_NO_RAW_SECRETS', f.path, f.message);
    if (findings.length) return { ok: false, findings };
    const parsed = flowDefinitionSchema.safeParse(definition);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) add('R01_GRAPH_IDS_AND_PORTS', '$.' + issue.path.join('.'), issue.message);
      return { ok: false, findings };
    }
    const patternOpts: SchemaPatternOptions = { allowLegacyPatterns: this.options.allowLegacyPatterns === true };
    for (const f of validateWave4Contracts(definition, {
      ...patternOpts,
      allowLegacyApprovals: this.options.allowLegacyApprovals === true,
      allowLegacyWave4: this.options.allowLegacyWave4 === true,
    })) add(f.rule, f.path, f.message);
    const original = parsed.data;
    const expandedNodes = [...original.nodes];
    const expandedEdges = [...original.edges];
    const nodeSchema = z.object({ id, type: z.enum(nodeTypes) }).passthrough();
    const edgeSchema = z.object({ from: id, port: z.string().min(1).max(64), to: id }).strict();
    const legacyCompat = this.options.legacyHttpCompat === true;
    let graphSizeExceeded = !legacyCompat && expandedNodes.length > 200;
    const expandBody = (node: typeof original.nodes[number], path: string): void => {
      if (graphSizeExceeded || node.type !== 'for_each' || node.body === undefined) return;
      let children: unknown[]; let rawEdges: unknown[]; let entry: unknown; let explicitEdges = false;
      if (Array.isArray(node.body)) {
        children = node.body;
        if (!legacyCompat && expandedNodes.length + children.length > 200) {
          add('GRAPH_SIZE', path, 'Too many nodes including loop bodies (max 200).');
          graphSizeExceeded = true;
          return;
        }
        rawEdges = []; entry = (children[0] as { id?: unknown } | undefined)?.id;
        for (let i = 1; i < children.length; i++) rawEdges.push({ from: (children[i - 1] as { id?: unknown })?.id, port: 'out', to: (children[i] as { id?: unknown })?.id });
      } else if (
        node.body &&
        typeof node.body === 'object' &&
        Array.isArray((node.body as Record<string, unknown>).nodes) &&
        ((node.body as Record<string, unknown>).edges === undefined ||
          Array.isArray((node.body as Record<string, unknown>).edges))
      ) {
        const body = node.body as { nodes: unknown[]; edges?: unknown[]; entry?: unknown };
        children = body.nodes;
        if (!legacyCompat && expandedNodes.length + children.length > 200) {
          add('GRAPH_SIZE', path, 'Too many nodes including loop bodies (max 200).');
          graphSizeExceeded = true;
          return;
        }
        if (body.edges === undefined) {
          rawEdges = [];
          for (let i = 1; i < children.length; i++) {
            rawEdges.push({
              from: (children[i - 1] as { id?: unknown })?.id,
              port: 'out',
              to: (children[i] as { id?: unknown })?.id,
            });
          }
        } else {
          rawEdges = body.edges;
          explicitEdges = true;
        }
        entry = body.entry === undefined ? (children[0] as { id?: unknown } | undefined)?.id : body.entry;
      } else { add('R01_GRAPH_IDS_AND_PORTS', path, 'Invalid inline loop body'); return; }
      const childIds = new Set<string>();
      const childrenParsed = children.map((child, i) => {
        const parsedChild = nodeSchema.safeParse(child);
        if (!parsedChild.success) { add('R01_GRAPH_IDS_AND_PORTS', `${path}.nodes.${i}`, 'Invalid inline node'); return null; }
        childIds.add(parsedChild.data.id);
        return parsedChild.data;
      });
      if (!explicitEdges && childrenParsed.some(child => child?.type === 'agent_loop')) {
        for (const [i, child] of childrenParsed.entries()) {
          if (child?.type === 'approval') {
            add('INVALID_APPROVAL_SCOPE', Array.isArray(node.body) ? `${path}.${i}` : `${path}.nodes.${i}`, 'An approval inside a for_each body requires an explicit graph-form body whose edges route its approved port to each governed step.');
          }
        }
      }
      if (children.length && (typeof entry !== 'string' || !childIds.has(entry))) add('R01_GRAPH_IDS_AND_PORTS', path, 'Invalid inline entry');
      else if (typeof entry === 'string') expandedEdges.push({ from: node.id, port: 'item', to: entry });
      for (const [i, edge] of rawEdges.entries()) {
        const parsedEdge = edgeSchema.safeParse(edge);
        if (!parsedEdge.success) add('R01_GRAPH_IDS_AND_PORTS', `${path}.edges.${i}`, 'Invalid inline edge');
        else if (!childIds.has(parsedEdge.data.from) || !childIds.has(parsedEdge.data.to)) add('R01_GRAPH_IDS_AND_PORTS', `${path}.edges.${i}`, 'Edge endpoint outside inline body');
        else expandedEdges.push(parsedEdge.data);
      }
      for (const [i, child] of childrenParsed.entries()) {
        if (graphSizeExceeded) return;
        if (child) {
          expandedNodes.push(child);
          if (!legacyCompat && expandedNodes.length > 200) {
            add('GRAPH_SIZE', `${path}.nodes.${i}`, 'Too many nodes including loop bodies (max 200).');
            graphSizeExceeded = true;
            return;
          }
          expandBody(child, `${path}.nodes.${i}.body`);
        }
      }
    };
    for (const [i, node] of original.nodes.entries()) {
      expandBody(node, `$.nodes.${i}.body`);
      if (graphSizeExceeded) return { ok: false, findings };
    }
    if (!legacyCompat && expandedNodes.length > 200) {
      add('GRAPH_SIZE', '$.nodes', 'Too many nodes including loop bodies (max 200).');
      return { ok: false, findings };
    }
    const flow = { ...original, nodes: expandedNodes, edges: expandedEdges };
    const nodes = new Map(flow.nodes.map(n => [n.id, n]));
    const ids = new Set<string>([flow.trigger.id]);
    if (['__proto__', 'constructor', 'prototype'].includes(flow.trigger.id)) add('R01_GRAPH_IDS_AND_PORTS', '$.trigger.id', 'Reserved ID');
    flow.nodes.forEach((n, i) => { if (ids.has(n.id)) add('R01_GRAPH_IDS_AND_PORTS', `$.nodes.${i}.id`, 'Duplicate ID'); if (['__proto__', 'constructor', 'prototype'].includes(n.id)) add('R01_GRAPH_IDS_AND_PORTS', `$.nodes.${i}.id`, 'Reserved ID'); ids.add(n.id); });
    const parallelBranchPortFlags = new Map<string, boolean>();
    for (const edge of flow.edges) {
      const src = nodes.get(edge.from);
      if (src?.type === 'parallel' && !Array.isArray(src.branches) && edge.port.startsWith('branch_') && edge.port.length > 'branch_'.length) {
        parallelBranchPortFlags.set(edge.from, true);
      }
    }
    const outgoing = new Map<string, string[]>(); const incoming = new Map<string, string[]>();
    for (const [i, edge] of flow.edges.entries()) {
      if (!ids.has(edge.from) || !nodes.has(edge.to)) { add('R01_GRAPH_IDS_AND_PORTS', `$.edges.${i}`, 'Edge endpoint does not exist'); continue; }
      const source = nodes.get(edge.from);
      let ports: string[] = ['out'];
      if (source?.type === 'branch') ports = ['true', 'false'];
      else if (source?.type === 'approval') ports = ['approved', 'rejected', 'expired'];
      else if (source?.type === 'hold_until') ports = ['matched', 'timeout'];
      else if (source?.type === 'for_each') ports = this.options.strict ? ['item', 'done', 'after_loop', 'out'] : ['body', 'item', 'done', 'after_loop', 'out'];
      else if (source?.type === 'parallel') {
        if (Array.isArray(source.branches)) {
          ports = source.branches
            .map(extractParallelBranchName)
            .filter((v): v is string => v !== null);
        } else {
          const hasBranchPorts = parallelBranchPortFlags.get(edge.from) === true;
          ports = hasBranchPorts ? [] : ['out'];
          if (edge.port.startsWith('branch_') && edge.port.length > 'branch_'.length) {
            ports = [...ports, edge.port];
          }
        }
      }
      else if (source?.type === 'switch') ports = ['default', ...(Array.isArray(source.cases) ? source.cases.flatMap(c => typeof c === 'string' ? [c] : typeof c === 'object' && c !== null ? (typeof (c as Record<string, unknown>).port === 'string' ? [String((c as Record<string, unknown>).port)] : typeof (c as Record<string, unknown>).name === 'string' ? [String((c as Record<string, unknown>).name)] : []) : []) : [])];
      if (source && typeof source.onError === 'object' && source.onError !== null && (source.onError as Record<string, unknown>).strategy === 'route') ports = [...ports, 'error'];
      if (!ports.includes(edge.port)) add('R01_GRAPH_IDS_AND_PORTS', `$.edges.${i}.port`, 'Invalid source port');
      outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]); incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge.from]);
    }
    const descendants = (start: string): Set<string> => {
      const seen = new Set<string>(); const pending = [...(outgoing.get(start) ?? [])];
      while (pending.length) { const next = pending.pop(); if (next === undefined || seen.has(next)) continue; seen.add(next); pending.push(...(outgoing.get(next) ?? [])); }
      return seen;
    };
    const reachable = descendants(flow.trigger.id);
    for (const n of flow.nodes) if (!reachable.has(n.id)) add('R02_ACYCLIC_AND_REACHABLE', '$.nodes', `Node ${n.id} is unreachable`);
    for (const nodeId of ids) if (descendants(nodeId).has(nodeId)) { add('R02_ACYCLIC_AND_REACHABLE', '$.edges', 'Graph contains a cycle'); break; }
    const ancestors = (nodeId: string): Set<string> => {
      const found = new Set<string>(); const pending = [...(incoming.get(nodeId) ?? [])];
      while (pending.length) { const next = pending.pop(); if (next === undefined || found.has(next)) continue; found.add(next); pending.push(...(incoming.get(next) ?? [])); }
      found.delete(nodeId); return found;
    };
    const incomingEdges = new Map<string, Array<{ from: string; port: string }>>();
    for (const edge of flow.edges) {
      if (!ids.has(edge.from) || !nodes.has(edge.to)) continue;
      incomingEdges.set(edge.to, [...(incomingEdges.get(edge.to) ?? []), { from: edge.from, port: edge.port }]);
    }
    const outputAncestorsMap = new Map<string, Set<string>>();
    const outputDominatorsMap = new Map<string, Set<string>>();
    outputAncestorsMap.set(flow.trigger.id, new Set());
    outputDominatorsMap.set(flow.trigger.id, new Set());
    const indeg = new Map<string, number>();
    for (const idKey of ids) indeg.set(idKey, 0);
    for (const edge of flow.edges) {
      if (ids.has(edge.from) && nodes.has(edge.to)) indeg.set(edge.to, (indeg.get(edge.to) ?? 0) + 1);
    }
    const topoQueue = [...ids].filter(k => (indeg.get(k) ?? 0) === 0);
    const topoOrder: string[] = [];
    while (topoQueue.length) {
      const cur = topoQueue.shift()!;
      topoOrder.push(cur);
      for (const nxt of outgoing.get(cur) ?? []) {
        const nextDeg = (indeg.get(nxt) ?? 0) - 1;
        indeg.set(nxt, nextDeg);
        if (nextDeg === 0) topoQueue.push(nxt);
      }
    }
    for (const cur of topoOrder) {
      if (cur === flow.trigger.id) continue;
      const inc = (incomingEdges.get(cur) ?? []).filter(e => e.from === flow.trigger.id || reachable.has(e.from));
      if (inc.length === 0) continue;
      const anc = new Set<string>();
      let dom: Set<string> | null = null;
      for (const edge of inc) {
        const srcAnc = new Set(outputAncestorsMap.get(edge.from) ?? []);
        const srcDom = new Set(outputDominatorsMap.get(edge.from) ?? []);
        if (edge.from !== flow.trigger.id && edge.port !== 'error') {
          srcAnc.add(edge.from);
          srcDom.add(edge.from);
        }
        for (const a of srcAnc) anc.add(a);
        if (dom === null) {
          dom = srcDom;
        } else {
          for (const d of [...dom]) {
            if (!srcDom.has(d)) dom.delete(d);
          }
        }
      }
      outputAncestorsMap.set(cur, anc);
      outputDominatorsMap.set(cur, dom ?? new Set());
    }
    const inspect = (value: unknown, path: string, nodeId: string | undefined, inLoop: boolean, strictKernel = false): void => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { value.forEach((v, i) => inspect(v, `${path}.${i}`, nodeId, inLoop, strictKernel)); return; }
      const obj = value as Record<string, unknown>;
      if ('$expr' in obj) {
        try {
          if (Object.keys(obj).length !== 1 || typeof obj.$expr !== 'string') throw new Error('Invalid expression object');
          let paths: readonly (readonly string[])[];
          let parsedStepRefs: readonly { readonly stepId: string; readonly isOutput: boolean; readonly inCoalesce: boolean }[] | null = null;
          if (strictKernel) {
            const parsedKernel = parseKernelExpr(obj.$expr);
            paths = parsedKernel.paths;
            parsedStepRefs = parsedKernel.stepRefs;
          } else {
            try {
              const parsedKernel = parseKernelExpr(obj.$expr);
              paths = parsedKernel.paths;
              parsedStepRefs = parsedKernel.stepRefs;
            } catch {
              paths = expressionPaths(obj.$expr);
            }
          }
          for (const p of paths) {
            if (p[0] === 'trigger' || p[0] === 'vars') continue;
            if (p[0] === 'loop' && inLoop && (p[1] === 'item' || (p[1] === 'index' && p.length === 2))) continue;
            if (p[0] === 'steps' && nodeId && p[1] && ancestors(nodeId).has(p[1])) continue;
            throw new Error('Expression references an unavailable value');
          }
          if (parsedStepRefs && nodeId) {
            const outAnc = outputAncestorsMap.get(nodeId) ?? new Set<string>();
            const outDom = outputDominatorsMap.get(nodeId) ?? new Set<string>();
            for (const ref of parsedStepRefs) {
              if (!ref.isOutput) continue;
              if (!outAnc.has(ref.stepId)) {
                throw new Error('ERROR_PORT_OUTPUT: Step output is unavailable on its error path');
              }
              if (!ref.inCoalesce && !outDom.has(ref.stepId)) {
                throw new Error('NON_DOMINATING_STEP_REF: Use coalesce for a step output unavailable on some paths');
              }
            }
          }
        } catch (err) { add('R03_EXPR_SYNTAX_AND_REFS', path, err instanceof Error ? err.message : 'Invalid expression'); }
      }
      for (const [key, child] of Object.entries(obj)) if (key !== '$expr') inspect(child, `${path}.${key}`, nodeId, inLoop, strictKernel);
    };
    inspect(flow.trigger, '$.trigger', undefined, false);
    if (flow.trigger.cron !== undefined && !isValidFiveFieldCron(flow.trigger.cron)) {
      add('R01_GRAPH_IDS_AND_PORTS', '$.trigger.cron', 'Cron must be a valid 5-field cron expression.');
    }
    if (flow.trigger.timezone !== undefined && (!trimAsciiWs(flow.trigger.timezone) || [...flow.trigger.timezone].length > 64)) {
      add('R01_GRAPH_IDS_AND_PORTS', '$.trigger.timezone', 'Timezone must be a non-empty string up to 64 characters.');
    }
    if (flow.trigger.filter !== undefined && !validateFilterAst(flow.trigger.filter)) add('R04_FILTER_AST', '$.trigger.filter', 'Invalid filter');
    const isValidIdentSeg = (s: unknown): s is string =>
      typeof s === 'string' &&
      s.length >= 1 &&
      s.length <= 64 &&
      !/^(?:__proto__|prototype|constructor)$/.test(s) &&
      /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(s);
    const isSafeTriggerPath = (s: unknown): s is string => {
      if (typeof s !== 'string' || s.length === 0 || s.length > 256) return false;
      const parts = s.split('.');
      return parts.length >= 1 && parts.length <= 8 && parts.every(isValidIdentSeg);
    };
    const isSafeIntInRange = (v: unknown, min: number, max: number): boolean =>
      typeof v === 'number' && Number.isSafeInteger(v) && !Object.is(v, -0) && v >= min && v <= max;
    const activeToolSchemas =
      this.options.toolSchemasByProfile !== undefined
        ? (this.options.toolSchemasByProfile.get(flow.tenant.connectProfileSlug) ??
          (this.options.requireLiveReadOnlyVerification ? new Map<string, ToolSchemaPinDescriptor>() : this.options.toolSchemas))
        : this.options.toolSchemas;
    const profileDiscoveryIncomplete =
      this.options.incompleteDiscoveryProfiles?.has(flow.tenant.connectProfileSlug) === true;
    const checkConnectSecretHeaders = (headersObj: Record<string, unknown>, basePath: string): void => {
      for (const [hk, hv] of Object.entries(headersObj)) {
        if (hv && typeof hv === 'object' && !Array.isArray(hv) && typeof (hv as Record<string, unknown>).$secretRef === 'string') {
          const ref = (hv as Record<string, unknown>).$secretRef as string;
          if (!ref.startsWith('connect:')) continue;
          const tail = ref.slice('connect:'.length);
          if (tail.length > 161) {
            add('INVALID_SECRET_REF', `${basePath}.${hk}`, 'Connect secretRef path must be at most 161 characters.');
            continue;
          }
          const slash = tail.indexOf('/');
          if (slash <= 0) {
            add('FORBIDDEN_SECRET_PROFILE', `${basePath}.${hk}`, 'Connect secretRef must use connect:<profile>/<key> matching tenant.connectProfileSlug.');
            continue;
          }
          const profile = tail.slice(0, slash);
          const key = tail.slice(slash + 1);
          if (profile !== flow.tenant.connectProfileSlug) {
            add('FORBIDDEN_SECRET_PROFILE', `${basePath}.${hk}`, 'Connect secretRef profile must match tenant.connectProfileSlug.');
          } else if (!isValidConnectSecretKey(key)) {
            add('INVALID_SECRET_REF', `${basePath}.${hk}`, 'Connect secretRef key must be 1..=128 safe path characters starting with an ASCII letter.');
          }
        }
      }
    };
    if (flow.trigger.type === 'poll') {
      const trig = flow.trigger as Record<string, unknown>;
      const hasCron = trig.cron !== undefined;
      const hasInterval = trig.intervalSec !== undefined;
      if (hasCron === hasInterval) {
        add('INVALID_POLL_TRIGGER', '$.trigger', 'Poll trigger requires exactly one of cron or intervalSec.');
      }
      if (hasInterval && !isSafeIntInRange(trig.intervalSec, 30, 86_400)) {
        add('INVALID_POLL_TRIGGER', '$.trigger.intervalSec', 'intervalSec must be an integer between 30 and 86400.');
      }
      const source = trig.source;
      if (!source || typeof source !== 'object' || Array.isArray(source)) {
        add('INVALID_POLL_TRIGGER', '$.trigger.source', 'Poll trigger requires a source object.');
      } else {
        const src = source as Record<string, unknown>;
        if (src.kind === 'connect_tool') {
          if (typeof src.tool !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(src.tool)) {
            add('INVALID_POLL_TRIGGER', '$.trigger.source.tool', 'Connect poll source requires a valid tool name.');
          }
          if (typeof src.schemaHash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(src.schemaHash)) {
            add('INVALID_POLL_TRIGGER', '$.trigger.source.schemaHash', 'Connect poll source requires a pinned sha256 schemaHash.');
          }
          if (src.args !== undefined && (!src.args || typeof src.args !== 'object' || Array.isArray(src.args))) {
            add('INVALID_POLL_TRIGGER', '$.trigger.source.args', 'Connect poll source args must be an object.');
          } else if (src.args !== undefined && containsRuntimeTemplate(src.args)) {
            add('INVALID_ARGUMENTS', '$.trigger.source.args', 'Static poll arguments cannot contain $expr or $secretRef objects.');
          }
          if (src.cursorParam !== undefined) {
            if (!isValidIdentSeg(src.cursorParam)) {
              add('INVALID_POLL_TRIGGER', '$.trigger.source.cursorParam', 'cursorParam must be a safe identifier.');
            } else if (src.args && typeof src.args === 'object' && !Array.isArray(src.args) && Object.hasOwn(src.args, src.cursorParam)) {
              add('INVALID_POLL_TRIGGER', '$.trigger.source.cursorParam', 'cursorParam cannot collide with a static key in source.args.');
            }
          }
          if (src.sideEffects !== undefined && src.sideEffects !== 'none') {
            add('INVALID_POLL_TRIGGER', '$.trigger.source.sideEffects', 'Poll sources must be read-only (sideEffects: none).');
          }
          if (typeof src.tool === 'string' && activeToolSchemas) {
            const desc = activeToolSchemas.get(src.tool);
            if (!desc) {
              if (profileDiscoveryIncomplete) {
                add('CONNECT_DISCOVERY_INCOMPLETE', '$.trigger.source.tool', 'Live Connect tool discovery was truncated or skipped tools; cannot verify poll tool classification.');
              } else {
                add('UNKNOWN_TOOL', '$.trigger.source.tool', 'Connect poll source must reference a known trusted read-only tool.');
              }
            } else {
              if (desc.readOnly !== true) {
                add('INVALID_POLL_TRIGGER', '$.trigger.source.tool', 'Connect poll source must reference a tool with trusted readOnly metadata.');
              }
              if (typeof src.schemaHash === 'string' && src.schemaHash !== desc.schemaHash) {
                add('SCHEMA_HASH_MISMATCH', '$.trigger.source', 'Poll tool name or schema hash does not match the Connect descriptor.');
              }
              const pollArgs = Object.hasOwn(src, 'args') ? src.args : {};
              if (!matchesStaticToolSchema(pollArgs, desc.inputSchema, 0, false)) {
                add('INVALID_ARGUMENTS', '$.trigger.source.args', 'Static poll arguments violate the tool input schema.');
              }
              if (typeof src.cursorParam === 'string' && isValidIdentSeg(src.cursorParam)) {
                const inSchema = desc.inputSchema as Record<string, unknown>;
                const required = Array.isArray(inSchema.required) ? inSchema.required : [];
                const inProps = inSchema.properties && typeof inSchema.properties === 'object' && !Array.isArray(inSchema.properties)
                  ? (inSchema.properties as Record<string, unknown>)
                  : undefined;
                if (required.includes(src.cursorParam)) {
                  add('INVALID_POLL_TRIGGER', '$.trigger.source.cursorParam', 'cursorParam cannot reference a required static input parameter.');
                } else if (inProps && Object.hasOwn(inProps, src.cursorParam)) {
                  if (!schemaAllowsType(inProps[src.cursorParam], 'string', true)) {
                    add('INVALID_POLL_TRIGGER', '$.trigger.source.cursorParam', 'cursorParam must accept non-empty string cursor values.');
                  }
                } else if (inSchema.additionalProperties === false) {
                  add('INVALID_POLL_TRIGGER', '$.trigger.source.cursorParam', 'cursorParam is not accepted by the tool input schema.');
                } else if (inSchema.additionalProperties !== undefined && inSchema.additionalProperties !== true) {
                  if (!schemaAllowsType(inSchema.additionalProperties, 'string', true)) {
                    add('INVALID_POLL_TRIGGER', '$.trigger.source.cursorParam', 'cursorParam must satisfy additionalProperties string constraint.');
                  }
                }
              }
              if (desc.outputSchema) {
                if (trig.itemsPath === '$' || isSafeTriggerPath(trig.itemsPath)) {
                  const itemsResolved = resolveSchemaDotPath(desc.outputSchema, trig.itemsPath as string);
                  if (!itemsResolved.ok || (itemsResolved.schema !== undefined && !schemaAllowsType(itemsResolved.schema, 'array'))) {
                    add('INVALID_POLL_TRIGGER', '$.trigger.itemsPath', 'Poll itemsPath must resolve to an array in the tool outputSchema.');
                  } else if (itemsResolved.schema && typeof itemsResolved.schema === 'object' && !Array.isArray(itemsResolved.schema) && isSafeTriggerPath(trig.dedupeKeyPath)) {
                    const itemSchema = (itemsResolved.schema as Record<string, unknown>).items;
                    if (itemSchema && typeof itemSchema === 'object' && !Array.isArray(itemSchema)) {
                      const dedupeResolved = resolveSchemaDotPath(itemSchema, trig.dedupeKeyPath);
                      if (!dedupeResolved.ok || (dedupeResolved.schema !== undefined && !schemaAllowsScalarKey(dedupeResolved.schema))) {
                        add('INVALID_POLL_TRIGGER', '$.trigger.dedupeKeyPath', 'Poll dedupeKeyPath must resolve to a scalar field in array items.');
                      }
                    }
                  }
                }
                if (isSafeTriggerPath(trig.cursorPath)) {
                  const cursorResolved = resolveSchemaDotPath(desc.outputSchema, trig.cursorPath);
                  if (!cursorResolved.ok || (cursorResolved.schema !== undefined && !schemaAllowsScalarKey(cursorResolved.schema))) {
                    add('INVALID_POLL_TRIGGER', '$.trigger.cursorPath', 'Poll cursorPath must resolve to a scalar field in the tool outputSchema.');
                  }
                }
              }
            }
          }
        } else if (src.kind === 'http_request') {
          if (src.method !== undefined && src.method !== 'GET') {
            add('INVALID_POLL_TRIGGER', '$.trigger.source.method', 'HTTP poll source only allows GET.');
          }
          if (
            typeof src.url !== 'string' ||
            utf8ByteLength(src.url) > 2048 ||
            !(src.url.startsWith('https://') || src.url.startsWith('http://')) ||
            /[\x00-\x20\x7f]/.test(src.url)
          ) {
            add('INVALID_POLL_TRIGGER', '$.trigger.source.url', 'HTTP poll source requires a valid http(s) URL.');
          }
          if (src.headers !== undefined) {
            const seenHeaders = new Set<string>();
            const validHeaders =
              Boolean(src.headers) &&
              typeof src.headers === 'object' &&
              !Array.isArray(src.headers) &&
              Object.entries(src.headers as Record<string, unknown>).every(([k, v]) => {
                if (!k || isForbiddenPollHeader(k)) return false;
                const lower = k.toLowerCase();
                if (seenHeaders.has(lower)) return false;
                seenHeaders.add(lower);
                if (typeof v === 'string') return true;
                if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
                const rec = v as Record<string, unknown>;
                const keys = Object.keys(rec);
                if (!isValidSecretRef(rec.$secretRef)) return false;
                if (keys.length === 1) return true;
                return (
                  keys.length === 2 &&
                  typeof rec.prefix === 'string' &&
                  ALLOWED_SECRET_PREFIXES.has(rec.prefix)
                );
              });
            if (!validHeaders) {
              add('INVALID_POLL_TRIGGER', '$.trigger.source.headers', 'HTTP poll headers must map unique safe header names to strings or $secretRef objects.');
            } else {
              checkConnectSecretHeaders(src.headers as Record<string, unknown>, '$.trigger.source.headers');
            }
          }
          if (src.cursorQueryParam !== undefined && (typeof src.cursorQueryParam !== 'string' || !/^[A-Za-z0-9_.\[\]-]{1,64}$/.test(src.cursorQueryParam))) {
            add('INVALID_POLL_TRIGGER', '$.trigger.source.cursorQueryParam', 'cursorQueryParam must be a safe query parameter name.');
          }
        } else {
          add('INVALID_POLL_TRIGGER', '$.trigger.source.kind', 'Poll source kind must be connect_tool or http_request.');
        }
      }
      if (trig.itemsPath !== '$' && !isSafeTriggerPath(trig.itemsPath)) {
        add('INVALID_POLL_TRIGGER', '$.trigger.itemsPath', 'Poll trigger requires itemsPath (safe dot path or $).');
      }
      if (!isSafeTriggerPath(trig.dedupeKeyPath)) {
        add('INVALID_POLL_TRIGGER', '$.trigger.dedupeKeyPath', 'Poll trigger requires a safe dedupeKeyPath.');
      }
      if (trig.cursorPath !== undefined) {
        if (!isSafeTriggerPath(trig.cursorPath)) {
          add('INVALID_POLL_TRIGGER', '$.trigger.cursorPath', 'cursorPath must be a safe dot path.');
        } else if (source && typeof source === 'object' && !Array.isArray(source)) {
          const src = source as Record<string, unknown>;
          if (src.kind === 'connect_tool' && !isValidIdentSeg(src.cursorParam)) {
            add('INVALID_POLL_TRIGGER', '$.trigger.source.cursorParam', 'cursorPath requires source.cursorParam on connect_tool polls.');
          } else if (
            src.kind === 'http_request' &&
            (typeof src.cursorQueryParam !== 'string' || !/^[A-Za-z0-9_.\[\]-]{1,64}$/.test(src.cursorQueryParam))
          ) {
            add('INVALID_POLL_TRIGGER', '$.trigger.source.cursorQueryParam', 'cursorPath requires source.cursorQueryParam on http_request polls.');
          }
        }
      }
      if (trig.maxItemsPerPoll !== undefined && !isSafeIntInRange(trig.maxItemsPerPoll, 1, 100)) {
        add('INVALID_POLL_TRIGGER', '$.trigger.maxItemsPerPoll', 'maxItemsPerPoll must be an integer between 1 and 100.');
      }
    } else if (flow.trigger.type === 'form') {
      const trig = flow.trigger as Record<string, unknown>;
      if (trig.authMode !== undefined && trig.authMode !== 'public_signed' && trig.authMode !== 'authenticated') {
        add('INVALID_FORM_TRIGGER', '$.trigger.authMode', 'authMode must be public_signed or authenticated.');
      }
      if (trig.title !== undefined && (typeof trig.title !== 'string' || [...trig.title].length < 1 || [...trig.title].length > 160)) {
        add('INVALID_FORM_TRIGGER', '$.trigger.title', 'Form title must be 1..=160 characters.');
      }
      if (trig.submitLabel !== undefined && (typeof trig.submitLabel !== 'string' || [...trig.submitLabel].length < 1 || [...trig.submitLabel].length > 80)) {
        add('INVALID_FORM_TRIGGER', '$.trigger.submitLabel', 'submitLabel must be 1..=80 characters.');
      }
      if (trig.fields !== undefined) {
        if (!Array.isArray(trig.fields) || trig.fields.length < 1 || trig.fields.length > 50) {
          add('INVALID_FORM_TRIGGER', '$.trigger.fields', 'Form fields must be a non-empty array of at most 50 fields.');
        } else {
          const seenFieldNames = new Set<string>();
          const allowedFieldTypes = new Set(['string', 'number', 'integer', 'boolean', 'email', 'select', 'textarea']);
          for (let fi = 0; fi < trig.fields.length; fi++) {
            const f = trig.fields[fi];
            const fpath = `$.trigger.fields.${fi}`;
            if (!f || typeof f !== 'object' || Array.isArray(f)) {
              add('INVALID_FORM_TRIGGER', fpath, 'Form field must be an object.');
              continue;
            }
            const rec = f as Record<string, unknown>;
            if (!isValidIdentSeg(rec.name) || seenFieldNames.has(rec.name)) {
              add('INVALID_FORM_TRIGGER', fpath, 'Form field names must be unique safe identifiers.');
            } else {
              seenFieldNames.add(rec.name);
            }
            if (typeof rec.label !== 'string' || [...rec.label].length < 1 || [...rec.label].length > 120) {
              add('INVALID_FORM_TRIGGER', fpath, 'Form field requires a 1..=120 character label.');
            }
            if (typeof rec.type !== 'string' || !allowedFieldTypes.has(rec.type)) {
              add('INVALID_FORM_TRIGGER', fpath, 'Unsupported form field type.');
            }
            if (rec.required !== undefined && typeof rec.required !== 'boolean') {
              add('INVALID_FORM_TRIGGER', fpath, 'Form field required flag must be boolean.');
            }
            if (rec.type === 'select') {
              const okOpts =
                Array.isArray(rec.options) &&
                rec.options.length >= 1 &&
                rec.options.length <= 50 &&
                rec.options.every(o => typeof o === 'string' && [...o].length >= 1 && [...o].length <= 120);
              if (!okOpts) {
                add('INVALID_FORM_TRIGGER', fpath, 'Select form field requires 1..=50 non-empty options.');
              }
            }
          }
        }
      }
      if (trig.fields === undefined && trig.inputSchema === undefined) {
        add('INVALID_FORM_TRIGGER', '$.trigger', 'Form trigger requires fields or inputSchema.');
      }
      if (trig.inputSchema !== undefined && !validFormInputSchema(trig.inputSchema, 0, patternOpts)) {
        const patternIssue = findSchemaPatternIssue(trig.inputSchema, patternOpts);
        add(
          'INVALID_FORM_TRIGGER',
          '$.trigger.inputSchema',
          patternIssue
            ? formatSchemaPatternIssue(patternIssue)
            : 'Form inputSchema must be a valid constrained JSON object schema.',
        );
      }
    } else if (flow.trigger.type === 'mcp_tool' && !patternOpts.allowLegacyPatterns) {
      const trig = flow.trigger as Record<string, unknown>;
      if (trig.inputSchema !== undefined) {
        const isObjRoot = Boolean(trig.inputSchema && typeof trig.inputSchema === 'object' && !Array.isArray(trig.inputSchema) && (trig.inputSchema as Record<string, unknown>).type === 'object');
        if (!isObjRoot || !validJsonSchemaSubset(trig.inputSchema, 0, false, patternOpts)) {
          const patternIssue = findSchemaPatternIssue(trig.inputSchema, patternOpts);
          add(
            'INVALID_MCP_TOOL_TRIGGER',
            '$.trigger.inputSchema',
            patternIssue
              ? formatSchemaPatternIssue(patternIssue)
              : 'MCP tool inputSchema must be a valid JSON object schema.',
          );
        }
      }
      if (trig.outputSchema !== undefined && !validJsonSchemaSubset(trig.outputSchema, 0, false, patternOpts)) {
        const patternIssue = findSchemaPatternIssue(trig.outputSchema, patternOpts);
        add(
          'INVALID_MCP_TOOL_TRIGGER',
          '$.trigger.outputSchema',
          patternIssue
            ? formatSchemaPatternIssue(patternIssue)
            : 'MCP tool outputSchema must be a valid JSON Schema.',
        );
      }
    } else if (flow.trigger.type === 'chat') {
      const trig = flow.trigger as Record<string, unknown>;
      if (trig.authMode !== undefined && trig.authMode !== 'public_signed' && trig.authMode !== 'authenticated') {
        add('INVALID_CHAT_TRIGGER', '$.trigger.authMode', 'authMode must be public_signed or authenticated.');
      }
      if (trig.sessionKeyPath !== undefined && !isSafeTriggerPath(trig.sessionKeyPath)) {
        add('INVALID_CHAT_TRIGGER', '$.trigger.sessionKeyPath', 'sessionKeyPath must be a safe dot path.');
      }
      if (trig.welcomeMessage !== undefined && (typeof trig.welcomeMessage !== 'string' || [...trig.welcomeMessage].length < 1 || [...trig.welcomeMessage].length > 500)) {
        add('INVALID_CHAT_TRIGGER', '$.trigger.welcomeMessage', 'welcomeMessage must be 1..=500 characters.');
      }
      if (trig.maxMessageBytes !== undefined && !isSafeIntInRange(trig.maxMessageBytes, 64, 65_536)) {
        add('INVALID_CHAT_TRIGGER', '$.trigger.maxMessageBytes', 'maxMessageBytes must be an integer between 64 and 65536.');
      }
    } else if (flow.trigger.type === 'webhook') {
      const trig = flow.trigger as Record<string, unknown>;
      if (Object.hasOwn(trig, 'provider') && trig.provider !== undefined && !isWebhookProviderId(trig.provider)) {
        add('INVALID_WEBHOOK_TRIGGER', '$.trigger.provider', 'Unsupported webhook provider.');
      }
      if (Object.hasOwn(trig, 'eventTypes') && trig.eventTypes !== undefined) {
        if (!Array.isArray(trig.eventTypes) || trig.eventTypes.length < 1 || trig.eventTypes.length > 50) {
          add('INVALID_WEBHOOK_TRIGGER', '$.trigger.eventTypes', 'eventTypes must be a non-empty array of at most 50 event types.');
        } else {
          const seen = new Set<string>();
          for (let ei = 0; ei < trig.eventTypes.length; ei++) {
            const rawType = trig.eventTypes[ei];
            if (
              typeof rawType !== 'string' ||
              rawType.length < 1 ||
              rawType.length > 128 ||
              !/^[A-Za-z0-9._:/-]+$/.test(rawType) ||
              seen.has(rawType)
            ) {
              add('INVALID_WEBHOOK_TRIGGER', `$.trigger.eventTypes.${ei}`, 'eventTypes entries must be unique valid event type identifiers.');
            } else {
              seen.add(rawType);
            }
          }
        }
      }
    }
    if (flow.trigger.type !== 'webhook') {
      const trig = flow.trigger as Record<string, unknown>;
      if (Object.hasOwn(trig, 'provider') && trig.provider !== undefined) {
        add('INVALID_WEBHOOK_TRIGGER', '$.trigger.provider', 'provider is only valid on webhook triggers.');
      }
      if (Object.hasOwn(trig, 'eventTypes') && trig.eventTypes !== undefined) {
        add('INVALID_WEBHOOK_TRIGGER', '$.trigger.eventTypes', 'eventTypes is only valid on webhook triggers.');
      }
    }
    const loopIncomingEdges = new Map<string, Array<{ from: string; port: string }>>();
    for (const edge of flow.edges) {
      if (!ids.has(edge.from) || !nodes.has(edge.to)) continue;
      const list = loopIncomingEdges.get(edge.to) ?? [];
      list.push({ from: edge.from, port: edge.port });
      loopIncomingEdges.set(edge.to, list);
    }
    const guaranteedLoopBindings = new Map<string, Set<string>>([[flow.trigger.id, new Set()]]);
    const possibleLoopBindings = new Map<string, Set<string>>([[flow.trigger.id, new Set()]]);
    const loopDepthByNodeId = new Map<string, number>([[flow.trigger.id, 0]]);
    const ambiguousLoopByNodeId = new Map<string, boolean>([[flow.trigger.id, false]]);
    const excludedLoopPathsByNodeId = new Map<string, Map<string, string[]>>([[flow.trigger.id, new Map()]]);
    const literalOnlyLoopPathsByNodeId = new Map<string, Map<string, string[]>>([[flow.trigger.id, new Map()]]);
    const outerIndependentLoopByNodeId = new Map<string, boolean>([[flow.trigger.id, false]]);
    const mergeExcludedPaths = (target: Map<string, string[]>, paths: Iterable<readonly string[]>) => {
      for (const p of paths) target.set(JSON.stringify(p), [...p]);
    };
    {
      const indeg = new Map<string, number>([[flow.trigger.id, 0]]);
      const adj = new Map<string, string[]>();
      for (const n of flow.nodes) indeg.set(n.id, 0);
      for (const edge of flow.edges) {
        if (!ids.has(edge.from) || !nodes.has(edge.to)) continue;
        indeg.set(edge.to, (indeg.get(edge.to) ?? 0) + 1);
        const list = adj.get(edge.from) ?? [];
        list.push(edge.to);
        adj.set(edge.from, list);
      }
      const topoQueue: string[] = [];
      for (const [idKey, deg] of indeg) if (deg === 0) topoQueue.push(idKey);
      while (topoQueue.length > 0) {
        const cur = topoQueue.shift()!;
        if (cur !== flow.trigger.id) {
          const preds = (loopIncomingEdges.get(cur) ?? []).filter(e => guaranteedLoopBindings.has(e.from));
          let guaranteed: Set<string> | null = null;
          const possible = new Set<string>();
          const curExcluded = new Map<string, string[]>();
          const curLiteralOnly = new Map<string, string[]>();
          let curOuterIndependent = false;
          let predAmbiguous = false;
          for (const edge of preds) {
            if (ambiguousLoopByNodeId.get(edge.from)) predAmbiguous = true;
            const nextGuaranteed = new Set(guaranteedLoopBindings.get(edge.from)!);
            const nextPossible = new Set(possibleLoopBindings.get(edge.from)!);
            if (edge.port === 'item' && nodes.get(edge.from)?.type === 'for_each') {
              const srcDepth = (loopDepthByNodeId.get(edge.from) ?? 0) + (callerLoop ? 1 : 0);
              nextGuaranteed.add(edge.from);
              nextPossible.add(edge.from);
              const analysis = analyzeInlineArrayItemPaths(nodes.get(edge.from)?.items);
              mergeExcludedPaths(curExcluded, analysis.excluded);
              mergeExcludedPaths(curLiteralOnly, analysis.literalOnly);
              if (outerIndependentLoopByNodeId.get(edge.from) || (srcDepth >= 1 && itemsOuterIndependent(nodes.get(edge.from)?.items))) {
                curOuterIndependent = true;
              }
            } else {
              mergeExcludedPaths(curExcluded, (excludedLoopPathsByNodeId.get(edge.from) ?? new Map()).values());
              mergeExcludedPaths(curLiteralOnly, (literalOnlyLoopPathsByNodeId.get(edge.from) ?? new Map()).values());
              if (outerIndependentLoopByNodeId.get(edge.from)) curOuterIndependent = true;
            }
            for (const item of nextPossible) possible.add(item);
            if (guaranteed === null) {
              guaranteed = nextGuaranteed;
            } else {
              for (const item of [...guaranteed]) {
                if (!nextGuaranteed.has(item)) guaranteed.delete(item);
              }
            }
          }
          const finalGuaranteed = guaranteed ?? new Set<string>();
          guaranteedLoopBindings.set(cur, finalGuaranteed);
          possibleLoopBindings.set(cur, possible);
          loopDepthByNodeId.set(cur, possible.size);
          ambiguousLoopByNodeId.set(cur, predAmbiguous || !setsEqual(possible, finalGuaranteed));
          excludedLoopPathsByNodeId.set(cur, curExcluded);
          literalOnlyLoopPathsByNodeId.set(cur, curLiteralOnly);
          outerIndependentLoopByNodeId.set(cur, curOuterIndependent);
        }
        for (const nxt of adj.get(cur) ?? []) {
          const rem = (indeg.get(nxt) ?? 1) - 1;
          indeg.set(nxt, rem);
          if (rem === 0) topoQueue.push(nxt);
        }
      }
    }
    for (const [i, n] of flow.nodes.entries()) {
      const path = `$.nodes.${i}`;
      const inLoop = flow.nodes.filter(loop => loop.type === 'for_each').some(loop => {
        const bodyTargets = flow.edges.filter(e => e.from === loop.id && (e.port === 'body' || e.port === 'item')).map(e => e.to);
        if (!bodyTargets.some(target => target === n.id || descendants(target).has(n.id))) return false;
        const seen = new Set<string>(); const pending = [flow.trigger.id];
        while (pending.length) {
          const current = pending.pop(); if (!current || seen.has(current)) continue; seen.add(current);
          for (const e of flow.edges) if (e.from === current && !(e.from === loop.id && (e.port === 'body' || e.port === 'item'))) pending.push(e.to);
        }
        return !seen.has(n.id);
      });
      const nodeLocalLoopDepth = loopDepthByNodeId.get(n.id) ?? 0;
      const nodeAmbiguousLocal = ambiguousLoopByNodeId.get(n.id) === true;
      const nodeTotalAmbiguous = nodeAmbiguousLocal || callerLoop?.ambiguousScope === true;
      if (n.type === 'for_each' && n.body !== undefined) { const { body: _body, ...rest } = n; inspect(rest, path, n.id, inLoop); }
      else if (n.type === 'subflow') {
        const { definition: childDef, ...rest } = n;
        inspect(rest, path, n.id, inLoop);
        const childCallerLoop = extractSubflowCallerLoop(
          n.input,
          nodeLocalLoopDepth,
          nodeTotalAmbiguous,
          callerLoop,
          [...(excludedLoopPathsByNodeId.get(n.id)?.values() ?? [])],
          [...(literalOnlyLoopPathsByNodeId.get(n.id)?.values() ?? [])],
          outerIndependentLoopByNodeId.get(n.id) === true,
        );
        if (childDef !== undefined) {
          if (depth >= MAX_SUBFLOW_DEPTH) {
            add('SUBFLOW_DEPTH', `${path}.definition`, 'Embedded subflow nesting limit exceeded');
          } else if (!legacyCompat && activeMemo.expansions >= MAX_SUBFLOW_EXPANSIONS) {
            add('SUBFLOW_DEPTH', `${path}.definition`, 'Subflow validation expansion limit exceeded.');
          } else {
            if (
              this.options.strict &&
              !legacyCompat &&
              childDef &&
              typeof childDef === 'object' &&
              !Array.isArray(childDef) &&
              (childDef as Record<string, unknown>).tenant &&
              typeof (childDef as Record<string, unknown>).tenant === 'object' &&
              !Array.isArray((childDef as Record<string, unknown>).tenant) &&
              typeof ((childDef as Record<string, unknown>).tenant as Record<string, unknown>).connectProfileSlug === 'string' &&
              ((childDef as Record<string, unknown>).tenant as Record<string, unknown>).connectProfileSlug !== flow.tenant.connectProfileSlug
            ) {
              add('TENANT_MISMATCH', `${path}.definition.tenant.connectProfileSlug`, 'Embedded subflow connectProfileSlug must match the parent flow.');
            }
            activeMemo.expansions += 1;
            const childResult = this.validateFlow(childDef, depth + 1, childCallerLoop, activeMemo);
            if (!childResult.ok) forcedInvalid = true;
            let pushedChildError = false;
            for (const f of childResult.findings) {
              if (findings.length >= MAX_SUBFLOW_FINDINGS) break;
              const suffix = f.path.startsWith('$.') ? f.path.slice(2) : f.path === '$' ? '' : f.path;
              add(f.rule, suffix ? `${path}.definition.${suffix}` : `${path}.definition`, f.message, f.severity);
              if (f.severity === 'error') pushedChildError = true;
            }
            if (!childResult.ok && !pushedChildError) {
              const firstErr = childResult.findings.find(f => f.severity === 'error');
              const suffix = firstErr
                ? (firstErr.path.startsWith('$.') ? firstErr.path.slice(2) : firstErr.path === '$' ? '' : firstErr.path)
                : '';
              add(
                firstErr?.rule ?? 'SUBFLOW_INVALID',
                suffix ? `${path}.definition.${suffix}` : `${path}.definition`,
                firstErr?.message ?? 'Embedded subflow failed validation.',
                'error',
              );
            }
          }
        } else if (this.options.externalSubflows !== undefined) {
          const subSlug =
            typeof n.flowSlug === 'string' && n.flowSlug.trim()
              ? n.flowSlug.trim()
              : typeof n.slug === 'string' && n.slug.trim()
                ? n.slug.trim()
                : null;
          const subVersionId =
            typeof n.flowVersionId === 'string' && n.flowVersionId.trim() ? n.flowVersionId.trim() : null;
          if (!subSlug || !subVersionId) {
            add('INVALID_SUBFLOW', path, 'External subflow requires flowSlug and flowVersionId.');
          } else {
            const pinKey = `${subSlug}:${subVersionId}`;
            const snapshot = Object.hasOwn(this.options.externalSubflows, pinKey)
              ? this.options.externalSubflows[pinKey]
              : undefined;
            if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
              add('SUBFLOW_NOT_FOUND', path, `Referenced subflow "${pinKey}" was not found.`);
            } else if (depth >= MAX_SUBFLOW_DEPTH) {
              add('SUBFLOW_DEPTH', path, 'External subflow nesting limit exceeded.');
            } else {
              const childTenant = (snapshot as Record<string, unknown>).tenant;
              const childProfile =
                childTenant && typeof childTenant === 'object' && !Array.isArray(childTenant)
                  ? (childTenant as Record<string, unknown>).connectProfileSlug
                  : undefined;
              if (this.options.strict && typeof childProfile === 'string' && childProfile !== flow.tenant.connectProfileSlug) {
                add(
                  'TENANT_MISMATCH',
                  `${path}.tenant.connectProfileSlug`,
                  'External subflow connectProfileSlug must match the parent flow.',
                );
              }
              const memoKey = `${pinKey}\0${depth + 1}\0${callerLoopMemoKey(childCallerLoop)}`;
              let childResult = activeMemo.cache.get(memoKey);
              if (!childResult) {
                if (activeMemo.expansions >= MAX_SUBFLOW_EXPANSIONS) {
                  add('SUBFLOW_DEPTH', path, 'Subflow validation expansion limit exceeded.');
                  childResult = undefined;
                } else {
                  activeMemo.expansions += 1;
                  const subflowValidator = this.options.allowLegacyPatterns && this.options.allowLegacyApprovals
                    ? this
                    : new PureTsFlowValidator({ ...this.options, allowLegacyPatterns: true, allowLegacyApprovals: true });
                  childResult = subflowValidator.validateFlow(snapshot, depth + 1, childCallerLoop, activeMemo);
                  activeMemo.cache.set(memoKey, childResult);
                }
              }
              if (childResult) {
                if (!childResult.ok) forcedInvalid = true;
                let pushedChildError = false;
                for (const f of childResult.findings) {
                  if (findings.length >= MAX_SUBFLOW_FINDINGS) break;
                  const suffix = f.path.startsWith('$.') ? f.path.slice(2) : f.path === '$' ? '' : f.path;
                  add(f.rule, suffix ? `${path}.subflow.${suffix}` : `${path}.subflow`, f.message, f.severity);
                  if (f.severity === 'error') pushedChildError = true;
                }
                if (!childResult.ok && !pushedChildError) {
                  const firstErr = childResult.findings.find(f => f.severity === 'error');
                  const suffix = firstErr
                    ? (firstErr.path.startsWith('$.') ? firstErr.path.slice(2) : firstErr.path === '$' ? '' : firstErr.path)
                    : '';
                  add(
                    firstErr?.rule ?? 'SUBFLOW_INVALID',
                    suffix ? `${path}.subflow.${suffix}` : `${path}.subflow`,
                    firstErr?.message ?? 'External subflow failed validation.',
                    'error',
                  );
                }
              }
            }
          }
        }
      }
      else if (n.type === 'dedupe') {
        const { keyExpr, key, ...rest } = n;
        inspect(rest, path, n.id, inLoop);
        const inspectDedupeKey = (rawKey: unknown, keyPath: string) => {
          if (rawKey === undefined) return;
          if (typeof rawKey === 'string') {
            inspect({ $expr: rawKey }, keyPath, n.id, true, true);
          } else if (rawKey !== null && typeof rawKey === 'object' && !Array.isArray(rawKey) && '$expr' in rawKey) {
            inspect(rawKey, keyPath, n.id, true, true);
          } else {
            add('INVALID_DEDUPE', keyPath, 'Dedupe key must be a kernel expression string or $expr object');
          }
        };
        inspectDedupeKey(keyExpr, `${path}.keyExpr`);
        inspectDedupeKey(key, `${path}.key`);
        if (n.field !== undefined) {
          const validDedupeField =
            typeof n.field === 'string' &&
            n.field.length > 0 &&
            n.field.length <= 2038 &&
            !n.field.includes('-') &&
            n.field.split('.').every(seg => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(seg) && !['__proto__', 'prototype', 'constructor'].includes(seg));
          if (!validDedupeField) {
            add('INVALID_FIELD', `${path}.field`, 'Dedupe field shorthand accepts only plain dot-separated identifiers without hyphens');
          }
        }
      }
      else if (n.type === 'merge') {
        const { joinKey, ...rest } = n;
        inspect(rest, path, n.id, inLoop);
        if (joinKey !== undefined) {
          inspect(joinKey, `${path}.joinKey`, n.id, true, true);
        }
        const validModes = ['wait_all_reachable', 'first_completed', 'n_of', 'join_by_key'];
        if (this.options.strict && (typeof n.mode !== 'string' || !validModes.includes(n.mode))) {
          add('INVALID_MERGE', `${path}.mode`, 'Merge requires a valid mode');
        }
        const incomingCount = (incomingEdges.get(n.id) ?? []).length;
        if ((this.options.strict || typeof n.mode === 'string') && incomingCount < 2) {
          add('INVALID_MERGE', path, 'Merge requires at least two incoming edges');
        }
        if (n.mode === 'join_by_key') {
          const validJoinKey =
            (typeof joinKey === 'string' && joinKey.trim().length > 0) ||
            (joinKey !== null && typeof joinKey === 'object' && !Array.isArray(joinKey) && '$expr' in joinKey && typeof (joinKey as Record<string, unknown>).$expr === 'string');
          if (!validJoinKey) {
            add('INVALID_MERGE', `${path}.joinKey`, 'join_by_key merge requires a non-empty joinKey string or $expr');
          }
        } else if (n.mode === 'n_of') {
          const requestedN = n.n;
          if (
            typeof requestedN !== 'number' ||
            !Number.isInteger(requestedN) ||
            requestedN < 1 ||
            requestedN > incomingCount
          ) {
            add('INVALID_MERGE', `${path}.n`, 'n_of merge requires an integer n between 1 and its incoming edge count');
          }
        }
      }
      else inspect(n, path, n.id, inLoop);
      for (const key of ['condition', 'filter']) if (n[key] !== undefined && !(key === 'condition' && n[key] !== null && typeof n[key] === 'object' && '$expr' in n[key]) && !validateFilterAst(n[key])) add('R04_FILTER_AST', `${path}.${key}`, 'Invalid filter');
      const legacyHttpCompat = this.options.legacyHttpCompat === true;
      if (this.options.strict && !legacyHttpCompat) {
        if (n.sideEffects === null) {
          add('INVALID_SIDE_EFFECTS', `${path}.sideEffects`, 'sideEffects cannot be null.');
        } else if (
          n.sideEffects !== undefined &&
          n.sideEffects !== 'none' &&
          n.sideEffects !== 'idempotent' &&
          n.sideEffects !== 'non_idempotent'
        ) {
          add('INVALID_SIDE_EFFECTS', `${path}.sideEffects`, 'sideEffects must be none, idempotent, or non_idempotent.');
        }
        if (n.type === 'connect_tool' && n.sideEffects === undefined) {
          add('MISSING_SIDE_EFFECTS', path, 'Connect tools require explicit sideEffects.');
        }
      }
      const hasSuppliedKey = n.idempotencyKey !== undefined;
      const suppliedKeyIsString = typeof n.idempotencyKey === 'string';
      const suppliedKeyIsExprObj =
        n.idempotencyKey !== null &&
        typeof n.idempotencyKey === 'object' &&
        !Array.isArray(n.idempotencyKey) &&
        Object.keys(n.idempotencyKey as Record<string, unknown>).length === 1 &&
        typeof (n.idempotencyKey as Record<string, unknown>).$expr === 'string';
      const suppliedKeyReprValid = !hasSuppliedKey || suppliedKeyIsString || suppliedKeyIsExprObj;
      if (!legacyHttpCompat && !suppliedKeyReprValid) {
        add(
          'INVALID_IDEMPOTENCY_KEY',
          `${path}.idempotencyKey`,
          'idempotencyKey must be a string or a {$expr: string} object.',
        );
      }
      if (
        this.options.strict &&
        !legacyHttpCompat &&
        n.type === 'http_request' &&
        hasSuppliedKey &&
        suppliedKeyReprValid &&
        n.headers &&
        typeof n.headers === 'object' &&
        !Array.isArray(n.headers)
      ) {
        let keyCanon: string | null = null;
        try {
          keyCanon = canonicalizeJson(n.idempotencyKey);
        } catch {
          keyCanon = null;
        }
        if (keyCanon !== null) {
          for (const [headerName, headerVal] of Object.entries(n.headers as Record<string, unknown>)) {
            if (headerName.toLowerCase() !== 'idempotency-key') continue;
            let same = false;
            try {
              same = canonicalizeJson(headerVal) === keyCanon;
            } catch {
              same = false;
            }
            if (!same) {
              add(
                'INVALID_IDEMPOTENCY_KEY',
                `${path}.headers.${headerName}`,
                'Explicit Idempotency-Key header conflicts with idempotencyKey; remove the header or match idempotencyKey.',
              );
            }
          }
        }
      }
      const isLiteralReadOnlyHttp = typeof n.method === 'string' && /^(?:GET|HEAD|OPTIONS)$/i.test(n.method);
      const warrantedAgentLoop = n.type === 'agent_loop' && n.mutationPolicy === 'warrant_required';
      const loopScopedWriteSubject =
        n.type === 'http_request' && !legacyHttpCompat
          ? 'Non-idempotent HTTP write'
          : warrantedAgentLoop
            ? 'Warranted agent loop mutation'
            : null;
      const isBlobPut = n.type === 'file_transform' && n.operation === 'blob_put';
      const nodeNeedsDynamicKey =
        n.sideEffects === 'non_idempotent' ||
        n.type === 'cli' ||
        isBlobPut ||
        (n.type === 'http_request' &&
          !isLiteralReadOnlyHttp &&
          !(n.sideEffects === 'idempotent' && typeof n.method === 'string' && /^(?:PUT|DELETE)$/i.test(n.method)));
      if (((this.options.strict && !legacyHttpCompat) || warrantedAgentLoop) && nodeNeedsDynamicKey) {
        const keyObj = n.idempotencyKey;
        if (keyObj === undefined) {
          add(
            n.type === 'http_request' ? 'MISSING_IDEMPOTENCY_KEY' : 'R05_NON_IDEMPOTENT_KEY',
            path,
            'Non-idempotent actions require a dynamic $expr idempotencyKey.',
          );
        } else if (suppliedKeyReprValid) {
          let dynamicExpr = false;
          let parsedKey: ParsedKernelExpr | null = null;
          if (suppliedKeyIsExprObj) {
            try {
              parsedKey = parseKernelExpr((keyObj as Record<string, unknown>).$expr as string);
              dynamicExpr = parsedKey.paths.some(p => p[0] === 'trigger' || p[0] === 'steps' || p[0] === 'loop');
            } catch {
              dynamicExpr = false;
              parsedKey = null;
            }
          }
          if (!dynamicExpr || !parsedKey) {
            add('INVALID_IDEMPOTENCY_KEY', path, 'Expected an idempotencyKey $expr using trigger, steps, or loop data.');
          } else if (loopScopedWriteSubject !== null) {
            const nodeLiteralOnly = [...(literalOnlyLoopPathsByNodeId.get(n.id)?.values() ?? [])];
            const nodeOuterIndependent = outerIndependentLoopByNodeId.get(n.id) === true;
            const callerLiteralOnly = callerLoop?.literalOnlyTriggerPaths ?? [];
            if (isStaticallyNonStringTerm(parsedKey.root) || !exprGuaranteesDynamicIdentity(parsedKey, nodeLiteralOnly, callerLiteralOnly)) {
              add(
                'INVALID_IDEMPOTENCY_KEY',
                `${path}.idempotencyKey`,
                "idempotencyKey must evaluate to a non-empty string with dynamic identity (such as concat(trigger.event_id, ':', loop.index)).",
              );
            } else if (nodeTotalAmbiguous) {
              add(
                'AMBIGUOUS_LOOP_SCOPE',
                `${path}.idempotencyKey`,
                `${loopScopedWriteSubject} cannot be shared across both loop-item and post-loop/non-loop paths; split into separate nodes.`,
              );
            } else if (callerLoop) {
              const callerPaths =
                callerLoop.depth >= 2 ? callerLoop.nestedVaryingTriggerPaths : callerLoop.varyingTriggerPaths;
              if (nodeLocalLoopDepth === 0) {
                if (!exprGuaranteesTriggerPaths(parsedKey, callerPaths)) {
                  add(
                    callerLoop.depth >= 2 ? 'NESTED_LOOP_IDEMPOTENCY_KEY' : 'LOOP_INVARIANT_IDEMPOTENCY_KEY',
                    `${path}.idempotencyKey`,
                    callerLoop.depth >= 2
                      ? `${loopScopedWriteSubject} in a subflow invoked from nested loops must include a per-item trigger input bound by the caller (such as concat(trigger.itemId, ':', 'write')).`
                      : `${loopScopedWriteSubject} in a subflow invoked inside a loop must include a loop-varying trigger input bound by the caller (such as concat(trigger.itemId, ':', 'write')).`,
                  );
                }
              } else {
                const nodeExcluded = [...(excludedLoopPathsByNodeId.get(n.id)?.values() ?? [])];
                const hasUniqueInner = !nodeOuterIndependent && exprGuaranteesLoopIdentity(parsedKey, true, nodeExcluded);
                const hasOuterAndInner =
                  nodeLocalLoopDepth === 1 &&
                  exprGuaranteesTriggerPaths(parsedKey, callerPaths) &&
                  exprGuaranteesLoopIdentity(parsedKey, false, nodeExcluded);
                if (!hasUniqueInner && !hasOuterAndInner) {
                  add(
                    'NESTED_LOOP_IDEMPOTENCY_KEY',
                    `${path}.idempotencyKey`,
                    `${loopScopedWriteSubject} inside nested loop/subflow scopes must include a globally unique per-item field (such as concat(trigger.event_id, ':', loop.item.id)) or both a caller loop-varying input and loop.index.`,
                  );
                }
              }
            } else if (nodeLocalLoopDepth === 1) {
              const nodeExcluded = [...(excludedLoopPathsByNodeId.get(n.id)?.values() ?? [])];
              if (!exprGuaranteesLoopIdentity(parsedKey, false, nodeExcluded)) {
                add(
                  'LOOP_INVARIANT_IDEMPOTENCY_KEY',
                  `${path}.idempotencyKey`,
                  `${loopScopedWriteSubject} inside a for_each loop must include per-item identity (such as concat(trigger.event_id, ':', loop.item.id) or concat(trigger.event_id, ':', loop.index)) in idempotencyKey.`,
                );
              }
            } else if (
              nodeLocalLoopDepth >= 2 &&
              (nodeOuterIndependent ||
                !exprGuaranteesLoopIdentity(parsedKey, true, [...(excludedLoopPathsByNodeId.get(n.id)?.values() ?? [])]))
            ) {
              add(
                'NESTED_LOOP_IDEMPOTENCY_KEY',
                `${path}.idempotencyKey`,
                `${loopScopedWriteSubject} inside nested for_each loops must include a globally unique per-item field (such as concat(trigger.event_id, ':', loop.item.id)) because inner loop.index resets per outer iteration.`,
              );
            }
          }
        }
      } else if ((n.sideEffects === 'non_idempotent' || isBlobPut) && !(typeof n.idempotencyKey === 'string' && n.idempotencyKey.trim()) && !(suppliedKeyIsExprObj && ((n.idempotencyKey as Record<string, unknown>).$expr as string).trim())) {
        add('R05_NON_IDEMPOTENT_KEY', path, 'Non-idempotent node requires idempotencyKey');
      }
      if ((n.type === 'query' || n.type === 'refresh_entity') && ((n.sideEffects !== undefined && n.sideEffects !== 'none') || typeof n.tool !== 'string' || !n.tool.trim() || typeof n.schemaHash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(n.schemaHash) || ['args', 'params', 'query', 'input'].filter(key => n[key] !== undefined).length > 1)) add('R06_CONNECT_TOOL_SCHEMA_PIN', path, 'Read-only tool requires a tool name, schema pin, and at most one argument source');
      if (n.type === 'connect_tool' && (typeof n.tool !== 'string' || !n.tool.trim() || typeof n.schemaHash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(n.schemaHash) || !n.args || typeof n.args !== 'object' || Array.isArray(n.args))) add('R06_CONNECT_TOOL_SCHEMA_PIN', path, 'Connect tool requires a tool name, schema pin, and object arguments');
      if (
        (n.type === 'connect_tool' || n.type === 'query' || n.type === 'refresh_entity') &&
        typeof n.tool === 'string' &&
        n.tool.trim() &&
        activeToolSchemas
      ) {
        const claimsReadOnly = n.type === 'query' || n.type === 'refresh_entity' || n.sideEffects === 'none';
        const desc = activeToolSchemas.get(n.tool);
        if (desc) {
          if (typeof n.schemaHash === 'string' && n.schemaHash !== desc.schemaHash) {
            add('SCHEMA_HASH_MISMATCH', path, 'Tool name or schema hash does not match the Connect descriptor.');
          }
          const toolArgs = Object.hasOwn(n, 'args')
            ? n.args
            : Object.hasOwn(n, 'params')
              ? n.params
              : Object.hasOwn(n, 'query')
                ? n.query
                : {};
          if (!matchesStaticToolSchema(toolArgs, desc.inputSchema)) {
            add('INVALID_ARGUMENTS', path, 'Static arguments violate the tool input schema.');
          }
          if (!legacyHttpCompat && claimsReadOnly && desc.readOnly !== true) {
            add('INVALID_SIDE_EFFECTS', path, 'Tool annotations do not permit read-only execution; sideEffects cannot be none.');
          }
          const permitsIdempotent =
            desc.nonIdempotent !== true &&
            (desc.idempotent === true || (desc.idempotent === undefined && desc.readOnly === true));
          if (!legacyHttpCompat && n.sideEffects === 'idempotent' && !permitsIdempotent) {
            add('INVALID_SIDE_EFFECTS', path, 'Tool annotations do not establish idempotency; use sideEffects: non_idempotent with an idempotencyKey.');
          }
        } else if (profileDiscoveryIncomplete) {
          add('CONNECT_DISCOVERY_INCOMPLETE', path, 'Live Connect tool discovery was truncated or skipped tools; cannot verify tool descriptor.');
        } else if (!legacyHttpCompat && this.options.requireLiveReadOnlyVerification) {
          add('UNKNOWN_TOOL', path, 'Tool is absent from live Connect discovery.');
        }
      }
      if (n.type === 'http_request') {
        if (n.headers && typeof n.headers === 'object' && !Array.isArray(n.headers)) {
          checkConnectSecretHeaders(n.headers as Record<string, unknown>, `${path}.headers`);
        }
        const readOnlyHttp =
          typeof n.method === 'string' &&
          /^(?:GET|HEAD|OPTIONS)$/i.test(n.method) &&
          (n.sideEffects === undefined || n.sideEffects === 'none');
        const validQueryParam = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.\[\]-]{1,64}$/.test(v);
        const validDotPath = (v: unknown, allowRoot: boolean): v is string => {
          if (typeof v !== 'string') return false;
          if (allowRoot && v === '$') return true;
          const parts = v.split('.');
          return parts.length >= 1 && parts.length <= 8 && parts.every(p => p.length >= 1 && p.length <= 64 && p !== '__proto__' && p !== 'constructor' && p !== 'prototype');
        };
        const structuredPagination = n.pagination === null ? undefined : n.pagination;
        if (!legacyHttpCompat && Object.hasOwn(n, 'maxPages')) {
          add('INVALID_HTTP_PAGINATION', `${path}.maxPages`, 'maxPages must be nested inside pagination, not at the top level of http_request.');
        }
        if (!legacyHttpCompat && n.paginate !== undefined && structuredPagination !== undefined) {
          add('INVALID_HTTP_PAGINATION', `${path}.pagination`, 'Specify either paginate or pagination, not both.');
        } else if (n.paginate !== undefined && typeof n.paginate !== 'boolean') {
          add('INVALID_HTTP_PAGINATION', `${path}.paginate`, 'paginate must be a boolean.');
        } else if (!legacyHttpCompat && n.paginate === true && !readOnlyHttp) {
          add('INVALID_HTTP_PAGINATION', `${path}.paginate`, 'Paginated http_request nodes must use a read-only method (GET, HEAD, OPTIONS) and sideEffects: none.');
        } else if (!legacyHttpCompat && structuredPagination !== undefined) {
          const ppath = `${path}.pagination`;
          if (!structuredPagination || typeof structuredPagination !== 'object' || Array.isArray(structuredPagination)) {
            add('INVALID_HTTP_PAGINATION', ppath, 'pagination must be an object.');
          } else {
            const p = structuredPagination as Record<string, unknown>;
            const mode = typeof p.mode === 'string' ? p.mode : '';
            const allowed: Record<string, string[]> = {
              none: ['mode'],
              link_header: ['mode', 'maxPages'],
              json_cursor: ['mode', 'maxPages', 'cursorPath', 'queryParam'],
              offset: ['mode', 'maxPages', 'offsetParam', 'limitParam', 'limit', 'startOffset', 'itemsPath', 'hasMorePath'],
            };
            if (!Object.hasOwn(allowed, mode)) {
              add('INVALID_HTTP_PAGINATION', `${ppath}.mode`, 'pagination.mode must be none, link_header, json_cursor, or offset.');
            } else {
              if (mode !== 'none' && !readOnlyHttp) {
                add('INVALID_HTTP_PAGINATION', ppath, 'Paginated http_request nodes must use a read-only method (GET, HEAD, OPTIONS) and sideEffects: none.');
              }
              if ((mode === 'json_cursor' || mode === 'offset') && typeof n.method === 'string' && /^HEAD$/i.test(n.method)) {
                add('INVALID_HTTP_PAGINATION', ppath, 'HEAD requests cannot use body-dependent pagination (json_cursor or offset); use link_header.');
              }
              if (p.maxPages !== undefined && (mode === 'none' || typeof p.maxPages !== 'number' || !Number.isInteger(p.maxPages) || p.maxPages < 1 || p.maxPages > 10)) {
                add('INVALID_HTTP_PAGINATION', `${ppath}.maxPages`, 'pagination.maxPages must be an integer from 1 to 10 on paginated modes.');
              }
              for (const key of Object.keys(p)) {
                if (!allowed[mode]!.includes(key)) {
                  add('INVALID_HTTP_PAGINATION', `${ppath}.${key}`, 'Unknown pagination option for the selected mode.');
                }
              }
              if (mode === 'json_cursor') {
                if (!validDotPath(p.cursorPath, false)) add('INVALID_HTTP_PAGINATION', `${ppath}.cursorPath`, 'json_cursor pagination requires a valid cursorPath.');
                if (!validQueryParam(p.queryParam)) add('INVALID_HTTP_PAGINATION', `${ppath}.queryParam`, 'json_cursor pagination requires a valid queryParam.');
              } else if (mode === 'offset') {
                if (!validQueryParam(p.offsetParam)) add('INVALID_HTTP_PAGINATION', `${ppath}.offsetParam`, 'offset pagination requires a valid offsetParam.');
                if (p.limitParam !== undefined && (!validQueryParam(p.limitParam) || p.limitParam === p.offsetParam)) {
                  add('INVALID_HTTP_PAGINATION', `${ppath}.limitParam`, 'offset pagination limitParam must be a valid query param distinct from offsetParam.');
                }
                if (typeof p.limit !== 'number' || !Number.isInteger(p.limit) || p.limit < 1 || p.limit > 10_000) {
                  add('INVALID_HTTP_PAGINATION', `${ppath}.limit`, 'offset pagination requires an integer limit from 1 to 10000.');
                }
                if (p.startOffset !== undefined && (typeof p.startOffset !== 'number' || !Number.isSafeInteger(p.startOffset) || Object.is(p.startOffset, -0) || p.startOffset < 0)) {
                  add('INVALID_HTTP_PAGINATION', `${ppath}.startOffset`, 'offset pagination startOffset must be a non-negative safe integer.');
                }
                if (p.itemsPath === undefined) {
                  add('INVALID_HTTP_PAGINATION', `${ppath}.itemsPath`, 'offset pagination requires itemsPath.');
                } else if (!validDotPath(p.itemsPath, true)) {
                  add('INVALID_HTTP_PAGINATION', `${ppath}.itemsPath`, 'offset pagination itemsPath must be a valid dot path or $.');
                }
                if (p.hasMorePath !== undefined && !validDotPath(p.hasMorePath, false)) {
                  add('INVALID_HTTP_PAGINATION', `${ppath}.hasMorePath`, 'offset pagination hasMorePath must be a valid dot path.');
                }
              }
            }
          }
        }
      }
      if (n.type === 'code') {
        const hasCode = n.code !== undefined;
        const hasWasm = n.wasmBase64 !== undefined;
        const hasTransform = n.transformSpec !== undefined;
        const sourceCount = Number(hasCode) + Number(hasWasm) + Number(hasTransform);
        if (sourceCount !== 1) add('INVALID_CODE', path, 'Code node must specify exactly one of code, wasmBase64, or transformSpec');
        if (hasCode && (typeof n.code !== 'string' || !trimAsciiWs(n.code) || new TextEncoder().encode(n.code).byteLength > MAX_INLINE_CODE_BYTES)) {
          add('INVALID_CODE', `${path}.code`, 'Inline code must be a non-empty string within the 512 KiB limit');
        }
        if (hasWasm && (typeof n.wasmBase64 !== 'string' || !trimAsciiWs(n.wasmBase64))) {
          add('INVALID_CODE', `${path}.wasmBase64`, 'wasmBase64 must be a non-empty string');
        }
        if (hasTransform && !validTransformSpec(n.transformSpec)) {
          add('INVALID_CODE', `${path}.transformSpec`, 'Unsupported transformSpec for code node');
        }
        if (n.language !== undefined) {
          const validLang = hasCode
            ? typeof n.language === 'string' && ['javascript', 'js', 'typescript', 'ts'].includes(n.language)
            : n.language === 'wasm';
          if (!validLang) add('INVALID_CODE', `${path}.language`, 'Unsupported language for code node source');
        }
      }
      if (n.type === 'parallel') {
        if (Array.isArray(n.branches)) {
          const seenBranchNames = new Set<string>();
          let validBranchNames = true;
          for (const branch of n.branches) {
            const name = extractParallelBranchName(branch);
            if (!name || !name.trim() || [...name].length > 64 || seenBranchNames.has(name)) {
              validBranchNames = false;
              break;
            }
            seenBranchNames.add(name);
          }
          if (!validBranchNames) {
            add('INVALID_BRANCH', path, 'Parallel branches need distinct non-empty names.');
          }
        }
        const routesErrors =
          typeof n.onError === 'object' &&
          n.onError !== null &&
          (n.onError as Record<string, unknown>).strategy === 'route';
        const branchEdges = flow.edges.filter(
          e => e.from === n.id && !(routesErrors && e.port === 'error'),
        );
        const branchTargets = branchEdges.map(e => e.to);
        const distinctTargets = new Set(branchTargets).size === branchTargets.length;
        const logicalBranches = new Set(
          branchEdges.map(e => (e.port === 'out' && !Array.isArray(n.branches) ? e.to : e.port)),
        );
        const validMerge = [...descendants(n.id)].some(d => {
          const m = nodes.get(d);
          const strategy = this.options.strict ? m?.mode : (m?.mode ?? m?.strategy ?? m?.mergeStrategy);
          return (
            m?.type === 'merge' &&
            ['wait_all_reachable', 'first_completed', 'n_of', 'join_by_key'].includes(String(strategy)) &&
            branchTargets.every(branch => branch === d || descendants(branch).has(d))
          );
        });
        if (!distinctTargets || logicalBranches.size < 2 || !validMerge) {
          add('R07_PARALLEL_MERGE', path, 'Every parallel branch must reach the same valid merge');
        }
      }
      if (n.type === 'switch') {
        if (n.cases !== undefined && !Array.isArray(n.cases)) {
          add('INVALID_CASE', `${path}.cases`, 'Switch cases must be an array.');
        } else if (Array.isArray(n.cases)) {
          const seenPorts = new Set<string>(['default', 'error']);
          let portsValid = true;
          for (let ci = 0; ci < n.cases.length; ci++) {
            const entry = n.cases[ci];
            const portName =
              typeof entry === 'string'
                ? entry
                : isPlainRecord(entry)
                  ? typeof entry.port === 'string'
                    ? entry.port
                    : typeof entry.name === 'string'
                      ? entry.name
                      : ''
                  : '';
            if (!portName.trim() || [...portName].length > 64 || seenPorts.has(portName)) {
              portsValid = false;
            } else {
              seenPorts.add(portName);
            }
            if (isPlainRecord(entry)) {
              const cond = entry.condition ?? entry.when;
              if (cond !== undefined && !(isPlainRecord(cond) && Object.hasOwn(cond, '$expr')) && !validateFilterAst(cond)) {
                add('R04_FILTER_AST', `${path}.cases.${ci}.condition`, 'Invalid filter');
              }
            }
          }
          if (!portsValid) {
            add('INVALID_CASE', path, 'Switch ports must be distinct and cannot be default or error.');
          }
        }
      }
      if (n.type === 'approval' && Object.hasOwn(n, 'risk') && n.risk !== undefined) {
        if (typeof n.risk !== 'string' && (n.risk !== null || this.options.allowLegacyApprovals !== true)) {
          add('INVALID_APPROVAL', `${path}.risk`, 'Approval risk must be a string when provided.');
        }
      }
      const checkDescriptorPin = (tool: string, pin: string, pinPath: string): void => {
        if (!activeToolSchemas) return;
        const desc = activeToolSchemas.get(tool);
        if (desc) {
          if (pin !== desc.schemaHash) {
            add('SCHEMA_HASH_MISMATCH', pinPath, 'Tool name or schema hash does not match the Connect descriptor.');
          }
        } else if (profileDiscoveryIncomplete) {
          add('CONNECT_DISCOVERY_INCOMPLETE', pinPath, 'Live Connect tool discovery was truncated or skipped tools; cannot verify tool descriptor.');
        } else if (!legacyHttpCompat && this.options.requireLiveReadOnlyVerification) {
          add('UNKNOWN_TOOL', pinPath, 'Tool is absent from live Connect discovery.');
        }
      };
      if (n.type === 'approval' && activeToolSchemas) {
        const approvalToolRes = resolveApprovalBindingField(n, 'governedTool', ['tool', '_governed_tool'], 'string_or_expr');
        const approvalHashRes = resolveApprovalBindingField(n, 'governedSchemaHash', ['schemaHash', '_governed_schema_hash'], 'schema_hash_or_expr');
        if (approvalToolRes.state === 'present' && approvalHashRes.state === 'present') {
          const staticTool = staticApprovalString(approvalToolRes.value);
          const staticHash = staticApprovalString(approvalHashRes.value);
          if (staticTool !== undefined && staticHash !== undefined) {
            checkDescriptorPin(staticTool, staticHash, `${path}.governedSchemaHash`);
          }
        }
      }
      if (n.type === 'approval' && this.options.allowLegacyApprovals !== true) {
        const hasInputKey = Object.hasOwn(n, 'input') && n.input !== undefined;
        if (hasInputKey && !validApprovalInputObject(n.input)) {
          add('INVALID_APPROVAL', `${path}.input`, 'Approval input must be a JSON object.');
        }
        const inputObj = approvalInputAliasRecord(n);

        // Top-level ledgerAction is unconditionally required by approval.rs:decide.
        const hasLedgerActionKey = Object.hasOwn(n, 'ledgerAction') && n.ledgerAction !== undefined;
        let validLedgerAction: string | undefined;
        if (!hasLedgerActionKey) {
          add('INVALID_APPROVAL', `${path}.ledgerAction`, 'Approval node requires a non-empty ledgerAction.');
        } else if (typeof n.ledgerAction !== 'string' || n.ledgerAction.trim().length === 0) {
          add('INVALID_APPROVAL', `${path}.ledgerAction`, 'Approval ledgerAction must be a non-empty string.');
        } else {
          validLedgerAction = n.ledgerAction;
        }
        if (inputObj && Object.hasOwn(inputObj, 'ledgerAction') && inputObj.ledgerAction !== undefined) {
          if (inputObj.ledgerAction === null || typeof inputObj.ledgerAction !== 'string' || inputObj.ledgerAction.trim().length === 0 || (validLedgerAction !== undefined && inputObj.ledgerAction !== validLedgerAction)) {
            add('INVALID_APPROVAL', `${path}.ledgerAction`, 'Approval input.ledgerAction cannot be null or conflict with ledgerAction.');
          }
        }

        // Top-level target is unconditionally required by approval.rs:decide.
        const hasTargetKey = Object.hasOwn(n, 'target') && n.target !== undefined;
        let validTargetCanon: string | undefined;
        if (!hasTargetKey) {
          add('INVALID_APPROVAL', `${path}.target`, 'Approval node requires a non-empty string or $expr target.');
        } else if (!validApprovalTarget(n.target)) {
          add('INVALID_APPROVAL', `${path}.target`, 'Approval target must be a non-empty string or valid $expr.');
        } else {
          try {
            validTargetCanon = canonicalizeJson(n.target);
          } catch {
            add('INVALID_APPROVAL', `${path}.target`, 'Approval target must be a non-empty string or valid $expr.');
          }
        }
        if (inputObj && Object.hasOwn(inputObj, 'target') && inputObj.target !== undefined) {
          let inputTargetCanon: string | undefined;
          if (inputObj.target !== null && validApprovalTarget(inputObj.target)) {
            try { inputTargetCanon = canonicalizeJson(inputObj.target); } catch { inputTargetCanon = undefined; }
          }
          if (inputTargetCanon === undefined || (validTargetCanon !== undefined && inputTargetCanon !== validTargetCanon)) {
            add('INVALID_APPROVAL', `${path}.target`, 'Approval input.target cannot be null or conflict with target.');
          }
        }

        // Top-level expiresInSec must be a safe integer in 1..=604800 when present (defaults to 86400).
        const hasExpiryKey = Object.hasOwn(n, 'expiresInSec') && n.expiresInSec !== undefined;
        if (hasExpiryKey && !validApprovalExpiry(n.expiresInSec)) {
          add('INVALID_EXPIRY', `${path}.expiresInSec`, 'Approval expiresInSec must be an integer from 1 to 604800 seconds.');
        }
        if (inputObj && Object.hasOwn(inputObj, 'expiresInSec') && inputObj.expiresInSec !== undefined) {
          if (!validApprovalExpiry(inputObj.expiresInSec) || (hasExpiryKey && validApprovalExpiry(n.expiresInSec) && inputObj.expiresInSec !== n.expiresInSec)) {
            add('INVALID_EXPIRY', `${path}.expiresInSec`, 'Approval input.expiresInSec cannot be null, out of range, or conflict with expiresInSec.');
          }
        }

        // Unified alias, null, and conflict checks for governance binding fields.
        const governedToolRes = resolveApprovalBindingField(n, 'governedTool', ['tool', '_governed_tool'], 'string_or_expr');
        if (governedToolRes.state === 'invalid') {
          add('INVALID_APPROVAL', `${path}.governedTool`, 'Approval governedTool cannot be null, empty, or conflict across aliases.');
        }
        const governedHashRes = resolveApprovalBindingField(n, 'governedSchemaHash', ['schemaHash', '_governed_schema_hash'], 'schema_hash_or_expr');
        if (governedHashRes.state === 'invalid') {
          add('INVALID_APPROVAL', `${path}.governedSchemaHash`, 'Approval governedSchemaHash cannot be null, empty, or conflict across aliases.');
        }
        const governedArgsRes = resolveApprovalBindingField(n, 'governedArgs', ['_governed_args'], 'object_or_expr');
        if (governedArgsRes.state === 'invalid') {
          add('INVALID_APPROVAL', `${path}.governedArgs`, 'Approval governedArgs cannot be null, non-object, or conflict across aliases.');
        }
      }
      const isDominatedByApprovedPort = (approvalId: string, targetId: string): boolean => {
        if (approvalId === targetId) return false;
        if (!reachable.has(approvalId) || !reachable.has(targetId)) return false;
        const seen = new Set<string>();
        const pending = [flow.trigger.id];
        while (pending.length) {
          const current = pending.pop()!;
          if (seen.has(current)) continue;
          seen.add(current);
          for (const e of flow.edges) {
            if (e.from !== current) continue;
            if (e.from === approvalId && e.port === 'approved') continue;
            pending.push(e.to);
          }
        }
        return !seen.has(targetId);
      };
      if (n.type === 'agent') {
        const legacyAgent = this.options.allowLegacyApprovals === true;
        const rawTimeout = n.timeoutMs ?? n.timeoutSec ?? n.timeout;
        const legacyBoundsOk =
          Array.isArray(n.allowedTools) &&
          n.allowedTools.length > 0 &&
          !n.allowedTools.some(t => typeof t !== 'string' || !t.trim()) &&
          typeof n.maxSteps === 'number' &&
          Number.isFinite(n.maxSteps) &&
          n.maxSteps > 0 &&
          typeof rawTimeout === 'number' &&
          Number.isFinite(rawTimeout) &&
          rawTimeout > 0 &&
          Boolean(n.outputSchema) &&
          typeof n.outputSchema === 'object' &&
          !Array.isArray(n.outputSchema) &&
          Object.keys(n.outputSchema as Record<string, unknown>).length > 0;
        let outputSchemaEligible = false;
        if (legacyAgent) {
          if (!legacyBoundsOk) {
            add('R08_AGENT_BOUNDS', path, 'Agent requires tool, step, timeout and output bounds');
          } else {
            outputSchemaEligible = true;
          }
        } else {
          let boundsOk = true;
          const rawTools = Array.isArray(n.allowedTools) ? n.allowedTools : null;
          const uniqueTools = rawTools
            ? new Set(rawTools.filter((t): t is string => typeof t === 'string' && AGENT_TOOL_NAME.test(t)))
            : null;
          const toolsValid =
            rawTools !== null &&
            uniqueTools !== null &&
            rawTools.length >= 1 &&
            rawTools.length <= AGENT_MAX_TOOLS &&
            uniqueTools.size === rawTools.length;
          if (!toolsValid) {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.allowedTools`, 'Agent allowedTools must contain 1 to 64 unique valid tool names.');
          }
          const maxStepsOk =
            typeof n.maxSteps === 'number' &&
            Number.isSafeInteger(n.maxSteps) &&
            !Object.is(n.maxSteps, -0) &&
            n.maxSteps >= AGENT_MIN_STEPS &&
            n.maxSteps <= AGENT_MAX_STEPS;
          if (!maxStepsOk) {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.maxSteps`, 'Agent maxSteps must be an integer from 1 to 25.');
          }
          const hasTimeoutMs = Object.hasOwn(n, 'timeoutMs') && n.timeoutMs !== undefined;
          const hasTimeoutSec = Object.hasOwn(n, 'timeoutSec') && n.timeoutSec !== undefined;
          const hasTimeout = Object.hasOwn(n, 'timeout') && n.timeout !== undefined;
          const allTimeoutsWellTyped =
            (!hasTimeoutMs || validSafeNonNegInt(n.timeoutMs)) &&
            (!hasTimeoutSec || validSafeNonNegInt(n.timeoutSec)) &&
            (!hasTimeout || validSafeNonNegInt(n.timeout));
          const normalizedTimeoutMs = hasTimeoutMs && validSafeNonNegInt(n.timeoutMs)
            ? n.timeoutMs
            : hasTimeoutSec && validSafeNonNegInt(n.timeoutSec)
              ? n.timeoutSec * 1000
              : hasTimeout && validSafeNonNegInt(n.timeout)
                ? n.timeout * 1000
                : NaN;
          if (
            !allTimeoutsWellTyped ||
            !Number.isSafeInteger(normalizedTimeoutMs) ||
            normalizedTimeoutMs < AGENT_MIN_TIMEOUT_MS ||
            normalizedTimeoutMs > AGENT_MAX_TIMEOUT_MS
          ) {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.timeoutMs`, 'Agent timeout must normalize to an integer from 100 to 300000 milliseconds.');
          }
          if (!Object.hasOwn(n, 'instructions') || !validNonEmptyStringOrExpr(n.instructions)) {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.instructions`, 'Agent requires non-empty instructions or a valid $expr.');
          }
          if (Object.hasOwn(n, 'allowGovernedWrites') && n.allowGovernedWrites !== undefined && typeof n.allowGovernedWrites !== 'boolean') {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.allowGovernedWrites`, 'Agent allowGovernedWrites must be a boolean.');
          }
          if (Object.hasOwn(n, 'maxTotalTokens') && n.maxTotalTokens !== undefined && !validSafeIntInRange(n.maxTotalTokens, AGENT_MIN_TOTAL_TOKENS, AGENT_MAX_TOTAL_TOKENS)) {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.maxTotalTokens`, 'Agent maxTotalTokens must be an integer from 1 to 250000.');
          }
          if (Object.hasOwn(n, 'maxOutputTokens') && n.maxOutputTokens !== undefined && !validSafeIntInRange(n.maxOutputTokens, AGENT_MIN_OUTPUT_TOKENS, AGENT_MAX_OUTPUT_TOKENS)) {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.maxOutputTokens`, 'Agent maxOutputTokens must be an integer from 1 to 250000.');
          }
          if (Object.hasOwn(n, 'maxToolOutputBytes') && n.maxToolOutputBytes !== undefined && !validSafeIntInRange(n.maxToolOutputBytes, AGENT_MIN_TOOL_OUTPUT_BYTES, AGENT_MAX_TOOL_OUTPUT_BYTES)) {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.maxToolOutputBytes`, 'Agent maxToolOutputBytes must be an integer from 1 to 524288.');
          }
          if (Object.hasOwn(n, 'maxToolCallsPerTurn') && n.maxToolCallsPerTurn !== undefined && !validSafeIntInRange(n.maxToolCallsPerTurn, AGENT_MIN_TOOL_CALLS_PER_TURN, AGENT_MAX_TOOL_CALLS_PER_TURN)) {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.maxToolCallsPerTurn`, 'Agent maxToolCallsPerTurn must be an integer from 1 to 16.');
          }
          if (Object.hasOwn(n, 'temperature') && n.temperature !== undefined && (typeof n.temperature !== 'number' || !Number.isFinite(n.temperature) || n.temperature < AGENT_MIN_TEMPERATURE || n.temperature > AGENT_MAX_TEMPERATURE)) {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.temperature`, 'Agent temperature must be a finite number from 0 to 2.');
          }
          if (Object.hasOwn(n, 'model') && n.model !== undefined && !isValidAgentModel(n.model)) {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.model`, 'Agent model must be a non-empty string without control characters.');
          }
          if (Object.hasOwn(n, 'taskQueue') && n.taskQueue !== undefined && !isValidAgentTaskQueue(n.taskQueue)) {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.taskQueue`, 'Agent taskQueue must be "flows-agent" when specified.');
          }
          if (
            Object.hasOwn(n, 'idempotencyKey') &&
            n.idempotencyKey !== undefined &&
            n.idempotencyKey !== null &&
            !validNonEmptyStringOrExpr(n.idempotencyKey)
          ) {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.idempotencyKey`, 'Agent idempotencyKey must be a non-empty string or valid $expr.');
          }
          if (Object.hasOwn(n, 'preloadToolSchemas') && n.preloadToolSchemas !== undefined && typeof n.preloadToolSchemas !== 'boolean') {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.preloadToolSchemas`, 'Agent preloadToolSchemas must be a boolean.');
          }
          if (Object.hasOwn(n, 'toolResultSecretPolicy') && n.toolResultSecretPolicy !== undefined && n.toolResultSecretPolicy !== 'redact' && n.toolResultSecretPolicy !== 'fail_closed') {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.toolResultSecretPolicy`, 'Agent toolResultSecretPolicy must be "redact" or "fail_closed".');
          }
          if (Object.hasOwn(n, 'schemaHashes') && n.schemaHashes !== undefined) {
            const hashesValid =
              isPlainRecord(n.schemaHashes) &&
              Object.entries(n.schemaHashes).every(
                ([tool, hash]) =>
                  AGENT_TOOL_NAME.test(tool) &&
                  (!toolsValid || uniqueTools!.has(tool)) &&
                  typeof hash === 'string' &&
                  AGENT_LOOP_SCHEMA_HASH.test(hash),
              );
            if (!hashesValid) {
              boundsOk = false;
              add('R08_AGENT_BOUNDS', `${path}.schemaHashes`, 'Agent schemaHashes must map allowed tool names to valid sha256:<64-hex> digests.');
            }
          }
          const hasNonEmptyOutputSchema =
            isPlainRecord(n.outputSchema) && Object.keys(n.outputSchema).length > 0;
          if (!hasNonEmptyOutputSchema) {
            boundsOk = false;
            add('R08_AGENT_BOUNDS', `${path}.outputSchema`, 'Agent requires a non-empty outputSchema object.');
          }
          outputSchemaEligible = hasNonEmptyOutputSchema && boundsOk;
        }
        if (outputSchemaEligible && !patternOpts.allowLegacyPatterns && !validJsonSchemaSubset(n.outputSchema, 0, false, patternOpts)) {
          const patternIssue = findSchemaPatternIssue(n.outputSchema, patternOpts);
          add(
            'R08_AGENT_BOUNDS',
            `${path}.outputSchema`,
            patternIssue
              ? formatSchemaPatternIssue(patternIssue)
              : 'Agent outputSchema uses a JSON Schema keyword that Flows does not support.',
          );
        }
        if (n.allowGovernedWrites === true && !legacyAgent) {
          const loopScope = possibleLoopBindings.get(n.id) ?? new Set<string>();
          const inScope = flow.nodes.filter(candidate =>
            candidate.type === 'approval' && setsEqual(possibleLoopBindings.get(candidate.id) ?? new Set<string>(), loopScope));
          const approvals: ApprovalNodes = new Map(inScope.map(candidate => [candidate.id, candidate as Record<string, unknown>]));
          const approvalId = approvalWarrantRefId(n.warrantRef);
          const approval = approvalId === undefined ? undefined : approvals.get(approvalId);
          if (approval === undefined || approvalId === undefined) {
            add('R08_AGENT_BOUNDS', `${path}.warrantRef`, 'Governed agent requires warrantRef pointing to an in-scope approval node (steps.<approvalId>.output.warrant).');
          } else if (!isDominatedByApprovedPort(approvalId, n.id)) {
            add('R08_AGENT_BOUNDS', `${path}.warrantRef`, 'Governed agent must be reached exclusively through the approved port of the approval node referenced by warrantRef.');
          } else {
            const toolRes = resolveApprovalBindingField(approval, 'governedTool', ['tool', '_governed_tool'], 'string_or_expr');
            if (toolRes.state === 'absent') {
              add('R08_AGENT_BOUNDS', `${path}.warrantRef`, 'Approval gating a governed agent must declare governedTool matching one of the agent allowedTools.');
            } else if (toolRes.state === 'invalid') {
              add('R08_AGENT_BOUNDS', `${path}.warrantRef`, 'Approval gating a governed agent has an invalid, null, or conflicting governedTool binding.');
            } else {
              const staticTool = staticApprovalString(toolRes.value);
              if (staticTool !== undefined) {
                const allowed = Array.isArray(n.allowedTools) ? n.allowedTools : [];
                if (!allowed.includes(staticTool)) {
                  add('R08_AGENT_BOUNDS', `${path}.warrantRef`, `Approval governedTool "${staticTool}" must be included in the governed agent's allowedTools.`);
                } else {
                  const agentHash =
                    isPlainRecord(n.schemaHashes) && typeof n.schemaHashes[staticTool] === 'string' && AGENT_LOOP_SCHEMA_HASH.test(n.schemaHashes[staticTool] as string)
                      ? (n.schemaHashes[staticTool] as string)
                      : undefined;
                  if (agentHash === undefined) {
                    add('R08_AGENT_BOUNDS', `${path}.schemaHashes`, `Governed agent requires a valid sha256 pin in schemaHashes["${staticTool}"].`);
                  } else {
                    const hashRes = resolveApprovalBindingField(approval, 'governedSchemaHash', ['schemaHash', '_governed_schema_hash'], 'schema_hash_or_expr');
                    if (hashRes.state === 'invalid') {
                      add('R08_AGENT_BOUNDS', `${path}.warrantRef`, 'Approval gating a governed agent has an invalid, null, or conflicting governedSchemaHash binding.');
                    } else if (hashRes.state === 'present') {
                      const staticHash = staticApprovalString(hashRes.value);
                      if (staticHash !== undefined && agentHash !== staticHash) {
                        add('R08_AGENT_BOUNDS', `${path}.warrantRef`, `Approval governedSchemaHash must match agent schemaHashes["${staticTool}"].`);
                      }
                    }
                  }
                }
              } else {
                const allowed = Array.isArray(n.allowedTools) ? n.allowedTools : [];
                const hashes = isPlainRecord(n.schemaHashes) ? n.schemaHashes : null;
                const missingPin =
                  allowed.length === 0 ||
                  hashes === null ||
                  allowed.some(
                    tool =>
                      typeof tool !== 'string' ||
                      typeof hashes[tool] !== 'string' ||
                      !AGENT_LOOP_SCHEMA_HASH.test(hashes[tool] as string),
                  );
                if (missingPin) {
                  add(
                    'R08_AGENT_BOUNDS',
                    `${path}.schemaHashes`,
                    'Governed agent with dynamic approval governedTool requires a valid sha256 pin in schemaHashes for every tool in allowedTools.',
                  );
                }
                const hashRes = resolveApprovalBindingField(approval, 'governedSchemaHash', ['schemaHash', '_governed_schema_hash'], 'schema_hash_or_expr');
                if (hashRes.state === 'invalid') {
                  add('R08_AGENT_BOUNDS', `${path}.warrantRef`, 'Approval gating a governed agent has an invalid, null, or conflicting governedSchemaHash binding.');
                } else if (hashRes.state === 'present' && !missingPin && hashes !== null) {
                  const staticHash = staticApprovalString(hashRes.value);
                  if (staticHash !== undefined && !allowed.some(tool => typeof tool === 'string' && hashes[tool] === staticHash)) {
                    add('R08_AGENT_BOUNDS', `${path}.warrantRef`, "Approval governedSchemaHash must match a pinned digest in the governed agent's schemaHashes.");
                  }
                }
              }
            }
          }
        }
      }
      if (n.type === 'agent' && activeToolSchemas && isPlainRecord(n.schemaHashes)) {
        for (const [tool, hash] of Object.entries(n.schemaHashes)) {
          if (typeof hash === 'string' && AGENT_LOOP_SCHEMA_HASH.test(hash)) {
            checkDescriptorPin(tool, hash, `${path}.schemaHashes.${tool}`);
          }
        }
      }
      if (n.type === 'agent_loop') {
        const loopScope = possibleLoopBindings.get(n.id) ?? new Set<string>();
        const inScope = flow.nodes.filter(candidate =>
          candidate.type === 'approval' && setsEqual(possibleLoopBindings.get(candidate.id) ?? new Set<string>(), loopScope));
        const approvals: ApprovalNodes = new Map(inScope.map(candidate => [candidate.id, candidate as Record<string, unknown>]));
        const loopOpts: AgentLoopValidationOptions = {
          ...patternOpts,
          allowLegacyApprovals: this.options.allowLegacyApprovals === true,
          isApprovedDominator: (approvalId: string) => isDominatedByApprovedPort(approvalId, n.id),
        };
        for (const issue of agentLoopIssues(n, approvals, loopOpts)) add('R08_AGENT_LOOP_BOUNDS', `${path}.${issue.field}`, issue.message);
        if (activeToolSchemas) {
          if (isPlainRecord(n.warrants)) {
            for (const [tool, warrant] of Object.entries(n.warrants)) {
              if (isPlainRecord(warrant) && typeof warrant.schemaHash === 'string' && AGENT_LOOP_SCHEMA_HASH.test(warrant.schemaHash)) {
                checkDescriptorPin(tool, warrant.schemaHash, `${path}.warrants.${tool}.schemaHash`);
              }
            }
          }
          if (isPlainRecord(n.schemaHashes)) {
            for (const [tool, hash] of Object.entries(n.schemaHashes)) {
              if (typeof hash === 'string' && AGENT_LOOP_SCHEMA_HASH.test(hash)) {
                checkDescriptorPin(tool, hash, `${path}.schemaHashes.${tool}`);
              }
            }
          }
        }
      }
      if (n.type === 'llm' && this.options.allowLegacyWave4 !== true) {
        for (const issue of llmNodeIssues(n, flow.tenant.connectProfileSlug, {
          ...patternOpts,
          allowLegacyWave4: false,
          allowLegacyApprovals: this.options.allowLegacyApprovals === true,
        })) {
          add('INVALID_LLM_CONFIG', `${path}.${issue.field}`, issue.message);
        }
      }
      if (n.type === 'cli' && (typeof n.runnerQueue !== 'string' || !/^flows-runner-[a-z0-9-]+$/.test(n.runnerQueue) || n.risk !== 'high')) add('R09_CLI_ISOLATION', path, 'CLI requires an isolated runner and high risk');
    }
    for (const start of flow.nodes.filter(n => n.type === 'wait' || n.type === 'hold_until')) {
      const pending = [...(outgoing.get(start.id) ?? [])]; const seen = new Set<string>();
      while (pending.length) {
        const id = pending.pop(); if (id === undefined || seen.has(id)) continue; seen.add(id);
        const n = nodes.get(id); if (!n) continue;
        if (n.type === 'connect_tool' || n.type === 'http_request' || n.type === 'query' || n.type === 'refresh_entity') continue;
        if ((n.type === 'branch' || n.type === 'switch') && JSON.stringify(n).includes('trigger.')) add('R11_WAIT_STALE_TRIGGER', '$.nodes', `Node ${id} reads trigger data after ${start.id} without a refresh`, 'warning');
        pending.push(...(outgoing.get(id) ?? []));
      }
    }
    return { ok: !forcedInvalid && !findings.some(f => f.severity === 'error'), findings };
  }
}
export function validateFlowDefinition(definition: unknown, options?: PureTsValidatorOptions): FlowValidationResult { return new PureTsFlowValidator(options).validateFlow(definition); }
