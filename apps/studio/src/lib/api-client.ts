import { normalizeProvenanceBundle } from './wave5c-api';
import { scanRawSecrets } from '@archwayai/flows-config';
import { normalizeConnectToolsDiscoveryPayload } from './capabilities';
import { layoutTemplateCopy, stampNewFlowDirection } from './graph';
import { getStudioTemplate } from './standalone-catalog';
import { fetchFlowAnalytics, fetchFlowOverlaps, runFlowServerAudit } from './insights-api';
import { hasSimulatedOutputMarker, parseStepChildProvenance } from './run-provenance';
import { RECONCILIATION_CATEGORY_SPECS } from './reconciliation-queue';
import {
  normalizeSimulationPayload,
  parseSimulationExecutionKind,
  parseUniqueStringArray,
} from './test-results';
import type {
  DryRunSimulationResult,
  ExtensionManifest,
  HumanApprovalResult,
  MintedTriggerEndpoint,
  SingleStepSimulationResult,
  StartFlowRunResult,
  StudioBlobUploadResult,
  StudioConnectToolsDiscovery,
  StudioCopilotDraftRequest,
  StudioCopilotDraftResponse,
  StudioDataSource,
  StudioFlow,
  StudioFlowVersion,
  StudioObservedSchemas,
  StudioLastRun,
  StudioReconciliationPage,
  StudioRun,
  StudioRunReconciliationIssueItem,
  StudioRunReconciliationResolution,
  StudioRunReconciliationSummary,
  StudioRunStep,
  StudioRunStreamHandlers,
  StudioSingleStepSimulationResult,
  StudioTriggerSummary,
  TriggerEndpointKind,
  PersistedStepProvenance,
  ReconciliationPriority,
  RunProvenanceMode,
} from './types';

