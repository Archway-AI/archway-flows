import { randomUUID } from 'node:crypto';
import { evaluateFilter } from '@archwayai/flows-config';
import { claimReentry, releaseReentry } from './wave4-analytics.js';
import { isObject, type JsonObject, type RunStartPrimitives, type StartFlowRunInput, type StartFlowRunOutcome } from './wave4-context.js';

interface ClaimedRun {
  readonly kind: 'claimed';
  readonly runRecordId: string;
  readonly flowId: string;
  readonly versionId: string;
  readonly definition: JsonObject;
  readonly subflows: Record<string, JsonObject>;
  readonly publishedAt: unknown;
  readonly strictMarker: boolean;
  readonly personKey: string | undefined;
}

export function createFlowRunStarter(p: RunStartPrimitives): (input: StartFlowRunInput) => Promise<StartFlowRunOutcome> {
  return async (input) => {
    const nowSec = p.nowSec();
    const freshRunRecordId = randomUUID();
    const attemptRunId = `pending:${freshRunRecordId}`;
    let claim: ClaimedRun | Exclude<StartFlowRunOutcome, { kind: 'started' | 'start_failed' | 'start_uncertain' | 'quota_exceeded' }>;
    try {
      claim = await p.withOrgCommitTx(input.orgId, async (client) => {
        const flow = (await client.query<{ id: string; version_id: string; definition_json: JsonObject; published_at: unknown }>(
          `SELECT f.id, v.id AS version_id, v.definition_json, v.published_at
           FROM fl_flows f
           JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id
           WHERE f.slug=$1 AND f.status='active' FOR SHARE OF f`,
          [input.flowSlug],
        )).rows[0];
        const trigger = flow && isObject(flow.definition_json.trigger) ? flow.definition_json.trigger : null;
        if (!flow || !trigger || (input.expectedTriggerKind !== undefined && trigger.type !== input.expectedTriggerKind)) return { kind: 'inactive' as const };
        const subscription = await client.query<{ filter_ast: unknown }>(
          `SELECT filter_ast FROM fl_trigger_subscriptions
           WHERE flow_id=$1 AND flow_version_id=$2 AND enabled=TRUE AND schedule_id IS NULL ORDER BY created_at,id LIMIT 1`,
          [flow.id, flow.version_id],
        );
        const filter = subscription.rows[0]?.filter_ast ?? null;
        if (filter !== null && !evaluateFilter(filter, input.event)) return { kind: 'filtered' as const };
        if (input.preview?.workflowIds.has(input.workflowId)) return { kind: 'duplicate' as const, workflowId: input.workflowId };
        const existing = await client.query<{ status: string }>('SELECT status FROM fl_runs WHERE workflow_id=$1', [input.workflowId]);
        if (existing.rows[0] && existing.rows[0].status !== 'start_failed') return { kind: 'duplicate' as const, workflowId: input.workflowId };
        const personKey = p.personKey(input.event);
        const reentry = await claimReentry(client, {
          orgId: input.orgId,
          flowId: flow.id,
          definition: flow.definition_json,
          event: input.event,
          personKey,
          workflowId: input.workflowId,
          nowSec,
          dryRun: input.preview,
        });
        if (!reentry.allowed) return { kind: 'reentry_blocked' as const, entityKey: reentry.entityKey };
        if (input.preview) return { kind: 'would_start' as const, workflowId: input.workflowId, reservation: reentry.reservation };
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,started_at,lease_expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,to_timestamp($11::double precision),to_timestamp($11::double precision + 60))
           ON CONFLICT (org_id,workflow_id) DO UPDATE
             SET run_id=EXCLUDED.run_id, status='pending', flow_version_id=EXCLUDED.flow_version_id,
                 trigger_payload_json=EXCLUDED.trigger_payload_json, person_key=EXCLUDED.person_key,
                 cancel_on_withdrawal=EXCLUDED.cancel_on_withdrawal, started_at=EXCLUDED.started_at,
                 lease_expires_at=EXCLUDED.lease_expires_at, finished_at=NULL, error_summary=NULL
             WHERE fl_runs.status='start_failed' AND fl_runs.flow_id=EXCLUDED.flow_id AND fl_runs.trigger_event_id=EXCLUDED.trigger_event_id
           RETURNING id`,
          [
            freshRunRecordId, input.orgId, flow.id, flow.version_id, input.workflowId, attemptRunId, input.triggerEventId,
            JSON.stringify(input.event), personKey ?? null, p.cancelOnWithdrawal(flow.definition_json), nowSec,
          ],
        );
        const runRecordId = inserted.rows[0]?.id;
        if (!runRecordId) return { kind: 'duplicate' as const, workflowId: input.workflowId };
        await p.consumeQuota(client, input.orgId, nowSec, runRecordId);
        return {
          kind: 'claimed' as const,
          runRecordId,
          flowId: flow.id,
          versionId: flow.version_id,
          definition: flow.definition_json,
          subflows: await p.resolveSubflowSnapshots(client, flow.definition_json),
          publishedAt: flow.published_at,
          strictMarker: await p.hasStrictHttpV1Marker(client, flow.version_id),
          personKey,
        };
      });
    } catch (error) {
      if (p.isQuotaExceeded(error)) return { kind: 'quota_exceeded', error };
      throw error;
    }
    if (claim.kind !== 'claimed') return claim;
    const claimed = claim;
    try {
      const run = await p.workflowStarter.startWorkflow({
        workflowId: input.workflowId,
        orgId: input.orgId,
        runRecordId: claimed.runRecordId,
        flowId: claimed.flowId,
        flowSlug: input.flowSlug,
        flowVersionId: claimed.versionId,
        definition: claimed.definition,
        ...(Object.keys(claimed.subflows).length > 0 ? { subflows: claimed.subflows } : {}),
        triggerEventId: input.triggerEventId,
        event: input.event,
        ...(claimed.personKey ? { personKey: claimed.personKey } : {}),
        cancelOnWithdrawal: p.cancelOnWithdrawal(claimed.definition),
        strictHttpV1: p.resolveStrictHttpV1(claimed.definition, claimed.subflows, claimed.publishedAt, claimed.strictMarker),
      });
      if (run.workflowId !== input.workflowId || typeof run.runId !== 'string' || run.runId.trim().length === 0) throw new Error('Invalid workflow starter result');
      await p.withOrgCommitTx(input.orgId, client => p.markRunStarted(client, claimed.runRecordId, run.runId, attemptRunId))
        .catch(() => p.withOrgCommitTx(input.orgId, client => p.markRunConfirmedStartedUnrecorded(client, claimed.runRecordId, attemptRunId)).catch(() => undefined));
      return run.alreadyExists
        ? { kind: 'duplicate', workflowId: input.workflowId }
        : { kind: 'started', runRecordId: claimed.runRecordId, workflowId: input.workflowId, runId: run.runId };
    } catch (error) {
      if (p.isWorkflowAlreadyExists(error) || p.isConfirmedStarted(error)) {
        await p.withOrgCommitTx(input.orgId, client => p.markRunConfirmedStartedUnrecorded(client, claimed.runRecordId, attemptRunId)).catch(() => undefined);
        return p.isWorkflowAlreadyExists(error)
          ? { kind: 'duplicate', workflowId: input.workflowId }
          : { kind: 'start_uncertain', workflowId: input.workflowId, runRecordId: claimed.runRecordId };
      }
      const summary = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      if (p.isConfirmedNotStarted(error)) {
        await p.withOrgCommitTx(input.orgId, async (client) => {
          const transitioned = await p.markRunStartFailedAndRefund(client, input.orgId, claimed.runRecordId, attemptRunId, summary, p.nowSec());
          if (!transitioned) await p.markRunUncertainStart(client, claimed.runRecordId, attemptRunId);
          else await releaseReentry(client, claimed.flowId, input.workflowId);
        });
        return { kind: 'start_failed', error: summary };
      }
      await p.withOrgCommitTx(input.orgId, client => p.markRunUncertainStart(client, claimed.runRecordId, attemptRunId));
      return { kind: 'start_uncertain', workflowId: input.workflowId, runRecordId: claimed.runRecordId };
    }
  };
}
