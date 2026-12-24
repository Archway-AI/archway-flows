import { withOrgTx } from '@archwayai/flows-db';
import { scanRawSecrets, type AgentOpsSummary } from '@archwayai/flows-config';
import type { AuthIdentity } from './auth.js';
import { AGENT_CALLBACK_OUTBOX_NAMESPACE, AGENT_CALLBACKS_NAMESPACE } from './agent-callbacks.js';
import { canAuthor, recordAuditEvent } from './governance.js';
import { RUN_ID_RE, readJsonObject, type Wave4Context } from './wave4-context.js';

const DEFAULT_WINDOW_DAYS = 7;
const MAX_WINDOW_DAYS = 30;
const LIST_LIMIT = 50;
const DECISION_SCOPE = 'agent_ops_decision';
const DECISION_TTL_SEC = 86_400;
const OUTBOX_STALE_SEC = 300;
const NODE_ID_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export function canDecideApprovals(identity: AuthIdentity): boolean {
  return canAuthor(identity) || (identity.orgRole === 'approver' && identity.scopes?.includes('flows:write') === true);
}

function parseWindow(raw: string | undefined): number | null {
  if (raw === undefined) return DEFAULT_WINDOW_DAYS;
  if (!/^\d{1,4}$/.test(raw)) return null;
  return Math.min(MAX_WINDOW_DAYS, Math.max(1, Number(raw)));
}