function safeBase(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(raw)) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
    return url;
  } catch { return null; }
}
function safeSegment(value: string, label: string): string {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(value) || value === '.' || value.includes('..') || value.includes('/')) throw new Error(`Invalid ${label}`);
  return encodeURIComponent(value);
}
function appendPath(base: URL, path: string): string {
  return `${base.origin}${base.pathname.replace(/\/+$/, '')}${path}`;
}
export function buildActionLedgerUrl(baseUrl: string, actionId: string): string | null {
  const base = safeBase(baseUrl);
  if (!base || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(actionId) || actionId.includes('..')) return null;
  return appendPath(base, `/requests/${encodeURIComponent(actionId)}`);
}
export function buildConnectKeysUrl(connectConsoleUrl: string): string | null {
  const base = safeBase(connectConsoleUrl);
  return base ? appendPath(base, '/connect/keys') : null;
}
export class FlowsApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: unknown,
    public readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = 'FlowsApiError';
  }
}
export class ReplayConflictError extends FlowsApiError {
  readonly code = 'REPLAY_NON_IDEMPOTENT_REFUSED';
  readonly reason?: string;
  constructor(public readonly blockedNodes: string[], body: unknown, reason?: string) {
    super(reason || 'Replay blocked by non-idempotent nodes', 409, body);
    this.name = 'ReplayConflictError';
    if (reason) this.reason = reason;
  }
}
export const REQUEST_REFUSED = 'The server refused this request.';
const NO_ANSWER = 'The server is not answering. Try again in a moment.';
const MESSAGE_BY_CODE = new Map([
  ['upstream_unavailable', NO_ANSWER],
  ['internal', NO_ANSWER],
  ['unavailable', NO_ANSWER],
  ['flows_api_not_configured', 'No server is set for this site. An administrator sets ARCHWAY_FLOWS_API_URL.'],
  ['console_auth_unavailable', 'Archway Console is not answering, so your sign-in cannot be checked. Try again in a moment.'],
  ['unauthorized', 'You are not signed in, or your sign-in has ended. Sign in again.'],
  ['forbidden', 'You do not have access to this.'],
]);
function errorMessage(status: number, body: unknown): string {
  if (!object(body)) return status >= 500 ? NO_ANSWER : `The server refused this request (${status}).`;
  const said = String(body.message ?? body.error ?? body.code ?? REQUEST_REFUSED);
  return MESSAGE_BY_CODE.get(said) ?? said;
}
type ApiRecord = Record<string, unknown>;
type Fetch = typeof fetch;
const object = (x: unknown): x is ApiRecord => typeof x === 'object' && x !== null && !Array.isArray(x);
const str = (x: unknown): string | undefined => typeof x === 'string' ? x : undefined;
function apiTrigger(value: unknown): StudioTriggerSummary | undefined {
  if (!object(value) || !str(value.type)) return undefined;
  return {
    type: String(value.type),
    ...(str(value.event_name) ? { eventName: String(value.event_name) } : {}),
    ...(str(value.provider) ? { provider: String(value.provider) } : {}),
  };
}
function apiLastRun(value: unknown): StudioLastRun | null | undefined {
  if (value === null) return null;
  if (!object(value) || !str(value.id) || !str(value.status)) return undefined;
  const hasSimulatedSteps =
    value.has_simulated_steps === true || value.hasSimulatedSteps === true
      ? true
      : value.has_simulated_steps === false || value.hasSimulatedSteps === false
        ? false
        : undefined;
  return {
    id: String(value.id),
    status: String(value.status),
    ...(str(value.started_at) ? { startedAt: String(value.started_at) } : {}),
    ...(str(value.finished_at) ? { finishedAt: String(value.finished_at) } : {}),
    ...(str(value.error_summary) ? { errorSummary: String(value.error_summary) } : {}),
    ...(value.awaiting_approval === true ? { awaitingApproval: true } : {}),
    ...(hasSimulatedSteps !== undefined
      ? { has_simulated_steps: hasSimulatedSteps, hasSimulatedSteps }
      : {}),
  };
}
function apiProvenanceMode(value: unknown): RunProvenanceMode | undefined {
  if (
    value === 'fully_simulated' ||
    value === 'fully_live' ||
    value === 'mixed' ||
    value === 'none' ||
    value === 'unknown'
  ) {
    return value;
  }
  return undefined;
}
function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}
function nullableStr(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}
function apiStepProvenance(value: unknown): PersistedStepProvenance | undefined {
  if (
    value === 'simulated' ||
    value === 'live' ||
    value === 'unattested' ||
    value === 'internal'
  ) {
    return value;
  }
  return undefined;
}
function apiReconciliationIssueItem(value: unknown): StudioRunReconciliationIssueItem | null {
  if (!object(value)) return null;
  const issueKey = nullableStr(value.issue_key ?? value.issueKey);
  const category = nullableStr(value.category);
  const stepId = nullableStr(value.step_id ?? value.stepId);
  const evidenceDigest = nullableStr(value.evidence_digest ?? value.evidenceDigest);
  if (!issueKey || !category || !stepId || !evidenceDigest) return null;
  const rawRes = value.resolution;
  let resolution: StudioRunReconciliationIssueItem['resolution'] = null;
  if (object(rawRes)) {
    const resolvedAt = nullableStr(rawRes.resolved_at ?? rawRes.resolvedAt);
    const resolvedBy = nullableStr(rawRes.resolved_by ?? rawRes.resolvedBy);
    if (resolvedAt && resolvedBy) {
      resolution = {
        resolvedAt,
        resolvedBy,
        note: nullableStr(rawRes.note),
      };
    }
  }
  const resolved = value.resolved === true && resolution !== null;
  return {
    issueKey,
    category,
    stepId,
    nodeId: nullableStr(value.node_id ?? value.nodeId),
    stepRecordId: nullableStr(value.step_record_id ?? value.stepRecordId),
    ledgerActionId: nullableStr(value.ledger_action_id ?? value.ledgerActionId),
    evidenceDigest,
    detailKind: nullableStr(value.detail_kind ?? value.detailKind),
    settlementStatus: nullableStr(value.settlement_status ?? value.settlementStatus),
    receiptId: nullableStr(value.receipt_id ?? value.receiptId),
    toolName: nullableStr(value.tool_name ?? value.toolName),
    errorSummary: nullableStr(value.error_summary ?? value.errorSummary),
    resolved,
    resolution: resolved ? resolution : null,
  };
}
function apiReconciliationResolution(value: unknown): StudioRunReconciliationResolution | null | undefined {
  if (value === null) return null;
  if (!object(value)) return undefined;
  const resolvedAt = nullableStr(value.resolvedAt ?? value.resolved_at);
  const resolvedBy = nullableStr(value.resolvedBy ?? value.resolved_by);
  if (!resolvedAt || !resolvedBy) return undefined;
  const issueKey = nullableStr(value.issueKey ?? value.issue_key);
  const evidenceDigest = nullableStr(value.evidenceDigest ?? value.evidence_digest);
  return {
    ...(issueKey ? { issueKey } : {}),
    ...(evidenceDigest ? { evidenceDigest } : {}),
    resolvedAt,
    resolvedBy,
    note: nullableStr(value.note ?? value.resolution_note),
    stepId: nullableStr(value.stepId ?? value.step_id),
    category: nullableStr(value.category),
    ...(typeof value.already_resolved === 'boolean' ? { alreadyResolved: value.already_resolved } : {}),
  };
}
function apiReconciliationSummary(value: unknown): StudioRunReconciliationSummary | undefined {
  if (!object(value)) return undefined;
  const provenanceMode = apiProvenanceMode(value.provenance_mode ?? value.provenanceMode) ?? 'unknown';
  const rawItems = Array.isArray(value.items) ? value.items : null;
  const items = rawItems
    ? rawItems.map(apiReconciliationIssueItem).filter((item): item is StudioRunReconciliationIssueItem => item !== null)
    : undefined;
  const rawUnresolved = Array.isArray(value.unresolved_items ?? value.unresolvedItems)
    ? ((value.unresolved_items ?? value.unresolvedItems) as unknown[])
    : null;
  const unresolvedItems = rawUnresolved
    ? rawUnresolved.map(apiReconciliationIssueItem).filter((item): item is StudioRunReconciliationIssueItem => item !== null)
    : items
      ? items.filter(item => !item.resolved)
      : undefined;
  const rawResolved = Array.isArray(value.resolved_items ?? value.resolvedItems)
    ? ((value.resolved_items ?? value.resolvedItems) as unknown[])
    : null;
  const resolvedItems = rawResolved
    ? rawResolved.map(apiReconciliationIssueItem).filter((item): item is StudioRunReconciliationIssueItem => item !== null)
    : items
      ? items.filter(item => item.resolved)
      : undefined;
  const resolvedAt = nullableStr(value.resolved_at ?? value.resolvedAt);
  const resolvedBy = nullableStr(value.resolved_by ?? value.resolvedBy);
  const resolved = items
    ? items.length > 0 && (unresolvedItems?.length ?? 0) === 0
    : value.resolved === true || Boolean(resolvedAt && resolvedBy);
  return {
    paymentReconciliationCount: nonNegInt(value.payment_reconciliation_count ?? value.paymentReconciliationCount),
    firstPaymentStepId: nullableStr(value.first_payment_step_id ?? value.firstPaymentStepId),
    firstPaymentSettlementStatus: nullableStr(
      value.first_payment_settlement_status ?? value.firstPaymentSettlementStatus,
    ),
    firstPaymentReceiptId: nullableStr(value.first_payment_receipt_id ?? value.firstPaymentReceiptId),
    truncatedFulfillmentCount: nonNegInt(value.truncated_fulfillment_count ?? value.truncatedFulfillmentCount),
    firstTruncatedStepId: nullableStr(value.first_truncated_step_id ?? value.firstTruncatedStepId),
    manualReviewRoutingCount: nonNegInt(
      value.manual_review_routing_count ?? value.manualReviewRoutingCount,
    ),
    firstManualReviewRoutingStepId: nullableStr(
      value.first_manual_review_routing_step_id ?? value.firstManualReviewRoutingStepId,
    ),
    expiredApprovalCount: nonNegInt(value.expired_approval_count ?? value.expiredApprovalCount),
    firstExpiredApprovalStepId: nullableStr(
      value.first_expired_approval_step_id ?? value.firstExpiredApprovalStepId,
    ),
    declinedApprovalCount: nonNegInt(value.declined_approval_count ?? value.declinedApprovalCount),
    firstDeclinedApprovalStepId: nullableStr(
      value.first_declined_approval_step_id ?? value.firstDeclinedApprovalStepId,
    ),
    routedErrorCount: nonNegInt(value.routed_error_count ?? value.routedErrorCount),
    firstRoutedErrorStepId: nullableStr(value.first_routed_error_step_id ?? value.firstRoutedErrorStepId),
    firstRoutedErrorToolName: nullableStr(value.first_routed_error_tool_name ?? value.firstRoutedErrorToolName),
    recordedStepCount: nonNegInt(value.recorded_step_count ?? value.recordedStepCount),
    simulatedStepCount: nonNegInt(value.simulated_step_count ?? value.simulatedStepCount),
    liveStepCount: nonNegInt(value.live_step_count ?? value.liveStepCount),
    unattestedExternalStepCount: nonNegInt(
      value.unattested_external_step_count ?? value.unattestedExternalStepCount,
    ),
    provenanceMode,
    ...(items ? { items } : {}),
    ...(unresolvedItems ? { unresolvedItems } : {}),
    ...(resolvedItems ? { resolvedItems } : {}),
    ...(unresolvedItems ? { unresolvedCount: unresolvedItems.length } : {}),
    ...(resolvedItems ? { resolvedCount: resolvedItems.length } : {}),
    resolved,
    resolvedAt,
    resolvedBy,
    resolutionNote: nullableStr(value.resolution_note ?? value.resolutionNote),
  };
}
function apiRun(row: ApiRecord): StudioRun {
  const trigger = apiTrigger(row.trigger);
  const startedAt = str(row.started_at); const finishedAt = str(row.finished_at);
  const elapsed = startedAt && finishedAt ? Date.parse(finishedAt) - Date.parse(startedAt) : NaN;
  const flowVersionId = str(row.flow_version_id);
  const isEmbeddedChild = row.is_embedded_child === true;
  const hasSimulatedSteps =
    row.has_simulated_steps === true || row.hasSimulatedSteps === true
      ? true
      : row.has_simulated_steps === false || row.hasSimulatedSteps === false
        ? false
        : undefined;
  const reconciliationSummary = apiReconciliationSummary(
    row.reconciliation_summary ?? row.reconciliationSummary,
  );
  const reconciliationResolution = apiReconciliationResolution(
    row.reconciliation_resolution ?? row.reconciliationResolution,
  );
  const provenanceMode =
    apiProvenanceMode(row.provenance_mode ?? row.provenanceMode) ??
    reconciliationSummary?.provenanceMode;
  return {
    id: String(row.id ?? row.run_record_id ?? row.run_id ?? ''),
    flowSlug: String(row.flow_slug ?? ''),
    ...(flowVersionId ? { flowVersionId } : {}),
    ...(isEmbeddedChild ? { isEmbeddedChild: true } : {}),
    status: String(row.status ?? 'unknown'),
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ...(Number.isFinite(elapsed) && elapsed >= 0 ? { durationMs: elapsed } : {}),
    ...(str(row.error_summary) ? { errorSummary: String(row.error_summary) } : {}),
    ...(str(row.flow_title) ? { flowTitle: String(row.flow_title) } : {}),
    ...(trigger ? { trigger } : {}),
    ...(row.awaiting_approval === true ? { awaitingApproval: true } : {}),
    ...(str(row.pending_action_id) ? { pendingActionId: String(row.pending_action_id) } : {}),
    ...(hasSimulatedSteps !== undefined
      ? { has_simulated_steps: hasSimulatedSteps, hasSimulatedSteps }
      : {}),
    ...(provenanceMode ? { provenanceMode, provenance_mode: provenanceMode } : {}),
    ...(reconciliationSummary ? { reconciliationSummary } : {}),
    ...(reconciliationResolution !== undefined ? { reconciliationResolution } : {}),
  };
}
export function apiStep(row: ApiRecord): StudioRunStep {
  const started = str(row.started_at); const finished = str(row.finished_at);
  const parsedDuration = typeof row.duration_ms === 'number' ? row.duration_ms : typeof row.duration_ms === 'string' && /^\d+$/.test(row.duration_ms) ? Number(row.duration_ms) : NaN;
  const duration = Number.isFinite(parsedDuration) ? parsedDuration : started && finished ? Date.parse(finished) - Date.parse(started) : NaN;
  const parsedAttempt = typeof row.attempt === 'number' && Number.isInteger(row.attempt) && row.attempt > 0
    ? row.attempt
    : typeof row.attempt === 'string' && /^\d+$/.test(row.attempt) && Number(row.attempt) > 0
      ? Number(row.attempt)
      : undefined;
  const rawOutput = row.output_json !== undefined ? row.output_json : row.output;
  const provenance = apiStepProvenance(row.provenance);
  const childProvenance = parseStepChildProvenance(row.child_provenance ?? row.childProvenance);
  const simulated =
    provenance === 'unattested' || provenance === 'internal'
      ? undefined
      : provenance === 'simulated' || row.simulated === true || hasSimulatedOutputMarker(rawOutput)
        ? true
        : provenance === 'live' || row.simulated === false
          ? false
          : undefined;
  return {
    ...(str(row.id) ? { id: String(row.id) } : {}),
    nodeId: String(row.node_id ?? ''),
    ...(parsedAttempt !== undefined ? { attempt: parsedAttempt } : {}),
    ...(str(row.flow_version_id) ? { flowVersionId: String(row.flow_version_id) } : {}),
    ...(str(row.tool_name) ? { toolName: String(row.tool_name) } : {}),
    ...(str(row.type) ? { type: String(row.type) } : {}),
    status: String(row.status ?? ''),
    ...(simulated !== undefined ? { simulated } : {}),
    ...(provenance ? { provenance } : {}),
    ...(childProvenance
      ? {
          childProvenance,
          child_provenance: {
            simulated_count: childProvenance.simulatedCount,
            live_count: childProvenance.liveCount,
            unattested_count: childProvenance.unattestedCount,
          },
        }
      : {}),
    ...(row.output_truncated === true ? { outputTruncated: true } : {}),
    ...(row.output_cleared === true ? { outputCleared: true } : {}),
    ...(str(row.output_blob_ref) ? { outputBlobRef: String(row.output_blob_ref) } : {}),
    ...(row.input_json !== undefined ? { input: row.input_json } : {}),
    ...(row.output_json !== undefined ? { output: row.output_json } : {}),
    ...(Number.isFinite(duration) && duration >= 0 ? { durationMs: duration } : {}),
    ...(str(row.ledger_action_id) ? { actionId: String(row.ledger_action_id) } : {}),
    ...(str(row.ledger_receipt_id) ? { receiptId: String(row.ledger_receipt_id) } : {}),
    ...(str(row.error_summary) ? { error: String(row.error_summary) } : {}),
  };
}
export interface ReconciliationRunsEnvelope {
  runs: ApiRecord[];
  include_resolved?: boolean;
  priority?: ReconciliationPriority;
  has_more: boolean;
  scan_truncated: boolean;
  next_cursor: string | null;
}

