import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ReplayDialog } from '../../components/ReplayDialog';
import type { StudioFlowVersion } from '../types';

it('explains only reachable steps on the pinned version and hides unfinished or test runs', async () => {
  const root = createRoot(document.createElement('div'));
  const version: StudioFlowVersion = {
    id: 'v2', version: 2, published: false, contentSha256: '', createdAt: '',
    definition: {
      schema: 'archway.flows.definition.v1', slug: 'notice', title: 'Notice', trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'Review', type: 'approval' }, { id: 'Delay', type: 'wait' }, { id: 'Notify', type: 'action' }],
      edges: [{ from: 'Review', to: 'Delay', port: 'ok' }, { from: 'Delay', to: 'Notify', port: 'ok' }],
    },
  };
  const send = vi.fn();
  async function render(node: string, status = 'failed', dryRun = false, live = 3) {
    await act(() => root.render(<ReplayDialog run={{ id: 'one', flowSlug: 'notice', status, dryRun }} node={node}
      snapshot={{ version, live, name: id => id, loading: false }} busy={false} onConfirm={send} onCancel={vi.fn()} />));
    return document.querySelector('[role="dialog"]')?.textContent;
  }
  try {
    await act(() => root.render(<ReplayDialog run={{ id: 'one', flowSlug: 'notice', status: 'failed' }} node="Review"
      snapshot={{ name: id => id, loading: true }} busy={false} onConfirm={send} onCancel={vi.fn()} />));
    expect(document.querySelector<HTMLButtonElement>('[role="dialog"] [data-variant=primary]')?.disabled).toBe(true);
    await act(() => root.render(<ReplayDialog run={{ id: 'one', flowSlug: 'notice', status: 'failed' }} node="Review"
      snapshot={{ version, name: id => id, loading: false }} problem="Access denied" busy={false} onConfirm={send} onCancel={vi.fn()} />));
    const refused = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
      .find(button => button.textContent === 'Run again');
    expect(refused?.disabled).toBe(true);
    expect(refused?.dataset.variant).toBe('secondary');
    expect(document.body.textContent).toContain('The service refused to start this run again.');
    expect(document.body.textContent).toContain('Review and later steps may run again. Check what already happened.');
    expect(document.body.textContent).not.toContain('Access denied');
    expect(await render('Review')).toContain('Any waits or approval requests after that step start again.');
    expect(await render('Review')).toMatch(/version 2.*Version 3 is live now.*Delay, Notify.*not repeated.*Review asks for approval again.*Waits start over.*asked once more/);
    expect(await render('Delay')).not.toContain('asks for approval again');
    expect(await render('Notify', 'failed', false, 2)).not.toMatch(/live now|asks for approval again|Waits start over/);
    for (const state of ['pending', 'running', 'waiting', 'waiting_approval']) expect(await render('Review', state)).toBeUndefined();
    expect(await render('Review', 'failed', true)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  } finally { await act(() => root.unmount()); }
});

vi.mock('next/navigation', () => ({ usePathname: () => '/runs', useSearchParams: () => new URLSearchParams() }));

it('asks twice on the runs page and uses the server’s blocked steps for the second question', async () => {
  const { RunsPage } = await import('../../app/_components/RunsPage');
  const { standaloneDataSource: source } = await import('../standalone-catalog');
  const { ReplayConflictError } = await import('../api-client');
  vi.spyOn(source, 'listRuns').mockResolvedValue([{ id: 'run', status: 'failed', flowSlug: 'orders', flowVersionId: 'v2' }]);
  vi.spyOn(source, 'listFlowSummaries').mockResolvedValue([{ slug: 'orders', title: 'Orders', status: 'active', activeVersionNum: 3 }]);
  vi.spyOn(source, 'getRunSteps').mockResolvedValue([{ nodeId: 'read', status: 'failed' }]);
  vi.spyOn(source, 'listVersions').mockResolvedValue([{
    id: 'v2', version: 2, published: false, contentSha256: '', createdAt: '',
    definition: { schema: 'archway.flows.definition.v1', slug: 'orders', title: 'Orders', trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'read', title: 'Find order', type: 'query' }, { id: 'write', title: 'Refund order', type: 'connect_tool' }],
      edges: [{ from: 'read', to: 'write', port: 'out' }] },
  }]);
  const replay = vi.spyOn(source, 'replayRun').mockRejectedValueOnce(new ReplayConflictError(['write'], {}, 'replay_blocked'));
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const click = async (text: string) => act(() => {
    Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === text)!.click();
  });
  try {
    await act(async () => root.render(<RunsPage />));
    expect(host.querySelector('.runs-detail')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('.runs-action[aria-expanded="false"]')!.click());
    await click('Run again from step 1');
    expect(document.querySelector('[role="dialog"]')?.textContent).toMatch(/Find order.*version 2.*Version 3 is live now.*Refund order/);
    expect(replay).not.toHaveBeenCalled();
    await click('Run again');
    expect(replay.mock.calls).toEqual([['run', 'read', false]]);
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toMatch(/^Refund order could repeat/);
    expect(document.querySelector('[role="dialog"] details')?.textContent).toContain('replay_blocked');
    expect(document.querySelector('[role="dialog"] [data-variant=danger]')?.textContent).toBe('Run again anyway');
    await click('Cancel');
    expect(replay).toHaveBeenCalledTimes(1);
  } finally { await act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); }
});

