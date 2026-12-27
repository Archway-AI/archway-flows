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
  vi.restoreAllMocks();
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


const simpleFlow = () => flowOf([{ id: 'tag', type: 'noop', title: 'Tag order' }]);

const publishableFlow = () =>
  ({
    schema: 'archway.flows.definition.v1',
    slug: 'dom-flow',
    title: 'Dom flow',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'done', type: 'noop', title: 'Done' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  }) as unknown as StudioFlow;

const goesToFlow = () =>
  ({
    schema: 'flows/v1',
    slug: 'dom-flow',
    title: 'Dom flow',
    trigger: { id: 'start', type: 'connections_event', eventName: 'order.created' },
    nodes: [
      { id: 'route', type: 'branch', title: 'Route', condition: { op: 'in', path: 'trigger.properties.count', values: [1, 2] } },
      { id: 'tag', type: 'noop', title: 'Tag order' },
      { id: 'hold', type: 'noop', title: 'Hold order' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'route' },
      { from: 'route', port: 'true', to: 'tag' },
      { from: 'route', port: 'false', to: 'hold' },
    ],
  }) as unknown as StudioFlow;

function lineOf(host: ParentNode) {
  return host.querySelector('[aria-label="Goes to"]');
}

describe('stack item 1: Publish is ignored right after Edit', () => {
  it('does not publish within 250 ms of Edit and publishes 650 ms after the blocked try', async () => {
    const { host, publishFlow } = await mount(publishableFlow(), { mode: 'view' });
    await click(button(host, 'Edit'));
    await settle(250);
    await click(button(host, 'Publish'));
    await settle(40);
    expect(publishFlow).not.toHaveBeenCalled();
    await settle(650);
    await click(button(host, 'Publish'));
    await settle(80);
    const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(item => /^Publish$/.test((item.textContent ?? '').trim()) && item.closest('[role="dialog"], [role="alertdialog"]'));
    if (confirm) await click(confirm);
    await settle(80);
    expect(publishFlow).toHaveBeenCalledTimes(1);
  });
});

async function hold(repeat: boolean) {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true }));
  });
}

async function release() {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true, cancelable: true }));
  });
}

async function confirmPublish() {
  await settle(80);
  const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(item => /^Publish$/.test((item.textContent ?? '').trim()) && item.closest('[role="dialog"], [role="alertdialog"]'));
  if (confirm) await click(confirm);
  await settle(80);
}

describe('review round 3: a held Enter key never publishes', () => {
  it.each(['Edit', 'Publish'])('ignores repeated Enter at 450 ms and 1,900 ms after %s and publishes on a fresh press', async origin => {
    const { host, publishFlow } = await mount(publishableFlow(), { mode: origin === 'Edit' ? 'view' : 'edit' });
    if (origin === 'Edit') await click(button(host, 'Edit'));
    await hold(false);
    for (const wait of [450, 1450]) {
      await settle(wait);
      await hold(true);
      await click(button(host, 'Publish'));
      await confirmPublish();
      expect(publishFlow).not.toHaveBeenCalled();
    }
    await release();
    await settle(100);
    await hold(false);
    await click(button(host, 'Publish'));
    await confirmPublish();
    expect(publishFlow).not.toHaveBeenCalled();
    await release();
    await settle(700);
    await hold(false);
    await click(button(host, 'Publish'));
    await confirmPublish();
    expect(publishFlow).toHaveBeenCalledTimes(1);
  });
});

function stubHistoryGo() {
  return vi.spyOn(window.history, 'go').mockImplementation(() => {
    setTimeout(() => window.dispatchEvent(new PopStateEvent('popstate')), 0);
  });
}

