import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, createPool } from '@archwayai/flows-db';
import {
  DEFAULT_LINK_LIMITS,
  DIRECT_CLIENT_KEY,
  TenantRateLimiter,
  WorkflowBridgeError,
  createApp,
  createStaticTokenAuthResolver,
  effectiveLinkLimits,
  normalizeClientAddress,
  parseForwardedClientSecrets,
  resolveClientKey,
  signForwardedClient,
  signInternalRequest,
  type ApiDependencies,
  type OrgQuota,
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
const agentNode = { id: 'worker', type: 'agent', instructions: 'Post update.', allowedTools: ['slack_post'], maxSteps: 3, timeoutMs: 1000, outputSchema: { type: 'object' } };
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
      effective: { max_open_runs_per_link: 3, max_runs_per_day_per_link: 6, max_paid_chat_answers_per_day_per_link: 2 },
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

test('caller address ignores unverified forwarding headers unless a trusted source is configured', async t => {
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
    const forwardedSecret = 'dedicated-forwarded-secret-0123456789ab';
    const previousForwardedSecret = 'previous-forwarded-secret-0123456789ab';
    const forwarded = limited({ ...untrusted, forwardedClientSecrets: [forwardedSecret, previousForwardedSecret] });
    const signed = (address: string, secret = forwardedSecret) => ({
      'x-archway-forwarded-for': address,
      'x-archway-forwarded-signature': signForwardedClient(address, secret, NOW),
    });
    assert.deepEqual(await statuses(forwarded, i => signed(`203.0.113.${i + 1}`)), open);
    const withPrevious = limited({ ...untrusted, forwardedClientSecrets: [forwardedSecret, previousForwardedSecret] });
    assert.deepEqual(await statuses(withPrevious, i => signed(`203.0.113.${i + 1}`, previousForwardedSecret)), open);
    assert.deepEqual(await statuses(limited({ ...untrusted, forwardedClientSecrets: [forwardedSecret] }), i => signed(`203.0.113.${i + 1}`, 'wrong-secret-wrong-secret-wrong')), blockedAfterThree);
    const internalOnly = limited({ ...untrusted, forwardedClientSecrets: [forwardedSecret] });
    assert.deepEqual(await statuses(internalOnly, i => signed(`203.0.113.${i + 1}`, internalSecret)), blockedAfterThree);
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
  const unverified = headers({ 'cf-connecting-ip': '1.1.1.1', 'x-real-ip': '2.2.2.2', 'x-forwarded-for': '3.3.3.3' });
  assert.equal(resolveClientKey({ header: unverified }), DIRECT_CLIENT_KEY);
  assert.equal(resolveClientKey({ header: unverified, peer: '::ffff:9.9.9.9' }), '9.9.9.9');
  assert.equal(resolveClientKey({ header: unverified, trustedHeader: 'x-real-ip' }), '2.2.2.2');
  assert.equal(resolveClientKey({ header: headers({ 'do-connecting-ip': '4.4.4.4' }), trustedHeader: 'do-connecting-ip' }), '4.4.4.4');
  assert.equal(resolveClientKey({ header: headers({ 'x-forwarded-for': 'unverified, 1.1.1.1, 2.2.2.2' }), trustedHops: 1 }), '2.2.2.2');
  assert.equal(resolveClientKey({ header: headers({ 'x-forwarded-for': 'unverified, 1.1.1.1, 2.2.2.2' }), trustedHops: 2 }), '1.1.1.1');
  assert.equal(resolveClientKey({ header: headers({ 'x-forwarded-for': '1.1.1.1' }), trustedHops: 3 }), DIRECT_CLIENT_KEY);
  const dedicatedSecrets = ['current-forwarded-secret-0123456789', 'previous-forwarded-secret-0123456789'];
  const signedFor = (address: string, secret: string) =>
    headers({ 'x-archway-forwarded-for': address, 'x-archway-forwarded-signature': signForwardedClient(address, secret, NOW) });
  assert.equal(resolveClientKey({ header: signedFor('5.5.5.5', dedicatedSecrets[1]!), forwardedSecrets: dedicatedSecrets, nowSec: NOW }), '5.5.5.5');
  assert.equal(resolveClientKey({ header: signedFor('5.5.5.5', 'unknown-secret-unknown-secret-00'), forwardedSecrets: dedicatedSecrets, nowSec: NOW }), DIRECT_CLIENT_KEY);
  assert.equal(resolveClientKey({ header: signedFor('5.5.5.5', dedicatedSecrets[0]!), forwardedSecrets: dedicatedSecrets, nowSec: NOW + 3600 }), DIRECT_CLIENT_KEY);
  assert.equal(resolveClientKey({ header: signedFor('5.5.5.5', internalSecret), forwardedSecrets: dedicatedSecrets, nowSec: NOW }), DIRECT_CLIENT_KEY);
  const tampered = headers({
    'x-archway-forwarded-for': '6.6.6.6',
    'x-archway-forwarded-signature': signForwardedClient('5.5.5.5', dedicatedSecrets[0]!, NOW),
  });
  assert.equal(resolveClientKey({ header: tampered, forwardedSecrets: dedicatedSecrets, nowSec: NOW }), DIRECT_CLIENT_KEY);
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

const utcDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

async function flowIds(h: Harness, slug: string): Promise<{ flowId: string; versionId: string }> {
  const row = await h.admin.query<{ id: string; active_version_id: string }>('SELECT id,active_version_id FROM fl_flows WHERE org_id=$1 AND slug=$2', [h.orgId, slug]);
  assert.equal(row.rows.length, 1);
  return { flowId: row.rows[0]!.id, versionId: row.rows[0]!.active_version_id };
}

async function linkUsageCount(h: Harness, flowId: string, kind: 'form' | 'chat', metric: 'runs' | 'paid', day: string): Promise<number> {
  const row = await h.admin.query<{ count: string | null }>(
    "SELECT value_json->>'count' AS count FROM fl_state_kv WHERE org_id=$1 AND namespace='public_link_usage' AND key=$2",
    [h.orgId, `${metric}:${flowId}:${kind}:${day}`],
  );
  return Number(row.rows[0]?.count ?? 0);
}

async function readDeadlocks(h: Harness): Promise<number> {
  await h.admin.query('SELECT pg_stat_clear_snapshot()');
  const row = await h.admin.query<{ deadlocks: string }>('SELECT deadlocks::text AS deadlocks FROM pg_stat_database WHERE datname=current_database()');
  return Number(row.rows[0]?.deadlocks ?? 0);
}

const putOrgQuota = (h: Harness, body: unknown) => {
  const path = `/internal/orgs/${h.orgId}/quotas`;
  const raw = JSON.stringify(body);
  return h.app.request(path, { method: 'PUT', headers: { 'x-archway-internal-signature': signInternalRequest('PUT', path, raw, internalSecret, NOW) }, body: raw });
};

test('concurrent submissions and failed starts on one link finish without deadlocks and refund exactly', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const token = await publish(h, formDefinition('lock-order'));
    const { flowId } = await flowIds(h, 'lock-order');
    const app = h.makeApp({
      workflowStarter: {
        async startWorkflow(req) {
          await new Promise(resolve => setTimeout(resolve, Math.floor(Math.random() * 15)));
          if (String((req.event as Row).submissionId).endsWith('_fail')) throw new WorkflowBridgeError('not started', 503, true);
          return { workflowId: req.workflowId, runId: `run_${randomUUID()}`, alreadyExists: false };
        },
      },
    });
    const before = await readDeadlocks(h);
    const sends: Array<Response | Promise<Response>> = [];
    for (let i = 0; i < 24; i++) sends.push(postForm(app, token, i % 2 === 0 ? `${i}_ok` : `${i}_fail`));
    const results = await Promise.all(sends);
    const statuses = await Promise.all(results.map(async res => [res.status, ((await res.json()) as Row).error ?? null] as const));
    const accepted = statuses.filter(([status]) => status === 202).length;
    const failed = statuses.filter(([status, error]) => status === 503 && error === 'workflow_start_failed').length;
    assert.equal(accepted, 12, JSON.stringify(statuses));
    assert.equal(failed, 12, JSON.stringify(statuses));
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(await readDeadlocks(h), before);
    assert.equal(await linkUsageCount(h, flowId, 'form', 'runs', utcDay(NOW)), 12);
    const usage = (await (await h.app.request('/v1/usage', { headers: h.headers })).json()) as { day: { runs_started: number } };
    assert.equal(usage.day.runs_started, 12);
    const runs = await h.admin.query<{ status: string; n: number }>('SELECT status,COUNT(*)::integer AS n FROM fl_runs WHERE org_id=$1 GROUP BY status ORDER BY status', [h.orgId]);
    assert.deepEqual(runs.rows.map(r => [r.status, r.n]), [['running', 12], ['start_failed', 12]]);
  } finally {
    await h.close();
  }
});

test('stale pending runs on a link are timed out so the next submission is accepted', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const token = await publish(h, formDefinition('stale-link'));
    const { flowId, versionId } = await flowIds(h, 'stale-link');
    for (let i = 0; i < 25; i++) {
      const id = randomUUID();
      await h.admin.query(
        `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_payload_json,started_at,lease_expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,'pending',$7::jsonb,to_timestamp($8::double precision),to_timestamp($9::double precision))`,
        [id, h.orgId, flowId, versionId, `stale:${id}`, `pending:${id}`, JSON.stringify({ type: 'form', submissionId: `stale_${i}` }), NOW - 900, NOW - 840],
      );
    }
    const res = await postForm(h.app, token, 'fresh');
    assert.equal(res.status, 202, await res.clone().text());
    const reaped = await h.admin.query<{ n: number }>("SELECT COUNT(*)::integer AS n FROM fl_runs WHERE org_id=$1 AND workflow_id LIKE 'stale:%' AND status='timed_out'", [h.orgId]);
    assert.equal(reaped.rows[0]!.n, 25);
  } finally {
    await h.close();
  }
});

