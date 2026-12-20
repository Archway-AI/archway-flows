import { canonicalizeJson, scanRawSecrets } from '@archwayai/flows-config';

export type JsonSchema = Record<string, unknown>;
const kinds = new Set(['null', 'boolean', 'object', 'array', 'number', 'integer', 'string']);
const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
const keywords = new Set(['type', 'properties', 'required', 'items', 'additionalProperties', 'description', 'title', 'enum', 'const', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems', 'pattern', 'format', 'default', 'examples', '$schema']);
export const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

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
  if (schema.pattern !== undefined) { if (typeof schema.pattern !== 'string' || schema.pattern.length > 256) return false; try { new RegExp(schema.pattern, 'u'); } catch { return false; } }
  for (const k of ['description', 'title', 'format', '$schema']) if (schema[k] !== undefined && typeof schema[k] !== 'string') return false;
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
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) return false;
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
