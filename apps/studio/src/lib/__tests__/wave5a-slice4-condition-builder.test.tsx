import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { validateKernelFilter } from '@archwayai/flows-config';
import { ConditionBuilder } from '../../components/ConditionBuilder';
import { derivePendingFilterDraftErrors, pruneRecordByNodeIds, switchCaseDraftKey } from '../code-input-draft';
import type { StudioFlow } from '../types';
import {
  CHOICES_LIMIT_NOTICE,
  CONDITION_LEAD_INS,
  CONDITION_LIMITS,
  OPERATOR_LABELS,
  addCondition,
  addGroup,
  addRefusal,
  afterCommit,
  afterModeSwitch,
  applyConditionJsonEdit,
  buildConditionFields,
  buildHoldUntilFields,
  buildTriggerFilterFields,
  choiceTypeFor,
  classifyCondition,
  clampChoicesText,
  conditionJsonView,
  conditionLeaves,
  conditionLocalError,
  conditionRowLabel,
  currentBuilderState,
  focusTargetAfterRemove,
  hasIncompleteLeaf,
  initialBuilderState,
  isEmptyNumberLeaf,
  remapTypeHints,
  isFieldPick,
  leafIndexBefore,
  pathEditResult,
  showsEmptyFieldNote,
  showsIgnoreCapitals,
  valueKey,
  valueWidgetFor,
  withIgnoreCapitals,
  clampPath,
  describeCondition,
  enumerateConditionSites,
  formulaToShow,
  modesFor,
  operatorChoicesFor,
  operatorKeyOf,
  parseChoices,
  parseNumberText,
  rememberLeavingMode,
  removeAt,
  replacementConditions,
  setCombinatorAt,
  updateNodeAt,
  valueLimitFor,
  withOperator,
  withPath,
  type ConditionNode,
  type ConditionPlace,
  type ModeMemory,
} from '../condition-builder';

const TEMPLATE_DIRS = [
  fileURLToPath(new URL('../../../../../packages/extensions/src/templates/', import.meta.url)),
  fileURLToPath(new URL('../../../../../examples/templates/', import.meta.url)),
];

interface TemplateFlow {
  trigger: ConditionNode;
  nodes: ConditionNode[];
}

function loadTemplates(dir: string): Array<{ name: string; flow: TemplateFlow }> {
  return readdirSync(dir)
    .filter(name => name.endsWith('.flow.json'))
    .sort()
    .map(name => ({ name, flow: JSON.parse(readFileSync(`${dir}${name}`, 'utf8')) as TemplateFlow }));
}

function markup(props: Partial<Parameters<typeof ConditionBuilder>[0]> & { place: ConditionPlace; value: unknown }) {
  return renderToStaticMarkup(
    <ConditionBuilder label="Condition" onChange={() => {}} {...props} />,
  );
}

const leaf = (path: string, value: unknown = 'x', op = 'eq'): ConditionNode => ({ op, path, value });

describe('shipped templates', () => {
  it('ships the same 18 templates in both directories', () => {
    const [packaged, examples] = TEMPLATE_DIRS.map(loadTemplates);
    expect(packaged).toHaveLength(18);
    expect(examples.map(item => item.name)).toEqual(packaged.map(item => item.name));
    expect(examples.map(item => item.flow)).toEqual(packaged.map(item => item.flow));
  });

  for (const dir of TEMPLATE_DIRS) {
    it(`opens and closes every condition in ${dir.split('/').slice(-3, -1).join('/')} with zero JSON change`, () => {
      let opened = 0;
      for (const { name, flow } of loadTemplates(dir)) {
        const before = JSON.stringify(flow);
        for (const site of enumerateConditionSites(flow)) {
          const onChange = vi.fn();
          const html = renderToStaticMarkup(
            <ConditionBuilder place={site.place} label="Condition" value={site.value} onChange={onChange} />,
          );
          expect(html.length, name).toBeGreaterThan(0);
          expect(onChange, name).not.toHaveBeenCalled();
          opened += 1;
        }
        expect(JSON.stringify(flow), name).toBe(before);
      }
      expect(opened).toBeGreaterThan(0);
    });
  }

  it('fits 30 of the 35 shipped conditions in the builder and sends 5 to the fallback', () => {
    const sites = loadTemplates(TEMPLATE_DIRS[0]).flatMap(({ flow }) => enumerateConditionSites(flow));
    const kinds = sites.map(site => classifyCondition(site.value).kind);
    expect(sites).toHaveLength(35);
    expect(kinds.filter(kind => kind === 'builder')).toHaveLength(30);
    expect(kinds.filter(kind => kind === 'fallback')).toHaveLength(5);
  });

  it('shows the fallback message, a plain summary and Edit as JSON, never a partial view', () => {
    const sites = loadTemplates(TEMPLATE_DIRS[0]).flatMap(({ flow }) => enumerateConditionSites(flow));
    for (const site of sites) {
      const html = markup({ place: site.place, value: site.value });
      const fits = classifyCondition(site.value).kind === 'builder';
      if (fits) {
        expect(html).not.toContain('This condition has more detail than this view can show');
        expect(html).not.toContain('Edit as JSON');
        expect(html).toContain('data-condition-leaf');
      } else {
        expect(html).toContain('This condition has more detail than this view can show');
        expect(html).toContain('Edit as JSON');
        expect(html).not.toContain('data-condition-leaf');
        expect(html).not.toContain('Add condition');
        expect(describeCondition(site.value).length).toBeGreaterThan(0);
      }
    }
  });

  it('keeps every shipped condition valid for the kernel', () => {
    const sites = loadTemplates(TEMPLATE_DIRS[0]).flatMap(({ flow }) => enumerateConditionSites(flow));
    for (const site of sites) expect(validateKernelFilter(site.value).ok).toBe(true);
  });

  it('leaves every builder-shaped leaf unchanged by a no-op operator or field pick', () => {
    const sites = loadTemplates(TEMPLATE_DIRS[0]).flatMap(({ flow }) => enumerateConditionSites(flow));
    for (const site of sites) {
      if (classifyCondition(site.value).kind !== 'builder') continue;
      const leaves = (function collect(node: ConditionNode): ConditionNode[] {
        return Array.isArray(node.children) ? (node.children as ConditionNode[]).flatMap(collect) : [node];
      })(site.value as ConditionNode);
      for (const item of leaves) {
        expect(withOperator(item, operatorKeyOf(item), 'unknown')).toEqual(item);
        expect(withPath(item, String(item.path), 'unknown')).toEqual(item);
      }
    }
  });
});

describe('classification', () => {
  it('accepts a single leaf, a group and one level of sub-groups', () => {
    expect(classifyCondition(leaf('a'))).toEqual({ kind: 'builder', shape: 'leaf' });
    expect(classifyCondition({ op: 'and', children: [leaf('a'), leaf('b')] })).toEqual({ kind: 'builder', shape: 'group' });
    expect(classifyCondition({ op: 'or', children: [leaf('a'), { op: 'and', children: [leaf('b'), leaf('c')] }] }).kind).toBe('builder');
  });

  it('sends not, any, all, none, deeper groups and odd shapes to the fallback', () => {
    const deeper = { op: 'and', children: [{ op: 'or', children: [{ op: 'and', children: [leaf('a')] }] }] };
    const cases: unknown[] = [
      { op: 'not', child: leaf('a') },
      { op: 'any', path: 'items', where: leaf('a') },
      { op: 'all', path: 'items', where: leaf('a') },
      { op: 'none', path: 'items', where: leaf('a') },
      deeper,
      { op: 'in', path: 'a', values: ['x', 1] },
      { op: 'eq', path: 'a', value: { nested: true } },
      { op: 'and', children: [] },
    ];
    for (const value of cases) expect(classifyCondition(value).kind).toBe('fallback');
  });

  it('keeps an explicit null comparison in the builder and shows it as nothing', () => {
    const value = { op: 'eq', path: 'a', value: null };
    expect(classifyCondition(value)).toEqual({ kind: 'builder', shape: 'leaf' });
    expect(markup({ place: 'switch', value })).toContain('placeholder="Nothing (null)"');
  });

  it('recognises formulas and empty values', () => {
    expect(classifyCondition({ $expr: 'trigger.a' })).toEqual({ kind: 'formula', expr: 'trigger.a' });
    expect(classifyCondition(undefined)).toEqual({ kind: 'empty' });
  });
});

