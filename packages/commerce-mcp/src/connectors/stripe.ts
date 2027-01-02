import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorInputLength,
  assertOpaqueCursorLength,
  assertUpstreamOk,
  boundedHttpFetch,
} from '../http-client.js';
import { CommerceMcpError, type StripeProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

function assertStripeJson(json: unknown, status: number, action: string): Record<string, unknown> {
  if (!isObject(json)) {
    throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', `stripe ${action} returned non-JSON body`, {
      provider: 'stripe',
      status,
    });
  }
  return json;
}

export function createStripeHandlers(cfg: StripeProviderConfig): Record<string, ToolHandler> {
  const authHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
    authorization: `Bearer ${cfg.secretKey}`,
    accept: 'application/json',
    ...extra,
  });

  return {
    async stripe_get_payment_intent(args, ctx) {
      const id = String(args.payment_intent_id);
      const response = await boundedHttpFetch(
        'stripe',
        `${cfg.baseUrl}/v1/payment_intents/${encodeURIComponent(id)}`,
        { method: 'GET', headers: authHeaders() },
        ctx,
      );
      assertUpstreamOk('stripe', response, 'stripe_get_payment_intent');
      const pi = assertStripeJson(response.json, response.status, 'stripe_get_payment_intent');
      return {
        payment_intent_id: String(pi.id ?? id),
        amount_cents: typeof pi.amount === 'number' && Number.isSafeInteger(pi.amount) ? Math.max(0, pi.amount) : 0,
        currency: String(pi.currency ?? 'usd').toUpperCase(),
        status: String(pi.status ?? 'unknown'),
      };
    },

    async stripe_list_disputes(args, ctx) {
      const qs = new URLSearchParams();
      if (typeof args.starting_after === 'string' && args.starting_after) {
        qs.set('starting_after', assertOpaqueCursorInputLength('stripe', 'starting_after', args.starting_after)!);
      }
      if (typeof args.limit === 'number' && Number.isInteger(args.limit)) {
        qs.set('limit', String(Math.min(Math.max(args.limit, 1), 100)));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      const response = await boundedHttpFetch(
        'stripe',
        `${cfg.baseUrl}/v1/disputes${suffix}`,
        { method: 'GET', headers: authHeaders() },
        ctx,
      );
      assertUpstreamOk('stripe', response, 'stripe_list_disputes');
      const list = assertStripeJson(response.json, response.status, 'stripe_list_disputes');
      const rows = Array.isArray(list.data) ? list.data : [];
      const disputes = rows
        .filter(isObject)
        .map(row => ({
          dispute_id: String(row.id ?? ''),
          ...(typeof row.charge === 'string' && row.charge ? { charge_id: row.charge } : {}),
          amount_cents: typeof row.amount === 'number' && Number.isSafeInteger(row.amount) ? Math.max(0, row.amount) : 0,
          reason: String(row.reason ?? 'general'),
          status: String(row.status ?? 'needs_response'),
        }));
      const rawNextCursor = list.has_more === true && disputes.length > 0
        ? disputes[disputes.length - 1]!.dispute_id
        : undefined;
      const nextCursor = assertOpaqueCursorLength('stripe', 'next_cursor', rawNextCursor, response.status);
      return { disputes, ...(nextCursor ? { next_cursor: nextCursor } : {}) };
    },

    async stripe_create_refund(args, ctx) {
      const form = new URLSearchParams();
      form.set('payment_intent', String(args.payment_intent_id));
      form.set('amount', String(args.amount_cents));
      if (typeof args.reason === 'string' && args.reason) form.set('reason', args.reason);
      const headers = authHeaders({
        'content-type': 'application/x-www-form-urlencoded',
        ...(ctx.idempotencyKey ? { 'idempotency-key': ctx.idempotencyKey } : {}),
      });
      const response = await boundedHttpFetch(
        'stripe',
        `${cfg.baseUrl}/v1/refunds`,
        { method: 'POST', headers, body: form.toString() },
        ctx,
      );
      assertUpstreamOk('stripe', response, 'stripe_create_refund');
      const refund = assertStripeJson(response.json, response.status, 'stripe_create_refund');
      return {
        refund_id: String(refund.id ?? ''),
        amount_cents: typeof refund.amount === 'number' && Number.isSafeInteger(refund.amount)
          ? Math.max(1, refund.amount)
          : Number(args.amount_cents),
        status: String(refund.status ?? 'pending'),
      };
    },

    async stripe_get_customer(args, ctx) {
      const id = String(args.customer_id);
      const response = await boundedHttpFetch(
        'stripe',
        `${cfg.baseUrl}/v1/customers/${encodeURIComponent(id)}`,
        { method: 'GET', headers: authHeaders() },
        ctx,
      );
      assertUpstreamOk('stripe', response, 'stripe_get_customer');
      const customer = assertStripeJson(response.json, response.status, 'stripe_get_customer');
      return {
        customer_id: String(customer.id ?? id),
        ...(typeof customer.email === 'string' && customer.email ? { email: customer.email } : {}),
        ...(typeof customer.name === 'string' && customer.name ? { name: customer.name } : {}),
        ...(typeof customer.currency === 'string' && customer.currency ? { currency: customer.currency.toUpperCase() } : {}),
        delinquent: customer.delinquent === true,
      };
    },
  };
}
