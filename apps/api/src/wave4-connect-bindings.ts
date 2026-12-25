import { request as httpsRequest } from 'node:https';
import type { PoolClient } from 'pg';
import { withOrgTx } from '@archwayai/flows-db';
import { auditFlowAccountRequirements, isPublicHttpsUrl, isValidConnectSecretKey, scanRawSecrets, type ConnectBindingDescriptor } from '@archwayai/flows-config';
import { parseAndValidateCallbackUrl, resolveAndAssertPublicAddresses, type CallbackDnsLookup } from './agent-callbacks.js';
import { canAuthor, recordAuditEvent } from './governance.js';
import { WorkflowBridgeError } from './starter-http.js';
import { verifyInternalSignature } from './webhook-signature.js';
import { CONNECT_BINDINGS_NAMESPACE, isObject, readJsonObject, type JsonObject, type Wave4Context } from './wave4-context.js';

export const CONNECT_PROFILE_SLUG_RE = /^[a-z][a-z0-9_-]{1,62}$/;
export const CONNECT_AUTH_KINDS = ['console_oauth', 'connect_managed', 'header_ref'] as const;
export type ConnectAuthKind = (typeof CONNECT_AUTH_KINDS)[number];
type BindingStatus = ConnectBindingDescriptor['status'];

const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const BINDING_INPUT_KEYS = new Set(['url', 'authKind', 'credentialRef', 'displayName', 'enabled']);
const MAX_BINDINGS_PER_ORG = 50;
const PROBE_TIMEOUT_MS = 5_000;
const MAX_ERROR_CHARS = 200;

export interface StoredConnectBinding {
  readonly url: string;
  readonly authKind: ConnectAuthKind;
  readonly credentialRef?: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly lastStatus: BindingStatus;
  readonly lastTestedAt?: string;
  readonly lastError?: string;
  readonly toolCount?: number;
}

export type BindingInputResult =
  | { readonly ok: true; readonly value: Pick<StoredConnectBinding, 'url' | 'authKind' | 'credentialRef' | 'displayName' | 'enabled'> }
  | { readonly ok: false; readonly error: string };

export function validateConnectBindingUrl(value: unknown): value is string {
  if (!isPublicHttpsUrl(value)) return false;
  return parseAndValidateCallbackUrl(value).ok;
}

export function parseConnectBindingInput(profileSlug: string, body: unknown): BindingInputResult {
  if (!isObject(body) || Object.keys(body).some(key => !BINDING_INPUT_KEYS.has(key))) return { ok: false, error: 'invalid_binding' };
  if (scanRawSecrets(body).length > 0) return { ok: false, error: 'raw_secrets_forbidden' };
  if (!validateConnectBindingUrl(body.url)) return { ok: false, error: 'invalid_binding_url' };
  const authKind = CONNECT_AUTH_KINDS.find(kind => kind === body.authKind);
  if (!authKind) return { ok: false, error: 'invalid_auth_kind' };
  const credentialRef = body.credentialRef;
  if (credentialRef !== undefined) {
    const prefix = `connect:${profileSlug}/`;
    if (typeof credentialRef !== 'string' || !credentialRef.startsWith(prefix) || !isValidConnectSecretKey(credentialRef.slice(prefix.length))) {
      return { ok: false, error: 'invalid_credential_ref' };
    }
  } else if (authKind === 'header_ref') {
    return { ok: false, error: 'credential_ref_required' };
  }
  const displayName = body.displayName === undefined ? profileSlug : body.displayName;
  if (typeof displayName !== 'string' || displayName.trim().length < 1 || displayName.length > 120 || /[\u0000-\u001f\u007f]/.test(displayName)) {
    return { ok: false, error: 'invalid_display_name' };
  }
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return { ok: false, error: 'invalid_binding' };
  return {
    ok: true,
    value: {
      url: body.url,
      authKind,
      ...(typeof credentialRef === 'string' ? { credentialRef } : {}),
      displayName: displayName.trim(),
      enabled: body.enabled !== false,
    },
  };
}

