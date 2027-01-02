import { canonicalizeJson } from './canonical-json.js';
import {
  exactDecimalAdd,
  exactDecimalDiv,
  exactDecimalMul,
  exactDecimalParseFloat,
  exactDecimalRound,
  exactDecimalSub,
} from './exact-decimal.js';
import { scanRawSecrets } from './secret-scanner.js';
import { evaluateFilter } from './filter.js';
import { AGENT_LOOP_EXECUTION_LIMITS, isNativeLlmBlockedByGovernance } from './agent-limits.js';
import { evaluateKernelExpr, hasResolvedDynamicIdentity, parseKernelExpr } from './kernel-expr.js';
import { PureTsFlowValidator, type FlowValidationResult, type FlowValidatorPort } from './validator.js';
import {
  defaultFileTransformOutputMode, isFileTransformOption, isFileTransformSource, isPublicHttpsUrl, resolveRunMode,
  type FileTransformOperation, type NodeRunMode,
} from './wave4-contracts.js';

type RecordValue = Record<string, unknown>;
interface Node extends RecordValue { id: string; type: string }
interface Edge { from: string; to: string; port: string }
export interface DryRunSimulationOptions {
  readonly validator?: FlowValidatorPort;
  readonly pinData?: RecordValue;
  readonly triggerPayload?: unknown;
  readonly ignorePins?: boolean;
  readonly onReadOnlyTool?: (node: Node, args: unknown) => unknown | Promise<unknown>;
  readonly onApprovalDryRun?: (node: Node, args: unknown) => unknown | Promise<unknown>;
  readonly codeEvaluator?: (node: Node, input: unknown) => unknown | Promise<unknown>;
  readonly evaluateCode?: (node: Node, input: unknown) => unknown | Promise<unknown>;
  readonly disableDefaultCodeEvaluator?: boolean;
  readonly allowCodeExecution?: boolean;
  readonly maxSteps?: number;
  readonly maxStepOutputBytes?: number;
  readonly maxTotalOutputBytes?: number;
  readonly strictKernelExpr?: boolean;
  readonly stopAfterNodeId?: string;
  readonly restrictToAncestorsByEntry?: ReadonlyMap<string, ReadonlySet<string>>;
}
export interface DefaultBoundedCodeEvaluatorOptions {
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}
export interface InferredOutputField {
  readonly path: string;
  readonly type: string;
  readonly sample?: unknown;
}
export interface SingleStepSimulationResult {
  readonly ok: boolean;
  readonly dryRun: true;
  readonly executedExternalWrites: 0;
  readonly nodeId: string;
  readonly type?: string;
  readonly status: 'succeeded' | 'failed' | 'not_reached';
  readonly durationMs: number;
  readonly usedPinData: boolean;
  readonly skippedWrite?: boolean;
  readonly output?: unknown;
  readonly error?: string;
  readonly inferredFields: readonly InferredOutputField[];
  readonly upstreamStepsExecuted: number;
}
export type DryRunStepExecutionKind = 'executed' | 'simulated' | 'pinned' | 'suppressed' | 'skipped';
export interface DryRunProvenanceSummary {
  readonly executed: readonly string[];
  readonly simulated: readonly string[];
  readonly pinned: readonly string[];
  readonly suppressed: readonly string[];
  readonly skipped: readonly string[];
  readonly inconclusive?: readonly string[];
  readonly executedExternalWrites: 0;
}
export interface DryRunStepTrace { readonly nodeId: string; readonly type: string; readonly status: 'succeeded' | 'failed'; readonly usedPinData: boolean; readonly executionKind?: DryRunStepExecutionKind; readonly inconclusive?: boolean; readonly dependsOnSyntheticSteps?: readonly string[]; readonly durationMs?: number; readonly output?: unknown; readonly error?: string; readonly skippedWrite?: boolean; readonly paused?: true }
export interface DryRunWebhookResponse { readonly status: number; readonly headers: Record<string, string>; readonly body: unknown }
export interface DryRunSimulationResult { readonly ok: boolean; readonly dryRun: true; readonly executedExternalWrites: 0; readonly executedReadOnlyHooks: number; readonly finalStatus: 'succeeded' | 'failed'; readonly steps: DryRunStepTrace[]; readonly provenanceSummary?: DryRunProvenanceSummary; readonly pinWarnings?: string[]; readonly error?: string; readonly validation?: FlowValidationResult; readonly webhookResponse?: DryRunWebhookResponse }
const PIN_SHADOW_CHECK_NODE_TYPES = new Set([
  'connect_tool',
  'query',
  'refresh_entity',
  'http_request',
  'subflow',
  'agent',
  'agent_loop',
  'llm',
  'cli',
]);
function safeCanonicalEqual(a: unknown, b: unknown): boolean {
  try {
    return canonicalizeJson(a) === canonicalizeJson(b);
  } catch {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return Object.is(a, b);
    }
  }
}
function normalizeEntityIdScalar(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}
function sanitizeWarningId(raw: string): string {
  if (scanRawSecrets(raw).length > 0) return '[REDACTED]';
  return raw.length > 128 ? `${raw.slice(0, 125)}...` : raw;
}
function expandEntityIdVariants(raw: string): Set<string> {
  const variants = new Set<string>([raw]);
  const gidMatch = /^gid:\/\/[^/]+\/[^/]+\/([^/?#]+)$/.exec(raw);
  if (gidMatch?.[1]) {
    variants.add(gidMatch[1]);
  }
  return variants;
}
interface ExtractedEntityId {
  readonly field: string;
  readonly value: string;
}
function extractTriggerEntityIds(triggerVal: unknown): ExtractedEntityId[] {
  if (!isRecord(triggerVal)) return [];
  const found: ExtractedEntityId[] = [];
  const seenValues = new Set<string>();
  const addFrom = (obj: RecordValue, prefix: string) => {
    for (const key of ['admin_graphql_api_id', 'id', 'order_id']) {
      const scalar = normalizeEntityIdScalar(obj[key]);
      if (scalar !== null && !seenValues.has(scalar)) {
        seenValues.add(scalar);
        found.push({ field: `${prefix}${key}`, value: scalar });
      }
    }
  };
  if (isRecord(triggerVal.payload)) {
    addFrom(triggerVal.payload, 'trigger.payload.');
  }
  addFrom(triggerVal, 'trigger.');
  return found;
}
function extractPinnedStepEntityIds(output: unknown): ExtractedEntityId[] {
  if (!isRecord(output)) return [];
  const found: ExtractedEntityId[] = [];
  const seenValues = new Set<string>();
  const addFrom = (obj: RecordValue, prefix: string) => {
    for (const key of ['order_id', 'id', 'admin_graphql_api_id']) {
      const scalar = normalizeEntityIdScalar(obj[key]);
      if (scalar !== null && !seenValues.has(scalar)) {
        seenValues.add(scalar);
        found.push({ field: `${prefix}${key}`, value: scalar });
      }
    }
  };
  addFrom(output, '');
  if (isRecord(output.body)) {
    addFrom(output.body, 'body.');
  }
  return found;
}
const isRecord = (value: unknown): value is RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value);
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
class UnsafeSimulationData extends Error {}
class OutputBudgetExceededError extends Error {
  constructor(
    readonly code: 'SIMULATION_STEP_OUTPUT_TOO_LARGE' | 'SIMULATION_TOTAL_OUTPUT_TOO_LARGE',
    readonly nodeId: string,
  ) {
    super(`${code}:${nodeId}`);
  }
}
const UTF8_ENCODER = new TextEncoder();
const utf8ByteLength = (text: string): number => UTF8_ENCODER.encode(text).byteLength;
function jsonRank(value: unknown): number {
  if (typeof value === 'boolean') return 0;
  if (typeof value === 'number') return 1;
  if (typeof value === 'string') return 2;
  if (Array.isArray(value)) return 3;
  if (isRecord(value)) return 4;
  return 5;
}
function compareStringsByScalar(a: string, b: string): number {
  let i = 0; let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!; const cb = b.codePointAt(j)!;
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1; j += cb > 0xffff ? 2 : 1;
  }
  return a.length === b.length ? 0 : i < a.length ? 1 : -1;
}
function compareJsonValues(a: unknown, b: unknown): number {
  const x = a === undefined ? null : a;
  const y = b === undefined ? null : b;
  const rx = jsonRank(x);
  const ry = jsonRank(y);
  if (rx !== ry) return rx - ry;
  if (rx === 0) return Number(x) - Number(y);
  if (rx === 1) return (x as number) < (y as number) ? -1 : (x as number) > (y as number) ? 1 : 0;
  if (rx === 2) return compareStringsByScalar(x as string, y as string);
  if (rx === 3) {
    const ax = x as unknown[]; const ay = y as unknown[];
    const len = Math.min(ax.length, ay.length);
    for (let i = 0; i < len; i++) {
      const cmp = compareJsonValues(ax[i], ay[i]);
      if (cmp !== 0) return cmp;
    }
    return ax.length - ay.length;
  }
  if (rx === 4) {
    const ox = x as RecordValue; const oy = y as RecordValue;
    const kx = Object.keys(ox).sort(compareStringsByScalar); const ky = Object.keys(oy).sort(compareStringsByScalar);
    const len = Math.min(kx.length, ky.length);
    for (let i = 0; i < len; i++) {
      const kcmp = compareStringsByScalar(kx[i]!, ky[i]!);
      if (kcmp !== 0) return kcmp;
      const vcmp = compareJsonValues(ox[kx[i]!], oy[ky[i]!]);
      if (vcmp !== 0) return vcmp;
    }
    return kx.length - ky.length;
  }
  return 0;
}
function compareWithNullsLast(a: unknown, b: unknown, direction: number): number {
  const x = a === undefined ? null : a;
  const y = b === undefined ? null : b;
  if (direction < 0 && x !== null && y !== null) return compareJsonValues(y, x);
  return compareJsonValues(x, y);
}

function expression(source: string, context: RecordValue): unknown {
  if (!source.trim() || source.length > 2048) throw new Error('Invalid expression');
  const tokens: string[] = []; let position = 0;
  const pattern = /\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|([A-Za-z_][A-Za-z0-9_]*)|(===|!==|==|!=|<=|>=|&&|\|\||[.,()+\-*/%!<>]))/y;
  while (position < source.length && source.slice(position).trim()) {
    pattern.lastIndex = position; const match = pattern.exec(source);
    if (!match || tokens.length >= 1024) throw new Error('Invalid expression token');
    tokens.push(match[1] ?? match[2] ?? match[3] ?? match[4] ?? ''); position = pattern.lastIndex;
  }
  const SIM_RAW_INT = Symbol('sim_raw_int');
  const SIM_I64_MIN = -9223372036854775808n;
  const SIM_I64_MAX = 9223372036854775807n;
  const SIM_U64_MAX = 18446744073709551615n;
  const unaryPrefixTokens = new Set(['(', ',', '!', '+', '-', '*', '/', '%', '==', '!=', '===', '!==', '<', '<=', '>', '>=', '&&', '||']);
  for (let ti = 0; ti < tokens.length; ti++) {
    const tok = tokens[ti]!;
    if (!/^\d+$/.test(tok)) continue;
    const isUnaryNeg = ti > 0 && tokens[ti - 1] === '-' && (ti === 1 || unaryPrefixTokens.has(tokens[ti - 2]!));
    const bi = isUnaryNeg ? -BigInt(tok) : BigInt(tok);
    if (bi < SIM_I64_MIN || bi > SIM_U64_MAX) {
      throw new Error('Integer literal out of range');
    }
  }
  let index = 0; let depth = 0;
  const accept = (token: string) => tokens[index] === token ? (++index, true) : false;
  type SimRawInt = { readonly [SIM_RAW_INT]: true; readonly raw: string; readonly num: number };
  const isRawInt = (v: unknown): v is SimRawInt =>
    v !== null && typeof v === 'object' && SIM_RAW_INT in (v as Record<symbol, unknown>);
  const assertRawIntInRange = (v: SimRawInt): SimRawInt => {
    const bi = BigInt(v.raw);
    if (bi < SIM_I64_MIN || bi > SIM_U64_MAX) {
      throw new Error('Integer literal out of range');
    }
    return v;
  };
  const unwrapSim = (v: unknown): unknown => (isRawInt(v) ? assertRawIntInRange(v).num : v);
  const makeRawInt = (raw: string): SimRawInt => ({ [SIM_RAW_INT]: true, raw, num: Number(raw) });
  const stringifyValue = (value: unknown): string => {
    if (isRawInt(value)) return assertRawIntInRange(value).raw;
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'object') return canonicalizeJson(value);
    return String(value);
  };
  const call = (name: string, args: unknown[]): unknown => {
    switch (name) {
      case 'concat': {
        if (args.length < 1) throw new Error('concat requires at least 1 argument');
        return args.map(stringifyValue).join('');
      }
      case 'coalesce': {
        if (args.length < 1) throw new Error('coalesce requires at least 1 argument');
        return args.find(v => v !== null && v !== undefined) ?? null;
      }
      case 'lower': {
        if (args.length !== 1) throw new Error('lower requires exactly 1 argument');
        const v = unwrapSim(args[0]);
        if (typeof v !== 'string') throw new Error('invalid argument: lower and upper require a string');
        return v.toLowerCase();
      }
      case 'upper': {
        if (args.length !== 1) throw new Error('upper requires exactly 1 argument');
        const v = unwrapSim(args[0]);
        if (typeof v !== 'string') throw new Error('invalid argument: lower and upper require a string');
        return v.toUpperCase();
      }
      case 'len': {
        if (args.length !== 1) throw new Error('len requires exactly 1 argument');
        const v = unwrapSim(args[0]);
        if (typeof v === 'string') return [...v].length;
        if (Array.isArray(v)) return v.length;
        if (isRecord(v)) return Object.keys(v).length;
        throw new Error('invalid argument: len requires a string, array or object');
      }
      case 'length': {
        const v = unwrapSim(args[0]);
        return typeof v === 'string' || Array.isArray(v) ? v.length : 0;
      }
      case 'str': {
        if (args.length !== 1) throw new Error('str requires exactly 1 argument');
        return stringifyValue(args[0]);
      }
      case 'string': return stringifyValue(args[0]);
      case 'int': {
        if (args.length !== 1) throw new Error('int requires exactly 1 argument');
        const raw = args[0];
        if (isRawInt(raw)) {
          const bi = BigInt(raw.raw);
          if (bi >= SIM_I64_MIN && bi <= SIM_I64_MAX) return makeRawInt(bi.toString());
          throw new Error('int requires a whole number or boolean');
        }
        const v = raw;
        if (typeof v === 'boolean') return v ? 1 : 0;
        if (typeof v === 'number') {
          if (
            !Number.isFinite(v) ||
            Math.trunc(v) !== v ||
            v < -9223372036854775808 ||
            v >= 9223372036854775808
          ) {
            throw new Error('int requires a whole number or boolean');
          }
          const bi = BigInt(Object.is(v, -0) ? 0 : v);
          return makeRawInt(bi.toString());
        }
        if (typeof v === 'string') {
          const trimmed = v.trim();
          const dot = trimmed.indexOf('.');
          const whole = dot >= 0 && trimmed.slice(dot + 1).length > 0 && /^0+$/.test(trimmed.slice(dot + 1)) ? trimmed.slice(0, dot) : trimmed;
          if (/^[+-]?\d+$/.test(whole)) {
            const bi = BigInt(whole);
            if (bi >= SIM_I64_MIN && bi <= SIM_I64_MAX) return makeRawInt(bi.toString());
          }
        }
        throw new Error('int requires a whole number or boolean');
      }
      case 'number': return Number(unwrapSim(args[0]));
      case 'trim': {
        const v = unwrapSim(args[0]);
        if (typeof v !== 'string') throw new Error('invalid argument: trim requires a string');
        return v.trim();
      }
      case 'split': {
        const s = unwrapSim(args[0]);
        const sep = unwrapSim(args[1]);
        if (typeof s !== 'string' || typeof sep !== 'string') throw new Error('invalid argument: split requires string arguments');
        return sep === '' ? [...s] : s.split(sep);
      }
      case 'join': {
        const arr = unwrapSim(args[0]);
        const sep = unwrapSim(args[1]);
        if (!Array.isArray(arr) || typeof sep !== 'string') throw new Error('invalid argument: join requires an array and string separator');
        return arr.map(stringifyValue).join(sep);
      }
      case 'replace': {
        const s = unwrapSim(args[0]);
        const search = unwrapSim(args[1]);
        const replacement = unwrapSim(args[2]);
        if (typeof s !== 'string' || typeof search !== 'string' || typeof replacement !== 'string') {
          throw new Error('invalid argument: replace requires string arguments');
        }
        return search === '' ? replacement + [...s].join(replacement) + replacement : s.split(search).join(replacement);
      }
      case 'slice': {
        const target = unwrapSim(args[0]);
        const start = Number(unwrapSim(args[1]));
        const end = args.length === 3 ? Number(unwrapSim(args[2])) : undefined;
        if (!Number.isSafeInteger(start) || (end !== undefined && !Number.isSafeInteger(end))) {
          throw new Error('invalid argument: slice bounds must be integers');
        }
        if (typeof target === 'string') return [...target].slice(start, end).join('');
        if (Array.isArray(target)) return target.slice(start, end);
        throw new Error('invalid argument: slice requires a string or array');
      }
      case 'contains': {
        const a = unwrapSim(args[0]);
        const b = unwrapSim(args[1]);
        return typeof a === 'string' ? a.includes(String(b)) : Array.isArray(a) && a.includes(b);
      }
      case 'startsWith':
      case 'starts_with':
        return stringifyValue(args[0]).startsWith(stringifyValue(args[1]));
      case 'endsWith':
      case 'ends_with':
        return stringifyValue(args[0]).endsWith(stringifyValue(args[1]));
      case 'at': {
        const collection = unwrapSim(args[0]);
        const idx = Number(unwrapSim(args[1]));
        if (!Number.isSafeInteger(idx)) throw new Error('invalid argument: at requires an integer index');
        if (collection === null || collection === undefined) return null;
        if (Array.isArray(collection)) return collection.at(idx) ?? null;
        if (typeof collection === 'string') return [...collection].at(idx) ?? null;
        throw new Error('invalid argument: at requires an array or string');
      }
      case 'add': {
        const a = unwrapSim(args[0]); const b = unwrapSim(args[1]);
        if (typeof a !== 'number' || !Number.isFinite(a) || typeof b !== 'number' || !Number.isFinite(b)) {
          throw new Error('invalid argument: add requires finite numbers');
        }
        return exactDecimalAdd(a, b);
      }
      case 'sub': {
        const a = unwrapSim(args[0]); const b = unwrapSim(args[1]);
        if (typeof a !== 'number' || !Number.isFinite(a) || typeof b !== 'number' || !Number.isFinite(b)) {
          throw new Error('invalid argument: sub requires finite numbers');
        }
        return exactDecimalSub(a, b);
      }
      case 'mul': {
        const a = unwrapSim(args[0]); const b = unwrapSim(args[1]);
        if (typeof a !== 'number' || !Number.isFinite(a) || typeof b !== 'number' || !Number.isFinite(b)) {
          throw new Error('invalid argument: mul requires finite numbers');
        }
        return exactDecimalMul(a, b);
      }
      case 'div': {
        const a = unwrapSim(args[0]); const b = unwrapSim(args[1]);
        if (typeof a !== 'number' || !Number.isFinite(a) || typeof b !== 'number' || !Number.isFinite(b)) {
          throw new Error('invalid argument: div requires finite numbers');
        }
        return exactDecimalDiv(a, b);
      }
      case 'round': {
        const x = unwrapSim(args[0]);
        const digits = args.length === 2 ? unwrapSim(args[1]) : 0;
        if (typeof x !== 'number' || !Number.isFinite(x) || typeof digits !== 'number' || !Number.isSafeInteger(digits)) {
          throw new Error('invalid argument: round requires a finite number and precision 0..=12');
        }
        return exactDecimalRound(x, digits);
      }
      case 'parse_float':
        return exactDecimalParseFloat(unwrapSim(args[0]));
      case 'json_stringify':
        return canonicalizeJson(unwrapSim(args[0]));
      default: throw new Error('Unknown expression function');
    }
  };
  const validateCallArity = (name: string, count: number): void => {
    switch (name) {
      case 'concat':
      case 'coalesce':
        if (count < 1) throw new Error(`${name} requires at least 1 argument`);
        return;
      case 'lower':
      case 'upper':
      case 'len':
      case 'length':
      case 'str':
      case 'string':
      case 'int':
      case 'number':
      case 'trim':
      case 'parse_float':
      case 'json_stringify':
        if (count !== 1) throw new Error(`${name} requires exactly 1 argument`);
        return;
      case 'contains':
      case 'startsWith':
      case 'endsWith':
      case 'starts_with':
      case 'ends_with':
      case 'split':
      case 'join':
      case 'at':
      case 'add':
      case 'sub':
      case 'mul':
      case 'div':
        if (count !== 2) throw new Error(`${name} requires exactly 2 arguments`);
        return;
      case 'replace':
        if (count !== 3) throw new Error(`${name} requires exactly 3 arguments`);
        return;
      case 'round':
        if (count < 1 || count > 2) throw new Error(`${name} requires 1 or 2 arguments`);
        return;
      case 'slice':
        if (count < 2 || count > 3) throw new Error(`${name} requires 2 or 3 arguments`);
        return;
      default:
        throw new Error('Unknown expression function');
    }
  };
  const STEP_ID_RE = /^[a-z_][a-z0-9_]{0,62}$/;
  const validateScopePath = (path: readonly string[]): void => {
    if (path.some(p => forbidden.has(p))) throw new Error('Forbidden path');
    if (path[0] === 'trigger') return;
    if (path[0] === 'steps' && path.length >= 2 && STEP_ID_RE.test(path[1]!)) return;
    if (path[0] === 'vars' && path.length >= 2) return;
    if (path[0] === 'loop' && ((path[1] === 'item' && path.length >= 2) || (path[1] === 'index' && path.length === 2))) return;
    throw new Error('Invalid or incomplete path scope');
  };
  const primary = (evaluate: boolean): unknown => {
    if (++depth > 64) throw new Error('Expression too deep');
    let result: unknown;
    if (accept('!')) {
      const inner = primary(evaluate);
      result = evaluate ? !unwrapSim(inner) : null;
    }
    else if (accept('-')) {
      const inner = primary(evaluate);
      if (!evaluate) {
        result = null;
      } else if (isRawInt(inner)) {
        const bi = -BigInt(inner.raw);
        if (bi < SIM_I64_MIN || bi > SIM_U64_MAX) {
          throw new Error('Integer literal out of range');
        }
        result = makeRawInt(bi.toString());
      } else {
        result = -Number(inner);
      }
    }
    else if (accept('+')) {
      const inner = primary(evaluate);
      result = evaluate ? Number(unwrapSim(inner)) : null;
    }
    else if (accept('(')) { result = parse(0, evaluate); if (!accept(')')) throw new Error('Missing parenthesis'); }
    else {
      const token = tokens[index++]; if (!token) throw new Error('Missing operand');
      if (/^\d+$/.test(token)) {
        if (/^0\d+$/.test(token)) throw new Error('Invalid integer literal with leading zero');
        const bi = BigInt(token);
        if (bi > SIM_U64_MAX) throw new Error('Integer literal out of range');
        result = makeRawInt(token);
      }
      else if (/^\d/.test(token)) {
        if (!/^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token)) throw new Error('Invalid number literal');
        const parsedNum = Number(token);
        if (!Number.isFinite(parsedNum)) throw new Error('Non-finite number literal');
        result = parsedNum;
      }
      else if (token.startsWith('"')) result = JSON.parse(token) as unknown;
      else if (token.startsWith("'")) result = token.slice(1, -1).replace(/\\(['"\\/bfnrt])/g, (_match, char: string) => ({ b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' } as Record<string, string>)[char] ?? char);
      else if (token === 'true' || token === 'false' || token === 'null') result = token === 'null' ? null : token === 'true';
      else if (/^[A-Za-z_]/.test(token)) {
        if (accept('(')) {
          if (token === 'coalesce') {
            let chosen: unknown = null;
            let resolved = false;
            if (accept(')')) throw new Error('coalesce requires at least 1 argument');
            do {
              if (!evaluate || resolved) {
                parse(0, false);
              } else {
                const candidate = parse(0, true);
                if (candidate !== null && candidate !== undefined) {
                  chosen = candidate;
                  resolved = true;
                }
              }
            } while (accept(','));
            if (!accept(')')) throw new Error('Missing parenthesis');
            result = chosen;
          } else {
            const args: unknown[] = [];
            if (!accept(')')) { do { args.push(parse(0, evaluate)); } while (accept(',')); if (!accept(')')) throw new Error('Missing parenthesis'); }
            validateCallArity(token, args.length);
            result = evaluate ? call(token, args) : null;
          }
        }
        else {
          const path = [token]; while (accept('.')) { const part = tokens[index++]; if (!part || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(part)) throw new Error('Invalid path'); path.push(part); }
          validateScopePath(path);
          result = evaluate ? readDeepPath(context, path.join('.')) : null;
        }
      } else throw new Error('Invalid operand');
    }
    depth--; return result;
  };
  const precedence: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3, '===': 3, '!==': 3, '<': 4, '<=': 4, '>': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 };
  const parse = (minimum: number, evaluate: boolean): unknown => {
    let left = primary(evaluate);
    for (;;) {
      const op = tokens[index] ?? ''; const p = precedence[op]; if (p === undefined || p < minimum) break;
      index++; const right = parse(p + 1, evaluate);
      if (!evaluate) {
        left = null;
        continue;
      }
      const l = unwrapSim(left);
      const r = unwrapSim(right);
      switch (op) {
        case '||': left = l || r; break; case '&&': left = l && r; break;
        case '==': left = l == r; break; case '!=': left = l != r; break;
        case '===': left = l === r; break; case '!==': left = l !== r; break;
        case '<': left = (l as number) < (r as number); break; case '<=': left = (l as number) <= (r as number); break;
        case '>': left = (l as number) > (r as number); break; case '>=': left = (l as number) >= (r as number); break;
        case '+': left = typeof l === 'string' || typeof r === 'string' ? stringifyValue(left) + stringifyValue(right) : Number(l) + Number(r); break;
        case '-': left = Number(l) - Number(r); break; case '*': left = Number(l) * Number(r); break;
        case '/': left = Number(l) / Number(r); break; case '%': left = Number(l) % Number(r); break;
      }
    }
    return left;
  };
  const result = unwrapSim(parse(0, true)); if (index !== tokens.length) throw new Error('Unexpected expression token'); return result;
}
export function evaluateExpression(source: string, context: RecordValue): unknown {
  return expression(source, context);
}

