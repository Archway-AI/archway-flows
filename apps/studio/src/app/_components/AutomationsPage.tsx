'use client';

import { SlowRetry } from '../../components/SlowRetry';
import { DataTable, Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, EmptyState } from '@archwayai/ui/ui';
import { Play, Clock, Search, TriangleAlert, Workflow } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { FlowsApiError } from '../../lib/api-client';
import { useFlowsPageHeader } from '../../components/FlowsAppFrame';
import { ImportFlowModal } from '../../components/ImportFlowModal';
import { FilterBar, FilterPills, ServiceIcon, StatusMark } from '../../components/list-parts';
import { FLOW_STATES, flowState, isPausedFlowStatus, loadAutomations, matchesFlowStatus, normalizeFlowStatusFilter, startsWhen } from '../../lib/automations';
import { runState, whenText } from '../../lib/run-words';
import { SIMULATED_RUN_BANNER_LABEL } from '../../lib/run-provenance';
import { useStudioDataSource } from '../../lib/studio-session';
import type { StudioFlowSummary } from '../../lib/types';
import { useCanCreate, ViewOnlyNote } from './automation-access';
import { NewAutomationDialog, type BackgroundCreation, type ImportSource, type NewStep } from './NewAutomationDialog';
import { useResource, useUrlFilters } from './resource';
function describeLifecycleError(reason: unknown, action: string): string {
  if (reason instanceof FlowsApiError && (reason.status === 404 || reason.status === 405 || reason.status === 501)) {
    return `${action} is not supported by the connected API version.`;
  }
  return reason instanceof Error && reason.message ? reason.message : `Unable to ${action.toLowerCase()}.`;
}

export function AutomationTable({
  rows,
  loading,
  busySlug,
  onTogglePause,
  onDelete,
}: {
  rows: readonly StudioFlowSummary[];
  loading?: boolean;
  busySlug?: string | null;
  onTogglePause?: (row: StudioFlowSummary) => void;
  onDelete?: (row: StudioFlowSummary) => void;
}) {
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of rows) {
    if (names.has(row.title)) duplicates.add(row.title);
    names.add(row.title);
  }
  const hasActions = Boolean(onTogglePause || onDelete);
  return (
    <DataTable
      label="Automations"
      state={loading ? 'loading' : 'ready'}
      rows={rows}
      rowId={row => row.slug ? `flow:${row.slug}` : `missing:${rows.indexOf(row)}`}
      columns={[
        {
          id: 'title', width: hasActions ? '34%' : '40%', label: 'Automation', phone: 'primary',
          cell: row => !row.slug
            ? <span>{row.title} <span className="text-ds-muted">Link unavailable</span></span>
            : <Link className="studio-row-name automation-title" title={duplicates.has(row.title) ? `${row.title} (${row.slug})` : row.title} href={`/flows/${encodeURIComponent(row.slug)}`}>{row.title}{duplicates.has(row.title) && ` (${row.slug})`}</Link>,
          detail: row => <span className="line-clamp-1 font-normal text-ds-muted" title={row.description}>{row.description}</span>,
        },
        {
          id: 'start', width: hasActions ? '24%' : '28%', label: 'Starts when', phone: 'secondary',
          cell: row => {
            const start = row.trigger && startsWhen(row.trigger);
            return start && <span className="studio-start-words inline-flex items-center gap-2">
              <span className="studio-start-icon">{start.app ? <ServiceIcon slug={start.app} /> : row.trigger?.type === 'schedule' ? <Clock size={15} aria-hidden /> : row.trigger?.type === 'manual' ? <Play size={15} aria-hidden /> : <Workflow size={15} aria-hidden />}</span>
              {start.words}
            </span>;
          },
        },
        {
          id: 'state', label: 'State', phone: 'state',
          cell: row => {
            const state = flowState(row.status);
            return state.tone === 'ok' ? <Badge tone="ok">{state.label}</Badge> :
              <><span className="hidden sm:inline"><Badge tone="idle">{state.label}</Badge></span><span className="sm:hidden">{state.label}</span></>;
          },
        },
        {
          id: 'last', label: 'Last run', phone: 'value',
          cell: ({ lastRun, title }) => {
            if (!lastRun) return lastRun === null ? <span className="max-sm:text-[13px] text-ds-muted">Never run</span> : <span>—</span>;
            const result = runState(lastRun);
            const lastRunSimulated = !lastRun.dryRun && (lastRun.has_simulated_steps === true || lastRun.hasSimulatedSteps === true);
            return <div>
              <span className="hidden sm:inline whitespace-nowrap">{[lastRun.dryRun && 'Test run', lastRun.startedAt && whenText(lastRun.startedAt)].filter(Boolean).join(', ')}</span>
              {result.tone !== 'failed' && <div>{lastRunSimulated && result.tone === 'ok' ? <Badge tone="warn" title={SIMULATED_RUN_BANNER_LABEL}>Simulated</Badge> : result.tone === 'ok' ? <span className="studio-muted studio-auto-succeeded">{result.word}</span> : <StatusMark tone={result.tone}>{result.word}</StatusMark>}</div>}
              {result.tone === 'failed' && (
                <Link className="studio-auto-failed" href={`/runs?run=${encodeURIComponent(lastRun.id)}`}>
                  <span className="hidden sm:inline">See failed run</span><span className="sm:hidden">Failed</span><span className="studio-sr-only"> of {title}</span>
                </Link>
              )}
            </div>;
          },
        },
        ...(hasActions
          ? [
              {
                id: 'actions',
                label: 'Actions',
                cell: (row: StudioFlowSummary) => {
                  const rowBusy = busySlug === row.slug;
                  const canPause = row.status === 'active' || isPausedFlowStatus(row.status);
                  return (
                    <div className="flex items-center justify-end gap-2">
                      {onTogglePause && canPause && (
                        <button
                          type="button"
                          className="studio-button"
                          disabled={rowBusy}
                          aria-label={`${row.status === 'active' ? 'Pause' : 'Resume'} ${row.title}`}
                          onClick={() => onTogglePause(row)}
                        >
                          {row.status === 'active' ? 'Pause' : 'Resume'}
                        </button>
                      )}
                      {onDelete && (
                        <button
                          type="button"
                          className="studio-button"
                          disabled={rowBusy}
                          aria-label={`Delete ${row.title}`}
                          onClick={() => onDelete(row)}
                        >
                          Delete
                        </button>
                      )}
                    </div>
                  );
                },
              },
            ]
          : []),
      ]}
    />
  );
}

