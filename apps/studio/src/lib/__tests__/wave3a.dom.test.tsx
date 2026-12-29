import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowsStudioWorkspace } from '../../components/FlowsStudioWorkspace';
import { ImportFlowModal } from '../../components/ImportFlowModal';
import { RunInspector } from '../../components/RunInspector';
import { TriggerTesterModal } from '../../components/TriggerTesterModal';
import { NewAutomationDialog } from '../../app/_components/NewAutomationDialog';
import { ReplayConflictError } from '../api-client';
import type { StudioDataSource, StudioFlow, StudioRun, StudioRunStep } from '../types';

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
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
  vi.unstubAllGlobals();
});

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}

function makeRun(id: string): StudioRun {
  return {
    id,
    flowSlug: 'orders-flow',
    flowVersionId: 'pinned',
    status: 'succeeded',
    startedAt: '2026-04-01T12:00:00Z',
    durationMs: 120,
    dryRun: false,
  };
}

function makeStep(nodeId: string, output: Record<string, unknown>): StudioRunStep {
  return {
    nodeId,
    status: 'succeeded',
    attempt: 1,
    durationMs: 40,
    input: { orderId: 'ord_1' },
    output,
  };
}

const SAMPLE_FLOW: StudioFlow = {
  schema: 'flows/v1',
  slug: 'orders-flow',
  title: 'Orders Flow',
  trigger: { id: 'start', type: 'webhook', provider: 'shopify' },
  nodes: [{ id: 'step_a', type: 'noop', title: 'Step A' }],
  edges: [{ from: 'start', port: 'out', to: 'step_a' }],
  ui: {
    notes: [{ id: 'note_1', text: 'Ops note', x: 80, y: 220 }],
  },
} as unknown as StudioFlow;

const VALID_N8N_JSON = JSON.stringify({
  name: 'Order webhook flow',
  nodes: [
    {
      id: '1',
      name: 'Webhook',
      type: 'n8n-nodes-base.webhook',
      typeVersion: 1,
      position: [0, 0],
      parameters: { path: 'orders', httpMethod: 'POST' },
    },
    {
      id: '2',
      name: 'NoOp',
      type: 'n8n-nodes-base.noOp',
      typeVersion: 1,
      position: [240, 0],
      parameters: {},
    },
  ],
  connections: {
    Webhook: { main: [[{ node: 'NoOp', type: 'main', index: 0 }]] },
  },
});

const VALID_OPENAPI_YAML = [
  'openapi: 3.1.0',
  'info:',
  '  title: Acme Orders API',
  '  version: 1.0.0',
  'servers:',
  '  - url: https://api.acme.example.com',
  'paths:',
  '  /orders/{id}:',
  '    get:',
  '      operationId: getOrder',
  '      summary: Fetch an order',
  '      parameters:',
  '        - name: id',
  '          in: path',
  '          required: true',
  '          schema:',
  '            type: string',
  '      responses:',
  '        "200":',
  '          description: OK',
].join('\n');

