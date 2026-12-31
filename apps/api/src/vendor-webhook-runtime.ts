import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { Pool } from 'pg';
import { withOrgTx } from '@archwayai/flows-db';
import { decryptCallbackSecret, encryptCallbackSecret, type CallbackKeyring } from './agent-callbacks.js';
import { CONNECT_BINDINGS_NAMESPACE, VENDOR_WEBHOOK_SECRETS_NAMESPACE, isObject } from './wave4-context.js';
import {
  VendorWebhookError,
  type VendorCredentialResolver,
  type VendorWebhookSecretResolver,
  type VendorWebhookVendor,
  type WebhookSecretDeleter,
  type WebhookSecretStore,
} from './wave4-vendor-webhooks.js';

export const VENDOR_CREDENTIAL_ENV_RE = /^ARCHWAY_FLOWS_VENDOR_[A-Z0-9_]{1,64}$/;
export const VENDOR_WEBHOOK_SECRET_REF_PREFIX = 'enc_kv:';

const SECRET_KEY_RE = /^whs_[A-Za-z0-9_-]{16,64}$/;
const CONNECT_REF_RE = /^connect:([a-z][a-z0-9_-]{1,62})\/(.{1,160})$/;
const CONNECT_SECRETS_ENV = 'ARCHWAY_FLOWS_CONNECT_SECRETS_JSON';
const CONNECT_URL_ENV = 'ARCHWAY_CONNECT_URL';
const CONNECT_TOKEN_ENV = 'ARCHWAY_CONNECT_TOKEN';
const BROKER_TIMEOUT_MS = 5_000;
const MAX_ALLOWED_HOSTS = 32;
const RESOLVED_TOKEN_RE = /^[\x21-\x7e]{1,4096}$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SHOPIFY_ACCOUNT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const ZENDESK_ACCOUNT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const FORBIDDEN_BROKER_HOSTS = new Set(['metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data']);
const LOOPBACK_BROKER_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', 'host.docker.internal']);
const sealAad = (key: string): string => `vendor-webhook:${key}`;

export interface VendorWebhookRuntimeOptions {
  readonly pool: Pool;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly callbackEncryptionKeyring?: CallbackKeyring;
  readonly fallbackWebhookSecretResolver?: VendorWebhookSecretResolver;
  readonly fetchImpl?: typeof fetch;
  readonly allowLoopbackConnectBroker?: boolean;
}

export interface VendorWebhookRuntime {
  readonly credentialResolver: VendorCredentialResolver;
  readonly storeWebhookSecret: WebhookSecretStore;
  readonly deleteWebhookSecret: WebhookSecretDeleter;
  readonly webhookSecretResolver: VendorWebhookSecretResolver;
  readonly secretStoreConfigured: boolean;
}

function vendorTargetHost(vendor: VendorWebhookVendor, account: string | undefined): string | null {
  switch (vendor) {
    case 'stripe':
      return 'api.stripe.com';
    case 'github':
      return 'api.github.com';
    case 'linear':
      return 'api.linear.app';
    case 'zendesk': {
      const normalized = account?.trim().toLowerCase();
      return normalized !== undefined && ZENDESK_ACCOUNT_RE.test(normalized) ? `${normalized}.zendesk.com` : null;
    }
    case 'shopify': {
      const normalized = account?.trim().toLowerCase();
      return normalized !== undefined && SHOPIFY_ACCOUNT_RE.test(normalized) ? normalized : null;
    }
  }
}

function isValidAllowedHostPattern(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > 253) return false;
  const wildcard = pattern.startsWith('*.');
  const host = wildcard ? pattern.slice(2) : pattern;
  if (host.includes('*') || isIP(host) !== 0) return false;
  const labels = host.split('.');
  if (wildcard && labels.length < 2) return false;
  if (!wildcard && host !== 'localhost' && labels.length < 2) return false;
  return labels.every(label => HOST_LABEL_RE.test(label));
}

