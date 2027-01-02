import { canonicalizeJson } from './canonical-json.js';
import {
  exactDecimalAdd,
  exactDecimalDiv,
  exactDecimalMul,
  exactDecimalParseFloat,
  exactDecimalRound,
  exactDecimalSub,
} from './exact-decimal.js';

export const KERNEL_MAX_EXPR_LEN = 2048;
export const KERNEL_MAX_EXPR_DEPTH = 32;
export const KERNEL_MAX_EXPR_NODES = 128;
export const KERNEL_CANONICAL_MAX_BYTES = 16 * 1024 * 1024;
export const KERNEL_MAX_FILTER_DEPTH = 10;
export const KERNEL_MAX_FILTER_NODES = 64;
export const KERNEL_MAX_PATH_SEGMENTS = 8;
export const KERNEL_MAX_PATH_LEN = 256;

export const KERNEL_EXPR_FUNCTIONS = [
  'concat',
  'coalesce',
  'len',
  'lower',
  'upper',
  'str',
  'int',
  'trim',
  'split',
  'join',
  'replace',
  'slice',
  'contains',
  'starts_with',
  'ends_with',
  'at',
  'add',
  'sub',
  'mul',
  'div',
  'round',
  'parse_float',
  'json_stringify',
] as const;

type UnaryFn = 'len' | 'lower' | 'upper' | 'str' | 'int';

export type KernelCallFn =
  | 'trim'
  | 'split'
  | 'join'
  | 'replace'
  | 'slice'
  | 'contains'
  | 'starts_with'
  | 'ends_with'
  | 'at'
  | 'add'
  | 'sub'
  | 'mul'
  | 'div'
  | 'round'
  | 'parse_float'
  | 'json_stringify';

const KERNEL_CALL_ARITY: Readonly<Record<KernelCallFn, readonly [min: number, max: number]>> = {
  trim: [1, 1],
  split: [2, 2],
  join: [2, 2],
  replace: [3, 3],
  slice: [2, 3],
  contains: [2, 2],
  starts_with: [2, 2],
  ends_with: [2, 2],
  at: [2, 2],
  add: [2, 2],
  sub: [2, 2],
  mul: [2, 2],
  div: [2, 2],
  round: [1, 2],
  parse_float: [1, 1],
  json_stringify: [1, 1],
};

export type KernelExprTerm =
  | { readonly kind: 'literal'; readonly value: unknown; readonly rawNumber?: string }
  | { readonly kind: 'path'; readonly segments: readonly string[] }
  | { readonly kind: 'concat'; readonly args: readonly KernelExprTerm[] }
  | { readonly kind: 'coalesce'; readonly args: readonly KernelExprTerm[] }
  | { readonly kind: 'unary'; readonly fn: UnaryFn; readonly arg: KernelExprTerm }
  | { readonly kind: 'call'; readonly fn: KernelCallFn; readonly args: readonly KernelExprTerm[] };

type Term = KernelExprTerm;

export interface KernelStepRef {
  readonly stepId: string;
  readonly isOutput: boolean;
  readonly inCoalesce: boolean;
}

export interface ParsedKernelExpr {
  readonly root: Term;
  readonly paths: readonly (readonly string[])[];
  readonly stepRefs: readonly KernelStepRef[];
}

export const MAX_EXPR_CACHE_ENTRIES = 1024;

export interface KernelExprCacheStats {
  readonly size: number;
  readonly maxSize: number;
  readonly hits: number;
  readonly misses: number;
}

const exprParseCache = new Map<string, ParsedKernelExpr>();
let exprCacheHits = 0;
let exprCacheMisses = 0;

export function getKernelExprCacheStats(): KernelExprCacheStats {
  return {
    size: exprParseCache.size,
    maxSize: MAX_EXPR_CACHE_ENTRIES,
    hits: exprCacheHits,
    misses: exprCacheMisses,
  };
}

export function clearKernelExprCache(): void {
  exprParseCache.clear();
  exprCacheHits = 0;
  exprCacheMisses = 0;
}

function freezeKernelTerm(term: KernelExprTerm): KernelExprTerm {
  switch (term.kind) {
    case 'literal':
      return Object.freeze(term);
    case 'path':
      Object.freeze(term.segments);
      return Object.freeze(term);
    case 'concat':
    case 'coalesce':
    case 'call':
      for (const arg of term.args) freezeKernelTerm(arg);
      Object.freeze(term.args);
      return Object.freeze(term);
    case 'unary':
      freezeKernelTerm(term.arg);
      return Object.freeze(term);
  }
}

function freezeParsedKernelExpr(parsed: ParsedKernelExpr): ParsedKernelExpr {
  freezeKernelTerm(parsed.root);
  for (const path of parsed.paths) Object.freeze(path);
  Object.freeze(parsed.paths);
  for (const ref of parsed.stepRefs) Object.freeze(ref);
  Object.freeze(parsed.stepRefs);
  return Object.freeze(parsed);
}

