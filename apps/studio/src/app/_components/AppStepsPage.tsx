'use client';

import { Button, EmptyState } from '@archwayai/ui/ui';
import { ChevronDown, LayoutGrid, Search } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useId, useMemo, useState } from 'react';
import { useFlowsFrame } from '../../components/FlowsAppFrame';
import {
  CopyButton,
  FilterBar, FilterPills,
  ServiceIcon,
  StatusMark,
} from '../../components/list-parts';
import {
  appStatus,
  findAppSteps,
  listAppSteps,
  plural,
  STEP_KINDS,
  stepSummary,
  type AppStep,
} from '../../lib/app-steps';
import { ensureBrowserBuffer } from '../../lib/browser-shims/ensure-buffer';
import { listAllStudioTemplates } from '../../lib/standalone-catalog';
import { getStudioDataSource } from '../../lib/studio-data-source';
import type { ExtensionManifest } from '../../lib/types';
import { ResourceView, useResource, useUrlFilters } from './resource';

ensureBrowserBuffer();

export function AppStepsPage({ apiEnabled = false }: { apiEnabled?: boolean }) {
  const dataSource = useMemo(() => getStudioDataSource(apiEnabled), [apiEnabled]);
  const [resource, retry] = useResource(
    useCallback(() => dataSource.listExtensions(), [dataSource]),
  );

  return (
    <div className="studio-page studio-steps">
      {resource.state !== 'ready' && <AppList manifests={[]} retry={retry} loading />}
      {resource.state === 'loading' && <p className="studio-muted text-sm" role="status">Loading app steps</p>}
      <ResourceView failure="App steps could not load." value={resource} retry={retry}>
        {(manifests: ExtensionManifest[]) => <AppList manifests={manifests} retry={retry} />}
      </ResourceView>
    </div>
  );
}

function AppList({ manifests, retry, loading }: { manifests: ExtensionManifest[]; retry: () => void; loading?: boolean }) {
  const apps = useMemo(() => listAppSteps(manifests), [manifests]);
  const templates = useMemo(() => listAllStudioTemplates(), []);
  const { search, setParam } = useUrlFilters();
  const [developers, setDevelopers] = useState(false);
  const query = search.get('q') ?? '';
  const kind = STEP_KINDS.find(option => option.kind === search.get('kind'))?.kind ?? '';
  const steps = apps.flatMap(app => app.steps);
  const selected = apps.find(app => app.slug === search.get('app'));
  const requested = loading ? search.get('app') : null;
  const shown = findAppSteps(selected ? [selected] : apps, query, kind);
  const filtering = Boolean(query || kind || selected);
  const matches = shown.reduce((sum, app) => sum + app.hits.length, 0);

  return (
    <>
      <FilterBar label="Search apps or steps" placeholder="Search apps or steps" query={query} onSearch={q => setParam({ q })}
        choices={{ label: "App", value: selected?.slug ?? 'all',
          onValueChange: value => setParam({ app: value === 'all' ? '' : value }),
          options: [{ value: 'all', label: 'All apps' }, ...apps.map(app => ({ value: app.slug, label: app.name }))]}}
        appliedFilters={selected || requested ? [{ id: 'app', label: selected?.name ?? requested!, onRemove: () => setParam({ app: '' }) }] : []}>
        <FilterPills
          label="Filter by step type"
          value={kind}
          onChange={value => setParam({ kind: value })}
          options={[
            { value: '', label: 'All', count: loading ? undefined : steps.length },
            ...STEP_KINDS.map(option => ({
              value: option.kind,
              label: option.label,
              count: loading ? undefined : steps.filter(step => step.kind === option.kind).length,
            })),
          ]}
        />
      </FilterBar>
      {loading ? null : !steps.length ? (
        <EmptyState icon={<LayoutGrid />} title="No app steps yet" description="Refresh to check for registered app steps." primaryLabel="Refresh" onPrimary={retry} />
      ) : shown.length ? (
        <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="studio-muted text-sm" role="status">
            {plural(shown.length, 'app')}, {filtering ? `${matches} of ${plural(steps.length, 'step')}` : plural(matches, 'step')}
          </span>
          <Button size="sm" aria-pressed={developers} onClick={() => setDevelopers(!developers)}>For developers</Button>
        </div>
        <ul className="studio-steps-list">
          {shown.map(app => (
            <AppRow
              key={app.slug}
              app={app}
              developers={developers}
              filtering={filtering}
              view={`${kind} ${query}`}
              startsOpen={filtering || app.slug === apps[0]?.slug}
              templateCount={templates.filter(template => template.apps.includes(app.slug)).length}
            />
          ))}
        </ul>
        </>
      ) : (
        <EmptyState
          icon={<Search />}
          title={query ? `No app steps match “${query}”` : 'No app steps of this type'}
          description="Try another word."
          primaryLabel="Clear search"
          onPrimary={() => setParam({ q: '', kind: '', app: '' })}
        />
      )}
    </>
  );
}

