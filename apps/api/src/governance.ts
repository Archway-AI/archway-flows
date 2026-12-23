import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { scanRawSecrets } from '@archwayai/flows-config';
import type { AuthIdentity } from './auth.js';

export interface OrgQuota {
  readonly max_runs_per_day: number;
  readonly max_runs_per_month: number;
  readonly max_steps_per_month: number;
  readonly max_concurrent_runs: number;
}

export const DEFAULT_ORG_QUOTA: OrgQuota = {
  max_runs_per_day: 10_000,
  max_runs_per_month: 250_000,
  max_steps_per_month: 5_000_000,
  max_concurrent_runs: 250,
};

export const HARD_MAX_QUOTA: OrgQuota = {
  max_runs_per_day: 100_000_000,
  max_runs_per_month: 1_000_000_000,
  max_steps_per_month: 1_000_000_000_000,
  max_concurrent_runs: 100_000,
};

export type QuotaMetric =
  | 'max_runs_per_day'
  | 'max_runs_per_month'
  | 'max_steps_per_month'
  | 'max_concurrent_runs';

export class QuotaExceededError extends Error {
  constructor(
    public readonly metric: QuotaMetric,
    public readonly limit: number,
    public readonly current: number,
  ) {
    super(`Organization quota exceeded for ${metric}`);
    this.name = 'QuotaExceededError';
  }
}

const CONSOLE_READ_ROLES = new Set(['owner', 'admin', 'editor', 'member', 'viewer']);

function hasFirstPartyProfileScope(identity: AuthIdentity): boolean {
  return (
    identity.consoleAuth?.ok === true &&
    identity.consoleAuth.firstPartyProfileSession === true &&
    typeof identity.orgRole === 'string' &&
    CONSOLE_READ_ROLES.has(identity.orgRole)
  );
}

export function canRead(identity: AuthIdentity): boolean {
  return (
    !identity.scopes ||
    identity.scopes.includes('flows:read') ||
    identity.scopes.includes('flows:write') ||
    hasFirstPartyProfileScope(identity)
  );
}

export function canAuthor(identity: AuthIdentity): boolean {
  return (
    (identity.orgRole === 'owner' ||
      identity.orgRole === 'admin' ||
      identity.orgRole === 'editor') &&
    (identity.scopes?.includes('flows:write') === true || hasFirstPartyProfileScope(identity))
  );
}

export function canAdminWrite(identity: AuthIdentity): boolean {
  return (
    (identity.orgRole === 'owner' || identity.orgRole === 'admin') &&
    (identity.scopes?.includes('flows:write') === true || hasFirstPartyProfileScope(identity))
  );
}

export function canExportAudit(identity: AuthIdentity): boolean {
  return (
    (identity.orgRole === 'owner' || identity.orgRole === 'admin') &&
    (identity.scopes?.includes('flows:read') === true ||
      identity.scopes?.includes('flows:write') === true ||
      hasFirstPartyProfileScope(identity))
  );
}

function toSafeNumber(value: unknown, fallback = 0): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError(`Unsafe integer value: ${value}`);
    return value;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || String(parsed) !== value) {
      throw new RangeError(`Integer value exceeds safe JavaScript range: ${value}`);
    }
    return parsed;
  }
  return fallback;
}

export function utcPeriodKeys(nowSec: number): { day: string; month: string } {
  const iso = new Date(nowSec * 1000).toISOString();
  return { day: iso.slice(0, 10), month: iso.slice(0, 7) };
}

export async function acquireQuotaLock(client: PoolClient, orgId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-quota:' || $1, 0))", [orgId]);
}

