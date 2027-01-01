import { isObject } from '@archwayai/flows-extensions';
import {
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type LoopReturnsProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function nonEmptyId(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

const LOOP_APPROVE_REFUSED_STATUSES = new Set([
  'error',
  'failed',
  'refused',
  'rejected',
  'unprocessable',
  'denied',
]);

const LOOP_APPROVE_ACCEPTED_STATUSES = new Set([
  'approved',
  'closed',
  'processing',
  'queued',
  'processed',
  'accepted',
  'ok',
  'success',
  'succeeded',
  'complete',
  'completed',
]);

function extractLoopErrorDetail(raw: unknown): string | undefined {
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
      .map(item => extractLoopErrorDetail(item))
      .filter((entry): entry is string => Boolean(entry));
    return parts.length > 0 ? parts.join('; ') : 'upstream returned errors';
  }
  if (isObject(raw)) {
    if (Object.keys(raw).length === 0) return undefined;
    const code = nonEmptyId(raw.code);
    const message =
      nonEmptyStr(raw.message) ??
      nonEmptyStr(raw.detail) ??
      nonEmptyStr(raw.error);
    if (code && message) return `${code}: ${message}`;
    if (message) return message;
    if (code) return code;
    const nested = Object.values(raw)
      .map(val => extractLoopErrorDetail(val))
      .filter((entry): entry is string => Boolean(entry));
    return nested.length > 0 ? nested.join('; ') : JSON.stringify(raw).slice(0, 256);
  }
  return undefined;
}

function parseRefundCents(ret: Record<string, unknown>): number | undefined {
  if (typeof ret.refund_cents === 'number' && Number.isSafeInteger(ret.refund_cents) && ret.refund_cents >= 0) {
    return ret.refund_cents;
  }
  const raw = ret.refund ?? ret.refund_amount ?? ret.total;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw * 100);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.round(parsed * 100);
      }
    }
  }
  return undefined;
}

export function createLoopReturnsHandlers(cfg: LoopReturnsProviderConfig): Record<string, ToolHandler> {
  const headers = (withBody = false): Record<string, string> => ({
    'x-authorization': cfg.apiKey,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async loop_returns_get_return(args, ctx) {
      const rawId = String(args.return_id).trim();
      encodeSafePathSegment('loop_returns', 'return_id', rawId);

      const url = new URL(`${cfg.baseUrl}/warehouse/return/details`);
      url.searchParams.set('return_id', rawId);
      assertUrlWithinBase('loop_returns', cfg.baseUrl, url);

      const response = await boundedHttpFetch('loop_returns', url.toString(), { method: 'GET', headers: headers() }, ctx);
      assertUpstreamOk('loop_returns', response, 'loop_returns_get_return');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'loop_returns returned non-JSON body', {
          provider: 'loop_returns',
          status: response.status,
        });
      }

      const ret = isObject(response.json.return) ? response.json.return : response.json;
      const returnId = ret.id !== undefined && ret.id !== null
        ? String(ret.id)
        : nonEmptyStr(ret.return_id) ?? rawId;
      const providerOrderId =
        nonEmptyId(ret.provider_order_id) ??
        nonEmptyId(ret.shopify_order_id) ??
        null;
      const loopOrderId = nonEmptyId(ret.order_id) ?? null;
      const state = nonEmptyStr(ret.state) ?? nonEmptyStr(ret.status) ?? 'open';
      const refundCents = parseRefundCents(ret);
      return {
        return_id: returnId,
        order_id: providerOrderId,
        provider_order_id: providerOrderId,
        loop_order_id: loopOrderId,
        ...(refundCents !== undefined ? { refund_cents: refundCents } : {}),
        state,
      };
    },

    async loop_returns_approve_return(args, ctx) {
      const rawId = String(args.return_id).trim();
      const encodedId = encodeSafePathSegment('loop_returns', 'return_id', rawId);
      const reason = nonEmptyStr(args.reason);

      const url = new URL(`${cfg.baseUrl}/warehouse/return/${encodedId}/process`);
      assertUrlWithinBase('loop_returns', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'loop_returns',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify(reason ? { note: reason } : {}),
        },
        ctx,
      );
      assertUpstreamOk('loop_returns', response, 'loop_returns_approve_return');
      const body = response.json;
      if (body === false) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          'loop_returns_approve_return: upstream refused return approval (false)',
          { provider: 'loop_returns', status: response.status },
        );
      }
      if (!isObject(body)) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          'loop_returns_approve_return: upstream returned non-object response',
          { provider: 'loop_returns', status: response.status },
        );
      }

      const nested = isObject(body.return) ? body.return : undefined;
      const errorDetail =
        extractLoopErrorDetail(body.errors) ??
        extractLoopErrorDetail(body.error) ??
        extractLoopErrorDetail(nested?.errors) ??
        extractLoopErrorDetail(nested?.error);
      if (errorDetail) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `loop_returns_approve_return: ${errorDetail}`,
          { provider: 'loop_returns', status: response.status },
        );
      }

      if (
        body.success === false ||
        body.ok === false ||
        body.approved === false ||
        body.processed === false ||
        nested?.success === false ||
        nested?.ok === false ||
        nested?.approved === false ||
        nested?.processed === false
      ) {
        const detail = nonEmptyStr(body.message) ?? nonEmptyStr(nested?.message) ?? 'upstream refused return approval';
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `loop_returns_approve_return: ${detail}`,
          { provider: 'loop_returns', status: response.status },
        );
      }

      const rawStatus =
        nonEmptyStr(body.status) ??
        nonEmptyStr(body.state) ??
        nonEmptyStr(nested?.status) ??
        nonEmptyStr(nested?.state);
      const normalizedStatus = rawStatus?.toLowerCase();
      if (normalizedStatus && LOOP_APPROVE_REFUSED_STATUSES.has(normalizedStatus)) {
        const detail = nonEmptyStr(body.message) ?? nonEmptyStr(nested?.message);
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `loop_returns_approve_return: upstream returned status "${rawStatus}"${detail ? ` (${detail})` : ''}`,
          { provider: 'loop_returns', status: response.status },
        );
      }

      const hasExplicitApproval =
        body.approved === true ||
        body.success === true ||
        body.processed === true ||
        body.ok === true ||
        nested?.approved === true ||
        nested?.success === true ||
        nested?.processed === true ||
        (normalizedStatus !== undefined && LOOP_APPROVE_ACCEPTED_STATUSES.has(normalizedStatus));

      if (!hasExplicitApproval) {
        const detail = rawStatus
          ? `unexpected return status "${rawStatus}"`
          : 'upstream response lacked approval confirmation';
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `loop_returns_approve_return: ${detail}`,
          { provider: 'loop_returns', status: response.status },
        );
      }

      const returnId =
        nonEmptyId(nested?.id) ??
        nonEmptyId(body.id) ??
        nonEmptyStr(nested?.return_id) ??
        nonEmptyStr(body.return_id) ??
        rawId;

      return {
        return_id: returnId,
        approved: true,
        ...(normalizedStatus ? { status: normalizedStatus } : {}),
      };
    },
  };
}
