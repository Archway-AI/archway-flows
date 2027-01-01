import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { simulateFlowDryRun } from '@archwayai/flows-config';
import {
  BUILTIN_ESTATE_MANIFESTS,
  PROVIDER_MANIFESTS,
  type ExtensionManifest,
  type PinnedConnectToolDescriptor,
} from '@archwayai/flows-extensions';

const mockSearch = new URLSearchParams();
const routerPush = vi.fn();
const routerReplace = vi.fn();
const mockApiDataSource = {
  listExtensions: vi.fn<() => Promise<ExtensionManifest[]>>(),
  listConnectTools: vi.fn<() => Promise<{ liveAvailable: boolean; tools: PinnedConnectToolDescriptor[]; skippedCount: number; truncated: boolean }>>(),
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
import { ImportFlowModal, MigrationAssessmentCard } from '../../components/ImportFlowModal';
import { RunInspector } from '../../components/RunInspector';
import { TestResultsPanel } from '../../components/TestResultsPanel';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import {
  classifyTemplateReadiness,
  DEFAULT_STUDIO_MANIFESTS,
  sortTemplatesByReadiness,
  TEMPLATE_READINESS_LABELS,
} from '../capabilities';
import {
  computeMigrationAssessment,
  formatMigrationAssessmentSummary,
  previewStudioImport,
  type MigrationAssessment,
} from '../import-flow';
import { extractOperationReceipt, isRunSimulated, isStepSimulated } from '../run-provenance';
import { createStandaloneDataSource, getStudioTemplate, listAllStudioTemplates } from '../standalone-catalog';
import {
  classifyDryRunStepProvenance,
  formatDryRunProvenanceSummary,
  summarizeDryRunProvenance,
} from '../test-results';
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

describe('Milestone 3 Deliverable 1: Migration Assessment Report Card', () => {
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
  });
});

