import { displayValue } from './display-values';
import { diffJsonTree, type JsonDiffStats } from './json-tree-diff';
import {
  classifyRunProvenance,
  extractOperationReceipt,
  isStepSimulated,
  type OperationReceipt,
  type RunProvenanceClassification,
  type RunProvenanceMode,
} from './run-provenance';
import { durationText, stepName } from './run-words';
import { resolveTakenPort } from './test-path';
import { classifyDryRunStepProvenance, type DryRunProvenanceInfo } from './test-results';
import type {
  StudioEdge,
  StudioFlow,
  StudioFlowVersion,
  StudioNode,
  StudioRun,
  StudioRunStep,
} from './types';

export type ExecutionDebuggerStatus =
  | 'succeeded'
  | 'failed'
  | 'waiting_approval'
  | 'skipped'
  | 'retried'
  | 'running'
  | 'cancelled';

export type ExecutionDebuggerStatusLabel =
  | 'Succeeded'
  | 'Failed'
  | 'Waiting approval'
  | 'Skipped'
  | 'Retried'
  | 'Running'
  | 'Cancelled';

export type ExecutionStepProvenance = 'live' | 'simulated_demo' | 'pinned' | 'dry_run';

export type ExecutionStepProvenanceLabel = 'Live' | 'Simulated (Demo)' | 'Pinned' | 'Dry-run';

export type ExecutionStepRole =
  | 'trigger'
  | 'check'
  | 'wait'
  | 'rule'
  | 'approval'
  | 'message'
  | 'action'
  | 'end';

export type ExecutionRoutingOutcomeKind =
  | 'branch_taken'
  | 'not_taken'
  | 'error_routed'
  | 'routing_unknown';

export interface ExecutionRoutingOutcome {
  readonly kind: ExecutionRoutingOutcomeKind;
  readonly label: 'Branch taken' | 'Not taken' | 'Error routed' | 'Routing unknown';
  readonly port?: string;
  readonly portLabel?: string;
  readonly fromNodeId?: string;
  readonly targetNodeId?: string;
  readonly targetTitle?: string;
  readonly untakenPorts?: readonly string[];
  readonly detail: string;
}

export type ExecutionPayloadState = 'present' | 'missing' | 'truncated' | 'cleared';

export interface ExecutionStepIoSnapshot {
  readonly inputState: 'present' | 'missing';
  readonly outputState: ExecutionPayloadState;
  readonly input: unknown;
  readonly output: unknown;
  readonly diffAvailable: boolean;
  readonly diffStats: JsonDiffStats | null;
  readonly diffTruncated: boolean;
  readonly totalChanges: number;
  readonly summaryText: string;
}

export type ApprovalDecisionState = 'approved' | 'declined' | 'expired' | 'pending' | 'unknown';

export interface ExecutionApprovalReceipt {
  readonly actionId?: string;
  readonly warrantId?: string;
  readonly decision: ApprovalDecisionState;
  readonly decisionLabel: 'Approved' | 'Declined' | 'Expired' | 'Pending approval' | 'Unknown';
  readonly approver?: string;
  readonly signer?: string;
  readonly expiresAt?: string;
  readonly expiresInSec?: number;
  readonly amountCents?: number;
  readonly amountRaw?: string;
  readonly currency?: string;
  readonly amountDisplay?: string;
  readonly ledgerAction?: string;
  readonly risk?: string;
  readonly receiptId?: string;
}

export interface ExecutionPinnedVersionInfo {
  readonly pinnedVersionId?: string;
  readonly pinnedVersionNumber?: number;
  readonly currentPublishedVersionId?: string;
  readonly currentPublishedVersionNumber?: number;
  readonly differsFromPublished: boolean;
  readonly badgeLabel: string;
  readonly replaySafetyNote: string;
}

export interface ExecutionDebuggerStep {
  readonly selectionKey: string;
  readonly order: number;
  readonly stepId: string;
  readonly title: string;
  readonly nodeType: string;
  readonly role: ExecutionStepRole;
  readonly roleLabel: string;
  readonly status: ExecutionDebuggerStatus;
  readonly statusLabel: ExecutionDebuggerStatusLabel;
  readonly rawStatus: string;
  readonly executed: boolean;
  readonly attempt: number;
  readonly retryCount: number;
  readonly totalAttempts: number;
  readonly succeededAfterRetry: boolean;
  readonly durationMs?: number;
  readonly durationLabel: string;
  readonly provenance: ExecutionStepProvenance;
  readonly provenanceLabel: ExecutionStepProvenanceLabel;
  readonly dryRunProvenance: DryRunProvenanceInfo | null;
  readonly routingOutcome: ExecutionRoutingOutcome | null;
  readonly enteredViaErrorRoute?: { readonly fromNodeId: string; readonly fromTitle: string };
  readonly io: ExecutionStepIoSnapshot;
  readonly approvalReceipt: ExecutionApprovalReceipt | null;
  readonly operationReceipt: OperationReceipt | null;
  readonly error?: string;
  readonly toolName?: string;
  readonly actionId?: string;
  readonly receiptId?: string;
}

export interface ExecutionDebuggerSummary {
  readonly totalSteps: number;
  readonly executedSteps: number;
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly waitingApprovalCount: number;
  readonly skippedCount: number;
  readonly retriedCount: number;
  readonly runningCount: number;
  readonly cancelledCount: number;
  readonly branchTakenCount: number;
  readonly notTakenCount: number;
  readonly errorRoutedCount: number;
  readonly routingUnknownCount: number;
  readonly simulatedCount: number;
  readonly approvalCount: number;
  readonly totalDurationMs?: number;
  readonly totalDurationLabel: string;
}

