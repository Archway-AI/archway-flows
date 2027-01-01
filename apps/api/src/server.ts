import { serve } from '@hono/node-server';
import {
  createPool,
  assertEncKvWebhookSecretRefSupported,
  assertNonPrivilegedRuntimeRole,
  assertPostgresVersionSupported,
} from '@archwayai/flows-db';
import { parseCallbackEncryptionKeyringEnv } from './agent-callbacks.js';
import { parseIngressConfig } from './ingress-config.js';
import { resolveCopilotProviderFromEnv } from './copilot-wiring.js';
import { createVendorWebhookRuntime } from './vendor-webhook-runtime.js';
import { parseForwardedClientSecrets, parseTrustedProxyHeader, parseTrustedProxyHops } from './client-address.js';
import {
  createApp,
  createConsoleJwtAuthResolver,
  createIngressOnlyRateLimiters,
  createStaticTokenAuthResolver,
  HttpWorkflowStarter,
  LocalDiskBlobStore,
  TenantRateLimiter,
  type AuthResolver,
  type OrgQuota,
} from './index.js';

const databaseUrl = process.env.DATABASE_URL;
const token = process.env.ARCHWAY_FLOWS_TOKEN?.trim() || undefined;
const orgId = process.env.ARCHWAY_FLOWS_ORG_ID?.trim() || undefined;
const consoleIssuer = process.env.ARCHWAY_CONSOLE_ISSUER?.trim() || undefined;
const consoleJwksUri = process.env.ARCHWAY_CONSOLE_JWKS_URL?.trim() || undefined;
const consoleResourceUri = process.env.ARCHWAY_CONSOLE_RESOURCE_URI?.trim() || undefined;
const consoleClientIds = process.env.ARCHWAY_CONSOLE_ALLOWED_CLIENT_IDS
  ?.split(',')
  .map(v => v.trim())
  .filter(Boolean);
const consoleFirstPartyClientIds = process.env.ARCHWAY_CONSOLE_FIRST_PARTY_CLIENT_IDS
  ?.split(',')
  .map(v => v.trim())
  .filter(Boolean);
const internalSecret = process.env.ARCHWAY_FLOWS_INTERNAL_SECRET;
const previousInternalAuthSecrets = process.env.ARCHWAY_FLOWS_INTERNAL_SECRET_PREVIOUS
  ?.split(',')
  .map(v => v.trim())
  .filter(Boolean);
const forwardedClientSecrets = parseForwardedClientSecrets(process.env, [internalSecret, ...(previousInternalAuthSecrets ?? [])]);
const callbackEncryptionKeyring = parseCallbackEncryptionKeyringEnv(
  process.env.ARCHWAY_FLOWS_CALLBACK_ENCRYPTION_KEYS,
  process.env.ARCHWAY_FLOWS_CALLBACK_ENCRYPTION_KEY_ID,
);
const humanInputTokenSecret = process.env.ARCHWAY_FLOWS_HUMAN_INPUT_TOKEN_SECRET?.trim() || undefined;
const provenanceSigningSecret = process.env.ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY || undefined;
const provenanceSigningKeyId = process.env.ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY_ID?.trim() || 'default';
if (provenanceSigningSecret !== undefined && Buffer.byteLength(provenanceSigningSecret, 'utf8') < 32) {
  throw new Error('ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY must be at least 32 bytes');
}
if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(provenanceSigningKeyId)) {
  throw new Error('ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY_ID must be a safe identifier');
}
const agentHandoffHmacSecret = process.env.ARCHWAY_FLOWS_HANDOFF_HMAC_SECRET || undefined;
const agentHandoffKeyId = process.env.ARCHWAY_FLOWS_HANDOFF_KEY_ID?.trim() || 'default';
const shopifyBridgeSecret = process.env.ARCHWAY_FLOWS_SHOPIFY_BRIDGE_SECRET || undefined;
if (shopifyBridgeSecret !== undefined && Buffer.byteLength(shopifyBridgeSecret, 'utf8') < 32) {
  throw new Error('ARCHWAY_FLOWS_SHOPIFY_BRIDGE_SECRET must be at least 32 bytes');
}
if (agentHandoffHmacSecret !== undefined && Buffer.byteLength(agentHandoffHmacSecret, 'utf8') < 32) {
  throw new Error('ARCHWAY_FLOWS_HANDOFF_HMAC_SECRET must be at least 32 bytes');
}
if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(agentHandoffKeyId)) {
  throw new Error('ARCHWAY_FLOWS_HANDOFF_KEY_ID must be a safe identifier');
}

