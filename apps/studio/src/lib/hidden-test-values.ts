import { evaluateFilter } from '@archwayai/flows-config';

type Row = Record<string, unknown>;

export const REDACTED_VALUE = '[redacted]';
export const TRUNCATED_VALUE = '[truncated]';
export const TRUNCATED_KEY = '__archwayTruncated';
export const HIDDEN_LABEL = 'Hidden';
export const CUT_SHORT_LABEL = 'Cut short';

export type HiddenValueOverrides = Readonly<Record<string, unknown>>;
export const NO_HIDDEN_OVERRIDES: HiddenValueOverrides = Object.freeze({});

export type TestConditionPlace = 'branch' | 'switch' | 'trigger_filter' | 'hold_until';

export interface TestExitChoice {
  readonly port: string;
  readonly label: string;
}

export type TestConditionResult =
  | { readonly status: 'decided'; readonly value: boolean }
  | { readonly status: 'formula' }
  | {
      readonly status: 'cant_tell';
      readonly hiddenPaths: readonly string[];
      readonly fields: readonly string[];
      readonly message: string;
    };

export type TestStepDecision =
  | { readonly status: 'no_condition' }
  | { readonly status: 'formula' }
  | { readonly status: 'decided'; readonly port: string }
  | {
      readonly status: 'cant_tell';
      readonly place: TestConditionPlace;
      readonly hiddenPaths: readonly string[];
      readonly fields: readonly string[];
      readonly message: string;
      readonly choices: readonly TestExitChoice[];
    };

export interface TestConditionStep {
  readonly type: string;
  readonly condition?: unknown;
  readonly cases?: unknown;
  readonly filter?: unknown;
  readonly labels?: unknown;
}

const MAX_DEPTH = 64;
const SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const CONTEXT_REFERENCE_RE = /\b(?:trigger|steps|vars|loop)(?:\.[A-Za-z_][A-Za-z0-9_-]*)+/g;
const WRAPPER_SEGMENTS = new Set(['trigger', 'properties', 'payload', 'event', 'data', 'vars']);

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);

const MAX_SCAN_NODES = 20_000;

function hasMarkerText(text: string): boolean {
  return text.includes(REDACTED_VALUE) || text.includes(TRUNCATED_VALUE);
}

function scanForMarker(value: unknown, depth: number, budget: { left: number }): boolean {
  budget.left -= 1;
  if (budget.left < 0 || depth > MAX_DEPTH) return true;
  if (typeof value === 'string') return hasMarkerText(value);
  if (Array.isArray(value)) return value.some(item => scanForMarker(item, depth + 1, budget));
  if (isRow(value)) {
    if (Object.hasOwn(value, TRUNCATED_KEY)) return true;
    return Object.values(value).some(child => scanForMarker(child, depth + 1, budget));
  }
  return false;
}

export function isHiddenValue(value: unknown): boolean {
  return scanForMarker(value, 0, { left: MAX_SCAN_NODES });
}

function maskText(text: string): string {
  return text.split(REDACTED_VALUE).join(HIDDEN_LABEL).split(TRUNCATED_VALUE).join(CUT_SHORT_LABEL);
}

export function maskHiddenValues(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return hasMarkerText(value) ? maskText(value) : value;
  if (depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map(item => maskHiddenValues(item, depth + 1));
  if (isRow(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, maskHiddenValues(child, depth + 1)]));
  return value;
}

export function formatTestValue(value: unknown): string {
  if (typeof value === 'string') return maskText(value);
  if (value === null || value === undefined) return 'No value';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(maskHiddenValues(value));
  } catch {
    return String(value);
  }
}

function splitPath(path: string): string[] | null {
  const parts = path.split('.');
  if (parts.length === 0 || parts.length > 16) return null;
  return parts.every(part => SEGMENT_RE.test(part) && !FORBIDDEN_SEGMENTS.has(part)) ? parts : null;
}

