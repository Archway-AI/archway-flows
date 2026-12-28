import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { RunsPage } from '../../app/_components/RunsPage';
import { RunInspector } from '../../components/RunInspector';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import { getStudioDataSource } from '../studio-data-source';
import type { StudioDataSource, StudioRun } from '../types';

const frame = vi.hoisted(() => ({ replayScope: undefined as string | undefined, consoleConfigured: true, orgRole: 'owner' }));
vi.mock('../../components/FlowsAppFrame', () => ({ useFlowsFrame: () => frame }));
vi.mock('next/navigation', () => ({ usePathname: () => '/runs', useSearchParams: () => new URLSearchParams('run=failed_run') }));
vi.mock('../studio-data-source', () => ({ getStudioDataSource: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  frame.replayScope = undefined;
  vi.unstubAllGlobals();
});

async function mount(page: ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(page));
}

async function click(label: string) {
  const button = [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === label);
  if (!button) throw new Error('Button missing: ' + label);
  await act(async () => button.click());
}

const run: StudioRun = { id: 'failed_run', flowSlug: 'vip', status: 'failed' };

function fixture(needsOverride = false, firstReply?: () => Response | Promise<Response>) {
  const received: { idempotencyKey?: string; fromNodeId: string; overridePolicy: boolean }[] = [];
  const started = new Set<string>();
  const client = new FlowsApiClient({
    baseUrl: '/api/flows',
    fetch: async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      if (needsOverride && !request.overridePolicy) {
        return Response.json({ code: 'REPLAY_NON_IDEMPOTENT_REFUSED', blockedNodes: ['finish'] }, { status: 409 });
      }
      received.push(request);
      const key = request.idempotencyKey ?? 'unkeyed-' + received.length;
      const duplicate = started.has(key);
      started.add(key);
      if (received.length === 1) {
        if (firstReply) return firstReply();
        throw new TypeError('Response lost after commit');
      }
      return Response.json({
        ok: true, run_record_id: 'new_' + started.size, status: 'running',
        run_id: 'run_' + started.size, workflow_id: 'wf_' + started.size, ...(duplicate ? { deduplicated: true } : {}),
      }, { status: duplicate ? 200 : 201 });
    },
  });
  const source: StudioDataSource = {
    ...createApiDataSource(client),
    listRuns: async () => [run],
    getRun: async () => run,
    getRunSteps: async () => [{ nodeId: 'finish', status: 'failed' }],
    listFlowSummaries: async () => [],
  };
  return { source, received, started };
}

function inspector(source: StudioDataSource) {
  return <RunInspector dataSource={source} flowSlug={run.flowSlug} runId={run.id} onRunChange={() => {}} onNodeChange={() => {}} />;
}

it('retries one Runs confirmation without creating a second run, then permits an intentional new run', async () => {
  const { source, received, started } = fixture();
  vi.mocked(getStudioDataSource).mockReturnValue(source);
  await mount(<RunsPage apiEnabled />);
  await click('Run again from this step');
  await click('Run again');
  await click('Run again');
  expect(received).toHaveLength(2);
  expect(started.size).toBe(1);
  expect(received[1]).toEqual(received[0]);
  expect(document.body.textContent).toContain('This run had already started.');
  await click('Run again from this step');
  await click('Run again');
  expect(started.size).toBe(2);
  expect(received[2]?.idempotencyKey).not.toEqual(received[0]?.idempotencyKey);
});

it('discards an unanswered confirmation on explicit cancellation', async () => {
  const { source, received } = fixture();
  vi.mocked(getStudioDataSource).mockReturnValue(source);
  await mount(<RunsPage apiEnabled />);
  await click('Run again from this step');
  await click('Run again');
  await click('Cancel');
  await click('Run again from this step');
  await click('Run again');
  expect(received).toHaveLength(2);
  expect(received[1]?.idempotencyKey).not.toEqual(received[0]?.idempotencyKey);
});

it.each([false, true])('deduplicates an editor retry and keeps confirmation explicit with override %s', async needsOverride => {
  const { source, received, started } = fixture(needsOverride);
  await mount(inspector(source));
  async function submit() {
    await click('Replay from here');
    if (needsOverride) await click('Confirm override and replay');
  }
  await submit();
  await submit();
  expect(received).toHaveLength(2);
  expect(started.size).toBe(1);
  expect(received[0]?.overridePolicy).toBe(needsOverride);
  await submit();
  expect(started.size).toBe(2);
});

