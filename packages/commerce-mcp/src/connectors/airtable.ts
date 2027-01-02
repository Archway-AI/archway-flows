import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorInputLength,
  assertOpaqueCursorLength,
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type AirtableProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function createAirtableHandlers(cfg: AirtableProviderConfig): Record<string, ToolHandler> {
  const headers = (withBody = false): Record<string, string> => ({
    authorization: `Bearer ${cfg.apiKey}`,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async airtable_list_records(args, ctx) {
      const baseId = encodeSafePathSegment('airtable', 'base_id', args.base_id);
      const tableName = encodeSafePathSegment('airtable', 'table_name', args.table_name);
      const url = new URL(`${cfg.baseUrl}/v0/${baseId}/${tableName}`);
      if (typeof args.offset === 'string' && args.offset.trim().length > 0) {
        url.searchParams.set('offset', assertOpaqueCursorInputLength('airtable', 'offset', args.offset)!);
      }
      assertUrlWithinBase('airtable', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'airtable',
        url.toString(),
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('airtable', response, 'airtable_list_records');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'airtable list records returned non-JSON body', {
          provider: 'airtable',
          status: response.status,
        });
      }

      const rawRecords = Array.isArray(response.json.records) ? response.json.records : [];
      const records = rawRecords
        .filter(isObject)
        .map(rec => {
          const recordId = nonEmptyStr(rec.id);
          if (!recordId) return null;
          const fields = isObject(rec.fields) ? rec.fields : {};
          const title =
            nonEmptyStr(fields.title) ??
            nonEmptyStr(fields.Title) ??
            nonEmptyStr(fields.Name) ??
            nonEmptyStr(fields.name);
          return {
            record_id: recordId.slice(0, 64),
            ...(title ? { title: title.slice(0, 256) } : {}),
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .slice(0, 100);

      const rawNextOffset =
        typeof response.json.offset === 'string' && response.json.offset.trim().length > 0
          ? response.json.offset
          : undefined;
      const nextOffset = assertOpaqueCursorLength('airtable', 'next_offset', rawNextOffset, response.status);
      return {
        records,
        ...(nextOffset ? { next_offset: nextOffset } : {}),
      };
    },

    async airtable_create_record(args, ctx) {
      const baseId = encodeSafePathSegment('airtable', 'base_id', args.base_id);
      const tableName = encodeSafePathSegment('airtable', 'table_name', args.table_name);
      const title = String(args.title).trim();
      const status = nonEmptyStr(args.status);

      const url = new URL(`${cfg.baseUrl}/v0/${baseId}/${tableName}`);
      assertUrlWithinBase('airtable', cfg.baseUrl, url);

      const fields: Record<string, string> = { Name: title };
      if (status) fields.Status = status;

      const response = await boundedHttpFetch(
        'airtable',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({ fields }),
        },
        ctx,
      );
      assertUpstreamOk('airtable', response, 'airtable_create_record');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'airtable create record returned non-JSON body', {
          provider: 'airtable',
          status: response.status,
        });
      }
      const firstRecord = Array.isArray(response.json.records) && isObject(response.json.records[0])
        ? response.json.records[0]
        : response.json;
      const recordId = nonEmptyStr(firstRecord.id);
      if (!recordId) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'airtable create record response missing id', {
          provider: 'airtable',
          status: response.status,
        });
      }
      return {
        record_id: recordId.slice(0, 64),
        created: true,
      };
    },
  };
}