function readDeepPath(value: unknown, path: string): unknown {
  if (!path || path.length > 2048) return undefined;
  const parts = path.split('.');
  if (parts.length > 64) return undefined;
  let current: unknown = value;
  for (const part of parts) {
    if (!part || forbidden.has(part) || !isRecord(current) || !Object.hasOwn(current, part)) return undefined;
    const desc = Object.getOwnPropertyDescriptor(current, part);
    if (!desc || !('value' in desc)) return undefined;
    current = desc.value;
  }
  return current;
}

function assertSafeCanonicalNumberTree(value: unknown, depth = 0): void {
  if (depth > 64) throw new Error('JSON exceeds structural limits');
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER || Object.is(value, -0)) {
      throw new Error('INVALID_CANONICAL_NUMBER');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertSafeCanonicalNumberTree(item, depth + 1);
    return;
  }
  if (isRecord(value)) {
    for (const val of Object.values(value)) assertSafeCanonicalNumberTree(val, depth + 1);
  }
}

interface OutputByteBudget {
  readonly nodeId: string;
  readonly maxStepBytes: number | undefined;
  readonly maxTotalRemaining: number | undefined;
  used: number;
}

function remainingBudgetBytes(budget: OutputByteBudget): number | undefined {
  let limit: number | undefined;
  if (budget.maxStepBytes !== undefined) limit = budget.maxStepBytes - budget.used;
  if (budget.maxTotalRemaining !== undefined) {
    const totalRem = budget.maxTotalRemaining - budget.used;
    limit = limit === undefined ? totalRem : Math.min(limit, totalRem);
  }
  return limit;
}

function consumeBudgetBytes(budget: OutputByteBudget | undefined, delta: number): void {
  if (!budget || delta <= 0) return;
  budget.used += delta;
  if (budget.maxStepBytes !== undefined && budget.used > budget.maxStepBytes) {
    throw new OutputBudgetExceededError('SIMULATION_STEP_OUTPUT_TOO_LARGE', budget.nodeId);
  }
  if (budget.maxTotalRemaining !== undefined && budget.used > budget.maxTotalRemaining) {
    throw new OutputBudgetExceededError('SIMULATION_TOTAL_OUTPUT_TOO_LARGE', budget.nodeId);
  }
}

function measureValueIntoBudget(value: unknown, budget: OutputByteBudget, depth = 0): void {
  if (depth > 64) throw new Error('DepthLimitExceeded');
  if (value === null || value === undefined) {
    consumeBudgetBytes(budget, 4);
    return;
  }
  if (typeof value === 'boolean') {
    consumeBudgetBytes(budget, value ? 4 : 5);
    return;
  }
  if (typeof value === 'number') {
    consumeBudgetBytes(budget, Number.isFinite(value) ? String(value).length : 4);
    return;
  }
  if (typeof value === 'string') {
    const rem = remainingBudgetBytes(budget);
    const minBytes = value.length + 2;
    if (rem !== undefined && minBytes > rem) {
      consumeBudgetBytes(budget, minBytes);
      return;
    }
    consumeBudgetBytes(budget, utf8ByteLength(JSON.stringify(value)));
    return;
  }
  if (Array.isArray(value)) {
    consumeBudgetBytes(budget, 2);
    for (let i = 0; i < value.length; i++) {
      if (i > 0) consumeBudgetBytes(budget, 1);
      measureValueIntoBudget(value[i], budget, depth + 1);
    }
    return;
  }
  if (isRecord(value)) {
    consumeBudgetBytes(budget, 2);
    let first = true;
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (!first) consumeBudgetBytes(budget, 1);
      first = false;
      const rem = remainingBudgetBytes(budget);
      const minKeyBytes = k.length + 3;
      if (rem !== undefined && minKeyBytes > rem) {
        consumeBudgetBytes(budget, minKeyBytes);
        return;
      }
      consumeBudgetBytes(budget, utf8ByteLength(JSON.stringify(k)) + 1);
      measureValueIntoBudget(v, budget, depth + 1);
    }
    return;
  }
  consumeBudgetBytes(budget, 4);
}

function measureStandaloneBytes(value: unknown, budget: OutputByteBudget): number {
  const start = budget.used;
  measureValueIntoBudget(value, budget, 0);
  return budget.used - start;
}

function resolve(value: unknown, context: RecordValue, strictKernelExpr = false, budget?: OutputByteBudget): unknown {
  if (Array.isArray(value)) {
    if (budget) consumeBudgetBytes(budget, 2);
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      if (budget && i > 0) consumeBudgetBytes(budget, 1);
      out.push(resolve(value[i], context, strictKernelExpr, budget));
    }
    return out;
  }
  if (!isRecord(value)) {
    if (budget) measureValueIntoBudget(value, budget, 0);
    return value;
  }
  if (Object.hasOwn(value, '$expr')) {
    if (Object.keys(value).length !== 1 || typeof value.$expr !== 'string') {
      throw new Error(strictKernelExpr ? 'INVALID_EXPRESSION' : 'Invalid expression');
    }
    let evaluated: unknown;
    if (strictKernelExpr) {
      try {
        evaluated = evaluateKernelExpr(value.$expr, context);
        assertSafeCanonicalNumberTree(evaluated);
      } catch {
        throw new Error('INVALID_EXPRESSION');
      }
    } else {
      evaluated = expression(value.$expr, context);
    }
    if (budget) measureValueIntoBudget(evaluated, budget, 0);
    return evaluated;
  }
  if (budget) consumeBudgetBytes(budget, 2);
  const output: RecordValue = {};
  let first = true;
  for (const [key, item] of Object.entries(value)) {
    if (forbidden.has(key)) throw new Error(strictKernelExpr ? 'InvalidPath' : 'Forbidden key');
    if (budget) {
      if (!first) consumeBudgetBytes(budget, 1);
      first = false;
      const rem = remainingBudgetBytes(budget);
      const minKeyBytes = key.length + 3;
      if (rem !== undefined && minKeyBytes > rem) {
        consumeBudgetBytes(budget, minKeyBytes);
      } else {
        consumeBudgetBytes(budget, utf8ByteLength(JSON.stringify(key)) + 1);
      }
    }
    Object.defineProperty(output, key, {
      value: resolve(item, context, strictKernelExpr, budget),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return output;
}

const DEFAULT_CODE_TIMEOUT_MS = 150;
const DEFAULT_CODE_MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_CODE_SOURCE_BYTES = 512 * 1024;

interface NodeVmModule {
  createContext(
    contextObject?: Record<string, unknown>,
    options?: {
      readonly codeGeneration?: { readonly strings?: boolean; readonly wasm?: boolean };
      readonly microtaskMode?: 'afterEvaluate';
    },
  ): unknown;
  Script: new (
    code: string,
    options?: { readonly filename?: string },
  ) => {
    runInContext(
      contextifiedObject: unknown,
      options?: { readonly timeout?: number },
    ): unknown;
  };
}

let cachedNodeVmPromise: Promise<NodeVmModule | null> | undefined;

async function loadNodeVmModule(): Promise<NodeVmModule | null> {
  if (cachedNodeVmPromise !== undefined) return cachedNodeVmPromise;
  cachedNodeVmPromise = (async () => {
    const isNodeRuntime =
      typeof process === 'object' &&
      process !== null &&
      typeof process.versions === 'object' &&
      process.versions !== null &&
      typeof process.versions.node === 'string';
    if (!isNodeRuntime) return null;
    const vmSpecifier = ['node', 'vm'].join(':');
    try {
      const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
      if (typeof getBuiltin === 'function') {
        const builtin = getBuiltin(vmSpecifier);
        if (
          builtin &&
          typeof builtin === 'object' &&
          typeof (builtin as NodeVmModule).createContext === 'function' &&
          typeof (builtin as NodeVmModule).Script === 'function'
        ) {
          return builtin as NodeVmModule;
        }
      }
      const loaded = await (import(/* webpackIgnore: true */ vmSpecifier) as Promise<unknown>);
      if (loaded && typeof loaded === 'object') {
        const candidate = (loaded as { default?: unknown }).default ?? loaded;
        if (
          candidate &&
          typeof candidate === 'object' &&
          typeof (candidate as NodeVmModule).createContext === 'function' &&
          typeof (candidate as NodeVmModule).Script === 'function'
        ) {
          return candidate as NodeVmModule;
        }
      }
    } catch {
      return null;
    }
    return null;
  })();
  return cachedNodeVmPromise;
}

const JS_REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'instanceof', 'new', 'of', 'else', 'do', 'yield', 'await', 'default',
]);
const JS_STATEMENT_PREFIX_KEYWORDS = new Set([
  'return', 'const', 'let', 'var', 'function', 'class', 'if', 'for', 'while', 'do', 'switch', 'try', 'throw', 'with', 'debugger', 'module', 'exports',
]);

interface ScannedCodeToken {
  readonly kind: 'ident' | 'punct' | 'other';
  readonly value: string;
  readonly start: number;
  readonly end: number;
  readonly depth: number;
}

function scanJsTopLevelTokens(source: string): ScannedCodeToken[] {
  const tokens: ScannedCodeToken[] = [];
  const len = source.length;
  const templateBraceDepths: number[] = [];
  let i = 0;
  let depth = 0;
  let prevKind: 'none' | 'ident' | 'punct' | 'value' = 'none';
  let prevValue = '';

  const canStartRegex = (): boolean => {
    if (prevKind === 'none') return true;
    if (prevKind === 'ident') return JS_REGEX_PREFIX_KEYWORDS.has(prevValue);
    if (prevKind === 'punct') return prevValue !== ')' && prevValue !== ']' && prevValue !== '++' && prevValue !== '--';
    return false;
  };

  while (i < len) {
    const ch = source[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\uFEFF') {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i + 1 < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const start = i;
      const quote = ch;
      i += 1;
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === quote) { i += 1; break; }
        i += 1;
      }
      tokens.push({ kind: 'other', value: quote, start, end: i, depth });
      prevKind = 'value';
      prevValue = quote;
      continue;
    }
    if (ch === '`') {
      const start = i;
      i += 1;
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '`') { i += 1; break; }
        if (source[i] === '$' && source[i + 1] === '{') {
          i += 2;
          depth += 1;
          templateBraceDepths.push(depth);
          break;
        }
        i += 1;
      }
      tokens.push({ kind: 'other', value: '`', start, end: i, depth });
      prevKind = 'value';
      prevValue = '`';
      continue;
    }
    if (ch === '}' && templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === depth) {
      const start = i;
      templateBraceDepths.pop();
      depth = Math.max(0, depth - 1);
      i += 1;
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '`') { i += 1; break; }
        if (source[i] === '$' && source[i + 1] === '{') {
          i += 2;
          depth += 1;
          templateBraceDepths.push(depth);
          break;
        }
        i += 1;
      }
      tokens.push({ kind: 'other', value: '`', start, end: i, depth });
      prevKind = 'value';
      prevValue = '`';
      continue;
    }
    if (ch === '/' && canStartRegex()) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < len) {
        const rc = source[i]!;
        if (rc === '\\') { i += 2; continue; }
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) { i += 1; break; }
        else if (rc === '\n' || rc === '\r') break;
        i += 1;
      }
      while (i < len && /[A-Za-z]/.test(source[i]!)) i += 1;
      tokens.push({ kind: 'other', value: '/', start, end: i, depth });
      prevKind = 'value';
      prevValue = '/';
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i]!)) i += 1;
      const value = source.slice(start, i);
      tokens.push({ kind: 'ident', value, start, end: i, depth });
      prevKind = 'ident';
      prevValue = value;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[0-9A-Za-z_.]/.test(source[i]!)) i += 1;
      tokens.push({ kind: 'other', value: source.slice(start, i), start, end: i, depth });
      prevKind = 'value';
      prevValue = '0';
      continue;
    }
    const start = i;
    if (ch === '(' || ch === '[' || ch === '{') {
      tokens.push({ kind: 'punct', value: ch, start, end: i + 1, depth });
      depth += 1;
      i += 1;
      prevKind = 'punct';
      prevValue = ch;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
      tokens.push({ kind: 'punct', value: ch, start, end: i + 1, depth });
      i += 1;
      prevKind = 'punct';
      prevValue = ch;
      continue;
    }
    const two = source.slice(i, i + 2);
    if (two === '++' || two === '--' || two === '=>') {
      tokens.push({ kind: 'punct', value: two, start, end: i + 2, depth });
      i += 2;
      prevKind = 'punct';
      prevValue = two;
      continue;
    }
    tokens.push({ kind: 'punct', value: ch, start, end: i + 1, depth });
    i += 1;
    prevKind = 'punct';
    prevValue = ch;
  }
  return tokens;
}

interface PreparedBoundedCode {
  readonly mode: 'default_export' | 'body' | 'expr';
  readonly bodyCode: string;
  readonly defaultExportIdent?: string;
}

function prepareBoundedCodeSource(source: string, vmMod: NodeVmModule): PreparedBoundedCode {
  if (!source.trim()) throw new Error('Code node source is empty');
  if (utf8ByteLength(source) > MAX_CODE_SOURCE_BYTES) {
    throw new Error('Code node source exceeds maximum size');
  }
  const tokens = scanJsTopLevelTokens(source);
  let defaultExportSpan: { start: number; end: number; namedFnIdent?: string } | null = null;
  let hasDepthZeroStmtKeyword = false;
  let hasInteriorDepthZeroSemi = false;

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    const prev = idx > 0 ? tokens[idx - 1] : undefined;
    const next = idx + 1 < tokens.length ? tokens[idx + 1] : undefined;
    const isPropertyAccess = prev?.kind === 'punct' && prev.value === '.';

    if (tok.kind === 'ident' && tok.value === 'import' && !isPropertyAccess) {
      if (next?.kind === 'punct' && next.value === '(') {
        throw new Error('Dynamic imports are not allowed in code nodes');
      }
      if (tok.depth === 0) {
        throw new Error('Imports are not allowed in code nodes');
      }
    }

    if (tok.depth === 0 && tok.kind === 'ident' && tok.value === 'export' && !isPropertyAccess) {
      if (next?.kind === 'ident' && next.value === 'default' && next.depth === 0) {
        if (defaultExportSpan !== null) {
          throw new Error('Multiple default exports are not allowed in code nodes');
        }
        const afterDefault = tokens[idx + 2];
        const afterFn = tokens[idx + 3];
        const afterName = tokens[idx + 4];
        const namedFnIdent =
          afterDefault?.kind === 'ident' &&
          afterDefault.value === 'function' &&
          afterFn?.kind === 'ident' &&
          afterName?.kind === 'punct' &&
          afterName.value === '('
            ? afterFn.value
            : undefined;
        defaultExportSpan = { start: tok.start, end: next.end, ...(namedFnIdent ? { namedFnIdent } : {}) };
        idx += 1;
        continue;
      }
      throw new Error('Only default export is allowed in code nodes');
    }

    if (tok.depth === 0 && tok.kind === 'ident' && !isPropertyAccess && JS_STATEMENT_PREFIX_KEYWORDS.has(tok.value)) {
      hasDepthZeroStmtKeyword = true;
    }
    if (tok.depth === 0 && tok.kind === 'punct' && tok.value === ';' && idx < tokens.length - 1) {
      hasInteriorDepthZeroSemi = true;
    }
  }

  if (defaultExportSpan !== null) {
    const replacement = defaultExportSpan.namedFnIdent ? '' : '__archway_default_export__ =';
    const transformed =
      source.slice(0, defaultExportSpan.start) +
      replacement +
      source.slice(defaultExportSpan.end);
    return {
      mode: 'default_export',
      bodyCode: transformed,
      ...(defaultExportSpan.namedFnIdent ? { defaultExportIdent: defaultExportSpan.namedFnIdent } : {}),
    };
  }

  if (!hasDepthZeroStmtKeyword && !hasInteriorDepthZeroSemi && tokens.length > 0) {
    const lastTok = tokens[tokens.length - 1]!;
    const exprCandidate =
      lastTok.depth === 0 && lastTok.kind === 'punct' && lastTok.value === ';'
        ? source.slice(0, lastTok.start)
        : source;
    try {
      new vmMod.Script(`(function(input) { "use strict"; return (\n${exprCandidate}\n); })`, {
        filename: 'archway-code-expr-check.js',
      });
      return { mode: 'expr', bodyCode: exprCandidate };
    } catch {
      // Fall through to statement body mode.
    }
  }

  return { mode: 'body', bodyCode: source };
}

const VM_BOOTSTRAP_HELPERS = `
const __jsonParse = JSON.parse;
const __jsonStringify = JSON.stringify;
const __freeze = Object.freeze;
const __defineProp = Object.defineProperty;
const __isArray = Array.isArray;
const __isFinite = Number.isFinite;
const __getOwnPropNames = Object.getOwnPropertyNames;
const __getOwnPropSymbols = Object.getOwnPropertySymbols;
const __getOwnPropDesc = Object.getOwnPropertyDescriptor;
const __Set = Set;
const __Error = Error;
const __TypeError = TypeError;
const __FORBIDDEN_KEYS = new __Set(['__proto__', 'prototype', 'constructor']);
const __MAX_OUTPUT_DEPTH = 64;
const __MAX_OUTPUT_VALUES = 100000;

const __deepFreeze = (val) => {
  if (val === null || (typeof val !== 'object' && typeof val !== 'function')) return val;
  if (__isArray(val)) {
    for (let i = 0; i < val.length; i++) __deepFreeze(val[i]);
  } else {
    const keys = __getOwnPropNames(val);
    for (let i = 0; i < keys.length; i++) __deepFreeze(val[keys[i]]);
  }
  return __freeze(val);
};

const __safeConsole = __freeze({
  log() {},
  warn() {},
  error() {},
  info() {},
  debug() {},
});
__defineProp(globalThis, 'console', { value: __safeConsole, writable: false, enumerable: false, configurable: false });
if (typeof Promise === 'function' && Promise.prototype) {
  __defineProp(Promise.prototype, 'then', {
    value() {
      throw new __TypeError('Async Promises are not supported in synchronous code nodes');
    },
    writable: false,
    enumerable: false,
    configurable: false,
  });
}
__defineProp(globalThis, 'Promise', {
  value: function Promise() {
    throw new __TypeError('Async Promises are not supported in synchronous code nodes');
  },
  writable: false,
  enumerable: false,
  configurable: false,
});

if (typeof globalThis.URLSearchParams === 'undefined') {
  const __enc = (s) => encodeURIComponent(String(s)).replace(/%20/g, '+');
  const __dec = (s) => {
    try { return decodeURIComponent(String(s).replace(/\\+/g, ' ')); } catch { return String(s); }
  };
  class URLSearchParams {
    constructor(init) {
      this._entries = [];
      if (init === undefined || init === null) return;
      if (typeof init === 'string') {
        const trimmed = init.startsWith('?') ? init.slice(1) : init;
        if (!trimmed) return;
        for (const pair of trimmed.split('&')) {
          if (!pair) continue;
          const eq = pair.indexOf('=');
          if (eq === -1) this._entries.push([__dec(pair), '']);
          else this._entries.push([__dec(pair.slice(0, eq)), __dec(pair.slice(eq + 1))]);
        }
      } else if (init instanceof URLSearchParams) {
        for (const [k, v] of init._entries) this._entries.push([k, v]);
      } else if (typeof init[Symbol.iterator] === 'function') {
        for (const pair of init) {
          const arr = Array.from(pair);
          if (arr.length !== 2) throw new __TypeError('URLSearchParams tuple must have length 2');
          this._entries.push([String(arr[0]), String(arr[1])]);
        }
      } else if (typeof init === 'object') {
        for (const [k, v] of Object.entries(init)) {
          this._entries.push([String(k), String(v)]);
        }
      }
    }
    get size() { return this._entries.length; }
    append(name, value) { this._entries.push([String(name), String(value)]); }
    delete(name, value) {
      const n = String(name);
      const hasVal = value !== undefined;
      const v = hasVal ? String(value) : '';
      this._entries = this._entries.filter(([k, val]) => !(k === n && (!hasVal || val === v)));
    }
    get(name) {
      const n = String(name);
      for (const [k, v] of this._entries) if (k === n) return v;
      return null;
    }
    getAll(name) {
      const n = String(name);
      const out = [];
      for (const [k, v] of this._entries) if (k === n) out.push(v);
      return out;
    }
    has(name, value) {
      const n = String(name);
      const hasVal = value !== undefined;
      const v = hasVal ? String(value) : '';
      return this._entries.some(([k, val]) => k === n && (!hasVal || val === v));
    }
    set(name, value) {
      const n = String(name);
      const v = String(value);
      let replaced = false;
      const next = [];
      for (const entry of this._entries) {
        if (entry[0] === n) {
          if (!replaced) { next.push([n, v]); replaced = true; }
        } else {
          next.push(entry);
        }
      }
      if (!replaced) next.push([n, v]);
      this._entries = next;
    }
    sort() { this._entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)); }
    keys() { return this._entries.map(e => e[0])[Symbol.iterator](); }
    values() { return this._entries.map(e => e[1])[Symbol.iterator](); }
    entries() { return this._entries.map(e => [e[0], e[1]])[Symbol.iterator](); }
    [Symbol.iterator]() { return this.entries(); }
    forEach(cb, thisArg) { for (const [k, v] of this._entries) cb.call(thisArg, v, k, this); }
    toString() { return this._entries.map(([k, v]) => __enc(k) + '=' + __enc(v)).join('&'); }
  }
  __defineProp(globalThis, 'URLSearchParams', { value: URLSearchParams, writable: false, enumerable: false, configurable: false });
}

const __serializeBoundedOutput = (root, maxBytes) => {
  if (root === undefined) {
    throw new __TypeError('Code node returned undefined; return a JSON-serializable value');
  }
  const ancestors = new __Set();
  let visited = 0;
  const validate = (val, depth) => {
    if (depth > __MAX_OUTPUT_DEPTH) throw new __Error('Code output exceeds maximum nesting depth');
    if (++visited > __MAX_OUTPUT_VALUES) throw new __Error('Code output exceeds maximum value count');
    if (val === null) return null;
    const t = typeof val;
    if (t === 'boolean' || t === 'string') return val;
    if (t === 'number') {
      if (!__isFinite(val)) throw new __TypeError('Code output contains non-finite number');
      return val;
    }
    if (t === 'function' || t === 'symbol' || t === 'bigint' || t === 'undefined') {
      throw new __TypeError('Code output must be JSON-serializable');
    }
    if (typeof val.then === 'function') {
      throw new __TypeError('Code node must return a synchronous JSON value, not a Promise');
    }
    if (typeof val.toJSON === 'function') {
      return validate(val.toJSON(), depth + 1);
    }
    if (ancestors.has(val)) throw new __TypeError('Code output contains circular reference');
    ancestors.add(val);
    try {
      if (__isArray(val)) {
        const out = [];
        for (let i = 0; i < val.length; i++) {
          const item = val[i];
          if (item === undefined) throw new __TypeError('Code output array contains undefined');
          out.push(validate(item, depth + 1));
        }
        return out;
      }
      if (__getOwnPropSymbols(val).length > 0) {
        throw new __TypeError('Code output contains symbol keys');
      }
      const out = Object.create(null);
      const keys = __getOwnPropNames(val);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const desc = __getOwnPropDesc(val, k);
        if (!desc || !desc.enumerable) continue;
        if (__FORBIDDEN_KEYS.has(k)) throw new __TypeError('Code output contains forbidden key: ' + k);
        const child = val[k];
        if (child === undefined) continue;
        out[k] = validate(child, depth + 1);
      }
      return out;
    } finally {
      ancestors.delete(val);
    }
  };
  const clean = validate(root, 0);
  const encoded = __jsonStringify(clean);
  if (typeof encoded !== 'string') {
    throw new __TypeError('Code output could not be serialized to JSON');
  }
  if (encoded.length > maxBytes) {
    throw new __Error('Code output exceeds ' + maxBytes + ' byte limit');
  }
  return encoded;
};
`;

