import type { StudioNode, StudioRun, StudioRunStep } from './types';

export const SIMULATED_RUN_BANNER_LABEL = 'Simulated (Demo mode — no live external write)';
export const SIMULATED_STEP_EXPLANATION =
  'Connector returned demo fixture data (_meta.simulated: true) — no live external write was performed.';

const EXTERNAL_OPERATION_STEP_TYPES = new Set([
  'connect_tool',
  'refresh_entity',
  'http_request',
  'approval',
]);

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Detects whether a recorded step output carries a connector demo-mode
 * simulation marker (`simulated: true`, `_meta.simulated: true`, or
 * `meta.simulated: true`).
 */
export function hasSimulatedOutputMarker(output: unknown): boolean {
  if (!isRecordObject(output)) return false;
  if (output.simulated === true) return true;
  if (isRecordObject(output._meta) && output._meta.simulated === true) return true;
  if (isRecordObject(output.meta) && output.meta.simulated === true) return true;
  return false;
}

export function isStepSimulated(
  step: Pick<StudioRunStep, 'simulated' | 'output'>,
): boolean {
  return step.simulated === true || hasSimulatedOutputMarker(step.output);
}

/**
 * Returns true when a recorded (non-dry-run) run has persisted
 * `has_simulated_steps` / `hasSimulatedSteps` or any loaded simulated step.
 */
export function isRunSimulated(
  run?: Pick<StudioRun, 'dryRun' | 'has_simulated_steps' | 'hasSimulatedSteps'> | null,
  steps?: readonly Pick<StudioRunStep, 'simulated' | 'output'>[],
): boolean {
  if (!run || run.dryRun) return false;
  if (run.has_simulated_steps === true || run.hasSimulatedSteps === true) return true;
  return Boolean(steps?.some(isStepSimulated));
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
