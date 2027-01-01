'use client';

import { GitFork, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { JsonTreeDiff } from './JsonTreeDiff';
import { formatLocalDateTime, type LocalTimeOptions } from '../lib/local-time';
import {
  SHADOW_REPLAY_RUN_LIMIT,
  Wave5cApiError,
  type ShadowReplayReport,
  type ShadowReplayRequest,
  type ShadowReplaySummary,
  type ShadowRunResult,
  type Wave5cFinding,
} from '../lib/wave5c-api';
import { useStudioOperations } from '../lib/studio-session';
import '../wave5c.css';

export type PastRunsState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'running' }
  | { readonly phase: 'done'; readonly report: ShadowReplayReport }
  | { readonly phase: 'failed'; readonly message: string; readonly findings?: readonly Wave5cFinding[] };

export const PAST_RUNS_LABEL = `The last ${SHADOW_REPLAY_RUN_LIMIT} runs`;
export const NO_RUNS_YET = 'No runs yet';
export const NOTHING_IS_SENT = 'Nothing is sent. Steps that would send or change something are skipped.';

export interface PastRunsCounts {
  readonly total: number;
  readonly same: number;
  readonly another: number;
  readonly notCompared: number;
}

export function countPastRuns(summary: ShadowReplaySummary): PastRunsCounts {
  return {
    total: summary.total,
    same: summary.matched,
    another: summary.diverged + summary.errors,
    notCompared: summary.inconclusive,
  };
}

