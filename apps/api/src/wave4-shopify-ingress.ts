import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { withOrgTx } from '@archwayai/flows-db';
import { scanRawSecrets, sha256Hex, type RecentTriggerEventSample } from '@archwayai/flows-config';
import { canonicalShopifyShopId } from '@archwayai/flows-extensions';
import { recordAuditEvent } from './governance.js';
import { resolveTriggerWebhookProvider } from './webhook-providers.js';
import {
  RECENT_EVENTS_NAMESPACE,
  SLUG_RE,
  isObject,
  type JsonObject,
  type ShopifyBridgeCaller,
  type Wave4Context,
  type Wave4RouteContext,
} from './wave4-context.js';

export const SHOPIFY_TOPIC_EVENT_NAMES: Readonly<Record<string, string>> = {
  'orders/create': 'order_created',
  'orders/paid': 'order_paid',
  'orders/fulfilled': 'order_fulfilled',
  'inventory_levels/update': 'inventory_low',
  'customers/update': 'customer_updated',
  'checkouts/update': 'checkout_updated',
  'refunds/create': 'refund_created',
};

export const RECENT_EVENTS_MAX_SAMPLES = 25;
export const RECENT_EVENTS_TTL_SEC = 7 * 86_400;
export const REDACTED = '[redacted]';
const SHOPIFY_EVENT_SCOPE = 'shopify_event';
const EVENT_CLAIM_PENDING_TTL_SEC = 120;
const EVENT_CLAIM_DONE_TTL_SEC = 7 * 86_400;
const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,95}$/;
const ENTITY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const MAX_REDACT_ORDER_IDS = 500;
const EMAIL_LIKE = /[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,63}/;
const CUSTOMER_REDACTION = { redacted: true, reason: 'gdpr_customer_redact' } as const;
const SHOP_REDACTION = { redacted: true, reason: 'gdpr_shop_redact' } as const;
const CREDENTIAL_KEY_SUFFIXES = ['authorization', 'cookie', 'passwd', 'password', 'passphrase', 'secret', 'token', 'apikey', 'privatekey', 'signature'];
const PII_KEYS = new Set([
  'email', 'contactemail', 'customeremail', 'phone', 'firstname', 'lastname', 'fullname', 'name', 'company',
  'address1', 'address2', 'city', 'zip', 'postalcode', 'province', 'provincecode', 'latitude', 'longitude',
  'browserip', 'ip', 'ipaddress', 'useragent', 'note', 'tags', 'acceptlanguage', 'landingsite', 'referringsite',
]);
const PII_CONTAINERS = new Set([
  'customer', 'billingaddress', 'shippingaddress', 'defaultaddress', 'addresses', 'clientdetails', 'destination',
  'originaddress', 'recipient', 'noteattributes',
]);
const SAFE_CONTAINER_LEAVES = new Set(['id', 'customerid', 'orderid', 'state', 'currency', 'country', 'countrycode', 'createdat', 'updatedat']);

const normalizeKey = (key: string): string => key.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
const isCredentialKey = (key: string): boolean => {
  const norm = normalizeKey(key);
  return CREDENTIAL_KEY_SUFFIXES.some(suffix => norm.endsWith(suffix));
};

export function stripRawCredentials(value: unknown, depth = 0): unknown {
  if (depth > 32) return null;
  if (typeof value === 'string') return scanRawSecrets(value).length > 0 ? REDACTED : value;
  if (Array.isArray(value)) return value.map(item => stripRawCredentials(item, depth + 1));
  if (!isObject(value)) return value;
  const out: JsonObject = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || isCredentialKey(key)) continue;
    out[key] = stripRawCredentials(child, depth + 1);
  }
  return out;
}