it('keeps independent operators isolated even with identical run and step IDs', async () => {
  const a = fixture();
  const b = fixture();
  await mount(inspector(a.source));
  await click('Replay from here');
  await act(async () => root.render(inspector(b.source)));
  await click('Replay from here');
  const first = a.received[0]?.idempotencyKey;
  const second = b.received[0]?.idempotencyKey;
  expect(first).toMatch(/^[a-zA-Z0-9_.:-]{1,128}$/);
  expect(second).toMatch(/^[a-zA-Z0-9_.:-]{1,128}$/);
  expect(first).not.toBe(second);
});

it('starts a separate editor operation after cancelling an override retry', async () => {
  const { source, received } = fixture(true);
  await mount(inspector(source));
  await click('Replay from here');
  await click('Confirm override and replay');
  await click('Replay from here');
  await click('Cancel');
  await click('Replay from here');
  await click('Confirm override and replay');
  expect(received).toHaveLength(2);
  expect(received[1]?.idempotencyKey).not.toEqual(received[0]?.idempotencyKey);
});

it('does not claim nothing started after an override acknowledgement was lost', async () => {
  const { source, received, started } = fixture(true);
  vi.mocked(getStudioDataSource).mockReturnValue(source);
  await mount(<RunsPage apiEnabled />);
  await click('Run again from this step');
  await click('Run again');
  expect(received).toHaveLength(0);
  await act(async () => new Promise(resolve => setTimeout(resolve, 1100)));
  await click('Run again anyway');
  expect(document.body.textContent).not.toContain('Nothing has started yet.');
  await click('Run again anyway');
  expect(received).toHaveLength(2);
  expect(started.size).toBe(1);
});

const complete = { ok: true, run_record_id: 'new_1', run_id: 'run_1', workflow_id: 'wf_1', status: 'running' };
const incompleteReplies: [string, () => Response][] = [
  ['empty', () => new Response(null, { status: 201 })],
  ['truncated', () => new Response('{"run_record_id":', { status: 201 })],
  ['missing run record', () => Response.json({ ...complete, run_record_id: ' ' }, { status: 201 })],
  ['missing workflow', () => Response.json({ ...complete, workflow_id: undefined }, { status: 201 })],
  ['missing execution', () => Response.json({ ...complete, run_id: null }, { status: 201 })],
  ['incomplete duplicate', () => Response.json({ deduplicated: true, run_record_id: 'new_1' })],
  ['inconsistent status', () => Response.json({ ...complete, ok: false })],
  ['unreadable', () => new Response(new ReadableStream({ start(c) { c.error(new TypeError('Private transport text')); } }), { status: 201 })],
];

it.each(incompleteReplies)('keeps the Runs confirmation and its key when the receipt is %s', async (_, reply) => {
  const { source, received, started } = fixture(false, reply);
  vi.mocked(getStudioDataSource).mockReturnValue(source);
  await mount(<RunsPage apiEnabled />);
  await click('Run again from this step');
  await click('Run again');
  expect(document.body.textContent).not.toContain('A new run started.');
  expect(document.body.textContent).not.toContain('Private transport text');
  expect(document.body.textContent).toContain('could not confirm');
  await click('Run again');
  expect(started.size).toBe(1);
  expect(received).toHaveLength(2);
  expect(received[0]).toEqual(received[1]);
  expect(document.body.textContent).toContain('This run had already started.');
});

it('lets an editor retry an ambiguous receipt and identifies an existing run', async () => {
  const { source, received, started } = fixture(false, () => new Response('not JSON', { status: 201 }));
  await mount(inspector(source));
  await click('Replay from here');
  expect(document.body.textContent).not.toContain('Replay queued');
  expect(document.body.textContent).toContain('could not confirm');
  await click('Replay from here');
  expect(received).toHaveLength(2);
  expect(started.size).toBe(1);
  expect(document.body.textContent).toContain('This run had already started.');
});

it('reports a recorded terminal failure and permits a separate operation', async () => {
  const { source, started } = fixture(false, () => Response.json({ ...complete, deduplicated: true, status: 'failed', ok: false }));
  await mount(inspector(source));
  await click('Replay from here');
  expect(document.body.textContent).toContain('The replay failed.');
  expect(document.body.textContent).not.toContain('Replay queued');
  await click('Replay from here');
  expect(started.size).toBe(2);
});

