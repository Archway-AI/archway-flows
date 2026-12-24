import type { Pool, PoolClient } from 'pg';
import { withOrgTx } from '@archwayai/flows-db';
import { canonicalizeJson, isPublicHttpsUrl, scanRawSecrets } from '@archwayai/flows-config';
import { SLUG_RE, VENDOR_WEBHOOKS_NAMESPACE, isObject, type JsonObject } from './wave4-context.js';

export const VENDOR_WEBHOOK_VENDORS = ['stripe', 'github', 'linear', 'zendesk'] as const;
export type VendorWebhookVendor = (typeof VENDOR_WEBHOOK_VENDORS)[number];

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_VENDOR_RESPONSE_BYTES = 64 * 1024;
const MAX_EVENTS = 50;
const EVENT_RE = /^[A-Za-z*][A-Za-z0-9_.:*-]{0,127}$/;
const WEBHOOK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TOKEN_RE = /^[\x21-\x7e]{8,4096}$/;

export interface VendorHttpRequest {
  readonly method: 'POST' | 'DELETE';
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

export interface VendorWebhookAdapter {
  readonly vendor: VendorWebhookVendor;
  readonly accountPattern: RegExp | null;
  readonly allowedHost: (account: string | undefined) => string;
  readonly create: (target: VendorWebhookTarget) => VendorHttpRequest;
  readonly parseCreated: (body: unknown) => { readonly webhookId: string; readonly signingSecret?: string } | null;
  readonly remove: (webhookId: string, target: Pick<VendorWebhookTarget, 'account' | 'accessToken'>) => VendorHttpRequest;
  readonly removed: (status: number, body: unknown) => boolean;
}

const jsonHeaders = (authorization: string): Record<string, string> => ({
  authorization,
  accept: 'application/json',
  'content-type': 'application/json',
  'user-agent': 'archway-flows-webhook-provisioner',
});

const idOf = (value: unknown): string | null => {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof id === 'string' && WEBHOOK_ID_RE.test(id) ? id : null;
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
      return webhookId === null ? null : { webhookId };
    },
    remove: (webhookId, target) => ({
      method: 'DELETE',
      url: `https://${target.account}.zendesk.com/api/v2/webhooks/${encodeURIComponent(webhookId)}`,
      headers: jsonHeaders(`Bearer ${target.accessToken}`),
    }),
    removed: status => (status >= 200 && status < 300) || status === 404,
  },
};

export class VendorWebhookError extends Error {
  constructor(public readonly code: string, public readonly status?: number) {
    super(code);
    this.name = 'VendorWebhookError';
  }
}

export interface VendorWebhookState {
  readonly vendor: VendorWebhookVendor;
  readonly flowSlug: string;
  readonly webhookId: string;
  readonly targetUrl: string;
  readonly events: readonly string[];
  readonly account?: string;
  readonly createdAt: string;
}

export interface VendorWebhookDeps {
  readonly pool: Pool;
  readonly fetchImpl?: typeof fetch;
  readonly nowSec?: () => number;
}

export interface EnsureVendorWebhookInput extends VendorWebhookTarget {
  readonly orgId: string;
  readonly vendor: VendorWebhookVendor;
  readonly flowSlug: string;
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

async function lockWebhookSlot(client: PoolClient, orgId: string, vendor: VendorWebhookVendor, flowSlug: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`vendor-webhook:${orgId}:${stateKey(vendor, flowSlug)}`]);
}

