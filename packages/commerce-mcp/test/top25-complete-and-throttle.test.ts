import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';
import {
  TOP25_CONNECTOR_PACK,
  computeToolDigest,
  exportTop25ConnectTools,
  matchesJsonSchema,
  type JsonSchema,
} from '@archwayai/flows-extensions';
import {
  BUILTIN_COMMERCE_PROVIDERS,
  CommerceMcpError,
  MAX_OPAQUE_CURSOR_BYTES,
  assertOpaqueCursorInputLength,
  assertOpaqueCursorLength,
  assertReadOnlySelectSql,
  assertSafeOutboundWebhookUrl,
  boundedHttpFetch,
  buildCommerceToolRegistry,
  computeShopifyThrottleWaitMs,
  createPostgresHandlers,
  createShopifyHandlers,
  escapeSoqlLiteral,
  executeReadOnlySql,
  isToolConfigured,
  loadCommerceMcpConfigFromEnv,
  parseRetryAfterMs,
  parseShopifyGraphqlCostEvidence,
  sealCredentials,
  signWebhookPayload,
  startCommerceMcpServer,
  type ToolCallContext,
} from '../dist/index.js';

const top25ByName = new Map(exportTop25ConnectTools().map(t => [t.name, t]));

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

type StubHttpOutcome = {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
};

async function startStubHttpServer(
  handler: (req: RecordedRequest) => StubHttpOutcome | Promise<StubHttpOutcome>,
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
    const outcome = await handler(record);
    if (res.writableEnded || res.destroyed) return;
    const status = outcome.status ?? 200;
    const responseHeaders: Record<string, string> = {
      ...(status === 204 ? {} : { 'content-type': 'application/json' }),
      ...(outcome.headers ?? {}),
    };
    res.writeHead(status, responseHeaders);
    if (status === 204 || outcome.body === undefined) {
      res.end();
    } else {
      res.end(typeof outcome.body === 'string' ? outcome.body : JSON.stringify(outcome.body));
    }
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

function makeToolCtx(fetchImpl: typeof fetch, overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    orgId: 'org_test',
    profileSlug: 'store-primary',
    signal: new AbortController().signal,
    fetchImpl,
    timeoutMs: 5_000,
    maxResponseBytes: 1_048_576,
    ...overrides,
  };
}

// =============================================================================
// Part 1: Side-Effect-Safe HTTP 429 Retry-After / 502 / 503 Backoff & Shopify THROTTLED
// =============================================================================

test('parseRetryAfterMs supports delta-seconds and HTTP-date formats', () => {
  const now = Date.UTC(2026, 6, 1, 12, 0, 0);
  assert.equal(parseRetryAfterMs('0', now), 0);
  assert.equal(parseRetryAfterMs('2', now), 2_000);
  assert.equal(parseRetryAfterMs('1.5', now), 1_500);
  assert.equal(parseRetryAfterMs('Wed, 01 Jul 2026 12:00:05 GMT', now), 5_000);
  assert.equal(parseRetryAfterMs('Wed, 01 Jul 2026 11:59:50 GMT', now), 0);
  assert.equal(parseRetryAfterMs(null, now), undefined);
  assert.equal(parseRetryAfterMs('not-a-date', now), undefined);
});

test('boundedHttpFetch retries GET on 429 Retry-After, 502, 503, and transient network error; fails fast when Retry-After exceeds budget', async () => {
  // 1. GET hitting 429 with Retry-After: 0 retries and succeeds
  let get429Attempts = 0;
  const sleptMs: number[] = [];
  const res429 = await boundedHttpFetch(
    'github',
    'https://api.github.com/repos/org/app/pulls',
    {
      method: 'GET',
      retry: {
        safeToRetry: true,
        sleep: async ms => {
          sleptMs.push(ms);
        },
      },
    },
    makeToolCtx(async () => {
      get429Attempts += 1;
      if (get429Attempts === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }),
  );
  assert.equal(res429.status, 200);
  assert.equal(get429Attempts, 2);
  assert.deepEqual(sleptMs, [0]);

  // 2. GET hitting 429 with HTTP-date Retry-After parses delta cleanly and retries
  const fixedNow = Date.UTC(2026, 6, 1, 12, 0, 0);
  let dateAttempts = 0;
  const dateSleeps: number[] = [];
  const resHttpDate = await boundedHttpFetch(
    'airtable',
    'https://api.airtable.com/v0/app1/tbl1',
    {
      method: 'GET',
      retry: {
        safeToRetry: true,
        nowMs: () => fixedNow,
        sleep: async ms => {
          dateSleeps.push(ms);
        },
      },
    },
    makeToolCtx(async () => {
      dateAttempts += 1;
      if (dateAttempts === 1) {
        return new Response('slow down', {
          status: 429,
          headers: { 'retry-after': 'Wed, 01 Jul 2026 12:00:01 GMT' },
        });
      }
      return new Response(JSON.stringify({ records: [] }), { status: 200 });
    }),
  );
  assert.equal(resHttpDate.status, 200);
  assert.equal(dateAttempts, 2);
  assert.deepEqual(dateSleeps, [1_000]);

  // 3. GET hitting 503 then network error retries with bounded backoff and succeeds on attempt 3
  let flakyAttempts = 0;
  const flakySleeps: number[] = [];
  const resFlaky = await boundedHttpFetch(
    'jira',
    'https://acme.atlassian.net/rest/api/3/search/jql',
    {
      method: 'GET',
      retry: {
        safeToRetry: true,
        baseDelayMs: 50,
        random: () => 0.5,
        sleep: async ms => {
          flakySleeps.push(ms);
        },
      },
    },
    makeToolCtx(async () => {
      flakyAttempts += 1;
      if (flakyAttempts === 1) return new Response('unavailable', { status: 503 });
      if (flakyAttempts === 2) throw new Error('ECONNRESET');
      return new Response(JSON.stringify({ issues: [] }), { status: 200 });
    }),
  );
  assert.equal(resFlaky.status, 200);
  assert.equal(flakyAttempts, 3);
  assert.equal(flakySleeps.length, 2);
  assert.ok(flakySleeps[1]! > flakySleeps[0]!, 'exponential backoff should grow between attempts');

  // 4. 429 with Retry-After exceeding remaining timeoutMs budget fails fast with UPSTREAM_RATE_LIMITED
  let overBudgetAttempts = 0;
  const startedAt = Date.now();
  await assert.rejects(
    () =>
      boundedHttpFetch(
        'postmark',
        'https://api.postmarkapp.com/deliverystats',
        { method: 'GET' },
        makeToolCtx(
          async () => {
            overBudgetAttempts += 1;
            return new Response('slow down', { status: 429, headers: { 'retry-after': '120' } });
          },
          { timeoutMs: 2_000 },
        ),
      ),
    (err: unknown) => {
      assert.ok(err instanceof CommerceMcpError);
      assert.equal(err.code, 'UPSTREAM_RATE_LIMITED');
      assert.equal(err.provider, 'postmark');
      assert.equal(err.status, 429);
      assert.equal(err.retryAfterMs, 120_000);
      return true;
    },
  );
  assert.equal(overBudgetAttempts, 1);
  assert.ok(Date.now() - startedAt < 1_000, 'must fail fast instead of sleeping past timeout budget');
});

test('boundedHttpFetch NEVER retries non-idempotent POST on 503 or network error (zero duplicate writes)', async () => {
  let post503Attempts = 0;
  const res = await boundedHttpFetch(
    'postmark',
    'https://api.postmarkapp.com/email',
    { method: 'POST', body: JSON.stringify({ To: 'a@b.test' }) },
    makeToolCtx(async () => {
      post503Attempts += 1;
      return new Response(JSON.stringify({ error: 'service_unavailable' }), { status: 503 });
    }),
  );
  assert.equal(res.status, 503);
  assert.equal(post503Attempts, 1, 'non-idempotent POST must not retry on 503');

  let postNetAttempts = 0;
  await assert.rejects(
    () =>
      boundedHttpFetch(
        'twilio',
        'https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json',
        { method: 'POST', body: 'To=%2B15550001111' },
        makeToolCtx(async () => {
          postNetAttempts += 1;
          throw new Error('socket hang up');
        }),
      ),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_NETWORK_ERROR',
  );
  assert.equal(postNetAttempts, 1, 'non-idempotent POST must not retry on ambiguous network error');
});

test('Shopify GraphQL THROTTLED cost-bucket retry computes exact wait and succeeds on retry', async (t) => {
  assert.equal(
    computeShopifyThrottleWaitMs({
      errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
      extensions: {
        cost: {
          requestedQueryCost: 100,
          actualQueryCost: null,
          throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 40, restoreRate: 100 },
        },
      },
    }),
    600,
  );

  let graphqlAttempts = 0;
  const recordedSleeps: number[] = [];
  const shopifyStub = await startStubHttpServer(() => {
    graphqlAttempts += 1;
    if (graphqlAttempts === 1) {
      return {
        status: 200,
        body: {
          errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
          extensions: {
            cost: {
              requestedQueryCost: 55,
              actualQueryCost: 0,
              throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 50, restoreRate: 100 },
            },
          },
        },
      };
    }
    return {
      status: 200,
      body: {
        data: {
          tagsAdd: { node: { id: 'gid://shopify/Order/5001' }, userErrors: [] },
        },
      },
    };
  });
  t.after(() => shopifyStub.close());

  const token = 'shopify-throttle-test-token-0123456789';
  const baseCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'throttle-demo.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_throttle_stub',
    SHOPIFY_API_BASE_URL: shopifyStub.url,
  });
  const started = await startCommerceMcpServer({
    ...baseCfg,
    providers: {
      ...baseCfg.providers,
      shopify: {
        ...baseCfg.providers.shopify!,
        sleepMs: async ms => {
          recordedSleeps.push(ms);
        },
      },
    },
  });
  t.after(() => started.close());

  const res = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'shopify-throttled-retry',
    method: 'tools/call',
    params: { name: 'shopify_add_order_tag', arguments: { order_id: '5001', tag: 'vip' } },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.result.isError, false, JSON.stringify(res.json.result));
  assert.deepEqual(res.json.result.structuredContent, { order_id: '5001', tag: 'vip', applied: true });
  assert.equal(graphqlAttempts, 2);
  // (55 - 50) / 100 * 1000 = 50ms
  assert.deepEqual(recordedSleeps, [50]);

  // Also prove over-budget THROTTLED fails fast with UPSTREAM_RATE_LIMITED instead of hanging
  const overBudgetStub = await startStubHttpServer(() => ({
    status: 200,
    body: {
      errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
      extensions: {
        cost: {
          requestedQueryCost: 5000,
          actualQueryCost: 0,
          throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 0, restoreRate: 50 },
        },
      },
    },
  }));
  t.after(() => overBudgetStub.close());

  const overBudgetMcp = await startCommerceMcpServer({
    ...loadCommerceMcpConfigFromEnv({
      HOST: '127.0.0.1',
      PORT: '0',
      COMMERCE_MCP_TOKEN: token,
      COMMERCE_MCP_TIMEOUT_MS: '2000',
      SHOPIFY_SHOP_DOMAIN: 'throttle-overbudget.myshopify.com',
      SHOPIFY_ACCESS_TOKEN: 'shpat_throttle_stub',
      SHOPIFY_API_BASE_URL: overBudgetStub.url,
    }),
  });
  t.after(() => overBudgetMcp.close());

  const overBudgetRes = await mcpRpc(overBudgetMcp.url, token, {
    jsonrpc: '2.0',
    id: 'shopify-throttled-overbudget',
    method: 'tools/call',
    params: { name: 'shopify_add_order_tag', arguments: { order_id: '5001', tag: 'vip' } },
  });
  assert.equal(overBudgetRes.json.result.isError, true);
  const errPayload = JSON.parse(overBudgetRes.json.result.content[0].text) as {
    code: string;
    status: number;
    retryAfterMs: number;
  };
  assert.equal(errPayload.code, 'UPSTREAM_RATE_LIMITED');
  assert.equal(errPayload.status, 429);
  assert.equal(errPayload.retryAfterMs, 100_000);
  assert.equal(overBudgetStub.requests.length, 1);
});

// =============================================================================
// Part 2: 88/88 Top-25 Parity, Demo Mode, All 13 New Providers (28 Tools)
// =============================================================================

test('all 25 TOP25_CONNECTOR_PACK providers and 88/88 tools are built-in with exact schemaHash parity and valid demo fixtures', async (t) => {
  assert.equal(BUILTIN_COMMERCE_PROVIDERS.length, 25);
  assert.equal(TOP25_CONNECTOR_PACK.length, 25);

  const token = 'full-88-demo-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_MODE: 'demo',
  }));
  t.after(() => started.close());

  const health = await (await fetch(`${started.url}/healthz`)).json() as Record<string, unknown>;
  assert.equal(health.availableToolCount, 88);
  assert.equal(health.catalogToolCount, 88);
  assert.equal(health.toolCount, 88);

  const listed = await mcpRpc(started.url, token, { jsonrpc: '2.0', id: 'list-88', method: 'tools/list' });
  const tools = listed.json.result.tools as Array<Record<string, unknown>>;
  assert.equal(tools.length, 88);
  for (const tool of tools) {
    const expected = top25ByName.get(String(tool.name));
    assert.ok(expected, `missing top25 descriptor for ${tool.name}`);
    assert.equal(
      computeToolDigest(tool as unknown as Parameters<typeof computeToolDigest>[0]),
      expected.schemaHash,
      `schemaHash drift on ${tool.name}`,
    );
    assert.equal((tool._meta as Record<string, unknown>).digest, expected.schemaHash);
  }

  const demoCallsFor28NewTools: Array<[string, Record<string, unknown>]> = [
    ['postmark_send_email', { to: 'buyer@shop.test', from: 'ops@shop.test', subject: 'Hi', text_body: 'Hello' }],
    ['postmark_get_bounce_stats', { stream_id: 'outbound' }],
    ['linear_create_issue', { team_id: 'team_ops', title: 'Investigate checkout', priority: 1 }],
    ['linear_list_triage_issues', { team_id: 'team_ops', limit: 10 }],
    ['github_create_issue', { repo: 'archway/storefront', title: 'Bug report', body: 'Details' }],
    ['github_list_pull_requests', { repo: 'archway/storefront', limit: 5 }],
    ['postgres_query_readonly', { view_name: 'recent_orders', limit: 10 }],
    ['airtable_list_records', { base_id: 'appBase1', table_name: 'Orders' }],
    ['airtable_create_record', { base_id: 'appBase1', table_name: 'Orders', title: 'Order #1', status: 'open' }],
    ['twilio_send_sms', { to: '+15551234567', from: '+15557654321', body: 'Order delayed' }],
    ['twilio_get_message_status', { message_sid: 'SM1234567890' }],
    ['intercom_get_conversation', { conversation_id: 'conv_123' }],
    ['intercom_reply_conversation', { conversation_id: 'conv_123', body: 'We are on it', message_type: 'note' }],
    ['notion_query_database', { database_id: 'db_123' }],
    ['notion_create_page', { database_id: 'db_123', title: 'Incident #1', summary: 'Resolved' }],
    ['jira_search_issues', { project_key: 'OPS' }],
    ['jira_create_issue', { project_key: 'OPS', summary: 'Warehouse outage', issue_type: 'Bug' }],
    ['salesforce_get_account', { account_id: '001000000000001AAA' }],
    ['salesforce_search_contacts', { email: 'vip@acme.test', limit: 5 }],
    ['salesforce_list_opportunities', { stage_name: 'Qualification', is_closed: false, limit: 5 }],
    ['salesforce_upsert_case', { external_id: 'ext_case_1', subject: 'VIP return', priority: 'High' }],
    ['salesforce_log_activity', { external_id: 'ext_act_1', subject: 'Called buyer', activity_type: 'Call' }],
    ['salesforce_update_opportunity_stage', { opportunity_id: '006000000000001AAA', stage_name: 'Closed Won' }],
    ['attentive_get_subscriber', { subscriber_id: '+15551234567' }],
    ['attentive_send_event', { subscriber_id: '+15551234567', event_type: 'order_vip', event_id: 'evt_1' }],
    ['segment_track_event', { user_id: 'user_42', event: 'Order Flagged', message_id: 'msg_42' }],
    ['http_webhook_fetch_feed', { feed_id: 'erp_orders' }],
    ['http_webhook_post_signed', { destination_id: 'erp_hook', event_type: 'order.paid', event_id: 'evt_99' }],
  ];
  assert.equal(demoCallsFor28NewTools.length, 28);

  for (const [name, args] of demoCallsFor28NewTools) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `demo-${name}`,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(res.status, 200, name);
    assert.equal(res.json.result.isError, false, `${name}: ${JSON.stringify(res.json.result)}`);
    assert.deepEqual(res.json.result._meta, { simulated: true, mode: 'demo' }, name);
    const schema = top25ByName.get(name)!.outputSchema as JsonSchema;
    assert.equal(
      matchesJsonSchema(res.json.result.structuredContent, schema),
      true,
      `${name} demo fixture outputSchema mismatch: ${JSON.stringify(res.json.result.structuredContent)}`,
    );
  }
});