describe('Wave 3A Studio DOM behavioral wiring', () => {
  it('flows run diffs through real FlowsStudioWorkspace -> FlowCanvas -> FlowNodeCard and clears them when leaving the Runs tab', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    active = { root, host };

    const runs = [makeRun('run-1'), makeRun('run-2')];
    const stepsByRun: Record<string, StudioRunStep[]> = {
      'run-1': [makeStep('step_a', { ok: true, total: 10 })],
      'run-2': [makeStep('step_a', { ok: false, total: 20 })],
    };
    const dataSource = {
      listFlowSummaries: async () => [{ slug: SAMPLE_FLOW.slug, title: SAMPLE_FLOW.title, status: 'active' }],
      listFlows: async () => [SAMPLE_FLOW],
      getFlow: async () => SAMPLE_FLOW,
      saveDraft: async (next: StudioFlow) => next,
      publishFlow: async () => undefined,
      listVersions: async () => [{
        id: 'pinned', version: 2, published: true,
        definition: { ...SAMPLE_FLOW, nodes: [...SAMPLE_FLOW.nodes, { id: 'end', type: 'noop', title: 'Done' }] },
      }],
      listRuns: async () => runs,
      getRun: async (id: string) => runs.find(r => r.id === id) ?? runs[0]!,
      getRunSteps: async (id: string) => stepsByRun[id] ?? [],
      replayRun: async () => ({}),
      listExtensions: async () => [],
    } as unknown as StudioDataSource;

    const settle = async () => {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    };

    await act(async () => {
      root.render(
        <FlowsStudioWorkspace
          initialFlow={SAMPLE_FLOW}
          dataSource={dataSource}
          initialQuery={{ mode: 'edit', tab: 'runs', run: 'run-1', node: 'step_a' } as never}
        />,
      );
    });
    await settle();

    expect(host.querySelector('.studio-run-facts')?.textContent).toContain('Steps done1 of 1');
    expect(host.querySelector('.studio-run-facts')?.textContent).toContain('The live one');
    expect(host.querySelector('.studio-recorded-steps')?.textContent).not.toContain('No recorded result');
    const tables = host.querySelectorAll('[aria-label="Selected step details"] table');
    expect(tables[0]?.textContent).toContain('Order number1');
    expect(tables[1]?.textContent).toContain('Total');
    // No comparison selected yet -> no diff badges on canvas
    expect(host.querySelector('.studio-node-diff-badge')).toBeNull();
    expect(host.querySelector('[data-diff-kind]')).toBeNull();

    const compare = Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Compare with another run');
    await act(async () => compare!.click());
    const compareSelect = document.querySelector('button[aria-label="Compare with run"]') as HTMLButtonElement | null;
    expect(compareSelect).not.toBeNull();

    await act(async () => {
      compareSelect!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    const option = Array.from(document.querySelectorAll('[role="option"]')).find(item => item.textContent?.includes('Succeeded'));
    expect(option).toBeDefined();
    await act(async () => {
      option!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await settle();

    // RunInspector computes diff and expands side-by-side diff panes
    const compared = document.querySelector('table[aria-label="Step comparison"]');
    expect(compared?.querySelectorAll('thead th')).toHaveLength(4);
    const expandBtn = document.querySelector('button[aria-label^="Expand diff for Step "]') as HTMLButtonElement | null;
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn!.click();
    });
    const changes = document.querySelector('table[aria-label="Values that changed"]');
    expect(changes?.textContent).toContain('Total1020');
    expect(compared?.contains(changes)).toBe(false);
    const more = document.querySelector<HTMLButtonElement>('button[aria-controls="comparison-details"]');
    expect(more?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => more!.click());
    expect(more?.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector('.studio-run-diff-panes')).not.toBeNull();
    await act(async () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(b => b.textContent === 'Close')!.click());

    // Real FlowsStudioWorkspace -> FlowCanvas -> FlowNodeCard receives diffByNode and renders badge + data attribute
    const canvas = host.querySelector('.studio-canvas');
    expect(canvas).not.toBeNull();
    const diffBadge = canvas?.querySelector('.studio-node-diff-badge');
    expect(diffBadge).not.toBeNull();
    const diffNodes = canvas?.querySelectorAll('[data-diff-kind="output_changed"]') ?? [];
    expect(diffNodes.length).toBe(1);
    expect(canvas?.querySelector('.studio-note-card [data-diff-kind]')).toBeNull();

    // Leaving the Runs tab (switching back to Canvas/editor tab) clears diff presentation on FlowCanvas
    const canvasTab = Array.from(host.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find(
      btn => (btn.textContent ?? '').trim() === 'Canvas',
    );
    expect(canvasTab).toBeDefined();
    await act(async () => {
      canvasTab!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      canvasTab!.click();
    });
    await settle();

    expect(canvas?.querySelector('.studio-node-diff-badge')).toBeNull();
    expect(canvas?.querySelector('[data-diff-kind="output_changed"]')).toBeNull();
    expect(host.querySelector('.studio-node-diff-badge')).toBeNull();
    expect(host.querySelector('[data-diff-kind]')).toBeNull();
  });

  it('opens a modal dialog on 409 non-idempotent replay, closes on Escape without overriding, and replays with overridePolicy: true on confirm', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    active = { root, host };

    const replayCalls: Array<{ runId: string; fromNodeId: string; overridePolicy?: boolean }> = [];
    const onRunReplayed = vi.fn();
    const run = makeRun('run-orig');
    const dataSource = {
      listRuns: async () => [run],
      getRun: async () => run,
      getRunSteps: async () => [makeStep('charge_customer', { amount: 500 })],
      replayRun: async (runId: string, fromNodeId: string, overridePolicy?: boolean) => {
        replayCalls.push({ runId, fromNodeId, overridePolicy });
        if (!overridePolicy) {
          throw new ReplayConflictError(
            ['charge_customer'],
            { code: 'REPLAY_NON_IDEMPOTENT_REFUSED' },
            'Payment side effects require operator confirmation',
          );
        }
        return {
          ok: true,
          status: 'running',
          run_record_id: 'run_replayed_99',
          run_id: 'execution_99',
          workflow_id: 'workflow_99',
        };
      },
    } as unknown as StudioDataSource;

    await act(async () => {
      root.render(
        <RunInspector
          dataSource={dataSource}
          flowSlug="orders-flow"
          runId="run-orig"
          selectedNodeId="charge_customer"
          nodeOrder={['start', 'charge_customer']}
          editable
          canReplay
          onRunChange={vi.fn()}
          onNodeChange={vi.fn()}
          onRunReplayed={onRunReplayed}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const replayBtn = host.querySelector('button[aria-label="Run again from here, Charge customer"]') as HTMLButtonElement | null;
    expect(replayBtn).not.toBeNull();

    async function confirmReplay() {
      const button = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(item => item.textContent === 'Run again');
      expect(button).toBeDefined();
      await act(async () => button!.click());
    }
    await act(async () => {
      replayBtn!.click();
    });
    expect(replayCalls).toHaveLength(0);
    await confirmReplay();
    expect(replayCalls).toEqual([{ runId: 'run-orig', fromNodeId: 'charge_customer', overridePolicy: false }]);
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Run again anyway');

    // Escape closes dialog without sending overridePolicy: true
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(replayCalls).toHaveLength(1);

    // Trigger again and confirm override -> sends overridePolicy: true
    await act(async () => {
      replayBtn!.click();
    });
    await confirmReplay();
    const confirmBtn = Array.from(document.querySelectorAll('[role="dialog"] button')).find(btn =>
      btn.textContent?.includes('Run again anyway'),
    ) as HTMLButtonElement | undefined;
    expect(confirmBtn).toBeDefined();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1050)); });
    await act(async () => {
      confirmBtn!.click();
    });
    expect(replayCalls.at(-1)).toEqual({
      runId: 'run-orig',
      fromNodeId: 'charge_customer',
      overridePolicy: true,
    });
    expect(onRunReplayed).toHaveBeenCalledWith('run_replayed_99');
  });

  it('allows Back while creating and does not submit twice', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    active = { root, host };
    const createNewFlow = vi.fn(() => new Promise(() => {}));
    const dataSource = { createNewFlow } as unknown as StudioDataSource;
    const onStep = vi.fn();
    await act(async () => {
      root.render(<NewAutomationDialog step="empty" dataSource={dataSource} onStep={onStep} onReview={vi.fn()} />);
    });
    const form = document.querySelector<HTMLFormElement>('#create-automation')!;
    await act(async () => form.requestSubmit());
    await act(async () => form.requestSubmit());
    expect(createNewFlow).toHaveBeenCalledTimes(1);
    await act(async () => Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Back')!.click());
    expect(onStep).toHaveBeenCalledWith('choose');
  });

  it('keeps import counts visible and stops edits during creation', async () => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    active = { root, host };
    const dataSource = {
      listFlowSummaries: async () => [],
      createNewFlow: () => new Promise<StudioFlow>(() => {}),
    } as unknown as StudioDataSource;
    await act(async () => root.render(<ImportFlowModal open dataSource={dataSource}
      loadConnectedAccounts={async () => ({ status: 'ok', accounts: [] })}
      onClose={vi.fn()} onImportedFlow={vi.fn()} />));
    await act(async () => setControlValue(host.querySelector('textarea')!, VALID_N8N_JSON));
    const withAccount = JSON.parse(VALID_N8N_JSON);
    Object.assign(withAccount.nodes[1], {
      type: 'n8n-nodes-base.slack',
      credentials: { slackApi: { id: '2', name: 'Slack' } },
      parameters: { resource: 'message', operation: 'post', channel: '#orders', text: 'Ready' },
    });
    await act(async () => setControlValue(host.querySelector('textarea')!, JSON.stringify(withAccount)));
    const reference = host.querySelector<HTMLInputElement>('input[placeholder^="connect:"]');
    expect(reference?.closest('details')?.open).toBe(false);
    expect(host.querySelector('.w5c-import-credential-head')?.textContent).not.toContain('slackApi');
    await act(async () => setControlValue(host.querySelector('textarea')!, VALID_N8N_JSON));
    for (const name of ['Choose file', 'Check again']) {
      const button = Array.from(host.querySelectorAll('button')).find(el => el.textContent === name);
      expect(button?.closest('details')).toBeNull();
    }
    const submit = Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Import and open');
    await act(async () => submit!.click());
    expect(host.textContent).toContain('Importing…');
    expect(host.textContent).toContain('Steps brought in');
    expect(host.querySelector('textarea')).toBeNull();
    expect(host.querySelector('button:enabled')).toBeNull();
  });

  it('enforces fail-closed import buttons in ImportFlowModal and renders TriggerTesterModal and NewAutomationDialog actions', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    active = { root, host };

    const dataSource = {
      listFlowSummaries: async () => [],
      createNewFlow: async (flow: StudioFlow) => flow,
      saveDraft: async (flow: StudioFlow) => flow,
    } as unknown as StudioDataSource;

    await act(async () => {
      root.render(
        <ImportFlowModal
          open
          dataSource={dataSource}
          loadConnectedAccounts={async () => ({ status: 'ok', accounts: [] })}
          onClose={vi.fn()}
          onImportedFlow={vi.fn()}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const getImportSubmitBtn = () =>
      Array.from(host.querySelectorAll('button')).find(btn =>
        /Import|Create automation|Create draft/i.test(btn.textContent ?? '') &&
        btn.getAttribute('role') !== 'tab' &&
        !btn.textContent?.includes('Cancel'),
      ) as HTMLButtonElement | undefined;

    // Empty input -> submit disabled
    expect(getImportSubmitBtn()?.disabled).toBe(true);

    // Invalid JSON -> shows Blocked and submit stays disabled
    const textarea = host.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    await act(async () => {
      setControlValue(textarea, '{broken');
    });
    expect(host.textContent).toContain('Blocked');
    expect(getImportSubmitBtn()?.disabled).toBe(true);

    // Valid n8n JSON -> shows mapped steps and submit becomes enabled
    await act(async () => {
      setControlValue(textarea, VALID_N8N_JSON);
    });
    expect(host.textContent).toContain('Steps brought in');
    expect(host.querySelector('.studio-import-steps tbody')?.textContent).toContain('Webhook');
    expect(host.querySelector('.studio-import-steps tbody')?.textContent).toContain('Brought in');
    expect(host.querySelector('details svg')).not.toBeNull();
    expect(getImportSubmitBtn()?.disabled).toBe(false);

    const file = host.querySelector('input[type=file]')!;
    Object.defineProperty(file, 'files', { value: [new File(['x'.repeat(1048577)], 'large.json')] });
    await act(async () => { file.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(host.textContent).toContain('1 MiB');
    expect(host.querySelector('.studio-import-steps')).toBeNull();
    expect(getImportSubmitBtn()?.disabled).toBe(true);

    // Switch to OpenAPI tab -> paste spec -> renders Copy file contents & Download app steps
    const openApiTab = Array.from(host.querySelectorAll('button[role="tab"]')).find(btn =>
      /API file/i.test(btn.textContent ?? ''),
    ) as HTMLButtonElement | undefined;
    expect(openApiTab).toBeDefined();
    await act(async () => {
      openApiTab!.click();
    });
    const openApiTextarea = host.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      setControlValue(openApiTextarea, VALID_OPENAPI_YAML);
    });
    for (const label of ['Copy file contents', 'Download app steps']) {
      const action = Array.from(host.querySelectorAll('button')).find(button => button.textContent === label)!;
      expect(action.closest('details:not([open])')).toBeNull();
      expect(action.disabled).toBe(false);
    }
    expect(host.textContent).toContain('Copy file contents');
    expect(host.textContent).toContain('Download app steps');

    // TriggerTesterModal -> renders Test with this input & Save as test data and invokes callbacks
    const onRunSimulation = vi.fn(async () => ({ ok: true }));
    const onPinFixture = vi.fn(async () => undefined);
    await act(async () => {
      root.render(
        <TriggerTesterModal
          open
          flow={SAMPLE_FLOW}
          editable
          onClose={vi.fn()}
          onRunSimulation={onRunSimulation}
          onPinFixture={onPinFixture}
        />,
      );
    });
    const runBtn = Array.from(host.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('Test with this input'),
    ) as HTMLButtonElement | undefined;
    const pinBtn = Array.from(host.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('Save as test data'),
    ) as HTMLButtonElement | undefined;
    expect(runBtn).toBeDefined();
    expect(pinBtn).toBeDefined();
    await act(async () => {
      runBtn!.click();
    });
    expect(onRunSimulation).toHaveBeenCalledTimes(1);
    await act(async () => {
      pinBtn!.click();
    });
    expect(onPinFixture).toHaveBeenCalledTimes(1);

    // NewAutomationDialog -> exposes Import from n8n or a file + OpenAPI option
    await act(async () => {
      root.render(
        <NewAutomationDialog
          step="choose"
          dataSource={dataSource}
          onStep={vi.fn()}
          onReview={vi.fn()}
        />,
      );
    });
    expect(document.body.textContent).toContain('Import from n8n or a file');
    await act(async () => {
      root.render(<NewAutomationDialog step="import" dataSource={dataSource} onStep={vi.fn()} onReview={vi.fn()} />);
    });
    const pasted = document.querySelector('textarea')!;
    await act(async () => { setControlValue(pasted, VALID_N8N_JSON); });
    expect(document.querySelector('.studio-auto-summary')).not.toBeNull();
    const upload = document.querySelector('input[type=file]')!;
    const unsupported = new File(['{"other":true}'], 'unsupported.json');
    Object.defineProperty(unsupported, 'text', { value: async () => '{"other":true}' });
    Object.defineProperty(upload, 'files', { configurable: true, value: [unsupported] });
    await act(async () => { upload.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(pasted.value).toBe(VALID_N8N_JSON);
    expect(document.body.textContent).toContain('Use an n8n, Shopify Flow or Archway definition.');
    expect(document.querySelector('.studio-auto-summary')).toBeNull();
    Object.defineProperty(upload, 'files', { value: [new File(['x'.repeat(1048577)], 'too-large.json')] });
    await act(async () => { upload.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(document.querySelector('.studio-auto-summary')).toBeNull();
    expect(pasted.value).toBe(VALID_N8N_JSON);
    expect(document.body.textContent).toContain('too-large.json');
  });
});

it('shows a pending answer only for a run waiting on this approval', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  active = { root, host };
  const run = { ...makeRun('pending'), status: 'running', awaitingApproval: true };
  const dataSource = {
    listRuns: async () => [run],
    getRun: async () => run,
    getRunSteps: async () => [{ nodeId: 'hold', status: 'waiting_approval', attempt: 1, input: { order_number: 20431 } }],
  } as unknown as StudioDataSource;
  await act(async () => root.render(
    <RunInspector dataSource={dataSource} flowSlug="orders-flow" runId={run.id} selectedNodeId="hold"
      nodeOrder={['hold']} editable canReplay={false} onRunChange={vi.fn()} onNodeChange={vi.fn()} onRunReplayed={vi.fn()} />,
  ));
  const details = host.querySelector('[aria-label="Selected step details"]');
  expect(details?.textContent).toContain('Not yet');
  expect(details?.textContent).not.toContain('No output recorded');
});
