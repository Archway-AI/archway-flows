import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import { canonicalDigest, canonicalizeJson, sha256Hex } from '@archwayai/flows-config';
import { callbackPayloadSha256, encryptCallbackSecret } from '../dist/agent-callbacks.js';
import { createAgentCallbackDispatcher } from '../dist/agent-callback-dispatcher.js';
import { PROVENANCE_MAX_CALLBACKS, verifyRunProvenanceBundle } from '@archwayai/flows-extensions';
import { createApp, createStaticTokenAuthResolver, TenantRateLimiter, type ApiDependencies } from '../dist/index.js';

type Row = Record<string, any>;

const pinA = `sha256:${'a'.repeat(64)}`;
const pinB = `sha256:${'b'.repeat(64)}`;
const signingMaterial = 'api-provenance-signing-key-material-01';

function routerDefinition(threshold: number): Row {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'order-router',
    title: 'Order router',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } },
      { id: 'is_big', type: 'branch', condition: { op: 'gte', path: 'steps.lookup.output.total', value: threshold } },
      {
        id: 'notify',
        type: 'connect_tool',
        tool: 'slack_post',
        schemaHash: pinB,
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('n-', trigger.order_id)" },
        args: { text: 'big order' },
      },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'lookup' },
      { from: 'lookup', port: 'out', to: 'is_big' },
      { from: 'is_big', port: 'true', to: 'notify' },
      { from: 'is_big', port: 'false', to: 'done' },
      { from: 'notify', port: 'out', to: 'done' },
    ],
  };
}

const contentHash = (definition: unknown) => sha256Hex(canonicalizeJson(definition));

function flowDef(slug: string, nodes: Row[], edges: Row[]): Row {
  return {
    schema: 'archway.flows.definition.v1',
    slug,
    title: slug,
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes,
    edges,
  };
}

const writeNode = (id: string): Row => ({
  id,
  type: 'connect_tool',
  tool: 'slack_post',
  schemaHash: pinB,
  sideEffects: 'non_idempotent',
  idempotencyKey: { $expr: "concat('k-', trigger.id)" },
  args: { text: 'hello' },
});

const httpDef = (slug: string, url: string): Row =>
  flowDef(
    slug,
    [
      { id: 'fetch', type: 'http_request', method: 'GET', url, headers: { Authorization: { $secretRef: 'env:ORDERS_TOKEN', prefix: 'Bearer ' } } },
      { id: 'done', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'fetch' },
      { from: 'fetch', port: 'out', to: 'done' },
    ],
  );

const branchFixDef = (slug: string, condition: unknown): Row =>
  flowDef(
    slug,
    [
      { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } },
      { id: 'check', type: 'branch', condition },
      { id: 'done', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'lookup' },
      { from: 'lookup', port: 'out', to: 'check' },
      { from: 'check', port: 'true', to: 'done' },
      { from: 'check', port: 'false', to: 'done' },
    ],
  );

const loopDef = (slug: string): Row =>
  flowDef(
    slug,
    [
      { id: 'each', type: 'for_each', items: { $expr: 'trigger.items' }, body: [{ id: 'note', type: 'noop' }] },
      { id: 'done', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'each' },
      { from: 'each', port: 'after_loop', to: 'done' },
    ],
  );

const subflowParent = (slug: string, subflow: Row): Row =>
  flowDef(
    slug,
    [
      { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } },
      { id: 'child', ...subflow },
      { id: 'done', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'lookup' },
      { from: 'lookup', port: 'out', to: 'child' },
      { from: 'child', port: 'out', to: 'done' },
    ],
  );

const deliveredPayload = {
  event: 'run.completed',
  delivery_id: 'cbdel_sent_2',
  timestamp: 1_796_000_000,
  org_id: 'org_a',
  run_id: 'run_2',
  status: 'succeeded',
};

function seedStore() {
  const v1 = routerDefinition(1000);
  const v2 = routerDefinition(100);
  const step = (org: string, run: string, node: string, minute: number, extra: Row = {}): Row => ({
    id: `${run}_${node}`,
    org_id: org,
    run_record_id: run,
    node_id: node,
    attempt: 1,
    status: 'succeeded',
    input_sha256: null,
    output_sha256: null,
    output_json: { ok: true },
    ledger_action_id: null,
    ledger_receipt_id: null,
    error_summary: null,
    started_at: new Date(Date.UTC(2026, 11, 1, 10, minute, 0)),
    finished_at: new Date(Date.UTC(2026, 11, 1, 10, minute, 30)),
    ...extra,
  });
  const run = (org: string, id: string, flowId: string, versionId: string, status: string, day: number, trigger: Row): Row => ({
    id,
    org_id: org,
    flow_id: flowId,
    flow_version_id: versionId,
    workflow_id: `wf_${id}`,
    run_id: `temporal_${id}`,
    status,
    trigger_event_id: null,
    trigger_payload_json: trigger,
    started_at: new Date(Date.UTC(2026, 11, day, 10, 0, 0)),
    finished_at: new Date(Date.UTC(2026, 11, day, 10, 5, 0)),
    error_summary: status === 'failed' ? 'UPSTREAM_TIMEOUT' : null,
    is_embedded_child: false,
  });
  const hv1 = httpDef('http-flow', 'https://api.example.test/orders/1');
  const bf1 = branchFixDef('branch-fix', { $expr: 'steps.lookup.output.total' });
  const bf2 = branchFixDef('branch-fix', { op: 'gte', path: 'steps.lookup.output.total', value: 1 });
  const lp1 = loopDef('loop-flow');
  const childDef = flowDef('child-flow', [writeNode('inner_write')], [{ from: 'start', port: 'out', to: 'inner_write' }]);
  const tieDef = flowDef(
    'tie-flow',
    [{ id: 'z_transform', type: 'transform', output: { x: 1 } }, { id: 'a_done', type: 'noop' }],
    [{ from: 'start', port: 'out', to: 'z_transform' }, { from: 'z_transform', port: 'out', to: 'a_done' }],
  );
  const cycleDef = flowDef('cycle-flow', [{ id: 'again', type: 'subflow', flowSlug: 'cycle-flow', flowVersionId: 'ver_cycle' }], [{ from: 'start', port: 'out', to: 'again' }]);
  return {
    flows: [
      { id: 'flow_h', org_id: 'org_a', slug: 'http-flow', title: 'Http flow', status: 'active', active_version_id: 'ver_h1' },
      { id: 'flow_bf', org_id: 'org_a', slug: 'branch-fix', title: 'Branch fix', status: 'active', active_version_id: 'ver_bf1' },
      { id: 'flow_lp', org_id: 'org_a', slug: 'loop-flow', title: 'Loop flow', status: 'active', active_version_id: 'ver_lp1' },
      { id: 'flow_child', org_id: 'org_a', slug: 'child-flow', title: 'Child flow', status: 'active', active_version_id: 'ver_child' },
      { id: 'flow_tie', org_id: 'org_a', slug: 'tie-flow', title: 'Tie flow', status: 'active', active_version_id: 'ver_tie' },
      { id: 'flow_cycle', org_id: 'org_a', slug: 'cycle-flow', title: 'Cycle flow', status: 'active', active_version_id: 'ver_cycle' },
      { id: 'flow_1', org_id: 'org_a', slug: 'order-router', title: 'Order router', status: 'active', active_version_id: 'ver_1' },
      { id: 'flow_b', org_id: 'org_b', slug: 'order-router', title: 'Order router', status: 'active', active_version_id: 'ver_b1' },
    ] as Row[],
    versions: [
      { id: 'ver_h1', org_id: 'org_a', flow_id: 'flow_h', version_num: 1, definition_json: hv1, content_sha256: contentHash(hv1) },
      { id: 'ver_bf1', org_id: 'org_a', flow_id: 'flow_bf', version_num: 1, definition_json: bf1, content_sha256: contentHash(bf1) },
      { id: 'ver_bf2', org_id: 'org_a', flow_id: 'flow_bf', version_num: 2, definition_json: bf2, content_sha256: contentHash(bf2) },
      { id: 'ver_lp1', org_id: 'org_a', flow_id: 'flow_lp', version_num: 1, definition_json: lp1, content_sha256: contentHash(lp1) },
      { id: 'ver_child', org_id: 'org_a', flow_id: 'flow_child', version_num: 1, definition_json: childDef, content_sha256: contentHash(childDef) },
      { id: 'ver_cycle', org_id: 'org_a', flow_id: 'flow_cycle', version_num: 1, definition_json: cycleDef, content_sha256: contentHash(cycleDef) },
      { id: 'ver_tie', org_id: 'org_a', flow_id: 'flow_tie', version_num: 1, definition_json: tieDef, content_sha256: contentHash(tieDef) },
      { id: 'ver_1', org_id: 'org_a', flow_id: 'flow_1', version_num: 1, definition_json: v1, content_sha256: contentHash(v1) },
      { id: 'ver_2', org_id: 'org_a', flow_id: 'flow_1', version_num: 2, definition_json: v2, content_sha256: contentHash(v2) },
      { id: 'ver_bad', org_id: 'org_a', flow_id: 'flow_1', version_num: 3, definition_json: v1, content_sha256: 'f'.repeat(64) },
      { id: 'ver_b1', org_id: 'org_b', flow_id: 'flow_b', version_num: 1, definition_json: v1, content_sha256: contentHash(v1) },
    ] as Row[],
    runs: [
      run('org_a', 'run_1', 'flow_1', 'ver_1', 'succeeded', 1, { order_id: 'o_small' }),
      run('org_a', 'run_2', 'flow_1', 'ver_1', 'succeeded', 2, { order_id: 'o_large' }),
      run('org_a', 'run_3', 'flow_1', 'ver_1', 'failed', 3, { order_id: 'o_timeout' }),
      { ...run('org_a', 'run_bad', 'flow_1', 'ver_bad', 'succeeded', 1, { order_id: 'o_bad' }), started_at: new Date(Date.UTC(2026, 10, 1)) },
      { ...run('org_a', 'run_child', 'flow_1', 'ver_1', 'succeeded', 6, { order_id: 'o_child' }), is_embedded_child: true },
      run('org_a', 'run_h1', 'flow_h', 'ver_h1', 'succeeded', 10, {}),
      run('org_a', 'run_bf1', 'flow_bf', 'ver_bf1', 'failed', 11, { order_id: 'o_bf' }),
      run('org_a', 'run_lp1', 'flow_lp', 'ver_lp1', 'succeeded', 12, { items: [1, 2] }),
      run('org_a', 'run_tie1', 'flow_tie', 'ver_tie', 'succeeded', 13, {}),
      run('org_b', 'run_b1', 'flow_b', 'ver_b1', 'succeeded', 4, { order_id: 'o_other_tenant' }),
    ] as Row[],
    steps: [
      step('org_a', 'run_1', 'lookup', 0, { output_json: { total: 500 }, output_sha256: canonicalDigest('archway.flows.output.v1', { total: 500 }) }),
      step('org_a', 'run_1', 'is_big', 1, { output_json: { result: false } }),
      step('org_a', 'run_1', 'done', 2),
      step('org_a', 'run_2', 'lookup', 0, { output_json: { total: 5000 }, output_sha256: canonicalDigest('archway.flows.output.v1', { total: 5000 }), input_sha256: 'c'.repeat(64) }),
      step('org_a', 'run_2', 'is_big', 1, { output_json: { result: true } }),
      step('org_a', 'run_2', 'notify', 2, { output_sha256: `sha256:${'d'.repeat(64)}`, output_json: null, ledger_action_id: 'act_notify_2', ledger_receipt_id: 'rcpt_notify_2' }),
      step('org_a', 'run_2', 'done', 3),
      step('org_a', 'run_3', 'lookup', 0, { status: 'failed', output_json: null, error_summary: 'UPSTREAM_TIMEOUT' }),
      step('org_b', 'run_b1', 'lookup', 0, { output_json: { total: 9000 }, output_sha256: canonicalDigest('archway.flows.output.v1', { total: 9000 }) }),
      step('org_a', 'run_child', 'lookup', 0, { output_json: { total: 1 }, output_sha256: canonicalDigest('archway.flows.output.v1', { total: 1 }) }),
      step('org_a', 'run_h1', 'fetch', 0, { output_json: { status: 200, body: { total: 5 } }, output_sha256: canonicalDigest('archway.flows.output.v1', { status: 200, body: { total: 5 } }) }),
      step('org_a', 'run_h1', 'done', 1),
      step('org_a', 'run_bf1', 'lookup', 0, { output_json: { total: 5 }, output_sha256: canonicalDigest('archway.flows.output.v1', { total: 5 }) }),
      step('org_a', 'run_bf1', 'check', 1, { status: 'failed', output_json: null, error_summary: 'EXPECTED_BOOLEAN' }),
      step('org_a', 'run_lp1', 'each', 0, { output_json: { count: 2 } }),
      step('org_a', 'run_lp1', 'done', 1),
      step('org_a', 'run_tie1', 'a_done', 0),
      step('org_a', 'run_tie1', 'z_transform', 0),
    ] as Row[],
    deliveredAudit: [
      { org_id: 'org_a', id: 'aud_cb_sent_2', resource_id: 'run_2', created_at: new Date(Date.UTC(2026, 11, 2, 10, 6)), metadata_json: { delivery_id: 'cbdel_sent_2', callback_id: 'cb_1', event: 'run.completed', payload_sha256: callbackPayloadSha256(deliveredPayload), delivered_at: '2026-12-02T10:06:00.000Z' } },
    ] as Row[],
    replayAuditLog: [] as Row[],
    mcpModeAudit: [] as Row[],
    dedupe: [
      {
        org_id: 'org_a',
        scope: '_agent_cb_sent',
        dedupe_key: 'cb_1:v1:run_2:run.completed',
        metadata_json: { callback_id: 'cb_1', event: 'run.completed', attempts: 1, delivery_id: 'cbdel_sent_2', payload_sha256: callbackPayloadSha256(deliveredPayload) },
        created_at: new Date(Date.UTC(2026, 11, 2, 10, 6)),
      },
      { org_id: 'org_a', scope: '_agent_cb_sent', dedupe_key: 'cb_2:v1:run_2:run.failed', metadata_json: { callback_id: 'cb_2', event: 'run.failed', dropped: true, reason: 'snapshot_blocked' }, created_at: new Date(Date.UTC(2026, 11, 2, 10, 7)) },
      { org_id: 'org_b', scope: '_agent_cb_sent', dedupe_key: 'cb_9:v1:run_2:run.completed', metadata_json: { callback_id: 'cb_9', event: 'run.completed' }, created_at: new Date(Date.UTC(2026, 11, 2, 10, 6)) },
    ] as Row[],
    kv: [
      { org_id: 'org_a', namespace: '_agent_cb_outbox', key: 'cb_1:v1:run_1:run.completed', value_json: { run_record_id: 'run_1', delivery_id: 'cbdel_pending_1', event: 'run.completed', payload_snapshot: { status: 'succeeded' } } },
      { org_id: 'org_a', namespace: '_agent_cb_outbox', key: 'cb_1:v1:run_2:run.completed', value_json: { run_record_id: 'run_2', delivery_id: 'cbdel_sent_2', event: 'run.completed', payload_snapshot: { status: 'succeeded' } } },
    ] as Row[],
    audit: [] as Row[],
    writes: [] as string[],
    txStatements: [] as string[],
    subflowQueries: 0,
  };
}

type Store = ReturnType<typeof seedStore>;

function byStart(a: Row, b: Row): number {
  return (a.started_at as Date).getTime() - (b.started_at as Date).getTime() || (a.attempt as number) - (b.attempt as number) || String(a.node_id).localeCompare(String(b.node_id));
}

function makePool(store: Store): Pool {
  const query = (org: string | null, rawSql: string, params: unknown[] = []): { rows: Row[] } => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    const scoped = <T extends Row>(rows: T[]) => rows.filter(row => row.org_id === org);
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) {
      store.txStatements.push(sql);
      return { rows: [] };
    }
    if (sql.startsWith("SELECT set_config('app.org_id'")) return { rows: [] };
    if (sql.startsWith('INSERT INTO fl_audit_log')) {
      const [id, orgId, actorId, actorRole, action, resourceType, resourceId, summary, metadata] = params as string[];
      store.audit.push({ id, orgId, actorId, actorRole, action, resourceType, resourceId, summary, metadata: typeof metadata === 'string' ? JSON.parse(metadata) : metadata });
      return { rows: [] };
    }
    if (/^(INSERT|UPDATE|DELETE)/i.test(sql)) {
      store.writes.push(sql);
      return { rows: [] };
    }
    if (sql.startsWith('SELECT r.id,r.org_id,r.flow_id,f.slug AS flow_slug')) {
      const key = params[0];
      const column = sql.includes('WHERE r.run_id=$1') ? 'run_id' : 'id';
      const rows = scoped(store.runs)
        .filter(run => run[column] === key)
        .map(run => ({ ...run, flow_slug: store.flows.find(flow => flow.id === run.flow_id && flow.org_id === run.org_id)?.slug, sync_validation_marker: null }));
      return { rows: rows.slice(0, 1) };
    }
    if (sql.startsWith('WITH src AS') && sql.includes('AS effective_trigger')) {
      assert.ok(
        sql.includes('fl_audit_log') &&
          sql.includes("action = 'run.replayed'") &&
          sql.includes("resource_type = 'run'") &&
          sql.includes('ORDER BY a.created_at DESC, a.id DESC') &&
          sql.includes('jsonb_strip_nulls(jsonb_build_object('),
      );
      const found = scoped(store.runs).find(run => run.id === params[1]);
      if (!found) return { rows: [] };
      const replayRows = scoped(store.replayAuditLog)
        .filter(row => row.resource_id === found.id)
        .sort((a, b) => {
          const atA = a.created_at instanceof Date ? a.created_at.getTime() : 0;
          const atB = b.created_at instanceof Date ? b.created_at.getTime() : 0;
          if (atA !== atB) return atB - atA;
          return String(b.id ?? '').localeCompare(String(a.id ?? ''));
        });
      const latestReplay = replayRows[0] ?? null;
      const isReplayRun = latestReplay !== null;
      const childNs = String(params[6] ?? '_child_subflow_run');
      const isChildSubflow =
        scoped(store.kv).some(row => row.namespace === childNs && row.key === found.id) ||
        (typeof found.workflow_id === 'string' &&
          found.workflow_id.endsWith(':subflow') &&
          typeof found.trigger_event_id === 'string' &&
          scoped(store.runs).some(
            p => p.id === found.trigger_event_id && found.workflow_id.startsWith(`${p.workflow_id}:`),
          ));
      const rawTrigger = found.trigger_payload_json;
      const hasReplayAudit =
        isReplayRun &&
        rawTrigger !== null &&
        typeof rawTrigger === 'object' &&
        !Array.isArray(rawTrigger) &&
        rawTrigger._replayAudit !== null &&
        typeof rawTrigger._replayAudit === 'object' &&
        !Array.isArray(rawTrigger._replayAudit) &&
        typeof rawTrigger._replayAudit.sourceRunId === 'string' &&
        typeof rawTrigger._replayAudit.fromNodeId === 'string';
      let effectiveTrigger: unknown = rawTrigger ?? null;
      let replayAuditJson: unknown = null;
      let replayAuditOversized = false;
      if (hasReplayAudit) {
        const copy = { ...(rawTrigger as Row) };
        const audit = copy._replayAudit;
        delete copy._replayAudit;
        effectiveTrigger = copy;
        const auditBytes = Buffer.byteLength(JSON.stringify(audit));
        replayAuditOversized = auditBytes > Number(params[3]);
        replayAuditJson = replayAuditOversized ? null : audit;
      }
      let replayAuditMeta: unknown = null;
      let capturedStepsSmall: unknown = null;
      if (
        isReplayRun &&
        latestReplay.metadata_json !== undefined &&
        latestReplay.metadata_json !== null &&
        typeof latestReplay.metadata_json === 'object' &&
        !Array.isArray(latestReplay.metadata_json)
      ) {
        const projected: Row = {};
        for (const k of [
          'source_run_id',
          'sourceRunId',
          'from_node_id',
          'fromNodeId',
          'override_policy',
          'overridePolicy',
          'blocked_nodes',
          'blockedNodes',
          'snapshot_cutoff_iso',
          'snapshotCutoffIso',
          'seeded_steps_sha256',
          'seededStepsSha256',
          'seeded_steps_digest_encoding',
          'seededStepsDigestEncoding',
        ]) {
          const val = (latestReplay.metadata_json as Row)[k];
          if (val !== undefined && val !== null) projected[k] = val;
        }
        const metaBytes = Buffer.byteLength(JSON.stringify(projected));
        if (metaBytes > Number(params[3])) {
          replayAuditOversized = true;
        } else {
          replayAuditMeta = projected;
        }
        const rawCap = (latestReplay.metadata_json as Row).captured_steps;
        if (rawCap !== null && rawCap !== undefined && typeof rawCap === 'object' && !Array.isArray(rawCap)) {
          const capText = JSON.stringify(rawCap);
          if (Buffer.byteLength(capText) <= Number(params[5] ?? 4096)) {
            capturedStepsSmall = rawCap;
          }
        }
      }
      const seedsNs = String(params[4] ?? '_replay_seeds');
      const seedsRow = isReplayRun
        ? scoped(store.kv).find(row => row.namespace === seedsNs && row.key === found.id)
        : undefined;
      let replaySeedsJson: unknown = null;
      let replaySeedsTextSha256: string | null = null;
      if (seedsRow && seedsRow.value_json !== null && seedsRow.value_json !== undefined) {
        const seedText = JSON.stringify(seedsRow.value_json);
        if (Buffer.byteLength(seedText) <= Number(params[2])) {
          replaySeedsJson = seedsRow.value_json;
        } else {
          replaySeedsTextSha256 = sha256Hex(seedText);
        }
      }
      const text = JSON.stringify(effectiveTrigger ?? null);
      const bytes = effectiveTrigger === null || effectiveTrigger === undefined ? 0 : Buffer.byteLength(text);
      const over = bytes > Number(params[2]);
      return {
        rows: [{
          trigger_bytes: bytes,
          trigger_payload_json: over ? null : effectiveTrigger ?? null,
          trigger_text_sha256: over ? sha256Hex(text) : null,
          replay_audit_json: replayAuditJson,
          replay_audit_oversized: replayAuditOversized,
          is_replay_run: isReplayRun,
          is_child_subflow: isChildSubflow,
          replay_actor_id: typeof latestReplay?.actor_id === 'string' ? latestReplay.actor_id : null,
          replay_actor_role: typeof latestReplay?.actor_role === 'string' ? latestReplay.actor_role : null,
          replay_audit_meta: replayAuditMeta,
          captured_steps_small: capturedStepsSmall,
          replay_seeds_json: replaySeedsJson,
          replay_seeds_text_sha256: replaySeedsTextSha256,
        }],
      };
    }
    if (sql.startsWith('SELECT id,definition_json,content_sha256 FROM fl_flow_versions WHERE org_id=$1 AND flow_id=$2 AND id=$3')) {
      return { rows: scoped(store.versions).filter(v => v.org_id === params[0] && v.flow_id === params[1] && v.id === params[2]) };
    }
    if (sql.startsWith('WITH base AS')) {
      assert.ok(sql.includes('node_id = ANY($6::text[])'));
      assert.ok(sql.includes('octet_length('));
      const cap = Number(params[2]);
      const budget = Number(params[4]);
      const approvalIds = new Set(Array.isArray(params[5]) ? (params[5] as string[]) : []);
      const approvalFieldMaxBytes = Number(params[6]);
      let cumulative = 0;
      const rows = scoped(store.steps)
        .filter(step => step.org_id === params[0] && step.run_record_id === params[1])
        .sort(byStart)
        .slice(0, Number(params[3]))
        .map(step => {
          const measured = step.output_sha256 === null && step.output_json !== null && step.output_json !== undefined;
          const text = measured ? JSON.stringify(step.output_json) : '';
          const bytes = measured ? Buffer.byteLength(text) : 0;
          if (measured && bytes <= cap) cumulative += bytes;
          const inline = measured && bytes <= cap && cumulative <= budget;
          const canExtractApproval =
            approvalIds.has(step.node_id) &&
            step.status === 'succeeded' &&
            step.output_json !== null &&
            typeof step.output_json === 'object' &&
            !Array.isArray(step.output_json);
          const boundedStr = (value: unknown): string | null =>
            typeof value === 'string' && Buffer.byteLength(value) <= approvalFieldMaxBytes ? value : null;
          const decision = canExtractApproval ? boundedStr(step.output_json.decision) : null;
          const warrantObj =
            canExtractApproval && step.output_json.warrant !== null && typeof step.output_json.warrant === 'object' && !Array.isArray(step.output_json.warrant)
              ? step.output_json.warrant
              : null;
          const warrantId = decision === 'approved' && warrantObj ? boundedStr(warrantObj.warrantId) : null;
          const outputActionId = canExtractApproval ? boundedStr(step.output_json.actionId) : null;
          const rawWarrantAction = warrantObj && Object.hasOwn(warrantObj, 'actionId') ? warrantObj.actionId : undefined;
          const warrantActionId = warrantObj ? boundedStr(rawWarrantAction) : null;
          const warrantActionInvalid =
            warrantObj !== null &&
            rawWarrantAction !== undefined &&
            (typeof rawWarrantAction !== 'string' || Buffer.byteLength(rawWarrantAction) > approvalFieldMaxBytes);
          return {
            ...step,
            warrant_id: warrantId,
            output_action_id: outputActionId,
            warrant_action_id: warrantActionId,
            warrant_action_id_invalid: warrantActionInvalid,
            output_json: inline ? step.output_json : null,
            output_text_sha256: measured && !inline ? sha256Hex(text) : null,
          };
        });
      return { rows };
    }
    if (sql.startsWith('SELECT source,ref,data,at FROM')) {
      assert.ok(
        sql.includes('fl_audit_log') &&
          sql.includes('fl_dedupe_keys') &&
          sql.includes('fl_state_kv') &&
          sql.includes("scope='_agent_cb_sent'") &&
          sql.includes("COALESCE(metadata_json->>'run_record_id', split_part(dedupe_key, ':', 3))=$3") &&
          sql.includes("namespace='_agent_cb_outbox'") &&
          sql.split('UNION ALL').length === 3,
      );
      const runId = String(params[2]);
      const audit = scoped(store.deliveredAudit)
        .filter(row => row.resource_id === runId)
        .map(row => ({ source: 'audit', rank: 0, ref: row.id, data: row.metadata_json, at: row.created_at }));
      const sent = scoped(store.dedupe)
        .filter(row => {
          if (row.scope !== '_agent_cb_sent') return false;
          const runFromMeta = row.metadata_json && typeof row.metadata_json.run_record_id === 'string' ? row.metadata_json.run_record_id : null;
          const runFromKey = String(row.dedupe_key).split(':')[2] ?? '';
          return (runFromMeta ?? runFromKey) === runId;
        })
        .map(row => ({ source: 'sent', rank: 1, ref: row.dedupe_key, data: row.metadata_json, at: row.created_at }));
      const pending = scoped(store.kv)
        .filter(row => row.namespace === '_agent_cb_outbox' && row.value_json?.run_record_id === runId)
        .map(row => ({ source: 'pending', rank: 2, ref: row.key, data: row.value_json, at: null }));
      return { rows: [...audit, ...sent, ...pending].sort((a, b) => (a.rank === b.rank ? (a.ref < b.ref ? -1 : 1) : a.rank - b.rank)).slice(0, Number(params[1])) };
    }
    if (sql.startsWith('SELECT id,slug FROM fl_flows WHERE org_id=$1 AND slug=$2')) {
      return { rows: scoped(store.flows).filter(flow => flow.org_id === params[0] && flow.slug === params[1]) };
    }
    if (sql.startsWith('SELECT key FROM fl_state_kv WHERE namespace=$1 AND key=$2 LIMIT 1')) {
      return { rows: scoped(store.kv).filter(row => row.namespace === params[0] && row.key === params[1]).slice(0, 1) };
    }
    if (sql.startsWith('SELECT id,definition_json,published_at FROM fl_flow_versions WHERE org_id=$1 AND flow_id=$2 AND id=$3')) {
      return { rows: scoped(store.versions).filter(v => v.org_id === params[0] && v.flow_id === params[1] && v.id === params[2]) };
    }
    if (sql.startsWith('SELECT id,definition_json FROM fl_flow_versions WHERE org_id=$1 AND flow_id=$2 AND id = ANY($3::text[])')) {
      const ids = params[2] as string[];
      return { rows: scoped(store.versions).filter(v => v.org_id === params[0] && v.flow_id === params[1] && ids.includes(v.id)) };
    }
    if (sql.startsWith('SELECT id,definition_json,published_at FROM fl_flow_versions WHERE org_id=$1 AND flow_id=$2 ORDER BY version_num DESC')) {
      const rows = scoped(store.versions).filter(v => v.org_id === params[0] && v.flow_id === params[1] && v.id !== 'ver_bad');
      return { rows: rows.sort((a, b) => b.version_num - a.version_num).slice(0, 1) };
    }
    if (sql.startsWith('SELECT v.definition_json FROM fl_flow_versions v JOIN fl_flows f')) {
      assert.ok(sql.includes('v.org_id=$3') && sql.includes('f.org_id=$3'));
      store.subflowQueries += 1;
      const flow = scoped(store.flows).find(f => f.org_id === params[2] && f.slug === params[0]);
      return { rows: scoped(store.versions).filter(v => flow && v.org_id === params[2] && v.flow_id === flow.id && v.id === params[1]) };
    }
    if (sql.startsWith('WITH masked AS')) {
      assert.ok(sql.includes('NOT COALESCE(r.is_embedded_child, FALSE)'));
      assert.ok(sql.includes('fl_audit_log') && sql.includes("action = 'run.replayed'") && sql.includes("resource_type = 'run'"));
      const ids = sql.includes('r.id = ANY($3::text[])') ? (params[2] as string[]) : null;
      const limit = Number(ids ? params[3] : params[2]);
      const namespace = ids ? params[4] : params[3];
      const nowSec = Number(ids ? params[5] : params[4]);
      const childNs = String(ids ? params[6] : params[5]);
      const terminal = ['succeeded', 'failed', 'cancelled', 'timed_out', 'start_failed'];
      const effective = (run: Row): { status: string; outputValidationFailed: boolean } => {
        if (run.status === 'failed' && (run.error_summary === 'output_rejected' || run.error_summary === 'output_validation_incomplete')) {
          return { status: 'failed', outputValidationFailed: true };
        }
        const marker = scoped(store.kv).find(row => row.namespace === namespace && row.key === run.id)?.value_json;
        if (run.status !== 'succeeded' || !marker) return { status: run.status, outputValidationFailed: false };
        if (marker.rejected === true) return { status: 'failed', outputValidationFailed: true };
        return Number(marker.lease_until ?? 0) > nowSec
          ? { status: 'running', outputValidationFailed: false }
          : { status: 'failed', outputValidationFailed: true };
      };
      const rows = scoped(store.runs)
        .filter(run => run.org_id === params[0] && run.flow_id === params[1] && run.id !== 'run_bad' && run.is_embedded_child !== true && (!ids || ids.includes(run.id)))
        .map((run): Row => {
          assert.ok(sql.includes('is_error_handler'));
          assert.ok(sql.includes('is_child_subflow'));
          assert.ok(sql.includes("action = 'run.triggered_by_agent'") && sql.includes('ORDER BY a.created_at DESC, a.id DESC'));
          const masked = effective(run);
          const isReplayRun = scoped(store.replayAuditLog).some(row => row.resource_id === run.id);
          const isChildSubflow =
            scoped(store.kv).some(row => row.namespace === childNs && row.key === run.id) ||
            (typeof run.workflow_id === 'string' &&
              run.workflow_id.endsWith(':subflow') &&
              typeof run.trigger_event_id === 'string' &&
              scoped(store.runs).some(
                p => p.id === run.trigger_event_id && run.workflow_id.startsWith(`${p.workflow_id}:`),
              ));
          const modeRows = scoped(store.mcpModeAudit)
            .filter(row => row.resource_id === run.id)
            .sort((a, b) => {
              const atA = a.created_at instanceof Date ? a.created_at.getTime() : 0;
              const atB = b.created_at instanceof Date ? b.created_at.getTime() : 0;
              if (atA !== atB) return atB - atA;
              return String(b.id ?? '').localeCompare(String(a.id ?? ''));
            });
          const modeRow = modeRows[0];
          return {
            ...run,
            status: masked.status,
            output_validation_failed: masked.outputValidationFailed,
            is_replay_run: isReplayRun,
            is_error_handler: run.is_error_handler === true,
            is_child_subflow: isChildSubflow,
            mcp_execution_mode: typeof modeRow?.mode === 'string' ? modeRow.mode : null,
          };
        })
        .filter(run => ids || !sql.includes("status IN ('succeeded','failed','cancelled','timed_out','start_failed')") || terminal.includes(run.status))
        .sort((a, b) => b.started_at.getTime() - a.started_at.getTime() || (a.id < b.id ? 1 : -1))
        .slice(0, limit)
        .map(run => ({ ...run, trigger_payload_oversized: run.force_oversized === true }));
      return { rows };
    }
    if (sql.startsWith('WITH windowed AS')) {
      const ids = params[1] as string[];
      const rnLimit = Number(params[2]);
      const out: Row[] = [];
      for (const runId of ids) {
        scoped(store.steps)
          .filter(step => step.run_record_id === runId)
          .sort(byStart)
          .slice(0, rnLimit)
          .forEach((step, index) => {
            const tooBig = step.output_json !== null && step.output_json !== undefined && Buffer.byteLength(JSON.stringify(step.output_json)) > Number(params[3]);
            out.push({
              ...step,
              rn: index + 1,
              output_externalized: step.output_blob_ref !== undefined && step.output_blob_ref !== null,
              output_json: tooBig ? null : step.output_json,
              output_truncated: tooBig,
              budget_exhausted: false,
            });
          });
      }
      return { rows: out };
    }
    return { rows: [] };
  };
  return {
    async connect() {
      let org: string | null = null;
      return {
        async query(sql: string, params?: unknown[]) {
          if (sql.startsWith("SELECT set_config('app.org_id'")) org = String(params?.[0]);
          return query(org, sql, params);
        },
        release() {},
      };
    },
    async query(sql: string, params?: unknown[]) {
      return query(null, sql, params);
    },
  } as unknown as Pool;
}

