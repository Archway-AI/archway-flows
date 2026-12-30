import type { PoolClient } from 'pg';
import { withOrgTx } from '@archwayai/flows-db';
import {
  parseKernelExpr,
  resolveReentryPolicy,
  sha256Hex,
  type FlowAnalyticsDailyPoint,
  type FlowAuditFinding,
  type FlowAuditReport,
  type FlowOverlapFinding,
  type FlowValidatorPort,
  type NodeAnalyticsSummary,
  type ReentryPolicy,
  type TriggerAnomalyReport,
} from '@archwayai/flows-config';
import { canAuthor } from './governance.js';
import { resolveTriggerWebhookProvider } from './webhook-providers.js';
import {
  CONNECT_BINDINGS_NAMESPACE,
  SLUG_RE,
  isObject,
  readJsonObject,
  type BackfillPreview,
  type JsonObject,
  type PreviewReservation,
  type Wave4Context,
} from './wave4-context.js';

const DEFAULT_WINDOW_DAYS = 30;
const MAX_WINDOW_DAYS = 90;
const ANOMALY_MIN_BASELINE_PER_DAY = 5;
const ANOMALY_MIN_DROP_PERCENT = 50;
const ANOMALY_CRITICAL_DROP_PERCENT = 90;
const REENTRY_SCOPE_PREFIX = 'reentry:';
const MAX_ENTITY_KEY_CHARS = 200;
const MAX_ACTIVE_SUBSCRIPTIONS = 2000;
export const MAX_AUDIT_NODES = 500;
const MAX_SCOPE_DEPTH = 8;

interface EntityKeyField {
  readonly kind: string;
  readonly path: readonly string[];
  readonly hashed?: true;
}

const ENTITY_KEY_FIELDS: readonly EntityKeyField[] = [
  { kind: 'person', path: ['person_key'] },
  { kind: 'person', path: ['personKey'] },
  { kind: 'order_id', path: ['order_id'] },
  { kind: 'order.id', path: ['order', 'id'] },
  { kind: 'order_id', path: ['orderId'] },
  { kind: 'inventory_item_id', path: ['inventory_item_id'] },
  { kind: 'inventory_item_id', path: ['inventoryItemId'] },
  { kind: 'customer.id', path: ['customer', 'id'] },
  { kind: 'customer_id', path: ['customer_id'] },
  { kind: 'customer_id', path: ['customerId'] },
  { kind: 'subscription_id', path: ['subscription_id'] },
  { kind: 'contract_id', path: ['contract_id'] },
  { kind: 'ticket.id', path: ['ticket', 'id'] },
  { kind: 'email', path: ['email'], hashed: true },
  { kind: 'email', path: ['customer', 'email'], hashed: true },
];
const ENTITY_CONTAINERS = ['properties', 'payload', 'data', 'fields'] as const;
const REENTRY_KEY_KINDS = {
  person: ['person', 'person_key'],
  customer: ['customer.id', 'customer_id'],
  order: ['order_id', 'order.id'],
} as const;
const READ_ONLY_HTTP_METHOD = /^(?:GET|HEAD|OPTIONS)$/i;

export interface TriggerAnomaly extends TriggerAnomalyReport {
  readonly recentWindowDays: number;
}

export function parseWindowDays(raw: string | undefined): number | null {
  if (raw === undefined) return DEFAULT_WINDOW_DAYS;
  if (!/^-?\d{1,6}$/.test(raw)) return null;
  return Math.min(MAX_WINDOW_DAYS, Math.max(1, Number(raw)));
}

