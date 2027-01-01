'use client';

import { Badge, DataTable, Button, EmptyState } from '@archwayai/ui/ui';
import { Search, TriangleAlert } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import type { ExtensionManifest, FlowTemplateDescriptor, PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import { useFlowsFrame, useFlowsPageHeader } from '../../components/FlowsAppFrame';
import { FilterBar, FilterPills, ServiceIcon } from '../../components/list-parts';
import { FlowsApiError, REQUEST_REFUSED } from '../../lib/api-client';
import { appName, purposeName } from '../../lib/app-names';
import { problemText } from '../../lib/automations';
import {
  classifyProviderCapability,
  classifyTemplateReadiness,
  DEFAULT_STUDIO_MANIFESTS,
  inspectTemplateCapabilities,
  normalizeConnectDiscovery,
  sortTemplatesByReadiness,
  TEMPLATE_READINESS_LABELS,
  type LiveConnectDiscoveryInfo,
  type ProviderCapabilityState,
  type TemplateReadinessAssessment,
  type TemplateReadinessState,
} from '../../lib/capabilities';
import { createTemplateCopy } from '../../lib/overview';
import { listAllStudioTemplates } from '../../lib/standalone-catalog';
import { useStudioDataSource } from '../../lib/studio-session';
import { useCanCreate, ViewOnlyNote } from './automation-access';
import { useUrlFilters } from './resource';

const PAGE_SIZE = 6;
const BACK = { back: { label: 'Automations', href: '/' } } as const;

const asksForApproval = (template: FlowTemplateDescriptor) =>
  template.definition.nodes.some(node => node.type === 'approval');

function readinessTone(state: TemplateReadinessState): 'ok' | 'info' | 'warn' | 'idle' {
  if (state === 'ready') return 'ok';
  if (state === 'ready_to_simulate') return 'info';
  if (state === 'needs_account') return 'warn';
  return 'idle';
}

function providerCapabilityTone(state: ProviderCapabilityState): 'ok' | 'warn' | 'idle' {
  if (state === 'connected') return 'ok';
  if (state === 'demo' || state === 'configuration_required') return 'warn';
  return 'idle';
}

export function TemplateRows({
  templates,
  apiEnabled,
  canCreate,
  heading: Heading,
  manifests = DEFAULT_STUDIO_MANIFESTS,
  liveConnectTools = [],
  liveDiscovery = null,
  standaloneMode = true,
  readinessBySlug,
}: {
  templates: readonly FlowTemplateDescriptor[];
  apiEnabled: boolean;
  canCreate: boolean;
  heading: 'h2' | 'h3';
  manifests?: readonly ExtensionManifest[];
  liveConnectTools?: readonly PinnedConnectToolDescriptor[];
  liveDiscovery?: LiveConnectDiscoveryInfo | null;
  standaloneMode?: boolean;
  readinessBySlug?: ReadonlyMap<string, TemplateReadinessAssessment>;
}) {
  const router = useRouter();
  const dataSource = useStudioDataSource(apiEnabled);
  const [copying, setCopying] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ slug: string; message: string } | null>(null);

  async function copy({ slug, title }: FlowTemplateDescriptor) {
    if (copying) return;
    setCopying(slug);
    setProblem(null);
    try {
      if (!dataSource.createFlowFromTemplate) throw new Error('Templates cannot be used here.');
      const createFrom = dataSource.createFlowFromTemplate;
      const taken = (await dataSource.listFlowSummaries()).map(flow => flow.slug);
      const flow = await createTemplateCopy(slug, taken, copySlug => createFrom(slug, copySlug, `${title} copy`));
      router.push(`/flows/${encodeURIComponent(flow.slug)}?mode=edit`);
    } catch (reason) {
      const message = problemText(reason, '');
      const missingReason = !message.trim() || message === REQUEST_REFUSED;
      setProblem({ slug, message: missingReason && reason instanceof FlowsApiError && reason.status > 0
        ? `The server refused this request (${reason.status}).` : message });
    } finally {
      setCopying(null);
    }
  }

  function readinessBadge(template: FlowTemplateDescriptor) {
    const assessment =
      readinessBySlug?.get(template.slug) ??
      classifyTemplateReadiness(template, {
        availableManifests: manifests,
        liveConnectTools,
        liveDiscovery,
        standaloneMode,
      });
    const provider = assessment.providerCapability;
    return (
      <div className="studio-template-readiness whitespace-normal font-normal">
        <Badge
          tone={readinessTone(assessment.state)}
          title={assessment.reason}
          data-readiness-state={assessment.state}
        >
          {assessment.label}
        </Badge>
        <Badge
          tone={providerCapabilityTone(provider.state)}
          title={provider.reason}
          data-provider-state={provider.state}
        >
          {provider.label}
        </Badge>
        {assessment.state !== 'ready' && assessment.unavailableOptionalSteps.length === 0 && (
          <span className="studio-muted text-xs">{assessment.reason}</span>
        )}
      </div>
    );
  }

  function optionalSteps(template: FlowTemplateDescriptor) {
    const { unavailableOptionalSteps } = inspectTemplateCapabilities(template, manifests, liveConnectTools);
    if (!unavailableOptionalSteps.length) return null;
    return (
      <div className="studio-auto-template-note whitespace-normal font-normal">
        <Badge tone="warn">{apiEnabled ? 'Check optional steps' : 'Optional steps unavailable'}</Badge>
        <p>
          {apiEnabled ? 'Check with your connected profile: ' : 'Unavailable optional steps: '}
          {unavailableOptionalSteps.map(step => `${step.name} (${step.appName})`).join(', ')}.{' '}
          {apiEnabled
            ? 'If your connected profile lacks these steps, the draft may not save.'
            : 'Opens as a draft so you can replace them before publishing.'}
        </p>
      </div>
    );
  }

  return (
    <DataTable label="Templates" rows={templates} rowId={template => template.slug}
      columns={[
        { id: 'name', width: '45%', label: 'Template', phone: 'primary', cell: template => <><Heading className="studio-row-name" tabIndex={0} title={template.title}>{template.title}</Heading>
            <span className="studio-muted block font-normal" title={template.description}>{template.description}</span>
            {readinessBadge(template)}
            {optionalSteps(template)}
            {problem?.slug === template.slug && <div className="runs-notice" role="alert"><span className="flex items-center gap-2"><TriangleAlert size={15} />The automation could not be created.</span>
              {problem.message && problem.message !== 'The automation could not be created.' && <span>{problem.message}</span>}
            </div>}
          </> },
        { id: 'apps', label: 'Apps', phone: 'secondary', cell: template =>
          <div className="flex flex-wrap gap-2">{template.apps.map(slug =>
            <span title={appName(slug)} key={slug}><ServiceIcon slug={slug} /><span className="studio-sr-only">{appName(slug)}</span></span>
          )}</div> },
        { id: 'approval', label: 'Approval', phone: 'state', cell: template =>
          asksForApproval(template) && <span className="text-ds-muted">Asks first</span> },
      ]}
      rowActions={canCreate ? template => (
        <Button className="whitespace-nowrap template-copy" aria-label={copying === template.slug ? `Creating ${template.title}` : `Use template: ${template.title}`}
          disabled={copying !== null} onClick={() => void copy(template)}>
          {copying === template.slug ? 'Creating…' : 'Use template'}
        </Button>
      ) : undefined}
    />
  );
}

