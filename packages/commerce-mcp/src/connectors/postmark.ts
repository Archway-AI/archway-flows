import { isObject } from '@archwayai/flows-extensions';
import {
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type PostmarkProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function nonNegInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  return undefined;
}

export function createPostmarkHandlers(cfg: PostmarkProviderConfig): Record<string, ToolHandler> {
  const headers = (withBody = false): Record<string, string> => ({
    'x-postmark-server-token': cfg.serverToken,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async postmark_send_email(args, ctx) {
      const to = String(args.to).trim();
      const from = String(args.from).trim();
      const subject = String(args.subject);
      const textBody = String(args.text_body);

      const url = new URL(`${cfg.baseUrl}/email`);
      assertUrlWithinBase('postmark', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'postmark',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({
            From: from,
            To: to,
            Subject: subject,
            TextBody: textBody,
          }),
        },
        ctx,
      );
      assertUpstreamOk('postmark', response, 'postmark_send_email');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'postmark returned non-JSON body', {
          provider: 'postmark',
          status: response.status,
        });
      }
      const messageId = nonEmptyStr(response.json.MessageID) ?? nonEmptyStr(response.json.message_id);
      if (!messageId) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'postmark send email returned no MessageID', {
          provider: 'postmark',
          status: response.status,
        });
      }
      const errorCode = nonNegInt(response.json.ErrorCode) ?? nonNegInt(response.json.error_code) ?? 0;
      return {
        message_id: messageId.slice(0, 128),
        error_code: errorCode,
      };
    },

    async postmark_get_bounce_stats(args, ctx) {
      const streamId = String(args.stream_id).trim();
      // Validate stream_id strictly against control chars/path traversal
      encodeSafePathSegment('postmark', 'stream_id', streamId);

      const url = new URL(`${cfg.baseUrl}/deliverystats`);
      url.searchParams.set('messagestream', streamId);
      assertUrlWithinBase('postmark', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'postmark',
        url.toString(),
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('postmark', response, 'postmark_get_bounce_stats');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'postmark deliverystats returned non-JSON body', {
          provider: 'postmark',
          status: response.status,
        });
      }

      let hardBounces = nonNegInt(response.json.HardBounces) ?? nonNegInt(response.json.hard_bounces) ?? 0;
      let softBounces = nonNegInt(response.json.SoftBounces) ?? nonNegInt(response.json.soft_bounces) ?? 0;

      if (Array.isArray(response.json.Bounces)) {
        hardBounces = 0;
        softBounces = 0;
        for (const item of response.json.Bounces) {
          if (!isObject(item)) continue;
          const count = nonNegInt(item.Count) ?? nonNegInt(item.count) ?? 0;
          const typeStr = String(item.Type ?? item.Name ?? '').toLowerCase();
          if (typeStr.includes('hard')) {
            hardBounces += count;
          } else if (typeStr.includes('soft') || typeStr.includes('transient') || typeStr.includes('dns') || typeStr.includes('full')) {
            softBounces += count;
          }
        }
      }

      return {
        stream_id: streamId,
        hard_bounces: hardBounces,
        soft_bounces: softBounces,
      };
    },
  };
}