function parseStoredBinding(value: unknown): StoredConnectBinding | null {
  if (!isObject(value) || typeof value.url !== 'string' || typeof value.displayName !== 'string') return null;
  const authKind = CONNECT_AUTH_KINDS.find(kind => kind === value.authKind);
  if (!authKind) return null;
  const statuses: readonly BindingStatus[] = ['connected', 'degraded', 'unreachable', 'unauthorized', 'unknown'];
  return {
    url: value.url,
    authKind,
    ...(typeof value.credentialRef === 'string' ? { credentialRef: value.credentialRef } : {}),
    displayName: value.displayName,
    enabled: value.enabled !== false,
    lastStatus: statuses.find(status => status === value.lastStatus) ?? 'unknown',
    ...(typeof value.lastTestedAt === 'string' ? { lastTestedAt: value.lastTestedAt } : {}),
    ...(typeof value.lastError === 'string' ? { lastError: value.lastError } : {}),
    ...(typeof value.toolCount === 'number' ? { toolCount: value.toolCount } : {}),
  };
}

function toDescriptor(profileSlug: string, stored: StoredConnectBinding): ConnectBindingDescriptor {
  return {
    profileSlug,
    displayName: stored.displayName,
    url: stored.url,
    authKind: stored.authKind,
    ...(stored.credentialRef === undefined ? {} : { credentialRef: stored.credentialRef }),
    enabled: stored.enabled,
    status: stored.lastStatus,
    ...(stored.lastTestedAt === undefined ? {} : { lastTestedAt: stored.lastTestedAt }),
    ...(stored.lastError === undefined ? {} : { lastError: stored.lastError }),
    ...(stored.toolCount === undefined ? {} : { toolCount: stored.toolCount }),
  };
}

async function listBindings(client: PoolClient): Promise<ConnectBindingDescriptor[]> {
  const rows = await client.query<{ key: string; value_json: unknown }>(
    'SELECT key, value_json FROM fl_state_kv WHERE namespace=$1 ORDER BY key',
    [CONNECT_BINDINGS_NAMESPACE],
  );
  return rows.rows.flatMap(row => {
    const stored = parseStoredBinding(row.value_json);
    return stored ? [toDescriptor(row.key, stored)] : [];
  });
}

export async function findPublishAccountFindings(
  client: PoolClient,
  definition: { readonly nodes?: unknown; readonly trigger?: unknown; readonly ui?: unknown; readonly tenant?: unknown },
  pubSubflows?: Readonly<Record<string, { readonly nodes?: unknown; readonly trigger?: unknown; readonly ui?: unknown; readonly tenant?: unknown }>>,
): Promise<Array<{ rule: string; severity: 'error'; path: string; message: string; stepId: string }>> {
  const bindings = await listBindings(client);
  const rows = bindings.map(b => ({ profileSlug: b.profileSlug, enabled: b.enabled, status: b.status, credentialRef: b.credentialRef }));
  const results: Array<{ rule: string; severity: 'error'; path: string; message: string; stepId: string }> = [];
  for (const f of auditFlowAccountRequirements(definition, rows).filter(f => f.severity === 'error')) {
    results.push({
      rule: 'ACCOUNT_REQUIRED',
      severity: 'error' as const,
      path: f.path,
      message: `Step "${f.title}" needs a connected account.`,
      stepId: f.nodeId,
    });
  }
  if (pubSubflows) {
    for (const [pin, sub] of Object.entries(pubSubflows)) {
      const displaySlug = pin.split(':')[0] ?? pin;
      for (const f of auditFlowAccountRequirements(sub, rows).filter(f => f.severity === 'error')) {
        results.push({
          rule: 'ACCOUNT_REQUIRED',
          severity: 'error' as const,
          path: `subflow:${displaySlug}:${f.path}`,
          message: `Subflow "${displaySlug}" step "${f.title}" needs a connected account.`,
          stepId: f.nodeId,
        });
      }
    }
  }
  return results;
}