type ReadinessFilterValue = 'all' | TemplateReadinessState;

function parseReadinessFilter(raw: string | null, defaultValue: ReadinessFilterValue): ReadinessFilterValue {
  if (
    raw === 'all' ||
    raw === 'ready' ||
    raw === 'ready_to_simulate' ||
    raw === 'needs_account' ||
    raw === 'needs_integration'
  ) {
    return raw;
  }
  if (raw === 'demo') return 'ready_to_simulate';
  if (raw === 'needs_setup') return 'needs_account';
  if (raw === 'unsupported' || raw === 'external_required') return 'needs_integration';
  return defaultValue;
}

export function TemplatesPage({
  apiEnabled = false,
  connectProfileSlug,
}: {
  apiEnabled?: boolean;
  connectProfileSlug?: string;
}) {
  useFlowsPageHeader(BACK);
  const frame = useFlowsFrame();
  const standaloneMode = !frame?.consoleConfigured;
  const canCreate = useCanCreate();
  const { search, setParam } = useUrlFilters();
  function setFilter(update: Record<string, string>) {
    setLimit(PAGE_SIZE);
    setParam(update);
  }
  const query = search.get('q') ?? '';
  const app = search.get('app') ?? '';
  const purpose = search.get('purpose') ?? '';
  const requestedProfile = (connectProfileSlug ?? search.get('profile') ?? '').trim() || 'default';
  const [localReadiness, setLocalReadiness] = useState<ReadinessFilterValue | null>(null);
  const urlReadiness = search.get('readiness');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const templates = useMemo(() => listAllStudioTemplates(), []);
  const dataSource = useStudioDataSource(apiEnabled);
  const [manifests, setManifests] = useState<readonly ExtensionManifest[]>(DEFAULT_STUDIO_MANIFESTS);
  const [liveConnectTools, setLiveConnectTools] = useState<readonly PinnedConnectToolDescriptor[]>([]);
  const [liveDiscovery, setLiveDiscovery] = useState<LiveConnectDiscoveryInfo | null>(null);
  const [activeConnectProfile, setActiveConnectProfile] = useState<string>(requestedProfile);
  const [extensionsUnavailable, setExtensionsUnavailable] = useState(false);

  useEffect(() => {
    let active = true;
    setExtensionsUnavailable(false);
    if (typeof dataSource.listExtensions !== 'function') {
      setManifests(DEFAULT_STUDIO_MANIFESTS);
    } else {
      dataSource
        .listExtensions()
        .then(items => {
          if (active) {
            setManifests(items);
            setExtensionsUnavailable(false);
          }
        })
        .catch(() => {
          if (active) {
            setManifests(DEFAULT_STUDIO_MANIFESTS);
            setExtensionsUnavailable(true);
          }
        });
    }
    if (apiEnabled && typeof dataSource.listConnectTools === 'function') {
      dataSource
        .listConnectTools(requestedProfile)
        .then(discovery => {
          if (active) {
            const rawProfile =
              discovery && 'profile' in discovery ? (discovery as { profile?: unknown }).profile : undefined;
            const discoveredProfile = typeof rawProfile === 'string' ? rawProfile.trim() : '';
            setActiveConnectProfile(discoveredProfile || requestedProfile);
            const normalized = normalizeConnectDiscovery(discovery);
            setLiveDiscovery(normalized);
            setLiveConnectTools(normalized.tools);
          }
        })
        .catch(() => {
          if (active) {
            setActiveConnectProfile(requestedProfile);
            setLiveDiscovery({ status: 'failed', tools: [] });
            setLiveConnectTools([]);
          }
        });
    } else {
      setActiveConnectProfile(requestedProfile);
      setLiveDiscovery(null);
      setLiveConnectTools([]);
    }
    return () => {
      active = false;
    };
  }, [apiEnabled, dataSource, requestedProfile]);

  const workspaceCapability = useMemo(
    () =>
      classifyProviderCapability({
        liveDiscovery,
        liveConnectTools,
        standaloneMode,
      }),
    [liveDiscovery, liveConnectTools, standaloneMode],
  );

  const readinessBySlug = useMemo(() => {
    const map = new Map<string, TemplateReadinessAssessment>();
    for (const template of templates) {
      map.set(
        template.slug,
        classifyTemplateReadiness(template, {
          availableManifests: manifests,
          liveConnectTools,
          liveDiscovery,
          standaloneMode,
        }),
      );
    }
    return map;
  }, [templates, manifests, liveConnectTools, liveDiscovery, standaloneMode]);

  const readinessCounts = useMemo(() => {
    let ready = 0;
    let readyToSimulate = 0;
    let needsAccount = 0;
    let needsIntegration = 0;
    for (const assessment of readinessBySlug.values()) {
      if (assessment.state === 'ready') ready += 1;
      else if (assessment.state === 'ready_to_simulate') readyToSimulate += 1;
      else if (assessment.state === 'needs_account') needsAccount += 1;
      else needsIntegration += 1;
    }
    return {
      ready,
      ready_to_simulate: readyToSimulate,
      needs_account: needsAccount,
      needs_integration: needsIntegration,
    };
  }, [readinessBySlug]);

  const defaultReadiness: ReadinessFilterValue =
    standaloneMode && readinessCounts.ready > 0
      ? 'ready'
      : standaloneMode && readinessCounts.ready_to_simulate > 0
        ? 'ready_to_simulate'
        : 'all';
  const readiness: ReadinessFilterValue = urlReadiness
    ? parseReadinessFilter(urlReadiness, defaultReadiness)
    : localReadiness ?? defaultReadiness;

  function selectReadiness(next: ReadinessFilterValue) {
    setLocalReadiness(next);
    setFilter({ readiness: next === defaultReadiness ? '' : next });
  }

  const apps = [...new Set(templates.flatMap(template => [...template.apps]))].sort((a, b) =>
    appName(a).localeCompare(appName(b)),
  );
  const purposes = [...new Set(templates.map(template => purposeName(template.category)))].sort((a, b) =>
    a.localeCompare(b),
  );
  const term = query.trim().toLowerCase();
  const matchingCriteria = templates.filter(
    template =>
      (!app || template.apps.includes(app)) &&
      (!purpose || purposeName(template.category) === purpose) &&
      `${template.title} ${template.description} ${template.apps.map(appName).join(' ')}`.toLowerCase().includes(term),
  );
  const shown = sortTemplatesByReadiness(
    matchingCriteria.filter(
      template => readiness === 'all' || readinessBySlug.get(template.slug)?.state === readiness,
    ),
    readinessBySlug,
  );

  return (
    <div className="studio-page studio-auto studio-templates">
      {canCreate && <p className="studio-muted">Each saved copy opens as a draft.</p>}
      {liveDiscovery !== null && (
        <div
          className="studio-provider-capability-note"
          role="status"
          data-workspace-provider-state={workspaceCapability.state}
          data-connect-profile={activeConnectProfile}
        >
          <Badge tone={providerCapabilityTone(workspaceCapability.state)}>
            {workspaceCapability.label}
          </Badge>
          <span className="studio-muted text-sm">
            {workspaceCapability.reason}
            {activeConnectProfile && activeConnectProfile !== 'default'
              ? ` (Profile: ${activeConnectProfile})`
              : ''}
          </span>
        </div>
      )}
      {extensionsUnavailable && (
        <p className="studio-auto-capability-note" role="status">
          Live app capabilities could not be loaded. Showing standard provider steps.
        </p>
      )}
      <div className="studio-auto-filters">
        <FilterBar label="Search templates" placeholder="Search templates" query={query} onSearch={q => setFilter({ q })}
          choices={{ label: "App", value: app || 'all',
            onValueChange: value => setFilter({ app: value === 'all' ? '' : value }),
            options: [{ value: 'all', label: 'All apps' }, ...apps.map(value => ({ value, label: appName(value) }))]}}
          appliedFilters={app ? [{ id: 'app', label: appName(app), onRemove: () => setFilter({ app: '' }) }] : []}>
          <FilterPills
            label="Readiness"
            value={readiness}
            onChange={value => selectReadiness(parseReadinessFilter(value, defaultReadiness))}
            options={[
              { value: 'ready', label: TEMPLATE_READINESS_LABELS.ready, count: readinessCounts.ready },
              {
                value: 'ready_to_simulate',
                label: TEMPLATE_READINESS_LABELS.ready_to_simulate,
                count: readinessCounts.ready_to_simulate,
              },
              { value: 'needs_account', label: TEMPLATE_READINESS_LABELS.needs_account, count: readinessCounts.needs_account },
              { value: 'needs_integration', label: TEMPLATE_READINESS_LABELS.needs_integration, count: readinessCounts.needs_integration },
              { value: 'all', label: 'All templates', count: templates.length },
            ]}
          />
          <FilterPills label="Purpose" value={purpose} onChange={value => setFilter({ purpose: value })}
            options={[{ value: '', label: 'All', count: templates.length }, ...purposes.map(value => ({
              value, label: value, count: templates.filter(template => purposeName(template.category) === value).length,
            }))]} />
        </FilterBar>
        {!canCreate && <div className="py-3"><ViewOnlyNote /></div>}
      {canCreate && shown.length > 0 && (term || app || purpose || readiness !== 'all') && <p className="studio-muted text-sm" role="status">{shown.length} of {templates.length}</p>}
      </div>
      {shown.length ? (
        <div className="template-list">
          <TemplateRows
            templates={shown.slice(0, limit)}
            apiEnabled={apiEnabled}
            canCreate={canCreate}
            heading="h2"
            manifests={manifests}
            liveConnectTools={liveConnectTools}
            liveDiscovery={liveDiscovery}
            standaloneMode={standaloneMode}
            readinessBySlug={readinessBySlug}
          />
          <div className="flex items-center justify-between p-4">
            <span className="studio-muted" role="status">{Math.min(limit, shown.length)} of {shown.length} templates</span>
            {limit < shown.length && <Button onClick={() => setLimit(current => current + PAGE_SIZE)}>Show more</Button>}
          </div>
        </div>
      ) : (
        <div className="rounded border border-ds-line">
        <div className="hidden grid-cols-[45%_20%_1fr] border-b border-ds-line p-3 text-xs font-medium text-ds-muted sm:grid"><span>Template</span><span>Apps</span><span>Approval</span></div>
        <EmptyState
          icon={<Search />}
          title={
            readiness === 'ready' && matchingCriteria.length > 0
              ? readinessCounts.ready_to_simulate > 0
                ? 'No live ready-to-activate templates match these filters'
                : 'No ready-to-activate templates match these filters'
              : readiness === 'ready_to_simulate' && matchingCriteria.length > 0
                ? 'No ready-to-simulate templates match these filters'
                : 'No templates match these filters'
          }
          description={
            readiness === 'ready' && matchingCriteria.length > 0
              ? readinessCounts.ready_to_simulate > 0
                ? 'This workspace is running in simulated demo mode. View templates ready to simulate or connect live accounts to activate.'
                : 'Switch to all templates to see templates that need account configuration or external integrations.'
              : readiness === 'ready_to_simulate' && matchingCriteria.length > 0
                ? 'Switch to all templates to see live-ready templates or templates that need configuration.'
                : 'Try another word or clear the filters.'
          }
          primaryLabel={
            readiness === 'ready' && matchingCriteria.length > 0
              ? readinessCounts.ready_to_simulate > 0
                ? 'Show ready to simulate'
                : 'Show all templates'
              : readiness === 'ready_to_simulate' && matchingCriteria.length > 0
                ? 'Show all templates'
                : 'Clear filters'
          }
          onPrimary={() => {
            if (readiness === 'ready' && matchingCriteria.length > 0) {
              selectReadiness(readinessCounts.ready_to_simulate > 0 ? 'ready_to_simulate' : 'all');
            } else if (readiness === 'ready_to_simulate' && matchingCriteria.length > 0) {
              selectReadiness('all');
            } else {
              setLocalReadiness('all');
              setFilter({ q: '', app: '', purpose: '', readiness: 'all' });
            }
          }}
        />
        </div>
      )}
    </div>
  );
}
