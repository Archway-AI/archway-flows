import { describe, expect, it } from 'vitest';
import { validateKernelFilter } from '@archwayai/flows-config';
import { filterBlockerMessage } from '../code-input-draft';
import {
  buildHoldUntilFields,
  conditionRowLabel,
  pathProblem,
  removeAt,
  storedConditionError,
  type ConditionNode,
  type FieldKind,
  type FilterDraftEntry,
} from '../condition-builder';
import {
  buildEntry,
  editRow,
  entryState,
  firstRowIssue,
  parseYesNo,
  remapRows,
  settleRow,
  viewRow,
  type KindOf,
} from '../condition-row';

const kinds: Record<string, FieldKind> = { n: 'number', t: 'text', b: 'boolean', l: 'list' };
const kindOf: KindOf = path => kinds[path] ?? 'unknown';
const leaf = (path: string, value: unknown = '', op = 'eq'): ConditionNode => ({ op, path, value });

describe('path rule', () => {
  const cases = ['order.total', 'a', '_x', 'a-b.c_d', 'order total', 'items.0.title', 'a..b', '.a', 'a.', '', '1a', 'a b', '__proto__', 'a.constructor', `${'a'.repeat(65)}`, 'a.b.c.d.e.f.g.h', 'a.b.c.d.e.f.g.h.i'];

  it('agrees with the kernel on every sample path', () => {
    for (const path of cases) {
      const kernel = validateKernelFilter({ op: 'exists', path, value: true }).ok;
      expect(pathProblem(path) === '', path).toBe(kernel);
    }
  });

  it('explains each refusal in plain words', () => {
    expect(pathProblem('order total')).toContain('no spaces');
    expect(pathProblem('items.0.title')).toContain('list position');
    expect(pathProblem('a..b')).toContain('empty part');
    expect(pathProblem('.a')).toContain('empty part');
    expect(pathProblem('a.')).toContain('empty part');
    expect(pathProblem('')).toBe('Choose a field');
    expect(pathProblem('a.b.c.d.e.f.g.h.i')).toContain('at most 8 parts');
  });

  it('blocks Save for a stored path the kernel refuses', () => {
    expect(storedConditionError(leaf('order total', 'x'))).toContain('no spaces');
    expect(storedConditionError(leaf('order.total', 'x'))).toBe('');
    expect(storedConditionError({ op: 'and', children: [leaf('a', 1), leaf('a..b', 1)] })).toContain('empty part');
  });
});

describe('stored rows that are unfinished', () => {
  it('blocks numbers and choices without a value and leaves a stored empty text match alone', () => {
    expect(storedConditionError({ op: 'starts_with', path: 'a', value: '' })).toBe('');
    expect(viewRow({ op: 'starts_with', path: 'a', value: '' }, undefined, kindOf).note).toBe('An empty text matches every value.');
    expect(storedConditionError({ op: 'gt', path: 'a', value: '' })).toBe('Enter a number.');
    expect(storedConditionError({ op: 'in', path: 'a', values: [''] })).toBe('Add at least one choice.');
    expect(storedConditionError({ op: 'eq', path: '', value: 'x' })).toBe('Choose a field');
  });

  it('lets is and is not with an empty text save and says so quietly', () => {
    expect(storedConditionError(leaf('a', ''))).toBe('');
    expect(storedConditionError(leaf('a', '', 'neq'))).toBe('');
    expect(viewRow(leaf('a', ''), undefined, kindOf).note).toBe('Matches only an empty text');
    expect(viewRow(leaf('a', 'x'), undefined, kindOf).note).toBe('');
  });

  it('uses one function for the workspace and the builder', () => {
    const entry: FilterDraftEntry = { raw: '{', syncedFrom: JSON.stringify(leaf('a', 1), null, 2), error: 'Broken' };
    expect(filterBlockerMessage(leaf('a', 1), entry, false)).toBe('Broken');
    expect(filterBlockerMessage(leaf('a', 2), entry, false)).toBe('');
    expect(filterBlockerMessage({ op: 'gt', path: 'a', value: '' }, undefined, false)).toBe('Enter a number.');
  });
});

