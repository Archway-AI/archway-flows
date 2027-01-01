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
  StudioRunReconciliationIssueItem,
  StudioRunReconciliationItemResolution,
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
export type ReconciliationDiscoveryState = 'loading' | 'ready' | 'partial' | 'unavailable';

export interface ReconciliationItem {
  readonly id: string;
  readonly issueKey?: string;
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
  readonly stepId?: string;
  readonly focusStepId?: string;
  readonly stepRecordId?: string;
  readonly ledgerActionId?: string;
  readonly evidenceDigest?: string;
  readonly detailKind?: string;
  readonly resolved?: boolean;
  readonly resolution?: StudioRunReconciliationItemResolution | null;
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
  readonly discoveryState: ReconciliationDiscoveryState;
  readonly discoveryError: string | null;
  readonly hasMore: boolean;
  readonly scanTruncated: boolean;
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
  readonly discoveryState?: ReconciliationDiscoveryState;
  readonly discoveryError?: string | null;
  readonly hasMore?: boolean;
  readonly scanTruncated?: boolean;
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

interface DetectedAttentionMatch {
  readonly reason: string;
  readonly recoveryNextStep: string;
  readonly stepId?: string;
  readonly focusStepId?: string;
  readonly stepRecordId?: string;
  readonly ledgerActionId?: string;
  readonly issueKey?: string;
  readonly evidenceDigest?: string;
  readonly detailKind?: string;
  readonly resolved?: boolean;
  readonly resolution?: StudioRunReconciliationItemResolution | null;
}

function detectApprovalAttentions(
  run: StudioRun,
  steps: readonly StudioRunStep[],
  summary?: StudioRunReconciliationSummary,
): DetectedAttentionMatch[] {
  const matches: DetectedAttentionMatch[] = [];
  const approvalInstances = new Map<string, StudioRunStep>();

  for (let idx = 0; idx < steps.length; idx += 1) {
    const step = steps[idx]!;
    const output = isRecord(step.output) ? step.output : null;
    const warrant = output && isRecord(output.warrant) ? output.warrant : null;
    const outActionId =
      typeof output?.actionId === 'string' && output.actionId.trim()
        ? output.actionId.trim()
        : typeof output?.action_id === 'string' && output.action_id.trim()
          ? output.action_id.trim()
          : typeof warrant?.actionId === 'string' && warrant.actionId.trim()
            ? warrant.actionId.trim()
            : undefined;
    const effectiveActionId = step.actionId ?? outActionId;
    const isApprovalLike =
      step.type === 'approval' ||
      step.status === 'waiting_approval' ||
      step.status === 'expired' ||
      Boolean(effectiveActionId) ||
      warrant !== null;
    if (!isApprovalLike) continue;
    const key = effectiveActionId
      ? `action:${effectiveActionId}`
      : step.id
        ? `step:${step.nodeId}:${step.id}`
        : `step:${step.nodeId}:${step.attempt ?? idx + 1}`;
    const existing = approvalInstances.get(key);
    if (!existing || (step.attempt ?? 1) >= (existing.attempt ?? 0)) {
      approvalInstances.set(key, step);
    }
  }

  let hasWaiting = false;
  let hasTerminalDecision = false;
  const multiInstances = approvalInstances.size > 1;

  for (const step of approvalInstances.values()) {
    const output = isRecord(step.output) ? step.output : null;
    const warrant = output && isRecord(output.warrant) ? output.warrant : null;
    const rawDecision =
      typeof output?.decision === 'string' ? output.decision.toLowerCase() : '';
    const effectiveActionId =
      step.actionId ??
      (typeof output?.actionId === 'string' ? output.actionId : undefined) ??
      (typeof output?.action_id === 'string' ? output.action_id : undefined) ??
      (typeof warrant?.actionId === 'string' ? warrant.actionId : undefined);
    const actionSuffix = multiInstances && effectiveActionId ? ` (${effectiveActionId})` : '';
    const instanceStepId = multiInstances
      ? effectiveActionId ?? step.id ?? `${step.nodeId}:${step.attempt ?? 1}`
      : step.nodeId;

    if (step.status === 'waiting_approval') {
      hasWaiting = true;
      matches.push({
        stepId: instanceStepId,
        focusStepId: step.nodeId,
        ...(step.id ? { stepRecordId: step.id } : {}),
        ...(effectiveActionId ? { ledgerActionId: effectiveActionId } : {}),
        detailKind: 'waiting_approval',
        reason: `Paused at ${stepName(step.nodeId)}${actionSuffix} waiting for human approval.`,
        recoveryNextStep:
          'Review the approval request details and approve or decline it in Studio or Action Ledger before it expires.',
      });
    } else if (step.status === 'expired' || rawDecision === 'expired') {
      hasTerminalDecision = true;
      matches.push({
        stepId: instanceStepId,
        focusStepId: step.nodeId,
        ...(step.id ? { stepRecordId: step.id } : {}),
        ...(effectiveActionId ? { ledgerActionId: effectiveActionId } : {}),
        detailKind: 'expired_approval',
        reason: `Approval at ${stepName(step.nodeId)}${actionSuffix} expired without a decision.`,
        recoveryNextStep:
          'Verify the current order state in your commerce admin, then re-run or complete the action manually if still needed.',
      });
    } else if (rawDecision === 'rejected' || rawDecision === 'declined') {
      hasTerminalDecision = true;
      matches.push({
        stepId: instanceStepId,
        focusStepId: step.nodeId,
        ...(step.id ? { stepRecordId: step.id } : {}),
        ...(effectiveActionId ? { ledgerActionId: effectiveActionId } : {}),
        detailKind: 'declined_approval',
        reason: `Approval at ${stepName(step.nodeId)}${actionSuffix} was declined.`,
        recoveryNextStep:
          'Confirm that declined-path follow-up actions completed and review whether manual merchant intervention is needed.',
      });
    }
  }

  if (!hasWaiting && runState(run).filter === 'waiting_approval') {
    const focusStepId = run.pendingActionId
      ? steps.findLast(step => step.actionId === run.pendingActionId)?.nodeId
      : undefined;
    matches.push({
      ...(focusStepId ? { focusStepId, stepId: focusStepId } : run.pendingActionId ? { stepId: run.pendingActionId } : {}),
      ...(run.pendingActionId ? { ledgerActionId: run.pendingActionId } : {}),
      detailKind: 'waiting_approval',
      reason: focusStepId
        ? `Paused at ${stepName(focusStepId)} waiting for human approval.`
        : 'Paused waiting for human approval before executing a governed action.',
      recoveryNextStep:
        'Review the approval request details and approve or decline it in Studio or Action Ledger before it expires.',
    });
  }

  if (!hasTerminalDecision && matches.length === 0) {
    if (summary && (summary.expiredApprovalCount ?? 0) > 0) {
      const stepLabel = summary.firstExpiredApprovalStepId
        ? stepName(summary.firstExpiredApprovalStepId)
        : 'approval step';
      matches.push({
        ...(summary.firstExpiredApprovalStepId
          ? { focusStepId: summary.firstExpiredApprovalStepId, stepId: summary.firstExpiredApprovalStepId }
          : {}),
        reason: `Approval at ${stepLabel} expired without a decision.`,
        recoveryNextStep:
          'Verify the current order state in your commerce admin, then re-run or complete the action manually if still needed.',
      });
    }
    if (summary && (summary.declinedApprovalCount ?? 0) > 0) {
      const stepLabel = summary.firstDeclinedApprovalStepId
        ? stepName(summary.firstDeclinedApprovalStepId)
        : 'approval step';
      matches.push({
        ...(summary.firstDeclinedApprovalStepId
          ? { focusStepId: summary.firstDeclinedApprovalStepId, stepId: summary.firstDeclinedApprovalStepId }
          : {}),
        reason: `Approval at ${stepLabel} was declined.`,
        recoveryNextStep:
          'Confirm that declined-path follow-up actions completed and review whether manual merchant intervention is needed.',
      });
    }
  }

  if (matches.length === 0) {
    const declinedTagStep = steps.find(step =>
      [...DECLINED_FALLBACK_TAGS].some(
        tag => containsTag(step.input, tag) || containsTag(step.output, tag),
      ),
    );
    if (declinedTagStep) {
      matches.push({
        stepId: declinedTagStep.nodeId,
        focusStepId: declinedTagStep.nodeId,
        reason: `Approval was declined and fallback step ${stepName(declinedTagStep.nodeId)} ran.`,
        recoveryNextStep:
          'Verify the declined order in Shopify Admin and confirm whether follow-up merchant review is required.',
      });
    }
  }

  return matches;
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

  const onlySupersededRetries =
    !provenance.hasSimulatedSignal &&
    steps.length > 0 &&
    steps.every((step, idx) => {
      if (step.provenance === 'unattested') return false;
      if (step.status !== 'failed' && step.status !== 'timed_out') return true;
      const hasNonNullOutput = step.output !== undefined && step.output !== null;
      if (hasNonNullOutput || Boolean(step.receiptId)) return true;
      return steps.slice(idx + 1).some(
        later =>
          later.nodeId === step.nodeId &&
          (later.attempt ?? 1) > (step.attempt ?? 1) &&
          later.status === 'succeeded' &&
          !isStepSimulated(later),
      );
    });

  const shouldAlert =
    provenance.hasSimulatedSignal ||
    (provenance.unattestedExternalStepCount > 0 && !hasRoutedOrFailedItem && !onlySupersededRetries);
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

function isKnownReconciliationCategory(value: string): value is ReconciliationCategory {
  return SPEC_BY_CATEGORY.has(value as ReconciliationCategory);
}

function describePersistedIssueItem(
  issue: StudioRunReconciliationIssueItem,
  run: StudioRun,
  summary: StudioRunReconciliationSummary,
  multiApprovalOnRun: boolean,
): DetectedAttentionMatch | null {
  if (!isKnownReconciliationCategory(issue.category)) return null;
  const focusStepId =
    issue.nodeId ?? (issue.stepId && issue.stepId !== '__run__' ? issue.stepId : undefined);
  const stepLabel = focusStepId ? stepName(focusStepId) : undefined;
  const base: Pick<
    DetectedAttentionMatch,
    'issueKey' | 'stepId' | 'focusStepId' | 'stepRecordId' | 'ledgerActionId' | 'evidenceDigest' | 'detailKind' | 'resolved' | 'resolution'
  > = {
    issueKey: issue.issueKey,
    stepId: issue.stepId,
    ...(focusStepId ? { focusStepId } : {}),
    ...(issue.stepRecordId ? { stepRecordId: issue.stepRecordId } : {}),
    ...(issue.ledgerActionId ? { ledgerActionId: issue.ledgerActionId } : {}),
    evidenceDigest: issue.evidenceDigest,
    ...(issue.detailKind ? { detailKind: issue.detailKind } : {}),
    resolved: issue.resolved,
    resolution: issue.resolution,
  };

  switch (issue.category) {
    case 'capture_reconciliation': {
      const settlement = issue.settlementStatus ?? 'reconciliation_required';
      const receiptNote = issue.receiptId ? ` (receipt ${issue.receiptId})` : '';
      return {
        ...base,
        reason: `Payment capture at ${stepLabel ?? 'payment capture'} returned ${settlement}${receiptNote}.`,
        recoveryNextStep:
          'Verify recorded capture amount in Shopify Admin before any manual capture; do not auto-retry.',
      };
    }
    case 'truncated_fulfillment': {
      if (issue.detailKind === 'manual_review_routing') {
        return {
          ...base,
          reason: `Order was routed for manual fulfillment review (${HIGH_VALUE_MANUAL_REVIEW_TAG}) during ${stepLabel ?? 'manual routing review'}.`,
          recoveryNextStep:
            'Review fulfillment routing in Shopify Admin for this high-value order and apply any required fulfillment holds manually.',
        };
      }
      return {
        ...base,
        reason: `${stepLabel ?? 'Fulfillment lookup'} reported truncated fulfillment orders (fulfillment_orders_truncated=true).`,
        recoveryNextStep:
          'Inspect all fulfillment orders for this order in Shopify Admin and manually hold or route any remaining fulfillment orders beyond the pagination cap.',
      };
    }
    case 'approval_attention': {
      const actionSuffix =
        multiApprovalOnRun && issue.ledgerActionId ? ` (${issue.ledgerActionId})` : '';
      if (issue.detailKind === 'waiting_approval') {
        return {
          ...base,
          reason: stepLabel
            ? `Paused at ${stepLabel}${actionSuffix} waiting for human approval.`
            : `Paused waiting for human approval${actionSuffix} before executing a governed action.`,
          recoveryNextStep:
            'Review the approval request details and approve or decline it in Studio or Action Ledger before it expires.',
        };
      }
      if (issue.detailKind === 'expired_approval') {
        return {
          ...base,
          reason: `Approval at ${stepLabel ?? 'approval step'}${actionSuffix} expired without a decision.`,
          recoveryNextStep:
            'Verify the current order state in your commerce admin, then re-run or complete the action manually if still needed.',
        };
      }
      return {
        ...base,
        reason: `Approval at ${stepLabel ?? 'approval step'}${actionSuffix} was declined.`,
        recoveryNextStep:
          'Confirm that declined-path follow-up actions completed and review whether manual merchant intervention is needed.',
      };
    }
    case 'routed_notification_failure': {
      const operationRef = issue.toolName
        ? `${stepLabel ?? 'Routed step'} (${issue.toolName})`
        : stepLabel ?? 'Routed step';
      const errorReason = issue.errorSummary ? ` ${stoppedBecause(issue.errorSummary, 'failed')}` : '';
      return {
        ...base,
        reason: `${operationRef} failed and routed via onError while the primary workflow continued.${errorReason}`,
        recoveryNextStep: `Verify the primary workflow action completed, then reconcile or replay the failed ${operationRef} operation manually once the downstream dependency recovers.`,
      };
    }
    case 'mixed_provenance_run':
      return {
        ...base,
        reason: `This run executed both live (${summary.liveStepCount}) and simulated (${summary.simulatedStepCount}) external steps; live external writes may have occurred.`,
        recoveryNextStep:
          'Inspect each step’s individual operation receipt before replaying to prevent duplicate live writes.',
      };
    case 'unknown_provenance_run': {
      const unattestedNote =
        summary.unattestedExternalStepCount > 0
          ? ` (${summary.unattestedExternalStepCount} unattested external ${summary.unattestedExternalStepCount === 1 ? 'step' : 'steps'})`
          : '';
      return {
        ...base,
        reason: `Provenance evidence is incomplete${unattestedNote}; zero live external writes cannot be confirmed.`,
        recoveryNextStep:
          'Inspect each step’s recorded output and external provider receipts before replaying to prevent duplicate live writes.',
      };
    }
    case 'simulated_demo_run':
      return {
        ...base,
        reason:
          'All recorded external steps ran in simulated/demo mode; zero live external writes occurred.',
        recoveryNextStep:
          'Connect live credentials for this integration and re-run if a real external write is required.',
      };
    case 'failed_run': {
      const code = issue.errorSummary ?? run.errorSummary;
      const stopReason = stoppedBecause(code, run.status);
      const uncertain = Boolean(code && UNCERTAIN_FAILURE_CODES.has(code));
      return {
        ...base,
        reason: stepLabel ? `Stopped at ${stepLabel}. ${stopReason}` : stopReason,
        recoveryNextStep: uncertain
          ? 'External action outcome is unconfirmed. Verify external systems before replaying; replay stays on this run’s pinned version and asks confirmation before repeating non-idempotent writes.'
          : 'Inspect the failed step and confirm whether any prior write completed before replaying. Replay runs on this run’s pinned version and blocks non-idempotent steps until explicitly confirmed.',
      };
    }
  }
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
    const runItemCountByCategory = new Map<ReconciliationCategory, number>();

    const addItem = (
      category: ReconciliationCategory,
      match: DetectedAttentionMatch | null,
    ) => {
      if (!match) return;
      const spec = SPEC_BY_CATEGORY.get(category)!;
      const list = runIdsByCategory.get(category)!;
      if (!list.includes(run.id)) list.push(run.id);
      affectedRunSet.add(run.id);
      const seq = (runItemCountByCategory.get(category) ?? 0) + 1;
      runItemCountByCategory.set(category, seq);
      const itemId = match.issueKey
        ? `${run.id}:${match.issueKey}`
        : seq === 1
          ? `${run.id}:${category}`
          : `${run.id}:${category}:${match.stepId ?? seq}`;
      items.push({
        id: itemId,
        ...(match.issueKey ? { issueKey: match.issueKey } : {}),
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
        ...(match.stepId ? { stepId: match.stepId } : match.focusStepId ? { stepId: match.focusStepId } : {}),
        ...(match.focusStepId ? { focusStepId: match.focusStepId } : {}),
        ...(match.stepRecordId ? { stepRecordId: match.stepRecordId } : {}),
        ...(match.ledgerActionId ? { ledgerActionId: match.ledgerActionId } : {}),
        ...(match.evidenceDigest ? { evidenceDigest: match.evidenceDigest } : {}),
        ...(match.detailKind ? { detailKind: match.detailKind } : {}),
        ...(match.resolved !== undefined ? { resolved: match.resolved } : {}),
        ...(match.resolution !== undefined ? { resolution: match.resolution } : {}),
        ...(run.startedAt ? { startedAt: run.startedAt } : {}),
        ...(orderLabel ? { orderLabel } : {}),
      });
    };

    if (!run.dryRun) {
      if (!summary && steps.length === 0) {
        incompleteRunIds.push(run.id);
      }

      // Per-issue path: when server emitted structured per-issue reconciliation items, suppress ONLY
      // the specific resolved items (by issue_key), NEVER the entire run.
      if (summary?.items && summary.items.length > 0) {
        const approvalItemCount = summary.items.filter(
          issue => issue.category === 'approval_attention',
        ).length;
        for (const issue of summary.items) {
          if (issue.resolved && input.includeResolved !== true) continue;
          if (!isKnownReconciliationCategory(issue.category)) continue;
          const described = describePersistedIssueItem(issue, run, summary, approvalItemCount > 1);
          addItem(issue.category, described);
        }
        continue;
      }

      // Fallback path for local/mock runs without server `summary.items`:
      // If a single-issue resolution is attached with a category, suppress ONLY matching items,
      // NEVER unrelated items on the same run.
      const legacyResolution = run.reconciliationResolution ?? run.reconciliation_resolution ?? null;
      const legacyWholeRunResolved =
        summary?.resolved === true && !legacyResolution?.category;
      if (legacyWholeRunResolved && input.includeResolved !== true) {
        continue;
      }

      const localCandidates: Array<{
        readonly category: ReconciliationCategory;
        readonly match: DetectedAttentionMatch;
      }> = [];
      const pushLocal = (category: ReconciliationCategory, match: DetectedAttentionMatch | null) => {
        if (match) localCandidates.push({ category, match });
      };

      pushLocal('capture_reconciliation', detectCaptureReconciliation(run, steps, summary));
      pushLocal('truncated_fulfillment', detectTruncatedFulfillment(run, steps, summary));
      pushLocal('mixed_provenance_run', detectMixedProvenanceRun(run, steps, definition));
      for (const approvalMatch of detectApprovalAttentions(run, steps, summary)) {
        pushLocal('approval_attention', approvalMatch);
      }
      const routedMatch = detectRoutedNotificationFailure(run, steps, definition, summary);
      pushLocal('routed_notification_failure', routedMatch);
      const failedMatch = detectFailedRun(run, steps);
      pushLocal('failed_run', failedMatch);
      pushLocal(
        'unknown_provenance_run',
        detectUnknownProvenanceRun(run, steps, definition, Boolean(routedMatch || failedMatch)),
      );
      pushLocal('simulated_demo_run', detectSimulatedDemoRun(run, steps, definition));

      const legacyMatchesCandidate = (entry: {
        readonly category: ReconciliationCategory;
        readonly match: DetectedAttentionMatch;
      }): boolean => {
        if (!legacyResolution || !legacyResolution.category) return false;
        if (legacyResolution.category !== entry.category) return false;
        if (!legacyResolution.stepId) return true;
        const candidateStepIds = [
          entry.match.stepId,
          entry.match.focusStepId,
          entry.match.stepRecordId,
          entry.match.ledgerActionId,
        ].filter((v): v is string => typeof v === 'string' && v.length > 0);
        if (candidateStepIds.length === 0) return true;
        return candidateStepIds.includes(legacyResolution.stepId);
      };

      // A digest-less legacy resolution can only suppress when it uniquely matches a single local item.
      const legacyMatchedIndices =
        input.includeResolved === true || !legacyResolution
          ? []
          : localCandidates
              .map((entry, idx) => (legacyMatchesCandidate(entry) ? idx : -1))
              .filter(idx => idx >= 0);
      const uniquelySuppressedIdx =
        legacyMatchedIndices.length === 1 ? legacyMatchedIndices[0]! : -1;

      for (let idx = 0; idx < localCandidates.length; idx += 1) {
        if (idx === uniquelySuppressedIdx) continue;
        const entry = localCandidates[idx]!;
        addItem(entry.category, entry.match);
      }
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

  const hasMore = input.hasMore === true;
  const scanTruncated = input.scanTruncated === true;
  const discoveryState: ReconciliationDiscoveryState = input.discoveryState
    ? input.discoveryState === 'ready' && (hasMore || scanTruncated)
      ? 'partial'
      : input.discoveryState
    : input.loading
      ? 'loading'
      : hasMore || scanTruncated
        ? 'partial'
        : 'ready';
  const discoveryError =
    discoveryState === 'unavailable'
      ? typeof input.discoveryError === 'string' && input.discoveryError.trim().length > 0
        ? input.discoveryError.trim()
        : 'Unable to load server-side reconciliation discovery.'
      : null;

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
    discoveryState,
    discoveryError,
    hasMore,
    scanTruncated,
    isHealthy: items.length === 0 && evidenceState === 'complete' && discoveryState === 'ready',
  };
}
