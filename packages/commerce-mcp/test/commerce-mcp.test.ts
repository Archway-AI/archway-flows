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
import { parseJsonPreservingUnsafeIds } from '../dist/http-client.js';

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

  for (const healthPath of ['/healthz', '/health']) {
    const healthRes = await fetch(`${started.url}${healthPath}`);
    assert.equal(healthRes.status, 200, healthPath);
    assert.equal(healthRes.headers.get('x-archway-commerce-mode'), 'live', healthPath);
    const health = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(health.ok, true);
    assert.equal(health.service, 'archway-commerce-mcp');
    assert.equal(health.mode, 'live');
    assert.equal(health.demoMode, false);
    assert.deepEqual(health.configuredProviders, []);
    assert.equal((health.unconfiguredProviders as string[]).length, 25);
    assert.equal(health.availableToolCount, 0);
    assert.equal(health.catalogToolCount, 88);
    assert.equal(health.toolCount, 0);
  }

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

  // In live mode with 0 configured providers, tools/list honestly advertises 0 tools and affirmative live _meta
  const listedLiveEmpty = await mcpRpc(started.url, token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.equal(listedLiveEmpty.status, 200);
  assert.equal(listedLiveEmpty.json.result._meta.digestAlgorithm, CONNECT_TOOL_DIGEST_ALGORITHM);
  assert.equal(listedLiveEmpty.json.result._meta.mode, 'live');
  assert.equal(listedLiveEmpty.json.result._meta.demoMode, false);
  assert.equal(listedLiveEmpty.json.result._meta.simulated, false);
  assert.deepEqual(listedLiveEmpty.json.result.tools, []);

  // In pure demo mode, tools/list advertises all 88 tools with exact schemaHash parity with top25
  const demoStarted = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_MODE: 'demo',
  }));
  t.after(() => demoStarted.close());

  const listed = await mcpRpc(demoStarted.url, token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get('x-archway-commerce-mode'), 'demo');
  assert.equal(listed.json.result._meta.digestAlgorithm, CONNECT_TOOL_DIGEST_ALGORITHM);
  assert.equal(listed.json.result._meta.simulated, true);
  assert.equal(listed.json.result._meta.demoMode, true);
  assert.equal(listed.json.result._meta.mode, 'demo');
  const tools = listed.json.result.tools as Array<Record<string, unknown>>;
  assert.equal(tools.length, 88);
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
              fulfillmentHold: {
                id: 'gid://shopify/FulfillmentHold/9001',
                reason: 'HIGH_RISK_OF_FRAUD',
              },
              fulfillmentOrder: {
                id: body.variables.id,
                status: 'ON_HOLD',
              },
              userErrors: [],
            },
          },
        },
      };
    }
    if (q.includes('mutation FulfillmentOrderReleaseHold')) {
      assert.deepEqual(body.variables.holdIds, ['gid://shopify/FulfillmentHold/9001']);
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
              presentmentCurrencyCode: 'USD',
              totalCapturableSet: {
                presentmentMoney: { amount: '199.95', currencyCode: 'USD' },
                shopMoney: { amount: '199.95', currencyCode: 'USD' },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: '199.95', currencyCode: 'USD' },
                shopMoney: { amount: '199.95', currencyCode: 'USD' },
              },
              transactionsCount: { count: 1, precision: 'EXACT' },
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
    ['shopify_release_fulfillment_order_hold', { fulfillment_order_id: '6001', hold_id: 'gid://shopify/FulfillmentHold/9001' }],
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
    name: '#5001',
    total_cents: 19995,
    total_price: '199.95',
    currency: 'USD',
    presentment_total_price: '199.95',
    presentment_currency: 'USD',
    capturable_amount: null,
    capturable_currency: null,
    authorization_transaction_id: null,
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
    holdable_fulfillment_orders: [
      { id: '6001', status: 'open' },
      { id: '6002', status: 'scheduled' },
    ],
    fulfillment_orders_truncated: false,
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
    captured: true,
    pending: false,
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
    locations_complete: true,
    truncated: false,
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
    assert.equal(req.headers.revision, '2026-07-15');
    const parsedUrl = new URL(req.url, 'http://localhost');
    const hasSubscriptionsField = parsedUrl.searchParams.get('additional-fields[profile]') === 'subscriptions';
    if (req.method === 'GET' && parsedUrl.searchParams.has('filter')) {
      return {
        body: {
          data: [{
            id: 'prof_email_1',
            attributes: {
              email: 'vip@example.com',
              ...(hasSubscriptionsField ? { subscriptions: { email: { marketing: { consent: 'SUBSCRIBED' } } } } : {}),
            },
          }],
        },
      };
    }
    if (req.method === 'GET') {
      return {
        body: {
          data: {
            id: 'prof_1',
            attributes: {
              email: 'p@example.com',
              ...(hasSubscriptionsField ? { subscriptions: { email: { marketing: { consent: 'SUBSCRIBED' } } } } : {}),
            },
          },
        },
      };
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
    const createdPayload = JSON.parse(req.body) as {
      customer?: { email?: string };
      messages?: Array<{ sender?: { email?: string } }>;
    };
    assert.equal(createdPayload.messages?.[0]?.sender?.email, createdPayload.customer?.email);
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
  assert.equal(byEmail.subscribed, true);
  assert.equal(byEmail.subscription_status, 'subscribed');
  const byId = await invoke('klaviyo_get_profile', { profile_id: 'prof_1' });
  assert.equal(byId.subscribed, true);
  assert.equal(byId.subscription_status, 'subscribed');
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
  assert.equal(health.availableToolCount, 88);
  assert.equal(health.catalogToolCount, 88);
  assert.equal(health.toolCount, 88);

  const demoList = await mcpRpc(started.url, token, { jsonrpc: '2.0', id: 'demo-list', method: 'tools/list' });
  assert.equal((demoList.json.result.tools as unknown[]).length, 88);

  const demoCalls: Array<[string, Record<string, unknown>]> = [
    ['shopify_get_order', { order_id: '5678904821' }],
    ['shopify_add_order_tag', { order_id: '5678904821', tag: 'vip' }],
    ['shopify_hold_fulfillment_order', { fulfillment_order_id: '99004821', reason: 'OTHER' }],
    ['shopify_release_fulfillment_order_hold', { fulfillment_order_id: '99004821', hold_id: 'gid://shopify/FulfillmentHold/demo_1' }],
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
  assert.equal((health.unconfiguredProviders as string[]).length, 24);
  assert.equal((health.unconfiguredProviders as string[]).includes('slack'), true);
  assert.equal(health.availableToolCount, 26);
  assert.equal(health.catalogToolCount, 88);
  assert.equal(health.toolCount, 26);

  // Live mode with ONLY Shopify configured advertises ONLY the 26 Shopify tools on tools/list with affirmative live _meta
  const liveListed = await mcpRpc(started.url, token, { jsonrpc: '2.0', id: 'live-list', method: 'tools/list' });
  assert.equal(liveListed.json.result._meta.mode, 'live');
  assert.equal(liveListed.json.result._meta.demoMode, false);
  assert.equal(liveListed.json.result._meta.simulated, false);
  const advertisedNames = (liveListed.json.result.tools as Array<{ name: string }>).map(tool => tool.name);
  assert.equal(advertisedNames.length, 26);
  assert.equal(advertisedNames.every(name => name.startsWith('shopify_')), true);
  assert.equal(advertisedNames.includes('slack_post_message'), false);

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
              presentmentCurrencyCode: 'USD',
              totalCapturableSet: {
                presentmentMoney: { amount: '50.00', currencyCode: 'USD' },
                shopMoney: { amount: '50.00', currencyCode: 'USD' },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: '50.00', currencyCode: 'USD' },
                shopMoney: { amount: '50.00', currencyCode: 'USD' },
              },
              transactionsCount: { count: 1, precision: 'EXACT' },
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

test('shopify_hold_fulfillment_order and release_fulfillment_order_hold preserve hold ownership and fail closed without hold_id or release_all', async (t) => {
  const existingFraudHold = 'gid://shopify/FulfillmentHold/1';
  const newlyCreatedHold = 'gid://shopify/FulfillmentHold/2';
  const releaseCalls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  let holdQuerySawFulfillmentHoldField = false;

  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    if (body.query.includes('mutation FulfillmentOrderHold')) {
      holdQuerySawFulfillmentHoldField =
        body.query.includes('fulfillmentHold { id reason }') &&
        !body.query.includes('fulfillmentHolds');
      return {
        body: {
          data: {
            fulfillmentOrderHold: {
              fulfillmentHold: { id: newlyCreatedHold, reason: 'AWAITING_PAYMENT' },
              fulfillmentOrder: {
                id: body.variables.id,
                status: 'ON_HOLD',
                fulfillmentHolds: [{ id: existingFraudHold }, { id: newlyCreatedHold }],
              },
              userErrors: [],
            },
          },
        },
      };
    }
    if (body.query.includes('mutation FulfillmentOrderReleaseHold')) {
      releaseCalls.push(body);
      return {
        body: {
          data: {
            fulfillmentOrderReleaseHold: {
              fulfillmentOrder: { id: body.variables.id, status: 'ON_HOLD' },
              userErrors: [],
            },
          },
        },
      };
    }
    throw new Error(`Unexpected GraphQL query: ${body.query}`);
  });
  t.after(() => shopifyStub.close());

  const token = 'p04-hold-ownership-token-0123456789';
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

  // 1. Hold returns the newly created hold (2), NOT the pre-existing fraud hold (1)
  const holdRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'hold-2',
    method: 'tools/call',
    params: {
      name: 'shopify_hold_fulfillment_order',
      arguments: { fulfillment_order_id: '6001', reason: 'AWAITING_PAYMENT' },
    },
  });
  assert.equal(holdRes.json.result.isError, false, JSON.stringify(holdRes.json.result));
  assert.equal(holdQuerySawFulfillmentHoldField, true);
  assert.equal(holdRes.json.result.structuredContent.hold_id, newlyCreatedHold);
  assert.notEqual(holdRes.json.result.structuredContent.hold_id, existingFraudHold);

  // 2. Calling release WITHOUT hold_id, hold_ids, or release_all: true FAILS CLOSED with HOLD_ID_REQUIRED
  const missingHoldIdRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'release-missing',
    method: 'tools/call',
    params: {
      name: 'shopify_release_fulfillment_order_hold',
      arguments: { fulfillment_order_id: '6001' },
    },
  });
  assert.equal(missingHoldIdRes.json.result.isError, true);
  assert.equal(JSON.parse(missingHoldIdRes.json.result.content[0].text).code, 'HOLD_ID_REQUIRED');
  assert.equal(releaseCalls.length, 0, 'must not call Shopify when hold_id/hold_ids/release_all are omitted');

  // 3. Releasing with release_all: false and no hold_id ALSO fails closed
  const explicitFalseRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'release-false',
    method: 'tools/call',
    params: {
      name: 'shopify_release_fulfillment_order_hold',
      arguments: { fulfillment_order_id: '6001', release_all: false },
    },
  });
  assert.equal(explicitFalseRes.json.result.isError, true);
  assert.equal(JSON.parse(explicitFalseRes.json.result.content[0].text).code, 'HOLD_ID_REQUIRED');
  assert.equal(releaseCalls.length, 0);

  // 4. Specifying BOTH hold_id and release_all: true fails closed with INVALID_ARGUMENTS
  const ambiguousRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'release-ambiguous',
    method: 'tools/call',
    params: {
      name: 'shopify_release_fulfillment_order_hold',
      arguments: { fulfillment_order_id: '6001', hold_id: newlyCreatedHold, release_all: true },
    },
  });
  assert.equal(ambiguousRes.json.result.isError, true);
  assert.equal(JSON.parse(ambiguousRes.json.result.content[0].text).code, 'INVALID_ARGUMENTS');
  assert.equal(releaseCalls.length, 0);

  // 5. Releasing with hold_id passes exact holdIds: ["gid://shopify/FulfillmentHold/2"] so hold 1 stays untouched
  const targetedRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'release-targeted',
    method: 'tools/call',
    params: {
      name: 'shopify_release_fulfillment_order_hold',
      arguments: { fulfillment_order_id: '6001', hold_id: newlyCreatedHold },
    },
  });
  assert.equal(targetedRes.json.result.isError, false, JSON.stringify(targetedRes.json.result));
  assert.deepEqual(releaseCalls[0]!.variables, {
    id: 'gid://shopify/FulfillmentOrder/6001',
    holdIds: [newlyCreatedHold],
  });
  assert.deepEqual(targetedRes.json.result.structuredContent, {
    fulfillment_order_id: '6001',
    released: true,
    released_hold_ids: [newlyCreatedHold],
    released_all: false,
  });

  // 6. Releasing with hold_ids normalizes raw IDs + GIDs into holdIds
  const multiRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'release-multi',
    method: 'tools/call',
    params: {
      name: 'shopify_release_fulfillment_order_hold',
      arguments: { fulfillment_order_id: '6001', hold_ids: ['2', 'gid://shopify/FulfillmentHold/3'] },
    },
  });
  assert.equal(multiRes.json.result.isError, false);
  assert.deepEqual(releaseCalls[1]!.variables, {
    id: 'gid://shopify/FulfillmentOrder/6001',
    holdIds: ['gid://shopify/FulfillmentHold/2', 'gid://shopify/FulfillmentHold/3'],
  });

  // 7. Releasing with explicit release_all: true omits holdIds completely
  const releaseAllRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'release-all',
    method: 'tools/call',
    params: {
      name: 'shopify_release_fulfillment_order_hold',
      arguments: { fulfillment_order_id: '6001', release_all: true },
    },
  });
  assert.equal(releaseAllRes.json.result.isError, false);
  assert.deepEqual(releaseCalls[2]!.variables, {
    id: 'gid://shopify/FulfillmentOrder/6001',
  });
  assert.equal(releaseCalls[2]!.query.includes('holdIds'), false);
  assert.deepEqual(releaseAllRes.json.result.structuredContent, {
    fulfillment_order_id: '6001',
    released: true,
    released_all: true,
  });
});