export function describePastRuns(summary: ShadowReplaySummary): string {
  const counts = countPastRuns(summary);
  if (counts.total === 0) return NO_RUNS_YET;
  return [
    `${counts.same} of ${counts.total} would go the same way.`,
    counts.another > 0 ? `${counts.another} would go another way.` : '',
    counts.notCompared > 0 ? `${counts.notCompared} could not be compared.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

export function runsGoingAnotherWay(report: ShadowReplayReport): ShadowRunResult[] {
  return report.runs.filter(run => run.verdict === 'diverged' || run.verdict === 'error');
}

export function stepTitlesFromFlow(flow: { readonly trigger?: unknown; readonly nodes?: readonly unknown[] }): Record<string, string> {
  const titles: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const node of [flow.trigger, ...(flow.nodes ?? [])]) {
    if (typeof node !== 'object' || node === null) continue;
    const { id, title } = node as { id?: unknown; title?: unknown };
    if (typeof id === 'string' && typeof title === 'string' && title.trim()) titles[id] = title.trim();
  }
  return titles;
}

export function describeWhereTheWayParts(run: ShadowRunResult, stepTitles: Readonly<Record<string, string>> = {}): string {
  const step = run.divergedAt ? (Object.hasOwn(stepTitles, run.divergedAt) ? stepTitles[run.divergedAt] : run.divergedAt) : undefined;
  if (run.verdict === 'error') return step ? `Would stop with an error at ${step}` : 'Would stop with an error';
  return step ? `Goes another way at ${step}` : 'Goes another way';
}

export interface PastRunsComparisonViewProps {
  state: PastRunsState;
  pastRunCount?: number | null;
  stepTitles?: Readonly<Record<string, string>>;
  selectedRunId?: string;
  timeZone?: string;
  locale?: string;
  onCompare: () => void;
  onSelectRun?: (run: ShadowRunResult) => void;
}

const COMPARE_LABEL: Readonly<Record<PastRunsState['phase'], string>> = {
  idle: 'Compare',
  running: 'Comparing…',
  done: 'Compare again',
  failed: 'Try again',
};

export function PastRunsComparisonView({
  state,
  pastRunCount,
  stepTitles,
  selectedRunId,
  timeZone,
  locale,
  onCompare,
  onSelectRun,
}: PastRunsComparisonViewProps) {
  const time: LocalTimeOptions = { ...(timeZone ? { timeZone } : {}), ...(locale ? { locale } : {}) };
  const noRuns = pastRunCount === 0 || (state.phase === 'done' && state.report.summary.total === 0);
  const another = state.phase === 'done' ? runsGoingAnotherWay(state.report) : [];
  const selectedRun = selectedRunId ? another.find(run => run.runId === selectedRunId) : undefined;
  return (
    <section className="w5c-past" aria-labelledby="w5c-past-title" aria-busy={state.phase === 'running'}>
      <div className="w5c-past-head">
        <h3 id="w5c-past-title">{PAST_RUNS_LABEL}</h3>
        <button
          type="button"
          className="studio-button"
          disabled={noRuns || state.phase === 'running'}
          onClick={onCompare}
        >
          {state.phase === 'failed' && <RotateCcw size={13} aria-hidden="true" />}
          <span>{noRuns ? NO_RUNS_YET : COMPARE_LABEL[state.phase]}</span>
        </button>
      </div>
      <p className="w5c-past-note">{NOTHING_IS_SENT}</p>

      {state.phase === 'running' && (
        <p className="studio-muted" role="status">
          Comparing the draft with past runs…
        </p>
      )}

      {state.phase === 'done' && (
        <>
          <p className="w5c-past-summary" role="status">
            {describePastRuns(state.report.summary)}
          </p>
          {another.length > 0 && (
            <ul className="w5c-past-runs" aria-label="Past runs that would go another way">
              {another.map((run, index) => {
                const selected = run.runId === selectedRunId;
                return (
                  <li key={`${run.runId}-${index}`}>
                    <button
                      type="button"
                      className={`w5c-past-run${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      onClick={() => onSelectRun?.(run)}
                    >
                      <GitFork size={13} aria-hidden="true" />
                      {run.startedAt ? (
                        <time className="w5c-past-run-time" dateTime={run.startedAt}>
                          {formatLocalDateTime(run.startedAt, time)}
                        </time>
                      ) : (
                        <span className="w5c-past-run-time">Unknown time</span>
                      )}
                      <span className="w5c-past-run-step">{describeWhereTheWayParts(run, stepTitles)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {selectedRun && (
            <JsonTreeDiff
              before={selectedRun.baseline}
              after={selectedRun.candidate}
              beforeLabel="Past run"
              afterLabel="Current draft"
            />
          )}
        </>
      )}

      {state.phase === 'failed' && (
        <div className="studio-error" role="alert">
          <p>{state.message}</p>
          {state.findings && state.findings.length > 0 && (
            <ul className="w5c-past-findings">
              {state.findings.map((finding, index) => (
                <li key={`${finding.path}-${index}`}>{finding.message}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

export interface PastRunsComparisonPanelProps {
  flowSlug: string;
  draftDefinition?: unknown;
  versionId?: string;
  pastRunCount?: number | null;
  stepTitles?: Readonly<Record<string, string>>;
  timeZone?: string;
  locale?: string;
  runShadowReplay?: (slug: string, request: ShadowReplayRequest) => Promise<ShadowReplayReport>;
  onSelectRun?: (run: ShadowRunResult) => void;
  initialState?: PastRunsState;
}

const IDLE: PastRunsState = { phase: 'idle' };

export function PastRunsComparisonPanel({
  flowSlug,
  draftDefinition,
  versionId,
  pastRunCount,
  stepTitles,
  timeZone,
  locale,
  runShadowReplay,
  onSelectRun,
  initialState,
}: PastRunsComparisonPanelProps) {
  const operations = useStudioOperations();
  const [state, setState] = useState<PastRunsState>(initialState ?? IDLE);
  const [selectedRunId, setSelectedRunId] = useState<string | undefined>(undefined);
  const seqRef = useRef(0);
  const slugRef = useRef(flowSlug);

  useEffect(() => {
    if (slugRef.current === flowSlug) return;
    slugRef.current = flowSlug;
    seqRef.current += 1;
    setState(IDLE);
    setSelectedRunId(undefined);
  }, [flowSlug]);

  async function compare() {
    if (state.phase === 'running') return;
    const seq = ++seqRef.current;
    setState({ phase: 'running' });
    setSelectedRunId(undefined);
    const request: ShadowReplayRequest = {
      limit: SHADOW_REPLAY_RUN_LIMIT,
      ...(draftDefinition !== undefined ? { definition: draftDefinition } : versionId ? { versionId } : {}),
    };
    const replay = runShadowReplay ?? operations.runShadowReplay;
    try {
      const report = await replay(flowSlug, request);
      if (seq === seqRef.current) setState({ phase: 'done', report });
    } catch (reason) {
      if (seq !== seqRef.current) return;
      setState({
        phase: 'failed',
        message: reason instanceof Error && reason.message ? reason.message : 'The comparison with past runs did not finish. Try again.',
        ...(reason instanceof Wave5cApiError && reason.findings.length > 0 ? { findings: reason.findings } : {}),
      });
    }
  }

  return (
    <PastRunsComparisonView
      state={state}
      {...(pastRunCount !== undefined ? { pastRunCount } : {})}
      {...(stepTitles ? { stepTitles } : {})}
      {...(selectedRunId ? { selectedRunId } : {})}
      {...(timeZone ? { timeZone } : {})}
      {...(locale ? { locale } : {})}
      onCompare={() => void compare()}
      onSelectRun={run => {
        setSelectedRunId(run.runId);
        onSelectRun?.(run);
      }}
    />
  );
}
