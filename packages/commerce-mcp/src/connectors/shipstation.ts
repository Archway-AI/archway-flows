import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorInputLength,
  assertOpaqueCursorLength,
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type ShipStationProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

const MAX_SHIPSTATION_PAGE = 1_000_000;
const MAX_SHIPSTATION_PAGE_BIGINT = BigInt(MAX_SHIPSTATION_PAGE);
const CANONICAL_POSITIVE_INT_RE = /^[1-9]\d*$/;

function parseShipStationPageCursor(
  raw: string,
  errorCode: 'INVALID_ARGUMENTS' | 'UPSTREAM_ERROR',
  status?: number,
): number {
  if (!CANONICAL_POSITIVE_INT_RE.test(raw) || raw.length > 16) {
    throw new CommerceMcpError(
      errorCode,
      `shipstation cursor must be a canonical positive integer page number between 1 and ${MAX_SHIPSTATION_PAGE}`,
      { provider: 'shipstation', ...(status !== undefined ? { status } : {}) },
    );
  }
  const big = BigInt(raw);
  if (big < 1n || big > MAX_SHIPSTATION_PAGE_BIGINT) {
    throw new CommerceMcpError(
      errorCode,
      `shipstation cursor must be a canonical positive integer page number between 1 and ${MAX_SHIPSTATION_PAGE}`,
      { provider: 'shipstation', ...(status !== undefined ? { status } : {}) },
    );
  }
  const page = Number(big);
  if (!Number.isSafeInteger(page) || page < 1 || page > MAX_SHIPSTATION_PAGE) {
    throw new CommerceMcpError(
      errorCode,
      `shipstation cursor must be a canonical positive integer page number between 1 and ${MAX_SHIPSTATION_PAGE}`,
      { provider: 'shipstation', ...(status !== undefined ? { status } : {}) },
    );
  }
  return page;
}

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function computeAgeHours(row: Record<string, unknown>, nowMs: number): number {
  if (typeof row.age_hours === 'number' && Number.isSafeInteger(row.age_hours) && row.age_hours >= 0) {
    return row.age_hours;
  }
  const dateRaw = nonEmptyStr(row.orderDate) ?? nonEmptyStr(row.createDate) ?? nonEmptyStr(row.createdAt);
  if (!dateRaw) return 0;
  const parsed = Date.parse(dateRaw);
  if (!Number.isFinite(parsed) || parsed > nowMs) return 0;
  return Math.floor((nowMs - parsed) / 3_600_000);
}