function escapeJsStringLiteral(text: string): string {
  return JSON.stringify(text).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function parseCleanHostJson(jsonText: string): unknown {
  const parsed: unknown = JSON.parse(jsonText);
  const assertNoForbidden = (val: unknown, depth = 0): void => {
    if (depth > 64 || val === null || typeof val !== 'object') return;
    if (Array.isArray(val)) {
      for (const item of val) assertNoForbidden(item, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(val as RecordValue)) {
      if (forbidden.has(k)) throw new Error(`Code output contains forbidden key: ${k}`);
      assertNoForbidden(v, depth + 1);
    }
  };
  assertNoForbidden(parsed);
  return parsed;
}

function evaluateJsInBoundedVm(
  vmMod: NodeVmModule,
  source: string,
  input: unknown,
  options: DefaultBoundedCodeEvaluatorOptions = {},
): unknown {
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 1
      ? Math.min(Math.trunc(options.timeoutMs), 5_000)
      : DEFAULT_CODE_TIMEOUT_MS;
  const maxOutputBytes =
    typeof options.maxOutputBytes === 'number' && Number.isFinite(options.maxOutputBytes) && options.maxOutputBytes >= 1
      ? Math.min(Math.trunc(options.maxOutputBytes), 1024 * 1024)
      : DEFAULT_CODE_MAX_OUTPUT_BYTES;

  const prepared = prepareBoundedCodeSource(source, vmMod);
  let inputJson: string;
  try {
    inputJson = JSON.stringify(input === undefined ? null : input);
    if (typeof inputJson !== 'string') inputJson = 'null';
  } catch {
    throw new Error('Code node input is not JSON-serializable');
  }

  let execSnippet: string;
  if (prepared.mode === 'default_export') {
    if (prepared.defaultExportIdent) {
      execSnippet = `
        const __archway_run_user__ = (__archway_input__) => {
          'use strict';
          ${prepared.bodyCode}
          ;
          if (typeof ${prepared.defaultExportIdent} !== 'function') {
            throw new __TypeError('Code node default export must be a function');
          }
          return ${prepared.defaultExportIdent}(__archway_input__);
        };
        return __archway_run_user__(__input);
      `;
    } else {
      execSnippet = `
        const __archway_run_user__ = (__archway_input__) => {
          'use strict';
          let __archway_default_export__;
          ${prepared.bodyCode}
          ;
          if (typeof __archway_default_export__ !== 'function') {
            throw new __TypeError('Code node default export must be a function');
          }
          return __archway_default_export__(__archway_input__);
        };
        return __archway_run_user__(__input);
      `;
    }
  } else if (prepared.mode === 'expr') {
    execSnippet = `
      const __archway_run_user__ = (input) => {
        'use strict';
        const __val = (\n${prepared.bodyCode}\n);
        return typeof __val === 'function' ? __val(input) : __val;
      };
      return __archway_run_user__(__input);
    `;
  } else {
    execSnippet = `
      const __archway_run_user__ = (__archway_input__) => {
        'use strict';
        const module = { exports: undefined };
        const exports = {};
        const __archway_body__ = function(input) {
          ${prepared.bodyCode}
          ;
          if (typeof run === 'function') { return run(input); }
          if (typeof module.exports === 'function') { return module.exports(input); }
          if (module.exports !== undefined) { return module.exports; }
          if (typeof exports.default === 'function') { return exports.default(input); }
          if (typeof exports.run === 'function') { return exports.run(input); }
        };
        return __archway_body__(__archway_input__);
      };
      return __archway_run_user__(__input);
    `;
  }

  const fullScript = `(() => {
    'use strict';
    ${VM_BOOTSTRAP_HELPERS}
    const __input = __deepFreeze(__jsonParse(${escapeJsStringLiteral(inputJson)}));
    const __result = (() => {
      ${execSnippet}
    })();
    return __serializeBoundedOutput(__result, ${maxOutputBytes});
  })()`;

  const sandbox = Object.create(null) as Record<string, unknown>;
  const context = vmMod.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });
  const script = new vmMod.Script(fullScript, { filename: 'archway-dry-run-code.js' });
  const serialized = script.runInContext(context, { timeout: timeoutMs });
  if (typeof serialized !== 'string') {
    throw new Error('Code output could not be serialized to JSON');
  }
  if (utf8ByteLength(serialized) > maxOutputBytes) {
    throw new Error(`Code output exceeds ${maxOutputBytes} byte limit`);
  }
  return parseCleanHostJson(serialized);
}

export function createDefaultBoundedCodeEvaluator(
  options: DefaultBoundedCodeEvaluatorOptions = {},
): (node: Node, input: unknown) => Promise<unknown> {
  return async (node: Node, input: unknown): Promise<unknown> => {
    const vmMod = await loadNodeVmModule();
    if (!vmMod) {
      throw new Error('Default bounded code evaluator requires Node.js vm module');
    }
    const source = typeof node.code === 'string' ? node.code : '';
    return evaluateJsInBoundedVm(vmMod, source, input, options);
  };
}

interface StepPathRef {
  readonly stepId: string;
  readonly subPath: readonly string[];
}

function collectExprStepRefs(exprSource: string, stepRefs: StepPathRef[], loopFlag: { refLoop: boolean }): void {
  try {
    const parsed = parseKernelExpr(exprSource);
    for (const path of parsed.paths) {
      if (path[0] === 'steps' && typeof path[1] === 'string' && !forbidden.has(path[1])) {
        stepRefs.push({ stepId: path[1], subPath: path.slice(2) });
      } else if (path[0] === 'loop') {
        loopFlag.refLoop = true;
      }
    }
    return;
  } catch {
    // Non-strict expression fallback: scan tokens outside string literals.
  }
  const tokens = scanJsTopLevelTokens(exprSource);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== 'ident') continue;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    if (prev?.kind === 'punct' && prev.value === '.') continue;
    const dot = tokens[i + 1];
    const next = tokens[i + 2];
    if (tok.value === 'steps' && dot?.kind === 'punct' && dot.value === '.' && next?.kind === 'ident') {
      const subPath: string[] = [];
      let cursor = i + 3;
      while (cursor + 1 < tokens.length) {
        const segDot = tokens[cursor];
        const segIdent = tokens[cursor + 1];
        if (segDot?.kind === 'punct' && segDot.value === '.' && segIdent?.kind === 'ident') {
          subPath.push(segIdent.value);
          cursor += 2;
        } else {
          break;
        }
      }
      if (!forbidden.has(next.value)) {
        stepRefs.push({ stepId: next.value, subPath });
      }
    } else if (tok.value === 'loop' && (dot?.kind === 'punct' && dot.value === '.')) {
      loopFlag.refLoop = true;
    }
  }
}

function collectPathStepRef(path: string, stepRefs: StepPathRef[], loopFlag: { refLoop: boolean }): void {
  if (path.startsWith('steps.')) {
    const parts = path.split('.');
    const seg = parts[1];
    if (seg && !forbidden.has(seg)) stepRefs.push({ stepId: seg, subPath: parts.slice(2) });
  } else if (path === 'loop' || path.startsWith('loop.')) {
    loopFlag.refLoop = true;
  }
}

function collectFilterStepRefs(filter: unknown, stepRefs: StepPathRef[], loopFlag: { refLoop: boolean }, depth = 0): void {
  if (depth > 12 || !isRecord(filter)) return;
  if (typeof filter.path === 'string') {
    collectPathStepRef(filter.path, stepRefs, loopFlag);
  }
  if (Array.isArray(filter.children)) {
    for (const child of filter.children) collectFilterStepRefs(child, stepRefs, loopFlag, depth + 1);
  }
  if (filter.child !== undefined) {
    collectFilterStepRefs(filter.child, stepRefs, loopFlag, depth + 1);
  }
  if (filter.where !== undefined) {
    collectFilterStepRefs(filter.where, stepRefs, loopFlag, depth + 1);
  }
}

function collectValueStepRefs(
  value: unknown,
  stepRefs: StepPathRef[] = [],
  loopFlag: { refLoop: boolean } = { refLoop: false },
  depth = 0,
): { readonly stepRefs: readonly StepPathRef[]; readonly refLoop: boolean } {
  if (depth > 24 || value === null || value === undefined) return { stepRefs, refLoop: loopFlag.refLoop };
  if (typeof value === 'string') {
    if (value.startsWith('steps.') || value === 'loop' || value.startsWith('loop.')) {
      collectPathStepRef(value, stepRefs, loopFlag);
    }
    if (value.includes('{{')) {
      const re = /\{\{([\s\S]*?)\}\}/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(value)) !== null) {
        if (m[1]?.trim()) collectExprStepRefs(m[1].trim(), stepRefs, loopFlag);
      }
    }
    return { stepRefs, refLoop: loopFlag.refLoop };
  }
  if (Array.isArray(value)) {
    for (const item of value) collectValueStepRefs(item, stepRefs, loopFlag, depth + 1);
    return { stepRefs, refLoop: loopFlag.refLoop };
  }
  if (isRecord(value)) {
    if (Object.hasOwn(value, '$expr') && typeof value.$expr === 'string') {
      collectExprStepRefs(value.$expr, stepRefs, loopFlag);
      return { stepRefs, refLoop: loopFlag.refLoop };
    }
    if (typeof value.op === 'string' && (typeof value.path === 'string' || Array.isArray(value.children) || value.child !== undefined || value.where !== undefined)) {
      collectFilterStepRefs(value, stepRefs, loopFlag, 0);
      return { stepRefs, refLoop: loopFlag.refLoop };
    }
    for (const child of Object.values(value)) {
      collectValueStepRefs(child, stepRefs, loopFlag, depth + 1);
    }
  }
  return { stepRefs, refLoop: loopFlag.refLoop };
}

const SIM_SCHEMA_HASH_RE = /^sha256:[0-9a-f]{64}$/;

export function classifyDryRunStepExecutionKind(
  node: {
    readonly type?: string;
    readonly method?: unknown;
    readonly sideEffects?: unknown;
    readonly allowGovernedWrites?: unknown;
    readonly mutationPolicy?: unknown;
    readonly writePolicy?: unknown;
    readonly operation?: unknown;
  } | undefined,
  opts: { readonly usedPin: boolean; readonly runMode: NodeRunMode; readonly usedHook?: boolean },
): DryRunStepExecutionKind {
  if (opts.usedPin) return 'pinned';
  if (opts.runMode !== 'live') return 'skipped';
  if (opts.usedHook) return 'executed';
  switch (node?.type) {
    case 'branch':
    case 'switch':
    case 'transform':
    case 'split_out':
    case 'aggregate':
    case 'sort':
    case 'limit':
    case 'dedupe':
    case 'compare_datasets':
    case 'wait':
    case 'for_each':
    case 'parallel':
    case 'merge':
    case 'noop':
    case 'respond_to_webhook':
    case 'stop_and_error':
      return 'executed';
    case 'llm':
    case 'query':
    case 'refresh_entity':
    case 'code':
    case 'hold_until':
      return 'simulated';
    case 'http_request': {
      const method = typeof node.method === 'string' ? node.method.toUpperCase() : 'GET';
      const isReadOnlyHttp = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
      return isReadOnlyHttp && node.sideEffects !== 'idempotent' && node.sideEffects !== 'non_idempotent' ? 'simulated' : 'suppressed';
    }
    case 'connect_tool':
      return node.sideEffects === 'none' ? 'simulated' : 'suppressed';
    case 'agent':
      return node.allowGovernedWrites === true ? 'suppressed' : 'simulated';
    case 'agent_loop':
      return node.mutationPolicy === 'warrant_required' ||
        node.writePolicy === 'warrant_required' ||
        node.allowGovernedWrites === true
        ? 'suppressed'
        : 'simulated';
    case 'file_transform':
      return node.operation === 'blob_put' ? 'suppressed' : 'simulated';
    case 'approval':
    case 'cli':
      return 'suppressed';
    case 'subflow':
      return node.sideEffects === 'none' ? 'simulated' : 'suppressed';
    default:
      return 'simulated';
  }
}

