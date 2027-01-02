import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  exportTop25ConnectTools,
  matchesJsonSchema,
  type JsonSchema,
} from '@archwayai/flows-extensions';
import {
  CREDENTIALS_ENVELOPE_ALG,
  CREDENTIALS_ENVELOPE_VERSION,
  createCommerceMcpServer,
  loadCommerceMcpConfigFromEnv,
  loadSidecarCredentials,
  runSealCli,
  sealCredentials,
  startCommerceMcpServer,
  unsealCredentials,
  type EncryptedCredentialsEnvelope,
  type SidecarCredentialsPayload,
} from '../dist/index.js';
import { parseSealArgs } from '../dist/seal-cli.js';

const top25ByName = new Map(exportTop25ConnectTools().map(t => [t.name, t]));

async function mcpRpc(
  baseUrl: string,
  token: string,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ readonly status: number; readonly json: any }> {
  const response = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-archway-org-id': 'org_test',
      'x-archway-connect-profile': 'store-primary',
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  return {
    status: response.status,
    json: text ? JSON.parse(text) : undefined,
  };
}

function flipBase64Byte(b64: string): string {
  const buf = Buffer.from(b64, 'base64');
  buf[0] = (buf[0]! ^ 0xff) & 0xff;
  return buf.toString('base64');
}

