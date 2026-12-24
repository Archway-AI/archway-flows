'use client';

import { Button, EmptyState } from '@archwayai/ui/ui';
import { ChevronDown, Search } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useId, useMemo, useState } from 'react';
import { useFlowsFrame } from '../../components/FlowsAppFrame';
import {
  CopyButton,
  FilterPills,
  ListToolbar,
  SearchField,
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
      <p className="studio-page-lead">
        What each app can start, look up, or do inside an automation.
      </p>
      <ResourceView value={resource} retry={retry}>
        {(manifests: ExtensionManifest[]) => <AppList manifests={manifests} retry={retry} />}
      </ResourceView>
    </div>
  );
}

function AppList({ manifests, retry }: { manifests: ExtensionManifest[]; retry: () => void }) {
  const apps = useMemo(() => listAppSteps(manifests), [manifests]);
  const templates = useMemo(() => listAllStudioTemplates(), []);
  const { search, setParam } = useUrlFilters();
  const query = search.get('q') ?? '';
  const kind = STEP_KINDS.find(option => option.kind === search.get('kind'))?.kind ?? '';
  const steps = apps.flatMap(app => app.steps);
  const shown = findAppSteps(apps, query, kind);
  const filtering = Boolean(query || kind);

  if (!steps.length) {
    return <EmptyState title="No app steps yet" primaryLabel="Refresh" onPrimary={retry} />;
  }

  return (
    <>
      <ListToolbar
        count={`${plural(shown.length, 'app')} · ${plural(shown.flatMap(app => app.hits).length, 'step')}`}
      >
        <SearchField label="Search apps or steps" value={query} onChange={q => setParam({ q })} />
        <FilterPills
          label="Filter by step type"
          value={kind}
          onChange={value => setParam({ kind: value })}
          options={[
            { value: '', label: 'All', count: steps.length },
            ...STEP_KINDS.map(option => ({
              value: option.kind,
              label: option.label,
              count: steps.filter(step => step.kind === option.kind).length,
            })),
          ]}
        />
      </ListToolbar>
      {shown.length ? (
        <ul className="studio-steps-list">
          {shown.map(app => (
            <AppRow
              key={app.slug}
              app={app}
              view={`${kind} ${query}`}
              startsOpen={filtering || app.slug === apps[0]?.slug}
              templateCount={templates.filter(template => template.apps.includes(app.slug)).length}
            />
          ))}
        </ul>
      ) : (
        <EmptyState
          icon={<Search size={16} />}
          title={query ? `No app steps match "${query}"` : 'No app steps of this type'}
          description="Try another word, such as order, ticket, review, or pause."
          primaryLabel="Clear search"
          onPrimary={() => setParam({ q: '', kind: '' })}
        />
      )}
    </>
  );
}

function AppRow({
  app,
  view,
  startsOpen,
  templateCount,
}: {
  app: ReturnType<typeof findAppSteps>[number];
  /** The search and filter on screen. A row opened or closed by hand stays so until they change. */
  view: string;
  startsOpen: boolean;
  templateCount: number;
}) {
  const frame = useFlowsFrame();
  const [chosen, setChosen] = useState<{ view: string; open: boolean }>();
  const [developers, setDevelopers] = useState(false);
  const open = chosen?.view === view ? chosen.open : startsOpen;
  const status = appStatus(app.slug, frame?.consoleState);
  const bodyId = useId();

  return (
    <li className="studio-steps-app">
      <h2>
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
              <StatusMark tone={status === 'on' ? 'ok' : 'neutral'}>
                {status === 'on' ? 'On' : 'Not turned on'}
              </StatusMark>
            </span>
          )}
          <ChevronDown className="studio-steps-chevron" size={16} aria-hidden="true" />
        </button>
      </h2>
      {open && (
        <div id={bodyId} className="studio-steps-body">
          <div className="studio-steps-bar">
            {templateCount > 0 && (
              <Link className="studio-steps-link" href={`/templates?app=${encodeURIComponent(app.slug)}`}>
                See {plural(templateCount, `${app.name} template`)} →
              </Link>
            )}
            {status === 'off' && frame?.consoleUrl && (
              <a className="studio-steps-link" href={`${frame.consoleUrl}/apps`}>
                Turn on {app.name} in Console
              </a>
            )}
            <Button size="sm" aria-pressed={developers} onClick={() => setDevelopers(!developers)}>
              For developers
            </Button>
          </div>
          {STEP_KINDS.map(({ kind, heading }) => {
            const steps = app.hits.filter(step => step.kind === kind);
            return steps.length ? (
              <section key={kind} className="studio-steps-group">
                <h3>
                  {heading} <span>{steps.length}</span>
                </h3>
                <ul>
                  {steps.map(step => (
                    <li key={step.id}>
                      <strong>{step.name}</strong>
                      {step.text && <p>{step.text}</p>}
                      {developers && <DeveloperFacts step={step} />}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null;
          })}
        </div>
      )}
    </li>
  );
}

function DeveloperFacts({ step }: { step: AppStep }) {
  const operationLabel = step.kind === 'event' ? 'Event' : 'Operation';
  const copied = step.schemaHash ? 'schema hash' : step.kind === 'event' ? 'event name' : 'operation';
  return (
    <div className="studio-steps-dev">
      <dl>
        <div>
          <dt>ID</dt>
          <dd className="mono">{step.id}</dd>
        </div>
        <div>
          <dt>{operationLabel}</dt>
          <dd className="mono">{step.operation}</dd>
        </div>
        {step.schemaHash && (
          <div>
            <dt>Schema hash</dt>
            <dd className="mono" title={step.schemaHash}>
              {step.schemaHash.slice(0, 23)}…
            </dd>
          </div>
        )}
      </dl>
      <CopyButton label={`Copy ${copied} of ${step.name}`} value={step.schemaHash ?? step.operation} />
    </div>
  );
}