const TEXT_ENCODER = new TextEncoder();
const MAX_SAFE_UTF16_LEN_FOR_CANONICAL_BYTES = Math.floor(KERNEL_CANONICAL_MAX_BYTES / 3);

function utf8ByteLength(text: string): number {
  return TEXT_ENCODER.encode(text).byteLength;
}

function exceedsCanonicalByteLimit(text: string): boolean {
  if (text.length <= MAX_SAFE_UTF16_LEN_FOR_CANONICAL_BYTES) return false;
  return utf8ByteLength(text) > KERNEL_CANONICAL_MAX_BYTES;
}

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const ID_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

export function isValidKernelSegment(segment: string): boolean {
  return segment.length > 0 && segment.length <= 64 && !FORBIDDEN_SEGMENTS.has(segment) && SEGMENT_RE.test(segment);
}

export function isValidKernelPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > KERNEL_MAX_PATH_LEN) return false;
  const parts = path.split('.');
  return parts.length <= KERNEL_MAX_PATH_SEGMENTS && parts.every(isValidKernelSegment);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseKernelExprUncached(input: string): ParsedKernelExpr {
  if (typeof input !== 'string') throw new Error('invalid expression: expected string');
  if (input.length > KERNEL_MAX_EXPR_LEN) {
    let charCount = 0;
    for (const _ch of input) {
      if (++charCount > KERNEL_MAX_EXPR_LEN) throw new Error('expression exceeds the length limit');
    }
  }

  let rest = input;
  let nodes = 0;
  const paths: string[][] = [];

  const consume = (ch: string): boolean => {
    const trimmed = rest.trimStart();
    if (trimmed.startsWith(ch)) {
      rest = trimmed.slice(ch.length);
      return true;
    }
    return false;
  };

  const parseString = (quote: string): Term => {
    let out = '';
    let i = 1;
    while (i < rest.length) {
      const ch = rest[i]!;
      if (ch === quote) {
        rest = rest.slice(i + 1);
        return { kind: 'literal', value: out };
      }
      if (ch === '\\') {
        const next = rest[i + 1];
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else if (next === '\\' || next === '\'' || next === '"') out += next;
        else throw new Error('invalid expression: invalid escape');
        i += 2;
      } else {
        out += ch;
        i += 1;
      }
    }
    throw new Error('invalid expression: unterminated string');
  };

  const parseNumber = (token: string): number => {
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token)) {
      throw new Error('invalid expression: invalid number');
    }
    const parsed = Number(token);
    if (!Number.isFinite(parsed)) throw new Error('invalid expression: invalid number');
    if (!token.includes('.') && !token.includes('e') && !token.includes('E') && token !== '-0') {
      const big = BigInt(token);
      if (big < -9223372036854775808n || big > 18446744073709551615n) {
        throw new Error('invalid expression: integer out of range');
      }
    }
    return parsed;
  };

  const parsePath = (token: string): Term => {
    const parts = token.split('.');
    if (!parts.every(isValidKernelSegment)) {
      throw new Error('invalid expression: invalid or blocked path segment');
    }
    if (parts[0] === 'trigger') {
      paths.push(parts);
      return { kind: 'path', segments: parts };
    }
    if (parts[0] === 'steps' && parts.length >= 2 && ID_RE.test(parts[1]!)) {
      paths.push(parts);
      return { kind: 'path', segments: parts };
    }
    if (parts[0] === 'vars' && parts.length >= 2) {
      paths.push(parts);
      return { kind: 'path', segments: parts };
    }
    if (parts[0] === 'loop' && ((parts[1] === 'item' && parts.length >= 2) || (parts[1] === 'index' && parts.length === 2))) {
      paths.push(parts);
      return { kind: 'path', segments: parts };
    }
    throw new Error('invalid expression: unknown or incomplete scope');
  };

  const parseTerm = (depth: number): Term => {
    if (depth > KERNEL_MAX_EXPR_DEPTH) throw new Error('expression exceeds the depth limit');
    if (++nodes > KERNEL_MAX_EXPR_NODES) throw new Error('expression exceeds the node count limit');
    rest = rest.trimStart();
    if (!rest.length) throw new Error('invalid expression: expected a value');
    const first = rest[0]!;
    if (first === '\'' || first === '"') return parseString(first);

    let end = rest.length;
    for (let i = 0; i < rest.length; i++) {
      const ch = rest[i]!;
      if (/\s/.test(ch) || ch === '(' || ch === ')' || ch === ',') {
        end = i;
        break;
      }
    }
    const token = rest.slice(0, end);
    rest = rest.slice(end);
    if (!token.length) throw new Error('invalid expression: expected a value');

    if (consume('(')) {
      const firstArg = parseTerm(depth + 1);
      let term: Term;
      if (token === 'concat' || token === 'coalesce') {
        const args = [firstArg];
        while (consume(',')) {
          args.push(parseTerm(depth + 1));
        }
        term = { kind: token, args };
      } else if (token === 'len' || token === 'lower' || token === 'upper' || token === 'str' || token === 'int') {
        term = { kind: 'unary', fn: token, arg: firstArg };
      } else if (Object.hasOwn(KERNEL_CALL_ARITY, token)) {
        const fn = token as KernelCallFn;
        const [minArgs, maxArgs] = KERNEL_CALL_ARITY[fn];
        const args = [firstArg];
        while (consume(',')) {
          args.push(parseTerm(depth + 1));
        }
        if (args.length < minArgs || args.length > maxArgs) {
          throw new Error(`invalid expression: wrong argument count for ${fn}`);
        }
        term = { kind: 'call', fn, args };
      } else {
        throw new Error('invalid expression: unknown function');
      }
      if (!consume(')')) throw new Error('invalid expression: expected closing parenthesis');
      return term;
    }

    if (token === 'true') return { kind: 'literal', value: true };
    if (token === 'false') return { kind: 'literal', value: false };
    if (token === 'null') return { kind: 'literal', value: null };
    if (token[0] === '-' || (token[0]! >= '0' && token[0]! <= '9')) {
      const num = parseNumber(token);
      const isIntLiteral = !token.includes('.') && !token.includes('e') && !token.includes('E') && token !== '-0';
      return { kind: 'literal', value: num, ...(isIntLiteral ? { rawNumber: token } : {}) };
    }
    return parsePath(token);
  };

  const root = parseTerm(1);
  if (rest.trim().length > 0) throw new Error('invalid expression: unexpected trailing input');
  const stepRefs: KernelStepRef[] = [];
  const collectStepRefs = (term: Term, inCoalesce: boolean): void => {
    switch (term.kind) {
      case 'path':
        if (term.segments[0] === 'steps' && term.segments.length >= 2) {
          stepRefs.push({
            stepId: term.segments[1]!,
            isOutput: term.segments[2] === 'output',
            inCoalesce,
          });
        }
        return;
      case 'coalesce':
        for (const arg of term.args) collectStepRefs(arg, true);
        return;
      case 'concat':
        for (const arg of term.args) collectStepRefs(arg, false);
        return;
      case 'unary':
        collectStepRefs(term.arg, false);
        return;
      case 'call':
        for (const arg of term.args) collectStepRefs(arg, false);
        return;
      case 'literal':
        return;
    }
  };
  collectStepRefs(root, false);
  return { root, paths, stepRefs };
}

