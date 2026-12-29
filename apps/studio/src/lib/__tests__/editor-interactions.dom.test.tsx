import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowsStudioWorkspace } from '../../components/FlowsStudioWorkspace';
import type { StudioDataSource, StudioFlow, StudioRun } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Json = Record<string, unknown>;

const manifests = [
  {
    triggers: [
      {
        eventName: 'order.created',
        propertiesSchema: { properties: { count: { type: 'number' }, name: { type: 'string' } } },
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

function flowOf(nodes: Json[]): StudioFlow {
  const edges = nodes.map(node => ({ from: 'start', port: 'out', to: String(node.id) }));
  return {
    schema: 'flows/v1',
    slug: 'dom-flow',
    title: 'Dom flow',
    trigger: { id: 'start', type: 'connections_event', eventName: 'order.created' },
    nodes,
    edges,
  } as unknown as StudioFlow;
}

const loopFlow = () =>
  flowOf([{ id: 'each', type: 'for_each', title: 'Each order', items: '{{ trigger.properties.items }}', body: { nodes: [{ id: 'tag', type: 'noop', title: 'Tag order' }] } }]);

const branchFlow = () => flowOf([{ id: 'route', type: 'branch', title: 'Route', condition: { op: 'in', path: 'trigger.properties.count', values: [1, 2] } }]);

const loopRun: StudioRun = {
  id: 'run_loop',
  flowSlug: 'dom-flow',
  status: 'succeeded',
  dryRun: true,
  steps: [
    { nodeId: 'each', status: 'succeeded', output: { count: 2 } },
    { nodeId: 'tag', status: 'succeeded', output: { pass: 1 } },
    { nodeId: 'tag', status: 'succeeded', output: { pass: 2 } },
  ],
} as unknown as StudioRun;

async function settle(ms = 0) {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, ms));
  });
}

async function mount(flow: StudioFlow, query: Json = { mode: 'edit' }) {
  const saveDraft = vi.fn(async (next: StudioFlow) => next);
  const publishFlow = vi.fn(async () => undefined);
  const simulateFlow = vi.fn(async () => loopRun);
  const dataSource = {
    listFlowSummaries: async () => [{ slug: flow.slug, title: flow.title, status: 'active' }],
    listFlows: async () => [flow],
    getFlow: async () => flow,
    saveDraft,
    publishFlow,
    listRuns: async () => [],
    getRun: async () => {
      throw new Error('none');
    },
    getRunSteps: async () => [],
    replayRun: async () => ({}),
    simulateFlow,
    listExtensions: async () => manifests,
  } as unknown as StudioDataSource;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  active = { root, host };
  await act(async () => {
    root.render(<FlowsStudioWorkspace initialFlow={flow} dataSource={dataSource} initialQuery={query as never} />);
  });
  await settle();
  return { host, saveDraft, publishFlow, simulateFlow };
}