export function friendlyFieldName(path: string): string {
  let parts = path.split('.').filter(Boolean);
  if (parts[0] === 'steps' && parts.length > 2) parts = parts.slice(parts[2] === 'output' ? 3 : 2);
  if (parts[0] === 'loop') parts = parts.slice(parts[1] === 'item' ? 2 : 1);
  while (parts.length > 1 && WRAPPER_SEGMENTS.has(parts[0]!)) parts = parts.slice(1);
  const words = parts
    .flatMap(part => part.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[_\-\s]+/))
    .filter(Boolean)
    .map(word => word.toLowerCase());
  if (words.length === 0) return 'This field';
  const text = words.join(' ');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function lookup(data: unknown, path: string): { readonly hidden: boolean; readonly value: unknown } {
  const parts = splitPath(path);
  if (!parts) return { hidden: false, value: undefined };
  let current = data;
  for (const key of parts) {
    if (!isRow(current)) return { hidden: typeof current === 'string' && hasMarkerText(current), value: undefined };
    if (!Object.hasOwn(current, key)) return { hidden: Object.hasOwn(current, TRUNCATED_KEY), value: undefined };
    current = current[key];
  }
  return { hidden: isHiddenValue(current), value: current };
}

function collectHiddenReads(node: unknown, data: unknown, prefix: string, found: Set<string>, depth: number): void {
  if (!isRow(node) || depth > MAX_DEPTH) return;
  const op = node.op;
  if (op === 'and' || op === 'or') {
    if (Array.isArray(node.children)) for (const child of node.children) collectHiddenReads(child, data, prefix, found, depth + 1);
    return;
  }
  if (op === 'not') {
    collectHiddenReads(node.child, data, prefix, found, depth + 1);
    return;
  }
  if (typeof node.path !== 'string') return;
  const read = lookup(data, node.path);
  if (op === 'any' || op === 'all' || op === 'none') {
    const list = Array.isArray(read.value) ? read.value : null;
    const unreadable = list === null ? read.hidden : list.some(item => typeof item === 'string' && hasMarkerText(item));
    if (unreadable) {
      found.add(`${prefix}${node.path}`);
      return;
    }
    if (list) for (const item of list) collectHiddenReads(node.where, item, `${prefix}${node.path}.`, found, depth + 1);
    return;
  }
  if (read.hidden) found.add(`${prefix}${node.path}`);
}

function collectFormulaHiddenReads(formula: string, data: unknown, found: Set<string>): void {
  for (const match of formula.matchAll(CONTEXT_REFERENCE_RE)) {
    if (lookup(data, match[0]).hidden) found.add(match[0]);
  }
}