describe('type menu on a list of choices', () => {
  const route = { op: 'in', path: 'u', values: ['a', 'b', 'c'] };

  it('keeps the raw choices, writes nothing and counts what does not fit', () => {
    const result = editRow(route, undefined, { kind: 'type', type: 'number' }, kindOf);
    expect(result.write).toBeNull();
    expect(result.issue).toBe('3 of 3 choices are not numbers');
    expect(result.draft?.raw).toBe('a\nb\nc');
    expect(viewRow(route, result.draft ?? undefined, kindOf).raw).toBe('a\nb\nc');
  });

  it('counts only the entries that do not fit', () => {
    const mixed = { op: 'in', path: 'u', values: ['1', 'x', 'y'] };
    expect(editRow(mixed, undefined, { kind: 'type', type: 'number' }, kindOf).issue).toBe('2 of 3 choices are not numbers');
    const one = { op: 'in', path: 'u', values: ['1', '2', 'y'] };
    expect(editRow(one, undefined, { kind: 'type', type: 'number' }, kindOf).issue).toBe('1 of 3 choices is not a number');
  });

  it('writes numbers when every entry fits and strings when going back to text', () => {
    const fits = editRow({ op: 'in', path: 'u', values: ['1', '2'] }, undefined, { kind: 'type', type: 'number' }, kindOf);
    expect(fits.write).toEqual({ op: 'in', path: 'u', values: [1, 2] });
    const back = editRow({ op: 'in', path: 'u', values: [1, 2] }, undefined, { kind: 'type', type: 'text' }, kindOf);
    expect(back.write).toEqual({ op: 'in', path: 'u', values: ['1', '2'] });
  });

  it('never writes an empty list', () => {
    const result = editRow({ op: 'in', path: 'u', values: [1, 2] }, undefined, { kind: 'choices', text: '' }, kindOf);
    expect(result.write).toBeNull();
    expect(result.issue).toBe('Add at least one choice.');
  });
});

describe('typing numbers into a list', () => {
  it('keeps [1, 2] numeric through a lone minus sign', () => {
    const stored = { op: 'in', path: 'u', values: [1, 2] };
    const minus = editRow(stored, undefined, { kind: 'choices', text: '1\n2\n-' }, kindOf);
    expect(minus.write).toBeNull();
    expect(minus.issue).toBe('1 of 3 choices is not a number');
    const five = editRow(stored, minus.draft ?? undefined, { kind: 'choices', text: '1\n2\n-5' }, kindOf);
    expect(five.write).toEqual({ op: 'in', path: 'u', values: [1, 2, -5] });
    expect(five.draft).toBeNull();
  });

  it('keeps the typed text while it is valid but not canonical', () => {
    const stored = { op: 'in', path: 'u', values: [1, 2] };
    const result = editRow(stored, undefined, { kind: 'choices', text: '1\n2\n' }, kindOf);
    expect(result.write).toEqual({ op: 'in', path: 'u', values: [1, 2] });
    expect(result.draft?.raw).toBe('1\n2\n');
  });
});

