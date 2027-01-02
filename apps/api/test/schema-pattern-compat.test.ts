import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { PureTsFlowValidator } from '@archwayai/flows-config';
import {
  TenantRateLimiter,
  createApp,
  createStaticTokenAuthResolver,
  type ApiDependencies,
  type StartWorkflowRequest,
} from '../dist/index.js';

const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
const appPassword = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
const required = process.env.FLOWS_REQUIRE_PG === '1' || Boolean(process.env.FLOWS_TEST_DATABASE_URL);
const internalSecret = 'pattern-compat-internal-secret-0123456789';
const humanTokenSecret = 'pattern-compat-human-token-secret-0123456789';
const NOW = 1_760_000_000;

type Row = Record<string, any>;

const wideLimiter = () => new TenantRateLimiter({ capacity: 1_000_000, refillPerSec: 1_000_000 });

async function openHarness(t: { skip(reason?: string): void }) {
  const admin = createPool(url);
  try {
    await admin.query('SELECT 1');
  } catch (error) {
    await admin.end();
    if (required) throw error;
    t.skip('Postgres unavailable');
    return null;
  }
  await applyControlPlaneSchema(admin, { appPassword });
  const parsed = new URL(url);
  parsed.username = 'flows_app';
  parsed.password = appPassword;
  const pool = createPool(parsed.toString());
  const orgId = `org_pat_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const started: StartWorkflowRequest[] = [];
  const signals: Array<{ workflowId: string; eventName: string; payload: unknown }> = [];
  const makeApp = (overrides: Partial<ApiDependencies> = {}) =>
    createApp({
      pool,
      nowSec: () => NOW,
      authResolver: createStaticTokenAuthResolver({
        admin: { orgId, actorId: 'adm_pat', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: internalSecret,
      humanInputTokenSecret: humanTokenSecret,
      ingressRateLimiter: wideLimiter(),
      strictHttpActivation: true,
      workflowStarter: {
        async startWorkflow(req) {
          started.push(req);
          return { workflowId: req.workflowId, runId: `run_${randomUUID()}`, alreadyExists: false };
        },
        async signalEvent(req) {
          signals.push({ workflowId: req.workflowId, eventName: req.eventName, payload: req.payload });
        },
      },
      ...overrides,
    });
  return {
    admin,
    pool,
    orgId,
    headers: { authorization: 'Bearer admin', 'content-type': 'application/json' },
    started,
    signals,
    makeApp,
    async close() {
      await pool.end();
      await admin.end();
    },
  };
}

const formFlow = (slug: string, pattern: string, title = slug): Row => ({
  schema: 'archway.flows.definition.v1',
  slug,
  title,
  tenant: { connectProfileSlug: 'store-primary' },
  trigger: {
    id: 'start',
    type: 'form',
    authMode: 'public_signed',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string', pattern } },
      required: ['code'],
      additionalProperties: false,
    },
  },
  nodes: [{ id: 'done', type: 'noop' }],
  edges: [{ from: 'start', port: 'out', to: 'done' }],
});

test('stored forms published under the old pattern rule still accept valid answers, support rollback, and pass unchanged config apply', async (t) => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const legacyApp = h.makeApp({
      validator: new PureTsFlowValidator({ strict: true, allowLegacyPatterns: true }),
    });
    const strictApp = h.makeApp();
    const slug = `legacy-form-${randomUUID().slice(0, 8)}`;
    const legacyDef = formFlow(slug, '\\d+', 'Legacy form');

    const createLegacy = await legacyApp.request('/v1/flows', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ slug, title: 'Legacy form', definition: legacyDef }),
    });
    assert.equal(createLegacy.status, 201, await createLegacy.clone().text());
    const createdBody = await createLegacy.json() as Row;
    const v1Id: string = createdBody.latest_version_id ?? createdBody.version?.id;
    assert.ok(v1Id);

    const pubV1 = await legacyApp.request(`/v1/flows/${slug}/publish`, {
      method: 'POST',
      headers: h.headers,
      body: '{}',
    });
    assert.equal(pubV1.status, 200, await pubV1.clone().text());

    const tokenRes = await strictApp.request(`/v1/flows/${slug}/form-token`, {
      method: 'POST',
      headers: h.headers,
      body: '{}',
    });
    assert.equal(tokenRes.status, 201, await tokenRes.clone().text());
    const { token } = await tokenRes.json() as { token: string };

    const submitOk = await strictApp.request(`/v1/ingress/forms/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { code: '12345' } }),
    });
    assert.equal(submitOk.status, 202, await submitOk.clone().text());
    assert.equal(h.started.length, 1);

    const submitBad = await strictApp.request(`/v1/ingress/forms/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { code: 'abc' } }),
    });
    assert.equal(submitBad.status, 400);

    const newSlug = `new-form-${randomUUID().slice(0, 8)}`;
    const newValidDef = formFlow(newSlug, '^\\d+$', 'New valid form');
    const applyUnchanged = await strictApp.request('/v1/config/apply', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        dry_run: true,
        config: {
          schema: 'archway.flows.config.v1',
          schema_version: '1',
          resources: { flows: [legacyDef, newValidDef] },
        },
      }),
    });
    assert.equal(applyUnchanged.status, 200, await applyUnchanged.clone().text());
    const planJson = await applyUnchanged.json() as Row;
    assert.equal(planJson.ok, true);

    const editedLegacyDef = formFlow(slug, '\\d+', 'Renamed legacy form');
    const applyEdited = await strictApp.request('/v1/config/apply', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        dry_run: true,
        config: {
          schema: 'archway.flows.config.v1',
          schema_version: '1',
          resources: { flows: [editedLegacyDef] },
        },
      }),
    });
    assert.equal(applyEdited.status, 422);
    const applyEditedJson = await applyEdited.json() as Row;
    assert.match(JSON.stringify(applyEditedJson), /`code` must start with \^/);

    const v2Def = formFlow(slug, '^\\d+$', 'Strict v2');
    const createV2 = await strictApp.request(`/v1/flows/${slug}/versions`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ definition: v2Def }),
    });
    assert.equal(createV2.status, 201, await createV2.clone().text());
    const pubV2 = await strictApp.request(`/v1/flows/${slug}/publish`, {
      method: 'POST',
      headers: h.headers,
      body: '{}',
    });
    assert.equal(pubV2.status, 200, await pubV2.clone().text());

    const rollbackV1 = await strictApp.request(`/v1/flows/${slug}/publish`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ flow_version_id: v1Id }),
    });
    assert.equal(rollbackV1.status, 200, await rollbackV1.clone().text());
  } finally {
    await h.close();
  }
});

test('new agent, mcp_tool, and human-input schemas reject unanchored patterns with actionable messages while stored human-input links keep accepting valid answers', async (t) => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const strictApp = h.makeApp();
    const badSchema = {
      type: 'object',
      properties: { code: { type: 'string', pattern: '\\d+' } },
      required: ['code'],
      additionalProperties: false,
    };

    const badAgentSlug = `bad-agent-${randomUUID().slice(0, 8)}`;
    const badAgent = await strictApp.request('/v1/flows', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        slug: badAgentSlug,
        title: 'Bad agent',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: badAgentSlug,
          title: 'Bad agent',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [{ id: 'ai', type: 'agent', instructions: 'Run agent.', allowedTools: ['read'], maxSteps: 2, timeoutMs: 1000, outputSchema: badSchema }],
          edges: [{ from: 'start', port: 'out', to: 'ai' }],
        },
      }),
    });
    assert.equal(badAgent.status, 422);
    assert.match(await badAgent.text(), /`code` must start with \^/);

    const badMcpSlug = `bad-mcp-${randomUUID().slice(0, 8)}`;
    const badMcp = await strictApp.request('/v1/flows', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        slug: badMcpSlug,
        title: 'Bad mcp',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: badMcpSlug,
          title: 'Bad mcp',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: { id: 'start', type: 'mcp_tool', inputSchema: badSchema },
          nodes: [{ id: 'done', type: 'noop' }],
          edges: [{ from: 'start', port: 'out', to: 'done' }],
        },
      }),
    });
    assert.equal(badMcp.status, 422);
    assert.match(await badMcp.text(), /`code` must start with \^/);

    const goodSlug = `human-flow-${randomUUID().slice(0, 8)}`;
    const createGood = await strictApp.request('/v1/flows', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        slug: goodSlug,
        title: 'Good human flow',
        definition: formFlow(goodSlug, '^\\d+$', 'Good human flow'),
      }),
    });
    assert.equal(createGood.status, 201, await createGood.clone().text());
    const goodBody = await createGood.json() as Row;
    const flowId: string = goodBody.id ?? goodBody.flow?.id;
    const versionId: string = goodBody.latest_version_id ?? goodBody.version?.id;
    const runId = randomUUID();
    const workflowId = `wf_${runId}`;
    await withOrgTx(h.pool, h.orgId, async (client) => {
      await client.query(
        `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,trigger_payload_json,status,started_at)
         VALUES ($1,$2,$3,$4,$5,$6,'{}'::jsonb,'waiting',now())`,
        [runId, h.orgId, flowId, versionId, workflowId, `tr_${runId}`],
      );
    });

    const badHumanToken = await strictApp.request(`/v1/runs/${runId}/human-input-token`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ eventName: 'provide_code', inputSchema: badSchema }),
    });
    assert.equal(badHumanToken.status, 400);
    assert.match(await badHumanToken.text(), /`code` must start with \^/);

    const goodHumanToken = await strictApp.request(`/v1/runs/${runId}/human-input-token`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        eventName: 'provide_code',
        inputSchema: { type: 'object', properties: { code: { type: 'string', pattern: '^\\d+$' } }, required: ['code'], additionalProperties: false },
      }),
    });
    assert.equal(goodHumanToken.status, 201, await goodHumanToken.clone().text());
    const { token: mintedToken } = await goodHumanToken.json() as { token: string };

    await withOrgTx(h.pool, h.orgId, async (client) => {
      await client.query(
        `UPDATE fl_state_kv
         SET value_json = jsonb_set(value_json, '{input_schema}', $1::jsonb)
         WHERE namespace = '_human_input_token'`,
        [JSON.stringify(badSchema)],
      );
    });

    const submitStoredHuman = await strictApp.request(`/v1/ingress/human-input/${mintedToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: '12345' }),
    });
    assert.ok(submitStoredHuman.status === 200 || submitStoredHuman.status === 202, await submitStoredHuman.clone().text());
    assert.equal(h.signals.length, 1);
  } finally {
    await h.close();
  }
});