function AppRow({
  app,
  view,
  startsOpen,
  developers,
  filtering,
  templateCount,
}: {
  app: ReturnType<typeof findAppSteps>[number];
  /** The search and filter on screen. A row opened or closed by hand stays so until they change. */
  view: string;
  startsOpen: boolean;
  developers: boolean;
  filtering: boolean;
  templateCount: number;
}) {
  const frame = useFlowsFrame();
  const [chosen, setChosen] = useState<{ view: string; open: boolean }>();
  const [expanded, setExpanded] = useState(false);
  const [operation, setOperation] = useState('');
  const selected = app.hits.find(step => step.id === operation) ?? app.hits[0];
  const canExpand = !filtering && STEP_KINDS.some(({ kind }) => app.hits.filter(step => step.kind === kind).length > 3);
  const open = chosen?.view === view ? chosen.open : startsOpen;
  const status = appStatus(app.slug, frame?.consoleState);
  const bodyId = useId();

  return (
    <li className="studio-steps-app">
      <div className="flex items-center">
        <h2 className="min-w-0 flex-1">
          <button
            type="button"
            className="studio-steps-row"
            aria-expanded={open}
            aria-controls={open ? bodyId : undefined}
            onClick={() => setChosen({ view, open: !open })}
          >
            <ServiceIcon slug={app.slug} />
            <span className="studio-steps-title">
              <span className="studio-steps-name">{app.name}</span>
              <span className="studio-steps-counts">{stepSummary(app.steps)}</span>
            </span>
            {status && (
              <span className="studio-steps-state">
                <StatusMark tone={status.on ? 'ok' : 'neutral'}>{status.words}</StatusMark>
              </span>
            )}
            {!(open && canExpand) && <ChevronDown className="studio-steps-chevron" size={16} aria-hidden="true" />}
          </button>
        </h2>
        {open && canExpand && (
          <button type="button" className="studio-steps-expand" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? 'Show fewer steps' : `Show all ${app.hits.length} steps`}
            <ChevronDown size={14} aria-hidden />
          </button>
        )}
      </div>
      {open && (
        <div id={bodyId} className="studio-steps-body">
          <div className="studio-steps-bar">
            {templateCount > 0 && (
              <Link className="studio-steps-link" href={`/templates?app=${encodeURIComponent(app.slug)}`}>
                See {plural(templateCount, `${app.name} template`)} →
              </Link>
            )}
            {status?.on === false && frame?.consoleUrl && (
              <a className="studio-steps-link" href={`${frame.consoleUrl}/apps`}>
                Turn on {app.name} in Console
              </a>
            )}
          </div>
          {STEP_KINDS.map(({ kind, heading }) => {
            const steps = app.hits.filter(step => step.kind === kind);
            return steps.length ? (
              <section key={kind} className="studio-steps-group">
                <h3>
                  {heading} <span>{steps.length}</span>
                </h3>
                <ul>
                  {(canExpand && !expanded ? steps.slice(0, 3) : steps).map(step => (
                    <li key={step.id}>
                      <span>{step.name}</span>
                      {step.text && <p>{step.text}</p>}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null;
          })}
          {developers && selected && (
            <details>
              <summary>For developers</summary>
              <label className="studio-field">
                <span>Step</span>
                <select className="studio-input" value={selected.id} onChange={event => setOperation(event.target.value)}>
                  {app.hits.map(step => <option key={step.id} value={step.id}>{step.name}</option>)}
                </select>
              </label>
              <DeveloperFacts key={selected.id} step={selected} />
            </details>
          )}
        </div>
      )}
    </li>
  );
}

function schemaFields(schema: Record<string, unknown>) {
  const fields = schema.properties;
  if (!fields || typeof fields !== 'object') return typeof schema.type === 'string' ? schema.type : 'Not known';
  return Object.entries(fields).map(([name, spec]) => {
    const type = spec?.type === 'string' ? 'text' : spec?.type;
    const optional = Array.isArray(schema.required) && !schema.required.includes(name);
    return [optional && 'optional', name.replaceAll('_', ' '), type && `(${type})`].filter(Boolean).join(' ');
  }).join(', ') || 'Not known';
}

function DeveloperFacts({ step }: { step: AppStep }) {
  const operationLabel = step.kind === 'event' ? 'Event' : 'Operation';
  const copied = step.schemaHash ? 'schema hash' : step.kind === 'event' ? 'event name' : 'operation';
  return (
    <div className="studio-steps-dev">
      <dl>
        <div>
          <dt>{operationLabel}</dt>
          <dd>{step.operation}</dd>
        </div>
        {step.tool && <>
          <div><dt>Input</dt><dd>{schemaFields(step.tool.inputSchema)}</dd></div>
          <div><dt>Output</dt><dd>{schemaFields(step.tool.outputSchema)}</dd></div>
          <div><dt>Effect</dt><dd>{step.tool.sideEffects === 'none' ? 'Read only' :
            step.tool.sideEffects === 'idempotent' ? 'Repeating the request has the same effect' : 'Each request can write again'}</dd></div>
        </>}
      </dl>
      {step.tool && <CopyButton label={`Copy operation ID of ${step.name}`} text="Copy operation ID" value={step.operation} />}
      <details>
        <summary>Identifiers</summary>
        <dl>
          <div><dt>ID</dt><dd className="mono">{step.id}</dd></div>
          {step.schemaHash && <div><dt>Schema hash</dt><dd className="mono">{step.schemaHash}</dd></div>}
        </dl>
        <CopyButton label={`Copy ${copied} of ${step.name}`} text={`Copy ${copied}`} value={step.schemaHash ?? step.operation} />
      </details>
    </div>
  );
}
