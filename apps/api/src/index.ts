import { randomBytes, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Pool, PoolClient } from 'pg';
import { lookupSubscriptionByTokenHash, withOrgTx } from '@archwayai/flows-db';
import {
  PureTsFlowValidator, canonicalizeJson, sha256Hex, evaluateFilter,
  exportFlowsConfig, planApply, scanRawSecrets, simulateFlowDryRun, SECRET_REF_RE,
} from '@archwayai/flows-config';
import type { FlowDefinition, FlowValidatorPort, FlowsConfigResources } from '@archwayai/flows-config';
import {
  COPILOT_PROFILE_RE,
  createEstateExtensionRegistry,
  generateSchemaLockedFlowDraft,
  handleFlowMcpJsonRpc,
  type ConsoleAuthSuccess,
  type CopilotProvider,
  type ExtensionRegistry,
  type PinnedConnectToolDescriptor,
  type PublishedFlowRecord,
} from '@archwayai/flows-extensions';
import { bearer } from './auth.js';
import type { AuthIdentity, AuthResolver } from './auth.js';
import { verifyWebhookSignature, verifyWebhookSignatureDetailed, verifyInternalSignature } from './webhook-signature.js';
import { TenantRateLimiter } from './rate-limit.js';
import {
  DEFAULT_ORG_QUOTA,
  QuotaExceededError,
  acquireQuotaLock,
  canAdminWrite,
  canAuthor,
  canExportAudit,
  consumeRunQuota,
  decodeAuditCursor,
  formatAuditNdjson,
  isValidRfc3339,
  queryAuditLog,
  readOrgQuota,
  readUsageSummary,
  recordAuditEvent,
  recordStepUsage,
  refundRunQuota,
  validateQuotaUpdate,
  type OrgQuota,
} from './governance.js';
export { TenantRateLimiter, type TenantRateLimiterOptions, type RateLimitDecision } from './rate-limit.js';
export { DEFAULT_ORG_QUOTA, HARD_MAX_QUOTA, QuotaExceededError, type OrgQuota, type QuotaMetric } from './governance.js';

import { HttpWorkflowStarter, WorkflowBridgeError, type HttpWorkflowStarterOptions } from './starter-http.js';
export { HttpWorkflowStarter, WorkflowBridgeError, type HttpWorkflowStarterOptions };
export { createStaticTokenAuthResolver, createConsoleJwtAuthResolver } from './auth.js';
export { signWebhookBody, verifyWebhookSignature, signInternalRequest, verifyInternalSignature } from './webhook-signature.js';
export type { AuthIdentity, AuthFailure, AuthResolution, AuthResolver } from './auth.js';

export interface StartWorkflowRequest {
  readonly workflowId: string;
  readonly orgId: string;
  readonly flowId: string;
  readonly flowSlug: string;
  readonly flowVersionId: string;
  readonly runRecordId?: string;
  readonly definition?: Record<string, unknown>;
  readonly subflows?: Record<string, Record<string, unknown>>;
  readonly triggerEventId: string;
  readonly event: Record<string, unknown>;
  readonly personKey?: string;
  readonly cancelOnWithdrawal?: boolean;
  readonly replay?: { readonly startFromNodeId: string; readonly seededSteps: Record<string, unknown>; readonly overrideNonIdempotent: boolean };
}
export interface StartWorkflowResult {
  readonly workflowId: string;
  readonly runId: string;
  readonly alreadyExists?: boolean;
}
export interface SyncScheduleRequest { readonly orgId: string; readonly scheduleId: string; readonly subflows?: Record<string, Record<string, unknown>>; readonly [key: string]: unknown }
export interface ConsentWithdrawalSignalRequest { readonly orgId: string; readonly workflowId: string; readonly personKey: string; readonly eventId: string; readonly reason?: string }
export interface SyncWebhookResult {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly workflowId?: string;
  readonly runId?: string;
  readonly alreadyExists?: boolean;
  readonly runStatus?: string;
  readonly output?: unknown;
  readonly [key: string]: unknown;
}
export interface PollSourceItem {
  readonly key: string;
  readonly payload: Record<string, unknown>;
}
export interface PollSourceBatch {
  readonly items: readonly PollSourceItem[];
  readonly nextCursor?: string;
}
export type PollSourceAdapter = (params: {
  readonly orgId: string;
  readonly flowSlug: string;
  readonly cursor: string | null;
  readonly definition: Record<string, unknown>;
}) => PollSourceBatch | Promise<PollSourceBatch>;
export type LedgerDecision = 'approved' | 'declined' | 'cancelled' | 'expired';
export interface DecisionSignalRequest {
  readonly workflowId: string;
  readonly orgId: string;
  readonly actionId: string;
  readonly decision: LedgerDecision;
  readonly warrantToken?: string;
  readonly decidedAt?: string;
  readonly reason?: string;
}
export interface WorkflowStarter {
  signalDecision?(req: DecisionSignalRequest): Promise<void>;
  startWorkflow(req: StartWorkflowRequest): Promise<StartWorkflowResult>;
  syncSchedule?(req: SyncScheduleRequest): Promise<void>;
  deleteSchedule?(orgId: string, scheduleId: string): Promise<void>;
  signalConsentWithdrawal?(req: ConsentWithdrawalSignalRequest): Promise<void>;
  startSyncWebhook?(req: StartWorkflowRequest & { readonly timeoutMs?: number }): Promise<SyncWebhookResult>;
}
export interface ApiDependencies {
  readonly pool: Pool;
  readonly extensionRegistry?: ExtensionRegistry;
  readonly authResolver: AuthResolver;
  readonly ingressResolver: (orgSlug: string) => { orgId: string; webhookSecret: string } | null | Promise<{ orgId: string; webhookSecret: string } | null>;
  readonly ledgerWebhookResolver?: (orgSlug: string) => { orgId: string; webhookSecret: string } | null | Promise<{ orgId: string; webhookSecret: string } | null>;
  readonly ingressRateLimiter?: TenantRateLimiter;
  readonly internalAuthSecret: string;
  readonly workflowStarter: WorkflowStarter;
  readonly validator?: FlowValidatorPort;
  readonly nowSec?: () => number;
  readonly webhookSecretResolver?: (ref: string, orgId: string) => string | null | Promise<string | null>;
  readonly pollSource?: PollSourceAdapter;
  readonly quotaCeiling?: Partial<OrgQuota>;
  readonly copilotProvider?: CopilotProvider;
  readonly ssePollIntervalMs?: number;
  readonly sseHeartbeatMs?: number;
  readonly sseMaxDurationMs?: number;
  readonly sseMaxStreamsPerOrg?: number;
  readonly sseMaxTotalStreams?: number;
}

type ObjectValue = Record<string, unknown>;
type Variables = { identity: AuthIdentity };
const slugPattern = /^[a-z][a-z0-9-]{1,62}$/;
const orgPattern = /^[A-Za-z0-9_-]{1,128}$/;
function object(value: unknown): value is ObjectValue { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
function personKey(event: ObjectValue): string | undefined {
  const identity = object(event.identity) ? event.identity : {};
  const payload = object(event.payload) ? event.payload : {};
  for (const source of [event, identity, payload]) {
    for (const key of ['person_key', 'personKey', 'userId', 'user_id', 'anonymousId', 'anonymous_id']) {
      if (nonempty(source[key])) return (source[key] as string).trim();
    }
  }
  return undefined;
}
function cancelOnWithdrawal(definition: ObjectValue): boolean { return object(definition.tenant) && object(definition.tenant.consentPolicy) && definition.tenant.consentPolicy.cancelOnWithdrawal === true; }
function normalizedRunStatus(status: unknown): string {
  if (status === undefined) return 'running';
  return typeof status === 'string' && ['queued', 'running', 'waiting', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'timed_out'].includes(status) ? status : 'failed';
}
const SCHEDULE_OUTBOX_NAMESPACE = '_schedule_outbox';
const SCHEDULE_OUTBOX_LEASE_NAMESPACE = '_schedule_outbox_lease';
const PIN_CLEARED_MARKER = '__archwayPinCleared';
function normalizeStepRow(row: ObjectValue): ObjectValue {
  const clean = Object.hasOwn(row, 'is_new') ? (({ is_new: _ignored, ...rest }) => rest)(row) : row;
  if (typeof clean.duration_ms === 'string' && /^-?\d+$/.test(clean.duration_ms)) {
    const parsed = Number(clean.duration_ms);
    if (Number.isSafeInteger(parsed)) return { ...clean, duration_ms: parsed };
  }
  return clean;
}
function isPinCleared(value: unknown): boolean {
  return object(value) && value[PIN_CLEARED_MARKER] === true && Object.keys(value).length === 1;
}
function applyStoredPins(
  definition: ObjectValue | undefined,
  rows: ReadonlyArray<{ node_id: string; payload_json: unknown }>,
): { definition: ObjectValue | undefined; pinData: ObjectValue } {
  const embedded = definition && object(definition.pinData) ? { ...definition.pinData } : {};
  const merged: ObjectValue = { ...embedded };
  for (const row of rows) {
    if (isPinCleared(row.payload_json)) {
      delete merged[row.node_id];
      delete embedded[row.node_id];
    } else {
      merged[row.node_id] = row.payload_json;
    }
  }
  const cleanDefinition = definition
    ? (object(definition.pinData) ? { ...definition, pinData: embedded } : definition)
    : undefined;
  return { definition: cleanDefinition, pinData: merged };
}
async function resolveSubflowSnapshots(
  client: PoolClient,
  definition: ObjectValue,
  depth = 0,
  resolved: Record<string, ObjectValue> = {},
): Promise<Record<string, ObjectValue>> {
  if (depth >= 8) return resolved;
  const pending: ObjectValue[] = [];
  const collectNodes = (nodes: unknown) => {
    if (!Array.isArray(nodes)) return;
    for (const raw of nodes) {
      if (!object(raw)) continue;
      pending.push(raw);
      if (raw.type === 'for_each') {
        if (Array.isArray(raw.body)) collectNodes(raw.body);
        else if (object(raw.body) && Array.isArray(raw.body.nodes)) collectNodes(raw.body.nodes);
      } else if (raw.type === 'subflow' && object(raw.definition)) {
        collectNodes(raw.definition.nodes);
      }
    }
  };
  collectNodes(definition.nodes);
  for (const node of pending) {
    if (node.type !== 'subflow' || object(node.definition)) continue;
    const slug = typeof node.flowSlug === 'string' ? node.flowSlug : typeof node.slug === 'string' ? node.slug : null;
    const versionId = typeof node.flowVersionId === 'string' ? node.flowVersionId : null;
    if (!slug || !versionId) continue;
    const key = `${slug}:${versionId}`;
    if (Object.hasOwn(resolved, key)) continue;
    const row = await client.query<{ definition_json: ObjectValue }>(
      'SELECT v.definition_json FROM fl_flow_versions v JOIN fl_flows f ON f.org_id=v.org_id AND f.id=v.flow_id WHERE f.slug=$1 AND v.id=$2',
      [slug, versionId],
    );
    const snapshot = row.rows[0]?.definition_json;
    if (snapshot && object(snapshot)) {
      resolved[key] = snapshot;
      await resolveSubflowSnapshots(client, snapshot, depth + 1, resolved);
    }
  }
  return resolved;
}
async function enqueueScheduleOutbox(client: PoolClient, orgId: string, ops: ScheduleSyncPlan): Promise<void> {
  for (const req of ops.toSync) {
    const key = req.scheduleId;
    await client.query(
      'INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,$2,$3,$4,NULL) ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()',
      [orgId, SCHEDULE_OUTBOX_NAMESPACE, key, JSON.stringify({ op: 'sync', request: req })],
    );
  }
  for (const scheduleId of ops.toDelete) {
    await client.query(
      'INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,$2,$3,$4,NULL) ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()',
      [orgId, SCHEDULE_OUTBOX_NAMESPACE, scheduleId, JSON.stringify({ op: 'delete', scheduleId })],
    );
  }
}
async function jsonBody(request: Request): Promise<unknown> { try { return await request.json(); } catch { return null; } }
function unauthorized() { return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } }); }
function invalid(message: string) { return new Response(JSON.stringify({ ok: false, error: message }), { status: 400, headers: { 'content-type': 'application/json' } }); }
function quotaExceededResponse(
  error: QuotaExceededError,
  options?: { redactDetails?: boolean; extra?: Record<string, unknown> },
): Response {
  const payload = options?.redactDetails
    ? { ok: false, error: 'quota_exceeded' }
    : { ok: false, error: 'quota_exceeded', metric: error.metric, limit: error.limit, current: error.current, ...(options?.extra ?? {}) };
  return new Response(
    JSON.stringify(payload),
    { status: 429, headers: { 'content-type': 'application/json', 'Retry-After': '60' } },
  );
}
function isConfirmedNotStarted(error: unknown): boolean {
  if (error instanceof WorkflowBridgeError) return error.confirmedNotStarted;
  if (object(error) && typeof error.confirmedNotStarted === 'boolean') return error.confirmedNotStarted;
  return false;
}
function isConfirmedStarted(error: unknown): boolean {
  if (error instanceof WorkflowBridgeError) return error.confirmedStarted;
  if (object(error) && typeof error.confirmedStarted === 'boolean') return error.confirmedStarted;
  return false;
}
async function markRunUncertainStart(client: PoolClient, runRecordId: string, attemptRunId: string): Promise<void> {
  await client.query(
    "UPDATE fl_runs SET error_summary='uncertain_start',lease_expires_at=NULL WHERE id=$1 AND status='pending' AND run_id=$2",
    [runRecordId, attemptRunId],
  );
}
async function markRunConfirmedStartedUnrecorded(client: PoolClient, runRecordId: string, attemptRunId: string): Promise<void> {
  await client.query(
    "UPDATE fl_runs SET status='running',error_summary='confirmed_started_unrecorded',lease_expires_at=NULL WHERE id=$1 AND status='pending' AND run_id=$2",
    [runRecordId, attemptRunId],
  );
}
async function markRunStartFailedAndRefund(
  client: PoolClient,
  orgId: string,
  runRecordId: string,
  attemptRunId: string,
  summary: string,
  fallbackNowSec: number,
): Promise<boolean> {
  const updated = await client.query<{ started_sec?: number | string | null }>(
    "UPDATE fl_runs SET status='start_failed',finished_at=now(),lease_expires_at=NULL,error_summary=$3 WHERE id=$1 AND status='pending' AND run_id=$2 AND error_summary IS DISTINCT FROM 'uncertain_in_flight' RETURNING FLOOR(EXTRACT(EPOCH FROM started_at))::bigint AS started_sec",
    [runRecordId, attemptRunId, summary],
  );
  const row = updated.rows[0];
  if (!row) return false;
  const raw = row.started_sec;
  const startedSec =
    typeof raw === 'number' && Number.isFinite(raw)
      ? raw
      : typeof raw === 'string' && /^-?\d+$/.test(raw)
        ? Number(raw)
        : fallbackNowSec;
  await refundRunQuota(client, orgId, startedSec);
  return true;
}
function canWrite(identity: AuthIdentity): boolean {
  return canAdminWrite(identity);
}
function verifiedConsoleAuth(identity: AuthIdentity): ConsoleAuthSuccess | null {
  if (identity.consoleAuth?.ok === true && identity.consoleAuth.orgId === identity.orgId && nonempty(identity.consoleAuth.orgRole) && Array.isArray(identity.consoleAuth.scopes)) {
    return identity.consoleAuth;
  }
  if (!nonempty(identity.orgRole) || !Array.isArray(identity.scopes)) return null;
  return {
    ok: true,
    actorKind: 'person',
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    subject: identity.actorId,
    orgId: identity.orgId,
    orgRole: identity.orgRole,
    ...(identity.storeId === undefined ? {} : { storeId: identity.storeId }),
    ...(identity.storeRole === undefined ? {} : { storeRole: identity.storeRole }),
    scopes: [...identity.scopes],
  };
}
function mcpToolNameForFlow(flow: ObjectValue): string | null {
  if (!object(flow.trigger) || flow.trigger.type !== 'mcp_tool' || typeof flow.slug !== 'string') return null;
  return typeof flow.trigger.toolName === 'string' ? flow.trigger.toolName : `flow_${flow.slug.replace(/-/g, '_')}`;
}
async function resolveErrorFlowId(client: PoolClient, flowSlug: string, definition: ObjectValue): Promise<{ ok: true; errorFlowId: string | null } | { ok: false; error: string }> {
  if (definition.errorFlowSlug === undefined) return { ok: true, errorFlowId: null };
  if (typeof definition.errorFlowSlug !== 'string' || !slugPattern.test(definition.errorFlowSlug) || definition.errorFlowSlug === flowSlug) {
    return { ok: false, error: 'invalid_error_flow' };
  }
  const target = await client.query<{ id: string }>('SELECT id FROM fl_flows WHERE slug=$1', [definition.errorFlowSlug]);
  if (!target.rows[0]) return { ok: false, error: 'unknown_error_flow' };
  return { ok: true, errorFlowId: target.rows[0].id };
}

interface FlowRow { id: string; slug: string; title: string; description: string | null; status: string; active_version_id: string | null }
interface VersionRow { id: string; definition_json: ObjectValue; content_sha256: string }

async function currentResources(client: PoolClient): Promise<FlowsConfigResources> {
  const flows = await client.query<{ slug: string; definition_json: ObjectValue }>(`SELECT f.slug,v.definition_json FROM fl_flows f JOIN fl_flow_versions v ON v.org_id = f.org_id AND v.id = f.active_version_id WHERE f.status = 'active'`);
  flows.rows.sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  const latest = await client.query<{ snapshot_json: FlowsConfigResources }>('SELECT snapshot_json FROM fl_config_revisions ORDER BY applied_at DESC, id DESC LIMIT 1');
  const snapshot = latest.rows[0]?.snapshot_json;
  const schedules = snapshot?.schedules;
  return Array.isArray(schedules) ? { flows: flows.rows.map((row) => row.definition_json), schedules } : { flows: flows.rows.map((row) => row.definition_json) };
}

async function syncSubscription(client: PoolClient, orgId: string, flowId: string, versionId: string, definition: ObjectValue): Promise<void> {
  if (!object(definition.trigger) || typeof definition.trigger.type !== 'string') throw new Error('Validated flow has no trigger');
  const trigger = definition.trigger;
  const eventName = typeof trigger.eventName === 'string' ? trigger.eventName : null;
  const filter = trigger.filter ?? null;
  const previous = await client.query<{ id: string; flow_version_id: string; trigger_kind: string; event_name: string | null; filter_ast: unknown; subscription_token_hash: string | null; webhook_secret_ref: string | null }>('SELECT id,flow_version_id,trigger_kind,event_name,filter_ast,subscription_token_hash,webhook_secret_ref FROM fl_trigger_subscriptions WHERE flow_id=$1 AND schedule_id IS NULL AND enabled=TRUE ORDER BY created_at,id FOR UPDATE', [flowId]);
  const old = previous.rows[0];
  if (previous.rows.length === 1 && old?.flow_version_id === versionId && old.trigger_kind === trigger.type && old.event_name === eventName && canonicalizeJson(old.filter_ast) === canonicalizeJson(filter)) return;
  const matching = previous.rows.find(row => row.trigger_kind === trigger.type);
  await client.query('UPDATE fl_trigger_subscriptions SET enabled=FALSE, subscription_token_hash=NULL, updated_at=now() WHERE flow_id=$1 AND schedule_id IS NULL AND enabled=TRUE', [flowId]);
  await client.query('INSERT INTO fl_trigger_subscriptions (id,org_id,flow_id,flow_version_id,trigger_kind,event_name,filter_ast,subscription_token_hash,webhook_secret_ref,enabled) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE)', [randomUUID(), orgId, flowId, versionId, trigger.type, eventName, filter === null ? null : JSON.stringify(filter), matching?.subscription_token_hash ?? null, matching?.webhook_secret_ref ?? null]);
}

interface ScheduleSyncPlan {
  readonly toSync: SyncScheduleRequest[];
  readonly toDelete: string[];
}

const SCHEDULE_ACTION_VERSION = 2;

async function syncSchedules(client: PoolClient, orgId: string, schedules: NonNullable<FlowsConfigResources['schedules']>, flowScope?: string): Promise<ScheduleSyncPlan> {
  const latest = await client.query<{ snapshot_json: FlowsConfigResources }>('SELECT snapshot_json FROM fl_config_revisions ORDER BY applied_at DESC,id DESC LIMIT 1');
  const previous = new Map((latest.rows[0]?.snapshot_json.schedules ?? []).map(schedule => [schedule.slug, schedule]));
  const rows = await client.query<{ id: string; flow_id: string; flow_version_id: string; schedule_id: string; filter_ast: unknown }>('SELECT id,flow_id,flow_version_id,schedule_id,filter_ast FROM fl_trigger_subscriptions WHERE schedule_id IS NOT NULL AND enabled=TRUE AND ($1::text IS NULL OR flow_id=$1) ORDER BY id FOR UPDATE', [flowScope ?? null]);
  const retained = new Set<string>();
  const activeSlugs = new Set(schedules.filter(item => item.enabled !== false).map(item => item.slug));
  const toDeleteSet = new Set<string>();
  const toSync: SyncScheduleRequest[] = [];
  for (const row of rows.rows) {
    const schedule = schedules.find(item => item.slug === row.schedule_id && item.enabled !== false);
    const flow = schedule ? await client.query<{ id: string; active_version_id: string }>("SELECT id,active_version_id FROM fl_flows WHERE slug=$1 AND status='active'", [schedule.flowSlug]) : null;
    const actionVersionCurrent = object(row.filter_ast) && row.filter_ast.actionVersion === SCHEDULE_ACTION_VERSION;
    if (schedule && actionVersionCurrent && flow?.rows[0]?.id === row.flow_id && flow.rows[0].active_version_id === row.flow_version_id && previous.has(schedule.slug) && canonicalizeJson(previous.get(schedule.slug)) === canonicalizeJson(schedule) && !retained.has(schedule.slug)) retained.add(schedule.slug);
    else {
      await client.query('UPDATE fl_trigger_subscriptions SET enabled=FALSE,updated_at=now() WHERE id=$1', [row.id]);
      if (!activeSlugs.has(row.schedule_id)) toDeleteSet.add(row.schedule_id);
    }
  }
  for (const schedule of schedules) {
    if (schedule.enabled === false || retained.has(schedule.slug)) continue;
    const flow = await client.query<{ id: string; active_version_id: string; definition_json: ObjectValue }>("SELECT f.id,f.active_version_id,v.definition_json FROM fl_flows f JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id WHERE f.slug=$1 AND f.status='active'", [schedule.flowSlug]);
    if (!flow.rows[0]?.active_version_id) throw new Error('Schedule references an unpublished flow');
    await client.query("INSERT INTO fl_trigger_subscriptions (id,org_id,flow_id,flow_version_id,trigger_kind,schedule_id,filter_ast,enabled) VALUES ($1,$2,$3,$4,'schedule',$5,$6,TRUE)", [randomUUID(), orgId, flow.rows[0].id, flow.rows[0].active_version_id, schedule.slug, JSON.stringify({ actionVersion: SCHEDULE_ACTION_VERSION })]);
    const subflows = await resolveSubflowSnapshots(client, flow.rows[0].definition_json);
    toSync.push({
      orgId,
      scheduleId: schedule.slug,
      flowId: flow.rows[0].id,
      flowSlug: schedule.flowSlug,
      flowVersionId: flow.rows[0].active_version_id,
      cron: schedule.cron,
      timezone: schedule.timezone,
      ...(schedule.overlapPolicy === undefined ? {} : { overlapPolicy: schedule.overlapPolicy }),
      definition: flow.rows[0].definition_json,
      ...(Object.keys(subflows).length > 0 ? { subflows } : {}),
      enabled: true,
    });
  }
  return { toSync, toDelete: [...toDeleteSet].sort() };
}

