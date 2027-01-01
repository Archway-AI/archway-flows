import { recordedOrder } from './display-values';
import { isRunSimulated, isStepSimulated } from './run-provenance';
import { runState, stepName, stoppedBecause } from './run-words';
import type { StudioFlow, StudioNode, StudioRun, StudioRunStep } from './types';

export type ReconciliationCategory =
  | 'capture_reconciliation'
  | 'truncated_fulfillment'
  | 'approval_attention'
  | 'routed_notification_failure'
  | 'simulated_demo_run'
  | 'failed_run';

export type ReconciliationSeverity = 'critical' | 'attention' | 'info';

export interface ReconciliationItem {
  readonly id: string;
  readonly runId: string;
  readonly flowSlug: string;
  readonly flowTitle: string;
  readonly category: ReconciliationCategory;
  readonly categoryLabel: string;
  readonly severity: ReconciliationSeverity;
  readonly priority: number;
  readonly title: string;
  readonly reason: string;
  readonly recoveryNextStep: string;
  readonly focusStepId?: string;
  readonly startedAt?: string;
  readonly orderLabel?: string;
}

export interface ReconciliationCategorySummary {
  readonly category: ReconciliationCategory;
  readonly label: string;
  readonly chipLabel: string;
  readonly severity: ReconciliationSeverity;
  readonly priority: number;
  readonly count: number;
  readonly runIds: readonly string[];
}

export interface ReconciliationQueueSummary {
  readonly items: readonly ReconciliationItem[];
  readonly totalItems: number;
  readonly affectedRunIds: readonly string[];
  readonly byCategory: readonly ReconciliationCategorySummary[];
  readonly activeCategories: readonly ReconciliationCategorySummary[];
  readonly counts: Readonly<Record<ReconciliationCategory, number>>;
  readonly criticalCount: number;
  readonly attentionCount: number;
  readonly infoCount: number;
  readonly isHealthy: boolean;
}

export interface ReconciliationScanInput {
  readonly runs: readonly StudioRun[];
  readonly stepsByRunId?:
    | ReadonlyMap<string, readonly StudioRunStep[]>
    | Readonly<Record<string, readonly StudioRunStep[]>>;
  readonly definitionsByRunId?:
    | ReadonlyMap<string, StudioFlow>
    | Readonly<Record<string, StudioFlow>>;
  readonly flowTitles?: ReadonlyMap<string, string>;
}

interface CategorySpec {
  readonly category: ReconciliationCategory;
  readonly label: string;
  readonly chipLabel: string;
  readonly severity: ReconciliationSeverity;
  readonly priority: number;
}

export const RECONCILIATION_CATEGORY_SPECS: readonly CategorySpec[] = [
  {
    category: 'capture_reconciliation',
    label: 'Payment capture reconciliation',
    chipLabel: 'Needs reconciliation',
    severity: 'critical',
    priority: 1,
  },
  {
    category: 'truncated_fulfillment',
    label: 'Truncated or unrouted fulfillment',
    chipLabel: 'Manual routing review',
    severity: 'critical',
    priority: 2,
  },
  {
    category: 'approval_attention',
    label: 'Approval attention',
    chipLabel: 'Waiting approval',
    severity: 'attention',
    priority: 3,
  },
  {
    category: 'routed_notification_failure',
    label: 'Routed notification or tag failure',
    chipLabel: 'Routed failure',
    severity: 'attention',
    priority: 4,
  },
  {
    category: 'simulated_demo_run',
    label: 'Simulated demo run',
    chipLabel: 'Simulated',
    severity: 'info',
    priority: 5,
  },
  {
    category: 'failed_run',
    label: 'Failed run',
    chipLabel: 'Failed runs',
    severity: 'critical',
    priority: 6,
  },
] as const;

const SPEC_BY_CATEGORY = new Map<ReconciliationCategory, CategorySpec>(
  RECONCILIATION_CATEGORY_SPECS.map(spec => [spec.category, spec]),
);

const SEVERITY_RANK: Readonly<Record<ReconciliationSeverity, number>> = {
  critical: 0,
  attention: 1,
  info: 2,
};

