import {
  buildWebhookProviderSampleEnvelope,
  getWebhookProvider,
  type WebhookProviderDescriptor,
} from '@archwayai/flows-config';
import type { StudioNode } from './types';

export interface WebhookEnvelopeFieldSpec {
  readonly key: string;
  readonly type: 'string' | 'boolean' | 'object';
  readonly detail: string;
  readonly deliveryIdOnly?: boolean;
  readonly providers?: readonly string[];
}

export const WEBHOOK_ENVELOPE_FIELD_SPECS: readonly WebhookEnvelopeFieldSpec[] = [
  { key: 'provider', type: 'string', detail: 'Webhook provider' },
  { key: 'eventType', type: 'string', detail: 'Webhook event type' },
  { key: 'deliveryId', type: 'string', detail: 'Delivery ID', deliveryIdOnly: true },
  { key: 'shopDomain', type: 'string', detail: 'Shopify shop domain', providers: ['shopify'] },
  { key: 'apiVersion', type: 'string', detail: 'Shopify API version', providers: ['shopify'] },
  { key: 'triggeredAt', type: 'string', detail: 'Shopify trigger timestamp', providers: ['shopify'] },
  { key: 'receivedAt', type: 'string', detail: 'Receipt timestamp' },
  { key: 'verified', type: 'boolean', detail: 'Signature verified' },
  { key: 'payload', type: 'object', detail: 'Provider payload' },
] as const;

export const BASE_WEBHOOK_ENVELOPE_ROOT_KEYS: readonly string[] = WEBHOOK_ENVELOPE_FIELD_SPECS
  .filter(spec => !spec.deliveryIdOnly && !spec.providers)
  .map(spec => spec.key);

export const SHOPIFY_WEBHOOK_ENVELOPE_ROOT_KEYS: readonly string[] = WEBHOOK_ENVELOPE_FIELD_SPECS
  .filter(spec => spec.providers?.includes('shopify'))
  .map(spec => spec.key);

export const WEBHOOK_ENVELOPE_MARKER_KEYS: ReadonlySet<string> = new Set(
  WEBHOOK_ENVELOPE_FIELD_SPECS.map(spec => spec.key),
);

const ENVELOPE_METADATA_SPECS = new Map(
  WEBHOOK_ENVELOPE_FIELD_SPECS.filter(spec => spec.key !== 'payload').map(spec => [spec.key, spec]),
);

const LEGACY_POLLUTED_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  'payload',
  'headers',
  'rawTopic',
  'topic',
  'event_id',
  'webhookId',
]);

const ALL_KNOWN_ENVELOPE_AND_LEGACY_ROOT_KEYS: ReadonlySet<string> = new Set([
  ...WEBHOOK_ENVELOPE_MARKER_KEYS,
  ...LEGACY_POLLUTED_ENVELOPE_KEYS,
]);

const STRICT_FLOWS_ENVELOPE_STRING_MARKERS: readonly string[] = [
  'shopDomain',
  'apiVersion',
  'triggeredAt',
  'deliveryId',
];

type TriggerLike = Pick<StudioNode, 'type'> & { readonly provider?: unknown };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwnNonEmptyString(record: Record<string, unknown>, key: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(record, key) &&
    typeof record[key] === 'string' &&
    record[key].trim().length > 0
  );
}

function cleanHubspotEventType(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : undefined;
}

function extractHubspotArrayEventType(items: readonly unknown[]): string | undefined {
  for (const entry of items) {
    if (!isPlainRecord(entry)) continue;
    const itemType = cleanHubspotEventType(entry.subscriptionType ?? entry.eventType);
    if (itemType) return itemType;
  }
  return undefined;
}

function isValidEnvelopeMetadataField(key: string, value: unknown): boolean {
  const spec = ENVELOPE_METADATA_SPECS.get(key);
  if (!spec) return false;
  if (spec.type === 'boolean') return typeof value === 'boolean';
  if (key === 'deliveryId') return typeof value === 'string' || value === null;
  return typeof value === 'string';
}

function hasExplicitFlowsProviderTag(
  sample: Record<string, unknown>,
  providerId: string,
): boolean {
  if (!Object.prototype.hasOwnProperty.call(sample, 'provider')) return false;
  if (typeof sample.provider !== 'string') return false;
  const candidate = sample.provider.trim().toLowerCase();
  if (!candidate) return false;
  return candidate === providerId || getWebhookProvider(candidate) !== undefined;
}

function hasStrongFlowsEnvelopeIdentity(
  sample: Record<string, unknown>,
  providerId: string,
): boolean {
  if (hasExplicitFlowsProviderTag(sample, providerId)) {
    return true;
  }
  if (STRICT_FLOWS_ENVELOPE_STRING_MARKERS.some(key => hasOwnNonEmptyString(sample, key))) {
    return true;
  }
  if (
    hasOwnNonEmptyString(sample, 'receivedAt') &&
    Object.prototype.hasOwnProperty.call(sample, 'verified') &&
    typeof sample.verified === 'boolean'
  ) {
    return true;
  }
  return false;
}

