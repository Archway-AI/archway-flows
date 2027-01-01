import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CONNECT_TOOL_DIGEST_ALGORITHM,
  computeToolDigest,
  exportTop25ConnectTools,
  generateConnectPackFromOpenApi,
  matchesJsonSchema,
  type JsonSchema,
} from '@archwayai/flows-extensions';
import {
  loadCommerceMcpConfigFromEnv,
  startCommerceMcpServer,
  type StartedCommerceMcpServer,
} from '../dist/index.js';

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

async function startStubHttpServer(
  handler: (req: RecordedRequest) => { readonly status?: number; readonly body: unknown },
): Promise<{ readonly url: string; readonly requests: RecordedRequest[]; readonly close: () => Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const record: RecordedRequest = {
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    };
    requests.push(record);
    const outcome = handler(record);
    res.writeHead(outcome.status ?? 200, { 'content-type': 'application/json' });
    res.end(typeof outcome.body === 'string' ? outcome.body : JSON.stringify(outcome.body));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}

async function mcpRpc(
  baseUrl: string,
  token: string,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ readonly status: number; readonly headers: Headers; readonly json: any }> {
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
    headers: response.headers,
    json: text ? JSON.parse(text) : undefined,
  };
}

const top25ByName = new Map(exportTop25ConnectTools().map(t => [t.name, t]));