test('all 12 HTTP-based new providers (27 tools) execute live against loopback HTTP mock servers with strict contract & schema parity', async (t) => {
  const webhookSecret = 'whsec_test_signing_secret_0123456789abcdef';
  const fixedNowMs = Date.UTC(2026, 6, 1, 15, 30, 0);

  const mock = await startStubHttpServer(req => {
    const parsed = new URL(req.url, 'http://127.0.0.1');

    // 1. Postmark
    if (parsed.pathname.startsWith('/postmark/')) {
      assert.equal(req.headers['x-postmark-server-token'], 'pm_server_tok_123');
      if (req.method === 'POST' && parsed.pathname === '/postmark/email') {
        const body = JSON.parse(req.body) as Record<string, unknown>;
        assert.equal(body.To, 'buyer@merchant.test');
        assert.equal(body.From, 'ops@merchant.test');
        assert.equal(body.Subject, 'Order Confirmed');
        assert.equal(body.TextBody, 'Thanks for your order');
        return { body: { MessageID: 'pm-msg-9001', ErrorCode: 0 } };
      }
      if (req.method === 'GET' && parsed.pathname === '/postmark/deliverystats') {
        assert.equal(parsed.searchParams.get('messagestream'), 'outbound');
        return {
          body: {
            InactiveMails: 3,
            Bounces: [
              { Type: 'HardBounce', Count: 4 },
              { Type: 'SoftBounce', Count: 7 },
              { Type: 'Transient', Count: 2 },
            ],
          },
        };
      }
    }

    // 2. Linear
    if (parsed.pathname === '/linear/graphql') {
      assert.equal(req.headers.authorization, 'lin_api_test_secret');
      const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
      if (body.query.includes('mutation IssueCreate')) {
        return {
          body: {
            data: {
              issueCreate: {
                success: true,
                issue: {
                  id: 'lin_iss_101',
                  identifier: 'OPS-101',
                  url: 'https://linear.app/archway/issue/OPS-101',
                },
              },
            },
          },
        };
      }
      if (body.query.includes('query ListTriageIssues')) {
        assert.match(body.query, /query\s+ListTriageIssues\s*\(\s*\$teamId:\s*ID!\s*,\s*\$first:\s*Int!\s*,\s*\$after:\s*String\s*\)/);
        assert.equal(body.variables.teamId, 'team_ops');
        return {
          body: {
            data: {
              issues: {
                nodes: [{ id: 'lin_iss_102', identifier: 'OPS-102', title: 'Checkout retry spike' }],
                pageInfo: { hasNextPage: true, endCursor: 'lin_cur_2' },
              },
            },
          },
        };
      }
    }

    // 3. GitHub
    if (parsed.pathname.startsWith('/github/')) {
      assert.equal(req.headers.authorization, 'Bearer ghp_test_token_1234567890');
      assert.equal(req.headers['x-github-api-version'], '2022-11-28');
      if (req.method === 'POST' && parsed.pathname === '/github/repos/archway/storefront/issues') {
        const body = JSON.parse(req.body) as Record<string, unknown>;
        assert.equal(body.title, 'Fix webhook retry');
        return { status: 201, body: { number: 77, html_url: 'https://github.com/archway/storefront/issues/77' } };
      }
      if (req.method === 'GET' && parsed.pathname === '/github/repos/archway/storefront/pulls') {
        assert.equal(parsed.searchParams.get('state'), 'open');
        assert.equal(parsed.searchParams.get('page'), '1');
        return {
          headers: {
            link: '<https://api.github.com/repos/archway/storefront/pulls?state=open&page=2>; rel="next"',
          },
          body: [{ number: 88, title: 'Upgrade Shopify API 2026-10', user: { login: 'octocat' } }],
        };
      }
    }

    // 4. Airtable
    if (parsed.pathname.startsWith('/airtable/')) {
      assert.equal(req.headers.authorization, 'Bearer pat_airtable_secret');
      if (req.method === 'GET' && parsed.pathname === '/airtable/v0/appStore1/VIP%20Orders') {
        return {
          body: {
            records: [{ id: 'recAAA111', fields: { Name: 'Order #4821' } }],
            offset: 'itrOffset2',
          },
        };
      }
      if (req.method === 'POST' && parsed.pathname === '/airtable/v0/appStore1/VIP%20Orders') {
        const body = JSON.parse(req.body) as { fields: Record<string, string> };
        assert.equal(body.fields.Name, 'Order #4822');
        assert.equal(body.fields.Status, 'review');
        return { body: { id: 'recBBB222', fields: body.fields } };
      }
    }

    // 5. Twilio
    if (parsed.pathname.startsWith('/twilio/')) {
      assert.equal(
        req.headers.authorization,
        `Basic ${Buffer.from('AC1234567890:twilio_auth_secret').toString('base64')}`,
      );
      if (req.method === 'POST' && parsed.pathname === '/twilio/2010-04-01/Accounts/AC1234567890/Messages.json') {
        assert.match(String(req.headers['content-type']), /^application\/x-www-form-urlencoded/);
        const params = new URLSearchParams(req.body);
        assert.equal(params.get('To'), '+15551234567');
        assert.equal(params.get('From'), '+15550009999');
        assert.equal(params.get('Body'), 'Order #4821 delayed');
        return { status: 201, body: { sid: 'SM999888777', status: 'queued' } };
      }
      if (req.method === 'GET' && parsed.pathname === '/twilio/2010-04-01/Accounts/AC1234567890/Messages/SM999888777.json') {
        return { body: { sid: 'SM999888777', status: 'delivered' } };
      }
    }

    // 6. Intercom
    if (parsed.pathname.startsWith('/intercom/')) {
      assert.equal(req.headers.authorization, 'Bearer ic_token_secret');
      assert.equal(req.headers['intercom-version'], '2.11');
      if (req.method === 'GET' && parsed.pathname === '/intercom/conversations/conv_555') {
        return { body: { id: 'conv_555', state: 'open', priority: 'priority' } };
      }
      if (req.method === 'POST' && parsed.pathname === '/intercom/conversations/conv_555/reply') {
        const body = JSON.parse(req.body) as Record<string, unknown>;
        assert.equal(body.message_type, 'note');
        assert.equal(body.admin_id, 'admin_42');
        assert.equal(body.body, 'Escalated to warehouse');
        return { body: { id: 'conv_555' } };
      }
    }

    // 7. Notion
    if (parsed.pathname.startsWith('/notion/')) {
      assert.equal(req.headers.authorization, 'Bearer ntn_secret_key');
      assert.equal(req.headers['notion-version'], '2022-06-28');
      if (req.method === 'POST' && parsed.pathname === '/notion/v1/databases/db_ops_01/query') {
        return {
          body: {
            results: [{
              id: 'pg_001',
              properties: {
                Title: { type: 'title', title: [{ plain_text: 'Runbook Alpha' }] },
              },
            }],
            has_more: true,
            next_cursor: 'ntn_cur_2',
          },
        };
      }
      if (req.method === 'POST' && parsed.pathname === '/notion/v1/pages') {
        const body = JSON.parse(req.body) as { parent: { database_id: string }; children?: unknown[] };
        assert.equal(body.parent.database_id, 'db_ops_01');
        assert.equal(body.children?.length, 1);
        return { body: { id: 'pg_002', url: 'https://www.notion.so/pg-002' } };
      }
    }

    // 8. Jira
    if (parsed.pathname.startsWith('/jira/')) {
      assert.equal(
        req.headers.authorization,
        `Basic ${Buffer.from('ops@acme.test:jira_api_token_123').toString('base64')}`,
      );
      if (req.method === 'GET' && parsed.pathname === '/jira/rest/api/3/search/jql') {
        assert.equal(parsed.searchParams.get('jql'), 'project = "OPS" ORDER BY updated DESC');
        return {
          body: {
            issues: [{ key: 'OPS-55', fields: { summary: 'Fulfillment lag', status: { name: 'Open' } } }],
            nextPageToken: 'jira_tok_2',
          },
        };
      }
      if (req.method === 'POST' && parsed.pathname === '/jira/rest/api/3/issue') {
        const body = JSON.parse(req.body) as { fields: { project: { key: string }; summary: string; issuetype: { name: string } } };
        assert.equal(body.fields.project.key, 'OPS');
        assert.equal(body.fields.issuetype.name, 'Bug');
        return { status: 201, body: { id: '10444', key: 'OPS-56' } };
      }
    }

    // 9. Salesforce (all 6 tools, including 204-No-Content PATCH upsert lookup!)
    if (parsed.pathname.startsWith('/salesforce/')) {
      assert.equal(req.headers.authorization, 'Bearer sf_access_token_xyz');
      if (req.method === 'GET' && parsed.pathname === '/salesforce/services/data/v61.0/sobjects/Account/001000000000001AAA') {
        return { body: { Id: '001000000000001AAA', Name: 'Acme Retail', Rating: 'Hot' } };
      }
      if (req.method === 'GET' && parsed.pathname === '/salesforce/services/data/v61.0/query') {
        const q = parsed.searchParams.get('q') ?? '';
        if (q.includes('FROM Contact')) {
          assert.ok(q.includes("Email = 'o\\'neil@acme.test'"), `expected escaped SOQL quote, got: ${q}`);
          assert.ok(q.includes('ORDER BY Id ASC LIMIT 11'), `expected keyset lookahead LIMIT 11, got: ${q}`);
          return {
            body: {
              done: true,
              records: [{
                Id: '003000000000001AAA',
                AccountId: '001000000000001AAA',
                Email: "o'neil@acme.test",
                Name: "Sam O'Neil",
              }],
            },
          };
        }
        if (q.includes('FROM Opportunity')) {
          assert.ok(q.includes("StageName = 'Negotiation'"), q);
          assert.ok(q.includes('IsClosed = false'), q);
          assert.ok(q.includes('ORDER BY Id ASC LIMIT 11'), `expected keyset lookahead LIMIT 11, got: ${q}`);
          return {
            body: {
              done: true,
              records: [{
                Id: '006000000000001AAA',
                AccountId: '001000000000001AAA',
                Name: 'Q4 Expansion',
                StageName: 'Negotiation',
                Amount: 12500.5,
              }],
            },
          };
        }
      }
      if (req.method === 'PATCH' && parsed.pathname === '/salesforce/services/data/v61.0/sobjects/Case/External_Id__c/ext_case_42') {
        return { status: 204 };
      }
      if (req.method === 'GET' && parsed.pathname === '/salesforce/services/data/v61.0/sobjects/Case/External_Id__c/ext_case_42') {
        return { body: { Id: '500000000000042AAA', CaseNumber: '00001042' } };
      }
      if (req.method === 'PATCH' && parsed.pathname === '/salesforce/services/data/v61.0/sobjects/Task/External_Id__c/ext_task_7') {
        return { status: 201, body: { id: '00T000000000007AAA', success: true, created: true } };
      }
      if (req.method === 'PATCH' && parsed.pathname === '/salesforce/services/data/v61.0/sobjects/Opportunity/006000000000001AAA') {
        const body = JSON.parse(req.body) as Record<string, unknown>;
        assert.equal(body.StageName, 'Closed Won');
        assert.equal(body.Amount, 15000);
        assert.equal(body.CloseDate, '2026-12-15');
        return { status: 204 };
      }
    }

    // 10. Attentive
    if (parsed.pathname.startsWith('/attentive/')) {
      assert.equal(req.headers.authorization, 'Bearer att_secret_key');
      if (req.method === 'GET' && parsed.pathname === '/attentive/v1/subscriptions') {
        assert.equal(parsed.searchParams.get('phone'), '+15551234567');
        return {
          body: {
            subscriptionEligibilities: [
              {
                subscription: { type: 'MARKETING', channel: 'TEXT' },
                eligibility: { isEligible: true },
              },
            ],
          },
        };
      }
      if (req.method === 'POST' && parsed.pathname === '/attentive/v1/events/custom') {
        const body = JSON.parse(req.body) as { type: string; externalEventId: string; user: { phone?: string } };
        assert.equal(body.type, 'vip_order');
        assert.equal(body.externalEventId, 'att_evt_1');
        assert.equal(body.user.phone, '+15551234567');
        return { status: 202, body: {} };
      }
    }

    // 11. Segment
    if (parsed.pathname === '/segment/v1/track') {
      assert.equal(
        req.headers.authorization,
        `Basic ${Buffer.from('seg_write_key_abc:').toString('base64')}`,
      );
      const body = JSON.parse(req.body) as Record<string, unknown>;
      assert.equal(body.userId, 'usr_99');
      assert.equal(body.event, 'Order Tagged');
      assert.equal(body.messageId, 'seg_msg_99');
      return { body: { success: true } };
    }

    // 12. HTTP & Webhooks (loopback override enabled ONLY in this test config)
    if (req.method === 'GET' && parsed.pathname === '/webhook/feeds/erp_orders') {
      assert.equal(parsed.searchParams.get('cursor'), 'c_1');
      return {
        body: {
          items: [{ id: 'ord_9001', summary: 'Awaiting warehouse pick' }],
          next_cursor: 'c_2',
        },
      };
    }
    if (req.method === 'POST' && parsed.pathname === '/webhook/dest/erp_hook') {
      const tsHeader = Number(req.headers['x-archway-timestamp']);
      const expectedSig = signWebhookPayload(webhookSecret, req.body, tsHeader);
      assert.equal(req.headers['x-archway-signature-256'], expectedSig);
      assert.equal(tsHeader, Math.floor(fixedNowMs / 1000));
      return { status: 202, body: { received: true } };
    }

    throw new Error(`Unexpected upstream call: ${req.method} ${req.url}`);
  });
  t.after(() => mock.close());

  const token = 'all-12-http-providers-token-0123456789';
  const baseCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    POSTMARK_SERVER_TOKEN: 'pm_server_tok_123',
    POSTMARK_API_BASE_URL: `${mock.url}/postmark`,
    LINEAR_API_KEY: 'lin_api_test_secret',
    LINEAR_API_BASE_URL: `${mock.url}/linear/graphql`,
    GITHUB_TOKEN: 'ghp_test_token_1234567890',
    GITHUB_API_BASE_URL: `${mock.url}/github`,
    AIRTABLE_API_KEY: 'pat_airtable_secret',
    AIRTABLE_API_BASE_URL: `${mock.url}/airtable`,
    TWILIO_ACCOUNT_SID: 'AC1234567890',
    TWILIO_AUTH_TOKEN: 'twilio_auth_secret',
    TWILIO_API_BASE_URL: `${mock.url}/twilio`,
    INTERCOM_ACCESS_TOKEN: 'ic_token_secret',
    INTERCOM_ADMIN_ID: 'admin_42',
    INTERCOM_API_BASE_URL: `${mock.url}/intercom`,
    NOTION_API_KEY: 'ntn_secret_key',
    NOTION_API_BASE_URL: `${mock.url}/notion`,
    JIRA_BASE_URL: `${mock.url}/jira`,
    JIRA_EMAIL: 'ops@acme.test',
    JIRA_API_TOKEN: 'jira_api_token_123',
    SALESFORCE_INSTANCE_URL: `${mock.url}/salesforce`,
    SALESFORCE_ACCESS_TOKEN: 'sf_access_token_xyz',
    ATTENTIVE_API_KEY: 'att_secret_key',
    ATTENTIVE_API_BASE_URL: `${mock.url}/attentive`,
    SEGMENT_WRITE_KEY: 'seg_write_key_abc',
    SEGMENT_API_BASE_URL: `${mock.url}/segment`,
    HTTP_WEBHOOK_SIGNING_SECRET: webhookSecret,
    HTTP_WEBHOOK_FEEDS_JSON: JSON.stringify({ erp_orders: `${mock.url}/webhook/feeds/erp_orders` }),
    HTTP_WEBHOOK_DESTINATIONS_JSON: JSON.stringify({ erp_hook: `${mock.url}/webhook/dest/erp_hook` }),
  });

  const started = await startCommerceMcpServer({
    ...baseCfg,
    providers: {
      ...baseCfg.providers,
      http_webhook: {
        ...baseCfg.providers.http_webhook!,
        allowLoopbackForTest: true,
        nowMs: () => fixedNowMs,
      },
    },
  });
  t.after(() => started.close());

  const health = await (await fetch(`${started.url}/healthz`)).json() as Record<string, unknown>;
  assert.equal(health.availableToolCount, 27);
  assert.equal(health.catalogToolCount, 88);
  assert.equal((health.configuredProviders as string[]).length, 12);
  assert.equal((health.unconfiguredProviders as string[]).length, 13);

  const invoke = async (name: string, args: Record<string, unknown>) => {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: name,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(res.status, 200, name);
    assert.equal(res.json.result.isError, false, `${name}: ${JSON.stringify(res.json.result)}`);
    const out = res.json.result.structuredContent as Record<string, unknown>;
    const schema = top25ByName.get(name)!.outputSchema as JsonSchema;
    assert.equal(matchesJsonSchema(out, schema), true, `${name} outputSchema mismatch: ${JSON.stringify(out)}`);
    return out;
  };

  assert.deepEqual(
    await invoke('postmark_send_email', {
      to: 'buyer@merchant.test',
      from: 'ops@merchant.test',
      subject: 'Order Confirmed',
      text_body: 'Thanks for your order',
    }),
    { message_id: 'pm-msg-9001', error_code: 0 },
  );
  assert.deepEqual(
    await invoke('postmark_get_bounce_stats', { stream_id: 'outbound' }),
    { stream_id: 'outbound', hard_bounces: 4, soft_bounces: 9 },
  );
  assert.deepEqual(
    await invoke('linear_create_issue', { team_id: 'team_ops', title: 'Fix sync', description: 'Details', priority: 2 }),
    { issue_id: 'lin_iss_101', identifier: 'OPS-101', url: 'https://linear.app/archway/issue/OPS-101' },
  );
  assert.deepEqual(
    await invoke('linear_list_triage_issues', { team_id: 'team_ops', limit: 10 }),
    { issues: [{ issue_id: 'lin_iss_102', identifier: 'OPS-102', title: 'Checkout retry spike' }], next_cursor: 'lin_cur_2' },
  );
  assert.deepEqual(
    await invoke('github_create_issue', { repo: 'archway/storefront', title: 'Fix webhook retry', body: 'Body' }),
    { issue_number: 77, url: 'https://github.com/archway/storefront/issues/77' },
  );
  assert.deepEqual(
    await invoke('github_list_pull_requests', { repo: 'archway/storefront', limit: 10 }),
    { pull_requests: [{ number: 88, title: 'Upgrade Shopify API 2026-10', author: 'octocat' }], next_cursor: '2' },
  );
  assert.deepEqual(
    await invoke('airtable_list_records', { base_id: 'appStore1', table_name: 'VIP Orders' }),
    { records: [{ record_id: 'recAAA111', title: 'Order #4821' }], next_offset: 'itrOffset2' },
  );
  assert.deepEqual(
    await invoke('airtable_create_record', { base_id: 'appStore1', table_name: 'VIP Orders', title: 'Order #4822', status: 'review' }),
    { record_id: 'recBBB222', created: true },
  );
  assert.deepEqual(
    await invoke('twilio_send_sms', { to: '+15551234567', from: '+15550009999', body: 'Order #4821 delayed' }),
    { message_sid: 'SM999888777', status: 'queued' },
  );
  assert.deepEqual(
    await invoke('twilio_get_message_status', { message_sid: 'SM999888777' }),
    { message_sid: 'SM999888777', status: 'delivered' },
  );
  assert.deepEqual(
    await invoke('intercom_get_conversation', { conversation_id: 'conv_555' }),
    { conversation_id: 'conv_555', state: 'open', priority: 'priority' },
  );
  assert.deepEqual(
    await invoke('intercom_reply_conversation', { conversation_id: 'conv_555', body: 'Escalated to warehouse', message_type: 'note' }),
    { conversation_id: 'conv_555', delivered: true },
  );
  assert.deepEqual(
    await invoke('notion_query_database', { database_id: 'db_ops_01' }),
    { pages: [{ page_id: 'pg_001', title: 'Runbook Alpha' }], next_cursor: 'ntn_cur_2' },
  );
  assert.deepEqual(
    await invoke('notion_create_page', { database_id: 'db_ops_01', title: 'Postmortem', summary: 'Summary text' }),
    { page_id: 'pg_002', url: 'https://www.notion.so/pg-002' },
  );
  assert.deepEqual(
    await invoke('jira_search_issues', { project_key: 'OPS' }),
    { issues: [{ key: 'OPS-55', summary: 'Fulfillment lag', status: 'Open' }], next_page_token: 'jira_tok_2' },
  );
  assert.deepEqual(
    await invoke('jira_create_issue', { project_key: 'OPS', summary: 'Broken label printer', issue_type: 'Bug' }),
    { issue_key: 'OPS-56', issue_id: '10444' },
  );
  assert.deepEqual(
    await invoke('salesforce_get_account', { account_id: '001000000000001AAA' }),
    { account_id: '001000000000001AAA', name: 'Acme Retail', tier: 'Hot' },
  );
  assert.deepEqual(
    await invoke('salesforce_search_contacts', { email: "o'neil@acme.test", limit: 10 }),
    {
      contacts: [{
        contact_id: '003000000000001AAA',
        account_id: '001000000000001AAA',
        email: "o'neil@acme.test",
        name: "Sam O'Neil",
      }],
    },
  );
  assert.deepEqual(
    await invoke('salesforce_list_opportunities', { stage_name: 'Negotiation', is_closed: false, limit: 10 }),
    {
      opportunities: [{
        opportunity_id: '006000000000001AAA',
        account_id: '001000000000001AAA',
        name: 'Q4 Expansion',
        stage_name: 'Negotiation',
        amount_cents: 1250050,
      }],
    },
  );
  assert.deepEqual(
    await invoke('salesforce_upsert_case', { external_id: 'ext_case_42', subject: 'VIP Escalation', priority: 'High' }),
    { case_id: '500000000000042AAA', case_number: '00001042' },
  );
  assert.deepEqual(
    await invoke('salesforce_log_activity', { external_id: 'ext_task_7', subject: 'Follow-up call', activity_type: 'Call' }),
    { activity_id: '00T000000000007AAA', status: 'Completed' },
  );
  assert.deepEqual(
    await invoke('salesforce_update_opportunity_stage', {
      opportunity_id: '006000000000001AAA',
      stage_name: 'Closed Won',
      amount_cents: 1500000,
      close_date: '2026-12-15',
    }),
    { opportunity_id: '006000000000001AAA', stage_name: 'Closed Won' },
  );
  assert.deepEqual(
    await invoke('attentive_get_subscriber', { subscriber_id: '+15551234567' }),
    { subscriber_id: '+15551234567', opted_in: true },
  );
  assert.deepEqual(
    await invoke('attentive_send_event', { subscriber_id: '+15551234567', event_type: 'vip_order', event_id: 'att_evt_1' }),
    { accepted: true, event_id: 'att_evt_1' },
  );
  assert.deepEqual(
    await invoke('segment_track_event', { user_id: 'usr_99', event: 'Order Tagged', message_id: 'seg_msg_99' }),
    { accepted: true, message_id: 'seg_msg_99' },
  );
  assert.deepEqual(
    await invoke('http_webhook_fetch_feed', { feed_id: 'erp_orders', cursor: 'c_1' }),
    { items: [{ id: 'ord_9001', summary: 'Awaiting warehouse pick' }], next_cursor: 'c_2' },
  );
  assert.deepEqual(
    await invoke('http_webhook_post_signed', { destination_id: 'erp_hook', event_type: 'order.paid', event_id: 'evt_1' }),
    { delivered: true, status_code: 202 },
  );

  // Input validation / injection refusal tests
  const badGithubRepo = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'bad-gh',
    method: 'tools/call',
    params: { name: 'github_list_pull_requests', arguments: { repo: '../evil/extra' } },
  });
  assert.equal(badGithubRepo.json.result.isError, true);
  assert.equal(JSON.parse(badGithubRepo.json.result.content[0].text).code, 'INVALID_ARGUMENTS');

  const badJiraKey = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'bad-jira',
    method: 'tools/call',
    params: { name: 'jira_search_issues', arguments: { project_key: 'OPS" OR 1=1' } },
  });
  assert.equal(badJiraKey.json.result.isError, true);
  assert.equal(JSON.parse(badJiraKey.json.result.content[0].text).code, 'INVALID_ARGUMENTS');

  assert.equal(escapeSoqlLiteral("a'b\\c"), "a\\'b\\\\c");
});

test('http_webhook enforces strict SSRF guard (blocks loopback, RFC1918, IPv6 ULA/link-local/mapped-IPv4, IMDS metadata, non-HTTPS, DNS rebinding, and host allowlist)', async (t) => {
  const blockedUrls = [
    'http://hooks.example.com/events',
    'https://127.0.0.1/admin',
    'http://127.0.0.1:4105/healthz',
    'https://localhost/internal',
    'https://[::1]/internal',
    'https://10.0.0.1/private',
    'https://172.16.0.5/private',
    'https://192.168.1.10/private',
    'https://169.254.169.254/latest/meta-data/',
    'https://[fd00:ec2::254]/latest/meta-data/',
    'https://[fc00::1]/ula',
    'https://[fe80::1]/link-local',
    'https://[::ffff:127.0.0.1]/mapped-loopback',
    'https://[::ffff:169.254.169.254]/mapped-imds',
    'https://[64:ff9b::169.254.169.254]/nat64-imds',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://user:pass@hooks.example.com/cred',
  ];

  for (const target of blockedUrls) {
    await assert.rejects(
      () => assertSafeOutboundWebhookUrl(target, { checkDns: false }),
      (err: unknown) => err instanceof CommerceMcpError && err.code === 'SSRF_BLOCKED',
      `expected SSRF_BLOCKED for ${target}`,
    );
  }

  // DNS rebinding to metadata / private IP is rejected
  await assert.rejects(
    () =>
      assertSafeOutboundWebhookUrl('https://rebind.example.com/hook', {
        resolveHostIps: async () => ['93.184.216.34', '169.254.169.254'],
      }),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'SSRF_BLOCKED',
  );

  // Host allowlist enforcement
  await assert.rejects(
    () =>
      assertSafeOutboundWebhookUrl('https://unlisted.example.org/hook', {
        allowedHosts: ['hooks.merchant.com', '*.trusted.example.com'],
        resolveHostIps: async () => ['93.184.216.34'],
      }),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'SSRF_BLOCKED',
  );

  const allowed = await assertSafeOutboundWebhookUrl('https://api.trusted.example.com/hook', {
    allowedHosts: ['*.trusted.example.com'],
    resolveHostIps: async () => ['93.184.216.34'],
  });
  assert.equal(allowed.hostname, 'api.trusted.example.com');

  // End-to-end through MCP server: zero upstream fetch calls when target is blocked by SSRF
  let upstreamFetchCount = 0;
  const token = 'ssrf-e2e-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    HTTP_WEBHOOK_SIGNING_SECRET: 'whsec_ssrf_test',
    HTTP_WEBHOOK_FEEDS_JSON: JSON.stringify({
      imds: 'https://169.254.169.254/latest/meta-data/',
      imds_v6: 'https://[fd00:ec2::254]/latest/meta-data/',
    }),
    HTTP_WEBHOOK_DESTINATIONS_JSON: JSON.stringify({
      local_http: 'http://127.0.0.1:4105/api/mcp',
      rfc1918: 'https://10.10.0.1/hook',
    }),
  });
  const started = await startCommerceMcpServer({
    ...cfg,
    fetchImpl: async () => {
      upstreamFetchCount += 1;
      return new Response('should never execute', { status: 200 });
    },
  });
  t.after(() => started.close());

  for (const [toolName, args] of [
    ['http_webhook_fetch_feed', { feed_id: 'imds' }],
    ['http_webhook_fetch_feed', { feed_id: 'imds_v6' }],
    ['http_webhook_post_signed', { destination_id: 'local_http', event_type: 'x', event_id: '1' }],
    ['http_webhook_post_signed', { destination_id: 'rfc1918', event_type: 'x', event_id: '2' }],
  ] as const) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `${toolName}-${JSON.stringify(args)}`,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    });
    assert.equal(res.json.result.isError, true);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'SSRF_BLOCKED');
  }
  assert.equal(upstreamFetchCount, 0, 'SSRF-blocked requests must never reach fetchImpl');
});

test('postgres_query_readonly fails closed on DDL/DML/multi-statement SQL and loads all new providers from AES-256-GCM vault', async (t) => {
  // Valid SELECT and WITH queries pass (including keywords inside string literals or comments)
  assert.equal(
    assertReadOnlySelectSql("SELECT id, updated_at FROM orders WHERE status = 'DROP TABLE' -- DELETE;"),
    "SELECT id, updated_at FROM orders WHERE status = 'DROP TABLE' -- DELETE;",
  );
  assert.equal(
    assertReadOnlySelectSql('WITH recent AS (SELECT id, updated_at FROM orders) SELECT * FROM recent;'),
    'WITH recent AS (SELECT id, updated_at FROM orders) SELECT * FROM recent',
  );

  // Forbidden DDL / DML / multi-statement / locking / dangerous PG functions fail closed BEFORE touching PG
  const forbiddenSql = [
    'INSERT INTO orders (id) VALUES (1)',
    'UPDATE orders SET status = \'paid\'',
    'DELETE FROM orders',
    'DROP TABLE orders',
    'ALTER TABLE orders ADD COLUMN x text',
    'CREATE TABLE evil (id int)',
    'TRUNCATE orders',
    'SELECT 1; DROP TABLE orders',
    'WITH d AS (DELETE FROM orders RETURNING id) SELECT * FROM d',
    'WITH i AS (INSERT INTO orders(id) VALUES (1) RETURNING id) SELECT * FROM i',
    'SELECT * INTO new_orders FROM orders',
    'SELECT * FROM orders FOR UPDATE',
    'SELECT pg_sleep(10)',
    'SELECT pg_read_file(\'/etc/passwd\')',
    'COPY orders TO PROGRAM \'id\'',
    'SELECT 1 /* unclosed comment',
    "SELECT 'unclosed string",
  ];
  for (const sql of forbiddenSql) {
    assert.throws(
      () => assertReadOnlySelectSql(sql),
      (err: unknown) => err instanceof CommerceMcpError && err.code === 'INVALID_ARGUMENTS',
      `expected INVALID_ARGUMENTS for SQL: ${sql}`,
    );
  }

  // AES-256-GCM vault seals & loads credentials for new providers cleanly
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'commerce-mcp-top25-vault-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const vaultPath = path.join(tmpDir, 'vault.enc.json');
  const masterKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const envelope = sealCredentials(
    {
      POSTMARK_SERVER_TOKEN: 'vault-pm-token',
      SEGMENT_WRITE_KEY: 'vault-seg-key',
      POSTGRES_READONLY_URL: 'postgres://readonly:secret@127.0.0.1:5432/demo',
    },
    masterKey,
  );
  writeFileSync(vaultPath, JSON.stringify(envelope), 'utf8');

  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: 'vault-test-bearer-token-0123456789',
    COMMERCE_MCP_CREDENTIALS_FILE: vaultPath,
    COMMERCE_MCP_MASTER_KEY: masterKey,
  });
  assert.equal(cfg.providers.postmark?.serverToken, 'vault-pm-token');
  assert.equal(cfg.providers.segment?.writeKey, 'vault-seg-key');
  assert.equal(cfg.providers.postgres?.connectionString, 'postgres://readonly:secret@127.0.0.1:5432/demo');

  // Unconfigured providers fail closed with PROVIDER_UNCONFIGURED (503) in live mode
  const started = await startCommerceMcpServer(cfg);
  t.after(() => started.close());
  const unconfigured = await mcpRpc(started.url, cfg.bearerToken, {
    jsonrpc: '2.0',
    id: 'unconfigured-jira',
    method: 'tools/call',
    params: { name: 'jira_search_issues', arguments: { project_key: 'OPS' } },
  });
  assert.equal(unconfigured.json.result.isError, true);
  const err = JSON.parse(unconfigured.json.result.content[0].text) as { code: string; status: number; provider: string };
  assert.equal(err.code, 'PROVIDER_UNCONFIGURED');
  assert.equal(err.status, 503);
  assert.equal(err.provider, 'jira');

  // Malicious SQL in view_name fails closed BEFORE connecting to Postgres
  const badView = await mcpRpc(started.url, cfg.bearerToken, {
    jsonrpc: '2.0',
    id: 'pg-sqli-view',
    method: 'tools/call',
    params: { name: 'postgres_query_readonly', arguments: { view_name: 'orders; DROP TABLE users' } },
  });
  assert.equal(badView.json.result.isError, true);
  assert.equal(JSON.parse(badView.json.result.content[0].text).code, 'INVALID_ARGUMENTS');
});

