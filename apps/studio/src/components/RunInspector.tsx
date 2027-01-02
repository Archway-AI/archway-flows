'use client';

import { SlowRetry } from './SlowRetry';
import { StepIcon, classifyFlowStep, describeFlowStep } from './FlowNodeCard';
import {
  classifyDryRunStepProvenance,
  describeDryRunExecutionKind,
  flattenResultRows,
  getInconclusiveStepIds,
  getRequiredFixtures,
  hasUnverifiedDecisionPath,
} from '../lib/test-results';
import {
  classifyRunProvenance,
  extractOperationReceipt,
  FULLY_SIMULATED_RUN_EXPLANATION,
  isStepSimulated,
  MIXED_PROVENANCE_BANNER_LABEL,
  MIXED_PROVENANCE_EXPLANATION,
  SIMULATED_RUN_BANNER_LABEL,
  SIMULATED_STEP_EXPLANATION,
  UNKNOWN_PROVENANCE_BANNER_LABEL,
  UNKNOWN_PROVENANCE_EXPLANATION,
} from '../lib/run-provenance';
import { displayField, displayValue, recordedOrder, recordedOrderTotal } from '../lib/display-values';
import { ProvenanceDrawer } from './ProvenanceDrawer';
import { InlineApprovalControls } from './InlineApprovalControls';
import { ExecutionDebuggerPanel } from './ExecutionDebuggerPanel';
import { JsonTreeDiff } from './JsonTreeDiff';
import { ResultView } from './TestResultsPanel';
import { StopRun } from './StopRun';
import { EditorSelect } from './EditorSelect';

import { ReplayDialog, canRepeat, useReplayVersion } from './ReplayDialog';
import { Badge, Disclosure, Button, Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter, DialogTrigger } from '@archwayai/ui/ui';
import { createPortal } from 'react-dom';
import { StatusMark } from './list-parts';
import { startsWhen } from '../lib/automations';
import { durationText, stepName, stoppedBecause, whenText, runState, stepState } from '../lib/run-words';
import {
  TriangleAlert,
  CheckCircle2,
  Clock3,
  ExternalLink,
  Pin,
  Play,
  RotateCcw,

  XCircle,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useFlowsFrame } from './FlowsAppFrame';
import { buildActionLedgerUrl, FlowsApiError } from '../lib/api-client';
import {
  computeRunDiff,
  formatDiffKindLabel,
  formatDurationDelta,
  formatRunStepDiffOutput,
  runDiffMapsEqual,
  type RunStepDiffKind,
} from '../lib/run-diff';
import {
  UNCERTAIN_REPLAY,
  confirmOverrideReplay,
  createReplayAttempt,
  replayMessage,
  requestNodeReplay,
  type PendingReplayOverride,
  type ReplayAttemptOutcome,
} from '../lib/run-replay';
import { buildExecutionDebuggerTrace } from '../lib/execution-debugger';
import type { StudioDataSource, StudioRun, StudioRunStep } from '../lib/types';

interface RunInspectorProps {
  badgeTarget?: HTMLElement | null;
  actionsTarget?: HTMLElement | null;
  onRunTime?: (time: string) => void;
  dataSource: StudioDataSource;
  flowSlug: string;
  runId?: string;
  selectedNodeId?: string;
  nodeOrder?: readonly string[];
  refreshToken?: number;
  editable?: boolean;
  canStop?: boolean;
  canReplay?: boolean;
  onRunChange: (runId: string) => void;
  onNodeChange: (nodeId: string) => void;
  onStepsLoaded?: (steps: StudioRunStep[], source: 'recorded' | 'simulated', flowVersionId?: string) => void;
  onDiffChange?: (divergedByNode: ReadonlyMap<string, RunStepDiffKind>) => void;
  onRunReplayed?: (newRunId?: string) => void;
  onRunDrySimulation?: () => void;
  simulationDisabled?: boolean;
  onPinOutput?: (nodeId: string, output: unknown) => Promise<void> | void;
  actionLedgerUrl?: string;
  defaultDebuggerOpen?: boolean;
}

const EMPTY_DIFF_MAP: ReadonlyMap<string, RunStepDiffKind> = new Map();

const TERMINAL_RUN_STATUSES = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'start_failed',
]);

export function resolveRunStepsSource(
  run?: Pick<StudioRun, 'dryRun' | 'isEmbeddedChild'> | null,
): 'recorded' | 'simulated' {
  return run?.dryRun || run?.isEmbeddedChild ? 'simulated' : 'recorded';
}

function stepKey(step: Pick<StudioRunStep, 'nodeId' | 'attempt'>): string {
  return `${step.nodeId}:${step.attempt ?? 1}`;
}

function stepSelectionKey(step: Pick<StudioRunStep, 'nodeId' | 'attempt'>, index: number): string {
  return `${stepKey(step)}:${index}`;
}

function mergeStepUpdate(steps: readonly StudioRunStep[], incoming: StudioRunStep): StudioRunStep[] {
  const key = stepKey(incoming);
  const index = steps.findIndex(item => stepKey(item) === key);
  if (index === -1) {
    if (incoming.outputCleared) {
      const cleaned: StudioRunStep = { ...incoming };
      delete cleaned.output;
      delete cleaned.outputTruncated;
      return [...steps, cleaned];
    }
    return [...steps, incoming];
  }
  const existing = steps[index]!;
  if (incoming.outputCleared) {
    const merged: StudioRunStep = { ...existing, ...incoming };
    delete merged.output;
    delete merged.outputTruncated;
    return steps.map((item, i) => (i === index ? merged : item));
  }
  if (incoming.outputTruncated) {
    const merged: StudioRunStep = { ...existing, ...incoming };
    delete merged.output;
    delete merged.outputCleared;
    return steps.map((item, i) => (i === index ? merged : item));
  }
  const merged: StudioRunStep = {
    ...existing,
    ...incoming,
    ...(incoming.output === undefined && existing.output !== undefined
      ? { output: existing.output }
      : {}),
  };
  if (incoming.output !== undefined) {
    delete merged.outputCleared;
    delete merged.outputTruncated;
  }
  return steps.map((item, i) => (i === index ? merged : item));
}

function runLabel(run: StudioRun) {
  const provenance = classifyRunProvenance(run);
  const stateWord =
    !run.dryRun && provenance.mode === 'fully_simulated' && runState(run).tone === 'ok'
      ? 'Simulated (Demo mode)'
      : !run.dryRun && provenance.mode === 'mixed' && runState(run).tone === 'ok'
        ? 'Mixed provenance'
        : runState(run).word;
  return [run.startedAt ? whenText(run.startedAt) : 'No start time', stateWord].join(' · ');
}

function ChangedValues({ steps, labels }: { labels: string[]; steps: (StudioRunStep | undefined)[] }) {
  const [left, right] = steps;
  if (!left || !right || left.outputCleared || right.outputCleared ||
    left.output === undefined || right.output === undefined) return null;
  const before = flattenResultRows(left.output);
  const after = flattenResultRows(right.output);
  const first = new Map(before.rows.map(row => [row.name, row.value]));
  const last = new Map(after.rows.map(row => [row.name, row.value]));
  const changed = [...new Set([...first.keys(), ...last.keys()])].filter(key => first.get(key) !== last.get(key));
  if (!changed.length) return null;
  return <Disclosure className="studio-changed-values" open summary="Values that changed">
    <table className="studio-result-table" aria-label="Values that changed">
      <thead><tr><th>Value</th><th>{labels[0]}</th><th>{labels[1]}</th></tr></thead>
      <tbody>{changed.map(key => <tr key={key}>
        <th scope="row">{displayField(key, first.get(key) ?? last.get(key))}</th>
        {[first, last].map((fields, index) => <td key={index}>{fields.has(key)
          ? displayValue(key, fields.get(key), fields.get(key.replace(/[^.]+$/, 'currency'))) : '—'}</td>)}
      </tr>)}</tbody>
    </table>
    {(before.truncated || after.truncated || left.outputTruncated || right.outputTruncated) && <p>Only part of the output is available.</p>}
  </Disclosure>;
}