export function createShipStationHandlers(cfg: ShipStationProviderConfig): Record<string, ToolHandler> {
  const basicAuth = `Basic ${Buffer.from(`${cfg.apiKey}:${cfg.apiSecret}`).toString('base64')}`;
  const headers = (): Record<string, string> => ({
    authorization: basicAuth,
    accept: 'application/json',
  });

  return {
    async shipstation_get_shipment(args, ctx) {
      const rawId = String(args.shipment_id).trim();
      encodeSafePathSegment('shipstation', 'shipment_id', rawId);

      const url = new URL(`${cfg.baseUrl}/shipments`);
      url.searchParams.set('shipmentId', rawId);
      assertUrlWithinBase('shipstation', cfg.baseUrl, url);

      const response = await boundedHttpFetch('shipstation', url.toString(), { method: 'GET', headers: headers() }, ctx);
      assertUpstreamOk('shipstation', response, 'shipstation_get_shipment');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'shipstation returned non-JSON body', {
          provider: 'shipstation',
          status: response.status,
        });
      }

      const shipment = Array.isArray(response.json.shipments)
        ? response.json.shipments.find(isObject)
        : response.json;
      if (!shipment || !isObject(shipment)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'ShipStation shipment not found', {
          provider: 'shipstation',
          status: 404,
        });
      }

      const shipmentId = shipment.shipmentId !== undefined && shipment.shipmentId !== null
        ? String(shipment.shipmentId)
        : nonEmptyStr(shipment.shipment_id) ?? rawId;
      const orderNumber = nonEmptyStr(shipment.orderNumber)
        ?? nonEmptyStr(shipment.order_number)
        ?? (shipment.orderId !== undefined && shipment.orderId !== null ? String(shipment.orderId) : rawId);
      const carrier = nonEmptyStr(shipment.carrierCode) ?? nonEmptyStr(shipment.carrier);
      const status = nonEmptyStr(shipment.status)
        ?? (shipment.voided === true ? 'voided' : nonEmptyStr(shipment.shipDate) ? 'shipped' : 'awaiting_shipment');

      return {
        shipment_id: shipmentId,
        order_number: orderNumber,
        ...(carrier ? { carrier } : {}),
        status,
      };
    },

    async shipstation_list_awaiting_shipments(args, ctx) {
      let page = 1;
      if (args.cursor !== undefined) {
        if (typeof args.cursor !== 'string') {
          throw new CommerceMcpError(
            'INVALID_ARGUMENTS',
            `shipstation cursor must be a canonical positive integer page number between 1 and ${MAX_SHIPSTATION_PAGE}`,
            { provider: 'shipstation' },
          );
        }
        assertOpaqueCursorInputLength('shipstation', 'cursor', args.cursor);
        page = parseShipStationPageCursor(args.cursor, 'INVALID_ARGUMENTS');
      }
      const pageSize = typeof args.limit === 'number' && Number.isInteger(args.limit)
        ? Math.min(Math.max(args.limit, 1), 100)
        : 50;

      const url = new URL(`${cfg.baseUrl}/orders`);
      url.searchParams.set('orderStatus', 'awaiting_shipment');
      url.searchParams.set('page', String(page));
      url.searchParams.set('pageSize', String(pageSize));
      assertUrlWithinBase('shipstation', cfg.baseUrl, url);

      const response = await boundedHttpFetch('shipstation', url.toString(), { method: 'GET', headers: headers() }, ctx);
      assertUpstreamOk('shipstation', response, 'shipstation_list_awaiting_shipments');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'shipstation returned non-JSON body', {
          provider: 'shipstation',
          status: response.status,
        });
      }

      const nowMs = Date.now();
      const rawOrders = Array.isArray(response.json.orders)
        ? response.json.orders
        : Array.isArray(response.json.shipments)
          ? response.json.shipments
          : [];
      const shipments = rawOrders
        .filter(isObject)
        .map(row => {
          const idRaw = row.shipmentId ?? row.shipment_id ?? row.orderId ?? row.order_id;
          const shipmentId = idRaw !== undefined && idRaw !== null ? String(idRaw).trim() : '';
          const orderNumber = nonEmptyStr(row.orderNumber) ?? nonEmptyStr(row.order_number) ?? shipmentId;
          if (!shipmentId || !orderNumber) return null;
          const advanced = isObject(row.advancedOptions) ? row.advancedOptions : {};
          const warehouse = nonEmptyStr(row.warehouse)
            ?? (advanced.warehouseId !== undefined && advanced.warehouseId !== null && String(advanced.warehouseId).trim()
              ? String(advanced.warehouseId).trim()
              : undefined);
          return {
            shipment_id: shipmentId,
            order_number: orderNumber,
            age_hours: computeAgeHours(row, nowMs),
            ...(warehouse ? { warehouse } : {}),
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .slice(0, 100);

      const hasRows = rawOrders.length > 0 || shipments.length > 0;
      const rawPage = response.json.page;
      const rawPages = response.json.pages;
      let totalPages: number;
      if (rawPages !== undefined) {
        if (typeof rawPages !== 'number' || !Number.isSafeInteger(rawPages) || rawPages < 0) {
          throw new CommerceMcpError(
            'UPSTREAM_ERROR',
            'shipstation response pages must be a non-negative integer',
            { provider: 'shipstation', status: response.status },
          );
        }
        totalPages = rawPages;
      } else if (hasRows || page > 1) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `shipstation response omitted pages for requested page ${page}`,
          { provider: 'shipstation', status: response.status },
        );
      } else {
        totalPages = 0;
      }

      if ((hasRows || page > 1) && totalPages < page) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `shipstation response pages (${totalPages}) is smaller than requested page ${page}`,
          { provider: 'shipstation', status: response.status },
        );
      }

      let currentPage: number;
      if (rawPage !== undefined) {
        if (
          typeof rawPage !== 'number' ||
          !Number.isSafeInteger(rawPage) ||
          rawPage < 1 ||
          rawPage > MAX_SHIPSTATION_PAGE ||
          rawPage !== page
        ) {
          throw new CommerceMcpError(
            'UPSTREAM_ERROR',
            `shipstation response page (${String(rawPage)}) did not match requested page ${page}`,
            { provider: 'shipstation', status: response.status },
          );
        }
        currentPage = rawPage;
      } else if (page > 1 || totalPages > 1) {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          `shipstation response omitted page for requested page ${page}`,
          { provider: 'shipstation', status: response.status },
        );
      } else {
        currentPage = page;
      }

      const rawNextCursor = currentPage < totalPages
        ? String(parseShipStationPageCursor(String(currentPage + 1), 'UPSTREAM_ERROR', response.status))
        : undefined;
      const nextCursor = assertOpaqueCursorLength('shipstation', 'next_cursor', rawNextCursor, response.status);
      return { shipments, ...(nextCursor ? { next_cursor: nextCursor } : {}) };
    },
  };
}