export function parseKernelExpr(input: string): ParsedKernelExpr {
  if (typeof input !== 'string') throw new Error('invalid expression: expected string');
  const cached = exprParseCache.get(input);
  if (cached !== undefined) {
    exprCacheHits += 1;
    exprParseCache.delete(input);
    exprParseCache.set(input, cached);
    return cached;
  }
  exprCacheMisses += 1;
  const parsed = freezeParsedKernelExpr(parseKernelExprUncached(input));
  if (exprParseCache.size >= MAX_EXPR_CACHE_ENTRIES) {
    const oldestKey = exprParseCache.keys().next().value;
    if (oldestKey !== undefined) exprParseCache.delete(oldestKey);
  }
  exprParseCache.set(input, parsed);
  return parsed;
}

function kernelLookup(context: unknown, segments: readonly string[]): unknown {
  let current: unknown = context;
  for (const key of segments) {
    if (!isObjectRecord(current) || !Object.hasOwn(current, key)) return null;
    const desc = Object.getOwnPropertyDescriptor(current, key);
    if (!desc || !('value' in desc)) return null;
    current = desc.value;
    if (current === undefined) return null;
  }
  return current === undefined ? null : current;
}

function assertCanonicalSafeNumbers(value: unknown, depth = 0): void {
  if (depth > 64) throw new Error('JSON exceeds structural limits');
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER || Object.is(value, -0)) {
      throw new Error('invalid argument: value cannot be represented as canonical JSON');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertCanonicalSafeNumbers(item, depth + 1);
    return;
  }
  if (isObjectRecord(value)) {
    for (const val of Object.values(value)) assertCanonicalSafeNumbers(val, depth + 1);
  }
}

function kernelStringify(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    if (exceedsCanonicalByteLimit(value)) {
      throw new Error('expression exceeds the string output limit');
    }
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('invalid argument: value cannot be represented as canonical JSON');
    if (value === 0) return '0';
    if (Math.abs(value) > Number.MAX_SAFE_INTEGER) return String(value);
  }
  assertCanonicalSafeNumbers(value);
  const encoded = canonicalizeJson(value);
  if (exceedsCanonicalByteLimit(encoded)) {
    throw new Error('expression exceeds the string output limit');
  }
  return encoded;
}

const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;

