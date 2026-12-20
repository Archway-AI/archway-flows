import { serve } from '@hono/node-server';
import { createPool, assertNonPrivilegedRuntimeRole } from '@archwayai/flows-db';
import { createApp, createStaticTokenAuthResolver } from './index.js';

const databaseUrl = process.env.DATABASE_URL;
const token = process.env.ARCHWAY_FLOWS_TOKEN;
const orgId = process.env.ARCHWAY_FLOWS_ORG_ID;
const ingressSecret = process.env.ARCHWAY_FLOWS_WEBHOOK_SECRET;
const internalSecret = process.env.ARCHWAY_FLOWS_INTERNAL_SECRET;
if (!databaseUrl || !token || !orgId || !ingressSecret || !internalSecret) throw new Error('DATABASE_URL, ARCHWAY_FLOWS_TOKEN, ARCHWAY_FLOWS_ORG_ID, ARCHWAY_FLOWS_WEBHOOK_SECRET and ARCHWAY_FLOWS_INTERNAL_SECRET are required');
const pool = createPool(databaseUrl);
await assertNonPrivilegedRuntimeRole(pool);
const app = createApp({
  pool,
  authResolver: createStaticTokenAuthResolver({ [token]: { orgId, actorId: 'environment' } }),
  ingressResolver: (slug) => slug === orgId ? { orgId, webhookSecret: ingressSecret } : null,
  internalAuthSecret: internalSecret,
  workflowStarter: { async startWorkflow() { throw new Error('Workflow starter is not configured'); } },
});
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
serve({ fetch: app.fetch, port });
