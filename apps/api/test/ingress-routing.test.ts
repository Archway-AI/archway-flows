import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { createApp, signWebhookBody } from '../dist/index.js';
import { parseIngressConfig } from '../dist/ingress-config.js';

const webhookA = 'a'.repeat(32);
const webhookB = 'b'.repeat(32);
const ledgerA = 'c'.repeat(32);
const now = 1_800_000_000;

function ingressApp() {
  const orgScopes: string[] = [];
  const pool = {
    async connect() {
      return {
        async query(sql: string, values: string[] = []) {
          if (sql.includes("set_config('app.org_id'")) orgScopes.push(values[0]!);
          if (sql.includes('FROM fl_dedupe_keys')) return { rows: [{ metadata_json: { state: 'signalled' } }] };
          return { rows: [] };
        },
        release() {},
      };
    },
  } as unknown as Pool;
  const app = createApp({
    pool,
    ...parseIngressConfig({
      ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: JSON.stringify({
        'org-a': { orgId: 'org_a', webhookSecret: webhookA, ledgerWebhookSecret: ledgerA },
        'org-b': { orgId: 'org_b', webhookSecret: webhookB },
      }),
    }),
    authResolver: () => null,
    internalAuthSecret: 'test-internal',
    nowSec: () => now,
    workflowStarter: { async startWorkflow() { throw new Error('unexpected workflow start'); } },
  });
  function post(path: string, body: string, key: string) {
    return app.request(`/v1/ingress/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-signature': signWebhookBody(body, key, now) },
      body,
    });
  }
  return { post, orgScopes };
}

test('Connections events authenticate and run within the tenant identified by the ingress slug', async () => {
  const { post, orgScopes } = ingressApp();
  const event = JSON.stringify({ event_id: 'event-123', event_name: 'account.updated' });
  assert.equal((await post('connections/org-a', event, webhookA)).status, 202);
  assert.equal((await post('connections/org-b', event, webhookB)).status, 202);
  assert.deepEqual(orgScopes, ['org_a', 'org_b']);

  assert.equal((await post('connections/org-a', event, webhookB)).status, 401);
  assert.equal((await post('connections/org-b', event, webhookA)).status, 401);
  assert.equal((await post('connections/org-a', event, ledgerA)).status, 401);
  assert.equal((await post('connections/unknown', event, webhookA)).status, 401);
  assert.deepEqual(orgScopes, ['org_a', 'org_b']);
});

test('Action Ledger authenticates only slugs with their own ledger key', async () => {
  const { post, orgScopes } = ingressApp();
  const decision = JSON.stringify({ event_id: 'ledger-123', action_id: 'approval', decision: 'approved' });
  const duplicate = await post('action-ledger/org-a', decision, ledgerA);
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { ok: true, duplicate: true });

  assert.equal((await post('action-ledger/org-a', decision, webhookA)).status, 401);
  assert.equal((await post('action-ledger/org-b', decision, webhookB)).status, 401);
  assert.equal((await post('action-ledger/org-b', decision, ledgerA)).status, 401);
  assert.equal((await post('action-ledger/unknown', decision, ledgerA)).status, 401);
  assert.deepEqual(orgScopes, ['org_a']);
});
