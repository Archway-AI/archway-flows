import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider, type Node, type NodeProps } from '@xyflow/react';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolSchemaPinDescriptor } from '@archwayai/flows-config';
import { DELETE, GET, PATCH, POST, PUT } from '../../app/api/flows/[...path]/route';
import { SettingsPanel } from '../../app/_components/SettingsPanel';
import { CheckPanel } from '../../components/CheckPanel';
import { CopilotPanel } from '../../components/CopilotPanel';
import { classifyFlowStep, describeFlowStep, FlowNodeCard } from '../../components/FlowNodeCard';
import { PlaceholderStepList } from '../../components/ImportFlowModal';
import { buildHostedTriggerUrl } from '../../components/TriggerEndpointShare';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import { flowState, isPausedFlowStatus, matchesFlowStatus, normalizeFlowStatusFilter } from '../automations';
import { DEFAULT_STUDIO_MANIFESTS } from '../capabilities';
import { buildCheckReport, publishBlocked } from '../check-findings';
import {
  buildImportToolDescriptors,
  buildShopifyImportToolDescriptors,
  findMigrationPlaceholderNodes,
  isMigrationPlaceholderNode,
  previewStudioImport,
} from '../import-flow';
import { blankAutomation } from '../new-automation';
import { TRIGGER_CHOICES } from '../../app/_components/NewAutomationDialog';
import {
  buildNodePalette,
  buildPaletteTaxonomy,
  classifyPaletteItem,
  createNodeFromPaletteItem,
} from '../palette';
import { buildPickerQueryFlow, extractPickerOptions } from '../picker-options';
import { isSingleTenantLoopbackProxyAllowed } from '../public-proxy';
import { createPublicHandler } from '../public-route-handler';
import { shouldShowRunMode } from '../run-mode';
import { readStudioRuntimeConfig } from '../runtime-config';
import { createStandaloneDataSource } from '../standalone-catalog';
import { computeUpstreamPaths } from '../upstream-schema';
import { validateStudioFlow } from '../validation';
import { buildPreviewContext } from '../wasm-preview';
import type { StudioFlow } from '../types';

const flowsConfigSpies = vi.hoisted(() => ({
  importN8nWorkflowCalls: [] as Array<{ rawWorkflow: unknown; options: Record<string, unknown> | undefined }>,
}));

vi.mock('@archwayai/flows-config', async importOriginal => {
  const actual = await importOriginal<typeof import('@archwayai/flows-config')>();
  return {
    ...actual,
    importN8nWorkflow: (rawWorkflow: unknown, options?: Parameters<typeof actual.importN8nWorkflow>[1]) => {
      flowsConfigSpies.importN8nWorkflowCalls.push({
        rawWorkflow,
        options: options as Record<string, unknown> | undefined,
      });
      return actual.importN8nWorkflow(rawWorkflow, options);
    },
  };
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/settings',
  useSearchParams: () => new URLSearchParams(),
}));

const ENV_KEYS = [
  'NODE_ENV',
  'ARCHWAY_FLOWS_API_URL',
  'ARCHWAY_FLOWS_PUBLIC_URL',
  'FLOWS_API_PUBLIC_URL',
  'NEXT_PUBLIC_FLOWS_API_URL',
  'ARCHWAY_FLOWS_TOKEN',
  'ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY',
  'ARCHWAY_FLOWS_TRUSTED_PROXIES',
  'ARCHWAY_FLOWS_PROXY_SECRET',
  'ARCHWAY_CONSOLE_URL',
] as const;

const envMap = process.env as Record<string, string | undefined>;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
for (const key of ENV_KEYS) savedEnv[key] = envMap[key];

afterEach(() => {
  flowsConfigSpies.importN8nWorkflowCalls.length = 0;
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete envMap[key];
    else envMap[key] = savedEnv[key];
  }
});

