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
      if (typeof args.cursor === 'string' && args.cursor.trim()) {
        assertOpaqueCursorInputLength('shipstation', 'cursor', args.cursor);
        const trimmed = args.cursor.trim();
        if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1) {
          throw new CommerceMcpError('INVALID_ARGUMENTS', 'ShipStation cursor must be a positive integer page number', {
            provider: 'shipstation',
          });
        }
        page = Number(trimmed);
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

      const currentPage = typeof response.json.page === 'number' && Number.isSafeInteger(response.json.page)
        ? response.json.page
        : page;
      const totalPages = typeof response.json.pages === 'number' && Number.isSafeInteger(response.json.pages)
        ? response.json.pages
        : currentPage;
      const rawNextCursor = currentPage < totalPages ? String(currentPage + 1) : undefined;
      const nextCursor = assertOpaqueCursorLength('shipstation', 'next_cursor', rawNextCursor, response.status);
      return { shipments, ...(nextCursor ? { next_cursor: nextCursor } : {}) };
    },
  };
}
