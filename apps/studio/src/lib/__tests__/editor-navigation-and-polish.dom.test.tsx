import { STANDALONE_FLOWS } from '../standalone-catalog';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowsStudioWorkspace } from '../../components/FlowsStudioWorkspace';
import { PUBLISH_WAIT_MESSAGE } from '../editor-actions';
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
  window.history.replaceState(null, '', '/');
});

const trigger = { id: 'start', type: 'connections_event', eventName: 'order.created' };

function flowOf(nodes: Json[], edges: Json[]): StudioFlow {
  return { schema: 'flows/v1', slug: 'dom-flow', title: 'Dom flow', trigger, nodes, edges } as unknown as StudioFlow;
}

const sameTargetFlow = () =>
  flowOf(
    [
      { id: 'route', type: 'branch', title: 'Route', condition: { op: 'in', path: 'trigger.properties.count', values: [1, 2] } },
      { id: 'tag', type: 'noop', title: 'Tag order' },
    ],
    [
      { from: 'start', port: 'out', to: 'route' },
      { from: 'route', port: 'true', to: 'tag' },
      { from: 'route', port: 'false', to: 'tag' },
    ],
  );

const loopFlow = () =>
  flowOf(
    [
      { id: 'each', type: 'for_each', title: 'Each order', items: '{{ trigger.properties.items }}', body: { nodes: [] } },
      { id: 'a', type: 'noop', title: 'Alpha step' },
      { id: 'b', type: 'noop', title: 'Beta step' },
    ],
    [
      { from: 'start', port: 'out', to: 'each' },
      { from: 'each', port: 'item', to: 'a' },
      { from: 'each', port: 'done', to: 'b' },
    ],
  );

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

const timedRun: StudioRun = {
  id: 'run_timed',
  flowSlug: 'dom-flow',
  status: 'succeeded',
  dryRun: true,
  steps: [
    { nodeId: 'each', status: 'succeeded', output: { count: 1 }, durationMs: 8 },
    { nodeId: 'a', status: 'succeeded', output: { ok: true }, durationMs: 1234 },
    { nodeId: 'b', status: 'succeeded', output: { ok: true } },
  ],
} as unknown as StudioRun;

async function settle(ms = 0) {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, ms));
  });
}

async function mount(
  flow: StudioFlow,
  query: Json = { mode: 'edit' },
  options: { saveDraft?: (next: StudioFlow) => Promise<StudioFlow>; simulateFlow?: () => Promise<StudioRun> } = {},
) {
  const saveDraft = vi.fn(options.saveDraft ?? (async (next: StudioFlow) => next));
  const publishFlow = vi.fn(async () => undefined);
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
    simulateFlow: vi.fn(options.simulateFlow ?? (async () => timedRun)),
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
  return { host, saveDraft, publishFlow };
}

async function click(element: Element | null | undefined) {
  if (!element) throw new Error('Nothing to click');
  await act(async () => {
    if (element.matches('[role="tab"]')) element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    (element as HTMLElement).click();
  });
}

function button(scope: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(item => (item.textContent ?? '').trim() === text);
  if (!found) throw new Error(`No button ${text}`);
  return found;
}

function goesTo(host: ParentNode) {
  return host.querySelector('[aria-label="Goes to"]');
}

function goesToRows(host: ParentNode) {
  return Array.from(goesTo(host)?.querySelectorAll('li') ?? []).map(row => (row.textContent ?? '').replace('Remove line', '').trim());
}

function statusTexts(host: ParentNode) {
  return Array.from(host.querySelectorAll('[role="status"]'))
    .map(item => item.textContent ?? '')
    .join(' | ');
}

const leaveOpen = () => document.body.textContent?.includes('You have unsaved changes') ?? false;

function stubHistoryGo() {
  return vi.spyOn(window.history, 'go').mockImplementation(() => {
    setTimeout(() => window.dispatchEvent(new PopStateEvent('popstate')), 0);
  });
}

