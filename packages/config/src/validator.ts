import { z } from 'zod';
import { ALLOWED_SECRET_PREFIXES, isValidSecretRef, scanRawSecrets } from './secret-scanner.js';
import { canonicalizeJson } from './canonical-json.js';
import { validateFilterAst } from './filter.js';
import { parseKernelExpr } from './kernel-expr.js';

export interface FlowValidationFinding { readonly rule: string; readonly severity: 'error' | 'warning'; readonly path: string; readonly message: string }
export interface FlowValidationResult { readonly ok: boolean; readonly findings: readonly FlowValidationFinding[] }
export interface FlowValidatorPort { validateFlow(definition: unknown): FlowValidationResult }
const id = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);
const slug = z.string().regex(/^[a-z][a-z0-9-]{1,62}$/);
const triggerTypes = ['connections_event', 'webhook', 'schedule', 'manual', 'subflow', 'mcp_tool', 'poll', 'form', 'chat'] as const;
const nodeTypes = ['branch', 'switch', 'connect_tool', 'query', 'refresh_entity', 'approval', 'wait', 'hold_until', 'transform', 'http_request', 'for_each', 'parallel', 'merge', 'subflow', 'code', 'agent', 'cli', 'respond_to_webhook', 'stop_and_error', 'noop', 'split_out', 'aggregate', 'sort', 'limit', 'dedupe', 'compare_datasets'] as const;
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
        if (!['concat', 'coalesce', 'len', 'lower', 'upper', 'str', 'int', 'length', 'string', 'number', 'contains', 'startsWith', 'endsWith'].includes(t)) throw new Error('Unknown function');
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
const utf8ByteLength = (s: string): number => new TextEncoder().encode(s).byteLength;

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

function hasForbiddenKeysRecursive(value: unknown, depth = 0): boolean {
  if (depth > 64) return true;
  if (Array.isArray(value)) return value.some(v => hasForbiddenKeysRecursive(v, depth + 1));
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'prototype' || k === 'constructor') return true;
      if (hasForbiddenKeysRecursive(v, depth + 1)) return true;
    }
  }
  return false;
}

const ALLOWED_FORM_SCHEMA_KEYS = new Set([
  'type', 'properties', 'required', 'items', 'additionalProperties', 'description', 'title',
  'enum', 'const', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems',
  'pattern', 'format', 'default', 'examples', '$schema',
]);
const ALLOWED_SCHEMA_TYPES = new Set(['null', 'boolean', 'object', 'array', 'number', 'integer', 'string']);
const ALLOWED_SCHEMA_FORMATS = new Set(['date-time', 'uuid', 'uri']);

function isBacktrackingSafePattern(pattern: string): boolean {
  if (!pattern || pattern.length > 256 || /\\[1-9]|\(\?(?:[=!]|<[=!])/.test(pattern)) return false;
  let inClass = false;
  let escaped = false;
  let unbounded = 0;
  const groups: Array<{ complex: boolean }> = [];
  let lastGroupComplex = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (escaped) { escaped = false; lastGroupComplex = false; continue; }
    if (c === '\\') { escaped = true; continue; }
    if (c === '[') { inClass = true; continue; }
    if (c === ']' && inClass) { inClass = false; continue; }
    if (inClass) continue;
    if (c === '(') { groups.push({ complex: false }); lastGroupComplex = false; if (pattern.slice(i, i + 3) === '(?:') i += 2; continue; }
    if (c === ')') { const g = groups.pop(); lastGroupComplex = g?.complex ?? true; if (g?.complex && groups.length) groups[groups.length - 1]!.complex = true; continue; }
    if (c === '|') { if (groups.length) groups[groups.length - 1]!.complex = true; lastGroupComplex = false; continue; }
    const braceMatch = c === '{' ? /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i)) : null;
    if (c === '*' || c === '+' || c === '?' || braceMatch) {
      if (lastGroupComplex) return false;
      if (groups.length) groups[groups.length - 1]!.complex = true;
      if (c === '*' || c === '+' || (braceMatch && braceMatch[0].includes(',') && !braceMatch[2])) {
        if (++unbounded > 1) return false;
      }
      if (braceMatch) i += braceMatch[0].length - 1;
      lastGroupComplex = false;
      continue;
    }
    lastGroupComplex = false;
  }
  return true;
}