export function validateQuotaUpdate(
  input: unknown,
  current: OrgQuota,
  ceiling?: OrgQuota,
  isDefault = false,
): { ok: true; quota: OrgQuota } | { ok: false; status: 400 | 403; error: string } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, status: 400, error: 'Invalid quota payload' };
  }
  const body = input as Record<string, unknown>;
  const allowedKeys = new Set<QuotaMetric>([
    'max_runs_per_day',
    'max_runs_per_month',
    'max_steps_per_month',
    'max_concurrent_runs',
  ]);
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some(k => !allowedKeys.has(k as QuotaMetric))) {
    return { ok: false, status: 400, error: 'Invalid quota fields' };
  }
  const checkInt = (field: QuotaMetric, min: number, max: number): number | null => {
    const raw = body[field];
    if (raw === undefined) return current[field];
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) return null;
    return raw;
  };
  const max_runs_per_day = checkInt('max_runs_per_day', 0, HARD_MAX_QUOTA.max_runs_per_day);
  const max_runs_per_month = checkInt('max_runs_per_month', 0, HARD_MAX_QUOTA.max_runs_per_month);
  const max_steps_per_month = checkInt('max_steps_per_month', 0, HARD_MAX_QUOTA.max_steps_per_month);
  const max_concurrent_runs = checkInt('max_concurrent_runs', 1, HARD_MAX_QUOTA.max_concurrent_runs);
  if (
    max_runs_per_day === null ||
    max_runs_per_month === null ||
    max_steps_per_month === null ||
    max_concurrent_runs === null
  ) {
    return { ok: false, status: 400, error: 'Quota values out of bounds' };
  }
  const next: OrgQuota = {
    max_runs_per_day,
    max_runs_per_month,
    max_steps_per_month,
    max_concurrent_runs,
  };
  if (ceiling) {
    for (const metric of allowedKeys) {
      const allowedMax = isDefault ? ceiling[metric] : Math.max(ceiling[metric], current[metric]);
      if (next[metric] > allowedMax) {
        return { ok: false, status: 403, error: 'quota_ceiling_exceeded' };
      }
    }
  }
  return { ok: true, quota: next };
}

