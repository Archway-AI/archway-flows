import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { withOrgTx } from '@archwayai/flows-db';
import { scanRawSecrets, sha256Hex, type RecentTriggerEventSample } from '@archwayai/flows-config';
import { canonicalShopifyShopId } from '@archwayai/flows-extensions';
import { recordAuditEvent } from './governance.js';
import { isValidBlobDigest } from './blobs.js';
import { parseJsonPreservingUnsafeIds, resolveTriggerWebhookProvider } from './webhook-providers.js';
import { reentryKeysForEntity } from './wave4-analytics.js';
import { removeOrgBlob } from './wave4-blobs-email.js';
import {
  GDPR_PENDING_BLOB_DELETES_NAMESPACE,
  RECENT_EVENTS_NAMESPACE,
  REPLAY_SEEDS_NAMESPACE,
  SLUG_RE,
  isObject,
  type JsonObject,
  type ShopifyBridgeCaller,
  type UnlinkedShopifyShop,
  type Wave4Context,
  type Wave4RouteContext,
} from './wave4-context.js';

export const SHOPIFY_TOPIC_EVENT_NAMES: Readonly<Record<string, string>> = {
  'orders/create': 'order_created',
  'orders/paid': 'order_paid',
  'orders/fulfilled': 'order_fulfilled',
  'inventory_levels/update': 'inventory_updated',
  'customers/update': 'customer_updated',
  'checkouts/update': 'checkout_updated',
  'refunds/create': 'refund_created',
};

export const DEFAULT_SHOPIFY_LOW_INVENTORY_THRESHOLD = 10;

