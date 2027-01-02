import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorInputLength,
  assertOpaqueCursorLength,
  assertUpstreamOk,
  boundedHttpFetch,
} from '../http-client.js';
import { CommerceMcpError, type SlackProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

const MAX_DEDUPE_ENTRIES = 2_000;
const DEDUPE_TTL_MS = 3_600_000;

export function createSlackHandlers(cfg: SlackProviderConfig): Record<string, ToolHandler> {
  const dedupeCache = new Map<string, { readonly expiresAt: number; readonly result: Record<string, unknown> }>();
  const inFlightByKey = new Map<string, Promise<Record<string, unknown>>>();

  const pruneDedupe = (now: number): void => {
    for (const [key, entry] of dedupeCache) {
      if (entry.expiresAt <= now) dedupeCache.delete(key);
    }
    while (dedupeCache.size >= MAX_DEDUPE_ENTRIES) {
      const oldest = dedupeCache.keys().next().value;
      if (oldest === undefined) break;
      dedupeCache.delete(oldest);
    }
  };

  return {
    async slack_post_message(args, ctx) {
      const dedupeKey = ctx.idempotencyKey
        ? `${ctx.orgId}\0${ctx.profileSlug}\0${ctx.idempotencyKey}`
        : undefined;
      if (dedupeKey) {
        const now = Date.now();
        const cached = dedupeCache.get(dedupeKey);
        if (cached && cached.expiresAt > now) {
          return structuredClone(cached.result);
        }
        const inFlight = inFlightByKey.get(dedupeKey);
        if (inFlight) {
          return structuredClone(await inFlight);
        }
      }

      const executePost = async (): Promise<Record<string, unknown>> => {
        const payload: Record<string, unknown> = {
          channel: String(args.channel),
          text: String(args.text),
        };
        if (typeof args.thread_ts === 'string' && args.thread_ts) {
          payload.thread_ts = args.thread_ts;
        }

        const response = await boundedHttpFetch(
          'slack',
          `${cfg.baseUrl}/chat.postMessage`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${cfg.botToken}`,
              'content-type': 'application/json; charset=utf-8',
              accept: 'application/json',
            },
            body: JSON.stringify(payload),
          },
          ctx,
        );
        assertUpstreamOk('slack', response, 'slack_post_message');
        if (!isObject(response.json) || response.json.ok !== true) {
          const errCode = isObject(response.json) && typeof response.json.error === 'string' ? response.json.error : 'slack_api_error';
          throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', `slack chat.postMessage rejected: ${errCode}`, {
            provider: 'slack',
            status: response.status,
          });
        }
        const result: Record<string, unknown> = {
          channel: String(response.json.channel ?? args.channel),
          ts: String(response.json.ts ?? ''),
          ok: true,
        };
        if (dedupeKey) {
          const completedAt = Date.now();
          pruneDedupe(completedAt);
          dedupeCache.set(dedupeKey, { expiresAt: completedAt + DEDUPE_TTL_MS, result: structuredClone(result) });
        }
        return result;
      };

      if (!dedupeKey) {
        return executePost();
      }

      const promise = executePost();
      inFlightByKey.set(dedupeKey, promise);
      try {
        return structuredClone(await promise);
      } finally {
        if (inFlightByKey.get(dedupeKey) === promise) {
          inFlightByKey.delete(dedupeKey);
        }
      }
    },

    async slack_list_channel_messages(args, ctx) {
      const qs = new URLSearchParams({ channel: String(args.channel) });
      if (typeof args.cursor === 'string' && args.cursor) {
        qs.set('cursor', assertOpaqueCursorInputLength('slack', 'cursor', args.cursor)!);
      }
      if (typeof args.limit === 'number' && Number.isInteger(args.limit)) {
        qs.set('limit', String(Math.min(Math.max(args.limit, 1), 200)));
      }
      const response = await boundedHttpFetch(
        'slack',
        `${cfg.baseUrl}/conversations.history?${qs.toString()}`,
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${cfg.botToken}`,
            accept: 'application/json',
          },
        },
        ctx,
      );
      assertUpstreamOk('slack', response, 'slack_list_channel_messages');
      if (!isObject(response.json) || response.json.ok !== true) {
        const errCode = isObject(response.json) && typeof response.json.error === 'string' ? response.json.error : 'slack_api_error';
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', `slack conversations.history rejected: ${errCode}`, {
          provider: 'slack',
          status: response.status,
        });
      }
      const rawMessages = Array.isArray(response.json.messages) ? response.json.messages : [];
      const messages = rawMessages
        .filter(isObject)
        .map(msg => ({
          ts: String(msg.ts ?? ''),
          ...(typeof msg.user === 'string' && msg.user ? { user_id: msg.user } : {}),
          text: String(msg.text ?? ''),
        }));
      const metadata = isObject(response.json.response_metadata) ? response.json.response_metadata : {};
      const rawNextCursor = typeof metadata.next_cursor === 'string' && metadata.next_cursor
        ? metadata.next_cursor
        : undefined;
      const nextCursor = assertOpaqueCursorLength('slack', 'next_cursor', rawNextCursor, response.status);
      return { messages, ...(nextCursor ? { next_cursor: nextCursor } : {}) };
    },
  };
}