interface MockedCall {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

function makeMockFetch(
  responder: (call: MockedCall) => { readonly status?: number; readonly body: unknown },
): { readonly fetchImpl: typeof fetch; readonly calls: MockedCall[] } {
  const calls: MockedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const call: MockedCall = { method, url, headers, ...(body !== undefined ? { body } : {}) };
    calls.push(call);
    const out = responder(call);
    return new Response(typeof out.body === 'string' ? out.body : JSON.stringify(out.body), {
      status: out.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, calls };
}

test('HubSpot, Google Sheets, ShipStation, Recharge, and Loop Returns (14 tools) execute live via injectable fetch and match top25 schemas/annotations', async (t) => {
  const { fetchImpl, calls } = makeMockFetch(call => {
    const parsed = new URL(call.url);

    // HubSpot CRM v3
    if (parsed.hostname === 'api.hubapi.com') {
      assert.equal(call.headers.authorization, 'Bearer pat-hubspot-secret');
      if (call.method === 'GET' && parsed.pathname === '/crm/v3/objects/contacts/101') {
        return { body: { id: '101', properties: { email: 'maya@example.com', lifecyclestage: 'customer' } } };
      }
      if (call.method === 'POST' && parsed.pathname === '/crm/v3/objects/contacts/search') {
        const reqBody = JSON.parse(call.body ?? '{}') as Record<string, unknown>;
        assert.equal(reqBody.query, 'maya');
        return {
          body: {
            results: [{
              id: '101',
              properties: { email: 'maya@example.com', firstname: 'Maya', lastname: 'Chen', lifecyclestage: 'customer' },
            }],
            paging: { next: { after: 'hs_cur_2' } },
          },
        };
      }
      if (call.method === 'GET' && parsed.pathname === '/crm/v3/objects/deals') {
        return {
          body: {
            results: [{
              id: 'deal_1',
              properties: { dealname: 'Wholesale Q1', dealstage: 'qualifiedtobuy', amount: '1250.50' },
            }],
            paging: { next: { after: 'deal_cur_2' } },
          },
        };
      }
      if (call.method === 'POST' && parsed.pathname === '/crm/v3/objects/deals/search') {
        const reqBody = JSON.parse(call.body ?? '{}') as { filterGroups: Array<{ filters: Array<{ propertyName: string; value: string }> }> };
        assert.equal(reqBody.filterGroups[0]!.filters.length, 2);
        return {
          body: {
            results: [{
              id: 'deal_2',
              properties: { dealname: 'Enterprise Renewal', dealstage: 'closedwon', amount: '4900' },
            }],
          },
        };
      }
      if (call.method === 'POST' && parsed.pathname === '/crm/v3/objects/deals/batch/upsert') {
        const reqBody = JSON.parse(call.body ?? '{}') as { inputs: Array<{ id: string; idProperty: string; properties: Record<string, string> }> };
        assert.equal(reqBody.inputs[0]!.id, 'ext-deal-42');
        assert.equal(reqBody.inputs[0]!.idProperty, 'archway_external_id');
        assert.equal(reqBody.inputs[0]!.properties.amount, '2500.00');
        return { body: { status: 'COMPLETE', results: [{ id: 'deal_42', properties: { dealstage: 'presentationscheduled' } }] } };
      }
      if (call.method === 'POST' && parsed.pathname === '/crm/v3/objects/notes') {
        const reqBody = JSON.parse(call.body ?? '{}') as { associations: Array<{ to: { id: string }; types: Array<{ associationTypeId: number }> }> };
        assert.equal(reqBody.associations[0]!.to.id, '101');
        assert.equal(reqBody.associations[0]!.types[0]!.associationTypeId, 202);
        return { body: { id: 'note_9001', properties: { hs_timestamp: '2026-03-01T12:00:00.000Z' } } };
      }
      if (call.method === 'PUT' && parsed.pathname === '/crm/v3/objects/deals/deal_42/associations/contacts/101/deal_to_contact') {
        return { body: { id: 'deal_42' } };
      }
    }

    // Google Sheets v4
    if (parsed.hostname === 'sheets.googleapis.com') {
      assert.equal(call.headers.authorization, 'Bearer ya29.google-sheets-token');
      if (call.method === 'GET' && parsed.pathname === "/v4/spreadsheets/sheet_abc123/values/'Q1%20Orders'!A2%3AC3") {
        assert.equal(parsed.searchParams.get('majorDimension'), 'ROWS');
        return {
          body: {
            range: "'Q1 Orders'!A2:C3",
            majorDimension: 'ROWS',
            values: [
              ['ORD-1001', '785.00', 'fulfilled'],
              ['ORD-1002', '149.00', 'open'],
            ],
          },
        };
      }
      if (call.method === 'POST' && parsed.pathname === '/v4/spreadsheets/sheet_abc123/values/AuditLog!A%3AC:append') {
        assert.equal(parsed.searchParams.get('valueInputOption'), 'USER_ENTERED');
        assert.equal(parsed.searchParams.get('insertDataOption'), 'INSERT_ROWS');
        const reqBody = JSON.parse(call.body ?? '{}') as { values: string[][] };
        assert.deepEqual(reqBody.values, [['ORD-1003', 'approved', '2026-03-01']]);
        return { body: { updates: { updatedRange: 'AuditLog!A4:C4', updatedRows: 1 } } };
      }
    }

    // ShipStation REST API
    if (parsed.hostname === 'ssapi.shipstation.com') {
      assert.equal(
        call.headers.authorization,
        `Basic ${Buffer.from('ss_key_123:ss_secret_456').toString('base64')}`,
      );
      if (call.method === 'GET' && parsed.pathname === '/shipments') {
        assert.equal(parsed.searchParams.get('shipmentId'), '987654');
        return {
          body: {
            shipments: [{
              shipmentId: 987654,
              orderNumber: '#4821',
              carrierCode: 'ups',
              shipDate: '2026-03-01',
              voided: false,
            }],
          },
        };
      }
      if (call.method === 'GET' && parsed.pathname === '/orders') {
        assert.equal(parsed.searchParams.get('orderStatus'), 'awaiting_shipment');
        assert.equal(parsed.searchParams.get('page'), '1');
        assert.equal(parsed.searchParams.get('pageSize'), '10');
        return {
          body: {
            orders: [{
              orderId: 551100,
              orderNumber: '#4890',
              orderDate: new Date(Date.now() - 5 * 3_600_000).toISOString(),
              advancedOptions: { warehouseId: 77 },
            }],
            page: 1,
            pages: 2,
          },
        };
      }
    }

    // Recharge Subscriptions API 2021-11
    if (parsed.hostname === 'api.rechargeapps.com') {
      assert.equal(call.headers['x-recharge-access-token'], 'rc_token_789');
      assert.equal(call.headers['x-recharge-version'], '2021-11');
      if (call.method === 'GET' && parsed.pathname === '/subscriptions/777001') {
        return {
          body: {
            subscription: {
              id: 777001,
              status: 'active',
              next_charge_scheduled_at: '2026-04-01',
            },
          },
        };
      }
      if (call.method === 'POST' && parsed.pathname === '/charges/888002/skip') {
        const reqBody = JSON.parse(call.body ?? '{}') as { purchase_item_ids: number[] };
        assert.deepEqual(reqBody.purchase_item_ids, [777001]);
        return { body: { charge: { id: 888002, status: 'skipped' } } };
      }
    }

    // Loop Returns Warehouse/Returns API
    if (parsed.hostname === 'api.loopreturns.com') {
      assert.equal(call.headers['x-authorization'], 'loop_key_xyz');
      if (call.method === 'GET' && parsed.pathname === '/api/v1/warehouse/return/details') {
        assert.equal(parsed.searchParams.get('return_id'), 'ret_501');
        return {
          body: {
            id: 'ret_501',
            order_id: 3838173,
            provider_order_id: '5678904821',
            refund: '89.50',
            state: 'flagged',
          },
        };
      }
      if (call.method === 'POST' && parsed.pathname === '/api/v1/warehouse/return/ret_501/process') {
        const reqBody = JSON.parse(call.body ?? '{}') as { note?: string };
        assert.equal(reqBody.note, 'Inspected and verified');
        return { body: { id: 'ret_501', state: 'approved' } };
      }
    }

    throw new Error(`Unexpected upstream call: ${call.method} ${call.url}`);
  });

  const token = 'five-new-providers-bearer-token-0123456789';
  const baseCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    HUBSPOT_ACCESS_TOKEN: 'pat-hubspot-secret',
    GOOGLE_SHEETS_ACCESS_TOKEN: 'ya29.google-sheets-token',
    SHIPSTATION_API_KEY: 'ss_key_123',
    SHIPSTATION_API_SECRET: 'ss_secret_456',
    RECHARGE_API_TOKEN: 'rc_token_789',
    LOOP_RETURNS_API_KEY: 'loop_key_xyz',
  });
  const started = await startCommerceMcpServer({ ...baseCfg, fetchImpl });
  t.after(() => started.close());

  const health = await (await fetch(`${started.url}/healthz`)).json() as Record<string, unknown>;
  assert.equal(health.availableToolCount, 14);
  assert.equal(health.catalogToolCount, 88);
  assert.equal(health.toolCount, 14);
  assert.deepEqual(health.configuredProviders, ['hubspot', 'google_sheets', 'shipstation', 'recharge', 'loop_returns']);
  assert.equal((health.unconfiguredProviders as string[]).length, 20);

  // Verify exact annotations parity with top25.ts for all 14 new tools
  const listed = await mcpRpc(started.url, token, { jsonrpc: '2.0', id: 'list', method: 'tools/list' });
  const listedByName = new Map(
    (listed.json.result.tools as Array<Record<string, unknown>>).map(tool => [String(tool.name), tool]),
  );
  const newToolNames = [
    'hubspot_get_contact',
    'hubspot_search_contacts',
    'hubspot_list_deals',
    'hubspot_upsert_deal',
    'hubspot_log_note',
    'hubspot_associate_records',
    'google_sheets_read_range',
    'google_sheets_append_row',
    'shipstation_get_shipment',
    'shipstation_list_awaiting_shipments',
    'recharge_get_subscription',
    'recharge_skip_charge',
    'loop_returns_get_return',
    'loop_returns_approve_return',
  ];
  for (const name of newToolNames) {
    const exposed = listedByName.get(name);
    const expected = top25ByName.get(name);
    assert.ok(exposed, `missing tool ${name}`);
    assert.ok(expected, `missing top25 tool ${name}`);
    assert.deepEqual(exposed.annotations, expected.annotations, `annotations drift on ${name}`);
    assert.deepEqual(exposed.inputSchema, expected.inputSchema, `inputSchema drift on ${name}`);
  }

  const invoke = async (name: string, args: Record<string, unknown>) => {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: name,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(res.status, 200, name);
    assert.equal(res.json.result.isError, false, `${name}: ${JSON.stringify(res.json.result)}`);
    const out = res.json.result.structuredContent;
    const schema = top25ByName.get(name)!.outputSchema as JsonSchema;
    assert.equal(matchesJsonSchema(out, schema), true, `${name} outputSchema mismatch: ${JSON.stringify(out)}`);
    return out as Record<string, unknown>;
  };

  // HubSpot (6 tools + both list_deals modes + log_note idempotency)
  const hsContact = await invoke('hubspot_get_contact', { contact_id: '101' });
  assert.deepEqual(hsContact, { contact_id: '101', email: 'maya@example.com', lifecycle_stage: 'customer' });

  const hsSearch = await invoke('hubspot_search_contacts', { query: 'maya', email: 'maya@example.com', lifecycle_stage: 'customer', limit: 10 });
  assert.equal((hsSearch.contacts as unknown[]).length, 1);
  assert.equal(hsSearch.next_cursor, 'hs_cur_2');

  const hsDealsUnfiltered = await invoke('hubspot_list_deals', { limit: 10 });
  assert.equal((hsDealsUnfiltered.deals as Array<{ amount_cents: number }>)[0]!.amount_cents, 125050);
  assert.equal(hsDealsUnfiltered.next_cursor, 'deal_cur_2');

  const hsDealsFiltered = await invoke('hubspot_list_deals', { pipeline: 'default', stage: 'closedwon', limit: 5 });
  assert.equal((hsDealsFiltered.deals as Array<{ deal_id: string }>)[0]!.deal_id, 'deal_2');

  const hsUpsert = await invoke('hubspot_upsert_deal', { external_id: 'ext-deal-42', deal_name: 'Q2 Expansion', amount_cents: 250000, stage: 'presentationscheduled' });
  assert.deepEqual(hsUpsert, { deal_id: 'deal_42', stage: 'presentationscheduled' });

  const hsNote1 = await invoke('hubspot_log_note', { external_id: 'note-ext-1', object_type: 'contact', record_id: '101', body: 'Followed up on renewal' });
  const hsNote2 = await invoke('hubspot_log_note', { external_id: 'note-ext-1', object_type: 'contact', record_id: '101', body: 'Followed up on renewal' });
  assert.deepEqual(hsNote2, hsNote1);
  assert.equal(calls.filter(c => c.url.endsWith('/crm/v3/objects/notes')).length, 1);

  const hsAssoc = await invoke('hubspot_associate_records', {
    from_type: 'deals',
    from_id: 'deal_42',
    to_type: 'contacts',
    to_id: '101',
    association_type: 'deal_to_contact',
  });
  assert.deepEqual(hsAssoc, { associated: true, association_type: 'deal_to_contact' });

  // Google Sheets (2 tools)
  const gsRead = await invoke('google_sheets_read_range', { spreadsheet_id: 'sheet_abc123', range: "'Q1 Orders'!A2:C3" });
  assert.deepEqual(gsRead, {
    rows: [
      { row_number: 2, values: ['ORD-1001', '785.00', 'fulfilled'] },
      { row_number: 3, values: ['ORD-1002', '149.00', 'open'] },
    ],
  });

  const gsAppend = await invoke('google_sheets_append_row', {
    spreadsheet_id: 'sheet_abc123',
    range: 'AuditLog!A:C',
    values: ['ORD-1003', 'approved', '2026-03-01'],
  });
  assert.deepEqual(gsAppend, { updated_range: 'AuditLog!A4:C4', updated_rows: 1 });

  // ShipStation (2 tools)
  const ssShipment = await invoke('shipstation_get_shipment', { shipment_id: '987654' });
  assert.deepEqual(ssShipment, { shipment_id: '987654', order_number: '#4821', carrier: 'ups', status: 'shipped' });

  const ssAwaiting = await invoke('shipstation_list_awaiting_shipments', { cursor: '1', limit: 10 });
  assert.equal((ssAwaiting.shipments as Array<{ warehouse: string }>)[0]!.warehouse, '77');
  assert.equal(ssAwaiting.next_cursor, '2');

  // Recharge (2 tools)
  const rcSub = await invoke('recharge_get_subscription', { subscription_id: '777001' });
  assert.deepEqual(rcSub, { subscription_id: '777001', status: 'active', next_charge_at: '2026-04-01' });

  const rcSkip = await invoke('recharge_skip_charge', { subscription_id: '777001', charge_id: '888002' });
  assert.deepEqual(rcSkip, { charge_id: '888002', skipped: true });

  // Loop Returns (2 tools)
  const lrGet = await invoke('loop_returns_get_return', { return_id: 'ret_501' });
  assert.deepEqual(lrGet, {
    return_id: 'ret_501',
    order_id: '5678904821',
    provider_order_id: '5678904821',
    loop_order_id: '3838173',
    refund_cents: 8950,
    state: 'flagged',
  });

  const lrApprove = await invoke('loop_returns_approve_return', { return_id: 'ret_501', reason: 'Inspected and verified' });
  assert.deepEqual(lrApprove, { return_id: 'ret_501', approved: true, status: 'approved' });

  // Path traversal / injection checks across all 5 connectors produce zero extra upstream calls
  const countBeforeBad = calls.length;
  const badCalls: Array<[string, Record<string, unknown>]> = [
    ['hubspot_get_contact', { contact_id: '../deals/1' }],
    ['hubspot_get_contact', { contact_id: '%2e%2e' }],
    ['hubspot_associate_records', { from_type: 'deals', from_id: '1', to_type: 'contacts', to_id: '2', association_type: 'a/b' }],
    ['google_sheets_read_range', { spreadsheet_id: '../evil', range: 'Sheet1!A1:B2' }],
    ['google_sheets_read_range', { spreadsheet_id: 'sheet_abc123', range: '../secret?key=1' }],
    ['shipstation_get_shipment', { shipment_id: '123/../../admin' }],
    ['shipstation_list_awaiting_shipments', { cursor: 'not-a-page' }],
    ['recharge_get_subscription', { subscription_id: '%2e%2e%2fadmin' }],
    ['recharge_skip_charge', { subscription_id: '777001', charge_id: '888/../../cancel' }],
    ['loop_returns_approve_return', { return_id: '..\\evil' }],
  ];
  for (const [name, args] of badCalls) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `bad-${name}`,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(res.status, 200, name);
    assert.equal(res.json.result.isError, true, `expected rejection for ${name} ${JSON.stringify(args)}`);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'INVALID_ARGUMENTS', name);
  }
  assert.equal(calls.length, countBeforeBad, 'rejected traversal inputs must not hit upstream fetch');
});