export async function simulateFlowDryRun(definition: unknown, options: DryRunSimulationOptions = {}): Promise<DryRunSimulationResult> {
  const strictKernelExpr = options.strictKernelExpr === true;
  const resolveVal = (value: unknown, ctx: RecordValue, budget?: OutputByteBudget): unknown => resolve(value, ctx, strictKernelExpr, budget);
  const emptyProvenance = (): DryRunProvenanceSummary => ({
    executed: [],
    simulated: [],
    pinned: [],
    suppressed: [],
    skipped: [],
    executedExternalWrites: 0,
  });
  const validation = (options.validator ?? new PureTsFlowValidator({ strict: strictKernelExpr })).validateFlow(definition);
  if (!validation.ok) return { ok: false, dryRun: true, executedExternalWrites: 0, executedReadOnlyHooks: 0, finalStatus: 'failed', steps: [], provenanceSummary: emptyProvenance(), error: 'Invalid flow definition', validation };
  const steps: DryRunStepTrace[] = []; let executedReadOnlyHooks = 0; let webhookResponse: DryRunWebhookResponse | undefined;
  let allDefinitionNodes: readonly Node[] | undefined;
  const collectAllNodeIds = (nodeList: readonly Node[], out: string[] = [], depth = 0): string[] => {
    if (depth > 16) return out;
    for (const n of nodeList) {
      out.push(n.id);
      const inlineBody = extractInlineForEachBody(n);
      if (inlineBody) collectAllNodeIds(inlineBody.bodyNodes, out, depth + 1);
    }
    return out;
  };
  const buildProvenanceSummary = (): DryRunProvenanceSummary => {
    const executed: string[] = [];
    const simulated: string[] = [];
    const pinned: string[] = [];
    const suppressed: string[] = [];
    const skipped: string[] = [];
    const inconclusive: string[] = [];
    const seenByKind: Record<DryRunStepExecutionKind, Set<string>> = {
      executed: new Set<string>(),
      simulated: new Set<string>(),
      pinned: new Set<string>(),
      suppressed: new Set<string>(),
      skipped: new Set<string>(),
    };
    const seenInconclusive = new Set<string>();
    const visitedIds = new Set<string>();
    const pushUnique = (kind: DryRunStepExecutionKind, id: string) => {
      if (seenByKind[kind].has(id)) return;
      seenByKind[kind].add(id);
      switch (kind) {
        case 'executed': executed.push(id); break;
        case 'simulated': simulated.push(id); break;
        case 'pinned': pinned.push(id); break;
        case 'suppressed': suppressed.push(id); break;
        case 'skipped': skipped.push(id); break;
      }
    };
    for (const step of steps) {
      visitedIds.add(step.nodeId);
      pushUnique(step.executionKind ?? 'executed', step.nodeId);
      if (step.inconclusive === true && !seenInconclusive.has(step.nodeId)) {
        seenInconclusive.add(step.nodeId);
        inconclusive.push(step.nodeId);
      }
    }
    if (allDefinitionNodes && !options.stopAfterNodeId && !options.restrictToAncestorsByEntry) {
      for (const id of collectAllNodeIds(allDefinitionNodes)) {
        if (!visitedIds.has(id)) {
          pushUnique('skipped', id);
        }
      }
    }
    return {
      executed,
      simulated,
      pinned,
      suppressed,
      skipped,
      ...(inconclusive.length > 0 ? { inconclusive } : {}),
      executedExternalWrites: 0,
    };
  };
  let buildPinWarnings: () => string[] = () => [];
  const result = (error?: string): DryRunSimulationResult => {
    const pinWarnings = buildPinWarnings();
    return {
      ok: !error,
      dryRun: true,
      executedExternalWrites: 0,
      executedReadOnlyHooks,
      finalStatus: error ? 'failed' : 'succeeded',
      steps,
      provenanceSummary: buildProvenanceSummary(),
      ...(pinWarnings.length > 0 ? { pinWarnings } : {}),
      ...(error ? { error } : {}),
      ...(webhookResponse ? { webhookResponse } : {}),
    };
  };
  try {
    if (!isRecord(definition) || !isRecord(definition.trigger) || typeof definition.trigger.id !== 'string' || !Array.isArray(definition.nodes) || !Array.isArray(definition.edges)) throw new Error('Invalid flow definition');
    allDefinitionNodes = definition.nodes as Node[];
    const nodes = new Map((definition.nodes as Node[]).map(node => [node.id, node]));
    const edges = definition.edges as Edge[];
    const definitionPins = isRecord(definition.pinData) ? definition.pinData : {};
    const optionPins = isRecord(options.pinData) ? options.pinData : {};
    const ignorePins = options.ignorePins === true;
    const mergedPins = { ...definitionPins, ...optionPins };
    if (scanRawSecrets(mergedPins).length) throw new Error('Raw secrets forbidden in pin data');
    const triggerId = definition.trigger.id;
    const triggerPin = Object.hasOwn(optionPins, triggerId)
      ? optionPins[triggerId]
      : Object.hasOwn(definitionPins, triggerId)
        ? definitionPins[triggerId]
        : undefined;
    const pins: RecordValue = ignorePins
      ? (triggerPin !== undefined ? { [triggerId]: triggerPin } : {})
      : mergedPins;
    const hasCustomTriggerInput =
      options.triggerPayload !== undefined &&
      (!Object.hasOwn(definitionPins, triggerId) || !safeCanonicalEqual(options.triggerPayload, definitionPins[triggerId]));
    const usedStaticDefinitionPin = (nodeId: string): boolean => {
      if (ignorePins || !Object.hasOwn(definitionPins, nodeId)) return false;
      if (!Object.hasOwn(optionPins, nodeId)) return true;
      return safeCanonicalEqual(optionPins[nodeId], definitionPins[nodeId]);
    };
    buildPinWarnings = (): string[] => {
      if (ignorePins || !hasCustomTriggerInput) return [];
      const shadowedSteps: Array<{ readonly nodeId: string; readonly output: unknown }> = [];
      const seenShadowedIds = new Set<string>();
      for (const step of steps) {
        if (
          step.usedPinData &&
          PIN_SHADOW_CHECK_NODE_TYPES.has(step.type) &&
          usedStaticDefinitionPin(step.nodeId) &&
          !seenShadowedIds.has(step.nodeId)
        ) {
          seenShadowedIds.add(step.nodeId);
          shadowedSteps.push({ nodeId: step.nodeId, output: step.output });
        }
      }
      if (shadowedSteps.length === 0) return [];
      const warningsOut: string[] = [
        `Static definition.pinData shadowed custom triggerPayload on step(s): ${shadowedSteps.map(s => s.nodeId).join(', ')}. Pass ignorePins: true (or update pinData) to simulate against the custom trigger input instead of saved fixtures.`,
      ];
      const triggerIds = extractTriggerEntityIds(options.triggerPayload);
      if (triggerIds.length > 0) {
        const triggerVariants = new Set<string>();
        for (const entry of triggerIds) {
          for (const v of expandEntityIdVariants(entry.value)) triggerVariants.add(v);
        }
        const triggerIdSummary = triggerIds
          .map(entry => `${entry.field}=${JSON.stringify(sanitizeWarningId(entry.value))}`)
          .join(', ');
        for (const shadowed of shadowedSteps) {
          const pinnedIds = extractPinnedStepEntityIds(shadowed.output);
          if (pinnedIds.length === 0) continue;
          const hasOverlap = pinnedIds.some(entry => {
            for (const v of expandEntityIdVariants(entry.value)) {
              if (triggerVariants.has(v)) return true;
            }
            return false;
          });
          if (!hasOverlap) {
            const pinnedSummary = pinnedIds
              .map(entry => `${entry.field}=${JSON.stringify(sanitizeWarningId(entry.value))}`)
              .join(', ');
            warningsOut.push(
              `Pin ID mismatch on step "${shadowed.nodeId}": custom trigger supplied ${triggerIdSummary}, but static pinData returned ${pinnedSummary}.`,
            );
          }
        }
      }
      return warningsOut;
    };
    const context: RecordValue = { trigger: options.triggerPayload ?? triggerPin ?? {}, steps: Object.create(null) as RecordValue, vars: {}, loop: {} };
    const maxSteps = Math.max(1, Math.min(options.maxSteps ?? 10_000, 100_000));
    const maxStepOutputBytes =
      typeof options.maxStepOutputBytes === 'number' && Number.isFinite(options.maxStepOutputBytes) && options.maxStepOutputBytes > 0
        ? Math.trunc(options.maxStepOutputBytes)
        : undefined;
    const maxTotalOutputBytes =
      typeof options.maxTotalOutputBytes === 'number' && Number.isFinite(options.maxTotalOutputBytes) && options.maxTotalOutputBytes > 0
        ? Math.trunc(options.maxTotalOutputBytes)
        : undefined;
    const hasOutputBudget = maxStepOutputBytes !== undefined || maxTotalOutputBytes !== undefined;
    let totalOutputBytes = 0;
    const createStepBudget = (nodeId: string): OutputByteBudget | undefined =>
      hasOutputBudget
        ? {
            nodeId,
            maxStepBytes: maxStepOutputBytes,
            maxTotalRemaining: maxTotalOutputBytes !== undefined ? Math.max(0, maxTotalOutputBytes - totalOutputBytes) : undefined,
            used: 0,
          }
        : undefined;
    const createIntermediateBudget = (nodeId: string): OutputByteBudget | undefined => {
      if (!hasOutputBudget) return undefined;
      const baseLimit = maxStepOutputBytes ?? maxTotalOutputBytes ?? 65_536;
      return {
        nodeId,
        maxStepBytes: Math.max(baseLimit * 4, 262_144),
        maxTotalRemaining: undefined,
        used: 0,
      };
    };
    const checkOutputBudget = (nodeId: string, value: unknown, addToTotal: boolean): number => {
      const budget = createStepBudget(nodeId);
      if (!budget) return 0;
      if (value === undefined) return 0;
      measureValueIntoBudget(value, budget, 0);
      if (addToTotal) {
        totalOutputBytes += budget.used;
        if (maxTotalOutputBytes !== undefined && totalOutputBytes > maxTotalOutputBytes) {
          throw new OutputBudgetExceededError('SIMULATION_TOTAL_OUTPUT_TOO_LARGE', nodeId);
        }
      }
      return budget.used;
    };
    interface SimulatedApprovalBinding {
      readonly nodeId: string;
      readonly warrant: unknown;
      readonly tool: string | null;
      readonly schemaHash: string | null;
      readonly governedArgsCanonical: string | null;
    }
    const issuedApprovals = new Map<string, SimulatedApprovalBinding>();
    const consumedApprovals = new Set<string>();
    const syntheticDryRunStepIds = new Set<string>();
    const syntheticDataSources = new Map<string, Set<string>>();
    const syntheticResultsSources = new Map<string, Set<string>>();
    const approvalSyntheticSources = new Map<string, Set<string>>();
    let loopDataTaintedSources = new Set<string>();
    const cloneSourceMap = (source: ReadonlyMap<string, Set<string>>): Map<string, Set<string>> => {
      const out = new Map<string, Set<string>>();
      for (const [k, v] of source) out.set(k, new Set(v));
      return out;
    };
    const restoreSourceMap = (target: Map<string, Set<string>>, snapshot: ReadonlyMap<string, Set<string>>): void => {
      target.clear();
      for (const [k, v] of snapshot) target.set(k, new Set(v));
    };
    const isCountOnlyLoopPath = (subPath: readonly string[]): boolean =>
      subPath.length >= 2 &&
      subPath[0] === 'output' &&
      (subPath[1] === 'count' || subPath[1] === 'batchCount');
    const collectSyntheticDeps = (
      value: unknown,
      opts?: { readonly allowApprovedStepIds?: ReadonlySet<string> },
    ): string[] => {
      const { stepRefs, refLoop } = collectValueStepRefs(value);
      const found = new Set<string>();
      if (refLoop) {
        for (const src of loopDataTaintedSources) found.add(src);
      }
      for (const ref of stepRefs) {
        if (opts?.allowApprovedStepIds?.has(ref.stepId)) {
          const approvalDeps = approvalSyntheticSources.get(ref.stepId);
          if (approvalDeps) {
            for (const src of approvalDeps) found.add(src);
          }
          continue;
        }
        const fullDeps = syntheticDataSources.get(ref.stepId);
        if (fullDeps) {
          for (const src of fullDeps) found.add(src);
          continue;
        }
        const resultDeps = syntheticResultsSources.get(ref.stepId);
        if (resultDeps && !isCountOnlyLoopPath(ref.subPath)) {
          for (const src of resultDeps) found.add(src);
        }
      }
      return [...found].sort(compareStringsByScalar);
    };
    const collectNodeInputSyntheticDeps = (node: Node): string[] => {
      const fieldsToCheck: unknown[] = [
        node.input, node.source, node.items, node.output, node.fields, node.merge,
        node.mapping, node.template, node.args, node.params, node.query,
        node.a, node.left, node.datasetA, node.sourceA,
        node.b, node.right, node.datasetB, node.sourceB,
        node.groupBy, node.aggregations, node.operations, node.field, node.key, node.by,
      ];
      const found = new Set<string>();
      for (const entry of fieldsToCheck) {
        if (entry === undefined) continue;
        for (const src of collectSyntheticDeps(entry)) found.add(src);
      }
      return [...found].sort(compareStringsByScalar);
    };
    const getSyntheticIdentityStepIds = (): Set<string> => {
      const ids = new Set<string>(syntheticDryRunStepIds);
      for (const id of syntheticDataSources.keys()) {
        if (!issuedApprovals.has(id) || approvalSyntheticSources.has(id)) ids.add(id);
      }
      for (const id of syntheticResultsSources.keys()) ids.add(id);
      return ids;
    };
    let count = 0;
    const outgoing = (id: string, port?: string) => edges.filter(edge => edge.from === id && (port === undefined || edge.port === port));
    const choose = (value: unknown): boolean => {
      if (isRecord(value) && !Object.hasOwn(value, '$expr')) return evaluateFilter(value, context);
      const resolved = resolveVal(value, context);
      if (typeof resolved !== 'boolean') throw new Error('EXPECTED_BOOLEAN');
      return resolved;
    };
    const field = (value: unknown, item: unknown): unknown => typeof value === 'string' ? readDeepPath(item, value) : value === undefined ? item : resolveVal(value, context);
    const input = (value: unknown): unknown => typeof value === 'string' && /^(trigger|steps|vars|loop)(\.|$)/.test(value) ? readDeepPath(context, value) : resolveVal(value, context);
    const array = (value: unknown): unknown[] => { const resolved = input(value); return Array.isArray(resolved) ? resolved : []; };
    const assertSafeCanonicalKey = assertSafeCanonicalNumberTree;
    const key = (value: unknown): string => {
      const normalized = value === undefined ? null : value;
      assertSafeCanonicalKey(normalized);
      return canonicalizeJson(normalized);
    };
    const mapStrictCode = (raw: string): string => {
      switch (raw) {
        case 'MissingPath': return 'MISSING_PATH';
        case 'DuplicateKey': return 'DUPLICATE_KEY';
        case 'ItemLimitExceeded': return 'ITEM_LIMIT_EXCEEDED';
        case 'ByteLimitExceeded': return 'BYTE_LIMIT_EXCEEDED';
        case 'NotANumber':
        case 'NotAnArray':
        case 'NotAnObject':
        case 'InvalidTemplate':
        case 'NestingTooDeep':
        case 'NumericOverflow':
        case 'NonFiniteNumber':
        case 'InvalidConfig':
        case 'InvalidPath':
        case 'DepthLimitExceeded':
          return 'DATA_ERROR';
        default:
          return raw;
      }
    };
    const isNonRecoverable = (code: string): boolean =>
      code === 'RAW_SECRET_IN_RESPONSE' ||
      code === 'LEDGER_COMPLETION_UNCONFIRMED' ||
      code === 'GOVERNED_OUTCOME_UNKNOWN' ||
      code === 'GOVERNED_MUTATION_PARTIAL_FAILURE' ||
      code === 'CLI_COMPLETION_FAILED' ||
      code === 'SANDBOX_OUTPUT_SECRET_DETECTED' ||
      code === 'AGENT_SECRET_DETECTED' ||
      code === 'AGENT_SELF_APPROVAL_BLOCKED' ||
      code === 'CANCELLED' ||
      code === 'CONSENT_WITHDRAWN' ||
      code.startsWith('SIMULATION_STEP_OUTPUT_TOO_LARGE:') ||
      code.startsWith('SIMULATION_TOTAL_OUTPUT_TOO_LARGE:');
    const orderNodes = (entryId: string, localNodes: Map<string, Node>, localEdges: Edge[]): Node[] => {
      const incoming = new Map<string, number>();
      const successors = new Map<string, string[]>();
      for (const id of localNodes.keys()) incoming.set(id, 0);
      for (const edge of localEdges) {
        if (!localNodes.has(edge.to)) continue;
        if (edge.from === entryId) continue;
        if (!localNodes.has(edge.from)) continue;
        incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
        const list = successors.get(edge.from) ?? [];
        list.push(edge.to);
        successors.set(edge.from, list);
      }
      const ready = [...incoming.entries()]
        .filter(([, deg]) => deg === 0)
        .map(([id]) => id)
        .sort(compareStringsByScalar);
      const ordered: Node[] = [];
      while (ready.length > 0) {
        const id = ready.shift()!;
        const node = localNodes.get(id);
        if (node) ordered.push(node);
        for (const next of successors.get(id) ?? []) {
          const deg = (incoming.get(next) ?? 0) - 1;
          incoming.set(next, deg);
          if (deg === 0) {
            ready.push(next);
            ready.sort(compareStringsByScalar);
          }
        }
      }
      return ordered;
    };
    let currentStepStartedAt = Date.now();
    type StepTaintOverride =
      | { readonly kind: 'for_each'; readonly itemsSources: ReadonlySet<string>; readonly resultsSources: ReadonlySet<string> }
      | { readonly kind: 'merge'; readonly branchSources: ReadonlySet<string> };
    const setStep = (
      node: Node,
      trace: DryRunStepTrace,
      contextOutput: unknown = trace.output,
      taintOverride?: StepTaintOverride,
    ) => {
      steps.push(trace.durationMs === undefined ? { ...trace, durationMs: Math.max(0, Date.now() - currentStepStartedAt) } : trace);
      if (trace.executionKind === 'pinned') {
        syntheticDataSources.delete(node.id);
        syntheticResultsSources.delete(node.id);
      } else if (taintOverride?.kind === 'for_each') {
        if (taintOverride.itemsSources.size > 0) {
          syntheticDataSources.set(node.id, new Set([...taintOverride.itemsSources, ...taintOverride.resultsSources]));
          syntheticResultsSources.delete(node.id);
        } else if (taintOverride.resultsSources.size > 0) {
          syntheticDataSources.delete(node.id);
          syntheticResultsSources.set(node.id, new Set(taintOverride.resultsSources));
        } else {
          syntheticDataSources.delete(node.id);
          syntheticResultsSources.delete(node.id);
        }
      } else if (taintOverride?.kind === 'merge') {
        if (taintOverride.branchSources.size > 0) {
          syntheticDataSources.set(node.id, new Set(taintOverride.branchSources));
        } else {
          syntheticDataSources.delete(node.id);
        }
        syntheticResultsSources.delete(node.id);
      } else if (
        trace.executionKind === 'simulated' ||
        trace.executionKind === 'suppressed' ||
        trace.executionKind === 'skipped'
      ) {
        syntheticDataSources.set(node.id, new Set([node.id]));
        syntheticResultsSources.delete(node.id);
      } else if (trace.executionKind === 'executed') {
        if (node.type !== 'branch' && node.type !== 'switch') {
          const inputDeps = collectNodeInputSyntheticDeps(node);
          if (inputDeps.length > 0) {
            syntheticDataSources.set(node.id, new Set(inputDeps));
          } else {
            syntheticDataSources.delete(node.id);
          }
        } else {
          syntheticDataSources.delete(node.id);
        }
        syntheticResultsSources.delete(node.id);
      }
      if (trace.status === 'failed') {
        const code = trace.error ?? 'ERROR';
        (context.steps as RecordValue)[node.id] = strictKernelExpr
          ? { error: { code, message: code.replace(/_/g, ' ').toLowerCase() } }
          : { error: code };
      } else {
        (context.steps as RecordValue)[node.id] = { output: contextOutput };
      }
    };
    const findMergeForParallel = (
      ordered: Node[],
      localEdges: Edge[],
      node: Node,
    ): { mergeNode: Node; sortedBranchEntries: Array<[string, string[]]> } => {
      const routesErrors = isRecord(node.onError) && node.onError.strategy === 'route';
      const rawBranchEdges = localEdges.filter(e => e.from === node.id && !(routesErrors && e.port === 'error'));
      const hasExplicitBranches = Array.isArray(node.branches);
      const groupedBranches = new Map<string, string[]>();
      for (const edge of rawBranchEdges) {
        const branchName = edge.port === 'out' && !hasExplicitBranches ? edge.to : edge.port;
        const targets = groupedBranches.get(branchName) ?? [];
        if (!targets.includes(edge.to)) targets.push(edge.to);
        groupedBranches.set(branchName, targets);
      }
      if (groupedBranches.size < 2) throw new Error('INVALID_BRANCH');
      const sortedBranchEntries = [...groupedBranches.entries()].sort(([a], [b]) => compareStringsByScalar(a, b));
      const reachableFrom = new Map<string, Set<string>>();
      for (const id of new Set(rawBranchEdges.map(e => e.to))) {
        reachableFrom.set(id, new Set([id]));
      }
      const targetCount = reachableFrom.size;
      let mergeNode: Node | undefined;
      for (const candidate of ordered) {
        const sources = reachableFrom.get(candidate.id);
        if (!sources) continue;
        reachableFrom.delete(candidate.id);
        if (sources.size === targetCount && candidate.type === 'merge') {
          mergeNode = candidate;
          break;
        }
        for (const edge of localEdges) {
          if (edge.from !== candidate.id) continue;
          if (candidate.type === 'for_each' && (edge.port === 'item' || edge.port === 'body')) continue;
          const nextSources = reachableFrom.get(edge.to) ?? new Set<string>();
          for (const s of sources) nextSources.add(s);
          reachableFrom.set(edge.to, nextSources);
        }
      }
      if (!mergeNode) throw new Error('MISSING_MERGE');
      return { mergeNode, sortedBranchEntries };
    };
    const requireStrictArray = (value: unknown, errCode: string): unknown[] => {
      const resolved = strictKernelExpr ? resolveVal(value, context) : input(value);
      if (!Array.isArray(resolved)) {
        if (strictKernelExpr) throw new Error(errCode);
        return [];
      }
      if (strictKernelExpr && resolved.length > 10_000) {
        throw new Error(errCode === 'INVALID_FOREACH' ? 'INVALID_FOREACH' : 'ItemLimitExceeded');
      }
      return resolved;
    };
    const dataKeyEncoder = new TextEncoder();
    const assertValidDataKey = (k: string): void => {
      if (forbidden.has(k) || dataKeyEncoder.encode(k).byteLength > 1024) throw new Error('InvalidPath');
    };
    const assertValidDataKeys = (val: unknown, depth = 0): void => {
      if (depth > 64) throw new Error('DepthLimitExceeded');
      if (Array.isArray(val)) {
        for (const item of val) assertValidDataKeys(item, depth + 1);
      } else if (isRecord(val)) {
        for (const [k, v] of Object.entries(val)) {
          assertValidDataKey(k);
          assertValidDataKeys(v, depth + 1);
        }
      }
    };
    const validateSpecExprSyntax = (val: unknown, depth = 0): void => {
      if (depth > 64) throw new Error('DepthLimitExceeded');
      if (Array.isArray(val)) {
        for (const item of val) validateSpecExprSyntax(item, depth + 1);
      } else if (isRecord(val)) {
        if (Object.hasOwn(val, '$expr')) {
          if (Object.keys(val).length !== 1 || typeof val.$expr !== 'string') {
            throw new Error(strictKernelExpr ? 'INVALID_EXPRESSION' : 'InvalidTemplate');
          }
          if (strictKernelExpr) {
            try {
              parseKernelExpr(val.$expr);
            } catch {
              throw new Error('INVALID_EXPRESSION');
            }
          }
          return;
        }
        for (const child of Object.values(val)) validateSpecExprSyntax(child, depth + 1);
      }
    };
    const resolveTransformValue = (val: unknown, budget?: OutputByteBudget): unknown => {
      if (!strictKernelExpr) return resolveVal(val, context, budget);
      try {
        return resolveVal(val, context, budget);
      } catch (err) {
        if (err instanceof OutputBudgetExceededError) throw err;
        throw new Error('DATA_ERROR');
      }
    };
    const runTransformNode = (node: Node): unknown => {
      const isDefaultSpec =
        (node.pick === undefined || node.pick === null) &&
        (node.omit === undefined || (Array.isArray(node.omit) && node.omit.length === 0)) &&
        (node.merge === undefined || (Array.isArray(node.merge) && node.merge.length === 0)) &&
        (node.fields === undefined || (isRecord(node.fields) && Object.keys(node.fields).length === 0)) &&
        (node.rename === undefined || (isRecord(node.rename) && Object.keys(node.rename).length === 0));
      const inputBudget = isDefaultSpec ? createStepBudget(node.id) : createIntermediateBudget(node.id);
      const rawInput =
        node.output !== undefined
          ? resolveVal(node.output, context, inputBudget)
          : node.input !== undefined
            ? resolveVal(node.input, context, inputBudget)
            : strictKernelExpr
              ? {}
              : resolveVal(node.mapping ?? node.template ?? {}, context, inputBudget);
      if (node.pick !== undefined && node.pick !== null && (!Array.isArray(node.pick) || node.pick.some(k => typeof k !== 'string'))) {
        throw new Error('InvalidConfig');
      }
      if (node.omit !== undefined && (!Array.isArray(node.omit) || node.omit.some(k => typeof k !== 'string'))) {
        throw new Error('InvalidConfig');
      }
      if (node.merge !== undefined && !Array.isArray(node.merge)) {
        throw new Error('InvalidConfig');
      }
      if (node.fields !== undefined && !isRecord(node.fields)) {
        throw new Error('InvalidConfig');
      }
      if (node.rename !== undefined && (!isRecord(node.rename) || Object.values(node.rename).some(v => typeof v !== 'string'))) {
        throw new Error('InvalidConfig');
      }
      if (node.merge !== undefined) validateSpecExprSyntax(node.merge, 0);
      if (node.fields !== undefined) validateSpecExprSyntax(node.fields, 0);
      if (isDefaultSpec) {
        return rawInput;
      }
      if (!isRecord(rawInput)) throw new Error('NotAnObject');
      assertValidDataKeys(rawInput, 0);
      const out: RecordValue = Object.create(null) as RecordValue;
      const workingBudget = createIntermediateBudget(node.id);
      const omitSet = new Set<string>();
      if (node.omit !== undefined) {
        for (const k of node.omit as string[]) {
          assertValidDataKey(k);
          omitSet.add(k);
        }
      }
      if (node.pick !== undefined && node.pick !== null) {
        for (const k of node.pick as string[]) {
          assertValidDataKey(k);
          if (!omitSet.has(k) && Object.hasOwn(rawInput, k)) out[k] = rawInput[k];
        }
      } else {
        for (const [k, v] of Object.entries(rawInput)) {
          assertValidDataKey(k);
          if (!omitSet.has(k)) out[k] = v;
        }
      }
      if (node.merge !== undefined) {
        for (const source of node.merge as unknown[]) {
          const resolvedSource = resolveTransformValue(source, workingBudget);
          if (!isRecord(resolvedSource)) throw new Error('NotAnObject');
          assertValidDataKeys(resolvedSource, 0);
          for (const [k, v] of Object.entries(resolvedSource)) {
            assertValidDataKey(k);
            out[k] = v;
          }
        }
      }
      if (node.fields !== undefined) {
        for (const [k, v] of Object.entries(node.fields as RecordValue)) {
          assertValidDataKey(k);
          const resolvedField = resolveTransformValue(v, workingBudget);
          assertValidDataKeys(resolvedField, 1);
          out[k] = resolvedField;
        }
      }
      if (node.rename !== undefined) {
        const moved: RecordValue = Object.create(null) as RecordValue;
        for (const [fromKey, toKey] of Object.entries(node.rename as Record<string, string>)) {
          assertValidDataKey(fromKey);
          assertValidDataKey(toKey);
          if (Object.hasOwn(out, fromKey)) {
            const val = out[fromKey];
            delete out[fromKey];
            if (Object.hasOwn(moved, toKey)) throw new Error('DuplicateKey');
            moved[toKey] = val;
          }
        }
        for (const [k, v] of Object.entries(moved)) {
          if (Object.hasOwn(out, k)) throw new Error('DuplicateKey');
          out[k] = v;
        }
      }
      const plain: RecordValue = {};
      for (const [k, v] of Object.entries(out)) {
        Object.defineProperty(plain, k, { value: v, enumerable: true, writable: true, configurable: true });
      }
      checkOutputBudget(node.id, plain, false);
      if (strictKernelExpr) {
        assertSafeCanonicalNumberTree(plain);
        canonicalizeJson(plain);
      }
      return plain;
    };
    const isReadOnlyHttpSpec = (node: Node): boolean => {
      if (node.type !== 'http_request') return false;
      const method = typeof node.method === 'string' ? node.method.toUpperCase() : 'GET';
      return method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
    };
    const isBlobPutSpec = (node: Node): boolean => node.type === 'file_transform' && node.operation === 'blob_put';
    const needsIdempotencyKeySpec = (node: Node): boolean => {
      if (node.sideEffects === 'non_idempotent') return true;
      if (node.type === 'agent_loop' && node.mutationPolicy === 'warrant_required') return true;
      if (node.type === 'cli' || isBlobPutSpec(node)) return true;
      if (node.type === 'http_request' && !isReadOnlyHttpSpec(node)) {
        const method = typeof node.method === 'string' ? node.method.toUpperCase() : '';
        return !(node.sideEffects === 'idempotent' && (method === 'PUT' || method === 'DELETE'));
      }
      return false;
    };
    const followsApprovedNode = (targetId: string, localNodes: Map<string, Node>, localEdges: Edge[]): boolean => {
      const stepsMap = context.steps as RecordValue;
      const approvedReachable = new Set<string>();
      const queue: string[] = [];
      for (const candidate of localNodes.values()) {
        if (candidate.type !== 'approval') continue;
        const stepRec = stepsMap[candidate.id];
        if (!isRecord(stepRec) || !isRecord(stepRec.output) || stepRec.output.decision !== 'approved') continue;
        for (const edge of localEdges) {
          if (edge.from === candidate.id && edge.port === 'approved' && !approvedReachable.has(edge.to)) {
            approvedReachable.add(edge.to);
            queue.push(edge.to);
          }
        }
      }
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (current === targetId) return true;
        if (!Object.hasOwn(stepsMap, current)) continue;
        for (const edge of localEdges) {
          if (edge.from === current && !approvedReachable.has(edge.to)) {
            approvedReachable.add(edge.to);
            queue.push(edge.to);
          }
        }
      }
      return approvedReachable.has(targetId);
    };
    const followsSpecificApprovedNode = (
      approvalId: string,
      targetId: string,
      localEdges: Edge[],
    ): boolean => {
      const stepsMap = context.steps as RecordValue;
      const stepRec = stepsMap[approvalId];
      if (!isRecord(stepRec) || !isRecord(stepRec.output) || stepRec.output.decision !== 'approved') {
        return false;
      }
      const approvedReachable = new Set<string>();
      const queue: string[] = [];
      for (const edge of localEdges) {
        if (edge.from === approvalId && edge.port === 'approved' && !approvedReachable.has(edge.to)) {
          approvedReachable.add(edge.to);
          queue.push(edge.to);
        }
      }
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (current === targetId) return true;
        if (!Object.hasOwn(stepsMap, current)) continue;
        for (const edge of localEdges) {
          if (edge.from === current && !approvedReachable.has(edge.to)) {
            approvedReachable.add(edge.to);
            queue.push(edge.to);
          }
        }
      }
      return approvedReachable.has(targetId);
    };
    const resolveApprovalBinding = (node: Node, resolvedInput: unknown): { tool: string | null; schemaHash: string | null; governedArgsCanonical: string | null } => {
      if (!isRecord(resolvedInput)) {
        throw new Error('INVALID_APPROVAL');
      }
      const inputObj = resolvedInput;
      const resolveBoundField = (
        name: string,
        aliases: readonly string[],
        kind: 'string' | 'schema_hash' | 'object',
      ): string | null => {
        const values: unknown[] = [];
        for (const alias of aliases) {
          if (Object.hasOwn(inputObj, alias) && inputObj[alias] !== undefined) values.push(inputObj[alias]);
        }
        if (Object.hasOwn(inputObj, name) && inputObj[name] !== undefined) values.push(inputObj[name]);
        if (Object.hasOwn(node, name) && node[name] !== undefined) {
          try {
            values.push(resolveVal(node[name], context));
          } catch {
            throw new Error('WARRANT_BINDING_MISMATCH');
          }
        }
        let expected: string | null = null;
        for (const val of values) {
          if (val === null) throw new Error('WARRANT_BINDING_MISMATCH');
          let actual: string;
          if (kind === 'object') {
            if (!isRecord(val)) throw new Error('WARRANT_BINDING_MISMATCH');
            try {
              actual = canonicalizeJson(val);
            } catch {
              throw new Error('WARRANT_BINDING_MISMATCH');
            }
          } else if (kind === 'schema_hash') {
            if (typeof val !== 'string' || !SIM_SCHEMA_HASH_RE.test(val)) {
              throw new Error('WARRANT_BINDING_MISMATCH');
            }
            actual = val;
          } else {
            if (typeof val !== 'string' || val.trim().length === 0) {
              throw new Error('WARRANT_BINDING_MISMATCH');
            }
            actual = val;
          }
          if (expected !== null && expected !== actual) throw new Error('WARRANT_BINDING_MISMATCH');
          expected = actual;
        }
        return expected;
      };
      return {
        tool: resolveBoundField('governedTool', ['tool', '_governed_tool'], 'string'),
        schemaHash: resolveBoundField('governedSchemaHash', ['schemaHash', '_governed_schema_hash'], 'schema_hash'),
        governedArgsCanonical: resolveBoundField('governedArgs', ['_governed_args'], 'object'),
      };
    };
    const consumeSimulatedWarrant = (
      reference: unknown,
      checkBinding: (approved: SimulatedApprovalBinding) => void,
      markInconclusive?: (deps: readonly string[]) => void,
    ): void => {
      if (!isRecord(reference) || !Object.hasOwn(reference, '$expr') || typeof reference.$expr !== 'string') {
        throw new Error('WARRANT_INVALID');
      }
      let parsed: ReturnType<typeof parseKernelExpr>;
      try {
        parsed = parseKernelExpr(reference.$expr);
      } catch {
        throw new Error('INVALID_EXPRESSION');
      }
      const evaluated = resolveVal(reference, context);
      let evaluatedCanonical: string;
      try {
        evaluatedCanonical = canonicalizeJson(evaluated);
      } catch {
        throw new Error('WARRANT_INVALID');
      }
      let matched: SimulatedApprovalBinding | undefined;
      for (const ref of parsed.stepRefs) {
        const approved = issuedApprovals.get(ref.stepId);
        if (!approved || approved.warrant === undefined) continue;
        try {
          if (canonicalizeJson(approved.warrant) === evaluatedCanonical) {
            matched = approved;
            break;
          }
        } catch {
          continue;
        }
      }
      if (!matched) throw new Error('WARRANT_INVALID');
      if (consumedApprovals.has(matched.nodeId)) throw new Error('WARRANT_ALREADY_CONSUMED');
      checkBinding(matched);
      consumedApprovals.add(matched.nodeId);
      const approvedIds = new Set(issuedApprovals.keys());
      const refDeps = collectSyntheticDeps(reference, { allowApprovedStepIds: approvedIds });
      const approvalDeps = approvalSyntheticSources.get(matched.nodeId);
      const combined = new Set<string>(refDeps);
      if (approvalDeps) {
        for (const dep of approvalDeps) combined.add(dep);
      }
      if (combined.size > 0 && markInconclusive) {
        markInconclusive([...combined].sort(compareStringsByScalar));
      }
    };
    const validateExternalIdempotency = (
      node: Node,
      markInconclusive?: (deps: readonly string[]) => void,
    ): void => {
      if (!strictKernelExpr) return;
      if (
        node.type === 'connect_tool' ||
        node.type === 'query' ||
        node.type === 'refresh_entity' ||
        node.type === 'http_request' ||
        node.type === 'cli' ||
        node.type === 'agent' ||
        node.type === 'agent_loop' ||
        isBlobPutSpec(node)
      ) {
        let resolvedKey: string | null = null;
        const exprKey =
          isRecord(node.idempotencyKey) &&
          Object.hasOwn(node.idempotencyKey, '$expr') &&
          typeof node.idempotencyKey.$expr === 'string'
            ? node.idempotencyKey.$expr
            : null;
        const keySyntheticDeps =
          node.idempotencyKey !== undefined
            ? collectSyntheticDeps(node.idempotencyKey, { allowApprovedStepIds: new Set(issuedApprovals.keys()) })
            : [];
        if (node.idempotencyKey !== undefined) {
          if (typeof node.idempotencyKey === 'string') {
            if (node.idempotencyKey.trim().length > 0) resolvedKey = node.idempotencyKey;
          } else if (exprKey !== null) {
            const evaluated = resolveVal(node.idempotencyKey, context);
            if (typeof evaluated === 'string' && evaluated.trim().length > 0) resolvedKey = evaluated;
          }
        }
        const inLocalLoop = isRecord(context.loop) && Object.keys(context.loop).length > 0;
        const syntheticStepIds = getSyntheticIdentityStepIds();
        if (resolvedKey === null) {
          if (
            exprKey !== null &&
            keySyntheticDeps.length > 0 &&
            syntheticStepIds.size > 0 &&
            hasResolvedDynamicIdentity(exprKey, context, inLocalLoop, syntheticStepIds, true)
          ) {
            markInconclusive?.(keySyntheticDeps);
            return;
          }
          if (needsIdempotencyKeySpec(node)) throw new Error('MISSING_IDEMPOTENCY_KEY');
          if (node.idempotencyKey !== undefined) throw new Error('INVALID_ARGS');
        } else {
          if ((node.type === 'http_request' || isBlobPutSpec(node)) && needsIdempotencyKeySpec(node) && exprKey !== null) {
            if (!hasResolvedDynamicIdentity(exprKey, context, inLocalLoop, syntheticStepIds)) {
              throw new Error('MISSING_IDEMPOTENCY_KEY');
            }
          }
          if (keySyntheticDeps.length > 0) {
            markInconclusive?.(keySyntheticDeps);
          }
        }
      }
    };
    const validateExternalWarrant = (
      node: Node,
      resolvedArgs: unknown,
      localNodes: Map<string, Node>,
      localEdges: Edge[],
      markInconclusive?: (deps: readonly string[]) => void,
    ): void => {
      if (!strictKernelExpr) return;
      if (node.type === 'connect_tool') {
        const isWrite = node.sideEffects === 'non_idempotent';
        if (node.warrantRef === undefined) {
          if (
            node.governance !== undefined ||
            node.requireApproval === true ||
            (isWrite && followsApprovedNode(node.id, localNodes, localEdges))
          ) {
            throw new Error('WARRANT_INVALID');
          }
          return;
        }
        consumeSimulatedWarrant(node.warrantRef, approved => {
          let callArgsCanonical: string;
          try {
            callArgsCanonical = canonicalizeJson(resolvedArgs);
          } catch {
            throw new Error('WARRANT_BINDING_MISMATCH');
          }
          if (
            approved.tool !== node.tool ||
            approved.schemaHash !== node.schemaHash ||
            approved.governedArgsCanonical !== callArgsCanonical
          ) {
            throw new Error('WARRANT_BINDING_MISMATCH');
          }
        }, markInconclusive);
      } else if (node.type === 'agent') {
        if (node.warrant !== undefined) throw new Error('WARRANT_INVALID');
        if (node.allowGovernedWrites === true) {
          if (node.warrantRef === undefined) throw new Error('WARRANT_INVALID');
          const allowedTools = Array.isArray(node.allowedTools)
            ? node.allowedTools.filter((item): item is string => typeof item === 'string')
            : [];
          consumeSimulatedWarrant(node.warrantRef, approved => {
            if (!followsSpecificApprovedNode(approved.nodeId, node.id, localEdges)) {
              throw new Error('WARRANT_INVALID');
            }
            if (approved.tool === null || !allowedTools.includes(approved.tool)) {
              throw new Error('WARRANT_BINDING_MISMATCH');
            }
            const schemaHashes = isRecord(node.schemaHashes) ? node.schemaHashes : null;
            const agentHash = schemaHashes ? schemaHashes[approved.tool] : undefined;
            if (typeof agentHash !== 'string' || !SIM_SCHEMA_HASH_RE.test(agentHash)) {
              throw new Error('AGENT_TOOL_NOT_READ_ONLY');
            }
            if (approved.schemaHash !== null && agentHash !== approved.schemaHash) {
              throw new Error('WARRANT_BINDING_MISMATCH');
            }
          }, markInconclusive);
        }
      } else if (node.type === 'agent_loop') {
        if (node.mutationPolicy === 'warrant_required') {
          if (!isRecord(node.warrants) || Object.keys(node.warrants).length === 0) {
            throw new Error('WARRANT_INVALID');
          }
          const allowedTools = Array.isArray(node.allowedTools)
            ? node.allowedTools.filter((item): item is string => typeof item === 'string')
            : [];
          for (const [tool, warrantEntry] of Object.entries(node.warrants)) {
            if (!allowedTools.includes(tool) || !isRecord(warrantEntry)) {
              throw new Error('WARRANT_INVALID');
            }
            const expectedHash = typeof warrantEntry.schemaHash === 'string' ? warrantEntry.schemaHash : null;
            consumeSimulatedWarrant(warrantEntry.warrantRef, approved => {
              if (!followsSpecificApprovedNode(approved.nodeId, node.id, localEdges)) {
                throw new Error('WARRANT_INVALID');
              }
              if (
                approved.tool !== tool ||
                approved.governedArgsCanonical === null ||
                (expectedHash !== null && approved.schemaHash !== expectedHash)
              ) {
                throw new Error('WARRANT_BINDING_MISMATCH');
              }
            }, markInconclusive);
          }
        }
      } else if (node.type === 'cli' && node.warrantRef !== undefined) {
        consumeSimulatedWarrant(node.warrantRef, () => {}, markInconclusive);
      }
    };
    const validateAgentInstructions = (
      node: Node,
      budget?: OutputByteBudget,
      markInconclusive?: (deps: readonly string[]) => void,
    ): void => {
      if (node.type !== 'agent' && node.type !== 'agent_loop') return;
      if (
        strictKernelExpr &&
        Object.hasOwn(node, 'llm') &&
        node.llm !== undefined &&
        isNativeLlmBlockedByGovernance(node)
      ) {
        throw new Error('LLM_NATIVE_TOOLS_UNSUPPORTED');
      }
      const errorCode = node.type === 'agent_loop' ? 'INVALID_AGENT_LOOP' : 'AGENT_MODEL_ERROR';
      const hasInstructions = Object.hasOwn(node, 'instructions') && node.instructions !== undefined;
      if (!hasInstructions) {
        if (strictKernelExpr) throw new Error(errorCode);
        return;
      }
      const instrSyntheticDeps = collectSyntheticDeps(node.instructions, {
        allowApprovedStepIds: new Set(issuedApprovals.keys()),
      });
      const resolvedInstructions = resolveVal(node.instructions, context, budget);
      if (instrSyntheticDeps.length > 0 && (resolvedInstructions === undefined || resolvedInstructions === null)) {
        markInconclusive?.(instrSyntheticDeps);
        return;
      }
      if (typeof resolvedInstructions !== 'string' || resolvedInstructions.trim().length === 0) {
        throw new Error(errorCode);
      }
      if (
        node.type === 'agent_loop' &&
        Array.from(resolvedInstructions).length > AGENT_LOOP_EXECUTION_LIMITS.maxInstructionCodePoints
      ) {
        throw new Error(errorCode);
      }
      if (instrSyntheticDeps.length > 0) {
        markInconclusive?.(instrSyntheticDeps);
      }
    };
    const simulateFileTransformInputs = (node: Node, operation: FileTransformOperation): void => {
      const accepts = (value: unknown, valid: (resolved: unknown) => boolean): boolean =>
        value === null || value === undefined ? !strictKernelExpr : valid(value);
      if (operation !== 'blob_fetch' && !accepts(resolveVal(node.source, context), isFileTransformSource)) throw new Error('INVALID_ARGS');
      if (node.url !== undefined && !accepts(resolveVal(node.url, context), isPublicHttpsUrl)) throw new Error('INVALID_ARGS');
      if (isRecord(node.options)) {
        for (const [key, value] of Object.entries(node.options)) {
          if (!accepts(resolveVal(value, context), resolved => isFileTransformOption(key, resolved))) throw new Error('INVALID_ARGS');
        }
      }
    };
    const syntheticBlobRef = (node: Node): { $blob: Record<string, unknown> } => {
      const options = isRecord(node.options) ? node.options : {};
      const contentType = resolveVal(options.contentType, context);
      const filename = resolveVal(options.filename, context);
      return {
        $blob: {
          sha256: '0'.repeat(64),
          contentType: typeof contentType === 'string' ? contentType : 'application/octet-stream',
          bytes: 0,
          ...(typeof filename === 'string' ? { filename } : {}),
        },
      };
    };
    const synthesizeSchemaPreview = (schema: unknown, depth = 0): unknown => {
      if (depth > 8 || !isRecord(schema)) return '[dry-run]';
      if (Object.hasOwn(schema, 'const')) return schema.const;
      if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
      const rawType = Array.isArray(schema.type) ? schema.type[0] : schema.type;
      switch (rawType) {
        case 'object': {
          const out: RecordValue = {};
          const props = isRecord(schema.properties) ? schema.properties : {};
          for (const [propKey, propSchema] of Object.entries(props)) {
            if (forbidden.has(propKey)) continue;
            out[propKey] = synthesizeSchemaPreview(propSchema, depth + 1);
          }
          return out;
        }
        case 'array':
          return [];
        case 'string':
          return '[dry-run]';
        case 'integer':
        case 'number':
          return typeof schema.minimum === 'number' && Number.isFinite(schema.minimum) ? schema.minimum : 0;
        case 'boolean':
          return false;
        case 'null':
          return null;
        default:
          return '[dry-run]';
      }
    };
    const classifyExecutionKind = (
      node: Node,
      opts: { readonly usedPin: boolean; readonly runMode: NodeRunMode; readonly usedHook?: boolean },
    ): DryRunStepExecutionKind => classifyDryRunStepExecutionKind(node, opts);
    const codeExecutionDisabled = options.allowCodeExecution === false;
    const codeHook = codeExecutionDisabled ? undefined : (options.codeEvaluator ?? options.evaluateCode);
    const allowDefaultCodeEvaluator =
      !codeExecutionDisabled && !codeHook && options.disableDefaultCodeEvaluator !== true;
    const isJsCodeNodeSpec = (node: Node): boolean =>
      node.type === 'code' &&
      typeof node.code === 'string' &&
      (node.language === undefined ||
        node.language === 'javascript' ||
        node.language === 'js' ||
        node.language === 'typescript' ||
        node.language === 'ts');
    const isDefaultJsCodeNodeSpec = (node: Node): boolean =>
      node.type === 'code' &&
      typeof node.code === 'string' &&
      (node.language === undefined ||
        node.language === 'javascript' ||
        node.language === 'js');
    interface ExecMeta {
      attemptedCodeEval: boolean;
      inconclusive: boolean;
      syntheticDeps: Set<string>;
      defaultCodeArgs?: unknown;
      taintOverride?: StepTaintOverride;
    }
    const executeSingleNode = async (
      node: Node,
      localNodes: Map<string, Node>,
      localEdges: Edge[],
      execMeta: ExecMeta,
    ): Promise<{ port: string; output: unknown; usedPin: boolean; skippedWrite: boolean; paused?: boolean; inconclusive?: boolean; executionKind: DryRunStepExecutionKind }> => {
      const hasPin = Object.hasOwn(pins, node.id); let usedPin = hasPin; let output: unknown = hasPin ? pins[node.id] : undefined;
      let skippedWrite = false; let port = 'out'; let usedHook = false; let inconclusive = false;
      const markInconclusive = (deps: readonly string[] = []): void => {
        inconclusive = true;
        execMeta.inconclusive = true;
        for (const dep of deps) execMeta.syntheticDeps.add(dep);
      };
      const args = (budget?: OutputByteBudget) => {
        if (
          node.type === 'http_request' &&
          node.args === undefined &&
          node.params === undefined &&
          node.query === undefined &&
          node.input === undefined
        ) {
          const preview: RecordValue = {};
          if (node.method !== undefined) preview.method = node.method;
          if (node.url !== undefined) preview.url = node.url;
          if (node.headers !== undefined) preview.headers = node.headers;
          if (node.body !== undefined) preview.body = node.body;
          return resolveVal(preview, context, budget);
        }
        return resolveVal(node.args ?? node.params ?? node.query ?? node.input ?? {}, context, budget);
      };
      const readOnly = node.type === 'query' || node.type === 'refresh_entity';
      const external = ['connect_tool', 'query', 'refresh_entity', 'http_request', 'subflow', 'code', 'agent', 'agent_loop', 'cli'].includes(node.type);
      const fileTransform = node.type === 'file_transform';
      const llmNode = node.type === 'llm';
      const declaredRunMode = resolveRunMode(node as { runMode?: NodeRunMode });
      const runMode: NodeRunMode = declaredRunMode === 'draft' && (node.type === 'branch' || node.type === 'switch') ? 'live' : declaredRunMode;
      if (runMode !== 'live') {
        skippedWrite = fileTransform ? isBlobPutSpec(node) : external && !readOnly;
        if (external || isBlobPutSpec(node)) validateExternalIdempotency(node, markInconclusive);
        if (external && (node.type === 'agent' || node.type === 'agent_loop' || !hasPin)) {
          const modeBudget = createStepBudget(node.id);
          validateAgentInstructions(node, modeBudget, markInconclusive);
          validateExternalWarrant(
            node,
            node.type === 'agent' || node.type === 'agent_loop' ? undefined : args(modeBudget),
            localNodes,
            localEdges,
            markInconclusive,
          );
        }
        if (!hasPin) {
          syntheticDryRunStepIds.add(node.id);
          output = runMode === 'draft'
            ? { dryRun: true, runMode, skipped: true, nodeId: node.id }
            : { dryRun: true, runMode, paused: true, pendingApproval: true, nodeId: node.id };
        } else {
          syntheticDryRunStepIds.delete(node.id);
        }
        return {
          port: 'out',
          output,
          usedPin: hasPin,
          skippedWrite,
          paused: runMode === 'manual',
          ...(inconclusive ? { inconclusive: true } : {}),
          executionKind: classifyExecutionKind(node, { usedPin: hasPin, runMode }),
        };
      }
      if (llmNode) {
        skippedWrite = false;
        if (!hasPin) {
          const llmBudget = createStepBudget(node.id);
          const llmObj = isRecord(node.llm) ? node.llm : null;
          const provider = typeof (llmObj?.provider ?? node.provider) === 'string'
            ? String(llmObj?.provider ?? node.provider)
            : 'openai';
          const model = typeof (llmObj?.model ?? node.model) === 'string'
            ? String(llmObj?.model ?? node.model)
            : 'unknown';
          const resolvedInstructions = resolveVal(node.instructions, context, llmBudget);
          if (strictKernelExpr && (typeof resolvedInstructions !== 'string' || !resolvedInstructions.trim())) {
            throw new Error('INVALID_ARGS');
          }
          const instructionsText = typeof resolvedInstructions === 'string'
            ? resolvedInstructions
            : canonicalizeJson(resolvedInstructions ?? '');
          const rawSystem = llmObj?.systemPrompt ?? llmObj?.system ?? node.systemPrompt ?? node.system;
          const resolvedSystem = rawSystem !== undefined ? resolveVal(rawSystem, context, llmBudget) : undefined;
          if (strictKernelExpr && resolvedSystem !== undefined && typeof resolvedSystem !== 'string') {
            throw new Error('INVALID_ARGS');
          }
          const resolvedInput = node.input !== undefined ? resolveVal(node.input, context, llmBudget) : undefined;
          const schema = node.outputSchema ?? llmObj?.responseSchema;
          const snippet = instructionsText.replace(/\s+/g, ' ').trim().slice(0, 120);
          const previewText = `[dry-run llm preview] ${provider}/${model}: ${snippet}`;
          const previewOutput = schema !== undefined ? synthesizeSchemaPreview(schema) : previewText;
          syntheticDryRunStepIds.add(node.id);
          output = {
            dryRun: true,
            simulated: true,
            nodeId: node.id,
            provider,
            model,
            instructions: instructionsText,
            ...(resolvedSystem !== undefined ? { system: resolvedSystem } : {}),
            ...(node.input !== undefined ? { input: resolvedInput } : {}),
            text: previewText,
            output: previewOutput,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          };
        } else {
          syntheticDryRunStepIds.delete(node.id);
        }
      } else if (fileTransform) {
        const operation = node.operation as FileTransformOperation;
        skippedWrite = isBlobPutSpec(node);
        if (skippedWrite) validateExternalIdempotency(node, markInconclusive);
        if (!hasPin) {
          simulateFileTransformInputs(node, operation);
          syntheticDryRunStepIds.add(node.id);
          const outputMode = node.outputMode ?? defaultFileTransformOutputMode(operation);
          output = outputMode === 'blob'
            ? syntheticBlobRef(node)
            : { dryRun: true, simulated: true, nodeId: node.id, operation, outputMode };
        } else {
          syntheticDryRunStepIds.delete(node.id);
        }
      } else if (external) {
        const isJsCodeNode = isJsCodeNodeSpec(node);
        const isDefaultJsCodeNode = isDefaultJsCodeNodeSpec(node);
        skippedWrite = !readOnly;
        validateExternalIdempotency(node, markInconclusive);
        if (node.type === 'agent' || node.type === 'agent_loop') {
          const agentPreflightBudget = createStepBudget(node.id);
          validateAgentInstructions(node, agentPreflightBudget, markInconclusive);
          validateExternalWarrant(node, undefined, localNodes, localEdges, markInconclusive);
        }
        if (!hasPin) {
          const defaultVmMod =
            !codeHook && allowDefaultCodeEvaluator && isDefaultJsCodeNode
              ? await loadNodeVmModule()
              : null;
          const willRunDefaultCode = defaultVmMod !== null;
          const willRunCode = (isJsCodeNode && Boolean(codeHook)) || willRunDefaultCode;
          const externalBudget =
            (readOnly && options.onReadOnlyTool) || willRunCode
              ? undefined
              : createStepBudget(node.id);
          const resolvedArgs = args(externalBudget);
          if (node.type !== 'agent' && node.type !== 'agent_loop') {
            validateExternalWarrant(node, resolvedArgs, localNodes, localEdges, markInconclusive);
          }
          if (readOnly && options.onReadOnlyTool) {
            syntheticDryRunStepIds.delete(node.id);
            executedReadOnlyHooks++;
            usedHook = true;
            output = await options.onReadOnlyTool(node, resolvedArgs);
          } else if (isJsCodeNode && codeHook) {
            syntheticDryRunStepIds.delete(node.id);
            skippedWrite = false;
            usedHook = true;
            execMeta.attemptedCodeEval = true;
            const evaluated = await codeHook(node, resolvedArgs);
            if (scanRawSecrets(evaluated).length > 0) {
              throw new UnsafeSimulationData('Raw secrets forbidden in code output');
            }
            if (strictKernelExpr) {
              assertSafeCanonicalNumberTree(evaluated);
              canonicalizeJson(evaluated);
            }
            output = evaluated;
          } else if (willRunDefaultCode && defaultVmMod) {
            syntheticDryRunStepIds.delete(node.id);
            skippedWrite = false;
            usedHook = true;
            execMeta.attemptedCodeEval = true;
            execMeta.defaultCodeArgs = resolvedArgs;
            const evaluated = evaluateJsInBoundedVm(defaultVmMod, node.code as string, resolvedArgs, {
              timeoutMs: DEFAULT_CODE_TIMEOUT_MS,
              maxOutputBytes: DEFAULT_CODE_MAX_OUTPUT_BYTES,
            });
            if (scanRawSecrets(evaluated).length > 0) {
              throw new UnsafeSimulationData('Raw secrets forbidden in code output');
            }
            if (strictKernelExpr) {
              assertSafeCanonicalNumberTree(evaluated);
              canonicalizeJson(evaluated);
            }
            output = evaluated;
          } else if (codeExecutionDisabled && node.type === 'code') {
            syntheticDryRunStepIds.add(node.id);
            skippedWrite = false;
            inconclusive = true;
            execMeta.inconclusive = true;
            output = {
              dryRun: true,
              codeExecutionDisabled: true,
              reason: 'code_execution_disabled_in_public_playground',
              message:
                'Custom JavaScript `code` nodes are disabled in the public playground; run `archway-flows test <file> --dry-run --strict` locally or in the QuickJS worker sandbox to execute code nodes.',
              nodeId: node.id,
            };
          } else {
            syntheticDryRunStepIds.add(node.id);
            output = readOnly
              ? { dryRun: true, simulated: true, nodeId: node.id, tool: node.tool ?? node.type, args: resolvedArgs }
              : node.type === 'agent_loop'
                ? { dryRun: true, skippedWrite: true, nodeId: node.id, status: 'completed', output: null, turnsUsed: 0, totalTokens: 0, toolCalls: [], transcriptSha256: null, args: resolvedArgs }
                : { dryRun: true, skippedWrite: true, nodeId: node.id, args: resolvedArgs };
          }
        } else {
          syntheticDryRunStepIds.delete(node.id);
        }
      } else if (node.type === 'approval') {
        if (Object.hasOwn(node, 'expiresInSec') && node.expiresInSec !== undefined) {
          if (
            typeof node.expiresInSec !== 'number' ||
            !Number.isSafeInteger(node.expiresInSec) ||
            Object.is(node.expiresInSec, -0) ||
            node.expiresInSec < 1 ||
            node.expiresInSec > 604_800
          ) {
            throw new Error('INVALID_EXPIRY');
          }
        }
        const hasLedgerAction = Object.hasOwn(node, 'ledgerAction') && node.ledgerAction !== undefined;
        if (hasLedgerAction) {
          if (typeof node.ledgerAction !== 'string' || node.ledgerAction.trim().length === 0) {
            throw new Error('INVALID_APPROVAL');
          }
        } else if (strictKernelExpr) {
          throw new Error('INVALID_APPROVAL');
        }
        const hasTarget = Object.hasOwn(node, 'target') && node.target !== undefined;
        let resolvedTarget: string | undefined;
        if (hasTarget) {
          const targetVal = resolveVal(node.target, context);
          if (typeof targetVal !== 'string' || targetVal.trim().length === 0) {
            throw new Error('INVALID_APPROVAL');
          }
          resolvedTarget = targetVal;
        } else if (strictKernelExpr) {
          throw new Error('INVALID_APPROVAL');
        }
        const rawApprovalInput = Object.hasOwn(node, 'input') && node.input !== undefined
          ? node.input
          : Object.hasOwn(node, 'args') && node.args !== undefined
            ? node.args
            : {};
        const resolvedApprovalInput = resolveVal(rawApprovalInput, context);
        if (!isRecord(resolvedApprovalInput)) {
          throw new Error('INVALID_APPROVAL');
        }
        if (Object.hasOwn(resolvedApprovalInput, 'ledgerAction') && resolvedApprovalInput.ledgerAction !== undefined) {
          if (
            typeof resolvedApprovalInput.ledgerAction !== 'string' ||
            resolvedApprovalInput.ledgerAction.trim().length === 0 ||
            (typeof node.ledgerAction === 'string' && resolvedApprovalInput.ledgerAction !== node.ledgerAction)
          ) {
            throw new Error('INVALID_APPROVAL');
          }
        }
        if (Object.hasOwn(resolvedApprovalInput, 'target') && resolvedApprovalInput.target !== undefined) {
          if (
            typeof resolvedApprovalInput.target !== 'string' ||
            resolvedApprovalInput.target.trim().length === 0 ||
            (resolvedTarget !== undefined && resolvedApprovalInput.target !== resolvedTarget)
          ) {
            throw new Error('INVALID_APPROVAL');
          }
        }
        const approvalInputDeps = collectSyntheticDeps(
          [
            node.target,
            node.governedTool,
            node.tool,
            node._governed_tool,
            node.governedSchemaHash,
            node.schemaHash,
            node._governed_schema_hash,
            node.governedArgs,
            node._governed_args,
            node.input,
            node.args,
          ],
          { allowApprovedStepIds: new Set(issuedApprovals.keys()) },
        );
        if (approvalInputDeps.length > 0) {
          approvalSyntheticSources.set(node.id, new Set(approvalInputDeps));
        } else {
          approvalSyntheticSources.delete(node.id);
        }
        const binding = resolveApprovalBinding(node, resolvedApprovalInput);
        if (!hasPin) output = options.onApprovalDryRun ? await options.onApprovalDryRun(node, resolvedApprovalInput) : { decision: 'approved', warrant: { actionId: `dry_run_action_${node.id}`, warrantId: `dry_run_warrant_${node.id}` }, dryRun: true };
        const decision = isRecord(output) ? output.decision : undefined;
        port = decision === 'rejected' || decision === 'expired' ? decision : 'approved';
        if (port === 'approved') {
          issuedApprovals.set(node.id, {
            nodeId: node.id,
            warrant: isRecord(output) ? output.warrant : undefined,
            tool: binding.tool,
            schemaHash: binding.schemaHash,
            governedArgsCanonical: binding.governedArgsCanonical,
          });
        }
      } else if (node.type === 'branch') {
        const condDeps = collectSyntheticDeps(node.condition);
        if (condDeps.length > 0) {
          markInconclusive(condDeps);
        }
        const matched = choose(node.condition);
        output = { result: matched };
        port = matched ? 'true' : 'false';
        usedPin = false;
      }
      else if (node.type === 'switch') {
        port = 'default';
        let matched = false;
        for (const entry of Array.isArray(node.cases) ? node.cases : []) {
          if (!isRecord(entry)) continue;
          const entryCond = entry.condition ?? entry.when;
          const entryDeps = collectSyntheticDeps(entryCond);
          if (entryDeps.length > 0) {
            markInconclusive(entryDeps);
          }
          if (choose(entryCond)) {
            port = typeof entry.port === 'string' ? entry.port : typeof entry.name === 'string' ? entry.name : 'default';
            matched = true;
            break;
          }
        }
        output = { port, matched };
        usedPin = false;
      } else if (node.type === 'stop_and_error') {
        usedPin = false;
        if (strictKernelExpr) throw new Error('STOP_AND_ERROR');
        throw new Error(String(resolveVal(node.message ?? node.error ?? 'Flow stopped', context)));
      }
      else if (node.type === 'hold_until') { if (!hasPin) output = { matched: true, dryRun: true }; port = isRecord(output) && (output.timeout === true || output.matched === false) ? 'timeout' : 'matched'; }
      else if (node.type === 'wait') { if (!hasPin) output = { dryRun: true }; }
      else if (node.type === 'noop') { if (!hasPin) output = strictKernelExpr ? {} : resolveVal(node.output ?? {}, context); }
      else if (node.type === 'transform') { if (!hasPin) output = runTransformNode(node); }
      else if (node.type === 'split_out') { if (!hasPin) {
        if (node.input === undefined && node.source === undefined) throw new Error('InvalidConfig');
        if (node.includeParentFields !== undefined && !Array.isArray(node.includeParentFields)) throw new Error('InvalidConfig');
        if (node.ignoreMissing !== undefined && typeof node.ignoreMissing !== 'boolean') throw new Error('InvalidConfig');
        if (node.parentPrefix !== undefined && typeof node.parentPrefix !== 'string') throw new Error('InvalidConfig');
        if (typeof node.path !== 'string') throw new Error('InvalidConfig');
        const ignoreMissing = node.ignoreMissing === true;
        const parentPrefix = typeof node.parentPrefix === 'string' ? node.parentPrefix : '';
        let maxItems = 10_000;
        if (node.maxItems !== undefined && node.maxItems !== null) {
          if (typeof node.maxItems !== 'number' || !Number.isSafeInteger(node.maxItems) || node.maxItems < 0) throw new Error('InvalidConfig');
          if (node.maxItems > 10_000) throw new Error('ItemLimitExceeded');
          maxItems = node.maxItems;
        }
        const encoder = new TextEncoder();
        const MAX_DATA_KEY_BYTES = 1024;
        const MAX_SPLIT_OUT_BYTES = 16 * 1024 * 1024;
        const MAX_DATA_DEPTH = 64;
        const validateSegment = (seg: string): void => {
          if (!seg || forbidden.has(seg) || encoder.encode(seg).byteLength > MAX_DATA_KEY_BYTES) throw new Error('InvalidPath');
        };
        const validateDataKey = (key: string): void => {
          if (forbidden.has(key) || encoder.encode(key).byteLength > MAX_DATA_KEY_BYTES) throw new Error('InvalidPath');
        };
        const boundedMeasure = (val: unknown, remaining: number, depth = 0): number => {
          if (depth > MAX_DATA_DEPTH) throw new Error('DepthLimitExceeded');
          if (val === null || val === undefined) return remaining < 4 ? -1 : 4;
          if (typeof val === 'boolean') { const n = val ? 4 : 5; return remaining < n ? -1 : n; }
          if (typeof val === 'number') { const n = String(val).length; return remaining < n ? -1 : n; }
          if (typeof val === 'string') {
            if (val.length + 2 > remaining) return -1;
            const n = encoder.encode(JSON.stringify(val)).byteLength;
            return n > remaining ? -1 : n;
          }
          if (Array.isArray(val)) {
            let used = 2;
            if (used > remaining) return -1;
            for (let i = 0; i < val.length; i++) {
              if (i > 0) { used += 1; if (used > remaining) return -1; }
              const itemSize = boundedMeasure(val[i], remaining - used, depth + 1);
              if (itemSize < 0) return -1;
              used += itemSize;
            }
            return used;
          }
          if (isRecord(val)) {
            let used = 2;
            if (used > remaining) return -1;
            let first = true;
            for (const [k, v] of Object.entries(val)) {
              validateDataKey(k);
              if (!first) { used += 1; if (used > remaining) return -1; }
              first = false;
              const keySize = encoder.encode(JSON.stringify(k)).byteLength + 1;
              if (used + keySize > remaining) return -1;
              used += keySize;
              const valSize = boundedMeasure(v, remaining - used, depth + 1);
              if (valSize < 0) return -1;
              used += valSize;
            }
            return used;
          }
          return -1;
        };
        const readSplitPath = (root: unknown, rawPath: string): unknown => {
          const parts = rawPath.split('.');
          for (const part of parts) validateSegment(part);
          let current: unknown = root;
          for (const part of parts) {
            if (!isRecord(current) || !Object.hasOwn(current, part)) return undefined;
            current = current[part];
          }
          return current;
        };
        const sourceValue = strictKernelExpr
          ? resolveVal(node.input !== undefined ? node.input : node.source, context)
          : input(node.input ?? node.source);
        const rawList = readSplitPath(sourceValue, node.path);
        if (rawList === undefined || rawList === null) {
          if (ignoreMissing) {
            output = [];
          } else {
            throw new Error(rawList === undefined ? 'MissingPath' : 'NotAnArray');
          }
        } else {
          if (!Array.isArray(rawList)) throw new Error('NotAnArray');
          const list = rawList;
          if (list.length > maxItems) throw new Error('ItemLimitExceeded');
          const parents: RecordValue = Object.create(null) as RecordValue;
          let parentBytes = 2;
          let parentCount = 0;
          for (const path of Array.isArray(node.includeParentFields) ? node.includeParentFields : []) {
            if (typeof path !== 'string') throw new Error('InvalidConfig');
            const parts = path.split('.');
            for (const part of parts) validateSegment(part);
            const value = readSplitPath(sourceValue, path);
            if (value === undefined) {
              if (ignoreMissing) continue;
              throw new Error('MissingPath');
            }
            const leafName = parts.at(-1) ?? '';
            const name = parentPrefix ? `${parentPrefix}${leafName}` : leafName;
            validateDataKey(name);
            const valBytes = boundedMeasure(value, MAX_SPLIT_OUT_BYTES);
            if (valBytes < 0) throw new Error('ByteLimitExceeded');
            const keyBytes = encoder.encode(JSON.stringify(name)).byteLength + 1 + (parentCount > 0 ? 1 : 0);
            if (parentBytes + keyBytes + valBytes > MAX_SPLIT_OUT_BYTES) throw new Error('ByteLimitExceeded');
            if (Object.hasOwn(parents, name)) throw new Error('DuplicateKey');
            parentBytes += keyBytes + valBytes;
            parentCount++;
            parents[name] = value;
          }
          if (parentCount > 0 && parentBytes * list.length > MAX_SPLIT_OUT_BYTES) throw new Error('ByteLimitExceeded');
          let totalBytes = 2;
          const rows: unknown[] = [];
          for (let i = 0; i < list.length; i++) {
            const item = list[i];
            const itemBytes = boundedMeasure(item, MAX_SPLIT_OUT_BYTES);
            if (itemBytes < 0) throw new Error('ByteLimitExceeded');
            let row: unknown;
            let rowBytes: number;
            if (parentCount === 0) {
              row = item;
              rowBytes = itemBytes;
            } else {
              const values = isRecord(item) ? item : { item };
              if (Object.keys(values).some(name => Object.hasOwn(parents, name))) throw new Error('DuplicateKey');
              row = { ...parents, ...values };
              const measured = boundedMeasure(row, MAX_SPLIT_OUT_BYTES - totalBytes - (i > 0 ? 1 : 0));
              if (measured < 0) throw new Error('ByteLimitExceeded');
              rowBytes = measured;
            }
            totalBytes += rowBytes + (i > 0 ? 1 : 0);
            if (totalBytes > MAX_SPLIT_OUT_BYTES) throw new Error('ByteLimitExceeded');
            if (maxStepOutputBytes !== undefined && totalBytes > maxStepOutputBytes) {
              throw new OutputBudgetExceededError('SIMULATION_STEP_OUTPUT_TOO_LARGE', node.id);
            }
            if (maxTotalOutputBytes !== undefined && totalOutputBytes + totalBytes > maxTotalOutputBytes) {
              throw new OutputBudgetExceededError('SIMULATION_TOTAL_OUTPUT_TOO_LARGE', node.id);
            }
            rows.push(row);
          }
          output = rows;
        }
      } }
      else if (node.type === 'sort') {
        if (!hasPin) {
          const list = requireStrictArray(
            strictKernelExpr ? (node.input !== undefined ? node.input : node.items) : (node.items ?? node.input ?? node.path),
            'DATA_ERROR',
          );
          const sortBudget = createStepBudget(node.id);
          if (sortBudget) {
            consumeBudgetBytes(sortBudget, 2);
            for (let i = 0; i < list.length; i++) {
              if (i > 0) consumeBudgetBytes(sortBudget, 1);
              measureValueIntoBudget(list[i], sortBudget, 0);
            }
          }
          const parseSortKey = (entry: RecordValue): { by: unknown; direction: number } => {
            if (strictKernelExpr) {
              for (const k of Object.keys(entry)) {
                if (k !== 'field' && k !== 'direction') throw new Error('DATA_ERROR');
              }
              if (entry.field !== undefined && entry.field !== null && typeof entry.field !== 'string') {
                throw new Error('DATA_ERROR');
              }
              if (typeof entry.field === 'string') {
                const segs = entry.field.split('.');
                if (segs.some(seg => !seg || forbidden.has(seg))) throw new Error('DATA_ERROR');
              }
              if (entry.direction !== undefined && entry.direction !== 'asc' && entry.direction !== 'desc') {
                throw new Error('DATA_ERROR');
              }
              return { by: entry.field, direction: entry.direction === 'desc' ? -1 : 1 };
            }
            if (entry.direction !== undefined && entry.direction !== 'asc' && entry.direction !== 'desc') {
              throw new Error('InvalidConfig');
            }
            return {
              by: entry.field ?? entry.by ?? entry.key,
              direction: entry.direction === 'desc' || entry.order === 'desc' ? -1 : 1,
            };
          };
          let keys: Array<{ by: unknown; direction: number }>;
          if (node.keys !== undefined) {
            if (!Array.isArray(node.keys) || node.keys.some(entry => !isRecord(entry))) {
              throw new Error(strictKernelExpr ? 'DATA_ERROR' : 'InvalidConfig');
            }
            keys = (node.keys as RecordValue[]).map(parseSortKey);
          } else {
            if (strictKernelExpr && (node.by !== undefined || node.key !== undefined || node.order !== undefined || node.path !== undefined)) {
              throw new Error('DATA_ERROR');
            }
            if (node.direction !== undefined && node.direction !== 'asc' && node.direction !== 'desc') {
              throw new Error(strictKernelExpr ? 'DATA_ERROR' : 'InvalidConfig');
            }
            const topField = strictKernelExpr ? node.field : (node.by ?? node.field ?? node.key);
            if (strictKernelExpr && topField !== undefined && topField !== null) {
              if (typeof topField !== 'string' || topField.split('.').some(seg => !seg || forbidden.has(seg))) {
                throw new Error('DATA_ERROR');
              }
            }
            keys = [{ by: topField, direction: (strictKernelExpr ? node.direction === 'desc' : (node.order === 'desc' || node.direction === 'desc')) ? -1 : 1 }];
          }
          output = list.map((value, index) => ({ value, index })).sort((a, b) => {
            if (keys.length === 0) {
              const cmp = compareJsonValues(a.value, b.value);
              return cmp !== 0 ? cmp : a.index - b.index;
            }
            for (const spec of keys) {
              const x = field(spec.by, a.value); const y = field(spec.by, b.value);
              const cmp = compareWithNullsLast(x, y, spec.direction);
              if (cmp !== 0) return cmp;
            }
            return a.index - b.index;
          }).map(item => item.value);
        }
      } else if (node.type === 'limit') {
        if (!hasPin) {
          const list = requireStrictArray(
            strictKernelExpr ? (node.input !== undefined ? node.input : node.items) : (node.items ?? node.input ?? node.path),
            'DATA_ERROR',
          );
          const hasOffset = Object.hasOwn(node, 'offset') && node.offset !== undefined;
          const rawOffset = hasOffset ? resolveVal(node.offset, context) : 0;
          const limitKey = ['limit', 'count', 'maxItems'].find(k => Object.hasOwn(node, k) && node[k] !== undefined);
          const rawLimit = limitKey !== undefined ? resolveVal(node[limitKey], context) : undefined;
          let offset: number;
          let limit: number | undefined;
          if (strictKernelExpr) {
            if (typeof rawOffset !== 'number' || !Number.isSafeInteger(rawOffset) || rawOffset < 0) {
              throw new Error('DATA_ERROR');
            }
            offset = rawOffset;
            if (limitKey !== undefined) {
              if (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 0) {
                throw new Error('DATA_ERROR');
              }
              limit = rawLimit;
            }
          } else {
            const parsedOffset = Number(rawOffset);
            offset = Number.isFinite(parsedOffset) ? Math.max(0, Math.trunc(parsedOffset)) : 0;
            if (limitKey !== undefined && rawLimit !== null) {
              const parsedLimit = Number(rawLimit);
              limit = Number.isFinite(parsedLimit) ? Math.max(0, Math.trunc(parsedLimit)) : list.length;
            }
          }
          const end = limit === undefined ? list.length : Math.min(list.length, offset + limit);
          const limitBudget = createStepBudget(node.id);
          if (limitBudget) consumeBudgetBytes(limitBudget, 2);
          const sliced: unknown[] = [];
          for (let i = offset; i < end; i++) {
            const item = list[i];
            if (limitBudget) {
              if (sliced.length > 0) consumeBudgetBytes(limitBudget, 1);
              measureValueIntoBudget(item, limitBudget, 0);
            }
            sliced.push(item);
          }
          output = sliced;
        }
      } else if (node.type === 'dedupe') {
        if (!hasPin) {
          const seen = new Set<string>();
          const rawKeyExpr =
            typeof node.keyExpr === 'string'
              ? node.keyExpr
              : isRecord(node.keyExpr) && typeof node.keyExpr.$expr === 'string'
                ? node.keyExpr.$expr
                : null;
          const rawKey =
            typeof node.key === 'string'
              ? node.key
              : isRecord(node.key) && typeof node.key.$expr === 'string'
                ? node.key.$expr
                : null;
          if (strictKernelExpr) {
            if (node.keyExpr !== undefined && rawKeyExpr === null) throw new Error('DATA_ERROR');
            if (node.key !== undefined && rawKey === null) throw new Error('DATA_ERROR');
            try {
              if (rawKeyExpr !== null) parseKernelExpr(rawKeyExpr);
              if (rawKey !== null) parseKernelExpr(rawKey);
            } catch {
              throw new Error('INVALID_EXPRESSION');
            }
            if (node.field !== undefined) {
              const validField =
                typeof node.field === 'string' &&
                node.field.length > 0 &&
                node.field.length <= 2038 &&
                !node.field.includes('-') &&
                node.field.split('.').every(seg => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(seg) && !forbidden.has(seg));
              if (!validField) throw new Error('DATA_ERROR');
            }
          }
          const keyExprSource = rawKeyExpr ?? rawKey;
          const fieldSpec = strictKernelExpr ? node.field : (node.field ?? node.by);
          if (keyExprSource === null && strictKernelExpr && (typeof fieldSpec !== 'string' || !fieldSpec.trim())) {
            throw new Error('DATA_ERROR');
          }
          let keyIsKernelExpr = strictKernelExpr;
          if (!keyIsKernelExpr && keyExprSource !== null) {
            try {
              parseKernelExpr(keyExprSource);
              keyIsKernelExpr = true;
            } catch {
              keyIsKernelExpr = false;
            }
          }
          const list = requireStrictArray(
            strictKernelExpr ? (node.input !== undefined ? node.input : node.items) : (node.items ?? node.input ?? node.path),
            'DATA_ERROR',
          );
          const priorLoop = context.loop;
          const dedupeBudget = createStepBudget(node.id);
          if (dedupeBudget) consumeBudgetBytes(dedupeBudget, 2);
          const kept: unknown[] = [];
          try {
            for (let index = 0; index < list.length; index++) {
              const item = list[index];
              context.loop = { item, index };
              let raw: unknown;
              if (keyExprSource !== null) {
                if (strictKernelExpr) {
                  try {
                    raw = evaluateKernelExpr(keyExprSource, context);
                  } catch {
                    throw new Error('DATA_ERROR');
                  }
                } else {
                  raw = keyIsKernelExpr ? evaluateKernelExpr(keyExprSource, context) : expression(keyExprSource, context);
                }
              } else {
                raw = field(fieldSpec, item);
              }
              let k: string;
              try {
                k = key(raw);
              } catch {
                throw new Error(strictKernelExpr ? 'DATA_ERROR' : 'Invalid canonical key');
              }
              if (seen.has(k)) continue;
              seen.add(k);
              if (dedupeBudget) {
                if (kept.length > 0) consumeBudgetBytes(dedupeBudget, 1);
                measureValueIntoBudget(item, dedupeBudget, 0);
              }
              kept.push(item);
            }
            output = kept;
          } finally {
            context.loop = priorLoop;
          }
        }
      } else if (node.type === 'aggregate') {
        if (!hasPin) {
          const list = requireStrictArray(
            strictKernelExpr ? (node.input !== undefined ? node.input : node.items) : (node.items ?? node.input ?? node.path),
            'DATA_ERROR',
          );
          const spec = isRecord(node.spec) ? node.spec : node;
          const aggBudget = createStepBudget(node.id);
          const parseAggregateNumber = (raw: unknown): number | null => {
            if (typeof raw === 'number') {
              if (!Number.isFinite(raw)) throw new Error('NonFiniteNumber');
              return raw;
            }
            if (typeof raw === 'string') {
              const trimmed = raw.trim();
              if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
                const parsed = Number(trimmed);
                if (!Number.isFinite(parsed)) throw new Error('NonFiniteNumber');
                return parsed;
              }
            }
            return null;
          };
          const computeAgg = (rows: unknown[], aggSpec: RecordValue, depth = 0): unknown => {
            if (strictKernelExpr) {
              if (aggSpec.operation !== undefined || aggSpec.valueField !== undefined || aggSpec.groupBy !== undefined) {
                throw new Error('DATA_ERROR');
              }
              if (typeof aggSpec.op !== 'string') throw new Error('DATA_ERROR');
            }
            const op = String(strictKernelExpr ? aggSpec.op : (aggSpec.op ?? aggSpec.operation ?? 'count'));
            const targetField = strictKernelExpr ? aggSpec.field : (aggSpec.valueField ?? aggSpec.field);
            if (op === 'group_by' || (!strictKernelExpr && aggSpec.groupBy !== undefined)) {
              if (strictKernelExpr && depth >= 4) throw new Error('DATA_ERROR');
              const groupField = strictKernelExpr ? aggSpec.field : (aggSpec.groupBy ?? aggSpec.field);
              if (strictKernelExpr && (typeof groupField !== 'string' || !groupField.trim())) throw new Error('DATA_ERROR');
              const buckets = new Map<string, unknown[]>();
              const bucketIsString = new Map<string, boolean>();
              for (const item of rows) {
                const rawGroup = field(groupField, item);
                if (strictKernelExpr && rawGroup === undefined) throw new Error('MissingPath');
                const isStr = typeof rawGroup === 'string';
                const bucketKey = isStr ? rawGroup : key(rawGroup);
                if (bucketIsString.has(bucketKey) && bucketIsString.get(bucketKey) !== isStr) {
                  throw new Error('DuplicateKey');
                }
                bucketIsString.set(bucketKey, isStr);
                const bucket = buckets.get(bucketKey) ?? []; bucket.push(item); buckets.set(bucketKey, bucket);
              }
              const subAggs = isRecord(aggSpec.aggregations) ? aggSpec.aggregations : null;
              const grouped: RecordValue = Object.create(null) as RecordValue;
              if (aggBudget) consumeBudgetBytes(aggBudget, 2);
              let firstBucket = true;
              for (const [bucketKey, bucketRows] of buckets) {
                if (forbidden.has(bucketKey)) throw new Error('InvalidPath');
                if (aggBudget) {
                  if (!firstBucket) consumeBudgetBytes(aggBudget, 1);
                  firstBucket = false;
                  consumeBudgetBytes(aggBudget, utf8ByteLength(JSON.stringify(bucketKey)) + 1);
                }
                if (subAggs && Object.keys(subAggs).length > 0) {
                  const rowObj: RecordValue = Object.create(null) as RecordValue;
                  if (aggBudget) consumeBudgetBytes(aggBudget, 2);
                  let firstSub = true;
                  for (const [name, childSpec] of Object.entries(subAggs)) {
                    if (forbidden.has(name) || !isRecord(childSpec)) throw new Error('InvalidConfig');
                    if (aggBudget) {
                      if (!firstSub) consumeBudgetBytes(aggBudget, 1);
                      firstSub = false;
                      consumeBudgetBytes(aggBudget, utf8ByteLength(JSON.stringify(name)) + 1);
                    }
                    rowObj[name] = computeAgg(bucketRows, childSpec, depth + 1);
                  }
                  grouped[bucketKey] = rowObj;
                } else if (!strictKernelExpr && aggSpec.groupBy !== undefined && op !== 'group_by') {
                  grouped[bucketKey] = computeAgg(bucketRows, { ...aggSpec, groupBy: undefined }, depth + 1);
                } else {
                  if (aggBudget) measureValueIntoBudget(bucketRows, aggBudget, 0);
                  grouped[bucketKey] = bucketRows;
                }
              }
              return grouped;
            }
            const rawValues = rows.map(item => targetField === undefined ? item : field(targetField, item));
            const nonNull = rawValues.filter(v => v !== null && v !== undefined);
            if (op === 'count') {
              const res = targetField === undefined ? rows.length : nonNull.length;
              if (aggBudget) measureValueIntoBudget(res, aggBudget, 0);
              return res;
            }
            if (op === 'count_distinct') {
              const distinct = new Set<string>();
              for (const v of nonNull) {
                distinct.add(key(v));
              }
              const res = distinct.size;
              if (aggBudget) measureValueIntoBudget(res, aggBudget, 0);
              return res;
            }
            if (op === 'first') {
              const res = nonNull.length > 0 ? nonNull[0] : null;
              if (aggBudget) measureValueIntoBudget(res, aggBudget, 0);
              return res;
            }
            if (op === 'last') {
              const res = nonNull.length > 0 ? nonNull[nonNull.length - 1] : null;
              if (aggBudget) measureValueIntoBudget(res, aggBudget, 0);
              return res;
            }
            if (op === 'collect') {
              const collected = aggSpec.skipNulls === true ? nonNull : rawValues;
              if (aggBudget) measureValueIntoBudget(collected, aggBudget, 0);
              return collected;
            }
            if (op === 'min') {
              const res = nonNull.length ? nonNull.reduce((a, b) => compareJsonValues(a, b) <= 0 ? a : b) : null;
              if (aggBudget) measureValueIntoBudget(res, aggBudget, 0);
              return res;
            }
            if (op === 'max') {
              const res = nonNull.length ? nonNull.reduce((a, b) => compareJsonValues(a, b) >= 0 ? a : b) : null;
              if (aggBudget) measureValueIntoBudget(res, aggBudget, 0);
              return res;
            }
            if (op === 'sum' || op === 'avg') {
              let intSum = 0n;
              const floats: number[] = [];
              let numCount = 0;
              for (const v of nonNull) {
                const parsedNum = parseAggregateNumber(v);
                if (parsedNum === null) {
                  if (strictKernelExpr) throw new Error('NotANumber');
                  continue;
                }
                if (Number.isInteger(parsedNum) && Math.abs(parsedNum) <= Number.MAX_SAFE_INTEGER) {
                  intSum += BigInt(Object.is(parsedNum, -0) ? 0 : parsedNum);
                } else {
                  floats.push(parsedNum);
                }
                numCount += 1;
              }
              const MAX_SAFE_BI = 9007199254740991n;
              let total: number;
              if (floats.length === 0) {
                if (intSum < -MAX_SAFE_BI || intSum > MAX_SAFE_BI) {
                  throw new Error('NumericOverflow');
                }
                total = Number(intSum);
              } else {
                floats.sort((a, b) => Math.abs(a) - Math.abs(b) || a - b);
                const floatSum = floats.reduce((a, b) => a + b, 0);
                total = Number(intSum) + floatSum;
                if (!Number.isFinite(total)) throw new Error('NonFiniteNumber');
                if (Math.abs(total) > Number.MAX_SAFE_INTEGER) throw new Error('NumericOverflow');
              }
              const res = op === 'sum' ? total : numCount > 0 ? total / numCount : null;
              if (aggBudget) measureValueIntoBudget(res, aggBudget, 0);
              return res;
            }
            if (strictKernelExpr) throw new Error('DATA_ERROR');
            if (aggBudget) measureValueIntoBudget(null, aggBudget, 0);
            return null;
          };
          output = computeAgg(list, spec);
        }
      } else if (node.type === 'compare_datasets') {
        if (!hasPin) {
          if (strictKernelExpr && (node.sourceA !== undefined || node.sourceB !== undefined || node.by !== undefined || node.joinKey !== undefined)) {
            throw new Error('DATA_ERROR');
          }
          const left = requireStrictArray(
            strictKernelExpr ? (node.a ?? node.left ?? node.datasetA) : (node.a ?? node.left ?? node.datasetA ?? node.sourceA),
            'DATA_ERROR',
          );
          const right = requireStrictArray(
            strictKernelExpr ? (node.b ?? node.right ?? node.datasetB) : (node.b ?? node.right ?? node.datasetB ?? node.sourceB),
            'DATA_ERROR',
          );
          const by = strictKernelExpr ? (node.keyField ?? node.key) : (node.keyField ?? node.key ?? node.by ?? node.joinKey);
          if (strictKernelExpr && (typeof by !== 'string' || !by.trim() || by.split('.').some(seg => !seg || forbidden.has(seg)))) {
            throw new Error('DATA_ERROR');
          }
          const indexDataset = (rows: unknown[]) => {
            const indexed = new Map<string, { rawKey: unknown; item: unknown }>();
            for (const item of rows) {
              const rawKey = field(by, item);
              if (rawKey === undefined || rawKey === null) throw new Error('MissingPath');
              const canonicalKey = key(rawKey);
              if (indexed.has(canonicalKey)) throw new Error('DuplicateKey');
              indexed.set(canonicalKey, { rawKey, item });
            }
            return indexed;
          };
          const leftMap = indexDataset(left);
          const rightMap = indexDataset(right);
          const cmpBudget = createStepBudget(node.id);
          if (cmpBudget) consumeBudgetBytes(cmpBudget, 54);
          const only_in_a: unknown[] = [];
          const same: unknown[] = [];
          const changed: Array<{ key: unknown; before: unknown; after: unknown }> = [];
          for (const [canonicalKey, leftEntry] of [...leftMap.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
            const rightEntry = rightMap.get(canonicalKey);
            if (!rightEntry) {
              if (cmpBudget) {
                if (only_in_a.length > 0) consumeBudgetBytes(cmpBudget, 1);
                measureValueIntoBudget(leftEntry.item, cmpBudget, 0);
              }
              only_in_a.push(leftEntry.item);
              continue;
            }
            rightMap.delete(canonicalKey);
            if (key(leftEntry.item) === key(rightEntry.item)) {
              if (cmpBudget) {
                if (same.length > 0) consumeBudgetBytes(cmpBudget, 1);
                measureValueIntoBudget(leftEntry.item, cmpBudget, 0);
              }
              same.push(leftEntry.item);
            } else {
              const changeEntry = { key: leftEntry.rawKey, before: leftEntry.item, after: rightEntry.item };
              if (cmpBudget) {
                if (changed.length > 0) consumeBudgetBytes(cmpBudget, 1);
                measureValueIntoBudget(changeEntry, cmpBudget, 0);
              }
              changed.push(changeEntry);
            }
          }
          const only_in_b: unknown[] = [];
          for (const [, entry] of [...rightMap.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
            if (cmpBudget) {
              if (only_in_b.length > 0) consumeBudgetBytes(cmpBudget, 1);
              measureValueIntoBudget(entry.item, cmpBudget, 0);
            }
            only_in_b.push(entry.item);
          }
          output = { only_in_a, only_in_b, same, changed };
        }
      } else if (node.type === 'respond_to_webhook') {
        if (!hasPin) {
          output = resolveVal({ status: node.status ?? 200, headers: node.headers ?? {}, body: node.body ?? null }, context, createStepBudget(node.id));
        }
        if (!isRecord(output) || typeof output.status !== 'number' || !Number.isInteger(output.status) || output.status < 200 || output.status > 599 || !isRecord(output.headers) || Object.values(output.headers).some(v => typeof v !== 'string')) {
          throw new Error(strictKernelExpr ? 'INVALID_WEBHOOK_RESPONSE' : 'Invalid webhook response');
        }
        const forbiddenWebhookHeaders = new Set([
          'content-length', 'transfer-encoding', 'cookie', 'set-cookie', 'connection',
          'keep-alive', 'upgrade', 'te', 'trailer', 'location', 'refresh',
        ]);
        const invalidWebhookHeader = Object.entries(output.headers).some(([name, value]) => {
          if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) return true;
          const lower = name.toLowerCase();
          if (
            forbiddenWebhookHeaders.has(lower) ||
            lower.startsWith('proxy-') ||
            lower.startsWith('access-control-') ||
            lower.startsWith('x-forwarded-')
          ) {
            return true;
          }
          return /[^\x20-\x7e]/.test(String(value));
        });
        if (invalidWebhookHeader) {
          throw new Error(strictKernelExpr ? 'INVALID_WEBHOOK_RESPONSE' : 'Invalid webhook response headers');
        }
        if (scanRawSecrets({ headers: output.headers, body: output.body }).length) throw new UnsafeSimulationData('Raw secrets forbidden in webhook response');
        const firstResponse = webhookResponse === undefined;
        const candidateOutput = !hasPin
          ? { status: output.status, headers: output.headers, body: output.body, responded: firstResponse }
          : typeof output.responded !== 'boolean'
            ? { ...output, responded: firstResponse }
            : output;
        checkOutputBudget(node.id, candidateOutput, false);
        if (firstResponse) {
          webhookResponse = { status: output.status, headers: output.headers as Record<string, string>, body: output.body };
        }
        output = candidateOutput;
      } else if (node.type === 'for_each') {
        const validateLoopSize = (raw: unknown, def: number, max: number): number => {
          if (raw === undefined) return def;
          if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= max) return raw;
          if (strictKernelExpr) throw new Error('INVALID_FOREACH');
          return def;
        };
        const batchSize = validateLoopSize(node.batchSize, 25, 100);
        validateLoopSize(node.maxConcurrency, 5, 20);
        const items = requireStrictArray(strictKernelExpr ? node.items : (node.items ?? node.input), 'INVALID_FOREACH');
        let bodyNodesMap: Map<string, Node>;
        let bodyEdgesList: Edge[];
        const bodyEntryId = node.id;
        let bodyRoots: Set<string>;
        if (Array.isArray(node.body)) {
          const bodyNodes = node.body as Node[];
          bodyNodesMap = new Map(bodyNodes.map(n => [n.id, n]));
          bodyEdgesList = bodyNodes.slice(1).map((child, idx) => ({ from: bodyNodes[idx]!.id, port: 'out', to: child.id }));
          bodyRoots = new Set(bodyNodes.length > 0 ? [bodyNodes[0]!.id] : []);
        } else if (isRecord(node.body) && Array.isArray(node.body.nodes)) {
          const bodyNodes = node.body.nodes as Node[];
          bodyNodesMap = new Map(bodyNodes.map(n => [n.id, n]));
          bodyEdgesList = Array.isArray(node.body.edges)
            ? (node.body.edges as Edge[])
            : bodyNodes.slice(1).map((child, idx) => ({ from: bodyNodes[idx]!.id, port: 'out', to: child.id }));
          const explicitEntryEdges = bodyEdgesList.filter(e => e.from === bodyEntryId);
          if (explicitEntryEdges.length > 0) {
            bodyRoots = new Set(explicitEntryEdges.map(e => e.to));
          } else {
            const entryTarget =
              typeof node.body.entry === 'string'
                ? node.body.entry
                : bodyNodes.length > 0 && isRecord(bodyNodes[0]) && typeof bodyNodes[0].id === 'string'
                  ? bodyNodes[0].id
                  : undefined;
            bodyRoots = new Set(entryTarget ? [entryTarget] : []);
          }
        } else {
          const isBodyEdge = (e: Edge) =>
            e.from === node.id && (strictKernelExpr ? e.port === 'item' : (e.port === 'body' || e.port === 'item'));
          const initialTargets = localEdges.filter(isBodyEdge).map(e => e.to);
          const reachableBody = new Set<string>(initialTargets);
          const queue = [...initialTargets];
          while (queue.length > 0) {
            const curr = queue.pop()!;
            for (const e of localEdges) {
              if (e.from === curr && e.to !== node.id && !reachableBody.has(e.to)) {
                reachableBody.add(e.to);
                queue.push(e.to);
              }
            }
          }
          bodyNodesMap = new Map([...reachableBody].flatMap(bid => {
            const found = localNodes.get(bid);
            return found ? [[bid, found] as const] : [];
          }));
          bodyEdgesList = localEdges.filter(
            e => isBodyEdge(e) || reachableBody.has(e.from),
          );
          bodyRoots = new Set(initialTargets);
        }
        if (strictKernelExpr && items.length > 0 && (bodyRoots.size === 0 || bodyNodesMap.size === 0)) {
          throw new Error('INVALID_FOREACH');
        }
        const priorLoop = context.loop;
        const priorWebhookResponse = webhookResponse;
        const priorLoopDataTaintedSources = loopDataTaintedSources;
        const itemsSyntheticDeps = hasPin
          ? []
          : collectSyntheticDeps(strictKernelExpr ? node.items : (node.items ?? node.input));
        loopDataTaintedSources = new Set(itemsSyntheticDeps);
        const loopResultsSyntheticSources = new Set<string>();
        const iterationResults: unknown[] = [];
        const loopBudget = createStepBudget(node.id);
        if (loopBudget) consumeBudgetBytes(loopBudget, 36);
        const singleStepInsideLoop = Boolean(
          options.stopAfterNodeId && options.restrictToAncestorsByEntry?.has(node.id),
        );
        try {
          for (const [index, item] of items.entries()) {
            context.loop = { item, index };
            if (index % batchSize === 0) webhookResponse = undefined;
            for (const bodyId of bodyNodesMap.keys()) {
              delete (context.steps as RecordValue)[bodyId];
              issuedApprovals.delete(bodyId);
              consumedApprovals.delete(bodyId);
              syntheticDataSources.delete(bodyId);
              syntheticResultsSources.delete(bodyId);
              approvalSyntheticSources.delete(bodyId);
            }
            const iterOutcome = await walk(bodyEntryId, new Set(bodyRoots), undefined, bodyNodesMap, bodyEdgesList);
            if (stoppedAtTarget) {
              return { port: 'after_loop', output: null, usedPin: false, skippedWrite: false, executionKind: 'executed' };
            }
            if (singleStepInsideLoop) {
              break;
            }
            if (iterOutcome.valueSyntheticSources) {
              for (const src of iterOutcome.valueSyntheticSources) {
                loopResultsSyntheticSources.add(src);
              }
            }
            for (const src of loopDataTaintedSources) {
              loopResultsSyntheticSources.add(src);
            }
            const iterVal = iterOutcome.value ?? null;
            if (loopBudget) {
              const remainingTotal =
                maxTotalOutputBytes !== undefined ? Math.max(0, maxTotalOutputBytes - totalOutputBytes) : undefined;
              const iterBudget: OutputByteBudget = {
                nodeId: node.id,
                maxStepBytes: loopBudget.maxStepBytes,
                maxTotalRemaining: remainingTotal,
                used: loopBudget.used,
              };
              if (iterationResults.length > 0) consumeBudgetBytes(iterBudget, 1);
              measureStandaloneBytes(iterVal, iterBudget);
              loopBudget.used = iterBudget.used;
            }
            iterationResults.push(iterVal);
          }
        } finally {
          context.loop = priorLoop;
          webhookResponse = priorWebhookResponse;
          loopDataTaintedSources = priorLoopDataTaintedSources;
        }
        execMeta.taintOverride = {
          kind: 'for_each',
          itemsSources: new Set(itemsSyntheticDeps),
          resultsSources: loopResultsSyntheticSources,
        };
        const batchCount = items.length === 0 ? 0 : Math.ceil(items.length / batchSize);
        output = hasPin
          ? output
          : { count: iterationResults.length, batchCount, results: iterationResults };
        port = 'after_loop';
      } else if (node.type === 'merge') {
        if (!hasPin) output = {};
      } else {
        throw new Error(`Unsupported node type: ${node.type}`);
      }
      return {
        port,
        output,
        usedPin,
        skippedWrite,
        ...(inconclusive ? { inconclusive: true } : {}),
        executionKind: classifyExecutionKind(node, { usedPin, runMode, usedHook }),
      };
    };
    const runParallelMerge = async (
      entryId: string,
      mergeNode: Node,
      sortedBranchEntries: Array<[string, string[]]>,
      localNodes: Map<string, Node>,
      localEdges: Edge[],
      targetInsideParallelBranches = false,
      allowedBranchNodes?: ReadonlySet<string>,
    ): Promise<{ readonly value: unknown; readonly syntheticSources: Set<string> }> => {
      const mode = mergeNode.mode ?? mergeNode.strategy ?? mergeNode.mergeStrategy ?? 'wait_all_reachable';
      const requested = mergeNode.n ?? mergeNode.count;
      const validN = typeof requested === 'number' && Number.isInteger(requested) && requested > 0 ? requested : null;
      const quorum: number | null = targetInsideParallelBranches
        ? null
        : mode === 'first_completed'
          ? 1
          : mode === 'n_of'
            ? validN
            : null;
      if (!targetInsideParallelBranches && mode === 'n_of' && strictKernelExpr && validN === null) {
        throw new Error('INVALID_MERGE');
      }
      if (!targetInsideParallelBranches && mode === 'join_by_key' && mergeNode.joinKey === undefined) {
        throw new Error('INVALID_MERGE');
      }

      const baseStepsSnapshot: RecordValue = Object.create(null) as RecordValue;
      const baseStepKeys = new Set<string>(Object.keys(context.steps as RecordValue));
      for (const [stepId, stepVal] of Object.entries(context.steps as RecordValue)) {
        baseStepsSnapshot[stepId] = stepVal;
      }

      const reachedByBranch: Array<[string, unknown]> = [];
      const reachedBranchSyntheticSources = new Set<string>();
      const skippedBranches: string[] = [];
      const branchErrors: Record<string, string> = {};
      const committedDeltas: Array<RecordValue> = [];
      let branchAbortError: string | undefined;

      for (let bIdx = 0; bIdx < sortedBranchEntries.length; bIdx += 1) {
        const remaining = sortedBranchEntries.length - bIdx;
        if (quorum !== null) {
          if (reachedByBranch.length >= quorum) break;
          if (reachedByBranch.length + remaining < quorum) {
            branchAbortError = mode === 'first_completed' ? 'MERGE_NO_REACHABLE_BRANCH' : 'MERGE_QUORUM_NOT_MET';
            break;
          }
        }
        const [branchName, targets] = sortedBranchEntries[bIdx]!;
        if (targetInsideParallelBranches && allowedBranchNodes && !targets.some(t => allowedBranchNodes.has(t))) {
          skippedBranches.push(branchName);
          continue;
        }
        const branchSteps: RecordValue = Object.create(null) as RecordValue;
        for (const [stepId, stepVal] of Object.entries(baseStepsSnapshot)) {
          branchSteps[stepId] = stepVal;
        }
        const priorStepsRef = context.steps;
        const beforeTraceCount = steps.length;
        const beforeTotalOutputBytes = totalOutputBytes;
        const beforeIssuedApprovals = new Map(issuedApprovals);
        const beforeConsumedApprovals = new Set(consumedApprovals);
        const beforeSyntheticDataSources = cloneSourceMap(syntheticDataSources);
        const beforeSyntheticResultsSources = cloneSourceMap(syntheticResultsSources);
        const beforeApprovalSyntheticSources = cloneSourceMap(approvalSyntheticSources);
        context.steps = branchSteps;
        let branchOutcome: { reached: boolean; value: unknown; valueSyntheticSources?: Set<string> };
        try {
          branchOutcome = await walk(entryId, new Set(targets), mergeNode.id, localNodes, localEdges);
        } catch (err) {
          context.steps = priorStepsRef;
          if (err instanceof UnsafeSimulationData || err instanceof OutputBudgetExceededError) throw err;
          const rawCode = err instanceof Error ? err.message : String(err);
          const code = strictKernelExpr ? mapStrictCode(rawCode) : rawCode;
          steps.length = beforeTraceCount;
          totalOutputBytes = beforeTotalOutputBytes;
          issuedApprovals.clear();
          for (const [k, v] of beforeIssuedApprovals) issuedApprovals.set(k, v);
          consumedApprovals.clear();
          for (const k of beforeConsumedApprovals) consumedApprovals.add(k);
          restoreSourceMap(syntheticDataSources, beforeSyntheticDataSources);
          restoreSourceMap(syntheticResultsSources, beforeSyntheticResultsSources);
          restoreSourceMap(approvalSyntheticSources, beforeApprovalSyntheticSources);
          if (isNonRecoverable(code)) {
            branchAbortError = code;
            break;
          }
          if (quorum !== null) {
            branchErrors[branchName] = code;
            continue;
          }
          branchAbortError = code;
          break;
        }
        context.steps = priorStepsRef;
        if (stoppedAtTarget) {
          return { value: null, syntheticSources: new Set() };
        }
        const delta: RecordValue = Object.create(null) as RecordValue;
        for (const [stepId, stepVal] of Object.entries(branchSteps)) {
          if (!baseStepKeys.has(stepId)) delta[stepId] = stepVal;
        }
        committedDeltas.push(delta);
        if (branchOutcome.reached) {
          reachedByBranch.push([branchName, branchOutcome.value]);
          if (branchOutcome.valueSyntheticSources) {
            for (const src of branchOutcome.valueSyntheticSources) {
              reachedBranchSyntheticSources.add(src);
            }
          }
        } else {
          skippedBranches.push(branchName);
        }
      }

      for (const delta of committedDeltas) {
        for (const [stepId, stepVal] of Object.entries(delta)) {
          (context.steps as RecordValue)[stepId] = stepVal;
        }
      }
      if (branchAbortError !== undefined) throw new Error(branchAbortError);

      const reachedSorted = [...reachedByBranch].sort(([a], [b]) => compareStringsByScalar(a, b));
      const reachedMap = Object.fromEntries(reachedSorted);
      const skippedSorted = [...new Set(skippedBranches)].sort(compareStringsByScalar);

      let computedMerge: unknown;
      if (mode === 'first_completed') {
        if (reachedByBranch.length === 0) throw new Error('MERGE_NO_REACHABLE_BRANCH');
        const [winner, winVal] = reachedByBranch[0]!;
        computedMerge = strictKernelExpr
          ? { mode: 'first_completed', winner, output: winVal, branches: { [winner]: winVal } }
          : { branches: [winVal] };
      } else if (mode === 'n_of') {
        if (strictKernelExpr && validN === null) throw new Error('INVALID_MERGE');
        if (validN !== null && reachedByBranch.length < validN) throw new Error('MERGE_QUORUM_NOT_MET');
        const kept = validN !== null ? reachedByBranch.slice(0, validN) : reachedByBranch;
        const keptSorted = [...kept].sort(([a], [b]) => compareStringsByScalar(a, b));
        computedMerge = strictKernelExpr
          ? {
              mode: 'n_of',
              n: validN,
              completed: kept.map(([name]) => name),
              branches: Object.fromEntries(keptSorted),
            }
          : { branches: kept.map(([, val]) => val) };
      } else if (mode === 'join_by_key') {
        if (mergeNode.joinKey === undefined) throw new Error('INVALID_MERGE');
        const groups = new Map<string, RecordValue>();
        const priorLoop = context.loop;
        const priorTrigger = context.trigger;
        const joinKeyExpr = isRecord(mergeNode.joinKey) && typeof mergeNode.joinKey.$expr === 'string'
          ? mergeNode.joinKey
          : null;
        const joinKeyLabel = typeof mergeNode.joinKey === 'string'
          ? mergeNode.joinKey
          : joinKeyExpr ? joinKeyExpr.$expr : '';
        try {
          for (const [, branchOut] of reachedSorted) {
            const entries = Array.isArray(branchOut) ? branchOut : [branchOut];
            for (const [entryIndex, entry] of entries.entries()) {
              if (!isRecord(entry)) throw new Error('INVALID_JOIN_RECORD');
              let rawKey: unknown;
              if (joinKeyExpr) {
                context.trigger = entry;
                context.loop = { item: entry, index: entryIndex };
                rawKey = resolveVal(joinKeyExpr, context);
              } else if (typeof mergeNode.joinKey === 'string') {
                rawKey = readDeepPath(entry, mergeNode.joinKey);
              } else {
                throw new Error('INVALID_JOIN_KEY');
              }
              if (rawKey === null || rawKey === undefined) throw new Error('INVALID_JOIN_KEY');
              assertSafeCanonicalKey(rawKey);
              let taggedKey: string;
              if (typeof rawKey === 'string') taggedKey = `s:${rawKey}`;
              else if (typeof rawKey === 'boolean') taggedKey = `b:${rawKey}`;
              else if (typeof rawKey === 'number') taggedKey = `n:${canonicalizeJson(rawKey)}`;
              else if (Array.isArray(rawKey)) taggedKey = `a:${canonicalizeJson(rawKey)}`;
              else taggedKey = `o:${canonicalizeJson(rawKey)}`;
              const group = groups.get(taggedKey) ?? {};
              Object.assign(group, entry);
              groups.set(taggedKey, group);
            }
          }
        } finally {
          context.loop = priorLoop;
          context.trigger = priorTrigger;
        }
        const sortedGroupKeys = [...groups.keys()].sort(compareStringsByScalar);
        computedMerge = {
          mode: 'join_by_key',
          key: joinKeyLabel,
          branches: reachedMap,
          items: sortedGroupKeys.map(k => groups.get(k)!),
          byKey: Object.fromEntries(sortedGroupKeys.map(k => [k, groups.get(k)!])),
        };
      } else {
        computedMerge = strictKernelExpr
          ? { mode: 'wait_all_reachable', branches: reachedMap, skipped: skippedSorted }
          : { branches: reachedByBranch.map(([, val]) => val) };
      }
      if (Object.keys(branchErrors).length > 0 && isRecord(computedMerge)) {
        computedMerge.errors = { ...branchErrors };
      }
      return { value: computedMerge, syntheticSources: reachedBranchSyntheticSources };
    };
    let stoppedAtTarget = false;
    const walk = async (
      entryId: string,
      active: Set<string>,
      stop: string | undefined,
      localNodes: Map<string, Node>,
      localEdges: Edge[],
    ): Promise<{ reached: boolean; value: unknown; valueSyntheticSources?: Set<string> }> => {
      const allowedIds = options.restrictToAncestorsByEntry?.get(entryId);
      const ordered = orderNodes(entryId, localNodes, localEdges);
      let last: unknown = null;
      let lastSyntheticSources = new Set<string>();
      let mergeInput: unknown = null;
      let mergeInputSyntheticSources = new Set<string>();
      for (const node of ordered) {
        if (stoppedAtTarget) break;
        if (!active.has(node.id)) continue;
        active.delete(node.id);
        if (stop === node.id) {
          return { reached: true, value: mergeInput, valueSyntheticSources: mergeInputSyntheticSources };
        }
        if (allowedIds && !allowedIds.has(node.id)) continue;
        if (++count > maxSteps) throw new Error('Simulation step limit exceeded');

        currentStepStartedAt = Date.now();
        let targetNode = node;
        let stepPort = 'out';
        let stepOutput: unknown = null;
        let stepUsedPin = false;
        let stepSkippedWrite = false;
        let stepPaused = false;
        let stepInconclusive = false;
        let stepExecutionKind: DryRunStepExecutionKind | undefined;
        let stepError: string | undefined;
        const execMeta: ExecMeta = {
          attemptedCodeEval: false,
          inconclusive: false,
          syntheticDeps: new Set<string>(),
        };

        if (node.type === 'parallel') {
          let pair: { mergeNode: Node; sortedBranchEntries: Array<[string, string[]]> } | undefined;
          try {
            pair = findMergeForParallel(ordered, localEdges, node);
          } catch (err) {
            if (err instanceof UnsafeSimulationData || err instanceof OutputBudgetExceededError) throw err;
            stepError = err instanceof Error ? err.message : String(err);
          }
          if (pair) {
            const hasForkPin = Object.hasOwn(pins, node.id);
            const forkOutput = hasForkPin ? pins[node.id] : {};
            checkOutputBudget(node.id, forkOutput, true);
            setStep(node, {
              nodeId: node.id,
              type: 'parallel',
              status: 'succeeded',
              usedPinData: hasForkPin,
              executionKind: hasForkPin ? 'pinned' : 'executed',
              output: forkOutput,
            });
            if (options.stopAfterNodeId === node.id) {
              stoppedAtTarget = true;
              return { reached: true, value: forkOutput };
            }
            targetNode = pair.mergeNode;
            const targetInsideParallel = Boolean(allowedIds && !allowedIds.has(pair.mergeNode.id));
            try {
              const computed = await runParallelMerge(
                entryId,
                pair.mergeNode,
                pair.sortedBranchEntries,
                localNodes,
                localEdges,
                targetInsideParallel,
                allowedIds,
              );
              if (stoppedAtTarget) {
                return { reached: true, value: null };
              }
              if (targetInsideParallel) {
                return { reached: false, value: null };
              }
              const hasMergePin = Object.hasOwn(pins, pair.mergeNode.id);
              stepUsedPin = hasMergePin;
              stepExecutionKind = hasMergePin ? 'pinned' : 'executed';
              stepOutput = hasMergePin ? pins[pair.mergeNode.id] : computed.value;
              if (!hasMergePin) {
                execMeta.taintOverride = { kind: 'merge', branchSources: computed.syntheticSources };
              }
            } catch (err) {
              if (err instanceof UnsafeSimulationData || err instanceof OutputBudgetExceededError) throw err;
              if (allowedIds && !allowedIds.has(pair.mergeNode.id)) {
                return { reached: false, value: null };
              }
              const rawCode = err instanceof Error ? err.message : String(err);
              stepError = strictKernelExpr ? mapStrictCode(rawCode) : rawCode;
            }
          }
        } else {
          try {
            const res = await executeSingleNode(node, localNodes, localEdges, execMeta);
            if (stoppedAtTarget) {
              return { reached: true, value: null };
            }
            stepPort = res.port;
            stepOutput = res.output;
            stepUsedPin = res.usedPin;
            stepSkippedWrite = res.skippedWrite;
            stepPaused = res.paused === true;
            stepInconclusive = res.inconclusive === true || execMeta.inconclusive;
            stepExecutionKind = res.executionKind;
          } catch (err) {
            if (err instanceof UnsafeSimulationData || err instanceof OutputBudgetExceededError) throw err;
            stepInconclusive = execMeta.inconclusive;
            const rawCode = err instanceof Error ? err.message : String(err);
            stepError = strictKernelExpr ? mapStrictCode(rawCode) : rawCode;
          }
        }

        const resolvedRunMode = resolveRunMode(targetNode as { runMode?: NodeRunMode });
        const effectiveRunMode: NodeRunMode =
          resolvedRunMode === 'draft' && (targetNode.type === 'branch' || targetNode.type === 'switch')
            ? 'live'
            : resolvedRunMode;
        const resolvedExecutionKind =
          stepExecutionKind ??
          classifyExecutionKind(targetNode, {
            usedPin: stepUsedPin,
            runMode: effectiveRunMode,
            usedHook:
              ((targetNode.type === 'query' || targetNode.type === 'refresh_entity') && Boolean(options.onReadOnlyTool)) ||
              (isJsCodeNodeSpec(targetNode) && (Boolean(codeHook) || execMeta.attemptedCodeEval)),
          });

        const stepSyntheticDeps = [...execMeta.syntheticDeps].sort(compareStringsByScalar);
        if (stepError !== undefined) {
          setStep(targetNode, {
            nodeId: targetNode.id,
            type: targetNode.type,
            status: 'failed',
            usedPinData: false,
            executionKind: resolvedExecutionKind,
            ...(stepInconclusive ? { inconclusive: true } : {}),
            ...(stepInconclusive && stepSyntheticDeps.length > 0 ? { dependsOnSyntheticSteps: stepSyntheticDeps } : {}),
            error: stepError,
          }, undefined, execMeta.taintOverride);
          if (options.stopAfterNodeId && targetNode.id === options.stopAfterNodeId) {
            stoppedAtTarget = true;
            return { reached: true, value: null };
          }
          const strategy = isRecord(targetNode.onError) ? targetNode.onError.strategy : undefined;
          if (!isNonRecoverable(stepError) && strategy === 'route') {
            stepPort = 'error';
            stepOutput = null;
          } else if (!isNonRecoverable(stepError) && strategy === 'continue') {
            stepPort = targetNode.type === 'for_each' ? 'after_loop' : 'out';
            stepOutput = null;
          } else {
            throw new Error(stepError);
          }
        } else {
          checkOutputBudget(targetNode.id, stepOutput, true);
          let traceOutput = stepOutput;
          if (
            execMeta.defaultCodeArgs !== undefined &&
            isRecord(stepOutput) &&
            !Object.hasOwn(stepOutput, 'args')
          ) {
            traceOutput = { ...stepOutput };
            Object.defineProperty(traceOutput, 'args', {
              value: execMeta.defaultCodeArgs,
              enumerable: false,
              writable: false,
              configurable: true,
            });
          }
          setStep(
            targetNode,
            {
              nodeId: targetNode.id,
              type: targetNode.type,
              status: 'succeeded',
              usedPinData: stepUsedPin,
              executionKind: resolvedExecutionKind,
              ...(stepInconclusive ? { inconclusive: true } : {}),
              ...(stepInconclusive && stepSyntheticDeps.length > 0 ? { dependsOnSyntheticSteps: stepSyntheticDeps } : {}),
              output: traceOutput,
              ...(stepSkippedWrite ? { skippedWrite: true } : {}),
              ...(stepPaused ? { paused: true as const } : {}),
            },
            stepOutput,
            execMeta.taintOverride,
          );
        }

        const stepOutputSyntheticSources = new Set<string>(
          syntheticDataSources.get(targetNode.id) ??
            syntheticResultsSources.get(targetNode.id) ??
            [],
        );

        if (options.stopAfterNodeId && targetNode.id === options.stopAfterNodeId) {
          stoppedAtTarget = true;
          return { reached: true, value: stepOutput, valueSyntheticSources: stepOutputSyntheticSources };
        }
        const activatePort = (p: string) => {
          for (const edge of localEdges) {
            if (edge.from !== targetNode.id || edge.port !== p) continue;
            if (stop === edge.to) {
              mergeInput = stepOutput;
              mergeInputSyntheticSources = new Set(stepOutputSyntheticSources);
            }
            active.add(edge.to);
          }
        };
        if (!stepPaused) {
          activatePort(stepPort);
          if (stepPort === 'after_loop' && targetNode.type === 'for_each') {
            activatePort('done');
            activatePort('out');
          }
        }
        last = stepOutput;
        lastSyntheticSources = stepOutputSyntheticSources;
      }
      return {
        reached: stop === undefined,
        value: stop === undefined ? last : null,
        valueSyntheticSources: stop === undefined ? lastSyntheticSources : new Set(),
      };
    };
    const initialActive = new Set(outgoing(definition.trigger.id, 'out').map(edge => edge.to));
    await walk(definition.trigger.id, initialActive, undefined, nodes, edges);
    return result();
  } catch (error) { return result(error instanceof Error ? error.message : String(error)); }
}

