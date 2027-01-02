import { isObject } from '@archwayai/flows-extensions';
import {
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
} from '../http-client.js';
import { CommerceMcpError, type AttentiveProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

function classifySubscriberIdentifier(subscriberId: string): { readonly kind: 'email' | 'phone' | 'externalId'; readonly value: string } {
  if (subscriberId.includes('@')) {
    return { kind: 'email', value: subscriberId };
  }
  if (/^\+?\d{7,15}$/.test(subscriberId)) {
    return { kind: 'phone', value: subscriberId };
  }
  return { kind: 'externalId', value: subscriberId };
}

function parseAttentiveSmsMarketingOptIn(payload: Record<string, unknown>, status: number): boolean {
  const eligibilities = payload.subscriptionEligibilities;
  if (!Array.isArray(eligibilities)) {
    throw new CommerceMcpError(
      'UPSTREAM_ERROR',
      'attentive /v1/subscriptions response missing subscriptionEligibilities array',
      { provider: 'attentive', status },
    );
  }

  let smsMarketingEligible: boolean | undefined;
  for (const entry of eligibilities) {
    if (!isObject(entry) || !isObject(entry.subscription) || !isObject(entry.eligibility)) {
      throw new CommerceMcpError(
        'UPSTREAM_ERROR',
        'attentive /v1/subscriptions returned malformed subscriptionEligibilities entry',
        { provider: 'attentive', status },
      );
    }
    const rawType = entry.subscription.type;
    const rawChannel = entry.subscription.channel;
    const isEligible = entry.eligibility.isEligible;
    if (
      typeof rawType !== 'string' ||
      !rawType.trim() ||
      typeof rawChannel !== 'string' ||
      !rawChannel.trim() ||
      typeof isEligible !== 'boolean'
    ) {
      throw new CommerceMcpError(
        'UPSTREAM_ERROR',
        'attentive /v1/subscriptions entry missing subscription type, channel, or boolean eligibility.isEligible',
        { provider: 'attentive', status },
      );
    }
    const normalizedType = rawType.trim().toUpperCase();
    const normalizedChannel = rawChannel.trim().toUpperCase();
    if (normalizedType === 'MARKETING' && normalizedChannel === 'TEXT') {
      if (smsMarketingEligible !== undefined && smsMarketingEligible !== isEligible) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          'attentive /v1/subscriptions returned conflicting TEXT MARKETING eligibility entries',
          { provider: 'attentive', status },
        );
      }
      smsMarketingEligible = isEligible;
    }
  }
  return smsMarketingEligible === true;
}

export function createAttentiveHandlers(cfg: AttentiveProviderConfig): Record<string, ToolHandler> {
  const headers = (withBody = false): Record<string, string> => ({
    authorization: `Bearer ${cfg.apiKey}`,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async attentive_get_subscriber(args, ctx) {
      const subscriberId = String(args.subscriber_id).trim();
      const ident = classifySubscriberIdentifier(subscriberId);
      if (ident.kind === 'externalId') {
        throw new CommerceMcpError(
          'INVALID_ARGUMENTS',
          'attentive_get_subscriber requires an email address or phone number for /v1/subscriptions',
          { provider: 'attentive' },
        );
      }

      const url = new URL(`${cfg.baseUrl}/v1/subscriptions`);
      url.searchParams.set(ident.kind, ident.value);
      assertUrlWithinBase('attentive', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'attentive',
        url.toString(),
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('attentive', response, 'attentive_get_subscriber');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_ERROR', 'attentive get subscriber returned non-JSON body', {
          provider: 'attentive',
          status: response.status,
        });
      }
      return {
        subscriber_id: subscriberId.slice(0, 64),
        opted_in: parseAttentiveSmsMarketingOptIn(response.json, response.status),
      };
    },

    async attentive_send_event(args, ctx) {
      const subscriberId = String(args.subscriber_id).trim();
      const eventType = String(args.event_type).trim();
      const eventId = String(args.event_id).trim();
      const ident = classifySubscriberIdentifier(subscriberId);

      const user: Record<string, string> =
        ident.kind === 'email'
          ? { email: ident.value }
          : ident.kind === 'phone'
            ? { phone: ident.value }
            : { externalId: ident.value };

      const url = new URL(`${cfg.baseUrl}/v1/events/custom`);
      assertUrlWithinBase('attentive', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'attentive',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({
            type: eventType,
            externalEventId: eventId,
            user,
          }),
        },
        ctx,
      );
      assertUpstreamOk('attentive', response, 'attentive_send_event');
      return {
        accepted: true,
        event_id: eventId.slice(0, 128),
      };
    },
  };
}
