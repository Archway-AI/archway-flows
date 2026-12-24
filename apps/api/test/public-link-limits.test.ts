import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, createPool } from '@archwayai/flows-db';
import {
  DIRECT_CLIENT_KEY,
  TenantRateLimiter,
  WorkflowBridgeError,
  createApp,
  createStaticTokenAuthResolver,
  normalizeClientAddress,
  resolveClientKey,
  signForwardedClient,
  signInternalRequest,
  type ApiDependencies,
  type StartWorkflowRequest,
} from '../dist/index.js';

const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
const appPassword = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
const required = process.env.FLOWS_REQUIRE_PG === '1' || Boolean(process.env.FLOWS_TEST_DATABASE_URL);
const internalSecret = 'link-limits-internal-secret-0123456789';
const NOW = 1_760_000_000;

type Row = Record<string, any>;

interface Harness {
  readonly admin: Pool;
  readonly orgId: string;
  readonly headers: Record<string, string>;
  readonly started: StartWorkflowRequest[];
  readonly makeApp: (overrides?: Partial<ApiDependencies>) => ReturnType<typeof createApp>;
  readonly app: ReturnType<typeof createApp>;
  readonly syncStarter: { handler: (req: StartWorkflowRequest) => Promise<Row> };
  close(): Promise<void>;
}

const wideLimiter = () => new TenantRateLimiter({ capacity: 1_000_000, refillPerSec: 1_000_000 });

async function openHarness(t: { skip(reason?: string): void }, overrides: Partial<ApiDependencies> = {}): Promise<Harness | null> {
  const admin = createPool(url);
  try {
    await admin.query('SELECT 1');
  } catch (error) {
    await admin.end();
    if (required) throw error;
    t.skip('Postgres unavailable');
    return null;
  }
  await applyControlPlaneSchema(admin, { appPassword });
  const parsed = new URL(url);
  parsed.username = 'flows_app';
  parsed.password = appPassword;
  const pool = createPool(parsed.toString());
  const orgId = `org_ll_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const started: StartWorkflowRequest[] = [];
  const syncStarter = {
    handler: async (req: StartWorkflowRequest): Promise<Row> => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: { ok: true },
      workflowId: req.workflowId,
      runId: `sync_${randomUUID()}`,
      alreadyExists: false,
      runStatus: 'succeeded',
    }),
  };
  const makeApp = (extra: Partial<ApiDependencies> = {}) =>
    createApp({
      pool,
      nowSec: () => NOW,
      authResolver: createStaticTokenAuthResolver({
        admin: { orgId, actorId: 'adm_ll', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: internalSecret,
      ingressRateLimiter: wideLimiter(),
      trustedProxyHeader: 'cf-connecting-ip',
      workflowStarter: {
        async startWorkflow(req) {
          started.push(req);
          return { workflowId: req.workflowId, runId: `run_${randomUUID()}`, alreadyExists: false };
        },
        async startSyncWebhook(req) {
          started.push(req);
          return syncStarter.handler(req) as never;
        },
      },
      ...overrides,
      ...extra,
    });
  return {
    admin,
    orgId,
    headers: { authorization: 'Bearer admin', 'content-type': 'application/json' },
    started,
    makeApp,
    app: makeApp(),
    syncStarter,
    async close() {
      await pool.end();
      await admin.end();
    },
  };
}

const formDefinition = (slug: string, fields: Row[] = [{ name: 'email', label: 'Email', type: 'email', required: true }]): Row => ({
  schema: 'archway.flows.definition.v1',
  slug,
  title: slug,
  tenant: { connectProfileSlug: 'store-primary' },
  trigger: { id: 'form_start', type: 'form', title: slug, submitLabel: 'Send', fields },
  nodes: [{ id: 'done', type: 'noop' }],
  edges: [{ from: 'form_start', port: 'out', to: 'done' }],
});

const chatDefinition = (slug: string, node: Row): Row => ({
  schema: 'archway.flows.definition.v1',
  slug,
  title: slug,
  tenant: { connectProfileSlug: 'store-primary' },
  trigger: { id: 'chat_start', type: 'chat' },
  nodes: [node],
  edges: [{ from: 'chat_start', port: 'out', to: node.id }],
});

const noopNode = { id: 'done', type: 'noop' };
const agentNode = { id: 'worker', type: 'agent', allowedTools: ['slack_post'], maxSteps: 3, timeoutMs: 1000, outputSchema: { type: 'object' } };
const respondNode = { id: 'reply', type: 'respond_to_webhook', status: 200, headers: { 'content-type': 'application/json' }, body: { ok: true } };

async function publish(h: Harness, definition: Row, tokenKind?: 'form' | 'chat' | 'webhook'): Promise<string> {
  const slug = definition.slug as string;
  assert.equal((await h.app.request('/v1/flows', { method: 'POST', headers: h.headers, body: JSON.stringify({ slug, title: slug }) })).status, 201);
  const version = await h.app.request(`/v1/flows/${slug}/versions`, { method: 'POST', headers: h.headers, body: JSON.stringify(definition) });
  assert.equal(version.status, 201, await version.clone().text());
  const published = await h.app.request(`/v1/flows/${slug}/publish`, { method: 'POST', headers: h.headers, body: '{}' });
  assert.equal(published.status, 200, await published.clone().text());
  const kind = tokenKind ?? ((definition.trigger as Row).type as 'form' | 'chat');
  const minted = await h.app.request(`/v1/flows/${slug}/${kind}-token`, { method: 'POST', headers: h.headers, body: '{}' });
  assert.equal(minted.status, 201, await minted.clone().text());
  return ((await minted.json()) as { token: string }).token;
}

const postForm = (app: Harness['app'], token: string, i: number | string, extra: Row = {}, headers: Record<string, string> = {}) =>
  app.request(`/v1/ingress/forms/${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ submissionId: `sub_${i}`, fields: { email: 'person@example.com', ...extra } }),
  });