function kernelIntegerBigInt(value: unknown, rawInt?: string): bigint {
  if (rawInt !== undefined) {
    const bi = BigInt(rawInt);
    if (bi >= I64_MIN && bi <= I64_MAX) return bi;
    throw new Error('invalid argument: int requires a whole number in i64 range or a boolean');
  }
  if (typeof value === 'boolean') return value ? 1n : 0n;
  if (typeof value === 'number') {
    if (
      Number.isFinite(value) &&
      Math.trunc(value) === value &&
      value >= -9223372036854775808 &&
      value < 9223372036854775808
    ) {
      return BigInt(Object.is(value, -0) ? 0 : value);
    }
    throw new Error('invalid argument: int requires a whole number in i64 range or a boolean');
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const dot = trimmed.indexOf('.');
    const whole = dot >= 0 && trimmed.slice(dot + 1).length > 0 && /^0+$/.test(trimmed.slice(dot + 1))
      ? trimmed.slice(0, dot)
      : trimmed;
    if (/^[+-]?\d+$/.test(whole)) {
      const bi = BigInt(whole);
      if (bi >= I64_MIN && bi <= I64_MAX) return bi;
    }
  }
  throw new Error('invalid argument: int requires a whole number in i64 range or a boolean');
}

interface RawEvalResult {
  readonly value: unknown;
  readonly rawInt?: string;
}

function evalTermRaw(term: Term, ctx: unknown): RawEvalResult {
  switch (term.kind) {
    case 'literal':
      return term.rawNumber !== undefined
        ? { value: term.value, rawInt: term.rawNumber }
        : { value: term.value };
    case 'path':
      return { value: kernelLookup(ctx, term.segments) };
    case 'coalesce': {
      for (const arg of term.args) {
        const res = evalTermRaw(arg, ctx);
        if (res.value !== null && res.value !== undefined) return res;
      }
      return { value: null };
    }
    case 'concat': {
      let out = '';
      let outBytes = 0;
      let exactTracking = false;
      for (const arg of term.args) {
        const res = evalTermRaw(arg, ctx);
        const piece = res.rawInt !== undefined ? res.rawInt : kernelStringify(res.value);
        if (!exactTracking) {
          const upper = outBytes + piece.length * 3;
          if (upper <= KERNEL_CANONICAL_MAX_BYTES) {
            out += piece;
            outBytes = upper;
            continue;
          }
          exactTracking = true;
          outBytes = utf8ByteLength(out);
        }
        const pieceBytes = utf8ByteLength(piece);
        if (pieceBytes > KERNEL_CANONICAL_MAX_BYTES - outBytes) {
          throw new Error('expression exceeds the string output limit');
        }
        out += piece;
        outBytes += pieceBytes;
      }
      return { value: out };
    }
    case 'unary': {
      const argRes = evalTermRaw(term.arg, ctx);
      switch (term.fn) {
        case 'str':
          return { value: argRes.rawInt !== undefined ? argRes.rawInt : kernelStringify(argRes.value) };
        case 'len':
          if (typeof argRes.value === 'string') return { value: [...argRes.value].length };
          if (Array.isArray(argRes.value)) return { value: argRes.value.length };
          if (isObjectRecord(argRes.value)) return { value: Object.keys(argRes.value).length };
          throw new Error('invalid argument: len requires a string, array or object');
        case 'lower':
          if (typeof argRes.value !== 'string') throw new Error('invalid argument: lower and upper require a string');
          return { value: argRes.value.toLowerCase() };
        case 'upper':
          if (typeof argRes.value !== 'string') throw new Error('invalid argument: lower and upper require a string');
          return { value: argRes.value.toUpperCase() };
        case 'int': {
          const bi = kernelIntegerBigInt(argRes.value, argRes.rawInt);
          return { value: Number(bi), rawInt: bi.toString() };
        }
      }
    }
    case 'call':
      return { value: evalKernelCall(term.fn, term.args.map(arg => evalTermRaw(arg, ctx))) };
  }
}

function requireFiniteNumber(res: RawEvalResult, fn: string): number {
  if (typeof res.value !== 'number' || !Number.isFinite(res.value)) {
    throw new Error(`invalid argument: ${fn} requires finite numbers`);
  }
  return res.value;
}

function requireSafeIntArg(res: RawEvalResult, fn: string): number {
  if (typeof res.value !== 'number' || !Number.isSafeInteger(res.value)) {
    throw new Error(`invalid argument: ${fn} requires an integer`);
  }
  return Object.is(res.value, -0) ? 0 : res.value;
}

function assertBoundedString(text: string): string {
  if (exceedsCanonicalByteLimit(text)) {
    throw new Error('expression exceeds the string output limit');
  }
  return text;
}

