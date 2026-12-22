import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpWorkflowStarter, verifyInternalSignature, WorkflowBridgeError } from '../dist/index.js';

test('HTTP starter signs the exact snapshot and preserves duplicate starts', async () => {
  const authSecret = 'test-internal';
  const input = {
    workflowId: 'org:review:evt_order_001', orgId: 'org', flowId: 'flow', flowSlug: 'review',
    flowVersionId: 'version', runRecordId: 'record', triggerEventId: 'evt_order_001',
    definition: { title: 'Review ✓' }, event: { event_id: 'evt_order_001' }, personKey: 'person', cancelOnWithdrawal: true,
    replay: { startFromNodeId: 'node', seededSteps: { previous: { output: 1 } }, overrideNonIdempotent: false },
  };
  for (const alreadyExists of [false, true]) {
    const expected = { workflowId: input.workflowId, runId: 'run', alreadyExists };
    const starter = new HttpWorkflowStarter({
      url: 'http://bridge/', authSecret,
      async fetch(url, init) {
        const request = new Request(url, init);
        assert.equal(request.url, 'http://bridge/workflows/start');
        assert.equal(request.method, 'POST');
        assert.equal(request.headers.get('x-archway-org-id'), 'org');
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

test('HTTP bridge signs schedule, consent and synchronous webhook requests', async () => {
  const calls: Array<{ method: string; path: string; body: string }> = [];
  const starter = new HttpWorkflowStarter({ url: 'http://bridge/', authSecret: 'secret', async fetch(url, init) {
    const request = new Request(url, init);
    const path = new URL(request.url).pathname;
    const body = await request.text();
    assert.equal(request.headers.get('x-archway-org-id'), 'org');
    assert.ok(verifyInternalSignature(request.method, path, body, request.headers.get('x-archway-internal-signature'), 'secret'));
    calls.push({ method: request.method, path, body });
    if (path === '/workflows/start-sync') {
      return Response.json({
        workflowId: 'workflow',
        runId: 'run-sync-1',
        alreadyExists: false,
        response: { status: 201, headers: { 'x-test': 'yes' }, body: { done: true } },
        runStatus: 'succeeded',
        output: { done: true },
      });
    }
    return new Response(null, { status: request.method === 'DELETE' ? 200 : 204 });
  } });
  await starter.syncSchedule({ orgId: 'org', scheduleId: 'schedule' });
  await starter.deleteSchedule('org', 'schedule/one');
  await starter.signalConsentWithdrawal({ orgId: 'org', workflowId: 'workflow/one', personKey: 'person', eventId: 'event' });
  assert.deepEqual(await starter.startSyncWebhook({ orgId: 'org', workflowId: 'workflow', flowId: 'flow', flowSlug: 'slug', flowVersionId: 'version', triggerEventId: 'event', event: {}, timeoutMs: 500 }), {
    status: 201,
    headers: { 'x-test': 'yes' },
    body: { done: true },
    workflowId: 'workflow',
    runId: 'run-sync-1',
    alreadyExists: false,
    runStatus: 'succeeded',
    output: { done: true },
  });
  const badStarter = new HttpWorkflowStarter({
    url: 'http://bridge/',
    authSecret: 'secret',
    async fetch() { return Response.json({ status: 201, headers: {}, body: { legacy: true } }); },
  });
  await assert.rejects(
    badStarter.startSyncWebhook({ orgId: 'org', workflowId: 'workflow', flowId: 'flow', flowSlug: 'slug', flowVersionId: 'version', triggerEventId: 'event', event: {}, timeoutMs: 500 }),
    /Invalid workflow bridge response/,
  );
  const notFoundDeleteStarter = new HttpWorkflowStarter({
    url: 'http://bridge/',
    authSecret: 'secret',
    async fetch() { return new Response('not found', { status: 404 }); },
  });
  await assert.rejects(notFoundDeleteStarter.deleteSchedule('org', 'schedule/one'), /HTTP 404/);
  assert.deepEqual(calls.map(({ method, path }) => [method, path]), [
    ['POST', '/schedules/sync'], ['DELETE', '/schedules/schedule%2Fone'],
    ['POST', '/workflows/workflow%2Fone/signal/consent-withdrawal'], ['POST', '/workflows/start-sync'],
  ]);
  assert.equal(calls[1]?.body, '');
});

test('HTTP starter signs decision signals using the worker wire contract', async () => {
  for (const [decision, expected] of [['approved', 'approved'], ['declined', 'rejected'], ['cancelled', 'cancelled'], ['expired', 'expired']] as const) {
    const starter = new HttpWorkflowStarter({ url: 'http://bridge/', authSecret: 'secret', async fetch(url, init) {
      const request = new Request(url, init);
      const path = new URL(request.url).pathname;
      const body = await request.text();
      assert.equal(request.method, 'POST');
      assert.equal(path, '/workflows/workflow%2Fone%3A%C3%A9/signal/decision');
      assert.equal(request.headers.get('x-archway-org-id'), 'org');
      assert.ok(verifyInternalSignature('POST', path, body, request.headers.get('x-archway-internal-signature'), 'secret'));
      assert.deepEqual(JSON.parse(body), { orgId: 'org', actionId: 'action', decision: expected, ...(decision === 'approved' ? { warrant: 'war_v1.example' } : {}), reason: 'reason' });
      return new Response(null, { status: 204 });
    } });
    await starter.signalDecision({ workflowId: 'workflow/one:é', orgId: 'org', actionId: 'action', decision, warrantToken: 'war_v1.example', reason: 'reason', decidedAt: 'ignored' });
  }
});

test('HTTP starter classifies ambiguous 5xx and headerless errors fail-closed', async () => {
  const req = {
    orgId: 'org', workflowId: 'org:slug:1', flowId: 'flow', flowSlug: 'slug',
    flowVersionId: 'version', runRecordId: 'rec', triggerEventId: 'evt', event: {},
  };
  const cases: Array<{ status: number; headers?: Record<string, string>; expected: boolean; started?: boolean }> = [
    { status: 502, expected: false, started: false },
    { status: 503, expected: false, started: false },
    { status: 504, expected: false, started: false },
    { status: 422, expected: false, started: false },
    { status: 422, headers: { 'x-archway-workflow-not-started': '1' }, expected: true, started: false },
    { status: 400, expected: true, started: false },
    { status: 401, expected: true, started: false },
    { status: 403, expected: true, started: false },
    { status: 413, expected: true, started: false },
    { status: 403, headers: { 'x-archway-workflow-started': '1' }, expected: false, started: true },
    { status: 504, headers: { 'x-archway-workflow-started': '1' }, expected: false, started: true },
  ];
  for (const tc of cases) {
    const starter = new HttpWorkflowStarter({
      url: 'http://bridge/',
      authSecret: 'secret',
      async fetch() { return new Response(null, { status: tc.status, headers: tc.headers }); },
    });
    await assert.rejects(
      starter.startWorkflow(req),
      (err: unknown) =>
        err instanceof WorkflowBridgeError &&
        err.status === tc.status &&
        err.confirmedNotStarted === tc.expected &&
        err.confirmedStarted === (tc.started ?? false),
    );
  }
});

test('HTTP starter routes strict/V2 starts and v3 schedules to -v2 bridge endpoints and fails closed on 404', async () => {
  const seenPaths: string[] = [];
  const starter = new HttpWorkflowStarter({
    url: 'http://bridge/',
    authSecret: 'secret',
    async fetch(url, init) {
      const request = new Request(url, init);
      const path = new URL(request.url).pathname;
      const body = await request.text();
      assert.ok(verifyInternalSignature(request.method, path, body, request.headers.get('x-archway-internal-signature'), 'secret'));
      seenPaths.push(path);
      if (path === '/workflows/start-sync-v2') {
        return Response.json({
          workflowId: 'wf-sync-v2',
          runId: 'run-sync-v2',
          alreadyExists: false,
          response: { status: 200, headers: {}, body: { ok: true } },
        });
      }
      if (path === '/workflows/start-v2') {
        return Response.json({ workflowId: 'wf-v2', runId: 'run-v2', alreadyExists: false });
      }
      return new Response(null, { status: 204 });
    },
  });
  await starter.startWorkflow({
    orgId: 'org', workflowId: 'wf-v2', flowId: 'flow', flowSlug: 'slug',
    flowVersionId: 'v1', runRecordId: 'rec', triggerEventId: 'evt', event: {}, strictHttpV1: true,
  });
  await starter.startSyncWebhook({
    orgId: 'org', workflowId: 'wf-sync-v2', flowId: 'flow', flowSlug: 'slug',
    flowVersionId: 'v1', runRecordId: 'rec', triggerEventId: 'evt', event: {},
    definition: { nodes: [{ id: 'h', type: 'http_request', pagination: { mode: 'link_header' } }] },
  });
  await starter.syncSchedule({ orgId: 'org', scheduleId: 'sched-v3', actionVersion: 3 });
  await starter.syncSchedule({ orgId: 'org', scheduleId: 'poll.orders', actionVersion: 2 });
  await starter.syncSchedule({
    orgId: 'org',
    scheduleId: 'poll.bracket',
    actionVersion: 1,
    definition: {
      trigger: { type: 'poll', source: { kind: 'http_request', cursorQueryParam: 'page[after]' } },
      nodes: [],
    },
  });
  await starter.syncSchedule({
    orgId: 'org',
    scheduleId: 'sched-exec-id',
    actionVersion: 2,
    definition: {
      trigger: { id: 't', type: 'schedule' },
      nodes: [
        {
          id: 'send',
          type: 'http_request',
          method: 'POST',
          url: 'https://api.example.test/send',
          idempotencyKey: { $expr: "concat('main:send:', trigger.executionId)" },
        },
      ],
    },
  });
  await starter.syncSchedule({
    orgId: 'org',
    scheduleId: 'sched-blank-sub',
    actionVersion: 2,
    definition: {
      trigger: { id: 't', type: 'schedule' },
      nodes: [
        {
          id: 'sub',
          type: 'subflow',
          flowSlug: '   ',
          slug: 'child-flow',
          flowVersionId: 'v1',
        },
      ],
    },
  });
  assert.deepEqual(seenPaths, [
    '/workflows/start-v2',
    '/workflows/start-sync-v2',
    '/schedules/sync-v2',
    '/schedules/sync-v2',
    '/schedules/sync-v2',
    '/schedules/sync-v2',
    '/schedules/sync-v2',
  ]);

  // Explicit legacy actionVersion=2 is preserved on /schedules/sync so the bridge distinguishes rollback from legacy replicas
  let legacyScheduleBody = '';
  const legacySchedStarter = new HttpWorkflowStarter({
    url: 'http://bridge/',
    authSecret: 'secret',
    async fetch(url, init) {
      const request = new Request(url, init);
      assert.equal(new URL(request.url).pathname, '/schedules/sync');
      legacyScheduleBody = await request.text();
      return new Response(null, { status: 204 });
    },
  });
  await legacySchedStarter.syncSchedule({
    orgId: 'org',
    scheduleId: 'sched-rollback',
    actionVersion: 2,
    definition: { trigger: { id: 't', type: 'schedule' }, nodes: [{ id: 'n', type: 'noop' }] },
  });
  assert.equal((JSON.parse(legacyScheduleBody) as { actionVersion?: number }).actionVersion, 2);

  // Legacy strictHttpV1: false omits strictHttpV1 from wire payload so old bridges see legacy shape
  let legacyBody = '';
  const legacyStarter = new HttpWorkflowStarter({
    url: 'http://bridge/',
    authSecret: 'secret',
    async fetch(url, init) {
      const request = new Request(url, init);
      assert.equal(new URL(request.url).pathname, '/workflows/start');
      legacyBody = await request.text();
      return Response.json({ workflowId: 'wf-leg', runId: 'run-leg', alreadyExists: false });
    },
  });
  await legacyStarter.startWorkflow({
    orgId: 'org', workflowId: 'wf-leg', flowId: 'flow', flowSlug: 'slug',
    flowVersionId: 'v1', runRecordId: 'rec', triggerEventId: 'evt', event: {}, strictHttpV1: false,
  });
  assert.equal(Object.hasOwn(JSON.parse(legacyBody) as Record<string, unknown>, 'strictHttpV1'), false);

  const oldBridgeStarter = new HttpWorkflowStarter({
    url: 'http://bridge/',
    authSecret: 'secret',
    async fetch() { return new Response('not found', { status: 404 }); },
  });
  await assert.rejects(
    oldBridgeStarter.startWorkflow({
      orgId: 'org', workflowId: 'wf-old', flowId: 'flow', flowSlug: 'slug',
      flowVersionId: 'v1', runRecordId: 'rec', triggerEventId: 'evt', event: {}, strictHttpV1: true,
    }),
    (err: unknown) =>
      err instanceof WorkflowBridgeError &&
      err.status === 404 &&
      err.confirmedNotStarted === true &&
      err.confirmedStarted === false,
  );
});