const ALLOWED_RECONCILIATION_CATEGORIES = new Set<string>(
  RECONCILIATION_CATEGORY_SPECS.map(spec => spec.category),
);

interface ValidatedReconciliationIssue {
  issueKey: string;
  resolved: boolean;
}

function validateReconciliationIssueItem(
  item: unknown,
  expectedResolved?: boolean,
): ValidatedReconciliationIssue {
  if (!object(item)) {
    throw new FlowsApiError(
      'Reconciliation discovery response contains an invalid reconciliation issue.',
      502,
      null,
    );
  }
  const issueKey = nullableStr(item.issue_key ?? item.issueKey);
  const category = nullableStr(item.category);
  const stepId = nullableStr(item.step_id ?? item.stepId);
  const evidenceDigest = nullableStr(item.evidence_digest ?? item.evidenceDigest);
  if (!issueKey || !category || !stepId || !evidenceDigest || typeof item.resolved !== 'boolean') {
    throw new FlowsApiError(
      'Reconciliation discovery response contains a malformed reconciliation issue.',
      502,
      null,
    );
  }
  if (!ALLOWED_RECONCILIATION_CATEGORIES.has(category)) {
    throw new FlowsApiError(
      `Reconciliation discovery response contains an unsupported reconciliation category (${category}).`,
      502,
      null,
    );
  }
  const hasResolution = item.resolution !== undefined && item.resolution !== null;
  if (item.resolved === false && hasResolution) {
    throw new FlowsApiError(
      'Reconciliation discovery response contains contradictory resolution metadata for an unresolved issue.',
      502,
      null,
    );
  }
  if (item.resolved === true && !hasResolution) {
    throw new FlowsApiError(
      'Reconciliation discovery response contains a resolved issue without resolution metadata.',
      502,
      null,
    );
  }
  if (hasResolution) {
    if (
      !object(item.resolution) ||
      !nullableStr(item.resolution.resolved_at ?? item.resolution.resolvedAt) ||
      !nullableStr(item.resolution.resolved_by ?? item.resolution.resolvedBy)
    ) {
      throw new FlowsApiError(
        'Reconciliation discovery response contains a malformed reconciliation resolution.',
        502,
        null,
      );
    }
  }
  if (expectedResolved !== undefined && item.resolved !== expectedResolved) {
    throw new FlowsApiError(
      expectedResolved
        ? 'Reconciliation discovery response contains an unresolved issue in resolved_items.'
        : 'Reconciliation discovery response contains a resolved issue in unresolved_items.',
      502,
      null,
    );
  }
  return { issueKey, resolved: item.resolved };
}

function validateReconciliationIssueList(
  list: unknown,
  expectedResolved?: boolean,
): Map<string, boolean> | undefined {
  if (list === undefined) return undefined;
  if (!Array.isArray(list)) {
    throw new FlowsApiError(
      'Reconciliation discovery response contains an invalid reconciliation issue list.',
      502,
      null,
    );
  }
  const byKey = new Map<string, boolean>();
  for (const item of list) {
    const validated = validateReconciliationIssueItem(item, expectedResolved);
    if (byKey.has(validated.issueKey)) {
      throw new FlowsApiError(
        `Reconciliation discovery response contains a duplicate reconciliation issue key (${validated.issueKey}).`,
        502,
        null,
      );
    }
    byKey.set(validated.issueKey, validated.resolved);
  }
  return byKey;
}

function validateSubsetMatchesItems(
  items: Map<string, boolean>,
  subset: Map<string, boolean> | undefined,
  expectedResolved: boolean,
  listName: string,
): void {
  if (!subset) return;
  for (const [issueKey] of subset) {
    if (items.get(issueKey) !== expectedResolved) {
      throw new FlowsApiError(
        `Reconciliation discovery response has inconsistent items and ${listName} lists.`,
        502,
        null,
      );
    }
  }
  for (const [issueKey, isResolved] of items) {
    if (isResolved === expectedResolved && !subset.has(issueKey)) {
      throw new FlowsApiError(
        `Reconciliation discovery response omits a matching issue from ${listName}.`,
        502,
        null,
      );
    }
  }
}

function validateIssueKeySetsEqual(
  left: Map<string, boolean> | undefined,
  right: Map<string, boolean> | undefined,
  label: string,
): void {
  if (!left || !right) return;
  if (left.size !== right.size || [...left.keys()].some(key => !right.has(key))) {
    throw new FlowsApiError(
      `Reconciliation discovery response has inconsistent ${label} lists.`,
      502,
      null,
    );
  }
}

function validateIssueKeySetsDisjoint(
  unresolved: Map<string, boolean> | undefined,
  resolved: Map<string, boolean> | undefined,
): void {
  if (!unresolved || !resolved) return;
  for (const key of unresolved.keys()) {
    if (resolved.has(key)) {
      throw new FlowsApiError(
        `Reconciliation discovery response places issue ${key} in both unresolved and resolved lists.`,
        502,
        null,
      );
    }
  }
}

