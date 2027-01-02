import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorInputLength,
  assertOpaqueCursorLength,
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type HubSpotProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

const MAX_DEDUPE_ENTRIES = 2_000;
const DEDUPE_TTL_MS = 3_600_000;

const NOTE_ASSOCIATION_TYPE_IDS: Readonly<Record<string, number>> = {
  contact: 202,
  contacts: 202,
  company: 190,
  companies: 190,
  deal: 214,
  deals: 214,
  ticket: 228,
  tickets: 228,
};

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseAmountCents(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw * 100);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.round(parsed * 100);
      }
    }
  }
  return undefined;
}

function assertHubSpotJson(json: unknown, status: number, action: string): Record<string, unknown> {
  if (!isObject(json)) {
    throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', `hubspot ${action} returned non-JSON body`, {
      provider: 'hubspot',
      status,
    });
  }
  return json;
}

function extractNextCursor(json: Record<string, unknown>): string | undefined {
  if (!isObject(json.paging) || !isObject(json.paging.next)) return undefined;
  const after = json.paging.next.after;
  return typeof after === 'string' && after.length > 0 ? after : undefined;
}

export function createHubSpotHandlers(cfg: HubSpotProviderConfig): Record<string, ToolHandler> {
  const noteDedupe = new Map<string, { readonly expiresAt: number; readonly result: Record<string, unknown> }>();

  const pruneDedupe = (now: number): void => {
    for (const [key, entry] of noteDedupe) {
      if (entry.expiresAt <= now) noteDedupe.delete(key);
    }
    while (noteDedupe.size >= MAX_DEDUPE_ENTRIES) {
      const oldest = noteDedupe.keys().next().value;
      if (oldest === undefined) break;
      noteDedupe.delete(oldest);
    }
  };

  const headers = (withBody = false): Record<string, string> => ({
    authorization: `Bearer ${cfg.accessToken}`,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async hubspot_get_contact(args, ctx) {
      const rawId = String(args.contact_id).trim();
      const encodedId = encodeSafePathSegment('hubspot', 'contact_id', rawId);
      const url = new URL(`${cfg.baseUrl}/crm/v3/objects/contacts/${encodedId}`);
      url.searchParams.set('properties', 'email,lifecyclestage,firstname,lastname');
      assertUrlWithinBase('hubspot', cfg.baseUrl, url);

      const response = await boundedHttpFetch('hubspot', url.toString(), { method: 'GET', headers: headers() }, ctx);
      assertUpstreamOk('hubspot', response, 'hubspot_get_contact');
      const data = assertHubSpotJson(response.json, response.status, 'hubspot_get_contact');
      const props = isObject(data.properties) ? data.properties : {};
      const email = nonEmptyStr(props.email) ?? nonEmptyStr(data.email);
      if (!email) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'hubspot contact missing email property', {
          provider: 'hubspot',
          status: response.status,
        });
      }
      const lifecycleStage = nonEmptyStr(props.lifecyclestage) ?? nonEmptyStr(props.lifecycle_stage) ?? nonEmptyStr(data.lifecycle_stage);
      return {
        contact_id: nonEmptyStr(data.id) ?? (typeof data.id === 'number' ? String(data.id) : rawId),
        email,
        ...(lifecycleStage ? { lifecycle_stage: lifecycleStage } : {}),
      };
    },

    async hubspot_search_contacts(args, ctx) {
      const filters: Array<{ propertyName: string; operator: string; value: string }> = [];
      const emailFilter = nonEmptyStr(args.email);
      const stageFilter = nonEmptyStr(args.lifecycle_stage);
      const query = nonEmptyStr(args.query);
      const cursor = typeof args.cursor === 'string' && args.cursor.length > 0
        ? assertOpaqueCursorInputLength('hubspot', 'cursor', args.cursor)
        : undefined;
      const limit = typeof args.limit === 'number' && Number.isInteger(args.limit)
        ? Math.min(Math.max(args.limit, 1), 100)
        : 20;

      if (emailFilter) {
        filters.push({ propertyName: 'email', operator: 'EQ', value: emailFilter });
      }
      if (stageFilter) {
        filters.push({ propertyName: 'lifecyclestage', operator: 'EQ', value: stageFilter });
      }

      const payload: Record<string, unknown> = {
        properties: ['email', 'firstname', 'lastname', 'lifecyclestage'],
        limit,
        ...(query ? { query } : {}),
        ...(filters.length > 0 ? { filterGroups: [{ filters }] } : {}),
        ...(cursor ? { after: cursor } : {}),
      };

      const url = new URL(`${cfg.baseUrl}/crm/v3/objects/contacts/search`);
      assertUrlWithinBase('hubspot', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'hubspot',
        url.toString(),
        { method: 'POST', headers: headers(true), body: JSON.stringify(payload) },
        ctx,
      );
      assertUpstreamOk('hubspot', response, 'hubspot_search_contacts');
      const data = assertHubSpotJson(response.json, response.status, 'hubspot_search_contacts');
      const results = Array.isArray(data.results) ? data.results : [];
      const contacts = results
        .filter(isObject)
        .map(row => {
          const props = isObject(row.properties) ? row.properties : {};
          const contactId = nonEmptyStr(row.id) ?? (typeof row.id === 'number' ? String(row.id) : undefined);
          const email = nonEmptyStr(props.email) ?? nonEmptyStr(row.email);
          if (!contactId || !email) return null;
          const firstName = nonEmptyStr(props.firstname) ?? nonEmptyStr(props.first_name);
          const lastName = nonEmptyStr(props.lastname) ?? nonEmptyStr(props.last_name);
          const lifecycleStage = nonEmptyStr(props.lifecyclestage) ?? nonEmptyStr(props.lifecycle_stage);
          return {
            contact_id: contactId,
            email,
            ...(firstName ? { first_name: firstName } : {}),
            ...(lastName ? { last_name: lastName } : {}),
            ...(lifecycleStage ? { lifecycle_stage: lifecycleStage } : {}),
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .slice(0, 100);
      const nextCursor = assertOpaqueCursorLength('hubspot', 'next_cursor', extractNextCursor(data), response.status);
      return { contacts, ...(nextCursor ? { next_cursor: nextCursor } : {}) };
    },

    async hubspot_list_deals(args, ctx) {
      const pipeline = nonEmptyStr(args.pipeline);
      const stage = nonEmptyStr(args.stage);
      const cursor = typeof args.cursor === 'string' && args.cursor.length > 0
        ? assertOpaqueCursorInputLength('hubspot', 'cursor', args.cursor)
        : undefined;
      const limit = typeof args.limit === 'number' && Number.isInteger(args.limit)
        ? Math.min(Math.max(args.limit, 1), 100)
        : 20;

      let response;
      if (pipeline || stage) {
        const filters: Array<{ propertyName: string; operator: string; value: string }> = [];
        if (pipeline) filters.push({ propertyName: 'pipeline', operator: 'EQ', value: pipeline });
        if (stage) filters.push({ propertyName: 'dealstage', operator: 'EQ', value: stage });
        const url = new URL(`${cfg.baseUrl}/crm/v3/objects/deals/search`);
        assertUrlWithinBase('hubspot', cfg.baseUrl, url);
        response = await boundedHttpFetch(
          'hubspot',
          url.toString(),
          {
            method: 'POST',
            headers: headers(true),
            body: JSON.stringify({
              properties: ['dealname', 'dealstage', 'amount', 'pipeline'],
              filterGroups: [{ filters }],
              limit,
              ...(cursor ? { after: cursor } : {}),
            }),
          },
          ctx,
        );
      } else {
        const url = new URL(`${cfg.baseUrl}/crm/v3/objects/deals`);
        url.searchParams.set('properties', 'dealname,dealstage,amount,pipeline');
        url.searchParams.set('limit', String(limit));
        if (cursor) url.searchParams.set('after', cursor);
        assertUrlWithinBase('hubspot', cfg.baseUrl, url);
        response = await boundedHttpFetch('hubspot', url.toString(), { method: 'GET', headers: headers() }, ctx);
      }

      assertUpstreamOk('hubspot', response, 'hubspot_list_deals');
      const data = assertHubSpotJson(response.json, response.status, 'hubspot_list_deals');
      const results = Array.isArray(data.results) ? data.results : [];
      const deals = results
        .filter(isObject)
        .map(row => {
          const props = isObject(row.properties) ? row.properties : {};
          const dealId = nonEmptyStr(row.id) ?? (typeof row.id === 'number' ? String(row.id) : undefined);
          if (!dealId) return null;
          const dealName = nonEmptyStr(props.dealname) ?? nonEmptyStr(props.deal_name) ?? `Deal ${dealId}`;
          const dealStage = nonEmptyStr(props.dealstage) ?? nonEmptyStr(props.stage) ?? 'unknown';
          const amountCents = typeof row.amount_cents === 'number' && Number.isSafeInteger(row.amount_cents) && row.amount_cents >= 0
            ? row.amount_cents
            : parseAmountCents(props.amount);
          return {
            deal_id: dealId,
            deal_name: dealName,
            stage: dealStage,
            ...(amountCents !== undefined ? { amount_cents: amountCents } : {}),
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .slice(0, 100);
      const nextCursor = assertOpaqueCursorLength('hubspot', 'next_cursor', extractNextCursor(data), response.status);
      return { deals, ...(nextCursor ? { next_cursor: nextCursor } : {}) };
    },

    async hubspot_upsert_deal(args, ctx) {
      const externalId = String(args.external_id).trim();
      const dealName = String(args.deal_name).trim();
      const stage = String(args.stage).trim();
      const properties: Record<string, string> = {
        archway_external_id: externalId,
        dealname: dealName,
        dealstage: stage,
      };
      if (typeof args.amount_cents === 'number' && Number.isSafeInteger(args.amount_cents) && args.amount_cents >= 0) {
        properties.amount = (args.amount_cents / 100).toFixed(2);
      }

      const url = new URL(`${cfg.baseUrl}/crm/v3/objects/deals/batch/upsert`);
      assertUrlWithinBase('hubspot', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'hubspot',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({
            inputs: [
              {
                id: externalId,
                idProperty: 'archway_external_id',
                properties,
              },
            ],
          }),
        },
        ctx,
      );
      assertUpstreamOk('hubspot', response, 'hubspot_upsert_deal');
      const data = assertHubSpotJson(response.json, response.status, 'hubspot_upsert_deal');
      const record = Array.isArray(data.results) && isObject(data.results[0]) ? data.results[0] : data;
      const recordProps = isObject(record.properties) ? record.properties : {};
      const dealId = nonEmptyStr(record.id) ?? (typeof record.id === 'number' ? String(record.id) : undefined);
      if (!dealId) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'hubspot upsert deal returned no deal id', {
          provider: 'hubspot',
          status: response.status,
        });
      }
      return {
        deal_id: dealId,
        stage: nonEmptyStr(recordProps.dealstage) ?? stage,
      };
    },

    async hubspot_log_note(args, ctx) {
      const externalId = String(args.external_id).trim();
      const rawObjectType = String(args.object_type).trim();
      const recordId = String(args.record_id).trim();
      const bodyText = String(args.body);

      // Validate object_type and record_id strictly to reject injection/traversal payloads
      encodeSafePathSegment('hubspot', 'object_type', rawObjectType);
      encodeSafePathSegment('hubspot', 'record_id', recordId);

      const dedupeKey = `${ctx.orgId}\0${ctx.profileSlug}\0${externalId}`;
      const now = Date.now();
      const cached = noteDedupe.get(dedupeKey);
      if (cached && cached.expiresAt > now) {
        return structuredClone(cached.result);
      }

      const associationTypeId = NOTE_ASSOCIATION_TYPE_IDS[rawObjectType.toLowerCase()];
      if (associationTypeId === undefined) {
        throw new CommerceMcpError(
          'INVALID_ARGUMENTS',
          `Unsupported HubSpot note target object_type "${rawObjectType}" (expected contact, company, deal, or ticket)`,
          { provider: 'hubspot' },
        );
      }

      const recordedAt = new Date().toISOString();
      const url = new URL(`${cfg.baseUrl}/crm/v3/objects/notes`);
      assertUrlWithinBase('hubspot', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'hubspot',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({
            properties: {
              hs_timestamp: recordedAt,
              hs_note_body: bodyText,
            },
            associations: [
              {
                to: { id: recordId },
                types: [
                  {
                    associationCategory: 'HUBSPOT_DEFINED',
                    associationTypeId,
                  },
                ],
              },
            ],
          }),
        },
        ctx,
      );
      assertUpstreamOk('hubspot', response, 'hubspot_log_note');
      const data = assertHubSpotJson(response.json, response.status, 'hubspot_log_note');
      const props = isObject(data.properties) ? data.properties : {};
      const noteId = nonEmptyStr(data.id) ?? (typeof data.id === 'number' ? String(data.id) : undefined);
      if (!noteId) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'hubspot log note returned no note id', {
          provider: 'hubspot',
          status: response.status,
        });
      }
      const result: Record<string, unknown> = {
        note_id: noteId,
        recorded_at: nonEmptyStr(props.hs_timestamp) ?? nonEmptyStr(data.createdAt) ?? recordedAt,
      };
      pruneDedupe(now);
      noteDedupe.set(dedupeKey, { expiresAt: now + DEDUPE_TTL_MS, result: structuredClone(result) });
      return result;
    },

    async hubspot_associate_records(args, ctx) {
      const fromType = encodeSafePathSegment('hubspot', 'from_type', args.from_type);
      const fromId = encodeSafePathSegment('hubspot', 'from_id', args.from_id);
      const toType = encodeSafePathSegment('hubspot', 'to_type', args.to_type);
      const toId = encodeSafePathSegment('hubspot', 'to_id', args.to_id);
      const rawAssociationType = String(args.association_type).trim();
      const associationType = encodeSafePathSegment('hubspot', 'association_type', rawAssociationType);

      const url = new URL(
        `${cfg.baseUrl}/crm/v3/objects/${fromType}/${fromId}/associations/${toType}/${toId}/${associationType}`,
      );
      assertUrlWithinBase('hubspot', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'hubspot',
        url.toString(),
        { method: 'PUT', headers: headers() },
        ctx,
      );
      assertUpstreamOk('hubspot', response, 'hubspot_associate_records');
      return {
        associated: true,
        association_type: rawAssociationType,
      };
    },
  };
}
