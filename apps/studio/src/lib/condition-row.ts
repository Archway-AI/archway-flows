import { formatFilterLiteral } from './code-input-draft';
import {
  CHOICE_OPS,
  CONDITION_LIMITS,
  EMPTY_MATCH_NOTE,
  EMPTY_TEXT_NOTE,
  NUMBER_MESSAGE,
  NUMERIC_OPS,
  CHOICES_MESSAGE,
  SCALAR_OPS,
  TEXT_MATCH_MESSAGE,
  TEXT_MATCH_OPS,
  choicesToText,
  conditionLeaves,
  initialModeFor,
  operatorChoicesFor,
  operatorKeyOf,
  parseNumberText,
  pathProblem,
  storedConditionError,
  valueKey,
  type ConditionMode,
  type ConditionNode,
  type ConditionPlace,
  type FieldKind,
  type FilterDraftEntry,
  type ModeMemory,
  type OperatorKey,
  type RowDraft,
  type ValueType,
} from './condition-builder';
import type { CodeInputDraftEntry } from './code-input-draft';

export type ValueWidget = 'none' | 'choices' | 'number' | 'boolean' | 'text';
export type KindOf = (path: string) => FieldKind;

export type RowEdit =
  | { kind: 'path'; path: string }
  | { kind: 'field'; path: string }
  | { kind: 'op'; op: OperatorKey }
  | { kind: 'type'; type: ValueType }
  | { kind: 'text'; text: string }
  | { kind: 'number'; text: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'choices'; text: string }
  | { kind: 'ignoreCapitals'; on: boolean };

export interface RowResult {
  write: ConditionNode | null;
  draft: RowDraft | null;
  issue: string;
}

export interface RowView {
  leaf: ConditionNode;
  operator: OperatorKey;
  widget: ValueWidget;
  type: ValueType;
  typeMenu: boolean;
  typeOptions: readonly ValueType[];
  issue: string;
  raw: string | undefined;
  note: string;
}

function sampleOf(leaf: ConditionNode): unknown {
  return Array.isArray(leaf.values) ? leaf.values[0] : leaf.value;
}

function ownType(sample: unknown): ValueType | undefined {
  if (typeof sample === 'number') return 'number';
  if (typeof sample === 'boolean') return 'boolean';
  if (typeof sample === 'string') return 'text';
  return undefined;
}

export function naturalType(kind: FieldKind): ValueType | undefined {
  if (kind === 'number') return 'number';
  if (kind === 'boolean') return 'boolean';
  if (kind === 'text' || kind === 'list') return 'text';
  return undefined;
}

function choiceTypeOf(type: ValueType): ValueType {
  return type === 'boolean' ? 'text' : type;
}

export function rowValueType(leaf: ConditionNode, kind: FieldKind, explicit?: ValueType): ValueType {
  const op = String(leaf.op);
  if (NUMERIC_OPS.has(op)) return 'number';
  if (TEXT_MATCH_OPS.has(op)) return 'text';
  const type = explicit ?? ownType(sampleOf(leaf)) ?? naturalType(kind) ?? 'text';
  return CHOICE_OPS.has(op) ? choiceTypeOf(type) : type;
}

export function widgetFor(leaf: ConditionNode, type: ValueType): ValueWidget {
  const op = String(leaf.op);
  if (op === 'exists') return 'none';
  if (CHOICE_OPS.has(op)) return 'choices';
  if (NUMERIC_OPS.has(op)) return 'number';
  if (TEXT_MATCH_OPS.has(op)) return 'text';
  return type;
}

export function parseYesNo(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : null;
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (text === 'true' || text === 'yes' || text === '1') return true;
  if (text === 'false' || text === 'no' || text === '0') return false;
  return null;
}

function quoted(text: string): string {
  return `"${text.length > 24 ? `${text.slice(0, 24)}…` : text}"`;
}

function choiceEntries(draft: RowDraft): unknown[] {
  if (draft.raw !== undefined) return draft.raw.split('\n').filter(line => line.length > 0);
  return Array.isArray(draft.leaf.values) ? draft.leaf.values.filter(item => item !== '') : [];
}

function settleNumber(value: unknown, raw: string | undefined): { value: number } | { issue: string } {
  if (raw === undefined && typeof value === 'number' && Number.isFinite(value)) return { value: value === 0 ? 0 : value };
  const text = raw ?? (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value));
  if (text.trim() === '') return { issue: NUMBER_MESSAGE };
  const parsed = parseNumberText(text);
  return parsed === null ? { issue: `${quoted(text)} is not a number.` } : { value: parsed };
}