export function computeTriggerAnomaly(windowDays: number, recentRuns: number, baselineRuns: number): TriggerAnomaly {
  const recentWindowDays = Math.min(7, Math.floor(windowDays / 3));
  const baselineDays = windowDays - recentWindowDays;
  const round = (value: number) => Math.round(value * 100) / 100;
  if (recentWindowDays < 1 || baselineDays < 1) {
    return {
      detected: false, severity: 'none', baselineDailyAvg: 0, recentDailyAvg: 0, recentWindowDays, dropPercent: 0, windowDays,
      message: 'The window is too short to compare recent volume against a baseline.',
    };
  }
  const baselineDailyAvg = baselineRuns / baselineDays;
  const recentDailyAvg = recentRuns / recentWindowDays;
  const dropPercent = baselineDailyAvg > 0 ? Math.max(0, ((baselineDailyAvg - recentDailyAvg) / baselineDailyAvg) * 100) : 0;
  const detected = baselineDailyAvg >= ANOMALY_MIN_BASELINE_PER_DAY && dropPercent >= ANOMALY_MIN_DROP_PERCENT;
  const severity = !detected ? 'none' : dropPercent >= ANOMALY_CRITICAL_DROP_PERCENT ? 'critical' : 'warning';
  return {
    detected,
    severity,
    baselineDailyAvg: round(baselineDailyAvg),
    recentDailyAvg: round(recentDailyAvg),
    recentWindowDays,
    dropPercent: round(dropPercent),
    windowDays,
    message: detected
      ? `Trigger volume dropped ${Math.round(dropPercent)}% over the last ${recentWindowDays} day(s) against the prior ${baselineDays}-day baseline.`
      : 'Trigger volume is within the expected range.',
  };
}

function readPath(root: JsonObject, path: readonly string[]): unknown {
  let current: unknown = root;
  for (const segment of path) {
    if (!isObject(current)) return undefined;
    current = current[segment];
  }
  return current;
}

