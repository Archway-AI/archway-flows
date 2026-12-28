'use client';

import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  ExternalLink,
  GitCompare,
  Pin,
  Play,
  RotateCcw,
  X,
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
  confirmOverrideReplay,
  createReplayAttempt,
  replayMessage,
  requestNodeReplay,
  type PendingReplayOverride,
  type ReplayAttemptOutcome,
} from '../lib/run-replay';
import type { StudioDataSource, StudioRun, StudioRunStep } from '../lib/types';

interface RunInspectorProps {
  dataSource: StudioDataSource;
  flowSlug: string;
  runId?: string;
  selectedNodeId?: string;
  nodeOrder?: readonly string[];
  refreshToken?: number;
  editable?: boolean;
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

interface DiffLine {
  kind: 'same' | 'removed' | 'added';
  text: string;
}

function buildJsonDiff(input: unknown, output: unknown): DiffLine[] {
  const before = JSON.stringify(input ?? null, null, 2).split('\n');
  const after = JSON.stringify(output ?? null, null, 2).split('\n');
  const afterSet = new Set(after);
  const beforeSet = new Set(before);
  const lines: DiffLine[] = [];
  for (const line of before) {
    lines.push({ kind: afterSet.has(line) ? 'same' : 'removed', text: line });
  }
  for (const line of after) {
    if (!beforeSet.has(line)) {
      lines.push({ kind: 'added', text: line });
    }
  }
  return lines;
}

export function RunInspector({
  dataSource,
  flowSlug,
  runId,
  selectedNodeId,
  nodeOrder,
  refreshToken = 0,
  editable,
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
}: RunInspectorProps) {
  const [runs, setRuns] = useState<StudioRun[]>([]);
  const [steps, setSteps] = useState<StudioRunStep[]>([]);
  const [verifiedRunId, setVerifiedRunId] = useState('');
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
  const [replayNotice, setReplayNotice] = useState<{ message: string; newRunId?: string } | null>(null);
  const [error, setError] = useState('');
  const [pendingOverride, setPendingOverride] = useState<PendingReplayOverride | null>(null);
  const [revision, setRevision] = useState(0);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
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

  useEffect(() => {
    activeReplayRef.current = replay;
    setPendingOverride(null);
    setReplayNotice(null);
    setReplayingStepKey(null);
    return () => { activeReplayRef.current = null; };
  }, [replay]);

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
      runId ? dataSource.getRunSteps(runId) : Promise.resolve([]),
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
            const seed = liveRun ?? fetchedMissingRun;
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

  function cancelOverride() {
    replay.cancel();
    setPendingOverride(null);
  }

  useEffect(() => {
    if (!pendingOverride) return;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelButtonRef.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Tab') {
        const buttons = [...(dialogRef.current?.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])') ?? [])];
        if (!buttons.length) { event.preventDefault(); return; }
        const first = buttons[0]!; const last = buttons[buttons.length - 1]!;
        if (event.shiftKey && (document.activeElement === first || !dialogRef.current?.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && (document.activeElement === last || !dialogRef.current?.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!replayingRef.current) cancelOverride();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previouslyFocused?.focus();
    };
  }, [pendingOverride, replay]);

  const activeRun = runs.find(item => item.id === runId);
  const compareRun = compareRunId ? runs.find(item => item.id === compareRunId) : undefined;
  const runVerified = Boolean(runId && verifiedRunId === runId);
  const isRecordedRun = Boolean(
    runVerified && activeRun && !activeRun.dryRun && !activeRun.isEmbeddedChild,
  );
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
  const diffLines = useMemo(
    () => (step ? buildJsonDiff(step.input, step.output) : []),
    [step],
  );
  const ledgerHref =
    step?.actionId && actionLedgerUrl
      ? buildActionLedgerUrl(actionLedgerUrl, step.actionId)
      : null;

  const replaying = replayingStepKey !== null;
  // Bind the displayed retry to its key. The previous view can still receive
  // a late reply and clear tab storage before this button is clicked.
  const retryKeys = useMemo(() => {
    const keys = new Map<string, string>();
    if (canReplay && isRecordedRun && runId && !replaying) {
      for (const { nodeId } of steps) {
        const key = replay.pendingKey(runId, nodeId);
        if (key) keys.set(nodeId, key);
      }
    }
    return keys;
  }, [canReplay, isRecordedRun, runId, replay, steps, replaying]);
  const replayLabel = (nodeId: string) => retryKeys.has(nodeId) ? 'Retry this request' : 'Replay from here';

  async function submitReplay(rowKey: string, submit: () => Promise<ReplayAttemptOutcome>) {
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

  function initiateReplay(fromNodeId: string, rowKey: string) {
    if (!canReplay || !isRecordedRun || !runId || !fromNodeId || replayingRef.current) return;
    replay.resume(runId, fromNodeId, retryKeys.get(fromNodeId));
    return submitReplay(rowKey, () => requestNodeReplay(replay, runId, fromNodeId));
  }

  function handleConfirmOverrideReplay() {
    if (!canReplay || !pendingOverride || pendingOverride.runId !== runId || replayingRef.current) return;
    return submitReplay(`override:${pendingOverride.fromNodeId}`, () => confirmOverrideReplay(replay, pendingOverride));
  }

  async function handlePinOutput() {
    if (!runVerified || !step || !onPinOutput || step.output === undefined || step.output === null) return;
    setPinning(true);
    setPinNotice('');
    try {
      await onPinOutput(step.nodeId, step.output);
      setPinNotice(`Pinned output for ${step.nodeId}.`);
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

  if (loading) {
    return (
      <aside className="studio-inspector studio-panel nokey" aria-busy="true" aria-label="Loading run trace">
        <div className="studio-panel-header">
          <h2>Run trace</h2>
        </div>
        <div className="studio-inspector-section">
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
              <button
                type="button"
                className="studio-button"
                disabled={simulationDisabled}
                onClick={onRunDrySimulation}
              >
                <Play size={14} aria-hidden="true" />
                <span>Run dry simulation</span>
              </button>
            )}
          </div>
        </div>
      </aside>
    );
  }

  const totalDeltaLabel = formatDurationDelta(runDiff?.summary.totalDurationDeltaMs);

  return (
    <aside className="studio-inspector studio-panel nokey" aria-label="Run trace inspector">
      <div className="studio-panel-header">
        <h2>Run trace</h2>
        <div className="studio-toolbar-group">
          {streamState === 'live' && (
            <span className="studio-live-badge mono" role="status">
              Live
            </span>
          )}
          {streamState === 'reconnecting' && (
            <span className="studio-live-badge mono" role="status">
              Reconnecting
            </span>
          )}
          <span className="studio-count tabular-nums">{runs.length}</span>
        </div>
      </div>

      <div className="studio-inspector-section">
        <label className="studio-field">
          <span className="studio-field-label">Selected run</span>
          <select
            className="studio-input mono"
            value={runId ?? ''}
            onChange={event => onRunChange(event.target.value)}
          >
            <option value="">Select a run</option>
            {runs.map(run => (
              <option value={run.id} key={run.id}>
                {run.id} ({run.status.replaceAll('_', ' ')})
              </option>
            ))}
          </select>
        </label>

        {comparableRuns.length > 0 && runId && (
          <label className="studio-field">
            <span className="studio-field-label">Compare with run</span>
            <select
              className="studio-input mono"
              aria-label="Compare with run"
              value={compareRunId}
              onChange={event => {
                setCompareRunId(event.target.value);
                setExpandedDiffNodes(new Set());
              }}
            >
              <option value="">None (single run)</option>
              {comparableRuns.map(run => (
                <option value={run.id} key={run.id}>
                  {run.id} ({run.status.replaceAll('_', ' ')})
                </option>
              ))}
            </select>
          </label>
        )}

        {activeRun && !runDiff && (
          <dl className="studio-run-facts">
            <div>
              <dt>Status</dt>
              <dd>{activeRun.status.replaceAll('_', ' ')}</dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd className="tabular-nums">
                {activeRun.durationMs !== undefined ? `${activeRun.durationMs} ms` : 'Pending'}
              </dd>
            </div>
          </dl>
        )}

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

        {error && (
          <p className="studio-error" role="alert">
            {error}
          </p>
        )}
      </div>

      {runDiff && (
        <section className="studio-inspector-section" aria-label="Side-by-side run comparison">
          <div className="studio-field-heading">
            <h3 className="studio-inline-heading">
              <GitCompare size={14} aria-hidden="true" />
              <span>Run comparison</span>
            </h3>
            <button
              type="button"
              className="studio-button"
              onClick={() => {
                setCompareRunId('');
                setExpandedDiffNodes(new Set());
              }}
            >
              Clear compare
            </button>
          </div>

          <div className="studio-run-diff-summary">
            <div className="studio-run-diff-cols">
              <div className="studio-run-diff-col">
                <span className="studio-field-label">Base run</span>
                <code className="mono">{runDiff.baseRun.id}</code>
                <span className="studio-muted tabular-nums">
                  {runDiff.baseRun.status.replaceAll('_', ' ')}
                  {runDiff.baseRun.durationMs !== undefined ? `, ${runDiff.baseRun.durationMs} ms` : ''}
                </span>
              </div>
              <div className="studio-run-diff-col">
                <span className="studio-field-label">Compare run</span>
                <code className="mono">{runDiff.compareRun.id}</code>
                <span className="studio-muted tabular-nums">
                  {runDiff.compareRun.status.replaceAll('_', ' ')}
                  {runDiff.compareRun.durationMs !== undefined ? `, ${runDiff.compareRun.durationMs} ms` : ''}
                </span>
              </div>
            </div>

            <div className="studio-test-meta">
              <span className="studio-test-chip tabular-nums">
                {runDiff.summary.changedCount} diverged
              </span>
              {runDiff.summary.statusChangedCount > 0 && (
                <span className="studio-test-chip tabular-nums">
                  {runDiff.summary.statusChangedCount} status
                </span>
              )}
              {runDiff.summary.outputChangedCount > 0 && (
                <span className="studio-test-chip tabular-nums">
                  {runDiff.summary.outputChangedCount} output
                </span>
              )}
              {runDiff.summary.errorChangedCount > 0 && (
                <span className="studio-test-chip tabular-nums">
                  {runDiff.summary.errorChangedCount} error
                </span>
              )}
              {runDiff.summary.onlyInBaseCount > 0 && (
                <span className="studio-test-chip tabular-nums">
                  {runDiff.summary.onlyInBaseCount} base only
                </span>
              )}
              {runDiff.summary.onlyInCompareCount > 0 && (
                <span className="studio-test-chip tabular-nums">
                  {runDiff.summary.onlyInCompareCount} compare only
                </span>
              )}
              {totalDeltaLabel && (
                <span
                  className={`studio-duration-delta tabular-nums${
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

          <ol className="studio-run-diff-list">
            {runDiff.entries.map(entry => {
              const deltaLabel = formatDurationDelta(entry.durationDeltaMs);
              const diverged = entry.kind !== 'unchanged';
              const expanded = diverged && expandedDiffNodes.has(entry.nodeId);
              return (
                <li
                  key={entry.nodeId}
                  className={`studio-run-diff-row is-${entry.kind}`}
                >
                  <div className="studio-run-diff-row-head">
                    <button
                      type="button"
                      className="studio-run-diff-node-btn mono"
                      onClick={() => onNodeChange(entry.nodeId)}
                    >
                      {entry.nodeId}
                    </button>
                    <div className="studio-toolbar-group">
                      <span className={`studio-diff-badge is-${entry.kind} mono`}>
                        {formatDiffKindLabel(entry.kind)}
                      </span>
                      {deltaLabel && (
                        <span
                          className={`studio-duration-delta tabular-nums${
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
                      {diverged && (
                        <button
                          type="button"
                          className="studio-icon-button studio-compact-btn"
                          aria-expanded={expanded}
                          aria-label={expanded ? `Collapse diff for ${entry.nodeId}` : `Expand diff for ${entry.nodeId}`}
                          onClick={() => toggleDiffNode(entry.nodeId)}
                        >
                          {expanded ? (
                            <ChevronDown size={13} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={13} aria-hidden="true" />
                          )}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="studio-run-diff-cols studio-run-diff-statuses tabular-nums">
                    <span>
                      Base: {entry.baseStep ? entry.baseStep.status.replaceAll('_', ' ') : '—'}
                      {entry.baseStep?.durationMs !== undefined ? ` (${entry.baseStep.durationMs} ms)` : ''}
                    </span>
                    <span>
                      Compare: {entry.compareStep ? entry.compareStep.status.replaceAll('_', ' ') : '—'}
                      {entry.compareStep?.durationMs !== undefined ? ` (${entry.compareStep.durationMs} ms)` : ''}
                    </span>
                  </div>

                  {expanded && (
                    <div className="studio-run-diff-panes">
                      <div className="studio-run-diff-pane">
                        <span className="studio-field-label">Base output</span>
                        {entry.baseStep?.error && (
                          <p className="studio-test-error mono">{entry.baseStep.error}</p>
                        )}
                        <pre className="studio-pre mono">
                          {formatRunStepDiffOutput(entry.baseStep)}
                        </pre>
                      </div>
                      <div className="studio-run-diff-pane">
                        <span className="studio-field-label">Compare output</span>
                        {entry.compareStep?.error && (
                          <p className="studio-test-error mono">{entry.compareStep.error}</p>
                        )}
                        <pre className="studio-pre mono">
                          {formatRunStepDiffOutput(entry.compareStep)}
                        </pre>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {runId && (
        <div className="studio-inspector-section">
          <h3>Step timeline</h3>
          {steps.length ? (
            <ol className="studio-timeline">
              {steps.map((entry, index) => {
                const icon =
                  entry.status === 'succeeded' ? (
                    <CheckCircle2 size={14} aria-hidden="true" />
                  ) : entry.status === 'failed' ? (
                    <XCircle size={14} aria-hidden="true" />
                  ) : (
                    <Clock3 size={14} aria-hidden="true" />
                  );
                const key = stepSelectionKey(entry, index);
                const rowReplaying = replayingStepKey === key;
                const label = replayLabel(entry.nodeId);
                return (
                  <li key={key} className="studio-step-row">
                    <button
                      type="button"
                      className="studio-step-btn"
                      aria-pressed={key === selectedStepKey}
                      onClick={() => {
                        setSelectedStepKey(key);
                        onNodeChange(entry.nodeId);
                      }}
                    >
                      <span className="studio-step-name">
                        {icon}
                        <strong className="mono">
                          {entry.nodeId}
                          {entry.attempt && entry.attempt > 1 ? ` #${entry.attempt}` : ''}
                        </strong>
                      </span>
                      <span className="studio-step-meta tabular-nums">
                        {entry.status.replaceAll('_', ' ')}
                        {entry.durationMs != null ? ` ${entry.durationMs} ms` : ''}
                      </span>
                    </button>
                    {canReplay && isRecordedRun && (
                      <button
                        type="button"
                        className="studio-button studio-step-replay-btn"
                        aria-label={`${label}, ${entry.nodeId}`}
                        title={`${label}, ${entry.nodeId}`}
                        disabled={replaying}
                        onClick={() => void initiateReplay(entry.nodeId, key)}
                      >
                        <RotateCcw size={13} aria-hidden="true" />
                        <span>{rowReplaying ? 'Replaying…' : label}</span>
                      </button>
                    )}
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className="studio-muted">No steps recorded for this run yet.</p>
          )}
        </div>
      )}

      {step && (
        <section className="studio-inspector-section" aria-label="Selected step details">
          <div className="studio-field-heading">
            <h3 className="mono">{step.nodeId}</h3>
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
          </div>

          {step.error && (
            <p className="studio-error" role="alert">
              {step.error}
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
              {step.receiptId && (
                <span className="studio-receipt-badge mono">Receipt {step.receiptId}</span>
              )}
            </div>
          )}

          {!ledgerHref && step.receiptId && (
            <p className="studio-receipt-badge mono">Receipt {step.receiptId}</p>
          )}

          {viewMode === 'io' ? (
            <>
              <div className="studio-json-block">
                <span className="studio-field-label">Input</span>
                <pre className="studio-pre mono">{JSON.stringify(step.input ?? null, null, 2)}</pre>
              </div>
              <div className="studio-json-block">
                <span className="studio-field-label">Output</span>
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
                        $blobRef {validDigest.sha256.slice(0, 12)}…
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
                  <pre className="studio-pre mono">{JSON.stringify(step.output ?? null, null, 2)}</pre>
                )}
              </div>
            </>
          ) : (
            <div className="studio-json-block">
              <span className="studio-field-label">Input to output diff</span>
              {step.outputTruncated && step.output === undefined ? (
                <p className="studio-muted">Diff unavailable because output exceeded the size limit and was omitted.</p>
              ) : (
                <pre className="studio-pre studio-diff mono">
                  {diffLines.map((line, index) => (
                    <span key={index} className={`studio-diff-line is-${line.kind}`}>
                      {line.kind === 'removed' ? '- ' : line.kind === 'added' ? '+ ' : '  '}
                      {line.text}
                      {'\n'}
                    </span>
                  ))}
                </pre>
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
            {canReplay && isRecordedRun && (
              <button
                type="button"
                className="studio-button"
                disabled={replaying}
                onClick={() => void initiateReplay(step.nodeId, `detail:${selectedStepKey}`)}
              >
                <RotateCcw size={14} aria-hidden="true" />
                <span>{replayingStepKey === `detail:${selectedStepKey}` ? 'Replaying…' : replayLabel(step.nodeId)}</span>
              </button>
            )}
          </div>
        </section>
      )}

      {pendingOverride && (
        <div
          className="studio-modal-backdrop nokey"
          onMouseDown={event => {
            if (event.target === event.currentTarget && !replaying) cancelOverride();
          }}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="studio-replay-override-title"
            className="studio-modal"
          >
            <div className="studio-modal-header">
              <div className="studio-alert-head">
                <AlertTriangle size={16} aria-hidden="true" />
                <h2 id="studio-replay-override-title">This replay may repeat real actions</h2>
              </div>
              <button
                type="button"
                className="studio-icon-button"
                aria-label="Cancel replay override"
                disabled={replaying}
                onClick={cancelOverride}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <div className="studio-modal-body">
              <p>
                Replaying run <code className="mono">{pendingOverride.runId}</code> from step{' '}
                <code className="mono">{pendingOverride.fromNodeId}</code> was refused (HTTP 409) because the following downstream nodes are non-idempotent:
              </p>
              {pendingOverride.blockedNodes.length > 0 ? (
                <ul className="studio-blocked-nodes-list">
                  {pendingOverride.blockedNodes.map(nodeId => (
                    <li key={nodeId}>
                      <code className="mono">{nodeId}</code>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="studio-muted">Non-idempotent downstream steps detected by policy.</p>
              )}
              {pendingOverride.reason && (
                <p className="studio-muted">{pendingOverride.reason}</p>
              )}
              <p>
                Confirming sends <code className="mono">overridePolicy: true</code> and may re-execute external writes. Verify downstream state before continuing.
              </p>
            </div>
            <div className="studio-modal-footer">
              <button
                type="button"
                className="studio-button studio-primary"
                ref={cancelButtonRef}
                disabled={replaying}
                onClick={cancelOverride}
              >
                Cancel
              </button>
              <button
                type="button"
                className="studio-button studio-danger-btn"
                disabled={replaying}
                onClick={() => void handleConfirmOverrideReplay()}
              >
                <RotateCcw size={14} aria-hidden="true" />
                <span>{replaying ? 'Replaying…' : 'Confirm override and replay'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