test('all 14 new tools fail closed when unconfigured and return deterministic outputSchema-valid fixtures in COMMERCE_MCP_DEMO_MODE=1', async (t) => {
  const token = 'demo-and-failclosed-token-0123456789';
  const failClosed = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
  }));
  t.after(() => failClosed.close());

  for (const [name, args] of [
    ['hubspot_get_contact', { contact_id: '101' }],
    ['google_sheets_read_range', { spreadsheet_id: 's1', range: 'A1:B2' }],
    ['shipstation_get_shipment', { shipment_id: '1' }],
    ['recharge_get_subscription', { subscription_id: '1' }],
    ['loop_returns_get_return', { return_id: '1' }],
  ] as const) {
    const res = await mcpRpc(failClosed.url, token, {
      jsonrpc: '2.0',
      id: name,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(res.json.result.isError, true, name);
    const err = JSON.parse(res.json.result.content[0].text) as { code: string; status: number };
    assert.equal(err.code, 'PROVIDER_UNCONFIGURED', name);
    assert.equal(err.status, 503, name);
  }

  const demo = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_DEMO_MODE: '1',
  }));
  t.after(() => demo.close());

  const demoCalls: Array<[string, Record<string, unknown>]> = [
    ['hubspot_get_contact', { contact_id: '101' }],
    ['hubspot_search_contacts', { email: 'vip@example.com' }],
    ['hubspot_list_deals', { stage: 'qualifiedtobuy' }],
    ['hubspot_upsert_deal', { external_id: 'ext_1', deal_name: 'Demo Deal', stage: 'closedwon', amount_cents: 10000 }],
    ['hubspot_log_note', { external_id: 'note_1', object_type: 'contact', record_id: '101', body: 'Hello' }],
    ['hubspot_associate_records', { from_type: 'deals', from_id: '1', to_type: 'contacts', to_id: '2', association_type: 'deal_to_contact' }],
    ['google_sheets_read_range', { spreadsheet_id: 'sheet_1', range: 'Orders!A1:C2' }],
    ['google_sheets_append_row', { spreadsheet_id: 'sheet_1', range: 'Orders!A:C', values: ['1', '2', '3'] }],
    ['shipstation_get_shipment', { shipment_id: 'ss_1' }],
    ['shipstation_list_awaiting_shipments', { limit: 10 }],
    ['recharge_get_subscription', { subscription_id: 'sub_1' }],
    ['recharge_skip_charge', { subscription_id: 'sub_1', charge_id: 'chg_1' }],
    ['loop_returns_get_return', { return_id: 'ret_1' }],
    ['loop_returns_approve_return', { return_id: 'ret_1', reason: 'ok' }],
  ];

  for (const [name, args] of demoCalls) {
    const first = await mcpRpc(demo.url, token, {
      jsonrpc: '2.0',
      id: `${name}-1`,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    const second = await mcpRpc(demo.url, token, {
      jsonrpc: '2.0',
      id: `${name}-2`,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(first.json.result.isError, false, `${name}: ${JSON.stringify(first.json.result)}`);
    const out = first.json.result.structuredContent;
    assert.deepEqual(second.json.result.structuredContent, out, `demo output must be deterministic for ${name}`);
    const schema = top25ByName.get(name)!.outputSchema as JsonSchema;
    assert.equal(matchesJsonSchema(out, schema), true, `${name} demo output failed outputSchema: ${JSON.stringify(out)}`);
  }
});

test('AES-256-GCM credentials store supports hex, base64, and scrypt master keys and rejects wrong keys or tampering', () => {
  const payload: SidecarCredentialsPayload = {
    SHOPIFY_SHOP_DOMAIN: 'vault-store.myshopify.com',
    SHOPIFY_ADMIN_ACCESS_TOKEN: 'shpat_vault_secret_123',
    HUBSPOT_ACCESS_TOKEN: 'pat-hubspot-vault-456',
    secrets: {
      'connect:shopify/default': {
        value: 'shpat_vault_secret_123',
        allowedHosts: ['vault-store.myshopify.com'],
      },
    },
  };

  // 1. 64-char hex raw key
  const hexKey = randomBytes(32).toString('hex');
  const hexEnv = sealCredentials(payload, hexKey);
  assert.equal(hexEnv.version, CREDENTIALS_ENVELOPE_VERSION);
  assert.equal(hexEnv.alg, CREDENTIALS_ENVELOPE_ALG);
  assert.equal(hexEnv.kdf, 'raw');
  assert.equal(hexEnv.salt, undefined);
  assert.equal(Buffer.from(hexEnv.iv, 'base64').length, 12);
  assert.equal(Buffer.from(hexEnv.tag, 'base64').length, 16);
  assert.deepEqual(unsealCredentials(hexEnv, hexKey), payload);

  // 2. 32-byte base64 raw key
  const b64Key = randomBytes(32).toString('base64');
  const b64Env = sealCredentials(payload, b64Key);
  assert.equal(b64Env.kdf, 'raw');
  assert.deepEqual(unsealCredentials(b64Env, b64Key), payload);

  // 3. Passphrase -> scrypt with per-file random 16B salt
  const passphrase = 'correct-horse-battery-staple-vault-key';
  const scryptEnv1 = sealCredentials(payload, passphrase);
  const scryptEnv2 = sealCredentials(payload, passphrase);
  assert.equal(scryptEnv1.kdf, 'scrypt');
  assert.equal(Buffer.from(scryptEnv1.salt!, 'base64').length, 16);
  assert.notEqual(scryptEnv1.salt, scryptEnv2.salt);
  assert.notEqual(scryptEnv1.iv, scryptEnv2.iv);
  assert.notEqual(scryptEnv1.ciphertext, scryptEnv2.ciphertext);
  assert.deepEqual(unsealCredentials(scryptEnv1, passphrase), payload);

  // 4. Wrong master keys rejected
  const wrongHex = randomBytes(32).toString('hex');
  assert.throws(() => unsealCredentials(hexEnv, wrongHex), /Failed to decrypt credentials vault/);
  assert.throws(() => unsealCredentials(hexEnv, 'not-a-raw-key'), /invalid master key format/);
  assert.throws(() => unsealCredentials(scryptEnv1, 'wrong-passphrase'), /Failed to decrypt credentials vault/);

  // 5. Tampered ciphertext, tag, iv, salt, version, alg rejected
  const tamperedCases: EncryptedCredentialsEnvelope[] = [
    { ...hexEnv, ciphertext: flipBase64Byte(hexEnv.ciphertext) },
    { ...hexEnv, tag: flipBase64Byte(hexEnv.tag) },
    { ...hexEnv, iv: flipBase64Byte(hexEnv.iv) },
  ];
  for (const tampered of tamperedCases) {
    assert.throws(() => unsealCredentials(tampered, hexKey), /Failed to decrypt credentials vault/);
  }
  assert.throws(
    () => unsealCredentials({ ...scryptEnv1, salt: flipBase64Byte(scryptEnv1.salt!) }, passphrase),
    /Failed to decrypt credentials vault/,
  );
  assert.throws(() => unsealCredentials({ ...hexEnv, version: 2 }, hexKey), /Unsupported credentials envelope version/);
  assert.throws(() => unsealCredentials({ ...hexEnv, alg: 'aes-128-gcm' }, hexKey), /Unsupported credentials envelope algorithm/);
  assert.throws(
    () => sealCredentials(JSON.parse('{"__proto__":{"polluted":"yes"}}') as SidecarCredentialsPayload, hexKey),
    /forbidden key "__proto__"/,
  );
});

test('seal-cli writes mode-0600 vault, fails closed without master key, and live commerce-mcp server loads provider tokens + /api/credentials/resolve secrets from encrypted vault', async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'commerce-mcp-vault-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const plainPath = path.join(tmpDir, 'secrets.plain.json');
  const vaultPath = path.join(tmpDir, 'vault.enc.json');
  const masterKey = randomBytes(32).toString('hex');

  writeFileSync(
    plainPath,
    JSON.stringify({
      SHOPIFY_SHOP_DOMAIN: 'vault-shop.myshopify.com',
      SHOPIFY_ADMIN_ACCESS_TOKEN: 'shpat_from_vault_001',
      HUBSPOT_ACCESS_TOKEN: 'pat-hubspot-from-vault',
      secrets: {
        'connect:shopify/default': {
          value: 'shpat_from_vault_001',
          allowedHosts: ['vault-shop.myshopify.com'],
        },
        'partner.webhook_token': {
          profileSlug: 'store-primary',
          value: 'Bearer partner-vault-secret',
          allowedHosts: ['partner.example.com'],
        },
      },
    }),
    'utf8',
  );

  // CLI fails closed without master key
  assert.throws(
    () => runSealCli(['--in', plainPath, '--out', vaultPath], {}),
    /COMMERCE_MCP_MASTER_KEY is required/,
  );

  const sealed = runSealCli(['--in', plainPath, '--out', vaultPath], { COMMERCE_MCP_MASTER_KEY: masterKey });
  assert.equal(sealed.outPath, vaultPath);
  assert.equal(sealed.kdf, 'raw');
  assert.equal(sealed.envKeyCount, 3);
  assert.equal(sealed.secretCount, 2);

  // Mode must be strictly 0600
  assert.equal(statSync(vaultPath).mode & 0o777, 0o600);

  // Verify encrypted file does not contain plaintext tokens
  const diskText = readFileSync(vaultPath, 'utf8');
  assert.equal(diskText.includes('shpat_from_vault_001'), false);
  assert.equal(diskText.includes('pat-hubspot-from-vault'), false);

  // CLI --verify succeeds
  const verified = runSealCli(['--verify', vaultPath], { COMMERCE_MCP_MASTER_KEY: masterKey });
  assert.equal(verified.envKeyCount, 3);
  assert.equal(verified.secretCount, 2);

  // pnpm/npm script separator "--" is ignored cleanly by parseSealArgs and runSealCli
  assert.deepEqual(parseSealArgs(['--', '--help']), {
    help: true,
    keyEnvName: 'COMMERCE_MCP_MASTER_KEY',
    verifyOnly: false,
  });
  assert.deepEqual(parseSealArgs(['--', '--in', 'a.json', '--out', 'b.enc.json']), {
    help: false,
    inPath: 'a.json',
    outPath: 'b.enc.json',
    keyEnvName: 'COMMERCE_MCP_MASTER_KEY',
    verifyOnly: false,
  });
  const sealedWithSeparator = runSealCli(['--', '--in', plainPath, '--out', vaultPath], {
    COMMERCE_MCP_MASTER_KEY: masterKey,
  });
  assert.equal(sealedWithSeparator.outPath, vaultPath);
  assert.equal(sealedWithSeparator.envKeyCount, 3);
  assert.equal(sealedWithSeparator.secretCount, 2);

  // Fail closed when COMMERCE_MCP_CREDENTIALS_FILE is set without COMMERCE_MCP_MASTER_KEY
  assert.throws(
    () => loadSidecarCredentials({ COMMERCE_MCP_CREDENTIALS_FILE: vaultPath }),
    /COMMERCE_MCP_MASTER_KEY is required/,
  );

  // Explicit non-empty env overrides vault, while empty env ("") falls through to vault
  const { fetchImpl, calls } = makeMockFetch(call => {
    if (call.url.includes('vault-shop.myshopify.com')) {
      assert.equal(call.headers['x-shopify-access-token'], 'shpat_from_vault_001');
      return {
        body: {
          data: {
            order: {
              id: 'gid://shopify/Order/9001',
              name: '#9001',
              email: 'vault@example.com',
              displayFulfillmentStatus: 'UNFULFILLED',
              currentTotalPriceSet: { shopMoney: { amount: '99.00', currencyCode: 'USD' } },
            },
          },
        },
      };
    }
    if (call.url.includes('api.hubapi.com')) {
      // Explicit env override took precedence over vault value!
      assert.equal(call.headers.authorization, 'Bearer pat-hubspot-env-override');
      return { body: { id: '55', properties: { email: 'override@example.com', lifecyclestage: 'lead' } } };
    }
    throw new Error(`Unexpected call ${call.url}`);
  });

  const token = 'vault-live-server-bearer-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_CREDENTIALS_FILE: vaultPath,
    COMMERCE_MCP_MASTER_KEY: masterKey,
    // Simulate Docker Compose empty default var falling through to vault:
    SHOPIFY_SHOP_DOMAIN: '',
    SHOPIFY_ACCESS_TOKEN: '',
    // Explicit non-empty env var overrides vault:
    HUBSPOT_ACCESS_TOKEN: 'pat-hubspot-env-override',
  });
  const handle = createCommerceMcpServer({ ...cfg, fetchImpl });
  assert.ok(handle.registry.configuredProviders.includes('shopify'));
  assert.ok(handle.registry.configuredProviders.includes('hubspot'));

  const started = await startCommerceMcpServer({ ...cfg, fetchImpl });
  t.after(() => started.close());

  // 1. Live Shopify call authenticated using token from encrypted vault
  const shopRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'vault-shopify',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '9001' } },
  });
  assert.equal(shopRes.json.result.isError, false, JSON.stringify(shopRes.json.result));
  assert.equal(shopRes.json.result.structuredContent.order_id, '9001');

  // 2. Live HubSpot call used explicit env override over vault value
  const hsRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'vault-hubspot-override',
    method: 'tools/call',
    params: { name: 'hubspot_get_contact', arguments: { contact_id: '55' } },
  });
  assert.equal(hsRes.json.result.isError, false, JSON.stringify(hsRes.json.result));
  assert.equal(hsRes.json.result.structuredContent.email, 'override@example.com');
  assert.equal(calls.length, 2);

  // 3. /api/credentials/resolve serves vault connect:shopify/default via profile+key AND full key, enforcing allowedHosts
  const byProfileAndKey = await fetch(`${started.url}/api/credentials/resolve`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-archway-org-id': 'org_demo',
      'x-archway-connect-profile': 'shopify',
    },
    body: JSON.stringify({ credentialKey: 'default', targetHost: 'vault-shop.myshopify.com' }),
  });
  assert.equal(byProfileAndKey.status, 200);
  assert.deepEqual(await byProfileAndKey.json(), {
    value: 'shpat_from_vault_001',
    allowedHosts: ['vault-shop.myshopify.com'],
  });

  const byLiteralConnectKey = await fetch(`${started.url}/api/credentials/resolve`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-archway-org-id': 'org_demo',
      'x-archway-connect-profile': 'store-primary',
    },
    body: JSON.stringify({ credentialKey: 'connect:shopify/default', targetHost: 'vault-shop.myshopify.com' }),
  });
  assert.equal(byLiteralConnectKey.status, 200);
  assert.deepEqual(await byLiteralConnectKey.json(), {
    value: 'shpat_from_vault_001',
    allowedHosts: ['vault-shop.myshopify.com'],
  });

  // Wrong host blocked with 403
  const blockedHost = await fetch(`${started.url}/api/credentials/resolve`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-archway-org-id': 'org_demo',
      'x-archway-connect-profile': 'shopify',
    },
    body: JSON.stringify({ credentialKey: 'default', targetHost: 'attacker.example.com' }),
  });
  assert.equal(blockedHost.status, 403);

  // Wrong profile for profile-scoped secret blocked with 404
  const wrongProfile = await fetch(`${started.url}/api/credentials/resolve`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-archway-org-id': 'org_demo',
      'x-archway-connect-profile': 'other-profile',
    },
    body: JSON.stringify({ credentialKey: 'partner.webhook_token', targetHost: 'partner.example.com' }),
  });
  assert.equal(wrongProfile.status, 404);
});

