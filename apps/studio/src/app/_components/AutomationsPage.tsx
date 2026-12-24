'use client';

import { Badge, Button, EmptyState } from '@archwayai/ui/ui';
import { Search, TriangleAlert, Workflow, Zap } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useMemo, useState } from 'react';
import { useFlowsPageHeader } from '../../components/FlowsAppFrame';
import { ImportFlowModal } from '../../components/ImportFlowModal';
import { FilterPills, ListToolbar, SearchField, ServiceIcon, StatusMark } from '../../components/list-parts';
import { FLOW_STATES, flowState, loadAutomations, startsWhen } from '../../lib/automations';
import { runState, whenText } from '../../lib/run-words';
import { listAllStudioTemplates } from '../../lib/standalone-catalog';
import { getStudioDataSource } from '../../lib/studio-data-source';
import type { StudioFlowSummary } from '../../lib/types';
import { useCanCreate, ViewOnlyNote } from './automation-access';
import { NewAutomationDialog, type NewStep } from './NewAutomationDialog';
import { useResource, useUrlFilters } from './resource';
import { TemplateRows } from './TemplatesPage';

const FIRST_TEMPLATES = ['commerce-high-value-order-hold', 'helpdesk-vip-ai-triage', 'reviews-negative-sla-alert'];

// The roles are written out because a table laid out as blocks loses them in Safari.
const COLUMNS = (
  <thead role="rowgroup">
    <tr role="row">
      {['Automation', 'Starts when', 'State', 'Last run'].map(column => (
        <th key={column} role="columnheader" scope="col">{column}</th>
      ))}
    </tr>
  </thead>
);

function AutomationRow({ row }: { row: StudioFlowSummary }) {
  const href = `/flows/${encodeURIComponent(row.slug)}`;
  const start = row.trigger && startsWhen(row.trigger);
  const state = flowState(row.status);
  const result = row.lastRun ? runState(row.lastRun) : null;
  const failed = result?.tone === 'failed';
  return (
    <tr role="row" data-failed={failed || undefined}>
      <td role="cell" className="studio-auto-name">
        <Link href={href}>{row.title}</Link>
        {row.lastRun && failed ? (
          <p>
            <Link className="studio-auto-failed" href={`/runs?run=${encodeURIComponent(row.lastRun.id)}`}>
              See what failed on the last run<span className="studio-sr-only"> of {row.title}</span>
            </Link>
          </p>
        ) : (
          row.description && <p>{row.description}</p>
        )}
      </td>
      <td role="cell" className="studio-auto-start">
        {start && (
          <span>
            {start.app ? (
              <ServiceIcon slug={start.app} />
            ) : (
              <span className="studio-auto-choice-icon" aria-hidden="true">
                <Zap size={14} />
              </span>
            )}
            <span>{start.words}</span>
          </span>
        )}
      </td>
      <td role="cell">
        <Badge tone={state.tone}>
          <span className="studio-auto-dot" aria-hidden="true" />
          {state.label}
        </Badge>
      </td>
      <td role="cell" className="studio-auto-last">
        {row.lastRun === null && <span className="studio-muted">Never run</span>}
        {row.lastRun && result && (
          <>
            {(row.lastRun.dryRun || row.lastRun.startedAt) && (
              <span>
                {[row.lastRun.dryRun && 'Test run', row.lastRun.startedAt && whenText(row.lastRun.startedAt)].filter(Boolean).join(' · ')}
              </span>
            )}
            <StatusMark tone={result.tone}>{result.word}</StatusMark>
          </>
        )}
      </td>
    </tr>
  );
}

export function AutomationTable({ rows }: { rows: readonly StudioFlowSummary[] }) {
  return (
    <table role="table" className="studio-auto-table">
      {COLUMNS}
      <tbody role="rowgroup">
        {rows.map(row => (
          <AutomationRow key={row.slug} row={row} />
        ))}
      </tbody>
    </table>
  );
}

function AutomationList({ rows }: { rows: readonly StudioFlowSummary[] }) {
  const { search, setParam } = useUrlFilters();
  const query = search.get('q') ?? '';
  const status = search.get('status') ?? '';
  const term = query.trim().toLowerCase();
  const shown = rows.filter(
    row =>
      (!status || row.status === status) &&
      `${row.title} ${row.slug} ${row.description ?? ''}`.toLowerCase().includes(term),
  );
  const state = FLOW_STATES.find(entry => entry.value === status);

  return (
    <>
      <ListToolbar count={`${shown.length} of ${rows.length}`}>
        <SearchField label="Search automations" value={query} onChange={q => setParam({ q })} />
        <FilterPills
          label="State"
          value={status}
          onChange={value => setParam({ status: value })}
          options={[
            { value: '', label: 'All', count: rows.length },
            ...FLOW_STATES.map(({ value, label }) => ({ value, label, count: rows.filter(row => row.status === value).length })),
          ]}
        />
      </ListToolbar>
      {shown.length ? (
        <AutomationTable rows={shown} />
      ) : (
        <EmptyState
          icon={<Search size={16} />}
          title="No automations match these filters"
          description={
            term
              ? `Nothing${state ? ` in ${state.label}` : ''} matched "${query.trim()}".`
              : state && `Nothing is in ${state.label}.`
          }
          primaryLabel="Clear filters"
          onPrimary={() => setParam({ q: '', status: '' })}
        />
      )}
    </>
  );
}