const UNCERTAIN_FAILURE_CODES = new Set([
  'LEDGER_COMPLETION_UNCONFIRMED',
  'GOVERNED_OUTCOME_UNKNOWN',
  'ACTION_MISMATCH',
  'DUPLICATE_IDEMPOTENCY_KEY',
  'IDEMPOTENCY_WINDOW_EXCEEDED',
  'uncertain_start',
  'uncertain_in_flight',
  'uncertain_reclaim',
]);

const PAYMENT_CAPTURE_PENDING_TAG = 'payment-capture-pending-reconciliation';
const HIGH_VALUE_MANUAL_REVIEW_TAG = 'high-value-routing-manual-review';
const DECLINED_FALLBACK_TAGS = new Set(['hold-not-approved', 'capture-review-declined']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectContainers(value: unknown): Record<string, unknown>[] {
  if (!isRecord(value)) return [];
  const list: Record<string, unknown>[] = [value];
  for (const key of ['body', 'data', 'result', 'args', 'receipt'] as const) {
    const nested = value[key];
    if (isRecord(nested)) list.push(nested);
  }
  return list;
}

function containsTag(value: unknown, tag: string): boolean {
  for (const container of collectContainers(value)) {
    if (container.tag === tag) return true;
    if (typeof container.tags === 'string') {
      const split = container.tags.split(',').map(part => part.trim());
      if (split.includes(tag)) return true;
    }
    if (Array.isArray(container.tags) && container.tags.includes(tag)) return true;
    if (typeof container.added_tag === 'string' && container.added_tag === tag) return true;
    if (typeof container.text === 'string' && container.text.includes(tag)) return true;
  }
  return false;
}

function lookupMapOrRecord<T>(
  source: ReadonlyMap<string, T> | Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined {
  if (!source) return undefined;
  if (source instanceof Map) return source.get(key);
  return Object.hasOwn(source, key) ? (source as Record<string, T>)[key] : undefined;
}

function collectDefinitionNodes(definition: StudioFlow | undefined): {
  readonly nodesById: Map<string, StudioNode>;
  readonly errorTargetsByFrom: Map<string, Set<string>>;
} {
  const nodesById = new Map<string, StudioNode>();
  const errorTargetsByFrom = new Map<string, Set<string>>();
  if (!definition) return { nodesById, errorTargetsByFrom };

  const addNode = (node: StudioNode) => {
    nodesById.set(node.id, node);
    const body = isRecord(node.body) ? node.body : null;
    if (body) {
      if (Array.isArray(body.nodes)) {
        for (const child of body.nodes as StudioNode[]) addNode(child);
      }
      if (Array.isArray(body.edges)) {
        for (const edge of body.edges as Array<{ from?: string; port?: string; to?: string }>) {
          if (edge?.from && edge.port === 'error' && edge.to) {
            const set = errorTargetsByFrom.get(edge.from) ?? new Set<string>();
            set.add(edge.to);
            errorTargetsByFrom.set(edge.from, set);
          }
        }
      }
    }
  };

  if (definition.trigger?.id) nodesById.set(definition.trigger.id, definition.trigger);
  for (const node of definition.nodes ?? []) addNode(node);
  for (const edge of definition.edges ?? []) {
    if (edge.port === 'error') {
      const set = errorTargetsByFrom.get(edge.from) ?? new Set<string>();
      set.add(edge.to);
      errorTargetsByFrom.set(edge.from, set);
    }
  }

  return { nodesById, errorTargetsByFrom };
}

function hasOnErrorRoute(node: StudioNode | undefined): boolean {
  if (!node) return false;
  if (node.onError === 'route') return true;
  return isRecord(node.onError) && node.onError.strategy === 'route';
}

function isCaptureStep(step: StudioRunStep): boolean {
  const name = `${step.nodeId} ${step.toolName ?? ''}`.toLowerCase();
  return name.includes('capture');
}

function detectCaptureReconciliation(
  run: StudioRun,
  steps: readonly StudioRunStep[],
): { readonly reason: string; readonly recoveryNextStep: string; readonly focusStepId?: string } | null {
  for (const step of steps) {
    for (const container of collectContainers(step.output)) {
      if (container.status === 'reconciliation_required') {
        const amount = typeof container.amount === 'string' || typeof container.amount === 'number'
          ? String(container.amount)
          : undefined;
        const currency = typeof container.currency === 'string' ? container.currency : undefined;
        const amountNote = amount ? ` (${amount}${currency ? ` ${currency}` : ''})` : '';
        return {
          focusStepId: step.nodeId,
          reason: `Payment capture at ${stepName(step.nodeId)} returned reconciliation_required${amountNote} with captured=false.`,
          recoveryNextStep:
            'Verify recorded capture amount in Shopify Admin before any manual capture; do not auto-retry.',
        };
      }
      const pendingCapture =
        (container.captured === false && container.pending === true) ||
        (container.status === 'pending' && container.captured === false) ||
        (isCaptureStep(step) && container.status === 'pending' && container.captured !== true);
      if (pendingCapture) {
        return {
          focusStepId: step.nodeId,
          reason: `Payment capture at ${stepName(step.nodeId)} is still pending settlement.`,
          recoveryNextStep:
            'Confirm payment settlement in Shopify Admin before any manual capture; do not auto-retry while pending.',
        };
      }
    }
  }

  const taggedStep = steps.find(
    step =>
      containsTag(step.input, PAYMENT_CAPTURE_PENDING_TAG) ||
      containsTag(step.output, PAYMENT_CAPTURE_PENDING_TAG),
  );
  if (taggedStep) {
    return {
      focusStepId: taggedStep.nodeId,
      reason: `Order was tagged ${PAYMENT_CAPTURE_PENDING_TAG} during ${stepName(taggedStep.nodeId)}.`,
      recoveryNextStep:
        'Verify recorded capture amount in Shopify Admin before any manual capture; do not auto-retry.',
    };
  }

  if (
    run.errorSummary &&
    (run.errorSummary.includes('reconciliation_required') ||
      run.errorSummary.includes(PAYMENT_CAPTURE_PENDING_TAG))
  ) {
    return {
      reason: `Run reported payment capture reconciliation (${run.errorSummary}).`,
      recoveryNextStep:
        'Verify recorded capture amount in Shopify Admin before any manual capture; do not auto-retry.',
    };
  }

  return null;
}

function detectTruncatedFulfillment(
  run: StudioRun,
  steps: readonly StudioRunStep[],
): { readonly reason: string; readonly recoveryNextStep: string; readonly focusStepId?: string } | null {
  for (const step of steps) {
    for (const container of collectContainers(step.output)) {
      if (
        container.fulfillment_orders_truncated === true ||
        container.fulfillmentOrdersTruncated === true ||
        (container.truncated === true && step.nodeId.toLowerCase().includes('fulfillment'))
      ) {
        return {
          focusStepId: step.nodeId,
          reason: `${stepName(step.nodeId)} reported truncated fulfillment orders (fulfillment_orders_truncated=true).`,
          recoveryNextStep:
            'Inspect all fulfillment orders for this order in Shopify Admin and manually hold or route any remaining fulfillment orders beyond the pagination cap.',
        };
      }
    }
  }

  const taggedStep = steps.find(
    step =>
      containsTag(step.input, HIGH_VALUE_MANUAL_REVIEW_TAG) ||
      containsTag(step.output, HIGH_VALUE_MANUAL_REVIEW_TAG),
  );
  if (taggedStep) {
    return {
      focusStepId: taggedStep.nodeId,
      reason: `Order was tagged ${HIGH_VALUE_MANUAL_REVIEW_TAG} during ${stepName(taggedStep.nodeId)}.`,
      recoveryNextStep:
        'Review fulfillment routing in Shopify Admin for this high-value order and apply any required fulfillment holds manually.',
    };
  }

  if (
    run.errorSummary &&
    (run.errorSummary.includes('fulfillment_orders_truncated') ||
      run.errorSummary.includes(HIGH_VALUE_MANUAL_REVIEW_TAG))
  ) {
    return {
      reason: `Order requires manual fulfillment routing review (${run.errorSummary}).`,
      recoveryNextStep:
        'Inspect fulfillment orders in Shopify Admin and complete any missing holds manually.',
    };
  }

  return null;
}

function detectApprovalAttention(
  run: StudioRun,
  steps: readonly StudioRunStep[],
): { readonly reason: string; readonly recoveryNextStep: string; readonly focusStepId?: string } | null {
  const waitingStep = steps.findLast(step => step.status === 'waiting_approval');
  if (runState(run).filter === 'waiting_approval' || waitingStep) {
    const focusStepId =
      waitingStep?.nodeId ??
      (run.pendingActionId
        ? steps.findLast(step => step.actionId === run.pendingActionId)?.nodeId
        : undefined);
    return {
      ...(focusStepId ? { focusStepId } : {}),
      reason: focusStepId
        ? `Paused at ${stepName(focusStepId)} waiting for human approval.`
        : 'Paused waiting for human approval before executing a governed action.',
      recoveryNextStep:
        'Review the approval request details and approve or decline it in Studio or Action Ledger before it expires.',
    };
  }

  for (let idx = steps.length - 1; idx >= 0; idx -= 1) {
    const step = steps[idx]!;
    const output = isRecord(step.output) ? step.output : null;
    const rawDecision =
      typeof output?.decision === 'string' ? output.decision.toLowerCase() : '';
    const isApprovalLike =
      step.type === 'approval' ||
      Boolean(step.actionId) ||
      (output !== null && isRecord(output.warrant));

    if (step.status === 'expired' || (isApprovalLike && rawDecision === 'expired')) {
      return {
        focusStepId: step.nodeId,
        reason: `Approval at ${stepName(step.nodeId)} expired without a decision.`,
        recoveryNextStep:
          'Verify the current order state in your commerce admin, then re-run or complete the action manually if still needed.',
      };
    }

    if (isApprovalLike && (rawDecision === 'rejected' || rawDecision === 'declined')) {
      return {
        focusStepId: step.nodeId,
        reason: `Approval at ${stepName(step.nodeId)} was declined.`,
        recoveryNextStep:
          'Confirm that declined-path follow-up actions completed and review whether manual merchant intervention is needed.',
      };
    }
  }

  const declinedTagStep = steps.find(step =>
    [...DECLINED_FALLBACK_TAGS].some(
      tag => containsTag(step.input, tag) || containsTag(step.output, tag),
    ),
  );
  if (declinedTagStep) {
    return {
      focusStepId: declinedTagStep.nodeId,
      reason: `Approval was declined and fallback step ${stepName(declinedTagStep.nodeId)} ran.`,
      recoveryNextStep:
        'Verify the declined order in Shopify Admin and confirm whether follow-up merchant review is required.',
    };
  }

  return null;
}

function detectRoutedNotificationFailure(
  run: StudioRun,
  steps: readonly StudioRunStep[],
  definition?: StudioFlow,
): { readonly reason: string; readonly recoveryNextStep: string; readonly focusStepId: string } | null {
  if (steps.length === 0) return null;
  const { nodesById, errorTargetsByFrom } = collectDefinitionNodes(definition);
  const executedNodeIds = new Set(steps.map(step => step.nodeId));
  const runFailed = runState(run).filter === 'failed';
  const terminalFailedIndex = runFailed
    ? steps.findLastIndex(step => step.status === 'failed' || step.status === 'timed_out')
    : -1;

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (step.status !== 'failed' && step.status !== 'timed_out') continue;
    // If this step was retried on a later attempt of the same node, it is a retry, not an onError route.
    if (steps.slice(index + 1).some(later => later.nodeId === step.nodeId)) continue;
    // If this is the terminal failure that stopped a failed run, classify under failed_run instead.
    if (runFailed && index === terminalFailedIndex) continue;

    const node = nodesById.get(step.nodeId);
    const errorTargets = errorTargetsByFrom.get(step.nodeId);
    const routedToExecutedTarget = Boolean(
      errorTargets && [...errorTargets].some(target => executedNodeIds.has(target)),
    );
    const nextDifferentStep = steps.slice(index + 1).find(later => later.nodeId !== step.nodeId);
    const output = isRecord(step.output) ? step.output : null;
    const explicitlyRouted = output?.errorRouted === true || output?.routed === true;
    const continuedAfterError =
      routedToExecutedTarget ||
      explicitlyRouted ||
      Boolean(nextDifferentStep) ||
      (!runFailed && hasOnErrorRoute(node)) ||
      run.status === 'succeeded';

    if (!continuedAfterError) continue;

    const stepLabel = typeof node?.title === 'string' && node.title.trim() ? node.title.trim() : stepName(step.nodeId);
    const errorReason = step.error ? ` ${stoppedBecause(step.error, step.status)}` : '';
    return {
      focusStepId: step.nodeId,
      reason: `${stepLabel} failed and routed via onError while the primary workflow continued.${errorReason}`,
      recoveryNextStep:
        'Verify the primary workflow action succeeded, then send the missed notification or apply the skipped order tag manually once the downstream service recovers.',
    };
  }

  return null;
}

function detectFailedRun(
  run: StudioRun,
  steps: readonly StudioRunStep[],
): { readonly reason: string; readonly recoveryNextStep: string; readonly focusStepId?: string } | null {
  if (run.dryRun) return null;
  if (runState(run).filter !== 'failed') return null;

  const failedStep = steps.findLast(step => step.status === 'failed' || step.status === 'timed_out');
  const code = failedStep?.error ?? run.errorSummary;
  const stopReason = stoppedBecause(code, run.status);
  const uncertain = Boolean(code && UNCERTAIN_FAILURE_CODES.has(code));

  const reason = failedStep
    ? `Stopped at ${stepName(failedStep.nodeId)}. ${stopReason}`
    : stopReason;

  const recoveryNextStep = uncertain
    ? 'External action outcome is unconfirmed. Verify external systems before replaying; replay stays on this run’s pinned version and asks confirmation before repeating non-idempotent writes.'
    : 'Inspect the failed step and confirm whether any prior write completed before replaying. Replay runs on this run’s pinned version and blocks non-idempotent steps until explicitly confirmed.';

  return {
    ...(failedStep ? { focusStepId: failedStep.nodeId } : {}),
    reason,
    recoveryNextStep,
  };
}

function detectSimulatedDemoRun(
  run: StudioRun,
  steps: readonly StudioRunStep[],
): { readonly reason: string; readonly recoveryNextStep: string; readonly focusStepId?: string } | null {
  if (!isRunSimulated(run, steps)) return null;
  const simulatedStep = steps.find(isStepSimulated);
  return {
    ...(simulatedStep ? { focusStepId: simulatedStep.nodeId } : {}),
    reason: simulatedStep
      ? `${stepName(simulatedStep.nodeId)} returned simulated demo fixture data (_meta.simulated=true); no live external write occurred.`
      : 'One or more steps ran in demo mode (has_simulated_steps=true); no live external write occurred.',
    recoveryNextStep:
      'Connect live credentials for this integration and re-run if a real external write is required.',
  };
}

function sortItems(a: ReconciliationItem, b: ReconciliationItem): number {
  const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
  if (sevDiff !== 0) return sevDiff;
  const prioDiff = a.priority - b.priority;
  if (prioDiff !== 0) return prioDiff;
  const timeA = a.startedAt ? Date.parse(a.startedAt) : 0;
  const timeB = b.startedAt ? Date.parse(b.startedAt) : 0;
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeB - timeA;
  }
  return a.id.localeCompare(b.id);
}