test('MCP protocol handshake, auth, schemaHash parity with top25, and fail-closed unconfigured providers', async (t) => {
  const token = 'test-commerce-mcp-token-0123456789abcdef';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
  });
  const started: StartedCommerceMcpServer = await startCommerceMcpServer(cfg);
  t.after(() => started.close());

  const healthRes = await fetch(`${started.url}/healthz`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('x-archway-commerce-mode'), 'live');
  const health = (await healthRes.json()) as Record<string, unknown>;
  assert.equal(health.ok, true);
  assert.equal(health.service, 'archway-commerce-mcp');
  assert.equal(health.mode, 'live');
  assert.equal(health.demoMode, false);
  assert.deepEqual(health.configuredProviders, []);
  assert.equal(health.toolCount, 60);

  const unauth = await fetch(`${started.url}/api/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(unauth.status, 401);

  const wrongToken = await mcpRpc(started.url, 'wrong-token', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(wrongToken.status, 401);

  const init = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
  });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, '2025-03-26');
  assert.ok(init.headers.get('mcp-session-id'));

  const notified = await mcpRpc(started.url, token, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notified.status, 202);

  const listed = await mcpRpc(started.url, token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.equal(listed.status, 200);
  assert.equal(listed.json.result._meta.digestAlgorithm, CONNECT_TOOL_DIGEST_ALGORITHM);
  const tools = listed.json.result.tools as Array<Record<string, unknown>>;
  assert.equal(tools.length, 60);
  const shopifyTools = tools.filter(tool => String(tool.name).startsWith('shopify_'));
  assert.equal(shopifyTools.length, 26);

  for (const tool of tools) {
    const expected = top25ByName.get(String(tool.name));
    assert.ok(expected, `missing top25 entry for ${tool.name}`);
    const computed = computeToolDigest(tool as unknown as Parameters<typeof computeToolDigest>[0]);
    assert.equal(computed, expected.schemaHash, `digest drift on ${tool.name}`);
    assert.equal((tool._meta as Record<string, unknown>).digest, expected.schemaHash);
  }

  const slackTool = tools.find(tool => tool.name === 'slack_post_message');
  assert.ok(slackTool);
  assert.equal((slackTool.annotations as Record<string, unknown>).idempotentHint, false);

  const unconfiguredCall = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '12345' } },
  });
  assert.equal(unconfiguredCall.status, 200);
  assert.equal(unconfiguredCall.headers.get('x-archway-commerce-mode'), 'live');
  assert.equal(unconfiguredCall.json.result.isError, true);
  const errPayload = JSON.parse(unconfiguredCall.json.result.content[0].text) as { code: string; status: number; provider: string };
  assert.equal(errPayload.code, 'PROVIDER_UNCONFIGURED');
  assert.equal(errPayload.status, 503);
  assert.equal(errPayload.provider, 'shopify');

  const badArgsCall = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: {} },
  });
  assert.equal(badArgsCall.json.result.isError, true);
  assert.equal(JSON.parse(badArgsCall.json.result.content[0].text).code, 'INVALID_ARGUMENTS');

  const del = await fetch(`${started.url}/api/mcp`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(del.status, 204);
});

test('all 26 Shopify Admin GraphQL tools execute live against a stubbed Shopify API and satisfy outputSchema', async (t) => {
  const shopifyStub = await startStubHttpServer(req => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/admin/api/2026-10/graphql.json');
    assert.equal(req.headers['x-shopify-access-token'], 'shpat_stub_token');
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    const q = body.query;
    if (q.includes('query GetOrder(')) {
      return {
        body: {
          data: {
            order: {
              id: 'gid://shopify/Order/5001',
              name: '#5001',
              email: 'buyer@example.com',
              note: 'VIP handling',
              tags: ['vip', 'rush'],
              displayFulfillmentStatus: 'PARTIALLY_FULFILLED',
              displayFinancialStatus: 'PAID',
              currentTotalPriceSet: { shopMoney: { amount: '199.95', currencyCode: 'USD' } },
              customer: { id: 'gid://shopify/Customer/801' },
              fulfillmentOrders: {
                nodes: [
                  { id: 'gid://shopify/FulfillmentOrder/6001', status: 'OPEN' },
                  { id: 'gid://shopify/FulfillmentOrder/6002', status: 'SCHEDULED' },
                ],
              },
            },
          },
        },
      };
    }
    if (q.includes('query ListOrders')) {
      return {
        body: {
          data: {
            orders: {
              edges: [{
                node: {
                  id: 'gid://shopify/Order/5001',
                  name: '#5001',
                  displayFulfillmentStatus: 'UNFULFILLED',
                  currentTotalPriceSet: { shopMoney: { amount: '199.95' } },
                },
              }],
              pageInfo: { hasNextPage: true, endCursor: 'cursor_next_1' },
            },
          },
        },
      };
    }
    if (q.includes('mutation TagsAdd')) {
      return { body: { data: { tagsAdd: { node: { id: body.variables.id }, userErrors: [] } } } };
    }
    if (q.includes('mutation TagsRemove')) {
      return { body: { data: { tagsRemove: { node: { id: body.variables.id }, userErrors: [] } } } };
    }
    if (q.includes('mutation OrderUpdate')) {
      const input = body.variables.input as Record<string, unknown>;
      return { body: { data: { orderUpdate: { order: { id: input.id, note: input.note }, userErrors: [] } } } };
    }
    if (q.includes('mutation FulfillmentOrderHold')) {
      return {
        body: {
          data: {
            fulfillmentOrderHold: {
              fulfillmentOrder: {
                id: body.variables.id,
                status: 'ON_HOLD',
                fulfillmentHolds: [{ id: 'gid://shopify/FulfillmentHold/9001' }],
              },
              userErrors: [],
            },
          },
        },
      };
    }
    if (q.includes('mutation FulfillmentOrderReleaseHold')) {
      return {
        body: {
          data: {
            fulfillmentOrderReleaseHold: {
              fulfillmentOrder: { id: body.variables.id, status: 'OPEN' },
              userErrors: [],
            },
          },
        },
      };
    }
    if (q.includes('mutation OrderCancel')) {
      return { body: { data: { orderCancel: { job: { id: 'gid://shopify/Job/1', done: true }, orderCancelUserErrors: [] } } } };
    }
    if (q.includes('mutation DraftOrderCreate')) {
      return {
        body: {
          data: {
            draftOrderCreate: {
              draftOrder: {
                id: 'gid://shopify/DraftOrder/701',
                name: '#D701',
                invoiceUrl: 'https://demo.myshopify.com/invoices/701',
                status: 'OPEN',
              },
              userErrors: [],
            },
          },
        },
      };
    }
    if (q.includes('mutation OrderInvoiceSend')) {
      return { body: { data: { orderInvoiceSend: { order: { id: body.variables.id }, userErrors: [] } } } };
    }
    if (q.includes('query GetCustomer')) {
      return {
        body: {
          data: {
            customer: {
              id: 'gid://shopify/Customer/801',
              email: 'vip@example.com',
              firstName: 'Maya',
              lastName: 'Chen',
              state: 'ENABLED',
              numberOfOrders: '4',
              tags: ['vip', 'wholesale'],
              amountSpent: { amount: '1450.00', currencyCode: 'USD' },
              emailMarketingConsent: { marketingState: 'SUBSCRIBED' },
            },
          },
        },
      };
    }
    if (q.includes('query GetProduct(')) {
      return {
        body: {
          data: {
            product: {
              id: 'gid://shopify/Product/901',
              title: 'Ceramic Mug',
              handle: 'ceramic-mug',
              status: 'ACTIVE',
              tags: ['drinkware', 'new'],
            },
          },
        },
      };
    }
    if (q.includes('mutation MetafieldsSet')) {
      return {
        body: {
          data: {
            metafieldsSet: {
              metafields: [{ id: 'gid://shopify/Metafield/301', namespace: 'custom', key: 'vip_tier' }],
              userErrors: [],
            },
          },
        },
      };
    }
    if (q.includes('query GetOrderData')) {
      assert.equal(body.variables.first, 50);
      assert.equal(body.variables.query, 'fulfillment_status:unshipped status:open');
      assert.equal(body.variables.sortKey, 'CREATED_AT');
      assert.equal(body.variables.reverse, true);
      return {
        body: {
          data: {
            orders: {
              edges: [{
                node: {
                  id: 'gid://shopify/Order/5001',
                  name: '#5001',
                  email: 'buyer@example.com',
                  tags: ['vip', 'rush'],
                  createdAt: '2026-01-01T09:00:00Z',
                  displayFulfillmentStatus: 'UNFULFILLED',
                  displayFinancialStatus: 'PAID',
                  currentTotalPriceSet: { shopMoney: { amount: '199.95', currencyCode: 'USD' } },
                },
              }],
              pageInfo: { hasNextPage: true, endCursor: 'ord_cursor_2' },
            },
          },
        },
      };
    }
    if (q.includes('query GetOrderTransactions')) {
      return {
        body: {
          data: {
            order: {
              id: body.variables.id,
              currencyCode: 'USD',
              transactions: [
                {
                  id: 'gid://shopify/OrderTransaction/8101',
                  kind: 'AUTHORIZATION',
                  status: 'SUCCESS',
                  amountSet: { shopMoney: { amount: '199.95', currencyCode: 'USD' } },
                },
              ],
            },
          },
        },
      };
    }
    if (q.includes('mutation OrderCapture')) {
      const input = body.variables.input as Record<string, unknown>;
      assert.equal(input.parentTransactionId, 'gid://shopify/OrderTransaction/8101');
      assert.equal(input.amount, '199.95');
      assert.equal(input.currency, 'USD');
      return {
        body: {
          data: {
            orderCapture: {
              transaction: {
                id: 'gid://shopify/OrderTransaction/8102',
                status: 'SUCCESS',
                amountSet: { shopMoney: { amount: '199.95', currencyCode: 'USD' } },
              },
              userErrors: [],
            },
          },
        },
      };
    }
    if (q.includes('mutation OrderEditBegin')) {
      return {
        body: {
          data: {
            orderEditBegin: {
              calculatedOrder: { id: 'gid://shopify/CalculatedOrder/7201' },
              userErrors: [],
            },
          },
        },
      };
    }
    if (q.includes('mutation OrderEditAddVariant')) {
      assert.equal(body.variables.id, 'gid://shopify/CalculatedOrder/7201');
      assert.equal(body.variables.variantId, 'gid://shopify/ProductVariant/9002');
      assert.equal(body.variables.quantity, 2);
      assert.equal(body.variables.allowDuplicates, false);
      return {
        body: {
          data: {
            orderEditAddVariant: {
              calculatedLineItem: { id: 'gid://shopify/CalculatedLineItem/7202', quantity: 2 },
              calculatedOrder: { id: 'gid://shopify/CalculatedOrder/7201' },
              userErrors: [],
            },
          },
        },
      };
    }
    if (q.includes('mutation OrderEditCommit')) {
      assert.equal(body.variables.id, 'gid://shopify/CalculatedOrder/7201');
      return {
        body: {
          data: {
            orderEditCommit: {
              order: { id: 'gid://shopify/Order/5001' },
              userErrors: [],
            },
          },
        },
      };
    }
    if (q.includes('mutation OrderClose')) {
      const input = body.variables.input as Record<string, unknown>;
      return {
        body: {
          data: {
            orderClose: {
              order: { id: input.id, closed: true, closedAt: '2026-01-02T15:30:00Z' },
              userErrors: [],
            },
          },
        },
      };
    }
    if (q.includes('query GetProductData')) {
      assert.equal(body.variables.first, 10);
      assert.equal(body.variables.query, 'status:active');
      return {
        body: {
          data: {
            products: {
              edges: [{
                node: {
                  id: 'gid://shopify/Product/901',
                  title: 'Ceramic Mug',
                  handle: 'ceramic-mug',
                  status: 'ACTIVE',
                  totalInventory: 18,
                  tags: ['drinkware', 'featured'],
                  vendor: 'Archway Goods',
                  productType: 'Drinkware',
                },
              }],
              pageInfo: { hasNextPage: false, endCursor: 'prod_cursor_1' },
            },
          },
        },
      };
    }
    if (q.includes('query GetInventoryData')) {
      assert.equal(body.variables.query, 'sku:SKU-100');
      return {
        body: {
          data: {
            inventoryItems: {
              edges: [{
                node: {
                  id: 'gid://shopify/InventoryItem/4401',
                  sku: 'SKU-100',
                  tracked: true,
                  inventoryLevels: {
                    edges: [
                      {
                        node: {
                          id: 'gid://shopify/InventoryLevel/1',
                          location: { id: 'gid://shopify/Location/10', name: 'PDX-01' },
                          quantities: [{ name: 'available', quantity: 3 }],
                        },
                      },
                      {
                        node: {
                          id: 'gid://shopify/InventoryLevel/2',
                          location: { id: 'gid://shopify/Location/20', name: 'NYC-02' },
                          quantities: [{ name: 'available', quantity: 2 }],
                        },
                      },
                    ],
                  },
                },
              }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }
    if (q.includes('mutation PublishableUnpublish')) {
      return {
        body: {
          data: {
            publishableUnpublish: {
              publishable: { id: body.variables.id, status: 'ACTIVE' },
              userErrors: [],
            },
          },
        },
      };
    }
    if (q.includes('mutation PublishablePublish')) {
      return {
        body: {
          data: {
            publishablePublish: {
              publishable: { id: body.variables.id, status: 'ACTIVE' },
              userErrors: [],
            },
          },
        },
      };
    }
    if (q.includes('mutation ProductUpdateStatus')) {
      const product = body.variables.product as Record<string, unknown>;
      return {
        body: {
          data: {
            productUpdate: {
              product: { id: product.id, status: product.status },
              userErrors: [],
            },
          },
        },
      };
    }
    return { body: { data: { shop: { name: 'Archway Stub Store' } } } };
  });
  t.after(() => shopifyStub.close());

  const token = 'shopify-test-bearer-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  });
  const started = await startCommerceMcpServer(cfg);
  t.after(() => started.close());

  const calls: Array<[string, Record<string, unknown>]> = [
    ['shopify_get_order', { order_id: '5001' }],
    ['shopify_list_orders', { limit: 10, status: 'open' }],
    ['shopify_add_order_tag', { order_id: '5001', tag: 'vip' }],
    ['shopify_remove_order_tags', { order_id: '5001', tags: ['old'] }],
    ['shopify_update_order_note', { order_id: '5001', note: 'Expedite shipping' }],
    ['shopify_hold_fulfillment_order', { fulfillment_order_id: '6001', reason: 'HIGH_RISK_OF_FRAUD', reason_notes: 'Check AVS' }],
    ['shopify_release_fulfillment_order_hold', { fulfillment_order_id: '6001' }],
    ['shopify_cancel_order', { order_id: '5001', reason: 'CUSTOMER', restock: true, notify_customer: false }],
    ['shopify_create_draft_order', { email: 'buyer@example.com', note: 'VIP replacement', tags: ['replacement'] }],
    ['shopify_send_order_invoice', { order_id: '5001', to: 'buyer@example.com', subject: 'Invoice', message: 'Please pay' }],
    ['shopify_get_customer', { customer_id: '801' }],
    ['shopify_add_customer_tags', { customer_id: '801', tags: ['vip'] }],
    ['shopify_remove_customer_tags', { customer_id: '801', tags: ['trial'] }],
    ['shopify_get_product', { product_id: '901' }],
    ['shopify_add_product_tags', { product_id: '901', tags: ['featured'] }],
    ['shopify_remove_product_tags', { product_id: '901', tags: ['clearance'] }],
    ['shopify_set_metafield', { owner_id: 'gid://shopify/Order/5001', namespace: 'custom', key: 'vip_tier', type: 'single_line_text_field', value: 'platinum' }],
    ['shopify_graphql_request', { query: '{ shop { name } }' }],
    ['shopify_get_order_data', { query: 'fulfillment_status:unshipped status:open', max_items: '50', sort_by: 'CREATED_AT', reverse: true }],
    ['shopify_capture_payment', { order_id: '5001', amount: '199.95', currency: 'USD' }],
    ['shopify_add_order_line_item', { order_id: '5001', variant_id: 'gid://shopify/ProductVariant/9002', quantity: '2', allow_duplicates: false }],
    ['shopify_archive_order', { order_id: '5001' }],
    ['shopify_get_product_data', { query: 'status:active', max_items: '10' }],
    ['shopify_get_inventory_data', { query: 'sku:SKU-100' }],
    ['shopify_hide_product', { product_id: 'gid://shopify/Product/777', publication_id: 'gid://shopify/Publication/1' }],
    ['shopify_publish_product', { product_id: 'gid://shopify/Product/778', publication_id: 'gid://shopify/Publication/1' }],
  ];

  const outputs = new Map<string, Record<string, unknown>>();
  for (const [name, args] of calls) {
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
    outputs.set(name, out);
  }
  assert.deepEqual(outputs.get('shopify_get_order'), {
    order_id: '5001',
    order_number: '#5001',
    total_cents: 19995,
    total_price: '199.95',
    currency: 'USD',
    fulfillment_status: 'partial',
    display_fulfillment_status: 'PARTIALLY_FULFILLED',
    financial_status: 'paid',
    tags: ['vip', 'rush'],
    note: 'VIP handling',
    email: 'buyer@example.com',
    customer_email: 'buyer@example.com',
    customer_id: '801',
    fulfillment_orders: [
      { id: '6001', status: 'open' },
      { id: '6002', status: 'scheduled' },
    ],
  });
  assert.deepEqual(outputs.get('shopify_get_customer'), {
    customer_id: '801',
    email: 'vip@example.com',
    first_name: 'Maya',
    last_name: 'Chen',
    state: 'enabled',
    tags: ['vip', 'wholesale'],
    orders_count: 4,
    total_spent: '1450.00',
    currency: 'USD',
    email_marketing_consent: 'subscribed',
  });
  assert.deepEqual(outputs.get('shopify_cancel_order'), {
    order_id: '5001',
    cancelled: true,
    status: 'cancelled',
    job_id: 'gid://shopify/Job/1',
  });
  assert.deepEqual(outputs.get('shopify_get_order_data'), {
    orders: [{
      order_id: '5001',
      order_number: '#5001',
      total_cents: 19995,
      total_price: '199.95',
      currency: 'USD',
      fulfillment_status: 'unfulfilled',
      financial_status: 'paid',
      tags: ['vip', 'rush'],
      email: 'buyer@example.com',
      created_at: '2026-01-01T09:00:00Z',
    }],
    count: 1,
    has_next_page: true,
    end_cursor: 'ord_cursor_2',
  });
  assert.deepEqual(outputs.get('shopify_capture_payment'), {
    order_id: '5001',
    transaction_id: '8102',
    status: 'success',
    amount: '199.95',
    currency: 'USD',
  });
  assert.deepEqual(outputs.get('shopify_add_order_line_item'), {
    order_id: '5001',
    calculated_order_id: '7201',
    variant_id: '9002',
    quantity: 2,
    committed: true,
  });
  assert.deepEqual(outputs.get('shopify_archive_order'), {
    order_id: '5001',
    archived: true,
    closed_at: '2026-01-02T15:30:00Z',
  });
  assert.deepEqual(outputs.get('shopify_get_product_data'), {
    products: [{
      product_id: '901',
      title: 'Ceramic Mug',
      handle: 'ceramic-mug',
      status: 'active',
      total_inventory: 18,
      tags: ['drinkware', 'featured'],
      vendor: 'Archway Goods',
      product_type: 'Drinkware',
    }],
    count: 1,
    has_next_page: false,
    end_cursor: 'prod_cursor_1',
  });
  assert.deepEqual(outputs.get('shopify_get_inventory_data'), {
    inventory_items: [{
      inventory_item_id: '4401',
      sku: 'SKU-100',
      tracked: true,
      total_available: 5,
      inventory_levels: [
        { location_id: '10', location_name: 'PDX-01', available: 3 },
        { location_id: '20', location_name: 'NYC-02', available: 2 },
      ],
    }],
    count: 1,
    has_next_page: false,
    end_cursor: null,
  });
  assert.deepEqual(outputs.get('shopify_hide_product'), {
    product_id: '777',
    published: false,
    status: 'active',
  });
  assert.deepEqual(outputs.get('shopify_publish_product'), {
    product_id: '778',
    published: true,
    status: 'active',
  });

  // Also verify productUpdate DRAFT/ACTIVE fallback when publication_id is omitted
  const hideDraftRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'hide-draft',
    method: 'tools/call',
    params: { name: 'shopify_hide_product', arguments: { product_id: '777' } },
  });
  assert.equal(hideDraftRes.json.result.isError, false);
  assert.deepEqual(hideDraftRes.json.result.structuredContent, {
    product_id: '777',
    published: false,
    status: 'draft',
  });
  const pubActiveRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'pub-active',
    method: 'tools/call',
    params: { name: 'shopify_publish_product', arguments: { product_id: '778' } },
  });
  assert.equal(pubActiveRes.json.result.isError, false);
  assert.deepEqual(pubActiveRes.json.result.structuredContent, {
    product_id: '778',
    published: true,
    status: 'active',
  });
  // 26 tools + 1 extra GetOrderTransactions (capture) + 2 extra OrderEdit steps (add_line_item) + 2 productUpdate fallback calls = 31 requests
  assert.equal(shopifyStub.requests.length, 31);
});

test('Slack (with idempotency dedupe), Stripe, Klaviyo, Gorgias, Zendesk, and Resend execute live against stubs', async (t) => {
  const slackStub = await startStubHttpServer(req => {
    assert.equal(req.headers.authorization, 'Bearer xoxb-stub-token');
    if (req.url === '/chat.postMessage') {
      const body = JSON.parse(req.body) as { channel: string };
      return { body: { ok: true, channel: body.channel, ts: '1735689600.123456' } };
    }
    return {
      body: {
        ok: true,
        messages: [{ ts: '1735689600.111111', user: 'U123', text: 'hello' }],
        response_metadata: { next_cursor: 'cur_slack_2' },
      },
    };
  });
  const stripeStub = await startStubHttpServer(req => {
    assert.equal(req.headers.authorization, 'Bearer sk_stub_123');
    if (req.url.startsWith('/v1/payment_intents/')) {
      return { body: { id: 'pi_123', amount: 4200, currency: 'usd', status: 'succeeded' } };
    }
    if (req.url.startsWith('/v1/disputes')) {
      return { body: { data: [{ id: 'dp_1', charge: 'ch_1', amount: 15000, reason: 'fraudulent', status: 'needs_response' }], has_more: false } };
    }
    if (req.url === '/v1/refunds') {
      assert.equal(req.headers['idempotency-key'], 'idem-refund-1');
      return { body: { id: 're_1', amount: 1200, status: 'succeeded' } };
    }
    return { body: { id: 'cus_1', email: 'c@example.com', name: 'Ada', currency: 'usd', delinquent: false } };
  });
  const klaviyoStub = await startStubHttpServer(req => {
    assert.equal(req.headers.authorization, 'Klaviyo-API-Key pk_stub_123');
    assert.equal(req.headers.revision, '2024-10-15');
    if (req.method === 'GET' && req.url.includes('filter=')) {
      return { body: { data: [{ id: 'prof_email_1', attributes: { email: 'vip@example.com', subscriptions: { email: { marketing: { consent: 'SUBSCRIBED' } } } } }] } };
    }
    if (req.method === 'GET') {
      return { body: { data: { id: 'prof_1', attributes: { email: 'p@example.com', subscribed: true } } } };
    }
    return { status: 202, body: {} };
  });
  const gorgiasStub = await startStubHttpServer(req => {
    assert.ok(String(req.headers.authorization).startsWith('Basic '));
    if (req.method === 'GET' && req.url === '/api/tickets/42') {
      return { body: { id: 42, subject: 'Late delivery', status: 'open', priority: 'high', customer: { email: 'b@example.com' } } };
    }
    if (req.method === 'GET' && req.url.startsWith('/api/tickets?')) {
      return { body: { data: [{ id: 42, subject: 'Late delivery', priority: 'high' }], meta: { next_cursor: 'cur_g_2' } } };
    }
    if (req.url === '/api/tickets/42/messages') {
      return { body: { id: 901 } };
    }
    return { status: 201, body: { id: 43, subject: 'Cancelled order', status: 'open' } };
  });
  const zendeskStub = await startStubHttpServer(req => {
    assert.ok(String(req.headers.authorization).startsWith('Basic '));
    if (req.method === 'GET' && req.url.startsWith('/api/v2/tickets.json')) {
      return { body: { tickets: [{ id: 101, subject: 'Help', status: 'open', priority: 'urgent' }], meta: { has_more: false } } };
    }
    if (req.method === 'GET' && req.url === '/api/v2/tickets/101.json') {
      return { body: { ticket: { id: 101, subject: 'Help', status: 'open', priority: 'urgent' } } };
    }
    if (req.method === 'PUT' && req.url === '/api/v2/tickets/101/tags.json') {
      const body = JSON.parse(req.body) as { tags: string[] };
      return { body: { tags: body.tags } };
    }
    return { status: 201, body: { ticket: { id: 102, subject: 'New ticket', status: 'new' } } };
  });
  const resendStub = await startStubHttpServer(req => {
    assert.equal(req.headers.authorization, 'Bearer re_stub_123');
    if (req.method === 'POST' && req.url === '/emails') {
      assert.equal(req.headers['idempotency-key'], 'idem-email-1');
      return { body: { id: 'email_123' } };
    }
    return { body: { id: 'email_123', last_event: 'delivered' } };
  });
  t.after(() => Promise.all([
    slackStub.close(), stripeStub.close(), klaviyoStub.close(),
    gorgiasStub.close(), zendeskStub.close(), resendStub.close(),
  ]));

  const token = 'multi-provider-bearer-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SLACK_BOT_TOKEN: 'xoxb-stub-token',
    SLACK_API_BASE_URL: slackStub.url,
    STRIPE_SECRET_KEY: 'sk_stub_123',
    STRIPE_API_BASE_URL: stripeStub.url,
    KLAVIYO_API_KEY: 'pk_stub_123',
    KLAVIYO_API_BASE_URL: klaviyoStub.url,
    GORGIAS_DOMAIN: 'stub-store',
    GORGIAS_EMAIL: 'ops@example.com',
    GORGIAS_API_KEY: 'gorgias_key_123',
    GORGIAS_API_BASE_URL: gorgiasStub.url,
    ZENDESK_SUBDOMAIN: 'stub-help',
    ZENDESK_EMAIL: 'ops@example.com',
    ZENDESK_API_TOKEN: 'zd_token_123',
    ZENDESK_API_BASE_URL: zendeskStub.url,
    RESEND_API_KEY: 're_stub_123',
    RESEND_API_BASE_URL: resendStub.url,
  });
  const started = await startCommerceMcpServer(cfg);
  t.after(() => started.close());

  const invoke = async (name: string, args: Record<string, unknown>, extraHeaders: Record<string, string> = {}) => {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: name,
      method: 'tools/call',
      params: { name, arguments: args },
    }, extraHeaders);
    assert.equal(res.status, 200, name);
    assert.equal(res.json.result.isError, false, `${name}: ${JSON.stringify(res.json.result)}`);
    const out = res.json.result.structuredContent;
    const schema = top25ByName.get(name)!.outputSchema as JsonSchema;
    assert.equal(matchesJsonSchema(out, schema), true, `${name} outputSchema mismatch: ${JSON.stringify(out)}`);
    return out as Record<string, unknown>;
  };

  // Slack post with identical Idempotency-Key deduplicates to a single upstream POST
  const firstPost = await invoke('slack_post_message', { channel: '#ops', text: 'Order held' }, { 'idempotency-key': 'slack-idem-1' });
  const secondPost = await invoke('slack_post_message', { channel: '#ops', text: 'Order held' }, { 'idempotency-key': 'slack-idem-1' });
  assert.deepEqual(secondPost, firstPost);
  assert.equal(slackStub.requests.filter(r => r.url === '/chat.postMessage').length, 1);
  await invoke('slack_list_channel_messages', { channel: 'C123', limit: 5 });

  await invoke('stripe_get_payment_intent', { payment_intent_id: 'pi_123' });
  await invoke('stripe_list_disputes', { limit: 10 });
  await invoke('stripe_create_refund', { payment_intent_id: 'pi_123', amount_cents: 1200, reason: 'requested_by_customer' }, { 'idempotency-key': 'idem-refund-1' });
  await invoke('stripe_get_customer', { customer_id: 'cus_1' });

  const byEmail = await invoke('klaviyo_get_profile', { profile_id: 'vip@example.com' });
  assert.equal(byEmail.profile_id, 'prof_email_1');
  await invoke('klaviyo_get_profile', { profile_id: 'prof_1' });
  await invoke('klaviyo_track_event', { profile_id: 'vip@example.com', metric_name: 'VIP Order', event_id: 'evt_1' });
  await invoke('klaviyo_add_profile_to_list', { list_id: 'list_vip', profile_id: 'prof_1' });

  await invoke('gorgias_get_ticket', { ticket_id: '42' });
  await invoke('gorgias_list_open_tickets', { limit: 5 });
  await invoke('gorgias_add_internal_note', { ticket_id: '42', body: 'Escalated to warehouse' });
  await invoke('gorgias_create_ticket', { customer_email: 'b@example.com', subject: 'Cancelled order', body: 'Help needed' });

  await invoke('zendesk_list_tickets', { limit: 10 });
  await invoke('zendesk_get_ticket', { ticket_id: '101' });
  await invoke('zendesk_update_ticket_tags', { ticket_id: '101', tags: ['vip', 'order'] });
  await invoke('zendesk_create_ticket', { subject: 'New ticket', comment: 'Details here', requester_email: 'b@example.com' });
  await invoke('zendesk_add_ticket_tag', { ticket_id: '101', tag: 'escalated' });

  await invoke('resend_send_email', { to: 'buyer@example.com', from: 'ops@example.com', subject: 'Update', text: 'Shipped' }, { 'idempotency-key': 'idem-email-1' });
  await invoke('resend_get_email_status', { email_id: 'email_123' });
});

test('OpenAPI pack runtime loads packs, exposes pinned tools, executes real HTTP requests, and broker resolves env credentials with allowedHosts', async (t) => {
  const apiStub = await startStubHttpServer(req => {
    assert.equal(req.headers.authorization, 'Bearer custom-wms-token');
    assert.equal(req.url, '/v1/warehouses/PDX?include_zones=true');
    return { body: { code: 'PDX', region: 'US-West' } };
  });
  t.after(() => apiStub.close());

  const { pack } = generateConnectPackFromOpenApi(
    JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'WMS API', version: '1.0.0' },
      servers: [{ url: apiStub.url }],
      paths: {
        '/v1/warehouses/{code}': {
          get: {
            operationId: 'getWarehouse',
            summary: 'Look up warehouse metadata',
            parameters: [
              { name: 'code', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'include_zones', in: 'query', required: false, schema: { type: 'boolean' } },
            ],
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: { code: { type: 'string' }, region: { type: 'string' } },
                      required: ['code', 'region'],
                    },
                  },
                },
              },
            },
          },
        },
      },
    }),
    { slug: 'wms', prefix: 'wms' },
  );

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'commerce-mcp-openapi-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const packPath = path.join(tmpDir, 'wms-pack.json');
  writeFileSync(packPath, JSON.stringify(pack), 'utf8');

  const token = 'openapi-and-broker-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_OPENAPI_PACKS: packPath,
    COMMERCE_MCP_OPENAPI_AUTH_JSON: JSON.stringify({ wms: { valueEnv: 'WMS_TOKEN' } }),
    WMS_TOKEN: 'custom-wms-token',
    COMMERCE_MCP_CREDENTIALS_JSON: JSON.stringify([
      {
        profileSlug: 'store-primary',
        credentialKey: 'logistics.lookup_authorization',
        valueEnv: 'LOGISTICS_API_KEY',
        allowedHosts: ['logistics.example.com'],
      },
    ]),
    LOGISTICS_API_KEY: 'Bearer logistics-secret-999',
  });
  const started = await startCommerceMcpServer(cfg);
  t.after(() => started.close());

  const listed = await mcpRpc(started.url, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const wmsTool = (listed.json.result.tools as Array<Record<string, unknown>>).find(tool => tool.name === 'wms_get_warehouse');
  assert.ok(wmsTool);
  assert.equal((wmsTool._meta as Record<string, unknown>).digest, pack.tools[0]!.schemaHash);

  const called = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'wms_get_warehouse', arguments: { code: 'PDX', include_zones: true } },
  });
  assert.equal(called.json.result.isError, false);
  assert.deepEqual(called.json.result.structuredContent, { code: 'PDX', region: 'US-West' });

  // Credential broker resolves allowed host and rejects disallowed hosts / unknown keys
  const resolved = await fetch(`${started.url}/api/credentials/resolve`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-archway-org-id': 'org_demo',
      'x-archway-connect-profile': 'store-primary',
    },
    body: JSON.stringify({ credentialKey: 'logistics.lookup_authorization', targetHost: 'logistics.example.com' }),
  });
  assert.equal(resolved.status, 200);
  assert.deepEqual(await resolved.json(), {
    value: 'Bearer logistics-secret-999',
    allowedHosts: ['logistics.example.com'],
  });

  const wrongHost = await fetch(`${started.url}/api/credentials/resolve`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-archway-org-id': 'org_demo',
      'x-archway-connect-profile': 'store-primary',
    },
    body: JSON.stringify({ credentialKey: 'logistics.lookup_authorization', targetHost: 'evil.example.com' }),
  });
  assert.equal(wrongHost.status, 403);

  const missingKey = await fetch(`${started.url}/api/credentials/resolve`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-archway-org-id': 'org_demo',
      'x-archway-connect-profile': 'store-primary',
    },
    body: JSON.stringify({ credentialKey: 'nonexistent.key', targetHost: 'logistics.example.com' }),
  });
  assert.equal(missingKey.status, 404);
});

test('pure demo mode (COMMERCE_MCP_DEMO_MODE=1 with no live credentials) returns outputSchema-valid fixtures with simulated _meta and demo header', async (t) => {
  const token = 'demo-mode-bearer-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_DEMO_MODE: '1',
  });
  assert.equal(cfg.mode, 'demo');
  assert.equal(cfg.demoMode, true);
  const started = await startCommerceMcpServer(cfg);
  t.after(() => started.close());

  const healthRes = await fetch(`${started.url}/healthz`);
  assert.equal(healthRes.headers.get('x-archway-commerce-mode'), 'demo');
  const health = (await healthRes.json()) as Record<string, unknown>;
  assert.equal(health.mode, 'demo');
  assert.equal(health.demoMode, true);

  const demoCalls: Array<[string, Record<string, unknown>]> = [
    ['shopify_get_order', { order_id: '5678904821' }],
    ['shopify_add_order_tag', { order_id: '5678904821', tag: 'vip' }],
    ['shopify_hold_fulfillment_order', { fulfillment_order_id: '99004821', reason: 'OTHER' }],
    ['shopify_cancel_order', { order_id: '5678904821' }],
    ['shopify_get_customer', { customer_id: '88001234' }],
    ['shopify_get_product', { product_id: '77001001' }],
    ['shopify_get_order_data', { query: 'status:open', max_items: '10' }],
    ['shopify_capture_payment', { order_id: '5678904821', amount: '785.00', currency: 'USD' }],
    ['shopify_add_order_line_item', { order_id: '5678904821', variant_id: 'gid://shopify/ProductVariant/9002', quantity: '1' }],
    ['shopify_archive_order', { order_id: '5678904821' }],
    ['shopify_get_product_data', { query: 'status:active', max_items: 10 }],
    ['shopify_get_inventory_data', { query: 'sku:SKU-100' }],
    ['shopify_hide_product', { product_id: '77001001', publication_id: 'gid://shopify/Publication/1' }],
    ['shopify_publish_product', { product_id: '77001001' }],
    ['slack_post_message', { channel: '#ops', text: 'Demo alert' }],
    ['stripe_get_payment_intent', { payment_intent_id: 'pi_demo_1' }],
    ['klaviyo_track_event', { profile_id: 'demo@example.com', metric_name: 'Order', event_id: 'evt_1' }],
    ['gorgias_create_ticket', { customer_email: 'demo@example.com', subject: 'Demo', body: 'Hello' }],
    ['zendesk_create_ticket', { subject: 'Demo', comment: 'Hello' }],
    ['resend_send_email', { to: 'a@example.com', from: 'b@example.com', subject: 'Hi', text: 'Body' }],
  ];

  for (const [name, args] of demoCalls) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: name,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(res.status, 200, name);
    assert.equal(res.headers.get('x-archway-commerce-mode'), 'demo', name);
    assert.equal(res.json.result.isError, false, name);
    assert.deepEqual(res.json.result._meta, { simulated: true, mode: 'demo' }, name);
    const out = res.json.result.structuredContent;
    const schema = top25ByName.get(name)!.outputSchema as JsonSchema;
    assert.equal(matchesJsonSchema(out, schema), true, `${name} demo output invalid: ${JSON.stringify(out)}`);
  }
});

test('strict demo vs live mode separation: live Shopify credentials with inherited COMMERCE_MCP_DEMO_MODE=1 fail closed for unconfigured Slack', async (t) => {
  const shopifyStub = await startStubHttpServer(() => ({
    body: {
      data: {
        order: {
          id: 'gid://shopify/Order/5001',
          name: '#5001',
          email: 'live@shop.test',
          note: null,
          tags: ['live'],
          displayFulfillmentStatus: 'UNFULFILLED',
          displayFinancialStatus: 'PAID',
          currentTotalPriceSet: { shopMoney: { amount: '785.00', currencyCode: 'USD' } },
          customer: { id: 'gid://shopify/Customer/501' },
          fulfillmentOrders: { nodes: [{ id: 'gid://shopify/FulfillmentOrder/9901', status: 'OPEN' }] },
        },
      },
    },
  }));
  t.after(() => shopifyStub.close());

  const token = 'mixed-mode-probe-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_DEMO_MODE: '1', // Inherited quickstart default
    SHOPIFY_SHOP_DOMAIN: 'merchant.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_live_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
    // SLACK_BOT_TOKEN intentionally omitted!
  });
  assert.equal(cfg.mode, 'live');
  assert.equal(cfg.demoMode, false);

  const started = await startCommerceMcpServer(cfg);
  t.after(() => started.close());

  const healthRes = await fetch(`${started.url}/healthz`);
  assert.equal(healthRes.headers.get('x-archway-commerce-mode'), 'live');
  const health = (await healthRes.json()) as Record<string, unknown>;
  assert.equal(health.mode, 'live');
  assert.equal(health.demoMode, false);
  assert.deepEqual(health.configuredProviders, ['shopify']);

  // Live Shopify succeeds against upstream with no simulated metadata
  const orderRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'live-shopify',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5001' } },
  });
  assert.equal(orderRes.headers.get('x-archway-commerce-mode'), 'live');
  assert.equal(orderRes.json.result.isError, false);
  assert.equal(orderRes.json.result._meta, undefined);
  assert.equal(orderRes.json.result.structuredContent.email, 'live@shop.test');
  assert.equal(shopifyStub.requests.length, 1);

  // Unconfigured Slack MUST FAIL CLOSED instead of silently returning fake { ok: true }
  const slackRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'unconfigured-slack',
    method: 'tools/call',
    params: { name: 'slack_post_message', arguments: { channel: '#ops', text: 'High-value alert' } },
  });
  assert.equal(slackRes.headers.get('x-archway-commerce-mode'), 'live');
  assert.equal(slackRes.json.result.isError, true);
  const slackErr = JSON.parse(slackRes.json.result.content[0].text) as { code: string; provider: string; status: number };
  assert.equal(slackErr.code, 'PROVIDER_UNCONFIGURED');
  assert.equal(slackErr.provider, 'slack');
  assert.equal(slackErr.status, 503);

  // Explicit COMMERCE_MCP_MODE=demo forces pure demo fixtures for ALL providers (never half-real, half-fake)
  const forcedDemoCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_MODE: 'demo',
    SHOPIFY_SHOP_DOMAIN: 'merchant.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_live_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  });
  assert.equal(forcedDemoCfg.mode, 'demo');
  const forcedDemo = await startCommerceMcpServer(forcedDemoCfg);
  t.after(() => forcedDemo.close());

  const demoOrderRes = await mcpRpc(forcedDemo.url, token, {
    jsonrpc: '2.0',
    id: 'forced-demo-shopify',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5001' } },
  });
  assert.equal(demoOrderRes.headers.get('x-archway-commerce-mode'), 'demo');
  assert.equal(demoOrderRes.json.result.isError, false);
  assert.deepEqual(demoOrderRes.json.result._meta, { simulated: true, mode: 'demo' });
  assert.equal(demoOrderRes.json.result.structuredContent.email, 'demo-buyer@example.com');
  assert.equal(shopifyStub.requests.length, 1, 'forced pure demo mode must never hit upstream live Shopify');

  // Invalid COMMERCE_MCP_MODE fails closed
  assert.throws(
    () => loadCommerceMcpConfigFromEnv({ COMMERCE_MCP_TOKEN: token, COMMERCE_MCP_MODE: 'hybrid' }),
    /COMMERCE_MCP_MODE must be "demo" or "live"/,
  );
});

test('shopify_cancel_order polls async job and never reports cancelled:true while job.done is false; shopify_graphql_request fails on nested userErrors', async (t) => {
  let pollCounter = 0;
  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    const q = body.query;
    if (q.includes('mutation OrderCancel')) {
      const id = String(body.variables.orderId ?? '');
      if (id.endsWith('/pending')) {
        return {
          body: {
            data: {
              orderCancel: {
                job: { id: 'gid://shopify/Job/pending', done: false },
                orderCancelUserErrors: [],
              },
            },
          },
        };
      }
      if (id.endsWith('/delayed')) {
        pollCounter = 0;
        return {
          body: {
            data: {
              orderCancel: {
                job: { id: 'gid://shopify/Job/delayed', done: false },
                orderCancelUserErrors: [],
              },
            },
          },
        };
      }
      return {
        body: {
          data: {
            orderCancel: {
              job: { id: 'gid://shopify/Job/immediate', done: true },
              orderCancelUserErrors: [],
            },
          },
        },
      };
    }
    if (q.includes('query GetCancelJob')) {
      const jobId = String(body.variables.id ?? '');
      if (jobId.endsWith('/pending')) {
        return { body: { data: { job: { id: jobId, done: false } } } };
      }
      pollCounter += 1;
      return { body: { data: { job: { id: jobId, done: pollCounter >= 2 } } } };
    }
    if (q.includes('mutation BadTagsAdd')) {
      return {
        body: {
          data: {
            tagsAdd: {
              node: null,
              userErrors: [{ field: ['id'], message: 'Order not found' }],
            },
          },
        },
      };
    }
    if (q.includes('mutation BadOrderCancel')) {
      return {
        body: {
          data: {
            orderCancel: {
              job: null,
              orderCancelUserErrors: [{ code: 'NOT_FOUND', message: 'Cannot cancel missing order' }],
            },
          },
        },
      };
    }
    return {
      body: {
        data: {
          tagsAdd: {
            node: { id: 'gid://shopify/Order/5001' },
            userErrors: [],
          },
        },
      },
    };
  });
  t.after(() => shopifyStub.close());

  const token = 'optimistic-mutation-test-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
    SHOPIFY_JOB_POLL_DELAY_MS: '0',
  });
  const started = await startCommerceMcpServer(cfg);
  t.after(() => started.close());

  // 1. Pending async cancel job -> cancelled: false, status: 'cancellation_queued'
  const beforePending = shopifyStub.requests.length;
  const pendingRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cancel-pending',
    method: 'tools/call',
    params: { name: 'shopify_cancel_order', arguments: { order_id: 'pending', reason: 'CUSTOMER' } },
  });
  assert.equal(pendingRes.json.result.isError, false);
  assert.deepEqual(pendingRes.json.result.structuredContent, {
    order_id: 'pending',
    cancelled: false,
    status: 'cancellation_queued',
    job_id: 'gid://shopify/Job/pending',
  });
  assert.equal(shopifyStub.requests.length - beforePending, 4, 'expected 1 orderCancel + 3 job polls');

  // 2. Async cancel job completing on poll #2 -> cancelled: true, status: 'cancelled'
  const beforeDelayed = shopifyStub.requests.length;
  const delayedRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cancel-delayed',
    method: 'tools/call',
    params: { name: 'shopify_cancel_order', arguments: { order_id: 'delayed', reason: 'CUSTOMER' } },
  });
  assert.equal(delayedRes.json.result.isError, false);
  assert.deepEqual(delayedRes.json.result.structuredContent, {
    order_id: 'delayed',
    cancelled: true,
    status: 'cancelled',
    job_id: 'gid://shopify/Job/delayed',
  });
  assert.equal(shopifyStub.requests.length - beforeDelayed, 3, 'expected 1 orderCancel + 2 job polls');

  // 3. Immediate done: true -> cancelled: true, status: 'cancelled' with 0 polls
  const beforeImmediate = shopifyStub.requests.length;
  const immediateRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cancel-immediate',
    method: 'tools/call',
    params: { name: 'shopify_cancel_order', arguments: { order_id: 'immediate', reason: 'CUSTOMER' } },
  });
  assert.equal(immediateRes.json.result.isError, false);
  assert.deepEqual(immediateRes.json.result.structuredContent, {
    order_id: 'immediate',
    cancelled: true,
    status: 'cancelled',
    job_id: 'gid://shopify/Job/immediate',
  });
  assert.equal(shopifyStub.requests.length - beforeImmediate, 1, 'expected 0 extra job polls when already done');

  // 4. shopify_graphql_request with non-empty data.<mutation>.userErrors MUST fail with SHOPIFY_USER_ERRORS
  const userErrRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'gql-user-errors',
    method: 'tools/call',
    params: { name: 'shopify_graphql_request', arguments: { query: 'mutation BadTagsAdd { tagsAdd(id: "gid://shopify/Order/0", tags: ["x"]) { node { id } userErrors { field message } } }' } },
  });
  assert.equal(userErrRes.json.result.isError, true);
  const userErrPayload = JSON.parse(userErrRes.json.result.content[0].text) as { code: string; message: string; provider: string };
  assert.equal(userErrPayload.code, 'SHOPIFY_USER_ERRORS');
  assert.equal(userErrPayload.provider, 'shopify');
  assert.match(userErrPayload.message, /Order not found/);

  // 5. shopify_graphql_request with *UserErrors (e.g. orderCancelUserErrors) MUST fail with SHOPIFY_USER_ERRORS
  const cancelErrRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'gql-cancel-user-errors',
    method: 'tools/call',
    params: { name: 'shopify_graphql_request', arguments: { query: 'mutation BadOrderCancel { orderCancel(orderId: "gid://shopify/Order/0") { job { id done } orderCancelUserErrors { code message } } }' } },
  });
  assert.equal(cancelErrRes.json.result.isError, true);
  assert.equal(JSON.parse(cancelErrRes.json.result.content[0].text).code, 'SHOPIFY_USER_ERRORS');

  // 6. shopify_graphql_request with empty userErrors: [] still succeeds
  const cleanGqlRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'gql-clean',
    method: 'tools/call',
    params: { name: 'shopify_graphql_request', arguments: { query: 'mutation GoodTagsAdd { tagsAdd(id: "gid://shopify/Order/5001", tags: ["ok"]) { node { id } userErrors { field message } } }' } },
  });
  assert.equal(cleanGqlRes.json.result.isError, false);
  assert.equal(cleanGqlRes.json.result.structuredContent.ok, true);
});

test('OpenAPI runtime rejects dot/percent-encoded/slash path traversal and case-variant auth or protected header overrides', async (t) => {
  const apiStub = await startStubHttpServer(req => ({
    body: { ok: true, path: req.url, apiKey: req.headers['x-api-key'], trace: req.headers['x-trace-id'] ?? '' },
  }));
  t.after(() => apiStub.close());

  const { pack } = generateConnectPackFromOpenApi(
    JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Pinned Tenant API', version: '1.0.0' },
      servers: [{ url: `${apiStub.url}/tenant/v1` }],
      paths: {
        '/warehouses/{code}': {
          get: {
            operationId: 'getWarehouse',
            summary: 'Look up warehouse under pinned tenant path',
            parameters: [
              { name: 'code', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'X-Trace-Id', in: 'header', required: false, schema: { type: 'string' } },
            ],
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: { ok: { type: 'boolean' }, path: { type: 'string' }, apiKey: { type: 'string' }, trace: { type: 'string' } },
                      required: ['ok', 'path'],
                    },
                  },
                },
              },
            },
          },
        },
      },
    }),
    { slug: 'pinned', prefix: 'pinned' },
  );

  // Inject untrusted case-variant Authorization, Cookie, Host, and auth-header params into the pack JSON
  // to verify runtime defense-in-depth even if a pack file declares them as headerParams.
  const hardenedPack = structuredClone(pack) as unknown as {
    tools: Array<{
      inputSchema: { properties: Record<string, unknown> };
      http: { headerParams: string[] };
    }>;
  };
  const injectedHeaders = ['authorization', 'Authorization', 'aUtHoRiZaTiOn', 'Cookie', 'Host', 'x-api-key'];
  for (const h of injectedHeaders) {
    hardenedPack.tools[0]!.inputSchema.properties[h] = { type: 'string' };
    hardenedPack.tools[0]!.http.headerParams.push(h);
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'commerce-mcp-openapi-hardening-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const packPath = path.join(tmpDir, 'pinned-pack.json');
  writeFileSync(packPath, JSON.stringify(hardenedPack), 'utf8');

  const token = 'openapi-hardening-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_OPENAPI_PACKS: packPath,
    COMMERCE_MCP_OPENAPI_AUTH_JSON: JSON.stringify({
      pinned: { headerName: 'X-Api-Key', prefix: '', valueEnv: 'PINNED_API_KEY' },
    }),
    PINNED_API_KEY: 'pinned-secret-value',
  });
  const started = await startCommerceMcpServer(cfg);
  t.after(() => started.close());

  const traversalInputs = [
    '..',
    '.',
    '%2e%2e',
    '%2E',
    '.%2e',
    '%252e%252e',
    '../admin',
    'a/b',
    'a%2fb',
    'a\\b',
    'a%5cb',
  ];
  for (const badCode of traversalInputs) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `trav-${badCode}`,
      method: 'tools/call',
      params: { name: 'pinned_get_warehouse', arguments: { code: badCode } },
    });
    assert.equal(res.status, 200, badCode);
    assert.equal(res.json.result.isError, true, `expected traversal rejection for ${badCode}`);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'INVALID_ARGUMENTS', badCode);
  }

  const forbiddenHeaderCalls: Array<Record<string, unknown>> = [
    { code: 'PDX', authorization: 'Bearer attacker' },
    { code: 'PDX', Authorization: 'Bearer attacker' },
    { code: 'PDX', aUtHoRiZaTiOn: 'Bearer attacker' },
    { code: 'PDX', Cookie: 'session=attacker' },
    { code: 'PDX', Host: 'evil.example.com' },
    { code: 'PDX', 'x-api-key': 'spoofed-key' },
  ];
  for (const badArgs of forbiddenHeaderCalls) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `hdr-${Object.keys(badArgs).join('-')}`,
      method: 'tools/call',
      params: { name: 'pinned_get_warehouse', arguments: badArgs },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.result.isError, true, `expected header rejection for ${JSON.stringify(badArgs)}`);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'INVALID_ARGUMENTS');
  }

  // Zero upstream requests should have been sent for any of the rejected attempts.
  assert.equal(apiStub.requests.length, 0);

  // Legitimate call with dotted segment and safe header succeeds with pinned auth header intact.
  const okRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'ok-call',
    method: 'tools/call',
    params: { name: 'pinned_get_warehouse', arguments: { code: 'wh-1.2', 'X-Trace-Id': 'trace-42' } },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.result.isError, false, JSON.stringify(okRes.json.result));
  assert.deepEqual(okRes.json.result.structuredContent, {
    ok: true,
    path: '/tenant/v1/warehouses/wh-1.2',
    apiKey: 'pinned-secret-value',
    trace: 'trace-42',
  });
  assert.equal(apiStub.requests.length, 1);
  assert.equal(apiStub.requests[0]!.headers['x-api-key'], 'pinned-secret-value');
  assert.equal(apiStub.requests[0]!.headers.authorization, undefined);
});

test('shopify_set_metafield owner_type and shopify_create_draft_order extended fields validate and map to Shopify GraphQL', async (t) => {
  const capturedVariables: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    capturedVariables.push(body);
    if (body.query.includes('mutation DraftOrderCreate')) {
      return {
        body: {
          data: {
            draftOrderCreate: {
              draftOrder: {
                id: 'gid://shopify/DraftOrder/702',
                name: '#D702',
                invoiceUrl: 'https://demo.myshopify.com/invoices/702',
                status: 'OPEN',
              },
              userErrors: [],
            },
          },
        },
      };
    }
    return {
      body: {
        data: {
          metafieldsSet: {
            metafields: [{ id: 'gid://shopify/Metafield/302', namespace: 'custom', key: 'vip_tier' }],
            userErrors: [],
          },
        },
      },
    };
  });
  t.after(() => shopifyStub.close());

  const token = 'shopify-extended-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  });
  const started = await startCommerceMcpServer(cfg);
  t.after(() => started.close());

  const metafieldRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'mf-owner-type',
    method: 'tools/call',
    params: {
      name: 'shopify_set_metafield',
      arguments: {
        owner_id: '5001',
        owner_type: 'order',
        namespace: 'custom',
        key: 'vip_tier',
        type: 'single_line_text_field',
        value: 'gold',
      },
    },
  });
  assert.equal(metafieldRes.status, 200);
  assert.equal(metafieldRes.json.result.isError, false, JSON.stringify(metafieldRes.json.result));
  assert.deepEqual(capturedVariables[0]!.variables, {
    metafields: [
      {
        ownerId: 'gid://shopify/Order/5001',
        namespace: 'custom',
        key: 'vip_tier',
        type: 'single_line_text_field',
        value: 'gold',
      },
    ],
  });

  const draftRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'draft-extended',
    method: 'tools/call',
    params: {
      name: 'shopify_create_draft_order',
      arguments: {
        email: 'buyer@example.com',
        customer_id: '801',
        note: 'Flow replacement order',
        tags: ['replacement', 'vip'],
        line_items: [{ variant_id: '42001', quantity: 2, original_unit_price: '49.95' }],
        shipping_address: {
          address1: '123 Main St',
          city: 'Austin',
          province_code: 'TX',
          country_code: 'US',
          zip: '78701',
        },
        applied_discount: {
          title: 'VIP Courtesy',
          value: 10,
          value_type: 'percentage',
        },
        custom_attributes: [{ key: 'source', value: 'shopify_flow' }],
      },
    },
  });
  assert.equal(draftRes.status, 200);
  assert.equal(draftRes.json.result.isError, false, JSON.stringify(draftRes.json.result));
  assert.deepEqual(capturedVariables[1]!.variables, {
    input: {
      email: 'buyer@example.com',
      purchasingEntity: { customerId: 'gid://shopify/Customer/801' },
      note: 'Flow replacement order',
      tags: ['replacement', 'vip'],
      lineItems: [{ variantId: 'gid://shopify/ProductVariant/42001', quantity: 2, originalUnitPrice: '49.95' }],
      shippingAddress: {
        address1: '123 Main St',
        city: 'Austin',
        provinceCode: 'TX',
        countryCode: 'US',
        zip: '78701',
      },
      appliedDiscount: {
        title: 'VIP Courtesy',
        value: 10,
        valueType: 'PERCENTAGE',
      },
      customAttributes: [{ key: 'source', value: 'shopify_flow' }],
    },
  });
});

test('new Shopify Admin 2026-10 mutations fail closed on userErrors at every step', async (t) => {
  let failStage: 'capture' | 'edit_begin' | 'edit_add' | 'edit_commit' | 'archive' | 'hide' | 'publish' = 'capture';
  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    const q = body.query;
    if (q.includes('query GetOrderTransactions')) {
      return {
        body: {
          data: {
            order: {
              id: body.variables.id,
              currencyCode: 'USD',
              transactions: [{ id: 'gid://shopify/OrderTransaction/8101', kind: 'AUTHORIZATION', status: 'SUCCESS', amountSet: { shopMoney: { amount: '50.00', currencyCode: 'USD' } } }],
            },
          },
        },
      };
    }
    if (q.includes('mutation OrderCapture')) {
      return { body: { data: { orderCapture: { transaction: null, userErrors: [{ field: ['input', 'amount'], message: 'Authorization already captured' }] } } } };
    }
    if (q.includes('mutation OrderEditBegin')) {
      if (failStage === 'edit_begin') {
        return { body: { data: { orderEditBegin: { calculatedOrder: null, userErrors: [{ field: ['id'], message: 'Order cannot be edited' }] } } } };
      }
      return { body: { data: { orderEditBegin: { calculatedOrder: { id: 'gid://shopify/CalculatedOrder/7201' }, userErrors: [] } } } };
    }
    if (q.includes('mutation OrderEditAddVariant')) {
      if (failStage === 'edit_add') {
        return { body: { data: { orderEditAddVariant: { calculatedLineItem: null, calculatedOrder: null, userErrors: [{ field: ['variantId'], message: 'Variant out of stock' }] } } } };
      }
      return { body: { data: { orderEditAddVariant: { calculatedLineItem: { id: 'gid://shopify/CalculatedLineItem/7202', quantity: 1 }, calculatedOrder: { id: 'gid://shopify/CalculatedOrder/7201' }, userErrors: [] } } } };
    }
    if (q.includes('mutation OrderEditCommit')) {
      return { body: { data: { orderEditCommit: { order: null, userErrors: [{ field: ['id'], message: 'Commit conflict' }] } } } };
    }
    if (q.includes('mutation OrderClose')) {
      return { body: { data: { orderClose: { order: null, userErrors: [{ field: ['input', 'id'], message: 'Order not found' }] } } } };
    }
    if (q.includes('mutation PublishableUnpublish')) {
      return { body: { data: { publishableUnpublish: { publishable: null, userErrors: [{ field: ['input'], message: 'Publication missing' }] } } } };
    }
    if (q.includes('mutation PublishablePublish')) {
      return { body: { data: { publishablePublish: { publishable: null, userErrors: [{ field: ['input'], message: 'Publication denied' }] } } } };
    }
    return { body: { data: {} } };
  });
  t.after(() => shopifyStub.close());

  const token = 'shopify-user-errors-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  });
  const started = await startCommerceMcpServer(cfg);
  t.after(() => started.close());

  const expectGqlError = async (name: string, args: Record<string, unknown>, pattern: RegExp) => {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `${name}-${failStage}`,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.result.isError, true, `expected ${name} to fail closed`);
    const payload = JSON.parse(res.json.result.content[0].text) as { code: string; message: string };
    assert.equal(payload.code, 'UPSTREAM_GRAPHQL_ERROR');
    assert.match(payload.message, pattern);
  };

  failStage = 'capture';
  await expectGqlError('shopify_capture_payment', { order_id: '5001', amount: '50.00', currency: 'USD' }, /Authorization already captured/);

  failStage = 'edit_begin';
  await expectGqlError('shopify_add_order_line_item', { order_id: '5001', variant_id: '9002', quantity: 1 }, /Order cannot be edited/);

  failStage = 'edit_add';
  await expectGqlError('shopify_add_order_line_item', { order_id: '5001', variant_id: '9002', quantity: 1 }, /Variant out of stock/);

  failStage = 'edit_commit';
  await expectGqlError('shopify_add_order_line_item', { order_id: '5001', variant_id: '9002', quantity: 1 }, /Commit conflict/);

  failStage = 'archive';
  await expectGqlError('shopify_archive_order', { order_id: '5001' }, /Order not found/);

  failStage = 'hide';
  await expectGqlError('shopify_hide_product', { product_id: '777', publication_id: '1' }, /Publication missing/);

  failStage = 'publish';
  await expectGqlError('shopify_publish_product', { product_id: '778', publication_id: '1' }, /Publication denied/);
});