test('Shopify mutation outcomes fail closed on capture failure, report pending captures honestly, and reject null mutation payloads', async (t) => {
  let captureStatus: 'FAILURE' | 'ERROR' | 'PENDING' | 'NULL_TX' = 'FAILURE';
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
              presentmentCurrencyCode: 'USD',
              totalCapturableSet: {
                presentmentMoney: { amount: '199.95', currencyCode: 'USD' },
                shopMoney: { amount: '199.95', currencyCode: 'USD' },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: '199.95', currencyCode: 'USD' },
                shopMoney: { amount: '199.95', currencyCode: 'USD' },
              },
              transactionsCount: { count: 1, precision: 'EXACT' },
              transactions: [
                {
                  id: 'gid://shopify/OrderTransaction/8101',
                  kind: 'AUTHORIZATION',
                  status: 'SUCCESS',
                  amountSet: {
                    presentmentMoney: { amount: '199.95', currencyCode: 'USD' },
                    shopMoney: { amount: '199.95', currencyCode: 'USD' },
                  },
                  totalUnsettledSet: {
                    presentmentMoney: { amount: '199.95', currencyCode: 'USD' },
                    shopMoney: { amount: '199.95', currencyCode: 'USD' },
                  },
                },
              ],
            },
          },
        },
      };
    }
    if (q.includes('mutation OrderCapture')) {
      if (captureStatus === 'NULL_TX') {
        return { body: { data: { orderCapture: { transaction: null, userErrors: [] } } } };
      }
      return {
        body: {
          data: {
            orderCapture: {
              transaction: {
                id: 'gid://shopify/OrderTransaction/9100',
                status: captureStatus,
                errorCode: captureStatus === 'FAILURE' ? 'CARD_DECLINED' : null,
                amountSet: { shopMoney: { amount: '199.95', currencyCode: 'USD' } },
              },
              userErrors: [],
            },
          },
        },
      };
    }
    // Every other mutation returns null for its top-level payload field (e.g. tagsAdd: null)
    return {
      body: {
        data: {
          tagsAdd: null,
          tagsRemove: null,
          orderUpdate: null,
          metafieldsSet: null,
          orderClose: null,
          publishableUnpublish: null,
          publishablePublish: null,
          productUpdate: null,
          draftOrderCreate: null,
          orderInvoiceSend: null,
        },
      },
    };
  });
  t.after(() => shopifyStub.close());

  const token = 'p05-fail-closed-mutations-token-0123456789';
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

  // 1. shopify_capture_payment throws SHOPIFY_PAYMENT_FAILED on FAILURE, ERROR, and null transaction
  for (const statusCase of ['FAILURE', 'ERROR', 'NULL_TX'] as const) {
    captureStatus = statusCase;
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `cap-${statusCase}`,
      method: 'tools/call',
      params: {
        name: 'shopify_capture_payment',
        arguments: { order_id: '5001', parent_transaction_id: '8101', amount: '199.95', currency: 'USD' },
      },
    });
    assert.equal(res.json.result.isError, true, `expected capture ${statusCase} to fail closed`);
    const err = JSON.parse(res.json.result.content[0].text) as { code: string; provider: string };
    assert.equal(err.code, 'SHOPIFY_PAYMENT_FAILED', statusCase);
    assert.equal(err.provider, 'shopify');
  }

  // 2. shopify_capture_payment with status: PENDING returns honest pending: true, captured: false
  captureStatus = 'PENDING';
  const pendingRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-pending',
    method: 'tools/call',
    params: {
      name: 'shopify_capture_payment',
      arguments: { order_id: '5001', parent_transaction_id: '8101', amount: '199.95', currency: 'USD' },
    },
  });
  assert.equal(pendingRes.json.result.isError, false, JSON.stringify(pendingRes.json.result));
  assert.deepEqual(pendingRes.json.result.structuredContent, {
    order_id: '5001',
    transaction_id: '9100',
    status: 'pending',
    captured: false,
    pending: true,
    amount: '199.95',
    currency: 'USD',
  });
  assert.equal(
    matchesJsonSchema(pendingRes.json.result.structuredContent, top25ByName.get('shopify_capture_payment')!.outputSchema as JsonSchema),
    true,
  );

  // 3. All Shopify mutation handlers fail closed with SHOPIFY_MUTATION_EMPTY_PAYLOAD when payload is null
  const nullPayloadMutations: Array<[string, Record<string, unknown>]> = [
    ['shopify_add_order_tag', { order_id: '5001', tag: 'vip' }],
    ['shopify_remove_order_tags', { order_id: '5001', tags: ['vip'] }],
    ['shopify_update_order_note', { order_id: '5001', note: 'hello' }],
    ['shopify_add_customer_tags', { customer_id: '801', tags: ['vip'] }],
    ['shopify_remove_customer_tags', { customer_id: '801', tags: ['vip'] }],
    ['shopify_add_product_tags', { product_id: '901', tags: ['sale'] }],
    ['shopify_remove_product_tags', { product_id: '901', tags: ['sale'] }],
    ['shopify_set_metafield', { owner_id: 'gid://shopify/Order/5001', namespace: 'custom', key: 'k', type: 'single_line_text_field', value: 'v' }],
    ['shopify_archive_order', { order_id: '5001' }],
    ['shopify_hide_product', { product_id: '901' }],
    ['shopify_hide_product', { product_id: '901', publication_id: '1' }],
    ['shopify_publish_product', { product_id: '901' }],
    ['shopify_publish_product', { product_id: '901', publication_id: '1' }],
    ['shopify_create_draft_order', { email: 'buyer@example.com' }],
    ['shopify_send_order_invoice', { order_id: '5001' }],
  ];
  for (const [name, args] of nullPayloadMutations) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `null-${name}`,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(res.json.result.isError, true, `${name} must fail closed on null GraphQL payload`);
    const err = JSON.parse(res.json.result.content[0].text) as { code: string; provider: string };
    assert.equal(err.code, 'SHOPIFY_MUTATION_EMPTY_PAYLOAD', name);
    assert.equal(err.provider, 'shopify');
  }
});

test('Shopify 2026 OAuth client-credentials token manager supports initial exchange, cached concurrent reuse, proactive 5-minute buffer refresh, and single 401 retry', async (t) => {
  let tokenIssueCount = 0;
  let activeToken = '';
  let forceNextGraphql401 = false;
  let alwaysGraphql401 = false;
  let failTokenExchange = false;
  let fakeNowMs = 1_770_000_000_000;

  const shopifyStub = await startStubHttpServer(req => {
    if (req.url === '/admin/oauth/access_token') {
      assert.equal(req.method, 'POST');
      assert.match(String(req.headers['content-type']), /^application\/x-www-form-urlencoded/);
      const form = new URLSearchParams(req.body);
      assert.equal(form.get('grant_type'), 'client_credentials');
      assert.equal(form.get('client_id'), 'shp_client_id_2026');
      assert.equal(form.get('client_secret'), 'shpss_super_secret_never_leak');
      if (failTokenExchange) {
        return { status: 401, body: { error: 'invalid_client' } };
      }
      tokenIssueCount += 1;
      activeToken = `shpat_oauth_issued_${tokenIssueCount}`;
      return {
        body: {
          access_token: activeToken,
          scope: 'read_orders,write_orders',
          expires_in: 86_399,
        },
      };
    }
    if (req.url === '/admin/api/2026-10/graphql.json') {
      const provided = String(req.headers['x-shopify-access-token'] ?? '');
      if (alwaysGraphql401) {
        return { status: 401, body: { errors: 'Invalid API key or access token' } };
      }
      if (forceNextGraphql401) {
        forceNextGraphql401 = false;
        return { status: 401, body: { errors: 'Token revoked' } };
      }
      if (provided !== activeToken) {
        return { status: 401, body: { errors: 'Expired token' } };
      }
      return {
        body: {
          data: {
            order: {
              id: 'gid://shopify/Order/5001',
              name: '#5001',
              email: 'oauth@shop.test',
              note: null,
              tags: ['oauth2026'],
              displayFulfillmentStatus: 'UNFULFILLED',
              displayFinancialStatus: 'PAID',
              currentTotalPriceSet: { shopMoney: { amount: '120.00', currencyCode: 'USD' } },
              customer: { id: 'gid://shopify/Customer/801' },
              fulfillmentOrders: { nodes: [] },
            },
          },
        },
      };
    }
    throw new Error(`Unexpected Shopify URL: ${req.url}`);
  });
  t.after(() => shopifyStub.close());

  const token = 'p06-shopify-oauth-token-0123456789';
  const baseCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'oauth-shop.myshopify.com',
    SHOPIFY_CLIENT_ID: 'shp_client_id_2026',
    SHOPIFY_CLIENT_SECRET: 'shpss_super_secret_never_leak',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  });
  assert.ok(baseCfg.providers.shopify);
  assert.equal(baseCfg.providers.shopify.accessToken, undefined);
  assert.equal(baseCfg.providers.shopify.clientId, 'shp_client_id_2026');
  assert.equal(baseCfg.providers.shopify.clientSecret, 'shpss_super_secret_never_leak');

  const started = await startCommerceMcpServer({
    ...baseCfg,
    providers: {
      ...baseCfg.providers,
      shopify: {
        ...baseCfg.providers.shopify,
        monotonicNowMs: () => fakeNowMs,
      },
    },
  });
  t.after(() => started.close());

  // 1. Concurrent initial calls deduplicate onto a single token exchange
  const [c1, c2] = await Promise.all([
    mcpRpc(started.url, token, { jsonrpc: '2.0', id: 'c1', method: 'tools/call', params: { name: 'shopify_get_order', arguments: { order_id: '5001' } } }),
    mcpRpc(started.url, token, { jsonrpc: '2.0', id: 'c2', method: 'tools/call', params: { name: 'shopify_get_order', arguments: { order_id: '5001' } } }),
  ]);
  assert.equal(c1.json.result.isError, false, JSON.stringify(c1.json.result));
  assert.equal(c2.json.result.isError, false, JSON.stringify(c2.json.result));
  assert.equal(tokenIssueCount, 1);

  // 2. Subsequent call before refresh buffer (23h 50m later) reuses cached token
  fakeNowMs += (86_399 - 600) * 1000;
  const cachedRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cached',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5001' } },
  });
  assert.equal(cachedRes.json.result.isError, false);
  assert.equal(tokenIssueCount, 1, 'must reuse cached token before 5-minute refresh buffer');

  // 3. Advancing past the 5-minute buffer triggers proactive refresh BEFORE calling GraphQL
  fakeNowMs += 301 * 1000;
  const refreshedRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'proactive-refresh',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5001' } },
  });
  assert.equal(refreshedRes.json.result.isError, false);
  assert.equal(tokenIssueCount, 2, 'must proactively refresh token within 5-minute buffer');

  // 4. 401 Unauthorized on GraphQL triggers forced refresh + single automatic retry
  forceNextGraphql401 = true;
  const retryRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'retry-401',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5001' } },
  });
  assert.equal(retryRes.json.result.isError, false, JSON.stringify(retryRes.json.result));
  assert.equal(tokenIssueCount, 3, '401 must trigger single forced token refresh');

  // 5. Persistent 401 fails closed after a single retry (never infinite loop)
  alwaysGraphql401 = true;
  const persistent401 = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'persistent-401',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5001' } },
  });
  assert.equal(persistent401.json.result.isError, true);
  assert.equal(tokenIssueCount, 4, 'persistent 401 must refresh at most once per request');
  const persistentErr = JSON.parse(persistent401.json.result.content[0].text) as { code: string; status: number; message: string };
  assert.equal(persistentErr.code, 'UPSTREAM_HTTP_ERROR');
  assert.equal(persistentErr.status, 401);
  assert.equal(persistentErr.message.includes('shpss_super_secret_never_leak'), false);
  assert.equal(persistentErr.message.includes('shpat_oauth_issued_'), false);

  // 6. Token exchange failure never leaks client secret
  alwaysGraphql401 = false;
  failTokenExchange = true;
  fakeNowMs += 86_400 * 1000;
  const failedExchange = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'failed-exchange',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5001' } },
  });
  assert.equal(failedExchange.json.result.isError, true);
  const exchangeErrText = failedExchange.json.result.content[0].text as string;
  assert.equal(exchangeErrText.includes('shpss_super_secret_never_leak'), false);
});

test('klaviyo_get_profile requests additional-fields[profile]=subscriptions and returns subscribed:null + subscription_status:unknown when subscriptions are absent', async (t) => {
  const seenUrls: string[] = [];
  const klaviyoStub = await startStubHttpServer(req => {
    seenUrls.push(req.url);
    const parsedUrl = new URL(req.url, 'http://localhost');
    const requestedSubs = parsedUrl.searchParams.get('additional-fields[profile]') === 'subscriptions';
    if (parsedUrl.pathname === '/api/profiles/prof_subscribed/') {
      return {
        body: {
          data: {
            id: 'prof_subscribed',
            attributes: {
              email: 'sub@example.com',
              ...(requestedSubs ? { subscriptions: { email: { marketing: { consent: 'SUBSCRIBED' } } } } : {}),
            },
          },
        },
      };
    }
    if (parsedUrl.pathname === '/api/profiles/prof_unsubscribed/') {
      return {
        body: {
          data: {
            id: 'prof_unsubscribed',
            attributes: {
              email: 'unsub@example.com',
              ...(requestedSubs ? { subscriptions: { email: { marketing: { consent: 'UNSUBSCRIBED' } } } } : {}),
            },
          },
        },
      };
    }
    if (parsedUrl.pathname === '/api/profiles/prof_omitted/') {
      // Upstream omitted attributes.subscriptions completely
      return {
        body: {
          data: {
            id: 'prof_omitted',
            attributes: { email: 'unknown@example.com' },
          },
        },
      };
    }
    return { status: 404, body: { errors: [{ detail: 'Not found' }] } };
  });
  t.after(() => klaviyoStub.close());

  const token = 'klaviyo-subs-test-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    KLAVIYO_API_KEY: 'pk_subs_test',
    KLAVIYO_API_BASE_URL: klaviyoStub.url,
  }));
  t.after(() => started.close());

  const schema = top25ByName.get('klaviyo_get_profile')!.outputSchema as JsonSchema;

  const subRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'k-sub',
    method: 'tools/call',
    params: { name: 'klaviyo_get_profile', arguments: { profile_id: 'prof_subscribed' } },
  });
  assert.equal(subRes.json.result.isError, false);
  assert.deepEqual(subRes.json.result.structuredContent, {
    profile_id: 'prof_subscribed',
    email: 'sub@example.com',
    subscribed: true,
    subscription_status: 'subscribed',
  });
  assert.equal(matchesJsonSchema(subRes.json.result.structuredContent, schema), true);

  const unsubRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'k-unsub',
    method: 'tools/call',
    params: { name: 'klaviyo_get_profile', arguments: { profile_id: 'prof_unsubscribed' } },
  });
  assert.equal(unsubRes.json.result.isError, false);
  assert.deepEqual(unsubRes.json.result.structuredContent, {
    profile_id: 'prof_unsubscribed',
    email: 'unsub@example.com',
    subscribed: false,
    subscription_status: 'unsubscribed',
  });
  assert.equal(matchesJsonSchema(unsubRes.json.result.structuredContent, schema), true);

  const omittedRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'k-omitted',
    method: 'tools/call',
    params: { name: 'klaviyo_get_profile', arguments: { profile_id: 'prof_omitted' } },
  });
  assert.equal(omittedRes.json.result.isError, false);
  assert.deepEqual(omittedRes.json.result.structuredContent, {
    profile_id: 'prof_omitted',
    email: 'unknown@example.com',
    subscribed: null,
    subscription_status: 'unknown',
  });
  assert.equal(matchesJsonSchema(omittedRes.json.result.structuredContent, schema), true);

  assert.equal(seenUrls.length, 3);
  for (const rawUrl of seenUrls) {
    assert.equal(
      new URL(rawUrl, 'http://localhost').searchParams.get('additional-fields[profile]'),
      'subscriptions',
      `expected additional-fields[profile]=subscriptions in ${rawUrl}`,
    );
  }
});