function evalKernelCall(fn: KernelCallFn, args: readonly RawEvalResult[]): unknown {
  switch (fn) {
    case 'trim': {
      const s = args[0]!.value;
      if (typeof s !== 'string') throw new Error('invalid argument: trim requires a string');
      return s.trim();
    }
    case 'split': {
      const s = args[0]!.value;
      const sep = args[1]!.value;
      if (typeof s !== 'string' || typeof sep !== 'string') {
        throw new Error('invalid argument: split requires string arguments');
      }
      return sep === '' ? [...s] : s.split(sep);
    }
    case 'join': {
      const arr = args[0]!.value;
      const sep = args[1]!.value;
      if (!Array.isArray(arr) || typeof sep !== 'string') {
        throw new Error('invalid argument: join requires an array and a string separator');
      }
      let out = '';
      let outBytes = 0;
      let exactTracking = false;
      let sepBytes = -1;
      for (let i = 0; i < arr.length; i++) {
        const piece = kernelStringify(arr[i]);
        if (!exactTracking) {
          const upper = outBytes + (piece.length + (i > 0 ? sep.length : 0)) * 3;
          if (upper <= KERNEL_CANONICAL_MAX_BYTES) {
            out += i > 0 ? sep + piece : piece;
            outBytes = upper;
            continue;
          }
          exactTracking = true;
          outBytes = utf8ByteLength(out);
          sepBytes = utf8ByteLength(sep);
        }
        if (sepBytes < 0) sepBytes = utf8ByteLength(sep);
        const pieceBytes = utf8ByteLength(piece);
        const delta = pieceBytes + (i > 0 ? sepBytes : 0);
        if (delta > KERNEL_CANONICAL_MAX_BYTES - outBytes) {
          throw new Error('expression exceeds the string output limit');
        }
        out += i > 0 ? sep + piece : piece;
        outBytes += delta;
      }
      return out;
    }
    case 'replace': {
      const s = args[0]!.value;
      const search = args[1]!.value;
      const replacement = args[2]!.value;
      if (typeof s !== 'string' || typeof search !== 'string' || typeof replacement !== 'string') {
        throw new Error('invalid argument: replace requires string arguments');
      }
      if (search === '') {
        const chars = [...s];
        const repBytes = utf8ByteLength(replacement);
        const estBytes = utf8ByteLength(s) + (chars.length + 1) * repBytes;
        if (estBytes > KERNEL_CANONICAL_MAX_BYTES) throw new Error('expression exceeds the string output limit');
        return replacement + chars.join(replacement) + replacement;
      }
      return assertBoundedString(s.split(search).join(replacement));
    }
    case 'slice': {
      const target = args[0]!.value;
      const start = requireSafeIntArg(args[1]!, 'slice');
      const end = args.length === 3 ? requireSafeIntArg(args[2]!, 'slice') : undefined;
      if (typeof target === 'string') {
        return [...target].slice(start, end).join('');
      }
      if (Array.isArray(target)) {
        return target.slice(start, end);
      }
      throw new Error('invalid argument: slice requires a string or array');
    }
    case 'contains': {
      const haystack = args[0]!.value;
      const needle = args[1]!.value;
      if (typeof haystack === 'string') {
        if (typeof needle !== 'string') throw new Error('invalid argument: contains on string requires a string needle');
        return haystack.includes(needle);
      }
      if (Array.isArray(haystack)) {
        const needleCanon = canonicalizeJson(needle);
        return haystack.some(item => {
          try { return canonicalizeJson(item) === needleCanon; } catch { return item === needle; }
        });
      }
      throw new Error('invalid argument: contains requires a string or array');
    }
    case 'starts_with': {
      const s = args[0]!.value;
      const prefix = args[1]!.value;
      if (typeof s !== 'string' || typeof prefix !== 'string') {
        throw new Error('invalid argument: starts_with requires string arguments');
      }
      return s.startsWith(prefix);
    }
    case 'ends_with': {
      const s = args[0]!.value;
      const suffix = args[1]!.value;
      if (typeof s !== 'string' || typeof suffix !== 'string') {
        throw new Error('invalid argument: ends_with requires string arguments');
      }
      return s.endsWith(suffix);
    }
    case 'at': {
      const collection = args[0]!.value;
      const idx = requireSafeIntArg(args[1]!, 'at');
      if (collection === null || collection === undefined) return null;
      if (Array.isArray(collection)) return collection.at(idx) ?? null;
      if (typeof collection === 'string') return [...collection].at(idx) ?? null;
      throw new Error('invalid argument: at requires an array or string');
    }
    case 'add':
      return exactDecimalAdd(requireFiniteNumber(args[0]!, 'add'), requireFiniteNumber(args[1]!, 'add'));
    case 'sub':
      return exactDecimalSub(requireFiniteNumber(args[0]!, 'sub'), requireFiniteNumber(args[1]!, 'sub'));
    case 'mul':
      return exactDecimalMul(requireFiniteNumber(args[0]!, 'mul'), requireFiniteNumber(args[1]!, 'mul'));
    case 'div':
      return exactDecimalDiv(requireFiniteNumber(args[0]!, 'div'), requireFiniteNumber(args[1]!, 'div'));
    case 'round': {
      const x = requireFiniteNumber(args[0]!, 'round');
      const digits = args.length === 2 ? requireSafeIntArg(args[1]!, 'round') : 0;
      return exactDecimalRound(x, digits);
    }
    case 'parse_float':
      return exactDecimalParseFloat(args[0]!.value);
    case 'json_stringify': {
      const raw = args[0]!.value;
      assertCanonicalSafeNumbers(raw);
      return assertBoundedString(canonicalizeJson(raw));
    }
  }
}

const SAFE_INT_MIN_BI = -9007199254740991n;
const SAFE_INT_MAX_BI = 9007199254740991n;