export interface ExecutionDebuggerTrace {
  readonly runId: string;
  readonly flowSlug: string;
  readonly runStatus: string;
  readonly isDryRun: boolean;
  readonly isSimulatedRun: boolean;
  readonly provenanceMode: RunProvenanceMode;
  readonly provenance: RunProvenanceClassification;
  readonly pinnedVersion: ExecutionPinnedVersionInfo;
  readonly timeline: readonly ExecutionDebuggerStep[];
  readonly summary: ExecutionDebuggerSummary;
}

export interface BuildExecutionDebuggerInput {
  readonly run: StudioRun;
  readonly steps: readonly StudioRunStep[];
  readonly pinnedVersion?: StudioFlowVersion | null;
  readonly pinnedDefinition?: StudioFlow | null;
  readonly currentPublishedVersion?: number;
  readonly currentPublishedVersionId?: string;
}

const RULE_NODE_TYPES = new Set([
  'dedupe',
  'limit',
  'sort',
  'split_out',
  'aggregate',
  'compare_datasets',
  'transform',
  'filter',
  'for_each',
  'parallel',
  'merge',
]);

const WAIT_NODE_TYPES = new Set(['wait', 'hold_until']);
const CHECK_NODE_TYPES = new Set(['branch', 'switch']);
const END_NODE_TYPES = new Set(['noop', 'stop_and_error']);
const ROUTING_NODE_TYPES = new Set(['branch', 'switch', 'approval', 'hold_until']);

const ROLE_LABELS: Readonly<Record<ExecutionStepRole, string>> = {
  trigger: 'Start',
  check: 'Check',
  wait: 'Wait',
  rule: 'Rule',
  approval: 'Approval',
  message: 'Message',
  action: 'Action',
  end: 'End',
};