async function click(element: Element | null | undefined) {
  if (!element) throw new Error('Nothing to click');
  await act(async () => {
    if (element.matches('[role="tab"]')) element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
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

async function press(key: string, target: Element | null = document.activeElement) {
  if (!target) throw new Error('Nothing focused');
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

function button(scope: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(item => (item.textContent ?? '').trim() === text);
  if (!found) throw new Error(`No button ${text}`);
  return found;
}

function menuItem(scope: ParentNode, label: string): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(item => item.firstChild?.textContent === label);
  if (!found) throw new Error(`No menu item ${label}`);
  return found;
}

function viewTab(scope: ParentNode, label: string): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('.studio-view-tabs [role="tab"]')).find(item => item.textContent === label);
  if (!found) throw new Error(`No view tab ${label}`);
  return found;
}

function link(scope: ParentNode, text: string): HTMLAnchorElement {
  const found = Array.from(scope.querySelectorAll<HTMLAnchorElement>('a[href]')).find(item => (item.textContent ?? '').trim() === text);
  if (!found) throw new Error(`No link ${text}`);
  return found;
}

function panel(host: ParentNode): HTMLElement | null {
  return Array.from(host.querySelectorAll<HTMLElement>('.studio-inspector')).find(item => !item.hidden) ?? null;
}

function panelTitle(host: ParentNode): string {
  return panel(host)?.querySelector('[data-panel-title]')?.textContent ?? '';
}

async function openMore(host: ParentNode) {
  await click(host.querySelector('.studio-more-button'));
}

async function openStep(host: ParentNode, id: string) {
  await click(host.querySelector(`.react-flow__node[data-id="${id}"]`));
}

async function typeJson(host: ParentNode, text: string) {
  await click(viewTab(host, 'For developers'));
  await type(host.querySelector('textarea[aria-label="Canonical flow definition JSON"]'), text);
}

async function finishConditionUnfinished(host: ParentNode) {
  await type(host.querySelector('[aria-label="Condition 1 choices"]'), '');
}

describe('review 41 item 1: typed JSON guards Arrange and Add note', () => {
  it('disables both with the JSON reason and keeps the typed JSON', async () => {
    const { host } = await mount(loopFlow());
    const typed = '{ "schema": "flows/v1", "slug": "dom-flow"';
    await typeJson(host, typed);
    await click(viewTab(host, 'Canvas'));
    expect(host.textContent).toContain('Apply or discard your JSON first');
    await openMore(host);
    const tidy = menuItem(host, 'Arrange');
    const note = menuItem(host, 'Add note');
    expect(tidy.disabled).toBe(true);
    expect(note.disabled).toBe(true);
    expect(tidy.textContent).toContain('Apply or discard your JSON first');
    expect(note.textContent).toContain('Apply or discard your JSON first');
    await click(note);
    expect(host.querySelector('[data-panel-title]')?.textContent ?? '').not.toBe('Sticky note');
    await click(viewTab(host, 'For developers'));
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Canonical flow definition JSON"]')?.value).toBe(typed);
    expect(button(host, 'Discard JSON')).toBeTruthy();
  });
});

describe('review 41 item 2: loop-body test results', () => {
  it('keeps the panel open on the loop step and shows the pass', async () => {
    const { host, simulateFlow } = await mount(loopFlow(), { mode: 'edit', node: 'each' });
    await click(button(host, 'Test'));
    await settle();
    expect(simulateFlow).toHaveBeenCalledTimes(1);
    await click(button(panel(host)!, 'Output'));
    const entries = Array.from(panel(host)!.querySelectorAll<HTMLButtonElement>('.studio-test-step'));
    const second = entries.find(entry => entry.textContent?.includes('Pass 2 of 2'));
    expect(entries.some(entry => entry.textContent?.includes('Pass 1 of 2'))).toBe(true);
    await click(second);
    await settle();
    expect(panel(host)).not.toBeNull();
    expect(panelTitle(host)).toBe('Test results');
    const selected = panel(host)!.querySelector<HTMLButtonElement>('.studio-test-step[aria-pressed="true"]');
    expect(selected?.textContent).toContain('Pass 2 of 2');
    expect(host.querySelector('.react-flow__node[data-id="each"]')?.classList.contains('selected')).toBe(true);
  });
});

describe('review 41 item 3: View mode keeps unsaved work guarded', () => {
  it('shows Unsaved changes in view mode and guards the run links with three choices', async () => {
    const { host } = await mount(loopFlow());
    await openMore(host);
    await click(menuItem(host, 'Add note'));
    await openMore(host);
    await click(menuItem(host, 'View automation'));
    await settle();
    expect(host.querySelector('.studio-unsaved')?.textContent).toBe('Not saved');
    const before = window.location.href;
    for (const text of ['0 runs', '0 held', '0 failed']) {
      await click(link(host, text));
      const dialog = document.querySelector('[role="alertdialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain('You have unsaved changes');
      expect(Array.from(dialog!.querySelectorAll('button')).map(item => item.textContent)).toEqual(['Stay', 'Leave without saving', 'Save draft and leave']);
      expect(window.location.href).toBe(before);
      await click(button(dialog!, 'Stay'));
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    }
  });
});

describe('review 41 item 4: an unfinished condition is a Check problem', () => {
  it('lists the condition under Must fix, Publish opens Check, Save stays off', async () => {
    const { host, publishFlow, saveDraft } = await mount(branchFlow(), { mode: 'edit', node: 'route' });
    await finishConditionUnfinished(host);
    expect(button(host, 'Save draft').disabled).toBe(true);
    const check = host.querySelector<HTMLButtonElement>('.studio-check-button');
    expect(check?.textContent).not.toContain('No problems');
    const publish = button(host, 'Publish');
    expect(publish.disabled).toBe(false);
    await click(publish);
    await settle(40);
    expect(publishFlow).not.toHaveBeenCalled();
    expect(saveDraft).not.toHaveBeenCalled();
    const checkPanel = host.querySelector<HTMLElement>('.studio-check-panel');
    expect(checkPanel?.hidden).toBe(false);
    const mustFix = checkPanel?.textContent ?? '';
    expect(mustFix).toContain('Must fix');
    expect(mustFix).toContain('Add at least one choice.');
    expect(mustFix).not.toContain('No problems');
  });

  it('keeps Save draft and leave open with the condition error', async () => {
    const { host, saveDraft } = await mount(branchFlow(), { mode: 'edit', node: 'route' });
    await finishConditionUnfinished(host);
    await openMore(host);
    await click(menuItem(host, 'View automation'));
    await settle();
    expect(host.querySelector('.studio-unsaved')?.textContent).toBe('Not saved');
    await click(link(host, '0 failed'));
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    await click(button(dialog!, 'Save draft and leave'));
    await settle();
    const after = document.querySelector('[role="alertdialog"]');
    expect(after).not.toBeNull();
    expect(after?.querySelector('[role="alert"]')?.textContent).toContain('Add at least one choice.');
    expect(after?.querySelector('[role="alert"]')?.textContent).toContain('Route');
    expect(after?.querySelector('[role="alert"]')?.textContent).not.toContain('route:');
    expect(saveDraft).not.toHaveBeenCalled();
  });
});

describe('review 41 item 5: the panel belongs to Canvas', () => {
  it('hides the panel in JSON so Apply JSON is free, and brings it back on Canvas', async () => {
    const { host } = await mount(loopFlow(), { mode: 'edit', node: 'each' });
    expect(panelTitle(host)).toBe('Each order');
    await click(viewTab(host, 'For developers'));
    expect(panel(host)).toBeNull();
    const apply = button(host, 'Apply JSON');
    expect(host.textContent).toContain('Changes are not saved until you save the draft.');
    expect(apply.closest('.studio-inspector')).toBeNull();
    await click(viewTab(host, 'Canvas'));
    expect(panelTitle(host)).toBe('Each order');
  });
});

describe('review 41 item 7: Escape in the Test data menu', () => {
  it('closes only the menu and keeps the panel open', async () => {
    const { host } = await mount(loopFlow(), { mode: 'edit', node: 'each' });
    await click(button(panel(host)!, 'Output'));
    const trigger = panel(host)!.querySelector<HTMLButtonElement>('.studio-test-data > button');
    await click(trigger);
    await settle();
    expect(host.querySelector('[role="menu"][aria-label="Test data"]')).not.toBeNull();
    expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull();
    await press('Escape');
    await settle();
    expect(host.querySelector('[role="menu"][aria-label="Test data"]')).toBeNull();
    expect(panelTitle(host)).toBe('Each order');
    expect(document.activeElement).toBe(panel(host)!.querySelector('.studio-test-data > button'));
  });
});

describe('review 41 item 8: panel title focus and return', () => {
  async function expectTitleFocus(host: ParentNode, title: string) {
    await settle(40);
    expect(document.activeElement?.hasAttribute('data-panel-title')).toBe(true);
    expect(document.activeElement?.textContent).toBe(title);
    expect(host.contains(document.activeElement)).toBe(true);
  }

  it('Flow settings takes focus to its title and Escape returns it to More', async () => {
    const { host } = await mount(loopFlow());
    await openMore(host);
    await click(menuItem(host, "Flow settings"));
    await expectTitleFocus(host, "Flow settings");
    await press('Escape');
    await settle();
    expect(panelTitle(host)).not.toBe("Flow settings");
    expect(document.activeElement).toBe(host.querySelector('.studio-more-button'));
  });

  it('Add note takes focus to its title and Escape returns it to More', async () => {
    const { host } = await mount(loopFlow());
    await openMore(host);
    await click(menuItem(host, 'Add note'));
    await expectTitleFocus(host, 'Sticky note');
    const note = host.querySelector('[aria-label="Sticky note settings"]')!;
    expect(note.querySelector('header, .studio-panel-header')?.textContent).not.toContain('note_1');
    expect(note.querySelector('details')?.textContent).toContain('note_1');
    await press('Escape');
    await settle();
    expect(panelTitle(host)).not.toBe('Sticky note');
    expect(document.activeElement).toBe(host.querySelector('.studio-more-button'));
  });

  it('a step panel takes focus to its title and Escape returns it to the step', async () => {
    const { host } = await mount(loopFlow());
    const step = host.querySelector<HTMLElement>('.react-flow__node[data-id="each"]');
    await act(async () => step?.focus());
    await openStep(host, 'each');
    await expectTitleFocus(host, 'Each order');
    await press('Escape');
    await settle(40);
    expect(panel(host)).toBeNull();
    expect(document.activeElement).toBe(host.querySelector('.react-flow__node[data-id="each"]'));
  });

  it('Check takes focus to its title and Escape returns it to the Check button', async () => {
    const { host } = await mount(loopFlow());
    const check = host.querySelector<HTMLButtonElement>('.studio-check-button');
    await act(async () => check?.focus());
    await click(check);
    await expectTitleFocus(host, 'Check');
    await press('Escape');
    await settle();
    expect(host.querySelector<HTMLElement>('.studio-check-panel')?.hidden ?? true).toBe(true);
    expect(document.activeElement).toBe(check);
  });
});

it.each(['Save draft', 'Publish'])('blocks %s until invalid JSON is corrected', async label => {
  const { host, saveDraft, publishFlow } = await mount(loopFlow(), { mode: 'edit', tab: 'json' });
  const editor = host.querySelector<HTMLTextAreaElement>('.studio-json-editor')!;
  const original = editor.value;
  expect(button(host, label).disabled).toBe(false);
  await type(editor, '{"title":');
  expect(host.textContent).toContain('Unexpected end of JSON');
  expect(button(host, label).disabled).toBe(true);
  await click(button(host, label));
  expect(saveDraft).not.toHaveBeenCalled();
  expect(publishFlow).not.toHaveBeenCalled();
  await type(editor, original);
  expect(host.textContent).not.toContain('Unexpected end of JSON');
  await click(button(host, 'Apply JSON'));
  expect(button(host, label).disabled).toBe(false);
  await type(editor, '{"title":');
  await click(button(host, 'Discard JSON'));
  expect(button(host, label).disabled).toBe(false);
});