function AutomationList({
  rows,
  loading,
  busySlug,
  onTogglePause,
  onDelete,
}: {
  rows: readonly StudioFlowSummary[];
  loading?: boolean;
  busySlug?: string | null;
  onTogglePause?: (row: StudioFlowSummary) => void;
  onDelete?: (row: StudioFlowSummary) => void;
}) {
  const { search, setParam } = useUrlFilters();
  const query = search.get('q') ?? '';
  const status = search.get('status') ?? '';
  const term = query.trim().toLowerCase();
  const start = search.get('start') ?? '';
  const triggers = [...new Set(rows.flatMap(row => row.trigger ? [startsWhen(row.trigger).words] : []))].sort();
  const shown = rows.filter(
    row =>
      (!start || (row.trigger && startsWhen(row.trigger).words === start)) &&
      (!status || matchesFlowStatus(row.status, status)) &&
      `${row.title} ${row.slug} ${row.description ?? ''}`.toLowerCase().includes(term),
  );
  const state = FLOW_STATES.find(entry => entry.value === normalizeFlowStatusFilter(status));
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtering = Boolean(term || start || status);

  return (
    <>
      {!filtering && (
        <div className="sm:hidden">
          <Button aria-expanded={filtersOpen} aria-controls="automation-filters" onClick={() => setFiltersOpen(open => !open)}>
            <Search size={14} aria-hidden />Search and filter
          </Button>
        </div>
      )}
      <div id="automation-filters" className={filtersOpen || filtering ? undefined : 'hidden sm:block'}>
        <FilterBar label="Search automations" placeholder="Search automations" query={query} onSearch={q => setParam({ q })}
          choices={{ label: "Starts when", value: start || 'all',
            onValueChange: value => setParam({ start: value === 'all' ? '' : value }),
            options: [{ value: 'all', label: 'All triggers' }, ...triggers.map(label => ({ value: label, label }))]}}
          appliedFilters={start ? [{ id: 'start', label: start, onRemove: () => setParam({ start: '' }) }] : []}>
          <FilterPills
            label="State"
            value={normalizeFlowStatusFilter(status)}
            onChange={value => setParam({ status: value })}
            options={[
              { value: '', label: 'All', pending: loading, count: loading ? undefined : rows.length },
              ...FLOW_STATES.map(({ value, label }) => ({
                value,
                label,
                pending: loading,
                count: loading ? undefined : rows.filter(row => matchesFlowStatus(row.status, value)).length,
              })),
            ]}
          />
        </FilterBar>
      </div>
      {loading || shown.length ? (
        <div className={filtering ? 'studio-filtered-list' : undefined}>
          <AutomationTable rows={shown} loading={loading} busySlug={busySlug} onTogglePause={onTogglePause} onDelete={onDelete} />
          {!loading && filtering && <p className="studio-table-foot" role="status">{shown.length} of {rows.length} automations</p>}
        </div>
      ) : (
        <EmptyState
          icon={<Search />}
          title={term ? `No automation matches “${query.trim()}”` : 'No automations match these filters'}
          description={
            term
              ? 'Try another word, or look in all states.'
              : state && `Nothing is in ${state.label}.`
          }
        >
          <Button onClick={() => setParam({ q: '', status: '', start: '' })}>Clear filters</Button>
        </EmptyState>
      )}
    </>
  );
}

