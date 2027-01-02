import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorInputLength,
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type SalesforceProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

const SAFE_SF_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_SF_RECORD_ID_RE = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/;
const SAFE_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateSalesforceId(field: string, value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!SAFE_SF_ID_RE.test(raw)) {
    throw new CommerceMcpError(
      'INVALID_ARGUMENTS',
      `salesforce ${field} must contain only safe identifier characters`,
      { provider: 'salesforce' },
    );
  }
  encodeSafePathSegment('salesforce', field, raw);
  return raw;
}

export function escapeSoqlLiteral(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new CommerceMcpError(
      'INVALID_ARGUMENTS',
      'salesforce SOQL filter value contains forbidden control characters',
      { provider: 'salesforce' },
    );
  }
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function escapeSoqlLikeLiteral(value: string): string {
  return escapeSoqlLiteral(value).replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function parseAmountCents(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw * 100);
  }
  if (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.round(parsed * 100);
    }
  }
  return undefined;
}

function validateSalesforceCursorId(rawCursor: unknown): string | undefined {
  if (rawCursor === undefined || rawCursor === null) return undefined;
  if (typeof rawCursor !== 'string') {
    throw new CommerceMcpError(
      'INVALID_ARGUMENTS',
      'salesforce cursor must be a 15- or 18-character alphanumeric Salesforce record ID',
      { provider: 'salesforce' },
    );
  }
  if (rawCursor.length === 0) return undefined;
  assertOpaqueCursorInputLength('salesforce', 'cursor', rawCursor);
  if (!SAFE_SF_RECORD_ID_RE.test(rawCursor)) {
    throw new CommerceMcpError(
      'INVALID_ARGUMENTS',
      'salesforce cursor must be a 15- or 18-character alphanumeric Salesforce record ID',
      { provider: 'salesforce' },
    );
  }
  return rawCursor;
}

function buildSoqlQueryUrl(baseUrl: string, apiVersion: string, soql: string): URL {
  const url = new URL(`${baseUrl}/services/data/${apiVersion}/query`);
  url.searchParams.set('q', soql);
  assertUrlWithinBase('salesforce', baseUrl, url);
  return url;
}

function resolveKeysetNextCursor(
  pageRawRecords: readonly Record<string, unknown>[],
  hasMore: boolean,
  idFields: readonly string[],
  status: number,
): string | undefined {
  if (!hasMore) return undefined;
  if (pageRawRecords.length === 0) {
    throw new CommerceMcpError(
      'UPSTREAM_ERROR',
      'salesforce query indicated additional records without returning a cursorable row',
      { provider: 'salesforce', status },
    );
  }
  const lastRow = pageRawRecords[pageRawRecords.length - 1]!;
  let lastId: string | undefined;
  for (const field of idFields) {
    lastId = nonEmptyStr(lastRow[field]);
    if (lastId) break;
  }
  if (!lastId || !SAFE_SF_RECORD_ID_RE.test(lastId)) {
    throw new CommerceMcpError(
      'UPSTREAM_ERROR',
      'salesforce query returned record missing a valid 15- or 18-character Id for keyset pagination',
      { provider: 'salesforce', status },
    );
  }
  return lastId;
}

