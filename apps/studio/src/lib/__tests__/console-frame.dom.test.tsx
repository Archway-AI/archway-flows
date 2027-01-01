import { StandaloneWorkspace } from '../../app/_components/StandaloneWorkspace';
import { TemplatesPage } from '../../app/_components/TemplatesPage';
import { FlowsApiError } from '../api-client';
import { exportStudioConfig } from '../gitops';
import { GitOpsPanel } from '../../components/GitOpsPanel';
import { SettingsPanel } from '../../app/_components/SettingsPanel';
import { studioSearch, searchLists } from '../../components/studio-search';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CopilotPanel } from '../../components/CopilotPanel';
import { useStudioDataSource } from '../studio-session';
import { FlowsAppFrame, StudioSessionBoundary } from '../../components/FlowsAppFrame';
import { FlowsStudioWorkspace } from '../../components/FlowsStudioWorkspace';
import { RunInspector } from '../../components/RunInspector';
import type { ServerFrameContext } from '../server-frame';
import type { StudioDataSource, StudioFlow } from '../types';

const query = vi.hoisted(() => ({ value: '', replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/flows/frame-test-flow',
  useRouter: () => ({ push: vi.fn(), replace: query.replace, refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(query.value),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  delete document.documentElement.dataset.dsMode;
  query.value = '';
  vi.unstubAllGlobals();
});

const SAMPLE_FLOW: StudioFlow = {
  schema: 'flows/v1',
  slug: 'frame-test-flow',
  title: 'Frame Test Flow',
  trigger: { id: 'start', type: 'manual' },
  nodes: [{ id: 'step_1', type: 'noop' }],
  edges: [{ from: 'start', port: 'out', to: 'step_1' }],
} as unknown as StudioFlow;

function makeDataSource(): StudioDataSource {
  return {
    listFlowSummaries: async () => [],
    listFlows: async () => [SAMPLE_FLOW],
    getFlow: async () => SAMPLE_FLOW,
    saveDraft: async (next: StudioFlow) => next,
    publishFlow: async () => undefined,
    listRuns: async () => [],
    getRun: async () => {
      throw new Error('none');
    },
    getRunSteps: async () => [],
    listConnectTools: async () => [],
    listExtensions: async () => [],
    draftWithCopilot: async () => ({
      definition: SAMPLE_FLOW,
      summary: 'noop',
      warnings: [],
    }),
  } as unknown as StudioDataSource;
}

const FRAME_CONTEXT: ServerFrameContext = {
  appName: 'Automations',
  consoleConfigured: false,
  consoleState: 'none',
  signedIn: false,
};

it('shares Studio clients across pages only while the verified scope matches', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  active = { root, host };
  const first = { ...FRAME_CONTEXT, consoleConfigured: true, signedIn: true, orgId: 'a', replayScope: 'first' };
  let current: StudioDataSource | undefined;
  function ReadClient() {
    current = useStudioDataSource(false);
    return null;
  }
  const visit = async (page: string, context: ServerFrameContext) => {
    current = undefined;
    await act(() => root.render(
      <StudioSessionBoundary initialContext={first}>
        <FlowsAppFrame key={page} initialContext={context}><ReadClient /></FlowsAppFrame>
      </StudioSessionBoundary>,
    ));
    expect(current).toBeDefined();
    return current;
  };
  const initial = await visit('list', first);
  expect(await visit('editor', first)).toBe(initial);
  expect(await visit('editor', { ...first, replayScope: 'second' })).not.toBe(initial);
  expect(await visit('runs', { ...first, orgId: 'b' })).not.toBe(initial);
});

describe('FlowsAppFrame and CopilotPanel in-frame assistant layout', () => {
  it('omits the duplicate panel header and sets data-in-frame when CopilotPanel renders inFrame', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    active = { root, host };
    const ds = makeDataSource();


    await act(async () => {
      root.render(
        <CopilotPanel
          flow={SAMPLE_FLOW}
          flowFingerprint="fp-1"
          dataSource={ds}
          editable
          onApply={vi.fn()}
          onClose={vi.fn()}
          inFrame={false}
        />,
      );
    });
    const standaloneAside = host.querySelector('aside[aria-label="Automation assistant"]');
    expect(standaloneAside).not.toBeNull();
    expect(standaloneAside?.hasAttribute('data-in-frame')).toBe(false);
    expect(standaloneAside?.querySelector('.studio-panel-header h2')?.textContent).toBe('Assistant');
    expect(standaloneAside?.querySelector('button[aria-label="Close Assistant"]')).not.toBeNull();

    await act(async () => {
      root.render(
        <CopilotPanel
          flow={SAMPLE_FLOW}
          flowFingerprint="fp-1"
          dataSource={ds}
          editable
          onApply={vi.fn()}
          onClose={vi.fn()}
          inFrame
        />,
      );
    });
    const framedAside = host.querySelector('aside[aria-label="Automation assistant"]');
    expect(framedAside).not.toBeNull();
    expect(framedAside?.hasAttribute('data-in-frame')).toBe(true);
    expect(framedAside?.querySelector('.studio-panel-header')).toBeNull();
  });

  it('mounts CopilotPanel inside studio-frame-body without a duplicate header when opened from FlowsAppFrame', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    active = { root, host };
    const guarded = { ...SAMPLE_FLOW, nodes: [{ id: 'approve', type: 'approval', title: 'Review order' }, ...SAMPLE_FLOW.nodes],
      edges: [{ from: 'start', port: 'out', to: 'approve' }, { from: 'approve', port: 'approved', to: 'step_1' }] };
    const ds = makeDataSource();

    await act(async () => {
      root.render(
        <FlowsAppFrame initialContext={FRAME_CONTEXT}>
          <FlowsStudioWorkspace
            dataSource={ds}
            initialFlow={guarded}
          />
        </FlowsAppFrame>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const copilotTrigger = Array.from(host.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('Assistant'),
    );
    expect(copilotTrigger).toBeDefined();

    await act(async () => {
      copilotTrigger!.click();
    });

    const assistantAside = host.querySelector('aside[aria-label="Automation assistant"]');
    expect(assistantAside).not.toBeNull();
    expect(assistantAside?.hasAttribute('data-in-frame')).toBe(true);
    expect(assistantAside?.closest('.studio-frame-body')).not.toBeNull();
    expect(assistantAside?.querySelector('.studio-panel-header')).toBeNull();
    const makeDraft = vi.spyOn(ds, 'draftWithCopilot').mockRejectedValue(new Error('Provider unavailable'));
    const starter = assistantAside!.querySelector<HTMLButtonElement>('.studio-copilot-starters button')!;
    await act(() => starter.click());
    expect(assistantAside!.querySelector('textarea')!.value).toBe(starter.textContent);
    expect(makeDraft).not.toHaveBeenCalled();
    const submit = Array.from(assistantAside!.querySelectorAll('button')).find(button => button.textContent === 'Make a draft')!;
    await act(async () => { submit.click(); submit.click(); });
    expect(makeDraft).toHaveBeenCalledTimes(1);
    expect(assistantAside!.querySelector('[role=alert]')?.textContent).toContain('Provider unavailable');
    makeDraft.mockResolvedValueOnce({
      ok: true, mode: 'deterministic', summary: 'Change paths', usedTools: [],
      simulation: { ok: true, dryRun: true, executedExternalWrites: 0, executedReadOnlyHooks: 0, finalStatus: 'succeeded', steps: [] },
      definition: { ...guarded, edges: SAMPLE_FLOW.edges }, validation: { ok: true, findings: [] },
      diff: { addedNodes: [], removedNodes: [], modifiedNodes: [], addedEdges: 1, removedEdges: 2,
        triggerChanged: false, errorFlowChanged: false, tenantChanged: false, slugChanged: false, pinDataChanged: false },
    });
    await act(async () => submit.click());
    expect(assistantAside!.querySelector('.studio-assistant-card')?.textContent).toContain('Paths change · 1 added, 2 removed');
    expect(assistantAside!.querySelector('.studio-assistant-card')?.textContent).toContain('A path now skips the approval “Review order”.');
    const added = Array.from({ length: 6 }, (_, i) => ({ id: 'added_' + i, type: 'noop', title: 'Check stock ' + i }));
    makeDraft.mockResolvedValueOnce({
      ok: true, mode: 'deterministic', summary: 'Review changes', usedTools: [],
      definition: { ...SAMPLE_FLOW, nodes: added }, validation: { ok: true, findings: [] },
      simulation: { ok: true, dryRun: true, executedExternalWrites: 0, executedReadOnlyHooks: 0, finalStatus: 'succeeded', steps: [] },
      diff: { addedNodes: added.map(node => node.id), removedNodes: ['step_1'], modifiedNodes: [],
        addedEdges: 0, removedEdges: 0, triggerChanged: false, errorFlowChanged: false,
        tenantChanged: false, slugChanged: false, pinDataChanged: false },
    });
    await act(async () => submit.click());
    const preview = assistantAside!.querySelector('[aria-label="Assistant draft preview"]')!;
    expect(preview.textContent).toContain('6 steps added, 1 removed');
    const lines = [...preview.querySelectorAll('strong')].filter(line => !line.closest('details:not([open])'));
    expect(lines).toHaveLength(5);
    const more = preview.querySelector('details')!;
    expect(more.querySelector('[aria-label="Removed"]')).not.toBeNull();
    expect(more.hasAttribute('open')).toBe(false);
    await act(() => more.querySelector('summary')!.click());
    expect(more.hasAttribute('open')).toBe(true);
  });
});

it('shows the signed-in organization and bound store while navigating settings', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  active = { root, host };
  const context: ServerFrameContext = {
    appName: 'Automations', consoleConfigured: true, signedIn: true, orgRole: 'owner',
    accountName: 'Local Owner', storeId: 'one',
    consoleState: {
      org: { id: 'org', name: 'Example group', role: 'owner' }, otherOrgs: [],
      apps: [{ slug: 'flows', name: 'Automations', url: 'https://flows.example.test', group: 'run', storeIds: ['one'] }],
      stores: [{ id: 'one', name: 'Example Shop', host: 'archway' }],
      attention: { total: 0, byApp: {}, incomplete: [] },
      links: { home: '/', stores: '/stores', people: null, attention: '/attention', orgSettings: '/settings', mySettings: '/me' },
    },
  };
  for (const services of [false, true]) {
    await act(async () => root.render(
      <FlowsAppFrame initialContext={context}>
        <SettingsPanel services={services} apiEnabled={false} />
      </FlowsAppFrame>,
    ));
    expect(host.textContent).toContain('Example Shop');
    expect(host.textContent).toContain(services ? 'Passwords, keys and tokens stay in Archway Connect.' : 'Example group');
    if (!services) {
      const notice = [...host.querySelectorAll('p, dd')].find(el =>
        el.textContent === 'Signing out ends your Automations session on this browser without signing out of Archway Console.');
      expect(notice).toBeDefined();
      expect(notice!.closest('details')).toBeNull();
    }
  }
});

it('keeps the run search limit when only the app catalog fails', async () => {
  const source = makeDataSource();
  source.listExtensions = async () => { throw new Error('Catalog unavailable'); };
  const rows = await studioSearch(source, false, vi.fn())('General');
  expect(rows).toContainEqual(expect.objectContaining({ group: 'Pages', label: 'General' }));
  expect(rows.at(-1)).toMatchObject({
    label: 'Run search covers the 50 newest runs.', detail: 'Some results could not load.', hint: 'Open runs',
  });
});

it('distinguishes a failed run search without matches from an empty result', async () => {
  const source = makeDataSource();
  const failure = new Error('Runs unavailable');
  const runs = vi.spyOn(source, 'listRuns').mockRejectedValueOnce(failure);
  const search = studioSearch(source, false, vi.fn());
  expect((await search('')).some(row => row.group === 'Runs')).toBe(false);
  expect(runs).not.toHaveBeenCalled();
  const query = 'no-such-automation-or-run';
  await expect(search(query)).rejects.toBe(failure);
  await expect(search(query)).resolves.toEqual([]);
});

it('shares one record lookup between keystrokes and limits creation to editors', async () => {
  const source = makeDataSource();
  const lookup = vi.spyOn(source, 'listFlowSummaries').mockResolvedValue([
    { slug: SAMPLE_FLOW.slug, title: SAMPLE_FLOW.title, status: 'draft' },
  ]);
  const runs = vi.spyOn(source, 'listRuns').mockRejectedValueOnce(new Error('Unavailable'));
  const visit = vi.fn();
  const lists = searchLists(source);
  const search = studioSearch(source, false, visit, lists);
  expect((await search('')).some(row => row.label === 'New automation')).toBe(false);
  expect((await studioSearch(source, true, visit)('')).some(row => row.label === 'New automation')).toBe(true);
  const partial = await search('fr');
  expect(partial.some(row => row.label === SAMPLE_FLOW.title)).toBe(true);
  expect(partial.at(-1)).toMatchObject({ label: 'Recent runs could not load.', hint: 'Open runs' });
  expect(partial.at(-1)?.detail).toBeUndefined();
  expect(partial[0]?.icon).toBeTruthy();
  partial.at(-1)!.onSelect();
  expect(visit).toHaveBeenCalledWith('/runs');
  const recovered = await studioSearch(source, false, visit, lists)('fr');
  expect(recovered.at(-1)?.label).toBe('Run search covers the 50 newest runs.');
  expect(runs).toHaveBeenCalledTimes(2);
  const rows = await search('frame test');
  rows.find(row => row.label === SAMPLE_FLOW.title)!.onSelect();
  expect(visit).toHaveBeenCalledWith('/flows/' + SAMPLE_FLOW.slug);
  expect(lookup).toHaveBeenCalledTimes(1);
});

it('distinguishes the loaded draft and opens export and publication review without publishing', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { host, root };
  const ds = makeDataSource();
  ds.publishFlow = vi.fn();
  const replaceFlow = vi.fn();
  ds.listVersions = async () => [1, 2, 3].map(version => ({
    id: 'v' + version, version, published: version === 3, definition: SAMPLE_FLOW, createdAt: '', contentSha256: '',
  }));
  const click = async (label: string) => act(async () => {
    Array.from(document.querySelectorAll('button')).find(b => b.textContent === label)!.click();
  });
  for (const loaded of ['v2', 'v3']) {
    ds.getLoadedVersionId = () => loaded;
    for (const status of ['active', 'inactive']) {
      await act(async () => root.render(<GitOpsPanel flow={SAMPLE_FLOW} status={status} dataSource={ds}
        editable onChange={vi.fn()} onReplaceFlow={replaceFlow} />));
      const rows = Array.from(host.querySelectorAll('tbody tr'), row => row.textContent);
      if (loaded === 'v2') {
        expect(rows[1]).toMatch(/Draft/);
        expect(rows[1]).not.toMatch(/Compare|Go back/);
      } else {
        expect(rows.join(' ')).not.toContain('Draft');
      }
      expect(rows[0]).toContain(status === 'active' ? 'Live' : 'Paused');
      expect(rows[2]).toContain('Earlier');
      await act(async () => {
        Array.from(host.querySelectorAll('tbody tr')[2]!.querySelectorAll('button'))
          .find(button => button.textContent === 'Go back to it')!.click();
      });
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.textContent).toMatch(/publishes version 1 for new runs.*keep the version/);
      expect(dialog.textContent?.includes('also turns')).toBe(status === 'inactive');
      const cancel = loaded === 'v2' ? 'Keep draft version 2' : 'Cancel';
      await act(async () => {
        Array.from(dialog.querySelectorAll('button')).find(button => button.textContent === cancel)!.click();
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(ds.publishFlow).not.toHaveBeenCalled();
      expect(replaceFlow).not.toHaveBeenCalled();
      expect(Array.from(host.querySelectorAll('tbody tr'), row => row.textContent)).toEqual(rows);
    }
  }
  await click('Import a file');
  expect(host.querySelector('#import-version textarea')).not.toBeNull();
  expect(host.querySelector('tbody')).toBeNull();
  const config = host.querySelector<HTMLTextAreaElement>('#import-version textarea')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(config, '{}');
    config.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const reasons = host.querySelectorAll('#import-version [role=alert] > ul > li');
  expect(reasons.length).toBeGreaterThan(1);
  expect(Array.from(reasons, li => li.textContent).join(' ')).toMatch(/resources/i);
  await click('Cancel');
  expect(host.querySelector('#import-version')).toBeNull();
  expect(host.querySelectorAll('tbody tr')).toHaveLength(3);
  await click('Export');
  expect(document.querySelector('[role="dialog"]')?.textContent).toMatch(/Export .+before sharing.*frame-test-flow\.flows-config\.json.*For developers.*Close.*Copy.*Download file/s);
});

it('labels read-only access and explains standalone settings', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { host, root };
  await act(() => root.render(<FlowsAppFrame initialContext={{ ...FRAME_CONTEXT, consoleConfigured: true, signedIn: true, orgRole: 'viewer' }}>
    <FlowsStudioWorkspace dataSource={makeDataSource()} initialFlow={SAMPLE_FLOW} />
  </FlowsAppFrame>));
  expect(host.textContent).toContain('View only');
  await act(() => root.render(<FlowsAppFrame key="local" initialContext={{ ...FRAME_CONTEXT, consoleConfigured: false }}>
    <SettingsPanel services={false} apiEnabled={false} />
  </FlowsAppFrame>));
  expect(host.textContent).toContain('This installation runs without Console.');
  expect([...host.querySelectorAll('dt')].find(el => el.textContent === 'Catalog')?.nextElementSibling?.textContent).toBe('Local catalog');
  expect(host.querySelector('dt')?.closest('details')).toBeNull();
  const session = [...host.querySelectorAll('p, dd')].find(el => el.textContent === 'Standalone, no Console session');
  expect(session).toBeDefined();
  expect(session!.closest('details')).toBeNull();
});

it('keeps Publish disabled in the shared frame and explains unavailable steps in Check', async () => {
  const { createStandaloneDataSource } = await import('../standalone-catalog');
  const source = createStandaloneDataSource();
  const flow = await source.createFlowFromTemplate!('estate-vip-churn-rescue', 'frame-test-flow', 'VIP rescue');
  const publish = vi.spyOn(source, 'publishFlow');
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { host, root };
  await act(async () => root.render(<FlowsAppFrame initialContext={FRAME_CONTEXT}>
    <FlowsStudioWorkspace dataSource={source} initialFlow={flow} initialQuery={{ mode: 'edit' }} />
  </FlowsAppFrame>));
  const actions = host.querySelector('.studio-title-actions')!;
  const button = [...actions.querySelectorAll('button')].find(item => item.textContent?.trim() === 'Publish')!;
  expect(button.disabled).toBe(true);
  await act(async () => actions.querySelector<HTMLButtonElement>('.studio-check-button')!.click());
  const issues = host.querySelector('[aria-label="Must fix"]');
  expect(issues?.textContent).toContain('Get account health');
  expect(issues?.textContent).toContain('Open ticket');
  expect(publish).not.toHaveBeenCalled();
  expect(await source.listVersions!(flow.slug)).toHaveLength(1);
});

it('reviews discard before clearing a change and restores the saved draft', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { host, root };
  const ds = makeDataSource();
  ds.saveDraft = vi.fn();
  await act(() => root.render(<FlowsAppFrame initialContext={FRAME_CONTEXT}>
    <FlowsStudioWorkspace dataSource={ds} initialFlow={{ ...SAMPLE_FLOW, schema: 'archway.flows.definition.v1', tenant: { connectProfileSlug: 'default' } }} initialQuery={{ mode: 'edit', node: 'step_1' }} />
  </FlowsAppFrame>));
  const input = host.querySelector<HTMLInputElement>('.studio-inspector input[placeholder]')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Revised');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const click = async (label: string) => act(() => {
    Array.from(document.querySelectorAll<HTMLButtonElement>(label === 'Cancel' ? '[role=dialog] button' : 'button')).find(b => b.textContent === label)!.click();
  });
  expect(Array.from(host.querySelectorAll('.studio-title-actions button'), b => b.textContent).slice(1))
    .toEqual(['Test', 'Discard', 'Save draft', 'Publish']);
  await click('Publish');
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('Runs in progress keep the version they started with.');
  await click('Cancel');
  await click('Discard');
  expect(document.querySelector('[role="dialog"]')?.textContent).toMatch(/Frame Test Flow.*unsaved edits and undo history/);
  await click('Cancel');
  expect(input.value).toBe('Revised');
  await click('Discard');
  await click('Discard changes');
  expect(host.querySelector<HTMLInputElement>('.studio-inspector input[placeholder]')?.value).toBe('');
  expect(ds.saveDraft).not.toHaveBeenCalled();
});