test('shopify_capture_payment selects exact parent_transaction_id, fails closed on ambiguity/missing auth, and preserves presentmentMoney + zero-decimal currencies', async (t) => {
  type TxScenario = 'two_auths' | 'no_auths' | 'eur_presentment' | 'jpy_presentment' | 'krw_presentment' | 'unsettled_partial';
  let scenario: TxScenario = 'two_auths';
  const captureInputs: Array<Record<string, unknown>> = [];
  let sawTransactionsQuery = '';

  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    const q = body.query;
    if (q.includes('query GetOrderTransactions')) {
      sawTransactionsQuery = q;
      if (scenario === 'two_auths') {
        return {
          body: {
            data: {
              order: {
                id: body.variables.id,
                currencyCode: 'USD',
                presentmentCurrencyCode: 'USD',
                totalCapturableSet: {
                  presentmentMoney: { amount: '90.00', currencyCode: 'USD' },
                  shopMoney: { amount: '90.00', currencyCode: 'USD' },
                },
                totalOutstandingSet: {
                  presentmentMoney: { amount: '90.00', currencyCode: 'USD' },
                  shopMoney: { amount: '90.00', currencyCode: 'USD' },
                },
                transactionsCount: { count: 4, precision: 'EXACT' },
                transactions: [
                  {
                    id: 'gid://shopify/OrderTransaction/101',
                    kind: 'AUTHORIZATION',
                    status: 'SUCCESS',
                    amountSet: {
                      presentmentMoney: { amount: '19.00', currencyCode: 'USD' },
                      shopMoney: { amount: '19.00', currencyCode: 'USD' },
                    },
                    totalUnsettledSet: {
                      presentmentMoney: { amount: '9.00', currencyCode: 'USD' },
                      shopMoney: { amount: '9.00', currencyCode: 'USD' },
                    },
                  },
                  {
                    id: 'gid://shopify/OrderTransaction/102',
                    kind: 'AUTHORIZATION',
                    status: 'SUCCESS',
                    amountSet: {
                      presentmentMoney: { amount: '81.00', currencyCode: 'USD' },
                      shopMoney: { amount: '81.00', currencyCode: 'USD' },
                    },
                    totalUnsettledSet: {
                      presentmentMoney: { amount: '81.00', currencyCode: 'USD' },
                      shopMoney: { amount: '81.00', currencyCode: 'USD' },
                    },
                  },
                  {
                    id: 'gid://shopify/OrderTransaction/103',
                    kind: 'AUTHORIZATION',
                    status: 'FAILURE',
                    amountSet: {
                      presentmentMoney: { amount: '50.00', currencyCode: 'USD' },
                      shopMoney: { amount: '50.00', currencyCode: 'USD' },
                    },
                  },
                  {
                    id: 'gid://shopify/OrderTransaction/104',
                    kind: 'CAPTURE',
                    status: 'SUCCESS',
                    amountSet: {
                      presentmentMoney: { amount: '10.00', currencyCode: 'USD' },
                      shopMoney: { amount: '10.00', currencyCode: 'USD' },
                    },
                  },
                ],
              },
            },
          },
        };
      }
      if (scenario === 'no_auths') {
        return {
          body: {
            data: {
              order: {
                id: body.variables.id,
                currencyCode: 'USD',
                totalCapturableSet: {
                  presentmentMoney: { amount: '0.00', currencyCode: 'USD' },
                  shopMoney: { amount: '0.00', currencyCode: 'USD' },
                },
                transactionsCount: { count: 1, precision: 'EXACT' },
                transactions: [
                  {
                    id: 'gid://shopify/OrderTransaction/201',
                    kind: 'AUTHORIZATION',
                    status: 'FAILURE',
                    amountSet: { shopMoney: { amount: '40.00', currencyCode: 'USD' } },
                  },
                ],
              },
            },
          },
        };
      }
      if (scenario === 'eur_presentment') {
        return {
          body: {
            data: {
              order: {
                id: body.variables.id,
                currencyCode: 'USD',
                presentmentCurrencyCode: 'EUR',
                totalCapturableSet: {
                  presentmentMoney: { amount: '89.50', currencyCode: 'EUR' },
                  shopMoney: { amount: '97.25', currencyCode: 'USD' },
                },
                totalOutstandingSet: {
                  presentmentMoney: { amount: '89.50', currencyCode: 'EUR' },
                  shopMoney: { amount: '97.25', currencyCode: 'USD' },
                },
                transactionsCount: { count: 1, precision: 'EXACT' },
                transactions: [
                  {
                    id: 'gid://shopify/OrderTransaction/301',
                    kind: 'AUTHORIZATION',
                    status: 'SUCCESS',
                    amountSet: {
                      presentmentMoney: { amount: '89.50', currencyCode: 'EUR' },
                      shopMoney: { amount: '97.25', currencyCode: 'USD' },
                    },
                  },
                ],
              },
            },
          },
        };
      }
      if (scenario === 'jpy_presentment') {
        return {
          body: {
            data: {
              order: {
                id: body.variables.id,
                currencyCode: 'USD',
                presentmentCurrencyCode: 'JPY',
                totalCapturableSet: {
                  presentmentMoney: { amount: '1500', currencyCode: 'JPY' },
                  shopMoney: { amount: '10.00', currencyCode: 'USD' },
                },
                totalOutstandingSet: {
                  presentmentMoney: { amount: '1500', currencyCode: 'JPY' },
                  shopMoney: { amount: '10.00', currencyCode: 'USD' },
                },
                transactionsCount: { count: 1, precision: 'EXACT' },
                transactions: [
                  {
                    id: 'gid://shopify/OrderTransaction/401',
                    kind: 'AUTHORIZATION',
                    status: 'SUCCESS',
                    amountSet: {
                      presentmentMoney: { amount: '1500', currencyCode: 'JPY' },
                      shopMoney: { amount: '10.00', currencyCode: 'USD' },
                    },
                  },
                ],
              },
            },
          },
        };
      }
      if (scenario === 'krw_presentment') {
        return {
          body: {
            data: {
              order: {
                id: body.variables.id,
                currencyCode: 'USD',
                presentmentCurrencyCode: 'KRW',
                totalCapturableSet: {
                  presentmentMoney: { amount: '25000', currencyCode: 'KRW' },
                  shopMoney: { amount: '18.50', currencyCode: 'USD' },
                },
                totalOutstandingSet: {
                  presentmentMoney: { amount: '25000', currencyCode: 'KRW' },
                  shopMoney: { amount: '18.50', currencyCode: 'USD' },
                },
                transactionsCount: { count: 1, precision: 'EXACT' },
                transactions: [
                  {
                    id: 'gid://shopify/OrderTransaction/402',
                    kind: 'AUTHORIZATION',
                    status: 'SUCCESS',
                    amountSet: {
                      presentmentMoney: { amount: '25000', currencyCode: 'KRW' },
                      shopMoney: { amount: '18.50', currencyCode: 'USD' },
                    },
                  },
                ],
              },
            },
          },
        };
      }
      return {
        body: {
          data: {
            order: {
              id: body.variables.id,
              currencyCode: 'USD',
              presentmentCurrencyCode: 'EUR',
              totalCapturableSet: {
                presentmentMoney: { amount: '40.50', currencyCode: 'EUR' },
                shopMoney: { amount: '44.00', currencyCode: 'USD' },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: '40.50', currencyCode: 'EUR' },
                shopMoney: { amount: '44.00', currencyCode: 'USD' },
              },
              transactionsCount: { count: 1, precision: 'EXACT' },
              transactions: [
                {
                  id: 'gid://shopify/OrderTransaction/501',
                  kind: 'AUTHORIZATION',
                  status: 'SUCCESS',
                  amountSet: {
                    presentmentMoney: { amount: '81.00', currencyCode: 'EUR' },
                    shopMoney: { amount: '88.00', currencyCode: 'USD' },
                  },
                  totalUnsettledSet: {
                    presentmentMoney: { amount: '40.50', currencyCode: 'EUR' },
                    shopMoney: { amount: '44.00', currencyCode: 'USD' },
                  },
                },
              ],
            },
          },
        },
      };
    }
    if (q.includes('mutation OrderCapture')) {
      const input = body.variables.input as Record<string, unknown>;
      captureInputs.push(input);
      const currency = String(input.currency ?? 'USD');
      return {
        body: {
          data: {
            orderCapture: {
              transaction: {
                id: `gid://shopify/OrderTransaction/9${captureInputs.length}`,
                status: 'SUCCESS',
                amountSet: {
                  presentmentMoney: { amount: String(input.amount), currencyCode: currency },
                  shopMoney: { amount: '99.99', currencyCode: 'USD' },
                },
              },
              userErrors: [],
            },
          },
        },
      };
    }
    return { body: { data: {} } };
  });
  t.after(() => shopifyStub.close());

  const token = 'p0-1-capture-payment-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  }));
  t.after(() => started.close());

  const schema = top25ByName.get('shopify_capture_payment')!.outputSchema as JsonSchema;

  // 1. Two-auth probe: Tx 1 $19.00, Tx 2 $81.00 — capturing Tx 2 without amount MUST capture $81.00 on Tx 2, NEVER $19.00
  scenario = 'two_auths';
  const tx2Res = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-tx2',
    method: 'tools/call',
    params: {
      name: 'shopify_capture_payment',
      arguments: { order_id: '5001', parent_transaction_id: 'gid://shopify/OrderTransaction/102' },
    },
  });
  assert.equal(tx2Res.json.result.isError, false, JSON.stringify(tx2Res.json.result));
  assert.deepEqual(captureInputs[0], {
    id: 'gid://shopify/Order/5001',
    parentTransactionId: 'gid://shopify/OrderTransaction/102',
    amount: '81.00',
    currency: 'USD',
  });
  assert.equal(tx2Res.json.result.structuredContent.amount, '81.00');
  assert.equal(tx2Res.json.result.structuredContent.currency, 'USD');
  assert.equal(matchesJsonSchema(tx2Res.json.result.structuredContent, schema), true);
  assert.match(sawTransactionsQuery, /transactions\(first: 250\)/);
  assert.match(sawTransactionsQuery, /transactionsCount\s*\{\s*count\s+precision\s*\}/);
  assert.match(sawTransactionsQuery, /presentmentMoney/);
  assert.match(sawTransactionsQuery, /totalUnsettledSet/);

  // Numeric suffix matching for parent_transaction_id also selects Tx 2 ($81.00)
  const tx2NumericRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-tx2-numeric',
    method: 'tools/call',
    params: {
      name: 'shopify_capture_payment',
      arguments: { order_id: '5001', parent_transaction_id: '102' },
    },
  });
  assert.equal(tx2NumericRes.json.result.isError, false);
  assert.equal(captureInputs[1]!.parentTransactionId, 'gid://shopify/OrderTransaction/102');
  assert.equal(captureInputs[1]!.amount, '81.00');

  // 2. Ambiguous multi-auth without parent_transaction_id MUST fail closed with SHOPIFY_AMBIGUOUS_AUTHORIZATION
  const countBeforeAmbiguous = captureInputs.length;
  const ambiguousRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-ambiguous',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '5001' } },
  });
  assert.equal(ambiguousRes.json.result.isError, true);
  assert.equal(JSON.parse(ambiguousRes.json.result.content[0].text).code, 'SHOPIFY_AMBIGUOUS_AUTHORIZATION');
  assert.equal(captureInputs.length, countBeforeAmbiguous, 'ambiguous capture must never execute orderCapture');

  // 3. Explicit parent_transaction_id pointing to missing, failed, or non-authorization tx MUST fail closed with SHOPIFY_AUTHORIZATION_NOT_FOUND
  for (const badTxId of ['999', '103', '104']) {
    const missingRes = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `cap-bad-${badTxId}`,
      method: 'tools/call',
      params: { name: 'shopify_capture_payment', arguments: { order_id: '5001', parent_transaction_id: badTxId } },
    });
    assert.equal(missingRes.json.result.isError, true, badTxId);
    assert.equal(JSON.parse(missingRes.json.result.content[0].text).code, 'SHOPIFY_AUTHORIZATION_NOT_FOUND', badTxId);
  }
  assert.equal(captureInputs.length, countBeforeAmbiguous);

  // 4. Zero successful authorizations fails closed with SHOPIFY_AUTHORIZATION_NOT_FOUND
  scenario = 'no_auths';
  const noAuthRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-no-auth',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '5001' } },
  });
  assert.equal(noAuthRes.json.result.isError, true);
  assert.equal(JSON.parse(noAuthRes.json.result.content[0].text).code, 'SHOPIFY_AUTHORIZATION_NOT_FOUND');

  // 5. Multi-currency EUR prefers presentmentMoney (89.50 EUR) over shopMoney (97.25 USD)
  scenario = 'eur_presentment';
  const eurRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-eur',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '5001' } },
  });
  assert.equal(eurRes.json.result.isError, false, JSON.stringify(eurRes.json.result));
  assert.deepEqual(captureInputs.at(-1), {
    id: 'gid://shopify/Order/5001',
    parentTransactionId: 'gid://shopify/OrderTransaction/301',
    amount: '89.50',
    currency: 'EUR',
  });
  assert.equal(eurRes.json.result.structuredContent.amount, '89.50');
  assert.equal(eurRes.json.result.structuredContent.currency, 'EUR');

  // 6. Zero-decimal JPY preserves exact "1500" (never corrupted to "1500.00") and uses JPY presentmentMoney
  scenario = 'jpy_presentment';
  const jpyRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-jpy',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '5001' } },
  });
  assert.equal(jpyRes.json.result.isError, false, JSON.stringify(jpyRes.json.result));
  assert.deepEqual(captureInputs.at(-1), {
    id: 'gid://shopify/Order/5001',
    parentTransactionId: 'gid://shopify/OrderTransaction/401',
    amount: '1500',
    currency: 'JPY',
  });
  assert.equal(jpyRes.json.result.structuredContent.amount, '1500');
  assert.equal(jpyRes.json.result.structuredContent.currency, 'JPY');

  // 7. Zero-decimal KRW numeric amount respects ISO decimals without adding .00
  scenario = 'krw_presentment';
  const krwRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-krw',
    method: 'tools/call',
    params: {
      name: 'shopify_capture_payment',
      arguments: { order_id: '5001', parent_transaction_id: '402', amount: 25000, currency: 'KRW' },
    },
  });
  assert.equal(krwRes.json.result.isError, false);
  assert.equal(captureInputs.at(-1)!.amount, '25000');
  assert.equal(krwRes.json.result.structuredContent.amount, '25000');
  assert.equal(krwRes.json.result.structuredContent.currency, 'KRW');

  // 8. totalUnsettledSet is preferred over amountSet when present
  scenario = 'unsettled_partial';
  const unsettledRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-unsettled',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '5001' } },
  });
  assert.equal(unsettledRes.json.result.isError, false);
  assert.equal(captureInputs.at(-1)!.amount, '40.50');
  assert.equal(captureInputs.at(-1)!.currency, 'EUR');
});

test('shopify_list_orders translates financial_status, fulfillment_status, status, query, and honors limit up to 250 while failing closed above 250', async (t) => {
  const seenVariables: Array<Record<string, unknown>> = [];
  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    if (body.query.includes('query ListOrders')) {
      seenVariables.push(body.variables);
      return {
        body: {
          data: {
            orders: {
              edges: [{
                node: {
                  id: 'gid://shopify/Order/7001',
                  name: '#7001',
                  displayFulfillmentStatus: 'UNFULFILLED',
                  currentTotalPriceSet: { shopMoney: { amount: '125.00' } },
                },
              }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }
    return { body: { data: {} } };
  });
  t.after(() => shopifyStub.close());

  const token = 'p0-2-list-orders-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  }));
  t.after(() => started.close());

  // Exact Astra 6.3 v3 probe: { limit: 200, financial_status: 'paid', fulfillment_status: 'unfulfilled' }
  const probeRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'list-probe',
    method: 'tools/call',
    params: {
      name: 'shopify_list_orders',
      arguments: { limit: 200, financial_status: 'paid', fulfillment_status: 'unfulfilled' },
    },
  });
  assert.equal(probeRes.json.result.isError, false, JSON.stringify(probeRes.json.result));
  assert.equal(seenVariables.length, 1);
  assert.equal(seenVariables[0]!.first, 200);
  const probeQuery = String(seenVariables[0]!.query ?? '');
  assert.match(probeQuery, /\bfinancial_status:paid\b/);
  assert.match(probeQuery, /\bfulfillment_status:unfulfilled\b/);

  // Combined query + status + financial_status + fulfillment_status + limit 250 + cursor
  const combinedRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'list-combined',
    method: 'tools/call',
    params: {
      name: 'shopify_list_orders',
      arguments: {
        limit: 250,
        cursor: 'cur_250',
        query: 'tag:vip',
        status: 'open',
        financial_status: 'paid',
        fulfillment_status: 'unfulfilled',
      },
    },
  });
  assert.equal(combinedRes.json.result.isError, false, JSON.stringify(combinedRes.json.result));
  assert.equal(seenVariables[1]!.first, 250);
  assert.equal(seenVariables[1]!.after, 'cur_250');
  assert.equal(seenVariables[1]!.query, 'tag:vip status:open financial_status:paid fulfillment_status:unfulfilled');

  // Limit > 250 and invalid filter characters fail closed without hitting upstream
  const countBeforeBad = seenVariables.length;
  for (const badArgs of [
    { limit: 251 },
    { limit: 0 },
    { financial_status: 'paid OR status:cancelled' },
  ]) {
    const badRes = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `list-bad-${JSON.stringify(badArgs)}`,
      method: 'tools/call',
      params: { name: 'shopify_list_orders', arguments: badArgs },
    });
    assert.equal(badRes.json.result.isError, true, JSON.stringify(badArgs));
    assert.equal(JSON.parse(badRes.json.result.content[0].text).code, 'INVALID_ARGUMENTS', JSON.stringify(badArgs));
  }
  assert.equal(seenVariables.length, countBeforeBad);
});

test('shopify_get_order returns name, queries fulfillmentOrders(first: 50), and filters holdable_fulfillment_orders strictly to OPEN/IN_PROGRESS/SCHEDULED', async (t) => {
  let seenQuery = '';
  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    seenQuery = body.query;
    return {
      body: {
        data: {
          order: {
            id: 'gid://shopify/Order/820982911946154501',
            name: '#9042',
            email: 'ops@example.com',
            note: null,
            tags: ['vip'],
            displayFulfillmentStatus: 'PARTIALLY_FULFILLED',
            displayFinancialStatus: 'PAID',
            currentTotalPriceSet: { shopMoney: { amount: '620.00', currencyCode: 'USD' } },
            customer: { id: 'gid://shopify/Customer/820982911946154509' },
            fulfillmentOrders: {
              nodes: [
                { id: 'gid://shopify/FulfillmentOrder/111', status: 'CLOSED' },
                { id: 'gid://shopify/FulfillmentOrder/222', status: 'OPEN' },
                { id: 'gid://shopify/FulfillmentOrder/333', status: 'CANCELLED' },
                { id: 'gid://shopify/FulfillmentOrder/444', status: 'IN_PROGRESS' },
                { id: 'gid://shopify/FulfillmentOrder/555', status: 'ON_HOLD' },
                { id: 'gid://shopify/FulfillmentOrder/666', status: 'SCHEDULED' },
              ],
            },
          },
        },
      },
    };
  });
  t.after(() => shopifyStub.close());

  const token = 'p0-3-p0-5-get-order-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  }));
  t.after(() => started.close());

  const res = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'get-order-holdable',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: 'gid://shopify/Order/820982911946154501' } },
  });
  assert.equal(res.json.result.isError, false, JSON.stringify(res.json.result));
  assert.match(seenQuery, /fulfillmentOrders\(first: 50\)/);
  const out = res.json.result.structuredContent;
  assert.equal(matchesJsonSchema(out, top25ByName.get('shopify_get_order')!.outputSchema as JsonSchema), true);
  assert.equal(out.order_id, '820982911946154501');
  assert.equal(out.order_number, '#9042');
  assert.equal(out.name, '#9042');
  assert.equal(out.fulfillment_orders.length, 6);
  assert.deepEqual(out.holdable_fulfillment_orders, [
    { id: '222', status: 'open' },
    { id: '444', status: 'in_progress' },
    { id: '666', status: 'scheduled' },
  ]);
});