export function registerWave4AgentOpsRoutes(ctx: Wave4Context): void {
  const { app } = ctx;

  app.get('/v1/agent-ops/summary', async (c) => {
    const identity = c.get('identity');
    const windowDays = parseWindow(c.req.query('windowDays'));
    if (windowDays === null) return c.json({ ok: false, error: 'invalid_window' }, 400);
    const limited = ctx.rateLimit('read', identity.orgId);
    if (limited) return limited;
    const nowSec = ctx.nowSec();
    const sinceSec = nowSec - windowDays * 86_400;
    const data = await withOrgTx(ctx.pool, identity.orgId, async (client) => {
      const runs = await client.query<{ runs: number; succeeded: number; failed: number }>(
        `SELECT count(*)::int AS runs,
                count(*) FILTER (WHERE status='succeeded')::int AS succeeded,
                count(*) FILTER (WHERE status IN ('failed','timed_out','start_failed'))::int AS failed
         FROM fl_runs
         WHERE trigger_event_id LIKE 'agent:%' AND started_at > to_timestamp($1::double precision)`,
        [sinceSec],
      );
      const usage = await client.query<{ total_tokens: string | null; total_cost: number | null; avg_turns: number | null }>(
        `SELECT sum((s.output_json->>'totalTokens')::numeric) FILTER (WHERE jsonb_typeof(s.output_json->'totalTokens')='number') AS total_tokens,
                sum((s.output_json->>'costUsd')::float8) FILTER (WHERE jsonb_typeof(s.output_json->'costUsd')='number') AS total_cost,
                avg((s.output_json->>'turnsUsed')::float8) FILTER (WHERE jsonb_typeof(s.output_json->'turnsUsed')='number') AS avg_turns
         FROM fl_run_steps s
         JOIN fl_runs r ON r.org_id=s.org_id AND r.id=s.run_record_id
         WHERE r.started_at > to_timestamp($1::double precision) AND jsonb_typeof(s.output_json)='object'`,
        [sinceSec],
      );
      const handoffs = await client.query<{ resource_id: string; metadata_json: Record<string, unknown>; created_at: Date; total: number }>(
        `SELECT resource_id, metadata_json, created_at, count(*) OVER ()::int AS total
         FROM fl_audit_log
         WHERE action='agent_handoff.dispatched' AND created_at > to_timestamp($1::double precision)
         ORDER BY created_at DESC, id DESC LIMIT $2`,
        [sinceSec, LIST_LIMIT],
      );
      const agents = await client.query<{ agent_id: string; handoffs: number; last_seen: Date }>(
        `SELECT metadata_json->>'sender_agent' AS agent_id, count(*)::int AS handoffs, max(created_at) AS last_seen
         FROM fl_audit_log
         WHERE action='agent_handoff.dispatched' AND created_at > to_timestamp($1::double precision) AND metadata_json->>'sender_agent' IS NOT NULL
         GROUP BY 1 ORDER BY last_seen DESC LIMIT $2`,
        [sinceSec, LIST_LIMIT],
      );
      const outbox = await client.query<{ pending: number; retrying: number; max_attempts: number | null; oldest_sec: number | null }>(
        `SELECT count(*)::int AS pending,
                count(*) FILTER (WHERE COALESCE((value_json->>'attempts')::int, 0) > 0)::int AS retrying,
                max(COALESCE((value_json->>'attempts')::int, 0)) AS max_attempts,
                min((value_json->>'created_at_sec')::float8) AS oldest_sec
         FROM fl_state_kv WHERE namespace=$1`,
        [AGENT_CALLBACK_OUTBOX_NAMESPACE],
      );
      const callbacks = await client.query<{ registered: number }>(
        'SELECT count(*)::int AS registered FROM fl_state_kv WHERE namespace=$1',
        [AGENT_CALLBACKS_NAMESPACE],
      );
      const approvals = await client.query<{ id: string; flow_slug: string; workflow_id: string; started_at: Date; node_id: string | null; has_action: boolean; total: number }>(
        `SELECT r.id, f.slug AS flow_slug, r.workflow_id, r.started_at, step.node_id, (step.ledger_action_id IS NOT NULL) AS has_action,
                count(*) OVER ()::int AS total
         FROM fl_runs r
         JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id
         LEFT JOIN LATERAL (
           SELECT s.node_id, s.ledger_action_id FROM fl_run_steps s
           WHERE s.org_id=r.org_id AND s.run_record_id=r.id AND s.status='waiting_approval'
           ORDER BY s.started_at DESC NULLS LAST, s.id DESC LIMIT 1
         ) step ON TRUE
         WHERE r.status='waiting_approval'
         ORDER BY r.started_at, r.id LIMIT $1`,
        [LIST_LIMIT],
      );
      return { runs: runs.rows[0], usage: usage.rows[0], handoffs: handoffs.rows, agents: agents.rows, outbox: outbox.rows[0], callbacks: callbacks.rows[0], approvals: approvals.rows };
    }, { readOnly: true });
    const pending = data.outbox?.pending ?? 0;
    const oldestAgeSec = data.outbox?.oldest_sec == null ? 0 : Math.max(0, Math.round(nowSec - data.outbox.oldest_sec));
    const retrying = data.outbox?.retrying ?? 0;
    const summary: AgentOpsSummary = {
      windowDays,
      runs: data.runs?.runs ?? 0,
      succeeded: data.runs?.succeeded ?? 0,
      failed: data.runs?.failed ?? 0,
      pendingApprovals: data.approvals[0]?.total ?? 0,
      totalTokens: Number(data.usage?.total_tokens ?? 0),
      totalCostUsd: Math.round((data.usage?.total_cost ?? 0) * 10_000) / 10_000,
      avgTurns: Math.round((data.usage?.avg_turns ?? 0) * 100) / 100,
    };
    return c.json({
      ok: true,
      ...summary,
      handoffs: {
        total: data.handoffs[0]?.total ?? 0,
        recent: data.handoffs.map(row => ({
          runId: row.resource_id,
          handoffId: row.metadata_json.handoff_id ?? null,
          senderAgent: row.metadata_json.sender_agent ?? null,
          targetFlowSlug: row.metadata_json.target_flow_slug ?? null,
          replyChannelKind: row.metadata_json.reply_channel_kind ?? null,
          createdAt: new Date(row.created_at).toISOString(),
        })),
      },
      activeAgents: data.agents.map(row => ({ agentId: row.agent_id, handoffs: row.handoffs, lastSeenAt: new Date(row.last_seen).toISOString() })),
      callbackOutbox: {
        registeredCallbacks: data.callbacks?.registered ?? 0,
        pending,
        retrying,
        maxAttempts: data.outbox?.max_attempts ?? 0,
        oldestAgeSec,
        health: pending === 0 ? 'idle' : retrying > 0 || oldestAgeSec > OUTBOX_STALE_SEC ? 'degraded' : 'healthy',
      },
      waitingApprovals: data.approvals.map(row => ({
        runId: row.id,
        flowSlug: row.flow_slug,
        workflowId: row.workflow_id,
        nodeId: row.node_id,
        decidable: row.has_action === true,
        startedAt: new Date(row.started_at).toISOString(),
      })),
    });
  });

  app.post('/v1/agent-ops/approvals/:runId/decide', async (c) => {
    const identity = c.get('identity');
    if (!canDecideApprovals(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const limited = ctx.rateLimit('trigger', identity.orgId);
    if (limited) return limited;
    const runId = c.req.param('runId');
    const body = await readJsonObject(c.req.raw);
    const reason = body?.reason;
    if (!RUN_ID_RE.test(runId) || !body || (body.decision !== 'approved' && body.decision !== 'rejected')
      || (reason !== undefined && (typeof reason !== 'string' || reason.length > 1000 || scanRawSecrets(reason).length > 0))
      || (body.nodeId !== undefined && (typeof body.nodeId !== 'string' || !NODE_ID_RE.test(body.nodeId)))) {
      return c.json({ ok: false, error: 'invalid_decision' }, 400);
    }
    const decision = body.decision;
    const nodeId = typeof body.nodeId === 'string' ? body.nodeId : null;
    const signalDecision = ctx.workflowStarter.signalDecision?.bind(ctx.workflowStarter);
    if (!signalDecision) return c.json({ ok: false, error: 'decision_signal_unavailable' }, 503);
    const nowSec = ctx.nowSec();
    const claim = await withOrgTx(ctx.pool, identity.orgId, async (client) => {
      const run = (await client.query<{ id: string; status: string; workflow_id: string }>('SELECT id, status, workflow_id FROM fl_runs WHERE id=$1', [runId])).rows[0];
      if (!run) return { kind: 'not_found' as const };
      if (run.status !== 'waiting_approval') return { kind: 'not_waiting_approval' as const };
      const step = (await client.query<{ node_id: string; ledger_action_id: string | null }>(
        `SELECT node_id, ledger_action_id FROM fl_run_steps
         WHERE run_record_id=$1 AND status='waiting_approval' AND ($2::text IS NULL OR node_id=$2)
         ORDER BY started_at DESC NULLS LAST, id DESC LIMIT 1`,
        [run.id, nodeId],
      )).rows[0];
      if (!step) return { kind: 'not_waiting_approval' as const };
      if (!step.ledger_action_id) return { kind: 'approval_action_unavailable' as const };
      const reserved = await client.query(
        `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
         VALUES ($1,$2,$3,$4,to_timestamp($5::double precision),to_timestamp($5::double precision + $6::double precision))
         ON CONFLICT (org_id,scope,dedupe_key) DO UPDATE
           SET metadata_json=EXCLUDED.metadata_json,created_at=EXCLUDED.created_at,expires_at=EXCLUDED.expires_at
           WHERE fl_dedupe_keys.expires_at IS NOT NULL AND fl_dedupe_keys.expires_at <= to_timestamp($5::double precision)
         RETURNING dedupe_key`,
        [identity.orgId, DECISION_SCOPE, `${run.id}:${step.ledger_action_id}`, JSON.stringify({ decision, actor_id: identity.actorId }), nowSec, DECISION_TTL_SEC],
      );
      if (reserved.rows.length === 0) return { kind: 'already_decided' as const };
      return { kind: 'claimed' as const, runRecordId: run.id, workflowId: run.workflow_id, nodeId: step.node_id, actionId: step.ledger_action_id };
    });
    if (claim.kind === 'not_found') return c.json({ ok: false, error: 'not_found' }, 404);
    if (claim.kind !== 'claimed') return c.json({ ok: false, error: claim.kind }, 409);
    try {
      await signalDecision({
        workflowId: claim.workflowId,
        orgId: identity.orgId,
        actionId: claim.actionId,
        decision: decision === 'approved' ? 'approved' : 'declined',
        decidedAt: new Date(nowSec * 1000).toISOString(),
        ...(typeof reason === 'string' && reason.length > 0 ? { reason } : {}),
      });
    } catch {
      await withOrgTx(ctx.pool, identity.orgId, client => client.query(
        'DELETE FROM fl_dedupe_keys WHERE scope=$1 AND dedupe_key=$2',
        [DECISION_SCOPE, `${claim.runRecordId}:${claim.actionId}`],
      )).catch(() => undefined);
      return c.json({ ok: false, error: 'decision_signal_failed' }, 503);
    }
    await withOrgTx(ctx.pool, identity.orgId, client => recordAuditEvent(client, {
      orgId: identity.orgId,
      actorId: identity.actorId,
      actorRole: identity.orgRole ?? 'unknown',
      action: 'approval.decided',
      resourceType: 'run',
      resourceId: claim.runRecordId,
      summary: `${decision === 'approved' ? 'Approved' : 'Rejected'} approval at ${claim.nodeId}`,
      metadata: { decision, node_id: claim.nodeId, action_id: claim.actionId, has_reason: typeof reason === 'string' && reason.length > 0, via: 'agent_ops' },
    }));
    ctx.notifyRunUpdate(identity.orgId, claim.runRecordId);
    return c.json({ ok: true, runId: claim.runRecordId, nodeId: claim.nodeId, actionId: claim.actionId, decision, signalled: true });
  });
}