export function scrubEventPayload(value: unknown, depth = 0, insidePii = false): unknown {
  if (depth > 10) return '[truncated]';
  if (typeof value === 'string') {
    if (insidePii || EMAIL_LIKE.test(value) || scanRawSecrets(value).length > 0) return REDACTED;
    return value.length > 512 ? `${value.slice(0, 512)}…` : value;
  }
  if (Array.isArray(value)) return value.slice(0, 25).map(item => scrubEventPayload(item, depth + 1, insidePii));
  if (!isObject(value)) return value;
  const out: JsonObject = {};
  for (const [key, child] of Object.entries(value).slice(0, 100)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || isCredentialKey(key)) continue;
    const norm = normalizeKey(key);
    if (insidePii && SAFE_CONTAINER_LEAVES.has(norm) && !isObject(child) && !Array.isArray(child)) {
      out[key] = typeof child === 'string' && EMAIL_LIKE.test(child) ? REDACTED : child;
    } else if (PII_KEYS.has(norm)) {
      out[key] = child === null || child === undefined ? child : REDACTED;
    } else {
      out[key] = scrubEventPayload(child, depth + 1, insidePii || PII_CONTAINERS.has(norm));
    }
  }
  return out;
}

const scalarId = (value: unknown): string | null => {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === 'string' && ENTITY_ID_RE.test(text) ? text : null;
};

export const shopifyPersonKey = (shopId: string, customerId: string): string => `shopify:${shopId}:customer:${customerId}`;

interface EventRefs {
  readonly customerId: string | null;
  readonly orderIds: readonly string[];
}

function eventRefs(topic: string, payload: JsonObject): EventRefs {
  const customer = isObject(payload.customer) ? payload.customer : {};
  const customerId = topic.startsWith('customers/') ? scalarId(payload.id) : scalarId(customer.id) ?? scalarId(payload.customer_id);
  const orderIds = [topic.startsWith('orders/') ? scalarId(payload.id) : null, scalarId(payload.order_id)].filter((id): id is string => id !== null);
  return { customerId, orderIds };
}

interface StoredSample {
  readonly eventId: string;
  readonly receivedAt: string;
  readonly receivedAtSec: number;
  readonly eventName: string;
  readonly shopId: string;
  readonly payload: unknown;
  readonly matchedFlows: readonly string[];
  readonly runs: Readonly<Record<string, string>>;
  readonly refs: readonly string[];
}

const refHash = (kind: 'person' | 'customer' | 'order', shopId: string, value: string): string =>
  sha256Hex(`archway.flows.recent-event-ref.v1\n${kind}\n${shopId}\n${value}`).slice(0, 32);

function parseSamples(value: unknown): StoredSample[] {
  if (!isObject(value) || !Array.isArray(value.samples)) return [];
  return value.samples.filter((sample): sample is StoredSample =>
    isObject(sample) && typeof sample.eventId === 'string' && typeof sample.receivedAt === 'string'
    && typeof sample.receivedAtSec === 'number' && typeof sample.eventName === 'string' && typeof sample.shopId === 'string'
    && Array.isArray(sample.matchedFlows) && isObject(sample.runs) && Array.isArray(sample.refs));
}

async function appendRecentSample(client: PoolClient, orgId: string, sample: StoredSample, nowSec: number): Promise<void> {
  await client.query(
    `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
     VALUES ($1,$2,$3,jsonb_build_object('samples', jsonb_build_array($4::jsonb)),to_timestamp($5::double precision + $6::double precision))
     ON CONFLICT (org_id,namespace,key) DO UPDATE
       SET value_json = jsonb_build_object('samples', (
             SELECT COALESCE(jsonb_agg(kept.sample ORDER BY kept.position), '[]'::jsonb)
             FROM (
               SELECT merged.sample, merged.position
               FROM jsonb_array_elements(jsonb_build_array($4::jsonb) || COALESCE(fl_state_kv.value_json->'samples', '[]'::jsonb))
                    WITH ORDINALITY AS merged(sample, position)
               WHERE (merged.sample->>'receivedAtSec')::double precision > $5::double precision - $6::double precision
                 AND (merged.position = 1 OR merged.sample->>'eventId' IS DISTINCT FROM $4::jsonb->>'eventId')
               ORDER BY merged.position
               LIMIT $7::int
             ) kept)),
           expires_at = EXCLUDED.expires_at,
           updated_at = now()`,
    [orgId, RECENT_EVENTS_NAMESPACE, sample.eventName, JSON.stringify(sample), nowSec, RECENT_EVENTS_TTL_SEC, RECENT_EVENTS_MAX_SAMPLES],
  );
}