test('shopify_get_order returns presentment money and binds authorization_transaction_id only when single unambiguous AUTHORIZATION exists', async (t) => {
  let scenario: 'single_eur' | 'multi_auth' | 'no_auth' = 'single_eur';
  let seenQuery = '';
  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    seenQuery = body.query;
    const baseOrder = {
      id: 'gid://shopify/Order/5098',
      name: '#5098',
      email: 'eur@example.com',
      note: null,
      tags: ['high-risk'],
      displayFulfillmentStatus: 'UNFULFILLED',
      displayFinancialStatus: 'AUTHORIZED',
      currentTotalPriceSet: {
        shopMoney: { amount: '610.00', currencyCode: 'USD' },
        presentmentMoney: { amount: '550.00', currencyCode: 'EUR' },
      },
      totalPriceSet: {
        shopMoney: { amount: '610.00', currencyCode: 'USD' },
        presentmentMoney: { amount: '550.00', currencyCode: 'EUR' },
      },
      totalCapturableSet: {
        presentmentMoney: { amount: '550.00', currencyCode: 'EUR' },
        shopMoney: { amount: '610.00', currencyCode: 'USD' },
      },
      customer: { id: 'gid://shopify/Customer/801' },
      fulfillmentOrders: { nodes: [] },
    };
    if (scenario === 'single_eur') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              transactionsCount: { count: 2, precision: 'EXACT' },
              transactions: [
                {
                  id: 'gid://shopify/OrderTransaction/7701',
                  kind: 'AUTHORIZATION',
                  status: 'SUCCESS',
                  amountSet: {
                    presentmentMoney: { amount: '550.00', currencyCode: 'EUR' },
                    shopMoney: { amount: '610.00', currencyCode: 'USD' },
                  },
                  totalUnsettledSet: {
                    presentmentMoney: { amount: '550.00', currencyCode: 'EUR' },
                    shopMoney: { amount: '610.00', currencyCode: 'USD' },
                  },
                },
                {
                  id: 'gid://shopify/OrderTransaction/7702',
                  kind: 'AUTHORIZATION',
                  status: 'FAILURE',
                  amountSet: {
                    presentmentMoney: { amount: '550.00', currencyCode: 'EUR' },
                  },
                },
              ],
            },
          },
        },
      };
    }
    if (scenario === 'multi_auth') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              transactionsCount: { count: 2, precision: 'EXACT' },
              transactions: [
                {
                  id: 'gid://shopify/OrderTransaction/7701',
                  kind: 'AUTHORIZATION',
                  status: 'SUCCESS',
                  amountSet: { presentmentMoney: { amount: '250.00', currencyCode: 'EUR' } },
                },
                {
                  id: 'gid://shopify/OrderTransaction/7702',
                  kind: 'AUTHORIZATION',
                  status: 'SUCCESS',
                  amountSet: { presentmentMoney: { amount: '300.00', currencyCode: 'EUR' } },
                },
              ],
            },
          },
        },
      };
    }
    return {
      body: {
        data: {
          order: {
            ...baseOrder,
            transactionsCount: { count: 0, precision: 'EXACT' },
            transactions: [],
          },
        },
      },
    };
  });
  t.after(() => shopifyStub.close());

  const token = 'p0-4-get-order-presentment-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  }));
  t.after(() => started.close());

  const schema = top25ByName.get('shopify_get_order')!.outputSchema as JsonSchema;

  // 1. Single unambiguous EUR authorization returns presentment money & auth transaction ID
  scenario = 'single_eur';
  const singleRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'single-eur',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5098' } },
  });
  assert.equal(singleRes.json.result.isError, false, JSON.stringify(singleRes.json.result));
  assert.match(seenQuery, /totalPriceSet/);
  assert.match(seenQuery, /presentmentMoney/);
  assert.match(seenQuery, /transactionsCount\s*\{\s*count\s+precision\s*\}/);
  assert.match(seenQuery, /transactions\(first: 250\)/);
  assert.match(seenQuery, /totalUnsettledSet/);
  const singleOut = singleRes.json.result.structuredContent;
  assert.equal(matchesJsonSchema(singleOut, schema), true);
  assert.equal(singleOut.total_price, '610.00');
  assert.equal(singleOut.currency, 'USD');
  assert.equal(singleOut.presentment_total_price, '550.00');
  assert.equal(singleOut.presentment_currency, 'EUR');
  assert.equal(singleOut.capturable_amount, '550.00');
  assert.equal(singleOut.capturable_currency, 'EUR');
  assert.equal(singleOut.authorization_transaction_id, '7701');

  // 2. Multiple successful authorizations -> authorization_transaction_id & capturable fields MUST be null
  scenario = 'multi_auth';
  const multiRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'multi-auth',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5098' } },
  });
  assert.equal(multiRes.json.result.isError, false);
  const multiOut = multiRes.json.result.structuredContent;
  assert.equal(matchesJsonSchema(multiOut, schema), true);
  assert.equal(multiOut.presentment_total_price, '550.00');
  assert.equal(multiOut.presentment_currency, 'EUR');
  assert.equal(multiOut.authorization_transaction_id, null);
  assert.equal(multiOut.capturable_amount, null);
  assert.equal(multiOut.capturable_currency, null);

  // 3. Zero authorizations -> authorization_transaction_id & capturable fields MUST be null
  scenario = 'no_auth';
  const noneRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'no-auth',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5098' } },
  });
  assert.equal(noneRes.json.result.isError, false);
  const noneOut = noneRes.json.result.structuredContent;
  assert.equal(matchesJsonSchema(noneOut, schema), true);
  assert.equal(noneOut.authorization_transaction_id, null);
  assert.equal(noneOut.capturable_amount, null);
  assert.equal(noneOut.capturable_currency, null);
});

test('shopify_capture_payment rejects conflicting currency and pending/exhausted capture balances before orderCapture', async (t) => {
  type Scenario = 'eur_auth' | 'pending_capture_zero_capturable' | 'awaiting_response_capture' | 'partial_capturable_200' | 'zero_capturable_no_pending';
  let scenario: Scenario = 'eur_auth';
  let orderCaptureCalls = 0;
  let seenCaptureLookupQuery = '';

  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    const q = body.query;
    if (q.includes('mutation OrderCapture')) {
      orderCaptureCalls += 1;
      return {
        body: {
          data: {
            orderCapture: {
              transaction: {
                id: 'gid://shopify/OrderTransaction/9999',
                status: 'SUCCESS',
                amountSet: { presentmentMoney: { amount: '200.00', currencyCode: 'EUR' } },
              },
              userErrors: [],
            },
          },
        },
      };
    }

    if (q.includes('query GetOrderTransactions')) {
      seenCaptureLookupQuery = q;
    }

    const baseOrder = {
      id: 'gid://shopify/Order/5098',
      name: '#5098',
      email: 'eur@example.com',
      note: null,
      tags: ['high-risk'],
      currencyCode: 'USD',
      presentmentCurrencyCode: 'EUR',
      displayFulfillmentStatus: 'UNFULFILLED',
      displayFinancialStatus: 'AUTHORIZED',
      currentTotalPriceSet: {
        shopMoney: { amount: '650.00', currencyCode: 'USD' },
        presentmentMoney: { amount: '600.00', currencyCode: 'EUR' },
      },
      totalPriceSet: {
        shopMoney: { amount: '650.00', currencyCode: 'USD' },
        presentmentMoney: { amount: '600.00', currencyCode: 'EUR' },
      },
      customer: { id: 'gid://shopify/Customer/801' },
      fulfillmentOrders: { nodes: [] },
    };

    const authTx = {
      id: 'gid://shopify/OrderTransaction/7701',
      kind: 'AUTHORIZATION',
      status: 'SUCCESS',
      amountSet: {
        presentmentMoney: { amount: '600.00', currencyCode: 'EUR' },
        shopMoney: { amount: '650.00', currencyCode: 'USD' },
      },
      totalUnsettledSet: {
        presentmentMoney: { amount: '600.00', currencyCode: 'EUR' },
        shopMoney: { amount: '650.00', currencyCode: 'USD' },
      },
    };

    if (scenario === 'eur_auth') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              totalCapturableSet: {
                presentmentMoney: { amount: '600.00', currencyCode: 'EUR' },
                shopMoney: { amount: '650.00', currencyCode: 'USD' },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: '600.00', currencyCode: 'EUR' },
                shopMoney: { amount: '650.00', currencyCode: 'USD' },
              },
              transactionsCount: { count: 1, precision: 'EXACT' },
              transactions: [authTx],
            },
          },
        },
      };
    }

    if (scenario === 'pending_capture_zero_capturable') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              totalCapturableSet: {
                presentmentMoney: { amount: '0.00', currencyCode: 'EUR' },
                shopMoney: { amount: '0.00', currencyCode: 'USD' },
              },
              transactionsCount: { count: 2, precision: 'EXACT' },
              transactions: [
                authTx,
                {
                  id: 'gid://shopify/OrderTransaction/7702',
                  kind: 'CAPTURE',
                  status: 'PENDING',
                  amountSet: {
                    presentmentMoney: { amount: '600.00', currencyCode: 'EUR' },
                    shopMoney: { amount: '650.00', currencyCode: 'USD' },
                  },
                },
              ],
            },
          },
        },
      };
    }

    if (scenario === 'awaiting_response_capture') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              totalCapturableSet: {
                presentmentMoney: { amount: '600.00', currencyCode: 'EUR' },
                shopMoney: { amount: '650.00', currencyCode: 'USD' },
              },
              transactionsCount: { count: 2, precision: 'EXACT' },
              transactions: [
                authTx,
                {
                  id: 'gid://shopify/OrderTransaction/7703',
                  kind: 'CAPTURE',
                  status: 'AWAITING_RESPONSE',
                  amountSet: {
                    presentmentMoney: { amount: '600.00', currencyCode: 'EUR' },
                  },
                },
              ],
            },
          },
        },
      };
    }

    if (scenario === 'partial_capturable_200') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              totalCapturableSet: {
                presentmentMoney: { amount: '200.00', currencyCode: 'EUR' },
                shopMoney: { amount: '216.00', currencyCode: 'USD' },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: '200.00', currencyCode: 'EUR' },
                shopMoney: { amount: '216.00', currencyCode: 'USD' },
              },
              transactionsCount: { count: 1, precision: 'EXACT' },
              transactions: [authTx],
            },
          },
        },
      };
    }

    return {
      body: {
        data: {
          order: {
            ...baseOrder,
            totalCapturableSet: {
              presentmentMoney: { amount: '0.00', currencyCode: 'EUR' },
              shopMoney: { amount: '0.00', currencyCode: 'USD' },
            },
            transactionsCount: { count: 1, precision: 'EXACT' },
            transactions: [authTx],
          },
        },
      },
    };
  });
  t.after(() => shopifyStub.close());

  const token = 'p0-3-capture-guards-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  }));
  t.after(() => started.close());

  const getOrderSchema = top25ByName.get('shopify_get_order')!.outputSchema as JsonSchema;

  // Defect A: explicit currency 'USD' (even lowercase 'usd') against EUR authorization MUST fail closed with CAPTURE_CURRENCY_MISMATCH
  // both when parent_transaction_id + amount are provided AND when omitted
  scenario = 'eur_auth';
  for (const args of [
    { order_id: '5098', currency: 'USD' },
    { order_id: '5098', currency: 'usd', amount: '600.00' },
    { order_id: '5098', parent_transaction_id: '7701', amount: '600.00', currency: 'USD' },
  ]) {
    const mismatchRes = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `mismatch-${JSON.stringify(args)}`,
      method: 'tools/call',
      params: { name: 'shopify_capture_payment', arguments: args },
    });
    assert.equal(mismatchRes.json.result.isError, true, JSON.stringify(args));
    assert.equal(JSON.parse(mismatchRes.json.result.content[0].text).code, 'CAPTURE_CURRENCY_MISMATCH', JSON.stringify(args));
  }
  assert.equal(orderCaptureCalls, 0, 'conflicting currency must never issue orderCapture');
  assert.match(seenCaptureLookupQuery, /totalCapturableSet/);

  // Defect B1: auth totalUnsettledSet is EUR 600, but PENDING capture exists and totalCapturableSet is EUR 0
  scenario = 'pending_capture_zero_capturable';
  const pendingOrderRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'get-pending-capture',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5098' } },
  });
  assert.equal(pendingOrderRes.json.result.isError, false);
  const pendingOrderOut = pendingOrderRes.json.result.structuredContent;
  assert.equal(matchesJsonSchema(pendingOrderOut, getOrderSchema), true);
  assert.equal(pendingOrderOut.capturable_amount, null);
  assert.equal(pendingOrderOut.capturable_currency, null);
  assert.equal(pendingOrderOut.authorization_transaction_id, null);

  const pendingCapRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-pending-exists',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '5098', parent_transaction_id: '7701', amount: '600.00', currency: 'EUR' } },
  });
  assert.equal(pendingCapRes.json.result.isError, true);
  assert.equal(JSON.parse(pendingCapRes.json.result.content[0].text).code, 'CAPTURE_PENDING_EXISTS');
  assert.equal(orderCaptureCalls, 0);

  // Defect B2: AWAITING_RESPONSE capture also blocks both shopify_get_order and shopify_capture_payment
  scenario = 'awaiting_response_capture';
  const awaitingOrderRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'get-awaiting-capture',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5098' } },
  });
  assert.equal(awaitingOrderRes.json.result.structuredContent.capturable_amount, null);
  assert.equal(awaitingOrderRes.json.result.structuredContent.authorization_transaction_id, null);

  const awaitingCapRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-awaiting-exists',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '5098' } },
  });
  assert.equal(awaitingCapRes.json.result.isError, true);
  assert.equal(JSON.parse(awaitingCapRes.json.result.content[0].text).code, 'CAPTURE_PENDING_EXISTS');
  assert.equal(orderCaptureCalls, 0);

  // Defect B3: totalCapturableSet === 0 with no pending capture -> shopify_get_order returns null and capture throws CAPTURE_EXCEEDS_CAPTURABLE
  scenario = 'zero_capturable_no_pending';
  const zeroOrderRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'get-zero-capturable',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5098' } },
  });
  assert.equal(zeroOrderRes.json.result.structuredContent.capturable_amount, null);
  assert.equal(zeroOrderRes.json.result.structuredContent.authorization_transaction_id, null);

  const zeroCapRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-zero-capturable',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '5098', amount: '10.00', currency: 'EUR' } },
  });
  assert.equal(zeroCapRes.json.result.isError, true);
  assert.equal(JSON.parse(zeroCapRes.json.result.content[0].text).code, 'CAPTURE_EXCEEDS_CAPTURABLE');
  assert.equal(orderCaptureCalls, 0);

  // Defect B4: partial totalCapturableSet EUR 200 vs auth unsettled EUR 600 -> shopify_get_order caps at 200.00,
  // requesting 200.01 fails closed with CAPTURE_EXCEEDS_CAPTURABLE, requesting 200.00 succeeds
  scenario = 'partial_capturable_200';
  const partialOrderRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'get-partial-capturable',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '5098' } },
  });
  assert.equal(partialOrderRes.json.result.structuredContent.capturable_amount, '200.00');
  assert.equal(partialOrderRes.json.result.structuredContent.capturable_currency, 'EUR');
  assert.equal(partialOrderRes.json.result.structuredContent.authorization_transaction_id, '7701');

  const overCapRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-over-capturable',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '5098', amount: '200.01', currency: 'EUR' } },
  });
  assert.equal(overCapRes.json.result.isError, true);
  assert.equal(JSON.parse(overCapRes.json.result.content[0].text).code, 'CAPTURE_EXCEEDS_CAPTURABLE');
  assert.equal(orderCaptureCalls, 0);

  const exactCapRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-exact-capturable',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '5098', parent_transaction_id: '7701', amount: '200.00', currency: 'EUR' } },
  });
  assert.equal(exactCapRes.json.result.isError, false, JSON.stringify(exactCapRes.json.result));
  assert.equal(orderCaptureCalls, 1);
  assert.equal(exactCapRes.json.result.structuredContent.amount, '200.00');
  assert.equal(exactCapRes.json.result.structuredContent.currency, 'EUR');
});

