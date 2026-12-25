export type JsonDiffKind = 'added' | 'removed' | 'changed' | 'unchanged' | 'not_compared';
export type JsonValueType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null' | 'undefined';

export interface JsonDiffNode {
  readonly key: string;
  readonly path: string;
  readonly kind: JsonDiffKind;
  readonly beforeType: JsonValueType;
  readonly afterType: JsonValueType;
  readonly before?: unknown;
  readonly after?: unknown;
  readonly children?: readonly JsonDiffNode[];
  readonly truncated?: 'depth' | 'nodes';
}

export interface JsonDiffStats {
  added: number;
  removed: number;
  changed: number;
  unchanged: number;
  not_compared: number;
}

export interface JsonDiffResult {
  readonly root: JsonDiffNode;
  readonly stats: JsonDiffStats;
  readonly nodeCount: number;
  readonly truncated: boolean;
  readonly skipped: number;
  readonly notCompared: number;
}

export interface JsonDiffLimits {
  readonly maxDepth: number;
  readonly maxNodes: number;
  readonly maxStringChars: number;
}

export const JSON_DIFF_LIMITS: JsonDiffLimits = Object.freeze({ maxDepth: 12, maxNodes: 2000, maxStringChars: 400 });

const HARD_LIMITS: JsonDiffLimits = Object.freeze({ maxDepth: 64, maxNodes: 20_000, maxStringChars: 10_000 });
const EQUALITY_BUDGET = 250_000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_DIFF_LABEL_CHARS = 120;
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

type Container = Record<string, unknown> | readonly unknown[];
type ContainerType = 'object' | 'array';

interface Side {
  readonly present: boolean;
  readonly value: unknown;
}

const ABSENT: Side = { present: false, value: undefined };
const present = (value: unknown): Side => ({ present: true, value });
const hasOwn = (target: object, key: string): boolean => Object.prototype.hasOwnProperty.call(target, key);

function valueType(value: unknown): JsonValueType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'object':
      return 'object';
    case 'string':
      return 'string';
    case 'number':
    case 'bigint':
      return 'number';
    case 'boolean':
      return 'boolean';
    default:
      return 'undefined';
  }
}

const isContainerType = (type: JsonValueType): type is ContainerType => type === 'object' || type === 'array';

const samePrimitive = (a: unknown, b: unknown): boolean =>
  a === b || (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b));

export function formatDiffValue(value: unknown, maxChars: number = JSON_DIFF_LIMITS.maxStringChars): string {
  switch (valueType(value)) {
    case 'array': {
      const length = (value as readonly unknown[]).length;
      return `[${length} ${length === 1 ? 'item' : 'items'}]`;
    }
    case 'object': {
      const size = Object.keys(value as object).length;
      return `{${size} ${size === 1 ? 'key' : 'keys'}}`;
    }
    case 'string': {
      const text = value as string;
      return JSON.stringify(text.length > maxChars ? `${text.slice(0, maxChars)}…` : text);
    }
    case 'undefined':
      return 'undefined';
    default:
      return String(value);
  }
}

export function clipDiffLabel(text: string, maxChars: number = MAX_DIFF_LABEL_CHARS): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

function childPath(parent: string, key: string, isIndex: boolean): string {
  if (isIndex) return `${parent}[${key}]`;
  const label = clipDiffLabel(key);
  return IDENTIFIER_RE.test(label) ? `${parent}.${label}` : `${parent}[${JSON.stringify(label)}]`;
}

interface EqualityFrame {
  readonly before: Container;
  readonly after: Container;
  readonly keys: readonly string[] | null;
  readonly length: number;
  index: number;
}

type PairSeen = Map<object, Set<object>>;

function openFrame(before: unknown, after: unknown, seen: PairSeen): EqualityFrame | boolean {
  if (before === after) return true;
  const type = valueType(before);
  if (type !== valueType(after)) return false;
  if (!isContainerType(type)) return samePrimitive(before, after);
  const a = before as Container;
  const b = after as Container;
  const pairs = seen.get(a);
  if (pairs?.has(b)) return true;
  if (pairs) pairs.add(b);
  else seen.set(a, new Set([b]));
  if (type === 'array') {
    const length = (a as readonly unknown[]).length;
    return length === (b as readonly unknown[]).length ? { before: a, after: b, keys: null, length, index: 0 } : false;
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length ? { before: a, after: b, keys, length: keys.length, index: 0 } : false;
}

function runFrames(stack: EqualityFrame[], seen: PairSeen, ctx: BuildContext): boolean {
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.index >= frame.length) {
      stack.pop();
      continue;
    }
    if (ctx.budget <= 0) return false;
    ctx.budget -= 1;
    const position = frame.index;
    frame.index += 1;
    let next: EqualityFrame | boolean;
    if (frame.keys) {
      const key = frame.keys[position]!;
      if (!hasOwn(frame.after, key)) return false;
      next = openFrame((frame.before as Record<string, unknown>)[key], (frame.after as Record<string, unknown>)[key], seen);
    } else {
      next = openFrame((frame.before as readonly unknown[])[position], (frame.after as readonly unknown[])[position], seen);
    }
    if (next === false) return false;
    if (next !== true) stack.push(next);
  }
  return true;
}