describe('operators', () => {
  const labels = (kind: Parameters<typeof operatorChoicesFor>[0]) => operatorChoicesFor(kind).map(key => OPERATOR_LABELS[key]);

  it('offers the exact operators per field type in order', () => {
    expect(labels('text')).toEqual(['is', 'is not', 'is one of', 'is not one of', 'contains', 'starts with', 'ends with', 'has a value', 'has no value']);
    expect(labels('number')).toEqual(['is', 'is not', 'is more than', 'is at least', 'is less than', 'is at most', 'is one of', 'is not one of', 'has a value', 'has no value']);
    expect(labels('boolean')).toEqual(['is', 'has a value', 'has no value']);
    expect(labels('list')).toEqual(['contains', 'has a value', 'has no value']);
    expect(labels('unknown')).toHaveLength(13);
  });

  it('never offers a date operator', () => {
    for (const kind of ['text', 'number', 'boolean', 'list', 'unknown'] as const) {
      expect(labels(kind).join(' ')).not.toMatch(/last|ago|before|after|date/i);
    }
  });

  it('maps has a value and has no value onto exists', () => {
    expect(withOperator(leaf('a'), 'has_value', 'text')).toEqual({ op: 'exists', path: 'a', value: true });
    expect(withOperator(leaf('a'), 'no_value', 'text')).toEqual({ op: 'exists', path: 'a', value: false });
    expect(operatorKeyOf({ op: 'exists', path: 'a', value: false })).toBe('no_value');
  });

  it('stores caseInsensitive true on new text matches and keeps a stored choice', () => {
    for (const key of ['contains', 'starts_with', 'ends_with'] as const) {
      expect(withOperator(leaf('a', ''), key, 'text')).toEqual({ op: key, path: 'a', value: '', caseInsensitive: true });
      expect(withOperator(leaf('a', 'vip'), key, 'text')).toEqual({ op: key, path: 'a', value: 'vip' });
    }
    const stored = { op: 'contains', path: 'a', value: 'x', caseInsensitive: false };
    expect(withOperator(stored, 'starts_with', 'text')).toEqual({ op: 'starts_with', path: 'a', value: 'x', caseInsensitive: false });
    expect(withOperator(leaf('a', 'x'), 'contains', 'list')).toEqual({ op: 'contains', path: 'a', value: 'x' });
  });

  it('shows Ignore capitals checked for new matches and the type menu for unknown fields', () => {
    const html = markup({ place: 'branch', value: { op: 'contains', path: 'a', value: 'vip', caseInsensitive: true } });
    expect(html).toContain('Ignore capitals');
    expect(html).toMatch(/type="checkbox"[^>]*checked/);
    expect(markup({ place: 'branch', value: leaf('a') })).toContain('Yes or no');
    expect(markup({ place: 'branch', value: leaf('a'), fields: [{ path: 'a', label: 'A', kind: 'text' }] })).not.toContain('Yes or no');
    expect(markup({ place: 'branch', value: leaf('a') })).not.toContain('Ignore capitals');
  });

  it('keeps values typed when the operator changes between numeric and text families', () => {
    expect(withOperator(leaf('a', 5), 'gte', 'unknown')).toEqual({ op: 'gte', path: 'a', value: 5 });
    expect(withOperator(leaf('a', 'x'), 'gt', 'unknown')).toEqual({ op: 'gt', path: 'a', value: '' });
    expect(withOperator(leaf('a', 'x'), 'in', 'text')).toEqual({ op: 'in', path: 'a', values: ['x'] });
    expect(withPath(leaf('a', true), 'b', 'list')).toEqual({ op: 'contains', path: 'b', value: '' });
  });
});

describe('help lines and lead-ins', () => {
  it('says is not and is not one of are also true when the field is empty', () => {
    const note = 'This is also true when the field is empty.';
    expect(markup({ place: 'branch', value: leaf('a', 'x', 'neq') })).toContain(note);
    expect(markup({ place: 'branch', value: { op: 'not_in', path: 'a', values: ['x'] } })).toContain(note);
    expect(markup({ place: 'branch', value: leaf('a', 'x', 'eq') })).not.toContain(note);
    expect(markup({ place: 'branch', value: { op: 'in', path: 'a', values: ['x'] } })).not.toContain(note);
  });

  it('starts the sentence differently in each place', () => {
    expect(CONDITION_LEAD_INS).toEqual({
      branch: 'Go on with "Yes" when',
      switch: 'Use this path when',
      trigger: 'Start only when',
      hold_until: 'Stop waiting when',
    });
    for (const place of ['branch', 'switch', 'trigger', 'hold_until'] as const) {
      expect(markup({ place, value: leaf('a') }).replace(/&quot;/g, '"')).toContain(CONDITION_LEAD_INS[place]);
      expect(markup({ place, value: { op: 'and', children: [leaf('a'), leaf('b')] } }).replace(/&quot;/g, '"')).toContain(CONDITION_LEAD_INS[place]);
    }
  });

  it('shows the combinator as all or any with "of these are true"', () => {
    const html = markup({ place: 'trigger', value: { op: 'or', children: [leaf('a'), leaf('b')] } });
    expect(html).toContain('>all<');
    expect(html).toContain('>any<');
    expect(html).toContain('of these are true');
    expect(html).toContain('Add condition');
    expect(html).toContain('Add group');
  });
});

describe('editing shapes', () => {
  it('keeps a single condition unwrapped when it is edited', () => {
    const edited = withOperator(leaf('a', 5, 'eq'), 'gte', 'number');
    expect(edited).toEqual({ op: 'gte', path: 'a', value: 5 });
    expect(classifyCondition(edited)).toEqual({ kind: 'builder', shape: 'leaf' });
  });

  it('wraps only when a second condition or a group is added', () => {
    const single = leaf('a');
    expect(addCondition(single, [])).toEqual({ op: 'and', children: [single, { op: 'eq', path: '', value: '' }] });
    expect(addGroup(single)).toEqual({ op: 'and', children: [single, { op: 'or', children: [{ op: 'eq', path: '', value: '' }] }] });
    expect(addCondition(undefined, [])).toEqual({ op: 'eq', path: '', value: '' });
  });

  it('round-trips one level of groups through edits', () => {
    const original: ConditionNode = { op: 'and', children: [leaf('a'), { op: 'or', children: [leaf('b'), leaf('c')] }] };
    const same = updateNodeAt(original, [1, 0], leaf('b'));
    expect(same).toEqual(original);
    const flipped = setCombinatorAt(original, [1], 'and');
    expect((flipped.children as ConditionNode[])[1].op).toBe('and');
    expect(original.children).toHaveLength(2);
    const grown = addCondition(original, [1]);
    expect(((grown.children as ConditionNode[])[1].children as ConditionNode[])).toHaveLength(3);
    expect(classifyCondition(grown).kind).toBe('builder');
  });

  it('drops a trigger filter when the last condition goes and keeps an empty row elsewhere', () => {
    expect(removeAt(leaf('a'), [], 'trigger')).toBeUndefined();
    expect(removeAt({ op: 'and', children: [leaf('a')] }, [0], 'trigger')).toBeUndefined();
    for (const place of ['branch', 'switch', 'hold_until'] as const) {
      expect(removeAt(leaf('a'), [], place)).toEqual({ op: 'eq', path: '', value: '' });
      expect(removeAt({ op: 'and', children: [leaf('a')] }, [0], place)).toEqual({ op: 'eq', path: '', value: '' });
    }
  });

  it('prunes a group that loses its last condition and keeps the rest', () => {
    const value: ConditionNode = { op: 'and', children: [leaf('a'), { op: 'or', children: [leaf('b')] }] };
    expect(removeAt(value, [1, 0], 'branch')).toEqual({ op: 'and', children: [leaf('a')] });
    expect(removeAt({ op: 'and', children: [leaf('a'), leaf('b')] }, [0], 'branch')).toEqual({ op: 'and', children: [leaf('b')] });
  });

  it('tells the user to choose a field on an empty row', () => {
    const html = markup({ place: 'branch', value: { op: 'eq', path: '', value: '' } });
    expect(html).toContain('Choose a field');
  });

  it('offers a way to add the first condition to a trigger without a filter', () => {
    const html = markup({ place: 'trigger', value: undefined });
    expect(html).toContain('Start on every event.');
    expect(html).toContain('Add condition');
  });
});