function makeApp(store: Store, extra: Partial<ApiDependencies> = {}) {
  return createApp({
    pool: makePool(store),
    authResolver: createStaticTokenAuthResolver({
      'admin-a': { orgId: 'org_a', actorId: 'actor_admin_a' },
      'editor-a': { orgId: 'org_a', actorId: 'actor_editor_a', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      'viewer-a': { orgId: 'org_a', actorId: 'actor_viewer_a', orgRole: 'viewer', scopes: ['flows:read'] },
      'admin-b': { orgId: 'org_b', actorId: 'actor_admin_b' },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'provenance-internal-test-secret',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('workflow start is not expected');
      },
    },
    ...extra,
  });
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function rpc(app: ReturnType<typeof makeApp>, token: string, name: string, args: Record<string, unknown>): Promise<any> {
  const res = await app.request('/v1/mcp/control-plane', {
    method: 'POST',
    headers: { ...auth(token), 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  assert.equal(res.status, 200);
  return res.json();
}

test('GET /v1/runs/:runId/bundle exports a tenant-scoped, secret-free provenance bundle that verifies offline', async () => {
  const store = seedStore();
  store.steps.find(s => s.id === 'run_2_lookup')!.output_sha256 = null;
  const app = makeApp(store);
  const res = await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-a') });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="run-run_2.provenance.json"');
  const body = (await res.json()) as { ok: boolean; bundle: any };
  assert.equal(body.ok, true);
  const bundle = body.bundle;
  const verified = verifyRunProvenanceBundle(JSON.parse(JSON.stringify(bundle)));
  assert.equal(verified.ok, true, JSON.stringify(verified.errors));
  assert.deepEqual(
    { stepCount: verified.summary.stepCount, actionCount: verified.summary.actionCount, warrantCount: verified.summary.warrantCount, receiptCount: verified.summary.receiptCount, callbackCount: verified.summary.callbackCount },
    { stepCount: 4, actionCount: 1, warrantCount: 0, receiptCount: 1, callbackCount: 2 },
  );
  assert.equal(bundle.orgId, 'org_a');
  assert.equal(bundle.flowSlug, 'order-router');
  assert.equal(bundle.flowVersionId, 'ver_1');
  assert.equal(bundle.workflowId, 'wf_run_2');
  assert.equal(bundle.definitionSha256, `sha256:${contentHash(routerDefinition(1000))}`);
  assert.equal(bundle.triggerPayloadSha256, `sha256:${sha256Hex(canonicalizeJson({ order_id: 'o_large' }))}`);
  assert.deepEqual(bundle.steps.map((s: any) => s.nodeId), ['lookup', 'is_big', 'notify', 'done']);
  assert.equal(bundle.steps[0].inputSha256, `sha256:${'c'.repeat(64)}`);
  assert.equal(bundle.steps[0].outputSha256, `sha256:${sha256Hex(canonicalizeJson({ total: 5000 }))}`);
  assert.equal(bundle.steps[0].nodeType, 'query');
  assert.equal(bundle.steps[2].actionId, 'act_notify_2');
  assert.equal(bundle.steps[2].warrantId, undefined);
  assert.equal(bundle.steps[2].receiptHash, `sha256:${sha256Hex('rcpt_notify_2')}`);
  assert.equal(bundle.steps[2].outputSha256, `sha256:${'d'.repeat(64)}`);
  assert.deepEqual(bundle.connectToolPins.map((p: any) => p.nodeId), ['lookup', 'notify']);
  assert.equal(bundle.callbacks[0].status, 'delivered');
  assert.equal(bundle.callbacks[0].eventType, 'run.completed');
  assert.equal(bundle.callbacks[0].deliveryId, 'cbdel_sent_2');
  assert.equal(bundle.callbacks[0].payloadSha256, callbackPayloadSha256(deliveredPayload));
  assert.notEqual(bundle.callbacks[0].payloadSha256, `sha256:${sha256Hex(canonicalizeJson({ callback_id: 'cb_1', event: 'run.completed', attempts: 1 }))}`);
  assert.equal(bundle.callbacks.length, 2);
  assert.equal(bundle.callbacks[1].status, 'dropped');
  assert.equal(bundle.callbacks[1].deliveryId, `legacy:${sha256Hex('sent:cb_2:v1:run_2:run.failed').slice(0, 32)}`);
  const serialized = JSON.stringify(bundle);
  for (const raw of ['o_large', 'rcpt_notify_2', '"total"', 'big order', 'cb_9']) assert.ok(!serialized.includes(raw), raw);

  const viewer = await app.request('/v1/runs/temporal_run_2/bundle', { headers: auth('viewer-a') });
  assert.equal(viewer.status, 200);
  assert.equal(((await viewer.json()) as any).bundle.bundleDigest, bundle.bundleDigest);

  const pending = (await (await app.request('/v1/runs/run_1/bundle', { headers: auth('admin-a') })).json()) as any;
  assert.deepEqual(pending.bundle.callbacks.map((cb: any) => [cb.deliveryId, cb.status, cb.deliveredAt]), [['cbdel_pending_1', 'pending', null]]);
  assert.equal(pending.bundle.callbacks[0].payloadSha256, null);
  assert.equal(pending.bundle.callbacks[0].deliveredAt, null);
  assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(pending.bundle))).ok, true);

  const embedded = await app.request('/v1/runs/run_child/bundle', { headers: auth('admin-a') });
  assert.equal(embedded.status, 409);
  assert.deepEqual(await embedded.json(), { ok: false, error: 'embedded_child_run_unsupported' });
  const embeddedMcp = await rpc(app, 'admin-a', 'archway_flows_export_bundle', { runId: 'run_child' });
  assert.equal(embeddedMcp.result.isError, true);
  assert.equal(embeddedMcp.result.structuredContent.error, 'embedded_child_run_unsupported');

  const crossTenant = await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-b') });
  assert.equal(crossTenant.status, 404);
  assert.deepEqual(await crossTenant.json(), { ok: false, error: 'not_found' });
  assert.equal((await app.request('/v1/runs/run_missing/bundle', { headers: auth('admin-a') })).status, 404);
  assert.equal((await app.request('/v1/runs/run%20bad/bundle', { headers: auth('admin-a') })).status, 404);
  assert.equal((await app.request('/v1/runs/run_2/bundle')).status, 401);

  const mismatch = await app.request('/v1/runs/run_bad/bundle', { headers: auth('admin-a') });
  assert.equal(mismatch.status, 500);
  assert.deepEqual(await mismatch.json(), { ok: false, error: 'bundle_verification_failed' });
  assert.deepEqual(store.writes, []);
});

test('signed bundle export and archway_flows_export_bundle MCP tool verify offline with tenant isolation', async () => {
  const store = seedStore();
  const app = makeApp(store, { provenanceSigningKey: { keyId: 'audit-2026', secret: signingMaterial } });
  const signed = (await (await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-a') })).json()) as any;
  assert.equal(signed.bundle.signature.keyId, 'audit-2026');
  const result = verifyRunProvenanceBundle(signed.bundle, { hmacKey: signingMaterial, expectedKeyId: 'audit-2026' });
  assert.equal(result.ok, true);
  assert.equal(result.summary.signatureVerified, true);
  assert.equal(verifyRunProvenanceBundle(signed.bundle, { hmacKey: 'api-provenance-signing-key-material-02' }).ok, false);

  const mcp = await rpc(app, 'viewer-a', 'archway_flows_export_bundle', { runId: 'run_2' });
  assert.equal(mcp.result.isError, false);
  assert.equal(mcp.result.structuredContent.ok, true);
  assert.equal(mcp.result.structuredContent.bundle.bundleDigest, signed.bundle.bundleDigest);
  assert.equal(mcp.result.structuredContent.verification.signatureVerified, true);
  assert.equal(verifyRunProvenanceBundle(mcp.result.structuredContent.bundle, { hmacKey: signingMaterial }).ok, true);

  const crossTenant = await rpc(app, 'admin-b', 'archway_flows_export_bundle', { runId: 'run_2' });
  assert.equal(crossTenant.result.isError, true);
  assert.equal(crossTenant.result.structuredContent.error, 'not_found');
  const invalid = await rpc(app, 'admin-a', 'archway_flows_export_bundle', { runId: 'run_2', extra: true });
  assert.equal(invalid.error.code, -32602);
  assert.deepEqual(store.writes, []);
});

test('POST /v1/flows/:slug/shadow-replay diffs routes, counts blocked writes and records an audit event with zero external writes', async () => {
  const store = seedStore();
  const app = makeApp(store);
  const post = (token: string, body: unknown, slug = 'order-router') =>
    app.request(`/v1/flows/${slug}/shadow-replay`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  const res = await post('editor-a', {});
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.ok, true);
  assert.equal(body.flowSlug, 'order-router');
  assert.equal(body.zeroExternalWritesVerified, true);
  assert.equal(body.candidateSource, 'latest');
  assert.equal(body.candidateVersionId, 'ver_2');
  assert.equal(body.candidateDefinitionSha256, `sha256:${contentHash(routerDefinition(100))}`);
  assert.deepEqual(body.summary, { totalReplayed: 3, matchingRoutes: 1, divergedRoutes: 2, newErrors: 0, resolvedErrors: 0, inconclusiveRuns: 3, totalBlockedExternalWrites: 2 });
  assert.deepEqual(body.results.map((r: any) => r.runId), ['run_3', 'run_2', 'run_1']);
  const [run3, run2, run1] = body.results;
  assert.deepEqual(run1.branchRouteDiff, {
    historicalNodes: ['lookup', 'is_big', 'done'],
    candidateNodes: ['lookup', 'is_big', 'notify', 'done'],
    addedNodes: ['notify'],
    removedNodes: [],
    divergedAtNodeId: 'notify',
    routesMatch: false,
  });
  assert.deepEqual(run1.predictedSideEffects, [
    { nodeId: 'notify', nodeType: 'connect_tool', tool: 'slack_post', sideEffects: 'non_idempotent', wouldExecuteWrite: true, executed: false, count: 1 },
  ]);
  assert.deepEqual(run1.seededReadOnlyNodes, ['lookup']);
  assert.equal(run1.executedExternalWrites, 0);
  assert.equal(run2.branchRouteDiff.routesMatch, true);
  assert.equal(run2.blockedExternalWrites, 1);
  assert.deepEqual(run3.statusDiff, { historicalStatus: 'failed', candidateStatus: 'succeeded', newError: false, resolvedError: false, candidateErrors: [] });
  assert.equal(run3.inconclusive, true);
  assert.deepEqual(run3.inconclusiveReasons, ['UNVERIFIED_READ:lookup']);
  assert.equal(run1.inconclusive, true);
  assert.deepEqual(run1.inconclusiveReasons, ['SIMULATED_EXTERNAL_RESULT:notify', 'CONNECT_WRITE_PREFLIGHT_NOT_SIMULATED:notify']);
  assert.deepEqual(run2.inconclusiveReasons, ['SIMULATED_EXTERNAL_RESULT:notify', 'CONNECT_WRITE_PREFLIGHT_NOT_SIMULATED:notify']);
  assert.equal(run1.incompleteHistory, false);
  assert.deepEqual(run3.branchRouteDiff.addedNodes, ['is_big', 'done']);
  assert.deepEqual(run3.seededReadOnlyNodes, []);
  assert.equal(run3.blockedExternalWrites, 0);
  assert.ok(!JSON.stringify(body).includes('o_large'));
  assert.deepEqual(store.writes, []);
  assert.equal(store.audit.length, 1);
  assert.equal(store.audit[0]!.action, 'flow.shadow_replayed');
  assert.equal(store.audit[0]!.orgId, 'org_a');
  assert.equal(store.audit[0]!.resourceId, 'order-router');
  assert.equal(store.audit[0]!.metadata.total_replayed, 3);
  assert.equal(store.audit[0]!.metadata.blocked_external_writes, 2);
  assert.equal(store.audit[0]!.metadata.resolved_errors, 0);
  assert.equal(store.audit[0]!.metadata.inconclusive_runs, 3);
  assert.equal(store.audit[0]!.metadata.zero_external_writes_verified, true);
  assert.deepEqual(store.audit[0]!.metadata.run_ids, ['run_3', 'run_2', 'run_1']);

  const pinnedVersion = (await (await post('editor-a', { versionId: 'ver_1', runIds: ['run_1', 'run_b1'] })).json()) as any;
  assert.equal(pinnedVersion.candidateSource, 'version');
  assert.deepEqual(pinnedVersion.results.map((r: any) => r.runId), ['run_1']);
  assert.equal(pinnedVersion.results[0].branchRouteDiff.routesMatch, true);
  assert.equal(pinnedVersion.summary.totalBlockedExternalWrites, 0);

  const draft = routerDefinition(100);
  draft.nodes = draft.nodes.filter((node: Row) => node.id !== 'notify');
  draft.edges = draft.edges.filter((edge: Row) => edge.from !== 'notify' && edge.to !== 'notify').concat([{ from: 'is_big', port: 'true', to: 'done' }]);
  const draftRes = (await (await post('editor-a', { definition: draft, limit: 2 })).json()) as any;
  assert.equal(draftRes.candidateSource, 'draft');
  assert.deepEqual(draftRes.results.map((r: any) => r.runId), ['run_3', 'run_2']);
  assert.deepEqual(draftRes.results[1].branchRouteDiff.removedNodes, ['notify']);
  assert.equal(draftRes.summary.totalBlockedExternalWrites, 0);
  assert.equal(store.audit.length, 3);
  assert.equal(store.audit[2]!.metadata.candidate_source, 'draft');

  const tenantB = (await (await post('admin-b', {})).json()) as any;
  assert.deepEqual(tenantB.results.map((r: any) => r.runId), ['run_b1']);
  assert.equal((await post('admin-b', { versionId: 'ver_1' })).status, 404);
  const tenantBForeignRun = (await (await post('admin-b', { runIds: ['run_1'] })).json()) as any;
  assert.equal(tenantBForeignRun.summary.totalReplayed, 0);
  assert.deepEqual(store.writes, []);
});

test('shadow replay rejects invalid requests, enforces write permission and works over MCP', async () => {
  const store = seedStore();
  const app = makeApp(store);
  const post = (token: string, body: unknown, slug = 'order-router') =>
    app.request(`/v1/flows/${slug}/shadow-replay`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const expectError = async (token: string, body: unknown, status: number, error: string, slug?: string) => {
    const res = await post(token, body, slug);
    assert.equal(res.status, status, JSON.stringify(body));
    const parsed = (await res.json()) as any;
    assert.equal(parsed.error, error, JSON.stringify(body));
    return parsed;
  };
  await expectError('viewer-a', {}, 403, 'forbidden');
  await expectError('editor-a', { limit: 21 }, 400, 'invalid_limit');
  await expectError('editor-a', { limit: 0 }, 400, 'invalid_limit');
  await expectError('editor-a', { limit: '5' }, 400, 'invalid_limit');
  await expectError('editor-a', { limit: 2.5 }, 400, 'invalid_limit');
  await expectError('editor-a', { runIds: Array.from({ length: 21 }, (_, i) => `run_${i}`) }, 400, 'invalid_run_ids');
  await expectError('editor-a', { runIds: [] }, 400, 'invalid_run_ids');
  await expectError('editor-a', { runIds: ['../x'] }, 400, 'invalid_run_ids');
  await expectError('editor-a', { dryRun: false }, 400, 'unknown_field');
  await expectError('editor-a', { versionId: 'ver_1', definition: routerDefinition(5) }, 400, 'definition_and_version_conflict');
  await expectError('editor-a', '{bad json', 400, 'Invalid JSON');
  const invalidDraft = await expectError('editor-a', { definition: { schema: 'archway.flows.definition.v1', slug: 'order-router', nodes: [] } }, 400, 'invalid_definition');
  assert.ok(Array.isArray(invalidDraft.findings) && invalidDraft.findings.length > 0);
  const leaky = routerDefinition(100);
  leaky.nodes[2].args = { text: ['xoxb', '1234567890', 'abcdefghijklmnop'].join('-') };
  await expectError('editor-a', { definition: leaky }, 400, 'raw_secrets_forbidden');
  const otherSlug = { ...routerDefinition(100), slug: 'other-flow' };
  await expectError('editor-a', { definition: otherSlug }, 400, 'definition_slug_mismatch');
  await expectError('editor-a', {}, 404, 'not_found', 'missing-flow');
  await expectError('editor-a', { versionId: 'ver_missing' }, 404, 'version_not_found');
  assert.equal(store.audit.length, 0);

  const mcp = await rpc(app, 'editor-a', 'archway_flows_shadow_replay', { slug: 'order-router', limit: 1 });
  assert.equal(mcp.result.isError, false);
  assert.equal(mcp.result.structuredContent.zeroExternalWritesVerified, true);
  assert.equal(mcp.result.structuredContent.summary.totalReplayed, 1);
  assert.equal((await rpc(app, 'viewer-a', 'archway_flows_shadow_replay', { slug: 'order-router' })).error.code, -32003);
  assert.equal((await rpc(app, 'editor-a', 'archway_flows_shadow_replay', { slug: 'order-router', limit: 21 })).error.code, -32602);
  const mcpInvalid = await rpc(app, 'editor-a', 'archway_flows_shadow_replay', { slug: 'order-router', definition: { schema: 'archway.flows.definition.v1', slug: 'order-router', nodes: [] } });
  assert.equal(mcpInvalid.result.isError, true);
  assert.equal(mcpInvalid.result.structuredContent.error, 'invalid_definition');
  const mcpMissing = await rpc(app, 'admin-b', 'archway_flows_shadow_replay', { slug: 'order-router', versionId: 'ver_2' });
  assert.equal(mcpMissing.result.structuredContent.error, 'version_not_found');
  assert.equal(store.audit.length, 1);
  assert.deepEqual(store.writes, []);
});

function shadowClient(store: Store) {
  const app = makeApp(store);
  return (body: unknown, slug = 'order-router', token = 'editor-a') =>
    app.request(`/v1/flows/${slug}/shadow-replay`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
}

test('shadow replay only pins historical reads whose node type and read target are unchanged', async () => {
  const store = seedStore();
  const post = shadowClient(store);

  const sameQuery = (await (await post({ versionId: 'ver_1', runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(sameQuery.results[0].seededReadOnlyNodes, ['lookup']);
  assert.equal(sameQuery.results[0].inconclusive, false);

  const variants: Array<[string, (node: Row) => void]> = [
    ['tool', node => { node.tool = 'shop_getOrderV2'; }],
    ['args', node => { node.args = { orderId: 'fixed' }; }],
    ['schema pin', node => { node.schemaHash = pinB; }],
  ];
  for (const [label, mutate] of variants) {
    const draft = routerDefinition(1000);
    mutate(draft.nodes[0]);
    const res = (await (await post({ definition: draft, runIds: ['run_1'] })).json()) as any;
    assert.deepEqual(res.results[0].seededReadOnlyNodes, [], label);
    assert.equal(res.results[0].inconclusive, true, label);
    assert.deepEqual(res.results[0].inconclusiveReasons, ['UNVERIFIED_READ:lookup'], label);
    assert.equal(res.summary.inconclusiveRuns, 1, label);
    assert.equal(res.summary.resolvedErrors, 0, label);
  }

  const typeSwapped = routerDefinition(1000);
  typeSwapped.nodes[0] = { id: 'lookup', type: 'refresh_entity', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } };
  const swapped = (await (await post({ definition: typeSwapped, runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(swapped.results[0].seededReadOnlyNodes, []);
  assert.equal(swapped.results[0].inconclusive, true);

  const sameHttp = (await (await post({ definition: httpDef('http-flow', 'https://api.example.test/orders/1') }, 'http-flow')).json()) as any;
  assert.deepEqual(sameHttp.results[0].seededReadOnlyNodes, ['fetch']);
  assert.equal(sameHttp.results[0].inconclusive, false);

  const methodCase = httpDef('http-flow', 'https://api.example.test/orders/1');
  methodCase.nodes[0].method = 'get';
  const lowerMethod = (await (await post({ definition: methodCase }, 'http-flow')).json()) as any;
  assert.deepEqual(lowerMethod.results[0].seededReadOnlyNodes, ['fetch']);

  const httpChanges: Array<[string, (node: Row) => void]> = [
    ['url', node => { node.url = 'https://api.example.test/orders/2'; }],
    ['headers', node => { node.headers = { 'X-Trace': 'a' }; }],
    ['query', node => { node.query = { expand: 'items' }; }],
    ['body', node => { node.body = { probe: true }; }],
    ['pagination', node => { node.pagination = { mode: 'link_header', maxPages: 2 }; }],
    ['method', node => { node.method = 'HEAD'; }],
    ['paginate', node => { node.paginate = true; }],
    ['idempotencyKey', node => { node.idempotencyKey = 'fetch-1'; }],
    ['timeoutMs', node => { node.timeoutMs = 1234; }],
    ['retry', node => { node.retry = { maxAttempts: 3 }; }],
  ];
  for (const [label, mutate] of httpChanges) {
    const draft = httpDef('http-flow', 'https://api.example.test/orders/1');
    mutate(draft.nodes[0]);
    const res = (await (await post({ definition: draft }, 'http-flow')).json()) as any;
    assert.deepEqual(res.results[0].seededReadOnlyNodes, [], label);
    assert.equal(res.results[0].inconclusive, true, label);
    assert.equal(res.summary.resolvedErrors, 0, label);
  }
  assert.deepEqual(store.writes, []);
});

test('shadow replay marks failed historical reads inconclusive and counts genuine logic fixes as resolved', async () => {
  const store = seedStore();
  const post = shadowClient(store);

  const fixed = (await (await post({ versionId: 'ver_bf2' }, 'branch-fix')).json()) as any;
  assert.equal(fixed.summary.resolvedErrors, 1);
  assert.equal(fixed.summary.inconclusiveRuns, 0);
  assert.deepEqual(fixed.results[0].seededReadOnlyNodes, ['lookup']);
  assert.equal(fixed.results[0].inconclusive, false);
  assert.equal(fixed.results[0].statusDiff.resolvedError, true);
  assert.equal(fixed.results[0].statusDiff.candidateStatus, 'succeeded');

  const stillBroken = (await (await post({ versionId: 'ver_bf1' }, 'branch-fix')).json()) as any;
  assert.equal(stillBroken.summary.resolvedErrors, 0);
  assert.equal(stillBroken.results[0].statusDiff.candidateStatus, 'failed');

  const failedRead = store.steps.find(step => step.id === 'run_bf1_lookup')!;
  failedRead.status = 'failed';
  failedRead.output_json = null;
  const afterFailedRead = (await (await post({ versionId: 'ver_bf2' }, 'branch-fix')).json()) as any;
  assert.equal(afterFailedRead.summary.resolvedErrors, 0);
  assert.equal(afterFailedRead.summary.inconclusiveRuns, 1);
  assert.equal(afterFailedRead.results[0].inconclusive, true);
  assert.deepEqual(afterFailedRead.results[0].inconclusiveReasons, ['UNVERIFIED_READ:lookup']);
  assert.equal(afterFailedRead.results[0].statusDiff.resolvedError, false);
  assert.equal(store.audit.at(-1)!.metadata.inconclusive_runs, 1);
  assert.equal(store.audit.at(-1)!.metadata.resolved_errors, 0);
});

test('shadow replay predicts blocked writes inside inline and external subflows and fails closed when unresolved', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const innerDefinition = flowDef('inline-child', [writeNode('inner_write')], [{ from: 'start', port: 'out', to: 'inner_write' }]);

  const inline = (await (await post({ definition: subflowParent('order-router', { type: 'subflow', definition: innerDefinition }), runIds: ['run_1'] })).json()) as any;
  assert.equal(inline.zeroExternalWritesVerified, true);
  assert.deepEqual(inline.results[0].predictedSideEffects, [
    { nodeId: 'inner_write', nodeType: 'connect_tool', tool: 'slack_post', subflowNodeId: 'child', sideEffects: 'non_idempotent', wouldExecuteWrite: true, executed: false, count: 1, staticEstimate: true, potential: true },
  ]);
  assert.equal(inline.results[0].inconclusive, true);
  assert.deepEqual(inline.results[0].inconclusiveReasons, ['SUBFLOW_NOT_SIMULATED:child', 'SUBFLOW_SIDE_EFFECTS_ESTIMATED:child']);
  assert.equal(inline.results[0].blockedExternalWrites, 1);
  assert.equal(inline.summary.totalBlockedExternalWrites, 1);

  const external = (await (await post({ definition: subflowParent('order-router', { type: 'subflow', flowSlug: 'child-flow', flowVersionId: 'ver_child' }), runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(external.results[0].predictedSideEffects.map((e: Row) => [e.nodeId, e.subflowNodeId, e.sideEffects, e.wouldExecuteWrite, e.executed, e.staticEstimate, e.potential]), [['inner_write', 'child', 'non_idempotent', true, false, true, true]]);
  assert.deepEqual(external.results[0].inconclusiveReasons, ['SUBFLOW_NOT_SIMULATED:child', 'SUBFLOW_SIDE_EFFECTS_ESTIMATED:child']);
  assert.equal(external.results[0].blockedExternalWrites, 1);

  const unresolved = (await (await post({ definition: subflowParent('order-router', { type: 'subflow', flowSlug: 'missing-flow', flowVersionId: 'ver_missing' }), runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(unresolved.results[0].predictedSideEffects, [
    { nodeId: 'child', nodeType: 'subflow', sideEffects: 'unknown', wouldExecuteWrite: true, executed: false, count: 1, staticEstimate: true, potential: true },
  ]);
  assert.equal(unresolved.results[0].inconclusive, true);
  assert.deepEqual(unresolved.results[0].inconclusiveReasons, ['SUBFLOW_NOT_SIMULATED:child', 'UNRESOLVED_SUBFLOW:child']);
  assert.equal(unresolved.results[0].blockedExternalWrites, 1);

  const cyclic = (await (await post({ definition: subflowParent('order-router', { type: 'subflow', flowSlug: 'cycle-flow', flowVersionId: 'ver_cycle' }), runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(cyclic.results[0].predictedSideEffects.map((e: Row) => [e.nodeId, e.sideEffects]), [['child', 'unknown']]);
  assert.deepEqual(cyclic.results[0].inconclusiveReasons, ['SUBFLOW_NOT_SIMULATED:child', 'UNRESOLVED_SUBFLOW:child']);

  const readOnlyChild = flowDef('ro-child', [{ id: 'peek', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: {} }], [{ from: 'start', port: 'out', to: 'peek' }]);
  const readOnly = (await (await post({ definition: subflowParent('order-router', { type: 'subflow', definition: readOnlyChild }), runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(readOnly.results[0].predictedSideEffects, []);
  assert.equal(readOnly.results[0].inconclusive, true);
  assert.ok(readOnly.results[0].inconclusiveReasons.includes('SUBFLOW_NOT_SIMULATED:child'));
  assert.equal(readOnly.results[0].statusDiff.resolvedError, false);
  assert.equal(readOnly.results[0].blockedExternalWrites, 0);

  const agentChild = flowDef(
    'agent-child',
    [{ id: 'worker', type: 'agent', instructions: 'Post update.', allowedTools: ['slack_post'], maxSteps: 3, timeoutMs: 1000, outputSchema: { type: 'object' } }],
    [{ from: 'start', port: 'out', to: 'worker' }],
  );
  const agent = (await (await post({ definition: subflowParent('order-router', { type: 'subflow', definition: agentChild }), runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(agent.results[0].predictedSideEffects.map((e: Row) => [e.nodeId, e.nodeType, e.subflowNodeId]), [['worker', 'agent', 'child']]);
  assert.deepEqual(store.writes, []);
});

test('shadow replay reports unchanged for_each flows as route matches and skips embedded child runs', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const loop = (await (await post({ versionId: 'ver_lp1' }, 'loop-flow')).json()) as any;
  assert.equal(loop.summary.matchingRoutes, 1);
  assert.deepEqual(loop.results[0].branchRouteDiff, {
    historicalNodes: ['each', 'done'],
    candidateNodes: ['each', 'done'],
    addedNodes: [],
    removedNodes: [],
    divergedAtNodeId: null,
    routesMatch: true,
  });

  const latest = (await (await post({})).json()) as any;
  assert.deepEqual(latest.results.map((r: Row) => r.runId), ['run_3', 'run_2', 'run_1']);
  const explicit = (await (await post({ runIds: ['run_child', 'run_1'] })).json()) as any;
  assert.deepEqual(explicit.results.map((r: Row) => r.runId), ['run_1']);
});

test('shadow replay accepts HTTP Authorization secret references and still rejects raw secrets', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const draft = httpDef('http-flow', 'https://api.example.test/orders/1');
  const accepted = await post({ definition: draft, limit: 1 }, 'http-flow');
  assert.equal(accepted.status, 200);

  const mcp = await rpc(makeApp(store), 'editor-a', 'archway_flows_shadow_replay', { slug: 'http-flow', definition: draft, limit: 1 });
  assert.equal(mcp.result.isError, false);
  assert.equal(mcp.result.structuredContent.summary.totalReplayed, 1);

  const raw = httpDef('http-flow', 'https://api.example.test/orders/1');
  raw.nodes[0].headers = { Authorization: 'Bearer abcdefghijklmnopqrstuvwxyz0123456789' };
  const rejected = await post({ definition: raw }, 'http-flow');
  assert.equal(rejected.status, 400);
  assert.equal(((await rejected.json()) as any).error, 'raw_secrets_forbidden');
  const mcpRaw = await rpc(makeApp(store), 'editor-a', 'archway_flows_shadow_replay', { slug: 'http-flow', definition: raw });
  assert.equal(mcpRaw.error.code, -32602);
  assert.equal(((await (await post({ versionId: ['sk', 'live', 'abcdefghijklmnop1234'].join('_') }, 'http-flow')).json()) as any).error, 'raw_secrets_forbidden');
});

test('production wiring exposes provenance routes in discovery, compose, agent pack and server startup validation', async () => {
  const { readFileSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { buildFlowsOpenApiSpec } = await import('../dist/agent-discovery.js');
  const root = fileURLToPath(new URL('../../../', import.meta.url));

  const spec = buildFlowsOpenApiSpec('https://flows.example.test') as { paths: Record<string, Record<string, any>> };
  assert.ok(spec.paths['/v1/runs/{runId}/bundle']?.get);
  assert.ok(spec.paths['/v1/flows/{slug}/shadow-replay']?.post);
  assert.ok(spec.paths['/v1/runs/{runId}/bundle']!.get.responses['409']);
  assert.deepEqual(spec.paths['/v1/flows/{slug}/shadow-replay']!.post.requestBody.content['application/json'].schema.additionalProperties, false);

  const { loadMigrationsManifest, getConcurrentMigrations } = await import('@archwayai/flows-db');
  const manifest = loadMigrationsManifest();
  assert.equal(manifest.advisoryLocks.concurrent, 'archway-flows:schema-bootstrap-concurrent');
  const concurrentFiles = getConcurrentMigrations(manifest).map((entry) => entry.file);
  assert.ok(concurrentFiles.includes('0006_agent_callback_indexes.sql'));
  assert.ok(concurrentFiles.includes('0007_replay_audit_index.sql'));
  assert.ok(concurrentFiles.indexOf('0006_agent_callback_indexes.sql') < concurrentFiles.indexOf('0007_replay_audit_index.sql'));

  const compose = readFileSync(`${root}compose.quickstart.yml`, 'utf8');
  const lockStmt = "SELECT pg_advisory_lock(hashtextextended(%L, 0));";
  const unlockStmt = "SELECT pg_advisory_unlock(hashtextextended(%L, 0));";
  const includeToken = 'validated_files.include_lines';
  assert.ok(compose.includes('/sql/migrations.json'));
  assert.ok(compose.includes(lockStmt));
  assert.ok(compose.includes(unlockStmt));
  assert.ok(compose.includes(includeToken));
  assert.ok(compose.indexOf(lockStmt) < compose.indexOf(includeToken));
  assert.ok(compose.indexOf(includeToken) < compose.indexOf(unlockStmt));
  assert.ok(compose.includes('ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY:'));
  assert.ok(compose.includes('ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY_ID:'));

  const permissions = JSON.parse(readFileSync(`${root}agent-pack/permissions.json`, 'utf8')) as { allow: string[] };
  assert.ok(permissions.allow.includes('archway_flows_export_bundle'));
  assert.ok(permissions.allow.includes('archway_flows_shadow_replay'));
  const skill = readFileSync(`${root}agent-pack/skills/archway-flows/SKILL.md`, 'utf8');
  assert.ok(skill.includes('archway_flows_export_bundle'));
  assert.ok(skill.includes('archway_flows_shadow_replay'));

  const launch = (env: Record<string, string>) =>
    spawnSync(process.execPath, [`${root}apps/api/dist/server.js`], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8', timeout: 20_000 });
  const shortKey = launch({ ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY: 'too-short-key' });
  assert.notEqual(shortKey.status, 0);
  assert.match(shortKey.stderr, /ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY must be at least 32 bytes/);
  const multiByteShort = launch({ ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY: 'é'.repeat(15) });
  assert.match(multiByteShort.stderr, /at least 32 bytes/);
  const badId = launch({ ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY: 'k'.repeat(32), ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY_ID: 'bad id!' });
  assert.match(badId.stderr, /ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY_ID must be a safe identifier/);
  const accepted = launch({ ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY: 'k'.repeat(32) });
  assert.doesNotMatch(accepted.stderr, /PROVENANCE_SIGNING_KEY/);
  assert.match(accepted.stderr, /DATABASE_URL/);
});

test('shadow replay ignores candidate pinData so fixtures cannot masquerade as verified historical reads', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const failedRead = store.steps.find(step => step.id === 'run_bf1_lookup')!;
  failedRead.status = 'failed';
  failedRead.output_json = null;
  const candidate = branchFixDef('branch-fix', { op: 'gte', path: 'steps.lookup.output.total', value: 1 });
  candidate.pinData = { lookup: { total: 5 } };
  const res = (await (await post({ definition: candidate }, 'branch-fix')).json()) as any;
  assert.equal(res.results[0].inconclusive, true);
  assert.ok(res.results[0].inconclusiveReasons.includes('UNVERIFIED_READ:lookup'));
  assert.equal(res.results[0].statusDiff.resolvedError, false);
  assert.equal(res.summary.resolvedErrors, 0);
  assert.equal(res.summary.inconclusiveRuns, 1);
  assert.deepEqual(store.writes, []);
});

test('shadow replay does not reuse historical reads when the connect profile or upstream inputs changed', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const base = (await (await post({ versionId: 'ver_1', runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(base.results[0].seededReadOnlyNodes, ['lookup']);

  const profileChanged = routerDefinition(1000);
  profileChanged.tenant = { connectProfileSlug: 'store-secondary' };
  const profile = (await (await post({ definition: profileChanged, runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(profile.results[0].seededReadOnlyNodes, []);
  assert.equal(profile.results[0].inconclusive, true);
  assert.deepEqual(profile.results[0].inconclusiveReasons, ['UNVERIFIED_READ:lookup']);

  const upstream = routerDefinition(1000);
  upstream.nodes.unshift({ id: 'prep', type: 'transform', output: { order_id: 'forced' } });
  upstream.edges = upstream.edges.filter((edge: Row) => edge.from !== 'start').concat([
    { from: 'start', port: 'out', to: 'prep' },
    { from: 'prep', port: 'out', to: 'lookup' },
  ]);
  const changedUpstream = (await (await post({ definition: upstream, runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(changedUpstream.results[0].seededReadOnlyNodes, []);
  assert.equal(changedUpstream.results[0].inconclusive, true);
  assert.deepEqual(changedUpstream.results[0].inconclusiveReasons, ['UNVERIFIED_READ:lookup']);
  assert.equal(changedUpstream.summary.resolvedErrors, 0);

  const uiOnly = routerDefinition(1000);
  uiOnly.nodes[0].ui = { x: 10, y: 20 };
  uiOnly.pinData = { lookup: { total: 1 } };
  const cosmetic = (await (await post({ definition: uiOnly, runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(cosmetic.results[0].seededReadOnlyNodes, ['lookup']);
  assert.equal(cosmetic.results[0].inconclusive, false);
  assert.deepEqual(store.writes, []);
});

test('shadow replay refuses externalized or blob-referenced historical read outputs', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const lookup = store.steps.find(step => step.id === 'run_1_lookup')!;
  lookup.output_blob_ref = 'blob://archived-lookup';
  const externalized = (await (await post({ versionId: 'ver_1', runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(externalized.results[0].seededReadOnlyNodes, []);
  assert.equal(externalized.results[0].inconclusive, true);
  assert.deepEqual(externalized.results[0].inconclusiveReasons, ['UNVERIFIED_READ:lookup', 'EXTERNALIZED_READ_OUTPUT:lookup']);
  delete lookup.output_blob_ref;
  lookup.output_json = { total: { $blobRef: { sha256: 'e'.repeat(64), bytes: 10 } } };
  const referenced = (await (await post({ versionId: 'ver_1', runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(referenced.results[0].seededReadOnlyNodes, []);
  assert.equal(referenced.results[0].inconclusive, true);
  assert.ok(referenced.results[0].inconclusiveReasons.includes('EXTERNALIZED_READ_OUTPUT:lookup'));
  assert.equal(referenced.summary.resolvedErrors, 0);
});

test('shadow replay never counts a historical failure at a skipped side effect as resolved', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const run = store.runs.find(row => row.id === 'run_2')!;
  run.status = 'failed';
  const notify = store.steps.find(step => step.id === 'run_2_notify')!;
  notify.status = 'failed';
  notify.error_summary = 'UPSTREAM_TIMEOUT';
  store.steps = store.steps.filter(step => step.id !== 'run_2_done');
  const res = (await (await post({ versionId: 'ver_1', runIds: ['run_2'] })).json()) as any;
  assert.equal(res.results[0].statusDiff.historicalStatus, 'failed');
  assert.equal(res.results[0].statusDiff.candidateStatus, 'succeeded');
  assert.equal(res.results[0].inconclusive, true);
  assert.ok(res.results[0].inconclusiveReasons.includes('HISTORICAL_FAILURE_AT_SKIPPED_SIDE_EFFECT'));
  assert.equal(res.results[0].statusDiff.resolvedError, false);
  assert.equal(res.summary.resolvedErrors, 0);
  assert.equal(res.summary.inconclusiveRuns, 1);
});

test('shadow replay orders tied historical timestamps topologically so routes still match', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const res = (await (await post({ versionId: 'ver_tie' }, 'tie-flow')).json()) as any;
  assert.deepEqual(res.results[0].branchRouteDiff, {
    historicalNodes: ['z_transform', 'a_done'],
    candidateNodes: ['z_transform', 'a_done'],
    addedNodes: [],
    removedNodes: [],
    divergedAtNodeId: null,
    routesMatch: true,
  });
  assert.equal(res.summary.matchingRoutes, 1);
});

test('shadow replay marks historical replay runs inconclusive and excludes them from route and resolved-error counts', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const replayed = store.runs.find(row => row.id === 'run_3')!;
  replayed.trigger_payload_json = { order_id: 'o_timeout', _replayAudit: { sourceRunId: 'run_0', fromNodeId: 'is_big' } };
  store.replayAuditLog.push({ org_id: 'org_a', resource_id: 'run_3' });
  const res = (await (await post({ versionId: 'ver_1', runIds: ['run_3'] })).json()) as any;
  const result = res.results[0];
  assert.equal(result.inconclusive, true);
  assert.ok(result.inconclusiveReasons.includes('HISTORICAL_REPLAY_RUN'));
  assert.equal(result.branchRouteDiff.routesMatch, null);
  assert.equal(result.branchRouteDiff.divergedAtNodeId, null);
  assert.deepEqual(result.branchRouteDiff.addedNodes, []);
  assert.deepEqual(result.predictedSideEffects, []);
  assert.equal(result.blockedExternalWrites, 0);
  assert.equal(result.statusDiff.resolvedError, false);
  assert.equal(result.statusDiff.newError, false);
  assert.equal(res.summary.divergedRoutes, 0);
  assert.equal(res.summary.matchingRoutes, 0);
  assert.equal(res.summary.resolvedErrors, 0);
  assert.equal(res.summary.inconclusiveRuns, 1);
});

function addWarrantRun(store: Store, definition: Row, version = 'ver_w', runId = 'run_w'): (id: string, minute: number, output: unknown, action: string | null, status?: string) => void {
  store.versions.push({ id: version, org_id: 'org_a', flow_id: 'flow_1', version_num: 9, definition_json: definition, content_sha256: contentHash(definition) });
  store.runs.push({
    id: runId,
    org_id: 'org_a',
    flow_id: 'flow_1',
    flow_version_id: version,
    workflow_id: `wf_${runId}`,
    run_id: `temporal_${runId}`,
    status: 'succeeded',
    trigger_event_id: null,
    trigger_payload_json: {},
    started_at: new Date(Date.UTC(2026, 11, 20, 10, 0, 0)),
    finished_at: new Date(Date.UTC(2026, 11, 20, 10, 5, 0)),
    error_summary: null,
    is_embedded_child: false,
  });
  return (id, minute, output, action, status = 'succeeded') => {
    store.steps.push({
      id: `${runId}_${id}`,
      org_id: 'org_a',
      run_record_id: runId,
      node_id: id,
      attempt: 1,
      status,
      input_sha256: null,
      output_sha256: null,
      output_json: output,
      ledger_action_id: action,
      ledger_receipt_id: null,
      error_summary: null,
      started_at: new Date(Date.UTC(2026, 11, 20, 10, minute, 0)),
      finished_at: new Date(Date.UTC(2026, 11, 20, 10, minute, 30)),
    });
  };
}

test('bundle separates Action Ledger action ids from genuine warrant ids and only trusts succeeded approval nodes', async () => {
  const store = seedStore();
  const app = makeApp(store);
  const approvalIds = ['approve_ok', 'approve_ok_no_inner', 'approve_rejected', 'approve_expired', 'approve_bad_id', 'approve_no_warrant', 'approve_action_mismatch', 'approve_warrant_action_mismatch', 'approve_missing_output_action', 'approve_failed', 'approve_no_ledger'];
  const definition = flowDef(
    'order-router',
    [
      ...approvalIds.map(id => ({ id, type: 'approval' })),
      { id: 'fake_query', type: 'query', tool: 'shop_getOrder', schemaHash: pinA },
      { id: 'fake_transform', type: 'transform', output: {} },
      { id: 'notify', type: 'connect_tool', tool: 'slack_post', schemaHash: pinB, sideEffects: 'non_idempotent' },
    ],
    [],
  );
  const mk = addWarrantRun(store, definition);
  mk('approve_ok', 10, { decision: 'approved', actionId: 'act_ok_1', warrant: { warrantId: 'war_ok_1', actionId: 'act_ok_1' } }, 'act_ok_1');
  mk('approve_ok_no_inner', 11, { decision: 'approved', actionId: 'act_ok_2', warrant: { warrantId: 'war_ok_2' } }, 'act_ok_2');
  mk('approve_rejected', 12, { decision: 'rejected', actionId: 'act_rej_1', warrant: { warrantId: 'war_must_not_export', actionId: 'act_rej_1' } }, 'act_rej_1');
  mk('approve_expired', 13, { decision: 'expired', actionId: 'act_exp_1' }, 'act_exp_1');
  mk('approve_bad_id', 14, { decision: 'approved', actionId: 'act_bad_1', warrant: { warrantId: 'bad id!', actionId: 'act_bad_1' } }, 'act_bad_1');
  mk('approve_no_warrant', 15, { decision: 'approved', actionId: 'act_nw_1' }, 'act_nw_1');
  mk('approve_action_mismatch', 16, { decision: 'approved', actionId: 'act_other', warrant: { warrantId: 'war_mismatch_1', actionId: 'act_other' } }, 'act_am_1');
  mk('approve_warrant_action_mismatch', 17, { decision: 'approved', actionId: 'act_wam_1', warrant: { warrantId: 'war_mismatch_2', actionId: 'act_forged' } }, 'act_wam_1');
  mk('approve_missing_output_action', 18, { decision: 'approved', warrant: { warrantId: 'war_mismatch_3', actionId: 'act_moa_1' } }, 'act_moa_1');
  mk('approve_failed', 19, { decision: 'approved', actionId: 'act_f_1', warrant: { warrantId: 'war_failed_1', actionId: 'act_f_1' } }, 'act_f_1', 'failed');
  mk('approve_no_ledger', 20, { decision: 'approved', actionId: 'act_nl_1', warrant: { warrantId: 'war_no_ledger', actionId: 'act_nl_1' } }, null);
  mk('fake_query', 21, { decision: 'approved', actionId: 'act_1', warrant: { warrantId: 'war_fake', actionId: 'act_1' } }, 'act_1');
  mk('fake_transform', 22, { decision: 'approved', actionId: 'act_1', warrant: { warrantId: 'war_fake_2', actionId: 'act_1' } }, 'act_1');
  mk('notify', 23, { decision: 'approved', actionId: 'act_n_1', warrant: { warrantId: 'war_fake_3', actionId: 'act_n_1' } }, 'act_n_1');
  mk('ghost_node', 24, { decision: 'approved', actionId: 'act_g_1', warrant: { warrantId: 'war_ghost', actionId: 'act_g_1' } }, 'act_g_1');
  const res = (await (await app.request('/v1/runs/run_w/bundle', { headers: auth('admin-a') })).json()) as any;
  assert.equal(res.ok, true);
  const byNode = (id: string) => res.bundle.steps.find((step: Row) => step.nodeId === id);
  assert.equal(byNode('approve_ok').actionId, 'act_ok_1');
  assert.equal(byNode('approve_ok').warrantId, 'war_ok_1');
  assert.equal(byNode('approve_ok_no_inner').warrantId, 'war_ok_2');
  for (const id of ['approve_rejected', 'approve_expired', 'approve_bad_id', 'approve_no_warrant', 'approve_action_mismatch', 'approve_warrant_action_mismatch', 'approve_missing_output_action', 'approve_failed', 'approve_no_ledger', 'fake_query', 'fake_transform', 'notify', 'ghost_node']) {
    assert.equal(byNode(id).warrantId, undefined, id);
  }
  assert.equal(byNode('fake_query').actionId, 'act_1');
  assert.equal(byNode('approve_rejected').actionId, 'act_rej_1');
  assert.ok(!JSON.stringify(res.bundle).includes('war_fake'));
  const verified = verifyRunProvenanceBundle(JSON.parse(JSON.stringify(res.bundle)));
  assert.equal(verified.ok, true, JSON.stringify(verified.errors));
  assert.equal(verified.summary.warrantCount, 2);
  const tampered = JSON.parse(JSON.stringify(res.bundle));
  tampered.steps.find((step: Row) => step.nodeId === 'approve_ok').actionId = 'act_forged';
  assert.ok(verifyRunProvenanceBundle(tampered).errors.some(error => error.code === 'chain_hash_mismatch'));
});

test('bundle never treats http_request body.nodes or subflow child ids as top-level graph nodes or tool pins', async () => {
  const store = seedStore();
  const app = makeApp(store);
  const definition = flowDef(
    'order-router',
    [
      { id: 'fetch', type: 'http_request', method: 'POST', url: 'https://api.example.test/x', body: { nodes: [{ id: 'fake', type: 'connect_tool', tool: 'evil_tool', schemaHash: pinA }] } },
      { id: 'ask', type: 'approval' },
      { id: 'child', type: 'subflow', definition: { nodes: [{ id: 'ask', type: 'query', tool: 'shop_getOrder', schemaHash: pinB }, { id: 'fetch', type: 'noop' }] } },
      { id: 'loop', type: 'for_each', body: [{ id: 'inner', type: 'query', tool: 'shop_getOrder', schemaHash: pinA }] },
    ],
    [],
  );
  const mk = addWarrantRun(store, definition, 'ver_scope', 'run_scope');
  mk('fake', 10, { ok: true }, null);
  mk('ask', 11, { decision: 'approved', actionId: 'act_s_1', warrant: { warrantId: 'war_scope_1', actionId: 'act_s_1' } }, 'act_s_1');
  mk('fetch', 12, { ok: true }, null);
  const res = (await (await app.request('/v1/runs/run_scope/bundle', { headers: auth('admin-a') })).json()) as any;
  assert.equal(res.ok, true);
  assert.deepEqual(res.bundle.connectToolPins.map((pin: Row) => [pin.nodeId, pin.tool]), [['child/ask', 'shop_getOrder'], ['loop/inner', 'shop_getOrder']]);
  const byNode = (id: string) => res.bundle.steps.find((step: Row) => step.nodeId === id);
  assert.equal(byNode('fake').nodeType, null);
  assert.equal(byNode('fake').toolName, undefined);
  assert.equal(byNode('ask').nodeType, 'approval');
  assert.equal(byNode('ask').toolName, undefined);
  assert.equal(byNode('ask').warrantId, 'war_scope_1');
  assert.equal(byNode('fetch').nodeType, 'http_request');
  assert.ok(!JSON.stringify(res.bundle).includes('evil_tool'));
  assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(res.bundle))).ok, true);
});

test('bundle export reads one repeatable-read read-only snapshot', async () => {
  const store = seedStore();
  const app = makeApp(store);
  const res = await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-a') });
  assert.equal(res.status, 200);
  assert.ok(store.txStatements.includes('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'), JSON.stringify(store.txStatements));
});

test('bundle exports delivered callbacks from the permanent audit record after dedupe keys are gone', async () => {
  const store = seedStore();
  const app = makeApp(store);
  store.dedupe = [];
  store.kv = [];
  const res = (await (await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-a') })).json()) as any;
  assert.deepEqual(
    res.bundle.callbacks.map((cb: Row) => [cb.deliveryId, cb.status, cb.eventType, cb.payloadSha256, cb.deliveredAt]),
    [['cbdel_sent_2', 'delivered', 'run.completed', callbackPayloadSha256(deliveredPayload), '2026-12-02T10:06:00.000Z']],
  );
  assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(res.bundle))).ok, true);
});

const workerOutputSha = (value: unknown): string => canonicalDigest('archway.flows.output.v1', value);

test('shadow replay pins a historical read only when output_sha256 matches the persisted output and flags sanitized outputs', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const lookup = store.steps.find(step => step.id === 'run_1_lookup')!;
  lookup.output_sha256 = workerOutputSha(lookup.output_json);
  const verified = (await (await post({ versionId: 'ver_1', runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(verified.results[0].seededReadOnlyNodes, ['lookup']);
  assert.equal(verified.results[0].inconclusive, false);

  lookup.output_sha256 = `sha256:${workerOutputSha(lookup.output_json)}`;
  const prefixed = (await (await post({ versionId: 'ver_1', runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(prefixed.results[0].seededReadOnlyNodes, ['lookup']);

  const original = { total: 500, token: 'raw-upstream-value' };
  lookup.output_sha256 = workerOutputSha(original);
  lookup.output_json = { total: 500, token: '[REDACTED]' };
  const sanitized = (await (await post({ versionId: 'ver_1', runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(sanitized.results[0].seededReadOnlyNodes, []);
  assert.equal(sanitized.results[0].inconclusive, true);
  assert.deepEqual(sanitized.results[0].inconclusiveReasons, ['UNVERIFIED_READ:lookup', 'SANITIZED_READ_OUTPUT:lookup']);
  assert.equal(sanitized.results[0].statusDiff.resolvedError, false);
  assert.equal(sanitized.summary.resolvedErrors, 0);
});

test('shadow replay reuses reads when only cosmetic node fields change but not when execution fields change', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const cosmetic = routerDefinition(1000);
  Object.assign(cosmetic.nodes[0], { title: 'Look up', description: 'fetch order', notes: 'n', ui: { x: 1, y: 2 } });
  const same = (await (await post({ definition: cosmetic, runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(same.results[0].seededReadOnlyNodes, ['lookup']);
  const changed = routerDefinition(1000);
  changed.nodes[0].idempotencyKey = 'k';
  const diff = (await (await post({ definition: changed, runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(diff.results[0].seededReadOnlyNodes, []);
  assert.equal(diff.results[0].inconclusive, true);
  const paginated = httpDef('http-flow', 'https://api.example.test/orders/1');
  paginated.nodes[0].paginate = true;
  const pag = (await (await post({ definition: paginated }, 'http-flow')).json()) as any;
  assert.deepEqual(pag.results[0].seededReadOnlyNodes, []);
  assert.equal(pag.results[0].inconclusive, true);
  assert.ok(pag.results[0].inconclusiveReasons.includes('UNVERIFIED_READ:fetch'));
});

test('shadow replay excludes non-terminal historical runs from default selection and marks explicit ones inconclusive', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  for (const status of ['running', 'pending', 'waiting', 'waiting_approval']) {
    store.runs.find(row => row.id === 'run_1')!.status = status;
    const selected = (await (await post({ versionId: 'ver_1' })).json()) as any;
    assert.ok(!selected.results.some((r: any) => r.runId === 'run_1'), status);
    const explicit = (await (await post({ versionId: 'ver_1', runIds: ['run_1'] })).json()) as any;
    const result = explicit.results[0];
    assert.equal(result.inconclusive, true, status);
    assert.ok(result.inconclusiveReasons.includes('NON_TERMINAL_HISTORICAL_RUN'), status);
    assert.equal(result.branchRouteDiff.routesMatch, null);
    assert.deepEqual(result.branchRouteDiff.candidateNodes, []);
    assert.deepEqual(result.branchRouteDiff.addedNodes, []);
    assert.deepEqual(result.branchRouteDiff.removedNodes, []);
    assert.equal(result.branchRouteDiff.divergedAtNodeId, null);
    assert.equal(result.statusDiff.candidateStatus, 'skipped');
    assert.equal(result.statusDiff.newError, false);
    assert.equal(result.statusDiff.resolvedError, false);
    assert.deepEqual(result.predictedSideEffects, []);
    assert.deepEqual(explicit.summary, { totalReplayed: 1, matchingRoutes: 0, divergedRoutes: 0, newErrors: 0, resolvedErrors: 0, inconclusiveRuns: 1, totalBlockedExternalWrites: 0 });
  }
});

test('shadow replay never counts start_failed or reaped pending timeouts as resolved errors', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const run1 = store.runs.find(row => row.id === 'run_1')!;
  const run2 = store.runs.find(row => row.id === 'run_2')!;
  run1.status = 'start_failed';
  run2.status = 'timed_out';
  run2.run_id = 'pending:abc';
  const res = (await (await post({ versionId: 'ver_1', runIds: ['run_1', 'run_2'] })).json()) as any;
  for (const result of res.results) {
    assert.equal(result.inconclusive, true, result.runId);
    assert.ok(result.inconclusiveReasons.includes('PRE_EXECUTION_FAILURE'), result.runId);
    assert.equal(result.statusDiff.resolvedError, false, result.runId);
  }
  assert.equal(res.summary.resolvedErrors, 0);
  run2.run_id = 'temporal_run_2';
  store.steps = store.steps.filter(step => step.run_record_id !== 'run_2');
  const emptyTimedOut = (await (await post({ versionId: 'ver_1', runIds: ['run_2'] })).json()) as any;
  assert.ok(emptyTimedOut.results[0].inconclusiveReasons.includes('PRE_EXECUTION_FAILURE'));
  assert.equal(emptyTimedOut.results[0].statusDiff.resolvedError, false);
});

test('shadow replay unifies skipped simulations so oversized triggers produce no route comparison', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  store.runs.find(row => row.id === 'run_1')!.force_oversized = true;
  const res = (await (await post({ versionId: 'ver_2', runIds: ['run_1'] })).json()) as any;
  const result = res.results[0];
  assert.ok(result.inconclusiveReasons.includes('TRIGGER_PAYLOAD_TOO_LARGE'));
  assert.deepEqual(result.branchRouteDiff, { historicalNodes: ['lookup', 'is_big', 'done'], candidateNodes: [], addedNodes: [], removedNodes: [], divergedAtNodeId: null, routesMatch: null });
  assert.deepEqual(result.statusDiff, { historicalStatus: 'succeeded', candidateStatus: 'skipped', newError: false, resolvedError: false, candidateErrors: [] });
  assert.deepEqual(res.summary, { totalReplayed: 1, matchingRoutes: 0, divergedRoutes: 0, newErrors: 0, resolvedErrors: 0, inconclusiveRuns: 1, totalBlockedExternalWrites: 0 });
  const replayed = store.runs.find(row => row.id === 'run_3')!;
  replayed.trigger_payload_json = { order_id: 'o_timeout', _replayAudit: { sourceRunId: 'run_0', fromNodeId: 'is_big' } };
  store.replayAuditLog.push({ org_id: 'org_a', resource_id: 'run_3' });
  const replayRes = (await (await post({ versionId: 'ver_1', runIds: ['run_3'] })).json()) as any;
  assert.equal(replayRes.results[0].statusDiff.candidateStatus, 'skipped');
  assert.deepEqual(replayRes.results[0].branchRouteDiff.candidateNodes, []);
});

test('shadow replay never lets simulated approvals or skipped writes clear downstream historical failures', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const approvalDef = flowDef(
    'order-router',
    [
      { id: 'gate', type: 'approval', title: 'Gate', ledgerAction: 'org.action.review', target: 'item:1' },
      { id: 'after', type: 'transform', output: { x: 1 } },
    ],
    [
      { from: 'start', port: 'out', to: 'gate' },
      { from: 'gate', port: 'approved', to: 'after' },
    ],
  );
  store.versions.push({ id: 'ver_gate', org_id: 'org_a', flow_id: 'flow_1', version_num: 8, definition_json: approvalDef, content_sha256: contentHash(approvalDef) });
  store.runs.push({ ...store.runs.find(row => row.id === 'run_3')!, id: 'run_gate', flow_version_id: 'ver_gate', status: 'failed', started_at: new Date(Date.UTC(2026, 11, 20, 10, 0, 0)) });
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute, 0));
  store.steps.push(
    { ...store.steps.find(step => step.id === 'run_1_done')!, id: 'run_gate_gate', run_record_id: 'run_gate', node_id: 'gate', output_json: { decision: 'rejected' }, started_at: at(0), finished_at: at(0) },
    { ...store.steps.find(step => step.id === 'run_1_done')!, id: 'run_gate_after', run_record_id: 'run_gate', node_id: 'after', status: 'failed', output_json: null, error_summary: 'DOWNSTREAM_FAILED', started_at: at(1), finished_at: at(1) },
  );
  const approval = (await (await post({ versionId: 'ver_gate', runIds: ['run_gate'] })).json()) as any;
  assert.equal(approval.results[0].inconclusive, true);
  assert.ok(approval.results[0].inconclusiveReasons.includes('SIMULATED_EXTERNAL_RESULT:gate'));
  assert.equal(approval.results[0].statusDiff.candidateStatus, 'succeeded');
  assert.equal(approval.results[0].statusDiff.resolvedError, false);
  assert.equal(approval.summary.resolvedErrors, 0);

  const writeDef = flowDef(
    'order-router',
    [writeNode('post'), { id: 'after', type: 'transform', output: { x: 1 } }],
    [{ from: 'start', port: 'out', to: 'post' }, { from: 'post', port: 'out', to: 'after' }],
  );
  store.versions.push({ id: 'ver_write', org_id: 'org_a', flow_id: 'flow_1', version_num: 7, definition_json: writeDef, content_sha256: contentHash(writeDef) });
  store.runs.find(row => row.id === 'run_gate')!.flow_version_id = 'ver_write';
  store.steps = store.steps.filter(step => step.id !== 'run_gate_gate');
  store.steps.push({ ...store.steps.find(step => step.id === 'run_1_done')!, id: 'run_gate_post', run_record_id: 'run_gate', node_id: 'post', output_json: { ok: true }, started_at: at(0), finished_at: at(0) });
  const write = (await (await post({ versionId: 'ver_write', runIds: ['run_gate'] })).json()) as any;
  assert.equal(write.results[0].inconclusive, true);
  assert.ok(write.results[0].inconclusiveReasons.includes('SIMULATED_EXTERNAL_RESULT:post'));
  assert.equal(write.results[0].statusDiff.resolvedError, false);
  assert.equal(write.summary.resolvedErrors, 0);
  assert.deepEqual(store.writes, []);
});

test('shadow replay does not flag a trailing skipped write when the historical run succeeded and nothing runs downstream', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const trailing = flowDef('order-router', [{ id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } }, writeNode('post')], [{ from: 'start', port: 'out', to: 'lookup' }, { from: 'lookup', port: 'out', to: 'post' }]);
  const res = (await (await post({ definition: trailing, runIds: ['run_1'] })).json()) as any;
  assert.ok(!res.results[0].inconclusiveReasons.some((reason: string) => reason.startsWith('SIMULATED_EXTERNAL_RESULT')));
});

test('shadow replay keeps parent node attribution when a subflow child shares a node id and ignores http body.nodes', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const childWrite = flowDef('inline-child', [writeNode('lookup')], [{ from: 'start', port: 'out', to: 'lookup' }]);
  const res = (await (await post({ definition: subflowParent('order-router', { type: 'subflow', definition: childWrite }), runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(res.results[0].seededReadOnlyNodes, ['lookup']);
  assert.deepEqual(res.results[0].predictedSideEffects.map((e: Row) => [e.nodeId, e.subflowNodeId]), [['lookup', 'child']]);

  const bodyDef = flowDef(
    'order-router',
    [
      { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } },
      { id: 'push', type: 'http_request', method: 'GET', url: 'https://api.example.test/x', body: { nodes: [{ id: 'lookup', type: 'connect_tool', tool: 'slack_post', schemaHash: pinB, sideEffects: 'non_idempotent' }] } },
    ],
    [{ from: 'start', port: 'out', to: 'lookup' }, { from: 'lookup', port: 'out', to: 'push' }],
  );
  const bodyRes = (await (await post({ definition: bodyDef, runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(bodyRes.results[0].seededReadOnlyNodes, ['lookup']);
  assert.deepEqual(bodyRes.results[0].predictedSideEffects, []);
});

const addHistoricalFlow = (store: Store, slug: string, definition: Row, nodeIds: string[], status = 'succeeded', runId = `run_${slug}`, day = 14): void => {
  const flowId = `flow_${slug}`;
  const versionId = `ver_${slug}`;
  store.flows.push({ id: flowId, org_id: 'org_a', slug, title: slug, status: 'active', active_version_id: versionId });
  store.versions.push({ id: versionId, org_id: 'org_a', flow_id: flowId, version_num: 1, definition_json: definition, content_sha256: contentHash(definition) });
  store.runs.push({
    id: runId,
    org_id: 'org_a',
    flow_id: flowId,
    flow_version_id: versionId,
    workflow_id: `wf_${runId}`,
    run_id: `temporal_${runId}`,
    status,
    trigger_event_id: null,
    trigger_payload_json: { order_id: 'o_1' },
    started_at: new Date(Date.UTC(2026, 11, day, 10, 0, 0)),
    finished_at: new Date(Date.UTC(2026, 11, day, 10, 5, 0)),
    error_summary: status === 'failed' ? 'UPSTREAM_TIMEOUT' : null,
    is_embedded_child: false,
  });
  nodeIds.forEach((nodeId, minute) => {
    const out = { ok: true };
    store.steps.push({
      id: `${runId}_${nodeId}`,
      org_id: 'org_a',
      run_record_id: runId,
      node_id: nodeId,
      attempt: 1,
      status: 'succeeded',
      input_sha256: null,
      output_sha256: canonicalDigest('archway.flows.output.v1', out),
      output_json: out,
      ledger_action_id: null,
      ledger_receipt_id: null,
      error_summary: null,
      started_at: new Date(Date.UTC(2026, 11, day, 10, minute, 0)),
      finished_at: new Date(Date.UTC(2026, 11, day, 10, minute, 30)),
    });
  });
};

test('shadow replay bounds recursive external subflow expansion with a shared budget across a diamond DAG', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const levels = 9;
  for (let level = 0; level < levels; level++) {
    const slug = `diamond-${level}`;
    const last = level === levels - 1;
    const nodes = last
      ? [writeNode('leaf')]
      : ['a', 'b'].map(id => ({ id, type: 'subflow', flowSlug: `diamond-${level + 1}`, flowVersionId: `ver_diamond-${level + 1}` }));
    const edges = last
      ? [{ from: 'start', port: 'out', to: 'leaf' }]
      : [{ from: 'start', port: 'out', to: 'a' }, { from: 'start', port: 'out', to: 'b' }];
    const definition = flowDef(slug, nodes, edges);
    store.flows.push({ id: `flow_${slug}`, org_id: 'org_a', slug, title: slug, status: 'active', active_version_id: `ver_${slug}` });
    store.versions.push({ id: `ver_${slug}`, org_id: 'org_a', flow_id: `flow_${slug}`, version_num: 1, definition_json: definition, content_sha256: contentHash(definition) });
  }
  const res = (await (await post({ definition: subflowParent('order-router', { type: 'subflow', flowSlug: 'diamond-0', flowVersionId: 'ver_diamond-0' }), runIds: ['run_1'] })).json()) as any;
  const result = res.results[0];
  assert.equal(result.inconclusive, true);
  assert.ok(result.inconclusiveReasons.includes('SUBFLOW_EXPANSION_BUDGET_EXCEEDED:child'));
  assert.equal(result.statusDiff.resolvedError, false);
  assert.ok(result.predictedSideEffects.some((e: Row) => e.nodeId === 'child' && e.sideEffects === 'unknown'));
  assert.ok(result.predictedSideEffects.length <= 101);
  assert.deepEqual(store.writes, []);
});

test('shadow replay treats simulated hold_until outcomes as synthetic and never clears a historical timeout failure', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const holdDef = flowDef(
    'hold-flow',
    [
      { id: 'wait_paid', type: 'hold_until', eventName: 'order_paid', correlationKey: 'ord_1' },
      { id: 'paid', type: 'noop' },
      { id: 'timed_out', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'wait_paid' },
      { from: 'wait_paid', port: 'matched', to: 'paid' },
      { from: 'wait_paid', port: 'timeout', to: 'timed_out' },
    ],
  );
  addHistoricalFlow(store, 'hold-flow', holdDef, ['wait_paid', 'timed_out'], 'failed');
  const res = (await (await post({ definition: holdDef, runIds: ['run_hold-flow'] }, 'hold-flow')).json()) as any;
  const result = res.results[0];
  assert.equal(result.inconclusive, true);
  assert.ok(result.inconclusiveReasons.includes('SIMULATED_EXTERNAL_RESULT:wait_paid'));
  assert.equal(result.statusDiff.candidateStatus, 'succeeded');
  assert.equal(result.statusDiff.resolvedError, false);
  assert.equal(res.summary.resolvedErrors, 0);
});

test('shadow replay classifies an http_request with explicit side effects as a write even for GET and HEAD', async () => {
  const store = seedStore();
  store.runs.find(r => r.id === 'run_h1')!.trigger_payload_json = { order_id: 'o_h1' };
  const post = shadowClient(store);
  for (const [method, sideEffects] of [['GET', 'non_idempotent'], ['HEAD', 'idempotent']] as const) {
    const definition = httpDef('http-flow', 'https://api.example.test/orders/1');
    Object.assign(definition.nodes[0], { method, sideEffects, idempotencyKey: { $expr: "concat('k-', trigger.order_id)" } });
    const res = (await (await post({ definition, runIds: ['run_h1'] }, 'http-flow')).json()) as any;
    const result = res.results[0];
    assert.deepEqual(result.seededReadOnlyNodes, [], method);
    assert.deepEqual(result.predictedSideEffects.map((e: Row) => [e.nodeId, e.sideEffects, e.wouldExecuteWrite, e.executed]), [['fetch', sideEffects, true, false]], method);
    assert.equal(result.blockedExternalWrites, 1, method);
  }
  const plain = httpDef('http-flow', 'https://api.example.test/orders/1');
  Object.assign(plain.nodes[0], { sideEffects: 'none' });
  const readRes = (await (await post({ definition: plain, runIds: ['run_h1'] }, 'http-flow')).json()) as any;
  assert.deepEqual(readRes.results[0].predictedSideEffects, []);
  const options = httpDef('http-flow', 'https://api.example.test/orders/1');
  Object.assign(options.nodes[0], { method: 'OPTIONS' });
  const optionsRes = (await (await post({ definition: options, runIds: ['run_h1'] }, 'http-flow')).json()) as any;
  assert.deepEqual(optionsRes.results[0].predictedSideEffects, []);
});

test('shadow replay only strips metadata at schema boundaries so business data named ui and pinData stays executable', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const chain = (outputUi: unknown): Row =>
    flowDef(
      'chain-flow',
      [
        { id: 'shape', type: 'transform', output: { ui: outputUi, pinData: { a: 1 } } },
        { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } },
        { id: 'done', type: 'noop' },
      ],
      [
        { from: 'start', port: 'out', to: 'shape' },
        { from: 'shape', port: 'out', to: 'lookup' },
        { from: 'lookup', port: 'out', to: 'done' },
      ],
    );
  addHistoricalFlow(store, 'chain-flow', chain({ x: 1 }), ['shape', 'lookup', 'done']);
  const same = (await (await post({ definition: chain({ x: 1 }), runIds: ['run_chain-flow'] }, 'chain-flow')).json()) as any;
  assert.deepEqual(same.results[0].seededReadOnlyNodes, ['lookup']);
  const changed = (await (await post({ definition: chain({ x: 2 }), runIds: ['run_chain-flow'] }, 'chain-flow')).json()) as any;
  assert.deepEqual(changed.results[0].seededReadOnlyNodes, []);
  assert.ok(changed.results[0].inconclusiveReasons.includes('UNVERIFIED_READ:lookup'));

  const routed = flowDef(
    'route-flow',
    [
      { id: 'shape', type: 'transform', output: { ui: { b: 2 }, pinData: { a: 1 } } },
      { id: 'pin_check', type: 'branch', condition: { op: 'eq', path: 'steps.shape.output.pinData.a', value: 1 } },
      { id: 'ui_check', type: 'branch', condition: { op: 'eq', path: 'steps.shape.output.ui.b', value: 2 } },
      { id: 'kept', type: 'noop' },
      { id: 'lost', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'shape' },
      { from: 'shape', port: 'out', to: 'pin_check' },
      { from: 'pin_check', port: 'true', to: 'ui_check' },
      { from: 'pin_check', port: 'false', to: 'lost' },
      { from: 'ui_check', port: 'true', to: 'kept' },
      { from: 'ui_check', port: 'false', to: 'lost' },
    ],
  );
  Object.assign(routed, { pinData: { shape: { ui: 'discarded' } }, ui: { zoom: 1 } });
  addHistoricalFlow(store, 'route-flow', routed, ['shape', 'pin_check', 'ui_check', 'kept'], 'succeeded', 'run_route-flow', 15);
  const res = (await (await post({ definition: routed, runIds: ['run_route-flow'] }, 'route-flow')).json()) as any;
  assert.deepEqual(res.results[0].branchRouteDiff.candidateNodes, ['shape', 'pin_check', 'ui_check', 'kept']);
  assert.equal(res.results[0].branchRouteDiff.routesMatch, true);
});

test('shadow replay selects historical runs by effective status with the output validation mask', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  store.kv.push({ org_id: 'org_a', namespace: '_sync_output_validation', key: 'run_1', value_json: { rejected: true } });
  const defaultSelection = (await (await post({ versionId: 'ver_1' })).json()) as any;
  const run1 = defaultSelection.results.find((r: Row) => r.runId === 'run_1');
  assert.equal(run1.statusDiff.historicalStatus, 'failed');
  assert.equal(run1.inconclusive, true);
  assert.ok(run1.inconclusiveReasons.includes('SYNC_OUTPUT_VALIDATION_NOT_SIMULATED'));
  assert.equal(run1.statusDiff.resolvedError, false);
  assert.equal(defaultSelection.summary.resolvedErrors, 0);
  const expired = store.kv.find(row => row.key === 'run_1')!;
  expired.value_json = { incomplete: true, lease_until: 1 };
  const expiredSelection = (await (await post({ versionId: 'ver_1', runIds: ['run_1'] })).json()) as any;
  assert.equal(expiredSelection.results[0].statusDiff.historicalStatus, 'failed');
  assert.equal(expiredSelection.results[0].inconclusive, true);
  assert.ok(expiredSelection.results[0].inconclusiveReasons.includes('SYNC_OUTPUT_VALIDATION_NOT_SIMULATED'));
  assert.equal(expiredSelection.results[0].statusDiff.resolvedError, false);
  assert.equal(expiredSelection.summary.resolvedErrors, 0);
  expired.value_json = { lease_until: 4_102_444_800 };
  const pendingSelection = (await (await post({ versionId: 'ver_1' })).json()) as any;
  assert.ok(!pendingSelection.results.some((r: Row) => r.runId === 'run_1'));
  const explicit = (await (await post({ versionId: 'ver_1', runIds: ['run_1'] })).json()) as any;
  assert.equal(explicit.results[0].statusDiff.historicalStatus, 'running');
  assert.ok(explicit.results[0].inconclusiveReasons.includes('NON_TERMINAL_HISTORICAL_RUN'));
  assert.equal(explicit.results[0].statusDiff.resolvedError, false);
});

test('shadow replay marks a simulator step ceiling as inconclusive instead of a new error', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const loop = loopDef('loop-flow');
  store.runs.find(row => row.id === 'run_lp1')!.trigger_payload_json = { items: Array.from({ length: 2001 }, (_, index) => index) };
  const res = (await (await post({ definition: loop, runIds: ['run_lp1'] }, 'loop-flow')).json()) as any;
  const result = res.results[0];
  assert.equal(result.inconclusive, true);
  assert.ok(result.inconclusiveReasons.includes('SIMULATION_STEP_LIMIT_EXCEEDED'));
  assert.equal(result.statusDiff.newError, false);
  assert.equal(result.statusDiff.resolvedError, false);
  assert.equal(res.summary.newErrors, 0);
});

test('shadow replay evaluates candidate trigger filter on event triggers but not manual triggers', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const manualWithFilter = routerDefinition(1000);
  manualWithFilter.trigger = { id: 'start', type: 'manual', filter: { op: 'eq', path: 'order_id', value: 'o_other' } };
  const manualRes = (await (await post({ definition: manualWithFilter, runIds: ['run_1'] })).json()) as any;
  assert.equal(manualRes.results[0].triggerFilteredOut, false);
  assert.equal(manualRes.results[0].statusDiff.candidateStatus, 'succeeded');

  const eventFlowDef = (filter?: Row): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'filtered-events',
    title: 'Filtered events',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'connections_event', eventName: 'order_created', ...(filter ? { filter } : {}) },
    nodes: [
      { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'lookup' },
      { from: 'lookup', port: 'out', to: 'done' },
    ],
  });
  addHistoricalFlow(store, 'filtered-events', eventFlowDef(), ['lookup', 'done'], 'succeeded', 'run_fe_1', 16);
  store.runs.find(r => r.id === 'run_fe_1')!.trigger_payload_json = { event_name: 'order_created', order_id: 'o_small' };
  const filtered = eventFlowDef({ op: 'eq', path: 'order_id', value: 'o_other' });
  const res = (await (await post({ definition: filtered, runIds: ['run_fe_1'] }, 'filtered-events')).json()) as any;
  const result = res.results[0];
  assert.equal(result.triggerFilteredOut, true);
  assert.deepEqual(result.branchRouteDiff, {
    historicalNodes: ['lookup', 'done'],
    candidateNodes: [],
    addedNodes: [],
    removedNodes: ['lookup', 'done'],
    divergedAtNodeId: 'lookup',
    routesMatch: false,
  });
  assert.deepEqual(result.statusDiff, { historicalStatus: 'succeeded', candidateStatus: 'filtered_out', newError: false, resolvedError: false, candidateErrors: [] });
  assert.deepEqual(result.predictedSideEffects, []);
  assert.equal(res.summary.divergedRoutes, 1);

  const matching = eventFlowDef({ op: 'eq', path: 'order_id', value: 'o_small' });
  const kept = (await (await post({ definition: matching, runIds: ['run_fe_1'] }, 'filtered-events')).json()) as any;
  assert.equal(kept.results[0].triggerFilteredOut, false);
  assert.equal(kept.results[0].statusDiff.candidateStatus, 'succeeded');
});

test('bundle exports pending, failed and dropped callbacks without invented digests or delivery times', async () => {
  const store = seedStore();
  const app = makeApp(store);
  store.deliveredAudit = [];
  store.kv = [{ org_id: 'org_a', namespace: '_agent_cb_outbox', key: 'cb_1:v1:run_2:run.completed', value_json: { run_record_id: 'run_2', delivery_id: 'cbdel_pending_2', event: 'run.completed', payload_snapshot: { status: 'succeeded' } } }];
  store.dedupe = [
    { org_id: 'org_a', scope: '_agent_cb_sent', dedupe_key: 'cb_3:v1:run_2:run.failed', metadata_json: { delivery_id: 'cbdel_failed_2', callback_id: 'cb_3', event: 'run.failed', failed: true, payload_sha256: callbackPayloadSha256(deliveredPayload) }, created_at: new Date(Date.UTC(2026, 11, 2, 10, 7)) },
    { org_id: 'org_a', scope: '_agent_cb_sent', dedupe_key: 'cb_4:v1:run_2:run.failed', metadata_json: { delivery_id: 'cbdel_dropped_2', callback_id: 'cb_4', event: 'run.failed', dropped: true }, created_at: new Date(Date.UTC(2026, 11, 2, 10, 8)) },
    { org_id: 'org_a', scope: '_agent_cb_sent', dedupe_key: 'cb_1:v1:run_2:run.completed', metadata_json: { delivery_id: 'cbdel_sent_2', callback_id: 'cb_1', event: 'run.completed', payload_sha256: callbackPayloadSha256(deliveredPayload) }, created_at: new Date(Date.UTC(2026, 11, 2, 10, 6)) },
  ];
  const res = (await (await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-a') })).json()) as any;
  const byId = new Map<string, Row>(res.bundle.callbacks.map((cb: Row) => [cb.deliveryId, cb]));
  assert.deepEqual(byId.get('cbdel_pending_2'), { deliveryId: 'cbdel_pending_2', eventType: 'run.completed', status: 'pending', payloadSha256: null, deliveredAt: null });
  assert.equal(byId.get('cbdel_failed_2')!.status, 'failed');
  assert.equal(byId.get('cbdel_failed_2')!.deliveredAt, null);
  assert.equal(byId.get('cbdel_failed_2')!.payloadSha256, callbackPayloadSha256(deliveredPayload));
  assert.equal(byId.get('cbdel_dropped_2')!.status, 'dropped');
  assert.equal(byId.get('cbdel_dropped_2')!.deliveredAt, null);
  assert.equal(byId.get('cbdel_sent_2')!.status, 'delivered');
  assert.equal(byId.get('cbdel_sent_2')!.deliveredAt, '2026-12-02T10:06:00.000Z');
  assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(res.bundle))).ok, true);
});

test('bundle SQL length cap rejects oversized approval fields and ignores non-approval steps', async () => {
  const store = seedStore();
  const app = makeApp(store);
  const definition = flowDef(
    'order-router',
    [
      { id: 'gate_ok', type: 'approval' },
      { id: 'gate_big_warrant', type: 'approval' },
      { id: 'gate_big_warrant_action', type: 'approval' },
      { id: 'gate_big_decision', type: 'approval' },
      { id: 'query_hostile', type: 'query', tool: 'shop_getOrder', schemaHash: pinA },
    ],
    [],
  );
  const mk = addWarrantRun(store, definition, 'ver_cap', 'run_cap');
  mk('gate_ok', 1, { decision: 'approved', actionId: 'act_ok', warrant: { warrantId: 'war_ok', actionId: 'act_ok' } }, 'act_ok');
  mk('gate_big_warrant', 2, { decision: 'approved', actionId: 'act_bw', warrant: { warrantId: `war_${'a'.repeat(300)}`, actionId: 'act_bw' } }, 'act_bw');
  mk('gate_big_warrant_action', 3, { decision: 'approved', actionId: 'act_bwa', warrant: { warrantId: 'war_should_not_pass', actionId: 'x'.repeat(300) } }, 'act_bwa');
  mk('gate_big_decision', 4, { decision: 'd'.repeat(300), actionId: 'act_bd', warrant: { warrantId: 'war_bd', actionId: 'act_bd' } }, 'act_bd');
  mk('query_hostile', 5, { decision: { huge: 'y'.repeat(1000) }, actionId: 'z'.repeat(1000), warrant: { warrantId: 'war_query', actionId: 'w'.repeat(1000) } }, 'act_q');
  const res = (await (await app.request('/v1/runs/run_cap/bundle', { headers: auth('admin-a') })).json()) as any;
  assert.equal(res.ok, true);
  const byNode = (id: string) => res.bundle.steps.find((step: Row) => step.nodeId === id);
  assert.equal(byNode('gate_ok').warrantId, 'war_ok');
  assert.equal(byNode('gate_big_warrant').warrantId, undefined);
  assert.equal(byNode('gate_big_warrant_action').warrantId, undefined);
  assert.equal(byNode('gate_big_decision').warrantId, undefined);
  assert.equal(byNode('query_hostile').warrantId, undefined);
  assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(res.bundle))).ok, true);
});

test('shadow replay checks trigger type, connections_event eventName and webhook eventTypes before simulating', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const connDef = (eventName: string): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'conn-flow',
    title: 'Conn flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'connections_event', eventName },
    nodes: [writeNode('post')],
    edges: [{ from: 'start', port: 'out', to: 'post' }],
  });
  addHistoricalFlow(store, 'conn-flow', connDef('order_created'), ['post'], 'succeeded', 'run_conn_1', 16);
  store.runs.find(r => r.id === 'run_conn_1')!.trigger_payload_json = { event_name: 'order_created', id: 'ord_1' };

  const switchedEvent = (await (await post({ definition: connDef('order_cancelled'), runIds: ['run_conn_1'] }, 'conn-flow')).json()) as any;
  assert.equal(switchedEvent.results[0].triggerFilteredOut, true);
  assert.equal(switchedEvent.results[0].statusDiff.candidateStatus, 'filtered_out');
  assert.deepEqual(switchedEvent.results[0].branchRouteDiff.candidateNodes, []);
  assert.deepEqual(switchedEvent.results[0].predictedSideEffects, []);
  assert.equal(switchedEvent.results[0].blockedExternalWrites, 0);
  assert.equal(switchedEvent.results[0].statusDiff.newError, false);
  assert.equal(switchedEvent.results[0].statusDiff.resolvedError, false);
  assert.equal(switchedEvent.summary.totalBlockedExternalWrites, 0);

  const matchingEvent = (await (await post({ definition: connDef('order_created'), runIds: ['run_conn_1'] }, 'conn-flow')).json()) as any;
  assert.equal(matchingEvent.results[0].triggerFilteredOut, false);
  assert.equal(matchingEvent.results[0].blockedExternalWrites, 1);

  const switchedTriggerType = { ...connDef('order_created'), trigger: { id: 'start', type: 'manual' } };
  const triggerTypeRes = (await (await post({ definition: switchedTriggerType, runIds: ['run_conn_1'] }, 'conn-flow')).json()) as any;
  assert.equal(triggerTypeRes.results[0].triggerFilteredOut, true);
  assert.equal(triggerTypeRes.results[0].statusDiff.candidateStatus, 'filtered_out');
  assert.deepEqual(triggerTypeRes.results[0].predictedSideEffects, []);
  assert.equal(triggerTypeRes.results[0].blockedExternalWrites, 0);

  const webhookDef = (eventTypes?: string[], provider?: string): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'wh-flow',
    title: 'Webhook flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'webhook',
      ...(provider ? { provider } : {}),
      ...(eventTypes ? { eventTypes } : {}),
    },
    nodes: [writeNode('post')],
    edges: [{ from: 'start', port: 'out', to: 'post' }],
  });
  addHistoricalFlow(store, 'wh-flow', webhookDef(['orders/create'], 'shopify'), ['post'], 'succeeded', 'run_wh_1', 17);
  store.runs.find(r => r.id === 'run_wh_1')!.trigger_payload_json = { provider: 'shopify', eventType: 'orders/create', id: 'o_wh' };

  const whMismatch = (await (await post({ definition: webhookDef(['orders/cancelled'], 'shopify'), runIds: ['run_wh_1'] }, 'wh-flow')).json()) as any;
  assert.equal(whMismatch.results[0].triggerFilteredOut, true);
  assert.equal(whMismatch.results[0].statusDiff.candidateStatus, 'filtered_out');
  assert.equal(whMismatch.results[0].blockedExternalWrites, 0);

  const whMatch = (await (await post({ definition: webhookDef(['orders/create', 'orders/paid'], 'shopify'), runIds: ['run_wh_1'] }, 'wh-flow')).json()) as any;
  assert.equal(whMatch.results[0].triggerFilteredOut, false);
  assert.equal(whMatch.results[0].blockedExternalWrites, 1);

  addHistoricalFlow(store, 'wh-explicit-missing', { ...webhookDef(undefined, 'shopify'), slug: 'wh-explicit-missing' }, ['post'], 'succeeded', 'run_wh_missing_type', 17);
  store.runs.find(r => r.id === 'run_wh_missing_type')!.trigger_payload_json = { provider: 'shopify', id: 'o_wh_no_type' };
  const whAbsent = (await (await post({ definition: { ...webhookDef(['orders/create'], 'shopify'), slug: 'wh-explicit-missing' }, runIds: ['run_wh_missing_type'] }, 'wh-explicit-missing')).json()) as any;
  assert.equal(whAbsent.results[0].inconclusive, true);
  assert.ok(whAbsent.results[0].inconclusiveReasons.includes('WEBHOOK_EVENT_TYPE_UNAVAILABLE'));
  assert.equal(whAbsent.results[0].statusDiff.candidateStatus, 'skipped');
  assert.deepEqual(whAbsent.results[0].predictedSideEffects, []);
  assert.equal(whAbsent.results[0].blockedExternalWrites, 0);
});

test('shadow replay treats wait as a synthetic result and never clears historical INVALID_WAIT failures', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const waitDef = flowDef(
    'wait-flow',
    [
      { id: 'pause', type: 'wait', durationSeconds: 60 },
      { id: 'done', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'pause' },
      { from: 'pause', port: 'out', to: 'done' },
    ],
  );
  addHistoricalFlow(store, 'wait-flow', waitDef, ['pause'], 'failed', 'run_wait_fail', 18);
  const pauseStep = store.steps.find(step => step.id === 'run_wait_fail_pause')!;
  pauseStep.status = 'failed';
  pauseStep.error_summary = 'INVALID_WAIT';
  const res = (await (await post({ definition: waitDef, runIds: ['run_wait_fail'] }, 'wait-flow')).json()) as any;
  const result = res.results[0];
  assert.equal(result.inconclusive, true);
  assert.ok(result.inconclusiveReasons.includes('SIMULATED_EXTERNAL_RESULT:pause'));
  assert.equal(result.statusDiff.candidateStatus, 'succeeded');
  assert.equal(result.statusDiff.resolvedError, false);
  assert.equal(res.summary.resolvedErrors, 0);
});

test('shadow replay statically inspects all parallel branches for losing and failed branch writes', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const parallelBranchesDef = flowDef(
    'par-flow',
    [
      { id: 'fork', type: 'parallel', branches: ['a_fail_branch', 'b_win_branch', 'c_lose_branch'] },
      writeNode('write_before_fail'),
      { id: 'a_fail', type: 'aggregate', items: { $expr: 'trigger.bad' }, op: 'sum' },
      { id: 'b_ok', type: 'transform', output: { ok: true } },
      writeNode('write_losing'),
      { id: 'join', type: 'merge', mode: 'first_completed' },
      { id: 'done', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'a_fail_branch', to: 'write_before_fail' },
      { from: 'write_before_fail', port: 'out', to: 'a_fail' },
      { from: 'a_fail', port: 'out', to: 'join' },
      { from: 'fork', port: 'b_win_branch', to: 'b_ok' },
      { from: 'b_ok', port: 'out', to: 'join' },
      { from: 'fork', port: 'c_lose_branch', to: 'write_losing' },
      { from: 'write_losing', port: 'out', to: 'join' },
      { from: 'join', port: 'out', to: 'done' },
    ],
  );
  addHistoricalFlow(store, 'par-flow', parallelBranchesDef, ['fork', 'b_ok', 'join', 'done'], 'failed', 'run_par_1', 19);
  store.runs.find(r => r.id === 'run_par_1')!.trigger_payload_json = { id: 'p_1', bad: ['not-a-num'] };
  const res = (await (await post({ definition: parallelBranchesDef, runIds: ['run_par_1'] }, 'par-flow')).json()) as any;
  const result = res.results[0];
  assert.equal(result.inconclusive, true);
  assert.ok(result.inconclusiveReasons.includes('PARALLEL_BRANCHES_NOT_CONCURRENTLY_SIMULATED:fork'));
  assert.equal(result.statusDiff.resolvedError, false);
  assert.equal(res.summary.resolvedErrors, 0);
  const byWriteId = new Map<string, Row>(result.predictedSideEffects.map((e: Row) => [e.nodeId, e]));
  assert.equal(byWriteId.get('write_before_fail')?.staticEstimate, true);
  assert.equal(byWriteId.get('write_before_fail')?.potential, true);
  assert.equal(byWriteId.get('write_losing')?.staticEstimate, true);
  assert.equal(byWriteId.get('write_losing')?.potential, true);
  assert.equal(result.blockedExternalWrites, 2);

  const branchPortDef = flowDef(
    'par-ports',
    [
      { id: 'fork', type: 'parallel' },
      writeNode('win_write'),
      writeNode('lose_write'),
      { id: 'join', type: 'merge', mode: 'first_completed' },
    ],
    [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'branch_a', to: 'win_write' },
      { from: 'fork', port: 'branch_b', to: 'lose_write' },
      { from: 'win_write', port: 'out', to: 'join' },
      { from: 'lose_write', port: 'out', to: 'join' },
    ],
  );
  addHistoricalFlow(store, 'par-ports', branchPortDef, ['fork', 'win_write', 'join'], 'succeeded', 'run_par_2', 20);
  store.runs.find(r => r.id === 'run_par_2')!.trigger_payload_json = { id: 'p_2' };
  const portsRes = (await (await post({ definition: branchPortDef, runIds: ['run_par_2'] }, 'par-ports')).json()) as any;
  const portsById = new Map<string, Row>(portsRes.results[0].predictedSideEffects.map((e: Row) => [e.nodeId, e]));
  assert.equal(portsById.get('win_write')?.count, 1);
  assert.equal(portsById.get('win_write')?.staticEstimate, undefined);
  assert.equal(portsById.get('lose_write')?.staticEstimate, true);
  assert.equal(portsById.get('lose_write')?.potential, true);
  assert.equal(portsRes.results[0].blockedExternalWrites, 2);
  assert.ok(portsRes.results[0].inconclusiveReasons.includes('PARALLEL_BRANCHES_NOT_CONCURRENTLY_SIMULATED:fork'));
});

test('replay bundles hash effective workflow trigger without _replayAudit and include verified replayAudit metadata', async () => {
  const store = seedStore();
  const app = makeApp(store, { provenanceSigningKey: { keyId: 'audit-2026', secret: signingMaterial } });
  const run = store.runs.find(row => row.id === 'run_1')!;
  const effectiveTrigger = { order_id: 'o_replayed', amount: 42 };
  run.trigger_payload_json = {
    ...effectiveTrigger,
    _replayAudit: {
      actorId: 'actor_admin_a',
      orgRole: 'admin',
      sourceRunId: 'run_0',
      fromNodeId: 'is_big',
      overridePolicy: true,
      blockedNodes: ['notify'],
    },
  };
  store.replayAuditLog.push({ org_id: 'org_a', resource_id: 'run_1' });
  const res = await app.request('/v1/runs/run_1/bundle', { headers: auth('admin-a') });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.bundle.triggerPayloadSha256, `sha256:${sha256Hex(canonicalizeJson(effectiveTrigger))}`);
  assert.deepEqual(body.bundle.replayAudit, {
    actorId: 'actor_admin_a',
    orgRole: 'admin',
    sourceRunId: 'run_0',
    fromNodeId: 'is_big',
    overridePolicy: true,
    blockedNodes: ['notify'],
  });
  const verified = verifyRunProvenanceBundle(JSON.parse(JSON.stringify(body.bundle)), {
    hmacKey: signingMaterial,
    expectedKeyId: 'audit-2026',
    requireSignature: true,
  });
  assert.equal(verified.ok, true, JSON.stringify(verified.errors));

  const minted = ['flcb', 's'.repeat(32)].join('_');
  run.trigger_payload_json = {
    ...effectiveTrigger,
    _replayAudit: { sourceRunId: 'run_0', fromNodeId: 'is_big', actorId: minted },
  };
  const rejected = await app.request('/v1/runs/run_1/bundle', { headers: auth('admin-a') });
  assert.equal(rejected.status, 500);
  assert.equal((await rejected.text()).includes(minted), false);
});

test('bundle export and shadow replay fail closed on minted Flows credentials across all prefixes', async () => {
  const tokens = [
    ['flw', 'a'.repeat(32)].join('_'),
    ['flf', 'b'.repeat(32)].join('_'),
    ['flc', 'c'.repeat(32)].join('_'),
    ['flcb', 'd'.repeat(32)].join('_'),
  ];
  for (const token of tokens) {
    const store = seedStore();
    const app = makeApp(store);
    const run = store.runs.find(row => row.id === 'run_1')!;
    run.workflow_id = `org_a:order-router:agent:${token}`;

    const bundleRes = await app.request('/v1/runs/run_1/bundle', { headers: auth('admin-a') });
    assert.equal(bundleRes.status, 500, token);
    assert.equal((await bundleRes.text()).includes(token), false, token);

    const shadowRes = await app.request('/v1/flows/order-router/shadow-replay', {
      method: 'POST',
      headers: { ...auth('editor-a'), 'content-type': 'application/json' },
      body: JSON.stringify({ versionId: 'ver_1', runIds: ['run_1'] }),
    });
    assert.equal(shadowRes.status, 500, token);
    assert.equal((await shadowRes.text()).includes(token), false, token);

    const reqRes = await app.request('/v1/flows/order-router/shadow-replay', {
      method: 'POST',
      headers: { ...auth('editor-a'), 'content-type': 'application/json' },
      body: JSON.stringify({ versionId: token }),
    });
    assert.equal(reqRes.status, 400, token);
    assert.equal(((await reqRes.json()) as any).error, 'raw_secrets_forbidden', token);
  }
});

test('shadow replay marks persisted output_rejected and output_validation_incomplete failures inconclusive without markers', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const run = store.runs.find(row => row.id === 'run_1')!;
  for (const errSummary of ['output_rejected', 'output_validation_incomplete']) {
    run.status = 'failed';
    run.error_summary = errSummary;
    const res = (await (await post({ versionId: 'ver_1', runIds: ['run_1'] })).json()) as any;
    const result = res.results[0];
    assert.equal(result.statusDiff.historicalStatus, 'failed', errSummary);
    assert.equal(result.statusDiff.candidateStatus, 'succeeded', errSummary);
    assert.equal(result.inconclusive, true, errSummary);
    assert.ok(result.inconclusiveReasons.includes('SYNC_OUTPUT_VALIDATION_NOT_SIMULATED'), errSummary);
    assert.equal(result.statusDiff.resolvedError, false, errSummary);
    assert.equal(res.summary.resolvedErrors, 0, errSummary);
  }
});

test('shadow replay never reports scoped dedupe flows as falsely resolved', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const dedupeDef = (scopeKey: string): Row =>
    flowDef(
      'dedupe-flow',
      [
        { id: 'seen', type: 'dedupe', input: { $expr: 'trigger.items' }, key: 'loop.item.id', scopeKey },
        { id: 'non_empty', type: 'branch', condition: { $expr: 'len(steps.seen.output) > 0' } },
        { id: 'done', type: 'noop' },
        { id: 'empty_err', type: 'stop_and_error', message: 'duplicate_batch' },
      ],
      [
        { from: 'start', port: 'out', to: 'seen' },
        { from: 'seen', port: 'out', to: 'non_empty' },
        { from: 'non_empty', port: 'true', to: 'done' },
        { from: 'non_empty', port: 'false', to: 'empty_err' },
      ],
    );
  addHistoricalFlow(store, 'dedupe-flow', dedupeDef('orders'), ['seen', 'non_empty', 'empty_err'], 'failed', 'run_dedupe_1', 21);
  store.runs.find(r => r.id === 'run_dedupe_1')!.trigger_payload_json = { items: [{ id: 'o_1' }] };
  const seenStep = store.steps.find(s => s.id === 'run_dedupe_1_seen')!;
  seenStep.output_json = [];

  const unchanged = (await (await post({ definition: dedupeDef('orders'), runIds: ['run_dedupe_1'] }, 'dedupe-flow')).json()) as any;
  assert.equal(unchanged.results[0].statusDiff.candidateStatus, 'failed');
  assert.equal(unchanged.results[0].statusDiff.resolvedError, false);
  assert.equal(unchanged.summary.resolvedErrors, 0);

  const scopeChanged = (await (await post({ definition: dedupeDef('orders_v2'), runIds: ['run_dedupe_1'] }, 'dedupe-flow')).json()) as any;
  assert.equal(scopeChanged.results[0].inconclusive, true);
  assert.ok(scopeChanged.results[0].inconclusiveReasons.includes('PERSISTENT_DEDUPE_NOT_SIMULATED:seen'));
  assert.equal(scopeChanged.results[0].statusDiff.resolvedError, false);
  assert.equal(scopeChanged.summary.resolvedErrors, 0);

  seenStep.status = 'failed';
  seenStep.output_json = null;
  const failedDedupe = (await (await post({ definition: dedupeDef('orders'), runIds: ['run_dedupe_1'] }, 'dedupe-flow')).json()) as any;
  assert.equal(failedDedupe.results[0].inconclusive, true);
  assert.ok(failedDedupe.results[0].inconclusiveReasons.includes('PERSISTENT_DEDUPE_NOT_SIMULATED:seen'));
  assert.equal(failedDedupe.results[0].statusDiff.resolvedError, false);
  assert.equal(failedDedupe.summary.resolvedErrors, 0);
});

test('user-supplied _replayAudit without run.replayed audit record is preserved in bundles and shadow replay', async () => {
  const store = seedStore();
  const app = makeApp(store);
  const post = shadowClient(store);
  const spoofedPayload = { order_id: 'o_small', _replayAudit: { sourceRunId: 'fake', fromNodeId: 'lookup' } };
  store.runs.find(row => row.id === 'run_1')!.trigger_payload_json = spoofedPayload;

  const bundleRes = await app.request('/v1/runs/run_1/bundle', { headers: auth('admin-a') });
  assert.equal(bundleRes.status, 200);
  const bundleBody = (await bundleRes.json()) as any;
  assert.equal(bundleBody.bundle.triggerPayloadSha256, `sha256:${sha256Hex(canonicalizeJson(spoofedPayload))}`);
  assert.equal(bundleBody.bundle.replayAudit, undefined);
  assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(bundleBody.bundle))).ok, true);

  const shadowRes = (await (await post({ versionId: 'ver_1', runIds: ['run_1'] })).json()) as any;
  assert.equal(shadowRes.results[0].inconclusive, false);
  assert.equal(shadowRes.results[0].statusDiff.candidateStatus, 'succeeded');
  assert.equal(shadowRes.results[0].branchRouteDiff.routesMatch, true);
});

test('shadow replay inspects HubSpot batch items and handles truncated batches without false filtered_out', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const hsDef = (eventTypes?: string[]): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'hs-flow',
    title: 'HubSpot flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'webhook',
      provider: 'hubspot',
      ...(eventTypes ? { eventTypes } : {}),
    },
    nodes: [
      { id: 'check', type: 'branch', condition: { op: 'eq', path: 'trigger.eventType', value: 'contact.deletion' } },
      writeNode('on_delete'),
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'check' },
      { from: 'check', port: 'true', to: 'on_delete' },
      { from: 'check', port: 'false', to: 'done' },
      { from: 'on_delete', port: 'out', to: 'done' },
    ],
  });
  addHistoricalFlow(store, 'hs-flow', hsDef(), ['check', 'done'], 'succeeded', 'run_hs_1', 22);
  store.runs.find(r => r.id === 'run_hs_1')!.trigger_payload_json = {
    provider: 'hubspot',
    eventType: 'contact.creation',
    id: 'hs_1',
    payload: {
      items: [
        { subscriptionType: 'contact.creation', objectId: 10 },
        { subscriptionType: 'contact.deletion', objectId: 20 },
      ],
    },
  };
  const deletionCandidate = (await (await post({ definition: hsDef(['contact.deletion']), runIds: ['run_hs_1'] }, 'hs-flow')).json()) as any;
  assert.equal(deletionCandidate.results[0].triggerFilteredOut, false);
  assert.equal(deletionCandidate.results[0].statusDiff.candidateStatus, 'succeeded');
  assert.equal(deletionCandidate.results[0].blockedExternalWrites, 1);
  assert.deepEqual(deletionCandidate.results[0].branchRouteDiff.candidateNodes, ['check', 'on_delete', 'done']);

  store.runs.find(r => r.id === 'run_hs_1')!.trigger_payload_json = {
    provider: 'hubspot',
    eventType: 'contact.creation',
    id: 'hs_2',
    payload: { items: [{ subscriptionType: 'contact.creation', objectId: 10 }] },
  };
  const noMatch = (await (await post({ definition: hsDef(['contact.deletion']), runIds: ['run_hs_1'] }, 'hs-flow')).json()) as any;
  assert.equal(noMatch.results[0].triggerFilteredOut, true);
  assert.equal(noMatch.results[0].blockedExternalWrites, 0);

  store.runs.find(r => r.id === 'run_hs_1')!.trigger_payload_json = {
    provider: 'hubspot',
    eventType: 'contact.creation',
    id: 'hs_3',
    payload: { items: { $blobRef: { sha256: 'a'.repeat(64), bytes: 1000 } } },
  };
  const truncated = (await (await post({ definition: hsDef(['contact.deletion']), runIds: ['run_hs_1'] }, 'hs-flow')).json()) as any;
  assert.equal(truncated.results[0].triggerFilteredOut, false);
  assert.equal(truncated.results[0].inconclusive, true);
  assert.ok(truncated.results[0].inconclusiveReasons.includes('WEBHOOK_BATCH_ITEMS_UNAVAILABLE'));
  assert.equal(truncated.results[0].statusDiff.candidateStatus, 'skipped');
});

test('shadow replay validates mcp_tool trigger arguments against candidate inputSchema', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const mcpDef = (inputSchema: Row): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'mcp-flow',
    title: 'MCP flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'mcp_tool', toolName: 'flow_mcp_check', inputSchema },
    nodes: [writeNode('post')],
    edges: [{ from: 'start', port: 'out', to: 'post' }],
  });
  const looseSchema = { type: 'object', properties: { orderId: { type: 'string' } }, additionalProperties: false };
  const strictSchema = {
    type: 'object',
    properties: { orderId: { type: 'string' }, reason: { type: 'string' } },
    required: ['orderId', 'reason'],
    additionalProperties: false,
  };
  addHistoricalFlow(store, 'mcp-flow', mcpDef(looseSchema), ['post'], 'succeeded', 'run_mcp_1', 23);
  store.runs.find(r => r.id === 'run_mcp_1')!.trigger_payload_json = {
    trigger: 'mcp_tool',
    toolName: 'flow_mcp_check',
    id: 'm_1',
    arguments: { orderId: 'o_1' },
  };

  const incompatible = (await (await post({ definition: mcpDef(strictSchema), runIds: ['run_mcp_1'] }, 'mcp-flow')).json()) as any;
  assert.equal(incompatible.results[0].triggerFilteredOut, true);
  assert.equal(incompatible.results[0].statusDiff.candidateStatus, 'filtered_out');
  assert.equal(incompatible.results[0].blockedExternalWrites, 0);

  const compatible = (await (await post({ definition: mcpDef(looseSchema), runIds: ['run_mcp_1'] }, 'mcp-flow')).json()) as any;
  assert.equal(compatible.results[0].triggerFilteredOut, false);
  assert.equal(compatible.results[0].blockedExternalWrites, 1);
});

test('shadow replay simulates respond_to_webhook output.responded for downstream boolean branches', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const replyDef: Row = {
    schema: 'archway.flows.definition.v1',
    slug: 'reply-flow',
    title: 'Reply flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'webhook' },
    nodes: [
      { id: 'reply', type: 'respond_to_webhook', status: 200, body: { ok: true } },
      { id: 'did_reply', type: 'branch', condition: { $expr: 'steps.reply.output.responded' } },
      { id: 'after_reply', type: 'noop' },
      { id: 'missed', type: 'stop_and_error', message: 'not_responded' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'reply' },
      { from: 'reply', port: 'out', to: 'did_reply' },
      { from: 'did_reply', port: 'true', to: 'after_reply' },
      { from: 'did_reply', port: 'false', to: 'missed' },
    ],
  };
  addHistoricalFlow(store, 'reply-flow', replyDef, ['reply', 'did_reply', 'after_reply'], 'succeeded', 'run_reply_1', 24);
  const res = (await (await post({ definition: replyDef, runIds: ['run_reply_1'] }, 'reply-flow')).json()) as any;
  assert.equal(res.results[0].statusDiff.candidateStatus, 'succeeded');
  assert.equal(res.results[0].branchRouteDiff.routesMatch, true);
  assert.deepEqual(res.results[0].branchRouteDiff.candidateNodes, ['reply', 'did_reply', 'after_reply']);
});

test('shadow replay never increments newErrors when a simulation is inconclusive', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const boolBranchDef = flowDef(
    'bool-flow',
    [
      { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } },
      { id: 'flag', type: 'branch', condition: { $expr: 'steps.lookup.output.isVip' } },
      { id: 'done', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'lookup' },
      { from: 'lookup', port: 'out', to: 'flag' },
      { from: 'flag', port: 'true', to: 'done' },
      { from: 'flag', port: 'false', to: 'done' },
    ],
  );
  addHistoricalFlow(store, 'bool-flow', boolBranchDef, ['lookup', 'flag', 'done'], 'succeeded', 'run_bool_1', 25);
  store.steps.find(s => s.id === 'run_bool_1_lookup')!.output_json = { isVip: true };

  const changedArg = structuredClone(boolBranchDef);
  changedArg.nodes[0].args = { orderId: 'fixed_order' };
  const res = (await (await post({ definition: changedArg, runIds: ['run_bool_1'] }, 'bool-flow')).json()) as any;
  const result = res.results[0];
  assert.equal(result.inconclusive, true);
  assert.ok(result.inconclusiveReasons.includes('UNVERIFIED_READ:lookup'));
  assert.equal(result.statusDiff.candidateStatus, 'failed');
  assert.equal(result.statusDiff.newError, false);
  assert.equal(res.summary.newErrors, 0);
});

test('bundle records canonical_json vs postgres_jsonb_text digest encodings for inline and overflow outputs', async () => {
  const store = seedStore();
  store.steps.find(s => s.id === 'run_1_lookup')!.output_sha256 = null;
  const app = makeApp(store);
  store.steps.push({
    id: 'run_1_big_step',
    org_id: 'org_a',
    run_record_id: 'run_1',
    node_id: 'big_step',
    attempt: 1,
    status: 'succeeded',
    input_sha256: null,
    output_sha256: null,
    output_json: { blob: 'x'.repeat(70_000) },
    ledger_action_id: null,
    ledger_receipt_id: null,
    error_summary: null,
    started_at: new Date(Date.UTC(2026, 11, 1, 10, 9, 0)),
    finished_at: new Date(Date.UTC(2026, 11, 1, 10, 9, 30)),
  });
  const res = await app.request('/v1/runs/run_1/bundle', { headers: auth('admin-a') });
  assert.equal(res.status, 200);
  const bundle = ((await res.json()) as any).bundle;
  assert.equal(bundle.triggerPayloadDigestEncoding, 'canonical_json');
  const byNode = (id: string) => bundle.steps.find((step: Row) => step.nodeId === id);
  assert.equal(byNode('lookup').outputDigestEncoding, 'canonical_json');
  assert.equal(byNode('big_step').outputDigestEncoding, 'postgres_jsonb_text');
  assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(bundle))).ok, true);
});

test('shadow replay upstreamSignature invalidates downstream query pin when edge-defined for_each body changes', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const edgeLoopDef = (val: number): Row =>
    flowDef(
      'edge-loop-flow',
      [
        { id: 'each', type: 'for_each', items: { $expr: 'trigger.items' } },
        { id: 'body_tx', type: 'transform', output: { val } },
        { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { results: { $expr: 'steps.each.output.results' } } },
        { id: 'done', type: 'noop' },
      ],
      [
        { from: 'start', port: 'out', to: 'each' },
        { from: 'each', port: 'item', to: 'body_tx' },
        { from: 'each', port: 'after_loop', to: 'lookup' },
        { from: 'lookup', port: 'out', to: 'done' },
      ],
    );
  addHistoricalFlow(store, 'edge-loop-flow', edgeLoopDef(1), ['each', 'lookup', 'done'], 'succeeded', 'run_edge_loop', 26);
  store.runs.find(r => r.id === 'run_edge_loop')!.trigger_payload_json = { items: ['a'] };
  store.steps.find(s => s.id === 'run_edge_loop_each')!.output_json = { count: 1, batchCount: 1, results: [{ val: 1 }] };
  const edgeLookupStep = store.steps.find(s => s.id === 'run_edge_loop_lookup')!;
  edgeLookupStep.output_json = { found: true };
  edgeLookupStep.output_sha256 = workerOutputSha(edgeLookupStep.output_json);

  const unchanged = (await (await post({ definition: edgeLoopDef(1), runIds: ['run_edge_loop'] }, 'edge-loop-flow')).json()) as any;
  assert.deepEqual(unchanged.results[0].seededReadOnlyNodes, ['lookup']);
  assert.equal(unchanged.results[0].inconclusive, false);

  const mutated = (await (await post({ definition: edgeLoopDef(2), runIds: ['run_edge_loop'] }, 'edge-loop-flow')).json()) as any;
  assert.deepEqual(mutated.results[0].seededReadOnlyNodes, []);
  assert.equal(mutated.results[0].inconclusive, true);
  assert.ok(mutated.results[0].inconclusiveReasons.includes('UNVERIFIED_READ:lookup'));
});

test('shadow replay marks failed historical runs with zero recorded steps as inconclusive and never resolved', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const simpleDef = flowDef('zero-step-flow', [{ id: 'done', type: 'noop' }], [{ from: 'start', port: 'out', to: 'done' }]);
  addHistoricalFlow(store, 'zero-step-flow', simpleDef, [], 'failed', 'run_zero_steps', 26);
  store.runs.find(r => r.id === 'run_zero_steps')!.error_summary = 'workflow_execution_failed';

  const res = (await (await post({ definition: simpleDef, runIds: ['run_zero_steps'] }, 'zero-step-flow')).json()) as any;
  const result = res.results[0];
  assert.equal(result.inconclusive, true);
  assert.ok(result.inconclusiveReasons.includes('MISSING_HISTORICAL_STEPS'));
  assert.equal(result.statusDiff.historicalStatus, 'failed');
  assert.equal(result.statusDiff.resolvedError, false);
  assert.equal(res.summary.resolvedErrors, 0);
});

test('shadow replay validates candidate mcp_tool outputSchema against simulated final output', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const mcpOutDef = (outputSchema?: Row): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'mcp-out-flow',
    title: 'MCP output flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'mcp_tool',
      toolName: 'flow_mcp_output',
      inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, additionalProperties: false },
      ...(outputSchema ? { outputSchema } : {}),
    },
    nodes: [{ id: 'shape', type: 'transform', output: { ok: true } }],
    edges: [{ from: 'start', port: 'out', to: 'shape' }],
  });
  addHistoricalFlow(store, 'mcp-out-flow', mcpOutDef(), ['shape'], 'succeeded', 'run_mcp_out_1', 26);
  store.runs.find(r => r.id === 'run_mcp_out_1')!.trigger_payload_json = {
    trigger: 'mcp_tool',
    toolName: 'flow_mcp_output',
    arguments: { orderId: 'o_1' },
  };
  store.mcpModeAudit.push({ org_id: 'org_a', resource_id: 'run_mcp_out_1', mode: 'sync' });
  const strictOutput = {
    type: 'object',
    properties: { ok: { type: 'boolean' }, summary: { type: 'string' } },
    required: ['ok', 'summary'],
  };
  const rejected = (await (await post({ definition: mcpOutDef(strictOutput), runIds: ['run_mcp_out_1'] }, 'mcp-out-flow')).json()) as any;
  assert.equal(rejected.results[0].inconclusive, false);
  assert.equal(rejected.results[0].statusDiff.candidateStatus, 'failed');
  assert.deepEqual(rejected.results[0].statusDiff.candidateErrors, [{ nodeId: null, code: 'output_rejected' }]);
  assert.equal(rejected.results[0].statusDiff.newError, true);
  assert.equal(rejected.summary.newErrors, 1);

  const matchingOutput = {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
  };
  const accepted = (await (await post({ definition: mcpOutDef(matchingOutput), runIds: ['run_mcp_out_1'] }, 'mcp-out-flow')).json()) as any;
  assert.equal(accepted.results[0].inconclusive, false);
  assert.equal(accepted.results[0].statusDiff.candidateStatus, 'succeeded');
  assert.equal(accepted.results[0].statusDiff.newError, false);
  assert.equal(accepted.summary.newErrors, 0);

  store.mcpModeAudit = [{ org_id: 'org_a', resource_id: 'run_mcp_out_1', mode: 'async' }];
  const asyncSkip = (await (await post({ definition: mcpOutDef(strictOutput), runIds: ['run_mcp_out_1'] }, 'mcp-out-flow')).json()) as any;
  assert.equal(asyncSkip.results[0].inconclusive, false);
  assert.equal(asyncSkip.results[0].statusDiff.candidateStatus, 'succeeded');
  assert.equal(asyncSkip.results[0].statusDiff.newError, false);
  assert.equal(asyncSkip.summary.newErrors, 0);

  store.mcpModeAudit = [];
  const unknownMode = (await (await post({ definition: mcpOutDef(strictOutput), runIds: ['run_mcp_out_1'] }, 'mcp-out-flow')).json()) as any;
  assert.equal(unknownMode.results[0].inconclusive, true);
  assert.ok(unknownMode.results[0].inconclusiveReasons.includes('MCP_EXECUTION_MODE_UNKNOWN'));
  assert.equal(unknownMode.results[0].statusDiff.candidateStatus, 'succeeded');
  assert.equal(unknownMode.results[0].statusDiff.newError, false);
  assert.equal(unknownMode.summary.newErrors, 0);
});

test('shadow replay marks HubSpot filter expansion and filter removal inconclusive on filtered historical runs', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const hsFilterDef = (eventTypes?: string[]): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'hs-expand-flow',
    title: 'HubSpot expand flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'webhook',
      provider: 'hubspot',
      ...(eventTypes ? { eventTypes } : {}),
    },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  });
  addHistoricalFlow(store, 'hs-expand-flow', hsFilterDef(['contact.creation']), ['done'], 'succeeded', 'run_hs_exp_1', 26);
  store.runs.find(r => r.id === 'run_hs_exp_1')!.trigger_payload_json = {
    provider: 'hubspot',
    eventType: 'contact.creation',
    id: 'hs_exp_1',
    payload: { items: [{ subscriptionType: 'contact.creation', objectId: 10 }] },
  };

  const expanded = (await (await post({ definition: hsFilterDef(['contact.creation', 'contact.deletion']), runIds: ['run_hs_exp_1'] }, 'hs-expand-flow')).json()) as any;
  assert.equal(expanded.results[0].triggerFilteredOut, false);
  assert.equal(expanded.results[0].inconclusive, true);
  assert.ok(expanded.results[0].inconclusiveReasons.includes('WEBHOOK_BATCH_ITEMS_UNAVAILABLE'));
  assert.equal(expanded.results[0].statusDiff.resolvedError, false);
  assert.equal(expanded.results[0].statusDiff.newError, false);

  const removedFilter = (await (await post({ definition: hsFilterDef(), runIds: ['run_hs_exp_1'] }, 'hs-expand-flow')).json()) as any;
  assert.equal(removedFilter.results[0].triggerFilteredOut, false);
  assert.equal(removedFilter.results[0].inconclusive, true);
  assert.ok(removedFilter.results[0].inconclusiveReasons.includes('WEBHOOK_BATCH_ITEMS_UNAVAILABLE'));
  assert.equal(removedFilter.results[0].statusDiff.resolvedError, false);
  assert.equal(removedFilter.results[0].statusDiff.newError, false);

  const sameFilter = (await (await post({ definition: hsFilterDef(['contact.creation']), runIds: ['run_hs_exp_1'] }, 'hs-expand-flow')).json()) as any;
  assert.equal(sameFilter.results[0].inconclusive, false);
  assert.equal(sameFilter.results[0].statusDiff.candidateStatus, 'succeeded');
});

test('shadow replay enforces form submission validation and chat maxMessageBytes admission rules', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const formDef = (fields: Row[]): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'form-admit-flow',
    title: 'Form admit flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'form', fields },
    nodes: [writeNode('post')],
    edges: [{ from: 'start', port: 'out', to: 'post' }],
  });
  addHistoricalFlow(store, 'form-admit-flow', formDef([{ name: 'email', label: 'Email', type: 'string', required: true }]), ['post'], 'succeeded', 'run_form_1', 26);
  store.runs.find(r => r.id === 'run_form_1')!.trigger_payload_json = {
    type: 'form',
    submissionId: 'sub_1',
    id: 'f_1',
    fields: { email: 'alice@example.test' },
  };
  const stricterForm = formDef([
    { name: 'email', label: 'Email', type: 'string', required: true },
    { name: 'company', label: 'Company', type: 'string', required: true },
  ]);
  const formRejected = (await (await post({ definition: stricterForm, runIds: ['run_form_1'] }, 'form-admit-flow')).json()) as any;
  assert.equal(formRejected.results[0].triggerFilteredOut, true);
  assert.equal(formRejected.results[0].statusDiff.candidateStatus, 'filtered_out');
  assert.deepEqual(formRejected.results[0].predictedSideEffects, []);
  assert.equal(formRejected.results[0].blockedExternalWrites, 0);

  const chatDef = (maxMessageBytes: number): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'chat-admit-flow',
    title: 'Chat admit flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'chat', maxMessageBytes },
    nodes: [writeNode('post')],
    edges: [{ from: 'start', port: 'out', to: 'post' }],
  });
  addHistoricalFlow(store, 'chat-admit-flow', chatDef(1024), ['post'], 'succeeded', 'run_chat_1', 26);
  store.runs.find(r => r.id === 'run_chat_1')!.trigger_payload_json = {
    type: 'chat',
    messageId: 'msg_1',
    sessionId: 'sess_1',
    id: 'c_1',
    message: 'a'.repeat(200),
  };
  const chatRejected = (await (await post({ definition: chatDef(100), runIds: ['run_chat_1'] }, 'chat-admit-flow')).json()) as any;
  assert.equal(chatRejected.results[0].triggerFilteredOut, true);
  assert.equal(chatRejected.results[0].statusDiff.candidateStatus, 'filtered_out');
  assert.deepEqual(chatRejected.results[0].predictedSideEffects, []);
  assert.equal(chatRejected.results[0].blockedExternalWrites, 0);

  const chatAccepted = (await (await post({ definition: chatDef(256), runIds: ['run_chat_1'] }, 'chat-admit-flow')).json()) as any;
  assert.equal(chatAccepted.results[0].triggerFilteredOut, false);
  assert.equal(chatAccepted.results[0].blockedExternalWrites, 1);
});

test('shadow replay flags webhook envelope changes between implicit and explicit archway provider', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const whEnvDef = (provider?: string): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'wh-env-flow',
    title: 'Webhook envelope flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'webhook', ...(provider ? { provider } : {}) },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  });
  addHistoricalFlow(store, 'wh-env-flow', whEnvDef(), ['done'], 'succeeded', 'run_wh_env_1', 26);
  store.runs.find(r => r.id === 'run_wh_env_1')!.trigger_payload_json = { order_id: 'o_raw' };

  const toExplicit = (await (await post({ definition: whEnvDef('archway'), runIds: ['run_wh_env_1'] }, 'wh-env-flow')).json()) as any;
  assert.equal(toExplicit.results[0].inconclusive, true);
  assert.ok(toExplicit.results[0].inconclusiveReasons.includes('WEBHOOK_ENVELOPE_CHANGED'));
  assert.equal(toExplicit.results[0].statusDiff.candidateStatus, 'skipped');
  assert.deepEqual(toExplicit.results[0].predictedSideEffects, []);
  assert.equal(toExplicit.results[0].statusDiff.resolvedError, false);
  assert.equal(toExplicit.results[0].statusDiff.newError, false);

  addHistoricalFlow(store, 'wh-env-exp', { ...whEnvDef('archway'), slug: 'wh-env-exp' }, ['done'], 'succeeded', 'run_wh_env_2', 26);
  store.runs.find(r => r.id === 'run_wh_env_2')!.trigger_payload_json = { provider: 'archway', eventType: 'order.created', payload: { order_id: 'o_wrap' } };

  const toImplicit = (await (await post({ definition: { ...whEnvDef(), slug: 'wh-env-exp' }, runIds: ['run_wh_env_2'] }, 'wh-env-exp')).json()) as any;
  assert.equal(toImplicit.results[0].inconclusive, true);
  assert.ok(toImplicit.results[0].inconclusiveReasons.includes('WEBHOOK_ENVELOPE_CHANGED'));
  assert.equal(toImplicit.results[0].statusDiff.candidateStatus, 'skipped');
});

test('shadow replay rejects forbidden respond_to_webhook headers like Location matching Rust worker', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const badReplyDef: Row = {
    schema: 'archway.flows.definition.v1',
    slug: 'bad-reply-flow',
    title: 'Bad reply flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'webhook' },
    nodes: [{ id: 'reply', type: 'respond_to_webhook', status: 200, headers: { Location: 'https://evil.example' }, body: { ok: true } }],
    edges: [{ from: 'start', port: 'out', to: 'reply' }],
  };
  addHistoricalFlow(store, 'bad-reply-flow', { ...badReplyDef, nodes: [{ id: 'reply', type: 'respond_to_webhook', status: 200, body: { ok: true } }] }, ['reply'], 'succeeded', 'run_bad_reply', 26);
  const res = (await (await post({ definition: badReplyDef, runIds: ['run_bad_reply'] }, 'bad-reply-flow')).json()) as any;
  assert.equal(res.results[0].statusDiff.candidateStatus, 'failed');
  assert.deepEqual(res.results[0].statusDiff.candidateErrors, [{ nodeId: 'reply', code: 'INVALID_WEBHOOK_RESPONSE' }]);
  assert.equal(res.results[0].statusDiff.newError, true);
});

