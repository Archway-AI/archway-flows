import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConditionBuilder } from '../../components/ConditionBuilder';
import { FlowsStudioWorkspace } from '../../components/FlowsStudioWorkspace';
import { classifyCondition, enumerateConditionSites, type ConditionField } from '../condition-builder';
import type { StudioDataSource, StudioFlow } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Json = Record<string, unknown>;

const TEMPLATE_ROOT = resolve(import.meta.dirname, '../../../../../packages/extensions/src/templates');

const manifests = [
  {
    triggers: [
      {
        eventName: 'order.created',
        propertiesSchema: {
          properties: {
            total: { type: 'number' },
            vip: { type: 'boolean' },
            tags: { type: 'array' },
            name: { type: 'string' },
          },
        },
      },
    ],
  },
];

let active: { root: Root; host: HTMLElement } | null = null;

beforeEach(() => {
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
});

afterEach(async () => {
  if (active) {
    const current = active;
    active = null;
    await act(async () => current.root.unmount());
    current.host.remove();
  }
  vi.unstubAllGlobals();
});

function flowOf(trigger: Json, nodes: Json[]): StudioFlow {
  const edges = nodes.map(node => ({ from: 'start', port: 'out', to: String(node.id) }));
  return { schema: 'flows/v1', slug: 'dom-flow', title: 'Dom flow', trigger: { id: 'start', type: 'connections_event', eventName: 'order.created', ...trigger }, nodes, edges } as unknown as StudioFlow;
}

const branch = (id: string, condition: unknown): Json => ({ id, type: 'branch', condition });
const leaf = (path: string, value: unknown, op = 'eq'): Json => ({ op, path, value });

