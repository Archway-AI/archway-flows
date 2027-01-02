import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { simulateFlowDryRun } from '@archwayai/flows-config';
import {
  BUILTIN_ESTATE_MANIFESTS,
  PROVIDER_MANIFESTS,
  exportTop25ConnectTools,
  type ExtensionManifest,
  type PinnedConnectToolDescriptor,
} from '@archwayai/flows-extensions';

const mockSearch = new URLSearchParams();
const routerPush = vi.fn();
const routerReplace = vi.fn();
const mockApiDataSource = {
  listExtensions: vi.fn<() => Promise<ExtensionManifest[]>>(),
  listConnectTools: vi.fn<(profileSlug?: string) => Promise<{ liveAvailable: boolean; available?: boolean; profile?: string; tools: PinnedConnectToolDescriptor[]; skippedCount: number; truncated: boolean; demoMode?: boolean; demo_mode?: boolean; runtimeMode?: string; runtime_mode?: string; simulated?: boolean; mode?: string; reason?: string; _meta?: Record<string, unknown> }>>(),
  listFlowSummaries: vi.fn<() => Promise<Array<{ slug: string; title: string; status: string }>>>(async () => []),
  createFlowFromTemplate: vi.fn(),
  listRuns: vi.fn<() => Promise<StudioRun[]>>(async () => []),
  getRun: vi.fn<() => Promise<StudioRun>>(),
  getRunSteps: vi.fn<() => Promise<StudioRunStep[]>>(async () => []),
  listVersions: vi.fn<() => Promise<unknown[]>>(async () => []),
  replayRun: vi.fn(),
  simulateFlow: vi.fn(),
};

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: routerPush, replace: routerReplace }),
  usePathname: () => '/templates',
  useSearchParams: () => mockSearch,
}));

vi.mock('../studio-data-source', async () => {
  const actual = await vi.importActual<typeof import('../studio-data-source')>('../studio-data-source');
  return {
    ...actual,
    getStudioDataSource: (apiEnabled: boolean) =>
      apiEnabled ? mockApiDataSource : actual.getStudioDataSource(false),
  };
});

import { RunsPage } from '../../app/_components/RunsPage';
import { TemplatesPage, TemplateRows } from '../../app/_components/TemplatesPage';
import { CheckPanel } from '../../components/CheckPanel';
import { FlowsStudioWorkspace } from '../../components/FlowsStudioWorkspace';
import { ImportFlowModal, MigrationAssessmentCard } from '../../components/ImportFlowModal';
import { RunInspector } from '../../components/RunInspector';
import { TestResultsPanel } from '../../components/TestResultsPanel';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import {
  BUILT_IN_EXECUTABLE_PROVIDERS,
  CATALOG_ONLY_TOOL_NAMES,
  classifyProviderCapability,
  classifyTemplateReadiness,
  DEFAULT_STUDIO_MANIFESTS,
  normalizeConnectDiscovery,
  PROVIDER_CAPABILITY_LABELS,
  sortTemplatesByReadiness,
  STANDALONE_EXECUTABLE_TOOL_NAMES,
  TEMPLATE_READINESS_LABELS,
} from '../capabilities';
import { buildCheckReport, publishBlocked } from '../check-findings';
import {
  computeMigrationAssessment,
  formatMigrationAssessmentSummary,
  previewStudioImport,
  type MigrationAssessment,
} from '../import-flow';
import {
  clearManualReviewAtPath,
  findManualReviewItems,
  findMigrationPlaceholderNodes,
} from '../migration-placeholders';
import {
  buildPreActivationSummary,
  scanMerchantPlaceholderDefaults,
} from '../merchant-config-checklist';
import { extractOperationReceipt, classifyRunProvenance, isRunSimulated, isStepSimulated } from '../run-provenance';
import {
  createStandaloneDataSource,
  getStudioTemplate,
  listAllStudioTemplates,
  readStandaloneShopifyRecipeTemplates,
} from '../standalone-catalog';
import {
  classifyDryRunStepProvenance,
  formatDryRunProvenanceSummary,
  summarizeDryRunProvenance,
} from '../test-results';
import { validateStudioFlow } from '../validation';
import type { StudioDataSource, StudioFlow, StudioRun, StudioRunStep } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let active: { root: Root; host: HTMLElement } | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  routerPush.mockReset();
  routerReplace.mockReset();
  mockApiDataSource.listExtensions.mockReset();
  mockApiDataSource.listConnectTools.mockReset();
  mockApiDataSource.listFlowSummaries.mockReset();
  mockApiDataSource.listFlowSummaries.mockResolvedValue([]);
  mockApiDataSource.listRuns.mockReset();
  mockApiDataSource.listRuns.mockResolvedValue([]);
  mockApiDataSource.getRun.mockReset();
  mockApiDataSource.getRunSteps.mockReset();
  mockApiDataSource.getRunSteps.mockResolvedValue([]);
  mockApiDataSource.listVersions.mockReset();
  mockApiDataSource.listVersions.mockResolvedValue([]);
  for (const key of [...mockSearch.keys()]) mockSearch.delete(key);
  if (active) {
    const current = active;
    active = null;
    await act(async () => current.root.unmount());
    current.host.remove();
  }
});