function validateReconciliationDiscoveryRun(run: unknown): ApiRecord {
  if (!object(run)) {
    throw new FlowsApiError('Reconciliation discovery response is missing a valid runs list.', 502, null);
  }
  const runId = nullableStr(run.id);
  const status = nullableStr(run.status);
  if (!runId || !status) {
    throw new FlowsApiError(
      'Reconciliation discovery response contains a run without valid identity or status.',
      502,
      null,
    );
  }
  const hasSnakeSummary = 'reconciliation_summary' in run && run.reconciliation_summary !== undefined;
  const hasCamelSummary = 'reconciliationSummary' in run && run.reconciliationSummary !== undefined;
  if (hasSnakeSummary && !object(run.reconciliation_summary)) {
    throw new FlowsApiError(
      'Reconciliation discovery response contains an invalid reconciliation summary.',
      502,
      null,
    );
  }
  if (hasCamelSummary && !object(run.reconciliationSummary)) {
    throw new FlowsApiError(
      'Reconciliation discovery response contains an invalid reconciliation summary.',
      502,
      null,
    );
  }
  const validateOptionalPartitionCount = (value: unknown, field: string): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new FlowsApiError(
        `Reconciliation discovery response has an invalid ${field} count.`,
        502,
        null,
      );
    }
    return value;
  };

  for (const summary of [
    ...(hasSnakeSummary ? [run.reconciliation_summary as ApiRecord] : []),
    ...(hasCamelSummary ? [run.reconciliationSummary as ApiRecord] : []),
  ]) {
    const items = validateReconciliationIssueList(summary.items);
    const unresolvedSnake = validateReconciliationIssueList(summary.unresolved_items, false);
    const unresolvedCamel = validateReconciliationIssueList(summary.unresolvedItems, false);
    const resolvedSnake = validateReconciliationIssueList(summary.resolved_items, true);
    const resolvedCamel = validateReconciliationIssueList(summary.resolvedItems, true);

    const unresolvedCountSnake = validateOptionalPartitionCount(summary.unresolved_count, 'unresolved_count');
    const unresolvedCountCamel = validateOptionalPartitionCount(summary.unresolvedCount, 'unresolvedCount');
    const resolvedCountSnake = validateOptionalPartitionCount(summary.resolved_count, 'resolved_count');
    const resolvedCountCamel = validateOptionalPartitionCount(summary.resolvedCount, 'resolvedCount');

    if (
      unresolvedCountSnake !== undefined &&
      unresolvedCountCamel !== undefined &&
      unresolvedCountSnake !== unresolvedCountCamel
    ) {
      throw new FlowsApiError(
        'Reconciliation discovery response has inconsistent unresolved_count values.',
        502,
        null,
      );
    }
    if (
      resolvedCountSnake !== undefined &&
      resolvedCountCamel !== undefined &&
      resolvedCountSnake !== resolvedCountCamel
    ) {
      throw new FlowsApiError(
        'Reconciliation discovery response has inconsistent resolved_count values.',
        502,
        null,
      );
    }

    const unresolvedCount = unresolvedCountSnake ?? unresolvedCountCamel;
    const resolvedCount = resolvedCountSnake ?? resolvedCountCamel;

    validateIssueKeySetsEqual(unresolvedSnake, unresolvedCamel, 'unresolved_items');
    validateIssueKeySetsEqual(resolvedSnake, resolvedCamel, 'resolved_items');
    validateIssueKeySetsDisjoint(unresolvedSnake ?? unresolvedCamel, resolvedSnake ?? resolvedCamel);

    const hasPartitionLists =
      unresolvedSnake !== undefined ||
      unresolvedCamel !== undefined ||
      resolvedSnake !== undefined ||
      resolvedCamel !== undefined;
    const hasPositivePartitionCounts =
      (unresolvedCount ?? 0) > 0 || (resolvedCount ?? 0) > 0;

    if ((hasPartitionLists || hasPositivePartitionCounts) && items === undefined) {
      throw new FlowsApiError(
        'Reconciliation discovery response includes partitioned issue lists or counts without canonical items.',
        502,
        null,
      );
    }

    if (items) {
      validateSubsetMatchesItems(items, unresolvedSnake, false, 'unresolved_items');
      validateSubsetMatchesItems(items, unresolvedCamel, false, 'unresolvedItems');
      validateSubsetMatchesItems(items, resolvedSnake, true, 'resolved_items');
      validateSubsetMatchesItems(items, resolvedCamel, true, 'resolvedItems');

      let expectedUnresolved = 0;
      let expectedResolved = 0;
      for (const isResolved of items.values()) {
        if (isResolved) expectedResolved += 1;
        else expectedUnresolved += 1;
      }
      if (unresolvedCount !== undefined && unresolvedCount !== expectedUnresolved) {
        throw new FlowsApiError(
          'Reconciliation discovery response has unresolved_count that does not match items.',
          502,
          null,
        );
      }
      if (resolvedCount !== undefined && resolvedCount !== expectedResolved) {
        throw new FlowsApiError(
          'Reconciliation discovery response has resolved_count that does not match items.',
          502,
          null,
        );
      }
    }
  }
  return run;
}

function parseReconciliationRunsEnvelope(value: unknown): ReconciliationRunsEnvelope {
  if (!object(value)) {
    throw new FlowsApiError('Reconciliation discovery returned an unexpected response.', 502, null);
  }
  if (!Array.isArray(value.runs)) {
    throw new FlowsApiError('Reconciliation discovery response is missing a valid runs list.', 502, null);
  }
  const runs = value.runs.map(validateReconciliationDiscoveryRun);
  if (typeof value.has_more !== 'boolean') {
    throw new FlowsApiError('Reconciliation discovery response is missing pagination status.', 502, null);
  }
  if (typeof value.scan_truncated !== 'boolean') {
    throw new FlowsApiError('Reconciliation discovery response is missing scan completion status.', 502, null);
  }
  if (value.next_cursor !== null && typeof value.next_cursor !== 'string') {
    throw new FlowsApiError('Reconciliation discovery response has an invalid pagination cursor.', 502, null);
  }
  const hasUsableCursor = typeof value.next_cursor === 'string' && value.next_cursor.trim().length > 0;
  if (value.has_more && !hasUsableCursor) {
    throw new FlowsApiError(
      'Reconciliation discovery indicated more results without a valid pagination cursor.',
      502,
      null,
    );
  }
  if (value.scan_truncated && !value.has_more) {
    throw new FlowsApiError(
      'Reconciliation discovery reported a truncated scan with contradictory pagination status.',
      502,
      null,
    );
  }
  if (value.scan_truncated && !hasUsableCursor) {
    throw new FlowsApiError(
      'Reconciliation discovery reported a truncated scan without a valid pagination cursor.',
      502,
      null,
    );
  }
  if (
    value.priority !== undefined &&
    value.priority !== 'financial' &&
    value.priority !== 'recent'
  ) {
    throw new FlowsApiError('Reconciliation discovery response has an invalid priority mode.', 502, null);
  }
  return {
    runs,
    ...(typeof value.include_resolved === 'boolean' ? { include_resolved: value.include_resolved } : {}),
    ...(value.priority ? { priority: value.priority } : {}),
    has_more: value.has_more,
    scan_truncated: value.scan_truncated,
    next_cursor: value.next_cursor,
  };
}