function choicesIssue(bad: number, total: number): string {
  if (total === 1) return 'The choice is not a number';
  return bad === 1 ? `1 of ${total} choices is not a number` : `${bad} of ${total} choices are not numbers`;
}

function settleChoices(draft: RowDraft, op: string, path: string, type: ValueType): { leaf: ConditionNode | null; issue: string } {
  const entries = choiceEntries(draft).slice(0, CONDITION_LIMITS.choices);
  if (entries.length === 0) return { leaf: null, issue: CHOICES_MESSAGE };
  if (type === 'number') {
    const parsed: number[] = [];
    for (const entry of entries) {
      const result = settleNumber(entry, typeof entry === 'string' ? entry : undefined);
      if ('value' in result) parsed.push(result.value);
    }
    if (parsed.length < entries.length) return { leaf: null, issue: choicesIssue(entries.length - parsed.length, entries.length) };
    return { leaf: { op, path, values: parsed }, issue: '' };
  }
  const texts = entries.map(entry => String(entry));
  if (texts.some(text => text.length > CONDITION_LIMITS.value)) {
    return { leaf: null, issue: `A choice holds at most ${CONDITION_LIMITS.value} characters.` };
  }
  return { leaf: { op, path, values: texts }, issue: '' };
}

export function settleRow(draft: RowDraft, kindOf: KindOf): { leaf: ConditionNode | null; issue: string } {
  const source = draft.leaf;
  const path = String(source.path ?? '');
  const problem = path.length === 0 ? '' : pathProblem(path);
  if (problem) return { leaf: null, issue: problem };
  const op = String(source.op);
  if (op === 'exists') return { leaf: { op, path, value: source.value !== false }, issue: '' };
  const type = rowValueType(source, kindOf(path), draft.type);
  if (CHOICE_OPS.has(op)) return settleChoices(draft, op, path, type);
  if (NUMERIC_OPS.has(op)) {
    const result = settleNumber(source.value, draft.raw);
    return 'value' in result ? { leaf: { op, path, value: result.value }, issue: '' } : { leaf: null, issue: result.issue };
  }
  if (TEXT_MATCH_OPS.has(op)) {
    const text = typeof source.value === 'string' ? source.value : source.value === null || source.value === undefined ? '' : String(source.value);
    if (text.length > CONDITION_LIMITS.textMatch) {
      return { leaf: null, issue: `This text is ${text.length} characters; a text match holds at most ${CONDITION_LIMITS.textMatch}.` };
    }
    if (text === '') return { leaf: null, issue: TEXT_MATCH_MESSAGE };
    const next: ConditionNode = { op, path, value: text };
    if (typeof source.caseInsensitive === 'boolean') next.caseInsensitive = source.caseInsensitive;
    return { leaf: next, issue: '' };
  }
  if (source.value === null) return { leaf: { op, path, value: null }, issue: '' };
  if (type === 'number') {
    const result = settleNumber(source.value, draft.raw);
    return 'value' in result ? { leaf: { op, path, value: result.value }, issue: '' } : { leaf: null, issue: result.issue };
  }
  if (type === 'boolean') {
    const parsed = source.value === '' ? true : parseYesNo(source.value);
    return parsed === null
      ? { leaf: null, issue: `${quoted(String(source.value))} is not yes or no.` }
      : { leaf: { op, path, value: parsed }, issue: '' };
  }
  const text = typeof source.value === 'string' ? source.value : source.value === undefined ? '' : String(source.value);
  if (text.length > CONDITION_LIMITS.value) {
    return { leaf: null, issue: `This text is ${text.length} characters; a value holds at most ${CONDITION_LIMITS.value}.` };
  }
  return { leaf: { op, path, value: text }, issue: '' };
}