function NoAutomations({
  apiEnabled,
  canCreate,
  onStart,
}: {
  apiEnabled: boolean;
  canCreate: boolean;
  onStart: (step: NewStep) => void;
}) {
  const templates = useMemo(() => listAllStudioTemplates(), []);
  if (!canCreate) {
    return (
      <EmptyState icon={<Workflow size={16} />} title="No automations yet" description="Nobody in this organization has made one yet.">
        <Link className="studio-button" href="/templates">
          See templates
        </Link>
      </EmptyState>
    );
  }
  return (
    <>
      <EmptyState
        icon={<Workflow size={16} />}
        title="No automations yet"
        description="Start from a ready-made template, build one yourself, or import one from n8n."
      >
        <div className="studio-auto-empty-actions">
          <Link className="studio-button studio-primary" href="/templates">
            Browse templates
          </Link>
          <Button onClick={() => onStart('empty')}>Start empty</Button>
          <Button onClick={() => onStart('import')}>Import from n8n or a file</Button>
        </div>
      </EmptyState>
      <section className="studio-section" aria-label="Start with a template">
        <div className="studio-auto-section-head">
          <h2>Start with a template</h2>
          <Link href="/templates">Browse all {templates.length} templates</Link>
        </div>
        <TemplateRows
          templates={templates.filter(template => FIRST_TEMPLATES.includes(template.slug))}
          apiEnabled={apiEnabled}
          canCreate
          heading="h3"
        />
      </section>
    </>
  );
}

function Loading() {
  const { search, setParam } = useUrlFilters();
  return (
    <>
      <ListToolbar count="Loading…">
        <SearchField label="Search automations" value={search.get('q') ?? ''} onChange={q => setParam({ q })} />
      </ListToolbar>
      <table role="table" className="studio-auto-table" aria-busy="true" aria-label="Loading automations">
        {COLUMNS}
        <tbody role="rowgroup" aria-hidden="true">
          {[0, 1, 2, 3, 4].map(index => (
            <tr role="row" key={index}>
              {[0, 1, 2, 3].map(cell => (
                <td role="cell" key={cell}>
                  <div className="studio-skeleton" />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function AutomationsPage({ apiEnabled = false }: { apiEnabled?: boolean }) {
  const canCreate = useCanCreate();
  const dataSource = useMemo(() => getStudioDataSource(apiEnabled), [apiEnabled]);
  const [resource, retry] = useResource(useCallback(() => loadAutomations(dataSource), [dataSource]));
  const [step, setStep] = useState<NewStep | null>(null);
  const [openApi, setOpenApi] = useState(false);
  const router = useRouter();
  useFlowsPageHeader(
    useMemo(
      () => (canCreate ? { actions: { primary: { label: 'New automation', onSelect: () => setStep('choose') } } } : null),
      [canCreate],
    ),
  );

  return (
    <div className="studio-page studio-auto">
      <p className="studio-page-lead">Automate routine checks, alerts and approvals.</p>
      {!canCreate && <ViewOnlyNote />}
      {resource.state === 'loading' && <Loading />}
      {resource.state === 'error' && (
        <EmptyState
          role="alert"
          icon={<TriangleAlert size={16} />}
          title="Automations could not load"
          description={resource.message}
          primaryLabel="Try again"
          onPrimary={retry}
        />
      )}
      {resource.state === 'ready' &&
        (resource.data.length ? (
          <AutomationList rows={resource.data} />
        ) : (
          <NoAutomations apiEnabled={apiEnabled} canCreate={canCreate} onStart={setStep} />
        ))}
      {step && canCreate && (
        <NewAutomationDialog step={step} onStep={setStep} onOpenApi={() => setOpenApi(true)} dataSource={dataSource} />
      )}
      <ImportFlowModal
        open={openApi}
        initialTab="openapi"
        dataSource={dataSource}
        onClose={() => setOpenApi(false)}
        onImportedFlow={saved => router.push(`/flows/${encodeURIComponent(saved.slug)}?mode=edit`)}
      />
    </div>
  );
}
