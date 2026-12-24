import type { PoolClient } from 'pg';
import { utcPeriodKeys, type OrgQuota } from './governance.js';

export interface LinkLimits {
  readonly max_open_runs_per_link: number;
  readonly max_runs_per_day_per_link: number;
  readonly max_paid_chat_answers_per_day_per_link: number;
}

export const DEFAULT_LINK_LIMITS: LinkLimits = {
  max_open_runs_per_link: 25,
  max_runs_per_day_per_link: 1_000,
  max_paid_chat_answers_per_day_per_link: 200,
};

export type LinkLimitMetric = 'open_runs' | 'runs_per_day' | 'paid_chat_answers_per_day';

export class LinkLimitExceededError extends Error {
  constructor(
    public readonly metric: LinkLimitMetric,
    public readonly retryAfterSec: number,
  ) {
    super('Link limit exceeded');
    this.name = 'LinkLimitExceededError';
  }
}

export interface LinkUsageTarget {
  readonly orgId: string;
  readonly flowId: string;
  readonly kind: 'form' | 'chat';
  readonly nowSec: number;
  readonly paidAnswer: boolean;
  readonly excludeRunId?: string;
}

const LIMITS_NAMESPACE = 'public_link_limits';
const USAGE_NAMESPACE = 'public_link_usage';
const LIMITS_KEY = 'config';
const LIMIT_KEYS = Object.keys(DEFAULT_LINK_LIMITS) as Array<keyof LinkLimits>;
const MAX_LINK_LIMIT = 10_000_000;
const OPEN_STATUSES = ['pending', 'queued', 'running', 'waiting', 'waiting_approval'];
const OPEN_RUN_RETRY_AFTER_SEC = 30;

function validLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_LINK_LIMIT;
}

function mergeLimits(stored: unknown): LinkLimits {
  const source = stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  const merged: Record<string, number> = { ...DEFAULT_LINK_LIMITS };
  for (const key of LIMIT_KEYS) {
    const candidate = source[key];
    if (validLimit(candidate)) merged[key] = candidate;
  }
  return merged as unknown as LinkLimits;
}

export async function readLinkLimits(client: PoolClient, orgId: string): Promise<LinkLimits> {
  const res = await client.query<{ value_json: unknown }>(
    'SELECT value_json FROM fl_state_kv WHERE org_id=$1 AND namespace=$2 AND key=$3',
    [orgId, LIMITS_NAMESPACE, LIMITS_KEY],
  );
  return mergeLimits(res.rows[0]?.value_json);
}

export function validateLinkLimitsUpdate(
  input: unknown,
  current: LinkLimits,
  quota: OrgQuota,
): { ok: true; limits: LinkLimits; stored: Record<string, number> } | { ok: false; error: string } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'Invalid link limits payload' };
  const body = input as Record<string, unknown>;
  const next: Record<string, number> = { ...current };
  const stored: Record<string, number> = {};
  for (const key of Object.keys(body)) {
    if (!(LIMIT_KEYS as string[]).includes(key)) return { ok: false, error: `Unexpected link limit: ${key}` };
  }
  for (const key of LIMIT_KEYS) {
    const raw = body[key];
    if (raw === undefined) continue;
    if (raw === null) {
      next[key] = DEFAULT_LINK_LIMITS[key];
      continue;
    }
    if (!validLimit(raw)) return { ok: false, error: `Invalid ${key}` };
    next[key] = raw;
  }
  const strictlyBelow = (value: number, ceiling: number) => ceiling <= 1 || value < ceiling;
  if (!strictlyBelow(next.max_open_runs_per_link!, quota.max_concurrent_runs)) {
    return { ok: false, error: 'max_open_runs_per_link must be below the organization concurrent run quota' };
  }
  if (!strictlyBelow(next.max_runs_per_day_per_link!, quota.max_runs_per_day)) {
    return { ok: false, error: 'max_runs_per_day_per_link must be below the organization daily run quota' };
  }
  if (next.max_paid_chat_answers_per_day_per_link! > next.max_runs_per_day_per_link!) {
    return { ok: false, error: 'max_paid_chat_answers_per_day_per_link must not exceed max_runs_per_day_per_link' };
  }
  for (const key of LIMIT_KEYS) {
    if (next[key] !== DEFAULT_LINK_LIMITS[key]) stored[key] = next[key]!;
  }
  return { ok: true, limits: next as unknown as LinkLimits, stored };
}