test('postgres_query_readonly live PostgreSQL 18 integration (runs when TEST_POSTGRES_READONLY_URL is set)', async (t) => {
  const pgUrl = process.env.TEST_POSTGRES_READONLY_URL?.trim();
  if (!pgUrl) {
    t.skip('Set TEST_POSTGRES_READONLY_URL to run live PostgreSQL 18 read-only verification');
    return;
  }

  const adminPool = new pg.Pool({ connectionString: pgUrl, max: 2, allowExitOnIdle: true });
  t.after(() => adminPool.end());

  await adminPool.query(`
    CREATE TABLE IF NOT EXISTS commerce_mcp_ro_test_items (
      id text PRIMARY KEY,
      updated_at timestamptz NOT NULL
    )
  `);
  await adminPool.query('TRUNCATE commerce_mcp_ro_test_items');
  await adminPool.query(`
    INSERT INTO commerce_mcp_ro_test_items (id, updated_at) VALUES
      ('ord_001', '2026-06-01T10:00:00Z'),
      ('ord_002', '2026-06-01T10:05:00Z'),
      ('ord_003', '2026-06-01T10:10:00Z')
  `);
  await adminPool.query(`
    CREATE OR REPLACE VIEW commerce_mcp_ro_test_view AS
    SELECT id, updated_at FROM commerce_mcp_ro_test_items
  `);

  const token = 'pg18-live-test-token-0123456789';
  const cfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    POSTGRES_READONLY_URL: pgUrl,
    POSTGRES_READONLY_VIEWS_JSON: JSON.stringify({
      recent_orders_cte: 'WITH recent AS (SELECT id, updated_at FROM commerce_mcp_ro_test_items) SELECT id, updated_at FROM recent',
      typed_ts_configured_view: 'SELECT id, updated_at FROM commerce_mcp_ro_typed_ts',
      evil_insert_view: "INSERT INTO commerce_mcp_ro_test_items (id, updated_at) VALUES ('ord_evil', now())",
      evil_drop_view: 'DROP TABLE commerce_mcp_ro_test_items',
      evil_multi_view: 'SELECT id, updated_at FROM commerce_mcp_ro_test_items; DROP TABLE commerce_mcp_ro_test_items',
    }),
  });
  const started = await startCommerceMcpServer(cfg);
  t.after(() => started.close());

  // 1. Direct view query with cursor pagination succeeds and satisfies outputSchema
  const page1 = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'pg-page-1',
    method: 'tools/call',
    params: { name: 'postgres_query_readonly', arguments: { view_name: 'commerce_mcp_ro_test_view', limit: 2 } },
  });
  assert.equal(page1.json.result.isError, false, JSON.stringify(page1.json.result));
  const out1 = page1.json.result.structuredContent as { rows: Array<{ id: string; updated_at: string }>; next_cursor?: string };
  assert.equal(matchesJsonSchema(out1, top25ByName.get('postgres_query_readonly')!.outputSchema as JsonSchema), true);
  assert.deepEqual(out1.rows.map(r => r.id), ['ord_001', 'ord_002']);
  assert.equal(out1.next_cursor, 'ord_002');

  const page2 = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'pg-page-2',
    method: 'tools/call',
    params: {
      name: 'postgres_query_readonly',
      arguments: { view_name: 'commerce_mcp_ro_test_view', cursor: out1.next_cursor, limit: 2 },
    },
  });
  assert.equal(page2.json.result.isError, false);
  assert.deepEqual(
    (page2.json.result.structuredContent as { rows: Array<{ id: string }> }).rows.map(r => r.id),
    ['ord_003'],
  );
  assert.equal((page2.json.result.structuredContent as { next_cursor?: string }).next_cursor, undefined);

  // 2. Named WITH...SELECT CTE view works cleanly
  const cteRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'pg-cte',
    method: 'tools/call',
    params: { name: 'postgres_query_readonly', arguments: { view_name: 'recent_orders_cte', limit: 10 } },
  });
  assert.equal(cteRes.json.result.isError, false, JSON.stringify(cteRes.json.result));
  assert.equal((cteRes.json.result.structuredContent as { rows: unknown[] }).rows.length, 3);

  // 3. INSERT / DROP / multi-statement views fail closed BEFORE touching Postgres
  for (const badViewName of ['evil_insert_view', 'evil_drop_view', 'evil_multi_view', 'commerce_mcp_ro_test_items; DROP TABLE commerce_mcp_ro_test_items']) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `pg-bad-${badViewName}`,
      method: 'tools/call',
      params: { name: 'postgres_query_readonly', arguments: { view_name: badViewName } },
    });
    assert.equal(res.json.result.isError, true, badViewName);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'INVALID_ARGUMENTS', badViewName);
  }

  // 4. Verify live PG18 transaction is genuinely READ ONLY (transaction_read_only = 'on')
  const roCheck = await executeReadOnlySql(
    adminPool,
    "SELECT current_setting('transaction_read_only') AS ro, count(*)::int AS cnt FROM commerce_mcp_ro_test_items",
    [],
    { signal: new AbortController().signal, timeoutMs: 5_000, maxResponseBytes: 65_536 },
  );
  assert.deepEqual(roCheck, [{ ro: 'on', cnt: 3 }]);

  // 5. Defense-in-depth: even a PL/pgSQL function attempting an INSERT inside a SELECT is rejected by PG18 READ ONLY txn (SQLSTATE 25006)
  await adminPool.query(`
    CREATE OR REPLACE FUNCTION commerce_mcp_ro_test_sneaky_write()
    RETURNS text LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO commerce_mcp_ro_test_items (id, updated_at) VALUES ('ord_sneaky', now());
      RETURN 'ord_sneaky';
    END;
    $$
  `);
  await assert.rejects(
    () =>
      executeReadOnlySql(
        adminPool,
        'SELECT commerce_mcp_ro_test_sneaky_write() AS id',
        [],
        { signal: new AbortController().signal, timeoutMs: 5_000, maxResponseBytes: 65_536 },
      ),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'INVALID_ARGUMENTS',
  );
  const countAfter = await adminPool.query('SELECT count(*)::int AS cnt FROM commerce_mcp_ro_test_items');
  assert.equal(countAfter.rows[0].cnt, 3, 'READ ONLY transaction must leave zero inserted rows');

  // 6. P2-09: Long 129+ char IDs sharing a 140-char prefix paginate cleanly across pages without repeating page 1
  const longPrefix = `long_${'a'.repeat(135)}_`;
  const longIds = [`${longPrefix}001`, `${longPrefix}002`, `${longPrefix}003`, `${longPrefix}004`, `${longPrefix}005`];
  assert.ok(longIds[0]!.length > 140);
  await adminPool.query('TRUNCATE commerce_mcp_ro_test_items');
  for (let i = 0; i < longIds.length; i += 1) {
    await adminPool.query(
      'INSERT INTO commerce_mcp_ro_test_items (id, updated_at) VALUES ($1, $2)',
      [longIds[i], `2026-06-02T10:0${i}:00Z`],
    );
  }
  const collectedLongIds: string[] = [];
  let pgCursor: string | undefined;
  let pgPages = 0;
  do {
    pgPages += 1;
    assert.ok(pgPages <= 5, 'long-ID pagination must not loop infinitely');
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `pg-long-${pgPages}`,
      method: 'tools/call',
      params: {
        name: 'postgres_query_readonly',
        arguments: { view_name: 'commerce_mcp_ro_test_view', limit: 2, ...(pgCursor ? { cursor: pgCursor } : {}) },
      },
    });
    assert.equal(res.json.result.isError, false, JSON.stringify(res.json.result));
    const pageOut = res.json.result.structuredContent as { rows: Array<{ id: string }>; next_cursor?: string };
    assert.equal(matchesJsonSchema(pageOut, top25ByName.get('postgres_query_readonly')!.outputSchema as JsonSchema), true);
    collectedLongIds.push(...pageOut.rows.map(r => r.id));
    pgCursor = pageOut.next_cursor;
  } while (pgCursor !== undefined);
  assert.equal(pgPages, 3);
  assert.deepEqual(collectedLongIds, longIds);

  // 7. V20-P2-06: Typed Postgres ID columns (timestamptz, uuid, bigint) paginate to exhaustion losslessly via id::text
  await adminPool.query(`
    CREATE TABLE IF NOT EXISTS commerce_mcp_ro_typed_ts (
      id timestamptz PRIMARY KEY,
      updated_at timestamptz NOT NULL
    );
    TRUNCATE commerce_mcp_ro_typed_ts;
    INSERT INTO commerce_mcp_ro_typed_ts (id, updated_at) VALUES
      ('2027-01-02T00:00:00Z', '2027-01-02T00:00:00Z'),
      ('2027-01-02T01:00:00Z', '2027-01-02T01:00:00Z'),
      ('2027-01-02T02:00:00Z', '2027-01-02T02:00:00Z'),
      ('2027-01-02T03:00:00Z', '2027-01-02T03:00:00Z'),
      ('2027-01-02T04:00:00Z', '2027-01-02T04:00:00Z');
    CREATE OR REPLACE VIEW commerce_mcp_ro_typed_ts_view AS
    SELECT id, updated_at FROM commerce_mcp_ro_typed_ts;

    CREATE TABLE IF NOT EXISTS commerce_mcp_ro_typed_uuid (
      id uuid PRIMARY KEY,
      updated_at timestamptz NOT NULL
    );
    TRUNCATE commerce_mcp_ro_typed_uuid;
    INSERT INTO commerce_mcp_ro_typed_uuid (id, updated_at) VALUES
      ('00000000-0000-4000-8000-000000000001', '2027-01-02T00:00:00Z'),
      ('00000000-0000-4000-8000-000000000002', '2027-01-02T01:00:00Z'),
      ('00000000-0000-4000-8000-000000000003', '2027-01-02T02:00:00Z'),
      ('00000000-0000-4000-8000-000000000004', '2027-01-02T03:00:00Z'),
      ('00000000-0000-4000-8000-000000000005', '2027-01-02T04:00:00Z');
    CREATE OR REPLACE VIEW commerce_mcp_ro_typed_uuid_view AS
    SELECT id, updated_at FROM commerce_mcp_ro_typed_uuid;

    CREATE TABLE IF NOT EXISTS commerce_mcp_ro_typed_bigint (
      id bigint PRIMARY KEY,
      updated_at timestamptz NOT NULL
    );
    TRUNCATE commerce_mcp_ro_typed_bigint;
    INSERT INTO commerce_mcp_ro_typed_bigint (id, updated_at) VALUES
      (9007199254740993, '2027-01-02T00:00:00Z'),
      (9007199254740994, '2027-01-02T01:00:00Z'),
      (9007199254740995, '2027-01-02T02:00:00Z'),
      (9007199254740996, '2027-01-02T03:00:00Z'),
      (9007199254740997, '2027-01-02T04:00:00Z');
    CREATE OR REPLACE VIEW commerce_mcp_ro_typed_bigint_view AS
    SELECT id, updated_at FROM commerce_mcp_ro_typed_bigint;
  `);

  const expectedTs = (await adminPool.query('SELECT id::text AS id FROM commerce_mcp_ro_typed_ts ORDER BY id::text ASC')).rows.map(
    (r: { id: string }) => r.id,
  );
  const expectedUuid = (await adminPool.query('SELECT id::text AS id FROM commerce_mcp_ro_typed_uuid ORDER BY id::text ASC')).rows.map(
    (r: { id: string }) => r.id,
  );
  const expectedBigint = (await adminPool.query('SELECT id::text AS id FROM commerce_mcp_ro_typed_bigint ORDER BY id::text ASC')).rows.map(
    (r: { id: string }) => r.id,
  );

  for (const [viewName, expectedIds] of [
    ['commerce_mcp_ro_typed_ts_view', expectedTs],
    ['typed_ts_configured_view', expectedTs],
    ['commerce_mcp_ro_typed_uuid_view', expectedUuid],
    ['commerce_mcp_ro_typed_bigint_view', expectedBigint],
  ] as const) {
    const collectedTyped: string[] = [];
    let typedCursor: string | undefined;
    let typedPages = 0;
    do {
      typedPages += 1;
      assert.ok(typedPages <= 5, `${viewName}: typed ID pagination must not loop infinitely`);
      const res = await mcpRpc(started.url, token, {
        jsonrpc: '2.0',
        id: `pg-typed-${viewName}-${typedPages}`,
        method: 'tools/call',
        params: {
          name: 'postgres_query_readonly',
          arguments: { view_name: viewName, limit: 2, ...(typedCursor ? { cursor: typedCursor } : {}) },
        },
      });
      assert.equal(res.json.result.isError, false, `${viewName}: ${JSON.stringify(res.json.result)}`);
      const pageOut = res.json.result.structuredContent as { rows: Array<Record<string, unknown>>; next_cursor?: string };
      assert.equal(matchesJsonSchema(pageOut, top25ByName.get('postgres_query_readonly')!.outputSchema as JsonSchema), true, viewName);
      for (const row of pageOut.rows) {
        assert.equal('__archway_cursor_id' in row, false, `${viewName} must strip __archway_cursor_id`);
      }
      collectedTyped.push(...pageOut.rows.map(r => String(r.id)));
      typedCursor = pageOut.next_cursor;
    } while (typedCursor !== undefined);
    assert.equal(typedPages, 3, viewName);
    assert.deepEqual(collectedTyped, expectedIds, viewName);
  }
});

// =============================================================================
// Part 3: Astra v19 Regression Coverage (P1-07..P1-12, P2-09..P2-12)
// =============================================================================

test('P1-07: attentive_get_subscriber queries /v1/subscriptions and strictly parses TEXT+MARKETING eligibility', async (t) => {
  const responses: Record<string, { readonly status?: number; readonly body: unknown }> = {
    'phone:+15550001111': {
      body: {
        subscriptionEligibilities: [
          { subscription: { type: 'marketing', channel: 'text' }, eligibility: { isEligible: true } },
        ],
      },
    },
    'email:email-only@shop.test': {
      body: {
        subscriptionEligibilities: [
          { subscription: { type: 'MARKETING', channel: 'EMAIL' }, eligibility: { isEligible: true } },
          { subscription: { type: 'MARKETING', channel: 'TEXT' }, eligibility: { isEligible: false } },
        ],
      },
    },
    'email:email-no-text@shop.test': {
      body: {
        subscriptionEligibilities: [
          { subscription: { type: 'MARKETING', channel: 'EMAIL' }, eligibility: { isEligible: true } },
        ],
      },
    },
    'phone:+15550002222': {
      body: { subscriptionEligibility: { sms: { isSubscribed: true } } },
    },
    'phone:+15550003333': {
      body: {
        subscriptionEligibilities: [
          { subscription: { type: 'MARKETING', channel: 'TEXT' }, eligibility: {} },
        ],
      },
    },
    'phone:+15550004444': {
      body: {
        subscriptionEligibilities: [
          { subscription: { type: 'MARKETING', channel: 'TEXT' }, eligibility: { isEligible: true } },
          { subscription: { type: 'MARKETING', channel: 'TEXT' }, eligibility: { isEligible: false } },
        ],
      },
    },
  };

  const stub = await startStubHttpServer(req => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    assert.equal(req.method, 'GET');
    assert.equal(parsed.pathname, '/v1/subscriptions');
    const phone = parsed.searchParams.get('phone');
    const email = parsed.searchParams.get('email');
    const key = phone ? `phone:${phone}` : email ? `email:${email}` : '';
    const match = responses[key];
    if (!match) throw new Error(`Unexpected Attentive lookup: ${req.url}`);
    return match;
  });
  t.after(() => stub.close());

  const token = 'p107-attentive-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    ATTENTIVE_API_KEY: 'att_p107_key',
    ATTENTIVE_API_BASE_URL: stub.url,
  }));
  t.after(() => started.close());

  // (a) TEXT + MARKETING eligible -> opted_in: true
  const eligible = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'att-eligible',
    method: 'tools/call',
    params: { name: 'attentive_get_subscriber', arguments: { subscriber_id: '+15550001111' } },
  });
  assert.equal(eligible.json.result.isError, false);
  assert.deepEqual(eligible.json.result.structuredContent, { subscriber_id: '+15550001111', opted_in: true });

  // (b) EMAIL eligible + TEXT ineligible -> opted_in: false (never treat email opt-in as SMS opt-in)
  for (const subscriberId of ['email-only@shop.test', 'email-no-text@shop.test']) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `att-${subscriberId}`,
      method: 'tools/call',
      params: { name: 'attentive_get_subscriber', arguments: { subscriber_id: subscriberId } },
    });
    assert.equal(res.json.result.isError, false, subscriberId);
    assert.deepEqual(res.json.result.structuredContent, { subscriber_id: subscriberId, opted_in: false });
  }

  // (c) Indeterminate / malformed / conflicting responses -> explicit UPSTREAM_ERROR
  for (const subscriberId of ['+15550002222', '+15550003333', '+15550004444']) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `att-err-${subscriberId}`,
      method: 'tools/call',
      params: { name: 'attentive_get_subscriber', arguments: { subscriber_id: subscriberId } },
    });
    assert.equal(res.json.result.isError, true, subscriberId);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'UPSTREAM_ERROR', subscriberId);
  }

  // (d) Non-email / non-phone identifier rejected before upstream call
  const reqCountBeforeInvalid = stub.requests.length;
  const invalidIdRes = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'att-invalid-id',
    method: 'tools/call',
    params: { name: 'attentive_get_subscriber', arguments: { subscriber_id: 'ext_sub_123' } },
  });
  assert.equal(invalidIdRes.json.result.isError, true);
  assert.equal(JSON.parse(invalidIdRes.json.result.content[0].text).code, 'INVALID_ARGUMENTS');
  assert.equal(stub.requests.length, reqCountBeforeInvalid);
});

test('P1-08: Linear and Shopify GraphQL documents declare exact schema-compatible variable types', async (t) => {
  const capturedQueries: Array<{ readonly provider: string; readonly query: string }> = [];
  const stub = await startStubHttpServer(req => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const body = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    if (parsed.pathname === '/linear/graphql') {
      capturedQueries.push({ provider: 'linear', query: body.query });
      if (body.query.includes('ListTriageIssues')) {
        return { body: { data: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } };
      }
      return {
        body: {
          data: {
            issueCreate: {
              success: true,
              issue: { id: 'iss_1', identifier: 'ENG-1', url: 'https://linear.app/a/issue/ENG-1' },
            },
          },
        },
      };
    }
    if (parsed.pathname === '/shopify/admin/api/2026-10/graphql.json') {
      capturedQueries.push({ provider: 'shopify', query: body.query });
      return {
        body: {
          data: {
            fulfillmentOrderReleaseHold: {
              fulfillmentOrder: { id: 'gid://shopify/FulfillmentOrder/1', status: 'OPEN' },
              userErrors: [],
            },
          },
        },
      };
    }
    throw new Error(`Unexpected URL: ${req.url}`);
  });
  t.after(() => stub.close());

  const token = 'p108-graphql-types-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    LINEAR_API_KEY: 'lin_p108',
    LINEAR_API_BASE_URL: `${stub.url}/linear/graphql`,
    SHOPIFY_SHOP_DOMAIN: 'p108.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_p108',
    SHOPIFY_API_BASE_URL: `${stub.url}/shopify`,
  }));
  t.after(() => started.close());

  await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'lin-triage',
    method: 'tools/call',
    params: { name: 'linear_list_triage_issues', arguments: { team_id: 'team_uuid_1', limit: 5 } },
  });
  await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'lin-create',
    method: 'tools/call',
    params: { name: 'linear_create_issue', arguments: { team_id: 'team_uuid_1', title: 'Check types' } },
  });
  await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'shop-release',
    method: 'tools/call',
    params: { name: 'shopify_release_fulfillment_order_hold', arguments: { fulfillment_order_id: '1', hold_id: '9' } },
  });

  const triageDoc = capturedQueries.find(q => q.provider === 'linear' && q.query.includes('ListTriageIssues'))?.query ?? '';
  assert.match(triageDoc, /query\s+ListTriageIssues\s*\(\s*\$teamId:\s*ID!\s*,\s*\$first:\s*Int!\s*,\s*\$after:\s*String\s*\)/);
  assert.equal(triageDoc.includes('$teamId: String!'), false);

  const createDoc = capturedQueries.find(q => q.provider === 'linear' && q.query.includes('IssueCreate'))?.query ?? '';
  assert.match(createDoc, /mutation\s+IssueCreate\s*\(\s*\$input:\s*IssueCreateInput!\s*\)/);

  const releaseDoc = capturedQueries.find(q => q.provider === 'shopify')?.query ?? '';
  assert.match(releaseDoc, /mutation\s+FulfillmentOrderReleaseHold\s*\(\s*\$id:\s*ID!\s*,\s*\$holdIds:\s*\[ID!\]\s*\)/);
});

test('P1-09: Salesforce contacts & opportunities keyset pagination exhausts all pages losslessly with filters and rejects unsafe cursors', async (t) => {
  const allContacts = [
    { Id: '003000000000001AAA', AccountId: '001000000000001AAA', Email: 'c1@acme.test', Name: 'Alice 1' },
    { Id: '003000000000002AAA', AccountId: '001000000000001AAA', Email: 'c2@acme.test', Name: 'Alice 2' },
    { Id: '003000000000003AAA', AccountId: '001000000000009AAA', Email: 'other@other.test', Name: 'Other Account' },
    { Id: '003000000000004AAA', AccountId: '001000000000001AAA', Email: 'c3@acme.test', Name: 'Alice 3' },
    { Id: '003000000000005AAA', AccountId: '001000000000001AAA', Email: 'c4@acme.test', Name: 'Alice 4' },
    { Id: '003000000000006AAA', AccountId: '001000000000001AAA', Email: 'c5@acme.test', Name: 'Alice 5' },
  ];
  const allOpportunities = [
    { Id: '006000000000001AAA', AccountId: '001000000000001AAA', Name: 'Deal 1', StageName: 'Negotiation', IsClosed: false, Amount: 100 },
    { Id: '006000000000002AAA', AccountId: '001000000000001AAA', Name: 'Deal 2', StageName: 'Negotiation', IsClosed: false, Amount: 200 },
    { Id: '006000000000003AAA', AccountId: '001000000000001AAA', Name: 'Closed Deal', StageName: 'Closed Won', IsClosed: true, Amount: 999 },
    { Id: '006000000000004AAA', AccountId: '001000000000001AAA', Name: 'Deal 3', StageName: 'Negotiation', IsClosed: false, Amount: 300 },
    { Id: '006000000000005AAA', AccountId: '001000000000001AAA', Name: 'Deal 4', StageName: 'Negotiation', IsClosed: false, Amount: 400 },
    { Id: '006000000000006AAA', AccountId: '001000000000001AAA', Name: 'Deal 5', StageName: 'Negotiation', IsClosed: false, Amount: 500 },
  ];

  // Realistic SOQL mock honoring WHERE filters, Id > cursor, ORDER BY Id ASC, and LIMIT N (with done: true!)
  const sfStub = await startStubHttpServer(req => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    assert.equal(parsed.pathname, '/services/data/v61.0/query', 'keyset pagination must always query /query, never locator paths');
    const q = parsed.searchParams.get('q') ?? '';
    const limitMatch = /\bORDER BY Id ASC LIMIT (\d+)$/.exec(q);
    assert.ok(limitMatch, `expected ORDER BY Id ASC LIMIT N in SOQL: ${q}`);
    const soqlLimit = Number(limitMatch[1]);
    const idGtMatch = /\bId > '([A-Za-z0-9]{15,18})'/.exec(q);
    const idGt = idGtMatch?.[1];
    const accMatch = /\bAccountId = '([^']+)'/.exec(q);

    if (q.includes('FROM Contact')) {
      let rows = [...allContacts];
      if (accMatch) rows = rows.filter(r => r.AccountId === accMatch[1]);
      if (idGt) rows = rows.filter(r => r.Id > idGt);
      rows.sort((a, b) => (a.Id < b.Id ? -1 : a.Id > b.Id ? 1 : 0));
      return { body: { done: true, records: rows.slice(0, soqlLimit) } };
    }
    if (q.includes('FROM Opportunity')) {
      let rows = [...allOpportunities];
      if (accMatch) rows = rows.filter(r => r.AccountId === accMatch[1]);
      const stageMatch = /\bStageName = '([^']+)'/.exec(q);
      if (stageMatch) rows = rows.filter(r => r.StageName === stageMatch[1]);
      const closedMatch = /\bIsClosed = (true|false)/.exec(q);
      if (closedMatch) rows = rows.filter(r => r.IsClosed === (closedMatch[1] === 'true'));
      if (idGt) rows = rows.filter(r => r.Id > idGt);
      rows.sort((a, b) => (a.Id < b.Id ? -1 : a.Id > b.Id ? 1 : 0));
      return { body: { done: true, records: rows.slice(0, soqlLimit) } };
    }
    throw new Error(`Unexpected SOQL: ${q}`);
  });
  t.after(() => sfStub.close());

  const token = 'p109-salesforce-keyset-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SALESFORCE_INSTANCE_URL: sfStub.url,
    SALESFORCE_ACCESS_TOKEN: 'sf_p109_token',
  }));
  t.after(() => started.close());

  // 1. Contacts: 5 matching records, limit 2 -> 3 pages (2 + 2 + 1), 0 duplicates, 0 drops
  const contactIds: string[] = [];
  let contactCursor: string | undefined;
  let contactPages = 0;
  do {
    contactPages += 1;
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `sf-c-${contactPages}`,
      method: 'tools/call',
      params: {
        name: 'salesforce_search_contacts',
        arguments: {
          account_id: '001000000000001AAA',
          limit: 2,
          ...(contactCursor ? { cursor: contactCursor } : {}),
        },
      },
    });
    assert.equal(res.json.result.isError, false, JSON.stringify(res.json.result));
    const out = res.json.result.structuredContent as { contacts: Array<{ contact_id: string }>; next_cursor?: string };
    assert.equal(matchesJsonSchema(out, top25ByName.get('salesforce_search_contacts')!.outputSchema as JsonSchema), true);
    contactIds.push(...out.contacts.map(c => c.contact_id));
    contactCursor = out.next_cursor;
  } while (contactCursor !== undefined);
  assert.equal(contactPages, 3);
  assert.deepEqual(contactIds, [
    '003000000000001AAA',
    '003000000000002AAA',
    '003000000000004AAA',
    '003000000000005AAA',
    '003000000000006AAA',
  ]);

  // 2. Opportunities: 5 matching records, limit 2 -> 3 pages (2 + 2 + 1), 0 duplicates, 0 drops
  const oppIds: string[] = [];
  let oppCursor: string | undefined;
  let oppPages = 0;
  do {
    oppPages += 1;
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `sf-o-${oppPages}`,
      method: 'tools/call',
      params: {
        name: 'salesforce_list_opportunities',
        arguments: {
          account_id: '001000000000001AAA',
          stage_name: 'Negotiation',
          is_closed: false,
          limit: 2,
          ...(oppCursor ? { cursor: oppCursor } : {}),
        },
      },
    });
    assert.equal(res.json.result.isError, false, JSON.stringify(res.json.result));
    const out = res.json.result.structuredContent as { opportunities: Array<{ opportunity_id: string }>; next_cursor?: string };
    assert.equal(matchesJsonSchema(out, top25ByName.get('salesforce_list_opportunities')!.outputSchema as JsonSchema), true);
    oppIds.push(...out.opportunities.map(o => o.opportunity_id));
    oppCursor = out.next_cursor;
  } while (oppCursor !== undefined);
  assert.equal(oppPages, 3);
  assert.deepEqual(oppIds, [
    '006000000000001AAA',
    '006000000000002AAA',
    '006000000000004AAA',
    '006000000000005AAA',
    '006000000000006AAA',
  ]);

  // 3. Invalid / injection cursor rejected BEFORE hitting Salesforce
  const reqCountBefore = sfStub.requests.length;
  for (const badCursor of ["003000000000001AAA' OR 1=1", '01gxx0000000001-200', 'short']) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `sf-bad-${badCursor}`,
      method: 'tools/call',
      params: { name: 'salesforce_search_contacts', arguments: { cursor: badCursor } },
    });
    assert.equal(res.json.result.isError, true, badCursor);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'INVALID_ARGUMENTS', badCursor);
  }
  assert.equal(sfStub.requests.length, reqCountBefore);
});

test('P1-10: http_webhook_fetch_feed rejects oversized (>100) and malformed feed pages instead of silently discarding records', async (t) => {
  const feedStub = await startStubHttpServer(req => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (parsed.pathname === '/feeds/exact100') {
      return {
        body: {
          items: Array.from({ length: 100 }, (_, i) => ({ id: `item_${i + 1}`, summary: `Item ${i + 1}` })),
          next_cursor: 'page_2',
        },
      };
    }
    if (parsed.pathname === '/feeds/over101') {
      return {
        body: {
          items: Array.from({ length: 101 }, (_, i) => ({ id: `item_${i + 1}`, summary: `Item ${i + 1}` })),
          next_cursor: 'page_2',
        },
      };
    }
    if (parsed.pathname === '/feeds/malformed-item') {
      return {
        body: {
          items: [{ id: 'item_1' }, 'not-an-object', { summary: 'missing id' }],
          next_cursor: 'page_2',
        },
      };
    }
    throw new Error(`Unexpected feed path: ${req.url}`);
  });
  t.after(() => feedStub.close());

  const token = 'p110-http-feed-token-0123456789';
  const baseCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    HTTP_WEBHOOK_FEEDS_JSON: JSON.stringify({
      exact100: `${feedStub.url}/feeds/exact100`,
      over101: `${feedStub.url}/feeds/over101`,
      malformed: `${feedStub.url}/feeds/malformed-item`,
    }),
  });
  const started = await startCommerceMcpServer({
    ...baseCfg,
    providers: {
      ...baseCfg.providers,
      http_webhook: { ...baseCfg.providers.http_webhook!, allowLoopbackForTest: true },
    },
  });
  t.after(() => started.close());

  // 100 items succeeds cleanly
  const ok100 = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'feed-100',
    method: 'tools/call',
    params: { name: 'http_webhook_fetch_feed', arguments: { feed_id: 'exact100' } },
  });
  assert.equal(ok100.json.result.isError, false, JSON.stringify(ok100.json.result));
  assert.equal((ok100.json.result.structuredContent.items as unknown[]).length, 100);
  assert.equal(
    matchesJsonSchema(ok100.json.result.structuredContent, top25ByName.get('http_webhook_fetch_feed')!.outputSchema as JsonSchema),
    true,
  );

  // 101 items MUST reject with RESPONSE_TOO_LARGE instead of silently slicing to 100 and dropping item #101
  const over101 = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'feed-101',
    method: 'tools/call',
    params: { name: 'http_webhook_fetch_feed', arguments: { feed_id: 'over101' } },
  });
  assert.equal(over101.json.result.isError, true);
  assert.equal(JSON.parse(over101.json.result.content[0].text).code, 'RESPONSE_TOO_LARGE');

  // Malformed non-object item MUST reject with UPSTREAM_ERROR instead of silently dropping and advancing next_cursor
  const malformed = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'feed-malformed',
    method: 'tools/call',
    params: { name: 'http_webhook_fetch_feed', arguments: { feed_id: 'malformed' } },
  });
  assert.equal(malformed.json.result.isError, true);
  assert.equal(JSON.parse(malformed.json.result.content[0].text).code, 'UPSTREAM_ERROR');
});