function parseState(value: unknown): VendorWebhookState | null {
  if (!isObject(value) || typeof value.webhookId !== 'string' || typeof value.targetUrl !== 'string' || typeof value.flowSlug !== 'string') return null;
  const vendor = VENDOR_WEBHOOK_VENDORS.find(candidate => candidate === value.vendor);
  if (!vendor || !Array.isArray(value.events) || !value.events.every(event => typeof event === 'string')) return null;
  return {
    vendor,
    flowSlug: value.flowSlug,
    webhookId: value.webhookId,
    targetUrl: value.targetUrl,
    events: value.events as string[],
    ...(typeof value.account === 'string' ? { account: value.account } : {}),
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : new Date(0).toISOString(),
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

async function removeVendorSide(adapter: VendorWebhookAdapter, state: VendorWebhookState, accessToken: string, fetchImpl: typeof fetch): Promise<void> {
  const target = { accessToken, ...(state.account === undefined ? {} : { account: state.account }) };
  const response = await sendVendorRequest(adapter, state.account, adapter.remove(state.webhookId, target), fetchImpl);
  if (!adapter.removed(response.status, response.body)) throw new VendorWebhookError('vendor_delete_failed', response.status);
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
  if (events.length < 1 || events.length > MAX_EVENTS || !events.every(event => typeof event === 'string' && EVENT_RE.test(event))) {
    throw new VendorWebhookError('invalid_events');
  }
  let orphan: VendorWebhookState | null = null;
  try {
    return await withOrgTx(deps.pool, input.orgId, async (client) => {
      await lockWebhookSlot(client, input.orgId, input.vendor, input.flowSlug);
      const existing = await readState(client, input.vendor, input.flowSlug);
      const sameTarget = existing !== null
        && existing.targetUrl === input.targetUrl
        && existing.account === input.account
        && canonicalizeJson(existing.events) === canonicalizeJson(events);
      if (existing && sameTarget) return { status: 'unchanged' as const, webhook: existing };
      if (existing) await removeVendorSide(adapter, existing, input.accessToken, fetchImpl);
      const created = await sendVendorRequest(adapter, input.account, adapter.create({ ...input, events }), fetchImpl);
      if (created.status < 200 || created.status >= 300) throw new VendorWebhookError('vendor_create_failed', created.status);
      const parsed = adapter.parseCreated(created.body);
      if (!parsed) throw new VendorWebhookError('vendor_create_invalid_response', created.status);
      const state: VendorWebhookState = {
        vendor: input.vendor,
        flowSlug: input.flowSlug,
        webhookId: parsed.webhookId,
        targetUrl: input.targetUrl,
        events,
        ...(input.account === undefined ? {} : { account: input.account }),
        createdAt: new Date((deps.nowSec?.() ?? Math.floor(Date.now() / 1000)) * 1000).toISOString(),
      };
      orphan = state;
      const stored: JsonObject = { ...state };
      if (scanRawSecrets(stored).length > 0) throw new VendorWebhookError('vendor_state_rejected');
      await client.query(
        `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,$2,$3,$4,NULL)
         ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()`,
        [input.orgId, VENDOR_WEBHOOKS_NAMESPACE, stateKey(input.vendor, input.flowSlug), JSON.stringify(stored)],
      );
      return {
        status: existing ? 'replaced' as const : 'created' as const,
        webhook: state,
        ...(parsed.signingSecret === undefined ? {} : { signingSecret: parsed.signingSecret }),
      };
    });
  } catch (error) {
    if (orphan !== null) await removeVendorSide(adapter, orphan, input.accessToken, fetchImpl).catch(() => undefined);
    throw error;
  }
}

export async function deleteWebhook(
  deps: VendorWebhookDeps,
  input: { readonly orgId: string; readonly vendor: VendorWebhookVendor; readonly flowSlug: string; readonly accessToken: string },
): Promise<{ readonly deleted: boolean }> {
  const adapter = adapterFor(input.vendor);
  if (!SLUG_RE.test(input.flowSlug)) throw new VendorWebhookError('invalid_flow_slug');
  assertToken(input.accessToken);
  return withOrgTx(deps.pool, input.orgId, async (client) => {
    await lockWebhookSlot(client, input.orgId, input.vendor, input.flowSlug);
    const existing = await readState(client, input.vendor, input.flowSlug);
    if (!existing) return { deleted: false };
    await removeVendorSide(adapter, existing, input.accessToken, deps.fetchImpl ?? globalThis.fetch);
    await client.query(
      "DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND value_json->>'webhookId'=$3",
      [VENDOR_WEBHOOKS_NAMESPACE, stateKey(input.vendor, input.flowSlug), existing.webhookId],
    );
    return { deleted: true };
  });
}