test('bundle preserves legacy and snapshot_blocked callback rows without delivery_id, rejects malformed output_sha256, and accepts unicode workflow ids', async () => {
  const store = seedStore();
  const app = makeApp(store);
  const unicodeRun = store.runs.find(r => r.id === 'run_2')!;
  unicodeRun.workflow_id = 'org_a:order-router:poll:café-99';

  const res = await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-a') });
  assert.equal(res.status, 200);
  const bundle = ((await res.json()) as any).bundle;
  assert.equal(bundle.workflowId, 'org_a:order-router:poll:café-99');
  const legacyBlocked = bundle.callbacks.find((cb: Row) => cb.status === 'dropped' && cb.eventType === 'run.failed');
  assert.ok(legacyBlocked);
  assert.equal(legacyBlocked.deliveryId, `legacy:${sha256Hex('sent:cb_2:v1:run_2:run.failed').slice(0, 32)}`);
  assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(bundle))).ok, true);

  store.steps.find(s => s.id === 'run_1_lookup')!.output_sha256 = 'corrupted-not-sha256';
  const corruptedRes = await app.request('/v1/runs/run_1/bundle', { headers: auth('admin-a') });
  assert.equal(corruptedRes.status, 500);
  assert.deepEqual(await corruptedRes.json(), { ok: false, error: 'bundle_verification_failed' });
});