test('P1-11: live discovery and /health enforce per-tool readiness (feed-only, dest-without-secret, signing-only, Intercom read-only)', async (t) => {
  const token = 'p111-readiness-token-0123456789';
  const stub = await startStubHttpServer(req => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (parsed.pathname === '/feed') {
      return { body: { items: [{ id: 'f1', summary: 'ok' }] } };
    }
    if (parsed.pathname === '/dest') {
      return { status: 202, body: { ok: true } };
    }
    if (parsed.pathname === '/intercom/conversations/conv_ro') {
      return { body: { id: 'conv_ro', state: 'open' } };
    }
    throw new Error(`Unexpected upstream call: ${req.method} ${req.url}`);
  });
  t.after(() => stub.close());

  // 1. Feed-only http_webhook: advertises ONLY http_webhook_fetch_feed
  const feedOnlyBase = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    HTTP_WEBHOOK_FEEDS_JSON: JSON.stringify({ orders: `${stub.url}/feed` }),
  });
  const feedOnly = await startCommerceMcpServer({
    ...feedOnlyBase,
    providers: {
      ...feedOnlyBase.providers,
      http_webhook: { ...feedOnlyBase.providers.http_webhook!, allowLoopbackForTest: true },
    },
  });
  t.after(() => feedOnly.close());

  const feedOnlyHealth = await (await fetch(`${feedOnly.url}/health`)).json() as Record<string, unknown>;
  assert.equal(feedOnlyHealth.availableToolCount, 1);
  assert.deepEqual(feedOnlyHealth.configuredProviders, ['http_webhook']);
  const feedOnlyList = await mcpRpc(feedOnly.url, token, { jsonrpc: '2.0', id: 'l1', method: 'tools/list' });
  assert.deepEqual(
    (feedOnlyList.json.result.tools as Array<{ name: string }>).map(x => x.name),
    ['http_webhook_fetch_feed'],
  );
  const feedOk = await mcpRpc(feedOnly.url, token, {
    jsonrpc: '2.0',
    id: 'c-feed',
    method: 'tools/call',
    params: { name: 'http_webhook_fetch_feed', arguments: { feed_id: 'orders' } },
  });
  assert.equal(feedOk.json.result.isError, false);
  const postUnready = await mcpRpc(feedOnly.url, token, {
    jsonrpc: '2.0',
    id: 'c-post-unready',
    method: 'tools/call',
    params: { name: 'http_webhook_post_signed', arguments: { destination_id: 'x', event_type: 'e', event_id: '1' } },
  });
  assert.equal(postUnready.json.result.isError, true);
  assert.equal(JSON.parse(postUnready.json.result.content[0].text).code, 'PROVIDER_UNCONFIGURED');

  // 2. Destination-without-secret: 0 advertised tools, http_webhook unconfigured
  const destNoSecret = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    HTTP_WEBHOOK_DESTINATIONS_JSON: JSON.stringify({ hook: `${stub.url}/dest` }),
  }));
  t.after(() => destNoSecret.close());
  const destNoSecretHealth = await (await fetch(`${destNoSecret.url}/health`)).json() as Record<string, unknown>;
  assert.equal(destNoSecretHealth.availableToolCount, 0);
  assert.deepEqual(destNoSecretHealth.configuredProviders, []);
  assert.ok((destNoSecretHealth.unconfiguredProviders as string[]).includes('http_webhook'));

  // 3. Signing-secret-only (both via env AND via programmatic config): 0 advertised tools
  const signingOnlyEnv = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    HTTP_WEBHOOK_SIGNING_SECRET: 'whsec_only',
  });
  assert.equal(buildCommerceToolRegistry(signingOnlyEnv).availableToolCount, 0);
  const signingOnlyProgrammatic = buildCommerceToolRegistry({
    ...signingOnlyEnv,
    providers: { http_webhook: { signingSecret: 'whsec_only' } },
  });
  assert.equal(signingOnlyProgrammatic.availableToolCount, 0);
  assert.deepEqual(signingOnlyProgrammatic.configuredProviders, []);
  assert.equal(isToolConfigured('http_webhook_fetch_feed', { ...signingOnlyEnv, providers: { http_webhook: { signingSecret: 'whsec_only' } } }), false);
  assert.equal(isToolConfigured('http_webhook_post_signed', { ...signingOnlyEnv, providers: { http_webhook: { signingSecret: 'whsec_only' } } }), false);

  // 4. Intercom read-only (no INTERCOM_ADMIN_ID): advertises ONLY intercom_get_conversation, rejects intercom_reply_conversation
  const intercomRo = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    INTERCOM_ACCESS_TOKEN: 'ic_ro_tok',
    INTERCOM_API_BASE_URL: `${stub.url}/intercom`,
  }));
  t.after(() => intercomRo.close());

  const icHealth = await (await fetch(`${intercomRo.url}/health`)).json() as Record<string, unknown>;
  assert.equal(icHealth.availableToolCount, 1);
  assert.deepEqual(icHealth.configuredProviders, ['intercom']);
  const icList = await mcpRpc(intercomRo.url, token, { jsonrpc: '2.0', id: 'ic-list', method: 'tools/list' });
  assert.deepEqual(
    (icList.json.result.tools as Array<{ name: string }>).map(x => x.name),
    ['intercom_get_conversation'],
  );
  const icGetOk = await mcpRpc(intercomRo.url, token, {
    jsonrpc: '2.0',
    id: 'ic-get',
    method: 'tools/call',
    params: { name: 'intercom_get_conversation', arguments: { conversation_id: 'conv_ro' } },
  });
  assert.equal(icGetOk.json.result.isError, false);
  assert.deepEqual(icGetOk.json.result.structuredContent, { conversation_id: 'conv_ro', state: 'open' });

  const reqBeforeIcReply = stub.requests.length;
  const icReplyDenied = await mcpRpc(intercomRo.url, token, {
    jsonrpc: '2.0',
    id: 'ic-reply-denied',
    method: 'tools/call',
    params: { name: 'intercom_reply_conversation', arguments: { conversation_id: 'conv_ro', body: 'hi' } },
  });
  assert.equal(icReplyDenied.json.result.isError, true);
  assert.equal(JSON.parse(icReplyDenied.json.result.content[0].text).code, 'PROVIDER_UNCONFIGURED');
  assert.equal(stub.requests.length, reqBeforeIcReply, 'unready intercom_reply_conversation must not hit upstream');
});

test('P1-12: Shopify never retries ambiguous mutation failures (mixed errors, error with path, non-empty data, or executed cost)', async (t) => {
  const cases: ReadonlyArray<{ readonly name: string; readonly body: Record<string, unknown> }> = [
    {
      name: 'mixed-throttled-and-resolver-error',
      body: {
        errors: [
          { message: 'Throttled', extensions: { code: 'THROTTLED' } },
          { message: 'Order cannot be modified' },
        ],
      },
    },
    {
      name: 'throttled-with-execution-path',
      body: {
        errors: [
          { message: 'Throttled', path: ['tagsAdd'], extensions: { code: 'THROTTLED' } },
        ],
      },
    },
    {
      name: 'throttled-with-resolved-mutation-key',
      body: {
        data: { tagsAdd: null },
        errors: [
          { message: 'Throttled', extensions: { code: 'THROTTLED' } },
        ],
      },
    },
    {
      name: 'throttled-with-nonzero-actual-cost',
      body: {
        data: null,
        errors: [
          { message: 'Throttled', extensions: { code: 'THROTTLED' } },
        ],
        extensions: {
          cost: {
            requestedQueryCost: 20,
            actualQueryCost: 10,
            throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 0, restoreRate: 100 },
          },
        },
      },
    },
  ];

  const token = 'p112-shopify-mutation-retry-token-0123456789';
  for (const testCase of cases) {
    let fetchCalls = 0;
    const stub = await startStubHttpServer(() => {
      fetchCalls += 1;
      return { status: 200, body: testCase.body };
    });
    t.after(() => stub.close());

    const baseCfg = loadCommerceMcpConfigFromEnv({
      HOST: '127.0.0.1',
      PORT: '0',
      COMMERCE_MCP_TOKEN: token,
      SHOPIFY_SHOP_DOMAIN: `${testCase.name}.myshopify.com`,
      SHOPIFY_ACCESS_TOKEN: 'shpat_p112',
      SHOPIFY_API_BASE_URL: stub.url,
    });
    const started = await startCommerceMcpServer({
      ...baseCfg,
      providers: {
        ...baseCfg.providers,
        shopify: { ...baseCfg.providers.shopify!, sleepMs: async () => {} },
      },
    });
    t.after(() => started.close());

    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: testCase.name,
      method: 'tools/call',
      params: { name: 'shopify_add_order_tag', arguments: { order_id: '5001', tag: 'vip' } },
    });
    assert.equal(res.json.result.isError, true, testCase.name);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'UPSTREAM_GRAPHQL_ERROR', testCase.name);
    assert.equal(fetchCalls, 1, `${testCase.name} must fail immediately after 1 attempt without retrying`);
  }
});

test('P2-09: executeReadOnlySql destroys aborted or failed-rollback pool clients via client.release(true)', async () => {
  // 1. Mid-query abort destroys connection instead of returning it to pool
  const abortReleaseArgs: Array<boolean | Error | undefined> = [];
  let rejectHungQuery!: (err: Error) => void;
  const abortPool = {
    async connect() {
      return {
        query(sql: string) {
          if (sql.startsWith('BEGIN') || sql.startsWith('SET LOCAL')) {
            return Promise.resolve({ rows: [] });
          }
          return new Promise((_, reject) => {
            rejectHungQuery = reject;
          });
        },
        release(destroy?: boolean | Error) {
          abortReleaseArgs.push(destroy);
          rejectHungQuery?.(new Error('connection destroyed'));
        },
      };
    },
  } as unknown as pg.Pool;

  const ac = new AbortController();
  const queryPromise = executeReadOnlySql(abortPool, 'SELECT 1 AS id', [], {
    signal: ac.signal,
    timeoutMs: 5_000,
    maxResponseBytes: 65_536,
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  ac.abort();
  await assert.rejects(
    () => queryPromise,
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_TIMEOUT',
  );
  assert.deepEqual(abortReleaseArgs, [true]);

  // 2. ROLLBACK failure destroys connection via client.release(true)
  const rollbackReleaseArgs: Array<boolean | Error | undefined> = [];
  const rollbackFailPool = {
    async connect() {
      return {
        async query(sql: string) {
          if (sql === 'ROLLBACK') throw new Error('connection lost during rollback');
          return { rows: [{ id: 'row_1' }] };
        },
        release(destroy?: boolean | Error) {
          rollbackReleaseArgs.push(destroy);
        },
      };
    },
  } as unknown as pg.Pool;

  const rows = await executeReadOnlySql(rollbackFailPool, 'SELECT 1 AS id', [], {
    signal: new AbortController().signal,
    timeoutMs: 5_000,
    maxResponseBytes: 65_536,
  });
  assert.deepEqual(rows, [{ id: 'row_1' }]);
  assert.deepEqual(rollbackReleaseArgs, [true]);

  // 3. Long 129+ char IDs (sharing a 140-char prefix) and untrimmed whitespace IDs paginate cleanly without repeating page 1
  const prefix140 = `pg_long_${'a'.repeat(132)}`;
  const dataset = [
    { id: '  spaced_id_01  ', updated_at: '2026-06-01T00:00:00.000Z' },
    { id: `${prefix140}_001`, updated_at: '2026-06-01T00:01:00.000Z' },
    { id: `${prefix140}_002`, updated_at: '2026-06-01T00:02:00.000Z' },
    { id: `${prefix140}_003`, updated_at: '2026-06-01T00:03:00.000Z' },
    { id: `${prefix140}_004`, updated_at: '2026-06-01T00:04:00.000Z' },
  ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const keysetPool = {
    async connect() {
      return {
        async query(sql: string, params?: unknown[]) {
          if (sql.startsWith('BEGIN') || sql.startsWith('SET LOCAL') || sql === 'ROLLBACK') {
            return { rows: [] };
          }
          const [cursor, limit] = (params ?? []) as [string | null, number];
          const filtered = cursor === null ? dataset : dataset.filter(r => r.id > cursor);
          return { rows: filtered.slice(0, limit) };
        },
        release() {},
      };
    },
  } as unknown as pg.Pool;

  const pgHandlers = createPostgresHandlers({ connectionString: 'postgres://mock/ro' }, keysetPool);
  const collected: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    pages += 1;
    assert.ok(pages <= 5, 'pagination must terminate without repeating page 1');
    const out = await pgHandlers.postgres_query_readonly!(
      { view_name: 'long_ids_view', limit: 2, ...(cursor !== undefined ? { cursor } : {}) },
      makeToolCtx(fetch),
    ) as { rows: Array<{ id: string }>; next_cursor?: string };
    assert.equal(matchesJsonSchema(out, top25ByName.get('postgres_query_readonly')!.outputSchema as JsonSchema), true);
    collected.push(...out.rows.map(r => r.id));
    cursor = out.next_cursor;
  } while (cursor !== undefined);
  assert.equal(pages, 3);
  assert.deepEqual(collected, dataset.map(r => r.id));

  // 4. ID > 4096 chars throws explicit UPSTREAM_ERROR instead of silently truncating
  const hugeIdPool = {
    async connect() {
      return {
        async query(sql: string) {
          if (sql.startsWith('BEGIN') || sql.startsWith('SET LOCAL') || sql === 'ROLLBACK') {
            return { rows: [] };
          }
          return { rows: [{ id: 'z'.repeat(4097), updated_at: '2026-06-01T00:00:00.000Z' }] };
        },
        release() {},
      };
    },
  } as unknown as pg.Pool;
  const hugeHandlers = createPostgresHandlers({ connectionString: 'postgres://mock/ro' }, hugeIdPool);
  await assert.rejects(
    () => hugeHandlers.postgres_query_readonly!({ view_name: 'huge_view', limit: 2 }, makeToolCtx(fetch)),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_ERROR',
  );
});

test('P2-10 & P2-11: 200-char opaque pagination tokens round-trip losslessly across jira, airtable, linear, notion, http_webhook; Notion preserves rich-text span spaces', async (t) => {
  const token200 = `tok_${'0123456789abcdef'.repeat(12)}_${'Z'.repeat(3)}`;
  assert.equal(token200.length, 200);
  const token4097 = 'x'.repeat(4097);

  const stub = await startStubHttpServer(req => {
    const parsed = new URL(req.url, 'http://127.0.0.1');

    if (parsed.pathname === '/jira/rest/api/3/search/jql') {
      const next = parsed.searchParams.get('nextPageToken');
      if (parsed.searchParams.get('jql')?.includes('"OVER"')) {
        return { body: { issues: [{ key: 'OVER-1', fields: { summary: 'Oversized' } }], nextPageToken: token4097 } };
      }
      if (!next) {
        return { body: { issues: [{ key: 'OPS-1', fields: { summary: 'Page 1' } }], nextPageToken: token200 } };
      }
      assert.equal(next, token200);
      return { body: { issues: [{ key: 'OPS-2', fields: { summary: 'Page 2' } }] } };
    }

    if (parsed.pathname === '/airtable/v0/app1/Tbl1') {
      const offset = parsed.searchParams.get('offset');
      if (!offset) {
        return { body: { records: [{ id: 'rec1', fields: { Name: 'Row 1' } }], offset: token200 } };
      }
      assert.equal(offset, token200);
      return { body: { records: [{ id: 'rec2', fields: { Name: 'Row 2' } }] } };
    }

    if (parsed.pathname === '/linear/graphql') {
      const body = JSON.parse(req.body) as { variables: { after?: string } };
      if (!body.variables.after) {
        return {
          body: {
            data: {
              issues: {
                nodes: [{ id: 'lin1', identifier: 'ENG-1', title: 'Page 1' }],
                pageInfo: { hasNextPage: true, endCursor: token200 },
              },
            },
          },
        };
      }
      assert.equal(body.variables.after, token200);
      return {
        body: {
          data: {
            issues: {
              nodes: [{ id: 'lin2', identifier: 'ENG-2', title: 'Page 2' }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }

    if (parsed.pathname === '/notion/v1/databases/db_1/query') {
      const body = JSON.parse(req.body) as { start_cursor?: string };
      if (!body.start_cursor) {
        return {
          body: {
            results: [
              {
                id: 'pg_space_1',
                properties: {
                  Name: { type: 'title', title: [{ plain_text: 'Runbook ' }, { plain_text: 'Alpha' }] },
                },
              },
              {
                id: 'pg_space_2',
                properties: {
                  Name: {
                    type: 'title',
                    title: [{ plain_text: '  Runbook' }, { plain_text: ' ' }, { plain_text: 'Beta  ' }],
                  },
                },
              },
            ],
            has_more: true,
            next_cursor: token200,
          },
        };
      }
      assert.equal(body.start_cursor, token200);
      return {
        body: {
          results: [
            {
              id: 'pg_space_3',
              properties: {
                Name: { type: 'title', title: [{ text: { content: 'Part ' } }, { text: { content: 'Two' } }] },
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        },
      };
    }

    if (parsed.pathname === '/feeds/long') {
      const cur = parsed.searchParams.get('cursor');
      if (!cur) {
        return { body: { items: [{ id: 'w1', summary: 'First' }], next_cursor: token200 } };
      }
      assert.equal(cur, token200);
      return { body: { items: [{ id: 'w2', summary: 'Second' }] } };
    }

    throw new Error(`Unexpected URL: ${req.url}`);
  });
  t.after(() => stub.close());

  const token = 'p210-p211-tokens-and-notion-0123456789';
  const baseCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    JIRA_BASE_URL: `${stub.url}/jira`,
    JIRA_API_TOKEN: 'jira_tok',
    AIRTABLE_API_KEY: 'at_tok',
    AIRTABLE_API_BASE_URL: `${stub.url}/airtable`,
    LINEAR_API_KEY: 'lin_tok',
    LINEAR_API_BASE_URL: `${stub.url}/linear/graphql`,
    NOTION_API_KEY: 'ntn_tok',
    NOTION_API_BASE_URL: `${stub.url}/notion`,
    HTTP_WEBHOOK_FEEDS_JSON: JSON.stringify({ long: `${stub.url}/feeds/long` }),
  });
  const started = await startCommerceMcpServer({
    ...baseCfg,
    providers: {
      ...baseCfg.providers,
      http_webhook: { ...baseCfg.providers.http_webhook!, allowLoopbackForTest: true },
    },
  });
  t.after(() => started.close());

  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `${name}-${Object.keys(args).join(',')}`,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(res.json.result.isError, false, `${name}: ${JSON.stringify(res.json.result)}`);
    const out = res.json.result.structuredContent as Record<string, unknown>;
    assert.equal(matchesJsonSchema(out, top25ByName.get(name)!.outputSchema as JsonSchema), true, name);
    return out;
  };

  // Jira 200-char next_page_token round-trip
  const jiraP1 = await call('jira_search_issues', { project_key: 'OPS' });
  assert.equal(jiraP1.next_page_token, token200);
  const jiraP2 = await call('jira_search_issues', { project_key: 'OPS', next_page_token: jiraP1.next_page_token as string });
  assert.equal((jiraP2.issues as Array<{ key: string }>)[0]!.key, 'OPS-2');

  // Jira >4096-char token explicitly rejected instead of silently truncated
  const jiraOver = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'jira-over-4096',
    method: 'tools/call',
    params: { name: 'jira_search_issues', arguments: { project_key: 'OVER' } },
  });
  assert.equal(jiraOver.json.result.isError, true);
  assert.equal(JSON.parse(jiraOver.json.result.content[0].text).code, 'UPSTREAM_ERROR');

  // Airtable 200-char offset round-trip
  const atP1 = await call('airtable_list_records', { base_id: 'app1', table_name: 'Tbl1' });
  assert.equal(atP1.next_offset, token200);
  const atP2 = await call('airtable_list_records', { base_id: 'app1', table_name: 'Tbl1', offset: atP1.next_offset as string });
  assert.equal((atP2.records as Array<{ record_id: string }>)[0]!.record_id, 'rec2');

  // Linear 200-char after/next_cursor round-trip
  const linP1 = await call('linear_list_triage_issues', { team_id: 'team_1' });
  assert.equal(linP1.next_cursor, token200);
  const linP2 = await call('linear_list_triage_issues', { team_id: 'team_1', after: linP1.next_cursor as string });
  assert.equal((linP2.issues as Array<{ issue_id: string }>)[0]!.issue_id, 'lin2');

  // Notion 200-char start_cursor/next_cursor round-trip + P2-11 rich-text span space preservation
  const ntnP1 = await call('notion_query_database', { database_id: 'db_1' });
  assert.equal(ntnP1.next_cursor, token200);
  assert.deepEqual(ntnP1.pages, [
    { page_id: 'pg_space_1', title: 'Runbook Alpha' },
    { page_id: 'pg_space_2', title: 'Runbook Beta' },
  ]);
  const ntnP2 = await call('notion_query_database', { database_id: 'db_1', start_cursor: ntnP1.next_cursor as string });
  assert.deepEqual(ntnP2.pages, [{ page_id: 'pg_space_3', title: 'Part Two' }]);

  // HTTP webhook 200-char cursor/next_cursor round-trip
  const whP1 = await call('http_webhook_fetch_feed', { feed_id: 'long' });
  assert.equal(whP1.next_cursor, token200);
  const whP2 = await call('http_webhook_fetch_feed', { feed_id: 'long', cursor: whP1.next_cursor as string });
  assert.deepEqual(whP2.items, [{ id: 'w2', summary: 'Second' }]);
});

test('P2-12: Shopify shares one request deadline across OAuth token acquisition/refresh and GraphQL calls', async (t) => {
  // Case 1: OAuth token exchange consumes the entire timeout budget -> UPSTREAM_TIMEOUT with 0 GraphQL fetches
  let fakeNowMs = 1_770_000_000_000;
  let oauthCalls = 0;
  let graphqlCalls = 0;

  const slowOauthStub = await startStubHttpServer(req => {
    if (req.url === '/admin/oauth/access_token') {
      oauthCalls += 1;
      fakeNowMs += 1_000; // Consumes the full 1000ms budget
      return { body: { access_token: 'shpat_budget_exhausted', expires_in: 86_399 } };
    }
    if (req.url === '/admin/api/2026-10/graphql.json') {
      graphqlCalls += 1;
      return { body: { data: { shop: { name: 'Should not run' } } } };
    }
    throw new Error(`Unexpected Shopify URL: ${req.url}`);
  });
  t.after(() => slowOauthStub.close());

  const token = 'p212-shopify-deadline-token-0123456789';
  const baseCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_TIMEOUT_MS: '1000',
    SHOPIFY_SHOP_DOMAIN: 'p212-oauth-slow.myshopify.com',
    SHOPIFY_CLIENT_ID: 'client_p212',
    SHOPIFY_CLIENT_SECRET: 'secret_p212',
    SHOPIFY_API_BASE_URL: slowOauthStub.url,
  });
  const started = await startCommerceMcpServer({
    ...baseCfg,
    providers: {
      ...baseCfg.providers,
      shopify: { ...baseCfg.providers.shopify!, monotonicNowMs: () => fakeNowMs },
    },
  });
  t.after(() => started.close());

  const res = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'p212-exhaust',
    method: 'tools/call',
    params: { name: 'shopify_graphql_request', arguments: { query: '{ shop { name } }' } },
  });
  assert.equal(res.json.result.isError, true);
  assert.equal(JSON.parse(res.json.result.content[0].text).code, 'UPSTREAM_TIMEOUT');
  assert.equal(oauthCalls, 1);
  assert.equal(graphqlCalls, 0, 'GraphQL request must NOT be sent after OAuth exchange exhausts deadline');

  // Case 2: OAuth takes 400ms, GraphQL #1 returns 401 after 300ms, OAuth refresh takes 300ms -> UPSTREAM_TIMEOUT with 1 GraphQL call
  let fakeNow2 = 1_770_000_100_000;
  let oauthCalls2 = 0;
  let graphqlCalls2 = 0;
  const refreshExhaustStub = await startStubHttpServer(req => {
    if (req.url === '/admin/oauth/access_token') {
      oauthCalls2 += 1;
      fakeNow2 += oauthCalls2 === 1 ? 400 : 300;
      return { body: { access_token: `shpat_tok_${oauthCalls2}`, expires_in: 86_399 } };
    }
    if (req.url === '/admin/api/2026-10/graphql.json') {
      graphqlCalls2 += 1;
      fakeNow2 += 300;
      return { status: 401, body: { errors: 'Unauthorized' } };
    }
    throw new Error(`Unexpected Shopify URL: ${req.url}`);
  });
  t.after(() => refreshExhaustStub.close());

  const baseCfg2 = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_TIMEOUT_MS: '1000',
    SHOPIFY_SHOP_DOMAIN: 'p212-refresh-slow.myshopify.com',
    SHOPIFY_CLIENT_ID: 'client_p212_2',
    SHOPIFY_CLIENT_SECRET: 'secret_p212_2',
    SHOPIFY_API_BASE_URL: refreshExhaustStub.url,
  });
  const started2 = await startCommerceMcpServer({
    ...baseCfg2,
    providers: {
      ...baseCfg2.providers,
      shopify: { ...baseCfg2.providers.shopify!, monotonicNowMs: () => fakeNow2 },
    },
  });
  t.after(() => started2.close());

  const res2 = await mcpRpc(started2.url, token, {
    jsonrpc: '2.0',
    id: 'p212-refresh-exhaust',
    method: 'tools/call',
    params: { name: 'shopify_graphql_request', arguments: { query: '{ shop { name } }' } },
  });
  assert.equal(res2.json.result.isError, true);
  assert.equal(JSON.parse(res2.json.result.content[0].text).code, 'UPSTREAM_TIMEOUT');
  assert.equal(oauthCalls2, 2);
  assert.equal(graphqlCalls2, 1, 'second GraphQL attempt must NOT run after OAuth refresh exhausts shared deadline');
});

// =============================================================================
// Part 4: Astra v20 Regression Coverage (V20-P1-09, V20-P1-10, V20-P2-05..09)
// =============================================================================