function parseMoneyToCents(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const cents = Math.round(value * 100);
    return Number.isSafeInteger(cents) ? cents : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const sign = match[1] ? -1 : 1;
  const whole = Number(match[2]);
  const fracRaw = match[3] ?? '';
  const fracPadded = `${fracRaw}00`.slice(0, 2);
  const roundUp = fracRaw.length > 2 && Number(fracRaw[2]) >= 5 ? 1 : 0;
  const cents = sign * (whole * 100 + Number(fracPadded) + roundUp);
  return Number.isSafeInteger(cents) ? cents : null;
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

function extractFirstLineItemSku(payload: JsonObject): string | null {
  if (!Array.isArray(payload.line_items)) return null;
  for (const item of payload.line_items) {
    if (isObject(item) && typeof item.sku === 'string' && item.sku.trim().length > 0) {
      return item.sku.trim();
    }
  }
  return null;
}

export function normalizeShopifyEventPayload(topic: string, payload: JsonObject): JsonObject {
  const normalized: JsonObject = { ...payload };
  const customer = isObject(payload.customer) ? payload.customer : null;
  const totalPriceSet = isObject(payload.total_price_set) && isObject(payload.total_price_set.shop_money)
    ? payload.total_price_set.shop_money.amount
    : undefined;

  if (normalized.order_id === undefined) {
    const orderId = topic.startsWith('orders/') ? scalarId(payload.id) : scalarId(payload.order_id);
    if (orderId !== null) normalized.order_id = orderId;
  }
  if (normalized.total_cents === undefined) {
    const cents = parseMoneyToCents(payload.total_price ?? payload.current_total_price ?? totalPriceSet);
    if (cents !== null) normalized.total_cents = cents;
  }
  if (normalized.order_number === undefined && typeof payload.name === 'string' && ORDER_NUMBER_NAME_RE.test(payload.name)) {
    normalized.order_number = payload.name.slice(1);
  }
  if (topic.startsWith('orders/') && (normalized.fulfillment_status === undefined || normalized.fulfillment_status === null)) {
    normalized.fulfillment_status = 'unfulfilled';
  }
  if (normalized.financial_status === undefined && typeof payload.financial_status === 'string') {
    normalized.financial_status = payload.financial_status;
  }
  if (normalized.customer_id === undefined) {
    const customerId = topic.startsWith('customers/')
      ? scalarId(payload.id)
      : scalarId(customer?.id) ?? scalarId(payload.customer_id);
    if (customerId !== null) normalized.customer_id = customerId;
  }
  if (normalized.sku === undefined) {
    const variant = isObject(payload.variant) ? payload.variant : null;
    const sku = firstNonEmptyString(payload.sku, variant?.sku, extractFirstLineItemSku(payload));
    if (sku !== null) normalized.sku = sku;
  }
  if (topic === 'inventory_levels/update') {
    if (normalized.available_quantity === undefined && typeof payload.available === 'number' && Number.isFinite(payload.available)) {
      normalized.available_quantity = payload.available;
    }
    if (normalized.reorder_threshold === undefined && typeof payload.low_stock_threshold === 'number' && Number.isFinite(payload.low_stock_threshold)) {
      normalized.reorder_threshold = payload.low_stock_threshold;
    }
  }
  return normalized;
}

export function resolveShopifyEventName(
  topic: string,
  payload: JsonObject,
  lowInventoryThreshold = DEFAULT_SHOPIFY_LOW_INVENTORY_THRESHOLD,
): string | undefined {
  const base = SHOPIFY_TOPIC_EVENT_NAMES[topic];
  if (base === undefined) return undefined;
  if (topic !== 'inventory_levels/update') return base;
  const available = typeof payload.available === 'number' && Number.isFinite(payload.available)
    ? payload.available
    : typeof payload.available_quantity === 'number' && Number.isFinite(payload.available_quantity)
      ? payload.available_quantity
      : null;
  if (available === null) return 'inventory_updated';
  const previousAvailable = typeof payload.previous_available === 'number' && Number.isFinite(payload.previous_available)
    ? payload.previous_available
    : null;
  if (previousAvailable !== null && available > previousAvailable) return 'inventory_updated';
  const threshold = typeof payload.reorder_threshold === 'number' && Number.isFinite(payload.reorder_threshold)
    ? payload.reorder_threshold
    : typeof payload.low_stock_threshold === 'number' && Number.isFinite(payload.low_stock_threshold)
      ? payload.low_stock_threshold
      : lowInventoryThreshold;
  return available <= threshold ? 'inventory_low' : 'inventory_updated';
}

export const RECENT_EVENTS_MAX_SAMPLES = 25;
export const RECENT_EVENTS_TTL_SEC = 7 * 86_400;
export const REDACTED = '[redacted]';
const SHOPIFY_EVENT_SCOPE = 'shopify_event';
const EVENT_CLAIM_PENDING_TTL_SEC = 120;
const EVENT_CLAIM_DONE_TTL_SEC = 7 * 86_400;
const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,95}$/;
const ENTITY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const MAX_COMPLIANCE_ORDER_IDS = 50_000;
const COMPLIANCE_BATCH = 500;
const DATA_REQUEST_MAX_RUNS = 200;
const DATA_REQUEST_MAX_STEPS_PER_RUN = 50;
const DATA_REQUEST_MAX_BYTES = 2 * 1024 * 1024;
const HEX_DIGEST_IN_REF = /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/;
const EMAIL_LIKE = /[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,63}/;
const CUSTOMER_REDACTION = { redacted: true, reason: 'gdpr_customer_redact' } as const;
const SHOP_REDACTION = { redacted: true, reason: 'gdpr_shop_redact' } as const;
export const GDPR_RUN_REDACTED_OUTPUT = { redacted: true, reason: 'gdpr_run_redacted' } as const;
const START_STATE_SUMMARIES = ['uncertain_start', 'uncertain_in_flight', 'confirmed_started_unrecorded'];
const BLOB_COLLECT_MAX_DEPTH = 64;
const BLOB_REFERENCE_PATH = '$.** ? (@."$blob".sha256 == $digest || @."$blobRef".sha256 == $digest)';

export function isGdprRedactedRun(triggerPayload: unknown): boolean {
  return isObject(triggerPayload) && triggerPayload.redacted === true
    && (triggerPayload.reason === CUSTOMER_REDACTION.reason || triggerPayload.reason === SHOP_REDACTION.reason);
}

export function collectBlobDigests(value: unknown, found: Set<string> = new Set(), depth = 0): Set<string> {
  if (depth > BLOB_COLLECT_MAX_DEPTH) return found;
  if (Array.isArray(value)) {
    for (const item of value) collectBlobDigests(item, found, depth + 1);
    return found;
  }
  if (!isObject(value)) return found;
  for (const envelope of [value.$blob, value.$blobRef]) {
    if (isObject(envelope) && typeof envelope.sha256 === 'string' && isValidBlobDigest(envelope.sha256)) found.add(envelope.sha256);
  }
  for (const child of Object.values(value)) collectBlobDigests(child, found, depth + 1);
  return found;
}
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
const ORDER_NUMBER_NAME_RE = /^#[A-Za-z0-9_-]{1,32}$/;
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

