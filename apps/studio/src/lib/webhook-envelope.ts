import { getWebhookProvider, type WebhookProviderDescriptor } from '@archwayai/flows-config';
import type { StudioNode } from './types';

export const BASE_WEBHOOK_ENVELOPE_ROOT_KEYS = [
  'provider',
  'eventType',
  'receivedAt',
  'verified',
  'payload',
] as const;

export const SHOPIFY_WEBHOOK_ENVELOPE_ROOT_KEYS = [
  'shopDomain',
  'apiVersion',
  'triggeredAt',
] as const;

export const WEBHOOK_ENVELOPE_MARKER_KEYS: ReadonlySet<string> = new Set([
  ...BASE_WEBHOOK_ENVELOPE_ROOT_KEYS,
  'deliveryId',
  ...SHOPIFY_WEBHOOK_ENVELOPE_ROOT_KEYS,
]);

type TriggerLike = Pick<StudioNode, 'type'> & { readonly provider?: unknown };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizedWebhookProvider(trigger: TriggerLike): string {
  if (trigger.type !== 'webhook') return '';
  return typeof trigger.provider === 'string' ? trigger.provider.trim().toLowerCase() : '';
}

export function allowedWebhookEnvelopeKeys(
  provider: string | WebhookProviderDescriptor | null | undefined,
): Set<string> {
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
  const keys = new Set<string>(BASE_WEBHOOK_ENVELOPE_ROOT_KEYS);
  if (supportsDeliveryId) keys.add('deliveryId');
  if (providerId === 'shopify') {
    for (const key of SHOPIFY_WEBHOOK_ENVELOPE_ROOT_KEYS) keys.add(key);
  }
  return keys;
}

export function normalizeExplicitProviderWebhookSample(
  triggerNode: TriggerLike,
  pinnedSample: unknown,
): unknown {
  const providerId = normalizedWebhookProvider(triggerNode);
  if (!providerId || !isPlainRecord(pinnedSample)) {
    return pinnedSample;
  }
  const hasEnvelopeMarker = Object.keys(pinnedSample).some(key => WEBHOOK_ENVELOPE_MARKER_KEYS.has(key));
  if (!hasEnvelopeMarker) {
    return { payload: pinnedSample };
  }
  const allowedKeys = allowedWebhookEnvelopeKeys(providerId);
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(pinnedSample)) {
    if (allowedKeys.has(key)) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}