export function RunInspector({
  badgeTarget,
  actionsTarget,
  onRunTime,
  dataSource,
  flowSlug,
  runId,
  selectedNodeId,
  nodeOrder,
  refreshToken = 0,
  editable,
  canStop = false,
  canReplay = true,
  onRunChange,
  onNodeChange,
  onStepsLoaded,
  onDiffChange,
  onRunReplayed,
  onRunDrySimulation,
  simulationDisabled = false,
  onPinOutput,
  actionLedgerUrl,
  defaultDebuggerOpen = false,
}: RunInspectorProps) {
  const [proof, setProof] = useState('');
  const [besideCanvas, setBesideCanvas] = useState(false);
  const [debuggerOpen, setDebuggerOpen] = useState(defaultDebuggerOpen);
  const [runs, setRuns] = useState<StudioRun[]>([]);
  const [steps, setSteps] = useState<StudioRunStep[]>([]);
  const [verifiedRunId, setVerifiedRunId] = useState('');
  const [showComparisonDetails, setShowComparisonDetails] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [compareRunId, setCompareRunId] = useState('');
  const [compareStepsRunId, setCompareStepsRunId] = useState('');
  const [compareSteps, setCompareSteps] = useState<StudioRunStep[]>([]);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState('');
  const [expandedDiffNodes, setExpandedDiffNodes] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedStepKey, setSelectedStepKey] = useState('');
  const [viewMode, setViewMode] = useState<'io' | 'diff'>('io');
  const [loading, setLoading] = useState(true);
  const [streamState, setStreamState] = useState<'idle' | 'live' | 'reconnecting'>('idle');
  const [streamEpoch, setStreamEpoch] = useState(0);
  const [pinning, setPinning] = useState(false);
  const [pinNotice, setPinNotice] = useState('');
  const scope = useFlowsFrame()?.replayScope;
  const replay = useMemo(() => createReplayAttempt(dataSource, scope), [dataSource, flowSlug, runId, scope]);
  const [replayingStepKey, setReplayingStepKey] = useState<string | null>(null);
  const [replayNotice, setReplayNotice] = useState<{ message: string; newRunId?: string; uncertainNode?: string } | null>(null);
  const [approvalNotice, setApprovalNotice] = useState('');
  const [stepsFailed, setStepsFailed] = useState(false);
  const [error, setError] = useState('');
  const [confirmation, setConfirmation] = useState<{ run: string; node: string; key: string; retryKey?: string }>();
  const [pendingOverride, setPendingOverride] = useState<PendingReplayOverride | null>(null);
  const [revision, setRevision] = useState(0);

  const replayingRef = useRef(false);
  replayingRef.current = replayingStepKey !== null;
  const activeReplayRef = useRef<typeof replay | null>(replay);
  const onRunChangeRef = useRef(onRunChange);
  const onStepsLoadedRef = useRef(onStepsLoaded);
  const onDiffChangeRef = useRef(onDiffChange);
  const onRunReplayedRef = useRef(onRunReplayed);
  const stepsRef = useRef<StudioRunStep[]>([]);
  const runSourceRef = useRef<'recorded' | 'simulated'>('recorded');
  const runVersionRef = useRef<string | undefined>(undefined);
  const reconnectAttemptRef = useRef(0);
  const liveStepSeqRef = useRef(0);
  const liveRunSeqRef = useRef(0);
  const lastEmittedDiffRef = useRef<ReadonlyMap<string, RunStepDiffKind>>(EMPTY_DIFF_MAP);
  onRunChangeRef.current = onRunChange;
  onStepsLoadedRef.current = onStepsLoaded;
  onDiffChangeRef.current = onDiffChange;
  onRunReplayedRef.current = onRunReplayed;
  stepsRef.current = steps;

  useEffect(() => {
    setCompareRunId('');
    setCompareStepsRunId('');
    setCompareSteps([]);
    setCompareError('');
    setExpandedDiffNodes(new Set());
  }, [flowSlug]);

  useEffect(() => { setReplayNotice(null); }, [dataSource, flowSlug, scope]);

  useEffect(() => {
    activeReplayRef.current = replay;
    setConfirmation(undefined);
    setPendingOverride(null);
    // The workspace selects the replayed run immediately. Show its receipt there,
    // without a link to itself, and clear it on any other selection.
    setReplayNotice(previous => previous?.newRunId && previous.newRunId === runId
      ? { message: previous.message } : null);
    setReplayingStepKey(null);
    return () => { activeReplayRef.current = null; };
  }, [replay, runId]);

  useEffect(() => {
    if (compareRunId && compareRunId === runId) {
      setCompareRunId('');
      setCompareStepsRunId('');
      setCompareSteps([]);
      setCompareError('');
      setExpandedDiffNodes(new Set());
    }
  }, [compareRunId, runId]);

  useEffect(() => {
    let live = true;
    const seqAtStart = liveStepSeqRef.current;
    const runSeqAtStart = liveRunSeqRef.current;
    setLoading(true);
    setStepsFailed(false);
    setError('');
    setPendingOverride(null);
    setVerifiedRunId('');
    stepsRef.current = [];
    setSteps([]);
    runSourceRef.current = 'recorded';
    runVersionRef.current = undefined;
    onStepsLoadedRef.current?.([], 'recorded', undefined);
    setSelectedStepKey('');
    Promise.all([
      dataSource.listRuns({ flow: flowSlug }),
      runId ? dataSource.getRunSteps(runId).catch(() => {
        if (live) setStepsFailed(true);
        return [];
      }) : Promise.resolve([]),
    ])
      .then(async ([list, detail]) => {
        if (!live) return;
        let fetchedMissingRun: StudioRun | null = null;
        let ownershipFailure: string | null = null;
        if (runId && !list.some(item => item.id === runId)) {
          try {
            const fetched = await dataSource.getRun(runId);
            if (!fetched || typeof fetched.flowSlug !== 'string' || !fetched.flowSlug.trim()) {
              ownershipFailure = 'Unable to verify run ownership for this automation.';
            } else if (fetched.flowSlug !== flowSlug) {
              ownershipFailure = 'Run belongs to another automation.';
            } else {
              fetchedMissingRun = fetched;
            }
          } catch {
            ownershipFailure = 'Unable to verify run ownership for this automation.';
          }
        }
        if (!live) return;
        if (ownershipFailure) {
          setRuns(list);
          setVerifiedRunId('');
          stepsRef.current = [];
          setSteps([]);
          runSourceRef.current = 'recorded';
          runVersionRef.current = undefined;
          onStepsLoadedRef.current?.([], 'recorded', undefined);
          setSelectedStepKey('');
          setError(ownershipFailure);
          return;
        }
        const canonicalRunId = fetchedMissingRun?.id ?? runId;
        const verifiedRun =
          fetchedMissingRun ??
          (canonicalRunId ? list.find(item => item.id === canonicalRunId) : undefined);
        const stepSource = resolveRunStepsSource(verifiedRun);
        const stepVersionId = verifiedRun?.flowVersionId;
        if (fetchedMissingRun && runId && fetchedMissingRun.id !== runId) {
          onRunChangeRef.current(fetchedMissingRun.id);
        }
        setRuns(prev => {
          if (!canonicalRunId) return list;
          const liveRun = prev.find(item => item.id === canonicalRunId || item.id === runId);
          const inList = list.some(item => item.id === canonicalRunId);
          if (!inList) {
            const seed = liveRunSeqRef.current === runSeqAtStart ? fetchedMissingRun : liveRun ?? fetchedMissingRun;
            return seed ? [seed, ...list] : list;
          }
          if (!liveRun || liveRunSeqRef.current === runSeqAtStart) return list;
          return list.map(item => (item.id === canonicalRunId ? { ...item, ...liveRun, flowSlug: liveRun.flowSlug || item.flowSlug } : item));
        });
        setVerifiedRunId(canonicalRunId ?? '');
        if (liveStepSeqRef.current === seqAtStart) {
          stepsRef.current = detail;
          setSteps(detail);
          runSourceRef.current = stepSource;
          runVersionRef.current = stepVersionId;
          onStepsLoadedRef.current?.(detail, stepSource, stepVersionId);
          setSelectedStepKey(current => {
            if (current && detail.some((entry, idx) => stepSelectionKey(entry, idx) === current)) {
              return current;
            }
            const latestIdx = detail.length - 1;
            return latestIdx >= 0 ? stepSelectionKey(detail[latestIdx]!, latestIdx) : '';
          });
        }
        if (!runId && list[0]) {
          onRunChangeRef.current(list[0].id);
        }
      })
      .catch((reason: unknown) => {
        if (live) {
          setVerifiedRunId('');
          stepsRef.current = [];
          setSteps([]);
          runSourceRef.current = 'recorded';
          runVersionRef.current = undefined;
          onStepsLoadedRef.current?.([], 'recorded', undefined);
          setSelectedStepKey('');
          setError(reason instanceof Error ? reason.message : 'Unable to load runs');
        }
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [dataSource, flowSlug, runId, revision, refreshToken]);

  const compareRunValid = Boolean(
    compareRunId && runs.some(item => item.id === compareRunId && item.flowSlug === flowSlug),
  );

  useEffect(() => {
    if (!compareRunId || !compareRunValid) {
      setCompareStepsRunId('');
      setCompareSteps([]);
      setCompareLoading(false);
      setCompareError('');
      return;
    }
    let live = true;
    setCompareLoading(true);
    setCompareError('');
    dataSource
      .getRunSteps(compareRunId)
      .then(detail => {
        if (!live) return;
        setCompareStepsRunId(compareRunId);
        setCompareSteps(detail);
      })
      .catch((reason: unknown) => {
        if (!live) return;
        setCompareStepsRunId('');
        setCompareSteps([]);
        setCompareError(reason instanceof Error ? reason.message : 'Unable to load comparison run steps');
      })
      .finally(() => {
        if (live) setCompareLoading(false);
      });
    return () => {
      live = false;
    };
  }, [compareRunId, compareRunValid, dataSource]);

  useEffect(() => {
    if (!selectedNodeId) return;
    setSelectedStepKey(current => {
      const existing = steps.find((entry, idx) => stepSelectionKey(entry, idx) === current);
      if (existing?.nodeId === selectedNodeId) return current;
      for (let idx = steps.length - 1; idx >= 0; idx -= 1) {
        if (steps[idx]?.nodeId === selectedNodeId) {
          return stepSelectionKey(steps[idx]!, idx);
        }
      }
      return current;
    });
  }, [selectedNodeId, steps]);

  const activeRun = runs.find(item => item.id === runId);
  const compareRun = compareRunId ? runs.find(item => item.id === compareRunId) : undefined;
  const runVerified = Boolean(runId && verifiedRunId === runId);
  const isRecordedRun = Boolean(
    runVerified && activeRun && canRepeat(activeRun),
  );
  const snapshot = useReplayVersion(dataSource, activeRun);
  const debuggerTrace = useMemo(() => {
    if (!runVerified || !activeRun) return null;
    return buildExecutionDebuggerTrace({
      run: activeRun,
      steps,
      pinnedVersion: snapshot.version ?? null,
      ...(snapshot.live !== undefined ? { currentPublishedVersion: snapshot.live } : {}),
    });
  }, [runVerified, activeRun, steps, snapshot.version, snapshot.live]);
  const comparableRuns = useMemo(
    () => runs.filter(item => item.id !== runId),
    [runs, runId],
  );
  const nodeOrderKey = nodeOrder?.join('\u0000') ?? '';
  const stableNodeOrder = useMemo(
    () => (nodeOrderKey ? nodeOrderKey.split('\u0000') : undefined),
    [nodeOrderKey],
  );
  const runDiff = useMemo(() => {
    if (
      !runVerified ||
      !activeRun ||
      !compareRun ||
      compareLoading ||
      compareError ||
      compareStepsRunId !== compareRun.id
    ) {
      return null;
    }
    return computeRunDiff(activeRun, steps, compareRun, compareSteps, stableNodeOrder);
  }, [runVerified, activeRun, compareRun, compareLoading, compareError, compareStepsRunId, steps, compareSteps, stableNodeOrder]);

  useEffect(() => {
    const nextDiff = runDiff?.divergedByNode ?? EMPTY_DIFF_MAP;
    if (runDiffMapsEqual(lastEmittedDiffRef.current, nextDiff)) return;
    lastEmittedDiffRef.current = nextDiff;
    onDiffChangeRef.current?.(nextDiff);
  }, [runDiff]);

  useEffect(() => {
    return () => {
      if (!runDiffMapsEqual(lastEmittedDiffRef.current, EMPTY_DIFF_MAP)) {
        lastEmittedDiffRef.current = EMPTY_DIFF_MAP;
        onDiffChangeRef.current?.(EMPTY_DIFF_MAP);
      }
    };
  }, []);

  const [streamingRunId, setStreamingRunId] = useState<string | null>(null);
  const wantsStreamStart = Boolean(
    runVerified &&
      activeRun &&
      !activeRun.dryRun &&
      !TERMINAL_RUN_STATUSES.has(activeRun.status) &&
      dataSource.subscribeRunStream,
  );
  const shouldStream = Boolean(
    runVerified &&
      activeRun &&
      !activeRun.dryRun &&
      dataSource.subscribeRunStream &&
      (wantsStreamStart || streamingRunId === runId),
  );

  useEffect(() => {
    reconnectAttemptRef.current = 0;
    setStreamingRunId(null);
  }, [runId]);

  useEffect(() => {
    if (!shouldStream || !runId || !dataSource.subscribeRunStream) {
      setStreamState('idle');
      return;
    }
    setStreamingRunId(runId);
    let active = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    setStreamState('live');

    const scheduleReconnect = (retryAfterSec?: number) => {
      if (!active) return;
      const attempt = reconnectAttemptRef.current++;
      const backoffMs = Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4));
      const delayMs = retryAfterSec !== undefined ? Math.max(backoffMs, Math.min(retryAfterSec * 1000, 60_000)) : backoffMs;
      setStreamState('reconnecting');
      reconnectTimer = setTimeout(() => {
        if (active) setStreamEpoch(epoch => epoch + 1);
      }, delayMs);
    };

    const unsubscribe = dataSource.subscribeRunStream(runId, {
      onSnapshot(runUpdate, snapshotSteps) {
        if (!active) return;
        if (runUpdate.flowSlug && runUpdate.flowSlug !== flowSlug) return;
        liveStepSeqRef.current += 1;
        liveRunSeqRef.current += 1;
        reconnectAttemptRef.current = 0;
        setStreamState('live');
        setRuns(prev => prev.map(item => (item.id === runId ? { ...item, ...runUpdate, flowSlug: runUpdate.flowSlug || item.flowSlug } : item)));
        const snapshotSource = resolveRunStepsSource({
          dryRun: runUpdate.dryRun ?? activeRun?.dryRun,
          isEmbeddedChild: runUpdate.isEmbeddedChild ?? activeRun?.isEmbeddedChild,
        });
        const snapshotVersion = runUpdate.flowVersionId ?? activeRun?.flowVersionId;
        runSourceRef.current = snapshotSource;
        runVersionRef.current = snapshotVersion;
        stepsRef.current = snapshotSteps;
        setSteps(snapshotSteps);
        onStepsLoadedRef.current?.(snapshotSteps, snapshotSource, snapshotVersion);
      },
      onStep(stepUpdate) {
        if (!active) return;
        liveStepSeqRef.current += 1;
        const nextSteps = mergeStepUpdate(stepsRef.current, stepUpdate);
        stepsRef.current = nextSteps;
        setSteps(nextSteps);
        onStepsLoadedRef.current?.(nextSteps, runSourceRef.current, runVersionRef.current);
      },
      onStatus(runUpdate) {
        if (!active) return;
        liveRunSeqRef.current += 1;
        setRuns(prev => prev.map(item => (item.id === runId ? { ...item, ...runUpdate, flowSlug: runUpdate.flowSlug || item.flowSlug } : item)));
      },
      onDone(reason) {
        if (!active) return;
        if (reason === 'terminal' || reason === 'not_found') {
          setStreamingRunId(current => (current === runId ? null : current));
          setStreamState('idle');
        } else {
          scheduleReconnect();
        }
      },
      onError(err) {
        const retrySec = err instanceof FlowsApiError ? err.retryAfterSec : undefined;
        scheduleReconnect(retrySec);
      },
    });
    return () => {
      active = false;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      setStreamState('idle');
      unsubscribe();
    };
  }, [dataSource, runId, shouldStream, streamEpoch]);

  const step = runVerified
    ? steps.find((entry, idx) => stepSelectionKey(entry, idx) === selectedStepKey)
    : undefined;
  const ledgerHref =
    step?.actionId && actionLedgerUrl
      ? buildActionLedgerUrl(actionLedgerUrl, step.actionId)
      : null;

  const failedStep = steps.findLast(item => item.status === 'failed' || item.status === 'timed_out');
  const replaying = replayingStepKey !== null;
  // Keep the key shown to the operator through the confirmation dialog,
  // even if a late reply in the previous view clears tab storage.
  const retryKey = useMemo(() => canReplay && isRecordedRun && runId && step && !replaying
    ? replay.pendingKey(runId, step.nodeId)
    : undefined, [canReplay, isRecordedRun, runId, step, replay, replaying]);
  const replayLabel = retryKey ? 'Retry this request' : 'Run again from here';

  async function submitReplay(rowKey: string, node: string, submit: () => Promise<ReplayAttemptOutcome>) {
    replayingRef.current = true;
    setError('');
    setReplayNotice(null);
    setReplayingStepKey(rowKey);
    try {
      const outcome = await submit();
      if (activeReplayRef.current !== replay) return;
      setPendingOverride(outcome.kind === 'override_required' ? outcome.pending : null);
      if (outcome.kind === 'replayed') {
        setReplayNotice({
          message: replayMessage(outcome.response),
          ...(outcome.newRunId ? { newRunId: outcome.newRunId } : {}),
        });
        setRevision(value => value + 1);
        onRunReplayedRef.current?.(outcome.newRunId);
      } else if (outcome.kind === 'uncertain') {
        setReplayNotice({ message: outcome.message ?? UNCERTAIN_REPLAY, uncertainNode: node });
        setRevision(value => value + 1);
      } else if (outcome.kind === 'error') {
        setError(outcome.message);
      }
    } finally {
      if (activeReplayRef.current === replay) {
        replayingRef.current = false;
        setReplayingStepKey(null);
      }
    }
  }

  function initiateReplay(fromNodeId: string, rowKey: string, requestKey?: string) {
    if (!canReplay || !isRecordedRun || !runId || !fromNodeId || replayingRef.current) return;
    replay.resume(runId, fromNodeId, requestKey);
    return submitReplay(rowKey, fromNodeId, () => requestNodeReplay(replay, runId, fromNodeId));
  }

  function handleConfirmOverrideReplay() {
    if (!canReplay || !isRecordedRun || !pendingOverride || pendingOverride.runId !== runId || replayingRef.current) return;
    return submitReplay(`override:${pendingOverride.fromNodeId}`, pendingOverride.fromNodeId, () => confirmOverrideReplay(replay, pendingOverride));
  }

  async function handlePinOutput() {
    if (!runVerified || !step || !onPinOutput || step.output === undefined || step.output === null) return;
    setPinning(true);
    setPinNotice('');
    try {
      await onPinOutput(step.nodeId, step.output);
      setPinNotice(`Pinned output for ${snapshot.name(step.nodeId)}.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to pin output');
    } finally {
      setPinning(false);
    }
  }

  function toggleDiffNode(nodeId: string) {
    setExpandedDiffNodes(prev => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }

  const startedAt = runVerified ? activeRun?.startedAt : undefined;
  useEffect(() => {
    onRunTime?.(startedAt ? whenText(startedAt) : '');
    return () => onRunTime?.('');
  }, [onRunTime, startedAt]);
  if (loading) {
    return (
      <aside className="studio-inspector studio-panel nokey" aria-busy="true" aria-label="Loading run trace">
        <div className="studio-panel-header">
          <h2>Run trace</h2>
        </div>
        <div className="studio-inspector-section">
          <SlowRetry retry={() => setRevision(value => value + 1)} />
          <div className="studio-skeleton" />
          <div className="studio-skeleton" />
          <div className="studio-skeleton" />
        </div>
      </aside>
    );
  }

  if (error && !runs.length) {
    return (
      <aside className="studio-inspector studio-panel nokey" aria-label="Run trace error">
        <div className="studio-panel-header">
          <h2>Run trace</h2>
        </div>
        <div className="studio-inspector-section">
          <div className="studio-error" role="alert">
            <p>{error}</p>
            <button
              type="button"
              className="studio-button"
              onClick={() => setRevision(value => value + 1)}
            >
              Try again
            </button>
          </div>
        </div>
      </aside>
    );
  }

  if (!runs.length) {
    return (
      <aside className="studio-inspector studio-panel nokey" aria-label="Run trace empty">
        <div className="studio-panel-header">
          <h2>Run trace</h2>
        </div>
        <div className="studio-inspector-section">
          <div className="studio-inline-empty">
            <p className="studio-muted">
              No runs recorded for this automation yet. Run a dry-run simulation to inspect step inputs and outputs.
            </p>
            {onRunDrySimulation && (
              <Button
                type="button"
                variant="primary"
                disabled={simulationDisabled}
                onClick={onRunDrySimulation}
              >
                <Play size={14} aria-hidden="true" />
                <span>Run dry simulation</span>
              </Button>
            )}
          </div>
        </div>
      </aside>
    );
  }

  const pendingApprovalActionId =
    activeRun && runState(activeRun).filter === 'waiting_approval'
      ? activeRun.pendingActionId ??
        steps.findLast(item => item.status === 'waiting_approval' && item.actionId)?.actionId ??
        step?.actionId
      : undefined;
  const approval = pendingApprovalActionId && actionLedgerUrl
    ? buildActionLedgerUrl(actionLedgerUrl, pendingApprovalActionId)
    : null;
  const order = !loading && !stepsFailed ? recordedOrder(steps) : undefined;
  const total = order ? recordedOrderTotal(steps) : undefined;
  const completed = [...new Set(steps.filter(entry => entry.status === 'succeeded').map(entry => entry.nodeId))];
  const pinned = snapshot.version?.definition;
  const missingSteps = pinned?.nodes.filter(node =>
    !steps.some(entry => entry.nodeId === node.id) &&
    !(node.type === 'noop' && !pinned.edges.some(edge => edge.from === node.id)));
  const stepTotal = missingSteps && new Set([...steps.map(entry => entry.nodeId), ...missingSteps.map(node => node.id)]).size;
  const runProvenance = runVerified && activeRun
    ? classifyRunProvenance(activeRun, steps, pinned ?? null)
    : null;
  const runFullySimulated = runProvenance?.mode === 'fully_simulated';
  const runMixedProvenance = runProvenance?.mode === 'mixed';
  const runUnknownProvenance = Boolean(
    runProvenance &&
      runProvenance.mode === 'unknown' &&
      (runProvenance.hasSimulatedSignal || runProvenance.unattestedExternalStepCount > 0),
  );
  const runProvenanceAttr = runFullySimulated
    ? 'simulated'
    : runMixedProvenance
      ? 'mixed'
      : runUnknownProvenance
        ? 'unknown'
        : undefined;
  const selectedStepNode = step
    ? pinned?.trigger.id === step.nodeId
      ? pinned.trigger
      : pinned?.nodes.find(item => item.id === step.nodeId)
    : undefined;
  const selectedStepSimulated = Boolean(step && !activeRun?.dryRun && isStepSimulated(step));
  const selectedStepReceipt = step
    ? extractOperationReceipt(step, {
        run: activeRun,
        node: selectedStepNode,
        versionNumber: snapshot.version?.version,
      })
    : null;
  const runTone = activeRun ? runState(activeRun).tone : 'neutral';
  const badge = runVerified && activeRun && (
    <span className="studio-run-state" data-run-provenance={runProvenanceAttr}>
      {runFullySimulated && runTone === 'ok' ? (
        <Badge tone="warn" className="studio-provenance-badge is-simulated" title={SIMULATED_RUN_BANNER_LABEL}>
          Simulated
        </Badge>
      ) : runMixedProvenance && runTone === 'ok' ? (
        <Badge tone="warn" className="studio-provenance-badge is-mixed" title={MIXED_PROVENANCE_BANNER_LABEL}>
          Mixed provenance
        </Badge>
      ) : runUnknownProvenance && runTone === 'ok' ? (
        <Badge tone="warn" className="studio-provenance-badge is-unknown" title={UNKNOWN_PROVENANCE_BANNER_LABEL}>
          Provenance unknown
        </Badge>
      ) : (
        <>
          <StatusMark tone={runTone}>{runState(activeRun).word}</StatusMark>
          {runFullySimulated && (
            <Badge tone="warn" className="studio-provenance-badge is-simulated" title={SIMULATED_RUN_BANNER_LABEL}>
              Simulated
            </Badge>
          )}
          {runMixedProvenance && (
            <Badge tone="warn" className="studio-provenance-badge is-mixed" title={MIXED_PROVENANCE_BANNER_LABEL}>
              Mixed provenance
            </Badge>
          )}
          {runUnknownProvenance && (
            <Badge tone="warn" className="studio-provenance-badge is-unknown" title={UNKNOWN_PROVENANCE_BANNER_LABEL}>
              Provenance unknown
            </Badge>
          )}
        </>
      )}
    </span>
  );
  const actions = <>
    {badgeTarget ? createPortal(badge, badgeTarget) : badge}
        {canStop && runVerified && activeRun?.flowSlug === flowSlug && (
          <StopRun key={activeRun.id} completed={completed.map(snapshot.name)} source={dataSource} run={activeRun}
            onRefresh={updated => setRuns(current => current.map(item => item.id === updated.id ? updated : item))} />
        )}
    {runVerified && activeRun && canReplay && pendingApprovalActionId && dataSource.submitApproval && (
      <InlineApprovalControls
        runId={activeRun.id}
        actionId={pendingApprovalActionId}
        dataSource={dataSource}
        onDecided={decision => {
          setError('');
          setApprovalNotice(decision === 'approved' ? 'Approval submitted. The run is resuming.' : 'Approval declined.');
          setRevision(value => value + 1);
        }}
        onError={message => setError(message)}
      />
    )}
    {approval && <a className="studio-button studio-approval-link" href={approval} target="_blank" rel="noopener noreferrer">Open approval<ExternalLink size={13} aria-hidden="true" /><span className="studio-sr-only"> (opens in a new tab)</span></a>}
  </>;
  const totalDeltaLabel = formatDurationDelta(runDiff?.summary.totalDurationDeltaMs);

  return (
    <aside className="studio-inspector studio-panel nokey" aria-label="Run trace inspector">
      {actionsTarget && createPortal(actions, actionsTarget)}
      {(!actionsTarget || streamState === 'live' || streamState === 'reconnecting') && <div className="studio-panel-header">
        {!actionsTarget && actions}
        <div className="studio-toolbar-group">
          {streamState === 'live' && (
            <span className="studio-muted" role="status">
              Live
            </span>
          )}
          {streamState === 'reconnecting' && (
            <span className="studio-muted" role="status">
              Reconnecting
            </span>
          )}

        </div>
      </div>}

      <div className="studio-inspector-section" data-run-layout={besideCanvas ? 'panel' : 'full'}>
        {runVerified && activeRun && <div className="studio-run-summary">
          {runFullySimulated && (
            <div className="studio-run-provenance-banner is-simulated" data-run-provenance="simulated" role="status">
              <TriangleAlert size={16} aria-hidden="true" />
              <div>
                <Badge tone="warn" className="studio-provenance-badge is-simulated">
                  {SIMULATED_RUN_BANNER_LABEL}
                </Badge>
                <p className="studio-muted">{FULLY_SIMULATED_RUN_EXPLANATION}</p>
              </div>
            </div>
          )}
          {runMixedProvenance && (
            <div className="studio-run-provenance-banner is-mixed" data-run-provenance="mixed" role="status">
              <TriangleAlert size={16} aria-hidden="true" />
              <div>
                <Badge tone="warn" className="studio-provenance-badge is-mixed">
                  {MIXED_PROVENANCE_BANNER_LABEL}
                </Badge>
                <p className="studio-muted">{MIXED_PROVENANCE_EXPLANATION}</p>
              </div>
            </div>
          )}
          {runUnknownProvenance && (
            <div className="studio-run-provenance-banner is-unknown" data-run-provenance="unknown" role="status">
              <TriangleAlert size={16} aria-hidden="true" />
              <div>
                <Badge tone="warn" className="studio-provenance-badge is-unknown">
                  {UNKNOWN_PROVENANCE_BANNER_LABEL}
                </Badge>
                <p className="studio-muted">{UNKNOWN_PROVENANCE_EXPLANATION}</p>
              </div>
            </div>
          )}
          {activeRun.dryRun && hasUnverifiedDecisionPath(activeRun) && (() => {
            const inconclusiveIds = getInconclusiveStepIds(activeRun);
            const requiredFixtureIds = getRequiredFixtures(activeRun);
            return (
              <div
                className="studio-run-provenance-banner is-inconclusive"
                data-decision-path-verified="false"
                role="status"
              >
                <TriangleAlert size={16} aria-hidden="true" />
                <div>
                  <Badge tone="warn" className="studio-provenance-badge is-inconclusive">
                    Decision path inconclusive
                  </Badge>
                  <p className="studio-muted">
                    {inconclusiveIds.length > 0
                      ? `Decision depended on synthetic dry-run output (${inconclusiveIds.join(', ')}), so this path is not verified.`
                      : 'This dry run could not verify the decision path.'}
                  </p>
                  {requiredFixtureIds.length > 0 && (
                    <p className="studio-test-required-fixtures">
                      Pin fixture for:{' '}
                      {requiredFixtureIds.map((fixtureId, idx) => (
                        <span key={fixtureId}>
                          {idx > 0 ? ', ' : null}
                          <code className="mono">{fixtureId}</code>
                        </span>
                      ))}
                    </p>
                  )}
                </div>
              </div>
            );
          })()}
          <dl className="studio-run-facts">

            <div><dt>Started</dt><dd>{activeRun.startedAt ? whenText(activeRun.startedAt) : '—'}</dd>{order && <span>By {order.replace('Order #', 'order ')}</span>}</div>
            <div><dt>{total ? 'Order total' : order ? 'About' : activeRun.trigger ? 'Started by' : 'Duration'}</dt>
              <dd>{total ?? order ?? (activeRun.trigger ? startsWhen(activeRun.trigger).words : activeRun.durationMs !== undefined ? durationText(activeRun.durationMs) : 'Unavailable')}</dd>
              {(order || activeRun.trigger) && activeRun.durationMs !== undefined && <span>{durationText(activeRun.durationMs)}</span>}
            </div>
            {!stepsFailed && !loading && <div><dt>Steps done</dt><dd>{completed.length}{stepTotal !== undefined && ` of ${stepTotal}`}</dd></div>}
            <div><dt>Version</dt><dd>{snapshot.version?.version ?? '—'}</dd>{snapshot.live && snapshot.live === snapshot.version?.version && <span>The live one</span>}{snapshot.live && snapshot.version && snapshot.live !== snapshot.version.version && <Badge tone="warn" className="studio-version-mismatch-badge">Pinned · v{snapshot.live} live</Badge>}</div>
            {activeRun.dryRun && (
              <div>
                <dt>Dry run</dt>
                <dd>{activeRun.executedExternalWrites === 0 ? 'No external writes performed' : `${activeRun.executedExternalWrites ?? 'Unknown'} external writes`}</dd>
              </div>
            )}
          </dl>

        </div>}
        <Disclosure open={!runId || !runVerified} summary={runId && runVerified ? 'More' : 'Choose another run'}>
        <label className="studio-field">
          <span className="studio-field-label">Selected run</span>
          <EditorSelect
            value={runId ?? ''}
            onValueChange={selected => onRunChange(selected)}
            options={[
              { value: "", label: "Select a run" },
              ...runs.map(run => (
              { value: run.id, label: runLabel(run) }
            )),
            ]}
          />
        </label>

    <Button aria-pressed={besideCanvas} onClick={() => setBesideCanvas(value => !value)}>
      {besideCanvas ? 'Full run' : 'Show canvas'}
    </Button>

        </Disclosure>
        {stepsFailed && <div role="alert" className="studio-error">
          The steps for this run could not be loaded.
          <Button onClick={() => setRevision(value => value + 1)}>Try again</Button>
        </div>}
        {runVerified && failedStep && <div className="aui-frame__notice runs-stopped" role="alert">
          <TriangleAlert size={18} aria-hidden="true" /><span>
          Stopped at {snapshot.name(failedStep.nodeId)}. {stoppedBecause(failedStep.error ?? activeRun?.errorSummary, activeRun?.status)}</span>
        </div>}
        {activeRun && isRecordedRun && canReplay && confirmation?.run === runId && confirmation &&
          <ReplayDialog run={activeRun} node={confirmation.node} snapshot={snapshot} retrying={Boolean(confirmation.retryKey)} uncertain={Boolean(confirmation.retryKey) || replayNotice?.uncertainNode === confirmation.node} busy={replaying}
            onCancel={() => setConfirmation(undefined)}
            onConfirm={() => { setConfirmation(undefined); void initiateReplay(confirmation.node, confirmation.key, confirmation.retryKey); }} />}
        {activeRun && isRecordedRun && canReplay && pendingOverride && pendingOverride.runId === runId &&
          <ReplayDialog run={activeRun} node={pendingOverride.fromNodeId} snapshot={snapshot} uncertain={Boolean(replay.pendingKey(pendingOverride.runId, pendingOverride.fromNodeId))} busy={replaying}
            blocked={pendingOverride.blockedNodes} reason={pendingOverride.reason}
            onCancel={() => { replay.cancel(); setPendingOverride(null); }} onConfirm={() => void handleConfirmOverrideReplay()} />}
        {replayNotice && (
          <div className="studio-notice studio-notice-row" role="status">
            <span>{replayNotice.message}</span>
            {replayNotice.newRunId && (
              <button
                type="button"
                className="studio-link-btn"
                onClick={() => onRunChange(replayNotice.newRunId!)}
              >
                Inspect run
              </button>
            )}
          </div>
        )}

        {approvalNotice && (
          <p className="studio-notice" role="status">
            {approvalNotice}
          </p>
        )}

        {error && (
          <p className="studio-error" role="alert">
            {error}
          </p>
        )}
      </div>

      {runId && !stepsFailed && runVerified && (
        <div className="studio-inspector-section studio-recorded-steps">
          <div className="studio-field-heading">
            <h3>Steps</h3>
            <div className="studio-toolbar-group">
              <Button
                type="button"
                aria-pressed={debuggerOpen}
                onClick={() => setDebuggerOpen(open => !open)}
              >
                {debuggerOpen ? 'Hide step debugger' : 'Step debugger'}
              </Button>
              {comparableRuns.length > 0 && (
              <Dialog open={comparing} onOpenChange={setComparing}>
                <DialogTrigger asChild><Button>Compare with another run</Button></DialogTrigger>
                <DialogContent className="studio-run-dialog max-h-[85dvh] overflow-auto sm:max-w-3xl">
                  <div className="flex items-center justify-between pr-8">
                    <DialogTitle>Compare runs</DialogTitle>

                  </div>
                  <DialogDescription>{activeRun?.flowTitle ?? stepName(flowSlug)}</DialogDescription>
                    <label className="studio-field">
                      <span className="studio-field-label">Compare with</span>
                      <EditorSelect
                        aria-label="Compare with run"
                        value={compareRunId}
                        onValueChange={selected => {
                          setShowComparisonDetails(false);
                          setCompareRunId(selected);
                          setExpandedDiffNodes(new Set());
                        }}
                        options={[
                          { value: "", label: "None (single run)" },
                          ...comparableRuns.map(run => (
                          { value: run.id, label: runLabel(run) }
                        )),
                        ]}
                      />
                    </label>

                  {compareLoading && (
                    <p className="studio-muted" role="status">
                      Loading comparison run steps…
                    </p>
                  )}

                  {compareError && (
                    <p className="studio-error" role="alert">
                      {compareError}
                    </p>
                  )}

                {runDiff && (
                  <section className="grid gap-3 min-w-0" aria-label="Side-by-side run comparison">
                    <table className="studio-result-table" aria-label="Step comparison">
                      <thead><tr>
                        <th scope="col">Step</th>
                        <th scope="col">{runDiff.baseRun.startedAt ? whenText(runDiff.baseRun.startedAt) : 'This run'}</th>
                        <th scope="col">{runDiff.compareRun.startedAt ? whenText(runDiff.compareRun.startedAt) : 'Other run'}</th>
                        <th scope="col">Change</th>
                      </tr></thead>
                      {runDiff.entries.map(entry => {
                        const deltaLabel = formatDurationDelta(entry.durationDeltaMs);
                        const diverged = entry.kind !== 'unchanged';
                        const expanded = diverged && expandedDiffNodes.has(entry.nodeId);
                        const pair = [entry.baseStep, entry.compareStep];
                        return (
                          <tbody key={entry.nodeId}>
                            <tr>
                              <th scope="row">
                                <button
                                  type="button"
                                  className="studio-run-diff-node-btn"
                                  onClick={() => onNodeChange(entry.nodeId)}
                                >
                                  {snapshot.name(entry.nodeId)}
                                </button>
                              </th>
                              {pair.map((item, side) => (
                                <td key={side}>
                                  {item ? stepState(item.status) : '—'}
                                  {item?.durationMs !== undefined && ` · ${durationText(item.durationMs)}`}
                                </td>
                              ))}
                              <td>
                                <div className="flex flex-wrap items-center gap-1">
                                  {diverged ? (
                                    <button type="button" className="text-left font-normal"
                                      aria-expanded={expanded}
                                      aria-label={expanded ? `Collapse diff for ${snapshot.name(entry.nodeId)}` : `Expand diff for ${snapshot.name(entry.nodeId)}`}
                                      onClick={() => toggleDiffNode(entry.nodeId)}>
                                      {entry.kind === 'output_changed' ? 'Values changed' : formatDiffKindLabel(entry.kind)}
                                    </button>
                                  ) : '—'}
                                  {deltaLabel && entry.durationDeltaMs !== 0 && (
                                    <span
                                      className={`studio-duration-delta mono${
                                        (entry.durationDeltaMs ?? 0) > 0
                                          ? ' is-slower'
                                          : (entry.durationDeltaMs ?? 0) < 0
                                            ? ' is-faster'
                                            : ''
                                      }`}
                                    >
                                      {deltaLabel}
                                    </span>
                                  )}
                                </div>
                              </td>
                            </tr>
                          </tbody>
                        );
                      })}
                    </table>
                    <div className="flow-root">
                      <Button className="float-right bg-transparent" onClick={() => {
                        setCompareRunId('');
                        setExpandedDiffNodes(new Set());
                        setShowComparisonDetails(false);
                      }}>Clear compare</Button>
                      {runDiff.entries.filter(entry => expandedDiffNodes.has(entry.nodeId)).map(entry => {
                        const pair = [entry.baseStep, entry.compareStep];
                        const [baseLabel, compareLabel] = [runDiff.baseRun, runDiff.compareRun].map((run, i) =>
                          run.startedAt ? whenText(run.startedAt) : i ? 'Other run' : 'This run',
                        );
                        const canTreeDiff =
                          (!entry.baseStep || !entry.baseStep.outputCleared) &&
                          (!entry.compareStep || !entry.compareStep.outputCleared) &&
                          (entry.baseStep?.output !== undefined || entry.compareStep?.output !== undefined);
                        return <div key={entry.nodeId}>
                          {expandedDiffNodes.size > 1 && <h3>{snapshot.name(entry.nodeId)}</h3>}
                                  <ChangedValues steps={pair} labels={[baseLabel!, compareLabel!]} />
                                  {canTreeDiff && (
                                    <JsonTreeDiff
                                      before={entry.baseStep?.output ?? null}
                                      after={entry.compareStep?.output ?? null}
                                      beforeLabel={baseLabel!}
                                      afterLabel={compareLabel!}
                                    />
                                  )}
                                  {pair.map((item, side) => (item?.error || item?.outputTruncated) && (
                                    <div key={side}>
                                      <strong>{side ? 'Other run' : 'This run'}</strong>
                                      {item.error && <p className="studio-test-error">{stoppedBecause(item.error, item.status)}</p>}
                                      {item.outputTruncated && <p>Only part of the output is available.</p>}
                                    </div>
                                  ))}
                        </div>;
                      })}
                    </div>
                    <Button aria-controls="comparison-details" aria-expanded={showComparisonDetails}
                      onClick={() => setShowComparisonDetails(open => !open)}>More</Button>
                    <div id="comparison-details" hidden={!showComparisonDetails}>
                    {runDiff.entries.filter(entry => expandedDiffNodes.has(entry.nodeId)).map(entry => {
                      const pair = [entry.baseStep, entry.compareStep];
                      return <div key={entry.nodeId}>
                        <h3>{snapshot.name(entry.nodeId)}</h3>
                        <div className="studio-run-diff-panes">
                                  {pair.map((item, side) => (
                                    <div key={side} className="studio-run-diff-pane">
                                      <span className="studio-sr-only">{side ? 'Other run' : 'This run'}</span>
                                      {item?.error && <Disclosure summary="Error details">{item.error}</Disclosure>}
                                      {item?.output !== undefined && !item.outputCleared
                                        ? <ResultView value={item.output} raw={false} />
                                        : <p>{formatRunStepDiffOutput(item)}</p>}
                                    </div>
                                  ))}
                                </div>
                      </div>;
                    })}
                    <div className="studio-run-diff-summary">
                      <div className="studio-run-diff-cols">
                        <div className="studio-run-diff-col">
                          <span className="studio-field-label">Base run</span>
                          <Disclosure summary="Run ID">{runDiff.baseRun.id}</Disclosure>
                          <span className="studio-muted">
                            {runState(runDiff.baseRun).word}
                            {runDiff.baseRun.durationMs !== undefined ? ` · ${durationText(runDiff.baseRun.durationMs)}` : ''}
                          </span>
                        </div>
                        <div className="studio-run-diff-col">
                          <span className="studio-field-label">Compare run</span>
                          <Disclosure summary="Run ID">{runDiff.compareRun.id}</Disclosure>
                          <span className="studio-muted">
                            {runState(runDiff.compareRun).word}
                            {runDiff.compareRun.durationMs !== undefined ? ` · ${durationText(runDiff.compareRun.durationMs)}` : ''}
                          </span>
                        </div>
                      </div>

                      <div className="studio-test-meta">
                        <span className="studio-test-chip mono">
                          {runDiff.summary.changedCount} diverged
                        </span>
                        {runDiff.summary.statusChangedCount > 0 && (
                          <span className="studio-test-chip mono">
                            {runDiff.summary.statusChangedCount} status
                          </span>
                        )}
                        {runDiff.summary.outputChangedCount > 0 && (
                          <span className="studio-test-chip mono">
                            {runDiff.summary.outputChangedCount} output
                          </span>
                        )}
                        {runDiff.summary.errorChangedCount > 0 && (
                          <span className="studio-test-chip mono">
                            {runDiff.summary.errorChangedCount} error
                          </span>
                        )}
                        {runDiff.summary.onlyInBaseCount > 0 && (
                          <span className="studio-test-chip mono">
                            {runDiff.summary.onlyInBaseCount} base only
                          </span>
                        )}
                        {runDiff.summary.onlyInCompareCount > 0 && (
                          <span className="studio-test-chip mono">
                            {runDiff.summary.onlyInCompareCount} compare only
                          </span>
                        )}
                        {totalDeltaLabel && (
                          <span
                            className={`studio-duration-delta mono${
                              (runDiff.summary.totalDurationDeltaMs ?? 0) > 0
                                ? ' is-slower'
                                : (runDiff.summary.totalDurationDeltaMs ?? 0) < 0
                                  ? ' is-faster'
                                  : ''
                            }`}
                          >
                            {totalDeltaLabel}
                          </span>
                        )}
                      </div>
                    </div>

                    </div>
                  </section>
                )}

                  <DialogFooter><Button onClick={() => setComparing(false)}>Close</Button></DialogFooter>
                </DialogContent>
              </Dialog>
            )}
            </div>
          </div>
          {debuggerOpen && debuggerTrace ? (
            <ExecutionDebuggerPanel
              trace={debuggerTrace}
              selectedSelectionKey={selectedStepKey}
              onSelectStep={(key, nodeId) => {
                setSelectedStepKey(key);
                onNodeChange(nodeId);
              }}
              actionLedgerUrl={actionLedgerUrl}
            />
          ) : steps.length ? (
            <ol className="studio-timeline">
              {steps.map((entry, index) => {
                const definition = snapshot.version?.definition;
                const trigger = definition?.trigger.id === entry.nodeId;
                const node = trigger ? definition.trigger : definition?.nodes.find(item => item.id === entry.nodeId);
                const kind = trigger ? 'trigger' : 'node';
                const next = steps[index + 1];
                const incoming = node?.type === 'branch' && next && entry.status === 'succeeded'
                  ? definition?.edges.filter(edge => edge.to === next.nodeId) : undefined;
                const port = incoming?.length === 1 && incoming[0]?.from === entry.nodeId ? incoming[0].port : undefined;
                const outcome = entry.status === 'waiting_approval' ? 'Waiting for a person to approve'
                  : port === 'true' ? 'Yes' : port === 'false' ? 'No' : undefined;
                const icon = node ? <span className="studio-small-icon">
                  <StepIcon visual={classifyFlowStep(kind, node, false)} nodeType={node.type} />
                </span> : <Clock3 size={14} aria-hidden />;
                const key = stepSelectionKey(entry, index);
                const dryRunProvenance =
                  activeRun?.dryRun && (entry.status === 'succeeded' || entry.status === 'skipped')
                    ? classifyDryRunStepProvenance(entry, activeRun)
                    : null;
                const recordedSimulated = !activeRun?.dryRun && isStepSimulated(entry);
                const stepProvenanceAttr = dryRunProvenance?.kind ?? (recordedSimulated ? 'simulated' : undefined);
                return (
                  <li key={key} className="studio-step-row">
                    <button
                      type="button"
                      className="studio-step-btn"
                      aria-pressed={key === selectedStepKey}
                      data-provenance={stepProvenanceAttr}
                      onClick={() => {
                        setSelectedStepKey(key);
                        onNodeChange(entry.nodeId);
                      }}
                    >
                      <span className="studio-step-name">
                        <span>{index + 1}</span>
                        {icon}
                        <strong>
                          {snapshot.name(entry.nodeId)}
                          {entry.attempt && entry.attempt > 1 ? ` #${entry.attempt}` : ''}
                          {node && <span className="block font-normal studio-muted">{outcome ?? (node.type === 'noop' ? 'No action' : describeFlowStep(kind, node).subtitle || classifyFlowStep(kind, node, false).subtitle || stepName(node.type))}</span>}
                        </strong>
                      </span>
                      <span className="studio-step-meta">
                        {dryRunProvenance ? (
                          dryRunProvenance.inconclusive && dryRunProvenance.executionKind !== 'executed' ? (() => {
                            const execInfo = describeDryRunExecutionKind(dryRunProvenance.executionKind);
                            return (
                              <span className="runs-status-badges">
                                <Badge
                                  tone={execInfo.tone}
                                  className={`studio-provenance-badge is-${execInfo.kind}`}
                                  title={execInfo.description}
                                >
                                  {execInfo.label}
                                </Badge>
                                <Badge
                                  tone={dryRunProvenance.tone}
                                  className={`studio-provenance-badge is-${dryRunProvenance.kind}`}
                                  title={dryRunProvenance.description}
                                >
                                  {dryRunProvenance.label}
                                </Badge>
                              </span>
                            );
                          })() : (
                            <Badge
                              tone={dryRunProvenance.tone}
                              className={`studio-provenance-badge is-${dryRunProvenance.kind}`}
                              title={dryRunProvenance.description}
                            >
                              {dryRunProvenance.label}
                            </Badge>
                          )
                        ) : recordedSimulated ? (
                          entry.status === 'failed' || entry.status === 'timed_out' ? (
                            <span className="runs-status-badges">
                              <StatusMark tone={runState(entry).tone}>{stepState(entry.status)}</StatusMark>
                              <Badge
                                tone="warn"
                                className="studio-provenance-badge is-simulated"
                                title={SIMULATED_STEP_EXPLANATION}
                              >
                                Simulated
                              </Badge>
                            </span>
                          ) : (
                            <Badge
                              tone="warn"
                              className="studio-provenance-badge is-simulated"
                              title={SIMULATED_STEP_EXPLANATION}
                            >
                              Simulated
                            </Badge>
                          )
                        ) : (
                          <StatusMark tone={runState(entry).tone}>{entry.status === 'waiting_approval' ? 'Waiting' : stepState(entry.status)}</StatusMark>
                        )}
                      </span>
                      <span className="studio-step-meta">
                        {entry.durationMs != null ? durationText(entry.durationMs) : '—'}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className="studio-muted">No steps recorded for this run yet.</p>
          )}
          {!debuggerOpen && missingSteps?.map((node, index) => (
            <div className="studio-step-row" key={node.id} data-provenance={activeRun?.dryRun ? 'skipped' : undefined}>
              <div className="studio-step-btn">
                <span className="studio-step-name">
                  <span>{steps.length + index + 1}</span>
                  <span className="studio-small-icon"><StepIcon visual={classifyFlowStep('node', node, false)} nodeType={node.type} /></span>
                  <strong>{snapshot.name(node.id)}
                    <span className="block font-normal studio-muted">{describeFlowStep('node', node).subtitle || classifyFlowStep('node', node, false).subtitle}</span>
                  </strong>
                </span>
                <span className="studio-step-meta">
                  {activeRun?.dryRun ? (
                    <Badge tone="idle" className="studio-provenance-badge is-skipped" title="Step was not reached along the dry-run path.">
                      Skipped
                    </Badge>
                  ) : (
                    <StatusMark tone="neutral">
                      {activeRun?.awaitingApproval ? 'Not reached' : 'No recorded result'}
                    </StatusMark>
                  )}
                </span>
                <span className="studio-step-meta">—</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {step && (
        <section className="studio-inspector-section" aria-label="Selected step details">
          <div className="studio-field-heading">
            <h3>{snapshot.name(step.nodeId)}</h3>
            {canReplay && runVerified && activeRun?.awaitingApproval && !isRecordedRun && (
              <Button disabled title="This run is waiting for approval.">Run again from here</Button>
            )}
            {canReplay && isRecordedRun && (
              <Button
                type="button"

                aria-label={`${replayLabel}, ${snapshot.name(step.nodeId)}`}
                disabled={replaying}
                onClick={() => runId && setConfirmation({ run: runId, node: step.nodeId, key: `detail:${selectedStepKey}`, retryKey })}
              >
                <RotateCcw size={14} aria-hidden="true" />
                <span>{replayingStepKey === `detail:${selectedStepKey}` ? 'Replaying…' : replayLabel}</span>
              </Button>
            )}
          </div>

          {activeRun?.dryRun && (step.status === 'succeeded' || step.status === 'skipped') && (() => {
            const provenance = classifyDryRunStepProvenance(step, activeRun);
            const secondaryExecution =
              provenance.inconclusive && provenance.executionKind !== 'executed'
                ? describeDryRunExecutionKind(provenance.executionKind)
                : null;
            return (
              <>
                <p
                  className="studio-test-provenance-detail"
                  data-provenance={provenance.kind}
                  data-inconclusive={provenance.inconclusive ? 'true' : undefined}
                >
                  {secondaryExecution && (
                    <Badge tone={secondaryExecution.tone} className={`studio-provenance-badge is-${secondaryExecution.kind}`}>
                      {secondaryExecution.label}
                    </Badge>
                  )}
                  <Badge tone={provenance.tone} className={`studio-provenance-badge is-${provenance.kind}`}>
                    {provenance.label}
                  </Badge>
                  <span className="studio-muted">{provenance.description}</span>
                </p>
                {provenance.missingFixtures && provenance.missingFixtures.length > 0 && (
                  <p className="studio-test-required-fixtures">
                    Pin fixture for:{' '}
                    {provenance.missingFixtures.map((fixtureId, idx) => (
                      <span key={fixtureId}>
                        {idx > 0 ? ', ' : null}
                        <code className="mono">{fixtureId}</code>
                      </span>
                    ))}
                  </p>
                )}
              </>
            );
          })()}

          {selectedStepSimulated && (
            <div className="studio-test-provenance-detail is-simulated-live" data-provenance="simulated" role="status">
              <Badge tone="warn" className="studio-provenance-badge is-simulated">
                Simulated
              </Badge>
              <span className="studio-muted">
                Connector returned demo fixture data (<code>_meta.simulated: true</code>) — no live external write was performed.
              </span>
            </div>
          )}

          {selectedStepReceipt && (
            <div
              className="studio-operation-receipt"
              data-operation-receipt={selectedStepReceipt.mode}
              aria-label="Operation Receipt"
            >
              <div className="studio-operation-receipt-head">
                <span className="studio-field-label">Operation Receipt</span>
                <Badge tone="ok" className="studio-provenance-badge is-live">
                  Live
                </Badge>
                {selectedStepReceipt.version && (
                  <span className="studio-operation-receipt-version mono">
                    {selectedStepReceipt.version}
                  </span>
                )}
              </div>
              {selectedStepReceipt.identifiers.length > 0 && (
                <dl className="studio-operation-receipt-list">
                  {selectedStepReceipt.identifiers.map(item => (
                    <div key={`${item.key}:${item.value}`} className="studio-operation-receipt-item">
                      <dt>{item.label}</dt>
                      <dd className="mono">{item.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          )}


          {step.error && (
            <p className="studio-error" role="alert">
              {stoppedBecause(step.error, step.status)}
            </p>
          )}

          {ledgerHref && (
            <div className="studio-ledger-box">
              <a
                className="studio-inline-link"
                href={ledgerHref}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span>Open in Action Ledger</span>
                <ExternalLink size={13} aria-hidden="true" />
              </a>
            </div>
          )}

          {viewMode === 'io' ? (
            <>
              <div className="studio-json-block">
                <span className="studio-field-label">Went in</span>
                {step.input === undefined ? 'No input recorded' : <ResultView value={step.input} raw={false} />}
              </div>
              <div className="studio-json-block">
                <span className="studio-field-label">Came out</span>
                {(() => {
                  const blobDigest =
                    step.output &&
                    typeof step.output === 'object' &&
                    !Array.isArray(step.output) &&
                    Object.hasOwn(step.output, '$blobRef') &&
                    typeof (step.output as { $blobRef?: { sha256?: unknown } }).$blobRef?.sha256 === 'string'
                      ? (step.output as { $blobRef: { sha256: string; bytes?: unknown } }).$blobRef
                      : null;
                  const validDigest =
                    blobDigest && /^(?:[0-9a-f]{64}|[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/.test(blobDigest.sha256)
                      ? blobDigest
                      : null;
                  if (!validDigest) return null;
                  return (
                    <div className="studio-blob-pill">
                      <span className="mono">
                        Attachment
                        {typeof validDigest.bytes === 'number' && Number.isFinite(validDigest.bytes)
                          ? ` (${validDigest.bytes} B)`
                          : ''}
                      </span>
                      {dataSource.blobDownloadUrl && (
                        <a
                          className="studio-button"
                          href={dataSource.blobDownloadUrl(validDigest.sha256)}
                          download={`${validDigest.sha256}.blob`}
                        >
                          Download blob
                        </a>
                      )}
                    </div>
                  );
                })()}
                {step.outputTruncated && step.output === undefined ? (
                  <p className="studio-muted">Output omitted (exceeds size limit).</p>
                ) : (
                  step.output !== undefined ? <ResultView value={step.output} raw={false} /> :
                  activeRun?.awaitingApproval && step.status === 'waiting_approval' && !step.outputCleared
                    ? <dl className="flex justify-between text-[13px]"><dt className="studio-muted">Answer</dt><dd>Not yet</dd></dl>
                    : 'No output recorded'
                )}
              </div>
            </>
          ) : (
            <div className="studio-json-block">
              <span className="studio-field-label">Input to output diff</span>
              {step.outputTruncated && step.output === undefined ? (
                <p className="studio-muted">Diff unavailable because output exceeded the size limit and was omitted.</p>
              ) : (
                <JsonTreeDiff
                  before={step.input ?? null}
                  after={step.output ?? null}
                  beforeLabel="Went in"
                  afterLabel="Came out"
                />
              )}
            </div>
          )}

          {pinNotice && (
            <p className="studio-notice" role="status">
              {pinNotice}
            </p>
          )}

          <div className="studio-toolbar-group">
            {onPinOutput && (
              <button
                type="button"
                className="studio-button"
                disabled={pinning || editable === false || step.output === undefined || step.output === null}
                title={step.output === undefined || step.output === null ? 'Null or absent step outputs cannot be pinned as fixtures' : undefined}
                onClick={() => void handlePinOutput()}
              >
                <Pin size={14} aria-hidden="true" />
                <span>{pinning ? 'Pinning' : 'Pin this output'}</span>
              </button>
            )}
          </div>
        </section>
      )}

      {runVerified && activeRun && dataSource.loadRunRecord && !activeRun.dryRun && !activeRun.isEmbeddedChild && (
        <section className="studio-inspector-section studio-run-proof">
          <h3>Proof</h3>
          <p className="flex justify-between">Request <span className="studio-proof-state" data-recorded={Boolean(activeRun.pendingActionId || step?.actionId)}>{activeRun.pendingActionId || step?.actionId ? 'In Action Ledger' : 'Not known'}</span></p>
          <ProvenanceDrawer inline open key={activeRun.id} runId={activeRun.id} loadProvenance={dataSource.loadRunRecord}
            onClose={() => setProof(activeRun.id)}>
          <p className="break-all">Run ID · {activeRun.id}</p>
          {step && <p className="break-all">Step ID · {step.nodeId}</p>}
          {step?.error && <p>{step.error}</p>}
          {step?.receiptId && <p>Receipt · {step.receiptId}</p>}
            <div className="studio-segmented" role="group" aria-label="Step payload view">
              <button
                type="button"
                className="studio-segment-btn"
                aria-pressed={viewMode === 'io'}
                onClick={() => setViewMode('io')}
              >
                Input / Output
              </button>
              <button
                type="button"
                className="studio-segment-btn"
                aria-pressed={viewMode === 'diff'}
                onClick={() => setViewMode('diff')}
              >
                Diff
              </button>
            </div>
            </ProvenanceDrawer>
            {proof === activeRun.id && <ProvenanceDrawer stepTitle={snapshot.name} awaitingApproval={activeRun.awaitingApproval} loadProvenance={dataSource.loadRunRecord} key={proof} open runId={proof} onClose={() => setProof('')} />}
        </section>
      )}
    </aside>
  );
}