test('V20-P1-09: Shopify unified cost/execution-evidence parser blocks mutation retries on error-local actualQueryCost', async (t) => {
  // 1. Direct unit checks on unified parser + backoff calculator
  const errLocalExecuted = {
    errors: [
      {
        message: 'Throttled',
        extensions: {
          code: 'THROTTLED',
          cost: {
            actualQueryCost: 5,
            requestedQueryCost: 55,
            throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 50, restoreRate: 100 },
          },
        },
      },
    ],
  };
  const parsedExecuted = parseShopifyGraphqlCostEvidence(errLocalExecuted);
  assert.equal(parsedExecuted.executionCostState, 'positive');
  assert.equal(parsedExecuted.hasExecutionEvidence, true);
  assert.equal(computeShopifyThrottleWaitMs(errLocalExecuted), 50);

  const errLocalUnknown = {
    errors: [
      {
        message: 'Throttled',
        extensions: {
          code: 'THROTTLED',
          cost: {
            actualQueryCost: null,
            requestedQueryCost: 55,
            throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 50, restoreRate: 100 },
          },
        },
      },
    ],
  };
  const parsedUnknown = parseShopifyGraphqlCostEvidence(errLocalUnknown);
  assert.equal(parsedUnknown.executionCostState, 'unknown');
  assert.equal(parsedUnknown.hasExecutionEvidence, false);
  assert.equal(computeShopifyThrottleWaitMs(errLocalUnknown), 50);

  const errLocalZero = {
    errors: [
      {
        message: 'Throttled',
        extensions: {
          code: 'THROTTLED',
          cost: {
            actualQueryCost: 0,
            requestedQueryCost: 55,
            throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 50, restoreRate: 100 },
          },
        },
      },
    ],
  };
  const parsedZero = parseShopifyGraphqlCostEvidence(errLocalZero);
  assert.equal(parsedZero.executionCostState, 'zero');
  assert.equal(parsedZero.hasExecutionEvidence, false);
  assert.equal(computeShopifyThrottleWaitMs(errLocalZero), 50);

  // 2. Mutation MUST fail after 1 attempt when execution cost is reported on error.extensions.cost (or malformed)
  const noRetryCases: ReadonlyArray<{ readonly name: string; readonly body: Record<string, unknown> }> = [
    {
      name: 'error-local-positive-actual-cost',
      body: {
        errors: [
          {
            message: 'Throttled',
            extensions: { code: 'THROTTLED', cost: { actualQueryCost: 5 } },
          },
        ],
      },
    },
    {
      name: 'error-local-malformed-string-actual-cost',
      body: {
        errors: [
          {
            message: 'Throttled',
            extensions: { code: 'THROTTLED', cost: { actualQueryCost: '5' } },
          },
        ],
      },
    },
    {
      name: 'error-local-malformed-non-object-cost',
      body: {
        errors: [
          {
            message: 'Throttled',
            extensions: { code: 'THROTTLED', cost: 5 },
          },
        ],
      },
    },
    {
      name: 'top-level-null-with-error-local-positive-actual-cost',
      body: {
        errors: [
          {
            message: 'Throttled',
            extensions: { code: 'THROTTLED', cost: { actualQueryCost: 5 } },
          },
        ],
        extensions: {
          cost: {
            requestedQueryCost: 55,
            actualQueryCost: null,
            throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 50, restoreRate: 100 },
          },
        },
      },
    },
    {
      name: 'second-error-positive-actual-cost',
      body: {
        errors: [
          { message: 'Throttled', extensions: { code: 'THROTTLED', cost: { actualQueryCost: 0 } } },
          { message: 'Throttled', extensions: { code: 'THROTTLED', cost: { actualQueryCost: 3 } } },
        ],
      },
    },
    {
      name: 'missing-cost-extension',
      body: {
        errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
      },
    },
    {
      name: 'null-actual-query-cost',
      body: errLocalUnknown,
    },
    {
      name: 'negative-actual-query-cost',
      body: {
        errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED', cost: { actualQueryCost: -1 } } }],
      },
    },
  ];

  const token = 'v20-p109-shopify-err-cost-token-0123456789';
  for (const testCase of noRetryCases) {
    let fetchCalls = 0;
    const stub = await startStubHttpServer(() => {
      fetchCalls += 1;
      return { status: 200, body: testCase.body };
    });
    t.after(() => stub.close());

    const baseCfg = loadCommerceMcpConfigFromEnv({
      HOST: '127.0.0.1',
      PORT: '0',
      COMMERCE_MCP_TOKEN: token,
      SHOPIFY_SHOP_DOMAIN: `${testCase.name}.myshopify.com`,
      SHOPIFY_ACCESS_TOKEN: 'shpat_v20_p109',
      SHOPIFY_API_BASE_URL: stub.url,
    });
    const started = await startCommerceMcpServer({
      ...baseCfg,
      providers: {
        ...baseCfg.providers,
        shopify: { ...baseCfg.providers.shopify!, sleepMs: async () => {} },
      },
    });
    t.after(() => started.close());

    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: testCase.name,
      method: 'tools/call',
      params: { name: 'shopify_send_order_invoice', arguments: { order_id: '5001' } },
    });
    assert.equal(res.json.result.isError, true, testCase.name);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'UPSTREAM_GRAPHQL_ERROR', testCase.name);
    assert.equal(fetchCalls, 1, `${testCase.name}: mutation must fail after 1 attempt`);
  }

  // 3. Positive control: read query retries cleanly on actualQueryCost: null, while non-idempotent
  //    mutation retries ONLY on affirmative actualQueryCost: 0 + THROTTLED + empty/null data + zero path
  let readNullCalls = 0;
  const readNullSleeps: number[] = [];
  const readNullStub = await startStubHttpServer(() => {
    readNullCalls += 1;
    if (readNullCalls === 1) {
      return { status: 200, body: errLocalUnknown };
    }
    return {
      status: 200,
      body: {
        data: { product: { id: 'gid://shopify/Product/42', title: 'Widget', handle: 'widget', status: 'ACTIVE', tags: [] } },
      },
    };
  });
  t.after(() => readNullStub.close());

  const readNullBaseCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'v22-p105-read-null.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_v22_p105_read',
    SHOPIFY_API_BASE_URL: readNullStub.url,
  });
  const readNullServer = await startCommerceMcpServer({
    ...readNullBaseCfg,
    providers: {
      ...readNullBaseCfg.providers,
      shopify: {
        ...readNullBaseCfg.providers.shopify!,
        sleepMs: async ms => {
          readNullSleeps.push(ms);
        },
      },
    },
  });
  t.after(() => readNullServer.close());

  const readNullRes = await mcpRpc(readNullServer.url, token, {
    jsonrpc: '2.0',
    id: 'v22-p105-read-null-ok',
    method: 'tools/call',
    params: { name: 'shopify_get_product', arguments: { product_id: '42' } },
  });
  assert.equal(readNullRes.json.result.isError, false, JSON.stringify(readNullRes.json.result));
  assert.equal(readNullCalls, 2);
  assert.deepEqual(readNullSleeps, [50]);

  let preExecCalls = 0;
  const preExecSleeps: number[] = [];
  const preExecStub = await startStubHttpServer(() => {
    preExecCalls += 1;
    if (preExecCalls === 1) {
      return { status: 200, body: errLocalZero };
    }
    return {
      status: 200,
      body: {
        data: { orderInvoiceSend: { order: { id: 'gid://shopify/Order/5001' }, userErrors: [] } },
      },
    };
  });
  t.after(() => preExecStub.close());

  const preExecBaseCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'v20-p109-preexec.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_v20_p109_ok',
    SHOPIFY_API_BASE_URL: preExecStub.url,
  });
  const preExecServer = await startCommerceMcpServer({
    ...preExecBaseCfg,
    providers: {
      ...preExecBaseCfg.providers,
      shopify: {
        ...preExecBaseCfg.providers.shopify!,
        sleepMs: async ms => {
          preExecSleeps.push(ms);
        },
      },
    },
  });
  t.after(() => preExecServer.close());

  const preExecRes = await mcpRpc(preExecServer.url, token, {
    jsonrpc: '2.0',
    id: 'v20-p109-preexec-ok',
    method: 'tools/call',
    params: { name: 'shopify_send_order_invoice', arguments: { order_id: '5001' } },
  });
  assert.equal(preExecRes.json.result.isError, false, JSON.stringify(preExecRes.json.result));
  assert.equal(preExecCalls, 2);
  assert.deepEqual(preExecSleeps, [50]);
});

test('V20-P1-10 & V20-P2-07: UTF-8 byte-length cursor enforcement and GitHub safe-integer cursor validation', async (t) => {
  assert.equal(MAX_OPAQUE_CURSOR_BYTES, 4096);

  // 1. Multibyte UTF-8 cursor byte-length checks (<= 4096 bytes accepted, > 4096 bytes rejected even with < 4096 JS chars)
  const emojiExact4096 = '🚀'.repeat(1024); // 2048 JS chars, 1024 code points, 4096 UTF-8 bytes
  const emojiOver4096 = '🚀'.repeat(1025); // 2050 JS chars (< 4096!), 4100 UTF-8 bytes (> 4096)
  const euroExact4095 = '€'.repeat(1365); // 1365 JS chars, 4095 UTF-8 bytes
  const euroOver4096 = '€'.repeat(1366); // 1366 JS chars (< 4096!), 4098 UTF-8 bytes (> 4096)
  assert.equal(Buffer.byteLength(emojiExact4096, 'utf8'), 4096);
  assert.equal(Buffer.byteLength(emojiOver4096, 'utf8'), 4100);
  assert.ok(emojiOver4096.length < 4096);
  assert.equal(Buffer.byteLength(euroExact4095, 'utf8'), 4095);
  assert.equal(Buffer.byteLength(euroOver4096, 'utf8'), 4098);
  assert.ok(euroOver4096.length < 4096);

  assert.equal(assertOpaqueCursorLength('jira', 'next_page_token', emojiExact4096), emojiExact4096);
  assert.equal(assertOpaqueCursorLength('jira', 'next_page_token', euroExact4095), euroExact4095);
  assert.equal(assertOpaqueCursorInputLength('jira', 'next_page_token', emojiExact4096), emojiExact4096);

  for (const overCursor of [emojiOver4096, euroOver4096, 'a'.repeat(4097)]) {
    assert.throws(
      () => assertOpaqueCursorLength('jira', 'next_page_token', overCursor, 200),
      (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_ERROR',
    );
    assert.throws(
      () => assertOpaqueCursorInputLength('jira', 'next_page_token', overCursor),
      (err: unknown) => err instanceof CommerceMcpError && err.code === 'INVALID_ARGUMENTS',
    );
  }

  // 2. End-to-end MCP round-trip for multibyte UTF-8 cursors + GitHub safe-integer cursor validation
  const stub = await startStubHttpServer(req => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (parsed.pathname === '/jira/rest/api/3/search/jql') {
      const jql = parsed.searchParams.get('jql') ?? '';
      if (jql.includes('"OKUTF8"')) {
        return { body: { issues: [{ key: 'OKUTF8-1', fields: { summary: 'Valid UTF-8 cursor' } }], nextPageToken: emojiExact4096 } };
      }
      if (jql.includes('"OVERUTF8"')) {
        return { body: { issues: [{ key: 'OVERUTF8-1', fields: { summary: 'Oversized UTF-8 cursor' } }], nextPageToken: euroOver4096 } };
      }
      return { body: { issues: [] } };
    }
    if (parsed.pathname === '/github/repos/archway/storefront/pulls') {
      const page = parsed.searchParams.get('page') ?? '1';
      if (page === '1') {
        return {
          headers: { link: '<https://api.github.com/repos/archway/storefront/pulls?state=open&page=2>; rel="next"' },
          body: [{ number: 101, title: 'Page 1 PR', user: { login: 'octocat' } }],
        };
      }
      if (page === '1000000') {
        return {
          body: [{ number: 102, title: 'Max Page PR', user: { login: 'octocat' } }],
        };
      }
      return {
        body: [{ number: 103, title: `Page ${page} PR`, user: { login: 'octocat' } }],
      };
    }
    if (parsed.pathname === '/github/repos/archway/overflow-link/pulls') {
      return {
        headers: {
          link: '<https://api.github.com/repos/archway/overflow-link/pulls?state=open&page=9007199254740993>; rel="next"',
        },
        body: [{ number: 201, title: 'Overflow Link PR', user: { login: 'octocat' } }],
      };
    }
    if (parsed.pathname === '/github/repos/archway/leading-zero-link/pulls') {
      return {
        headers: {
          link: '<https://api.github.com/repos/archway/leading-zero-link/pulls?state=open&page=02>; rel="next"',
        },
        body: [{ number: 202, title: 'Leading Zero Link PR', user: { login: 'octocat' } }],
      };
    }
    throw new Error(`Unexpected URL: ${req.url}`);
  });
  t.after(() => stub.close());

  const token = 'v20-p110-p207-cursor-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    JIRA_BASE_URL: `${stub.url}/jira`,
    JIRA_API_TOKEN: 'jira_v20_tok',
    GITHUB_TOKEN: 'ghp_v20_tok',
    GITHUB_API_BASE_URL: `${stub.url}/github`,
  }));
  t.after(() => started.close());

  // 4096-byte emoji cursor accepted on output AND accepted back on input
  const jiraOk = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'jira-utf8-4096',
    method: 'tools/call',
    params: { name: 'jira_search_issues', arguments: { project_key: 'OKUTF8' } },
  });
  assert.equal(jiraOk.json.result.isError, false, JSON.stringify(jiraOk.json.result));
  assert.equal(jiraOk.json.result.structuredContent.next_page_token, emojiExact4096);
  const jiraInputOk = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'jira-utf8-input-4096',
    method: 'tools/call',
    params: { name: 'jira_search_issues', arguments: { project_key: 'OKUTF8', next_page_token: emojiExact4096 } },
  });
  assert.equal(jiraInputOk.json.result.isError, false, JSON.stringify(jiraInputOk.json.result));

  // 4098-byte Euro cursor (< 4096 JS chars) rejected on output (UPSTREAM_ERROR) AND input (INVALID_ARGUMENTS)
  const jiraOverOut = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'jira-utf8-over-out',
    method: 'tools/call',
    params: { name: 'jira_search_issues', arguments: { project_key: 'OVERUTF8' } },
  });
  assert.equal(jiraOverOut.json.result.isError, true);
  assert.equal(JSON.parse(jiraOverOut.json.result.content[0].text).code, 'UPSTREAM_ERROR');

  const reqsBeforeOverInput = stub.requests.length;
  const jiraOverIn = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'jira-utf8-over-in',
    method: 'tools/call',
    params: { name: 'jira_search_issues', arguments: { project_key: 'OKUTF8', next_page_token: euroOver4096 } },
  });
  assert.equal(jiraOverIn.json.result.isError, true);
  assert.equal(JSON.parse(jiraOverIn.json.result.content[0].text).code, 'INVALID_ARGUMENTS');
  assert.equal(stub.requests.length, reqsBeforeOverInput, 'oversized UTF-8 input cursor must not hit upstream');

  // GitHub schema limit parity: cursor & next_cursor maxLength === 4096
  const ghSchema = top25ByName.get('github_list_pull_requests')!;
  assert.equal(((ghSchema.inputSchema.properties as Record<string, { maxLength?: number }>).cursor)?.maxLength, 4096);
  assert.equal(((ghSchema.outputSchema!.properties as Record<string, { maxLength?: number }>).next_cursor)?.maxLength, 4096);

  // GitHub valid canonical positive integer cursors (1, 2, 1000000) succeed
  const ghPage1 = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'gh-p1',
    method: 'tools/call',
    params: { name: 'github_list_pull_requests', arguments: { repo: 'archway/storefront', cursor: '1' } },
  });
  assert.equal(ghPage1.json.result.isError, false, JSON.stringify(ghPage1.json.result));
  assert.equal(ghPage1.json.result.structuredContent.next_cursor, '2');

  const ghMax = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'gh-max',
    method: 'tools/call',
    params: { name: 'github_list_pull_requests', arguments: { repo: 'archway/storefront', cursor: '1000000' } },
  });
  assert.equal(ghMax.json.result.isError, false, JSON.stringify(ghMax.json.result));
  assert.equal(ghMax.json.result.structuredContent.pull_requests[0].number, 102);

  // GitHub rejects precision-loss, overflow, leading-zero, zero, negative, whitespace, and non-numeric cursors BEFORE upstream fetch
  const reqsBeforeBadGh = stub.requests.length;
  for (const badCursor of [
    '9007199254740993',
    '9007199254740992',
    '99999999999999999999',
    '1000001',
    '0',
    '01',
    '0002',
    '-1',
    ' 2 ',
    '1e2',
    'abc',
  ]) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `gh-bad-${badCursor}`,
      method: 'tools/call',
      params: { name: 'github_list_pull_requests', arguments: { repo: 'archway/storefront', cursor: badCursor } },
    });
    assert.equal(res.json.result.isError, true, `expected error for cursor "${badCursor}"`);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'INVALID_ARGUMENTS', `cursor "${badCursor}"`);
  }
  assert.equal(stub.requests.length, reqsBeforeBadGh, 'invalid GitHub cursors must never reach upstream');

  // GitHub rejects unsafe/non-canonical page numbers returned in upstream Link header
  for (const badRepo of ['archway/overflow-link', 'archway/leading-zero-link']) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `gh-bad-link-${badRepo}`,
      method: 'tools/call',
      params: { name: 'github_list_pull_requests', arguments: { repo: badRepo } },
    });
    assert.equal(res.json.result.isError, true, badRepo);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'UPSTREAM_ERROR', badRepo);
  }
});

test('V20-P2-05: Postgres cancellation during pool.connect() never executes queries and destroys late-resolving clients', async () => {
  // 1. Abort while pool.connect() is in-flight -> UPSTREAM_TIMEOUT immediately, queryCalls === 0, late client release(true) once
  let resolveConnect!: (client: pg.PoolClient) => void;
  let queryCalls = 0;
  const releaseArgs: Array<boolean | Error | undefined> = [];
  const slowConnectPool = {
    connect() {
      return new Promise<pg.PoolClient>(resolve => {
        resolveConnect = resolve;
      });
    },
  } as unknown as pg.Pool;

  const ac = new AbortController();
  const promise = executeReadOnlySql(slowConnectPool, 'SELECT 1 AS id', [], {
    signal: ac.signal,
    timeoutMs: 5_000,
    maxResponseBytes: 65_536,
  });

  // Abort while pool.connect() is still pending
  ac.abort();
  await assert.rejects(
    () => promise,
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_TIMEOUT',
  );

  // Now resolve pool.connect() late and verify zero queries run and client is destroyed exactly once
  resolveConnect({
    async query() {
      queryCalls += 1;
      return { rows: [] };
    },
    release(destroy?: boolean | Error) {
      releaseArgs.push(destroy);
    },
  } as unknown as pg.PoolClient);

  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(queryCalls, 0, 'aborted pool.connect() must never execute BEGIN, SET LOCAL, or SELECT');
  assert.deepEqual(releaseArgs, [true], 'late-resolving client must be destroyed via release(true) exactly once');

  // 2. Abort while BEGIN TRANSACTION READ ONLY is in-flight -> SET LOCAL & SELECT never run, client destroyed via release(true)
  const executedSql: string[] = [];
  const beginAbortReleases: Array<boolean | Error | undefined> = [];
  let rejectBegin!: (err: Error) => void;
  const slowBeginPool = {
    async connect() {
      return {
        query(sql: string) {
          executedSql.push(sql);
          if (sql === 'BEGIN TRANSACTION READ ONLY') {
            return new Promise((_, reject) => {
              rejectBegin = reject;
            });
          }
          return Promise.resolve({ rows: [] });
        },
        release(destroy?: boolean | Error) {
          beginAbortReleases.push(destroy);
          rejectBegin?.(new Error('destroyed'));
        },
      };
    },
  } as unknown as pg.Pool;

  const ac2 = new AbortController();
  const beginPromise = executeReadOnlySql(slowBeginPool, 'SELECT 1 AS id', [], {
    signal: ac2.signal,
    timeoutMs: 5_000,
    maxResponseBytes: 65_536,
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  ac2.abort();
  await assert.rejects(
    () => beginPromise,
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_TIMEOUT',
  );
  assert.deepEqual(executedSql, ['BEGIN TRANSACTION READ ONLY']);
  assert.deepEqual(beginAbortReleases, [true]);
});

test('V20-P2-06: Typed Postgres Date IDs paginate losslessly using SQL id::text (__archway_cursor_id) without leaking internal columns', async () => {
  const typedDataset = [
    {
      id: new Date('2027-01-02T00:00:00.000Z'),
      __archway_cursor_id: '2027-01-02 00:00:00+00',
      updated_at: new Date('2027-01-02T00:00:00.000Z'),
    },
    {
      id: new Date('2027-01-02T01:00:00.000Z'),
      __archway_cursor_id: '2027-01-02 01:00:00+00',
      updated_at: new Date('2027-01-02T01:00:00.000Z'),
    },
    {
      id: new Date('2027-01-02T02:00:00.000Z'),
      __archway_cursor_id: '2027-01-02 02:00:00+00',
      updated_at: new Date('2027-01-02T02:00:00.000Z'),
    },
  ];

  const seenSql: string[] = [];
  const typedPool = {
    async connect() {
      return {
        async query(sql: string, params?: unknown[]) {
          if (sql.startsWith('BEGIN') || sql.startsWith('SET LOCAL') || sql === 'ROLLBACK') {
            return { rows: [] };
          }
          seenSql.push(sql);
          const [cursor, limit] = (params ?? []) as [string | null, number];
          const filtered = cursor === null
            ? typedDataset
            : typedDataset.filter(r => r.__archway_cursor_id > cursor);
          return { rows: filtered.slice(0, limit) };
        },
        release() {},
      };
    },
  } as unknown as pg.Pool;

  const pgHandlers = createPostgresHandlers({ connectionString: 'postgres://mock/ro' }, typedPool);
  const collectedIds: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    pages += 1;
    assert.ok(pages <= 4, 'typed Date ID pagination must terminate cleanly');
    const out = await pgHandlers.postgres_query_readonly!(
      { view_name: 'events_by_ts', limit: 2, ...(cursor !== undefined ? { cursor } : {}) },
      makeToolCtx(fetch),
    ) as { rows: Array<Record<string, unknown>>; next_cursor?: string };
    assert.equal(matchesJsonSchema(out, top25ByName.get('postgres_query_readonly')!.outputSchema as JsonSchema), true);
    for (const row of out.rows) {
      assert.equal('__archway_cursor_id' in row, false, '__archway_cursor_id must be stripped from output rows');
      assert.ok(!String(row.id).includes('GMT'), `row.id must not be JS Date.toString(): ${String(row.id)}`);
    }
    collectedIds.push(...out.rows.map(r => String(r.id)));
    cursor = out.next_cursor;
  } while (cursor !== undefined);

  assert.equal(pages, 2);
  assert.deepEqual(collectedIds, [
    '2027-01-02 00:00:00+00',
    '2027-01-02 01:00:00+00',
    '2027-01-02 02:00:00+00',
  ]);
  assert.ok(seenSql[0]!.includes('AS __archway_cursor_id'));

  // Also verify multibyte UTF-8 (>4096 bytes, <4096 chars) cursor input & row ID are rejected by postgres_query_readonly
  const euroOver = '€'.repeat(1366);
  await assert.rejects(
    () => pgHandlers.postgres_query_readonly!({ view_name: 'events_by_ts', cursor: euroOver }, makeToolCtx(fetch)),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'INVALID_ARGUMENTS',
  );
  const multibyteIdPool = {
    async connect() {
      return {
        async query(sql: string) {
          if (sql.startsWith('BEGIN') || sql.startsWith('SET LOCAL') || sql === 'ROLLBACK') return { rows: [] };
          return { rows: [{ id: euroOver, __archway_cursor_id: euroOver }] };
        },
        release() {},
      };
    },
  } as unknown as pg.Pool;
  const mbHandlers = createPostgresHandlers({ connectionString: 'postgres://mock/ro' }, multibyteIdPool);
  await assert.rejects(
    () => mbHandlers.postgres_query_readonly!({ view_name: 'events_by_ts', limit: 2 }, makeToolCtx(fetch)),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_ERROR',
  );
});

test('V20-P2-08: Shopify shares one tool-level deadline across multi-operation calls and bounds shared in-flight OAuth wait', async (t) => {
  // 1. Astra counterexample: 100ms budget on 3-operation shopify_add_order_line_item where each operation takes 60ms
  //    -> must abort with UPSTREAM_TIMEOUT before starting 3rd operation (orderEditCommit NEVER sent)
  const opsSeen: string[] = [];
  const slowMultiOpStub = await startStubHttpServer(async req => {
    const parsed = JSON.parse(req.body) as { query: string };
    await new Promise(resolve => setTimeout(resolve, 60));
    if (parsed.query.includes('orderEditBegin')) {
      opsSeen.push('orderEditBegin');
      return {
        body: {
          data: { orderEditBegin: { calculatedOrder: { id: 'gid://shopify/CalculatedOrder/77' }, userErrors: [] } },
        },
      };
    }
    if (parsed.query.includes('orderEditAddVariant')) {
      opsSeen.push('orderEditAddVariant');
      return {
        body: {
          data: {
            orderEditAddVariant: {
              calculatedLineItem: { id: 'gid://shopify/CalculatedLineItem/88', quantity: 1 },
              calculatedOrder: { id: 'gid://shopify/CalculatedOrder/77' },
              userErrors: [],
            },
          },
        },
      };
    }
    if (parsed.query.includes('orderEditCommit')) {
      opsSeen.push('orderEditCommit');
      return {
        body: {
          data: { orderEditCommit: { order: { id: 'gid://shopify/Order/5001' }, userErrors: [] } },
        },
      };
    }
    throw new Error(`Unexpected Shopify query: ${parsed.query}`);
  });
  t.after(() => slowMultiOpStub.close());

  const token = 'v20-p208-shopify-deadline-token-0123456789';
  const multiOpServer = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    COMMERCE_MCP_TIMEOUT_MS: '100',
    SHOPIFY_SHOP_DOMAIN: 'v20-p208-multiop.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_v20_p208',
    SHOPIFY_API_BASE_URL: slowMultiOpStub.url,
  }));
  t.after(() => multiOpServer.close());

  const startedAt = Date.now();
  const multiOpRes = await mcpRpc(multiOpServer.url, token, {
    jsonrpc: '2.0',
    id: 'v20-p208-add-line',
    method: 'tools/call',
    params: {
      name: 'shopify_add_order_line_item',
      arguments: { order_id: '5001', variant_id: '9002', quantity: 1 },
    },
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(multiOpRes.json.result.isError, true);
  assert.equal(JSON.parse(multiOpRes.json.result.content[0].text).code, 'UPSTREAM_TIMEOUT');
  assert.equal(opsSeen.includes('orderEditCommit'), false, '3rd mutation (orderEditCommit) must NEVER be sent after budget expiry');
  assert.ok(slowMultiOpStub.requests.length <= 2, `expected <= 2 GraphQL requests, saw ${slowMultiOpStub.requests.length}`);
  assert.ok(elapsedMs < 175, `multi-operation call must abort near 100ms budget (elapsed=${elapsedMs}ms)`);

  // 2. Deterministic clock test on shopify_capture_payment: lookup consumes full 100ms -> orderCapture NEVER sent
  let fakeClock = 1_770_000_500_000;
  let captureMutationSent = false;
  const captureStub = await startStubHttpServer(req => {
    const parsed = JSON.parse(req.body) as { query: string };
    if (parsed.query.includes('GetOrderTransactions')) {
      fakeClock += 100;
      return {
        body: {
          data: {
            order: {
              id: 'gid://shopify/Order/5001',
              currencyCode: 'USD',
              presentmentCurrencyCode: 'USD',
              totalCapturableSet: { presentmentMoney: { amount: '50.00', currencyCode: 'USD' } },
              totalOutstandingSet: { presentmentMoney: { amount: '50.00', currencyCode: 'USD' } },
              transactionsCount: { count: 1, precision: 'EXACT' },
              transactions: [
                {
                  id: 'gid://shopify/OrderTransaction/7001',
                  kind: 'AUTHORIZATION',
                  status: 'SUCCESS',
                  amountSet: { presentmentMoney: { amount: '50.00', currencyCode: 'USD' } },
                  totalUnsettledSet: { presentmentMoney: { amount: '50.00', currencyCode: 'USD' } },
                },
              ],
            },
          },
        },
      };
    }
    if (parsed.query.includes('orderCapture')) {
      captureMutationSent = true;
      return { body: { data: { orderCapture: { transaction: { id: 'gid://shopify/OrderTransaction/7002', status: 'SUCCESS' }, userErrors: [] } } } };
    }
    throw new Error(`Unexpected query: ${parsed.query}`);
  });
  t.after(() => captureStub.close());

  const captureHandlers = createShopifyHandlers({
    shopDomain: 'v20-p208-capture.myshopify.com',
    accessToken: 'shpat_v20_p208_cap',
    apiVersion: '2026-10',
    baseUrl: captureStub.url,
    monotonicNowMs: () => fakeClock,
  });
  await assert.rejects(
    () =>
      captureHandlers.shopify_capture_payment!(
        { order_id: '5001', amount: '50.00', currency: 'USD' },
        makeToolCtx(fetch, { timeoutMs: 100 }),
      ),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_TIMEOUT',
  );
  assert.equal(captureMutationSent, false, 'orderCapture mutation must NEVER be sent after lookup exhausts deadline');

  // 3. shopify_cancel_order fails fast when poll delay exceeds remaining deadline instead of oversleeping
  let cancelClock = 1_770_000_600_000;
  let pollQueryCount = 0;
  const cancelStub = await startStubHttpServer(req => {
    const parsed = JSON.parse(req.body) as { query: string };
    if (parsed.query.includes('orderCancel')) {
      cancelClock += 70;
      return {
        body: {
          data: { orderCancel: { job: { id: 'gid://shopify/Job/901', done: false }, orderCancelUserErrors: [] } },
        },
      };
    }
    pollQueryCount += 1;
    return { body: { data: { job: { id: 'gid://shopify/Job/901', done: true } } } };
  });
  t.after(() => cancelStub.close());

  const cancelHandlers = createShopifyHandlers({
    shopDomain: 'v20-p208-cancel.myshopify.com',
    accessToken: 'shpat_v20_p208_cancel',
    apiVersion: '2026-10',
    baseUrl: cancelStub.url,
    jobPollDelayMs: 250,
    monotonicNowMs: () => cancelClock,
  });
  const cancelStart = Date.now();
  await assert.rejects(
    () =>
      cancelHandlers.shopify_cancel_order!(
        { order_id: '5001', reason: 'CUSTOMER' },
        makeToolCtx(fetch, { timeoutMs: 100 }),
      ),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_TIMEOUT',
  );
  assert.equal(pollQueryCount, 0);
  assert.ok(Date.now() - cancelStart < 150, 'cancel poll must fail fast instead of sleeping 250ms past deadline');

  // 4. Shared in-flight OAuth wait: caller B with 50ms budget rejects promptly with UPSTREAM_TIMEOUT without cancelling caller A's 220ms OAuth refresh
  let sharedOauthCalls = 0;
  const sharedOauthStub = await startStubHttpServer(async req => {
    if (req.url === '/admin/oauth/access_token') {
      sharedOauthCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 220));
      return { body: { access_token: 'shpat_shared_oauth_ok', expires_in: 86_399 } };
    }
    if (req.url === '/admin/api/2026-10/graphql.json') {
      return {
        body: {
          data: {
            product: { id: 'gid://shopify/Product/42', title: 'Widget', handle: 'widget', status: 'ACTIVE', tags: [] },
          },
        },
      };
    }
    throw new Error(`Unexpected URL: ${req.url}`);
  });
  t.after(() => sharedOauthStub.close());

  const sharedHandlers = createShopifyHandlers({
    shopDomain: 'v20-p208-shared-oauth.myshopify.com',
    clientId: 'cid_v20',
    clientSecret: 'csec_v20',
    apiVersion: '2026-10',
    baseUrl: sharedOauthStub.url,
  });

  // Caller A starts the shared OAuth exchange with a 1500ms budget
  const callerAPromise = sharedHandlers.shopify_get_product!(
    { product_id: '42' },
    makeToolCtx(fetch, { timeoutMs: 1_500 }),
  );
  await new Promise(resolve => setTimeout(resolve, 15));

  // Caller B joins the in-flight OAuth promise with only a 50ms budget
  const callerBStart = Date.now();
  await assert.rejects(
    () =>
      sharedHandlers.shopify_get_product!(
        { product_id: '42' },
        makeToolCtx(fetch, { timeoutMs: 50 }),
      ),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_TIMEOUT',
  );
  const callerBElapsed = Date.now() - callerBStart;
  assert.ok(callerBElapsed < 160, `caller B must time out promptly at ~50ms budget (elapsed=${callerBElapsed}ms)`);

  // Caller A still finishes cleanly using the single shared OAuth exchange
  const callerAResult = await callerAPromise;
  assert.equal(callerAResult.product_id, '42');
  assert.equal(sharedOauthCalls, 1, 'shared OAuth exchange must run once and stay intact for longer-budget callers');
});