test('parseJsonPreservingUnsafeIds preserves 64-bit integer literals without altering strings, floats, booleans, or safe integers', () => {
  const parsed = parseJsonPreservingUnsafeIds(
    '{"provider_order_id":9007199254740993,"shopify_id":820982911946154501,"neg_unsafe":-9007199254740993,"safe_max":9007199254740991,"safe_min":-9007199254740991,"order_id":3838173,"price":9007199254740993.5,"sci":1e20,"flag":true,"empty":null,"note":"literal 9007199254740993 \\"820982911946154501\\" unchanged","arr":[9007199254740992,42,-9007199254740992]}',
  ) as Record<string, unknown>;

  assert.equal(parsed.provider_order_id, '9007199254740993');
  assert.equal(parsed.shopify_id, '820982911946154501');
  assert.equal(parsed.neg_unsafe, '-9007199254740993');
  assert.equal(parsed.safe_max, 9007199254740991);
  assert.equal(typeof parsed.safe_max, 'number');
  assert.equal(parsed.safe_min, -9007199254740991);
  assert.equal(typeof parsed.safe_min, 'number');
  assert.equal(parsed.order_id, 3838173);
  assert.equal(typeof parsed.order_id, 'number');
  assert.equal(typeof parsed.price, 'number');
  assert.equal(parsed.sci, 1e20);
  assert.equal(parsed.flag, true);
  assert.equal(parsed.empty, null);
  assert.equal(parsed.note, 'literal 9007199254740993 "820982911946154501" unchanged');
  assert.deepEqual(parsed.arr, ['9007199254740992', 42, '-9007199254740992']);

  // Bare top-level unsafe integer
  assert.equal(parseJsonPreservingUnsafeIds('9007199254740993'), '9007199254740993');

  // Malformed JSON MUST still fail closed (never turned into valid JSON by quoting)
  for (const invalid of [
    '{9007199254740993: 1}',
    '{"a": 09007199254740993}',
    '{"a": 9007199254740993bad}',
    '{"a": 9007199254740993 123}',
    '"unterminated\\',
  ]) {
    assert.throws(() => parseJsonPreservingUnsafeIds(invalid), SyntaxError, invalid);
  }
});

test('shopify_capture_payment enforces selected parent authorization remaining balance and transaction history completeness', async (t) => {
  type Scenario =
    | 'split_auths_unsettled'
    | 'split_auths_amount_fallback'
    | 'twenty_without_count'
    | 'count_exceeds_returned'
    | 'count_less_than_returned'
    | 'precision_at_least'
    | 'page_limit_250_unverified'
    | 'page_limit_250_exact'
    | 'complete_25_exact';
  let scenario: Scenario = 'split_auths_unsettled';
  let orderCaptureCalls = 0;

  const makeAuthTx = (id: number, amount: string, includeUnsettled = true) => ({
    id: `gid://shopify/OrderTransaction/${id}`,
    kind: 'AUTHORIZATION',
    status: 'SUCCESS',
    amountSet: {
      presentmentMoney: { amount, currencyCode: 'EUR' },
      shopMoney: { amount, currencyCode: 'USD' },
    },
    ...(includeUnsettled
      ? {
          totalUnsettledSet: {
            presentmentMoney: { amount, currencyCode: 'EUR' },
            shopMoney: { amount, currencyCode: 'USD' },
          },
        }
      : {}),
  });

  const makeFillerTx = (id: number) => ({
    id: `gid://shopify/OrderTransaction/${id}`,
    kind: 'AUTHORIZATION',
    status: 'FAILURE',
    amountSet: { presentmentMoney: { amount: '10.00', currencyCode: 'EUR' } },
  });

  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    const q = body.query;
    if (q.includes('mutation OrderCapture')) {
      orderCaptureCalls += 1;
      const input = body.variables.input as { amount: string; currency?: string };
      return {
        body: {
          data: {
            orderCapture: {
              transaction: {
                id: `gid://shopify/OrderTransaction/98${orderCaptureCalls}`,
                status: 'SUCCESS',
                amountSet: {
                  presentmentMoney: { amount: input.amount, currencyCode: input.currency ?? 'EUR' },
                },
              },
              userErrors: [],
            },
          },
        },
      };
    }

    const baseOrder = {
      id: 'gid://shopify/Order/6010',
      name: '#6010',
      email: 'split@example.com',
      note: null,
      tags: [],
      currencyCode: 'USD',
      presentmentCurrencyCode: 'EUR',
      displayFulfillmentStatus: 'UNFULFILLED',
      displayFinancialStatus: 'AUTHORIZED',
      currentTotalPriceSet: {
        shopMoney: { amount: '65.00', currencyCode: 'USD' },
        presentmentMoney: { amount: '60.00', currencyCode: 'EUR' },
      },
      totalPriceSet: {
        shopMoney: { amount: '65.00', currencyCode: 'USD' },
        presentmentMoney: { amount: '60.00', currencyCode: 'EUR' },
      },
      totalCapturableSet: {
        presentmentMoney: { amount: '60.00', currencyCode: 'EUR' },
        shopMoney: { amount: '65.00', currencyCode: 'USD' },
      },
      totalOutstandingSet: {
        presentmentMoney: { amount: '60.00', currencyCode: 'EUR' },
        shopMoney: { amount: '65.00', currencyCode: 'USD' },
      },
      customer: { id: 'gid://shopify/Customer/900' },
      fulfillmentOrders: { nodes: [] },
    };

    if (scenario === 'split_auths_unsettled') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              transactionsCount: { count: 2, precision: 'EXACT' },
              transactions: [makeAuthTx(8801, '30.00', true), makeAuthTx(8802, '30.00', true)],
            },
          },
        },
      };
    }
    if (scenario === 'split_auths_amount_fallback') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              transactionsCount: { count: 2, precision: 'EXACT' },
              transactions: [makeAuthTx(8801, '30.00', false), makeAuthTx(8802, '30.00', false)],
            },
          },
        },
      };
    }
    if (scenario === 'twenty_without_count') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              transactions: [
                makeAuthTx(8801, '60.00', true),
                ...Array.from({ length: 19 }, (_, idx) => makeFillerTx(9000 + idx)),
              ],
            },
          },
        },
      };
    }
    if (scenario === 'count_exceeds_returned') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              transactionsCount: { count: 25, precision: 'EXACT' },
              transactions: [
                makeAuthTx(8801, '60.00', true),
                ...Array.from({ length: 19 }, (_, idx) => makeFillerTx(9100 + idx)),
              ],
            },
          },
        },
      };
    }
    if (scenario === 'count_less_than_returned') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              transactionsCount: { count: 1, precision: 'EXACT' },
              transactions: [makeAuthTx(8801, '60.00', true), makeFillerTx(9150)],
            },
          },
        },
      };
    }
    if (scenario === 'precision_at_least') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              transactionsCount: { count: 2, precision: 'AT_LEAST' },
              transactions: [makeAuthTx(8801, '60.00', true), makeFillerTx(9151)],
            },
          },
        },
      };
    }
    if (scenario === 'page_limit_250_unverified') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              transactionsCount: { count: 250, precision: 'AT_LEAST' },
              transactions: [
                makeAuthTx(8801, '60.00', true),
                ...Array.from({ length: 249 }, (_, idx) => makeFillerTx(9200 + idx)),
              ],
            },
          },
        },
      };
    }
    if (scenario === 'page_limit_250_exact') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              transactionsCount: { count: 250, precision: 'EXACT' },
              transactions: [
                makeAuthTx(8801, '60.00', true),
                ...Array.from({ length: 249 }, (_, idx) => makeFillerTx(9200 + idx)),
              ],
            },
          },
        },
      };
    }
    return {
      body: {
        data: {
          order: {
            ...baseOrder,
            transactionsCount: { count: 25, precision: 'EXACT' },
            transactions: [
              makeAuthTx(8801, '60.00', true),
              ...Array.from({ length: 24 }, (_, idx) => makeFillerTx(9500 + idx)),
            ],
          },
        },
      },
    };
  });
  t.after(() => shopifyStub.close());

  const token = 'parent-auth-and-completeness-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  }));
  t.after(() => started.close());

  // 1. Auth 1 unsettled €30 + Auth 2 unsettled €30, order totalCapturableSet €60 -> requesting €50 on Auth 1 fails closed with 0 mutations
  scenario = 'split_auths_unsettled';
  const overAuth1 = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'over-auth1',
    method: 'tools/call',
    params: {
      name: 'shopify_capture_payment',
      arguments: { order_id: '6010', parent_transaction_id: '8801', amount: '50.00', currency: 'EUR' },
    },
  });
  assert.equal(overAuth1.json.result.isError, true);
  assert.equal(JSON.parse(overAuth1.json.result.content[0].text).code, 'CAPTURE_EXCEEDS_CAPTURABLE');
  assert.equal(orderCaptureCalls, 0);

  // Fallback to amountSet when totalUnsettledSet is omitted also blocks €50 against Auth 1 (€30)
  scenario = 'split_auths_amount_fallback';
  const overAuth1Fallback = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'over-auth1-fallback',
    method: 'tools/call',
    params: {
      name: 'shopify_capture_payment',
      arguments: { order_id: '6010', parent_transaction_id: '8801', amount: '50.00', currency: 'EUR' },
    },
  });
  assert.equal(overAuth1Fallback.json.result.isError, true);
  assert.equal(JSON.parse(overAuth1Fallback.json.result.content[0].text).code, 'CAPTURE_EXCEEDS_CAPTURABLE');
  assert.equal(orderCaptureCalls, 0);

  // 2. Twenty transactions returned without transactionsCount -> shopify_get_order nulls auth/capturable and capture throws CAPTURE_INCOMPLETE_HISTORY
  scenario = 'twenty_without_count';
  const incompleteOrder20 = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'get-20-no-count',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6010' } },
  });
  assert.equal(incompleteOrder20.json.result.isError, false);
  assert.equal(incompleteOrder20.json.result.structuredContent.authorization_transaction_id, null);
  assert.equal(incompleteOrder20.json.result.structuredContent.capturable_amount, null);
  assert.equal(incompleteOrder20.json.result.structuredContent.capturable_currency, null);

  const incompleteCap20 = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-20-no-count',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6010', parent_transaction_id: '8801', amount: '30.00', currency: 'EUR' } },
  });
  assert.equal(incompleteCap20.json.result.isError, true);
  assert.equal(JSON.parse(incompleteCap20.json.result.content[0].text).code, 'CAPTURE_INCOMPLETE_HISTORY');
  assert.equal(orderCaptureCalls, 0);

  // 3. transactionsCount.count = 25 with only 20 returned -> fails closed with CAPTURE_INCOMPLETE_HISTORY and 0 mutations
  scenario = 'count_exceeds_returned';
  const truncatedOrder = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'get-25-count-20-returned',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6010' } },
  });
  assert.equal(truncatedOrder.json.result.structuredContent.authorization_transaction_id, null);
  assert.equal(truncatedOrder.json.result.structuredContent.capturable_amount, null);

  const truncatedCap = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-25-count-20-returned',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6010' } },
  });
  assert.equal(truncatedCap.json.result.isError, true);
  assert.equal(JSON.parse(truncatedCap.json.result.content[0].text).code, 'CAPTURE_INCOMPLETE_HISTORY');
  assert.equal(orderCaptureCalls, 0);

  // 4a. Contradictory transactionsCount (count: 1, EXACT with 2 returned) fails closed with CAPTURE_INCOMPLETE_HISTORY
  scenario = 'count_less_than_returned';
  const contradictoryOrder = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'get-contradictory-count',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6010' } },
  });
  assert.equal(contradictoryOrder.json.result.structuredContent.authorization_transaction_id, null);
  assert.equal(contradictoryOrder.json.result.structuredContent.capturable_amount, null);

  const contradictoryCap = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-contradictory-count',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6010' } },
  });
  assert.equal(contradictoryCap.json.result.isError, true);
  assert.equal(JSON.parse(contradictoryCap.json.result.content[0].text).code, 'CAPTURE_INCOMPLETE_HISTORY');
  assert.equal(orderCaptureCalls, 0);

  // 4b. Lower-bound-only precision (count: 2, AT_LEAST) always fails closed with CAPTURE_INCOMPLETE_HISTORY
  scenario = 'precision_at_least';
  const atLeastOrder = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'get-at-least',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6010' } },
  });
  assert.equal(atLeastOrder.json.result.structuredContent.authorization_transaction_id, null);
  assert.equal(atLeastOrder.json.result.structuredContent.capturable_amount, null);

  const atLeastCap = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-at-least',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6010' } },
  });
  assert.equal(atLeastCap.json.result.isError, true);
  assert.equal(JSON.parse(atLeastCap.json.result.content[0].text).code, 'CAPTURE_INCOMPLETE_HISTORY');
  assert.equal(orderCaptureCalls, 0);

  // 4c. Page ceiling (250 transactions) with AT_LEAST fails closed with CAPTURE_INCOMPLETE_HISTORY and 0 mutations
  scenario = 'page_limit_250_unverified';
  const ceilingCap = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-250-ceiling-unverified',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6010' } },
  });
  assert.equal(ceilingCap.json.result.isError, true);
  assert.equal(JSON.parse(ceilingCap.json.result.content[0].text).code, 'CAPTURE_INCOMPLETE_HISTORY');
  assert.equal(orderCaptureCalls, 0);

  // 4d. Exact 250-transaction history (count === 250, EXACT with 250 returned) is accepted cleanly
  scenario = 'page_limit_250_exact';
  const exact250Order = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'get-250-exact',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6010' } },
  });
  assert.equal(exact250Order.json.result.structuredContent.authorization_transaction_id, '8801');
  assert.equal(exact250Order.json.result.structuredContent.capturable_amount, '60.00');

  const exact250Cap = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-250-exact',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6010', amount: '60.00', currency: 'EUR' } },
  });
  assert.equal(exact250Cap.json.result.isError, false, JSON.stringify(exact250Cap.json.result));
  assert.equal(orderCaptureCalls, 1);

  // 5. Complete 25-transaction history (count === 25, EXACT) succeeds cleanly, as does €30 on Auth 1
  scenario = 'complete_25_exact';
  const completeOrder = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'get-25-complete',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6010' } },
  });
  assert.equal(completeOrder.json.result.structuredContent.authorization_transaction_id, '8801');
  assert.equal(completeOrder.json.result.structuredContent.capturable_amount, '60.00');

  const completeCap = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'cap-25-complete',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6010', amount: '60.00', currency: 'EUR' } },
  });
  assert.equal(completeCap.json.result.isError, false, JSON.stringify(completeCap.json.result));
  assert.equal(orderCaptureCalls, 2);

  scenario = 'split_auths_unsettled';
  const exactAuth1 = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'exact-auth1',
    method: 'tools/call',
    params: {
      name: 'shopify_capture_payment',
      arguments: { order_id: '6010', parent_transaction_id: '8801', amount: '30.00', currency: 'EUR' },
    },
  });
  assert.equal(exactAuth1.json.result.isError, false, JSON.stringify(exactAuth1.json.result));
  assert.equal(exactAuth1.json.result.structuredContent.amount, '30.00');
  assert.equal(orderCaptureCalls, 3);
});