describe('kernel limits', () => {
  const manyLeaves = (count: number): ConditionNode[] => Array.from({ length: count }, (_, index) => leaf(`f${index}`));

  it('stops a group at 32 conditions and says why', () => {
    const full: ConditionNode = { op: 'and', children: manyLeaves(CONDITION_LIMITS.groupChildren) };
    expect(addRefusal(full, [], 'condition')).toBe('group-full');
    const html = markup({ place: 'branch', value: full });
    expect(html).toContain('A group holds at most 32 conditions.');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>.*?Add condition/);
    const almost: ConditionNode = { op: 'and', children: manyLeaves(31) };
    expect(addRefusal(almost, [], 'condition')).toBeNull();
  });

  it('stops at 64 nodes in all and says why', () => {
    const groups = [0, 1, 2].map(index => ({ op: 'or', children: manyLeaves(20).map((item, at) => leaf(`g${index}_${at}`)) }));
    const value: ConditionNode = { op: 'and', children: [...groups, leaf('x')] };
    expect(addRefusal(value, [], 'condition')).toBe('nodes-full');
    expect(addRefusal(value, [], 'group')).toBe('nodes-full');
    expect(markup({ place: 'branch', value })).toContain('at most 64 parts in all');
  });

  it('allows at most 64 choices', () => {
    const text = Array.from({ length: 80 }, (_, index) => `c${index}`).join('\n');
    const result = parseChoices(text, 'text');
    expect(result.values).toHaveLength(64);
    expect(result.notice).toContain('64');
  });

  it('allows at most 512 characters in a value and 256 in a text match', () => {
    expect(valueLimitFor(leaf('a'))).toBe(512);
    expect(valueLimitFor({ op: 'in', path: 'a', values: ['x'] })).toBe(512);
    for (const op of ['contains', 'starts_with', 'ends_with']) expect(valueLimitFor(leaf('a', 'x', op))).toBe(256);
    expect(markup({ place: 'branch', value: leaf('a', 'x') })).toContain('maxLength="512"');
    expect(markup({ place: 'branch', value: leaf('a', 'x', 'contains') })).toContain('maxLength="256"');
    const atLimit = markup({ place: 'branch', value: leaf('a', 'y'.repeat(256), 'contains') });
    expect(atLimit).toContain('A text match holds at most 256 characters.');
    const valueAtLimit = markup({ place: 'branch', value: leaf('a', 'y'.repeat(512)) });
    expect(valueAtLimit).toContain('A value holds at most 512 characters.');
  });

  it('allows at most 8 parts in a field path', () => {
    expect(clampPath('a.b.c.d.e.f.g.h').path).toBe('a.b.c.d.e.f.g.h');
    const clamped = clampPath('a.b.c.d.e.f.g.h.i.j');
    expect(clamped.path).toBe('a.b.c.d.e.f.g.h');
    expect(clamped.notice).toContain('8 parts');
  });
});

describe('mode menu', () => {
  it('offers Conditions, Formula and JSON on branch and switch', () => {
    for (const place of ['branch', 'switch'] as const) {
      expect(modesFor(place)).toEqual(['conditions', 'formula', 'json']);
      const html = markup({ place, value: leaf('a') });
      expect(html).toContain('>Conditions<');
      expect(html).toContain('>Formula<');
      expect(html).toContain('>JSON<');
    }
  });

  it('offers only Conditions and JSON on trigger and hold_until', () => {
    for (const place of ['trigger', 'hold_until'] as const) {
      expect(modesFor(place)).toEqual(['conditions', 'json']);
      const html = markup({ place, value: leaf('a') });
      expect(html).toContain('>Conditions<');
      expect(html).toContain('>JSON<');
      expect(html).not.toContain('>Formula<');
    }
  });

  it('renders the JSON of the stored value and the formula text in their modes', () => {
    const json = markup({ place: 'branch', value: leaf('a'), initialMode: 'json' });
    expect(json).toContain('&quot;op&quot;: &quot;eq&quot;');
    const formula = markup({ place: 'branch', value: { $expr: 'trigger.total > 5' }, initialMode: 'formula' });
    expect(formula).toContain('trigger.total &gt; 5');
  });

  it('opens a formula condition in Formula mode on branch but not on trigger', () => {
    const html = markup({ place: 'branch', value: { $expr: 'trigger.total > 5' } });
    expect(html).toContain('data-mode="formula"');
  });

  it('keeps the previous mode draft when switching, until the next edit', () => {
    const structured = { op: 'and', children: [leaf('a'), leaf('b')] };
    let memory: ModeMemory = rememberLeavingMode({}, 'conditions', structured);
    expect(memory.conditions).toEqual(structured);
    const afterFormulaEdit = { $expr: 'trigger.total > 5' };
    expect(replacementConditions(memory)).toEqual(structured);
    memory = rememberLeavingMode(memory, 'formula', afterFormulaEdit);
    expect(memory.formula).toBe('trigger.total > 5');
    expect(formulaToShow(structured, memory)).toBe('trigger.total > 5');
    expect(formulaToShow(afterFormulaEdit, {})).toBe('trigger.total > 5');
    expect(formulaToShow(structured, {})).toBe('');
    expect(rememberLeavingMode(memory, 'json', structured)).toBe(memory);
  });

  it('accepts a formula in JSON mode on branch and switch only', () => {
    const raw = JSON.stringify({ $expr: 'trigger.total > 5' });
    expect(applyConditionJsonEdit(raw, '', 'branch').ok).toBe(true);
    expect(applyConditionJsonEdit(raw, '', 'switch').ok).toBe(true);
    expect(applyConditionJsonEdit(raw, '', 'trigger').ok).toBe(false);
    expect(applyConditionJsonEdit(raw, '', 'hold_until').ok).toBe(false);
  });

  it('rejects broken JSON and kernel-invalid filters without losing the typed text', () => {
    const broken = applyConditionJsonEdit('{', 'prev', 'branch');
    expect(broken.ok).toBe(false);
    expect(broken.entry.raw).toBe('{');
    expect(broken.entry.syncedFrom).toBe('prev');
    const invalid = applyConditionJsonEdit('{"op":"eq","path":"","value":1}', 'prev', 'branch');
    expect(invalid.ok).toBe(false);
    expect(invalid.entry.error.length).toBeGreaterThan(0);
  });

  it('clears a trigger filter from empty JSON and refuses it elsewhere', () => {
    const cleared = applyConditionJsonEdit('', 'prev', 'trigger');
    expect(cleared.ok && cleared.parsed).toBeUndefined();
    expect(applyConditionJsonEdit('', 'prev', 'branch').ok).toBe(false);
  });
});

describe('field list and preview', () => {
  const paths = [
    { path: 'trigger.properties.total', type: 'number', group: 'typed' as const, sourceLabel: 'order', fieldLabel: 'Total price' },
    { path: 'steps.get.output.status', type: 'string', group: 'recorded' as const },
    { path: 'now()', group: 'functions' as const },
  ];

  it('maps schema types and strips the trigger prefix for trigger filters', () => {
    expect(buildConditionFields(paths, 'branch').map(field => [field.path, field.kind])).toEqual([
      ['trigger.properties.total', 'number'],
      ['steps.get.output.status', 'text'],
    ]);
    expect(buildConditionFields(paths, 'trigger').map(field => field.path)).toEqual(['properties.total']);
    expect(buildConditionFields(paths, 'hold_until')).toEqual([]);
    expect(buildConditionFields(paths, 'branch')[0].label).toBe('order Total price');
  });

  it('uses the known type to narrow operators', () => {
    const html = markup({
      place: 'branch',
      value: leaf('trigger.properties.total', 5),
      fields: buildConditionFields(paths, 'branch'),
    });
    expect(html).toContain('is at least');
    expect(html).not.toContain('starts with');
  });

  it('reports True or False for the test data when a context exists', () => {
    const value = leaf('trigger.total', 5, 'gte');
    expect(markup({ place: 'branch', value, previewContext: { trigger: { total: 9 } } })).toContain('True for the test data');
    expect(markup({ place: 'branch', value, previewContext: { trigger: { total: 1 } } })).toContain('False for the test data');
    expect(markup({ place: 'branch', value })).not.toContain('for the test data');
    expect(markup({ place: 'branch', value: { op: 'eq', path: '', value: '' }, previewContext: {} })).not.toContain('for the test data');
  });
});