it.each(['double press', 'gateway', 'override', 'timeout', 'disconnect', 'refusal', 'step modes', 'missing definition'])(
  'protects a replay on the Runs page — %s', async scenario => {
    const { RunsPage } = await import('../../app/_components/RunsPage');
    const { standaloneDataSource: source } = await import('../standalone-catalog');
    const { FlowsApiError, ReplayConflictError } = await import('../api-client');
    const list = vi.spyOn(source, 'listRuns').mockResolvedValue([{ id: 'one', status: 'failed', flowSlug: 'orders', flowVersionId: 'v1' }]);
    vi.spyOn(source, 'listFlowSummaries').mockResolvedValue([]);
    vi.spyOn(source, 'getRunSteps').mockResolvedValue([{ nodeId: 'note', status: 'failed' }]);
    const versions = vi.spyOn(source, 'listVersions').mockResolvedValue([{
      id: 'v1', version: 1, published: true, contentSha256: '', createdAt: '',
      definition: { schema: 'archway.flows.definition.v1', slug: 'orders', title: 'Orders', trigger: { id: 'start', type: 'manual' },
        nodes: [
          { id: 'note', title: 'Add note', type: 'connect_tool', disabled: true },
          { id: 'check', title: 'Check stock', type: 'branch', runMode: 'draft' },
          { id: 'route', title: 'Choose path', type: 'switch', runMode: 'draft' },
          { id: 'delay', title: 'Delay', type: 'wait', runMode: 'draft' },
          { id: 'send', title: 'Send message', type: 'connect_tool', enabled: false, runMode: 'manual' },
        ],
        edges: ['note', 'check', 'route', 'delay'].map((from, i) => ({ from, to: ['check', 'route', 'delay', 'send'][i]!, port: 'out' })) },
    }]);
    if (scenario === 'missing definition') {
      versions.mockResolvedValue([{ id: 'v1', version: 1, published: true } as StudioFlowVersion]);
    }
    const replay = vi.spyOn(source, 'replayRun');
    if (scenario === 'override') replay.mockRejectedValueOnce(new ReplayConflictError(['note'], {}));
    replay.mockRejectedValue(scenario === 'timeout' ? new DOMException('Timed out', 'TimeoutError')
      : new FlowsApiError('Request failed', scenario === 'disconnect' ? 0 : scenario === 'refusal' ? 403 : scenario === 'override' ? 504 : 502, null));
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const dialog = () => document.querySelector('[role="dialog"]');
    const press = async (label: string, twice = false) => act(() => {
      const button = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === label)!;
      button.click();
      if (twice) button.click();
    });
    try {
      await act(async () => root.render(<RunsPage />));
      expect(host.querySelector('.runs-detail')).toBeNull();
      await act(async () => host.querySelector<HTMLButtonElement>('.runs-action[aria-expanded="false"]')!.click());
      await press('Run again from step 1');
      if (scenario === 'missing definition') {
        expect(dialog()?.textContent).toContain('Run again from “Note”?');
        expect(dialog()?.textContent).toContain('This uses version 1');
        expect(replay).not.toHaveBeenCalled();
        return;
      }
      if (scenario === 'step modes') {
        const words = dialog()?.textContent;
        expect(words).toContain('Add note is switched off, but runs again here.');
        expect(words).toContain('Check stock is in draft, but runs again here.');
        expect(words).toContain('Choose path is in draft, but runs again here.');
        expect(words).toContain('Delay is in draft and is skipped.');
        expect(words).not.toContain('Waits start over');
        expect(words).toContain('Send message is switched off, but runs again here.');
        expect(words).toContain('Send message asks for approval again.');
        return;
      }
      const before = list.mock.calls.length;
      await press('Run again', true);
      expect(replay).toHaveBeenCalledTimes(1);
      if (scenario === 'double press') return;
      if (scenario === 'refusal') {
        expect(dialog()?.querySelector('[role="alert"]')).toBeTruthy();
        return;
      }
      if (scenario === 'override') {
        expect(dialog()?.textContent).toContain('Add note is switched off, but runs again here.');
        expect(dialog()?.textContent).toContain('Delay is in draft and is skipped.');
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 1050)); });
        await press('Run again anyway', true);
        expect(replay.mock.calls).toEqual([['one', 'note', false], ['one', 'note', true]]);
      }
      const warning = 'This run may have started. Check the list before you run it again.';
      expect(dialog()).toBeNull();
      expect(host.textContent).toContain(warning);
      expect(list.mock.calls.length).toBeGreaterThan(before);
      await press('Run again from step 1');
      expect(dialog()?.textContent).toContain(warning);
      await press('Run again');
      expect(replay.mock.calls.at(-1)).toEqual(['one', 'note', false]);
    } finally { await act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); }
  },
);