test('shopify_capture_payment rejects excess currency decimal precision without silent rounding and zero-pads exact amounts', async (t) => {
  let orderCurrency: 'EUR' | 'JPY' | 'USD' | 'KWD' = 'EUR';
  const sentCaptures: Array<{ amount: string; currency?: string }> = [];

  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    if (body.query.includes('mutation OrderCapture')) {
      const input = body.variables.input as { amount: string; currency?: string };
      sentCaptures.push({ amount: input.amount, currency: input.currency });
      return {
        body: {
          data: {
            orderCapture: {
              transaction: {
                id: `gid://shopify/OrderTransaction/99${sentCaptures.length}`,
                status: 'SUCCESS',
                amountSet: {
                  presentmentMoney: { amount: input.amount, currencyCode: input.currency ?? orderCurrency },
                },
              },
              userErrors: [],
            },
          },
        },
      };
    }

    const cap = orderCurrency === 'JPY' ? '5000' : orderCurrency === 'KWD' ? '50.000' : '50.00';
    return {
      body: {
        data: {
          order: {
            id: 'gid://shopify/Order/6020',
            currencyCode: orderCurrency,
            presentmentCurrencyCode: orderCurrency,
            totalCapturableSet: { presentmentMoney: { amount: cap, currencyCode: orderCurrency } },
            totalOutstandingSet: { presentmentMoney: { amount: cap, currencyCode: orderCurrency } },
            transactionsCount: { count: 1, precision: 'EXACT' },
            transactions: [
              {
                id: 'gid://shopify/OrderTransaction/7020',
                kind: 'AUTHORIZATION',
                status: 'SUCCESS',
                amountSet: { presentmentMoney: { amount: cap, currencyCode: orderCurrency } },
                totalUnsettledSet: { presentmentMoney: { amount: cap, currencyCode: orderCurrency } },
              },
            ],
          },
        },
      },
    };
  });
  t.after(() => shopifyStub.close());

  const token = 'strict-currency-precision-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  }));
  t.after(() => started.close());

  // Excess precision inputs MUST fail closed with INVALID_ARGUMENTS and 0 mutations
  const rejectedCases: Array<{
    readonly orderCur: 'EUR' | 'JPY' | 'USD' | 'KWD';
    readonly args: Record<string, unknown>;
  }> = [
    { orderCur: 'EUR', args: { order_id: '6020', amount: 0.009, currency: 'EUR' } },
    { orderCur: 'EUR', args: { order_id: '6020', amount: 1.999, currency: 'EUR' } },
    { orderCur: 'JPY', args: { order_id: '6020', amount: 0.5, currency: 'JPY' } },
    { orderCur: 'JPY', args: { order_id: '6020', amount: 1.6, currency: 'JPY' } },
    { orderCur: 'JPY', args: { order_id: '6020', amount: 0.5 } },
    { orderCur: 'USD', args: { order_id: '6020', amount: '12.345', currency: 'USD' } },
    { orderCur: 'KWD', args: { order_id: '6020', amount: '1.2345', currency: 'KWD' } },
  ];
  for (const tc of rejectedCases) {
    orderCurrency = tc.orderCur;
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `reject-${tc.orderCur}-${String(tc.args.amount)}-${String(tc.args.currency ?? 'inferred')}`,
      method: 'tools/call',
      params: { name: 'shopify_capture_payment', arguments: tc.args },
    });
    assert.equal(res.json.result.isError, true, JSON.stringify(tc));
    const err = JSON.parse(res.json.result.content[0].text) as { code: string; message: string };
    assert.equal(err.code, 'INVALID_ARGUMENTS', JSON.stringify(tc));
    assert.match(err.message, /minor-unit precision/i, JSON.stringify(tc));
  }
  assert.equal(sentCaptures.length, 0, 'excess-precision amounts must never send orderCapture');

  // Valid exact amounts zero-pad cleanly via string/BigInt formatting
  const validCases: Array<{
    readonly orderCur: 'EUR' | 'JPY' | 'KWD';
    readonly args: Record<string, unknown>;
    readonly expectedAmount: string;
  }> = [
    { orderCur: 'EUR', args: { order_id: '6020', amount: '12.3', currency: 'EUR' }, expectedAmount: '12.30' },
    { orderCur: 'EUR', args: { order_id: '6020', amount: '0.01', currency: 'EUR' }, expectedAmount: '0.01' },
    { orderCur: 'JPY', args: { order_id: '6020', amount: '1500', currency: 'JPY' }, expectedAmount: '1500' },
    { orderCur: 'JPY', args: { order_id: '6020', amount: 1500, currency: 'JPY' }, expectedAmount: '1500' },
    { orderCur: 'KWD', args: { order_id: '6020', amount: '1.2', currency: 'KWD' }, expectedAmount: '1.200' },
    { orderCur: 'KWD', args: { order_id: '6020', amount: '1.234' }, expectedAmount: '1.234' },
  ];
  for (const tc of validCases) {
    orderCurrency = tc.orderCur;
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `valid-${tc.orderCur}-${String(tc.args.amount)}`,
      method: 'tools/call',
      params: { name: 'shopify_capture_payment', arguments: tc.args },
    });
    assert.equal(res.json.result.isError, false, `${JSON.stringify(tc)}: ${JSON.stringify(res.json.result)}`);
    assert.equal(sentCaptures.at(-1)!.amount, tc.expectedAmount, JSON.stringify(tc));
    assert.equal(res.json.result.structuredContent.amount, tc.expectedAmount, JSON.stringify(tc));
  }
});

test('shopify_capture_payment fails closed when parent totalUnsettledSet is null/unverified, shopify_get_order normalizes JPY/EUR/KWD without rounding, and demo mode enforces currency precision', async (t) => {
  type Scenario = 'auth_a_null_unsettled_with_prior_capture' | 'jpy_trailing_zero' | 'eur_short_decimal' | 'kwd_499_999';
  let scenario: Scenario = 'auth_a_null_unsettled_with_prior_capture';
  const sentCaptures: Array<{ parentTransactionId: string; amount: string; currency?: string }> = [];

  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    if (body.query.includes('mutation OrderCapture')) {
      const input = body.variables.input as { parentTransactionId: string; amount: string; currency?: string };
      sentCaptures.push({
        parentTransactionId: input.parentTransactionId,
        amount: input.amount,
        currency: input.currency,
      });
      return {
        body: {
          data: {
            orderCapture: {
              transaction: {
                id: `gid://shopify/OrderTransaction/99${sentCaptures.length}`,
                status: 'SUCCESS',
                amountSet: {
                  presentmentMoney: { amount: input.amount, currencyCode: input.currency ?? 'USD' },
                },
              },
              userErrors: [],
            },
          },
        },
      };
    }

    if (scenario === 'auth_a_null_unsettled_with_prior_capture') {
      return {
        body: {
          data: {
            order: {
              id: 'gid://shopify/Order/6030',
              name: '#6030',
              email: 'multi-auth@example.com',
              note: null,
              tags: [],
              currencyCode: 'USD',
              presentmentCurrencyCode: 'USD',
              displayFulfillmentStatus: 'UNFULFILLED',
              displayFinancialStatus: 'PARTIALLY_PAID',
              currentTotalPriceSet: {
                shopMoney: { amount: '200.00', currencyCode: 'USD' },
                presentmentMoney: { amount: '200.00', currencyCode: 'USD' },
              },
              totalPriceSet: {
                shopMoney: { amount: '200.00', currencyCode: 'USD' },
                presentmentMoney: { amount: '200.00', currencyCode: 'USD' },
              },
              totalCapturableSet: {
                presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
                shopMoney: { amount: '100.00', currencyCode: 'USD' },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
                shopMoney: { amount: '100.00', currencyCode: 'USD' },
              },
              customer: { id: 'gid://shopify/Customer/930' },
              fulfillmentOrders: { nodes: [] },
              transactionsCount: { count: 3, precision: 'EXACT' },
              transactions: [
                {
                  id: 'gid://shopify/OrderTransaction/6101',
                  kind: 'AUTHORIZATION',
                  status: 'SUCCESS',
                  amountSet: {
                    presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
                    shopMoney: { amount: '100.00', currencyCode: 'USD' },
                  },
                  totalUnsettledSet: null,
                },
                {
                  id: 'gid://shopify/OrderTransaction/6102',
                  kind: 'AUTHORIZATION',
                  status: 'SUCCESS',
                  amountSet: {
                    presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
                    shopMoney: { amount: '100.00', currencyCode: 'USD' },
                  },
                  totalUnsettledSet: {
                    presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
                    shopMoney: { amount: '100.00', currencyCode: 'USD' },
                  },
                },
                {
                  id: 'gid://shopify/OrderTransaction/6103',
                  kind: 'CAPTURE',
                  status: 'SUCCESS',
                  amountSet: {
                    presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
                    shopMoney: { amount: '100.00', currencyCode: 'USD' },
                  },
                },
              ],
            },
          },
        },
      };
    }

    if (scenario === 'jpy_trailing_zero') {
      return {
        body: {
          data: {
            order: {
              id: 'gid://shopify/Order/6031',
              name: '#6031',
              email: 'jpy@example.com',
              note: null,
              tags: [],
              currencyCode: 'JPY',
              presentmentCurrencyCode: 'JPY',
              displayFulfillmentStatus: 'UNFULFILLED',
              displayFinancialStatus: 'AUTHORIZED',
              currentTotalPriceSet: {
                shopMoney: { amount: '5000.0', currencyCode: 'JPY' },
                presentmentMoney: { amount: '5000.0', currencyCode: 'JPY' },
              },
              totalPriceSet: {
                shopMoney: { amount: '5000.0', currencyCode: 'JPY' },
                presentmentMoney: { amount: '5000.0', currencyCode: 'JPY' },
              },
              totalCapturableSet: {
                presentmentMoney: { amount: '5000.0', currencyCode: 'JPY' },
                shopMoney: { amount: '5000.0', currencyCode: 'JPY' },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: '5000.0', currencyCode: 'JPY' },
                shopMoney: { amount: '5000.0', currencyCode: 'JPY' },
              },
              customer: { id: 'gid://shopify/Customer/931' },
              fulfillmentOrders: { nodes: [] },
              transactionsCount: { count: 1, precision: 'EXACT' },
              transactions: [
                {
                  id: 'gid://shopify/OrderTransaction/6201',
                  kind: 'AUTHORIZATION',
                  status: 'SUCCESS',
                  amountSet: { presentmentMoney: { amount: '5000.0', currencyCode: 'JPY' } },
                  totalUnsettledSet: { presentmentMoney: { amount: '5000.0', currencyCode: 'JPY' } },
                },
              ],
            },
          },
        },
      };
    }

    if (scenario === 'eur_short_decimal') {
      return {
        body: {
          data: {
            order: {
              id: 'gid://shopify/Order/6032',
              name: '#6032',
              email: 'eur@example.com',
              note: null,
              tags: [],
              currencyCode: 'EUR',
              presentmentCurrencyCode: 'EUR',
              displayFulfillmentStatus: 'UNFULFILLED',
              displayFinancialStatus: 'AUTHORIZED',
              currentTotalPriceSet: {
                shopMoney: { amount: '12.3', currencyCode: 'EUR' },
                presentmentMoney: { amount: '12.3', currencyCode: 'EUR' },
              },
              totalPriceSet: {
                shopMoney: { amount: '12.3', currencyCode: 'EUR' },
                presentmentMoney: { amount: '12.3', currencyCode: 'EUR' },
              },
              totalCapturableSet: {
                presentmentMoney: { amount: '12.3', currencyCode: 'EUR' },
                shopMoney: { amount: '12.3', currencyCode: 'EUR' },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: '12.3', currencyCode: 'EUR' },
                shopMoney: { amount: '12.3', currencyCode: 'EUR' },
              },
              customer: { id: 'gid://shopify/Customer/932' },
              fulfillmentOrders: { nodes: [] },
              transactionsCount: { count: 1, precision: 'EXACT' },
              transactions: [
                {
                  id: 'gid://shopify/OrderTransaction/6202',
                  kind: 'AUTHORIZATION',
                  status: 'SUCCESS',
                  amountSet: { presentmentMoney: { amount: '12.3', currencyCode: 'EUR' } },
                  totalUnsettledSet: { presentmentMoney: { amount: '12.3', currencyCode: 'EUR' } },
                },
              ],
            },
          },
        },
      };
    }

    return {
      body: {
        data: {
          order: {
            id: 'gid://shopify/Order/6033',
            name: '#6033',
            email: 'kwd@example.com',
            note: null,
            tags: [],
            currencyCode: 'KWD',
            presentmentCurrencyCode: 'KWD',
            displayFulfillmentStatus: 'UNFULFILLED',
            displayFinancialStatus: 'AUTHORIZED',
            currentTotalPriceSet: {
              shopMoney: { amount: '499.999', currencyCode: 'KWD' },
              presentmentMoney: { amount: '499.999', currencyCode: 'KWD' },
            },
            totalPriceSet: {
              shopMoney: { amount: '499.999', currencyCode: 'KWD' },
              presentmentMoney: { amount: '499.999', currencyCode: 'KWD' },
            },
            totalCapturableSet: {
              presentmentMoney: { amount: '499.999', currencyCode: 'KWD' },
              shopMoney: { amount: '499.999', currencyCode: 'KWD' },
            },
            totalOutstandingSet: {
              presentmentMoney: { amount: '499.999', currencyCode: 'KWD' },
              shopMoney: { amount: '499.999', currencyCode: 'KWD' },
            },
            customer: { id: 'gid://shopify/Customer/933' },
            fulfillmentOrders: { nodes: [] },
            transactionsCount: { count: 1, precision: 'EXACT' },
            transactions: [
              {
                id: 'gid://shopify/OrderTransaction/6203',
                kind: 'AUTHORIZATION',
                status: 'SUCCESS',
                amountSet: { presentmentMoney: { amount: '499.999', currencyCode: 'KWD' } },
                totalUnsettledSet: { presentmentMoney: { amount: '499.999', currencyCode: 'KWD' } },
              },
            ],
          },
        },
      },
    };
  });
  t.after(() => shopifyStub.close());

  const token = 'p0-2-p0-4-money-unsettled-token-0123456789';
  const liveStarted = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  }));
  t.after(() => liveStarted.close());

  // (a) Auth A totalUnsettledSet: null + Auth B $100 + prior successful capture $100 -> fails closed with 0 mutations
  scenario = 'auth_a_null_unsettled_with_prior_capture';
  for (const args of [
    { order_id: '6030', parent_transaction_id: '6101', amount: '100.00', currency: 'USD' },
    { order_id: '6030', parent_transaction_id: '6101' },
  ]) {
    const failRes = await mcpRpc(liveStarted.url, token, {
      jsonrpc: '2.0',
      id: `null-unsettled-${args.amount ?? 'derived'}`,
      method: 'tools/call',
      params: { name: 'shopify_capture_payment', arguments: args },
    });
    assert.equal(failRes.json.result.isError, true, JSON.stringify(args));
    assert.equal(JSON.parse(failRes.json.result.content[0].text).code, 'CAPTURE_EXCEEDS_CAPTURABLE');
  }
  assert.equal(sentCaptures.length, 0, 'unverified null totalUnsettledSet must produce 0 orderCapture mutations');

  // Auth B WITH verified totalUnsettledSet: $100 still captures cleanly
  const authBOk = await mcpRpc(liveStarted.url, token, {
    jsonrpc: '2.0',
    id: 'auth-b-verified',
    method: 'tools/call',
    params: {
      name: 'shopify_capture_payment',
      arguments: { order_id: '6030', parent_transaction_id: '6102', amount: '100.00', currency: 'USD' },
    },
  });
  assert.equal(authBOk.json.result.isError, false, JSON.stringify(authBOk.json.result));
  assert.equal(sentCaptures.length, 1);

  // (b) shopify_get_order with JPY "5000.0" normalizes to "5000" and passes cleanly into shopify_capture_payment
  scenario = 'jpy_trailing_zero';
  const jpyOrder = await mcpRpc(liveStarted.url, token, {
    jsonrpc: '2.0',
    id: 'get-jpy',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6031' } },
  });
  assert.equal(jpyOrder.json.result.isError, false);
  const jpyOut = jpyOrder.json.result.structuredContent;
  assert.equal(jpyOut.total_price, '5000');
  assert.equal(jpyOut.presentment_total_price, '5000');
  assert.equal(jpyOut.capturable_amount, '5000');
  assert.equal(jpyOut.capturable_currency, 'JPY');

  const jpyCapture = await mcpRpc(liveStarted.url, token, {
    jsonrpc: '2.0',
    id: 'cap-jpy-from-get',
    method: 'tools/call',
    params: {
      name: 'shopify_capture_payment',
      arguments: {
        order_id: '6031',
        parent_transaction_id: jpyOut.authorization_transaction_id,
        amount: jpyOut.capturable_amount,
        currency: jpyOut.capturable_currency,
      },
    },
  });
  assert.equal(jpyCapture.json.result.isError, false, JSON.stringify(jpyCapture.json.result));
  assert.equal(sentCaptures.at(-1)!.amount, '5000');
  assert.equal(jpyCapture.json.result.structuredContent.amount, '5000');

  // EUR "12.3" normalizes to "12.30" and passes cleanly into shopify_capture_payment
  scenario = 'eur_short_decimal';
  const eurOrder = await mcpRpc(liveStarted.url, token, {
    jsonrpc: '2.0',
    id: 'get-eur-12-3',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6032' } },
  });
  assert.equal(eurOrder.json.result.structuredContent.total_price, '12.30');
  assert.equal(eurOrder.json.result.structuredContent.capturable_amount, '12.30');

  // (c) shopify_get_order with 499.999 KWD preserves "499.999" without rounding to "500.00" / 50000
  scenario = 'kwd_499_999';
  const kwdOrder = await mcpRpc(liveStarted.url, token, {
    jsonrpc: '2.0',
    id: 'get-kwd-499-999',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6033' } },
  });
  assert.equal(kwdOrder.json.result.isError, false);
  const kwdOut = kwdOrder.json.result.structuredContent;
  assert.equal(kwdOut.total_price, '499.999');
  assert.equal(kwdOut.presentment_total_price, '499.999');
  assert.equal(kwdOut.capturable_amount, '499.999');
  assert.equal(kwdOut.capturable_currency, 'KWD');
  assert.equal(kwdOut.total_cents, 49999);
  assert.notEqual(kwdOut.total_cents, 50000);

  const kwdCapture = await mcpRpc(liveStarted.url, token, {
    jsonrpc: '2.0',
    id: 'cap-kwd-from-get',
    method: 'tools/call',
    params: {
      name: 'shopify_capture_payment',
      arguments: {
        order_id: '6033',
        parent_transaction_id: kwdOut.authorization_transaction_id,
        amount: kwdOut.capturable_amount,
        currency: kwdOut.capturable_currency,
      },
    },
  });
  assert.equal(kwdCapture.json.result.isError, false, JSON.stringify(kwdCapture.json.result));
  assert.equal(sentCaptures.at(-1)!.amount, '499.999');

  // (d) Demo mode rejects 1.999 USD (and 0.5 JPY) with INVALID_ARGUMENTS instead of silently rounding to "2.00"
  const demoStarted = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_MODE: 'demo',
  }));
  t.after(() => demoStarted.close());

  for (const badDemoArgs of [
    { order_id: '5678904821', amount: 1.999, currency: 'USD' },
    { order_id: '5678904821', amount: '1.999', currency: 'USD' },
    { order_id: '5678904821', amount: 0.5, currency: 'JPY' },
  ]) {
    const demoBad = await mcpRpc(demoStarted.url, token, {
      jsonrpc: '2.0',
      id: `demo-bad-${String(badDemoArgs.amount)}-${badDemoArgs.currency}`,
      method: 'tools/call',
      params: { name: 'shopify_capture_payment', arguments: badDemoArgs },
    });
    assert.equal(demoBad.json.result.isError, true, JSON.stringify(badDemoArgs));
    const err = JSON.parse(demoBad.json.result.content[0].text) as { code: string; message: string };
    assert.equal(err.code, 'INVALID_ARGUMENTS', JSON.stringify(badDemoArgs));
    assert.match(err.message, /minor-unit precision/i);
  }

  const demoValidKwd = await mcpRpc(demoStarted.url, token, {
    jsonrpc: '2.0',
    id: 'demo-valid-kwd',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '5678904821', amount: '499.999', currency: 'KWD' } },
  });
  assert.equal(demoValidKwd.json.result.isError, false, JSON.stringify(demoValidKwd.json.result));
  assert.equal(demoValidKwd.json.result.structuredContent.amount, '499.999');

  // (e) Unknown/bogus ISO-4217 currency codes ("ZZZ", "XXX", "FOO") throw INVALID_ARGUMENTS in BOTH live and demo modes
  const sentBeforeBadCurrency = sentCaptures.length;
  for (const [label, targetUrl] of [['live', liveStarted.url], ['demo', demoStarted.url]] as const) {
    for (const badCurrencyArgs of [
      { order_id: '6033', amount: '10.00', currency: 'ZZZ' },
      { order_id: '6033', currency: 'ZZZ' },
      { order_id: '6033', amount: '10.00', currency: 'XXX' },
      { order_id: '6033', amount: '10.00', currency: 'FOO' },
    ]) {
      const res = await mcpRpc(targetUrl, token, {
        jsonrpc: '2.0',
        id: `${label}-bad-currency-${badCurrencyArgs.currency}-${String(badCurrencyArgs.amount ?? 'none')}`,
        method: 'tools/call',
        params: { name: 'shopify_capture_payment', arguments: badCurrencyArgs },
      });
      assert.equal(res.json.result.isError, true, `${label} ${JSON.stringify(badCurrencyArgs)}`);
      const err = JSON.parse(res.json.result.content[0].text) as { code: string; message: string };
      assert.equal(err.code, 'INVALID_ARGUMENTS', `${label} ${JSON.stringify(badCurrencyArgs)}`);
      assert.match(err.message, /ISO-4217/i);
    }
  }
  assert.equal(sentCaptures.length, sentBeforeBadCurrency);
});

