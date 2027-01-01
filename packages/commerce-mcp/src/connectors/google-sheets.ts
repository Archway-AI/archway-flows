import { isObject } from '@archwayai/flows-extensions';
import {
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type GoogleSheetsProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

const MAX_PERCENT_DECODE_PASSES = 8;

function encodeSafeA1Range(range: string): string {
  const raw = range.trim();
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new CommerceMcpError(
      'INVALID_ARGUMENTS',
      'Google Sheets range must not be empty or contain control characters',
      { provider: 'google_sheets' },
    );
  }
  let candidate = raw;
  for (let pass = 0; pass <= MAX_PERCENT_DECODE_PASSES; pass += 1) {
    const trimmed = candidate.trim();
    if (
      candidate === '.' ||
      candidate === '..' ||
      trimmed === '.' ||
      trimmed === '..' ||
      candidate.includes('\\') ||
      candidate.includes('?') ||
      candidate.includes('#') ||
      /(?:^|\/)\.\.(?:\/|$)/.test(candidate) ||
      /[\x00-\x1f\x7f]/.test(candidate)
    ) {
      throw new CommerceMcpError(
        'INVALID_ARGUMENTS',
        'Google Sheets range contains forbidden traversal or control characters',
        { provider: 'google_sheets' },
      );
    }
    const decoded = candidate.replace(/%([0-9a-fA-F]{2})/g, (_m, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
    if (decoded === candidate) break;
    if (pass === MAX_PERCENT_DECODE_PASSES) {
      throw new CommerceMcpError(
        'INVALID_ARGUMENTS',
        'Google Sheets range contains excessive percent-encoding',
        { provider: 'google_sheets' },
      );
    }
    candidate = decoded;
  }
  return encodeURIComponent(raw);
}

function parseStartRow(range: string): number {
  const afterBang = range.includes('!') ? range.slice(range.lastIndexOf('!') + 1) : range;
  const firstRef = afterBang.split(':')[0]?.trim() ?? '';
  const match = /^[A-Za-z]+(\d+)$/.exec(firstRef);
  if (!match) return 1;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : 1;
}

export function createGoogleSheetsHandlers(cfg: GoogleSheetsProviderConfig): Record<string, ToolHandler> {
  const headers = (withBody = false): Record<string, string> => ({
    authorization: `Bearer ${cfg.accessToken}`,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async google_sheets_read_range(args, ctx) {
      const spreadsheetId = encodeSafePathSegment('google_sheets', 'spreadsheet_id', args.spreadsheet_id);
      const rawRange = String(args.range).trim();
      const encodedRange = encodeSafeA1Range(rawRange);

      const url = new URL(`${cfg.baseUrl}/v4/spreadsheets/${spreadsheetId}/values/${encodedRange}`);
      url.searchParams.set('majorDimension', 'ROWS');
      assertUrlWithinBase('google_sheets', cfg.baseUrl, url);

      const response = await boundedHttpFetch('google_sheets', url.toString(), { method: 'GET', headers: headers() }, ctx);
      assertUpstreamOk('google_sheets', response, 'google_sheets_read_range');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'google_sheets returned non-JSON body', {
          provider: 'google_sheets',
          status: response.status,
        });
      }

      const returnedRange = typeof response.json.range === 'string' && response.json.range.trim()
        ? response.json.range.trim()
        : rawRange;
      const startRow = parseStartRow(returnedRange);
      const rawValues = Array.isArray(response.json.values) ? response.json.values : [];
      const rows = rawValues.slice(0, 100).map((row, idx) => {
        const cells = Array.isArray(row)
          ? row
              .slice(0, 50)
              .map(cell => (cell === null || cell === undefined ? '' : String(cell).slice(0, 512)))
          : [];
        return {
          row_number: startRow + idx,
          values: cells,
        };
      });
      return { rows };
    },

    async google_sheets_append_row(args, ctx) {
      const spreadsheetId = encodeSafePathSegment('google_sheets', 'spreadsheet_id', args.spreadsheet_id);
      const rawRange = String(args.range).trim();
      const encodedRange = encodeSafeA1Range(rawRange);
      const values = Array.isArray(args.values)
        ? args.values.filter((v): v is string => typeof v === 'string')
        : [];

      const url = new URL(`${cfg.baseUrl}/v4/spreadsheets/${spreadsheetId}/values/${encodedRange}:append`);
      url.searchParams.set('valueInputOption', 'USER_ENTERED');
      url.searchParams.set('insertDataOption', 'INSERT_ROWS');
      assertUrlWithinBase('google_sheets', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'google_sheets',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({
            majorDimension: 'ROWS',
            values: [values],
          }),
        },
        ctx,
      );
      assertUpstreamOk('google_sheets', response, 'google_sheets_append_row');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'google_sheets returned non-JSON body', {
          provider: 'google_sheets',
          status: response.status,
        });
      }
      const updates = isObject(response.json.updates) ? response.json.updates : response.json;
      const updatedRange = typeof updates.updatedRange === 'string' && updates.updatedRange.trim()
        ? updates.updatedRange.trim()
        : rawRange;
      const updatedRows = typeof updates.updatedRows === 'number' && Number.isSafeInteger(updates.updatedRows) && updates.updatedRows >= 0
        ? updates.updatedRows
        : 1;
      return {
        updated_range: updatedRange.slice(0, 128),
        updated_rows: updatedRows,
      };
    },
  };
}
