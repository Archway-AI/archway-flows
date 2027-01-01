import type {
  RunProvenanceMode,
  StudioFlow,
  StudioNode,
  StudioRun,
  StudioRunReconciliationSummary,
  StudioRunStep,
} from './types';

export type { RunProvenanceMode };

export const SIMULATED_RUN_BANNER_LABEL = 'Simulated (Demo mode — no live external write)';
export const FULLY_SIMULATED_RUN_EXPLANATION =
  'All recorded external steps ran in simulated/demo mode; zero live external writes occurred.';
export const MIXED_PROVENANCE_BANNER_LABEL = 'Mixed provenance — live and simulated steps ran';
export const MIXED_PROVENANCE_EXPLANATION =
  'This run contains both live and simulated external steps. Inspect each step’s individual operation receipt before replaying to prevent duplicate live writes.';
export const UNKNOWN_PROVENANCE_BANNER_LABEL = 'Incomplete provenance — cannot confirm zero live writes';
export const UNKNOWN_PROVENANCE_EXPLANATION =
  'Provenance evidence is incomplete for one or more external steps; zero live external writes cannot be confirmed.';
export const SIMULATED_STEP_EXPLANATION =
  'Connector returned demo fixture data (_meta.simulated: true) — no live external write was performed.';

const EXTERNAL_OPERATION_STEP_TYPES = new Set([
  'connect_tool',
  'refresh_entity',
  'http_request',
  'approval',
]);

const EXTERNAL_PROVENANCE_STEP_TYPES = new Set([
  'connect_tool',
  'refresh_entity',
  'http_request',
  'query',
  'approval',
  'subflow',
  'llm',
  'agent',
  'agent_loop',
  'cli',
]);

const INTERNAL_PROVENANCE_STEP_TYPES = new Set([
  'trigger',
  'webhook',
  'schedule',
  'connections_event',
  'manual',
  'form',
  'chat',
  'email',
  'poll',
  'branch',
  'switch',
  'wait',
  'hold_until',
  'noop',
  'stop_and_error',
  'respond_to_webhook',
  'transform',
  'filter',
  'for_each',
  'parallel',
  'merge',
  'dedupe',
  'limit',
  'sort',
  'split_out',
  'aggregate',
  'compare_datasets',
  'code',
  'file_transform',
]);

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSimulatedRuntimeModeValue(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === 'demo' || normalized === 'simulated' || normalized === 'dry_run' || normalized === 'shadow';
}

/**
 * Detects whether a recorded step output carries a connector demo-mode or
 * shadow/dry-run simulation marker (`simulated`, `shadow`, `dryRun`,
 * `_meta.simulated`, `meta.simulated`, or simulated `runtimeMode`).
 */
export function hasSimulatedOutputMarker(output: unknown): boolean {
  if (!isRecordObject(output)) return false;
  if (output.simulated === true || output.shadow === true || output.dryRun === true) return true;
  if (isSimulatedRuntimeModeValue(output.runtimeMode) || isSimulatedRuntimeModeValue(output.runtime_mode)) {
    return true;
  }
  if (
    isRecordObject(output._meta) &&
    (output._meta.simulated === true ||
      isSimulatedRuntimeModeValue(output._meta.runtimeMode) ||
      isSimulatedRuntimeModeValue(output._meta.runtime_mode))
  ) {
    return true;
  }
  if (
    isRecordObject(output.meta) &&
    (output.meta.simulated === true ||
      isSimulatedRuntimeModeValue(output.meta.runtimeMode) ||
      isSimulatedRuntimeModeValue(output.meta.runtime_mode))
  ) {
    return true;
  }
  return false;
}

