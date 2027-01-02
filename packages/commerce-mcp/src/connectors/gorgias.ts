import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorInputLength,
  assertOpaqueCursorLength,
  assertUpstreamOk,
  boundedHttpFetch,
} from '../http-client.js';
import { CommerceMcpError, type GorgiasProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

export function createGorgiasHandlers(cfg: GorgiasProviderConfig): Record<string, ToolHandler> {
  const baseUrl = cfg.baseUrl ?? `https://${cfg.domain}.gorgias.com`;
  const basicAuth = `Basic ${Buffer.from(`${cfg.email}:${cfg.apiKey}`).toString('base64')}`;
  const headers = (withBody = false): Record<string, string> => ({
    authorization: basicAuth,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async gorgias_get_ticket(args, ctx) {
      const id = String(args.ticket_id);
      const response = await boundedHttpFetch(
        'gorgias',
        `${baseUrl}/api/tickets/${encodeURIComponent(id)}`,
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('gorgias', response, 'gorgias_get_ticket');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'gorgias returned non-JSON body', {
          provider: 'gorgias',
          status: response.status,
        });
      }
      const customer = isObject(response.json.customer) ? response.json.customer : {};
      return {
        ticket_id: String(response.json.id ?? id),
        subject: String(response.json.subject ?? ''),
        status: String(response.json.status ?? 'open'),
        ...(typeof response.json.priority === 'string' && response.json.priority ? { priority: response.json.priority } : {}),
        ...(typeof customer.email === 'string' && customer.email ? { customer_email: customer.email } : {}),
      };
    },

    async gorgias_list_open_tickets(args, ctx) {
      const qs = new URLSearchParams({ status: 'open' });
      if (typeof args.cursor === 'string' && args.cursor) {
        qs.set('cursor', assertOpaqueCursorInputLength('gorgias', 'cursor', args.cursor)!);
      }
      if (typeof args.limit === 'number' && Number.isInteger(args.limit)) {
        qs.set('limit', String(Math.min(Math.max(args.limit, 1), 100)));
      }
      const response = await boundedHttpFetch(
        'gorgias',
        `${baseUrl}/api/tickets?${qs.toString()}`,
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('gorgias', response, 'gorgias_list_open_tickets');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'gorgias returned non-JSON body', {
          provider: 'gorgias',
          status: response.status,
        });
      }
      const rows = Array.isArray(response.json.data) ? response.json.data : [];
      const tickets = rows.filter(isObject).map(row => ({
        ticket_id: String(row.id ?? ''),
        subject: String(row.subject ?? ''),
        ...(typeof row.priority === 'string' && row.priority ? { priority: row.priority } : {}),
      }));
      const meta = isObject(response.json.meta) ? response.json.meta : {};
      const rawNextCursor = typeof meta.next_cursor === 'string' && meta.next_cursor ? meta.next_cursor : undefined;
      const nextCursor = assertOpaqueCursorLength('gorgias', 'next_cursor', rawNextCursor, response.status);
      return { tickets, ...(nextCursor ? { next_cursor: nextCursor } : {}) };
    },

    async gorgias_add_internal_note(args, ctx) {
      const ticketId = String(args.ticket_id);
      const bodyText = String(args.body);
      const response = await boundedHttpFetch(
        'gorgias',
        `${baseUrl}/api/tickets/${encodeURIComponent(ticketId)}/messages`,
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({
            channel: 'internal-note',
            via: 'api',
            public: false,
            body_text: bodyText,
            source: { type: 'internal-note' },
          }),
        },
        ctx,
      );
      assertUpstreamOk('gorgias', response, 'gorgias_add_internal_note');
      const msg = isObject(response.json) ? response.json : {};
      return {
        message_id: String(msg.id ?? 'note_created'),
        ticket_id: ticketId,
      };
    },

    async gorgias_create_ticket(args, ctx) {
      const customerEmail = String(args.customer_email);
      const subject = String(args.subject);
      const bodyText = String(args.body);
      const channel = typeof args.channel === 'string' && args.channel ? args.channel : 'api';
      const priority = typeof args.priority === 'string' && args.priority ? args.priority : undefined;
      const response = await boundedHttpFetch(
        'gorgias',
        `${baseUrl}/api/tickets`,
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({
            channel,
            via: 'api',
            subject,
            ...(priority ? { priority } : {}),
            customer: { email: customerEmail },
            messages: [
              {
                channel,
                via: 'api',
                from_agent: false,
                sender: { email: customerEmail },
                body_text: bodyText,
                source: { from: { address: customerEmail } },
              },
            ],
          }),
        },
        ctx,
      );
      assertUpstreamOk('gorgias', response, 'gorgias_create_ticket');
      const ticket = isObject(response.json) ? response.json : undefined;
      const rawId = ticket?.id;
      const ticketId =
        typeof rawId === 'string'
          ? rawId.trim()
          : typeof rawId === 'number' && Number.isFinite(rawId)
            ? String(rawId)
            : '';
      if (!ticketId) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          'gorgias_create_ticket: upstream response missing ticket id',
          { provider: 'gorgias', status: response.status },
        );
      }
      return {
        ticket_id: ticketId,
        subject: String(ticket?.subject ?? subject),
        status: String(ticket?.status ?? 'open'),
      };
    },
  };
}