async function rewriteRecentSamples(client: PoolClient, keep: (sample: StoredSample) => boolean): Promise<void> {
  const rows = await client.query<{ key: string; value_json: unknown }>(
    'SELECT key, value_json FROM fl_state_kv WHERE namespace=$1 ORDER BY key FOR UPDATE',
    [RECENT_EVENTS_NAMESPACE],
  );
  for (const row of rows.rows) {
    const samples = parseSamples(row.value_json);
    const kept = samples.filter(keep);
    if (kept.length === samples.length && isObject(row.value_json) && Array.isArray(row.value_json.samples) && row.value_json.samples.length === samples.length) continue;
    if (kept.length === 0) {
      await client.query('DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2', [RECENT_EVENTS_NAMESPACE, row.key]);
    } else {
      await client.query(
        'UPDATE fl_state_kv SET value_json=$3, updated_at=now() WHERE namespace=$1 AND key=$2',
        [RECENT_EVENTS_NAMESPACE, row.key, JSON.stringify({ samples: kept })],
      );
    }
  }
}

function parseBody(rawBody: Uint8Array): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function shopMatches(body: JsonObject, caller: ShopifyBridgeCaller, required: boolean): boolean {
  if (body.shopDomain === undefined && body.shopId === undefined) return !required;
  return body.shopDomain === caller.shopDomain && typeof body.shopId === 'string' && canonicalShopifyShopId(body.shopId) === caller.shopId;
}

