'use client';

import { startsWhen } from '../../lib/automations';
import { recordedOrder } from '../../lib/display-values';
import { Badge, Disclosure, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, EmptyState } from '@archwayai/ui/ui';
import { InlineApprovalControls, describeApprovalError } from '../../components/InlineApprovalControls';
import { ReconciliationQueueBanner } from '../../components/ReconciliationQueueBanner';
import { ReplayDialog, useReplayVersion } from '../../components/ReplayDialog';
import { Clock, Search, Check, TriangleAlert, ExternalLink } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ResultView } from '../../components/TestResultsPanel';
import { useFlowsFrame } from '../../components/FlowsAppFrame';
import { ChoiceMenu, CopyButton, FilterBar, FilterPills, StatusMark } from '../../components/list-parts';
import { buildActionLedgerUrl, FlowsApiError, ReplayConflictError } from '../../lib/api-client';
import { StepIcon, classifyFlowStep } from '../../components/FlowNodeCard';
import { ensureBrowserBuffer } from '../../lib/browser-shims/ensure-buffer';
import { createReplayAttempt, replayMayHaveStarted, replayMessage, UNCERTAIN_REPLAY } from '../../lib/run-replay';
import {
  buildReconciliationQueue,
  type ReconciliationCategory,
  type ReconciliationDiscoveryState,
  type ReconciliationItem,
} from '../../lib/reconciliation-queue';
import { loadRuns, readRuns, type RunList } from '../../lib/run-list';
import { stepName as readableName, durationText, RUN_FILTERS, runAgainProblem, runState, stepState, stoppedBecause, whenText } from '../../lib/run-words';
import { classifyDryRunStepProvenance } from '../../lib/test-results';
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
} from '../../lib/run-provenance';
import { useStudioDataSource } from '../../lib/studio-session';
import type {
  StudioDataSource,
  StudioReconciliationPage,
  StudioRun,
  StudioRunStep,
} from '../../lib/types';
import { ResourceView, useResource, useUrlFilters } from './resource';

ensureBrowserBuffer();

const EVERY_AUTOMATION = '*';

interface SelectedInspectionTarget {
  readonly runId: string;
  readonly ledgerActionId?: string;
  readonly focusStepId?: string;
  readonly stepRecordId?: string;
}

interface SelectedApprovalTarget {
  readonly runId: string;
  readonly actionId: string;
}

