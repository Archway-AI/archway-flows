'use client';

import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, EmptyState, SelectField } from '@archwayai/ui/ui';
import { ChevronDown, ChevronUp, CircleCheck, CircleDashed, CircleX, Clock, Code, ExternalLink, RotateCcw, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useFlowsFrame } from '../../components/FlowsAppFrame';
import { CopyButton, FilterPills, ListToolbar, ServiceIcon, StatusMark } from '../../components/list-parts';
import { buildActionLedgerUrl, ReplayConflictError } from '../../lib/api-client';
import { startsWhen } from '../../lib/automations';
import { ensureBrowserBuffer } from '../../lib/browser-shims/ensure-buffer';
import { createReplayAttempt, replayMessage } from '../../lib/run-replay';
import { loadRuns, readRuns, RUN_PAGE, type RunList } from '../../lib/run-list';
import { durationText, RUN_FILTERS, runAgainProblem, runState, stepName, stepState, stoppedBecause, whenText } from '../../lib/run-words';
import { getStudioDataSource } from '../../lib/studio-data-source';
import type { StudioDataSource, StudioRun, StudioRunStep } from '../../lib/types';
import { ResourceView, useResource, useUrlFilters } from './resource';

ensureBrowserBuffer();

const EVERY_AUTOMATION = '*';
/** "Run again anyway" appears where "Run again" was, so it stays off for a moment. */
const ARM_MS = 1000;

interface Again {
  readonly run: StudioRun;
  readonly nodeId: string;
  readonly retrying?: boolean;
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
  const scope = useFlowsFrame()?.replayScope;
  return <RunsForSource key={apiEnabled ? scope ?? 'connected' : 'standalone'} dataSource={dataSource} actionLedgerUrl={actionLedgerUrl} />;
}