test('AES-256-GCM credentials vault loads SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET and auto-exchanges OAuth tokens', async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'commerce-mcp-vault-oauth-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const vaultPath = path.join(tmpDir, 'shopify-oauth.vault.enc.json');
  const masterKey = randomBytes(32).toString('hex');
  const envelope = sealCredentials(
    {
      SHOPIFY_SHOP_DOMAIN: 'vault-oauth-shop.myshopify.com',
      SHOPIFY_CLIENT_ID: 'vault_client_id_2026',
      SHOPIFY_CLIENT_SECRET: 'vault_client_secret_2026',
    },
    masterKey,
  );
  writeFileSync(vaultPath, JSON.stringify(envelope), 'utf8');

  const { fetchImpl, calls } = makeMockFetch(call => {
    const parsed = new URL(call.url);
    if (parsed.pathname === '/admin/oauth/access_token') {
      const form = new URLSearchParams(call.body ?? '');
      assert.equal(form.get('grant_type'), 'client_credentials');
      assert.equal(form.get('client_id'), 'vault_client_id_2026');
      assert.equal(form.get('client_secret'), 'vault_client_secret_2026');
      return { body: { access_token: 'shpat_vault_oauth_001', expires_in: 86_399 } };
    }
    if (parsed.pathname === '/admin/api/2026-10/graphql.json') {
      assert.equal(call.headers['x-shopify-access-token'], 'shpat_vault_oauth_001');
      return {
        body: {
          data: {
            order: {
              id: 'gid://shopify/Order/9009',
              name: '#9009',
              email: 'vault-oauth@example.com',
              displayFulfillmentStatus: 'UNFULFILLED',
              currentTotalPriceSet: { shopMoney: { amount: '55.00', currencyCode: 'USD' } },
            },
          },
        },
      };
    }
    throw new Error(`Unexpected call: ${call.url}`);
  });

  const token = 'vault-oauth-bearer-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_CREDENTIALS_FILE: vaultPath,
    COMMERCE_MCP_MASTER_KEY: masterKey,
    SHOPIFY_SHOP_DOMAIN: '',
    SHOPIFY_CLIENT_ID: '',
    SHOPIFY_CLIENT_SECRET: '',
  });
  const started = await startCommerceMcpServer({ ...cfg, fetchImpl });
  t.after(() => started.close());

  const res = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'vault-oauth-order',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '9009' } },
  });
  assert.equal(res.json.result.isError, false, JSON.stringify(res.json.result));
  assert.equal(res.json.result.structuredContent.order_id, '9009');
  assert.equal(calls.length, 2);
});