test('V20-P2-09: salesforce_search_contacts preserves email-less contacts with email: null without empty pages or drops', async (t) => {
  const allContacts = [
    { Id: '003000000000001AAA', AccountId: '001000000000001AAA', Email: null, Name: 'No Email First' },
    { Id: '003000000000002AAA', AccountId: '001000000000001AAA', Email: 'ada@acme.test', Name: 'Ada Lovelace' },
    { Id: '003000000000003AAA', AccountId: '001000000000001AAA', Email: '   ', Name: 'Blank Email Third' },
  ];

  const sfStub = await startStubHttpServer(req => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const q = parsed.searchParams.get('q') ?? '';
    const limitMatch = /\bLIMIT\s+(\d+)\b/i.exec(q);
    assert.ok(limitMatch, `expected LIMIT in SOQL: ${q}`);
    const soqlLimit = Number(limitMatch[1]);
    const idGtMatch = /\bId > '([A-Za-z0-9]{15,18})'/.exec(q);
    const idGt = idGtMatch?.[1];
    const rows = allContacts
      .filter(r => !idGt || r.Id > idGt)
      .slice(0, soqlLimit);
    return { body: { done: true, records: rows } };
  });
  t.after(() => sfStub.close());

  const token = 'v20-p209-sf-null-email-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SALESFORCE_INSTANCE_URL: sfStub.url,
    SALESFORCE_ACCESS_TOKEN: 'sf_v20_p209',
  }));
  t.after(() => started.close());

  const collected: Array<{ contact_id: string; account_id?: string; email: string | null; name?: string }> = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    pages += 1;
    assert.ok(pages <= 4, 'pagination must terminate');
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `sf-null-email-${pages}`,
      method: 'tools/call',
      params: {
        name: 'salesforce_search_contacts',
        arguments: {
          account_id: '001000000000001AAA',
          limit: 1,
          ...(cursor ? { cursor } : {}),
        },
      },
    });
    assert.equal(res.json.result.isError, false, JSON.stringify(res.json.result));
    const out = res.json.result.structuredContent as {
      contacts: Array<{ contact_id: string; account_id?: string; email: string | null; name?: string }>;
      next_cursor?: string;
    };
    assert.equal(
      matchesJsonSchema(out, top25ByName.get('salesforce_search_contacts')!.outputSchema as JsonSchema),
      true,
      `page ${pages} outputSchema validation`,
    );
    assert.equal(out.contacts.length, 1, `page ${pages} must not be empty`);
    collected.push(...out.contacts);
    cursor = out.next_cursor;
  } while (cursor !== undefined);

  assert.equal(pages, 3);
  assert.deepEqual(collected, [
    { contact_id: '003000000000001AAA', account_id: '001000000000001AAA', email: null, name: 'No Email First' },
    { contact_id: '003000000000002AAA', account_id: '001000000000001AAA', email: 'ada@acme.test', name: 'Ada Lovelace' },
    { contact_id: '003000000000003AAA', account_id: '001000000000001AAA', email: null, name: 'Blank Email Third' },
  ]);
});

// =============================================================================
// Part 5: Astra v21 Regression Coverage (V21-P1-01, V21-P1-06, V21-P2-03..05)
// =============================================================================

test('V21-P1-01: Shopify never retries ambiguously executed or opaque HTTP 429 mutations, while pre-execution 429 THROTTLED and read queries retry cleanly', async (t) => {
  // 0. boundedHttpFetch preserves bounded JSON body on HTTP 429 CommerceMcpError and enforces maxResponseBytes
  const executedBody = {
    errors: [
      {
        message: 'throttled',
        extensions: { code: 'THROTTLED', cost: { actualQueryCost: 8 } },
      },
    ],
  };
  await assert.rejects(
    () =>
      boundedHttpFetch(
        'shopify',
        'https://shop.myshopify.com/admin/api/2026-10/graphql.json',
        { method: 'POST', body: '{}', retry: { safeToRetry: false } },
        makeToolCtx(async () => new Response(JSON.stringify(executedBody), { status: 429, headers: { 'retry-after': '0' } })),
      ),
    (err: unknown) => {
      assert.ok(err instanceof CommerceMcpError);
      assert.equal(err.code, 'UPSTREAM_RATE_LIMITED');
      assert.equal(err.status, 429);
      assert.equal(err.retryAfterMs, 0);
      assert.deepEqual(err.responseJson, executedBody);
      return true;
    },
  );
  await assert.rejects(
    () =>
      boundedHttpFetch(
        'shopify',
        'https://shop.myshopify.com/admin/api/2026-10/graphql.json',
        { method: 'POST', body: '{}', retry: { safeToRetry: false } },
        makeToolCtx(
          async () => new Response('x'.repeat(2048), { status: 429 }),
          { maxResponseBytes: 512 },
        ),
      ),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'RESPONSE_TOO_LARGE',
  );

  const token = 'v21-p101-shopify-429-token-0123456789';

  // 1. Astra exact counterexample on shopify_send_order_invoice: BOTH HTTP 200 AND HTTP 429 with actualQueryCost: 8 -> fetchCalls === 1
  for (const status of [200, 429] as const) {
    let fetchCalls = 0;
    const stub = await startStubHttpServer(() => {
      fetchCalls += 1;
      return {
        status,
        headers: status === 429 ? { 'retry-after': '0' } : undefined,
        body: executedBody,
      };
    });
    t.after(() => stub.close());

    const baseCfg = loadCommerceMcpConfigFromEnv({
      HOST: '127.0.0.1',
      PORT: '0',
      COMMERCE_MCP_TOKEN: token,
      SHOPIFY_SHOP_DOMAIN: `v21-p101-exec-${status}.myshopify.com`,
      SHOPIFY_ACCESS_TOKEN: 'shpat_v21_p101',
      SHOPIFY_API_BASE_URL: stub.url,
    });
    const started = await startCommerceMcpServer({
      ...baseCfg,
      providers: {
        ...baseCfg.providers,
        shopify: { ...baseCfg.providers.shopify!, sleepMs: async () => {} },
      },
    });
    t.after(() => started.close());

    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `v21-p101-invoice-${status}`,
      method: 'tools/call',
      params: { name: 'shopify_send_order_invoice', arguments: { order_id: '5001' } },
    });
    assert.equal(res.json.result.isError, true, `HTTP ${status} must fail`);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'UPSTREAM_GRAPHQL_ERROR', `HTTP ${status}`);
    assert.equal(fetchCalls, 1, `HTTP ${status} with actualQueryCost: 8 MUST make exactly 1 submission`);
  }

  // 2. HTTP 429 with empty/opaque/non-JSON/ambiguous GraphQL body on non-idempotent mutation -> fetchCalls === 1
  const opaqueOrAmbiguous429Cases: ReadonlyArray<{
    readonly name: string;
    readonly body: unknown;
    readonly expectedCode: 'UPSTREAM_RATE_LIMITED' | 'UPSTREAM_GRAPHQL_ERROR';
  }> = [
    { name: 'empty-body', body: undefined, expectedCode: 'UPSTREAM_RATE_LIMITED' },
    { name: 'plain-text-body', body: 'Too Many Requests', expectedCode: 'UPSTREAM_RATE_LIMITED' },
    { name: 'non-graphql-json', body: { error: 'rate_limited' }, expectedCode: 'UPSTREAM_RATE_LIMITED' },
    {
      name: '429-with-path',
      body: { errors: [{ message: 'Throttled', path: ['orderInvoiceSend'], extensions: { code: 'THROTTLED' } }] },
      expectedCode: 'UPSTREAM_GRAPHQL_ERROR',
    },
    {
      name: '429-with-non-empty-data',
      body: {
        data: { orderInvoiceSend: null },
        errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED', cost: { actualQueryCost: 0 } } }],
      },
      expectedCode: 'UPSTREAM_GRAPHQL_ERROR',
    },
    {
      name: '429-with-mixed-errors',
      body: {
        errors: [
          { message: 'Throttled', extensions: { code: 'THROTTLED' } },
          { message: 'Order invoice already sent' },
        ],
      },
      expectedCode: 'UPSTREAM_GRAPHQL_ERROR',
    },
  ];
  for (const tc of opaqueOrAmbiguous429Cases) {
    let fetchCalls = 0;
    const stub = await startStubHttpServer(() => {
      fetchCalls += 1;
      return {
        status: 429,
        headers: { 'retry-after': '0' },
        body: tc.body,
      };
    });
    t.after(() => stub.close());

    const baseCfg = loadCommerceMcpConfigFromEnv({
      HOST: '127.0.0.1',
      PORT: '0',
      COMMERCE_MCP_TOKEN: token,
      SHOPIFY_SHOP_DOMAIN: `v21-p101-${tc.name}.myshopify.com`,
      SHOPIFY_ACCESS_TOKEN: 'shpat_v21_p101',
      SHOPIFY_API_BASE_URL: stub.url,
    });
    const started = await startCommerceMcpServer({
      ...baseCfg,
      providers: {
        ...baseCfg.providers,
        shopify: { ...baseCfg.providers.shopify!, sleepMs: async () => {} },
      },
    });
    t.after(() => started.close());

    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `v21-p101-${tc.name}`,
      method: 'tools/call',
      params: { name: 'shopify_send_order_invoice', arguments: { order_id: '5001' } },
    });
    assert.equal(res.json.result.isError, true, tc.name);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, tc.expectedCode, tc.name);
    assert.equal(fetchCalls, 1, `${tc.name}: non-idempotent mutation must NOT retry without strict pre-execution evidence`);
  }

  // 3. Positive control: HTTP 429 with strict pre-execution THROTTLED (actualQueryCost: 0, no path, no data) retries cleanly
  let preExec429Calls = 0;
  const preExec429Sleeps: number[] = [];
  const preExec429Stub = await startStubHttpServer(() => {
    preExec429Calls += 1;
    if (preExec429Calls === 1) {
      return {
        status: 429,
        headers: { 'retry-after': '0' },
        body: {
          data: null,
          errors: [
            {
              message: 'Throttled',
              extensions: {
                code: 'THROTTLED',
                cost: {
                  actualQueryCost: 0,
                  requestedQueryCost: 55,
                  throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 50, restoreRate: 100 },
                },
              },
            },
          ],
        },
      };
    }
    return {
      status: 200,
      body: {
        data: { orderInvoiceSend: { order: { id: 'gid://shopify/Order/5001' }, userErrors: [] } },
      },
    };
  });
  t.after(() => preExec429Stub.close());

  const preExecCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'v21-p101-preexec-429.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_v21_p101',
    SHOPIFY_API_BASE_URL: preExec429Stub.url,
  });
  const preExecServer = await startCommerceMcpServer({
    ...preExecCfg,
    providers: {
      ...preExecCfg.providers,
      shopify: {
        ...preExecCfg.providers.shopify!,
        sleepMs: async ms => {
          preExec429Sleeps.push(ms);
        },
      },
    },
  });
  t.after(() => preExecServer.close());

  const preExecRes = await mcpRpc(preExecServer.url, token, {
    jsonrpc: '2.0',
    id: 'v21-p101-preexec-429-ok',
    method: 'tools/call',
    params: { name: 'shopify_send_order_invoice', arguments: { order_id: '5001' } },
  });
  assert.equal(preExecRes.json.result.isError, false, JSON.stringify(preExecRes.json.result));
  assert.equal(preExec429Calls, 2);
  assert.deepEqual(preExec429Sleeps, [50]);

  // 4. Positive control: read-only query honors opaque HTTP 429 Retry-After cleanly
  let read429Calls = 0;
  const read429Sleeps: number[] = [];
  const read429Stub = await startStubHttpServer(() => {
    read429Calls += 1;
    if (read429Calls === 1) {
      return { status: 429, headers: { 'retry-after': '0.02' }, body: 'rate limited at edge' };
    }
    return {
      status: 200,
      body: {
        data: {
          product: { id: 'gid://shopify/Product/42', title: 'Widget', handle: 'widget', status: 'ACTIVE', tags: [] },
        },
      },
    };
  });
  t.after(() => read429Stub.close());

  const readCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'v21-p101-read-429.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_v21_p101',
    SHOPIFY_API_BASE_URL: read429Stub.url,
  });
  const readServer = await startCommerceMcpServer({
    ...readCfg,
    providers: {
      ...readCfg.providers,
      shopify: {
        ...readCfg.providers.shopify!,
        sleepMs: async ms => {
          read429Sleeps.push(ms);
        },
      },
    },
  });
  t.after(() => readServer.close());

  const readRes = await mcpRpc(readServer.url, token, {
    jsonrpc: '2.0',
    id: 'v21-p101-read-429-ok',
    method: 'tools/call',
    params: { name: 'shopify_get_product', arguments: { product_id: '42' } },
  });
  assert.equal(readRes.json.result.isError, false, JSON.stringify(readRes.json.result));
  assert.equal(read429Calls, 2);
  assert.deepEqual(read429Sleeps, [20]);
});

test('V21-P1-06: Shopify 257-char cursors round-trip across get_{order,product,inventory}_data and 4097-byte trailing-space cursors are rejected without trimming', async (t) => {
  const cursor257 = `eyJsYXN0X2lkIjoxfQ_${'a'.repeat(238)}`;
  assert.equal(cursor257.length, 257);
  const spacedCursor = ` ${'k'.repeat(255)} `;
  assert.equal(spacedCursor.length, 257);
  const cursor4097WithTrailingSpace = `${'a'.repeat(4096)} `;
  assert.equal(Buffer.byteLength(cursor4097WithTrailingSpace, 'utf8'), 4097);

  const observedAfterVars: Record<string, string | undefined> = {};
  const stub = await startStubHttpServer(req => {
    const parsed = JSON.parse(req.body) as { query: string; variables?: Record<string, unknown> };
    const after = typeof parsed.variables?.after === 'string' ? parsed.variables.after : undefined;
    if (parsed.query.includes('GetOrderData')) {
      observedAfterVars.shopify_get_order_data = after;
      return {
        body: {
          data: {
            orders: {
              edges: [{
                node: {
                  id: 'gid://shopify/Order/5001',
                  name: '#5001',
                  email: 'a@b.test',
                  tags: [],
                  createdAt: '2026-01-01T00:00:00Z',
                  displayFulfillmentStatus: 'UNFULFILLED',
                  displayFinancialStatus: 'PAID',
                  currentTotalPriceSet: { shopMoney: { amount: '12.34', currencyCode: 'USD' } },
                },
              }],
              pageInfo: { hasNextPage: true, endCursor: cursor257 },
            },
          },
        },
      };
    }
    if (parsed.query.includes('GetProductData')) {
      observedAfterVars.shopify_get_product_data = after;
      return {
        body: {
          data: {
            products: {
              edges: [{
                node: {
                  id: 'gid://shopify/Product/6001',
                  title: 'Espresso',
                  handle: 'espresso',
                  status: 'ACTIVE',
                  totalInventory: 10,
                  tags: [],
                  vendor: 'Archway',
                  productType: 'Coffee',
                },
              }],
              pageInfo: { hasNextPage: true, endCursor: cursor257 },
            },
          },
        },
      };
    }
    if (parsed.query.includes('GetInventoryData')) {
      observedAfterVars.shopify_get_inventory_data = after;
      return {
        body: {
          data: {
            inventoryItems: {
              edges: [{
                node: {
                  id: 'gid://shopify/InventoryItem/7001',
                  sku: 'SKU-7001',
                  tracked: true,
                  inventoryLevels: {
                    edges: [{
                      node: {
                        id: 'gid://shopify/InventoryLevel/1',
                        location: { id: 'gid://shopify/Location/101', name: 'PDX' },
                        quantities: [{ name: 'available', quantity: 5 }],
                      },
                    }],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              }],
              pageInfo: { hasNextPage: true, endCursor: cursor257 },
            },
          },
        },
      };
    }
    if (parsed.query.includes('ListOrders')) {
      observedAfterVars.shopify_list_orders = after;
      return {
        body: {
          data: {
            orders: {
              edges: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }
    throw new Error(`Unexpected Shopify query: ${parsed.query}`);
  });
  t.after(() => stub.close());

  const token = 'v21-p106-shopify-cursor-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'v21-p106.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_v21_p106',
    SHOPIFY_API_BASE_URL: stub.url,
  }));
  t.after(() => started.close());

  // 1. 257-char cursor passes output schema validation AND next-page input schema validation on all 3 tools
  for (const toolName of ['shopify_get_order_data', 'shopify_get_product_data', 'shopify_get_inventory_data'] as const) {
    const schema = top25ByName.get(toolName)!;
    const page1 = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `${toolName}-p1`,
      method: 'tools/call',
      params: { name: toolName, arguments: { max_items: 1 } },
    });
    assert.equal(page1.json.result.isError, false, JSON.stringify(page1.json.result));
    const out1 = page1.json.result.structuredContent as { end_cursor: string | null };
    assert.equal(out1.end_cursor, cursor257);
    assert.equal(matchesJsonSchema(out1, schema.outputSchema!), true, `${toolName} outputSchema with 257-char end_cursor`);

    const page2Args = { max_items: 1, after: out1.end_cursor };
    assert.equal(matchesJsonSchema(page2Args, schema.inputSchema), true, `${toolName} inputSchema with 257-char after`);
    const page2 = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `${toolName}-p2`,
      method: 'tools/call',
      params: { name: toolName, arguments: page2Args },
    });
    assert.equal(page2.json.result.isError, false, JSON.stringify(page2.json.result));
    assert.equal(observedAfterVars[toolName], cursor257);
  }

  // 2. Direct handler invocation (bypassing MCP schema maxLength) MUST reject 4,097-byte trailing-space cursor BEFORE any trim
  const shopifyHandlers = createShopifyHandlers({
    shopDomain: 'v21-p106.myshopify.com',
    accessToken: 'shpat_v21_p106',
    apiVersion: '2026-10',
    baseUrl: stub.url,
  });
  const reqCountBeforeReject = stub.requests.length;
  await assert.rejects(
    () => shopifyHandlers.shopify_list_orders!({ cursor: cursor4097WithTrailingSpace }, makeToolCtx(fetch)),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'INVALID_ARGUMENTS',
  );
  for (const toolName of ['shopify_get_order_data', 'shopify_get_product_data', 'shopify_get_inventory_data'] as const) {
    await assert.rejects(
      () => shopifyHandlers[toolName]!({ after: cursor4097WithTrailingSpace }, makeToolCtx(fetch)),
      (err: unknown) => err instanceof CommerceMcpError && err.code === 'INVALID_ARGUMENTS',
    );
  }
  assert.equal(stub.requests.length, reqCountBeforeReject, '4097-byte trailing-space cursor must never hit upstream');

  // 3. Opaque cursor with leading/trailing spaces (<= 4096 bytes) is forwarded verbatim without trimming
  await shopifyHandlers.shopify_list_orders!({ cursor: spacedCursor }, makeToolCtx(fetch));
  assert.equal(observedAfterVars.shopify_list_orders, spacedCursor, 'opaque cursor must never be trimmed');

  // 4. Upstream >4096-byte endCursor on shopify_get_order_data rejects with UPSTREAM_ERROR
  const hugeEndCursorStub = await startStubHttpServer(() => ({
    body: {
      data: {
        orders: {
          edges: [],
          pageInfo: { hasNextPage: true, endCursor: '€'.repeat(1366) },
        },
      },
    },
  }));
  t.after(() => hugeEndCursorStub.close());
  const hugeHandlers = createShopifyHandlers({
    shopDomain: 'v21-p106-huge.myshopify.com',
    accessToken: 'shpat_v21_p106',
    apiVersion: '2026-10',
    baseUrl: hugeEndCursorStub.url,
  });
  await assert.rejects(
    () => hugeHandlers.shopify_get_order_data!({ max_items: 1 }, makeToolCtx(fetch)),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_ERROR',
  );

  // 5. HubSpot also rejects 4097-byte trailing-space cursor BEFORE any trimming (zero upstream requests)
  let hubspotFetchCalls = 0;
  const hubspotRegistry = buildCommerceToolRegistry(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    HUBSPOT_ACCESS_TOKEN: 'hs_v21_tok',
    HUBSPOT_API_BASE_URL: 'https://api.hubapi.com',
  }));
  const hsCtx = makeToolCtx(async () => {
    hubspotFetchCalls += 1;
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  });
  for (const hsTool of ['hubspot_search_contacts', 'hubspot_list_deals'] as const) {
    await assert.rejects(
      () => hubspotRegistry.tools.get(hsTool)!.execute({ cursor: cursor4097WithTrailingSpace }, hsCtx),
      (err: unknown) => err instanceof CommerceMcpError && err.code === 'INVALID_ARGUMENTS',
    );
  }
  assert.equal(hubspotFetchCalls, 0);
});