describe('review round 3: Back keeps guarding unsaved work', () => {
  async function pressBack() {
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await settle(20);
  }

  async function removeLine(host: ParentNode) {
    await click(host.querySelector('button.studio-goes-to-remove'));
  }

  const leaveTitle = () => document.body.textContent?.includes('You have unsaved changes') ?? false;

  async function stay() {
    await click(button(document.body, 'Stay'));
    await settle(20);
  }

  it('opens the leave guard after type, save, type, back', async () => {
    stubHistoryGo();
    const { host, saveDraft } = await mount(goesToFlow(), { mode: 'edit', node: 'route' });
    await removeLine(host);
    await click(button(host, 'Save draft'));
    await settle(50);
    expect(saveDraft).toHaveBeenCalled();
    await removeLine(host);
    await pressBack();
    expect(leaveTitle()).toBe(true);
    await stay();
    expect(leaveTitle()).toBe(false);
    await pressBack();
    expect(leaveTitle()).toBe(true);
  });

  it('opens the leave guard after type, undo, redo, back', async () => {
    stubHistoryGo();
    const { host } = await mount(goesToFlow(), { mode: 'edit', node: 'route' });
    await removeLine(host);
    await click(host.querySelector('[aria-label="Undo"]'));
    await click(host.querySelector('[aria-label="Redo"]'));
    await pressBack();
    expect(leaveTitle()).toBe(true);
    await stay();
    await pressBack();
    expect(leaveTitle()).toBe(true);
  });

  it('steps one page back on Save draft and leave', async () => {
    const go = stubHistoryGo();
    const { host } = await mount(goesToFlow(), { mode: 'edit', node: 'route' });
    await removeLine(host);
    await pressBack();
    expect(leaveTitle()).toBe(true);
    await click(button(document.body, 'Save draft and leave'));
    await settle(80);
    expect(go.mock.calls.map(call => call[0])).toEqual([-1, -1]);
  });

  it('does not ask when only the hash changes, by popstate or by anchor click', async () => {
    const go = stubHistoryGo();
    const { host } = await mount(goesToFlow(), { mode: 'edit', node: 'route' });
    await removeLine(host);
    const skip = document.createElement('a');
    skip.href = '#main-content';
    skip.textContent = 'Skip to main content';
    host.appendChild(skip);
    await click(skip);
    expect(leaveTitle()).toBe(false);
    window.history.replaceState(window.history.state, '', '#main-content');
    await pressBack();
    expect(leaveTitle()).toBe(false);
    expect(go).not.toHaveBeenCalled();
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    await pressBack();
    expect(leaveTitle()).toBe(false);
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
  });
});

describe('stack item 16: Goes to lists each line and removes it in one undo step', () => {
  it('lists both exits with their step titles', async () => {
    const { host } = await mount(goesToFlow(), { mode: 'edit', node: 'route' });
    const section = lineOf(host);
    expect(section).not.toBeNull();
    const text = section?.textContent ?? '';
    expect(text).toContain('Tag order');
    expect(text).toContain('Hold order');
    expect(section?.querySelectorAll('button').length).toBe(0);
    const more = host.querySelector('.studio-step-more');
    expect(more?.querySelectorAll('button.studio-goes-to-remove').length).toBe(2);
  });

  it('removes a line with the keyboard and undo brings it back in one step', async () => {
    const { host } = await mount(goesToFlow(), { mode: 'edit', node: 'route' });
    const more = host.querySelector<HTMLDetailsElement>('.studio-step-more')!;
    await click(more.querySelector('summary'));
    const first = more.querySelector<HTMLButtonElement>('button.studio-goes-to-remove');
    expect(first?.textContent).toContain('Remove line');
    first?.focus();
    await click(first);
    expect(more.querySelectorAll('button.studio-goes-to-remove').length).toBe(1);
    await click(host.querySelector('[aria-label="Undo"]'));
    expect(more.querySelectorAll('button.studio-goes-to-remove').length).toBe(2);
  });
});

describe('stack item 4 and 5: re-entry', () => {
  it('is hidden on a schedule start and shown with the explanation elsewhere', async () => {
    const scheduled = { ...simpleFlow(), trigger: { id: 'start', type: 'schedule', cron: '0 9 * * *' } } as unknown as StudioFlow;
    const first = await mount(scheduled, { mode: 'edit', node: 'start' });
    expect(first.host.textContent).not.toContain('same customer, order or ticket');
    await act(async () => active?.root.unmount());
    active?.host.remove();
    active = null;
    const second = await mount(simpleFlow(), { mode: 'edit', node: 'start' });
    expect(second.host.textContent).toContain('same customer, order or ticket');
  });
});