export async function readOrgQuota(
  client: PoolClient,
  defaultQuota: OrgQuota = DEFAULT_ORG_QUOTA,
): Promise<{ quota: OrgQuota; is_default: boolean; updated_by: string | null; updated_at: string | null }> {
  const res = await client.query<{
    max_runs_per_day: number;
    max_runs_per_month: number;
    max_steps_per_month: number | string;
    max_concurrent_runs: number;
    updated_by: string;
    updated_at: Date | string;
  }>('SELECT max_runs_per_day,max_runs_per_month,max_steps_per_month,max_concurrent_runs,updated_by,updated_at FROM fl_org_quotas LIMIT 1');
  const row = res.rows[0];
  if (!row) {
    return { quota: defaultQuota, is_default: true, updated_by: null, updated_at: null };
  }
  return {
    quota: {
      max_runs_per_day: toSafeNumber(row.max_runs_per_day, defaultQuota.max_runs_per_day),
      max_runs_per_month: toSafeNumber(row.max_runs_per_month, defaultQuota.max_runs_per_month),
      max_steps_per_month: toSafeNumber(row.max_steps_per_month, defaultQuota.max_steps_per_month),
      max_concurrent_runs: toSafeNumber(row.max_concurrent_runs, defaultQuota.max_concurrent_runs),
    },
    is_default: false,
    updated_by: row.updated_by,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

async function decrementRunMetersLocked(
  client: PoolClient,
  orgId: string,
  startedAtSec: number,
): Promise<void> {
  const { day, month } = utcPeriodKeys(startedAtSec);
  await client.query(
    `WITH target AS MATERIALIZED (
       SELECT org_id, period_kind, period_key
       FROM fl_usage_meters
       WHERE org_id = $1
         AND (
           (period_kind = 'day' AND period_key = $2)
           OR (period_kind = 'month' AND period_key = $3)
         )
       ORDER BY period_kind ASC
       FOR UPDATE
     )
     UPDATE fl_usage_meters m
     SET runs_started = GREATEST(m.runs_started - 1, 0), updated_at = now()
     FROM target t
     WHERE m.org_id = t.org_id AND m.period_kind = t.period_kind AND m.period_key = t.period_key`,
    [orgId, day, month],
  );
}

export async function refundRunQuota(
  client: PoolClient,
  orgId: string,
  startedAtSec: number,
): Promise<void> {
  if (!Number.isFinite(startedAtSec)) return;
  await acquireQuotaLock(client, orgId);
  await decrementRunMetersLocked(client, orgId, startedAtSec);
}

export async function refundRunQuotaBatch(
  client: PoolClient,
  orgId: string,
  startedAtSecs: readonly number[],
): Promise<void> {
  const valid = startedAtSecs.filter(Number.isFinite);
  if (valid.length === 0) return;
  const counts = new Map<string, { periodKind: 'day' | 'month'; periodKey: string; count: number }>();
  for (const sec of valid) {
    const { day, month } = utcPeriodKeys(sec);
    const dk = `day:${day}`;
    const mk = `month:${month}`;
    const d = counts.get(dk);
    if (d) d.count += 1;
    else counts.set(dk, { periodKind: 'day', periodKey: day, count: 1 });
    const m = counts.get(mk);
    if (m) m.count += 1;
    else counts.set(mk, { periodKind: 'month', periodKey: month, count: 1 });
  }
  await acquireQuotaLock(client, orgId);
  const entries = [...counts.values()].sort((a, b) =>
    a.periodKind === b.periodKind ? a.periodKey.localeCompare(b.periodKey) : a.periodKind.localeCompare(b.periodKind),
  );
  await client.query(
    `WITH deltas(period_kind, period_key, dec_count) AS (
       SELECT * FROM UNNEST($2::text[], $3::text[], $4::bigint[])
     ),
     target AS MATERIALIZED (
       SELECT m.org_id, m.period_kind, m.period_key, d.dec_count
       FROM fl_usage_meters m
       JOIN deltas d ON d.period_kind = m.period_kind AND d.period_key = m.period_key
       WHERE m.org_id = $1
       ORDER BY m.period_kind ASC, m.period_key ASC
       FOR UPDATE OF m
     )
     UPDATE fl_usage_meters m
     SET runs_started = GREATEST(m.runs_started - t.dec_count, 0), updated_at = now()
     FROM target t
     WHERE m.org_id = t.org_id AND m.period_kind = t.period_kind AND m.period_key = t.period_key`,
    [orgId, entries.map(e => e.periodKind), entries.map(e => e.periodKey), entries.map(e => e.count)],
  );
}

export interface BatchQuotaItem {
  readonly id: string;
  readonly needsConcurrency: boolean;
  readonly chargeRun: boolean;
}

export interface BatchQuotaResult {
  readonly admittedCount: number;
  readonly chargedCount: number;
  readonly exceeded: QuotaExceededError | null;
  readonly reapedRunIds: string[];
}

export async function chargeRunMetersLocked(
  client: PoolClient,
  orgId: string,
  nowSec: number,
  runCount: number,
): Promise<void> {
  if (!Number.isSafeInteger(runCount) || runCount <= 0) return;
  const { day, month } = utcPeriodKeys(nowSec);
  await client.query(
    `INSERT INTO public.fl_usage_meters (org_id, period_kind, period_key, runs_started, steps_recorded, updated_at)
     VALUES
       ($1, 'day', $2, $4, 0, now()),
       ($1, 'month', $3, $4, 0, now())
     ON CONFLICT (org_id, period_kind, period_key) DO UPDATE
       SET runs_started = public.fl_usage_meters.runs_started + EXCLUDED.runs_started, updated_at = now()`,
    [orgId, day, month, runCount],
  );
}

export async function reapStalePendingRunsReturningIds(
  client: PoolClient,
  orgId: string,
  nowSec: number,
  stalePendingSec = 300,
  excludeIds: readonly string[] = [],
  onlyWorkflowIds?: readonly string[],
): Promise<string[]> {
  if (onlyWorkflowIds !== undefined && onlyWorkflowIds.length === 0) return [];
  const scopedFilter = onlyWorkflowIds !== undefined ? '\n           AND workflow_id = ANY($5::text[])' : '';
  const params: unknown[] = onlyWorkflowIds !== undefined
    ? [orgId, nowSec, stalePendingSec, excludeIds, onlyWorkflowIds]
    : [orgId, nowSec, stalePendingSec, excludeIds];
  const reaped = await client.query<{ id: string }>(
    `UPDATE fl_runs
     SET status='timed_out', finished_at=now(), lease_expires_at=NULL,
         error_summary=COALESCE(error_summary, 'Reaped stale pending run')
     WHERE org_id=$1
       AND id IN (
         SELECT id FROM fl_runs
         WHERE org_id=$1
           AND status='pending'
           AND run_id LIKE 'pending:%'
           AND started_at <= to_timestamp($2::double precision - $3::double precision)
           AND COALESCE(lease_expires_at, started_at + interval '60 seconds') <= to_timestamp($2::double precision)
           AND NOT (id = ANY($4::text[]))${scopedFilter}
         ORDER BY id ASC
         FOR UPDATE SKIP LOCKED
       )
     RETURNING id`,
    params,
  );
  return reaped.rows.map(r => r.id);
}

export async function reapStalePendingRuns(
  client: PoolClient,
  orgId: string,
  nowSec: number,
  stalePendingSec = 300,
  excludeIds: readonly string[] = [],
  onlyWorkflowIds?: readonly string[],
): Promise<number> {
  const ids = await reapStalePendingRunsReturningIds(
    client,
    orgId,
    nowSec,
    stalePendingSec,
    excludeIds,
    onlyWorkflowIds,
  );
  return ids.length;
}

export async function consumeRunQuotaBatch(
  client: PoolClient,
  orgId: string,
  nowSec: number,
  items: readonly BatchQuotaItem[],
  options?: {
    stalePendingSec?: number;
    defaultQuota?: OrgQuota;
    deferCharge?: boolean;
    onReapedRuns?: (client: PoolClient, orgId: string, reapedIds: readonly string[], nowSec: number) => Promise<void>;
  },
): Promise<BatchQuotaResult> {
  if (items.length === 0) return { admittedCount: 0, chargedCount: 0, exceeded: null, reapedRunIds: [] };
  const excludeIds = items.filter(i => i.needsConcurrency).map(i => i.id);
  if (excludeIds.length === 0) {
    return { admittedCount: items.length, chargedCount: 0, exceeded: null, reapedRunIds: [] };
  }
  const defaults = options?.defaultQuota ?? DEFAULT_ORG_QUOTA;
  const staleSec = options?.stalePendingSec ?? 300;
  const { day, month } = utcPeriodKeys(nowSec);

  await acquireQuotaLock(client, orgId);

  const snapshotRes = await client.query<{
    max_runs_per_day: number | string;
    max_runs_per_month: number | string;
    max_steps_per_month: number | string;
    max_concurrent_runs: number | string;
    active_runs: number | string;
    day_runs: number | string;
    month_runs: number | string;
    month_steps: number | string;
  }>(
    `SELECT
       COALESCE((SELECT max_runs_per_day FROM fl_org_quotas WHERE org_id=$1 LIMIT 1), $4) AS max_runs_per_day,
       COALESCE((SELECT max_runs_per_month FROM fl_org_quotas WHERE org_id=$1 LIMIT 1), $5) AS max_runs_per_month,
       COALESCE((SELECT max_steps_per_month FROM fl_org_quotas WHERE org_id=$1 LIMIT 1), $6) AS max_steps_per_month,
       COALESCE((SELECT max_concurrent_runs FROM fl_org_quotas WHERE org_id=$1 LIMIT 1), $7) AS max_concurrent_runs,
       (SELECT COUNT(*)::integer FROM fl_runs
        WHERE org_id=$1
          AND status IN ('pending','queued','running','waiting','waiting_approval')
          AND NOT (id = ANY($8::text[]))) AS active_runs,
       COALESCE((SELECT runs_started FROM fl_usage_meters WHERE org_id=$1 AND period_kind='day' AND period_key=$2), 0) AS day_runs,
       COALESCE((SELECT runs_started FROM fl_usage_meters WHERE org_id=$1 AND period_kind='month' AND period_key=$3), 0) AS month_runs,
       COALESCE((SELECT steps_recorded FROM fl_usage_meters WHERE org_id=$1 AND period_kind='month' AND period_key=$3), 0) AS month_steps`,
    [
      orgId,
      day,
      month,
      defaults.max_runs_per_day,
      defaults.max_runs_per_month,
      defaults.max_steps_per_month,
      defaults.max_concurrent_runs,
      excludeIds,
    ],
  );
  const snap = snapshotRes.rows[0];
  if (!snap) throw new Error('quota batch snapshot returned no row');
  const maxRunsDay = toSafeNumber(snap.max_runs_per_day, defaults.max_runs_per_day);
  const maxRunsMonth = toSafeNumber(snap.max_runs_per_month, defaults.max_runs_per_month);
  const maxStepsMonth = toSafeNumber(snap.max_steps_per_month, defaults.max_steps_per_month);
  const maxConcurrent = toSafeNumber(snap.max_concurrent_runs, defaults.max_concurrent_runs);
  let active = toSafeNumber(snap.active_runs, 0);
  let dayRuns = toSafeNumber(snap.day_runs, 0);
  let monthRuns = toSafeNumber(snap.month_runs, 0);
  const monthSteps = toSafeNumber(snap.month_steps, 0);

  let reapedRunIds: string[] = [];
  if (active + excludeIds.length > maxConcurrent) {
    reapedRunIds = await reapStalePendingRunsReturningIds(client, orgId, nowSec, staleSec, excludeIds);
    if (reapedRunIds.length > 0) {
      if (options?.onReapedRuns) {
        await options.onReapedRuns(client, orgId, reapedRunIds, nowSec);
      }
      const recounted = await client.query<{ active_runs: number | string }>(
        `SELECT COUNT(*)::integer AS active_runs FROM fl_runs
         WHERE org_id=$1
           AND status IN ('pending','queued','running','waiting','waiting_approval')
           AND NOT (id = ANY($2::text[]))`,
        [orgId, excludeIds],
      );
      active = toSafeNumber(recounted.rows[0]?.active_runs, active);
    }
  }

  let admittedCount = 0;
  let chargedCount = 0;
  let exceeded: QuotaExceededError | null = null;
  for (const item of items) {
    if (item.needsConcurrency) {
      if (active >= maxConcurrent) {
        exceeded = new QuotaExceededError('max_concurrent_runs', maxConcurrent, active);
        break;
      }
      if (item.chargeRun) {
        if (dayRuns >= maxRunsDay) {
          exceeded = new QuotaExceededError('max_runs_per_day', maxRunsDay, dayRuns);
          break;
        }
        if (monthRuns >= maxRunsMonth) {
          exceeded = new QuotaExceededError('max_runs_per_month', maxRunsMonth, monthRuns);
          break;
        }
        if (monthSteps >= maxStepsMonth) {
          exceeded = new QuotaExceededError('max_steps_per_month', maxStepsMonth, monthSteps);
          break;
        }
        dayRuns += 1;
        monthRuns += 1;
        chargedCount += 1;
      }
      active += 1;
    }
    admittedCount += 1;
  }

  if (options?.deferCharge !== true && chargedCount > 0) {
    await chargeRunMetersLocked(client, orgId, nowSec, chargedCount);
  }
  return { admittedCount, chargedCount, exceeded, reapedRunIds };
}

export async function consumeRunQuota(
  client: PoolClient,
  orgId: string,
  nowSec: number,
  options?: {
    excludeRunId?: string;
    stalePendingSec?: number;
    defaultQuota?: OrgQuota;
    chargeRun?: boolean;
    onReapedRuns?: (client: PoolClient, orgId: string, reapedIds: readonly string[], nowSec: number) => Promise<void>;
  },
): Promise<void> {
  const defaults = options?.defaultQuota ?? DEFAULT_ORG_QUOTA;
  const staleSec = options?.stalePendingSec ?? 300;
  const chargeRun = options?.chargeRun !== false;
  const res = await client.query<{
    exceeded_metric: QuotaMetric | null;
    quota_limit: number | string;
    current_usage: number | string;
    reaped_ids: string | null;
  }>(
    "SELECT exceeded_metric, quota_limit, current_usage, current_setting('app.last_reaped_run_ids', true) AS reaped_ids FROM public.fl_consume_run_quota($1,$2::double precision,$3::double precision,$4,$5,$6,$7,$8,$9)",
    [
      orgId,
      nowSec,
      staleSec,
      options?.excludeRunId ?? null,
      chargeRun,
      defaults.max_runs_per_day,
      defaults.max_runs_per_month,
      defaults.max_steps_per_month,
      defaults.max_concurrent_runs,
    ],
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error('fl_consume_run_quota returned no result row');
  }
  const reapedIds =
    typeof row.reaped_ids === 'string' && row.reaped_ids.length > 0
      ? row.reaped_ids.split(',').filter(Boolean)
      : [];
  if (reapedIds.length > 0 && options?.onReapedRuns) {
    await options.onReapedRuns(client, orgId, reapedIds, nowSec);
  }
  if (row.exceeded_metric) {
    throw new QuotaExceededError(
      row.exceeded_metric,
      toSafeNumber(row.quota_limit, 0),
      toSafeNumber(row.current_usage, 0),
    );
  }
}

export async function recordStepUsage(
  client: PoolClient,
  orgId: string,
  stepCount: number,
  nowSec: number,
): Promise<void> {
  if (!Number.isSafeInteger(stepCount) || stepCount <= 0) return;
  await client.query('SELECT public.fl_record_step_usage($1,$2::double precision,$3)', [
    orgId,
    nowSec,
    stepCount,
  ]);
}

export async function readUsageSummary(
  client: PoolClient,
  nowSec: number,
  days: number,
  defaultQuota: OrgQuota = DEFAULT_ORG_QUOTA,
) {
  const { quota, is_default } = await readOrgQuota(client, defaultQuota);
  const { day, month } = utcPeriodKeys(nowSec);
  const minDay = utcPeriodKeys(nowSec - (days - 1) * 86_400).day;
  const activeRes = await client.query<{ active: number | string }>(
    "SELECT COUNT(*)::integer AS active FROM fl_runs WHERE status IN ('pending','queued','running','waiting','waiting_approval')",
  );
  const currentRes = await client.query<{ period_kind: string; runs_started: number | string; steps_recorded: number | string }>(
    "SELECT period_kind,runs_started,steps_recorded FROM fl_usage_meters WHERE (period_kind='day' AND period_key=$1) OR (period_kind='month' AND period_key=$2)",
    [day, month],
  );
  const historyRes = await client.query<{ period_key: string; runs_started: number | string; steps_recorded: number | string }>(
    "SELECT period_key,runs_started,steps_recorded FROM fl_usage_meters WHERE period_kind='day' AND period_key >= $1 ORDER BY period_key DESC LIMIT $2",
    [minDay, days],
  );
  const dayRow = currentRes.rows.find(r => r.period_kind === 'day');
  const monthRow = currentRes.rows.find(r => r.period_kind === 'month');
  return {
    period_day: day,
    period_month: month,
    active_runs: toSafeNumber(activeRes.rows[0]?.active, 0),
    day: {
      runs_started: toSafeNumber(dayRow?.runs_started, 0),
      steps_recorded: toSafeNumber(dayRow?.steps_recorded, 0),
    },
    month: {
      runs_started: toSafeNumber(monthRow?.runs_started, 0),
      steps_recorded: toSafeNumber(monthRow?.steps_recorded, 0),
    },
    quotas: quota,
    quotas_default: is_default,
    daily_history: historyRes.rows.map(row => ({
      day: row.period_key,
      runs_started: toSafeNumber(row.runs_started, 0),
      steps_recorded: toSafeNumber(row.steps_recorded, 0),
    })),
  };
}

export interface AuditEventInput {
  readonly orgId: string;
  readonly actorId: string;
  readonly actorRole: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly summary?: string;
  readonly metadata?: Record<string, unknown>;
}

export async function recordAuditEvent(client: PoolClient, event: AuditEventInput): Promise<void> {
  const safeMetadata = event.metadata && scanRawSecrets(event.metadata).length === 0 ? event.metadata : {};
  const safeSummary =
    typeof event.summary === 'string' && scanRawSecrets(event.summary).length === 0
      ? event.summary.slice(0, 500)
      : null;
  await client.query(
    `INSERT INTO fl_audit_log (id,org_id,actor_id,actor_role,action,resource_type,resource_id,summary,metadata_json)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      randomUUID(),
      event.orgId,
      event.actorId.slice(0, 256),
      event.actorRole.slice(0, 64),
      event.action,
      event.resourceType,
      event.resourceId.slice(0, 256),
      safeSummary,
      JSON.stringify(safeMetadata),
    ],
  );
}

const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-](\d{2}):(\d{2}))$/;

export function isValidRfc3339(value: string): boolean {
  const m = RFC3339_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return false;
  if (m[7] !== undefined && m[8] !== undefined) {
    const offH = Number(m[7]);
    const offM = Number(m[8]);
    if (offH > 23 || offM > 59) return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day &&
    check.getUTCHours() === hour &&
    check.getUTCMinutes() === minute &&
    check.getUTCSeconds() === second &&
    Number.isFinite(Date.parse(value))
  );
}

export interface AuditCursor {
  readonly created_at: string;
  readonly id: string;
}

export function encodeAuditCursor(cursor: AuditCursor): string {
  return Buffer.from(JSON.stringify({ t: cursor.created_at, i: cursor.id }), 'utf8').toString('base64url');
}

export function decodeAuditCursor(raw: string): AuditCursor | null {
  if (!raw || raw.length > 512) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.t !== 'string' ||
      !isValidRfc3339(obj.t) ||
      typeof obj.i !== 'string' ||
      obj.i.length < 1 ||
      obj.i.length > 128
    ) {
      return null;
    }
    return { created_at: obj.t, id: obj.i };
  } catch {
    return null;
  }
}

export interface AuditExportQuery {
  readonly since?: string;
  readonly until?: string;
  readonly action?: string;
  readonly cursor?: AuditCursor;
  readonly limit: number;
}

export interface AuditExportEntry {
  readonly id: string;
  readonly org_id: string;
  readonly actor_id: string;
  readonly actor_role: string;
  readonly action: string;
  readonly resource_type: string;
  readonly resource_id: string;
  readonly summary: string | null;
  readonly metadata_json: unknown;
  readonly created_at: string;
}

export async function queryAuditLog(
  client: PoolClient,
  filter: AuditExportQuery,
): Promise<{ entries: AuditExportEntry[]; has_more: boolean; next_cursor: string | null }> {
  const res = await client.query<{
    id: string;
    org_id: string;
    actor_id: string;
    actor_role: string;
    action: string;
    resource_type: string;
    resource_id: string;
    summary: string | null;
    metadata_json: unknown;
    created_at_iso?: string;
    created_at?: Date | string;
  }>(
    `SELECT id,org_id,actor_id,actor_role,action,resource_type,resource_id,summary,metadata_json,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_iso
     FROM fl_audit_log
     WHERE ($1::timestamptz IS NULL OR created_at >= $1::timestamptz)
       AND ($2::timestamptz IS NULL OR created_at <= $2::timestamptz)
       AND ($3::text IS NULL OR action = $3)
       AND ($4::timestamptz IS NULL OR (created_at, id) < ($4::timestamptz, $5::text))
     ORDER BY created_at DESC, id DESC
     LIMIT $6`,
    [
      filter.since ?? null,
      filter.until ?? null,
      filter.action ?? null,
      filter.cursor?.created_at ?? null,
      filter.cursor?.id ?? null,
      filter.limit + 1,
    ],
  );
  const hasMore = res.rows.length > filter.limit;
  const sliced = hasMore ? res.rows.slice(0, filter.limit) : res.rows;
  const entries = sliced.map(row => ({
    id: row.id,
    org_id: row.org_id,
    actor_id: row.actor_id,
    actor_role: row.actor_role,
    action: row.action,
    resource_type: row.resource_type,
    resource_id: row.resource_id,
    summary: row.summary,
    metadata_json: row.metadata_json,
    created_at:
      typeof row.created_at_iso === 'string'
        ? row.created_at_iso
        : row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at ?? ''),
  }));
  const last = entries.at(-1);
  return {
    entries,
    has_more: hasMore,
    next_cursor: hasMore && last ? encodeAuditCursor({ created_at: last.created_at, id: last.id }) : null,
  };
}

export function formatAuditNdjson(entries: readonly AuditExportEntry[]): string {
  return entries.map(entry => JSON.stringify(entry)).join('\n') + (entries.length > 0 ? '\n' : '');
}