export function hasLiveOutputMarker(output: unknown): boolean {
  if (!isRecordObject(output)) return false;
  if (output.simulated === false) return true;
  if (
    (typeof output.runtimeMode === 'string' && output.runtimeMode.trim().toLowerCase() === 'live') ||
    (typeof output.runtime_mode === 'string' && output.runtime_mode.trim().toLowerCase() === 'live')
  ) {
    return true;
  }
  if (
    isRecordObject(output._meta) &&
    (output._meta.simulated === false ||
      (typeof output._meta.runtimeMode === 'string' && output._meta.runtimeMode.trim().toLowerCase() === 'live') ||
      (typeof output._meta.runtime_mode === 'string' && output._meta.runtime_mode.trim().toLowerCase() === 'live'))
  ) {
    return true;
  }
  if (
    isRecordObject(output.meta) &&
    (output.meta.simulated === false ||
      (typeof output.meta.runtimeMode === 'string' && output.meta.runtimeMode.trim().toLowerCase() === 'live') ||
      (typeof output.meta.runtime_mode === 'string' && output.meta.runtime_mode.trim().toLowerCase() === 'live'))
  ) {
    return true;
  }
  return false;
}

export function isStepSimulated(
  step: Pick<StudioRunStep, 'simulated' | 'output'>,
): boolean {
  return step.simulated === true || hasSimulatedOutputMarker(step.output);
}

export interface RunProvenanceClassification {
  readonly mode: RunProvenanceMode;
  readonly label: string;
  readonly bannerLabel?: string;
  readonly explanation?: string;
  readonly recordedStepCount: number;
  readonly simulatedStepCount: number;
  readonly liveStepCount: number;
  readonly unattestedExternalStepCount: number;
  readonly confirmsZeroLiveWrites: boolean;
  readonly hasSimulatedSignal: boolean;
}

function collectDefinitionNodeMap(definition?: StudioFlow | null): Map<string, StudioNode> {
  const map = new Map<string, StudioNode>();
  if (!definition) return map;
  if (definition.trigger?.id) map.set(definition.trigger.id, definition.trigger);
  const visit = (nodes: readonly StudioNode[] | undefined) => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node || typeof node.id !== 'string' || !node.id) continue;
      if (!map.has(node.id)) map.set(node.id, node);
      if (isRecordObject(node.body) && Array.isArray(node.body.nodes)) {
        visit(node.body.nodes as StudioNode[]);
      } else if (Array.isArray(node.body)) {
        visit(node.body as StudioNode[]);
      }
      if (isRecordObject(node.subflow) && Array.isArray(node.subflow.nodes)) {
        visit(node.subflow.nodes as StudioNode[]);
      }
    }
  };
  visit(definition.nodes);
  return map;
}

export function readRunReconciliationSummary(
  run?: Pick<StudioRun, 'reconciliationSummary' | 'reconciliation_summary'> | null,
): StudioRunReconciliationSummary | undefined {
  if (!run) return undefined;
  if (run.reconciliationSummary) return run.reconciliationSummary;
  const raw = run.reconciliation_summary as unknown;
  if (!isRecordObject(raw)) return undefined;
  const rawMode = raw.provenanceMode ?? raw.provenance_mode;
  const provenanceMode: RunProvenanceMode =
    rawMode === 'fully_simulated' ||
    rawMode === 'fully_live' ||
    rawMode === 'mixed' ||
    rawMode === 'none' ||
    rawMode === 'unknown'
      ? rawMode
      : 'unknown';
  const num = (a: unknown, b: unknown) =>
    typeof a === 'number' && Number.isInteger(a) && a >= 0
      ? a
      : typeof b === 'number' && Number.isInteger(b) && b >= 0
        ? b
        : 0;
  const strOrNull = (a: unknown, b: unknown) =>
    typeof a === 'string' && a.trim()
      ? a
      : typeof b === 'string' && b.trim()
        ? b
        : null;
  const resolvedAt = strOrNull(raw.resolvedAt, raw.resolved_at);
  const resolvedBy = strOrNull(raw.resolvedBy, raw.resolved_by);
  const resolved = raw.resolved === true || Boolean(resolvedAt && resolvedBy);
  return {
    paymentReconciliationCount: num(raw.paymentReconciliationCount, raw.payment_reconciliation_count),
    firstPaymentStepId: strOrNull(raw.firstPaymentStepId, raw.first_payment_step_id),
    firstPaymentSettlementStatus: strOrNull(
      raw.firstPaymentSettlementStatus,
      raw.first_payment_settlement_status,
    ),
    firstPaymentReceiptId: strOrNull(raw.firstPaymentReceiptId, raw.first_payment_receipt_id),
    truncatedFulfillmentCount: num(raw.truncatedFulfillmentCount, raw.truncated_fulfillment_count),
    firstTruncatedStepId: strOrNull(raw.firstTruncatedStepId, raw.first_truncated_step_id),
    manualReviewRoutingCount: num(raw.manualReviewRoutingCount, raw.manual_review_routing_count),
    firstManualReviewRoutingStepId: strOrNull(
      raw.firstManualReviewRoutingStepId,
      raw.first_manual_review_routing_step_id,
    ),
    expiredApprovalCount: num(raw.expiredApprovalCount, raw.expired_approval_count),
    firstExpiredApprovalStepId: strOrNull(
      raw.firstExpiredApprovalStepId,
      raw.first_expired_approval_step_id,
    ),
    declinedApprovalCount: num(raw.declinedApprovalCount, raw.declined_approval_count),
    firstDeclinedApprovalStepId: strOrNull(
      raw.firstDeclinedApprovalStepId,
      raw.first_declined_approval_step_id,
    ),
    routedErrorCount: num(raw.routedErrorCount, raw.routed_error_count),
    firstRoutedErrorStepId: strOrNull(raw.firstRoutedErrorStepId, raw.first_routed_error_step_id),
    firstRoutedErrorToolName: strOrNull(raw.firstRoutedErrorToolName, raw.first_routed_error_tool_name),
    recordedStepCount: num(raw.recordedStepCount, raw.recorded_step_count),
    simulatedStepCount: num(raw.simulatedStepCount, raw.simulated_step_count),
    liveStepCount: num(raw.liveStepCount, raw.live_step_count),
    unattestedExternalStepCount: num(raw.unattestedExternalStepCount, raw.unattested_external_step_count),
    provenanceMode,
    resolved,
    resolvedAt,
    resolvedBy,
    resolutionNote: strOrNull(raw.resolutionNote, raw.resolution_note),
  };
}