async function pressBack() {
  await act(async () => {
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await settle(20);
}

async function editSomething(host: ParentNode) {
  await click(host.querySelector('button.studio-goes-to-remove'));
}

function stubNavigation() {
  const assign = vi.fn();
  const replace = vi.fn();
  const real = window.location;
  vi.stubGlobal('location', {
    get href() {
      return real.href;
    },
    get origin() {
      return real.origin;
    },
    get pathname() {
      return real.pathname;
    },
    get search() {
      return real.search;
    },
    get hash() {
      return real.hash;
    },
    assign,
    replace,
  });
  return { assign, replace };
}

describe('item 1: the chosen view stays in the address after Save draft', () => {
  it('keeps a view change made while the guard step is in flight', async () => {
    stubHistoryGo();
    const { host } = await mount(sameTargetFlow(), { mode: 'edit', node: 'route' });
    await editSomething(host);
    window.history.replaceState(window.history.state, '', '/?view=json');
    await click(button(host, 'Save draft'));
    await settle(80);
    expect(window.location.search).toBe('?view=json');
  });
});

describe('item 2: a tab with no earlier page', () => {
  it('goes to the automations list when Leave without saving finds nothing to go back to', async () => {
    const go = stubHistoryGo();
    Object.defineProperty(window.history, 'length', { configurable: true, get: () => 2 });
    const { host } = await mount(sameTargetFlow(), { mode: 'edit', node: 'route' });
    const { replace } = stubNavigation();
    await editSomething(host);
    await pressBack();
    expect(leaveOpen()).toBe(true);
    await click(button(document.body, 'Leave without saving'));
    await settle(40);
    expect(replace).toHaveBeenCalledWith('/');
    expect(go).not.toHaveBeenCalled();
    Reflect.deleteProperty(window.history, 'length');
  });

  it('steps back when an earlier page exists', async () => {
    const go = stubHistoryGo();
    Object.defineProperty(window.history, 'length', { configurable: true, get: () => 6 });
    const { host } = await mount(sameTargetFlow(), { mode: 'edit', node: 'route' });
    const { replace } = stubNavigation();
    await editSomething(host);
    await pressBack();
    await click(button(document.body, 'Leave without saving'));
    await settle(40);
    expect(replace).not.toHaveBeenCalled();
    expect(go).toHaveBeenCalledWith(-2);
    Reflect.deleteProperty(window.history, 'length');
  });
});

describe('item 3: selected steps sit above labels', () => {
  it('draws the label layer before the step layer so equal layers keep steps on top', async () => {
    const { host } = await mount(sameTargetFlow(), { mode: 'edit', node: 'route' });
    const labels = host.querySelector('.react-flow__edgelabel-renderer');
    const nodes = host.querySelector('.react-flow__nodes');
    expect(labels).not.toBeNull();
    expect(nodes).not.toBeNull();
    expect(Boolean(labels!.compareDocumentPosition(nodes!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(host.querySelector('.react-flow__node[data-id="route"]')?.classList.contains('selected')).toBe(true);
  });
});

describe('item 4: Goes to and Undo', () => {
  it('removes only the exit that was chosen when two exits reach the same step', async () => {
    const { host } = await mount(sameTargetFlow(), { mode: 'edit', node: 'route' });
    expect(goesToRows(host)).toHaveLength(2);
    expect(host.querySelectorAll('button.studio-goes-to-remove')).toHaveLength(2);
    await click(host.querySelector('button.studio-goes-to-remove'));
    const rows = goesToRows(host);
    expect(rows).toHaveLength(2);
    expect(host.querySelectorAll('button.studio-goes-to-remove')).toHaveLength(1);
    expect(rows.filter(text => text.includes('Tag order'))).toHaveLength(1);
  });

  it('keeps the two loop rows in place after Remove line', async () => {
    const { host } = await mount(loopFlow(), { mode: 'edit', node: 'each' });
    const exits = () => Array.from(goesTo(host)?.querySelectorAll('.studio-goes-to-exit') ?? [], item => item.textContent);
    const originalExits = exits();
    expect(originalExits).toEqual(['Each item', 'Done']);
    const before = goesToRows(host);
    expect(before).toHaveLength(2);
    const buttons = Array.from(host.querySelectorAll('button.studio-goes-to-remove') ?? []);
    await click(buttons[1]);
    const after = goesToRows(host);
    expect(after).toHaveLength(2);
    expect(after[0]).toBe(before[0]);
    expect(exits()).toEqual(originalExits);
    expect(after[1]).not.toContain('Beta step');
    expect(after[1]).not.toContain('Alpha step');
  });

  it('moves focus to a live control after the last Undo is pressed', async () => {
    const { host } = await mount(sameTargetFlow(), { mode: 'edit', node: 'route' });
    await editSomething(host);
    const undo = host.querySelector<HTMLButtonElement>('[aria-label="Undo"]')!;
    const redo = host.querySelector<HTMLButtonElement>('[aria-label="Redo"]')!;
    undo.focus();
    await click(undo);
    await act(async () => {
      await new Promise(resolve => window.requestAnimationFrame(() => resolve(undefined)));
    });
    expect(undo.disabled).toBe(true);
    expect(redo.disabled).toBe(false);
    expect(document.activeElement).toBe(redo);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('falls back to the canvas when nothing can be redone', async () => {
    const { host } = await mount(sameTargetFlow(), { mode: 'edit', node: 'route' });
    await editSomething(host);
    const undo = host.querySelector<HTMLButtonElement>('[aria-label="Undo"]')!;
    const redo = host.querySelector<HTMLButtonElement>('[aria-label="Redo"]')!;
    await click(undo);
    redo.focus();
    await click(redo);
    await act(async () => {
      await new Promise(resolve => window.requestAnimationFrame(() => resolve(undefined)));
    });
    expect(redo.disabled).toBe(true);
    expect(undo.disabled).toBe(false);
    expect(document.activeElement).toBe(undo);
  });
});

describe('item 5: step times', () => {
  it('keeps each recorded time in the selected step details', async () => {
    const { host } = await mount(loopFlow(), { mode: 'edit', node: 'each' });
    await click(button(host, 'Test'));
    await settle();
    const panelRoot = Array.from(host.querySelectorAll<HTMLElement>('.studio-inspector')).find(item => !item.hidden)!;
    await click(button(panelRoot, 'Output'));
    const rows = () => host.querySelectorAll<HTMLButtonElement>('.studio-test-steps button.studio-test-step');
    expect(rows()).toHaveLength(3);
    const times = [];
    for (let index = 0; index < 3; index++) {
      const row = rows()[index]!;
      expect(row.textContent).not.toMatch(/8 ms|1\.2 s/);
      await click(row);
      const timing = Array.from(host.querySelectorAll('.studio-test-step-detail details')).find(item =>
        item.querySelector('summary')?.textContent === 'Timing');
      times.push(timing?.textContent?.replace('Timing', '').trim() ?? '');
    }
    expect(times).toEqual(['8 ms', '1.2 s', '']);
  });
});

describe('item 6: leaving by a link', () => {
  it('replaces the guard entry so the flow is in history once', async () => {
    stubHistoryGo();
    const { host } = await mount(sameTargetFlow(), { mode: 'edit', node: 'route' });
    const { assign, replace } = stubNavigation();
    await editSomething(host);
    const link = document.createElement('a');
    link.href = '/runs';
    link.textContent = 'Runs';
    host.appendChild(link);
    await click(link);
    expect(leaveOpen()).toBe(true);
    await click(button(document.body, 'Leave without saving'));
    await settle(20);
    expect(replace).toHaveBeenCalledWith('http://localhost:3000/runs');
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('item 8: an ignored Publish press', () => {
  async function pressPublish(host: ParentNode) {
    await click(button(host, 'Publish'));
    await settle(80);
    const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      item => /^Publish$/.test((item.textContent ?? '').trim()) && item.closest('[role="dialog"], [role="alertdialog"]'),
    );
    if (confirm) await click(confirm);
    await settle(80);
  }

  it('says to wait, and a second press does not restart the wait', async () => {
    const { host, publishFlow } = await mount(publishableFlow(), { mode: 'view' });
    await click(button(host, 'Edit'));
    await settle(200);
    await click(button(host, 'Publish'));
    expect(statusTexts(host)).toContain(PUBLISH_WAIT_MESSAGE);
    expect(publishFlow).not.toHaveBeenCalled();
    await settle(250);
    await click(button(host, 'Publish'));
    await settle(200);
    await pressPublish(host);
    expect(publishFlow).toHaveBeenCalledTimes(1);
  });
});

describe('item 9: a repeating key blocks Publish without a key-up listener', () => {
  it('blocks after a repeat even if the key is never released, and allows a later fresh press', async () => {
    const { host, publishFlow } = await mount(publishableFlow(), { mode: 'edit' });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }));
    });
    await click(button(host, 'Publish'));
    await settle(80);
    expect(publishFlow).not.toHaveBeenCalled();
    expect(statusTexts(host)).not.toContain(PUBLISH_WAIT_MESSAGE);
    await settle(700);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: false, bubbles: true, cancelable: true }));
    });
    await click(button(host, 'Publish'));
    await settle(80);
    const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      item => /^Publish$/.test((item.textContent ?? '').trim()) && item.closest('[role="dialog"], [role="alertdialog"]'),
    );
    if (confirm) await click(confirm);
    await settle(80);
    expect(publishFlow).toHaveBeenCalledTimes(1);
  });
});

