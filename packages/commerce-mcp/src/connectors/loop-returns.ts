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

const LOOP_GET_REFUSED_STATUSES = new Set([
  'error',
  'failed',
  'refused',
  'rejected',
  'unprocessable',
  'denied',
  'declined',
]);

const LOOP_APPROVE_REFUSED_STATUSES = new Set([
  ...LOOP_GET_REFUSED_STATUSES,
  'cancelled',
  'canceled',
]);

const LOOP_APPROVE_ASYNC_STATUSES = new Set([
  'processing',
  'queued',
  'accepted',
  'requested',
]);

const LOOP_APPROVE_COMPLETED_STATUSES = new Set([
  'approved',
  'closed',
  'processed',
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
      const body = response.json;
      if (!isObject(body)) {
        throw new CommerceMcpError('UPSTREAM_ERROR', 'loop_returns_get_return: upstream returned non-object response', {
          provider: 'loop_returns',
          status: response.status,
        });
      }

      const nestedReturn = isObject(body.return) ? body.return : undefined;
      const nestedData = isObject(body.data) ? body.data : undefined;
      const nestedDataReturn = nestedData && isObject(nestedData.return) ? nestedData.return : undefined;
      const containers = [body, nestedReturn, nestedData, nestedDataReturn].filter(
        (entry): entry is Record<string, unknown> => entry !== undefined,
      );

      for (const container of containers) {
        const errorDetail =
          extractLoopErrorDetail(container.errors) ??
          extractLoopErrorDetail(container.error);
        if (errorDetail) {
          throw new CommerceMcpError(
            'UPSTREAM_ERROR',
            `loop_returns_get_return: ${errorDetail}`,
            { provider: 'loop_returns', status: response.status },
          );
        }
      }

      if (containers.some(container => container.success === false || container.ok === false)) {
        const detail =
          containers.map(container => nonEmptyStr(container.message)).find(Boolean) ??
          'upstream returned failure envelope';
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `loop_returns_get_return: ${detail}`,
          { provider: 'loop_returns', status: response.status },
        );
      }

      for (const container of containers) {
        for (const field of ['status', 'state'] as const) {
          const val = nonEmptyStr(container[field]);
          if (val !== undefined && LOOP_GET_REFUSED_STATUSES.has(val.toLowerCase())) {
            const detail = containers.map(c => nonEmptyStr(c.message)).find(Boolean);
            throw new CommerceMcpError(
              'UPSTREAM_ERROR',
              `loop_returns_get_return: upstream returned status "${val}"${detail ? ` (${detail})` : ''}`,
              { provider: 'loop_returns', status: response.status },
            );
          }
        }
      }

      const ret = nestedDataReturn ?? nestedReturn ?? nestedData ?? body;
      const returnId = nonEmptyId(ret.id) ?? nonEmptyId(ret.return_id);
      if (!returnId) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          'loop_returns_get_return: upstream response missing return id',
          { provider: 'loop_returns', status: response.status },
        );
      }
      if (returnId !== rawId) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `loop_returns_get_return: upstream returned mismatched return_id "${returnId}" for requested "${rawId}"`,
          { provider: 'loop_returns', status: response.status },
        );
      }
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
      // Loop's documented HTTP 200 response for POST /warehouse/return/{id}/process is
      // bare JSON boolean `true`, acknowledging asynchronous processing request acceptance
      // (not synchronous approval completion).
      if (body === true) {
        return {
          return_id: rawId,
          approved: false,
          approval_requested: true,
          status: 'requested',
        };
      }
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

      const nestedReturn = isObject(body.return) ? body.return : undefined;
      const nestedData = isObject(body.data) ? body.data : undefined;
      const nestedDataReturn = nestedData && isObject(nestedData.return) ? nestedData.return : undefined;
      const containers = [body, nestedReturn, nestedData, nestedDataReturn].filter(
        (entry): entry is Record<string, unknown> => entry !== undefined,
      );

      for (const container of containers) {
        const errorDetail =
          extractLoopErrorDetail(container.errors) ??
          extractLoopErrorDetail(container.error);
        if (errorDetail) {
          throw new CommerceMcpError(
            'UPSTREAM_ERROR',
            `loop_returns_approve_return: ${errorDetail}`,
            { provider: 'loop_returns', status: response.status },
          );
        }
      }

      const hasRefusalFlag = containers.some(
        container =>
          container.success === false ||
          container.ok === false ||
          container.approved === false ||
          container.processed === false,
      );
      if (hasRefusalFlag) {
        const detail =
          containers.map(container => nonEmptyStr(container.message)).find(Boolean) ??
          'upstream refused return approval';
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `loop_returns_approve_return: ${detail}`,
          { provider: 'loop_returns', status: response.status },
        );
      }

      const statusCandidates: string[] = [];
      for (const container of containers) {
        for (const field of ['status', 'state'] as const) {
          const val = nonEmptyStr(container[field]);
          if (val !== undefined) {
            statusCandidates.push(val);
          }
        }
      }
      const refusedStatus = statusCandidates.find(val => LOOP_APPROVE_REFUSED_STATUSES.has(val.toLowerCase()));
      if (refusedStatus) {
        const detail = containers.map(container => nonEmptyStr(container.message)).find(Boolean);
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `loop_returns_approve_return: upstream returned status "${refusedStatus}"${detail ? ` (${detail})` : ''}`,
          { provider: 'loop_returns', status: response.status },
        );
      }

      const explicitReturnId =
        nonEmptyId(nestedDataReturn?.id) ??
        nonEmptyId(nestedReturn?.id) ??
        nonEmptyId(nestedData?.id) ??
        nonEmptyId(body.id) ??
        nonEmptyId(nestedDataReturn?.return_id) ??
        nonEmptyId(nestedReturn?.return_id) ??
        nonEmptyId(nestedData?.return_id) ??
        nonEmptyId(body.return_id);
      if (explicitReturnId && explicitReturnId !== rawId) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `loop_returns_approve_return: upstream returned mismatched return_id "${explicitReturnId}" for requested "${rawId}"`,
          { provider: 'loop_returns', status: response.status },
        );
      }

      const rawStatus =
        nonEmptyStr(nestedDataReturn?.status) ??
        nonEmptyStr(nestedDataReturn?.state) ??
        nonEmptyStr(nestedReturn?.status) ??
        nonEmptyStr(nestedReturn?.state) ??
        nonEmptyStr(nestedData?.status) ??
        nonEmptyStr(nestedData?.state) ??
        nonEmptyStr(body.status) ??
        nonEmptyStr(body.state);
      const normalizedStatus = rawStatus?.toLowerCase();

      const hasCompletedApprovalFlag = containers.some(
        container =>
          container.approved === true ||
          container.processed === true,
      );
      const hasGenericSuccessFlag = containers.some(
        container =>
          container.success === true ||
          container.ok === true,
      );
      const isCompletedStatus =
        normalizedStatus !== undefined && LOOP_APPROVE_COMPLETED_STATUSES.has(normalizedStatus);
      const isAsyncStatus =
        normalizedStatus !== undefined && LOOP_APPROVE_ASYNC_STATUSES.has(normalizedStatus);

      if (!hasCompletedApprovalFlag && !isCompletedStatus && isAsyncStatus) {
        return {
          return_id: explicitReturnId ?? rawId,
          approved: false,
          approval_requested: true,
          status: normalizedStatus,
        };
      }

      const hasCompletedApproval =
        hasCompletedApprovalFlag ||
        isCompletedStatus ||
        (hasGenericSuccessFlag && normalizedStatus === undefined);

      if (!hasCompletedApproval) {
        const detail = rawStatus
          ? `unexpected return status "${rawStatus}"`
          : 'upstream response lacked approval confirmation';
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `loop_returns_approve_return: ${detail}`,
          { provider: 'loop_returns', status: response.status },
        );
      }

      return {
        return_id: explicitReturnId ?? rawId,
        approved: true,
        ...(normalizedStatus ? { status: normalizedStatus } : {}),
      };
    },
  };
}