function evaluateParsedKernelExpr(parsed: ParsedKernelExpr, context: unknown): unknown {
  const res = evalTermRaw(parsed.root, context);
  if (res.rawInt !== undefined) {
    const bi = BigInt(res.rawInt);
    if (bi < SAFE_INT_MIN_BI || bi > SAFE_INT_MAX_BI) {
      throw new Error('INVALID_CANONICAL_NUMBER: Integer result exceeds safe canonical range');
    }
  }
  assertCanonicalSafeNumbers(res.value);
  return res.value;
}

export function evaluateKernelExpr(source: string, context: unknown): unknown {
  return evaluateParsedKernelExpr(parseKernelExpr(source), context);
}

export function evaluateKernelExprUncached(source: string, context: unknown): unknown {
  return evaluateParsedKernelExpr(parseKernelExprUncached(source), context);
}

function isKernelScalar(value: unknown): boolean {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.length <= 512;
  return false;
}

export function validateKernelFilter(raw: unknown): { ok: true } | { ok: false; error: string } {
  try {
    canonicalizeJson(raw);
  } catch {
    return { ok: false, error: 'invalid filter shape or operand type' };
  }

  let count = 0;
  const check = (node: unknown, depth: number): string | null => {
    if (depth > KERNEL_MAX_FILTER_DEPTH) return `filter exceeds maximum depth of ${KERNEL_MAX_FILTER_DEPTH}`;
    if (++count > KERNEL_MAX_FILTER_NODES) return `filter exceeds maximum of ${KERNEL_MAX_FILTER_NODES} nodes`;
    if (!isObjectRecord(node) || typeof node.op !== 'string') return 'invalid filter shape or operand type';
    const keys = Object.keys(node);
    if (keys.some(k => FORBIDDEN_SEGMENTS.has(k))) return 'invalid or blocked filter path';
    const onlyKeys = (allowed: readonly string[]) => keys.every(k => allowed.includes(k));

    switch (node.op) {
      case 'and':
      case 'or': {
        if (!onlyKeys(['op', 'children']) || !Array.isArray(node.children)) return 'invalid filter shape or operand type';
        if (node.children.length < 1 || node.children.length > 32) return 'expected 1 to 32 child filters';
        for (const child of node.children) {
          const err = check(child, depth + 1);
          if (err) return err;
        }
        return null;
      }
      case 'not': {
        if (!onlyKeys(['op', 'child'])) return 'invalid filter shape or operand type';
        return check(node.child, depth + 1);
      }
      case 'any':
      case 'all':
      case 'none': {
        if (!onlyKeys(['op', 'path', 'where'])) return 'invalid filter shape or operand type';
        if (!isValidKernelPath(node.path)) return 'invalid or blocked filter path';
        return check(node.where, depth + 1);
      }
      case 'eq':
      case 'neq': {
        if (!onlyKeys(['op', 'path', 'value']) || !Object.hasOwn(node, 'value')) return 'invalid filter shape or operand type';
        if (!isValidKernelPath(node.path)) return 'invalid or blocked filter path';
        if (!isKernelScalar(node.value)) return 'expected a scalar with at most 512 UTF-16 code units for strings';
        return null;
      }
      case 'in':
      case 'not_in': {
        if (!onlyKeys(['op', 'path', 'values']) || !Array.isArray(node.values)) return 'invalid filter shape or operand type';
        if (!isValidKernelPath(node.path)) return 'invalid or blocked filter path';
        if (node.values.length < 1 || node.values.length > 64) return 'expected 1 to 64 scalar choices';
        if (!node.values.every(isKernelScalar)) return 'expected a scalar with at most 512 UTF-16 code units for strings';
        return null;
      }
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        if (!onlyKeys(['op', 'path', 'value']) || typeof node.value !== 'number' || !Number.isFinite(node.value)) {
          return 'invalid filter shape or operand type';
        }
        if (!isValidKernelPath(node.path)) return 'invalid or blocked filter path';
        return null;
      }
      case 'contains':
      case 'starts_with':
      case 'ends_with': {
        if (!onlyKeys(['op', 'path', 'value', 'caseInsensitive']) || typeof node.value !== 'string') {
          return 'invalid filter shape or operand type';
        }
        if (node.caseInsensitive !== undefined && typeof node.caseInsensitive !== 'boolean') {
          return 'invalid filter shape or operand type';
        }
        if (node.value.length > 256) return 'filter text exceeds 256 UTF-16 code units';
        if (!isValidKernelPath(node.path)) return 'invalid or blocked filter path';
        return null;
      }
      case 'exists': {
        if (!onlyKeys(['op', 'path', 'value']) || typeof node.value !== 'boolean') {
          return 'invalid filter shape or operand type';
        }
        if (!isValidKernelPath(node.path)) return 'invalid or blocked filter path';
        return null;
      }
      default:
        return 'invalid filter shape or operand type';
    }
  };

  const err = check(raw, 1);
  return err ? { ok: false, error: err } : { ok: true };
}

function kernelEquals(actual: unknown, expected: unknown): boolean {
  if (typeof actual === 'number' && typeof expected === 'number') {
    return actual === expected;
  }
  return actual === expected;
}

