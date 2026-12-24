import { validateKernelFilter } from '@archwayai/flows-config';
import { formatFilterLiteral, type CodeInputDraftEntry } from './code-input-draft';
import {
  CHOICES_MESSAGE,
  EMPTY_MATCH_NOTE,
  EMPTY_TEXT_NOTE,
  INCOMPLETE_FIELD_MESSAGE,
  NUMBER_MESSAGE,
  TEXT_MATCH_MESSAGE,
  hasIncompleteLeaf,
  isEmptyChoiceLeaf,
  isEmptyNumberLeaf,
  isIncompleteLeaf,
  pathProblem,
  storedConditionError,
} from './condition-incomplete';
import {
  CHOICE_OPS,
  NUMERIC_OPS,
  SCALAR_OPS,
  TEXT_MATCH_OPS,
  classifyCondition,
  isBuilderLeaf,
  isFormulaCondition,
  isRecord,
  onlyKeys,
  type ConditionClass,
  type ConditionNode,
} from './condition-shape';
import type { ExtensionManifest, StudioFlow, StudioNode, StudioRunStep, StudioObservedSchemas } from './types';
import { computeUpstreamPaths, type UpstreamPath } from './upstream-schema';

export type ConditionPlace = 'branch' | 'switch' | 'trigger' | 'hold_until';
export type ConditionMode = 'conditions' | 'formula' | 'json';
export type FieldKind = 'text' | 'number' | 'boolean' | 'list' | 'unknown';
export type ValueType = 'text' | 'number' | 'boolean';
export type Combinator = 'and' | 'or';
export type OperatorKey =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in'
  | 'contains'
  | 'starts_with'
  | 'ends_with'
  | 'has_value'
  | 'no_value';

export type NodePath = readonly number[];

export const CONDITION_LIMITS = {
  groupChildren: 32,
  nodes: 64,
  choices: 64,
  value: 512,
  textMatch: 256,
  pathParts: 8,
  pathLength: 256,
} as const;

export const CONDITION_LEAD_INS: Record<ConditionPlace, string> = {
  branch: 'Go on with "Yes" when',
  switch: 'Use this path when',
  trigger: 'Start only when',
  hold_until: 'Stop waiting when',
};

export const COMBINATOR_LABELS: Record<Combinator, string> = { and: 'all', or: 'any' };

export const OPERATOR_LABELS: Record<OperatorKey, string> = {
  eq: 'is',
  neq: 'is not',
  gt: 'is more than',
  gte: 'is at least',
  lt: 'is less than',
  lte: 'is at most',
  in: 'is one of',
  not_in: 'is not one of',
  contains: 'contains',
  starts_with: 'starts with',
  ends_with: 'ends with',
  has_value: 'has a value',
  no_value: 'has no value',
};

export const VALUE_TYPE_LABELS: Record<ValueType, string> = {
  text: 'Text',
  number: 'Number',
  boolean: 'Yes or no',
};

const OPERATORS_BY_KIND: Record<FieldKind, readonly OperatorKey[]> = {
  text: ['eq', 'neq', 'in', 'not_in', 'contains', 'starts_with', 'ends_with', 'has_value', 'no_value'],
  number: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'has_value', 'no_value'],
  boolean: ['eq', 'has_value', 'no_value'],
  list: ['contains', 'has_value', 'no_value'],
  unknown: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains', 'starts_with', 'ends_with', 'has_value', 'no_value'],
};

export {
  CHOICE_OPS,
  NUMERIC_OPS,
  SCALAR_OPS,
  TEXT_MATCH_OPS,
  classifyCondition,
  isBuilderLeaf,
  isFormulaCondition,
  isRecord,
  onlyKeys,
  CHOICES_MESSAGE,
  EMPTY_MATCH_NOTE,
  EMPTY_TEXT_NOTE,
  INCOMPLETE_FIELD_MESSAGE,
  NUMBER_MESSAGE,
  TEXT_MATCH_MESSAGE,
  hasIncompleteLeaf,
  isEmptyChoiceLeaf,
  isEmptyNumberLeaf,
  isIncompleteLeaf,
  pathProblem,
  storedConditionError,
};
export type { ConditionClass, ConditionNode };