export function viewRow(stored: ConditionNode, draft: RowDraft | undefined, kindOf: KindOf): RowView {
  const leaf = draft?.leaf ?? stored;
  const kind = kindOf(String(leaf.path ?? ''));
  const operator = operatorKeyOf(leaf);
  const type = rowValueType(leaf, kind, draft?.type);
  const widget = widgetFor(leaf, type);
  const op = String(leaf.op);
  const choices = CHOICE_OPS.has(op);
  const hasTypeMenu = SCALAR_OPS.has(op) || choices;
  const natural = naturalType(kind);
  const expected = natural === undefined ? undefined : choices ? choiceTypeOf(natural) : natural;
  const typeMenu = hasTypeMenu && (kind === 'unknown' || expected !== type);
  const issue = draft ? settleRow(draft, kindOf).issue : storedConditionError(stored);
  const emptyText = widget === 'text' && leaf.value === '';
  const quiet = SCALAR_OPS.has(op) && emptyText ? EMPTY_TEXT_NOTE : TEXT_MATCH_OPS.has(op) && emptyText && !draft ? EMPTY_MATCH_NOTE : '';
  return {
    leaf,
    operator,
    widget,
    type,
    typeMenu,
    typeOptions: choices ? ['text', 'number'] : ['text', 'number', 'boolean'],
    issue,
    raw: draft?.raw,
    note: quiet,
  };
}

function convertOperator(from: RowDraft, currentType: ValueType, target: OperatorKey, kind: FieldKind): RowDraft {
  const leaf = from.leaf;
  const path = String(leaf.path ?? '');
  const current = operatorKeyOf(leaf);
  if (target === current) return from;
  if (target === 'has_value' || target === 'no_value') return { leaf: { op: 'exists', path, value: target === 'has_value' } };
  if (SCALAR_OPS.has(target) && SCALAR_OPS.has(current)) return { ...from, leaf: { ...leaf, op: target } };
  if (CHOICE_OPS.has(target) && CHOICE_OPS.has(current)) return { ...from, leaf: { ...leaf, op: target } };
  if (NUMERIC_OPS.has(target) && NUMERIC_OPS.has(current)) return { ...from, leaf: { ...leaf, op: target } };
  if (TEXT_MATCH_OPS.has(target) && TEXT_MATCH_OPS.has(current)) return { ...from, leaf: { ...leaf, op: target } };
  const fromChoices = CHOICE_OPS.has(current);
  const exists = current === 'has_value' || current === 'no_value';
  const entries = fromChoices ? choiceEntries(from) : [];
  const scalar: unknown = exists ? undefined : fromChoices ? entries[0] : leaf.value;
  const type = NUMERIC_OPS.has(target) ? 'number' : TEXT_MATCH_OPS.has(target) ? 'text' : naturalType(kind) ?? currentType;
  if (CHOICE_OPS.has(target)) {
    const list = scalar === undefined || scalar === null || scalar === '' ? [] : [String(scalar)];
    return { leaf: { op: target, path, values: list }, type: choiceTypeOf(type), raw: list.join('\n') };
  }
  if (TEXT_MATCH_OPS.has(target)) {
    const text = scalar === undefined || scalar === null ? '' : String(scalar);
    return { leaf: { op: target, path, value: text, caseInsensitive: true }, type: 'text' };
  }
  if (NUMERIC_OPS.has(target)) {
    const value = typeof scalar === 'number' ? scalar : scalar === undefined || scalar === null ? '' : String(scalar);
    return { leaf: { op: target, path, value }, type: 'number', raw: typeof scalar === 'number' ? undefined : typeof value === 'string' && value !== '' ? value : undefined };
  }
  const value = scalar === undefined ? '' : scalar;
  return { leaf: { op: target, path, value }, type, raw: type === 'number' && typeof value === 'string' && value !== '' ? value : undefined };
}

function canonicalRaw(leaf: ConditionNode): string | undefined {
  if (Array.isArray(leaf.values)) return choicesToText(leaf.values);
  return typeof leaf.value === 'number' ? String(leaf.value) : undefined;
}