it('labels the standalone organization without a Console sign-out', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { host, root };
  await act(() => root.render(<FlowsAppFrame initialContext={{ ...FRAME_CONTEXT, organizationName: 'Local team' }}>
    <div>Local catalog</div>
  </FlowsAppFrame>));
  expect(host.textContent).toContain('Local team');
  expect(host.textContent).not.toContain('Sign out');
});

it('keeps version history retryable through a slow read and a refusal', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { host, root };
  const ds = makeDataSource();
  let finish!: () => void;
  ds.listVersions = vi.fn().mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve([]);
  })).mockRejectedValueOnce(new Error('Access refused')).mockResolvedValue([]);
  const retry = () => Array.from(host.querySelectorAll('button')).find(b => b.textContent === 'Try again');
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<GitOpsPanel flow={SAMPLE_FLOW} dataSource={ds}
      editable onChange={vi.fn()} onReplaceFlow={vi.fn()} />));
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(retry()).toBeDefined();
    await act(async () => retry()!.click());
    await act(async () => finish());
    expect(host.textContent).toContain('Access refused');
    expect(host.textContent).not.toContain('No saved versions');
    await act(async () => retry()!.click());
    expect(host.textContent).toContain('No saved versions');
  } finally {
    vi.useRealTimers();
  }
});

