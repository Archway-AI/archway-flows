'use client';

import {
  ChevronRight,
  CircleCheck,
  CircleQuestionMark,
  CircleX,
  FlaskConical,
  RotateCcw,
  TriangleAlert,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState, type RefObject } from 'react';
import {
  getDefaultWave5cClient,
  SHADOW_REPLAY_RUN_LIMIT,
  type ShadowReplayReport,
  Wave5cApiError,
  type ShadowReplayRequest,
  type ShadowReplaySummary,
  type ShadowRunVerdict,
  type Wave5cFinding,
} from '../lib/wave5c-api';
import { JsonTreeDiff } from './JsonTreeDiff';
import '../wave5c.css';

export type ShadowGateState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'running' }
  | { readonly phase: 'done'; readonly report: ShadowReplayReport }
  | { readonly phase: 'failed'; readonly message: string; readonly code?: string; readonly findings?: readonly Wave5cFinding[] };

export type ShadowGateOutcome = 'all_matched' | 'diverged' | 'inconclusive' | 'no_runs';

export function resolveShadowGateOutcome(summary: ShadowReplaySummary): ShadowGateOutcome {
  if (summary.diverged + summary.errors > 0) return 'diverged';
  if (summary.total === 0) return 'no_runs';
  if (summary.inconclusive > 0 || summary.matched !== summary.total) return 'inconclusive';
  return 'all_matched';
}

type GatePhase = ShadowGateOutcome | 'idle' | 'running' | 'failed';
type GateTone = 'neutral' | 'ready' | 'warning';

type GateDescription = { readonly phase: GatePhase; readonly tone: GateTone; readonly message: string } & (
  | { readonly publish: 'none' | 'publish' }
  | { readonly publish: 'override'; readonly acknowledgement: string }
);

function describeOutcome(summary: ShadowReplaySummary): GateDescription {
  const outcome = resolveShadowGateOutcome(summary);
  const runs = `${summary.total} shadow ${summary.total === 1 ? 'run' : 'runs'}`;
  switch (outcome) {
    case 'all_matched':
      return { phase: outcome, tone: 'ready', message: `All ${runs} matched`, publish: 'publish' };
    case 'diverged': {
      const counts = [
        summary.diverged > 0 ? `${summary.diverged} diverged` : '',
        summary.errors > 0 ? `${summary.errors} failed in the draft` : '',
        summary.inconclusive > 0 ? `${summary.inconclusive} inconclusive` : '',
      ]
        .filter(Boolean)
        .join(', ');
      return {
        phase: outcome,
        tone: 'warning',
        message: `Of ${runs}, ${counts}. Fix the draft, or publish anyway if the change is intended.`,
        publish: 'override',
        acknowledgement: 'I reviewed the differences and want to publish anyway',
      };
    }
    case 'inconclusive':
      return {
        phase: outcome,
        tone: 'warning',
        message: `${summary.inconclusive || summary.total - summary.matched} of ${runs} were inconclusive, so the draft was not fully verified. Review the reasons before publishing.`,
        publish: 'override',
        acknowledgement: 'I reviewed the inconclusive runs and want to publish anyway',
      };
    case 'no_runs':
      return { phase: outcome, tone: 'neutral', message: 'No production runs to replay yet', publish: 'publish' };
  }
}

function describeGate(state: ShadowGateState): GateDescription {
  switch (state.phase) {
    case 'idle':
      return { phase: 'idle', tone: 'neutral', message: 'Run the shadow test to unlock publishing.', publish: 'none' };
    case 'running':
      return { phase: 'running', tone: 'neutral', message: 'Publishing unlocks when the shadow test finishes.', publish: 'none' };
    case 'failed':
      return {
        phase: 'failed',
        tone: 'warning',
        message: 'The shadow test did not finish. Publishing now skips the check.',
        publish: 'override',
        acknowledgement: 'Publish without a completed shadow test',
      };
    case 'done':
      return describeOutcome(state.report.summary);
  }
}

const VERDICTS: Readonly<Record<ShadowRunVerdict, { readonly label: string; readonly Icon: LucideIcon }>> = {
  matched: { label: 'Matched', Icon: CircleCheck },
  diverged: { label: 'Diverged', Icon: TriangleAlert },
  inconclusive: { label: 'Inconclusive', Icon: CircleQuestionMark },
  error: { label: 'Error', Icon: CircleX },
};

const SUMMARY_STATS: readonly { readonly key: keyof ShadowReplaySummary; readonly label: string }[] = [
  { key: 'total', label: 'replayed' },
  { key: 'matched', label: 'matched' },
  { key: 'diverged', label: 'diverged' },
  { key: 'skippedWrites', label: 'Skipped writes' },
  { key: 'inconclusive', label: 'inconclusive' },
  { key: 'errors', label: 'errors' },
];