describe('single values keep what is stored', () => {
  it('shows a stored false on a Yes or no field as the text false with a type menu', () => {
    const view = viewRow(leaf('b', 'false'), undefined, kindOf);
    expect(view.widget).toBe('text');
    expect(view.leaf.value).toBe('false');
    expect(view.typeMenu).toBe(true);
    expect(view.type).toBe('text');
  });

  it('shows a stored 500 text on a number field as text with a type menu', () => {
    const view = viewRow(leaf('n', '500'), undefined, kindOf);
    expect(view.widget).toBe('text');
    expect(view.type).toBe('text');
    expect(view.typeMenu).toBe(true);
  });

  it('shows no type menu when the stored type fits the field', () => {
    expect(viewRow(leaf('n', 5), undefined, kindOf).typeMenu).toBe(false);
    expect(viewRow(leaf('b', true), undefined, kindOf).typeMenu).toBe(false);
    expect(viewRow(leaf('t', 'x'), undefined, kindOf).typeMenu).toBe(false);
    expect(viewRow(leaf('u', 'x'), undefined, kindOf).typeMenu).toBe(true);
  });

  it('maps no, 0 and false to No and yes, 1 and true to Yes', () => {
    for (const word of ['no', '0', 'false', ' No ']) {
      expect(editRow(leaf('u', word), undefined, { kind: 'type', type: 'boolean' }, kindOf).write).toEqual(leaf('u', false));
    }
    for (const word of ['yes', '1', 'true', '']) {
      expect(editRow(leaf('u', word), undefined, { kind: 'type', type: 'boolean' }, kindOf).write).toEqual(leaf('u', true));
    }
    expect(parseYesNo('maybe')).toBeNull();
  });

  it('refuses a text that is neither yes nor no and keeps it in the box', () => {
    const result = editRow(leaf('u', 'maybe'), undefined, { kind: 'type', type: 'boolean' }, kindOf);
    expect(result.write).toBeNull();
    expect(result.issue).toBe('"maybe" is not yes or no.');
    expect(result.draft?.leaf.value).toBe('maybe');
  });

  it('refuses text that is no number and keeps it in the box', () => {
    const result = editRow(leaf('u', 'abc'), undefined, { kind: 'type', type: 'number' }, kindOf);
    expect(result.write).toBeNull();
    expect(result.issue).toBe('"abc" is not a number.');
    expect(viewRow(leaf('u', 'abc'), result.draft ?? undefined, kindOf).raw).toBeUndefined();
    expect(viewRow(leaf('u', 'abc'), result.draft ?? undefined, kindOf).leaf.value).toBe('abc');
  });

  it('turns a typed number text into a number only when it parses', () => {
    expect(editRow(leaf('u', 5, 'gt'), undefined, { kind: 'number', text: '-' }, kindOf).write).toBeNull();
    expect(editRow(leaf('u', 5, 'gt'), undefined, { kind: 'number', text: '-7' }, kindOf).write).toEqual(leaf('u', -7, 'gt'));
  });
});