describe('Milestone 3 Deliverable 2: Template Capability Readiness Classification & Filter', () => {
  it('classifies templates accurately across standalone, live Connect discovery, account status, and paired estate modes', () => {
    const allTemplates = listAllStudioTemplates();
    const standaloneStates = new Map(
      allTemplates.map(tpl => [
        tpl.slug,
        classifyTemplateReadiness(tpl, { availableManifests: DEFAULT_STUDIO_MANIFESTS, standaloneMode: true }),
      ]),
    );

    const readySlugs = allTemplates.filter(t => standaloneStates.get(t.slug)?.state === 'ready').map(t => t.slug);
    for (const coreReady of [
      'stripe-dispute-poll-triage',
      'support-intake-form-routing',
      'ops-assistant-chat-triage',
      'shipstation-delay-human-resume',
    ]) {
      expect(readySlugs).toContain(coreReady);
    }

    expect(standaloneStates.get('ops-webhook-sync-enrichment')?.state).toBe('needs_account');
    expect(standaloneStates.get('ops-webhook-sync-enrichment')?.label).toBe(TEMPLATE_READINESS_LABELS.needs_account);

    const commerceHold = standaloneStates.get('commerce-high-value-order-hold')!;
    expect(commerceHold.state).toBe('needs_integration');
    expect(commerceHold.label).toBe(TEMPLATE_READINESS_LABELS.needs_integration);
    expect(commerceHold.missingTools).toContain('commerce_get_order');

    const helpdeskTriage = standaloneStates.get('helpdesk-vip-ai-triage')!;
    expect(helpdeskTriage.state).toBe('needs_integration');
    expect(helpdeskTriage.missingTools).toContain('helpdesk_get_ticket');

    const linearTpl = getStudioTemplate('support-intake-form-routing')!;
    expect(
      classifyTemplateReadiness(linearTpl, {
        standaloneMode: true,
        connectedAccounts: [],
      }).state,
    ).toBe('needs_account');

    expect(
      classifyTemplateReadiness(linearTpl, {
        standaloneMode: true,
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
    expect(
      classifyTemplateReadiness(estateVip, { availableManifests: catalogManifests, standaloneMode: false }).state,
    ).toBe('ready');

    const sorted = sortTemplatesByReadiness([...allTemplates].reverse(), standaloneStates);
    expect(sorted.slice(0, readySlugs.length).every(t => standaloneStates.get(t.slug)?.state === 'ready')).toBe(true);
    expect(standaloneStates.get(sorted[readySlugs.length]!.slug)?.state).toBe('needs_account');
  });

  it('defaults TemplatesPage to Ready to activate in standalone mode and supports readiness filtering and badges', async () => {
    const host = await renderDom(<TemplatesPage apiEnabled={false} />);

    const readyBtn = Array.from(host.querySelectorAll('button')).find(btn =>
      btn.textContent?.startsWith('Ready to activate'),
    );
    expect(readyBtn).toBeDefined();
    expect(readyBtn?.getAttribute('aria-pressed')).toBe('true');

    const initialRows = Array.from(host.querySelectorAll('[role="row"] [role="cell"]:first-child'));
    expect(initialRows.length).toBeGreaterThanOrEqual(4);
    for (const cell of initialRows) {
      expect(cell.textContent).toContain('Ready to activate');
      expect(cell.textContent).not.toContain('Requires additional integration');
    }

    const needsAccountBtn = Array.from(host.querySelectorAll('button')).find(btn =>
      btn.textContent?.startsWith('Requires connected account'),
    );
    expect(needsAccountBtn).toBeDefined();
    await act(async () => needsAccountBtn!.click());
    const accountRows = Array.from(host.querySelectorAll('[role="row"] [role="cell"]:first-child'));
    expect(accountRows).toHaveLength(1);
    expect(accountRows[0]!.textContent).toContain('Requires connected account');

    const needsIntegrationBtn = Array.from(host.querySelectorAll('button')).find(btn =>
      btn.textContent?.startsWith('Requires additional integration'),
    );
    expect(needsIntegrationBtn).toBeDefined();
    await act(async () => needsIntegrationBtn!.click());
    const integrationRows = Array.from(host.querySelectorAll('[role="row"] [role="cell"]:first-child'));
    expect(integrationRows.length).toBeGreaterThan(0);
    expect(integrationRows[0]!.textContent).toContain('Requires additional integration');

    const allBtn = Array.from(host.querySelectorAll('button')).find(btn =>
      btn.textContent?.startsWith('All templates'),
    );
    expect(allBtn).toBeDefined();
    await act(async () => allBtn!.click());
    const firstPageAll = Array.from(host.querySelectorAll('[role="row"] [role="cell"]:first-child'));
    expect(firstPageAll).toHaveLength(6);
    const rankOf = (text: string) =>
      text.includes('Ready to activate') ? 0
        : text.includes('Requires connected account') ? 1
          : text.includes('Requires additional integration') ? 2 : 99;
    const ranks = firstPageAll.map(cell => rankOf(cell.textContent ?? ''));
    expect(ranks[0]).toBe(0);
    for (let i = 1; i < ranks.length; i += 1) {
      expect(ranks[i]!).toBeGreaterThanOrEqual(ranks[i - 1]!);
      expect(ranks[i]!).toBeLessThan(99);
    }

    const singleCardHtml = renderToStaticMarkup(
      <TemplateRows
        templates={[getStudioTemplate('commerce-high-value-order-hold')!]}
        apiEnabled={false}
        canCreate
        heading="h2"
      />,
    );
    expect(singleCardHtml).toContain('Requires additional integration');
  });
});

describe('Milestone 3 Deliverable 3: Dry-Run Step Provenance Clarity', () => {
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
        { id: 'approve_step', type: 'approval', title: 'Approve refund', risk: 'high', input: { action: 'refund' } },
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

describe('Live-Run Simulated Provenance and Operation Receipts (P0-8 / Feature 4)', () => {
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
    expect(isRunSimulated(runs[0], steps)).toBe(true);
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