function RunsForSource({ dataSource, actionLedgerUrl }: { dataSource: StudioDataSource; actionLedgerUrl?: string }) {
  const frame = useFlowsFrame();
  const scope = frame?.replayScope;
  const replay = useMemo(() => createReplayAttempt(dataSource, scope), [dataSource, scope]);
  const mayRunAgain = !frame?.consoleConfigured || frame.orgRole === 'owner' || frame.orgRole === 'admin';
  const { search, setParam } = useUrlFilters();
  const flow = search.get('flow') ?? '';
  const filter = runState({ status: search.get('status') ?? '' }).filter;
  const wanted = search.get('run') ?? '';
  const [resource, retry] = useResource(useCallback(() => loadRuns(dataSource, flow, filter), [dataSource, flow, filter]));
  const [automations] = useResource(useCallback(() => dataSource.listFlowSummaries(), [dataSource]));
  const [linked] = useResource(useCallback(async () => (wanted ? dataSource.getRun(wanted) : undefined), [dataSource, wanted]));
  // The filters stay on screen, and keep the focus, while the next answer is on its way.
  const [last, setLast] = useState<RunList>();
  if (resource.state === 'ready' && resource.data !== last) setLast(resource.data);
  const [chosen, setChosen] = useState<string>();
  // Another link opens its own run, whatever was opened or hidden before.
  const [followed, setFollowed] = useState(wanted);
  if (followed !== wanted) {
    setFollowed(wanted);
    setChosen(undefined);
  }
  const [again, setAgain] = useState<Again>();
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const opener = useRef<HTMLElement>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const warningId = useId();
  const blocked = again?.blocked;
  const held = busy || (Boolean(blocked) && !armed);

  useEffect(() => {
    if (!blocked) return;
    cancelRef.current?.focus();
    const timer = setTimeout(() => setArmed(true), ARM_MS);
    return () => {
      clearTimeout(timer);
      setArmed(false);
    };
  }, [blocked]);

  function ask(next: Again | undefined) {
    replay.cancel();
    setProblem('');
    setAgain(next && scope ? { ...next, retrying: replay.resume(next.run.id, next.nodeId) } : next);
  }

  async function runAgain({ run, nodeId, blocked }: Again) {
    if (held) return;
    setBusy(true);
    setProblem('');
    try {
      const result = await replay.replayRun(run.id, nodeId, Boolean(blocked));
      setAgain(undefined);
      setNotice(replayMessage(result));
      retry();
    } catch (reason) {
      if (reason instanceof ReplayConflictError) setAgain({ run, nodeId, blocked: reason.blockedNodes });
      else {
        if (replay.pendingKey(run.id, nodeId)) setAgain({ run, nodeId, blocked, retrying: true });
        setProblem(runAgainProblem(reason instanceof Error ? reason.message : 'The new run could not start.'));
      }
    } finally {
      setBusy(false);
    }
  }

  const list = resource.state === 'ready' ? resource.data : last;
  const opened = linked.state === 'ready' ? linked.data : undefined;
  const { rows: shown, said, count, none } = readRuns(list, flow, filter, opened);
  const openId = chosen ?? opened?.id ?? wanted;
  const nothingYet = none && !flow && !filter;

  const titles = new Map(automations.state === 'ready' ? automations.data.map(item => [item.slug, item.title]) : []);
  for (const run of [...(list?.newest ?? []), ...(shown ?? [])]) {
    if (run.flowSlug && !titles.has(run.flowSlug)) titles.set(run.flowSlug, run.flowTitle ?? run.flowSlug);
  }
  if (flow && !titles.has(flow)) titles.set(flow, flow);

  const counted = (value: string) => {
    const number = count(value);
    return number === undefined ? {} : { count: number };
  };
  const now = new Date();

  return (
    <div className="studio-page studio-runs">
      <p className="studio-page-lead">
        Shows up to {RUN_PAGE} runs, newest first.
      </p>
      <p className="runs-notice" role="status" tabIndex={-1} ref={noticeRef}>
        {notice || (linked.state === 'error' && shown && !shown.some(run => run.id === wanted) ? 'The run in the link could not be opened.' : '')}
      </p>

      {!list ? (
        <ResourceView value={resource} retry={retry}>{() => null}</ResourceView>
      ) : nothingYet ? (
        <EmptyState title="No runs yet" description="Runs appear here once an automation is turned on and something starts it, or after you test one in the editor.">
          <Link className="studio-button studio-primary runs-action" href="/">View automations</Link>
        </EmptyState>
      ) : (
        <>
          <ListToolbar count={!shown && resource.state === 'error' ? '' : said}>
            <FilterPills
              label="Result"
              value={filter}
              onChange={status => setParam({ status, run: '' })}
              options={[
                { value: '', label: 'All', ...counted('') },
                ...RUN_FILTERS.filter(option => option.value !== 'cancelled' || filter === 'cancelled' || count('cancelled') !== 0)
                  .map(option => ({ ...option, ...counted(option.value) })),
              ]}
            />
            <SelectField
              aria-label="Automation"
              className="runs-choice"
              triggerClassName="w-full max-sm:h-11"
              value={flow || EVERY_AUTOMATION}
              onValueChange={value => setParam({ flow: value === EVERY_AUTOMATION ? '' : value, run: '' })}
              options={[
                { value: EVERY_AUTOMATION, label: 'All automations' },
                ...[...titles].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
              ]}
            />
          </ListToolbar>

          {resource.state !== 'ready' && (resource.state === 'error' || !shown) && (
            <ResourceView value={resource} retry={retry}>{() => null}</ResourceView>
          )}
          {shown && (shown.length ? (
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
                    title={run.flowTitle ?? titles.get(run.flowSlug) ?? run.flowSlug}
                    now={now}
                    open={openId === run.id}
                    linked={Boolean(wanted) && run.id === (opened?.id ?? wanted)}
                    onToggle={() => setChosen(openId === run.id ? '' : run.id)}
                    actionLedgerUrl={actionLedgerUrl}
                  >
                    <RunDetail
                      run={run}
                      dataSource={dataSource}
                      actionLedgerUrl={actionLedgerUrl}
                      mayRunAgain={mayRunAgain}
                      onRunAgain={(nodeId, from) => {
                        opener.current = from;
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
              <button type="button" className="studio-button runs-action" onClick={() => setParam({ flow: '', status: '', run: '' })}>
                Clear filters
              </button>
            </div>
          ))}
        </>
      )}

      <Dialog open={Boolean(again)} onOpenChange={open => { if (!open && !busy) ask(undefined); }}>
        {again && (
          <DialogContent
            onCloseAutoFocus={event => {
              event.preventDefault();
              (opener.current?.isConnected ? opener.current : noticeRef.current)?.focus();
            }}
            className="w-[calc(100%-2rem)] [&>[aria-label=Close]]:top-2 [&>[aria-label=Close]]:right-2 [&>[aria-label=Close]]:p-3.5"
          >
            <DialogHeader>
              <DialogTitle className="pr-8">Run again from “{stepName(again.nodeId)}”?</DialogTitle>
              <DialogDescription>
                {blocked
                  ? 'Only confirm if repeating these steps is safe.'
                  : again.retrying
                    ? 'If the earlier request went through, you’ll see its result. Otherwise, the run will start now.'
                    : 'This starts a new run from this step. If a step could repeat a real action, you are asked once more.'}
              </DialogDescription>
            </DialogHeader>
            {blocked && (
              <p id={warningId} className="mt-3 text-sm font-medium" role="alert">
                These steps could repeat a real action: {blocked.map(stepName).join(', ')}. Check what already happened before you go on.
              </p>
            )}
            {problem && <p className="mt-3 text-sm text-ds-danger" role="alert">{problem}</p>}
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              {/* aria-disabled, because a disabled button drops the focus it holds. */}
              <Button
                ref={cancelRef}
                className="max-sm:h-11 aria-disabled:opacity-50"
                aria-disabled={busy}
                aria-describedby={blocked ? warningId : undefined}
                onClick={() => { if (!busy) ask(undefined); }}
              >
                Cancel
              </Button>
              <Button
                className="max-sm:h-11 aria-disabled:opacity-50"
                variant={blocked ? 'danger' : 'primary'}
                aria-disabled={held}
                onMouseDown={event => { if (held) event.preventDefault(); }}
                onClick={() => void runAgain(again)}
              >
                {blocked ? 'Run again anyway' : again.retrying ? 'Retry this request' : 'Run again'}
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}

function ledgerHref(actionLedgerUrl: string | undefined, actionId: string | undefined): string | null {
  return actionLedgerUrl && actionId ? buildActionLedgerUrl(actionLedgerUrl, actionId) : null;
}

function LedgerLink({ href, children, className = 'studio-button runs-action' }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a className={className} href={href} target="_blank" rel="noopener noreferrer">
      {children}
      <span className="studio-sr-only"> (opens in a new tab)</span>
      <ExternalLink size={14} aria-hidden="true" />
    </a>
  );
}

export function RunRow({
  run,
  title,
  now,
  open,
  linked,
  onToggle,
  actionLedgerUrl,
  children,
}: {
  run: StudioRun;
  title: string;
  now: Date;
  open: boolean;
  /** The run the address asks for. */
  linked: boolean;
  onToggle: () => void;
  actionLedgerUrl?: string;
  children: ReactNode;
}) {
  const state = runState(run);
  const start = run.trigger && startsWhen(run.trigger);
  const review = ledgerHref(actionLedgerUrl, run.pendingActionId);
  const ongoing = state.filter === 'running' || state.filter === 'waiting_approval';
  // Under an hour "12 min ago" already says how long an open run has been open.
  const openFor = ongoing && run.startedAt ? now.getTime() - Date.parse(run.startedAt) : 0;
  const howLong = run.durationMs !== undefined ? durationText(run.durationMs) : openFor >= 3_600_000 ? `${durationText(openFor)} so far` : '';
  const detailId = `run-detail-${run.id}`;
  const when = run.startedAt ? whenText(run.startedAt, now) : run.dryRun ? 'This visit' : 'Not started';
  // Rows share the words on their buttons, so each says which run it means.
  const which = `${title}, ${when}`;
  const toggle = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!linked) return;
    toggle.current?.focus({ preventScroll: true });
    toggle.current?.closest('li')?.scrollIntoView({ block: 'center' });
  }, [linked]);

  return (
    <li className="runs-item" data-tone={state.tone}>
      <div className="runs-grid">
        <div className="runs-what">
          <ServiceIcon slug={start?.app ?? 'flows'} />
          <div>
            <strong>{title}</strong>
            {(run.dryRun || start) && <span>{run.dryRun ? 'Test run from the editor' : start?.words}</span>}
            {state.filter === 'waiting_approval' && <span className="runs-note" data-tone="waiting">Waiting for a person to approve an action.</span>}
            {state.filter === 'failed' && <span className="runs-note" data-tone="failed">{stoppedBecause(run.errorSummary, run.status)}</span>}
          </div>
        </div>
        <div className="runs-when">
          <span>{when}</span>
          {howLong && <span>{howLong}</span>}
        </div>
        <div>
          <StatusMark tone={state.tone}>{state.word}</StatusMark>
        </div>
        <div className="runs-next">
          {review && (
            <LedgerLink href={review}>
              Review<span className="studio-sr-only">: {which}</span>
            </LedgerLink>
          )}
          <button
            ref={toggle}
            type="button"
            className="studio-button runs-action"
            aria-expanded={open}
            aria-controls={open ? detailId : undefined}
            onClick={onToggle}
          >
            {open ? 'Hide' : 'Details'}
            <span className="studio-sr-only">{open ? ' details of ' : ' of '}{which}</span>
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
  onRunAgain: (nodeId: string, from: HTMLElement) => void;
}) {
  const [resource, retry] = useResource(useCallback(() => dataSource.getRunSteps(run.id), [dataSource, run.id]));
  const state = runState(run);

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
                <button type="button" className="studio-button studio-primary runs-action" onClick={event => onRunAgain(stopped.nodeId, event.currentTarget)}>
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
                        {(step.status === 'failed' || step.status === 'timed_out') && (
                          <p>{stoppedBecause(step.error ?? (step.status === 'timed_out' ? 'TIMEOUT' : undefined))}</p>
                        )}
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
              {run.flowSlug && (
                <Link className="studio-button runs-action" href={`/flows/${encodeURIComponent(run.flowSlug)}?tab=runs&run=${encodeURIComponent(run.id)}`}>
                  Open run trace
                </Link>
              )}
            </details>
          </>
        );
      }}
    </ResourceView>
  );
}
