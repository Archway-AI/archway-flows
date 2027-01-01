import { isObject } from '@archwayai/flows-extensions';
import { assertUpstreamOk, boundedHttpFetch } from '../http-client.js';
import { CommerceMcpError, type ResendProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

export function createResendHandlers(cfg: ResendProviderConfig): Record<string, ToolHandler> {
  return {
    async resend_send_email(args, ctx) {
      const response = await boundedHttpFetch(
        'resend',
        `${cfg.baseUrl}/emails`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${cfg.apiKey}`,
            'content-type': 'application/json',
            accept: 'application/json',
            ...(ctx.idempotencyKey ? { 'idempotency-key': ctx.idempotencyKey } : {}),
          },
          body: JSON.stringify({
            from: String(args.from),
            to: [String(args.to)],
            subject: String(args.subject),
            text: String(args.text),
          }),
        },
        ctx,
      );
      assertUpstreamOk('resend', response, 'resend_send_email');
      if (!isObject(response.json) || typeof response.json.id !== 'string') {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'resend returned invalid response', {
          provider: 'resend',
          status: response.status,
        });
      }
      return { email_id: response.json.id, queued: true };
    },

    async resend_get_email_status(args, ctx) {
      const emailId = String(args.email_id);
      const response = await boundedHttpFetch(
        'resend',
        `${cfg.baseUrl}/emails/${encodeURIComponent(emailId)}`,
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${cfg.apiKey}`,
            accept: 'application/json',
          },
        },
        ctx,
      );
      assertUpstreamOk('resend', response, 'resend_get_email_status');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'resend returned non-JSON body', {
          provider: 'resend',
          status: response.status,
        });
      }
      return {
        email_id: String(response.json.id ?? emailId),
        status: String(response.json.last_event ?? response.json.status ?? 'queued'),
      };
    },
  };
}