export function operatorChoicesFor(kind: FieldKind, current?: OperatorKey): readonly OperatorKey[] {
  const base = OPERATORS_BY_KIND[kind];
  return current && !base.includes(current) ? [...base, current] : base;
}

export function fieldKindFromSchemaType(type: string | undefined): FieldKind {
  if (type === 'string') return 'text';
  if (type === 'number' || type === 'integer') return 'number';
  if (type === 'boolean') return 'boolean';
  if (type === 'array') return 'list';
  return 'unknown';
}

export function operatorKeyOf(leaf: ConditionNode): OperatorKey {
  const op = String(leaf.op);
  if (op === 'exists') return leaf.value === false ? 'no_value' : 'has_value';
  return op as OperatorKey;
}

function formatScalar(value: unknown): string {
  if (typeof value === 'string') return `"${value}"`;
  return String(value);
}

export function describeCondition(node: unknown): string {
  if (!isRecord(node) || typeof node.op !== 'string') return 'Unknown condition';
  const path = typeof node.path === 'string' ? node.path : 'the field';
  switch (node.op) {
    case 'and':
    case 'or': {
      const parts = Array.isArray(node.children) ? node.children.map(describeCondition) : [];
      const joiner = node.op === 'and' ? ' and ' : ' or ';
      return parts.length > 1 ? `(${parts.join(joiner)})` : parts.join('');
    }
    case 'not':
      return `not (${describeCondition(node.child)})`;
    case 'any':
      return `${path} has an entry where ${describeCondition(node.where)}`;
    case 'all':
      return `every entry in ${path} satisfies ${describeCondition(node.where)}`;
    case 'none':
      return `${path} has no entry where ${describeCondition(node.where)}`;
    case 'exists':
      return node.value === false ? `${path} has no value` : `${path} has a value`;
    case 'in':
    case 'not_in': {
      const items = Array.isArray(node.values) ? node.values.map(formatScalar).join(', ') : '';
      return `${path} ${node.op === 'in' ? OPERATOR_LABELS.in : OPERATOR_LABELS.not_in} ${items}`;
    }
    default: {
      const label = OPERATOR_LABELS[node.op as OperatorKey];
      if (!label) return 'Unknown condition';
      const capitals = TEXT_MATCH_OPS.has(node.op) && node.caseInsensitive === true ? ' (ignore capitals)' : '';
      return `${path} ${label} ${formatScalar(node.value)}${capitals}`;
    }
  }
}

export function valueTypeOf(leaf: ConditionNode): ValueType {
  const sample = Array.isArray(leaf.values) ? leaf.values[0] : leaf.value;
  if (typeof sample === 'number') return 'number';
  if (typeof sample === 'boolean') return 'boolean';
  return 'text';
}

export function showsIgnoreCapitals(leaf: ConditionNode): boolean {
  return TEXT_MATCH_OPS.has(String(leaf.op));
}

export function showsEmptyFieldNote(leaf: ConditionNode): boolean {
  return (leaf.op === 'neq' && leaf.value !== null) || leaf.op === 'not_in';
}

export const EMPTY_FIELD_NOTE = 'This is also true when the field is empty.';

export function newLeaf(): ConditionNode {
  return { op: 'eq', path: '', value: '' };
}


export function countNodes(node: unknown): number {
  if (!isRecord(node)) return 0;
  const children = Array.isArray(node.children) ? node.children : [];
  return 1 + children.reduce<number>((sum, child) => sum + countNodes(child), 0);
}

export function clampPath(raw: string): { path: string; notice: string | null } {
  let path = raw.slice(0, CONDITION_LIMITS.pathLength);
  let notice: string | null = path.length < raw.length ? `A field path holds at most ${CONDITION_LIMITS.pathLength} characters.` : null;
  const parts = path.split('.');
  if (parts.length > CONDITION_LIMITS.pathParts) {
    path = parts.slice(0, CONDITION_LIMITS.pathParts).join('.');
    notice = `A field path has at most ${CONDITION_LIMITS.pathParts} parts separated by dots.`;
  }
  return { path, notice };
}