it('leaves broken automation links out of search', async () => {
  const source = makeDataSource();
  source.listFlowSummaries = async () => [
    { slug: '', title: 'Missing address', status: 'draft' },
    { slug: 'valid', title: 'Valid address', status: 'draft' },
  ];
  const rows = await studioSearch(source, false, vi.fn())('address');
  expect(rows.filter(row => row.group === 'Automations').map(row => row.label)).toEqual(['Valid address']);
});

it('blocks import comparison until the workspace loads and allows a manual retry', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { root, host };
  const ds = makeDataSource();
  const flow: StudioFlow = { ...SAMPLE_FLOW, schema: 'archway.flows.definition.v1', tenant: { connectProfileSlug: 'default' } };
  const unavailable = new Error('Could not load 1 automation.');
  ds.listFlows = vi.fn().mockRejectedValueOnce(unavailable).mockResolvedValueOnce([flow])
    .mockRejectedValueOnce(unavailable).mockResolvedValue([flow]);
  const save = vi.spyOn(ds, 'saveDraft');
  await act(async () => root.render(<GitOpsPanel flow={flow} dataSource={ds}
    editable onChange={vi.fn()} onReplaceFlow={vi.fn()} />));
  const button = (name: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === name)!;
  await act(async () => button('Import a file').click());
  expect(host.textContent).toContain('Could not load 1 automation.');
  const input = host.querySelector<HTMLTextAreaElement>('#import-version textarea')!;
  const { envelope } = exportStudioConfig({ ...flow, title: 'Updated automation' });
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, JSON.stringify(envelope));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(button('Apply to draft').disabled).toBe(true);
  await act(async () => button('Try again').click());
  expect(ds.listFlows).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain(unavailable.message);
  expect(button('Apply to draft').disabled, host.textContent ?? '').toBe(false);
  await act(async () => button('Apply to draft').click());
  expect(save).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('Plan applied as drafts.');
  expect(host.textContent).toContain(unavailable.message);
  expect(host.querySelector('#import-version')).toBeNull();
  await act(async () => button('Try again').click());
  expect(host.textContent).not.toContain(unavailable.message);
  expect(save).toHaveBeenCalledTimes(1);
});

