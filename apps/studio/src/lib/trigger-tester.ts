import {
  buildWebhookProviderSampleEnvelope,
  getWebhookProvider,
  scanRawSecrets,
  type SecretFinding,
} from '@archwayai/flows-config';
import type { StudioNode } from './types';
import { formatLocalDateTime, type LocalTimeOptions } from './local-time';

export type SyntheticTriggerMode = 'webhook' | 'form' | 'poll' | 'manual';

export interface WebhookHeaderRow {
  readonly id: string;
  readonly key: string;
  readonly value: string;
}

export interface FormTriggerFieldSpec {
  readonly options?: readonly string[];
  readonly name: string;
  readonly label: string;
  readonly type: 'string' | 'number' | 'boolean' | 'json';
  readonly multiline?: boolean;
  readonly required: boolean;
}

export interface WebhookTriggerDraft {
  readonly bodyText: string;
  readonly headers: readonly WebhookHeaderRow[];
  readonly deliveryId: string;
  readonly eventType: string;
}

export interface FormTriggerDraft {
  readonly fields: readonly FormTriggerFieldSpec[];
  readonly values: Record<string, string | boolean>;
  readonly rawJsonText: string;
  readonly submissionId: string;
}

export interface PollTriggerDraft {
  readonly itemText: string;
  readonly cursor: string;
  readonly key: string;
}

export interface ManualTriggerDraft {
  readonly payloadText: string;
}