export function valueLimitFor(leaf: ConditionNode): number {
  return TEXT_MATCH_OPS.has(String(leaf.op)) ? CONDITION_LIMITS.textMatch : CONDITION_LIMITS.value;
}

export function valueLimitNotice(leaf: ConditionNode, text: string): string | null {
  const limit = valueLimitFor(leaf);
  if (text.length < limit) return null;
  return TEXT_MATCH_OPS.has(String(leaf.op))
    ? `A text match holds at most ${limit} characters.`
    : `A value holds at most ${limit} characters.`;
}

export const CHOICES_LIMIT_NOTICE = `A list of choices holds at most ${CONDITION_LIMITS.choices} entries.`;

export function clampChoicesText(text: string): string {
  const lines = text.split('\n');
  let kept = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].length === 0) continue;
    kept += 1;
    if (kept === CONDITION_LIMITS.choices) return lines.slice(0, index + 1).join('\n');
  }
  return text;
}

export function parseChoices(
  text: string,
  type: ValueType,
): { values: Array<string | number>; notice: string | null; invalid: boolean } {
  const lines = text.split('\n').filter(line => line.length > 0);
  let notice: string | null = lines.length >= CONDITION_LIMITS.choices ? CHOICES_LIMIT_NOTICE : null;
  let invalid = false;
  let selected = lines;
  if (selected.length > CONDITION_LIMITS.choices) selected = selected.slice(0, CONDITION_LIMITS.choices);
  const values: Array<string | number> = [];
  for (const line of selected) {
    if (type === 'number') {
      const parsed = parseNumberText(line);
      if (parsed === null) {
        invalid = true;
        continue;
      }
      values.push(parsed);
    } else {
      const clipped = line.slice(0, CONDITION_LIMITS.value);
      if (clipped.length < line.length) notice = `A choice holds at most ${CONDITION_LIMITS.value} characters.`;
      values.push(clipped);
    }
  }
  return { values, notice, invalid };
}

export function choicesToText(values: unknown): string {
  return Array.isArray(values) ? values.map(String).join('\n') : '';
}