test('stored flows with legacy patterns remain usable as subflows, schedule targets, dry-runs, step tests, and re-published or rolled-forward versions', async (t) => {
  const h = await openHarness(t);
  if (!h) return;
  try {
    const legacyApp = h.makeApp({
      validator: new PureTsFlowValidator({ strict: true, allowLegacyPatterns: true }),
    });
    const strictApp = h.makeApp();
    const relaxedHttpApp = h.makeApp({ strictHttpActivation: false });

    const childSlug = `legacy-child-${randomUUID().slice(0, 8)}`;
    const childV1Def = formFlow(childSlug, '\\d+', 'Legacy child v1');
    const createChildV1 = await legacyApp.request('/v1/flows', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ slug: childSlug, title: 'Legacy child v1', definition: childV1Def }),
    });
    assert.equal(createChildV1.status, 201, await createChildV1.clone().text());
    const childV1Body = await createChildV1.json() as Row;
    const childV1Id: string = childV1Body.latest_version_id ?? childV1Body.version?.id;
    assert.ok(childV1Id);

    const pubChildV1 = await legacyApp.request(`/v1/flows/${childSlug}/publish`, {
      method: 'POST',
      headers: h.headers,
      body: '{}',
    });
    assert.equal(pubChildV1.status, 200, await pubChildV1.clone().text());

    const childV2Def = formFlow(childSlug, '\\d+', 'Legacy child v2');
    const createChildV2 = await legacyApp.request(`/v1/flows/${childSlug}/versions`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ definition: childV2Def }),
    });
    assert.equal(createChildV2.status, 201, await createChildV2.clone().text());
    const childV2Body = await createChildV2.json() as Row;
    const childV2Id: string = childV2Body.id ?? childV2Body.version?.id;
    assert.ok(childV2Id);

    const pubChildV2 = await legacyApp.request(`/v1/flows/${childSlug}/publish`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ flow_version_id: childV2Id }),
    });
    assert.equal(pubChildV2.status, 200, await pubChildV2.clone().text());

    const childDraftDef = formFlow(childSlug, '\\d+', 'Unpublished legacy draft');
    const createChildDraft = await legacyApp.request(`/v1/flows/${childSlug}/versions`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ definition: childDraftDef }),
    });
    assert.equal(createChildDraft.status, 201, await createChildDraft.clone().text());
    const childDraftBody = await createChildDraft.json() as Row;
    const childDraftId: string = childDraftBody.id ?? childDraftBody.version?.id;
    assert.ok(childDraftId);

    const publishUnpublishedDraft = await strictApp.request(`/v1/flows/${childSlug}/publish`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ flow_version_id: childDraftId }),
    });
    assert.equal(publishUnpublishedDraft.status, 422);

    const republishActive = await strictApp.request(`/v1/flows/${childSlug}/publish`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ flow_version_id: childV2Id }),
    });
    assert.equal(republishActive.status, 200, await republishActive.clone().text());

    const rollbackToV1 = await strictApp.request(`/v1/flows/${childSlug}/publish`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ flow_version_id: childV1Id }),
    });
    assert.equal(rollbackToV1.status, 200, await rollbackToV1.clone().text());

    const rollForwardToV2 = await strictApp.request(`/v1/flows/${childSlug}/publish`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ flow_version_id: childV2Id }),
    });
    assert.equal(rollForwardToV2.status, 200, await rollForwardToV2.clone().text());

    const parentSlug = `parent-caller-${randomUUID().slice(0, 8)}`;
    const parentDef: Row = {
      schema: 'archway.flows.definition.v1',
      slug: parentSlug,
      title: 'Parent calling legacy subflow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'call_child', type: 'subflow', flowSlug: childSlug, flowVersionId: childV2Id },
      ],
      edges: [{ from: 'start', port: 'out', to: 'call_child' }],
    };

    const saveParent = await strictApp.request('/v1/flows', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ slug: parentSlug, title: 'Parent calling legacy subflow', definition: parentDef }),
    });
    assert.equal(saveParent.status, 201, await saveParent.clone().text());

    const publishParent = await strictApp.request(`/v1/flows/${parentSlug}/publish`, {
      method: 'POST',
      headers: h.headers,
      body: '{}',
    });
    assert.equal(publishParent.status, 200, await publishParent.clone().text());

    const applyParentAndSchedule = await strictApp.request('/v1/config/apply', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        dry_run: true,
        config: {
          schema: 'archway.flows.config.v1',
          schema_version: '1',
          resources: {
            flows: [parentDef],
            schedules: [
              {
                slug: `sched-${randomUUID().slice(0, 8)}`,
                flowSlug: childSlug,
                cron: '0 3 * * *',
                timezone: 'UTC',
              },
            ],
          },
        },
      }),
    });
    assert.equal(applyParentAndSchedule.status, 200, await applyParentAndSchedule.clone().text());
    const applyJson = await applyParentAndSchedule.json() as Row;
    assert.equal(applyJson.ok, true);

    const dryRunLive = await strictApp.request(`/v1/flows/${childSlug}/simulate`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ triggerPayload: { fields: { code: '12345' } } }),
    });
    assert.equal(dryRunLive.status, 200, await dryRunLive.clone().text());
    const dryRunJson = await dryRunLive.json() as Row;
    assert.equal(dryRunJson.ok, true, JSON.stringify(dryRunJson));

    const testStepStored = await strictApp.request(`/v1/flows/${childSlug}/test-step`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ nodeId: 'done', triggerPayload: { fields: { code: '12345' } } }),
    });
    assert.equal(testStepStored.status, 200, await testStepStored.clone().text());
    const testStepStoredJson = await testStepStored.json() as Row;
    assert.equal(testStepStoredJson.ok, true, JSON.stringify(testStepStoredJson));

    const testStepUnsaved = await strictApp.request(`/v1/flows/${childSlug}/test-step`, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        nodeId: 'done',
        definition: formFlow(childSlug, '\\d+', 'Unsaved legacy edit'),
        triggerPayload: { fields: { code: '12345' } },
      }),
    });
    const testStepUnsavedJson = await testStepUnsaved.json() as Row;
    assert.equal(testStepUnsavedJson.ok, false, JSON.stringify(testStepUnsavedJson));

    const relaxedNewSlug = `relaxed-new-${randomUUID().slice(0, 8)}`;
    const relaxedCreateBad = await relaxedHttpApp.request('/v1/flows', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        slug: relaxedNewSlug,
        title: 'Relaxed new bad',
        definition: formFlow(relaxedNewSlug, '\\d+', 'Relaxed new bad'),
      }),
    });
    assert.equal(relaxedCreateBad.status, 422);
    assert.match(await relaxedCreateBad.text(), /`code` must start with \^/);

    const relaxedApplyUnchanged = await relaxedHttpApp.request('/v1/config/apply', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        dry_run: true,
        config: {
          schema: 'archway.flows.config.v1',
          schema_version: '1',
          resources: {
            flows: [childV2Def],
            schedules: [
              {
                slug: `sched-relaxed-${randomUUID().slice(0, 8)}`,
                flowSlug: childSlug,
                cron: '0 4 * * *',
                timezone: 'UTC',
              },
            ],
          },
        },
      }),
    });
    assert.equal(relaxedApplyUnchanged.status, 200, await relaxedApplyUnchanged.clone().text());

    const unsupportedAgentSlug = `unsupported-agent-${randomUUID().slice(0, 8)}`;
    const unsupportedAgent = await strictApp.request('/v1/flows', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        slug: unsupportedAgentSlug,
        title: 'Unsupported agent schema',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: unsupportedAgentSlug,
          title: 'Unsupported agent schema',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [
            {
              id: 'ai',
              type: 'agent',
              instructions: 'Run agent.',
              allowedTools: ['read'],
              maxSteps: 2,
              timeoutMs: 1000,
              outputSchema: { anyOf: [{ type: 'string' }] },
            },
          ],
          edges: [{ from: 'start', port: 'out', to: 'ai' }],
        },
      }),
    });
    assert.equal(unsupportedAgent.status, 422);
    assert.match(await unsupportedAgent.text(), /Agent outputSchema uses a JSON Schema keyword that Flows does not support\./);
  } finally {
    await h.close();
  }
});