describe('review fixes: field typing', () => {
  it('coerces the value to the chosen number field in withPath', () => {
    expect(withPath(leaf('a', '7'), 'trigger.score', 'number')).toEqual({ op: 'eq', path: 'trigger.score', value: 7 });
    expect(withPath(leaf('a', 'abc'), 'trigger.score', 'number')).toEqual({ op: 'eq', path: 'trigger.score', value: '' });
    expect(withPath(leaf('a', true), 'trigger.score', 'number')).toEqual({ op: 'eq', path: 'trigger.score', value: '' });
    expect(withPath(leaf('a', 3, 'gt'), 'trigger.score', 'number')).toEqual({ op: 'gt', path: 'trigger.score', value: 3 });
  });

  it('coerces the value to the chosen boolean, text and list fields in withPath', () => {
    expect(withPath(leaf('a', 'false'), 'trigger.ok', 'boolean')).toEqual({ op: 'eq', path: 'trigger.ok', value: false });
    expect(withPath(leaf('a', 'true'), 'trigger.ok', 'boolean')).toEqual({ op: 'eq', path: 'trigger.ok', value: true });
    expect(withPath(leaf('a', 5), 'trigger.name', 'text')).toEqual({ op: 'eq', path: 'trigger.name', value: '5' });
    expect(withPath(leaf('a', 5), 'trigger.tags', 'list')).toEqual({ op: 'contains', path: 'trigger.tags', value: '5' });
    expect(withPath(leaf('a', 3, 'gt'), 'trigger.name', 'text')).toEqual({ op: 'eq', path: 'trigger.name', value: '3' });
    expect(withPath({ op: 'in', path: 'a', values: ['4', '5'] }, 'b', 'number')).toEqual({ op: 'in', path: 'b', values: [4, 5] });
  });

  it('keeps unknown fields and null comparisons untouched in withPath', () => {
    expect(withPath(leaf('a', 5), 'zzz', 'unknown')).toEqual(leaf('zzz', 5));
    expect(withPath({ op: 'eq', path: 'a', value: null }, 'b', 'number')).toEqual({ op: 'eq', path: 'b', value: null });
  });

  it('picks the value widget strictly by field kind', () => {
    expect(valueWidgetFor(leaf('a', 'x'), 'number')).toBe('number');
    expect(valueWidgetFor(leaf('a', 5), 'text')).toBe('text');
    expect(valueWidgetFor(leaf('a', 5), 'list')).toBe('text');
    expect(valueWidgetFor(leaf('a', 'x'), 'boolean')).toBe('boolean');
    expect(valueWidgetFor(leaf('a', true), 'unknown')).toBe('boolean');
    expect(valueWidgetFor(leaf('a', 5), 'unknown')).toBe('number');
    expect(valueWidgetFor(leaf('a', 'x'), 'unknown')).toBe('text');
    expect(valueWidgetFor(leaf('a', 1, 'gt'), 'unknown')).toBe('number');
    expect(valueWidgetFor({ op: 'exists', path: 'a', value: true }, 'text')).toBe('none');
    expect(valueWidgetFor({ op: 'in', path: 'a', values: ['x'] }, 'number')).toBe('choices');
  });

  it('renders a number input, a Yes or no menu or a text input from the field kind', () => {
    const fields = [
      { path: 'n', label: 'N', kind: 'number' as const },
      { path: 'b', label: 'B', kind: 'boolean' as const },
      { path: 't', label: 'T', kind: 'text' as const },
    ];
    const number = markup({ place: 'branch', value: leaf('n', ''), fields });
    expect(number).toContain('inputMode="decimal"');
    expect(number).toContain('Enter a number.');
    const boolean = markup({ place: 'branch', value: leaf('b', true), fields });
    expect(boolean).toContain('<option value="true"');
    expect(boolean).not.toContain('inputMode="decimal"');
    const text = markup({ place: 'branch', value: leaf('t', 5), fields });
    expect(text).not.toContain('inputMode="decimal"');
    expect(text).toContain('value="5"');
  });

  it('chooses the choice type from the field kind', () => {
    expect(choiceTypeFor({ op: 'in', path: 'a', values: ['x'] }, 'number')).toBe('number');
    expect(choiceTypeFor({ op: 'in', path: 'a', values: [1] }, 'text')).toBe('text');
    expect(choiceTypeFor({ op: 'in', path: 'a', values: [1] }, 'unknown')).toBe('number');
  });

  it('initialises a text value when switching from has a value to is on an unknown field', () => {
    const exists = { op: 'exists', path: 'a', value: true };
    expect(withOperator(exists, 'eq', 'unknown')).toEqual({ op: 'eq', path: 'a', value: '' });
    expect(withOperator(exists, 'neq', 'unknown')).toEqual({ op: 'neq', path: 'a', value: '' });
    expect(withOperator(exists, 'in', 'unknown')).toEqual({ op: 'in', path: 'a', values: [''] });
  });
});

describe('review fixes: operators and null', () => {
  it('keeps null across is and is not', () => {
    const eqNull = { op: 'eq', path: 'a', value: null };
    const neqNull = withOperator(eqNull, 'neq', 'unknown');
    expect(neqNull).toEqual({ op: 'neq', path: 'a', value: null });
    expect(withOperator(neqNull, 'eq', 'unknown')).toEqual(eqNull);
    expect(withOperator(eqNull, 'neq', 'text')).toEqual(neqNull);
  });

  it('hides the empty field line for a null comparison only', () => {
    expect(showsEmptyFieldNote({ op: 'neq', path: 'a', value: null })).toBe(false);
    expect(showsEmptyFieldNote({ op: 'neq', path: 'a', value: 'x' })).toBe(true);
    expect(showsEmptyFieldNote({ op: 'not_in', path: 'a', values: ['x'] })).toBe(true);
    expect(markup({ place: 'branch', value: { op: 'neq', path: 'a', value: null } })).not.toContain('also true when the field is empty');
    expect(markup({ place: 'branch', value: { op: 'neq', path: 'a', value: 'x' } })).toContain('also true when the field is empty');
  });

  it('never switches Ignore capitals on for an existing condition', () => {
    expect(withOperator(leaf('a', 'vip'), 'contains', 'text')).toEqual({ op: 'contains', path: 'a', value: 'vip' });
    expect(withOperator({ op: 'contains', path: 'a', value: 'x' }, 'starts_with', 'text')).toEqual({ op: 'starts_with', path: 'a', value: 'x' });
    expect(withOperator({ op: 'contains', path: 'a', value: 'x', caseInsensitive: true }, 'ends_with', 'text')).toEqual({ op: 'ends_with', path: 'a', value: 'x', caseInsensitive: true });
    expect(withOperator(leaf('a', ''), 'contains', 'unknown')).toEqual({ op: 'contains', path: 'a', value: '', caseInsensitive: true });
  });

  it('tracks an explicit false when Ignore capitals is unticked and keeps it on operator switches', () => {
    const on = { op: 'contains', path: 'a', value: 'x', caseInsensitive: true };
    const off = withIgnoreCapitals(on, false);
    expect(off).toEqual({ op: 'contains', path: 'a', value: 'x', caseInsensitive: false });
    expect(withOperator(off, 'starts_with', 'text')).toEqual({ op: 'starts_with', path: 'a', value: 'x', caseInsensitive: false });
    expect(withIgnoreCapitals(off, true).caseInsensitive).toBe(true);
    expect(validateKernelFilter(off).ok).toBe(true);
  });

  it('shows Ignore capitals on list fields and in the summary', () => {
    const list = [{ path: 'tags', label: 'Tags', kind: 'list' as const }];
    const html = markup({ place: 'branch', value: { op: 'contains', path: 'tags', value: 'vip', caseInsensitive: true }, fields: list });
    expect(html).toContain('Ignore capitals');
    expect(showsIgnoreCapitals({ op: 'contains', path: 'tags', value: 'x' })).toBe(true);
    expect(showsIgnoreCapitals(leaf('a'))).toBe(false);
    expect(describeCondition({ op: 'contains', path: 'a', value: 'x', caseInsensitive: true })).toBe('a contains "x" (ignore capitals)');
    expect(describeCondition({ op: 'contains', path: 'a', value: 'x' })).toBe('a contains "x"');
    expect(describeCondition({ op: 'not', child: { op: 'starts_with', path: 'a', value: 'x', caseInsensitive: true } })).toContain('(ignore capitals)');
  });
});

