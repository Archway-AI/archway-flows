import { canonicalizeJson, sha256Hex } from '@archwayai/flows-config';
import { isValidRfc3339 } from './governance.js';

type ObjectValue = Record<string, unknown>;

function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export const SIMULATED_STEPS_NAMESPACE = '_simulated_steps';
export const LIVE_STEPS_NAMESPACE = '_live_steps';
export const STEP_CHILD_PROVENANCE_NAMESPACE = '_step_child_provenance';
export const RECONCILIATION_RESOLUTIONS_NAMESPACE = '_reconciliation_resolutions';

export interface StepChildProvenance {
  readonly simulatedCount: number;
  readonly liveCount: number;
  readonly unattestedCount: number;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function parseStepChildProvenance(value: unknown): StepChildProvenance | null {
  if (!object(value)) return null;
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

export function extractStepChildProvenanceMap(value: unknown): Map<string, StepChildProvenance> {
  const out = new Map<string, StepChildProvenance>();
  if (!object(value)) return out;
  const container = object(value.steps) ? value.steps : value;
  for (const [stepId, raw] of Object.entries(container)) {
    if (!stepId) continue;
    const parsed = parseStepChildProvenance(raw);
    if (parsed) out.set(stepId, parsed);
  }
  return out;
}

function isSimulatedRuntimeMode(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === 'demo' || normalized === 'simulated' || normalized === 'dry_run' || normalized === 'shadow';
}

export function isSimulatedStepOutput(value: unknown): boolean {
  if (!object(value)) return false;
  if (value.simulated === true || value.shadow === true || value.dryRun === true) return true;
  if (isSimulatedRuntimeMode(value.runtimeMode) || isSimulatedRuntimeMode(value.runtime_mode)) return true;
  if (
    object(value._meta) &&
    (value._meta.simulated === true ||
      isSimulatedRuntimeMode(value._meta.runtimeMode) ||
      isSimulatedRuntimeMode(value._meta.runtime_mode))
  ) {
    return true;
  }
  if (
    object(value.meta) &&
    (value.meta.simulated === true ||
      isSimulatedRuntimeMode(value.meta.runtimeMode) ||
      isSimulatedRuntimeMode(value.meta.runtime_mode))
  ) {
    return true;
  }
  return false;
}

export function isLiveStepOutput(value: unknown): boolean {
  if (!object(value)) return false;
  if (value.simulated === false) return true;
  if (
    (typeof value.runtimeMode === 'string' && value.runtimeMode.trim().toLowerCase() === 'live') ||
    (typeof value.runtime_mode === 'string' && value.runtime_mode.trim().toLowerCase() === 'live')
  ) {
    return true;
  }
  if (
    object(value._meta) &&
    (value._meta.simulated === false ||
      (typeof value._meta.runtimeMode === 'string' && value._meta.runtimeMode.trim().toLowerCase() === 'live') ||
      (typeof value._meta.runtime_mode === 'string' && value._meta.runtime_mode.trim().toLowerCase() === 'live'))
  ) {
    return true;
  }
  if (
    object(value.meta) &&
    (value.meta.simulated === false ||
      (typeof value.meta.runtimeMode === 'string' && value.meta.runtimeMode.trim().toLowerCase() === 'live') ||
      (typeof value.meta.runtime_mode === 'string' && value.meta.runtime_mode.trim().toLowerCase() === 'live'))
  ) {
    return true;
  }
  return false;
}

// Exact ECMAScript String.prototype.trim() WhiteSpace + LineTerminator code points (25 chars).
const ECMASCRIPT_WHITESPACE_SQL =
  "U&' \\0009\\000A\\000B\\000C\\000D\\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\2028\\2029\\202F\\205F\\3000\\FEFF'";

function runtimeModeFieldChecksSql(column: string, predicateSql: string): string {
  const fields: ReadonlyArray<{ readonly objCheck: string | null; readonly jsonExpr: string; readonly textExpr: string }> = [
    { objCheck: null, jsonExpr: `${column}->'runtimeMode'`, textExpr: `${column}->>'runtimeMode'` },
    { objCheck: null, jsonExpr: `${column}->'runtime_mode'`, textExpr: `${column}->>'runtime_mode'` },
    {
      objCheck: `jsonb_typeof(${column}->'_meta') = 'object'`,
      jsonExpr: `${column}->'_meta'->'runtimeMode'`,
      textExpr: `${column}->'_meta'->>'runtimeMode'`,
    },
    {
      objCheck: `jsonb_typeof(${column}->'_meta') = 'object'`,
      jsonExpr: `${column}->'_meta'->'runtime_mode'`,
      textExpr: `${column}->'_meta'->>'runtime_mode'`,
    },
    {
      objCheck: `jsonb_typeof(${column}->'meta') = 'object'`,
      jsonExpr: `${column}->'meta'->'runtimeMode'`,
      textExpr: `${column}->'meta'->>'runtimeMode'`,
    },
    {
      objCheck: `jsonb_typeof(${column}->'meta') = 'object'`,
      jsonExpr: `${column}->'meta'->'runtime_mode'`,
      textExpr: `${column}->'meta'->>'runtime_mode'`,
    },
  ];
  return fields
    .map(
      ({ objCheck, jsonExpr, textExpr }) =>
        `(${objCheck ? `${objCheck} AND ` : ''}jsonb_typeof(${jsonExpr}) = 'string' AND lower(btrim(${textExpr}, ${ECMASCRIPT_WHITESPACE_SQL})) ${predicateSql})`,
    )
    .join('\n    OR ');
}

export function simulatedStepOutputSql(column = 'output_json'): string {
  return `(jsonb_typeof(${column}) = 'object' AND (
    ${column}->'simulated' = 'true'::jsonb
    OR ${column}->'shadow' = 'true'::jsonb
    OR ${column}->'dryRun' = 'true'::jsonb
    OR (jsonb_typeof(${column}->'_meta') = 'object' AND ${column}->'_meta'->'simulated' = 'true'::jsonb)
    OR (jsonb_typeof(${column}->'meta') = 'object' AND ${column}->'meta'->'simulated' = 'true'::jsonb)
    OR ${runtimeModeFieldChecksSql(column, "IN ('demo', 'simulated', 'dry_run', 'shadow')")}
  ))`;
}

export function liveStepOutputSql(column = 'output_json'): string {
  return `(jsonb_typeof(${column}) = 'object' AND (
    ${column}->'simulated' = 'false'::jsonb
    OR (jsonb_typeof(${column}->'_meta') = 'object' AND ${column}->'_meta'->'simulated' = 'false'::jsonb)
    OR (jsonb_typeof(${column}->'meta') = 'object' AND ${column}->'meta'->'simulated' = 'false'::jsonb)
    OR ${runtimeModeFieldChecksSql(column, "= 'live'")}
  ))`;
}

export type PersistedStepProvenance = 'simulated' | 'live' | 'unattested' | 'internal';

export interface PersistedStepProvenanceInput {
  readonly status: string;
  readonly isInternalOnly: boolean;
  readonly isSimulated: boolean;
  readonly isAttestedLive?: boolean;
  readonly hasAmbiguousSimulatedOutput?: boolean;
  readonly hasLiveMarker: boolean;
  readonly hasNonNullOutputJson: boolean;
  readonly hasOutputBlobRef: boolean;
  readonly hasLedgerReceiptId: boolean;
  readonly hasLedgerActionId: boolean;
  readonly outputCleared?: boolean;
  readonly isExternalCapableComposite?: boolean;
  readonly childProvenance?: StepChildProvenance | null;
}

const NON_EXECUTED_EXTERNAL_STEP_STATUSES = new Set([
  'waiting_approval',
  'waiting',
  'running',
  'skipped',
  'cancelled',
  'pending',
  'queued',
]);

export function classifyPersistedStepProvenance(
  input: PersistedStepProvenanceInput,
): PersistedStepProvenance {
  if (input.isExternalCapableComposite === true) {
    if (NON_EXECUTED_EXTERNAL_STEP_STATUSES.has(input.status)) return 'internal';
    const child = input.childProvenance ?? null;
    if (!child) return 'unattested';
    if (child.simulatedCount === 0 && child.liveCount === 0 && child.unattestedCount === 0) {
      return 'internal';
    }
    if (child.liveCount === 0 && child.unattestedCount === 0 && child.simulatedCount > 0) {
      return 'simulated';
    }
    if (child.liveCount > 0 && child.simulatedCount === 0 && child.unattestedCount === 0) {
      return 'live';
    }
    if (child.liveCount > 0 && child.simulatedCount > 0) {
      return child.unattestedCount > 0 ? 'unattested' : 'live';
    }
    return 'unattested';
  }
  if (input.isInternalOnly) return 'internal';
  // Precedence 1 (V22-P1-02): Authoritative worker-attested simulation (`_simulated_steps` / explicit
  // worker `simulated: true`, NEVER ordinary business-output keys) takes precedence over ledger receipts
  // (`local_rcpt_*` / `actionId`) because governed demo actions legitimately record a local receipt while
  // being simulated. Checked before `isNonExecuted` so in-flight `running` simulated steps preserve `simulated: true`.
  if (input.isSimulated) return 'simulated';
  const isNonExecuted = NON_EXECUTED_EXTERNAL_STEP_STATUSES.has(input.status);
  if (isNonExecuted) return 'internal';
  // Precedence 2 & 3 (V21-P1-04 + V21-P1-05): Affirmative worker live attestation (`_live_steps`)
  // or an affirmative action ledger receipt (when NOT in worker `_simulated_steps`) ALWAYS establishes 'live'
  // for executed external steps — overriding business-output keys and surviving NULL `output_json` / `outputCleared`.
  if (input.isAttestedLive === true) return 'live';
  if (input.hasLedgerReceiptId) return 'live';
  if (
    (input.status === 'succeeded' || input.status === 'completed') &&
    input.hasLedgerActionId
  ) {
    return 'live';
  }
  if (input.outputCleared === true) return 'unattested';
  // HARD INVARIANT #2 (V21-P1-04): Unattested legacy steps whose ordinary business output carries
  // simulation-like keys (`simulated`, `shadow`, `dryRun`, `runtimeMode`, `_meta.simulated`) without
  // authoritative `_simulated_steps`, `_live_steps`, or a ledger receipt fail closed as 'unattested'.
  if (input.hasAmbiguousSimulatedOutput === true) return 'unattested';
  if (input.hasLiveMarker) return 'live';
  if (input.hasNonNullOutputJson) return 'live';
  if (input.hasOutputBlobRef) return 'unattested';
  return 'unattested';
}

function nonEmptyTrimmed(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function extractSimulatedStepIds(value: unknown): Set<string> {
  const ids = new Set<string>();
  if (!object(value) || !object(value.step_ids)) return ids;
  for (const [stepId, flag] of Object.entries(value.step_ids)) {
    if (flag === true) ids.add(stepId);
  }
  return ids;
}

export function extractLiveStepIds(value: unknown): Set<string> {
  const ids = new Set<string>();
  if (!object(value) || !object(value.step_ids)) return ids;
  for (const [stepId, flag] of Object.entries(value.step_ids)) {
    if (flag === true) ids.add(stepId);
  }
  return ids;
}

export function stepHasSimulatedEvidence(step: ObjectValue): boolean {
  if (step.provenance === 'simulated' || step.simulated === true) return true;
  const childProv = parseStepChildProvenance(step.child_provenance ?? step.childProvenance);
  return childProv !== null && childProv.simulatedCount > 0;
}

/**
 * Single authoritative run-level simulated-evidence reducer shared identically across
 * REST run summaries, SSE snapshots/updates, MCP `getRun(includeSteps: true)`, and
 * MCP `getRun(includeSteps: false)` (V22-P2-02).
 */
export function computeRunHasSimulatedSteps(params: {
  readonly steps: readonly ObjectValue[];
  readonly simulatedStepIds?: ReadonlySet<string>;
  readonly childProvenanceByStepId?: ReadonlyMap<string, StepChildProvenance>;
}): boolean {
  const simulatedStepIds = params.simulatedStepIds;
  const childProvenanceByStepId = params.childProvenanceByStepId;
  const recordedStepIds = new Set<string>();
  for (const step of params.steps) {
    const stepId = typeof step.id === 'string' && step.id.length > 0 ? step.id : '';
    if (stepId) recordedStepIds.add(stepId);
    if (stepHasSimulatedEvidence(step)) return true;
  }
  let anySimMatchedByRowId = false;
  if (simulatedStepIds && simulatedStepIds.size > 0) {
    for (const stepId of recordedStepIds) {
      if (simulatedStepIds.has(stepId)) {
        anySimMatchedByRowId = true;
        break;
      }
    }
  }
  let anyChildMatchedByRowId = false;
  if (childProvenanceByStepId && childProvenanceByStepId.size > 0) {
    for (const stepId of recordedStepIds) {
      if (childProvenanceByStepId.has(stepId)) {
        anyChildMatchedByRowId = true;
        break;
      }
    }
  }
  const matchedSimKeys = new Set<string>();
  const matchedChildKeys = new Set<string>();
  for (const step of params.steps) {
    const stepId = typeof step.id === 'string' && step.id.length > 0 ? step.id : '';
    const nodeId = typeof step.node_id === 'string' && step.node_id.length > 0 ? step.node_id : '';
    if (simulatedStepIds && simulatedStepIds.size > 0) {
      if (stepId && simulatedStepIds.has(stepId)) matchedSimKeys.add(stepId);
      else if (!anySimMatchedByRowId && nodeId && simulatedStepIds.has(nodeId)) matchedSimKeys.add(nodeId);
    }
    if (childProvenanceByStepId && childProvenanceByStepId.size > 0) {
      if (stepId && childProvenanceByStepId.has(stepId)) matchedChildKeys.add(stepId);
      else if (!anyChildMatchedByRowId && nodeId && childProvenanceByStepId.has(nodeId)) matchedChildKeys.add(nodeId);
    }
  }
  if (simulatedStepIds) {
    for (const simKey of simulatedStepIds) {
      if (!matchedSimKeys.has(simKey) && !recordedStepIds.has(simKey)) return true;
    }
  }
  if (childProvenanceByStepId) {
    for (const [childKey, cp] of childProvenanceByStepId.entries()) {
      if (cp.simulatedCount > 0 && !matchedChildKeys.has(childKey) && !recordedStepIds.has(childKey)) {
        return true;
      }
    }
  }
  return false;
}

export function normalizeStepRow(
  row: ObjectValue,
  simulatedOverride?: boolean,
  options?: {
    isInternalOnly?: boolean;
    isExternalCapableComposite?: boolean;
    childProvenance?: StepChildProvenance | null;
    isAttestedLive?: boolean;
    hasNonNullOutputJson?: boolean;
    hasLiveMarker?: boolean;
    hasOutputBlobRef?: boolean;
    outputCleared?: boolean;
  },
): ObjectValue {
  let clean = row;
  if (
    Object.hasOwn(clean, 'is_new') ||
    Object.hasOwn(clean, 'prev_status') ||
    Object.hasOwn(clean, 'output_simulated') ||
    Object.hasOwn(clean, 'output_live') ||
    Object.hasOwn(clean, 'output_child_provenance') ||
    Object.hasOwn(clean, 'has_output') ||
    Object.hasOwn(clean, 'has_output_json') ||
    Object.hasOwn(clean, 'simulated') ||
    Object.hasOwn(clean, 'provenance')
  ) {
    const {
      is_new: _ignoredNew,
      prev_status: _ignoredPrev,
      output_simulated: _ignoredOutSim,
      output_live: _ignoredOutLive,
      output_child_provenance: _ignoredOutChildProv,
      has_output: _ignoredHasOut,
      has_output_json: _ignoredHasOutJson,
      simulated: _ignoredSim,
      provenance: _ignoredProv,
      ...rest
    } = clean;
    clean = rest;
  }
  // Authoritative simulation comes ONLY from `_simulated_steps` override or explicit worker `simulated: true`,
  // NEVER from ordinary business-output JSON keys.
  const isSimulated = simulatedOverride === true || row.simulated === true;
  const hasAmbiguousSimulatedOutput =
    row.output_simulated === true || isSimulatedStepOutput(clean.output_json);
  const status = typeof clean.status === 'string' ? clean.status : '';
  // Never conflate SQL `output_json IS NULL` (`has_output === false`) with explicit output clearing.
  const outputCleared = options?.outputCleared === true || row.output_cleared === true;
  const hasNonNullOutputJson =
    options?.hasNonNullOutputJson !== undefined
      ? options.hasNonNullOutputJson
      : typeof row.has_output_json === 'boolean'
        ? row.has_output_json
        : clean.output_json !== undefined &&
          clean.output_json !== null &&
          row.sql_truncated !== true &&
          row.output_truncated !== true &&
          row.has_output !== false;
  const hasLiveMarker =
    options?.hasLiveMarker !== undefined
      ? options.hasLiveMarker
      : row.output_live === true || isLiveStepOutput(clean.output_json);
  const hasOutputBlobRef =
    options?.hasOutputBlobRef !== undefined
      ? options.hasOutputBlobRef
      : nonEmptyTrimmed(clean.output_blob_ref) !== null;
  const childProvenance =
    options?.childProvenance !== undefined
      ? options.childProvenance
      : parseStepChildProvenance(row.child_provenance ?? row.childProvenance);
  const provenance = classifyPersistedStepProvenance({
    status,
    isInternalOnly: options?.isInternalOnly === true,
    isExternalCapableComposite: options?.isExternalCapableComposite === true,
    childProvenance,
    isSimulated,
    isAttestedLive: options?.isAttestedLive === true,
    hasAmbiguousSimulatedOutput,
    hasLiveMarker,
    hasNonNullOutputJson,
    hasOutputBlobRef,
    hasLedgerReceiptId: nonEmptyTrimmed(clean.ledger_receipt_id) !== null,
    hasLedgerActionId: nonEmptyTrimmed(clean.ledger_action_id) !== null,
    outputCleared,
  });
  const childProvenanceField = childProvenance
    ? {
        child_provenance: {
          simulated_count: childProvenance.simulatedCount,
          live_count: childProvenance.liveCount,
          unattested_count: childProvenance.unattestedCount,
        },
      }
    : {};
  const provenanceField =
    provenance === 'simulated'
      ? { provenance, simulated: true as const, ...childProvenanceField }
      : provenance === 'live'
        ? { provenance, simulated: false as const, ...childProvenanceField }
        : { provenance, ...childProvenanceField };
  if (typeof clean.duration_ms === 'string' && /^-?\d+$/.test(clean.duration_ms)) {
    const parsed = Number(clean.duration_ms);
    if (Number.isSafeInteger(parsed)) return { ...clean, duration_ms: parsed, ...provenanceField };
  }
  return { ...clean, ...provenanceField };
}

export type RunProvenanceMode = 'fully_simulated' | 'fully_live' | 'mixed' | 'none' | 'unknown';

export type ReconciliationIssueCategory =
  | 'capture_reconciliation'
  | 'truncated_fulfillment'
  | 'mixed_provenance_run'
  | 'approval_attention'
  | 'routed_notification_failure'
  | 'unknown_provenance_run'
  | 'simulated_demo_run'
  | 'failed_run';

export const ALLOWED_RECONCILIATION_CATEGORIES = new Set<ReconciliationIssueCategory>([
  'capture_reconciliation',
  'truncated_fulfillment',
  'mixed_provenance_run',
  'approval_attention',
  'routed_notification_failure',
  'unknown_provenance_run',
  'simulated_demo_run',
  'failed_run',
]);

export type ReconciliationPriority = 'financial' | 'recent';

export interface ReconciliationCursor {
  readonly v: 1;
  readonly p: ReconciliationPriority;
  readonly r: number;
  readonly t: string;
  readonly id: string;
}

export function encodeReconciliationCursor(cursor: ReconciliationCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeReconciliationCursor(
  raw: string,
  expectedPriority: ReconciliationPriority,
): ReconciliationCursor | null {
  if (!raw || raw.length > 512 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!object(parsed)) return null;
  if (parsed.v !== 1) return null;
  if (parsed.p !== expectedPriority) return null;
  const maxRank = expectedPriority === 'financial' ? 1 : 0;
  if (typeof parsed.r !== 'number' || !Number.isInteger(parsed.r) || parsed.r < 0 || parsed.r > maxRank) return null;
  if (typeof parsed.t !== 'string' || !isValidRfc3339(parsed.t)) return null;
  if (typeof parsed.id !== 'string' || parsed.id.length === 0 || parsed.id.length > 128) return null;
  return {
    v: 1,
    p: expectedPriority,
    r: parsed.r,
    t: parsed.t,
    id: parsed.id,
  };
}

export function paymentReconciliationStepSql(alias = 's'): string {
  return `(
    jsonb_typeof(${alias}.output_json) = 'object' AND (
      ${alias}.output_json->>'status' = 'reconciliation_required'
      OR ${alias}.output_json->'reconciliationRequired' = 'true'::jsonb
      OR ${alias}.output_json->'reconciliation_required' = 'true'::jsonb
      OR COALESCE(
        ${alias}.output_json->>'settlementStatus',
        ${alias}.output_json->>'settlement_status',
        ${alias}.output_json->'data'->>'settlementStatus',
        ${alias}.output_json->'data'->>'settlement_status',
        ${alias}.output_json->'result'->>'settlementStatus',
        ${alias}.output_json->'result'->>'settlement_status'
      ) IN ('reconciliation_required', 'pending_reconciliation')
      OR COALESCE(
        ${alias}.output_json->'data'->>'status',
        ${alias}.output_json->'result'->>'status',
        ${alias}.output_json->'body'->>'status',
        ${alias}.output_json->'receipt'->>'status'
      ) = 'reconciliation_required'
      OR ${alias}.output_json->'data'->'reconciliationRequired' = 'true'::jsonb
      OR ${alias}.output_json->'data'->'reconciliation_required' = 'true'::jsonb
      OR ${alias}.output_json->'result'->'reconciliationRequired' = 'true'::jsonb
      OR ${alias}.output_json->'result'->'reconciliation_required' = 'true'::jsonb
      OR (${alias}.output_json->'captured' = 'false'::jsonb AND (${alias}.output_json->'pending' = 'true'::jsonb OR ${alias}.output_json->>'status' = 'pending'))
      OR ${alias}.output_json->>'tag' = 'payment-capture-pending-reconciliation'
      OR ${alias}.output_json->>'added_tag' = 'payment-capture-pending-reconciliation'
    )
  )`;
}

export interface RunReconciliationItemResolution {
  resolved_at: string;
  resolved_by: string;
  note: string | null;
}

export interface StoredReconciliationIssueResolution {
  issue_key: string;
  category: ReconciliationIssueCategory;
  step_id: string;
  evidence_digest: string;
  resolved_at: string;
  resolved_by: string;
  note: string | null;
}

export interface StoredReconciliationResolutionMapV2 {
  version: 2;
  items: Record<string, StoredReconciliationIssueResolution>;
}

export interface RunReconciliationResolution {
  issue_key: string | null;
  evidence_digest: string | null;
  resolved_at: string;
  resolved_by: string;
  note: string | null;
  step_id: string | null;
  category: string | null;
}

export interface RunReconciliationIssueItem {
  issue_key: string;
  category: ReconciliationIssueCategory;
  step_id: string;
  node_id: string | null;
  step_record_id: string | null;
  ledger_action_id: string | null;
  evidence_digest: string;
  detail_kind: string | null;
  settlement_status: string | null;
  receipt_id: string | null;
  tool_name: string | null;
  error_summary: string | null;
  resolved: boolean;
  resolution: RunReconciliationItemResolution | null;
}

export interface RunReconciliationSummary {
  payment_reconciliation_count: number;
  first_payment_step_id: string | null;
  first_payment_settlement_status: string | null;
  first_payment_receipt_id: string | null;
  truncated_fulfillment_count: number;
  first_truncated_step_id: string | null;
  manual_review_routing_count: number;
  first_manual_review_routing_step_id: string | null;
  expired_approval_count: number;
  first_expired_approval_step_id: string | null;
  declined_approval_count: number;
  first_declined_approval_step_id: string | null;
  routed_error_count: number;
  first_routed_error_step_id: string | null;
  first_routed_error_tool_name: string | null;
  recorded_step_count: number;
  simulated_step_count: number;
  live_step_count: number;
  unattested_external_step_count: number;
  provenance_mode: RunProvenanceMode;
  items: RunReconciliationIssueItem[];
  unresolved_items: RunReconciliationIssueItem[];
  resolved_items: RunReconciliationIssueItem[];
  unresolved_count: number;
  resolved_count: number;
  resolved: boolean;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution_note: string | null;
}

export function parseStoredIssueResolution(value: unknown): StoredReconciliationIssueResolution | null {
  if (!object(value)) return null;
  const issueKey = nonEmptyTrimmed(value.issue_key ?? value.issueKey);
  const categoryRaw = nonEmptyTrimmed(value.category);
  const stepId = nonEmptyTrimmed(value.step_id ?? value.stepId);
  const evidenceDigest = nonEmptyTrimmed(value.evidence_digest ?? value.evidenceDigest);
  const resolvedAt = nonEmptyTrimmed(value.resolved_at ?? value.resolvedAt);
  const resolvedBy = nonEmptyTrimmed(value.resolved_by ?? value.resolvedBy);
  if (
    !issueKey ||
    !categoryRaw ||
    !ALLOWED_RECONCILIATION_CATEGORIES.has(categoryRaw as ReconciliationIssueCategory) ||
    !stepId ||
    !evidenceDigest ||
    !resolvedAt ||
    !resolvedBy
  ) {
    return null;
  }
  return {
    issue_key: issueKey,
    category: categoryRaw as ReconciliationIssueCategory,
    step_id: stepId,
    evidence_digest: evidenceDigest,
    resolved_at: resolvedAt,
    resolved_by: resolvedBy,
    note: nonEmptyTrimmed(value.note ?? value.resolution_note),
  };
}

export function parseReconciliationResolutions(value: unknown): {
  readonly byIssueKey: Map<string, StoredReconciliationIssueResolution>;
  readonly legacyScoped: RunReconciliationResolution | null;
} {
  const byIssueKey = new Map<string, StoredReconciliationIssueResolution>();
  if (!object(value)) return { byIssueKey, legacyScoped: null };
  if (value.version === 2 && object(value.items)) {
    for (const [key, rawEntry] of Object.entries(value.items)) {
      const parsed = parseStoredIssueResolution(rawEntry);
      if (parsed && parsed.issue_key === key) {
        byIssueKey.set(parsed.issue_key, parsed);
      }
    }
    return { byIssueKey, legacyScoped: null };
  }
  // Legacy v1 compatibility: only match if scoped to BOTH category and step_id.
  // Never allow an unscoped v1 record to hide unrelated issues on the run.
  const resolvedAt = nonEmptyTrimmed(value.resolvedAt ?? value.resolved_at);
  const resolvedBy = nonEmptyTrimmed(value.resolvedBy ?? value.resolved_by);
  const stepId = nonEmptyTrimmed(value.stepId ?? value.step_id);
  const category = nonEmptyTrimmed(value.category);
  if (
    resolvedAt &&
    resolvedBy &&
    stepId &&
    category &&
    ALLOWED_RECONCILIATION_CATEGORIES.has(category as ReconciliationIssueCategory)
  ) {
    return {
      byIssueKey,
      legacyScoped: {
        issue_key: null,
        evidence_digest: null,
        resolved_at: resolvedAt,
        resolved_by: resolvedBy,
        note: nonEmptyTrimmed(value.note ?? value.resolution_note),
        step_id: stepId,
        category,
      },
    };
  }
  return { byIssueKey, legacyScoped: null };
}

function computeIssueEvidenceDigest(payload: Record<string, unknown>): string {
  return sha256Hex(canonicalizeJson(payload)).slice(0, 16);
}

function parseTimestampMicros(value: unknown): bigint | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? BigInt(ms) * 1000n : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/i.exec(trimmed);
  if (match) {
    const [, datePart, timePart, fracPart, tzPart] = match;
    const normalizedTz =
      tzPart!.length === 5 && !tzPart!.includes(':')
        ? `${tzPart!.slice(0, 3)}:${tzPart!.slice(3)}`
        : tzPart!.toUpperCase();
    const baseMs = Date.parse(`${datePart}T${timePart}${normalizedTz}`);
    if (!Number.isFinite(baseMs)) return null;
    const microsText = (fracPart ?? '').slice(0, 6).padEnd(6, '0');
    return BigInt(baseMs) * 1000n + BigInt(microsText);
  }
  const parsedMs = Date.parse(trimmed);
  return Number.isFinite(parsedMs) ? BigInt(parsedMs) * 1000n : null;
}

export function selectRunTimestampIso(sqlMicros: unknown, fallbackValue: unknown): string | null {
  const precise = nonEmptyTrimmed(sqlMicros);
  if (precise) return precise;
  if (fallbackValue instanceof Date) return fallbackValue.toISOString();
  return nonEmptyTrimmed(fallbackValue);
}

function readObservedTimestamp(record: ObjectValue | null | undefined): unknown {
  if (!record) return null;
  return record.finished_at ?? record.started_at ?? record.updated_at ?? null;
}

export function stepMatchesLegacyStepId(step: ObjectValue, requestedStepId: string): boolean {
  const stepId = typeof step.id === 'string' && step.id.length > 0 ? step.id : null;
  const nodeId = typeof step.node_id === 'string' && step.node_id.length > 0 ? step.node_id : null;
  const ledgerActionId = nonEmptyTrimmed(step.ledger_action_id);
  const outActionId = nonEmptyTrimmed(step.out_action_id);
  return (
    nodeId === requestedStepId ||
    stepId === requestedStepId ||
    ledgerActionId === requestedStepId ||
    outActionId === requestedStepId
  );
}

export function issueMatchesRequestedStepId(item: RunReconciliationIssueItem, requestedStepId: string): boolean {
  return (
    item.step_id === requestedStepId ||
    item.node_id === requestedStepId ||
    item.step_record_id === requestedStepId ||
    item.ledger_action_id === requestedStepId
  );
}

export const RECONCILIATION_INTERNAL_STEP_TYPES = new Set([
  'trigger', 'webhook', 'schedule', 'connections_event', 'manual', 'form', 'chat', 'email', 'poll',
  'branch', 'switch', 'wait', 'hold_until', 'noop', 'stop_and_error', 'respond_to_webhook',
  'transform', 'filter', 'for_each', 'parallel', 'merge', 'dedupe', 'limit', 'sort',
  'split_out', 'aggregate', 'compare_datasets', 'code', 'file_transform',
]);

export const RECONCILIATION_EXTERNAL_STEP_TYPES = new Set([
  'connect_tool', 'refresh_entity', 'http_request', 'query', 'approval', 'subflow', 'llm', 'agent', 'agent_loop', 'cli',
]);

export interface DefinitionGraphNodeFact {
  type: string;
  tool: string | null;
  onError: unknown;
  insideForEach: boolean;
}

export interface DefinitionGraphFacts {
  readonly triggerId: string | null;
  readonly nodesById: Map<string, DefinitionGraphNodeFact>;
  readonly errorEdgesByFrom: Map<string, Set<string>>;
  readonly externalCapableCompositeNodeIds: ReadonlySet<string>;
}

export function resolveDefinitionStepScope(
  nodeId: string,
  facts: Pick<DefinitionGraphFacts, 'triggerId' | 'nodesById' | 'externalCapableCompositeNodeIds'>,
): { readonly isInternalOnly: boolean; readonly isExternalCapableComposite: boolean } {
  const defNode = nodeId ? facts.nodesById.get(nodeId) : undefined;
  const isExternalCapableComposite = Boolean(
    nodeId && facts.externalCapableCompositeNodeIds.has(nodeId),
  );
  if (isExternalCapableComposite) {
    return { isInternalOnly: false, isExternalCapableComposite: true };
  }
  if (defNode) {
    if (defNode.type === 'subflow') {
      // Inline subflow verified to contain only purely-internal nodes.
      return { isInternalOnly: defNode.tool === null, isExternalCapableComposite: false };
    }
    const isExternal =
      RECONCILIATION_EXTERNAL_STEP_TYPES.has(defNode.type) || defNode.tool !== null;
    const isInternalOnly = !isExternal && RECONCILIATION_INTERNAL_STEP_TYPES.has(defNode.type);
    return { isInternalOnly, isExternalCapableComposite: false };
  }
  return {
    isInternalOnly: facts.triggerId !== null && nodeId === facts.triggerId,
    isExternalCapableComposite: false,
  };
}

export function collectDefinitionGraphFacts(definition: unknown): DefinitionGraphFacts {
  const nodesById = new Map<string, DefinitionGraphNodeFact>();
  const errorEdgesByFrom = new Map<string, Set<string>>();
  const externalCapableCompositeNodeIds = new Set<string>();
  let triggerId: string | null = null;
  if (!object(definition)) {
    return { triggerId, nodesById, errorEdgesByFrom, externalCapableCompositeNodeIds };
  }

  if (object(definition.trigger) && typeof definition.trigger.id === 'string' && definition.trigger.id.length > 0) {
    triggerId = definition.trigger.id;
    nodesById.set(triggerId, {
      type: typeof definition.trigger.type === 'string' ? definition.trigger.type : 'trigger',
      tool: null,
      onError: undefined,
      insideForEach: false,
    });
  }

  const isDirectExternal = (nodeType: string, tool: string | null): boolean =>
    (nodeType !== 'subflow' && RECONCILIATION_EXTERNAL_STEP_TYPES.has(nodeType)) || tool !== null;

  const extractNodeTool = (rawNode: ObjectValue): string | null =>
    typeof rawNode.tool === 'string' && rawNode.tool.trim().length > 0 ? rawNode.tool.trim() : null;

  const indexLevelEdges = (
    rawEdges: unknown,
    recordErrorEdges: boolean,
  ): {
    readonly outgoing: Map<string, Set<string>>;
    readonly itemTargets: Map<string, Set<string>>;
  } => {
    const outgoing = new Map<string, Set<string>>();
    const itemTargets = new Map<string, Set<string>>();
    if (!Array.isArray(rawEdges)) return { outgoing, itemTargets };
    for (const rawEdge of rawEdges) {
      if (!object(rawEdge)) continue;
      if (typeof rawEdge.from !== 'string' || typeof rawEdge.to !== 'string' || !rawEdge.from || !rawEdge.to) {
        continue;
      }
      if (recordErrorEdges && rawEdge.port === 'error') {
        let targets = errorEdgesByFrom.get(rawEdge.from);
        if (!targets) {
          targets = new Set<string>();
          errorEdgesByFrom.set(rawEdge.from, targets);
        }
        targets.add(rawEdge.to);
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
  // NEVER mutates parent-scope `nodesById`, `errorEdgesByFrom`, or `externalCapableCompositeNodeIds`,
  // so nested child node IDs can never shadow or overwrite top-level parent nodes.
  const hasNestedExternalCapableNodes = (
    rawNodes: unknown,
    rawEdges: unknown,
    depth: number,
  ): boolean => {
    if (depth > 16) return true;
    if (!Array.isArray(rawNodes)) return false;

    const levelNodes = new Map<string, ObjectValue>();
    for (const rawNode of rawNodes) {
      if (!object(rawNode) || typeof rawNode.id !== 'string' || !rawNode.id) continue;
      if (!levelNodes.has(rawNode.id)) levelNodes.set(rawNode.id, rawNode);
    }
    const { outgoing, itemTargets } = indexLevelEdges(rawEdges, false);
    const cache = new Map<string, boolean>();
    const active = new Set<string>();

    const evaluateNested = (rawNode: ObjectValue): boolean => {
      const nodeId = String(rawNode.id);
      if (cache.has(nodeId)) return cache.get(nodeId)!;
      if (active.has(nodeId)) return false;
      active.add(nodeId);

      const nodeType = typeof rawNode.type === 'string' ? rawNode.type : '';
      const tool = extractNodeTool(rawNode);
      let externalCapable = false;

      if (nodeType === 'for_each') {
        let bodyHasExternal = false;
        if (object(rawNode.body)) {
          bodyHasExternal = hasNestedExternalCapableNodes(rawNode.body.nodes, rawNode.body.edges, depth + 1);
        } else if (Array.isArray(rawNode.body)) {
          bodyHasExternal = hasNestedExternalCapableNodes(rawNode.body, undefined, depth + 1);
        } else {
          const seeds = itemTargets.get(nodeId);
          if (seeds && seeds.size > 0) {
            const visited = new Set<string>();
            const queue = [...seeds];
            while (queue.length > 0) {
              const targetId = queue.shift()!;
              if (targetId === nodeId || visited.has(targetId)) continue;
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
        externalCapable = bodyHasExternal || tool !== null;
      } else if (nodeType === 'subflow') {
        const inlineDef =
          object(rawNode.definition) && Array.isArray(rawNode.definition.nodes)
            ? rawNode.definition
            : object(rawNode.subflow) && Array.isArray(rawNode.subflow.nodes)
              ? rawNode.subflow
              : null;
        if (inlineDef !== null) {
          const subflowHasExternal = hasNestedExternalCapableNodes(
            inlineDef.nodes,
            inlineDef.edges,
            depth + 1,
          );
          externalCapable = subflowHasExternal || tool !== null;
        } else {
          externalCapable = true;
        }
      } else {
        externalCapable = isDirectExternal(nodeType, tool);
      }

      active.delete(nodeId);
      cache.set(nodeId, externalCapable);
      return externalCapable;
    };

    let anyExternal = false;
    for (const rawNode of levelNodes.values()) {
      if (evaluateNested(rawNode)) anyExternal = true;
    }
    return anyExternal;
  };

  // Top-level (parent execution scope) indexing and composite capability evaluation.
  const { outgoing: topOutgoing, itemTargets: topItemTargets } = indexLevelEdges(definition.edges, true);
  if (Array.isArray(definition.nodes)) {
    const topLevelNodes = new Map<string, ObjectValue>();
    for (const rawNode of definition.nodes) {
      if (!object(rawNode) || typeof rawNode.id !== 'string' || !rawNode.id) continue;
      if (!topLevelNodes.has(rawNode.id)) {
        topLevelNodes.set(rawNode.id, rawNode);
        const nodeType = typeof rawNode.type === 'string' ? rawNode.type : '';
        if (!nodesById.has(rawNode.id)) {
          nodesById.set(rawNode.id, {
            type: nodeType,
            tool: extractNodeTool(rawNode),
            onError: rawNode.onError,
            insideForEach: false,
          });
        }
      }
    }

    const topExternalCache = new Map<string, boolean>();
    const topActive = new Set<string>();

    const evaluateTopLevelNode = (rawNode: ObjectValue, markInsideForEach: boolean): boolean => {
      const nodeId = String(rawNode.id);
      if (markInsideForEach) {
        const fact = nodesById.get(nodeId);
        if (fact) fact.insideForEach = true;
      }
      if (topExternalCache.has(nodeId)) {
        return topExternalCache.get(nodeId)!;
      }
      if (topActive.has(nodeId)) {
        return false;
      }
      topActive.add(nodeId);

      const nodeType = typeof rawNode.type === 'string' ? rawNode.type : '';
      const tool = extractNodeTool(rawNode);
      let externalCapable = false;

      if (nodeType === 'for_each') {
        let bodyHasExternal = false;
        if (object(rawNode.body)) {
          bodyHasExternal = hasNestedExternalCapableNodes(rawNode.body.nodes, rawNode.body.edges, 1);
        } else if (Array.isArray(rawNode.body)) {
          bodyHasExternal = hasNestedExternalCapableNodes(rawNode.body, undefined, 1);
        } else {
          const seeds = topItemTargets.get(nodeId);
          if (seeds && seeds.size > 0) {
            const visited = new Set<string>();
            const queue = [...seeds];
            while (queue.length > 0) {
              const targetId = queue.shift()!;
              if (targetId === nodeId || visited.has(targetId)) continue;
              const targetNode = topLevelNodes.get(targetId);
              if (!targetNode) continue;
              visited.add(targetId);
              if (evaluateTopLevelNode(targetNode, true)) {
                bodyHasExternal = true;
              }
              const nextTargets = topOutgoing.get(targetId);
              if (nextTargets) {
                for (const nextId of nextTargets) {
                  if (!visited.has(nextId)) queue.push(nextId);
                }
              }
            }
          }
        }
        if (bodyHasExternal) {
          externalCapableCompositeNodeIds.add(nodeId);
        }
        externalCapable = bodyHasExternal || tool !== null;
      } else if (nodeType === 'subflow') {
        const inlineDef =
          object(rawNode.definition) && Array.isArray(rawNode.definition.nodes)
            ? rawNode.definition
            : object(rawNode.subflow) && Array.isArray(rawNode.subflow.nodes)
              ? rawNode.subflow
              : null;
        if (inlineDef !== null) {
          const subflowHasExternal = hasNestedExternalCapableNodes(
            inlineDef.nodes,
            inlineDef.edges,
            1,
          );
          if (subflowHasExternal) {
            externalCapableCompositeNodeIds.add(nodeId);
          }
          externalCapable = subflowHasExternal || tool !== null;
        } else {
          // Non-embedded subflow reference: target definition is external and may run external actions.
          externalCapableCompositeNodeIds.add(nodeId);
          externalCapable = true;
        }
      } else {
        externalCapable = isDirectExternal(nodeType, tool);
      }

      topActive.delete(nodeId);
      topExternalCache.set(nodeId, externalCapable);
      return externalCapable;
    };

    for (const rawNode of topLevelNodes.values()) {
      evaluateTopLevelNode(rawNode, false);
    }
  }
  return { triggerId, nodesById, errorEdgesByFrom, externalCapableCompositeNodeIds };
}

function isDisablingOnErrorConfig(onError: unknown): boolean {
  if (onError === 'fail' || onError === 'continue') return true;
  if (!object(onError)) return false;
  return (
    onError.strategy === 'fail' ||
    onError.strategy === 'continue' ||
    onError.mode === 'fail' ||
    onError.mode === 'continue'
  );
}

export interface SummarizeRunContext {
  readonly status?: string | null;
  readonly errorSummary?: string | null;
  readonly awaitingApproval?: boolean;
  readonly pendingActionId?: string | null;
  readonly startedAt?: string | null;
  readonly finishedAt?: string | null;
  readonly updatedAt?: string | null;
}

interface DraftReconciliationIssue {
  readonly item: Omit<RunReconciliationIssueItem, 'resolved' | 'resolution'>;
  readonly occurredAt: unknown;
  readonly isProvenanceSummary?: boolean;
}

export function summarizeRunReconciliation(
  fact: ObjectValue,
  runCtx: SummarizeRunContext = {},
): {
  summary: RunReconciliationSummary;
  resolution: RunReconciliationResolution | null;
  hasSimulatedSteps: boolean;
} {
  const parsedResolutions = parseReconciliationResolutions(fact.reconciliation_resolution_json);
  const rawSteps = Array.isArray(fact.step_facts) ? (fact.step_facts as ObjectValue[]) : null;
  const runStatus =
    typeof runCtx.status === 'string'
      ? runCtx.status
      : typeof fact.run_status === 'string'
        ? fact.run_status
        : '';
  const runErrorSummary =
    typeof runCtx.errorSummary === 'string'
      ? runCtx.errorSummary
      : typeof fact.run_error_summary === 'string'
        ? fact.run_error_summary
        : null;
  const awaitingApproval = runCtx.awaitingApproval === true;
  const pendingActionId = nonEmptyTrimmed(runCtx.pendingActionId ?? fact.pending_action_id);
  const runObservedAt =
    nonEmptyTrimmed(fact.run_finished_at) ??
    nonEmptyTrimmed(fact.finished_at_iso) ??
    runCtx.finishedAt ??
    fact.finished_at ??
    nonEmptyTrimmed(fact.run_started_at) ??
    nonEmptyTrimmed(fact.started_at_iso) ??
    runCtx.startedAt ??
    fact.started_at ??
    nonEmptyTrimmed(fact.run_updated_at) ??
    runCtx.updatedAt ??
    fact.updated_at ??
    null;

  const finalizeDraftItems = (drafts: readonly DraftReconciliationIssue[]): RunReconciliationIssueItem[] => {
    const finalized: RunReconciliationIssueItem[] = drafts.map(({ item }) => {
      const exact = parsedResolutions.byIssueKey.get(item.issue_key);
      if (exact) {
        return {
          ...item,
          resolved: true,
          resolution: {
            resolved_at: exact.resolved_at,
            resolved_by: exact.resolved_by,
            note: exact.note,
          },
        };
      }
      return { ...item, resolved: false, resolution: null };
    });

    // Digest-less legacy v1 records NEVER match multiple issues or suppress newer/un-timestamped attempts.
    const legacy = parsedResolutions.legacyScoped;
    if (legacy && legacy.step_id !== null) {
      const legacyResolvedMicros = parseTimestampMicros(legacy.resolved_at);
      if (legacyResolvedMicros !== null) {
        const matchingIndices: number[] = [];
        for (let idx = 0; idx < finalized.length; idx += 1) {
          const item = finalized[idx]!;
          if (
            item.category === legacy.category &&
            issueMatchesRequestedStepId(item, legacy.step_id)
          ) {
            matchingIndices.push(idx);
          }
        }
        if (matchingIndices.length === 1) {
          const targetIdx = matchingIndices[0]!;
          const targetItem = finalized[targetIdx]!;
          const targetDraft = drafts[targetIdx]!;
          const targetMicros = parseTimestampMicros(targetDraft.occurredAt);
          let historyAllowsBinding = !targetItem.resolved && targetMicros !== null && targetMicros <= legacyResolvedMicros;
          if (historyAllowsBinding && rawSteps !== null) {
            if (targetDraft.isProvenanceSummary) {
              historyAllowsBinding =
                rawSteps.length > 0 &&
                rawSteps.every(step => {
                  const ts = parseTimestampMicros(readObservedTimestamp(step));
                  return ts !== null && ts <= legacyResolvedMicros;
                });
            } else if (legacy.step_id !== '__run__') {
              const aliasSteps = rawSteps.filter(step => stepMatchesLegacyStepId(step, legacy.step_id!));
              if (aliasSteps.length > 1) {
                historyAllowsBinding = false;
              } else {
                for (const step of aliasSteps) {
                  const ts = parseTimestampMicros(readObservedTimestamp(step));
                  if (ts === null || ts > legacyResolvedMicros) {
                    historyAllowsBinding = false;
                    break;
                  }
                }
              }
              if (historyAllowsBinding && targetItem.node_id !== null) {
                const nodeSteps = rawSteps.filter(step => step.node_id === targetItem.node_id);
                if (nodeSteps.length > 1 && legacy.step_id === targetItem.node_id) {
                  historyAllowsBinding = false;
                } else {
                  for (const step of nodeSteps) {
                    const ts = parseTimestampMicros(readObservedTimestamp(step));
                    if (ts === null || ts > legacyResolvedMicros) {
                      historyAllowsBinding = false;
                      break;
                    }
                  }
                }
              }
            }
          }
          if (historyAllowsBinding) {
            finalized[targetIdx] = {
              ...targetItem,
              resolved: true,
              resolution: {
                resolved_at: legacy.resolved_at,
                resolved_by: legacy.resolved_by,
                note: legacy.note,
              },
            };
          }
        }
      }
    }

    return finalized;
  };

  if (rawSteps === null) {
    const fallbackDrafts: DraftReconciliationIssue[] = [];
    if (runStatus === 'failed' || runStatus === 'timed_out' || runStatus === 'start_failed') {
      const digest = computeIssueEvidenceDigest({
        category: 'failed_run',
        status: runStatus,
        error_summary: runErrorSummary,
      });
      fallbackDrafts.push({
        item: {
          issue_key: `failed_run:__run__:${digest}`,
          category: 'failed_run',
          step_id: '__run__',
          node_id: null,
          step_record_id: null,
          ledger_action_id: null,
          evidence_digest: digest,
          detail_kind: 'failed_run',
          settlement_status: null,
          receipt_id: null,
          tool_name: null,
          error_summary: runErrorSummary,
        },
        occurredAt: runObservedAt,
      });
    }
    if (runStatus === 'waiting_approval' || awaitingApproval) {
      const stepId = pendingActionId ?? '__run__';
      const digest = computeIssueEvidenceDigest({
        category: 'approval_attention',
        detail_kind: 'waiting_approval',
        ledger_action_id: pendingActionId,
        status: 'waiting_approval',
      });
      fallbackDrafts.push({
        item: {
          issue_key: `approval_attention:${stepId}:${digest}`,
          category: 'approval_attention',
          step_id: stepId,
          node_id: null,
          step_record_id: null,
          ledger_action_id: pendingActionId,
          evidence_digest: digest,
          detail_kind: 'waiting_approval',
          settlement_status: null,
          receipt_id: null,
          tool_name: null,
          error_summary: null,
        },
        occurredAt: runObservedAt,
      });
    }
    const fallbackItems = finalizeDraftItems(fallbackDrafts);
    const unresolvedItems = fallbackItems.filter(item => !item.resolved);
    const resolvedItems = fallbackItems.filter(item => item.resolved);
    const isFullyResolved = fallbackItems.length > 0 && unresolvedItems.length === 0;
    const latestResolved = isFullyResolved
      ? [...resolvedItems].sort((a, b) =>
          (b.resolution?.resolved_at ?? '').localeCompare(a.resolution?.resolved_at ?? ''),
        )[0] ?? null
      : null;
    const topResolution: RunReconciliationResolution | null =
      latestResolved && latestResolved.resolution
        ? {
            issue_key: latestResolved.issue_key,
            evidence_digest: latestResolved.evidence_digest,
            resolved_at: latestResolved.resolution.resolved_at,
            resolved_by: latestResolved.resolution.resolved_by,
            note: latestResolved.resolution.note,
            step_id: latestResolved.step_id,
            category: latestResolved.category,
          }
        : null;
    return {
      resolution: topResolution,
      hasSimulatedSteps: fact.has_simulated_steps === true,
      summary: {
        payment_reconciliation_count: 0,
        first_payment_step_id: null,
        first_payment_settlement_status: null,
        first_payment_receipt_id: null,
        truncated_fulfillment_count: 0,
        first_truncated_step_id: null,
        manual_review_routing_count: 0,
        first_manual_review_routing_step_id: null,
        expired_approval_count: 0,
        first_expired_approval_step_id: null,
        declined_approval_count: 0,
        first_declined_approval_step_id: null,
        routed_error_count: 0,
        first_routed_error_step_id: null,
        first_routed_error_tool_name: null,
        recorded_step_count: 0,
        simulated_step_count: 0,
        live_step_count: 0,
        unattested_external_step_count: 0,
        provenance_mode: 'unknown',
        items: fallbackItems,
        unresolved_items: unresolvedItems,
        resolved_items: resolvedItems,
        unresolved_count: unresolvedItems.length,
        resolved_count: resolvedItems.length,
        resolved: isFullyResolved,
        resolved_at: topResolution?.resolved_at ?? null,
        resolved_by: topResolution?.resolved_by ?? null,
        resolution_note: topResolution?.note ?? null,
      },
    };
  }

  const simulatedStepIds = new Set<string>();
  if (object(fact.simulated_step_ids)) {
    for (const [key, flag] of Object.entries(fact.simulated_step_ids)) {
      if (flag === true && key.length > 0) simulatedStepIds.add(key);
    }
  }
  const liveStepIds = new Set<string>();
  if (object(fact.live_step_ids)) {
    for (const [key, flag] of Object.entries(fact.live_step_ids)) {
      if (flag === true && key.length > 0) liveStepIds.add(key);
    }
  }

  const graphFacts = collectDefinitionGraphFacts(fact.flow_definition_json);
  const { nodesById, errorEdgesByFrom } = graphFacts;
  const stepChildProvenanceMap = extractStepChildProvenanceMap(fact.step_child_provenance);
  const executedNodeIds = new Set<string>();
  const recordedStepIds = new Set<string>();
  const latestByNodeId = new Map<string, ObjectValue>();
  const nonApprovalEvalSteps = new Map<string, ObjectValue>();
  const approvalInstances = new Map<string, ObjectValue>();

  const isApprovalStepRow = (step: ObjectValue, defNode: { type: string } | undefined): boolean =>
    defNode?.type === 'approval' ||
    nonEmptyTrimmed(step.ledger_action_id) !== null ||
    nonEmptyTrimmed(step.out_action_id) !== null ||
    step.out_has_warrant === true ||
    step.status === 'waiting_approval' ||
    step.status === 'expired';

  for (const step of rawSteps) {
    const stepRowId = typeof step.id === 'string' && step.id.length > 0 ? step.id : '';
    if (stepRowId) recordedStepIds.add(stepRowId);
    const nodeId = typeof step.node_id === 'string' ? step.node_id : '';
    if (!nodeId) continue;
    executedNodeIds.add(nodeId);
    const defNode = nodesById.get(nodeId);
    const incomingAttempt = typeof step.attempt === 'number' ? step.attempt : 1;

    const existingLatest = latestByNodeId.get(nodeId);
    const existingLatestAttempt = typeof existingLatest?.attempt === 'number' ? existingLatest.attempt : 0;
    if (!existingLatest || incomingAttempt >= existingLatestAttempt) {
      latestByNodeId.set(nodeId, step);
    }

    // Preserve EVERY independent step execution inside for_each loops; outside for_each keep max attempt per node.
    const evalKey = defNode?.insideForEach && stepRowId ? `step:${nodeId}:${stepRowId}` : `node:${nodeId}`;
    const existingEval = nonApprovalEvalSteps.get(evalKey);
    const existingEvalAttempt = typeof existingEval?.attempt === 'number' ? existingEval.attempt : 0;
    if (!existingEval || incomingAttempt >= existingEvalAttempt) {
      nonApprovalEvalSteps.set(evalKey, step);
    }

    // Preserve EVERY independent approval instance by ledger_action_id or (node_id, step_record_id).
    if (isApprovalStepRow(step, defNode)) {
      const effectiveActionId =
        nonEmptyTrimmed(step.ledger_action_id) ?? nonEmptyTrimmed(step.out_action_id);
      const approvalKey = effectiveActionId
        ? `action:${effectiveActionId}`
        : stepRowId
          ? `step:${nodeId}:${stepRowId}`
          : `node:${nodeId}:${incomingAttempt}`;
      const existingApproval = approvalInstances.get(approvalKey);
      const existingApprovalAttempt = typeof existingApproval?.attempt === 'number' ? existingApproval.attempt : 0;
      if (!existingApproval || incomingAttempt >= existingApprovalAttempt) {
        approvalInstances.set(approvalKey, step);
      }
    }
  }

  // Production worker callbacks persist DB step-record IDs (`s.id`) in `_simulated_steps`.
  // Fall back to `node_id` ONLY when no recorded step row matched by `s.id`.
  let anyMatchedByRowId = false;
  for (const stepRowId of recordedStepIds) {
    if (simulatedStepIds.has(stepRowId)) {
      anyMatchedByRowId = true;
      break;
    }
  }
  let anyLiveMatchedByRowId = false;
  for (const stepRowId of recordedStepIds) {
    if (liveStepIds.has(stepRowId)) {
      anyLiveMatchedByRowId = true;
      break;
    }
  }
  let anyChildProvMatchedByRowId = false;
  for (const stepRowId of recordedStepIds) {
    if (stepChildProvenanceMap.has(stepRowId)) {
      anyChildProvMatchedByRowId = true;
      break;
    }
  }

  // 1. Authoritative step provenance across ALL recorded step attempts (P1-14-03 + P2-14-03 + P1-13).
  let simulatedStepCount = 0;
  let liveStepCount = 0;
  let unattestedExternalStepCount = 0;
  const matchedAnySimKeys = new Set<string>();
  const matchedAnyChildKeys = new Set<string>();
  const stepEvidenceRows: ObjectValue[] = [];
  const stepProvenanceByIndex: PersistedStepProvenance[] = [];
  const simulatedEvidenceSteps: Array<Record<string, unknown>> = [];
  const liveEvidenceSteps: Array<Record<string, unknown>> = [];
  const unattestedEvidenceSteps: Array<{
    readonly index: number;
    readonly nodeId: string;
    readonly attempt: number;
    readonly status: string;
    readonly stepRowId: string | null;
  }> = [];

  for (let idx = 0; idx < rawSteps.length; idx += 1) {
    const step = rawSteps[idx]!;
    const nodeId = typeof step.node_id === 'string' ? step.node_id : '';
    const stepRowId = typeof step.id === 'string' && step.id.length > 0 ? step.id : '';
    const status = typeof step.status === 'string' ? step.status : '';
    const attempt = typeof step.attempt === 'number' ? step.attempt : 1;

    const matchedByRowId = stepRowId.length > 0 && simulatedStepIds.has(stepRowId);
    const matchedByNodeFallback =
      !matchedByRowId && !anyMatchedByRowId && nodeId.length > 0 && simulatedStepIds.has(nodeId);
    if (matchedByRowId) matchedAnySimKeys.add(stepRowId);
    else if (matchedByNodeFallback) matchedAnySimKeys.add(nodeId);

    const matchedLiveByRowId = stepRowId.length > 0 && liveStepIds.has(stepRowId);
    const matchedLiveByNodeFallback =
      !matchedLiveByRowId && !anyLiveMatchedByRowId && nodeId.length > 0 && liveStepIds.has(nodeId);
    const stepSimulated = matchedByRowId || matchedByNodeFallback;
    const stepAttestedLive = matchedLiveByRowId || matchedLiveByNodeFallback;
    const { isInternalOnly, isExternalCapableComposite } = resolveDefinitionStepScope(
      nodeId,
      graphFacts,
    );
    const matchedChildByRowId = stepRowId.length > 0 && stepChildProvenanceMap.has(stepRowId);
    const matchedChildByNodeFallback =
      !matchedChildByRowId && !anyChildProvMatchedByRowId && nodeId.length > 0 && stepChildProvenanceMap.has(nodeId);
    if (matchedChildByRowId) matchedAnyChildKeys.add(stepRowId);
    else if (matchedChildByNodeFallback) matchedAnyChildKeys.add(nodeId);
    const childProvenance = matchedChildByRowId
      ? stepChildProvenanceMap.get(stepRowId) ?? null
      : matchedChildByNodeFallback
        ? stepChildProvenanceMap.get(nodeId) ?? null
        : null;

    const provenance = classifyPersistedStepProvenance({
      status,
      isInternalOnly,
      isExternalCapableComposite,
      childProvenance,
      isSimulated: stepSimulated,
      isAttestedLive: stepAttestedLive,
      hasAmbiguousSimulatedOutput: step.out_simulated_marker === true,
      hasLiveMarker: step.out_live_marker === true,
      hasNonNullOutputJson: step.has_output_json === true,
      hasOutputBlobRef: step.has_output_blob === true,
      hasLedgerReceiptId: nonEmptyTrimmed(step.ledger_receipt_id) !== null,
      hasLedgerActionId: nonEmptyTrimmed(step.ledger_action_id) !== null,
    });
    stepProvenanceByIndex.push(provenance);
    stepEvidenceRows.push({
      id: stepRowId,
      node_id: nodeId,
      provenance,
      ...(provenance === 'simulated' ? { simulated: true } : {}),
      ...(childProvenance
        ? {
            child_provenance: {
              simulated_count: childProvenance.simulatedCount,
              live_count: childProvenance.liveCount,
              unattested_count: childProvenance.unattestedCount,
            },
          }
        : {}),
    });

    if (
      isExternalCapableComposite &&
      !NON_EXECUTED_EXTERNAL_STEP_STATUSES.has(status) &&
      childProvenance !== null &&
      ((childProvenance.liveCount > 0 && childProvenance.simulatedCount > 0) ||
        childProvenance.unattestedCount > 0)
    ) {
      if (childProvenance.simulatedCount > 0) {
        simulatedStepCount += 1;
        simulatedEvidenceSteps.push({
          id: stepRowId || null,
          node_id: nodeId,
          attempt,
          status,
          child_provenance: childProvenance,
        });
      }
      if (childProvenance.liveCount > 0) {
        liveStepCount += 1;
        liveEvidenceSteps.push({
          id: stepRowId || null,
          node_id: nodeId,
          attempt,
          status,
          child_provenance: childProvenance,
        });
      }
      if (childProvenance.unattestedCount > 0) {
        unattestedExternalStepCount += 1;
        unattestedEvidenceSteps.push({
          index: idx,
          nodeId,
          attempt,
          status,
          stepRowId: stepRowId || null,
        });
      }
      continue;
    }

    if (provenance === 'simulated') {
      simulatedStepCount += 1;
      simulatedEvidenceSteps.push({ id: stepRowId || null, node_id: nodeId, attempt, status });
    } else if (provenance === 'live') {
      liveStepCount += 1;
      liveEvidenceSteps.push({ id: stepRowId || null, node_id: nodeId, attempt, status });
    } else if (provenance === 'unattested') {
      unattestedExternalStepCount += 1;
      unattestedEvidenceSteps.push({
        index: idx,
        nodeId,
        attempt,
        status,
        stepRowId: stepRowId || null,
      });
    }
  }

  let hasUnmatchedSimulatedKey = false;
  for (const simKey of simulatedStepIds) {
    if (matchedAnySimKeys.has(simKey)) continue;
    if (!recordedStepIds.has(simKey)) {
      hasUnmatchedSimulatedKey = true;
    }
  }
  for (const [childKey, cp] of stepChildProvenanceMap.entries()) {
    if (cp.simulatedCount <= 0) continue;
    if (matchedAnyChildKeys.has(childKey)) continue;
    if (!recordedStepIds.has(childKey)) {
      hasUnmatchedSimulatedKey = true;
    }
  }

  const recordedStepCount = rawSteps.length;
  let provenanceMode: RunProvenanceMode;
  if (
    (simulatedStepCount > 0 && liveStepCount > 0) ||
    (hasUnmatchedSimulatedKey && liveStepCount > 0)
  ) {
    provenanceMode = 'mixed';
  } else if (
    simulatedStepCount > 0 &&
    liveStepCount === 0 &&
    unattestedExternalStepCount === 0 &&
    !hasUnmatchedSimulatedKey &&
    recordedStepCount > 0
  ) {
    provenanceMode = 'fully_simulated';
  } else if (
    simulatedStepCount === 0 &&
    liveStepCount > 0 &&
    unattestedExternalStepCount === 0 &&
    !hasUnmatchedSimulatedKey
  ) {
    provenanceMode = 'fully_live';
  } else if (
    unattestedExternalStepCount > 0 ||
    hasUnmatchedSimulatedKey ||
    (simulatedStepCount > 0 && recordedStepCount === 0)
  ) {
    provenanceMode = 'unknown';
  } else {
    provenanceMode = 'none';
  }

  // 2. Evaluate payment reconciliation, truncated fulfillment, and manual-review routing.
  let paymentReconciliationCount = 0;
  let firstPaymentStepId: string | null = null;
  let firstPaymentSettlementStatus: string | null = null;
  let firstPaymentReceiptId: string | null = null;

  let truncatedFulfillmentCount = 0;
  let firstTruncatedStepId: string | null = null;

  let manualReviewRoutingCount = 0;
  let firstManualReviewRoutingStepId: string | null = null;

  let expiredApprovalCount = 0;
  let firstExpiredApprovalStepId: string | null = null;

  let declinedApprovalCount = 0;
  let firstDeclinedApprovalStepId: string | null = null;
  let firstDeclinedFallbackTagStep: ObjectValue | null = null;

  let routedErrorCount = 0;
  let firstRoutedErrorStepId: string | null = null;
  let firstRoutedErrorToolName: string | null = null;

  const draftItems: DraftReconciliationIssue[] = [];
  const manualReviewCandidates: Array<{
    readonly nodeId: string;
    readonly step: ObjectValue;
    readonly insideForEach: boolean;
  }> = [];

  for (const step of nonApprovalEvalSteps.values()) {
    const nodeId = typeof step.node_id === 'string' ? step.node_id : '';
    if (!nodeId) continue;
    const defNode = nodesById.get(nodeId);
    const stepRowId = typeof step.id === 'string' && step.id.length > 0 ? step.id : null;
    const attempt = typeof step.attempt === 'number' ? step.attempt : 1;
    const status = typeof step.status === 'string' ? step.status : '';
    const outStatus = typeof step.out_status === 'string' ? step.out_status : null;
    const outSettlementStatus = typeof step.out_settlement_status === 'string' ? step.out_settlement_status : null;
    const outReceiptId =
      nonEmptyTrimmed(step.out_receipt_id) ?? nonEmptyTrimmed(step.ledger_receipt_id);
    const outToolName = nonEmptyTrimmed(step.out_tool_name);
    const errorSummary = nonEmptyTrimmed(step.error_summary);
    const ledgerActionId = nonEmptyTrimmed(step.ledger_action_id) ?? nonEmptyTrimmed(step.out_action_id);
    const instanceStepId = defNode?.insideForEach && stepRowId ? stepRowId : nodeId;

    const needsPaymentReconciliation =
      outStatus === 'reconciliation_required' ||
      step.out_reconciliation_required === true ||
      outSettlementStatus === 'reconciliation_required' ||
      outSettlementStatus === 'pending_reconciliation' ||
      step.out_nested_reconciliation === true ||
      (step.out_captured === false && (step.out_pending === true || outStatus === 'pending')) ||
      step.out_payment_pending_tag === true;

    if (needsPaymentReconciliation) {
      const resolvedSettlement =
        outSettlementStatus ??
        (outStatus === 'reconciliation_required' ||
        step.out_reconciliation_required === true ||
        step.out_nested_reconciliation === true
          ? 'reconciliation_required'
          : step.out_pending === true || outStatus === 'pending'
            ? 'pending'
            : 'reconciliation_required');
      paymentReconciliationCount += 1;
      if (firstPaymentStepId === null) {
        firstPaymentStepId = nodeId;
        firstPaymentSettlementStatus = resolvedSettlement;
        firstPaymentReceiptId = outReceiptId;
      }
      const digest = computeIssueEvidenceDigest({
        category: 'capture_reconciliation',
        detail_kind: 'payment_capture',
        step_record_id: stepRowId,
        node_id: nodeId,
        ledger_action_id: ledgerActionId,
        attempt,
        status,
        settlement_status: resolvedSettlement,
        receipt_id: outReceiptId,
        error_summary: errorSummary,
      });
      draftItems.push({
        item: {
          issue_key: `capture_reconciliation:${instanceStepId}:${digest}`,
          category: 'capture_reconciliation',
          step_id: instanceStepId,
          node_id: nodeId,
          step_record_id: stepRowId,
          ledger_action_id: ledgerActionId,
          evidence_digest: digest,
          detail_kind: 'payment_capture',
          settlement_status: resolvedSettlement,
          receipt_id: outReceiptId,
          tool_name: defNode?.tool ?? outToolName,
          error_summary: errorSummary,
        },
        occurredAt: readObservedTimestamp(step),
      });
    }

    const isFulfillmentNode =
      nodeId.toLowerCase().includes('fulfillment') ||
      (defNode?.tool?.toLowerCase().includes('fulfillment') ?? false) ||
      (outToolName?.toLowerCase().includes('fulfillment') ?? false) ||
      step.out_has_fulfillment_orders === true;

    if (step.out_fulfillment_truncated === true || (step.out_truncated === true && isFulfillmentNode)) {
      truncatedFulfillmentCount += 1;
      if (firstTruncatedStepId === null) {
        firstTruncatedStepId = nodeId;
      }
      const digest = computeIssueEvidenceDigest({
        category: 'truncated_fulfillment',
        detail_kind: 'truncated_fulfillment',
        step_record_id: stepRowId,
        node_id: nodeId,
        attempt,
        status,
        error_summary: errorSummary,
      });
      draftItems.push({
        item: {
          issue_key: `truncated_fulfillment:${instanceStepId}:${digest}`,
          category: 'truncated_fulfillment',
          step_id: instanceStepId,
          node_id: nodeId,
          step_record_id: stepRowId,
          ledger_action_id: ledgerActionId,
          evidence_digest: digest,
          detail_kind: 'truncated_fulfillment',
          settlement_status: null,
          receipt_id: outReceiptId,
          tool_name: defNode?.tool ?? outToolName,
          error_summary: errorSummary,
        },
        occurredAt: readObservedTimestamp(step),
      });
    }

    if (step.out_manual_review_routing === true || step.out_manual_review_tag === true) {
      manualReviewRoutingCount += 1;
      if (firstManualReviewRoutingStepId === null) {
        firstManualReviewRoutingStepId = nodeId;
      }
      manualReviewCandidates.push({ nodeId, step, insideForEach: defNode?.insideForEach === true });
    }

    if (step.out_declined_approval_tag === true && firstDeclinedFallbackTagStep === null) {
      firstDeclinedFallbackTagStep = step;
    }
  }

  // Emit manual-review routing items only when not already accounted for by genuine fulfillment truncation.
  if (truncatedFulfillmentCount === 0) {
    for (const candidate of manualReviewCandidates) {
      const step = candidate.step;
      const nodeId = candidate.nodeId;
      const defNode = nodesById.get(nodeId);
      const stepRowId = typeof step.id === 'string' && step.id.length > 0 ? step.id : null;
      const attempt = typeof step.attempt === 'number' ? step.attempt : 1;
      const status = typeof step.status === 'string' ? step.status : '';
      const errorSummary = nonEmptyTrimmed(step.error_summary);
      const outToolName = nonEmptyTrimmed(step.out_tool_name);
      const instanceStepId = candidate.insideForEach && stepRowId ? stepRowId : nodeId;
      const digest = computeIssueEvidenceDigest({
        category: 'truncated_fulfillment',
        detail_kind: 'manual_review_routing',
        step_record_id: stepRowId,
        node_id: nodeId,
        attempt,
        status,
        error_summary: errorSummary,
      });
      draftItems.push({
        item: {
          issue_key: `truncated_fulfillment:${instanceStepId}:${digest}`,
          category: 'truncated_fulfillment',
          step_id: instanceStepId,
          node_id: nodeId,
          step_record_id: stepRowId,
          ledger_action_id: null,
          evidence_digest: digest,
          detail_kind: 'manual_review_routing',
          settlement_status: null,
          receipt_id: null,
          tool_name: defNode?.tool ?? outToolName,
          error_summary: errorSummary,
        },
        occurredAt: readObservedTimestamp(step),
      });
    }
  }

  // Run-level error_summary fallbacks when no step rows triggered capture or truncation items
  if (
    paymentReconciliationCount === 0 &&
    runErrorSummary !== null &&
    (runErrorSummary.includes('reconciliation_required') ||
      runErrorSummary.includes('payment-capture-pending-reconciliation'))
  ) {
    const digest = computeIssueEvidenceDigest({
      category: 'capture_reconciliation',
      detail_kind: 'payment_capture_error_summary',
      error_summary: runErrorSummary,
    });
    draftItems.push({
      item: {
        issue_key: `capture_reconciliation:__run__:${digest}`,
        category: 'capture_reconciliation',
        step_id: '__run__',
        node_id: null,
        step_record_id: null,
        ledger_action_id: null,
        evidence_digest: digest,
        detail_kind: 'payment_capture',
        settlement_status: 'reconciliation_required',
        receipt_id: null,
        tool_name: null,
        error_summary: runErrorSummary,
      },
      occurredAt: runObservedAt,
    });
  }
  if (
    truncatedFulfillmentCount === 0 &&
    manualReviewRoutingCount === 0 &&
    runErrorSummary !== null &&
    (runErrorSummary.includes('fulfillment_orders_truncated') ||
      runErrorSummary.includes('high-value-routing-manual-review'))
  ) {
    const detailKind = runErrorSummary.includes('fulfillment_orders_truncated')
      ? 'truncated_fulfillment'
      : 'manual_review_routing';
    const digest = computeIssueEvidenceDigest({
      category: 'truncated_fulfillment',
      detail_kind: detailKind,
      error_summary: runErrorSummary,
    });
    draftItems.push({
      item: {
        issue_key: `truncated_fulfillment:__run__:${digest}`,
        category: 'truncated_fulfillment',
        step_id: '__run__',
        node_id: null,
        step_record_id: null,
        ledger_action_id: null,
        evidence_digest: digest,
        detail_kind: detailKind,
        settlement_status: null,
        receipt_id: null,
        tool_name: null,
        error_summary: runErrorSummary,
      },
      occurredAt: runObservedAt,
    });
  }

  // 3. Multi-item independent approval aggregation (P1-14-02).
  const approvalCountByNodeId = new Map<string, number>();
  for (const step of approvalInstances.values()) {
    const nodeId = typeof step.node_id === 'string' ? step.node_id : '';
    if (!nodeId) continue;
    approvalCountByNodeId.set(nodeId, (approvalCountByNodeId.get(nodeId) ?? 0) + 1);
  }

  let hasWaitingApprovalItem = false;
  for (const step of approvalInstances.values()) {
    const nodeId = typeof step.node_id === 'string' ? step.node_id : '';
    if (!nodeId) continue;
    const defNode = nodesById.get(nodeId);
    const stepRowId = typeof step.id === 'string' && step.id.length > 0 ? step.id : null;
    const attempt = typeof step.attempt === 'number' ? step.attempt : 1;
    const status = typeof step.status === 'string' ? step.status : '';
    const outDecision = typeof step.out_decision === 'string' ? step.out_decision.toLowerCase() : '';
    const effectiveActionId =
      nonEmptyTrimmed(step.ledger_action_id) ?? nonEmptyTrimmed(step.out_action_id);
    const outReceiptId =
      nonEmptyTrimmed(step.out_receipt_id) ?? nonEmptyTrimmed(step.ledger_receipt_id);
    const errorSummary = nonEmptyTrimmed(step.error_summary);
    const isMultiInstance = (approvalCountByNodeId.get(nodeId) ?? 0) > 1 || defNode?.insideForEach === true;
    const instanceStepId = isMultiInstance
      ? effectiveActionId ?? stepRowId ?? `${nodeId}:${attempt}`
      : nodeId;

    if (status === 'waiting_approval') {
      hasWaitingApprovalItem = true;
      const digest = computeIssueEvidenceDigest({
        category: 'approval_attention',
        detail_kind: 'waiting_approval',
        step_record_id: stepRowId,
        node_id: nodeId,
        ledger_action_id: effectiveActionId,
        attempt,
        status,
        decision: outDecision || null,
      });
      draftItems.push({
        item: {
          issue_key: `approval_attention:${instanceStepId}:${digest}`,
          category: 'approval_attention',
          step_id: instanceStepId,
          node_id: nodeId,
          step_record_id: stepRowId,
          ledger_action_id: effectiveActionId,
          evidence_digest: digest,
          detail_kind: 'waiting_approval',
          settlement_status: null,
          receipt_id: outReceiptId,
          tool_name: null,
          error_summary: errorSummary,
        },
        occurredAt: readObservedTimestamp(step),
      });
    } else if (status === 'expired' || outDecision === 'expired') {
      expiredApprovalCount += 1;
      if (firstExpiredApprovalStepId === null) {
        firstExpiredApprovalStepId = nodeId;
      }
      const digest = computeIssueEvidenceDigest({
        category: 'approval_attention',
        detail_kind: 'expired_approval',
        step_record_id: stepRowId,
        node_id: nodeId,
        ledger_action_id: effectiveActionId,
        attempt,
        status,
        decision: outDecision || 'expired',
        receipt_id: outReceiptId,
        error_summary: errorSummary,
      });
      draftItems.push({
        item: {
          issue_key: `approval_attention:${instanceStepId}:${digest}`,
          category: 'approval_attention',
          step_id: instanceStepId,
          node_id: nodeId,
          step_record_id: stepRowId,
          ledger_action_id: effectiveActionId,
          evidence_digest: digest,
          detail_kind: 'expired_approval',
          settlement_status: null,
          receipt_id: outReceiptId,
          tool_name: null,
          error_summary: errorSummary,
        },
        occurredAt: readObservedTimestamp(step),
      });
    } else if (outDecision === 'rejected' || outDecision === 'declined') {
      declinedApprovalCount += 1;
      if (firstDeclinedApprovalStepId === null) {
        firstDeclinedApprovalStepId = nodeId;
      }
      const digest = computeIssueEvidenceDigest({
        category: 'approval_attention',
        detail_kind: 'declined_approval',
        step_record_id: stepRowId,
        node_id: nodeId,
        ledger_action_id: effectiveActionId,
        attempt,
        status,
        decision: outDecision,
        receipt_id: outReceiptId,
        error_summary: errorSummary,
      });
      draftItems.push({
        item: {
          issue_key: `approval_attention:${instanceStepId}:${digest}`,
          category: 'approval_attention',
          step_id: instanceStepId,
          node_id: nodeId,
          step_record_id: stepRowId,
          ledger_action_id: effectiveActionId,
          evidence_digest: digest,
          detail_kind: 'declined_approval',
          settlement_status: null,
          receipt_id: outReceiptId,
          tool_name: null,
          error_summary: errorSummary,
        },
        occurredAt: readObservedTimestamp(step),
      });
    }
  }

  // Only fall back to declined approval tag when no explicit expired/declined approval step was recorded
  // (both expired and rejected paths can apply the same fallback tag).
  if (expiredApprovalCount === 0 && declinedApprovalCount === 0 && firstDeclinedFallbackTagStep !== null) {
    const fallbackNodeId = typeof firstDeclinedFallbackTagStep.node_id === 'string'
      ? firstDeclinedFallbackTagStep.node_id
      : '';
    if (fallbackNodeId) {
      declinedApprovalCount = 1;
      firstDeclinedApprovalStepId = fallbackNodeId;
      const stepRowId = typeof firstDeclinedFallbackTagStep.id === 'string' && firstDeclinedFallbackTagStep.id.length > 0
        ? firstDeclinedFallbackTagStep.id
        : null;
      const attempt = typeof firstDeclinedFallbackTagStep.attempt === 'number'
        ? firstDeclinedFallbackTagStep.attempt
        : 1;
      const digest = computeIssueEvidenceDigest({
        category: 'approval_attention',
        detail_kind: 'declined_approval_tag',
        step_record_id: stepRowId,
        node_id: fallbackNodeId,
        attempt,
        status: typeof firstDeclinedFallbackTagStep.status === 'string' ? firstDeclinedFallbackTagStep.status : '',
      });
      draftItems.push({
        item: {
          issue_key: `approval_attention:${fallbackNodeId}:${digest}`,
          category: 'approval_attention',
          step_id: fallbackNodeId,
          node_id: fallbackNodeId,
          step_record_id: stepRowId,
          ledger_action_id: null,
          evidence_digest: digest,
          detail_kind: 'declined_approval',
          settlement_status: null,
          receipt_id: null,
          tool_name: null,
          error_summary: null,
        },
        occurredAt: readObservedTimestamp(firstDeclinedFallbackTagStep),
      });
    }
  }

  if (!hasWaitingApprovalItem && (runStatus === 'waiting_approval' || awaitingApproval)) {
    const stepId = pendingActionId ?? '__run__';
    const digest = computeIssueEvidenceDigest({
      category: 'approval_attention',
      detail_kind: 'waiting_approval',
      ledger_action_id: pendingActionId,
      status: 'waiting_approval',
    });
    draftItems.push({
      item: {
        issue_key: `approval_attention:${stepId}:${digest}`,
        category: 'approval_attention',
        step_id: stepId,
        node_id: null,
        step_record_id: null,
        ledger_action_id: pendingActionId,
        evidence_digest: digest,
        detail_kind: 'waiting_approval',
        settlement_status: null,
        receipt_id: null,
        tool_name: null,
        error_summary: null,
      },
      occurredAt: runObservedAt,
    });
  }

  // 4. Graph-validated onError routed failures and terminal failed runs.
  const isFailedRun =
    runStatus === 'failed' || runStatus === 'timed_out' || runStatus === 'start_failed';
  let terminalFailedIndex = -1;
  if (isFailedRun) {
    for (let i = rawSteps.length - 1; i >= 0; i -= 1) {
      const st = typeof rawSteps[i]?.status === 'string' ? rawSteps[i]!.status : '';
      if (st === 'failed' || st === 'timed_out') {
        terminalFailedIndex = i;
        break;
      }
    }
  }

  for (let index = 0; index < rawSteps.length; index += 1) {
    const step = rawSteps[index]!;
    const nodeId = typeof step.node_id === 'string' ? step.node_id : '';
    const status = typeof step.status === 'string' ? step.status : '';
    if (!nodeId || (status !== 'failed' && status !== 'timed_out')) continue;
    if (rawSteps.slice(index + 1).some(later => later.node_id === nodeId)) continue;
    if (isFailedRun && index === terminalFailedIndex) continue;

    const defNode = nodesById.get(nodeId);
    const explicitRoutedTo = nonEmptyTrimmed(step.out_error_routed_to);
    const errorTargets = errorEdgesByFrom.get(nodeId);
    const reachedErrorTarget =
      errorTargets !== undefined
        ? [...errorTargets].find(target => target !== nodeId && executedNodeIds.has(target))
        : undefined;
    const graphValidatedRoute = Boolean(reachedErrorTarget) && !isDisablingOnErrorConfig(defNode?.onError);

    if (explicitRoutedTo || graphValidatedRoute) {
      routedErrorCount += 1;
      const outTool = nonEmptyTrimmed(step.out_tool_name);
      const toolName = defNode?.tool ?? outTool ?? null;
      if (firstRoutedErrorStepId === null) {
        firstRoutedErrorStepId = nodeId;
        firstRoutedErrorToolName = toolName;
      }
      const stepRowId = typeof step.id === 'string' && step.id.length > 0 ? step.id : null;
      const attempt = typeof step.attempt === 'number' ? step.attempt : 1;
      const errorSummary = nonEmptyTrimmed(step.error_summary);
      const instanceStepId = defNode?.insideForEach && stepRowId ? stepRowId : nodeId;
      const digest = computeIssueEvidenceDigest({
        category: 'routed_notification_failure',
        step_record_id: stepRowId,
        node_id: nodeId,
        attempt,
        status,
        tool_name: toolName,
        error_summary: errorSummary,
        routed_to: explicitRoutedTo ?? reachedErrorTarget ?? null,
      });
      draftItems.push({
        item: {
          issue_key: `routed_notification_failure:${instanceStepId}:${digest}`,
          category: 'routed_notification_failure',
          step_id: instanceStepId,
          node_id: nodeId,
          step_record_id: stepRowId,
          ledger_action_id: nonEmptyTrimmed(step.ledger_action_id),
          evidence_digest: digest,
          detail_kind: 'routed_error',
          settlement_status: null,
          receipt_id: null,
          tool_name: toolName,
          error_summary: errorSummary,
        },
        occurredAt: readObservedTimestamp(step),
      });
    }
  }

  if (isFailedRun) {
    const failedStep = terminalFailedIndex >= 0 ? rawSteps[terminalFailedIndex]! : null;
    const failedNodeId =
      failedStep && typeof failedStep.node_id === 'string' && failedStep.node_id.length > 0
        ? failedStep.node_id
        : null;
    const failedStepRowId =
      failedStep && typeof failedStep.id === 'string' && failedStep.id.length > 0
        ? failedStep.id
        : null;
    const failedAttempt = failedStep && typeof failedStep.attempt === 'number' ? failedStep.attempt : null;
    const failedError = nonEmptyTrimmed(failedStep?.error_summary) ?? runErrorSummary;
    const stepId = failedNodeId ?? '__run__';
    const digest = computeIssueEvidenceDigest({
      category: 'failed_run',
      run_status: runStatus,
      step_record_id: failedStepRowId,
      node_id: failedNodeId,
      attempt: failedAttempt,
      error_summary: failedError,
    });
    draftItems.push({
      item: {
        issue_key: `failed_run:${stepId}:${digest}`,
        category: 'failed_run',
        step_id: stepId,
        node_id: failedNodeId,
        step_record_id: failedStepRowId,
        ledger_action_id: failedStep ? nonEmptyTrimmed(failedStep.ledger_action_id) : null,
        evidence_digest: digest,
        detail_kind: 'failed_run',
        settlement_status: null,
        receipt_id: null,
        tool_name: failedNodeId ? nodesById.get(failedNodeId)?.tool ?? null : null,
        error_summary: failedError,
      },
      occurredAt: failedStep ? readObservedTimestamp(failedStep) : runObservedAt,
    });
  }

  // 5. Provenance attention items (mixed, unknown, simulated demo).
  const latestStepObservedAt = (() => {
    let maxMicros: bigint | null = null;
    let maxRaw: unknown = null;
    for (const step of rawSteps) {
      const rawTs = readObservedTimestamp(step);
      const parsed = parseTimestampMicros(rawTs);
      if (parsed === null) return null;
      if (maxMicros === null || parsed > maxMicros) {
        maxMicros = parsed;
        maxRaw = rawTs;
      }
    }
    return maxRaw;
  })();
  const hasSimulatedSteps = computeRunHasSimulatedSteps({
    steps: stepEvidenceRows,
    simulatedStepIds,
    childProvenanceByStepId: stepChildProvenanceMap,
  });
  const hasSimulatedSignal = hasSimulatedSteps;
  const hasNonSupersededUnattested = unattestedEvidenceSteps.some(entry => {
    if (entry.status !== 'failed' && entry.status !== 'timed_out') return true;
    const supersededByLive = rawSteps.some((later, laterIdx) => {
      if (laterIdx === entry.index) return false;
      const laterNodeId = typeof later.node_id === 'string' ? later.node_id : '';
      const laterAttempt = typeof later.attempt === 'number' ? later.attempt : 1;
      return (
        laterNodeId === entry.nodeId &&
        laterAttempt > entry.attempt &&
        stepProvenanceByIndex[laterIdx] === 'live'
      );
    });
    return !supersededByLive;
  });

  if (provenanceMode === 'mixed') {
    const firstSimNode =
      typeof simulatedEvidenceSteps[0]?.node_id === 'string' && simulatedEvidenceSteps[0].node_id.length > 0
        ? (simulatedEvidenceSteps[0].node_id as string)
        : null;
    const firstSimRowId =
      typeof simulatedEvidenceSteps[0]?.id === 'string' ? (simulatedEvidenceSteps[0].id as string) : null;
    const stepId = firstSimNode ?? '__run__';
    const digest = computeIssueEvidenceDigest({
      category: 'mixed_provenance_run',
      provenance_mode: provenanceMode,
      simulated: simulatedEvidenceSteps,
      live: liveEvidenceSteps,
      unmatched_sim: hasUnmatchedSimulatedKey,
    });
    draftItems.push({
      item: {
        issue_key: `mixed_provenance_run:${stepId}:${digest}`,
        category: 'mixed_provenance_run',
        step_id: stepId,
        node_id: firstSimNode,
        step_record_id: firstSimRowId,
        ledger_action_id: null,
        evidence_digest: digest,
        detail_kind: 'mixed_provenance',
        settlement_status: null,
        receipt_id: null,
        tool_name: null,
        error_summary: null,
      },
      occurredAt: latestStepObservedAt,
      isProvenanceSummary: true,
    });
  } else if (
    provenanceMode === 'unknown' &&
    (hasSimulatedSignal || (hasNonSupersededUnattested && routedErrorCount === 0 && !isFailedRun))
  ) {
    const firstUnattested = unattestedEvidenceSteps[0] ?? null;
    const stepId = firstUnattested?.nodeId || '__run__';
    const digest = computeIssueEvidenceDigest({
      category: 'unknown_provenance_run',
      provenance_mode: provenanceMode,
      unattested: unattestedEvidenceSteps.map(u => ({
        id: u.stepRowId,
        node_id: u.nodeId,
        attempt: u.attempt,
        status: u.status,
      })),
      simulated: simulatedEvidenceSteps,
      unmatched_sim: hasUnmatchedSimulatedKey,
    });
    draftItems.push({
      item: {
        issue_key: `unknown_provenance_run:${stepId}:${digest}`,
        category: 'unknown_provenance_run',
        step_id: stepId,
        node_id: firstUnattested?.nodeId || null,
        step_record_id: firstUnattested?.stepRowId ?? null,
        ledger_action_id: null,
        evidence_digest: digest,
        detail_kind: 'unknown_provenance',
        settlement_status: null,
        receipt_id: null,
        tool_name: null,
        error_summary: null,
      },
      occurredAt: latestStepObservedAt,
      isProvenanceSummary: true,
    });
  } else if (provenanceMode === 'fully_simulated') {
    const firstSimNode =
      typeof simulatedEvidenceSteps[0]?.node_id === 'string' && simulatedEvidenceSteps[0].node_id.length > 0
        ? (simulatedEvidenceSteps[0].node_id as string)
        : null;
    const firstSimRowId =
      typeof simulatedEvidenceSteps[0]?.id === 'string' ? (simulatedEvidenceSteps[0].id as string) : null;
    const stepId = firstSimNode ?? '__run__';
    const digest = computeIssueEvidenceDigest({
      category: 'simulated_demo_run',
      provenance_mode: provenanceMode,
      simulated: simulatedEvidenceSteps,
    });
    draftItems.push({
      item: {
        issue_key: `simulated_demo_run:${stepId}:${digest}`,
        category: 'simulated_demo_run',
        step_id: stepId,
        node_id: firstSimNode,
        step_record_id: firstSimRowId,
        ledger_action_id: null,
        evidence_digest: digest,
        detail_kind: 'simulated_demo',
        settlement_status: null,
        receipt_id: null,
        tool_name: null,
        error_summary: null,
      },
      occurredAt: latestStepObservedAt,
      isProvenanceSummary: true,
    });
  }

  const items = finalizeDraftItems(draftItems);

  const unresolvedItems = items.filter(item => !item.resolved);
  const resolvedItems = items.filter(item => item.resolved);
  const isFullyResolved = items.length > 0 && unresolvedItems.length === 0;
  const latestResolved = isFullyResolved
    ? [...resolvedItems].sort((a, b) =>
        (b.resolution?.resolved_at ?? '').localeCompare(a.resolution?.resolved_at ?? ''),
      )[0] ?? null
    : null;
  const topResolution: RunReconciliationResolution | null =
    latestResolved && latestResolved.resolution
      ? {
          issue_key: latestResolved.issue_key,
          evidence_digest: latestResolved.evidence_digest,
          resolved_at: latestResolved.resolution.resolved_at,
          resolved_by: latestResolved.resolution.resolved_by,
          note: latestResolved.resolution.note,
          step_id: latestResolved.step_id,
          category: latestResolved.category,
        }
      : null;

  return {
    resolution: topResolution,
    hasSimulatedSteps,
    summary: {
      payment_reconciliation_count: paymentReconciliationCount,
      first_payment_step_id: firstPaymentStepId,
      first_payment_settlement_status: firstPaymentSettlementStatus,
      first_payment_receipt_id: firstPaymentReceiptId,
      truncated_fulfillment_count: truncatedFulfillmentCount,
      first_truncated_step_id: firstTruncatedStepId,
      manual_review_routing_count: manualReviewRoutingCount,
      first_manual_review_routing_step_id: firstManualReviewRoutingStepId,
      expired_approval_count: expiredApprovalCount,
      first_expired_approval_step_id: firstExpiredApprovalStepId,
      declined_approval_count: declinedApprovalCount,
      first_declined_approval_step_id: firstDeclinedApprovalStepId,
      routed_error_count: routedErrorCount,
      first_routed_error_step_id: firstRoutedErrorStepId,
      first_routed_error_tool_name: firstRoutedErrorToolName,
      recorded_step_count: recordedStepCount,
      simulated_step_count: simulatedStepCount,
      live_step_count: liveStepCount,
      unattested_external_step_count: unattestedExternalStepCount,
      provenance_mode: provenanceMode,
      items,
      unresolved_items: unresolvedItems,
      resolved_items: resolvedItems,
      unresolved_count: unresolvedItems.length,
      resolved_count: resolvedItems.length,
      resolved: isFullyResolved,
      resolved_at: topResolution?.resolved_at ?? null,
      resolved_by: topResolution?.resolved_by ?? null,
      resolution_note: topResolution?.note ?? null,
    },
  };
}

export function runHasActiveFinancialIssue(run: ObjectValue): boolean {
  const summary = object(run.reconciliation_summary)
    ? (run.reconciliation_summary as unknown as RunReconciliationSummary)
    : null;
  if (summary && Array.isArray(summary.unresolved_items)) {
    return summary.unresolved_items.some(item => item.category === 'capture_reconciliation');
  }
  return false;
}

export function runHasReconciliationAttention(
  run: ObjectValue,
  options: { readonly includeResolved?: boolean } = {},
): boolean {
  const summary = object(run.reconciliation_summary)
    ? (run.reconciliation_summary as unknown as RunReconciliationSummary)
    : null;
  if (summary && Array.isArray(summary.items)) {
    const pool = options.includeResolved === true ? summary.items : summary.unresolved_items;
    return pool.some(item => item.category !== 'simulated_demo_run');
  }
  const status = typeof run.status === 'string' ? run.status : '';
  if (
    status === 'failed' ||
    status === 'timed_out' ||
    status === 'start_failed' ||
    status === 'waiting_approval'
  ) {
    return true;
  }
  if (run.awaiting_approval === true) return true;
  const errorSummary = typeof run.error_summary === 'string' ? run.error_summary : '';
  if (
    errorSummary.includes('reconciliation_required') ||
    errorSummary.includes('payment-capture-pending-reconciliation') ||
    errorSummary.includes('fulfillment_orders_truncated') ||
    errorSummary.includes('high-value-routing-manual-review')
  ) {
    return true;
  }
  if (!summary) return false;
  return (
    summary.payment_reconciliation_count > 0 ||
    summary.truncated_fulfillment_count > 0 ||
    summary.manual_review_routing_count > 0 ||
    summary.expired_approval_count > 0 ||
    summary.declined_approval_count > 0 ||
    summary.routed_error_count > 0 ||
    summary.provenance_mode === 'mixed' ||
    (summary.provenance_mode === 'unknown' &&
      (run.has_simulated_steps === true || summary.unattested_external_step_count > 0))
  );
}