it('ignores a delayed editor refusal after switching sources with identical IDs', async () => {
  const late = Promise.withResolvers<Response>();
  const a = fixture(false, () => late.promise);
  const b = fixture();
  await mount(inspector(a.source));
  await click('Replay from here');
  await act(async () => root.render(inspector(b.source)));
  await act(async () => late.resolve(Response.json({ code: 'REPLAY_NON_IDEMPOTENT_REFUSED', blockedNodes: ['finish'] }, { status: 409 })));
  expect(document.body.textContent).not.toContain('Confirm override and replay');
  await click('Replay from here');
  expect(b.received).toHaveLength(1);
  expect(b.received[0]?.overridePolicy).toBe(false);
});

it('does not carry an unanswered Runs confirmation to a new source', async () => {
  const a = fixture();
  const b = fixture();
  vi.mocked(getStudioDataSource).mockReturnValue(a.source);
  await mount(<RunsPage apiEnabled />);
  await click('Run again from this step');
  vi.mocked(getStudioDataSource).mockReturnValue(b.source);
  await act(async () => root.render(<RunsPage apiEnabled={false} />));
  expect(document.body.textContent).not.toContain('Run again from “');
  expect(b.received).toHaveLength(0);
});

it.each([
  ['succeeded', true, 'The replay succeeded.'],
  ['waiting_approval', true, 'The replay is waiting for approval.'],
  ['pending', true, 'The replay is waiting to start.'],
  ['cancelled', false, 'The replay was cancelled.'],
  ['timed_out', false, 'The replay timed out.'],
  ['start_failed', false, 'The replay did not start.'],
] as const)('accepts an existing %s receipt and shows the recorded outcome', async (status, ok, message) => {
  const { source } = fixture(false, () => Response.json({ ...complete, deduplicated: true, status, ok }));
  await mount(inspector(source));
  await click('Replay from here');
  expect(document.body.textContent).toContain(message);
  expect(document.body.textContent).toContain('Inspect run');
});

it('does not send a late success to an editor that has closed', async () => {
  const late = Promise.withResolvers<Response>();
  const a = fixture(false, () => late.promise);
  const notify = vi.fn();
  await mount(<RunInspector dataSource={a.source} flowSlug={run.flowSlug} runId={run.id}
    onRunChange={() => {}} onNodeChange={() => {}} onRunReplayed={notify} />);
  await click('Replay from here');
  await act(async () => root.render(null));
  await act(async () => late.resolve(Response.json(complete, { status: 201 })));
  expect(notify).not.toHaveBeenCalled();
});

function useTab() {
  const items = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  });
  frame.replayScope = 'summer-owner';
  return items;
}

async function reopenRuns() {
  await act(async () => root.render(null));
  await act(async () => root.render(<RunsPage apiEnabled />));
  await click('Run again from this step');
}

it('recovers one uncertain replay after a reload, then starts a separate run only on a new request', async () => {
  const items = useTab();
  const { source, received, started } = fixture(false, () => new Response(null, { status: 201 }));
  vi.mocked(getStudioDataSource).mockReturnValue(source);
  await mount(<RunsPage apiEnabled />);
  await click('Run again from this step');
  await click('Run again');
  await reopenRuns();
  expect(received).toHaveLength(1);
  const action = [...document.querySelectorAll('button')].find(b => /^(Retry this request|Run again)$/.test(b.textContent ?? ''))!;
  const label = action.textContent;
  await act(async () => action.click());
  expect(started.size).toBe(1);
  expect(label).toBe('Retry this request');
  expect(received[1]).toEqual(received[0]);
  expect(items.size).toBe(0);
  await click('Run again from this step');
  await click('Run again');
  expect(started.size).toBe(2);
});

it('preserves an uncertain request across closing, an account switch and return to the original tab identity', async () => {
  const items = useTab();
  const { source, received, started } = fixture();
  vi.mocked(getStudioDataSource).mockReturnValue(source);
  await mount(<RunsPage apiEnabled />);
  await click('Run again from this step');
  await click('Run again');
  expect(items.size).toBe(1);
  expect(JSON.stringify([...items])).not.toMatch(/summer-owner|finish|failed_run/);
  await click('Cancel');
  frame.replayScope = 'winter-owner';
  await reopenRuns();
  await click('Run again');
  expect(started.size).toBe(2);
  frame.replayScope = 'summer-owner';
  await reopenRuns();
  expect(document.body.textContent).toContain('If the earlier request went through');
  await click('Retry this request');
  expect(received[2]).toEqual(received[0]);
  expect(started.size).toBe(2);
  expect(items.size).toBe(0);
});