function joinFields(fields: readonly string[]): string {
  const names = fields.map((field, index) => (index === 0 ? field : `${field.charAt(0).toLowerCase()}${field.slice(1)}`));
  if (names.length <= 1) return names[0] ?? 'This field';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function verbFor(fields: readonly string[]): string {
  if (fields.length !== 1) return 'are';
  const last = fields[0]!.split(' ').pop() ?? '';
  return /[^s]s$/i.test(last) ? 'are' : 'is';
}

export function describeHiddenFields(hiddenPaths: readonly string[]): { readonly fields: string[]; readonly message: string } {
  const fields = [...new Set(hiddenPaths.map(friendlyFieldName))];
  return { fields, message: `Can't tell. ${joinFields(fields)} ${verbFor(fields)} hidden in test data.` };
}

type ValueKind = 'number' | 'boolean' | 'string';

function kindOfValue(value: unknown): ValueKind | null {
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') return 'string';
  return null;
}

function kindOfList(values: unknown): ValueKind | null {
  if (!Array.isArray(values) || values.length === 0) return null;
  const kinds = new Set(values.map(kindOfValue));
  const [only] = kinds;
  return kinds.size === 1 && only ? only : null;
}

interface PathExpectation {
  readonly kind: ValueKind | null;
  readonly list: boolean;
}

function collectExpectations(node: unknown, prefix: string, found: Map<string, PathExpectation>, depth: number): void {
  if (!isRow(node) || depth > MAX_DEPTH) return;
  const op = node.op;
  if (op === 'and' || op === 'or') {
    if (Array.isArray(node.children)) for (const child of node.children) collectExpectations(child, prefix, found, depth + 1);
    return;
  }
  if (op === 'not') {
    collectExpectations(node.child, prefix, found, depth + 1);
    return;
  }
  if (typeof node.path !== 'string') return;
  if (op === 'any' || op === 'all' || op === 'none') {
    collectExpectations(node.where, `${prefix}${node.path}.`, found, depth + 1);
    return;
  }
  const full = `${prefix}${node.path}`;
  if (found.has(full)) return;
  if (op === 'in' || op === 'not_in') {
    found.set(full, { kind: kindOfList(Object.hasOwn(node, 'values') ? node.values : node.value), list: false });
  } else if (op === 'contains') {
    found.set(full, { kind: kindOfValue(node.value), list: true });
  } else if (op === 'starts_with' || op === 'ends_with') {
    found.set(full, { kind: 'string', list: false });
  } else if (op === 'exists') {
    found.set(full, { kind: 'string', list: false });
  } else {
    found.set(full, { kind: kindOfValue(node.value), list: false });
  }
}

function coerceScalar(text: string, kind: ValueKind | null): unknown {
  const trimmed = text.trim();
  if (kind === 'number') {
    const parsed = Number(trimmed);
    return trimmed !== '' && Number.isFinite(parsed) ? parsed : text;
  }
  if (kind === 'boolean') {
    const lowered = trimmed.toLowerCase();
    if (lowered === 'true' || lowered === 'yes') return true;
    if (lowered === 'false' || lowered === 'no') return false;
  }
  return text;
}

function coerceOverride(value: unknown, expectation: PathExpectation | undefined, original: unknown): unknown {
  if (typeof value !== 'string' || !expectation) return value;
  if (expectation.list && Array.isArray(original)) {
    return value
      .split(/[,\n]/)
      .map(item => item.trim())
      .filter(item => item !== '')
      .map(item => coerceScalar(item, expectation.kind));
  }
  return coerceScalar(value, expectation.kind);
}

function assignHidden(
  current: unknown,
  parts: readonly string[],
  index: number,
  produce: (original: unknown) => unknown,
  depth: number,
): void {
  if (depth > MAX_DEPTH) return;
  if (Array.isArray(current)) {
    for (const item of current) assignHidden(item, parts, index, produce, depth + 1);
    return;
  }
  if (!isRow(current)) return;
  const key = parts[index]!;
  if (index === parts.length - 1) {
    if (Object.hasOwn(current, key) ? isHiddenValue(current[key]) : Object.hasOwn(current, TRUNCATED_KEY)) {
      current[key] = produce(current[key]);
    }
    return;
  }
  if (Object.hasOwn(current, key)) assignHidden(current[key], parts, index + 1, produce, depth + 1);
}

export function withHiddenOverride(overrides: HiddenValueOverrides, path: string, value: unknown): HiddenValueOverrides {
  if (!splitPath(path)) return overrides;
  return Object.freeze({ ...overrides, [path]: structuredClone(value) });
}

export function withoutHiddenOverride(overrides: HiddenValueOverrides, path: string): HiddenValueOverrides {
  if (!Object.hasOwn(overrides, path)) return overrides;
  return Object.freeze(Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== path)));
}

export function applyHiddenOverrides<T>(data: T, overrides: HiddenValueOverrides = NO_HIDDEN_OVERRIDES, condition?: unknown): T {
  const entries = Object.entries(overrides);
  if (entries.length === 0 || !isRow(data)) return data;
  const expectations = new Map<string, PathExpectation>();
  if (condition !== undefined && !(isRow(condition) && typeof condition.$expr === 'string')) collectExpectations(condition, '', expectations, 0);
  const copy = structuredClone(data) as Row;
  let changed = false;
  for (const [path, value] of entries) {
    const parts = splitPath(path);
    if (!parts) continue;
    const expectation = expectations.get(path);
    assignHidden(
      copy,
      parts,
      0,
      original => {
        changed = true;
        return coerceOverride(structuredClone(value), expectation, original);
      },
      0,
    );
  }
  return changed ? (copy as T) : data;
}