describe('Studio API proxy expanded allowlist', () => {
  function setupProxyEnv() {
    process.env.ARCHWAY_FLOWS_API_URL = 'http://127.0.0.1:4101';
    process.env.ARCHWAY_FLOWS_TOKEN = 'dev-token';
    process.env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY = '1';
    delete process.env.ARCHWAY_CONSOLE_URL;
  }

  function makeReq(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = {
      origin: 'http://127.0.0.1:4102',
      host: '127.0.0.1:4102',
    };
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      headers['content-type'] = 'application/json';
    }
    return new NextRequest(`http://127.0.0.1:4102/api/flows/${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  it('forwards new workflow lifecycle, trigger token, human-input, connector, recipe, audit, quota, and bulk run routes', async () => {
    setupProxyEnv();
    const forwarded: Array<{ method: string; path: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      forwarded.push({ method: init?.method ?? 'GET', path: url.pathname });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const cases: Array<[string, string, (req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) => Promise<Response>, unknown?]> = [
      ['POST', 'v1/flows/my-flow/runs', POST, {}],
      ['PATCH', 'v1/flows/my-flow', PATCH, { status: 'inactive' }],
      ['DELETE', 'v1/flows/my-flow', DELETE],
      ['POST', 'v1/flows/my-flow/webhook-token', POST, {}],
      ['POST', 'v1/flows/my-flow/form-token', POST, {}],
      ['POST', 'v1/flows/my-flow/chat-token', POST, {}],
      ['POST', 'v1/flows/my-flow/email-token', POST, {}],
      ['POST', 'v1/runs/run-1/human-input', POST, { kind: 'approval', actionId: 'act-1', decision: 'approved' }],
      ['POST', 'v1/runs/run-1/human-input-token', POST, {}],
      ['GET', 'v1/flows/my-flow/vendor-webhooks', GET],
      ['POST', 'v1/flows/my-flow/vendor-webhooks', POST, {}],
      ['POST', 'v1/flows/my-flow/vendor-webhooks/reconcile', POST, {}],
      ['GET', 'v1/connectors', GET],
      ['GET', 'v1/recipes/shopify', GET],
      ['POST', 'v1/recipes/shopify', POST, {}],
      ['POST', 'v1/recipes/shopify/vip-tag/install', POST, {}],
      ['GET', 'v1/audit/export', GET],
      ['GET', 'v1/quotas', GET],
      ['PUT', 'v1/quotas', PUT, { maxRunsPerDay: 500 }],
      ['POST', 'v1/runs/bulk-retry', POST, { runIds: ['run-1'] }],
      ['POST', 'v1/runs/bulk-cancel', POST, { runIds: ['run-1'] }],
    ];

    for (const [method, route, handler, body] of cases) {
      const response = await handler(makeReq(method, route, body), {
        params: Promise.resolve({ path: route.split('/') }),
      });
      expect(response.status, `${method} ${route}`).toBe(200);
    }

    expect(forwarded).toHaveLength(cases.length);
  });

  it('continues blocking forbidden routes including DELETE /v1/flows/overlaps and internal routes', async () => {
    setupProxyEnv();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const blocked: Array<[string, string, (req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) => Promise<Response>, unknown?]> = [
      ['DELETE', 'v1/flows/overlaps', DELETE],
      ['PATCH', 'v1/flows/overlaps', PATCH, { status: 'inactive' }],
      ['POST', 'v1/agent-ops', POST, {}],
      ['POST', 'v1/runs/backfill', POST, {}],
      ['GET', 'internal/orgs/1/quotas', GET],
    ];

    for (const [method, route, handler, body] of blocked) {
      const response = await handler(makeReq(method, route, body), {
        params: Promise.resolve({ path: route.split('/') }),
      });
      expect(response.status, `${method} ${route}`).toBe(403);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('FlowsApiClient and standalone lifecycle methods', () => {
  it('sends correct HTTP requests for startRun, setFlowStatus, deleteFlow, mintTriggerEndpoint, and submitApproval', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method: init?.method ?? 'GET', body });
      if (url.endsWith('/runs')) {
        return new Response(JSON.stringify({ run_id: 'run-42', status: 'running' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/webhook-token')) {
        return new Response(
          JSON.stringify({
            ok: true,
            token: 'tok-abc',
            subscription_id: 'sub-1',
            flow_slug: 'my-flow',
            ingress_path: '/v1/ingress/webhook/tok-abc',
            signature_header: 'x-archway-signature',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, status: 'inactive' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const client = new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetchImpl });
    const dataSource = createApiDataSource(client);

    const started = await dataSource.startRun!('my-flow', { test: true });
    expect(started).toEqual({ runId: 'run-42', status: 'running' });

    await dataSource.setFlowStatus!('my-flow', 'inactive');
    await dataSource.deleteFlow!('my-flow');

    const endpoint = await dataSource.mintTriggerEndpoint!('my-flow', 'webhook', {
      webhookSecretRef: 'connect:default/hook_secret',
    });
    expect(endpoint.token).toBe('tok-abc');
    expect(endpoint.ingressPath).toBe('/v1/ingress/webhook/tok-abc');
    expect(endpoint.signatureHeader).toBe('x-archway-signature');

    await dataSource.submitApproval!('run-42', {
      actionId: 'act-9',
      decision: 'declined',
      reason: 'Flagged order',
    });

    await dataSource.submitApproval!('run-42', {
      actionId: 'act-10',
      decision: 'approved',
    });

    expect(calls).toEqual([
      { url: '/api/flows/v1/flows/my-flow/runs', method: 'POST', body: { payload: { test: true } } },
      { url: '/api/flows/v1/flows/my-flow', method: 'PATCH', body: { status: 'inactive' } },
      { url: '/api/flows/v1/flows/my-flow', method: 'DELETE', body: undefined },
      {
        url: '/api/flows/v1/flows/my-flow/webhook-token',
        method: 'POST',
        body: { webhook_secret_ref: 'connect:default/hook_secret' },
      },
      {
        url: '/api/flows/v1/runs/run-42/human-input',
        method: 'POST',
        body: { kind: 'approval', actionId: 'act-9', decision: 'declined', reason: 'Flagged order' },
      },
      {
        url: '/api/flows/v1/runs/run-42/human-input',
        method: 'POST',
        body: { kind: 'approval', actionId: 'act-10', decision: 'approved' },
      },
    ]);
  });

  it('supports both paused and inactive flow statuses across helpers and standalone mode', async () => {
    expect(isPausedFlowStatus('inactive')).toBe(true);
    expect(isPausedFlowStatus('paused')).toBe(true);
    expect(isPausedFlowStatus('active')).toBe(false);
    expect(isPausedFlowStatus('draft')).toBe(false);

    expect(flowState('inactive')).toEqual({ value: 'inactive', label: 'Paused', tone: 'neutral' });
    expect(flowState('paused')).toEqual({ value: 'inactive', label: 'Paused', tone: 'neutral' });

    expect(normalizeFlowStatusFilter('paused')).toBe('inactive');
    expect(matchesFlowStatus('paused', 'inactive')).toBe(true);
    expect(matchesFlowStatus('inactive', 'paused')).toBe(true);
    expect(matchesFlowStatus('active', 'inactive')).toBe(false);

    const source = createStandaloneDataSource();
    const initial = await source.listFlowSummaries();
    const target = initial[0]!;
    await source.setFlowStatus!(target.slug, 'paused');
    expect((await source.listFlowSummaries()).find(item => item.slug === target.slug)?.status).toBe('inactive');
  });

  it('does not prepend Studio origin to webhook/email ingress paths and uses public API URL when configured', () => {
    const studioOrigin = 'http://127.0.0.1:4102';
    const webhook = {
      kind: 'webhook' as const,
      token: 'flw_tok123',
      ingressPath: '/v1/ingress/webhooks/flw_tok123',
    };
    const email = {
      kind: 'email' as const,
      token: 'fle_tok456',
      ingressPath: '/v1/ingress/email/fle_tok456',
    };
    const form = {
      kind: 'form' as const,
      token: 'flf_tok789',
      ingressPath: '/v1/ingress/forms/flf_tok789',
    };
    const chat = {
      kind: 'chat' as const,
      token: 'flc_tok000',
      ingressPath: '/v1/ingress/chat/flc_tok000',
    };

    expect(buildHostedTriggerUrl(webhook, studioOrigin)).toBe('/v1/ingress/webhooks/flw_tok123');
    expect(buildHostedTriggerUrl(email, studioOrigin)).toBe('/v1/ingress/email/fle_tok456');
    expect(buildHostedTriggerUrl(webhook, studioOrigin, 'https://api.flows.example.com/')).toBe(
      'https://api.flows.example.com/v1/ingress/webhooks/flw_tok123',
    );
    expect(buildHostedTriggerUrl(email, studioOrigin, 'http://127.0.0.1:4101')).toBe(
      'http://127.0.0.1:4101/v1/ingress/email/fle_tok456',
    );
    expect(buildHostedTriggerUrl(webhook, studioOrigin, 'javascript:alert(1)')).toBe('/v1/ingress/webhooks/flw_tok123');
    expect(buildHostedTriggerUrl(form, studioOrigin, 'https://api.flows.example.com')).toBe(
      'http://127.0.0.1:4102/forms/flf_tok789',
    );
    expect(buildHostedTriggerUrl(chat, studioOrigin, 'https://api.flows.example.com')).toBe(
      'http://127.0.0.1:4102/chat/flc_tok000',
    );

    envMap.ARCHWAY_FLOWS_API_URL = 'http://flows-api:4101';
    delete envMap.ARCHWAY_FLOWS_PUBLIC_URL;
    delete envMap.FLOWS_API_PUBLIC_URL;
    delete envMap.NEXT_PUBLIC_FLOWS_API_URL;
    expect(readStudioRuntimeConfig().apiPublicUrl).toBeUndefined();

    envMap.ARCHWAY_FLOWS_PUBLIC_URL = 'https://api.flows.example.com';
    expect(readStudioRuntimeConfig().apiPublicUrl).toBe('https://api.flows.example.com');
  });

  it('supports pausing, resuming, and deleting flows in standalone catalog mode', async () => {
    const source = createStandaloneDataSource();
    const initial = await source.listFlowSummaries();
    const target = initial[0]!;
    await source.setFlowStatus!(target.slug, 'inactive');
    const paused = (await source.listFlowSummaries()).find(item => item.slug === target.slug);
    expect(paused?.status).toBe('inactive');

    await source.setFlowStatus!(target.slug, 'active');
    const resumed = (await source.listFlowSummaries()).find(item => item.slug === target.slug);
    expect(resumed?.status).toBe('active');

    await source.deleteFlow!(target.slug);
    const afterDelete = await source.listFlowSummaries();
    expect(afterDelete.some(item => item.slug === target.slug)).toBe(false);
  });
});

describe('Loopback public route forwarding in production single-tenant mode', () => {
  it('allows loopback hosts when ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY=1 and blocks non-loopback production hosts', async () => {
    envMap.NODE_ENV = 'production';
    envMap.ARCHWAY_FLOWS_API_URL = 'http://127.0.0.1:4101';
    envMap.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY = '1';
    delete envMap.ARCHWAY_FLOWS_TRUSTED_PROXIES;
    delete envMap.ARCHWAY_FLOWS_PROXY_SECRET;

    expect(
      isSingleTenantLoopbackProxyAllowed(
        new Headers({ host: '127.0.0.1:4102' }),
        { kind: 'unset' },
        { kind: 'unset' },
        envMap,
      ),
    ).toBe(true);
    expect(
      isSingleTenantLoopbackProxyAllowed(
        new Headers({ host: 'localhost:4102' }),
        { kind: 'unset' },
        { kind: 'unset' },
        envMap,
      ),
    ).toBe(true);
    expect(
      isSingleTenantLoopbackProxyAllowed(
        new Headers({ host: 'flows.example.com' }),
        { kind: 'unset' },
        { kind: 'unset' },
        envMap,
      ),
    ).toBe(false);
    expect(
      isSingleTenantLoopbackProxyAllowed(
        new Headers({ host: '127.0.0.1:4102', 'x-forwarded-host': 'flows.example.com' }),
        { kind: 'unset' },
        { kind: 'unset' },
        envMap,
      ),
    ).toBe(false);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          kind: 'form',
          authMode: 'public_signed',
          active: true,
          title: 'Intake form',
          submitLabel: 'Send',
          fields: [{ name: 'email', label: 'Email', type: 'email', required: true }],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
    );

    const handler = createPublicHandler({ env: process.env });
    const validToken = 'a'.repeat(32);

    const loopbackReq = new NextRequest(`http://127.0.0.1:4102/api/public/forms/${validToken}`, {
      headers: { host: '127.0.0.1:4102' },
    });
    const loopbackRes = await handler(loopbackReq, {
      params: Promise.resolve({ kind: 'forms', token: validToken }),
    });
    expect(loopbackRes.status).toBe(200);

    const remoteReq = new NextRequest(`https://flows.example.com/api/public/forms/${validToken}`, {
      headers: { host: 'flows.example.com' },
    });
    const remoteRes = await handler(remoteReq, {
      params: Promise.resolve({ kind: 'forms', token: validToken }),
    });
    expect(remoteRes.status).toBe(503);
  });
});