function scalarId(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

const reentryKey = (kind: string, value: string, hashed = false): string =>
  `${kind}:${hashed ? `sha256:${sha256Hex(value.toLowerCase())}` : value.length > MAX_ENTITY_KEY_CHARS ? `sha256:${sha256Hex(value)}` : value}`;

export function deriveReentryEntityKey(event: JsonObject, personKey: string | undefined): string | null {
  if (personKey !== undefined && personKey.trim().length > 0) return reentryKey('person', personKey.trim());
  const sources = [event, ...ENTITY_CONTAINERS.map(key => event[key]).filter(isObject)];
  for (const field of ENTITY_KEY_FIELDS) {
    for (const source of sources) {
      const found = scalarId(readPath(source, field.path));
      if (found !== null) return reentryKey(field.kind, found, field.hashed === true);
    }
  }
  return null;
}

export function reentryKeysForEntity(entity: keyof typeof REENTRY_KEY_KINDS, value: string): string[] {
  return REENTRY_KEY_KINDS[entity].map(kind => reentryKey(kind, value));
}

export type ReentryDecision =
  | { readonly allowed: true; readonly reservation?: PreviewReservation }
  | { readonly allowed: false; readonly entityKey: string; readonly policy: Exclude<ReentryPolicy, 'always'> };

export interface ReentryClaimInput {
  readonly orgId: string;
  readonly flowId: string;
  readonly definition: JsonObject;
  readonly event: JsonObject;
  readonly personKey: string | undefined;
  readonly workflowId: string;
  readonly nowSec: number;
  readonly dryRun?: boolean | BackfillPreview;
}

export async function claimReentry(client: PoolClient, input: ReentryClaimInput): Promise<ReentryDecision> {
  const trigger = isObject(input.definition.trigger) ? input.definition.trigger : {};
  const policy = resolveReentryPolicy(trigger as { reentryPolicy?: ReentryPolicy });
  if (policy === 'always') return { allowed: true };
  const entityKey = deriveReentryEntityKey(input.event, input.personKey);
  if (entityKey === null) return { allowed: true };
  const scope = `${REENTRY_SCOPE_PREFIX}${input.flowId}`;
  const ttlSec = policy === 'once' ? null : policy.seconds;
  if (input.dryRun) {
    const held = await client.query(
      `SELECT 1 FROM fl_dedupe_keys WHERE scope=$1 AND dedupe_key=$2
         AND (expires_at IS NULL OR expires_at > to_timestamp($3::double precision))
         AND metadata_json->>'workflow_id' IS DISTINCT FROM $4`,
      [scope, entityKey, input.nowSec, input.workflowId],
    );
    if (held.rows.length > 0) return { allowed: false, entityKey, policy };
    if (input.dryRun === true) return { allowed: true };
    const key = `${scope}:${entityKey}`;
    const until = input.dryRun.reentryUntilSec.get(key);
    if (until === null || (until !== undefined && until > input.nowSec)) return { allowed: false, entityKey, policy };
    return { allowed: true, reservation: { key, expiresAtSec: ttlSec === null ? null : input.nowSec + ttlSec } };
  }
  const claimed = await client.query(
    `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
     VALUES ($1,$2,$3,$4,to_timestamp($5::double precision),
             CASE WHEN $6::double precision IS NULL THEN NULL ELSE to_timestamp($5::double precision + $6::double precision) END)
     ON CONFLICT (org_id,scope,dedupe_key) DO UPDATE
       SET metadata_json=EXCLUDED.metadata_json,created_at=EXCLUDED.created_at,expires_at=EXCLUDED.expires_at
       WHERE (fl_dedupe_keys.expires_at IS NOT NULL AND fl_dedupe_keys.expires_at <= to_timestamp($5::double precision))
          OR fl_dedupe_keys.metadata_json->>'workflow_id' = $7
     RETURNING dedupe_key`,
    [
      input.orgId, scope, entityKey,
      JSON.stringify({ workflow_id: input.workflowId, policy: policy === 'once' ? 'once' : 'cooldown', blocked_count: 0 }),
      input.nowSec, ttlSec, input.workflowId,
    ],
  );
  if (claimed.rows.length > 0) return { allowed: true };
  await client.query(
    `UPDATE fl_dedupe_keys
       SET metadata_json = COALESCE(metadata_json,'{}'::jsonb) || jsonb_build_object(
         'blocked_count', COALESCE((metadata_json->>'blocked_count')::int, 0) + 1,
         'last_blocked_at', to_char(to_timestamp($3::double precision) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
         'last_blocked_workflow_id', $4::text)
     WHERE scope=$1 AND dedupe_key=$2`,
    [scope, entityKey, input.nowSec, input.workflowId],
  );
  return { allowed: false, entityKey, policy };
}

export async function releaseReentry(client: PoolClient, flowId: string, workflowId: string): Promise<void> {
  await client.query(
    "DELETE FROM fl_dedupe_keys WHERE scope=$1 AND metadata_json->>'workflow_id'=$2",
    [`${REENTRY_SCOPE_PREFIX}${flowId}`, workflowId],
  );
}

export interface OverlapSubscription {
  readonly flowSlug: string;
  readonly triggerKind: string;
  readonly eventName: string | null;
  readonly hasFilter: boolean;
  readonly definition: JsonObject;
}

export function findFlowOverlaps(subscriptions: readonly OverlapSubscription[]): FlowOverlapFinding[] {
  const groups = new Map<string, { triggerKind: string; eventName: string; members: Map<string, boolean> }>();
  const join = (triggerKind: string, eventName: string, sub: OverlapSubscription) => {
    const key = `${triggerKind}\0${eventName}`;
    const group = groups.get(key) ?? { triggerKind, eventName, members: new Map<string, boolean>() };
    group.members.set(sub.flowSlug, (group.members.get(sub.flowSlug) ?? true) && sub.hasFilter);
    groups.set(key, group);
  };
  const vendorWebhooks = new Map<string, { topics: Map<string, OverlapSubscription[]>; wildcard: OverlapSubscription[] }>();
  for (const sub of subscriptions) {
    if (sub.triggerKind === 'webhook') {
      const config = resolveTriggerWebhookProvider(sub.definition);
      if (config.provider === 'archway') continue;
      const vendor = vendorWebhooks.get(config.provider) ?? { topics: new Map<string, OverlapSubscription[]>(), wildcard: [] };
      if (config.eventTypes && config.eventTypes.length > 0) {
        for (const topic of config.eventTypes) vendor.topics.set(topic, [...(vendor.topics.get(topic) ?? []), sub]);
      } else {
        vendor.wildcard.push(sub);
      }
      vendorWebhooks.set(config.provider, vendor);
    } else if (sub.eventName !== null) {
      join(sub.triggerKind, sub.eventName, sub);
    }
  }
  for (const [provider, vendor] of vendorWebhooks) {
    if (vendor.topics.size === 0) {
      for (const sub of vendor.wildcard) join('webhook', `${provider}:*`, sub);
      continue;
    }
    for (const [topic, subs] of vendor.topics) {
      for (const sub of [...subs, ...vendor.wildcard]) join('webhook', `${provider}:${topic}`, sub);
    }
  }
  return [...groups.values()]
    .filter(group => group.members.size >= 2)
    .map(group => {
      const flows = [...group.members.keys()].sort();
      const unfiltered = [...group.members.values()].filter(filtered => !filtered).length;
      const severity: FlowOverlapFinding['severity'] = unfiltered >= 2 ? 'warning' : 'info';
      return {
        triggerKind: group.triggerKind,
        eventName: group.eventName,
        flows,
        severity,
        reason: severity === 'warning'
          ? `${flows.length} active flows run on every ${group.eventName} event with no trigger filter separating them.`
          : `${flows.length} active flows share ${group.eventName}; trigger filters may still let one event start several of them.`,
      };
    })
    .sort((a, b) => `${a.triggerKind}:${a.eventName}`.localeCompare(`${b.triggerKind}:${b.eventName}`));
}

export interface ActiveSubscriptions {
  readonly subscriptions: OverlapSubscription[];
  readonly truncated: boolean;
}

export async function loadActiveSubscriptions(client: PoolClient): Promise<ActiveSubscriptions> {
  const rows = await client.query<{ slug: string; trigger_kind: string; event_name: string | null; filter_ast: unknown; definition_json: JsonObject }>(
    `SELECT f.slug, s.trigger_kind, s.event_name, s.filter_ast, v.definition_json
     FROM fl_trigger_subscriptions s
     JOIN fl_flows f ON f.org_id=s.org_id AND f.id=s.flow_id AND f.active_version_id=s.flow_version_id
     JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id
     WHERE s.enabled=TRUE AND f.status='active'
     ORDER BY f.slug, s.id
     LIMIT $1`,
    [MAX_ACTIVE_SUBSCRIPTIONS + 1],
  );
  return {
    subscriptions: rows.rows.slice(0, MAX_ACTIVE_SUBSCRIPTIONS).map(row => ({
      flowSlug: row.slug,
      triggerKind: row.trigger_kind,
      eventName: row.event_name,
      hasFilter: row.filter_ast !== null,
      definition: row.definition_json,
    })),
    truncated: rows.rows.length > MAX_ACTIVE_SUBSCRIPTIONS,
  };
}

interface ScopeGraph {
  readonly nodes: readonly JsonObject[];
  readonly edges: readonly JsonObject[];
}

function scopeOf(container: unknown): ScopeGraph {
  if (Array.isArray(container)) return { nodes: container.filter(isObject), edges: [] };
  if (!isObject(container)) return { nodes: [], edges: [] };
  return {
    nodes: Array.isArray(container.nodes) ? container.nodes.filter(isObject) : [],
    edges: Array.isArray(container.edges) ? container.edges.filter(isObject) : [],
  };
}

function successors(edges: readonly JsonObject[]): Map<string, string[]> {
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    if (typeof edge.from !== 'string' || typeof edge.to !== 'string') continue;
    const targets = next.get(edge.from);
    if (targets) targets.push(edge.to);
    else next.set(edge.from, [edge.to]);
  }
  return next;
}

