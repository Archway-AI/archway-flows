import { canonicalizeJson, scanRawSecrets } from '@archwayai/flows-config';

export type JsonSchema = Record<string, unknown>;
const kinds = new Set(['null', 'boolean', 'object', 'array', 'number', 'integer', 'string']);
const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
const keywords = new Set(['type', 'properties', 'required', 'items', 'additionalProperties', 'description', 'title', 'enum', 'const', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems', 'pattern', 'format', 'default', 'examples', '$schema']);
export const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

const MAX_UNBOUNDED_QUANTIFIERS = 1;
const MAX_UNANCHORED_VARIABLE_BRACE = 64n;

function isBacktrackingSafePattern(pattern: string): boolean {
  if (/\\[1-9]|\(\?(?:[=!]|<[=!])/.test(pattern)) return false;
  let inClass = false; let escaped = false; let unbounded = 0;
  let branchStart = true; let branchAnchored = false;
  const groups: { complex: boolean }[] = [];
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
    if (c === ')') { const group = groups.pop(); lastGroupComplex = group?.complex ?? true; if (group?.complex && groups.length) groups[groups.length - 1]!.complex = true; branchStart = false; continue; }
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
        unbounded++;
      }
      if (braceMatch) i += braceMatch[0].length - 1;
      lastGroupComplex = false;
      branchStart = false;
      continue;
    }
    lastGroupComplex = false;
    branchStart = false;
  }
  return unbounded <= MAX_UNBOUNDED_QUANTIFIERS;
}

function matchesFormat(value: string, format: string): boolean {
  if (format === 'uuid') return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
  if (format === 'uri') {
    if (!/^[A-Za-z][A-Za-z0-9+.-]*:\S+$/.test(value) || /%(?![0-9a-f]{2})/i.test(value)) return false;
    try { const url = new URL(value); return Boolean(url.hostname || (!value.slice(value.indexOf(':') + 1).startsWith('//') && url.pathname)); } catch { return false; }
  }
  if (format === 'date-time') {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.exec(value);
    if (!m) return false;
    const [, y, mo, d, h, mi, s, zone] = m; const year = Number(y), month = Number(mo), day = Number(d);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]! && Number(h) <= 23 && Number(mi) <= 59 && Number(s) <= 59 && (zone!.toUpperCase() === 'Z' || Number(zone!.slice(1, 3)) <= 23 && Number(zone!.slice(4, 6)) <= 59);
  }
  return false;
}

export function validateJsonSchema(schema: unknown, depth = 0): schema is JsonSchema {
  if (depth > 32 || !isObject(schema)) return false;
  if (Object.keys(schema).some(k => !keywords.has(k))) return false;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.length || types.some(t => typeof t !== 'string' || !kinds.has(t)) || new Set(types).size !== types.length) return false;
  }
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(k => typeof k !== 'string' || forbidden.has(k)) || new Set(schema.required).size !== schema.required.length)) return false;
  if (schema.properties !== undefined && (!isObject(schema.properties) || Object.entries(schema.properties).some(([k, v]) => forbidden.has(k) || !validateJsonSchema(v, depth + 1)))) return false;
  if (schema.items !== undefined && !validateJsonSchema(schema.items, depth + 1)) return false;
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean' && !validateJsonSchema(schema.additionalProperties, depth + 1)) return false;
  for (const k of ['minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems']) if (schema[k] !== undefined && (!Number.isSafeInteger(schema[k]) || (k !== 'minimum' && k !== 'maximum' && Number(schema[k]) < 0))) return false;
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) return false;
  if (schema.pattern !== undefined) { if (typeof schema.pattern !== 'string' || schema.pattern.length > 256 || !isBacktrackingSafePattern(schema.pattern)) return false; try { new RegExp(schema.pattern, 'u'); } catch { return false; } }
  for (const k of ['description', 'title', 'format', '$schema']) if (schema[k] !== undefined && typeof schema[k] !== 'string') return false;
  if (schema.format !== undefined && !['date-time', 'uuid', 'uri'].includes(schema.format as string)) return false;
  for (const [min, max] of [['minimum', 'maximum'], ['minLength', 'maxLength'], ['minItems', 'maxItems']]) if (typeof schema[min!] === 'number' && typeof schema[max!] === 'number' && (schema[min!] as number) > (schema[max!] as number)) return false;
  if (schema.additionalProperties === false && Array.isArray(schema.required) && schema.required.some(k => !isObject(schema.properties) || !Object.hasOwn(schema.properties, k))) return false;
  const { enum: values, const: constant, ...constraints } = schema;
  if (Array.isArray(values) && values.some(value => !matchesJsonSchema(value, constraints))) return false;
  if (Object.hasOwn(schema, 'const') && !matchesJsonSchema(constant, constraints)) return false;
  if (depth === 0) {
    try {
      canonicalizeJson(schema);
      if (scanRawSecrets(schema).length) return false;
      const sensitiveValues: Record<string, unknown>[] = [];
      const collectDefaults = (v: unknown): void => {
        if (Array.isArray(v)) { v.forEach(collectDefaults); return; }
        if (!isObject(v)) return;
        if (isObject(v.properties)) for (const [key, child] of Object.entries(v.properties)) {
          if (isObject(child)) for (const field of ['default', 'const', 'enum', 'examples']) {
            if (Object.hasOwn(child, field)) sensitiveValues.push({ [key]: child[field] });
          }
        }
        Object.values(v).forEach(collectDefaults);
      };
      collectDefaults(schema);
      if (scanRawSecrets(sensitiveValues).length) return false;
      const check = (v: unknown): boolean => typeof v === 'number' ? Number.isSafeInteger(v) : Array.isArray(v) ? v.every(check) : isObject(v) ? Object.values(v).every(check) : true;
      return check(schema);
    } catch { return false; }
  }
  return true;
}