describe('changing field, operator and type', () => {
  it('does nothing when the path did not change', () => {
    const stored = leaf('n', 500, 'gte');
    const result = editRow(stored, undefined, { kind: 'field', path: 'n' }, kindOf);
    expect(result.write).toEqual(stored);
    expect(result.draft).toBeNull();
  });

  it('keeps is at least 500 when a letter is typed and deleted on a text field name', () => {
    const stored = leaf('t', 500, 'gte');
    const typed = editRow(stored, undefined, { kind: 'path', path: 'tx' }, kindOf);
    expect(typed.write).toEqual(leaf('tx', 500, 'gte'));
    const back = editRow(typed.write ?? stored, undefined, { kind: 'path', path: 't' }, kindOf);
    expect(back.write).toEqual(stored);
  });

  it('moves a text value to a number field only when it fits', () => {
    const fits = editRow(leaf('u', '12'), undefined, { kind: 'field', path: 'n' }, kindOf);
    expect(fits.write).toEqual(leaf('n', 12));
    const misses = editRow(leaf('u', 'vip'), undefined, { kind: 'field', path: 'n' }, kindOf);
    expect(misses.write).toBeNull();
    expect(misses.issue).toBe('"vip" is not a number.');
    expect(misses.draft?.leaf.path).toBe('n');
  });

  it('keeps a fresh row pending until a number is typed for a number field', () => {
    const picked = editRow(leaf('', ''), undefined, { kind: 'field', path: 'n' }, kindOf);
    expect(picked.write).toBeNull();
    expect(picked.issue).toBe('Enter a number.');
    const typed = editRow(leaf('', ''), picked.draft ?? undefined, { kind: 'number', text: '5' }, kindOf);
    expect(typed.write).toEqual(leaf('n', 5));
  });

  it('writes a Yes default for a fresh row on a Yes or no field', () => {
    expect(editRow(leaf('', ''), undefined, { kind: 'field', path: 'b' }, kindOf).write).toEqual(leaf('b', true));
  });

  it('changes the operator on a field that no longer offers it', () => {
    const result = editRow(leaf('t', 5, 'gte'), undefined, { kind: 'field', path: 't' }, kindOf);
    expect(result.write).toEqual(leaf('t', '5'));
    const moved = editRow(leaf('u', 5, 'gte'), undefined, { kind: 'field', path: 't' }, kindOf);
    expect(moved.write).toEqual(leaf('t', '5'));
  });

  it('turns Ignore capitals on whenever the operator becomes a text match', () => {
    for (const key of ['contains', 'starts_with', 'ends_with'] as const) {
      const typed = editRow(leaf('t', 'vip'), undefined, { kind: 'op', op: key }, kindOf);
      expect(typed.write).toEqual({ op: key, path: 't', value: 'vip', caseInsensitive: true });
      const empty = editRow(leaf('t', ''), undefined, { kind: 'op', op: key }, kindOf);
      expect(empty.write).toBeNull();
      expect(empty.draft?.leaf).toEqual({ op: key, path: 't', value: '', caseInsensitive: true });
      expect(empty.issue).toBe('Enter the text to look for.');
    }
    const list = editRow(leaf('l', 'a'), undefined, { kind: 'op', op: 'contains' }, kindOf);
    expect(list.write).toEqual({ op: 'contains', path: 'l', value: 'a', caseInsensitive: true });
  });

  it('keeps the stored Ignore capitals value between text matches', () => {
    const stored = { op: 'contains', path: 't', value: 'x', caseInsensitive: false };
    expect(editRow(stored, undefined, { kind: 'op', op: 'starts_with' }, kindOf).write).toEqual({ ...stored, op: 'starts_with' });
    const plain = { op: 'ends_with', path: 't', value: 'x' };
    expect(editRow(plain, undefined, { kind: 'op', op: 'contains' }, kindOf).write).toEqual({ ...plain, op: 'contains' });
  });

  it('does not cut a long value when is becomes contains', () => {
    const long = 'x'.repeat(300);
    const result = editRow(leaf('t', long), undefined, { kind: 'op', op: 'contains' }, kindOf);
    expect(result.write).toBeNull();
    expect(result.issue).toBe('This text is 300 characters; a text match holds at most 256.');
    expect(result.draft?.leaf.value).toBe(long);
  });

  it('carries the first choice or the value across operator families', () => {
    expect(editRow({ op: 'in', path: 'u', values: ['a', 'b'] }, undefined, { kind: 'op', op: 'eq' }, kindOf).write).toEqual(leaf('u', 'a'));
    expect(editRow(leaf('u', 'a'), undefined, { kind: 'op', op: 'in' }, kindOf).write).toEqual({ op: 'in', path: 'u', values: ['a'] });
    expect(editRow(leaf('u', 3), undefined, { kind: 'op', op: 'not_in' }, kindOf).write).toEqual({ op: 'not_in', path: 'u', values: [3] });
    expect(editRow(leaf('u', ''), undefined, { kind: 'op', op: 'in' }, kindOf).issue).toBe('Add at least one choice.');
    expect(editRow(leaf('u', 'x'), undefined, { kind: 'op', op: 'has_value' }, kindOf).write).toEqual({ op: 'exists', path: 'u', value: true });
  });

  it('settles a draft that has a bad path without writing it', () => {
    const result = editRow(leaf('a', 'x'), undefined, { kind: 'path', path: 'order total' }, kindOf);
    expect(result.write).toBeNull();
    expect(result.issue).toContain('no spaces');
    expect(settleRow({ leaf: leaf('items.0.title', 'x') }, kindOf).issue).toContain('list position');
    expect(settleRow({ leaf: leaf('a..b', 'x') }, kindOf).issue).toContain('empty part');
  });
});