function hostMatchesAllowedHosts(targetHost: string, rawAllowedHosts: unknown): boolean {
  if (!Array.isArray(rawAllowedHosts) || rawAllowedHosts.length === 0 || rawAllowedHosts.length > MAX_ALLOWED_HOSTS) {
    return false;
  }
  const normalizedPatterns: string[] = [];
  for (const entry of rawAllowedHosts) {
    if (typeof entry !== 'string') return false;
    const normalized = entry.trim().replace(/\.+$/, '').toLowerCase();
    if (!isValidAllowedHostPattern(normalized)) return false;
    normalizedPatterns.push(normalized);
  }
  const target = targetHost.trim().replace(/\.+$/, '').toLowerCase();
  if (!target) return false;
  return normalizedPatterns.some((pattern) => {
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1);
      return target.endsWith(suffix) && target.length > suffix.length;
    }
    return target === pattern;
  });
}

function parseConnectBrokerEndpoint(rawUrl: string | undefined, allowLoopbackConnectBroker = false): string | null {
  if (rawUrl === undefined) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  const bareHost = parsed.hostname.toLowerCase().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  if (!bareHost || FORBIDDEN_BROKER_HOSTS.has(bareHost)) {
    return null;
  }
  const isLoopbackOrInternalService =
    isIP(bareHost) !== 0
      ? bareHost === '127.0.0.1' || bareHost === '::1'
      : LOOPBACK_BROKER_HOSTS.has(bareHost) || (!bareHost.includes('.') && HOST_LABEL_RE.test(bareHost));
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && allowLoopbackConnectBroker && isLoopbackOrInternalService)) {
    return null;
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  const brokerPath = path.endsWith('/api/mcp')
    ? `${path.slice(0, -'/api/mcp'.length)}/api/credentials/resolve`
    : path === ''
      ? '/api/credentials/resolve'
      : `${path}/api/credentials/resolve`;
  parsed.pathname = brokerPath;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

function parseConnectSecrets(raw: string | undefined): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const parsed = new Map<string, ReadonlyMap<string, string>>();
  if (raw === undefined || raw.trim() === '') return parsed;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return parsed;
  }
  if (!isObject(value)) return parsed;
  for (const [orgId, refs] of Object.entries(value)) {
    if (!isObject(refs)) continue;
    const entries = new Map<string, string>();
    for (const [ref, secret] of Object.entries(refs)) {
      if (typeof secret === 'string' && secret.length > 0 && CONNECT_REF_RE.test(ref)) entries.set(ref, secret);
    }
    parsed.set(orgId, entries);
  }
  return parsed;
}