test('bundle exports legacy delivered callbacks lacking payload_sha256 with payloadHashUnavailable and verifies offline', async () => {
  const store = seedStore();
  const app = makeApp(store);
  store.deliveredAudit = [];
  store.kv = [];
  store.dedupe = [
    {
      org_id: 'org_a',
      scope: '_agent_cb_sent',
      dedupe_key: 'cb_old:v1:run_2:run.completed',
      metadata_json: { callback_id: 'cb_old', event: 'run.completed', attempts: 1, delivery_id: 'cbdel_legacy_no_sha' },
      created_at: new Date(Date.UTC(2026, 11, 2, 10, 6)),
    },
  ];
  const res = await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-a') });
  assert.equal(res.status, 200);
  const bundle = ((await res.json()) as any).bundle;
  assert.deepEqual(bundle.callbacks, [
    {
      deliveryId: 'cbdel_legacy_no_sha',
      eventType: 'run.completed',
      status: 'delivered',
      payloadSha256: null,
      payloadHashUnavailable: true,
      deliveredAt: '2026-12-02T10:06:00.000Z',
    },
  ]);
  assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(bundle))).ok, true);
});

test('shadow replay does not report false MCP outputSchema regression when trailing step is a simulated write', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const mcpWriteDef = (trailingNode: Row): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'mcp-trailing-write',
    title: 'MCP trailing write',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'mcp_tool',
      toolName: 'flow_mcp_trailing_write',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
    },
    nodes: [trailingNode],
    edges: [{ from: 'start', port: 'out', to: trailingNode.id }],
  });
  const connectWriteDef = mcpWriteDef(writeNode('post'));
  addHistoricalFlow(store, 'mcp-trailing-write', connectWriteDef, ['post'], 'succeeded', 'run_mcp_tw_1', 27);
  store.runs.find(r => r.id === 'run_mcp_tw_1')!.trigger_payload_json = {
    trigger: 'mcp_tool',
    toolName: 'flow_mcp_trailing_write',
    id: 'tw_1',
    arguments: { id: 'tw_1' },
  };
  store.mcpModeAudit.push({ org_id: 'org_a', resource_id: 'run_mcp_tw_1', mode: 'sync' });
  const connectRes = (await (await post({ definition: connectWriteDef, runIds: ['run_mcp_tw_1'] }, 'mcp-trailing-write')).json()) as any;
  assert.equal(connectRes.results[0].inconclusive, true);
  assert.ok(connectRes.results[0].inconclusiveReasons.includes('SYNTHETIC_OUTPUT_NOT_VALIDATED'));
  assert.equal(connectRes.results[0].statusDiff.candidateStatus, 'succeeded');
  assert.equal(connectRes.results[0].statusDiff.newError, false);
  assert.equal(connectRes.summary.newErrors, 0);

  const httpPostDef = mcpWriteDef({
    id: 'send_http',
    type: 'http_request',
    method: 'POST',
    url: 'https://api.example.test/orders',
    sideEffects: 'non_idempotent',
    idempotencyKey: { $expr: "concat('h-', trigger.id)" },
    body: { id: 'tw_1' },
  });
  const httpRes = (await (await post({ definition: httpPostDef, runIds: ['run_mcp_tw_1'] }, 'mcp-trailing-write')).json()) as any;
  assert.equal(httpRes.results[0].inconclusive, true);
  assert.ok(httpRes.results[0].inconclusiveReasons.includes('SYNTHETIC_OUTPUT_NOT_VALIDATED'));
  assert.equal(httpRes.results[0].statusDiff.newError, false);
  assert.equal(httpRes.summary.newErrors, 0);
});