function matchesStaticType(value: unknown, kind: string): boolean {
  switch (kind) {
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0);
    default: return false;
  }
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
    const len = [...value].length;
    if (typeof rec.minLength === 'number' && len < rec.minLength) return false;
    if (typeof rec.maxLength === 'number' && len > rec.maxLength) return false;
    return true;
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

function valueSatisfiesLeafConstraints(value: unknown, rec: Record<string, unknown>, typeList: string[] | null): boolean {
  if (typeList && !typeList.some(t => matchesStaticType(value, t))) return false;
  if (typeof value === 'number') {
    if (typeof rec.minimum === 'number' && value < rec.minimum) return false;
    if (typeof rec.maximum === 'number' && value > rec.maximum) return false;
  } else if (typeof value === 'string') {
    const len = [...value].length;
    if (typeof rec.minLength === 'number' && len < rec.minLength) return false;
    if (typeof rec.maxLength === 'number' && len > rec.maxLength) return false;
  } else if (Array.isArray(value)) {
    if (typeof rec.minItems === 'number' && value.length < rec.minItems) return false;
    if (typeof rec.maxItems === 'number' && value.length > rec.maxItems) return false;
  }
  return true;
}

function validFormInputSchema(schema: unknown, depth = 0): boolean {
  if (depth > 32 || !schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  const rec = schema as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor' || !ALLOWED_FORM_SCHEMA_KEYS.has(key)) return false;
  }
  if (depth === 0) {
    if (rec.type !== 'object') return false;
    const hasProps = Boolean(rec.properties && typeof rec.properties === 'object' && !Array.isArray(rec.properties) && Object.keys(rec.properties as Record<string, unknown>).length > 0);
    const closed = rec.additionalProperties === false;
    if (!hasProps && !closed) return false;
  }
  if (rec.type !== undefined) {
    const types = Array.isArray(rec.type) ? rec.type : [rec.type];
    if (!types.length || types.some(t => typeof t !== 'string' || !ALLOWED_SCHEMA_TYPES.has(t)) || new Set(types).size !== types.length) return false;
  }
  for (const k of ['description', 'title', 'format', '$schema']) {
    if (rec[k] !== undefined && typeof rec[k] !== 'string') return false;
  }
  if (rec.format !== undefined && !ALLOWED_SCHEMA_FORMATS.has(rec.format as string)) return false;
  if (rec.pattern !== undefined) {
    if (typeof rec.pattern !== 'string' || !isBacktrackingSafePattern(rec.pattern)) return false;
    try { new RegExp(rec.pattern, 'u'); } catch { return false; }
  }
  for (const k of ['minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (rec[k] !== undefined && (typeof rec[k] !== 'number' || !Number.isSafeInteger(rec[k]) || (rec[k] as number) < 0)) return false;
  }
  for (const k of ['minimum', 'maximum']) {
    if (rec[k] !== undefined && (typeof rec[k] !== 'number' || !Number.isSafeInteger(rec[k]))) return false;
  }
  for (const [lo, hi] of [['minimum', 'maximum'], ['minLength', 'maxLength'], ['minItems', 'maxItems']] as const) {
    if (typeof rec[lo] === 'number' && typeof rec[hi] === 'number' && (rec[lo] as number) > (rec[hi] as number)) return false;
  }
  const typeList = rec.type === undefined ? null : (Array.isArray(rec.type) ? rec.type : [rec.type]) as string[];
  if (rec.enum !== undefined) {
    if (!Array.isArray(rec.enum) || rec.enum.length === 0 || rec.enum.length > 100) return false;
    if (rec.enum.some(v => !valueSatisfiesLeafConstraints(v, rec, typeList))) return false;
  }
  if (Object.hasOwn(rec, 'const')) {
    if (!valueSatisfiesLeafConstraints(rec.const, rec, typeList)) return false;
    if (Array.isArray(rec.enum)) {
      const same = (a: unknown, b: unknown): boolean => {
        try { return canonicalizeJson(a) === canonicalizeJson(b); } catch { return Object.is(a, b); }
      };
      if (!rec.enum.some(v => same(v, rec.const))) return false;
    }
  }
  if (rec.required !== undefined) {
    if (!Array.isArray(rec.required) || rec.required.some(k => typeof k !== 'string' || k === '__proto__' || k === 'prototype' || k === 'constructor') || new Set(rec.required).size !== rec.required.length) return false;
    if (rec.additionalProperties === false) {
      const props = rec.properties && typeof rec.properties === 'object' && !Array.isArray(rec.properties) ? (rec.properties as Record<string, unknown>) : null;
      if (rec.required.some(k => !props || !Object.hasOwn(props, k as string))) return false;
    }
  }
  if (rec.properties !== undefined) {
    if (!rec.properties || typeof rec.properties !== 'object' || Array.isArray(rec.properties)) return false;
    for (const [k, v] of Object.entries(rec.properties as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'prototype' || k === 'constructor' || !validFormInputSchema(v, depth + 1)) return false;
    }
  }
  if (rec.items !== undefined && !validFormInputSchema(rec.items, depth + 1)) return false;
  if (rec.additionalProperties !== undefined && typeof rec.additionalProperties !== 'boolean' && !validFormInputSchema(rec.additionalProperties, depth + 1)) return false;
  return depth > 0 || !hasForbiddenKeysRecursive(schema, 0);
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
    if (minLen !== undefined && maxLen !== undefined && minLen > maxLen) return false;
    if (nonEmptyString && maxLen !== undefined && maxLen < 1) return false;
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
      const len = [...value].length;
      if (nonEmptyString && len < 1) return false;
      if (typeof rec.minLength === 'number' && len < rec.minLength) return false;
      if (typeof rec.maxLength === 'number' && len > rec.maxLength) return false;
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

export interface PureTsValidatorOptions {
  readonly strict?: boolean;
  readonly toolSchemas?: ReadonlyMap<string, ToolSchemaPinDescriptor>;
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

export class PureTsFlowValidator implements FlowValidatorPort {
  constructor(private readonly options: PureTsValidatorOptions = {}) {}

  validateFlow(definition: unknown, depth = 0): FlowValidationResult {
    const findings: FlowValidationFinding[] = [];
    const add = (rule: string, path: string, message: string, severity: 'error' | 'warning' = 'error'): void => { findings.push({ rule, severity, path, message }); };
    try { canonicalizeJson(definition); } catch (e) { add('R10_NO_RAW_SECRETS', '$', e instanceof Error ? e.message : 'Invalid JSON'); return { ok: false, findings }; }
    for (const f of scanRawSecrets(definition)) add('R10_NO_RAW_SECRETS', f.path, f.message);
    if (findings.length) return { ok: false, findings };
    const parsed = flowDefinitionSchema.safeParse(definition);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) add('R01_GRAPH_IDS_AND_PORTS', '$.' + issue.path.join('.'), issue.message);
      return { ok: false, findings };
    }
    const original = parsed.data;
    const expandedNodes = [...original.nodes];
    const expandedEdges = [...original.edges];
    const nodeSchema = z.object({ id, type: z.enum(nodeTypes) }).passthrough();
    const edgeSchema = z.object({ from: id, port: z.string().min(1).max(64), to: id }).strict();
    const expandBody = (node: typeof original.nodes[number], path: string): void => {
      if (node.type !== 'for_each' || node.body === undefined) return;
      let children: unknown[]; let rawEdges: unknown[]; let entry: unknown;
      if (Array.isArray(node.body)) {
        children = node.body; rawEdges = []; entry = (children[0] as { id?: unknown } | undefined)?.id;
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
        }
        entry = body.entry === undefined ? (children[0] as { id?: unknown } | undefined)?.id : body.entry;
      } else { add('R01_GRAPH_IDS_AND_PORTS', path, 'Invalid inline loop body'); return; }
      const childrenParsed = children.map((child, i) => {
        const parsedChild = nodeSchema.safeParse(child);
        if (!parsedChild.success) { add('R01_GRAPH_IDS_AND_PORTS', `${path}.nodes.${i}`, 'Invalid inline node'); return null; }
        return parsedChild.data;
      });
      if (children.length && (typeof entry !== 'string' || !childrenParsed.some(child => child?.id === entry))) add('R01_GRAPH_IDS_AND_PORTS', path, 'Invalid inline entry');
      else if (typeof entry === 'string') expandedEdges.push({ from: node.id, port: 'item', to: entry });
      for (const [i, edge] of rawEdges.entries()) {
        const parsedEdge = edgeSchema.safeParse(edge);
        if (!parsedEdge.success) add('R01_GRAPH_IDS_AND_PORTS', `${path}.edges.${i}`, 'Invalid inline edge');
        else if (!childrenParsed.some(child => child?.id === parsedEdge.data.from) || !childrenParsed.some(child => child?.id === parsedEdge.data.to)) add('R01_GRAPH_IDS_AND_PORTS', `${path}.edges.${i}`, 'Edge endpoint outside inline body');
        else expandedEdges.push(parsedEdge.data);
      }
      for (const [i, child] of childrenParsed.entries()) if (child) { expandedNodes.push(child); expandBody(child, `${path}.nodes.${i}.body`); }
    };
    for (const [i, node] of original.nodes.entries()) expandBody(node, `$.nodes.${i}.body`);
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
          if (typeof src.tool === 'string' && this.options.toolSchemas) {
            const desc = this.options.toolSchemas.get(src.tool);
            if (!desc) {
              add('UNKNOWN_TOOL', '$.trigger.source.tool', 'Connect poll source must reference a known trusted read-only tool.');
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
            }
          }
          if (src.cursorQueryParam !== undefined && (typeof src.cursorQueryParam !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(src.cursorQueryParam))) {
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
            (typeof src.cursorQueryParam !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(src.cursorQueryParam))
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
      if (trig.inputSchema !== undefined && !validFormInputSchema(trig.inputSchema, 0)) {
        add('INVALID_FORM_TRIGGER', '$.trigger.inputSchema', 'Form inputSchema must be a valid constrained JSON object schema.');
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
      if (n.type === 'for_each' && n.body !== undefined) { const { body: _body, ...rest } = n; inspect(rest, path, n.id, inLoop); }
      else if (n.type === 'subflow' && n.definition !== undefined) {
        const { definition: childDef, ...rest } = n;
        inspect(rest, path, n.id, inLoop);
        if (depth >= MAX_SUBFLOW_DEPTH) {
          add('SUBFLOW_DEPTH', `${path}.definition`, 'Embedded subflow nesting limit exceeded');
        } else {
          const childResult = this.validateFlow(childDef, depth + 1);
          for (const f of childResult.findings) {
            const suffix = f.path.startsWith('$.') ? f.path.slice(2) : f.path === '$' ? '' : f.path;
            add(f.rule, suffix ? `${path}.definition.${suffix}` : `${path}.definition`, f.message, f.severity);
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
      if (n.sideEffects === 'non_idempotent' && !(typeof n.idempotencyKey === 'string' && n.idempotencyKey.trim()) && !(n.idempotencyKey && typeof n.idempotencyKey === 'object' && '$expr' in n.idempotencyKey && typeof n.idempotencyKey.$expr === 'string' && n.idempotencyKey.$expr.trim())) add('R05_NON_IDEMPOTENT_KEY', path, 'Non-idempotent node requires idempotencyKey');
      if ((n.type === 'query' || n.type === 'refresh_entity') && ((n.sideEffects !== undefined && n.sideEffects !== 'none') || typeof n.tool !== 'string' || !n.tool.trim() || typeof n.schemaHash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(n.schemaHash) || ['args', 'params', 'query', 'input'].filter(key => n[key] !== undefined).length > 1)) add('R06_CONNECT_TOOL_SCHEMA_PIN', path, 'Read-only tool requires a tool name, schema pin, and at most one argument source');
      if (n.type === 'connect_tool' && (typeof n.schemaHash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(n.schemaHash) || !n.args || typeof n.args !== 'object' || Array.isArray(n.args))) add('R06_CONNECT_TOOL_SCHEMA_PIN', path, 'Connect tool requires a schema pin and object arguments');
      if (
        (n.type === 'connect_tool' || n.type === 'query' || n.type === 'refresh_entity') &&
        typeof n.tool === 'string' &&
        this.options.toolSchemas?.has(n.tool)
      ) {
        const desc = this.options.toolSchemas.get(n.tool)!;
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
      if (n.type === 'agent' && (!Array.isArray(n.allowedTools) || n.allowedTools.length === 0 || n.allowedTools.some(t => typeof t !== 'string' || !t.trim()) || typeof n.maxSteps !== 'number' || !Number.isFinite(n.maxSteps) || n.maxSteps <= 0 || typeof (n.timeoutMs ?? n.timeout) !== 'number' || !Number.isFinite(n.timeoutMs ?? n.timeout) || Number(n.timeoutMs ?? n.timeout) <= 0 || !n.outputSchema || typeof n.outputSchema !== 'object' || Array.isArray(n.outputSchema))) add('R08_AGENT_BOUNDS', path, 'Agent requires tool, step, timeout and output bounds');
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
    return { ok: !findings.some(f => f.severity === 'error'), findings };
  }
}
export function validateFlowDefinition(definition: unknown, options?: PureTsValidatorOptions): FlowValidationResult { return new PureTsFlowValidator(options).validateFlow(definition); }
