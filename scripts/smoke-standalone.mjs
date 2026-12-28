// For an isolated Compose quickstart. Persist one draft, then simulate it without external writes.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const token = process.env.ARCHWAY_FLOWS_TOKEN;
assert.ok(token, 'Set ARCHWAY_FLOWS_TOKEN for the isolated test stack');
const root = `http://127.0.0.1:${Number(process.env.FLOWS_API_PORT ?? 4101)}`;

async function post(path, data) {
  const response = await fetch(root + path, {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(30_000),
  });
  assert.ok(response.ok, `${path} returned ${response.status}`);
  return response.json();
}

const slug = 'warehouse-' + randomUUID();
const title = 'Normalize a warehouse code';
const definition = {
  schema: 'archway.flows.definition.v1', slug, title,
  tenant: { connectProfileSlug: 'local' },
  trigger: { id: 'start', type: 'manual' },
  nodes: [{ id: 'shape', type: 'transform', input: {}, fields: { warehouse: { $expr: 'upper(trigger.warehouse)' } } }],
  edges: [{ from: 'start', port: 'out', to: 'shape' }],
};
const saved = await post('/v1/flows', { slug, title, definition });
assert.equal(saved.status, 'draft');
const run = await post(`/v1/flows/${slug}/simulate`, { triggerPayload: { warehouse: 'pdx' } });
assert.equal(run.finalStatus, 'succeeded');
assert.equal(run.executedExternalWrites, 0);
assert.equal(run.steps[0].output.warehouse, 'PDX');
console.log('Standalone draft saved and simulated with zero external writes.');