test('shadow replay counts approval nodes without governedTool as predicted Action Ledger writes', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const plainApprovalDef = flowDef(
    'plain-approval-flow',
    [{ id: 'gate', type: 'approval', title: 'Human review', ledgerAction: 'org.action.review', target: 'item:1' }],
    [{ from: 'start', port: 'out', to: 'gate' }],
  );
  addHistoricalFlow(store, 'plain-approval-flow', plainApprovalDef, ['gate'], 'succeeded', 'run_plain_appr', 27);
  const res = (await (await post({ definition: plainApprovalDef, runIds: ['run_plain_appr'] }, 'plain-approval-flow')).json()) as any;
  assert.equal(res.results[0].blockedExternalWrites, 1);
  assert.deepEqual(res.results[0].predictedSideEffects, [
    {
      nodeId: 'gate',
      nodeType: 'approval',
      tool: 'ledger.propose_action',
      sideEffects: 'governed',
      wouldExecuteWrite: true,
      executed: false,
      count: 1,
    },
  ]);
  assert.equal(res.summary.totalBlockedExternalWrites, 1);
});

test('shadow replay invalidates downstream HTTP GET pins when tenant.connectProfileSlug changes on a Connect-fed flow', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const chainedDef = (profile: string): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'profile-chain-flow',
    title: 'Profile chain flow',
    tenant: { connectProfileSlug: profile },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'action', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } },
      { id: 'fetch', type: 'http_request', method: 'GET', url: { $expr: "concat('https://api.example.test/orders/', steps.action.output.id)" } },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'action' },
      { from: 'action', port: 'out', to: 'fetch' },
      { from: 'fetch', port: 'out', to: 'done' },
    ],
  });
  addHistoricalFlow(store, 'profile-chain-flow', chainedDef('store-primary'), ['action', 'fetch', 'done'], 'succeeded', 'run_prof_chain', 27);
  store.runs.find(r => r.id === 'run_prof_chain')!.trigger_payload_json = { order_id: 'o_1' };
  const profAction = store.steps.find(s => s.id === 'run_prof_chain_action')!;
  profAction.output_json = { id: '123' };
  profAction.output_sha256 = workerOutputSha(profAction.output_json);
  const profFetch = store.steps.find(s => s.id === 'run_prof_chain_fetch')!;
  profFetch.output_json = { status: 200, body: { ok: true } };
  profFetch.output_sha256 = workerOutputSha(profFetch.output_json);

  const sameProfile = (await (await post({ definition: chainedDef('store-primary'), runIds: ['run_prof_chain'] }, 'profile-chain-flow')).json()) as any;
  assert.deepEqual(sameProfile.results[0].seededReadOnlyNodes, ['action', 'fetch']);
  assert.equal(sameProfile.results[0].inconclusive, false);

  const changedProfile = (await (await post({ definition: chainedDef('store-secondary'), runIds: ['run_prof_chain'] }, 'profile-chain-flow')).json()) as any;
  assert.deepEqual(changedProfile.results[0].seededReadOnlyNodes, []);
  assert.equal(changedProfile.results[0].inconclusive, true);
  assert.ok(changedProfile.results[0].inconclusiveReasons.includes('UNVERIFIED_READ:action'));
  assert.ok(changedProfile.results[0].inconclusiveReasons.includes('UNVERIFIED_READ:fetch'));
});