function reach(startIds: readonly string[], next: ReadonlyMap<string, readonly string[]>): Set<string> {
  const seen = new Set<string>();
  const pending = [...startIds];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    for (const target of next.get(id) ?? []) {
      if (!seen.has(target)) pending.push(target);
    }
  }
  return seen;
}

function approvedNodeIds(scope: ScopeGraph): Set<string> {
  if (scope.edges.length > 0) {
    const next = successors(scope.edges);
    const gated = scope.nodes.flatMap(node => (node.type === 'approval' && typeof node.id === 'string' ? next.get(node.id) ?? [] : []));
    return reach(gated, next);
  }
  const approved = new Set<string>();
  let gateSeen = false;
  for (const node of scope.nodes) {
    if (gateSeen && typeof node.id === 'string') approved.add(node.id);
    if (node.type === 'approval') gateSeen = true;
  }
  return approved;
}

export function countFlowNodes(definition: JsonObject, limit: number): number {
  let total = 0;
  const pending: Array<{ scope: ScopeGraph; depth: number }> = [{ scope: scopeOf(definition), depth: 0 }];
  for (let entry = pending.pop(); entry !== undefined && total <= limit; entry = pending.pop()) {
    total += entry.scope.nodes.length;
    if (entry.depth >= MAX_SCOPE_DEPTH) continue;
    for (const node of entry.scope.nodes) {
      const nested = nestedScope(node);
      if (nested) pending.push({ scope: nested, depth: entry.depth + 1 });
    }
  }
  return total;
}