async function lookupRun(client: PoolClient, id: string) {
  const direct = await client.query('SELECT r.*,f.slug AS flow_slug FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id WHERE r.id=$1', [id]);
  return direct.rows[0] ? direct : client.query('SELECT r.*,f.slug AS flow_slug FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id WHERE r.run_id=$1 ORDER BY r.started_at DESC,r.id DESC LIMIT 1', [id]);
}

async function lookupRunSummary(client: PoolClient, id: string) {
  const cols = 'r.id,r.org_id,r.flow_id,f.slug AS flow_slug,r.flow_version_id,r.workflow_id,r.run_id,r.status,r.trigger_event_id,r.started_at,r.finished_at,r.error_summary';
  const direct = await client.query(`SELECT ${cols} FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id WHERE r.id=$1`, [id]);
  return direct.rows[0] ? direct : client.query(`SELECT ${cols} FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id WHERE r.run_id=$1 ORDER BY r.started_at DESC,r.id DESC LIMIT 1`, [id]);
}

function sanitizeSseRun(row: ObjectValue): ObjectValue {
  const keys = ['id', 'org_id', 'flow_id', 'flow_slug', 'flow_version_id', 'workflow_id', 'run_id', 'status', 'trigger_event_id', 'started_at', 'finished_at', 'error_summary'] as const;
  const out: ObjectValue = {};
  for (const key of keys) {
    if (Object.hasOwn(row, key) && row[key] !== undefined) {
      const val = row[key];
      out[key] = key === 'error_summary' && typeof val === 'string' && val.length > 2048
        ? val.slice(0, 2048)
        : val;
    }
  }
  return out;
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

export function createApp(deps: ApiDependencies): Hono<{ Variables: Variables }> {
  const effectiveQuotaCeiling: OrgQuota = {
    max_runs_per_day: deps.quotaCeiling?.max_runs_per_day ?? DEFAULT_ORG_QUOTA.max_runs_per_day,
    max_runs_per_month: deps.quotaCeiling?.max_runs_per_month ?? DEFAULT_ORG_QUOTA.max_runs_per_month,
    max_steps_per_month: deps.quotaCeiling?.max_steps_per_month ?? DEFAULT_ORG_QUOTA.max_steps_per_month,
    max_concurrent_runs: deps.quotaCeiling?.max_concurrent_runs ?? DEFAULT_ORG_QUOTA.max_concurrent_runs,
  };
  const defaultFreshQuota: OrgQuota = {
    max_runs_per_day: Math.min(DEFAULT_ORG_QUOTA.max_runs_per_day, effectiveQuotaCeiling.max_runs_per_day),
    max_runs_per_month: Math.min(DEFAULT_ORG_QUOTA.max_runs_per_month, effectiveQuotaCeiling.max_runs_per_month),
    max_steps_per_month: Math.min(DEFAULT_ORG_QUOTA.max_steps_per_month, effectiveQuotaCeiling.max_steps_per_month),
    max_concurrent_runs: Math.min(DEFAULT_ORG_QUOTA.max_concurrent_runs, effectiveQuotaCeiling.max_concurrent_runs),
  };
  const consumeQuota = (client: PoolClient, orgId: string, nowSec: number, excludeRunId?: string, chargeRun = true) =>
    consumeRunQuota(client, orgId, nowSec, { ...(excludeRunId ? { excludeRunId } : {}), defaultQuota: defaultFreshQuota, chargeRun });
  const app = new Hono<{ Variables: Variables }>();
  const defaultCopilotLimiter = new TenantRateLimiter({ capacity: 30, refillPerSec: 0.5 });
  const defaultStreamLimiter = new TenantRateLimiter({ capacity: 60, refillPerSec: 1 });
  const rateLimit = (routeClass: 'connections' | 'webhook' | 'ledger' | 'mcp' | 'stream' | 'copilot', key: string): Response | null => {
    const limiter =
      deps.ingressRateLimiter ??
      (routeClass === 'copilot' ? defaultCopilotLimiter : routeClass === 'stream' ? defaultStreamLimiter : undefined);
    const decision = limiter?.consume(`${routeClass}:${key}`);
    return decision && !decision.allowed ? new Response(JSON.stringify({ ok: false, error: 'rate_limited', retry_after_sec: decision.retryAfterSec }), { status: 429, headers: { 'content-type': 'application/json', 'Retry-After': String(decision.retryAfterSec) } }) : null;
  };
  const clampFinite = (raw: number | undefined, fallback: number, min: number, max: number): number => {
    const num = typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
    return Math.max(min, Math.min(num, max));
  };
  const activeSseStreams = new Map<string, number>();
  let totalActiveSseStreams = 0;
  const ssePollIntervalMs = clampFinite(deps.ssePollIntervalMs, 500, 250, 10_000);
  const sseHeartbeatMs = clampFinite(deps.sseHeartbeatMs, 5_000, 250, 30_000);
  const sseMaxDurationMs = clampFinite(deps.sseMaxDurationMs, 60_000, 500, 300_000);
  const sseMaxStreamsPerOrg = Math.trunc(clampFinite(deps.sseMaxStreamsPerOrg, 8, 1, 64));
  const sseMaxTotalStreams = Math.trunc(clampFinite(deps.sseMaxTotalStreams, 32, 1, 256));
  const SSE_MAX_STEP_OUTPUT_BYTES = 262_144;
  const SSE_MAX_SNAPSHOT_OUTPUT_BYTES = 512 * 1024;
  const ALLOWED_RUN_STATUSES = new Set(['pending', 'queued', 'running', 'waiting', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'timed_out', 'start_failed']);
  const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'start_failed']);
  const validator = deps.validator ?? new PureTsFlowValidator({ strict: true });
  const extensionRegistry = deps.extensionRegistry ?? createEstateExtensionRegistry();
  const signalWithdrawal = async (orgId: string, person: string, eventId: string, reason?: string): Promise<string[]> => {
    const trimmedPerson = person.trim();
    const runs = await withOrgTx(deps.pool, orgId, client => client.query<{ workflow_id: string }>("SELECT workflow_id FROM fl_runs WHERE person_key=$1 AND cancel_on_withdrawal=TRUE AND status IN ('pending','queued','running','waiting','waiting_approval') ORDER BY workflow_id", [trimmedPerson]));
    if (runs.rows.length && !deps.workflowStarter.signalConsentWithdrawal) throw new Error('Consent signal unavailable');
    const signalled: string[] = [];
    const errors: unknown[] = [];
    for (const run of runs.rows) {
      try {
        await deps.workflowStarter.signalConsentWithdrawal?.({ orgId, workflowId: run.workflow_id, personKey: trimmedPerson, eventId, ...(reason === undefined ? {} : { reason }) });
        signalled.push(run.workflow_id);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors[0];
    return signalled;
  };
  const outboxDrainQueues = new Map<string, Promise<void>>();
  const drainScheduleOutbox = async (orgId: string): Promise<void> => {
    const runDrain = async (): Promise<void> => {
      const leaseOwner = randomUUID();
      const nowExpr = deps.nowSec ? 'to_timestamp($4::double precision)' : 'now()';
      const nowExpr3 = deps.nowSec ? 'to_timestamp($3::double precision)' : 'now()';
      let acquired = false;
      for (let attempt = 0; attempt < 20; attempt++) {
        const res = await withOrgTx(deps.pool, orgId, client => {
          const args: unknown[] = [orgId, SCHEDULE_OUTBOX_LEASE_NAMESPACE, JSON.stringify({ owner: leaseOwner })];
          if (deps.nowSec) args.push(deps.nowSec());
          return client.query<{ key: string }>(
            `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
             VALUES ($1,$2,'lock',$3,${nowExpr} + interval '30 seconds')
             ON CONFLICT (org_id,namespace,key) DO UPDATE
               SET value_json=EXCLUDED.value_json,expires_at=EXCLUDED.expires_at,updated_at=now()
               WHERE fl_state_kv.expires_at IS NULL OR fl_state_kv.expires_at <= ${nowExpr}
             RETURNING key`,
            args,
          );
        });
        if ((res.rowCount ?? res.rows.length) > 0) {
          acquired = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (!acquired) throw new Error('Schedule outbox busy');
      const renewLease = async (): Promise<void> => {
        const renewed = await withOrgTx(deps.pool, orgId, client => {
          const args: unknown[] = [SCHEDULE_OUTBOX_LEASE_NAMESPACE, leaseOwner];
          if (deps.nowSec) args.push(deps.nowSec());
          return client.query<{ key: string }>(
            `UPDATE fl_state_kv
             SET expires_at=${nowExpr3} + interval '30 seconds', updated_at=now()
             WHERE namespace=$1 AND key='lock' AND value_json->>'owner'=$2 AND expires_at > ${nowExpr3}
             RETURNING key`,
            args,
          );
        });
        if ((renewed.rowCount ?? renewed.rows.length) === 0) throw new Error('Schedule outbox lease lost');
      };
      try {
        for (let pass = 0; pass < 8; pass++) {
          const queued = await withOrgTx(deps.pool, orgId, client => client.query<{ key: string; value_json: unknown }>(
            'SELECT key,value_json FROM fl_state_kv WHERE namespace=$1 ORDER BY key',
            [SCHEDULE_OUTBOX_NAMESPACE],
          ));
          if (queued.rows.length === 0) return;
          let drainedAny = false;
          for (const entry of queued.rows) {
            const item = entry.value_json;
            if (!object(item)) continue;
            const snapshotJson = canonicalizeJson(item);
            if (item.op === 'sync' && object(item.request)) {
              if (!deps.workflowStarter.syncSchedule) continue;
              await renewLease();
              await deps.workflowStarter.syncSchedule(item.request as SyncScheduleRequest);
            } else if (item.op === 'delete' && typeof item.scheduleId === 'string') {
              if (!deps.workflowStarter.deleteSchedule) continue;
              await renewLease();
              await deps.workflowStarter.deleteSchedule(orgId, item.scheduleId);
            } else {
              continue;
            }
            drainedAny = true;
            await withOrgTx(deps.pool, orgId, async client => {
              const leaseArgs: unknown[] = [SCHEDULE_OUTBOX_LEASE_NAMESPACE, leaseOwner];
              if (deps.nowSec) leaseArgs.push(deps.nowSec());
              const lease = await client.query<{ key: string }>(
                `SELECT key FROM fl_state_kv
                 WHERE namespace=$1 AND key='lock' AND value_json->>'owner'=$2 AND expires_at > ${nowExpr3}
                 FOR UPDATE`,
                leaseArgs,
              );
              if ((lease.rowCount ?? lease.rows.length) === 0) throw new Error('Schedule outbox lease lost');
              const current = await client.query<{ value_json: unknown }>('SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2 FOR UPDATE', [SCHEDULE_OUTBOX_NAMESPACE, entry.key]);
              if (current.rows[0] && canonicalizeJson(current.rows[0].value_json) === snapshotJson) {
                await client.query('DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2', [SCHEDULE_OUTBOX_NAMESPACE, entry.key]);
              }
            });
          }
          if (!drainedAny) return;
        }
      } finally {
        await withOrgTx(deps.pool, orgId, client => client.query(
          "DELETE FROM fl_state_kv WHERE namespace=$1 AND key='lock' AND value_json->>'owner'=$2",
          [SCHEDULE_OUTBOX_LEASE_NAMESPACE, leaseOwner],
        ));
      }
    };
    const previous = outboxDrainQueues.get(orgId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(runDrain);
    outboxDrainQueues.set(orgId, current);
    try {
      await current;
    } finally {
      if (outboxDrainQueues.get(orgId) === current) outboxDrainQueues.delete(orgId);
    }
  };
  const limited = (maxSize: number) => {
    const middleware = bodyLimit({ maxSize, onError: c => c.json({ ok: false, error: 'payload_too_large' }, 413) });
    return async (c: import('hono').Context<{ Variables: Variables }>, next: import('hono').Next) => {
      const length = c.req.header('content-length');
      if (length !== undefined && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > maxSize)) return c.json({ ok: false, error: 'payload_too_large' }, 413);
      if (c.req.raw.body && length !== undefined) {
        const headers = new Headers(c.req.raw.headers); headers.delete('content-length');
        c.req.raw = new Request(c.req.raw, { headers });
      }
      return middleware(c, next);
    };
  };
  const ingressLimit = limited(1024 * 1024);
  const copilotLimit = limited(256 * 1024);
  const v1Limit = limited(4 * 1024 * 1024);
  app.use('/v1/ingress/*', ingressLimit);
  app.use('/v1/copilot/*', copilotLimit);
  app.use('/internal/*', ingressLimit);
  app.use('/v1/*', async (c, next) => c.req.path.startsWith('/v1/ingress/') || c.req.path.startsWith('/v1/copilot/') ? next() : v1Limit(c, next));
  app.get('/healthz', (c) => c.json({ ok: true, status: 'ok' }));
  app.get('/readyz', async (c) => {
    try { await deps.pool.query('SELECT 1'); return c.json({ ok: true, db: 'ok' }); }
    catch { return c.json({ ok: false, db: 'error' }, 503); }
  });
  app.use('/v1/*', async (c, next) => {
    if (c.req.path.startsWith('/v1/ingress/')) return next();
    const token = bearer(c.req.header('authorization'));
    const identity = token ? await deps.authResolver(token) : null;
    if (identity && !('orgId' in identity)) return c.json({ ok: false, error: identity.error }, identity.status);
    if (!identity || !orgPattern.test(identity.orgId)) return unauthorized();
    c.set('identity', identity);
    return next();
  });
  app.get('/v1/extensions', c => c.json({ ok: true, extensions: extensionRegistry.listManifests(), palette: extensionRegistry.exportPaletteMetadata() }));
  app.post('/v1/copilot/draft', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const limited = rateLimit('copilot', identity.orgId); if (limited) return limited;
    const body = await jsonBody(c.req.raw);
    if (!object(body) || typeof body.prompt !== 'string') return invalid('Invalid copilot request');
    const promptText = body.prompt;
    if (body.currentFlow !== undefined && !object(body.currentFlow)) return invalid('Invalid currentFlow');
    if (body.currentFlowSlug !== undefined && (typeof body.currentFlowSlug !== 'string' || !slugPattern.test(body.currentFlowSlug))) return invalid('Invalid currentFlowSlug');
    if (body.connectTools !== undefined && !Array.isArray(body.connectTools)) return invalid('Invalid connectTools');
    if (body.slug !== undefined && (typeof body.slug !== 'string' || !slugPattern.test(body.slug))) return invalid('Invalid slug');
    if (body.title !== undefined && (typeof body.title !== 'string' || body.title.length > 160)) return invalid('Invalid title');
    if (body.connectProfileSlug !== undefined && (typeof body.connectProfileSlug !== 'string' || !COPILOT_PROFILE_RE.test(body.connectProfileSlug))) return invalid('Invalid connectProfileSlug');

    let currentFlow = object(body.currentFlow) ? body.currentFlow : undefined;
    if (!currentFlow && typeof body.currentFlowSlug === 'string') {
      const loaded = await withOrgTx(deps.pool, identity.orgId, async client => {
        const flow = await client.query<{ id: string; active_version_id: string | null }>('SELECT id,active_version_id FROM fl_flows WHERE slug=$1', [body.currentFlowSlug]);
        const row = flow.rows[0];
        if (!row) return null;
        const version = row.active_version_id
          ? await client.query<{ definition_json: ObjectValue }>('SELECT definition_json FROM fl_flow_versions WHERE flow_id=$1 AND id=$2', [row.id, row.active_version_id])
          : await client.query<{ definition_json: ObjectValue }>('SELECT definition_json FROM fl_flow_versions WHERE flow_id=$1 ORDER BY version_num DESC LIMIT 1', [row.id]);
        return version.rows[0]?.definition_json ?? null;
      });
      if (!loaded) return c.json({ ok: false, error: 'not_found' }, 404);
      currentFlow = loaded;
    }

    const result = await generateSchemaLockedFlowDraft(
      {
        prompt: body.prompt,
        ...(currentFlow ? { currentFlow } : {}),
        ...(Array.isArray(body.connectTools) ? { connectTools: body.connectTools as PinnedConnectToolDescriptor[] } : {}),
        ...(typeof body.slug === 'string' ? { slug: body.slug } : {}),
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof body.connectProfileSlug === 'string' ? { connectProfileSlug: body.connectProfileSlug } : {}),
      },
      {
        manifests: extensionRegistry.listManifests(),
        validator,
        ...(deps.copilotProvider ? { provider: deps.copilotProvider } : {}),
      },
    );

    if (!result.ok) {
      await withOrgTx(deps.pool, identity.orgId, client =>
        recordAuditEvent(client, {
          orgId: identity.orgId,
          actorId: identity.actorId,
          actorRole: identity.orgRole ?? 'editor',
          action: 'copilot.draft_rejected',
          resourceType: 'flow',
          resourceId: typeof body.slug === 'string' ? body.slug : typeof body.currentFlowSlug === 'string' ? body.currentFlowSlug : 'copilot',
          summary: `Rejected copilot draft (${result.code})`,
          metadata: {
            code: result.code,
            finding_count: result.findings?.length ?? 0,
            prompt_length: promptText.trim().length,
          },
        }),
      );
      const status =
        result.code === 'invalid_request'
          ? 400
          : result.code === 'copilot_provider_failed'
            ? 502
            : 422;
      return c.json(
        {
          ok: false,
          code: result.code,
          error: result.error,
          ...(result.findings ? { findings: result.findings } : {}),
        },
        status,
      );
    }

    await withOrgTx(deps.pool, identity.orgId, client =>
      recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'editor',
        action: 'copilot.draft_generated',
        resourceType: 'flow',
        resourceId: result.definition.slug,
        summary: `Generated schema-locked draft (${result.mode})`,
        metadata: {
          mode: result.mode,
          prompt_length: promptText.trim().length,
          node_count: result.definition.nodes.length,
          tool_count: result.usedTools.length,
          used_tools: result.usedTools.slice(0, 50),
        },
      }),
    );

    return c.json(result, 200);
  });
  app.post('/v1/mcp', async (c) => {
    const identity = c.get('identity');
    const auth = verifiedConsoleAuth(identity);
    if (!auth) return c.json({ ok: false, error: 'forbidden' }, 403);
    const limited = rateLimit('mcp', identity.orgId); if (limited) return limited;
    let rpcRequest: unknown;
    try { rpcRequest = JSON.parse(await c.req.text()); } catch { return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
    const flowIndex = new Map<string, { flowId: string; flowSlug: string; versionId: string; definition: ObjectValue }>();
    let mcpQuotaError: QuotaExceededError | null = null;
    const rpcResponse = await handleFlowMcpJsonRpc(rpcRequest, {
      auth,
      async listFlows(orgId) {
        if (orgId !== identity.orgId) return [];
        const rows = await withOrgTx(deps.pool, identity.orgId, client => client.query<{ id: string; slug: string; active_version_id: string; definition_json: ObjectValue; trigger_enabled: boolean }>(
          `SELECT f.id, f.slug, f.active_version_id, v.definition_json, COALESCE(s.enabled, FALSE) AS trigger_enabled
           FROM fl_flows f
           JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id
           LEFT JOIN fl_trigger_subscriptions s ON s.org_id=f.org_id AND s.flow_id=f.id AND s.flow_version_id=f.active_version_id AND s.trigger_kind='mcp_tool' AND s.enabled=TRUE
           WHERE f.status='active' ORDER BY f.slug`,
        ));
        flowIndex.clear();
        const records: PublishedFlowRecord[] = [];
        for (const row of rows.rows) {
          const toolName = mcpToolNameForFlow(row.definition_json);
          if (toolName && row.trigger_enabled) {
            flowIndex.set(toolName, { flowId: row.id, flowSlug: row.slug, versionId: row.active_version_id, definition: row.definition_json });
          }
          records.push({ flow: row.definition_json as FlowDefinition, published: true, enabled: row.trigger_enabled });
        }
        return records;
      },
      async invokeFlow(orgId, toolName, args, callerAuth) {
        if (orgId !== identity.orgId || callerAuth.orgId !== identity.orgId) throw new Error('Forbidden');
        const target = flowIndex.get(toolName);
        if (!target) throw new Error('Unknown MCP flow');
        const runRecordId = randomUUID();
        const attemptRunId = `pending:${runRecordId}`;
        const eventId = `mcp:${randomUUID()}`;
        const workflowId = `${identity.orgId}:${target.flowSlug}:mcp:${randomUUID()}`;
        const eventPayload: ObjectValue = { trigger: 'mcp_tool', toolName, arguments: args, actor: { subject: callerAuth.subject, orgRole: callerAuth.orgRole } };
        const person = object(args) ? personKey(args) : undefined;
        const subflows = await withOrgTx(deps.pool, identity.orgId, async client => {
          const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
          try {
            await consumeQuota(client, identity.orgId, now);
          } catch (error) {
            if (error instanceof QuotaExceededError) mcpQuotaError = error;
            throw error;
          }
          const resolved = await resolveSubflowSnapshots(client, target.definition);
          await client.query(
            "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,started_at,lease_expires_at) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,to_timestamp($11::double precision),to_timestamp($11::double precision + 60))",
            [runRecordId, identity.orgId, target.flowId, target.versionId, workflowId, attemptRunId, eventId, JSON.stringify(eventPayload), person ?? null, cancelOnWithdrawal(target.definition), now],
          );
          return resolved;
        });
        const request: StartWorkflowRequest = { workflowId, orgId: identity.orgId, flowId: target.flowId, flowSlug: target.flowSlug, flowVersionId: target.versionId, runRecordId, definition: target.definition, ...(Object.keys(subflows).length > 0 ? { subflows } : {}), triggerEventId: eventId, event: eventPayload, ...(person ? { personKey: person } : {}), cancelOnWithdrawal: cancelOnWithdrawal(target.definition) };
        if (deps.workflowStarter.startSyncWebhook) {
          let syncRes: SyncWebhookResult;
          try {
            syncRes = await deps.workflowStarter.startSyncWebhook(request);
          } catch (error) {
            if (isConfirmedNotStarted(error)) {
              await withOrgTx(deps.pool, identity.orgId, client => markRunStartFailedAndRefund(client, identity.orgId, runRecordId, attemptRunId, 'MCP flow start failed', deps.nowSec?.() ?? Math.floor(Date.now() / 1000)));
            } else if (isConfirmedStarted(error)) {
              await withOrgTx(deps.pool, identity.orgId, client => markRunConfirmedStartedUnrecorded(client, runRecordId, attemptRunId));
            } else {
              await withOrgTx(deps.pool, identity.orgId, client => markRunUncertainStart(client, runRecordId, attemptRunId));
            }
            throw error;
          }
          const runId = nonempty(syncRes.runId) ? syncRes.runId : runRecordId;
          const status = normalizedRunStatus(syncRes.runStatus);
          const output = syncRes.output !== undefined ? syncRes.output : syncRes.body;
          try {
            await withOrgTx(deps.pool, identity.orgId, client => client.query("UPDATE fl_runs SET run_id=COALESCE($2,run_id),status=CASE WHEN status='pending' OR status='timed_out' THEN $3 ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN (status='pending' OR status='timed_out') AND $3 IN ('succeeded','failed','cancelled','timed_out') THEN now() WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$4 OR (run_id LIKE 'pending:%' AND status='timed_out'))", [runRecordId, runId, status, attemptRunId]));
          } catch (error) {
            await withOrgTx(deps.pool, identity.orgId, client => markRunConfirmedStartedUnrecorded(client, runRecordId, attemptRunId)).catch(() => {});
            throw error;
          }
          return { workflowId, runId, status, output };
        }
        let started: StartWorkflowResult;
        try {
          started = await deps.workflowStarter.startWorkflow(request);
          if (started.workflowId !== workflowId || !nonempty(started.runId)) throw new Error('Invalid workflow starter result');
        } catch (error) {
          if (isConfirmedNotStarted(error)) {
            await withOrgTx(deps.pool, identity.orgId, client => markRunStartFailedAndRefund(client, identity.orgId, runRecordId, attemptRunId, 'MCP flow start failed', deps.nowSec?.() ?? Math.floor(Date.now() / 1000)));
          } else if (isConfirmedStarted(error)) {
            await withOrgTx(deps.pool, identity.orgId, client => markRunConfirmedStartedUnrecorded(client, runRecordId, attemptRunId));
          } else {
            await withOrgTx(deps.pool, identity.orgId, client => markRunUncertainStart(client, runRecordId, attemptRunId));
          }
          throw error;
        }
        try {
          await withOrgTx(deps.pool, identity.orgId, client => client.query("UPDATE fl_runs SET run_id=$2,status=CASE WHEN status='pending' OR status='timed_out' THEN 'running' ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$3 OR (run_id LIKE 'pending:%' AND status='timed_out'))", [runRecordId, started.runId, attemptRunId]));
        } catch (error) {
          await withOrgTx(deps.pool, identity.orgId, client => markRunConfirmedStartedUnrecorded(client, runRecordId, attemptRunId)).catch(() => {});
          throw error;
        }
        return { workflowId: started.workflowId, runId: started.runId, status: 'running', output: { workflowId: started.workflowId, runId: started.runId, status: 'running' } };
      },
    });
    if (mcpQuotaError) return quotaExceededResponse(mcpQuotaError);
    if (rpcResponse === null) return new Response(null, { status: 202 });
    return c.json(rpcResponse, 200);
  });
  app.get('/v1/flows', async (c) => {
    const result = await withOrgTx(deps.pool, c.get('identity').orgId, (client) => client.query<FlowRow>('SELECT id, slug, title, description, status, active_version_id FROM fl_flows ORDER BY slug'));
    return c.json({ flows: result.rows });
  });
  app.get('/v1/flows/:slug', async (c) => {
    const result = await withOrgTx(deps.pool, c.get('identity').orgId, async (client) => {
      const flow = await client.query<FlowRow>('SELECT id,slug,title,description,status,active_version_id FROM fl_flows WHERE slug=$1', [c.req.param('slug')]);
      const row = flow.rows[0];
      if (!row) return null;
      const version = row.active_version_id
        ? await client.query<{ definition_json: ObjectValue }>('SELECT definition_json FROM fl_flow_versions WHERE flow_id=$1 AND id=$2', [row.id, row.active_version_id])
        : await client.query<{ definition_json: ObjectValue }>('SELECT definition_json FROM fl_flow_versions WHERE flow_id=$1 ORDER BY version_num DESC LIMIT 1', [row.id]);
      const pins = await client.query<{ node_id: string; payload_json: unknown }>('SELECT node_id,payload_json FROM fl_pinned_data WHERE flow_id=$1 ORDER BY node_id', [row.id]);
      const resolved = applyStoredPins(version.rows[0]?.definition_json, pins.rows);
      return { ...row, ...(resolved.definition ? { definition: resolved.definition } : {}), pin_data: resolved.pinData };
    });
    return result ? c.json(result) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  app.get('/v1/flows/:slug/versions', async (c) => {
    const limitText = c.req.query('limit');
    const limit = limitText === undefined ? 50 : Number(limitText);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return invalid('Invalid limit');
    const versions = await withOrgTx(deps.pool, c.get('identity').orgId, async (client) => {
      const flow = await client.query<{ id: string; active_version_id: string | null }>('SELECT id,active_version_id FROM fl_flows WHERE slug=$1', [c.req.param('slug')]);
      const row = flow.rows[0];
      if (!row) return null;
      const list = await client.query<{ id: string; version_num: number; definition_json: ObjectValue; content_sha256: string; published_by: string; published_at: Date }>(
        'SELECT id,version_num,definition_json,content_sha256,published_by,published_at FROM fl_flow_versions WHERE flow_id=$1 ORDER BY version_num DESC LIMIT $2',
        [row.id, limit],
      );
      return list.rows.map(item => ({ ...item, published: item.id === row.active_version_id }));
    });
    return versions ? c.json({ versions }) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  app.put('/v1/flows/:slug/pin-data/:nodeId', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const nodeId = c.req.param('nodeId');
    if (nodeId.length > 128 || ['__proto__', 'constructor', 'prototype'].includes(nodeId)) return invalid('Invalid node ID');
    const payload = await jsonBody(c.req.raw);
    if (payload === null || isPinCleared(payload)) return invalid('Invalid pin data');
    try { canonicalizeJson(payload); } catch { return invalid('Invalid pin data'); }
    if (scanRawSecrets(payload).length) return c.json({ ok: false, error: 'raw_secrets_forbidden' }, 422);
    const inserted = await withOrgTx(deps.pool, identity.orgId, async client => {
      const flow = await client.query<{ id: string }>('SELECT id FROM fl_flows WHERE slug=$1', [c.req.param('slug')]);
      if (!flow.rows[0]) return false;
      await client.query('INSERT INTO fl_pinned_data (org_id,flow_id,node_id,payload_json,updated_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (org_id,flow_id,node_id) DO UPDATE SET payload_json=EXCLUDED.payload_json,updated_by=EXCLUDED.updated_by,updated_at=now()', [identity.orgId, flow.rows[0].id, nodeId, JSON.stringify(payload), identity.actorId]);
      return true;
    });
    return inserted ? c.json({ ok: true, flow_slug: c.req.param('slug'), node_id: nodeId }) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  app.delete('/v1/flows/:slug/pin-data/:nodeId', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const nodeId = c.req.param('nodeId');
    if (nodeId.length > 128 || ['__proto__', 'constructor', 'prototype'].includes(nodeId)) return invalid('Invalid node ID');
    const deleted = await withOrgTx(deps.pool, identity.orgId, async client => {
      const flow = await client.query<{ id: string; active_version_id: string | null }>('SELECT id,active_version_id FROM fl_flows WHERE slug=$1', [c.req.param('slug')]);
      const row = flow.rows[0];
      if (!row) return null;
      const embeddedCheck = await client.query<{ has_pin: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM fl_flow_versions WHERE flow_id=$1 AND jsonb_typeof(definition_json->'pinData')='object' AND (definition_json->'pinData') ? $2) AS has_pin",
        [row.id, nodeId],
      );
      const embeddedPin = embeddedCheck.rows[0]?.has_pin === true;
      if (embeddedPin) {
        const existing = await client.query<{ payload_json: unknown }>('SELECT payload_json FROM fl_pinned_data WHERE flow_id=$1 AND node_id=$2', [row.id, nodeId]);
        const alreadyCleared = existing.rows[0] !== undefined && isPinCleared(existing.rows[0].payload_json);
        await client.query(
          'INSERT INTO fl_pinned_data (org_id,flow_id,node_id,payload_json,updated_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (org_id,flow_id,node_id) DO UPDATE SET payload_json=EXCLUDED.payload_json,updated_by=EXCLUDED.updated_by,updated_at=now()',
          [identity.orgId, row.id, nodeId, JSON.stringify({ [PIN_CLEARED_MARKER]: true }), identity.actorId],
        );
        return !alreadyCleared;
      }
      const result = await client.query('DELETE FROM fl_pinned_data WHERE flow_id=$1 AND node_id=$2', [row.id, nodeId]);
      return (result.rowCount ?? 0) > 0;
    });
    return deleted === null ? c.json({ ok: false, error: 'not_found' }, 404) : c.json({ ok: true, flow_slug: c.req.param('slug'), node_id: nodeId, deleted });
  });
  app.post('/v1/flows/:slug/simulate', async (c) => {
    const text = await c.req.text(); let body: unknown;
    try { body = text.trim() ? JSON.parse(text) : {}; } catch { return invalid('Invalid JSON'); }
    if (!object(body) || (body.pinData !== undefined && !object(body.pinData)) || (body.flow_version_id !== undefined && !nonempty(body.flow_version_id))) return invalid('Invalid simulation request');
    if (scanRawSecrets(body.pinData).length || scanRawSecrets(body.triggerPayload).length) return c.json({ ok: false, error: 'raw_secrets_forbidden' }, 422);
    const data = await withOrgTx(deps.pool, c.get('identity').orgId, async client => {
      const flow = await client.query<{ id: string; definition_json: ObjectValue }>(`SELECT f.id,v.definition_json FROM fl_flows f JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=COALESCE($2,f.active_version_id) WHERE f.slug=$1`, [c.req.param('slug'), body.flow_version_id ?? null]);
      if (!flow.rows[0]) return null;
      const pins = await client.query<{ node_id: string; payload_json: unknown }>('SELECT node_id,payload_json FROM fl_pinned_data WHERE flow_id=$1', [flow.rows[0].id]);
      const resolved = applyStoredPins(flow.rows[0].definition_json, pins.rows);
      return { definition: resolved.definition ?? flow.rows[0].definition_json, pinData: resolved.pinData };
    });
    if (!data) return c.json({ ok: false, error: 'not_found' }, 404);
    return c.json(await simulateFlowDryRun(data.definition, { validator, strictKernelExpr: true, pinData: { ...data.pinData, ...(object(body.pinData) ? body.pinData : {}) }, ...(body.triggerPayload !== undefined ? { triggerPayload: body.triggerPayload } : {}) }));
  });
  app.post('/v1/flows/:slug/webhook-token', async (c) => {
    const identity = c.get('identity'); if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const text = await c.req.text(); let body: unknown; try { body = text.trim() ? JSON.parse(text) : {}; } catch { return invalid('Invalid JSON'); }
    if (!object(body) || (body.webhook_secret_ref !== undefined && (typeof body.webhook_secret_ref !== 'string' || !SECRET_REF_RE.test(body.webhook_secret_ref)))) return invalid('Invalid webhook secret reference');
    const token = `flw_${randomBytes(24).toString('base64url')}`;
    const subscription = await withOrgTx(deps.pool, identity.orgId, async client => {
      const updated = await client.query<{ id: string }>(`UPDATE fl_trigger_subscriptions s SET subscription_token_hash=$2,webhook_secret_ref=$3,updated_at=now() FROM fl_flows f WHERE s.org_id=f.org_id AND s.flow_id=f.id AND f.slug=$1 AND f.status='active' AND s.flow_version_id=f.active_version_id AND s.trigger_kind='webhook' AND s.enabled=TRUE RETURNING s.id`, [c.req.param('slug'), sha256Hex(token), body.webhook_secret_ref ?? null]);
      if (updated.rows[0]) {
        await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'admin', action: 'webhook.token_minted', resourceType: 'flow', resourceId: c.req.param('slug'), summary: 'Minted webhook trigger token', metadata: { subscription_id: updated.rows[0].id, has_secret_ref: body.webhook_secret_ref !== undefined } });
      }
      return updated;
    });
    return subscription.rows[0] ? c.json({ ok: true, token, subscription_id: subscription.rows[0].id, flow_slug: c.req.param('slug') }, 201) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  app.post('/v1/flows', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const body = await jsonBody(c.req.raw);
    if (!object(body) || scanRawSecrets(body).length > 0 || typeof body.slug !== 'string' || !slugPattern.test(body.slug) || !nonempty(body.title) || body.title.length > 160 || (body.description !== undefined && (typeof body.description !== 'string' || body.description.length > 1000))) return invalid('Invalid flow');
    const result = await withOrgTx(deps.pool, identity.orgId, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
      const created = await client.query<FlowRow>(`INSERT INTO fl_flows (id, org_id, slug, title, description, status) VALUES ($1,$2,$3,$4,$5,'draft') RETURNING id,slug,title,description,status,active_version_id`, [randomUUID(), identity.orgId, body.slug, body.title, body.description ?? null]);
      if (created.rows[0]) {
        await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'editor', action: 'flow.created', resourceType: 'flow', resourceId: created.rows[0].slug, summary: `Created flow ${created.rows[0].slug}`, metadata: { flow_id: created.rows[0].id } });
      }
      return created;
    });
    return c.json(result.rows[0], 201);
  });
  app.post('/v1/flows/:slug/versions', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const input = await jsonBody(c.req.raw);
    const definition = object(input) && 'definition' in input ? input.definition : input;
    const secrets = scanRawSecrets(definition);
    if (secrets.length) return c.json({ ok: false, findings: secrets.map((finding) => ({ ...finding, severity: 'error', rule: 'R10_NO_RAW_SECRETS' })) }, 422);
    const result = validator.validateFlow(definition);
    if (!result.ok) return c.json(result, 422);
    if (!object(definition) || definition.slug !== c.req.param('slug')) return invalid('Flow slug mismatch');
    const version = await withOrgTx(deps.pool, identity.orgId, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
      const flow = await client.query<FlowRow>('SELECT id,slug,title,description,status,active_version_id FROM fl_flows WHERE slug=$1 FOR UPDATE', [c.req.param('slug')]);
      if (!flow.rows[0]) return null;
      const inserted = await client.query<VersionRow>(`INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,schema_pins_json,published_by) VALUES ($1,$2,$3,(SELECT COALESCE(MAX(version_num),0)+1 FROM fl_flow_versions WHERE flow_id=$3),$4,$5,$6,$7) RETURNING id,definition_json,content_sha256`, [randomUUID(), identity.orgId, flow.rows[0].id, JSON.stringify(definition), sha256Hex(canonicalizeJson(definition)), '{}', identity.actorId]);
      if (inserted.rows[0]) {
        await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'editor', action: 'flow.version_created', resourceType: 'flow_version', resourceId: inserted.rows[0].id, summary: `Created version for ${flow.rows[0].slug}`, metadata: { flow_slug: flow.rows[0].slug, content_sha256: inserted.rows[0].content_sha256 } });
      }
      return inserted.rows[0];
    });
    return version ? c.json(version, 201) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  app.post('/v1/flows/:slug/publish', async (c) => {
    const identity = c.get('identity');
    if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const text = await c.req.text();
    let body: unknown;
    try { body = text.trim() ? JSON.parse(text) : {}; } catch { return invalid('Invalid JSON'); }
    if (!object(body)) return invalid('Invalid publish request');
    if ((body.flow_version_id !== undefined && !nonempty(body.flow_version_id)) ||
        (body.version_id !== undefined && !nonempty(body.version_id)) ||
        (body.flow_version_id !== undefined && body.version_id !== undefined && body.flow_version_id !== body.version_id)) return invalid('Invalid version ID');
    const requestedVersion = object(body) && typeof body.flow_version_id === 'string' ? body.flow_version_id : object(body) && typeof body.version_id === 'string' ? body.version_id : null;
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
      const errorFlow = await resolveErrorFlowId(client, flow.rows[0].slug, version.definition_json);
      if (!errorFlow.ok) return { findings: { ok: false, error: errorFlow.error, findings: [{ rule: 'ERROR_FLOW_REF', severity: 'error', path: '$.errorFlowSlug', message: errorFlow.error }] } };
      await client.query(`UPDATE fl_flows SET active_version_id=$2,error_flow_id=$3,status='active',updated_at=now() WHERE id=$1`, [flow.rows[0].id, version.id, errorFlow.errorFlowId]);
      await syncSubscription(client, identity.orgId, flow.rows[0].id, version.id, version.definition_json);
      const current = await currentResources(client);
      const scheduleOps = await syncSchedules(client, identity.orgId, (current.schedules ?? []).filter((schedule) => schedule.flowSlug === flow.rows[0]?.slug), flow.rows[0].id);
      await enqueueScheduleOutbox(client, identity.orgId, scheduleOps);
      await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'admin', action: 'flow.published', resourceType: 'flow', resourceId: flow.rows[0].slug, summary: `Published flow ${flow.rows[0].slug}`, metadata: { flow_version_id: version.id, content_sha256: version.content_sha256 } });
      return { ok: true, flow_version_id: version.id, scheduleOps };
    });
    if (!result) return c.json({ ok: false, error: 'not_found' }, 404);
    if ('findings' in result) return c.json(result.findings, 422);
    await drainScheduleOutbox(identity.orgId);
    return c.json({ ok: true, flow_version_id: result.flow_version_id });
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
    if (apply && body.dry_run === false && !canWrite(c.get('identity'))) return c.json({ ok: false, error: 'forbidden' }, 403);
    if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') return invalid('dry_run must be boolean');
    if (body.prune !== undefined && typeof body.prune !== 'boolean') return invalid('prune must be boolean');
    if (body.expected_revision !== undefined && typeof body.expected_revision !== 'string') return invalid('expected_revision must be a string');
    if (body.plan_hash !== undefined && (typeof body.plan_hash !== 'string' || !/^[0-9a-f]{64}$/.test(body.plan_hash))) return invalid('Invalid plan_hash');
    if (apply && body.dry_run === false && !nonempty(body.expected_revision)) return invalid('expected_revision is required');
    const desired = 'config' in body ? body.config : body;
    const identity = c.get('identity');
    const dryRun = !apply || body.dry_run !== false;
    let scheduleOps: ScheduleSyncPlan = { toSync: [], toDelete: [] };
    let errorFlowFailure: { ok: false; conflict: false; code: 'VALIDATION_ERROR'; error: string; findings: Array<{ rule: string; severity: 'error'; path: string; message: string }> } | null = null;
    const result = await withOrgTx(deps.pool, identity.orgId, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
      const current = await currentResources(client);
      const plan = planApply(current, desired, { dryRun, prune: body.prune === true, expectedPlanHash: typeof body.plan_hash === 'string' ? body.plan_hash : undefined, expectedRevision: typeof body.expected_revision === 'string' ? body.expected_revision : undefined, validator });
      if (!plan.ok || dryRun) return plan;
      if (!plan.has_changes) {
        const legacy = await client.query<{ id: string }>(
          "SELECT id FROM fl_trigger_subscriptions WHERE schedule_id IS NOT NULL AND enabled=TRUE AND (filter_ast IS NULL OR COALESCE((filter_ast->>'actionVersion')::int, 0) < $1) LIMIT 1",
          [SCHEDULE_ACTION_VERSION],
        );
        if (legacy.rows.length > 0) {
          scheduleOps = await syncSchedules(client, identity.orgId, plan.effective_resources.schedules ?? []);
          await enqueueScheduleOutbox(client, identity.orgId, scheduleOps);
        }
        return plan;
      }
      for (const flow of plan.effective_resources.flows) {
        if (!object(flow)) throw new Error('Invalid effective flow');
        await publishDefinition(client, identity.orgId, identity.actorId, flow);
      }
      for (const flow of plan.effective_resources.flows) {
        if (!object(flow) || typeof flow.slug !== 'string') throw new Error('Invalid effective flow');
        const resolved = await resolveErrorFlowId(client, flow.slug, flow);
        if (!resolved.ok) {
          errorFlowFailure = { ok: false, conflict: false, code: 'VALIDATION_ERROR', error: resolved.error, findings: [{ rule: 'ERROR_FLOW_REF', severity: 'error', path: `$.resources.flows.${flow.slug}.errorFlowSlug`, message: resolved.error }] };
          throw new Error('ROLLBACK_ERROR_FLOW');
        }
        await client.query('UPDATE fl_flows SET error_flow_id=$2,updated_at=now() WHERE slug=$1', [flow.slug, resolved.errorFlowId]);
      }
      scheduleOps = await syncSchedules(client, identity.orgId, plan.effective_resources.schedules ?? []);
      if (body.prune === true) {
        const slugs = plan.effective_resources.flows.map((flow) => { if (!object(flow) || typeof flow.slug !== 'string') throw new Error('Invalid effective flow slug'); return flow.slug; });
        const locked = await client.query<{ id: string }>('SELECT id FROM fl_flows WHERE NOT (slug = ANY($1::text[])) ORDER BY id FOR UPDATE', [slugs]);
        const prunedIds = locked.rows.map(row => row.id);
        if (prunedIds.length > 0) {
          const prunedSchedules = await client.query<{ schedule_id: string }>('SELECT DISTINCT schedule_id FROM fl_trigger_subscriptions WHERE flow_id = ANY($1::text[]) AND schedule_id IS NOT NULL AND enabled=TRUE', [prunedIds]);
          for (const row of prunedSchedules.rows) if (!scheduleOps.toDelete.includes(row.schedule_id)) scheduleOps.toDelete.push(row.schedule_id);
          await client.query(`UPDATE fl_flows SET status='inactive',error_flow_id=NULL,updated_at=now() WHERE id = ANY($1::text[]) AND status='active'`, [prunedIds]);
          await client.query(`UPDATE fl_trigger_subscriptions SET enabled=FALSE,updated_at=now() WHERE flow_id = ANY($1::text[]) AND enabled=TRUE`, [prunedIds]);
        }
      }
      await enqueueScheduleOutbox(client, identity.orgId, scheduleOps);
      await client.query(`INSERT INTO fl_config_revisions (id,org_id,revision,plan_hash,content_sha256,snapshot_json,applied_by,applied_at) VALUES ($1,$2,$3,$4,$5,$6,$7,GREATEST(clock_timestamp(),COALESCE((SELECT MAX(applied_at) + interval '1 microsecond' FROM fl_config_revisions),'-infinity'::timestamptz)))`, [randomUUID(), identity.orgId, plan.after_revision, plan.plan_hash, plan.after_content_sha256, JSON.stringify(plan.effective_resources), identity.actorId]);
      await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'admin', action: 'config.applied', resourceType: 'config_revision', resourceId: plan.after_revision, summary: `Applied config revision ${plan.after_revision}`, metadata: { plan_hash: plan.plan_hash, operations: plan.operations.length, prune: body.prune === true } });
      return plan;
    }).catch((err: unknown) => {
      if (errorFlowFailure && err instanceof Error && err.message === 'ROLLBACK_ERROR_FLOW') return errorFlowFailure;
      throw err;
    });
    if (!result.ok) return c.json(result, result.conflict ? 409 : 422);
    if (!dryRun) {
      await drainScheduleOutbox(identity.orgId);
    }
    return c.json(result);
  };
  app.post('/v1/config/plan', configHandler(false));
  app.post('/v1/config/apply', configHandler(true));

  app.get('/v1/quotas', async (c) => {
    const identity = c.get('identity');
    const result = await withOrgTx(deps.pool, identity.orgId, client => readOrgQuota(client, defaultFreshQuota));
    return c.json({ ok: true, org_id: identity.orgId, ...result.quota, is_default: result.is_default, updated_by: result.updated_by, updated_at: result.updated_at });
  });
  app.put('/v1/quotas', async (c) => {
    const identity = c.get('identity');
    if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const body = await jsonBody(c.req.raw);
    const updated = await withOrgTx(deps.pool, identity.orgId, async client => {
      await acquireQuotaLock(client, identity.orgId);
      const existing = await readOrgQuota(client, defaultFreshQuota);
      const checked = validateQuotaUpdate(body, existing.quota, effectiveQuotaCeiling, existing.is_default);
      if (!checked.ok) return checked;
      const q = checked.quota;
      const saved = await client.query<{ updated_at: Date | string }>(
        `INSERT INTO fl_org_quotas (org_id,max_runs_per_day,max_runs_per_month,max_steps_per_month,max_concurrent_runs,updated_by,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,now())
         ON CONFLICT (org_id) DO UPDATE
           SET max_runs_per_day=EXCLUDED.max_runs_per_day,
               max_runs_per_month=EXCLUDED.max_runs_per_month,
               max_steps_per_month=EXCLUDED.max_steps_per_month,
               max_concurrent_runs=EXCLUDED.max_concurrent_runs,
               updated_by=EXCLUDED.updated_by,
               updated_at=now()
         RETURNING updated_at`,
        [identity.orgId, q.max_runs_per_day, q.max_runs_per_month, q.max_steps_per_month, q.max_concurrent_runs, identity.actorId],
      );
      await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'admin', action: 'quota.updated', resourceType: 'org_quota', resourceId: identity.orgId, summary: 'Updated organization quotas', metadata: { ...q } });
      const ts = saved.rows[0]?.updated_at;
      return { ok: true as const, quota: q, updated_at: ts instanceof Date ? ts.toISOString() : typeof ts === 'string' ? ts : new Date((deps.nowSec?.() ?? Math.floor(Date.now() / 1000)) * 1000).toISOString() };
    });
    if (!updated.ok) return c.json({ ok: false, error: updated.error }, updated.status);
    return c.json({ ok: true, org_id: identity.orgId, ...updated.quota, is_default: false, updated_by: identity.actorId, updated_at: updated.updated_at });
  });
  app.put('/internal/orgs/:orgId/quotas', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    const orgId = c.req.param('orgId');
    const orgHeader = c.req.header('x-archway-org-id');
    if (!orgPattern.test(orgId) || (orgHeader !== undefined && orgHeader !== orgId) || !verifyInternalSignature(c.req.method, c.req.path, raw, c.req.header('x-archway-internal-signature'), deps.internalAuthSecret, { nowSec: deps.nowSec?.() })) return unauthorized();
    let body: unknown;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    const updated = await withOrgTx(deps.pool, orgId, async client => {
      await acquireQuotaLock(client, orgId);
      const existing = await readOrgQuota(client, defaultFreshQuota);
      const checked = validateQuotaUpdate(body, existing.quota);
      if (!checked.ok) return checked;
      const q = checked.quota;
      const saved = await client.query<{ updated_at: Date | string }>(
        `INSERT INTO fl_org_quotas (org_id,max_runs_per_day,max_runs_per_month,max_steps_per_month,max_concurrent_runs,updated_by,updated_at)
         VALUES ($1,$2,$3,$4,$5,'platform-operator',now())
         ON CONFLICT (org_id) DO UPDATE
           SET max_runs_per_day=EXCLUDED.max_runs_per_day,
               max_runs_per_month=EXCLUDED.max_runs_per_month,
               max_steps_per_month=EXCLUDED.max_steps_per_month,
               max_concurrent_runs=EXCLUDED.max_concurrent_runs,
               updated_by=EXCLUDED.updated_by,
               updated_at=now()
         RETURNING updated_at`,
        [orgId, q.max_runs_per_day, q.max_runs_per_month, q.max_steps_per_month, q.max_concurrent_runs],
      );
      await recordAuditEvent(client, { orgId, actorId: 'platform-operator', actorRole: 'operator', action: 'quota.operator_updated', resourceType: 'org_quota', resourceId: orgId, summary: 'Operator updated organization quotas', metadata: { ...q } });
      const ts = saved.rows[0]?.updated_at;
      return { ok: true as const, quota: q, updated_at: ts instanceof Date ? ts.toISOString() : typeof ts === 'string' ? ts : new Date((deps.nowSec?.() ?? Math.floor(Date.now() / 1000)) * 1000).toISOString() };
    });
    if (!updated.ok) return c.json({ ok: false, error: updated.error }, updated.status);
    return c.json({ ok: true, org_id: orgId, ...updated.quota, is_default: false, updated_by: 'platform-operator', updated_at: updated.updated_at });
  });
  app.get('/v1/usage', async (c) => {
    const identity = c.get('identity');
    const daysText = c.req.query('days');
    const days = daysText === undefined ? 30 : Number(daysText);
    if (!Number.isInteger(days) || days < 1 || days > 90) return invalid('Invalid days');
    const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    const summary = await withOrgTx(deps.pool, identity.orgId, client => readUsageSummary(client, now, days, defaultFreshQuota));
    return c.json({ ok: true, org_id: identity.orgId, ...summary });
  });
  app.get('/v1/audit/export', async (c) => {
    const identity = c.get('identity');
    if (!canExportAudit(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const format = c.req.query('format') ?? 'json';
    if (format !== 'json' && format !== 'ndjson') return invalid('Invalid format');
    const since = c.req.query('since');
    const until = c.req.query('until');
    const action = c.req.query('action');
    const cursorRaw = c.req.query('cursor');
    if (since !== undefined && !isValidRfc3339(since)) return invalid('Invalid since timestamp');
    if (until !== undefined && !isValidRfc3339(until)) return invalid('Invalid until timestamp');
    if (action !== undefined && !/^[a-z][a-z0-9_.-]{1,80}$/.test(action)) return invalid('Invalid action');
    const cursor = cursorRaw !== undefined ? decodeAuditCursor(cursorRaw) : undefined;
    if (cursorRaw !== undefined && !cursor) return invalid('Invalid cursor');
    const limitText = c.req.query('limit');
    const limit = limitText === undefined ? 500 : Number(limitText);
    if (!Number.isInteger(limit) || limit < 1 || limit > 5000) return invalid('Invalid limit');
    const page = await withOrgTx(deps.pool, identity.orgId, client => queryAuditLog(client, { since, until, action, cursor: cursor ?? undefined, limit }));
    if (format === 'ndjson') {
      const headers: Record<string, string> = {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'content-disposition': 'attachment; filename="flows-audit.ndjson"',
        'x-content-type-options': 'nosniff',
        'x-has-more': page.has_more ? 'true' : 'false',
      };
      if (page.next_cursor) headers['x-next-cursor'] = page.next_cursor;
      return new Response(formatAuditNdjson(page.entries), { status: 200, headers });
    }
    return c.json({ ok: true, org_id: identity.orgId, count: page.entries.length, has_more: page.has_more, next_cursor: page.next_cursor, entries: page.entries });
  });

  app.post('/v1/triggers/poll/:flowSlug', async (c) => {
    const identity = c.get('identity');
    if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const text = await c.req.text();
    let body: unknown;
    try { body = text.trim() ? JSON.parse(text) : {}; } catch { return invalid('Invalid JSON'); }
    if (!object(body) || scanRawSecrets(body).length > 0) return invalid('Invalid poll request');
    const flowSlug = c.req.param('flowSlug');
    const state = await withOrgTx(deps.pool, identity.orgId, async client => {
      const flow = await client.query<{ id: string; slug: string; active_version_id: string; definition_json: ObjectValue }>(
        "SELECT f.id,f.slug,f.active_version_id,v.definition_json FROM fl_flows f JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id WHERE f.slug=$1 AND f.status='active'",
        [flowSlug],
      );
      if (!flow.rows[0]) return null;
      const subflows = await resolveSubflowSnapshots(client, flow.rows[0].definition_json);
      const cursorRow = await client.query<{ value_json: unknown }>("SELECT value_json FROM fl_state_kv WHERE namespace='poll_cursor' AND key=$1", [flowSlug]);
      const rawCursor = cursorRow.rows[0]?.value_json;
      const cursor = object(rawCursor) && typeof rawCursor.cursor === 'string' ? rawCursor.cursor : typeof rawCursor === 'string' ? rawCursor : null;
      return { flow: flow.rows[0], subflows, cursor };
    });
    if (!state) return c.json({ ok: false, error: 'not_found' }, 404);
    let items: readonly PollSourceItem[];
    let nextCursor: string | undefined;
    if (body.items !== undefined) {
      if (!Array.isArray(body.items) || (body.nextCursor !== undefined && typeof body.nextCursor !== 'string')) return invalid('Invalid poll items');
      for (const item of body.items) {
        if (!object(item) || !nonempty(item.key) || item.key.length > 128 || /\s/.test(item.key) || !object(item.payload)) return invalid('Invalid poll item');
      }
      items = body.items as PollSourceItem[];
      nextCursor = typeof body.nextCursor === 'string' ? body.nextCursor : undefined;
    } else if (deps.pollSource) {
      const batch = await deps.pollSource({ orgId: identity.orgId, flowSlug, cursor: state.cursor, definition: state.flow.definition_json });
      if (!batch || !Array.isArray(batch.items) || scanRawSecrets(batch).length > 0) return invalid('Invalid poll source response');
      for (const item of batch.items) {
        if (!object(item) || !nonempty(item.key) || item.key.length > 128 || /\s/.test(item.key) || !object(item.payload)) return invalid('Invalid poll item');
      }
      items = batch.items;
      nextCursor = batch.nextCursor;
    } else return invalid('Poll items or pollSource adapter required');

    const started: Array<{ key: string; workflow_id: string; run_id: string }> = [];
    const duplicates: Array<{ key: string; workflow_id: string }> = [];
    const failures: Array<{ key: string; workflow_id: string; error: string }> = [];
    let quotaFailure: QuotaExceededError | null = null;
    for (const item of items) {
      const workflowId = `${identity.orgId}:${flowSlug}:poll:${item.key}`;
      const triggerEventId = `poll:${flowSlug}:${item.key}`;
      const runRecordId = randomUUID();
      const attemptRunId = `pending:${runRecordId}`;
      let claimed;
      try {
        claimed = await withOrgTx(deps.pool, identity.orgId, async client => {
          const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
          const res = await client.query<{ id: string; flow_version_id: string; trigger_payload_json: unknown; person_key: string | null; cancel_on_withdrawal: boolean; prev_status?: string | null }>(
            `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,started_at,lease_expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,to_timestamp($11::double precision),to_timestamp($11::double precision + 60))
             ON CONFLICT (org_id,workflow_id) DO UPDATE
               SET run_id=EXCLUDED.run_id,
                   status='pending',
                   started_at=CASE WHEN fl_runs.status='start_failed' THEN to_timestamp($11::double precision) ELSE fl_runs.started_at END,
                   lease_expires_at=to_timestamp($11::double precision + 60),
                   finished_at=NULL,
                   error_summary=CASE WHEN fl_runs.status='start_failed' THEN NULL ELSE 'uncertain_in_flight' END
               WHERE fl_runs.status='start_failed'
                  OR (fl_runs.status='pending' AND fl_runs.error_summary='uncertain_start')
                  OR (fl_runs.status='pending' AND fl_runs.error_summary IS DISTINCT FROM 'confirmed_started_unrecorded' AND COALESCE(fl_runs.lease_expires_at, fl_runs.started_at + interval '60 seconds') <= to_timestamp($11::double precision))
                  OR (fl_runs.status='timed_out' AND fl_runs.run_id LIKE 'pending:%' AND fl_runs.error_summary IS DISTINCT FROM 'confirmed_started_unrecorded')
             RETURNING id,flow_version_id,trigger_payload_json,person_key,cancel_on_withdrawal,OLD.status AS prev_status`,
            [runRecordId, identity.orgId, state.flow.id, state.flow.active_version_id, workflowId, attemptRunId, triggerEventId, JSON.stringify(item.payload), personKey(item.payload) ?? null, cancelOnWithdrawal(state.flow.definition_json), now],
          );
          const row = res.rows[0];
          if (!row) {
            const currentRun = await client.query<{ status: string; error_summary?: string | null }>('SELECT status,error_summary FROM fl_runs WHERE workflow_id=$1', [workflowId]);
            return currentRun.rows[0]?.status === 'pending' && currentRun.rows[0]?.error_summary !== 'confirmed_started_unrecorded' ? { kind: 'in_progress' as const } : { kind: 'duplicate' as const };
          }
          if (row.prev_status === 'timed_out') {
            await consumeQuota(client, identity.orgId, now, row.id, false);
          } else if (row.prev_status !== 'pending') {
            await consumeQuota(client, identity.orgId, now, row.id, true);
          }
          const storedPayload = object(row.trigger_payload_json) ? row.trigger_payload_json : item.payload;
          if (row.flow_version_id === state.flow.active_version_id) {
            return { kind: 'claimed' as const, id: row.id, attemptRunId, versionId: row.flow_version_id, definition: state.flow.definition_json, subflows: state.subflows, payload: storedPayload, person: row.person_key ?? personKey(storedPayload), cancel: row.cancel_on_withdrawal };
          }
          const pinned = await client.query<{ definition_json: ObjectValue }>('SELECT definition_json FROM fl_flow_versions WHERE flow_id=$1 AND id=$2', [state.flow.id, row.flow_version_id]);
          const def = pinned.rows[0]?.definition_json ?? state.flow.definition_json;
          return { kind: 'claimed' as const, id: row.id, attemptRunId, versionId: row.flow_version_id, definition: def, subflows: await resolveSubflowSnapshots(client, def), payload: storedPayload, person: row.person_key ?? personKey(storedPayload), cancel: row.cancel_on_withdrawal };
        });
      } catch (error) {
        if (error instanceof QuotaExceededError) {
          quotaFailure ??= error;
          break;
        }
        throw error;
      }
      if (claimed.kind === 'in_progress') { failures.push({ key: item.key, workflow_id: workflowId, error: 'delivery_in_progress' }); continue; }
      if (claimed.kind === 'duplicate') { duplicates.push({ key: item.key, workflow_id: workflowId }); continue; }
      const claimedId = claimed.id;
      const claimedAttempt = claimed.attemptRunId;
      let run: StartWorkflowResult;
      try {
        run = await deps.workflowStarter.startWorkflow({
          workflowId, orgId: identity.orgId, flowId: state.flow.id, flowSlug, flowVersionId: claimed.versionId,
          runRecordId: claimedId, definition: claimed.definition, ...(Object.keys(claimed.subflows).length > 0 ? { subflows: claimed.subflows } : {}), triggerEventId, event: claimed.payload, ...(claimed.person ? { personKey: claimed.person } : {}), cancelOnWithdrawal: claimed.cancel,
        });
        if (run.workflowId !== workflowId || !nonempty(run.runId)) throw new Error('Invalid workflow starter result');
      } catch (error) {
        const summary = (error instanceof Error ? error.message : String(error)).slice(0, 500);
        if (isConfirmedNotStarted(error)) {
          await withOrgTx(deps.pool, identity.orgId, async client => {
            const transitioned = await markRunStartFailedAndRefund(client, identity.orgId, claimedId, claimedAttempt, summary, deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
            if (!transitioned) await markRunUncertainStart(client, claimedId, claimedAttempt);
          });
        } else if (isConfirmedStarted(error)) {
          await withOrgTx(deps.pool, identity.orgId, client => markRunConfirmedStartedUnrecorded(client, claimedId, claimedAttempt));
        } else {
          await withOrgTx(deps.pool, identity.orgId, client => markRunUncertainStart(client, claimedId, claimedAttempt));
        }
        failures.push({ key: item.key, workflow_id: workflowId, error: summary });
        continue;
      }
      try {
        await withOrgTx(deps.pool, identity.orgId, client => client.query("UPDATE fl_runs SET run_id=$2,status=CASE WHEN status='pending' OR status='timed_out' THEN 'running' ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$3 OR (run_id LIKE 'pending:%' AND status='timed_out'))", [claimedId, run.runId, claimedAttempt]));
      } catch (error) {
        await withOrgTx(deps.pool, identity.orgId, client => markRunConfirmedStartedUnrecorded(client, claimedId, claimedAttempt)).catch(() => {});
        const summary = (error instanceof Error ? error.message : String(error)).slice(0, 500);
        failures.push({ key: item.key, workflow_id: workflowId, error: summary });
        continue;
      }
      if (run.alreadyExists) duplicates.push({ key: item.key, workflow_id: workflowId });
      else started.push({ key: item.key, workflow_id: workflowId, run_id: run.runId });
    }
    if (failures.length > 0) return c.json({ ok: false, status: 'retryable_error', flow_slug: flowSlug, started, duplicates, failures }, 503);
    if (quotaFailure) return quotaExceededResponse(quotaFailure, { extra: { flow_slug: flowSlug, cursor: state.cursor, started, duplicates } });
    if (nextCursor !== undefined) {
      await withOrgTx(deps.pool, identity.orgId, client => client.query(
        "INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,'poll_cursor',$2,$3,NULL) ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()",
        [identity.orgId, flowSlug, JSON.stringify({ cursor: nextCursor })],
      ));
    }
    return c.json({ ok: true, flow_slug: flowSlug, cursor: nextCursor ?? state.cursor, started, duplicates }, 202);
  });

  app.post('/v1/ingress/webhooks/:token', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer()); const tokenHash = sha256Hex(c.req.param('token'));
    const lookup = await lookupSubscriptionByTokenHash(deps.pool, tokenHash); if (!lookup) return unauthorized();
    const flow = await withOrgTx(deps.pool, lookup.org_id, async client => {
      const rows = await client.query<{ id: string; slug: string; version_id: string; definition_json: ObjectValue; webhook_secret_ref: string | null }>(`SELECT f.id,f.slug,v.id AS version_id,v.definition_json,s.webhook_secret_ref FROM fl_trigger_subscriptions s JOIN fl_flows f ON f.org_id=s.org_id AND f.id=s.flow_id JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id WHERE s.id=$1 AND s.subscription_token_hash=$2 AND s.enabled AND s.trigger_kind='webhook' AND s.flow_version_id=f.active_version_id AND f.status='active'`, [lookup.subscription_id, tokenHash]);
      if (!rows.rows[0]) return null;
      const subflows = await resolveSubflowSnapshots(client, rows.rows[0].definition_json);
      return { ...rows.rows[0], subflows };
    });
    if (!flow) return unauthorized();
    const webhookSignature = c.req.header('x-archway-signature');
    let verifiedSignature: { timestamp: number; matchedSignatureHex: string } | null = null;
    if (flow.webhook_secret_ref) {
      let secret: string | null = null; try { secret = await deps.webhookSecretResolver?.(flow.webhook_secret_ref, lookup.org_id) ?? null; } catch { return unauthorized(); }
      const checked = secret ? verifyWebhookSignatureDetailed(raw, webhookSignature, secret, { nowSec: deps.nowSec?.() }) : { ok: false as const };
      if (!checked.ok) return unauthorized();
      verifiedSignature = { timestamp: checked.timestamp, matchedSignatureHex: checked.matchedSignatureHex };
    }
    const limited = rateLimit('webhook', lookup.org_id); if (limited) return limited;
    let event: unknown; try { event = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch { return invalid('Invalid JSON'); }
    if (!object(event) || scanRawSecrets(event).length) return invalid('Invalid webhook payload');
    const isSyncDef = (def: ObjectValue) => Array.isArray(def.nodes) && def.nodes.some(node => object(node) && node.type === 'respond_to_webhook');
    const sigDigest = verifiedSignature ? sha256Hex(`${tokenHash}:${verifiedSignature.timestamp}:${verifiedSignature.matchedSignatureHex}`) : null;
    const replayNonce = sigDigest ? randomUUID() : null;
    const initialId = randomUUID();
    const attemptRunId = `pending:${initialId}`;
    const eventId = sigDigest ? `wh_${sigDigest.slice(0, 32)}` : randomUUID();
    const workflowId = `${lookup.org_id}:${flow.slug}:webhook:${eventId}`;
    class UnauthorizedWebhookClaim extends Error {}
    class DuplicateWebhookClaim extends Error {}
    class SyncWebhookUnavailable extends Error {}
    type WebhookClaimResult =
      | { kind: 'duplicate' }
      | { kind: 'in_progress' }
      | { kind: 'claimed'; id: string; attemptRunId: string; versionId: string; definition: ObjectValue; subflows: Record<string, ObjectValue>; event: ObjectValue; personKey: string | undefined; cancel: boolean };
    let claimed: WebhookClaimResult;
    try {
      claimed = await withOrgTx(deps.pool, lookup.org_id, async client => {
        const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
        if (verifiedSignature && sigDigest && replayNonce) {
          const replayGuard = await client.query(
            `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
             VALUES ($1,'webhook_signature',$2,$3,to_timestamp($4::double precision),to_timestamp($4::double precision + 60))
             ON CONFLICT (org_id,scope,dedupe_key) DO UPDATE
               SET metadata_json=EXCLUDED.metadata_json,created_at=EXCLUDED.created_at,expires_at=EXCLUDED.expires_at
               WHERE (fl_dedupe_keys.expires_at IS NOT NULL AND fl_dedupe_keys.expires_at <= to_timestamp($4::double precision))
                  OR fl_dedupe_keys.metadata_json->>'state' = 'uncertain'
             RETURNING dedupe_key`,
            [lookup.org_id, sigDigest, JSON.stringify({ state: 'pending', nonce: replayNonce }), now],
          );
          if (replayGuard.rowCount === 0) {
            const existingGuard = await client.query<{ metadata_json: { state?: string } | null }>(
              "SELECT metadata_json FROM fl_dedupe_keys WHERE scope='webhook_signature' AND dedupe_key=$1",
              [sigDigest],
            );
            return existingGuard.rows[0]?.metadata_json?.state === 'pending'
              ? { kind: 'in_progress' as const }
              : { kind: 'duplicate' as const };
          }
        }
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,started_at,lease_expires_at) SELECT $1,$2,f.id,f.active_version_id,$3,$4,'pending',$5,$6,$11,$12,to_timestamp($13::double precision),to_timestamp($13::double precision + 60) FROM fl_flows f JOIN fl_trigger_subscriptions s ON s.org_id=f.org_id AND s.flow_id=f.id AND s.flow_version_id=f.active_version_id WHERE f.id=$7 AND f.status='active' AND s.id=$8 AND s.enabled AND s.subscription_token_hash=$9 AND f.active_version_id=$10 ON CONFLICT (org_id,workflow_id) DO NOTHING RETURNING id`,
          [initialId, lookup.org_id, workflowId, attemptRunId, eventId, JSON.stringify(event), flow.id, lookup.subscription_id, tokenHash, flow.version_id, personKey(event) ?? null, cancelOnWithdrawal(flow.definition_json), now],
        );
        if (inserted.rows[0]) {
          if (isSyncDef(flow.definition_json) && !deps.workflowStarter.startSyncWebhook) throw new SyncWebhookUnavailable();
          await consumeQuota(client, lookup.org_id, now, inserted.rows[0].id, true);
          return { kind: 'claimed' as const, id: inserted.rows[0].id, attemptRunId, versionId: flow.version_id, definition: flow.definition_json, subflows: flow.subflows, event: event as ObjectValue, personKey: personKey(event), cancel: cancelOnWithdrawal(flow.definition_json) };
        }
        if (sigDigest) {
          const reclaimed = await client.query<{ id: string; flow_version_id: string; trigger_payload_json: ObjectValue; person_key: string | null; cancel_on_withdrawal: boolean; prev_status?: string | null }>(
            `UPDATE fl_runs SET status='pending',run_id=$2,started_at=CASE WHEN status='start_failed' THEN to_timestamp($7::double precision) ELSE started_at END,lease_expires_at=to_timestamp($7::double precision + 60),finished_at=NULL,error_summary=CASE WHEN status='start_failed' THEN NULL ELSE 'uncertain_in_flight' END
             WHERE workflow_id=$1
               AND (
                 status='start_failed'
                 OR (status='pending' AND error_summary='uncertain_start')
                 OR (status='pending' AND error_summary IS DISTINCT FROM 'confirmed_started_unrecorded' AND COALESCE(lease_expires_at, started_at + interval '60 seconds') <= to_timestamp($7::double precision))
                 OR (status='timed_out' AND run_id LIKE 'pending:%' AND error_summary IS DISTINCT FROM 'confirmed_started_unrecorded')
               )
               AND EXISTS (SELECT 1 FROM fl_flows f JOIN fl_trigger_subscriptions s ON s.org_id=f.org_id AND s.flow_id=f.id AND s.flow_version_id=f.active_version_id WHERE f.id=$3 AND f.status='active' AND s.id=$4 AND s.enabled AND s.subscription_token_hash=$5 AND f.active_version_id=$6)
             RETURNING id,flow_version_id,trigger_payload_json,person_key,cancel_on_withdrawal,OLD.status AS prev_status`,
            [workflowId, attemptRunId, flow.id, lookup.subscription_id, tokenHash, flow.version_id, now],
          );
          if (reclaimed.rows[0]) {
            const row = reclaimed.rows[0];
            let definition = flow.definition_json;
            let subflows = flow.subflows;
            if (row.flow_version_id !== flow.version_id) {
              const ver = await client.query<{ definition_json: ObjectValue }>('SELECT definition_json FROM fl_flow_versions WHERE id=$1', [row.flow_version_id]);
              if (ver.rows[0]) {
                definition = ver.rows[0].definition_json;
                subflows = await resolveSubflowSnapshots(client, definition);
              }
            }
            if (isSyncDef(definition) && !deps.workflowStarter.startSyncWebhook) throw new SyncWebhookUnavailable();
            if (row.prev_status === 'timed_out') {
              await consumeQuota(client, lookup.org_id, now, row.id, false);
            } else if (row.prev_status !== 'pending') {
              await consumeQuota(client, lookup.org_id, now, row.id, true);
            }
            return { kind: 'claimed' as const, id: row.id, attemptRunId, versionId: row.flow_version_id, definition, subflows, event: object(row.trigger_payload_json) ? row.trigger_payload_json : event as ObjectValue, personKey: row.person_key ?? undefined, cancel: Boolean(row.cancel_on_withdrawal) };
          }
          const activeSub = await client.query('SELECT 1 FROM fl_flows f JOIN fl_trigger_subscriptions s ON s.org_id=f.org_id AND s.flow_id=f.id AND s.flow_version_id=f.active_version_id WHERE f.id=$1 AND f.status=\'active\' AND s.id=$2 AND s.enabled AND s.subscription_token_hash=$3 AND f.active_version_id=$4', [flow.id, lookup.subscription_id, tokenHash, flow.version_id]);
          if (activeSub.rows[0]) throw new DuplicateWebhookClaim();
        }
        throw new UnauthorizedWebhookClaim();
      });
    } catch (error) {
      if (error instanceof UnauthorizedWebhookClaim) return unauthorized();
      if (error instanceof DuplicateWebhookClaim) return c.json({ ok: false, error: 'duplicate_webhook_signature' }, 409);
      if (error instanceof SyncWebhookUnavailable) return c.json({ ok: false, error: 'sync_webhook_unavailable' }, 503);
      if (error instanceof QuotaExceededError) return quotaExceededResponse(error, { redactDetails: true });
      throw error;
    }
    if (claimed.kind === 'in_progress') return c.json({ ok: false, error: 'delivery_in_progress' }, 503, { 'Retry-After': '1' });
    if (claimed.kind === 'duplicate') return c.json({ ok: false, error: 'duplicate_webhook_signature' }, 409);
    const id = claimed.id;
    const claimedAttempt = claimed.attemptRunId;
    const effectiveSync = isSyncDef(claimed.definition);
    const sealAcceptedGuard = async (client: PoolClient) => {
      if (!verifiedSignature || !sigDigest || !replayNonce) return;
      const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
      const expiresAtSec = Math.max(now + 301, verifiedSignature.timestamp + 301);
      await client.query(
        `UPDATE fl_dedupe_keys SET metadata_json=$3,expires_at=to_timestamp($4::double precision)
         WHERE scope='webhook_signature' AND dedupe_key=$1 AND metadata_json->>'nonce'=$2`,
        [sigDigest, replayNonce, JSON.stringify({ state: 'accepted', nonce: replayNonce }), expiresAtSec],
      );
    };
    const markGuardUncertain = async (client: PoolClient) => {
      if (!verifiedSignature || !sigDigest || !replayNonce) return;
      const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
      const expiresAtSec = Math.max(now + 301, verifiedSignature.timestamp + 301);
      await client.query(
        `UPDATE fl_dedupe_keys SET metadata_json=$3,expires_at=to_timestamp($4::double precision)
         WHERE scope='webhook_signature' AND dedupe_key=$1 AND metadata_json->>'nonce'=$2`,
        [sigDigest, replayNonce, JSON.stringify({ state: 'uncertain', nonce: replayNonce }), expiresAtSec],
      );
    };
    const markStartFailed = async () => withOrgTx(deps.pool, lookup.org_id, async client => {
      const transitioned = await markRunStartFailedAndRefund(client, lookup.org_id, id, claimedAttempt, 'Workflow start failed', deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
      if (transitioned) {
        if (sigDigest && replayNonce) {
          await client.query("DELETE FROM fl_dedupe_keys WHERE scope='webhook_signature' AND dedupe_key=$1 AND metadata_json->>'nonce'=$2", [sigDigest, replayNonce]);
        }
      } else {
        await markRunUncertainStart(client, id, claimedAttempt);
        await markGuardUncertain(client);
      }
    });
    const request: StartWorkflowRequest = { workflowId, orgId: lookup.org_id, flowId: flow.id, flowSlug: flow.slug, flowVersionId: claimed.versionId, runRecordId: id, definition: claimed.definition, ...(Object.keys(claimed.subflows).length > 0 ? { subflows: claimed.subflows } : {}), triggerEventId: eventId, event: claimed.event, ...(claimed.personKey ? { personKey: claimed.personKey } : {}), cancelOnWithdrawal: claimed.cancel };
    if (effectiveSync && deps.workflowStarter.startSyncWebhook) {
      let response: SyncWebhookResult;
      try {
        response = await deps.workflowStarter.startSyncWebhook(request);
      } catch (error) {
        if (isConfirmedNotStarted(error)) {
          await markStartFailed();
          return c.json({ ok: false, error: 'workflow_start_failed' }, 503);
        }
        if (isConfirmedStarted(error)) {
          await withOrgTx(deps.pool, lookup.org_id, async client => {
            await markRunConfirmedStartedUnrecorded(client, id, claimedAttempt);
            await sealAcceptedGuard(client);
          });
        } else {
          await withOrgTx(deps.pool, lookup.org_id, async client => {
            await markRunUncertainStart(client, id, claimedAttempt);
            await markGuardUncertain(client);
          });
        }
        const timeout = (error instanceof WorkflowBridgeError && error.status === 504) || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'));
        return c.json({ ok: false, error: timeout ? 'webhook_response_timeout' : 'webhook_execution_failed' }, timeout ? 504 : 502);
      }
      try {
        await withOrgTx(deps.pool, lookup.org_id, async client => {
          await client.query("UPDATE fl_runs SET run_id=COALESCE($2,run_id),status=CASE WHEN status='pending' OR status='timed_out' THEN $3 ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN (status='pending' OR status='timed_out') AND $3 IN ('succeeded','failed','cancelled','timed_out') THEN now() WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$4 OR (run_id LIKE 'pending:%' AND status='timed_out'))", [id, nonempty(response.runId) ? response.runId : null, normalizedRunStatus(response.runStatus), claimedAttempt]);
          await sealAcceptedGuard(client);
        });
      } catch {
        await withOrgTx(deps.pool, lookup.org_id, async client => {
          await markRunConfirmedStartedUnrecorded(client, id, claimedAttempt);
          await sealAcceptedGuard(client);
        }).catch(() => {});
        return c.json({ ok: false, error: 'run_persistence_failed' }, 503);
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers ?? {})) {
        const lower = name.toLowerCase();
        const allowed = ['content-type', 'cache-control', 'content-language', 'etag', 'vary'].includes(lower) || (lower.startsWith('x-') && !lower.startsWith('x-forwarded-'));
        if (allowed && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) && typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value)) {
          try { headers.set(name, value); } catch {}
        }
      }
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
      const nullBodyStatus = response.status === 204 || response.status === 205 || response.status === 304;
      if (nullBodyStatus) {
        headers.delete('content-type');
        return new Response(null, { status: response.status, headers });
      }
      const isJsonBody = response.body !== null && response.body !== undefined && typeof response.body !== 'string';
      if (isJsonBody && !headers.has('content-type')) headers.set('content-type', 'application/json');
      const body = response.body === null || response.body === undefined ? null : typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
      return new Response(body, { status: response.status, headers });
    }
    let run: StartWorkflowResult;
    try {
      run = await deps.workflowStarter.startWorkflow(request);
      if (run.workflowId !== workflowId || !nonempty(run.runId)) throw new Error('Invalid workflow starter result');
    } catch (error) {
      if (isConfirmedNotStarted(error)) {
        await markStartFailed();
        return c.json({ ok: false, error: 'workflow_start_failed' }, 503);
      }
      if (isConfirmedStarted(error)) {
        await withOrgTx(deps.pool, lookup.org_id, async client => {
          await markRunConfirmedStartedUnrecorded(client, id, claimedAttempt);
          await sealAcceptedGuard(client);
        });
      } else {
        await withOrgTx(deps.pool, lookup.org_id, async client => {
          await markRunUncertainStart(client, id, claimedAttempt);
          await markGuardUncertain(client);
        });
      }
      return c.json({ ok: false, error: 'workflow_start_uncertain' }, 504);
    }
    try {
      await withOrgTx(deps.pool, lookup.org_id, async client => {
        await client.query("UPDATE fl_runs SET run_id=$2,status=CASE WHEN status='pending' OR status='timed_out' THEN 'running' ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$3 OR (run_id LIKE 'pending:%' AND status='timed_out'))", [id, run.runId, claimedAttempt]);
        await sealAcceptedGuard(client);
      });
    } catch {
      await withOrgTx(deps.pool, lookup.org_id, async client => {
        await markRunConfirmedStartedUnrecorded(client, id, claimedAttempt);
        await sealAcceptedGuard(client);
      }).catch(() => {});
      return c.json({ ok: false, error: 'run_persistence_failed' }, 503);
    }
    return c.json({ ok: true, workflow_id: workflowId, run_id: run.runId }, 202);
  });

  app.post('/v1/ingress/action-ledger/:orgSlug', async c => {
    const rawBody = Buffer.from(await c.req.arrayBuffer());
    const ledger = deps.ledgerWebhookResolver ? await deps.ledgerWebhookResolver(c.req.param('orgSlug')) : null;
    if (!ledger || !orgPattern.test(ledger.orgId) || !verifyWebhookSignature(rawBody, c.req.header('x-archway-signature'), ledger.webhookSecret, { nowSec: deps.nowSec?.() })) return unauthorized();
    let body: unknown;
    try { body = JSON.parse(rawBody.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    if (!object(body)) return invalid('Invalid decision event');
    if (typeof body.event_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/.test(body.event_id) || typeof body.action_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(body.action_id) || !['approved', 'declined', 'cancelled', 'expired'].includes(body.decision as string)) return invalid('Invalid decision event');
    const decision = body.decision as LedgerDecision;
    if (body.warrant_token != null && (typeof body.warrant_token !== 'string' || body.warrant_token.length < 1 || body.warrant_token.length > 8192 || /[\s\x00-\x1f\x7f]/.test(body.warrant_token))) return invalid('Invalid warrant_token');
    if (body.warrant_token != null && decision !== 'approved') return invalid('warrant_token is only allowed for approved decisions');
    if (body.workflow_id != null && (typeof body.workflow_id !== 'string' || body.workflow_id.length < 1 || body.workflow_id.length > 256 || /[\s\x00-\x1f\x7f]/.test(body.workflow_id))) return invalid('Invalid workflow_id');
    if (body.reason != null && (typeof body.reason !== 'string' || body.reason.length > 1000 || scanRawSecrets(body.reason).length > 0)) return invalid('Invalid reason');
    if (body.decided_at != null && (typeof body.decided_at !== 'string' || body.decided_at.length < 1 || body.decided_at.length > 64 || scanRawSecrets(body.decided_at).length > 0)) return invalid('Invalid decided_at');
    const eventId = body.event_id, actionId = body.action_id;
    const workflowId = body.workflow_id as string | null | undefined;
    const warrantToken = body.warrant_token as string | null | undefined;
    const reason = body.reason as string | null | undefined;
    const decidedAt = body.decided_at as string | null | undefined;
    const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    const readClaim = (client: PoolClient) => client.query<{ metadata_json: { state?: string } | null }>("SELECT metadata_json FROM fl_dedupe_keys WHERE scope=$1 AND dedupe_key=$2 AND (expires_at IS NULL OR expires_at > to_timestamp($3::double precision))", ['ledger_webhook', eventId, now]);
    const existing = await withOrgTx(deps.pool, ledger.orgId, readClaim);
    if (existing.rows.length) {
      if (existing.rows[0]?.metadata_json?.state === 'signalled') return c.json({ ok: true, duplicate: true });
      return c.json({ ok: false, error: 'delivery_in_progress' }, 503, { 'Retry-After': '1' });
    }
    if (!deps.workflowStarter.signalDecision) return c.json({ ok: false, error: 'decision_signal_unavailable' }, 503);
    const nonce = randomUUID();
    const claim = await withOrgTx(deps.pool, ledger.orgId, async client => {
      const runs = workflowId != null
        ? await client.query<{ workflow_id: string }>("SELECT r.workflow_id FROM fl_runs r JOIN fl_run_steps s ON s.org_id=r.org_id AND s.run_record_id=r.id WHERE r.workflow_id=$1 AND s.ledger_action_id=$2 AND r.status IN ('pending', 'queued', 'running', 'waiting', 'waiting_approval') LIMIT 1", [workflowId, actionId])
        : await client.query<{ workflow_id: string }>(`SELECT r.workflow_id FROM fl_runs r JOIN fl_run_steps s ON s.org_id = r.org_id AND s.run_record_id = r.id WHERE s.ledger_action_id = $1 AND r.status IN ('pending', 'queued', 'running', 'waiting', 'waiting_approval') ORDER BY r.started_at DESC, r.id DESC LIMIT 1`, [actionId]);
      const target = runs.rows[0]?.workflow_id;
      if (!target) {
        const concurrent = await readClaim(client);
        if (concurrent.rows.length) return concurrent.rows[0]?.metadata_json?.state === 'signalled' ? { kind: 'duplicate' } as const : { kind: 'pending' } as const;
        return { kind: 'not_found' } as const;
      }
      const inserted = await client.query(`INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at) VALUES ($1,'ledger_webhook',$2,$3,to_timestamp($4::double precision),to_timestamp($4::double precision + 60)) ON CONFLICT (org_id,scope,dedupe_key) DO UPDATE SET metadata_json=EXCLUDED.metadata_json,created_at=EXCLUDED.created_at,expires_at=EXCLUDED.expires_at WHERE fl_dedupe_keys.expires_at IS NOT NULL AND fl_dedupe_keys.expires_at <= to_timestamp($4::double precision) RETURNING dedupe_key`, [ledger.orgId, eventId, JSON.stringify({ state: 'pending', nonce, action_id: actionId, decision, workflow_id: target }), now]);
      if (inserted.rowCount !== 0) return { kind: 'claimed', workflowId: target } as const;
      const conflict = await readClaim(client);
      return conflict.rows[0]?.metadata_json?.state === 'signalled' ? { kind: 'duplicate' } as const : { kind: 'pending' } as const;
    });
    if (claim.kind === 'duplicate') return c.json({ ok: true, duplicate: true });
    if (claim.kind === 'pending') return c.json({ ok: false, error: 'delivery_in_progress' }, 503, { 'Retry-After': '1' });
    if (claim.kind === 'not_found') return rateLimit('ledger', ledger.orgId) ?? c.json({ ok: false, error: 'not_found' }, 404);
    const releaseClaim = () => withOrgTx(deps.pool, ledger.orgId, client => client.query("DELETE FROM fl_dedupe_keys WHERE scope=$1 AND dedupe_key=$2 AND metadata_json->>'state'='pending' AND metadata_json->>'nonce'=$3", ['ledger_webhook', eventId, nonce]));
    const tryReleaseExpiringClaim = async () => { try { await releaseClaim(); } catch {} };
    const limited = rateLimit('ledger', ledger.orgId);
    if (limited) { await releaseClaim(); return limited; }
    try {
      await deps.workflowStarter.signalDecision({ workflowId: claim.workflowId, orgId: ledger.orgId, actionId, decision, ...(warrantToken != null ? { warrantToken } : {}), ...(decidedAt != null ? { decidedAt } : {}), ...(reason != null ? { reason } : {}) });
    } catch {
      await tryReleaseExpiringClaim();
      return c.json({ ok: false, error: 'decision_signal_failed' }, 503);
    }
    try {
      const updated = await withOrgTx(deps.pool, ledger.orgId, client => client.query("UPDATE fl_dedupe_keys SET metadata_json=metadata_json || '{\"state\":\"signalled\"}'::jsonb, expires_at=to_timestamp($4::double precision + 86400) WHERE scope=$1 AND dedupe_key=$2 AND metadata_json->>'nonce'=$3", ['ledger_webhook', eventId, nonce, now]));
      if (updated.rowCount !== 1) return c.json({ ok: false, error: 'decision_signal_unconfirmed' }, 503);
    } catch {
      return c.json({ ok: false, error: 'decision_signal_unconfirmed' }, 503);
    }
    return c.json({ ok: true, duplicate: false, signalled: true, workflow_id: claim.workflowId, action_id: actionId, decision });
  });

  app.post('/v1/ingress/connections/:orgSlug/consent-withdrawal', async c => {
    const raw = Buffer.from(await c.req.arrayBuffer()); const ingress = await deps.ingressResolver(c.req.param('orgSlug'));
    if (!ingress || !orgPattern.test(ingress.orgId) || !verifyWebhookSignature(raw, c.req.header('x-archway-signature'), ingress.webhookSecret, { nowSec: deps.nowSec?.() })) return unauthorized();
    const limited = rateLimit('connections', ingress.orgId); if (limited) return limited;
    let event: unknown; try { event = JSON.parse(raw.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    if (!object(event) || !nonempty(event.event_id) || !nonempty(event.person_key) || (event.reason !== undefined && typeof event.reason !== 'string')) return invalid('Invalid consent withdrawal');
    try { return c.json({ ok: true, signalled: await signalWithdrawal(ingress.orgId, event.person_key, event.event_id, event.reason as string | undefined) }); }
    catch { return c.json({ ok: false, error: 'consent_signal_failed' }, 503); }
  });
  app.post('/v1/ingress/connections/:orgSlug', async (c) => {
    const rawBody = Buffer.from(await c.req.arrayBuffer());
    const ingress = await deps.ingressResolver(c.req.param('orgSlug'));
    if (!ingress || !orgPattern.test(ingress.orgId) || !verifyWebhookSignature(rawBody, c.req.header('x-archway-signature'), ingress.webhookSecret, { nowSec: deps.nowSec?.() })) return unauthorized();
    const limited = rateLimit('connections', ingress.orgId); if (limited) return limited;
    let event: unknown;
    try { event = JSON.parse(rawBody.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    if (!object(event) || (typeof event.event_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/.test(event.event_id)) || !nonempty(event.event_name) || scanRawSecrets(event).length) return invalid('Invalid event');
    const eventId = event.event_id;
    const eventName = event.event_name;
    let signalled: string[] | undefined;
    if (eventName === 'consent_updated' && object(event.consent) && (event.consent.scope === 'denied' || event.consent.gpc === true)) {
      const person = personKey(event); if (!person) return invalid('Missing person key');
      try { signalled = await signalWithdrawal(ingress.orgId, person, eventId); } catch { return c.json({ ok: false, error: 'consent_signal_failed' }, 503); }
    }
    const subscriptions = await withOrgTx(deps.pool, ingress.orgId, (client) => client.query<{ flow_id: string }>(
      `SELECT DISTINCT flow_id FROM (
         SELECT flow_id FROM fl_trigger_subscriptions WHERE enabled=TRUE AND trigger_kind='connections_event' AND event_name=$1
         UNION
         SELECT flow_id FROM fl_runs WHERE trigger_event_id=$2 AND (status IN ('start_failed','pending') OR (status='timed_out' AND run_id LIKE 'pending:%'))
       ) candidates ORDER BY flow_id`,
      [eventName, eventId],
    ));
    const started: Array<{ flow_slug: string; workflow_id: string; run_id: string }> = [];
    const duplicates: Array<{ flow_slug: string; workflow_id: string }> = [];
    const failures: Array<{ flow_slug: string; workflow_id: string; error: string }> = [];
    let quotaFailure: QuotaExceededError | null = null;
    for (const candidate of subscriptions.rows) {
      let claim;
      try {
        claim = await withOrgTx(deps.pool, ingress.orgId, async (client) => {
          const result = await client.query<Pick<FlowRow, 'id' | 'slug' | 'active_version_id' | 'status'> & { definition_json: ObjectValue | null }>(
            `SELECT f.id,f.slug,f.active_version_id,f.status,v.definition_json
             FROM fl_flows f LEFT JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id
             WHERE f.id=$1 FOR SHARE OF f`, [candidate.flow_id],
          );
          const flow = result.rows[0];
          if (!flow || flow.status !== 'active') return { kind: 'skipped' as const };
          const workflowId = `${ingress.orgId}:${flow.slug}:${eventId}`;
          const existingRun = await client.query<{ id: string; flow_version_id: string; status: string }>('SELECT id,flow_version_id,status FROM fl_runs WHERE workflow_id=$1', [workflowId]);
          if (!existingRun.rows[0]) {
            if (!flow.active_version_id || !flow.definition_json) return { kind: 'skipped' as const };
            const current = await client.query<{ filter_ast: unknown }>("SELECT filter_ast FROM fl_trigger_subscriptions WHERE flow_id=$1 AND flow_version_id=$2 AND trigger_kind='connections_event' AND event_name=$3 AND enabled=TRUE ORDER BY created_at,id LIMIT 1 FOR SHARE", [flow.id, flow.active_version_id, eventName]);
            if (!current.rows[0]) return { kind: 'skipped' as const };
            try { if (current.rows[0].filter_ast !== null && !evaluateFilter(current.rows[0].filter_ast, event)) return { kind: 'skipped' as const }; } catch { return { kind: 'skipped' as const }; }
          }
          const id = randomUUID();
          const attemptRunId = `pending:${id}`;
          const insertVersionId = existingRun.rows[0]?.flow_version_id ?? flow.active_version_id;
          if (!insertVersionId) return { kind: 'skipped' as const };
          const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
          const inserted = await client.query<{ id: string; flow_version_id: string; trigger_payload_json: unknown; person_key: string | null; cancel_on_withdrawal: boolean; prev_status?: string | null }>(
            `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,started_at,lease_expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,to_timestamp($11::double precision),to_timestamp($11::double precision + 60))
             ON CONFLICT (org_id,workflow_id) DO UPDATE
               SET run_id=EXCLUDED.run_id,
                   status='pending',
                   started_at=CASE WHEN fl_runs.status='start_failed' THEN to_timestamp($11::double precision) ELSE fl_runs.started_at END,
                   lease_expires_at=to_timestamp($11::double precision + 60),
                   finished_at=NULL,
                   error_summary=CASE WHEN fl_runs.status='start_failed' THEN NULL ELSE 'uncertain_in_flight' END
               WHERE fl_runs.status = 'start_failed'
                  OR (fl_runs.status = 'pending' AND fl_runs.error_summary = 'uncertain_start')
                  OR (fl_runs.status = 'pending' AND fl_runs.error_summary IS DISTINCT FROM 'confirmed_started_unrecorded' AND COALESCE(fl_runs.lease_expires_at, fl_runs.started_at + interval '60 seconds') <= to_timestamp($11::double precision))
                  OR (fl_runs.status = 'timed_out' AND fl_runs.run_id LIKE 'pending:%' AND fl_runs.error_summary IS DISTINCT FROM 'confirmed_started_unrecorded')
             RETURNING id,flow_version_id,trigger_payload_json,person_key,cancel_on_withdrawal,OLD.status AS prev_status`,
            [id, ingress.orgId, flow.id, insertVersionId, workflowId, attemptRunId, eventId, JSON.stringify(event), personKey(event) ?? null, Boolean(flow.definition_json && cancelOnWithdrawal(flow.definition_json)), now],
          );
          if (!inserted.rows[0]) {
            const currentRun = await client.query<{ status: string; error_summary?: string | null }>('SELECT status,error_summary FROM fl_runs WHERE workflow_id=$1', [workflowId]);
            if (currentRun.rows[0]?.status === 'pending' && currentRun.rows[0]?.error_summary !== 'confirmed_started_unrecorded') return { kind: 'in_progress' as const, slug: flow.slug, workflowId };
            return { kind: 'duplicate' as const, slug: flow.slug, workflowId };
          }
          const row = inserted.rows[0];
          if (row.prev_status === 'timed_out') {
            await consumeQuota(client, ingress.orgId, now, row.id, false);
          } else if (row.prev_status !== 'pending') {
            await consumeQuota(client, ingress.orgId, now, row.id, true);
          }
          const effectiveVersionId = row.flow_version_id;
          let effectiveDefinition = effectiveVersionId === flow.active_version_id ? flow.definition_json : null;
          if (!effectiveDefinition) {
            const pinned = await client.query<{ definition_json: ObjectValue }>('SELECT definition_json FROM fl_flow_versions WHERE flow_id=$1 AND id=$2', [flow.id, effectiveVersionId]);
            effectiveDefinition = pinned.rows[0]?.definition_json ?? null;
          }
          if (!effectiveDefinition) return { kind: 'skipped' as const };
          const storedEvent = object(row.trigger_payload_json) ? row.trigger_payload_json : event;
          const subflows = await resolveSubflowSnapshots(client, effectiveDefinition);
          return {
            kind: 'claimed' as const, id: row.id, attemptRunId, workflowId,
            flowId: flow.id, slug: flow.slug, versionId: effectiveVersionId, definition: effectiveDefinition, subflows,
            event: storedEvent, person: row.person_key ?? personKey(storedEvent), cancel: row.cancel_on_withdrawal,
          };
        });
      } catch (error) {
        if (error instanceof QuotaExceededError) {
          quotaFailure ??= error;
          continue;
        }
        throw error;
      }
      if (claim.kind === 'skipped') continue;
      if (claim.kind === 'in_progress') { failures.push({ flow_slug: claim.slug, workflow_id: claim.workflowId, error: 'delivery_in_progress' }); continue; }
      if (claim.kind === 'duplicate') { duplicates.push({ flow_slug: claim.slug, workflow_id: claim.workflowId }); continue; }
      let run: StartWorkflowResult;
      try {
        run = await deps.workflowStarter.startWorkflow({
          workflowId: claim.workflowId, orgId: ingress.orgId, runRecordId: claim.id,
          flowId: claim.flowId, flowSlug: claim.slug, flowVersionId: claim.versionId,
          definition: claim.definition, ...(Object.keys(claim.subflows).length > 0 ? { subflows: claim.subflows } : {}), triggerEventId: eventId, event: claim.event, ...(claim.person ? { personKey: claim.person } : {}), cancelOnWithdrawal: claim.cancel,
        });
        if (run.workflowId !== claim.workflowId || !nonempty(run.runId)) throw new Error('Invalid workflow starter result');
      } catch (error) {
        const duplicate = error !== null && typeof error === 'object' && (('alreadyExists' in error && error.alreadyExists === true) || ('name' in error && error.name === 'WorkflowExecutionAlreadyStartedError') || ('code' in error && error.code === 'ALREADY_EXISTS'));
        if (duplicate) {
          const existingRunId = error !== null && typeof error === 'object' && 'runId' in error && nonempty(error.runId) ? error.runId : null;
          if (existingRunId) await withOrgTx(deps.pool, ingress.orgId, client => client.query("UPDATE fl_runs SET run_id=$2,status=CASE WHEN status='pending' OR status='timed_out' THEN 'running' ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$3 OR (run_id LIKE 'pending:%' AND status='timed_out'))", [claim.id, existingRunId, claim.attemptRunId])).catch(() => {});
          duplicates.push({ flow_slug: claim.slug, workflow_id: claim.workflowId });
          continue;
        }
        const summary = (error instanceof Error ? error.message : String(error)).slice(0, 500);
        if (isConfirmedNotStarted(error)) {
          await withOrgTx(deps.pool, ingress.orgId, async client => {
            const transitioned = await markRunStartFailedAndRefund(client, ingress.orgId, claim.id, claim.attemptRunId, summary, deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
            if (!transitioned) await markRunUncertainStart(client, claim.id, claim.attemptRunId);
          });
        } else if (isConfirmedStarted(error)) {
          await withOrgTx(deps.pool, ingress.orgId, client => markRunConfirmedStartedUnrecorded(client, claim.id, claim.attemptRunId));
        } else {
          await withOrgTx(deps.pool, ingress.orgId, client => markRunUncertainStart(client, claim.id, claim.attemptRunId));
        }
        failures.push({ flow_slug: claim.slug, workflow_id: claim.workflowId, error: summary });
        continue;
      }
      try {
        await withOrgTx(deps.pool, ingress.orgId, client => client.query("UPDATE fl_runs SET run_id=$2,status=CASE WHEN status='pending' OR status='timed_out' THEN 'running' ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$3 OR (run_id LIKE 'pending:%' AND status='timed_out'))", [claim.id, run.runId, claim.attemptRunId]));
      } catch (error) {
        await withOrgTx(deps.pool, ingress.orgId, client => markRunConfirmedStartedUnrecorded(client, claim.id, claim.attemptRunId)).catch(() => {});
        const summary = (error instanceof Error ? error.message : String(error)).slice(0, 500);
        failures.push({ flow_slug: claim.slug, workflow_id: claim.workflowId, error: summary });
        continue;
      }
      if (run.alreadyExists) duplicates.push({ flow_slug: claim.slug, workflow_id: claim.workflowId });
      else started.push({ flow_slug: claim.slug, workflow_id: claim.workflowId, run_id: run.runId });
    }
    if (failures.length > 0) {
      return c.json({ ok: false, status: 'retryable_error', event_id: eventId, started, duplicates, failures }, 503);
    }
    if (quotaFailure) {
      return quotaExceededResponse(quotaFailure, { extra: { event_id: eventId, started, duplicates } });
    }
    return c.json({ ...(signalled ? { ok: true, signalled } : {}), status: started.length ? 'accepted' : duplicates.length ? 'duplicate' : 'ignored', event_id: eventId, started, duplicates }, 202);
  });

  app.get('/v1/runs', async (c) => {
    const flow = c.req.query('flow');
    const status = c.req.query('status');
    if (status !== undefined && !ALLOWED_RUN_STATUSES.has(status)) return invalid('Invalid status');
    const limitText = c.req.query('limit');
    const limit = limitText === undefined ? 50 : Number(limitText);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return invalid('Invalid limit');
    const result = await withOrgTx(deps.pool, c.get('identity').orgId, (client) => client.query(`SELECT r.*,f.slug AS flow_slug FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id WHERE ($1::text IS NULL OR f.slug=$1) AND ($2::text IS NULL OR r.status=$2) ORDER BY r.started_at DESC,r.id DESC LIMIT $3`, [flow ?? null, status ?? null, limit]));
    return c.json({ runs: result.rows });
  });
  app.get('/v1/runs/:runId', async (c) => {
    const result = await withOrgTx(deps.pool, c.get('identity').orgId, (client) => lookupRun(client, c.req.param('runId')));
    return result.rows[0] ? c.json(result.rows[0]) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  app.get('/v1/runs/:runId/steps', async (c) => {
    const identity = c.get('identity');
    if (identity.scopes && !identity.scopes.includes('flows:read') && !identity.scopes.includes('flows:write')) {
      return c.json({ ok: false, error: 'forbidden' }, 403);
    }
    const result = await withOrgTx(deps.pool, identity.orgId, async (client) => {
      const run = await lookupRunSummary(client, c.req.param('runId'));
      if (!run.rows[0]) return null;
      return client.query<ObjectValue>(
        `WITH sized AS (
           SELECT id, org_id, run_record_id, node_id, attempt, status, input_sha256, output_sha256, output_blob_ref,
                  CASE WHEN output_json IS NULL THEN NULL ELSE octet_length(output_json::text) END AS output_bytes,
                  CASE WHEN output_json IS NULL OR octet_length(output_json::text) > $2 THEN NULL ELSE output_json END AS raw_output_json,
                  ledger_action_id, ledger_receipt_id, duration_ms, error_summary, started_at, finished_at
           FROM fl_run_steps WHERE run_record_id=$1
         ),
         budgeted AS (
           SELECT *,
                  SUM(CASE WHEN raw_output_json IS NULL THEN 0 ELSE COALESCE(output_bytes, 0) END)
                    OVER (ORDER BY started_at, node_id, attempt ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_bytes
           FROM sized
         )
         SELECT id, org_id, run_record_id, node_id, attempt, status, input_sha256, output_sha256, output_blob_ref,
                output_bytes,
                CASE WHEN output_bytes IS NOT NULL AND (output_bytes > $2 OR cum_bytes > $3) THEN TRUE ELSE FALSE END AS sql_truncated,
                CASE WHEN raw_output_json IS NOT NULL AND cum_bytes <= $3 THEN raw_output_json ELSE NULL END AS output_json,
                ledger_action_id, ledger_receipt_id, duration_ms, error_summary, started_at, finished_at
         FROM budgeted ORDER BY started_at,node_id,attempt`,
        [run.rows[0].id, SSE_MAX_STEP_OUTPUT_BYTES, SSE_MAX_SNAPSHOT_OUTPUT_BYTES],
      );
    });
    if (!result) return c.json({ ok: false, error: 'not_found' }, 404);
    const stepsEncoder = new TextEncoder();
    let budget = SSE_MAX_SNAPSHOT_OUTPUT_BYTES;
    const steps: ObjectValue[] = [];
    for (const row of result.rows) {
      const sqlTruncated = row.sql_truncated === true;
      const clean = normalizeStepRow(row);
      const rawBytes = typeof clean.output_bytes === 'number'
        ? clean.output_bytes
        : typeof clean.output_bytes === 'string' && /^\d+$/.test(clean.output_bytes)
          ? Number(clean.output_bytes)
          : clean.output_json !== undefined && clean.output_json !== null
            ? stepsEncoder.encode(JSON.stringify(clean.output_json)).byteLength
            : null;
      const { output_bytes: _ignoredBytes, sql_truncated: _ignoredSql, ...stripped } = clean;
      if (sqlTruncated || (rawBytes !== null && rawBytes > SSE_MAX_STEP_OUTPUT_BYTES)) {
        const { output_json: _dropped, ...rest } = stripped;
        steps.push({ ...rest, output_truncated: true, ...(rawBytes !== null ? { output_bytes: rawBytes } : {}) });
      } else if (rawBytes !== null && rawBytes > 0 && rawBytes > budget) {
        const { output_json: _dropped, ...rest } = stripped;
        steps.push({ ...rest, output_truncated: true, output_bytes: rawBytes });
      } else {
        if (rawBytes !== null && rawBytes > 0) budget -= rawBytes;
        steps.push(stripped);
      }
    }
    return c.json({ steps });
  });
  app.get('/v1/runs/:runId/stream', async (c) => {
    const identity = c.get('identity');
    if (identity.scopes && !identity.scopes.includes('flows:read') && !identity.scopes.includes('flows:write')) {
      return c.json({ ok: false, error: 'forbidden' }, 403);
    }
    const limited = rateLimit('stream', `${identity.orgId}:${identity.actorId}`); if (limited) return limited;
    const runIdParam = c.req.param('runId');
    if (!nonempty(runIdParam) || runIdParam.length > 128) return invalid('Invalid run ID');

    const activeCount = activeSseStreams.get(identity.orgId) ?? 0;
    if (activeCount >= sseMaxStreamsPerOrg || totalActiveSseStreams >= sseMaxTotalStreams) {
      return new Response(
        JSON.stringify({ ok: false, error: 'too_many_streams' }),
        { status: 429, headers: { 'content-type': 'application/json', 'Retry-After': '5' } },
      );
    }

    let slotAcquired = false;
    let slotReleased = false;
    const releaseSlot = () => {
      if (!slotAcquired || slotReleased) return;
      slotReleased = true;
      totalActiveSseStreams = Math.max(0, totalActiveSseStreams - 1);
      const current = activeSseStreams.get(identity.orgId) ?? 0;
      if (current <= 1) activeSseStreams.delete(identity.orgId);
      else activeSseStreams.set(identity.orgId, current - 1);
    };

    const normalizeSseStep = (row: ObjectValue, forceTruncate = false): ObjectValue => {
      const clean = normalizeStepRow(row);
      const rawBytes = typeof clean.output_bytes === 'number'
        ? clean.output_bytes
        : typeof clean.output_bytes === 'string' && /^\d+$/.test(clean.output_bytes)
          ? Number(clean.output_bytes)
          : null;
      const { output_bytes: _ignoredBytes, has_output: _ignoredHas, sql_truncated: _ignoredSql, ...withoutHas } = clean;
      if (typeof withoutHas.error_summary === 'string' && withoutHas.error_summary.length > 2048) {
        withoutHas.error_summary = withoutHas.error_summary.slice(0, 2048);
      }
      if (forceTruncate || row.sql_truncated === true || (rawBytes !== null && rawBytes > SSE_MAX_STEP_OUTPUT_BYTES)) {
        const { output_json: _dropped, ...rest } = withoutHas;
        return { ...rest, output_truncated: true, ...(rawBytes !== null ? { output_bytes: rawBytes } : {}) };
      }
      if (row.has_output === false) {
        const { output_json: _dropped, ...rest } = withoutHas;
        return { ...rest, output_cleared: true };
      }
      return withoutHas;
    };

    const loadInitialSnapshot = async () =>
      withOrgTx(deps.pool, identity.orgId, async client => {
        const runRes = await lookupRunSummary(client, runIdParam);
        const run = runRes.rows[0];
        if (!run) return null;
        const stepsRes = await client.query<ObjectValue>(
          `WITH sized AS (
             SELECT id, org_id, run_record_id, node_id, attempt, status, input_sha256, output_sha256, output_blob_ref,
                    (output_json IS NOT NULL) AS has_output,
                    CASE WHEN output_json IS NULL THEN NULL ELSE octet_length(output_json::text) END AS output_bytes,
                    CASE WHEN output_json IS NULL OR octet_length(output_json::text) > $2 THEN NULL ELSE output_json END AS raw_output_json,
                    ledger_action_id, ledger_receipt_id, duration_ms, error_summary, started_at, finished_at
             FROM fl_run_steps WHERE run_record_id=$1
           ),
           budgeted AS (
             SELECT *,
                    SUM(CASE WHEN raw_output_json IS NULL THEN 0 ELSE COALESCE(output_bytes, 0) END)
                      OVER (ORDER BY started_at, node_id, attempt ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_bytes
             FROM sized
           )
           SELECT id, org_id, run_record_id, node_id, attempt, status, input_sha256, output_sha256, output_blob_ref,
                  has_output, output_bytes,
                  CASE WHEN output_bytes IS NOT NULL AND (output_bytes > $2 OR cum_bytes > $3) THEN TRUE ELSE FALSE END AS sql_truncated,
                  CASE WHEN raw_output_json IS NOT NULL AND cum_bytes <= $3 THEN raw_output_json ELSE NULL END AS output_json,
                  ledger_action_id, ledger_receipt_id, duration_ms, error_summary, started_at, finished_at
           FROM budgeted ORDER BY started_at,node_id,attempt`,
          [run.id, SSE_MAX_STEP_OUTPUT_BYTES, SSE_MAX_SNAPSHOT_OUTPUT_BYTES],
        );
        return { run: sanitizeSseRun(run), steps: stepsRes.rows };
      });

    const loadStepMetadata = async (runRecordId: string) =>
      withOrgTx(deps.pool, identity.orgId, async client => {
        const runRes = await lookupRunSummary(client, runRecordId);
        const run = runRes.rows[0];
        if (!run) return null;
        const metaRes = await client.query<ObjectValue>(
          `SELECT id, node_id, attempt, status, output_sha256, output_blob_ref,
                  (output_json IS NOT NULL) AS has_output,
                  ledger_action_id, ledger_receipt_id, duration_ms, error_summary, started_at, finished_at
           FROM fl_run_steps WHERE run_record_id=$1 ORDER BY started_at,node_id,attempt`,
          [runRecordId],
        );
        return { run: sanitizeSseRun(run), meta: metaRes.rows };
      });

    const loadChangedStepsByIds = async (stepIds: readonly string[]) =>
      withOrgTx(deps.pool, identity.orgId, async client => {
        const res = await client.query<ObjectValue>(
          `WITH sized AS (
             SELECT id, org_id, run_record_id, node_id, attempt, status, input_sha256, output_sha256, output_blob_ref,
                    (output_json IS NOT NULL) AS has_output,
                    CASE WHEN output_json IS NULL THEN NULL ELSE octet_length(output_json::text) END AS output_bytes,
                    CASE WHEN output_json IS NULL OR octet_length(output_json::text) > $2 THEN NULL ELSE output_json END AS raw_output_json,
                    ledger_action_id, ledger_receipt_id, duration_ms, error_summary, started_at, finished_at
             FROM fl_run_steps WHERE id = ANY($1::text[])
           ),
           budgeted AS (
             SELECT *,
                    SUM(CASE WHEN raw_output_json IS NULL THEN 0 ELSE COALESCE(output_bytes, 0) END)
                      OVER (ORDER BY started_at, node_id, attempt ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_bytes
             FROM sized
           )
           SELECT id, org_id, run_record_id, node_id, attempt, status, input_sha256, output_sha256, output_blob_ref,
                  has_output, output_bytes,
                  CASE WHEN output_bytes IS NOT NULL AND (output_bytes > $2 OR cum_bytes > $3) THEN TRUE ELSE FALSE END AS sql_truncated,
                  CASE WHEN raw_output_json IS NOT NULL AND cum_bytes <= $3 THEN raw_output_json ELSE NULL END AS output_json,
                  ledger_action_id, ledger_receipt_id, duration_ms, error_summary, started_at, finished_at
           FROM budgeted ORDER BY started_at,node_id,attempt`,
          [stepIds, SSE_MAX_STEP_OUTPUT_BYTES, SSE_MAX_SNAPSHOT_OUTPUT_BYTES],
        );
        return res.rows;
      });

    let initial: { run: ObjectValue; steps: ObjectValue[] } | null;
    try {
      activeSseStreams.set(identity.orgId, activeCount + 1);
      totalActiveSseStreams += 1;
      slotAcquired = true;
      initial = await loadInitialSnapshot();
    } catch (error) {
      releaseSlot();
      throw error;
    }
    if (!initial) {
      releaseSlot();
      return c.json({ ok: false, error: 'not_found' }, 404);
    }

    const runRecordId = String(initial.run.id);
    const encoder = new TextEncoder();
    const signal = c.req.raw.signal;
    const stepKey = (row: ObjectValue) => `${String(row.node_id ?? '')}:${String(row.attempt ?? 1)}`;
    const stepMetaDigest = (row: ObjectValue) =>
      JSON.stringify([
        row.status ?? null,
        row.duration_ms ?? null,
        row.finished_at ?? null,
        row.ledger_action_id ?? null,
        row.ledger_receipt_id ?? null,
        row.error_summary ?? null,
        row.output_sha256 ?? null,
        row.output_blob_ref ?? null,
        Boolean(row.has_output),
      ]);
    const stepOutputKey = (row: ObjectValue) =>
      JSON.stringify([row.output_sha256 ?? null, Boolean(row.has_output)]);
    const runDigest = (row: ObjectValue) =>
      JSON.stringify([row.status ?? null, row.finished_at ?? null, row.error_summary ?? null]);

    let closed = false;
    let wakeCancel: (() => void) | null = null;
    const stop = () => {
      closed = true;
      wakeCancel?.();
    };
    const onAbort = () => stop();
    signal.addEventListener('abort', onAbort, { once: true });

    const waitCancelable = (ms: number) =>
      new Promise<void>(resolve => {
        if (closed || signal.aborted) { resolve(); return; }
        const timer = setTimeout(() => {
          wakeCancel = null;
          resolve();
        }, ms);
        wakeCancel = () => {
          clearTimeout(timer);
          wakeCancel = null;
          resolve();
        };
      });

    const stream = new ReadableStream<Uint8Array>(
      {
        async start(controller) {
          const sendEvent = (event: string, data: unknown) => {
            if (closed || signal.aborted) return;
            try {
              controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
            } catch {
              closed = true;
            }
          };
          const sendComment = (text: string) => {
            if (closed || signal.aborted) return;
            try {
              controller.enqueue(encoder.encode(`: ${text}\n\n`));
            } catch {
              closed = true;
            }
          };

          try {
            sendComment('ok');
            const seenMeta = new Map<string, string>();
            const seenOutput = new Map<string, string>();
            const safeRun = sanitizeSseRun(initial!.run);
            const runOverhead = encoder.encode(JSON.stringify(safeRun)).byteLength + 128;
            let outputBudget = SSE_MAX_SNAPSHOT_OUTPUT_BYTES;
            let frameBytesRemaining = Math.max(0, SSE_MAX_SNAPSHOT_OUTPUT_BYTES - runOverhead);
            const snapshotSteps: ObjectValue[] = [];
            const overflowSteps: ObjectValue[] = [];
            for (const row of initial!.steps) {
              const key = stepKey(row);
              seenMeta.set(key, stepMetaDigest(row));
              seenOutput.set(key, stepOutputKey(row));
              const rawBytes = typeof row.output_bytes === 'number'
                ? row.output_bytes
                : typeof row.output_bytes === 'string' && /^\d+$/.test(row.output_bytes)
                  ? Number(row.output_bytes)
                  : row.output_json !== null && row.output_json !== undefined
                    ? encoder.encode(JSON.stringify(row.output_json)).byteLength
                    : 0;
              const sqlTruncated = row.sql_truncated === true;
              let prepared: ObjectValue;
              if (sqlTruncated || rawBytes > SSE_MAX_STEP_OUTPUT_BYTES || (rawBytes > 0 && rawBytes > outputBudget)) {
                prepared = normalizeSseStep(row, true);
              } else {
                prepared = normalizeSseStep(row, false);
                if (rawBytes > 0) outputBudget -= rawBytes;
              }
              const stepFrameBytes = encoder.encode(JSON.stringify(prepared)).byteLength + 1;
              if (overflowSteps.length === 0 && stepFrameBytes <= frameBytesRemaining) {
                frameBytesRemaining -= stepFrameBytes;
                snapshotSteps.push(prepared);
              } else {
                overflowSteps.push(prepared);
              }
            }
            let lastRunDigest = runDigest(safeRun);
            sendEvent('snapshot', { run: safeRun, steps: snapshotSteps });
            for (const stepPayload of overflowSteps) {
              if (closed || signal.aborted) break;
              sendEvent('step', stepPayload);
            }

            const initialStatus = String(safeRun.status ?? '');
            if (TERMINAL_RUN_STATUSES.has(initialStatus)) {
              sendEvent('done', { run: safeRun, reason: 'terminal' });
              return;
            }

            const startedAt = Date.now();
            let lastHeartbeatAt = startedAt;
            while (!closed && !signal.aborted) {
              const elapsed = Date.now() - startedAt;
              const remaining = sseMaxDurationMs - elapsed;
              if (remaining <= 0) {
                sendEvent('done', { reason: 'timeout' });
                break;
              }
              if (remaining < ssePollIntervalMs) {
                await waitCancelable(remaining);
                if (!closed && !signal.aborted) sendEvent('done', { reason: 'timeout' });
                break;
              }
              await waitCancelable(ssePollIntervalMs);
              if (closed || signal.aborted) break;
              if ((controller.desiredSize ?? 1) <= 0) continue;

              const latest = await loadStepMetadata(runRecordId);
              if (!latest) {
                sendEvent('done', { reason: 'not_found' });
                break;
              }

              const changedMetaEntries: Array<{ row: ObjectValue; key: string; digest: string; outKey: string }> = [];
              const changedFullEntries: Array<{ id: string; key: string; digest: string; outKey: string }> = [];
              for (const row of latest.meta) {
                const key = stepKey(row);
                const digest = stepMetaDigest(row);
                if (seenMeta.get(key) === digest) continue;
                const outKey = stepOutputKey(row);
                const outputChanged = seenOutput.get(key) !== outKey;
                if (outputChanged && row.has_output === true && typeof row.id === 'string') {
                  changedFullEntries.push({ id: row.id, key, digest, outKey });
                } else {
                  changedMetaEntries.push({ row, key, digest, outKey });
                }
              }

              let emitted = false;
              let backpressured = false;
              for (const entry of changedMetaEntries) {
                if (closed || signal.aborted) break;
                if ((controller.desiredSize ?? 1) <= 0) {
                  backpressured = true;
                  break;
                }
                sendEvent('step', normalizeSseStep(entry.row));
                seenMeta.set(entry.key, entry.digest);
                seenOutput.set(entry.key, entry.outKey);
                emitted = true;
              }
              if (!backpressured && changedFullEntries.length > 0 && !closed && !signal.aborted) {
                const fullById = new Map(changedFullEntries.map(e => [e.id, e]));
                const fullRows = await loadChangedStepsByIds(changedFullEntries.map(e => e.id));
                let pollOutputBudget = SSE_MAX_SNAPSHOT_OUTPUT_BYTES;
                for (const fullRow of fullRows) {
                  if (closed || signal.aborted) break;
                  if ((controller.desiredSize ?? 1) <= 0) {
                    backpressured = true;
                    break;
                  }
                  const rawBytes = typeof fullRow.output_bytes === 'number'
                    ? fullRow.output_bytes
                    : typeof fullRow.output_bytes === 'string' && /^\d+$/.test(fullRow.output_bytes)
                      ? Number(fullRow.output_bytes)
                      : fullRow.output_json !== null && fullRow.output_json !== undefined
                        ? encoder.encode(JSON.stringify(fullRow.output_json)).byteLength
                        : 0;
                  const forceTruncate =
                    fullRow.sql_truncated === true ||
                    rawBytes > SSE_MAX_STEP_OUTPUT_BYTES ||
                    (rawBytes > 0 && rawBytes > pollOutputBudget);
                  if (!forceTruncate && rawBytes > 0) pollOutputBudget -= rawBytes;
                  sendEvent('step', normalizeSseStep(fullRow, forceTruncate));
                  const meta = typeof fullRow.id === 'string' ? fullById.get(fullRow.id) : undefined;
                  if (meta) {
                    seenMeta.set(meta.key, meta.digest);
                    seenOutput.set(meta.key, meta.outKey);
                  }
                  emitted = true;
                }
              }

              if (!backpressured) {
                const nextRunDigest = runDigest(latest.run);
                if (nextRunDigest !== lastRunDigest) {
                  lastRunDigest = nextRunDigest;
                  sendEvent('status', { run: latest.run });
                  emitted = true;
                }
                if (TERMINAL_RUN_STATUSES.has(String(latest.run.status ?? ''))) {
                  sendEvent('done', { run: latest.run, reason: 'terminal' });
                  break;
                }
              }
              const now = Date.now();
              if (emitted) {
                lastHeartbeatAt = now;
              } else if (now - lastHeartbeatAt >= sseHeartbeatMs) {
                sendComment('heartbeat');
                lastHeartbeatAt = now;
              }
            }
          } catch {
            if (!closed && !signal.aborted) {
              sendEvent('error', { ok: false, error: 'stream_error' });
            }
          } finally {
            closed = true;
            signal.removeEventListener('abort', onAbort);
            releaseSlot();
            try { controller.close(); } catch {}
          }
        },
        cancel() {
          stop();
          signal.removeEventListener('abort', onAbort);
          releaseSlot();
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }),
    );

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });
  app.post('/v1/runs/:runId/replay', async (c) => {
    const identity = c.get('identity');
    if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const body = await jsonBody(c.req.raw);
    if (!object(body) || typeof body.fromNodeId !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(body.fromNodeId) || (body.overridePolicy !== undefined && typeof body.overridePolicy !== 'boolean')) return invalid('Invalid replay request');
    if (body.overridePolicy === true && identity.orgRole !== 'owner' && identity.orgRole !== 'admin') return c.json({ ok: false, error: 'forbidden' }, 403);
    const claim = await withOrgTx(deps.pool, identity.orgId, async client => {
      const found = await lookupRun(client, c.req.param('runId'));
      const run = found.rows[0]; if (!run) return { kind: 'missing' as const };
      if (run.is_embedded_child === true) return { kind: 'embedded' as const };
      const version = await client.query<{ definition_json: ObjectValue; slug: string }>('SELECT v.definition_json,f.slug FROM fl_flow_versions v JOIN fl_flows f ON f.org_id=v.org_id AND f.id=v.flow_id WHERE v.id=$1 AND v.flow_id=$2', [run.flow_version_id, run.flow_id]);
      const source = version.rows[0]; if (!source || !Array.isArray(source.definition_json.nodes) || !Array.isArray(source.definition_json.edges)) return { kind: 'invalid' as const };
      const nodes = source.definition_json.nodes.filter(object); const edges = source.definition_json.edges.filter(object);
      const targetNode = nodes.find(node => node.id === body.fromNodeId);
      if (!targetNode || targetNode.type === 'merge') return { kind: 'invalid' as const };
      const traverse = (start: string, reverse: boolean) => { const seen = new Set<string>(); const pending = [start]; while (pending.length) { const id = pending.pop(); if (!id || seen.has(id)) continue; seen.add(id); for (const edge of edges) { const from = reverse ? edge.to : edge.from; const to = reverse ? edge.from : edge.to; if (from === id && typeof to === 'string') pending.push(to); } } return seen; };
      const downstream = traverse(body.fromNodeId as string, false); const upstream = traverse(body.fromNodeId as string, true);
      const candidates: ObjectValue[] = [];
      const nestedValidator = new PureTsFlowValidator({ strict: true });
      const collect = (node: ObjectValue) => {
        candidates.push(node);
        if (node.type === 'for_each') {
          const nested = Array.isArray(node.body) ? node.body : object(node.body) && Array.isArray(node.body.nodes) ? node.body.nodes : [];
          for (const child of nested) if (object(child) && typeof child.id === 'string' && typeof child.type === 'string') collect(child); else candidates.push({ id: node.id, type: 'invalid' });
        }
        if (node.type === 'subflow' && object(node.definition) && Array.isArray(node.definition.nodes) && Array.isArray(node.definition.edges) && nestedValidator.validateFlow(node.definition).ok) {
          for (const child of node.definition.nodes) if (object(child)) collect(child); else candidates.push({ id: node.id, type: 'invalid' });
        }
      };
      for (const node of nodes) if (typeof node.id === 'string' && downstream.has(node.id)) collect(node);
      const pureTypes = new Set(['branch', 'switch', 'merge', 'wait', 'hold_until', 'transform', 'split_out', 'aggregate', 'sort', 'limit', 'dedupe', 'compare_datasets', 'for_each', 'parallel', 'noop', 'stop_and_error', 'respond_to_webhook', 'query', 'refresh_entity']);
      const safe = (node: ObjectValue): boolean => {
        if (Object.hasOwn(node, 'warrantRef') || Object.hasOwn(node, 'governance')) return false;
        if (node.type === 'for_each' && node.body !== undefined && !Array.isArray(node.body) && !(object(node.body) && Array.isArray(node.body.nodes) && Array.isArray(node.body.edges))) return false;
        if (typeof node.type === 'string' && pureTypes.has(node.type)) return true;
        if (node.type === 'connect_tool') return node.sideEffects === 'none';
        if (node.type === 'http_request') return typeof node.method === 'string' && ['GET', 'HEAD', 'OPTIONS'].includes(node.method) && (node.sideEffects === undefined || node.sideEffects === 'none');
        if (node.type === 'subflow') return object(node.definition) && Array.isArray(node.definition.nodes) && Array.isArray(node.definition.edges) && nestedValidator.validateFlow(node.definition).ok;
        return false;
      };
      const blockedNodes = [...new Set(candidates.filter(node => !safe(node)).map(node => node.id).filter((id): id is string => typeof id === 'string'))].sort();
      if (blockedNodes.length && body.overridePolicy !== true) return { kind: 'blocked' as const, blockedNodes };
      const recorded = await client.query<{ node_id: string; output_json: unknown }>("SELECT DISTINCT ON (node_id) node_id,output_json FROM fl_run_steps WHERE run_record_id=$1 AND status='succeeded' ORDER BY node_id,attempt DESC", [run.id]);
      const seededSteps = Object.fromEntries(recorded.rows.filter(step => upstream.has(step.node_id) && !downstream.has(step.node_id)).map(step => [step.node_id, { output: step.output_json }]));
      const subflows = await resolveSubflowSnapshots(client, source.definition_json);
      const id = randomUUID(); const attemptRunId = `pending:${id}`; const workflowId = `${identity.orgId}:${source.slug}:replay:${run.id}:${body.fromNodeId}:${randomUUID()}`;
      const auditPayload = { ...(object(run.trigger_payload_json) ? run.trigger_payload_json : {}), _replayAudit: { actorId: identity.actorId, orgRole: identity.orgRole, sourceRunId: run.id, fromNodeId: body.fromNodeId, overridePolicy: body.overridePolicy === true, blockedNodes } };
      const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
      await consumeQuota(client, identity.orgId, now);
      await client.query("INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,is_error_handler,is_embedded_child,started_at,lease_expires_at) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,$11,FALSE,to_timestamp($12::double precision),to_timestamp($12::double precision + 60))", [id, identity.orgId, run.flow_id, run.flow_version_id, workflowId, attemptRunId, run.trigger_event_id, JSON.stringify(auditPayload), run.person_key ?? null, Boolean(run.cancel_on_withdrawal), Boolean(run.is_error_handler), now]);
      await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'admin', action: 'run.replayed', resourceType: 'run', resourceId: id, summary: `Replayed run ${run.id} from ${body.fromNodeId}`, metadata: { source_run_id: run.id, from_node_id: body.fromNodeId, override_policy: body.overridePolicy === true, blocked_nodes: blockedNodes } });
      return { kind: 'claimed' as const, id, attemptRunId, workflowId, slug: source.slug, definition: source.definition_json, subflows, flowId: run.flow_id as string, versionId: run.flow_version_id as string, event: object(run.trigger_payload_json) ? run.trigger_payload_json : {}, eventId: typeof run.trigger_event_id === 'string' ? run.trigger_event_id : id, seededSteps, personKey: typeof run.person_key === 'string' ? run.person_key : undefined, cancelOnWithdrawal: Boolean(run.cancel_on_withdrawal) };
    }).catch((error: unknown) => {
      if (error instanceof QuotaExceededError) return { kind: 'quota_exceeded' as const, error };
      throw error;
    });
    if (claim.kind === 'quota_exceeded') return quotaExceededResponse(claim.error);
    if (claim.kind === 'missing') return c.json({ ok: false, error: 'not_found' }, 404);
    if (claim.kind === 'embedded') return c.json({ ok: false, error: 'embedded_child_replay_unsupported' }, 422);
    if (claim.kind === 'invalid') return c.json({ ok: false, error: 'invalid_replay_node' }, 422);
    if (claim.kind === 'blocked') return c.json({ ok: false, code: 'REPLAY_NON_IDEMPOTENT_REFUSED', blockedNodes: claim.blockedNodes }, 409);
    let run: StartWorkflowResult;
    try {
      run = await deps.workflowStarter.startWorkflow({ workflowId: claim.workflowId, orgId: identity.orgId, flowId: claim.flowId, flowSlug: claim.slug, flowVersionId: claim.versionId, runRecordId: claim.id, definition: claim.definition, ...(Object.keys(claim.subflows).length > 0 ? { subflows: claim.subflows } : {}), event: claim.event, triggerEventId: claim.eventId, ...(claim.personKey ? { personKey: claim.personKey } : {}), cancelOnWithdrawal: claim.cancelOnWithdrawal, replay: { startFromNodeId: body.fromNodeId, seededSteps: claim.seededSteps, overrideNonIdempotent: body.overridePolicy === true } });
      if (run.workflowId !== claim.workflowId || !nonempty(run.runId)) throw new Error('Invalid workflow starter result');
    } catch (error) {
      if (isConfirmedNotStarted(error)) {
        await withOrgTx(deps.pool, identity.orgId, client => markRunStartFailedAndRefund(client, identity.orgId, claim.id, claim.attemptRunId, 'Workflow start failed', deps.nowSec?.() ?? Math.floor(Date.now() / 1000)));
        return c.json({ ok: false, error: 'workflow_start_failed' }, 503);
      }
      if (isConfirmedStarted(error)) {
        await withOrgTx(deps.pool, identity.orgId, client => markRunConfirmedStartedUnrecorded(client, claim.id, claim.attemptRunId));
      } else {
        await withOrgTx(deps.pool, identity.orgId, client => markRunUncertainStart(client, claim.id, claim.attemptRunId));
      }
      return c.json({ ok: false, error: 'workflow_start_uncertain' }, 504);
    }
    try {
      await withOrgTx(deps.pool, identity.orgId, client => client.query("UPDATE fl_runs SET run_id=$2,status=CASE WHEN status='pending' OR status='timed_out' THEN 'running' ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$3 OR (run_id LIKE 'pending:%' AND status='timed_out'))", [claim.id, run.runId, claim.attemptRunId]));
    } catch {
      await withOrgTx(deps.pool, identity.orgId, client => markRunConfirmedStartedUnrecorded(client, claim.id, claim.attemptRunId)).catch(() => {});
      return c.json({ ok: false, error: 'run_persistence_failed' }, 503);
    }
    return c.json({ ok: true, workflow_id: claim.workflowId, run_id: run.runId, run_record_id: claim.id }, 201);
  });
  app.on(['GET', 'PUT', 'DELETE'], '/internal/state/:orgId/:namespace/:key', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    const orgId = c.req.param('orgId'); const orgHeader = c.req.header('x-archway-org-id');
    if (!orgPattern.test(orgId) || (orgHeader !== undefined && orgHeader !== orgId) || !verifyInternalSignature(c.req.method, c.req.path, raw, c.req.header('x-archway-internal-signature'), deps.internalAuthSecret, { nowSec: deps.nowSec?.() })) return unauthorized();
    const namespace = c.req.param('namespace'); const key = c.req.param('key');
    if (namespace === 'poll_cursor' || namespace === SCHEDULE_OUTBOX_NAMESPACE || namespace === SCHEDULE_OUTBOX_LEASE_NAMESPACE) return c.json({ ok: false, error: 'forbidden' }, 403);
    if (!nonempty(namespace) || !nonempty(key) || namespace.length > 128 || key.length > 128) return invalid('Invalid state key');
    const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    if (c.req.method === 'GET') {
      const row = await withOrgTx(deps.pool, orgId, client => client.query<{ value_json: unknown; expires_at: Date | null }>('SELECT value_json,expires_at FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND (expires_at IS NULL OR expires_at > to_timestamp($3))', [namespace, key, now]));
      return row.rows[0] ? c.json({ ok: true, value: row.rows[0].value_json, expires_at: row.rows[0].expires_at }) : c.json({ ok: false, error: 'not_found' }, 404);
    }
    if (c.req.method === 'DELETE') {
      await withOrgTx(deps.pool, orgId, client => client.query('DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2', [namespace, key]));
      return c.json({ ok: true });
    }
    let body: unknown; try { body = JSON.parse(raw.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    if (!object(body) || !Object.hasOwn(body, 'value') || scanRawSecrets(body).length) return invalid('Invalid state value');
    if (body.expires_at !== undefined && body.ttlSec !== undefined) return invalid('Specify either expires_at or ttlSec');
    let expiresAtSec: number | null = null;
    if (body.ttlSec !== undefined && body.ttlSec !== null) {
      if (!Number.isSafeInteger(body.ttlSec) || Number(body.ttlSec) <= 0 || Number(body.ttlSec) > 315360000) return invalid('Invalid ttlSec');
      expiresAtSec = now + Number(body.ttlSec);
    } else if (body.expires_at !== undefined && body.expires_at !== null) {
      if (typeof body.expires_at !== 'number' || !Number.isFinite(body.expires_at)) return invalid('Invalid expires_at');
      expiresAtSec = body.expires_at;
    }
    await withOrgTx(deps.pool, orgId, client => client.query('INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,$2,$3,$4,CASE WHEN $5::double precision IS NULL THEN NULL ELSE to_timestamp($5) END) ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=EXCLUDED.expires_at,updated_at=now()', [orgId, namespace, key, JSON.stringify(body.value), expiresAtSec]));
    return c.json({ ok: true });
  });
  app.post('/internal/dedupe/:orgId/:scope/:key', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer()); const orgId = c.req.param('orgId'); const orgHeader = c.req.header('x-archway-org-id');
    if (!orgPattern.test(orgId) || (orgHeader !== undefined && orgHeader !== orgId) || !verifyInternalSignature(c.req.method, c.req.path, raw, c.req.header('x-archway-internal-signature'), deps.internalAuthSecret, { nowSec: deps.nowSec?.() })) return unauthorized();
    if (!nonempty(c.req.param('scope')) || c.req.param('scope').length > 128 || !nonempty(c.req.param('key')) || c.req.param('key').length > 128) return invalid('Invalid dedupe key');
    let body: unknown; try { body = JSON.parse(raw.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    if (!object(body) || !Number.isSafeInteger(body.ttlSec) || Number(body.ttlSec) <= 0 || Number(body.ttlSec) > 31536000 || (body.metadata !== undefined && !object(body.metadata)) || (body.ownerId !== undefined && (!nonempty(body.ownerId) || body.ownerId.length > 256)) || scanRawSecrets(body).length) return invalid('Invalid dedupe request');
    const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    const ownerId = typeof body.ownerId === 'string' ? body.ownerId : null;
    const metadata = ownerId !== null
      ? { ...(object(body.metadata) ? body.metadata : {}), owner_id: ownerId }
      : (body.metadata ?? null);
    const claimed = await withOrgTx(deps.pool, orgId, client => client.query(
      `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
       VALUES ($1,$2,$3,$4,to_timestamp($5::double precision),to_timestamp($5::double precision + $6::double precision))
       ON CONFLICT (org_id,scope,dedupe_key) DO UPDATE
         SET metadata_json=EXCLUDED.metadata_json,created_at=EXCLUDED.created_at,expires_at=EXCLUDED.expires_at
         WHERE (fl_dedupe_keys.expires_at IS NOT NULL AND fl_dedupe_keys.expires_at <= to_timestamp($5::double precision))
            OR ($7::text IS NOT NULL AND fl_dedupe_keys.metadata_json->>'owner_id' = $7)
       RETURNING dedupe_key`,
      [orgId, c.req.param('scope'), c.req.param('key'), metadata === null ? null : JSON.stringify(metadata), now, body.ttlSec, ownerId],
    ));
    return c.json({ ok: true, duplicate: claimed.rowCount === 0 });
  });
  app.post('/internal/runs/register', async (c) => {
    const rawBody = Buffer.from(await c.req.arrayBuffer());
    if (!verifyInternalSignature(c.req.method, c.req.path, rawBody, c.req.header('x-archway-internal-signature'), deps.internalAuthSecret, { nowSec: deps.nowSec?.() })) return unauthorized();
    let body: unknown;
    try { body = JSON.parse(rawBody.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    if (!object(body)) return invalid('Invalid run registration');
    const orgHeader = c.req.header('x-archway-org-id');
    if (typeof body.org_id !== 'string' || !orgPattern.test(body.org_id) || (orgHeader !== undefined && orgHeader !== body.org_id)) return unauthorized();
    if (!nonempty(body.flow_slug) || !nonempty(body.flow_version_id) || !nonempty(body.workflow_id) || !nonempty(body.run_id) || scanRawSecrets(body).length > 0) return invalid('Invalid run registration');
    const orgId = body.org_id;
    const flowSlug = body.flow_slug;
    const flowVersionId = body.flow_version_id;
    const workflowId = body.workflow_id;
    const runId = body.run_id;
    const triggerEventId = nonempty(body.trigger_event_id) ? body.trigger_event_id : workflowId;
    const triggerPayload = body.trigger_payload_json !== undefined ? body.trigger_payload_json : { type: 'schedule' };
    const explicitPerson = nonempty(body.person_key) ? body.person_key.trim() : null;
    const parentRunRecordId = nonempty(body.parent_run_record_id) ? body.parent_run_record_id : null;
    const explicitCancel = typeof body.cancel_on_withdrawal === 'boolean' ? body.cancel_on_withdrawal : null;
    const explicitEmbedded = body.is_embedded_child === true;
    const resolvedPerson = explicitPerson ?? (object(triggerPayload) ? (personKey(triggerPayload) ?? null) : null);
    const registered = await withOrgTx(deps.pool, orgId, async client => {
      const target = await client.query<{ flow_id: string; definition_json: ObjectValue }>(
        'SELECT f.id AS flow_id,v.definition_json FROM fl_flows f JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id WHERE f.slug=$1 AND v.id=$2',
        [flowSlug, flowVersionId],
      );
      let resolvedFlowId = target.rows[0]?.flow_id ?? null;
      let resolvedVersionId = flowVersionId;
      let defCancel = target.rows[0] ? cancelOnWithdrawal(target.rows[0].definition_json) : false;
      let embeddedChild = explicitEmbedded;
      if (!resolvedFlowId && parentRunRecordId) {
        const parent = await client.query<{ flow_id: string; flow_version_id: string }>(
          'SELECT flow_id,flow_version_id FROM fl_runs WHERE id=$1',
          [parentRunRecordId],
        );
        if (parent.rows[0]) {
          resolvedFlowId = parent.rows[0].flow_id;
          resolvedVersionId = parent.rows[0].flow_version_id;
          embeddedChild = true;
        }
      }
      if (!resolvedFlowId) return { kind: 'missing' as const };
      const newId = randomUUID();
      const inserted = await client.query<{ id: string; is_new?: boolean }>(
        `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,is_embedded_child)
         VALUES ($1,$2,$3,$4,$5,$6,'running',$7,$8,$9,$10,$11)
         ON CONFLICT (org_id,workflow_id) DO UPDATE
           SET is_embedded_child = fl_runs.is_embedded_child OR EXCLUDED.is_embedded_child
         RETURNING id, (xmax = 0) AS is_new`,
        [newId, orgId, resolvedFlowId, resolvedVersionId, workflowId, runId, triggerEventId, JSON.stringify(triggerPayload), resolvedPerson, Boolean(explicitCancel) || defCancel, embeddedChild],
      );
      if (inserted.rows[0]) {
        if (!embeddedChild && inserted.rows[0].is_new !== false) {
          await consumeQuota(client, orgId, deps.nowSec?.() ?? Math.floor(Date.now() / 1000), inserted.rows[0].id);
        }
        return { kind: 'ok' as const, id: inserted.rows[0].id };
      }
      const existing = await client.query<{ id: string }>('SELECT id FROM fl_runs WHERE workflow_id=$1', [workflowId]);
      return existing.rows[0]?.id ? { kind: 'ok' as const, id: existing.rows[0].id } : { kind: 'missing' as const };
    }).catch((error: unknown) => {
      if (error instanceof QuotaExceededError) return { kind: 'quota_exceeded' as const, error };
      throw error;
    });
    if (registered.kind === 'quota_exceeded') return quotaExceededResponse(registered.error);
    return registered.kind === 'ok' ? c.json({ ok: true, id: registered.id }) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  app.on('POST', ['/internal/runs/:runId/steps', '/internal/runs/:runId/steps/batch'], async (c) => {
    const batch = c.req.path.endsWith('/batch');
    const rawBody = Buffer.from(await c.req.arrayBuffer());
    if (!verifyInternalSignature(c.req.method, c.req.path, rawBody, c.req.header('x-archway-internal-signature'), deps.internalAuthSecret, { nowSec: deps.nowSec?.() })) return unauthorized();
    let body: unknown;
    try { body = JSON.parse(rawBody.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    if (!object(body)) return invalid('Invalid step');
    const orgHeader = c.req.header('x-archway-org-id');
    if (typeof body.org_id !== 'string' || !orgPattern.test(body.org_id) || body.run_id !== c.req.param('runId') || (orgHeader !== undefined && orgHeader !== body.org_id)) return unauthorized();
    if (scanRawSecrets(body).length > 0) return invalid('Invalid step');
    const orgId = body.org_id;
    const steps = batch ? body.steps : [body];
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > 64 || !steps.every(object)) return invalid('Invalid steps');
    const allowedStatuses = new Set(['pending', 'queued', 'running', 'waiting', 'waiting_approval', 'succeeded', 'failed', 'cancelled']);
    const records: { body: ObjectValue; nodeId: string; attempt: number }[] = [];
    for (const step of steps) {
      if ((step.org_id !== undefined && step.org_id !== orgId) || (step.run_id !== undefined && step.run_id !== body.run_id)) return unauthorized();
      if (!nonempty(step.node_id) || step.node_id.length > 128 || typeof step.status !== 'string' || !allowedStatuses.has(step.status)) return invalid('Invalid step');
      if (step.run_status !== undefined && (typeof step.run_status !== 'string' || !allowedStatuses.has(step.run_status))) return invalid('Invalid run_status');
      const attempt = step.attempt ?? 1;
      if (!Number.isSafeInteger(attempt) || typeof attempt !== 'number' || attempt < 1) return invalid('Invalid attempt');
      records.push({ body: step, nodeId: step.node_id, attempt });
    }
    const result = await withOrgTx(deps.pool, orgId, async (client) => {
      const run = await lookupRun(client, c.req.param('runId'));
      if (!run.rows[0]) return null;
      const runRow = run.rows[0];
      const temporalRunId = records.map(r => nonempty(r.body.temporal_run_id) ? r.body.temporal_run_id : null).find((id): id is string => id !== null) ?? null;
      if (temporalRunId && typeof runRow.run_id === 'string' && runRow.run_id.startsWith('pending:')) {
        const backfilled = await client.query<{ run_id: string }>("UPDATE fl_runs SET run_id=$2,lease_expires_at=NULL WHERE id=$1 AND run_id LIKE 'pending:%' RETURNING run_id", [runRow.id, temporalRunId]);
        if (backfilled.rows[0]?.run_id) {
          runRow.run_id = backfilled.rows[0].run_id;
        } else {
          const current = await client.query<{ run_id: string }>('SELECT run_id FROM fl_runs WHERE id=$1', [runRow.id]);
          if (current.rows[0]?.run_id) runRow.run_id = current.rows[0].run_id;
        }
      }
      let savedStep: ObjectValue | undefined;
      let newStepsCount = 0;
      let failure: { nodeId: string; summary: string | null } | undefined;
      let lockedRunStatus: string | undefined;
      for (const { body: record, nodeId, attempt } of records) {
        const step = await client.query<ObjectValue>(
          `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,input_sha256,output_sha256,output_blob_ref,output_json,ledger_action_id,ledger_receipt_id,duration_ms,error_summary,started_at,finished_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,COALESCE($15::timestamptz,${batch ? 'clock_timestamp()' : 'now()'}),$16)
           ON CONFLICT (org_id,run_record_id,node_id,attempt) DO UPDATE SET
             status=EXCLUDED.status,input_sha256=EXCLUDED.input_sha256,output_sha256=EXCLUDED.output_sha256,
             output_blob_ref=EXCLUDED.output_blob_ref,output_json=EXCLUDED.output_json,
             ledger_action_id=COALESCE(fl_run_steps.ledger_action_id,EXCLUDED.ledger_action_id),
             ledger_receipt_id=COALESCE(fl_run_steps.ledger_receipt_id,EXCLUDED.ledger_receipt_id),
             duration_ms=EXCLUDED.duration_ms,error_summary=EXCLUDED.error_summary,finished_at=EXCLUDED.finished_at
           WHERE fl_run_steps.status NOT IN ('succeeded','failed','cancelled') RETURNING ${batch ? 'id' : '*'}, (xmax = 0) AS is_new`,
          [randomUUID(), orgId, runRow.id, nodeId, attempt, record.status, record.input_sha256 ?? null,
            record.output_sha256 ?? null, record.output_blob_ref ?? null, record.output_json === undefined ? null : JSON.stringify(record.output_json),
            record.ledger_action_id ?? null, record.ledger_receipt_id ?? null, record.duration_ms ?? null, record.error_summary ?? null,
            record.started_at ?? null, record.finished_at ?? null],
        );
        if (!step.rows[0]) {
          if (batch) continue;
          const existing = await client.query('SELECT * FROM fl_run_steps WHERE run_record_id=$1 AND node_id=$2 AND attempt=$3', [runRow.id, nodeId, attempt]);
          return { terminal: true as const, step: existing.rows[0] };
        }
        savedStep = step.rows[0];
        if (step.rows[0].is_new !== false) {
          newStepsCount++;
        }
        if (record.run_status === undefined && record.run_finished_at === undefined && record.run_error_summary === undefined) continue;
        const runTerminal = record.run_status === 'succeeded' || record.run_status === 'failed' || record.run_status === 'cancelled';
        const finishedAt = record.run_finished_at ?? (runTerminal ? record.finished_at : null) ?? null;
        const summary = record.run_error_summary ?? (runTerminal ? record.error_summary : null) ?? null;
        if (lockedRunStatus !== undefined && lockedRunStatus === record.run_status && finishedAt === null && summary === null) continue;
        const updated = await client.query<{ status: string; error_summary: string | null }>(
          `UPDATE fl_runs
           SET status=COALESCE($2,status),
               finished_at=CASE
                 WHEN $2 IN ('succeeded','failed','cancelled') THEN COALESCE($3::timestamptz,finished_at)
                 WHEN $2 IN ('running','waiting','waiting_approval','queued') THEN NULL
                 ELSE finished_at
               END,
               error_summary=CASE
                 WHEN $2 IN ('running','waiting','waiting_approval','queued','succeeded') THEN NULL
                 ELSE COALESCE($4,error_summary)
               END
           WHERE id=$1 AND status NOT IN ('succeeded','failed','cancelled') AND (status <> 'running' OR $2 IS DISTINCT FROM 'pending')
           RETURNING status,error_summary`,
          [runRow.id, record.run_status ?? null, finishedAt, summary],
        );
        if (updated.rows[0]) {
          lockedRunStatus = updated.rows[0].status;
          if (lockedRunStatus === 'failed' && runRow.is_error_handler !== true && runRow.is_embedded_child !== true) {
            failure = { nodeId, summary: updated.rows[0].error_summary ?? (typeof record.error_summary === 'string' ? record.error_summary : null) };
          }
        }
      }
      if (newStepsCount > 0) {
        await recordStepUsage(client, orgId, newStepsCount, deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
      }
      let errorLaunch: (StartWorkflowRequest & { attemptRunId: string }) | null = null;
      if (failure) {
        const target = await client.query<{ failed_slug: string; error_flow_id: string; error_flow_slug: string; error_version_id: string; error_definition: ObjectValue }>(
          `SELECT f.slug AS failed_slug, ef.id AS error_flow_id, ef.slug AS error_flow_slug, ef.active_version_id AS error_version_id, ev.definition_json AS error_definition
           FROM fl_flows f
           JOIN fl_flows ef ON ef.org_id=f.org_id AND ef.id=f.error_flow_id
           JOIN fl_flow_versions ev ON ev.org_id=ef.org_id AND ev.flow_id=ef.id AND ev.id=ef.active_version_id
           WHERE f.id=$1 AND ef.status='active'`,
          [runRow.flow_id],
        );
        if (target.rows[0]) {
          const ef = target.rows[0];
          const errorRunId = randomUUID();
          const errorAttemptRunId = `pending:${errorRunId}`;
          const errorWorkflowId = `${orgId}:${ef.error_flow_slug}:error:${runRow.id}`;
          const triggerEventId = `error:${runRow.id}`;
          const errorEvent: ObjectValue = {
            failedRunId: runRow.run_id,
            failedWorkflowId: runRow.workflow_id,
            failedFlowSlug: ef.failed_slug,
            failedNodeId: failure.nodeId,
            errorSummary: failure.summary,
          };
          await client.query('SAVEPOINT error_handler_quota');
          try {
            const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
            const claimed = await client.query<{ id: string }>(
              "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,is_error_handler,started_at,lease_expires_at) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,TRUE,to_timestamp($11::double precision),to_timestamp($11::double precision + 60)) ON CONFLICT (org_id,workflow_id) DO NOTHING RETURNING id",
              [errorRunId, orgId, ef.error_flow_id, ef.error_version_id, errorWorkflowId, errorAttemptRunId, triggerEventId, JSON.stringify(errorEvent), typeof runRow.person_key === 'string' ? runRow.person_key : null, cancelOnWithdrawal(ef.error_definition), now],
            );
            if (claimed.rows[0]) {
              await consumeQuota(client, orgId, now, claimed.rows[0].id);
              const subflows = await resolveSubflowSnapshots(client, ef.error_definition);
              errorLaunch = {
                orgId,
                runRecordId: claimed.rows[0].id,
                attemptRunId: errorAttemptRunId,
                workflowId: errorWorkflowId,
                flowId: ef.error_flow_id,
                flowSlug: ef.error_flow_slug,
                flowVersionId: ef.error_version_id,
                definition: ef.error_definition,
                ...(Object.keys(subflows).length > 0 ? { subflows } : {}),
                triggerEventId,
                event: errorEvent,
                ...(typeof runRow.person_key === 'string' ? { personKey: runRow.person_key } : {}),
                cancelOnWithdrawal: cancelOnWithdrawal(ef.error_definition),
              };
            }
            await client.query('RELEASE SAVEPOINT error_handler_quota');
          } catch (error) {
            await client.query('ROLLBACK TO SAVEPOINT error_handler_quota');
            if (!(error instanceof QuotaExceededError)) throw error;
            await recordAuditEvent(client, {
              orgId,
              actorId: 'system',
              actorRole: 'system',
              action: 'error_handler.quota_exceeded',
              resourceType: 'run',
              resourceId: String(runRow.id),
              summary: `Skipped error handler ${ef.error_flow_slug} because ${error.metric} quota was reached`,
              metadata: { error_flow_slug: ef.error_flow_slug, metric: error.metric, limit: error.limit, current: error.current },
            });
          }
        }
      }
      return { terminal: false as const, step: savedStep, errorLaunch };
    });
    if (result?.terminal) return c.json({ ok: false, error: 'step_already_terminal', step: result.step ? normalizeStepRow(result.step) : result.step }, 409);
    if (!result) return c.json({ ok: false, error: 'not_found' }, 404);
    if (result.errorLaunch) {
      const { attemptRunId, ...launch } = result.errorLaunch;
      let started: StartWorkflowResult | null = null;
      try {
        const res = await deps.workflowStarter.startWorkflow(launch);
        if (res.workflowId !== launch.workflowId || !nonempty(res.runId)) throw new Error('Invalid workflow starter result');
        started = res;
      } catch (error) {
        const summary = batch ? 'Error workflow start failed' : (error instanceof Error ? error.message : String(error)).slice(0, 500);
        if (isConfirmedNotStarted(error)) {
          await withOrgTx(deps.pool, orgId, client => markRunStartFailedAndRefund(client, orgId, launch.runRecordId!, attemptRunId, summary, deps.nowSec?.() ?? Math.floor(Date.now() / 1000)));
        } else if (isConfirmedStarted(error)) {
          await withOrgTx(deps.pool, orgId, client => markRunConfirmedStartedUnrecorded(client, launch.runRecordId!, attemptRunId));
        } else {
          await withOrgTx(deps.pool, orgId, client => markRunUncertainStart(client, launch.runRecordId!, attemptRunId));
        }
      }
      if (started) {
        try {
          await withOrgTx(deps.pool, orgId, client => client.query("UPDATE fl_runs SET run_id=$2,status=CASE WHEN status='pending' OR status='timed_out' THEN 'running' ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$3 OR (run_id LIKE 'pending:%' AND status='timed_out'))", [launch.runRecordId, started.runId, attemptRunId]));
        } catch {
          await withOrgTx(deps.pool, orgId, client => markRunConfirmedStartedUnrecorded(client, launch.runRecordId!, attemptRunId)).catch(() => {});
        }
      }
    }
    return batch ? c.json({ ok: true }) : c.json(result.step ? normalizeStepRow(result.step) : result.step);
  });
  return app;
}