describe('review fixes: path editing', () => {
  it('leaves operator and value alone while typing and coerces only when committed', () => {
    const typed = pathEditResult(leaf('a', 'x'), 'trigger.person_id', 'text', false);
    expect(typed).toEqual(leaf('trigger.person_id', 'x'));
    const typedNumber = pathEditResult(leaf('a', 'x', 'contains'), 'trigger.score', 'number', false);
    expect(typedNumber).toEqual(leaf('trigger.score', 'x', 'contains'));
    expect(pathEditResult(leaf('a', 'x', 'contains'), 'trigger.score', 'number', true)).toEqual(withPath(leaf('a', 'x', 'contains'), 'trigger.score', 'number'));
    expect(withPath(leaf('a', 'x', 'contains'), 'trigger.score', 'number').op).toBe('eq');
  });

  it('treats a datalist pick as a commit and typing as an edit', () => {
    expect(isFieldPick(undefined)).toBe(true);
    expect(isFieldPick('insertReplacementText')).toBe(true);
    expect(isFieldPick('insertText')).toBe(false);
    expect(isFieldPick('deleteContentBackward')).toBe(false);
    expect(isFieldPick('insertFromPaste')).toBe(false);
  });

  it('reports the path depth notice from the raw input', () => {
    const nine = 'a.b.c.d.e.f.g.h.i';
    const result = clampPath(nine);
    expect(result.path).toBe('a.b.c.d.e.f.g.h');
    expect(result.notice).toBe('A field path has at most 8 parts separated by dots.');
    expect(clampPath(result.path).notice).toBeNull();
  });
});

describe('review fixes: numbers and choices', () => {
  it('accepts decimal numbers only and normalises negative zero', () => {
    expect(parseNumberText('')).toBeNull();
    expect(parseNumberText('   ')).toBeNull();
    expect(parseNumberText('0x10')).toBeNull();
    expect(parseNumberText('0b10')).toBeNull();
    expect(parseNumberText('0o7')).toBeNull();
    expect(parseNumberText('Infinity')).toBeNull();
    expect(parseNumberText('5x')).toBeNull();
    expect(parseNumberText('.')).toBeNull();
    expect(parseNumberText('-')).toBeNull();
    expect(parseNumberText('12')).toBe(12);
    expect(parseNumberText(' -3.5 ')).toBe(-3.5);
    expect(parseNumberText('1e3')).toBe(1000);
    expect(parseNumberText('.5')).toBe(0.5);
    expect(Object.is(parseNumberText('-0'), 0)).toBe(true);
    expect(Object.is(parseNumberText('-0.0'), 0)).toBe(true);
  });

  it('rejects non-decimal number choices', () => {
    expect(parseChoices('0x10\n5', 'number')).toMatchObject({ values: [5], invalid: true });
    expect(parseChoices('-0', 'number').values).toEqual([0]);
    expect(Object.is(parseChoices('-0', 'number').values[0], 0)).toBe(true);
  });

  it('keeps an emptied number in the builder as an incomplete condition', () => {
    const cleared = { op: 'gt', path: 'a', value: '' };
    expect(classifyCondition(cleared)).toEqual({ kind: 'builder', shape: 'leaf' });
    expect(hasIncompleteLeaf(cleared)).toBe(true);
    expect(isEmptyNumberLeaf(cleared)).toBe(true);
    expect(validateKernelFilter(cleared).ok).toBe(false);
    expect(conditionLocalError(cleared, [])).toBe('Enter a number.');
    expect(conditionLocalError({ op: 'and', children: [leaf('a'), cleared] }, [])).toBe('Enter a number.');
    expect(conditionLocalError(leaf('n', ''), [{ path: 'n', label: 'N', kind: 'number' }])).toBe('Enter a number.');
    expect(conditionLocalError(leaf('n', 5), [{ path: 'n', label: 'N', kind: 'number' }])).toBe('');
    const html = markup({ place: 'branch', value: cleared });
    expect(html).toContain('Enter a number.');
    expect(html).toContain('data-condition-leaf');
    expect(html).not.toContain('value="5"');
  });

  it('hard clamps a choice list at 64 lines and shows the limit notice', () => {
    const many = Array.from({ length: 70 }, (_, index) => `v${index}`).join('\n');
    const clamped = clampChoicesText(many);
    expect(clamped.split('\n')).toHaveLength(64);
    expect(clamped.endsWith('v63')).toBe(true);
    expect(parseChoices(clamped, 'text').values).toHaveLength(64);
    expect(parseChoices(clamped, 'text').notice).toBe(CHOICES_LIMIT_NOTICE);
    expect(parseChoices('a\nb', 'text').notice).toBeNull();
    expect(clampChoicesText('a\nb\n')).toBe('a\nb\n');
    const html = markup({ place: 'branch', value: { op: 'in', path: 'a', values: Array.from({ length: 64 }, (_, index) => `v${index}`) } });
    expect(html).toContain('A list of choices holds at most 64 entries.');
  });

  it('sends choice lists with empty or multi-line entries to the fallback', () => {
    expect(classifyCondition({ op: 'in', path: 'a', values: ['a', ''] }).kind).toBe('fallback');
    expect(classifyCondition({ op: 'not_in', path: 'a', values: ['a\nb'] }).kind).toBe('fallback');
    expect(classifyCondition({ op: 'in', path: 'a', values: ['a', 'b'] }).kind).toBe('builder');
    const html = markup({ place: 'branch', value: { op: 'in', path: 'a', values: ['a', ''] } });
    expect(html).toContain('This condition has more detail than this view can show');
    expect(html).not.toContain('data-condition-leaf');
    expect(markup({ place: 'branch', value: { op: 'in', path: 'a', values: ['a\nb'] } })).toContain('Edit as JSON');
  });
});