it.each([
  { target: 'new', status: 0 },
  { target: 'open', status: 408 },
  { target: 'published', status: 503 },
  { target: 'rejected', status: 403 },
])('protects the $target automation after a save returns $status', async ({ target, status }) => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { root, host };
  const ds = makeDataSource();
  const flow: StudioFlow = { ...SAMPLE_FLOW, schema: 'archway.flows.definition.v1', tenant: { connectProfileSlug: 'default' } };
  const next = { ...flow, slug: target === 'open' ? flow.slug : 'additional-flow', title: 'Additional automation' };
  const original = target === 'published' ? [flow, { ...next, title: 'Published title' }] : [flow];
  ds.listFlows = vi.fn().mockResolvedValueOnce(original).mockResolvedValue(target === 'new' ? [flow, next] : original);
  const save = vi.spyOn(ds, 'saveDraft').mockRejectedValueOnce(new FlowsApiError(status === 403 ? 'Not allowed' : 'Lost connection', status, null));
  await act(async () => root.render(<GitOpsPanel flow={flow} dataSource={ds}
    editable onChange={vi.fn()} onReplaceFlow={vi.fn()} />));
  const button = (name: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === name)!;
  await act(async () => button('Import a file').click());
  const input = host.querySelector<HTMLTextAreaElement>('#import-version textarea')!;
  const { envelope } = exportStudioConfig(next);
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, JSON.stringify(envelope));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(button('Apply to draft').disabled).toBe(false);
  await act(async () => button('Apply to draft').click());
  expect(save).toHaveBeenCalledTimes(1);
  expect(ds.listFlows).toHaveBeenCalledTimes(2);
  const link = host.querySelector('a[href*="tab=gitops"]');
  if (target === 'rejected') {
    expect(host.textContent).toContain('Not allowed');
    expect(host.textContent).not.toContain('may have');
    expect(link).toBeNull();
  } else {
    expect(link?.getAttribute('href')).toBe('/flows/' + next.slug + '?tab=gitops');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.textContent).toContain(next.slug);
    expect(button('Apply to draft').disabled).toBe(true);
    if (target !== 'new') {
      await act(async () => button('I checked the saved version').click());
      expect(button('Apply to draft').disabled).toBe(false);
      expect(save).toHaveBeenCalledTimes(1);
    }
  }
  expect(input.value).toContain('Additional automation');
});

