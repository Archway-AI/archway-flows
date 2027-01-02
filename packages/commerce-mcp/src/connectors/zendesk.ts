import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorInputLength,
  assertOpaqueCursorLength,
  assertUpstreamOk,
  boundedHttpFetch,
} from '../http-client.js';
import { CommerceMcpError, type ZendeskProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

export function createZendeskHandlers(cfg: ZendeskProviderConfig): Record<string, ToolHandler> {
  const baseUrl = cfg.baseUrl ?? `https://${cfg.subdomain}.zendesk.com`;
  const basicAuth = `Basic ${Buffer.from(`${cfg.email}/token:${cfg.apiToken}`).toString('base64')}`;
  const headers = (withBody = false): Record<string, string> => ({
    authorization: basicAuth,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async zendesk_list_tickets(args, ctx) {
      const qs = new URLSearchParams();
      if (typeof args.cursor === 'string' && args.cursor) {
        qs.set('page[after]', assertOpaqueCursorInputLength('zendesk', 'cursor', args.cursor)!);
      }
      if (typeof args.limit === 'number' && Number.isInteger(args.limit)) {
        qs.set('page[size]', String(Math.min(Math.max(args.limit, 1), 100)));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      const response = await boundedHttpFetch(
        'zendesk',
        `${baseUrl}/api/v2/tickets.json${suffix}`,
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('zendesk', response, 'zendesk_list_tickets');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'zendesk returned non-JSON body', {
          provider: 'zendesk',
          status: response.status,
        });
      }
      const rows = Array.isArray(response.json.tickets) ? response.json.tickets : [];
      const tickets = rows.filter(isObject).map(row => ({
        ticket_id: String(row.id ?? ''),
        subject: String(row.subject ?? ''),
        status: String(row.status ?? 'open'),
        ...(typeof row.priority === 'string' && row.priority ? { priority: row.priority } : {}),
      }));
      const meta = isObject(response.json.meta) ? response.json.meta : {};
      const rawNextCursor = meta.has_more === true && typeof meta.after_cursor === 'string' && meta.after_cursor
        ? meta.after_cursor
        : undefined;
      const nextCursor = assertOpaqueCursorLength('zendesk', 'next_cursor', rawNextCursor, response.status);
      return { tickets, ...(nextCursor ? { next_cursor: nextCursor } : {}) };
    },

    async zendesk_get_ticket(args, ctx) {
      const id = String(args.ticket_id);
      const response = await boundedHttpFetch(
        'zendesk',
        `${baseUrl}/api/v2/tickets/${encodeURIComponent(id)}.json`,
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('zendesk', response, 'zendesk_get_ticket');
      if (!isObject(response.json) || !isObject(response.json.ticket)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'Zendesk ticket not found', {
          provider: 'zendesk',
          status: response.status,
        });
      }
      const ticket = response.json.ticket;
      return {
        ticket_id: String(ticket.id ?? id),
        subject: String(ticket.subject ?? ''),
        status: String(ticket.status ?? 'open'),
        ...(typeof ticket.priority === 'string' && ticket.priority ? { priority: ticket.priority } : {}),
      };
    },

    async zendesk_update_ticket_tags(args, ctx) {
      const id = String(args.ticket_id);
      const tags = Array.isArray(args.tags) ? args.tags.filter((v): v is string => typeof v === 'string') : [];
      const response = await boundedHttpFetch(
        'zendesk',
        `${baseUrl}/api/v2/tickets/${encodeURIComponent(id)}/tags.json`,
        { method: 'PUT', headers: headers(true), body: JSON.stringify({ tags }) },
        ctx,
      );
      assertUpstreamOk('zendesk', response, 'zendesk_update_ticket_tags');
      const returned = isObject(response.json) && Array.isArray(response.json.tags)
        ? response.json.tags.filter((v): v is string => typeof v === 'string')
        : tags;
      return { ticket_id: id, tags: returned };
    },

    async zendesk_create_ticket(args, ctx) {
      const subject = String(args.subject);
      const comment = String(args.comment);
      const ticketPayload: Record<string, unknown> = {
        subject,
        comment: { body: comment },
      };
      if (typeof args.requester_email === 'string' && args.requester_email) {
        ticketPayload.requester = { email: args.requester_email };
      }
      if (typeof args.priority === 'string' && args.priority) ticketPayload.priority = args.priority;
      if (Array.isArray(args.tags)) {
        ticketPayload.tags = args.tags.filter((v): v is string => typeof v === 'string');
      }
      const response = await boundedHttpFetch(
        'zendesk',
        `${baseUrl}/api/v2/tickets.json`,
        { method: 'POST', headers: headers(true), body: JSON.stringify({ ticket: ticketPayload }) },
        ctx,
      );
      assertUpstreamOk('zendesk', response, 'zendesk_create_ticket');
      const ticket = isObject(response.json) && isObject(response.json.ticket) ? response.json.ticket : {};
      return {
        ticket_id: String(ticket.id ?? 'ticket_new'),
        subject: String(ticket.subject ?? subject),
        status: String(ticket.status ?? 'new'),
      };
    },

    async zendesk_add_ticket_tag(args, ctx) {
      const id = String(args.ticket_id);
      const tag = String(args.tag);
      const response = await boundedHttpFetch(
        'zendesk',
        `${baseUrl}/api/v2/tickets/${encodeURIComponent(id)}/tags.json`,
        { method: 'PUT', headers: headers(true), body: JSON.stringify({ tags: [tag] }) },
        ctx,
      );
      assertUpstreamOk('zendesk', response, 'zendesk_add_ticket_tag');
      return { ticket_id: id, tag, applied: true };
    },
  };
}