describe('item 10: the skip link with unsaved work', () => {
  function addSkip(host: HTMLElement) {
    const main = document.createElement('main');
    main.id = 'main-content';
    host.appendChild(main);
    const skip = document.createElement('a');
    skip.href = '#main-content';
    skip.textContent = 'Skip to main content';
    host.appendChild(skip);
    return skip;
  }

  it('never asks about leaving when pressed twice with unsaved edits', async () => {
    const go = stubHistoryGo();
    const push = vi.spyOn(window.history, 'pushState');
    const { host } = await mount(sameTargetFlow(), { mode: 'edit', node: 'route' });
    await editSomething(host);
    const skip = addSkip(host);
    const before = push.mock.calls.length;
    const replace = vi.spyOn(window.history, 'replaceState');
    await click(skip);
    await click(skip);
    await settle(20);
    expect(replace.mock.calls.map(call => call[2])).toEqual(['/#main-content', '/#main-content']);
    expect(leaveOpen()).toBe(false);
    expect(push.mock.calls.length).toBe(before);
    expect(window.location.hash).toBe('#main-content');
    expect(go).not.toHaveBeenCalled();
  });

  it('leaves in one step after the skip link was used before typing', async () => {
    const go = stubHistoryGo();
    Object.defineProperty(window.history, 'length', { configurable: true, get: () => 6 });
    const { host } = await mount(sameTargetFlow(), { mode: 'edit', node: 'route' });
    const skip = addSkip(host);
    const replace = vi.spyOn(window.history, 'replaceState');
    await click(skip);
    expect(replace.mock.calls.map(call => call[2])).toEqual(['/#main-content']);
    expect(window.location.hash).toBe('#main-content');
    await editSomething(host);
    await pressBack();
    expect(leaveOpen()).toBe(true);
    await click(button(document.body, 'Leave without saving'));
    await settle(40);
    expect(go.mock.calls.map(call => call[0])).toEqual([-2]);
    Reflect.deleteProperty(window.history, 'length');
  });
});