const DECIMAL_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function parseNumberText(text: string): number | null {
  const trimmed = text.trim();
  if (!DECIMAL_NUMBER.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return parsed === 0 ? 0 : parsed;
}



function childrenOf(node: ConditionNode): ConditionNode[] {
  return Array.isArray(node.children) ? (node.children as ConditionNode[]) : [];
}

export function nodeAt(root: unknown, path: NodePath): ConditionNode | undefined {
  let current: unknown = root;
  for (const index of path) {
    if (!isRecord(current)) return undefined;
    current = childrenOf(current)[index];
  }
  return isRecord(current) ? current : undefined;
}

function replaceAt(root: ConditionNode, path: NodePath, replacement: ConditionNode | null): ConditionNode | null {
  if (path.length === 0) return replacement;
  const [head, ...rest] = path;
  const children = childrenOf(root);
  const child = children[head as number];
  if (!child) return root;
  const nextChild = replaceAt(child, rest, replacement);
  const nextChildren = nextChild === null
    ? children.filter((_, index) => index !== head)
    : children.map((item, index) => (index === head ? nextChild : item));
  return { ...root, children: nextChildren };
}

export function updateNodeAt(root: ConditionNode, path: NodePath, replacement: ConditionNode): ConditionNode {
  return replaceAt(root, path, replacement) ?? root;
}

export function setCombinatorAt(root: ConditionNode, path: NodePath, combinator: Combinator): ConditionNode {
  const target = nodeAt(root, path);
  if (!target || !Array.isArray(target.children)) return root;
  return updateNodeAt(root, path, { ...target, op: combinator });
}

export type AddRefusal = 'group-full' | 'nodes-full' | null;

export function addRefusal(root: unknown, groupPath: NodePath | null, adding: 'condition' | 'group'): AddRefusal {
  const cost = adding === 'group' ? 2 : 1;
  if (countNodes(root) + cost > CONDITION_LIMITS.nodes) return 'nodes-full';
  if (root === undefined || groupPath === null) return null;
  const group = nodeAt(root, groupPath);
  if (group && childrenOf(group).length >= CONDITION_LIMITS.groupChildren) return 'group-full';
  return null;
}

export const ADD_REFUSAL_NOTES: Record<'group-full' | 'nodes-full', string> = {
  'group-full': `A group holds at most ${CONDITION_LIMITS.groupChildren} conditions.`,
  'nodes-full': `A condition can have at most ${CONDITION_LIMITS.nodes} parts in all, counting groups.`,
};

export function addCondition(root: ConditionNode | undefined, groupPath: NodePath): ConditionNode {
  if (root === undefined) return newLeaf();
  if (isBuilderLeaf(root) && groupPath.length === 0) return { op: 'and', children: [root, newLeaf()] };
  const group = nodeAt(root, groupPath);
  if (!group) return root;
  return updateNodeAt(root, groupPath, { ...group, children: [...childrenOf(group), newLeaf()] });
}

export function addGroup(root: ConditionNode | undefined): ConditionNode {
  const group: ConditionNode = { op: 'or', children: [newLeaf()] };
  if (root === undefined) return { op: 'and', children: [group] };
  if (isBuilderLeaf(root)) return { op: 'and', children: [root, group] };
  return { ...root, children: [...childrenOf(root), group] };
}

export function removeAt(
  root: ConditionNode,
  path: NodePath,
  place: ConditionPlace,
): ConditionNode | undefined {
  const empty = place === 'trigger' || place === 'hold_until' ? undefined : newLeaf();
  if (path.length === 0) return empty;
  let next = replaceAt(root, path, null);
  if (!next) return empty;
  const prunePath = path.slice(0, -1);
  if (prunePath.length > 0) {
    const parent = nodeAt(next, prunePath);
    if (parent && childrenOf(parent).length === 0) next = replaceAt(next, prunePath, null);
  }
  if (!next || childrenOf(next).length === 0) return empty;
  return next;
}

export function conditionLimitNotices(root: unknown): string[] {
  const notices: string[] = [];
  if (!isRecord(root)) return notices;
  if (countNodes(root) >= CONDITION_LIMITS.nodes) notices.push(ADD_REFUSAL_NOTES['nodes-full']);
  const visit = (node: ConditionNode) => {
    const children = childrenOf(node);
    if (children.length >= CONDITION_LIMITS.groupChildren && !notices.includes(ADD_REFUSAL_NOTES['group-full'])) {
      notices.push(ADD_REFUSAL_NOTES['group-full']);
    }
    for (const child of children) visit(child);
  };
  visit(root);
  return notices;
}

export function conditionLeaves(root: unknown): ConditionNode[] {
  if (!isRecord(root)) return [];
  if (Array.isArray(root.children)) return childrenOf(root).flatMap(child => conditionLeaves(child));
  return [root];
}

export function enumerateConditionSites(
  flow: { trigger: ConditionNode; nodes: readonly ConditionNode[] },
): Array<{ nodeId: string; place: ConditionPlace; value: unknown }> {
  const sites: Array<{ nodeId: string; place: ConditionPlace; value: unknown }> = [];
  if (flow.trigger.filter !== undefined) {
    sites.push({ nodeId: String(flow.trigger.id), place: 'trigger', value: flow.trigger.filter });
  }
  for (const node of flow.nodes) {
    if (node.type === 'branch' && node.condition !== undefined) {
      sites.push({ nodeId: String(node.id), place: 'branch', value: node.condition });
    } else if (node.type === 'hold_until' && node.filter !== undefined) {
      sites.push({ nodeId: String(node.id), place: 'hold_until', value: node.filter });
    } else if (node.type === 'switch' && Array.isArray(node.cases)) {
      for (const entry of node.cases) {
        if (!isRecord(entry)) continue;
        const key = entry.condition !== undefined ? 'condition' : entry.when !== undefined ? 'when' : null;
        if (key) sites.push({ nodeId: String(node.id), place: 'switch', value: entry[key] });
      }
    }
  }
  return sites;
}

export interface ConditionField {
  path: string;
  label: string;
  kind: FieldKind;
}

export function buildConditionFields(paths: readonly UpstreamPath[], place: ConditionPlace): ConditionField[] {
  if (place === 'hold_until') return [];
  const seen = new Set<string>();
  const fields: ConditionField[] = [];
  for (const item of paths) {
    if (item.group === 'functions') continue;
    let path = item.path;
    if (place === 'trigger') {
      if (!path.startsWith('trigger.')) continue;
      path = path.slice('trigger.'.length);
    }
    if (path.length === 0 || path.includes('(') || seen.has(path)) continue;
    seen.add(path);
    const source = item.sourceLabel ?? item.sourceId;
    const name = item.fieldLabel ?? path;
    fields.push({ path, label: source ? `${source} ${name}` : name, kind: fieldKindFromSchemaType(item.type) });
  }
  return fields;
}

export function modesFor(place: ConditionPlace): readonly ConditionMode[] {
  return place === 'branch' || place === 'switch' ? ['conditions', 'formula', 'json'] : ['conditions', 'json'];
}

export const MODE_LABELS: Record<ConditionMode, string> = {
  conditions: 'Conditions',
  formula: 'Formula',
  json: 'JSON',
};

export interface ModeMemory {
  conditions?: ConditionNode;
  formula?: string;
}

export interface RowDraft {
  leaf: ConditionNode;
  type?: ValueType;
  raw?: string;
}

export interface FilterDraftEntry extends CodeInputDraftEntry {
  viewKey?: string;
  mode?: ConditionMode;
  memory?: ModeMemory;
  rows?: Record<number, RowDraft>;
  jsonDraft?: boolean;
}


export function valueKey(value: unknown): string {
  return value === undefined ? 'undefined' : JSON.stringify(value);
}


export function initialModeFor(place: ConditionPlace, value: unknown): ConditionMode {
  return isFormulaCondition(value) && modesFor(place).includes('formula') ? 'formula' : 'conditions';
}

export function rememberLeavingMode(memory: ModeMemory, leaving: ConditionMode, value: unknown): ModeMemory {
  if (leaving === 'conditions' && isRecord(value) && !isFormulaCondition(value)) return { ...memory, conditions: value };
  if (leaving === 'formula' && isFormulaCondition(value)) return { ...memory, formula: value.$expr };
  return memory;
}

export function replacementConditions(memory: ModeMemory): ConditionNode {
  return memory.conditions ?? newLeaf();
}

export function formulaToShow(value: unknown, memory: ModeMemory): string {
  if (isFormulaCondition(value)) return value.$expr;
  return memory.formula ?? '';
}

export function conditionJsonView(
  value: unknown,
  draft: CodeInputDraftEntry | undefined,
  place: ConditionPlace,
): { raw: string; error: string; formatted: string } {
  const formatted = formatFilterLiteral(value, place === 'trigger');
  if (draft && draft.syncedFrom === formatted) return { raw: draft.raw, error: draft.error, formatted };
  return { raw: value === undefined ? '' : formatted, error: '', formatted };
}

export function applyConditionJsonEdit(
  raw: string,
  previousFormatted: string,
  place: ConditionPlace,
):
  | { ok: true; parsed: unknown; entry: CodeInputDraftEntry }
  | { ok: false; entry: CodeInputDraftEntry } {
  const isTrigger = place === 'trigger';
  const optional = isTrigger || place === 'hold_until';
  const fail = (error: string) => ({ ok: false as const, entry: { raw, syncedFrom: previousFormatted, error } });
  if (raw.trim() === '') {
    return optional
      ? { ok: true, parsed: undefined, entry: { raw, syncedFrom: formatFilterLiteral(undefined, isTrigger), error: '' } }
      : fail('Enter a condition.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (reason) {
    return fail(reason instanceof Error ? reason.message : 'Enter valid condition JSON.');
  }
  if (isFormulaCondition(parsed) && modesFor(place).includes('formula')) {
    return { ok: true, parsed, entry: { raw, syncedFrom: formatFilterLiteral(parsed, isTrigger), error: '' } };
  }
  const check = validateKernelFilter(parsed);
  if (!check.ok) return fail(check.error);
  return { ok: true, parsed, entry: { raw, syncedFrom: formatFilterLiteral(parsed, isTrigger), error: '' } };
}

export function conditionRowLabel(label: string, groupNumber: number | null, number: number): string {
  const base = label.replace(/\s*condition$/i, '').trim();
  const parts = [base, groupNumber === null ? '' : `group ${groupNumber}`, 'condition', String(number)].filter(part => part.length > 0);
  const joined = parts.join(' ');
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

export function leafIndexBefore(root: unknown, path: NodePath): number {
  let index = 0;
  let current: unknown = root;
  for (const step of path) {
    if (!isRecord(current)) return index;
    const children = childrenOf(current);
    for (let at = 0; at < step; at += 1) index += conditionLeaves(children[at]).length;
    current = children[step];
  }
  return index;
}

export function focusTargetAfterRemove(removedIndex: number, remaining: number): number | 'add' {
  return remaining === 0 ? 'add' : Math.min(removedIndex, remaining - 1);
}

function leafKindOf(type: string | undefined): FieldKind {
  return fieldKindFromSchemaType(type);
}

function flattenEventSample(value: unknown, prefix: string, out: ConditionField[], depth: number): void {
  if (!isRecord(value) || depth > 4) return;
  for (const [key, child] of Object.entries(value)) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const path = prefix ? `${prefix}.${key}` : key;
    const type = typeof child === 'string' ? 'string' : typeof child === 'number' ? 'number' : typeof child === 'boolean' ? 'boolean' : Array.isArray(child) ? 'array' : undefined;
    if (!out.some(field => field.path === path)) out.push({ path, label: path, kind: leafKindOf(type) });
    flattenEventSample(child, path, out, depth + 1);
  }
}

function flattenEventSchema(schema: unknown, prefix: string, out: ConditionField[], depth: number): void {
  if (!isRecord(schema) || depth > 8 || !isRecord(schema.properties)) return;
  for (const [key, child] of Object.entries(schema.properties)) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const path = `${prefix}.${key}`;
    const type = isRecord(child) && typeof child.type === 'string' ? child.type : undefined;
    if (!out.some(field => field.path === path)) out.push({ path, label: path, kind: leafKindOf(type) });
    flattenEventSchema(child, path, out, depth + 1);
  }
}

export function buildHoldUntilFields(
  node: Record<string, unknown>,
  manifests: readonly ExtensionManifest[],
  pinnedEvent?: unknown,
): ConditionField[] {
  const fields: ConditionField[] = [];
  const eventName = typeof node.eventName === 'string' ? node.eventName.trim() : '';
  for (const manifest of manifests) {
    for (const trigger of manifest.triggers ?? []) {
      if (eventName.length === 0 || trigger.eventName !== eventName) continue;
      for (const key of ['event_id', 'occurred_at', 'person_id']) {
        if (!fields.some(field => field.path === key)) fields.push({ path: key, label: key, kind: 'text' });
      }
      flattenEventSchema(trigger.propertiesSchema, 'properties', fields, 0);
    }
  }
  const sample = isRecord(pinnedEvent) && typeof pinnedEvent.matched === 'boolean' && Object.hasOwn(pinnedEvent, 'payload')
    ? pinnedEvent.payload
    : pinnedEvent;
  flattenEventSample(sample, '', fields, 0);
  return fields;
}

export function buildTriggerFilterFields(
  flow: StudioFlow,
  manifests: readonly ExtensionManifest[],
  runSteps: readonly StudioRunStep[],
  connectTools: Parameters<typeof computeUpstreamPaths>[4],
  observedSchemas: StudioObservedSchemas | null | undefined,
): ConditionField[] {
  const probe: StudioNode = { id: '__trigger_filter_probe__', type: 'noop' };
  const probed: StudioFlow = {
    ...flow,
    nodes: [...flow.nodes, probe],
    edges: [...flow.edges, { from: flow.trigger.id, port: 'out', to: probe.id }],
  };
  return buildConditionFields(computeUpstreamPaths(probed, probe.id, manifests, runSteps, connectTools, observedSchemas), 'trigger');
}
