import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import type { Pool, PoolClient } from 'pg';
import { withOrgTx } from '@archwayai/flows-db';
import {
  PureTsFlowValidator, canonicalizeJson, sha256Hex, evaluateFilter,
  exportFlowsConfig, planApply, scanRawSecrets,
} from '@archwayai/flows-config';
import type { FlowValidatorPort, FlowsConfigResources } from '@archwayai/flows-config';
import { bearer, constantTimeEqual } from './auth.js';
import type { AuthIdentity, AuthResolver } from './auth.js';
import { verifyWebhookSignature } from './webhook-signature.js';

export { createStaticTokenAuthResolver } from './auth.js';
export { signWebhookBody, verifyWebhookSignature } from './webhook-signature.js';
export type { AuthIdentity, AuthResolver } from './auth.js';

export interface StartWorkflowRequest {
  readonly workflowId: string;
  readonly orgId: string;
  readonly flowId: string;
  readonly flowSlug: string;
  readonly flowVersionId: string;
  readonly triggerEventId: string;
  readonly event: Record<string, unknown>;
}
export interface StartWorkflowResult {
  readonly workflowId: string;
  readonly runId: string;
  readonly alreadyExists?: boolean;
}
export interface WorkflowStarter { startWorkflow(req: StartWorkflowRequest): Promise<StartWorkflowResult> }
export interface ApiDependencies {
  readonly pool: Pool;
  readonly authResolver: AuthResolver;
  readonly ingressResolver: (orgSlug: string) => { orgId: string; webhookSecret: string } | null | Promise<{ orgId: string; webhookSecret: string } | null>;
  readonly internalAuthSecret: string;
  readonly workflowStarter: WorkflowStarter;
  readonly validator?: FlowValidatorPort;
  readonly nowSec?: () => number;
}

type ObjectValue = Record<string, unknown>;
type Variables = { identity: AuthIdentity };
const slugPattern = /^[a-z][a-z0-9-]{1,62}$/;
const orgPattern = /^[A-Za-z0-9_-]{1,128}$/;
function object(value: unknown): value is ObjectValue { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
async function jsonBody(request: Request): Promise<unknown> { try { return await request.json(); } catch { return null; } }
function unauthorized() { return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } }); }
function invalid(message: string) { return new Response(JSON.stringify({ ok: false, error: message }), { status: 400, headers: { 'content-type': 'application/json' } }); }

interface FlowRow { id: string; slug: string; title: string; description: string | null; status: string; active_version_id: string | null }
interface VersionRow { id: string; definition_json: ObjectValue; content_sha256: string }
interface SubscriptionRow { id: string; flow_id: string; flow_version_id: string; slug: string; filter_ast: unknown }

async function currentResources(client: PoolClient): Promise<FlowsConfigResources> {
  const flows = await client.query<{ slug: string; definition_json: ObjectValue }>(`SELECT f.slug,v.definition_json FROM fl_flows f JOIN fl_flow_versions v ON v.org_id = f.org_id AND v.id = f.active_version_id WHERE f.status = 'active'`);
  flows.rows.sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  const latest = await client.query<{ snapshot_json: FlowsConfigResources }>('SELECT snapshot_json FROM fl_config_revisions ORDER BY applied_at DESC, id DESC LIMIT 1');
  const snapshot = latest.rows[0]?.snapshot_json;
  const schedules = snapshot?.schedules;
  return Array.isArray(schedules) ? { flows: flows.rows.map((row) => row.definition_json), schedules } : { flows: flows.rows.map((row) => row.definition_json) };
}

async function syncSubscription(client: PoolClient, orgId: string, flowId: string, versionId: string, definition: ObjectValue): Promise<void> {
  if (!object(definition.trigger)) throw new Error('Validated flow has no trigger');
  const trigger = definition.trigger;
  const kind = trigger.type;
  if (typeof kind !== 'string') throw new Error('Validated flow has no trigger type');
  const previous = await client.query<{ id: string; subscription_token_hash: string | null; webhook_secret_ref: string | null }>(
    'SELECT id,subscription_token_hash,webhook_secret_ref FROM fl_trigger_subscriptions WHERE flow_id=$1 AND trigger_kind=$2 AND schedule_id IS NULL AND enabled ORDER BY created_at,id LIMIT 1 FOR UPDATE', [flowId, kind]);
  const old = previous.rows[0];
  await client.query('UPDATE fl_trigger_subscriptions SET enabled = FALSE, subscription_token_hash = CASE WHEN id=$2 THEN NULL ELSE subscription_token_hash END, updated_at = now() WHERE flow_id = $1', [flowId, old?.id ?? null]);
  await client.query(`INSERT INTO fl_trigger_subscriptions (id, org_id, flow_id, flow_version_id, trigger_kind, event_name, filter_ast, subscription_token_hash, webhook_secret_ref, enabled) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE)`,
    [randomUUID(), orgId, flowId, versionId, kind, typeof trigger.eventName === 'string' ? trigger.eventName : null, trigger.filter === undefined ? null : JSON.stringify(trigger.filter), old?.subscription_token_hash ?? null, old?.webhook_secret_ref ?? null]);
}