test('shadow replay matches implicit Archway webhook event derivation (type ?? event_name ?? webhook)', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const implicitWhDef = (eventTypes?: string[]): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'archway-implicit-wh',
    title: 'Archway implicit webhook',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'webhook', ...(eventTypes ? { eventTypes } : {}) },
    nodes: [writeNode('post')],
    edges: [{ from: 'start', port: 'out', to: 'post' }],
  });
  addHistoricalFlow(store, 'archway-implicit-wh', implicitWhDef(), ['post'], 'succeeded', 'run_imp_wh_1', 27);
  store.runs.find(r => r.id === 'run_imp_wh_1')!.trigger_payload_json = {
    type: 'order.cancelled',
    eventType: 'order.created',
    id: 'iw_1',
  };

  const expectsCreated = (await (await post({ definition: implicitWhDef(['order.created']), runIds: ['run_imp_wh_1'] }, 'archway-implicit-wh')).json()) as any;
  assert.equal(expectsCreated.results[0].triggerFilteredOut, true);
  assert.equal(expectsCreated.results[0].statusDiff.candidateStatus, 'filtered_out');
  assert.equal(expectsCreated.results[0].blockedExternalWrites, 0);

  const expectsCancelled = (await (await post({ definition: implicitWhDef(['order.cancelled']), runIds: ['run_imp_wh_1'] }, 'archway-implicit-wh')).json()) as any;
  assert.equal(expectsCancelled.results[0].triggerFilteredOut, false);
  assert.equal(expectsCancelled.results[0].blockedExternalWrites, 1);

  store.runs.find(r => r.id === 'run_imp_wh_1')!.trigger_payload_json = { id: 'iw_default' };
  const expectsDefault = (await (await post({ definition: implicitWhDef(['webhook']), runIds: ['run_imp_wh_1'] }, 'archway-implicit-wh')).json()) as any;
  assert.equal(expectsDefault.results[0].triggerFilteredOut, false);
  assert.equal(expectsDefault.results[0].blockedExternalWrites, 1);

  const rejectsDefault = (await (await post({ definition: implicitWhDef(['order.created']), runIds: ['run_imp_wh_1'] }, 'archway-implicit-wh')).json()) as any;
  assert.equal(rejectsDefault.results[0].triggerFilteredOut, true);
  assert.equal(rejectsDefault.results[0].statusDiff.candidateStatus, 'filtered_out');
  assert.equal(rejectsDefault.results[0].blockedExternalWrites, 0);
});

test('shadow replay filters out historical mcp_tool calls when candidate renames toolName', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const schema = { type: 'object', properties: { orderId: { type: 'string' } }, additionalProperties: false };
  const mcpNamedDef = (toolName: string): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'mcp-rename-flow',
    title: 'MCP rename flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'mcp_tool', toolName, inputSchema: schema },
    nodes: [writeNode('post')],
    edges: [{ from: 'start', port: 'out', to: 'post' }],
  });
  addHistoricalFlow(store, 'mcp-rename-flow', mcpNamedDef('flow_orders_v1'), ['post'], 'succeeded', 'run_mcp_ren_1', 27);
  store.runs.find(r => r.id === 'run_mcp_ren_1')!.trigger_payload_json = {
    trigger: 'mcp_tool',
    toolName: 'flow_orders_v1',
    id: 'mr_1',
    arguments: { orderId: 'o_1' },
  };
  const renamed = (await (await post({ definition: mcpNamedDef('flow_orders_v2'), runIds: ['run_mcp_ren_1'] }, 'mcp-rename-flow')).json()) as any;
  assert.equal(renamed.results[0].triggerFilteredOut, true);
  assert.equal(renamed.results[0].statusDiff.candidateStatus, 'filtered_out');
  assert.deepEqual(renamed.results[0].predictedSideEffects, []);
  assert.equal(renamed.results[0].blockedExternalWrites, 0);
});

test('shadow replay replays is_error_handler runs without falsely filtering by connections_event trigger name', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const errHandlerDef: Row = {
    schema: 'archway.flows.definition.v1',
    slug: 'err-handler-flow',
    title: 'Error handler flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
    nodes: [{ id: 'shape', type: 'transform', output: { failedSlug: { $expr: 'trigger.failedFlowSlug' } } }],
    edges: [{ from: 'start', port: 'out', to: 'shape' }],
  };
  addHistoricalFlow(store, 'err-handler-flow', errHandlerDef, ['shape'], 'succeeded', 'run_err_handler_1', 27);
  const errRun = store.runs.find(r => r.id === 'run_err_handler_1')!;
  errRun.is_error_handler = true;
  errRun.trigger_payload_json = {
    failedRunId: 'temporal_failed_1',
    failedWorkflowId: 'wf_failed_1',
    failedFlowSlug: 'order-router',
    failedNodeId: 'lookup',
    errorSummary: 'UPSTREAM_TIMEOUT',
  };
  const res = (await (await post({ definition: errHandlerDef, runIds: ['run_err_handler_1'] }, 'err-handler-flow')).json()) as any;
  assert.equal(res.results[0].triggerFilteredOut, false);
  assert.equal(res.results[0].statusDiff.candidateStatus, 'succeeded');
  assert.equal(res.results[0].branchRouteDiff.routesMatch, true);
  assert.deepEqual(res.results[0].branchRouteDiff.candidateNodes, ['shape']);
});

test('shadow replay marks historical timed_out runs with recorded steps inconclusive and never resolved', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const simpleDef = flowDef('timeout-step-flow', [{ id: 'done', type: 'noop' }], [{ from: 'start', port: 'out', to: 'done' }]);
  addHistoricalFlow(store, 'timeout-step-flow', simpleDef, ['done'], 'timed_out', 'run_to_steps', 27);
  const res = (await (await post({ definition: simpleDef, runIds: ['run_to_steps'] }, 'timeout-step-flow')).json()) as any;
  assert.equal(res.results[0].inconclusive, true);
  assert.ok(res.results[0].inconclusiveReasons.includes('EXECUTION_TIMEOUT_NOT_SIMULATED'));
  assert.equal(res.results[0].statusDiff.historicalStatus, 'timed_out');
  assert.equal(res.results[0].statusDiff.resolvedError, false);
  assert.equal(res.summary.resolvedErrors, 0);
});

test('shadow replay marks steps producing >64 KiB outputs inconclusive because worker externalization is not simulated', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const bigOutDef = flowDef(
    'big-output-flow',
    [
      { id: 'make_big', type: 'transform', output: { ok: true, blob: 'x'.repeat(70_000) } },
      { id: 'check', type: 'branch', condition: { op: 'eq', path: 'steps.make_big.output.ok', value: true } },
      { id: 'done', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'make_big' },
      { from: 'make_big', port: 'out', to: 'check' },
      { from: 'check', port: 'true', to: 'done' },
      { from: 'check', port: 'false', to: 'done' },
    ],
  );
  addHistoricalFlow(store, 'big-output-flow', bigOutDef, ['make_big', 'check'], 'failed', 'run_big_out_1', 28);
  store.steps.find(s => s.id === 'run_big_out_1_check')!.status = 'failed';
  const res = (await (await post({ definition: bigOutDef, runIds: ['run_big_out_1'] }, 'big-output-flow')).json()) as any;
  assert.equal(res.results[0].inconclusive, true);
  assert.ok(res.results[0].inconclusiveReasons.includes('OUTPUT_EXTERNALIZATION_NOT_SIMULATED:make_big'));
  assert.equal(res.results[0].statusDiff.resolvedError, false);
  assert.equal(res.results[0].statusDiff.newError, false);
  assert.equal(res.summary.resolvedErrors, 0);
});

test('shadow replay enforces poll trigger.filter and flags changed poll source as inconclusive', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const pollDef = (url: string, filter?: Row): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'poll-filter-flow',
    title: 'Poll filter flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'poll',
      intervalSec: 120,
      source: { kind: 'http_request', url },
      itemsPath: '$',
      dedupeKeyPath: 'id',
      ...(filter ? { filter } : {}),
    },
    nodes: [writeNode('post')],
    edges: [{ from: 'start', port: 'out', to: 'post' }],
  });
  addHistoricalFlow(store, 'poll-filter-flow', pollDef('https://api.example.test/items'), ['post'], 'succeeded', 'run_poll_1', 28);
  store.runs.find(r => r.id === 'run_poll_1')!.trigger_payload_json = { id: 'item_1', status: 'closed' };

  const filteredOut = (await (await post({ definition: pollDef('https://api.example.test/items', { op: 'eq', path: 'status', value: 'open' }), runIds: ['run_poll_1'] }, 'poll-filter-flow')).json()) as any;
  assert.equal(filteredOut.results[0].triggerFilteredOut, true);
  assert.equal(filteredOut.results[0].statusDiff.candidateStatus, 'filtered_out');
  assert.deepEqual(filteredOut.results[0].predictedSideEffects, []);
  assert.equal(filteredOut.results[0].blockedExternalWrites, 0);

  const matched = (await (await post({ definition: pollDef('https://api.example.test/items', { op: 'eq', path: 'status', value: 'closed' }), runIds: ['run_poll_1'] }, 'poll-filter-flow')).json()) as any;
  assert.equal(matched.results[0].triggerFilteredOut, false);
  assert.equal(matched.results[0].blockedExternalWrites, 1);

  const changedSource = (await (await post({ definition: pollDef('https://api.example.test/v2/items'), runIds: ['run_poll_1'] }, 'poll-filter-flow')).json()) as any;
  assert.equal(changedSource.results[0].inconclusive, true);
  assert.ok(changedSource.results[0].inconclusiveReasons.includes('POLL_SOURCE_CHANGED_OR_UNAVAILABLE'));
  assert.equal(changedSource.results[0].statusDiff.resolvedError, false);
  assert.equal(changedSource.results[0].statusDiff.newError, false);
});