function NoAutomations({ canCreate, onStart }: { canCreate: boolean; onStart: () => void }) {
  return <EmptyState icon={<ServiceIcon slug="flows" />} title="No automations yet"
    description={canCreate ? 'An automation does a job when something happens, like holding a large order.' : 'Runs start when an automation is turned on.'}>
    <div className="studio-auto-empty-actions">
      {canCreate && <Button variant="primary" onClick={onStart}>New automation</Button>}
      <Link className={canCreate ? "studio-button" : "studio-button studio-test-primary"} href="/templates">See templates</Link>
    </div>
  </EmptyState>;
}

export function AutomationsPage({ apiEnabled = false }: { apiEnabled?: boolean }) {
  const canCreate = useCanCreate();
  const dataSource = useStudioDataSource(apiEnabled);
  const [resource, retry] = useResource(useCallback(() => loadAutomations(dataSource), [dataSource]));
  const [background, setBackground] = useState<BackgroundCreation>();
  const [step, setStep] = useState<NewStep | null>(null);
  const [review, setReview] = useState<ImportSource>();
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<{ readonly tone: 'status' | 'error'; readonly message: string } | null>(null);
  const [confirmPauseRow, setConfirmPauseRow] = useState<StudioFlowSummary | null>(null);
  const [confirmDeleteRow, setConfirmDeleteRow] = useState<StudioFlowSummary | null>(null);
  const router = useRouter();
  const { search, setParam } = useUrlFilters();

  async function applyStatus(row: StudioFlowSummary, nextStatus: 'active' | 'inactive' | 'paused') {
    if (!dataSource.setFlowStatus || busySlug) return;
    const pausing = isPausedFlowStatus(nextStatus);
    setBusySlug(row.slug);
    setActionNotice(null);
    try {
      await dataSource.setFlowStatus(row.slug, nextStatus);
      setConfirmPauseRow(null);
      setActionNotice({
        tone: 'status',
        message: pausing ? `Paused “${row.title}”.` : `Resumed “${row.title}”.`,
      });
      retry();
    } catch (reason) {
      setActionNotice({
        tone: 'error',
        message: describeLifecycleError(reason, pausing ? 'Pausing automations' : 'Resuming automations'),
      });
    } finally {
      setBusySlug(null);
    }
  }

  async function applyDelete(row: StudioFlowSummary) {
    if (!dataSource.deleteFlow || busySlug) return;
    setBusySlug(row.slug);
    setActionNotice(null);
    try {
      await dataSource.deleteFlow(row.slug);
      setConfirmDeleteRow(null);
      setActionNotice({ tone: 'status', message: `Deleted “${row.title}”.` });
      retry();
    } catch (reason) {
      setActionNotice({ tone: 'error', message: describeLifecycleError(reason, 'Deleting automations') });
    } finally {
      setBusySlug(null);
    }
  }
  useEffect(() => {
    if (canCreate && search.get('new') === '1') {
      setStep('choose');
      setParam({ new: '' });
    }
  }, [canCreate, search, setParam]);
  const empty = resource.state === 'ready' && !resource.data.length;
  useFlowsPageHeader(
    useMemo(
      () => (canCreate && !empty && resource.state !== 'error' ? { actions: { secondary: [{ label: 'Templates', href: '/templates' }], primary: { label: 'New automation', onSelect: () => setStep('choose') } } } : null),
      [canCreate, empty, resource.state],
    ),
  );

  return (
    <div className="studio-page studio-auto">
      {!canCreate && <ViewOnlyNote />}
      {actionNotice && (
        <div
          className={actionNotice.tone === 'error' ? 'studio-banner is-error' : 'studio-banner'}
          role={actionNotice.tone === 'error' ? 'alert' : 'status'}
        >
          <span>{actionNotice.message}</span>
          <button type="button" className="studio-button" onClick={() => setActionNotice(null)}>
            Dismiss
          </button>
        </div>
      )}
      {resource.state === 'loading' && <><SlowRetry retry={retry} /><AutomationList rows={[]} loading /></>}
      {resource.state === 'error' && (
        <EmptyState
          role="alert"
          icon={<TriangleAlert />}
          title="Automations did not load"
          description={resource.message}
          primaryLabel="Try again"
          onPrimary={retry}
        />
      )}
      {resource.state === 'ready' &&
        (resource.data.length ? (
          <AutomationList
            rows={resource.data}
            busySlug={busySlug}
            onTogglePause={
              canCreate && dataSource.setFlowStatus
                ? row => {
                    if (row.status === 'active') setConfirmPauseRow(row);
                    else if (isPausedFlowStatus(row.status)) void applyStatus(row, 'active');
                  }
                : undefined
            }
            onDelete={canCreate && dataSource.deleteFlow ? row => setConfirmDeleteRow(row) : undefined}
          />
        ) : (
          <NoAutomations canCreate={canCreate} onStart={() => setStep('choose')} />
        ))}
      <Dialog open={Boolean(confirmPauseRow)} onOpenChange={open => { if (!open) setConfirmPauseRow(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Pause “{confirmPauseRow?.title}”?</DialogTitle>
            <DialogDescription>New runs will not start until you resume this automation. Runs already in progress finish normally.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" autoFocus disabled={Boolean(busySlug)} onClick={() => setConfirmPauseRow(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={Boolean(busySlug)}
              onClick={() => confirmPauseRow && void applyStatus(confirmPauseRow, 'inactive')}
            >
              {busySlug ? 'Pausing…' : 'Pause automation'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={Boolean(confirmDeleteRow)} onOpenChange={open => { if (!open) setConfirmDeleteRow(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete “{confirmDeleteRow?.title}”?</DialogTitle>
            <DialogDescription>This removes the automation and stops new runs. Past run history remains available.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" autoFocus disabled={Boolean(busySlug)} onClick={() => setConfirmDeleteRow(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={Boolean(busySlug)}
              onClick={() => confirmDeleteRow && void applyDelete(confirmDeleteRow)}
            >
              {busySlug ? 'Deleting…' : 'Delete automation'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {!step && background && <p role="status">{background.pending ? 'Creating…' : background.message}</p>}
      {step && canCreate && (
        <NewAutomationDialog background={background} onBackground={state => {
          setBackground(state);
          if (!state.pending) retry();
        }} step={step} onStep={setStep} onReview={setReview} dataSource={dataSource} />
      )}
      <ImportFlowModal
        open={!!review}
        initialTab={review?.tab}
        initialText={review?.text}
        initialFileName={review?.fileName}
        initialAddress={review?.address}
        dataSource={dataSource}
        onClose={() => setReview(undefined)}
        onImportedFlow={saved => router.push(`/flows/${encodeURIComponent(saved.slug)}?mode=edit`)}
      />
    </div>
  );
}