it('keeps an unconfirmed save across Versions visits only in the same workspace', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { root, host };
  const flow: StudioFlow = { ...SAMPLE_FLOW, schema: 'archway.flows.definition.v1', tenant: { connectProfileSlug: 'default' } };
  const ds = makeDataSource();
  ds.listFlows = async () => [flow];
  const save = vi.spyOn(ds, 'saveDraft').mockRejectedValueOnce(new FlowsApiError('Lost connection', 503, null));
  const context = { ...FRAME_CONTEXT, consoleConfigured: true, signedIn: true, orgId: 'a', replayScope: 'first' };
  const visit = async (versions: boolean, replayScope = 'first', current = flow) => act(async () => root.render(
    <StudioSessionBoundary initialContext={context}>
      <FlowsAppFrame key={versions ? current.slug : 'canvas'} initialContext={{ ...context, replayScope }}>
        {versions ? <GitOpsPanel flow={current} dataSource={ds} editable onChange={vi.fn()} onReplaceFlow={vi.fn()} /> : <p>Canvas</p>}
      </FlowsAppFrame>
    </StudioSessionBoundary>,
  ));
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label)!;
  const click = async (label: string) => act(async () => button(label).click());
  const paste = async () => {
    await click('Import a file');
    const input = host.querySelector<HTMLTextAreaElement>('#import-version textarea')!;
    expect(input.value).toBe('');
    const { envelope } = exportStudioConfig({ ...flow, title: 'New title' });
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, JSON.stringify(envelope));
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  await visit(true);
  await paste();
  await click('Apply to draft');
  expect(save).toHaveBeenCalledTimes(1);
  await visit(false);
  expect(host.textContent).not.toContain('Check version history');
  await visit(true);
  expect(host.textContent).toContain('Check version history for ' + flow.slug);
  await paste();
  expect(button('Apply to draft').disabled).toBe(true);
  await click('Apply to draft');
  expect(save).toHaveBeenCalledTimes(1);
  await visit(true, 'first', { ...flow, slug: 'unrelated-automation' });
  expect(host.textContent).not.toContain('Check version history');
  await paste();
  expect(button('Apply to draft').disabled).toBe(true);
  expect(host.textContent).toContain('Check version history for ' + flow.slug);
  await visit(true, 'second');
  expect(host.textContent).not.toContain('Check version history');
  await visit(true);
  await paste();
  expect(button('Apply to draft').disabled).toBe(true);
  await click('I checked the saved version');
  expect(button('Apply to draft').disabled).toBe(false);
  await visit(false);
  await visit(true);
  expect(host.textContent).not.toContain('Check version history');
  expect(save).toHaveBeenCalledTimes(1);
});