test('Astra 6.3 v8 P1-3: shopify_capture_payment fails closed on null totalCapturableSet, missing transactionsCount with 1 auth, exceeded totalOutstandingSet, and post-mutation amount/currency drift', async (t) => {
  type Scenario =
    | 'null_capturable_set'
    | 'missing_transactions_count_single_auth'
    | 'outstanding_less_than_capture'
    | 'outstanding_zero'
    | 'mutation_currency_amount_drift'
    | 'mutation_amount_drift_same_currency';
  let scenario: Scenario = 'null_capturable_set';
  let orderCaptureCalls = 0;
  const seenQueries: string[] = [];

  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    seenQueries.push(body.query);

    if (body.query.includes('mutation OrderCapture')) {
      orderCaptureCalls += 1;
      if (scenario === 'mutation_currency_amount_drift') {
        return {
          body: {
            data: {
              orderCapture: {
                transaction: {
                  id: 'gid://shopify/OrderTransaction/9901',
                  status: 'SUCCESS',
                  amountSet: {
                    presentmentMoney: { amount: '20.00', currencyCode: 'CAD' },
                    shopMoney: { amount: '14.50', currencyCode: 'USD' },
                  },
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
            orderCapture: {
              transaction: {
                id: 'gid://shopify/OrderTransaction/9902',
                status: 'SUCCESS',
                amountSet: {
                  presentmentMoney: { amount: '20.00', currencyCode: 'USD' },
                  shopMoney: { amount: '20.00', currencyCode: 'USD' },
                },
              },
              userErrors: [],
            },
          },
        },
      };
    }

    const authTx = {
      id: 'gid://shopify/OrderTransaction/8101',
      kind: 'AUTHORIZATION',
      status: 'SUCCESS',
      amountSet: {
        presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
        shopMoney: { amount: '100.00', currencyCode: 'USD' },
      },
      totalUnsettledSet: {
        presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
        shopMoney: { amount: '100.00', currencyCode: 'USD' },
      },
    };
    const baseOrder = {
      id: 'gid://shopify/Order/6401',
      name: '#6401',
      email: 'p13@example.com',
      note: null,
      tags: [],
      currencyCode: 'USD',
      presentmentCurrencyCode: 'USD',
      displayFulfillmentStatus: 'UNFULFILLED',
      displayFinancialStatus: 'AUTHORIZED',
      currentTotalPriceSet: {
        shopMoney: { amount: '100.00', currencyCode: 'USD' },
        presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
      },
      totalPriceSet: {
        shopMoney: { amount: '100.00', currencyCode: 'USD' },
        presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
      },
      customer: { id: 'gid://shopify/Customer/640' },
      fulfillmentOrders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    };

    if (scenario === 'null_capturable_set') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              totalCapturableSet: null,
              totalOutstandingSet: {
                presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
                shopMoney: { amount: '100.00', currencyCode: 'USD' },
              },
              transactionsCount: { count: 1, precision: 'EXACT' },
              transactions: [authTx],
            },
          },
        },
      };
    }

    if (scenario === 'missing_transactions_count_single_auth') {
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              totalCapturableSet: {
                presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
                shopMoney: { amount: '100.00', currencyCode: 'USD' },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
                shopMoney: { amount: '100.00', currencyCode: 'USD' },
              },
              transactions: [authTx],
            },
          },
        },
      };
    }

    if (scenario === 'outstanding_less_than_capture' || scenario === 'outstanding_zero') {
      const outAmt = scenario === 'outstanding_zero' ? '0.00' : '50.00';
      return {
        body: {
          data: {
            order: {
              ...baseOrder,
              totalCapturableSet: {
                presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
                shopMoney: { amount: '100.00', currencyCode: 'USD' },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: outAmt, currencyCode: 'USD' },
                shopMoney: { amount: outAmt, currencyCode: 'USD' },
              },
              transactionsCount: { count: 1, precision: 'EXACT' },
              transactions: [authTx],
            },
          },
        },
      };
    }

    return {
      body: {
        data: {
          order: {
            ...baseOrder,
            totalCapturableSet: {
              presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
              shopMoney: { amount: '100.00', currencyCode: 'USD' },
            },
            totalOutstandingSet: {
              presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
              shopMoney: { amount: '100.00', currencyCode: 'USD' },
            },
            transactionsCount: { count: 1, precision: 'EXACT' },
            transactions: [authTx],
          },
        },
      },
    };
  });
  t.after(() => shopifyStub.close());

  const token = 'astra-v8-p1-3-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  }));
  t.after(() => started.close());

  const captureSchema = top25ByName.get('shopify_capture_payment')!.outputSchema as JsonSchema;

  // 1. Null totalCapturableSet with valid parent balance -> BLOCKED (CAPTURE_EXCEEDS_CAPTURABLE, 0 mutations)
  scenario = 'null_capturable_set';
  const nullOrder = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'p13-get-null-cap',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6401' } },
  });
  assert.equal(nullOrder.json.result.isError, false);
  assert.equal(nullOrder.json.result.structuredContent.capturable_amount, null);
  assert.equal(nullOrder.json.result.structuredContent.authorization_transaction_id, null);

  const nullCap = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'p13-cap-null-cap',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6401', parent_transaction_id: '8101', amount: '100.00', currency: 'USD' } },
  });
  assert.equal(nullCap.json.result.isError, true);
  assert.equal(JSON.parse(nullCap.json.result.content[0].text).code, 'CAPTURE_EXCEEDS_CAPTURABLE');
  assert.equal(orderCaptureCalls, 0);

  // Verify both shopify_get_order and shopify_capture_payment query totalOutstandingSet
  assert.ok(seenQueries.some(q => q.includes('query GetOrder(') && q.includes('totalOutstandingSet')));
  assert.ok(seenQueries.some(q => q.includes('query GetOrderTransactions(') && q.includes('totalOutstandingSet')));

  // 2. Missing transactionsCount with 1 authorization -> BLOCKED (CAPTURE_INCOMPLETE_HISTORY, 0 mutations)
  scenario = 'missing_transactions_count_single_auth';
  const missingCountOrder = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'p13-get-missing-count',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6401' } },
  });
  assert.equal(missingCountOrder.json.result.structuredContent.authorization_transaction_id, null);
  assert.equal(missingCountOrder.json.result.structuredContent.capturable_amount, null);

  const missingCountCap = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'p13-cap-missing-count',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6401', amount: '100.00', currency: 'USD' } },
  });
  assert.equal(missingCountCap.json.result.isError, true);
  assert.equal(JSON.parse(missingCountCap.json.result.content[0].text).code, 'CAPTURE_INCOMPLETE_HISTORY');
  assert.equal(orderCaptureCalls, 0);

  // 3. Explicit totalOutstandingSet <= 0 or < captureAmount -> BLOCKED (CAPTURE_EXCEEDS_CAPTURABLE, 0 mutations)
  for (const sc of ['outstanding_zero', 'outstanding_less_than_capture'] as const) {
    scenario = sc;
    const outRes = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `p13-${sc}`,
      method: 'tools/call',
      params: { name: 'shopify_capture_payment', arguments: { order_id: '6401', amount: '100.00', currency: 'USD' } },
    });
    assert.equal(outRes.json.result.isError, true, sc);
    assert.equal(JSON.parse(outRes.json.result.content[0].text).code, 'CAPTURE_EXCEEDS_CAPTURABLE', sc);
  }
  assert.equal(orderCaptureCalls, 0);

  // 4. Post-mutation reconciliation: requested 100.00 USD, mutation returns 20.00 CAD with SUCCESS
  // -> returns captured: false, pending: false, status: 'reconciliation_required', amount: '20.00', currency: 'CAD'
  scenario = 'mutation_currency_amount_drift';
  const driftRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'p13-mutation-drift-cad',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6401', parent_transaction_id: '8101', amount: '100.00', currency: 'USD' } },
  });
  assert.equal(driftRes.json.result.isError, false, JSON.stringify(driftRes.json.result));
  assert.equal(orderCaptureCalls, 1);
  assert.deepEqual(driftRes.json.result.structuredContent, {
    order_id: '6401',
    transaction_id: '9901',
    status: 'reconciliation_required',
    captured: false,
    pending: false,
    amount: '20.00',
    currency: 'CAD',
  });
  assert.equal(matchesJsonSchema(driftRes.json.result.structuredContent, captureSchema), true);

  // Same currency but partial/mismatched amount (requested 100.00 USD, returned 20.00 USD) -> reconciliation_required
  scenario = 'mutation_amount_drift_same_currency';
  const partialDriftRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'p13-mutation-drift-usd',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6401', parent_transaction_id: '8101', amount: '100.00', currency: 'USD' } },
  });
  assert.equal(partialDriftRes.json.result.isError, false);
  assert.deepEqual(partialDriftRes.json.result.structuredContent, {
    order_id: '6401',
    transaction_id: '9902',
    status: 'reconciliation_required',
    captured: false,
    pending: false,
    amount: '20.00',
    currency: 'USD',
  });
  assert.equal(matchesJsonSchema(partialDriftRes.json.result.structuredContent, captureSchema), true);
});

test('Astra 6.3 v8 P1-7: shopify_get_order paginates >50 fulfillment orders up to 5 pages (250 max) and flags truncation', async (t) => {
  type Scenario = 'two_pages_65' | 'six_pages_truncated' | 'missing_end_cursor';
  let scenario: Scenario = 'two_pages_65';
  let pageQueries = 0;

  const makeFoNodes = (start: number, count: number) =>
    Array.from({ length: count }, (_, idx) => ({
      id: `gid://shopify/FulfillmentOrder/${start + idx}`,
      status: (start + idx) % 10 === 0 ? 'CLOSED' : 'OPEN',
    }));

  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    if (body.query.includes('query GetOrderFulfillmentOrdersPage')) {
      pageQueries += 1;
      const after = String(body.variables.after ?? '');
      if (scenario === 'two_pages_65') {
        assert.equal(after, 'fo_cursor_1');
        return {
          body: {
            data: {
              order: {
                fulfillmentOrders: {
                  nodes: makeFoNodes(51, 15),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        };
      }
      const pageNum = Number(after.replace('fo_cursor_', ''));
      return {
        body: {
          data: {
            order: {
              fulfillmentOrders: {
                nodes: makeFoNodes(pageNum * 50 + 1, 50),
                pageInfo: { hasNextPage: true, endCursor: `fo_cursor_${pageNum + 1}` },
              },
            },
          },
        },
      };
    }

    assert.match(body.query, /fulfillmentOrders\(first:\s*50\)\s*\{\s*nodes\s*\{\s*id\s+status\s*\}\s*pageInfo\s*\{\s*hasNextPage\s+endCursor\s*\}\s*\}/);
    return {
      body: {
        data: {
          order: {
            id: 'gid://shopify/Order/6501',
            name: '#6501',
            email: 'fo@example.com',
            note: null,
            tags: [],
            displayFulfillmentStatus: 'UNFULFILLED',
            displayFinancialStatus: 'PAID',
            currentTotalPriceSet: { shopMoney: { amount: '900.00', currencyCode: 'USD' } },
            totalPriceSet: { shopMoney: { amount: '900.00', currencyCode: 'USD' } },
            totalCapturableSet: { presentmentMoney: { amount: '0.00', currencyCode: 'USD' } },
            customer: { id: 'gid://shopify/Customer/650' },
            transactionsCount: { count: 0, precision: 'EXACT' },
            transactions: [],
            fulfillmentOrders: {
              nodes: makeFoNodes(1, 50),
              pageInfo: {
                hasNextPage: true,
                endCursor: scenario === 'missing_end_cursor' ? null : 'fo_cursor_1',
              },
            },
          },
        },
      },
    };
  });
  t.after(() => shopifyStub.close());

  const token = 'astra-v8-p1-7-fo-pagination-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  }));
  t.after(() => started.close());

  const getOrderSchema = top25ByName.get('shopify_get_order')!.outputSchema as JsonSchema;

  // 1. 65 fulfillment orders across 2 pages -> complete, fulfillment_orders_truncated === false
  scenario = 'two_pages_65';
  pageQueries = 0;
  const twoPageRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'fo-65',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6501' } },
  });
  assert.equal(twoPageRes.json.result.isError, false, JSON.stringify(twoPageRes.json.result));
  const twoPageOut = twoPageRes.json.result.structuredContent;
  assert.equal(matchesJsonSchema(twoPageOut, getOrderSchema), true);
  assert.equal(pageQueries, 1);
  assert.equal(twoPageOut.fulfillment_orders.length, 65);
  assert.equal(twoPageOut.holdable_fulfillment_orders.length, 59);
  assert.equal(twoPageOut.fulfillment_orders_truncated, false);

  // 2. >250 fulfillment orders -> stops at 5 pages (1 initial + 4 follow-ups = 250 items), fulfillment_orders_truncated === true
  scenario = 'six_pages_truncated';
  pageQueries = 0;
  const truncatedRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'fo-truncated',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6501' } },
  });
  assert.equal(truncatedRes.json.result.isError, false, JSON.stringify(truncatedRes.json.result));
  const truncatedOut = truncatedRes.json.result.structuredContent;
  assert.equal(matchesJsonSchema(truncatedOut, getOrderSchema), true);
  assert.equal(pageQueries, 4);
  assert.equal(truncatedOut.fulfillment_orders.length, 250);
  assert.equal(truncatedOut.fulfillment_orders_truncated, true);

  // 3. hasNextPage: true without usable endCursor -> fails safe with fulfillment_orders_truncated === true and 0 follow-ups
  scenario = 'missing_end_cursor';
  pageQueries = 0;
  const noCursorRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'fo-no-cursor',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '6501' } },
  });
  assert.equal(noCursorRes.json.result.isError, false);
  const noCursorOut = noCursorRes.json.result.structuredContent;
  assert.equal(pageQueries, 0);
  assert.equal(noCursorOut.fulfillment_orders.length, 50);
  assert.equal(noCursorOut.fulfillment_orders_truncated, true);
});