it('asks for a fresh override after moving an uncertain replay from the editor to Runs', async () => {
  const items = useTab();
  const { source, received, started } = fixture(true);
  vi.mocked(getStudioDataSource).mockReturnValue(source);
  await mount(inspector(source));
  await click('Replay from here');
  expect(items.size).toBe(0);
  await click('Confirm override and replay');
  expect(document.body.textContent).toContain('Retry this request');
  await reopenRuns();
  await click('Retry this request');
  expect(received).toHaveLength(1);
  expect(document.activeElement?.textContent).toBe('Cancel');
  await click('Run again anyway');
  expect(received).toHaveLength(1);
  await click('Cancel');
  await act(async () => root.render(inspector(source)));
  await click('Retry this request');
  expect(received).toHaveLength(1);
  await click('Confirm override and replay');
  expect(received[1]).toEqual(received[0]);
  expect(started.size).toBe(1);
  expect(items.size).toBe(0);
});

it('recovers a request that was in flight at reload and ignores its late receipt for a newer request', async () => {
  const items = useTab();
  const late = Promise.withResolvers<Response>();
  const { source, received, started } = fixture(false, () => late.promise);
  vi.mocked(getStudioDataSource).mockReturnValue(source);
  await mount(inspector(source));
  await click('Replay from here');
  await reopenRuns();
  await click('Retry this request');
  expect(received[1]).toEqual(received[0]);
  expect(started.size).toBe(1);
  const newer = fixture();
  await act(async () => root.render(inspector(newer.source)));
  await click('Replay from here');
  await act(async () => late.resolve(Response.json(complete, { status: 201 })));
  expect([...items.values()]).toEqual([newer.received[0]?.idempotencyKey]);
  await click('Retry this request');
  expect(newer.started.size).toBe(1);
});

it('keeps the same request in the open view and explains when the tab cannot save it', async () => {
  useTab();
  vi.stubGlobal('sessionStorage', undefined);
  const { source, started } = fixture();
  vi.mocked(getStudioDataSource).mockReturnValue(source);
  await mount(<RunsPage apiEnabled />);
  await click('Run again from this step');
  await click('Run again');
  expect(document.body.textContent).toContain('This tab could not save the request');
  await click('Cancel');
  await click('Run again from this step');
  await click('Retry this request');
  expect(started.size).toBe(1);
});

it('keeps a visible editor retry bound to its original request when a late receipt clears storage', async () => {
  const items = useTab();
  const late = Promise.withResolvers<Response>();
  const { source, received, started } = fixture(false, () => late.promise);
  await mount(inspector(source));
  await click('Replay from here');
  await act(async () => root.render(null));
  await act(async () => root.render(inspector(source)));
  expect(document.body.textContent).toContain('Retry this request');
  await act(async () => late.resolve(Response.json(complete, { status: 201 })));
  expect(items.size).toBe(0);
  await click('Retry this request');
  expect(received[1]).toEqual(received[0]);
  expect(started.size).toBe(1);
});

it('keeps an uncertain step available while inspecting a second step without tab storage', async () => {
  useTab();
  vi.stubGlobal('sessionStorage', undefined);
  const { source, received, started } = fixture();
  await mount(inspector({ ...source, getRunSteps: async () => [
    { nodeId: 'finish', status: 'failed' }, { nodeId: 'other', status: 'succeeded' },
  ] }));
  await click('Replay from here');
  const other = document.querySelector<HTMLButtonElement>('[aria-label="Replay from here, other"]');
  expect(other).toBeTruthy();
  await act(async () => other!.click());
  await click('Retry this request');
  expect(received[2]).toEqual(received[0]);
  expect(started.size).toBe(2);
});

it.each([[503, 'run_persistence_failed'], [504, 'workflow_start_uncertain']] as const)(
  'explains an uncertain HTTP %s with no tab storage and keeps the request', async (status, error) => {
    useTab();
    vi.stubGlobal('sessionStorage', undefined);
    const { source, started } = fixture(false, () => Response.json({ ok: false, error }, { status }));
    vi.mocked(getStudioDataSource).mockReturnValue(source);
    await mount(<RunsPage apiEnabled />);
    await click('Run again from this step');
    await click('Run again');
    expect(document.body.textContent).toContain(status === 503
      ? 'The run started, but its status could not be saved.'
      : 'It is not known whether the new run started.');
    expect(document.body.textContent).toContain('This tab could not save the request');
    await click('Retry this request');
    expect(started.size).toBe(1);
  },
);