function referencedStepIds(value: unknown, into: Set<string>, depth = 0): void {
  if (depth > 32) return;
  if (Array.isArray(value)) {
    for (const item of value) referencedStepIds(item, into, depth + 1);
    return;
  }
  if (!isObject(value)) return;
  if (typeof value.$expr === 'string') {
    try {
      for (const ref of parseKernelExpr(value.$expr).stepRefs) into.add(ref.stepId);
    } catch {
      for (const match of value.$expr.matchAll(/\bsteps\.([a-z_][a-z0-9_]{0,62})/g)) into.add(match[1]!);
    }
  }
  for (const child of Object.values(value)) referencedStepIds(child, into, depth + 1);
}

function isHighRiskWrite(node: JsonObject): boolean {
  if (node.sideEffects === 'non_idempotent') return true;
  if (node.type !== 'http_request') return false;
  const method = typeof node.method === 'string' ? node.method : 'GET';
  if (READ_ONLY_HTTP_METHOD.test(method)) return false;
  return !(node.sideEffects === 'idempotent' && /^(?:PUT|DELETE)$/i.test(method));
}

function nestedScope(node: JsonObject): ScopeGraph | null {
  return node.type === 'for_each' && node.body !== undefined ? scopeOf(node.body) : null;
}

export interface FlowAuditInput {
  readonly flowSlug: string;
  readonly definition: JsonObject;
  readonly validator: FlowValidatorPort;
  readonly boundProfiles: ReadonlyMap<string, { enabled: boolean; lastStatus: string }>;
  readonly overlaps: readonly FlowOverlapFinding[];
  readonly checkedAt: string;
}

export interface FlowAuditReportWithOverlaps extends FlowAuditReport {
  readonly overlaps: readonly FlowOverlapFinding[];
}

