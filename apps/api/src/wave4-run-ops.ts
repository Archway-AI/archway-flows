import { withOrgTx } from '@archwayai/flows-db';
import { canonicalizeJson, scanRawSecrets, sha256Hex, type BulkRunOperationResult } from '@archwayai/flows-config';
import type { AuthIdentity } from './auth.js';
import { canAuthor, recordAuditEvent } from './governance.js';
import {
  ACTIVE_RUN_STATUSES,
  RUN_ID_RE,
  SLUG_RE,
  isObject,
  readJsonObject,
  replayWorkflowPrefix,
  type JsonObject,
  type Wave4Context,
  type Wave4RouteContext,
} from './wave4-context.js';

export const BULK_RUN_LIMIT = 100;
export const BACKFILL_ITEM_LIMIT = 100;
const RETRYABLE_STATUSES = new Set(['failed', 'cancelled', 'timed_out']);
const FAILED_REPLAY_STATUSES = ['failed', 'cancelled', 'timed_out', 'start_failed'];
const IDEMPOTENCY_PREFIX_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const REPLAY_NODE_ID_RE = /^[a-z_][a-z0-9_]{0,62}$/;

type RunOutcome = BulkRunOperationResult['results'][number];

function parseRunIds(body: JsonObject | null): string[] | null {
  if (!body || !Array.isArray(body.runIds) || body.runIds.length < 1 || body.runIds.length > BULK_RUN_LIMIT) return null;
  if (!body.runIds.every((id): id is string => typeof id === 'string' && RUN_ID_RE.test(id))) return null;
  return [...new Set(body.runIds)];
}

function summarize(operation: BulkRunOperationResult['operation'], results: RunOutcome[]): BulkRunOperationResult {
  const succeeded = results.filter(result => result.ok).length;
  return { operation, requested: results.length, succeeded, failed: results.length - succeeded, results };
}

async function auditBulk(ctx: Wave4Context, identity: AuthIdentity, summary: BulkRunOperationResult): Promise<void> {
  await withOrgTx(ctx.pool, identity.orgId, client => recordAuditEvent(client, {
    orgId: identity.orgId,
    actorId: identity.actorId,
    actorRole: identity.orgRole ?? 'unknown',
    action: `run.bulk_${summary.operation}`,
    resourceType: 'run',
    resourceId: `bulk:${summary.requested}`,
    summary: `Bulk ${summary.operation} of ${summary.requested} run(s): ${summary.succeeded} succeeded, ${summary.failed} failed`,
    metadata: {
      requested: summary.requested,
      succeeded: summary.succeeded,
      failed: summary.failed,
      run_ids: summary.results.map(result => result.runId),
    },
  }));
}

async function authorGate(ctx: Wave4Context, c: Wave4RouteContext): Promise<AuthIdentity | Response> {
  const identity = c.get('identity');
  if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
  return ctx.rateLimit('trigger', identity.orgId) ?? identity;
}