describe('review fixes: modes and drafts', () => {
  const formula = { $expr: 'trigger.total > 5' };

  it('says the condition is a formula instead of showing stale conditions', () => {
    const html = markup({ place: 'branch', value: formula, initialMode: 'conditions' });
    expect(html).toContain('This condition is currently a formula');
    expect(html).toContain('Replace with conditions');
    expect(html).not.toContain('No condition yet.');
    expect(html).not.toContain('Start on every event.');
    expect(html).not.toContain('data-condition-leaf');
    const trigger = markup({ place: 'trigger', value: formula });
    expect(trigger).toContain('This condition is currently a formula');
    expect(trigger).not.toContain('Start on every event.');
  });

  it('opens a formula in the Formula mode with no empty-state text', () => {
    const html = markup({ place: 'branch', value: formula });
    expect(html).toContain('data-mode="formula"');
    expect(html).not.toContain('No condition yet.');
  });

  it('shows no test evaluation for a formula under Conditions', () => {
    const html = markup({ place: 'branch', value: formula, initialMode: 'conditions', previewContext: { trigger: { total: 9 } } });
    expect(html).not.toContain('for the test data');
  });

  it('replaces a formula with the remembered conditions or a new row', () => {
    const structured = { op: 'and', children: [leaf('a'), leaf('b')] };
    const memory = rememberLeavingMode({}, 'conditions', structured);
    expect(replacementConditions(memory)).toEqual(structured);
    expect(replacementConditions({})).toEqual({ op: 'eq', path: '', value: '' });
  });

  it('keeps conditions, formula and JSON drafts across mode switches', () => {
    const entry = { raw: '{', syncedFrom: 'prev', error: 'Unexpected end' };
    const structured = leaf('a');
    let state = initialBuilderState('branch', structured);
    expect(state.mode).toBe('conditions');
    state = { ...state, memory: { ...state.memory, json: entry } };
    state = afterModeSwitch(state, 'json', structured);
    expect(state.mode).toBe('json');
    expect(state.memory.conditions).toEqual(structured);
    expect(state.memory.json).toEqual(entry);
    state = afterModeSwitch(state, 'formula', structured);
    state = afterModeSwitch(state, 'conditions', structured);
    expect(state.memory.json).toEqual(entry);
    expect(state.memory.conditions).toEqual(structured);
    const withFormula = afterCommit(state, formula, { raw: 'x', syncedFrom: 'x', error: '' });
    const left = afterModeSwitch({ ...withFormula, mode: 'formula' }, 'conditions', formula);
    expect(left.memory.formula).toBe('trigger.total > 5');
    expect(left.memory.conditions).toEqual(structured);
    expect(afterModeSwitch(state, state.mode, structured)).toBe(state);
  });

  it('resets local drafts when the stored value changes from outside', () => {
    const structured = leaf('a');
    const entry = { raw: '{', syncedFrom: 'prev', error: 'Unexpected end' };
    const state = { ...initialBuilderState('branch', structured), mode: 'json' as const, memory: { json: entry } };
    expect(currentBuilderState(state, 'branch', structured)).toBe(state);
    const undone = currentBuilderState(state, 'branch', leaf('b'));
    expect(undone.memory).toEqual({});
    expect(undone.mode).toBe('conditions');
    expect(undone.synced).toBe(valueKey(leaf('b')));
    const redoneToFormula = currentBuilderState(state, 'branch', formula);
    expect(redoneToFormula.mode).toBe('formula');
    const committed = afterCommit(state, leaf('c'), { raw: 'r', syncedFrom: 'r', error: '' });
    expect(currentBuilderState(committed, 'branch', leaf('c'))).toBe(committed);
    expect(valueKey(undefined)).toBe('undefined');
  });

  it('never shows a stale broken JSON draft once the value no longer matches it', () => {
    const entry = { raw: '{', syncedFrom: JSON.stringify(leaf('a'), null, 2), error: 'Unexpected end' };
    expect(conditionJsonView(leaf('a'), entry, 'branch')).toMatchObject({ raw: '{', error: 'Unexpected end' });
    const view = conditionJsonView(leaf('b'), entry, 'branch');
    expect(view.error).toBe('');
    expect(view.raw).toBe(JSON.stringify(leaf('b'), null, 2));
  });

  it('shows an empty placeholder instead of a made-up filter for a trigger without one', () => {
    const view = conditionJsonView(undefined, undefined, 'trigger');
    expect(view.raw).toBe('');
    const html = markup({ place: 'trigger', value: undefined, initialMode: 'json' });
    expect(html).toContain('placeholder="{}"');
    expect(html).not.toContain('exists');
    expect(html).not.toContain('properties');
    expect(applyConditionJsonEdit('{', view.formatted, 'trigger').entry.syncedFrom).toBe(view.formatted);
  });
});

describe('review fixes: Save blocking drafts', () => {
  const brokenSwitch = {
    id: 'route',
    type: 'switch',
    cases: [
      { port: 'a', condition: leaf('x') },
      { port: 'b', condition: leaf('y') },
    ],
  };
  const flowOf = (trigger: Record<string, unknown>, nodes: Array<Record<string, unknown>>) => ({
    trigger: { id: 'start', type: 'webhook', ...trigger },
    nodes: nodes.map(node => ({ id: String(node.id), type: String(node.type), ...node })),
  });

  it('blocks Save for broken JSON in any switch case', () => {
    const entry = applyConditionJsonEdit('{', JSON.stringify(leaf('y'), null, 2), 'switch').entry;
    const clean = derivePendingFilterDraftErrors(flowOf({}, [brokenSwitch]), {});
    expect(clean).toEqual({});
    const second = derivePendingFilterDraftErrors(flowOf({}, [brokenSwitch]), { [switchCaseDraftKey('route', 1)]: entry });
    expect(second.route).toBeTruthy();
    const first = derivePendingFilterDraftErrors(
      flowOf({}, [brokenSwitch]),
      { [switchCaseDraftKey('route', 0)]: { ...entry, syncedFrom: JSON.stringify(leaf('x'), null, 2) } },
    );
    expect(first.route).toBeTruthy();
  });

  it('ignores a switch draft once the case value has moved on', () => {
    const entry = { raw: '{', syncedFrom: JSON.stringify(leaf('old'), null, 2), error: 'Unexpected end' };
    expect(derivePendingFilterDraftErrors(flowOf({}, [brokenSwitch]), { [switchCaseDraftKey('route', 0)]: entry })).toEqual({});
  });

  it('reads the when key of a switch case too', () => {
    const node = { id: 'route', type: 'switch', cases: [{ port: 'a', when: leaf('x') }] };
    const entry = { raw: '{', syncedFrom: JSON.stringify(leaf('x'), null, 2), error: 'Unexpected end' };
    expect(derivePendingFilterDraftErrors(flowOf({}, [node]), { [switchCaseDraftKey('route', 0)]: entry }).route).toBeTruthy();
  });

  it('blocks Save for broken JSON on a trigger that has no filter yet', () => {
    const view = conditionJsonView(undefined, undefined, 'trigger');
    const entry = applyConditionJsonEdit('{', view.formatted, 'trigger').entry;
    expect(derivePendingFilterDraftErrors(flowOf({}, []), { start: entry }).start).toBeTruthy();
    expect(derivePendingFilterDraftErrors(flowOf({}, []), {})).toEqual({});
  });

  it('keeps switch case drafts when pruning drafts by node id', () => {
    const drafts = {
      [switchCaseDraftKey('route', 0)]: { raw: '{', syncedFrom: '', error: 'x' },
      [switchCaseDraftKey('gone', 0)]: { raw: '{', syncedFrom: '', error: 'x' },
      route: { raw: '{', syncedFrom: '', error: 'x' },
    };
    const pruned = pruneRecordByNodeIds(drafts, [{ id: 'route' }]);
    expect(Object.keys(pruned).sort()).toEqual(['route', 'route:case:0']);
  });

  it('wires the switch cases and trigger into the draft channel', () => {
    const inspector = readFileSync(fileURLToPath(new URL('../../components/NodeInspector.tsx', import.meta.url)), 'utf8');
    expect(inspector).toContain('draft={filterDrafts[switchCaseDraftKey(node.id, index)]}');
    expect(inspector).toContain('onDraftChange={entry => setFilterDrafts(current => ({ ...current, [switchCaseDraftKey(node.id, index)]: entry }))}');
    expect(inspector).toContain('draft={filterDrafts[node.id]}');
  });
});

