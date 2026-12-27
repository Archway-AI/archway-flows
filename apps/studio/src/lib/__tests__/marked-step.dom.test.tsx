import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { NodeInspector } from '../../components/NodeInspector';
import { buildCheckReport, publishBlocked } from '../check-findings';
import { createHistory, pushHistory, undoHistory } from '../history';
import type { StudioDataSource, StudioFlow, StudioNode } from '../types';

it('shows both required response fields when setting up polling', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
  const trigger = { id: 'start', type: 'poll' };
  const flow: StudioFlow = { schema: 'flows/v1', slug: 'test', title: 'Test', trigger, nodes: [], edges: [] };
  try {
    await act(() => root.render(<NodeInspector node={trigger} flow={flow} isTrigger
      dataSource={{} as StudioDataSource} manifests={[]} runSteps={[]} commitFlow={vi.fn()}
      palette={[]} pickers={[]} findings={[]} disabled={false} onChange={vi.fn()} />));
    for (const name of ['Items path', 'Dedupe key path']) {
      const field = Array.from(host.querySelectorAll('label')).find(label => label.textContent === name)!;
      expect(field.querySelector('input')!.closest('details:not([open])')).toBeNull();
    }
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

it('warns about old marks and converts them to Skipped in one edit only where supported', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
  const change = vi.fn();
  const nodes: StudioNode[] = [
    { id: 'fork', type: 'parallel', disabled: true },
    { id: 'a', type: 'branch', enabled: false },
    { id: 'b', type: 'switch', disabled: true, cases: [] },
    { id: 'join', type: 'merge', disabled: true },
    { id: 'later', type: 'merge', enabled: false },
    { id: 'read', type: 'query', title: 'Read order', disabled: true, enabled: false, runMode: 'manual' },
    { id: 'plain', type: 'noop' },
  ];
  const flow: StudioFlow = {
    schema: 'flows/v1', slug: 'test', title: 'Test', trigger: { id: 'start', type: 'webhook' }, nodes,
    edges: [['fork','a'], ['fork','b'], ['a','join'], ['b','join'], ['join','later']]
      .map(([from, to]) => ({ from: from!, to: to!, port: 'out' })),
  };
  const report = buildCheckReport({ flow, validation: {
    ok: true, errorCount: 0, warningCount: 0, findings: [], findingsByNode: new Map(), globalFindings: [],
  } });
  expect(publishBlocked(report)).toBe(false);
  expect(report.mustFix).toEqual([]);
  expect(report.worthALook.map(item => item.nodeId)).toEqual(['fork', 'a', 'b', 'join', 'later', 'read']);
  try {
    for (const node of nodes) {
      change.mockClear();
      const history = createHistory(node);
      await act(() => root.render(<NodeInspector key={node.id} node={node} flow={flow}
        dataSource={{} as StudioDataSource} manifests={[]} runSteps={[]} commitFlow={vi.fn()}
        isTrigger={false} palette={[]} pickers={[]} findings={[]} disabled={false} onChange={change} />));
      expect(change).not.toHaveBeenCalled();
      expect(node).toEqual(history.present);
      expect(host.textContent).not.toContain('Mark this step as on');
      const skip = [...host.querySelectorAll('button')].find(button => button.textContent === 'Skip this step');
      expect(host.textContent?.includes('This step is marked as off, but it still runs.')).toBe(node.id !== 'plain');
      if (node.id === 'read' || node.id === 'later') {
        await act(() => skip!.click());
        expect(change).toHaveBeenCalledTimes(1);
        const updated = change.mock.calls[0]![0];
        expect(updated).toEqual({ id: node.id, type: node.type, title: node.title, runMode: 'draft' });
        expect(undoHistory(pushHistory(history, updated)).present).toEqual(node);
      } else {
        expect(skip).toBeUndefined();
        if (node.id !== 'plain') expect(host.textContent).toContain('Remove the step or change the lines');
      }
    }
  } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('names the automation-wide scope before choosing an account', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const node = { id: 'post', type: 'connect_tool', tool: 'chat.post' };
  const flow: StudioFlow = { schema: 'flows/v1', slug: 'test', title: 'Test',
    trigger: { id: 'start', type: 'manual' }, nodes: [node], edges: [] };
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
  try {
    await act(() => root.render(<NodeInspector node={node} flow={flow} isTrigger={false}
      dataSource={{} as StudioDataSource} manifests={[]} runSteps={[]} commitFlow={vi.fn()}
      palette={[]} pickers={[]} findings={[]} disabled={false} onChange={vi.fn()} />));
    expect(host.querySelector('[aria-label="Account for this automation"]')).not.toBeNull();
    expect(host.textContent).toContain('affects all steps');
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

it('keeps an unlisted app event intact and offers the catalog without replacing the start', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const change = vi.fn();
  const trigger = { id: 'start', type: 'connections_event', eventName: 'special_order' };
  const flow: StudioFlow = { schema: 'flows/v1', slug: 'test', title: 'Test', trigger, nodes: [], edges: [] };
  try {
    await act(() => root.render(<NodeInspector node={trigger} flow={flow} isTrigger
      dataSource={{} as StudioDataSource} manifests={[]} runSteps={[]} commitFlow={vi.fn()}
      palette={[]} pickers={[]} findings={[]} disabled={false} onChange={change} />));
    expect(host.textContent).toContain('Special order');
    expect(host.querySelector('[aria-label="App"]')).toBeTruthy();
    expect(host.querySelector('[aria-label="Event"]')).toBeTruthy();
    expect(change).not.toHaveBeenCalled();
  } finally { await act(() => root.unmount()); }
});

it('shows the signing credential outside folds and asks for an idempotency key only once', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const trigger = { id: 'start', type: 'webhook', provider: 'shopify' };
  const write: StudioNode = { id: 'write', type: 'connect_tool', sideEffects: 'non_idempotent' };
  const flow: StudioFlow = { schema: 'flows/v1', slug: 'test', title: 'Test', trigger, nodes: [write], edges: [] };
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
  try {
    for (const node of [trigger, write]) {
      await act(() => root.render(<NodeInspector key={node.id} node={node} flow={flow} isTrigger={node === trigger}
        dataSource={{} as StudioDataSource} manifests={[]} runSteps={[]} commitFlow={vi.fn()}
        palette={[]} pickers={[]} findings={[]} disabled={false} onChange={vi.fn()} />));
      if (node === trigger) {
        const help = [...host.querySelectorAll('p')].find(p => p.textContent?.includes('app client secret'));
        expect.soft(help?.closest('details')).toBeNull();
      } else {
        expect(host.textContent?.match(/Enter (?:an )?idempotency key\./gi)).toHaveLength(1);
      }
    }
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

it.each([undefined, 'fixed', { $expr: 'steps.missing.output.id' }, { $expr: '' }])(
  'opens the required HTTP key editor for an unusable key %j', async idempotencyKey => {
    const host = document.createElement('div');
    const root = createRoot(host);
    const node: StudioNode = { id: 'post', type: 'http_request', method: 'POST', url: 'https://example.test',
      sideEffects: 'non_idempotent', idempotencyKey };
    const flow: StudioFlow = { schema: 'flows/v1', slug: 'test', title: 'Test',
      trigger: { id: 'start', type: 'manual' }, nodes: [node], edges: [] };
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
    try {
      await act(() => root.render(<NodeInspector node={node} flow={flow} isTrigger={false}
        dataSource={{} as StudioDataSource} manifests={[]} runSteps={[]} commitFlow={vi.fn()}
        palette={[]} pickers={[]} findings={[]} disabled={false} onChange={vi.fn()} />));
      const editor = [...host.querySelectorAll('.studio-value-mode')].find(group =>
        group.parentElement?.querySelector('span')?.textContent === 'Idempotency key ($expr)');
      expect(editor).toBeDefined();
      expect(editor!.closest('details:not([open])')).toBeNull();
    } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
  },
);