export function editRow(stored: ConditionNode, draft: RowDraft | undefined, edit: RowEdit, kindOf: KindOf): RowResult {
  const view = viewRow(stored, draft, kindOf);
  const leaf = view.leaf;
  const path = String(leaf.path ?? '');
  const op = String(leaf.op);
  const base: RowDraft = { leaf, type: draft?.type, raw: draft?.raw };
  let desired: RowDraft;
  switch (edit.kind) {
    case 'path':
      desired = { ...base, leaf: { ...leaf, path: edit.path } };
      break;
    case 'field': {
      const nextKind = kindOf(edit.path);
      const moved: RowDraft = { ...base, leaf: { ...leaf, path: edit.path } };
      if (nextKind === 'unknown') {
        desired = moved;
        break;
      }
      const choices = operatorChoicesFor(nextKind);
      const current = operatorKeyOf(leaf);
      if (!choices.includes(current)) {
        desired = convertOperator(moved, view.type, choices[0] ?? 'eq', nextKind);
        break;
      }
      const natural = naturalType(nextKind);
      const shaped = SCALAR_OPS.has(op) || CHOICE_OPS.has(op);
      desired = shaped && natural !== undefined && leaf.value !== null
        ? { ...moved, type: CHOICE_OPS.has(op) ? choiceTypeOf(natural) : natural }
        : moved;
      break;
    }
    case 'op':
      desired = convertOperator(base, view.type, edit.op, kindOf(path));
      break;
    case 'type':
      desired = {
        leaf,
        type: edit.type,
        raw: CHOICE_OPS.has(op) ? draft?.raw ?? choicesToText(Array.isArray(leaf.values) ? leaf.values : []) : undefined,
      };
      break;
    case 'text':
      desired = { leaf: { ...leaf, value: edit.text }, type: SCALAR_OPS.has(op) ? 'text' : draft?.type };
      break;
    case 'number': {
      const parsed = parseNumberText(edit.text);
      desired = { leaf: { ...leaf, value: parsed === null ? edit.text : parsed }, type: 'number', raw: edit.text };
      break;
    }
    case 'boolean':
      desired = { leaf: { ...leaf, value: edit.value }, type: 'boolean' };
      break;
    case 'choices':
      desired = {
        leaf: { ...leaf, values: edit.text.split('\n').filter(line => line.length > 0) },
        type: view.type,
        raw: edit.text,
      };
      break;
    default:
      desired = { ...base, leaf: { ...leaf, caseInsensitive: edit.on } };
  }
  const settled = settleRow(desired, kindOf);
  if (!settled.leaf) return { write: null, draft: desired, issue: settled.issue };
  const keep = desired.raw !== undefined && desired.raw !== canonicalRaw(settled.leaf);
  return { write: settled.leaf, draft: keep ? { leaf: settled.leaf, raw: desired.raw } : null, issue: '' };
}

export function firstRowIssue(rows: Readonly<Record<number, RowDraft>>, kindOf: KindOf): string {
  const indexes = Object.keys(rows).map(Number).sort((a, b) => a - b);
  for (const index of indexes) {
    const issue = settleRow(rows[index], kindOf).issue;
    if (issue) return issue;
  }
  return '';
}

export function remapRows(
  previous: unknown,
  next: unknown,
  rows: Readonly<Record<number, RowDraft>>,
  edited?: { index: number; draft: RowDraft | null },
): Record<number, RowDraft> {
  const before = conditionLeaves(previous);
  const after = conditionLeaves(next);
  const out: Record<number, RowDraft> = {};
  for (const [key, draft] of Object.entries(rows)) {
    const from = Number(key);
    if (edited && from === edited.index) continue;
    const leaf = before[from];
    const to = leaf === undefined ? -1 : after.indexOf(leaf);
    if (to >= 0) out[to] = draft;
  }
  if (edited?.draft) out[edited.index] = edited.draft;
  return out;
}

export interface EntryState {
  mode: ConditionMode;
  memory: ModeMemory;
  rows: Record<number, RowDraft>;
}

export function entryState(entry: FilterDraftEntry | undefined, place: ConditionPlace, value: unknown, initialMode?: ConditionMode): EntryState {
  const fresh = entry?.viewKey === valueKey(value);
  return {
    mode: fresh && entry?.mode ? entry.mode : initialMode ?? initialModeFor(place, value),
    memory: entry?.memory ?? {},
    rows: fresh ? entry?.rows ?? {} : {},
  };
}

export function buildEntry(input: {
  value: unknown;
  place: ConditionPlace;
  state: EntryState;
  kindOf: KindOf;
  previous?: FilterDraftEntry;
  json?: CodeInputDraftEntry;
}): FilterDraftEntry {
  const { value, place, state, kindOf, previous, json } = input;
  const formatted = formatFilterLiteral(value, place === 'trigger');
  const kept = previous?.jsonDraft === true && previous.syncedFrom === formatted ? previous : undefined;
  const draft = json ?? kept;
  const base: CodeInputDraftEntry = draft
    ? { raw: draft.raw, syncedFrom: draft.syncedFrom, error: draft.error }
    : { raw: value === undefined ? '' : formatted, syncedFrom: formatted, error: firstRowIssue(state.rows, kindOf) };
  const jsonDraft = json !== undefined ? json.error !== '' : kept !== undefined;
  return { ...base, viewKey: valueKey(value), mode: state.mode, memory: state.memory, rows: state.rows, ...(jsonDraft ? { jsonDraft } : {}) };
}
