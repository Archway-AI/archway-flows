import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createApp, TenantRateLimiter, signWebhookBody } from '../apps/api/dist/index.js';

const dedupe = new Map();
const signals = new Map();
const latency = [];
const starts = new Map();
const now = Math.floor(Date.now() / 1000);
const pool = {
  async query(sql) { throw new Error(`Unexpected pool query: ${sql}`); },
  async connect() {
    let orgId;
    return {
      async query(sql, args = []) {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
        if (sql.includes("set_config('app.org_id'")) { orgId = args[0]; return { rows: [], rowCount: 0 }; }
        assert.ok(orgId);
        if (sql.includes('FROM fl_trigger_subscriptions')) return { rows: [], rowCount: 0 };
        if (sql.startsWith('SELECT metadata_json FROM fl_dedupe_keys')) {
          const found = dedupe.get(`${orgId}:${args[1]}`);
          return { rows: found ? [{ metadata_json: found }] : [], rowCount: found ? 1 : 0 };
        }
        if (sql.includes('FROM fl_runs')) {
          const found = orgId === 'org_ledger' && (args[0] === 'action-soak' || args[0] === 'workflow-soak');
          return { rows: found ? [{ workflow_id: 'workflow-soak' }] : [], rowCount: found ? 1 : 0 };
        }
        if (sql.startsWith('INSERT INTO fl_dedupe_keys')) {
          const key = `${orgId}:${args[1]}`;
          if (dedupe.has(key)) return { rows: [], rowCount: 0 };
          dedupe.set(key, JSON.parse(args[2]));
          return { rows: [{ dedupe_key: args[1] }], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE fl_dedupe_keys')) {
          const claim = dedupe.get(`${orgId}:${args[1]}`);
          if (!claim || claim.nonce !== args[2]) return { rows: [], rowCount: 0 };
          assert.equal(claim.state, 'pending');
          claim.state = 'signalled';
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('DELETE FROM fl_dedupe_keys')) {
          const key = `${orgId}:${args[1]}`;
          const claim = dedupe.get(key);
          const deleted = claim?.state === 'pending' && claim.nonce === args[2] && dedupe.delete(key);
          return { rows: [], rowCount: deleted ? 1 : 0 };
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
      release() {},
    };
  },
};
const app = createApp({
  pool,
  authResolver: () => null,
  ingressResolver: slug => ({ orgId: slug === 'org-noisy' ? 'org_noisy' : 'org_quiet', webhookSecret: 'connections-secret' }),
  ledgerWebhookResolver: slug => slug === 'org-ledger' ? { orgId: 'org_ledger', webhookSecret: 'ledger-secret' } : null,
  internalAuthSecret: 'unused',
  ingressRateLimiter: new TenantRateLimiter({ capacity: 64, refillPerSec: 0.001 }),
  workflowStarter: {
    async startWorkflow() { throw new Error('Unexpected workflow start'); },
    async signalDecision(req) {
      signals.set(req.actionId, (signals.get(req.actionId) ?? 0) + 1);
      latency.push(performance.now() - starts.get(req.actionId));
    },
  },
});
async function post(path, payload, secret) {
  const body = JSON.stringify(payload);
  return app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-signature': signWebhookBody(body, secret, now) }, body });
}
const connections = (slug, i) => post(`/v1/ingress/connections/${slug}`, { event_id: `event-${String(i).padStart(5, '0')}`, event_name: 'soak' }, 'connections-secret');
const event = i => ({ event_id: `ledger-${String(i).padStart(5, '0')}`, action_id: `action-${i}`, workflow_id: 'workflow-soak', decision: 'approved' });
const ledger = i => { starts.set(`action-${i}`, performance.now()); return post('/v1/ingress/action-ledger/org-ledger', event(i), 'ledger-secret'); };
const [noisy, quiet, first] = await Promise.all([
  Promise.all(Array.from({ length: 100 }, (_, i) => connections('org-noisy', i))),
  Promise.all(Array.from({ length: 10 }, (_, i) => connections('org-quiet', i))),
  Promise.all(Array.from({ length: 20 }, (_, i) => ledger(i))),
]);
assert.ok(noisy.some(r => r.status === 202));
assert.ok(noisy.some(r => r.status === 429));
for (const response of noisy.filter(r => r.status === 429)) assert.match(response.headers.get('retry-after') ?? '', /^[1-9][0-9]*$/);
assert.ok(quiet.every(r => r.status === 200 || r.status === 202));
assert.ok(first.every(r => r.status === 200));
assert.ok([...dedupe.values()].every(claim => claim.state === 'signalled'));
const replays = await Promise.all(Array.from({ length: 20 }, (_, i) => ledger(i)));
for (const response of replays) assert.deepEqual(await response.json(), { ok: true, duplicate: true });
assert.equal(signals.size, 20);
assert.ok([...signals.values()].every(count => count === 1));
latency.sort((a, b) => a - b);
const p99 = latency[Math.ceil(latency.length * 0.99) - 1];
assert.ok(p99 < 50, `Dispatch p99 ${p99}ms exceeds 50ms`);
console.log(JSON.stringify({ noisy: { accepted: noisy.filter(r => r.status === 202).length, throttled: noisy.filter(r => r.status === 429).length }, quiet: { accepted: quiet.length, throttled: 0 }, ledger: { unique: signals.size, duplicates: replays.length, dispatch_p99_ms: Number(p99.toFixed(2)) } }));