it.each([
  [true, 'cancelled', 'Run stopped.'],
  [true, 'succeeded', 'has not confirmed cancellation'],
  [false, 'running', 'Stopping runs is unavailable'],
] as const)('asks once and checks the individual stop result and refreshed status %s %s', async (ok, status, message) => {
  const { StopRun } = await import('../../components/StopRun');
  const { createApiDataSource, FlowsApiClient } = await import('../api-client');
  const fetcher = vi.fn(async (url: RequestInfo | URL) => Response.json(String(url).endsWith('/cancel')
    ? { ok: true, results: [{ runId: 'other', ok: !ok }, { runId: 'one', ok, error: 'cancel_unavailable' }] }
    : { id: 'one', flow_slug: 'notice', status }));
  const source = createApiDataSource(new FlowsApiClient('/api/flows', undefined, fetcher));
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const run = { id: 'one', flowSlug: 'notice', status: 'running' };
  const refreshed = vi.fn();
  try {
    for (const record of [{ ...run, dryRun: true }, { ...run, isEmbeddedChild: true }, { ...run, status: 'failed' }]) {
      await act(() => root.render(<StopRun run={record} source={source} onRefresh={refreshed} />));
      expect(host.querySelector('button')).toBeNull();
    }
    await act(() => root.render(<StopRun completed={['Send receipt', 'Tag order']} run={run} source={source} onRefresh={refreshed} />));
    await act(() => host.querySelector('button')!.click());
    const dialog = document.querySelector('[role=dialog]')!;
    expect(dialog.textContent).toContain('Already done · Send receipt, Tag order');
    expect(dialog.textContent).toContain('Messages, charges');
    expect(fetcher).not.toHaveBeenCalled();
    const stop = dialog.querySelector<HTMLButtonElement>('[data-variant=danger]')!;
    await act(async () => { stop.click(); stop.click(); });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/flows/v1/runs/one/cancel', '/api/flows/v1/runs/one']);
    expect(host.textContent).toContain(message);
    expect(refreshed).toHaveBeenCalledWith(expect.objectContaining({ id: 'one', status }));
  } finally { await act(() => root.unmount()); host.remove(); }
});

it('keeps the table heading, filters and route back to automations with no runs', async () => {
  const { RunsPage } = await import('../../app/_components/RunsPage');
  const { standaloneDataSource: source } = await import('../standalone-catalog');
  vi.spyOn(source, 'listRuns').mockResolvedValue([]);
  vi.spyOn(source, 'listFlowSummaries').mockResolvedValue([]);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<RunsPage />));
    expect(host.querySelector('.runs-table')?.textContent).toMatch(/What ran.*When.*Result.*No runs yet/);
    expect(host.querySelector('a[href="/"]')?.textContent).toBe('View automations');
    expect(Array.from(host.querySelectorAll('button')).some(button => button.textContent === 'Filter')).toBe(true);
  } finally {
    await act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});

it('offers only named automation destinations in the Runs filter', async () => {
  const { RunsPage } = await import('../../app/_components/RunsPage');
  const { standaloneDataSource: source } = await import('../standalone-catalog');
  vi.spyOn(source, 'listRuns').mockResolvedValue([{ id: 'run', status: 'succeeded', flowSlug: 'orders' }]);
  vi.spyOn(source, 'listFlowSummaries').mockResolvedValue([
    { slug: '', title: 'No address', status: 'draft' },
    { slug: 'orders', title: 'Order notifications', status: 'active' },
  ]);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<RunsPage />));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Automation, All automations"]')!.click());
    const menu = document.querySelector('.studio-choice-menu');
    expect(menu?.textContent).toContain('Order notifications');
    expect(menu?.textContent).not.toContain('No address');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});