const RUN_BUTTON_LABEL: Readonly<Record<'idle' | 'running' | 'done', string>> = {
  idle: 'Run shadow test',
  running: 'Running…',
  done: 'Run again',
};

const IDLE: ShadowGateState = { phase: 'idle' };
const NO_RUNS_EXPANDED: ReadonlySet<string> = new Set();
const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function formatStartedAt(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function clampLimit(limit: number | undefined): number {
  const value = typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : SHADOW_REPLAY_RUN_LIMIT;
  return Math.min(Math.max(value, 1), SHADOW_REPLAY_RUN_LIMIT);
}

export function useDialogFocusTrap(
  open: boolean,
  dialogRef: RefObject<HTMLElement | null>,
  initialFocusRef: RefObject<HTMLElement | null>,
  onEscape: () => void,
) {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    initialFocusRef.current?.focus();

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onEscapeRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      const focusable = dialog ? [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)] : [];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) {
        event.preventDefault();
        return;
      }
      const outside = !dialog?.contains(document.activeElement);
      if (event.shiftKey && (document.activeElement === first || outside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || outside)) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previouslyFocused?.focus();
    };
  }, [open, dialogRef, initialFocusRef]);
}

function ShadowReportView({
  report,
  expandedRunIds,
  onToggleRun,
}: {
  report: ShadowReplayReport;
  expandedRunIds: ReadonlySet<string>;
  onToggleRun: (runId: string) => void;
}) {
  return (
    <div className="w5c-shadow-report">
      <dl className="w5c-shadow-stats" aria-label="Shadow test summary">
        {SUMMARY_STATS.map(stat => (
          <div key={stat.key} className={`w5c-shadow-stat is-${stat.key}`}>
            <dt>{stat.label}</dt>
            <dd className="mono">{report.summary[stat.key]}</dd>
          </div>
        ))}
      </dl>
      {report.runs.length > 0 && (
        <ul className="w5c-shadow-runs" aria-label="Replayed production runs">
          {report.runs.map((run, index) => {
            const expanded = expandedRunIds.has(run.runId);
            const panelId = `w5c-shadow-run-${index}`;
            const verdict = VERDICTS[run.verdict];
            return (
              <li key={`${run.runId}-${index}`} className={`w5c-shadow-run is-${run.verdict}`}>
                <button
                  type="button"
                  className="w5c-shadow-run-toggle"
                  aria-expanded={expanded}
                  aria-controls={expanded ? panelId : undefined}
                  onClick={() => onToggleRun(run.runId)}
                >
                  <ChevronRight size={14} aria-hidden="true" className="w5c-shadow-chevron" />
                  <span className="w5c-shadow-run-id mono">{run.runId}</span>
                  {run.startedAt && (
                    <time className="w5c-shadow-run-time mono" dateTime={run.startedAt}>
                      {formatStartedAt(run.startedAt)}
                    </time>
                  )}
                  <span className={`w5c-shadow-verdict is-${run.verdict}`}>
                    <verdict.Icon size={12} aria-hidden="true" />
                    <span>{verdict.label}</span>
                  </span>
                  {run.skippedWrites > 0 && (
                    <span className="w5c-shadow-run-writes">{`${run.skippedWrites} skipped ${run.skippedWrites === 1 ? 'write' : 'writes'}`}</span>
                  )}
                </button>
                {run.reasons.length > 0 && (
                  <ul className="w5c-shadow-reasons" aria-label={`Reasons for ${run.runId}`}>
                    {run.reasons.map((reason, reasonIndex) => (
                      <li key={`${reason}-${reasonIndex}`}>
                        <code className="mono">{reason}</code>
                      </li>
                    ))}
                  </ul>
                )}
                {(run.addedNodes.length > 0 || run.removedNodes.length > 0) && (
                  <ul className="w5c-shadow-route-nodes" aria-label={`Route changes for ${run.runId}`}>
                    {run.addedNodes.map(node => (
                      <li key={`added-${node}`} className="w5c-shadow-route-added">
                        <code className="mono">{`+ added ${node}`}</code>
                      </li>
                    ))}
                    {run.removedNodes.map(node => (
                      <li key={`removed-${node}`} className="w5c-shadow-route-removed">
                        <code className="mono">{`- removed ${node}`}</code>
                      </li>
                    ))}
                  </ul>
                )}
                {expanded && (
                  <div id={panelId} className="w5c-shadow-run-diff">
                    <JsonTreeDiff
                      before={run.baseline}
                      after={run.candidate}
                      beforeLabel="Production baseline"
                      afterLabel="Draft candidate"
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export interface ShadowGateViewProps {
  state: ShadowGateState;
  flowTitle: string;
  limit: number;
  publishing: boolean;
  publishError: string;
  acknowledged?: boolean;
  expandedRunIds?: ReadonlySet<string>;
  onRun: () => void;
  onPublish: () => void;
  onClose: () => void;
  onAcknowledgedChange?: (acknowledged: boolean) => void;
  onToggleRun?: (runId: string) => void;
  dialogRef?: RefObject<HTMLDivElement | null>;
  closeButtonRef?: RefObject<HTMLButtonElement | null>;
}

export function ShadowGateView({
  state,
  flowTitle,
  limit,
  publishing,
  publishError,
  acknowledged = false,
  expandedRunIds = NO_RUNS_EXPANDED,
  onRun,
  onPublish,
  onClose,
  onAcknowledgedChange,
  onToggleRun,
  dialogRef,
  closeButtonRef,
}: ShadowGateViewProps) {
  const gate = describeGate(state);
  const locked = state.phase === 'running' || publishing;
  const GateIcon = gate.tone === 'ready' ? CircleCheck : gate.tone === 'warning' ? TriangleAlert : null;
  const publishLabel = publishing ? 'Publishing…' : gate.publish === 'override' ? 'Publish anyway' : 'Publish';

  return (
    <div
      className="studio-modal-backdrop nokey"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !locked) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="w5c-shadow-title"
        aria-describedby="w5c-shadow-description"
        className="studio-modal is-wide w5c-shadow-modal"
      >
        <div className="studio-modal-header">
          <div>
            <h2 id="w5c-shadow-title">{`Publish ${flowTitle}`}</h2>
            <p id="w5c-shadow-description" className="studio-muted">
              Replay recent production runs against this draft before it goes live. External writes are blocked during the replay.
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="studio-icon-button"
            aria-label="Close publish dialog"
            disabled={locked}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="studio-modal-body">
          <div className="w5c-shadow-check">
            <FlaskConical size={16} aria-hidden="true" className="w5c-shadow-check-icon" />
            <strong className="w5c-shadow-check-label">{`Shadow-test draft against last ${limit} production runs`}</strong>
            {state.phase !== 'failed' && (
              <button type="button" className="studio-button" disabled={locked} onClick={onRun}>
                {RUN_BUTTON_LABEL[state.phase]}
              </button>
            )}
          </div>

          {state.phase === 'running' && (
            <div className="w5c-shadow-running">
              <div
                className="w5c-shadow-progress"
                role="progressbar"
                aria-busy="true"
                aria-label="Shadow test in progress"
                aria-valuetext="Replaying production runs"
              >
                <span className="w5c-shadow-progress-bar" />
              </div>
              <p className="studio-muted">
                {`Replaying up to ${limit} production runs against the draft. No external writes are performed.`}
              </p>
            </div>
          )}

          {state.phase === 'done' && (
            <ShadowReportView
              report={state.report}
              expandedRunIds={expandedRunIds}
              onToggleRun={runId => onToggleRun?.(runId)}
            />
          )}

          {state.phase === 'failed' && (
            <div className="studio-error" role="alert">
              <p>{state.message}</p>
              {state.code && (
                <p className="studio-muted">
                  Error code: <code className="mono">{state.code}</code>
                </p>
              )}
              {state.findings && state.findings.length > 0 && (
                <ul className="w5c-shadow-findings" aria-label="Draft findings">
                  {state.findings.map((finding, index) => (
                    <li key={`${finding.rule}-${finding.path}-${index}`}>
                      <strong>{finding.severity}</strong> <code className="mono">{finding.rule}</code>
                      {finding.path && <span className="w5c-shadow-finding-path mono">{` ${finding.path}`}</span>}
                      {`: ${finding.message}`}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {publishError && (
            <p className="studio-error" role="alert">
              {publishError}
            </p>
          )}
        </div>

        <div className="studio-modal-footer w5c-shadow-footer">
          <p className={`w5c-shadow-gate is-${gate.tone}`} role="status">
            {GateIcon && <GateIcon size={14} aria-hidden="true" />}
            <span>{gate.message}</span>
          </p>
          {gate.publish === 'override' && (
            <label className="w5c-shadow-ack">
              <input
                type="checkbox"
                checked={acknowledged}
                disabled={locked}
                onChange={event => onAcknowledgedChange?.(event.target.checked)}
              />
              <span>{gate.acknowledgement}</span>
            </label>
          )}
          <button type="button" className="studio-button" disabled={locked} onClick={onClose}>
            {gate.phase === 'diverged' ? 'Cancel and fix' : 'Cancel'}
          </button>
          <div className="studio-toolbar-group">
            {state.phase === 'failed' && (
              <button type="button" className="studio-button" disabled={locked} onClick={onRun}>
                <RotateCcw size={14} aria-hidden="true" />
                <span>Retry</span>
              </button>
            )}
            {gate.publish !== 'none' && (
              <button
                type="button"
                className={`studio-button ${gate.publish === 'override' ? 'studio-danger-btn w5c-shadow-override' : 'studio-primary'}`}
                disabled={locked || (gate.publish === 'override' && !acknowledged)}
                onClick={onPublish}
              >
                {publishLabel}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export interface PublishShadowGateModalProps {
  open: boolean;
  flowSlug: string;
  flowTitle?: string;
  draftDefinition?: unknown;
  versionId?: string;
  limit?: number;
  runShadowReplay?: (slug: string, request: ShadowReplayRequest) => Promise<ShadowReplayReport>;
  onPublish: () => Promise<void> | void;
  onClose: () => void;
  initialState?: ShadowGateState;
}

export function PublishShadowGateModal({
  open,
  flowSlug,
  flowTitle,
  draftDefinition,
  versionId,
  limit,
  runShadowReplay,
  onPublish,
  onClose,
  initialState,
}: PublishShadowGateModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const initialStateRef = useRef(initialState);
  initialStateRef.current = initialState;

  const [state, setState] = useState<ShadowGateState>(initialState ?? IDLE);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [expandedRunIds, setExpandedRunIds] = useState<ReadonlySet<string>>(NO_RUNS_EXPANDED);
  const seqRef = useRef(0);
  const lockedRef = useRef(false);
  lockedRef.current = state.phase === 'running' || publishing;
  const runLimit = clampLimit(limit);

  useEffect(() => {
    seqRef.current += 1;
    setState(initialStateRef.current ?? IDLE);
    setPublishing(false);
    setPublishError('');
    setAcknowledged(false);
    setExpandedRunIds(NO_RUNS_EXPANDED);
  }, [open, flowSlug]);

  useDialogFocusTrap(open, dialogRef, closeButtonRef, () => {
    if (!lockedRef.current) onCloseRef.current();
  });

  if (!open) return null;

  async function handleRun() {
    if (lockedRef.current) return;
    lockedRef.current = true;
    const seq = ++seqRef.current;
    setState({ phase: 'running' });
    setPublishError('');
    setAcknowledged(false);
    setExpandedRunIds(NO_RUNS_EXPANDED);
    const request: ShadowReplayRequest = {
      limit: runLimit,
      ...(draftDefinition !== undefined ? { definition: draftDefinition } : versionId ? { versionId } : {}),
    };
    const replay = runShadowReplay ?? ((slug: string, body: ShadowReplayRequest) => getDefaultWave5cClient().runShadowReplay(slug, body));
    try {
      const report = await replay(flowSlug, request);
      if (seq === seqRef.current) setState({ phase: 'done', report });
    } catch (reason) {
      if (seq !== seqRef.current) return;
      setState({
        phase: 'failed',
        message: reason instanceof Error && reason.message ? reason.message : 'The shadow test could not run. Try again.',
        ...(reason instanceof Wave5cApiError && reason.code ? { code: reason.code } : {}),
        ...(reason instanceof Wave5cApiError && reason.findings.length > 0 ? { findings: reason.findings } : {}),
      });
    }
  }

  async function handlePublish() {
    const gate = describeGate(state);
    if (lockedRef.current || gate.publish === 'none' || (gate.publish === 'override' && !acknowledged)) return;
    lockedRef.current = true;
    const seq = seqRef.current;
    setPublishing(true);
    setPublishError('');
    try {
      await onPublish();
      if (seq === seqRef.current) onCloseRef.current();
    } catch (reason) {
      if (seq === seqRef.current) {
        setPublishError(reason instanceof Error && reason.message ? reason.message : 'Publishing failed. Try again.');
      }
    } finally {
      if (seq === seqRef.current) setPublishing(false);
    }
  }

  function toggleRun(runId: string) {
    setExpandedRunIds(previous => {
      const next = new Set(previous);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  }

  return (
    <ShadowGateView
      state={state}
      flowTitle={flowTitle || flowSlug}
      limit={runLimit}
      publishing={publishing}
      publishError={publishError}
      acknowledged={acknowledged}
      expandedRunIds={expandedRunIds}
      onRun={() => void handleRun()}
      onPublish={() => void handlePublish()}
      onClose={() => {
        if (!lockedRef.current) onClose();
      }}
      onAcknowledgedChange={setAcknowledged}
      onToggleRun={toggleRun}
      dialogRef={dialogRef}
      closeButtonRef={closeButtonRef}
    />
  );
}