export function buildFlowAuditReport(input: FlowAuditInput): FlowAuditReportWithOverlaps {
  const { definition } = input;
  const findings: FlowAuditFinding[] = [];
  const findingCounts = new Map<string, number>();
  const add = (severity: FlowAuditFinding['severity'], code: string, message: string, suggestion: string, nodeId?: string) => {
    const prefix = `${code}:${nodeId ?? '_flow'}`;
    const seen = findingCounts.get(prefix) ?? 0;
    findingCounts.set(prefix, seen + 1);
    const id = `${prefix}:${seen}`;
    findings.push({ id, severity, code, ...(nodeId === undefined ? {} : { nodeId }), message, suggestion });
  };

  for (const finding of input.validator.validateFlow(definition).findings) {
    add(finding.severity, finding.rule, `${finding.message} (${finding.path})`, 'Fix the definition at the reported path, then validate again.');
  }

  const root = scopeOf(definition);
  const trigger = isObject(definition.trigger) ? definition.trigger : {};
  const triggerId = typeof trigger.id === 'string' ? trigger.id : 'trigger';
  const reachable = reach([triggerId], successors(root.edges));
  for (const node of root.nodes) {
    if (typeof node.id === 'string' && !reachable.has(node.id)) {
      add('warning', 'UNREACHABLE_NODE', `Node ${node.id} can never run because no path leads to it from the trigger.`, 'Connect the node to the graph or delete it.', node.id);
    }
  }

  const draftIds = new Set<string>();
  const allNodes: JsonObject[] = [];
  const collect = (scope: ScopeGraph, depth: number) => {
    if (depth > MAX_SCOPE_DEPTH) return;
    for (const node of scope.nodes) {
      allNodes.push(node);
      if (node.runMode === 'draft' && typeof node.id === 'string') draftIds.add(node.id);
      const nested = nestedScope(node);
      if (nested) collect(nested, depth + 1);
    }
  };
  collect(root, 0);
  for (const node of allNodes) {
    if (typeof node.id !== 'string' || draftIds.has(node.id)) continue;
    const refs = new Set<string>();
    referencedStepIds(nestedScope(node) ? Object.fromEntries(Object.entries(node).filter(([key]) => key !== 'body')) : node, refs);
    for (const ref of refs) {
      if (draftIds.has(ref)) {
        add('error', 'DRAFT_NODE_REFERENCED', `Node ${node.id} reads steps.${ref}, but ${ref} is in draft run mode and is skipped at runtime.`, `Switch ${ref} to live, or guard the expression with a fallback.`, node.id);
      }
    }
  }

  if (typeof definition.errorFlowSlug !== 'string') {
    add('info', 'MISSING_ERROR_FLOW', 'No errorFlowSlug is set, so failed runs raise no follow-up flow.', 'Set errorFlowSlug to a flow that alerts an owner when this flow fails.');
  }

  const auditWrites = (scope: ScopeGraph, inheritedApproval: boolean, depth: number) => {
    if (depth > MAX_SCOPE_DEPTH) return;
    const gated = inheritedApproval ? null : approvedNodeIds(scope);
    scope.nodes.forEach((node) => {
      if (typeof node.id !== 'string') return;
      const approved = gated === null || gated.has(node.id);
      if (node.runMode !== 'draft' && isHighRiskWrite(node) && !approved) {
        add('warning', 'UNAPPROVED_EXTERNAL_WRITE', `Node ${node.id} performs a non-idempotent external write with no approval step before it.`, 'Add an approval node upstream, or mark the write idempotent if it is safe to repeat.', node.id);
      }
      const nested = nestedScope(node);
      if (nested) auditWrites(nested, approved, depth + 1);
    });
  };
  auditWrites(root, false, 0);

  const usesConnect = allNodes.some(node => node.type === 'connect_tool' || isObject(node.llm));
  const tenant = isObject(definition.tenant) ? definition.tenant : {};
  const profile = typeof tenant.connectProfileSlug === 'string' ? tenant.connectProfileSlug.trim() : '';
  if (usesConnect) {
    const binding = input.boundProfiles.get(profile);
    if (profile === '') {
      add('error', 'UNBOUND_CONNECT_PROFILE', 'The flow calls Connect tools but tenant.connectProfileSlug is not set.', 'Set tenant.connectProfileSlug to a registered Connect binding.');
    } else if (!binding) {
      add('warning', 'UNBOUND_CONNECT_PROFILE', `No Connect binding is registered for profile ${profile} in this organization.`, `Register the binding with PUT /v1/connect/bindings/${profile} and test it.`);
    } else if (!binding.enabled || binding.lastStatus === 'unreachable' || binding.lastStatus === 'unauthorized') {
      add('warning', 'UNHEALTHY_CONNECT_PROFILE', `Connect binding ${profile} is ${binding.enabled ? binding.lastStatus : 'disabled'}.`, 'Enable the binding and rerun its live test.');
    }
  }

  for (const overlap of input.overlaps) {
    add(overlap.severity, 'FLOW_OVERLAP', overlap.reason, 'Add distinct trigger filters, merge the flows, or set a reentryPolicy so a person is not processed twice.');
  }

  const penalty = findings.reduce((total, item) => total + (item.severity === 'error' ? 20 : item.severity === 'warning' ? 8 : 2), 0);
  return { flowSlug: input.flowSlug, score: Math.max(0, 100 - penalty), findings, overlaps: input.overlaps, checkedAt: input.checkedAt };
}

function overlapsForDefinition(flowSlug: string, active: readonly OverlapSubscription[], definition: JsonObject): FlowOverlapFinding[] {
  const trigger = isObject(definition.trigger) ? definition.trigger : {};
  const candidate: OverlapSubscription[] = typeof trigger.type === 'string'
    ? [{
        flowSlug,
        triggerKind: trigger.type,
        eventName: typeof trigger.eventName === 'string' ? trigger.eventName : null,
        hasFilter: trigger.filter !== undefined && trigger.filter !== null,
        definition,
      }]
    : [];
  return findFlowOverlaps([...active.filter(item => item.flowSlug !== flowSlug), ...candidate]).filter(item => item.flows.includes(flowSlug));
}