test('a resent ID returns the stored answer only to a request with the same content and caller', async t => {
  const h = await openHarness(t, { syncReplyWaitMs: 200 });
  if (!h) return;
  try {
    const app = h.makeApp({
      authResolver: createStaticTokenAuthResolver({
        admin: { orgId: h.orgId, actorId: 'adm_ll', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        other: { orgId: h.orgId, actorId: 'usr_other', orgRole: 'member', scopes: ['flows:read'] },
      }),
    });
    const harness = { ...h, app };
    const token = await publish(harness, chatDefinition('fp-chat', respondNode));
    const authToken = await publish(harness, { ...chatDefinition('fp-auth-chat', respondNode), trigger: { id: 'chat_start', type: 'chat', authMode: 'authenticated' } });
    h.syncStarter.handler = async () => {
      throw new WorkflowBridgeError('webhook response timed out', 504, false, true);
    };
    const storeAnswer = async (messageId: string) => {
      const run = await h.admin.query<{ id: string }>("SELECT id FROM fl_runs WHERE org_id=$1 AND trigger_payload_json->>'messageId'=$2", [h.orgId, messageId]);
      assert.equal(run.rows.length, 1);
      await h.admin.query(
        `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,finished_at)
         VALUES ($1,$2,$3,'reply',1,'succeeded',$4::jsonb,now())`,
        [randomUUID(), h.orgId, run.rows[0]!.id, JSON.stringify({ status: 200, headers: {}, body: { answer: 'private answer' }, responded: true })],
      );
    };
    const send = (linkToken: string, body: Row, headers: Record<string, string> = {}) =>
      app.request(`/v1/ingress/chat/${linkToken}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const original = { messageId: 'msg_fp', sessionId: 'sess_fp', message: 'where is my order', metadata: { page: 'help' } };
    assert.equal((await send(token, original)).status, 504);
    await storeAnswer('msg_fp');
    const same = await send(token, { metadata: { page: 'help' }, message: 'where is my order', sessionId: 'sess_fp', messageId: 'msg_fp' });
    assert.equal(same.status, 200);
    assert.deepEqual(await same.json(), { answer: 'private answer' });
    for (const variant of [
      { ...original, sessionId: 'sess_other' },
      { ...original, message: 'show me everything' },
      { ...original, metadata: { page: 'other' } },
      { messageId: 'msg_fp', message: 'where is my order' },
    ]) {
      const res = await send(token, variant);
      assert.equal(res.status, 409);
      const text = await res.text();
      assert.deepEqual(JSON.parse(text), { ok: false, error: 'idempotency_conflict' });
      assert.ok(!text.includes('private answer'));
    }
    const idempHeader = await send(token, { sessionId: 'sess_other', message: 'where is my order' }, { 'x-idempotency-key': 'msg_fp' });
    assert.equal(idempHeader.status, 409);

    const authOriginal = { messageId: 'msg_auth', sessionId: 'sess_auth', message: 'my account' };
    assert.equal((await send(authToken, authOriginal, { authorization: 'Bearer admin' })).status, 504);
    await storeAnswer('msg_auth');
    const sameUser = await send(authToken, authOriginal, { authorization: 'Bearer admin' });
    assert.equal(sameUser.status, 200);
    assert.deepEqual(await sameUser.json(), { answer: 'private answer' });
    const otherUser = await send(authToken, authOriginal, { authorization: 'Bearer other' });
    assert.equal(otherUser.status, 409);
    const otherText = await otherUser.text();
    assert.deepEqual(JSON.parse(otherText), { ok: false, error: 'idempotency_conflict' });
    assert.ok(!otherText.includes('private answer'));
  } finally {
    await h.close();
  }
});

test('a resent form submission ID with different fields answers idempotency_conflict', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const token = await publish(h, formDefinition('fp-form'));
    assert.equal((await postForm(h.app, token, 'x')).status, 202);
    const same = await postForm(h.app, token, 'x');
    assert.equal(same.status, 409);
    assert.equal(((await same.json()) as Row).error, 'duplicate_submission');
    const changed = await postForm(h.app, token, 'x', { email: 'someone-else@example.com' });
    assert.equal(changed.status, 409);
    assert.equal(((await changed.json()) as Row).error, 'idempotency_conflict');
  } finally {
    await h.close();
  }
});

test('agent steps inside embedded and pinned subflows count toward the paid chat answer cap', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    assert.equal((await putLinkLimits(h, { max_paid_chat_answers_per_day_per_link: 2 })).status, 200);
    const childDefinition = (slug: string): Row => ({
      schema: 'archway.flows.definition.v1',
      slug,
      title: slug,
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [agentNode],
      edges: [{ from: 'start', port: 'out', to: agentNode.id }],
    });
    const embedded = await publish(h, chatDefinition('embedded-paid', { id: 'child', type: 'subflow', definition: childDefinition('embedded-child') }));
    const slug = 'pinned-child';
    assert.equal((await h.app.request('/v1/flows', { method: 'POST', headers: h.headers, body: JSON.stringify({ slug, title: slug }) })).status, 201);
    const version = await h.app.request(`/v1/flows/${slug}/versions`, { method: 'POST', headers: h.headers, body: JSON.stringify(childDefinition(slug)) });
    assert.equal(version.status, 201, await version.clone().text());
    assert.equal((await h.app.request(`/v1/flows/${slug}/publish`, { method: 'POST', headers: h.headers, body: '{}' })).status, 200);
    const { versionId } = await flowIds(h, slug);
    const pinned = await publish(h, chatDefinition('pinned-paid', { id: 'child', type: 'subflow', flowSlug: slug, flowVersionId: versionId }));
    const plain = await publish(h, chatDefinition('plain-sub', { id: 'child', type: 'subflow', definition: { ...childDefinition('plain-child'), nodes: [noopNode], edges: [{ from: 'start', port: 'out', to: 'done' }] } }));
    for (const linkToken of [embedded, pinned]) {
      for (let i = 0; i < 2; i++) assert.equal((await postChat(h.app, linkToken, `${linkToken.slice(0, 6)}_${i}`)).status, 202);
      await completeRuns(h);
      const blocked = await postChat(h.app, linkToken, `${linkToken.slice(0, 6)}_over`);
      assert.equal(blocked.status, 429);
      assert.deepEqual(await blocked.json(), { ok: false, error: 'link_limit_exceeded' });
    }
    for (let i = 0; i < 3; i++) assert.equal((await postChat(h.app, plain, `plain_${i}`)).status, 202);
  } finally {
    await h.close();
  }
});

test('a run that fails to start is refunded on the UTC day it started', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const token = await publish(h, formDefinition('refund-day'));
    const { flowId } = await flowIds(h, 'refund-day');
    const today = utcDay(NOW);
    const yesterday = utcDay(NOW - 86_400);
    const app = h.makeApp({
      workflowStarter: {
        async startWorkflow(req) {
          await h.admin.query('UPDATE fl_runs SET started_at=to_timestamp($2::double precision) WHERE org_id=$1 AND id=$3', [h.orgId, NOW - 86_400, req.runRecordId]);
          await h.admin.query(
            "UPDATE fl_state_kv SET key=replace(key,$2,$3) WHERE org_id=$1 AND namespace='public_link_usage' AND key LIKE 'runs:%'",
            [h.orgId, today, yesterday],
          );
          throw new WorkflowBridgeError('not started', 503, true);
        },
      },
    });
    const failed = await postForm(app, token, 'late');
    assert.equal(failed.status, 503, await failed.clone().text());
    assert.equal(await linkUsageCount(h, flowId, 'form', 'runs', yesterday), 0);
    assert.equal(await linkUsageCount(h, flowId, 'form', 'runs', today), 0);
    const run = await h.admin.query<{ status: string }>("SELECT status FROM fl_runs WHERE org_id=$1 AND trigger_payload_json->>'submissionId'='sub_late'", [h.orgId]);
    assert.equal(run.rows[0]?.status, 'start_failed');
  } finally {
    await h.close();
  }
});

test('a retried timed-out run must fit within the open-run cap', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const token = await publish(h, formDefinition('retry-cap'));
    let uncertain = true;
    const app = h.makeApp({
      workflowStarter: {
        async startWorkflow(req) {
          if (uncertain) throw new WorkflowBridgeError('uncertain', 504, false);
          return { workflowId: req.workflowId, runId: `run_${randomUUID()}`, alreadyExists: false };
        },
      },
    });
    assert.equal((await putLinkLimits(h, { max_open_runs_per_link: 3 })).status, 200);
    assert.equal((await postForm(app, token, 'cap')).status, 504);
    await h.admin.query("UPDATE fl_runs SET status='timed_out' WHERE org_id=$1 AND trigger_payload_json->>'submissionId'='sub_cap'", [h.orgId]);
    uncertain = false;
    for (let i = 0; i < 3; i++) assert.equal((await postForm(app, token, `open_${i}`)).status, 202);
    const blocked = await postForm(app, token, 'cap');
    assert.equal(blocked.status, 429);
    assert.deepEqual(await blocked.json(), { ok: false, error: 'link_limit_exceeded' });
    const still = await h.admin.query<{ status: string }>("SELECT status FROM fl_runs WHERE org_id=$1 AND trigger_payload_json->>'submissionId'='sub_cap'", [h.orgId]);
    assert.equal(still.rows[0]?.status, 'timed_out');
    await completeRuns(h);
    assert.equal((await postForm(app, token, 'cap')).status, 202);
  } finally {
    await h.close();
  }
});

test('link limits stay below a small organization quota and null resets succeed', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const quota = await putOrgQuota(h, { max_concurrent_runs: 10, max_runs_per_day: 50 });
    assert.equal(quota.status, 200, await quota.clone().text());
    assert.equal((await putLinkLimits(h, { max_open_runs_per_link: 10 })).status, 400);
    assert.equal((await putLinkLimits(h, { max_runs_per_day_per_link: 50 })).status, 400);
    const reset = await putLinkLimits(h, { max_open_runs_per_link: null, max_runs_per_day_per_link: null, max_paid_chat_answers_per_day_per_link: null });
    assert.equal(reset.status, 200, await reset.clone().text());
    assert.deepEqual(await reset.json(), {
      ok: true,
      org_id: h.orgId,
      max_open_runs_per_link: 25,
      max_runs_per_day_per_link: 1000,
      max_paid_chat_answers_per_day_per_link: 200,
      effective: { max_open_runs_per_link: 1, max_runs_per_day_per_link: 5, max_paid_chat_answers_per_day_per_link: 5 },
    });
    const tokenA = await publish(h, formDefinition('small-a'));
    const tokenB = await publish(h, formDefinition('small-b'));
    assert.equal((await postForm(h.app, tokenA, 'open_0')).status, 202);
    const openBlocked = await postForm(h.app, tokenA, 'open_over');
    assert.equal(openBlocked.status, 429);
    assert.deepEqual(await openBlocked.json(), { ok: false, error: 'link_limit_exceeded' });
    assert.equal((await postForm(h.app, tokenB, 'b_open')).status, 202);
    await completeRuns(h);
    for (let i = 1; i < 5; i++) {
      assert.equal((await postForm(h.app, tokenA, `day_${i}`)).status, 202, `day_${i}`);
      await completeRuns(h);
    }
    const dayBlocked = await postForm(h.app, tokenA, 'day_over');
    assert.equal(dayBlocked.status, 429);
    assert.deepEqual(await dayBlocked.json(), { ok: false, error: 'link_limit_exceeded' });
    assert.equal((await postForm(h.app, tokenB, 'b_day')).status, 202);
  } finally {
    await h.close();
  }
});

test('per-link rate limiting lets link B through while link A is rate-limited (form and chat)', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const tightLimiter = new TenantRateLimiter({ capacity: 3, refillPerSec: 0.0001 });
    const app = h.makeApp({ ingressRateLimiter: tightLimiter });
    const harness = { ...h, app };
    const formA = await publish(harness, formDefinition('rl-form-a'));
    const formB = await publish(harness, formDefinition('rl-form-b'));
    const chatA = await publish(harness, chatDefinition('rl-chat-a', noopNode));
    const chatB = await publish(harness, chatDefinition('rl-chat-b', noopNode));
    let formHit429 = false;
    for (let i = 0; i < 20; i++) {
      const res = await postForm(app, formA, `spam_${i}`, {}, { 'cf-connecting-ip': `198.51.100.${i + 1}` });
      if (res.status === 429) {
        assert.equal(((await res.json()) as Row).error, 'rate_limited');
        const bRes = await postForm(app, formB, 'b_ok', {}, { 'cf-connecting-ip': '198.51.100.200' });
        assert.equal(bRes.status, 202, await bRes.clone().text());
        formHit429 = true;
        break;
      }
      await completeRuns(h);
    }
    assert.ok(formHit429);
    let chatHit429 = false;
    for (let i = 0; i < 20; i++) {
      const res = await postChat(app, chatA, `spam_${i}`, { 'cf-connecting-ip': `198.51.100.${i + 1}` });
      if (res.status === 429) {
        assert.equal(((await res.json()) as Row).error, 'rate_limited');
        const bRes = await postChat(app, chatB, 'b_ok', { 'cf-connecting-ip': '198.51.100.200' });
        assert.equal(bRes.status, 202, await bRes.clone().text());
        chatHit429 = true;
        break;
      }
      await completeRuns(h);
    }
    assert.ok(chatHit429);
  } finally {
    await h.close();
  }
});

test('effectiveLinkLimits computes a tenth of the organization quota', () => {
  const q = (concurrent: number, daily: number): OrgQuota => ({
    max_concurrent_runs: concurrent,
    max_runs_per_day: daily,
    max_runs_per_month: 999_999,
    max_steps_per_month: 999_999,
  });
  assert.deepEqual(effectiveLinkLimits(DEFAULT_LINK_LIMITS, q(250, 10_000)), {
    max_open_runs_per_link: 25,
    max_runs_per_day_per_link: 1_000,
    max_paid_chat_answers_per_day_per_link: 200,
  });
  assert.deepEqual(effectiveLinkLimits(DEFAULT_LINK_LIMITS, q(25, 250)), {
    max_open_runs_per_link: 2,
    max_runs_per_day_per_link: 25,
    max_paid_chat_answers_per_day_per_link: 25,
  });
  assert.deepEqual(effectiveLinkLimits(DEFAULT_LINK_LIMITS, q(10, 50)), {
    max_open_runs_per_link: 1,
    max_runs_per_day_per_link: 5,
    max_paid_chat_answers_per_day_per_link: 5,
  });
  assert.deepEqual(effectiveLinkLimits(DEFAULT_LINK_LIMITS, q(1, 1)), {
    max_open_runs_per_link: 1,
    max_runs_per_day_per_link: 1,
    max_paid_chat_answers_per_day_per_link: 1,
  });
});

test('parseForwardedClientSecrets rejects secrets shorter than 32 bytes', () => {
  assert.throws(
    () => parseForwardedClientSecrets({ ARCHWAY_FLOWS_FORWARDED_IP_SECRET: 'short' }),
    /at least 32 bytes/,
  );
});

test('parseForwardedClientSecrets rejects a secret equal to ARCHWAY_FLOWS_INTERNAL_SECRET', () => {
  const shared = 'this-is-the-internal-secret-at-32-bytes';
  assert.throws(
    () => parseForwardedClientSecrets({ ARCHWAY_FLOWS_FORWARDED_IP_SECRET: shared }, [shared]),
    /must not equal ARCHWAY_FLOWS_INTERNAL_SECRET/,
  );
});

test('parseForwardedClientSecrets rejects a secret equal to a previous internal secret', () => {
  const previous = 'previous-internal-secret-at-32-bytes!';
  assert.throws(
    () => parseForwardedClientSecrets({ ARCHWAY_FLOWS_FORWARDED_IP_SECRET: previous }, [undefined, previous]),
    /ARCHWAY_FLOWS_FORWARDED_IP_SECRET must not equal ARCHWAY_FLOWS_INTERNAL_SECRET/,
  );
});

test('parseForwardedClientSecrets names ARCHWAY_FLOWS_FORWARDED_IP_SECRET_PREVIOUS when a previous secret collides', () => {
  const internal = 'previous-collision-internal-secret-32b';
  const distinct = 'primary-forwarded-secret-distinct-32b!';
  assert.throws(
    () =>
      parseForwardedClientSecrets(
        {
          ARCHWAY_FLOWS_FORWARDED_IP_SECRET: distinct,
          ARCHWAY_FLOWS_FORWARDED_IP_SECRET_PREVIOUS: internal,
        },
        [internal],
      ),
    /ARCHWAY_FLOWS_FORWARDED_IP_SECRET_PREVIOUS must not equal ARCHWAY_FLOWS_INTERNAL_SECRET/,
  );
});

test('parseForwardedClientSecrets accepts distinct secrets of 32+ bytes', () => {
  const result = parseForwardedClientSecrets(
    {
      ARCHWAY_FLOWS_FORWARDED_IP_SECRET: 'forwarded-secret-abcdefghij-32bytes',
      ARCHWAY_FLOWS_FORWARDED_IP_SECRET_PREVIOUS: 'old-forwarded-secret-abcdefghij-32b',
    },
    ['completely-different-internal-secret!!'],
  );
  assert.deepEqual(result, ['forwarded-secret-abcdefghij-32bytes', 'old-forwarded-secret-abcdefghij-32b']);
});

test('forwarded address warnings emit at most once per reason per app instance', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const warnings: Record<string, unknown>[] = [];
    let clock = NOW;
    const app = h.makeApp({ nowSec: () => clock, logWarn: (entry) => { warnings.push(entry); } });
    const token = await publish({ ...h, app }, formDefinition('warn-unconfigured'));
    for (let i = 0; i < 3; i++) {
      clock = NOW + i * 20;
      await postForm(app, token, `uncfg_${i}`, {}, {
        'x-archway-forwarded-for': `10.0.0.${i + 1}`,
        'x-archway-forwarded-signature': 'v1,1760000000,fakesig',
      });
    }
    assert.equal(warnings.filter(w => w.reason === 'forwarded_ip_secret_unconfigured').length, 1);
    clock = NOW + 60;
    await postForm(app, token, 'uncfg_next_min', {}, {
      'x-archway-forwarded-for': '10.0.0.99',
      'x-archway-forwarded-signature': 'v1,1760000000,fakesig',
    });
    const unconfigured = warnings.filter(w => w.reason === 'forwarded_ip_secret_unconfigured');
    assert.equal(unconfigured.length, 2);
    for (const w of unconfigured) {
      const serialized = JSON.stringify(w);
      assert.ok(!serialized.includes('10.0.0.'), 'warning must not contain an IP address');
      assert.ok(!serialized.includes('fakesig'), 'warning must not contain a header value');
    }
    assert.equal(warnings.filter(w => w.reason === 'forwarded_ip_signature_invalid').length, 0);
  } finally {
    await h.close();
  }
});

test('invalid forwarded signature emits exactly one warning', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const secret = 'warn-test-forwarded-secret-0123456789';
    const warnings: Record<string, unknown>[] = [];
    let clock = NOW;
    const app = h.makeApp({
      nowSec: () => clock,
      forwardedClientSecrets: [secret],
      logWarn: (entry) => { warnings.push(entry); },
    });
    const token = await publish({ ...h, app }, formDefinition('warn-invalid'));
    for (let i = 0; i < 3; i++) {
      clock = NOW + i * 20;
      await postForm(app, token, `inv_${i}`, {}, {
        'x-archway-forwarded-for': `10.1.1.${i + 1}`,
        'x-archway-forwarded-signature': 'v1,1760000000,badsig',
      });
    }
    assert.equal(warnings.filter(w => w.reason === 'forwarded_ip_signature_invalid').length, 1);
    clock = NOW + 60;
    await postForm(app, token, 'inv_next_min', {}, {
      'x-archway-forwarded-for': '10.1.1.99',
      'x-archway-forwarded-signature': 'v1,1760000000,badsig',
    });
    const invalid = warnings.filter(w => w.reason === 'forwarded_ip_signature_invalid');
    assert.equal(invalid.length, 2);
    for (const w of invalid) {
      const serialized = JSON.stringify(w);
      assert.ok(!serialized.includes('10.1.1.'), 'warning must not contain an IP address');
      assert.ok(!serialized.includes('badsig'), 'warning must not contain a header value');
      assert.ok(!serialized.includes(secret), 'warning must not contain the secret');
    }
    assert.equal(warnings.filter(w => w.reason === 'forwarded_ip_secret_unconfigured').length, 0);
  } finally {
    await h.close();
  }
});

test('valid signed forwarded requests emit zero warnings', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const secret = 'valid-test-forwarded-secret-012345678';
    const warnings: Record<string, unknown>[] = [];
    const app = h.makeApp({
      forwardedClientSecrets: [secret],
      logWarn: (entry) => { warnings.push(entry); },
    });
    const token = await publish({ ...h, app }, formDefinition('warn-valid'));
    for (let i = 0; i < 3; i++) {
      const address = `10.2.2.${i + 1}`;
      await postForm(app, token, `val_${i}`, {}, {
        'x-archway-forwarded-for': address,
        'x-archway-forwarded-signature': signForwardedClient(address, secret, NOW),
      });
    }
    assert.equal(warnings.length, 0);
  } finally {
    await h.close();
  }
});

test('form ingress rejects lossy numbers and integers while keeping exact decimals and trailing zeros', async t => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const token = await publish(
      h,
      formDefinition('form-number-precision', [
        { name: 'email', label: 'Email', type: 'email', required: true },
        { name: 'score', label: 'Score', type: 'number', required: false },
        { name: 'count', label: 'Count', type: 'integer', required: false },
      ]),
    );
    const sendRaw = (rawBody: string) =>
      h.app.request(`/v1/ingress/forms/${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: rawBody,
      });

    for (const [idx, badLiteral] of ['12345678901234567890', '9007199254740993', '1.0000000000000001', '4e-324', '1e-400', '1e400'].entries()) {
      const res = await sendRaw(`{"submissionId":"bad_${idx}","fields":{"email":"person@example.com","score":${badLiteral}}}`);
      assert.equal(res.status, 400, `expected 400 for ${badLiteral}`);
      const payload = (await res.json()) as { error?: string };
      assert.equal(payload.error, 'Invalid number field: score');
    }

    const escapedBody = '{"submissionId":"bad_esc","fields":{"email":"person@example.com","\\u0073core":12345678901234567890}}';
    assert.ok(escapedBody.includes('\\u0073core'));
    const escapedBad = await sendRaw(escapedBody);
    assert.equal(escapedBad.status, 400);

    const longZeroStart = performance.now();
    const longZeroRes = await sendRaw(
      `{"submissionId":"bad_long_zeros","fields":{"email":"person@example.com","score":0.1${'0'.repeat(200_000)}1}}`,
    );
    const longZeroMs = performance.now() - longZeroStart;
    assert.equal(longZeroRes.status, 400);
    assert.equal(((await longZeroRes.json()) as { error?: string }).error, 'Invalid number field: score');
    assert.ok(longZeroMs < 1_000, `expected < 1000 ms, took ${longZeroMs} ms`);

    const lossyInteger = await sendRaw('{"submissionId":"bad_int","fields":{"email":"person@example.com","count":1.0000000000000001}}');
    assert.equal(lossyInteger.status, 400);
    assert.equal(((await lossyInteger.json()) as { error?: string }).error, 'Invalid integer field: count');

    const okInteger = await sendRaw('{"submissionId":"good_int","fields":{"email":"person@example.com","count":1}}');
    assert.equal(okInteger.status, 202, await okInteger.clone().text());
    await completeRuns(h);

    const negZeroInteger = await sendRaw('{"submissionId":"good_int_neg0","fields":{"email":"person@example.com","count":-0}}');
    assert.equal(negZeroInteger.status, 202, await negZeroInteger.clone().text());
    await completeRuns(h);

    for (const [idx, goodLiteral] of [
      '0.30000000000000004',
      '1234567890123456',
      '9007199254740992',
      '1.500000000000000000',
      '1.10',
      '10000000000000000',
      '1e21',
      '5e-324',
      '0.0000015',
      '0',
      '0.00',
      '-0',
    ].entries()) {
      const res = await sendRaw(`{"submissionId":"good_${idx}","fields":{"email":"person@example.com","score":${goodLiteral}}}`);
      assert.equal(res.status, 202, `expected 202 for ${goodLiteral}: ${await res.clone().text()}`);
      await completeRuns(h);
    }

    const nestedMetadataOk = await sendRaw(
      '{"submissionId":"good_meta","metadata":{"fields":{"score":12345678901234567890}},"fields":{"email":"person@example.com","score":42}}',
    );
    assert.equal(nestedMetadataOk.status, 202, await nestedMetadataOk.clone().text());
    await completeRuns(h);

    const dupKeyLastWinsOk = await sendRaw(
      '{"submissionId":"good_dup","fields":{"email":"person@example.com","score":12345678901234567890,"score":42}}',
    );
    assert.equal(dupKeyLastWinsOk.status, 202, await dupKeyLastWinsOk.clone().text());
  } finally {
    await h.close();
  }
});
