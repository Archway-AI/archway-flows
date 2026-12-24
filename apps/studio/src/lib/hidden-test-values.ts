import { evaluateFilter } from '@archwayai/flows-config';

type Row = Record<string, unknown>;

export const REDACTED_VALUE = '[redacted]';
export const HIDDEN_LABEL = 'Hidden';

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

export interface TestResultRow {
  readonly path: string;
  readonly name: string;
  readonly value: string;
  readonly hidden: boolean;
}

const MAX_DEPTH = 64;
const SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const CONTEXT_REFERENCE_RE = /\b(?:trigger|steps|vars|loop)(?:\.[A-Za-z_][A-Za-z0-9_-]*)+/g;
const WRAPPER_SEGMENTS = new Set(['trigger', 'properties', 'payload', 'event', 'data', 'vars']);

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);

export function isHiddenValue(value: unknown): boolean {
  return value === REDACTED_VALUE || (Array.isArray(value) && value.some(item => item === REDACTED_VALUE));
}

export function maskHiddenValues(value: unknown, depth = 0): unknown {
  if (value === REDACTED_VALUE) return HIDDEN_LABEL;
  if (depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map(item => maskHiddenValues(item, depth + 1));
  if (isRow(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, maskHiddenValues(child, depth + 1)]));
  return value;
}

export function formatTestValue(value: unknown): string {
  if (value === REDACTED_VALUE) return HIDDEN_LABEL;
  if (value === null || value === undefined) return 'No value';
  if (typeof value === 'string') return value;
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

export function toTestResultRows(value: unknown): TestResultRow[] {
  if (!isRow(value)) return [{ path: '', name: 'Value', value: formatTestValue(value), hidden: isHiddenValue(value) }];
  return Object.entries(value).map(([key, child]) => ({
    path: key,
    name: friendlyFieldName(key),
    value: Array.isArray(child) && child.every(item => item === REDACTED_VALUE) && child.length > 0 ? HIDDEN_LABEL : formatTestValue(child),
    hidden: isHiddenValue(child),
  }));
}

function lookup(data: unknown, path: string): { readonly hidden: boolean; readonly value: unknown } {
  const parts = splitPath(path);
  if (!parts) return { hidden: false, value: undefined };
  let current = data;
  for (const key of parts) {
    if (current === REDACTED_VALUE) return { hidden: true, value: undefined };
    if (!isRow(current) || !Object.hasOwn(current, key)) return { hidden: false, value: undefined };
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
  if (read.hidden) {
    found.add(`${prefix}${node.path}`);
    return;
  }
  if ((op === 'any' || op === 'all' || op === 'none') && Array.isArray(read.value)) {
    for (const item of read.value) collectHiddenReads(node.where, item, `${prefix}${node.path}.`, found, depth + 1);
  }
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

function setPath(target: Row, parts: readonly string[], value: unknown): void {
  let current = target;
  for (const [index, key] of parts.entries()) {
    if (index === parts.length - 1) {
      current[key] = value;
      return;
    }
    const next = current[key];
    if (!isRow(next)) current[key] = {};
    current = current[key] as Row;
  }
}

export function withHiddenOverride(overrides: HiddenValueOverrides, path: string, value: unknown): HiddenValueOverrides {
  if (!splitPath(path)) return overrides;
  return Object.freeze({ ...overrides, [path]: structuredClone(value) });
}

export function withoutHiddenOverride(overrides: HiddenValueOverrides, path: string): HiddenValueOverrides {
  if (!Object.hasOwn(overrides, path)) return overrides;
  return Object.freeze(Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== path)));
}

export function applyHiddenOverrides<T>(data: T, overrides: HiddenValueOverrides = NO_HIDDEN_OVERRIDES): T {
  const entries = Object.entries(overrides).filter(([path]) => lookup(data, path).hidden);
  if (entries.length === 0 || !isRow(data)) return data;
  const copy = structuredClone(data) as Row;
  for (const [path, value] of entries) {
    const parts = splitPath(path);
    if (parts) setPath(copy, parts, structuredClone(value));
  }
  return copy as T;
}

export function evaluateTestCondition(
  condition: unknown,
  data: unknown,
  overrides: HiddenValueOverrides = NO_HIDDEN_OVERRIDES,
): TestConditionResult {
  const filled = applyHiddenOverrides(data, overrides);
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