async function syncSchedules(client: PoolClient, orgId: string, schedules: NonNullable<FlowsConfigResources['schedules']>): Promise<void> {
  for (const schedule of schedules) {
    const flow = await client.query<{ id: string; active_version_id: string }>("SELECT id,active_version_id FROM fl_flows WHERE slug=$1 AND status='active'", [schedule.flowSlug]);
    if (!flow.rows[0]?.active_version_id) throw new Error('Schedule references an unpublished flow');
    await client.query("INSERT INTO fl_trigger_subscriptions (id,org_id,flow_id,flow_version_id,trigger_kind,schedule_id,enabled) VALUES ($1,$2,$3,$4,'schedule',$5,$6)", [randomUUID(), orgId, flow.rows[0].id, flow.rows[0].active_version_id, schedule.slug, schedule.enabled !== false]);
  }
}

async function publishDefinition(client: PoolClient, orgId: string, actorId: string, definition: ObjectValue): Promise<void> {
  const slug = definition.slug;
  const title = definition.title;
  if (typeof slug !== 'string' || typeof title !== 'string') throw new Error('Validated flow has no slug or title');
  const existing = await client.query<FlowRow>('SELECT id, slug, title, description, status, active_version_id FROM fl_flows WHERE slug = $1 FOR UPDATE', [slug]);
  const flowId = existing.rows[0]?.id ?? randomUUID();
  const description = typeof definition.description === 'string' ? definition.description : null;
  if (existing.rows.length === 0) {
    await client.query(`INSERT INTO fl_flows (id, org_id, slug, title, description, status) VALUES ($1,$2,$3,$4,$5,'draft')`, [flowId, orgId, slug, title, description]);
  }
  const hash = sha256Hex(canonicalizeJson(definition));
  const active = existing.rows[0]?.active_version_id;
  const previous = active ? await client.query<VersionRow>('SELECT id, definition_json, content_sha256 FROM fl_flow_versions WHERE id = $1', [active]) : null;
  let versionId = previous?.rows[0]?.content_sha256 === hash ? active : undefined;
  if (!versionId) {
    versionId = randomUUID();
    await client.query(`INSERT INTO fl_flow_versions (id, org_id, flow_id, version_num, definition_json, content_sha256, schema_pins_json, published_by) VALUES ($1,$2,$3,(SELECT COALESCE(MAX(version_num),0)+1 FROM fl_flow_versions WHERE flow_id=$3),$4,$5,$6,$7)`, [versionId, orgId, flowId, JSON.stringify(definition), hash, '{}', actorId]);
  }
  await client.query(`UPDATE fl_flows SET title=$2, description=$3, status='active', active_version_id=$4, updated_at=now() WHERE id=$1`, [flowId, title, description, versionId]);
  await syncSubscription(client, orgId, flowId, versionId, definition);
}

