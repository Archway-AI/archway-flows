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
  await click(viewTab(host, 'JSON'));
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
  it('does not publish within 250 ms of Edit and publishes after 650 ms', async () => {
    const { host, publishFlow } = await mount(publishableFlow(), { mode: 'view' });
    await click(button(host, 'Edit'));
    await settle(250);
    await click(button(host, 'Publish'));
    await settle(40);
    expect(publishFlow).not.toHaveBeenCalled();
    await settle(400);
    await click(button(host, 'Publish'));
    await settle(80);
    const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(item => /^Publish$/.test((item.textContent ?? '').trim()) && item.closest('[role="dialog"], [role="alertdialog"]'));
    if (confirm) await click(confirm);
    await settle(80);
    expect(publishFlow).toHaveBeenCalledTimes(1);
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
    expect(section?.querySelectorAll('button').length).toBe(2);
  });

  it('removes a line with the keyboard and undo brings it back in one step', async () => {
    const { host } = await mount(goesToFlow(), { mode: 'edit', node: 'route' });
    const first = lineOf(host)?.querySelector<HTMLButtonElement>('button');
    expect(first?.textContent).toContain('Remove line');
    first?.focus();
    await click(first);
    expect(lineOf(host)?.querySelectorAll('button').length).toBe(1);
    await click(host.querySelector('[aria-label="Undo"]'));
    expect(lineOf(host)?.querySelectorAll('button').length).toBe(2);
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
