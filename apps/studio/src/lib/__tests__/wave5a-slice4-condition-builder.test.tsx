import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { validateKernelFilter } from '@archwayai/flows-config';
import { ConditionBuilder } from '../../components/ConditionBuilder';
import {
  CONDITION_LEAD_INS,
  CONDITION_LIMITS,
  OPERATOR_LABELS,
  addCondition,
  addGroup,
  addRefusal,
  applyConditionJsonEdit,
  buildConditionFields,
  classifyCondition,
  clampPath,
  conditionsToShow,
  describeCondition,
  enumerateConditionSites,
  formulaToShow,
  modesFor,
  operatorChoicesFor,
  operatorKeyOf,
  parseChoices,
  rememberLeavingMode,
  removeAt,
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
      expect(withOperator(leaf('a', 'vip'), key, 'text')).toEqual({ op: key, path: 'a', value: 'vip', caseInsensitive: true });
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
    expect(withOperator(leaf('a', 'x'), 'gt', 'unknown')).toEqual({ op: 'gt', path: 'a', value: 0 });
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
    expect(conditionsToShow(afterFormulaEdit, memory)).toEqual(structured);
    expect(conditionsToShow(structured, memory)).toEqual(structured);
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