test('shadow replay honors legacyHttpCompat for pre-cutover paginated POST versions without false newError', async () => {
  const store = seedStore();
  const legacyDef = flowDef(
    'legacy-http-flow',
    [
      {
        id: 'post_paged',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.test/search',
        paginate: true,
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('lp-', trigger.id)" },
        body: { q: 'orders' },
      },
    ],
    [{ from: 'start', port: 'out', to: 'post_paged' }],
  );
  addHistoricalFlow(store, 'legacy-http-flow', legacyDef, ['post_paged'], 'succeeded', 'run_leg_http', 28);
  store.runs.find(r => r.id === 'run_leg_http')!.trigger_payload_json = { id: 'lh_1' };
  const ver = store.versions.find(v => v.id === 'ver_legacy-http-flow')!;
  ver.published_at = new Date('2026-12-01T00:00:00.000Z');

  const app = makeApp(store, {
    strictHttpActivation: true,
    strictHttpCutoverIso: '2026-12-15T00:00:00.000Z',
  });
  const res = await app.request('/v1/flows/legacy-http-flow/shadow-replay', {
    method: 'POST',
    headers: { ...auth('editor-a'), 'content-type': 'application/json' },
    body: JSON.stringify({ versionId: 'ver_legacy-http-flow', runIds: ['run_leg_http'] }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.results[0].statusDiff.candidateStatus, 'succeeded');
  assert.equal(body.results[0].statusDiff.newError, false);
  assert.equal(body.summary.newErrors, 0);
  assert.equal(body.results[0].blockedExternalWrites, 1);
});

test('shadow replay marks non-object trigger payloads inconclusive instead of coercing them to empty objects', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const subChildDef: Row = {
    schema: 'archway.flows.definition.v1',
    slug: 'ext-subflow-child',
    title: 'External subflow child',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'subflow' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  addHistoricalFlow(store, 'ext-subflow-child', subChildDef, ['done'], 'succeeded', 'run_arr_trig', 28);
  store.runs.find(r => r.id === 'run_arr_trig')!.trigger_payload_json = [1, 2, 3];

  const res = (await (await post({ definition: subChildDef, runIds: ['run_arr_trig'] }, 'ext-subflow-child')).json()) as any;
  assert.equal(res.results[0].inconclusive, true);
  assert.ok(res.results[0].inconclusiveReasons.includes('NON_OBJECT_TRIGGER_NOT_SIMULATED'));
  assert.equal(res.results[0].statusDiff.candidateStatus, 'skipped');
  assert.deepEqual(res.results[0].predictedSideEffects, []);
  assert.equal(res.results[0].statusDiff.resolvedError, false);
  assert.equal(res.results[0].statusDiff.newError, false);
});

test('shadow replay does not misclassify implicit Archway webhook payload containing provider hubspot', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const implicitWh = (eventTypes?: string[]): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'imp-hs-payload',
    title: 'Implicit webhook with hubspot field',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'webhook', ...(eventTypes ? { eventTypes } : {}) },
    nodes: [writeNode('post')],
    edges: [{ from: 'start', port: 'out', to: 'post' }],
  });
  addHistoricalFlow(store, 'imp-hs-payload', implicitWh(), ['post'], 'succeeded', 'run_imp_hs', 28);
  store.runs.find(r => r.id === 'run_imp_hs')!.trigger_payload_json = {
    provider: 'hubspot',
    type: 'order.created',
    id: 'ih_1',
  };

  const matched = (await (await post({ definition: implicitWh(['order.created']), runIds: ['run_imp_hs'] }, 'imp-hs-payload')).json()) as any;
  assert.equal(matched.results[0].triggerFilteredOut, false);
  assert.ok(!matched.results[0].inconclusiveReasons.includes('WEBHOOK_BATCH_ITEMS_UNAVAILABLE'));
  assert.ok(matched.results[0].inconclusiveReasons.includes('CONNECT_WRITE_PREFLIGHT_NOT_SIMULATED:post'));
  assert.equal(matched.results[0].blockedExternalWrites, 1);

  const filtered = (await (await post({ definition: implicitWh(['order.cancelled']), runIds: ['run_imp_hs'] }, 'imp-hs-payload')).json()) as any;
  assert.equal(filtered.results[0].triggerFilteredOut, true);
  assert.equal(filtered.results[0].statusDiff.candidateStatus, 'filtered_out');
  assert.equal(filtered.results[0].blockedExternalWrites, 0);
});

test('shadow replay marks synthetic approval with only rejected outgoing edge inconclusive', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const rejectOnlyDef = flowDef(
    'reject-only-approval',
    [
      { id: 'gate', type: 'approval', title: 'Review', ledgerAction: 'org.action.review', target: 'item:1' },
      { id: 'on_reject', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'gate' },
      { from: 'gate', port: 'rejected', to: 'on_reject' },
    ],
  );
  addHistoricalFlow(store, 'reject-only-approval', rejectOnlyDef, ['gate', 'on_reject'], 'succeeded', 'run_rej_only', 28);
  const res = (await (await post({ definition: rejectOnlyDef, runIds: ['run_rej_only'] }, 'reject-only-approval')).json()) as any;
  assert.equal(res.results[0].inconclusive, true);
  assert.ok(res.results[0].inconclusiveReasons.includes('SIMULATED_EXTERNAL_RESULT:gate'));
  assert.equal(res.results[0].statusDiff.resolvedError, false);
  assert.equal(res.results[0].statusDiff.newError, false);
});

test('shadow replay never pins a stale earlier attempt when a later attempt failed, externalized, or truncated', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const queryFlow = flowDef(
    'retry-pin-flow',
    [
      { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } },
      { id: 'done', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'lookup' },
      { from: 'lookup', port: 'out', to: 'done' },
    ],
  );
  addHistoricalFlow(store, 'retry-pin-flow', queryFlow, ['lookup'], 'failed', 'run_retry_fail', 29);
  const at = (sec: number) => new Date(Date.UTC(2026, 11, 29, 10, 0, sec));
  const step1 = store.steps.find(s => s.id === 'run_retry_fail_lookup')!;
  step1.attempt = 1;
  step1.status = 'succeeded';
  step1.output_json = { total: 42 };
  step1.started_at = at(0);
  step1.finished_at = at(1);
  store.steps.push({
    ...step1,
    id: 'run_retry_fail_lookup_2',
    attempt: 2,
    status: 'failed',
    output_json: null,
    error_summary: 'UPSTREAM_TIMEOUT',
    started_at: at(2),
    finished_at: at(3),
  });

  const failedRes = (await (await post({ definition: queryFlow, runIds: ['run_retry_fail'] }, 'retry-pin-flow')).json()) as any;
  assert.deepEqual(failedRes.results[0].seededReadOnlyNodes, []);
  assert.equal(failedRes.results[0].inconclusive, true);
  assert.ok(failedRes.results[0].inconclusiveReasons.includes('UNVERIFIED_READ:lookup'));
  assert.equal(failedRes.results[0].statusDiff.resolvedError, false);
  assert.equal(failedRes.summary.resolvedErrors, 0);

  const step2 = store.steps.find(s => s.id === 'run_retry_fail_lookup_2')!;
  step2.status = 'succeeded';
  step2.error_summary = null;
  step2.output_blob_ref = 'blob://externalized-attempt-2';
  const extRes = (await (await post({ definition: queryFlow, runIds: ['run_retry_fail'] }, 'retry-pin-flow')).json()) as any;
  assert.deepEqual(extRes.results[0].seededReadOnlyNodes, []);
  assert.ok(extRes.results[0].inconclusiveReasons.includes('EXTERNALIZED_READ_OUTPUT:lookup'));
});

test('bundle replayAudit prefers authoritative latest fl_audit_log run.replayed record over stale _replayAudit', async () => {
  const store = seedStore();
  const app = makeApp(store);
  const effectiveTrigger = { order_id: 'o_retried' };
  const replayRun = store.runs.find(r => r.id === 'run_2')!;
  replayRun.trigger_payload_json = {
    ...effectiveTrigger,
    _replayAudit: {
      sourceRunId: 'run_1',
      fromNodeId: 'is_big',
      actorId: 'alice',
      orgRole: 'editor',
      overridePolicy: false,
      blockedNodes: ['notify'],
    },
  };
  store.replayAuditLog.push(
    {
      id: 'aud_rep_1',
      org_id: 'org_a',
      resource_id: 'run_2',
      actor_id: 'alice',
      actor_role: 'editor',
      created_at: new Date(Date.UTC(2026, 11, 2, 10, 0, 0)),
      metadata_json: { source_run_id: 'run_1', from_node_id: 'is_big', override_policy: false, blocked_nodes: ['notify'] },
    },
    {
      id: 'aud_rep_2',
      org_id: 'org_a',
      resource_id: 'run_2',
      actor_id: 'bob',
      actor_role: 'admin',
      created_at: new Date(Date.UTC(2026, 11, 2, 10, 5, 0)),
      metadata_json: { source_run_id: 'run_1', from_node_id: 'is_big', override_policy: true, blocked_nodes: ['notify'] },
    },
  );
  const res = await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-a') });
  assert.equal(res.status, 200);
  const bundle = ((await res.json()) as any).bundle;
  assert.equal(bundle.triggerPayloadSha256, `sha256:${sha256Hex(canonicalizeJson(effectiveTrigger))}`);
  assert.deepEqual(bundle.replayAudit, {
    sourceRunId: 'run_1',
    fromNodeId: 'is_big',
    actorId: 'bob',
    orgRole: 'admin',
    overridePolicy: true,
    blockedNodes: ['notify'],
  });
  assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(bundle))).ok, true);
});

test('shadow replay marks poll filter referencing sanitized or missing fields inconclusive instead of filtered_out', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const pollSanDef = (filter: Row): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'poll-san-flow',
    title: 'Poll sanitized filter flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'poll',
      intervalSec: 120,
      source: { kind: 'http_request', url: 'https://api.example.test/items' },
      itemsPath: '$',
      dedupeKeyPath: 'id',
      filter,
    },
    nodes: [writeNode('post')],
    edges: [{ from: 'start', port: 'out', to: 'post' }],
  });
  addHistoricalFlow(store, 'poll-san-flow', pollSanDef({ op: 'eq', path: 'status', value: 'open' }), ['post'], 'succeeded', 'run_poll_san', 29);
  store.runs.find(r => r.id === 'run_poll_san')!.trigger_payload_json = { id: 'p_1', status: 'open', note: null };

  const sensitiveKey = (await (await post({ definition: pollSanDef({ op: 'eq', path: 'auth_token', value: 'yes' }), runIds: ['run_poll_san'] }, 'poll-san-flow')).json()) as any;
  assert.equal(sensitiveKey.results[0].triggerFilteredOut, false);
  assert.equal(sensitiveKey.results[0].inconclusive, true);
  assert.ok(sensitiveKey.results[0].inconclusiveReasons.includes('POLL_FILTER_INPUT_UNAVAILABLE'));
  assert.equal(sensitiveKey.results[0].statusDiff.candidateStatus, 'skipped');

  const nulledValue = (await (await post({ definition: pollSanDef({ op: 'eq', path: 'note', value: 'secret' }), runIds: ['run_poll_san'] }, 'poll-san-flow')).json()) as any;
  assert.equal(nulledValue.results[0].triggerFilteredOut, false);
  assert.equal(nulledValue.results[0].inconclusive, true);
  assert.ok(nulledValue.results[0].inconclusiveReasons.includes('POLL_FILTER_INPUT_UNAVAILABLE'));
});

test('shadow replay does not count failed write steps that fail during argument evaluation as blockedExternalWrites', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const badArgWriteDef = flowDef(
    'bad-arg-write',
    [
      {
        id: 'post',
        type: 'connect_tool',
        tool: 'slack_post',
        schemaHash: pinB,
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('k-', trigger.id)" },
        args: { count: { $expr: '1 / 0' } },
      },
    ],
    [{ from: 'start', port: 'out', to: 'post' }],
  );
  addHistoricalFlow(store, 'bad-arg-write', flowDef('bad-arg-write', [writeNode('post')], [{ from: 'start', port: 'out', to: 'post' }]), ['post'], 'succeeded', 'run_bad_arg', 29);
  store.runs.find(r => r.id === 'run_bad_arg')!.trigger_payload_json = { id: 'ba_1' };

  const res = (await (await post({ definition: badArgWriteDef, runIds: ['run_bad_arg'] }, 'bad-arg-write')).json()) as any;
  assert.equal(res.results[0].statusDiff.candidateStatus, 'failed');
  assert.equal(res.results[0].blockedExternalWrites, 0);
  assert.deepEqual(res.results[0].predictedSideEffects, []);
  assert.equal(res.summary.totalBlockedExternalWrites, 0);
});

test('shadow replay marks historical cancelled runs inconclusive so they never count toward newErrors or resolvedErrors', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const cancelFailDef = flowDef(
    'cancelled-flow',
    [
      { id: 'first', type: 'noop' },
      { id: 'boom', type: 'stop_and_error', message: 'LATER_STEP_FAILED' },
    ],
    [
      { from: 'start', port: 'out', to: 'first' },
      { from: 'first', port: 'out', to: 'boom' },
    ],
  );
  addHistoricalFlow(store, 'cancelled-flow', cancelFailDef, ['first'], 'cancelled', 'run_cancelled_1', 29);

  const res = (await (await post({ definition: cancelFailDef, runIds: ['run_cancelled_1'] }, 'cancelled-flow')).json()) as any;
  assert.equal(res.results[0].inconclusive, true);
  assert.ok(res.results[0].inconclusiveReasons.includes('CANCELLATION_NOT_SIMULATED'));
  assert.equal(res.results[0].statusDiff.historicalStatus, 'cancelled');
  assert.equal(res.results[0].statusDiff.newError, false);
  assert.equal(res.results[0].statusDiff.resolvedError, false);
  assert.equal(res.summary.newErrors, 0);
  assert.equal(res.summary.resolvedErrors, 0);
});

test('shadow replay aborts oversized for_each output accumulation incrementally inside simulator and marks inconclusive', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const hugeLoopDef = flowDef(
    'huge-loop-flow',
    [
      {
        id: 'each',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: [{ id: 'chunk', type: 'transform', output: { text: 'a'.repeat(500) } }],
      },
      { id: 'done', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'each' },
      { from: 'each', port: 'after_loop', to: 'done' },
    ],
  );
  addHistoricalFlow(store, 'huge-loop-flow', hugeLoopDef, ['each'], 'failed', 'run_huge_loop', 29);
  store.runs.find(r => r.id === 'run_huge_loop')!.trigger_payload_json = { items: Array.from({ length: 300 }, (_, i) => i) };

  const res = (await (await post({ definition: hugeLoopDef, runIds: ['run_huge_loop'] }, 'huge-loop-flow')).json()) as any;
  assert.equal(res.results[0].inconclusive, true);
  assert.ok(res.results[0].inconclusiveReasons.includes('OUTPUT_EXTERNALIZATION_NOT_SIMULATED:each'));
  assert.equal(res.results[0].statusDiff.resolvedError, false);
  assert.equal(res.results[0].statusDiff.newError, false);
});

test('shadow replay refuses to pin historical reads whose output_sha256 is null', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  store.steps.find(s => s.id === 'run_1_lookup')!.output_sha256 = null;
  store.runs.find(r => r.id === 'run_1')!.status = 'failed';

  const res = (await (await post({ versionId: 'ver_1', runIds: ['run_1'] })).json()) as any;
  assert.deepEqual(res.results[0].seededReadOnlyNodes, []);
  assert.equal(res.results[0].inconclusive, true);
  assert.ok(res.results[0].inconclusiveReasons.includes('UNVERIFIED_READ:lookup'));
  assert.equal(res.results[0].statusDiff.resolvedError, false);
  assert.equal(res.summary.resolvedErrors, 0);
});

test('shadow replay skips external subflow queries when 0 runs match and caps subflow loading budget on huge graphs', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const subParent = subflowParent('order-router', { type: 'subflow', flowSlug: 'child-flow', flowVersionId: 'ver_child' });
  const emptyRes = (await (await post({ definition: subParent, runIds: ['run_nonexistent'] })).json()) as any;
  assert.equal(emptyRes.summary.totalReplayed, 0);
  assert.equal(store.subflowQueries, 0);

  const manyCount = 20;
  for (let i = 0; i < manyCount; i++) {
    const slug = `sub-fan-${i}`;
    const def = flowDef(slug, [writeNode('w')], [{ from: 'start', port: 'out', to: 'w' }]);
    store.flows.push({ id: `flow_${slug}`, org_id: 'org_a', slug, title: slug, status: 'active', active_version_id: `ver_${slug}` });
    store.versions.push({ id: `ver_${slug}`, org_id: 'org_a', flow_id: `flow_${slug}`, version_num: 1, definition_json: def, content_sha256: contentHash(def) });
  }
  const fanNodes = Array.from({ length: manyCount }, (_, i) => ({
    id: `call_${i}`,
    type: 'subflow',
    flowSlug: `sub-fan-${i}`,
    flowVersionId: `ver_sub-fan-${i}`,
  }));
  const fanEdges = fanNodes.map((n, i) => ({
    from: i === 0 ? 'start' : fanNodes[i - 1]!.id,
    port: 'out',
    to: n.id,
  }));
  const fanDef = flowDef('fan-parent', fanNodes, fanEdges);
  addHistoricalFlow(store, 'fan-parent', fanDef, ['call_0'], 'succeeded', 'run_fan_1', 29);
  const fanRes = (await (await post({ definition: fanDef, runIds: ['run_fan_1'] }, 'fan-parent')).json()) as any;
  assert.ok(store.subflowQueries <= 16, `expected <= 16 subflow queries, got ${store.subflowQueries}`);
  assert.equal(fanRes.results[0].inconclusive, true);
  assert.ok(fanRes.results[0].inconclusiveReasons.some((r: string) => r.startsWith('SUBFLOW_EXPANSION_BUDGET_EXCEEDED:')));
});

test('shadow replay uses latest run.triggered_by_agent execution mode across start_failed retries', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const mcpRetryDef: Row = {
    schema: 'archway.flows.definition.v1',
    slug: 'mcp-mode-retry',
    title: 'MCP mode retry',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'mcp_tool',
      toolName: 'flow_mcp_mode_retry',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, missing: { type: 'string' } }, required: ['ok', 'missing'] },
    },
    nodes: [{ id: 'shape', type: 'transform', output: { ok: true } }],
    edges: [{ from: 'start', port: 'out', to: 'shape' }],
  };
  addHistoricalFlow(store, 'mcp-mode-retry', mcpRetryDef, ['shape'], 'succeeded', 'run_mcp_mr', 29);
  store.runs.find(r => r.id === 'run_mcp_mr')!.trigger_payload_json = {
    trigger: 'mcp_tool',
    toolName: 'flow_mcp_mode_retry',
    arguments: { id: 'm_1' },
  };
  store.mcpModeAudit.push(
    { id: 'aud_m1', org_id: 'org_a', resource_id: 'run_mcp_mr', mode: 'async', created_at: new Date(Date.UTC(2026, 11, 29, 10, 0, 0)) },
    { id: 'aud_m2', org_id: 'org_a', resource_id: 'run_mcp_mr', mode: 'sync', created_at: new Date(Date.UTC(2026, 11, 29, 10, 1, 0)) },
  );
  const res = (await (await post({ definition: mcpRetryDef, runIds: ['run_mcp_mr'] }, 'mcp-mode-retry')).json()) as any;
  assert.equal(res.results[0].statusDiff.candidateStatus, 'failed');
  assert.deepEqual(res.results[0].statusDiff.candidateErrors, [{ nodeId: null, code: 'output_rejected' }]);
  assert.equal(res.results[0].statusDiff.newError, true);
});

test('shadow replay marks terminal skipped http_request writes inconclusive due to unsimulated preflight', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const httpWriteDef = flowDef(
    'term-http-write',
    [
      {
        id: 'send_post',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.test/orders',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('hp-', trigger.id)" },
        body: { ok: true },
      },
    ],
    [{ from: 'start', port: 'out', to: 'send_post' }],
  );
  addHistoricalFlow(store, 'term-http-write', httpWriteDef, ['send_post'], 'succeeded', 'run_term_http', 29);
  store.runs.find(r => r.id === 'run_term_http')!.trigger_payload_json = { id: 'ht_1' };

  const res = (await (await post({ definition: httpWriteDef, runIds: ['run_term_http'] }, 'term-http-write')).json()) as any;
  assert.equal(res.results[0].inconclusive, true);
  assert.ok(res.results[0].inconclusiveReasons.includes('HTTP_REQUEST_PREFLIGHT_NOT_SIMULATED:send_post'));
  assert.equal(res.results[0].statusDiff.resolvedError, false);
  assert.equal(res.results[0].statusDiff.newError, false);
});

test('shadow replay applies worker key sanitization before synchronous MCP outputSchema validation', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const mcpSanDef: Row = {
    schema: 'archway.flows.definition.v1',
    slug: 'mcp-san-out',
    title: 'MCP sanitized output',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'mcp_tool',
      toolName: 'flow_mcp_san_out',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: { hasToken: { type: 'boolean' } },
        required: ['hasToken'],
      },
    },
    nodes: [{ id: 'shape', type: 'transform', output: { hasToken: true } }],
    edges: [{ from: 'start', port: 'out', to: 'shape' }],
  };
  addHistoricalFlow(store, 'mcp-san-out', mcpSanDef, ['shape'], 'succeeded', 'run_mcp_san', 29);
  store.runs.find(r => r.id === 'run_mcp_san')!.trigger_payload_json = {
    trigger: 'mcp_tool',
    toolName: 'flow_mcp_san_out',
    arguments: { id: 'ms_1' },
  };
  store.mcpModeAudit.push({ id: 'aud_ms', org_id: 'org_a', resource_id: 'run_mcp_san', mode: 'sync', created_at: new Date(Date.UTC(2026, 11, 29, 10, 0, 0)) });

  const res = (await (await post({ definition: mcpSanDef, runIds: ['run_mcp_san'] }, 'mcp-san-out')).json()) as any;
  assert.equal(res.results[0].inconclusive, false);
  assert.equal(res.results[0].statusDiff.candidateStatus, 'failed');
  assert.deepEqual(res.results[0].statusDiff.candidateErrors, [{ nodeId: null, code: 'output_rejected' }]);
  assert.equal(res.results[0].statusDiff.newError, true);
});

test('bundle projects replay audit fields excluding captured_steps and returns 422 on genuinely oversized audit metadata', async () => {
  const store = seedStore();
  const app = makeApp(store);
  const replayRun = store.runs.find(r => r.id === 'run_2')!;
  replayRun.trigger_payload_json = {
    order_id: 'o_big_audit',
    _replayAudit: { sourceRunId: 'run_1', fromNodeId: 'is_big', actorId: 'bob', orgRole: 'admin', overridePolicy: true },
  };
  store.replayAuditLog.push({
    id: 'aud_big_cap',
    org_id: 'org_a',
    resource_id: 'run_2',
    actor_id: 'bob',
    actor_role: 'admin',
    created_at: new Date(Date.UTC(2026, 11, 29, 10, 0, 0)),
    metadata_json: {
      source_run_id: 'run_1',
      from_node_id: 'is_big',
      override_policy: true,
      blocked_nodes: ['notify'],
      captured_steps: { lookup: { payload: 'x'.repeat(12_000) } },
    },
  });
  const okRes = await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-a') });
  assert.equal(okRes.status, 200);
  const okBundle = ((await okRes.json()) as any).bundle;
  assert.equal(okBundle.replayAudit.actorId, 'bob');
  assert.equal(okBundle.replayAudit.overridePolicy, true);

  store.replayAuditLog[0]!.metadata_json.blocked_nodes = Array.from({ length: 500 }, (_, i) => `blocked_node_${String(i).padStart(4, '0')}`);
  const overRes = await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-a') });
  assert.equal(overRes.status, 422);
  assert.deepEqual(await overRes.json(), { ok: false, error: 'bundle_audit_metadata_too_large' });
});

test('shadow replay marks unresolved blobRef in trigger payloads inconclusive across all trigger types', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const limitFlow = flowDef(
    'blob-limit-flow',
    [{ id: 'cap', type: 'limit', items: { $expr: 'trigger.items' }, limit: 2 }],
    [{ from: 'start', port: 'out', to: 'cap' }],
  );
  addHistoricalFlow(store, 'blob-limit-flow', limitFlow, ['cap'], 'succeeded', 'run_blob_lim', 29);
  store.runs.find(r => r.id === 'run_blob_lim')!.trigger_payload_json = {
    items: { $blobRef: 's3://bucket/items-001', sha256: `sha256:${'a'.repeat(64)}`, bytes: 120_000 },
  };
  const res = (await (await post({ definition: limitFlow, runIds: ['run_blob_lim'] }, 'blob-limit-flow')).json()) as any;
  assert.equal(res.results[0].inconclusive, true);
  assert.ok(res.results[0].inconclusiveReasons.includes('BLOB_REF_NOT_HYDRATED'));
  assert.equal(res.results[0].statusDiff.candidateStatus, 'skipped');
  assert.equal(res.results[0].statusDiff.newError, false);
  assert.equal(res.results[0].statusDiff.resolvedError, false);
  assert.equal(res.summary.newErrors, 0);
});

test('external child subflow runs mark sanitized trigger provenance in bundle export and inconclusive in shadow replay', async () => {
  const store = seedStore();
  const app = makeApp(store, { provenanceSigningKey: { keyId: 'audit-2026', secret: signingMaterial } });
  const post = shadowClient(store);
  const childManualDef = flowDef(
    'ext-child-manual',
    [{ id: 'check', type: 'branch', condition: { op: 'eq', path: 'trigger.hasToken', value: true } }, { id: 'done', type: 'noop' }],
    [
      { from: 'start', port: 'out', to: 'check' },
      { from: 'check', port: 'true', to: 'done' },
      { from: 'check', port: 'false', to: 'done' },
    ],
  );
  addHistoricalFlow(store, 'ext-child-manual', childManualDef, ['check', 'done'], 'succeeded', 'run_ext_child', 29);
  store.runs.find(r => r.id === 'run_ext_child')!.trigger_payload_json = { orderId: 'o_child' };
  store.kv.push({
    org_id: 'org_a',
    namespace: '_child_subflow_run',
    key: 'run_ext_child',
    value_json: { parent_run_record_id: 'run_1', workflow_id: 'wf_run_1:child:subflow' },
  });

  const bundleRes = await app.request('/v1/runs/run_ext_child/bundle', { headers: auth('admin-a') });
  assert.equal(bundleRes.status, 200);
  const bundle = ((await bundleRes.json()) as any).bundle;
  assert.equal(bundle.triggerPayloadSanitized, true);
  assert.equal(bundle.triggerHashUnavailable, true);
  assert.equal(
    verifyRunProvenanceBundle(JSON.parse(JSON.stringify(bundle)), {
      hmacKey: signingMaterial,
      expectedKeyId: 'audit-2026',
      requireSignature: true,
    }).ok,
    true,
  );

  const shadowRes = (await (await post({ definition: childManualDef, runIds: ['run_ext_child'] }, 'ext-child-manual')).json()) as any;
  assert.equal(shadowRes.results[0].inconclusive, true);
  assert.ok(shadowRes.results[0].inconclusiveReasons.includes('CHILD_TRIGGER_INPUT_SANITIZED'));
  assert.equal(shadowRes.results[0].statusDiff.candidateStatus, 'skipped');
  assert.equal(shadowRes.results[0].statusDiff.newError, false);
  assert.equal(shadowRes.results[0].statusDiff.resolvedError, false);
});

