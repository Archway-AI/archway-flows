import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { createApp, createStaticTokenAuthResolver } from '../dist/index.js';

const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
const required = process.env.FLOWS_REQUIRE_PG === '1' || Boolean(process.env.FLOWS_TEST_DATABASE_URL);
const now = 1_800_000_000;

type Json = Record<string, unknown>;
const at = (hour: number) => `2027-01-15T${String(hour).padStart(2, '0')}:00:00.000Z`;

test('the flow and run lists say what started a run, how the last one ended and what waits, one organization at a time, on Postgres 18', async t => {
  const admin = createPool(url);
  let pool: Pool | undefined;
  try {
    try { await admin.query('SELECT 1'); } catch (error) {
      if (required) throw error;
      t.skip('Postgres unavailable for the list test');
      return;
    }
    const password = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
    const role = await admin.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
    if (!role.rows.length || process.env.FLOWS_TEST_BOOTSTRAP === '1') await applyControlPlaneSchema(admin, { appPassword: password });
    const appUrl = new URL(url); appUrl.username = 'flows_app'; appUrl.password = password;
    pool = createPool(appUrl.toString());

    const suffix = randomUUID().replaceAll('-', '');
    const orgA = `lists_a_${suffix}`, orgB = `lists_b_${suffix}`;
    const id = (name: string, org = orgA) => `${name}-${org}`;

    const flow = async (org: string, slug: string, triggers: Json[], activeVersion?: number) => {
      await withOrgTx(pool!, org, async client => {
        await client.query('INSERT INTO fl_flows (id,org_id,slug,title) VALUES ($1,$2,$3,$4)', [id(slug, org), org, slug, `Title of ${slug}`]);
        for (const [index, trigger] of triggers.entries()) {
          await client.query('INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,published_by) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id(`${slug}-v${index + 1}`, org), org, id(slug, org), index + 1, JSON.stringify({ trigger }), 'hash', 'test']);
        }
        if (activeVersion) await client.query('UPDATE fl_flows SET active_version_id=$2 WHERE id=$1', [id(slug, org), id(`${slug}-v${activeVersion}`, org)]);
      });
    };
    const run = async (org: string, name: string, slug: string, status: string, hour: number, options: { version?: number; error?: string; embedded?: boolean; marker?: Json; event?: Json; person?: string } = {}) => {
      await withOrgTx(pool!, org, async client => {
        await client.query(
          'INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,started_at,finished_at,error_summary,is_embedded_child,trigger_payload_json,person_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
          [id(name, org), org, id(slug, org), id(`${slug}-v${options.version ?? 1}`, org), id(`workflow-${name}`, org), id(`temporal-${name}`, org), status, at(hour), at(hour), options.error ?? null, options.embedded ?? false, options.event ? JSON.stringify(options.event) : null, options.person ?? null],
        );
        if (options.marker) await client.query('INSERT INTO fl_state_kv (org_id,namespace,key,value_json) VALUES ($1,$2,$3,$4)', [org, '_sync_output_validation', id(name, org), JSON.stringify(options.marker)]);
      });
    };
    const step = async (org: string, runName: string, node: string, status: string, actionId: string | null, hour: number) => {
      await withOrgTx(pool!, org, client => client.query(
        'INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,status,ledger_action_id,started_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [id(`${runName}-${node}`, org), org, id(runName, org), node, status, actionId, at(hour)],
      ));
    };

    const order = { id: 'start', type: 'connections_event', eventName: 'order_created', filter: { op: 'gte', path: 'properties.total_cents', value: 50000 } };
    await flow(orgA, 'ordered', [order, { id: 'start', type: 'manual' }], 1);
    await flow(orgA, 'drafted', [{ id: 'start', type: 'manual' }, { id: 'start', type: 'webhook', provider: 'stripe', secretRef: 'env:HIDDEN' }]);
    await flow(orgA, 'untouched', []);
    for (const slug of ['rejected', 'checking', 'unchecked', 'approvals', 'parallel', 'unrecorded', 'stopped']) await flow(orgA, slug, [order], 1);
    await flow(orgB, 'ordered', [order], 1);
    await flow(orgB, 'untouched', [order], 1);

    const event = { total_cents: 90000 };
    await run(orgA, 'older', 'ordered', 'succeeded', 9, { event, person: 'person-1' });
    await run(orgA, 'newer', 'ordered', 'failed', 10, { version: 2, error: 'CONNECT_TRANSPORT', embedded: true });
    await run(orgB, 'theirs', 'ordered', 'succeeded', 23);
    await run(orgB, 'theirs-only', 'untouched', 'succeeded', 23);
    await run(orgA, 'rejected-run', 'rejected', 'succeeded', 9, { marker: { rejected: true } });
    await run(orgA, 'checking-run', 'checking', 'succeeded', 9, { marker: { lease_until: now + 60 } });
    await run(orgA, 'unchecked-run', 'unchecked', 'succeeded', 9, { marker: { lease_until: now - 60 } });

    await run(orgA, 'waits', 'approvals', 'waiting_approval', 11);
    await step(orgA, 'waits', 'approved_before', 'succeeded', 'action-decided', 12);
    await step(orgA, 'waits', 'first_ask', 'waiting_approval', 'action-earlier', 9);
    await step(orgA, 'waits', 'second_ask', 'waiting_approval', 'action-open', 10);
    await run(orgA, 'branch-waits', 'approvals', 'running', 10);
    await step(orgA, 'branch-waits', 'ask', 'waiting_approval', 'action-branch', 10);
    await run(orgA, 'ended', 'approvals', 'cancelled', 9);
    await step(orgA, 'ended', 'ask', 'waiting_approval', 'action-stale', 9);
    // One branch of a parallel run asks while the run itself still says running.
    await run(orgA, 'parallel-waits', 'parallel', 'running', 8);
    await step(orgA, 'parallel-waits', 'ask', 'waiting_approval', null, 8);
    await run(orgA, 'no-step-yet', 'unrecorded', 'waiting_approval', 7);
    await run(orgA, 'late', 'stopped', 'timed_out', 1);
    await run(orgA, 'unstarted', 'stopped', 'start_failed', 0);

    const app = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({ a: { orgId: orgA, actorId: 'a' }, b: { orgId: orgB, actorId: 'b' }, viewer: { orgId: orgA, actorId: 'v', orgRole: 'viewer', scopes: ['flows:read'] } }),
      ingressResolver: () => null,
      ledgerWebhookResolver: () => null,
      internalAuthSecret: 'internal',
      nowSec: () => now,
      workflowStarter: { async startWorkflow() { throw new Error('unexpected'); }, async signalDecision() { throw new Error('unexpected'); } },
    });
    const read = async (path: string, token = 'a') => {
      const response = await app.request(path, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(response.status, 200);
      return await response.json() as Json & { flows: Json[]; runs: Json[] };
    };
    const flows = new Map((await read('/v1/flows')).flows.map(item => [item.slug, item]));
    const runs = new Map((await read('/v1/runs?limit=500')).runs.map(item => [item.id, item]));

    assert.deepEqual(flows.get('ordered')?.trigger, { type: 'connections_event', event_name: 'order_created' }, 'the active version wins over a newer draft');
    assert.deepEqual(flows.get('drafted')?.trigger, { type: 'webhook', provider: 'stripe' }, 'with nothing active the newest version counts');
    assert.equal(flows.get('untouched')?.trigger, null);
    assert.equal(flows.get('untouched')?.last_run, null, 'another organization ran a flow with this name');
    assert.deepEqual(flows.get('ordered')?.last_run, { id: id('newer'), status: 'failed', started_at: at(10), finished_at: at(10), error_summary: 'CONNECT_TRANSPORT', awaiting_approval: false }, 'the newest run wins, embedded children included');

    for (const [slug, name, status, error] of [
      ['rejected', 'rejected-run', 'failed', 'output_rejected'],
      ['checking', 'checking-run', 'running', null],
      ['unchecked', 'unchecked-run', 'failed', 'output_validation_incomplete'],
    ] as const) {
      const last = flows.get(slug)?.last_run as Json;
      assert.deepEqual([last.status, last.error_summary], [status, error], slug);
      assert.deepEqual([runs.get(id(name))?.status, runs.get(id(name))?.error_summary], [status, error], slug);
    }

    assert.equal(runs.get(id('older'))?.flow_title, 'Title of ordered');
    assert.deepEqual(runs.get(id('older'))?.trigger, { type: 'connections_event', event_name: 'order_created' });
    assert.deepEqual(runs.get(id('newer'))?.trigger, { type: 'manual' }, 'the trigger comes from the version that ran');
    assert.equal(runs.get(id('waits'))?.pending_action_id, 'action-open');
    assert.equal(runs.get(id('branch-waits'))?.pending_action_id, 'action-branch');
    assert.equal(runs.get(id('ended'))?.pending_action_id, null);
    assert.equal(runs.get(id('older'))?.pending_action_id, null);
    assert.equal(runs.has(id('theirs', orgB)), false);

    const waiting = ['waits', 'branch-waits', 'parallel-waits', 'no-step-yet'].map(name => id(name));
    assert.deepEqual([...runs.values()].filter(item => item.awaiting_approval).map(item => item.id).sort(), [...waiting].sort());
    for (const [slug, name] of [['approvals', 'waits'], ['parallel', 'parallel-waits'], ['unrecorded', 'no-step-yet']] as const) {
      const last = flows.get(slug)?.last_run as Json;
      assert.deepEqual([last.id, last.awaiting_approval], [id(name), true], `the automation list agrees on ${name}`);
    }
    assert.deepEqual([runs.get(id('parallel-waits'))?.status, runs.get(id('parallel-waits'))?.pending_action_id], ['running', null], 'a step can wait before its approval is filed');

    const ids = async (query: string) => (await read(`/v1/runs?${query}`)).runs.map(item => item.id);
    assert.deepEqual(await ids('status=waiting_approval'), waiting, 'newest first');
    const running = await ids('status=pending%2Cqueued%2Crunning%2Cwaiting');
    assert.deepEqual(running.filter(item => waiting.some(waits => waits === item)), [], 'a run that waits for approval is not listed as running too');
    assert.deepEqual(await ids('status=failed%2Ctimed_out%2Cstart_failed&flow=stopped'), [id('late'), id('unstarted')]);
    assert.deepEqual(await ids('status=failed%2Cwaiting_approval&flow=parallel'), [id('parallel-waits')]);
    assert.deepEqual(await ids('status=failed&limit=1'), [id('newer')], 'a filtered list reaches past the newest runs of any result');
    for (const bad of ['failed,nonsense', 'failed,', '']) {
      assert.equal((await app.request(`/v1/runs?status=${encodeURIComponent(bad)}`, { headers: { authorization: 'Bearer a' } })).status, 400, `status=${bad}`);
    }

    const one = await read(`/v1/runs/${id('parallel-waits')}`);
    assert.deepEqual([one.flow_title, one.awaiting_approval, one.trigger], ['Title of parallel', true, { type: 'connections_event', event_name: 'order_created' }], 'one run reads like its line in the list');

    for (const token of ['a', 'viewer']) {
      const lines = (await read('/v1/runs?limit=500', token)).runs;
      assert.ok(lines.length && lines.every(line => !('trigger_payload_json' in line) && !('person_key' in line)), `the list for ${token} is what a list shows`);
      const whole = await read(`/v1/runs/${id('older')}`, token);
      assert.deepEqual([whole.trigger_payload_json, whole.person_key], [event, 'person-1'], `one run is whole for ${token}`);
    }

    const theirs = await read('/v1/flows', 'b');
    assert.deepEqual(theirs.flows.map(item => (item.last_run as Json).id), [id('theirs', orgB), id('theirs-only', orgB)]);
    assert.deepEqual((await read('/v1/runs', 'b')).runs.map(item => item.flow_title).sort(), ['Title of ordered', 'Title of untouched']);
    assert.equal((await app.request(`/v1/runs/${id('parallel-waits')}`, { headers: { authorization: 'Bearer b' } })).status, 404);
  } finally {
    await pool?.end();
    await admin.end();
  }
});