describe('leftover exits, phone scroll, repeat publish, and save-and-leave', () => {
  it('shows leftover error and removed branch exits in Goes to and removes them', async () => {
    const leftoverFlow = flowOf(
      [
        { id: 'http1', type: 'http_request', title: 'Call API', onError: 'stop' },
        { id: 'next', type: 'noop', title: 'Next' },
        { id: 'alert', type: 'noop', title: 'Tell the team' },
      ],
      [
        { from: 'start', port: 'out', to: 'http1' },
        { from: 'http1', port: 'out', to: 'next' },
        { from: 'http1', port: 'error', to: 'alert' },
      ],
    );
    const { host } = await mount(leftoverFlow, { mode: 'edit', node: 'http1' });
    const list = goesTo(host)!;
    expect(list.textContent).toContain('Exit no longer used');
    expect(list.textContent).toContain('Tell the team');
    const removeBtn = Array.from(list.querySelectorAll<HTMLButtonElement>('button')).find(btn =>
      (btn.getAttribute('aria-label') ?? '').includes('Exit no longer used to Tell the team'),
    );
    expect(removeBtn).toBeTruthy();
    await click(removeBtn);
    expect(goesTo(host)?.textContent).not.toContain('Exit no longer used');
    expect(goesTo(host)?.textContent).toContain('Next');
  });

  it('moves focus to the next Remove line button, not the last, when removing the first of several lines', async () => {
    const multiBranch = flowOf(
      [
        {
          id: 'sw',
          type: 'switch',
          title: 'Route',
          cases: [
            { port: 'c1', label: 'One' },
            { port: 'c2', label: 'Two' },
            { port: 'c3', label: 'Three' },
          ],
        },
        { id: 'n1', type: 'noop', title: 'First' },
        { id: 'n2', type: 'noop', title: 'Second' },
        { id: 'n3', type: 'noop', title: 'Third' },
      ],
      [
        { from: 'start', port: 'out', to: 'sw' },
        { from: 'sw', port: 'c1', to: 'n1' },
        { from: 'sw', port: 'c2', to: 'n2' },
        { from: 'sw', port: 'c3', to: 'n3' },
      ],
    );
    const { host } = await mount(multiBranch, { mode: 'edit', node: 'sw' });
    const buttonsBefore = Array.from(goesTo(host)!.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttonsBefore).toHaveLength(3);
    const remove = goesTo(host)?.querySelector('summary');
    expect(remove?.textContent).toBe('Remove line');
    await click(remove!);
    await click(buttonsBefore[0]);
    await settle(20);
    const focused = document.activeElement as HTMLElement | null;
    expect(focused?.getAttribute('aria-label')).toContain('Second');
  });

  it('does not crash and moves focus past an open exit gap when removing a line', async () => {
    const gappedBranch = flowOf(
      [
        {
          id: 'sw',
          type: 'switch',
          title: 'Route',
          cases: [
            { port: 'gold', label: 'gold' },
            { port: 'platinum', label: 'platinum' },
            { port: 'silver', label: 'silver' },
          ],
        },
        { id: 'n1', type: 'noop', title: 'Gold step' },
        { id: 'n3', type: 'noop', title: 'Silver step' },
      ],
      [
        { from: 'start', port: 'out', to: 'sw' },
        { from: 'sw', port: 'gold', to: 'n1' },
        { from: 'sw', port: 'silver', to: 'n3' },
      ],
    );
    const { host } = await mount(gappedBranch, { mode: 'edit', node: 'sw' });
    const buttonsBefore = Array.from(goesTo(host)!.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttonsBefore).toHaveLength(2);
    await click(buttonsBefore[0]);
    await settle(20);
    const focused = document.activeElement as HTMLElement | null;
    expect(focused?.getAttribute('aria-label')).toContain('Silver step');
  });

  it('keeps Published message when Enter is held on Publish and clears Wait a moment once ready', async () => {
    const { host, publishFlow } = await mount(publishableFlow(), { mode: 'view' });
    await click(button(host, 'Edit'));
    await settle(150);
    await click(button(host, 'Publish'));
    expect(statusTexts(host)).toContain(PUBLISH_WAIT_MESSAGE);
    await settle(550);
    expect(statusTexts(host)).not.toContain(PUBLISH_WAIT_MESSAGE);

    await click(button(host, 'Publish'));
    await settle(80);
    const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      item => /^Publish$/.test((item.textContent ?? '').trim()) && item.closest('[role="dialog"], [role="alertdialog"]'),
    );
    if (confirm) await click(confirm);
    await settle(80);
    expect(publishFlow).toHaveBeenCalledTimes(1);
    expect(statusTexts(host)).toContain('Published active automation version.');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }));
    });
    await click(button(host, 'Publish'));
    await settle(80);
    expect(publishFlow).toHaveBeenCalledTimes(1);
    expect(statusTexts(host)).toContain('Published active automation version.');
    expect(statusTexts(host)).not.toContain(PUBLISH_WAIT_MESSAGE);

    await settle(650);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', repeat: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', repeat: true, bubbles: true, cancelable: true }));
    });
    await click(button(host, 'Publish'));
    await settle(80);
    const confirmSecond = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      item => /^Publish$/.test((item.textContent ?? '').trim()) && item.closest('[role="dialog"], [role="alertdialog"]'),
    );
    if (confirmSecond) await click(confirmSecond);
    await settle(80);
    expect(publishFlow).toHaveBeenCalledTimes(2);
  });

  it('scrolls the panel into view at 390 px, returns to the canvas on close, respects reduced motion, and does not scroll at 1440 px', async () => {
    const scrollSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrollSpy });
    const origWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;

    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
      window.matchMedia = vi.fn((query: string) => ({
        matches: query.includes('768px') || query.includes('reduced-motion'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })) as unknown as typeof window.matchMedia;

      const { host } = await mount(sameTargetFlow(), { mode: 'edit' });
      scrollSpy.mockClear();
      await click(host.querySelector<HTMLButtonElement>('.studio-check-button'));
      await settle(30);
      expect(scrollSpy).toHaveBeenCalledWith({ block: 'start', behavior: 'auto' });

      scrollSpy.mockClear();
      await click(host.querySelector<HTMLButtonElement>('[aria-label="Close check"]'));
      await settle(30);
      expect(scrollSpy).toHaveBeenCalledWith({ block: 'start', behavior: 'auto' });

      window.matchMedia = vi.fn((query: string) => ({
        matches: query.includes('768px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })) as unknown as typeof window.matchMedia;

      scrollSpy.mockClear();
      await click(button(host, 'Test'));
      await settle(80);
      expect(scrollSpy).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' });

      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
      window.matchMedia = vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })) as unknown as typeof window.matchMedia;

      scrollSpy.mockClear();
      await click(host.querySelector<HTMLButtonElement>('.studio-check-button'));
      await settle(30);
      expect(scrollSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origWidth });
      window.matchMedia = origMatchMedia;
    }
  });

  it('Save draft and leave goes to the list when there is no earlier page, and stays on failed save', async () => {
    const go = stubHistoryGo();
    Object.defineProperty(window.history, 'length', { configurable: true, get: () => 2 });
    let shouldFail = true;
    const { host } = await mount(sameTargetFlow(), { mode: 'edit', node: 'route' }, {
      saveDraft: async next => {
        if (shouldFail) throw new Error('Disk full');
        return next;
      },
    });
    const { replace } = stubNavigation();
    await editSomething(host);
    await pressBack();
    expect(leaveOpen()).toBe(true);
    await click(button(document.body, 'Save draft and leave'));
    await settle(60);
    expect(replace).not.toHaveBeenCalled();
    expect(leaveOpen()).toBe(true);

    await click(button(document.body, 'Stay'));
    await settle(30);
    expect(leaveOpen()).toBe(false);

    shouldFail = false;
    await pressBack();
    expect(leaveOpen()).toBe(true);
    await click(button(document.body, 'Save draft and leave'));
    await settle(80);
    expect(replace).toHaveBeenCalledWith('/');
    expect(go).not.toHaveBeenCalledWith(-2);
    Reflect.deleteProperty(window.history, 'length');
  });

  it('gives distinct remove button names to duplicate leftover lines pointing to steps with the same name', async () => {
    const flow = flowOf(
      [
        {
          id: 'route',
          type: 'switch',
          title: 'Route by total',
          cases: [{ name: 'vip', predicate: { op: 'equals', path: 'trigger.tier', value: 'vip' } }],
          default: true,
        },
        { id: 'team_a', type: 'noop', title: 'Tell the team' },
        { id: 'team_b', type: 'noop', title: 'Tell the team' },
      ],
      [
        { from: 'start', port: 'out', to: 'route' },
        { from: 'route', port: 'old_a', to: 'team_a' },
        { from: 'route', port: 'old_b', to: 'team_b' },
      ],
    );
    const { host } = await mount(flow, { mode: 'edit', node: 'route' });
    const removeButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('.studio-goes-to-remove'));
    const labels = removeButtons.map(btn => btn.getAttribute('aria-label'));
    expect(labels).toEqual([
      'Remove line: Exit no longer used to Tell the team (1 of 2)',
      'Remove line: Exit no longer used to Tell the team (2 of 2)',
    ]);
  });

  it('does not jump to Test results when a slow dry run finishes while typing in an input', async () => {
    let finishRun: ((run: StudioRun) => void) | null = null;
    const { host } = await mount(sameTargetFlow(), { mode: 'edit', node: 'route' }, {
      simulateFlow: () =>
        new Promise<StudioRun>(resolve => {
          finishRun = resolve;
        }),
    });
    await click(button(host, 'Test'));
    await settle(20);
    const titleInput = host.querySelector<HTMLInputElement>('.studio-inspector input');
    expect(titleInput).not.toBeNull();
    titleInput!.focus();
    expect(document.activeElement).toBe(titleInput);

    finishRun!({
      id: 'sim_slow_typing',
      flowSlug: 'dom-flow',
      status: 'succeeded',
      dryRun: true,
      startedAt: '2026-12-25T10:00:00.000Z',
      finishedAt: '2026-12-25T10:00:01.000Z',
      steps: [],
    } as StudioRun);
    await settle(60);

    expect(document.activeElement).toBe(titleInput);
    const setupTab = host.querySelector<HTMLButtonElement>('.studio-inspector [role="tab"][aria-selected="true"]');
    expect(setupTab?.textContent?.trim()).toBe('Settings');
  });

  it('scrolls the opened step panel into view on initial mount at 390 px when a step is in the address', async () => {
    const scrollSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrollSpy });
    const origWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
      window.matchMedia = vi.fn((query: string) => ({
        matches: query.includes('768px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })) as unknown as typeof window.matchMedia;

      await mount(sameTargetFlow(), { mode: 'edit', node: 'route' });
      expect(scrollSpy).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' });
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origWidth });
      window.matchMedia = origMatchMedia;
    }
  });
});

