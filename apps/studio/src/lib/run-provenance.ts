import type {
  RunProvenanceMode,
  StudioFlow,
  StudioNode,
  StudioRun,
  StudioRunReconciliationIssueItem,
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

export interface StepChildProvenance {
  readonly simulatedCount: number;
  readonly liveCount: number;
  readonly unattestedCount: number;
}

export interface ApiStepChildProvenance {
  readonly simulated_count: number;
  readonly live_count: number;
  readonly unattested_count: number;
}

declare module './types' {
  interface StudioRunStep {
    childProvenance?: StepChildProvenance;
    child_provenance?: ApiStepChildProvenance;
  }
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function parseStepChildProvenance(value: unknown): StepChildProvenance | null {
  if (!isRecordObject(value)) return null;
  const simulatedCount = value.simulatedCount ?? value.simulated_count;
  const liveCount = value.liveCount ?? value.live_count;
  const unattestedCount = value.unattestedCount ?? value.unattested_count;
  if (
    !isNonNegativeSafeInt(simulatedCount) ||
    !isNonNegativeSafeInt(liveCount) ||
    !isNonNegativeSafeInt(unattestedCount)
  ) {
    return null;
  }
  return { simulatedCount, liveCount, unattestedCount };
}

function extractStepChildProvenance(step: StudioRunStep): StepChildProvenance | null {
  const raw = step as unknown as Record<string, unknown>;
  // Only trust authoritative server-attached `childProvenance` / `child_provenance` metadata;
  // NEVER infer child execution provenance from arbitrary step business output JSON.
  return parseStepChildProvenance(raw.childProvenance ?? raw.child_provenance);
}

function hasConfirmedStepLedgerReceipt(
  step: Partial<Pick<StudioRunStep, 'status' | 'receiptId' | 'actionId'>>,
): boolean {
  const receiptId = typeof step.receiptId === 'string' ? step.receiptId.trim() : '';
  if (receiptId.length > 0) return true;
  const actionId = typeof step.actionId === 'string' ? step.actionId.trim() : '';
  return (
    actionId.length > 0 &&
    (step.status === 'succeeded' || step.status === 'completed')
  );
}

function hasConnectorMetaSimulatedMarker(output: unknown): boolean {
  if (!isRecordObject(output)) return false;
  return (
    isRecordObject(output._meta) &&
    (output._meta.simulated === true ||
      isSimulatedRuntimeModeValue(output._meta.runtimeMode) ||
      isSimulatedRuntimeModeValue(output._meta.runtime_mode))
  );
}

export function isStepSimulated(
  step: Partial<Pick<StudioRunStep, 'provenance' | 'simulated' | 'output' | 'receiptId' | 'actionId' | 'status'>>,
): boolean {
  if (
    step.provenance === 'unattested' ||
    step.provenance === 'internal' ||
    step.provenance === 'live'
  ) {
    return false;
  }
  if (step.simulated === false) return false;
  // Precedence 1 (V22-P1-02): Authoritative worker-attested simulation (`provenance: 'simulated'`
  // or explicit `simulated: true`) takes precedence over ledger receipts (`local_rcpt_*` / `actionId`)
  // because governed demo actions legitimately record a local receipt while being simulated.
  if (step.provenance === 'simulated' || step.simulated === true) {
    return true;
  }
  // Precedence 3 (V21-P1-04): When NOT worker-attested as simulated, an affirmative action ledger
  // receipt ALWAYS overrides untrusted business-output keys (`simulated`, `shadow`, `dryRun`, `runtimeMode`).
  if (hasConfirmedStepLedgerReceipt(step)) return false;
  // Legacy fallback: only connector `_meta.simulated` / `_meta.runtimeMode` (never ordinary business keys).
  return hasConnectorMetaSimulatedMarker(step.output);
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

function collectDefinitionGraphFacts(definition?: StudioFlow | null): {
  readonly nodesById: Map<string, StudioNode>;
  readonly externalCapableCompositeNodeIds: ReadonlySet<string>;
} {
  const nodesById = new Map<string, StudioNode>();
  const externalCapableCompositeNodeIds = new Set<string>();
  if (!definition) return { nodesById, externalCapableCompositeNodeIds };
  if (definition.trigger?.id) nodesById.set(definition.trigger.id, definition.trigger);

  const isDirectExternal = (node: StudioNode): boolean => {
    const nodeType = typeof node.type === 'string' ? node.type : '';
    const hasTool = typeof node.tool === 'string' && node.tool.trim().length > 0;
    return (nodeType !== 'subflow' && EXTERNAL_PROVENANCE_STEP_TYPES.has(nodeType)) || hasTool;
  };

  const indexEdges = (rawEdges: unknown) => {
    const outgoing = new Map<string, Set<string>>();
    const itemTargets = new Map<string, Set<string>>();
    if (!Array.isArray(rawEdges)) return { outgoing, itemTargets };
    for (const rawEdge of rawEdges) {
      if (!isRecordObject(rawEdge)) continue;
      if (typeof rawEdge.from !== 'string' || typeof rawEdge.to !== 'string' || !rawEdge.from || !rawEdge.to) {
        continue;
      }
      let next = outgoing.get(rawEdge.from);
      if (!next) {
        next = new Set<string>();
        outgoing.set(rawEdge.from, next);
      }
      next.add(rawEdge.to);
      if (rawEdge.port === 'item') {
        let targets = itemTargets.get(rawEdge.from);
        if (!targets) {
          targets = new Set<string>();
          itemTargets.set(rawEdge.from, targets);
        }
        targets.add(rawEdge.to);
      }
    }
    return { outgoing, itemTargets };
  };

  // Pure recursive descendant analysis for nested `for_each.body` / `subflow.definition` graphs.
  // NEVER mutates parent-scope `nodesById` or `externalCapableCompositeNodeIds`.
  const hasNestedExternalCapableNodes = (
    rawNodes: unknown,
    rawEdges: unknown,
    depth: number,
  ): boolean => {
    if (depth > 16) return true;
    if (!Array.isArray(rawNodes)) return false;

    const levelNodes = new Map<string, StudioNode>();
    for (const rawNode of rawNodes) {
      if (!isRecordObject(rawNode) || typeof rawNode.id !== 'string' || !rawNode.id) continue;
      const node = rawNode as unknown as StudioNode;
      if (!levelNodes.has(node.id)) levelNodes.set(node.id, node);
    }
    const { outgoing, itemTargets } = indexEdges(rawEdges);
    const cache = new Map<string, boolean>();
    const active = new Set<string>();

    const evaluateNested = (node: StudioNode): boolean => {
      if (cache.has(node.id)) return cache.get(node.id)!;
      if (active.has(node.id)) return false;
      active.add(node.id);

      const nodeType = typeof node.type === 'string' ? node.type : '';
      const hasTool = typeof node.tool === 'string' && node.tool.trim().length > 0;
      const raw = node as unknown as Record<string, unknown>;
      let externalCapable = false;

      if (nodeType === 'for_each') {
        let bodyHasExternal = false;
        if (isRecordObject(raw.body)) {
          bodyHasExternal = hasNestedExternalCapableNodes(raw.body.nodes, raw.body.edges, depth + 1);
        } else if (Array.isArray(raw.body)) {
          bodyHasExternal = hasNestedExternalCapableNodes(raw.body, undefined, depth + 1);
        } else {
          const seeds = itemTargets.get(node.id);
          if (seeds && seeds.size > 0) {
            const visited = new Set<string>();
            const queue = [...seeds];
            while (queue.length > 0) {
              const targetId = queue.shift()!;
              if (targetId === node.id || visited.has(targetId)) continue;
              const targetNode = levelNodes.get(targetId);
              if (!targetNode) continue;
              visited.add(targetId);
              if (evaluateNested(targetNode)) bodyHasExternal = true;
              const nextTargets = outgoing.get(targetId);
              if (nextTargets) {
                for (const nextId of nextTargets) {
                  if (!visited.has(nextId)) queue.push(nextId);
                }
              }
            }
          }
        }
        externalCapable = bodyHasExternal || hasTool;
      } else if (nodeType === 'subflow') {
        const inlineDef =
          isRecordObject(raw.definition) && Array.isArray(raw.definition.nodes)
            ? raw.definition
            : isRecordObject(raw.subflow) && Array.isArray(raw.subflow.nodes)
              ? raw.subflow
              : null;
        if (inlineDef !== null) {
          const subflowHasExternal = hasNestedExternalCapableNodes(
            inlineDef.nodes,
            inlineDef.edges,
            depth + 1,
          );
          externalCapable = subflowHasExternal || hasTool;
        } else {
          externalCapable = true;
        }
      } else {
        externalCapable = isDirectExternal(node);
      }

      active.delete(node.id);
      cache.set(node.id, externalCapable);
      return externalCapable;
    };

    let anyExternal = false;
    for (const node of levelNodes.values()) {
      if (evaluateNested(node)) anyExternal = true;
    }
    return anyExternal;
  };

  // Top-level (parent execution scope) indexing and composite capability evaluation.
  if (Array.isArray(definition.nodes)) {
    const topLevelNodes = new Map<string, StudioNode>();
    for (const rawNode of definition.nodes) {
      if (!isRecordObject(rawNode) || typeof rawNode.id !== 'string' || !rawNode.id) continue;
      const node = rawNode as unknown as StudioNode;
      if (!topLevelNodes.has(node.id)) {
        topLevelNodes.set(node.id, node);
        if (!nodesById.has(node.id)) nodesById.set(node.id, node);
      }
    }
    const { outgoing, itemTargets } = indexEdges(definition.edges);
    const cache = new Map<string, boolean>();
    const active = new Set<string>();

    const evaluateTopLevel = (node: StudioNode): boolean => {
      if (cache.has(node.id)) return cache.get(node.id)!;
      if (active.has(node.id)) return false;
      active.add(node.id);

      const nodeType = typeof node.type === 'string' ? node.type : '';
      const hasTool = typeof node.tool === 'string' && node.tool.trim().length > 0;
      const raw = node as unknown as Record<string, unknown>;
      let externalCapable = false;

      if (nodeType === 'for_each') {
        let bodyHasExternal = false;
        if (isRecordObject(raw.body)) {
          bodyHasExternal = hasNestedExternalCapableNodes(raw.body.nodes, raw.body.edges, 1);
        } else if (Array.isArray(raw.body)) {
          bodyHasExternal = hasNestedExternalCapableNodes(raw.body, undefined, 1);
        } else {
          const seeds = itemTargets.get(node.id);
          if (seeds && seeds.size > 0) {
            const visited = new Set<string>();
            const queue = [...seeds];
            while (queue.length > 0) {
              const targetId = queue.shift()!;
              if (targetId === node.id || visited.has(targetId)) continue;
              const targetNode = topLevelNodes.get(targetId);
              if (!targetNode) continue;
              visited.add(targetId);
              if (evaluateTopLevel(targetNode)) bodyHasExternal = true;
              const nextTargets = outgoing.get(targetId);
              if (nextTargets) {
                for (const nextId of nextTargets) {
                  if (!visited.has(nextId)) queue.push(nextId);
                }
              }
            }
          }
        }
        if (bodyHasExternal) externalCapableCompositeNodeIds.add(node.id);
        externalCapable = bodyHasExternal || hasTool;
      } else if (nodeType === 'subflow') {
        const inlineDef =
          isRecordObject(raw.definition) && Array.isArray(raw.definition.nodes)
            ? raw.definition
            : isRecordObject(raw.subflow) && Array.isArray(raw.subflow.nodes)
              ? raw.subflow
              : null;
        if (inlineDef !== null) {
          const subflowHasExternal = hasNestedExternalCapableNodes(
            inlineDef.nodes,
            inlineDef.edges,
            1,
          );
          if (subflowHasExternal) externalCapableCompositeNodeIds.add(node.id);
          externalCapable = subflowHasExternal || hasTool;
        } else {
          externalCapableCompositeNodeIds.add(node.id);
          externalCapable = true;
        }
      } else {
        externalCapable = isDirectExternal(node);
      }

      active.delete(node.id);
      cache.set(node.id, externalCapable);
      return externalCapable;
    };

    for (const node of topLevelNodes.values()) {
      evaluateTopLevel(node);
    }
  }
  return { nodesById, externalCapableCompositeNodeIds };
}

function parseRawIssueItem(value: unknown): StudioRunReconciliationIssueItem | null {
  if (!isRecordObject(value)) return null;
  const strOrNull = (a: unknown, b: unknown) =>
    typeof a === 'string' && a.trim()
      ? a.trim()
      : typeof b === 'string' && b.trim()
        ? b.trim()
        : null;
  const issueKey = strOrNull(value.issueKey, value.issue_key);
  const category = strOrNull(value.category, undefined);
  const stepId = strOrNull(value.stepId, value.step_id);
  const evidenceDigest = strOrNull(value.evidenceDigest, value.evidence_digest);
  if (!issueKey || !category || !stepId || !evidenceDigest) return null;
  let resolution: StudioRunReconciliationIssueItem['resolution'] = null;
  if (isRecordObject(value.resolution)) {
    const resolvedAt = strOrNull(value.resolution.resolvedAt, value.resolution.resolved_at);
    const resolvedBy = strOrNull(value.resolution.resolvedBy, value.resolution.resolved_by);
    if (resolvedAt && resolvedBy) {
      resolution = {
        resolvedAt,
        resolvedBy,
        note: strOrNull(value.resolution.note, undefined),
      };
    }
  }
  const resolved = value.resolved === true && resolution !== null;
  return {
    issueKey,
    category,
    stepId,
    nodeId: strOrNull(value.nodeId, value.node_id),
    stepRecordId: strOrNull(value.stepRecordId, value.step_record_id),
    ledgerActionId: strOrNull(value.ledgerActionId, value.ledger_action_id),
    evidenceDigest,
    detailKind: strOrNull(value.detailKind, value.detail_kind),
    settlementStatus: strOrNull(value.settlementStatus, value.settlement_status),
    receiptId: strOrNull(value.receiptId, value.receipt_id),
    toolName: strOrNull(value.toolName, value.tool_name),
    errorSummary: strOrNull(value.errorSummary, value.error_summary),
    resolved,
    resolution: resolved ? resolution : null,
  };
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
  const rawItems = Array.isArray(raw.items) ? raw.items : null;
  const items = rawItems
    ? rawItems.map(parseRawIssueItem).filter((item): item is StudioRunReconciliationIssueItem => item !== null)
    : undefined;
  const rawUnresolved = Array.isArray(raw.unresolvedItems ?? raw.unresolved_items)
    ? ((raw.unresolvedItems ?? raw.unresolved_items) as unknown[])
    : null;
  const unresolvedItems = rawUnresolved
    ? rawUnresolved.map(parseRawIssueItem).filter((item): item is StudioRunReconciliationIssueItem => item !== null)
    : items
      ? items.filter(item => !item.resolved)
      : undefined;
  const rawResolved = Array.isArray(raw.resolvedItems ?? raw.resolved_items)
    ? ((raw.resolvedItems ?? raw.resolved_items) as unknown[])
    : null;
  const resolvedItems = rawResolved
    ? rawResolved.map(parseRawIssueItem).filter((item): item is StudioRunReconciliationIssueItem => item !== null)
    : items
      ? items.filter(item => item.resolved)
      : undefined;
  const resolvedAt = strOrNull(raw.resolvedAt, raw.resolved_at);
  const resolvedBy = strOrNull(raw.resolvedBy, raw.resolved_by);
  const resolved = items
    ? items.length > 0 && (unresolvedItems?.length ?? 0) === 0
    : raw.resolved === true || Boolean(resolvedAt && resolvedBy);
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
    ...(items ? { items } : {}),
    ...(unresolvedItems ? { unresolvedItems } : {}),
    ...(resolvedItems ? { resolvedItems } : {}),
    ...(unresolvedItems ? { unresolvedCount: unresolvedItems.length } : {}),
    ...(resolvedItems ? { resolvedCount: resolvedItems.length } : {}),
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
    const { nodesById, externalCapableCompositeNodeIds } = collectDefinitionGraphFacts(definition);
    const triggerId = definition?.trigger?.id;
    const explicitRunMode = run.provenanceMode ?? run.provenance_mode;

    let simulatedStepCount = 0;
    let liveStepCount = 0;
    let unattestedExternalStepCount = 0;
    let affirmativeLiveExternalCount = 0;
    let hadUnknownNodeTypes = false;
    const anyStepSimulated =
      hasSimFlag ||
      effectiveSteps.some(step => {
        const childProv = extractStepChildProvenance(step);
        if (childProv !== null && childProv.simulatedCount > 0) return true;
        return step.provenance === 'simulated' || (step.provenance === undefined && step.simulated === true);
      });

    // Aggregate across ALL executed external step records across ALL attempts (never collapse to max attempt).
    for (const step of effectiveSteps) {
      const nodeId = step.nodeId;
      const defNode = nodesById.get(nodeId);
      const resolvedType = step.type ?? defNode?.type;
      const isNonExecutedStatus =
        step.status === 'waiting_approval' ||
        step.status === 'waiting' ||
        step.status === 'running' ||
        step.status === 'skipped' ||
        step.status === 'cancelled' ||
        step.status === 'pending' ||
        step.status === 'queued';
      const isExternalCapableComposite =
        externalCapableCompositeNodeIds.has(nodeId) ||
        (!definition && resolvedType === 'subflow');
      const childProv = extractStepChildProvenance(step);

      if (isExternalCapableComposite || childProv !== null) {
        if (isNonExecutedStatus) {
          continue;
        }
        if (childProv !== null) {
          if (childProv.simulatedCount === 0 && childProv.liveCount === 0 && childProv.unattestedCount === 0) {
            continue;
          }
          if (childProv.liveCount === 0 && childProv.unattestedCount === 0 && childProv.simulatedCount > 0) {
            simulatedStepCount += 1;
          } else if (childProv.liveCount > 0 && childProv.simulatedCount === 0 && childProv.unattestedCount === 0) {
            liveStepCount += 1;
            affirmativeLiveExternalCount += 1;
          } else if (childProv.liveCount > 0 && childProv.simulatedCount > 0) {
            simulatedStepCount += 1;
            liveStepCount += 1;
            affirmativeLiveExternalCount += 1;
            if (childProv.unattestedCount > 0) unattestedExternalStepCount += 1;
          } else {
            unattestedExternalStepCount += 1;
            if (childProv.simulatedCount > 0) simulatedStepCount += 1;
            if (childProv.liveCount > 0) {
              liveStepCount += 1;
              affirmativeLiveExternalCount += 1;
            }
          }
          continue;
        }
        if (step.provenance === 'simulated') {
          simulatedStepCount += 1;
        } else if (step.provenance === 'live') {
          liveStepCount += 1;
          affirmativeLiveExternalCount += 1;
        } else {
          unattestedExternalStepCount += 1;
        }
        continue;
      }

      const topLevelDefIsDirectExternal =
        defNode !== undefined &&
        ((typeof defNode.type === 'string' &&
          defNode.type !== 'subflow' &&
          EXTERNAL_PROVENANCE_STEP_TYPES.has(defNode.type)) ||
          (typeof defNode.tool === 'string' && defNode.tool.trim().length > 0));

      const hasConfirmedLedgerReceipt = hasConfirmedStepLedgerReceipt(step);
      if (step.provenance !== undefined) {
        if (
          step.provenance === 'internal' &&
          topLevelDefIsDirectExternal &&
          !isNonExecutedStatus &&
          step.usedPinData !== true
        ) {
          // Never allow a stale/misclassified `'internal'` tag to hide a top-level external node.
        } else if (step.provenance === 'simulated') {
          // Precedence 1 (V22-P1-02): Authoritative worker simulation takes precedence over
          // `local_rcpt_*` / `actionId` receipts on governed demo writes.
          simulatedStepCount += 1;
          continue;
        } else if (step.provenance === 'live') {
          liveStepCount += 1;
          affirmativeLiveExternalCount += 1;
          continue;
        } else if (
          step.provenance === 'unattested' &&
          !isNonExecutedStatus &&
          step.usedPinData !== true &&
          hasConfirmedLedgerReceipt
        ) {
          // Precedence 3 (V21-P1-04): Affirmative ledger receipt upgrades an unattested step to live.
          liveStepCount += 1;
          affirmativeLiveExternalCount += 1;
          continue;
        } else {
          if (step.provenance === 'unattested') {
            unattestedExternalStepCount += 1;
          }
          continue;
        }
      }

      if (resolvedType === undefined) hadUnknownNodeTypes = true;
      const isPurelyInternalInlineSubflow =
        defNode?.type === 'subflow' &&
        !isExternalCapableComposite &&
        typeof defNode.tool !== 'string' &&
        typeof step.toolName !== 'string';
      const isExternal = isPurelyInternalInlineSubflow
        ? false
        : resolvedType !== undefined
          ? EXTERNAL_PROVENANCE_STEP_TYPES.has(resolvedType) ||
            typeof defNode?.tool === 'string' ||
            typeof step.toolName === 'string'
          : triggerId === undefined || nodeId !== triggerId;
      const isInternalOnly = isPurelyInternalInlineSubflow
        ? true
        : !isExternal &&
          (resolvedType !== undefined
            ? INTERNAL_PROVENANCE_STEP_TYPES.has(resolvedType)
            : triggerId !== undefined && nodeId === triggerId);

      if (isInternalOnly || step.usedPinData === true) {
        continue;
      }
      if (isNonExecutedStatus) {
        continue;
      }
      // Precedence 1 (V22-P1-02): Authoritative worker simulation (`step.simulated === true`)
      // takes precedence over `local_rcpt_*` / `actionId` receipts on governed demo writes.
      if (step.simulated === true) {
        simulatedStepCount += 1;
        continue;
      }
      // Precedence 3 (V21-P1-04 + V21-P1-05): When NOT worker-attested as simulated, an affirmative
      // action ledger receipt ALWAYS establishes live execution — overriding untrusted business-output
      // keys and surviving NULL/cleared output.
      if (hasConfirmedLedgerReceipt) {
        liveStepCount += 1;
        affirmativeLiveExternalCount += 1;
        continue;
      }
      // Legacy corroborated `_meta.simulated` fallback (ONLY when no receipt and corroborated by run-level flag).
      // Ordinary business output keys (`output.simulated`, `output.shadow`, `output.dryRun`, `output.runtimeMode`)
      // NEVER establish simulation.
      if (step.simulated !== false && hasSimFlag && hasConnectorMetaSimulatedMarker(step.output)) {
        simulatedStepCount += 1;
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
      // Explicit `simulated: false` with concrete non-null output overrides spoofed business output keys.
      if (step.simulated === false && hasNonNullOutput) {
        liveStepCount += 1;
        affirmativeLiveExternalCount += 1;
        continue;
      }
      // Unattested step whose ordinary business output carries simulation-like keys without
      // authoritative server attestation fails closed as unattested (NEVER `fully_simulated`).
      if (hasSimulatedOutputMarker(step.output)) {
        unattestedExternalStepCount += 1;
        continue;
      }
      if (hasLiveOutputMarker(step.output)) {
        liveStepCount += 1;
        affirmativeLiveExternalCount += 1;
        continue;
      }
      if (step.status === 'failed' || step.status === 'timed_out') {
        if (hasNonNullOutput) {
          liveStepCount += 1;
          affirmativeLiveExternalCount += 1;
        } else {
          unattestedExternalStepCount += 1;
        }
        continue;
      }
      if (hasNonNullOutput) {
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
      summary.recordedStepCount >= effectiveSteps.length &&
      summary.liveStepCount === 0 &&
      (summary.provenanceMode === 'unknown' ||
        summary.provenanceMode === 'fully_simulated' ||
        summary.provenanceMode === 'none')
    ) {
      const hasTypedAffirmativeLiveExternal = effectiveSteps.some(step => {
        if (step.provenance === 'live') return true;
        if (isStepSimulated(step) || step.usedPinData === true) return false;
        const defNode = nodesById.get(step.nodeId);
        const resolvedType = step.type ?? defNode?.type;
        const confirmedExternal =
          (resolvedType !== undefined && EXTERNAL_PROVENANCE_STEP_TYPES.has(resolvedType)) ||
          typeof defNode?.tool === 'string' ||
          typeof step.toolName === 'string';
        if (!confirmedExternal) return false;
        const hasNonNullOutput = step.output !== undefined && step.output !== null;
        return (
          hasLiveOutputMarker(step.output) ||
          ((step.status === 'succeeded' || step.status === 'completed') &&
            (hasNonNullOutput || Boolean(step.receiptId) || Boolean(step.actionId)))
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

    if (summary && summary.recordedStepCount > effectiveSteps.length) {
      simulatedStepCount = Math.max(simulatedStepCount, summary.simulatedStepCount);
      liveStepCount = Math.max(liveStepCount, summary.liveStepCount);
      unattestedExternalStepCount = Math.max(
        unattestedExternalStepCount,
        summary.unattestedExternalStepCount,
      );
    }

    // Never allow incomplete local step heuristics to downgrade server-reported live/mixed/unattested
    // provenance into a false `fully_simulated` (`confirmsZeroLiveWrites = true`) classification.
    if (summary && summary.liveStepCount > 0) {
      liveStepCount = Math.max(liveStepCount, summary.liveStepCount);
    }
    if (summary && summary.unattestedExternalStepCount > 0) {
      unattestedExternalStepCount = Math.max(
        unattestedExternalStepCount,
        summary.unattestedExternalStepCount,
      );
    }
    if ((summary?.provenanceMode === 'mixed' || explicitRunMode === 'mixed') && liveStepCount === 0) {
      liveStepCount = 1;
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
    } else if (
      explicitRunMode === 'unknown' &&
      liveStepCount === 0 &&
      unattestedExternalStepCount === 0
    ) {
      unattestedExternalStepCount = 1;
    }

    const recordedStepCount = Math.max(effectiveSteps.length, summary?.recordedStepCount ?? 0);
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