export interface FlowsApiClientOptions { baseUrl: string; token?: string | (() => string | Promise<string>); fetch?: Fetch }
export class FlowsApiClient {
  private readonly baseUrl: string;
  private readonly token?: FlowsApiClientOptions['token'];
  private readonly fetcher: Fetch;
  constructor(options: FlowsApiClientOptions | string, token?: string, fetcher?: Fetch) {
    const config = typeof options === 'string' ? { baseUrl: options, token, fetch: fetcher } : options;
    const raw = config.baseUrl;
    const relative = /^\/(?!\/)/.test(raw) && !/[\\?#\x00-\x1f\x7f]/.test(raw) && !/%(?:2f|5c|2e|0[0-9a-f]|1[0-9a-f]|7f)/i.test(raw) && !raw.split('/').some(part => part === '.' || part === '..');
    const base = relative ? null : safeBase(raw);
    if (!relative && !base) throw new Error('Invalid API base URL');
    this.baseUrl = relative ? raw.replace(/\/+$/, '') : appendPath(base!, ''); this.token = config.token; this.fetcher = config.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }
  private async request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers = new Headers({ Accept: 'application/json' });
    const token = typeof this.token === 'function' ? await this.token() : this.token;
    if (token) headers.set('Authorization', `Bearer ${token}`);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await this.fetcher(`${this.baseUrl}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), ...(signal ? { signal } : {}) })
      .catch(() => { throw new FlowsApiError(NO_ANSWER, 0, null); });
    const text = await response.text(); let result: unknown; let readable = true;
    try { result = text ? JSON.parse(text) : null; } catch { result = { error: text || response.statusText }; readable = false; }
    if (!response.ok) {
      if (
        response.status === 409 &&
        object(result) &&
        (result.code === 'REPLAY_NON_IDEMPOTENT_REFUSED' ||
          result.error === 'REPLAY_NON_IDEMPOTENT_REFUSED' ||
          Array.isArray(result.blockedNodes))
      ) {
        const blockedNodes = Array.isArray(result.blockedNodes)
          ? result.blockedNodes.filter((x): x is string => typeof x === 'string')
          : [];
        const rawReason = str(result.reason) ?? str(result.message) ?? str(result.error);
        const reason =
          rawReason && rawReason !== 'REPLAY_NON_IDEMPOTENT_REFUSED' ? rawReason : undefined;
        throw new ReplayConflictError(blockedNodes, result, reason);
      }
      throw new FlowsApiError(errorMessage(response.status, readable ? result : null), response.status, result);
    }
    if (!readable) {
      throw new FlowsApiError('The server returned an unreadable response.', response.status, null);
    }
    return result as T;
  }
  listFlows() { return this.request<{ flows: ApiRecord[] }>('/v1/flows'); }
  getFlow(slug: string) { return this.request<ApiRecord>(`/v1/flows/${safeSegment(slug, 'slug')}`); }
  createFlow(flow: Pick<StudioFlow, 'slug' | 'title' | 'description'>, definition?: StudioFlow) { return this.request<ApiRecord>('/v1/flows', 'POST', definition ? { ...flow, definition } : flow); }
  patchFlow(slug: string, patch: { status?: 'active' | 'inactive' | 'paused' | 'draft'; title?: string; description?: string }) { return this.request<ApiRecord>(`/v1/flows/${safeSegment(slug, 'slug')}`, 'PATCH', patch); }
  removeFlow(slug: string) { return this.request<ApiRecord>(`/v1/flows/${safeSegment(slug, 'slug')}`, 'DELETE'); }
  startFlowRun(slug: string, payload?: Record<string, unknown>) { return this.request<ApiRecord>(`/v1/flows/${safeSegment(slug, 'slug')}/runs`, 'POST', payload ? { payload } : {}); }
  mintTriggerToken(slug: string, kind: TriggerEndpointKind, options?: { webhookSecretRef?: string }) {
    const tokenRoute = `${kind}-token`;
    return this.request<ApiRecord>(
      `/v1/flows/${safeSegment(slug, 'slug')}/${tokenRoute}`,
      'POST',
      options?.webhookSecretRef ? { webhook_secret_ref: options.webhookSecretRef } : {},
    );
  }
  submitHumanInput(runId: string, body: { kind?: 'approval'; actionId: string; decision: 'approved' | 'declined'; reason?: string }) {
    return this.request<ApiRecord>(`/v1/runs/${safeSegment(runId, 'runId')}/human-input`, 'POST', {
      kind: 'approval',
      actionId: body.actionId,
      decision: body.decision,
      ...(body.reason ? { reason: body.reason } : {}),
    });
  }
  createVersion(slug: string, definition: StudioFlow) { return this.request<{ id: string }>(`/v1/flows/${safeSegment(slug, 'slug')}/versions`, 'POST', { definition }); }
  publishFlow(slug: string, versionId?: string) { return this.request<ApiRecord>(`/v1/flows/${safeSegment(slug, 'slug')}/publish`, 'POST', versionId ? { flow_version_id: versionId } : {}); }
  listVersions(slug: string) { return this.request<{ versions: ApiRecord[] }>(`/v1/flows/${safeSegment(slug, 'slug')}/versions`); }
  setPinData(slug: string, nodeId: string, payload: unknown | null) { return this.request<ApiRecord>(`/v1/flows/${safeSegment(slug, 'slug')}/pin-data/${safeSegment(nodeId, 'nodeId')}`, 'PUT', payload); }
  deletePinData(slug: string, nodeId: string) { return this.request<ApiRecord>(`/v1/flows/${safeSegment(slug, 'slug')}/pin-data/${safeSegment(nodeId, 'nodeId')}`, 'DELETE'); }
  listRuns(filters: { flow?: string; status?: string } = {}) { const query = new URLSearchParams(); if (filters.flow) query.set('flow', filters.flow); if (filters.status) query.set('status', filters.status); return this.request<{ runs: ApiRecord[] }>(`/v1/runs${query.toString().length > 0 ? `?${query}` : ''}`); }
  async listReconciliationRuns(
    filters: {
      flow?: string;
      limit?: number;
      includeResolved?: boolean;
      cursor?: string;
      priority?: ReconciliationPriority;
    } = {},
  ): Promise<ReconciliationRunsEnvelope> {
    const query = new URLSearchParams();
    if (filters.flow) query.set('flow', filters.flow);
    if (typeof filters.limit === 'number' && Number.isInteger(filters.limit) && filters.limit > 0) {
      query.set('limit', String(filters.limit));
    }
    if (filters.includeResolved === true) query.set('include_resolved', 'true');
    if (filters.priority) query.set('priority', filters.priority);
    if (filters.cursor) query.set('cursor', filters.cursor);
    const raw = await this.request<unknown>(
      `/v1/runs/reconciliation${query.toString().length > 0 ? `?${query}` : ''}`,
    );
    return parseReconciliationRunsEnvelope(raw);
  }
  resolveRunReconciliation(
    id: string,
    body: { note?: string; stepId?: string; category?: string; evidenceDigest?: string; issueKey?: string } = {},
  ) {
    return this.request<ApiRecord>(
      `/v1/runs/${safeSegment(id, 'runId')}/reconciliation/resolve`,
      'POST',
      {
        ...(body.note ? { note: body.note } : {}),
        ...(body.stepId ? { stepId: body.stepId } : {}),
        ...(body.category ? { category: body.category } : {}),
        ...(body.evidenceDigest ? { evidenceDigest: body.evidenceDigest } : {}),
        ...(body.issueKey ? { issueKey: body.issueKey } : {}),
      },
    );
  }
  async loadRunRecord(id: string) {
    const record = await this.request<ApiRecord>(`/v1/runs/${safeSegment(id, 'runId')}/bundle`);
    return normalizeProvenanceBundle(record);
  }
  async stopRun(id: string) {
    const reply = await this.request<ApiRecord>(`/v1/runs/${safeSegment(id, 'runId')}/cancel`, 'POST', {});
    const result = Array.isArray(reply.results) && reply.results.find(item => object(item) && item.runId === id);
    if (!object(result)) throw new Error('Missing stop result');
    return { ok: result.ok === true, ...(typeof result.error === 'string' ? { error: result.error } : {}) };
  }
  getRun(id: string) { return this.request<ApiRecord>(`/v1/runs/${safeSegment(id, 'runId')}`); }
  getRunSteps(id: string) { return this.request<{ steps: ApiRecord[] }>(`/v1/runs/${safeSegment(id, 'runId')}/steps`); }
  replayRun(id: string, fromNodeId: string, overridePolicy = false, idempotencyKey?: string) {
    safeSegment(fromNodeId, 'nodeId');
    return this.request<ApiRecord>(`/v1/runs/${safeSegment(id, 'runId')}/replay`, 'POST', { fromNodeId, overridePolicy, idempotencyKey });
  }
  listExtensions() { return this.request<{ extensions: ExtensionManifest[] }>('/v1/extensions'); }
  listConnectTools(profile: string, options?: { refresh?: boolean }) {
    const refreshQuery = options?.refresh ? '&refresh=1' : '';
    return this.request<StudioConnectToolsDiscovery & { ok?: boolean; profile?: string }>(
      `/v1/connect/tools?profile=${encodeURIComponent(profile)}${refreshQuery}`,
    );
  }
  getFlowAnalytics(slug: string, windowDays?: number, signal?: AbortSignal) {
    const query = windowDays === undefined ? '' : `?windowDays=${encodeURIComponent(String(windowDays))}`;
    return this.request<unknown>(`/v1/flows/${safeSegment(slug, 'slug')}/analytics${query}`, 'GET', undefined, signal);
  }
  auditFlow(slug: string, definition?: StudioFlow) {
    return this.request<unknown>(`/v1/flows/${safeSegment(slug, 'slug')}/audit`, 'POST', definition ? { definition } : {});
  }
  getFlowOverlaps() { return this.request<unknown>('/v1/flows/overlaps'); }
  getObservedSchemas(slug: string) {
    return this.request<StudioObservedSchemas & { ok: true; flowSlug: string }>(
      `/v1/flows/${safeSegment(slug, 'slug')}/observed-schemas`,
    );
  }
  exportConfig() { return this.request<{ resources: { flows: StudioFlow[] } }>('/v1/config/export'); }
  planConfig(config: unknown) { return this.request<ApiRecord>('/v1/config/plan', 'POST', config); }
  applyConfig(config: unknown) { return this.request<ApiRecord>('/v1/config/apply', 'POST', config); }
  simulateFlow(slug: string, options: Record<string, unknown> = {}) { return this.request<DryRunSimulationResult>(`/v1/flows/${safeSegment(slug, 'slug')}/simulate`, 'POST', options); }
  testStep(slug: string, body: { nodeId: string; definition?: StudioFlow; flow_version_id?: string; pinData?: Record<string, unknown>; triggerPayload?: unknown; ignoreTargetPin?: boolean }) {
    return this.request<SingleStepSimulationResult>(`/v1/flows/${safeSegment(slug, 'slug')}/test-step`, 'POST', body);
  }
  uploadBlob(contentBase64: string) {
    return this.request<StudioBlobUploadResult & { ok: true }>('/v1/blobs', 'POST', { contentBase64 });
  }
  blobDownloadUrl(sha256: string) {
    return `${this.baseUrl}/v1/blobs/${safeSegment(sha256, 'digest')}`;
  }
  draftWithCopilot(request: StudioCopilotDraftRequest) { return this.request<StudioCopilotDraftResponse>('/v1/copilot/draft', 'POST', request); }
  streamRun(id: string, handlers: StudioRunStreamHandlers): () => void {
    const MAX_SSE_BUFFER_BYTES = 1_048_576;
    const controller = new AbortController();
    const runPath = `/v1/runs/${safeSegment(id, 'runId')}/stream`;
    let stopped = false;
    let completed = false;

    const finishDone = (reason: string) => {
      if (stopped || completed) return;
      completed = true;
      handlers.onDone?.(reason);
    };
    const finishError = (error: Error) => {
      if (stopped || completed) return;
      completed = true;
      handlers.onError?.(error);
    };

    const dispatchBlock = (block: string) => {
      if (stopped || completed || controller.signal.aborted) return;
      let eventName = 'message';
      const dataLines: string[] = [];
      for (const rawLine of block.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith(':')) continue;
        if (rawLine.startsWith('event:')) eventName = rawLine.slice(6).trim();
        else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trimStart());
      }
      if (!dataLines.length) return;
      let parsed: unknown;
      try { parsed = JSON.parse(dataLines.join('\n')); } catch { return; }
      if (stopped || completed || controller.signal.aborted) return;
      if (eventName === 'snapshot' && object(parsed) && object(parsed.run)) {
        const steps = Array.isArray(parsed.steps) ? parsed.steps.filter(object).map(apiStep) : [];
        handlers.onSnapshot?.(apiRun(parsed.run), steps);
      } else if (eventName === 'step' && object(parsed)) {
        handlers.onStep?.(apiStep(parsed));
      } else if (eventName === 'status' && object(parsed) && object(parsed.run)) {
        handlers.onStatus?.(apiRun(parsed.run));
      } else if (eventName === 'done' && object(parsed)) {
        if (object(parsed.run)) handlers.onStatus?.(apiRun(parsed.run));
        finishDone(typeof parsed.reason === 'string' ? parsed.reason : 'terminal');
      } else if (eventName === 'error' && object(parsed)) {
        finishError(new Error(typeof parsed.error === 'string' ? parsed.error : 'Run stream error'));
      }
    };

    void (async () => {
      try {
        const headers = new Headers({ Accept: 'text/event-stream' });
        const token = typeof this.token === 'function' ? await this.token() : this.token;
        if (token) headers.set('Authorization', `Bearer ${token}`);
        const response = await this.fetcher(`${this.baseUrl}${runPath}`, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });
        if (!response.ok) {
          const retryRaw = response.headers.get('retry-after')?.trim();
          const retryAfterSec = retryRaw && /^\d+$/.test(retryRaw) ? Number(retryRaw) : undefined;
          throw new FlowsApiError(`Run stream failed (${response.status})`, response.status, null, retryAfterSec);
        }
        if (!response.body) {
          finishDone('eof');
          return;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8');
        const byteEncoder = new TextEncoder();
        let buffer = '';
        while (!stopped && !completed && !controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.search(/\r?\n\r?\n/);
          while (boundary !== -1 && !stopped && !completed && !controller.signal.aborted) {
            const sepMatch = /\r?\n\r?\n/.exec(buffer.slice(boundary));
            const sepLen = sepMatch ? sepMatch[0].length : 2;
            const block = buffer.slice(0, boundary);
            if (byteEncoder.encode(block).byteLength > MAX_SSE_BUFFER_BYTES) {
              controller.abort();
              finishError(new Error('Run stream buffer limit exceeded'));
              return;
            }
            buffer = buffer.slice(boundary + sepLen);
            if (block.trim()) dispatchBlock(block);
            boundary = buffer.search(/\r?\n\r?\n/);
          }
          const residual = buffer.replace(/(?:\r\n\r|\n\r|\r\n|\r|\n)$/, '');
          if (!stopped && !completed && !controller.signal.aborted && byteEncoder.encode(residual).byteLength > MAX_SSE_BUFFER_BYTES) {
            controller.abort();
            finishError(new Error('Run stream buffer limit exceeded'));
            return;
          }
        }
        if (!stopped && !completed && !controller.signal.aborted) {
          buffer += decoder.decode();
          if (buffer.trim()) dispatchBlock(buffer);
          finishDone('eof');
        }
      } catch (error) {
        if (!stopped && !completed && !controller.signal.aborted) {
          finishError(error instanceof Error ? error : new Error('Run stream disconnected'));
        }
      }
    })();

    return () => {
      stopped = true;
      controller.abort();
    };
  }
}
function apiVersion(row: ApiRecord): StudioFlowVersion {
  return {
    id: String(row.id ?? ''),
    version: typeof row.version_num === 'number' ? row.version_num : Number(row.version ?? 0),
    createdAt: str(row.published_at) ?? str(row.created_at) ?? new Date(0).toISOString(),
    contentSha256: String(row.content_sha256 ?? ''),
    definition: structuredClone(row.definition_json as StudioFlow),
    published: Boolean(row.published),
  };
}
function unsavedFlowDraft(record: ApiRecord, slug: string): StudioFlow {
  const description = str(record.description);
  return {
    schema: 'archway.flows.definition.v1',
    slug,
    title: str(record.title) || slug,
    ...(description ? { description } : {}),
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'done', type: 'noop', title: 'Done' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
}
export function createApiDataSource(client: FlowsApiClient): StudioDataSource {
  const copies = new Map<string, string>();
  const sessionDrafts = new Map<string, StudioFlow>();
  const sessionDraftVersions = new Map<string, string>();
  const loadedVersionBySlug = new Map<string, string>();
  const loadedVersionPinsBySlug = new Map<string, Record<string, unknown>>();
  const pinWriteChains = new Map<string, Promise<void>>();
  const latestServerPins = new Map<string, Map<string, { epoch: number; value: unknown | null }>>();
  let pinEpoch = 0;
  let simulationSequence = 0;
  const simulations = new Map<string, StudioRun>();
  const createFlowWithFirstVersion = async (flow: StudioFlow): Promise<string> => {
    const created = await client.createFlow(
      { slug: flow.slug, title: flow.title, ...(flow.description ? { description: flow.description } : {}) },
      flow,
    );
    const versionId = (object(created.version) ? str(created.version.id) : undefined) ?? (await client.createVersion(flow.slug, flow)).id;
    sessionDraftVersions.set(flow.slug, versionId);
    loadedVersionBySlug.set(flow.slug, versionId);
    loadedVersionPinsBySlug.delete(flow.slug);
    sessionDrafts.set(flow.slug, structuredClone(flow));
    return versionId;
  };
  const saveDraftWithVersionImpl = async (flow: StudioFlow): Promise<{ flow: StudioFlow; versionId: string }> => {
    const startEpoch = pinEpoch;
    const list = await client.listFlows();
    const versionId = list.flows.some(item => item.slug === flow.slug)
      ? (await client.createVersion(flow.slug, flow)).id
      : await createFlowWithFirstVersion(flow);
    const cached = structuredClone(flow);
    const recentPins = latestServerPins.get(flow.slug);
    if (recentPins) {
      const mergedPins: Record<string, unknown> = { ...(cached.pinData ?? {}) };
      let mutated = false;
      for (const [nodeId, entry] of recentPins) {
        if (entry.epoch <= startEpoch) continue;
        mutated = true;
        if (entry.value === null) {
          delete mergedPins[nodeId];
        } else {
          Object.defineProperty(mergedPins, nodeId, {
            value: structuredClone(entry.value),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
      if (mutated) cached.pinData = mergedPins;
    }
    sessionDraftVersions.set(flow.slug, versionId);
    loadedVersionBySlug.set(flow.slug, versionId);
    loadedVersionPinsBySlug.delete(flow.slug);
    sessionDrafts.set(flow.slug, cached);
    return { flow: structuredClone(cached), versionId };
  };
  return {
    async listFlowSummaries() {
      return (await client.listFlows()).flows.map(row => {
        const activeVersionNum =
          typeof row.active_version_num === 'number' && Number.isInteger(row.active_version_num) && row.active_version_num > 0
            ? row.active_version_num
            : typeof row.active_version_num === 'string' && /^\d+$/.test(row.active_version_num) && Number(row.active_version_num) > 0
              ? Number(row.active_version_num)
              : undefined;
        const trigger = apiTrigger(row.trigger);
        const lastRun = apiLastRun(row.last_run);
        return {
          slug: String(row.slug ?? ''),
          title: String(row.title ?? ''),
          ...(str(row.description) ? { description: String(row.description) } : {}),
          status: String(row.status ?? 'draft'),
          ...(activeVersionNum !== undefined ? { activeVersionNum } : {}),
          ...(trigger ? { trigger } : {}),
          ...(lastRun !== undefined ? { lastRun } : {}),
        };
      });
    },
    async listFlows() {
      const [{ resources }, summaryRes] = await Promise.all([client.exportConfig(), client.listFlows()]);
      const items = new Map(resources.flows.map(f => [f.slug, f]));
      for (const row of summaryRes.flows) {
        const slug = str(row.slug);
        if (!slug || items.has(slug) || sessionDrafts.has(slug)) continue;
        try {
          const record = await client.getFlow(slug);
          if (object(record.definition)) {
            const flow = structuredClone(record.definition as unknown as StudioFlow);
            if (object(record.pin_data)) flow.pinData = { ...(flow.pinData ?? {}), ...structuredClone(record.pin_data) };
            items.set(slug, flow);
          } else {
            items.set(slug, unsavedFlowDraft(record, slug));
          }
        } catch {}
      }
      sessionDrafts.forEach((v, k) => items.set(k, v));
      return [...items.values()];
    },
    copiedFrom: slug => copies.get(slug),
    async createFlowFromTemplate(templateSlug, newSlug, title) {
      const template = getStudioTemplate(templateSlug);
      if (!template) throw new Error(`Unknown template "${templateSlug}"`);
      const cloned = layoutTemplateCopy(structuredClone(template.definition) as StudioFlow);
      cloned.slug = newSlug;
      cloned.title = title;
      await createFlowWithFirstVersion(cloned);
      copies.set(newSlug, template.title);
      return structuredClone(cloned);
    },
    getLoadedVersionId(slug) {
      return sessionDraftVersions.get(slug) ?? loadedVersionBySlug.get(slug);
    },
    getLoadedVersionPinData(slug) {
      if (sessionDrafts.has(slug)) return undefined;
      const pins = loadedVersionPinsBySlug.get(slug);
      return pins ? structuredClone(pins) : undefined;
    },
    async getFlow(slug) {
      const draft = sessionDrafts.get(slug);
      if (draft) return structuredClone(draft);
      const record = await client.getFlow(slug);
      const verId = str(record.loaded_version_id) ?? str(record.active_version_id) ?? str(record.latest_version_id) ?? str(record.version_id);
      if (verId) loadedVersionBySlug.set(slug, verId);
      if (object(record.definition)) {
        const flow = structuredClone(record.definition as unknown as StudioFlow);
        loadedVersionPinsBySlug.set(slug, object(flow.pinData) ? structuredClone(flow.pinData) : {});
        if (object(record.pin_data)) flow.pinData = { ...(flow.pinData ?? {}), ...structuredClone(record.pin_data) };
        return flow;
      }
      loadedVersionPinsBySlug.delete(slug);
      const config = await client.exportConfig();
      const flow = config.resources.flows.find(item => item.slug === slug);
      return flow ?? unsavedFlowDraft(record, slug);
    },
    async getServerPinData(slug) {
      const record = await client.getFlow(slug);
      return object(record.pin_data) ? structuredClone(record.pin_data) : {};
    },
    async createNewFlow(draft) {
      if (scanRawSecrets(draft).length) throw new Error('Raw secrets are forbidden in automation definitions');
      const flow = stampNewFlowDirection(draft);
      await createFlowWithFirstVersion(flow);
      return structuredClone(flow);
    },
    async saveDraft(flow) {
      return (await saveDraftWithVersionImpl(flow)).flow;
    },
    saveDraftWithVersion: saveDraftWithVersionImpl,
    async publishFlow(slug, versionId) {
      const priorDraftVersion = sessionDraftVersions.get(slug);
      const targetVersionId = versionId ?? priorDraftVersion;
      const published = await client.publishFlow(slug, targetVersionId);
      loadedVersionPinsBySlug.delete(slug);
      if (targetVersionId && typeof published.flow_version_id === 'string' && published.flow_version_id !== targetVersionId) {
        throw new Error('Published automation version mismatch');
      }
      const publishedVersionId =
        typeof published.flow_version_id === 'string' ? published.flow_version_id : targetVersionId;
      if (typeof publishedVersionId === 'string') {
        loadedVersionBySlug.set(slug, publishedVersionId);
      }
      if (
        !publishedVersionId ||
        sessionDraftVersions.get(slug) === publishedVersionId ||
        sessionDraftVersions.get(slug) === priorDraftVersion
      ) {
        sessionDrafts.delete(slug);
        sessionDraftVersions.delete(slug);
      }
    },
    async startRun(slug, payload): Promise<StartFlowRunResult> {
      const res = await client.startFlowRun(slug, payload);
      const runId = str(res.runId) ?? str(res.run_id) ?? str(res.id);
      const workflowId = str(res.workflowId) ?? str(res.workflow_id);
      const status = str(res.status);
      return {
        ...(runId ? { runId } : {}),
        ...(workflowId ? { workflowId } : {}),
        ...(status ? { status } : {}),
      };
    },
    async setFlowStatus(slug, status) {
      await client.patchFlow(slug, { status });
    },
    async deleteFlow(slug) {
      await client.removeFlow(slug);
      sessionDrafts.delete(slug);
      sessionDraftVersions.delete(slug);
      loadedVersionBySlug.delete(slug);
      loadedVersionPinsBySlug.delete(slug);
    },
    async mintTriggerEndpoint(slug, kind, options): Promise<MintedTriggerEndpoint> {
      const res = await client.mintTriggerToken(slug, kind, options);
      const token = str(res.token) ?? '';
      const ingressKindSegment = kind === 'webhook' ? 'webhooks' : kind === 'form' ? 'forms' : kind;
      const ingressPath = str(res.ingress_path) ?? str(res.ingressPath) ?? `/v1/ingress/${ingressKindSegment}/${encodeURIComponent(token)}`;
      const subscriptionId = str(res.subscription_id) ?? str(res.subscriptionId);
      const provider = str(res.provider);
      const signatureHeader = str(res.signature_header) ?? str(res.signatureHeader);
      return {
        kind,
        token,
        ingressPath,
        ...(subscriptionId ? { subscriptionId } : {}),
        ...(provider ? { provider } : {}),
        ...(typeof res.requires_secret_ref === 'boolean' ? { requiresSecretRef: res.requires_secret_ref } : {}),
        ...(signatureHeader ? { signatureHeader } : {}),
      };
    },
    async submitApproval(runId, input): Promise<HumanApprovalResult> {
      const res = await client.submitHumanInput(runId, {
        kind: 'approval',
        actionId: input.actionId,
        decision: input.decision,
        ...(input.reason ? { reason: input.reason } : {}),
      });
      const resolvedRunId = str(res.run_id) ?? str(res.runId) ?? runId;
      return {
        ok: res.ok !== false,
        runId: resolvedRunId,
        actionId: str(res.action_id) ?? str(res.actionId) ?? input.actionId,
        decision: res.decision === 'declined' ? 'declined' : input.decision,
      };
    },
    async listVersions(slug) { return (await client.listVersions(slug)).versions.map(apiVersion); },
    async setPinData(slug, nodeId, payload) {
      if (['__proto__', 'constructor', 'prototype'].includes(nodeId)) throw new Error('Reserved node ID');
      if (payload !== null && scanRawSecrets(payload).length) throw new Error('Raw secrets are forbidden in pin data');
      const key = `${slug}:${nodeId}`;
      const previous = pinWriteChains.get(key) ?? Promise.resolve();
      const snapshot = payload === null ? null : structuredClone(payload);
      const next = previous
        .catch(() => {})
        .then(async () => {
          let slugPins = latestServerPins.get(slug);
          if (!slugPins) {
            slugPins = new Map();
            latestServerPins.set(slug, slugPins);
          }
          if (snapshot === null) {
            await client.deletePinData(slug, nodeId);
            slugPins.set(nodeId, { epoch: ++pinEpoch, value: null });
            const draft = sessionDrafts.get(slug);
            if (draft?.pinData) { const pinData = { ...draft.pinData }; delete pinData[nodeId]; sessionDrafts.set(slug, { ...draft, pinData }); }
            return;
          }
          await client.setPinData(slug, nodeId, snapshot);
          slugPins.set(nodeId, { epoch: ++pinEpoch, value: structuredClone(snapshot) });
          const draft = sessionDrafts.get(slug);
          if (draft) sessionDrafts.set(slug, { ...draft, pinData: { ...draft.pinData, [nodeId]: structuredClone(snapshot) } });
        });
      pinWriteChains.set(key, next);
      try {
        await next;
      } finally {
        if (pinWriteChains.get(key) === next) pinWriteChains.delete(key);
      }
    },
    async listRuns(filters = {}) { const live = (await client.listRuns(filters)).runs.map(apiRun); const statuses = filters.status?.split(','); const local = [...simulations.values()].filter(item => (!filters.flow || item.flowSlug === filters.flow) && (!statuses || statuses.includes(item.status))); return [...local.reverse(), ...live]; },
    async listReconciliationRunsPage(filters = {}): Promise<StudioReconciliationPage> {
      const res = await client.listReconciliationRuns(filters);
      return {
        runs: res.runs.map(apiRun),
        hasMore: res.has_more,
        scanTruncated: res.scan_truncated,
        nextCursor: nullableStr(res.next_cursor),
        priority: res.priority ?? 'financial',
      };
    },
    async listReconciliationRuns(filters = {}) {
      return (await client.listReconciliationRuns(filters)).runs.map(apiRun);
    },
    async resolveReconciliation(runId, input = {}) {
      const res = await client.resolveRunReconciliation(runId, input);
      const parsed = apiReconciliationResolution(res.reconciliation_resolution ?? res);
      const alreadyResolved = res.already_resolved === true;
      return (
        parsed
          ? { ...parsed, ...(alreadyResolved ? { alreadyResolved: true } : {}) }
          : {
              ...(nullableStr(res.issue_key) ? { issueKey: nullableStr(res.issue_key) } : {}),
              ...(nullableStr(res.evidence_digest ?? input.evidenceDigest)
                ? { evidenceDigest: nullableStr(res.evidence_digest ?? input.evidenceDigest) }
                : {}),
              resolvedAt: str(res.resolved_at) ?? new Date().toISOString(),
              resolvedBy: str(res.resolved_by) ?? 'operator',
              note: nullableStr(res.note),
              stepId: nullableStr(res.step_id ?? input.stepId),
              category: nullableStr(res.category ?? input.category),
              ...(alreadyResolved ? { alreadyResolved: true } : {}),
            }
      );
    },
    loadRunRecord: id => client.loadRunRecord(id),
    stopRun: id => client.stopRun(id),
    async getRun(id) { const local = simulations.get(id); if (local) return structuredClone(local); const run = apiRun(await client.getRun(id)); if (!run.flowSlug) run.flowSlug = (await client.listRuns()).runs.map(apiRun).find(item => item.id === run.id)?.flowSlug ?? ''; return run; },
    async getRunSteps(id) { const local = simulations.get(id); return local ? structuredClone(local.steps ?? []) : (await client.getRunSteps(id)).steps.map(apiStep); },
    subscribeRunStream(id, handlers) {
      const local = simulations.get(id);
      if (local) {
        queueMicrotask(() => {
          handlers.onSnapshot?.(structuredClone(local), structuredClone(local.steps ?? []));
          handlers.onDone?.('terminal');
        });
        return () => {};
      }
      return client.streamRun(id, handlers);
    },
    async replayRun(id, fromNodeId, overridePolicy, idempotencyKey) { return client.replayRun(id, fromNodeId, overridePolicy, idempotencyKey); },
    async simulateFlow(slug, options) {
      if (options?.triggerPayload !== undefined && scanRawSecrets(options.triggerPayload).length) {
        throw new Error('Raw secrets are forbidden in trigger payloads');
      }
      const versionId = sessionDraftVersions.get(slug) ?? loadedVersionBySlug.get(slug);
      const body: Record<string, unknown> = {
        ...(versionId ? { flow_version_id: versionId, ...(sessionDrafts.get(slug)?.pinData ? { pinData: sessionDrafts.get(slug)!.pinData } : {}) } : {}),
        ...(options?.triggerPayload !== undefined ? { triggerPayload: options.triggerPayload } : {}),
      };
      const result = await client.simulateFlow(slug, body);
      const normalized = normalizeSimulationPayload(result);
      const rawRecord: ApiRecord = object(result as unknown) ? (result as unknown as ApiRecord) : {};
      const finalStatus =
        str(rawRecord.finalStatus) ??
        str(rawRecord.final_status) ??
        (result.ok ? 'succeeded' : 'failed');
      const run: StudioRun = {
        id: `simulation-${++simulationSequence}`,
        flowSlug: slug,
        status: finalStatus,
        dryRun: true,
        executedExternalWrites: normalized.executedExternalWrites ?? result.executedExternalWrites,
        ...(result.webhookResponse !== undefined ? { webhookResponse: result.webhookResponse } : {}),
        ...(normalized.liveProviderVerified !== undefined
          ? { liveProviderVerified: normalized.liveProviderVerified }
          : {}),
        ...(normalized.simulatedDecisionPathVerified !== undefined
          ? { simulatedDecisionPathVerified: normalized.simulatedDecisionPathVerified }
          : {}),
        ...(normalized.requiredFixtures !== undefined
          ? { requiredFixtures: normalized.requiredFixtures }
          : {}),
        ...(normalized.provenanceSummary !== undefined
          ? { provenanceSummary: normalized.provenanceSummary }
          : {}),
        ...(normalized.pinWarnings !== undefined ? { pinWarnings: normalized.pinWarnings } : {}),
        steps: normalized.steps,
        ...(result.error ? { errorSummary: result.error } : {}),
      };
      simulations.set(run.id, run);
      return structuredClone(run);
    },
    async testStep(slug, nodeId, options = {}): Promise<StudioSingleStepSimulationResult> {
      const versionId = sessionDraftVersions.get(slug) ?? loadedVersionBySlug.get(slug);
      const rawResult = await client.testStep(slug, {
        nodeId,
        ...(options.definition ? { definition: options.definition } : versionId ? { flow_version_id: versionId } : {}),
        ...(options.pinData ? { pinData: options.pinData } : {}),
        ...(options.triggerPayload !== undefined ? { triggerPayload: options.triggerPayload } : {}),
        ...(options.ignoreTargetPin !== undefined ? { ignoreTargetPin: options.ignoreTargetPin } : {}),
      });
      const rec: ApiRecord = object(rawResult as unknown) ? (rawResult as unknown as ApiRecord) : {};
      const executionKind = parseSimulationExecutionKind(rec.executionKind ?? rec.execution_kind);
      const dependsOnSyntheticSteps = parseUniqueStringArray(
        rec.dependsOnSyntheticSteps ?? rec.depends_on_synthetic_steps,
      );
      const missingFixtures = parseUniqueStringArray(rec.missingFixtures ?? rec.missing_fixtures);
      const inconclusive =
        rec.inconclusive === true ||
        Boolean(dependsOnSyntheticSteps?.length) ||
        Boolean(missingFixtures?.length)
          ? true
          : rec.inconclusive === false
            ? false
            : undefined;
      return {
        ...rawResult,
        ...(executionKind !== undefined ? { executionKind } : {}),
        ...(inconclusive !== undefined ? { inconclusive } : {}),
        ...(dependsOnSyntheticSteps && dependsOnSyntheticSteps.length > 0
          ? { dependsOnSyntheticSteps }
          : {}),
        ...(missingFixtures && missingFixtures.length > 0 ? { missingFixtures } : {}),
      };
    },
    async uploadBlob(contentBase64) {
      const res = await client.uploadBlob(contentBase64);
      return {
        blobRef: res.blobRef,
        sha256: res.sha256,
        bytes: res.bytes,
        storageKey: res.storageKey,
      };
    },
    blobDownloadUrl(sha256) {
      return client.blobDownloadUrl(sha256);
    },
    async draftWithCopilot(request) { return client.draftWithCopilot(request); },
    async listExtensions() { return (await client.listExtensions()).extensions; },
    async listConnectTools(profileSlug, options) {
      const res = await client.listConnectTools(profileSlug, options);
      return normalizeConnectToolsDiscoveryPayload(res);
    },
    async getObservedSchemas(slug) {
      const res = await client.getObservedSchemas(slug);
      return {
        ...(typeof res.flowVersionId === 'string' || res.flowVersionId === null ? { flowVersionId: res.flowVersionId } : {}),
        ...(typeof res.connectProfileSlug === 'string' || res.connectProfileSlug === null ? { connectProfileSlug: res.connectProfileSlug } : {}),
        ...(res.nodeMetadata && typeof res.nodeMetadata === 'object' ? { nodeMetadata: res.nodeMetadata as StudioObservedSchemas['nodeMetadata'] } : {}),
        byNodeId: res.byNodeId && typeof res.byNodeId === 'object' ? res.byNodeId : {},
        byToolName: res.byToolName && typeof res.byToolName === 'object' ? res.byToolName : {},
        ...(res.byScopedTool && typeof res.byScopedTool === 'object' ? { byScopedTool: res.byScopedTool } : {}),
      };
    },
    fetchFlowAnalytics: (slug, windowDays) => fetchFlowAnalytics(slug, windowDays, { client }),
    runServerAudit: (slug, definition) => runFlowServerAudit(slug, definition, { client }),
    fetchFlowOverlaps: () => fetchFlowOverlaps({ client }),
  };
}