export function evaluateKernelFilter(raw: unknown, context: unknown): boolean {
  const valid = validateKernelFilter(raw);
  if (!valid.ok) throw new Error(valid.error);

  const run = (node: Record<string, unknown>, ctx: unknown): boolean => {
    const op = String(node.op);
    if (op === 'and') return (node.children as Record<string, unknown>[]).every(child => run(child, ctx));
    if (op === 'or') return (node.children as Record<string, unknown>[]).some(child => run(child, ctx));
    if (op === 'not') return !run(node.child as Record<string, unknown>, ctx);

    const actual = kernelLookup(ctx, String(node.path).split('.'));
    if (op === 'exists') return (actual === null) !== Boolean(node.value);
    if (op === 'eq') return kernelEquals(actual, node.value);
    if (op === 'neq') return !kernelEquals(actual, node.value);
    if (op === 'in') return (node.values as unknown[]).some(v => kernelEquals(actual, v));
    if (op === 'not_in') return !(node.values as unknown[]).some(v => kernelEquals(actual, v));
    if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
      if (typeof actual !== 'number' || typeof node.value !== 'number') return false;
      if (op === 'gt') return actual > node.value;
      if (op === 'gte') return actual >= node.value;
      if (op === 'lt') return actual < node.value;
      return actual <= node.value;
    }
    if (op === 'contains' || op === 'starts_with' || op === 'ends_with') {
      const fold = node.caseInsensitive === true;
      const needle = fold ? String(node.value).toLowerCase() : String(node.value);
      if (typeof actual === 'string') {
        const hay = fold ? actual.toLowerCase() : actual;
        if (op === 'contains') return hay.includes(needle);
        if (op === 'starts_with') return hay.startsWith(needle);
        return hay.endsWith(needle);
      }
      if (op === 'contains' && Array.isArray(actual)) {
        return actual.some(item => typeof item === 'string' && (fold ? item.toLowerCase() : item) === needle);
      }
      return false;
    }
    if (op === 'any' || op === 'all' || op === 'none') {
      if (!Array.isArray(actual)) return false;
      const predicate = node.where as Record<string, unknown>;
      if (op === 'any') return actual.some(item => run(predicate, item));
      if (op === 'all') return actual.every(item => run(predicate, item));
      return !actual.some(item => run(predicate, item));
    }
    return false;
  };

  return run(raw as Record<string, unknown>, context);
}

interface RuntimeIdentityEval {
  readonly value: unknown;
  readonly hasDynamic: boolean;
  readonly allDynamicResolved: boolean;
  readonly hasLocalLoop: boolean;
  readonly usedSyntheticStub: boolean;
}

function valueHasRuntimeIdentity(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.length > 0;
  if (isObjectRecord(value)) return Object.keys(value).length > 0;
  return false;
}