export function matchesJsonSchema(value: unknown, schema: JsonSchema, depth = 0): boolean {
  if (depth > 64) return false;
  if (depth === 0) {
    try { canonicalizeJson(value); } catch { return false; }
    const safeKeys = (v: unknown): boolean => Array.isArray(v) ? v.every(safeKeys) : isObject(v) ? Object.entries(v).every(([k, child]) => !forbidden.has(k) && safeKeys(child)) : true;
    if (!safeKeys(value)) return false;
  }
  const matchesType = (kind: unknown): boolean => {
    switch (kind) {
      case 'null': return value === null;
      case 'boolean': return typeof value === 'boolean';
      case 'string': return typeof value === 'string';
      case 'number': return typeof value === 'number' && Number.isFinite(value);
      case 'integer': return typeof value === 'number' && Number.isSafeInteger(value);
      case 'array': return Array.isArray(value);
      case 'object': return isObject(value);
      default: return false;
    }
  };
  if (schema.type !== undefined && !(Array.isArray(schema.type) ? schema.type : [schema.type]).some(matchesType)) return false;
  const same = (other: unknown): boolean => { try { return canonicalizeJson(value) === canonicalizeJson(other); } catch { return false; } };
  if (schema.enum !== undefined && !(schema.enum as unknown[]).some(same)) return false;
  if ('const' in schema && !same(schema.const)) return false;
  if (typeof value === 'string') {
    const length = [...value].length;
    if (typeof schema.minLength === 'number' && length < schema.minLength || typeof schema.maxLength === 'number' && length > schema.maxLength) return false;
    if (typeof schema.pattern === 'string' && (length > 4096 || !isBacktrackingSafePattern(schema.pattern) || !new RegExp(schema.pattern, 'u').test(value))) return false;
    if (typeof schema.format === 'string' && !matchesFormat(value, schema.format)) return false;
  }
  if (typeof value === 'number' && (typeof schema.minimum === 'number' && value < schema.minimum || typeof schema.maximum === 'number' && value > schema.maximum)) return false;
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems || typeof schema.maxItems === 'number' && value.length > schema.maxItems) return false;
    if (isObject(schema.items) && value.some(v => !matchesJsonSchema(v, schema.items as JsonSchema, depth + 1))) return false;
  }
  if (isObject(value)) {
    if (Array.isArray(schema.required) && schema.required.some(k => !Object.hasOwn(value, k as string))) return false;
    const props = isObject(schema.properties) ? schema.properties : {};
    for (const [k, v] of Object.entries(value)) {
      if (forbidden.has(k)) return false;
      if (Object.hasOwn(props, k)) { if (!matchesJsonSchema(v, props[k] as JsonSchema, depth + 1)) return false; }
      else if (schema.additionalProperties === false || isObject(schema.additionalProperties) && !matchesJsonSchema(v, schema.additionalProperties, depth + 1)) return false;
    }
  }
  return true;
}
