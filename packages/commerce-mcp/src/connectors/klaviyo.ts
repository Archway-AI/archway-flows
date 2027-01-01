import { isObject } from '@archwayai/flows-extensions';
import { assertUpstreamOk, boundedHttpFetch, encodeSafePathSegment } from '../http-client.js';
import { CommerceMcpError, type KlaviyoProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

function parseKlaviyoSubscriptionStatus(
  attrs: Record<string, unknown>,
): { readonly subscribed: boolean | null; readonly subscription_status: 'subscribed' | 'unsubscribed' | 'unknown' } {
  const marketing =
    isObject(attrs.subscriptions) &&
    isObject(attrs.subscriptions.email) &&
    isObject(attrs.subscriptions.email.marketing)
      ? attrs.subscriptions.email.marketing
      : undefined;
  if (marketing && typeof marketing.consent === 'string' && marketing.consent.trim()) {
    const consent = marketing.consent.trim().toUpperCase();
    if (consent === 'SUBSCRIBED') {
      return { subscribed: true, subscription_status: 'subscribed' };
    }
    if (consent === 'UNSUBSCRIBED' || consent === 'NEVER_SUBSCRIBED') {
      return { subscribed: false, subscription_status: 'unsubscribed' };
    }
  }
  return { subscribed: null, subscription_status: 'unknown' };
}

export function createKlaviyoHandlers(cfg: KlaviyoProviderConfig): Record<string, ToolHandler> {
  const headers = (withBody = false): Record<string, string> => ({
    authorization: `Klaviyo-API-Key ${cfg.apiKey}`,
    revision: cfg.revision,
    accept: 'application/vnd.api+json',
    ...(withBody ? { 'content-type': 'application/vnd.api+json' } : {}),
  });

  return {
    async klaviyo_get_profile(args, ctx) {
      const idOrEmail = String(args.profile_id).trim();
      const byEmail = idOrEmail.includes('@');
      const additionalFields = 'additional-fields[profile]=subscriptions';
      const url = byEmail
        ? `${cfg.baseUrl}/api/profiles/?filter=${encodeURIComponent(`equals(email,"${idOrEmail.replace(/"/g, '')}")`)}&${additionalFields}`
        : `${cfg.baseUrl}/api/profiles/${encodeSafePathSegment('klaviyo', 'profile_id', idOrEmail)}/?${additionalFields}`;
      const response = await boundedHttpFetch('klaviyo', url, { method: 'GET', headers: headers() }, ctx);
      assertUpstreamOk('klaviyo', response, 'klaviyo_get_profile');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'klaviyo returned non-JSON body', {
          provider: 'klaviyo',
          status: response.status,
        });
      }
      const dataNode = byEmail
        ? (Array.isArray(response.json.data) ? response.json.data[0] : undefined)
        : response.json.data;
      if (!isObject(dataNode)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'Klaviyo profile not found', { provider: 'klaviyo', status: 404 });
      }
      const attrs = isObject(dataNode.attributes) ? dataNode.attributes : {};
      const { subscribed, subscription_status } = parseKlaviyoSubscriptionStatus(attrs);
      return {
        profile_id: String(dataNode.id ?? idOrEmail),
        ...(typeof attrs.email === 'string' && attrs.email ? { email: attrs.email } : {}),
        subscribed,
        subscription_status,
      };
    },

    async klaviyo_track_event(args, ctx) {
      const profileRef = String(args.profile_id).trim();
      const metricName = String(args.metric_name);
      const eventId = String(args.event_id);
      const profileData = profileRef.includes('@')
        ? { type: 'profile', attributes: { email: profileRef } }
        : { type: 'profile', id: profileRef };
      const body = {
        data: {
          type: 'event',
          attributes: {
            unique_id: eventId,
            metric: { data: { type: 'metric', attributes: { name: metricName } } },
            profile: { data: profileData },
            properties: {},
          },
        },
      };
      const response = await boundedHttpFetch(
        'klaviyo',
        `${cfg.baseUrl}/api/events/`,
        { method: 'POST', headers: headers(true), body: JSON.stringify(body) },
        ctx,
      );
      assertUpstreamOk('klaviyo', response, 'klaviyo_track_event');
      return { accepted: true, event_id: eventId };
    },

    async klaviyo_add_profile_to_list(args, ctx) {
      const listId = String(args.list_id);
      const profileId = String(args.profile_id);
      const response = await boundedHttpFetch(
        'klaviyo',
        `${cfg.baseUrl}/api/lists/${encodeURIComponent(listId)}/relationships/profiles/`,
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({ data: [{ type: 'profile', id: profileId }] }),
        },
        ctx,
      );
      assertUpstreamOk('klaviyo', response, 'klaviyo_add_profile_to_list');
      return { list_id: listId, profile_id: profileId, added: true };
    },
  };
}
