import { act } from 'react';
import { createEstateExtensionRegistry } from '@archwayai/flows-extensions';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowsStudioWorkspace } from '../../components/FlowsStudioWorkspace';
import { exportStudioConfig } from '../gitops';
import { createStandaloneDataSource } from '../standalone-catalog';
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

async function mount(flow: StudioFlow, query: Json = { mode: 'edit' }, source: Partial<StudioDataSource> = {}) {
  const saveDraft = vi.fn(source.saveDraft ?? (async (next: StudioFlow) => next));
  const publishFlow = vi.fn(source.publishFlow ?? (async () => undefined));
  const simulateFlow = vi.fn(async () => loopRun);
  const dataSource = {
    ...source,
    listFlowSummaries: async () => [{ slug: flow.slug, title: flow.title, status: 'active' }],
    listFlows: async () => [flow],
    getFlow: source.getFlow ?? (async () => flow),
    saveDraft,
    publishFlow,
    listRuns: async () => [],
    getRun: async () => {
      throw new Error('none');
    },
    getRunSteps: async () => [],
    replayRun: async () => ({}),
    simulateFlow,
    listExtensions: source.listExtensions ?? (async () => manifests),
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

async function publish(host: ParentNode) {
  await click(button(host, 'Publish'));
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain('This saves the draft');
  await click(button(dialog!, 'Publish'));
}

it('adds exactly one immutable version when publishing a saved standalone draft', async () => {
  const source = createStandaloneDataSource();
  const flow = await source.createFlowFromTemplate!('commerce-vip-tier-tag', 'vip-local', 'Tag customers');
  const { host } = await mount(flow, { mode: 'edit' }, source);
  await click(button(host, 'Save draft'));
  const before = await source.listVersions!(flow.slug);
  expect(before).toHaveLength(2);

  await publish(host);
  const versions = await source.listVersions!(flow.slug);
  expect(versions).toHaveLength(3);
  expect(versions.slice(0, 2)).toEqual(before);
  expect(versions[2]).toMatchObject({ version: 3, published: true, definition: before[1]!.definition });
});

async function mountVersionHistory() {
  const source = createStandaloneDataSource();
  const first = await source.createFlowFromTemplate!('commerce-vip-tier-tag', 'vip-history', 'Tag customers');
  const flow = await source.saveDraft({ ...first, title: 'Tag VIP customers' });
  const getFlow = vi.fn(source.getFlow);
  const { host, publishFlow, saveDraft, simulateFlow } = await mount(flow, { mode: 'edit' }, { ...source, getFlow });
  await publish(host);
  publishFlow.mockClear();
  await click(viewTab(host, 'Versions'));
  const status = () => Array.from(host.querySelectorAll('.studio-json-pane [role="status"]'), item => item.textContent).filter(Boolean);
  const rows = () => Array.from(host.querySelectorAll('.studio-json-pane tbody tr'));
  const row = (version: number) => {
    const found = rows().find(item => item.querySelector('span')?.textContent === `Version ${version}`);
    if (!found) throw new Error(`Missing version ${version}`);
    return found;
  };
  const restore = async (version: number) => {
    await click(button(row(version), 'Go back to it'));
    const confirm = button(document.querySelector('[role="dialog"]')!, `Publish version ${version}`);
    confirm.focus();
    await click(confirm);
    await settle();
  };
  return { host, flow, source, getFlow, publishFlow, saveDraft, restore, status, simulateFlow, rows, row, versions: () => source.listVersions!(flow.slug) };
}

it('only reports the latest rollback result, including rejection and recovery', async () => {
  const { host, publishFlow, restore, status } = await mountVersionHistory();
  await restore(2);
  expect(status()).toEqual(['Published version 2.']);
  expect(document.activeElement).toBe(host.querySelector('.studio-json-pane h2'));
  publishFlow.mockRejectedValueOnce(new Error('Cannot publish this version.'));
  await restore(1);
  expect(status()).toEqual([]);
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('Cannot publish this version.');
  expect(document.activeElement?.textContent).toBe('Publish version 1');
  await click(button(dialog, 'Cancel'));
  await restore(3);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(status()).toEqual(['Published version 3.']);
  expect(document.activeElement).toBe(host.querySelector('.studio-json-pane h2'));
});

it('keeps the confirmation open while a version is being published', async () => {
  const { host, restore, publishFlow, source, status } = await mountVersionHistory();
  const pending = Promise.withResolvers<void>();
  publishFlow.mockImplementationOnce(async (slug, versionId) => {
    await pending.promise;
    await source.publishFlow(slug, versionId);
  });
  await restore(1);
  const dialog = document.querySelector('[role="dialog"]')!;
  const cancel = button(dialog, 'Cancel');
  expect(cancel.disabled).toBe(true);
  expect(button(dialog, 'Publish version 1').disabled).toBe(true);
  await click(cancel);
  await press('Escape', dialog);
  expect(document.querySelector('[role="dialog"]')).toBe(dialog);
  expect(status()).toEqual([]);
  await act(async () => pending.resolve());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(publishFlow).toHaveBeenCalledTimes(1);
  expect(status()).toEqual(['Published version 1.']);
  expect(host.querySelector('h1')?.textContent).toBe('Tag customers');
});

it('refreshes history after publication and retries only the failed editor read', async () => {
  const { host, flow, restore, publishFlow, getFlow, status, row } = await mountVersionHistory();
  getFlow.mockRejectedValueOnce(new Error('Read failed')).mockRejectedValueOnce(new Error('Still unavailable'));
  await restore(1);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(status()).toEqual(['Published version 1.']);
  expect(row(1).textContent).toContain('Live');
  expect(row(1).textContent).not.toContain('Go back to it');
  expect(host.querySelector('h1')?.textContent).toBe(flow.title);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('could not reload');
  await click(button(host, 'Reload automation'));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('could not reload');
  await click(button(host, 'Reload automation'));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector('h1')?.textContent).toBe('Tag customers');
  expect(getFlow.mock.calls).toEqual([[flow.slug], [flow.slug], [flow.slug]]);
  expect(publishFlow).toHaveBeenCalledTimes(1);
  expect(status()).toEqual(['Published version 1.']);
});

it('loads the published version after switching to Canvas during the read', async () => {
  const { host, flow, source, restore, getFlow, publishFlow } = await mountVersionHistory();
  const read = Promise.withResolvers<StudioFlow>();
  getFlow.mockReturnValueOnce(read.promise);
  await restore(1);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await click(viewTab(host, 'Canvas'));
  expect(host.querySelector('.studio-json-pane')).toBeNull();
  expect(host.querySelector('h1')?.textContent).toBe(flow.title);
  await act(async () => read.resolve(await source.getFlow(flow.slug)));
  expect(host.querySelector('h1')?.textContent).toBe('Tag customers');
  expect(getFlow).toHaveBeenCalledTimes(1);
  expect(publishFlow).toHaveBeenCalledTimes(1);
});

it('offers a read-only retry on Canvas when the read fails after leaving Versions', async () => {
  const { host, flow, restore, getFlow, publishFlow } = await mountVersionHistory();
  const read = Promise.withResolvers<StudioFlow>();
  getFlow.mockReturnValueOnce(read.promise);
  await restore(1);
  await click(viewTab(host, 'Canvas'));
  await act(async () => read.reject(new Error('Read failed')));
  expect(host.textContent).toContain('Version 1 was published.');
  expect(host.querySelector('h1')?.textContent).toBe(flow.title);
  await click(button(host, 'Reload automation'));
  expect(host.textContent).not.toContain('could not reload');
  expect(host.querySelector('h1')?.textContent).toBe('Tag customers');
  expect(getFlow).toHaveBeenCalledTimes(2);
  expect(publishFlow).toHaveBeenCalledTimes(1);
});

it('keeps the reload warning after a failed toolbar save and clears it when the draft is saved', async () => {
  const { host, restore, getFlow, saveDraft, publishFlow } = await mountVersionHistory();
  getFlow.mockRejectedValueOnce(new Error('Read failed'));
  await restore(1);
  saveDraft.mockRejectedValueOnce(new Error('Save failed.'));
  await click(button(host, 'Save draft'));
  expect(host.textContent).toContain('Save failed.');
  expect(host.textContent).toContain('Version 1 was published.');
  expect(button(host, 'Reload automation').disabled).toBe(false);
  await click(button(host, 'Save draft'));
  expect(host.textContent).not.toContain('could not reload');
  expect(saveDraft).toHaveBeenCalledTimes(2);
  expect(getFlow).toHaveBeenCalledTimes(1);
  expect(publishFlow).toHaveBeenCalledTimes(1);
});

it('preserves edits made after publication when the operator retries the read', async () => {
  const { host, flow, restore, publishFlow, getFlow } = await mountVersionHistory();
  getFlow.mockRejectedValueOnce(new Error('Read failed'));
  await restore(1);
  await openMore(host);
  await click(menuItem(host, 'Add note'));
  await click(button(host, 'Reload automation'));
  expect(getFlow).toHaveBeenCalledTimes(2);
  expect(publishFlow).toHaveBeenCalledTimes(1);
  expect(host.querySelector('h1')?.textContent).toBe(flow.title);
  expect(host.textContent).toContain('newer local edits were preserved');
  await click(viewTab(host, 'For developers'));
  const definition = JSON.parse(host.querySelector<HTMLTextAreaElement>('.studio-json-editor')!.value);
  expect(definition.ui.notes).toHaveLength(1);
});

it.each([
  ['Publish', 4],
  ['Save draft', 2],
] as const)('refreshes Versions after toolbar %s without losing import text', async (action, active) => {
  const { host, flow, restore, status, rows, row } = await mountVersionHistory();
  await restore(2);
  await click(button(host, 'Import a file'));
  const input = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Config JSON"]');
  const pending = '  ' + JSON.stringify(exportStudioConfig(flow).envelope, null, 2);
  await type(input(), pending);
  if (action === 'Publish') await publish(host);
  else await click(button(host, action));

  expect(status()).not.toContain('Published version 2.');
  expect(input()?.value).toBe(pending);
  await click(button(host, 'Cancel'));
  expect(rows().map(item => item.querySelector('span')?.textContent)).toEqual(['Version 4', 'Version 3', 'Version 2', 'Version 1']);
  for (const version of [1, 2, 3, 4]) {
    const item = row(version);
    expect(item.textContent?.includes('Live')).toBe(version === active);
    expect(item.textContent?.includes('Go back to it')).toBe(version !== active && version !== 4);
  }
});

it('refreshes Versions when Publish saves a draft but activation fails', async () => {
  const { host, restore, publishFlow, status, row } = await mountVersionHistory();
  await restore(2);
  publishFlow.mockRejectedValueOnce(new Error('Could not activate this draft.'));
  await publish(host);
  expect(row(4).textContent).toContain('Draft');
  expect(row(2).textContent).toContain('Live');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Could not activate this draft.');
  expect(status()).toEqual([]);
});

it('refreshes Versions after Test saves a draft and simulation fails', async () => {
  const { host, restore, simulateFlow, versions, status, rows, row } = await mountVersionHistory();
  await restore(2);
  await openMore(host);
  await click(menuItem(host, 'Add note'));
  simulateFlow.mockRejectedValueOnce(new Error('Simulation failed.'));
  await click(button(host, 'Test'));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Simulation failed.');
  expect(await versions()).toHaveLength(4);
  expect(rows()).toHaveLength(4);
  expect(row(4).textContent).toContain('Draft');
  expect(row(2).textContent).toContain('Live');
  expect(status()).toEqual([]);
});

describe('optional steps in an existing draft', () => {
  async function draft() {
    const source = createStandaloneDataSource();
    const flow = await source.createFlowFromTemplate!('estate-vip-churn-rescue', 'vip-draft', 'VIP rescue');
    return { source, flow };
  }

  it('opens Check from Publish in the unframed editor when standalone will refuse publication', async () => {
    const { source, flow } = await draft();
    const { host, publishFlow, saveDraft } = await mount(flow, { mode: 'edit' }, source);
    await click(button(host, 'Publish'));
    await settle(40);
    expect(publishFlow).not.toHaveBeenCalled();
    expect(saveDraft).not.toHaveBeenCalled();
    expect(await source.listVersions!(flow.slug)).toHaveLength(1);
    const blocking = host.querySelector('[aria-label="Must fix"]');
    expect(blocking?.textContent).toContain('Get account health');
    expect(blocking?.textContent).toContain('Open ticket');
  });

  it('keeps the explanation and repair advice visible after Show step', async () => {
    const { source, flow } = await draft();
    const { host } = await mount(flow, { mode: 'edit' }, source);
    await click(host.querySelector('.studio-check-button'));
    const issue = Array.from(host.querySelectorAll('.studio-check-finding')).find(row => row.textContent?.includes('Get account health'));
    await click(issue?.querySelector('button'));
    await settle(20);
    const setup = host.querySelector('[aria-label="Validation findings"]');
    expect(setup?.textContent).toContain('Get account health');
    expect(setup?.textContent).toContain('Replace');
    expect(button(host, 'Save draft').disabled).toBe(false);
  });

  it.each([{ skippedCount: 1, truncated: false }, { skippedCount: 0, truncated: true }])(
    'keeps incomplete discovery blocking without claiming the tool is absent (%o)', async partial => {
      const { source, flow } = await draft();
      const { host } = await mount(flow, { mode: 'edit' }, {
        listExtensions: source.listExtensions,
        listConnectTools: async () => ({ liveAvailable: true, tools: [], ...partial }),
      });
      await click(host.querySelector('.studio-check-button'));
      const blocking = host.querySelector('[aria-label="Must fix"]');
      expect(blocking?.textContent).not.toContain('absent from live Connect discovery');
      expect(blocking?.textContent).toContain('could not verify');
      expect(blocking?.textContent).toContain('Refresh tools in Settings');
    },
  );

  it('clears the unverified lookup when a refresh finds the live tool', async () => {
    const { source, flow } = await draft();
    const lookup = createEstateExtensionRegistry('catalog').exportConnectToolDescriptors().crm_get_account_health!;
    const listConnectTools = vi.fn<NonNullable<StudioDataSource['listConnectTools']>>()
      .mockResolvedValueOnce({ liveAvailable: true, tools: [], truncated: true, skippedCount: 0 })
      .mockResolvedValue({ liveAvailable: true, tools: [lookup], truncated: false, skippedCount: 0 });
    const { host } = await mount(flow, { mode: 'edit', node: 'refresh_account' }, {
      listExtensions: source.listExtensions,
      listConnectTools,
    });
    expect(host.querySelector('[aria-label="Validation findings"]')?.textContent).toContain('could not verify');
    await click(button(host, 'Refresh tools'));
    await settle(20);
    expect(listConnectTools).toHaveBeenLastCalledWith(flow.tenant!.connectProfileSlug, { refresh: true });
    expect(host.querySelector('[aria-label="Validation findings"]')?.textContent ?? '').not.toContain('could not verify');
    await click(host.querySelector('.studio-check-button'));
    const issues = host.querySelector('.studio-check-panel')?.textContent ?? '';
    expect(issues).not.toContain('Get account health is an optional');
    expect(issues).toContain('Open ticket is an optional');
  });
});
