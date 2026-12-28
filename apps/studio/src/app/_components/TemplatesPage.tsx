'use client';

import { Badge, Button, EmptyState, SelectField } from '@archwayai/ui/ui';
import { Search } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import type { ExtensionManifest, FlowTemplateDescriptor } from '@archwayai/flows-extensions';
import { useFlowsPageHeader } from '../../components/FlowsAppFrame';
import { FilterPills, ListToolbar, SearchField, ServiceIcon } from '../../components/list-parts';
import { appName, purposeName } from '../../lib/app-names';
import { problemText } from '../../lib/automations';
import { DEFAULT_STUDIO_MANIFESTS, inspectTemplateCapabilities } from '../../lib/capabilities';
import { createTemplateCopy } from '../../lib/overview';
import { listAllStudioTemplates } from '../../lib/standalone-catalog';
import { getStudioDataSource } from '../../lib/studio-data-source';
import { useCanCreate, ViewOnlyNote } from './automation-access';
import { useUrlFilters } from './resource';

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
      setProblem({ slug, message: problemText(reason, 'The automation could not be created.') });
    } finally {
      setCopying(null);
    }
  }

  return (
    <ul className="studio-auto-templates">
      {templates.map(template => {
        const capabilities = inspectTemplateCapabilities(template, manifests);
        return (
          <li key={template.slug}>
            <div className="studio-auto-template-text">
              <div className="studio-auto-template-head">
                <Heading>{template.title}</Heading>
                {asksForApproval(template) && <Badge tone="warn">Asks for approval</Badge>}
                {capabilities.hasUnavailableOptionalSteps && (
                  <Badge tone="warn">{apiEnabled ? 'Check optional steps' : 'Optional steps unavailable'}</Badge>
                )}
              </div>
              <p>{template.description}</p>
              {capabilities.hasUnavailableOptionalSteps && (
                <p className="studio-auto-template-note">
                  {apiEnabled ? 'Check with your connected profile: ' : 'Unavailable optional steps: '}
                  {capabilities.unavailableOptionalSteps.map(step => `${step.name} (${step.appName})`).join(', ')}.{' '}
                  {apiEnabled
                    ? 'If your connected profile lacks these steps, the draft may not save.'
                    : 'Opens as a draft so you can replace them before publishing.'}
                </p>
              )}
              <ul className="studio-auto-chips" aria-label="Apps">
                {template.apps.map(slug => (
                  <li key={slug}>
                    <ServiceIcon slug={slug} />
                    <span>{appName(slug)}</span>
                  </li>
                ))}
              </ul>
              {problem?.slug === template.slug && (
                <p className="studio-auto-problem" role="alert">
                  {problem.message}
                </p>
              )}
            </div>
            {canCreate && (
              <Button
                aria-label={copying === template.slug ? `Creating ${template.title}` : `Use template: ${template.title}`}
                disabled={copying !== null}
                onClick={() => void copy(template)}
              >
                {copying === template.slug ? 'Creating…' : 'Use template'}
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function TemplatesPage({ apiEnabled = false }: { apiEnabled?: boolean }) {
  useFlowsPageHeader(BACK);
  const canCreate = useCanCreate();
  const { search, setParam } = useUrlFilters();
  const query = search.get('q') ?? '';
  const app = search.get('app') ?? '';
  const purpose = search.get('purpose') ?? '';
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
    <div className="studio-page studio-auto">
      <p className="studio-page-lead">Each saved copy opens as a draft.</p>
      {extensionsUnavailable && (
        <p className="studio-auto-capability-note" role="status">
          Live app capabilities could not be loaded. Showing standard provider steps.
        </p>
      )}
      {!canCreate && <ViewOnlyNote />}
      <div className="studio-auto-filters">
        <ListToolbar>
          <SearchField label="Search templates" value={query} onChange={q => setParam({ q })} />
          <SelectField
            aria-label="Purpose"
            className="studio-auto-purpose"
            value={purpose || 'all'}
            onValueChange={value => setParam({ purpose: value === 'all' ? '' : value })}
            options={[
              { value: 'all', label: `All purposes (${templates.length})` },
              ...purposes.map(name => ({
                value: name,
                label: `${name} (${templates.filter(template => purposeName(template.category) === name).length})`,
              })),
            ]}
          />
          <span className="studio-toolbar-count studio-auto-count" role="status">
            {shown.length} of {templates.length} templates
          </span>
          <FilterPills
            label="App"
            value={app}
            onChange={value => setParam({ app: value })}
            options={[
              { value: '', label: 'All apps', count: templates.length },
              ...apps.map(slug => ({
                value: slug,
                label: appName(slug),
                count: templates.filter(template => template.apps.includes(slug)).length,
                icon: <ServiceIcon slug={slug} />,
              })),
            ]}
          />
        </ListToolbar>
      </div>
      {shown.length ? (
        <TemplateRows templates={shown} apiEnabled={apiEnabled} canCreate={canCreate} heading="h2" manifests={manifests} />
      ) : (
        <EmptyState
          icon={<Search size={16} />}
          title="No templates match these filters"
          primaryLabel="Clear filters"
          onPrimary={() => setParam({ q: '', app: '', purpose: '' })}
        />
      )}
    </div>
  );
}