async function mountWorkspace(flow: StudioFlow, node: string, overrides: Partial<StudioDataSource> = {}) {
  const saveDraft = vi.fn(async (next: StudioFlow) => next);
  const dataSource = {
    listFlowSummaries: async () => [],
    listFlows: async () => [flow],
    getFlow: async () => flow,
    saveDraft,
    publishFlow: async () => undefined,
    listRuns: async () => [],
    getRun: async () => {
      throw new Error('none');
    },
    getRunSteps: async () => [],
    replayRun: async () => ({}),
    simulateFlow: async () => {
      throw new Error('none');
    },
    listExtensions: async () => manifests,
    ...overrides,
  } as unknown as StudioDataSource;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  active = { root, host };
  await act(async () => {
    root.render(<FlowsStudioWorkspace initialFlow={flow} dataSource={dataSource} initialQuery={{ mode: 'edit', node } as never} />);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return { host, saveDraft };
}

async function click(element: Element | null | undefined) {
  if (!element) throw new Error('Nothing to click');
  await act(async () => {
    (element as HTMLElement).click();
  });
}

async function type(element: Element | null | undefined, text: string) {
  if (!element) throw new Error('Nothing to type into');
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  await act(async () => {
    (element as HTMLElement).focus();
    setter?.call(element, text);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function choose(element: Element | null | undefined, value: string) {
  if (!element) throw new Error('Nothing to choose from');
  const labels: Record<string, string> = {
    starts_with: 'starts with', ends_with: 'ends with', number: 'Number', boolean: 'Yes or no', text: 'Text', contains: 'contains',
    has_value: 'has a value', in: 'is one of', not_in: 'is not one of', no_value: 'has no value',
  };
  await act(async () => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  const option = Array.from(document.querySelectorAll('[role="option"]')).find(item => item.textContent === (labels[value] ?? value));
  if (!option) throw new Error(`Missing option ${value}`);
  await act(async () => {
    option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });

}

async function blur(element: Element | null | undefined) {
  await act(async () => {
    (element as HTMLElement).blur();
  });
}

function labelled<T extends Element = HTMLElement>(scope: ParentNode, label: string): T {
  const found = scope.querySelector<T>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`No control labelled ${label}`);
  return found;
}

function labelledAll(scope: ParentNode, fragment: string): string[] {
  return Array.from(scope.querySelectorAll('[aria-label]'))
    .map(item => item.getAttribute('aria-label') ?? '')
    .filter(text => text.includes(fragment));
}

function builder(host: ParentNode, index = 0): HTMLElement {
  const found = host.querySelectorAll<HTMLElement>('.studio-condition-builder')[index];
  if (!found) throw new Error(`No builder ${index}`);
  return found;
}

function rows(scope: ParentNode): HTMLElement[] {
  return Array.from(scope.querySelectorAll<HTMLElement>('[data-condition-leaf]'));
}

function fieldControl(row: ParentNode): HTMLElement {
  const found = row.querySelector<HTMLElement>('[data-condition-field]');
  if (!found) throw new Error('No field control');
  return found;
}

function modeButton(scope: ParentNode, name: string): HTMLElement {
  const found = Array.from(scope.querySelectorAll<HTMLElement>('.studio-segment-btn')).find(item => item.textContent === name);
  if (!found) throw new Error(`No mode ${name}`);
  return found;
}

function button(scope: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(item => (item.textContent ?? '').trim() === text);
  if (!found) throw new Error(`No button ${text}`);
  return found;
}

function saveButton(host: ParentNode): HTMLButtonElement {
  return button(host, 'Save draft');
}

function issues(scope: ParentNode): string[] {
  return Array.from(scope.querySelectorAll('[data-condition-issue], [data-condition-blocker]')).map(item => item.textContent ?? '');
}

async function openStep(host: ParentNode, id: string) {
  await click(host.querySelector(`.react-flow__node[data-id="${id}"]`));
}

async function readStored(host: ParentNode, builderIndex = 0): Promise<unknown> {
  const scope = builder(host, builderIndex);
  const before = scope.getAttribute('data-mode');
  await click(modeButton(scope, 'JSON'));
  const textarea = builder(host, builderIndex).querySelector<HTMLTextAreaElement>('textarea[data-condition-json]');
  const raw = textarea?.value ?? '';
  const parsed: unknown = raw.trim() === '' ? undefined : JSON.parse(raw);
  const label = before === 'formula' ? 'Formula' : 'Conditions';
  await click(modeButton(builder(host, builderIndex), label));
  return parsed;
}

describe('type menu on a list of choices', () => {
  it('keeps the choices, writes nothing, explains the miss and blocks Save', async () => {
    const template = JSON.parse(readFileSync(resolve(TEMPLATE_ROOT, 'estate-vip-churn-rescue.flow.json'), 'utf8')) as StudioFlow;
    const { host } = await mountWorkspace(template, 'route_applied_outcome');
    const label = 'Path confirmed_conflict condition 3';
    const choices = labelled<HTMLTextAreaElement>(host, `${label} choices`);
    expect(choices.value).toBe('revision_mismatch\nterms_changed\ncancellation_inactive');
    expect(saveButton(host).disabled).toBe(false);
    await choose(labelled(host, `${label} value type`), 'number');
    const after = labelled<HTMLTextAreaElement>(host, `${label} choices`);
    expect(after.value).toBe('revision_mismatch\nterms_changed\ncancellation_inactive');
    expect(labelled<HTMLButtonElement>(host, `${label} value type`).textContent).toBe('Number');
    const row = after.closest('[data-condition-leaf]') as HTMLElement;
    expect(issues(row)).toEqual(['3 of 3 choices are not numbers']);
    expect(saveButton(host).disabled).toBe(true);
    expect(host.querySelector('[data-save-blocked]')?.textContent).toContain('3 of 3 choices are not numbers');
    const stored = await readStored(host, 2) as { children: Json[] };
    expect(stored.children[2]).toEqual({
      op: 'in',
      path: 'steps.apply_retention_offer.output.conflict_reason',
      values: ['revision_mismatch', 'terms_changed', 'cancellation_inactive'],
    });
  });

  it('lets the choices go back to Text and clears the block', async () => {
    const template = JSON.parse(readFileSync(resolve(TEMPLATE_ROOT, 'estate-vip-churn-rescue.flow.json'), 'utf8')) as StudioFlow;
    const { host } = await mountWorkspace(template, 'route_applied_outcome');
    const label = 'Path confirmed_conflict condition 3';
    await choose(labelled(host, `${label} value type`), 'number');
    expect(saveButton(host).disabled).toBe(true);
    await choose(labelled(host, `${label} value type`), 'text');
    expect(issues(builder(host, 2))).toEqual([]);
    expect(saveButton(host).disabled).toBe(false);
  });
});

describe('numbers in a list stay numbers', () => {
  it('keeps [1, 2] numeric while a minus sign is typed and finished', async () => {
    const flow = flowOf({}, [branch('route', { op: 'in', path: 'trigger.properties.count', values: [1, 2] })]);
    const { host, saveDraft } = await mountWorkspace(flow, 'route');
    const label = 'Condition 1';
    expect(labelled<HTMLButtonElement>(host, `${label} value type`).textContent).toBe('Number');
    await type(labelled(host, `${label} choices`), '1\n2\n-');
    const row = labelled(host, `${label} choices`).closest('[data-condition-leaf]') as HTMLElement;
    expect(labelled<HTMLTextAreaElement>(host, `${label} choices`).value).toBe('1\n2\n-');
    expect(issues(row)).toEqual(['1 of 3 choices is not a number']);
    expect(saveButton(host).disabled).toBe(true);
    expect(labelled<HTMLButtonElement>(host, `${label} value type`).textContent).toBe('Number');
    await type(labelled(host, `${label} choices`), '1\n2\n-5');
    expect(issues(row)).toEqual([]);
    expect(saveButton(host).disabled).toBe(false);
    await click(saveButton(host));
    const saved = saveDraft.mock.calls[0][0] as unknown as { nodes: Array<{ condition: { values: unknown[] } }> };
    expect(saved.nodes[0].condition.values).toEqual([1, 2, -5]);
    expect(saved.nodes[0].condition.values.every(item => typeof item === 'number')).toBe(true);
  });

  it('never stores an empty list or a text fallback while the box is cleared', async () => {
    const flow = flowOf({}, [branch('route', { op: 'in', path: 'trigger.properties.count', values: [1, 2] })]);
    const { host } = await mountWorkspace(flow, 'route');
    await type(labelled(host, 'Condition 1 choices'), '');
    expect(issues(builder(host))).toEqual(['Add at least one choice.']);
    expect(saveButton(host).disabled).toBe(true);
    const stored = await readStored(host);
    expect(stored).toEqual({ op: 'in', path: 'trigger.properties.count', values: [1, 2] });
  });
});

describe('older versions survive a visit to another step', () => {
  const flow = () => flowOf({}, [branch('check', leaf('trigger.properties.total', 5, 'gt')), branch('other', leaf('trigger.properties.name', 'x'))]);

  it('keeps the typed formula and the conditions through Conditions and back', async () => {
    const { host } = await mountWorkspace(flow(), 'check');
    await click(modeButton(builder(host), 'Formula'));
    await type(labelled(host, 'Condition formula expression'), 'trigger.properties.total > 9');
    await openStep(host, 'other');
    expect(labelled<HTMLInputElement>(host, 'Condition 1 value').value).toBe('x');
    await openStep(host, 'check');
    expect(builder(host).getAttribute('data-mode')).toBe('formula');
    expect(labelled<HTMLInputElement>(host, 'Condition formula expression').value).toBe('trigger.properties.total > 9');
    await click(modeButton(builder(host), 'Conditions'));
    expect(builder(host).textContent).toContain('This condition is currently a formula');
    await click(modeButton(builder(host), 'Formula'));
    expect(labelled<HTMLInputElement>(host, 'Condition formula expression').value).toBe('trigger.properties.total > 9');
  });

  it('brings the older conditions back with Replace with conditions', async () => {
    const { host } = await mountWorkspace(flow(), 'check');
    await click(modeButton(builder(host), 'Formula'));
    await type(labelled(host, 'Condition formula expression'), 'trigger.properties.total > 9');
    await openStep(host, 'other');
    await openStep(host, 'check');
    await click(modeButton(builder(host), 'Conditions'));
    await click(button(builder(host), 'Replace with conditions'));
    expect(rows(host)).toHaveLength(1);
    expect(labelled<HTMLButtonElement>(host, 'Condition 1 operator').textContent).toBe('is more than');
    expect(labelled<HTMLInputElement>(host, 'Condition 1 value').value).toBe('5');
    expect(fieldControl(rows(host)[0]).textContent).toContain('Total');
  });

  it('keeps the older conditions after a save has not happened yet', async () => {
    const { host } = await mountWorkspace(flow(), 'check');
    await click(modeButton(builder(host), 'Formula'));
    await type(labelled(host, 'Condition formula expression'), 'a');
    await openStep(host, 'other');
    await openStep(host, 'other');
    await openStep(host, 'check');
    await click(modeButton(builder(host), 'Conditions'));
    await click(button(builder(host), 'Replace with conditions'));
    expect(labelled<HTMLInputElement>(host, 'Condition 1 value').value).toBe('5');
  });
});

describe('the screen shows what is stored', () => {
  it('shows a stored false on a Yes or no field as false with the type menu beside it', async () => {
    const flow = flowOf({}, [branch('check', leaf('trigger.properties.vip', 'false'))]);
    const { host } = await mountWorkspace(flow, 'check');
    const value = labelled<HTMLInputElement>(host, 'Condition 1 value');
    expect(value.tagName).toBe('INPUT');
    expect(value.value).toBe('false');
    expect(labelled<HTMLButtonElement>(host, 'Condition 1 value type').textContent).toBe('Text');
  });

  it('shows a stored 500 text on a number field as 500 with the type menu beside it', async () => {
    const flow = flowOf({}, [branch('check', leaf('trigger.properties.total', '500'))]);
    const { host } = await mountWorkspace(flow, 'check');
    expect(labelled<HTMLInputElement>(host, 'Condition 1 value').value).toBe('500');
    expect(labelled<HTMLButtonElement>(host, 'Condition 1 value type').textContent).toBe('Text');
  });

  it('shows no type menu when the stored value fits a typed field', async () => {
    const flow = flowOf({}, [branch('check', leaf('trigger.properties.total', 500))]);
    const { host } = await mountWorkspace(flow, 'check');
    expect(host.querySelector('[aria-label="Condition 1 value type"]')).toBeNull();
    expect(labelled<HTMLInputElement>(host, 'Condition 1 value').value).toBe('500');
  });

  it('turns the text 500 into a number only on request and the text no into No', async () => {
    const flow = flowOf({}, [branch('check', leaf('trigger.properties.total', '500'))]);
    const { host } = await mountWorkspace(flow, 'check');
    await choose(labelled(host, 'Condition 1 value type'), 'number');
    expect(host.querySelector('[aria-label="Condition 1 value type"]')).toBeNull();
    expect(labelled<HTMLInputElement>(host, 'Condition 1 value').value).toBe('500');
    expect((await readStored(host) as Json).value).toBe(500);
  });

  it('maps no, 0 and false to No and refuses other text without turning it into Yes', async () => {
    for (const word of ['no', '0', 'false']) {
      const flow = flowOf({}, [branch('check', leaf('trigger.properties.unknown_field', word))]);
      const { host } = await mountWorkspace(flow, 'check');
      await choose(labelled(host, 'Condition 1 value type'), 'boolean');
      expect(labelled<HTMLButtonElement>(host, 'Condition 1 value').textContent).toBe('No');
      expect((await readStored(host) as Json).value).toBe(false);
      await act(async () => active?.root.unmount());
      active?.host.remove();
      active = null;
    }
    const flow = flowOf({}, [branch('check', leaf('trigger.properties.unknown_field', 'maybe'))]);
    const { host } = await mountWorkspace(flow, 'check');
    await choose(labelled(host, 'Condition 1 value type'), 'boolean');
    expect(issues(builder(host))).toEqual(['"maybe" is not yes or no.']);
    expect(labelled<HTMLButtonElement>(host, 'Condition 1 value').textContent).toBe('maybe');
    expect(saveButton(host).disabled).toBe(true);
    expect((await readStored(host) as Json).value).toBe('maybe');
  });
});

describe('touching a field', () => {
  it('keeps is at least 500 when a letter is typed, deleted and the field is left', async () => {
    const path = 'trigger.properties.name';
    const flow = flowOf({}, [branch('check', leaf(path, 500, 'gte'))]);
    const { host } = await mountWorkspace(flow, 'check');
    await click(fieldControl(builder(host)));
    await click(Array.from(builder(host).querySelectorAll('[role="option"]')).find(item => item.textContent?.startsWith('Other field')));
    const input = labelled<HTMLInputElement>(host, 'Condition 1 field path');
    expect(document.activeElement).toBe(input);
    await type(input, `${path}x`);
    await type(input, path);
    await blur(input);
    expect(labelled<HTMLButtonElement>(host, 'Condition 1 operator').textContent).toBe('is greater than or equal to');
    expect(labelled<HTMLInputElement>(host, 'Condition 1 value').value).toBe('500');
    expect(await readStored(host)).toEqual(leaf(path, 500, 'gte'));
    expect(issues(builder(host))).toEqual([]);
  });

  it('keeps the value in the box and explains when a new field cannot take it', async () => {
    const flow = flowOf({}, [branch('check', leaf('trigger.properties.name', 'vip'))]);
    const { host } = await mountWorkspace(flow, 'check');
    await click(fieldControl(builder(host)));
    await click(Array.from(builder(host).querySelectorAll('[role="option"]')).find(item => item.textContent?.includes('trigger.properties.total')));
    expect(issues(builder(host))).toEqual(['"vip" is not a number.']);
    expect(labelled<HTMLInputElement>(host, 'Condition 1 value').value).toBe('vip');
    expect(saveButton(host).disabled).toBe(true);
    expect(await readStored(host)).toEqual(leaf('trigger.properties.name', 'vip'));
  });
});

describe('the field menu', () => {
  it('shows source and friendly name, the path as quiet help and Other field last', async () => {
    const flow = flowOf({ title: 'order' }, [branch('check', { op: 'eq', path: '', value: '' })]);
    const { host } = await mountWorkspace(flow, 'check');
    const control = fieldControl(builder(host));
    expect(control.textContent).toContain('Choose a field');
    expect(control.getAttribute('aria-expanded')).toBe('false');
    await click(control);
    expect(control.getAttribute('aria-expanded')).toBe('true');
    const options = Array.from(builder(host).querySelectorAll<HTMLElement>('[role="option"]'));
    const total = options.find(item => item.textContent?.includes('trigger.properties.total'));
    expect(total?.querySelector('.studio-field-option-name')?.textContent).toBe('Total');
    expect(total?.querySelector('.studio-field-option-path')?.textContent).toBe('trigger.properties.total');
    expect(options[options.length - 1].textContent).toContain('Other field');
    expect(builder(host).querySelector('input[data-condition-path-input]')).toBeNull();
    await click(total);
    expect(builder(host).querySelector('[role="listbox"]')).toBeNull();
    expect(fieldControl(builder(host)).textContent).toContain('Total');
    expect(fieldControl(builder(host)).textContent).not.toContain('trigger.properties.total');
    expect(document.activeElement).toBe(fieldControl(builder(host)));
    expect(issues(builder(host))).toEqual(['Enter a number.']);
  });

  it('opens a typed path input from Other field and checks it in the row', async () => {
    const flow = flowOf({}, [branch('check', { op: 'eq', path: '', value: '' })]);
    const { host } = await mountWorkspace(flow, 'check');
    await click(fieldControl(builder(host)));
    const options = Array.from(builder(host).querySelectorAll<HTMLElement>('[role="option"]'));
    await click(options[options.length - 1]);
    const input = labelled<HTMLInputElement>(host, 'Condition 1 field path');
    expect(document.activeElement).toBe(input);
    await type(input, 'order.total');
    expect(issues(builder(host))).toEqual([]);
    expect(await readStored(host)).toEqual(leaf('order.total', ''));
  });

  it('closes on Escape and moves with the arrow keys', async () => {
    const flow = flowOf({}, [branch('check', { op: 'eq', path: '', value: '' })]);
    const { host } = await mountWorkspace(flow, 'check');
    const control = fieldControl(builder(host));
    await click(control);
    const options = Array.from(builder(host).querySelectorAll<HTMLElement>('[role="option"]'));
    expect(document.activeElement).toBe(options[0]);
    await act(async () => {
      options[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(options[1]);
    await act(async () => {
      options[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(builder(host).querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(control);
  });
});

describe('one source for Save and its message', () => {
  const flow = () => flowOf({}, [branch('check', leaf('trigger.properties.total', 5, 'gt')), branch('other', leaf('trigger.properties.name', 'x'))]);

  it('keeps Save off and the reason visible through broken JSON, another step and undo', async () => {
    const { host } = await mountWorkspace(flow(), 'check');
    await type(labelled(host, 'Condition 1 value'), '7');
    await click(modeButton(builder(host), 'JSON'));
    await type(builder(host).querySelector('textarea[data-condition-json]'), '{');
    const reason = issues(builder(host))[0];
    expect(reason.length).toBeGreaterThan(0);
    expect(saveButton(host).disabled).toBe(true);
    expect(host.querySelector('[data-save-blocked]')?.textContent).toContain(reason);
    await openStep(host, 'other');
    expect(saveButton(host).disabled).toBe(true);
    expect(host.querySelector('[data-save-blocked]')?.textContent).toContain(reason);
    await type(labelled(host, 'Condition 1 value'), 'y');
    await click(labelled(host, 'Undo'));
    expect(labelled<HTMLInputElement>(host, 'Condition 1 value').value).toBe('x');
    expect(saveButton(host).disabled).toBe(true);
    expect(host.querySelector('[data-save-blocked]')?.textContent).toContain(reason);
    await openStep(host, 'check');
    expect(builder(host).getAttribute('data-mode')).toBe('json');
    expect(builder(host).querySelector<HTMLTextAreaElement>('textarea[data-condition-json]')?.value).toBe('{');
    expect(issues(builder(host))).toEqual([reason]);
    await type(builder(host).querySelector('textarea[data-condition-json]'), JSON.stringify(leaf('trigger.properties.total', 9, 'gt')));
    expect(issues(builder(host))).toEqual([]);
    expect(saveButton(host).disabled).toBe(false);
    expect(host.querySelector('[data-save-blocked]')).toBeNull();
  });

  it('shows the reason in the Conditions and Formula views too', async () => {
    const { host } = await mountWorkspace(flow(), 'check');
    await click(modeButton(builder(host), 'JSON'));
    await type(builder(host).querySelector('textarea[data-condition-json]'), '{');
    const reason = issues(builder(host))[0];
    await click(modeButton(builder(host), 'Conditions'));
    expect(builder(host).querySelector('[data-condition-blocker]')?.textContent).toBe(reason);
    await click(modeButton(builder(host), 'Formula'));
    expect(builder(host).querySelector('[data-condition-blocker]')?.textContent).toBe(reason);
    expect(saveButton(host).disabled).toBe(true);
  });

  it('blocks Save for an unfinished row, a text match without text and a number without digits', async () => {
    const empty = flowOf({}, [branch('check', { op: 'eq', path: '', value: '' })]);
    const first = await mountWorkspace(empty, 'check');
    expect(issues(builder(first.host))).toContain('Choose a field');
    expect(saveButton(first.host).disabled).toBe(true);
    await act(async () => active?.root.unmount());
    active?.host.remove();
    active = null;
    const contains = flowOf({}, [branch('check', { op: 'contains', path: 'trigger.properties.name', value: 'vip', caseInsensitive: true })]);
    const second = await mountWorkspace(contains, 'check');
    expect(issues(builder(second.host))).toEqual([]);
    expect(saveButton(second.host).disabled).toBe(false);
    await type(labelled(second.host, 'Condition 1 value'), '');
    expect(issues(builder(second.host))).toEqual(['Enter the text to look for.']);
    expect(saveButton(second.host).disabled).toBe(true);
    expect(labelled<HTMLInputElement>(second.host, 'Condition 1 value').value).toBe('');
    await type(labelled(second.host, 'Condition 1 value'), 'again');
    expect(saveButton(second.host).disabled).toBe(false);
  });

  it('lets is and is not save with an empty text and says what that means', async () => {
    const flow = flowOf({}, [branch('check', leaf('trigger.properties.name', ''))]);
    const { host } = await mountWorkspace(flow, 'check');
    expect(builder(host).textContent).toContain('Matches only an empty text');
    expect(issues(builder(host))).toEqual([]);
    expect(saveButton(host).disabled).toBe(false);
  });
});

describe('paths the kernel refuses', () => {
  it('rejects spaces, list positions and empty parts in the row and blocks Save', async () => {
    const flow = flowOf({}, [branch('check', leaf('trigger.properties.name', 'x'))]);
    const { host } = await mountWorkspace(flow, 'check');
    await click(fieldControl(builder(host)));
    const options = Array.from(builder(host).querySelectorAll<HTMLElement>('[role="option"]'));
    await click(options[options.length - 1]);
    const input = labelled<HTMLInputElement>(host, 'Condition 1 field path');
    for (const [path, words] of [['order total', 'no spaces'], ['items.0.title', 'list position'], ['a..b', 'empty part'], ['.a', 'empty part'], ['a.', 'empty part']] as const) {
      await type(input, path);
      const shown = issues(builder(host));
      expect(shown).toHaveLength(1);
      expect(shown[0]).toContain(words);
      expect(saveButton(host).disabled).toBe(true);
      expect(input.value).toBe(path);
    }
    expect(await readStored(host)).toEqual(leaf('trigger.properties.name', 'x'));
    await type(labelled(host, 'Condition 1 field path'), 'order.total');
    expect(issues(builder(host))).toEqual([]);
    expect(saveButton(host).disabled).toBe(false);
    expect(await readStored(host)).toEqual(leaf('order.total', 'x'));
  });
});

describe('focus stays inside the builder', () => {
  it('moves to the new row after the first Add condition on a trigger', async () => {
    const flow = flowOf({}, [branch('check', leaf('trigger.properties.name', 'x'))]);
    const { host } = await mountWorkspace(flow, 'start');
    const add = button(builder(host), 'Add condition');
    await act(async () => add.focus());
    await click(add);
    expect(rows(builder(host))).toHaveLength(1);
    expect(document.activeElement).toBe(fieldControl(rows(builder(host))[0]));
    expect(document.activeElement).not.toBe(document.body);
  });

  it('moves to the JSON box after Edit as JSON', async () => {
    const detail = { op: 'not', child: leaf('trigger.properties.name', 'x') };
    const { host } = await mountWorkspace(flowOf({}, [branch('check', detail)]), 'check');
    expect(builder(host).textContent).toContain('This condition has more detail than this view can show');
    await click(button(builder(host), 'Edit as JSON'));
    expect(builder(host).getAttribute('data-mode')).toBe('json');
    expect(document.activeElement).toBe(builder(host).querySelector('textarea[data-condition-json]'));
  });

  it('moves to the first condition after Replace with conditions', async () => {
    const { host } = await mountWorkspace(flowOf({}, [branch('check', { $expr: 'trigger.properties.total > 1' })]), 'check');
    await click(modeButton(builder(host), 'Conditions'));
    await click(button(builder(host), 'Replace with conditions'));
    expect(rows(builder(host))).toHaveLength(1);
    expect(document.activeElement).toBe(fieldControl(rows(builder(host))[0]));
  });

  it('moves to the 32nd row when the add button turns off', async () => {
    const children = Array.from({ length: 31 }, (_, index) => leaf(`trigger.properties.f${index}`, 'x'));
    const { host } = await mountWorkspace(flowOf({}, [branch('check', { op: 'and', children })]), 'check');
    const add = button(builder(host), 'Add condition');
    await act(async () => add.focus());
    await click(add);
    const all = rows(builder(host));
    expect(all).toHaveLength(32);
    expect(button(builder(host), 'Add condition').disabled).toBe(true);
    expect(document.activeElement).toBe(fieldControl(all[31]));
    expect(builder(host).textContent).toContain('A group holds at most 32 conditions.');
  });

  it('moves to the new row inside a group and after Add group', async () => {
    const group = { op: 'and', children: [leaf('trigger.properties.name', 'x'), { op: 'or', children: [leaf('trigger.properties.vip', true)] }] };
    const { host } = await mountWorkspace(flowOf({}, [branch('check', group)]), 'check');
    const inner = builder(host).querySelector('[data-condition-group]') as HTMLElement;
    await click(button(inner, 'Add condition'));
    expect(rows(builder(host))).toHaveLength(3);
    expect(document.activeElement).toBe(fieldControl(rows(builder(host))[2]));
    await click(button(builder(host), 'Add group'));
    expect(rows(builder(host))).toHaveLength(4);
    expect(document.activeElement).toBe(fieldControl(rows(builder(host))[3]));
  });

  it('keeps focus on a neighbour after removing a row', async () => {
    const group = { op: 'and', children: [leaf('trigger.properties.name', 'x'), leaf('trigger.properties.vip', true)] };
    const { host } = await mountWorkspace(flowOf({}, [branch('check', group)]), 'check');
    await click(labelled(host, 'Remove Condition 1'));
    expect(rows(builder(host))).toHaveLength(1);
    expect(document.activeElement).toBe(fieldControl(rows(builder(host))[0]));
  });
});

describe('triggers, waiting and the every event line', () => {
  it('offers a filter on an email trigger and none on a schedule', async () => {
    const email = flowOf({ type: 'email' }, [branch('check', leaf('trigger.properties.name', 'x'))]);
    const first = await mountWorkspace(email, 'start');
    expect(builder(first.host).closest('details')?.querySelector('summary')?.textContent).toContain('Trigger filter');
    expect(builder(first.host).getAttribute('data-place')).toBe('trigger');
    expect(builder(first.host).textContent).toContain('Every event counts');
    await act(async () => active?.root.unmount());
    active?.host.remove();
    active = null;
    const schedule = flowOf({ type: 'schedule', cron: '0 9 * * *' }, [branch('check', leaf('trigger.properties.name', 'x'))]);
    const second = await mountWorkspace(schedule, 'start');
    expect(second.host.querySelector('[data-place="trigger"]')).toBeNull();
  });

  it('removes the filter of a trigger with its last condition and says every event counts', async () => {
    const flow = flowOf({ filter: leaf('properties.name', 'x') }, [branch('check', leaf('trigger.properties.name', 'x'))]);
    const { host, saveDraft } = await mountWorkspace(flow, 'start');
    expect(rows(builder(host))).toHaveLength(1);
    await click(labelled(host, 'Remove Trigger filter condition 1'));
    expect(rows(builder(host))).toHaveLength(0);
    expect(builder(host).textContent).toContain('Every event counts');
    expect(document.activeElement).toBe(builder(host).querySelector('[data-condition-add]'));
    expect(await readStored(host)).toBeUndefined();
    await click(saveButton(host));
    const saved = saveDraft.mock.calls[0][0] as unknown as { trigger: Json };
    expect(Object.hasOwn(saved.trigger, 'filter')).toBe(false);
  });

  it('removes the filter of Wait for event with its last condition', async () => {
    const wait = { id: 'wait', type: 'hold_until', eventName: 'order.paid', filter: leaf('properties.total', 5, 'gt') };
    const { host, saveDraft } = await mountWorkspace(flowOf({}, [wait]), 'wait');
    expect(rows(builder(host))).toHaveLength(1);
    await click(labelled(host, 'Remove Resume event filter condition 1'));
    expect(builder(host).textContent).toContain('Every event counts');
    expect(rows(builder(host))).toHaveLength(0);
    await click(saveButton(host));
    const saved = saveDraft.mock.calls[0][0] as unknown as { nodes: Json[] };
    expect(Object.hasOwn(saved.nodes[0], 'filter')).toBe(false);
  });
});

describe('Ignore capitals and group numbers', () => {
  it('switches Ignore capitals on when the operator becomes a text match, typed value or not', async () => {
    for (const [value, op] of [['', 'contains'], ['vip', 'contains'], ['vip', 'starts_with'], ['', 'ends_with']] as const) {
      const { host } = await mountWorkspace(flowOf({}, [branch('check', leaf('trigger.properties.name', value))]), 'check');
      expect(host.querySelector('.studio-condition-box [role="checkbox"]')).toBeNull();
      await choose(labelled(host, 'Condition 1 operator'), op);
      const box = host.querySelector<HTMLButtonElement>('.studio-condition-box [role="checkbox"]');
      expect(box?.getAttribute('aria-checked')).toBe('true');
      if (value !== '') expect((await readStored(host) as Json).caseInsensitive).toBe(true);
      await act(async () => active?.root.unmount());
      active?.host.remove();
      active = null;
    }
  });

  it('shows Ignore capitals on lists and keeps a stored value', async () => {
    const list = flowOf({}, [branch('check', { op: 'contains', path: 'trigger.properties.tags', value: 'vip', caseInsensitive: false })]);
    const { host } = await mountWorkspace(list, 'check');
    const box = host.querySelector<HTMLButtonElement>('.studio-condition-box [role="checkbox"]');
    expect(box).not.toBeNull();
    expect(box?.getAttribute('aria-checked')).toBe('false');
    await choose(labelled(host, 'Condition 1 operator'), 'has_value');
    expect(host.querySelector('.studio-condition-box [role="checkbox"]')).toBeNull();
  });

  it('turns Ignore capitals on for a list when the operator becomes contains', async () => {
    const list = flowOf({}, [branch('check', leaf('trigger.properties.tags', true, 'exists'))]);
    const { host } = await mountWorkspace(list, 'check');
    await choose(labelled(host, 'Condition 1 operator'), 'contains');
    expect(host.querySelector<HTMLButtonElement>('.studio-condition-box [role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');
  });

  it('keeps a long text instead of cutting it when is becomes contains', async () => {
    const long = 'x'.repeat(300);
    const { host } = await mountWorkspace(flowOf({}, [branch('check', leaf('trigger.properties.name', long))]), 'check');
    await choose(labelled(host, 'Condition 1 operator'), 'contains');
    expect(labelled<HTMLInputElement>(host, 'Condition 1 value').value).toHaveLength(300);
    expect(issues(builder(host))).toEqual(['This text is 300 characters; a text match holds at most 256.']);
    expect(saveButton(host).disabled).toBe(true);
    expect(await readStored(host)).toEqual(leaf('trigger.properties.name', long));
  });

  it('numbers a group by its own ordinal', async () => {
    const group = {
      op: 'and',
      children: [leaf('trigger.properties.name', 'x'), leaf('trigger.properties.vip', true), { op: 'or', children: [leaf('trigger.properties.total', 1)] }],
    };
    const { host } = await mountWorkspace(flowOf({}, [branch('check', group)]), 'check');
    const names = labelledAll(builder(host), 'group');
    expect(names).toContain('Condition group 1 combinator');
    expect(names).toContain('Remove Condition group 1');
    expect(names.join('|')).not.toContain('group 3');
    expect(labelledAll(builder(host), 'Group 1 condition 1').length).toBeGreaterThan(0);
  });
});

describe('the unknown type row', () => {
  it('shows operator, value and type menu together', async () => {
    const { host } = await mountWorkspace(flowOf({}, [branch('check', leaf('trigger.properties.mystery', 'x'))]), 'check');
    const row = rows(builder(host))[0];
    const valueRow = row.querySelector('.studio-condition-value-row');
    expect(valueRow?.classList.contains('has-type')).toBe(true);
    expect(valueRow?.firstElementChild?.querySelector('[role="combobox"]')).toBeTruthy();
    expect(valueRow?.children[1]?.tagName).toBe('SPAN');
    expect(valueRow?.lastElementChild?.querySelector('[role="combobox"]')).toBeTruthy();
  });
});

describe('shipped templates', () => {
  const files = readdirSync(TEMPLATE_ROOT).filter(name => name.endsWith('.flow.json')).sort();

  it('opens, switches views and closes all 35 conditions without writing a byte', async () => {
    let seen = 0;
    let builderShaped = 0;
    let fallback = 0;
    for (const name of files) {
      const template = JSON.parse(readFileSync(resolve(TEMPLATE_ROOT, name), 'utf8')) as { trigger: Json; nodes: Json[] };
      for (const site of enumerateConditionSites(template)) {
        seen += 1;
        const kind = classifyCondition(site.value).kind;
        if (kind === 'builder') builderShaped += 1;
        if (kind === 'fallback') fallback += 1;
        const onChange = vi.fn();
        const onDraftChange = vi.fn();
        const fields: ConditionField[] = [];
        const host = document.createElement('div');
        document.body.appendChild(host);
        const root = createRoot(host);
        await act(async () => {
          root.render(<ConditionBuilder place={site.place} label="Condition" value={site.value} fields={fields} onChange={onChange} onDraftChange={onDraftChange} />);
        });
        const modes = Array.from(host.querySelectorAll<HTMLElement>('.studio-segment-btn'));
        for (const mode of [...modes, modes[0]]) await click(mode);
        await act(async () => root.unmount());
        host.remove();
        expect(onChange, `${name} ${site.nodeId}`).not.toHaveBeenCalled();
      }
    }
    expect(seen).toBe(35);
    expect(builderShaped).toBe(30);
    expect(fallback).toBe(5);
  });
});

describe('control step drafts', () => {
  const cases = [
    [{ type: 'wait', durationSec: 86400 }, 'Wait for', '2', { durationSec: 172800 }],
    [{ type: 'hold_until', eventName: 'order_paid', timeoutSec: 3600, correlationKey: { $expr: 'trigger.properties.order_id' },
      filter: leaf('properties.total', 5, 'gt') }, 'Wait up to', '3', { timeoutSec: 10800 }],
    [{ type: 'approval', target: 'shipment', risk: 'high', ledgerAction: 'org.action.review',
      amountCents: 12550, currency: 'USD', input: { order: 1 } }, 'Expires after', '2', { expiresInSec: 172800 }],
    [{ type: 'subflow', flowSlug: 'delivery', flowVersionId: 'first', input: { order: 1 } },
      'Version', 'Version 2', { flowVersionId: 'second' }],
    [{ type: 'for_each', items: { $expr: 'trigger.properties.items' }, body: [{ id: 'read', type: 'noop' }] },
      'Items', 'Tags from the start', { items: { $expr: 'trigger.properties.tags' } }],
    [{ type: 'merge', mode: 'wait_all_reachable', runMode: 'manual' }, 'Join paths', 'First completed path', { mode: 'first_completed' }],
  ] as const;
  for (const [fields, label, value, patch] of cases) {
    it(`saves only the edited field of a ${fields.type} step`, async () => {
      const step = { id: 'control', ...fields, title: 'Review', extraData: { preserved: true }, onError: { strategy: 'fail' } };
      const flow = flowOf({}, [step]);
      if (fields.type === 'merge') {
        flow.nodes.push({ id: 'fork', type: 'parallel', branches: ['a', 'b'] }, { id: 'a', type: 'noop' }, { id: 'b', type: 'noop' });
        flow.edges = [{ from: 'start', to: 'fork', port: 'out' }, ...['a', 'b'].flatMap(id =>
          [{ from: 'fork', to: id, port: id }, { from: id, to: 'control', port: 'out' }])];
      }
      const before = structuredClone(flow);
      const { host, saveDraft } = await mountWorkspace(flow, step.id, {
        listFlowSummaries: async () => [{ slug: 'delivery', title: 'Delivery', status: 'active' }],
        listVersions: async () => ['first', 'second'].map((id, i) => ({ id, version: i + 1, createdAt: '', contentSha256: '',
          definition: { ...flow, slug: 'delivery' }, published: false })),
      });
      expect(saveDraft).not.toHaveBeenCalled();
      if (fields.type === 'merge') expect(host.textContent).toContain('does not ask first');
      if (fields.type === 'approval') expect(host.textContent).toContain('125.50');
      const control = labelled(host, label);
      if (fields.type === 'subflow' || fields.type === 'for_each' || fields.type === 'merge') {
        const summary = control.closest('details')?.querySelector('summary');
        expect(summary?.textContent).toBe('More');
        await click(summary);
      }
      expect(control.closest('details:not([open])')).toBeNull();
      if (control instanceof HTMLInputElement) await type(control, value);
      else await choose(control, value);
      await click(saveButton(host));
      const saved = saveDraft.mock.calls[0]?.[0];
      expect(saved?.nodes).toEqual([{ ...before.nodes[0], ...patch }, ...before.nodes.slice(1)]);
      expect(saved?.edges).toEqual(before.edges);
    });
  }

  it('keeps custom event matching and legacy details when removing a filter', async () => {
    const step = { id: 'wait', type: 'hold_until', eventName: 'paid', correlationKey: { $expr: 'concat(trigger.id, "X")' },
      timeoutSec: 91, condition: { legacy: true }, filter: leaf('properties.total', 5, 'gt') };
    const { host, saveDraft } = await mountWorkspace(flowOf({}, [step]), step.id);
    expect(host.textContent).toContain('Match by uses a custom value');
    await click(labelled(host, 'Remove Resume event filter condition 1'));
    await click(saveButton(host));
    const { filter: _filter, ...rest } = step;
    expect(saveDraft.mock.calls[0]?.[0].nodes[0]).toEqual(rest);
  });
});

describe('step panel safeguards', () => {
  it('keeps the event match while opening the additional filter', async () => {
    const { host, saveDraft } = await mountWorkspace(flowOf({}, [{ id: 'hold', type: 'hold_until',
      eventName: 'order_paid', correlationKey: { $expr: 'trigger.properties.order_id' }, timeoutSec: 91 }]), 'hold');
    const menu = labelled(host, 'Condition');
    expect(menu.textContent).toContain('Matches the starting order');
    await choose(menu, 'Add an event filter');
    expect(host.querySelector('.studio-condition-builder')).not.toBeNull();
    expect(saveDraft).not.toHaveBeenCalled();
  });

  it('keeps the exact duration and explains a deadline outside the worker limit', async () => {
    const { host, saveDraft } = await mountWorkspace(flowOf({}, [{ id: 'hold', type: 'hold_until',
      eventName: 'order_paid', timeoutSec: 91 }]), 'hold');
    const field = labelled<HTMLInputElement>(host, 'Wait up to');
    expect(field.value).toBe('91');
    await type(field, '604801');
    expect(host.textContent).toContain('at most 7 days');
    expect(saveDraft).not.toHaveBeenCalled();
    await type(field, '2');
    await choose(labelled(host, 'Wait up to unit'), 'hours');
    await click(saveButton(host));
    expect(saveDraft.mock.calls[0]?.[0].nodes[0]?.timeoutSec).toBe(7200);
  });

  it('shows the approval in words and keeps the bound action while changing its target', async () => {
    const step = { id: 'ask', type: 'approval', ledgerAction: 'commerce.hold.fulfillment',
      target: 'current', governedTool: 'commerce_hold_fulfillment', risk: 'high', expiresInSec: 90 };
    const { host, saveDraft } = await mountWorkspace(flowOf({}, [step]), 'ask');
    expect(host.textContent).toContain('Hold the shipment');
    await type(labelled(host, 'Target'), 'shipment');
    await click(saveButton(host));
    expect(saveDraft.mock.calls[0]?.[0].nodes[0]).toEqual({ ...step, target: 'shipment' });
  });

  it('never replaces an embedded automation with a catalog reference', async () => {
    const step = { id: 'child', type: 'subflow', definition: { ...flowOf({}, []), title: 'Child' }, flowVersionId: 'old' };
    const { host } = await mountWorkspace(flowOf({}, [step]), 'child');
    expect(host.textContent).toContain('Run Child.');
    expect(host.querySelector('[aria-label="Version"]')).toBeNull();
  });

  it('keeps a repeat formula with extra keys intact and opens the automation editor', async () => {
    const items = { $expr: 'trigger.properties.tags', extra: true };
    const { host } = await mountWorkspace(flowOf({}, [{ id: 'each', type: 'for_each', items }]), 'each');
    expect(host.textContent).toContain('Items uses a custom value');
    expect(host.querySelector('[aria-label="Items"]')).toBeNull();
    await click(button(host, 'Open automation JSON'));
    expect(Array.from(host.querySelectorAll('textarea')).some(input => input.value.includes('"extra": true'))).toBe(true);
  });
});

it('names an untitled upstream step in the event matching menu', async () => {
  const flow = flowOf({}, [{ id: 'raw_approval_id', type: 'approval' }, {
    id: 'hold', type: 'hold_until', eventName: 'order_paid', correlationKey: { $expr: 'steps.raw_approval_id.output.decision' },
  }]);
  flow.edges = [flow.edges[0]!, { from: 'raw_approval_id', port: 'approved', to: 'hold' }];
  const { host } = await mountWorkspace(flow, 'hold');
  const menu = labelled(host, 'Match by');
  expect(menu.textContent).toContain('Decision from Step 1');
  expect(menu.textContent).not.toContain('raw_approval_id');
});

it('names an unbound approval action and confines the ledger code to developer settings', async () => {
  const { host } = await mountWorkspace(flowOf({}, [{ id: 'ask', type: 'approval', ledgerAction: 'org.action.review' }]), 'ask');
  expect(host.textContent).toContain('Review an action');
  expect([...host.querySelectorAll('input')].find(input => input.value === 'org.action.review')?.closest('.studio-developer-details'))
    .toBe(host.querySelector('.studio-developer-details'));
});

it('changes an automation and its pin together only after a version is chosen', async () => {
  const step = { id: 'child', type: 'subflow', flowSlug: 'old', flowVersionId: 'pinned', input: { title: 'Ship' } };
  const flow = flowOf({}, [step]);
  const { host, saveDraft } = await mountWorkspace(flow, 'child', {
    listFlowSummaries: async () => [{ slug: 'old', title: 'Original', status: 'active' }, { slug: 'new', title: 'Replacement', status: 'active' }],
    listVersions: async slug => [{ id: slug === 'old' ? 'pinned' : 'next', version: 3, createdAt: '', contentSha256: '',
      definition: { ...flow, slug }, published: false }],
  });
  await choose(labelled(host, 'Run'), 'Replacement');
  expect(host.textContent).toContain('Choose a version to change the automation');
  expect(saveDraft).not.toHaveBeenCalled();
  await choose(labelled(host, 'Version'), 'Version 3');
  await click(saveButton(host));
  expect(saveDraft.mock.calls[0]?.[0].nodes[0]).toEqual({ ...step, flowSlug: 'new', flowVersionId: 'next' });
});

it('saves a new approval target as a field reference', async () => {
  const step = { id: 'ask', type: 'approval', ledgerAction: 'org.action.review' };
  const { host, saveDraft } = await mountWorkspace(flowOf({}, [step]), 'ask');
  await choose(labelled(host, 'Target'), 'Name from the start');
  await click(saveButton(host));
  expect(saveDraft.mock.calls[0]?.[0].nodes[0]).toEqual({ ...step, target: { $expr: 'trigger.properties.name' } });
});

it('warns about a literal path and lets the user replace it with a field', async () => {
  const step = { id: 'ask', type: 'approval', ledgerAction: 'org.action.review', target: 'trigger.properties.order_id' };
  const { host, saveDraft } = await mountWorkspace(flowOf({}, [step]), 'ask');
  expect(host.textContent).toContain("This is sent as fixed text. Choose a field to use the order's value.");
  await click(button(host, 'Choose a field'));
  await choose(labelled(host, 'Target'), 'Name from the start');
  await click(saveButton(host));
  expect(saveDraft.mock.calls[0]?.[0].nodes[0]?.target).toEqual({ $expr: 'trigger.properties.name' });
});

it.each([
  ['JPY', '78500', '78501'], ['USD', '785.00', '785.01'], ['KWD', '78.500', '78.501'],
])('edits %s in its own units and saves exact minor units', async (currency, shown, next) => {
  const step = { id: 'ask', type: 'approval', ledgerAction: 'org.action.review', target: 'order', amountCents: 78500, currency };
  const { host, saveDraft } = await mountWorkspace(flowOf({}, [step]), 'ask');
  const field = labelled<HTMLInputElement>(host, 'Amount');
  expect(field.value).toBe(shown);
  await type(field, next);
  await click(saveButton(host));
  expect(saveDraft.mock.calls[0]?.[0].nodes[0]).toEqual({ ...step, amountCents: 78501 });
});

it.each([
  [{ type: 'hold_until', eventName: 'paid', timeoutSec: 999999 }, '999999 seconds'],
  [{ type: 'approval', expiresInSec: 604801 }, '604801 seconds'],
  [{ type: 'approval' }, 'approval action'],
  [{ type: 'approval' }, 'target'],
] as const)('warns before running invalid controls %j %s', async (fields, reason) => {
  const { host } = await mountWorkspace(flowOf({}, [{ id: 'control', ...fields }]), 'control');
  expect([...host.querySelectorAll('[role=alert]')].some(el =>
    el.textContent?.includes('run will fail') && el.textContent.includes(reason))).toBe(true);
});

it('prompts for a field until fixed text is explicitly selected', async () => {
  const step = { id: 'ask', type: 'approval', ledgerAction: 'org.action.review' };
  const { host, saveDraft } = await mountWorkspace(flowOf({}, [step]), 'ask');
  expect(labelled(host, 'Target').textContent).toContain('Choose a field');
  await click(button(host, 'Fixed text'));
  await type(labelled(host, 'Target'), 'trigger.properties.order_id');
  expect(host.textContent).toContain('This is sent as fixed text.');
  await click(saveButton(host));
  expect(saveDraft.mock.calls[0]?.[0].nodes[0]?.target).toBe('trigger.properties.order_id');
});

it.each([{ type: 'approval' }, { type: 'hold_until', timeoutSec: 999999 }])('explains skipped $type issues', async fields => {
  const { host } = await mountWorkspace(flowOf({}, [{ id: 'step', ...fields, runMode: 'draft' }]), 'step');
  expect(host.textContent).toContain('This step is skipped. It will fail when you turn it on.');
  expect(host.textContent).not.toContain('The run will fail.');
});

it.each(['-5', '100000000.01'])('rejects %s without replacing the last valid amount', async value => {
  const step = { id: 'ask', type: 'approval', ledgerAction: 'review', target: 'order', amountCents: 123, currency: 'USD' };
  const { host, saveDraft } = await mountWorkspace(flowOf({}, [step]), 'ask');
  const field = labelled<HTMLInputElement>(host, 'Amount');
  await type(field, '2.50');
  await type(field, value);
  expect(host.textContent).toContain('100,000,000.00 USD');
  await click(saveButton(host));
  expect(saveDraft.mock.calls[0]?.[0].nodes[0]?.amountCents).toBe(250);
});

it('shows the invalid saved amount and its warning', async () => {
  const { host } = await mountWorkspace(flowOf({}, [{ id: 'ask', type: 'approval', amountCents: -500, currency: 'JPY' }]), 'ask');
  expect(labelled<HTMLInputElement>(host, 'Amount').value).toBe('-500');
  expect(host.textContent).toContain('10,000,000,000 JPY');
  await type(labelled<HTMLInputElement>(host, 'Amount'), '1.2');
  expect(host.textContent).toContain('Use a whole number.');
});

it('offers sources before fields and keeps advanced condition modes folded', async () => {
  const { host } = await mountWorkspace(flowOf({}, [branch('check', leaf('trigger.properties.total', 12))]), 'check');
  const panel = builder(host);
  expect(panel.textContent).toContain('Use a field from');
  const sections = Array.from(panel.querySelectorAll('details'));
  const advanced = sections.find(section => section.querySelector('summary')?.textContent === 'For developers');
  expect(advanced?.open).toBe(false);
  expect(advanced?.textContent).toContain('Open automation JSON');
  expect(advanced?.textContent).toContain('Formula');
  const paths = panel.querySelector('[aria-label="Goes to"]');
  expect(paths?.querySelector('h3')?.textContent).toBe('Goes to');
  expect(paths?.closest('details')).toBeNull();
  expect(paths?.querySelector('summary')).toBeNull();
});

it('can cancel local test value edits without changing saved values', async () => {
  const { host } = await mountWorkspace(flowOf({}, [branch('check', leaf('trigger.properties.total', 12))]), 'check');
  await click(host.querySelector<HTMLElement>('#studio-inspector-tab-input')!);
  const area = host.querySelector<HTMLTextAreaElement>('[aria-label="Pinned JSON"]')!;
  const editValues = Array.from(area.closest('section')!.querySelectorAll('button')).find(button => button.textContent === 'Edit values')!;
  expect(editValues).toBeDefined();
  await click(editValues);
  expect(editValues.getAttribute('aria-expanded')).toBe('true');
  const initial = area.value;
  await type(area, '{"amount":99}');
  expect(area.value).toBe('{"amount":99}');
  await click(Array.from(area.closest('section')!.querySelectorAll('button')).find(button => button.textContent === 'Cancel')!);
  expect(area.value).toBe(initial);
  expect(editValues.getAttribute('aria-expanded')).toBe('false');
});