test('loop_returns_get_return separates Loop internal order_id from Shopify provider_order_id and preserves 64-bit numeric IDs losslessly', async (t) => {
  const { fetchImpl } = makeMockFetch(call => {
    const parsed = new URL(call.url);
    assert.equal(parsed.pathname, '/api/v1/warehouse/return/details');
    const id = parsed.searchParams.get('return_id');
    if (id === '44') {
      return { body: { id: 44, state: 'open' } };
    }
    if (id === '45') {
      return { body: { id: 45, state: 'open', order_name: '#999', order_number: 999 } };
    }
    if (id === '46') {
      return { body: { id: 46, state: 'open', order_id: 3838173, provider_order_id: '5678901234' } };
    }
    if (id === '47') {
      return { body: { id: 47, state: 'open', order_id: 3838174, shopify_order_id: '5678905678' } };
    }
    if (id === '48') {
      // Loop internal order_id present, provider_order_id explicitly null: MUST NEVER leak 3838173 as Shopify order_id!
      return { body: { id: 48, state: 'open', order_id: 3838173, provider_order_id: null } };
    }
    if (id === '49') {
      // Raw JSON text with 64-bit integer literal provider_order_id exceeding Number.MAX_SAFE_INTEGER
      return { body: '{"id":49,"state":"open","order_id":3838173,"provider_order_id":9007199254740993}' };
    }
    throw new Error(`Unexpected return_id: ${id}`);
  });

  const token = 'p0-7-loop-returns-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    LOOP_RETURNS_API_KEY: 'loop_key_p07',
  });
  const started = await startCommerceMcpServer({ ...cfg, fetchImpl });
  t.after(() => started.close());

  const schema = top25ByName.get('loop_returns_get_return')!.outputSchema as JsonSchema;

  const callGet = async (returnId: string) => {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `lr-${returnId}`,
      method: 'tools/call',
      params: { name: 'loop_returns_get_return', arguments: { return_id: returnId } },
    });
    assert.equal(res.json.result.isError, false, JSON.stringify(res.json.result));
    const out = res.json.result.structuredContent;
    assert.equal(matchesJsonSchema(out, schema), true, JSON.stringify(out));
    return out;
  };

  // Exact P0-7 probe: { id: 44, state: 'open' } -> return_id === '44' and order_id/provider_order_id/loop_order_id === null
  const noOrder = await callGet('44');
  assert.deepEqual(noOrder, {
    return_id: '44',
    order_id: null,
    provider_order_id: null,
    loop_order_id: null,
    state: 'open',
  });

  // order_name / order_number must NEVER be fabricated into order_id
  const nameOnly = await callGet('45');
  assert.deepEqual(nameOnly, {
    return_id: '45',
    order_id: null,
    provider_order_id: null,
    loop_order_id: null,
    state: 'open',
  });

  // Explicit provider_order_id and shopify_order_id ARE separated cleanly from Loop internal order_id
  const withProvider = await callGet('46');
  assert.deepEqual(withProvider, {
    return_id: '46',
    order_id: '5678901234',
    provider_order_id: '5678901234',
    loop_order_id: '3838173',
    state: 'open',
  });

  const withShopify = await callGet('47');
  assert.deepEqual(withShopify, {
    return_id: '47',
    order_id: '5678905678',
    provider_order_id: '5678905678',
    loop_order_id: '3838174',
    state: 'open',
  });

  // Astra 6.3 v5 P0-2: Loop internal order_id 3838173 with provider_order_id: null MUST NOT leak into order_id
  const loopInternalOnly = await callGet('48');
  assert.deepEqual(loopInternalOnly, {
    return_id: '48',
    order_id: null,
    provider_order_id: null,
    loop_order_id: '3838173',
    state: 'open',
  });

  // Astra 6.3 v5 P0-2: 64-bit JSON integer provider_order_id 9007199254740993 MUST be preserved verbatim (NEVER rounded to 9007199254740992)
  const big64 = await callGet('49');
  assert.deepEqual(big64, {
    return_id: '49',
    order_id: '9007199254740993',
    provider_order_id: '9007199254740993',
    loop_order_id: '3838173',
    state: 'open',
  });
});

test('Astra 6.3 v8 P1-4: loop_returns_get_return rejects empty bodies, mismatched return IDs, and failure envelopes with UPSTREAM_ERROR', async (t) => {
  const responsesById: Record<string, unknown> = {
    '42_empty': {},
    '42_mismatch': { return: { id: '999', provider_order_id: 123 } },
    '42_success_false': { success: false, provider_order_id: 123 },
    '42_ok_false': { ok: false, id: '42_ok_false', provider_order_id: 123 },
    '42_errors': { errors: { message: 'Return not found' } },
    '42_refused_state': { id: '42_refused_state', state: 'error', provider_order_id: 123 },
    '42_non_object': null,
  };

  const { fetchImpl } = makeMockFetch(call => {
    const parsed = new URL(call.url);
    assert.equal(parsed.pathname, '/api/v1/warehouse/return/details');
    const id = parsed.searchParams.get('return_id') ?? '';
    assert.ok(Object.prototype.hasOwnProperty.call(responsesById, id), `unexpected return_id: ${id}`);
    return { status: 200, body: responsesById[id] };
  });

  const token = 'astra-v8-p1-4-loop-get-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    LOOP_RETURNS_API_KEY: 'loop_key_p14',
  });
  const started = await startCommerceMcpServer({ ...cfg, fetchImpl });
  t.after(() => started.close());

  for (const returnId of Object.keys(responsesById)) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `p14-${returnId}`,
      method: 'tools/call',
      params: { name: 'loop_returns_get_return', arguments: { return_id: returnId } },
    });
    assert.equal(res.status, 200, returnId);
    assert.equal(res.json.result.isError, true, `expected UPSTREAM_ERROR for ${returnId}`);
    const err = JSON.parse(res.json.result.content[0].text) as { code: string; provider: string };
    assert.equal(err.code, 'UPSTREAM_ERROR', returnId);
    assert.equal(err.provider, 'loop_returns', returnId);
  }
});