export function createVendorWebhookRuntime(options: VendorWebhookRuntimeOptions): VendorWebhookRuntime {
  const { pool, env, callbackEncryptionKeyring: keyring } = options;
  const connectSecrets = parseConnectSecrets(env[CONNECT_SECRETS_ENV]);
  const brokerResolveUrl = parseConnectBrokerEndpoint(env[CONNECT_URL_ENV], options.allowLoopbackConnectBroker === true);
  const brokerToken = env[CONNECT_TOKEN_ENV]?.trim() || null;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const resolveFromConnectBroker = async (
    request: Parameters<VendorCredentialResolver>[0],
    ref: string,
    credentialKey: string,
  ): Promise<string | null> => {
    const targetHost = vendorTargetHost(request.vendor, request.account);
    if (brokerResolveUrl === null || brokerToken === null || targetHost === null) return null;
    try {
      const response = await fetchImpl(brokerResolveUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${brokerToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'x-archway-org-id': request.orgId,
          'x-archway-connect-profile': request.profileSlug,
        },
        body: JSON.stringify({
          orgId: request.orgId,
          profileSlug: request.profileSlug,
          credentialKey,
          credentialRef: ref,
          vendor: request.vendor,
          targetHost,
          ...(request.account === undefined ? {} : { account: request.account }),
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(BROKER_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      const body: unknown = await response.json().catch(() => null);
      if (!isObject(body)) return null;
      if (body.allowedHosts !== undefined && !hostMatchesAllowedHosts(targetHost, body.allowedHosts)) {
        return null;
      }
      if (
        body.expiresAt !== undefined &&
        (typeof body.expiresAt !== 'number' || !Number.isFinite(body.expiresAt) || body.expiresAt <= Math.floor(Date.now() / 1000))
      ) {
        return null;
      }
      const candidate = typeof body.value === 'string'
        ? body.value
        : typeof body.accessToken === 'string'
          ? body.accessToken
          : typeof body.token === 'string'
            ? body.token
            : typeof body.secret === 'string'
              ? body.secret
              : null;
      return candidate !== null && RESOLVED_TOKEN_RE.test(candidate) ? candidate : null;
    } catch {
      return null;
    }
  };

  const credentialResolver: VendorCredentialResolver = async (request) => {
    const row = await withOrgTx(
      pool,
      request.orgId,
      client => client.query<{ value_json: unknown }>('SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2', [CONNECT_BINDINGS_NAMESPACE, request.profileSlug]),
      { readOnly: true },
    );
    const binding = row.rows[0]?.value_json;
    if (!isObject(binding) || binding.enabled === false) return null;
    const bindingRef = typeof binding.credentialRef === 'string' ? binding.credentialRef : undefined;
    const ref = request.credentialRef ?? bindingRef;
    if (ref === undefined) return null;
    if (ref.startsWith('env:')) {
      const name = ref.slice(4);
      if (!VENDOR_CREDENTIAL_ENV_RE.test(name) || (ref !== bindingRef && request.fromState !== true)) return null;
      const value = env[name];
      return typeof value === 'string' && value.length > 0 ? { accessToken: value, credentialRef: ref } : null;
    }
    const connect = CONNECT_REF_RE.exec(ref);
    if (connect === null || connect[1] !== request.profileSlug) return null;
    const staticSecret = connectSecrets.get(request.orgId)?.get(ref);
    if (staticSecret !== undefined) return { accessToken: staticSecret, credentialRef: ref };
    const brokerSecret = await resolveFromConnectBroker(request, ref, connect[2]!);
    return brokerSecret === null ? null : { accessToken: brokerSecret, credentialRef: ref };
  };

  const storeWebhookSecret: WebhookSecretStore = async (request) => {
    if (keyring === undefined) throw new VendorWebhookError('secret_store_unconfigured');
    const key = `whs_${randomBytes(18).toString('base64url')}`;
    const sealed = encryptCallbackSecret(request.secret, keyring, request.orgId, sealAad(key));
    await withOrgTx(pool, request.orgId, client => client.query(
      `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,$2,$3,$4,NULL)`,
      [request.orgId, VENDOR_WEBHOOK_SECRETS_NAMESPACE, key, JSON.stringify({ v: 1, vendor: request.vendor, flowSlug: request.flowSlug, ...sealed })],
    ));
    return `${VENDOR_WEBHOOK_SECRET_REF_PREFIX}${key}`;
  };

  const deleteWebhookSecret: WebhookSecretDeleter = async (orgId, secretRef) => {
    if (!secretRef.startsWith(VENDOR_WEBHOOK_SECRET_REF_PREFIX)) return;
    const key = secretRef.slice(VENDOR_WEBHOOK_SECRET_REF_PREFIX.length);
    if (!SECRET_KEY_RE.test(key)) return;
    await withOrgTx(pool, orgId, client => client.query(
      'DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2',
      [VENDOR_WEBHOOK_SECRETS_NAMESPACE, key],
    ));
  };

  const webhookSecretResolver: VendorWebhookSecretResolver = async (ref, orgId) => {
    if (!ref.startsWith(VENDOR_WEBHOOK_SECRET_REF_PREFIX)) return (await options.fallbackWebhookSecretResolver?.(ref, orgId)) ?? null;
    if (keyring === undefined) return null;
    const key = ref.slice(VENDOR_WEBHOOK_SECRET_REF_PREFIX.length);
    if (!SECRET_KEY_RE.test(key)) return null;
    const row = await withOrgTx(
      pool,
      orgId,
      client => client.query<{ value_json: unknown }>('SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2', [VENDOR_WEBHOOK_SECRETS_NAMESPACE, key]),
      { readOnly: true },
    );
    const sealed = row.rows[0]?.value_json;
    if (!isObject(sealed) || typeof sealed.secret_iv !== 'string' || typeof sealed.secret_tag !== 'string' || typeof sealed.secret_ct !== 'string') return null;
    return decryptCallbackSecret(
      { id: sealAad(key), secret_kid: typeof sealed.secret_kid === 'string' ? sealed.secret_kid : '', secret_iv: sealed.secret_iv, secret_tag: sealed.secret_tag, secret_ct: sealed.secret_ct },
      keyring,
      orgId,
    );
  };

  return { credentialResolver, storeWebhookSecret, deleteWebhookSecret, webhookSecretResolver, secretStoreConfigured: keyring !== undefined };
}
