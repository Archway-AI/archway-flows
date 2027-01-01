import { canonicalizeJson } from './canonical-json.js';
type LeafOp = 'eq' | 'neq' | 'in' | 'not_in' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'starts_with' | 'ends_with' | 'exists';
export type FilterAst =
  | { op: 'and'; children: FilterAst[] }
  | { op: 'or'; children: FilterAst[] }
  | { op: 'not'; child: FilterAst }
  | { op: 'any'; path: string; where: FilterAst }
  | { op: 'all'; path: string; where: FilterAst }
  | { op: 'none'; path: string; where: FilterAst }
  | { op: LeafOp; path: string; value?: unknown; values?: unknown[]; caseInsensitive?: boolean };
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const safePath = (path: unknown): path is string => {
  if (typeof path !== 'string' || path.length === 0 || path.length > 256) return false;
  const parts = path.split('.');
  return parts.length <= 8 && parts.every(s => /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(s) && !forbidden.has(s));
};
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const leaf = new Set(['eq', 'neq', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte', 'contains', 'starts_with', 'ends_with', 'exists']);
const stringOps = new Set(['contains', 'starts_with', 'ends_with']);
const scalar = (value: unknown): boolean => {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'string' && value.length <= 512;
};
export function validateFilterAst(input: unknown): boolean {
  try { canonicalizeJson(input); } catch { return false; }
  const safeKeys = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return true;
    if (Array.isArray(value)) return value.every(safeKeys);
    return Object.entries(value).every(([key, child]) => !forbidden.has(key) && safeKeys(child));
  };
  if (!safeKeys(input)) return false;
  let count = 0;
  const allowedKeys = (v: Record<string, unknown>, allowed: string[]): boolean => Object.keys(v).every(key => allowed.includes(key));
  const visit = (v: unknown, depth: number): boolean => {
    if (++count > 64 || depth > 10 || !record(v) || typeof v.op !== 'string') return false;
    if (v.op === 'and' || v.op === 'or') {
      return allowedKeys(v, ['op', 'children']) && Array.isArray(v.children) && v.children.length >= 1 && v.children.length <= 32 && v.children.every(child => visit(child, depth + 1));
    }
    if (v.op === 'not') return allowedKeys(v, ['op', 'child']) && visit(v.child, depth + 1);
    if (v.op === 'any' || v.op === 'all' || v.op === 'none') return allowedKeys(v, ['op', 'path', 'where']) && safePath(v.path) && visit(v.where, depth + 1);
    if (!leaf.has(v.op) || !safePath(v.path)) return false;
    if (v.op === 'in' || v.op === 'not_in') {
      return allowedKeys(v, ['op', 'path', 'values'])
        && Array.isArray(v.values)
        && v.values.length >= 1
        && v.values.length <= 64
        && v.values.every(scalar);
    }
    if (stringOps.has(v.op)) {
      if (!allowedKeys(v, ['op', 'path', 'value', 'caseInsensitive'])) return false;
      if (v.caseInsensitive !== undefined && typeof v.caseInsensitive !== 'boolean') return false;
      return typeof v.value === 'string' && v.value.length <= 256;
    }
    if (!allowedKeys(v, ['op', 'path', 'value'])) return false;
    if (v.op === 'exists') return typeof v.value === 'boolean';
    if (v.op === 'gt' || v.op === 'gte' || v.op === 'lt' || v.op === 'lte') {
      return typeof v.value === 'number' && Number.isFinite(v.value);
    }
    return Object.hasOwn(v, 'value') && scalar(v.value);
  };
  return visit(input, 1);
}
export function readPath(input: unknown, path: string): unknown {
  if (!safePath(path)) return undefined;
  let current: unknown = input;
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object' || Array.isArray(current) || !Object.hasOwn(current, key)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (!descriptor || !('value' in descriptor)) return undefined;
    current = descriptor.value;
  }
  return current;
}
export function evaluateFilter(input: unknown, data: unknown): boolean {
  if (!validateFilterAst(input)) return false;
  const run = (node: FilterAst, context: unknown): boolean => {
    if (node.op === 'and') return node.children.every(c => run(c, context));
    if (node.op === 'or') return node.children.some(c => run(c, context));
    if (node.op === 'not') return !run(node.child, context);
    const rawActual = readPath(context, node.path);
    const actual = rawActual === undefined ? null : rawActual;
    if (node.op === 'any' || node.op === 'all' || node.op === 'none') {
      if (!Array.isArray(actual)) return false;
      if (node.op === 'any') return actual.some(item => run(node.where, item));
      if (node.op === 'all') return actual.every(item => run(node.where, item));
      return !actual.some(item => run(node.where, item));
    }
    const expected = node.value;
    switch (node.op) {
      case 'eq': return actual === expected;
      case 'neq': return actual !== expected;
      case 'in': {
        const list = node.values;
        return Array.isArray(list) && list.includes(actual);
      }
      case 'not_in': {
        const list = node.values;
        return Array.isArray(list) && !list.includes(actual);
      }
      case 'exists': return (actual !== null) === (expected !== false);
      case 'contains': {
        if (typeof expected !== 'string') return false;
        if (Array.isArray(actual)) {
          if (node.caseInsensitive) {
            const needle = expected.toLowerCase();
            return actual.some(item => typeof item === 'string' && item.toLowerCase() === needle);
          }
          return actual.some(item => typeof item === 'string' && item === expected);
        }
        if (typeof actual !== 'string') return false;
        return node.caseInsensitive ? actual.toLowerCase().includes(expected.toLowerCase()) : actual.includes(expected);
      }
      case 'starts_with': {
        if (typeof actual !== 'string' || typeof expected !== 'string') return false;
        return node.caseInsensitive ? actual.toLowerCase().startsWith(expected.toLowerCase()) : actual.startsWith(expected);
      }
      case 'ends_with': {
        if (typeof actual !== 'string' || typeof expected !== 'string') return false;
        return node.caseInsensitive ? actual.toLowerCase().endsWith(expected.toLowerCase()) : actual.endsWith(expected);
      }
      case 'gt': case 'gte': case 'lt': case 'lte': {
        if (typeof actual !== 'number' || typeof expected !== 'number') return false;
        if (node.op === 'gt') return actual > expected;
        if (node.op === 'gte') return actual >= expected;
        if (node.op === 'lt') return actual < expected;
        return actual <= expected;
      }
    }
  };
  return run(input as FilterAst, data);
}