it('saves an untouched definition byte for byte, including expressions and nested test data', async () => {
  const original = {
    ...publishableFlow(),
    description: 'Keep whitespace  and punctuation.',
    pinData: { start: { values: [null, false, 0, '', { expression: '{{ trigger.order.id }}' }] } },
  };
  const bytes = JSON.stringify(original);
  const { host, saveDraft } = await mount(original);
  await click(button(host, 'Save draft'));
  await settle();
  expect(saveDraft).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(saveDraft.mock.calls[0]![0])).toBe(bytes);
});

it.each(STANDALONE_FLOWS)('preserves the bytes of an untouched $slug draft', async definition => {
  const original = structuredClone(definition);
  const bytes = JSON.stringify(original);
  const { host, saveDraft } = await mount(original, { mode: 'edit', node: original.nodes[0]?.id ?? original.trigger.id });
  const inspector = host.querySelector('[aria-label="Node inspector"]')!;
  for (const label of ['Input', 'Output', 'Settings']) await click(button(inspector, label));
  await click(button(host, 'Save draft'));
  await settle();
  expect(saveDraft).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(saveDraft.mock.calls[0]![0])).toBe(bytes);
});

it.each([
  ['legacy branch values', sameTargetFlow(), 'route'],
  ['legacy loop body and interpolation', loopFlow(), 'each'],
  ['legacy pagination', flowOf([{ id: 'fetch', type: 'http_request', method: 'GET', url: 'https://example.test/items', paginate: true }],
    [{ from: 'start', port: 'out', to: 'fetch' }]), 'fetch'],
] as const)('keeps %s byte for byte after inspecting the step', async (_, definition, node) => {
  const bytes = JSON.stringify(definition);
  const { host, saveDraft } = await mount(definition, { node, mode: 'edit' });
  const inspector = host.querySelector('[aria-label="Node inspector"]')!;
  for (const label of ['Input', 'Output', 'Settings']) await click(button(inspector, label));
  await click(button(host, 'Save draft'));
  await settle();
  expect(JSON.stringify(saveDraft.mock.calls[0]?.[0])).toBe(bytes);
});