function inferOutputFields(value: unknown, prefix = '', depth = 0, out: InferredOutputField[] = []): InferredOutputField[] {
  if (out.length >= 50 || depth > 4 || value === undefined) return out;
  if (value === null) {
    if (prefix) out.push({ path: prefix, type: 'null', sample: null });
    return out;
  }
  if (Array.isArray(value)) {
    if (prefix) out.push({ path: prefix, type: 'array', sample: `Array(${value.length})` });
    if (value.length > 0 && isRecord(value[0])) {
      inferOutputFields(value[0], prefix ? `${prefix}[0]` : '[0]', depth + 1, out);
    }
    return out;
  }
  if (isRecord(value)) {
    if (prefix) out.push({ path: prefix, type: 'object' });
    for (const [key, child] of Object.entries(value)) {
      if (out.length >= 50) break;
      if (forbidden.has(key) || !/^[A-Za-z0-9_-]{1,64}$/.test(key)) continue;
      inferOutputFields(child, prefix ? `${prefix}.${key}` : key, depth + 1, out);
    }
    return out;
  }
  if (prefix) {
    out.push({ path: prefix, type: typeof value, sample: value });
  }
  return out;
}

interface InlineLoopFrame {
  readonly loopId: string;
  readonly bodyNodes: Node[];
  readonly bodyEdges: Edge[];
}