export function registerWave4RunOpsRoutes(ctx: Wave4Context): void {
  const { app } = ctx;

  type RetryTarget =
    | { nodeId: string; attempt: number }
    | { error: 'not_found' | 'run_not_retryable' | 'no_replay_entry_node' };

  const loadBulkRetryTargets = async (identity: AuthIdentity, runIds: readonly string[]): Promise<Map<string, RetryTarget>> =>
    withOrgTx(ctx.pool, identity.orgId, async (client) => {
      const runsRes = await client.query<{ id: string; status: string; flow_version_id: string; flow_slug: string }>(
        'SELECT r.id, r.status, r.flow_version_id, f.slug AS flow_slug FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id WHERE r.id = ANY($1::text[])',
        [runIds],
      );
      const runById = new Map(runsRes.rows.map(r => [r.id, r]));
      const retryableRuns: Array<{ id: string; status: string; flow_version_id: string; flow_slug: string }> = [];
      const targets = new Map<string, RetryTarget>();
      for (const runId of runIds) {
        const run = runById.get(runId);
        if (!run) {
          targets.set(runId, { error: 'not_found' });
        } else if (!RETRYABLE_STATUSES.has(run.status)) {
          targets.set(runId, { error: 'run_not_retryable' });
        } else {
          retryableRuns.push(run);
        }
      }
      if (retryableRuns.length === 0) return targets;

      const retryableIds = retryableRuns.map(r => r.id);
      const prefixes = retryableRuns.map(r => replayWorkflowPrefix(identity.orgId, r.flow_slug, r.id));
      const attemptsRes = await client.query<{ run_id: string; attempt: number }>(
        `SELECT u.run_id, count(r.id)::int AS attempt
         FROM UNNEST($1::text[], $2::text[]) AS u(run_id, prefix)
         LEFT JOIN fl_runs r
           ON starts_with(r.workflow_id, u.prefix)
          AND r.status = ANY($3::text[])
         GROUP BY u.run_id`,
        [retryableIds, prefixes, FAILED_REPLAY_STATUSES],
      );
      const attemptByRunId = new Map(attemptsRes.rows.map(r => [r.run_id, r.attempt]));

      const failedStepsRes = await client.query<{ run_record_id: string; node_id: string }>(
        `SELECT DISTINCT ON (run_record_id) run_record_id, node_id
         FROM fl_run_steps
         WHERE run_record_id = ANY($1::text[]) AND status='failed'
         ORDER BY run_record_id, started_at NULLS LAST, id`,
        [retryableIds],
      );
      const failedStepByRunId = new Map(failedStepsRes.rows.map(r => [r.run_record_id, r.node_id]));

      const fallbackVersionIds = [...new Set(
        retryableRuns.filter(r => !failedStepByRunId.has(r.id)).map(r => r.flow_version_id),
      )];
      const definitionByVersionId = new Map<string, JsonObject>();
      if (fallbackVersionIds.length > 0) {
        const versionsRes = await client.query<{ id: string; definition_json: JsonObject }>(
          'SELECT id, definition_json FROM fl_flow_versions WHERE id = ANY($1::text[])',
          [fallbackVersionIds],
        );
        for (const v of versionsRes.rows) {
          definitionByVersionId.set(v.id, v.definition_json);
        }
      }

      for (const run of retryableRuns) {
        const attempt = attemptByRunId.get(run.id) ?? 0;
        const failedNodeId = failedStepByRunId.get(run.id);
        if (failedNodeId !== undefined) {
          targets.set(run.id, { nodeId: failedNodeId, attempt });
          continue;
        }
        const definition = definitionByVersionId.get(run.flow_version_id);
        const triggerId = definition && isObject(definition.trigger) && typeof definition.trigger.id === 'string' ? definition.trigger.id : null;
        const entryEdge = definition && Array.isArray(definition.edges)
          ? definition.edges.filter(isObject).find(edge => edge.from === triggerId && typeof edge.to === 'string')
          : undefined;
        targets.set(run.id, typeof entryEdge?.to === 'string' ? { nodeId: entryEdge.to, attempt } : { error: 'no_replay_entry_node' });
      }
      return targets;
    }, { readOnly: true });

  const retryRun = async (identity: AuthIdentity, runId: string, target: RetryTarget): Promise<RunOutcome> => {
    if ('error' in target) return { runId, ok: false, error: target.error };
    if (!REPLAY_NODE_ID_RE.test(target.nodeId)) return { runId, ok: false, error: 'invalid_replay_node' };
    try {
      const replayed = await ctx.replayRun(identity, runId, target.nodeId, `bulk-retry:${runId}:${target.nodeId}:${target.attempt}`);
      if (replayed.kind === 'ok' || replayed.kind === 'deduplicated') {
        const failed = FAILED_REPLAY_STATUSES.includes(replayed.status ?? '');
        return failed ? { runId, ok: false, error: `replay_${replayed.status}` } : { runId, ok: true };
      }
      return { runId, ok: false, error: replayed.kind };
    } catch {
      return { runId, ok: false, error: 'replay_failed' };
    }
  };

  app.post('/v1/runs/bulk-retry', async (c) => {
    const identity = await authorGate(ctx, c);
    if (identity instanceof Response) return identity;
    const runIds = parseRunIds(await readJsonObject(c.req.raw));
    if (!runIds) return c.json({ ok: false, error: 'invalid_bulk_request', limit: BULK_RUN_LIMIT }, 400);
    const targets = await loadBulkRetryTargets(identity, runIds);
    const results: RunOutcome[] = [];
    for (const runId of runIds) results.push(await retryRun(identity, runId, targets.get(runId) ?? { error: 'not_found' }));
    const summary = summarize('retry', results);
    await auditBulk(ctx, identity, summary);
    return c.json({ ok: true, ...summary });
  });

  const cancelRun = async (identity: AuthIdentity, runId: string, reason: string): Promise<RunOutcome> => {
    const run = await withOrgTx(ctx.pool, identity.orgId, async client => (await client.query<{ id: string; status: string; workflow_id: string }>(
      'SELECT id, status, workflow_id FROM fl_runs WHERE id=$1',
      [runId],
    )).rows[0], { readOnly: true });
    if (!run) return { runId, ok: false, error: 'not_found' };
    if (!(ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status)) return { runId, ok: false, error: 'run_not_active' };
    if (!ctx.workflowStarter.cancelWorkflow) return { runId, ok: false, error: 'cancel_unavailable' };
    try {
      await ctx.workflowStarter.cancelWorkflow({ orgId: identity.orgId, workflowId: run.workflow_id, reason });
    } catch {
      return { runId, ok: false, error: 'cancel_failed' };
    }
    const updated = await withOrgTx(ctx.pool, identity.orgId, client => client.query(
      `UPDATE fl_runs SET status='cancelled', finished_at=COALESCE(finished_at, now()), lease_expires_at=NULL, error_summary='cancelled_by_operator'
       WHERE id=$1 AND status = ANY($2::text[]) RETURNING id`,
      [run.id, [...ACTIVE_RUN_STATUSES]],
    ));
    if (updated.rows.length > 0) ctx.notifyRunUpdate(identity.orgId, run.id);
    return { runId, ok: true };
  };

  app.post('/v1/runs/bulk-cancel', async (c) => {
    const identity = await authorGate(ctx, c);
    if (identity instanceof Response) return identity;
    const body = await readJsonObject(c.req.raw);
    const runIds = parseRunIds(body);
    const reason = body?.reason === undefined ? 'cancelled_by_operator' : body.reason;
    if (!runIds || typeof reason !== 'string' || reason.length < 1 || reason.length > 500 || scanRawSecrets(reason).length > 0) {
      return c.json({ ok: false, error: 'invalid_bulk_request', limit: BULK_RUN_LIMIT }, 400);
    }
    const results: RunOutcome[] = [];
    for (const runId of runIds) results.push(await cancelRun(identity, runId, reason));
    const summary = summarize('cancel', results);
    await auditBulk(ctx, identity, summary);
    return c.json({ ok: true, ...summary });
  });

  app.post('/v1/flows/:slug/backfill', async (c) => {
    const identity = await authorGate(ctx, c);
    if (identity instanceof Response) return identity;
    const slug = c.req.param('slug');
    const body = await readJsonObject(c.req.raw);
    const prefix = body?.idempotencyPrefix === undefined ? 'backfill' : body.idempotencyPrefix;
    if (!SLUG_RE.test(slug) || !body || !Array.isArray(body.items) || body.items.length < 1 || body.items.length > BACKFILL_ITEM_LIMIT
      || typeof prefix !== 'string' || !IDEMPOTENCY_PREFIX_RE.test(prefix) || (body.dryRun !== undefined && typeof body.dryRun !== 'boolean')) {
      return c.json({ ok: false, error: 'invalid_backfill_request', limit: BACKFILL_ITEM_LIMIT }, 400);
    }
    if (scanRawSecrets(body.items).length > 0) return c.json({ ok: false, error: 'raw_secrets_forbidden' }, 422);
    const dryRun = body.dryRun === true;
    const preview = dryRun ? { workflowIds: new Set<string>(), reentryUntilSec: new Map<string, number | null>() } : undefined;
    const exists = await withOrgTx(ctx.pool, identity.orgId, async client => (await client.query(
      "SELECT 1 FROM fl_flows WHERE slug=$1 AND status='active' AND active_version_id IS NOT NULL",
      [slug],
    )).rows.length > 0, { readOnly: true });
    if (!exists) return c.json({ ok: false, error: 'flow_not_active' }, 404);
    const results: Array<{ index: number; status: string; workflowId?: string; runId?: string; error?: string }> = [];
    let quotaExceeded = false;
    for (const [index, item] of body.items.entries()) {
      if (!isObject(item)) {
        results.push({ index, status: 'invalid', error: 'item_must_be_object' });
        continue;
      }
      if (quotaExceeded) {
        results.push({ index, status: 'quota_exceeded' });
        continue;
      }
      const itemKey = sha256Hex(canonicalizeJson(item)).slice(0, 32);
      const triggerEventId = `backfill:${prefix}:${itemKey}`;
      const outcome = await ctx.startFlowRun({
        orgId: identity.orgId,
        flowSlug: slug,
        workflowId: `${identity.orgId}:${slug}:${triggerEventId}`,
        triggerEventId,
        event: item,
        preview,
      });
      if (preview && outcome.kind === 'would_start') {
        preview.workflowIds.add(outcome.workflowId);
        if (outcome.reservation) preview.reentryUntilSec.set(outcome.reservation.key, outcome.reservation.expiresAtSec);
      }
      if (outcome.kind === 'quota_exceeded') quotaExceeded = true;
      results.push({
        index,
        status: outcome.kind,
        ...('workflowId' in outcome ? { workflowId: outcome.workflowId } : {}),
        ...(outcome.kind === 'started' ? { runId: outcome.runId } : {}),
        ...(outcome.kind === 'start_failed' ? { error: 'workflow_start_failed' } : {}),
      });
    }
    const count = (status: string) => results.filter(result => result.status === status).length;
    const summary = {
      flowSlug: slug,
      dryRun,
      idempotencyPrefix: prefix,
      requested: results.length,
      started: count('started'),
      wouldStart: count('would_start'),
      duplicates: count('duplicate'),
      skipped: count('reentry_blocked') + count('filtered'),
      failed: count('invalid') + count('start_failed') + count('start_uncertain') + count('quota_exceeded') + count('inactive'),
    };
    if (!dryRun) {
      await withOrgTx(ctx.pool, identity.orgId, client => recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'unknown',
        action: 'flow.backfill_started',
        resourceType: 'flow',
        resourceId: slug,
        summary: `Backfilled ${summary.started} of ${summary.requested} item(s) into ${slug}`,
        metadata: { ...summary },
      }));
    }
    return c.json({ ok: true, ...summary, results }, quotaExceeded ? 429 : 200);
  });
}