export function registerWave4ShopifyRoutes(ctx: Wave4Context): void {
  const { app } = ctx;

  const authenticated = async (c: Wave4RouteContext): Promise<{ caller: ShopifyBridgeCaller; rawBody: Uint8Array } | Response> => {
    const rawBody = new Uint8Array(await c.req.arrayBuffer());
    const caller = await ctx.authenticateShopifyBridge(c, rawBody);
    return caller instanceof Response ? caller : { caller, rawBody };
  };

  app.post('/v1/ingress/shopify/events', async (c) => {
    const auth = await authenticated(c);
    if (auth instanceof Response) return auth;
    const { caller } = auth;
    const body = parseBody(auth.rawBody);
    if (!body) return c.json({ ok: false, error: 'invalid_json' }, 400);
    if (typeof body.eventId !== 'string' || !EVENT_ID_RE.test(body.eventId) || typeof body.topic !== 'string' || body.topic.length > 64 || !isObject(body.payload)) {
      return c.json({ ok: false, error: 'invalid_event' }, 400);
    }
    if (!shopMatches(body, caller, false)) return c.json({ ok: false, error: 'shop_mismatch' }, 400);
    const eventId = body.eventId;
    const topic = body.topic;
    const eventName = SHOPIFY_TOPIC_EVENT_NAMES[topic];
    if (eventName === undefined) return c.json({ ok: true, status: 'ignored', reason: 'unsupported_topic', triggeredRuns: 0 });
    const properties = stripRawCredentials(body.payload);
    if (!isObject(properties) || scanRawSecrets(properties).length > 0) return c.json({ ok: false, error: 'raw_secrets_forbidden' }, 422);
    const refs = eventRefs(topic, properties);
    const personKey = refs.customerId === null ? undefined : shopifyPersonKey(caller.shopId, refs.customerId);
    const nowSec = ctx.nowSec();
    const dedupeKey = `${caller.shopId}:${eventId}`;
    const nonce = randomUUID();
    const claim = await withOrgTx(ctx.pool, caller.orgId, async (client) => {
      const inserted = await client.query(
        `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
         VALUES ($1,$2,$3,$4,to_timestamp($5::double precision),to_timestamp($5::double precision + $6::double precision))
         ON CONFLICT (org_id,scope,dedupe_key) DO UPDATE
           SET metadata_json=EXCLUDED.metadata_json,created_at=EXCLUDED.created_at,expires_at=EXCLUDED.expires_at
           WHERE fl_dedupe_keys.expires_at IS NOT NULL AND fl_dedupe_keys.expires_at <= to_timestamp($5::double precision)
         RETURNING dedupe_key`,
        [caller.orgId, SHOPIFY_EVENT_SCOPE, dedupeKey, JSON.stringify({ state: 'pending', nonce, topic }), nowSec, EVENT_CLAIM_PENDING_TTL_SEC],
      );
      if (inserted.rows.length > 0) return 'claimed' as const;
      const existing = await client.query<{ state: string | null }>(
        "SELECT metadata_json->>'state' AS state FROM fl_dedupe_keys WHERE scope=$1 AND dedupe_key=$2",
        [SHOPIFY_EVENT_SCOPE, dedupeKey],
      );
      return existing.rows[0]?.state === 'pending' ? 'in_progress' as const : 'duplicate' as const;
    });
    if (claim === 'duplicate') return c.json({ ok: true, status: 'duplicate' });
    if (claim === 'in_progress') return c.json({ ok: false, error: 'delivery_in_progress' }, 503, { 'Retry-After': '1' });
    const releaseClaim = () => withOrgTx(ctx.pool, caller.orgId, client => client.query(
      "DELETE FROM fl_dedupe_keys WHERE scope=$1 AND dedupe_key=$2 AND metadata_json->>'nonce'=$3",
      [SHOPIFY_EVENT_SCOPE, dedupeKey, nonce],
    )).catch(() => undefined);
    const event: JsonObject = {
      event_id: eventId,
      event_name: eventName,
      eventName,
      topic,
      shopDomain: caller.shopDomain,
      shopId: caller.shopId,
      ...(personKey === undefined ? {} : { personKey }),
      properties,
    };
    let dispatched;
    try {
      dispatched = await ctx.dispatchConnectionsEvent(caller.orgId, event);
    } catch (error) {
      await releaseClaim();
      throw error;
    }
    if (dispatched.failures.length > 0 || dispatched.quotaFailure) {
      await releaseClaim();
      return dispatched.failures.length > 0
        ? c.json({ ok: false, status: 'retryable_error', error: 'dispatch_failed', failures: dispatched.failures.length }, 503, { 'Retry-After': '5' })
        : c.json({ ok: false, error: 'quota_exceeded', quotaMetric: dispatched.quotaFailure?.metric }, 429);
    }
    const matchedFlows = [...new Set([...dispatched.started, ...dispatched.duplicates].map(item => item.flow_slug))];
    const sample: StoredSample = {
      eventId,
      receivedAt: new Date(nowSec * 1000).toISOString(),
      receivedAtSec: nowSec,
      eventName,
      shopId: caller.shopId,
      payload: scrubEventPayload(properties),
      matchedFlows,
      runs: Object.fromEntries(dispatched.started.map(item => [item.flow_slug, item.run_id])),
      refs: [
        ...(personKey === undefined ? [] : [refHash('person', caller.shopId, personKey)]),
        ...(refs.customerId === null ? [] : [refHash('customer', caller.shopId, refs.customerId)]),
        ...refs.orderIds.map(orderId => refHash('order', caller.shopId, orderId)),
      ],
    };
    await withOrgTx(ctx.pool, caller.orgId, async (client) => {
      await appendRecentSample(client, caller.orgId, sample, nowSec);
      await client.query(
        `UPDATE fl_dedupe_keys SET metadata_json=metadata_json || '{"state":"processed"}'::jsonb,
                expires_at=to_timestamp($4::double precision + $5::double precision)
         WHERE scope=$1 AND dedupe_key=$2 AND metadata_json->>'nonce'=$3`,
        [SHOPIFY_EVENT_SCOPE, dedupeKey, nonce, nowSec, EVENT_CLAIM_DONE_TTL_SEC],
      );
    });
    if (dispatched.conflicts.length > 0) return c.json({ ok: false, error: 'conflicting_event_identity', conflicts: dispatched.conflicts.length }, 409);
    return c.json({
      ok: true,
      status: matchedFlows.length > 0 ? 'accepted' : 'ignored',
      eventName,
      triggeredRuns: dispatched.started.length,
      runs: dispatched.started.map(item => ({ flowSlug: item.flow_slug, workflowId: item.workflow_id, runId: item.run_id })),
      ...(dispatched.skipped.length > 0 ? { skipped: dispatched.skipped.map(item => ({ flowSlug: item.flow_slug, reason: item.reason })) } : {}),
    });
  });

  app.post('/v1/ingress/shopify/redact-customer', async (c) => {
    const auth = await authenticated(c);
    if (auth instanceof Response) return auth;
    const { caller } = auth;
    const body = parseBody(auth.rawBody);
    if (!body) return c.json({ ok: false, error: 'invalid_json' }, 400);
    if (!shopMatches(body, caller, true)) return c.json({ ok: false, error: 'shop_mismatch' }, 400);
    const customerId = body.customerId === undefined ? null : scalarId(body.customerId);
    const personKeyInput = body.personKey === undefined ? null : typeof body.personKey === 'string' && body.personKey.trim().length > 0 && body.personKey.length <= 512 ? body.personKey.trim() : undefined;
    const orderIdsRaw = body.orderIds === undefined ? [] : body.orderIds;
    if ((body.customerId !== undefined && customerId === null) || personKeyInput === undefined
      || !Array.isArray(orderIdsRaw) || orderIdsRaw.length > MAX_REDACT_ORDER_IDS || orderIdsRaw.some(id => scalarId(id) === null)) {
      return c.json({ ok: false, error: 'invalid_redact_request' }, 400);
    }
    const orderIds = orderIdsRaw.flatMap(id => scalarId(id) ?? []);
    const personKeys = [
      ...(personKeyInput === null ? [] : [personKeyInput]),
      ...(customerId === null ? [] : [shopifyPersonKey(caller.shopId, customerId)]),
    ];
    if (personKeys.length === 0 && orderIds.length === 0) return c.json({ ok: false, error: 'invalid_redact_request' }, 400);
    const signalled: string[] = [];
    try {
      for (const key of personKeys) {
        signalled.push(...await ctx.signalWithdrawal(caller.orgId, key, `gdpr-redact:${sha256Hex(key).slice(0, 32)}`, 'gdpr_customer_redact'));
      }
    } catch {
      return c.json({ ok: false, error: 'consent_signal_failed' }, 503, { 'Retry-After': '5' });
    }
    const refs = new Set([
      ...personKeys.map(key => refHash('person', caller.shopId, key)),
      ...(customerId === null ? [] : [refHash('customer', caller.shopId, customerId)]),
      ...orderIds.map(orderId => refHash('order', caller.shopId, orderId)),
    ]);
    const redactedRuns = await withOrgTx(ctx.pool, caller.orgId, async (client) => {
      const updated = await client.query(
        `UPDATE fl_runs SET trigger_payload_json=$1::jsonb, person_key=NULL
         WHERE trigger_payload_json IS DISTINCT FROM $1::jsonb
           AND (
             person_key = ANY($2::text[])
             OR (trigger_payload_json->>'shopId' = $3 AND (
                  ($4::text IS NOT NULL AND (
                    trigger_payload_json->'properties'->'customer'->>'id' = $4
                    OR trigger_payload_json->'properties'->>'customer_id' = $4
                    OR (trigger_payload_json->>'topic' LIKE 'customers/%' AND trigger_payload_json->'properties'->>'id' = $4)))
                  OR trigger_payload_json->'properties'->>'order_id' = ANY($5::text[])
                  OR (trigger_payload_json->>'topic' LIKE 'orders/%' AND trigger_payload_json->'properties'->>'id' = ANY($5::text[]))
                  OR trigger_payload_json->>'order_id' = ANY($5::text[])
                  OR trigger_payload_json->'order'->>'id' = ANY($5::text[])))
           )
         RETURNING id`,
        [JSON.stringify(CUSTOMER_REDACTION), personKeys, caller.shopId, customerId, orderIds],
      );
      await rewriteRecentSamples(client, sample => sample.shopId !== caller.shopId || !sample.refs.some(ref => refs.has(ref)));
      await client.query(
        "DELETE FROM fl_dedupe_keys WHERE scope LIKE 'reentry:%' AND dedupe_key = ANY($1::text[])",
        [personKeys.flatMap(key => [`person:${key}`, `person:sha256:${sha256Hex(key)}`])],
      );
      await recordAuditEvent(client, {
        orgId: caller.orgId,
        actorId: `shopify:${caller.shopDomain}`,
        actorRole: 'shopify_bridge',
        action: 'gdpr.customer_redacted',
        resourceType: 'shop',
        resourceId: caller.shopDomain,
        summary: `Redacted customer data from ${updated.rows.length} run(s)`,
        metadata: { shop_id: caller.shopId, redacted_runs: updated.rows.length, order_count: orderIds.length, has_customer_id: customerId !== null, has_person_key: personKeyInput !== null, signalled_runs: signalled.length },
      });
      return updated.rows.length;
    });
    return c.json({ ok: true, redactedRuns, signalledRuns: signalled.length });
  });

  app.post('/v1/ingress/shopify/redact-shop', async (c) => {
    const auth = await authenticated(c);
    if (auth instanceof Response) return auth;
    const { caller } = auth;
    const body = parseBody(auth.rawBody);
    if (!body) return c.json({ ok: false, error: 'invalid_json' }, 400);
    if (!shopMatches(body, caller, true)) return c.json({ ok: false, error: 'shop_mismatch' }, 400);
    const redactedRuns = await withOrgTx(ctx.pool, caller.orgId, async (client) => {
      const updated = await client.query(
        `UPDATE fl_runs SET trigger_payload_json=$1::jsonb, person_key=NULL
         WHERE (trigger_payload_json IS DISTINCT FROM $1::jsonb OR person_key IS NOT NULL)
           AND ($2::boolean OR trigger_payload_json->>'shopId' = $3 OR trigger_payload_json->>'shopDomain' = $4 OR starts_with(COALESCE(person_key,''), $5))
         RETURNING id`,
        [JSON.stringify(SHOP_REDACTION), caller.orgDerivedFromShop, caller.shopId, caller.shopDomain, `shopify:${caller.shopId}:`],
      );
      await rewriteRecentSamples(client, sample => !caller.orgDerivedFromShop && sample.shopId !== caller.shopId);
      await client.query(
        "DELETE FROM fl_dedupe_keys WHERE scope LIKE 'reentry:%' AND ($1::boolean OR starts_with(dedupe_key, $2))",
        [caller.orgDerivedFromShop, `person:shopify:${caller.shopId}:`],
      );
      await recordAuditEvent(client, {
        orgId: caller.orgId,
        actorId: `shopify:${caller.shopDomain}`,
        actorRole: 'shopify_bridge',
        action: 'gdpr.shop_redacted',
        resourceType: 'shop',
        resourceId: caller.shopDomain,
        summary: `Redacted shop data from ${updated.rows.length} run(s)`,
        metadata: { shop_id: caller.shopId, redacted_runs: updated.rows.length, whole_org: caller.orgDerivedFromShop },
      });
      return updated.rows.length;
    });
    return c.json({ ok: true, redactedRuns });
  });

  app.get('/v1/flows/:slug/recent-events', async (c) => {
    const identity = c.get('identity');
    const slug = c.req.param('slug');
    if (!SLUG_RE.test(slug)) return c.json({ ok: false, error: 'invalid_slug' }, 400);
    const nowSec = ctx.nowSec();
    const loaded = await withOrgTx(ctx.pool, identity.orgId, async (client) => {
      const flow = await client.query<{ id: string; definition_json: JsonObject | null }>(
        `SELECT f.id, COALESCE(
                  (SELECT v.definition_json FROM fl_flow_versions v WHERE v.org_id=f.org_id AND v.id=f.active_version_id),
                  (SELECT v.definition_json FROM fl_flow_versions v WHERE v.org_id=f.org_id AND v.flow_id=f.id ORDER BY v.version_num DESC LIMIT 1)
                ) AS definition_json
         FROM fl_flows f WHERE f.slug=$1`,
        [slug],
      );
      const found = flow.rows[0];
      if (!found) return null;
      const trigger = found.definition_json && isObject(found.definition_json.trigger) ? found.definition_json.trigger : {};
      const eventName = typeof trigger.eventName === 'string' ? trigger.eventName : null;
      const ring = eventName === null
        ? []
        : parseSamples((await client.query<{ value_json: unknown }>(
            'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND (expires_at IS NULL OR expires_at > to_timestamp($3::double precision))',
            [RECENT_EVENTS_NAMESPACE, eventName, nowSec],
          )).rows[0]?.value_json);
      const runs = await client.query<{ id: string; trigger_event_id: string | null; trigger_payload_json: unknown; started_at: Date }>(
        'SELECT id, trigger_event_id, trigger_payload_json, started_at FROM fl_runs WHERE flow_id=$1 ORDER BY started_at DESC, id DESC LIMIT $2',
        [found.id, RECENT_EVENTS_MAX_SAMPLES],
      );
      return { definition: found.definition_json ?? {}, eventName, ring, runs: runs.rows };
    }, { readOnly: true });
    if (!loaded) return c.json({ ok: false, error: 'not_found' }, 404);
    const provider = isObject(loaded.definition.trigger) && loaded.definition.trigger.type === 'webhook'
      ? resolveTriggerWebhookProvider(loaded.definition).provider
      : null;
    const fromRing: RecentTriggerEventSample[] = loaded.ring
      .filter(sample => sample.receivedAtSec > nowSec - RECENT_EVENTS_TTL_SEC)
      .map(sample => ({
        eventId: sample.eventId,
        receivedAt: sample.receivedAt,
        eventName: sample.eventName,
        payload: sample.payload,
        matchedFilter: sample.matchedFlows.includes(slug),
        ...(typeof sample.runs[slug] === 'string' ? { runId: sample.runs[slug] } : {}),
      }));
    const seen = new Set(fromRing.map(sample => sample.eventId));
    const fromRuns: RecentTriggerEventSample[] = loaded.runs
      .filter(run => run.trigger_event_id === null || !seen.has(run.trigger_event_id))
      .map(run => ({
        eventId: run.trigger_event_id ?? run.id,
        receivedAt: new Date(run.started_at).toISOString(),
        ...(loaded.eventName === null ? {} : { eventName: loaded.eventName }),
        payload: scrubEventPayload(run.trigger_payload_json),
        matchedFilter: true,
        runId: run.id,
      }));
    const events = [...fromRing, ...fromRuns]
      .sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : a.receivedAt > b.receivedAt ? -1 : 0))
      .slice(0, RECENT_EVENTS_MAX_SAMPLES);
    return c.json({ ok: true, flowSlug: slug, ...(loaded.eventName === null ? {} : { eventName: loaded.eventName }), ...(provider === null ? {} : { provider }), events });
  });
}