test('V21-P2-03: Postgres cancellation rejects promptly (<100ms) with UPSTREAM_TIMEOUT and release(true) when ROLLBACK stalls', async () => {
  // 1. Controlled stalled-ROLLBACK fixture + abort signal on executeReadOnlySql AND postgres_query_readonly
  for (const mode of ['executeReadOnlySql', 'postgres_query_readonly'] as const) {
    let rollbackStarted!: () => void;
    const rollbackStartedPromise = new Promise<void>(resolve => {
      rollbackStarted = resolve;
    });
    let releaseStalledRollback!: () => void;
    const releaseArgs: Array<boolean | Error | undefined> = [];
    const stalledRollbackPool = {
      async connect() {
        return {
          query(sql: string) {
            if (sql.startsWith('BEGIN') || sql.startsWith('SET LOCAL')) {
              return Promise.resolve({ rows: [] });
            }
            if (sql === 'ROLLBACK') {
              rollbackStarted();
              return new Promise<pg.QueryResult>(() => {
                // Intentionally hangs until manually released
              }).finally(() => {});
            }
            return Promise.resolve({ rows: [{ id: 'row_1', __archway_cursor_id: 'row_1' }] });
          },
          release(destroy?: boolean | Error) {
            releaseArgs.push(destroy);
            releaseStalledRollback?.();
          },
        };
      },
    } as unknown as pg.Pool;

    let releaseCount = 0;
    releaseStalledRollback = () => {
      releaseCount += 1;
    };

    const ac = new AbortController();
    const pgHandlers = createPostgresHandlers({ connectionString: 'postgres://mock/ro' }, stalledRollbackPool);
    const callPromise = mode === 'executeReadOnlySql'
      ? executeReadOnlySql(stalledRollbackPool, 'SELECT 1 AS id', [], {
          signal: ac.signal,
          timeoutMs: 5_000,
          maxResponseBytes: 65_536,
        })
      : pgHandlers.postgres_query_readonly!(
          { view_name: 'orders_ro', limit: 10 },
          makeToolCtx(fetch, { signal: ac.signal, timeoutMs: 5_000 }),
        );

    await rollbackStartedPromise;
    const abortStartedAt = performance.now();
    ac.abort();

    await assert.rejects(
      () => callPromise,
      (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_TIMEOUT',
    );
    const abortElapsedMs = performance.now() - abortStartedAt;
    assert.ok(abortElapsedMs < 100, `${mode}: stalled ROLLBACK abort must reject in <100ms (elapsed=${abortElapsedMs.toFixed(1)}ms)`);
    assert.deepEqual(releaseArgs, [true], `${mode}: must destroy client via release(true) exactly once`);
    assert.equal(releaseCount, 1);
  }

  // 2. Stalled ROLLBACK without abort signal bounds cleanup timeout (<=250ms) and destroys client
  let resolveNeverRollback!: (val: { rows: unknown[] }) => void;
  const timeoutReleaseArgs: Array<boolean | Error | undefined> = [];
  const hangingRollbackPool = {
    async connect() {
      return {
        query(sql: string) {
          if (sql === 'ROLLBACK') {
            return new Promise<{ rows: unknown[] }>(resolve => {
              resolveNeverRollback = resolve;
            });
          }
          if (sql.startsWith('BEGIN') || sql.startsWith('SET LOCAL')) {
            return Promise.resolve({ rows: [] });
          }
          return Promise.resolve({ rows: [{ id: 'row_ok' }] });
        },
        release(destroy?: boolean | Error) {
          timeoutReleaseArgs.push(destroy);
        },
      };
    },
  } as unknown as pg.Pool;

  const startedAt = performance.now();
  const rows = await executeReadOnlySql(hangingRollbackPool, 'SELECT 1 AS id', [], {
    signal: new AbortController().signal,
    timeoutMs: 5_000,
    maxResponseBytes: 65_536,
  });
  const elapsedMs = performance.now() - startedAt;
  assert.deepEqual(rows, [{ id: 'row_ok' }]);
  assert.deepEqual(timeoutReleaseArgs, [true]);
  assert.ok(elapsedMs >= 200 && elapsedMs < 1_000, `bounded rollback cleanup expected ~250ms (elapsed=${elapsedMs.toFixed(1)}ms)`);
  // Manually resolve stalled promise afterward to verify no double-release or unhandled rejection
  resolveNeverRollback({ rows: [] });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(timeoutReleaseArgs, [true]);
});

test('V21-P2-04: Shopify deadlines and OAuth TTL use monotonic performance.now() unaffected by backward Date.now() jumps, while Retry-After HTTP-date uses wall clock', async (t) => {
  // 1. Astra exact counterexample with real default monotonic performance.now():
  //    100ms budget, 80ms elapsed, 50ms poll delay, while Date.now() jumps backward by 5,000ms -> STILL UPSTREAM_TIMEOUT
  const originalDateNow = Date.now;
  let wallClockOffsetMs = 0;
  let pollQueries = 0;
  const wallJumpStub = await startStubHttpServer(async req => {
    const parsed = JSON.parse(req.body) as { query: string };
    if (parsed.query.includes('orderCancel')) {
      await new Promise(resolve => setTimeout(resolve, 80));
      wallClockOffsetMs = -5_000;
      return {
        body: {
          data: { orderCancel: { job: { id: 'gid://shopify/Job/999', done: false }, orderCancelUserErrors: [] } },
        },
      };
    }
    pollQueries += 1;
    return { body: { data: { job: { id: 'gid://shopify/Job/999', done: true } } } };
  });
  t.after(() => wallJumpStub.close());

  Date.now = () => originalDateNow() + wallClockOffsetMs;
  try {
    const handlers = createShopifyHandlers({
      shopDomain: 'v21-p204-wall-jump.myshopify.com',
      accessToken: 'shpat_v21_p204',
      apiVersion: '2026-10',
      baseUrl: wallJumpStub.url,
      jobPollDelayMs: 50,
    });
    await assert.rejects(
      () =>
        handlers.shopify_cancel_order!(
          { order_id: '5001', reason: 'CUSTOMER' },
          makeToolCtx(fetch, { timeoutMs: 100 }),
        ),
      (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_TIMEOUT',
    );
    assert.equal(pollQueries, 0, 'backward Date.now() jump must NOT grant extra poll budget');
  } finally {
    Date.now = originalDateNow;
  }

  // 2. Deterministic clock separation: monotonicNowMs (small uptime ms) governs deadline while wall-clock nowMs parses RFC 9110 HTTP-date Retry-After
  let monoMs = 100;
  const wallMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  let date429Calls = 0;
  const recordedSleeps: number[] = [];
  const httpDateStub = await startStubHttpServer(() => {
    date429Calls += 1;
    if (date429Calls === 1) {
      return {
        status: 429,
        headers: { 'retry-after': 'Wed, 01 Jul 2026 12:00:01 GMT' },
        body: 'rate limited',
      };
    }
    return {
      status: 200,
      body: {
        data: { product: { id: 'gid://shopify/Product/42', title: 'Widget', handle: 'widget', status: 'ACTIVE', tags: [] } },
      },
    };
  });
  t.after(() => httpDateStub.close());

  const sepHandlers = createShopifyHandlers({
    shopDomain: 'v21-p204-http-date.myshopify.com',
    accessToken: 'shpat_v21_p204_date',
    apiVersion: '2026-10',
    baseUrl: httpDateStub.url,
    monotonicNowMs: () => monoMs,
    nowMs: () => wallMs,
    sleepMs: async ms => {
      recordedSleeps.push(ms);
      monoMs += ms;
    },
  });
  const productRes = await sepHandlers.shopify_get_product!(
    { product_id: '42' },
    makeToolCtx(fetch, { timeoutMs: 5_000 }),
  );
  assert.equal(productRes.product_id, '42');
  assert.equal(date429Calls, 2);
  assert.deepEqual(recordedSleeps, [1_000], 'Retry-After HTTP-date must compute delta against wall clock, not monotonic uptime');

  // 3. OAuth token expiry uses monotonic clock, unaffected by backward wall-clock Date.now() / nowMs() jumps
  let oauthMonoMs = 1_000;
  let oauthWallMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  let oauthExchanges = 0;
  const oauthClockStub = await startStubHttpServer(req => {
    if (req.url === '/admin/oauth/access_token') {
      oauthExchanges += 1;
      return { body: { access_token: `shpat_mono_${oauthExchanges}`, expires_in: 60 } };
    }
    return {
      body: {
        data: { product: { id: 'gid://shopify/Product/42', title: 'Widget', handle: 'widget', status: 'ACTIVE', tags: [] } },
      },
    };
  });
  t.after(() => oauthClockStub.close());

  const oauthHandlers = createShopifyHandlers({
    shopDomain: 'v21-p204-oauth.myshopify.com',
    clientId: 'cid_mono',
    clientSecret: 'csec_mono',
    apiVersion: '2026-10',
    baseUrl: oauthClockStub.url,
    monotonicNowMs: () => oauthMonoMs,
    nowMs: () => oauthWallMs,
  });
  await oauthHandlers.shopify_get_product!({ product_id: '42' }, makeToolCtx(fetch));
  assert.equal(oauthExchanges, 1);

  // Advance monotonic clock past 60s expiry while wall clock jumps backward by 1 hour -> MUST refresh token!
  oauthMonoMs += 61_000;
  oauthWallMs -= 3_600_000;
  await oauthHandlers.shopify_get_product!({ product_id: '42' }, makeToolCtx(fetch));
  assert.equal(oauthExchanges, 2, 'backward wall-clock jump must NOT prevent monotonic OAuth token refresh');
});

test('V21-P2-05: ShipStation strictly validates canonical positive safe-integer page cursors (1..1_000_000) without precision loss or Infinity', async (t) => {
  let fetchCalls = 0;
  const ssStub = await startStubHttpServer(req => {
    fetchCalls += 1;
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const page = parsed.searchParams.get('page') ?? '1';
    if (page === '1000000') {
      return {
        body: {
          page: 1_000_000,
          pages: 1_000_000,
          orders: [{ orderId: 901, orderNumber: 'ORD-MAX', orderDate: '2026-06-01T00:00:00Z' }],
        },
      };
    }
    if (page === '999999') {
      // Upstream claims out-of-range next page > 1_000_000 -> must reject with UPSTREAM_ERROR
      return {
        body: {
          page: 1_000_000,
          pages: 1_000_001,
          orders: [{ orderId: 902, orderNumber: 'ORD-OVER', orderDate: '2026-06-01T00:00:00Z' }],
        },
      };
    }
    return {
      body: {
        page: Number(page),
        pages: Number(page) + 1,
        orders: [{ orderId: 101, orderNumber: `ORD-P${page}`, orderDate: '2026-06-01T00:00:00Z' }],
      },
    };
  });
  t.after(() => ssStub.close());

  const token = 'v21-p205-shipstation-cursor-token-0123456789';
  const started = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHIPSTATION_API_KEY: 'ss_key_v21',
    SHIPSTATION_API_SECRET: 'ss_secret_v21',
    SHIPSTATION_API_BASE_URL: ssStub.url,
  }));
  t.after(() => started.close());

  const digits309 = `1${'0'.repeat(308)}`;
  assert.equal(digits309.length, 309);
  const badCursors = [
    '9007199254740993',
    digits309,
    '1000001',
    '0',
    '-1',
    '01',
    '0002',
    ' 2 ',
    '1e2',
    'abc',
  ];
  for (const badCursor of badCursors) {
    const res = await mcpRpc(started.url, token, {
      jsonrpc: '2.0',
      id: `ss-bad-${badCursor.slice(0, 12)}`,
      method: 'tools/call',
      params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor: badCursor } },
    });
    assert.equal(res.json.result.isError, true, `expected INVALID_ARGUMENTS for "${badCursor.slice(0, 24)}"`);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'INVALID_ARGUMENTS', `cursor "${badCursor.slice(0, 24)}"`);
  }
  assert.equal(fetchCalls, 0, 'invalid ShipStation cursors MUST be rejected before any upstream fetch');

  // Valid canonical positive integer page cursors succeed
  const okPage1 = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'ss-ok-1',
    method: 'tools/call',
    params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor: '1' } },
  });
  assert.equal(okPage1.json.result.isError, false, JSON.stringify(okPage1.json.result));
  assert.equal(okPage1.json.result.structuredContent.next_cursor, '2');

  const okMax = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'ss-ok-max',
    method: 'tools/call',
    params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor: '1000000' } },
  });
  assert.equal(okMax.json.result.isError, false, JSON.stringify(okMax.json.result));
  assert.equal(okMax.json.result.structuredContent.next_cursor, undefined);

  // Upstream out-of-range next page (> 1_000_000) is rejected with UPSTREAM_ERROR
  const overNext = await mcpRpc(started.url, token, {
    jsonrpc: '2.0',
    id: 'ss-over-next',
    method: 'tools/call',
    params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor: '999999' } },
  });
  assert.equal(overNext.json.result.isError, true);
  assert.equal(JSON.parse(overNext.json.result.content[0].text).code, 'UPSTREAM_ERROR');
});

// =============================================================================
// Part 6: Astra v22 Regression Coverage (V22-P1-05, V22-P2-03, V22-P2-04, V22-P2-05)
// =============================================================================

test('V22-P1-05: Shopify mutation retries require affirmative zero-cost evidence across HTTP 200 and HTTP 429 while reads retry with unknown cost', async (t) => {
  // 1. Exhaustive 3-state executionCostState parser matrix
  assert.equal(parseShopifyGraphqlCostEvidence({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] }).executionCostState, 'unknown');
  assert.equal(parseShopifyGraphqlCostEvidence({ extensions: { cost: {} } }).executionCostState, 'unknown');
  assert.equal(parseShopifyGraphqlCostEvidence({ extensions: { cost: { actualQueryCost: null } } }).executionCostState, 'unknown');
  assert.equal(parseShopifyGraphqlCostEvidence({ extensions: { cost: null } }).executionCostState, 'unknown');
  assert.equal(parseShopifyGraphqlCostEvidence({ extensions: { cost: { actualQueryCost: 0 } } }).executionCostState, 'zero');
  assert.equal(
    parseShopifyGraphqlCostEvidence({
      extensions: { cost: { actualQueryCost: null } },
      errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED', cost: { actualQueryCost: 0 } } }],
    }).executionCostState,
    'zero',
  );
  assert.equal(parseShopifyGraphqlCostEvidence({ extensions: { cost: { actualQueryCost: 1 } } }).executionCostState, 'positive');
  assert.equal(parseShopifyGraphqlCostEvidence({ extensions: { cost: { actualQueryCost: -1 } } }).executionCostState, 'positive');
  assert.equal(parseShopifyGraphqlCostEvidence({ extensions: { cost: { actualQueryCost: -0 } } }).executionCostState, 'positive');
  assert.equal(parseShopifyGraphqlCostEvidence({ extensions: { cost: { actualQueryCost: Number.NaN } } }).executionCostState, 'positive');
  assert.equal(parseShopifyGraphqlCostEvidence({ extensions: { cost: { actualQueryCost: Number.POSITIVE_INFINITY } } }).executionCostState, 'positive');
  assert.equal(parseShopifyGraphqlCostEvidence({ extensions: { cost: { actualQueryCost: '0' } } }).executionCostState, 'positive');
  assert.equal(parseShopifyGraphqlCostEvidence({ extensions: { cost: 'invalid' } }).executionCostState, 'positive');
  assert.equal(
    parseShopifyGraphqlCostEvidence({
      extensions: { cost: { actualQueryCost: 0 } },
      errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED', cost: { actualQueryCost: 2 } } }],
    }).executionCostState,
    'positive',
  );

  // 2. Non-idempotent mutation (shopify_send_order_invoice) MUST NOT retry on HTTP 200 OR HTTP 429
  //    when extensions.cost is absent, actualQueryCost is absent, or actualQueryCost is null
  const token = 'v22-p105-zero-cost-token-0123456789';
  const unknownCostBodies: ReadonlyArray<{ readonly name: string; readonly body: Record<string, unknown> }> = [
    {
      name: 'missing-extensions-cost',
      body: { data: null, errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] },
    },
    {
      name: 'missing-actual-query-cost',
      body: {
        data: null,
        errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
        extensions: {
          cost: {
            requestedQueryCost: 55,
            throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 50, restoreRate: 100 },
          },
        },
      },
    },
    {
      name: 'null-actual-query-cost',
      body: {
        data: null,
        errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
        extensions: {
          cost: {
            requestedQueryCost: 55,
            actualQueryCost: null,
            throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 50, restoreRate: 100 },
          },
        },
      },
    },
  ];

  for (const status of [200, 429] as const) {
    for (const tc of unknownCostBodies) {
      let mutCalls = 0;
      const mutStub = await startStubHttpServer(() => {
        mutCalls += 1;
        return {
          status,
          ...(status === 429 ? { headers: { 'retry-after': '0' } } : {}),
          body: tc.body,
        };
      });
      t.after(() => mutStub.close());

      const baseCfg = loadCommerceMcpConfigFromEnv({
        HOST: '127.0.0.1',
        PORT: '0',
        COMMERCE_MCP_TOKEN: token,
        SHOPIFY_SHOP_DOMAIN: `v22-p105-mut-${status}-${tc.name}.myshopify.com`,
        SHOPIFY_ACCESS_TOKEN: 'shpat_v22_p105',
        SHOPIFY_API_BASE_URL: mutStub.url,
      });
      const srv = await startCommerceMcpServer({
        ...baseCfg,
        providers: { ...baseCfg.providers, shopify: { ...baseCfg.providers.shopify!, sleepMs: async () => {} } },
      });
      t.after(() => srv.close());

      const mutRes = await mcpRpc(srv.url, token, {
        jsonrpc: '2.0',
        id: `mut-${status}-${tc.name}`,
        method: 'tools/call',
        params: { name: 'shopify_send_order_invoice', arguments: { order_id: '5001' } },
      });
      assert.equal(mutRes.json.result.isError, true, `${status} ${tc.name}`);
      assert.equal(JSON.parse(mutRes.json.result.content[0].text).code, 'UPSTREAM_GRAPHQL_ERROR', `${status} ${tc.name}`);
      assert.equal(mutCalls, 1, `HTTP ${status} ${tc.name}: mutation MUST NOT retry without affirmative actualQueryCost === 0`);

      // Same payload on a read query MUST retry cleanly and succeed on attempt 2
      let readCalls = 0;
      const readStub = await startStubHttpServer(() => {
        readCalls += 1;
        if (readCalls === 1) {
          return {
            status,
            ...(status === 429 ? { headers: { 'retry-after': '0' } } : {}),
            body: tc.body,
          };
        }
        return {
          status: 200,
          body: {
            data: { product: { id: 'gid://shopify/Product/42', title: 'Widget', handle: 'widget', status: 'ACTIVE', tags: [] } },
          },
        };
      });
      t.after(() => readStub.close());

      const readBaseCfg = loadCommerceMcpConfigFromEnv({
        HOST: '127.0.0.1',
        PORT: '0',
        COMMERCE_MCP_TOKEN: token,
        SHOPIFY_SHOP_DOMAIN: `v22-p105-read-${status}-${tc.name}.myshopify.com`,
        SHOPIFY_ACCESS_TOKEN: 'shpat_v22_p105',
        SHOPIFY_API_BASE_URL: readStub.url,
      });
      const readSrv = await startCommerceMcpServer({
        ...readBaseCfg,
        providers: { ...readBaseCfg.providers, shopify: { ...readBaseCfg.providers.shopify!, sleepMs: async () => {} } },
      });
      t.after(() => readSrv.close());

      const readRes = await mcpRpc(readSrv.url, token, {
        jsonrpc: '2.0',
        id: `read-${status}-${tc.name}`,
        method: 'tools/call',
        params: { name: 'shopify_get_product', arguments: { product_id: '42' } },
      });
      assert.equal(readRes.json.result.isError, false, `${status} ${tc.name}: ${JSON.stringify(readRes.json.result)}`);
      assert.equal(readCalls, 2, `HTTP ${status} ${tc.name}: read query MUST retry cleanly`);
    }
  }
});