function internalAuthentication(secret: string, authorization: string | undefined, signature: string | undefined, rawBody: Buffer): 'bearer' | 'signature' | null {
  if (!secret) return null;
  const token = bearer(authorization);
  if (token && constantTimeEqual(token, secret)) return 'bearer';
  if (!signature) return null;
  const match = /^(?:sha256=)?([0-9a-f]{64})$/i.exec(signature);
  if (!match?.[1]) return null;
  const received = Buffer.from(match[1], 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return received.length === expected.length && timingSafeEqual(received, expected) ? 'signature' : null;
}

export function createApp(deps: ApiDependencies): Hono<{ Variables: Variables }> {
  const app = new Hono<{ Variables: Variables }>();
  const validator = deps.validator ?? new PureTsFlowValidator();
  app.get('/healthz', (c) => c.json({ ok: true, status: 'ok' }));
  app.get('/readyz', async (c) => {
    try { await deps.pool.query('SELECT 1'); return c.json({ ok: true, db: 'ok' }); }
    catch { return c.json({ ok: false, db: 'error' }, 503); }
  });
  app.use('/v1/*', async (c, next) => {
    if (c.req.path.startsWith('/v1/ingress/')) return next();
    const token = bearer(c.req.header('authorization'));
    const identity = token ? await deps.authResolver(token) : null;
    if (!identity || !orgPattern.test(identity.orgId)) return unauthorized();
    c.set('identity', identity);
    return next();
  });
  app.get('/v1/flows', async (c) => {
    const result = await withOrgTx(deps.pool, c.get('identity').orgId, (client) => client.query<FlowRow>('SELECT id, slug, title, description, status, active_version_id FROM fl_flows ORDER BY slug'));
    return c.json({ flows: result.rows });
  });
  app.get('/v1/flows/:slug', async (c) => {
    const result = await withOrgTx(deps.pool, c.get('identity').orgId, (client) => client.query<FlowRow>('SELECT id,slug,title,description,status,active_version_id FROM fl_flows WHERE slug=$1', [c.req.param('slug')]));
    return result.rows[0] ? c.json(result.rows[0]) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  app.post('/v1/flows', async (c) => {
    const body = await jsonBody(c.req.raw);
    if (!object(body) || scanRawSecrets(body).length > 0 || typeof body.slug !== 'string' || !slugPattern.test(body.slug) || !nonempty(body.title) || body.title.length > 160 || (body.description !== undefined && (typeof body.description !== 'string' || body.description.length > 1000))) return invalid('Invalid flow');
    const identity = c.get('identity');
    const result = await withOrgTx(deps.pool, identity.orgId, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
      return client.query<FlowRow>(`INSERT INTO fl_flows (id, org_id, slug, title, description, status) VALUES ($1,$2,$3,$4,$5,'draft') RETURNING id,slug,title,description,status,active_version_id`, [randomUUID(), identity.orgId, body.slug, body.title, body.description ?? null]);
    });
    return c.json(result.rows[0], 201);
  });
  app.post('/v1/flows/:slug/versions', async (c) => {
    const input = await jsonBody(c.req.raw);
    const definition = object(input) && 'definition' in input ? input.definition : input;
    const secrets = scanRawSecrets(definition);
    if (secrets.length) return c.json({ ok: false, findings: secrets.map((finding) => ({ ...finding, severity: 'error', rule: 'R10_NO_RAW_SECRETS' })) }, 422);
    const result = validator.validateFlow(definition);
    if (!result.ok) return c.json(result, 422);
    if (!object(definition) || definition.slug !== c.req.param('slug')) return invalid('Flow slug mismatch');
    const identity = c.get('identity');
    const version = await withOrgTx(deps.pool, identity.orgId, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
      const flow = await client.query<FlowRow>('SELECT id,slug,title,description,status,active_version_id FROM fl_flows WHERE slug=$1 FOR UPDATE', [c.req.param('slug')]);
      if (!flow.rows[0]) return null;
      const inserted = await client.query<VersionRow>(`INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,schema_pins_json,published_by) VALUES ($1,$2,$3,(SELECT COALESCE(MAX(version_num),0)+1 FROM fl_flow_versions WHERE flow_id=$3),$4,$5,$6,$7) RETURNING id,definition_json,content_sha256`, [randomUUID(), identity.orgId, flow.rows[0].id, JSON.stringify(definition), sha256Hex(canonicalizeJson(definition)), '{}', identity.actorId]);
      return inserted.rows[0];
    });
    return version ? c.json(version, 201) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  app.post('/v1/flows/:slug/publish', async (c) => {
    const text = await c.req.text();
    let body: unknown;
    try { body = text.trim() ? JSON.parse(text) : {}; } catch { return invalid('Invalid JSON'); }
    if (!object(body)) return invalid('Invalid publish request');
    if ((body.flow_version_id !== undefined && !nonempty(body.flow_version_id)) ||
        (body.version_id !== undefined && !nonempty(body.version_id)) ||
        (body.flow_version_id !== undefined && body.version_id !== undefined && body.flow_version_id !== body.version_id)) return invalid('Invalid version ID');
    const requestedVersion = object(body) && typeof body.flow_version_id === 'string' ? body.flow_version_id : object(body) && typeof body.version_id === 'string' ? body.version_id : null;
    const identity = c.get('identity');
    const result = await withOrgTx(deps.pool, identity.orgId, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
      const flow = await client.query<FlowRow>('SELECT id,slug,title,description,status,active_version_id FROM fl_flows WHERE slug=$1 FOR UPDATE', [c.req.param('slug')]);
      if (!flow.rows[0]) return null;
      const versions = await client.query<VersionRow>('SELECT id,definition_json,content_sha256 FROM fl_flow_versions WHERE flow_id=$1 AND ($2::text IS NULL OR id=$2) ORDER BY version_num DESC LIMIT 1', [flow.rows[0].id, requestedVersion]);
      const version = versions.rows[0];
      if (!version) return null;
      const secrets = scanRawSecrets(version.definition_json);
      if (secrets.length) return { findings: { ok: false, findings: secrets.map((finding) => ({ ...finding, severity: 'error', rule: 'R10_NO_RAW_SECRETS' })) } };
      const findings = validator.validateFlow(version.definition_json);
      if (!findings.ok) return { findings };
      await client.query(`UPDATE fl_flows SET active_version_id=$2,status='active',updated_at=now() WHERE id=$1`, [flow.rows[0].id, version.id]);
      await syncSubscription(client, identity.orgId, flow.rows[0].id, version.id, version.definition_json);
      const current = await currentResources(client);
      await syncSchedules(client, identity.orgId, (current.schedules ?? []).filter((schedule) => schedule.flowSlug === flow.rows[0]?.slug));
      return { ok: true, flow_version_id: version.id };
    });
    if (!result) return c.json({ ok: false, error: 'not_found' }, 404);
    if ('findings' in result) return c.json(result.findings, 422);
    return c.json(result);
  });
  app.get('/v1/config/export', async (c) => {
    const orgId = c.get('identity').orgId;
    const resources = await withOrgTx(deps.pool, orgId, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [orgId]);
      return currentResources(client);
    });
    return c.json(exportFlowsConfig(resources));
  });
  const configHandler = (apply: boolean) => async (c: import('hono').Context<{ Variables: Variables }>) => {
    const body = await jsonBody(c.req.raw);
    if (!object(body)) return invalid('Invalid configuration request');
    if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') return invalid('dry_run must be boolean');
    if (body.prune !== undefined && typeof body.prune !== 'boolean') return invalid('prune must be boolean');
    if (body.expected_revision !== undefined && typeof body.expected_revision !== 'string') return invalid('expected_revision must be a string');
    const desired = 'config' in body ? body.config : body;
    const identity = c.get('identity');
    const dryRun = !apply || body.dry_run !== false;
    const result = await withOrgTx(deps.pool, identity.orgId, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
      const current = await currentResources(client);
      const plan = planApply(current, desired, { dryRun, prune: body.prune === true, expectedRevision: typeof body.expected_revision === 'string' ? body.expected_revision : undefined, validator });
      if (!plan.ok || dryRun || !plan.has_changes) return plan;
      for (const flow of plan.effective_resources.flows) {
        if (!object(flow)) throw new Error('Invalid effective flow');
        await publishDefinition(client, identity.orgId, identity.actorId, flow);
      }
      await syncSchedules(client, identity.orgId, plan.effective_resources.schedules ?? []);
      if (body.prune === true) {
        const slugs = plan.effective_resources.flows.map((flow) => { if (!object(flow) || typeof flow.slug !== 'string') throw new Error('Invalid effective flow slug'); return flow.slug; });
        await client.query(`UPDATE fl_trigger_subscriptions SET enabled=FALSE,updated_at=now() WHERE flow_id IN (SELECT id FROM fl_flows WHERE NOT (slug = ANY($1::text[])))`, [slugs]);
        await client.query(`UPDATE fl_flows SET status='inactive',updated_at=now() WHERE status='active' AND NOT (slug = ANY($1::text[]))`, [slugs]);
      }
      await client.query(`INSERT INTO fl_config_revisions (id,org_id,revision,plan_hash,content_sha256,snapshot_json,applied_by,applied_at) VALUES ($1,$2,$3,$4,$5,$6,$7,GREATEST(clock_timestamp(),COALESCE((SELECT MAX(applied_at) + interval '1 microsecond' FROM fl_config_revisions),'-infinity'::timestamptz)))`, [randomUUID(), identity.orgId, plan.after_revision, plan.plan_hash, plan.after_content_sha256, JSON.stringify(plan.effective_resources), identity.actorId]);
      return plan;
    });
    if (!result.ok) return c.json(result, result.conflict ? 409 : 422);
    return c.json(result);
  };
  app.post('/v1/config/plan', configHandler(false));
  app.post('/v1/config/apply', configHandler(true));

  app.post('/v1/ingress/connections/:orgSlug', async (c) => {
    const rawBody = Buffer.from(await c.req.arrayBuffer());
    const ingress = await deps.ingressResolver(c.req.param('orgSlug'));
    if (!ingress || !orgPattern.test(ingress.orgId) || !verifyWebhookSignature(rawBody, c.req.header('x-archway-signature'), ingress.webhookSecret, { nowSec: deps.nowSec?.() })) return unauthorized();
    let event: unknown;
    try { event = JSON.parse(rawBody.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    if (!object(event) || !nonempty(event.event_id) || !nonempty(event.event_name)) return invalid('Invalid event');
    const eventId = event.event_id;
    const eventName = event.event_name;
    const subscriptions = await withOrgTx(deps.pool, ingress.orgId, (client) => client.query<SubscriptionRow>(`SELECT s.id,s.flow_id,s.flow_version_id,f.slug,s.filter_ast FROM fl_trigger_subscriptions s JOIN fl_flows f ON f.org_id=s.org_id AND f.id=s.flow_id AND f.active_version_id=s.flow_version_id WHERE s.enabled=TRUE AND s.trigger_kind='connections_event' AND s.event_name=$1 AND f.status='active' ORDER BY f.slug,s.id`, [eventName]));
    const started: Array<{ flow_slug: string; workflow_id: string; run_id: string }> = [];
    const duplicates: Array<{ flow_slug: string; workflow_id: string }> = [];
    for (const subscription of subscriptions.rows) {
      let matches = false;
      try { matches = subscription.filter_ast === null || evaluateFilter(subscription.filter_ast, event); } catch { matches = false; }
      if (!matches) continue;
      const workflowId = `${ingress.orgId}:${subscription.slug}:${eventId}`;
      const outcome = await withOrgTx(deps.pool, ingress.orgId, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-workflow:' || $1, 0))", [workflowId]);
        const activeFlow = await client.query("SELECT id FROM fl_flows WHERE id=$1 AND active_version_id=$2 AND status='active' FOR SHARE", [subscription.flow_id, subscription.flow_version_id]);
        if (!activeFlow.rows[0]) return { kind: 'skipped' as const };
        const activeSubscription = await client.query("SELECT id FROM fl_trigger_subscriptions WHERE id=$1 AND enabled=TRUE FOR SHARE", [subscription.id]);
        if (!activeSubscription.rows[0]) return { kind: 'skipped' as const };
        const existing = await client.query<{ run_id: string }>('SELECT run_id FROM fl_runs WHERE workflow_id=$1', [workflowId]);
        if (existing.rows[0]) return { kind: 'duplicate' as const };
        const run = await deps.workflowStarter.startWorkflow({ workflowId, orgId: ingress.orgId, flowId: subscription.flow_id, flowSlug: subscription.slug, flowVersionId: subscription.flow_version_id, triggerEventId: eventId, event });
        if (run.workflowId !== workflowId || !nonempty(run.runId)) throw new Error('Invalid workflow starter result');
        await client.query(`INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id) VALUES ($1,$2,$3,$4,$5,$6,'running',$7)`, [randomUUID(), ingress.orgId, subscription.flow_id, subscription.flow_version_id, workflowId, run.runId, eventId]);
        return run.alreadyExists ? { kind: 'duplicate' as const } : { kind: 'started' as const, runId: run.runId };
      });
      if (outcome.kind === 'duplicate') duplicates.push({ flow_slug: subscription.slug, workflow_id: workflowId });
      else if (outcome.kind === 'started') started.push({ flow_slug: subscription.slug, workflow_id: workflowId, run_id: outcome.runId });
    }
    return c.json({ status: started.length ? 'accepted' : duplicates.length ? 'duplicate' : 'ignored', event_id: eventId, started, duplicates }, 202);
  });

  app.get('/v1/runs', async (c) => {
    const flow = c.req.query('flow');
    const status = c.req.query('status');
    const limitText = c.req.query('limit');
    const limit = limitText === undefined ? 50 : Number(limitText);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return invalid('Invalid limit');
    const result = await withOrgTx(deps.pool, c.get('identity').orgId, (client) => client.query(`SELECT r.*,f.slug AS flow_slug FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id WHERE ($1::text IS NULL OR f.slug=$1) AND ($2::text IS NULL OR r.status=$2) ORDER BY r.started_at DESC,r.id DESC LIMIT $3`, [flow ?? null, status ?? null, limit]));
    return c.json({ runs: result.rows });
  });
  app.get('/v1/runs/:runId', async (c) => {
    const result = await withOrgTx(deps.pool, c.get('identity').orgId, (client) => client.query('SELECT * FROM fl_runs WHERE id=$1 OR run_id=$1 LIMIT 1', [c.req.param('runId')]));
    return result.rows[0] ? c.json(result.rows[0]) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  app.get('/v1/runs/:runId/steps', async (c) => {
    const result = await withOrgTx(deps.pool, c.get('identity').orgId, async (client) => {
      const run = await client.query<{ id: string }>('SELECT id FROM fl_runs WHERE id=$1 OR run_id=$1 LIMIT 1', [c.req.param('runId')]);
      if (!run.rows[0]) return null;
      return client.query('SELECT * FROM fl_run_steps WHERE run_record_id=$1 ORDER BY started_at,node_id,attempt', [run.rows[0].id]);
    });
    return result ? c.json({ steps: result.rows }) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  app.post('/internal/runs/:runId/steps', async (c) => {
    const rawBody = Buffer.from(await c.req.arrayBuffer());
    const authentication = internalAuthentication(deps.internalAuthSecret, c.req.header('authorization'), c.req.header('x-archway-internal-signature'), rawBody);
    if (!authentication) return unauthorized();
    let body: unknown;
    try { body = JSON.parse(rawBody.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    if (!object(body) || scanRawSecrets(body).length > 0) return invalid('Invalid step');
    const orgHeader = c.req.header('x-archway-org-id');
    if (authentication === 'signature' && (typeof body.org_id !== 'string' || body.run_id !== c.req.param('runId') || (orgHeader !== undefined && orgHeader !== body.org_id))) return unauthorized();
    const orgId = body.org_id ?? orgHeader;
    if (typeof orgId !== 'string' || !orgPattern.test(orgId) || !nonempty(body.node_id) || !nonempty(body.status)) return invalid('Invalid step');
    const attempt = body.attempt ?? 1;
    if (!Number.isSafeInteger(attempt) || typeof attempt !== 'number' || attempt < 1) return invalid('Invalid attempt');
    const result = await withOrgTx(deps.pool, orgId, async (client) => {
      const run = await client.query<{ id: string }>('SELECT id FROM fl_runs WHERE id=$1 OR run_id=$1 LIMIT 1', [c.req.param('runId')]);
      if (!run.rows[0]) return null;
      const step = await client.query(`INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,input_sha256,output_sha256,output_blob_ref,output_json,ledger_action_id,ledger_receipt_id,duration_ms,error_summary,started_at,finished_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,COALESCE($15::timestamptz,now()),$16) ON CONFLICT (org_id,run_record_id,node_id,attempt) DO UPDATE SET status=EXCLUDED.status,input_sha256=EXCLUDED.input_sha256,output_sha256=EXCLUDED.output_sha256,output_blob_ref=EXCLUDED.output_blob_ref,output_json=EXCLUDED.output_json,ledger_action_id=EXCLUDED.ledger_action_id,ledger_receipt_id=EXCLUDED.ledger_receipt_id,duration_ms=EXCLUDED.duration_ms,error_summary=EXCLUDED.error_summary,finished_at=EXCLUDED.finished_at RETURNING *`, [randomUUID(), orgId, run.rows[0].id, body.node_id, attempt, body.status, body.input_sha256 ?? null, body.output_sha256 ?? null, body.output_blob_ref ?? null, body.output_json === undefined ? null : JSON.stringify(body.output_json), body.ledger_action_id ?? null, body.ledger_receipt_id ?? null, body.duration_ms ?? null, body.error_summary ?? null, body.started_at ?? null, body.finished_at ?? null]);
      if (body.run_status !== undefined || body.run_finished_at !== undefined || body.run_error_summary !== undefined) await client.query('UPDATE fl_runs SET status=COALESCE($2,status),finished_at=COALESCE($3::timestamptz,finished_at),error_summary=COALESCE($4,error_summary) WHERE id=$1', [run.rows[0].id, body.run_status ?? null, body.run_finished_at ?? (body.run_status !== undefined ? body.finished_at : null) ?? null, body.run_error_summary ?? (body.run_status !== undefined ? body.error_summary : null) ?? null]);
      return step.rows[0];
    });
    return result ? c.json(result) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  return app;
}
