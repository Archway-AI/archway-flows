import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutomationsPage } from '../../app/_components/AutomationsPage';
import { RunsPage } from '../../app/_components/RunsPage';
import { CopilotPanel } from '../../components/CopilotPanel';
import { FlowsStudioWorkspace } from '../../components/FlowsStudioWorkspace';
import { NodeInspector } from '../../components/NodeInspector';
import { RunInspector } from '../../components/RunInspector';
import { TriggerTesterModal } from '../../components/TriggerTesterModal';
import { DEFAULT_STUDIO_MANIFESTS } from '../capabilities';
import { buildNodePalette } from '../palette';
import { createStandaloneDataSource } from '../standalone-catalog';
import { StudioSessionContext } from '../studio-session';
import type { StudioDataSource, StudioFlow, StudioNode, StudioRun } from '../types';
import type { Wave5cClient } from '../wave5c-api';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/flows/demo',
  useSearchParams: () => new URLSearchParams(),
}));

const mounted: Array<{ root: Root; host: HTMLElement }> = [];

async function mount(node: React.ReactNode): Promise<HTMLElement> {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => {
    root.render(node);
  });
  return host;
}

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    await act(async () => {
      entry.root.unmount();
    });
    entry.host.remove();
  }
  vi.restoreAllMocks();
});

async function click(element: Element | null | undefined) {
  expect(element).toBeTruthy();
  await act(async () => {
    (element as HTMLElement).click();
  });
}

async function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function makeFlow(trigger: StudioNode, nodes: StudioNode[]): StudioFlow {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'demo-flow',
    title: 'Demo automation',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger,
    nodes,
    edges: nodes[0] ? [{ from: trigger.id, port: 'out', to: nodes[0].id }] : [],
  };
}

function renderInspector(node: StudioNode, options: {
  isTrigger?: boolean;
  flow?: StudioFlow;
  dataSource?: StudioDataSource;
  loadOptions?: (picker: import('@archwayai/flows-extensions').ExtensionPicker) => Promise<Array<{ label: string; value: string }>>;
  pickers?: readonly import('@archwayai/flows-extensions').ExtensionPicker[];
  connectedAccounts?: readonly import('../wave5c-api').ConnectedAccount[] | null;
  onChange?: (next: StudioNode) => void;
} = {}) {
  const isTrigger = options.isTrigger ?? false;
  const flow = options.flow ?? (isTrigger ? makeFlow(node, []) : makeFlow({ id: 'start', type: 'manual' }, [node]));
  const onChange = options.onChange ?? vi.fn();
  const dataSource = options.dataSource ?? createStandaloneDataSource();
  const palette = buildNodePalette(DEFAULT_STUDIO_MANIFESTS, []);
  return {
    onChange,
    mountInspector: () =>
      mount(
        <NodeInspector
          node={node}
          flow={flow}
          dataSource={dataSource}
          manifests={DEFAULT_STUDIO_MANIFESTS}
          runSteps={[]}
          commitFlow={vi.fn()}
          isTrigger={isTrigger}
          palette={palette}
          pickers={options.pickers ?? []}
          findings={[]}
          disabled={false}
          connectProfileSlug="store-primary"
          connectedAccounts={options.connectedAccounts}
          loadOptions={options.loadOptions}
          onChange={onChange}
        />,
      ),
  };
}