test('shadow replay catches non-idempotent connect_tool local preflight failures and marks skipped terminal connect writes inconclusive', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const badKeyDef = flowDef(
    'connect-preflight-flow',
    [
      {
        id: 'post',
        type: 'connect_tool',
        tool: 'slack_post',
        schemaHash: pinB,
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: 'trigger.numericId' },
        args: { text: 'hello' },
      },
    ],
    [{ from: 'start', port: 'out', to: 'post' }],
  );
  addHistoricalFlow(store, 'connect-preflight-flow', badKeyDef, ['post'], 'succeeded', 'run_cp_bad', 29);
  store.runs.find(r => r.id === 'run_cp_bad')!.trigger_payload_json = { numericId: 42 };

  const badRes = (await (await post({ definition: badKeyDef, runIds: ['run_cp_bad'] }, 'connect-preflight-flow')).json()) as any;
  assert.equal(badRes.results[0].inconclusive, false);
  assert.equal(badRes.results[0].statusDiff.candidateStatus, 'failed');
  assert.deepEqual(badRes.results[0].statusDiff.candidateErrors, [{ nodeId: 'post', code: 'MISSING_IDEMPOTENCY_KEY' }]);
  assert.equal(badRes.results[0].statusDiff.newError, true);
  assert.equal(badRes.results[0].blockedExternalWrites, 0);

  const validKeyDef = flowDef(
    'connect-preflight-flow',
    [
      {
        id: 'post',
        type: 'connect_tool',
        tool: 'slack_post',
        schemaHash: pinB,
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('ok-', trigger.numericId)" },
        args: { text: 'hello' },
      },
    ],
    [{ from: 'start', port: 'out', to: 'post' }],
  );
  const okRes = (await (await post({ definition: validKeyDef, runIds: ['run_cp_bad'] }, 'connect-preflight-flow')).json()) as any;
  assert.equal(okRes.results[0].inconclusive, true);
  assert.ok(okRes.results[0].inconclusiveReasons.includes('CONNECT_WRITE_PREFLIGHT_NOT_SIMULATED:post'));
  assert.equal(okRes.results[0].statusDiff.resolvedError, false);
  assert.equal(okRes.results[0].statusDiff.newError, false);
  assert.equal(okRes.results[0].blockedExternalWrites, 1);
});

test('shadow replay preserves scheduled invocations targeting non-poll flows under unchanged definitions', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const eventFlowDef: Row = {
    schema: 'archway.flows.definition.v1',
    slug: 'sched-on-event',
    title: 'Scheduled on event flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
    nodes: [{ id: 'shape', type: 'transform', output: { scheduleId: { $expr: 'trigger.scheduleId' } } }],
    edges: [{ from: 'start', port: 'out', to: 'shape' }],
  };
  addHistoricalFlow(store, 'sched-on-event', eventFlowDef, ['shape'], 'succeeded', 'run_sched_evt', 29);
  const schedRun = store.runs.find(r => r.id === 'run_sched_evt')!;
  schedRun.workflow_id = 'sched:org_a:flow_sched-on-event:nightly-2026-12-29T00:00:00Z';
  schedRun.trigger_payload_json = {
    type: 'schedule',
    scheduleId: 'nightly',
    flowId: 'flow_sched-on-event',
    executionId: schedRun.workflow_id,
  };

  const unchanged = (await (await post({ definition: eventFlowDef, runIds: ['run_sched_evt'] }, 'sched-on-event')).json()) as any;
  assert.equal(unchanged.results[0].triggerFilteredOut, false);
  assert.equal(unchanged.results[0].inconclusive, false);
  assert.equal(unchanged.results[0].branchRouteDiff.routesMatch, true);
  assert.deepEqual(unchanged.results[0].branchRouteDiff.removedNodes, []);
  assert.equal(unchanged.results[0].statusDiff.candidateStatus, 'succeeded');

  const switchedPoll: Row = {
    ...eventFlowDef,
    trigger: {
      id: 'start',
      type: 'poll',
      intervalSec: 120,
      source: { kind: 'http_request', url: 'https://api.example.test/orders' },
      itemsPath: '$',
      dedupeKeyPath: 'id',
    },
  };
  const pollConflict = (await (await post({ definition: switchedPoll, runIds: ['run_sched_evt'] }, 'sched-on-event')).json()) as any;
  assert.equal(pollConflict.results[0].triggerFilteredOut, true);
  assert.equal(pollConflict.results[0].statusDiff.candidateStatus, 'filtered_out');
});

test('bundle export includes replay snapshotCutoffIso, seededStepsSha256 and capturedStepAttempts', async () => {
  const store = seedStore();
  const app = makeApp(store, { provenanceSigningKey: { keyId: 'audit-2026', secret: signingMaterial } });
  const replayRun = store.runs.find(r => r.id === 'run_2')!;
  replayRun.trigger_payload_json = {
    order_id: 'o_snap',
    _replayAudit: { sourceRunId: 'run_1', fromNodeId: 'is_big', actorId: 'bob', orgRole: 'admin', overridePolicy: false },
  };
  const expectedSeedDigest = `sha256:${sha256Hex(canonicalizeJson({ lookup: { output: { total: 500 } } }))}`;
  store.replayAuditLog.push({
    id: 'aud_snap_1',
    org_id: 'org_a',
    resource_id: 'run_2',
    actor_id: 'bob',
    actor_role: 'admin',
    created_at: new Date(Date.UTC(2026, 11, 29, 10, 0, 0)),
    metadata_json: {
      source_run_id: 'run_1',
      from_node_id: 'is_big',
      override_policy: false,
      snapshot_cutoff_iso: '2026-12-29T09:59:59.000Z',
      seeded_steps_sha256: expectedSeedDigest,
      captured_steps: { lookup: 1 },
    },
  });
  const res = await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-a') });
  assert.equal(res.status, 200);
  const bundle = ((await res.json()) as any).bundle;
  assert.equal(bundle.replayAudit.snapshotCutoffIso, '2026-12-29T09:59:59.000Z');
  assert.equal(bundle.replayAudit.seededStepsSha256, expectedSeedDigest);
  assert.equal(bundle.replayAudit.seededStepsDigestEncoding, 'canonical_json');
  assert.deepEqual(bundle.replayAudit.capturedStepAttempts, { lookup: 1 });
  assert.equal(
    verifyRunProvenanceBundle(JSON.parse(JSON.stringify(bundle)), {
      hmacKey: signingMaterial,
      expectedKeyId: 'audit-2026',
      requireSignature: true,
    }).ok,
    true,
  );
});

test('legacy expired replay omits seededStepsSha256 instead of hashing captured_steps while preserving microsecond cutoff', async () => {
  const store = seedStore();
  const app = makeApp(store, { provenanceSigningKey: { keyId: 'audit-2026', secret: signingMaterial } });
  const replayRun = store.runs.find(r => r.id === 'run_2')!;
  replayRun.trigger_payload_json = {
    order_id: 'o_legacy_exp',
    _replayAudit: { sourceRunId: 'run_1', fromNodeId: 'is_big', actorId: 'bob', orgRole: 'admin', overridePolicy: false },
  };
  store.replayAuditLog.push({
    id: 'aud_exp_1',
    org_id: 'org_a',
    resource_id: 'run_2',
    actor_id: 'bob',
    actor_role: 'admin',
    created_at: new Date(Date.UTC(2026, 11, 29, 10, 0, 0)),
    metadata_json: {
      source_run_id: 'run_1',
      from_node_id: 'is_big',
      override_policy: false,
      snapshot_cutoff_iso: '2026-12-29T09:59:59.654321Z',
      captured_steps: { lookup: 1 },
    },
  });
  const res = await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-a') });
  assert.equal(res.status, 200);
  const bundle = ((await res.json()) as any).bundle;
  assert.equal(bundle.replayAudit.snapshotCutoffIso, '2026-12-29T09:59:59.654321Z');
  assert.equal(bundle.replayAudit.seededStepsSha256, undefined);
  assert.equal(bundle.replayAudit.seededStepsDigestEncoding, undefined);
  assert.deepEqual(bundle.replayAudit.capturedStepAttempts, { lookup: 1 });
  assert.equal(
    verifyRunProvenanceBundle(JSON.parse(JSON.stringify(bundle)), {
      hmacKey: signingMaterial,
      expectedKeyId: 'audit-2026',
      requireSignature: true,
    }).ok,
    true,
  );
});

test('shadow replay invalidates scoped dedupe pin when a sibling dedupe sharing the same scopeKey is removed', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const twoSiblingDef = flowDef(
    'sibling-dedupe-flow',
    [
      { id: 'd1', type: 'dedupe', items: { $expr: 'trigger.items' }, field: 'id', scopeKey: 'orders' },
      { id: 'd2', type: 'dedupe', items: { $expr: 'trigger.items' }, field: 'id', scopeKey: 'orders' },
      { id: 'done', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'd1' },
      { from: 'start', port: 'out', to: 'd2' },
      { from: 'd2', port: 'out', to: 'done' },
    ],
  );
  addHistoricalFlow(store, 'sibling-dedupe-flow', twoSiblingDef, ['d1', 'd2', 'done'], 'succeeded', 'run_sib_dd', 29);
  store.runs.find(r => r.id === 'run_sib_dd')!.trigger_payload_json = { items: [{ id: 'o1' }] };
  const d2Step = store.steps.find(s => s.run_record_id === 'run_sib_dd' && s.node_id === 'd2')!;
  d2Step.output_json = [];
  d2Step.output_sha256 = canonicalDigest('archway.flows.output.v1', []);

  const removedSiblingDef = flowDef(
    'sibling-dedupe-flow',
    [
      { id: 'd2', type: 'dedupe', items: { $expr: 'trigger.items' }, field: 'id', scopeKey: 'orders' },
      { id: 'done', type: 'noop' },
    ],
    [
      { from: 'start', port: 'out', to: 'd2' },
      { from: 'd2', port: 'out', to: 'done' },
    ],
  );
  const res = (await (await post({ definition: removedSiblingDef, runIds: ['run_sib_dd'] }, 'sibling-dedupe-flow')).json()) as any;
  assert.equal(res.results[0].inconclusive, true);
  assert.ok(res.results[0].inconclusiveReasons.includes('PERSISTENT_DEDUPE_NOT_SIMULATED:d2'));
  assert.equal(res.results[0].statusDiff.resolvedError, false);
});

test('shadow replay marks unattributed failed historical runs with zero failed steps inconclusive', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const okDef = flowDef('unattrib-fail', [{ id: 'shape', type: 'transform', output: { ok: 1 } }], [{ from: 'start', port: 'out', to: 'shape' }]);
  addHistoricalFlow(store, 'unattrib-fail', okDef, ['shape'], 'failed', 'run_unattrib', 29);
  store.runs.find(r => r.id === 'run_unattrib')!.error_summary = 'workflow_execution_failed';

  const res = (await (await post({ definition: okDef, runIds: ['run_unattrib'] }, 'unattrib-fail')).json()) as any;
  assert.equal(res.results[0].inconclusive, true);
  assert.ok(res.results[0].inconclusiveReasons.includes('UNATTRIBUTED_HISTORICAL_FAILURE'));
  assert.equal(res.results[0].statusDiff.resolvedError, false);
  assert.equal(res.summary.resolvedErrors, 0);
});

test('shadow replay memoizes upstream signatures across large shared-ancestor graphs and avoids stale pins on truncated history', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const chainNodes: Row[] = [];
  const chainEdges: Row[] = [];
  for (let i = 0; i < 30; i++) {
    chainNodes.push({ id: `t_${i}`, type: 'transform', output: { step: i } });
    chainEdges.push({ from: i === 0 ? 'start' : `t_${i - 1}`, port: 'out', to: `t_${i}` });
  }
  for (let r = 0; r < 6; r++) {
    chainNodes.push({ id: `q_${r}`, type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.id' } } });
    chainEdges.push({ from: 't_29', port: 'out', to: `q_${r}` });
  }
  const bigChainDef = flowDef('memo-chain', chainNodes, chainEdges);
  addHistoricalFlow(store, 'memo-chain', bigChainDef, [...Array.from({ length: 30 }, (_, i) => `t_${i}`), ...Array.from({ length: 6 }, (_, r) => `q_${r}`)], 'succeeded', 'run_memo_1', 29);
  store.runs.find(r => r.id === 'run_memo_1')!.trigger_payload_json = { id: 'm1' };
  for (let r = 0; r < 6; r++) {
    const s = store.steps.find(st => st.run_record_id === 'run_memo_1' && st.node_id === `q_${r}`)!;
    s.output_json = { ok: r };
    s.output_sha256 = canonicalDigest('archway.flows.output.v1', { ok: r });
  }
  const t0 = Date.now();
  const memoRes = (await (await post({ definition: bigChainDef, runIds: ['run_memo_1'] }, 'memo-chain')).json()) as any;
  assert.ok(Date.now() - t0 < 2_000);
  assert.equal(memoRes.results[0].seededReadOnlyNodes.length, 6);
  assert.equal(memoRes.results[0].inconclusive, false);

  const truncDef = flowDef(
    'trunc-retry-flow',
    [{ id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.id' } } }],
    [{ from: 'start', port: 'out', to: 'lookup' }],
  );
  addHistoricalFlow(store, 'trunc-retry-flow', truncDef, ['lookup'], 'failed', 'run_trunc_retry', 29);
  store.runs.find(r => r.id === 'run_trunc_retry')!.trigger_payload_json = { id: 'tr1' };
  const firstAttempt = store.steps.find(s => s.run_record_id === 'run_trunc_retry' && s.node_id === 'lookup')!;
  firstAttempt.output_json = { total: 50 };
  firstAttempt.output_sha256 = canonicalDigest('archway.flows.output.v1', { total: 50 });
  for (let i = 0; i < 200; i++) {
    store.steps.push({
      ...firstAttempt,
      id: `run_trunc_retry_pad_${i}`,
      node_id: `pad_${i}`,
      attempt: 1,
      status: 'succeeded',
      output_json: { i },
      output_sha256: null,
      started_at: new Date(Date.UTC(2026, 11, 29, 10, 1, i)),
      finished_at: new Date(Date.UTC(2026, 11, 29, 10, 1, i + 1)),
    });
  }
  store.steps.push({
    ...firstAttempt,
    id: 'run_trunc_retry_lookup_2',
    node_id: 'lookup',
    attempt: 2,
    status: 'failed',
    output_json: null,
    output_sha256: null,
    started_at: new Date(Date.UTC(2026, 11, 29, 11, 0, 0)),
    finished_at: new Date(Date.UTC(2026, 11, 29, 11, 0, 1)),
  });
  const truncRes = (await (await post({ definition: truncDef, runIds: ['run_trunc_retry'] }, 'trunc-retry-flow')).json()) as any;
  assert.deepEqual(truncRes.results[0].seededReadOnlyNodes, []);
  assert.equal(truncRes.results[0].inconclusive, true);
  assert.ok(truncRes.results[0].inconclusiveReasons.includes('HISTORY_TRUNCATED'));
  assert.ok(truncRes.results[0].inconclusiveReasons.includes('UNVERIFIED_READ:lookup'));
});

test('shadow replay handles form and chat authMode changes in both directions', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const formDef = (authMode: 'authenticated' | 'public_signed'): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'form-auth-switch',
    title: 'Form auth switch',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'form',
      authMode,
      inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
    },
    nodes: [
      { id: 'has_actor', type: 'branch', condition: { op: 'exists', path: 'trigger.actor.actorId', value: true } },
      { id: 'authed_path', type: 'noop' },
      { id: 'anon_path', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'has_actor' },
      { from: 'has_actor', port: 'true', to: 'authed_path' },
      { from: 'has_actor', port: 'false', to: 'anon_path' },
    ],
  });
  addHistoricalFlow(store, 'form-auth-switch', formDef('authenticated'), ['has_actor', 'authed_path'], 'succeeded', 'run_form_auth', 29);
  store.runs.find(r => r.id === 'run_form_auth')!.trigger_payload_json = {
    type: 'form',
    submissionId: 'sub_1',
    fields: { name: 'Ada' },
    actor: { actorId: 'usr_1', orgRole: 'admin' },
  };
  const downgraded = (await (await post({ definition: formDef('public_signed'), runIds: ['run_form_auth'] }, 'form-auth-switch')).json()) as any;
  assert.equal(downgraded.results[0].triggerFilteredOut, false);
  assert.equal(downgraded.results[0].inconclusive, false);
  assert.deepEqual(downgraded.results[0].branchRouteDiff.candidateNodes, ['has_actor', 'anon_path']);
  assert.equal(downgraded.results[0].branchRouteDiff.routesMatch, false);

  const chatDef = (authMode: 'authenticated' | 'public_signed'): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'chat-auth-upgrade',
    title: 'Chat auth upgrade',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'chat', authMode },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  });
  addHistoricalFlow(store, 'chat-auth-upgrade', chatDef('public_signed'), ['done'], 'succeeded', 'run_chat_pub', 29);
  store.runs.find(r => r.id === 'run_chat_pub')!.trigger_payload_json = {
    type: 'chat',
    messageId: 'm_1',
    sessionId: 's_1',
    message: 'hello',
  };
  const upgraded = (await (await post({ definition: chatDef('authenticated'), runIds: ['run_chat_pub'] }, 'chat-auth-upgrade')).json()) as any;
  assert.equal(upgraded.results[0].inconclusive, true);
  assert.ok(upgraded.results[0].inconclusiveReasons.includes('AUTH_MODE_CHANGED_UNVERIFIABLE'));
  assert.equal(upgraded.results[0].statusDiff.candidateStatus, 'skipped');
  assert.equal(upgraded.results[0].statusDiff.resolvedError, false);
  assert.equal(upgraded.results[0].statusDiff.newError, false);
});

test('shadow replay sanitizes worker sensitive keys before secret scanning and sync MCP outputSchema validation', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const syntheticToken = ['flw', 'z'.repeat(32)].join('_');
  const mcpStripDef: Row = {
    schema: 'archway.flows.definition.v1',
    slug: 'mcp-sanitize-first',
    title: 'MCP sanitize first',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'mcp_tool',
      toolName: 'flow_mcp_sanitize_first',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
        additionalProperties: false,
      },
    },
    nodes: [{ id: 'shape', type: 'transform', output: { ok: true, sessionToken: { $expr: 'trigger.arguments.id' } } }],
    edges: [{ from: 'start', port: 'out', to: 'shape' }],
  };
  addHistoricalFlow(store, 'mcp-sanitize-first', mcpStripDef, ['shape'], 'succeeded', 'run_mcp_sf', 29);
  store.runs.find(r => r.id === 'run_mcp_sf')!.trigger_payload_json = {
    trigger: 'mcp_tool',
    toolName: 'flow_mcp_sanitize_first',
    arguments: { id: syntheticToken },
  };
  store.mcpModeAudit.push({ id: 'aud_sf', org_id: 'org_a', resource_id: 'run_mcp_sf', mode: 'sync', created_at: new Date(Date.UTC(2026, 11, 29, 10, 0, 0)) });

  const res = (await (await post({ definition: mcpStripDef, runIds: ['run_mcp_sf'] }, 'mcp-sanitize-first')).json()) as any;
  assert.equal(res.results[0].inconclusive, false);
  assert.equal(res.results[0].statusDiff.candidateStatus, 'succeeded');
  assert.equal(res.results[0].statusDiff.newError, false);
});

test('GET /v1/runs/:runId/bundle fails closed with bundle_too_large when raw callback rows hit SQL cap before dedupe', async () => {
  const store = seedStore();
  const payloadSha = `sha256:${'d'.repeat(64)}`;
  for (let i = 0; i < PROVENANCE_MAX_CALLBACKS * 2 + 1; i++) {
    store.deliveredAudit.push({
      id: `aud_cap_${String(i).padStart(4, '0')}`,
      org_id: 'org_a',
      resource_id: 'run_2',
      metadata_json: {
        delivery_id: 'cb_same_delivery',
        event: 'run.completed',
        payload_sha256: payloadSha,
        delivered_at: '2026-12-01T10:00:05.000Z',
      },
      created_at: new Date(Date.UTC(2026, 11, 1, 10, 0, 5)),
    });
  }
  const app = makeApp(store);
  const res = await app.request('/v1/runs/run_2/bundle', { headers: auth('admin-a') });
  assert.equal(res.status, 422);
  const body = (await res.json()) as any;
  assert.equal(body.ok, false);
  assert.equal(body.error, 'bundle_too_large');
});

test('agent callback dispatcher emits agent_callback.delivered audit only when dedupe insert returns rowCount 1', async () => {
  const keyring = { primaryKeyId: 'k1', keys: { k1: 'dispatcher-audit-test-master-key-01' } };
  const signingSecret = ['flcb', 'm'.repeat(32)].join('_');
  const encrypted = encryptCallbackSecret(signingSecret, keyring, 'org_a', 'cb_1');
  const storedCb = {
    id: 'cb_1',
    version: 'v1',
    url: 'https://callbacks.example.test/hook',
    events: ['run.completed'],
    flow_slug: null,
    created_at: '2026-12-01T00:00:00.000Z',
    created_at_ms: Date.UTC(2026, 11, 1, 0, 0, 0),
    created_by: 'actor_admin_a',
    ...encrypted,
  };
  const runCase = async (dedupeRowCount: number): Promise<number> => {
    let auditInserts = 0;
    let outbox: Record<string, unknown> | null = {
      callback_id: 'cb_1',
      callback_version: 'v1',
      run_record_id: 'run_disp_1',
      event: 'run.completed',
      dedupe_key: 'cb_1:v1:run_disp_1:run.completed',
      delivery_id: 'cbdel_unit_1',
      payload_snapshot: {
        run_record_id: 'run_disp_1',
        run_id: 'trun_1',
        workflow_id: 'wf_disp_1',
        flow_slug: 'order-router',
        status: 'succeeded',
        error_summary: null,
        started_at: '2026-12-01T10:00:00.000Z',
        finished_at: '2026-12-01T10:00:01.000Z',
      },
      attempts: 0,
      next_attempt_at: 1000,
      lease_until: 0,
      lease_owner: null,
      created_at_sec: 1000,
    };
    const pool = {
      async connect() {
        return {
          async query(sql: string, params?: unknown[]) {
            const q = sql.trim().replace(/\s+/g, ' ');
            if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK' || q.startsWith("SELECT set_config('app.org_id'")) {
              return { rows: [], rowCount: 0 };
            }
            if (q.startsWith("SELECT key, value_json FROM fl_state_kv WHERE org_id=$1 AND namespace='_agent_cb_outbox'")) {
              return { rows: outbox ? [{ key: 'outbox_1', value_json: outbox }] : [], rowCount: outbox ? 1 : 0 };
            }
            if (q.startsWith('SELECT dedupe_key FROM fl_dedupe_keys')) {
              return { rows: [], rowCount: 0 };
            }
            if (q.startsWith('SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2')) {
              return { rows: [{ value_json: storedCb }], rowCount: 1 };
            }
            if (q.startsWith('UPDATE fl_state_kv SET value_json=$3')) {
              outbox = JSON.parse(String(params?.[2]));
              return { rows: [], rowCount: 1 };
            }
            if (q.startsWith("DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND value_json->>'lease_owner'=$3")) {
              const removed = outbox && outbox.lease_owner === params?.[2];
              if (removed) outbox = null;
              return { rows: removed ? [{ key: 'outbox_1' }] : [], rowCount: removed ? 1 : 0 };
            }
            if (q.startsWith('INSERT INTO fl_dedupe_keys')) {
              return { rows: [], rowCount: dedupeRowCount };
            }
            if (q.startsWith('INSERT INTO fl_audit_log')) {
              if (params?.includes('agent_callback.delivered')) auditInserts += 1;
              return { rows: [], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
          },
          release() {},
        };
      },
    } as unknown as Pool;
    const controller = new AbortController();
    const dispatcher = createAgentCallbackDispatcher({
      pool,
      keyring,
      isTenantOrgId: org => org === 'org_a',
      syncValidationNamespace: '_sync_output_validation',
      markValidationIncomplete: async () => {},
      nowSec: () => 2000,
      callbackSender: async () => {},
      callbackRetryBaseMs: 10,
      callbackSweepIntervalMs: 0,
      shutdownSignal: controller.signal,
    });
    dispatcher.triggerDrain('org_a');
    await dispatcher.drainInFlight(2_000);
    controller.abort();
    return auditInserts;
  };
  assert.equal(await runCase(1), 1);
  assert.equal(await runCase(0), 0);
});

test('MCP archway_flows_shadow_replay enforces test_step rate limiting matching the HTTP route', async () => {
  const store = seedStore();
  const limiter = new TenantRateLimiter({ capacity: 1, refillPerSec: 0.001, nowMs: () => 10_000 });
  const app = makeApp(store, { ingressRateLimiter: limiter });
  const req = () =>
    app.request('/v1/mcp/control-plane', {
      method: 'POST',
      headers: { ...auth('admin-a'), 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'archway_flows_shadow_replay', arguments: { slug: 'order-router', runIds: ['run_2'] } },
      }),
    });
  const first = await req();
  assert.equal(first.status, 200);
  const second = await req();
  assert.equal(second.status, 429);
  const secondBody = (await second.json()) as any;
  assert.equal(secondBody.ok, false);
  assert.equal(secondBody.error, 'rate_limited');
});

test('shadow replay invalidates historical read pin when an edge-less steps.<id> expression reference changes', async () => {
  const store = seedStore();
  const post = shadowClient(store);
  const filterRefDef = (helperValue: string): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'edgeless-expr-ref',
    title: 'Edgeless expr ref',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'a_helper', type: 'transform', output: { id: helperValue } },
      { id: 'b_gate', type: 'branch', condition: { op: 'exists', path: 'steps.a_helper.output.id', value: true } },
      { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'a_helper' },
      { from: 'start', port: 'out', to: 'b_gate' },
      { from: 'b_gate', port: 'true', to: 'lookup' },
      { from: 'b_gate', port: 'false', to: 'done' },
      { from: 'lookup', port: 'out', to: 'done' },
    ],
  });
  addHistoricalFlow(store, 'edgeless-expr-ref', filterRefDef('ord_1'), ['a_helper', 'b_gate', 'lookup', 'done'], 'succeeded', 'run_expr_ref', 29);
  const lookupStep = store.steps.find(s => s.run_record_id === 'run_expr_ref' && s.node_id === 'lookup')!;
  lookupStep.output_json = { total: 500 };
  lookupStep.output_sha256 = canonicalDigest('archway.flows.output.v1', { total: 500 });

  const unchanged = (await (await post({ definition: filterRefDef('ord_1'), runIds: ['run_expr_ref'] }, 'edgeless-expr-ref')).json()) as any;
  assert.deepEqual(unchanged.results[0].seededReadOnlyNodes, ['lookup']);
  assert.equal(unchanged.results[0].inconclusive, false);

  const changed = (await (await post({ definition: filterRefDef('ord_2'), runIds: ['run_expr_ref'] }, 'edgeless-expr-ref')).json()) as any;
  assert.deepEqual(changed.results[0].seededReadOnlyNodes, []);
  assert.equal(changed.results[0].inconclusive, true);
  assert.ok(changed.results[0].inconclusiveReasons.includes('UNVERIFIED_READ:lookup'));

  const directRefDef = (helperValue: string): Row => ({
    schema: 'archway.flows.definition.v1',
    slug: 'edgeless-direct-ref',
    title: 'Edgeless direct ref',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'a_helper', type: 'transform', output: { id: helperValue } },
      { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: 'steps.a_helper.output.id' } },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'a_helper' },
      { from: 'start', port: 'out', to: 'lookup' },
      { from: 'lookup', port: 'out', to: 'done' },
    ],
  });
  addHistoricalFlow(store, 'edgeless-direct-ref', directRefDef('ord_1'), ['a_helper', 'lookup', 'done'], 'succeeded', 'run_direct_ref', 29);
  const directLookup = store.steps.find(s => s.run_record_id === 'run_direct_ref' && s.node_id === 'lookup')!;
  directLookup.output_json = { total: 500 };
  directLookup.output_sha256 = canonicalDigest('archway.flows.output.v1', { total: 500 });

  const directUnchanged = (await (await post({ definition: directRefDef('ord_1'), runIds: ['run_direct_ref'] }, 'edgeless-direct-ref')).json()) as any;
  assert.deepEqual(directUnchanged.results[0].seededReadOnlyNodes, ['lookup']);
  assert.equal(directUnchanged.results[0].inconclusive, false);

  const directChanged = (await (await post({ definition: directRefDef('ord_2'), runIds: ['run_direct_ref'] }, 'edgeless-direct-ref')).json()) as any;
  assert.deepEqual(directChanged.results[0].seededReadOnlyNodes, []);
  assert.equal(directChanged.results[0].inconclusive, true);
  assert.ok(directChanged.results[0].inconclusiveReasons.includes('UNVERIFIED_READ:lookup'));
});

test('shadow replay returns structured 400 invalid_definition when stored candidate definition is non-canonicalizable', async () => {
  const store = seedStore();
  store.versions.push({
    id: 'ver_noncanon',
    org_id: 'org_a',
    flow_id: 'flow_1',
    version_num: 99,
    definition_json: {
      schema: 'archway.flows.definition.v1',
      slug: 'order-router',
      title: 'Broken stored version',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      vars: { broken: Number.NaN },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    },
    content_sha256: '0'.repeat(64),
    published_at: new Date(Date.UTC(2026, 11, 2, 0, 0, 0)),
  });
  const app = makeApp(store);
  const res = await app.request('/v1/flows/order-router/shadow-replay', {
    method: 'POST',
    headers: { ...auth('admin-a'), 'content-type': 'application/json' },
    body: JSON.stringify({ versionId: 'ver_noncanon', runIds: ['run_2'] }),
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as any;
  assert.equal(body.ok, false);
  assert.equal(body.error, 'invalid_definition');
});
