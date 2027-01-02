import { isObject } from '@archwayai/flows-extensions';
import {
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type IntercomProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const ALLOWED_REPLY_TYPES: Readonly<Record<string, 'comment' | 'note'>> = {
  comment: 'comment',
  reply: 'comment',
  note: 'note',
};

export function createIntercomHandlers(cfg: IntercomProviderConfig): Record<string, ToolHandler> {
  const headers = (withBody = false): Record<string, string> => ({
    authorization: `Bearer ${cfg.accessToken}`,
    'intercom-version': cfg.apiVersion,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async intercom_get_conversation(args, ctx) {
      const rawId = String(args.conversation_id).trim();
      const encodedId = encodeSafePathSegment('intercom', 'conversation_id', rawId);
      const url = new URL(`${cfg.baseUrl}/conversations/${encodedId}`);
      assertUrlWithinBase('intercom', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'intercom',
        url.toString(),
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('intercom', response, 'intercom_get_conversation');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'intercom get conversation returned non-JSON body', {
          provider: 'intercom',
          status: response.status,
        });
      }
      const conversationId = nonEmptyStr(response.json.id) ?? (typeof response.json.id === 'number' ? String(response.json.id) : rawId);
      const state = nonEmptyStr(response.json.state) ?? 'open';
      const priority = nonEmptyStr(response.json.priority);
      return {
        conversation_id: conversationId.slice(0, 64),
        state: state.slice(0, 32),
        ...(priority ? { priority: priority.slice(0, 32) } : {}),
      };
    },

    async intercom_reply_conversation(args, ctx) {
      const adminId = nonEmptyStr(cfg.adminId);
      if (!adminId) {
        throw new CommerceMcpError(
          'PROVIDER_UNCONFIGURED',
          'INTERCOM_ADMIN_ID is required for intercom_reply_conversation',
          { provider: 'intercom', status: 503 },
        );
      }

      const rawId = String(args.conversation_id).trim();
      const encodedId = encodeSafePathSegment('intercom', 'conversation_id', rawId);
      const body = String(args.body);
      const rawType = nonEmptyStr(args.message_type)?.toLowerCase() ?? 'comment';
      const messageType = ALLOWED_REPLY_TYPES[rawType];
      if (!messageType) {
        throw new CommerceMcpError(
          'INVALID_ARGUMENTS',
          `intercom message_type "${rawType}" must be "comment", "note", or "reply"`,
          { provider: 'intercom' },
        );
      }

      const url = new URL(`${cfg.baseUrl}/conversations/${encodedId}/reply`);
      assertUrlWithinBase('intercom', cfg.baseUrl, url);

      const payload: Record<string, unknown> = {
        message_type: messageType,
        type: 'admin',
        body,
        admin_id: adminId,
      };

      const response = await boundedHttpFetch(
        'intercom',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify(payload),
        },
        ctx,
      );
      assertUpstreamOk('intercom', response, 'intercom_reply_conversation');
      const returnedId = isObject(response.json)
        ? (nonEmptyStr(response.json.id) ?? (typeof response.json.id === 'number' ? String(response.json.id) : rawId))
        : rawId;
      return {
        conversation_id: returnedId.slice(0, 64),
        delivered: true,
      };
    },
  };
}