function buildProvenanceResult(params: {
  readonly mode: RunProvenanceMode;
  readonly recordedStepCount: number;
  readonly simulatedStepCount: number;
  readonly liveStepCount: number;
  readonly unattestedExternalStepCount: number;
  readonly hasSimulatedSignal: boolean;
}): RunProvenanceClassification {
  const confirmsZeroLiveWrites =
    params.mode === 'fully_simulated' &&
    params.simulatedStepCount > 0 &&
    params.liveStepCount === 0 &&
    params.unattestedExternalStepCount === 0;

  switch (params.mode) {
    case 'fully_simulated':
      return {
        ...params,
        label: 'Simulated (Demo)',
        bannerLabel: SIMULATED_RUN_BANNER_LABEL,
        explanation: FULLY_SIMULATED_RUN_EXPLANATION,
        confirmsZeroLiveWrites,
      };
    case 'mixed':
      return {
        ...params,
        label: 'Mixed provenance',
        bannerLabel: MIXED_PROVENANCE_BANNER_LABEL,
        explanation: MIXED_PROVENANCE_EXPLANATION,
        confirmsZeroLiveWrites: false,
      };
    case 'fully_live':
      return {
        ...params,
        label: 'Live',
        confirmsZeroLiveWrites: false,
      };
    case 'none':
      return {
        ...params,
        label: 'No external steps',
        confirmsZeroLiveWrites: false,
      };
    case 'unknown':
      return {
        ...params,
        label: 'Provenance unknown',
        ...(params.hasSimulatedSignal || params.unattestedExternalStepCount > 0
          ? {
              bannerLabel: UNKNOWN_PROVENANCE_BANNER_LABEL,
              explanation: UNKNOWN_PROVENANCE_EXPLANATION,
            }
          : {}),
        confirmsZeroLiveWrites: false,
      };
  }
}

/**
 * Classifies recorded run provenance into one of five explicit states:
 * `fully_simulated`, `fully_live`, `mixed`, `none`, or `unknown`.
 * Never asserts zero live writes unless complete evidence confirms every
 * recorded external step ran in simulated/demo mode.
 */