export async function writeLinkLimits(client: PoolClient, orgId: string, stored: Record<string, number>): Promise<void> {
  await client.query(
    `INSERT INTO fl_state_kv (org_id,namespace,key,value_json) VALUES ($1,$2,$3,$4::jsonb)
     ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=now()`,
    [orgId, LIMITS_NAMESPACE, LIMITS_KEY, JSON.stringify(stored)],
  );
}

function usageKey(metric: 'runs' | 'paid', target: LinkUsageTarget, day: string): string {
  return `${metric}:${target.flowId}:${target.kind}:${day}`;
}

async function incrementUsage(client: PoolClient, target: LinkUsageTarget, metric: 'runs' | 'paid', day: string, limit: number): Promise<boolean> {
  const dayEndSec = Math.floor(target.nowSec / 86_400) * 86_400 + 2 * 86_400;
  const res = await client.query(
    `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
     VALUES ($1,$2,$3,jsonb_build_object('count',1),to_timestamp($4::double precision))
     ON CONFLICT (org_id,namespace,key) DO UPDATE
       SET value_json=jsonb_build_object('count',(fl_state_kv.value_json->>'count')::bigint+1),updated_at=now()
       WHERE (fl_state_kv.value_json->>'count')::bigint < $5
     RETURNING 1`,
    [target.orgId, USAGE_NAMESPACE, usageKey(metric, target, day), dayEndSec, limit],
  );
  return res.rowCount === 1;
}

function secondsUntilNextUtcDay(nowSec: number): number {
  return Math.max(1, (Math.floor(nowSec / 86_400) + 1) * 86_400 - Math.floor(nowSec));
}

export async function enforceLinkLimits(client: PoolClient, target: LinkUsageTarget): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('link-limit:' || $1 || ':' || $2 || ':' || $3, 0))", [
    target.orgId,
    target.flowId,
    target.kind,
  ]);
  const limits = await readLinkLimits(client, target.orgId);
  const open = await client.query<{ open: number }>(
    `SELECT COUNT(*)::integer AS open FROM fl_runs
     WHERE org_id=$1 AND flow_id=$2 AND status = ANY($3::text[]) AND trigger_payload_json->>'type'=$4 AND id <> $5`,
    [target.orgId, target.flowId, OPEN_STATUSES, target.kind, target.excludeRunId ?? ''],
  );
  if ((open.rows[0]?.open ?? 0) >= limits.max_open_runs_per_link) {
    throw new LinkLimitExceededError('open_runs', OPEN_RUN_RETRY_AFTER_SEC);
  }
  const { day } = utcPeriodKeys(target.nowSec);
  const retryAfter = secondsUntilNextUtcDay(target.nowSec);
  if (!(await incrementUsage(client, target, 'runs', day, limits.max_runs_per_day_per_link))) {
    throw new LinkLimitExceededError('runs_per_day', retryAfter);
  }
  if (target.paidAnswer && !(await incrementUsage(client, target, 'paid', day, limits.max_paid_chat_answers_per_day_per_link))) {
    throw new LinkLimitExceededError('paid_chat_answers_per_day', retryAfter);
  }
}

export async function releaseLinkUsage(client: PoolClient, target: LinkUsageTarget): Promise<void> {
  const { day } = utcPeriodKeys(target.nowSec);
  const metrics: Array<'runs' | 'paid'> = target.paidAnswer ? ['runs', 'paid'] : ['runs'];
  for (const metric of metrics) {
    await client.query(
      `UPDATE fl_state_kv SET value_json=jsonb_build_object('count',GREATEST(0,(value_json->>'count')::bigint-1)),updated_at=now()
       WHERE org_id=$1 AND namespace=$2 AND key=$3`,
      [target.orgId, USAGE_NAMESPACE, usageKey(metric, target, day)],
    );
  }
}