test('shopify_get_inventory_data paginates inventoryLevels across 25+ locations and flags cap truncation', async (t) => {
  const schema = top25ByName.get('shopify_get_inventory_data')!.outputSchema as JsonSchema;

  // Case 1: 2-page fixture where page 1 has 30 locations with 0 stock (hasNextPage: true)
  // and page 2 has 5 locations holding 12 total available units -> must sum all pages cleanly.
  const multiPageQueries: string[] = [];
  const { fetchImpl: multiPageFetch } = makeMockFetch(call => {
    const parsedBody = JSON.parse(call.body ?? '{}') as { query: string; variables: Record<string, unknown> };
    multiPageQueries.push(parsedBody.query);
    if (parsedBody.query.includes('query GetInventoryData')) {
      assert.match(parsedBody.query, /inventoryLevels\(first:\s*100\)/);
      assert.match(parsedBody.query, /pageInfo\s*\{\s*hasNextPage\s+endCursor\s*\}/);
      const page1Edges = Array.from({ length: 30 }, (_, idx) => ({
        node: {
          id: `gid://shopify/InventoryLevel/${idx + 1}`,
          location: { id: `gid://shopify/Location/${1000 + idx}`, name: `Store-${idx + 1}` },
          quantities: [{ name: 'available', quantity: 0 }],
        },
      }));
      return {
        body: {
          data: {
            inventoryItems: {
              edges: [{
                node: {
                  id: 'gid://shopify/InventoryItem/9901',
                  sku: 'MULTI-LOC-SKU',
                  tracked: true,
                  inventoryLevels: {
                    edges: page1Edges,
                    pageInfo: { hasNextPage: true, endCursor: 'lvl_cursor_page_2' },
                  },
                },
              }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }
    if (parsedBody.query.includes('query GetInventoryItemLevels')) {
      assert.equal(parsedBody.variables.id, 'gid://shopify/InventoryItem/9901');
      assert.equal(parsedBody.variables.after, 'lvl_cursor_page_2');
      const page2Counts = [0, 3, 4, 0, 5];
      return {
        body: {
          data: {
            inventoryItem: {
              id: 'gid://shopify/InventoryItem/9901',
              inventoryLevels: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: page2Counts.map((qty, idx) => ({
                  id: `gid://shopify/InventoryLevel/${31 + idx}`,
                  location: { id: `gid://shopify/Location/${2000 + idx}`, name: `Warehouse-${idx + 1}` },
                  quantities: [{ name: 'available', quantity: qty }],
                })),
              },
            },
          },
        },
      };
    }
    throw new Error(`Unexpected GraphQL query: ${parsedBody.query}`);
  });

  const token = 'astra-7-1-inventory-pagination-token-0123456789';
  const multiCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'multiloc.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_multiloc_001',
  });
  const multiServer = await startCommerceMcpServer({ ...multiCfg, fetchImpl: multiPageFetch });
  t.after(() => multiServer.close());

  const multiRes = await mcpRpc(multiServer.url, token, {
    jsonrpc: '2.0',
    id: 'inv-multi-page',
    method: 'tools/call',
    params: { name: 'shopify_get_inventory_data', arguments: { query: 'sku:MULTI-LOC-SKU' } },
  });
  assert.equal(multiRes.status, 200);
  assert.equal(multiRes.json.result.isError, false, JSON.stringify(multiRes.json.result));
  const multiOut = multiRes.json.result.structuredContent as {
    inventory_items: Array<{ sku: string; total_available: number; inventory_levels: unknown[] }>;
    locations_complete: boolean;
    truncated: boolean;
  };
  assert.equal(matchesJsonSchema(multiOut, schema), true, JSON.stringify(multiOut));
  assert.equal(multiPageQueries.length, 2);
  assert.equal(multiOut.inventory_items.length, 1);
  assert.equal(multiOut.inventory_items[0]!.total_available, 12);
  assert.equal(multiOut.inventory_items[0]!.inventory_levels.length, 35);
  assert.equal(multiOut.locations_complete, true);
  assert.equal(multiOut.truncated, false);

  // Case 2: Bounded safety cap (20 pages) hit while hasNextPage remains true ->
  // stops cleanly at 20 pages and flags locations_complete: false, truncated: true.
  let capPageCalls = 0;
  const { fetchImpl: capFetch } = makeMockFetch(call => {
    capPageCalls += 1;
    const parsedBody = JSON.parse(call.body ?? '{}') as { query: string; variables: Record<string, unknown> };
    if (parsedBody.query.includes('query GetInventoryData')) {
      return {
        body: {
          data: {
            inventoryItems: {
              edges: [{
                node: {
                  id: 'gid://shopify/InventoryItem/9902',
                  sku: 'MEGA-CHAIN-SKU',
                  tracked: true,
                  inventoryLevels: {
                    edges: [{
                      node: {
                        id: 'gid://shopify/InventoryLevel/p1',
                        location: { id: 'gid://shopify/Location/3001', name: 'Loc-1' },
                        quantities: [{ name: 'available', quantity: 2 }],
                      },
                    }],
                    pageInfo: { hasNextPage: true, endCursor: 'cap_cursor_1' },
                  },
                },
              }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }
    if (parsedBody.query.includes('query GetInventoryItemLevels')) {
      return {
        body: {
          data: {
            inventoryItem: {
              id: 'gid://shopify/InventoryItem/9902',
              inventoryLevels: {
                pageInfo: { hasNextPage: true, endCursor: `cap_cursor_${capPageCalls}` },
                nodes: [{
                  id: `gid://shopify/InventoryLevel/p${capPageCalls}`,
                  location: { id: `gid://shopify/Location/${3000 + capPageCalls}`, name: `Loc-${capPageCalls}` },
                  quantities: [{ name: 'available', quantity: 2 }],
                }],
              },
            },
          },
        },
      };
    }
    throw new Error(`Unexpected GraphQL query: ${parsedBody.query}`);
  });

  const capServer = await startCommerceMcpServer({ ...multiCfg, fetchImpl: capFetch });
  t.after(() => capServer.close());

  const capRes = await mcpRpc(capServer.url, token, {
    jsonrpc: '2.0',
    id: 'inv-cap-hit',
    method: 'tools/call',
    params: { name: 'shopify_get_inventory_data', arguments: { query: 'sku:MEGA-CHAIN-SKU' } },
  });
  assert.equal(capRes.status, 200);
  assert.equal(capRes.json.result.isError, false, JSON.stringify(capRes.json.result));
  const capOut = capRes.json.result.structuredContent as {
    inventory_items: Array<{ total_available: number; inventory_levels: unknown[] }>;
    locations_complete: boolean;
    truncated: boolean;
  };
  assert.equal(matchesJsonSchema(capOut, schema), true, JSON.stringify(capOut));
  assert.equal(capPageCalls, 20, 'pagination must stop at the 20-page safety cap');
  assert.equal(capOut.inventory_items[0]!.inventory_levels.length, 20);
  assert.equal(capOut.inventory_items[0]!.total_available, 40);
  assert.equal(capOut.locations_complete, false);
  assert.equal(capOut.truncated, true);
});

test('slack_post_message coalesces concurrent duplicate deliveries into one upstream HTTP call and cleans up failed in-flight entries', async (t) => {
  let upstreamCalls = 0;
  let failNext = false;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    assert.ok(url.endsWith('/chat.postMessage'), `Unexpected URL: ${url}`);
    upstreamCalls += 1;
    const callNumber = upstreamCalls;
    // Delay upstream response so both concurrent requests are guaranteed to overlap in-flight
    await new Promise(resolve => setTimeout(resolve, 40));
    if (failNext) {
      return new Response(JSON.stringify({ ok: false, error: 'service_unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { channel: string };
    return new Response(
      JSON.stringify({ ok: true, channel: body.channel, ts: `1735689600.${String(callNumber).padStart(6, '0')}` }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const token = 'astra-7-2-slack-coalescing-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SLACK_BOT_TOKEN: 'xoxb-concurrent-test-token',
  });
  const started = await startCommerceMcpServer({ ...cfg, fetchImpl });
  t.after(() => started.close());

  const post = (id: string, key: string) =>
    mcpRpc(
      started.url,
      token,
      {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'slack_post_message', arguments: { channel: '#ops-alerts', text: 'Order #5001 held' } },
      },
      { 'idempotency-key': key },
    );

  // Two concurrent calls on a fresh handler instance with identical idempotency_key -> ONE upstream HTTP call
  const [res1, res2] = await Promise.all([post('c1', 'slack-race-key-1'), post('c2', 'slack-race-key-1')]);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  assert.equal(res1.json.result.isError, false);
  assert.equal(res2.json.result.isError, false);
  assert.equal(upstreamCalls, 1, 'concurrent duplicate calls must coalesce into one upstream Slack POST');
  assert.deepEqual(res1.json.result.structuredContent, res2.json.result.structuredContent);

  // Subsequent sequential call hits the TTL cache -> still ONE upstream HTTP call
  const res3 = await post('c3', 'slack-race-key-1');
  assert.equal(res3.json.result.isError, false);
  assert.equal(upstreamCalls, 1);
  assert.deepEqual(res3.json.result.structuredContent, res1.json.result.structuredContent);

  // Failure cleanup: transient 503 coalesces and evicts in-flight entry in finally so retry succeeds cleanly
  failNext = true;
  const [fail1, fail2] = await Promise.all([post('f1', 'slack-fail-retry-key'), post('f2', 'slack-fail-retry-key')]);
  assert.equal(fail1.json.result.isError, true);
  assert.equal(fail2.json.result.isError, true);
  assert.equal(upstreamCalls, 2);

  failNext = false;
  const recovered = await post('f3', 'slack-fail-retry-key');
  assert.equal(recovered.json.result.isError, false, JSON.stringify(recovered.json.result));
  assert.equal(upstreamCalls, 3);
  assert.equal(recovered.json.result.structuredContent.ok, true);
});

test('loop_returns_approve_return fails closed with UPSTREAM_ERROR on HTTP 200 refusals and accepts explicit approval statuses', async (t) => {
  const responsesById: Record<string, unknown> = {
    ret_flagged_err: {
      errors: {
        message: 'Return is open and therefore cannot be processed.',
        code: 'UNPROCESSABLE_FLAGGED_RETURN',
      },
    },
    ret_false: false,
    ret_success_false: { success: false, message: 'Cannot process return' },
    ret_approved_false: { approved: false },
    ret_error_str: { error: 'Return already closed' },
    ret_status_refused: { status: 'refused' },
    ret_state_rejected: { state: 'rejected' },
    ret_empty_obj: {},
    ret_null: null,
    ret_array: ['ok'],
    ret_state_open: { id: 'ret_state_open', state: 'open' },
    ret_contradictory_return: { status: 'ok', return: { state: 'rejected' } },
    ret_contradictory_data: { status: 'ok', data: { state: 'failed' } },
    ret_contradictory_flag: { status: 'ok', return: { approved: false } },
    ret_contradictory_open: { status: 'ok', return: { state: 'open' } },
    ret_id_mismatch: { id: 'ret_other', state: 'approved' },
    ret_bare_true: true,
    ret_ok_approved: { id: 'ret_ok_approved', state: 'approved' },
    ret_ok_closed: { id: 'ret_ok_closed', state: 'closed' },
    ret_ok_processing: { id: 'ret_ok_processing', state: 'processing' },
    ret_ok_queued: { id: 'ret_ok_queued', state: 'queued' },
    ret_ok_flag: { approved: true },
    ret_ok_status: { status: 'ok' },
  };

  const { fetchImpl } = makeMockFetch(call => {
    const parsed = new URL(call.url);
    const match = /^\/api\/v1\/warehouse\/return\/([^/]+)\/process$/.exec(parsed.pathname);
    assert.ok(match, `unexpected Loop URL: ${call.url}`);
    const returnId = decodeURIComponent(match[1]!);
    assert.ok(Object.prototype.hasOwnProperty.call(responsesById, returnId), `unexpected return_id: ${returnId}`);
    return { status: 200, body: responsesById[returnId] };
  });

  const token = 'loop-approve-refusal-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    LOOP_RETURNS_API_KEY: 'loop_key_refusal',
    KLAVIYO_API_KEY: 'pk_default_rev_check',
  });
  assert.equal(cfg.providers.klaviyo?.revision, '2026-07-15');
  assert.equal(cfg.providers.loop_returns?.apiVersion, '2026-07');
  assert.equal(cfg.providers.loop_returns?.baseUrl, 'https://api.loopreturns.com/api/v1');

  const versionedLoopCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    LOOP_RETURNS_API_KEY: 'loop_key_versioned',
    LOOP_RETURNS_API_VERSION: '2026-07',
  });
  assert.equal(versionedLoopCfg.providers.loop_returns?.apiVersion, '2026-07');
  assert.equal(versionedLoopCfg.providers.loop_returns?.baseUrl, 'https://api.loopreturns.com/api/2026-07');

  const started = await startCommerceMcpServer({ ...cfg, fetchImpl });
  t.after(() => started.close());

  const schema = top25ByName.get('loop_returns_approve_return')!.outputSchema as JsonSchema;

  // Refusals delivered with HTTP 200 MUST throw UPSTREAM_ERROR and NEVER fabricate approved: true
  const refusalIds = [
    'ret_flagged_err',
    'ret_false',
    'ret_success_false',
    'ret_approved_false',
    'ret_error_str',
    'ret_status_refused',
    'ret_state_rejected',
    'ret_empty_obj',
    'ret_null',
    'ret_array',
    'ret_state_open',
    'ret_contradictory_return',
    'ret_contradictory_data',
    'ret_contradictory_flag',
    'ret_contradictory_open',
    'ret_id_mismatch',
  ];
  for (const returnId of refusalIds) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `refuse-${returnId}`,
      method: 'tools/call',
      params: { name: 'loop_returns_approve_return', arguments: { return_id: returnId } },
    });
    assert.equal(res.status, 200, returnId);
    assert.equal(res.json.result.isError, true, `expected UPSTREAM_ERROR for ${returnId}`);
    const err = JSON.parse(res.json.result.content[0].text) as { code: string; message: string; provider: string };
    assert.equal(err.code, 'UPSTREAM_ERROR', returnId);
    assert.equal(err.provider, 'loop_returns', returnId);
    if (returnId === 'ret_flagged_err') {
      assert.match(err.message, /UNPROCESSABLE_FLAGGED_RETURN/);
      assert.match(err.message, /Return is open and therefore cannot be processed/);
    }
  }

  // Accepted approval responses distinguish async queued acknowledgements from confirmed approval completion
  const acceptedCases: Array<[string, Record<string, unknown>]> = [
    ['ret_bare_true', { return_id: 'ret_bare_true', approved: false, approval_requested: true, status: 'requested' }],
    ['ret_ok_approved', { return_id: 'ret_ok_approved', approved: true, status: 'approved' }],
    ['ret_ok_closed', { return_id: 'ret_ok_closed', approved: true, status: 'closed' }],
    ['ret_ok_processing', { return_id: 'ret_ok_processing', approved: false, approval_requested: true, status: 'processing' }],
    ['ret_ok_queued', { return_id: 'ret_ok_queued', approved: false, approval_requested: true, status: 'queued' }],
    ['ret_ok_flag', { return_id: 'ret_ok_flag', approved: true }],
    ['ret_ok_status', { return_id: 'ret_ok_status', approved: true, status: 'ok' }],
  ];
  for (const [returnId, expected] of acceptedCases) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `accept-${returnId}`,
      method: 'tools/call',
      params: { name: 'loop_returns_approve_return', arguments: { return_id: returnId } },
    });
    assert.equal(res.json.result.isError, false, `${returnId}: ${JSON.stringify(res.json.result)}`);
    assert.deepEqual(res.json.result.structuredContent, expected, returnId);
    assert.equal(matchesJsonSchema(res.json.result.structuredContent, schema), true, returnId);
  }
});