function extractOrderLabel(steps: readonly StudioRunStep[]): string | undefined {
  const fromInput = recordedOrder(steps);
  if (fromInput) return fromInput;
  const orders = new Set<string>();
  for (const step of steps) {
    for (const container of collectContainers(step.output)) {
      const raw = container.order_number ?? container.orderNumber;
      if (typeof raw !== 'string' && typeof raw !== 'number') continue;
      const label = String(raw).trim().replace(/^#/, '');
      if (label) orders.add(label);
    }
  }
  return orders.size === 1 ? `Order #${[...orders][0]}` : undefined;
}

export function buildReconciliationQueue(
  input: ReconciliationScanInput,
): ReconciliationQueueSummary {
  const items: ReconciliationItem[] = [];
  const runIdsByCategory = new Map<ReconciliationCategory, string[]>(
    RECONCILIATION_CATEGORY_SPECS.map(spec => [spec.category, []]),
  );
  const affectedRunSet = new Set<string>();

  for (const run of input.runs) {
    const steps = lookupMapOrRecord(input.stepsByRunId, run.id) ?? run.steps ?? [];
    const definition = lookupMapOrRecord(input.definitionsByRunId, run.id);
    const flowTitle =
      run.flowTitle ??
      input.flowTitles?.get(run.flowSlug) ??
      stepName(run.flowSlug || run.id);
    const orderLabel = extractOrderLabel(steps);

    const addItem = (
      category: ReconciliationCategory,
      match: { readonly reason: string; readonly recoveryNextStep: string; readonly focusStepId?: string } | null,
    ) => {
      if (!match) return;
      const spec = SPEC_BY_CATEGORY.get(category)!;
      const list = runIdsByCategory.get(category)!;
      if (!list.includes(run.id)) list.push(run.id);
      affectedRunSet.add(run.id);
      items.push({
        id: `${run.id}:${category}`,
        runId: run.id,
        flowSlug: run.flowSlug,
        flowTitle,
        category,
        categoryLabel: spec.label,
        severity: spec.severity,
        priority: spec.priority,
        title: orderLabel ? `${flowTitle} · ${orderLabel}` : flowTitle,
        reason: match.reason,
        recoveryNextStep: match.recoveryNextStep,
        ...(match.focusStepId ? { focusStepId: match.focusStepId } : {}),
        ...(run.startedAt ? { startedAt: run.startedAt } : {}),
        ...(orderLabel ? { orderLabel } : {}),
      });
    };

    if (!run.dryRun) {
      addItem('capture_reconciliation', detectCaptureReconciliation(run, steps));
      addItem('truncated_fulfillment', detectTruncatedFulfillment(run, steps));
      addItem('approval_attention', detectApprovalAttention(run, steps));
      addItem('routed_notification_failure', detectRoutedNotificationFailure(run, steps, definition));
      addItem('simulated_demo_run', detectSimulatedDemoRun(run, steps));
      addItem('failed_run', detectFailedRun(run, steps));
    }
  }

  items.sort(sortItems);

  const byCategory: ReconciliationCategorySummary[] = RECONCILIATION_CATEGORY_SPECS.map(spec => {
    const runIds = runIdsByCategory.get(spec.category) ?? [];
    return {
      category: spec.category,
      label: spec.label,
      chipLabel: spec.chipLabel,
      severity: spec.severity,
      priority: spec.priority,
      count: runIds.length,
      runIds,
    };
  });

  const activeCategories = byCategory.filter(entry => entry.count > 0);
  const counts: Record<ReconciliationCategory, number> = {
    capture_reconciliation: runIdsByCategory.get('capture_reconciliation')!.length,
    truncated_fulfillment: runIdsByCategory.get('truncated_fulfillment')!.length,
    approval_attention: runIdsByCategory.get('approval_attention')!.length,
    routed_notification_failure: runIdsByCategory.get('routed_notification_failure')!.length,
    simulated_demo_run: runIdsByCategory.get('simulated_demo_run')!.length,
    failed_run: runIdsByCategory.get('failed_run')!.length,
  };

  let criticalCount = 0;
  let attentionCount = 0;
  let infoCount = 0;
  for (const item of items) {
    if (item.severity === 'critical') criticalCount += 1;
    else if (item.severity === 'attention') attentionCount += 1;
    else infoCount += 1;
  }

  return {
    items,
    totalItems: items.length,
    affectedRunIds: [...affectedRunSet],
    byCategory,
    activeCategories,
    counts,
    criticalCount,
    attentionCount,
    infoCount,
    isHealthy: items.length === 0,
  };
}
