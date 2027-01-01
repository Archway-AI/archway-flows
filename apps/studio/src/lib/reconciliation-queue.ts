import { recordedOrder } from './display-values';
import {
  classifyRunProvenance,
  isStepSimulated,
  readRunReconciliationSummary,
} from './run-provenance';
import { runState, stepName, stoppedBecause } from './run-words';
import type {
  StudioFlow,
  StudioNode,
  StudioRun,
  StudioRunReconciliationSummary,
  StudioRunStep,
} from './types';

export type ReconciliationCategory =
  | 'capture_reconciliation'
  | 'truncated_fulfillment'
  | 'mixed_provenance_run'
  | 'approval_attention'
  | 'routed_notification_failure'
  | 'unknown_provenance_run'
  | 'simulated_demo_run'
  | 'failed_run';

export type ReconciliationSeverity = 'critical' | 'attention' | 'info';
export type ReconciliationEvidenceState = 'complete' | 'loading' | 'incomplete';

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
  readonly evidenceState: ReconciliationEvidenceState;
  readonly incompleteRunIds: readonly string[];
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
  readonly loading?: boolean;
  readonly includeResolved?: boolean;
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
    category: 'mixed_provenance_run',
    label: 'Mixed live & simulated run',
    chipLabel: 'Mixed provenance',
    severity: 'attention',
    priority: 3,
  },
  {
    category: 'approval_attention',
    label: 'Approval attention',
    chipLabel: 'Waiting approval',
    severity: 'attention',
    priority: 4,
  },
  {
    category: 'routed_notification_failure',
    label: 'Routed step failure',
    chipLabel: 'Routed failure',
    severity: 'attention',
    priority: 5,
  },
  {
    category: 'unknown_provenance_run',
    label: 'Incomplete provenance',
    chipLabel: 'Provenance unknown',
    severity: 'attention',
    priority: 6,
  },
  {
    category: 'simulated_demo_run',
    label: 'Simulated demo run',
    chipLabel: 'Simulated',
    severity: 'info',
    priority: 7,
  },
  {
    category: 'failed_run',
    label: 'Failed run',
    chipLabel: 'Failed runs',
    severity: 'critical',
    priority: 8,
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

function isDisablingOnError(node: StudioNode | undefined): boolean {
  if (!node) return false;
  if (node.onError === 'fail' || node.onError === 'continue') return true;
  if (!isRecord(node.onError)) return false;
  return (
    node.onError.strategy === 'fail' ||
    node.onError.strategy === 'continue' ||
    node.onError.mode === 'fail' ||
    node.onError.mode === 'continue'
  );
}

function isCaptureStep(step: StudioRunStep): boolean {
  const name = `${step.nodeId} ${step.toolName ?? ''}`.toLowerCase();
  return name.includes('capture');
}

function detectCaptureReconciliation(
  run: StudioRun,
  steps: readonly StudioRunStep[],
  summary?: StudioRunReconciliationSummary,
): { readonly reason: string; readonly recoveryNextStep: string; readonly focusStepId?: string } | null {
  for (const step of steps) {
    for (const container of collectContainers(step.output)) {
      const settlementStatus =
        typeof container.settlementStatus === 'string'
          ? container.settlementStatus
          : typeof container.settlement_status === 'string'
            ? container.settlement_status
            : undefined;
      if (
        container.status === 'reconciliation_required' ||
        container.reconciliationRequired === true ||
        container.reconciliation_required === true ||
        settlementStatus === 'reconciliation_required' ||
        settlementStatus === 'pending_reconciliation'
      ) {
        const amount = typeof container.amount === 'string' || typeof container.amount === 'number'
          ? String(container.amount)
          : undefined;
        const currency = typeof container.currency === 'string' ? container.currency : undefined;
        const amountNote = amount ? ` (${amount}${currency ? ` ${currency}` : ''})` : '';
        return {
          focusStepId: step.nodeId,
          reason: `Payment capture at ${stepName(step.nodeId)} returned ${settlementStatus ?? 'reconciliation_required'}${amountNote} with captured=false.`,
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

  if (summary && summary.paymentReconciliationCount > 0) {
    const stepLabel = summary.firstPaymentStepId
      ? stepName(summary.firstPaymentStepId)
      : 'payment capture';
    const settlement = summary.firstPaymentSettlementStatus ?? 'reconciliation_required';
    const receiptNote = summary.firstPaymentReceiptId
      ? ` (receipt ${summary.firstPaymentReceiptId})`
      : '';
    return {
      ...(summary.firstPaymentStepId ? { focusStepId: summary.firstPaymentStepId } : {}),
      reason: `Payment capture at ${stepLabel} returned ${settlement}${receiptNote}.`,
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
  summary?: StudioRunReconciliationSummary,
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

  if (summary && summary.truncatedFulfillmentCount > 0) {
    const stepLabel = summary.firstTruncatedStepId
      ? stepName(summary.firstTruncatedStepId)
      : 'fulfillment lookup';
    return {
      ...(summary.firstTruncatedStepId ? { focusStepId: summary.firstTruncatedStepId } : {}),
      reason: `${stepLabel} reported truncated fulfillment orders (fulfillment_orders_truncated=true).`,
      recoveryNextStep:
        'Inspect all fulfillment orders for this order in Shopify Admin and manually hold or route any remaining fulfillment orders beyond the pagination cap.',
    };
  }

  const taggedStep = steps.find(
    step =>
      containsTag(step.input, HIGH_VALUE_MANUAL_REVIEW_TAG) ||
      containsTag(step.output, HIGH_VALUE_MANUAL_REVIEW_TAG) ||
      collectContainers(step.output).some(
        container =>
          container.manual_review_required === true ||
          container.manualReviewRequired === true,
      ),
  );
  if (taggedStep) {
    return {
      focusStepId: taggedStep.nodeId,
      reason: `Order was routed for manual fulfillment review (${HIGH_VALUE_MANUAL_REVIEW_TAG}) during ${stepName(taggedStep.nodeId)}.`,
      recoveryNextStep:
        'Review fulfillment routing in Shopify Admin for this high-value order and apply any required fulfillment holds manually.',
    };
  }

  if (summary && (summary.manualReviewRoutingCount ?? 0) > 0) {
    const stepLabel = summary.firstManualReviewRoutingStepId
      ? stepName(summary.firstManualReviewRoutingStepId)
      : 'manual routing review';
    return {
      ...(summary.firstManualReviewRoutingStepId
        ? { focusStepId: summary.firstManualReviewRoutingStepId }
        : {}),
      reason: `Order was routed for manual fulfillment review (${HIGH_VALUE_MANUAL_REVIEW_TAG}) during ${stepLabel}.`,
      recoveryNextStep:
        'Review fulfillment routing in Shopify Admin for this high-value order and apply any required fulfillment holds manually.',
    };
  }

  if (run.errorSummary && run.errorSummary.includes('fulfillment_orders_truncated')) {
    return {
      reason: `Fulfillment order list was truncated (${run.errorSummary}).`,
      recoveryNextStep:
        'Inspect all fulfillment orders in Shopify Admin and manually hold or route any remaining fulfillment orders beyond the pagination cap.',
    };
  }

  if (run.errorSummary && run.errorSummary.includes(HIGH_VALUE_MANUAL_REVIEW_TAG)) {
    return {
      reason: `Order was routed for manual fulfillment review (${run.errorSummary}).`,
      recoveryNextStep:
        'Review fulfillment routing in Shopify Admin for this high-value order and apply any required fulfillment holds manually.',
    };
  }

  return null;
}

function detectApprovalAttention(
  run: StudioRun,
  steps: readonly StudioRunStep[],
  summary?: StudioRunReconciliationSummary,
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

  if (summary && (summary.expiredApprovalCount ?? 0) > 0) {
    const stepLabel = summary.firstExpiredApprovalStepId
      ? stepName(summary.firstExpiredApprovalStepId)
      : 'approval step';
    return {
      ...(summary.firstExpiredApprovalStepId ? { focusStepId: summary.firstExpiredApprovalStepId } : {}),
      reason: `Approval at ${stepLabel} expired without a decision.`,
      recoveryNextStep:
        'Verify the current order state in your commerce admin, then re-run or complete the action manually if still needed.',
    };
  }

  if (summary && (summary.declinedApprovalCount ?? 0) > 0) {
    const stepLabel = summary.firstDeclinedApprovalStepId
      ? stepName(summary.firstDeclinedApprovalStepId)
      : 'approval step';
    return {
      ...(summary.firstDeclinedApprovalStepId ? { focusStepId: summary.firstDeclinedApprovalStepId } : {}),
      reason: `Approval at ${stepLabel} was declined.`,
      recoveryNextStep:
        'Confirm that declined-path follow-up actions completed and review whether manual merchant intervention is needed.',
    };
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
  summary?: StudioRunReconciliationSummary,
): { readonly reason: string; readonly recoveryNextStep: string; readonly focusStepId?: string } | null {
  if (steps.length > 0) {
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
        errorTargets &&
          [...errorTargets].some(target => target !== step.nodeId && executedNodeIds.has(target)),
      );
      const output = isRecord(step.output) ? step.output : null;
      const explicitRoutedTo =
        typeof output?.errorRoutedToStepId === 'string' && output.errorRoutedToStepId.trim()
          ? output.errorRoutedToStepId.trim()
          : typeof output?.error_routed_to_step_id === 'string' && output.error_routed_to_step_id.trim()
            ? output.error_routed_to_step_id.trim()
            : undefined;
      const validatedErrorRoute =
        Boolean(explicitRoutedTo) || (routedToExecutedTarget && !isDisablingOnError(node));

      if (!validatedErrorRoute) continue;

      const stepLabel =
        typeof node?.title === 'string' && node.title.trim() ? node.title.trim() : stepName(step.nodeId);
      const toolName =
        step.toolName ??
        (typeof node?.tool === 'string' && node.tool.trim() ? node.tool.trim() : undefined);
      const operationRef = toolName ? `${stepLabel} (${toolName})` : stepLabel;
      const errorReason = step.error ? ` ${stoppedBecause(step.error, step.status)}` : '';
      return {
        focusStepId: step.nodeId,
        reason: `${operationRef} failed and routed via onError while the primary workflow continued.${errorReason}`,
        recoveryNextStep: `Verify the primary workflow action completed, then reconcile or replay the failed ${operationRef} operation manually once the downstream dependency recovers.`,
      };
    }
  }

  if (summary && summary.routedErrorCount > 0) {
    const stepLabel = summary.firstRoutedErrorStepId
      ? stepName(summary.firstRoutedErrorStepId)
      : 'Routed step';
    const operationRef = summary.firstRoutedErrorToolName
      ? `${stepLabel} (${summary.firstRoutedErrorToolName})`
      : stepLabel;
    return {
      ...(summary.firstRoutedErrorStepId ? { focusStepId: summary.firstRoutedErrorStepId } : {}),
      reason: `${operationRef} failed and routed via onError while the primary workflow continued.`,
      recoveryNextStep: `Verify the primary workflow action completed, then reconcile or replay the failed ${operationRef} operation manually once the downstream dependency recovers.`,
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

function detectMixedProvenanceRun(
  run: StudioRun,
  steps: readonly StudioRunStep[],
  definition?: StudioFlow,
): { readonly reason: string; readonly recoveryNextStep: string; readonly focusStepId?: string } | null {
  const provenance = classifyRunProvenance(run, steps, definition);
  if (provenance.mode !== 'mixed') return null;
  const simulatedStep = steps.find(isStepSimulated);
  return {
    ...(simulatedStep ? { focusStepId: simulatedStep.nodeId } : {}),
    reason: `This run executed both live (${provenance.liveStepCount}) and simulated (${provenance.simulatedStepCount}) external steps; live external writes may have occurred.`,
    recoveryNextStep:
      'Inspect each step’s individual operation receipt before replaying to prevent duplicate live writes.',
  };
}

function detectUnknownProvenanceRun(
  run: StudioRun,
  steps: readonly StudioRunStep[],
  definition?: StudioFlow,
  hasRoutedOrFailedItem = false,
): { readonly reason: string; readonly recoveryNextStep: string; readonly focusStepId?: string } | null {
  const provenance = classifyRunProvenance(run, steps, definition);
  if (provenance.mode !== 'unknown') return null;
  const shouldAlert =
    provenance.hasSimulatedSignal ||
    (provenance.unattestedExternalStepCount > 0 && !hasRoutedOrFailedItem);
  if (!shouldAlert) return null;
  const unattestedNote =
    provenance.unattestedExternalStepCount > 0
      ? ` (${provenance.unattestedExternalStepCount} unattested external ${provenance.unattestedExternalStepCount === 1 ? 'step' : 'steps'})`
      : '';
  return {
    reason: `Provenance evidence is incomplete${unattestedNote}; zero live external writes cannot be confirmed.`,
    recoveryNextStep:
      'Inspect each step’s recorded output and external provider receipts before replaying to prevent duplicate live writes.',
  };
}

function detectSimulatedDemoRun(
  run: StudioRun,
  steps: readonly StudioRunStep[],
  definition?: StudioFlow,
): { readonly reason: string; readonly recoveryNextStep: string; readonly focusStepId?: string } | null {
  const provenance = classifyRunProvenance(run, steps, definition);
  if (provenance.mode !== 'fully_simulated' || !provenance.confirmsZeroLiveWrites) {
    return null;
  }
  const simulatedStep = steps.find(isStepSimulated);
  return {
    ...(simulatedStep ? { focusStepId: simulatedStep.nodeId } : {}),
    reason:
      'All recorded external steps ran in simulated/demo mode; zero live external writes occurred.',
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
  const incompleteRunIds: string[] = [];

  for (const run of input.runs) {
    const steps = lookupMapOrRecord(input.stepsByRunId, run.id) ?? run.steps ?? [];
    const definition = lookupMapOrRecord(input.definitionsByRunId, run.id);
    const summary = readRunReconciliationSummary(run);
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
      const isResolved =
        summary?.resolved === true ||
        Boolean(run.reconciliationResolution ?? run.reconciliation_resolution);
      if (isResolved && input.includeResolved !== true) {
        continue;
      }
      if (!summary && steps.length === 0) {
        incompleteRunIds.push(run.id);
      }
      addItem('capture_reconciliation', detectCaptureReconciliation(run, steps, summary));
      addItem('truncated_fulfillment', detectTruncatedFulfillment(run, steps, summary));
      addItem('mixed_provenance_run', detectMixedProvenanceRun(run, steps, definition));
      addItem('approval_attention', detectApprovalAttention(run, steps, summary));
      const routedMatch = detectRoutedNotificationFailure(run, steps, definition, summary);
      addItem('routed_notification_failure', routedMatch);
      const failedMatch = detectFailedRun(run, steps);
      addItem('failed_run', failedMatch);
      addItem(
        'unknown_provenance_run',
        detectUnknownProvenanceRun(run, steps, definition, Boolean(routedMatch || failedMatch)),
      );
      addItem('simulated_demo_run', detectSimulatedDemoRun(run, steps, definition));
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
    mixed_provenance_run: runIdsByCategory.get('mixed_provenance_run')!.length,
    approval_attention: runIdsByCategory.get('approval_attention')!.length,
    routed_notification_failure: runIdsByCategory.get('routed_notification_failure')!.length,
    unknown_provenance_run: runIdsByCategory.get('unknown_provenance_run')!.length,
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

  const evidenceState: ReconciliationEvidenceState = input.loading
    ? 'loading'
    : incompleteRunIds.length > 0
      ? 'incomplete'
      : 'complete';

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
    evidenceState,
    incompleteRunIds,
    isHealthy: items.length === 0 && evidenceState === 'complete',
  };
}