async function writeBinding(client: PoolClient, orgId: string, profileSlug: string, binding: StoredConnectBinding): Promise<void> {
  await client.query(
    `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,$2,$3,$4,NULL)
     ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()`,
    [orgId, CONNECT_BINDINGS_NAMESPACE, profileSlug, JSON.stringify(binding)],
  );
}

export interface ConnectProbeResult {
  readonly status: BindingStatus;
  readonly toolCount?: number;
  readonly error?: string;
}

function statusForHttp(status: number): ConnectProbeResult {
  if (status === 401 || status === 403) return { status: 'unauthorized', error: `http_${status}` };
  if (status >= 500) return { status: 'degraded', error: `http_${status}` };
  return { status: 'connected' };
}

function pinnedHttpsStatus(url: URL, hostname: string, address: { address: string; family: 4 | 6 }, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname,
        servername: hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': 'archway-flows-connect-probe' },
        signal,
        lookup: (_host, options, callback) => {
          if (typeof options === 'object' && options !== null && options.all === true) callback(null, [address]);
          else callback(null, address.address, address.family);
        },
      },
      (res) => {
        res.destroy();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

export async function probeConnectBindingHealth(
  rawUrl: string,
  options: { readonly dnsLookup?: CallbackDnsLookup; readonly fetchImpl?: typeof fetch; readonly timeoutMs?: number } = {},
): Promise<ConnectProbeResult> {
  const parsed = validateConnectBindingUrl(rawUrl) ? parseAndValidateCallbackUrl(rawUrl) : null;
  if (!parsed || !parsed.ok) return { status: 'unreachable', error: 'binding_url_forbidden' };
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const deadline = new AbortController();
  const expired = new Promise<never>((_resolve, reject) => {
    deadline.signal.addEventListener('abort', () => reject(new Error('probe_timeout')), { once: true });
  });
  expired.catch(() => undefined);
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    let addresses: Array<{ address: string; family: 4 | 6 }>;
    try {
      addresses = await Promise.race([resolveAndAssertPublicAddresses(parsed.hostname, options.dnsLookup, timeoutMs), expired]);
    } catch {
      return { status: 'unreachable', error: deadline.signal.aborted ? 'probe_timeout' : 'binding_host_forbidden_or_unresolved' };
    }
    const status = options.fetchImpl
      ? options.fetchImpl(parsed.url, { method: 'GET', redirect: 'error', headers: { accept: 'application/json' }, signal: deadline.signal }).then(response => response.status)
      : pinnedHttpsStatus(parsed.url, parsed.hostname, addresses[0]!, deadline.signal);
    return statusForHttp(await Promise.race([status, expired]));
  } catch {
    return { status: 'unreachable', error: deadline.signal.aborted ? 'probe_timeout' : 'probe_failed' };
  } finally {
    clearTimeout(timer);
  }
}

function internalCallerAuthorized(ctx: Wave4Context, method: string, path: string, headers: Headers, orgId: string): boolean {
  const signature = headers.get('x-archway-internal-signature');
  if (signature === null || headers.get('x-archway-org-id') !== orgId) return false;
  return ctx.internalAuthSecrets.some(secret => verifyInternalSignature(method, path, Buffer.alloc(0), signature, secret, { nowSec: ctx.nowSec() }));
}

