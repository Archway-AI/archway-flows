import { isObject } from '@archwayai/flows-extensions';
import {
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type RechargeProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function createRechargeHandlers(cfg: RechargeProviderConfig): Record<string, ToolHandler> {
  const headers = (withBody = false): Record<string, string> => ({
    'x-recharge-access-token': cfg.apiToken,
    'x-recharge-version': cfg.apiVersion,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async recharge_get_subscription(args, ctx) {
      const rawId = String(args.subscription_id).trim();
      const encodedId = encodeSafePathSegment('recharge', 'subscription_id', rawId);

      const url = new URL(`${cfg.baseUrl}/subscriptions/${encodedId}`);
      assertUrlWithinBase('recharge', cfg.baseUrl, url);

      const response = await boundedHttpFetch('recharge', url.toString(), { method: 'GET', headers: headers() }, ctx);
      assertUpstreamOk('recharge', response, 'recharge_get_subscription');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'recharge returned non-JSON body', {
          provider: 'recharge',
          status: response.status,
        });
      }
      const sub = isObject(response.json.subscription) ? response.json.subscription : response.json;
      const subscriptionId = sub.id !== undefined && sub.id !== null ? String(sub.id) : rawId;
      const status = nonEmptyStr(sub.status) ?? 'unknown';
      const nextChargeAt = nonEmptyStr(sub.next_charge_scheduled_at) ?? nonEmptyStr(sub.next_charge_at);
      return {
        subscription_id: subscriptionId,
        status,
        ...(nextChargeAt ? { next_charge_at: nextChargeAt } : {}),
      };
    },

    async recharge_skip_charge(args, ctx) {
      const rawSubId = String(args.subscription_id).trim();
      const rawChargeId = String(args.charge_id).trim();
      encodeSafePathSegment('recharge', 'subscription_id', rawSubId);
      const encodedChargeId = encodeSafePathSegment('recharge', 'charge_id', rawChargeId);

      const url = new URL(`${cfg.baseUrl}/charges/${encodedChargeId}/skip`);
      assertUrlWithinBase('recharge', cfg.baseUrl, url);

      const purchaseItemId: number | string = /^\d+$/.test(rawSubId) ? Number(rawSubId) : rawSubId;
      const response = await boundedHttpFetch(
        'recharge',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({ purchase_item_ids: [purchaseItemId] }),
        },
        ctx,
      );
      assertUpstreamOk('recharge', response, 'recharge_skip_charge');
      const charge = isObject(response.json) && isObject(response.json.charge)
        ? response.json.charge
        : isObject(response.json)
          ? response.json
          : {};
      const chargeId = charge.id !== undefined && charge.id !== null ? String(charge.id) : rawChargeId;
      return {
        charge_id: chargeId,
        skipped: true,
      };
    },
  };
}
