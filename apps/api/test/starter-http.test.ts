import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpWorkflowStarter, verifyInternalSignature } from '../dist/index.js';

test('HTTP starter signs the exact snapshot and preserves duplicate starts', async () => {
  const authSecret = 'test-internal';
  const input = {
    workflowId: 'org:review:evt_order_001', orgId: 'org', flowId: 'flow', flowSlug: 'review',
    flowVersionId: 'version', runRecordId: 'record', triggerEventId: 'evt_order_001',
    definition: { title: 'Review ✓' }, event: { event_id: 'evt_order_001' },
  };
  for (const alreadyExists of [false, true]) {
    const expected = { workflowId: input.workflowId, runId: 'run', alreadyExists };
    const starter = new HttpWorkflowStarter({
      url: 'http://bridge/', authSecret,
      async fetch(url, init) {
        const request = new Request(url, init);
        assert.equal(request.url, 'http://bridge/workflows/start');
        assert.equal(request.method, 'POST');
        const raw = await request.text();
        assert.deepEqual(JSON.parse(raw), input);
        const signature = request.headers.get('x-archway-internal-signature');
        assert.ok(verifyInternalSignature('POST', '/workflows/start', raw, signature, authSecret));
        return Response.json(expected);
      },
    });
    assert.deepEqual(await starter.startWorkflow(input), expected);
  }
});