test('recharge_skip_charge serializes 64-bit integer subscription_id losslessly without Number precision loss', async (t) => {
  const rawBodies: string[] = [];
  const { fetchImpl } = makeMockFetch(call => {
    const parsed = new URL(call.url);
    assert.equal(call.method, 'POST');
    assert.equal(parsed.pathname, '/charges/123/skip');
    rawBodies.push(call.body ?? '');
    return { body: '{"charge":{"id":123,"status":"SKIPPED"}}' };
  });

  const token = 'recharge-64bit-skip-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    RECHARGE_API_TOKEN: 'rc_64bit_test',
  });
  const started = await startCommerceMcpServer({ ...cfg, fetchImpl });
  t.after(() => started.close());

  const bigRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'rc-big64',
    method: 'tools/call',
    params: {
      name: 'recharge_skip_charge',
      arguments: { charge_id: '123', subscription_id: '9007199254740993' },
    },
  });
  assert.equal(bigRes.json.result.isError, false, JSON.stringify(bigRes.json.result));
  assert.deepEqual(bigRes.json.result.structuredContent, { charge_id: '123', skipped: true });
  assert.equal(rawBodies[0], '{"purchase_item_ids":[9007199254740993]}');
  assert.equal(rawBodies[0]!.includes('9007199254740992'), false);

  // Non-numeric and leading-zero IDs serialize as safely JSON-escaped strings
  const strRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'rc-str',
    method: 'tools/call',
    params: {
      name: 'recharge_skip_charge',
      arguments: { charge_id: '123', subscription_id: 'sub_"alpha"' },
    },
  });
  assert.equal(strRes.json.result.isError, false, JSON.stringify(strRes.json.result));
  assert.equal(rawBodies[1], '{"purchase_item_ids":["sub_\\"alpha\\""]}');

  const leadingZeroRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'rc-leading-zero',
    method: 'tools/call',
    params: {
      name: 'recharge_skip_charge',
      arguments: { charge_id: '123', subscription_id: '00123' },
    },
  });
  assert.equal(leadingZeroRes.json.result.isError, false, JSON.stringify(leadingZeroRes.json.result));
  assert.equal(rawBodies[2], '{"purchase_item_ids":["00123"]}');
});

test('recharge_skip_charge fails closed with UPSTREAM_ERROR on empty, refused, mismatched-id, or unconfirmed HTTP 200 bodies and reports queued honestly', async (t) => {
  const responsesByChargeId: Record<string, unknown> = {
    chg_empty: {},
    chg_null: null,
    chg_false: false,
    chg_success_false: { success: false, message: 'Unable to skip charge' },
    chg_skipped_false: { skipped: false },
    chg_errors: { errors: 'Charge is already processed' },
    chg_nested_error: { charge: { id: 'chg_nested_error', status: 'error' } },
    chg_nested_failed: { charge: { id: 'chg_nested_failed', status: 'failed' } },
    chg_nested_declined: { charge: { id: 'chg_nested_declined', status: 'declined' } },
    chg_empty_charge: { charge: {} },
    chg_unrecognized: { foo: 'bar' },
    chg_status_unknown: { status: 'unknown' },
    '42_id_mismatch': { charge: { id: 999, status: 'queued' } },
    '42_charge_id_top_mismatch': { charge_id: 999, status: 'skipped' },
    '42_charge_id_nested_mismatch': { charge: { charge_id: 999, status: 'skipped' } },
    '42_contradictory_charge_id': { id: '42_contradictory_charge_id', charge_id: 999, status: 'skipped' },
    '42': { charge: { id: 42, status: 'queued' } },
    '43': { charge: { id: 43, status: 'skipped' } },
    '44': { charge: { id: 44, status: 'queued', skipped_purchase_item_ids: [456] } },
    '45': { charge: { id: 45, status: 'queued', line_items: [{ purchase_item_id: 456, status: 'skipped' }] } },
  };

  const { fetchImpl } = makeMockFetch(call => {
    const parsed = new URL(call.url);
    const match = /^\/charges\/([^/]+)\/skip$/.exec(parsed.pathname);
    assert.ok(match, `unexpected Recharge URL: ${call.url}`);
    const chargeId = decodeURIComponent(match[1]!);
    assert.ok(Object.prototype.hasOwnProperty.call(responsesByChargeId, chargeId), `unexpected charge_id: ${chargeId}`);
    return { status: 200, body: responsesByChargeId[chargeId] };
  });

  const token = 'recharge-skip-validation-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    RECHARGE_API_TOKEN: 'rc_skip_val_test',
  });
  const started = await startCommerceMcpServer({ ...cfg, fetchImpl });
  t.after(() => started.close());

  for (const chargeId of [
    'chg_empty',
    'chg_null',
    'chg_false',
    'chg_success_false',
    'chg_skipped_false',
    'chg_errors',
    'chg_nested_error',
    'chg_nested_failed',
    'chg_nested_declined',
    'chg_empty_charge',
    'chg_unrecognized',
    'chg_status_unknown',
    '42_id_mismatch',
    '42_charge_id_top_mismatch',
    '42_charge_id_nested_mismatch',
    '42_contradictory_charge_id',
  ]) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `rc-refuse-${chargeId}`,
      method: 'tools/call',
      params: { name: 'recharge_skip_charge', arguments: { charge_id: chargeId, subscription_id: '456' } },
    });
    assert.equal(res.status, 200, chargeId);
    assert.equal(res.json.result.isError, true, `expected UPSTREAM_ERROR for ${chargeId}`);
    const err = JSON.parse(res.json.result.content[0].text) as { code: string; provider: string; message: string };
    assert.equal(err.code, 'UPSTREAM_ERROR', chargeId);
    assert.equal(err.provider, 'recharge', chargeId);
    if (chargeId === 'chg_status_unknown') {
      assert.match(err.message, /did not confirm charge skip/i);
    }
  }

  // Valid charge ID still queued without explicit skip confirmation -> honest skipped: false
  const queuedRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'rc-queued-unconfirmed',
    method: 'tools/call',
    params: { name: 'recharge_skip_charge', arguments: { charge_id: '42', subscription_id: '456' } },
  });
  assert.equal(queuedRes.json.result.isError, false, JSON.stringify(queuedRes.json.result));
  assert.deepEqual(queuedRes.json.result.structuredContent, { charge_id: '42', skipped: false });

  // Explicit status: 'skipped' or partial purchase_item_ids confirmation -> skipped: true
  for (const chargeId of ['43', '44', '45']) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `rc-ok-${chargeId}`,
      method: 'tools/call',
      params: { name: 'recharge_skip_charge', arguments: { charge_id: chargeId, subscription_id: '456' } },
    });
    assert.equal(res.json.result.isError, false, `${chargeId}: ${JSON.stringify(res.json.result)}`);
    assert.deepEqual(res.json.result.structuredContent, { charge_id: chargeId, skipped: true }, chargeId);
  }
});