const hasStatic = Boolean(token && orgId);
const hasConsoleJwt = Boolean(consoleIssuer && consoleJwksUri && consoleResourceUri);
if (!databaseUrl || !internalSecret || (!hasStatic && !hasConsoleJwt)) {
  throw new Error(
    'DATABASE_URL, ARCHWAY_FLOWS_INTERNAL_SECRET, and either (ARCHWAY_FLOWS_TOKEN + ARCHWAY_FLOWS_ORG_ID) or (ARCHWAY_CONSOLE_ISSUER + ARCHWAY_CONSOLE_JWKS_URL + ARCHWAY_CONSOLE_RESOURCE_URI) are required',
  );
}
if (
  consoleClientIds?.length &&
  consoleFirstPartyClientIds?.length &&
  consoleFirstPartyClientIds.some(id => !consoleClientIds.includes(id))
) {
  throw new Error(
    'Every client ID in ARCHWAY_CONSOLE_FIRST_PARTY_CLIENT_IDS must also appear in ARCHWAY_CONSOLE_ALLOWED_CLIENT_IDS when both are set',
  );
}

const ingressConfig = parseIngressConfig(process.env);
const staticResolver = hasStatic
  ? createStaticTokenAuthResolver({ [token!]: { orgId: orgId!, actorId: 'environment' } })
  : null;
const consoleResolver = hasConsoleJwt
  ? createConsoleJwtAuthResolver({
      issuerUrl: consoleIssuer!,
      jwksUri: consoleJwksUri!,
      resourceUri: consoleResourceUri!,
      acceptProfileScope: Boolean(consoleFirstPartyClientIds?.length),
      ...(consoleFirstPartyClientIds?.length ? { firstPartyClientIds: consoleFirstPartyClientIds } : {}),
      allowLoopbackHttp: process.env.ARCHWAY_CONSOLE_ALLOW_LOOPBACK_HTTP === '1',
      ...(consoleClientIds?.length ? { allowedClientIds: consoleClientIds } : {}),
    })
  : null;
const authResolver: AuthResolver = async (rawToken) => {
  if (staticResolver) {
    const resolved = await staticResolver(rawToken);
    if (resolved) return resolved;
  }
  if (consoleResolver) {
    return consoleResolver(rawToken);
  }
  return null;
};

