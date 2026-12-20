import { serve } from '@hono/node-server';
import { createPool, assertNonPrivilegedRuntimeRole } from '@archwayai/flows-db';
import { createApp, createStaticTokenAuthResolver, HttpWorkflowStarter, TenantRateLimiter } from './index.js';

const databaseUrl = process.env.DATABASE_URL;
const token = process.env.ARCHWAY_FLOWS_TOKEN;
const orgId = process.env.ARCHWAY_FLOWS_ORG_ID;
const ingressSecret = process.env.ARCHWAY_FLOWS_WEBHOOK_SECRET;
const ledgerSecret = process.env.ARCHWAY_FLOWS_LEDGER_WEBHOOK_SECRET;
const internalSecret = process.env.ARCHWAY_FLOWS_INTERNAL_SECRET;
if (!databaseUrl || !token || !orgId || !ingressSecret || !internalSecret) throw new Error('DATABASE_URL, ARCHWAY_FLOWS_TOKEN, ARCHWAY_FLOWS_ORG_ID, ARCHWAY_FLOWS_WEBHOOK_SECRET and ARCHWAY_FLOWS_INTERNAL_SECRET are required');
const ingressRateLimiter = new TenantRateLimiter({
  capacity: Number(process.env.ARCHWAY_FLOWS_RATE_LIMIT_CAPACITY ?? 120),
  refillPerSec: Number(process.env.ARCHWAY_FLOWS_RATE_LIMIT_REFILL_PER_SEC ?? 20),
});
const pool = createPool(databaseUrl);
await assertNonPrivilegedRuntimeRole(pool);
const bridgeUrl = process.env.ARCHWAY_FLOWS_BRIDGE_URL;
const ingressSlug = process.env.ARCHWAY_FLOWS_INGRESS_ORG_SLUG ?? orgId;
const app = createApp({
  pool,
  ingressRateLimiter,
  authResolver: createStaticTokenAuthResolver({ [token]: { orgId, actorId: 'environment' } }),
  ingressResolver: (slug) => slug === ingressSlug ? { orgId, webhookSecret: ingressSecret } : null,
  ...(ledgerSecret ? { ledgerWebhookResolver: (slug: string) => slug === ingressSlug ? { orgId, webhookSecret: ledgerSecret } : null } : {}),
  internalAuthSecret: internalSecret,
  workflowStarter: bridgeUrl
    ? new HttpWorkflowStarter({ url: bridgeUrl, authSecret: process.env.ARCHWAY_FLOWS_BRIDGE_SECRET ?? internalSecret })
    : { async startWorkflow() { throw new Error('Workflow starter is not configured'); } },
});
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? '127.0.0.1' });