async function renderDom(element: React.ReactNode): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  active = { root, host };
  await act(async () => {
    root.render(element);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return host;
}

describe('Migration assessment report card', () => {
  it('computes structured MigrationAssessment for clean, review, and blocked n8n imports', () => {
    const cleanN8n = JSON.stringify({
      name: 'Clean Webhook Filter',
      nodes: [
        { id: '1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
        { id: '2', name: 'Wait 10m', type: 'n8n-nodes-base.wait', typeVersion: 1, position: [240, 0], parameters: { amount: 10, unit: 'minutes' } },
      ],
      connections: { Start: { main: [[{ node: 'Wait 10m', type: 'main', index: 0 }]] } },
    });

    const cleanPreview = previewStudioImport({ tab: 'n8n', rawText: cleanN8n, slug: 'clean-filter' });
    expect(cleanPreview.kind).toBe('flow');
    if (cleanPreview.kind !== 'flow') throw new Error('Expected flow preview');
    expect(cleanPreview.ok).toBe(true);
    expect(cleanPreview.migrationAssessment.status).toBe('ready');
    expect(cleanPreview.migrationAssessment.activationBlocked).toBe(false);
    expect(cleanPreview.migrationAssessment.unresolvedPlaceholderCount).toBe(0);
    expect(cleanPreview.migrationAssessment.manualReviewCount).toBe(0);
    expect(cleanPreview.migrationAssessment.totalSteps).toBe(2);
    expect(cleanPreview.migrationAssessment.translatedSteps).toBe(2);
    expect(cleanPreview.migrationAssessment.stepDiffs).toEqual([
      expect.objectContaining({
        sourceName: 'Start',
        sourceType: 'n8n-nodes-base.manualTrigger',
        translatedType: 'manual',
        status: 'translated',
      }),
      expect.objectContaining({
        sourceName: 'Wait 10m',
        sourceType: 'n8n-nodes-base.wait',
        translatedType: 'wait',
        status: 'translated',
      }),
    ]);

    const blockedN8n = JSON.stringify({
      name: 'Legacy Sync With Accounts',
      nodes: [
        { id: '1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
        {
          id: '2',
          name: 'Fetch Orders',
          type: 'n8n-nodes-base.httpRequest',
          typeVersion: 4,
          position: [240, 0],
          parameters: {
            method: 'GET',
            url: 'https://api.example.com/orders',
            authentication: 'genericCredentialType',
            genericAuthType: 'httpBearerAuth',
          },
          credentials: { httpBearerAuth: { id: 'cred-1', name: 'Orders API' } },
        },
        {
          id: '3',
          name: 'Legacy ERP Push',
          type: 'n8n-nodes-base.unknownLegacyErp',
          typeVersion: 1,
          position: [480, 0],
          parameters: {},
        },
      ],
      connections: {
        Start: { main: [[{ node: 'Fetch Orders', type: 'main', index: 0 }]] },
        'Fetch Orders': { main: [[{ node: 'Legacy ERP Push', type: 'main', index: 0 }]] },
      },
    });

    const blockedPreview = previewStudioImport({ tab: 'n8n', rawText: blockedN8n, slug: 'legacy-sync-accounts' });
    expect(blockedPreview.kind).toBe('flow');
    if (blockedPreview.kind !== 'flow') throw new Error('Expected flow preview');
    expect(blockedPreview.ok).toBe(true);
    expect(blockedPreview.migrationAssessment.status).toBe('blocked');
    expect(blockedPreview.migrationAssessment.activationBlocked).toBe(true);
    expect(blockedPreview.migrationAssessment.unresolvedPlaceholderCount).toBe(1);
    expect(blockedPreview.migrationAssessment.accountsRequiredCount).toBe(1);
    expect(blockedPreview.migrationAssessment.stepDiffs.find(d => d.sourceName === 'Legacy ERP Push')?.status).toBe('placeholder');
    const fetchOrdersDiff = blockedPreview.migrationAssessment.stepDiffs.find(d => d.sourceName === 'Fetch Orders');
    expect(fetchOrdersDiff).toMatchObject({
      sourceType: 'n8n-nodes-base.httpRequest',
      translatedType: 'http_request',
    });
    expect(['translated', 'manual_review']).toContain(fetchOrdersDiff?.status);
  });

  it('computes MigrationAssessment for Shopify Flow imports (clean translated and blocked placeholder)', () => {
    const cleanShopify = JSON.stringify({
      name: 'Tag VIP Orders',
      steps: [
        { id: 'start', type: 'trigger', trigger: 'order_created', title: 'Order created' },
        {
          id: 'tag_vip',
          type: 'action',
          action: 'add_order_tags',
          title: 'Add VIP tag',
          parameters: { orderId: '{{order.id}}', tags: ['vip'] },
        },
      ],
    });
    const cleanPreview = previewStudioImport({ tab: 'shopify', rawText: cleanShopify, slug: 'shopify-vip' });
    expect(cleanPreview.kind).toBe('flow');
    if (cleanPreview.kind !== 'flow') throw new Error('Expected flow preview');
    expect(cleanPreview.ok).toBe(true);
    expect(cleanPreview.migrationAssessment.activationBlocked).toBe(false);
    expect(cleanPreview.migrationAssessment.unresolvedPlaceholderCount).toBe(0);
    expect(cleanPreview.migrationAssessment.accountsRequiredCount).toBe(1);
    expect(cleanPreview.migrationAssessment.status).toBe('needs_review');
    expect(cleanPreview.migrationAssessment.stepDiffs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceName: 'Add VIP tag',
          sourceType: 'add_order_tags',
          translatedType: 'connect_tool:shopify_add_order_tag',
          status: 'translated',
        }),
      ]),
    );

    const unsupportedShopify = JSON.stringify({
      name: 'Unsupported Shopify Action',
      steps: [
        { id: 'start', type: 'trigger', trigger: 'order_created' },
        { id: 'mystery', type: 'action', action: 'custom_vendor_magic_action', title: 'Vendor Magic' },
      ],
    });
    const blockedPreview = previewStudioImport({ tab: 'shopify', rawText: unsupportedShopify, slug: 'shopify-blocked' });
    expect(blockedPreview.kind).toBe('flow');
    if (blockedPreview.kind !== 'flow') throw new Error('Expected flow preview');
    expect(blockedPreview.migrationAssessment.activationBlocked).toBe(true);
    expect(blockedPreview.migrationAssessment.status).toBe('blocked');
    expect(blockedPreview.migrationAssessment.unresolvedPlaceholderCount).toBeGreaterThanOrEqual(1);
    expect(blockedPreview.migrationAssessment.stepDiffs.some(d => d.status === 'placeholder')).toBe(true);
  });

  it('prefers supplied report.migrationAssessment while enforcing activation block safety invariants', () => {
    const supplied: MigrationAssessment = {
      totalSteps: 27,
      translatedSteps: 24,
      unresolvedPlaceholderCount: 2,
      manualReviewCount: 1,
      accountsRequiredCount: 2,
      activationBlocked: false,
      status: 'needs_review',
      stepDiffs: [
        {
          sourceName: 'Order Trigger',
          sourceType: 'shopify:order_created',
          translatedId: 'start',
          translatedType: 'webhook',
          status: 'translated',
        },
        {
          sourceName: 'Custom Liquid',
          sourceType: 'shopify:liquid',
          translatedId: 'liquid_1',
          translatedType: 'code',
          status: 'manual_review',
          note: 'Verify generated expression.',
        },
        {
          sourceName: 'Legacy Connector',
          sourceType: 'shopify:legacy_app',
          translatedId: 'legacy_1',
          translatedType: 'noop',
          status: 'placeholder',
          note: 'Replace with a Connect tool.',
        },
      ],
    };

    const assessment = computeMigrationAssessment({
      source: 'shopify',
      ok: true,
      definition: { trigger: { id: 'start', type: 'webhook' }, nodes: [] },
      report: {
        mappedNodes: 1,
        fallbackNodes: 0,
        warnings: [],
        migrationAssessment: supplied,
      },
    });

    expect(assessment.totalSteps).toBe(27);
    expect(assessment.translatedSteps).toBe(24);
    expect(assessment.accountsRequiredCount).toBe(2);
    expect(assessment.manualReviewCount).toBe(1);
    expect(assessment.unresolvedPlaceholderCount).toBe(2);
    expect(assessment.activationBlocked).toBe(true);
    expect(assessment.status).toBe('blocked');
    expect(assessment.stepDiffs).toHaveLength(3);

    expect(formatMigrationAssessmentSummary(assessment)).toBe(
      '24 of 27 steps translated · 2 accounts needed · 1 step requires adaptation · Activation blocked until unresolved steps are fixed.',
    );
  });

  it('renders MigrationAssessmentCard and collapsible Step-by-step migration map inside ImportFlowModal', async () => {
    const sample: MigrationAssessment = {
      totalSteps: 27,
      translatedSteps: 24,
      unresolvedPlaceholderCount: 2,
      manualReviewCount: 1,
      accountsRequiredCount: 2,
      activationBlocked: true,
      status: 'blocked',
      stepDiffs: [
        {
          sourceName: 'Order created',
          sourceType: 'n8n-nodes-base.shopifyTrigger',
          translatedId: 'start',
          translatedType: 'webhook',
          status: 'translated',
        },
        {
          sourceName: 'Adapt Payload',
          sourceType: 'n8n-nodes-base.function',
          translatedId: 'adapt_payload',
          translatedType: 'code',
          status: 'manual_review',
          note: 'Review translated code step.',
        },
        {
          sourceName: 'Unsupported Legacy',
          sourceType: 'n8n-nodes-base.legacy',
          translatedId: 'legacy_step',
          translatedType: 'noop',
          status: 'placeholder',
          note: 'Replace before publishing.',
        },
      ],
    };

    const cardHtml = renderToStaticMarkup(
      <MigrationAssessmentCard assessment={sample} sourceLabel="n8n" executedExternalWrites={0} />,
    );
    expect(cardHtml).toContain('Migration assessment');
    expect(cardHtml).toContain('Activation blocked');
    expect(cardHtml).toContain(
      '24 of 27 steps translated · 2 accounts needed · 1 step requires adaptation · Activation blocked until unresolved steps are fixed.',
    );
    expect(cardHtml).toContain('No external writes performed');
    expect(cardHtml).toContain('Step-by-step migration map (3)');
    expect(cardHtml).toContain('Order created');
    expect(cardHtml).toContain('Adapt Payload');
    expect(cardHtml).toContain('Needs adaptation');
    expect(cardHtml).toContain('Unsupported Legacy');
    expect(cardHtml).toContain('Placeholder');

    // Clean portable import displays "Migration complete" rather than "Ready to activate",
    // explaining that live provider accounts still govern activation.
    const cleanAssessment: MigrationAssessment = {
      totalSteps: 2,
      translatedSteps: 2,
      unresolvedPlaceholderCount: 0,
      manualReviewCount: 0,
      accountsRequiredCount: 0,
      activationBlocked: false,
      status: 'ready',
      stepDiffs: [
        {
          sourceName: 'Start',
          sourceType: 'n8n-nodes-base.manualTrigger',
          translatedId: 'start',
          translatedType: 'manual',
          status: 'translated',
        },
        {
          sourceName: 'Wait 10m',
          sourceType: 'n8n-nodes-base.wait',
          translatedId: 'wait_10m',
          translatedType: 'wait',
          status: 'translated',
        },
      ],
    };
    const cleanCardHtml = renderToStaticMarkup(
      <MigrationAssessmentCard assessment={cleanAssessment} sourceLabel="n8n" executedExternalWrites={0} />,
    );
    expect(cleanCardHtml).toContain('Migration complete');
    expect(cleanCardHtml).not.toContain('Ready to activate');
    expect(cleanCardHtml).toContain('Workflow structure translated cleanly; live provider accounts still govern activation.');

    const n8nExport = JSON.stringify({
      name: 'Modal Assessment Check',
      nodes: [
        { id: '1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
        { id: '2', name: 'Mystery Step', type: 'n8n-nodes-base.mysteryLegacy', typeVersion: 1, position: [260, 0], parameters: {} },
      ],
      connections: { Start: { main: [[{ node: 'Mystery Step', type: 'main', index: 0 }]] } },
    });

    await renderDom(
      <ImportFlowModal
        open
        initialTab="n8n"
        initialText={n8nExport}
        dataSource={createStandaloneDataSource()}
        onClose={() => undefined}
        onImportedFlow={() => undefined}
        loadConnectedAccounts={async () => ({ status: 'ok', accounts: [] })}
      />,
    );

    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Migration assessment');
    expect(dialog.textContent).toContain('Activation blocked until unresolved steps are fixed.');
    expect(dialog.textContent).toContain('No external writes performed');
    expect(dialog.textContent).toContain('Step-by-step migration map');
    expect(dialog.textContent).toContain('Mystery Step');

    await act(async () => active!.root.unmount());
    active!.host.remove();
    active = null;

    const cleanN8nExport = JSON.stringify({
      name: 'Portable Clean Flow',
      nodes: [
        { id: '1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
        { id: '2', name: 'Wait 10m', type: 'n8n-nodes-base.wait', typeVersion: 1, position: [260, 0], parameters: { amount: 10, unit: 'minutes' } },
      ],
      connections: { Start: { main: [[{ node: 'Wait 10m', type: 'main', index: 0 }]] } },
    });

    await renderDom(
      <ImportFlowModal
        open
        initialTab="n8n"
        initialText={cleanN8nExport}
        dataSource={createStandaloneDataSource()}
        onClose={() => undefined}
        onImportedFlow={() => undefined}
        loadConnectedAccounts={async () => ({ status: 'ok', accounts: [] })}
      />,
    );

    const cleanDialog = document.querySelector('[role="dialog"]')!;
    expect(cleanDialog.textContent).toContain('Migration complete');
    expect(cleanDialog.textContent).not.toContain('Ready to activate');
    expect(cleanDialog.textContent).toContain(
      'Workflow structure translated cleanly; live provider accounts still govern activation.',
    );
  });
});

describe('Template capability readiness classification and filtering', () => {
  it('classifies templates accurately across no-discovery standalone, live Connect discovery, account status, and paired estate modes without contradictions', () => {
    const allTemplates = listAllStudioTemplates();
    const standaloneStates = new Map(
      allTemplates.map(tpl => [
        tpl.slug,
        classifyTemplateReadiness(tpl, { availableManifests: DEFAULT_STUDIO_MANIFESTS, standaloneMode: true }),
      ]),
    );

    // Without live discovery, built-in executable templates must NEVER display contradictory
    // "Ready to activate" + "Configuration required" — they classify as Configure accounts.
    for (const coreBuiltIn of [
      'stripe-dispute-poll-triage',
      'ops-assistant-chat-triage',
      'shipstation-delay-human-resume',
    ]) {
      const assessment = standaloneStates.get(coreBuiltIn)!;
      expect(assessment.state).toBe('needs_account');
      expect(assessment.label).toBe('Configure accounts');
      expect(assessment.label).not.toBe('Ready to activate');
      expect(assessment.providerCapability.state).toBe('configuration_required');
      expect(assessment.providerCapability.label).toBe('Configuration required');
    }
    for (const assessment of standaloneStates.values()) {
      expect(
        assessment.state === 'ready' && assessment.providerCapability.state === 'configuration_required',
      ).toBe(false);
    }

    // A template with zero external connector tools (and zero secrets) still classifies as ready without discovery.
    const zeroToolTemplate = {
      apps: [],
      definition: {
        schema: 'archway.flows.definition.v1',
        slug: 'pure-manual-noop',
        title: 'Pure manual noop',
        trigger: { id: 'start', type: 'manual' },
        nodes: [{ id: 'done', type: 'noop', title: 'Done' }],
        edges: [{ from: 'start', port: 'out', to: 'done' }],
      } as unknown as Parameters<typeof classifyTemplateReadiness>[0]['definition'],
    };
    const zeroToolReadiness = classifyTemplateReadiness(zeroToolTemplate, { standaloneMode: true });
    expect(zeroToolReadiness.state).toBe('ready');
    expect(zeroToolReadiness.label).toBe('Ready to activate');
    expect(zeroToolReadiness.requiredTools).toEqual([]);

    // All 25 Top-25 providers (including `linear_create_issue`) ship built-in executable standalone
    // handlers in `commerce-mcp`, so when unconfigured they classify as `needs_account` / `configuration_required`
    // (never `needs_integration`), while estate-only tools (`commerce_get_order`, `helpdesk_get_ticket`) remain `needs_integration`.
    const linearTpl = getStudioTemplate('support-intake-form-routing')!;
    expect(linearTpl).toBeDefined();
    expect(standaloneStates.get('support-intake-form-routing')?.state).toBe('needs_account');
    expect(standaloneStates.get('support-intake-form-routing')?.providerCapability.state).toBe('configuration_required');
    expect(standaloneStates.get('support-intake-form-routing')?.missingTools).toEqual([]);

    expect(standaloneStates.get('ops-webhook-sync-enrichment')?.state).toBe('needs_account');
    expect(standaloneStates.get('ops-webhook-sync-enrichment')?.label).toBe(TEMPLATE_READINESS_LABELS.needs_account);

    const commerceHold = standaloneStates.get('commerce-high-value-order-hold')!;
    expect(commerceHold.state).toBe('needs_integration');
    expect(commerceHold.label).toBe(TEMPLATE_READINESS_LABELS.needs_integration);
    expect(commerceHold.missingTools).toContain('commerce_get_order');

    const helpdeskTriage = standaloneStates.get('helpdesk-vip-ai-triage')!;
    expect(helpdeskTriage.state).toBe('needs_integration');
    expect(helpdeskTriage.missingTools).toContain('helpdesk_get_ticket');

    const shopifyTpl = getStudioTemplate('ops-assistant-chat-triage')!;
    const shopifyLiveDiscovery = normalizeConnectDiscovery({
      available: true,
      demoMode: false,
      runtimeMode: 'live',
      tools: [
        { name: 'shopify_get_order', description: 'Get Shopify order', inputSchema: { type: 'object', properties: {} } },
      ],
    });
    expect(
      classifyTemplateReadiness(shopifyTpl, {
        standaloneMode: true,
        liveDiscovery: shopifyLiveDiscovery,
        connectedAccounts: [],
      }).state,
    ).toBe('needs_account');

    // Connected account alone without live discovery still stays needs_account (never contradicts Configuration required).
    const shopifyNoDiscoveryWithAccount = classifyTemplateReadiness(shopifyTpl, {
      standaloneMode: true,
      connectedAccounts: [
        { profileSlug: 'shopify', displayName: 'Shopify', enabled: true, status: 'connected' },
      ],
    });
    expect(shopifyNoDiscoveryWithAccount.state).toBe('needs_account');
    expect(shopifyNoDiscoveryWithAccount.providerCapability.state).toBe('configuration_required');

    // Live non-demo discovery + connected account -> Ready to activate + Connected.
    const shopifyLiveWithAccount = classifyTemplateReadiness(shopifyTpl, {
      standaloneMode: true,
      liveDiscovery: shopifyLiveDiscovery,
      connectedAccounts: [
        { profileSlug: 'shopify', displayName: 'Shopify', enabled: true, status: 'connected' },
      ],
    });
    expect(shopifyLiveWithAccount.state).toBe('ready');
    expect(shopifyLiveWithAccount.providerCapability.state).toBe('connected');

    // Linear is a built-in executable standalone provider; without live discovery it stays `needs_account`,
    // and once live discovery returns `linear_create_issue` alongside a connected account it becomes `ready`.
    expect(
      classifyTemplateReadiness(linearTpl, {
        standaloneMode: true,
        connectedAccounts: [
          { profileSlug: 'linear', displayName: 'Linear', enabled: true, status: 'connected' },
        ],
      }).state,
    ).toBe('needs_account');
    expect(
      classifyTemplateReadiness(linearTpl, {
        standaloneMode: true,
        liveConnectTools: [
          { name: 'linear_create_issue', description: 'Create Linear issue', inputSchema: { type: 'object', properties: {} } },
        ],
        connectedAccounts: [
          { profileSlug: 'linear', displayName: 'Linear', enabled: true, status: 'connected' },
        ],
      }).state,
    ).toBe('ready');

    const crmWebhookTpl = getStudioTemplate('crm-inbound-lead-routing')!;
    expect(classifyTemplateReadiness(crmWebhookTpl, { standaloneMode: true }).state).toBe('needs_integration');
    const promoted = classifyTemplateReadiness(crmWebhookTpl, {
      standaloneMode: true,
      liveConnectTools: [
        { name: 'crm_route_inbound_lead', description: 'Route lead', inputSchema: { type: 'object', properties: {} } },
        { name: 'slack_postMessage', description: 'Post Slack', inputSchema: { type: 'object', properties: {} } },
      ],
    });
    expect(promoted.state).toBe('needs_account');

    const providerManifests = PROVIDER_MANIFESTS as unknown as ExtensionManifest[];
    const catalogManifests = BUILTIN_ESTATE_MANIFESTS as unknown as ExtensionManifest[];
    const estateVip = getStudioTemplate('estate-vip-churn-rescue')!;
    expect(
      classifyTemplateReadiness(estateVip, { availableManifests: providerManifests, standaloneMode: false }).state,
    ).toBe('needs_integration');
    const estateVipNoDiscovery = classifyTemplateReadiness(estateVip, {
      availableManifests: catalogManifests,
      standaloneMode: false,
    });
    expect(estateVipNoDiscovery.state).toBe('needs_account');
    expect(estateVipNoDiscovery.providerCapability.state).toBe('configuration_required');
    const estateVipTools: PinnedConnectToolDescriptor[] = estateVipNoDiscovery.requiredTools.map(name => ({
      name,
      description: `Tool ${name}`,
      inputSchema: { type: 'object', properties: {} },
    }));
    const estateVipLive = classifyTemplateReadiness(estateVip, {
      availableManifests: catalogManifests,
      standaloneMode: false,
      liveDiscovery: normalizeConnectDiscovery({ liveAvailable: true, tools: estateVipTools }),
    });
    expect(estateVipLive.state).toBe('ready');
    expect(estateVipLive.providerCapability.state).toBe('connected');

    const needsAccountSlugs = allTemplates
      .filter(t => standaloneStates.get(t.slug)?.state === 'needs_account')
      .map(t => t.slug);
    expect(needsAccountSlugs.length).toBeGreaterThanOrEqual(4);
    const sorted = sortTemplatesByReadiness([...allTemplates].reverse(), standaloneStates);
    expect(sorted.slice(0, needsAccountSlugs.length).every(t => standaloneStates.get(t.slug)?.state === 'needs_account')).toBe(true);
    expect(standaloneStates.get(sorted[needsAccountSlugs.length]!.slug)?.state).toBe('needs_integration');
  });

  it('never pairs Ready to activate with Configuration required in TemplatesPage when discovery is absent and supports readiness filtering', async () => {
    const host = await renderDom(<TemplatesPage apiEnabled={false} />);

    const readyBtn = Array.from(host.querySelectorAll('button')).find(btn =>
      btn.textContent?.startsWith('Ready to activate'),
    );
    expect(readyBtn).toBeDefined();
    expect(readyBtn?.textContent).toContain('0');

    // Without live discovery, standalone TemplatesPage falls back to All templates so operators are never
    // trapped on an empty Ready to activate tab and never see contradictory Ready to activate + Configuration required.
    const allBtn = Array.from(host.querySelectorAll('button')).find(btn =>
      btn.textContent?.startsWith('All templates'),
    );
    expect(allBtn).toBeDefined();
    expect(allBtn?.getAttribute('aria-pressed')).toBe('true');

    expect(host.querySelectorAll('[data-readiness-state="ready"]')).toHaveLength(0);
    expect(host.querySelectorAll('[data-provider-state="connected"]')).toHaveLength(0);

    const firstPageAll = Array.from(host.querySelectorAll('[role="row"] [role="cell"]:first-child'));
    expect(firstPageAll).toHaveLength(6);
    const rankOf = (text: string) =>
      text.includes('Ready to activate') ? 0
        : text.includes('Ready to simulate') ? 1
          : text.includes('Configure accounts') ? 2
            : text.includes('External integration required') ? 3 : 99;
    const ranks = firstPageAll.map(cell => rankOf(cell.textContent ?? ''));
    expect(ranks[0]).toBe(2);
    for (let i = 1; i < ranks.length; i += 1) {
      expect(ranks[i]!).toBeGreaterThanOrEqual(ranks[i - 1]!);
      expect(ranks[i]!).toBeLessThan(99);
    }
    for (const cell of firstPageAll) {
      expect(cell.textContent).not.toContain('Ready to activate');
    }

    const needsAccountBtn = Array.from(host.querySelectorAll('button')).find(btn =>
      btn.textContent?.startsWith('Configure accounts'),
    );
    expect(needsAccountBtn).toBeDefined();
    await act(async () => needsAccountBtn!.click());
    const accountRows = Array.from(host.querySelectorAll('[role="row"] [role="cell"]:first-child'));
    expect(accountRows.length).toBeGreaterThanOrEqual(4);
    for (const row of accountRows) {
      expect(row.textContent).toContain('Configure accounts');
      expect(row.textContent).toContain('Configuration required');
      expect(row.textContent).not.toContain('Ready to activate');
    }

    const needsIntegrationBtn = Array.from(host.querySelectorAll('button')).find(btn =>
      btn.textContent?.startsWith('External integration required'),
    );
    expect(needsIntegrationBtn).toBeDefined();
    await act(async () => needsIntegrationBtn!.click());
    const integrationRows = Array.from(host.querySelectorAll('[role="row"] [role="cell"]:first-child'));
    expect(integrationRows.length).toBeGreaterThan(0);
    expect(integrationRows[0]!.textContent).toContain('External integration required');

    const singleCardHtml = renderToStaticMarkup(
      <TemplateRows
        templates={[getStudioTemplate('commerce-high-value-order-hold')!]}
        apiEnabled={false}
        canCreate
        heading="h2"
      />,
    );
    expect(singleCardHtml).toContain('External integration required');
  });
});

describe('Dry-run step provenance clarity', () => {
  it('classifies all 5 dry-run provenance states cleanly without greenwashing suppressed or simulated steps', async () => {
    expect(classifyDryRunStepProvenance({ status: 'succeeded', type: 'branch', output: { result: true } })).toMatchObject({
      kind: 'executed',
      label: 'Executed',
      tone: 'ok',
    });
    expect(
      classifyDryRunStepProvenance({
        status: 'succeeded',
        type: 'query',
        output: { dryRun: true, simulated: true, nodeId: 'q1' },
      }),
    ).toMatchObject({
      kind: 'simulated',
      label: 'Simulated',
      tone: 'info',
    });
    expect(
      classifyDryRunStepProvenance({
        status: 'succeeded',
        type: 'wait',
        output: { dryRun: true },
      }),
    ).toMatchObject({
      kind: 'simulated',
      label: 'Simulated',
      tone: 'info',
    });
    expect(
      classifyDryRunStepProvenance({
        status: 'succeeded',
        type: 'connect_tool',
        usedPinData: true,
        skippedWrite: true,
        output: { id: 'pin_1' },
      }),
    ).toMatchObject({
      kind: 'pinned',
      label: 'Pinned',
      tone: 'info',
    });
    expect(
      classifyDryRunStepProvenance({
        status: 'succeeded',
        type: 'connect_tool',
        skippedWrite: true,
        output: { dryRun: true, skippedWrite: true },
      }),
    ).toMatchObject({
      kind: 'suppressed',
      label: 'Suppressed',
      tone: 'warn',
    });
    expect(
      classifyDryRunStepProvenance({
        status: 'succeeded',
        type: 'approval',
        output: { decision: 'approved', dryRun: true },
      }),
    ).toMatchObject({
      kind: 'suppressed',
      label: 'Suppressed',
      tone: 'warn',
    });
    expect(
      classifyDryRunStepProvenance({
        status: 'succeeded',
        type: 'connect_tool',
        skippedWrite: true,
        output: { dryRun: true, runMode: 'draft', skipped: true },
      }),
    ).toMatchObject({
      kind: 'skipped',
      label: 'Skipped',
      tone: 'idle',
    });
    expect(classifyDryRunStepProvenance({ status: 'skipped', type: 'noop' })).toMatchObject({
      kind: 'skipped',
      label: 'Skipped',
      tone: 'idle',
    });

    const realFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'provenance-real-sim',
      title: 'Provenance real sim',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual' },
      pinData: {
        pinned_lookup: { customerTier: 'vip' },
      },
      nodes: [
        { id: 'check_val', type: 'branch', condition: { op: 'gte', path: 'trigger.amount', value: 100 } },
        { id: 'lookup_mock', type: 'query', tool: 'shopify_get_order', schemaHash: `sha256:${'a'.repeat(64)}`, args: {} },
        { id: 'pinned_lookup', type: 'query', tool: 'shopify_get_order', schemaHash: `sha256:${'a'.repeat(64)}`, args: {} },
        { id: 'approve_step', type: 'approval', title: 'Approve refund', ledgerAction: 'commerce.order.refund', target: 'ord_1', risk: 'high', input: { action: 'refund' } },
        {
          id: 'write_step',
          type: 'connect_tool',
          tool: 'slack_post_message',
          schemaHash: `sha256:${'b'.repeat(64)}`,
          sideEffects: 'idempotent',
          args: { channel: '#ops', text: 'ok' },
        },
        {
          id: 'draft_step',
          type: 'connect_tool',
          tool: 'slack_post_message',
          schemaHash: `sha256:${'b'.repeat(64)}`,
          sideEffects: 'idempotent',
          runMode: 'draft',
          args: { channel: '#ops', text: 'draft' },
        },
        { id: 'unreached_step', type: 'noop', title: 'Unreached' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'check_val' },
        { from: 'check_val', port: 'true', to: 'lookup_mock' },
        { from: 'check_val', port: 'false', to: 'unreached_step' },
        { from: 'lookup_mock', port: 'out', to: 'pinned_lookup' },
        { from: 'pinned_lookup', port: 'out', to: 'approve_step' },
        { from: 'approve_step', port: 'approved', to: 'write_step' },
        { from: 'write_step', port: 'out', to: 'draft_step' },
      ],
    };

    const sim = await simulateFlowDryRun(realFlow, {
      strictKernelExpr: true,
      triggerPayload: { amount: 250 },
    });
    expect(sim.ok).toBe(true);
    expect(sim.executedExternalWrites).toBe(0);

    const byId = new Map(sim.steps.map(step => [step.nodeId, classifyDryRunStepProvenance(step).kind]));
    expect(byId.get('check_val')).toBe('executed');
    expect(byId.get('lookup_mock')).toBe('simulated');
    expect(byId.get('pinned_lookup')).toBe('pinned');
    expect(byId.get('approve_step')).toBe('suppressed');
    expect(byId.get('write_step')).toBe('suppressed');
    expect(byId.get('draft_step')).toBe('skipped');

    const counts = summarizeDryRunProvenance(sim.steps, 1);
    expect(counts).toEqual({ executed: 1, simulated: 1, pinned: 1, suppressed: 2, skipped: 2 });
    expect(formatDryRunProvenanceSummary(counts)).toBe('1 executed · 1 simulated · 1 pinned · 2 suppressed · 2 skipped');
  });

  it('renders distinct provenance badges in TestResultsPanel without greenwashing suppressed or simulated steps', () => {
    const steps: StudioRunStep[] = [
      { nodeId: 'check', type: 'branch', status: 'succeeded', output: { result: true }, durationMs: 2 },
      { nodeId: 'lookup', type: 'query', status: 'succeeded', output: { dryRun: true, simulated: true }, durationMs: 5 },
      { nodeId: 'pinned_step', type: 'query', status: 'succeeded', usedPinData: true, output: { ok: true }, durationMs: 1 },
      { nodeId: 'send_msg', type: 'connect_tool', status: 'succeeded', skippedWrite: true, output: { dryRun: true, skippedWrite: true }, durationMs: 3 },
      { nodeId: 'draft_msg', type: 'connect_tool', status: 'succeeded', skippedWrite: true, output: { dryRun: true, runMode: 'draft', skipped: true }, durationMs: 1 },
    ];
    const run: StudioRun = {
      id: 'dry-1',
      flowSlug: 'demo',
      status: 'succeeded',
      dryRun: true,
      executedExternalWrites: 0,
      steps,
    };

    const html = renderToStaticMarkup(
      <TestResultsPanel
        run={run}
        stale={false}
        busy={false}
        selectedNodeId="send_msg"
        selectedIndex={3}
        stepName={id => id}
        onSelectStep={() => {}}
        notReached={['unreached']}
        testData={{ kind: 'sample' }}
        recentEvents={[]}
        onChooseTestData={() => {}}
        onOpenCustomData={() => {}}
        editable
      />,
    );

    expect(html).toContain('1 executed · 1 simulated · 1 pinned · 1 suppressed · 2 skipped');
    expect(html).toContain('data-provenance="executed"');
    expect(html).toContain('data-provenance="simulated"');
    expect(html).toContain('data-provenance="pinned"');
    expect(html).toContain('data-provenance="suppressed"');
    expect(html).toContain('data-provenance="skipped"');
    expect(html).toContain('>Executed</span>');
    expect(html).toContain('>Simulated</span>');
    expect(html).toContain('>Pinned</span>');
    expect(html).toContain('>Suppressed</span>');
    expect(html).toContain('>Skipped</span>');
    expect(html).toContain('External write or approval was safely suppressed in dry run.');

    const sendButton = /<button[^>]*data-provenance="suppressed"[\s\S]*?<\/button>/.exec(html)?.[0] ?? '';
    expect(sendButton).toContain('data-tone="warn"');
    expect(sendButton).not.toContain('data-tone="ok"');
    expect(sendButton).not.toContain('is-succeeded');

    const simButton = /<button[^>]*data-provenance="simulated"[\s\S]*?<\/button>/.exec(html)?.[0] ?? '';
    expect(simButton).toContain('data-tone="info"');
    expect(simButton).not.toContain('data-tone="ok"');
    expect(simButton).not.toContain('is-succeeded');
  });

  it('renders dry-run provenance badges in RunInspector and RunsPage RunDetail instead of green Done badges', async () => {
    const dryRunSteps: StudioRunStep[] = [
      { nodeId: 'check', type: 'branch', status: 'succeeded', output: { result: true }, durationMs: 2 },
      { nodeId: 'lookup', type: 'query', status: 'succeeded', output: { dryRun: true, simulated: true }, durationMs: 4 },
      { nodeId: 'pinned_node', type: 'query', status: 'succeeded', usedPinData: true, output: { vip: true }, durationMs: 1 },
      { nodeId: 'post_slack', type: 'connect_tool', status: 'succeeded', skippedWrite: true, output: { dryRun: true, skippedWrite: true }, durationMs: 2 },
      { nodeId: 'draft_step', type: 'connect_tool', status: 'succeeded', skippedWrite: true, output: { dryRun: true, runMode: 'draft', skipped: true }, durationMs: 1 },
    ];
    const dryRunRecord: StudioRun = {
      id: 'dry-run-42',
      flowSlug: 'order-triage',
      flowTitle: 'Order triage',
      status: 'succeeded',
      dryRun: true,
      executedExternalWrites: 0,
      startedAt: '2026-12-27T12:00:00Z',
      durationMs: 10,
      steps: dryRunSteps,
    };

    const ds: StudioDataSource = {
      listFlowSummaries: async () => [{ slug: 'order-triage', title: 'Order triage', status: 'draft' }],
      listFlows: async () => [],
      getFlow: async () => {
        throw new Error('unused');
      },
      saveDraft: async f => f,
      publishFlow: async () => {},
      listRuns: async () => [dryRunRecord],
      getRun: async () => dryRunRecord,
      getRunSteps: async () => dryRunSteps,
      replayRun: async () => ({}),
      simulateFlow: async () => dryRunRecord,
      listExtensions: async () => [],
    };

    const inspectorHost = await renderDom(
      <RunInspector
        dataSource={ds}
        flowSlug="order-triage"
        runId="dry-run-42"
        selectedNodeId="post_slack"
        onRunChange={() => {}}
        onNodeChange={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(inspectorHost.textContent).toContain('No external writes performed');
    expect(inspectorHost.textContent).toContain('Executed');
    expect(inspectorHost.textContent).toContain('Simulated');
    expect(inspectorHost.textContent).toContain('Pinned');
    expect(inspectorHost.textContent).toContain('Suppressed');
    expect(inspectorHost.textContent).toContain('Skipped');

    const suppressedInspectorBtn = inspectorHost.querySelector('button[data-provenance="suppressed"]');
    expect(suppressedInspectorBtn).not.toBeNull();
    expect(suppressedInspectorBtn?.querySelector('[data-tone="ok"]')).toBeNull();
    expect(suppressedInspectorBtn?.querySelector('[data-tone="warn"]')?.textContent).toBe('Suppressed');

    await act(async () => active!.root.unmount());
    active!.host.remove();
    active = null;

    mockSearch.set('run', 'dry-run-42');
    mockApiDataSource.listFlowSummaries.mockResolvedValue([{ slug: 'order-triage', title: 'Order triage', status: 'draft' }]);
    mockApiDataSource.listRuns.mockResolvedValue([dryRunRecord]);
    mockApiDataSource.getRun.mockResolvedValue(dryRunRecord);
    mockApiDataSource.getRunSteps.mockResolvedValue(dryRunSteps);

    const runsHost = await renderDom(<RunsPage apiEnabled />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(runsHost.textContent).toContain('No external writes performed');
    expect(runsHost.querySelector('li[data-provenance="suppressed"] [data-tone="warn"]')?.textContent).toBe('Suppressed');
    expect(runsHost.querySelector('li[data-provenance="simulated"] [data-tone="info"]')?.textContent).toBe('Simulated');
    expect(runsHost.querySelector('li[data-provenance="pinned"] [data-tone="info"]')?.textContent).toBe('Pinned');
    expect(runsHost.querySelector('li[data-provenance="skipped"] [data-tone="idle"]')?.textContent).toBe('Skipped');
    expect(runsHost.querySelector('li[data-provenance="executed"] [data-tone="ok"]')?.textContent).toBe('Executed');
  });
});

describe('Live-run simulated provenance and operation receipts', () => {
  it('normalizes has_simulated_steps and step.simulated from API responses including output markers', async () => {
    const client = new FlowsApiClient({
      baseUrl: '/api/flows',
      fetch: async input => {
        const url = String(input);
        if (url.endsWith('/v1/runs')) {
          return new Response(
            JSON.stringify({
              runs: [
                {
                  id: 'run-demo-1',
                  flow_slug: 'hold-order',
                  status: 'succeeded',
                  has_simulated_steps: true,
                },
                {
                  id: 'run-live-1',
                  flow_slug: 'hold-order',
                  status: 'succeeded',
                  has_simulated_steps: false,
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/v1/runs/run-demo-1/steps')) {
          return new Response(
            JSON.stringify({
              steps: [
                {
                  node_id: 'step_flag',
                  status: 'succeeded',
                  simulated: true,
                  output_json: { ok: true },
                },
                {
                  node_id: 'step_output_flag',
                  status: 'succeeded',
                  output_json: { simulated: true, order_number: '#1042' },
                },
                {
                  node_id: 'step_meta_flag',
                  status: 'succeeded',
                  output_json: { _meta: { simulated: true }, hold_id: 'sim_hold' },
                },
                {
                  node_id: 'step_live',
                  status: 'succeeded',
                  simulated: false,
                  output_json: { order_number: '#1042', hold_id: 'gid://shopify/FulfillmentHold/95003' },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      },
    });
    const ds = createApiDataSource(client);
    const runs = await ds.listRuns();
    expect(runs[0]).toMatchObject({
      id: 'run-demo-1',
      has_simulated_steps: true,
      hasSimulatedSteps: true,
    });
    expect(runs[1]).toMatchObject({
      id: 'run-live-1',
      has_simulated_steps: false,
      hasSimulatedSteps: false,
    });

    const steps = await ds.getRunSteps('run-demo-1');
    expect(steps.map(s => [s.nodeId, s.simulated])).toEqual([
      ['step_flag', true],
      ['step_output_flag', true],
      ['step_meta_flag', true],
      ['step_live', false],
    ]);
    expect(classifyRunProvenance(runs[0], steps).mode).toBe('mixed');
    expect(isRunSimulated(runs[0], steps)).toBe(false);
    expect(isRunSimulated(runs[0], steps.slice(0, 3))).toBe(true);
    expect(isStepSimulated(steps[0]!)).toBe(true);
    expect(isStepSimulated(steps[3]!)).toBe(false);
  });

  it('renders data-run-provenance="simulated" and step data-provenance="simulated" on a recorded live run without greenwashing it as a live write', async () => {
    const simulatedSteps: StudioRunStep[] = [
      {
        nodeId: 'hold_order',
        type: 'connect_tool',
        status: 'succeeded',
        simulated: true,
        output: {
          order_number: '#1042',
          hold_id: 'sim_hold_95003',
          _meta: { simulated: true },
        },
        durationMs: 42,
      },
    ];
    const simulatedRun: StudioRun = {
      id: 'run-demo-live-1',
      flowSlug: 'high-value-hold',
      flowTitle: 'High-value order hold',
      status: 'succeeded',
      flowVersionId: 'fv_demo_1',
      has_simulated_steps: true,
      startedAt: '2026-12-27T12:00:00Z',
      durationMs: 42,
    };

    const ds: StudioDataSource = {
      listFlowSummaries: async () => [{ slug: 'high-value-hold', title: 'High-value order hold', status: 'active' }],
      listFlows: async () => [],
      getFlow: async () => {
        throw new Error('unused');
      },
      saveDraft: async f => f,
      publishFlow: async () => {},
      listRuns: async () => [simulatedRun],
      getRun: async () => simulatedRun,
      getRunSteps: async () => simulatedSteps,
      replayRun: async () => ({}),
      simulateFlow: async () => simulatedRun,
      listExtensions: async () => [],
    };

    const inspectorHost = await renderDom(
      <RunInspector
        dataSource={ds}
        flowSlug="high-value-hold"
        runId="run-demo-live-1"
        selectedNodeId="hold_order"
        onRunChange={() => {}}
        onNodeChange={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const runBanner = inspectorHost.querySelector('.studio-run-provenance-banner[data-run-provenance="simulated"]');
    expect(runBanner).not.toBeNull();
    expect(runBanner?.textContent).toContain('Simulated (Demo mode — no live external write)');
    expect(runBanner?.querySelector('[data-tone="warn"]')).not.toBeNull();
    expect(runBanner?.querySelector('[data-tone="ok"]')).toBeNull();

    const headerState = inspectorHost.querySelector('.studio-run-state[data-run-provenance="simulated"]');
    expect(headerState).not.toBeNull();
    expect(headerState?.querySelector('[data-tone="ok"]')).toBeNull();
    expect(headerState?.querySelector('[data-tone="warn"]')?.textContent).toBe('Simulated');

    const stepBtn = inspectorHost.querySelector('button.studio-step-btn[data-provenance="simulated"]');
    expect(stepBtn).not.toBeNull();
    expect(stepBtn?.querySelector('[data-tone="ok"]')).toBeNull();
    expect(stepBtn?.querySelector('[data-tone="warn"]')?.textContent).toBe('Simulated');

    const stepDetails = inspectorHost.querySelector('[aria-label="Selected step details"]');
    expect(stepDetails?.querySelector('[data-provenance="simulated"]')?.textContent).toContain('_meta.simulated: true');
    expect(stepDetails?.querySelector('[data-operation-receipt="live"]')).toBeNull();

    await act(async () => active!.root.unmount());
    active!.host.remove();
    active = null;

    mockSearch.set('run', 'run-demo-live-1');
    mockApiDataSource.listFlowSummaries.mockResolvedValue([
      { slug: 'high-value-hold', title: 'High-value order hold', status: 'active' },
    ]);
    mockApiDataSource.listRuns.mockResolvedValue([simulatedRun]);
    mockApiDataSource.getRun.mockResolvedValue(simulatedRun);
    mockApiDataSource.getRunSteps.mockResolvedValue(simulatedSteps);

    const runsHost = await renderDom(<RunsPage apiEnabled />);
    await act(async () => {
      await Promise.resolve();
    });

    const runRow = runsHost.querySelector('li.runs-item[data-run-provenance="simulated"]');
    expect(runRow).not.toBeNull();
    expect(runRow?.textContent).toContain('Simulated (Demo mode — no live external write)');
    expect(runRow?.querySelector('.runs-grid [data-tone="ok"]')).toBeNull();
    expect(runRow?.querySelector('.runs-grid [data-tone="warn"]')?.textContent).toBe('Simulated');

    const detailStep = runsHost.querySelector('li[data-provenance="simulated"]');
    expect(detailStep).not.toBeNull();
    expect(detailStep?.querySelector('[data-tone="warn"]')?.textContent).toBe('Simulated');
    expect(detailStep?.textContent).toContain('_meta.simulated: true');
    expect(runsHost.querySelector('[data-operation-receipt="live"]')).toBeNull();
  });

  it('renders a compact live Operation Receipt cleanly for recorded non-simulated runs with provider receipt fields', async () => {
    const liveSteps: StudioRunStep[] = [
      {
        nodeId: 'check_total',
        type: 'branch',
        status: 'succeeded',
        simulated: false,
        output: { result: true, order_number: '#1042' },
        durationMs: 3,
      },
      {
        nodeId: 'hold_order',
        type: 'connect_tool',
        status: 'succeeded',
        simulated: false,
        flowVersionId: 'fv_live_9',
        output: {
          order_number: '#1042',
          hold_id: 'gid://shopify/FulfillmentHold/95003',
          workflow_version: 'v4',
        },
        durationMs: 118,
      },
    ];
    const liveRun: StudioRun = {
      id: 'run-live-confirmed-1',
      flowSlug: 'high-value-hold',
      flowTitle: 'High-value order hold',
      status: 'succeeded',
      flowVersionId: 'fv_live_9',
      has_simulated_steps: false,
      startedAt: '2026-12-27T12:05:00Z',
      durationMs: 121,
    };

    expect(extractOperationReceipt(liveSteps[0]!, { run: liveRun })).toBeNull();
    expect(extractOperationReceipt(liveSteps[1]!, { run: liveRun })).toEqual({
      mode: 'live',
      version: 'v4',
      identifiers: [
        { key: 'order_number', label: 'Order', value: '#1042' },
        { key: 'hold_id', label: 'Hold ID', value: 'gid://shopify/FulfillmentHold/95003' },
      ],
    });

    const ds: StudioDataSource = {
      listFlowSummaries: async () => [{ slug: 'high-value-hold', title: 'High-value order hold', status: 'active' }],
      listFlows: async () => [],
      getFlow: async () => {
        throw new Error('unused');
      },
      saveDraft: async f => f,
      publishFlow: async () => {},
      listRuns: async () => [liveRun],
      getRun: async () => liveRun,
      getRunSteps: async () => liveSteps,
      replayRun: async () => ({}),
      simulateFlow: async () => liveRun,
      listExtensions: async () => [],
    };

    const inspectorHost = await renderDom(
      <RunInspector
        dataSource={ds}
        flowSlug="high-value-hold"
        runId="run-live-confirmed-1"
        selectedNodeId="hold_order"
        onRunChange={() => {}}
        onNodeChange={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(inspectorHost.querySelector('[data-run-provenance="simulated"]')).toBeNull();
    expect(inspectorHost.querySelector('[data-provenance="simulated"]')).toBeNull();
    expect(inspectorHost.querySelector('.studio-run-state [data-tone="ok"]')?.textContent).toBe('Succeeded');

    const receipt = inspectorHost.querySelector('[aria-label="Selected step details"] [data-operation-receipt="live"]');
    expect(receipt).not.toBeNull();
    expect(receipt?.textContent).toContain('Operation Receipt');
    expect(receipt?.querySelector('[data-tone="ok"]')?.textContent).toBe('Live');
    expect(receipt?.textContent).toContain('v4');
    expect(receipt?.textContent).toContain('#1042');
    expect(receipt?.textContent).toContain('gid://shopify/FulfillmentHold/95003');

    await act(async () => active!.root.unmount());
    active!.host.remove();
    active = null;

    mockSearch.set('run', 'run-live-confirmed-1');
    mockApiDataSource.listFlowSummaries.mockResolvedValue([
      { slug: 'high-value-hold', title: 'High-value order hold', status: 'active' },
    ]);
    mockApiDataSource.listRuns.mockResolvedValue([liveRun]);
    mockApiDataSource.getRun.mockResolvedValue(liveRun);
    mockApiDataSource.getRunSteps.mockResolvedValue(liveSteps);

    const runsHost = await renderDom(<RunsPage apiEnabled />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(runsHost.querySelector('[data-run-provenance="simulated"]')).toBeNull();
    const runsReceipt = runsHost.querySelector('[data-operation-receipt="live"]');
    expect(runsReceipt).not.toBeNull();
    expect(runsReceipt?.textContent).toContain('Operation Receipt');
    expect(runsReceipt?.querySelector('[data-tone="ok"]')?.textContent).toBe('Live');
    expect(runsReceipt?.textContent).toContain('v4');
    expect(runsReceipt?.textContent).toContain('#1042');
    expect(runsReceipt?.textContent).toContain('gid://shopify/FulfillmentHold/95003');
  });
});

describe('Migration review publish guard and editable review surfacing', () => {
  function flowWithAllManualReviewLocations(): StudioFlow {
    return {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-migrated-review',
      title: 'Migrated Shopify workflow',
      tenant: { connectProfileSlug: 'default' },
      trigger: {
        id: 'start',
        type: 'webhook',
        title: 'Shopify order created',
        manualReviewRequired: true,
        manualReviewReasons: ['Shopify Flow trigger was approximated as a webhook; verify event payload mapping.'],
      },
      nodes: [
        {
          id: 'check_total',
          type: 'branch',
          title: 'High value order',
          condition: { op: 'gte', path: 'trigger.total', value: 500 },
          manualReviewRequired: true,
          manualReviewReasons: ['Condition path was inferred from Shopify Flow Liquid template.'],
        },
        {
          id: 'config_reviewed_step',
          type: 'noop',
          title: 'Prepare tag update',
          config: {
            manualReviewRequired: true,
            manualReviewReasons: ['Verify order tag list format before activating.'],
          },
        },
        {
          id: 'each_line_item',
          type: 'for_each',
          title: 'Each line item',
          items: { $expr: 'trigger.line_items' },
          body: {
            nodes: [
              {
                id: 'inner_tag',
                type: 'noop',
                title: 'Inspect SKU',
                config: {
                  manualReviewRequired: true,
                  manualReviewReasons: ['Loop item expression needs verification.'],
                },
              },
            ],
            edges: [],
          },
        },
        {
          id: 'embedded_child',
          type: 'subflow',
          title: 'Embedded enrichment',
          flowSlug: 'child-enrichment',
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'child-enrichment',
            title: 'Child enrichment',
            trigger: {
              id: 'sub_start',
              type: 'subflow',
              title: 'Subflow start',
              manualReviewRequired: true,
              manualReviewReasons: ['Subflow input schema requires confirmation.'],
            },
            nodes: [
              {
                id: 'sub_step',
                type: 'noop',
                title: 'Subflow check',
                manualReviewRequired: true,
                manualReviewReasons: ['Subflow fallback behavior requires review.'],
              },
            ],
            edges: [{ from: 'sub_start', port: 'out', to: 'sub_step' }],
          },
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'check_total' },
        { from: 'check_total', port: 'true', to: 'config_reviewed_step' },
        { from: 'config_reviewed_step', port: 'out', to: 'each_line_item' },
        { from: 'each_line_item', port: 'done', to: 'embedded_child' },
      ],
    };
  }

  it('detects manualReviewRequired across trigger, top-level, node.config, for_each.body.nodes, and embedded subflows and blocks Publish until resolved', async () => {
    const flow = flowWithAllManualReviewLocations();

    const items = findManualReviewItems(flow);
    expect(items.map(item => ({ path: item.path, nodeId: item.nodeId, ownerId: item.ownerId }))).toEqual([
      { path: '$.trigger', nodeId: 'start', ownerId: 'start' },
      { path: '$.nodes.0', nodeId: 'check_total', ownerId: 'check_total' },
      { path: '$.nodes.1', nodeId: 'config_reviewed_step', ownerId: 'config_reviewed_step' },
      { path: '$.nodes.2.body.nodes.0', nodeId: 'inner_tag', ownerId: 'each_line_item' },
      { path: '$.nodes.3.definition.trigger', nodeId: 'sub_start', ownerId: 'embedded_child' },
      { path: '$.nodes.3.definition.nodes.0', nodeId: 'sub_step', ownerId: 'embedded_child' },
    ]);

    const validation = validateStudioFlow(flow);
    expect(validation.ok).toBe(false);
    const reviewFindings = validation.findings.filter(f => f.rule === 'MIGRATION_REVIEW_REQUIRED');
    expect(reviewFindings).toHaveLength(6);
    expect(reviewFindings.every(f => f.severity === 'error')).toBe(true);
    expect(validation.findingsByNode.get('start')?.some(f => f.rule === 'MIGRATION_REVIEW_REQUIRED')).toBe(true);
    expect(validation.findingsByNode.get('config_reviewed_step')?.some(f => f.rule === 'MIGRATION_REVIEW_REQUIRED')).toBe(true);
    expect(validation.findingsByNode.get('each_line_item')?.some(f => f.rule === 'MIGRATION_REVIEW_REQUIRED')).toBe(true);
    expect(validation.findingsByNode.get('embedded_child')?.filter(f => f.rule === 'MIGRATION_REVIEW_REQUIRED')).toHaveLength(2);

    const checkReport = buildCheckReport({ flow, validation });
    expect(publishBlocked(checkReport)).toBe(true);
    expect(checkReport.mustFix.filter(f => f.code === 'MIGRATION_REVIEW_REQUIRED')).toHaveLength(6);

    // Even when Check receives a clean validation summary, unresolved manualReviewRequired still blocks publish.
    const rawReport = buildCheckReport({
      flow,
      validation: { ok: true, errorCount: 0, warningCount: 0, findings: [], findingsByNode: new Map(), globalFindings: [] },
    });
    expect(publishBlocked(rawReport)).toBe(true);
    expect(rawReport.mustFix.filter(f => f.code === 'MIGRATION_REVIEW_REQUIRED')).toHaveLength(6);

    // Standalone publish refuses flows with unresolved manualReviewRequired.
    const ds = createStandaloneDataSource();
    await ds.createNewFlow!(flow);
    await expect(ds.publishFlow(flow.slug)).rejects.toThrow(/mark migration items as reviewed/i);

    // Clearing all 6 paths one by one leaves zero MIGRATION_REVIEW_REQUIRED items and preserves migrationPlaceholder if present.
    let cleared = flow;
    for (const item of items) {
      cleared = clearManualReviewAtPath(cleared, item.path);
    }
    expect(findManualReviewItems(cleared)).toEqual([]);
    const clearedValidation = validateStudioFlow(cleared);
    expect(clearedValidation.findings.filter(f => f.rule === 'MIGRATION_REVIEW_REQUIRED')).toEqual([]);

    // Clearing manualReviewRequired never clears migrationPlaceholder on a dual-stamped node.
    const dualFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'dual-marker-flow',
      title: 'Dual marker flow',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        {
          id: 'stub',
          type: 'noop',
          title: 'Legacy placeholder',
          config: {
            migrationPlaceholder: true,
            manualReviewRequired: true,
            manualReviewReasons: ['Needs replacement'],
          },
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'stub' }],
    };
    const afterReviewClear = clearManualReviewAtPath(dualFlow, '$.nodes.0');
    expect(findManualReviewItems(afterReviewClear)).toEqual([]);
    expect(findMigrationPlaceholderNodes(afterReviewClear)).toHaveLength(1);
    expect(publishBlocked(buildCheckReport({ flow: afterReviewClear, validation: validateStudioFlow(afterReviewClear) }))).toBe(true);
  });

  it('blocks Publish in FlowsStudioWorkspace until the developer inspects manualReviewReasons and clicks Mark reviewed', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
    try {
      const reviewFlow: StudioFlow = {
        schema: 'archway.flows.definition.v1',
        slug: 'review-guard-dom',
        title: 'Review guard DOM',
        tenant: { connectProfileSlug: 'default' },
        trigger: {
          id: 'start',
          type: 'manual',
          title: 'Approximated start',
          manualReviewRequired: true,
          manualReviewReasons: ['Shopify Flow trigger was approximated as manual; verify event mapping.'],
        },
        nodes: [
          {
            id: 'step_one',
            type: 'noop',
            title: 'Migrated step',
            config: {
              manualReviewRequired: true,
              manualReviewReasons: ['Verify Liquid-to-expression conversion on order tags.'],
            },
          },
        ],
        edges: [{ from: 'start', port: 'out', to: 'step_one' }],
      };

      const saveDraft = vi.fn(async (next: StudioFlow) => next);
      const publishFlow = vi.fn(async () => undefined);
      const ds: StudioDataSource = {
        listFlowSummaries: async () => [{ slug: reviewFlow.slug, title: reviewFlow.title, status: 'draft' }],
        listFlows: async () => [reviewFlow],
        getFlow: async () => reviewFlow,
        saveDraft,
        publishFlow,
        listRuns: async () => [],
        getRun: async () => {
          throw new Error('unused');
        },
        getRunSteps: async () => [],
        replayRun: async () => ({}),
        simulateFlow: async () => ({ id: 'dry-1', flowSlug: reviewFlow.slug, status: 'succeeded', dryRun: true, steps: [] }),
        listExtensions: async () => [],
      };

      const host = await renderDom(
        <FlowsStudioWorkspace initialFlow={reviewFlow} dataSource={ds} initialQuery={{ mode: 'edit' }} />,
      );

      // Banner surfaces the blocking manual review items.
      const banner = host.querySelector('[data-migration-review-banner]');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain('2 migration items require manual review before publishing.');

      // Pressing Publish opens Check with MIGRATION_REVIEW_REQUIRED under Must fix and does NOT publish.
      const publishBtn = Array.from(host.querySelectorAll('button')).find(btn => btn.textContent?.trim() === 'Publish')!;
      expect(publishBtn).toBeDefined();
      await act(async () => publishBtn.click());
      const mustFixSection = host.querySelector('[aria-label="Must fix"]');
      expect(mustFixSection).not.toBeNull();
      expect(mustFixSection?.textContent).toContain('Shopify Flow trigger was approximated as manual; verify event mapping.');
      expect(mustFixSection?.textContent).toContain('Verify Liquid-to-expression conversion on order tags.');
      expect(publishFlow).not.toHaveBeenCalled();

      // Open trigger via the banner's Review step button, verify exact reasons, and click Mark reviewed.
      const reviewBtn = Array.from(banner!.querySelectorAll('button')).find(btn => btn.textContent?.trim() === 'Review step')!;
      await act(async () => reviewBtn.click());
      const triggerReviewBox = host.querySelector('[data-migration-review="required"]');
      expect(triggerReviewBox).not.toBeNull();
      expect(triggerReviewBox?.textContent).toContain('Shopify Flow trigger was approximated as manual; verify event mapping.');
      const markTriggerReviewed = Array.from(triggerReviewBox!.querySelectorAll('button')).find(
        btn => btn.textContent?.trim() === 'Mark reviewed',
      )!;
      await act(async () => markTriggerReviewed.click());

      // One item remains: Publish is still blocked!
      const remainingBanner = host.querySelector('[data-migration-review-banner]');
      expect(remainingBanner).not.toBeNull();
      expect(remainingBanner?.textContent).toContain('Verify Liquid-to-expression conversion on order tags.');
      await act(async () => publishBtn.click());
      expect(publishFlow).not.toHaveBeenCalled();

      // Open the remaining step via Review step, verify its reason, and click Mark reviewed.
      const reviewStepBtn = Array.from(host.querySelector('[data-migration-review-banner]')!.querySelectorAll('button')).find(
        btn => btn.textContent?.trim() === 'Review step',
      )!;
      await act(async () => reviewStepBtn.click());
      const stepReviewBox = host.querySelector('[data-migration-review="required"]');
      expect(stepReviewBox?.textContent).toContain('Verify Liquid-to-expression conversion on order tags.');
      const markStepReviewed = Array.from(stepReviewBox!.querySelectorAll('button')).find(
        btn => btn.textContent?.trim() === 'Mark reviewed',
      )!;
      await act(async () => markStepReviewed.click());

      // All review markers cleared -> banner disappears and Publish confirmation opens and publishes cleanly.
      expect(host.querySelector('[data-migration-review-banner]')).toBeNull();
      expect(host.querySelector('[data-migration-review="required"]')).toBeNull();

      await act(async () => publishBtn.click());
      const confirmDialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
      expect(confirmDialog).not.toBeNull();
      const confirmPublishBtn = Array.from(confirmDialog!.querySelectorAll('button')).find(
        btn => btn.textContent?.trim() === 'Publish',
      )!;
      await act(async () => confirmPublishBtn.click());
      expect(publishFlow).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Provider capability and template readiness across catalog, demo, and live discovery', () => {
  it('never treats an unconfigured curated catalog fallback as Connected when live discovery is empty or fails', () => {
    const emptyDiscovery = normalizeConnectDiscovery({
      liveAvailable: true,
      tools: [],
      skippedCount: 0,
      truncated: false,
    });
    expect(emptyDiscovery.status).toBe('empty');

    const failedDiscovery = normalizeConnectDiscovery({
      liveAvailable: false,
      tools: [],
      skippedCount: 0,
      truncated: false,
      reason: 'connect_discovery_unavailable',
    });
    expect(failedDiscovery.status).toBe('failed');

    const catalogCount = exportTop25ConnectTools().length;
    expect(catalogCount).toBeGreaterThanOrEqual(60);

    // Workspace-level capability with empty or failed discovery NEVER claims Connected.
    const emptyWorkspaceCap = classifyProviderCapability({ liveDiscovery: emptyDiscovery });
    expect(emptyWorkspaceCap.state).toBe('configuration_required');
    expect(emptyWorkspaceCap.label).toBe(PROVIDER_CAPABILITY_LABELS.configuration_required);
    expect(emptyWorkspaceCap.label).toBe('Configuration required');
    expect(emptyWorkspaceCap.label).not.toBe('Connected');
    expect(emptyWorkspaceCap.liveToolCount).toBe(0);
    expect(emptyWorkspaceCap.catalogToolCount).toBe(catalogCount);

    const failedWorkspaceCap = classifyProviderCapability({ liveDiscovery: failedDiscovery });
    expect(failedWorkspaceCap.state).toBe('configuration_required');
    expect(failedWorkspaceCap.label).toBe('Configuration required');

    // Catalog-only template (Stripe dispute triage) with empty discovery -> Configuration required + needs_account.
    const stripeTpl = getStudioTemplate('stripe-dispute-poll-triage')!;
    const emptyAssessment = classifyTemplateReadiness(stripeTpl, {
      standaloneMode: true,
      liveDiscovery: emptyDiscovery,
    });
    expect(emptyAssessment.state).toBe('needs_account');
    expect(emptyAssessment.providerCapability.state).toBe('configuration_required');
    expect(emptyAssessment.providerCapability.label).toBe('Configuration required');

    // Estate-only template -> Requires paired Connect / external service.
    const commerceTpl = getStudioTemplate('commerce-high-value-order-hold')!;
    const estateAssessment = classifyTemplateReadiness(commerceTpl, {
      standaloneMode: true,
      liveDiscovery: emptyDiscovery,
    });
    expect(estateAssessment.state).toBe('needs_integration');
    expect(estateAssessment.providerCapability.state).toBe('unsupported');
    expect(estateAssessment.providerCapability.label).toBe('Requires paired Connect / external service');

    // Demo-mode discovery returning the template's required tools -> Demo mode (NOT Connected).
    const stripeRequired = stripeTpl.definition.nodes
      .map(n => (typeof (n as Record<string, unknown>).tool === 'string' ? String((n as Record<string, unknown>).tool) : ''))
      .filter(Boolean);
    const triggerSource = (stripeTpl.definition.trigger as Record<string, unknown>).source as Record<string, unknown> | undefined;
    if (typeof triggerSource?.tool === 'string') stripeRequired.push(triggerSource.tool);
    const discoveredTools: PinnedConnectToolDescriptor[] = [...new Set(stripeRequired)].map(name => ({
      name,
      description: `Tool ${name}`,
      inputSchema: { type: 'object', properties: {} },
    }));

    const demoDiscovery = normalizeConnectDiscovery({
      liveAvailable: true,
      demoMode: true,
      tools: discoveredTools,
      skippedCount: 0,
      truncated: false,
    });
    expect(demoDiscovery.status).toBe('demo');
    const demoAssessment = classifyTemplateReadiness(stripeTpl, {
      standaloneMode: true,
      liveDiscovery: demoDiscovery,
    });
    expect(demoAssessment.state).toBe('ready_to_simulate');
    expect(demoAssessment.label).toBe('Ready to simulate');
    expect(demoAssessment.label).not.toBe('Ready to activate');
    expect(demoAssessment.providerCapability.state).toBe('demo');
    expect(demoAssessment.providerCapability.label).toBe('Demo mode');
    expect(demoAssessment.providerCapability.label).not.toBe('Connected');

    // Explicit demoMode: true option also classifies as Ready to simulate and never Ready to activate.
    const directDemoAssessment = classifyTemplateReadiness(stripeTpl, {
      standaloneMode: true,
      demoMode: true,
    });
    expect(directDemoAssessment.state).toBe('ready_to_simulate');
    expect(directDemoAssessment.label).toBe('Ready to simulate');
    expect(directDemoAssessment.label).not.toBe('Ready to activate');

    // Live non-demo discovery returning the template's required tools -> Ready to activate + Connected,
    // while unreturned built-in templates stay Configure accounts and catalog-only templates stay External integration required.
    const liveDiscovery = normalizeConnectDiscovery({
      liveAvailable: true,
      tools: discoveredTools,
      skippedCount: 0,
      truncated: false,
    });
    expect(liveDiscovery.status).toBe('live');
    const connectedAssessment = classifyTemplateReadiness(stripeTpl, {
      standaloneMode: true,
      liveDiscovery,
    });
    expect(connectedAssessment.state).toBe('ready');
    expect(connectedAssessment.label).toBe('Ready to activate');
    expect(connectedAssessment.providerCapability.state).toBe('connected');
    expect(connectedAssessment.providerCapability.label).toBe('Connected');

    // Built-in executable sibling absent from live discovery -> Configure accounts + Configuration required.
    const shopifyTpl = getStudioTemplate('ops-assistant-chat-triage')!;
    const unconfiguredExecutableSibling = classifyTemplateReadiness(shopifyTpl, {
      standaloneMode: true,
      liveDiscovery,
    });
    expect(unconfiguredExecutableSibling.state).toBe('needs_account');
    expect(unconfiguredExecutableSibling.label).toBe('Configure accounts');
    expect(unconfiguredExecutableSibling.providerCapability.state).toBe('configuration_required');
    expect(unconfiguredExecutableSibling.providerCapability.label).toBe('Configuration required');

    // Built-in executable sibling (linear_create_issue, now part of the 25 built-in providers)
    // absent from live discovery -> Configure accounts + Configuration required.
    const linearTpl = getStudioTemplate('support-intake-form-routing')!;
    const linearSibling = classifyTemplateReadiness(linearTpl, {
      standaloneMode: true,
      liveDiscovery,
    });
    expect(linearSibling.state).toBe('needs_account');
    expect(linearSibling.label).toBe('Configure accounts');
    expect(linearSibling.providerCapability.state).toBe('configuration_required');
    expect(linearSibling.providerCapability.label).toBe('Configuration required');

    // Estate-only sibling (`commerce_get_order`, no built-in standalone handler) absent from live discovery
    // -> External integration required + unsupported.
    const estateTpl = getStudioTemplate('commerce-high-value-order-hold')!;
    const estateSibling = classifyTemplateReadiness(estateTpl, {
      standaloneMode: true,
      liveDiscovery,
    });
    expect(estateSibling.state).toBe('needs_integration');
    expect(estateSibling.label).toBe('External integration required');
    expect(estateSibling.providerCapability.state).toBe('unsupported');
    expect(estateSibling.providerCapability.label).toBe('Requires paired Connect / external service');
  });

  it('renders Configuration required (never Connected) in TemplatesPage when live Connect discovery returns zero tools or fails, and renders Demo mode / Connected accurately', async () => {
    mockApiDataSource.listExtensions.mockResolvedValue(PROVIDER_MANIFESTS as unknown as ExtensionManifest[]);
    mockApiDataSource.listConnectTools.mockResolvedValue({
      liveAvailable: true,
      tools: [],
      skippedCount: 0,
      truncated: false,
    });

    const emptyHost = await renderDom(<TemplatesPage apiEnabled />);
    const emptyBanner = emptyHost.querySelector('[data-workspace-provider-state]');
    expect(emptyBanner?.getAttribute('data-workspace-provider-state')).toBe('configuration_required');
    expect(emptyBanner?.textContent).toContain('Configuration required');
    expect(emptyBanner?.textContent).not.toContain('Connected');

    // Unconfigured live discovery should NOT show any Connected badge and should NOT trap user on an empty Ready tab.
    const emptyRows = Array.from(emptyHost.querySelectorAll('[role="row"] [role="cell"]:first-child'));
    expect(emptyRows.length).toBeGreaterThan(0);
    expect(emptyHost.querySelectorAll('[data-provider-state="connected"]')).toHaveLength(0);
    expect(emptyHost.querySelectorAll('[data-provider-state="configuration_required"]').length).toBeGreaterThan(0);
    expect(emptyRows[0]!.textContent).toContain('Configuration required');
    expect(emptyRows[0]!.textContent).not.toContain('Connected');

    // Unmount and verify Demo mode discovery.
    await act(async () => active!.root.unmount());
    active!.host.remove();
    active = null;

    const stripeTpl = getStudioTemplate('stripe-dispute-poll-triage')!;
    const stripeTools: PinnedConnectToolDescriptor[] = exportTop25ConnectTools()
      .filter(tool => tool.connectorSlug === 'stripe' || tool.connectorSlug === 'slack')
      .map(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        schemaHash: tool.schemaHash,
      }));
    mockApiDataSource.listConnectTools.mockResolvedValue({
      liveAvailable: true,
      demoMode: true,
      tools: stripeTools,
      skippedCount: 0,
      truncated: false,
    });

    const demoHost = await renderDom(<TemplatesPage apiEnabled />);
    expect(demoHost.querySelector('[data-workspace-provider-state]')?.getAttribute('data-workspace-provider-state')).toBe('demo');
    expect(demoHost.querySelector('[data-workspace-provider-state]')?.textContent).toContain('Demo mode');
    const simulateTab = Array.from(demoHost.querySelectorAll('button')).find(btn =>
      btn.textContent?.startsWith('Ready to simulate'),
    );
    const liveReadyTab = Array.from(demoHost.querySelectorAll('button')).find(btn =>
      btn.textContent?.startsWith('Ready to activate'),
    );
    expect(simulateTab?.getAttribute('aria-pressed')).toBe('true');
    expect(liveReadyTab?.textContent).toContain('0');
    expect(demoHost.querySelectorAll('[data-readiness-state="ready_to_simulate"]').length).toBeGreaterThan(0);
    expect(demoHost.querySelectorAll('[data-readiness-state="ready"]')).toHaveLength(0);
    expect(demoHost.querySelectorAll('[data-provider-state="demo"]').length).toBeGreaterThan(0);
    expect(demoHost.querySelectorAll('[data-provider-state="connected"]')).toHaveLength(0);
    expect(demoHost.textContent).toContain(stripeTpl.title);
    for (const badge of demoHost.querySelectorAll('[data-readiness-state]')) {
      expect(badge.textContent).toBe('Ready to simulate');
      expect(badge.textContent).not.toBe('Ready to activate');
    }

    // Demo-only templates are never mixed into the live Ready to activate filter, and empty state guides back cleanly.
    await act(async () => liveReadyTab!.click());
    expect(demoHost.querySelectorAll('[role="row"] [role="cell"]:first-child')).toHaveLength(0);
    expect(demoHost.textContent).toContain('No live ready-to-activate templates match these filters');
    const backToSimulateBtn = Array.from(demoHost.querySelectorAll('button')).find(btn =>
      btn.textContent?.trim() === 'Show ready to simulate',
    );
    expect(backToSimulateBtn).toBeDefined();
    await act(async () => backToSimulateBtn!.click());
    expect(demoHost.querySelectorAll('[data-readiness-state="ready_to_simulate"]').length).toBeGreaterThan(0);

    // Unmount and verify Live Connected discovery + custom profile forwarding.
    await act(async () => active!.root.unmount());
    active!.host.remove();
    active = null;

    mockApiDataSource.listConnectTools.mockResolvedValue({
      liveAvailable: true,
      profile: 'store-primary',
      tools: stripeTools,
      skippedCount: 0,
      truncated: false,
    });

    const liveHost = await renderDom(<TemplatesPage apiEnabled connectProfileSlug="store-primary" />);
    expect(mockApiDataSource.listConnectTools).toHaveBeenLastCalledWith('store-primary');
    expect(liveHost.querySelector('[data-workspace-provider-state]')?.getAttribute('data-workspace-provider-state')).toBe('connected');
    expect(liveHost.querySelector('[data-workspace-provider-state]')?.getAttribute('data-connect-profile')).toBe('store-primary');
    expect(liveHost.querySelector('[data-workspace-provider-state]')?.textContent).toContain('Connected');
    expect(liveHost.querySelectorAll('[data-readiness-state="ready"]').length).toBeGreaterThan(0);
    expect(liveHost.querySelectorAll('[data-readiness-state="ready_to_simulate"]')).toHaveLength(0);
    expect(liveHost.querySelectorAll('[data-provider-state="connected"]').length).toBeGreaterThan(0);
    for (const badge of liveHost.querySelectorAll('[data-readiness-state]')) {
      expect(badge.textContent).toBe('Ready to activate');
    }
  });

  it('gracefully consumes STANDALONE_SHOPIFY_RECIPE_CATALOG whether absent, 4 entries, or 10 entries', () => {
    expect(readStandaloneShopifyRecipeTemplates({})).toEqual([]);

    const makeRecipes = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        slug: `shopify-standalone-recipe-${idx + 1}`,
        title: `Shopify Recipe ${idx + 1}`,
        summary: `Automated Shopify workflow ${idx + 1}`,
        category: 'orders',
        connectors: ['shopify'],
        buildDefinition: () => ({
          schema: 'archway.flows.definition.v1',
          slug: `shopify-standalone-recipe-${idx + 1}`,
          title: `Shopify Recipe ${idx + 1}`,
          trigger: { id: 'start', type: 'webhook', provider: 'shopify' },
          nodes: [{ id: 'done', type: 'noop', title: 'Done' }],
          edges: [{ from: 'start', port: 'out', to: 'done' }],
        }),
      }));

    const four = readStandaloneShopifyRecipeTemplates({ STANDALONE_SHOPIFY_RECIPE_CATALOG: makeRecipes(4) });
    expect(four).toHaveLength(4);
    expect(four[0]?.slug).toBe('shopify-standalone-recipe-1');

    const ten = readStandaloneShopifyRecipeTemplates({ STANDALONE_SHOPIFY_RECIPE_CATALOG: makeRecipes(10) });
    expect(ten).toHaveLength(10);
    expect(ten[9]?.slug).toBe('shopify-standalone-recipe-10');
  });
});

describe('Demo mode normalization and 25-provider / 88-tool standalone executable capability classification', () => {
  function buildSimulatedBuiltinTools(): PinnedConnectToolDescriptor[] {
    return exportTop25ConnectTools()
      .filter(tool => BUILT_IN_EXECUTABLE_PROVIDERS.has(tool.connectorSlug))
      .map<PinnedConnectToolDescriptor>(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        schemaHash: tool.schemaHash,
      }));
  }

  it('classifies demo-mode discovery payloads as Ready to simulate and Demo mode, never Ready to activate or Connected', async () => {
    const builtinTools = buildSimulatedBuiltinTools();
    expect(builtinTools).toHaveLength(88);

    // Direct normalizeConnectDiscovery + classifyProviderCapability (workspace & tool level).
    const directNormalized = normalizeConnectDiscovery({
      available: true,
      demoMode: true,
      runtimeMode: 'demo',
      tools: builtinTools,
    });
    expect(directNormalized.status).toBe('demo');
    expect(directNormalized.demoMode).toBe(true);
    expect(directNormalized.runtimeMode).toBe('demo');
    expect(directNormalized.tools).toHaveLength(88);

    const workspaceCap = classifyProviderCapability({ liveDiscovery: directNormalized });
    expect(workspaceCap.state).toBe('demo');
    expect(workspaceCap.label).toBe('Demo mode');
    expect(workspaceCap.label).not.toBe('Connected');
    expect(workspaceCap.liveToolCount).toBe(88);

    const shopifyToolCap = classifyProviderCapability({
      requiredTools: ['shopify_get_order'],
      liveDiscovery: directNormalized,
    });
    expect(shopifyToolCap.state).toBe('demo');
    expect(shopifyToolCap.label).toBe('Demo mode');
    expect(shopifyToolCap.label).not.toBe('Connected');

    const shopifyTemplateReadiness = classifyTemplateReadiness(getStudioTemplate('ops-assistant-chat-triage')!, {
      standaloneMode: true,
      liveDiscovery: directNormalized,
    });
    expect(shopifyTemplateReadiness.state).toBe('ready_to_simulate');
    expect(shopifyTemplateReadiness.label).toBe('Ready to simulate');
    expect(shopifyTemplateReadiness.label).not.toBe('Ready to activate');
    expect(shopifyTemplateReadiness.providerCapability.state).toBe('demo');
    expect(shopifyTemplateReadiness.providerCapability.label).toBe('Demo mode');
    expect(shopifyTemplateReadiness.providerCapability.label).not.toBe('Connected');

    // End-to-end through FlowsApiClient + createApiDataSource across every demo/runtimeMode response shape.
    const demoPayloads: Array<Record<string, unknown>> = [
      { available: true, demoMode: true, runtimeMode: 'demo', tools: builtinTools },
      { liveAvailable: true, demoMode: true, runtimeMode: 'demo', tools: builtinTools },
      { live_available: true, demo_mode: true, runtime_mode: 'demo', tools: builtinTools },
      { liveAvailable: true, runtimeMode: 'demo', tools: builtinTools },
      { liveAvailable: true, runtime_mode: 'demo', tools: builtinTools },
      { liveAvailable: true, _meta: { mode: 'demo' }, tools: builtinTools },
      { liveAvailable: true, _meta: { demoMode: true }, tools: builtinTools },
      { liveAvailable: true, _meta: { simulated: true }, tools: builtinTools },
    ];

    for (const payload of demoPayloads) {
      const client = new FlowsApiClient({
        baseUrl: '/api/flows',
        fetch: async () => new Response(JSON.stringify(payload), { status: 200 }),
      });
      const ds = createApiDataSource(client);
      const discovered = await ds.listConnectTools!('default');
      expect(discovered.liveAvailable).toBe(true);
      expect(discovered.demoMode).toBe(true);
      expect(discovered.runtimeMode).toBe('demo');
      expect(discovered.tools).toHaveLength(88);

      const normalized = normalizeConnectDiscovery(discovered);
      expect(normalized.status).toBe('demo');
      expect(normalized.demoMode).toBe(true);
      expect(normalized.runtimeMode).toBe('demo');

      const cap = classifyProviderCapability({ liveDiscovery: normalized });
      expect(cap.state).toBe('demo');
      expect(cap.label).toBe('Demo mode');
      expect(cap.label).not.toBe('Connected');

      const toolCap = classifyProviderCapability({
        requiredTools: ['shopify_get_order'],
        liveDiscovery: normalized,
      });
      expect(toolCap.state).toBe('demo');
      expect(toolCap.label).toBe('Demo mode');
    }

    // TemplatesPage rendered with { available: true, demoMode: true, runtimeMode: 'demo', tools: [...88 tools] }
    // defaults to Ready to simulate and renders Demo mode with ZERO Ready to activate or Connected badges.
    mockApiDataSource.listExtensions.mockResolvedValue(PROVIDER_MANIFESTS as unknown as ExtensionManifest[]);
    mockApiDataSource.listConnectTools.mockResolvedValue({
      liveAvailable: true,
      available: true,
      demoMode: true,
      runtimeMode: 'demo',
      tools: builtinTools,
      skippedCount: 0,
      truncated: false,
    });
    const host = await renderDom(<TemplatesPage apiEnabled />);
    expect(host.querySelector('[data-workspace-provider-state]')?.getAttribute('data-workspace-provider-state')).toBe('demo');
    expect(host.querySelector('[data-workspace-provider-state]')?.textContent).toContain('Demo mode');
    expect(host.querySelectorAll('[data-readiness-state="ready_to_simulate"]').length).toBeGreaterThan(0);
    expect(host.querySelectorAll('[data-readiness-state="ready"]')).toHaveLength(0);
    expect(host.querySelectorAll('[data-provider-state="demo"]').length).toBeGreaterThan(0);
    expect(host.querySelectorAll('[data-provider-state="connected"]')).toHaveLength(0);
  });

  it('classifies all 25 Top-25 providers (88 tools) as built-in executable with 0 catalog-only Top-25 tools, while external/estate tools stay unsupported', () => {
    expect([...BUILT_IN_EXECUTABLE_PROVIDERS].sort()).toEqual([
      'airtable',
      'attentive',
      'github',
      'google_sheets',
      'gorgias',
      'http_webhook',
      'hubspot',
      'intercom',
      'jira',
      'klaviyo',
      'linear',
      'loop_returns',
      'notion',
      'postgres',
      'postmark',
      'recharge',
      'resend',
      'salesforce',
      'segment',
      'shipstation',
      'shopify',
      'slack',
      'stripe',
      'twilio',
      'zendesk',
    ]);
    expect(BUILT_IN_EXECUTABLE_PROVIDERS.size).toBe(25);
    expect(STANDALONE_EXECUTABLE_TOOL_NAMES.size).toBe(88);
    expect(CATALOG_ONLY_TOOL_NAMES.size).toBe(0);
    expect(STANDALONE_EXECUTABLE_TOOL_NAMES.has('shopify_get_order')).toBe(true);
    expect(STANDALONE_EXECUTABLE_TOOL_NAMES.has('postmark_send_email')).toBe(true);
    expect(STANDALONE_EXECUTABLE_TOOL_NAMES.has('linear_create_issue')).toBe(true);

    const emptyDiscovery = normalizeConnectDiscovery({
      liveAvailable: true,
      tools: [],
      skippedCount: 0,
      truncated: false,
    });

    // postmark_send_email is now a built-in executable provider -> configuration_required when unconfigured.
    const postmarkCap = classifyProviderCapability({
      requiredTools: ['postmark_send_email'],
      liveDiscovery: emptyDiscovery,
    });
    expect(postmarkCap.state).toBe('configuration_required');
    expect(postmarkCap.label).toBe('Configuration required');
    expect(postmarkCap.missingLiveTools).toEqual(['postmark_send_email']);
    expect(postmarkCap.unsupportedTools).toEqual([]);

    const postmarkTemplate = {
      apps: ['postmark'],
      definition: {
        schema: 'archway.flows.definition.v1',
        slug: 'postmark-receipt-email',
        title: 'Postmark receipt email',
        trigger: { id: 'start', type: 'manual' },
        nodes: [{ id: 'send_receipt', type: 'connect_tool', tool: 'postmark_send_email' }],
        edges: [{ from: 'start', port: 'out', to: 'send_receipt' }],
      } as unknown as Parameters<typeof classifyTemplateReadiness>[0]['definition'],
    };
    const postmarkReadiness = classifyTemplateReadiness(postmarkTemplate, {
      standaloneMode: true,
      liveDiscovery: emptyDiscovery,
    });
    expect(postmarkReadiness.state).toBe('needs_account');
    expect(postmarkReadiness.label).toBe('Configure accounts');
    expect(postmarkReadiness.providerCapability.state).toBe('configuration_required');
    expect(postmarkReadiness.providerCapability.label).toBe('Configuration required');
    expect(postmarkReadiness.missingTools).toEqual([]);

    // Custom / estate tool with no built-in standalone handler -> unsupported (NEVER Configuration required).
    const externalCap = classifyProviderCapability({
      requiredTools: ['custom_erp_sync'],
      liveDiscovery: emptyDiscovery,
    });
    expect(externalCap.state).toBe('unsupported');
    expect(externalCap.label).toBe('Requires paired Connect / external service');
    expect(externalCap.label).not.toBe('Configuration required');
    expect(externalCap.unsupportedTools).toEqual(['custom_erp_sync']);
    expect(externalCap.reason).toMatch(/no built-in standalone handler/i);

    const externalTemplate = {
      apps: ['custom_erp'],
      definition: {
        schema: 'archway.flows.definition.v1',
        slug: 'custom-erp-sync',
        title: 'Custom ERP sync',
        trigger: { id: 'start', type: 'manual' },
        nodes: [{ id: 'sync_erp', type: 'connect_tool', tool: 'custom_erp_sync' }],
        edges: [{ from: 'start', port: 'out', to: 'sync_erp' }],
      } as unknown as Parameters<typeof classifyTemplateReadiness>[0]['definition'],
    };
    const externalReadiness = classifyTemplateReadiness(externalTemplate, {
      standaloneMode: true,
      liveDiscovery: emptyDiscovery,
    });
    expect(externalReadiness.state).toBe('needs_integration');
    expect(externalReadiness.label).toBe('External integration required');
    expect(externalReadiness.providerCapability.state).toBe('unsupported');
    expect(externalReadiness.providerCapability.label).toBe('Requires paired Connect / external service');
    expect(externalReadiness.missingTools).toEqual(['custom_erp_sync']);

    // shopify_get_order (built-in executable, absent from live discovery) -> configuration_required.
    const shopifyCap = classifyProviderCapability({
      requiredTools: ['shopify_get_order'],
      liveDiscovery: emptyDiscovery,
    });
    expect(shopifyCap.state).toBe('configuration_required');
    expect(shopifyCap.label).toBe('Configuration required');
    expect(shopifyCap.missingLiveTools).toEqual(['shopify_get_order']);
    expect(shopifyCap.unsupportedTools).toEqual([]);

    const shopifyReadiness = classifyTemplateReadiness(getStudioTemplate('ops-assistant-chat-triage')!, {
      standaloneMode: true,
      liveDiscovery: emptyDiscovery,
    });
    expect(shopifyReadiness.state).toBe('needs_account');
    expect(shopifyReadiness.label).toBe('Configure accounts');
    expect(shopifyReadiness.providerCapability.state).toBe('configuration_required');
    expect(shopifyReadiness.providerCapability.label).toBe('Configuration required');
  });

  it('treats non-live or unrecognized runtimeMode (e.g. catalog) as configuration_required / needs_account while keeping explicit live and legacy live discovery connected', async () => {
    const builtinTools = buildSimulatedBuiltinTools();
    const shopifyTpl = getStudioTemplate('ops-assistant-chat-triage')!;

    for (const nonLiveMode of ['catalog', 'offline', 'unrecognized_mode']) {
      const normalized = normalizeConnectDiscovery({
        available: true,
        demoMode: false,
        runtimeMode: nonLiveMode,
        tools: builtinTools,
      });
      expect(normalized.status).toBe('unknown');
      expect(normalized.tools).toEqual([]);
      expect(normalized.runtimeMode).toBe(nonLiveMode);

      const workspaceCap = classifyProviderCapability({ liveDiscovery: normalized });
      expect(workspaceCap.state).toBe('configuration_required');
      expect(workspaceCap.label).toBe('Configuration required');
      expect(workspaceCap.label).not.toBe('Connected');

      const toolCap = classifyProviderCapability({
        requiredTools: ['shopify_get_order'],
        liveDiscovery: normalized,
      });
      expect(toolCap.state).toBe('configuration_required');
      expect(toolCap.label).toBe('Configuration required');

      const readiness = classifyTemplateReadiness(shopifyTpl, {
        standaloneMode: true,
        liveDiscovery: normalized,
      });
      expect(readiness.state).toBe('needs_account');
      expect(readiness.label).toBe('Configure accounts');
      expect(readiness.label).not.toBe('Ready to activate');
      expect(readiness.providerCapability.state).toBe('configuration_required');
      expect(readiness.providerCapability.label).toBe('Configuration required');

      // Even if a caller passes a direct LiveConnectDiscoveryInfo with status: 'live' + non-live runtimeMode.
      const directReadiness = classifyTemplateReadiness(shopifyTpl, {
        standaloneMode: true,
        liveDiscovery: {
          status: 'live',
          demoMode: false,
          runtimeMode: nonLiveMode,
          tools: builtinTools,
        },
      });
      expect(directReadiness.state).toBe('needs_account');
      expect(directReadiness.providerCapability.state).toBe('configuration_required');
    }

    // Explicit runtimeMode: 'live' AND legacy live discovery (no runtimeMode) both report Connected / Ready to activate.
    for (const livePayload of [
      { available: true, demoMode: false, runtimeMode: 'live', tools: builtinTools },
      { liveAvailable: true, tools: builtinTools },
    ]) {
      const liveNormalized = normalizeConnectDiscovery(livePayload);
      expect(liveNormalized.status).toBe('live');
      const cap = classifyProviderCapability({
        requiredTools: ['shopify_get_order'],
        liveDiscovery: liveNormalized,
      });
      expect(cap.state).toBe('connected');
      expect(cap.label).toBe('Connected');

      const readiness = classifyTemplateReadiness(shopifyTpl, {
        standaloneMode: true,
        liveDiscovery: liveNormalized,
      });
      expect(readiness.state).toBe('ready');
      expect(readiness.label).toBe('Ready to activate');
      expect(readiness.providerCapability.state).toBe('connected');
      expect(readiness.providerCapability.label).toBe('Connected');
    }

    // TemplatesPage with catalog runtimeMode renders Configuration required and ZERO Connected or Ready to activate badges.
    mockApiDataSource.listExtensions.mockResolvedValue(PROVIDER_MANIFESTS as unknown as ExtensionManifest[]);
    mockApiDataSource.listConnectTools.mockResolvedValue({
      liveAvailable: true,
      available: true,
      demoMode: false,
      runtimeMode: 'catalog',
      tools: builtinTools,
      skippedCount: 0,
      truncated: false,
    });
    const host = await renderDom(<TemplatesPage apiEnabled />);
    expect(host.querySelector('[data-workspace-provider-state]')?.getAttribute('data-workspace-provider-state')).toBe(
      'configuration_required',
    );
    expect(host.querySelector('[data-workspace-provider-state]')?.textContent).toContain('Configuration required');
    expect(host.querySelector('[data-workspace-provider-state]')?.textContent).not.toContain('Connected');
    expect(host.querySelectorAll('[data-readiness-state="ready"]')).toHaveLength(0);
    expect(host.querySelectorAll('[data-provider-state="connected"]')).toHaveLength(0);
    expect(host.querySelectorAll('[data-readiness-state="needs_account"]').length).toBeGreaterThan(0);
  });
});

describe('Guided merchant configuration checklist and pre-activation summary', () => {
  function sampleMerchantFlow(overrides?: {
    channel?: string;
    fromEmail?: string;
    toEmail?: string;
    nestedChannel?: string;
    subflowEmail?: string;
  }): StudioFlow {
    const channel = overrides?.channel ?? '#ops-orders';
    const fromEmail = overrides?.fromEmail ?? 'billing@store.example';
    const toEmail = overrides?.toEmail ?? 'concierge@store.example';
    const nestedChannel = overrides?.nestedChannel ?? '#ops-fulfillment';
    const subflowEmail = overrides?.subflowEmail ?? 'alerts@example.com';
    return {
      schema: 'archway.flows.definition.v1',
      slug: 'merchant-vip-order-ops',
      title: 'VIP Order Ops',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'webhook', provider: 'shopify' },
      nodes: [
        {
          id: 'lookup_order',
          type: 'query',
          title: 'Lookup order',
          tool: 'shopify_get_order',
          sideEffects: 'none',
          args: { order_id: { $expr: 'trigger.order_id' } },
        },
        {
          id: 'fetch_status',
          type: 'http_request',
          title: 'Read carrier status',
          method: 'GET',
          url: 'https://api.example.com/v1/status',
          sideEffects: 'none',
        },
        {
          id: 'notify_ops',
          type: 'connect_tool',
          title: 'Notify ops in Slack',
          tool: 'slack_post_message',
          sideEffects: 'idempotent',
          args: {
            channel,
            text: { $expr: 'trigger.order_id' },
          },
        },
        {
          id: 'send_receipt',
          type: 'connect_tool',
          title: 'Email concierge team',
          tool: 'resend_send_email',
          sideEffects: 'non_idempotent',
          args: {
            from: fromEmail,
            to: toEmail,
            subject: 'High-value order review',
          },
        },
        {
          id: 'sync_erp',
          type: 'http_request',
          title: 'Post order to ERP',
          method: 'POST',
          url: 'https://erp.acme.shop/orders',
        },
        {
          id: 'each_item',
          type: 'for_each',
          title: 'Each line item',
          items: { $expr: 'steps.lookup_order.output.items' },
          body: {
            nodes: [
              {
                id: 'approve_line',
                type: 'approval',
                title: 'Approve line override',
                ledgerAction: 'shopify.refund',
                target: { $expr: 'loop.item.id' },
                expiresInSec: 3600,
              },
              {
                id: 'notify_fulfillment',
                type: 'connect_tool',
                title: 'Alert warehouse',
                tool: 'slack_post_message',
                sideEffects: 'idempotent',
                args: {
                  channel: nestedChannel,
                  text: 'Line item approved',
                },
              },
            ],
            edges: [{ from: 'approve_line', port: 'approved', to: 'notify_fulfillment' }],
          },
        },
        {
          id: 'escalate_subflow',
          type: 'subflow',
          title: 'Escalation subflow',
          definition: {
            trigger: { id: 'sub_start', type: 'manual' },
            nodes: [
              {
                id: 'sub_notify',
                type: 'connect_tool',
                title: 'Email escalations',
                tool: 'resend_send_email',
                sideEffects: 'non_idempotent',
                args: {
                  to: subflowEmail,
                  subject: 'Escalation',
                },
              },
            ],
            edges: [{ from: 'sub_start', port: 'out', to: 'sub_notify' }],
          },
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'lookup_order' },
        { from: 'lookup_order', port: 'out', to: 'fetch_status' },
        { from: 'fetch_status', port: 'out', to: 'notify_ops' },
        { from: 'notify_ops', port: 'out', to: 'send_receipt' },
        { from: 'send_receipt', port: 'out', to: 'sync_erp' },
        { from: 'sync_erp', port: 'out', to: 'each_item' },
        { from: 'each_item', port: 'done', to: 'escalate_subflow' },
      ],
    };
  }

  it('detects sample Slack channels and .example emails across top-level, for_each.body, and embedded subflows, and returns [] once replaced', () => {
    const flowWithPlaceholders = sampleMerchantFlow();
    const detected = scanMerchantPlaceholderDefaults(flowWithPlaceholders);

    expect(detected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: 'notify_ops',
          ownerId: 'notify_ops',
          nodeLabel: 'Notify ops in Slack',
          fieldPath: 'args.channel',
          fieldLabel: 'Slack channel',
          currentValue: '#ops-orders',
          category: 'slack_channel',
        }),
        expect.objectContaining({
          nodeId: 'send_receipt',
          ownerId: 'send_receipt',
          nodeLabel: 'Email concierge team',
          fieldPath: 'args.from',
          fieldLabel: 'Sender email',
          currentValue: 'billing@store.example',
          category: 'email_address',
        }),
        expect.objectContaining({
          nodeId: 'send_receipt',
          ownerId: 'send_receipt',
          nodeLabel: 'Email concierge team',
          fieldPath: 'args.to',
          fieldLabel: 'Recipient email',
          currentValue: 'concierge@store.example',
          category: 'email_address',
        }),
        expect.objectContaining({
          nodeId: 'notify_fulfillment',
          ownerId: 'each_item',
          nodeLabel: 'Alert warehouse',
          parentNodeLabel: 'Each line item',
          fieldPath: 'args.channel',
          currentValue: '#ops-fulfillment',
          category: 'slack_channel',
        }),
        expect.objectContaining({
          nodeId: 'sub_notify',
          ownerId: 'escalate_subflow',
          nodeLabel: 'Email escalations',
          parentNodeLabel: 'Escalation subflow',
          fieldPath: 'args.to',
          currentValue: 'alerts@example.com',
          category: 'email_address',
        }),
      ]),
    );
    expect(detected).toHaveLength(5);
    expect(detected.every(item => item.suggestion.length > 0)).toBe(true);

    // Also catches #ops-inventory, #alerts, #ops.
    const extraChannelsFlow = sampleMerchantFlow({
      channel: '#ops-inventory',
      fromEmail: 'support@acme.shop',
      toEmail: 'ops@acme.shop',
      nestedChannel: '#alerts',
      subflowEmail: 'escalations@acme.shop',
    });
    expect(scanMerchantPlaceholderDefaults(extraChannelsFlow).map(item => item.currentValue)).toEqual([
      '#ops-inventory',
      '#alerts',
    ]);

    const customizedFlow = sampleMerchantFlow({
      channel: '#acme-orders',
      fromEmail: 'support@acme.shop',
      toEmail: 'support@acme.shop',
      nestedChannel: '#acme-warehouse',
      subflowEmail: 'support@acme.shop',
    });
    expect(scanMerchantPlaceholderDefaults(customizedFlow)).toEqual([]);
  });

  it('summarizes external writes, nested for_each approval gates, provider capability states, and placeholder defaults without blocking sample publish', () => {
    const flow = sampleMerchantFlow();
    const requiredLiveTools: PinnedConnectToolDescriptor[] = [
      { name: 'shopify_get_order', description: 'Get order', inputSchema: { type: 'object', properties: {} } },
      { name: 'slack_post_message', description: 'Post Slack message', inputSchema: { type: 'object', properties: {} } },
      { name: 'resend_send_email', description: 'Send email', inputSchema: { type: 'object', properties: {} } },
    ];

    const liveSummary = buildPreActivationSummary(
      flow,
      normalizeConnectDiscovery({ available: true, demoMode: false, runtimeMode: 'live', tools: requiredLiveTools }),
    );
    expect(liveSummary.providerState.state).toBe('connected');
    expect(liveSummary.providerState.label).toBe('Connected');
    expect(liveSummary.externalWriteSteps.map(step => step.nodeId)).toEqual([
      'notify_ops',
      'send_receipt',
      'sync_erp',
      'notify_fulfillment',
      'sub_notify',
    ]);
    expect(liveSummary.externalWriteSteps.some(step => step.nodeId === 'lookup_order')).toBe(false);
    expect(liveSummary.externalWriteSteps.some(step => step.nodeId === 'fetch_status')).toBe(false);
    expect(liveSummary.approvalGates).toEqual([
      expect.objectContaining({
        nodeId: 'approve_line',
        ownerId: 'each_item',
        nodeLabel: 'Approve line override',
        parentNodeLabel: 'Each line item',
        type: 'approval',
      }),
    ]);
    expect(liveSummary.placeholderDefaults).toHaveLength(5);
    expect(liveSummary.requiredAccounts).toEqual(expect.arrayContaining(['Shopify', 'Slack', 'Resend']));

    const demoSummary = buildPreActivationSummary(
      flow,
      normalizeConnectDiscovery({ available: true, demoMode: true, runtimeMode: 'demo', tools: requiredLiveTools }),
    );
    expect(demoSummary.providerState.state).toBe('demo');
    expect(demoSummary.providerState.label).toBe('Demo mode');

    const unconfiguredSummary = buildPreActivationSummary(flow, null);
    expect(unconfiguredSummary.providerState.state).toBe('configuration_required');
    expect(unconfiguredSummary.providerState.label).toBe('Configuration required');

    // Postmark is now a built-in executable provider (all 25 Top-25 providers), so unconfigured -> configuration_required.
    const postmarkFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'postmark-sample',
      title: 'Postmark Sample',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        {
          id: 'send_postmark',
          type: 'connect_tool',
          title: 'Send Postmark email',
          tool: 'postmark_send_email',
          sideEffects: 'non_idempotent',
          args: { from: 'billing@store.example', to: 'concierge@store.example' },
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'send_postmark' }],
    };
    const postmarkSummary = buildPreActivationSummary(postmarkFlow, null);
    expect(postmarkSummary.providerState.state).toBe('configuration_required');
    expect(postmarkSummary.providerState.label).toBe('Configuration required');
    expect(postmarkSummary.placeholderDefaults).toHaveLength(2);

    // Custom / external tool with no built-in standalone handler still classifies as unsupported.
    const unsupportedFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'external-erp-sample',
      title: 'External ERP Sample',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        {
          id: 'sync_erp',
          type: 'connect_tool',
          title: 'Sync external ERP',
          tool: 'custom_erp_sync',
          sideEffects: 'non_idempotent',
          args: { from: 'billing@store.example', to: 'concierge@store.example' },
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'sync_erp' }],
    };
    const unsupportedSummary = buildPreActivationSummary(unsupportedFlow, null);
    expect(unsupportedSummary.providerState.state).toBe('unsupported');
    expect(unsupportedSummary.providerState.label).toBe('External integration required');
    expect(unsupportedSummary.placeholderDefaults).toHaveLength(2);

    // Sample placeholder defaults are actionable warnings, NOT hard publish blockers.
    const slackDescriptor = exportTop25ConnectTools().find(tool => tool.name === 'slack_post_message')!;
    const cleanValidationFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'sample-slack-publishable',
      title: 'Sample Slack Alert',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        {
          id: 'notify_ops',
          type: 'connect_tool',
          title: 'Notify ops',
          tool: 'slack_post_message',
          schemaHash: slackDescriptor.schemaHash,
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: "concat('sample-slack:', trigger.order_id)" },
          args: { channel: '#ops-orders', text: 'Order arrived' },
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'notify_ops' }],
    };
    const report = buildCheckReport({
      flow: cleanValidationFlow,
      validation: validateStudioFlow(cleanValidationFlow, [slackDescriptor]),
    });
    expect(report.mustFix).toEqual([]);
    expect(publishBlocked(report)).toBe(false);
    expect(buildPreActivationSummary(cleanValidationFlow, { liveConnectTools: [slackDescriptor] }).placeholderDefaults).toHaveLength(1);
  });

  it('renders Pre-Activation Checklist in CheckPanel with clickable Configure step actions and wires jump-to-step in FlowsStudioWorkspace', async () => {
    const flow = sampleMerchantFlow();
    const summary = buildPreActivationSummary(
      flow,
      normalizeConnectDiscovery({
        available: true,
        demoMode: true,
        runtimeMode: 'demo',
        tools: [
          { name: 'shopify_get_order', description: 'Get order', inputSchema: { type: 'object', properties: {} } },
          { name: 'slack_post_message', description: 'Post Slack message', inputSchema: { type: 'object', properties: {} } },
          { name: 'resend_send_email', description: 'Send email', inputSchema: { type: 'object', properties: {} } },
        ],
      }),
    );
    const shown: string[] = [];
    const cleanReport = buildCheckReport({
      flow,
      validation: { ok: true, errorCount: 0, warningCount: 0, findings: [], findingsByNode: new Map(), globalFindings: [] },
    });

    const host = await renderDom(
      <CheckPanel
        report={cleanReport}
        preActivationSummary={summary}
        stepName={id => id}
        onShowStep={id => shown.push(id)}
        onClose={() => undefined}
      />,
    );

    const checklist = host.querySelector('[data-pre-activation-checklist="true"]')!;
    expect(checklist).not.toBeNull();
    expect(checklist.textContent).toContain('Pre-Activation Checklist');
    expect(checklist.textContent).toContain('Demo mode');
    expect(checklist.textContent).toContain('External writes');
    expect(checklist.textContent).toContain('Approval gate');
    expect(checklist.textContent).toContain('Approve line override in Each line item');
    expect(checklist.textContent).toContain('#ops-orders');
    expect(checklist.textContent).toContain('billing@store.example');
    expect(checklist.textContent).toContain('concierge@store.example');
    expect(checklist.textContent).toContain('#ops-fulfillment');
    expect(host.textContent).not.toContain('No problems');

    const configureButtons = Array.from(checklist.querySelectorAll<HTMLButtonElement>('button.studio-pre-activation-configure'));
    expect(configureButtons).toHaveLength(5);
    expect(configureButtons[0]!.textContent).toBe('Configure step');

    await act(async () => configureButtons[0]!.click());
    await act(async () => configureButtons[1]!.click());
    await act(async () => configureButtons[3]!.click());
    expect(shown).toEqual(['notify_ops', 'send_receipt', 'each_item']);

    await act(async () => active!.root.unmount());
    active!.host.remove();
    active = null;

    // End-to-end inside FlowsStudioWorkspace: open Check, click Configure step, verify inspector opens for that step.
    const ds = createStandaloneDataSource();
    const workspaceFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'studio-pre-activation-jump',
      title: 'Studio Pre-Activation Jump',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        {
          id: 'notify_ops',
          type: 'connect_tool',
          title: 'Notify ops in Slack',
          tool: 'slack_post_message',
          sideEffects: 'idempotent',
          args: { channel: '#ops-orders', text: 'Order placed' },
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'notify_ops' }],
    };
    const workspaceHost = await renderDom(
      <FlowsStudioWorkspace
        initialFlow={workspaceFlow}
        dataSource={ds}
        apiEnabled={false}
        initialQuery={{ mode: 'edit' }}
      />,
    );

    const checkBtn = workspaceHost.querySelector<HTMLButtonElement>('.studio-check-button')!;
    expect(checkBtn).not.toBeNull();
    await act(async () => checkBtn.click());

    const wsChecklist = workspaceHost.querySelector('[data-pre-activation-checklist="true"]')!;
    expect(wsChecklist).not.toBeNull();
    expect(wsChecklist.textContent).toContain('#ops-orders');
    expect(wsChecklist.textContent).toContain('Configuration required');

    const jumpBtn = wsChecklist.querySelector<HTMLButtonElement>('button.studio-pre-activation-configure')!;
    expect(jumpBtn).not.toBeNull();
    await act(async () => jumpBtn.click());

    const inspector = workspaceHost.querySelector('[aria-label="Node inspector"]');
    expect(inspector).not.toBeNull();
    expect(inspector?.textContent).toContain('Notify ops in Slack');
  });
});