describe('review fixes: trigger and hold_until fields', () => {
  const manifests = [
    {
      triggers: [
        {
          eventName: 'order.created',
          propertiesSchema: { properties: { total: { type: 'number' }, vip: { type: 'boolean' }, tags: { type: 'array' } } },
        },
      ],
    },
  ] as never;
  const flow = {
    schema: 'x',
    slug: 'f',
    title: 'F',
    trigger: { id: 'start', type: 'connections_event', eventName: 'order.created' },
    nodes: [],
    edges: [],
  } as unknown as StudioFlow;

  it('lists the trigger event fields with their types', () => {
    const fields = buildTriggerFilterFields(flow, manifests, [], [], undefined);
    const byPath = Object.fromEntries(fields.map(field => [field.path, field.kind]));
    expect(byPath.event_id).toBe('text');
    expect(byPath.person_id).toBe('text');
    expect(byPath['properties.total']).toBe('number');
    expect(byPath['properties.vip']).toBe('boolean');
    expect(byPath['properties.tags']).toBe('list');
    expect(flow.nodes).toHaveLength(0);
    expect(flow.edges).toHaveLength(0);
  });

  it('shows the typed field picker on a trigger filter', () => {
    const fields = buildTriggerFilterFields(flow, manifests, [], [], undefined);
    const html = markup({ place: 'trigger', value: leaf('properties.total', 5, 'gt'), fields });
    expect(html).toContain('<datalist');
    expect(html).toContain('value="properties.total"');
    expect(html).toContain('is more than');
  });

  it('lists the resume event fields for hold_until from the manifest and the pinned event', () => {
    const fields = buildHoldUntilFields({ eventName: 'order.created' }, manifests, { properties: { note: 'hi', count: 2, on: true } });
    const byPath = Object.fromEntries(fields.map(field => [field.path, field.kind]));
    expect(byPath['properties.total']).toBe('number');
    expect(byPath['properties.note']).toBe('text');
    expect(byPath['properties.count']).toBe('number');
    expect(byPath['properties.on']).toBe('boolean');
    expect(buildHoldUntilFields({ eventName: 'other' }, manifests)).toEqual([]);
    const envelope = buildHoldUntilFields({}, [] as never, { matched: true, payload: { amount: 3 } });
    expect(envelope.map(field => field.path)).toEqual(['amount']);
    const html = markup({ place: 'hold_until', value: leaf('properties.total', 5, 'gt'), fields });
    expect(html).toContain('<datalist');
  });

  it('offers the start only when filter on the server enforced trigger types only', () => {
    const inspector = readFileSync(fileURLToPath(new URL('../../components/NodeInspector.tsx', import.meta.url)), 'utf8');
    const line = inspector.split('\n').find(row => row.includes('const TRIGGER_FILTER_TYPES')) ?? '';
    const listed = [...line.matchAll(/'([a-z_]+)'/g)].map(match => match[1]).sort();
    expect(listed).toEqual(['chat', 'connections_event', 'form', 'poll', 'webhook']);
    expect(line).not.toContain('mcp_tool');
    expect(line).not.toContain('email');
  });
});

describe('review fixes: previews', () => {
  const context = { trigger: { total: 9 } };
  const fallbackValue = { op: 'not', child: leaf('trigger.total', 5, 'gte') };

  it('keeps the live preview in the fallback view', () => {
    expect(markup({ place: 'branch', value: fallbackValue, previewContext: context })).toContain('False for the test data');
  });

  it('keeps the live preview in JSON mode', () => {
    const html = markup({ place: 'branch', value: leaf('trigger.total', 5, 'gte'), previewContext: context, initialMode: 'json' });
    expect(html).toContain('True for the test data');
  });

  it('shows the preview for a hold_until filter', () => {
    const html = markup({ place: 'hold_until', value: leaf('payload.total', 5, 'gte'), previewContext: { payload: { total: 9 } } });
    expect(html).toContain('True for the test data');
  });

  it('hides the preview for an incomplete condition and in Formula mode', () => {
    expect(markup({ place: 'branch', value: { op: 'gt', path: 'a', value: '' }, previewContext: context })).not.toContain('for the test data');
    expect(markup({ place: 'branch', value: leaf('trigger.total', 5, 'gte'), previewContext: context, initialMode: 'formula' })).not.toContain('for the test data');
  });

  it('feeds hold_until a preview from its own pinned event', () => {
    const inspector = readFileSync(fileURLToPath(new URL('../../components/NodeInspector.tsx', import.meta.url)), 'utf8');
    expect(inspector).toContain("node.type === 'hold_until' && Object.hasOwn(flow.pinData ?? {}, node.id)");
  });
});

describe('review fixes: rows, labels and focus', () => {
  it('labels rows without a doubled word', () => {
    expect(conditionRowLabel('Condition', null, 1)).toBe('Condition 1');
    expect(conditionRowLabel('Condition', 1, 2)).toBe('Group 1 condition 2');
    expect(conditionRowLabel('Trigger filter', null, 3)).toBe('Trigger filter condition 3');
    expect(conditionRowLabel('Path vip', 2, 1)).toBe('Path vip group 2 condition 1');
    const html = markup({ place: 'branch', value: leaf('a') });
    expect(html).toContain('aria-label="Condition 1 field"');
    expect(html).toContain('aria-label="Condition 1 operator"');
    expect(html).toContain('aria-label="Remove Condition 1"');
    expect(html).not.toMatch(/Condition condition/i);
    expect(html).not.toContain('  field');
    const group = markup({ place: 'branch', value: { op: 'and', children: [leaf('a'), { op: 'or', children: [leaf('b')] }] } });
    expect(group).toContain('aria-label="Condition 1 field"');
    expect(group).toContain('aria-label="Group 2 condition 1 field"');
  });

  it('surfaces Choose a field in local validation for an empty path', () => {
    expect(conditionLocalError({ op: 'eq', path: '', value: '' }, [])).toBe('Choose a field');
    expect(conditionLocalError({ op: 'and', children: [leaf('a'), { op: 'eq', path: '', value: 1 }] }, [])).toBe('Choose a field');
    expect(conditionLocalError(leaf('a'), [])).toBe('');
    expect(conditionLocalError(undefined, [])).toBe('');
    expect(markup({ place: 'branch', value: { op: 'eq', path: '', value: '' } })).toContain('Choose a field');
  });

  it('moves focus to the neighbouring condition or the add button after a removal', () => {
    expect(focusTargetAfterRemove(0, 0)).toBe('add');
    expect(focusTargetAfterRemove(0, 2)).toBe(0);
    expect(focusTargetAfterRemove(2, 2)).toBe(1);
    expect(focusTargetAfterRemove(1, 3)).toBe(1);
    const root = { op: 'and', children: [leaf('a'), { op: 'or', children: [leaf('b'), leaf('c')] }, leaf('d')] };
    expect(leafIndexBefore(root, [0])).toBe(0);
    expect(leafIndexBefore(root, [1])).toBe(1);
    expect(leafIndexBefore(root, [1, 1])).toBe(2);
    expect(leafIndexBefore(root, [2])).toBe(3);
    const after = removeAt(root, [1, 1], 'branch');
    expect(focusTargetAfterRemove(leafIndexBefore(root, [1, 1]), conditionLeaves(after).length)).toBe(2);
    expect(focusTargetAfterRemove(0, conditionLeaves(removeAt(leaf('a'), [], 'trigger')).length)).toBe('add');
    expect(focusTargetAfterRemove(0, conditionLeaves(removeAt(leaf('a'), [], 'branch')).length)).toBe(0);
  });

  it('marks the field inputs and the add button for focus', () => {
    const html = markup({ place: 'branch', value: leaf('a') });
    expect(html).toContain('data-condition-field');
    expect(html).toContain('data-condition-add');
    expect(markup({ place: 'trigger', value: undefined })).toContain('data-condition-add');
  });
});

describe('review fixes: layout', () => {
  const css = readFileSync(fileURLToPath(new URL('../../studio.css', import.meta.url)), 'utf8');

  it('gives the value box its own full width track when a type menu shows', () => {
    const rule = css.slice(css.indexOf('.studio-condition-value-row.has-type {'));
    expect(rule.slice(0, rule.indexOf('}'))).toContain('grid-template-columns: minmax(0, 1fr) minmax(0, 1fr)');
    const value = css.slice(css.indexOf('.studio-condition-value-row.has-type > .studio-condition-value'));
    expect(value.slice(0, value.indexOf('}'))).toContain('grid-column: 1 / -1');
  });

  it('keeps the group combinator select inline beside the lead text', () => {
    const rule = css.slice(css.indexOf('.studio-condition-lead select.studio-condition-combinator'));
    const body = rule.slice(0, rule.indexOf('}'));
    expect(body).toContain('width: auto');
    expect(body).not.toContain('100%');
  });
});