function boundedEqual(before: unknown, after: unknown, ctx: BuildContext, startIndex = 0): boolean | null {
  const seen: PairSeen = new Map();
  const frame = openFrame(before, after, seen);
  if (typeof frame === 'boolean') return frame;
  frame.index = startIndex;
  const equal = runFrames([frame], seen, ctx);
  return !equal && ctx.budget <= 0 ? null : equal;
}

function comparisonKind(equal: boolean | null): JsonDiffKind {
  return equal === null ? 'not_compared' : equal ? 'unchanged' : 'changed';
}

interface BuildContext {
  readonly limits: JsonDiffLimits;
  readonly stats: JsonDiffStats;
  readonly beforeAncestors: Set<unknown>;
  readonly afterAncestors: Set<unknown>;
  nodeCount: number;
  truncated: boolean;
  skipped: number;
  budget: number;
}

interface ChildEntry {
  readonly key: string;
  readonly isIndex: boolean;
  readonly before: Side;
  readonly after: Side;
}

function* childEntries(before: Side, after: Side, type: ContainerType): Generator<ChildEntry> {
  if (type === 'array') {
    const a = before.present ? (before.value as readonly unknown[]) : [];
    const b = after.present ? (after.value as readonly unknown[]) : [];
    const length = Math.max(a.length, b.length);
    for (let index = 0; index < length; index += 1) {
      yield {
        key: String(index),
        isIndex: true,
        before: index < a.length ? present(a[index]) : ABSENT,
        after: index < b.length ? present(b[index]) : ABSENT,
      };
    }
    return;
  }
  const a = before.present ? (before.value as Record<string, unknown>) : {};
  const b = after.present ? (after.value as Record<string, unknown>) : {};
  for (const key of Object.keys(a)) {
    yield { key, isIndex: false, before: present(a[key]), after: hasOwn(b, key) ? present(b[key]) : ABSENT };
  }
  for (const key of Object.keys(b)) {
    if (!hasOwn(a, key)) yield { key, isIndex: false, before: ABSENT, after: present(b[key]) };
  }
}

function countEntries(before: Side, after: Side, type: ContainerType): number {
  if (type === 'array') {
    const a = before.present ? (before.value as readonly unknown[]).length : 0;
    const b = after.present ? (after.value as readonly unknown[]).length : 0;
    return Math.max(a, b);
  }
  const a = before.present ? (before.value as Record<string, unknown>) : {};
  const b = after.present ? (after.value as Record<string, unknown>) : {};
  let total = Object.keys(a).length;
  for (const key of Object.keys(b)) if (!hasOwn(a, key)) total += 1;
  return total;
}

function preview(side: Side, type: JsonValueType, maxChars: number): { readonly value?: unknown } {
  if (!side.present || type === 'undefined') return {};
  if (isContainerType(type)) return { value: formatDiffValue(side.value, maxChars) };
  if (typeof side.value === 'string' && side.value.length > maxChars) return { value: `${side.value.slice(0, maxChars)}…` };
  return { value: side.value };
}

function leafPreviews(before: Side, after: Side, beforeType: JsonValueType, afterType: JsonValueType, maxChars: number) {
  const b = preview(before, beforeType, maxChars);
  const a = preview(after, afterType, maxChars);
  return { ...('value' in b ? { before: b.value } : {}), ...('value' in a ? { after: a.value } : {}) };
}