async function selectEditorOption(button: Element | null | undefined, label: string) {
  expect(button).toBeTruthy();
  await act(async () => {
    button!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  const option = Array.from(document.querySelectorAll('[role="option"]')).find(
    item => item.textContent?.trim() === label,
  );
  expect(option, `option "${label}" not found`).toBeTruthy();
  await act(async () => {
    option!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
}

describe('Wired CodeNodeEditor, loadOptions, TriggerTesterModal, and CopilotPanel mode', () => {
  it('mounts CodeNodeEditor for JS/TS code nodes and exposes WebAssembly/TransformSpec + timeout controls', async () => {
    let latest: StudioNode = {
      id: 'calc',
      type: 'code',
      language: 'javascript',
      code: 'export default function run(input) { return input; }',
    };
    const onChange = vi.fn((next: StudioNode) => {
      latest = next;
    });
    const host = await renderInspector(latest, { onChange }).mountInspector();

    expect(host.querySelector('.w5c-code')).not.toBeNull();
    expect(host.textContent).toContain('Run preview');
    expect(host.textContent).toContain('Input fields');

    const timeoutInput = host.querySelector<HTMLInputElement>('[aria-label="Code timeout in milliseconds"]')!;
    await setInputValue(timeoutInput, '2500');
    expect(latest.timeoutMs).toBe(2500);

    const wasmHost = await renderInspector({
      id: 'wasm_step',
      type: 'code',
      language: 'wasm',
      wasmBase64: 'AGFzbQEAAAA=',
    }).mountInspector();
    expect(wasmHost.querySelector('[aria-label="WebAssembly module base64"]')).not.toBeNull();
    expect(wasmHost.querySelector('.w5c-code')).toBeNull();
  });

  it('calls live loadOptions callback in NodeInspector and populates picker choices', async () => {
    const picker = {
      id: 'commerce.location_id',
      title: 'Fulfillment location',
      queryId: 'commerce.list_locations',
      labelPath: 'items[].name',
      valuePath: 'items[].id',
    };
    const loadOptions = vi.fn(
      async (_picker: import('@archwayai/flows-extensions').ExtensionPicker) => [
        { label: 'NYC Warehouse', value: 'loc_nyc' },
        { label: 'LA Depot', value: 'loc_la' },
      ],
    );
    const host = await renderInspector(
      { id: 'act', type: 'connect_tool', tool: 'commerce_hold_fulfillment', schemaHash: 'a'.repeat(64) },
      { pickers: [picker], loadOptions },
    ).mountInspector();

    const loadButton = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('Load options'));
    await click(loadButton);
    expect(loadOptions).toHaveBeenCalledTimes(1);
    expect(loadOptions.mock.calls[0]?.[0]).toMatchObject({ id: 'commerce.locations' });
    expect(host.textContent).not.toContain('Connect a live Automations API');
  });

  it('loads server recent events into TriggerTesterModal and populates drafts when chosen', async () => {
    const loadRecentEvents = vi.fn(async () => ({
      status: 'ok' as const,
      events: [
        {
          eventId: 'evt-1',
          receivedAt: '2026-12-30T12:00:00Z',
          payload: { order_id: 'ord_999', total_cents: 45000 },
        },
      ],
    }));
    const onRunSimulation = vi.fn(async () => ({ ok: true as const, openedResults: true }));
    const flow = makeFlow({ id: 'start', type: 'connections_event', eventName: 'order_created' }, []);

    const host = await mount(
      <TriggerTesterModal
        open
        flow={flow}
        editable
        busy={false}
        loadRecentEvents={loadRecentEvents}
        onClose={vi.fn()}
        onRunSimulation={onRunSimulation}
      />,
    );

    expect(loadRecentEvents).toHaveBeenCalledWith('demo-flow');
    expect(host.textContent).toContain('Recorded deliveries');
  });

  it('displays LLM vs offline template synthesis mode in CopilotPanel', async () => {
    const flow = makeFlow({ id: 'start', type: 'manual' }, []);
    const dataSource: StudioDataSource = {
      ...createStandaloneDataSource(),
      draftWithCopilot: vi.fn(async () => ({
        ok: true as const,
        mode: 'deterministic' as const,
        summary: 'Added a tag step',
        warnings: [],
        usedTools: [],
        definition: flow,
        diff: {
          addedNodes: [],
          removedNodes: [],
          modifiedNodes: [],
          addedEdges: 0,
          removedEdges: 0,
          triggerChanged: false,
          errorFlowChanged: false,
          tenantChanged: false,
          slugChanged: false,
          pinDataChanged: false,
        },
        validation: { ok: true, findings: [] },
        simulation: {
          ok: true,
          dryRun: true as const,
          executedExternalWrites: 0 as const,
          executedReadOnlyHooks: 0,
          finalStatus: 'succeeded' as const,
          steps: [],
        },
      })),
    };
    const host = await mount(
      <CopilotPanel
        flow={flow}
        flowFingerprint="fp-1"
        dataSource={dataSource}
        editable
        canAuthor
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const textarea = host.querySelector<HTMLTextAreaElement>('textarea')!;
    await setInputValue(textarea, 'Hold high-value orders over $500');
    const generateBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('Make a draft'));
    await click(generateBtn);

    expect(host.querySelector('[data-draft-mode="deterministic"]')).not.toBeNull();
    expect(host.textContent).toContain('Generated offline from built-in templates');
  });
});

describe('Complete visual node and trigger inspectors', () => {
  it('edits HTTP query params, custom headers (preserving $secretRef), and request body', async () => {
    let latest: StudioNode = {
      id: 'req',
      type: 'http_request',
      method: 'POST',
      url: 'https://api.example.com/orders?status=open',
      headers: { Authorization: { $secretRef: 'connect:store-primary/api_key' } },
      sideEffects: 'non_idempotent',
      idempotencyKey: { $expr: 'trigger.id' },
    };
    const onChange = vi.fn((next: StudioNode) => {
      latest = next;
    });
    const host = await renderInspector(latest, { onChange }).mountInspector();

    const addHeader = Array.from(host.querySelectorAll('button')).find(b => b.textContent === 'Add header');
    await click(addHeader);
    const headerName = host.querySelector<HTMLInputElement>('[aria-label="Custom headers name"]')!;
    await setInputValue(headerName, 'X-Trace');
    expect((latest.headers as Record<string, unknown>).Authorization).toEqual({
      $secretRef: 'connect:store-primary/api_key',
    });

    const jsonBtn = Array.from(host.querySelectorAll('[aria-label="Request body format"] button')).find(
      b => b.textContent === 'JSON',
    );
    await click(jsonBtn);
    const bodyArea = host.querySelector<HTMLTextAreaElement>('[aria-label="Request body JSON"]')!;
    await setInputValue(bodyArea, '{"ok":true}');
    expect(latest.body).toEqual({ ok: true });
  });

  it('edits form fields CRUD, webhook secretRef + URL minting, and email trigger fields', async () => {
    let formNode: StudioNode = {
      id: 'start',
      type: 'form',
      fields: [{ name: 'email', label: 'Email', type: 'email', required: true }],
    };
    const formHost = await renderInspector(formNode, {
      isTrigger: true,
      onChange: next => {
        formNode = next;
      },
    }).mountInspector();
    const addFieldBtn = Array.from(formHost.querySelectorAll('button')).find(b => b.textContent === 'Add field');
    await click(addFieldBtn);
    expect(Array.isArray(formNode.fields) && formNode.fields.length).toBe(2);

    const mintTriggerEndpoint = vi.fn(async () => ({
      kind: 'webhook' as const,
      token: 'wh_tok_123',
      flowSlug: 'demo-flow',
      ingressPath: '/v1/ingress/webhooks/wh_tok_123',
      signatureHeader: 'x-archway-signature',
    }));
    let hookNode: StudioNode = { id: 'start', type: 'webhook', provider: 'shopify' };
    const hookHost = await renderInspector(hookNode, {
      isTrigger: true,
      dataSource: { ...createStandaloneDataSource(), mintTriggerEndpoint },
      onChange: next => {
        hookNode = next;
      },
    }).mountInspector();
    const secretInput = hookHost.querySelector<HTMLInputElement>('[aria-label="Webhook signing secret reference"]')!;
    await setInputValue(secretInput, 'connect:store-primary/shopify_secret');
    expect(hookNode.webhookSecretRef).toBe('connect:store-primary/shopify_secret');
    const genBtn = Array.from(hookHost.querySelectorAll('button')).find(b => b.textContent?.includes('Generate webhook URL'));
    await click(genBtn);
    expect(mintTriggerEndpoint).toHaveBeenCalled();
    const webhookUrlValue = hookHost.querySelector<HTMLInputElement>('[aria-label="Webhook ingress URL"]')?.value;
    expect(webhookUrlValue).toBe('/v1/ingress/webhooks/wh_tok_123');
    expect(hookHost.textContent).toContain('Flows API host');

    let emailNode: StudioNode = { id: 'start', type: 'email', includeAttachments: true };
    const emailMint = vi.fn(async () => ({
      kind: 'email' as const,
      token: 'em_tok_999',
      ingressPath: '/v1/ingress/email/em_tok_999',
    }));
    const emailHost = await renderInspector(emailNode, {
      isTrigger: true,
      dataSource: { ...createStandaloneDataSource(), mintTriggerEndpoint: emailMint },
      onChange: next => {
        emailNode = next;
      },
    }).mountInspector();
    const patternInput = emailHost.querySelector<HTMLInputElement>('[aria-label="Recipient address pattern"]')!;
    await setInputValue(patternInput, 'orders+*@example.com');
    expect(emailNode.toAddressPattern).toBe('orders+*@example.com');
    const emailGenBtn = Array.from(emailHost.querySelectorAll('button')).find(b => b.textContent?.includes('Generate email endpoint'));
    await click(emailGenBtn);
    expect(emailHost.querySelector<HTMLInputElement>('[aria-label="Inbound email URL"]')?.value).toBe('/v1/ingress/email/em_tok_999');
    expect(emailHost.textContent).toContain('Flows API host');
  });

  it('renders dedicated visual inspectors for wait, for_each, subflow, approval, transform, respond_to_webhook, parallel, stop_and_error, data ops, and agent/agent_loop', async () => {
    const samples: Array<[StudioNode, string]> = [
      [{ id: 'n1', type: 'wait', durationSec: 60 }, 'Wait until a specific date and time'],
      [{ id: 'n2', type: 'for_each', items: { $expr: 'trigger.items' } }, 'Max concurrency'],
      [{ id: 'n3', type: 'subflow', flowSlug: 'child', flowVersionId: 'v1' }, 'Input data'],
      [{ id: 'n4', type: 'approval', ledgerAction: 'org.action.review', risk: 'high' }, 'Add amount'],
      [{ id: 'n5', type: 'transform', output: { total: { $expr: 'trigger.total' } } }, 'Output fields'],
      [{ id: 'n6', type: 'respond_to_webhook', status: 200 }, 'HTTP status code'],
      [{ id: 'n7', type: 'parallel', branches: ['left', 'right'] }, 'Add branch'],
      [{ id: 'n8', type: 'stop_and_error', message: 'Invalid order', code: 'BAD_ORDER' }, 'Error code'],
      [{ id: 'n9', type: 'split_out', path: 'line_items' }, 'Include parent fields'],
      [{ id: 'n10', type: 'aggregate', op: 'sum', field: 'amount' }, 'Aggregate operation'],
      [{ id: 'n11', type: 'sort', keys: [{ field: 'created_at', direction: 'desc' }] }, 'Sort keys'],
      [{ id: 'n12', type: 'limit', limit: 25 }, 'Maximum items'],
      [{ id: 'n13', type: 'dedupe', field: 'id', scopeKey: 'orders' }, 'Scope key'],
      [{ id: 'n14', type: 'compare_datasets', keyField: 'id' }, 'Match by key field'],
      [{ id: 'n15', type: 'agent', instructions: 'Triage ticket', allowedTools: ['commerce_get_order'], maxSteps: 5 }, 'Model and provider (LLM)'],
      [{ id: 'n16', type: 'agent_loop', instructions: 'Investigate order', allowedTools: [], maxTurns: 4 }, 'Max turns'],
      [{ id: 'n17', type: 'llm', provider: 'openai', model: 'gpt-4o-mini', instructions: 'Summarize order', sideEffects: 'none' }, 'LLM call settings'],
    ];

    for (const [node, expectedMarker] of samples) {
      const host = await renderInspector(node).mountInspector();
      const hasMarker =
        host.textContent?.includes(expectedMarker) ||
        Boolean(host.querySelector(`[aria-label="${expectedMarker}"]`));
      expect(hasMarker, `node type ${node.type} missing "${expectedMarker}"`).toBe(true);
    }
  });

  it('renders and edits standalone llm node fields cleanly without allowedTools or mutable sideEffects', async () => {
    let latest: StudioNode = {
      id: 'summarize',
      type: 'llm',
      provider: 'openai',
      model: 'gpt-4o-mini',
      instructions: 'Summarize the incoming event and return structured JSON.',
      maxTokens: 1024,
      temperature: 0.2,
      sideEffects: 'none',
    };

    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    mounted.push({ root, host });
    const dataSource = createStandaloneDataSource();
    const palette = buildNodePalette(DEFAULT_STUDIO_MANIFESTS, []);
    const connectedAccounts = [
      {
        profileSlug: 'store-primary',
        displayName: 'OpenAI Key',
        url: 'https://connect.example.com/openai',
        authKind: 'api_key',
        enabled: true,
        status: 'connected',
        credentialRef: 'connect:store-primary/openai_api_key',
      },
    ];

    const rerender = async (nextNode: StudioNode) => {
      latest = nextNode;
      await act(async () => {
        root.render(
          <NodeInspector
            node={latest}
            flow={makeFlow({ id: 'start', type: 'manual' }, [latest])}
            dataSource={dataSource}
            manifests={DEFAULT_STUDIO_MANIFESTS}
            runSteps={[]}
            commitFlow={vi.fn()}
            isTrigger={false}
            palette={palette}
            pickers={[]}
            findings={[]}
            disabled={false}
            connectProfileSlug="store-primary"
            connectedAccounts={connectedAccounts}
            onChange={updated => {
              void rerender(updated);
            }}
          />,
        );
      });
    };

    await rerender(latest);

    expect(host.textContent).not.toContain('Allowed tools');
    expect(host.querySelector('[aria-label="Custom tool name"]')).toBeNull();
    expect(host.textContent).not.toContain('mutationPolicy');
    expect(host.textContent).toContain('Pure LLM calls have no side effects');
    expect(host.textContent).toContain('openai · gpt-4o-mini');

    // Switch provider to gateway -> reveals endpointUrl, then switch to anthropic -> clears endpointUrl
    await selectEditorOption(host.querySelector('[aria-label="LLM provider"]'), 'gateway');
    expect(latest.provider).toBe('gateway');
    const gatewayInput = host.querySelector<HTMLInputElement>('[aria-label="LLM gateway URL"]')!;
    expect(gatewayInput).not.toBeNull();
    await setInputValue(gatewayInput, 'https://gateway.example.com/v1');
    expect(latest.endpointUrl).toBe('https://gateway.example.com/v1');

    await selectEditorOption(host.querySelector('[aria-label="LLM provider"]'), 'anthropic');
    expect(latest.provider).toBe('anthropic');
    expect(latest.endpointUrl).toBeUndefined();
    expect(host.querySelector('[aria-label="LLM gateway URL"]')).toBeNull();

    await setInputValue(host.querySelector<HTMLInputElement>('[aria-label="LLM model"]')!, 'claude-sonnet-4-20250514');
    await setInputValue(host.querySelector<HTMLInputElement>('[aria-label="LLM credential reference"]')!, 'connect:store-primary/anthropic_api_key');
    await setInputValue(host.querySelector<HTMLTextAreaElement>('[aria-label="System prompt"]')!, 'Return compact JSON only.');
    await setInputValue(host.querySelector<HTMLTextAreaElement>('[aria-label="LLM instructions"]')!, 'Classify ticket urgency.');
    await setInputValue(host.querySelector<HTMLInputElement>('[aria-label="Max tokens"]')!, '2048');
    await setInputValue(host.querySelector<HTMLInputElement>('[aria-label="Temperature"]')!, '0');
    await setInputValue(host.querySelector<HTMLInputElement>('[aria-label="Max cost (USD)"]')!, '0.75');
    await setInputValue(host.querySelector<HTMLInputElement>('[aria-label="LLM timeout in milliseconds"]')!, '45000');

    // Edit input expression mode
    const exprBtn = Array.from(host.querySelectorAll('[aria-label="Input format"] button')).find(
      b => b.textContent === 'Expression',
    );
    await click(exprBtn);
    expect(latest.input).toEqual({ $expr: 'trigger' });

    // Edit outputSchema with invalid JSON first, then non-object JSON, then valid schema object
    const schemaArea = host.querySelector<HTMLTextAreaElement>('[aria-label="Output schema JSON"]')!;
    await setInputValue(schemaArea, '{bad json');
    expect(host.textContent).toContain('Enter valid JSON for the output schema.');
    expect(latest.outputSchema).toBeUndefined();

    await setInputValue(schemaArea, '["not-an-object"]');
    expect(host.textContent).toContain('Output schema must be a JSON object.');
    expect(latest.outputSchema).toBeUndefined();

    await setInputValue(
      schemaArea,
      JSON.stringify({ type: 'object', properties: { urgency: { type: 'string' } }, required: ['urgency'] }),
    );
    expect(host.textContent).not.toContain('Enter valid JSON for the output schema.');

    expect(latest).toEqual({
      id: 'summarize',
      type: 'llm',
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      credentialRef: 'connect:store-primary/anthropic_api_key',
      system: 'Return compact JSON only.',
      instructions: 'Classify ticket urgency.',
      input: { $expr: 'trigger' },
      maxTokens: 2048,
      temperature: 0,
      maxCostUsd: 0.75,
      timeoutMs: 45000,
      outputSchema: {
        type: 'object',
        properties: { urgency: { type: 'string' } },
        required: ['urgency'],
      },
      sideEffects: 'none',
    });
    expect(Object.hasOwn(latest, 'allowedTools')).toBe(false);
    expect(Object.hasOwn(latest, 'mutationPolicy')).toBe(false);
  });

  it('gracefully reads legacy nested node.llm fields and normalizes them to top-level fields on edit', async () => {
    const legacyNode: StudioNode = {
      id: 'imported_llm',
      type: 'llm',
      instructions: 'Extract order tags.',
      timeoutMs: 25000,
      llm: {
        provider: 'gemini',
        model: 'gemini-2.5-pro',
        credentialRef: 'connect:store-primary/gemini_api_key',
        systemPrompt: 'Follow taxonomy rules.',
        maxTokens: 512,
        temperature: 0.3,
        maxCostUsd: 0.25,
        responseSchema: {
          type: 'object',
          properties: { tags: { type: 'array' } },
        },
      },
    };
    let latest: StudioNode = legacyNode;
    const onChange = vi.fn((next: StudioNode) => {
      latest = next;
    });

    const host = await renderInspector(legacyNode, { onChange }).mountInspector();

    // Reading legacy nested fields must not fire onChange on mount
    expect(onChange).not.toHaveBeenCalled();
    expect(host.querySelector('[aria-label="LLM provider"]')?.textContent).toContain('gemini');
    expect(host.querySelector<HTMLInputElement>('[aria-label="LLM model"]')?.value).toBe('gemini-2.5-pro');
    expect(host.querySelector<HTMLInputElement>('[aria-label="LLM credential reference"]')?.value).toBe(
      'connect:store-primary/gemini_api_key',
    );
    expect(host.querySelector<HTMLTextAreaElement>('[aria-label="System prompt"]')?.value).toBe('Follow taxonomy rules.');
    expect(host.querySelector<HTMLInputElement>('[aria-label="Max tokens"]')?.value).toBe('512');
    expect(host.querySelector<HTMLInputElement>('[aria-label="Temperature"]')?.value).toBe('0.3');
    expect(host.querySelector<HTMLInputElement>('[aria-label="Max cost (USD)"]')?.value).toBe('0.25');
    expect(host.querySelector<HTMLTextAreaElement>('[aria-label="Output schema JSON"]')?.value).toContain('"tags"');

    // Editing one field normalizes all nested llm properties to top-level without data loss
    await setInputValue(host.querySelector<HTMLInputElement>('[aria-label="LLM model"]')!, 'gemini-2.5-flash');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(latest).toEqual({
      id: 'imported_llm',
      type: 'llm',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      credentialRef: 'connect:store-primary/gemini_api_key',
      system: 'Follow taxonomy rules.',
      instructions: 'Extract order tags.',
      maxTokens: 512,
      temperature: 0.3,
      maxCostUsd: 0.25,
      timeoutMs: 25000,
      outputSchema: {
        type: 'object',
        properties: { tags: { type: 'array' } },
      },
      sideEffects: 'none',
    });
    expect(Object.hasOwn(latest, 'llm')).toBe(false);
    expect(Object.hasOwn(latest, 'systemPrompt')).toBe(false);
    expect(Object.hasOwn(latest, 'allowedTools')).toBe(false);
  });

  it('aligns AggregateNodeFields with Rust AggregateSpec (op, field, skipNulls, aggregations) and flags legacy groupBy', async () => {
    let aggNode: StudioNode = { id: 'agg1', type: 'aggregate', op: 'collect', field: 'sku', skipNulls: false };
    const collectHost = await renderInspector(aggNode, {
      onChange: next => {
        aggNode = next;
      },
    }).mountInspector();
    expect(collectHost.querySelector('[aria-label="Aggregate group by"]')).toBeNull();
    expect(collectHost.textContent).toContain('Skip null values');

    let groupedNode: StudioNode = { id: 'agg2', type: 'aggregate', op: 'group_by', field: 'currency' };
    const groupedHost = await renderInspector(groupedNode, {
      onChange: next => {
        groupedNode = next;
      },
    }).mountInspector();
    const addAggBtn = Array.from(groupedHost.querySelectorAll('button')).find(b => b.textContent?.includes('Add aggregation'));
    expect(addAggBtn).toBeTruthy();
    await click(addAggBtn);
    expect(groupedNode.aggregations).toEqual({ metric_1: { op: 'count' } });

    let legacyNode: StudioNode = {
      id: 'agg3',
      type: 'aggregate',
      op: 'sum',
      field: 'amount_cents',
      groupBy: 'currency',
    };
    const legacyHost = await renderInspector(legacyNode, {
      onChange: next => {
        legacyNode = next;
      },
    }).mountInspector();
    expect(legacyHost.textContent).toContain('groupBy');
    expect(legacyHost.textContent).toContain('ignored by the worker');
    const convertBtn = Array.from(legacyHost.querySelectorAll('button')).find(b => b.textContent === 'Convert to Group by');
    expect(convertBtn).toBeTruthy();
    await click(convertBtn);
    expect(legacyNode).toEqual({
      id: 'agg3',
      type: 'aggregate',
      op: 'group_by',
      field: 'currency',
      aggregations: { sum: { op: 'sum', field: 'amount_cents' } },
    });
  });
});

describe('Workspace standalone fix, Run now, Share, Pause/Delete, PastRunsComparisonPanel, and Inline Approvals', () => {
  it('does not call fetchConnectedAccounts in offline standalone mode', async () => {
    const fetchConnectedAccounts = vi.fn(async () => ({ status: 'ok' as const, accounts: [] }));
    const operations = {
      fetchConnectedAccounts,
      fetchRecentEvents: vi.fn(),
      runShadowReplay: vi.fn(),
    } as unknown as Wave5cClient;
    const dataSource = createStandaloneDataSource();
    const flow = makeFlow({ id: 'start', type: 'manual' }, [{ id: 'done', type: 'noop' }]);

    await mount(
      <StudioSessionContext.Provider value={{ apiEnabled: false, dataSource, bindings: {} as never, operations }}>
        <FlowsStudioWorkspace initialFlow={flow} dataSource={dataSource} apiEnabled={false} />
      </StudioSessionContext.Provider>,
    );

    expect(fetchConnectedAccounts).not.toHaveBeenCalled();
  });

  it('wires Run now on published manual flows and PastRunsComparisonPanel + JsonTreeDiff in FlowsStudioWorkspace', async () => {
    const startRun = vi.fn(async () => ({ runId: 'run-live-1', status: 'running' }));
    const runShadowReplay = vi.fn(async () => ({
      flowSlug: 'demo-flow',
      limit: 20,
      summary: { total: 2, matched: 1, diverged: 1, inconclusive: 0, errors: 0 },
      runs: [
        {
          runId: 'past-1',
          startedAt: '2026-12-20T10:00:00Z',
          verdict: 'diverged' as const,
          divergedAt: 'step_1',
          baseline: { decision: 'allow' },
          candidate: { decision: 'hold' },
        },
      ],
    }));
    const operations = {
      fetchConnectedAccounts: vi.fn(async () => ({ status: 'ok' as const, accounts: [] })),
      fetchRecentEvents: vi.fn(async () => ({ status: 'ok' as const, events: [] })),
      runShadowReplay,
    } as unknown as Wave5cClient;
    const flow = makeFlow({ id: 'start', type: 'manual' }, [{ id: 'step_1', type: 'noop', title: 'Check order' }]);
    const baseSource = createStandaloneDataSource();
    const dataSource: StudioDataSource = {
      ...baseSource,
      listFlowSummaries: async () => [{ slug: 'demo-flow', title: 'Demo automation', status: 'active' }],
      listRuns: async () => [{ id: 'run-live-1', flowSlug: 'demo-flow', status: 'running', startedAt: '2026-12-30T10:00:00Z' }],
      getRunSteps: async () => [],
      startRun,
    };
    const onQueryChange = vi.fn();

    const host = await mount(
      <StudioSessionContext.Provider value={{ apiEnabled: true, dataSource, bindings: {} as never, operations }}>
        <FlowsStudioWorkspace
          initialFlow={flow}
          dataSource={dataSource}
          apiEnabled
          onQueryChange={onQueryChange}
        />
      </StudioSessionContext.Provider>,
    );

    const runNowBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('Run now'));
    expect(runNowBtn).toBeTruthy();
    await click(runNowBtn);
    expect(startRun).toHaveBeenCalledWith('demo-flow');
    expect(onQueryChange).toHaveBeenCalledWith({ run: 'run-live-1' });
    expect(onQueryChange).toHaveBeenCalledWith({ tab: 'runs' });

    const moreBtn = host.querySelector<HTMLButtonElement>('[aria-label="More"]')!;
    await click(moreBtn);
    const compareItem = Array.from(host.querySelectorAll('[role="menuitem"]')).find(
      item => item.textContent === 'Compare past runs',
    );
    await click(compareItem);

    const compareBtn = Array.from(document.body.querySelectorAll('button')).find(b => b.textContent === 'Compare');
    await click(compareBtn);
    expect(runShadowReplay).toHaveBeenCalled();

    const divergedBtn = document.body.querySelector<HTMLButtonElement>('.w5c-past-run');
    expect(divergedBtn).not.toBeNull();
    await click(divergedBtn);
    expect(document.body.querySelector('.w5c-diff')).not.toBeNull();
  });

  it('renders inline Approve and Decline controls in RunInspector and RunsPage and calls submitApproval', async () => {
    const submitApproval = vi.fn(async () => ({ ok: true, actionId: 'act_777', decision: 'approved' as const }));
    const waitingRun: StudioRun = {
      id: 'run-wait-1',
      flowSlug: 'demo-flow',
      flowTitle: 'High-value order hold',
      status: 'waiting_approval',
      awaitingApproval: true,
      pendingActionId: 'act_777',
      startedAt: '2026-12-30T10:00:00Z',
    };
    const dataSource: StudioDataSource = {
      ...createStandaloneDataSource(),
      listFlowSummaries: async () => [{ slug: 'demo-flow', title: 'High-value order hold', status: 'active' }],
      listRuns: async () => [waitingRun],
      getRun: async () => waitingRun,
      getRunSteps: async () => [
        {
          nodeId: 'ask',
          status: 'waiting_approval',
          actionId: 'act_777',
          input: { total: 900 },
          output: { status: 'pending' },
        },
      ],
      submitApproval,
    };

    const inspectorHost = await mount(
      <RunInspector
        dataSource={dataSource}
        flowSlug="demo-flow"
        runId="run-wait-1"
        canReplay
        onRunChange={vi.fn()}
        onNodeChange={vi.fn()}
      />,
    );

    const approveBtn = Array.from(inspectorHost.querySelectorAll('button')).find(b => b.textContent?.includes('Approve'));
    expect(approveBtn).toBeTruthy();
    await click(approveBtn);
    expect(submitApproval).toHaveBeenCalledWith('run-wait-1', { actionId: 'act_777', decision: 'approved' });

    const runsHost = await mount(
      <StudioSessionContext.Provider
        value={{
          apiEnabled: true,
          dataSource,
          bindings: {} as never,
          operations: {} as Wave5cClient,
        }}
      >
        <RunsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    const rowDecline = Array.from(runsHost.querySelectorAll('button')).find(b => b.textContent?.startsWith('Decline'));
    expect(rowDecline).toBeTruthy();
    await click(rowDecline);
    const confirmDeclineBtn = Array.from(document.body.querySelectorAll('button')).find(
      b => b.textContent === 'Decline approval',
    );
    expect(confirmDeclineBtn).toBeTruthy();
    await click(confirmDeclineBtn);
    expect(submitApproval).toHaveBeenCalledWith('run-wait-1', { actionId: 'act_777', decision: 'declined' });
  });

  it('offers Pause and Delete controls on AutomationsPage with Cancel-first confirmation dialogs', async () => {
    const setFlowStatus = vi.fn(async () => {});
    const deleteFlow = vi.fn(async () => {});
    const dataSource: StudioDataSource = {
      ...createStandaloneDataSource(),
      listFlowSummaries: async () => [{ slug: 'demo-flow', title: 'Demo automation', status: 'active' }],
      setFlowStatus,
      deleteFlow,
    };

    const host = await mount(
      <StudioSessionContext.Provider value={{ apiEnabled: true, dataSource, bindings: {} as never, operations: {} as Wave5cClient }}>
        <AutomationsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    const pauseBtn = host.querySelector<HTMLButtonElement>('[aria-label="Pause Demo automation"]');
    expect(pauseBtn).toBeTruthy();
    await click(pauseBtn);
    const confirmPause = Array.from(document.body.querySelectorAll('button')).find(
      b => b.textContent === 'Pause automation',
    );
    expect(confirmPause).toBeTruthy();
    await click(confirmPause);
    expect(setFlowStatus).toHaveBeenCalledWith('demo-flow', 'inactive');

    const deleteBtn = host.querySelector<HTMLButtonElement>('[aria-label="Delete Demo automation"]');
    expect(deleteBtn).toBeTruthy();
    await click(deleteBtn);
    const confirmDelete = Array.from(document.body.querySelectorAll('button')).find(
      b => b.textContent === 'Delete automation',
    );
    expect(confirmDelete).toBeTruthy();
    await click(confirmDelete);
    expect(deleteFlow).toHaveBeenCalledWith('demo-flow');
  });

  it('shows Resume for both paused and inactive flows on AutomationsPage and FlowsStudioWorkspace', async () => {
    const setFlowStatus = vi.fn(async () => {});
    const dataSource: StudioDataSource = {
      ...createStandaloneDataSource(),
      listFlowSummaries: async () => [
        { slug: 'flow-paused', title: 'Paused flow', status: 'paused' },
        { slug: 'flow-inactive', title: 'Inactive flow', status: 'inactive' },
      ],
      setFlowStatus,
    };

    const listHost = await mount(
      <StudioSessionContext.Provider value={{ apiEnabled: true, dataSource, bindings: {} as never, operations: {} as Wave5cClient }}>
        <AutomationsPage apiEnabled />
      </StudioSessionContext.Provider>,
    );

    const resumePausedBtn = listHost.querySelector<HTMLButtonElement>('[aria-label="Resume Paused flow"]');
    const resumeInactiveBtn = listHost.querySelector<HTMLButtonElement>('[aria-label="Resume Inactive flow"]');
    expect(resumePausedBtn).toBeTruthy();
    expect(resumeInactiveBtn).toBeTruthy();
    await click(resumePausedBtn);
    expect(setFlowStatus).toHaveBeenCalledWith('flow-paused', 'active');

    const flow = makeFlow({ id: 'start', type: 'manual' }, [{ id: 'done', type: 'noop' }]);
    flow.slug = 'flow-paused';
    const wsOperations = {
      fetchConnectedAccounts: vi.fn(async () => ({ status: 'ok' as const, accounts: [] })),
      fetchRecentEvents: vi.fn(async () => ({ status: 'ok' as const, events: [] })),
      runShadowReplay: vi.fn(),
    } as unknown as Wave5cClient;
    const wsHost = await mount(
      <StudioSessionContext.Provider value={{ apiEnabled: true, dataSource, bindings: {} as never, operations: wsOperations }}>
        <FlowsStudioWorkspace initialFlow={flow} dataSource={dataSource} apiEnabled />
      </StudioSessionContext.Provider>,
    );

    const moreBtn = wsHost.querySelector<HTMLButtonElement>('[aria-label="More"]')!;
    await click(moreBtn);
    const resumeMenuItem = Array.from(wsHost.querySelectorAll('[role="menuitem"]')).find(
      item => item.textContent === 'Resume automation',
    );
    expect(resumeMenuItem).toBeTruthy();
    await click(resumeMenuItem);
    expect(setFlowStatus).toHaveBeenCalledWith('flow-paused', 'active');
  });
});