export function createSalesforceHandlers(cfg: SalesforceProviderConfig): Record<string, ToolHandler> {
  const apiVersion = encodeSafePathSegment('salesforce', 'api_version', cfg.apiVersion);
  const caseExtField = encodeSafePathSegment('salesforce', 'case_external_id_field', cfg.caseExternalIdField);
  const activityExtField = encodeSafePathSegment('salesforce', 'activity_external_id_field', cfg.activityExternalIdField);

  const headers = (withBody = false): Record<string, string> => ({
    authorization: `Bearer ${cfg.accessToken}`,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
  });

  return {
    async salesforce_get_account(args, ctx) {
      const accountId = validateSalesforceId('account_id', args.account_id);
      const url = new URL(`${cfg.instanceUrl}/services/data/${apiVersion}/sobjects/Account/${encodeURIComponent(accountId)}`);
      url.searchParams.set('fields', 'Id,Name,Type,Rating');
      assertUrlWithinBase('salesforce', cfg.instanceUrl, url);

      const response = await boundedHttpFetch(
        'salesforce',
        url.toString(),
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('salesforce', response, 'salesforce_get_account');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'salesforce get account returned non-JSON body', {
          provider: 'salesforce',
          status: response.status,
        });
      }
      const id = nonEmptyStr(response.json.Id) ?? nonEmptyStr(response.json.id) ?? accountId;
      const name = nonEmptyStr(response.json.Name) ?? nonEmptyStr(response.json.name);
      if (!name) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'salesforce account missing Name field', {
          provider: 'salesforce',
          status: response.status,
        });
      }
      const tier =
        nonEmptyStr(response.json.Tier__c) ??
        nonEmptyStr(response.json.tier) ??
        nonEmptyStr(response.json.Rating) ??
        nonEmptyStr(response.json.Type);
      return {
        account_id: id.slice(0, 64),
        name: name.slice(0, 256),
        ...(tier ? { tier: tier.slice(0, 32) } : {}),
      };
    },

    async salesforce_search_contacts(args, ctx) {
      const cursorId = validateSalesforceCursorId(args.cursor);
      const limit = typeof args.limit === 'number' && Number.isInteger(args.limit)
        ? Math.min(Math.max(args.limit, 1), 100)
        : 25;

      const conditions: string[] = [];
      if (nonEmptyStr(args.account_id)) {
        const accId = validateSalesforceId('account_id', args.account_id);
        conditions.push(`AccountId = '${escapeSoqlLiteral(accId)}'`);
      }
      if (nonEmptyStr(args.email)) {
        conditions.push(`Email = '${escapeSoqlLiteral(String(args.email).trim())}'`);
      }
      if (nonEmptyStr(args.query)) {
        const q = escapeSoqlLikeLiteral(String(args.query).trim());
        conditions.push(`(Name LIKE '%${q}%' OR Email LIKE '%${q}%')`);
      }
      if (cursorId) {
        conditions.push(`Id > '${cursorId}'`);
      }
      const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
      const soql = `SELECT Id, AccountId, Email, Name FROM Contact${whereClause} ORDER BY Id ASC LIMIT ${limit + 1}`;

      const url = buildSoqlQueryUrl(cfg.instanceUrl, apiVersion, soql);
      const response = await boundedHttpFetch(
        'salesforce',
        url.toString(),
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('salesforce', response, 'salesforce_search_contacts');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'salesforce search contacts returned non-JSON body', {
          provider: 'salesforce',
          status: response.status,
        });
      }

      const rawRecords = Array.isArray(response.json.records) ? response.json.records.filter(isObject) : [];
      const hasMore = rawRecords.length > limit || response.json.done === false;
      const pageRawRecords = rawRecords.length > limit ? rawRecords.slice(0, limit) : rawRecords;
      const nextCursor = resolveKeysetNextCursor(pageRawRecords, hasMore, ['Id', 'contact_id'], response.status);

      const contacts = pageRawRecords.map(row => {
        const contactId = nonEmptyStr(row.Id) ?? nonEmptyStr(row.contact_id);
        if (!contactId) {
          throw new CommerceMcpError(
            'UPSTREAM_ERROR',
            'salesforce search contacts returned a record missing Id',
            { provider: 'salesforce', status: response.status },
          );
        }
        const email = nonEmptyStr(row.Email) ?? nonEmptyStr(row.email);
        const accountId = nonEmptyStr(row.AccountId) ?? nonEmptyStr(row.account_id);
        const name = nonEmptyStr(row.Name) ?? nonEmptyStr(row.name);
        return {
          contact_id: contactId.slice(0, 64),
          ...(accountId ? { account_id: accountId.slice(0, 64) } : {}),
          email: email ? email.slice(0, 254) : null,
          ...(name ? { name: name.slice(0, 200) } : {}),
        };
      });

      return {
        contacts,
        ...(nextCursor ? { next_cursor: nextCursor } : {}),
      };
    },

    async salesforce_list_opportunities(args, ctx) {
      const cursorId = validateSalesforceCursorId(args.cursor);
      const limit = typeof args.limit === 'number' && Number.isInteger(args.limit)
        ? Math.min(Math.max(args.limit, 1), 100)
        : 25;

      const conditions: string[] = [];
      if (nonEmptyStr(args.account_id)) {
        const accId = validateSalesforceId('account_id', args.account_id);
        conditions.push(`AccountId = '${escapeSoqlLiteral(accId)}'`);
      }
      if (nonEmptyStr(args.stage_name)) {
        conditions.push(`StageName = '${escapeSoqlLiteral(String(args.stage_name).trim())}'`);
      }
      if (typeof args.is_closed === 'boolean') {
        conditions.push(`IsClosed = ${args.is_closed ? 'true' : 'false'}`);
      }
      if (cursorId) {
        conditions.push(`Id > '${cursorId}'`);
      }
      const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
      const soql = `SELECT Id, AccountId, Name, StageName, Amount FROM Opportunity${whereClause} ORDER BY Id ASC LIMIT ${limit + 1}`;

      const url = buildSoqlQueryUrl(cfg.instanceUrl, apiVersion, soql);
      const response = await boundedHttpFetch(
        'salesforce',
        url.toString(),
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('salesforce', response, 'salesforce_list_opportunities');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'salesforce list opportunities returned non-JSON body', {
          provider: 'salesforce',
          status: response.status,
        });
      }

      const rawRecords = Array.isArray(response.json.records) ? response.json.records.filter(isObject) : [];
      const hasMore = rawRecords.length > limit || response.json.done === false;
      const pageRawRecords = rawRecords.length > limit ? rawRecords.slice(0, limit) : rawRecords;
      const nextCursor = resolveKeysetNextCursor(pageRawRecords, hasMore, ['Id', 'opportunity_id'], response.status);

      const opportunities = pageRawRecords
        .map(row => {
          const opportunityId = nonEmptyStr(row.Id) ?? nonEmptyStr(row.opportunity_id);
          const name = nonEmptyStr(row.Name) ?? nonEmptyStr(row.name);
          const stageName = nonEmptyStr(row.StageName) ?? nonEmptyStr(row.stage_name);
          if (!opportunityId || !name || !stageName) return null;
          const accountId = nonEmptyStr(row.AccountId) ?? nonEmptyStr(row.account_id);
          const amountCents = typeof row.amount_cents === 'number' && Number.isSafeInteger(row.amount_cents) && row.amount_cents >= 0
            ? row.amount_cents
            : parseAmountCents(row.Amount);
          return {
            opportunity_id: opportunityId.slice(0, 64),
            ...(accountId ? { account_id: accountId.slice(0, 64) } : {}),
            name: name.slice(0, 200),
            stage_name: stageName.slice(0, 64),
            ...(amountCents !== undefined ? { amount_cents: amountCents } : {}),
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);

      return {
        opportunities,
        ...(nextCursor ? { next_cursor: nextCursor } : {}),
      };
    },

    async salesforce_upsert_case(args, ctx) {
      const encodedExtId = encodeSafePathSegment('salesforce', 'external_id', args.external_id);
      const subject = String(args.subject).trim();
      const accountId = nonEmptyStr(args.account_id) ? validateSalesforceId('account_id', args.account_id) : undefined;
      const priority = nonEmptyStr(args.priority);

      const url = new URL(`${cfg.instanceUrl}/services/data/${apiVersion}/sobjects/Case/${caseExtField}/${encodedExtId}`);
      assertUrlWithinBase('salesforce', cfg.instanceUrl, url);

      const payload: Record<string, unknown> = {
        Subject: subject,
        ...(accountId ? { AccountId: accountId } : {}),
        ...(priority ? { Priority: priority } : {}),
      };

      const response = await boundedHttpFetch(
        'salesforce',
        url.toString(),
        {
          method: 'PATCH',
          headers: headers(true),
          body: JSON.stringify(payload),
        },
        ctx,
      );
      assertUpstreamOk('salesforce', response, 'salesforce_upsert_case');

      let caseId = isObject(response.json)
        ? (nonEmptyStr(response.json.id) ?? nonEmptyStr(response.json.Id))
        : undefined;
      let caseNumber = isObject(response.json)
        ? (nonEmptyStr(response.json.CaseNumber) ?? nonEmptyStr(response.json.case_number))
        : undefined;

      // Salesforce returns 204 No Content on PATCH updates of existing external-ID records.
      if (!caseId) {
        const lookupUrl = new URL(`${cfg.instanceUrl}/services/data/${apiVersion}/sobjects/Case/${caseExtField}/${encodedExtId}`);
        lookupUrl.searchParams.set('fields', 'Id,CaseNumber');
        assertUrlWithinBase('salesforce', cfg.instanceUrl, lookupUrl);
        const lookup = await boundedHttpFetch(
          'salesforce',
          lookupUrl.toString(),
          { method: 'GET', headers: headers() },
          ctx,
        );
        assertUpstreamOk('salesforce', lookup, 'salesforce_upsert_case_lookup');
        if (isObject(lookup.json)) {
          caseId = nonEmptyStr(lookup.json.Id) ?? nonEmptyStr(lookup.json.id);
          caseNumber = nonEmptyStr(lookup.json.CaseNumber) ?? nonEmptyStr(lookup.json.case_number) ?? caseNumber;
        }
      }

      if (!caseId) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'salesforce upsert case returned no case id', {
          provider: 'salesforce',
          status: response.status,
        });
      }
      return {
        case_id: caseId.slice(0, 64),
        ...(caseNumber ? { case_number: caseNumber.slice(0, 32) } : {}),
      };
    },

    async salesforce_log_activity(args, ctx) {
      const encodedExtId = encodeSafePathSegment('salesforce', 'external_id', args.external_id);
      const subject = String(args.subject).trim();
      const activityType = String(args.activity_type).trim();
      const whoId = nonEmptyStr(args.who_id) ? validateSalesforceId('who_id', args.who_id) : undefined;
      const whatId = nonEmptyStr(args.what_id) ? validateSalesforceId('what_id', args.what_id) : undefined;
      const description = nonEmptyStr(args.description);

      const sobject = activityType.toLowerCase() === 'event' ? 'Event' : 'Task';
      const url = new URL(`${cfg.instanceUrl}/services/data/${apiVersion}/sobjects/${sobject}/${activityExtField}/${encodedExtId}`);
      assertUrlWithinBase('salesforce', cfg.instanceUrl, url);

      const payload: Record<string, unknown> = {
        Subject: subject,
        Type: activityType,
        ...(whoId ? { WhoId: whoId } : {}),
        ...(whatId ? { WhatId: whatId } : {}),
        ...(description ? { Description: description } : {}),
        ...(sobject === 'Task' ? { Status: 'Completed' } : {}),
      };

      const response = await boundedHttpFetch(
        'salesforce',
        url.toString(),
        {
          method: 'PATCH',
          headers: headers(true),
          body: JSON.stringify(payload),
        },
        ctx,
      );
      assertUpstreamOk('salesforce', response, 'salesforce_log_activity');

      let activityId = isObject(response.json)
        ? (nonEmptyStr(response.json.id) ?? nonEmptyStr(response.json.Id))
        : undefined;
      let status = isObject(response.json)
        ? (nonEmptyStr(response.json.Status) ?? nonEmptyStr(response.json.status))
        : undefined;

      if (!activityId) {
        const lookupUrl = new URL(`${cfg.instanceUrl}/services/data/${apiVersion}/sobjects/${sobject}/${activityExtField}/${encodedExtId}`);
        lookupUrl.searchParams.set('fields', sobject === 'Task' ? 'Id,Status' : 'Id');
        assertUrlWithinBase('salesforce', cfg.instanceUrl, lookupUrl);
        const lookup = await boundedHttpFetch(
          'salesforce',
          lookupUrl.toString(),
          { method: 'GET', headers: headers() },
          ctx,
        );
        assertUpstreamOk('salesforce', lookup, 'salesforce_log_activity_lookup');
        if (isObject(lookup.json)) {
          activityId = nonEmptyStr(lookup.json.Id) ?? nonEmptyStr(lookup.json.id);
          status = nonEmptyStr(lookup.json.Status) ?? nonEmptyStr(lookup.json.status) ?? status;
        }
      }

      if (!activityId) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'salesforce log activity returned no activity id', {
          provider: 'salesforce',
          status: response.status,
        });
      }
      return {
        activity_id: activityId.slice(0, 64),
        status: (status ?? 'Completed').slice(0, 32),
      };
    },

    async salesforce_update_opportunity_stage(args, ctx) {
      const opportunityId = validateSalesforceId('opportunity_id', args.opportunity_id);
      const stageName = String(args.stage_name).trim();
      const closeDate = nonEmptyStr(args.close_date);
      if (closeDate && !SAFE_ISO_DATE_RE.test(closeDate)) {
        throw new CommerceMcpError('INVALID_ARGUMENTS', 'salesforce close_date must be YYYY-MM-DD', {
          provider: 'salesforce',
        });
      }

      const payload: Record<string, unknown> = {
        StageName: stageName,
      };
      if (typeof args.amount_cents === 'number' && Number.isSafeInteger(args.amount_cents) && args.amount_cents >= 0) {
        payload.Amount = Number((args.amount_cents / 100).toFixed(2));
      }
      if (closeDate) {
        payload.CloseDate = closeDate;
      }

      const url = new URL(`${cfg.instanceUrl}/services/data/${apiVersion}/sobjects/Opportunity/${encodeURIComponent(opportunityId)}`);
      assertUrlWithinBase('salesforce', cfg.instanceUrl, url);

      const response = await boundedHttpFetch(
        'salesforce',
        url.toString(),
        {
          method: 'PATCH',
          headers: headers(true),
          body: JSON.stringify(payload),
        },
        ctx,
      );
      assertUpstreamOk('salesforce', response, 'salesforce_update_opportunity_stage');
      return {
        opportunity_id: opportunityId.slice(0, 64),
        stage_name: stageName.slice(0, 64),
      };
    },
  };
}
