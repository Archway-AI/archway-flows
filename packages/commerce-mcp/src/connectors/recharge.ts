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

const RECHARGE_SKIP_REFUSED_STATUSES = new Set([
  'error',
  'failed',
  'declined',
  'refused',
  'rejected',
  'denied',
  'cancelled',
  'canceled',
]);

function extractRechargeErrorDetail(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === false) return undefined;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof raw === 'number' || typeof raw === 'boolean') {
    return String(raw);
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) return undefined;
    const parts = raw
      .map(item => extractRechargeErrorDetail(item))
      .filter((entry): entry is string => Boolean(entry));
    return parts.length > 0 ? parts.join('; ') : 'upstream returned errors';
  }
  if (isObject(raw)) {
    if (Object.keys(raw).length === 0) return undefined;
    const message =
      nonEmptyStr(raw.message) ??
      nonEmptyStr(raw.detail) ??
      nonEmptyStr(raw.error);
    if (message) return message;
    const nested = Object.values(raw)
      .map(val => extractRechargeErrorDetail(val))
      .filter((entry): entry is string => Boolean(entry));
    return nested.length > 0 ? nested.join('; ') : JSON.stringify(raw).slice(0, 256);
  }
  return undefined;
}

/**
 * Serialize canonical unsigned base-10 integers (including 64-bit IDs > Number.MAX_SAFE_INTEGER)
 * as exact RFC 8259 JSON integer literals without IEEE-754 Number() precision loss, while
 * JSON-escaping non-numeric or leading-zero identifiers safely as strings.
 */
function serializeJsonIntegerOrString(value: string): string {
  return /^(?:0|[1-9]\d*)$/.test(value) ? value : JSON.stringify(value);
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

      const response = await boundedHttpFetch(
        'recharge',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: `{"purchase_item_ids":[${serializeJsonIntegerOrString(rawSubId)}]}`,
        },
        ctx,
      );
      assertUpstreamOk('recharge', response, 'recharge_skip_charge');
      const body = response.json;
      if (!isObject(body)) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          'recharge_skip_charge: upstream returned non-object response',
          { provider: 'recharge', status: response.status },
        );
      }
      if (Object.keys(body).length === 0) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          'recharge_skip_charge: upstream returned empty response body',
          { provider: 'recharge', status: response.status },
        );
      }

      const chargeObj = isObject(body.charge) ? body.charge : undefined;
      const containers = chargeObj ? [body, chargeObj] : [body];

      for (const container of containers) {
        const errorDetail =
          extractRechargeErrorDetail(container.errors) ??
          extractRechargeErrorDetail(container.error);
        if (errorDetail) {
          throw new CommerceMcpError(
            'UPSTREAM_ERROR',
            `recharge_skip_charge: ${errorDetail}`,
            { provider: 'recharge', status: response.status },
          );
        }
      }

      const hasRefusalFlag = containers.some(
        container =>
          container.success === false ||
          container.skipped === false ||
          container.ok === false,
      );
      if (hasRefusalFlag) {
        const detail =
          containers.map(container => nonEmptyStr(container.message)).find(Boolean) ??
          'upstream refused skip charge request';
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `recharge_skip_charge: ${detail}`,
          { provider: 'recharge', status: response.status },
        );
      }

      for (const container of containers) {
        for (const field of ['status', 'state'] as const) {
          const val = nonEmptyStr(container[field]);
          if (val !== undefined && RECHARGE_SKIP_REFUSED_STATUSES.has(val.toLowerCase())) {
            const detail = containers.map(c => nonEmptyStr(c.message)).find(Boolean);
            throw new CommerceMcpError(
              'UPSTREAM_ERROR',
              `recharge_skip_charge: upstream returned charge status "${val}"${detail ? ` (${detail})` : ''}`,
              { provider: 'recharge', status: response.status },
            );
          }
        }
      }

      const hasConfirmedCharge =
        chargeObj !== undefined &&
        Object.keys(chargeObj).length > 0 &&
        (
          (chargeObj.id !== undefined && chargeObj.id !== null) ||
          nonEmptyStr(chargeObj.status) !== undefined ||
          chargeObj.skipped === true
        );
      const hasTopLevelConfirmation =
        body.skipped === true ||
        body.success === true ||
        body.ok === true ||
        (body.id !== undefined && body.id !== null) ||
        nonEmptyStr(body.status) !== undefined;

      if (!hasConfirmedCharge && !hasTopLevelConfirmation) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          'recharge_skip_charge: upstream response lacked skip confirmation',
          { provider: 'recharge', status: response.status },
        );
      }

      const charge = chargeObj ?? body;
      const chargeId = charge.id !== undefined && charge.id !== null ? String(charge.id) : rawChargeId;
      return {
        charge_id: chargeId,
        skipped: true,
      };
    },
  };
}