function extractInlineForEachBody(node: Node): { bodyNodes: Node[]; bodyEdges: Edge[] } | null {
  if (node.type !== 'for_each') return null;
  if (Array.isArray(node.body)) {
    const bodyNodes = (node.body as unknown[]).filter(
      (entry): entry is Node => isRecord(entry) && typeof entry.id === 'string' && typeof entry.type === 'string',
    );
    const bodyEdges = bodyNodes.slice(1).map((child, idx) => ({ from: bodyNodes[idx]!.id, port: 'out', to: child.id }));
    return { bodyNodes, bodyEdges };
  }
  if (isRecord(node.body) && Array.isArray(node.body.nodes)) {
    const bodyNodes = (node.body.nodes as unknown[]).filter(
      (entry): entry is Node => isRecord(entry) && typeof entry.id === 'string' && typeof entry.type === 'string',
    );
    const bodyEdges = Array.isArray(node.body.edges)
      ? (node.body.edges as unknown[]).filter(
          (entry): entry is Edge =>
            isRecord(entry) &&
            typeof entry.from === 'string' &&
            typeof entry.to === 'string' &&
            typeof entry.port === 'string',
        )
      : bodyNodes.slice(1).map((child, idx) => ({ from: bodyNodes[idx]!.id, port: 'out', to: child.id }));
    return { bodyNodes, bodyEdges };
  }
  return null;
}