describe('Extension picker options, Shopify import descriptors, palette, SettingsPanel, and CopilotPanel', () => {
  it('extracts picker choices from structured query outputs and filters dry-run stubs', () => {
    expect(
      extractPickerOptions(
        { items: [{ id: 'loc_1', name: 'NYC Warehouse' }, { id: 'loc_2', name: 'LA Depot' }] },
        'items[].name',
        'items[].id',
      ),
    ).toEqual([
      { label: 'NYC Warehouse', value: 'loc_1' },
      { label: 'LA Depot', value: 'loc_2' },
    ]);

    expect(extractPickerOptions({ dryRun: true, simulated: true }, 'name', 'id')).toEqual([]);

    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'picker-test',
      title: 'Picker test',
      tenant: { connectProfileSlug: 'store-a' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [],
      edges: [],
    };
    const manifestWithPicker = DEFAULT_STUDIO_MANIFESTS.find(m => m.pickers.length > 0 && m.queries.length > 0);
    if (manifestWithPicker) {
      const picker = manifestWithPicker.pickers[0]!;
      const query = manifestWithPicker.queries.find(q => q.id === picker.queryId);
      if (query) {
        const built = buildPickerQueryFlow(flow, picker, [manifestWithPicker], [
          {
            name: query.connectToolName ?? query.toolOrOperation,
            title: query.title,
            description: query.title,
            schemaHash: 'a'.repeat(64),
            inputSchema: { type: 'object', properties: {} },
          },
        ]);
        expect(built?.nodeId).toBe('picker_query');
        expect(built?.definition.tenant?.connectProfileSlug).toBe('store-a');
      }
    }
  });

  it('merges bundled and live Connect tool descriptors for Shopify Flow imports instead of emitting noop placeholders', () => {
    const descriptors = buildShopifyImportToolDescriptors();
    expect(descriptors.length).toBeGreaterThan(20);
    expect(descriptors.some(tool => tool.name === 'shopify_add_order_tag')).toBe(true);

    const shopifyExport = JSON.stringify({
      name: 'Tag VIP Orders',
      steps: [
        { id: 'start', type: 'trigger', trigger: 'order_created' },
        {
          id: 'step_tag',
          type: 'action',
          action: 'add_order_tags',
          title: 'Add order tags',
          parameters: { orderId: '{{order.id}}', tags: ['vip'] },
        },
      ],
    });

    const preview = previewStudioImport({
      tab: 'shopify',
      rawText: shopifyExport,
    });

    expect(preview.ok).toBe(true);
    if (preview.ok && preview.kind === 'flow' && preview.definition) {
      const tagStep = preview.definition.nodes.find(node => node.tool === 'shopify_add_order_tag');
      expect(tagStep).toBeDefined();
      expect(tagStep?.type).toBe('connect_tool');
      expect(typeof tagStep?.schemaHash).toBe('string');
      expect(String(tagStep?.schemaHash).length).toBeGreaterThan(10);
    }
  });

  it('exposes email trigger, standalone llm call, and agent_loop in palette and NewAutomationDialog trigger choices', () => {
    const palette = buildNodePalette(DEFAULT_STUDIO_MANIFESTS, []);
    expect(palette.some(item => item.type === 'email' && item.category === 'Triggers')).toBe(true);
    expect(palette.some(item => item.type === 'agent_loop')).toBe(true);
    expect(TRIGGER_CHOICES.some(choice => choice.value === 'email')).toBe(true);
    const emailFlow = blankAutomation('Inbound email triage', 'inbound-email-triage', 'email');
    expect(emailFlow.trigger.type).toBe('email');
    expect(emailFlow.trigger.includeAttachments).toBe(true);

    const llmIdx = palette.findIndex(item => item.type === 'llm' && item.category === 'AI & compute');
    const agentIdx = palette.findIndex(item => item.type === 'agent' && item.category === 'AI & compute');
    const agentLoopIdx = palette.findIndex(item => item.type === 'agent_loop' && item.category === 'AI & compute');
    expect(llmIdx).toBeGreaterThanOrEqual(0);
    expect(llmIdx).toBeLessThan(agentIdx);
    expect(agentIdx).toBeLessThan(agentLoopIdx);

    const llmItem = palette[llmIdx]!;
    expect(llmItem.title).toBe('LLM call');
    expect(classifyPaletteItem(llmItem)).toBe('ai');
    const aiCategory = buildPaletteTaxonomy(palette).find(cat => cat.id === 'ai')!;
    expect(aiCategory.items.map(item => item.type)).toEqual(['llm', 'agent', 'agent_loop']);

    const created = createNodeFromPaletteItem(llmItem, 'summarize');
    expect(created).toEqual({
      id: 'summarize',
      type: 'llm',
      provider: 'openai',
      model: 'gpt-4o-mini',
      instructions: 'Summarize the incoming event and return structured JSON.',
      maxTokens: 1024,
      temperature: 0.2,
      sideEffects: 'none',
    });
    expect(Object.hasOwn(created, 'allowedTools')).toBe(false);
    expect(Object.hasOwn(created, 'mutationPolicy')).toBe(false);
    expect(shouldShowRunMode(created)).toBe(true);
  });

  it('renders FlowNodeCard cleanly for standalone llm nodes with top-level and nested provider/model summary', () => {
    type CardData = Record<string, unknown> & { definition: Record<string, unknown>; kind: string; ports: string[] };
    const renderLlmCard = (definition: Record<string, unknown>) => {
      const props = {
        id: String(definition.id),
        data: { definition, kind: 'node', ports: ['out'], isTerminal: false },
        selected: false,
      } as unknown as NodeProps<Node<CardData>>;
      return renderToStaticMarkup(
        <ReactFlowProvider>
          <FlowNodeCard {...props} />
        </ReactFlowProvider>,
      );
    };

    const topLevelDef = {
      id: 'summarize',
      type: 'llm',
      provider: 'openai',
      model: 'gpt-4o-mini',
      sideEffects: 'none',
    };
    expect(classifyFlowStep('node', topLevelDef)).toEqual({
      shape: 'action',
      subtitle: 'openai · gpt-4o-mini',
    });
    expect(describeFlowStep('node', topLevelDef)).toEqual({
      title: 'LLM call',
      subtitle: 'openai · gpt-4o-mini',
    });
    const topHtml = renderLlmCard(topLevelDef);
    expect(topHtml).toContain('data-step-shape="action"');
    expect(topHtml).toContain('lucide-sparkles');
    expect(topHtml).toContain('<div class="studio-step-title">LLM call</div>');
    expect(topHtml).toContain('<div class="studio-step-subtitle">openai · gpt-4o-mini</div>');

    const nestedDef = {
      id: 'classify',
      type: 'llm',
      title: 'Classify ticket',
      llm: { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
    };
    expect(describeFlowStep('node', nestedDef)).toEqual({
      title: 'Classify ticket',
      subtitle: 'anthropic · claude-sonnet-4-20250514',
    });
    const nestedHtml = renderLlmCard(nestedDef);
    expect(nestedHtml).toContain('<div class="studio-step-title">Classify ticket</div>');
    expect(nestedHtml).toContain('<div class="studio-step-subtitle">anthropic · claude-sonnet-4-20250514</div>');

    expect(describeFlowStep('node', { id: 'bare', type: 'llm' })).toEqual({
      title: 'LLM call',
      subtitle: 'LLM call',
    });
    expect(describeFlowStep('node', { id: 'only_model', type: 'llm', model: 'gpt-4o' }).subtitle).toBe('LLM · gpt-4o');
    expect(describeFlowStep('node', { id: 'only_provider', type: 'llm', provider: 'gemini' }).subtitle).toBe('LLM · gemini');

    const flowWithLlm: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'llm-schema-test',
      title: 'LLM schema test',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        {
          id: 'classify',
          type: 'llm',
          provider: 'openai',
          model: 'gpt-4o-mini',
          outputSchema: {
            type: 'object',
            properties: {
              sentiment: { type: 'string' },
              confidence: { type: 'number' },
            },
          },
        },
        { id: 'done', type: 'noop' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'classify' },
        { from: 'classify', port: 'out', to: 'done' },
      ],
    };
    const upstreamPaths = computeUpstreamPaths(flowWithLlm, 'done', DEFAULT_STUDIO_MANIFESTS, [], []);
    expect(upstreamPaths.some(entry => entry.path === 'steps.classify.output.sentiment')).toBe(true);
    expect(upstreamPaths.some(entry => entry.path === 'steps.classify.output.confidence')).toBe(true);
    const preview = buildPreviewContext(flowWithLlm, 'done', DEFAULT_STUDIO_MANIFESTS, [], []);
    expect((preview.context.steps as Record<string, { output?: Record<string, unknown> }>).classify?.output).toEqual({
      sentiment: 'sample',
      confidence: 1,
    });
  });

  it('shows Self-hosted workspace in SettingsPanel when API is enabled without Console and hides empty Action Ledger card', () => {
    const selfHostedHtml = renderToStaticMarkup(<SettingsPanel apiEnabled />);
    expect(selfHostedHtml).toContain('Self-hosted workspace');
    expect(selfHostedHtml).not.toContain('>Local catalog<');

    const localHtml = renderToStaticMarkup(<SettingsPanel apiEnabled={false} />);
    expect(localHtml).toContain('Local catalog');

    const servicesWithoutLedger = renderToStaticMarkup(<SettingsPanel services apiEnabled={false} />);
    expect(servicesWithoutLedger).not.toContain('Action Ledger');

    const servicesWithLedger = renderToStaticMarkup(
      <SettingsPanel services apiEnabled={false} actionLedgerUrl="https://ledger.example.test" />,
    );
    expect(servicesWithLedger).toContain('Open Action Ledger');
  });

  it('renders CopilotPanel cleanly without crashing in SSR', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'demo',
      title: 'Demo',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [],
      edges: [],
    };
    const html = renderToStaticMarkup(
      <CopilotPanel
        flow={flow}
        flowFingerprint="sha"
        dataSource={createStandaloneDataSource()}
        editable
        canAuthor
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(html).toContain('Describe the automation');
  });

  it('passes combined bundled and live toolDescriptors into importN8nWorkflow on Studio n8n imports', () => {
    const bundledMap = buildImportToolDescriptors();
    expect(Object.keys(bundledMap).length).toBeGreaterThan(20);
    expect(bundledMap.slack_post_message?.name).toBe('slack_post_message');
    expect(bundledMap.slack_post_message?.schemaHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(bundledMap.shopify_add_order_tag?.name).toBe('shopify_add_order_tag');
    expect(bundledMap.stripe_create_refund?.nonIdempotent).toBe(true);

    const n8nExport = JSON.stringify({
      name: 'Order Alert',
      nodes: [
        { id: '1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
        {
          id: '2',
          name: 'Notify Slack',
          type: 'n8n-nodes-base.slack',
          typeVersion: 2,
          position: [260, 0],
          parameters: { resource: 'message', operation: 'post', channel: '#ops', text: 'Order placed' },
        },
      ],
      connections: { Start: { main: [[{ node: 'Notify Slack', type: 'main', index: 0 }]] } },
    });

    const bundledPreview = previewStudioImport({
      tab: 'n8n',
      rawText: n8nExport,
      slug: 'order-alert',
    });
    expect(bundledPreview.kind).toBe('flow');
    expect(bundledPreview.ok).toBe(true);
    expect(flowsConfigSpies.importN8nWorkflowCalls).toHaveLength(1);

    const firstOptions = flowsConfigSpies.importN8nWorkflowCalls[0]!.options;
    expect(firstOptions?.slug).toBe('order-alert');
    const passedBundled = firstOptions?.toolDescriptors as Record<string, ToolSchemaPinDescriptor> | undefined;
    expect(passedBundled).toBeDefined();
    expect(Array.isArray(passedBundled)).toBe(false);
    expect(Object.hasOwn(passedBundled!, 'slack_post_message')).toBe(true);
    expect(Object.hasOwn(passedBundled!, 'shopify_get_order')).toBe(true);
    expect(Object.hasOwn(passedBundled!, 'resend_send_email')).toBe(true);
    expect(passedBundled!.slack_post_message!.schemaHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(passedBundled!.slack_post_message!.inputSchema).toBeTypeOf('object');

    const liveOverrideHash = `sha256:${'f'.repeat(64)}`;
    const liveCustomHash = `sha256:${'1'.repeat(64)}`;
    const livePreview = previewStudioImport({
      tab: 'n8n',
      rawText: n8nExport,
      toolDescriptors: [
        {
          name: 'slack_post_message',
          description: 'Live Slack post override',
          schemaHash: liveOverrideHash,
          inputSchema: { type: 'object', properties: { channel: { type: 'string' }, text: { type: 'string' } }, required: ['channel', 'text'] },
          annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
        },
        {
          name: 'acme_sync_erp',
          description: 'Live custom ERP sync',
          schemaHash: liveCustomHash,
          inputSchema: { type: 'object', properties: { orderId: { type: 'string' } } },
          annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
        },
        {
          name: '__proto__',
          description: 'Should be ignored',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    });
    expect(livePreview.kind).toBe('flow');
    expect(livePreview.ok).toBe(true);
    expect(flowsConfigSpies.importN8nWorkflowCalls).toHaveLength(2);

    const passedMerged = flowsConfigSpies.importN8nWorkflowCalls[1]!.options?.toolDescriptors as
      | Record<string, ToolSchemaPinDescriptor>
      | undefined;
    expect(passedMerged).toBeDefined();
    expect(passedMerged!.slack_post_message?.schemaHash).toBe(liveOverrideHash);
    expect(passedMerged!.acme_sync_erp?.schemaHash).toBe(liveCustomHash);
    expect(passedMerged!.acme_sync_erp?.readOnly).toBe(true);
    expect(Object.hasOwn(passedMerged!, 'shopify_add_order_tag')).toBe(true);
    expect(Object.hasOwn(passedMerged!, '__proto__')).toBe(false);
  });

  it('surfaces unresolved migrationPlaceholder and placeholder nodes as blocking activation across Studio checks, UI, and publish', async () => {
    expect(isMigrationPlaceholderNode({ id: 'a', type: 'noop', config: { migrationPlaceholder: true } })).toBe(true);
    expect(isMigrationPlaceholderNode({ id: 'b', type: 'noop', config: { placeholder: true } })).toBe(true);
    expect(isMigrationPlaceholderNode({ id: 'c', type: 'noop', migrationPlaceholder: true })).toBe(true);
    expect(isMigrationPlaceholderNode({ id: 'd', type: 'noop', placeholder: true })).toBe(true);
    expect(isMigrationPlaceholderNode({ id: 'done', type: 'noop', title: 'Done' })).toBe(false);

    const flowWithPlaceholders: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'unfinished-migration',
      title: 'Unfinished migration',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        {
          id: 'notify_legacy',
          type: 'noop',
          title: 'Notify Legacy CRM',
          config: { migrationPlaceholder: true, suggestedConnectTool: 'hubspot_upsert_contact' },
        },
        {
          id: 'each_item',
          type: 'for_each',
          title: 'Each item',
          items: { $expr: 'trigger.items' },
          body: {
            nodes: [
              { id: 'inner_stub', type: 'noop', title: 'Inner legacy step', placeholder: true },
            ],
            edges: [],
          },
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'notify_legacy' },
        { from: 'notify_legacy', port: 'out', to: 'each_item' },
      ],
    };

    const located = findMigrationPlaceholderNodes(flowWithPlaceholders);
    expect(located.map(item => ({ nodeId: item.nodeId, ownerId: item.ownerId, path: item.path }))).toEqual([
      { nodeId: 'notify_legacy', ownerId: 'notify_legacy', path: '$.nodes.0' },
      { nodeId: 'inner_stub', ownerId: 'each_item', path: '$.nodes.1.body.nodes.0' },
    ]);

    const validation = validateStudioFlow(flowWithPlaceholders);
    expect(validation.ok).toBe(false);
    const placeholderFindings = validation.findings.filter(f => f.rule === 'MIGRATION_PLACEHOLDER_UNRESOLVED');
    expect(placeholderFindings).toHaveLength(2);
    expect(placeholderFindings[0]?.severity).toBe('error');
    expect(placeholderFindings[0]?.message).toContain('hubspot_upsert_contact');
    expect(validation.findingsByNode.get('notify_legacy')?.some(f => f.rule === 'MIGRATION_PLACEHOLDER_UNRESOLVED')).toBe(true);
    expect(validation.findingsByNode.get('each_item')?.some(f => f.rule === 'MIGRATION_PLACEHOLDER_UNRESOLVED')).toBe(true);

    const checkReport = buildCheckReport({ flow: flowWithPlaceholders, validation });
    expect(publishBlocked(checkReport)).toBe(true);
    const mustFixPlaceholders = checkReport.mustFix.filter(f => f.code === 'MIGRATION_PLACEHOLDER_UNRESOLVED');
    expect(mustFixPlaceholders).toHaveLength(2);
    expect(mustFixPlaceholders.map(f => ({ nodeId: f.nodeId, innerNodeId: f.innerNodeId }))).toEqual([
      { nodeId: 'notify_legacy', innerNodeId: undefined },
      { nodeId: 'each_item', innerNodeId: 'inner_stub' },
    ]);

    // Even when Check receives a raw validation result without MIGRATION_PLACEHOLDER_UNRESOLVED, it still blocks publish.
    const rawReport = buildCheckReport({
      flow: flowWithPlaceholders,
      validation: { ok: true, errorCount: 0, warningCount: 0, findings: [], findingsByNode: new Map(), globalFindings: [] },
    });
    expect(publishBlocked(rawReport)).toBe(true);
    expect(rawReport.mustFix.filter(f => f.code === 'MIGRATION_PLACEHOLDER_UNRESOLVED')).toHaveLength(2);

    const checkHtml = renderToStaticMarkup(
      <CheckPanel
        report={checkReport}
        stepName={id => (id === 'notify_legacy' ? 'Notify Legacy CRM' : id === 'each_item' ? 'Each item' : 'Inner legacy step')}
        onShowStep={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(checkHtml).toContain('aria-label="Must fix"');
    expect(checkHtml).toContain('unresolved migration placeholder');
    expect(checkHtml).toContain('Inner legacy step in Each item');

    // Terminal migration placeholder renders as an action step rather than a Done marker.
    const placeholderNode = flowWithPlaceholders.nodes[0]!;
    expect(classifyFlowStep('node', placeholderNode, true)).toEqual({
      shape: 'action',
      subtitle: 'Migration placeholder',
    });
    expect(describeFlowStep('node', placeholderNode, true)).toEqual({
      title: 'Notify Legacy CRM',
      subtitle: 'Migration placeholder',
    });

    // End-to-end: unsupported n8n node imports as a draft marked migrationPlaceholder: true and blocks publishing until resolved.
    const imported = previewStudioImport({
      tab: 'n8n',
      rawText: JSON.stringify({
        name: 'Legacy Sync',
        nodes: [
          { id: '1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
          { id: '2', name: 'Custom Legacy Step', type: 'n8n-nodes-base.unknownLegacyTool', typeVersion: 1, position: [280, 0], parameters: {} },
        ],
        connections: { Start: { main: [[{ node: 'Custom Legacy Step', type: 'main', index: 0 }]] } },
      }),
      slug: 'legacy-sync',
    });
    expect(imported.kind).toBe('flow');
    if (imported.kind !== 'flow' || !imported.ok || !imported.definition) {
      throw new Error('Expected importable draft with migration placeholder');
    }
    expect(imported.placeholderWarnings).toHaveLength(1);
    expect(imported.graph?.nodes.find(n => n.label === 'Custom Legacy Step')?.role).toBe('placeholder');
    expect(findMigrationPlaceholderNodes(imported.definition)).toHaveLength(1);

    const placeholderListHtml = renderToStaticMarkup(<PlaceholderStepList warnings={imported.placeholderWarnings} />);
    expect(placeholderListHtml).toContain('blocks publishing');
    expect(placeholderListHtml).toContain('Custom Legacy Step');

    const importedValidation = validateStudioFlow(imported.definition);
    const importedCheck = buildCheckReport({ flow: imported.definition, validation: importedValidation });
    expect(publishBlocked(importedCheck)).toBe(true);
    expect(importedCheck.mustFix.some(f => f.code === 'MIGRATION_PLACEHOLDER_UNRESOLVED')).toBe(true);

    const ds = createStandaloneDataSource();
    await ds.createNewFlow!(imported.definition);
    await expect(ds.publishFlow(imported.definition.slug)).rejects.toThrow(/unresolved migration placeholder/i);

    // Resolving (removing/replacing) the placeholder unblocks Check and publish.
    const resolvedFlow: StudioFlow = {
      ...imported.definition,
      nodes: [{ id: 'done', type: 'noop', title: 'Done' }],
      edges: [{ from: imported.definition.trigger.id, port: 'out', to: 'done' }],
    };
    const resolvedValidation = validateStudioFlow(resolvedFlow);
    const resolvedCheck = buildCheckReport({ flow: resolvedFlow, validation: resolvedValidation });
    expect(resolvedValidation.ok).toBe(true);
    expect(publishBlocked(resolvedCheck)).toBe(false);
    await ds.saveDraft(resolvedFlow);
    await expect(ds.publishFlow(resolvedFlow.slug)).resolves.toBeUndefined();
  });
});