it('groups available actions under Do before typing', async () => {
  const actions = await studioSearch(makeDataSource(), true, vi.fn())('');
  expect(actions.find(action => action.label === 'New automation')?.group).toBe('Do');
});

it('keeps stale edits visible for recovery and resets the real editor when the verified scope changes', async () => {
  query.value = 'mode=edit&node=step_1';
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { root, host };
  let currentScope = 'person-a';
  const writes: string[] = [];
  const saved: string[] = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const scope = headers.get('X-Archway-Expected-Scope');
    if (scope !== currentScope) {
      return Response.json({ error: 'org_context_changed' }, { status: 409 });
    }
    if (init?.method !== 'GET') writes.push(input);
    if (init?.method === 'POST' && input.endsWith('/versions')) {
      expect(headers.get('X-Archway-Expected-Org-Id')).toBe('org_a');
      expect(scope).toBe('person-a');
      saved.push(JSON.parse(String(init.body)).definition.nodes[0].title);
      return Response.json({ id: 'synthetic-version' });
    }
    if (input.endsWith('/v1/flows/frame-test-flow')) {
      return Response.json({ definition: {
        ...SAMPLE_FLOW, schema: 'archway.flows.definition.v1', tenant: { connectProfileSlug: 'default' },
        title: 'Orders for ' + scope, nodes: [{ id: 'step_1', type: 'noop', title: scope }],
      } });
    }
    return Response.json({ flows: [{ slug: SAMPLE_FLOW.slug }], runs: [], extensions: [], versions: [] });
  });
  const initial = {
    ...FRAME_CONTEXT, consoleConfigured: true, signedIn: true, orgId: 'org_a', orgRole: 'admin' as const,
    replayScope: currentScope, consoleUrl: 'https://console.example.test',
  };
  const render = (orgId: string) => act(async () => root.render(
    <StudioSessionBoundary apiEnabled initialContext={initial}>
      <FlowsAppFrame apiEnabled initialContext={{ ...initial, orgId, replayScope: currentScope }}>
        <StandaloneWorkspace apiEnabled slug={SAMPLE_FLOW.slug} />
      </FlowsAppFrame>
    </StudioSessionBoundary>,
  ));
  const stepTitle = () => host.querySelector<HTMLInputElement>('.studio-inspector input[placeholder]')!;
  await render('org_a');
  expect(stepTitle().value).toBe('person-a');
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(stepTitle(), 'Private edit');
    stepTitle().dispatchEvent(new Event('input', { bubbles: true }));
  });
  currentScope = 'person-b';
  await act(async () => [...host.querySelectorAll('button')].find(item => item.textContent === 'Save draft')!.click());
  expect(writes).toEqual([]);
  expect(host.textContent).toContain('Switch back to try again.');
  const alert = host.querySelector('[role="alert"]')!;
  expect(alert.textContent).toContain('account or organization');
  expect(alert.textContent).toContain('unsaved changes');
  const link = alert.querySelector('a')!;
  expect(link.getAttribute('href')).toBe('https://console.example.test');
  expect(link.textContent).toContain('Open Console in a new tab');
  expect(link.target).toBe('_blank');
  expect(link.rel).toBe('noopener noreferrer');
  // The active account changed in another tab. A step click must not load
  // a new server page for that account and discard the original editor.
  query.replace.mockClear();
  const originalURL = window.location.href;
  const originalState = window.history.state;
  try {
    for (const id of ['start', 'step_1']) {
      const step = host.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;
      await act(async () => step.click());
      expect(query.replace).not.toHaveBeenCalled();
      expect(new URLSearchParams(window.location.search).get('node')).toBe(id);
      expect(host.textContent).toContain('Switch back to try again.');
    }
    expect(writes).toEqual([]);
  } finally {
    window.history.replaceState(originalState, '', originalURL);
  }
  const reload = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(reload);
  expect(reload.defaultPrevented).toBe(true);
  expect(alert.querySelector('button')?.textContent).toBe('Reload');
  expect(stepTitle().value).toBe('Private edit');
  currentScope = 'person-a';
  await act(async () => [...host.querySelectorAll('button')].find(item => item.textContent === 'Save draft')!.click());
  expect(writes).toEqual(['/api/flows/v1/flows/frame-test-flow/versions']);
  expect(saved).toEqual(['Private edit']);
  expect(stepTitle().value).toBe('Private edit');
  expect(host.querySelector('.studio-frame-body > [role="alert"]')).toBeNull();

  currentScope = 'person-b';
  await render('org_b');
  expect(stepTitle().value).toBe('person-b');
  expect(host.textContent).not.toContain('Switch back');
  currentScope = 'another-person-b';
  await render('org_b');
  expect(stepTitle().value).toBe('another-person-b');
});