export function registerWave4AnalyticsRoutes(ctx: Wave4Context): void {
  const { app } = ctx;

  app.get('/v1/flows/overlaps', async (c) => {
    const identity = c.get('identity');
    const limited = ctx.rateLimit('read', identity.orgId);
    if (limited) return limited;
    const active = await withOrgTx(ctx.pool, identity.orgId, loadActiveSubscriptions, { readOnly: true });
    return c.json({ ok: true, overlaps: findFlowOverlaps(active.subscriptions), truncated: active.truncated, checkedAt: new Date(ctx.nowSec() * 1000).toISOString() });
  });

  app.get('/v1/flows/:slug/analytics', async (c) => {
    const identity = c.get('identity');
    const slug = c.req.param('slug');
    const windowDays = parseWindowDays(c.req.query('windowDays'));
    if (!SLUG_RE.test(slug) || windowDays === null) return c.json({ ok: false, error: 'invalid_analytics_request' }, 400);
    const limited = ctx.rateLimit('read', identity.orgId);
    if (limited) return limited;
    const nowSec = ctx.nowSec();
    const recentWindowDays = Math.min(7, Math.floor(windowDays / 3));
    const result = await withOrgTx(ctx.pool, identity.orgId, async (client) => {
      const flow = await client.query<{ id: string }>('SELECT id FROM fl_flows WHERE slug=$1', [slug]);
      const flowId = flow.rows[0]?.id;
      if (!flowId) return null;
      const daily = await client.query<{ date: string; runs: number; succeeded: number; failed: number }>(
        `WITH days AS (
           SELECT generate_series(
             date_trunc('day', to_timestamp($2::double precision) AT TIME ZONE 'UTC') - make_interval(days => $3::int - 1),
             date_trunc('day', to_timestamp($2::double precision) AT TIME ZONE 'UTC'),
             interval '1 day') AS day
         ), counts AS (
           SELECT date_trunc('day', started_at AT TIME ZONE 'UTC') AS day,
                  count(*)::int AS runs,
                  count(*) FILTER (WHERE status='succeeded')::int AS succeeded,
                  count(*) FILTER (WHERE status IN ('failed','timed_out','start_failed'))::int AS failed
           FROM fl_runs
           WHERE flow_id=$1
             AND started_at >= ((SELECT min(day) FROM days) AT TIME ZONE 'UTC')
             AND started_at <= to_timestamp($2::double precision)
           GROUP BY 1
         )
         SELECT to_char(d.day, 'YYYY-MM-DD') AS date,
                COALESCE(c.runs,0)::int AS runs, COALESCE(c.succeeded,0)::int AS succeeded, COALESCE(c.failed,0)::int AS failed
         FROM days d LEFT JOIN counts c ON c.day = d.day ORDER BY d.day`,
        [flowId, nowSec, windowDays],
      );
      const volume = await client.query<{ recent: number; baseline: number }>(
        `SELECT count(*) FILTER (WHERE started_at > to_timestamp($2::double precision - $3::double precision * 86400))::int AS recent,
                count(*) FILTER (WHERE started_at <= to_timestamp($2::double precision - $3::double precision * 86400))::int AS baseline
         FROM fl_runs
         WHERE flow_id=$1
           AND started_at > to_timestamp($2::double precision - $4::double precision * 86400)
           AND started_at <= to_timestamp($2::double precision)`,
        [flowId, nowSec, recentWindowDays, windowDays],
      );
      const steps = await client.query<{ node_id: string; succeeded: number; failed: number; skipped: number; avg_ms: number; p95_ms: number }>(
        `SELECT s.node_id,
                count(*) FILTER (WHERE s.status='succeeded')::int AS succeeded,
                count(*) FILTER (WHERE s.status='failed')::int AS failed,
                count(*) FILTER (WHERE s.status='skipped')::int AS skipped,
                COALESCE(avg(s.duration_ms), 0)::float8 AS avg_ms,
                COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY s.duration_ms), 0)::float8 AS p95_ms
         FROM fl_run_steps s
         JOIN fl_runs r ON r.org_id=s.org_id AND r.id=s.run_record_id
         WHERE r.flow_id=$1
           AND r.started_at >= (date_trunc('day', to_timestamp($2::double precision) AT TIME ZONE 'UTC') - make_interval(days => $3::int - 1)) AT TIME ZONE 'UTC'
           AND r.started_at <= to_timestamp($2::double precision)
         GROUP BY s.node_id`,
        [flowId, nowSec, windowDays],
      );
      const waiting = await client.query<{ node_id: string; waiting: number }>(
        `SELECT s.node_id, count(DISTINCT r.id)::int AS waiting
         FROM fl_run_steps s
         JOIN fl_runs r ON r.org_id=s.org_id AND r.id=s.run_record_id
         WHERE r.flow_id=$1
           AND r.status IN ('waiting','waiting_approval')
           AND s.status IN ('waiting','waiting_approval')
           AND s.attempt = (SELECT max(latest.attempt) FROM fl_run_steps latest
                            WHERE latest.org_id=s.org_id AND latest.run_record_id=s.run_record_id AND latest.node_id=s.node_id)
         GROUP BY s.node_id`,
        [flowId],
      );
      return { daily: daily.rows, volume: volume.rows[0] ?? { recent: 0, baseline: 0 }, steps: steps.rows, waiting: waiting.rows };
    }, { readOnly: true });
    if (!result) return c.json({ ok: false, error: 'not_found' }, 404);
    const waitingByNode = new Map(result.waiting.map(row => [row.node_id, row.waiting]));
    const statsByNode = new Map(result.steps.map(row => [row.node_id, row]));
    const nodes: NodeAnalyticsSummary[] = [...new Set([...statsByNode.keys(), ...waitingByNode.keys()])].sort().map(nodeId => {
      const stats = statsByNode.get(nodeId);
      return {
        nodeId,
        waiting: waitingByNode.get(nodeId) ?? 0,
        succeeded: stats?.succeeded ?? 0,
        failed: stats?.failed ?? 0,
        skipped: stats?.skipped ?? 0,
        avgDurationMs: Math.round(stats?.avg_ms ?? 0),
        p95DurationMs: Math.round(stats?.p95_ms ?? 0),
      };
    });
    const dailySeries: FlowAnalyticsDailyPoint[] = result.daily;
    return c.json({
      ok: true,
      flowSlug: slug,
      windowDays,
      totalRuns: dailySeries.reduce((total, point) => total + point.runs, 0),
      nodes,
      dailySeries,
      anomaly: computeTriggerAnomaly(windowDays, result.volume.recent, result.volume.baseline),
    });
  });

  app.post('/v1/flows/:slug/audit', async (c) => {
    const identity = c.get('identity');
    const slug = c.req.param('slug');
    if (!SLUG_RE.test(slug)) return c.json({ ok: false, error: 'invalid_slug' }, 400);
    const body = await readJsonObject(c.req.raw);
    if (!body || (body.definition !== undefined && !isObject(body.definition))) return c.json({ ok: false, error: 'invalid_audit_request' }, 400);
    if (body.definition !== undefined && !canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const limited = ctx.rateLimit('read', identity.orgId);
    if (limited) return limited;
    const draft = isObject(body.definition) ? body.definition : null;
    if (draft && countFlowNodes(draft, MAX_AUDIT_NODES) > MAX_AUDIT_NODES) return c.json({ ok: false, error: 'flow_too_large', limit: MAX_AUDIT_NODES }, 400);
    const loaded = await withOrgTx(ctx.pool, identity.orgId, async (client) => {
      const stored = await client.query<{ definition_json: JsonObject }>(
        `SELECT v.definition_json FROM fl_flows f
         JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id
         WHERE f.slug=$1 ORDER BY v.version_num DESC LIMIT 1`,
        [slug],
      );
      const definition = draft ?? stored.rows[0]?.definition_json ?? null;
      if (!definition) return null;
      const active = await loadActiveSubscriptions(client);
      const bindings = await client.query<{ key: string; value_json: JsonObject }>(
        'SELECT key, value_json FROM fl_state_kv WHERE namespace=$1',
        [CONNECT_BINDINGS_NAMESPACE],
      );
      return { definition, active, bindings: bindings.rows };
    }, { readOnly: true });
    if (!loaded) return c.json({ ok: false, error: 'not_found' }, 404);
    if (countFlowNodes(loaded.definition, MAX_AUDIT_NODES) > MAX_AUDIT_NODES) return c.json({ ok: false, error: 'flow_too_large', limit: MAX_AUDIT_NODES }, 400);
    const report = buildFlowAuditReport({
      flowSlug: slug,
      definition: loaded.definition,
      validator: ctx.validator,
      boundProfiles: new Map(loaded.bindings.map(row => [row.key, {
        enabled: row.value_json.enabled !== false,
        lastStatus: typeof row.value_json.lastStatus === 'string' ? row.value_json.lastStatus : 'unknown',
      }])),
      overlaps: overlapsForDefinition(slug, loaded.active.subscriptions, loaded.definition),
      checkedAt: new Date(ctx.nowSec() * 1000).toISOString(),
    });
    return c.json({ ok: true, ...report, truncated: loaded.active.truncated });
  });
}
