import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { createPool, applyControlPlaneSchema } from '@archwayai/flows-db';
import { WEBHOOK_PROVIDER_IDS } from '@archwayai/flows-config';
import {
  createApp,
  createStaticTokenAuthResolver,
  signWebhookBody,
  verifyProviderWebhook,
} from '../dist/index.js';
import type { StartWorkflowRequest } from '../dist/index.js';

const NOW = 1_800_000_000;
const SECRET = 'wh-provider-test-secret-0123456789';
const WHSEC_RAW = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
const WHSEC_SECRET = `whsec_${WHSEC_RAW.toString('base64')}`;
const BASE_URL = 'https://flows.example.test/v1/ingress/webhooks/flw_tok_1';

function h(entries: Record<string, string>): Headers {
  return new Headers(entries);
}

test('all 15 SaaS webhook providers verify authentic signatures and reject tampering/replays', () => {
  {
    const raw = Buffer.from(JSON.stringify({ event_id: 'arch_1', type: 'custom.ping' }));
    const sig = signWebhookBody(raw, SECRET, NOW);
    const ok = verifyProviderWebhook({ provider: 'archway', rawBody: raw, headers: h({ 'x-archway-signature': sig }), secret: SECRET, canonicalUrl: BASE_URL, nowSec: NOW });
    assert.equal(ok.ok, true);
    if (ok.ok && ok.kind === 'event') {
      assert.equal(ok.eventType, 'custom.ping');
      assert.equal(ok.deliveryId, 'arch_1');
    }
    const expired = verifyProviderWebhook({ provider: 'archway', rawBody: raw, headers: h({ 'x-archway-signature': sig }), secret: SECRET, canonicalUrl: BASE_URL, nowSec: NOW + 301 });
    assert.equal(expired.ok, false);
  }

  {
    const raw = Buffer.from(JSON.stringify({ id: 9001, name: '#1042' }));
    const mac = createHmac('sha256', SECRET).update(raw).digest('base64');
    const ok = verifyProviderWebhook({
      provider: 'shopify',
      rawBody: raw,
      headers: h({ 'x-shopify-hmac-sha256': mac, 'x-shopify-topic': 'orders/create', 'x-shopify-webhook-id': 'sh_del_1' }),
      secret: SECRET,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(ok.ok, true);
    if (ok.ok && ok.kind === 'event') {
      assert.equal(ok.eventType, 'orders/create');
      assert.equal(ok.deliveryId, 'sh_del_1');
    }
    const bad = verifyProviderWebhook({
      provider: 'shopify',
      rawBody: Buffer.from(`${raw.toString()} `),
      headers: h({ 'x-shopify-hmac-sha256': mac }),
      secret: SECRET,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(bad.ok, false);
  }

  {
    const raw = Buffer.from(JSON.stringify({ id: 'evt_stripe_1', type: 'payment_intent.succeeded' }));
    const sig = signWebhookBody(raw, SECRET, NOW);
    const ok = verifyProviderWebhook({ provider: 'stripe', rawBody: raw, headers: h({ 'stripe-signature': sig }), secret: SECRET, canonicalUrl: BASE_URL, nowSec: NOW });
    assert.equal(ok.ok, true);
    if (ok.ok && ok.kind === 'event') {
      assert.equal(ok.eventType, 'payment_intent.succeeded');
      assert.equal(ok.deliveryId, 'evt_stripe_1');
    }
    const old = verifyProviderWebhook({ provider: 'stripe', rawBody: raw, headers: h({ 'stripe-signature': sig }), secret: SECRET, canonicalUrl: BASE_URL, nowSec: NOW + 400 });
    assert.equal(old.ok, false);
  }

  {
    const challengeRaw = Buffer.from(JSON.stringify({ type: 'url_verification', challenge: 'chal_abc123' }));
    const challengeSig = `v0=${createHmac('sha256', SECRET).update(`v0:${NOW}:${challengeRaw.toString()}`).digest('hex')}`;
    const chalOk = verifyProviderWebhook({
      provider: 'slack',
      rawBody: challengeRaw,
      headers: h({ 'x-slack-request-timestamp': String(NOW), 'x-slack-signature': challengeSig }),
      secret: SECRET,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(chalOk.ok, true);
    if (chalOk.ok) {
      assert.equal(chalOk.kind, 'challenge');
      if (chalOk.kind === 'challenge') assert.deepEqual(chalOk.responseBody, { challenge: 'chal_abc123' });
    }
    const chalBad = verifyProviderWebhook({
      provider: 'slack',
      rawBody: challengeRaw,
      headers: h({ 'x-slack-request-timestamp': String(NOW), 'x-slack-signature': 'v0=' + '0'.repeat(64) }),
      secret: SECRET,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(chalBad.ok, false);

    const evtRaw = Buffer.from(JSON.stringify({ event_id: 'Ev01', type: 'event_callback', event: { type: 'app_mention', text: 'hi' } }));
    const evtSig = `v0=${createHmac('sha256', SECRET).update(`v0:${NOW}:${evtRaw.toString()}`).digest('hex')}`;
    const evtOk = verifyProviderWebhook({
      provider: 'slack',
      rawBody: evtRaw,
      headers: h({ 'x-slack-request-timestamp': String(NOW), 'x-slack-signature': evtSig }),
      secret: SECRET,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(evtOk.ok, true);
    if (evtOk.ok && evtOk.kind === 'event') {
      assert.equal(evtOk.eventType, 'app_mention');
      assert.equal(evtOk.deliveryId, 'Ev01');
    }
  }

  {
    const pingRaw = Buffer.from(JSON.stringify({ zen: 'Keep it logically awesome.' }));
    const pingSig = `sha256=${createHmac('sha256', SECRET).update(pingRaw).digest('hex')}`;
    const pingOk = verifyProviderWebhook({
      provider: 'github',
      rawBody: pingRaw,
      headers: h({ 'x-hub-signature-256': pingSig, 'x-github-event': 'ping', 'x-github-delivery': 'gh_ping_1' }),
      secret: SECRET,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(pingOk.ok, true);
    if (pingOk.ok) assert.equal(pingOk.kind, 'challenge');

    const prRaw = Buffer.from(JSON.stringify({ action: 'opened', number: 8 }));
    const prSig = `sha256=${createHmac('sha256', SECRET).update(prRaw).digest('hex')}`;
    const prOk = verifyProviderWebhook({
      provider: 'github',
      rawBody: prRaw,
      headers: h({ 'x-hub-signature-256': prSig, 'x-github-event': 'pull_request', 'x-github-delivery': 'gh_pr_8' }),
      secret: SECRET,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(prOk.ok, true);
    if (prOk.ok && prOk.kind === 'event') {
      assert.equal(prOk.eventType, 'pull_request.opened');
      assert.equal(prOk.deliveryId, 'gh_pr_8');
    }
  }

  {
    const raw = Buffer.from(JSON.stringify({ type: 'Issue', action: 'create', webhookId: 'lin_1', webhookTimestamp: NOW * 1000 }));
    const sig = createHmac('sha256', SECRET).update(raw).digest('hex');
    const ok = verifyProviderWebhook({ provider: 'linear', rawBody: raw, headers: h({ 'linear-signature': sig }), secret: SECRET, canonicalUrl: BASE_URL, nowSec: NOW });
    assert.equal(ok.ok, true);
    if (ok.ok && ok.kind === 'event') {
      assert.equal(ok.eventType, 'Issue.create');
      assert.equal(ok.deliveryId, 'lin_1');
    }
    const stale = verifyProviderWebhook({ provider: 'linear', rawBody: raw, headers: h({ 'linear-signature': sig }), secret: SECRET, canonicalUrl: BASE_URL, nowSec: NOW + 400 });
    assert.equal(stale.ok, false);
  }

  {
    const raw = Buffer.from(JSON.stringify({ event: 'ticket-created', event_id: 'gor_1' }));
    const sig = createHmac('sha256', SECRET).update(raw).digest('hex');
    const ok = verifyProviderWebhook({ provider: 'gorgias', rawBody: raw, headers: h({ 'x-gorgias-signature': sig }), secret: SECRET, canonicalUrl: BASE_URL, nowSec: NOW });
    assert.equal(ok.ok, true);
    if (ok.ok && ok.kind === 'event') assert.equal(ok.eventType, 'ticket-created');
  }

  {
    const tsIso = new Date(NOW * 1000).toISOString();
    const raw = Buffer.from(JSON.stringify({ id: 'zd_1', type: 'zen:event-type:ticket.created' }));
    const sig = createHmac('sha256', SECRET).update(Buffer.concat([Buffer.from(tsIso), raw])).digest('base64');
    const ok = verifyProviderWebhook({
      provider: 'zendesk',
      rawBody: raw,
      headers: h({ 'x-zendesk-webhook-signature': sig, 'x-zendesk-webhook-signature-timestamp': tsIso, 'x-zendesk-webhook-invocation-id': 'zd_inv_1' }),
      secret: SECRET,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(ok.ok, true);
    if (ok.ok && ok.kind === 'event') assert.equal(ok.deliveryId, 'zd_inv_1');
  }

  {
    const raw = Buffer.from(JSON.stringify({ id: 'ic_1', topic: 'conversation.user.created' }));
    const sig256 = `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`;
    const ok256 = verifyProviderWebhook({ provider: 'intercom', rawBody: raw, headers: h({ 'x-hub-signature-256': sig256 }), secret: SECRET, canonicalUrl: BASE_URL, nowSec: NOW });
    assert.equal(ok256.ok, true);
    const sig1 = `sha1=${createHmac('sha1', SECRET).update(raw).digest('hex')}`;
    const ok1 = verifyProviderWebhook({ provider: 'intercom', rawBody: raw, headers: h({ 'x-hub-signature': sig1 }), secret: SECRET, canonicalUrl: BASE_URL, nowSec: NOW });
    assert.equal(ok1.ok, true);
  }

  {
    const tsMs = String(NOW * 1000);
    const raw = Buffer.from(JSON.stringify([{ eventId: 4001, subscriptionType: 'deal.propertyChange', objectId: 99 }]));
    const hsUrl = `${BASE_URL}?foo=a%3Ab`;
    const normalized = `${BASE_URL}?foo=a:b`;
    const sig = createHmac('sha256', SECRET).update(`POST${normalized}${raw.toString()}${tsMs}`).digest('base64');
    const ok = verifyProviderWebhook({
      provider: 'hubspot',
      rawBody: raw,
      headers: h({ 'x-hubspot-signature-v3': sig, 'x-hubspot-request-timestamp': tsMs }),
      secret: SECRET,
      canonicalUrl: hsUrl,
      nowSec: NOW,
    });
    assert.equal(ok.ok, true);
    if (ok.ok && ok.kind === 'event') {
      assert.equal(ok.eventType, 'deal.propertyChange');
      assert.equal(ok.deliveryId, '4001');
      assert.ok(Array.isArray(ok.payload.items));
    }
  }

  {
    const raw = Buffer.from(JSON.stringify({ data: { id: 'klv_1', type: 'profile.unsubscribed' } }));
    const sig = signWebhookBody(raw, SECRET, NOW);
    const ok = verifyProviderWebhook({ provider: 'klaviyo', rawBody: raw, headers: h({ 'klaviyo-signature': sig }), secret: SECRET, canonicalUrl: BASE_URL, nowSec: NOW });
    assert.equal(ok.ok, true);
    if (ok.ok && ok.kind === 'event') assert.equal(ok.eventType, 'profile.unsubscribed');
  }

  {
    const raw = Buffer.from(JSON.stringify({ type: 'email.bounced', data: { email_id: 're_1' } }));
    const msgId = 'msg_resend_1';
    const sigB64 = createHmac('sha256', WHSEC_RAW).update(Buffer.concat([Buffer.from(`${msgId}.${NOW}.`), raw])).digest('base64');
    const rotated = `v1,${Buffer.alloc(32, 1).toString('base64')} v1,${sigB64}`;
    const ok = verifyProviderWebhook({
      provider: 'resend',
      rawBody: raw,
      headers: h({ 'svix-id': msgId, 'svix-timestamp': String(NOW), 'svix-signature': rotated }),
      secret: WHSEC_SECRET,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(ok.ok, true);
    if (ok.ok && ok.kind === 'event') {
      assert.equal(ok.eventType, 'email.bounced');
      assert.equal(ok.deliveryId, msgId);
    }
  }

  {
    const raw = Buffer.from(JSON.stringify({ RecordType: 'Bounce', MessageID: 'pm_1' }));
    const sig = createHmac('sha256', SECRET).update(raw).digest('base64');
    const ok = verifyProviderWebhook({ provider: 'postmark', rawBody: raw, headers: h({ 'x-postmark-signature': sig }), secret: SECRET, canonicalUrl: BASE_URL, nowSec: NOW });
    assert.equal(ok.ok, true);
    if (ok.ok && ok.kind === 'event') {
      assert.equal(ok.eventType, 'Bounce');
      assert.equal(ok.deliveryId, 'pm_1');
    }
  }

  {
    const formRaw = Buffer.from('To=%2B15550100200&From=%2B15550100100&Body=YES&MessageSid=SM123&MessageStatus=received');
    const sortedConcat = `${BASE_URL}BodyYESFrom+15550100100MessageSidSM123MessageStatusreceivedTo+15550100200`;
    const sig = createHmac('sha1', SECRET).update(sortedConcat, 'utf8').digest('base64');
    const ok = verifyProviderWebhook({
      provider: 'twilio',
      rawBody: formRaw,
      headers: h({ 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', 'x-twilio-signature': sig }),
      secret: SECRET,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(ok.ok, true);
    if (ok.ok && ok.kind === 'event') {
      assert.equal(ok.eventType, 'received');
      assert.equal(ok.deliveryId, 'SM123');
      assert.equal(ok.payload.Body, 'YES');
    }
    const protoForm = Buffer.from('__proto__=bad&MessageSid=SM999');
    const badProto = verifyProviderWebhook({
      provider: 'twilio',
      rawBody: protoForm,
      headers: h({ 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig }),
      secret: SECRET,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(badProto.ok, false);

    const jsonRaw = Buffer.from(JSON.stringify({ id: 'tw_json_1', type: 'message.delivered' }));
    const bodyHash = createHash('sha256').update(jsonRaw).digest('hex');
    const jsonUrl = `${BASE_URL}?bodySHA256=${bodyHash}`;
    const jsonSig = createHmac('sha1', SECRET).update(jsonUrl, 'utf8').digest('base64');
    const jsonOk = verifyProviderWebhook({
      provider: 'twilio',
      rawBody: jsonRaw,
      headers: h({ 'content-type': 'application/json', 'x-twilio-signature': jsonSig }),
      secret: SECRET,
      canonicalUrl: jsonUrl,
      nowSec: NOW,
    });
    assert.equal(jsonOk.ok, true);
  }

  {
    const raw = Buffer.from(JSON.stringify({ type: 'order.created', data: { id: 'ord_1' } }));
    const msgId = 'msg_std_1';
    const sigB64 = createHmac('sha256', WHSEC_RAW).update(Buffer.concat([Buffer.from(`${msgId}.${NOW}.`), raw])).digest('base64');
    const ok = verifyProviderWebhook({
      provider: 'standard_webhooks',
      rawBody: raw,
      headers: h({ 'webhook-id': msgId, 'webhook-timestamp': String(NOW), 'webhook-signature': `v1,${sigB64}` }),
      secret: WHSEC_SECRET,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(ok.ok, true);
    if (ok.ok && ok.kind === 'event') {
      assert.equal(ok.eventType, 'order.created');
      assert.equal(ok.deliveryId, msgId);
    }
  }

  for (const provider of WEBHOOK_PROVIDER_IDS) {
    if (provider === 'archway') continue;
    const res = verifyProviderWebhook({
      provider,
      rawBody: Buffer.from('{}'),
      headers: h({}),
      secret: null,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(res.ok, false, `${provider} must fail closed without a secret`);
    if (!res.ok) assert.equal(res.status, 401);
  }
});

test('Postgres 18 provider webhook ingress: catalog, secret enforcement, topic/filter gating, Slack challenge, and delivery dedupe', async (t) => {
  const adminUrl = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!adminUrl) {
    t.skip('DATABASE_URL not configured');
    return;
  }
  const appUrlRaw = process.env.FLOWS_APP_DATABASE_URL;
  const parsedAppUrl = appUrlRaw ? new URL(appUrlRaw) : new URL(adminUrl);
  const appPassword = appUrlRaw
    ? decodeURIComponent(parsedAppUrl.password)
    : (process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026');
  if (!appUrlRaw) {
    parsedAppUrl.username = 'flows_app';
    parsedAppUrl.password = appPassword;
  }
  const adminPool = createPool(adminUrl, { connectionTimeoutMillis: 1000 });
  try {
    await adminPool.query('SELECT 1');
  } catch (error) {
    await adminPool.end();
    if (process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL) throw error;
    t.skip('Postgres unavailable');
    return;
  }
  try {
    const existingRole = await adminPool.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
    if (!existingRole.rows.length || process.env.FLOWS_TEST_BOOTSTRAP === '1') {
      await applyControlPlaneSchema(adminPool, { appPassword });
    }
  } finally {
    await adminPool.end();
  }
  const pool = createPool(parsedAppUrl.toString());
  t.after(async () => { await pool.end(); });

  const orgId = `org_whp_${randomUUID().slice(0, 8)}`;
  const token = `tok_${randomUUID()}`;
  const started: StartWorkflowRequest[] = [];
  const secrets = new Map<string, string>([
    ['env:ARCHWAY_FLOWS_WH_SHOPIFY', SECRET],
    ['env:ARCHWAY_FLOWS_WH_SLACK', SECRET],
  ]);

  const app = createApp({
    pool,
    authResolver: createStaticTokenAuthResolver({ [token]: { orgId, actorId: 'tester', orgRole: 'admin' } }),
    ingressResolver: () => null,
    webhookSecretResolver: (ref) => secrets.get(ref) ?? null,
    internalAuthSecret: 'internal-whp-secret',
    nowSec: () => NOW,
    workflowStarter: {
      async startWorkflow(req) {
        started.push(req);
        return { workflowId: req.workflowId, runId: `run_${randomUUID()}`, alreadyExists: false };
      },
    },
  });

  const authHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const catalogRes = await app.request('/v1/webhook-providers', { headers: authHeaders });
  assert.equal(catalogRes.status, 200);
  const catalogJson = (await catalogRes.json()) as { ok: boolean; providers: Array<{ id: string }> };
  assert.equal(catalogJson.ok, true);
  assert.equal(catalogJson.providers.length, 15);

  const shopifySlug = `shopify-orders-${randomUUID().slice(0, 6)}`;
  const shopifyDef = {
    schema: 'archway.flows.definition.v1',
    slug: shopifySlug,
    title: 'Shopify Paid Orders',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'on_order',
      type: 'webhook',
      provider: 'shopify',
      eventTypes: ['orders/create', 'orders/paid'],
      filter: { op: 'eq', path: 'payload.financial_status', value: 'paid' },
    },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'on_order', port: 'out', to: 'done' }],
  };
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authHeaders, body: JSON.stringify({ slug: shopifySlug, title: 'Shopify Paid Orders' }) })).status, 201);
  const verRes = await app.request(`/v1/flows/${shopifySlug}/versions`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ definition: shopifyDef }) });
  assert.equal(verRes.status, 201);
  const verJson = (await verRes.json()) as { id: string };
  assert.equal((await app.request(`/v1/flows/${shopifySlug}/publish`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ version_id: verJson.id }) })).status, 200);

  const noSecretMint = await app.request(`/v1/flows/${shopifySlug}/webhook-token`, { method: 'POST', headers: authHeaders, body: JSON.stringify({}) });
  assert.equal(noSecretMint.status, 422);

  const mintRes = await app.request(`/v1/flows/${shopifySlug}/webhook-token`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ webhook_secret_ref: 'env:ARCHWAY_FLOWS_WH_SHOPIFY' }),
  });
  assert.equal(mintRes.status, 201);
  const minted = (await mintRes.json()) as { token: string; provider: string; signature_header: string; ingress_path: string };
  assert.equal(minted.provider, 'shopify');
  assert.equal(minted.signature_header, 'X-Shopify-Hmac-Sha256');
  assert.equal(minted.ingress_path, `/v1/ingress/webhooks/${minted.token}`);

  const ignoredRaw = JSON.stringify({ id: 1, financial_status: 'paid' });
  const ignoredSig = createHmac('sha256', SECRET).update(ignoredRaw).digest('base64');
  const ignoredRes = await app.request(minted.ingress_path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-shopify-hmac-sha256': ignoredSig, 'x-shopify-topic': 'products/update', 'x-shopify-webhook-id': 'sh_ign_1' },
    body: ignoredRaw,
  });
  assert.equal(ignoredRes.status, 202);
  assert.equal(started.length, 0);

  const filteredRaw = JSON.stringify({ id: 2, financial_status: 'pending' });
  const filteredSig = createHmac('sha256', SECRET).update(filteredRaw).digest('base64');
  const filteredRes = await app.request(minted.ingress_path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-shopify-hmac-sha256': filteredSig, 'x-shopify-topic': 'orders/create', 'x-shopify-webhook-id': 'sh_flt_1' },
    body: filteredRaw,
  });
  assert.equal(filteredRes.status, 202);
  assert.equal(started.length, 0);

  const paidRaw = JSON.stringify({ id: 3, name: '#1042', financial_status: 'paid' });
  const paidSig = createHmac('sha256', SECRET).update(paidRaw).digest('base64');
  const paidHeaders = { 'content-type': 'application/json', 'x-shopify-hmac-sha256': paidSig, 'x-shopify-topic': 'orders/paid', 'x-shopify-webhook-id': 'sh_paid_1042' };
  const paidRes = await app.request(minted.ingress_path, { method: 'POST', headers: paidHeaders, body: paidRaw });
  assert.equal(paidRes.status, 202);
  assert.equal(started.length, 1);
  assert.equal(started[0]!.event.provider, 'shopify');
  assert.equal(started[0]!.event.eventType, 'orders/paid');
  assert.equal(started[0]!.event.deliveryId, 'sh_paid_1042');
  assert.equal(started[0]!.event.verified, true);
  assert.deepEqual(started[0]!.event.payload, { id: 3, name: '#1042', financial_status: 'paid' });

  const dupRes = await app.request(minted.ingress_path, { method: 'POST', headers: paidHeaders, body: paidRaw });
  assert.equal(dupRes.status, 409);
  assert.equal(started.length, 1);

  const slackSlug = `slack-events-${randomUUID().slice(0, 6)}`;
  const slackDef = {
    schema: 'archway.flows.definition.v1',
    slug: slackSlug,
    title: 'Slack Mentions',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'on_slack', type: 'webhook', provider: 'slack' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'on_slack', port: 'out', to: 'done' }],
  };
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authHeaders, body: JSON.stringify({ slug: slackSlug, title: 'Slack Mentions' }) })).status, 201);
  const sVer = (await (await app.request(`/v1/flows/${slackSlug}/versions`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ definition: slackDef }) })).json()) as { id: string };
  assert.equal((await app.request(`/v1/flows/${slackSlug}/publish`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ version_id: sVer.id }) })).status, 200);
  const sMint = (await (await app.request(`/v1/flows/${slackSlug}/webhook-token`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ webhook_secret_ref: 'env:ARCHWAY_FLOWS_WH_SLACK' }) })).json()) as { ingress_path: string };

  const chalBody = JSON.stringify({ type: 'url_verification', challenge: 'slack_chal_99' });
  const chalSig = `v0=${createHmac('sha256', SECRET).update(`v0:${NOW}:${chalBody}`).digest('hex')}`;
  const unsignedChal = await app.request(sMint.ingress_path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: chalBody });
  assert.equal(unsignedChal.status, 401);
  const signedChal = await app.request(sMint.ingress_path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': String(NOW), 'x-slack-signature': chalSig },
    body: chalBody,
  });
  assert.equal(signedChal.status, 200);
  assert.deepEqual(await signedChal.json(), { challenge: 'slack_chal_99' });
  assert.equal(started.length, 1);
});
