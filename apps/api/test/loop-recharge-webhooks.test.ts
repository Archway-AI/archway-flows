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

function signRechargeV2(rawBody: Buffer, timestampSec = NOW, secret = RECHARGE_SECRET): string {
  const mac = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${timestampSec}.`, 'utf8'), rawBody]))
    .digest('hex');
  return `t=${timestampSec},v1=${mac}`;
}

function signRechargeLegacy(rawBody: Buffer, secret = RECHARGE_SECRET): string {
  return createHash('sha256').update(Buffer.from(secret, 'utf8')).update(rawBody).digest('hex');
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
  nowSec: () => number = () => NOW,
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
    nowSec,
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

test('loop_returns adapter verifies X-Loop-Signature, avoids mutable resource-ID dedupe collisions, preserves 64-bit IDs, and fails closed', () => {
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

  // Without X-Loop-Delivery-Id, deliveryId MUST stay null (never fall back to mutable return payload.id)
  const okNoDeliveryHeader = verifyProviderWebhook({
    provider: 'loop_returns',
    rawBody: rawWithTrigger,
    headers: h({ 'X-Loop-Signature': sig }),
    secret: LOOP_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(okNoDeliveryHeader.ok, true);
  if (okNoDeliveryHeader.ok && okNoDeliveryHeader.kind === 'event') {
    assert.equal(okNoDeliveryHeader.eventType, 'return.created');
    assert.equal(okNoDeliveryHeader.deliveryId, null);
    assert.equal(
      okNoDeliveryHeader.dedupeDigest,
      `body:loop_returns:return.created:${createHash('sha256').update(rawWithTrigger).digest('hex')}`,
    );
  }

  // Distinct lifecycle events on the same return ID without X-Loop-Delivery-Id produce distinct dedupeDigests,
  // while identical retries produce the exact same dedupeDigest.
  const rawCreated42 = Buffer.from(`{"id":42,"trigger":"return.created","state":"open"}`, 'utf8');
  const rawUpdated42 = Buffer.from(`{"id":42,"trigger":"return.updated","state":"open"}`, 'utf8');
  const created42First = verifyProviderWebhook({
    provider: 'loop_returns',
    rawBody: rawCreated42,
    headers: h({ 'X-Loop-Signature': signLoop(rawCreated42) }),
    secret: LOOP_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  const created42Retry = verifyProviderWebhook({
    provider: 'loop_returns',
    rawBody: rawCreated42,
    headers: h({ 'X-Loop-Signature': signLoop(rawCreated42) }),
    secret: LOOP_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW + 30,
  });
  const updated42 = verifyProviderWebhook({
    provider: 'loop_returns',
    rawBody: rawUpdated42,
    headers: h({ 'X-Loop-Signature': signLoop(rawUpdated42) }),
    secret: LOOP_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW + 30,
  });
  assert.equal(created42First.ok && created42First.kind === 'event', true);
  assert.equal(created42Retry.ok && created42Retry.kind === 'event', true);
  assert.equal(updated42.ok && updated42.kind === 'event', true);
  if (
    created42First.ok && created42First.kind === 'event' &&
    created42Retry.ok && created42Retry.kind === 'event' &&
    updated42.ok && updated42.kind === 'event'
  ) {
    assert.equal(created42First.deliveryId, null);
    assert.equal(updated42.deliveryId, null);
    assert.equal(created42First.dedupeDigest, created42Retry.dedupeDigest);
    assert.notEqual(created42First.dedupeDigest, updated42.dedupeDigest);
  }

  // Even if body bytes are identical and only header event type differs, dedupeDigests must still differ
  const rawSameBody = Buffer.from(`{"id":42,"state":"open"}`, 'utf8');
  const sameBodySig = signLoop(rawSameBody);
  const hdrCreated = verifyProviderWebhook({
    provider: 'loop_returns',
    rawBody: rawSameBody,
    headers: h({ 'X-Loop-Signature': sameBodySig, 'X-Loop-Topic': 'return.created' }),
    secret: LOOP_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  const hdrUpdated = verifyProviderWebhook({
    provider: 'loop_returns',
    rawBody: rawSameBody,
    headers: h({ 'X-Loop-Signature': sameBodySig, 'X-Loop-Topic': 'return.updated' }),
    secret: LOOP_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(hdrCreated.ok && hdrCreated.kind === 'event', true);
  assert.equal(hdrUpdated.ok && hdrUpdated.kind === 'event', true);
  if (hdrCreated.ok && hdrCreated.kind === 'event' && hdrUpdated.ok && hdrUpdated.kind === 'event') {
    assert.notEqual(hdrCreated.dedupeDigest, hdrUpdated.dedupeDigest);
  }

  // Fallback eventType: body.topic when body.trigger is blank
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
    assert.equal(okTopic.deliveryId, null);
  }

  // Fallback eventType to header when body has neither trigger nor topic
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
    assert.equal(
      okHeaderEvent.dedupeDigest,
      `body:loop_returns:return.closed:${createHash('sha256').update(rawHeaderEvent).digest('hex')}`,
    );
  }

  // Fail-closed 401 checks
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

  // Authentically signed invalid JSON returns 400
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

test('recharge adapter verifies official V2 timestamp-bound HMAC and legacy SHA-256(secret+body), avoids resource-ID dedupe collisions, and fails closed', () => {
  const rawCharge = Buffer.from(
    `{"topic":"charge/queued","charge":{"id":${UNSAFE_ID_STR},"customer_id":${UNSAFE_ID_CUSTOMER_STR},"total_price":"79.00","attempts":3,"note":"José"}}`,
    'utf8',
  );
  const v2Sig = signRechargeV2(rawCharge, NOW);
  const legacySig = signRechargeLegacy(rawCharge);
  const wrongPlainHmacSig = createHmac('sha256', RECHARGE_SECRET).update(rawCharge).digest('hex');

  // 1. Recommended V2 scheme with matching X-Recharge-Webhook-Timestamp, topic, delivery ID, and 64-bit IDs
  const okV2WithHeaders = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawCharge,
    headers: h({
      'X-Recharge-Webhook-Signature': v2Sig,
      'X-Recharge-Webhook-Timestamp': String(NOW),
      'X-Recharge-Topic': 'charge/failed',
      'X-Recharge-Delivery-Id': 'rch_del_001',
    }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(okV2WithHeaders.ok, true);
  assert.equal(okV2WithHeaders.ok && okV2WithHeaders.kind, 'event');
  if (okV2WithHeaders.ok && okV2WithHeaders.kind === 'event') {
    assert.equal(okV2WithHeaders.provider, 'recharge');
    assert.equal(okV2WithHeaders.eventType, 'charge/failed');
    assert.equal(okV2WithHeaders.deliveryId, 'rch_del_001');
    assert.equal(okV2WithHeaders.timestamp, NOW);
    assert.equal(okV2WithHeaders.dedupeDigest, 'delivery:rch_del_001');
    assert.equal(okV2WithHeaders.verified, true);
    const charge = okV2WithHeaders.payload.charge as Record<string, unknown>;
    assert.equal(charge.id, UNSAFE_ID_STR);
    assert.equal(charge.customer_id, UNSAFE_ID_CUSTOMER_STR);
    assert.strictEqual(charge.attempts, 3);
    assert.equal(charge.note, 'José');
  }

  // 2. V2 scheme without optional X-Recharge-Webhook-Timestamp, with rotated v1 keys & uppercase hex;
  // deliveryId MUST remain null when X-Recharge-Delivery-Id is absent (never fall back to charge.id!)
  const v2Hex = createHmac('sha256', RECHARGE_SECRET)
    .update(Buffer.concat([Buffer.from(`${NOW - 120}.`, 'utf8'), rawCharge]))
    .digest('hex')
    .toUpperCase();
  const okV2Rotated = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawCharge,
    headers: h({
      'X-Recharge-Webhook-Signature': `t=${NOW - 120}, v1=${'a'.repeat(64)}, v1=${v2Hex}`,
    }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(okV2Rotated.ok, true);
  if (okV2Rotated.ok && okV2Rotated.kind === 'event') {
    assert.equal(okV2Rotated.eventType, 'charge/queued');
    assert.equal(okV2Rotated.deliveryId, null);
    assert.equal(okV2Rotated.timestamp, NOW - 120);
    assert.equal(
      okV2Rotated.dedupeDigest,
      `body:recharge:charge/queued:${createHash('sha256').update(rawCharge).digest('hex')}`,
    );
  }

  // 3. Legacy scheme: X-Recharge-Hmac-Sha256 = SHA-256(secret + rawBody) when X-Recharge-Webhook-Signature is absent
  const okLegacyUpper = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawCharge,
    headers: h({ 'X-Recharge-Hmac-Sha256': legacySig.toUpperCase() }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(okLegacyUpper.ok, true);
  if (okLegacyUpper.ok && okLegacyUpper.kind === 'event') {
    assert.equal(okLegacyUpper.eventType, 'charge/queued');
    assert.equal(okLegacyUpper.deliveryId, null);
    assert.equal(
      okLegacyUpper.dedupeDigest,
      `body:recharge:charge/queued:${createHash('sha256').update(rawCharge).digest('hex')}`,
    );
  }

  // Legacy scheme with minimal payload and no topic -> eventType 'webhook'
  const rawMinimal = Buffer.from(`{"status":"ok"}`, 'utf8');
  const okMinimal = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawMinimal,
    headers: h({ 'X-Recharge-Hmac-Sha256': signRechargeLegacy(rawMinimal) }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(okMinimal.ok, true);
  if (okMinimal.ok && okMinimal.kind === 'event') {
    assert.equal(okMinimal.eventType, 'webhook');
    assert.equal(okMinimal.deliveryId, null);
    assert.equal(
      okMinimal.dedupeDigest,
      `body:recharge:webhook:${createHash('sha256').update(rawMinimal).digest('hex')}`,
    );
  }

  // 4. Distinct lifecycle events on the same charge ID (42) without X-Recharge-Delivery-Id MUST produce
  // different dedupeDigests (even when body bytes are identical and only X-Recharge-Topic differs),
  // while identical retries produce the exact same dedupeDigest (both V2 and legacy).
  const rawCharge42 = Buffer.from(`{"charge":{"id":42,"status":"QUEUED"}}`, 'utf8');
  const v2Charge42Sig = signRechargeV2(rawCharge42, NOW);
  const v2CreatedFirst = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawCharge42,
    headers: h({
      'X-Recharge-Webhook-Signature': v2Charge42Sig,
      'X-Recharge-Webhook-Timestamp': String(NOW),
      'X-Recharge-Topic': 'charge/created',
    }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  const v2CreatedRetry = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawCharge42,
    headers: h({
      'X-Recharge-Webhook-Signature': v2Charge42Sig,
      'X-Recharge-Webhook-Timestamp': String(NOW),
      'X-Recharge-Topic': 'charge/created',
    }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW + 15,
  });
  const v2UpdatedSameBody = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawCharge42,
    headers: h({
      'X-Recharge-Webhook-Signature': v2Charge42Sig,
      'X-Recharge-Webhook-Timestamp': String(NOW),
      'X-Recharge-Topic': 'charge/updated',
    }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(v2CreatedFirst.ok && v2CreatedFirst.kind === 'event', true);
  assert.equal(v2CreatedRetry.ok && v2CreatedRetry.kind === 'event', true);
  assert.equal(v2UpdatedSameBody.ok && v2UpdatedSameBody.kind === 'event', true);
  if (
    v2CreatedFirst.ok && v2CreatedFirst.kind === 'event' &&
    v2CreatedRetry.ok && v2CreatedRetry.kind === 'event' &&
    v2UpdatedSameBody.ok && v2UpdatedSameBody.kind === 'event'
  ) {
    assert.equal(v2CreatedFirst.deliveryId, null);
    assert.equal(v2UpdatedSameBody.deliveryId, null);
    assert.equal(v2CreatedFirst.dedupeDigest, v2CreatedRetry.dedupeDigest);
    assert.notEqual(v2CreatedFirst.dedupeDigest, v2UpdatedSameBody.dedupeDigest);
  }

  const legacyCharge42Sig = signRechargeLegacy(rawCharge42);
  const legacyCreatedFirst = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawCharge42,
    headers: h({ 'X-Recharge-Hmac-Sha256': legacyCharge42Sig, 'X-Recharge-Topic': 'charge/created' }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  const legacyCreatedRetry = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawCharge42,
    headers: h({ 'X-Recharge-Hmac-Sha256': legacyCharge42Sig, 'X-Recharge-Topic': 'charge/created' }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW + 60,
  });
  const legacyUpdatedSameBody = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: rawCharge42,
    headers: h({ 'X-Recharge-Hmac-Sha256': legacyCharge42Sig, 'X-Recharge-Topic': 'charge/updated' }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(legacyCreatedFirst.ok && legacyCreatedFirst.kind === 'event', true);
  assert.equal(legacyCreatedRetry.ok && legacyCreatedRetry.kind === 'event', true);
  assert.equal(legacyUpdatedSameBody.ok && legacyUpdatedSameBody.kind === 'event', true);
  if (
    legacyCreatedFirst.ok && legacyCreatedFirst.kind === 'event' &&
    legacyCreatedRetry.ok && legacyCreatedRetry.kind === 'event' &&
    legacyUpdatedSameBody.ok && legacyUpdatedSameBody.kind === 'event'
  ) {
    assert.equal(legacyCreatedFirst.deliveryId, null);
    assert.equal(legacyUpdatedSameBody.deliveryId, null);
    assert.equal(legacyCreatedFirst.dedupeDigest, legacyCreatedRetry.dedupeDigest);
    assert.notEqual(legacyCreatedFirst.dedupeDigest, legacyUpdatedSameBody.dedupeDigest);
  }

  // 5. Fail-closed 401 checks for V2, legacy, and no-fallback invariants
  const base64Legacy = createHash('sha256').update(Buffer.from(RECHARGE_SECRET, 'utf8')).update(rawCharge).digest('base64');
  const wrongSecretLegacy = signRechargeLegacy(rawCharge, 'wrong-recharge-secret');
  const wrongSecretV2 = signRechargeV2(rawCharge, NOW, 'wrong-recharge-secret');
  const expiredV2 = signRechargeV2(rawCharge, NOW - 301);
  const futureV2 = signRechargeV2(rawCharge, NOW + 301);

  const rejectCases: Array<{ name: string; rawBody: Buffer; headers: Headers; secret: string | null }> = [
    { name: 'V2 missing secret', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': v2Sig }), secret: null },
    { name: 'V2 empty secret', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': v2Sig }), secret: '' },
    { name: 'V2 wrong secret', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': wrongSecretV2 }), secret: RECHARGE_SECRET },
    { name: 'V2 tampered body', rawBody: Buffer.concat([rawCharge, Buffer.from(' ')]), headers: h({ 'X-Recharge-Webhook-Signature': v2Sig }), secret: RECHARGE_SECRET },
    { name: 'V2 expired replay (NOW - 301)', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': expiredV2, 'X-Recharge-Webhook-Timestamp': String(NOW - 301) }), secret: RECHARGE_SECRET },
    { name: 'V2 future replay (NOW + 301)', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': futureV2, 'X-Recharge-Webhook-Timestamp': String(NOW + 301) }), secret: RECHARGE_SECRET },
    { name: 'V2 timestamp header mismatch', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': v2Sig, 'X-Recharge-Webhook-Timestamp': String(NOW + 1) }), secret: RECHARGE_SECRET },
    { name: 'V2 empty timestamp header', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': v2Sig, 'X-Recharge-Webhook-Timestamp': '' }), secret: RECHARGE_SECRET },
    { name: 'V2 non-integer timestamp header', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': v2Sig, 'X-Recharge-Webhook-Timestamp': `${NOW}.5` }), secret: RECHARGE_SECRET },
    { name: 'V2 leading-zero timestamp header', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': v2Sig, 'X-Recharge-Webhook-Timestamp': `0${NOW}` }), secret: RECHARGE_SECRET },
    { name: 'V2 missing t', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': `v1=${'0'.repeat(64)}` }), secret: RECHARGE_SECRET },
    { name: 'V2 t=0 non-positive', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': `t=0,v1=${'0'.repeat(64)}` }), secret: RECHARGE_SECRET },
    { name: 'V2 negative t', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': `t=-10,v1=${'0'.repeat(64)}` }), secret: RECHARGE_SECRET },
    { name: 'V2 non-integer t', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': `t=${NOW}.5,v1=${'0'.repeat(64)}` }), secret: RECHARGE_SECRET },
    { name: 'V2 duplicate t', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': `t=${NOW},${v2Sig}` }), secret: RECHARGE_SECRET },
    { name: 'V2 missing v1', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': `t=${NOW}` }), secret: RECHARGE_SECRET },
    { name: 'V2 non-64-hex v1', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': `t=${NOW},v1=deadbeef` }), secret: RECHARGE_SECRET },
    { name: 'V2 malformed extra v1 alongside valid v1', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': `${v2Sig},v1=not-hex` }), secret: RECHARGE_SECRET },
    { name: 'V2 malformed part without equals', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': `${v2Sig},garbage` }), secret: RECHARGE_SECRET },
    { name: 'V2 invalid signature MUST NOT fall back to valid legacy header', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': wrongSecretV2, 'X-Recharge-Hmac-Sha256': legacySig }), secret: RECHARGE_SECRET },
    { name: 'V2 expired signature MUST NOT fall back to valid legacy header', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': expiredV2, 'X-Recharge-Hmac-Sha256': legacySig }), secret: RECHARGE_SECRET },
    { name: 'V2 empty header present MUST NOT fall back to valid legacy header', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': '', 'X-Recharge-Hmac-Sha256': legacySig }), secret: RECHARGE_SECRET },
    { name: 'V2 timestamp mismatch MUST NOT fall back to valid legacy header', rawBody: rawCharge, headers: h({ 'X-Recharge-Webhook-Signature': v2Sig, 'X-Recharge-Webhook-Timestamp': String(NOW + 2), 'X-Recharge-Hmac-Sha256': legacySig }), secret: RECHARGE_SECRET },
    { name: 'legacy missing secret', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': legacySig }), secret: null },
    { name: 'legacy empty secret', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': legacySig }), secret: '' },
    { name: 'missing both signature headers', rawBody: rawCharge, headers: h({}), secret: RECHARGE_SECRET },
    { name: 'legacy empty signature header', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': '  ' }), secret: RECHARGE_SECRET },
    { name: 'legacy wrong secret', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': wrongSecretLegacy }), secret: RECHARGE_SECRET },
    { name: 'legacy tampered body (extra space)', rawBody: Buffer.concat([rawCharge, Buffer.from(' ')]), headers: h({ 'X-Recharge-Hmac-Sha256': legacySig }), secret: RECHARGE_SECRET },
    { name: 'legacy wrong encoding (base64 instead of hex)', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': base64Legacy }), secret: RECHARGE_SECRET },
    { name: 'legacy wrong encoding (sha256= prefix)', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': `sha256=${legacySig}` }), secret: RECHARGE_SECRET },
    { name: 'legacy wrong encoding (truncated hex)', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': legacySig.slice(0, 62) }), secret: RECHARGE_SECRET },
    { name: 'legacy REJECTS plain HMAC-SHA256(secret, rawBody)', rawBody: rawCharge, headers: h({ 'X-Recharge-Hmac-Sha256': wrongPlainHmacSig }), secret: RECHARGE_SECRET },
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

  // 6. Authentically signed invalid JSON returns 400 (both V2 and legacy)
  const badJson = Buffer.from('{not valid json');
  const badJsonV2Res = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: badJson,
    headers: h({ 'X-Recharge-Webhook-Signature': signRechargeV2(badJson, NOW), 'X-Recharge-Webhook-Timestamp': String(NOW) }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(badJsonV2Res.ok, false);
  if (!badJsonV2Res.ok) assert.equal(badJsonV2Res.status, 400);

  const badJsonLegacyRes = verifyProviderWebhook({
    provider: 'recharge',
    rawBody: badJson,
    headers: h({ 'X-Recharge-Hmac-Sha256': signRechargeLegacy(badJson) }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  assert.equal(badJsonLegacyRes.ok, false);
  if (!badJsonLegacyRes.ok) assert.equal(badJsonLegacyRes.status, 400);
});

test('HTTP ingress /v1/ingress/webhooks/:token verifies Loop Returns and Recharge V2/legacy end-to-end, separates lifecycle events, and fails closed', async () => {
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
            eventTypes: ['return.created', 'return.updated'],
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
          title: 'Recharge Charge Lifecycle',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: {
            id: 'on_charge',
            type: 'webhook',
            provider: 'recharge',
            eventTypes: ['charge/created', 'charge/updated', 'charge/failed'],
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

  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${loopToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: loopRaw,
    })).status,
    401,
  );
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${loopToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loop-signature': signLoop(loopRawBuf, 'wrong-secret') },
      body: loopRaw,
    })).status,
    401,
  );
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${loopToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loop-signature': loopSig },
      body: `${loopRaw} `,
    })).status,
    401,
  );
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
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${loopUnconfiguredToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loop-signature': loopSig },
      body: loopRaw,
    })).status,
    401,
  );
  assert.equal(started.length, 0);

  // Non-matching topic -> 202 ignored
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

  // Valid Loop Returns webhook with explicit X-Loop-Delivery-Id -> 202 accepted, duplicate -> 409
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

  // Loop Returns without X-Loop-Delivery-Id: return.created and return.updated on SAME return id 42 both succeed,
  // while an identical retry of return.created returns 409.
  const loopCreated42Raw = `{"id":42,"trigger":"return.created","state":"open"}`;
  const loopUpdated42Raw = `{"id":42,"trigger":"return.updated","state":"open"}`;
  const loopCreated42Sig = signLoop(Buffer.from(loopCreated42Raw, 'utf8'));
  const loopUpdated42Sig = signLoop(Buffer.from(loopUpdated42Raw, 'utf8'));

  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${loopToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loop-signature': loopCreated42Sig },
      body: loopCreated42Raw,
    })).status,
    202,
  );
  assert.equal(started.length, 2);
  assert.equal(Object.hasOwn(started[1]!.event, 'deliveryId'), false);

  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${loopToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loop-signature': loopCreated42Sig },
      body: loopCreated42Raw,
    })).status,
    409,
  );
  assert.equal(started.length, 2);

  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${loopToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loop-signature': loopUpdated42Sig },
      body: loopUpdated42Raw,
    })).status,
    202,
  );
  assert.equal(started.length, 3);
  assert.equal(started[2]!.event.eventType, 'return.updated');

  // --- Recharge HTTP Ingress ---
  const rechargeRaw = `{"charge":{"id":${UNSAFE_ID_STR},"customer_id":${UNSAFE_ID_CUSTOMER_STR},"total_price":"49.00","status":"ERROR"}}`;
  const rechargeRawBuf = Buffer.from(rechargeRaw, 'utf8');
  const rechargeV2Sig = signRechargeV2(rechargeRawBuf, NOW);
  const rechargeLegacySig = signRechargeLegacy(rechargeRawBuf);
  const rechargeWrongHmac = createHmac('sha256', RECHARGE_SECRET).update(rechargeRawBuf).digest('hex');

  // Fail-closed 401 checks (V2, legacy, no-fallback, old buggy HMAC rejected)
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-recharge-topic': 'charge/failed' },
      body: rechargeRaw,
    })).status,
    401,
  );
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-webhook-signature': signRechargeV2(rechargeRawBuf, NOW, 'wrong-secret'),
        'x-recharge-webhook-timestamp': String(NOW),
        'x-recharge-topic': 'charge/failed',
      },
      body: rechargeRaw,
    })).status,
    401,
  );
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-webhook-signature': signRechargeV2(rechargeRawBuf, NOW - 301),
        'x-recharge-webhook-timestamp': String(NOW - 301),
        'x-recharge-topic': 'charge/failed',
      },
      body: rechargeRaw,
    })).status,
    401,
  );
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-webhook-signature': rechargeV2Sig,
        'x-recharge-webhook-timestamp': String(NOW + 1),
        'x-recharge-topic': 'charge/failed',
      },
      body: rechargeRaw,
    })).status,
    401,
  );
  // Invalid V2 header paired with valid legacy header MUST NOT fall back -> 401
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-webhook-signature': signRechargeV2(rechargeRawBuf, NOW, 'wrong-secret'),
        'x-recharge-hmac-sha256': rechargeLegacySig,
        'x-recharge-topic': 'charge/failed',
      },
      body: rechargeRaw,
    })).status,
    401,
  );
  // Old buggy HMAC-SHA256(secret, rawBody) in legacy header MUST be rejected -> 401
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-hmac-sha256': rechargeWrongHmac,
        'x-recharge-topic': 'charge/failed',
      },
      body: rechargeRaw,
    })).status,
    401,
  );
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-webhook-signature': rechargeV2Sig,
        'x-recharge-topic': 'charge/failed',
      },
      body: `${rechargeRaw} `,
    })).status,
    401,
  );
  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeUnconfiguredToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-webhook-signature': rechargeV2Sig,
        'x-recharge-topic': 'charge/failed',
      },
      body: rechargeRaw,
    })).status,
    401,
  );
  assert.equal(started.length, 3);

  // Non-matching topic -> 202 ignored
  const rechargeIgnoredRes = await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-recharge-webhook-signature': rechargeV2Sig,
      'x-recharge-webhook-timestamp': String(NOW),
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
  assert.equal(started.length, 3);

  // Valid Recharge V2 webhook without X-Recharge-Delivery-Id -> 202 accepted, omits fabricated deliveryId,
  // preserves lossless 64-bit IDs; identical retry -> 409
  const rechargeOkRes = await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-recharge-webhook-signature': rechargeV2Sig,
      'x-recharge-webhook-timestamp': String(NOW),
      'x-recharge-topic': 'charge/failed',
    },
    body: rechargeRaw,
  });
  assert.equal(rechargeOkRes.status, 202);
  assert.equal(started.length, 4);
  assert.deepEqual(started[3]!.event, {
    provider: 'recharge',
    eventType: 'charge/failed',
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

  const rechargeDupRes = await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-recharge-webhook-signature': rechargeV2Sig,
      'x-recharge-webhook-timestamp': String(NOW),
      'x-recharge-topic': 'charge/failed',
    },
    body: rechargeRaw,
  });
  assert.equal(rechargeDupRes.status, 409);
  assert.equal(started.length, 4);

  // Valid Recharge legacy SHA-256(secret + rawBody) webhook without X-Recharge-Delivery-Id:
  // charge/created and charge/updated on SAME charge id 42 (even with identical body bytes) both succeed,
  // while identical retry of charge/created returns 409.
  const recharge42Raw = `{"charge":{"id":42,"status":"QUEUED"}}`;
  const recharge42LegacySig = signRechargeLegacy(Buffer.from(recharge42Raw, 'utf8'));

  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-hmac-sha256': recharge42LegacySig,
        'x-recharge-topic': 'charge/created',
      },
      body: recharge42Raw,
    })).status,
    202,
  );
  assert.equal(started.length, 5);
  assert.equal(started[4]!.event.eventType, 'charge/created');
  assert.equal(Object.hasOwn(started[4]!.event, 'deliveryId'), false);

  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-hmac-sha256': recharge42LegacySig,
        'x-recharge-topic': 'charge/created',
      },
      body: recharge42Raw,
    })).status,
    409,
  );
  assert.equal(started.length, 5);

  assert.equal(
    (await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-recharge-hmac-sha256': recharge42LegacySig,
        'x-recharge-topic': 'charge/updated',
      },
      body: recharge42Raw,
    })).status,
    202,
  );
  assert.equal(started.length, 6);
  assert.equal(started[5]!.event.eventType, 'charge/updated');
});

test('recharge V2 retry freshly re-signed 1 second later produces identical dedupeDigest and deduplicates on HTTP ingress', async () => {
  const rawBodyStr = `{"charge":{"id":${UNSAFE_ID_STR},"customer_id":${UNSAFE_ID_CUSTOMER_STR},"total_price":"49.00","status":"ERROR"}}`;
  const rawBody = Buffer.from(rawBodyStr, 'utf8');
  const bodyHash = createHash('sha256').update(rawBody).digest('hex');

  const sigAtT = signRechargeV2(rawBody, NOW);
  const sigAtTPlus1 = signRechargeV2(rawBody, NOW + 1);
  assert.notEqual(sigAtT, sigAtTPlus1);

  const first = verifyProviderWebhook({
    provider: 'recharge',
    rawBody,
    headers: h({
      'X-Recharge-Webhook-Signature': sigAtT,
      'X-Recharge-Webhook-Timestamp': String(NOW),
      'X-Recharge-Topic': 'charge/failed',
    }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW,
  });
  const retryAtTPlus1 = verifyProviderWebhook({
    provider: 'recharge',
    rawBody,
    headers: h({
      'X-Recharge-Webhook-Signature': sigAtTPlus1,
      'X-Recharge-Webhook-Timestamp': String(NOW + 1),
      'X-Recharge-Topic': 'charge/failed',
    }),
    secret: RECHARGE_SECRET,
    canonicalUrl: BASE_URL,
    nowSec: NOW + 1,
  });

  assert.equal(first.ok && first.kind === 'event', true);
  assert.equal(retryAtTPlus1.ok && retryAtTPlus1.kind === 'event', true);
  if (first.ok && first.kind === 'event' && retryAtTPlus1.ok && retryAtTPlus1.kind === 'event') {
    assert.equal(first.deliveryId, null);
    assert.equal(retryAtTPlus1.deliveryId, null);
    assert.equal(first.timestamp, NOW);
    assert.equal(retryAtTPlus1.timestamp, NOW + 1);
    assert.equal(first.dedupeDigest, `body:recharge:charge/failed:${bodyHash}`);
    assert.equal(retryAtTPlus1.dedupeDigest, first.dedupeDigest);
  }

  const rechargeToken = 'flw_recharge_resigned_retry_tok';
  const tokenHash = createHash('sha256').update(rechargeToken).digest('hex');
  const flows = new Map([
    [
      tokenHash,
      {
        orgId: 'org_commerce_resign',
        flowId: 'flow_recharge_resign',
        slug: 'recharge-resign-dunning',
        subscriptionId: 'sub_recharge_resign',
        versionId: 'ver_recharge_resign',
        webhookSecretRef: 'env:ARCHWAY_FLOWS_WH_RECHARGE',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'recharge-resign-dunning',
          title: 'Recharge Re-signed Retry Dedupe',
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
  ]);
  const secrets = new Map([['env:ARCHWAY_FLOWS_WH_RECHARGE', RECHARGE_SECRET]]);

  let clock = NOW;
  const { app, started } = createWebhookIngressHarness(flows, secrets, () => clock);

  const firstRes = await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-recharge-webhook-signature': sigAtT,
      'x-recharge-webhook-timestamp': String(NOW),
      'x-recharge-topic': 'charge/failed',
    },
    body: rawBodyStr,
  });
  assert.equal(firstRes.status, 202);
  assert.equal(started.length, 1);

  clock = NOW + 1;
  const retryRes = await app.request(`/v1/ingress/webhooks/${rechargeToken}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-recharge-webhook-signature': sigAtTPlus1,
      'x-recharge-webhook-timestamp': String(NOW + 1),
      'x-recharge-topic': 'charge/failed',
    },
    body: rawBodyStr,
  });
  assert.equal(retryRes.status, 409);
  assert.deepEqual(await retryRes.json(), { ok: false, error: 'duplicate_webhook_signature' });
  assert.equal(started.length, 1);
});