const TRUNCATED = '[truncated]';

export function scrubEventPayload(value: unknown, depth = 0, insidePii = false): unknown {
  if (depth > 10) return '[truncated]';
  if (typeof value === 'string') {
    if (insidePii || EMAIL_LIKE.test(value) || scanRawSecrets(value).length > 0) return REDACTED;
    return value.length > 512 ? `${value.slice(0, 512)}${TRUNCATED}` : value;
  }
  if (Array.isArray(value)) {
    const kept = value.slice(0, 25).map(item => scrubEventPayload(item, depth + 1, insidePii));
    return value.length > 25 ? [...kept, TRUNCATED] : kept;
  }
  if (!isObject(value)) return value;
  const out: JsonObject = {};
  const entries = Object.entries(value);
  for (const [key, child] of entries.slice(0, 100)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (isCredentialKey(key)) {
      out[key] = REDACTED;
      continue;
    }
    const norm = normalizeKey(key);
    if (insidePii && SAFE_CONTAINER_LEAVES.has(norm) && !isObject(child) && !Array.isArray(child)) {
      out[key] = typeof child === 'string' && EMAIL_LIKE.test(child) ? REDACTED : child;
    } else if (PII_KEYS.has(norm)) {
      out[key] = !insidePii && norm === 'name' && typeof child === 'string' && ORDER_NUMBER_NAME_RE.test(child)
        ? child
        : child === null || child === undefined ? child : REDACTED;
    } else {
      out[key] = scrubEventPayload(child, depth + 1, insidePii || PII_CONTAINERS.has(norm));
    }
  }
  if (entries.length > 100) out.__archwayTruncated = TRUNCATED;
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
    const parsed: unknown = parseJsonPreservingUnsafeIds(new TextDecoder('utf-8', { fatal: true }).decode(rawBody));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function shopMatches(body: JsonObject, caller: ShopifyBridgeCaller, required: boolean): boolean {
  if (body.shopDomain === undefined && body.shopId === undefined) return !required;
  return body.shopDomain === caller.shopDomain && typeof body.shopId === 'string' && canonicalShopifyShopId(body.shopId) === caller.shopId;
}

interface ComplianceSubject {
  readonly customerId: string | null;
  readonly personKey: string | null;
  readonly personKeys: readonly string[];
  readonly orderIds: readonly string[];
}

type SubjectError = 'invalid_subject' | 'invalid_person_key';

function parseComplianceSubject(body: JsonObject, shopId: string): ComplianceSubject | SubjectError {
  const customerId = body.customerId === undefined ? null : scalarId(body.customerId);
  if (body.customerId !== undefined && customerId === null) return 'invalid_subject';
  let personKey: string | null = null;
  if (body.personKey !== undefined) {
    if (typeof body.personKey !== 'string' || body.personKey.trim().length < 1 || body.personKey.length > 512) return 'invalid_subject';
    personKey = body.personKey.trim();
    if (!personKey.startsWith(`shopify:${shopId}:`)) return 'invalid_person_key';
  }
  const rawOrderIds = body.orderIds === undefined ? [] : body.orderIds;
  if (!Array.isArray(rawOrderIds) || rawOrderIds.length > MAX_COMPLIANCE_ORDER_IDS) return 'invalid_subject';
  const orderIds = new Set<string>();
  for (const raw of rawOrderIds) {
    const orderId = scalarId(raw);
    if (orderId === null) return 'invalid_subject';
    orderIds.add(orderId);
  }
  const personKeys = new Set<string>();
  if (personKey !== null) personKeys.add(personKey);
  if (customerId !== null) personKeys.add(shopifyPersonKey(shopId, customerId));
  return { customerId, personKey, personKeys: [...personKeys], orderIds: [...orderIds] };
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
}

interface RunMatcher {
  readonly where: string;
  readonly params: readonly unknown[];
}

const CUSTOMER_RUN_MATCH = `(r.person_key = ANY($1::text[])
  OR (r.trigger_payload_json->>'shopId' = $2 AND $3::text IS NOT NULL AND (
       r.trigger_payload_json->'properties'->'customer'->>'id' = $3
       OR r.trigger_payload_json->'properties'->>'customer_id' = $3
       OR (r.trigger_payload_json->>'topic' LIKE 'customers/%' AND r.trigger_payload_json->'properties'->>'id' = $3))))`;
const ORDER_RUN_MATCH = `(r.trigger_payload_json->>'shopId' = $1 AND (
  r.trigger_payload_json->'properties'->>'order_id' = ANY($2::text[])
  OR (r.trigger_payload_json->>'topic' LIKE 'orders/%' AND r.trigger_payload_json->'properties'->>'id' = ANY($2::text[]))
  OR r.trigger_payload_json->>'order_id' = ANY($2::text[])
  OR r.trigger_payload_json->'order'->>'id' = ANY($2::text[])))`;
const SHOP_RUN_MATCH = `(($1::boolean OR r.trigger_payload_json->>'shopId' = $2 OR r.trigger_payload_json->>'shopDomain' = $3 OR starts_with(COALESCE(r.person_key,''), $4))
  AND (r.trigger_payload_json IS DISTINCT FROM $5::jsonb OR r.person_key IS NOT NULL))`;

function subjectMatchers(shopId: string, subject: ComplianceSubject): RunMatcher[] {
  return [
    ...(subject.personKeys.length > 0 ? [{ where: CUSTOMER_RUN_MATCH, params: [subject.personKeys, shopId, subject.customerId] }] : []),
    ...chunked(subject.orderIds, COMPLIANCE_BATCH).map(orderIds => ({ where: ORDER_RUN_MATCH, params: [shopId, orderIds] })),
  ];
}

function blobDigestOf(ref: string | null): string | null {
  if (ref === null || ref.length === 0) return null;
  if (isValidBlobDigest(ref)) return ref;
  try {
    const parsed: unknown = JSON.parse(ref);
    const [enveloped] = collectBlobDigests(parsed);
    if (enveloped !== undefined) return enveloped;
    if (isObject(parsed) && typeof parsed.sha256 === 'string' && isValidBlobDigest(parsed.sha256)) return parsed.sha256;
  } catch {
    return HEX_DIGEST_IN_REF.exec(ref)?.[0] ?? null;
  }
  return HEX_DIGEST_IN_REF.exec(ref)?.[0] ?? null;
}

interface ErasureTotals {
  runs: number;
  steps: number;
  readonly blobDigests: Set<string>;
}

const newErasureTotals = (): ErasureTotals => ({ runs: 0, steps: 0, blobDigests: new Set() });

async function eraseRunBatch(client: PoolClient, matcher: RunMatcher, redaction: JsonObject, totals: ErasureTotals): Promise<number> {
  const matched = await client.query<{ id: string }>(
    `SELECT r.id FROM fl_runs r WHERE ${matcher.where} ORDER BY r.id LIMIT ${COMPLIANCE_BATCH} FOR UPDATE`,
    [...matcher.params],
  );
  const runIds = matched.rows.map(row => row.id);
  if (runIds.length === 0) return 0;
  const redactionJson = JSON.stringify(redaction);
  const runs = await client.query<{ workflow_id: string; erased_payload: unknown }>(
    `UPDATE fl_runs
        SET trigger_payload_json=$1::jsonb, person_key=NULL,
            error_summary = CASE WHEN status='pending' AND error_summary = ANY($3::text[]) THEN error_summary ELSE NULL END
      WHERE id = ANY($2::text[])
      RETURNING workflow_id, OLD.trigger_payload_json AS erased_payload`,
    [redactionJson, runIds, START_STATE_SUMMARIES],
  );
  const steps = await client.query<{ blob_ref: string | null; erased_output: unknown }>(
    `UPDATE fl_run_steps
        SET output_json = CASE WHEN output_json IS NULL THEN NULL ELSE $1::jsonb END,
            output_blob_ref = NULL, output_sha256 = NULL, error_summary = NULL
      WHERE run_record_id = ANY($2::text[])
      RETURNING OLD.output_blob_ref AS blob_ref, OLD.output_json AS erased_output`,
    [redactionJson, runIds],
  );
  await client.query('DELETE FROM fl_state_kv WHERE namespace=$1 AND key = ANY($2::text[])', [REPLAY_SEEDS_NAMESPACE, runIds]);
  await client.query(
    "DELETE FROM fl_dedupe_keys WHERE scope LIKE 'reentry:%' AND metadata_json->>'workflow_id' = ANY($1::text[])",
    [runs.rows.map(row => row.workflow_id)],
  );
  for (const run of runs.rows) collectBlobDigests(run.erased_payload, totals.blobDigests);
  for (const step of steps.rows) {
    collectBlobDigests(step.erased_output, totals.blobDigests);
    const referenced = blobDigestOf(step.blob_ref);
    if (referenced !== null) totals.blobDigests.add(referenced);
  }
  totals.runs += runIds.length;
  totals.steps += steps.rows.length;
  return runIds.length;
}

async function unreferencedBlobDigests(client: PoolClient, erased: ReadonlySet<string>): Promise<string[]> {
  const orphaned: string[] = [];
  for (const digests of chunked([...erased], COMPLIANCE_BATCH)) {
    const live = await client.query<{ digest: string }>(
      `SELECT d.digest FROM unnest($1::text[]) AS d(digest)
        WHERE EXISTS (
          SELECT 1 FROM fl_run_steps s
           WHERE (s.output_blob_ref IS NOT NULL AND strpos(s.output_blob_ref, d.digest) > 0)
              OR jsonb_path_exists(s.output_json, $2::jsonpath, jsonb_build_object('digest', d.digest)))
           OR EXISTS (
          SELECT 1 FROM fl_runs r
           WHERE jsonb_path_exists(r.trigger_payload_json, $2::jsonpath, jsonb_build_object('digest', d.digest)))`,
      [digests, BLOB_REFERENCE_PATH],
    );
    const kept = new Set(live.rows.map(row => row.digest));
    orphaned.push(...digests.filter(digest => !kept.has(digest)));
  }
  return orphaned;
}

async function queueBlobDeletes(client: PoolClient, orgId: string, erased: ReadonlySet<string>): Promise<number> {
  const queued = await client.query<{ key: string }>('SELECT key FROM fl_state_kv WHERE namespace=$1 FOR UPDATE', [GDPR_PENDING_BLOB_DELETES_NAMESPACE]);
  const previouslyQueued = queued.rows.map(row => row.key);
  const orphaned = new Set(await unreferencedBlobDigests(client, new Set([...erased, ...previouslyQueued])));
  const revived = previouslyQueued.filter(digest => !orphaned.has(digest));
  if (revived.length > 0) {
    await client.query('DELETE FROM fl_state_kv WHERE namespace=$1 AND key = ANY($2::text[])', [GDPR_PENDING_BLOB_DELETES_NAMESPACE, revived]);
  }
  for (const digests of chunked([...orphaned], COMPLIANCE_BATCH)) {
    await client.query(
      `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
       SELECT $1,$2,d.digest,jsonb_build_object('queued_at', now()),NULL FROM unnest($3::text[]) AS d(digest)
       ON CONFLICT (org_id,namespace,key) DO NOTHING`,
      [orgId, GDPR_PENDING_BLOB_DELETES_NAMESPACE, digests],
    );
  }
  return orphaned.size;
}

interface BlobDrainResult {
  readonly removed: number;
  readonly pending: number;
}

async function drainBlobDeletes(ctx: Wave4Context, orgId: string, actor: { readonly shopDomain: string; readonly shopId: string }): Promise<BlobDrainResult> {
  const blobDir = ctx.blobDir;
  const queued = await withOrgTx(ctx.pool, orgId, client => client.query<{ key: string }>(
    'SELECT key FROM fl_state_kv WHERE namespace=$1 ORDER BY key', [GDPR_PENDING_BLOB_DELETES_NAMESPACE]), { readOnly: true });
  if (queued.rows.length === 0) return { removed: 0, pending: 0 };
  if (blobDir === null) return { removed: 0, pending: queued.rows.length };
  const unlinked: string[] = [];
  for (const { key: digest } of queued.rows) {
    try {
      await removeOrgBlob(blobDir, orgId, digest);
      unlinked.push(digest);
    } catch {
      continue;
    }
  }
  const pending = queued.rows.length - unlinked.length;
  if (unlinked.length > 0) {
    await withOrgTx(ctx.pool, orgId, async (client) => {
      for (const digests of chunked(unlinked, COMPLIANCE_BATCH)) {
        await client.query('DELETE FROM fl_state_kv WHERE namespace=$1 AND key = ANY($2::text[])', [GDPR_PENDING_BLOB_DELETES_NAMESPACE, digests]);
      }
      await recordAuditEvent(client, {
        orgId,
        actorId: `shopify:${actor.shopDomain}`,
        actorRole: 'shopify_bridge',
        action: 'gdpr.blobs_removed',
        resourceType: 'shop',
        resourceId: actor.shopDomain,
        summary: `Removed ${unlinked.length} erased blob(s)`,
        metadata: { shop_id: actor.shopId, removed_blobs: unlinked.length, pending_blobs: pending },
      });
    });
  }
  return { removed: unlinked.length, pending };
}

const blobDeleteIncomplete = (c: Wave4RouteContext, pending: number): Response =>
  c.json({ ok: false, error: 'blob_delete_incomplete', pendingBlobs: pending }, 503, { 'Retry-After': '30' });

export function registerWave4ShopifyRoutes(ctx: Wave4Context): void {
  const { app } = ctx;

  const authenticated = async (c: Wave4RouteContext): Promise<{ caller: ShopifyBridgeCaller; rawBody: Uint8Array } | Response> => {
    const rawBody = new Uint8Array(await c.req.arrayBuffer());
    const caller = await ctx.authenticateShopifyBridge(c, rawBody);
    return caller instanceof Response ? caller : { caller, rawBody };
  };

  const complianceCaller = async (c: Wave4RouteContext): Promise<{ caller: ShopifyBridgeCaller | UnlinkedShopifyShop; rawBody: Uint8Array } | Response> => {
    const rawBody = new Uint8Array(await c.req.arrayBuffer());
    const caller = await ctx.authenticateShopifyCompliance(c, rawBody);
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
    if (SHOPIFY_TOPIC_EVENT_NAMES[topic] === undefined) return c.json({ ok: true, status: 'ignored', reason: 'unsupported_topic', triggeredRuns: 0 });
    const stripped = stripRawCredentials(body.payload);
    if (!isObject(stripped) || scanRawSecrets(stripped).length > 0) return c.json({ ok: false, error: 'raw_secrets_forbidden' }, 422);
    const properties = normalizeShopifyEventPayload(topic, stripped);
    const eventName = resolveShopifyEventName(topic, properties);
    if (eventName === undefined) return c.json({ ok: true, status: 'ignored', reason: 'unsupported_topic', triggeredRuns: 0 });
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

  app.post('/v1/ingress/shopify/data-request', async (c) => {
    const auth = await complianceCaller(c);
    if (auth instanceof Response) return auth;
    const { caller } = auth;
    if (caller.orgId === null) return c.json({ ok: true, shopDomain: caller.shopDomain, shopId: caller.shopId, runs: [], truncated: false });
    const body = parseBody(auth.rawBody);
    if (!body) return c.json({ ok: false, error: 'invalid_json' }, 400);
    if (!shopMatches(body, caller, true)) return c.json({ ok: false, error: 'shop_mismatch' }, 400);
    const subject = parseComplianceSubject(body, caller.shopId);
    if (typeof subject === 'string') return c.json({ ok: false, error: subject === 'invalid_subject' ? 'invalid_data_request' : subject }, 400);
    const orgId = caller.orgId;
    const found = await withOrgTx(ctx.pool, orgId, async (client) => {
      const runIds = new Set<string>();
      for (const matcher of subjectMatchers(caller.shopId, subject)) {
        if (runIds.size > DATA_REQUEST_MAX_RUNS) break;
        const matched = await client.query<{ id: string }>(
          `SELECT r.id FROM fl_runs r WHERE ${matcher.where} ORDER BY r.started_at DESC, r.id LIMIT ${DATA_REQUEST_MAX_RUNS + 1}`,
          [...matcher.params],
        );
        for (const row of matched.rows) runIds.add(row.id);
      }
      const selected = [...runIds].slice(0, DATA_REQUEST_MAX_RUNS);
      const runs = await client.query<{ id: string; workflow_id: string; flow_slug: string; status: string; trigger_event_id: string | null; trigger_payload_json: unknown; started_at: Date; finished_at: Date | null }>(
        `SELECT r.id, r.workflow_id, f.slug AS flow_slug, r.status, r.trigger_event_id, r.trigger_payload_json, r.started_at, r.finished_at
           FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id
          WHERE r.id = ANY($1::text[]) ORDER BY r.started_at DESC, r.id`,
        [selected],
      );
      const steps = await client.query<{ run_record_id: string; node_id: string; attempt: number; status: string; output_json: unknown; externalized: boolean; position: number }>(
        `SELECT run_record_id, node_id, attempt, status, output_json, externalized, position
           FROM (SELECT s.run_record_id, s.node_id, s.attempt, s.status, s.output_json, (s.output_blob_ref IS NOT NULL) AS externalized,
                        row_number() OVER (PARTITION BY s.run_record_id ORDER BY s.started_at NULLS LAST, s.id)::int AS position
                   FROM fl_run_steps s WHERE s.run_record_id = ANY($1::text[])) ranked
          WHERE position <= $2 ORDER BY run_record_id, position`,
        [selected, DATA_REQUEST_MAX_STEPS_PER_RUN + 1],
      );
      return { runs: runs.rows, steps: steps.rows, overflow: runIds.size > DATA_REQUEST_MAX_RUNS };
    }, { readOnly: true });
    let truncated = found.overflow;
    let bytes = 0;
    const runs: JsonObject[] = [];
    for (const run of found.runs) {
      const runSteps = found.steps.filter(step => step.run_record_id === run.id);
      if (runSteps.length > DATA_REQUEST_MAX_STEPS_PER_RUN) truncated = true;
      const entry: JsonObject = {
        runId: run.id,
        workflowId: run.workflow_id,
        flowSlug: run.flow_slug,
        status: run.status,
        triggerEventId: run.trigger_event_id,
        startedAt: new Date(run.started_at).toISOString(),
        finishedAt: run.finished_at === null ? null : new Date(run.finished_at).toISOString(),
        triggerPayload: stripRawCredentials(run.trigger_payload_json),
        steps: runSteps.slice(0, DATA_REQUEST_MAX_STEPS_PER_RUN).map(step => ({
          nodeId: step.node_id,
          attempt: step.attempt,
          status: step.status,
          output: stripRawCredentials(step.output_json),
          outputExternalized: step.externalized,
        })),
      };
      bytes += Buffer.byteLength(JSON.stringify(entry), 'utf8');
      if (bytes > DATA_REQUEST_MAX_BYTES) {
        truncated = true;
        break;
      }
      runs.push(entry);
    }
    await withOrgTx(ctx.pool, orgId, client => recordAuditEvent(client, {
      orgId,
      actorId: `shopify:${caller.shopDomain}`,
      actorRole: 'shopify_bridge',
      action: 'shopify_data_request',
      resourceType: 'shop',
      resourceId: caller.shopDomain,
      summary: `Returned customer data from ${runs.length} run(s)`,
      metadata: { shop_id: caller.shopId, returned_runs: runs.length, truncated, order_count: subject.orderIds.length, has_customer_id: subject.customerId !== null, has_person_key: subject.personKey !== null },
    }));
    return c.json({ ok: true, shopDomain: caller.shopDomain, shopId: caller.shopId, customerId: subject.customerId, personKey: subject.personKey, runs, truncated });
  });

  app.post('/v1/ingress/shopify/redact-customer', async (c) => {
    const auth = await complianceCaller(c);
    if (auth instanceof Response) return auth;
    const { caller } = auth;
    if (caller.orgId === null) return c.json({ ok: true, redactedRuns: 0 });
    const body = parseBody(auth.rawBody);
    if (!body) return c.json({ ok: false, error: 'invalid_json' }, 400);
    if (!shopMatches(body, caller, true)) return c.json({ ok: false, error: 'shop_mismatch' }, 400);
    const subject = parseComplianceSubject(body, caller.shopId);
    if (typeof subject === 'string') return c.json({ ok: false, error: subject === 'invalid_subject' ? 'invalid_redact_request' : subject }, 400);
    if (subject.personKeys.length === 0 && subject.orderIds.length === 0) return c.json({ ok: false, error: 'invalid_redact_request' }, 400);
    const orgId = caller.orgId;
    const signalled: string[] = [];
    try {
      for (const key of subject.personKeys) {
        signalled.push(...await ctx.signalWithdrawal(orgId, key, `gdpr-redact:${sha256Hex(key).slice(0, 32)}`, 'gdpr_customer_redact'));
      }
    } catch {
      return c.json({ ok: false, error: 'consent_signal_failed' }, 503, { 'Retry-After': '5' });
    }
    const refs = new Set([
      ...subject.personKeys.map(key => refHash('person', caller.shopId, key)),
      ...(subject.customerId === null ? [] : [refHash('customer', caller.shopId, subject.customerId)]),
      ...subject.orderIds.map(orderId => refHash('order', caller.shopId, orderId)),
    ]);
    const reentryKeys = [
      ...subject.personKeys.flatMap(key => reentryKeysForEntity('person', key)),
      ...(subject.customerId === null ? [] : reentryKeysForEntity('customer', subject.customerId)),
      ...subject.orderIds.flatMap(orderId => reentryKeysForEntity('order', orderId)),
    ];
    const erased = await withOrgTx(ctx.pool, orgId, async (client) => {
      const totals = newErasureTotals();
      for (const matcher of subjectMatchers(caller.shopId, subject)) {
        while (await eraseRunBatch(client, matcher, CUSTOMER_REDACTION, totals) > 0);
      }
      await rewriteRecentSamples(client, sample => sample.shopId !== caller.shopId || !sample.refs.some(ref => refs.has(ref)));
      for (const keys of chunked(reentryKeys, COMPLIANCE_BATCH)) {
        await client.query("DELETE FROM fl_dedupe_keys WHERE scope LIKE 'reentry:%' AND dedupe_key = ANY($1::text[])", [keys]);
      }
      const queuedBlobs = await queueBlobDeletes(client, orgId, totals.blobDigests);
      await recordAuditEvent(client, {
        orgId,
        actorId: `shopify:${caller.shopDomain}`,
        actorRole: 'shopify_bridge',
        action: 'gdpr.customer_redacted',
        resourceType: 'shop',
        resourceId: caller.shopDomain,
        summary: `Redacted customer data from ${totals.runs} run(s)`,
        metadata: {
          shop_id: caller.shopId, redacted_runs: totals.runs, redacted_steps: totals.steps, queued_blobs: queuedBlobs,
          order_count: subject.orderIds.length, has_customer_id: subject.customerId !== null, has_person_key: subject.personKey !== null, signalled_runs: signalled.length,
        },
      });
      return { redactedRuns: totals.runs };
    });
    const drained = await drainBlobDeletes(ctx, orgId, caller);
    if (drained.pending > 0) return blobDeleteIncomplete(c, drained.pending);
    return c.json({ ok: true, redactedRuns: erased.redactedRuns, signalledRuns: signalled.length });
  });

  app.post('/v1/ingress/shopify/redact-shop', async (c) => {
    const auth = await complianceCaller(c);
    if (auth instanceof Response) return auth;
    const { caller } = auth;
    if (caller.orgId === null) return c.json({ ok: true, redactedRuns: 0 });
    const body = parseBody(auth.rawBody);
    if (!body) return c.json({ ok: false, error: 'invalid_json' }, 400);
    if (!shopMatches(body, caller, true)) return c.json({ ok: false, error: 'shop_mismatch' }, 400);
    const orgId = caller.orgId;
    const matcher: RunMatcher = {
      where: SHOP_RUN_MATCH,
      params: [caller.orgDerivedFromShop, caller.shopId, caller.shopDomain, `shopify:${caller.shopId}:`, JSON.stringify(SHOP_REDACTION)],
    };
    const totals = newErasureTotals();
    while (await withOrgTx(ctx.pool, orgId, async (client) => {
      const erasedRuns = await eraseRunBatch(client, matcher, SHOP_REDACTION, totals);
      if (erasedRuns > 0) await queueBlobDeletes(client, orgId, totals.blobDigests);
      return erasedRuns;
    }) > 0);
    await withOrgTx(ctx.pool, orgId, async (client) => {
      await rewriteRecentSamples(client, sample => !caller.orgDerivedFromShop && sample.shopId !== caller.shopId);
      await client.query(
        "DELETE FROM fl_dedupe_keys WHERE scope LIKE 'reentry:%' AND ($1::boolean OR starts_with(dedupe_key, $2) OR starts_with(dedupe_key, $3))",
        [caller.orgDerivedFromShop, `person:shopify:${caller.shopId}:`, `person_key:shopify:${caller.shopId}:`],
      );
      const queuedBlobs = await queueBlobDeletes(client, orgId, totals.blobDigests);
      await recordAuditEvent(client, {
        orgId,
        actorId: `shopify:${caller.shopDomain}`,
        actorRole: 'shopify_bridge',
        action: 'gdpr.shop_redacted',
        resourceType: 'shop',
        resourceId: caller.shopDomain,
        summary: `Redacted shop data from ${totals.runs} run(s)`,
        metadata: { shop_id: caller.shopId, redacted_runs: totals.runs, redacted_steps: totals.steps, queued_blobs: queuedBlobs, whole_org: caller.orgDerivedFromShop },
      });
    });
    const drained = await drainBlobDeletes(ctx, orgId, caller);
    if (drained.pending > 0) return blobDeleteIncomplete(c, drained.pending);
    return c.json({ ok: true, redactedRuns: totals.runs });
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