export function classifyRunProvenance(
  run?:
    | Pick<
        StudioRun,
        | 'dryRun'
        | 'has_simulated_steps'
        | 'hasSimulatedSteps'
        | 'provenanceMode'
        | 'provenance_mode'
        | 'reconciliationSummary'
        | 'reconciliation_summary'
        | 'steps'
      >
    | null,
  steps?: readonly StudioRunStep[],
  definition?: StudioFlow | null,
): RunProvenanceClassification {
  if (!run || run.dryRun) {
    return buildProvenanceResult({
      mode: 'none',
      recordedStepCount: 0,
      simulatedStepCount: 0,
      liveStepCount: 0,
      unattestedExternalStepCount: 0,
      hasSimulatedSignal: false,
    });
  }

  const effectiveSteps = steps && steps.length > 0 ? steps : run.steps;
  const summary = readRunReconciliationSummary(run);
  const hasSimFlag = run.has_simulated_steps === true || run.hasSimulatedSteps === true;

  if (effectiveSteps && effectiveSteps.length > 0) {
    const nodesById = collectDefinitionNodeMap(definition);
    const triggerId = definition?.trigger?.id;
    const latestByNodeId = new Map<string, StudioRunStep>();
    for (const step of effectiveSteps) {
      const existing = latestByNodeId.get(step.nodeId);
      const existingAttempt = existing?.attempt ?? 0;
      const incomingAttempt = step.attempt ?? 1;
      if (!existing || incomingAttempt >= existingAttempt) {
        latestByNodeId.set(step.nodeId, step);
      }
    }

    let simulatedStepCount = 0;
    let liveStepCount = 0;
    let unattestedExternalStepCount = 0;
    let affirmativeLiveExternalCount = 0;
    let hadUnknownNodeTypes = false;
    const anyStepSimulated =
      hasSimFlag || [...latestByNodeId.values()].some(step => isStepSimulated(step));

    for (const [nodeId, step] of latestByNodeId) {
      const defNode = nodesById.get(nodeId);
      const resolvedType = step.type ?? defNode?.type;
      if (resolvedType === undefined) hadUnknownNodeTypes = true;
      const isExternal =
        resolvedType !== undefined
          ? EXTERNAL_PROVENANCE_STEP_TYPES.has(resolvedType) ||
            typeof defNode?.tool === 'string' ||
            typeof step.toolName === 'string'
          : triggerId === undefined || nodeId !== triggerId;
      const isInternalOnly =
        !isExternal &&
        (resolvedType !== undefined
          ? INTERNAL_PROVENANCE_STEP_TYPES.has(resolvedType)
          : triggerId !== undefined && nodeId === triggerId);

      if (isStepSimulated(step)) {
        simulatedStepCount += 1;
        continue;
      }
      if (isInternalOnly || step.usedPinData === true) {
        continue;
      }
      if (
        step.status === 'waiting_approval' ||
        step.status === 'waiting' ||
        step.status === 'running' ||
        step.status === 'skipped' ||
        step.status === 'cancelled' ||
        step.status === 'pending' ||
        step.status === 'queued'
      ) {
        continue;
      }
      const hasNonNullOutput = step.output !== undefined && step.output !== null;
      if (
        step.outputCleared === true ||
        (step.outputTruncated === true && !hasNonNullOutput) ||
        (Boolean(step.outputBlobRef) && !hasNonNullOutput)
      ) {
        unattestedExternalStepCount += 1;
        continue;
      }
      if (hasLiveOutputMarker(step.output)) {
        liveStepCount += 1;
        affirmativeLiveExternalCount += 1;
        continue;
      }
      if (step.status === 'failed' || step.status === 'timed_out') {
        if (hasNonNullOutput || Boolean(step.receiptId)) {
          liveStepCount += 1;
          affirmativeLiveExternalCount += 1;
        } else {
          unattestedExternalStepCount += 1;
        }
        continue;
      }
      if (hasNonNullOutput || Boolean(step.receiptId)) {
        liveStepCount += 1;
        affirmativeLiveExternalCount += 1;
        continue;
      }
      if (step.output === null) {
        unattestedExternalStepCount += 1;
        continue;
      }
      if (
        anyStepSimulated ||
        summary?.provenanceMode === 'unknown' ||
        (summary !== undefined && summary.unattestedExternalStepCount > 0)
      ) {
        unattestedExternalStepCount += 1;
      } else {
        liveStepCount += 1;
      }
    }

    // When the server summary was computed from the full pinned definition (knowing internal vs external
    // step types) and Studio loaded steps without node types or definition, never upgrade an API-classified
    // `unknown`, `none`, or `fully_simulated` run into `mixed`/`fully_live` from untyped internal steps.
    if (
      summary &&
      hadUnknownNodeTypes &&
      summary.recordedStepCount >= latestByNodeId.size &&
      summary.liveStepCount === 0 &&
      (summary.provenanceMode === 'unknown' ||
        summary.provenanceMode === 'fully_simulated' ||
        summary.provenanceMode === 'none')
    ) {
      const hasTypedAffirmativeLiveExternal = [...latestByNodeId.entries()].some(([nodeId, step]) => {
        if (isStepSimulated(step) || step.usedPinData === true) return false;
        const defNode = nodesById.get(nodeId);
        const resolvedType = step.type ?? defNode?.type;
        const confirmedExternal =
          (resolvedType !== undefined && EXTERNAL_PROVENANCE_STEP_TYPES.has(resolvedType)) ||
          typeof defNode?.tool === 'string' ||
          typeof step.toolName === 'string';
        if (!confirmedExternal) return false;
        const hasNonNullOutput = step.output !== undefined && step.output !== null;
        return (
          hasLiveOutputMarker(step.output) ||
          (step.status === 'succeeded' && (hasNonNullOutput || Boolean(step.receiptId)))
        );
      });
      if (!hasTypedAffirmativeLiveExternal) {
        return buildProvenanceResult({
          mode: summary.provenanceMode,
          recordedStepCount: summary.recordedStepCount,
          simulatedStepCount: summary.simulatedStepCount,
          liveStepCount: summary.liveStepCount,
          unattestedExternalStepCount: summary.unattestedExternalStepCount,
          hasSimulatedSignal: hasSimFlag || summary.simulatedStepCount > 0,
        });
      }
    }

    if (summary && summary.recordedStepCount > latestByNodeId.size) {
      simulatedStepCount = Math.max(simulatedStepCount, summary.simulatedStepCount);
      liveStepCount = Math.max(liveStepCount, summary.liveStepCount);
      unattestedExternalStepCount = Math.max(
        unattestedExternalStepCount,
        summary.unattestedExternalStepCount,
      );
    }

    if (
      summary &&
      summary.provenanceMode === 'unknown' &&
      summary.liveStepCount === 0 &&
      affirmativeLiveExternalCount === 0
    ) {
      liveStepCount = 0;
      unattestedExternalStepCount = Math.max(
        unattestedExternalStepCount,
        summary.unattestedExternalStepCount,
        1,
      );
    }

    const recordedStepCount = Math.max(latestByNodeId.size, summary?.recordedStepCount ?? 0);
    const hasSimulatedSignal = hasSimFlag || simulatedStepCount > 0;

    let mode: RunProvenanceMode;
    if (simulatedStepCount > 0 && liveStepCount > 0) {
      mode = 'mixed';
    } else if (hasSimFlag && simulatedStepCount === 0 && liveStepCount > 0) {
      mode = 'mixed';
    } else if (
      simulatedStepCount > 0 &&
      liveStepCount === 0 &&
      unattestedExternalStepCount === 0
    ) {
      mode = 'fully_simulated';
    } else if (hasSimFlag && simulatedStepCount === 0) {
      mode = 'unknown';
    } else if (
      simulatedStepCount === 0 &&
      liveStepCount > 0 &&
      unattestedExternalStepCount === 0
    ) {
      mode = 'fully_live';
    } else if (unattestedExternalStepCount > 0) {
      mode = 'unknown';
    } else {
      mode = 'none';
    }

    return buildProvenanceResult({
      mode,
      recordedStepCount,
      simulatedStepCount,
      liveStepCount,
      unattestedExternalStepCount,
      hasSimulatedSignal,
    });
  }

  if (summary) {
    const hasSimulatedSignal = hasSimFlag || summary.simulatedStepCount > 0;
    let mode = summary.provenanceMode;
    if (mode === 'fully_simulated' && (summary.liveStepCount > 0 || summary.unattestedExternalStepCount > 0 || summary.simulatedStepCount === 0)) {
      mode = summary.liveStepCount > 0 ? 'mixed' : 'unknown';
    }
    return buildProvenanceResult({
      mode,
      recordedStepCount: summary.recordedStepCount,
      simulatedStepCount: summary.simulatedStepCount,
      liveStepCount: summary.liveStepCount,
      unattestedExternalStepCount: summary.unattestedExternalStepCount,
      hasSimulatedSignal,
    });
  }

  const explicitMode = run.provenanceMode ?? run.provenance_mode;
  if (explicitMode) {
    return buildProvenanceResult({
      mode: explicitMode,
      recordedStepCount: 0,
      simulatedStepCount: explicitMode === 'fully_simulated' || explicitMode === 'mixed' ? 1 : 0,
      liveStepCount: explicitMode === 'fully_live' || explicitMode === 'mixed' ? 1 : 0,
      unattestedExternalStepCount: explicitMode === 'unknown' ? 1 : 0,
      hasSimulatedSignal: hasSimFlag || explicitMode === 'fully_simulated' || explicitMode === 'mixed',
    });
  }

  // Without loaded steps or a server reconciliation_summary, provenance cannot be confirmed.
  return buildProvenanceResult({
    mode: 'unknown',
    recordedStepCount: 0,
    simulatedStepCount: 0,
    liveStepCount: 0,
    unattestedExternalStepCount: 0,
    hasSimulatedSignal: hasSimFlag,
  });
}

