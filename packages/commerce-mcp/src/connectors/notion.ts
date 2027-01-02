import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorInputLength,
  assertOpaqueCursorLength,
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type NotionProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractNotionPageTitle(page: Record<string, unknown>, fallbackId: string): string {
  if (isObject(page.properties)) {
    for (const prop of Object.values(page.properties)) {
      if (!isObject(prop) || prop.type !== 'title' || !Array.isArray(prop.title)) continue;
      const text = prop.title
        .filter(isObject)
        .map(part => {
          if (typeof part.plain_text === 'string') return part.plain_text;
          if (isObject(part.text) && typeof part.text.content === 'string') return part.text.content;
          return '';
        })
        .join('')
        .trim();
      if (text) return text.slice(0, 256);
    }
  }
  const directTitle = nonEmptyStr(page.title);
  if (directTitle) return directTitle.slice(0, 256);
  return `Untitled (${fallbackId})`.slice(0, 256);
}

export function createNotionHandlers(cfg: NotionProviderConfig): Record<string, ToolHandler> {
  const headers = (withBody = false): Record<string, string> => ({
    authorization: `Bearer ${cfg.apiKey}`,
    'notion-version': cfg.notionVersion,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async notion_query_database(args, ctx) {
      const encodedDbId = encodeSafePathSegment('notion', 'database_id', args.database_id);
      const startCursor =
        typeof args.start_cursor === 'string' && args.start_cursor.trim().length > 0
          ? assertOpaqueCursorInputLength('notion', 'start_cursor', args.start_cursor)
          : undefined;
      const url = new URL(`${cfg.baseUrl}/v1/databases/${encodedDbId}/query`);
      assertUrlWithinBase('notion', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'notion',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({
            page_size: 100,
            ...(startCursor ? { start_cursor: startCursor } : {}),
          }),
          // Notion database query is a read-only POST endpoint.
          retry: { safeToRetry: true },
        },
        ctx,
      );
      assertUpstreamOk('notion', response, 'notion_query_database');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'notion query database returned non-JSON body', {
          provider: 'notion',
          status: response.status,
        });
      }

      const rawResults = Array.isArray(response.json.results) ? response.json.results : [];
      const pages = rawResults
        .filter(isObject)
        .map(page => {
          const pageId = nonEmptyStr(page.id);
          if (!pageId) return null;
          return {
            page_id: pageId.slice(0, 64),
            title: extractNotionPageTitle(page, pageId),
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .slice(0, 100);

      const rawNextCursor =
        response.json.has_more === true &&
        typeof response.json.next_cursor === 'string' &&
        response.json.next_cursor.trim().length > 0
          ? response.json.next_cursor
          : undefined;
      const nextCursor = assertOpaqueCursorLength('notion', 'next_cursor', rawNextCursor, response.status);
      return {
        pages,
        ...(nextCursor ? { next_cursor: nextCursor } : {}),
      };
    },

    async notion_create_page(args, ctx) {
      const rawDbId = String(args.database_id).trim();
      encodeSafePathSegment('notion', 'database_id', rawDbId);
      const title = String(args.title).trim();
      const summary = nonEmptyStr(args.summary);

      const url = new URL(`${cfg.baseUrl}/v1/pages`);
      assertUrlWithinBase('notion', cfg.baseUrl, url);

      const payload: Record<string, unknown> = {
        parent: { database_id: rawDbId },
        properties: {
          Name: {
            title: [{ text: { content: title } }],
          },
        },
        ...(summary
          ? {
              children: [
                {
                  object: 'block',
                  type: 'paragraph',
                  paragraph: {
                    rich_text: [{ type: 'text', text: { content: summary } }],
                  },
                },
              ],
            }
          : {}),
      };

      const response = await boundedHttpFetch(
        'notion',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify(payload),
        },
        ctx,
      );
      assertUpstreamOk('notion', response, 'notion_create_page');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'notion create page returned non-JSON body', {
          provider: 'notion',
          status: response.status,
        });
      }
      const pageId = nonEmptyStr(response.json.id);
      const pageUrl = nonEmptyStr(response.json.url);
      if (!pageId || !pageUrl) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'notion create page response missing id or url', {
          provider: 'notion',
          status: response.status,
        });
      }
      return {
        page_id: pageId.slice(0, 64),
        url: pageUrl.slice(0, 512),
      };
    },
  };
}