interface PendingApprovalOption {
  readonly actionId: string;
  readonly nodeId: string | null;
  readonly stepRecordId: string | null;
  readonly targetLabel: string | null;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstStringField(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return null;
}

function extractApprovalTargetLabel(step: StudioRunStep | undefined): string | null {
  if (!step) return null;
  const inputObj = asPlainObject(step.input);
  const outputObj = asPlainObject(step.output);
  const containers = [inputObj, outputObj];
  let fulfillmentOrderId: string | null = null;
  let orderNumber: string | null = null;
  let targetRef: string | null = null;
  let orderId: string | null = null;
  for (const container of containers) {
    if (!fulfillmentOrderId) {
      fulfillmentOrderId = firstStringField(container, ['fulfillment_order_id', 'fulfillmentOrderId']);
    }
    if (!orderNumber) {
      orderNumber = firstStringField(container, ['order_number', 'orderNumber']);
    }
    if (!targetRef) {
      targetRef = firstStringField(container, ['target', 'target_id', 'targetId', 'subject', 'summary']);
    }
    if (!orderId) {
      orderId = firstStringField(container, ['order_id', 'orderId']);
    }
  }
  if (fulfillmentOrderId) {
    const foLabel = `Fulfillment order ${fulfillmentOrderId}`;
    return orderNumber ? `Order ${orderNumber.replace(/^#/, '#')} · ${foLabel}` : foLabel;
  }
  if (targetRef) return targetRef;
  if (orderNumber) return `Order ${orderNumber.replace(/^#/, '#')}`;
  if (orderId) return `Order ${orderId}`;
  return null;
}

function collectPendingApprovals(
  run: StudioRun,
  rows: readonly StudioRunStep[] = [],
): readonly PendingApprovalOption[] {
  const byActionId = new Map<string, PendingApprovalOption>();
  const nonWaitingActionIds = new Set<string>();

  for (const step of rows) {
    if (!step.actionId) continue;
    if (step.status === 'waiting_approval') {
      byActionId.set(step.actionId, {
        actionId: step.actionId,
        nodeId: step.nodeId || null,
        stepRecordId: step.id ?? null,
        targetLabel: extractApprovalTargetLabel(step),
      });
    } else {
      nonWaitingActionIds.add(step.actionId);
    }
  }

  const summaryItems = run.reconciliationSummary?.items ?? run.reconciliation_summary?.items ?? [];
  for (const item of summaryItems) {
    if (
      item.category !== 'approval_attention' ||
      item.detailKind !== 'waiting_approval' ||
      item.resolved ||
      !item.ledgerActionId
    ) {
      continue;
    }
    if (nonWaitingActionIds.has(item.ledgerActionId) && !byActionId.has(item.ledgerActionId)) {
      continue;
    }
    const existing = byActionId.get(item.ledgerActionId);
    if (!existing) {
      byActionId.set(item.ledgerActionId, {
        actionId: item.ledgerActionId,
        nodeId: item.nodeId ?? (item.stepId && item.stepId !== '__run__' ? item.stepId : null),
        stepRecordId: item.stepRecordId ?? null,
        targetLabel: null,
      });
    } else if (!existing.stepRecordId && item.stepRecordId) {
      byActionId.set(item.ledgerActionId, {
        ...existing,
        stepRecordId: item.stepRecordId,
      });
    }
  }

  if (
    byActionId.size === 0 &&
    run.pendingActionId &&
    runState(run).filter === 'waiting_approval' &&
    !nonWaitingActionIds.has(run.pendingActionId)
  ) {
    byActionId.set(run.pendingActionId, {
      actionId: run.pendingActionId,
      nodeId: null,
      stepRecordId: null,
      targetLabel: null,
    });
  }

  return [...byActionId.values()];
}

interface Again {
  readonly run: StudioRun;
  readonly nodeId: string;
  snapshot: ReturnType<typeof useReplayVersion>;
  reason?: string;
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
  const dataSource = useStudioDataSource(apiEnabled);
  const scope = useFlowsFrame()?.replayScope;
  const replay = useMemo(() => apiEnabled ? createReplayAttempt(dataSource, scope) : undefined, [apiEnabled, dataSource, scope]);
  return <RunsForSource key={apiEnabled ? scope ?? 'connected' : 'standalone'} dataSource={dataSource} replay={replay} actionLedgerUrl={actionLedgerUrl} />;
}

function RunsForSource({ dataSource, replay, actionLedgerUrl }: {
  dataSource: StudioDataSource;
  replay?: ReturnType<typeof createReplayAttempt>;
  actionLedgerUrl?: string;
}) {
  const frame = useFlowsFrame();
  const mayRunAgain = !frame?.consoleConfigured || frame.orgRole === 'owner' || frame.orgRole === 'admin';
  const { search, setParam } = useUrlFilters();
  const flow = search.get('flow') ?? '';
  const wanted = search.get('run') ?? '';
  const [linked] = useResource(useCallback(async () => (wanted ? dataSource.getRun(wanted) : undefined), [dataSource, wanted]));
  const linkedFailure = linked.state === 'ready' && linked.data && runState(linked.data).filter === 'failed';
  const filter = runState({ status: search.get('status') ?? (linkedFailure ? 'failed' : '') }).filter;
  const [resource, retry] = useResource(useCallback(() => loadRuns(dataSource, flow, filter), [dataSource, flow, filter]));
  const supportsServerDiscovery = Boolean(
    dataSource.listReconciliationRunsPage || dataSource.listReconciliationRuns,
  );
  const [reconciliationResource, retryReconciliation] = useResource(
    useCallback(async (): Promise<StudioReconciliationPage | undefined> => {
      if (dataSource.listReconciliationRunsPage) {
        return await dataSource.listReconciliationRunsPage({
          ...(flow ? { flow } : {}),
          limit: 200,
          priority: 'financial',
        });
      }
      if (dataSource.listReconciliationRuns) {
        const runs = await dataSource.listReconciliationRuns({
          ...(flow ? { flow } : {}),
          limit: 200,
        });
        return {
          runs,
          hasMore: false,
          scanTruncated: false,
          nextCursor: null,
          priority: 'financial',
        };
      }
      return undefined;
    }, [dataSource, flow]),
  );
  const [extraReconciliationState, setExtraReconciliationState] = useState<{
    readonly basePage: StudioReconciliationPage | undefined;
    readonly runs: readonly StudioRun[];
    readonly hasMore: boolean;
    readonly scanTruncated: boolean;
    readonly nextCursor: string | null;
    readonly error: string | null;
  }>({
    basePage: undefined,
    runs: [],
    hasMore: false,
    scanTruncated: false,
    nextCursor: null,
    error: null,
  });
  const [loadingMoreReconciliation, setLoadingMoreReconciliation] = useState(false);
  const baseReconciliationPage =
    reconciliationResource.state === 'ready' ? reconciliationResource.data : undefined;
  const activeExtraReconciliation =
    extraReconciliationState.basePage === baseReconciliationPage
      ? extraReconciliationState
      : null;
  const [stepsRefreshVersion, setStepsRefreshVersion] = useState(0);
  const refreshAll = useCallback(() => {
    setExtraReconciliationState({
      basePage: undefined,
      runs: [],
      hasMore: false,
      scanTruncated: false,
      nextCursor: null,
      error: null,
    });
    setStepsRefreshVersion(version => version + 1);
    retry();
    retryReconciliation();
  }, [retry, retryReconciliation]);
  const [automations] = useResource(useCallback(() => dataSource.listFlowSummaries(), [dataSource]));
  // The filters stay on screen, and keep the focus, while the next answer is on its way.
  const [last, setLast] = useState<RunList>();
  if (resource.state === 'ready' && resource.data !== last) setLast(resource.data);
  const [chosen, setChosen] = useState<string>();
  const [selectedInspection, setSelectedInspection] = useState<SelectedInspectionTarget | null>(null);
  const [selectedApproval, setSelectedApproval] = useState<SelectedApprovalTarget | null>(null);
  // Another link opens its own run, whatever was opened or hidden before.
  const [followed, setFollowed] = useState(wanted);
  if (followed !== wanted) {
    setFollowed(wanted);
    setChosen(undefined);
    setSelectedInspection(null);
    setSelectedApproval(null);
  }
  const [again, setAgain] = useState<Again>();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const [approvalBusyRunId, setApprovalBusyRunId] = useState<string | null>(null);
  const [resolvingItemId, setResolvingItemId] = useState<string | null>(null);
  const [declineTarget, setDeclineTarget] = useState<{ readonly run: StudioRun; readonly actionId: string } | null>(null);
  const [declineReason, setDeclineReason] = useState('');
  const [unconfirmed, setUnconfirmed] = useState<{ runId: string; nodeId: string }>();
  const [queueCategory, setQueueCategory] = useState<ReconciliationCategory | null>(null);
  const [loadedStepsByRunId, setLoadedStepsByRunId] = useState<ReadonlyMap<string, readonly StudioRunStep[]>>(() => new Map());
  const handleRunStepsLoaded = useCallback((runId: string, loadedSteps: readonly StudioRunStep[]) => {
    setLoadedStepsByRunId(prev => (prev.get(runId) === loadedSteps ? prev : new Map(prev).set(runId, loadedSteps)));
  }, []);
  const opener = useRef<HTMLElement>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  function ask(next: Again | undefined) {
    replay?.cancel();
    setProblem('');
    setAgain(next && replay ? { ...next, retrying: replay.resume(next.run.id, next.nodeId) } : next);
  }

  async function runAgain(request: Again) {
    const { run, nodeId, blocked } = request;
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setProblem('');
    try {
      const reply = await (replay ?? dataSource).replayRun(run.id, nodeId, Boolean(blocked));
      setAgain(undefined);
      setUnconfirmed(undefined);
      setNotice(replayMessage(reply));
      retry();
    } catch (reason) {
      if (reason instanceof ReplayConflictError) {
        setAgain({ ...request, blocked: reason.blockedNodes, reason: reason.reason });
      } else if (reason instanceof FlowsApiError && (reason.status === 401 || reason.status === 403)) {
        setProblem('Access denied');
      } else if (replay) {
        // Keep the pinned version and request key together while the operator retries.
        if (replay.pendingKey(run.id, nodeId)) {
          setAgain({ ...request, retrying: true });
          setNotice(UNCERTAIN_REPLAY);
          retry();
        }
        setProblem(runAgainProblem(reason instanceof Error ? reason.message : 'The new run could not start.'));
      } else if (replayMayHaveStarted(reason)) {
        // Return focus to the warning even when the replay button is far down the list.
        setUnconfirmed({ runId: run.id, nodeId });
        opener.current = null;
        setAgain(undefined);
        setNotice(UNCERTAIN_REPLAY);
        retry();
      } else setProblem(runAgainProblem(reason instanceof Error ? reason.message : 'The new run could not start.'));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const list = resource.state === 'ready' ? resource.data : last;
  const opened = linked.state === 'ready' && linked.data?.id === wanted ? linked.data : undefined;
  const { rows: loaded, said, count, none } = readRuns(list, flow, filter, opened);
  const query = search.get('q') ?? '';
  const matchesQuery = useCallback(
    (run: StudioRun) =>
      run.id === wanted ||
      [
        run.flowTitle,
        run.flowSlug,
        run.id,
        runState(run).word,
        run.trigger && startsWhen(run.trigger).words,
        automations.state === 'ready' && automations.data.find(item => item.slug === run.flowSlug)?.title,
      ]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
    [wanted, automations, query],
  );
  const matchedBySearch = useMemo(() => loaded?.filter(matchesQuery), [loaded, matchesQuery]);
  const serverReconciliationRuns = useMemo(() => {
    const baseRuns = baseReconciliationPage?.runs ?? [];
    const extraRuns = activeExtraReconciliation?.runs ?? [];
    if (extraRuns.length === 0) return baseRuns;
    const byId = new Map<string, StudioRun>();
    for (const run of baseRuns) byId.set(run.id, run);
    for (const run of extraRuns) {
      if (!byId.has(run.id)) byId.set(run.id, run);
    }
    return [...byId.values()];
  }, [baseReconciliationPage, activeExtraReconciliation]);

  const reconciliationHasMore = activeExtraReconciliation
    ? activeExtraReconciliation.hasMore
    : baseReconciliationPage?.hasMore === true;
  const reconciliationScanTruncated = activeExtraReconciliation
    ? activeExtraReconciliation.scanTruncated
    : baseReconciliationPage?.scanTruncated === true;
  const reconciliationNextCursor = activeExtraReconciliation
    ? activeExtraReconciliation.nextCursor
    : baseReconciliationPage?.nextCursor ?? null;

  const discoveryState: ReconciliationDiscoveryState = useMemo(() => {
    if (!supportsServerDiscovery) {
      return resource.state === 'loading' && !last ? 'loading' : 'ready';
    }
    if (reconciliationResource.state === 'loading') return 'loading';
    if (reconciliationResource.state === 'error' || activeExtraReconciliation?.error) {
      return 'unavailable';
    }
    if (reconciliationHasMore || reconciliationScanTruncated) return 'partial';
    return 'ready';
  }, [
    supportsServerDiscovery,
    resource.state,
    last,
    reconciliationResource.state,
    activeExtraReconciliation,
    reconciliationHasMore,
    reconciliationScanTruncated,
  ]);

  const discoveryError = useMemo(() => {
    if (reconciliationResource.state === 'error') {
      return reconciliationResource.message || 'Unable to load server-side reconciliation discovery.';
    }
    if (activeExtraReconciliation?.error) return activeExtraReconciliation.error;
    return null;
  }, [reconciliationResource, activeExtraReconciliation]);

  const handleLoadMoreReconciliation = useCallback(async () => {
    if (!dataSource.listReconciliationRunsPage || !reconciliationNextCursor || loadingMoreReconciliation) {
      return;
    }
    setLoadingMoreReconciliation(true);
    try {
      const nextPage = await dataSource.listReconciliationRunsPage({
        ...(flow ? { flow } : {}),
        limit: 200,
        priority: baseReconciliationPage?.priority ?? 'financial',
        cursor: reconciliationNextCursor,
      });
      setExtraReconciliationState(prev => {
        const priorRuns = prev.basePage === baseReconciliationPage ? prev.runs : [];
        return {
          basePage: baseReconciliationPage,
          runs: [...priorRuns, ...nextPage.runs],
          hasMore: nextPage.hasMore,
          scanTruncated: nextPage.scanTruncated,
          nextCursor: nextPage.nextCursor,
          error: null,
        };
      });
    } catch (error) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : 'Unable to load additional unresolved runs.';
      setExtraReconciliationState(prev => ({
        basePage: baseReconciliationPage,
        runs: prev.basePage === baseReconciliationPage ? prev.runs : [],
        hasMore: reconciliationHasMore,
        scanTruncated: reconciliationScanTruncated,
        nextCursor: reconciliationNextCursor,
        error: message,
      }));
    } finally {
      setLoadingMoreReconciliation(false);
    }
  }, [
    dataSource,
    flow,
    baseReconciliationPage,
    reconciliationNextCursor,
    reconciliationHasMore,
    reconciliationScanTruncated,
    loadingMoreReconciliation,
  ]);
  const queueRuns = useMemo(() => {
    const byId = new Map<string, StudioRun>();
    for (const run of matchedBySearch ?? []) {
      byId.set(run.id, run);
    }
    for (const run of serverReconciliationRuns) {
      if (!byId.has(run.id) && matchesQuery(run)) {
        byId.set(run.id, run);
      }
    }
    return [...byId.values()];
  }, [matchedBySearch, serverReconciliationRuns, matchesQuery]);
  const openId = chosen ?? opened?.id ?? wanted;
  const nothingYet = resource.state === 'ready' && none && !flow && !filter && !wanted && !query.trim();

  const titles = useMemo(() => {
    const map = new Map(automations.state === 'ready' ? automations.data.map(item => [item.slug, item.title]) : []);
    for (const run of [...(list?.newest ?? []), ...(matchedBySearch ?? []), ...serverReconciliationRuns]) {
      if (run.flowSlug && !map.has(run.flowSlug)) map.set(run.flowSlug, run.flowTitle ?? readableName(run.flowSlug));
    }
    if (flow && !map.has(flow)) map.set(flow, readableName(flow));
    return map;
  }, [automations, list, matchedBySearch, serverReconciliationRuns, flow]);

  const reconciliationQueue = useMemo(
    () =>
      buildReconciliationQueue({
        runs: queueRuns,
        stepsByRunId: loadedStepsByRunId,
        flowTitles: titles,
        loading: resource.state === 'loading' && !last,
        discoveryState,
        discoveryError,
        hasMore: reconciliationHasMore,
        scanTruncated: reconciliationScanTruncated,
      }),
    [
      queueRuns,
      loadedStepsByRunId,
      titles,
      resource.state,
      last,
      discoveryState,
      discoveryError,
      reconciliationHasMore,
      reconciliationScanTruncated,
    ],
  );
  const activeQueueCategory =
    queueCategory && reconciliationQueue.counts[queueCategory] > 0 ? queueCategory : null;
  const activeQueueRunIds = useMemo(() => {
    if (!activeQueueCategory) return null;
    const summary = reconciliationQueue.byCategory.find(entry => entry.category === activeQueueCategory);
    return new Set(summary?.runIds ?? []);
  }, [activeQueueCategory, reconciliationQueue]);
  const shown = useMemo(() => {
    if (!matchedBySearch) return undefined;
    if (activeQueueRunIds) {
      return queueRuns.filter(run => activeQueueRunIds.has(run.id));
    }
    if (chosen && !matchedBySearch.some(run => run.id === chosen)) {
      const olderChosen = queueRuns.find(run => run.id === chosen);
      if (olderChosen) return [...matchedBySearch, olderChosen];
    }
    return matchedBySearch;
  }, [activeQueueRunIds, matchedBySearch, queueRuns, chosen]);

  const counted = (value: string) => {
    const number = count(value);
    return number === undefined ? {} : { count: number };
  };
  const missingRun = !notice && !!wanted && linked.state !== 'loading' && !opened && !loaded?.some(run => run.id === wanted);
  const now = new Date();

  const clearRunApprovalSelection = useCallback((runId: string, completedActionId: string) => {
    setSelectedApproval(prev =>
      prev?.runId === runId && prev.actionId === completedActionId ? null : prev,
    );
    setSelectedInspection(prev =>
      prev?.runId === runId && prev.ledgerActionId === completedActionId ? null : prev,
    );
    setLoadedStepsByRunId(prev => {
      if (!prev.has(runId)) return prev;
      const next = new Map(prev);
      next.delete(runId);
      return next;
    });
  }, []);

  async function decideApproval(run: StudioRun, actionId: string, decision: 'approved' | 'declined', reasonText?: string) {
    if (!dataSource.submitApproval || approvalBusyRunId) return;
    setApprovalBusyRunId(run.id);
    setProblem('');
    try {
      await dataSource.submitApproval(run.id, {
        actionId,
        decision,
        ...(reasonText && reasonText.trim() ? { reason: reasonText.trim() } : {}),
      });
      setDeclineTarget(null);
      setDeclineReason('');
      clearRunApprovalSelection(run.id, actionId);
      setNotice(decision === 'approved' ? 'Approval submitted. The run is resuming.' : 'Approval declined.');
      refreshAll();
    } catch (reason) {
      setNotice(describeApprovalError(reason));
    } finally {
      setApprovalBusyRunId(null);
    }
  }

  async function resolveReconciliationItem(
    item: ReconciliationItem,
    note?: string,
  ): Promise<boolean> {
    if (!dataSource.resolveReconciliation || resolvingItemId) return false;
    setResolvingItemId(item.id);
    setProblem('');
    try {
      const targetStepId = item.stepId ?? item.focusStepId;
      await dataSource.resolveReconciliation(item.runId, {
        ...(note ? { note } : {}),
        ...(targetStepId ? { stepId: targetStepId } : {}),
        category: item.category,
        ...(item.evidenceDigest ? { evidenceDigest: item.evidenceDigest } : {}),
      });
      setNotice('Run marked reconciled.');
      refreshAll();
      return true;
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : 'Unable to mark run reconciled.');
      return false;
    } finally {
      setResolvingItemId(null);
    }
  }

  const featured = shown?.find(run => run.id === openId && runState(run).filter === 'failed');
  const remaining = shown?.filter(run => run !== featured) ?? [];
  const renderRun = (run: StudioRun) => {
    const runInspection =
      selectedInspection && selectedInspection.runId === run.id ? selectedInspection : null;
    const loadedStepsForRun = loadedStepsByRunId.get(run.id);
    const pendingApprovalsForRow = collectPendingApprovals(run, loadedStepsForRun);
    const selectedPendingForRow =
      selectedApproval && selectedApproval.runId === run.id
        ? pendingApprovalsForRow.find(opt => opt.actionId === selectedApproval.actionId)
        : undefined;
    const effectiveRowActionId =
      selectedPendingForRow?.actionId ??
      (pendingApprovalsForRow.length === 1 ? pendingApprovalsForRow[0]!.actionId : undefined);
    const hasMultiplePendingApprovals = pendingApprovalsForRow.length > 1;
    return (
      <RunRow
        key={run.id}
        run={run}
        loadedSteps={loadedStepsForRun}
        title={run.flowTitle ?? titles.get(run.flowSlug) ?? readableName(run.flowSlug)}
        now={now}
        open={openId === run.id}
        linked={Boolean(wanted) && run.id === (opened?.id ?? wanted)}
        onToggle={() => {
            if (openId !== run.id && runState(run).filter === 'failed') setParam({ run: run.id, status: 'failed' });
            const nextId = openId === run.id ? '' : run.id;
            setChosen(nextId);
            if (!nextId || selectedInspection?.runId !== nextId) {
              setSelectedInspection(null);
            }
            if (!nextId || selectedApproval?.runId !== nextId) {
              setSelectedApproval(null);
            }
          }}
        actionLedgerUrl={actionLedgerUrl}
        approvalBusy={approvalBusyRunId === run.id}
        selectedActionId={effectiveRowActionId}
        pendingApprovalCount={pendingApprovalsForRow.length}
        onApprovalDecision={
          mayRunAgain && dataSource.submitApproval && !hasMultiplePendingApprovals && effectiveRowActionId
            ? (targetRun, targetActionId, decision) => {
                if (!targetActionId) return;
                if (decision === 'declined') {
                  setDeclineReason('');
                  setDeclineTarget({ run: targetRun, actionId: targetActionId });
                } else {
                  void decideApproval(targetRun, targetActionId, 'approved');
                }
              }
            : undefined
        }
      >
        {showSubject => <RunDetail
          showSubject={showSubject}
          run={run}
          dataSource={dataSource}
          actionLedgerUrl={actionLedgerUrl}
          mayRunAgain={mayRunAgain}
          stepsRefreshVersion={stepsRefreshVersion}
          selectedApprovalActionId={
            selectedApproval && selectedApproval.runId === run.id ? selectedApproval.actionId : undefined
          }
          selectedInspectionActionId={runInspection?.ledgerActionId}
          selectedFocusStepId={runInspection?.focusStepId}
          selectedStepRecordId={runInspection?.stepRecordId}
          onSelectApprovalOption={option => {
            setSelectedApproval({ runId: run.id, actionId: option.actionId });
            setSelectedInspection({
              runId: run.id,
              ledgerActionId: option.actionId,
              ...(option.nodeId ? { focusStepId: option.nodeId } : {}),
              ...(option.stepRecordId ? { stepRecordId: option.stepRecordId } : {}),
            });
          }}
          onStepsLoaded={handleRunStepsLoaded}
          onApprovalDecided={(decision, completedActionId) => {
            clearRunApprovalSelection(run.id, completedActionId);
            setNotice(decision === 'approved' ? 'Approval submitted. The run is resuming.' : 'Approval declined.');
            refreshAll();
          }}
          onRunAgain={(nodeId, from, snapshot) => {
            opener.current = from;
            if (notice !== UNCERTAIN_REPLAY) setNotice('');
            ask({ run, nodeId, snapshot });
          }}
        />}
      </RunRow>
    );
  };

  return (
    <div className="studio-page studio-runs">
      <FilterBar choices={{
        label: "Other results", value: filter, onValueChange: status => setParam({ status, run: '' }),
        options: [{ value: '', label: 'All results' }, ...RUN_FILTERS.filter(option => option.value === 'cancelled')],
      }} label="Search runs" placeholder="Search runs" query={query} onSearch={q => setParam({ q, run: '' })}
        appliedFilters={[...(filter === 'cancelled' ? [{ id: 'cancelled', label: 'Cancelled', onRemove: () => setParam({ status: '', run: '' }) }] : [])]}
      >
        <FilterPills
          label="Result"
          value={filter}
          onChange={status => setParam({ status, run: '' })}
          options={[
            { value: '', label: 'All', ...counted('') },
            ...RUN_FILTERS.filter(option => option.value !== 'cancelled')
              .map(option => ({ ...option, ...counted(option.value) })),
          ]}
        />
        <ChoiceMenu showSelection choices={{
          label: 'Automation',
          value: flow || EVERY_AUTOMATION,
          onValueChange: value => setParam({ flow: value === EVERY_AUTOMATION ? '' : value, run: '' }),
          options: [
            { value: EVERY_AUTOMATION, label: 'All automations' },
            ...[...titles].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
          ],
        }} />
      </FilterBar>
      <p className="runs-notice" role="status" tabIndex={-1} ref={noticeRef}>
        {(missingRun || notice === UNCERTAIN_REPLAY) && <TriangleAlert aria-hidden size={16} className="text-ds-danger" />}
        {notice === 'A new run started.' ? <>
          <Check size={16} aria-hidden /><strong>{notice}</strong> <span className="studio-muted">Check the run list for its status.</span>
        </> : notice === UNCERTAIN_REPLAY ? <>
          <strong>This run may have started.</strong> <span className="studio-muted">Check the list before you run it again.</span>
        </> : notice || (missingRun ? 'The run in the link could not be opened.' : '')}
      </p>

      {resource.state !== 'error' && (
        <ReconciliationQueueBanner
          queue={reconciliationQueue}
          activeCategory={activeQueueCategory}
          onSelectCategory={setQueueCategory}
          onInspectItem={item => {
            setChosen(item.runId);
            setSelectedInspection({
              runId: item.runId,
              ...(item.ledgerActionId ? { ledgerActionId: item.ledgerActionId } : {}),
              ...(item.focusStepId ? { focusStepId: item.focusStepId } : {}),
              ...(item.stepRecordId ? { stepRecordId: item.stepRecordId } : {}),
            });
            if (
              item.category === 'approval_attention' &&
              item.detailKind === 'waiting_approval' &&
              !item.resolved &&
              item.ledgerActionId
            ) {
              setSelectedApproval({ runId: item.runId, actionId: item.ledgerActionId });
            } else {
              setSelectedApproval(prev => (prev?.runId === item.runId ? null : prev));
            }
          }}
          buildInspectHref={item =>
            item.flowSlug
              ? `/flows/${encodeURIComponent(item.flowSlug)}?tab=runs&run=${encodeURIComponent(item.runId)}${item.focusStepId ? `&node=${encodeURIComponent(item.focusStepId)}` : ''}`
              : null
          }
          onResolveItem={
            mayRunAgain && dataSource.resolveReconciliation
              ? (item, note) => resolveReconciliationItem(item, note)
              : undefined
          }
          resolvingItemId={resolvingItemId}
          onRetryDiscovery={
            supportsServerDiscovery
              ? () => {
                  setExtraReconciliationState({
                    basePage: undefined,
                    runs: [],
                    hasMore: false,
                    scanTruncated: false,
                    nextCursor: null,
                    error: null,
                  });
                  retryReconciliation();
                }
              : undefined
          }
          onLoadMore={
            reconciliationNextCursor && dataSource.listReconciliationRunsPage
              ? handleLoadMoreReconciliation
              : undefined
          }
          loadingMore={loadingMoreReconciliation}
        />
      )}

      {featured && resource.state !== 'error' && <ul className="runs-featured">{renderRun(featured)}</ul>}
      {(!featured || remaining.length > 0) && (shown || resource.state !== 'ready') && (
        <div className="runs-table">
          <div className="runs-grid runs-head" aria-hidden="true">
            <span>What ran</span>
            <span>When</span>
            <span>Result</span>
            <span aria-hidden="true" />
          </div>
          {resource.state === 'error' ? (
            <ResourceView failure="Runs could not load." value={resource} retry={refreshAll}>{() => null}</ResourceView>
          ) : !shown ? (
            <>
              <p className="studio-muted px-4 py-2 text-sm" role="status">Loading runs</p>
              <ResourceView value={resource} retry={refreshAll}>{() => null}</ResourceView>
            </>
          ) : nothingYet ? (
            <EmptyState icon={<Clock />} title="No runs yet" description="Runs appear here once an automation starts.">
              <Link className="studio-button runs-home" href="/">View automations</Link>
            </EmptyState>
          ) : remaining.length ? (
            <ul>
              {remaining.map(renderRun)}
            </ul>
          ) : (
            <EmptyState icon={<Search />} title="No runs match these filters" description="Try another word or clear the filters.">
              <Button variant="primary" onClick={() => { setQueueCategory(null); setParam({ flow: '', status: '', run: '', q: '' }); }}>
                Clear filters
              </Button>
            </EmptyState>
          )}
          {shown && !nothingYet && <p className="studio-table-foot" role="status">{query || activeQueueCategory ? `${shown.length} matches in ${said}` : said}</p>}
        </div>
      )}

      {again && <ReplayDialog run={again.run} node={again.nodeId} snapshot={again.snapshot}
        blocked={again.blocked} reason={again.reason} retrying={again.retrying}
        uncertain={again.retrying || (unconfirmed?.runId === again.run.id && unconfirmed.nodeId === again.nodeId)}
        problem={problem} busy={busy}
        returnTo={() => opener.current?.isConnected ? opener.current : noticeRef.current}
        onCancel={() => ask(undefined)} onConfirm={() => void runAgain(again)} />}
      <Dialog open={Boolean(declineTarget)} onOpenChange={open => { if (!open) setDeclineTarget(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Decline this approval?</DialogTitle>
            <DialogDescription>The waiting run will follow its rejected path or stop.</DialogDescription>
          </DialogHeader>
          <div className="studio-frame-body">
            <label className="studio-field">
              <span className="studio-field-label">Reason (optional)</span>
              <input
                aria-label="Decline reason"
                className="studio-input"
                placeholder="Order flagged for manual review"
                disabled={Boolean(approvalBusyRunId)}
                value={declineReason}
                onChange={event => setDeclineReason(event.target.value)}
              />
            </label>
          </div>
          <DialogFooter>
            <Button type="button" autoFocus disabled={Boolean(approvalBusyRunId)} onClick={() => setDeclineTarget(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={Boolean(approvalBusyRunId)}
              onClick={() => declineTarget && void decideApproval(declineTarget.run, declineTarget.actionId, 'declined', declineReason)}
            >
              {approvalBusyRunId ? 'Declining…' : 'Decline approval'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ledgerHref(actionLedgerUrl: string | undefined, actionId: string | undefined): string | null {
  return actionLedgerUrl && actionId ? buildActionLedgerUrl(actionLedgerUrl, actionId) : null;
}

function LedgerLink({ href, children, icon = true, className = 'studio-button runs-action' }: { href: string; children: ReactNode; icon?: boolean; className?: string }) {
  return (
    <a className={className} href={href} target="_blank" rel="noopener noreferrer">
      {children}
      {icon && <ExternalLink size={13} aria-hidden="true" />}
      <span className="studio-sr-only"> (opens in a new tab)</span>

    </a>
  );
}

export function RunRow({
  run,
  loadedSteps,
  title,
  now,
  open,
  linked,
  onToggle,
  actionLedgerUrl,
  approvalBusy = false,
  selectedActionId,
  pendingApprovalCount = 0,
  onApprovalDecision,
  children,
}: {
  run: StudioRun;
  loadedSteps?: readonly StudioRunStep[];
  title: string;
  now: Date;
  open: boolean;
  /** The run the address asks for. */
  linked: boolean;
  onToggle: () => void;
  actionLedgerUrl?: string;
  approvalBusy?: boolean;
  selectedActionId?: string;
  pendingApprovalCount?: number;
  onApprovalDecision?: (run: StudioRun, actionId: string, decision: 'approved' | 'declined') => void;
  children: ReactNode | ((showSubject: (order?: string) => void) => ReactNode);
}) {
  const [subject, setSubject] = useState<string>();
  const state = runState(run);
  const provenance = classifyRunProvenance(run, loadedSteps);
  const runFullySimulated = provenance.mode === 'fully_simulated';
  const runMixedProvenance = provenance.mode === 'mixed';
  const runUnknownProvenance =
    provenance.mode === 'unknown' &&
    (provenance.hasSimulatedSignal || provenance.unattestedExternalStepCount > 0);
  const runProvenanceAttr = runFullySimulated
    ? 'simulated'
    : runMixedProvenance
      ? 'mixed'
      : runUnknownProvenance
        ? 'unknown'
        : undefined;
  const pendingApprovals = collectPendingApprovals(run, loadedSteps);
  const rowActionId =
    selectedActionId && pendingApprovals.some(opt => opt.actionId === selectedActionId)
      ? selectedActionId
      : pendingApprovals.length === 1
        ? pendingApprovals[0]!.actionId
        : undefined;
  const effectivePendingCount = pendingApprovalCount > 0 ? pendingApprovalCount : pendingApprovals.length;
  const review = state.filter === 'waiting_approval' && ledgerHref(actionLedgerUrl, rowActionId);
  const ongoing = state.filter === 'running' || state.filter === 'waiting_approval';
  const openFor = ongoing && run.startedAt ? now.getTime() - Date.parse(run.startedAt) : 0;
  const howLong = run.durationMs !== undefined ? durationText(run.durationMs) : openFor > 0 ? `${durationText(openFor)} so far` : '';
  const detailId = `run-detail-${run.id}`;
  const when = run.startedAt ? whenText(run.startedAt, now) : run.dryRun ? 'This visit' : 'Not started';
  // Rows share the words on their buttons, so each says which run it means.
  const which = `${title}, ${when}`;
  const toggle = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!linked) return;
    if (state.filter !== 'failed') toggle.current?.focus({ preventScroll: true });
    toggle.current?.closest('li')?.scrollIntoView({ block: 'center' });
  }, [linked, state.filter]);

  return (
    <li
      className="runs-item"
      data-tone={(runFullySimulated || runMixedProvenance || runUnknownProvenance) && state.tone === 'ok' ? 'waiting' : state.tone}
      data-run-provenance={runProvenanceAttr}
    >
      <div className="runs-grid">
        <div className="runs-what">
          <div>
            <strong className="studio-row-name" title={title} tabIndex={0}>{title}</strong>
            {open && <span>{subject ?? (run.trigger && startsWhen(run.trigger).words)}</span>}
            {run.dryRun && <span>Test run from the editor</span>}
            {runFullySimulated && <span className="runs-note" data-tone="waiting">{SIMULATED_RUN_BANNER_LABEL}</span>}
            {runMixedProvenance && <span className="runs-note" data-tone="waiting">{MIXED_PROVENANCE_BANNER_LABEL}</span>}
            {runUnknownProvenance && <span className="runs-note" data-tone="waiting">{UNKNOWN_PROVENANCE_BANNER_LABEL}</span>}
            {!open && state.filter === 'failed' && <span className="runs-note" data-tone="failed">{stoppedBecause(run.errorSummary, run.status)}</span>}
          </div>
        </div>
        <div className="runs-when">
          <span>{when}</span>
          {howLong && <span>{howLong}</span>}
        </div>
        <div>
          {runFullySimulated && state.tone === 'ok' ? (
            <Badge tone="warn" className="studio-provenance-badge is-simulated" title={SIMULATED_RUN_BANNER_LABEL}>
              Simulated
            </Badge>
          ) : runMixedProvenance && state.tone === 'ok' ? (
            <Badge tone="warn" className="studio-provenance-badge is-mixed" title={MIXED_PROVENANCE_BANNER_LABEL}>
              Mixed provenance
            </Badge>
          ) : runUnknownProvenance && state.tone === 'ok' ? (
            <Badge tone="warn" className="studio-provenance-badge is-unknown" title={UNKNOWN_PROVENANCE_BANNER_LABEL}>
              Provenance unknown
            </Badge>
          ) : (
            <span className="runs-status-badges">
              <StatusMark tone={state.tone}>{state.word}</StatusMark>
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
            </span>
          )}
        </div>
        <div className="runs-next">
          {state.filter === 'waiting_approval' && onApprovalDecision && rowActionId && effectivePendingCount <= 1 && (
            <>
              <button
                type="button"
                className="studio-button runs-action"
                disabled={approvalBusy}
                onClick={() => onApprovalDecision(run, rowActionId, 'approved')}
              >
                Approve<span className="studio-sr-only">: {which}</span>
              </button>
              <button
                type="button"
                className="studio-button runs-action"
                disabled={approvalBusy}
                onClick={() => onApprovalDecision(run, rowActionId, 'declined')}
              >
                Decline<span className="studio-sr-only">: {which}</span>
              </button>
            </>
          )}
          {state.filter === 'waiting_approval' && effectivePendingCount > 1 && !open && (
            <Badge tone="warn">{effectivePendingCount} approvals waiting</Badge>
          )}
          {review && (
            <LedgerLink href={review} icon={false}>
              Open approval<span className="studio-sr-only">: {which}</span>
            </LedgerLink>
          )}
          <button
            ref={toggle}
            type="button"
            className={open && state.filter === 'failed' ? "studio-sr-only focus:not-sr-only" : "studio-button runs-action"}
            aria-expanded={open}
            aria-controls={open ? detailId : undefined}
            onClick={onToggle}
          >
            {open ? 'Hide details' : state.filter === 'failed' ? 'See what failed' : 'Details'}
            <span className="studio-sr-only">{' of '}{which}</span>
          </button>
        </div>
      </div>
      {open && <div id={detailId} className="runs-detail">{typeof children === 'function' ? children(setSubject) : children}</div>}
    </li>
  );
}

function RunDetail({
  showSubject,
  run,
  dataSource,
  actionLedgerUrl,
  mayRunAgain,
  stepsRefreshVersion = 0,
  selectedApprovalActionId,
  selectedInspectionActionId,
  selectedFocusStepId,
  selectedStepRecordId,
  onSelectApprovalOption,
  onStepsLoaded,
  onApprovalDecided,
  onRunAgain,
}: {
  run: StudioRun;
  dataSource: StudioDataSource;
  actionLedgerUrl?: string;
  mayRunAgain: boolean;
  stepsRefreshVersion?: number;
  selectedApprovalActionId?: string;
  selectedInspectionActionId?: string;
  selectedFocusStepId?: string;
  selectedStepRecordId?: string;
  onSelectApprovalOption?: (option: PendingApprovalOption) => void;
  showSubject: (order?: string) => void;
  onStepsLoaded?: (runId: string, steps: readonly StudioRunStep[]) => void;
  onApprovalDecided?: (decision: 'approved' | 'declined', completedActionId: string) => void;
  onRunAgain: (nodeId: string, from: HTMLElement, snapshot: Again['snapshot']) => void;
}) {
  const snapshot = useReplayVersion(dataSource, run);
  const stepName = snapshot.name;

  const [resource, retry] = useResource(useCallback(() => dataSource.getRunSteps(run.id), [dataSource, run.id]));
  const retryRef = useRef(retry);
  useEffect(() => {
    retryRef.current = retry;
  });
  const lastRefreshVersion = useRef(stepsRefreshVersion);
  useEffect(() => {
    if (lastRefreshVersion.current === stepsRefreshVersion) return;
    lastRefreshVersion.current = stepsRefreshVersion;
    retryRef.current();
  }, [stepsRefreshVersion]);
  useEffect(() => {
    showSubject(resource.state === 'ready' ? recordedOrder(resource.data) : undefined);
    if (resource.state === 'ready') onStepsLoaded?.(run.id, resource.data);
    return () => showSubject(undefined);
  }, [resource, showSubject, onStepsLoaded, run.id]);
  const state = runState(run);
  const openFlow = run.flowSlug && <Link className={resource.state !== 'error' && state.filter === 'failed' ? "runs-flow-link" : "studio-button runs-action"} href={`/flows/${encodeURIComponent(run.flowSlug)}`}>Open automation</Link>;

  return (
    <>
    <ResourceView failure="Step details could not load." value={resource} retry={retry}>
      {rows => {
        const steps: StudioRunStep[] = [
          ...new Map(
            rows.map(step => [
              step.actionId ? `${step.nodeId}::${step.actionId}` : step.nodeId,
              step,
            ]),
          ).values(),
        ];
        const stoppedAt = state.filter === 'failed' ? steps.findLastIndex(step => step.status === 'failed' || step.status === 'timed_out') : -1;
        const stopped = steps[stoppedAt];

        const pendingApprovals = collectPendingApprovals(run, rows);
        const activePendingApproval: PendingApprovalOption | undefined =
          (selectedApprovalActionId
            ? pendingApprovals.find(opt => opt.actionId === selectedApprovalActionId)
            : undefined) ??
          pendingApprovals.find(opt => opt.actionId === run.pendingActionId) ??
          pendingApprovals[0];

        const actionableApprovalId = activePendingApproval?.actionId;
        const inspectionLedgerActionId =
          selectedInspectionActionId ??
          actionableApprovalId ??
          stopped?.actionId ??
          steps.findLast(step => step.actionId)?.actionId;
        const activeApprovalStepLabel = activePendingApproval?.nodeId
          ? stepName(activePendingApproval.nodeId)
          : null;
        const activeApprovalTargetLabel = activePendingApproval
          ? [activeApprovalStepLabel, activePendingApproval.targetLabel].filter(Boolean).join(' · ') ||
            activePendingApproval.actionId
          : undefined;
        const inspectionLedgerHref = ledgerHref(actionLedgerUrl, inspectionLedgerActionId);
        const code = run.errorSummary ?? stopped?.error;
        const input = (
          steps.some(step => step.input !== undefined) && (
              <Disclosure className="runs-developers" summary="Input">
                {steps.map((step, index) => step.input !== undefined && <div key={index}>
                  <strong>{index + 1}. {stepName(step.nodeId)}</strong>
                  <ResultView value={step.input} raw={false} />
                </div>)}
              </Disclosure>
          )
        );
        const restartable = stopped && !run.dryRun && !run.isEmbeddedChild && run.trigger?.type !== 'subflow';

        const inlineApproval =
          state.filter === 'waiting_approval' &&
          mayRunAgain &&
          Boolean(dataSource.submitApproval) &&
          Boolean(actionableApprovalId);
        const inspectingDifferentAction = Boolean(
          selectedInspectionActionId && actionableApprovalId && selectedInspectionActionId !== actionableApprovalId,
        );
        const resolvedEvidence =
          run.reconciliationResolution ??
          (run.reconciliationSummary?.resolved
            ? {
                resolvedAt: run.reconciliationSummary.resolvedAt ?? '',
                resolvedBy: run.reconciliationSummary.resolvedBy ?? 'operator',
                note: run.reconciliationSummary.resolutionNote ?? null,
              }
            : null);
        const provenance = classifyRunProvenance(run, rows, snapshot.version?.definition ?? null);
        const runFullySimulated = provenance.mode === 'fully_simulated';
        const runMixedProvenance = provenance.mode === 'mixed';
        const runUnknownProvenance =
          provenance.mode === 'unknown' &&
          (provenance.hasSimulatedSignal || provenance.unattestedExternalStepCount > 0);
        return (
          <>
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
            {(state.filter === 'failed' || inspectionLedgerHref || inlineApproval) && <div className="runs-overview">
            {state.filter === 'failed' && (
              <div className="runs-stopped">
                <TriangleAlert size={18} aria-hidden="true" />
                <div>
                  <strong>{stopped ? `Stopped at step ${stoppedAt + 1}, ${stepName(stopped.nodeId)}` : 'This run stopped'}</strong>
                  <p className="studio-muted">{stoppedBecause(code, run.status)}</p>
                </div>
              </div>
            )}
            <div className="runs-buttons">
              {restartable && mayRunAgain && (
                <Button className="runs-action" disabled={snapshot.loading} onClick={event => onRunAgain(stopped.nodeId, event.currentTarget, snapshot)}>
                  Run again from step {stoppedAt + 1}
                </Button>
              )}
              {inlineApproval && actionableApprovalId && (
                <div
                  className="runs-approval-targeting"
                  data-selected-approval-action={actionableApprovalId}
                >
                  {pendingApprovals.length > 1 && (
                    <div
                      className="studio-toolbar-group"
                      role="group"
                      aria-label="Pending approvals"
                      data-approval-picker="true"
                    >
                      {pendingApprovals.map(opt => {
                        const isSelected = opt.actionId === actionableApprovalId;
                        const optStepLabel = opt.nodeId ? stepName(opt.nodeId) : 'Approval';
                        const optLabel = opt.targetLabel
                          ? `${optStepLabel} · ${opt.targetLabel}`
                          : optStepLabel;
                        return (
                          <button
                            key={opt.actionId}
                            type="button"
                            className={`studio-button${isSelected ? ' is-active' : ''}`}
                            aria-pressed={isSelected}
                            data-approval-option={opt.actionId}
                            onClick={() => onSelectApprovalOption?.(opt)}
                          >
                            <span>{optLabel}</span>{' '}
                            <code className="mono">{opt.actionId}</code>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {(pendingApprovals.length > 1 || Boolean(selectedApprovalActionId) || inspectingDifferentAction) && (
                    <p className="studio-muted" data-approval-target-summary="true">
                      Targeted approval: <strong>{activeApprovalTargetLabel ?? actionableApprovalId}</strong>{' '}
                      <code className="mono">({actionableApprovalId})</code>
                    </p>
                  )}
                  <InlineApprovalControls
                    key={actionableApprovalId}
                    runId={run.id}
                    actionId={actionableApprovalId}
                    targetLabel={activeApprovalTargetLabel}
                    dataSource={dataSource}
                    onDecided={(decision, completedActionId) => onApprovalDecided?.(decision, completedActionId)}
                  />
                </div>
              )}
              {inspectionLedgerHref && (
                <LedgerLink href={inspectionLedgerHref}>
                  {inspectingDifferentAction ? (
                    <>
                      Open in Action Ledger <code className="mono">({inspectionLedgerActionId})</code>
                    </>
                  ) : (
                    'Open in Action Ledger'
                  )}
                </LedgerLink>
              )}
            </div>
            </div>}
            {restartable && !mayRunAgain && <p className="studio-muted">An owner or admin can run this again.</p>}

            <div className="runs-facts">
              <span>Started {run.startedAt ? whenText(run.startedAt) : 'Not known'}</span>
              <span>Duration {run.durationMs !== undefined ? durationText(run.durationMs) : 'Not known'}</span>
              {run.dryRun && run.executedExternalWrites === 0 && <span>No external writes performed</span>}
              {resolvedEvidence && (
                <span data-reconciliation-resolved="true">
                  Reconciled by {resolvedEvidence.resolvedBy}
                  {resolvedEvidence.resolvedAt ? ` (${whenText(resolvedEvidence.resolvedAt)})` : ''}
                  {resolvedEvidence.note ? ` — ${resolvedEvidence.note}` : ''}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="runs-steps-title">Steps in this run</h3>
              {!stopped && openFlow}
            </div>
            {steps.length ? (
              <ol className={state.filter === 'failed' ? "runs-steps" : "runs-plain-steps"}>
                {steps.map((step, index) => {
                  const definition = snapshot.version?.definition;
                  const trigger = definition?.trigger.id === step.nodeId;
                  const node = trigger ? definition.trigger : definition?.nodes.find(entry => entry.id === step.nodeId);
                  const receipt = step.receiptId ? ledgerHref(actionLedgerUrl, step.actionId) : null;
                  const dryRunProvenance =
                    run.dryRun && (step.status === 'succeeded' || step.status === 'skipped')
                      ? classifyDryRunStepProvenance(step, run)
                      : null;
                  const recordedSimulated = !run.dryRun && isStepSimulated(step);
                  const stepProvenanceAttr = dryRunProvenance?.kind ?? (recordedSimulated ? 'simulated' : undefined);
                  const operationReceipt = extractOperationReceipt(step, {
                    run,
                    node,
                    versionNumber: snapshot.version?.version,
                  });
                  const stepKey = step.id ?? (step.actionId ? `${step.nodeId}:${step.actionId}` : step.nodeId);
                  const isFocusedStep = Boolean(
                    (selectedStepRecordId && step.id === selectedStepRecordId) ||
                      (selectedInspectionActionId && step.actionId === selectedInspectionActionId) ||
                      (!selectedStepRecordId &&
                        !selectedInspectionActionId &&
                        selectedFocusStepId &&
                        step.nodeId === selectedFocusStepId) ||
                      (!selectedStepRecordId &&
                        !selectedInspectionActionId &&
                        !selectedFocusStepId &&
                        actionableApprovalId &&
                        step.actionId === actionableApprovalId &&
                        step.status === 'waiting_approval'),
                  );
                  const stepTargetLabel =
                    step.status === 'waiting_approval' ? extractApprovalTargetLabel(step) : null;
                  return (
                    <li
                      key={stepKey}
                      data-status={step.status}
                      data-provenance={stepProvenanceAttr}
                      data-focused-step={isFocusedStep ? 'true' : undefined}
                      data-step-action-id={step.actionId}
                    >
                      <span>{index + 1}</span>
                      {stopped && (node ? <span className="studio-small-icon"><StepIcon visual={classifyFlowStep(trigger ? 'trigger' : 'node', node, false)} nodeType={node.type} /></span> : <Clock size={16} />)}
                      <div>
                        <span>
                          {typeof node?.title === 'string' ? node.title : stepName(step.nodeId)}
                          {stepTargetLabel ? ` · ${stepTargetLabel}` : ''}
                          {pendingApprovals.length > 1 && step.actionId ? ` (${step.actionId})` : ''}
                        </span>
                        <span className="runs-step-result">
                          {dryRunProvenance ? (
                            <Badge
                              tone={dryRunProvenance.tone}
                              className={`studio-provenance-badge is-${dryRunProvenance.kind}`}
                              title={dryRunProvenance.description}
                            >
                              {dryRunProvenance.label}
                            </Badge>
                          ) : recordedSimulated ? (
                            step.status === 'failed' || step.status === 'timed_out' ? (
                              <span className="runs-status-badges">
                                <span>
                                  {stepState(step.status)}
                                  {step.attempt && step.attempt > 1 ? ` after ${step.attempt} tries` : ''}
                                </span>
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
                            <>
                              {stepState(step.status)}
                              {step.attempt && step.attempt > 1 ? ` after ${step.attempt} tries` : ''}
                            </>
                          )}
                        </span>
                        {recordedSimulated && (
                          <p className="studio-muted">
                            Connector returned demo fixture data (<code>_meta.simulated: true</code>) — no live external write was performed.
                          </p>
                        )}
                        {operationReceipt && (
                          <div
                            className="studio-operation-receipt"
                            data-operation-receipt={operationReceipt.mode}
                            aria-label="Operation Receipt"
                          >
                            <div className="studio-operation-receipt-head">
                              <span className="studio-field-label">Operation Receipt</span>
                              <Badge tone="ok" className="studio-provenance-badge is-live">
                                Live
                              </Badge>
                              {operationReceipt.version && (
                                <span className="studio-operation-receipt-version mono">
                                  {operationReceipt.version}
                                </span>
                              )}
                            </div>
                            {operationReceipt.identifiers.length > 0 && (
                              <dl className="studio-operation-receipt-list">
                                {operationReceipt.identifiers.map(item => (
                                  <div key={`${item.key}:${item.value}`} className="studio-operation-receipt-item">
                                    <dt>{item.label}</dt>
                                    <dd className="mono">{item.value}</dd>
                                  </div>
                                ))}
                              </dl>
                            )}
                          </div>
                        )}
                        {step.outputCleared && <p>Output removed.</p>}
                        {step.outputTruncated && <p>Only part of the output is available.</p>}
                        {step !== stopped && (step.status === 'failed' || step.status === 'timed_out') && (
                          <p>{stoppedBecause(step.error ?? (step.status === 'timed_out' ? 'TIMEOUT' : undefined))}</p>
                        )}
                      </div>
                      <div className="runs-step-side">
                        {receipt && <LedgerLink href={receipt} className="runs-receipt">Receipt</LedgerLink>}
                        {stopped && step.durationMs !== undefined && <span>{durationText(step.durationMs)}</span>}
                      </div>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <p className="studio-muted">No steps were recorded for this run.</p>
            )}

            <div className="runs-buttons">
              {stopped && openFlow}
              {run.flowSlug && (
                <Link className="studio-button runs-action" href={`/flows/${encodeURIComponent(run.flowSlug)}?tab=runs&run=${encodeURIComponent(run.id)}`}>
                  Open run trace
                </Link>
              )}
            </div>
            {stopped && input}
            <Disclosure className="runs-developers" summary="For developers">
            {!stopped && input}
            {steps.some(step => step.input !== undefined || step.output !== undefined) && (
              <Disclosure summary="Step data">
                <pre>{JSON.stringify(steps.map(({ nodeId, input, output }) => ({ nodeId, input, output })), null, 2)}</pre>
              </Disclosure>
            )}
            {steps.some(step => step.output !== undefined) && <Disclosure summary="Output">
              {steps.filter(step => step.output !== undefined).map(step => <div key={step.id ?? (step.actionId ? `${step.nodeId}:${step.actionId}` : step.nodeId)}>
                <span>{stepName(step.nodeId)}</span><ResultView value={step.output} raw={false} />
              </div>)}
            </Disclosure>}
              <dl>
                {[
                  ['Run ID', run.id],
                  ['Version ID', run.flowVersionId],
                  ['Step ID', stopped?.nodeId],
                  ['Action ID', inspectionLedgerActionId],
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
            </Disclosure>
          </>
        );
      }}
    </ResourceView>
    {resource.state === 'error' && <div className="mt-3 grid w-full">{openFlow}</div>}
    </>
  );
}
