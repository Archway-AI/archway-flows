'use client';

import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, EmptyState, SelectField } from '@archwayai/ui/ui';
import { ChevronDown, ChevronUp, CircleCheck, CircleDashed, CircleX, Clock, Code, ExternalLink, RotateCcw, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useFlowsFrame } from '../../components/FlowsAppFrame';
import { CopyButton, FilterPills, ListToolbar, ServiceIcon, StatusMark } from '../../components/list-parts';
import { buildActionLedgerUrl, ReplayConflictError } from '../../lib/api-client';
import { startsWhen } from '../../lib/automations';
import { ensureBrowserBuffer } from '../../lib/browser-shims/ensure-buffer';
import { durationText, RUN_FILTERS, runAgainProblem, runState, stepName, stepState, stoppedBecause, whenText } from '../../lib/run-words';
import { getStudioDataSource } from '../../lib/studio-data-source';
import type { StudioDataSource, StudioRun, StudioRunStep } from '../../lib/types';
import { ResourceView, useResource, useUrlFilters } from './resource';

ensureBrowserBuffer();

const EVERY_AUTOMATION = '*';

interface Again {
  readonly run: StudioRun;
  readonly nodeId: string;
  readonly blocked?: readonly string[];
}

export function RunsPage({
  apiEnabled = false,
  actionLedgerUrl,
}: {
  apiEnabled?: boolean;
  actionLedgerUrl?: string;
}) {
  const dataSource = useMemo(() => getStudioDataSource(apiEnabled), [apiEnabled]);
  const frame = useFlowsFrame();
  const mayRunAgain = !frame?.consoleConfigured || frame.orgRole === 'owner' || frame.orgRole === 'admin';
  const [resource, retry] = useResource(useCallback(() => listNamedRuns(dataSource), [dataSource]));
  const { search, setParam } = useUrlFilters();
  const [openId, setOpenId] = useState('');
  const [again, setAgain] = useState<Again>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const flow = search.get('flow') ?? '';
  const filter = runState(search.get('status') ?? '').filter;

  function ask(next: Again | undefined) {
    setProblem('');
    setAgain(next);
  }

  async function runAgain({ run, nodeId, blocked }: Again) {
    setBusy(true);
    setProblem('');
    try {
      await dataSource.replayRun(run.id, nodeId, Boolean(blocked));
      setAgain(undefined);
      setNotice('A new run started.');
      retry();
    } catch (reason) {
      if (reason instanceof ReplayConflictError) setAgain({ run, nodeId, blocked: reason.blockedNodes });
      else setProblem(runAgainProblem(reason instanceof Error ? reason.message : 'The new run could not start.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="studio-page">
      <p className="studio-page-lead">
        See what your automations did, what is waiting for a person, and where a run stopped. This list holds the newest 50 runs.
      </p>
      <p className="runs-notice" role="status">{notice}</p>

      <ResourceView value={resource} retry={retry}>
        {runs => {
          if (!runs.length) {
            return (
              <EmptyState title="No runs yet" description="Runs appear here once an automation is turned on and something starts it, or after you test one in the editor.">
                <Link className="studio-button studio-primary runs-action" href="/">View automations</Link>
              </EmptyState>
            );
          }

          const now = new Date();
          const titles = new Map(runs.map(run => [run.flowSlug, run.flowTitle ?? run.flowSlug]));
          if (flow && !titles.has(flow)) titles.set(flow, flow);
          const ofFlow = flow ? runs.filter(run => run.flowSlug === flow) : runs;
          const inFilter = (value: string) => ofFlow.filter(run => runState(run.status, run.pendingActionId).filter === value);
          const shown = filter ? inFilter(filter) : ofFlow;
          const recent = `${runs.length} recent ${runs.length === 1 ? 'run' : 'runs'}`;

          return (
            <>
              <ListToolbar count={shown.length === runs.length ? recent : `${shown.length} of ${recent}`}>
                <FilterPills
                  label="Result"
                  value={filter}
                  onChange={status => setParam({ status })}
                  options={[
                    { value: '', label: 'All', count: ofFlow.length },
                    ...RUN_FILTERS.map(option => ({ ...option, count: inFilter(option.value).length }))
                      .filter(option => option.value !== 'cancelled' || option.count || filter === 'cancelled'),
                  ]}
                />
                <SelectField
                  aria-label="Automation"
                  className="runs-choice"
                  triggerClassName="w-full max-sm:h-11"
                  value={flow || EVERY_AUTOMATION}
                  onValueChange={value => setParam({ flow: value === EVERY_AUTOMATION ? '' : value })}
                  options={[
                    { value: EVERY_AUTOMATION, label: 'All automations' },
                    ...[...titles].filter(([slug]) => slug).map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
                  ]}
                />
              </ListToolbar>

              {shown.length ? (
                <div className="runs-table">
                  <div className="runs-grid runs-head" aria-hidden="true">
                    <span>What ran</span>
                    <span>When</span>
                    <span>Result</span>
                    <span>Next step</span>
                  </div>
                  <ul>
                    {shown.map(run => (
                      <RunRow
                        key={run.id}
                        run={run}
                        now={now}
                        open={openId === run.id}
                        onToggle={() => setOpenId(openId === run.id ? '' : run.id)}
                        actionLedgerUrl={actionLedgerUrl}
                      >
                        <RunDetail
                          run={run}
                          dataSource={dataSource}
                          actionLedgerUrl={actionLedgerUrl}
                          mayRunAgain={mayRunAgain}
                          onRunAgain={nodeId => {
                            setNotice('');
                            ask({ run, nodeId });
                          }}
                        />
                      </RunRow>
                    ))}
                  </ul>
                </div>
              ) : (
                <div className="studio-empty">
                  <p>No runs match these filters.</p>
                  <button type="button" className="studio-button runs-action" onClick={() => setParam({ flow: '', status: '' })}>
                    Clear filters
                  </button>
                </div>
              )}
            </>
          );
        }}
      </ResourceView>

      <Dialog open={Boolean(again)} onOpenChange={open => { if (!open && !busy) ask(undefined); }}>
        {again && (
          <DialogContent className="w-[calc(100%-2rem)] [&>[aria-label=Close]]:top-2 [&>[aria-label=Close]]:right-2 [&>[aria-label=Close]]:p-3.5">
            <DialogHeader>
              <DialogTitle className="pr-8">Run again from “{stepName(again.nodeId)}”?</DialogTitle>
              <DialogDescription>
                {again.blocked
                  ? `These steps could repeat a real action: ${again.blocked.map(stepName).join(', ')}. Check what already happened before you go on.`
                  : 'This starts a new run from this step. If a step could repeat a real action, you are asked once more.'}
              </DialogDescription>
            </DialogHeader>
            {problem && <p className="mt-3 text-sm text-ds-danger" role="alert">{problem}</p>}
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <Button className="max-sm:h-11" disabled={busy} onClick={() => ask(undefined)}>Cancel</Button>
              <Button className="max-sm:h-11" variant={again.blocked ? 'danger' : 'primary'} disabled={busy} onClick={() => void runAgain(again)}>
                {again.blocked ? 'Run again anyway' : 'Run again'}
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}

/** A test run held in the browser carries no title, so it takes the automation's. */
async function listNamedRuns(dataSource: StudioDataSource): Promise<StudioRun[]> {
  const runs = await dataSource.listRuns();
  if (runs.every(run => run.flowTitle)) return runs;
  const titles = new Map((await dataSource.listFlows().catch(() => [])).map(flow => [flow.slug, flow.title]));
  return runs.map(run => ({ ...run, flowTitle: run.flowTitle ?? titles.get(run.flowSlug) ?? run.flowSlug }));
}

function ledgerHref(actionLedgerUrl: string | undefined, actionId: string | undefined): string | null {
  return actionLedgerUrl && actionId ? buildActionLedgerUrl(actionLedgerUrl, actionId) : null;
}

function LedgerLink({ href, children, className = 'studio-button runs-action', describedBy }: { href: string; children: ReactNode; className?: string; describedBy?: string }) {
  return (
    <a className={className} href={href} target="_blank" rel="noopener noreferrer" aria-describedby={describedBy}>
      {children}
      <ExternalLink size={14} aria-hidden="true" />
    </a>
  );
}

function RunRow({
  run,
  now,
  open,
  onToggle,
  actionLedgerUrl,
  children,
}: {
  run: StudioRun;
  now: Date;
  open: boolean;
  onToggle: () => void;
  actionLedgerUrl?: string;
  children: ReactNode;
}) {
  const state = runState(run.status, run.pendingActionId);
  const start = run.trigger && startsWhen(run.trigger);
  const review = ledgerHref(actionLedgerUrl, run.pendingActionId);
  const ongoing = state.filter === 'running' || state.filter === 'waiting_approval';
  // Under an hour "12 min ago" already says how long an open run has been open.
  const openFor = ongoing && run.startedAt ? now.getTime() - Date.parse(run.startedAt) : 0;
  const howLong = run.durationMs !== undefined ? durationText(run.durationMs) : openFor >= 3_600_000 ? `${durationText(openFor)} so far` : '';
  const titleId = `run-title-${run.id}`;
  const detailId = `run-detail-${run.id}`;

  return (
    <li className="runs-item" data-tone={state.tone}>
      <div className="runs-grid">
        <div className="runs-what">
          <ServiceIcon slug={start?.app ?? 'flows'} />
          <div>
            <strong id={titleId}>{run.flowTitle}</strong>
            {(run.dryRun || start) && <span>{run.dryRun ? 'Test run from the editor' : start?.words}</span>}
            {state.filter === 'waiting_approval' && <span className="runs-note" data-tone="waiting">Waiting for a person to approve an action.</span>}
            {state.filter === 'failed' && <span className="runs-note" data-tone="failed">{stoppedBecause(run.errorSummary, run.status)}</span>}
          </div>
        </div>
        <div className="runs-when">
          <span>{run.startedAt ? whenText(run.startedAt, now) : run.dryRun ? 'This visit' : 'Not started'}</span>
          {howLong && <span>{howLong}</span>}
        </div>
        <div>
          <StatusMark tone={state.tone}>{state.word}</StatusMark>
        </div>
        <div className="runs-next">
          {review && <LedgerLink href={review} describedBy={titleId}>Review</LedgerLink>}
          <button
            type="button"
            className="studio-button runs-action"
            aria-expanded={open}
            aria-controls={open ? detailId : undefined}
            aria-describedby={titleId}
            onClick={onToggle}
          >
            {open ? 'Hide' : 'Details'}
            {open ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
          </button>
        </div>
      </div>
      {open && <div id={detailId} className="runs-detail">{children}</div>}
    </li>
  );
}

function StepIcon({ status }: { status: string }) {
  const Icon = status === 'succeeded' ? CircleCheck : status === 'failed' || status === 'timed_out' ? CircleX : status === 'skipped' ? CircleDashed : Clock;
  return <Icon size={18} aria-hidden="true" />;
}

function RunDetail({
  run,
  dataSource,
  actionLedgerUrl,
  mayRunAgain,
  onRunAgain,
}: {
  run: StudioRun;
  dataSource: StudioDataSource;
  actionLedgerUrl?: string;
  mayRunAgain: boolean;
  onRunAgain: (nodeId: string) => void;
}) {
  const [resource, retry] = useResource(useCallback(() => dataSource.getRunSteps(run.id), [dataSource, run.id]));
  const state = runState(run.status, run.pendingActionId);

  return (
    <ResourceView value={resource} retry={retry}>
      {rows => {
        const steps: StudioRunStep[] = [...new Map(rows.map(step => [step.nodeId, step])).values()];
        const stoppedAt = state.filter === 'failed' ? steps.findLastIndex(step => step.status === 'failed' || step.status === 'timed_out') : -1;
        const stopped = steps[stoppedAt];
        const actionId = run.pendingActionId ?? stopped?.actionId ?? steps.findLast(step => step.actionId)?.actionId;
        const action = ledgerHref(actionLedgerUrl, actionId);
        const code = run.errorSummary ?? stopped?.error;
        const restartable = stopped && !run.dryRun && !run.isEmbeddedChild && run.trigger?.type !== 'subflow';

        return (
          <>
            {state.filter === 'failed' && (
              <div className="runs-stopped">
                <TriangleAlert size={18} aria-hidden="true" />
                <div>
                  <strong>{stopped ? `Stopped at step ${stoppedAt + 1}: ${stepName(stopped.nodeId)}` : 'This run stopped'}</strong>
                  <p>{stoppedBecause(code, run.status)}</p>
                </div>
              </div>
            )}
            <div className="runs-buttons">
              {restartable && mayRunAgain && (
                <button type="button" className="studio-button studio-primary runs-action" onClick={() => onRunAgain(stopped.nodeId)}>
                  <RotateCcw size={14} aria-hidden="true" />
                  Run again from this step
                </button>
              )}
              {run.flowSlug && (
                <Link className="studio-button runs-action" href={`/flows/${encodeURIComponent(run.flowSlug)}`}>
                  Open automation
                </Link>
              )}
              {action && <LedgerLink href={action}>Open in Action Ledger</LedgerLink>}
            </div>
            {restartable && !mayRunAgain && <p className="studio-muted">An owner or admin can run this again.</p>}

            <h3 className="runs-steps-title">Steps in this run</h3>
            {steps.length ? (
              <ol className="runs-steps">
                {steps.map((step, index) => {
                  const receipt = step.receiptId ? ledgerHref(actionLedgerUrl, step.actionId) : null;
                  return (
                    <li key={step.nodeId} data-status={step.status}>
                      <StepIcon status={step.status} />
                      <div>
                        <strong>{index + 1}. {stepName(step.nodeId)}</strong>
                        <span>
                          {stepState(step.status)}
                          {step.attempt && step.attempt > 1 ? ` after ${step.attempt} tries` : ''}
                        </span>
                        {step.status === 'failed' && <p>{stoppedBecause(step.error)}</p>}
                      </div>
                      <div className="runs-step-side">
                        {receipt && <LedgerLink href={receipt} className="runs-receipt">Receipt</LedgerLink>}
                        {step.durationMs !== undefined && <span>{durationText(step.durationMs)}</span>}
                      </div>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <p className="studio-muted">No steps were recorded for this run.</p>
            )}

            <details className="runs-developers">
              <summary>
                <Code size={14} aria-hidden="true" />
                For developers
              </summary>
              <dl>
                {[
                  ['Run ID', run.id],
                  ['Version ID', run.flowVersionId],
                  ['Step ID', stopped?.nodeId],
                  ['Action ID', actionId],
                  ['Error code', code],
                ].map(([label, value]) => value && (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>
                      <code className="mono">{value}</code>
                      <CopyButton label={`Copy ${label}`} value={value} />
                    </dd>
                  </div>
                ))}
              </dl>
            </details>
          </>
        );
      }}
    </ResourceView>
  );
}
