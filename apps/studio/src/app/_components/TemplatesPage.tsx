'use client';

import { Badge, DataTable, Button, EmptyState } from '@archwayai/ui/ui';
import { Search, TriangleAlert } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import type { ExtensionManifest, FlowTemplateDescriptor } from '@archwayai/flows-extensions';
import { useFlowsPageHeader } from '../../components/FlowsAppFrame';
import { FilterBar, FilterPills, ServiceIcon } from '../../components/list-parts';
import { FlowsApiError, REQUEST_REFUSED } from '../../lib/api-client';
import { appName, purposeName } from '../../lib/app-names';
import { problemText } from '../../lib/automations';
import { DEFAULT_STUDIO_MANIFESTS, inspectTemplateCapabilities } from '../../lib/capabilities';
import { createTemplateCopy } from '../../lib/overview';
import { listAllStudioTemplates } from '../../lib/standalone-catalog';
import { getStudioDataSource } from '../../lib/studio-data-source';
import { useCanCreate, ViewOnlyNote } from './automation-access';
import { useUrlFilters } from './resource';

const PAGE_SIZE = 6;
const BACK = { back: { label: 'Automations', href: '/' } } as const;

const asksForApproval = (template: FlowTemplateDescriptor) =>
  template.definition.nodes.some(node => node.type === 'approval');

export function TemplateRows({
  templates,
  apiEnabled,
  canCreate,
  heading: Heading,
  manifests = DEFAULT_STUDIO_MANIFESTS,
}: {
  templates: readonly FlowTemplateDescriptor[];
  apiEnabled: boolean;
  canCreate: boolean;
  heading: 'h2' | 'h3';
  manifests?: readonly ExtensionManifest[];
}) {
  const router = useRouter();
  const [copying, setCopying] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ slug: string; message: string } | null>(null);

  async function copy({ slug, title }: FlowTemplateDescriptor) {
    if (copying) return;
    setCopying(slug);
    setProblem(null);
    try {
      const dataSource = getStudioDataSource(apiEnabled);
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

  function optionalSteps(template: FlowTemplateDescriptor) {
    const { unavailableOptionalSteps } = inspectTemplateCapabilities(template, manifests);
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

export function TemplatesPage({ apiEnabled = false }: { apiEnabled?: boolean }) {
  useFlowsPageHeader(BACK);
  const canCreate = useCanCreate();
  const { search, setParam } = useUrlFilters();
  function setFilter(update: Record<string, string>) {
    setLimit(PAGE_SIZE);
    setParam(update);
  }
  const query = search.get('q') ?? '';
  const app = search.get('app') ?? '';
  const purpose = search.get('purpose') ?? '';
  const [limit, setLimit] = useState(PAGE_SIZE);
  const templates = useMemo(() => listAllStudioTemplates(), []);
  const dataSource = useMemo(() => getStudioDataSource(apiEnabled), [apiEnabled]);
  const [manifests, setManifests] = useState<readonly ExtensionManifest[]>(DEFAULT_STUDIO_MANIFESTS);
  const [extensionsUnavailable, setExtensionsUnavailable] = useState(false);

  useEffect(() => {
    let active = true;
    setExtensionsUnavailable(false);
    if (typeof dataSource.listExtensions !== 'function') {
      setManifests(DEFAULT_STUDIO_MANIFESTS);
      return;
    }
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
    return () => {
      active = false;
    };
  }, [dataSource]);

  const apps = [...new Set(templates.flatMap(template => [...template.apps]))].sort((a, b) =>
    appName(a).localeCompare(appName(b)),
  );
  const purposes = [...new Set(templates.map(template => purposeName(template.category)))].sort((a, b) =>
    a.localeCompare(b),
  );
  const term = query.trim().toLowerCase();
  const shown = templates.filter(
    template =>
      (!app || template.apps.includes(app)) &&
      (!purpose || purposeName(template.category) === purpose) &&
      `${template.title} ${template.description} ${template.apps.map(appName).join(' ')}`.toLowerCase().includes(term),
  );

  return (
    <div className="studio-page studio-auto studio-templates">
      {canCreate && <p className="studio-muted">Each saved copy opens as a draft.</p>}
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
          <FilterPills label="Purpose" value={purpose} onChange={value => setFilter({ purpose: value })}
            options={[{ value: '', label: 'All', count: templates.length }, ...purposes.map(value => ({
              value, label: value, count: templates.filter(template => purposeName(template.category) === value).length,
            }))]} />
        </FilterBar>
        {!canCreate && <div className="py-3"><ViewOnlyNote /></div>}
      {canCreate && shown.length > 0 && (term || app || purpose) && <p className="studio-muted text-sm" role="status">{shown.length} of {templates.length}</p>}
      </div>
      {shown.length ? (
        <div className="template-list">
          <TemplateRows templates={shown.slice(0, limit)} apiEnabled={apiEnabled} canCreate={canCreate} heading="h2" manifests={manifests} />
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
          title="No templates match these filters"
          description="Try another word or clear the filters."
          primaryLabel="Clear filters"
          onPrimary={() => setFilter({ q: '', app: '', purpose: '' })}
        />
        </div>
      )}
    </div>
  );
}
