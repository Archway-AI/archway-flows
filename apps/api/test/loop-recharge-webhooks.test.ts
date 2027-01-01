import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';
import {
  createApp,
  resolveTriggerWebhookProvider,
  verifyProviderWebhook,
  type StartWorkflowRequest,
} from '../dist/index.js';

const NOW = 1_800_000_000;
const BASE_URL = 'https://flows.example.test/v1/ingress/webhooks/flw_tok_native';
const LOOP_SECRET = 'whsec_loop_returns_signing_secret_0123456789';
const RECHARGE_SECRET = 'recharge_api_client_secret_0123456789abcdef';
const UNSAFE_ID_STR = '9007199254740993';
const UNSAFE_ID_ALT_STR = '9007199254740995';
const UNSAFE_ID_CUSTOMER_STR = '9007199254740997';

function h(entries: Record<string, string>): Headers {
  return new Headers(entries);
}

function signLoop(rawBody: Buffer, secret = LOOP_SECRET): string {
  return createHmac('sha256', secret).update(rawBody).digest('base64');
}

function signRecharge(rawBody: Buffer, secret = RECHARGE_SECRET): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

function createWebhookIngressHarness(
  flowsByTokenHash: Map<
    string,
    {
      readonly orgId: string;
      readonly flowId: string;
      readonly slug: string;
      readonly subscriptionId: string;
      readonly versionId: string;
      readonly definition: Record<string, unknown>;
      readonly webhookSecretRef: string | null;
    }
  >,
  secrets: ReadonlyMap<string, string>,
) {
  const started: StartWorkflowRequest[] = [];
  const dedupe = new Map<string, { state?: string; nonce: string }>();
  const runRows = new Map<string, { id: string; workflow_id: string; status: string }>();

  const makeClient = (orgId: string) => ({
    async query(sql: string, args: unknown[] = []) {
      if (sql.startsWith('SELECT f.id,f.slug,v.id AS version_id')) {
        const subId = String(args[0]);
        const tokenHash = String(args[1]);
        const entry = flowsByTokenHash.get(tokenHash);
        if (!entry || entry.orgId !== orgId || entry.subscriptionId !== subId) return { rows: [] };
        return {
          rows: [
            {
              id: entry.flowId,
              slug: entry.slug,
              version_id: entry.versionId,
              definition_json: entry.definition,
              webhook_secret_ref: entry.webhookSecretRef,
              version_created_at: new Date(NOW * 1000).toISOString(),
            },
          ],
        };
      }
      if (sql.includes('fl_consume_run_quota')) {
        return { rows: [{ exceeded_metric: null, quota_limit: 0, current_usage: 0 }] };
      }
      if (sql.startsWith('INSERT INTO fl_dedupe_keys')) {
        const key = String(args[1]);
        if (dedupe.has(key)) return { rows: [], rowCount: 0 };
        dedupe.set(key, JSON.parse(String(args[2])));
        return { rows: [{ dedupe_key: key }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT metadata_json FROM fl_dedupe_keys WHERE scope='webhook_signature'")) {
        const entry = dedupe.get(String(args[0]));
        return { rows: entry ? [{ metadata_json: entry }] : [] };
      }
      if (sql.startsWith('UPDATE fl_dedupe_keys SET metadata_json=')) {
        const key = String(args[0]);
        if (dedupe.get(key)?.nonce === String(args[1])) {
          dedupe.set(key, JSON.parse(String(args[2])));
        }
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('DELETE FROM fl_dedupe_keys')) {
        const key = String(args[0]);
        if (dedupe.get(key)?.nonce === String(args[1])) dedupe.delete(key);
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('SELECT status FROM fl_runs WHERE workflow_id=')) {
        const wf = String(args[0]);
        const found = [...runRows.values()].find(r => r.workflow_id === wf);
        return { rows: found ? [{ status: found.status }] : [] };
      }
      if (sql.startsWith('INSERT INTO fl_runs')) {
        const wf = String(args[2]);
        if ([...runRows.values()].some(r => r.workflow_id === wf)) return { rows: [] };
        const id = String(args[0]);
        runRows.set(id, { id, workflow_id: wf, status: 'pending' });
        return { rows: [{ id }] };
      }
      if (sql.startsWith('UPDATE fl_runs SET run_id=')) {
        const row = runRows.get(String(args[0]));
        if (row && row.status === 'pending') row.status = String(args[2]);
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  });

  let activeOrgId = 'org_default';
  const pool = {
    async query(sql: string, args: unknown[] = []) {
      if (sql.includes('lookup_subscription_by_token_hash') || sql.includes('subscription_token_hash')) {
        const tokenHash = String(args[0]);
        const entry = flowsByTokenHash.get(tokenHash);
        if (!entry) return { rows: [] };
        activeOrgId = entry.orgId;
        return { rows: [{ org_id: entry.orgId, flow_id: entry.flowId, subscription_id: entry.subscriptionId }] };
      }
      return { rows: [] };
    },
    async connect() {
      const client = makeClient(activeOrgId);
      return {
        async query(sql: string, args: unknown[] = []) {
          if (sql.includes("set_config('app.org_id'")) {
            activeOrgId = String(args[0]);
            return { rows: [] };
          }
          return client.query(sql, args);
        },
        release() {
          client.release();
        },
      };
    },
  } as unknown as Pool;

  const app = createApp({
    pool,
    authResolver: () => null,
    ingressResolver: () => null,
    webhookSecretResolver: ref => secrets.get(ref) ?? null,
    internalAuthSecret: 'internal-loop-recharge-test-secret',
    publicBaseUrl: 'https://flows.example.com',
    nowSec: () => NOW,
    workflowStarter: {
      async startWorkflow(req) {
        started.push(req);
        return { workflowId: req.workflowId, runId: `run_${started.length}`, alreadyExists: false };
      },
    },
  });

  return { app, started, dedupe };
}

test('resolveTriggerWebhookProvider recognizes native loop_returns and recharge providers', () => {
  const loopConfig = resolveTriggerWebhookProvider({
    trigger: {
      id: 'on_return',
      type: 'webhook',
      provider: 'loop_returns',
      eventTypes: ['return.created', 'return.closed'],
    },
  });
  assert.deepEqual(loopConfig, {
    explicit: true,
    provider: 'loop_returns',
    eventTypes: ['return.created', 'return.closed'],
  });

  const rechargeConfig = resolveTriggerWebhookProvider({
    trigger: {
      id: 'on_charge',
      type: 'webhook',
      provider: 'recharge',
      eventTypes: ['charge/failed'],
    },
  });
  assert.deepEqual(rechargeConfig, {
    explicit: true,
    provider: 'recharge',
    eventTypes: ['charge/failed'],
  });
});

test('loop_returns adapter verifies X-Loop-Signature (base64 HMAC-SHA256), preserves 64-bit IDs, and fails closed', () => {
  // 1. Valid signature with body.trigger, body.topic, X-Loop-Delivery-Id, and 64-bit integer IDs
  const rawWithTrigger = Buffer.from(
    `{"id":${UNSAFE_ID_STR},"order_id":${UNSAFE_ID_ALT_STR},"quantity":2,"trigger":"return.created","topic":"return","customer":"José García"}`,
    'utf8',
  );
  const sig = signLoop(rawWithTrigger);
  const okWithHeaderDelivery = verifyProviderWebhook({
    provider: 'loop_returns',
    rawBody: rawWithTrigger,
    headers: h({
      'X-Loop-Signature': sig,
      'X-Loop-Delivery-Id': 'loop_del_001',
      'X-Loop-Topic': 'ignored.header.topic',
    }),
    secret: LOOP_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(okWithHeaderDelivery.ok, true);
  assert.equal(okWithHeaderDelivery.ok && okWithHeaderDelivery.kind, 'event');
  if (okWithHeaderDelivery.ok && okWithHeaderDelivery.kind === 'event') {
    assert.equal(okWithHeaderDelivery.provider, 'loop_returns');
    assert.equal(okWithHeaderDelivery.eventType, 'return.created');
    assert.equal(okWithHeaderDelivery.deliveryId, 'loop_del_001');
    assert.equal(okWithHeaderDelivery.dedupeDigest, 'delivery:loop_del_001');
    assert.equal(okWithHeaderDelivery.verified, true);
    assert.equal(okWithHeaderDelivery.payload.id, UNSAFE_ID_STR);
    assert.equal(okWithHeaderDelivery.payload.order_id, UNSAFE_ID_ALT_STR);
    assert.strictEqual(okWithHeaderDelivery.payload.quantity, 2);
    assert.equal(okWithHeaderDelivery.payload.customer, 'José García');
  }

  // 2. Fallback deliveryId to lossless 64-bit body.id when X-Loop-Delivery-Id is omitted
  const okBodyDelivery = verifyProviderWebhook({
    provider: 'loop_returns',
    rawBody: rawWithTrigger,
    headers: h({ 'X-Loop-Signature': sig }),
    secret: LOOP_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(okBodyDelivery.ok, true);
  if (okBodyDelivery.ok && okBodyDelivery.kind === 'event') {
    assert.equal(okBodyDelivery.eventType, 'return.created');
    assert.equal(okBodyDelivery.deliveryId, UNSAFE_ID_STR);
    assert.equal(okBodyDelivery.dedupeDigest, `delivery:${UNSAFE_ID_STR}`);
  }

  // 3. Fallback eventType: body.topic when body.trigger is absent/empty
  const rawTopicOnly = Buffer.from(`{"id":4242,"trigger":"   ","topic":"return.updated"}`, 'utf8');
  const okTopic = verifyProviderWebhook({
    provider: 'loop_returns',
    rawBody: rawTopicOnly,
    headers: h({ 'X-Loop-Signature': signLoop(rawTopicOnly), 'X-Loop-Topic': 'label.created' }),
    secret: LOOP_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(okTopic.ok, true);
  if (okTopic.ok && okTopic.kind === 'event') {
    assert.equal(okTopic.eventType, 'return.updated');
    assert.equal(okTopic.deliveryId, '4242');
  }

  // 4. Fallback eventType to header when body has neither trigger nor topic, and null deliveryId when no IDs exist
  const rawHeaderEvent = Buffer.from(`{"state":"closed"}`, 'utf8');
  const okHeaderEvent = verifyProviderWebhook({
    provider: 'loop_returns',
    rawBody: rawHeaderEvent,
    headers: h({ 'X-Loop-Signature': signLoop(rawHeaderEvent), 'X-Loop-Topic': 'return.closed' }),
    secret: LOOP_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(okHeaderEvent.ok, true);
  if (okHeaderEvent.ok && okHeaderEvent.kind === 'event') {
    assert.equal(okHeaderEvent.eventType, 'return.closed');
    assert.equal(okHeaderEvent.deliveryId, null);
    assert.match(okHeaderEvent.dedupeDigest, /^sig:[0-9a-f]{64}:[0-9a-f]{64}$/);
  }

  // 5. Fail-closed 401 checks: missing secret, missing signature, wrong signature, tampered body, wrong encoding
  const hexSig = createHmac('sha256', LOOP_SECRET).update(rawWithTrigger).digest('hex');
  const base64UrlSig = createHmac('sha256', LOOP_SECRET).update(rawWithTrigger).digest('base64url');
  const unpaddedB64Sig = sig.replace(/=+$/, '');
  const wrongSecretSig = signLoop(rawWithTrigger, 'different-secret');

  const rejectCases: Array<{ name: string; rawBody: Buffer; headers: Headers; secret: string | null }> = [
    { name: 'missing secret', rawBody: rawWithTrigger, headers: h({ 'X-Loop-Signature': sig }), secret: null },
    { name: 'empty secret', rawBody: rawWithTrigger, headers: h({ 'X-Loop-Signature': sig }), secret: '' },
    { name: 'missing signature header', rawBody: rawWithTrigger, headers: h({}), secret: LOOP_SECRET },
    { name: 'empty signature header', rawBody: rawWithTrigger, headers: h({ 'X-Loop-Signature': '   ' }), secret: LOOP_SECRET },
    { name: 'wrong signature (different secret)', rawBody: rawWithTrigger, headers: h({ 'X-Loop-Signature': wrongSecretSig }), secret: LOOP_SECRET },
    { name: 'tampered body (trailing space)', rawBody: Buffer.concat([rawWithTrigger, Buffer.from(' ')]), headers: h({ 'X-Loop-Signature': sig }), secret: LOOP_SECRET },
    { name: 'wrong encoding (hex instead of base64)', rawBody: rawWithTrigger, headers: h({ 'X-Loop-Signature': hexSig }), secret: LOOP_SECRET },
    { name: 'wrong encoding (base64url)', rawBody: rawWithTrigger, headers: h({ 'X-Loop-Signature': base64UrlSig }), secret: LOOP_SECRET },
    { name: 'wrong encoding (unpadded base64)', rawBody: rawWithTrigger, headers: h({ 'X-Loop-Signature': unpaddedB64Sig }), secret: LOOP_SECRET },
    { name: 'wrong encoding (sha256= prefix)', rawBody: rawWithTrigger, headers: h({ 'X-Loop-Signature': `sha256=${sig}` }), secret: LOOP_SECRET },
    { name: 'unsigned invalid JSON fails closed with 401', rawBody: Buffer.from('{bad json'), headers: h({}), secret: LOOP_SECRET },
  ];

  for (const tc of rejectCases) {
    const res = verifyProviderWebhook({
      provider: 'loop_returns',
      rawBody: tc.rawBody,
      headers: tc.headers,
      secret: tc.secret,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(res.ok, false, `loop_returns must reject: ${tc.name}`);
    if (!res.ok) assert.equal(res.status, 401, `loop_returns must return 401 for: ${tc.name}`);
  }

  // 6. Authentically signed invalid JSON returns 400
  const badJson = Buffer.from('{not valid json');
  const badJsonRes = verifyProviderWebhook({
    provider: 'loop_returns',
    rawBody: badJson,
    headers: h({ 'X-Loop-Signature': signLoop(badJson) }),
    secret: LOOP_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(badJsonRes.ok, false);
  if (!badJsonRes.ok) assert.equal(badJsonRes.status, 400);
});

test('recharge adapter verifies X-Recharge-Hmac-Sha256 (hex HMAC-SHA256), preserves 64-bit IDs, and fails closed', () => {
  // 1. Valid hex signature with X-Recharge-Topic, X-Recharge-Delivery-Id, and nested charge 64-bit ID
  const rawCharge = Buffer.from(
    `{"topic":"charge/queued","charge":{"id":${UNSAFE_ID_STR},"customer_id":${UNSAFE_ID_CUSTOMER_STR},"total_price":"79.00","attempts":3}}`,
    'utf8',
  );
  const hexSig = signRecharge(rawCharge);
  const okWithHeaders = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawCharge,
    headers: h({
      'X-Recharge-Hmac-Sha256': hexSig,
      'X-Recharge-Topic': 'charge/failed',
      'X-Recharge-Delivery-Id': 'rch_del_001',
    }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(okWithHeaders.ok, true);
  assert.equal(okWithHeaders.ok && okWithHeaders.kind, 'event');
  if (okWithHeaders.ok && okWithHeaders.kind === 'event') {
    assert.equal(okWithHeaders.provider, 'recharge');
    assert.equal(okWithHeaders.eventType, 'charge/failed');
    assert.equal(okWithHeaders.deliveryId, 'rch_del_001');
    assert.equal(okWithHeaders.dedupeDigest, 'delivery:rch_del_001');
    assert.equal(okWithHeaders.verified, true);
    const charge = okWithHeaders.payload.charge as Record<string, unknown>;
    assert.equal(charge.id, UNSAFE_ID_STR);
    assert.equal(charge.customer_id, UNSAFE_ID_CUSTOMER_STR);
    assert.strictEqual(charge.attempts, 3);
  }

  // 2. Fallback to body.topic and body.charge.id (lossless 64-bit ID), plus uppercase hex support
  const okChargeId = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawCharge,
    headers: h({ 'X-Recharge-Hmac-Sha256': hexSig.toUpperCase() }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(okChargeId.ok, true);
  if (okChargeId.ok && okChargeId.kind === 'event') {
    assert.equal(okChargeId.eventType, 'charge/queued');
    assert.equal(okChargeId.deliveryId, UNSAFE_ID_STR);
    assert.equal(okChargeId.dedupeDigest, `delivery:${UNSAFE_ID_STR}`);
  }

  // 3. Fallback deliveryId to top-level body.id (lossless 64-bit ID) when charge.id is absent
  const rawTopId = Buffer.from(`{"id":${UNSAFE_ID_STR},"topic":"subscription/cancelled","status":"CANCELLED"}`, 'utf8');
  const okTopId = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawTopId,
    headers: h({ 'X-Recharge-Hmac-Sha256': signRecharge(rawTopId) }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(okTopId.ok, true);
  if (okTopId.ok && okTopId.kind === 'event') {
    assert.equal(okTopId.eventType, 'subscription/cancelled');
    assert.equal(okTopId.deliveryId, UNSAFE_ID_STR);
    assert.equal(okTopId.payload.id, UNSAFE_ID_STR);
  }

  // 4. Fallback when no topic and no delivery ID exist
  const rawMinimal = Buffer.from(`{"status":"ok"}`, 'utf8');
  const okMinimal = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawMinimal,
    headers: h({ 'X-Recharge-Hmac-Sha256': signRecharge(rawMinimal) }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(okMinimal.ok, true);
  if (okMinimal.ok && okMinimal.kind === 'event') {
    assert.equal(okMinimal.eventType, 'webhook');
    assert.equal(okMinimal.deliveryId, null);
    assert.match(okMinimal.dedupeDigest, /^sig:[0-9a-f]{64}:[0-9a-f]{64}$/);
  }

  // 5. Fail-closed 401 checks: missing secret, missing signature, wrong signature, tampered body, wrong encoding
  const base64Sig = createHmac('sha256', RECHARGE_SECRET).update(rawCharge).digest('base64');
  const wrongSecretHex = signRecharge(rawCharge, 'wrong-recharge-secret');
  const plainSha256Concat = createHash('sha256')
    .update(Buffer.concat([Buffer.from(RECHARGE_SECRET, 'utf8'), rawCharge]))
    .digest('hex');

  const rejectCases: Array<{ name: string; rawBody: Buffer; headers: Headers; secret: string | null }> = [
    { name: 'missing secret', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': hexSig }), secret: null },
    { name: 'empty secret', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': hexSig }), secret: '' },
    { name: 'missing signature header', rawBody: rawCharge, headers: h({}), secret: RECHARGE_SECRET },
    { name: 'empty signature header', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': '  ' }), secret: RECHARGE_SECRET },
    { name: 'wrong signature (different secret)', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': wrongSecretHex }), secret: RECHARGE_SECRET },
    { name: 'tampered body (extra space)', rawBody: Buffer.concat([rawCharge, Buffer.from(' ')]), headers: h({ 'X-Recharge-Hmac-Sha256': hexSig }), secret: RECHARGE_SECRET },
    { name: 'wrong encoding (base64 instead of hex)', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': base64Sig }), secret: RECHARGE_SECRET },
    { name: 'wrong encoding (sha256= prefix)', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': `sha256=${hexSig}` }), secret: RECHARGE_SECRET },
    { name: 'wrong encoding (truncated hex)', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': hexSig.slice(0, 62) }), secret: RECHARGE_SECRET },
    { name: 'non-HMAC plain sha256(secret+body)', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': plainSha256Concat }), secret: RECHARGE_SECRET },
    { name: 'unsigned invalid JSON fails closed with 401', rawBody: Buffer.from('{bad json'), headers: h({}), secret: RECHARGE_SECRET },
  ];

  for (const tc of rejectCases) {
    const res = verifyProviderWebhook({
      provider: 'recharge',
      rawBody: tc.rawBody,
      headers: tc.headers,
      secret: tc.secret,
      canonicalUrl: BASE_URL,
      nowSec: NOW,
    });
    assert.equal(res.ok, false, `recharge must reject: ${tc.name}`);
    if (!res.ok) assert.equal(res.status, 401, `recharge must return 401 for: ${tc.name}`);
  }

  // 6. Authentically signed invalid JSON returns 400
  const badJson = Buffer.from('{not valid json');
  const badJsonRes = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: badJson,
    headers: h({ 'X-Recharge-Hmac-Sha256': signRecharge(badJson) }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(badJsonRes.ok, false);
  if (!badJsonRes.ok) assert.equal(badJsonRes.status, 400);
});

test('HTTP ingress /v1/ingress/webhooks/:token verifies Loop Returns and Recharge end-to-end and fails closed with 401', async () => {
  const loopToken = 'flw_loop_tok_1';
  const loopUnconfiguredToken = 'flw_loop_tok_nosecret';
  const rechargeToken = 'flw_recharge_tok_1';
  const rechargeUnconfiguredToken = 'flw_recharge_tok_nosecret';
  const hashOf = (tok: string) => createHash('sha256').update(tok).digest('hex');

  const flows = new Map([
    [
      hashOf(loopToken),
      {
        orgId: 'org_commerce_native',
        flowId: 'flow_loop_1',
        slug: 'loop-returns-triage',
        subscriptionId: 'sub_loop_1',
        versionId: 'ver_loop_1',
        webhookSecretRef: 'env:ARCHWAY_FLOWS_WH_LOOP_RETURNS',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'loop-returns-triage',
          title: 'Loop Returns Triage',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: {
            id: 'on_return',
            type: 'webhook',
            provider: 'loop_returns',
            eventTypes: ['return.created'],
          },
          nodes: [{ id: 'done', type: 'noop' }],
          edges: [{ from: 'on_return', port: 'out', to: 'done' }],
        },
      },
    ],
    [
      hashOf(loopUnconfiguredToken),
      {
        orgId: 'org_commerce_native',
        flowId: 'flow_loop_nosecret',
        slug: 'loop-returns-nosecret',
        subscriptionId: 'sub_loop_nosecret',
        versionId: 'ver_loop_nosecret',
        webhookSecretRef: null,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'loop-returns-nosecret',
          title: 'Loop Returns No Secret',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: { id: 'on_return', type: 'webhook', provider: 'loop_returns' },
          nodes: [{ id: 'done', type: 'noop' }],
          edges: [{ from: 'on_return', port: 'out', to: 'done' }],
        },
      },
    ],
    [
      hashOf(rechargeToken),
      {
        orgId: 'org_commerce_native',
        flowId: 'flow_recharge_1',
        slug: 'recharge-dunning',
        subscriptionId: 'sub_recharge_1',
        versionId: 'ver_recharge_1',
        webhookSecretRef: 'env:ARCHWAY_FLOWS_WH_RECHARGE',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'recharge-dunning',
          title: 'Recharge Failed Charge Dunning',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: {
            id: 'on_charge',
            type: 'webhook',
            provider: 'recharge',
            eventTypes: ['charge/failed'],
          },
          nodes: [{ id: 'done', type: 'noop' }],
          edges: [{ from: 'on_charge', port: 'out', to: 'done' }],
        },
      },
    ],
    [
      hashOf(rechargeUnconfiguredToken),
      {
        orgId: 'org_commerce_native',
        flowId: 'flow_recharge_nosecret',
        slug: 'recharge-nosecret',
        subscriptionId: 'sub_recharge_nosecret',
        versionId: 'ver_recharge_nosecret',
        webhookSecretRef: null,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'recharge-nosecret',
          title: 'Recharge No Secret',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: { id: 'on_charge', type: 'webhook', provider: 'recharge' },
          nodes: [{ id: 'done', type: 'noop' }],
          edges: [{ from: 'on_charge', port: 'out', to: 'done' }],
        },
      },
    ],
  ]);

  const secrets = new Map([
    ['env:ARCHWAY_FLOWS_WH_LOOP_RETURNS', LOOP_SECRET],
    ['env:ARCHWAY_FLOWS_WH_RECHARGE', RECHARGE_SECRET],
  ]);

  const { app, started } = createWebhookIngressHarness(flows, secrets);

  // --- Loop Returns HTTP Ingress ---
  const loopRaw = `{"id":${UNSAFE_ID_STR},"order_id":${UNSAFE_ID_ALT_STR},"trigger":"return.created","topic":"return","state":"open"}`;
  const loopRawBuf = Buffer.from(loopRaw, 'utf8');
  const loopSig = signLoop(loopRawBuf);

  // Missing signature -> 401
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${loopToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: loopRaw,
    })).status,
    401,
  );
  // Wrong signature -> 401
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${loopToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loop-signature': signLoop(loopRawBuf, 'wrong-secret') },
      body: loopRaw,
    })).status,
    401,
  );
  // Tampered body -> 401
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${loopToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loop-signature': loopSig },
      body: `${loopRaw} `,
    })).status,
    401,
  );
  // Wrong encoding (hex instead of base64) -> 401
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${loopToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-loop-signature': createHmac('sha256', LOOP_SECRET).update(loopRawBuf).digest('hex'),
      },
      body: loopRaw,
    })).status,
    401,
  );
  // Missing webhook_secret_ref on flow subscription -> 401
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${loopUnconfiguredToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loop-signature': loopSig },
      body: loopRaw,
    })).status,
    401,
  );
  assert.equal(started.length, 0);

  // Non-matching topic -> 202 ignored, no workflow started
  const loopIgnoredRaw = `{"id":${UNSAFE_ID_STR},"trigger":"label.created","topic":"label"}`;
  const loopIgnoredRes = await app.request(`/v1/ingress/webhooks/${loopToken}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-loop-signature': signLoop(Buffer.from(loopIgnoredRaw, 'utf8')),
    },
    body: loopIgnoredRaw,
  });
  assert.equal(loopIgnoredRes.status, 202);
  assert.deepEqual(await loopIgnoredRes.json(), {
    ok: true,
    ignored: true,
    provider: 'loop_returns',
    eventType: 'label.created',
  });
  assert.equal(started.length, 0);

  // Valid Loop Returns webhook -> 202 accepted with canonical envelope and lossless 64-bit IDs
  const loopOkRes = await app.request(`/v1/ingress/webhooks/${loopToken}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-loop-signature': loopSig,
      'x-loop-delivery-id': 'loop_http_del_1',
    },
    body: loopRaw,
  });
  assert.equal(loopOkRes.status, 202);
  assert.equal(started.length, 1);
  assert.deepEqual(started[0]!.event, {
    provider: 'loop_returns',
    eventType: 'return.created',
    deliveryId: 'loop_http_del_1',
    verified: true,
    receivedAt: new Date(NOW * 1000).toISOString(),
    payload: {
      id: UNSAFE_ID_STR,
      order_id: UNSAFE_ID_ALT_STR,
      trigger: 'return.created',
      topic: 'return',
      state: 'open',
    },
  });

  // Duplicate delivery replay -> 409, no second workflow started
  const loopDupRes = await app.request(`/v1/ingress/webhooks/${loopToken}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-loop-signature': loopSig,
      'x-loop-delivery-id': 'loop_http_del_1',
    },
    body: loopRaw,
  });
  assert.equal(loopDupRes.status, 409);
  assert.equal(started.length, 1);

  // --- Recharge HTTP Ingress ---
  const rechargeRaw = `{"charge":{"id":${UNSAFE_ID_STR},"customer_id":${UNSAFE_ID_CUSTOMER_STR},"total_price":"49.00","status":"ERROR"}}`;
  const rechargeRawBuf = Buffer.from(rechargeRaw, 'utf8');
  const rechargeSig = signRecharge(rechargeRawBuf);

  // Missing signature -> 401
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-recharge-topic': 'charge/failed' },
      body: rechargeRaw,
    })).status,
    401,
  );
  // Wrong signature -> 401
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-hmac-sha256': signRecharge(rechargeRawBuf, 'wrong-secret'),
        'x-recharge-topic': 'charge/failed',
      },
      body: rechargeRaw,
    })).status,
    401,
  );
  // Tampered body -> 401
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-hmac-sha256': rechargeSig,
        'x-recharge-topic': 'charge/failed',
      },
      body: `${rechargeRaw} `,
    })).status,
    401,
  );
  // Wrong encoding (base64 instead of hex) -> 401
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-hmac-sha256': createHmac('sha256', RECHARGE_SECRET).update(rechargeRawBuf).digest('base64'),
        'x-recharge-topic': 'charge/failed',
      },
      body: rechargeRaw,
    })).status,
    401,
  );
  // Wrong encoding (sha256= prefix) -> 401
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-hmac-sha256': `sha256=${rechargeSig}`,
        'x-recharge-topic': 'charge/failed',
      },
      body: rechargeRaw,
    })).status,
    401,
  );
  // Missing webhook_secret_ref on flow subscription -> 401
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeUnconfiguredToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-hmac-sha256': rechargeSig,
        'x-recharge-topic': 'charge/failed',
      },
      body: rechargeRaw,
    })).status,
    401,
  );
  assert.equal(started.length, 1);

  // Non-matching topic -> 202 ignored, no workflow started
  const rechargeIgnoredRes = await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-recharge-hmac-sha256': rechargeSig,
      'x-recharge-topic': 'charge/paid',
    },
    body: rechargeRaw,
  });
  assert.equal(rechargeIgnoredRes.status, 202);
  assert.deepEqual(await rechargeIgnoredRes.json(), {
    ok: true,
    ignored: true,
    provider: 'recharge',
    eventType: 'charge/paid',
  });
  assert.equal(started.length, 1);

  // Valid Recharge webhook (deliveryId extracted from lossless 64-bit body.charge.id) -> 202 accepted
  const rechargeOkRes = await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-recharge-hmac-sha256': rechargeSig,
      'x-recharge-topic': 'charge/failed',
    },
    body: rechargeRaw,
  });
  assert.equal(rechargeOkRes.status, 202);
  assert.equal(started.length, 2);
  assert.deepEqual(started[1]!.event, {
    provider: 'recharge',
    eventType: 'charge/failed',
    deliveryId: UNSAFE_ID_STR,
    verified: true,
    receivedAt: new Date(NOW * 1000).toISOString(),
    payload: {
      charge: {
        id: UNSAFE_ID_STR,
        customer_id: UNSAFE_ID_CUSTOMER_STR,
        total_price: '49.00',
        status: 'ERROR',
      },
    },
  });

  // Duplicate Recharge delivery replay -> 409, no additional workflow started
  const rechargeDupRes = await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-recharge-hmac-sha256': rechargeSig,
      'x-recharge-topic': 'charge/failed',
    },
    body: rechargeRaw,
  });
  assert.equal(rechargeDupRes.status, 409);
  assert.equal(started.length, 2);
});