const PORT_LABELS: Readonly<Record<string, string>> = {
  true: 'Yes',
  false: 'No',
  approved: 'Approved',
  rejected: 'Declined',
  expired: 'No answer',
  matched: 'It happened',
  timeout: 'Time ran out',
  default: 'Anything else',
  error: 'If it fails',
  out: 'Next',
  item: 'Each item',
  done: 'When all are done',
  after_loop: 'When all are done',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readString(container: Record<string, unknown> | null | undefined, keys: readonly string[]): string | undefined {
  if (!container) return undefined;
  for (const key of keys) {
    if (!Object.hasOwn(container, key)) continue;
    const raw = container[key];
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return undefined;
}

function readFiniteNumber(
  container: Record<string, unknown> | null | undefined,
  keys: readonly string[],
): number | undefined {
  if (!container) return undefined;
  for (const key of keys) {
    if (!Object.hasOwn(container, key)) continue;
    const raw = container[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && /^-?\d+(?:\.\d+)?$/.test(raw.trim())) {
      const parsed = Number(raw.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function readIntegerCents(
  container: Record<string, unknown> | null | undefined,
  keys: readonly string[],
): number | undefined {
  if (!container) return undefined;
  for (const key of keys) {
    if (!Object.hasOwn(container, key)) continue;
    const raw = container[key];
    if (typeof raw === 'number' && Number.isSafeInteger(raw)) return raw;
    if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
      const parsed = Number(raw.trim());
      if (Number.isSafeInteger(parsed)) return parsed;
    }
  }
  return undefined;
}

interface FlattenedGraph {
  readonly triggerId?: string;
  readonly nodesById: Map<string, StudioNode>;
  readonly orderedNodeIds: string[];
  readonly edges: StudioEdge[];
  readonly outgoingByFrom: Map<string, StudioEdge[]>;
  readonly incomingByTo: Map<string, StudioEdge[]>;
}

function flattenFlowGraph(definition: StudioFlow | null | undefined): FlattenedGraph {
  const nodesById = new Map<string, StudioNode>();
  const orderedNodeIds: string[] = [];
  const edges: StudioEdge[] = [];

  if (definition) {
    if (definition.trigger?.id) {
      nodesById.set(definition.trigger.id, definition.trigger);
      orderedNodeIds.push(definition.trigger.id);
    }

    const visitNodes = (nodes: readonly StudioNode[] | undefined) => {
      if (!Array.isArray(nodes)) return;
      for (const node of nodes) {
        if (!node || typeof node.id !== 'string' || !node.id) continue;
        if (!nodesById.has(node.id)) {
          nodesById.set(node.id, node);
          orderedNodeIds.push(node.id);
        }
        const body = isRecord(node.body) ? node.body : null;
        if (body) {
          if (Array.isArray(body.nodes)) visitNodes(body.nodes as StudioNode[]);
          if (Array.isArray(body.edges)) {
            for (const edge of body.edges as StudioEdge[]) {
              if (edge && typeof edge.from === 'string' && typeof edge.to === 'string') {
                edges.push(edge);
              }
            }
          }
        } else if (Array.isArray(node.body)) {
          visitNodes(node.body as StudioNode[]);
        }
        const subflow = isRecord(node.subflow) ? node.subflow : null;
        if (subflow) {
          if (Array.isArray(subflow.nodes)) visitNodes(subflow.nodes as StudioNode[]);
          if (Array.isArray(subflow.edges)) {
            for (const edge of subflow.edges as StudioEdge[]) {
              if (edge && typeof edge.from === 'string' && typeof edge.to === 'string') {
                edges.push(edge);
              }
            }
          }
        }
      }
    };

    visitNodes(definition.nodes);
    if (Array.isArray(definition.edges)) {
      for (const edge of definition.edges) {
        if (edge && typeof edge.from === 'string' && typeof edge.to === 'string') {
          edges.push(edge);
        }
      }
    }
  }

  const outgoingByFrom = new Map<string, StudioEdge[]>();
  const incomingByTo = new Map<string, StudioEdge[]>();
  for (const edge of edges) {
    const outList = outgoingByFrom.get(edge.from) ?? [];
    outList.push(edge);
    outgoingByFrom.set(edge.from, outList);

    const inList = incomingByTo.get(edge.to) ?? [];
    inList.push(edge);
    incomingByTo.set(edge.to, inList);
  }

  return {
    ...(definition?.trigger?.id ? { triggerId: definition.trigger.id } : {}),
    nodesById,
    orderedNodeIds,
    edges,
    outgoingByFrom,
    incomingByTo,
  };
}

function classifyRole(
  nodeId: string,
  nodeType: string,
  node: StudioNode | undefined,
  graph: FlattenedGraph,
): ExecutionStepRole {
  if (graph.triggerId === nodeId || nodeType === 'trigger' || nodeType === 'webhook' || nodeType === 'schedule' || nodeType === 'connections_event' || nodeType === 'manual' || nodeType === 'form' || nodeType === 'chat' || nodeType === 'email' || nodeType === 'poll') {
    return 'trigger';
  }
  if (CHECK_NODE_TYPES.has(nodeType)) return 'check';
  if (WAIT_NODE_TYPES.has(nodeType)) return 'wait';
  if (nodeType === 'approval') return 'approval';
  if (END_NODE_TYPES.has(nodeType)) return 'end';
  if (RULE_NODE_TYPES.has(nodeType)) return 'rule';
  const tool = typeof node?.tool === 'string' ? node.tool : '';
  if (tool.startsWith('campaigns_') || tool.startsWith('campaigns.')) return 'message';
  return 'action';
}

function nodeTitle(nodeId: string, node: StudioNode | undefined): string {
  if (typeof node?.title === 'string' && node.title.trim()) return node.title.trim();
  if (typeof node?.name === 'string' && node.name.trim()) return node.name.trim();
  return stepName(nodeId);
}

function portLabel(port: string, node: StudioNode | undefined): string {
  if (node?.type === 'switch' && Array.isArray(node.cases)) {
    const matched = (node.cases as unknown[]).find(
      item => isRecord(item) && (item.port === port || item.name === port || item.id === port),
    );
    if (isRecord(matched)) {
      const label = readString(matched, ['label', 'title', 'name']);
      if (label) return label;
    }
  }
  return PORT_LABELS[port] ?? stepName(port);
}

export function formatDebuggerDuration(durationMs: number | undefined): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return '—';
  }
  if (durationMs === 0) return '0 ms';
  if (durationMs < 1000) return `${Math.round(durationMs)} ms`;
  return durationText(durationMs);
}

function isDisablingErrorRouteConfig(node: StudioNode | undefined): boolean {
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

function classifyStepStatus(
  step: StudioRunStep,
  index: number,
  steps: readonly StudioRunStep[],
): {
  readonly status: ExecutionDebuggerStatus;
  readonly statusLabel: ExecutionDebuggerStatusLabel;
  readonly succeededAfterRetry: boolean;
} {
  const attempt = typeof step.attempt === 'number' && Number.isInteger(step.attempt) && step.attempt > 0
    ? step.attempt
    : 1;
  const hasLaterAttemptSameNode = steps.slice(index + 1).some(later => later.nodeId === step.nodeId);
  const hasEarlierAttemptSameNode = steps.slice(0, index).some(earlier => earlier.nodeId === step.nodeId);

  if (step.status === 'retried') {
    return { status: 'retried', statusLabel: 'Retried', succeededAfterRetry: false };
  }
  if (step.status === 'waiting_approval') {
    return { status: 'waiting_approval', statusLabel: 'Waiting approval', succeededAfterRetry: false };
  }
  if (step.status === 'skipped' || step.status === 'not_reached') {
    return { status: 'skipped', statusLabel: 'Skipped', succeededAfterRetry: false };
  }
  if (step.status === 'cancelled') {
    return { status: 'cancelled', statusLabel: 'Cancelled', succeededAfterRetry: false };
  }
  if (step.status === 'running' || step.status === 'pending' || step.status === 'queued' || step.status === 'waiting') {
    return { status: 'running', statusLabel: 'Running', succeededAfterRetry: false };
  }
  if (step.status === 'failed' || step.status === 'timed_out') {
    if (hasLaterAttemptSameNode) {
      return { status: 'retried', statusLabel: 'Retried', succeededAfterRetry: false };
    }
    return { status: 'failed', statusLabel: 'Failed', succeededAfterRetry: false };
  }
  if (step.status === 'succeeded' || step.status === 'completed') {
    if (attempt > 1 && !hasEarlierAttemptSameNode) {
      return { status: 'retried', statusLabel: 'Retried', succeededAfterRetry: true };
    }
    return {
      status: 'succeeded',
      statusLabel: 'Succeeded',
      succeededAfterRetry: attempt > 1 || hasEarlierAttemptSameNode,
    };
  }
  return { status: 'running', statusLabel: 'Running', succeededAfterRetry: false };
}

function classifyStepProvenance(
  step: StudioRunStep,
  run: StudioRun,
): {
  readonly provenance: ExecutionStepProvenance;
  readonly provenanceLabel: ExecutionStepProvenanceLabel;
  readonly dryRunProvenance: DryRunProvenanceInfo | null;
} {
  const dryRunProvenance =
    run.dryRun && (step.status === 'succeeded' || step.status === 'skipped')
      ? classifyDryRunStepProvenance(step, run)
      : null;

  if (step.usedPinData === true) {
    return { provenance: 'pinned', provenanceLabel: 'Pinned', dryRunProvenance };
  }
  if (run.dryRun) {
    return { provenance: 'dry_run', provenanceLabel: 'Dry-run', dryRunProvenance };
  }
  if (isStepSimulated(step)) {
    return { provenance: 'simulated_demo', provenanceLabel: 'Simulated (Demo)', dryRunProvenance };
  }
  return { provenance: 'live', provenanceLabel: 'Live', dryRunProvenance };
}

function buildStepIoSnapshot(step: StudioRunStep): ExecutionStepIoSnapshot {
  const inputState: 'present' | 'missing' = step.input !== undefined ? 'present' : 'missing';
  const outputState: ExecutionPayloadState = step.outputCleared
    ? 'cleared'
    : step.outputTruncated && step.output === undefined
      ? 'truncated'
      : step.output !== undefined
        ? 'present'
        : 'missing';

  if (outputState === 'cleared') {
    return {
      inputState,
      outputState,
      input: step.input,
      output: undefined,
      diffAvailable: false,
      diffStats: null,
      diffTruncated: false,
      totalChanges: 0,
      summaryText: 'Output was cleared; diff unavailable.',
    };
  }

  if (outputState === 'truncated') {
    return {
      inputState,
      outputState,
      input: step.input,
      output: undefined,
      diffAvailable: false,
      diffStats: null,
      diffTruncated: true,
      totalChanges: 0,
      summaryText: 'Output omitted because it exceeded the size limit.',
    };
  }

  if (inputState === 'missing' && outputState === 'missing') {
    return {
      inputState,
      outputState,
      input: undefined,
      output: undefined,
      diffAvailable: false,
      diffStats: null,
      diffTruncated: false,
      totalChanges: 0,
      summaryText: 'No input or output recorded.',
    };
  }

  const diff = diffJsonTree(step.input, step.output);
  const totalChanges = diff.stats.added + diff.stats.removed + diff.stats.changed;
  let summaryText: string;
  if (inputState === 'missing') {
    summaryText = 'No input recorded; output recorded.';
  } else if (outputState === 'missing') {
    summaryText = 'Input recorded; no output recorded.';
  } else if (totalChanges === 0) {
    summaryText = 'Input and output match.';
  } else {
    const parts: string[] = [];
    if (diff.stats.added > 0) parts.push(`${diff.stats.added} added`);
    if (diff.stats.removed > 0) parts.push(`${diff.stats.removed} removed`);
    if (diff.stats.changed > 0) parts.push(`${diff.stats.changed} changed`);
    summaryText = parts.join(', ');
  }

  return {
    inputState,
    outputState,
    input: step.input,
    output: step.output,
    diffAvailable: true,
    diffStats: diff.stats,
    diffTruncated: diff.truncated,
    totalChanges,
    summaryText,
  };
}

function extractApprovalReceipt(
  step: StudioRunStep,
  node: StudioNode | undefined,
  run: StudioRun,
): ExecutionApprovalReceipt | null {
  const nodeType = step.type ?? node?.type;
  const output = isRecord(step.output) ? step.output : null;
  const input = isRecord(step.input) ? step.input : null;
  const warrant = output && isRecord(output.warrant) ? output.warrant : null;

  const isApprovalStep =
    nodeType === 'approval' ||
    step.status === 'waiting_approval' ||
    Boolean(warrant) ||
    Boolean(step.actionId && (output?.decision !== undefined || run.pendingActionId === step.actionId));

  if (!isApprovalStep) return null;

  const actionId =
    step.actionId ??
    readString(warrant, ['actionId', 'action_id']) ??
    readString(output, ['actionId', 'action_id']) ??
    readString(input, ['actionId', 'action_id']) ??
    (step.status === 'waiting_approval' ? run.pendingActionId : undefined);

  const warrantId =
    readString(warrant, ['warrantId', 'warrant_id', 'id']) ??
    readString(output, ['warrantId', 'warrant_id']);

  const rawDecision = (
    readString(output, ['decision', 'outcome']) ??
    readString(warrant, ['decision', 'status']) ??
    ''
  ).toLowerCase();

  let decision: ApprovalDecisionState = 'unknown';
  if (step.status === 'waiting_approval' || rawDecision === 'pending' || output?.pendingApproval === true) {
    decision = 'pending';
  } else if (rawDecision === 'approved' || rawDecision === 'approve') {
    decision = 'approved';
  } else if (rawDecision === 'rejected' || rawDecision === 'declined' || rawDecision === 'decline' || rawDecision === 'denied') {
    decision = 'declined';
  } else if (rawDecision === 'expired' || step.status === 'expired') {
    decision = 'expired';
  } else if (step.status === 'succeeded' && warrant) {
    decision = 'approved';
  }

  const decisionLabels: Readonly<Record<ApprovalDecisionState, ExecutionApprovalReceipt['decisionLabel']>> = {
    approved: 'Approved',
    declined: 'Declined',
    expired: 'Expired',
    pending: 'Pending approval',
    unknown: 'Unknown',
  };

  const approver =
    readString(output, ['approvedBy', 'approved_by', 'decidedBy', 'decided_by', 'approver', 'actor']) ??
    readString(warrant, ['approvedBy', 'approved_by', 'decidedBy', 'decided_by', 'approver', 'actor']);

  const signer =
    readString(warrant, ['signer', 'keyId', 'key_id', 'issuer']) ??
    readString(output, ['signer', 'keyId', 'key_id']);

  const expiresAt =
    readString(warrant, ['expiresAt', 'expires_at']) ??
    readString(output, ['expiresAt', 'expires_at']) ??
    readString(input, ['expiresAt', 'expires_at']);

  const expiresInSec =
    readFiniteNumber(warrant, ['expiresInSec', 'expires_in_sec']) ??
    readFiniteNumber(output, ['expiresInSec', 'expires_in_sec']) ??
    readFiniteNumber(node, ['expiresInSec', 'expires_in_sec']);

  const currency =
    readString(warrant, ['currency']) ??
    readString(output, ['currency', 'capturable_currency', 'presentment_currency']) ??
    readString(input, ['currency', 'capturable_currency', 'presentment_currency']) ??
    (typeof node?.currency === 'string' ? node.currency : undefined);

  const amountCents =
    readIntegerCents(warrant, ['amountCents', 'amount_cents', 'total_cents']) ??
    readIntegerCents(output, ['amountCents', 'amount_cents', 'total_cents']) ??
    readIntegerCents(input, ['amountCents', 'amount_cents', 'total_cents']) ??
    readIntegerCents(node, ['amountCents', 'amount_cents']);

  const amountRaw =
    readString(warrant, ['amount']) ??
    readString(output, ['amount', 'capturable_amount', 'total_price']) ??
    readString(input, ['amount', 'capturable_amount', 'total_price']);

  let amountDisplay: string | undefined;
  if (amountCents !== undefined) {
    amountDisplay = displayValue('amount_cents', amountCents, currency);
  } else if (amountRaw !== undefined) {
    amountDisplay = currency ? `${amountRaw} ${currency}` : amountRaw;
  }

  const ledgerAction =
    readString(warrant, ['ledgerAction', 'ledger_action', 'action']) ??
    readString(output, ['ledgerAction', 'ledger_action']) ??
    readString(node, ['ledgerAction', 'ledger_action']);

  const risk =
    readString(warrant, ['risk']) ??
    readString(output, ['risk', 'risk_level']) ??
    readString(input, ['risk', 'risk_level']) ??
    readString(node, ['risk']);

  const receiptId =
    step.receiptId ??
    readString(warrant, ['receiptId', 'receipt_id']) ??
    readString(output, ['receiptId', 'receipt_id']);

  return {
    ...(actionId ? { actionId } : {}),
    ...(warrantId ? { warrantId } : {}),
    decision,
    decisionLabel: decisionLabels[decision],
    ...(approver ? { approver } : {}),
    ...(signer ? { signer } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(expiresInSec !== undefined ? { expiresInSec } : {}),
    ...(amountCents !== undefined ? { amountCents } : {}),
    ...(amountRaw !== undefined ? { amountRaw } : {}),
    ...(currency ? { currency } : {}),
    ...(amountDisplay ? { amountDisplay } : {}),
    ...(ledgerAction ? { ledgerAction } : {}),
    ...(risk ? { risk } : {}),
    ...(receiptId ? { receiptId } : {}),
  };
}

function buildPinnedVersionInfo(input: BuildExecutionDebuggerInput): ExecutionPinnedVersionInfo {
  const pinnedVersionId = input.run.flowVersionId ?? input.pinnedVersion?.id;
  const pinnedVersionNumber = input.pinnedVersion?.version;
  const currentPublishedVersionNumber = input.currentPublishedVersion;
  const currentPublishedVersionId = input.currentPublishedVersionId;

  const differsByNumber =
    pinnedVersionNumber !== undefined &&
    currentPublishedVersionNumber !== undefined &&
    pinnedVersionNumber !== currentPublishedVersionNumber;

  const differsById =
    Boolean(pinnedVersionId) &&
    Boolean(currentPublishedVersionId) &&
    pinnedVersionId !== currentPublishedVersionId;

  const differsFromPublished = differsByNumber || (!differsByNumber && pinnedVersionNumber === undefined && differsById);

  let badgeLabel: string;
  let replaySafetyNote: string;

  if (pinnedVersionNumber !== undefined && currentPublishedVersionNumber !== undefined) {
    if (differsFromPublished) {
      badgeLabel = `Pinned v${pinnedVersionNumber} (v${currentPublishedVersionNumber} live)`;
      replaySafetyNote = `This run is pinned to version ${pinnedVersionNumber} while version ${currentPublishedVersionNumber} is published. Replaying uses pinned version ${pinnedVersionNumber} to preserve immutable replay compatibility.`;
    } else {
      badgeLabel = `Pinned v${pinnedVersionNumber} (live)`;
      replaySafetyNote = `This run executed on pinned version ${pinnedVersionNumber}, which matches the current published version.`;
    }
  } else if (pinnedVersionNumber !== undefined) {
    badgeLabel = `Pinned v${pinnedVersionNumber}`;
    replaySafetyNote = `This run executed on pinned version ${pinnedVersionNumber}. Replaying stays pinned to this snapshot.`;
  } else if (pinnedVersionId) {
    if (differsFromPublished) {
      badgeLabel = `Pinned ${pinnedVersionId} (differs from live)`;
      replaySafetyNote = `This run is pinned to version snapshot ${pinnedVersionId}, which differs from the currently published version. Replaying preserves the pinned snapshot.`;
    } else {
      badgeLabel = `Pinned ${pinnedVersionId}`;
      replaySafetyNote = `This run is pinned to version snapshot ${pinnedVersionId} for immutable replay safety.`;
    }
  } else {
    badgeLabel = 'Version unavailable';
    replaySafetyNote = 'No pinned flow version ID was recorded on this run.';
  }

  return {
    ...(pinnedVersionId ? { pinnedVersionId } : {}),
    ...(pinnedVersionNumber !== undefined ? { pinnedVersionNumber } : {}),
    ...(currentPublishedVersionId ? { currentPublishedVersionId } : {}),
    ...(currentPublishedVersionNumber !== undefined ? { currentPublishedVersionNumber } : {}),
    differsFromPublished,
    badgeLabel,
    replaySafetyNote,
  };
}

function resolveStepRoutingOutcome(
  step: StudioRunStep,
  index: number,
  steps: readonly StudioRunStep[],
  node: StudioNode | undefined,
  graph: FlattenedGraph,
  executedNodeIds: ReadonlySet<string>,
  run: StudioRun,
): ExecutionRoutingOutcome | null {
  const nodeType = node?.type ?? step.type;
  const outgoing = graph.outgoingByFrom.get(step.nodeId) ?? [];
  const nextDifferentStep = steps.slice(index + 1).find(later => later.nodeId !== step.nodeId);
  const output = isRecord(step.output) ? step.output : null;

  if (step.status === 'failed' || step.status === 'timed_out') {
    if (steps.slice(index + 1).some(later => later.nodeId === step.nodeId)) {
      return null;
    }
    const errorEdges = outgoing.filter(edge => edge.port === 'error');
    const reachedErrorEdge = errorEdges.find(
      edge => edge.to !== step.nodeId && executedNodeIds.has(edge.to),
    );
    const explicitRoutedTo = readString(output, ['errorRoutedToStepId', 'error_routed_to_step_id']);
    const graphValidatedRoute =
      Boolean(reachedErrorEdge) && !isDisablingErrorRouteConfig(node);

    if (explicitRoutedTo || graphValidatedRoute) {
      const targetNodeId = explicitRoutedTo ?? reachedErrorEdge?.to;
      const targetTitle = targetNodeId ? nodeTitle(targetNodeId, graph.nodesById.get(targetNodeId)) : undefined;
      return {
        kind: 'error_routed',
        label: 'Error routed',
        port: 'error',
        portLabel: portLabel('error', node),
        ...(targetNodeId ? { targetNodeId } : {}),
        ...(targetTitle ? { targetTitle } : {}),
        detail: targetTitle
          ? `Recovered via validated onError edge and routed to ${targetTitle}.`
          : 'Recovered via validated onError route while the workflow continued.',
      };
    }

    const continuedWithoutValidatedEdge =
      Boolean(nextDifferentStep) || run.status === 'succeeded' || run.awaitingApproval === true;
    if (continuedWithoutValidatedEdge) {
      return {
        kind: 'routing_unknown',
        label: 'Routing unknown',
        detail:
          graph.nodesById.size === 0
            ? 'Another step executed after this failure, but the pinned workflow definition is unavailable to confirm an onError edge.'
            : 'Another step executed after this failure without a validated onError edge (possible parallel branch or nested workflow).',
      };
    }
    return null;
  }

  const isRoutingNode =
    (nodeType !== undefined && ROUTING_NODE_TYPES.has(nodeType)) ||
    outgoing.filter(edge => edge.port !== 'error').length > 1;

  if (!isRoutingNode || step.status === 'waiting_approval') return null;

  const nonErrorEdges = outgoing.filter(edge => edge.port !== 'error');
  let takenPort = resolveTakenPort(step, nodeType);

  if (!takenPort && nonErrorEdges.length > 0) {
    const matchedEdge = nonErrorEdges.find(
      edge =>
        (nextDifferentStep && edge.to === nextDifferentStep.nodeId) ||
        executedNodeIds.has(edge.to),
    );
    if (matchedEdge) takenPort = matchedEdge.port;
  }

  if (!takenPort) return null;

  const takenEdge = nonErrorEdges.find(edge => edge.port === takenPort);
  const targetNodeId = takenEdge?.to ?? (nextDifferentStep && nonErrorEdges.length === 0 ? nextDifferentStep.nodeId : undefined);
  const targetTitle = targetNodeId ? nodeTitle(targetNodeId, graph.nodesById.get(targetNodeId)) : undefined;
  const labelText = portLabel(takenPort, node);

  const untakenPorts = [...new Set(
    nonErrorEdges
      .map(edge => edge.port)
      .filter(port => port !== takenPort),
  )];

  return {
    kind: 'branch_taken',
    label: 'Branch taken',
    port: takenPort,
    portLabel: labelText,
    ...(targetNodeId ? { targetNodeId } : {}),
    ...(targetTitle ? { targetTitle } : {}),
    ...(untakenPorts.length > 0 ? { untakenPorts } : {}),
    detail: targetTitle
      ? `Took "${labelText}" path to ${targetTitle}.`
      : `Took "${labelText}" path.`,
  };
}

function resolveUnreachedRoutingOutcome(
  nodeId: string,
  graph: FlattenedGraph,
  executedNodeIds: ReadonlySet<string>,
  takenPortByNode: ReadonlyMap<string, string>,
): ExecutionRoutingOutcome {
  const incoming = graph.incomingByTo.get(nodeId) ?? [];
  const fromUntakenBranch = incoming.find(edge => {
    if (!executedNodeIds.has(edge.from)) return false;
    const taken = takenPortByNode.get(edge.from);
    if (edge.port === 'error') return taken !== 'error';
    return taken !== undefined && taken !== edge.port;
  });

  if (fromUntakenBranch) {
    const sourceNode = graph.nodesById.get(fromUntakenBranch.from);
    const sourceTitle = nodeTitle(fromUntakenBranch.from, sourceNode);
    const pLabel = portLabel(fromUntakenBranch.port, sourceNode);
    return {
      kind: 'not_taken',
      label: 'Not taken',
      port: fromUntakenBranch.port,
      portLabel: pLabel,
      fromNodeId: fromUntakenBranch.from,
      detail: `Skipped because ${sourceTitle} did not take "${pLabel}".`,
    };
  }

  return {
    kind: 'not_taken',
    label: 'Not taken',
    detail: 'Step was not reached during this run.',
  };
}

export function buildExecutionDebuggerTrace(
  input: BuildExecutionDebuggerInput,
): ExecutionDebuggerTrace {
  const { run, steps } = input;
  const definition = input.pinnedDefinition ?? input.pinnedVersion?.definition ?? null;
  const graph = flattenFlowGraph(definition);
  const pinnedVersion = buildPinnedVersionInfo(input);
  const isDryRun = Boolean(run.dryRun);
  const provenance = classifyRunProvenance(run, steps, definition);
  const isSimulatedRun = provenance.mode === 'fully_simulated';

  const executedNodeIds = new Set(steps.map(step => step.nodeId));
  const attemptsByNode = new Map<string, number>();
  for (const step of steps) {
    const recordedAttempt =
      typeof step.attempt === 'number' && Number.isInteger(step.attempt) && step.attempt > 0
        ? step.attempt
        : 1;
    const prev = attemptsByNode.get(step.nodeId) ?? 0;
    attemptsByNode.set(step.nodeId, Math.max(prev + 1, recordedAttempt));
  }

  const takenPortByNode = new Map<string, string>();
  const errorRouteTargetFrom = new Map<string, { readonly fromNodeId: string; readonly fromTitle: string }>();

  const timeline: ExecutionDebuggerStep[] = [];

  steps.forEach((step, index) => {
    const node = graph.nodesById.get(step.nodeId);
    const resolvedType = step.type ?? node?.type ?? 'action';
    const role = classifyRole(step.nodeId, resolvedType, node, graph);
    const title = nodeTitle(step.nodeId, node);
    const attempt =
      typeof step.attempt === 'number' && Number.isInteger(step.attempt) && step.attempt > 0
        ? step.attempt
        : 1;
    const totalAttempts = attemptsByNode.get(step.nodeId) ?? attempt;
    const retryCount = Math.max(0, attempt - 1);
    const { status, statusLabel, succeededAfterRetry } = classifyStepStatus(step, index, steps);
    const { provenance, provenanceLabel, dryRunProvenance } = classifyStepProvenance(step, run);
    const routingOutcome = resolveStepRoutingOutcome(
      step,
      index,
      steps,
      node,
      graph,
      executedNodeIds,
      run,
    );

    if (routingOutcome?.port) {
      takenPortByNode.set(step.nodeId, routingOutcome.port);
    }
    if (routingOutcome?.kind === 'error_routed' && routingOutcome.targetNodeId) {
      errorRouteTargetFrom.set(routingOutcome.targetNodeId, {
        fromNodeId: step.nodeId,
        fromTitle: title,
      });
    }

    const io = buildStepIoSnapshot(step);
    const approvalReceipt = extractApprovalReceipt(step, node, run);
    const operationReceipt = extractOperationReceipt(step, {
      run,
      node,
      ...(pinnedVersion.pinnedVersionNumber !== undefined
        ? { versionNumber: pinnedVersion.pinnedVersionNumber }
        : {}),
    });

    const selectionKey = `${step.nodeId}:${attempt}:${index}`;
    const enteredViaErrorRoute = errorRouteTargetFrom.get(step.nodeId);

    timeline.push({
      selectionKey,
      order: index + 1,
      stepId: step.nodeId,
      title,
      nodeType: resolvedType,
      role,
      roleLabel: ROLE_LABELS[role],
      status,
      statusLabel,
      rawStatus: step.status,
      executed: true,
      attempt,
      retryCount,
      totalAttempts,
      succeededAfterRetry,
      ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
      durationLabel: formatDebuggerDuration(step.durationMs),
      provenance,
      provenanceLabel,
      dryRunProvenance,
      routingOutcome,
      ...(enteredViaErrorRoute ? { enteredViaErrorRoute } : {}),
      io,
      approvalReceipt,
      operationReceipt,
      ...(step.error ? { error: step.error } : {}),
      ...(step.toolName ? { toolName: step.toolName } : typeof node?.tool === 'string' ? { toolName: node.tool } : {}),
      ...(step.actionId ? { actionId: step.actionId } : {}),
      ...(step.receiptId ? { receiptId: step.receiptId } : {}),
    });
  });

  if (definition) {
    const unreachedNodeIds = graph.orderedNodeIds.filter(nodeId => {
      if (nodeId === graph.triggerId) return false;
      if (executedNodeIds.has(nodeId)) return false;
      const node = graph.nodesById.get(nodeId);
      if (!node) return false;
      const hasIncoming = (graph.incomingByTo.get(nodeId)?.length ?? 0) > 0;
      const hasOutgoing = (graph.outgoingByFrom.get(nodeId)?.length ?? 0) > 0;
      if (node.type === 'noop' && !hasIncoming && !hasOutgoing) return false;
      return true;
    });

    for (const nodeId of unreachedNodeIds) {
      const node = graph.nodesById.get(nodeId)!;
      const role = classifyRole(nodeId, node.type, node, graph);
      const routingOutcome = resolveUnreachedRoutingOutcome(
        nodeId,
        graph,
        executedNodeIds,
        takenPortByNode,
      );
      timeline.push({
        selectionKey: `unreached:${nodeId}`,
        order: timeline.length + 1,
        stepId: nodeId,
        title: nodeTitle(nodeId, node),
        nodeType: node.type,
        role,
        roleLabel: ROLE_LABELS[role],
        status: 'skipped',
        statusLabel: 'Skipped',
        rawStatus: 'not_reached',
        executed: false,
        attempt: 0,
        retryCount: 0,
        totalAttempts: 0,
        succeededAfterRetry: false,
        durationLabel: '—',
        provenance: isDryRun ? 'dry_run' : 'live',
        provenanceLabel: isDryRun ? 'Dry-run' : 'Live',
        dryRunProvenance: isDryRun
          ? {
              kind: 'skipped',
              executionKind: 'skipped',
              inconclusive: false,
              label: 'Skipped',
              description: 'Step was not reached along the dry-run path.',
              tone: 'idle',
            }
          : null,
        routingOutcome,
        io: {
          inputState: 'missing',
          outputState: 'missing',
          input: undefined,
          output: undefined,
          diffAvailable: false,
          diffStats: null,
          diffTruncated: false,
          totalChanges: 0,
          summaryText: 'Step was not reached; no input or output recorded.',
        },
        approvalReceipt: null,
        operationReceipt: null,
        ...(typeof node.tool === 'string' ? { toolName: node.tool } : {}),
      });
    }
  }

  let succeededCount = 0;
  let failedCount = 0;
  let waitingApprovalCount = 0;
  let skippedCount = 0;
  let retriedCount = 0;
  let runningCount = 0;
  let cancelledCount = 0;
  let branchTakenCount = 0;
  let notTakenCount = 0;
  let errorRoutedCount = 0;
  let routingUnknownCount = 0;
  let simulatedCount = 0;
  let approvalCount = 0;
  let summedDuration = 0;
  let hasAnyDuration = false;

  for (const entry of timeline) {
    if (entry.status === 'succeeded') succeededCount += 1;
    else if (entry.status === 'failed') failedCount += 1;
    else if (entry.status === 'waiting_approval') waitingApprovalCount += 1;
    else if (entry.status === 'skipped') skippedCount += 1;
    else if (entry.status === 'retried') retriedCount += 1;
    else if (entry.status === 'running') runningCount += 1;
    else if (entry.status === 'cancelled') cancelledCount += 1;

    if (entry.routingOutcome?.kind === 'branch_taken') branchTakenCount += 1;
    else if (entry.routingOutcome?.kind === 'not_taken') notTakenCount += 1;
    else if (entry.routingOutcome?.kind === 'error_routed') errorRoutedCount += 1;
    else if (entry.routingOutcome?.kind === 'routing_unknown') routingUnknownCount += 1;

    if (entry.provenance === 'simulated_demo') simulatedCount += 1;
    if (entry.approvalReceipt) approvalCount += 1;
    if (typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs)) {
      summedDuration += entry.durationMs;
      hasAnyDuration = true;
    }
  }

  const totalDurationMs =
    typeof run.durationMs === 'number' && Number.isFinite(run.durationMs)
      ? run.durationMs
      : hasAnyDuration
        ? summedDuration
        : undefined;

  return {
    runId: run.id,
    flowSlug: run.flowSlug,
    runStatus: run.status,
    isDryRun,
    isSimulatedRun,
    provenanceMode: provenance.mode,
    provenance,
    pinnedVersion,
    timeline,
    summary: {
      totalSteps: timeline.length,
      executedSteps: steps.length,
      succeededCount,
      failedCount,
      waitingApprovalCount,
      skippedCount,
      retriedCount,
      runningCount,
      cancelledCount,
      branchTakenCount,
      notTakenCount,
      errorRoutedCount,
      routingUnknownCount,
      simulatedCount,
      approvalCount,
      ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
      totalDurationLabel: formatDebuggerDuration(totalDurationMs),
    },
  };
}