it('keeps the theme and retries an uncertain replay in the open frame when tab storage is denied', async () => {
  const denied = () => { throw new DOMException('Storage denied', 'SecurityError'); };
  vi.stubGlobal('sessionStorage', { getItem: denied, setItem: denied, removeItem: denied });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { host, root };
  const ds = makeDataSource();
  ds.listRuns = async () => [{ id: 'failed_run', flowSlug: SAMPLE_FLOW.slug, status: 'failed' }];
  ds.getRunSteps = async () => [{ nodeId: 'step_1', status: 'failed' }];
  const replay = vi.fn<StudioDataSource['replayRun']>()
    .mockRejectedValueOnce(new TypeError('Response lost'))
    .mockResolvedValueOnce({
      ok: true, status: 'running', deduplicated: true, run_record_id: 'new', run_id: 'run', workflow_id: 'wf',
    });
  ds.replayRun = replay;
  await act(async () => root.render(
    <FlowsAppFrame initialContext={{ ...FRAME_CONTEXT, replayScope: 'owner' }}>
      <RunInspector dataSource={ds} flowSlug={SAMPLE_FLOW.slug} runId="failed_run"
        onRunChange={vi.fn()} onNodeChange={vi.fn()} />
    </FlowsAppFrame>,
  ));
  const click = async (label: string) => {
    const container = document.querySelector('[role="dialog"]') ?? document;
    const button = [...container.querySelectorAll('button')].find(item => item.textContent?.trim() === label);
    await act(async () => button!.click());
  };
  await click('Run again from here');
  await click('Run again');
  expect(host.textContent).toContain('This tab could not save the request');

  const account = host.querySelector('button[aria-label^="Account,"]')!;
  await act(async () => { account.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  const dark = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent === 'Dark')!;
  await act(async () => dark.click());
  expect(document.documentElement.dataset.dsMode).toBe('dark');
  await act(async () => { dark.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });

  await click('Retry this request');
  await click('Retry this request');
  expect(replay).toHaveBeenCalledTimes(2);
  expect(replay.mock.calls[0]?.[3]).toBeTruthy();
  expect(replay.mock.calls[1]).toEqual(replay.mock.calls[0]);
  expect(host.textContent).toContain('This run had already started.');
});

it('follows system appearance while Auto is selected', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { host, root };
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', () => media);
  sessionStorage.setItem('flows-studio-mode', 'auto');
  try {
    await act(() => root.render(<FlowsAppFrame initialContext={FRAME_CONTEXT}>Content</FlowsAppFrame>));
    expect(document.documentElement.dataset.dsMode).toBe('dark');
    media.matches = false;
    await act(() => { media.dispatchEvent(new Event('change')); });
    expect(document.documentElement.dataset.dsMode).toBe('light');
  } finally {
    sessionStorage.removeItem('flows-studio-mode');
  }
});