function build(key: string, path: string, before: Side, after: Side, depth: number, ctx: BuildContext): JsonDiffNode {
  ctx.nodeCount += 1;
  const beforeType: JsonValueType = before.present ? valueType(before.value) : 'undefined';
  const afterType: JsonValueType = after.present ? valueType(after.value) : 'undefined';
  const presence: JsonDiffKind | null = !before.present ? 'added' : !after.present ? 'removed' : null;
  const containerType = presence === 'added' ? afterType : beforeType;
  const expandable = isContainerType(containerType) && (presence !== null || beforeType === afterType);
  const base = { key: clipDiffLabel(key), path, beforeType, afterType };
  const maxChars = ctx.limits.maxStringChars;

  if (!expandable) {
    const kind = presence ?? (beforeType === afterType && samePrimitive(before.value, after.value) ? 'unchanged' : 'changed');
    ctx.stats[kind] += 1;
    return { ...base, kind, ...leafPreviews(before, after, beforeType, afterType, maxChars) };
  }

  const cyclic = (before.present && ctx.beforeAncestors.has(before.value)) || (after.present && ctx.afterAncestors.has(after.value));
  const stop = FORBIDDEN_KEYS.has(key)
    ? 'forbidden'
    : cyclic || depth >= ctx.limits.maxDepth
      ? 'depth'
      : ctx.nodeCount >= ctx.limits.maxNodes
        ? 'nodes'
        : null;
  if (stop) {
    const kind = presence ?? comparisonKind(boundedEqual(before.value, after.value, ctx));
    ctx.stats[kind] += 1;
    if (stop !== 'forbidden') ctx.truncated = true;
    return {
      ...base,
      kind,
      ...leafPreviews(before, after, beforeType, afterType, maxChars),
      ...(stop === 'forbidden' ? {} : { truncated: stop }),
    };
  }

  if (before.present) ctx.beforeAncestors.add(before.value);
  if (after.present) ctx.afterAncestors.add(after.value);
  const children: JsonDiffNode[] = [];
  let capped = false;
  for (const entry of childEntries(before, after, containerType)) {
    if (ctx.nodeCount >= ctx.limits.maxNodes) {
      capped = true;
      break;
    }
    children.push(build(entry.key, childPath(path, entry.key, entry.isIndex), entry.before, entry.after, depth + 1, ctx));
  }
  ctx.beforeAncestors.delete(before.value);
  ctx.afterAncestors.delete(after.value);

  const kind: JsonDiffKind =
    presence ??
    (children.some(child => child.kind !== 'unchanged' && child.kind !== 'not_compared')
      ? 'changed'
      : children.some(child => child.kind === 'not_compared')
        ? 'not_compared'
        : capped
          ? comparisonKind(boundedEqual(before.value, after.value, ctx, children.length))
          : 'unchanged');
  if (capped) {
    ctx.truncated = true;
    const remaining = Math.max(0, countEntries(before, after, containerType) - children.length);
    ctx.skipped += remaining;
    ctx.stats.not_compared += remaining;
  }
  if (children.length === 0) ctx.stats[kind] += 1;
  return {
    ...base,
    kind,
    ...(children.length === 0 ? leafPreviews(before, after, beforeType, afterType, maxChars) : {}),
    children,
    ...(capped ? { truncated: 'nodes' as const } : {}),
  };
}

function resolveLimits(overrides?: Partial<JsonDiffLimits>): JsonDiffLimits {
  const pick = (name: keyof JsonDiffLimits): number => {
    const value = overrides?.[name];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.min(Math.floor(value), HARD_LIMITS[name])
      : JSON_DIFF_LIMITS[name];
  };
  return { maxDepth: pick('maxDepth'), maxNodes: Math.max(1, pick('maxNodes')), maxStringChars: pick('maxStringChars') };
}

export function diffJsonTree(before: unknown, after: unknown, limits?: Partial<JsonDiffLimits>): JsonDiffResult {
  const ctx: BuildContext = {
    limits: resolveLimits(limits),
    stats: { added: 0, removed: 0, changed: 0, unchanged: 0, not_compared: 0 },
    beforeAncestors: new Set(),
    afterAncestors: new Set(),
    nodeCount: 0,
    truncated: false,
    skipped: 0,
    budget: EQUALITY_BUDGET,
  };
  const root = build('$', '$', present(before), present(after), 0, ctx);
  return {
    root,
    stats: ctx.stats,
    nodeCount: ctx.nodeCount,
    truncated: ctx.truncated,
    skipped: ctx.skipped,
    notCompared: ctx.stats.not_compared,
  };
}

export function filterDiffTree(node: JsonDiffNode, onlyDifferences: boolean): JsonDiffNode | null {
  if (!onlyDifferences) return node;
  if (node.kind === 'unchanged') return null;
  if (!node.children) return node;
  const children = node.children
    .map(child => filterDiffTree(child, true))
    .filter((child): child is JsonDiffNode => child !== null);
  return { ...node, children };
}