describe('row drafts and the entry', () => {
  it('moves pending rows with their conditions and drops removed ones', () => {
    const first = leaf('a', 1);
    const second = leaf('b', 2);
    const third = leaf('c', 3);
    const before = { op: 'and', children: [first, second, third] };
    const after = { op: 'and', children: [second, third] };
    const rows = { 0: { leaf: first }, 1: { leaf: second }, 2: { leaf: third } };
    expect(remapRows(before, after, rows)).toEqual({ 0: { leaf: second }, 1: { leaf: third } });
    const edited = remapRows(before, before, rows, { index: 1, draft: { leaf: leaf('b', 9) } });
    expect(edited[1].leaf.value).toBe(9);
    expect(remapRows(before, before, rows, { index: 1, draft: null })[1]).toBeUndefined();
  });

  it('reports the first row issue in order', () => {
    const rows = { 1: { leaf: leaf('a..b', 1) }, 0: { leaf: leaf('', 1) } };
    expect(firstRowIssue(rows, kindOf)).toContain('empty part');
    expect(firstRowIssue({ 0: rows[0] }, kindOf)).toBe('');
    expect(firstRowIssue({ 1: { leaf: leaf('a..b', 1) } }, kindOf)).toContain('empty part');
  });

  it('drops rows and the mode when the stored value changed outside but keeps the older versions', () => {
    const value = leaf('a', 1);
    const state = entryState(undefined, 'branch', value);
    const entry = buildEntry({
      value,
      place: 'branch',
      state: { ...state, mode: 'formula', memory: { conditions: value, formula: 'x' }, rows: { 0: { leaf: leaf('a', 'z', 'gt'), raw: 'z' } } },
      kindOf,
    });
    expect(entry.error).toBe('"z" is not a number.');
    const same = entryState(entry, 'branch', value);
    expect(same.mode).toBe('formula');
    expect(Object.keys(same.rows)).toEqual(['0']);
    const moved = entryState(entry, 'branch', leaf('a', 2));
    expect(moved.mode).toBe('conditions');
    expect(moved.rows).toEqual({});
    expect(moved.memory).toEqual({ conditions: value, formula: 'x' });
  });
});

describe('removing the last condition', () => {
  it('removes the filter of a trigger and of Wait for event', () => {
    expect(removeAt(leaf('a', 1), [], 'trigger')).toBeUndefined();
    expect(removeAt(leaf('a', 1), [], 'hold_until')).toBeUndefined();
    expect(removeAt({ op: 'and', children: [leaf('a', 1)] }, [0], 'hold_until')).toBeUndefined();
    expect(removeAt(leaf('a', 1), [], 'branch')).toEqual({ op: 'eq', path: '', value: '' });
  });
});

describe('labels and event fields', () => {
  it('labels rows without a doubled word and numbers groups by their own ordinal', () => {
    expect(conditionRowLabel('Condition', null, 1)).toBe('Condition 1');
    expect(conditionRowLabel('Condition', 1, 2)).toBe('Group 1 condition 2');
    expect(conditionRowLabel('Trigger filter', null, 3)).toBe('Trigger filter condition 3');
    expect(conditionRowLabel('Path vip', 2, 1)).toBe('Path vip group 2 condition 1');
  });

  it('lists the resume event fields from the manifest and the pinned event', () => {
    const manifests = [
      { triggers: [{ eventName: 'order.created', propertiesSchema: { properties: { total: { type: 'number' } } } }] },
    ] as never;
    const fields = buildHoldUntilFields({ eventName: 'order.created' }, manifests, { properties: { note: 'hi', count: 2, on: true } });
    const byPath = Object.fromEntries(fields.map(field => [field.path, field.kind]));
    expect(byPath['properties.total']).toBe('number');
    expect(byPath['properties.note']).toBe('text');
    expect(byPath['properties.count']).toBe('number');
    expect(byPath['properties.on']).toBe('boolean');
    expect(buildHoldUntilFields({ eventName: 'other' }, manifests)).toEqual([]);
  });
});