export type SyntheticPayloadBuildResult =
  | { readonly ok: true; readonly payload: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly error: string;
      readonly secretFindings?: readonly SecretFinding[];
    };

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function hasForbiddenKeys(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object') return false;
  if (depth > 64) return true;
  if (Array.isArray(value)) return value.some(entry => hasForbiddenKeys(entry, depth + 1));
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeys((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

const MAX_TRIGGER_JSON_BYTES = 1_048_576;
const TRIGGER_UTF8_ENCODER = new TextEncoder();

function parseJsonValue(raw: string, label: string): { ok: true; value: unknown } | { ok: false; error: string } {
  if (TRIGGER_UTF8_ENCODER.encode(raw).byteLength > MAX_TRIGGER_JSON_BYTES) {
    return { ok: false, error: `${label} exceeds the 1 MiB size limit.` };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${label} cannot be empty.` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (reason) {
    return { ok: false, error: `${label} must be valid JSON: ${reason instanceof Error ? reason.message : 'parse error'}` };
  }
  if (hasForbiddenKeys(parsed)) {
    return { ok: false, error: `${label} contains a forbidden property key.` };
  }
  return { ok: true, value: parsed };
}

export function validateSyntheticTriggerPayload(
  payload: Record<string, unknown>,
): SyntheticPayloadBuildResult {
  if (hasForbiddenKeys(payload)) {
    return { ok: false, error: 'Trigger payload contains a forbidden property key.' };
  }
  const secretFindings = scanRawSecrets(payload);
  if (secretFindings.length > 0) {
    const locations = secretFindings
      .slice(0, 3)
      .map(finding => `${finding.message} (${finding.path})`)
      .join('; ');
    return {
      ok: false,
      error: `Raw secrets are forbidden in synthetic test payloads: ${locations}`,
      secretFindings,
    };
  }
  return { ok: true, payload };
}

export function resolveDefaultTriggerMode(trigger: StudioNode): SyntheticTriggerMode {
  if (trigger.type === 'webhook') return 'webhook';
  if (trigger.type === 'form') return 'form';
  if (trigger.type === 'poll') return 'poll';
  return 'manual';
}

function normalizeFormFieldType(raw: unknown): FormTriggerFieldSpec['type'] {
  if (raw === 'number' || raw === 'integer') return 'number';
  if (raw === 'boolean') return 'boolean';
  if (raw === 'object' || raw === 'array' || raw === 'json') return 'json';
  return 'string';
}

export function extractFormFieldSpecs(trigger: StudioNode): FormTriggerFieldSpec[] {
  const specs: FormTriggerFieldSpec[] = [];
  const seen = new Set<string>();

  if (Array.isArray(trigger.fields)) {
    for (const rawField of trigger.fields) {
      if (!isRecord(rawField) || typeof rawField.name !== 'string') continue;
      const name = rawField.name.trim();
      if (!name || FORBIDDEN_KEYS.has(name) || seen.has(name)) continue;
      seen.add(name);
      specs.push({
        name,
        label: typeof rawField.label === 'string' && rawField.label.trim() ? rawField.label.trim() : name,
        type: normalizeFormFieldType(rawField.type),
        ...(rawField.type === 'textarea' ? { multiline: true } : {}),
        ...(rawField.type === 'select' && Array.isArray(rawField.options) && rawField.options.length &&
          rawField.options.every(option => typeof option === 'string') ? { options: rawField.options } : {}),
        required: rawField.required === true,
      });
    }
  }

  if (specs.length === 0 && isRecord(trigger.inputSchema) && isRecord(trigger.inputSchema.properties)) {
    const requiredSet = new Set(
      Array.isArray(trigger.inputSchema.required)
        ? trigger.inputSchema.required.filter((entry): entry is string => typeof entry === 'string')
        : [],
    );
    for (const [name, prop] of Object.entries(trigger.inputSchema.properties)) {
      if (FORBIDDEN_KEYS.has(name) || seen.has(name)) continue;
      seen.add(name);
      const schemaProp = isRecord(prop) ? prop : {};
      specs.push({
        name,
        label: typeof schemaProp.title === 'string' && schemaProp.title.trim() ? schemaProp.title.trim() : name,
        type: normalizeFormFieldType(schemaProp.type),
        required: requiredSet.has(name),
      });
    }
  }

  return specs;
}

export function createInitialWebhookDraft(trigger: StudioNode, existingPin?: unknown): WebhookTriggerDraft {
  const providerId = typeof trigger.provider === 'string' ? trigger.provider : undefined;
  const providerMeta = providerId ? getWebhookProvider(providerId) : undefined;
  const pinned = isRecord(existingPin) ? existingPin : undefined;

  let bodyObj: unknown;
  if (pinned && pinned.payload !== undefined) bodyObj = pinned.payload;
  else if (pinned && pinned.body !== undefined) bodyObj = pinned.body;
  else if (providerMeta) bodyObj = buildWebhookProviderSampleEnvelope(providerMeta).payload;
  else bodyObj = { id: 'evt_test_01', event: 'webhook.test', data: {} };

  const headers: WebhookHeaderRow[] = [];
  if (pinned && isRecord(pinned.headers)) {
    let idx = 0;
    for (const [key, value] of Object.entries(pinned.headers)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      headers.push({ id: `hdr_${++idx}`, key, value: String(value ?? '') });
    }
  }
  if (headers.length === 0) {
    headers.push({
      id: 'hdr_1',
      key: 'content-type',
      value: providerMeta?.contentType ?? 'application/json',
    });
    if (providerMeta?.deliveryIdHeader) {
      headers.push({
        id: 'hdr_2',
        key: providerMeta.deliveryIdHeader.toLowerCase(),
        value: `del_${providerMeta.id}_test_01`,
      });
    }
  }

  const deliveryId =
    pinned && typeof pinned.deliveryId === 'string'
      ? pinned.deliveryId
      : providerMeta?.supportsDeliveryId
        ? `del_${providerMeta.id}_test_01`
        : '';

  return {
    bodyText: JSON.stringify(bodyObj, null, 2),
    headers,
    deliveryId,
    eventType: pinned && typeof pinned.eventType === 'string' ? pinned.eventType : '',
  };
}

export function createInitialFormDraft(trigger: StudioNode, existingPin?: unknown): FormTriggerDraft {
  const fields = extractFormFieldSpecs(trigger);
  const pinned = isRecord(existingPin) ? existingPin : undefined;
  const pinnedFields = pinned && isRecord(pinned.fields) ? pinned.fields : undefined;
  const values: Record<string, string | boolean> = {};

  for (const field of fields) {
    const existing = pinnedFields?.[field.name];
    if (field.type === 'boolean') {
      values[field.name] = existing === true;
    } else if (field.type === 'number') {
      values[field.name] = typeof existing === 'number' && Number.isFinite(existing) ? String(existing) : '1';
    } else if (field.type === 'json') {
      values[field.name] = existing !== undefined ? JSON.stringify(existing, null, 2) : '{}';
    } else {
      values[field.name] = typeof existing === 'string' ? existing : `Sample ${field.label.toLowerCase()}`;
    }
  }

  return {
    fields,
    values,
    rawJsonText: JSON.stringify(pinnedFields ?? { summary: 'Sample submission' }, null, 2),
    submissionId:
      pinned && typeof pinned.submissionId === 'string' && pinned.submissionId.trim()
        ? pinned.submissionId
        : 'sub_studio_test_01',
  };
}

export function createInitialPollDraft(trigger: StudioNode, existingPin?: unknown): PollTriggerDraft {
  const pinned = isRecord(existingPin) ? existingPin : undefined;
  const dedupeKeyPath = typeof trigger.dedupeKeyPath === 'string' ? trigger.dedupeKeyPath : 'id';
  const defaultKey =
    pinned && typeof pinned.key === 'string'
      ? pinned.key
      : 'item_001';
  const defaultCursor =
    pinned && typeof pinned.cursor === 'string'
      ? pinned.cursor
      : 'cursor_001';

  let itemObj: Record<string, unknown>;
  if (pinned && isRecord(pinned.item)) {
    itemObj = structuredClone(pinned.item);
  } else if (pinned) {
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(pinned)) {
      if (k !== 'cursor' && k !== 'key' && k !== 'item' && !FORBIDDEN_KEYS.has(k)) {
        copy[k] = structuredClone(v);
      }
    }
    itemObj = Object.keys(copy).length > 0 ? copy : { [dedupeKeyPath.split('.')[0] || 'id']: defaultKey, updated_at: '2026-12-23T00:00:00Z' };
  } else {
    const topField = dedupeKeyPath.split('.')[0];
    itemObj = {
      ...(topField && !FORBIDDEN_KEYS.has(topField) ? { [topField]: defaultKey } : { id: defaultKey }),
      updated_at: '2026-12-23T00:00:00Z',
    };
  }

  return {
    itemText: JSON.stringify(itemObj, null, 2),
    cursor: defaultCursor,
    key: defaultKey,
  };
}

export function createInitialManualDraft(trigger: StudioNode, existingPin?: unknown): ManualTriggerDraft {
  if (isRecord(existingPin)) {
    return { payloadText: JSON.stringify(existingPin, null, 2) };
  }
  if (trigger.type === 'connections_event') {
    return {
      payloadText: JSON.stringify(
        {
          event_id: 'evt_studio_test_01',
          occurred_at: '2026-12-23T00:00:00.000Z',
          person_id: 'per_test_01',
          properties: {},
        },
        null,
        2,
      ),
    };
  }
  if (trigger.type === 'chat') {
    return {
      payloadText: JSON.stringify(
        {
          messageId: 'msg_studio_test_01',
          sessionId: 'sess_studio_test_01',
          message: 'Hello from Studio tester',
          metadata: {},
        },
        null,
        2,
      ),
    };
  }
  return {
    payloadText: JSON.stringify({ id: 'manual_test_01', source: 'studio' }, null, 2),
  };
}

export function buildWebhookTriggerPayload(input: {
  trigger: StudioNode;
  bodyText: string;
  headers: readonly WebhookHeaderRow[];
  deliveryId?: string;
  eventType?: string;
}): SyntheticPayloadBuildResult {
  const parsed = parseJsonValue(input.bodyText, 'Webhook body');
  if (!parsed.ok) return parsed;

  const headers: Record<string, string> = {};
  for (const row of input.headers) {
    const key = row.key.trim().toLowerCase();
    if (!key) continue;
    if (FORBIDDEN_KEYS.has(key)) {
      return { ok: false, error: `Header name "${key}" is forbidden.` };
    }
    headers[key] = row.value;
  }

  const deliveryId = (input.deliveryId ?? '').trim();
  const providerId = typeof input.trigger.provider === 'string' && input.trigger.provider.trim()
    ? input.trigger.provider.trim()
    : undefined;
  const providerMeta = providerId ? getWebhookProvider(providerId) : undefined;

  const payload: Record<string, unknown> = providerId
    ? {
        provider: providerId,
        eventType: (input.eventType ?? '').trim() || providerMeta?.sampleEventType || 'webhook.event',
        ...(deliveryId ? { deliveryId } : {}),
        verified: true,
        receivedAt: new Date().toISOString(),
        headers,
        payload: parsed.value,
      }
    : {
        body: parsed.value,
        payload: parsed.value,
        headers,
        query: {},
        ...(deliveryId ? { deliveryId } : {}),
      };

  return validateSyntheticTriggerPayload(payload);
}

export function buildFormTriggerPayload(input: {
  fields: readonly FormTriggerFieldSpec[];
  values: Readonly<Record<string, string | boolean>>;
  rawJsonText?: string;
  submissionId?: string;
}): SyntheticPayloadBuildResult {
  const builtFields: Record<string, unknown> = {};

  if (input.fields.length > 0) {
    for (const field of input.fields) {
      if (FORBIDDEN_KEYS.has(field.name)) {
        return { ok: false, error: `Field "${field.name}" is forbidden.` };
      }
      const raw = input.values[field.name];
      if (field.type === 'boolean') {
        builtFields[field.name] = raw === true;
        continue;
      }
      const text = typeof raw === 'string' ? raw : '';
      if (field.required && !text.trim()) {
        return { ok: false, error: `Form field "${field.label}" is required.` };
      }
      if (!text.trim()) continue;
      if (field.type === 'number') {
        const numeric = Number(text);
        if (!Number.isFinite(numeric)) {
          return { ok: false, error: `Form field "${field.label}" must be a finite number.` };
        }
        builtFields[field.name] = numeric;
      } else if (field.type === 'json') {
        const parsed = parseJsonValue(text, `Form field "${field.label}"`);
        if (!parsed.ok) return parsed;
        builtFields[field.name] = parsed.value;
      } else {
        builtFields[field.name] = text;
      }
    }
  } else {
    const parsed = parseJsonValue(input.rawJsonText ?? '{}', 'Form fields JSON');
    if (!parsed.ok) return parsed;
    if (!isRecord(parsed.value)) {
      return { ok: false, error: 'Form fields JSON must be an object.' };
    }
    for (const [k, v] of Object.entries(parsed.value)) {
      if (!FORBIDDEN_KEYS.has(k)) builtFields[k] = v;
    }
  }

  const submissionId = (input.submissionId ?? '').trim() || 'sub_studio_test_01';
  const payload: Record<string, unknown> = {
    type: 'form',
    submissionId,
    submittedAt: new Date().toISOString(),
    fields: builtFields,
  };

  return validateSyntheticTriggerPayload(payload);
}

export function buildPollTriggerPayload(input: {
  itemText: string;
  cursor?: string;
  key?: string;
}): SyntheticPayloadBuildResult {
  const parsed = parseJsonValue(input.itemText, 'Poll item JSON');
  if (!parsed.ok) return parsed;
  if (!isRecord(parsed.value)) {
    return { ok: false, error: 'Poll item JSON must be an object.' };
  }

  const cursor = (input.cursor ?? '').trim();
  const key = (input.key ?? '').trim();
  const payload: Record<string, unknown> = {};
  for (const [entryKey, entryValue] of Object.entries(parsed.value)) {
    if (!FORBIDDEN_KEYS.has(entryKey)) {
      payload[entryKey] = entryValue;
    }
  }
  payload.item = parsed.value;
  if (key) payload.key = key;
  if (cursor) payload.cursor = cursor;

  return validateSyntheticTriggerPayload(payload);
}

export interface RecentEventDraftPatch {
  readonly mode: SyntheticTriggerMode;
  readonly webhook?: WebhookTriggerDraft;
  readonly form?: FormTriggerDraft;
  readonly poll?: PollTriggerDraft;
  readonly manual?: ManualTriggerDraft;
}

export interface RecentEventInput {
  readonly eventId: string;
  readonly eventName?: string;
  readonly topic?: string;
  readonly shopDomain?: string;
  readonly shopId?: string;
  readonly personKey?: string;
  readonly receivedAt?: string;
  readonly payload: Record<string, unknown>;
}

const CONNECTIONS_CONTEXT_KEYS = ['topic', 'shopDomain', 'shopId', 'personKey'] as const;

function connectionsContext(event: RecentEventInput, payload: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of CONNECTIONS_CONTEXT_KEYS) {
    if (payload[key] !== undefined) continue;
    const value = event[key];
    if (typeof value === 'string' && value.trim() !== '') out[key] = value;
  }
  return out;
}

function recentEventEnvelope(event: RecentEventInput): Record<string, unknown> {
  if (isRecord(event.payload.properties)) {
    return {
      ...event.payload,
      event_id: event.payload.event_id ?? event.eventId,
      ...(event.payload.eventName === undefined && event.eventName ? { eventName: event.eventName } : {}),
      ...connectionsContext(event, event.payload),
    };
  }
  return {
    event_id: event.eventId,
    ...(event.eventName ? { eventName: event.eventName } : {}),
    ...connectionsContext(event, {}),
    properties: event.payload,
  };
}

function isWebhookEnvelope(payload: Record<string, unknown>): boolean {
  if (typeof payload.provider === 'string' && typeof payload.eventType === 'string' && payload.payload !== undefined) return true;
  return isRecord(payload.headers) && (payload.payload !== undefined || payload.body !== undefined);
}

function recentEventAsPin(trigger: StudioNode, mode: SyntheticTriggerMode, event: RecentEventInput): Record<string, unknown> {
  const payload = event.payload;
  if (mode === 'webhook') {
    if (isWebhookEnvelope(payload)) return payload;
    const eventType = event.topic ?? event.eventName;
    return { payload, ...(eventType ? { eventType } : {}) };
  }
  if (mode === 'form') return isRecord(payload.fields) ? payload : { fields: payload };
  if (mode === 'manual' && trigger.type === 'connections_event') return recentEventEnvelope(event);
  return payload;
}

export function applyRecentEventToDrafts(
  trigger: StudioNode,
  event: RecentEventInput,
  currentMode: SyntheticTriggerMode,
):
  | { readonly ok: true; readonly patch: RecentEventDraftPatch }
  | { readonly ok: false; readonly error: string } {
  const mode = currentMode === 'manual' ? 'manual' : resolveDefaultTriggerMode(trigger);
  const pin = recentEventAsPin(trigger, mode, event);
  const checked = validateSyntheticTriggerPayload(pin);
  if (!checked.ok) return { ok: false, error: `This event was not loaded. ${checked.error}` };
  if (mode === 'webhook') return { ok: true, patch: { mode, webhook: createInitialWebhookDraft(trigger, pin) } };
  if (mode === 'form') return { ok: true, patch: { mode, form: createInitialFormDraft(trigger, pin) } };
  if (mode === 'poll') return { ok: true, patch: { mode, poll: createInitialPollDraft(trigger, pin) } };
  return { ok: true, patch: { mode, manual: createInitialManualDraft(trigger, pin) } };
}

const EVENT_NAMES: Readonly<Record<string, string>> = {
  'orders/create': 'Order created',
  'orders/paid': 'Order paid',
  'orders/updated': 'Order updated',
  'orders/fulfilled': 'Order fulfilled',
  'orders/partially_fulfilled': 'Order partly fulfilled',
  'orders/cancelled': 'Order cancelled',
  'orders/edited': 'Order edited',
  'refunds/create': 'Refund created',
  'checkouts/create': 'Checkout started',
  'checkouts/update': 'Checkout updated',
  'customers/create': 'Customer created',
  'customers/update': 'Customer updated',
  'fulfillments/create': 'Fulfillment created',
  'inventory_levels/update': 'Stock level changed',
  'products/create': 'Product created',
  'products/update': 'Product updated',
};

function eventTopicKey(name: string): string {
  return name.trim().toLowerCase().replace(/^shopify[/_.]/, '').replace(/^([a-z]+)_(create|paid|updated?|fulfilled|cancelled|edited)$/, '$1/$2');
}

export function friendlyEventName(name: string | undefined): string | undefined {
  const trimmed = name?.trim();
  if (!trimmed) return undefined;
  const known = EVENT_NAMES[eventTopicKey(trimmed)];
  if (known) return known;
  const words = trimmed.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[/_.\s-]+/).filter(Boolean).join(' ').toLowerCase();
  return words ? `${words.charAt(0).toUpperCase()}${words.slice(1)}` : undefined;
}

export function formatRecentEventTimestamp(iso: string, options: LocalTimeOptions = {}): string {
  return formatLocalDateTime(iso, options);
}

export function describeRecentEvent(event: { readonly eventName?: string; readonly topic?: string; readonly eventId: string }): string {
  return friendlyEventName(event.topic) ?? friendlyEventName(event.eventName) ?? 'Event';
}

export interface RecentEventSummary {
  readonly eventId: string;
  readonly name: string;
  readonly time: string;
  readonly orderName?: string;
  readonly label: string;
}

export function summarizeRecentEvent(
  event: {
    readonly eventId: string;
    readonly eventName?: string;
    readonly topic?: string;
    readonly receivedAt?: string;
    readonly orderName?: string;
  },
  options: LocalTimeOptions = {},
): RecentEventSummary {
  const name = describeRecentEvent(event);
  const time = formatLocalDateTime(event.receivedAt, options);
  return {
    eventId: event.eventId,
    name,
    time,
    ...(event.orderName ? { orderName: event.orderName } : {}),
    label: `${event.orderName ? `${name} ${event.orderName}` : name}, ${time}`,
  };
}

export function buildManualTriggerPayload(input: {
  payloadText: string;
}): SyntheticPayloadBuildResult {
  const parsed = parseJsonValue(input.payloadText, 'Trigger payload');
  if (!parsed.ok) return parsed;
  if (!isRecord(parsed.value)) {
    return { ok: false, error: 'Trigger payload must be a JSON object.' };
  }
  return validateSyntheticTriggerPayload(parsed.value);
}