test('V22-P2-03: UTF-8 byte-length schema/runtime parity, internal Shopify pagination cursors, and whitespace-only response cursors', async (t) => {
  const accented4096 = 'é'.repeat(2048); // 2048 chars, 4096 UTF-8 bytes (exact limit)
  const accented4098 = 'é'.repeat(2049); // 2049 chars (< 4096), 4098 UTF-8 bytes (> 4096)
  const spaces4097 = ' '.repeat(4097);
  const validSpacedCursor = '   tok_keep_spaces   ';
  assert.equal(Buffer.byteLength(accented4096, 'utf8'), 4096);
  assert.equal(Buffer.byteLength(accented4098, 'utf8'), 4098);
  assert.equal(Buffer.byteLength(spaces4097, 'utf8'), 4097);

  // 1. Direct JSON Schema AND runtime MCP reject 2049 'é' (4098 UTF-8 bytes) for all 3 Shopify data tools
  let shopifyReqs = 0;
  let foInternalPage1Reqs = 0;
  let foInternalPage2Reqs = 0;
  let invInternalPage1Reqs = 0;
  let invInternalPage2Reqs = 0;

  const stub = await startStubHttpServer(req => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (parsed.pathname === '/shopify/admin/api/2026-10/graphql.json') {
      shopifyReqs += 1;
      const body = JSON.parse(req.body) as { query: string; variables?: Record<string, unknown> };
      const q = body.query;
      if (q.includes('GetOrderData')) {
        const filter = String(body.variables?.query ?? '');
        return {
          body: {
            data: {
              orders: {
                edges: [],
                pageInfo: { hasNextPage: true, endCursor: filter === 'over' ? accented4098 : accented4096 },
              },
            },
          },
        };
      }
      if (q.includes('GetProductData')) {
        const filter = String(body.variables?.query ?? '');
        return {
          body: {
            data: {
              products: {
                edges: [],
                pageInfo: { hasNextPage: true, endCursor: filter === 'over' ? accented4098 : accented4096 },
              },
            },
          },
        };
      }
      if (q.includes('GetInventoryData')) {
        const filter = String(body.variables?.query ?? '');
        if (filter === 'internal-over-p1') {
          invInternalPage1Reqs += 1;
          return {
            body: {
              data: {
                inventoryItems: {
                  edges: [
                    {
                      node: {
                        id: 'gid://shopify/InventoryItem/9001',
                        sku: 'SKU-OVER-P1',
                        tracked: true,
                        inventoryLevels: {
                          edges: [{ node: { id: 'gid://shopify/InventoryLevel/1', location: { id: 'gid://shopify/Location/1', name: 'WH1' }, quantities: [{ name: 'available', quantity: 5 }] } }],
                          pageInfo: { hasNextPage: true, endCursor: accented4098 },
                        },
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          };
        }
        if (filter === 'internal-over-p2') {
          invInternalPage2Reqs += 1;
          return {
            body: {
              data: {
                inventoryItems: {
                  edges: [
                    {
                      node: {
                        id: 'gid://shopify/InventoryItem/9002',
                        sku: 'SKU-OVER-P2',
                        tracked: true,
                        inventoryLevels: {
                          edges: [{ node: { id: 'gid://shopify/InventoryLevel/1', location: { id: 'gid://shopify/Location/1', name: 'WH1' }, quantities: [{ name: 'available', quantity: 5 }] } }],
                          pageInfo: { hasNextPage: true, endCursor: 'lvl_page_1_ok' },
                        },
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          };
        }
        return {
          body: {
            data: {
              inventoryItems: {
                edges: [],
                pageInfo: { hasNextPage: true, endCursor: filter === 'over' ? accented4098 : accented4096 },
              },
            },
          },
        };
      }
      if (q.includes('GetInventoryItemLevels')) {
        invInternalPage2Reqs += 1;
        return {
          body: {
            data: {
              inventoryItem: {
                id: String(body.variables?.id ?? ''),
                inventoryLevels: {
                  nodes: [{ id: 'gid://shopify/InventoryLevel/2', location: { id: 'gid://shopify/Location/2', name: 'WH2' }, quantities: [{ name: 'available', quantity: 3 }] }],
                  pageInfo: { hasNextPage: true, endCursor: accented4098 },
                },
              },
            },
          },
        };
      }
      if (q.includes('GetOrder(')) {
        const orderId = String(body.variables?.id ?? '');
        if (orderId.endsWith('/9101')) {
          foInternalPage1Reqs += 1;
          return {
            body: {
              data: {
                order: {
                  id: 'gid://shopify/Order/9101',
                  name: '#9101',
                  displayFulfillmentStatus: 'UNFULFILLED',
                  displayFinancialStatus: 'PAID',
                  currentTotalPriceSet: { shopMoney: { amount: '10.00', currencyCode: 'USD' } },
                  tags: [],
                  fulfillmentOrders: {
                    nodes: [{ id: 'gid://shopify/FulfillmentOrder/1', status: 'OPEN' }],
                    pageInfo: { hasNextPage: true, endCursor: accented4098 },
                  },
                  transactions: [],
                },
              },
            },
          };
        }
        if (orderId.endsWith('/9102')) {
          foInternalPage2Reqs += 1;
          return {
            body: {
              data: {
                order: {
                  id: 'gid://shopify/Order/9102',
                  name: '#9102',
                  displayFulfillmentStatus: 'UNFULFILLED',
                  displayFinancialStatus: 'PAID',
                  currentTotalPriceSet: { shopMoney: { amount: '10.00', currencyCode: 'USD' } },
                  tags: [],
                  fulfillmentOrders: {
                    nodes: [{ id: 'gid://shopify/FulfillmentOrder/1', status: 'OPEN' }],
                    pageInfo: { hasNextPage: true, endCursor: 'fo_cursor_1_ok' },
                  },
                  transactions: [],
                },
              },
            },
          };
        }
      }
      if (q.includes('GetOrderFulfillmentOrdersPage')) {
        foInternalPage2Reqs += 1;
        return {
          body: {
            data: {
              order: {
                fulfillmentOrders: {
                  nodes: [{ id: 'gid://shopify/FulfillmentOrder/2', status: 'OPEN' }],
                  pageInfo: { hasNextPage: true, endCursor: accented4098 },
                },
              },
            },
          },
        };
      }
    }
    if (parsed.pathname === '/airtable/v0/app1/OverSpaces') {
      return { body: { records: [{ id: 'rec1', fields: { Name: 'Row 1' } }], offset: spaces4097 } };
    }
    if (parsed.pathname === '/airtable/v0/app1/ValidSpaces') {
      return { body: { records: [{ id: 'rec1', fields: { Name: 'Row 1' } }], offset: validSpacedCursor } };
    }
    if (parsed.pathname === '/jira/rest/api/3/search/jql') {
      const jql = parsed.searchParams.get('jql') ?? '';
      if (jql.includes('"OVERSP"')) {
        return { body: { issues: [{ key: 'OVERSP-1', fields: { summary: 'S' } }], nextPageToken: spaces4097 } };
      }
      if (jql.includes('"OVERSNAKE"')) {
        return { body: { issues: [{ key: 'OVERSNAKE-1', fields: { summary: 'S' } }], next_page_token: spaces4097 } };
      }
      return { body: { issues: [{ key: 'KEEP-1', fields: { summary: 'S' } }], nextPageToken: validSpacedCursor } };
    }
    if (parsed.pathname === '/linear') {
      return {
        body: {
          data: {
            issues: {
              nodes: [{ id: 'lin_1', identifier: 'OPS-1', title: 'Triage' }],
              pageInfo: { hasNextPage: true, endCursor: spaces4097 },
            },
          },
        },
      };
    }
    if (parsed.pathname === '/notion/v1/databases/db1/query') {
      return {
        body: {
          results: [{ id: 'pg_1', title: 'Note' }],
          has_more: true,
          next_cursor: spaces4097,
        },
      };
    }
    if (parsed.pathname === '/webhook/feed') {
      return {
        body: {
          items: [{ id: 'item_1', summary: 'One' }],
          next_cursor: spaces4097,
        },
      };
    }
    throw new Error(`Unexpected URL: ${req.url}`);
  });
  t.after(() => stub.close());

  const token = 'v22-p203-utf8-cursor-token-0123456789';
  const baseCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHOPIFY_SHOP_DOMAIN: 'v22-p203.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_v22_p203',
    SHOPIFY_API_BASE_URL: `${stub.url}/shopify`,
    AIRTABLE_API_KEY: 'pat_v22_p203',
    AIRTABLE_API_BASE_URL: `${stub.url}/airtable`,
    JIRA_BASE_URL: `${stub.url}/jira`,
    JIRA_API_TOKEN: 'jira_v22_p203',
    LINEAR_API_KEY: 'lin_v22_p203',
    LINEAR_API_BASE_URL: `${stub.url}/linear`,
    NOTION_API_KEY: 'ntn_v22_p203',
    NOTION_API_BASE_URL: `${stub.url}/notion`,
    HTTP_WEBHOOK_FEEDS_JSON: JSON.stringify({ ws_feed: `${stub.url}/webhook/feed` }),
  });
  const srv = await startCommerceMcpServer({
    ...baseCfg,
    providers: {
      ...baseCfg.providers,
      http_webhook: { ...baseCfg.providers.http_webhook!, allowLoopbackForTest: true },
    },
  });
  t.after(() => srv.close());

  for (const toolName of ['shopify_get_order_data', 'shopify_get_product_data', 'shopify_get_inventory_data'] as const) {
    const schema = top25ByName.get(toolName)!;
    assert.equal(matchesJsonSchema({ after: accented4098 }, schema.inputSchema), false, `${toolName} schema rejects 4098B`);
    assert.equal(matchesJsonSchema({ after: accented4096 }, schema.inputSchema), true, `${toolName} schema accepts 4096B`);

    const reqsBefore = shopifyReqs;
    const rejectedIn = await mcpRpc(srv.url, token, {
      jsonrpc: '2.0',
      id: `${toolName}-in-over`,
      method: 'tools/call',
      params: { name: toolName, arguments: { after: accented4098 } },
    });
    assert.equal(rejectedIn.json.result.isError, true, `${toolName} runtime rejects 4098B input`);
    assert.equal(JSON.parse(rejectedIn.json.result.content[0].text).code, 'INVALID_ARGUMENTS');
    assert.equal(shopifyReqs, reqsBefore, `${toolName} 4098B input rejected before upstream fetch`);

    const okRoundTrip = await mcpRpc(srv.url, token, {
      jsonrpc: '2.0',
      id: `${toolName}-in-ok`,
      method: 'tools/call',
      params: { name: toolName, arguments: { after: accented4096 } },
    });
    assert.equal(okRoundTrip.json.result.isError, false, JSON.stringify(okRoundTrip.json.result));
    assert.equal(okRoundTrip.json.result.structuredContent.end_cursor, accented4096);

    const rejectedOut = await mcpRpc(srv.url, token, {
      jsonrpc: '2.0',
      id: `${toolName}-out-over`,
      method: 'tools/call',
      params: { name: toolName, arguments: { query: 'over' } },
    });
    assert.equal(rejectedOut.json.result.isError, true, `${toolName} runtime rejects 4098B output`);
    assert.equal(JSON.parse(rejectedOut.json.result.content[0].text).code, 'UPSTREAM_ERROR');
  }

  // 2. Oversized internal fulfillment-order continuation cursor rejected before forwarding (both page 1 and page 2)
  const foOverP1 = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'fo-internal-over-p1',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '9101' } },
  });
  assert.equal(foOverP1.json.result.isError, true);
  assert.equal(JSON.parse(foOverP1.json.result.content[0].text).code, 'UPSTREAM_ERROR');
  assert.equal(foInternalPage1Reqs, 1, 'oversized page-1 fulfillmentOrders endCursor must not trigger page-2 fetch');

  const foOverP2 = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'fo-internal-over-p2',
    method: 'tools/call',
    params: { name: 'shopify_get_order', arguments: { order_id: '9102' } },
  });
  assert.equal(foOverP2.json.result.isError, true);
  assert.equal(JSON.parse(foOverP2.json.result.content[0].text).code, 'UPSTREAM_ERROR');
  assert.equal(foInternalPage2Reqs, 2, 'oversized page-2 fulfillmentOrders endCursor must not trigger page-3 fetch');

  // 3. Oversized internal inventory-level continuation cursor rejected before forwarding (both page 1 and page 2)
  const invOverP1 = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'inv-internal-over-p1',
    method: 'tools/call',
    params: { name: 'shopify_get_inventory_data', arguments: { query: 'internal-over-p1' } },
  });
  assert.equal(invOverP1.json.result.isError, true);
  assert.equal(JSON.parse(invOverP1.json.result.content[0].text).code, 'UPSTREAM_ERROR');
  assert.equal(invInternalPage1Reqs, 1, 'oversized page-1 inventoryLevels endCursor must not trigger page-2 fetch');

  const invOverP2 = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'inv-internal-over-p2',
    method: 'tools/call',
    params: { name: 'shopify_get_inventory_data', arguments: { query: 'internal-over-p2' } },
  });
  assert.equal(invOverP2.json.result.isError, true);
  assert.equal(JSON.parse(invOverP2.json.result.content[0].text).code, 'UPSTREAM_ERROR');
  assert.equal(invInternalPage2Reqs, 2, 'oversized page-2 inventoryLevels endCursor must not trigger page-3 fetch');

  // 4. 4097-space whitespace-only response cursors rejected with UPSTREAM_ERROR across Airtable, Jira, Linear, Notion, and HTTP Webhook
  const overSpaceCalls: ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }> = [
    { name: 'airtable_list_records', args: { base_id: 'app1', table_name: 'OverSpaces' } },
    { name: 'jira_search_issues', args: { project_key: 'OVERSP' } },
    { name: 'jira_search_issues', args: { project_key: 'OVERSNAKE' } },
    { name: 'linear_list_triage_issues', args: { team_id: 'team_1' } },
    { name: 'notion_query_database', args: { database_id: 'db1' } },
    { name: 'http_webhook_fetch_feed', args: { feed_id: 'ws_feed' } },
  ];
  for (const call of overSpaceCalls) {
    const res = await mcpRpc(srv.url, token, {
      jsonrpc: '2.0',
      id: `ws-${call.name}-${JSON.stringify(call.args)}`,
      method: 'tools/call',
      params: { name: call.name, arguments: call.args },
    });
    assert.equal(res.json.result.isError, true, `${call.name} must reject 4097-space cursor`);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'UPSTREAM_ERROR', call.name);
  }

  // Valid tokens with leading/trailing spaces are preserved verbatim without trimming
  const atKeep = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'at-valid-spaces',
    method: 'tools/call',
    params: { name: 'airtable_list_records', arguments: { base_id: 'app1', table_name: 'ValidSpaces' } },
  });
  assert.equal(atKeep.json.result.isError, false);
  assert.equal(atKeep.json.result.structuredContent.next_offset, validSpacedCursor);

  const jiraKeep = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'jira-valid-spaces',
    method: 'tools/call',
    params: { name: 'jira_search_issues', arguments: { project_key: 'KEEP' } },
  });
  assert.equal(jiraKeep.json.result.isError, false);
  assert.equal(jiraKeep.json.result.structuredContent.next_page_token, validSpacedCursor);
});

test('V22-P2-04: ShipStation rejects mismatched/missing upstream page identity and enforces canonical ^[1-9][0-9]*$ cursor schema pattern', async (t) => {
  const ssSchema = top25ByName.get('shipstation_list_awaiting_shipments')!;
  const ghSchema = top25ByName.get('github_list_pull_requests')!;
  assert.equal(matchesJsonSchema({ cursor: '01' }, ssSchema.inputSchema), false, 'ShipStation schema must reject "01"');
  assert.equal(matchesJsonSchema({ shipments: [], next_cursor: '01' }, ssSchema.outputSchema!), false, 'ShipStation output schema must reject "01"');
  assert.equal(matchesJsonSchema({ repo: 'archway/storefront', cursor: '01' }, ghSchema.inputSchema), false, 'GitHub schema must reject "01"');
  assert.equal(matchesJsonSchema({ pull_requests: [], next_cursor: '01' }, ghSchema.outputSchema!), false, 'GitHub output schema must reject "01"');

  let fetchCount = 0;
  let scenario: 'mismatch' | 'missing_page' | 'malformed_page' | 'empty_zero_pages' | 'over_max_page' | 'ok_page_2' = 'mismatch';
  const stub = await startStubHttpServer(() => {
    fetchCount += 1;
    if (scenario === 'mismatch') {
      // Requesting page 2 but upstream echoes page: 1 with pages: 5 -> previously looped page 2 forever!
      return { body: { page: 1, pages: 5, orders: [{ orderId: 101, orderNumber: 'ORD-LOOP', orderDate: '2026-06-01T00:00:00Z' }] } };
    }
    if (scenario === 'missing_page') {
      return { body: { pages: 5, orders: [{ orderId: 102, orderNumber: 'ORD-NOPAGE', orderDate: '2026-06-01T00:00:00Z' }] } };
    }
    if (scenario === 'malformed_page') {
      return { body: { page: '2', pages: 5, orders: [{ orderId: 103, orderNumber: 'ORD-STRPAGE', orderDate: '2026-06-01T00:00:00Z' }] } };
    }
    if (scenario === 'empty_zero_pages') {
      return { body: { page: 1, pages: 0, orders: [] } };
    }
    if (scenario === 'over_max_page') {
      return { body: { page: 1_000_000, pages: 1_000_001, orders: [{ orderId: 104, orderNumber: 'ORD-MAXOVER', orderDate: '2026-06-01T00:00:00Z' }] } };
    }
    return { body: { page: 2, pages: 5, orders: [{ orderId: 105, orderNumber: 'ORD-P2', orderDate: '2026-06-01T00:00:00Z' }] } };
  });
  t.after(() => stub.close());

  const token = 'v22-p204-shipstation-page-id-0123456789';
  const srv = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHIPSTATION_API_KEY: 'ss_k_v22',
    SHIPSTATION_API_SECRET: 'ss_s_v22',
    SHIPSTATION_API_BASE_URL: stub.url,
  }));
  t.after(() => srv.close());

  // 1. "01" rejected at runtime with INVALID_ARGUMENTS before any upstream fetch
  const badZeroOne = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'ss-01',
    method: 'tools/call',
    params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor: '01' } },
  });
  assert.equal(badZeroOne.json.result.isError, true);
  assert.equal(JSON.parse(badZeroOne.json.result.content[0].text).code, 'INVALID_ARGUMENTS');
  assert.equal(fetchCount, 0);

  // 2. Page 2 receiving { page: 1, pages: 5 } throws UPSTREAM_ERROR (zero infinite loop!)
  scenario = 'mismatch';
  const mismatchRes = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'ss-mismatch',
    method: 'tools/call',
    params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor: '2' } },
  });
  assert.equal(mismatchRes.json.result.isError, true);
  assert.equal(JSON.parse(mismatchRes.json.result.content[0].text).code, 'UPSTREAM_ERROR');

  // 3. Missing or malformed page when pages claims more pages exist throws UPSTREAM_ERROR
  for (const nextScenario of ['missing_page', 'malformed_page'] as const) {
    scenario = nextScenario;
    const res = await mcpRpc(srv.url, token, {
      jsonrpc: '2.0',
      id: `ss-${nextScenario}`,
      method: 'tools/call',
      params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor: '1' } },
    });
    assert.equal(res.json.result.isError, true, nextScenario);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'UPSTREAM_ERROR', nextScenario);
  }

  // 4. Out-of-range next page (page 1_000_000 of 1_000_001) throws UPSTREAM_ERROR
  scenario = 'over_max_page';
  const overMaxRes = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'ss-over-max',
    method: 'tools/call',
    params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor: '1000000' } },
  });
  assert.equal(overMaxRes.json.result.isError, true);
  assert.equal(JSON.parse(overMaxRes.json.result.content[0].text).code, 'UPSTREAM_ERROR');

  // 5. Empty zero-page result { page: 1, pages: 0 } and matching page 2 { page: 2, pages: 5 } succeed cleanly
  scenario = 'empty_zero_pages';
  const emptyRes = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'ss-empty-zero-pages',
    method: 'tools/call',
    params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor: '1' } },
  });
  assert.equal(emptyRes.json.result.isError, false, JSON.stringify(emptyRes.json.result));
  assert.deepEqual(emptyRes.json.result.structuredContent, { shipments: [] });

  scenario = 'ok_page_2';
  const okP2 = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'ss-ok-p2',
    method: 'tools/call',
    params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor: '2' } },
  });
  assert.equal(okP2.json.result.isError, false, JSON.stringify(okP2.json.result));
  assert.equal(okP2.json.result.structuredContent.next_cursor, '3');
});

test('V22-P2-05: Injecting ONLY wall-clock nowMs without monotonicNowMs never couples deadlines or OAuth TTL to backward wall-clock jumps', async (t) => {
  // 1. boundedHttpFetch: inject ONLY a backward-jumping wall-clock nowMs (no monotonicNowMs).
  //    Timeout budget MUST still use performance.now() and reject Retry-After 50ms when ~20ms remains.
  let httpWallMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  let httpAttempts = 0;
  await assert.rejects(
    () =>
      boundedHttpFetch(
        'airtable',
        'https://api.airtable.com/v0/app1/tbl1',
        {
          method: 'GET',
          retry: {
            safeToRetry: true,
            maxAttempts: 3,
            nowMs: () => httpWallMs,
          },
        },
        makeToolCtx(
          async () => {
            httpAttempts += 1;
            await new Promise(resolve => setTimeout(resolve, 80));
            // Backward wall-clock jump of 10s MUST NOT extend the 100ms monotonic timeout budget
            httpWallMs -= 10_000;
            return new Response('rate limited', {
              status: 429,
              headers: { 'retry-after': '0.05' },
            });
          },
          { timeoutMs: 100 },
        ),
      ),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_RATE_LIMITED',
  );
  assert.equal(httpAttempts, 1, 'backward wall-clock nowMs jump MUST NOT grant extra retry budget in boundedHttpFetch');

  //    And Retry-After HTTP-date parsing STILL uses the injected wall-clock nowMs independently of performance.now()
  const fixedWallMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  let dateAttempts = 0;
  const dateSleeps: number[] = [];
  const dateRes = await boundedHttpFetch(
    'airtable',
    'https://api.airtable.com/v0/app1/tbl1',
    {
      method: 'GET',
      retry: {
        safeToRetry: true,
        nowMs: () => fixedWallMs,
        sleep: async ms => {
          dateSleeps.push(ms);
        },
      },
    },
    makeToolCtx(async () => {
      dateAttempts += 1;
      if (dateAttempts === 1) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'retry-after': 'Wed, 01 Jul 2026 12:00:01 GMT' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }),
  );
  assert.equal(dateRes.status, 200);
  assert.equal(dateAttempts, 2);
  assert.deepEqual(dateSleeps, [1_000]);

  // 2. Shopify cancel deadline: inject ONLY backward-jumping wall-clock nowMs (no monotonicNowMs) -> STILL times out on performance.now()
  let shopifyWallMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  let cancelPollQueries = 0;
  const cancelStub = await startStubHttpServer(async req => {
    const parsed = JSON.parse(req.body) as { query: string };
    if (parsed.query.includes('orderCancel')) {
      await new Promise(resolve => setTimeout(resolve, 80));
      shopifyWallMs -= 30_000;
      return {
        body: {
          data: { orderCancel: { job: { id: 'gid://shopify/Job/777', done: false }, orderCancelUserErrors: [] } },
        },
      };
    }
    cancelPollQueries += 1;
    return { body: { data: { job: { id: 'gid://shopify/Job/777', done: true } } } };
  });
  t.after(() => cancelStub.close());

  const cancelHandlers = createShopifyHandlers({
    shopDomain: 'v22-p205-cancel.myshopify.com',
    accessToken: 'shpat_v22_p205',
    apiVersion: '2026-10',
    baseUrl: cancelStub.url,
    jobPollDelayMs: 50,
    nowMs: () => shopifyWallMs,
  });
  await assert.rejects(
    () =>
      cancelHandlers.shopify_cancel_order!(
        { order_id: '5001', reason: 'CUSTOMER' },
        makeToolCtx(fetch, { timeoutMs: 100 }),
      ),
    (err: unknown) => err instanceof CommerceMcpError && err.code === 'UPSTREAM_TIMEOUT',
  );
  assert.equal(cancelPollQueries, 0, 'backward wall-clock nowMs jump without monotonicNowMs MUST NOT extend Shopify deadline');

  // 3. Shopify OAuth TTL: inject ONLY wall-clock nowMs (no monotonicNowMs).
  //    Jumping nowMs forward 48h or backward 48h MUST NOT alter monotonic performance.now() OAuth cache TTL!
  let oauthWallMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  let oauthExchanges = 0;
  const oauthStub = await startStubHttpServer(req => {
    if (req.url === '/admin/oauth/access_token') {
      oauthExchanges += 1;
      return { body: { access_token: `shpat_wall_decoupled_${oauthExchanges}`, expires_in: 3600 } };
    }
    return {
      body: {
        data: { product: { id: 'gid://shopify/Product/42', title: 'Widget', handle: 'widget', status: 'ACTIVE', tags: [] } },
      },
    };
  });
  t.after(() => oauthStub.close());

  const oauthHandlers = createShopifyHandlers({
    shopDomain: 'v22-p205-oauth.myshopify.com',
    clientId: 'cid_v22',
    clientSecret: 'csec_v22',
    apiVersion: '2026-10',
    baseUrl: oauthStub.url,
    nowMs: () => oauthWallMs,
  });
  await oauthHandlers.shopify_get_product!({ product_id: '42' }, makeToolCtx(fetch));
  assert.equal(oauthExchanges, 1);

  // Jump wall-clock forward by 48 hours -> monotonic TTL is still fresh (~0s elapsed), so cached token MUST be reused!
  oauthWallMs += 48 * 3_600_000;
  await oauthHandlers.shopify_get_product!({ product_id: '42' }, makeToolCtx(fetch));
  assert.equal(oauthExchanges, 1, 'wall-clock nowMs jump must NOT drive OAuth TTL when monotonicNowMs is omitted');

  // Jump wall-clock backward by 96 hours -> still uses monotonic performance.now()
  oauthWallMs -= 96 * 3_600_000;
  await oauthHandlers.shopify_get_product!({ product_id: '42' }, makeToolCtx(fetch));
  assert.equal(oauthExchanges, 1);
});

// =============================================================================
// Part 7: Astra v23 Regression Coverage (V23-P2-04)
// =============================================================================

test('V23-P2-04: ShipStation rejects contradictory/missing pages metadata and enforces canonical 1..1_000_000 schema & runtime parity with GitHub', async (t) => {
  const ssSchema = top25ByName.get('shipstation_list_awaiting_shipments')!;
  const ghSchema = top25ByName.get('github_list_pull_requests')!;

  // 1. JSON Schema parity: 1..1_000_000 accepted; 1000001 rejected identically on input & output for both connectors
  assert.equal(matchesJsonSchema({ cursor: '1000000' }, ssSchema.inputSchema), true);
  assert.equal(matchesJsonSchema({ shipments: [], next_cursor: '1000000' }, ssSchema.outputSchema!), true);
  assert.equal(matchesJsonSchema({ cursor: '1000001' }, ssSchema.inputSchema), false);
  assert.equal(matchesJsonSchema({ shipments: [], next_cursor: '1000001' }, ssSchema.outputSchema!), false);
  assert.equal(matchesJsonSchema({ repo: 'archway/storefront', cursor: '1000000' }, ghSchema.inputSchema), true);
  assert.equal(matchesJsonSchema({ pull_requests: [], next_cursor: '1000000' }, ghSchema.outputSchema!), true);
  assert.equal(matchesJsonSchema({ repo: 'archway/storefront', cursor: '1000001' }, ghSchema.inputSchema), false);
  assert.equal(matchesJsonSchema({ pull_requests: [], next_cursor: '1000001' }, ghSchema.outputSchema!), false);

  let ssFetches = 0;
  let ghFetches = 0;
  type ShipStationScenario =
    | 'p2_pages_1_nonempty'
    | 'p2_pages_1_empty'
    | 'p2_missing_pages_nonempty'
    | 'p2_missing_pages_empty'
    | 'p1_missing_pages_nonempty'
    | 'p1_pages_0_nonempty'
    | 'p1_pages_0_empty'
    | 'p2_pages_2_nonempty';
  let scenario: ShipStationScenario = 'p2_pages_1_nonempty';

  const stub = await startStubHttpServer(req => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (parsed.pathname.startsWith('/github/')) {
      ghFetches += 1;
      return { body: [] };
    }
    ssFetches += 1;
    const row = { orderId: 201, orderNumber: 'ORD-V23', orderDate: '2026-06-01T00:00:00Z' };
    switch (scenario) {
      case 'p2_pages_1_nonempty':
        return { body: { page: 2, pages: 1, orders: [row] } };
      case 'p2_pages_1_empty':
        return { body: { page: 2, pages: 1, orders: [] } };
      case 'p2_missing_pages_nonempty':
        return { body: { page: 2, orders: [row] } };
      case 'p2_missing_pages_empty':
        return { body: { page: 2, orders: [] } };
      case 'p1_missing_pages_nonempty':
        return { body: { page: 1, orders: [row] } };
      case 'p1_pages_0_nonempty':
        return { body: { page: 1, pages: 0, orders: [row] } };
      case 'p1_pages_0_empty':
        return { body: { page: 1, pages: 0, orders: [] } };
      case 'p2_pages_2_nonempty':
        return { body: { page: 2, pages: 2, orders: [row] } };
    }
  });
  t.after(() => stub.close());

  const token = 'v23-p204-shipstation-pages-0123456789';
  const srv = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: token,
    SHIPSTATION_API_KEY: 'ss_k_v23',
    SHIPSTATION_API_SECRET: 'ss_s_v23',
    SHIPSTATION_API_BASE_URL: `${stub.url}/shipstation`,
    GITHUB_TOKEN: 'ghp_v23_test_token',
    GITHUB_API_BASE_URL: `${stub.url}/github`,
  }));
  t.after(() => srv.close());

  // 2. Runtime rejects "1000001" for BOTH ShipStation and GitHub with INVALID_ARGUMENTS before any upstream fetch
  const ssOverMax = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'v23-ss-1000001',
    method: 'tools/call',
    params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor: '1000001' } },
  });
  assert.equal(ssOverMax.json.result.isError, true);
  assert.equal(JSON.parse(ssOverMax.json.result.content[0].text).code, 'INVALID_ARGUMENTS');

  const ghOverMax = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'v23-gh-1000001',
    method: 'tools/call',
    params: { name: 'github_list_pull_requests', arguments: { repo: 'archway/storefront', cursor: '1000001' } },
  });
  assert.equal(ghOverMax.json.result.isError, true);
  assert.equal(JSON.parse(ghOverMax.json.result.content[0].text).code, 'INVALID_ARGUMENTS');
  assert.equal(ssFetches, 0);
  assert.equal(ghFetches, 0);

  // 3. Contradictory or missing ShipStation `pages` metadata throws UPSTREAM_ERROR instead of silently truncating
  const failingScenarios: ReadonlyArray<readonly [ShipStationScenario, string]> = [
    ['p2_pages_1_nonempty', '2'],
    ['p2_pages_1_empty', '2'],
    ['p2_missing_pages_nonempty', '2'],
    ['p2_missing_pages_empty', '2'],
    ['p1_missing_pages_nonempty', '1'],
    ['p1_pages_0_nonempty', '1'],
  ];
  for (const [nextScenario, cursor] of failingScenarios) {
    scenario = nextScenario;
    const res = await mcpRpc(srv.url, token, {
      jsonrpc: '2.0',
      id: `v23-${nextScenario}`,
      method: 'tools/call',
      params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor } },
    });
    assert.equal(res.json.result.isError, true, nextScenario);
    assert.equal(JSON.parse(res.json.result.content[0].text).code, 'UPSTREAM_ERROR', nextScenario);
  }

  // 4. Legitimate empty page 1 ({ page: 1, pages: 0, orders: [] }) succeeds with no next_cursor
  scenario = 'p1_pages_0_empty';
  const emptyPage1 = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'v23-p1-empty',
    method: 'tools/call',
    params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor: '1' } },
  });
  assert.equal(emptyPage1.json.result.isError, false, JSON.stringify(emptyPage1.json.result));
  assert.deepEqual(emptyPage1.json.result.structuredContent, { shipments: [] });
  assert.equal(emptyPage1.json.result.structuredContent.next_cursor, undefined);

  // 5. Final nonempty page 2 ({ page: 2, pages: 2, orders: [row] }) succeeds cleanly without next_cursor
  scenario = 'p2_pages_2_nonempty';
  const finalPage2 = await mcpRpc(srv.url, token, {
    jsonrpc: '2.0',
    id: 'v23-p2-final',
    method: 'tools/call',
    params: { name: 'shipstation_list_awaiting_shipments', arguments: { cursor: '2' } },
  });
  assert.equal(finalPage2.json.result.isError, false, JSON.stringify(finalPage2.json.result));
  assert.equal(finalPage2.json.result.structuredContent.shipments.length, 1);
  assert.equal(finalPage2.json.result.structuredContent.next_cursor, undefined);
});