export function evaluateTestCondition(
  condition: unknown,
  data: unknown,
  overrides: HiddenValueOverrides = NO_HIDDEN_OVERRIDES,
): TestConditionResult {
  const filled = applyHiddenOverrides(data, overrides, condition);
  const found = new Set<string>();
  const formula = isRow(condition) && typeof condition.$expr === 'string' ? condition.$expr : undefined;
  if (formula !== undefined) collectFormulaHiddenReads(formula, filled, found);
  else collectHiddenReads(condition, filled, '', found, 0);
  if (found.size > 0) {
    const hiddenPaths = [...found];
    return { status: 'cant_tell', hiddenPaths, ...describeHiddenFields(hiddenPaths) };
  }
  if (formula !== undefined) return { status: 'formula' };
  return { status: 'decided', value: evaluateFilter(condition, filled) };
}

function labelFrom(labels: unknown, key: string, fallback: string): string {
  if (!isRow(labels)) return fallback;
  const value = labels[key];
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function caseExit(entry: Row, index: number): TestExitChoice {
  const port = typeof entry.port === 'string' && entry.port ? entry.port : typeof entry.name === 'string' && entry.name ? entry.name : `case_${index + 1}`;
  const label = [entry.label, entry.name, entry.port].find((item): item is string => typeof item === 'string' && item.trim() !== '');
  return { port, label: label?.trim() ?? `Path ${index + 1}` };
}

function binaryDecision(
  place: TestConditionPlace,
  condition: unknown,
  data: unknown,
  overrides: HiddenValueOverrides,
  yes: TestExitChoice,
  no: TestExitChoice,
): TestStepDecision {
  const result = evaluateTestCondition(condition, data, overrides);
  if (result.status === 'cant_tell') return { ...result, place, choices: [yes, no] };
  if (result.status === 'formula') return result;
  return { status: 'decided', port: result.value ? yes.port : no.port };
}

export function decideTestStep(
  step: TestConditionStep,
  data: unknown,
  options: { readonly overrides?: HiddenValueOverrides; readonly isTrigger?: boolean } = {},
): TestStepDecision {
  const overrides = options.overrides ?? NO_HIDDEN_OVERRIDES;
  if (options.isTrigger) {
    if (step.filter === undefined || step.filter === null) return { status: 'decided', port: 'start' };
    return binaryDecision(
      'trigger_filter',
      step.filter,
      data,
      overrides,
      { port: 'start', label: labelFrom(step.labels, 'start', 'Starts') },
      { port: 'skip', label: labelFrom(step.labels, 'skip', 'Does not start') },
    );
  }
  if (step.type === 'branch') {
    return binaryDecision(
      'branch',
      step.condition,
      data,
      overrides,
      { port: 'true', label: labelFrom(step.labels, 'true', 'Yes') },
      { port: 'false', label: labelFrom(step.labels, 'false', 'No') },
    );
  }
  if (step.type === 'hold_until') {
    if (step.filter === undefined || step.filter === null) return { status: 'no_condition' };
    return binaryDecision(
      'hold_until',
      step.filter,
      data,
      overrides,
      { port: 'matched', label: labelFrom(step.labels, 'matched', 'Stops waiting') },
      { port: 'timeout', label: labelFrom(step.labels, 'timeout', 'Keeps waiting') },
    );
  }
  if (step.type === 'switch') {
    const cases = (Array.isArray(step.cases) ? step.cases : []).filter(isRow);
    const fallback: TestExitChoice = { port: 'default', label: labelFrom(step.labels, 'default', 'Otherwise') };
    for (const [index, entry] of cases.entries()) {
      const result = evaluateTestCondition(entry.condition ?? entry.when, data, overrides);
      if (result.status === 'formula') return result;
      if (result.status === 'cant_tell') {
        const choices = [...cases.slice(index).map((item, offset) => caseExit(item, index + offset)), fallback];
        return { ...result, place: 'switch', choices };
      }
      if (result.value) return { status: 'decided', port: caseExit(entry, index).port };
    }
    return { status: 'decided', port: fallback.port };
  }
  return { status: 'no_condition' };
}