/**
 * Returns true ONLY when complete provenance evidence confirms the recorded run
 * executed exclusively in simulated/demo mode (`fully_simulated`) with zero live
 * external writes. Mixed and unknown runs return false.
 */
export function isRunSimulated(
  run?:
    | Pick<
        StudioRun,
        | 'dryRun'
        | 'has_simulated_steps'
        | 'hasSimulatedSteps'
        | 'provenanceMode'
        | 'provenance_mode'
        | 'reconciliationSummary'
        | 'reconciliation_summary'
        | 'steps'
      >
    | null,
  steps?: readonly StudioRunStep[],
  definition?: StudioFlow | null,
): boolean {
  return classifyRunProvenance(run, steps, definition).mode === 'fully_simulated';
}

export interface OperationReceiptIdentifier {
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

export interface OperationReceipt {
  readonly mode: 'live' | 'simulated';
  readonly version?: string;
  readonly identifiers: readonly OperationReceiptIdentifier[];
}

interface ReceiptFieldSpec {
  readonly canonicalKey: string;
  readonly keys: readonly string[];
  readonly label: string;
}

const RECEIPT_FIELD_SPECS: readonly ReceiptFieldSpec[] = [
  { canonicalKey: 'order_number', keys: ['order_number', 'orderNumber'], label: 'Order' },
  { canonicalKey: 'order_id', keys: ['order_id', 'orderId'], label: 'Order ID' },
  { canonicalKey: 'hold_id', keys: ['hold_id', 'holdId'], label: 'Hold ID' },
  { canonicalKey: 'hold_ids', keys: ['hold_ids', 'holdIds'], label: 'Hold IDs' },
  { canonicalKey: 'fulfillment_order_id', keys: ['fulfillment_order_id', 'fulfillmentOrderId'], label: 'Fulfillment Order ID' },
  { canonicalKey: 'transaction_id', keys: ['transaction_id', 'transactionId'], label: 'Transaction ID' },
  { canonicalKey: 'refund_id', keys: ['refund_id', 'refundId'], label: 'Refund ID' },
  { canonicalKey: 'ticket_id', keys: ['ticket_id', 'ticketId'], label: 'Ticket ID' },
  { canonicalKey: 'message_ts', keys: ['message_ts', 'messageTs'], label: 'Message TS' },
  { canonicalKey: 'receipt_id', keys: ['receipt_id', 'receiptId'], label: 'Receipt ID' },
  { canonicalKey: 'action_id', keys: ['action_id', 'actionId'], label: 'Action ID' },
  { canonicalKey: 'external_id', keys: ['external_id', 'externalId'], label: 'External ID' },
  { canonicalKey: 'request_id', keys: ['request_id', 'requestId'], label: 'Request ID' },
];

function formatReceiptIdentifierValue(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (Array.isArray(value)) {
    const seen = new Set<string>();
    const items: string[] = [];
    for (const entry of value) {
      const formatted =
        typeof entry === 'string'
          ? entry.trim()
          : typeof entry === 'number' && Number.isFinite(entry)
            ? String(entry)
            : '';
      if (formatted && !seen.has(formatted)) {
        seen.add(formatted);
        items.push(formatted);
      }
    }
    return items.length > 0 ? items.join(', ') : null;
  }
  return null;
}

function collectOutputContainers(output: unknown): Record<string, unknown>[] {
  if (!isRecordObject(output)) return [];
  const containers: Record<string, unknown>[] = [output];
  for (const nestedKey of ['body', 'data', 'result', 'receipt'] as const) {
    const nested = output[nestedKey];
    if (isRecordObject(nested)) containers.push(nested);
  }
  return containers;
}

function extractWorkflowVersionFromContainers(
  containers: readonly Record<string, unknown>[],
): string | undefined {
  for (const container of containers) {
    for (const key of ['workflow_version', 'workflowVersion', 'flow_version_id', 'flowVersionId'] as const) {
      if (!Object.hasOwn(container, key)) continue;
      const raw = container[key];
      if (typeof raw === 'string' && raw.trim()) return raw.trim();
      if (typeof raw === 'number' && Number.isFinite(raw)) return `v${raw}`;
    }
  }
  return undefined;
}

/**
 * Extracts a compact Operation Receipt for recorded, non-simulated, succeeded
 * external operation steps (`connect_tool`, `refresh_entity`, `http_request`,
 * `approval`) that returned provider receipt identifiers.
 */
export function extractOperationReceipt(
  step: Pick<
    StudioRunStep,
    'status' | 'type' | 'simulated' | 'output' | 'flowVersionId' | 'receiptId' | 'actionId' | 'toolName'
  >,
  context: {
    readonly run?: Pick<StudioRun, 'dryRun' | 'flowVersionId'> | null;
    readonly node?: Pick<StudioNode, 'type'> | null;
    readonly versionNumber?: number;
  } = {},
): OperationReceipt | null {
  if (context.run?.dryRun) return null;
  if (step.status !== 'succeeded') return null;
  if (isStepSimulated(step)) return null;

  const resolvedType = step.type ?? context.node?.type;
  if (resolvedType !== undefined && !EXTERNAL_OPERATION_STEP_TYPES.has(resolvedType)) {
    return null;
  }

  const containers = collectOutputContainers(step.output);
  const identifiers: OperationReceiptIdentifier[] = [];
  const seenKeys = new Set<string>();

  for (const spec of RECEIPT_FIELD_SPECS) {
    for (const container of containers) {
      let matched = false;
      for (const key of spec.keys) {
        if (!Object.hasOwn(container, key)) continue;
        const formatted = formatReceiptIdentifierValue(container[key]);
        if (!formatted) continue;
        if (!seenKeys.has(spec.canonicalKey)) {
          seenKeys.add(spec.canonicalKey);
          identifiers.push({ key: spec.canonicalKey, label: spec.label, value: formatted });
        }
        matched = true;
        break;
      }
      if (matched) break;
    }
  }

  if (step.receiptId && !seenKeys.has('receipt_id')) {
    seenKeys.add('receipt_id');
    identifiers.push({ key: 'receipt_id', label: 'Receipt ID', value: step.receiptId });
  }
  if (
    step.actionId &&
    !seenKeys.has('action_id') &&
    (resolvedType === 'approval' || identifiers.length > 0)
  ) {
    seenKeys.add('action_id');
    identifiers.push({ key: 'action_id', label: 'Action ID', value: step.actionId });
  }

  const outputVersion = extractWorkflowVersionFromContainers(containers);
  if (identifiers.length === 0 && !outputVersion) return null;

  const version =
    outputVersion ??
    (typeof context.versionNumber === 'number' && Number.isFinite(context.versionNumber)
      ? `v${context.versionNumber}`
      : step.flowVersionId ?? context.run?.flowVersionId);

  return {
    mode: 'live',
    ...(version ? { version } : {}),
    identifiers,
  };
}
