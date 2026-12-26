import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { createEstateExtensionRegistry, listFlowTemplates } from '@archwayai/flows-extensions';
import { createApp, createStaticTokenAuthResolver } from '../dist/index.js';
import type { DiscoveredConnectTool } from '../dist/index.js';

type Discovery = { liveAvailable: boolean; tools: DiscoveredConnectTool[]; skippedCount: number; truncated: boolean };
const unavailableDiscovery = async (): Promise<Discovery> => ({ liveAvailable: false, tools: [], skippedCount: 0, truncated: false });
const headers = { authorization: 'Bearer editor', 'content-type': 'application/json' };
const templates = listFlowTemplates();
const connectTemplate = templates.find(template => template.slug === 'commerce-high-value-order-hold')!;

const strictApp = (pool: Pool, orgId: string, listConnectTools?: (req: { connectProfileSlug: string }) => Promise<Discovery>) =>
  createApp({
    strictHttpActivation: true,
    pool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId, actorId: 'u1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      ...(listConnectTools ? { listConnectTools } : {}),
    },
  });

const createFlow = (app: ReturnType<typeof createApp>, body: unknown) =>
  app.request('/v1/flows', { method: 'POST', headers, body: JSON.stringify(body) });

const recordingPool = (candidateDefinition?: unknown, pinnedSubflowDefinition?: unknown) => {
  const statements: string[] = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      statements.push(sql);
      if (sql.includes('INSERT INTO fl_flows')) {
        return { rows: [{ id: params[0], slug: params[2], title: params[3], description: params[4], status: 'draft', active_version_id: null }] };
      }
      if (sql.includes('INSERT INTO fl_flow_versions')) {
        return { rows: [{ id: params[0], version_num: 1, definition_json: JSON.parse(String(params[3])), content_sha256: params[4] }] };
      }
      if (pinnedSubflowDefinition && sql.includes('FROM UNNEST($1::text[], $2::text[]) AS u(slug, version_id)')) {
        const slugs = Array.isArray(params[0]) ? (params[0] as string[]) : [];
        const versionIds = Array.isArray(params[1]) ? (params[1] as string[]) : [];
        return {
          rows: slugs.map((slug, idx) => ({ slug, version_id: versionIds[idx], definition_json: pinnedSubflowDefinition })),
        };
      }
      if (candidateDefinition && sql.includes('JOIN fl_flow_versions v')) {
        return { rows: [{ flow_id: 'f1', id: 'v1', definition_json: candidateDefinition, version_num: 1, active_version_id: null, active_version_num: null }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  return { pool: { connect: async () => client } as unknown as Pool, statements };
};

test('built-in templates are saved as drafts without live Connect, with or without a discovery bridge', async () => {
  assert.ok(templates.length >= 15);
  for (const [orgId, listConnectTools] of [['org_tpl_unbound', unavailableDiscovery], ['org_tpl_nobridge', undefined]] as const) {
    const { pool, statements } = recordingPool();
    const app = strictApp(pool, orgId, listConnectTools);
    for (const template of templates) {
      const res = await createFlow(app, { slug: template.slug, title: template.title, description: template.description, definition: template.definition });
      const body = await res.json() as { slug: string; version: { id: string; version_num: number; content_sha256: string; definition_json: { slug: string } } };
      assert.equal(res.status, 201, `${template.slug}: ${JSON.stringify(body)}`);
      assert.equal(body.slug, template.slug);
      assert.equal(body.version.version_num, 1);
      assert.match(body.version.content_sha256, /^[0-9a-f]{64}$/);
      assert.equal(body.version.definition_json.slug, template.slug);
    }
    assert.equal(statements.filter(sql => sql.includes('INSERT INTO fl_flows')).length, templates.length);
    assert.equal(statements.filter(sql => sql.includes('INSERT INTO fl_flow_versions')).length, templates.length);
  }
});

test('draft fallback still rejects structurally invalid, mispinned, secret-bearing, and mismatched definitions before any insert', async () => {
  const { pool, statements } = recordingPool();
  const app = strictApp(pool, 'org_tpl_invalid', unavailableDiscovery);
  const base = structuredClone(connectTemplate.definition) as unknown as { slug: string; title: string; nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> };
  const post = (definition: unknown, slug = base.slug) => createFlow(app, { slug, title: base.title, definition });

  const dangling = structuredClone(base);
  dangling.edges.push({ from: dangling.nodes[0]!.id, port: 'out', to: 'missing-node' });
  assert.equal((await post(dangling)).status, 422);

  const mispinned = structuredClone(base);
  const toolNode = mispinned.nodes.find(node => typeof node.schemaHash === 'string')!;
  toolNode.schemaHash = `sha256:${'0'.repeat(64)}`;
  const mispinnedRes = await post(mispinned);
  assert.equal(mispinnedRes.status, 422);
  assert.ok((await mispinnedRes.json() as { findings: Array<{ rule: string }> }).findings.some(finding => finding.rule === 'SCHEMA_HASH_MISMATCH'));

  const secretRes = await post({ ...structuredClone(base), description: `key ${['sk', 'live', '51H8xYzAbCdEfGhIjKlMnOpQrStUvWx'].join('_')}` });
  assert.equal(secretRes.status, 422);
  assert.ok((await secretRes.json() as { findings: Array<{ rule: string }> }).findings.some(finding => finding.rule === 'R10_NO_RAW_SECRETS'));

  assert.equal((await post(base, 'another-slug')).status, 400);
  assert.equal(statements.filter(sql => sql.includes('INSERT INTO')).length, 0);
});

test('mixed-profile draft fallback keeps strict live checks on the live profile and uses the static catalog only for the unavailable one', async () => {
  const getOrder = createEstateExtensionRegistry().exportConnectToolDescriptors().commerce_get_order!;
  const liveHash = `sha256:${'a'.repeat(64)}`;
  const child = {
    schema: 'archway.flows.definition.v1',
    slug: 'offline-child',
    title: 'Offline child',
    tenant: { connectProfileSlug: 'offline-profile' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'fetch', type: 'query', tool: getOrder.name, schemaHash: getOrder.schemaHash, args: { order_id: { $expr: 'trigger.order_id' } } }],
    edges: [{ from: 'start', port: 'out', to: 'fetch' }],
  };
  const parent = (tool: string, schemaHash: string, args: Record<string, unknown>) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'mixed-parent',
    title: 'Mixed parent',
    tenant: { connectProfileSlug: 'live-profile' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'read', type: 'query', tool, schemaHash, args },
      { id: 'run_child', type: 'subflow', flowSlug: child.slug, flowVersionId: 'ver_child_1' },
    ],
    edges: [{ from: 'start', port: 'out', to: 'read' }, { from: 'read', port: 'out', to: 'run_child' }],
  });
  const { pool, statements } = recordingPool(undefined, child);
  const discovered: string[] = [];
  const app = strictApp(pool, 'org_tpl_mixed', async (req) => {
    discovered.push(req.connectProfileSlug);
    if (req.connectProfileSlug !== 'live-profile') return unavailableDiscovery();
    return {
      liveAvailable: true,
      tools: [{ name: 'live_read_op', schemaHash: liveHash, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } }],
      skippedCount: 0,
      truncated: false,
    };
  });
  const post = (definition: { slug: string; title: string; nodes: unknown[]; edges: unknown[] }) => createFlow(app, { slug: definition.slug, title: definition.title, definition });
  const findingsOf = async (res: Response) => (await res.json() as { findings: Array<{ rule: string; path: string }> }).findings;

  const staticOnLive = await findingsOf(await post(parent(getOrder.name, getOrder.schemaHash, { order_id: { $expr: 'trigger.order_id' } })));
  assert.ok(staticOnLive.some(finding => finding.rule === 'UNKNOWN_TOOL' && finding.path === '$.nodes.0'), JSON.stringify(staticOnLive));

  const stalePin = await findingsOf(await post(parent('live_read_op', `sha256:${'b'.repeat(64)}`, {})));
  assert.ok(stalePin.some(finding => finding.rule === 'SCHEMA_HASH_MISMATCH' && finding.path === '$.nodes.0'), JSON.stringify(stalePin));

  const livePinned = await post(parent('live_read_op', liveHash, {}));
  assert.equal(livePinned.status, 422);
  assert.deepEqual((await findingsOf(livePinned)).map(finding => finding.rule), ['TENANT_MISMATCH']);

  const offlineOnly = await post({ ...child, slug: 'offline-only', nodes: [...child.nodes, { id: 'custom', type: 'connect_tool', tool: 'uncatalogued_op', schemaHash: liveHash, sideEffects: 'none', args: {} }], edges: [...child.edges, { from: 'fetch', port: 'out', to: 'custom' }] });
  assert.equal(offlineOnly.status, 201, JSON.stringify(await offlineOnly.clone().json()));
  const offlineMispinned = await findingsOf(await post({ ...child, slug: 'offline-mispinned', nodes: [{ ...child.nodes[0]!, schemaHash: liveHash }] }));
  assert.ok(offlineMispinned.some(finding => finding.rule === 'SCHEMA_HASH_MISMATCH'), JSON.stringify(offlineMispinned));

  assert.equal(statements.filter(sql => sql.includes('INSERT INTO fl_flow_versions')).length, 1);
  assert.deepEqual([...new Set(discovered)].sort(), ['live-profile', 'offline-profile']);
});

