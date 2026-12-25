import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { buildFlowsConfigEnvelope } from '@archwayai/flows-config';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { exportTop25ConnectTools } from '@archwayai/flows-extensions';
import { createApp, createStaticTokenAuthResolver, type SyncScheduleRequest } from '../dist/index.js';
import { AGENT_CALLBACK_DEDUPE_SCOPE, createAgentCallbackDispatcher } from '../dist/agent-callback-dispatcher.js';
import { AGENT_CALLBACK_OUTBOX_NAMESPACE, buildCallbackKeyring } from '../dist/agent-callbacks.js';

const url =
  process.env.FLOWS_TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
const required = process.env.FLOWS_REQUIRE_PG === '1' || Boolean(process.env.FLOWS_TEST_DATABASE_URL);
const appPassword = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';

type Json = Record<string, unknown>;

interface RecordedQuery {
  readonly sql: string;
}

function createInstrumentedPool(pool: Pool): {
  readonly pool: Pool;
  readonly record: <T>(fn: () => T | Promise<T>) => Promise<{ result: T; queries: RecordedQuery[] }>;
} {
  let activeLog: RecordedQuery[] | null = null;
  const extractSql = (firstArg: unknown): string => {
    if (typeof firstArg === 'string') return firstArg;
    if (firstArg && typeof firstArg === 'object' && 'text' in firstArg && typeof (firstArg as { text?: unknown }).text === 'string') {
      return (firstArg as { text: string }).text;
    }
    return '';
  };
  const wrapClient = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === 'query') {
          return (...args: unknown[]) => {
            if (activeLog) activeLog.push({ sql: extractSql(args[0]) });
            return (target.query as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  const instrumented = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === 'connect') {
        return async (...args: unknown[]) => {
          const client = await (target.connect as (...a: unknown[]) => Promise<PoolClient>)(...args);
          return wrapClient(client);
        };
      }
      if (prop === 'query') {
        return (...args: unknown[]) => {
          if (activeLog) activeLog.push({ sql: extractSql(args[0]) });
          return (target.query as (...a: unknown[]) => unknown)(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    pool: instrumented,
    async record<T>(fn: () => T | Promise<T>): Promise<{ result: T; queries: RecordedQuery[] }> {
      const queries: RecordedQuery[] = [];
      const prev = activeLog;
      activeLog = queries;
      try {
        const result = await fn();
        return { result, queries };
      } finally {
        activeLog = prev;
      }
    },
  };
}

function countQueries(queries: readonly RecordedQuery[], predicate: (sql: string) => boolean): number {
  return queries.reduce((acc, q) => acc + (predicate(q.sql) ? 1 : 0), 0);
}

function manualFlow(slug: string, extra: Json = {}): Json {
  return {
    schema: 'archway.flows.definition.v1',
    slug,
    title: `Title ${slug}`,
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
    ...extra,
  };
}

function subflowLeaf(slug: string, extra: Json = {}): Json {
  return {
    schema: 'archway.flows.definition.v1',
    slug,
    title: `Subflow ${slug}`,
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'subflow' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
    ...extra,
  };
}

function flowCallingSubflows(slug: string, refs: ReadonlyArray<{ flowSlug: string; flowVersionId: string }>, triggerType: 'manual' | 'subflow' = 'manual'): Json {
  const nodes: Json[] = refs.map((ref, idx) => ({
    id: `sub_${idx}`,
    type: 'subflow',
    flowSlug: ref.flowSlug,
    flowVersionId: ref.flowVersionId,
  }));
  const edges: Json[] = nodes.map((node, idx) => ({
    from: idx === 0 ? 'start' : String(nodes[idx - 1]!.id),
    port: 'out',
    to: String(node.id),
  }));
  return {
    schema: 'archway.flows.definition.v1',
    slug,
    title: `Parent ${slug}`,
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: triggerType },
    nodes,
    edges,
  };
}

async function seedFlowVersion(pool: Pool, orgId: string, slug: string, definition: Json): Promise<{ flowId: string; versionId: string }> {
  const flowId = `fl_${randomUUID()}`;
  const versionId = `fv_${randomUUID()}`;
  await withOrgTx(pool, orgId, async (client) => {
    await client.query(
      "INSERT INTO fl_flows (id,org_id,slug,title,status) VALUES ($1,$2,$3,$4,'active')",
      [flowId, orgId, slug, String(definition.title ?? slug)],
    );
    await client.query(
      "INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,schema_pins_json,published_by) VALUES ($1,$2,$3,1,$4,$5,'{}','tester')",
      [versionId, orgId, flowId, JSON.stringify(definition), 'a'.repeat(64)],
    );
    await client.query('UPDATE fl_flows SET active_version_id=$2 WHERE id=$1', [flowId, versionId]);
  });
  return { flowId, versionId };
}

async function openAppPool(): Promise<{ admin: Pool; pool: Pool } | null> {
  const admin = createPool(url, { connectionTimeoutMillis: 2000 });
  try {
    await admin.query('SELECT 1');
  } catch (error) {
    await admin.end();
    if (required) throw error;
    return null;
  }
  const role = await admin.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
  if (!role.rows.length || process.env.FLOWS_TEST_BOOTSTRAP === '1') {
    await applyControlPlaneSchema(admin, { appPassword });
  }
  const appUrl = new URL(url);
  appUrl.username = 'flows_app';
  appUrl.password = appPassword;
  return { admin, pool: createPool(appUrl.toString()) };
}

test('Wave 4 N+1 batching proves O(1) query scaling across F1, F2, F3, F4, and bulk-retry on live Postgres 18 with FORCE RLS', async (t) => {
  const opened = await openAppPool();
  if (!opened) {
    t.skip('Postgres unavailable');
    return;
  }
  const { admin, pool: rawPool } = opened;
  const { pool, record } = createInstrumentedPool(rawPool);

  try {
    // -------------------------------------------------------------------------
    // F1: purgeExpiredOutboxInTx (2 vs 25 expired outbox rows + malformed JSON + ON CONFLICT DO NOTHING + TTLs)
    // -------------------------------------------------------------------------
    {
      const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
      const orgSmall = `w4_f1_sm_${suffix}`;
      const orgLarge = `w4_f1_lg_${suffix}`;
      const fixedNow = Math.floor(Date.now() / 1000);

      const seedExpired = async (orgId: string, count: number, preExistingIndex?: number) => {
        const dedupeKeys: string[] = [];
        await withOrgTx(rawPool, orgId, async (client) => {
          for (let i = 0; i < count; i++) {
            const event = i % 3 === 0 ? 'run.waiting_approval' : 'run.completed';
            const dedupeKey = `cb_1:v1:run_${i}:${event}:term`;
            dedupeKeys.push(dedupeKey);
            const item = {
              callback_id: 'cb_1',
              callback_version: 'v1',
              run_record_id: `run_${i}`,
              event,
              dedupe_key: dedupeKey,
              delivery_id: `dlv_${i}`,
              attempts: i % 4,
              next_attempt_at: fixedNow - 100,
              lease_until: 0,
              lease_owner: null,
              created_at_sec: fixedNow - 90_000,
              payload_snapshot: {
                run_record_id: `run_${i}`,
                run_id: `trun_${i}`,
                workflow_id: `wf_${i}`,
                flow_slug: 'cb-flow',
                status: event === 'run.waiting_approval' ? 'waiting_approval' : 'succeeded',
                error_summary: null,
                started_at: new Date((fixedNow - 90_000) * 1000).toISOString(),
                finished_at: new Date((fixedNow - 89_990) * 1000).toISOString(),
              },
            };
            await client.query(
              `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
               VALUES ($1,$2,$3,$4::jsonb,clock_timestamp() - interval '60 seconds')`,
              [orgId, AGENT_CALLBACK_OUTBOX_NAMESPACE, `exp_key_${i}`, JSON.stringify(item)],
            );
          }
          // Malformed expired item must be deleted from outbox and skipped from dedupe insert
          await client.query(
            `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
             VALUES ($1,$2,'exp_malformed',$3::jsonb,clock_timestamp() - interval '60 seconds')`,
            [orgId, AGENT_CALLBACK_OUTBOX_NAMESPACE, JSON.stringify({ broken: true })],
          );
          if (preExistingIndex !== undefined) {
            await client.query(
              `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
               VALUES ($1,$2,$3,$4::jsonb,to_timestamp($5::double precision),clock_timestamp() + interval '48 hours')`,
              [orgId, AGENT_CALLBACK_DEDUPE_SCOPE, dedupeKeys[preExistingIndex]!, JSON.stringify({ preserved: true }), fixedNow - 3600],
            );
          }
        });
        return dedupeKeys;
      };

      const smallKeys = await seedExpired(orgSmall, 2);
      const largeKeys = await seedExpired(orgLarge, 25, 0);

      const ac = new AbortController();
      const dispatcher = createAgentCallbackDispatcher({
        pool,
        keyring: buildCallbackKeyring('wave4-f1-test-secret-0123456789'),
        isTenantOrgId: (id) => id === orgSmall || id === orgLarge,
        syncValidationNamespace: '_sync_output_validation',
        markValidationIncomplete: async () => undefined,
        nowSec: () => fixedNow,
        callbackRetryBaseMs: 50,
        callbackSweepIntervalMs: 60_000,
        shutdownSignal: ac.signal,
      });

      try {
        const smallRun = await record(async () => {
          dispatcher.triggerDrain(orgSmall);
          assert.equal(await dispatcher.drainInFlight(5_000), true);
        });
        const largeRun = await record(async () => {
          dispatcher.triggerDrain(orgLarge);
          assert.equal(await dispatcher.drainInFlight(5_000), true);
        });

        const smallDedupeInserts = countQueries(smallRun.queries, q => q.includes('INSERT INTO fl_dedupe_keys'));
        const largeDedupeInserts = countQueries(largeRun.queries, q => q.includes('INSERT INTO fl_dedupe_keys'));
        assert.equal(smallDedupeInserts, 1, 'F1: 2 expired rows should flush in 1 batched INSERT');
        assert.equal(largeDedupeInserts, 1, 'F1: 25 expired rows should flush in 1 batched INSERT');
        assert.equal(smallRun.queries.length, largeRun.queries.length, 'F1: total SQL query count must be identical for 2 vs 25 expired rows');

        // Verify exact DB state, TTLs, malformed skipping, ON CONFLICT DO NOTHING, and FORCE RLS isolation
        const verifyOrg = async (orgId: string, expectedKeys: string[], preservedKey?: string) =>
          withOrgTx(rawPool, orgId, async (client) => {
            const outboxLeft = await client.query<{ n: number }>(
              'SELECT count(*)::int AS n FROM fl_state_kv WHERE namespace=$1',
              [AGENT_CALLBACK_OUTBOX_NAMESPACE],
            );
            assert.equal(outboxLeft.rows[0]?.n, 0, `${orgId}: all expired outbox rows including malformed must be purged`);

            const dedupeRows = await client.query<{
              dedupe_key: string;
              metadata_json: Json;
              created_sec: number;
              ttl_hours: number;
            }>(
              `SELECT dedupe_key, metadata_json,
                      EXTRACT(EPOCH FROM created_at)::double precision AS created_sec,
                      (EXTRACT(EPOCH FROM (expires_at - clock_timestamp())) / 3600.0)::double precision AS ttl_hours
               FROM fl_dedupe_keys WHERE scope=$1`,
              [AGENT_CALLBACK_DEDUPE_SCOPE],
            );
            assert.equal(dedupeRows.rows.length, expectedKeys.length, `${orgId}: exact valid dedupe rows inserted, malformed skipped`);
            const byKey = new Map(dedupeRows.rows.map(r => [r.dedupe_key, r]));
            for (const k of expectedKeys) {
              const row = byKey.get(k);
              assert.ok(row, `${orgId}: missing dedupe row for ${k}`);
              if (k === preservedKey) {
                assert.deepEqual(row.metadata_json, { preserved: true }, 'ON CONFLICT DO NOTHING must keep pre-existing row');
              } else {
                assert.equal(row.metadata_json.expired, true);
                assert.equal(row.metadata_json.failed, true);
                assert.ok(Math.abs(row.created_sec - fixedNow) < 1, 'created_at must match to_timestamp(atSec)');
                if (row.metadata_json.event === 'run.waiting_approval') {
                  assert.ok(row.ttl_hours > 29 * 24 && row.ttl_hours < 31 * 24, `expected ~30d TTL, got ${row.ttl_hours}h`);
                } else {
                  assert.ok(row.ttl_hours > 47 && row.ttl_hours < 49, `expected ~48h TTL, got ${row.ttl_hours}h`);
                }
              }
            }
          });

        await verifyOrg(orgSmall, smallKeys);
        await verifyOrg(orgLarge, largeKeys, largeKeys[0]);
      } finally {
        ac.abort();
      }
    }

    // -------------------------------------------------------------------------
    // F2: resolveSubflowSnapshotsBatch & loadExternalSubflowsForDefinitions
    // -------------------------------------------------------------------------
    {
      const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
      const orgId = `w4_f2_${suffix}`;
      const leaves: Array<{ flowSlug: string; flowVersionId: string }> = [];
      for (let i = 0; i < 15; i++) {
        const slug = `sub-leaf-${String(i).padStart(2, '0')}`;
        const seeded = await seedFlowVersion(rawPool, orgId, slug, subflowLeaf(slug));
        leaves.push({ flowSlug: slug, flowVersionId: seeded.versionId });
      }
      // Mid-level subflow referencing leaves 0 and 1 (depth 2 + diamond when parent also calls leaf 0)
      const midA = await seedFlowVersion(
        rawPool,
        orgId,
        'sub-mid-a',
        flowCallingSubflows('sub-mid-a', [leaves[0]!, leaves[1]!], 'subflow'),
      );
      // 10-level deep chain (chain-9 is leaf, chain-0 calls chain-1 -> ... -> chain-9)
      const chain: Array<{ flowSlug: string; flowVersionId: string }> = new Array(10);
      for (let level = 9; level >= 0; level--) {
        const slug = `sub-chain-${level}`;
        const def =
          level === 9
            ? subflowLeaf(slug)
            : flowCallingSubflows(slug, [chain[level + 1]!], 'subflow');
        const seeded = await seedFlowVersion(rawPool, orgId, slug, def);
        chain[level] = { flowSlug: slug, flowVersionId: seeded.versionId };
      }
      // Bad leaf at depth 2 to prove nested snapshots are actually resolved and validated
      const badLeaf = await seedFlowVersion(rawPool, orgId, 'sub-bad-leaf', {
        schema: 'archway.flows.definition.v1',
        slug: 'sub-bad-leaf',
        title: 'Bad Leaf',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'subflow' },
        nodes: [{ id: 'bad_step', type: 'noop' }],
        edges: [{ from: 'start', port: 'out', to: 'missing_node' }],
      });
      const badMid = await seedFlowVersion(
        rawPool,
        orgId,
        'sub-bad-mid',
        flowCallingSubflows('sub-bad-mid', [{ flowSlug: 'sub-bad-leaf', flowVersionId: badLeaf.versionId }], 'subflow'),
      );

      const app = createApp({
        pool,
        authResolver: createStaticTokenAuthResolver({
          admin: { orgId, actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        }),
        ingressResolver: () => null,
        internalAuthSecret: 'secret',
        strictHttpActivation: true,
        workflowStarter: {
          async startWorkflow() { throw new Error('unused'); },
          async listConnectTools() {
            return { liveAvailable: true, tools: [], skippedCount: 0, truncated: false };
          },
        },
      });
      const headers = { authorization: 'Bearer admin', 'content-type': 'application/json' };
      const plan = (flows: Json[]) =>
        app.request('/v1/config/plan', {
          method: 'POST',
          headers,
          body: JSON.stringify({ config: buildFlowsConfigEnvelope({ flows }) }),
        });

      const isSubflowBatchSelect = (sql: string) =>
        sql.includes('FROM UNNEST($1::text[], $2::text[]) AS u(slug, version_id)') && sql.includes('fl_flow_versions');

      // 2 flat external subflows across 2 parent flows -> 1 query
      const flatSmall = await record(() =>
        plan([
          flowCallingSubflows('parent-sm-1', [leaves[0]!]),
          flowCallingSubflows('parent-sm-2', [leaves[1]!]),
        ]),
      );
      assert.equal(flatSmall.result.status, 200, await flatSmall.result.clone().text());
      assert.equal(countQueries(flatSmall.queries, isSubflowBatchSelect), 1, 'F2: 2 flat subflows across 2 flows = 1 query');

      // 15 flat external subflows across 5 parent flows (with duplicates across parents) -> STILL 1 query!
      const flatLarge = await record(() =>
        plan([
          flowCallingSubflows('parent-lg-1', leaves.slice(0, 5)),
          flowCallingSubflows('parent-lg-2', leaves.slice(3, 8)),
          flowCallingSubflows('parent-lg-3', leaves.slice(6, 11)),
          flowCallingSubflows('parent-lg-4', leaves.slice(9, 14)),
          flowCallingSubflows('parent-lg-5', [leaves[0]!, leaves[14]!]),
        ]),
      );
      assert.equal(flatLarge.result.status, 200, await flatLarge.result.clone().text());
      assert.equal(countQueries(flatLarge.queries, isSubflowBatchSelect), 1, 'F2: 15 flat subflows across 5 flows = 1 query');

      // Depth-2 + diamond DAG (parent calls mid-a + leaves 0..9; mid-a calls leaves 0,1 already resolved at depth 0!) -> 1 query!
      // And parent calling ONLY mid-a (not leaves 0,1 directly) -> exactly 2 queries (depth 0: mid-a; depth 1: leaves 0,1)!
      const nestedTwo = await record(() =>
        plan([
          flowCallingSubflows('parent-nested-1', [{ flowSlug: 'sub-mid-a', flowVersionId: midA.versionId }, ...leaves.slice(2, 12)]),
        ]),
      );
      assert.equal(nestedTwo.result.status, 200, await nestedTwo.result.clone().text());
      assert.equal(countQueries(nestedTwo.queries, isSubflowBatchSelect), 2, 'F2: depth-2 multi-subflow graph = 2 BFS level queries');

      // 10-level chain enforces exact depth < 8 cutoff -> 8 queries (resolves sub-chain-0..7, never fetches sub-chain-8)
      const deepChain = await record(() =>
        plan([flowCallingSubflows('parent-deep-chain', [chain[0]!])]),
      );
      assert.equal(deepChain.result.status, 422);
      const deepBody = (await deepChain.result.json()) as { findings?: Array<{ rule: string; message: string }> };
      assert.equal(countQueries(deepChain.queries, isSubflowBatchSelect), 8, 'F2: 10-level chain stops at exact depth < 8 bound');
      assert.ok(
        deepBody.findings?.some(f => f.rule === 'SUBFLOW_NOT_FOUND' && f.message.includes(`sub-chain-8:${chain[8]!.flowVersionId}`)),
        `expected depth-8 cutoff to stop before sub-chain-8, got ${JSON.stringify(deepBody)}`,
      );

      // Depth-2 bad leaf is resolved and rejected by live validation
      const invalidNested = await record(() =>
        plan([flowCallingSubflows('parent-bad-nested', [{ flowSlug: 'sub-bad-mid', flowVersionId: badMid.versionId }])]),
      );
      assert.equal(invalidNested.result.status, 422);
      const invalidBody = (await invalidNested.result.json()) as { code?: string; findings?: Array<{ path: string }> };
      assert.equal(invalidBody.code, 'VALIDATION_ERROR');
      assert.ok(
        invalidBody.findings?.some(f => f.path.includes(`sub-bad-leaf:${badLeaf.versionId}`)),
        `expected validation error pointing at resolved depth-2 leaf, got ${JSON.stringify(invalidBody)}`,
      );
    }

    // -------------------------------------------------------------------------
    // F3: syncSchedules, syncPollSchedules, and enqueueScheduleOutbox O(1) scaling
    // -------------------------------------------------------------------------
    {
      const stripeTool = exportTop25ConnectTools().find(item => item.name === 'stripe_list_disputes')!;
      const makePollFlow = (slug: string, intervalSec: number, subflowRef?: { flowSlug: string; flowVersionId: string }): Json => ({
        schema: 'archway.flows.definition.v1',
        slug,
        title: `Poll ${slug}`,
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: {
          id: 'poll_start',
          type: 'poll',
          intervalSec,
          source: {
            kind: 'connect_tool',
            tool: stripeTool.name,
            schemaHash: stripeTool.schemaHash,
            cursorParam: 'starting_after',
            sideEffects: 'none',
          },
          itemsPath: 'disputes',
          cursorPath: 'next_cursor',
          dedupeKeyPath: 'dispute_id',
          maxItemsPerPoll: 10,
        },
        nodes: subflowRef
          ? [{ id: 'call_sub', type: 'subflow', flowSlug: subflowRef.flowSlug, flowVersionId: subflowRef.flowVersionId }]
          : [{ id: 'done', type: 'noop' }],
        edges: [{ from: 'poll_start', port: 'out', to: subflowRef ? 'call_sub' : 'done' }],
      });

      const makeScheduleApp = (orgId: string) => {
        const synced: SyncScheduleRequest[] = [];
        const deleted: string[] = [];
        const app = createApp({
          pool,
          authResolver: createStaticTokenAuthResolver({
            admin: { orgId, actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
          }),
          ingressResolver: () => null,
          internalAuthSecret: 'secret',
          strictHttpActivation: true,
          workflowStarter: {
            async startWorkflow() { throw new Error('unused'); },
            async syncSchedule(req) { synced.push(req); },
            async deleteSchedule(_orgId, scheduleId) { deleted.push(scheduleId); },
            async listConnectTools() {
              return {
                liveAvailable: true,
                tools: [{
                  name: stripeTool.name,
                  schemaHash: stripeTool.schemaHash,
                  inputSchema: stripeTool.inputSchema,
                  annotations: stripeTool.annotations,
                }],
                skippedCount: 0,
                truncated: false,
              };
            },
          },
        });
        const headers = { authorization: 'Bearer admin', 'content-type': 'application/json' };
        const applyConfig = async (
          resources: Parameters<typeof buildFlowsConfigEnvelope>[0],
          prune = false,
        ) => {
          const config = buildFlowsConfigEnvelope(resources);
          const planRes = await app.request('/v1/config/plan', {
            method: 'POST',
            headers,
            body: JSON.stringify({ config, prune }),
          });
          assert.equal(planRes.status, 200, await planRes.clone().text());
          const planBody = (await planRes.json()) as { before_revision: string; plan_hash: string };
          return record(() =>
            app.request('/v1/config/apply', {
              method: 'POST',
              headers,
              body: JSON.stringify({
                config,
                dry_run: false,
                prune,
                expected_revision: planBody.before_revision,
                plan_hash: planBody.plan_hash,
              }),
            }),
          );
        };
        return { app, applyConfig, synced, deleted };
      };

      const isSchedFlowBatchSelect = (sql: string) =>
        sql.includes('FROM fl_flows f JOIN fl_flow_versions v') && sql.includes('WHERE f.slug = ANY($1::text[])');
      const isStrictMarkerBatchRead = (sql: string) =>
        sql.includes('SELECT key FROM fl_state_kv WHERE namespace=$1 AND key = ANY($2::text[])');
      const isStrictMarkerBatchWrite = (sql: string) =>
        sql.includes('INSERT INTO fl_state_kv') && sql.includes('FROM UNNEST($4::text[])');
      const isScheduleSubInsert = (sql: string) =>
        sql.includes('INSERT INTO fl_trigger_subscriptions') && sql.includes("'schedule'") && sql.includes('FROM UNNEST(');
      const isPollSubInsert = (sql: string) =>
        sql.includes('INSERT INTO fl_trigger_subscriptions') && sql.includes("'poll'") && sql.includes('FROM UNNEST(');
      const isSubDisableBatch = (sql: string) =>
        sql.includes('UPDATE fl_trigger_subscriptions SET enabled=FALSE,updated_at=now() WHERE id = ANY($1::text[])');
      const isOutboxBatchInsert = (sql: string) =>
        sql.includes('INSERT INTO fl_state_kv') && sql.includes('FROM UNNEST($3::text[],$4::jsonb[])');

      // 3a) Explicit schedules: 2 vs 12 schedules (with shared target flows & external subflows)
      const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
      const orgSchedSm = `w4_f3_ssm_${suffix}`;
      const orgSchedLg = `w4_f3_slg_${suffix}`;
      const subSm = await seedFlowVersion(rawPool, orgSchedSm, 'sched-leaf', subflowLeaf('sched-leaf'));
      const subLg = await seedFlowVersion(rawPool, orgSchedLg, 'sched-leaf', subflowLeaf('sched-leaf'));

      const schedSm = makeScheduleApp(orgSchedSm);
      const smRes = await schedSm.applyConfig({
        flows: [
          flowCallingSubflows('sf-0', [{ flowSlug: 'sched-leaf', flowVersionId: subSm.versionId }]),
          manualFlow('sf-1'),
        ],
        schedules: [
          { slug: 'sched-0', flowSlug: 'sf-0', cron: '0 1 * * *', timezone: 'UTC' },
          { slug: 'sched-1', flowSlug: 'sf-1', cron: '0 2 * * *', timezone: 'UTC' },
        ],
      });
      assert.equal(smRes.result.status, 200, await smRes.result.clone().text());

      const schedLg = makeScheduleApp(orgSchedLg);
      const lgFlows = Array.from({ length: 10 }, (_, i) =>
        i < 5
          ? flowCallingSubflows(`sf-${i}`, [{ flowSlug: 'sched-leaf', flowVersionId: subLg.versionId }])
          : manualFlow(`sf-${i}`),
      );
      const lgSchedules = Array.from({ length: 12 }, (_, i) => ({
        slug: `sched-${String(i).padStart(2, '0')}`,
        flowSlug: `sf-${i % 10}`,
        cron: `${i % 60} 3 * * *`,
        timezone: 'UTC',
      }));
      const lgRes = await schedLg.applyConfig({ flows: lgFlows, schedules: lgSchedules });
      assert.equal(lgRes.result.status, 200, await lgRes.result.clone().text());

      assert.equal(countQueries(smRes.queries, isSchedFlowBatchSelect), 1);
      assert.equal(countQueries(lgRes.queries, isSchedFlowBatchSelect), 1, 'F3: syncSchedules flow lookup is O(1)');
      assert.equal(countQueries(smRes.queries, isStrictMarkerBatchRead), 1);
      assert.equal(countQueries(lgRes.queries, isStrictMarkerBatchRead), 1, 'F3: syncSchedules strict marker read is O(1)');
      assert.equal(countQueries(smRes.queries, isScheduleSubInsert), 1);
      assert.equal(countQueries(lgRes.queries, isScheduleSubInsert), 1, 'F3: syncSchedules subscription insert is O(1)');
      assert.equal(countQueries(smRes.queries, isStrictMarkerBatchWrite), 1);
      assert.equal(countQueries(lgRes.queries, isStrictMarkerBatchWrite), 1, 'F3: syncSchedules strict marker upsert is O(1)');
      assert.equal(countQueries(smRes.queries, isOutboxBatchInsert), 1);
      assert.equal(countQueries(lgRes.queries, isOutboxBatchInsert), 1, 'F3: enqueueScheduleOutbox is O(1)');
      assert.equal(schedLg.synced.length, 12);

      // Update 6 schedules + remove 6 schedules -> single batch disable UPDATE + single batch INSERT + single outbox batch
      schedLg.synced.length = 0;
      schedLg.deleted.length = 0;
      const lgSchedulesUpdated = lgSchedules.slice(0, 6).map((s, idx) => ({
        ...s,
        cron: `${idx} 4 * * *`,
      }));
      const lgUpdateRes = await schedLg.applyConfig({ flows: lgFlows, schedules: lgSchedulesUpdated }, true);
      assert.equal(lgUpdateRes.result.status, 200, await lgUpdateRes.result.clone().text());
      assert.equal(countQueries(lgUpdateRes.queries, isSubDisableBatch), 1, 'F3: obsolete schedule disable is 1 batch UPDATE');
      assert.equal(countQueries(lgUpdateRes.queries, isScheduleSubInsert), 1, 'F3: replaced schedule insert is 1 batch INSERT');
      assert.equal(countQueries(lgUpdateRes.queries, isOutboxBatchInsert), 1, 'F3: mixed toSync+toDelete outbox is 1 batch INSERT');
      assert.equal(schedLg.synced.length, 6);
      assert.equal(schedLg.deleted.length, 6);

      const schedCounts = await withOrgTx(rawPool, orgSchedLg, async (client) => {
        const enabled = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM fl_trigger_subscriptions WHERE trigger_kind='schedule' AND enabled=TRUE");
        const disabled = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM fl_trigger_subscriptions WHERE trigger_kind='schedule' AND enabled=FALSE");
        return { enabled: enabled.rows[0]!.n, disabled: disabled.rows[0]!.n };
      });
      assert.deepEqual(schedCounts, { enabled: 6, disabled: 12 });

      // 3b) Poll schedules: 2 vs 12 poll flows + update 6 + prune 6
      const orgPollSm = `w4_f3_psm_${suffix}`;
      const orgPollLg = `w4_f3_plg_${suffix}`;
      const pSubSm = await seedFlowVersion(rawPool, orgPollSm, 'poll-leaf', subflowLeaf('poll-leaf'));
      const pSubLg = await seedFlowVersion(rawPool, orgPollLg, 'poll-leaf', subflowLeaf('poll-leaf'));

      const pollSm = makeScheduleApp(orgPollSm);
      const pollSmRes = await pollSm.applyConfig({
        flows: [
          makePollFlow('pf-0', 120, { flowSlug: 'poll-leaf', flowVersionId: pSubSm.versionId }),
          makePollFlow('pf-1', 180),
        ],
      });
      assert.equal(pollSmRes.result.status, 200, await pollSmRes.result.clone().text());

      const pollLg = makeScheduleApp(orgPollLg);
      const lgPollFlows = Array.from({ length: 12 }, (_, i) =>
        makePollFlow(
          `pf-${String(i).padStart(2, '0')}`,
          120 + i * 10,
          i < 6 ? { flowSlug: 'poll-leaf', flowVersionId: pSubLg.versionId } : undefined,
        ),
      );
      const pollLgRes = await pollLg.applyConfig({ flows: lgPollFlows });
      assert.equal(pollLgRes.result.status, 200, await pollLgRes.result.clone().text());

      assert.equal(countQueries(pollSmRes.queries, isStrictMarkerBatchRead), 1);
      assert.equal(countQueries(pollLgRes.queries, isStrictMarkerBatchRead), 1, 'F3: syncPollSchedules strict marker read is O(1)');
      assert.equal(countQueries(pollSmRes.queries, isPollSubInsert), 1);
      assert.equal(countQueries(pollLgRes.queries, isPollSubInsert), 1, 'F3: syncPollSchedules insert is O(1)');
      assert.equal(countQueries(pollSmRes.queries, isStrictMarkerBatchWrite), 1);
      assert.equal(countQueries(pollLgRes.queries, isStrictMarkerBatchWrite), 1, 'F3: syncPollSchedules strict marker upsert is O(1)');
      assert.equal(countQueries(pollSmRes.queries, isOutboxBatchInsert), 1);
      assert.equal(countQueries(pollLgRes.queries, isOutboxBatchInsert), 1, 'F3: poll enqueueScheduleOutbox is O(1)');
      assert.equal(pollLg.synced.length, 12);

      // Update cadence on 6 poll flows and prune the other 6
      pollLg.synced.length = 0;
      pollLg.deleted.length = 0;
      const lgPollFlowsPruned = Array.from({ length: 6 }, (_, i) =>
        makePollFlow(`pf-${String(i).padStart(2, '0')}`, 300 + i * 10),
      );
      const pollUpdateRes = await pollLg.applyConfig({ flows: lgPollFlowsPruned }, true);
      assert.equal(pollUpdateRes.result.status, 200, await pollUpdateRes.result.clone().text());
      assert.equal(countQueries(pollUpdateRes.queries, isSubDisableBatch), 1, 'F3: obsolete poll disable is 1 batch UPDATE');
      assert.equal(countQueries(pollUpdateRes.queries, isPollSubInsert), 1, 'F3: replaced poll insert is 1 batch INSERT');
      assert.equal(countQueries(pollUpdateRes.queries, isOutboxBatchInsert), 1, 'F3: poll update+prune outbox is 1 batch INSERT');
      assert.equal(pollLg.synced.length, 6);
      assert.equal(pollLg.deleted.length, 6);
    }

    // -------------------------------------------------------------------------
    // F4: config/apply error_flow_id batch resolution, clearing, and first-error-wins rollback
    // -------------------------------------------------------------------------
    {
      const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
      const orgErrSm = `w4_f4_sm_${suffix}`;
      const orgErrLg = `w4_f4_lg_${suffix}`;
      const orgErrFail = `w4_f4_fl_${suffix}`;

      const makeErrApp = (orgId: string) => {
        const app = createApp({
          pool,
          authResolver: createStaticTokenAuthResolver({
            admin: { orgId, actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
          }),
          ingressResolver: () => null,
          internalAuthSecret: 'secret',
          workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
        });
        const headers = { authorization: 'Bearer admin', 'content-type': 'application/json' };
        const apply = async (flows: Json[]) => {
          const config = buildFlowsConfigEnvelope({ flows });
          const planRes = await app.request('/v1/config/plan', { method: 'POST', headers, body: JSON.stringify({ config }) });
          assert.equal(planRes.status, 200, await planRes.clone().text());
          const planBody = (await planRes.json()) as { before_revision: string; plan_hash: string };
          return record(() =>
            app.request('/v1/config/apply', {
              method: 'POST',
              headers,
              body: JSON.stringify({
                config,
                dry_run: false,
                expected_revision: planBody.before_revision,
                plan_hash: planBody.plan_hash,
              }),
            }),
          );
        };
        return { apply };
      };

      const isErrFlowSelect = (sql: string) => sql.includes('SELECT slug, id FROM fl_flows WHERE slug = ANY($1::text[])');
      const isErrFlowUpdate = (sql: string) =>
        sql.includes('UPDATE fl_flows f') && sql.includes('SET error_flow_id = u.error_flow_id');

      const smErr = makeErrApp(orgErrSm);
      const smApply = await smErr.apply([
        manualFlow('err-handler-a'),
        manualFlow('worker-0', { errorFlowSlug: 'err-handler-a' }),
        manualFlow('worker-1', { errorFlowSlug: 'err-handler-a' }),
      ]);
      assert.equal(smApply.result.status, 200, await smApply.result.clone().text());

      const lgErr = makeErrApp(orgErrLg);
      const lgFlows = [
        manualFlow('err-handler-a'),
        manualFlow('err-handler-b'),
        ...Array.from({ length: 12 }, (_, i) =>
          manualFlow(`worker-${String(i).padStart(2, '0')}`, {
            errorFlowSlug: i % 2 === 0 ? 'err-handler-a' : 'err-handler-b',
          }),
        ),
        manualFlow('plain-0'),
        manualFlow('plain-1'),
      ];
      const lgApply = await lgErr.apply(lgFlows);
      assert.equal(lgApply.result.status, 200, await lgApply.result.clone().text());

      assert.equal(countQueries(smApply.queries, isErrFlowSelect), 1);
      assert.equal(countQueries(lgApply.queries, isErrFlowSelect), 1, 'F4: error_flow_id target SELECT is O(1)');
      assert.equal(countQueries(smApply.queries, isErrFlowUpdate), 1);
      assert.equal(countQueries(lgApply.queries, isErrFlowUpdate), 1, 'F4: error_flow_id UPDATE is O(1)');

      await withOrgTx(rawPool, orgErrLg, async (client) => {
        const rows = await client.query<{ slug: string; id: string; error_flow_id: string | null }>(
          'SELECT slug, id, error_flow_id FROM fl_flows',
        );
        const bySlug = new Map(rows.rows.map(r => [r.slug, r]));
        const idA = bySlug.get('err-handler-a')!.id;
        const idB = bySlug.get('err-handler-b')!.id;
        for (let i = 0; i < 12; i++) {
          const slug = `worker-${String(i).padStart(2, '0')}`;
          assert.equal(bySlug.get(slug)?.error_flow_id, i % 2 === 0 ? idA : idB);
        }
        assert.equal(bySlug.get('plain-0')?.error_flow_id, null);
        assert.equal(bySlug.get('plain-1')?.error_flow_id, null);
      });

      // Clear errorFlowSlug on 6 workers and verify NULL propagates in 1 batch UPDATE
      const clearedFlows = [
        manualFlow('err-handler-a'),
        manualFlow('err-handler-b'),
        ...Array.from({ length: 12 }, (_, i) =>
          i < 6
            ? manualFlow(`worker-${String(i).padStart(2, '0')}`)
            : manualFlow(`worker-${String(i).padStart(2, '0')}`, { errorFlowSlug: 'err-handler-b' }),
        ),
        manualFlow('plain-0'),
        manualFlow('plain-1'),
      ];
      const clearApply = await lgErr.apply(clearedFlows);
      assert.equal(clearApply.result.status, 200, await clearApply.result.clone().text());
      assert.equal(countQueries(clearApply.queries, isErrFlowSelect), 1);
      assert.equal(countQueries(clearApply.queries, isErrFlowUpdate), 1);
      await withOrgTx(rawPool, orgErrLg, async (client) => {
        const rows = await client.query<{ slug: string; id: string; error_flow_id: string | null }>(
          'SELECT slug, id, error_flow_id FROM fl_flows',
        );
        const bySlug = new Map(rows.rows.map(r => [r.slug, r]));
        const idB = bySlug.get('err-handler-b')!.id;
        for (let i = 0; i < 6; i++) {
          assert.equal(bySlug.get(`worker-${String(i).padStart(2, '0')}`)?.error_flow_id, null);
        }
        for (let i = 6; i < 12; i++) {
          assert.equal(bySlug.get(`worker-${String(i).padStart(2, '0')}`)?.error_flow_id, idB);
        }
      });

      // First-error-wins & rollback semantics
      const failErr = makeErrApp(orgErrFail);

      // Case A: Flow 0 unknown target BEFORE Flow 1 self-reference -> Flow 0 unknown_error_flow wins!
      const unknownBeforeSelf = await failErr.apply([
        manualFlow('alpha-flow', { errorFlowSlug: 'missing-first' }),
        manualFlow('beta-flow', { errorFlowSlug: 'beta-flow' }),
      ]);
      assert.equal(unknownBeforeSelf.result.status, 422);
      const bodyA = (await unknownBeforeSelf.result.json()) as { error: string; findings: Array<{ path: string; message: string }> };
      assert.equal(bodyA.error, 'unknown_error_flow');
      assert.equal(bodyA.findings[0]?.path, '$.resources.flows.alpha-flow.errorFlowSlug');
      assert.equal(countQueries(unknownBeforeSelf.queries, isErrFlowSelect), 1);
      assert.equal(countQueries(unknownBeforeSelf.queries, isErrFlowUpdate), 0);

      // Case B: Flow 0 self-reference BEFORE Flow 1 unknown target -> Flow 0 invalid_error_flow wins with 0 DB selects!
      const selfBeforeUnknown = await failErr.apply([
        manualFlow('alpha-flow', { errorFlowSlug: 'alpha-flow' }),
        manualFlow('beta-flow', { errorFlowSlug: 'missing-second' }),
      ]);
      assert.equal(selfBeforeUnknown.result.status, 422);
      const bodyB = (await selfBeforeUnknown.result.json()) as { error: string; findings: Array<{ path: string; message: string }> };
      assert.equal(bodyB.error, 'invalid_error_flow');
      assert.equal(bodyB.findings[0]?.path, '$.resources.flows.alpha-flow.errorFlowSlug');
      assert.equal(countQueries(selfBeforeUnknown.queries, isErrFlowSelect), 0);
      assert.equal(countQueries(selfBeforeUnknown.queries, isErrFlowUpdate), 0);

      // Transaction rolled back completely: zero flows committed in orgErrFail
      const failFlowCount = await withOrgTx(rawPool, orgErrFail, async (client) => {
        const r = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM fl_flows');
        return r.rows[0]!.n;
      });
      assert.equal(failFlowCount, 0, 'F4: failed errorFlowSlug resolution must roll back entire config/apply transaction');
    }

    // -------------------------------------------------------------------------
    // Bonus: bulk-retry pre-flight O(1) batching (2 vs 15 runs + mixed statuses + failed step vs entry edge)
    // -------------------------------------------------------------------------
    {
      const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
      const orgId = `w4_br_${suffix}`;
      const orgOther = `w4_br_oth_${suffix}`;

      const flowDef = {
        schema: 'archway.flows.definition.v1',
        slug: 'retry-target-flow',
        title: 'Retry Target Flow',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'manual' },
        nodes: [
          { id: 'step_one', type: 'noop' },
          { id: 'step_two', type: 'noop' },
        ],
        edges: [
          { from: 'start', port: 'out', to: 'step_one' },
          { from: 'step_one', port: 'out', to: 'step_two' },
        ],
      };
      const seeded = await seedFlowVersion(rawPool, orgId, flowDef.slug, flowDef);
      const seededOther = await seedFlowVersion(rawPool, orgOther, flowDef.slug, flowDef);

      const mkRuns = async (targetOrg: string, flowId: string, versionId: string, prefix: string, count: number, status = 'failed', withFailedStep = false) => {
        const ids: string[] = [];
        await withOrgTx(rawPool, targetOrg, async (client) => {
          for (let i = 0; i < count; i++) {
            const runId = `${prefix}_${i}_${suffix}`;
            ids.push(runId);
            await client.query(
              `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,finished_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'{}'::jsonb,now(),now())`,
              [runId, targetOrg, flowId, versionId, `${targetOrg}:wf:${runId}`, `trun_${runId}`, status, `evt_${runId}`],
            );
            if (withFailedStep) {
              await client.query(
                `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,started_at)
                 VALUES ($1,$2,$3,'step_two',1,'failed',now())`,
                [`step_${runId}`, targetOrg, runId],
              );
            }
          }
        });
        return ids;
      };

      const smIds = await mkRuns(orgId, seeded.flowId, seeded.versionId, 'sm', 2, 'failed', true);
      const lgWithStep = await mkRuns(orgId, seeded.flowId, seeded.versionId, 'lg_step', 8, 'failed', true);
      const lgNoStep = await mkRuns(orgId, seeded.flowId, seeded.versionId, 'lg_entry', 7, 'cancelled', false);
      const succeededIds = await mkRuns(orgId, seeded.flowId, seeded.versionId, 'ok', 1, 'succeeded', false);
      const otherOrgIds = await mkRuns(orgOther, seededOther.flowId, seededOther.versionId, 'other', 1, 'failed', true);

      const startedReplays: Array<{ workflowId: string; definition: unknown }> = [];
      const app = createApp({
        pool,
        authResolver: createStaticTokenAuthResolver({
          editor: { orgId, actorId: 'e1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
        }),
        ingressResolver: () => null,
        internalAuthSecret: 'secret',
        workflowStarter: {
          async startWorkflow(req) {
            startedReplays.push({ workflowId: req.workflowId, definition: req.definition });
            return { workflowId: req.workflowId, runId: `tr_${randomUUID()}` };
          },
        },
      });
      const headers = { authorization: 'Bearer editor', 'content-type': 'application/json' };
      const bulkRetry = (runIds: string[]) =>
        record(() =>
          app.request('/v1/runs/bulk-retry', {
            method: 'POST',
            headers,
            body: JSON.stringify({ runIds }),
          }),
        );

      const isReadOnlyBegin = (sql: string) => sql === 'BEGIN READ ONLY';
      const isPreflightRuns = (sql: string) =>
        sql.includes('SELECT r.id, r.status, r.flow_version_id, f.slug AS flow_slug FROM fl_runs r') && sql.includes('WHERE r.id = ANY($1::text[])');
      const isPreflightAttempts = (sql: string) =>
        sql.includes('FROM UNNEST($1::text[], $2::text[]) AS u(run_id, prefix)') && sql.includes('LEFT JOIN fl_runs r');
      const isPreflightSteps = (sql: string) =>
        sql.includes('SELECT DISTINCT ON (run_record_id) run_record_id, node_id') && sql.includes('FROM fl_run_steps');

      const smBulk = await bulkRetry(smIds);
      assert.equal(smBulk.result.status, 200, await smBulk.result.clone().text());
      assert.equal(countQueries(smBulk.queries, isReadOnlyBegin), 1, 'bulk-retry: 2 runs = 1 pre-flight READ ONLY tx');
      assert.equal(countQueries(smBulk.queries, isPreflightRuns), 1);
      assert.equal(countQueries(smBulk.queries, isPreflightAttempts), 1);
      assert.equal(countQueries(smBulk.queries, isPreflightSteps), 1);

      const lgRunIds = [...lgWithStep, ...lgNoStep, ...succeededIds, ...otherOrgIds, `missing_${suffix}`];
      const lgBulk = await bulkRetry(lgRunIds);
      assert.equal(lgBulk.result.status, 200, await lgBulk.result.clone().text());
      assert.equal(countQueries(lgBulk.queries, isReadOnlyBegin), 1, 'bulk-retry: 18 runs = 1 pre-flight READ ONLY tx (was 18!)');
      assert.equal(countQueries(lgBulk.queries, isPreflightRuns), 1);
      assert.equal(countQueries(lgBulk.queries, isPreflightAttempts), 1);
      assert.equal(countQueries(lgBulk.queries, isPreflightSteps), 1);

      const lgBody = (await lgBulk.result.json()) as {
        ok: boolean;
        requested: number;
        succeeded: number;
        failed: number;
        results: Array<{ runId: string; ok: boolean; error?: string }>;
      };
      assert.equal(lgBody.ok, true);
      assert.equal(lgBody.requested, 18);
      assert.equal(lgBody.succeeded, 15);
      assert.equal(lgBody.failed, 3);
      assert.deepEqual(lgBody.results.slice(15), [
        { runId: succeededIds[0]!, ok: false, error: 'run_not_retryable' },
        { runId: otherOrgIds[0]!, ok: false, error: 'not_found' },
        { runId: `missing_${suffix}`, ok: false, error: 'not_found' },
      ]);
      // Verify failed-step runs replayed from step_two and entry-edge runs replayed from step_one
      const lgWorkflowIds = startedReplays.slice(2).map(s => s.workflowId);
      assert.equal(lgWorkflowIds.length, 15);
      for (const id of lgWithStep) {
        assert.ok(lgWorkflowIds.some(wf => wf.includes(`:replay:${id}:`) && wf.includes(`:step_two:`)), `expected failed-step replay at step_two for ${id}`);
      }
      for (const id of lgNoStep) {
        assert.ok(lgWorkflowIds.some(wf => wf.includes(`:replay:${id}:`) && wf.includes(`:step_one:`)), `expected entry-edge replay at step_one for ${id}`);
      }
    }
  } finally {
    await rawPool.end();
    await admin.end();
  }
});