const postChat = (app: Harness['app'], token: string, i: number | string, headers: Record<string, string> = {}) =>
  app.request(`/v1/ingress/chat/${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ messageId: `msg_${i}`, sessionId: `sess_${i}`, message: `hello ${i}` }),
  });

const completeRuns = (h: Harness) =>
  h.admin.query("UPDATE fl_runs SET status='succeeded', finished_at=now() WHERE org_id=$1 AND status IN ('pending','running')", [h.orgId]);

async function fillLink(h: Harness, send: (i: number) => Response | Promise<Response>, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const res = await send(i);
    assert.equal(res.status, 202, `request ${i}: ${await res.clone().text()}`);
    if ((i + 1) % 20 === 0) await completeRuns(h);
  }
  await completeRuns(h);
}

const putLinkLimits = (h: Harness, body: unknown, signed = true) => {
  const path = `/internal/orgs/${h.orgId}/link-limits`;
  const raw = JSON.stringify(body);
  return h.app.request(path, {
    method: 'PUT',
    headers: signed ? { 'x-archway-internal-signature': signInternalRequest('PUT', path, raw, internalSecret, NOW) } : {},
    body: raw,
  });
};

test('per-link open-run cap rejects one link while other links and automations keep running', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const tokenA = await publish(h, formDefinition('open-a'));
    const tokenB = await publish(h, formDefinition('open-b'));
    const webhookToken = await publish(
      h,
      { ...formDefinition('open-hook'), trigger: { id: 'start', type: 'webhook' }, edges: [{ from: 'start', port: 'out', to: 'done' }] },
      'webhook',
    );
    for (let i = 0; i < 25; i++) {
      const res = await postForm(h.app, tokenA, i);
      assert.equal(res.status, 202, await res.clone().text());
    }
    const blocked = await postForm(h.app, tokenA, 'over');
    assert.equal(blocked.status, 429);
    assert.deepEqual(await blocked.json(), { ok: false, error: 'link_limit_exceeded' });
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
    assert.equal((await postForm(h.app, tokenB, 'b1')).status, 202);
    const hook = await h.app.request(`/v1/ingress/webhooks/${webhookToken}`, { method: 'POST', body: JSON.stringify({ ping: true }) });
    assert.equal(hook.status, 202, await hook.clone().text());
    await completeRuns(h);
    assert.equal((await postForm(h.app, tokenA, 'after')).status, 202);
  } finally {
    await h.close();
  }
});

test('per-link daily run cap rejects one link without using up the organization daily quota', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const tokenA = await publish(h, formDefinition('day-a'));
    const tokenB = await publish(h, formDefinition('day-b'));
    await fillLink(h, i => postForm(h.app, tokenA, i), 1000);
    const blocked = await postForm(h.app, tokenA, 'over');
    assert.equal(blocked.status, 429);
    assert.deepEqual(await blocked.json(), { ok: false, error: 'link_limit_exceeded' });
    const retryAfter = Number(blocked.headers.get('retry-after'));
    assert.ok(retryAfter >= 1 && retryAfter <= 86_400);
    assert.equal((await postForm(h.app, tokenB, 'b1')).status, 202);
    const usage = (await (await h.app.request('/v1/usage', { headers: h.headers })).json()) as { day: { runs_started: number }; quotas: { max_runs_per_day: number } };
    assert.equal(usage.day.runs_started, 1001);
    assert.ok(usage.day.runs_started < usage.quotas.max_runs_per_day);
  } finally {
    await h.close();
  }
});

test('paid chat answers are capped per chat link per day while other links keep answering', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const paidA = await publish(h, chatDefinition('paid-chat-a', agentNode));
    const paidB = await publish(h, chatDefinition('paid-chat-b', agentNode));
    const plain = await publish(h, chatDefinition('plain-chat', noopNode));
    await fillLink(h, i => postChat(h.app, paidA, i), 200);
    const blocked = await postChat(h.app, paidA, 'over');
    assert.equal(blocked.status, 429);
    assert.deepEqual(await blocked.json(), { ok: false, error: 'link_limit_exceeded' });
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
    assert.equal((await postChat(h.app, paidB, 'b1')).status, 202);
    assert.equal((await postChat(h.app, plain, 'p1')).status, 202);
  } finally {
    await h.close();
  }
});

test('per-organization link limits are validated, enforced and resettable', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    assert.equal((await putLinkLimits(h, { max_open_runs_per_link: 3 }, false)).status, 401);
    assert.equal((await putLinkLimits(h, { max_open_runs_per_link: 250 })).status, 400);
    assert.equal((await putLinkLimits(h, { max_open_runs_per_link: 0 })).status, 400);
    assert.equal((await putLinkLimits(h, { max_runs_per_day_per_link: 10_000 })).status, 400);
    assert.equal((await putLinkLimits(h, { max_paid_chat_answers_per_day_per_link: 2000 })).status, 400);
    assert.equal((await putLinkLimits(h, { surprise: 1 })).status, 400);
    const updated = await putLinkLimits(h, { max_open_runs_per_link: 3, max_runs_per_day_per_link: 6, max_paid_chat_answers_per_day_per_link: 2 });
    assert.equal(updated.status, 200, await updated.clone().text());
    assert.deepEqual(await updated.json(), {
      ok: true,
      org_id: h.orgId,
      max_open_runs_per_link: 3,
      max_runs_per_day_per_link: 6,
      max_paid_chat_answers_per_day_per_link: 2,
    });
    const formToken = await publish(h, formDefinition('override-form'));
    const otherForm = await publish(h, formDefinition('override-form-b'));
    const chatToken = await publish(h, chatDefinition('override-chat', agentNode));
    for (let i = 0; i < 3; i++) assert.equal((await postForm(h.app, formToken, i)).status, 202);
    assert.equal((await postForm(h.app, formToken, 'over')).status, 429);
    assert.equal((await postForm(h.app, otherForm, 'ok')).status, 202);
    await completeRuns(h);
    for (let i = 3; i < 6; i++) assert.equal((await postForm(h.app, formToken, i)).status, 202);
    await completeRuns(h);
    const daily = await postForm(h.app, formToken, 'daily-over');
    assert.equal(daily.status, 429);
    assert.deepEqual(await daily.json(), { ok: false, error: 'link_limit_exceeded' });
    for (let i = 0; i < 2; i++) assert.equal((await postChat(h.app, chatToken, i)).status, 202);
    await completeRuns(h);
    assert.equal((await postChat(h.app, chatToken, 'paid-over')).status, 429);
    const reset = await putLinkLimits(h, { max_open_runs_per_link: null, max_runs_per_day_per_link: null, max_paid_chat_answers_per_day_per_link: null });
    assert.equal(reset.status, 200);
    assert.equal(((await reset.json()) as Row).max_open_runs_per_link, 25);
    assert.equal((await postForm(h.app, formToken, 'after-reset')).status, 202);
    assert.equal((await postChat(h.app, chatToken, 'after-reset')).status, 202);
  } finally {
    await h.close();
  }
});

test('at most two concurrent sync replies per link and caller address, other callers and links unaffected', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const linkA = await publish(h, chatDefinition('sync-chat-a', respondNode));
    const linkB = await publish(h, chatDefinition('sync-chat-b', respondNode));
    const releases: Array<() => void> = [];
    let autoRelease = false;
    h.syncStarter.handler = async req => {
      if (!autoRelease) await new Promise<void>(resolve => releases.push(resolve));
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: { ok: true },
        workflowId: req.workflowId,
        runId: `sync_${randomUUID()}`,
        alreadyExists: false,
        runStatus: 'succeeded',
      };
    };
    const waitForStarts = async (count: number) => {
      for (let i = 0; i < 200 && h.started.length < count; i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(h.started.length, count);
    };
    const callerOne = { 'cf-connecting-ip': '198.51.100.1' };
    const callerTwo = { 'cf-connecting-ip': '198.51.100.2' };
    const first = postChat(h.app, linkA, 'a1', callerOne);
    const second = postChat(h.app, linkA, 'a2', callerOne);
    await waitForStarts(2);
    const third = await postChat(h.app, linkA, 'a3', callerOne);
    assert.equal(third.status, 429);
    assert.equal(((await third.json()) as Row).error, 'sync_ingress_busy');
    const otherCaller = postChat(h.app, linkA, 'a4', callerTwo);
    const otherLink = postChat(h.app, linkB, 'b1', callerOne);
    await waitForStarts(4);
    autoRelease = true;
    for (const release of releases) release();
    for (const res of await Promise.all([first, second, otherCaller, otherLink])) assert.equal(res.status, 200);
    assert.equal((await postChat(h.app, linkA, 'a5', callerOne)).status, 200);
  } finally {
    await h.close();
  }
});

test('caller address ignores spoofable forwarding headers unless a trusted source is configured', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const limited = (overrides: Partial<ApiDependencies>) =>
      h.makeApp({ ingressRateLimiter: new TenantRateLimiter({ capacity: 3, refillPerSec: 0.0001 }), ...overrides });
    const statuses = async (app: Harness['app'], headerFor: (i: number) => Record<string, string>, count = 6) => {
      const out: number[] = [];
      for (let i = 0; i < count; i++) {
        out.push((await app.request('/v1/ingress/forms/unknown-token', { method: 'POST', headers: headerFor(i), body: '{}' })).status);
      }
      return out;
    };
    const blockedAfterThree = [401, 401, 401, 429, 429, 429];
    const open = [401, 401, 401, 401, 401, 401];
    const untrusted = { trustedProxyHeader: undefined as never };
    assert.deepEqual(await statuses(limited(untrusted), i => ({ 'cf-connecting-ip': `203.0.113.${i + 1}` })), blockedAfterThree);
    assert.deepEqual(await statuses(limited(untrusted), i => ({ 'x-real-ip': `203.0.113.${i + 1}` })), blockedAfterThree);
    assert.deepEqual(await statuses(limited(untrusted), i => ({ 'x-forwarded-for': `203.0.113.${i + 1}, 10.0.0.1` })), blockedAfterThree);
    const viaHeader = limited({ trustedProxyHeader: 'cf-connecting-ip' });
    assert.deepEqual(await statuses(viaHeader, i => ({ 'cf-connecting-ip': `203.0.113.${i + 1}` })), open);
    assert.deepEqual(await statuses(limited({ trustedProxyHeader: 'cf-connecting-ip' }), () => ({ 'cf-connecting-ip': '203.0.113.9' })), blockedAfterThree);
    assert.deepEqual(
      await statuses(limited({ trustedProxyHeader: 'cf-connecting-ip' }), i => ({ 'cf-connecting-ip': `2001:db8:1:2::${i + 1}` })),
      blockedAfterThree,
    );
    assert.deepEqual(
      await statuses(limited({ trustedProxyHeader: 'cf-connecting-ip' }), i => ({ 'cf-connecting-ip': i % 2 === 0 ? '::ffff:203.0.113.7' : '203.0.113.7' })),
      blockedAfterThree,
    );
    const hops = { trustedProxyHeader: undefined as never, trustedProxyHops: 1 };
    assert.deepEqual(await statuses(limited(hops), i => ({ 'x-forwarded-for': `203.0.113.${i + 1}, 198.51.100.4` })), blockedAfterThree);
    assert.deepEqual(await statuses(limited(hops), i => ({ 'x-forwarded-for': `198.51.100.4, 203.0.113.${i + 1}` })), open);
    const forwarded = limited(untrusted);
    const signed = (address: string, secret = internalSecret) => ({
      'x-archway-forwarded-for': address,
      'x-archway-forwarded-signature': signForwardedClient(address, secret, NOW),
    });
    assert.deepEqual(await statuses(forwarded, i => signed(`203.0.113.${i + 1}`)), open);
    assert.deepEqual(await statuses(limited(untrusted), i => signed(`203.0.113.${i + 1}`, 'wrong-secret-wrong-secret-wrong')), blockedAfterThree);
  } finally {
    await h.close();
  }
});

test('client address normalisation folds IPv4-mapped IPv6 and groups IPv6 by /64', () => {
  assert.equal(normalizeClientAddress('::ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(normalizeClientAddress('::FFFF:0102:0304'), '1.2.3.4');
  assert.equal(normalizeClientAddress('1.2.3.4:8080'), '1.2.3.4');
  assert.equal(normalizeClientAddress('[2001:db8:1:2::9]:443'), '2001:db8:1:2::/64');
  assert.equal(normalizeClientAddress('2001:db8:1:2::1'), normalizeClientAddress('2001:0db8:0001:0002:ffff:ffff:ffff:ffff'));
  assert.notEqual(normalizeClientAddress('2001:db8:1:2::1'), normalizeClientAddress('2001:db8:1:3::1'));
  assert.equal(normalizeClientAddress('fe80::1%en0'), 'fe80:0:0:0::/64');
  for (const bad of ['', 'not-an-ip', '999.1.1.1', '1.2.3', 'a'.repeat(200), undefined, null]) assert.equal(normalizeClientAddress(bad), null);
});

test('client key resolution only reads configured trusted sources', () => {
  const headers = (values: Record<string, string>) => (name: string) => values[name];
  const spoofed = headers({ 'cf-connecting-ip': '1.1.1.1', 'x-real-ip': '2.2.2.2', 'x-forwarded-for': '3.3.3.3' });
  assert.equal(resolveClientKey({ header: spoofed }), DIRECT_CLIENT_KEY);
  assert.equal(resolveClientKey({ header: spoofed, peer: '::ffff:9.9.9.9' }), '9.9.9.9');
  assert.equal(resolveClientKey({ header: spoofed, trustedHeader: 'x-real-ip' }), '2.2.2.2');
  assert.equal(resolveClientKey({ header: headers({ 'do-connecting-ip': '4.4.4.4' }), trustedHeader: 'do-connecting-ip' }), '4.4.4.4');
  assert.equal(resolveClientKey({ header: headers({ 'x-forwarded-for': 'spoof, 1.1.1.1, 2.2.2.2' }), trustedHops: 1 }), '2.2.2.2');
  assert.equal(resolveClientKey({ header: headers({ 'x-forwarded-for': 'spoof, 1.1.1.1, 2.2.2.2' }), trustedHops: 2 }), '1.1.1.1');
  assert.equal(resolveClientKey({ header: headers({ 'x-forwarded-for': '1.1.1.1' }), trustedHops: 3 }), DIRECT_CLIENT_KEY);
  const secrets = ['current-forwarded-secret-0123456789', 'previous-forwarded-secret-0123456789'];
  const signedFor = (address: string, secret: string) =>
    headers({ 'x-archway-forwarded-for': address, 'x-archway-forwarded-signature': signForwardedClient(address, secret, NOW) });
  assert.equal(resolveClientKey({ header: signedFor('5.5.5.5', secrets[1]!), forwardedSecrets: secrets, nowSec: NOW }), '5.5.5.5');
  assert.equal(resolveClientKey({ header: signedFor('5.5.5.5', 'unknown-secret-unknown-secret-00'), forwardedSecrets: secrets, nowSec: NOW }), DIRECT_CLIENT_KEY);
  assert.equal(resolveClientKey({ header: signedFor('5.5.5.5', secrets[0]!), forwardedSecrets: secrets, nowSec: NOW + 3600 }), DIRECT_CLIENT_KEY);
  const tampered = headers({
    'x-archway-forwarded-for': '6.6.6.6',
    'x-archway-forwarded-signature': signForwardedClient('5.5.5.5', secrets[0]!, NOW),
  });
  assert.equal(resolveClientKey({ header: tampered, forwardedSecrets: secrets, nowSec: NOW }), DIRECT_CLIENT_KEY);
});

test('a resent chat message returns the stored answer of the run that timed out', async t => {
  const h = await openHarness(t, { syncReplyWaitMs: 3000 });
  if (!h) return;
  try {
    const token = await publish(h, chatDefinition('replay-chat', respondNode));
    let syncCalls = 0;
    h.syncStarter.handler = async () => {
      syncCalls += 1;
      throw new WorkflowBridgeError('webhook response timed out', 504, false, true);
    };
    const storeAnswer = async (messageId: string, body: Row) => {
      const run = await h.admin.query<{ id: string }>(
        "SELECT id FROM fl_runs WHERE org_id=$1 AND trigger_payload_json->>'messageId'=$2",
        [h.orgId, messageId],
      );
      assert.equal(run.rows.length, 1);
      await h.admin.query(
        `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,finished_at)
         VALUES ($1,$2,$3,'reply',1,'succeeded',$4::jsonb,now())`,
        [randomUUID(), h.orgId, run.rows[0]!.id, JSON.stringify(body)],
      );
    };
    const timedOut = await postChat(h.app, token, 'slow');
    assert.equal(timedOut.status, 504);
    assert.equal(((await timedOut.json()) as Row).error, 'webhook_response_timeout');
    await storeAnswer('msg_slow', { status: 201, headers: { 'content-type': 'application/json', 'x-reply-id': 'r1' }, body: { answer: 'Your order shipped.' }, responded: true });
    const resent = await h.app.request(`/v1/ingress/chat/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messageId: 'msg_slow', sessionId: 'sess_slow', message: 'hello slow' }),
    });
    assert.equal(resent.status, 201);
    assert.equal(resent.headers.get('x-reply-id'), 'r1');
    assert.deepEqual(await resent.json(), { answer: 'Your order shipped.' });
    const again = await postChat(h.app, token, 'slow');
    assert.equal(again.status, 201);
    assert.deepEqual(await again.json(), { answer: 'Your order shipped.' });
    assert.equal(syncCalls, 1);

    const late = await postChat(h.app, token, 'late');
    assert.equal(late.status, 504);
    setTimeout(() => { void storeAnswer('msg_late', { status: 200, headers: {}, body: 'late answer', responded: true }); }, 150);
    const waited = await postChat(h.app, token, 'late');
    assert.equal(waited.status, 200);
    assert.equal(await waited.text(), 'late answer');
    assert.equal(syncCalls, 2);
  } finally {
    await h.close();
  }
});

test('a required yes or no field must be true on public forms', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const token = await publish(
      h,
      formDefinition('consent-form', [
        { name: 'email', label: 'Email', type: 'email', required: true },
        { name: 'consent', label: 'I agree', type: 'boolean', required: true },
        { name: 'news', label: 'News', type: 'boolean' },
      ]),
    );
    const send = (i: string, fields: Row) =>
      h.app.request(`/v1/ingress/forms/${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ submissionId: `sub_${i}`, fields: { email: 'person@example.com', ...fields } }),
      });
    for (const [i, value] of [false, null, 'false', 'true', 0, 1].entries()) {
      assert.equal((await send(`bad_${i}`, { consent: value })).status, 400, `consent=${String(value)}`);
    }
    assert.equal((await send('missing', {})).status, 400);
    const accepted = await send('ok', { consent: true });
    assert.equal(accepted.status, 202, await accepted.clone().text());
    assert.equal((await send('ok_optional_false', { consent: true, news: false })).status, 202);
  } finally {
    await h.close();
  }
});
