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
  assertReadOnlySelectSql,
  assertSafeOutboundWebhookUrl,
  boundedHttpFetch,
  computeShopifyThrottleWaitMs,
  escapeSoqlLiteral,
  executeReadOnlySql,
  loadCommerceMcpConfigFromEnv,
  parseRetryAfterMs,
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

async function startStubHttpServer(
  handler: (req: RecordedRequest) => {
    readonly status?: number;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
  },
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
              actualQueryCost: null,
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
          actualQueryCost: null,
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
          return {
            body: {
              done: false,
              nextRecordsUrl: '/services/data/v61.0/query/01gxx0000000001-200',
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
      if (req.method === 'GET' && parsed.pathname === '/attentive/v1/attributes/custom') {
        assert.equal(parsed.searchParams.get('phone'), '+15551234567');
        return { body: { subscriptionEligibility: { sms: { isSubscribed: true } } } };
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
      next_cursor: '01gxx0000000001-200',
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
});