function findNodeWithInlineScope(
  nodes: readonly Node[],
  targetId: string,
  depth = 0,
): { targetNode: Node; scopeChain: InlineLoopFrame[] } | null {
  if (depth > 16) return null;
  for (const node of nodes) {
    if (node.id === targetId) return { targetNode: node, scopeChain: [] };
  }
  for (const node of nodes) {
    const inlineBody = extractInlineForEachBody(node);
    if (!inlineBody) continue;
    const nested = findNodeWithInlineScope(inlineBody.bodyNodes, targetId, depth + 1);
    if (nested) {
      return {
        targetNode: nested.targetNode,
        scopeChain: [
          { loopId: node.id, bodyNodes: inlineBody.bodyNodes, bodyEdges: inlineBody.bodyEdges },
          ...nested.scopeChain,
        ],
      };
    }
  }
  return null;
}

function backwardClosure(edges: readonly Edge[], targetId: string): Set<string> {
  const rev = new Map<string, string[]>();
  for (const edge of edges) {
    const list = rev.get(edge.to) ?? [];
    list.push(edge.from);
    rev.set(edge.to, list);
  }
  const visited = new Set<string>([targetId]);
  const queue = [targetId];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    for (const prev of rev.get(curr) ?? []) {
      if (!visited.has(prev)) {
        visited.add(prev);
        queue.push(prev);
      }
    }
  }
  return visited;
}