it('lists an opened automation before actions and preserves its destination', async () => {
  const visit = vi.fn();
  const source = makeDataSource();
  const search = studioSearch(source, true, visit, searchLists(source), [{ label: 'Review orders', href: '/flows/orders' }]);
  const rows = await search('');
  expect(rows[0]).toMatchObject({ group: 'Recent', label: 'Review orders' });
  rows[0]!.onSelect();
  expect(visit).toHaveBeenCalledWith('/flows/orders');
});

it.each(['editor', 'viewer'] as const)('shows templates six at a time for role %s', async orgRole => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { host, root };
  await act(() => root.render(<FlowsAppFrame initialContext={{ ...FRAME_CONTEXT, consoleConfigured: true, signedIn: true, orgRole }}>
    <TemplatesPage />
  </FlowsAppFrame>));
  for (const count of [6, 12]) {
    if (count === 12) {
      const more = [...host.querySelectorAll('button')].find(button => button.textContent === 'Show more');
      await act(() => more!.click());
    }
    expect(host.querySelectorAll('[role="row"] [role="cell"]:first-child')).toHaveLength(count);
    expect(host.querySelectorAll('.template-copy')).toHaveLength(orgRole === 'editor' ? count : 0);
    expect(host.textContent).toMatch(new RegExp(count + ' of [0-9]+ templates'));
  }
});
