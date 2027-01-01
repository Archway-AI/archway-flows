import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_ESTATE_MANIFESTS,
  PROVIDER_MANIFESTS,
  createEstateExtensionRegistry,
  type ExtensionManifest,
} from '@archwayai/flows-extensions';

const mockSearch = new URLSearchParams();
const routerPush = vi.fn();
const routerReplace = vi.fn();
const mockApiDataSource = {
  listExtensions: vi.fn<() => Promise<ExtensionManifest[]>>(),
  listFlowSummaries: vi.fn(async () => []),
  createFlowFromTemplate: vi.fn(),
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

import { AppStepsPage } from '../../app/_components/AppStepsPage';
import { TemplatesPage } from '../../app/_components/TemplatesPage';
import { findAppSteps, listAppSteps, stepSummary } from '../app-steps';
import {
  DEFAULT_STUDIO_MANIFESTS,
  inspectFlowUnavailableOptionalSteps,
  inspectTemplateCapabilities,
  listUnavailableOptionalSteps,
} from '../capabilities';
import { buildCheckReport, publishBlocked, setupFindings } from '../check-findings';
import { buildNodePalette } from '../palette';
import { createStandaloneDataSource, getStudioTemplate, listAllStudioTemplates } from '../standalone-catalog';
import type { StudioFlow } from '../types';
import { validateStudioFlow } from '../validation';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const providerManifests = PROVIDER_MANIFESTS as unknown as ExtensionManifest[];
const catalogManifests = BUILTIN_ESTATE_MANIFESTS as unknown as ExtensionManifest[];

let active: { root: Root; host: HTMLElement } | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  routerPush.mockReset();
  routerReplace.mockReset();
  mockApiDataSource.listExtensions.mockReset();
  mockApiDataSource.listFlowSummaries.mockReset();
  mockApiDataSource.listFlowSummaries.mockResolvedValue([]);
  mockApiDataSource.createFlowFromTemplate.mockReset();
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

async function showAllTemplates(host: HTMLElement) {
  const allBtn = Array.from(host.querySelectorAll('button')).find(
    button => button.textContent?.startsWith('All templates'),
  );
  if (allBtn && allBtn.getAttribute('aria-pressed') !== 'true') {
    await act(async () => allBtn.click());
  }
  const expected = listAllStudioTemplates().length;
  const rows = () => Array.from(host.querySelectorAll('[role="row"] [role="cell"]:first-child'));
  let visible = rows().length;
  while (visible < expected) {
    const more = Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Show more');
    expect(more).toBeDefined();
    await act(async () => more!.click());
    const count = rows().length;
    expect(count).toBeGreaterThan(visible);
    visible = count;
  }
  expect(visible).toBe(expected);
  return rows();
}

describe('Studio capability alignment across live, offline, templates, and editor checks', () => {
  it('aligns standalone offline extensions, default palette, and standalone Copilot on provider contracts without inventing optional steps', async () => {
    const standalone = createStandaloneDataSource();
    const offlineManifests = await standalone.listExtensions();
    expect(offlineManifests).toEqual(providerManifests);

    const optionalTools = [
      'crm_get_account_health',
      'crm_upsert_contact',
      'crm_upsert_deal',
      'crm_log_activity',
      'helpdesk_create_ticket',
      'helpdesk_create_ticket_if_no_open',
      'helpdesk_get_ticket_sla',
    ];
    const optionalEvents = [
      'crm_account_health_changed',
      'crm_deal_lost',
      'crm_contact_lifecycle_changed',
      'sla_breached',
      'ticket_resolved',
    ];

    const defaultPalette = buildNodePalette();
    const paletteTools = new Set(defaultPalette.map(item => item.toolName).filter(Boolean));
    const paletteEvents = new Set(
      defaultPalette.map(item => item.defaults?.eventName).filter((value): value is string => typeof value === 'string'),
    );
    for (const tool of optionalTools) expect(paletteTools.has(tool), tool).toBe(false);
    for (const eventName of optionalEvents) expect(paletteEvents.has(eventName), eventName).toBe(false);

    const copilotDraft = await standalone.draftWithCopilot!({
      prompt: 'When an order is created, hold fulfillment and notify operations.',
    });
    const usedTools = copilotDraft.definition.nodes
      .map(node => node.tool)
      .filter((tool): tool is string => typeof tool === 'string');
    for (const tool of optionalTools) expect(usedTools).not.toContain(tool);
  });

  it('keeps available app-step counts honest while separating and indexing unavailable optional steps', () => {
    const apps = listAppSteps(DEFAULT_STUDIO_MANIFESTS);
    expect(apps.map(app => `${app.name}: ${stepSummary(app.steps)}`)).toEqual([
      'Commerce: 7 events, 6 lookups, 2 actions',
      'Subscriptions: 6 events, 5 lookups, 4 actions',
      'Reviews: 5 events, 4 lookups, 2 actions',
      'Campaigns: 5 events, 4 lookups, 5 actions',
      'Convert: 5 events, 4 lookups, 3 actions',
      'Help Desk: 3 events, 2 lookups, 4 actions',
      'CRM: 4 events, 2 lookups, 5 actions',
    ]);

    const helpdesk = apps.find(app => app.slug === 'helpdesk')!;
    const crm = apps.find(app => app.slug === 'crm')!;
    expect(helpdesk.unavailableOptionalSteps).toHaveLength(5);
    expect(crm.unavailableOptionalSteps).toHaveLength(13);
    expect(listUnavailableOptionalSteps(DEFAULT_STUDIO_MANIFESTS)).toHaveLength(18);
    expect(listUnavailableOptionalSteps(catalogManifests)).toHaveLength(0);

    const ticketSearch = findAppSteps(apps, 'open ticket', 'action');
    expect(ticketSearch).toHaveLength(1);
    expect(ticketSearch[0]!.slug).toBe('helpdesk');
    expect(ticketSearch[0]!.hits).toEqual([]);
    expect(ticketSearch[0]!.optionalHits.map(step => step.name)).toEqual([
      'Open ticket',
      'Open ticket if none is open',
    ]);
  });

  it('renders AppStepsPage with honest available counts and visibly badged unavailable optional steps in offline and live modes', async () => {
    const offlineHost = await renderDom(<AppStepsPage apiEnabled={false} />);
    expect(offlineHost.textContent).toContain('7 apps, 87 steps, 18 unavailable optional steps');
    expect(offlineHost.textContent).toContain('3 events, 2 lookups, 4 actions, 5 unavailable optional steps');
    expect(offlineHost.textContent).toContain('4 events, 2 lookups, 5 actions, 13 unavailable optional steps');

    const helpdeskToggle = Array.from(offlineHost.querySelectorAll<HTMLButtonElement>('button.studio-steps-row')).find(
      button => button.textContent?.includes('Help Desk'),
    )!;
    await act(async () => {
      helpdeskToggle.click();
    });
    const optionalSection = offlineHost.querySelector('section[aria-label="Optional steps not available for Help Desk"]');
    expect(optionalSection).not.toBeNull();
    expect(optionalSection!.textContent).toContain('Optional steps not available here');
    expect(optionalSection!.querySelectorAll('li')).toHaveLength(3);
    const expand = Array.from(helpdeskToggle.closest('li')!.querySelectorAll('button')).find(
      button => button.textContent === 'Show all steps',
    );
    expect(expand).toBeDefined();
    await act(async () => expand!.click());
    expect(optionalSection!.querySelectorAll('li')).toHaveLength(5);
    expect(optionalSection!.textContent).toContain('Open ticket');
    expect(optionalSection!.textContent).toContain('Not available');
    expect(offlineHost.textContent).toContain('2 use unavailable optional steps');

    await act(async () => active!.root.unmount());
    active!.host.remove();
    active = null;

    mockApiDataSource.listExtensions.mockResolvedValue(catalogManifests);
    const upgradedHost = await renderDom(<AppStepsPage apiEnabled />);
    expect(upgradedHost.textContent).toContain('7 apps, 105 steps');
    expect(upgradedHost.textContent).not.toContain('unavailable optional step');
    expect(upgradedHost.querySelector('section.is-optional')).toBeNull();
  });

  it('shows every unavailable match under the selected app without counting it as an available action', async () => {
    mockSearch.set('app', 'helpdesk');
    mockSearch.set('kind', 'action');
    mockSearch.set('q', 'open ticket');
    const host = await renderDom(<AppStepsPage />);
    expect(host.textContent).toContain('1 app, 0 of 87 steps, 2 unavailable optional steps');
    const section = host.querySelector('section[aria-label="Optional steps not available for Help Desk"]');
    expect(section?.querySelectorAll('li')).toHaveLength(2);
    expect(section?.textContent).toContain('Open ticket if none is open');
    expect(host.textContent).not.toContain('Show all steps');
  });

  it('does not promise that a template will save based on the provider list alone', async () => {
    mockApiDataSource.listExtensions.mockResolvedValue(providerManifests);
    const host = await renderDom(<TemplatesPage apiEnabled />);
    const warnings = (await showAllTemplates(host)).filter(
      item => item.textContent?.includes('Check optional steps'),
    );
    expect(warnings).toHaveLength(3);
    expect(host.textContent).toContain('Get account health (CRM), Open ticket (Help Desk)');
    expect(host.textContent).toContain('If your connected profile lacks these steps, the draft may not save.');
    expect(host.textContent).not.toContain('Optional steps unavailable');
    expect(host.textContent).not.toContain('Opens as a draft');
  });

  it('identifies templates with unavailable optional steps across offline, live, upgraded live, and failed-discovery modes', async () => {
    const allTemplates = listAllStudioTemplates();
    const flaggedSlugs = allTemplates
      .filter(template => inspectTemplateCapabilities(template, DEFAULT_STUDIO_MANIFESTS).hasUnavailableOptionalSteps)
      .map(template => template.slug);
    expect(flaggedSlugs).toEqual([
      'estate-vip-churn-rescue',
      'estate-negative-review-escalation',
      'estate-convert-high-intent-crm-handoff',
    ]);

    const offlineHost = await renderDom(<TemplatesPage apiEnabled={false} />);
    const offlineItems = await showAllTemplates(offlineHost);
    const offlineWarned = offlineItems.filter(item => item.textContent?.includes('Optional steps unavailable'));
    expect(offlineWarned).toHaveLength(3);
    expect(offlineHost.textContent).toContain('Unavailable optional steps: Get account health (CRM), Open ticket (Help Desk).');

    await act(async () => active!.root.unmount());
    active!.host.remove();
    active = null;

    mockApiDataSource.listExtensions.mockResolvedValue(catalogManifests);
    const liveFullHost = await renderDom(<TemplatesPage apiEnabled />);
    await showAllTemplates(liveFullHost);
    expect(liveFullHost.textContent).not.toContain('Optional steps unavailable');
    expect(liveFullHost.textContent).not.toContain('Check optional steps');
    expect(liveFullHost.textContent).not.toContain('Live app capabilities could not be loaded.');

    await act(async () => active!.root.unmount());
    active!.host.remove();
    active = null;

    mockApiDataSource.listExtensions.mockRejectedValue(new Error('503 unavailable'));
    const fallbackHost = await renderDom(<TemplatesPage apiEnabled />);
    expect(fallbackHost.textContent).toContain('Live app capabilities could not be loaded. Showing standard provider steps.');
    const fallbackWarned = (await showAllTemplates(fallbackHost)).filter(
      item => item.textContent?.includes('Check optional steps'),
    );
    expect(fallbackWarned).toHaveLength(3);
  });

  it('keeps unavailable optional actions editable but never marks them active offline', async () => {
    const standalone = createStandaloneDataSource();
    const draft = await standalone.createFlowFromTemplate!('estate-vip-churn-rescue', 'vip-test', 'VIP test');
    const versions = await standalone.listVersions!(draft.slug);
    expect(versions).toHaveLength(1);
    await expect(standalone.publishFlow(draft.slug)).rejects.toThrow(/unavailable steps/i);
    await expect(standalone.publishFlow(draft.slug, versions[0]!.id)).rejects.toThrow(/unavailable steps/i);
    expect(await standalone.listVersions!(draft.slug)).toEqual(versions);
    expect(standalone.getLoadedVersionId!(draft.slug)).toBe(versions[0]!.id);
    const core = await standalone.createFlowFromTemplate!('commerce-vip-tier-tag', 'tag-test', 'Tag customers');
    await standalone.publishFlow(core.slug);
    expect((await standalone.listVersions!(core.slug)).some(v => v.published)).toBe(true);
  });

  it('surfaces unavailable optional steps in Check findings and clears them when live Connect tools provide them', () => {
    const template = getStudioTemplate('estate-vip-churn-rescue')!;
    const flow = structuredClone(template.definition) as unknown as StudioFlow;
    const validation = validateStudioFlow(flow);
    const report = buildCheckReport({
      flow,
      validation,
      availableManifests: DEFAULT_STUDIO_MANIFESTS,
    });
    const optionalFindings = report.worthALook.filter(finding => finding.code === 'OPTIONAL_STEP_UNAVAILABLE');
    expect(optionalFindings.map(finding => [finding.nodeId, finding.message])).toEqual([
      ['refresh_account', 'Get account health is an optional CRM step that is not available in this deployment.'],
      ['open_rescue_ticket', 'Open ticket is an optional Help Desk step that is not available in this deployment.'],
    ]);

    const catalogTools = createEstateExtensionRegistry('catalog').exportConnectToolDescriptors();
    const withLiveTicket = buildCheckReport({
      flow,
      validation,
      availableManifests: DEFAULT_STUDIO_MANIFESTS,
      liveConnectTools: [catalogTools.helpdesk_create_ticket!],
    });
    const remaining = withLiveTicket.worthALook.filter(finding => finding.code === 'OPTIONAL_STEP_UNAVAILABLE');
    expect(remaining.map(finding => finding.nodeId)).toEqual(['refresh_account']);

    const loopFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'loop-optional-check',
      title: 'Loop optional check',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'connections_event', eventName: 'sla_breached' },
      nodes: [
        {
          id: 'each_ticket',
          type: 'for_each',
          items: { $expr: 'trigger.properties.items' },
          body: [
            { id: 'open_first', type: 'connect_tool', tool: 'helpdesk_create_ticket' },
            { id: 'open_second', type: 'connect_tool', tool: 'helpdesk_create_ticket' },
          ],
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'each_ticket' }],
    };
    const usages = inspectFlowUnavailableOptionalSteps(loopFlow, DEFAULT_STUDIO_MANIFESTS);
    expect(usages.map(usage => usage.operation)).toEqual(['sla_breached', 'helpdesk_create_ticket']);
    const loopReport = buildCheckReport({
      flow: loopFlow,
      validation: validateStudioFlow(loopFlow),
      availableManifests: DEFAULT_STUDIO_MANIFESTS,
    });
    const loopOptional = loopReport.worthALook.filter(finding => finding.code === 'OPTIONAL_STEP_UNAVAILABLE');
    expect(new Set(loopOptional.map(finding => finding.id)).size).toBe(loopOptional.length);
    expect(loopOptional.some(finding => finding.nodeId === 'start')).toBe(true);
    expect(loopOptional.filter(finding => finding.nodeId === 'each_ticket').map(finding => finding.innerNodeId)).toEqual([
      'open_first',
      'open_second',
    ]);
  });

  it('preserves the pin error and explains the unverified lookup when app discovery fails', () => {
    const flow = structuredClone(getStudioTemplate('estate-vip-churn-rescue')!.definition) as unknown as StudioFlow;
    const lookup = flow.nodes.find(node => node.id === 'refresh_account')!;
    lookup.type = 'query';
    delete lookup.schemaHash;
    const validation = validateStudioFlow(flow);
    const report = buildCheckReport({ flow, validation, availableManifests: null });
    expect(publishBlocked(report)).toBe(true);
    expect(report.mustFix.some(item => item.nodeId === lookup.id && item.code === 'R06_CONNECT_TOOL_SCHEMA_PIN')).toBe(true);
    expect(report.worthALook.some(item => item.code === 'OPTIONAL_STEP_UNAVAILABLE')).toBe(false);
    const shown = setupFindings(validation, report, lookup.id);
    expect(shown.some(item => item.rule === 'R06_CONNECT_TOOL_SCHEMA_PIN')).toBe(true);
    expect(shown.find(item => item.rule === 'OPTIONAL_STEP_UNKNOWN')?.message).toContain('Get account health');
  });

  it('retains a single blocking tool error for a missing live step without changing the draft', () => {
    const flow = structuredClone(getStudioTemplate('estate-vip-churn-rescue')!.definition) as unknown as StudioFlow;
    const before = structuredClone(flow);
    const validation = validateStudioFlow(flow, [], { liveOnly: true });
    const report = buildCheckReport({ flow, validation, availableManifests: providerManifests, liveConnectTools: [] });
    const ticket = report.mustFix.filter(item => item.nodeId === 'open_rescue_ticket' && item.code === 'UNKNOWN_TOOL');
    expect(ticket).toHaveLength(1);
    expect(ticket[0]?.message).toContain('Open ticket');
    expect(report.worthALook.some(item => item.nodeId === 'open_rescue_ticket')).toBe(false);
    expect(setupFindings(validation, report, 'open_rescue_ticket').filter(item => item.rule === 'UNKNOWN_TOOL')).toHaveLength(1);
    expect(flow).toEqual(before);
  });
});
