import { canonicalizeJson } from './canonical-json.js';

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

const SCHEMA_PATTERN_MAX_BYTES = 256;
const utf8 = new TextEncoder();

const MAX_UNANCHORED_VARIABLE_BRACE = 64n;

function isBacktrackingSafePattern(pattern: string): boolean {
  if (!pattern || utf8.encode(pattern).byteLength > SCHEMA_PATTERN_MAX_BYTES) return false;
  if (/\\[1-9]|\(\?(?:[=!]|<[=!])/.test(pattern)) return false;
  let inClass = false;
  let escaped = false;
  let unbounded = 0;
  let branchStart = true;
  let branchAnchored = false;
  const groups: Array<{ complex: boolean }> = [];
  let lastGroupComplex = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (escaped) { escaped = false; lastGroupComplex = false; branchStart = false; continue; }
    if (c === '\\') { escaped = true; branchStart = false; continue; }
    if (c === '[') { inClass = true; branchStart = false; continue; }
    if (c === ']' && inClass) { inClass = false; continue; }
    if (inClass) continue;
    if (c === '^' && branchStart && groups.length === 0) { branchAnchored = true; branchStart = false; lastGroupComplex = false; continue; }
    if (c === '(') { groups.push({ complex: false }); lastGroupComplex = false; branchStart = false; if (pattern.slice(i, i + 3) === '(?:') i += 2; continue; }
    if (c === ')') { const g = groups.pop(); lastGroupComplex = g?.complex ?? true; if (g?.complex && groups.length) groups[groups.length - 1]!.complex = true; branchStart = false; continue; }
    if (c === '|') {
      if (groups.length) groups[groups.length - 1]!.complex = true;
      else { branchStart = true; branchAnchored = false; }
      lastGroupComplex = false;
      continue;
    }
    const braceMatch = c === '{' ? /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i)) : null;
    if (c === '*' || c === '+' || c === '?' || braceMatch) {
      if (lastGroupComplex) return false;
      if (groups.length) groups[groups.length - 1]!.complex = true;
      const isUnbounded = c === '*' || c === '+' || (braceMatch !== null && braceMatch[0].includes(',') && !braceMatch[2]);
      const isLargeVariableBrace =
        braceMatch !== null &&
        braceMatch[1] !== undefined &&
        braceMatch[2] !== undefined &&
        braceMatch[2] !== '' &&
        BigInt(braceMatch[2]) > MAX_UNANCHORED_VARIABLE_BRACE &&
        BigInt(braceMatch[2]) > BigInt(braceMatch[1]);
      if (isUnbounded || isLargeVariableBrace) {
        if (!branchAnchored) return false;
        if (++unbounded > 1) return false;
      }
      if (braceMatch) i += braceMatch[0].length - 1;
      lastGroupComplex = false;
      branchStart = false;
      continue;
    }
    lastGroupComplex = false;
    branchStart = false;
  }
  return true;
}

export function matchesStaticType(value: unknown, kind: string): boolean {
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

export function validFormInputSchema(schema: unknown, depth = 0): boolean {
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