function evalTermRuntimeIdentity(
  term: Term,
  context: unknown,
  syntheticStepIds?: ReadonlySet<string>,
): RuntimeIdentityEval | null {
  switch (term.kind) {
    case 'literal':
      return {
        value: term.value,
        hasDynamic: false,
        allDynamicResolved: true,
        hasLocalLoop: false,
        usedSyntheticStub: false,
      };
    case 'path': {
      const value = kernelLookup(context, term.segments);
      const root = term.segments[0];
      const stepId = root === 'steps' && typeof term.segments[1] === 'string' ? term.segments[1] : null;
      const isSyntheticStub =
        (value === undefined || value === null) &&
        stepId !== null &&
        term.segments[2] === 'output' &&
        Boolean(syntheticStepIds?.has(stepId));
      const effectiveValue = isSyntheticStub ? `__dry_run_${stepId}__` : value;
      const valOk = valueHasRuntimeIdentity(effectiveValue);
      const isDynamic = root === 'trigger' || root === 'loop' || root === 'steps';
      const isLoop = root === 'loop';
      return {
        value: effectiveValue,
        hasDynamic: isDynamic,
        allDynamicResolved: !isDynamic || valOk,
        hasLocalLoop: isLoop && valOk,
        usedSyntheticStub: isSyntheticStub,
      };
    }
    case 'coalesce': {
      for (const arg of term.args) {
        const branch = evalTermRuntimeIdentity(arg, context, syntheticStepIds);
        if (!branch) return null;
        if (branch.value !== null && branch.value !== undefined) return branch;
      }
      return {
        value: null,
        hasDynamic: true,
        allDynamicResolved: false,
        hasLocalLoop: false,
        usedSyntheticStub: false,
      };
    }
    case 'concat': {
      let out = '';
      let outBytes = 0;
      let exactTracking = false;
      let hasDynamic = false;
      let allDynamicResolved = true;
      let hasLocalLoop = false;
      let usedSyntheticStub = false;
      for (const arg of term.args) {
        const part = evalTermRuntimeIdentity(arg, context, syntheticStepIds);
        if (!part) return null;
        let piece: string;
        try {
          piece = kernelStringify(part.value);
        } catch {
          return null;
        }
        if (!exactTracking) {
          const upper = outBytes + piece.length * 3;
          if (upper <= KERNEL_CANONICAL_MAX_BYTES) {
            out += piece;
            outBytes = upper;
          } else {
            exactTracking = true;
            outBytes = utf8ByteLength(out);
            const pieceBytes = utf8ByteLength(piece);
            if (pieceBytes > KERNEL_CANONICAL_MAX_BYTES - outBytes) return null;
            out += piece;
            outBytes += pieceBytes;
          }
        } else {
          const pieceBytes = utf8ByteLength(piece);
          if (pieceBytes > KERNEL_CANONICAL_MAX_BYTES - outBytes) return null;
          out += piece;
          outBytes += pieceBytes;
        }
        hasDynamic = hasDynamic || part.hasDynamic;
        allDynamicResolved = allDynamicResolved && part.allDynamicResolved;
        hasLocalLoop = hasLocalLoop || part.hasLocalLoop;
        usedSyntheticStub = usedSyntheticStub || part.usedSyntheticStub;
      }
      return { value: out, hasDynamic, allDynamicResolved, hasLocalLoop, usedSyntheticStub };
    }
    case 'unary': {
      const child = evalTermRuntimeIdentity(term.arg, context, syntheticStepIds);
      if (!child) return null;
      let value: unknown;
      try {
        switch (term.fn) {
          case 'str':
            value = kernelStringify(child.value);
            break;
          case 'lower':
            if (typeof child.value !== 'string') return null;
            value = child.value.toLowerCase();
            break;
          case 'upper':
            if (typeof child.value !== 'string') return null;
            value = child.value.toUpperCase();
            break;
          case 'len':
            if (typeof child.value === 'string') value = [...child.value].length;
            else if (Array.isArray(child.value)) value = child.value.length;
            else if (isObjectRecord(child.value)) value = Object.keys(child.value).length;
            else return null;
            break;
          case 'int':
            if (typeof child.value === 'number' && Number.isInteger(child.value)) {
              value = child.value;
            } else if (typeof child.value === 'string' && /^-?\d+$/.test(child.value.trim())) {
              const parsed = Number(child.value.trim());
              if (!Number.isSafeInteger(parsed)) return null;
              value = parsed;
            } else {
              return null;
            }
            break;
        }
      } catch {
        return null;
      }
      if (term.fn === 'len' || term.fn === 'int') {
        return {
          value,
          hasDynamic: false,
          allDynamicResolved: true,
          hasLocalLoop: false,
          usedSyntheticStub: false,
        };
      }
      const keepsIdentity = valueHasRuntimeIdentity(value);
      return {
        value,
        hasDynamic: child.hasDynamic,
        allDynamicResolved: child.allDynamicResolved && (!child.hasDynamic || keepsIdentity),
        hasLocalLoop: child.hasLocalLoop && keepsIdentity,
        usedSyntheticStub: child.usedSyntheticStub,
      };
    }
    case 'call': {
      const children: RuntimeIdentityEval[] = [];
      for (const arg of term.args) {
        const evaluated = evalTermRuntimeIdentity(arg, context, syntheticStepIds);
        if (!evaluated) return null;
        children.push(evaluated);
      }
      let value: unknown;
      try {
        value = evalKernelCall(term.fn, children.map(c => ({ value: c.value })));
      } catch {
        return null;
      }
      const identityPreserving = term.fn === 'trim' || term.fn === 'json_stringify';
      if (!identityPreserving) {
        const anyUnresolved = children.some(c => c.hasDynamic && !c.allDynamicResolved);
        return {
          value,
          hasDynamic: anyUnresolved,
          allDynamicResolved: !anyUnresolved,
          hasLocalLoop: false,
          usedSyntheticStub: false,
        };
      }
      const keepsIdentity = valueHasRuntimeIdentity(value);
      const hasDynamic = children.some(c => c.hasDynamic);
      const allDynamicResolved = children.every(c => c.allDynamicResolved) && (!hasDynamic || keepsIdentity);
      const hasLocalLoop = children.some(c => c.hasLocalLoop) && keepsIdentity;
      const usedSyntheticStub = children.some(c => c.usedSyntheticStub);
      return { value, hasDynamic, allDynamicResolved, hasLocalLoop, usedSyntheticStub };
    }
  }
}

export function hasResolvedDynamicIdentity(
  source: string,
  context: unknown,
  inLocalLoop = false,
  syntheticStepIds?: ReadonlySet<string>,
  requireSyntheticStub = false,
): boolean {
  let parsed: ParsedKernelExpr;
  try {
    parsed = parseKernelExpr(source);
  } catch {
    return false;
  }
  const identity = evalTermRuntimeIdentity(parsed.root, context, syntheticStepIds);
  if (!identity) return false;
  if (!identity.hasDynamic || !identity.allDynamicResolved) return false;
  if (inLocalLoop && !identity.hasLocalLoop) return false;
  if (requireSyntheticStub) {
    if (!identity.usedSyntheticStub) return false;
    if (typeof identity.value !== 'string' || identity.value.trim().length === 0) return false;
  }
  return true;
}