test('POST /v1/flows without a definition keeps the metadata-only contract', async () => {
  const { pool, statements } = recordingPool();
  const res = await createFlow(strictApp(pool, 'org_tpl_meta', unavailableDiscovery), { slug: 'metadata-only', title: 'Metadata only' });
  assert.equal(res.status, 201);
  assert.deepEqual(Object.keys(await res.json() as object).sort(), ['active_version_id', 'description', 'id', 'slug', 'status', 'title']);
  assert.equal(statements.filter(sql => sql.includes('INSERT INTO fl_flow_versions')).length, 0);
});

test('publishing a Connect-bound flow still fails closed when live discovery is unavailable', async () => {
  for (const [orgId, listConnectTools] of [['org_pub_unbound', unavailableDiscovery], ['org_pub_nobridge', undefined]] as const) {
    const { pool, statements } = recordingPool(connectTemplate.definition);
    const res = await strictApp(pool, orgId, listConnectTools).request(`/v1/flows/${connectTemplate.slug}/publish`, { method: 'POST', headers, body: '{}' });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { ok: false, error: 'connect_discovery_unavailable', profile: 'store-primary' });
    assert.equal(statements.filter(sql => sql.includes('UPDATE fl_flows')).length, 0);
  }
});

test('Postgres: atomic create persists flow and version 1 together and rolls back to zero rows on failure', async (t) => {
  const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
  const password = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
  const admin = createPool(url, { connectionTimeoutMillis: 1000 });
  try { await admin.query('SELECT 1'); } catch (error) {
    await admin.end();
    if (process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL) throw error;
    t.skip('Postgres unavailable');
    return;
  }
  try {
    const existingRole = await admin.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
    if (!existingRole.rows.length || process.env.FLOWS_TEST_BOOTSTRAP === '1') await applyControlPlaneSchema(admin, { appPassword: password });
  } finally { await admin.end(); }
  const appUrl = new URL(url);
  appUrl.username = 'flows_app';
  appUrl.password = password;
  const pool = createPool(appUrl.toString());
  try {
    const orgId = `tpl_${randomUUID()}`;
    const app = strictApp(pool, orgId, unavailableDiscovery);
    const counts = () => withOrgTx(pool, orgId, async (client) => {
      const flows = await client.query<{ n: string }>('SELECT count(*) AS n FROM fl_flows');
      const versions = await client.query<{ n: string }>('SELECT count(*) AS n FROM fl_flow_versions');
      const orphans = await client.query<{ n: string }>('SELECT count(*) AS n FROM fl_flows f WHERE NOT EXISTS (SELECT 1 FROM fl_flow_versions v WHERE v.flow_id = f.id)');
      const audits = await client.query<{ action: string }>("SELECT action FROM fl_audit_log WHERE action IN ('flow.created','flow.version_created')");
      return { flows: Number(flows.rows[0]!.n), versions: Number(versions.rows[0]!.n), orphans: Number(orphans.rows[0]!.n), audits: audits.rows.length };
    });

    const invalid = structuredClone(connectTemplate.definition) as unknown as { edges: Array<Record<string, unknown>> };
    invalid.edges.push({ from: 'start', port: 'out', to: 'missing-node' });
    assert.equal((await createFlow(app, { slug: connectTemplate.slug, title: connectTemplate.title, definition: invalid })).status, 422);
    assert.deepEqual(await counts(), { flows: 0, versions: 0, orphans: 0, audits: 0 });

    for (const template of templates) {
      const res = await createFlow(app, { slug: template.slug, title: template.title, description: template.description, definition: template.definition });
      const body = await res.json() as { version: { id: string; version_num: number } };
      assert.equal(res.status, 201, `${template.slug}: ${JSON.stringify(body)}`);
      assert.equal(body.version.version_num, 1);
      const loaded = await (await app.request(`/v1/flows/${template.slug}`, { headers })).json() as { loaded_version_id: string; definition: { slug: string } };
      assert.equal(loaded.loaded_version_id, body.version.id);
      assert.equal(loaded.definition.slug, template.slug);
    }
    assert.deepEqual(await counts(), { flows: templates.length, versions: templates.length, orphans: 0, audits: templates.length * 2 });

    const duplicate = await createFlow(app, { slug: connectTemplate.slug, title: connectTemplate.title, definition: connectTemplate.definition });
    assert.equal(duplicate.status, 409);
    assert.deepEqual(await counts(), { flows: templates.length, versions: templates.length, orphans: 0, audits: templates.length * 2 });

    const publish = await app.request(`/v1/flows/${connectTemplate.slug}/publish`, { method: 'POST', headers, body: '{}' });
    assert.equal(publish.status, 503);
    assert.equal((await publish.json() as { error: string }).error, 'connect_discovery_unavailable');
  } finally { await pool.end(); }
});
