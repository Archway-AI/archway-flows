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

function parseAttentiveOptIn(payload: Record<string, unknown>): boolean {
  if (typeof payload.opted_in === 'boolean') return payload.opted_in;
  if (typeof payload.optedIn === 'boolean') return payload.optedIn;
  if (isObject(payload.subscriptionEligibility) && isObject(payload.subscriptionEligibility.sms)) {
    if (typeof payload.subscriptionEligibility.sms.isSubscribed === 'boolean') {
      return payload.subscriptionEligibility.sms.isSubscribed;
    }
  }
  if (Array.isArray(payload.subscriptions)) {
    return payload.subscriptions.some(
      sub => isObject(sub) && (sub.status === 'SUBSCRIBED' || sub.subscribed === true || sub.optedIn === true),
    );
  }
  if (isObject(payload.attributes)) {
    const attrs = payload.attributes;
    if (typeof attrs.opted_in === 'boolean') return attrs.opted_in;
    if (typeof attrs.sms_opted_in === 'boolean') return attrs.sms_opted_in;
    if (typeof attrs.sms_opted_in === 'string') return attrs.sms_opted_in.toLowerCase() === 'true';
  }
  return false;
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

      const url = new URL(`${cfg.baseUrl}/v1/attributes/custom`);
      url.searchParams.set(ident.kind === 'externalId' ? 'subscriberId' : ident.kind, ident.value);
      assertUrlWithinBase('attentive', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'attentive',
        url.toString(),
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('attentive', response, 'attentive_get_subscriber');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'attentive get subscriber returned non-JSON body', {
          provider: 'attentive',
          status: response.status,
        });
      }
      return {
        subscriber_id: subscriberId.slice(0, 64),
        opted_in: parseAttentiveOptIn(response.json),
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