function addEdgeDefinedLoopRestrictions(
  scopeNodes: readonly Node[],
  scopeEdges: readonly Edge[],
  scopeTargetId: string,
  scopeAllowed: Set<string>,
  map: Map<string, Set<string>>,
): void {
  for (const node of scopeNodes) {
    if (node.type !== 'for_each' || extractInlineForEachBody(node)) continue;
    if (!scopeAllowed.has(node.id)) continue;
    const bodyStarts = scopeEdges
      .filter(e => e.from === node.id && (e.port === 'item' || e.port === 'body'))
      .map(e => e.to);
    const reachableBody = new Set<string>(bodyStarts);
    const q = [...bodyStarts];
    while (q.length > 0) {
      const curr = q.shift()!;
      for (const e of scopeEdges) {
        if (e.from === curr && e.to !== node.id && !reachableBody.has(e.to)) {
          reachableBody.add(e.to);
          q.push(e.to);
        }
      }
    }
    if (reachableBody.has(scopeTargetId)) {
      map.set(node.id, scopeAllowed);
    }
  }
}

function buildAncestorRestrictionMap(
  triggerId: string,
  topNodes: readonly Node[],
  topEdges: readonly Edge[],
  targetId: string,
  scopeChain: readonly InlineLoopFrame[],
): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  if (scopeChain.length === 0) {
    const topAllowed = backwardClosure(topEdges, targetId);
    map.set(triggerId, topAllowed);
    addEdgeDefinedLoopRestrictions(topNodes, topEdges, targetId, topAllowed, map);
    return map;
  }

  const topTarget = scopeChain[0]!.loopId;
  const topAllowed = backwardClosure(topEdges, topTarget);
  map.set(triggerId, topAllowed);
  addEdgeDefinedLoopRestrictions(topNodes, topEdges, topTarget, topAllowed, map);
  for (let i = 0; i < scopeChain.length; i++) {
    const frame = scopeChain[i]!;
    const frameTarget = i + 1 < scopeChain.length ? scopeChain[i + 1]!.loopId : targetId;
    const frameAllowed = backwardClosure(frame.bodyEdges, frameTarget);
    map.set(frame.loopId, frameAllowed);
    addEdgeDefinedLoopRestrictions(frame.bodyNodes, frame.bodyEdges, frameTarget, frameAllowed, map);
  }
  return map;
}

export async function simulateSingleStep(
  rawDefinition: unknown,
  nodeId: string,
  options: Omit<DryRunSimulationOptions, 'stopAfterNodeId' | 'restrictToAncestorsByEntry'> & { readonly ignoreTargetPin?: boolean } = {},
): Promise<SingleStepSimulationResult> {
  const startedAt = Date.now();
  if (!nodeId || typeof nodeId !== 'string' || forbidden.has(nodeId)) {
    return {
      ok: false,
      dryRun: true,
      executedExternalWrites: 0,
      nodeId: String(nodeId ?? ''),
      status: 'failed',
      durationMs: Math.max(0, Date.now() - startedAt),
      usedPinData: false,
      error: 'Invalid nodeId',
      inferredFields: [],
      upstreamStepsExecuted: 0,
    };
  }
  if (
    !isRecord(rawDefinition) ||
    !isRecord(rawDefinition.trigger) ||
    typeof rawDefinition.trigger.id !== 'string' ||
    !Array.isArray(rawDefinition.nodes) ||
    !Array.isArray(rawDefinition.edges)
  ) {
    return {
      ok: false,
      dryRun: true,
      executedExternalWrites: 0,
      nodeId,
      status: 'failed',
      durationMs: Math.max(0, Date.now() - startedAt),
      usedPinData: false,
      error: 'Invalid flow definition',
      inferredFields: [],
      upstreamStepsExecuted: 0,
    };
  }
  const topNodes = rawDefinition.nodes.filter(
    (entry): entry is Node => isRecord(entry) && typeof entry.id === 'string' && typeof entry.type === 'string',
  );
  const topEdges = rawDefinition.edges.filter(
    (entry): entry is Edge =>
      isRecord(entry) && typeof entry.from === 'string' && typeof entry.to === 'string' && typeof entry.port === 'string',
  );
  const located = findNodeWithInlineScope(topNodes, nodeId);
  if (!located) {
    return {
      ok: false,
      dryRun: true,
      executedExternalWrites: 0,
      nodeId,
      status: 'failed',
      durationMs: Math.max(0, Date.now() - startedAt),
      usedPinData: false,
      error: `Node "${nodeId}" not found in flow`,
      inferredFields: [],
      upstreamStepsExecuted: 0,
    };
  }
  const { targetNode, scopeChain } = located;

  const ignoreTargetPin = options.ignoreTargetPin !== false;
  let effectiveDefinition: unknown = rawDefinition;
  let effectivePinData = options.pinData ? { ...options.pinData } : undefined;
  if (ignoreTargetPin) {
    if (effectivePinData && Object.hasOwn(effectivePinData, nodeId)) {
      delete effectivePinData[nodeId];
    }
    if (isRecord(rawDefinition.pinData) && Object.hasOwn(rawDefinition.pinData, nodeId)) {
      const strippedPins = { ...rawDefinition.pinData };
      delete strippedPins[nodeId];
      const clonedDef = { ...rawDefinition };
      if (Object.keys(strippedPins).length > 0) clonedDef.pinData = strippedPins;
      else delete clonedDef.pinData;
      effectiveDefinition = clonedDef;
    }
  }

  const restrictToAncestorsByEntry = buildAncestorRestrictionMap(
    rawDefinition.trigger.id,
    topNodes,
    topEdges,
    nodeId,
    scopeChain,
  );

  const sim = await simulateFlowDryRun(effectiveDefinition, {
    ...options,
    ...(effectivePinData !== undefined ? { pinData: effectivePinData } : {}),
    stopAfterNodeId: nodeId,
    restrictToAncestorsByEntry,
  });
  const durationMs = Math.max(0, Date.now() - startedAt);
  const matchedIdx = sim.steps.findIndex(step => step.nodeId === nodeId);
  const matched = matchedIdx >= 0 ? sim.steps[matchedIdx] : undefined;
  if (!matched) {
    return {
      ok: false,
      dryRun: true,
      executedExternalWrites: 0,
      nodeId,
      type: targetNode.type,
      status: sim.error ? 'failed' : 'not_reached',
      durationMs,
      usedPinData: false,
      error: sim.error ?? `Step "${nodeId}" was not reached along the active path for the current trigger or pinned fixtures.`,
      inferredFields: [],
      upstreamStepsExecuted: sim.steps.length,
    };
  }
  return {
    ok: matched.status === 'succeeded',
    dryRun: true,
    executedExternalWrites: 0,
    nodeId: matched.nodeId,
    type: matched.type,
    status: matched.status,
    durationMs,
    usedPinData: matched.usedPinData,
    ...(matched.skippedWrite ? { skippedWrite: true } : {}),
    ...(matched.output !== undefined ? { output: matched.output } : {}),
    ...(matched.error ? { error: matched.error } : {}),
    inferredFields: matched.output !== undefined ? inferOutputFields(matched.output) : [],
    upstreamStepsExecuted: matchedIdx,
  };
}
