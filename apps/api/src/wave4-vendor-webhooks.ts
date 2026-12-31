import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withOrgTx } from '@archwayai/flows-db';
import { SECRET_REF_RE, canonicalizeJson, isPublicHttpsUrl, scanRawSecrets, sha256Hex } from '@archwayai/flows-config';
import { canAuthor, canRead, recordAuditEvent } from './governance.js';
import { SLUG_RE, VENDOR_WEBHOOKS_NAMESPACE, VENDOR_WEBHOOK_LEASES_NAMESPACE, isObject, readJsonObject, type JsonObject, type Wave4Context, type Wave4RouteContext } from './wave4-context.js';

export const VENDOR_WEBHOOK_VENDORS = ['stripe', 'github', 'linear', 'zendesk', 'shopify'] as const;
export type VendorWebhookVendor = (typeof VENDOR_WEBHOOK_VENDORS)[number];
export const SHOPIFY_ADMIN_API_VERSION = '2025-10';

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_VENDOR_RESPONSE_BYTES = 64 * 1024;
const MAX_EVENTS = 50;
const LEASE_TTL_SECONDS = 60;
const SLOT_LEASE_WAIT_MS = 30_000;
const MAX_RECONCILE_PASSES = 2;
const MAX_RECONCILE_ATTEMPTS = 2;
const EVENT_RE = /^[A-Za-z*][A-Za-z0-9_.:/*-]{0,127}$/;
const WEBHOOK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SHOPIFY_WEBHOOK_GID_RE = /^gid:\/\/shopify\/WebhookSubscription\/[1-9]\d{0,19}$/;
const SHOPIFY_TOPIC_ENUM_RE = /^[A-Z][A-Z0-9_]{1,127}$/;
const TOKEN_RE = /^[\x21-\x7e]{8,4096}$/;

export interface VendorHttpRequest {
  readonly method: 'GET' | 'POST' | 'DELETE';
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

export interface VendorWebhookTarget {
  readonly account?: string;
  readonly targetUrl: string;
  readonly events: readonly string[];
  readonly accessToken: string;
  readonly signingSecret?: string;
}

export interface RemoteVendorWebhookEntry {
  readonly webhookId: string;
  readonly topic?: string;
  readonly callbackUrl?: string;
}

export interface VendorWebhookAdapter {
  readonly vendor: VendorWebhookVendor;
  readonly accountPattern: RegExp | null;
  readonly allowedHost: (account: string | undefined) => string;
  readonly create: (target: VendorWebhookTarget) => VendorHttpRequest;
  readonly parseCreated: (body: unknown) => { readonly webhookId: string; readonly signingSecret?: string } | null;
  readonly list?: (target: Pick<VendorWebhookTarget, 'account' | 'accessToken'> & { readonly callbackUrl?: string }) => VendorHttpRequest;
  readonly parseListed?: (body: unknown) => readonly RemoteVendorWebhookEntry[];
  readonly remove: (webhookId: string, target: Pick<VendorWebhookTarget, 'account' | 'accessToken'>) => VendorHttpRequest;
  readonly removed: (status: number, body: unknown) => boolean;
  readonly fetchSigningSecret?: (webhookId: string, target: Pick<VendorWebhookTarget, 'account' | 'accessToken'>) => VendorHttpRequest;
  readonly parseSigningSecret?: (body: unknown) => string | null;
}

const jsonHeaders = (authorization: string): Record<string, string> => ({
  authorization,
  accept: 'application/json',
  'content-type': 'application/json',
  'user-agent': 'archway-flows-webhook-provisioner',
});

const shopifyHeaders = (accessToken: string): Record<string, string> => ({
  'x-shopify-access-token': accessToken,
  accept: 'application/json',
  'content-type': 'application/json',
  'user-agent': 'archway-flows-webhook-provisioner',
});

export function toShopifyGraphqlTopic(event: string): string {
  const normalized = event.trim().replace(/[/-]+/g, '_').toUpperCase();
  if (!SHOPIFY_TOPIC_ENUM_RE.test(normalized)) {
    throw new VendorWebhookError('invalid_events');
  }
  return normalized;
}

const idOf = (value: unknown): string | null => {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof id === 'string' && (WEBHOOK_ID_RE.test(id) || SHOPIFY_WEBHOOK_GID_RE.test(id)) ? id : null;
};

const linearAuthorization = (token: string): string => (token.startsWith('lin_api_') ? token : `Bearer ${token}`);

export const VENDOR_WEBHOOK_ADAPTERS: Readonly<Record<VendorWebhookVendor, VendorWebhookAdapter>> = {
  stripe: {
    vendor: 'stripe',
    accountPattern: null,
    allowedHost: () => 'api.stripe.com',
    create: (target) => {
      const form = new URLSearchParams({ url: target.targetUrl });
      for (const event of target.events) form.append('enabled_events[]', event);
      return {
        method: 'POST',
        url: 'https://api.stripe.com/v1/webhook_endpoints',
        headers: { ...jsonHeaders(`Bearer ${target.accessToken}`), 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      };
    },
    parseCreated: (body) => {
      const webhookId = isObject(body) ? idOf(body.id) : null;
      if (!isObject(body) || webhookId === null) return null;
      return { webhookId, ...(typeof body.secret === 'string' ? { signingSecret: body.secret } : {}) };
    },
    remove: (webhookId, target) => ({
      method: 'DELETE',
      url: `https://api.stripe.com/v1/webhook_endpoints/${encodeURIComponent(webhookId)}`,
      headers: jsonHeaders(`Bearer ${target.accessToken}`),
    }),
    removed: status => (status >= 200 && status < 300) || status === 404,
  },
  github: {
    vendor: 'github',
    accountPattern: /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/,
    allowedHost: () => 'api.github.com',
    create: target => ({
      method: 'POST',
      url: `https://api.github.com/repos/${target.account}/hooks`,
      headers: { ...jsonHeaders(`Bearer ${target.accessToken}`), accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      body: JSON.stringify({
        name: 'web',
        active: true,
        events: target.events,
        config: { url: target.targetUrl, content_type: 'json', insecure_ssl: '0', ...(target.signingSecret ? { secret: target.signingSecret } : {}) },
      }),
    }),
    parseCreated: (body) => {
      const webhookId = isObject(body) ? idOf(body.id) : null;
      return webhookId === null ? null : { webhookId };
    },
    remove: (webhookId, target) => ({
      method: 'DELETE',
      url: `https://api.github.com/repos/${target.account}/hooks/${encodeURIComponent(webhookId)}`,
      headers: { ...jsonHeaders(`Bearer ${target.accessToken}`), accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    }),
    removed: status => (status >= 200 && status < 300) || status === 404,
  },
  linear: {
    vendor: 'linear',
    accountPattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    allowedHost: () => 'api.linear.app',
    create: target => ({
      method: 'POST',
      url: 'https://api.linear.app/graphql',
      headers: jsonHeaders(linearAuthorization(target.accessToken)),
      body: JSON.stringify({
        query: 'mutation ArchwayWebhookCreate($input: WebhookCreateInput!) { webhookCreate(input: $input) { success webhook { id } } }',
        variables: {
          input: {
            url: target.targetUrl,
            resourceTypes: target.events,
            ...(target.account ? { teamId: target.account } : { allPublicTeams: true }),
            ...(target.signingSecret ? { secret: target.signingSecret } : {}),
          },
        },
      }),
    }),
    parseCreated: (body) => {
      const data = isObject(body) && isObject(body.data) && isObject(body.data.webhookCreate) ? body.data.webhookCreate : null;
      const webhookId = data && data.success === true && isObject(data.webhook) ? idOf(data.webhook.id) : null;
      return webhookId === null ? null : { webhookId };
    },
    remove: (webhookId, target) => ({
      method: 'POST',
      url: 'https://api.linear.app/graphql',
      headers: jsonHeaders(linearAuthorization(target.accessToken)),
      body: JSON.stringify({
        query: 'mutation ArchwayWebhookDelete($id: String!) { webhookDelete(id: $id) { success } }',
        variables: { id: webhookId },
      }),
    }),
    removed: (status, body) => {
      if (status < 200 || status >= 300 || !isObject(body)) return false;
      if (isObject(body.data) && isObject(body.data.webhookDelete) && body.data.webhookDelete.success === true) return true;
      return Array.isArray(body.errors) && body.errors.some(error => isObject(error) && /not found/i.test(String(error.message ?? '')));
    },
  },
  zendesk: {
    vendor: 'zendesk',
    accountPattern: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    allowedHost: account => `${account}.zendesk.com`,
    create: target => ({
      method: 'POST',
      url: `https://${target.account}.zendesk.com/api/v2/webhooks`,
      headers: jsonHeaders(`Bearer ${target.accessToken}`),
      body: JSON.stringify({
        webhook: {
          name: 'Archway Flows',
          endpoint: target.targetUrl,
          http_method: 'POST',
          request_format: 'json',
          status: 'active',
          subscriptions: target.events,
        },
      }),
    }),
    parseCreated: (body) => {
      const webhookId = isObject(body) && isObject(body.webhook) ? idOf(body.webhook.id) : null;
      if (webhookId === null) return null;
      const secret = isObject(body) && isObject(body.signing_secret) && typeof body.signing_secret.secret === 'string' && body.signing_secret.secret.length > 0 ? body.signing_secret.secret : null;
      return { webhookId, ...(secret === null ? {} : { signingSecret: secret }) };
    },
    fetchSigningSecret: (webhookId, target) => ({
      method: 'GET',
      url: `https://${target.account}.zendesk.com/api/v2/webhooks/${encodeURIComponent(webhookId)}/signing_secret`,
      headers: jsonHeaders(`Bearer ${target.accessToken}`),
    }),
    parseSigningSecret: body => (isObject(body) && isObject(body.signing_secret) && typeof body.signing_secret.secret === 'string' && body.signing_secret.secret.length > 0 ? body.signing_secret.secret : null),
    remove: (webhookId, target) => ({
      method: 'DELETE',
      url: `https://${target.account}.zendesk.com/api/v2/webhooks/${encodeURIComponent(webhookId)}`,
      headers: jsonHeaders(`Bearer ${target.accessToken}`),
    }),
    removed: status => (status >= 200 && status < 300) || status === 404,
  },
  shopify: {
    vendor: 'shopify',
    accountPattern: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/,
    allowedHost: account => account ?? '',
    create: target => {
      if (target.events.length !== 1) throw new VendorWebhookError('invalid_events');
      const topic = toShopifyGraphqlTopic(target.events[0]!);
      return {
        method: 'POST',
        url: `https://${target.account}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`,
        headers: shopifyHeaders(target.accessToken),
        body: JSON.stringify({
          query:
            'mutation ArchwayShopifyWebhookCreate($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) { webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) { webhookSubscription { id topic } userErrors { field message } } }',
          variables: {
            topic,
            webhookSubscription: {
              callbackUrl: target.targetUrl,
              format: 'JSON',
            },
          },
        }),
      };
    },
    parseCreated: (body) => {
      const data = isObject(body) && isObject(body.data) && isObject(body.data.webhookSubscriptionCreate)
        ? body.data.webhookSubscriptionCreate
        : null;
      if (!data) return null;
      if (Array.isArray(data.userErrors) && data.userErrors.length > 0) return null;
      const webhookId = isObject(data.webhookSubscription) ? idOf(data.webhookSubscription.id) : null;
      return webhookId === null ? null : { webhookId };
    },
    list: target => ({
      method: 'POST',
      url: `https://${target.account}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`,
      headers: shopifyHeaders(target.accessToken),
      body: JSON.stringify({
        query:
          'query ArchwayShopifyWebhooks($first: Int!, $callbackUrl: URL) { webhookSubscriptions(first: $first, callbackUrl: $callbackUrl) { edges { node { id topic endpoint { ... on WebhookHttpEndpoint { callbackUrl } } } } } }',
        variables: {
          first: 100,
          ...(target.callbackUrl === undefined ? {} : { callbackUrl: target.callbackUrl }),
        },
      }),
    }),
    parseListed: (body) => {
      const conn = isObject(body) && isObject(body.data) && isObject(body.data.webhookSubscriptions)
        ? body.data.webhookSubscriptions
        : null;
      if (!conn || !Array.isArray(conn.edges)) return [];
      const entries: RemoteVendorWebhookEntry[] = [];
      for (const edge of conn.edges) {
        const node = isObject(edge) && isObject(edge.node) ? edge.node : null;
        const webhookId = node ? idOf(node.id) : null;
        if (!node || webhookId === null) continue;
        const endpoint = isObject(node.endpoint) ? node.endpoint : null;
        entries.push({
          webhookId,
          ...(typeof node.topic === 'string' ? { topic: node.topic } : {}),
          ...(typeof endpoint?.callbackUrl === 'string' ? { callbackUrl: endpoint.callbackUrl } : {}),
        });
      }
      return entries;
    },
    remove: (webhookId, target) => ({
      method: 'POST',
      url: `https://${target.account}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`,
      headers: shopifyHeaders(target.accessToken),
      body: JSON.stringify({
        query:
          'mutation ArchwayShopifyWebhookDelete($id: ID!) { webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId userErrors { field message } } }',
        variables: { id: webhookId },
      }),
    }),
    removed: (status, body) => {
      if (status < 200 || status >= 300 || !isObject(body)) return false;
      const result = isObject(body.data) && isObject(body.data.webhookSubscriptionDelete)
        ? body.data.webhookSubscriptionDelete
        : null;
      if (!result) return false;
      if (idOf(result.deletedWebhookSubscriptionId) !== null) return true;
      return Array.isArray(result.userErrors)
        && result.userErrors.some(err => isObject(err) && /not found|does not exist/i.test(String(err.message ?? '')));
    },
  },
};

export class VendorWebhookError extends Error {
  constructor(public readonly code: string, public readonly status?: number) {
    super(code);
    this.name = 'VendorWebhookError';
  }
}

class LeaseLostError extends Error {
  constructor() {
    super('lease_lost');
    this.name = 'LeaseLostError';
  }
}

export type VendorWebhookLifecycleStatus =
  | 'active'
  | 'cleanup_pending'
  | 'cleanup_required'
  | 'credential_resolver_unconfigured'
  | 'credential_unavailable'
  | 'invalid_configuration'
  | 'public_url_unconfigured'
  | 'secret_store_failed'
  | 'secret_store_unconfigured'
  | 'signing_secret_missing'
  | 'vendor_error'
  | 'webhook_secret_ref_required';

export interface VendorWebhookTrackedEndpoint {
  readonly webhookId: string;
  readonly account?: string;
  readonly profileSlug?: string;
  readonly credentialRef?: string;
}

export interface VendorWebhookState {
  readonly vendor: VendorWebhookVendor;
  readonly flowSlug: string;
  readonly webhookId: string | null;
  readonly targetUrl: string;
  readonly events: readonly string[];
  readonly account?: string;
  readonly createdAt: string;
  readonly status?: VendorWebhookLifecycleStatus;
  readonly lastReconciledAt?: string;
  readonly lastError?: string | null;
  readonly profileSlug?: string;
  readonly credentialRef?: string;
  readonly webhookSecretRef?: string;
  readonly secretRef?: string;
  readonly staleWebhooks?: readonly VendorWebhookTrackedEndpoint[];
}

export interface VendorWebhookDeps {
  readonly pool: Pool;
  readonly fetchImpl?: typeof fetch;
  readonly nowSec?: () => number;
}

export interface VendorWebhookCreatedContext {
  readonly webhookId: string;
  readonly signingSecret?: string;
}

export interface EnsureVendorWebhookInput extends VendorWebhookTarget {
  readonly orgId: string;
  readonly vendor: VendorWebhookVendor;
  readonly flowSlug: string;
  readonly persistedTargetUrl?: string;
  readonly profileSlug?: string;
  readonly credentialRef?: string;
  readonly webhookSecretRef?: string;
  readonly trackLifecycle?: boolean;
  readonly storeSecret?: (created: VendorWebhookCreatedContext) => Promise<string | undefined>;
  readonly commitInTx?: (client: PoolClient, context: { readonly secretRef?: string }) => Promise<void>;
  readonly discardSecret?: (secretRef: string) => Promise<void>;
  readonly supersededAccessToken?: (previous: VendorWebhookState) => Promise<string | null> | string | null;
}

export interface EnsureVendorWebhookResult {
  readonly status: 'created' | 'unchanged' | 'replaced';
  readonly webhook: VendorWebhookState;
  readonly signingSecret?: string;
}

function adapterFor(vendor: string): VendorWebhookAdapter {
  const adapter = VENDOR_WEBHOOK_VENDORS.includes(vendor as VendorWebhookVendor) ? VENDOR_WEBHOOK_ADAPTERS[vendor as VendorWebhookVendor] : undefined;
  if (!adapter) throw new VendorWebhookError('unsupported_vendor');
  return adapter;
}

function assertAccount(adapter: VendorWebhookAdapter, account: string | undefined): void {
  if (adapter.vendor === 'linear' && account === undefined) return;
  if (adapter.accountPattern === null) {
    if (account !== undefined) throw new VendorWebhookError('invalid_account');
    return;
  }
  if (typeof account !== 'string' || !adapter.accountPattern.test(account) || account.includes('..')) throw new VendorWebhookError('invalid_account');
}

function assertToken(accessToken: string): void {
  if (typeof accessToken !== 'string' || !TOKEN_RE.test(accessToken)) throw new VendorWebhookError('invalid_access_token');
}

async function sendVendorRequest(adapter: VendorWebhookAdapter, account: string | undefined, request: VendorHttpRequest, fetchImpl: typeof fetch): Promise<{ status: number; body: unknown }> {
  const url = new URL(request.url);
  if (url.protocol !== 'https:' || url.hostname !== adapter.allowedHost(account) || url.port !== '' || url.username !== '' || url.password !== '') {
    throw new VendorWebhookError('vendor_host_forbidden');
  }
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: request.method,
      headers: request.headers,
      ...(request.body === undefined ? {} : { body: request.body }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new VendorWebhookError('vendor_unreachable');
  }
  const text = await readCappedText(response).catch(() => null);
  let body: unknown = null;
  try { body = text !== null && text.trim() ? JSON.parse(text) : null; } catch { body = null; }
  return { status: response.status, body };
}

async function readCappedText(response: Response): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_VENDOR_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

interface Lease {
  readonly key: string;
  readonly ownerId: string;
}

const flowLeaseKey = (flowSlug: string): string => `flow:${flowSlug}`;
const slotLeaseKey = (vendor: VendorWebhookVendor, flowSlug: string): string => `slot:${stateKey(vendor, flowSlug)}`;

async function acquireLease(pool: Pool, orgId: string, key: string): Promise<Lease | null> {
  const ownerId = randomUUID();
  const result = await withOrgTx(pool, orgId, client => client.query(
    `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,$2,$3,$4::jsonb, now() + make_interval(secs => $5::double precision))
     ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=EXCLUDED.expires_at,updated_at=now()
     WHERE fl_state_kv.expires_at IS NULL OR fl_state_kv.expires_at <= now()
     RETURNING key`,
    [orgId, VENDOR_WEBHOOK_LEASES_NAMESPACE, key, JSON.stringify({ ownerId }), LEASE_TTL_SECONDS],
  ));
  return result.rows.length === 1 ? { key, ownerId } : null;
}

async function acquireLeaseWaiting(pool: Pool, orgId: string, key: string): Promise<Lease | null> {
  const deadline = Date.now() + SLOT_LEASE_WAIT_MS;
  for (;;) {
    const lease = await acquireLease(pool, orgId, key);
    if (lease !== null || Date.now() >= deadline) return lease;
    await new Promise<void>(resolve => setTimeout(resolve, 15 + Math.floor(Math.random() * 25)));
  }
}

async function renewLease(pool: Pool, orgId: string, lease: Lease): Promise<boolean> {
  const result = await withOrgTx(pool, orgId, client => client.query(
    `UPDATE fl_state_kv SET expires_at=now() + make_interval(secs => $4::double precision),updated_at=now()
     WHERE namespace=$1 AND key=$2 AND value_json->>'ownerId'=$3
     RETURNING key`,
    [VENDOR_WEBHOOK_LEASES_NAMESPACE, lease.key, lease.ownerId, LEASE_TTL_SECONDS],
  ));
  return result.rows.length === 1;
}

async function releaseLease(pool: Pool, orgId: string, lease: Lease): Promise<void> {
  await withOrgTx(pool, orgId, client => client.query(
    "DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND value_json->>'ownerId'=$3",
    [VENDOR_WEBHOOK_LEASES_NAMESPACE, lease.key, lease.ownerId],
  ));
}

const LIFECYCLE_STATUSES: ReadonlySet<string> = new Set<VendorWebhookLifecycleStatus>([
  'active',
  'cleanup_pending',
  'cleanup_required',
  'credential_resolver_unconfigured',
  'credential_unavailable',
  'invalid_configuration',
  'public_url_unconfigured',
  'secret_store_failed',
  'secret_store_unconfigured',
  'signing_secret_missing',
  'vendor_error',
  'webhook_secret_ref_required',
]);

function parseTracked(value: unknown): VendorWebhookTrackedEndpoint[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): VendorWebhookTrackedEndpoint[] => {
    if (!isObject(entry) || typeof entry.webhookId !== 'string') return [];
    return [{
      webhookId: entry.webhookId,
      ...(typeof entry.account === 'string' ? { account: entry.account } : {}),
      ...(typeof entry.profileSlug === 'string' ? { profileSlug: entry.profileSlug } : {}),
      ...(typeof entry.credentialRef === 'string' ? { credentialRef: entry.credentialRef } : {}),
    }];
  });
}

function parseState(value: unknown): VendorWebhookState | null {
  if (!isObject(value) || (typeof value.webhookId !== 'string' && value.webhookId !== null) || typeof value.targetUrl !== 'string' || typeof value.flowSlug !== 'string') return null;
  const vendor = VENDOR_WEBHOOK_VENDORS.find(candidate => candidate === value.vendor);
  if (!vendor || !Array.isArray(value.events) || !value.events.every(event => typeof event === 'string')) return null;
  const stale = parseTracked(value.staleWebhooks);
  return {
    vendor,
    flowSlug: value.flowSlug,
    webhookId: value.webhookId,
    targetUrl: value.targetUrl,
    events: value.events as string[],
    ...(typeof value.account === 'string' ? { account: value.account } : {}),
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : new Date(0).toISOString(),
    ...(typeof value.status === 'string' && LIFECYCLE_STATUSES.has(value.status) ? { status: value.status as VendorWebhookLifecycleStatus } : {}),
    ...(typeof value.lastReconciledAt === 'string' ? { lastReconciledAt: value.lastReconciledAt } : {}),
    ...(typeof value.lastError === 'string' || value.lastError === null ? { lastError: value.lastError } : {}),
    ...(typeof value.profileSlug === 'string' ? { profileSlug: value.profileSlug } : {}),
    ...(typeof value.credentialRef === 'string' ? { credentialRef: value.credentialRef } : {}),
    ...(typeof value.webhookSecretRef === 'string' ? { webhookSecretRef: value.webhookSecretRef } : {}),
    ...(typeof value.secretRef === 'string' ? { secretRef: value.secretRef } : {}),
    ...(stale.length > 0 ? { staleWebhooks: stale } : {}),
  };
}

const stateKey = (vendor: VendorWebhookVendor, flowSlug: string): string => `${vendor}:${flowSlug}`;

async function readState(client: PoolClient, vendor: VendorWebhookVendor, flowSlug: string): Promise<VendorWebhookState | null> {
  const row = await client.query<{ value_json: unknown }>(
    'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2',
    [VENDOR_WEBHOOKS_NAMESPACE, stateKey(vendor, flowSlug)],
  );
  return parseState(row.rows[0]?.value_json);
}

const trackedOf = (state: Pick<VendorWebhookState, 'webhookId' | 'account' | 'profileSlug' | 'credentialRef'>): VendorWebhookTrackedEndpoint => ({
  webhookId: state.webhookId ?? '',
  ...(state.account === undefined ? {} : { account: state.account }),
  ...(state.profileSlug === undefined ? {} : { profileSlug: state.profileSlug }),
  ...(state.credentialRef === undefined ? {} : { credentialRef: state.credentialRef }),
});

function withStale(state: VendorWebhookState, stale: readonly VendorWebhookTrackedEndpoint[]): VendorWebhookState {
  const { staleWebhooks: _dropped, ...rest } = state;
  return stale.length > 0 ? { ...rest, staleWebhooks: stale } : rest;
}

async function upsertState(client: PoolClient, orgId: string, state: VendorWebhookState): Promise<void> {
  const stored: JsonObject = { ...state };
  if (scanRawSecrets(stored).length > 0) throw new VendorWebhookError('vendor_state_rejected');
  await client.query(
    `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,$2,$3,$4,NULL)
     ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()`,
    [orgId, VENDOR_WEBHOOKS_NAMESPACE, stateKey(state.vendor, state.flowSlug), JSON.stringify(stored)],
  );
}

async function removeVendorSide(
  adapter: VendorWebhookAdapter,
  endpoint: { readonly webhookId: string | null; readonly account?: string },
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  if (endpoint.webhookId === null) return;
  const target = { accessToken, ...(endpoint.account === undefined ? {} : { account: endpoint.account }) };
  const response = await sendVendorRequest(adapter, endpoint.account, adapter.remove(endpoint.webhookId, target), fetchImpl);
  if (!adapter.removed(response.status, response.body)) throw new VendorWebhookError('vendor_delete_failed', response.status);
}

async function createVendorSide(
  adapter: VendorWebhookAdapter,
  input: EnsureVendorWebhookInput,
  events: readonly string[],
  fetchImpl: typeof fetch,
): Promise<VendorWebhookCreatedContext> {
  const created = await sendVendorRequest(adapter, input.account, adapter.create({ ...input, events }), fetchImpl);
  if (created.status < 200 || created.status >= 300) throw new VendorWebhookError('vendor_create_failed', created.status);
  let parsed = adapter.parseCreated(created.body);
  if (!parsed && adapter.vendor === 'shopify' && adapter.list && adapter.parseListed && events.length === 1) {
    const createPayload = isObject(created.body) && isObject(created.body.data) && isObject(created.body.data.webhookSubscriptionCreate)
      ? created.body.data.webhookSubscriptionCreate
      : null;
    const alreadyExists = Array.isArray(createPayload?.userErrors)
      && createPayload.userErrors.some(err => isObject(err) && /already\s+(?:been\s+)?taken|already\s+exists/i.test(String(err.message ?? '')));
    if (alreadyExists) {
      const wantedTopic = toShopifyGraphqlTopic(events[0]!);
      const listed = await sendVendorRequest(
        adapter,
        input.account,
        adapter.list({
          accessToken: input.accessToken,
          ...(input.account === undefined ? {} : { account: input.account }),
          callbackUrl: input.targetUrl,
        }),
        fetchImpl,
      );
      if (listed.status >= 200 && listed.status < 300) {
        const matched = adapter.parseListed(listed.body).find(
          entry => entry.topic === wantedTopic && (entry.callbackUrl === undefined || entry.callbackUrl === input.targetUrl),
        );
        if (matched) parsed = { webhookId: matched.webhookId };
      }
    }
  }
  if (!parsed) throw new VendorWebhookError('vendor_create_invalid_response', created.status);
  let signingSecret = parsed.signingSecret;
  if (signingSecret === undefined && adapter.fetchSigningSecret && adapter.parseSigningSecret) {
    const target = { accessToken: input.accessToken, ...(input.account === undefined ? {} : { account: input.account }) };
    const fetched = await sendVendorRequest(adapter, input.account, adapter.fetchSigningSecret(parsed.webhookId, target), fetchImpl).catch(() => null);
    const secret = fetched !== null && fetched.status >= 200 && fetched.status < 300 ? adapter.parseSigningSecret(fetched.body) : null;
    if (secret !== null) signingSecret = secret;
  }
  return { webhookId: parsed.webhookId, ...(signingSecret === undefined ? {} : { signingSecret }) };
}

export async function listRemoteVendorWebhooks(
  deps: Pick<VendorWebhookDeps, 'fetchImpl'>,
  input: { readonly vendor: VendorWebhookVendor; readonly account?: string; readonly accessToken: string; readonly callbackUrl?: string },
): Promise<readonly RemoteVendorWebhookEntry[]> {
  const adapter = adapterFor(input.vendor);
  if (!adapter.list || !adapter.parseListed) throw new VendorWebhookError('vendor_list_unsupported');
  assertAccount(adapter, input.account);
  assertToken(input.accessToken);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const response = await sendVendorRequest(
    adapter,
    input.account,
    adapter.list({
      accessToken: input.accessToken,
      ...(input.account === undefined ? {} : { account: input.account }),
      ...(input.callbackUrl === undefined ? {} : { callbackUrl: input.callbackUrl }),
    }),
    fetchImpl,
  );
  if (response.status < 200 || response.status >= 300) throw new VendorWebhookError('vendor_list_failed', response.status);
  return adapter.parseListed(response.body);
}

export async function listVendorWebhooks(deps: VendorWebhookDeps, orgId: string): Promise<VendorWebhookState[]> {
  const rows = await withOrgTx(deps.pool, orgId, client => client.query<{ value_json: unknown }>(
    'SELECT value_json FROM fl_state_kv WHERE namespace=$1 ORDER BY key',
    [VENDOR_WEBHOOKS_NAMESPACE],
  ), { readOnly: true });
  return rows.rows.flatMap(row => parseState(row.value_json) ?? []);
}

export async function ensureWebhook(deps: VendorWebhookDeps, input: EnsureVendorWebhookInput): Promise<EnsureVendorWebhookResult> {
  const adapter = adapterFor(input.vendor);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  if (!SLUG_RE.test(input.flowSlug)) throw new VendorWebhookError('invalid_flow_slug');
  if (!isPublicHttpsUrl(input.targetUrl)) throw new VendorWebhookError('invalid_target_url');
  assertAccount(adapter, input.account);
  assertToken(input.accessToken);
  const events = [...new Set(input.events)].sort();
  if (
    events.length < 1 ||
    events.length > MAX_EVENTS ||
    !events.every(event => typeof event === 'string' && EVENT_RE.test(event) && !event.includes('..')) ||
    (adapter.vendor === 'shopify' && events.length !== 1)
  ) {
    throw new VendorWebhookError('invalid_events');
  }
  const persistedTargetUrl = input.persistedTargetUrl ?? input.targetUrl;
  const nowIso = (): string => new Date((deps.nowSec?.() ?? Math.floor(Date.now() / 1000)) * 1000).toISOString();
  const lease = await acquireLeaseWaiting(deps.pool, input.orgId, slotLeaseKey(input.vendor, input.flowSlug));
  if (lease === null) throw new VendorWebhookError('webhook_in_progress', 409);
  try {
    const existing = await withOrgTx(deps.pool, input.orgId, client => readState(client, input.vendor, input.flowSlug), { readOnly: true });
    const sameTarget = existing !== null
      && existing.webhookId !== null
      && existing.status !== 'cleanup_required'
      && existing.targetUrl === persistedTargetUrl
      && existing.account === input.account
      && existing.profileSlug === input.profileSlug
      && canonicalizeJson(existing.events) === canonicalizeJson(events);
    if (existing && sameTarget) return { status: 'unchanged' as const, webhook: existing };
    const created = await createVendorSide(adapter, input, events, fetchImpl);
    const stamp = nowIso();
    const carried = existing?.staleWebhooks ?? [];
    let committed: VendorWebhookState = {
      vendor: input.vendor,
      flowSlug: input.flowSlug,
      webhookId: created.webhookId,
      targetUrl: persistedTargetUrl,
      events,
      ...(input.account === undefined ? {} : { account: input.account }),
      createdAt: stamp,
      ...(input.trackLifecycle === true ? { status: 'active' as const, lastReconciledAt: stamp, lastError: null } : {}),
      ...(input.profileSlug === undefined ? {} : { profileSlug: input.profileSlug }),
      ...(input.credentialRef === undefined ? {} : { credentialRef: input.credentialRef }),
      ...(input.webhookSecretRef === undefined ? {} : { webhookSecretRef: input.webhookSecretRef }),
      ...(carried.length > 0 ? { staleWebhooks: carried } : {}),
    };
    let storedSecretRef: string | undefined;
    try {
      const secretRef = input.storeSecret ? await input.storeSecret(created) : undefined;
      storedSecretRef = secretRef;
      if (secretRef !== undefined) committed = { ...committed, secretRef };
      const finalized = committed;
      await withOrgTx(deps.pool, input.orgId, async (client) => {
        await input.commitInTx?.(client, secretRef === undefined ? {} : { secretRef });
        await upsertState(client, input.orgId, finalized);
      });
    } catch (error) {
      if (storedSecretRef !== undefined) await input.discardSecret?.(storedSecretRef).catch(() => undefined);
      const removed = await removeVendorSide(adapter, { webhookId: created.webhookId, ...(input.account === undefined ? {} : { account: input.account }) }, input.accessToken, fetchImpl).then(() => true, () => false);
      if (!removed) {
        await withOrgTx(deps.pool, input.orgId, async (client) => {
          const orphan = trackedOf({ webhookId: created.webhookId, account: input.account, profileSlug: input.profileSlug, credentialRef: input.credentialRef });
          if (existing !== null && existing.webhookId !== null) {
            await upsertState(client, input.orgId, withStale({ ...existing, lastError: 'webhook_rollback_failed' }, [...carried, orphan]));
            return;
          }
          const base: VendorWebhookState = existing ?? { vendor: input.vendor, flowSlug: input.flowSlug, webhookId: null, targetUrl: '', events, createdAt: stamp };
          await upsertState(client, input.orgId, withStale({
            ...base,
            webhookId: created.webhookId,
            targetUrl: persistedTargetUrl,
            events,
            ...(input.account === undefined ? {} : { account: input.account }),
            status: 'cleanup_required',
            lastError: 'webhook_rollback_failed',
            lastReconciledAt: stamp,
            ...(input.profileSlug === undefined ? {} : { profileSlug: input.profileSlug }),
            ...(input.credentialRef === undefined ? {} : { credentialRef: input.credentialRef }),
          }, carried));
        }).catch(() => undefined);
      }
      throw error;
    }
    if (existing?.secretRef !== undefined && existing.secretRef !== committed.secretRef) {
      await input.discardSecret?.(existing.secretRef).catch(() => undefined);
    }
    if (existing !== null && existing.webhookId !== null && existing.webhookId !== created.webhookId) {
      let removedPrevious = false;
      try {
        const previousToken = input.supersededAccessToken ? await input.supersededAccessToken(existing) : input.accessToken;
        if (previousToken !== null) {
          await removeVendorSide(adapter, existing, previousToken, fetchImpl);
          removedPrevious = true;
        }
      } catch {
        removedPrevious = false;
      }
      if (!removedPrevious) {
        const degraded = withStale({ ...committed, lastError: 'stale_webhook_cleanup_failed' }, [...(committed.staleWebhooks ?? []), trackedOf(existing)]);
        await withOrgTx(deps.pool, input.orgId, client => upsertState(client, input.orgId, degraded)).catch(() => undefined);
        committed = degraded;
      }
    }
    return {
      status: existing ? 'replaced' as const : 'created' as const,
      webhook: committed,
      ...(created.signingSecret === undefined ? {} : { signingSecret: created.signingSecret }),
    };
  } finally {
    await releaseLease(deps.pool, input.orgId, lease).catch(() => undefined);
  }
}

export async function deleteWebhook(
  deps: VendorWebhookDeps,
  input: { readonly orgId: string; readonly vendor: VendorWebhookVendor; readonly flowSlug: string; readonly accessToken: string; readonly discardSecret?: (secretRef: string) => Promise<void> },
): Promise<{ readonly deleted: boolean }> {
  const adapter = adapterFor(input.vendor);
  if (!SLUG_RE.test(input.flowSlug)) throw new VendorWebhookError('invalid_flow_slug');
  assertToken(input.accessToken);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const lease = await acquireLeaseWaiting(deps.pool, input.orgId, slotLeaseKey(input.vendor, input.flowSlug));
  if (lease === null) throw new VendorWebhookError('webhook_in_progress', 409);
  try {
    const existing = await withOrgTx(deps.pool, input.orgId, client => readState(client, input.vendor, input.flowSlug), { readOnly: true });
    if (!existing) return { deleted: false };
    await removeVendorSide(adapter, existing, input.accessToken, fetchImpl);
    for (const stale of existing.staleWebhooks ?? []) await removeVendorSide(adapter, stale, input.accessToken, fetchImpl);
    await withOrgTx(deps.pool, input.orgId, client => client.query(
      'DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2',
      [VENDOR_WEBHOOKS_NAMESPACE, stateKey(input.vendor, input.flowSlug)],
    ));
    if (existing.secretRef !== undefined) await input.discardSecret?.(existing.secretRef).catch(() => undefined);
    return { deleted: true };
  } finally {
    await releaseLease(deps.pool, input.orgId, lease).catch(() => undefined);
  }
}

export interface VendorCredential {
  readonly accessToken: string;
  readonly credentialRef?: string;
}

export interface VendorCredentialRequest {
  readonly orgId: string;
  readonly profileSlug: string;
  readonly vendor: VendorWebhookVendor;
  readonly flowSlug: string;
  readonly account?: string;
  readonly credentialRef?: string;
  readonly fromState?: boolean;
}

export type VendorCredentialResolver = (request: VendorCredentialRequest) => Promise<VendorCredential | null> | VendorCredential | null;

export interface WebhookSecretStoreRequest {
  readonly orgId: string;
  readonly vendor: VendorWebhookVendor;
  readonly flowSlug: string;
  readonly webhookSecretRef: string;
  readonly secret: string;
}

export type WebhookSecretStore = (request: WebhookSecretStoreRequest) => Promise<string | void> | string | void;

export type VendorWebhookSecretResolver = (ref: string, orgId: string) => string | null | Promise<string | null>;

export type WebhookSecretDeleter = (orgId: string, secretRef: string) => Promise<void> | void;

export interface VendorWebhookLifecycleDeps extends VendorWebhookDeps {
  readonly publicBaseUrl?: string;
  readonly credentialResolver?: VendorCredentialResolver;
  readonly storeWebhookSecret?: WebhookSecretStore;
  readonly webhookSecretResolver?: VendorWebhookSecretResolver;
  readonly deleteWebhookSecret?: WebhookSecretDeleter;
}

export interface VendorWebhookActor {
  readonly actorId: string;
  readonly actorRole: string;
}

export interface VendorWebhookStatusView {
  readonly provider: VendorWebhookVendor;
  readonly externalId: string | null;
  readonly targetUrl: string | null;
  readonly events: readonly string[];
  readonly status: VendorWebhookLifecycleStatus;
  readonly lastReconciledAt: string | null;
  readonly lastError: string | null;
}

export type VendorWebhookLifecycleOutcome =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'in_progress' }
  | { readonly kind: 'inactive'; readonly webhooks: readonly VendorWebhookStatusView[] }
  | { readonly kind: 'ok'; readonly configured: boolean; readonly webhooks: readonly VendorWebhookStatusView[] };

export type VendorWebhookCleanupOutcome =
  | { readonly kind: 'in_progress' }
  | { readonly kind: 'ok'; readonly webhooks: readonly VendorWebhookStatusView[] };

export interface VendorWebhookLifecycle {
  readonly list: (orgId: string, flowSlug: string) => Promise<VendorWebhookLifecycleOutcome>;
  readonly reconcile: (orgId: string, flowSlug: string, actor: VendorWebhookActor, options?: { readonly force?: boolean }) => Promise<VendorWebhookLifecycleOutcome>;
  readonly cleanup: (orgId: string, flowSlug: string, actor: VendorWebhookActor) => Promise<VendorWebhookCleanupOutcome>;
}

interface ProvisionConfig {
  readonly vendor: VendorWebhookVendor;
  readonly profileSlug: string;
  readonly account?: string;
  readonly events: string[];
  readonly credentialRef?: string;
  readonly webhookSecretRef?: string;
}

type ProvisionDecision =
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid'; readonly vendor: VendorWebhookVendor; readonly reason: string }
  | { readonly kind: 'ok'; readonly config: ProvisionConfig };

interface FlowSnapshot {
  readonly status: string;
  readonly versionId: string | null;
  readonly definition: JsonObject | null;
  readonly subscriptionId: string | null;
  readonly tokenHash: string | null;
  readonly secretRef: string | null;
}

const INGRESS_PATH = '/v1/ingress/webhooks/';
const PROFILE_SLUG_RE = /^[a-z][a-z0-9_-]{1,62}$/;
const FLOW_STATE_KEYS = (flowSlug: string): string[] => VENDOR_WEBHOOK_VENDORS.map(vendor => stateKey(vendor, flowSlug));
const normalizeEvents = (events: readonly string[]): string[] => [...new Set(events)].sort();
const lifecycleIngressBase = (publicBaseUrl: string | undefined): string | null => {
  if (!publicBaseUrl) return null;
  const base = publicBaseUrl.replace(/\/+$/, '');
  return isPublicHttpsUrl(`${base}${INGRESS_PATH}probe`) ? base : null;
};
const redactedTargetUrl = (base: string, tokenHash: string): string => `${base}${INGRESS_PATH}sha256-${tokenHash.slice(0, 12)}`;
const vendorGeneratesSecret = (vendor: VendorWebhookVendor): boolean => vendor === 'stripe' || vendor === 'zendesk';

function readProvisionConfig(definition: JsonObject | null): ProvisionDecision {
  const trigger = definition !== null && isObject(definition.trigger) ? definition.trigger : null;
  if (trigger === null || trigger.type !== 'webhook') return { kind: 'none' };
  const vendor = VENDOR_WEBHOOK_VENDORS.find(candidate => candidate === trigger.provider);
  if (!vendor) return { kind: 'none' };
  const settings = isObject(trigger.vendorWebhook) ? trigger.vendorWebhook : null;
  if (trigger.autoProvision !== true && (settings === null || settings.enabled === false)) return { kind: 'none' };
  const fail = (reason: string): ProvisionDecision => ({ kind: 'invalid', vendor, reason });
  const tenant = definition !== null && isObject(definition.tenant) ? definition.tenant : null;
  const profileSlug = tenant?.connectProfileSlug;
  if (typeof profileSlug !== 'string' || !PROFILE_SLUG_RE.test(profileSlug)) return fail('connect_profile_required');
  const rawEvents = settings?.events ?? trigger.eventTypes;
  if (!Array.isArray(rawEvents) || !rawEvents.every(event => typeof event === 'string')) return fail('events_required');
  const account = settings?.account;
  if (account !== undefined && typeof account !== 'string') return fail('invalid_account');
  const credentialRef = settings?.credentialRef;
  if (credentialRef !== undefined && (typeof credentialRef !== 'string' || !SECRET_REF_RE.test(credentialRef))) return fail('invalid_credential_ref');
  const webhookSecretRef = settings?.webhookSecretRef ?? trigger.webhookSecretRef;
  if (webhookSecretRef !== undefined && (typeof webhookSecretRef !== 'string' || !SECRET_REF_RE.test(webhookSecretRef))) return fail('invalid_webhook_secret_ref');
  return {
    kind: 'ok',
    config: {
      vendor,
      profileSlug,
      events: rawEvents,
      ...(account === undefined ? {} : { account }),
      ...(credentialRef === undefined ? {} : { credentialRef }),
      ...(webhookSecretRef === undefined ? {} : { webhookSecretRef }),
    },
  };
}

const toView = (state: VendorWebhookState): VendorWebhookStatusView => ({
  provider: state.vendor,
  externalId: state.webhookId,
  targetUrl: state.targetUrl === '' ? null : state.targetUrl,
  events: state.events,
  status: state.status ?? 'active',
  lastReconciledAt: state.lastReconciledAt ?? null,
  lastError: state.lastError ?? null,
});

function failureOf(error: unknown): { readonly status: VendorWebhookLifecycleStatus; readonly code: string } | null {
  if (!(error instanceof VendorWebhookError)) return null;
  const code = error.status === undefined ? error.code : `${error.code}_${error.status}`;
  if (error.code === 'secret_store_failed') return { status: 'secret_store_failed', code };
  if (error.code === 'signing_secret_missing') return { status: 'signing_secret_missing', code };
  return { status: error.code.startsWith('vendor_') ? 'vendor_error' : 'invalid_configuration', code };
}

async function loadFlowSnapshot(client: PoolClient, flowSlug: string): Promise<FlowSnapshot | null> {
  const row = await client.query<{
    status: string;
    active_version_id: string | null;
    definition_json: JsonObject | null;
    subscription_id: string | null;
    subscription_token_hash: string | null;
    webhook_secret_ref: string | null;
  }>(
    `SELECT f.status, f.active_version_id, v.definition_json, s.id AS subscription_id, s.subscription_token_hash, s.webhook_secret_ref
     FROM fl_flows f
     LEFT JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id
     LEFT JOIN fl_trigger_subscriptions s ON s.org_id=f.org_id AND s.flow_id=f.id AND s.flow_version_id=f.active_version_id AND s.trigger_kind='webhook' AND s.schedule_id IS NULL AND s.enabled=TRUE
     WHERE f.slug=$1
     ORDER BY s.created_at DESC NULLS LAST, s.id
     LIMIT 1`,
    [flowSlug],
  );
  const found = row.rows[0];
  return found
    ? {
        status: found.status,
        versionId: found.active_version_id,
        definition: found.definition_json,
        subscriptionId: found.subscription_id,
        tokenHash: found.subscription_token_hash,
        secretRef: found.webhook_secret_ref,
      }
    : null;
}

async function readFlowStates(client: PoolClient, flowSlug: string): Promise<VendorWebhookState[]> {
  const rows = await client.query<{ value_json: unknown }>(
    'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key = ANY($2::text[]) ORDER BY key',
    [VENDOR_WEBHOOKS_NAMESPACE, FLOW_STATE_KEYS(flowSlug)],
  );
  return rows.rows.flatMap(row => parseState(row.value_json) ?? []);
}

type EndpointRemoval = { readonly ok: true } | { readonly ok: false; readonly code: string };

export function createVendorWebhookLifecycle(deps: VendorWebhookLifecycleDeps): VendorWebhookLifecycle {
  const nowIso = (): string => new Date((deps.nowSec?.() ?? Math.floor(Date.now() / 1000)) * 1000).toISOString();
  const fetchImpl = (): typeof fetch => deps.fetchImpl ?? globalThis.fetch;

  const audit = (orgId: string, actor: VendorWebhookActor, action: string, flowSlug: string, vendor: VendorWebhookVendor, metadata: JsonObject): Promise<void> =>
    withOrgTx(deps.pool, orgId, client => recordAuditEvent(client, {
      orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      action,
      resourceType: 'flow',
      resourceId: flowSlug,
      summary: `${action} ${vendor} webhook for flow ${flowSlug}`,
      metadata: { provider: vendor, ...metadata },
    }));

  const patchState = async (orgId: string, state: VendorWebhookState, patch: Partial<VendorWebhookState>): Promise<VendorWebhookState> => {
    const next: VendorWebhookState = { ...state, ...patch };
    await withOrgTx(deps.pool, orgId, client => upsertState(client, orgId, next));
    return next;
  };

  const recordPending = async (
    orgId: string,
    vendor: VendorWebhookVendor,
    flowSlug: string,
    existing: VendorWebhookState | null,
    status: VendorWebhookLifecycleStatus,
    lastError: string,
    config?: ProvisionConfig,
  ): Promise<VendorWebhookState> => {
    const base: VendorWebhookState = existing ?? {
      vendor,
      flowSlug,
      webhookId: null,
      targetUrl: '',
      events: config ? normalizeEvents(config.events) : [],
      ...(config?.account === undefined ? {} : { account: config.account }),
      createdAt: nowIso(),
    };
    const keepsLiveWebhook = existing !== null && existing.webhookId !== null;
    return patchState(orgId, base, {
      status,
      lastError,
      lastReconciledAt: nowIso(),
      ...(config && !keepsLiveWebhook ? { profileSlug: config.profileSlug, ...(config.credentialRef === undefined ? {} : { credentialRef: config.credentialRef }) } : {}),
    });
  };

  const resolveCredential = async (request: VendorCredentialRequest): Promise<VendorCredential | null | 'unconfigured'> => {
    if (!deps.credentialResolver) return 'unconfigured';
    try {
      const credential = await deps.credentialResolver(request);
      return credential && typeof credential.accessToken === 'string' ? credential : null;
    } catch {
      return null;
    }
  };

  const resolveSigningSecret = async (orgId: string, ref: string): Promise<string | null> => {
    if (!deps.webhookSecretResolver) return null;
    try {
      const secret = await deps.webhookSecretResolver(ref, orgId);
      return typeof secret === 'string' && secret.length > 0 ? secret : null;
    } catch {
      return null;
    }
  };

  const discardSecret = async (orgId: string, secretRef: string | undefined): Promise<void> => {
    if (secretRef === undefined || !deps.deleteWebhookSecret) return;
    try {
      await deps.deleteWebhookSecret(orgId, secretRef);
    } catch {
      return;
    }
  };

  const removeEndpoint = async (orgId: string, vendor: VendorWebhookVendor, flowSlug: string, endpoint: VendorWebhookTrackedEndpoint): Promise<EndpointRemoval> => {
    const credential = await resolveCredential({
      orgId,
      profileSlug: endpoint.profileSlug ?? '',
      vendor,
      flowSlug,
      ...(endpoint.account === undefined ? {} : { account: endpoint.account }),
      ...(endpoint.credentialRef === undefined ? {} : { credentialRef: endpoint.credentialRef, fromState: true }),
    });
    if (credential === 'unconfigured') return { ok: false, code: 'credential_resolver_unconfigured' };
    if (credential === null) return { ok: false, code: 'credential_unavailable' };
    try {
      await removeVendorSide(adapterFor(vendor), endpoint, credential.accessToken, fetchImpl());
      return { ok: true };
    } catch (error) {
      const failure = failureOf(error);
      if (failure === null) throw error;
      return { ok: false, code: failure.code };
    }
  };

  const deleteStateRow = (orgId: string, state: VendorWebhookState): Promise<unknown> =>
    withOrgTx(deps.pool, orgId, client => client.query('DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2', [VENDOR_WEBHOOKS_NAMESPACE, stateKey(state.vendor, state.flowSlug)]));

  const cleanupState = async (orgId: string, state: VendorWebhookState, actor: VendorWebhookActor, guard: () => Promise<void>): Promise<VendorWebhookState | null> => {
    const entries: VendorWebhookTrackedEndpoint[] = [...(state.staleWebhooks ?? []), ...(state.webhookId === null ? [] : [trackedOf(state)])];
    if (entries.length === 0) {
      await deleteStateRow(orgId, state);
      await discardSecret(orgId, state.secretRef);
      return null;
    }
    const remaining: VendorWebhookTrackedEndpoint[] = [];
    let lastError: string | null = null;
    for (const entry of entries) {
      await guard();
      const removal = await removeEndpoint(orgId, state.vendor, state.flowSlug, entry);
      if (!removal.ok) {
        remaining.push(entry);
        lastError = removal.code;
      }
    }
    const mainRemoved = state.webhookId !== null && !remaining.some(entry => entry.webhookId === state.webhookId);
    if (mainRemoved) {
      await audit(orgId, actor, 'vendor_webhook.removed', state.flowSlug, state.vendor, { external_id: state.webhookId });
    }
    if (remaining.length === 0) {
      await deleteStateRow(orgId, state);
      await discardSecret(orgId, state.secretRef);
      return null;
    }
    const mainRemains = state.webhookId !== null && !mainRemoved;
    const staleRemaining = remaining.filter(entry => entry.webhookId !== state.webhookId);
    const { secretRef: sealedRef, ...stateWithoutSecret } = state;
    const next = withStale({ ...(mainRemoved ? stateWithoutSecret : state), webhookId: mainRemains ? state.webhookId : null, status: 'cleanup_pending', lastError, lastReconciledAt: nowIso() }, staleRemaining);
    await withOrgTx(deps.pool, orgId, client => upsertState(client, orgId, next));
    if (mainRemoved) await discardSecret(orgId, sealedRef);
    return next;
  };

  const cleanupAll = async (orgId: string, flowSlug: string, actor: VendorWebhookActor, keep: VendorWebhookVendor | null, guard: () => Promise<void>): Promise<VendorWebhookState[]> => {
    const states = await withOrgTx(deps.pool, orgId, client => readFlowStates(client, flowSlug), { readOnly: true });
    const remaining: VendorWebhookState[] = [];
    for (const state of states) {
      if (state.vendor === keep) {
        remaining.push(state);
        continue;
      }
      const left = await cleanupState(orgId, state, actor, guard);
      if (left !== null) remaining.push(left);
    }
    return remaining;
  };

  const drainStale = async (orgId: string, flowSlug: string, existing: VendorWebhookState | null, guard: () => Promise<void>): Promise<VendorWebhookState | null> => {
    if (existing === null) return null;
    const orphaned = existing.status === 'cleanup_required' && existing.webhookId !== null;
    const entries: VendorWebhookTrackedEndpoint[] = [...(existing.staleWebhooks ?? []), ...(orphaned ? [trackedOf(existing)] : [])];
    if (entries.length === 0) return existing;
    const remaining: VendorWebhookTrackedEndpoint[] = [];
    for (const entry of entries) {
      await guard();
      const removal = await removeEndpoint(orgId, existing.vendor, flowSlug, entry);
      if (!removal.ok) remaining.push(entry);
    }
    const settled = remaining.length === 0;
    const next = withStale({
      ...existing,
      ...(orphaned ? { webhookId: null, status: 'cleanup_pending' as const } : {}),
      lastError: settled ? (existing.lastError === 'stale_webhook_cleanup_failed' || existing.lastError === 'webhook_rollback_failed' ? null : existing.lastError ?? null) : 'stale_webhook_cleanup_failed',
      lastReconciledAt: nowIso(),
    }, remaining);
    await withOrgTx(deps.pool, orgId, client => upsertState(client, orgId, next));
    return next;
  };

  const provision = async (
    orgId: string,
    flowSlug: string,
    flow: FlowSnapshot,
    config: ProvisionConfig,
    existing0: VendorWebhookState | null,
    actor: VendorWebhookActor,
    force: boolean,
    guard: () => Promise<void>,
  ): Promise<VendorWebhookState> => {
    const { vendor } = config;
    let existing = existing0;
    const pending = (status: VendorWebhookLifecycleStatus, lastError: string): Promise<VendorWebhookState> =>
      recordPending(orgId, vendor, flowSlug, existing, status, lastError, config);
    const base = lifecycleIngressBase(deps.publicBaseUrl);
    if (base === null) return pending('public_url_unconfigured', 'public_url_unconfigured');
    if (!deps.credentialResolver) return pending('credential_resolver_unconfigured', 'credential_resolver_unconfigured');
    const webhookSecretRef = config.webhookSecretRef;
    if (webhookSecretRef === undefined) return pending('webhook_secret_ref_required', 'webhook_secret_ref_required');
    const vendorGenerated = vendorGeneratesSecret(vendor);
    if (vendorGenerated && !deps.storeWebhookSecret) return pending('secret_store_unconfigured', 'secret_store_unconfigured');
    if (flow.subscriptionId === null) return pending('invalid_configuration', 'webhook_subscription_missing');
    let signingSecret: string | undefined;
    if (!vendorGenerated) {
      const resolved = await resolveSigningSecret(orgId, webhookSecretRef);
      if (resolved === null) return pending('signing_secret_missing', 'signing_secret_missing');
      signingSecret = resolved;
    }
    existing = await drainStale(orgId, flowSlug, existing, guard);
    const events = normalizeEvents(config.events);
    const credential = await resolveCredential({
      orgId,
      profileSlug: config.profileSlug,
      vendor,
      flowSlug,
      ...(config.account === undefined ? {} : { account: config.account }),
      ...(config.credentialRef === undefined ? {} : { credentialRef: config.credentialRef }),
    });
    const resolved = credential === 'unconfigured' || credential === null ? null : credential;
    const effectiveCredentialRef = resolved?.credentialRef ?? config.credentialRef;
    const sameExceptCredential = !force
      && existing !== null
      && existing.status === 'active'
      && existing.webhookId !== null
      && flow.tokenHash !== null
      && (existing.webhookSecretRef ?? flow.secretRef) === webhookSecretRef
      && flow.secretRef === (existing.secretRef ?? webhookSecretRef)
      && existing.targetUrl === redactedTargetUrl(base, flow.tokenHash)
      && existing.account === config.account
      && existing.profileSlug === config.profileSlug
      && canonicalizeJson(existing.events) === canonicalizeJson(events);
    const credentialInSync = existing !== null
      && (resolved === null
        ? existing.credentialRef === config.credentialRef
        : existing.credentialRef === effectiveCredentialRef || (existing.credentialRef === undefined && effectiveCredentialRef !== undefined));
    if (sameExceptCredential && credentialInSync && existing !== null) {
      return patchState(orgId, existing, {
        lastReconciledAt: nowIso(),
        ...(existing.credentialRef === undefined && effectiveCredentialRef !== undefined ? { credentialRef: effectiveCredentialRef } : {}),
        ...(existing.staleWebhooks === undefined ? { lastError: null } : {}),
      });
    }
    if (resolved === null) return pending('credential_unavailable', 'credential_unavailable');
    const token = `flw_${randomBytes(24).toString('base64url')}`;
    const tokenHash = sha256Hex(token);
    const subscriptionId = flow.subscriptionId;
    await guard();
    let created: EnsureVendorWebhookResult;
    try {
      created = await ensureWebhook(deps, {
        orgId,
        vendor,
        flowSlug,
        targetUrl: `${base}${INGRESS_PATH}${token}`,
        persistedTargetUrl: redactedTargetUrl(base, tokenHash),
        events,
        accessToken: resolved.accessToken,
        profileSlug: config.profileSlug,
        webhookSecretRef,
        trackLifecycle: true,
        discardSecret: async (secretRef: string): Promise<void> => discardSecret(orgId, secretRef),
        ...(config.account === undefined ? {} : { account: config.account }),
        ...(effectiveCredentialRef === undefined ? {} : { credentialRef: effectiveCredentialRef }),
        ...(signingSecret === undefined ? {} : { signingSecret }),
        ...(vendorGenerated
          ? {
              storeSecret: async (made: VendorWebhookCreatedContext): Promise<string | undefined> => {
                if (made.signingSecret === undefined) throw new VendorWebhookError('signing_secret_missing');
                try {
                  const ref = await deps.storeWebhookSecret?.({ orgId, vendor, flowSlug, webhookSecretRef, secret: made.signingSecret });
                  return typeof ref === 'string' && ref.length > 0 ? ref : undefined;
                } catch {
                  throw new VendorWebhookError('secret_store_failed');
                }
              },
            }
          : {}),
        commitInTx: async (client, context) => {
          const updated = await client.query<{ id: string }>(
            `UPDATE fl_trigger_subscriptions s SET subscription_token_hash=$2,webhook_secret_ref=$3,updated_at=now()
             FROM fl_flows f
             WHERE s.id=$1 AND s.org_id=f.org_id AND s.flow_id=f.id AND f.status='active' AND s.flow_version_id=f.active_version_id AND s.enabled=TRUE
             RETURNING s.id`,
            [subscriptionId, tokenHash, context.secretRef ?? webhookSecretRef],
          );
          if (!updated.rows[0]) throw new VendorWebhookError('flow_not_active');
          await recordAuditEvent(client, {
            orgId,
            actorId: actor.actorId,
            actorRole: actor.actorRole,
            action: 'webhook.token_minted',
            resourceType: 'flow',
            resourceId: flowSlug,
            summary: 'Minted webhook trigger token for vendor webhook provisioning',
            metadata: { subscription_id: subscriptionId, has_secret_ref: true, provider: vendor },
          });
        },
        supersededAccessToken: async (previous) => {
          const previousCredential = await resolveCredential({
            orgId,
            profileSlug: previous.profileSlug ?? config.profileSlug,
            vendor,
            flowSlug,
            ...(previous.account === undefined ? {} : { account: previous.account }),
            ...(previous.credentialRef === undefined ? {} : { credentialRef: previous.credentialRef, fromState: true }),
          });
          return previousCredential === 'unconfigured' || previousCredential === null ? null : previousCredential.accessToken;
        },
      });
    } catch (error) {
      const failure = failureOf(error);
      if (failure === null) throw error;
      const current = await withOrgTx(deps.pool, orgId, client => readFlowStates(client, flowSlug), { readOnly: true });
      const currentState = current.find(state => state.vendor === vendor) ?? null;
      if (currentState !== null && currentState.status === 'cleanup_required') return patchState(orgId, currentState, { lastReconciledAt: nowIso() });
      return recordPending(orgId, vendor, flowSlug, currentState, failure.status, failure.code, config);
    }
    await audit(orgId, actor, 'vendor_webhook.reconciled', flowSlug, vendor, { external_id: created.webhook.webhookId, result: created.status, events });
    return created.webhook;
  };

  const peek = (orgId: string, flowSlug: string) => withOrgTx(deps.pool, orgId, async (client) => {
    const flow = await loadFlowSnapshot(client, flowSlug);
    return flow === null ? null : { flow, states: await readFlowStates(client, flowSlug) };
  }, { readOnly: true });

  const withFlowLease = async <T>(orgId: string, flowSlug: string, inProgress: T, fn: (guard: () => Promise<void>) => Promise<T>): Promise<T> => {
    const lease = await acquireLease(deps.pool, orgId, flowLeaseKey(flowSlug));
    if (lease === null) return inProgress;
    const guard = async (): Promise<void> => {
      if (!(await renewLease(deps.pool, orgId, lease))) throw new LeaseLostError();
    };
    try {
      return await fn(guard);
    } catch (error) {
      if (error instanceof LeaseLostError) return inProgress;
      throw error;
    } finally {
      await releaseLease(deps.pool, orgId, lease).catch(() => undefined);
    }
  };

  const list: VendorWebhookLifecycle['list'] = async (orgId, flowSlug) => {
    const loaded = await peek(orgId, flowSlug);
    if (loaded === null) return { kind: 'not_found' };
    return { kind: 'ok', configured: readProvisionConfig(loaded.flow.definition).kind !== 'none', webhooks: loaded.states.map(toView) };
  };

  const reconcilePass = async (
    orgId: string,
    flowSlug: string,
    flow: FlowSnapshot,
    actor: VendorWebhookActor,
    force: boolean,
    guard: () => Promise<void>,
  ): Promise<VendorWebhookLifecycleOutcome> => {
    const decision = flow.status === 'active' ? readProvisionConfig(flow.definition) : ({ kind: 'none' } as const);
    const keep = decision.kind === 'none' ? null : decision.kind === 'ok' ? decision.config.vendor : decision.vendor;
    const remaining = await cleanupAll(orgId, flowSlug, actor, keep, guard);
    if (flow.status !== 'active') return { kind: 'inactive', webhooks: remaining.map(toView) };
    if (decision.kind === 'none') return { kind: 'ok', configured: false, webhooks: remaining.map(toView) };
    const existing = remaining.find(state => state.vendor === keep) ?? null;
    const state = decision.kind === 'invalid'
      ? await recordPending(orgId, decision.vendor, flowSlug, existing, 'invalid_configuration', decision.reason)
      : await provision(orgId, flowSlug, flow, decision.config, existing, actor, force, guard);
    return { kind: 'ok', configured: true, webhooks: [...remaining.filter(other => other.vendor !== state.vendor), state].map(toView) };
  };

  const reconcile: VendorWebhookLifecycle['reconcile'] = async (orgId, flowSlug, actor, options = {}) => {
    if (!SLUG_RE.test(flowSlug)) return { kind: 'not_found' };
    const quick = await peek(orgId, flowSlug);
    if (quick === null) return { kind: 'not_found' };
    if (quick.states.length === 0) {
      if (quick.flow.status !== 'active') return { kind: 'inactive', webhooks: [] };
      if (readProvisionConfig(quick.flow.definition).kind === 'none') return { kind: 'ok', configured: false, webhooks: [] };
    }
    let latest: VendorWebhookLifecycleOutcome = { kind: 'in_progress' };
    for (let attempt = 0; attempt < MAX_RECONCILE_ATTEMPTS; attempt += 1) {
      const run = await withFlowLease<{ readonly outcome: VendorWebhookLifecycleOutcome; readonly versionId: string | null; readonly status: string } | null>(orgId, flowSlug, null, async (guard) => {
        let last: { readonly outcome: VendorWebhookLifecycleOutcome; readonly versionId: string | null; readonly status: string } | null = null;
        for (let pass = 0; pass < MAX_RECONCILE_PASSES; pass += 1) {
          const flow = await withOrgTx(deps.pool, orgId, client => loadFlowSnapshot(client, flowSlug), { readOnly: true });
          if (flow === null) return { outcome: { kind: 'not_found' }, versionId: null, status: '' };
          last = { outcome: await reconcilePass(orgId, flowSlug, flow, actor, options.force === true && pass === 0, guard), versionId: flow.versionId, status: flow.status };
          const after = await withOrgTx(deps.pool, orgId, client => loadFlowSnapshot(client, flowSlug), { readOnly: true });
          if (after === null || (after.versionId === flow.versionId && after.status === flow.status)) break;
        }
        return last;
      });
      if (run === null) return latest;
      latest = run.outcome;
      const after = await peek(orgId, flowSlug);
      if (after === null || (after.flow.versionId === run.versionId && after.flow.status === run.status)) return latest;
    }
    return latest;
  };

  const cleanup: VendorWebhookLifecycle['cleanup'] = async (orgId, flowSlug, actor) => {
    if (!SLUG_RE.test(flowSlug)) return { kind: 'ok', webhooks: [] };
    return withFlowLease<VendorWebhookCleanupOutcome>(orgId, flowSlug, { kind: 'in_progress' }, async (guard) => {
      const remaining = await cleanupAll(orgId, flowSlug, actor, null, guard);
      return { kind: 'ok', webhooks: remaining.map(toView) };
    });
  };

  return { list, reconcile, cleanup };
}

export function registerWave4VendorWebhookRoutes(ctx: Wave4Context, lifecycle: VendorWebhookLifecycle): void {
  const { app } = ctx;
  const respond = (c: Wave4RouteContext, outcome: VendorWebhookLifecycleOutcome) => {
    if (outcome.kind === 'not_found') return c.json({ ok: false, error: 'not_found' }, 404);
    if (outcome.kind === 'in_progress') return c.json({ ok: false, error: 'reconcile_in_progress' }, 409);
    if (outcome.kind === 'inactive') return c.json({ ok: false, error: 'flow_not_active', webhooks: outcome.webhooks }, 409);
    return c.json({ ok: true, flowSlug: c.req.param('slug'), configured: outcome.configured, webhooks: outcome.webhooks });
  };
  app.get('/v1/flows/:slug/vendor-webhooks', async (c) => {
    const identity = c.get('identity');
    if (!canRead(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const throttled = ctx.rateLimit('read', identity.orgId);
    if (throttled) return throttled;
    return respond(c, await lifecycle.list(identity.orgId, c.req.param('slug')));
  });
  app.post('/v1/flows/:slug/vendor-webhooks/reconcile', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const throttled = ctx.rateLimit('trigger', identity.orgId);
    if (throttled) return throttled;
    const body = await readJsonObject(c.req.raw);
    if (body === null || (body.force !== undefined && typeof body.force !== 'boolean')) return c.json({ ok: false, error: 'invalid_request' }, 400);
    const actor = { actorId: identity.actorId, actorRole: identity.orgRole ?? 'unknown' };
    return respond(c, await lifecycle.reconcile(identity.orgId, c.req.param('slug'), actor, { force: body.force === true }));
  });
}