const optionalPositiveInt = (name: string): number | undefined => {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Invalid ${name}`);
  return parsed;
};
const quotaCeiling: Partial<OrgQuota> = {};
const dayCap = optionalPositiveInt('ARCHWAY_FLOWS_CEILING_MAX_RUNS_PER_DAY');
const monthCap = optionalPositiveInt('ARCHWAY_FLOWS_CEILING_MAX_RUNS_PER_MONTH');
const stepsCap = optionalPositiveInt('ARCHWAY_FLOWS_CEILING_MAX_STEPS_PER_MONTH');
const concCap = optionalPositiveInt('ARCHWAY_FLOWS_CEILING_MAX_CONCURRENT_RUNS');
if (dayCap !== undefined) (quotaCeiling as Record<string, number>).max_runs_per_day = dayCap;
if (monthCap !== undefined) (quotaCeiling as Record<string, number>).max_runs_per_month = monthCap;
if (stepsCap !== undefined) (quotaCeiling as Record<string, number>).max_steps_per_month = stepsCap;
if (concCap !== undefined) (quotaCeiling as Record<string, number>).max_concurrent_runs = concCap;

const ingressRateLimiter = new TenantRateLimiter({
  capacity: Number(process.env.ARCHWAY_FLOWS_RATE_LIMIT_CAPACITY ?? 120),
  refillPerSec: Number(process.env.ARCHWAY_FLOWS_RATE_LIMIT_REFILL_PER_SEC ?? 20),
});
const statementTimeoutMs = optionalPositiveInt('ARCHWAY_FLOWS_DB_STATEMENT_TIMEOUT_MS');
const pool = createPool(databaseUrl, {
  ...(statementTimeoutMs !== undefined && statementTimeoutMs > 0 ? { statement_timeout: statementTimeoutMs } : {}),
});
await assertPostgresVersionSupported(pool);
await assertNonPrivilegedRuntimeRole(pool);
if (callbackEncryptionKeyring) await assertEncKvWebhookSecretRefSupported(pool);
const allowLoopbackConnectBindings = process.env.ARCHWAY_FLOWS_ALLOW_LOOPBACK_CONNECT_BINDINGS === '1';
const allowEnvVendorSecrets = process.env.ARCHWAY_FLOWS_ALLOW_ENV_VENDOR_SECRETS === '1';
const bridgeUrl = process.env.ARCHWAY_FLOWS_BRIDGE_URL;
const bridgeSecret = process.env.ARCHWAY_FLOWS_BRIDGE_SECRET || internalSecret;
const resolveWebhookSecret = (ref: string): string | null => {
  if (!ref.startsWith('env:')) return null;
  const envName = ref.slice(4);
  if (!/^ARCHWAY_FLOWS_WH_[A-Z0-9_]{1,64}$/.test(envName)) return null;
  const value = process.env[envName];
  return typeof value === 'string' && value.length > 0 ? value : null;
};
const trustedProxyHeader = parseTrustedProxyHeader(process.env.ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER);
const trustedProxyHops = parseTrustedProxyHops(process.env.ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS);
if (!trustedProxyHeader && trustedProxyHops === undefined) {
  process.stderr.write(`${JSON.stringify({ level: 'warn', component: 'client_address', message: 'Caller addresses come from the connection peer address. Behind a proxy, set ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER to the edge header (cf-connecting-ip, do-connecting-ip or x-real-ip) or ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS.' })}\n`);
}
const publicBaseUrl = process.env.ARCHWAY_FLOWS_PUBLIC_URL?.trim() || consoleResourceUri || undefined;
const blobDir = process.env.ARCHWAY_FLOWS_BLOB_DIR?.trim();
const blobStore = blobDir ? new LocalDiskBlobStore(blobDir) : undefined;
const copilotProvider = resolveCopilotProviderFromEnv(process.env);
const vendorRuntime = createVendorWebhookRuntime({
  pool,
  env: process.env,
  ...(allowLoopbackConnectBindings ? { allowLoopbackConnectBroker: true } : {}),
  ...(callbackEncryptionKeyring ? { callbackEncryptionKeyring } : {}),
  fallbackWebhookSecretResolver: ref => resolveWebhookSecret(ref),
});
const shutdownController = new AbortController();
let drainCallbacks: (timeoutMs?: number) => Promise<boolean> = async () => true;
const app = createApp({
  pool,
  rateLimiters: createIngressOnlyRateLimiters(ingressRateLimiter),
  ...(allowLoopbackConnectBindings ? { allowLoopbackConnectBindings: true } : {}),
  ...(allowEnvVendorSecrets ? { allowEnvVendorSecrets: true } : {}),
  ...(hasStatic && !hasConsoleJwt ? { standaloneMode: true } : {}),
  ...(blobStore ? { blobStore } : {}),
  ...(blobDir ? { blobDir } : {}),
  quotaCeiling,
  authResolver,
  ...ingressConfig,
  webhookSecretResolver: vendorRuntime.webhookSecretResolver,
  vendorCredentialResolver: vendorRuntime.credentialResolver,
  ...(vendorRuntime.secretStoreConfigured ? { storeWebhookSecret: vendorRuntime.storeWebhookSecret, deleteWebhookSecret: vendorRuntime.deleteWebhookSecret } : {}),
  ...(publicBaseUrl ? { publicBaseUrl } : {}),
  ...(trustedProxyHeader ? { trustedProxyHeader } : {}),
  ...(trustedProxyHops !== undefined ? { trustedProxyHops } : {}),
  ...(copilotProvider ? { copilotProvider } : {}),
  internalAuthSecret: internalSecret,
  ...(previousInternalAuthSecrets?.length ? { previousInternalAuthSecrets } : {}),
  ...(forwardedClientSecrets.length > 0 ? { forwardedClientSecrets } : {}),
  ...(callbackEncryptionKeyring ? { callbackEncryptionKeyring } : {}),
  ...(humanInputTokenSecret ? { humanInputTokenSecret } : {}),
  ...(provenanceSigningSecret ? { provenanceSigningKey: { keyId: provenanceSigningKeyId, secret: provenanceSigningSecret } } : {}),
  ...(agentHandoffHmacSecret ? { agentHandoffHmacSecret, agentHandoffKeyId } : {}),
  ...(shopifyBridgeSecret ? { shopifyBridgeSecret } : {}),
  shutdownSignal: shutdownController.signal,
  onReady: (controls) => { drainCallbacks = controls.drainCallbacks; },
  onCallbackError: (error, context) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${JSON.stringify({ level: 'error', component: 'agent_callbacks', context, error: message })}\n`);
  },
  workflowStarter: bridgeUrl
    ? new HttpWorkflowStarter({ url: bridgeUrl, authSecret: bridgeSecret })
    : { async startWorkflow() { throw new Error('Workflow starter is not configured'); } },
});
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
const server = serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? '127.0.0.1' });
let shuttingDown = false;
const handleShutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  shutdownController.abort();
  const forceExit = setTimeout(() => { process.exit(1); }, 18_000);
  forceExit.unref?.();
  const closeHttp = new Promise<boolean>((resolve) => {
    server.close((closeErr) => resolve(!closeErr));
  });
  void (async () => {
    const [httpClosed, callbacksDrained] = await Promise.all([
      closeHttp.catch(() => false),
      drainCallbacks(13_000).catch(() => false),
    ]);
    let exitCode = httpClosed && callbacksDrained ? 0 : 1;
    try {
      await pool.end();
    } catch {
      exitCode = 1;
    }
    process.exit(exitCode);
  })();
};
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, handleShutdown);
}
