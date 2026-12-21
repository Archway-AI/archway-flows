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

export function canAuthor(identity: AuthIdentity): boolean {
  return (
    (identity.orgRole === 'owner' || identity.orgRole === 'admin' || identity.orgRole === 'editor') &&
    identity.scopes?.includes('flows:write') === true
  );
}

export function canAdminWrite(identity: AuthIdentity): boolean {
  return (
    (identity.orgRole === 'owner' || identity.orgRole === 'admin') &&
    identity.scopes?.includes('flows:write') === true
  );
}

export function canExportAudit(identity: AuthIdentity): boolean {
  return (
    (identity.orgRole === 'owner' || identity.orgRole === 'admin') &&
    (identity.scopes?.includes('flows:read') === true || identity.scopes?.includes('flows:write') === true)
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

async function decrementRunMetersLocked(client: PoolClient, startedAtSec: number): Promise<void> {
  const { day, month } = utcPeriodKeys(startedAtSec);
  for (const [kind, key] of [['day', day], ['month', month]] as const) {
    await client.query(
      `UPDATE fl_usage_meters
       SET runs_started = GREATEST(runs_started - 1, 0), updated_at = now()
       WHERE period_kind = $1 AND period_key = $2`,
      [kind, key],
    );
  }
}

export async function refundRunQuota(
  client: PoolClient,
  orgId: string,
  startedAtSec: number,
): Promise<void> {
  if (!Number.isFinite(startedAtSec)) return;
  await acquireQuotaLock(client, orgId);
  await decrementRunMetersLocked(client, startedAtSec);
}

export async function consumeRunQuota(
  client: PoolClient,
  orgId: string,
  nowSec: number,
  options?: { excludeRunId?: string; stalePendingSec?: number; defaultQuota?: OrgQuota },
): Promise<void> {
  await acquireQuotaLock(client, orgId);
  const { quota } = await readOrgQuota(client, options?.defaultQuota ?? DEFAULT_ORG_QUOTA);
  const { day, month } = utcPeriodKeys(nowSec);
  const countActive = async (): Promise<number> => {
    const activeRes = options?.excludeRunId
      ? await client.query<{ active: number | string }>(
          "SELECT COUNT(*)::integer AS active FROM fl_runs WHERE status IN ('pending','queued','running','waiting','waiting_approval') AND id <> $1",
          [options.excludeRunId],
        )
      : await client.query<{ active: number | string }>(
          "SELECT COUNT(*)::integer AS active FROM fl_runs WHERE status IN ('pending','queued','running','waiting','waiting_approval')",
        );
    return toSafeNumber(activeRes.rows[0]?.active, 0);
  };
  let reapedAlready = false;
  const reapStalePendingOnce = async (): Promise<boolean> => {
    if (reapedAlready) return false;
    reapedAlready = true;
    const staleSec = options?.stalePendingSec ?? 300;
    const reaped = await client.query<{ started_sec: number | string | null; should_refund?: boolean }>(
      `UPDATE fl_runs
       SET status = CASE WHEN error_summary IN ('uncertain_start','uncertain_in_flight','confirmed_started_unrecorded') THEN 'timed_out' ELSE 'start_failed' END,
           finished_at = now(),
           error_summary = COALESCE(error_summary, 'Reaped stale pending run')
       WHERE id IN (
         SELECT id FROM fl_runs
         WHERE status = 'pending'
           AND run_id LIKE 'pending:%'
           AND started_at <= to_timestamp($1::double precision - $2::double precision)
           AND ($3::text IS NULL OR id <> $3)
         FOR UPDATE SKIP LOCKED
       )
       RETURNING FLOOR(EXTRACT(EPOCH FROM started_at))::bigint AS started_sec,
                 (status = 'start_failed') AS should_refund`,
      [nowSec, staleSec, options?.excludeRunId ?? null],
    );
    for (const row of reaped.rows) {
      if (row.should_refund !== false && row.started_sec !== null && row.started_sec !== undefined) {
        await decrementRunMetersLocked(client, toSafeNumber(row.started_sec, nowSec));
      }
    }
    return reaped.rows.length > 0;
  };
  const readMeters = async () => {
    const meterRes = await client.query<{ period_kind: string; runs_started: number | string; steps_recorded: number | string }>(
      "SELECT period_kind,runs_started,steps_recorded FROM fl_usage_meters WHERE (period_kind='day' AND period_key=$1) OR (period_kind='month' AND period_key=$2) ORDER BY period_kind FOR UPDATE",
      [day, month],
    );
    const dayRow = meterRes.rows.find(r => r.period_kind === 'day');
    const monthRow = meterRes.rows.find(r => r.period_kind === 'month');
    return {
      dayRuns: toSafeNumber(dayRow?.runs_started, 0),
      monthRuns: toSafeNumber(monthRow?.runs_started, 0),
      monthSteps: toSafeNumber(monthRow?.steps_recorded, 0),
    };
  };
  let active = await countActive();
  if (active >= quota.max_concurrent_runs && (await reapStalePendingOnce())) {
    active = await countActive();
  }
  if (active >= quota.max_concurrent_runs) {
    throw new QuotaExceededError('max_concurrent_runs', quota.max_concurrent_runs, active);
  }
  let meters = await readMeters();
  if ((meters.dayRuns >= quota.max_runs_per_day || meters.monthRuns >= quota.max_runs_per_month) && (await reapStalePendingOnce())) {
    meters = await readMeters();
  }
  if (meters.dayRuns >= quota.max_runs_per_day) {
    throw new QuotaExceededError('max_runs_per_day', quota.max_runs_per_day, meters.dayRuns);
  }
  if (meters.monthRuns >= quota.max_runs_per_month) {
    throw new QuotaExceededError('max_runs_per_month', quota.max_runs_per_month, meters.monthRuns);
  }
  if (meters.monthSteps >= quota.max_steps_per_month) {
    throw new QuotaExceededError('max_steps_per_month', quota.max_steps_per_month, meters.monthSteps);
  }
  for (const [kind, key] of [['day', day], ['month', month]] as const) {
    await client.query(
      `INSERT INTO fl_usage_meters (org_id,period_kind,period_key,runs_started,steps_recorded,updated_at)
       VALUES ($1,$2,$3,1,0,now())
       ON CONFLICT (org_id,period_kind,period_key) DO UPDATE
         SET runs_started=fl_usage_meters.runs_started + 1, updated_at=now()`,
      [orgId, kind, key],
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
  await acquireQuotaLock(client, orgId);
  const { day, month } = utcPeriodKeys(nowSec);
  for (const [kind, key] of [['day', day], ['month', month]] as const) {
    await client.query(
      `INSERT INTO fl_usage_meters (org_id,period_kind,period_key,runs_started,steps_recorded,updated_at)
       VALUES ($1,$2,$3,0,$4,now())
       ON CONFLICT (org_id,period_kind,period_key) DO UPDATE
         SET steps_recorded=fl_usage_meters.steps_recorded + EXCLUDED.steps_recorded, updated_at=now()`,
      [orgId, kind, key, stepCount],
    );
  }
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