describe('review fixes: choice, null, undo and formula-draft edge cases', () => {
  const numberField = [{ path: 'n', label: 'N', kind: 'number' as const }];
  const flowOf = (trigger: Record<string, unknown>, nodes: Array<Record<string, unknown>>) => ({
    trigger: { id: 'start', type: 'webhook', ...trigger },
    nodes: nodes.map(node => ({ id: String(node.id), type: String(node.type), ...node })),
  });
  const lonely = { op: 'in', path: 'a', values: [''] };

  it('P1-1 keeps a lone empty choice row in the builder, incomplete and blocking Save', () => {
    const switched = withOperator({ op: 'eq', path: 'a', value: '' }, 'in', 'unknown');
    expect(switched).toEqual(lonely);
    expect(classifyCondition(switched)).toEqual({ kind: 'builder', shape: 'leaf' });
    expect(classifyCondition({ op: 'not_in', path: 'a', values: [''] }).kind).toBe('builder');
    expect(conditionLocalError(switched, [])).toBe('Add at least one choice.');
    expect(hasIncompleteLeaf(switched)).toBe(true);
    expect(classifyCondition({ op: 'in', path: 'a', values: ['a', ''] }).kind).toBe('fallback');
    expect(classifyCondition({ op: 'in', path: 'a', values: ['a\nb'] }).kind).toBe('fallback');
    expect(classifyCondition({ op: 'in', path: 'a', values: [] }).kind).toBe('fallback');
    const html = markup({ place: 'branch', value: switched });
    expect(html).toContain('Add at least one choice.');
    expect(html).not.toContain('more detail than this view can show');
  });

  it('P1-2 keeps an explicitly chosen Number type on an unknown field when the box is cleared', () => {
    const cleared = { op: 'eq', path: 'u', value: '' };
    expect(valueWidgetFor(cleared, 'unknown')).toBe('text');
    expect(valueWidgetFor(cleared, 'unknown', 'number')).toBe('number');
    expect(conditionLocalError(cleared, [], { 0: 'number' })).toBe('Enter a number.');
    expect(conditionLocalError(cleared, [])).toBe('');
    expect(choiceTypeFor({ op: 'in', path: 'u', values: [''] }, 'unknown', 'number')).toBe('number');
    expect(valueWidgetFor({ op: 'eq', path: 'u', value: 'abc' }, 'unknown', 'number')).toBe('text');
    const row = { op: 'and', children: [leaf('a'), cleared] };
    expect(conditionLocalError(row, [], { 1: 'number' })).toBe('Enter a number.');
    const remapped = remapTypeHints(row, { op: 'and', children: [row.children[1]] }, { 1: 'number' });
    expect(remapped).toEqual({ 0: 'number' });
    const edited = { op: 'and', children: [row.children[0], { ...cleared }] };
    expect(remapTypeHints(row, edited, { 1: 'number' })).toEqual({ 1: 'number' });
    expect(remapTypeHints(row, edited, {}, { index: 1, type: 'number' })).toEqual({ 1: 'number' });
  });

  it('P1-3 blocks Save from the stored incomplete rows even when local drafts are cleared', () => {
    const blocked = (flow: ReturnType<typeof flowOf>) => Object.values(derivePendingFilterDraftErrors(flow, {}));
    expect(blocked(flowOf({ filter: leaf('') }, []))).toEqual(['Choose a field']);
    expect(blocked(flowOf({}, [{ id: 'b', type: 'branch', condition: { op: 'and', children: [leaf('a'), { op: 'gt', path: 'n', value: '' }] } }]))).toEqual(['Enter a number.']);
    expect(blocked(flowOf({}, [{ id: 'h', type: 'hold_until', eventName: 'x', filter: lonely }]))).toEqual(['Add at least one choice.']);
    expect(blocked(flowOf({}, [{ id: 's', type: 'switch', cases: [{ port: 'a', condition: leaf('x') }, { port: 'b', condition: lonely }] }]))).toEqual(['Add at least one choice.']);
    expect(blocked(flowOf({ filter: leaf('a') }, [{ id: 'b', type: 'branch', condition: leaf('a') }]))).toEqual([]);
    expect(blocked(flowOf({}, [{ id: 'b', type: 'branch', condition: { $expr: 'true' } }]))).toEqual([]);
  });

  it('P1-4 still blocks Save for invalid JSON typed over a stored formula', () => {
    const formula = { $expr: 'trigger.a == 1' };
    const formatted = JSON.stringify(formula, null, 2);
    const entry = applyConditionJsonEdit('{bad', formatted, 'branch').entry;
    const flow = flowOf({}, [{ id: 'b', type: 'branch', condition: formula }]);
    expect(derivePendingFilterDraftErrors(flow, {})).toEqual({});
    expect(derivePendingFilterDraftErrors(flow, { b: entry }).b).toBeTruthy();
  });

  it('P2-5 treats null as valid on a Number field and shows Nothing (null) on a Yes or no field', () => {
    expect(conditionLocalError({ op: 'eq', path: 'n', value: null }, numberField)).toBe('');
    expect(conditionLocalError({ op: 'neq', path: 'n', value: null }, numberField)).toBe('');
    expect(conditionLocalError({ op: 'gt', path: 'n', value: null }, numberField)).toBe('Enter a number.');
    const numberHtml = markup({ place: 'branch', value: { op: 'eq', path: 'n', value: null }, fields: numberField });
    expect(numberHtml).not.toContain('Enter a number.');
    expect(numberHtml).toContain('Nothing (null)');
    const flag = [{ path: 'f', label: 'F', kind: 'boolean' as const }];
    const flagHtml = markup({ place: 'branch', value: { op: 'eq', path: 'f', value: null }, fields: flag });
    expect(flagHtml).toContain('Nothing (null)');
    expect(flagHtml).not.toContain('<option value="true" selected');
    expect(markup({ place: 'branch', value: { op: 'eq', path: 'f', value: true }, fields: flag })).not.toContain('Nothing (null)');
  });

  it('P2-6 never fabricates zero when moving between operators or fields', () => {
    expect(withOperator({ op: 'eq', path: 'n', value: '' }, 'gt', 'number')).toEqual({ op: 'gt', path: 'n', value: '' });
    expect(withOperator({ op: 'exists', path: 'n', value: true }, 'gt', 'number')).toEqual({ op: 'gt', path: 'n', value: '' });
    expect(withOperator({ op: 'eq', path: 'n', value: '' }, 'in', 'number')).toEqual({ op: 'in', path: 'n', values: [''] });
    expect(withPath({ op: 'in', path: 'a', values: ['abc'] }, 'n', 'number')).toEqual({ op: 'in', path: 'n', values: [''] });
    expect(withPath({ op: 'in', path: 'a', values: ['abc', '2'] }, 'n', 'number')).toEqual({ op: 'in', path: 'n', values: [''] });
    expect(withPath({ op: 'in', path: 'a', values: ['1', '2'] }, 'n', 'number')).toEqual({ op: 'in', path: 'n', values: [1, 2] });
    expect(conditionLocalError(withPath({ op: 'in', path: 'a', values: ['abc'] }, 'n', 'number'), numberField)).toBe('Add at least one choice.');
  });

  it('P2-7 reports non-numeric or emptied choice lists instead of dropping lines', () => {
    expect(parseChoices('abc\n2', 'number')).toMatchObject({ values: [2], invalid: true });
    expect(parseChoices('', 'text').values).toEqual([]);
    const html = markup({ place: 'branch', value: { op: 'in', path: 'n', values: [''] }, fields: numberField });
    expect(html).toContain('Add at least one choice.');
    const source = readFileSync(fileURLToPath(new URL('../../components/ConditionBuilder.tsx', import.meta.url)), 'utf8');
    expect(source).toContain("result.invalid || result.values.length === 0 ? [''] : result.values");
    expect(conditionLocalError({ op: 'in', path: 'n', values: [''] }, numberField)).toBe('Add at least one choice.');
  });

  it('P2-8 hides the live test preview while the JSON draft is broken', () => {
    const value = leaf('a', 'x');
    const context = { a: 'x' };
    expect(markup({ place: 'branch', value, previewContext: context })).toContain('True for the test data');
    const formatted = JSON.stringify(value, null, 2);
    const entry = applyConditionJsonEdit('{bad', formatted, 'branch').entry;
    const broken = markup({ place: 'branch', value, previewContext: context, draft: entry, initialMode: 'json' });
    expect(broken).not.toContain('True for the test data');
    expect(broken).not.toContain('False for the test data');
    expect(markup({ place: 'branch', value: lonely, previewContext: context })).not.toContain('for the test data');
  });
});

describe('source hygiene', () => {
  const sources = ['../../components/ConditionBuilder.tsx', '../condition-builder.ts', './wave5a-slice4-condition-builder.test.tsx'].map(rel =>
    readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'),
  );

  it('uses no hex colors and no comments in the new files', () => {
    for (const source of sources) {
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source).not.toMatch(/^\s*\/\//m);
      expect(source).not.toMatch(/\/\*/);
    }
  });
});