function isNormalizedWebhookEnvelope(
  sample: Record<string, unknown>,
  providerId: string,
): boolean {
  if (!Object.prototype.hasOwnProperty.call(sample, 'payload')) return false;
  const payloadValue = sample.payload;
  const payloadMatchesShape =
    isPlainRecord(payloadValue) || (providerId === 'hubspot' && Array.isArray(payloadValue));
  if (!payloadMatchesShape) return false;

  const keys = Object.keys(sample);
  if (keys.length === 1) return true;

  const allKeysKnown = keys.every(key => ALL_KNOWN_ENVELOPE_AND_LEGACY_ROOT_KEYS.has(key));
  if (allKeysKnown) {
    if (keys.some(key => key !== 'payload' && isValidEnvelopeMetadataField(key, sample[key]))) {
      return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(sample, 'headers') &&
      isPlainRecord(sample.headers)
    ) {
      return true;
    }
    return false;
  }

  return hasStrongFlowsEnvelopeIdentity(sample, providerId);
}

export function normalizedWebhookProvider(trigger: TriggerLike): string {
  if (trigger.type !== 'webhook') return '';
  return typeof trigger.provider === 'string' ? trigger.provider.trim().toLowerCase() : '';
}

export function getWebhookEnvelopeFieldSpecs(
  provider: string | WebhookProviderDescriptor | null | undefined,
): readonly WebhookEnvelopeFieldSpec[] {
  const providerId =
    typeof provider === 'string'
      ? provider.trim().toLowerCase()
      : provider
        ? provider.id
        : '';
  const providerMeta =
    typeof provider === 'string'
      ? (providerId ? getWebhookProvider(providerId) : undefined)
      : (provider ?? undefined);
  const supportsDeliveryId = !providerMeta || providerMeta.supportsDeliveryId;
  return WEBHOOK_ENVELOPE_FIELD_SPECS.filter(spec => {
    if (spec.deliveryIdOnly && !supportsDeliveryId) return false;
    if (spec.providers && !spec.providers.includes(providerId)) return false;
    return true;
  });
}

export function allowedWebhookEnvelopeKeys(
  provider: string | WebhookProviderDescriptor | null | undefined,
): Set<string> {
  return new Set(getWebhookEnvelopeFieldSpecs(provider).map(spec => spec.key));
}

export function buildStudioWebhookSampleEnvelope(
  provider: WebhookProviderDescriptor,
): Record<string, unknown> {
  const base = buildWebhookProviderSampleEnvelope(provider);
  if (provider.id === 'shopify') {
    return {
      ...base,
      shopDomain: 'example-store.myshopify.com',
      apiVersion: '2026-10',
      triggeredAt: '2026-12-23T00:00:00.000Z',
    };
  }
  return base;
}

export function normalizeExplicitProviderWebhookSample(
  triggerNode: TriggerLike,
  pinnedSample: unknown,
): unknown {
  const providerId = normalizedWebhookProvider(triggerNode);
  if (!providerId) {
    return pinnedSample;
  }
  if (providerId === 'hubspot' && Array.isArray(pinnedSample)) {
    const eventType = extractHubspotArrayEventType(pinnedSample);
    return {
      ...(eventType ? { eventType } : {}),
      payload: { items: pinnedSample },
    };
  }
  if (!isPlainRecord(pinnedSample)) {
    return pinnedSample;
  }
  if (!isNormalizedWebhookEnvelope(pinnedSample, providerId)) {
    return { payload: pinnedSample };
  }
  const allowedKeys = allowedWebhookEnvelopeKeys(providerId);
  const sanitized: Record<string, unknown> = {};
  let wrappedHubspotArrayPayload = false;
  for (const [key, value] of Object.entries(pinnedSample)) {
    if (allowedKeys.has(key)) {
      if (key === 'payload' && providerId === 'hubspot' && Array.isArray(value)) {
        sanitized[key] = { items: value };
        wrappedHubspotArrayPayload = true;
      } else {
        sanitized[key] = value;
      }
    }
  }
  if (
    wrappedHubspotArrayPayload &&
    !Object.prototype.hasOwnProperty.call(sanitized, 'eventType') &&
    isPlainRecord(sanitized.payload) &&
    Array.isArray(sanitized.payload.items)
  ) {
    const inferredEventType = extractHubspotArrayEventType(sanitized.payload.items);
    if (inferredEventType) {
      sanitized.eventType = inferredEventType;
    }
  }
  return sanitized;
}