test('Canonical 166 active ISO-4217 Table A.1 currencies: rejects retired BGN/HRK/ANG/SLL/ZWL and supports 4-decimal CLF/UYW + active XCG/SLE/ZWG in live and demo modes', async (t) => {
  const sentCaptures: Array<{ amount: string; currency?: string }> = [];
  let orderCurrency = 'CLF';

  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    if (body.query.includes('mutation OrderCapture')) {
      const input = body.variables.input as { amount: string; currency?: string };
      sentCaptures.push({ amount: input.amount, currency: input.currency });
      return {
        body: {
          data: {
            orderCapture: {
              transaction: {
                id: `gid://shopify/OrderTransaction/77${sentCaptures.length}`,
                status: 'SUCCESS',
                amountSet: {
                  presentmentMoney: { amount: input.amount, currencyCode: input.currency ?? orderCurrency },
                },
              },
              userErrors: [],
            },
          },
        },
      };
    }
    const amount = orderCurrency === 'CLF' || orderCurrency === 'UYW' ? '50.0000' : orderCurrency === 'UYI' ? '500' : '50.00';
    return {
      body: {
        data: {
          order: {
            id: 'gid://shopify/Order/6601',
            currencyCode: orderCurrency,
            presentmentCurrencyCode: orderCurrency,
            totalCapturableSet: { presentmentMoney: { amount, currencyCode: orderCurrency } },
            totalOutstandingSet: { presentmentMoney: { amount, currencyCode: orderCurrency } },
            transactionsCount: { count: 1, precision: 'EXACT' },
            transactions: [
              {
                id: 'gid://shopify/OrderTransaction/7601',
                kind: 'AUTHORIZATION',
                status: 'SUCCESS',
                amountSet: { presentmentMoney: { amount, currencyCode: orderCurrency } },
                totalUnsettledSet: { presentmentMoney: { amount, currencyCode: orderCurrency } },
              },
            ],
          },
        },
      },
    };
  });
  t.after(() => shopifyStub.close());

  const token = 'iso-4217-166-token-0123456789';
  const liveStarted = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  }));
  t.after(() => liveStarted.close());

  const demoStarted = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_MODE: 'demo',
  }));
  t.after(() => demoStarted.close());

  // Retired historical codes MUST be rejected in BOTH live and demo modes with 0 mutations
  for (const [label, url] of [['live', liveStarted.url], ['demo', demoStarted.url]] as const) {
    for (const retired of ['BGN', 'HRK', 'ANG', 'SLL', 'ZWL']) {
      const res = await mcpRpc(url, token, {
        jsonrpc: '2.0',
        id: `${label}-retired-${retired}`,
        method: 'tools/call',
        params: { name: 'shopify_capture_payment', arguments: { order_id: '6601', amount: '10.00', currency: retired } },
      });
      assert.equal(res.json.result.isError, true, `${label} must reject retired ${retired}`);
      const err = JSON.parse(res.json.result.content[0].text) as { code: string; message: string };
      assert.equal(err.code, 'INVALID_ARGUMENTS', `${label} ${retired}`);
      assert.match(err.message, /ISO-4217/i, `${label} ${retired}`);
    }
  }
  assert.equal(sentCaptures.length, 0);

  // Active 4-decimal CLF & UYW, 0-decimal UYI, and modern active XCG/SLE/ZWG/BOV/CHE/CHW/COU/MXV/USN/XAD
  for (const [currency, inputAmount, expectedAmount] of [
    ['CLF', '12.3456', '12.3456'],
    ['CLF', '12.3', '12.3000'],
    ['UYW', '1.2345', '1.2345'],
    ['UYI', '500', '500'],
    ['XCG', '25.5', '25.50'],
    ['SLE', '19.95', '19.95'],
    ['ZWG', '42.00', '42.00'],
    ['BOV', '10.00', '10.00'],
    ['CHE', '10.00', '10.00'],
    ['CHW', '10.00', '10.00'],
    ['COU', '10.00', '10.00'],
    ['MXV', '10.00', '10.00'],
    ['USN', '10.00', '10.00'],
    ['XAD', '10.00', '10.00'],
  ] as const) {
    const demoOk = await mcpRpc(demoStarted.url, token, {
      jsonrpc: '2.0',
      id: `demo-active-${currency}-${inputAmount}`,
      method: 'tools/call',
      params: { name: 'shopify_capture_payment', arguments: { order_id: '6601', amount: inputAmount, currency } },
    });
    assert.equal(demoOk.json.result.isError, false, `demo ${currency}: ${JSON.stringify(demoOk.json.result)}`);
    assert.equal(demoOk.json.result.structuredContent.amount, expectedAmount, `demo ${currency}`);
    assert.equal(demoOk.json.result.structuredContent.currency, currency, `demo ${currency}`);
  }

  // Live mode CLF 4-decimal acceptance + 5-decimal rejection
  orderCurrency = 'CLF';
  const liveClfOk = await mcpRpc(liveStarted.url, token, {
    jsonrpc: '2.0',
    id: 'live-clf-4dec',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6601', amount: '12.3456', currency: 'CLF' } },
  });
  assert.equal(liveClfOk.json.result.isError, false, JSON.stringify(liveClfOk.json.result));
  assert.equal(liveClfOk.json.result.structuredContent.amount, '12.3456');

  const liveClfTooPrecise = await mcpRpc(liveStarted.url, token, {
    jsonrpc: '2.0',
    id: 'live-clf-5dec',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6601', amount: '12.34567', currency: 'CLF' } },
  });
  assert.equal(liveClfTooPrecise.json.result.isError, true);
  assert.equal(JSON.parse(liveClfTooPrecise.json.result.content[0].text).code, 'INVALID_ARGUMENTS');
});

test('Astra 6.3 v9 P1-1: shopify_capture_payment fails closed with 0 mutations on null, missing, or currency-incompatible totalOutstandingSet', async (t) => {
  type Scenario = 'null_outstanding' | 'missing_outstanding' | 'cad_only_outstanding' | 'matching_usd_outstanding';
  let scenario: Scenario = 'null_outstanding';
  let orderCaptureCalls = 0;

  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    if (body.query.includes('mutation OrderCapture')) {
      orderCaptureCalls += 1;
      return {
        body: {
          data: {
            orderCapture: {
              transaction: {
                id: 'gid://shopify/OrderTransaction/9991',
                status: 'SUCCESS',
                amountSet: { presentmentMoney: { amount: '100.00', currencyCode: 'USD' } },
              },
              userErrors: [],
            },
          },
        },
      };
    }

    const baseOrder: Record<string, unknown> = {
      id: 'gid://shopify/Order/6701',
      currencyCode: 'USD',
      presentmentCurrencyCode: 'USD',
      totalCapturableSet: {
        presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
        shopMoney: { amount: '100.00', currencyCode: 'USD' },
      },
      transactionsCount: { count: 1, precision: 'EXACT' },
      transactions: [
        {
          id: 'gid://shopify/OrderTransaction/8701',
          kind: 'AUTHORIZATION',
          status: 'SUCCESS',
          amountSet: {
            presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
            shopMoney: { amount: '100.00', currencyCode: 'USD' },
          },
          totalUnsettledSet: {
            presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
            shopMoney: { amount: '100.00', currencyCode: 'USD' },
          },
        },
      ],
    };

    if (scenario === 'null_outstanding') {
      baseOrder.totalOutstandingSet = null;
    } else if (scenario === 'cad_only_outstanding') {
      baseOrder.totalOutstandingSet = {
        presentmentMoney: { amount: '1.00', currencyCode: 'CAD' },
        shopMoney: { amount: '1.00', currencyCode: 'CAD' },
      };
    } else if (scenario === 'matching_usd_outstanding') {
      baseOrder.totalOutstandingSet = {
        presentmentMoney: { amount: '100.00', currencyCode: 'USD' },
        shopMoney: { amount: '100.00', currencyCode: 'USD' },
      };
    }

    return { body: { data: { order: baseOrder } } };
  });
  t.after(() => shopifyStub.close());

  const token = 'astra-v9-p1-1-outstanding-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  }));
  t.after(() => started.close());

  // (a) Null or missing totalOutstandingSet -> BLOCKED (CAPTURE_EXCEEDS_CAPTURABLE, 0 mutations)
  for (const sc of ['null_outstanding', 'missing_outstanding'] as const) {
    scenario = sc;
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `v9-p11-${sc}`,
      method: 'tools/call',
      params: { name: 'shopify_capture_payment', arguments: { order_id: '6701', amount: '100.00', currency: 'USD' } },
    });
    assert.equal(res.json.result.isError, true, sc);
    const err = JSON.parse(res.json.result.content[0].text) as { code: string; provider: string };
    assert.equal(err.code, 'CAPTURE_EXCEEDS_CAPTURABLE', sc);
    assert.equal(err.provider, 'shopify', sc);
  }

  // (b) Currency-incompatible totalOutstandingSet (only CAD 1.00 outstanding for USD 100.00 request) -> BLOCKED (CAPTURE_EXCEEDS_CAPTURABLE, 0 mutations)
  scenario = 'cad_only_outstanding';
  const cadRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'v9-p11-cad-only',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6701', amount: '100.00', currency: 'USD' } },
  });
  assert.equal(cadRes.json.result.isError, true);
  const cadErr = JSON.parse(cadRes.json.result.content[0].text) as { code: string; provider: string };
  assert.equal(cadErr.code, 'CAPTURE_EXCEEDS_CAPTURABLE');
  assert.equal(cadErr.provider, 'shopify');
  assert.equal(orderCaptureCalls, 0, 'invalid or currency-incompatible totalOutstandingSet must issue 0 mutations');

  // Matching USD 100.00 outstanding succeeds
  scenario = 'matching_usd_outstanding';
  const okRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'v9-p11-ok',
    method: 'tools/call',
    params: { name: 'shopify_capture_payment', arguments: { order_id: '6701', amount: '100.00', currency: 'USD' } },
  });
  assert.equal(okRes.json.result.isError, false, JSON.stringify(okRes.json.result));
  assert.equal(orderCaptureCalls, 1);
});

test('Astra 6.3 v9 P1-2: Shopify single-resource lookups and capture fail closed with UPSTREAM_ERROR on returned ID mismatch', async (t) => {
  let returnedOrderId: unknown = 'gid://shopify/Order/999';
  let returnedCustomerId: unknown = 'gid://shopify/Customer/999';
  let returnedProductId: unknown = 'gid://shopify/Product/999';
  let orderCaptureCalls = 0;

  const shopifyStub = await startStubHttpServer(req => {
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    if (body.query.includes('mutation OrderCapture')) {
      orderCaptureCalls += 1;
      return { body: { data: { orderCapture: { transaction: { id: 'gid://shopify/OrderTransaction/1', status: 'SUCCESS' }, userErrors: [] } } } };
    }
    if (body.query.includes('query GetOrder(')) {
      return {
        body: {
          data: {
            order: {
              id: returnedOrderId,
              name: '#999',
              email: 'wrong@shop.test',
              note: null,
              tags: [],
              displayFulfillmentStatus: 'UNFULFILLED',
              displayFinancialStatus: 'PAID',
              currentTotalPriceSet: { shopMoney: { amount: '100.00', currencyCode: 'USD' } },
              totalPriceSet: { shopMoney: { amount: '100.00', currencyCode: 'USD' } },
              customer: { id: 'gid://shopify/Customer/999' },
              fulfillmentOrders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
              transactionsCount: { count: 0, precision: 'EXACT' },
              transactions: [],
            },
          },
        },
      };
    }
    if (body.query.includes('query GetCustomer')) {
      return {
        body: {
          data: {
            customer: {
              id: returnedCustomerId,
              email: 'wrong-customer@shop.test',
              firstName: 'Wrong',
              lastName: 'Customer',
              state: 'ENABLED',
              numberOfOrders: '5',
              tags: [],
              amountSpent: { amount: '500.00', currencyCode: 'USD' },
              emailMarketingConsent: { marketingState: 'SUBSCRIBED' },
            },
          },
        },
      };
    }
    if (body.query.includes('query GetProduct(')) {
      return {
        body: {
          data: {
            product: {
              id: returnedProductId,
              title: 'Wrong Product',
              handle: 'wrong-product',
              status: 'ACTIVE',
              tags: [],
            },
          },
        },
      };
    }
    if (body.query.includes('query GetOrderTransactions')) {
      return {
        body: {
          data: {
            order: {
              id: returnedOrderId,
              currencyCode: 'USD',
              presentmentCurrencyCode: 'USD',
              totalCapturableSet: { presentmentMoney: { amount: '100.00', currencyCode: 'USD' } },
              totalOutstandingSet: { presentmentMoney: { amount: '100.00', currencyCode: 'USD' } },
              transactionsCount: { count: 1, precision: 'EXACT' },
              transactions: [
                {
                  id: 'gid://shopify/OrderTransaction/8101',
                  kind: 'AUTHORIZATION',
                  status: 'SUCCESS',
                  amountSet: { presentmentMoney: { amount: '100.00', currencyCode: 'USD' } },
                  totalUnsettledSet: { presentmentMoney: { amount: '100.00', currencyCode: 'USD' } },
                },
              ],
            },
          },
        },
      };
    }
    return { body: { data: {} } };
  });
  t.after(() => shopifyStub.close());

  const token = 'astra-v9-p1-2-shopify-id-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'stub-shop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_stub_token',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  }));
  t.after(() => started.close());

  // Astra v9 case 2: Requested Shopify customer 88001234 -> returned 999 / wrong type / empty -> throws UPSTREAM_ERROR
  for (const badCustId of ['gid://shopify/Customer/999', '999', 'gid://shopify/Order/88001234', '', null]) {
    returnedCustomerId = badCustId;
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `v9-p12-cust-${String(badCustId)}`,
      method: 'tools/call',
      params: { name: 'shopify_get_customer', arguments: { customer_id: '88001234' } },
    });
    assert.equal(res.json.result.isError, true, String(badCustId));
    const err = JSON.parse(res.json.result.content[0].text) as { code: string; provider: string };
    assert.equal(err.code, 'UPSTREAM_ERROR', String(badCustId));
    assert.equal(err.provider, 'shopify', String(badCustId));
  }

  // Astra v9 case 3: Requested Shopify order 5678904821 -> returned 999 / wrong type / empty -> throws UPSTREAM_ERROR on both get_order and capture_payment (0 mutations)
  for (const badOrdId of ['gid://shopify/Order/999', '999', 'gid://shopify/Customer/5678904821', '', null]) {
    returnedOrderId = badOrdId;
    const getRes = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `v9-p12-order-get-${String(badOrdId)}`,
      method: 'tools/call',
      params: { name: 'shopify_get_order', arguments: { order_id: '5678904821' } },
    });
    assert.equal(getRes.json.result.isError, true, String(badOrdId));
    assert.equal(JSON.parse(getRes.json.result.content[0].text).code, 'UPSTREAM_ERROR', String(badOrdId));

    const capRes = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `v9-p12-order-cap-${String(badOrdId)}`,
      method: 'tools/call',
      params: { name: 'shopify_capture_payment', arguments: { order_id: '5678904821', amount: '100.00', currency: 'USD' } },
    });
    assert.equal(capRes.json.result.isError, true, String(badOrdId));
    assert.equal(JSON.parse(capRes.json.result.content[0].text).code, 'UPSTREAM_ERROR', String(badOrdId));
  }
  assert.equal(orderCaptureCalls, 0, 'mismatched order id on capture lookup must never mutate');

  // Product lookup mismatch also fails closed with UPSTREAM_ERROR
  returnedProductId = 'gid://shopify/Product/999';
  const prodRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'v9-p12-product-mismatch',
    method: 'tools/call',
    params: { name: 'shopify_get_product', arguments: { product_id: '77001001' } },
  });
  assert.equal(prodRes.json.result.isError, true);
  assert.equal(JSON.parse(prodRes.json.result.content[0].text).code, 'UPSTREAM_ERROR');
});