test('recharge_get_subscription and recharge_skip_charge reject mismatched id/subscription_id/charge_id with UPSTREAM_ERROR', async (t) => {
  const { fetchImpl } = makeMockFetch(call => {
    const parsed = new URL(call.url);
    if (call.method === 'GET' && parsed.pathname === '/subscriptions/rc_sub_801') {
      return { status: 200, body: { subscription: { id: 999, status: 'active' } } };
    }
    if (call.method === 'GET' && parsed.pathname === '/subscriptions/801_sub_id_mismatch') {
      return { status: 200, body: { subscription: { subscription_id: 999, status: 'active' } } };
    }
    if (call.method === 'GET' && parsed.pathname === '/subscriptions/801_top_id_mismatch') {
      return { status: 200, body: { id: 999, subscription: { id: '801_top_id_mismatch', status: 'active' } } };
    }
    if (call.method === 'GET' && parsed.pathname === '/subscriptions/801_missing_id') {
      return { status: 200, body: { subscription: { status: 'active' } } };
    }
    if (call.method === 'POST' && parsed.pathname === '/charges/42/skip') {
      return { status: 200, body: { charge_id: 999, status: 'skipped' } };
    }
    if (call.method === 'POST' && parsed.pathname === '/charges/42_top_sub_mismatch/skip') {
      return { status: 200, body: { charge_id: '42_top_sub_mismatch', subscription_id: 999, status: 'skipped' } };
    }
    if (call.method === 'POST' && parsed.pathname === '/charges/42_nested_sub_mismatch/skip') {
      return { status: 200, body: { charge: { id: '42_nested_sub_mismatch', subscription_id: 999, status: 'skipped' } } };
    }
    if (call.method === 'POST' && parsed.pathname === '/charges/42_conflicting_sub/skip') {
      return {
        status: 200,
        body: {
          subscription_id: 801,
          charge: { id: '42_conflicting_sub', subscription_id: 999, status: 'skipped' },
        },
      };
    }
    if (call.method === 'POST' && parsed.pathname === '/charges/42_matching_sub/skip') {
      return {
        status: 200,
        body: {
          subscription_id: 801,
          charge: { id: '42_matching_sub', subscription_id: 801, status: 'skipped' },
        },
      };
    }
    throw new Error(`unexpected Recharge request: ${call.method} ${call.url}`);
  });

  const token = 'recharge-id-mismatch-validation-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    RECHARGE_API_TOKEN: 'rc_id_mismatch_test',
  });
  const started = await startCommerceMcpServer({ ...cfg, fetchImpl });
  t.after(() => started.close());

  for (const subId of ['rc_sub_801', '801_sub_id_mismatch', '801_top_id_mismatch', '801_missing_id']) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `sub-mismatch-${subId}`,
      method: 'tools/call',
      params: { name: 'recharge_get_subscription', arguments: { subscription_id: subId } },
    });
    assert.equal(res.json.result.isError, true, subId);
    const err = JSON.parse(res.json.result.content[0].text) as { code: string; provider: string };
    assert.equal(err.code, 'UPSTREAM_ERROR', subId);
    assert.equal(err.provider, 'recharge', subId);
  }

  for (const chargeId of ['42', '42_top_sub_mismatch', '42_nested_sub_mismatch', '42_conflicting_sub']) {
    const skipRes = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `charge-mismatch-${chargeId}`,
      method: 'tools/call',
      params: { name: 'recharge_skip_charge', arguments: { charge_id: chargeId, subscription_id: '801' } },
    });
    assert.equal(skipRes.json.result.isError, true, chargeId);
    const skipErr = JSON.parse(skipRes.json.result.content[0].text) as { code: string; provider: string };
    assert.equal(skipErr.code, 'UPSTREAM_ERROR', chargeId);
    assert.equal(skipErr.provider, 'recharge', chargeId);
  }

  const okRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'charge-match-42',
    method: 'tools/call',
    params: { name: 'recharge_skip_charge', arguments: { charge_id: '42_matching_sub', subscription_id: '801' } },
  });
  assert.notEqual(okRes.json.result.isError, true);
  assert.deepEqual(okRes.json.result.structuredContent, { charge_id: '42_matching_sub', skipped: true });
});

test('gorgias_create_ticket sends messages[0].sender.email and fails closed with UPSTREAM_ERROR when response omits ticket id', async (t) => {
  const receivedBodies: Array<Record<string, unknown>> = [];
  let responseBody: unknown = { id: 551, subject: 'Return inquiry', status: 'open' };

  const { fetchImpl } = makeMockFetch(call => {
    const parsed = new URL(call.url);
    assert.equal(call.method, 'POST');
    assert.equal(parsed.pathname, '/api/tickets');
    receivedBodies.push(JSON.parse(call.body ?? '{}') as Record<string, unknown>);
    return { status: 200, body: responseBody };
  });

  const token = 'gorgias-sender-and-id-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    GORGIAS_DOMAIN: 'acme-help',
    GORGIAS_EMAIL: 'ops@acme.test',
    GORGIAS_API_KEY: 'gorgias_test_key',
  });
  const started = await startCommerceMcpServer({ ...cfg, fetchImpl });
  t.after(() => started.close());

  const okRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'gorgias-ok',
    method: 'tools/call',
    params: {
      name: 'gorgias_create_ticket',
      arguments: {
        customer_email: 'shopper@example.com',
        subject: 'Return inquiry',
        body: 'Please help with my return.',
      },
    },
  });
  assert.equal(okRes.json.result.isError, false, JSON.stringify(okRes.json.result));
  assert.deepEqual(okRes.json.result.structuredContent, {
    ticket_id: '551',
    subject: 'Return inquiry',
    status: 'open',
  });

  const outbound = receivedBodies[0] as {
    customer: { email: string };
    messages: Array<{ from_agent: boolean; sender?: { email?: string }; source?: { from?: { address?: string } } }>;
  };
  assert.equal(outbound.customer.email, 'shopper@example.com');
  assert.equal(outbound.messages[0]!.from_agent, false);
  assert.deepEqual(outbound.messages[0]!.sender, { email: 'shopper@example.com' });
  assert.deepEqual(outbound.messages[0]!.source, { from: { address: 'shopper@example.com' } });

  // Missing or blank ticket id on HTTP 200 MUST throw UPSTREAM_ERROR instead of returning "ticket_new"
  for (const badBody of [{}, { id: '' }, { id: '   ' }, { id: null }]) {
    responseBody = badBody;
    const badRes = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `gorgias-bad-${JSON.stringify(badBody)}`,
      method: 'tools/call',
      params: {
        name: 'gorgias_create_ticket',
        arguments: {
          customer_email: 'shopper@example.com',
          subject: 'Return inquiry',
          body: 'Please help with my return.',
        },
      },
    });
    assert.equal(badRes.json.result.isError, true, JSON.stringify(badBody));
    const err = JSON.parse(badRes.json.result.content[0].text) as { code: string; message: string; provider: string };
    assert.equal(err.code, 'UPSTREAM_ERROR', JSON.stringify(badBody));
    assert.equal(err.provider, 'gorgias', JSON.stringify(badBody));
    assert.match(err.message, /missing ticket id/i);
  }
});