export function registerWave4ConnectBindingRoutes(ctx: Wave4Context): void {
  const { app } = ctx;

  const notifyWorker = async (orgId: string, profileSlug: string): Promise<boolean> => {
    ctx.invalidateLiveTools(orgId, profileSlug);
    if (!ctx.workflowStarter.invalidateConnectBindings) return false;
    try {
      await ctx.workflowStarter.invalidateConnectBindings({ orgId });
      return true;
    } catch {
      return false;
    }
  };

  app.get('/v1/internal/connect-bindings/:orgId', async (c) => {
    const orgId = c.req.param('orgId');
    if (!ORG_ID_RE.test(orgId) || !internalCallerAuthorized(ctx, c.req.method, c.req.path, c.req.raw.headers, orgId)) {
      return c.json({ ok: false, error: 'unauthorized' }, 401);
    }
    const bindings = await withOrgTx(ctx.pool, orgId, listBindings, { readOnly: true });
    return c.json({ ok: true, orgId, bindings: bindings.filter(binding => binding.enabled) }, 200, { 'Cache-Control': 'no-store' });
  });

  app.get('/v1/connect/bindings', async (c) => {
    const identity = c.get('identity');
    const bindings = await withOrgTx(ctx.pool, identity.orgId, listBindings, { readOnly: true });
    return c.json({ ok: true, bindings });
  });

  app.put('/v1/connect/bindings/:profileSlug', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const limited = ctx.rateLimit('trigger', identity.orgId);
    if (limited) return limited;
    const profileSlug = c.req.param('profileSlug');
    if (!CONNECT_PROFILE_SLUG_RE.test(profileSlug)) return c.json({ ok: false, error: 'invalid_profile_slug' }, 400);
    const parsed = parseConnectBindingInput(profileSlug, await readJsonObject(c.req.raw));
    if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, parsed.error === 'raw_secrets_forbidden' ? 422 : 400);
    const outcome = await withOrgTx(ctx.pool, identity.orgId, async (client) => {
      const existing = await client.query<{ key: string; value_json: unknown }>(
        'SELECT key, value_json FROM fl_state_kv WHERE namespace=$1 ORDER BY key FOR UPDATE',
        [CONNECT_BINDINGS_NAMESPACE],
      );
      const previous = parseStoredBinding(existing.rows.find(row => row.key === profileSlug)?.value_json);
      if (!previous && existing.rows.length >= MAX_BINDINGS_PER_ORG) return null;
      const targetChanged = !previous || previous.url !== parsed.value.url || previous.authKind !== parsed.value.authKind || previous.credentialRef !== parsed.value.credentialRef;
      const binding: StoredConnectBinding = targetChanged
        ? { ...parsed.value, lastStatus: 'unknown' }
        : { ...previous, ...parsed.value };
      await writeBinding(client, identity.orgId, profileSlug, binding);
      await recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'unknown',
        action: previous ? 'connect_binding.updated' : 'connect_binding.created',
        resourceType: 'connect_binding',
        resourceId: profileSlug,
        summary: `${previous ? 'Updated' : 'Created'} Connect binding ${profileSlug}`,
        metadata: { auth_kind: binding.authKind, enabled: binding.enabled, host: new URL(binding.url).hostname, has_credential_ref: binding.credentialRef !== undefined },
      });
      return { binding, created: !previous };
    });
    if (!outcome) return c.json({ ok: false, error: 'binding_limit_reached', limit: MAX_BINDINGS_PER_ORG }, 409);
    const workerNotified = await notifyWorker(identity.orgId, profileSlug);
    return c.json({ ok: true, binding: toDescriptor(profileSlug, outcome.binding), workerNotified }, outcome.created ? 201 : 200);
  });

  app.delete('/v1/connect/bindings/:profileSlug', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const profileSlug = c.req.param('profileSlug');
    if (!CONNECT_PROFILE_SLUG_RE.test(profileSlug)) return c.json({ ok: false, error: 'invalid_profile_slug' }, 400);
    const deleted = await withOrgTx(ctx.pool, identity.orgId, async (client) => {
      const removed = await client.query('DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2 RETURNING key', [CONNECT_BINDINGS_NAMESPACE, profileSlug]);
      if (removed.rows.length === 0) return false;
      await recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'unknown',
        action: 'connect_binding.deleted',
        resourceType: 'connect_binding',
        resourceId: profileSlug,
        summary: `Deleted Connect binding ${profileSlug}`,
      });
      return true;
    });
    if (!deleted) return c.json({ ok: false, error: 'not_found' }, 404);
    const workerNotified = await notifyWorker(identity.orgId, profileSlug);
    return c.json({ ok: true, profileSlug, deleted: true, workerNotified });
  });

  app.post('/v1/connect/bindings/:profileSlug/test', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const limited = ctx.rateLimit('trigger', identity.orgId);
    if (limited) return limited;
    const profileSlug = c.req.param('profileSlug');
    if (!CONNECT_PROFILE_SLUG_RE.test(profileSlug)) return c.json({ ok: false, error: 'invalid_profile_slug' }, 400);
    const readStored = async (client: PoolClient) => parseStoredBinding((await client.query<{ value_json: unknown }>(
      'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2 FOR UPDATE',
      [CONNECT_BINDINGS_NAMESPACE, profileSlug],
    )).rows[0]?.value_json);
    const binding = await withOrgTx(ctx.pool, identity.orgId, readStored);
    if (!binding) return c.json({ ok: false, error: 'not_found' }, 404);
    const startedMs = Date.now();
    let probe: ConnectProbeResult;
    if (ctx.workflowStarter.listConnectTools) {
      try {
        const discovered = await ctx.workflowStarter.listConnectTools({ orgId: identity.orgId, connectProfileSlug: profileSlug });
        probe = discovered.liveAvailable
          ? { status: 'connected', toolCount: discovered.tools.length }
          : { status: /unauthor|forbidden/i.test(discovered.reason ?? '') ? 'unauthorized' : 'unreachable', error: discovered.reason ?? 'discovery_unavailable' };
      } catch (error) {
        const bridgeStatus = error instanceof WorkflowBridgeError ? error.status : 0;
        probe = { status: bridgeStatus === 401 || bridgeStatus === 403 ? 'unauthorized' : 'unreachable', error: bridgeStatus > 0 ? `bridge_http_${bridgeStatus}` : 'bridge_unavailable' };
      }
    } else {
      probe = await probeConnectBindingHealth(binding.url, {
        ...(ctx.dnsLookup ? { dnsLookup: ctx.dnsLookup } : {}),
        ...(ctx.probeFetch ? { fetchImpl: ctx.probeFetch } : {}),
      });
    }
    const latencyMs = Date.now() - startedMs;
    const safeError = probe.error !== undefined && scanRawSecrets(probe.error).length === 0 ? probe.error.slice(0, MAX_ERROR_CHARS) : probe.error === undefined ? undefined : 'probe_failed';
    const { lastError: _previousError, toolCount: _previousToolCount, ...kept } = binding;
    const tested: JsonObject & StoredConnectBinding = {
      ...kept,
      lastStatus: probe.status,
      lastTestedAt: new Date(ctx.nowSec() * 1000).toISOString(),
      ...(safeError === undefined ? {} : { lastError: safeError }),
      ...(probe.toolCount === undefined ? {} : { toolCount: probe.toolCount }),
    };
    const persisted = await withOrgTx(ctx.pool, identity.orgId, async (client) => {
      const current = await readStored(client);
      if (!current || current.url !== binding.url || current.authKind !== binding.authKind || current.credentialRef !== binding.credentialRef) return false;
      await writeBinding(client, identity.orgId, profileSlug, { ...tested, displayName: current.displayName, enabled: current.enabled });
      return true;
    });
    if (!persisted) return c.json({ ok: false, error: 'binding_changed_during_test' }, 409);
    return c.json({
      ok: probe.status === 'connected',
      profileSlug,
      status: probe.status,
      latencyMs,
      toolCount: probe.toolCount ?? 0,
      ...(safeError === undefined ? {} : { error: safeError }),
    });
  });
}
