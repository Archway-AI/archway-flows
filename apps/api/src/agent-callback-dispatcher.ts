import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { scanRawSecrets, sha256Hex } from '@archwayai/flows-config';
import { withOrgTx } from '@archwayai/flows-db';
import { recordAuditEvent } from './governance.js';
import {
  AGENT_CALLBACK_APPROVAL_TS_NAMESPACE,
  AGENT_CALLBACK_CURSOR_NAMESPACE,
  AGENT_CALLBACK_OUTBOX_NAMESPACE,
  AGENT_CALLBACK_PENDING_TX_NAMESPACE,
  AGENT_CALLBACKS_NAMESPACE,
  CALLBACK_LEASE_SECONDS,
  MAX_CALLBACK_ATTEMPTS,
  MAX_CALLBACKS_PER_ORG,
  MAX_IN_FLIGHT_CALLBACKS,
  MAX_IN_FLIGHT_CALLBACKS_PER_ORG,
  SYSTEM_CALLBACK_REGISTRY_NAMESPACE,
  SYSTEM_CALLBACK_REGISTRY_ORG_ID,
  buildSignedCallbackDeliveryFromSnapshot,
  callbackPayloadSha256,
  callbackEventForStatus,
  computeCallbackRetryDelayMs,
  extractCallbackRunSnapshot,
  isRetryableCallbackError,
  isValidCallbackEvent,
  parseAndValidateCallbackUrl,
  sendSignedCallbackHttps,
  type AgentCallbackDelivery,
  type AgentCallbackEvent,
  type AgentCallbackOutboxItem,
  type CallbackDnsLookup,
  type CallbackKeyring,
  type CallbackRunSnapshot,
  type CallbackSender,
  type StoredAgentCallback,
} from './agent-callbacks.js';

export const AGENT_CALLBACK_DEDUPE_SCOPE = '_agent_cb_sent';
const CALLBACK_DECRYPT_RETRY_SEC = 30;
const SWEEP_MAX_CONCURRENT_ORGS = 2;

type ObjectValue = Record<string, unknown>;

function isPlainObject(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toOptionalString(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === 'string') return value;
  return undefined;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function parseStoredAgentCallback(raw: unknown): StoredAgentCallback | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.id !== 'string' ||
    typeof raw.url !== 'string' ||
    !Array.isArray(raw.events) ||
    typeof raw.created_at !== 'string' ||
    typeof raw.created_by !== 'string' ||
    typeof raw.secret_iv !== 'string' ||
    typeof raw.secret_tag !== 'string' ||
    typeof raw.secret_ct !== 'string'
  ) {
    return null;
  }
  const events: AgentCallbackEvent[] = [];
  for (const item of raw.events) {
    if (!isValidCallbackEvent(item)) return null;
    events.push(item);
  }
  const flowSlug = raw.flow_slug === null || raw.flow_slug === undefined ? null : typeof raw.flow_slug === 'string' ? raw.flow_slug : undefined;
  if (flowSlug === undefined) return null;
  const version = typeof raw.version === 'string' && raw.version.length > 0 ? raw.version : 'v0';
  const parsedCreatedAtMs = Date.parse(raw.created_at);
  const createdAtMs =
    typeof raw.created_at_ms === 'number' && Number.isFinite(raw.created_at_ms)
      ? raw.created_at_ms
      : Number.isFinite(parsedCreatedAtMs)
        ? parsedCreatedAtMs
        : 0;
  const secretKid = typeof raw.secret_kid === 'string' && raw.secret_kid.length > 0 ? raw.secret_kid : undefined;
  return {
    id: raw.id,
    version,
    url: raw.url,
    events,
    flow_slug: flowSlug,
    created_at: raw.created_at,
    created_at_ms: createdAtMs,
    created_by: raw.created_by,
    ...(secretKid ? { secret_kid: secretKid } : {}),
    secret_iv: raw.secret_iv,
    secret_tag: raw.secret_tag,
    secret_ct: raw.secret_ct,
  };
}

function parseCallbackSnapshot(raw: unknown): CallbackRunSnapshot | null {
  if (!isPlainObject(raw)) return null;
  const run_record_id = toOptionalString(raw.run_record_id);
  const run_id = toOptionalString(raw.run_id);
  const workflow_id = toOptionalString(raw.workflow_id);
  const flow_slug = toOptionalString(raw.flow_slug);
  const status = toOptionalString(raw.status);
  const step_id = raw.step_id === undefined ? undefined : toOptionalString(raw.step_id);
  const error_summary = toOptionalString(raw.error_summary);
  const started_at = toOptionalString(raw.started_at);
  const finished_at = toOptionalString(raw.finished_at);
  if (
    run_record_id === undefined ||
    run_id === undefined ||
    workflow_id === undefined ||
    flow_slug === undefined ||
    status === undefined ||
    (raw.step_id !== undefined && step_id === undefined) ||
    error_summary === undefined ||
    started_at === undefined ||
    finished_at === undefined
  ) {
    return null;
  }
  return {
    run_record_id,
    run_id,
    workflow_id,
    flow_slug,
    status,
    ...(step_id !== undefined ? { step_id } : {}),
    error_summary,
    started_at,
    finished_at,
  };
}

function parseOutboxItem(raw: unknown): AgentCallbackOutboxItem | null {
  if (!isPlainObject(raw)) return null;
  const snapshot = parseCallbackSnapshot(raw.payload_snapshot);
  if (
    !snapshot ||
    typeof raw.callback_id !== 'string' ||
    typeof raw.callback_version !== 'string' ||
    typeof raw.run_record_id !== 'string' ||
    !isValidCallbackEvent(raw.event) ||
    typeof raw.dedupe_key !== 'string' ||
    typeof raw.delivery_id !== 'string' ||
    typeof raw.attempts !== 'number' ||
    !Number.isFinite(raw.attempts) ||
    typeof raw.next_attempt_at !== 'number' ||
    !Number.isFinite(raw.next_attempt_at) ||
    typeof raw.lease_until !== 'number' ||
    !Number.isFinite(raw.lease_until) ||
    (raw.lease_owner !== null && typeof raw.lease_owner !== 'string') ||
    typeof raw.created_at_sec !== 'number' ||
    !Number.isFinite(raw.created_at_sec)
  ) {
    return null;
  }
  return {
    callback_id: raw.callback_id,
    callback_version: raw.callback_version,
    run_record_id: raw.run_record_id,
    event: raw.event,
    dedupe_key: raw.dedupe_key,
    delivery_id: raw.delivery_id,
    payload_snapshot: snapshot,
    attempts: raw.attempts,
    next_attempt_at: raw.next_attempt_at,
    lease_until: raw.lease_until,
    lease_owner: raw.lease_owner,
    created_at_sec: raw.created_at_sec,
  };
}

export async function withSystemRegistryScopeInTx<T>(
  client: PoolClient,
  tenantOrgId: string,
  fn: () => Promise<T>,
): Promise<T> {
  let fnThrew = false;
  await client.query("SELECT set_config('app.org_id', $1, true)", [SYSTEM_CALLBACK_REGISTRY_ORG_ID]);
  try {
    return await fn();
  } catch (error) {
    fnThrew = true;
    throw error;
  } finally {
    if (fnThrew) {
      await client.query("SELECT set_config('app.org_id', $1, true)", [tenantOrgId]).catch(() => {});
    } else {
      await client.query("SELECT set_config('app.org_id', $1, true)", [tenantOrgId]);
    }
  }
}

export async function acquireCallbackRegistryLockInTx(client: PoolClient, orgId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('agent-cb-reg:' || $1, 0))", [orgId]);
}

export async function upsertOrgInCallbackRegistryInTx(
  client: PoolClient,
  tenantOrgId: string,
  updatedAtMs: number,
): Promise<void> {
  await withSystemRegistryScopeInTx(client, tenantOrgId, () =>
    client.query(
      `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
       VALUES ($1,$2,$3,$4,NULL)
       ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=now()`,
      [
        SYSTEM_CALLBACK_REGISTRY_ORG_ID,
        SYSTEM_CALLBACK_REGISTRY_NAMESPACE,
        tenantOrgId,
        JSON.stringify({ org_id: tenantOrgId, updated_at_ms: updatedAtMs }),
      ],
    ),
  );
}

export async function reconcileExpiredSyncValidationRowInTx(
  client: PoolClient,
  orgId: string,
  runRecordId: string,
  syncValidationNamespace: string,
  nowSec: number,
  markValidationIncomplete: (client: PoolClient, orgId: string, runRecordId: string, expiredLeaseUntilSec?: number | null) => Promise<unknown>,
): Promise<'not_found' | 'still_pending' | 'reconciled' | 'not_succeeded'> {
  const locked = await client.query<{ status: string }>(
    'SELECT status FROM fl_runs WHERE id=$1 FOR UPDATE SKIP LOCKED',
    [runRecordId],
  );
  if (!locked.rows[0]) return 'not_found';
  if (locked.rows[0].status !== 'succeeded') return 'not_succeeded';
  const freshMarkerRes = await client.query<{ value_json: unknown }>(
    'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2',
    [syncValidationNamespace, runRecordId],
  );
  const freshMarker = freshMarkerRes.rows[0]?.value_json;
  if (!isPlainObject(freshMarker)) return 'not_succeeded';
  const freshLeaseUntil =
    typeof freshMarker.lease_until === 'number' && Number.isFinite(freshMarker.lease_until)
      ? freshMarker.lease_until
      : 0;
  if (freshMarker.rejected !== true && nowSec < freshLeaseUntil) return 'still_pending';
  const errSummary = freshMarker.rejected === true ? 'output_rejected' : 'output_validation_incomplete';
  await client.query(
    "UPDATE fl_runs SET status='failed',error_summary=$2,finished_at=COALESCE(finished_at,to_timestamp($3::double precision),started_at,now()) WHERE id=$1 AND status='succeeded'",
    [runRecordId, errSummary, freshLeaseUntil > 0 ? freshLeaseUntil : null],
  );
  if (freshMarker.rejected !== true) {
    await markValidationIncomplete(client, orgId, runRecordId, freshLeaseUntil > 0 ? freshLeaseUntil : null);
  }
  return 'reconciled';
}

export interface AgentCallbackDispatcherOptions {
  readonly pool: Pool;
  readonly keyring: CallbackKeyring;
  readonly isTenantOrgId: (orgId: string) => boolean;
  readonly syncValidationNamespace: string;
  readonly markValidationIncomplete: (client: PoolClient, orgId: string, runRecordId: string, expiredLeaseUntilSec?: number | null) => Promise<unknown>;
  readonly nowSec?: () => number;
  readonly callbackSender?: CallbackSender;
  readonly callbackDnsLookup?: CallbackDnsLookup;
  readonly callbackRetryBaseMs: number;
  readonly callbackSweepIntervalMs: number;
  readonly allowedOrgIds?: ReadonlySet<string>;
  readonly shutdownSignal?: AbortSignal;
  readonly onCallbackError?: (error: unknown, context: string) => void;
}

export interface AgentCallbackDispatcher {
  readonly nowSec: () => number;
  readonly trackOrg: (orgId: string) => void;
  readonly isTrackedOrg: (orgId: string) => boolean;
  readonly safeEnqueueInTx: (client: PoolClient, orgId: string, runRecordIds: readonly string[], nowSec: number) => Promise<number>;
  readonly triggerDrain: (orgId: string) => void;
  readonly scheduleDispatch: (orgId: string, runRecordId: string) => void;
  readonly drainInFlight: (timeoutMs?: number) => Promise<boolean>;
}

export function createAgentCallbackDispatcher(opts: AgentCallbackDispatcherOptions): AgentCallbackDispatcher {
  let globalInFlight = 0;
  const orgInFlight = new Map<string, number>();
  const pendingOrgs = new Set<string>();
  const knownOrgs = new Set<string>();
  const orgRetryTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; fireAtMs: number }>();
  const activeOrgSweeps = new Set<string>();
  const undecryptableCallbacks = new Map<string, number>();
  const lastOutboxPurgeSec = new Map<string, number>();
  const activeTasks = new Set<Promise<void>>();
  let sweepRunning = false;

  const trackTask = (promise: Promise<void>): Promise<void> => {
    activeTasks.add(promise);
    void promise.finally(() => { activeTasks.delete(promise); });
    return promise;
  };
  const drainInFlight = async (timeoutMs = 13_000): Promise<boolean> => {
    const deadline = Date.now() + Math.max(50, timeoutMs);
    while (activeTasks.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await Promise.race([
        Promise.allSettled([...activeTasks]),
        new Promise<void>(resolve => {
          const timer = setTimeout(resolve, remaining);
          timer.unref?.();
        }),
      ]);
    }
    return activeTasks.size === 0;
  };

  const nowSec = (): number => (opts.nowSec ? opts.nowSec() : Date.now() / 1000);
  const undecryptableKey = (orgId: string, callbackId: string, callbackVersion: string): string =>
    `${orgId}\0${callbackId}:${callbackVersion}`;
  const activeUndecryptableForOrg = (orgId: string, atSec: number): string[] => {
    const prefix = `${orgId}\0`;
    const out: string[] = [];
    for (const [k, expiresAtSec] of undecryptableCallbacks) {
      if (expiresAtSec <= atSec) {
        undecryptableCallbacks.delete(k);
      } else if (k.startsWith(prefix)) {
        out.push(k.slice(prefix.length));
      }
    }
    return out;
  };
  const markUndecryptable = (orgId: string, callbackId: string, callbackVersion: string, atSec: number): void => {
    if (undecryptableCallbacks.size >= 4096) {
      for (const [k, expiresAtSec] of undecryptableCallbacks) {
        if (expiresAtSec <= atSec) undecryptableCallbacks.delete(k);
      }
      if (undecryptableCallbacks.size >= 4096) {
        const first = undecryptableCallbacks.keys().next().value;
        if (first !== undefined) undecryptableCallbacks.delete(first);
      }
    }
    undecryptableCallbacks.set(
      undecryptableKey(orgId, callbackId, callbackVersion),
      atSec + CALLBACK_DECRYPT_RETRY_SEC,
    );
  };
  const dedupeTtlInterval = (event: AgentCallbackEvent): string =>
    event === 'run.waiting_approval' ? '30 days' : '48 hours';

  type CallbackFailure = Pick<AgentCallbackOutboxItem, 'run_record_id' | 'delivery_id' | 'event' | 'attempts'>;
  const recordFailuresInTx = async (client: PoolClient, orgId: string, failures: readonly CallbackFailure[]) => {
    if (failures.length === 0) return;
    const metadata = failures.map(({ delivery_id, event, attempts }) => {
      const entry = { delivery_id, event, attempts };
      return JSON.stringify(scanRawSecrets(entry).length === 0 ? entry : {});
    });
    await client.query(
      `INSERT INTO fl_audit_log (id,org_id,actor_id,actor_role,action,resource_type,resource_id,summary,metadata_json)
       SELECT gen_random_uuid()::text,$1,'agent-callback-dispatcher','system','agent_callback.failed','run',
              item.run_id,'Agent callback delivery failed',item.metadata
         FROM UNNEST($2::text[],$3::jsonb[]) AS item(run_id,metadata)`,
      [orgId, failures.map(item => item.run_record_id), metadata],
    );
  };
  const purgeExpiredOutboxInTx = async (client: PoolClient, orgId: string, atSec: number): Promise<void> => {
    const expired = await client.query<{ key: string; value_json: unknown }>(
      `DELETE FROM fl_state_kv
       WHERE (org_id, namespace, key) IN (
         SELECT org_id, namespace, key
         FROM fl_state_kv
         WHERE namespace=$1
           AND expires_at IS NOT NULL
           AND expires_at <= clock_timestamp()
         LIMIT 500
       )
       RETURNING key, value_json`,
      [AGENT_CALLBACK_OUTBOX_NAMESPACE],
    );
    const dedupeKeys: string[] = [];
    const metadataJsons: string[] = [];
    const ttls: string[] = [];
    for (const row of expired.rows) {
      const parsed = parseOutboxItem(row.value_json);
      if (!parsed) continue;
      dedupeKeys.push(parsed.dedupe_key);
      metadataJsons.push(
        JSON.stringify({
          callback_id: parsed.callback_id,
          run_record_id: parsed.run_record_id,
          event: parsed.event,
          failed: true,
          expired: true,
          attempts: parsed.attempts,
          delivery_id: parsed.delivery_id,
        }),
      );
      ttls.push(dedupeTtlInterval(parsed.event));
    }
    if (dedupeKeys.length > 0) {
      const inserted = await client.query<{ metadata_json: CallbackFailure }>(
        `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
         SELECT $1,$2,u.dedupe_key,u.metadata_json,to_timestamp($3::double precision),clock_timestamp() + u.ttl::interval
         FROM UNNEST($4::text[],$5::jsonb[],$6::text[]) WITH ORDINALITY AS u(dedupe_key,metadata_json,ttl,ord)
         ORDER BY u.ord
         ON CONFLICT (org_id,scope,dedupe_key) DO NOTHING
         RETURNING metadata_json`,
        [orgId, AGENT_CALLBACK_DEDUPE_SCOPE, atSec, dedupeKeys, metadataJsons, ttls],
      );
      await recordFailuresInTx(client, orgId, inserted.rows.map(row => row.metadata_json));
    }
    lastOutboxPurgeSec.set(orgId, atSec);
  };
  const purgeExpiredDedupeInTx = async (client: PoolClient, orgId: string, atSec: number): Promise<void> => {
    await client.query(
      `DELETE FROM fl_dedupe_keys
       WHERE (org_id, scope, dedupe_key) IN (
         SELECT org_id, scope, dedupe_key
         FROM fl_dedupe_keys
         WHERE org_id=$1
           AND scope='_agent_cb_sent'
           AND expires_at IS NOT NULL
           AND expires_at <= LEAST(clock_timestamp(), to_timestamp($2::double precision))
         LIMIT 500
       )`,
      [orgId, atSec],
    );
    await client.query(
      `DELETE FROM fl_state_kv
       WHERE (org_id, namespace, key) IN (
         SELECT org_id, namespace, key
         FROM fl_state_kv
         WHERE org_id=$1
           AND namespace='_agent_cb_approval_ts'
           AND expires_at IS NOT NULL
           AND expires_at <= LEAST(clock_timestamp(), to_timestamp($2::double precision))
         LIMIT 500
       )`,
      [orgId, atSec],
    );
    await client.query(
      `DELETE FROM fl_state_kv
       WHERE (org_id, namespace, key) IN (
         SELECT org_id, namespace, key
         FROM fl_state_kv
         WHERE org_id=$1
           AND namespace=$2
           AND expires_at IS NOT NULL
           AND expires_at <= clock_timestamp()
         LIMIT 500
       )`,
      [orgId, AGENT_CALLBACK_PENDING_TX_NAMESPACE],
    );
  };
  const reportError = (error: unknown, context: string): void => {
    try {
      opts.onCallbackError?.(error, context);
    } catch {
    }
  };

  const isAllowedOrg = (orgId: string): boolean =>
    opts.isTenantOrgId(orgId) && (!opts.allowedOrgIds || opts.allowedOrgIds.has(orgId));

  const trackOrg = (orgId: string): void => {
    if (isAllowedOrg(orgId)) knownOrgs.add(orgId);
  };
  const isTrackedOrg = (orgId: string): boolean => knownOrgs.has(orgId);

  const scheduleOrgRetryTimer = (orgId: string, delayMs: number): void => {
    if (opts.shutdownSignal?.aborted) return;
    const safeDelay = Math.max(10, Math.min(60_000, Math.round(delayMs) + 5));
    const fireAtMs = Date.now() + safeDelay;
    const existing = orgRetryTimers.get(orgId);
    if (existing && existing.fireAtMs <= fireAtMs) return;
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      orgRetryTimers.delete(orgId);
      if (opts.shutdownSignal?.aborted) return;
      triggerDrain(orgId);
    }, safeDelay);
    timer.unref?.();
    orgRetryTimers.set(orgId, { timer, fireAtMs });
  };

  const lookupRunsForCallback = async (client: PoolClient, runRecordIds: readonly string[]) =>
    client.query<ObjectValue>(
      `SELECT r.id, r.org_id, r.run_id, r.workflow_id, r.status, r.error_summary, r.started_at, r.finished_at, f.slug AS flow_slug,
         (EXTRACT(EPOCH FROM r.finished_at) * 1000)::double precision AS finished_at_ms,
         (EXTRACT(EPOCH FROM r.started_at) * 1000)::double precision AS started_at_ms,
         (SELECT k.value_json FROM fl_state_kv k WHERE k.org_id=r.org_id AND k.namespace=$2 AND k.key=r.id) AS sync_validation_marker
       FROM fl_runs r
       JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id
       WHERE r.id = ANY($1::text[])`,
      [runRecordIds, opts.syncValidationNamespace],
    );

  const settleOutboxItemInTx = async (
    client: PoolClient,
    orgId: string,
    key: string,
    item: AgentCallbackOutboxItem,
    dedupeMeta: Record<string, unknown>,
    atSec: number,
    expectedLeaseOwner?: string,
  ): Promise<boolean> => {
    const removed = expectedLeaseOwner !== undefined
      ? await client.query<{ key: string }>(
          "DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND value_json->>'lease_owner'=$3 RETURNING key",
          [AGENT_CALLBACK_OUTBOX_NAMESPACE, key, expectedLeaseOwner],
        )
      : await client.query<{ key: string }>(
          'DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2 RETURNING key',
          [AGENT_CALLBACK_OUTBOX_NAMESPACE, key],
        );
    if (!removed.rows[0]) return false;
    const insertedDedupe = await client.query(
      `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
       VALUES ($1,$2,$3,$4,to_timestamp($5::double precision),clock_timestamp() + $6::interval)
       ON CONFLICT (org_id,scope,dedupe_key) DO NOTHING`,
      [orgId, AGENT_CALLBACK_DEDUPE_SCOPE, item.dedupe_key, JSON.stringify({ ...dedupeMeta, run_record_id: item.run_record_id, delivery_id: item.delivery_id }), atSec, dedupeTtlInterval(item.event)],
    );
    if (insertedDedupe.rowCount === 1 && dedupeMeta.failed === true) {
      await recordFailuresInTx(client, orgId, [item]);
    } else if (insertedDedupe.rowCount === 1 && typeof dedupeMeta.payload_sha256 === 'string') {
      await recordAuditEvent(client, {
        orgId,
        actorId: 'agent-callback-dispatcher',
        actorRole: 'system',
        action: 'agent_callback.delivered',
        resourceType: 'run',
        resourceId: item.run_record_id,
        summary: 'Agent callback delivered',
        metadata: {
          delivery_id: item.delivery_id,
          callback_id: item.callback_id,
          event: item.event,
          payload_sha256: dedupeMeta.payload_sha256,
          delivered_at: new Date(atSec * 1000).toISOString(),
        },
      });
    }
    return true;
  };

  const enqueueInTx = async (
    client: PoolClient,
    orgId: string,
    runRecordIds: readonly string[],
    atSec: number,
    applyHorizon = false,
  ): Promise<number> => {
    if (runRecordIds.length === 0) return 0;
    const cbRows = await client.query<{ value_json: unknown }>(
      'SELECT value_json FROM fl_state_kv WHERE namespace=$1 ORDER BY key LIMIT $2',
      [AGENT_CALLBACKS_NAMESPACE, MAX_CALLBACKS_PER_ORG],
    );
    const callbacks: StoredAgentCallback[] = [];
    for (const row of cbRows.rows) {
      const parsed = parseStoredAgentCallback(row.value_json);
      if (parsed) callbacks.push(parsed);
    }
    if (callbacks.length === 0) return 0;
    knownOrgs.add(orgId);
    const allUniqueRunIds = [...new Set(runRecordIds)];
    let totalEnqueued = 0;
    for (let chunkStart = 0; chunkStart < allUniqueRunIds.length; chunkStart += 200) {
      const uniqueRunIds = allUniqueRunIds.slice(chunkStart, chunkStart + 200);
      const initialRunRes = await lookupRunsForCallback(client, uniqueRunIds);
    const rowById = new Map<string, ObjectValue>();
    for (const row of initialRunRes.rows) {
      if (typeof row.id === 'string') rowById.set(row.id, row);
    }
    const reconciledIds: string[] = [];
    for (const runRecordId of uniqueRunIds) {
      const effectiveRow = rowById.get(runRecordId);
      if (!effectiveRow) continue;
      if (effectiveRow.status === 'succeeded' && isPlainObject(effectiveRow.sync_validation_marker)) {
        const marker = effectiveRow.sync_validation_marker;
        const leaseUntil = typeof marker.lease_until === 'number' && Number.isFinite(marker.lease_until) ? marker.lease_until : 0;
        if (marker.rejected !== true && atSec < leaseUntil) {
          rowById.delete(runRecordId);
          continue;
        }
        const reconciled = await reconcileExpiredSyncValidationRowInTx(
          client,
          orgId,
          runRecordId,
          opts.syncValidationNamespace,
          atSec,
          opts.markValidationIncomplete,
        );
        if (reconciled === 'not_found' || reconciled === 'still_pending') {
          rowById.delete(runRecordId);
          continue;
        }
        reconciledIds.push(runRecordId);
      }
    }
    if (reconciledIds.length > 0) {
      const refreshedRes = await lookupRunsForCallback(client, reconciledIds);
      const refreshedIds = new Set<string>();
      for (const row of refreshedRes.rows) {
        if (typeof row.id !== 'string') continue;
        refreshedIds.add(row.id);
        if (row.status === 'succeeded' && isPlainObject(row.sync_validation_marker)) {
          rowById.delete(row.id);
        } else {
          rowById.set(row.id, row);
        }
      }
      for (const id of reconciledIds) {
        if (!refreshedIds.has(id)) rowById.delete(id);
      }
    }
    const approvalCandidateIds: string[] = [];
    for (const runRecordId of uniqueRunIds) {
      const effectiveRow = rowById.get(runRecordId);
      if (!effectiveRow) continue;
      const effectiveStatus = typeof effectiveRow.status === 'string' ? effectiveRow.status : '';
      const event = callbackEventForStatus(effectiveStatus);
      if (event === 'run.waiting_approval' || effectiveStatus === 'pending' || effectiveStatus === 'running' || effectiveStatus === 'waiting' || effectiveStatus === 'queued') {
        approvalCandidateIds.push(runRecordId);
      }
    }
    const approvalStepsByRunId = new Map<string, Array<{ id: string; entered_at_ms: number | string | null; transition_id: string | null }>>();
    if (approvalCandidateIds.length > 0) {
      const stepRes = await client.query<{ run_record_id: string; id: string; entered_at_ms: number | string | null; transition_id: string | null }>(
        `SELECT s.run_record_id, s.id,
           COALESCE((CASE WHEN jsonb_typeof(at.value_json->'entered_at_ms') = 'number' THEN (at.value_json->'entered_at_ms')::double precision END), EXTRACT(EPOCH FROM s.started_at) * 1000)::double precision AS entered_at_ms,
           NULLIF(at.value_json->>'transition_id', '') AS transition_id
         FROM fl_run_steps s
         LEFT JOIN fl_state_kv at
           ON at.org_id=s.org_id AND at.namespace=$2 AND at.key=s.id
         WHERE s.run_record_id = ANY($1::text[]) AND s.status='waiting_approval'
         ORDER BY s.run_record_id ASC, s.started_at ASC, s.attempt ASC, s.id ASC`,
        [approvalCandidateIds, AGENT_CALLBACK_APPROVAL_TS_NAMESPACE],
      );
      for (const stepRow of stepRes.rows) {
        const list = approvalStepsByRunId.get(stepRow.run_record_id);
        if (list) list.push(stepRow);
        else approvalStepsByRunId.set(stepRow.run_record_id, [stepRow]);
      }
    }
    const runLevelApprovalIds = approvalCandidateIds.filter(id => {
      const row = rowById.get(id);
      return row?.status === 'waiting_approval' && !approvalStepsByRunId.has(id);
    });
    const runLevelApprovalMeta = new Map<string, { status: string; entered_at_ms: number | string | null; transition_id: string | null }>();
    if (runLevelApprovalIds.length > 0) {
      const recheckRes = await client.query<{
        id: string;
        status: string;
        entered_at_ms: number | string | null;
        transition_id: string | null;
      }>(
        `SELECT r.id, r.status,
           (CASE WHEN jsonb_typeof(rat.value_json->'entered_at_ms') = 'number' THEN (rat.value_json->'entered_at_ms')::double precision END) AS entered_at_ms,
           NULLIF(rat.value_json->>'transition_id', '') AS transition_id
         FROM fl_runs r
         LEFT JOIN fl_state_kv rat
           ON rat.org_id=r.org_id AND rat.namespace=$2 AND rat.key='run:' || r.id
         WHERE r.id = ANY($1::text[])`,
        [runLevelApprovalIds, AGENT_CALLBACK_APPROVAL_TS_NAMESPACE],
      );
      for (const row of recheckRes.rows) {
        runLevelApprovalMeta.set(row.id, row);
      }
    }
    const horizonCutoffMs = (atSec - 86_400) * 1000;
    const pendingCandidates: Array<{
      dedupeKey: string;
      event: AgentCallbackEvent;
      cbId: string;
      runRecordId: string;
      item: AgentCallbackOutboxItem | null;
    }> = [];
    const seenKeys = new Set<string>();
    for (const runRecordId of uniqueRunIds) {
      const effectiveRow = rowById.get(runRecordId);
      if (!effectiveRow) continue;
      const effectiveStatus = typeof effectiveRow.status === 'string' ? effectiveRow.status : '';
      let event = callbackEventForStatus(effectiveStatus);
      const runIdText = typeof effectiveRow.run_id === 'string' ? effectiveRow.run_id : runRecordId;
      const runFinishedMs = toFiniteNumber(effectiveRow.finished_at_ms);
      const runStartedMs = toFiniteNumber(effectiveRow.started_at_ms);
      const markerFailedAtMs =
        isPlainObject(effectiveRow.sync_validation_marker)
          ? toFiniteNumber(effectiveRow.sync_validation_marker.failed_at_ms)
          : null;
      const effectiveTerminalMs =
        runFinishedMs !== null && markerFailedAtMs !== null
          ? Math.max(runFinishedMs, markerFailedAtMs)
          : markerFailedAtMs ?? runFinishedMs;
      const transitions: Array<{ key: string; atMs: number; stepId?: string }> = [];
      if (event === 'run.waiting_approval' || effectiveStatus === 'pending' || effectiveStatus === 'running' || effectiveStatus === 'waiting' || effectiveStatus === 'queued') {
        const stepRows = approvalStepsByRunId.get(runRecordId) ?? [];
        if (stepRows.length > 0) {
          event = 'run.waiting_approval';
          for (const stepRow of stepRows) {
            const stepEnteredMs = toFiniteNumber(stepRow.entered_at_ms);
            const stepKeySuffix = stepRow.transition_id ? `${stepRow.id}:${stepRow.transition_id}` : stepRow.id;
            transitions.push({ key: `:s:${stepKeySuffix}`, atMs: stepEnteredMs ?? runStartedMs ?? NaN, stepId: stepRow.id });
          }
        } else if (event === 'run.waiting_approval') {
          const meta = runLevelApprovalMeta.get(runRecordId);
          if (meta?.status !== 'waiting_approval' || !meta.transition_id) continue;
          const runEnteredMs = toFiniteNumber(meta.entered_at_ms);
          transitions.push({ key: `:s:run:${meta.transition_id}`, atMs: runEnteredMs ?? runStartedMs ?? NaN });
        } else {
          continue;
        }
      } else if (!event) {
        continue;
      } else if (effectiveStatus === 'start_failed') {
        transitions.push({ key: `:sf:${runIdText}`, atMs: effectiveTerminalMs ?? runStartedMs ?? NaN });
      } else if (effectiveStatus === 'timed_out' && runIdText.startsWith('pending:')) {
        transitions.push({ key: `:to:${runIdText}`, atMs: effectiveTerminalMs ?? runStartedMs ?? NaN });
      } else {
        transitions.push({ key: ':term', atMs: effectiveTerminalMs ?? runStartedMs ?? NaN });
      }
      const snapshot = extractCallbackRunSnapshot(effectiveRow);
      const runFlowSlug = typeof effectiveRow.flow_slug === 'string' ? effectiveRow.flow_slug : null;
      for (const transition of transitions) {
        for (const cb of callbacks) {
          if (!cb.events.includes(event)) continue;
          if (cb.flow_slug !== null && cb.flow_slug !== runFlowSlug) continue;
          if (!Number.isFinite(transition.atMs) || transition.atMs < cb.created_at_ms || (applyHorizon && transition.atMs < horizonCutoffMs)) continue;
          const dedupeKey = `${cb.id}:${cb.version}:${runRecordId}:${event}${transition.key}`;
          if (seenKeys.has(dedupeKey)) continue;
          seenKeys.add(dedupeKey);
          if (!snapshot) {
            pendingCandidates.push({ dedupeKey, event, cbId: cb.id, runRecordId, item: null });
            continue;
          }
          const transitionSnapshot: CallbackRunSnapshot =
            event === 'run.waiting_approval'
              ? {
                  ...snapshot,
                  status: 'waiting_approval',
                  ...(transition.stepId ? { step_id: transition.stepId } : {}),
                }
              : snapshot;
          pendingCandidates.push({
            dedupeKey,
            event,
            cbId: cb.id,
            runRecordId,
            item: {
              callback_id: cb.id,
              callback_version: cb.version,
              run_record_id: runRecordId,
              event,
              dedupe_key: dedupeKey,
              delivery_id: `cbdel_${randomUUID()}`,
              payload_snapshot: transitionSnapshot,
              attempts: 0,
              next_attempt_at: atSec,
              lease_until: 0,
              lease_owner: null,
              created_at_sec: atSec,
            },
          });
        }
      }
    }
    if (pendingCandidates.length === 0) continue;
    const existingDedupeRes = await client.query<{ dedupe_key: string }>(
      'SELECT dedupe_key FROM fl_dedupe_keys WHERE scope=$1 AND dedupe_key = ANY($2::text[]) AND (expires_at IS NULL OR expires_at > clock_timestamp())',
      [AGENT_CALLBACK_DEDUPE_SCOPE, pendingCandidates.map(c => c.dedupeKey)],
    );
    const alreadySentSet = new Set(existingDedupeRes.rows.map(r => r.dedupe_key));
    const blockedCandidates = pendingCandidates.filter(c => c.item === null && !alreadySentSet.has(c.dedupeKey));
    if (blockedCandidates.length > 0) {
      await client.query(
        `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
         SELECT $1,$2,u.dedupe_key,u.metadata_json,to_timestamp($3::double precision),clock_timestamp() + u.ttl::interval
         FROM UNNEST($4::text[],$5::jsonb[],$6::text[]) AS u(dedupe_key,metadata_json,ttl)
         ON CONFLICT (org_id,scope,dedupe_key) DO NOTHING`,
        [
          orgId,
          AGENT_CALLBACK_DEDUPE_SCOPE,
          atSec,
          blockedCandidates.map(c => c.dedupeKey),
          blockedCandidates.map(c =>
            JSON.stringify({
              callback_id: c.cbId,
              run_record_id: c.runRecordId,
              delivery_id: `cbdel_${sha256Hex(c.dedupeKey).slice(0, 32)}`,
              event: c.event,
              dropped: true,
              reason: 'snapshot_blocked',
            }),
          ),
          blockedCandidates.map(c => dedupeTtlInterval(c.event)),
        ],
      );
    }
    const outboxCandidates = pendingCandidates.filter(
      (c): c is { dedupeKey: string; event: AgentCallbackEvent; cbId: string; runRecordId: string; item: AgentCallbackOutboxItem } =>
        c.item !== null && !alreadySentSet.has(c.dedupeKey),
    );
    if (outboxCandidates.length > 0) {
      const inserted = await client.query<{ key: string }>(
        `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
         SELECT $1,$2,u.key,u.value_json,clock_timestamp() + interval '24 hours'
         FROM UNNEST($3::text[],$4::jsonb[]) AS u(key,value_json)
         ON CONFLICT (org_id,namespace,key) DO NOTHING
         RETURNING key`,
        [
          orgId,
          AGENT_CALLBACK_OUTBOX_NAMESPACE,
          outboxCandidates.map(c => c.dedupeKey),
          outboxCandidates.map(c => JSON.stringify(c.item)),
        ],
      );
      totalEnqueued += inserted.rows.length;
    }
    }
    return totalEnqueued;
  };

  const safeEnqueueWithStatusInTx = async (
    client: PoolClient,
    orgId: string,
    runRecordIds: readonly string[],
    atSec: number,
    applyHorizon = false,
  ): Promise<{ ok: boolean; enqueued: number }> => {
    if (runRecordIds.length === 0) return { ok: true, enqueued: 0 };
    await client.query('SAVEPOINT agent_cb_enqueue');
    try {
      const enqueued = await enqueueInTx(client, orgId, runRecordIds, atSec, applyHorizon);
      await client.query('RELEASE SAVEPOINT agent_cb_enqueue');
      return { ok: true, enqueued };
    } catch (error) {
      reportError(error, 'enqueue');
      try {
        await client.query('ROLLBACK TO SAVEPOINT agent_cb_enqueue');
        await client.query('RELEASE SAVEPOINT agent_cb_enqueue');
        await client.query('SAVEPOINT agent_cb_fallback');
        try {
          await client.query("DELETE FROM fl_state_kv WHERE namespace=$1 AND key='terminal'", [AGENT_CALLBACK_CURSOR_NAMESPACE]);
          await client.query(
            `WITH target_runs AS (
               SELECT
                 r.id,
                 r.org_id,
                 r.run_id,
                 r.workflow_id,
                 r.status,
                 r.error_summary,
                 r.started_at,
                 r.finished_at,
                 f.slug AS flow_slug,
                 sv.key AS sv_key,
                 sv.value_json AS sv_json
               FROM fl_runs r
               JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id
               LEFT JOIN fl_state_kv sv ON sv.org_id=r.org_id AND sv.namespace=$6 AND sv.key=r.id
               WHERE r.org_id=$1
                 AND r.id = ANY($3::text[])
                 AND EXISTS (SELECT 1 FROM fl_state_kv WHERE org_id=$1 AND namespace=$5)
             ),
             pending_entries AS (
               SELECT
                 tr.org_id,
                 CASE WHEN tr.status='succeeded' THEN 'run.completed' ELSE 'run.failed' END AS event,
                 CASE
                   WHEN tr.status='start_failed' THEN ':sf:' || tr.run_id
                   WHEN tr.status='timed_out' AND tr.run_id LIKE 'pending:%' THEN ':to:' || tr.run_id
                   ELSE ':term'
                 END AS transition_key,
                 GREATEST(
                   COALESCE(
                     (EXTRACT(EPOCH FROM tr.finished_at) * 1000)::double precision,
                     (EXTRACT(EPOCH FROM tr.started_at) * 1000)::double precision,
                     $4::double precision * 1000
                   ),
                   COALESCE((CASE WHEN jsonb_typeof(tr.sv_json->'failed_at_ms') = 'number' THEN (tr.sv_json->'failed_at_ms')::double precision END), 0)
                 ) AS at_ms,
                 NULL::text AS step_id,
                 tr.id AS run_record_id,
                 tr.run_id,
                 tr.workflow_id,
                 tr.flow_slug,
                 tr.status,
                 tr.error_summary,
                 tr.started_at,
                 tr.finished_at
               FROM target_runs tr
               WHERE tr.status IN ('succeeded','failed','cancelled','timed_out','start_failed')
                 AND NOT (tr.status='succeeded' AND tr.sv_key IS NOT NULL)
               UNION ALL
               SELECT
                 tr.org_id,
                 'run.waiting_approval' AS event,
                 CASE
                   WHEN NULLIF(at.value_json->>'transition_id', '') IS NOT NULL
                     THEN ':s:' || s.id || ':' || (at.value_json->>'transition_id')
                   ELSE ':s:' || s.id
                 END AS transition_key,
                 COALESCE(
                   CASE WHEN jsonb_typeof(at.value_json->'entered_at_ms') = 'number'
                     THEN (at.value_json->'entered_at_ms')::double precision
                   END,
                   (EXTRACT(EPOCH FROM COALESCE(s.started_at, tr.started_at)) * 1000)::double precision,
                   $4::double precision * 1000
                 ) AS at_ms,
                 s.id AS step_id,
                 tr.id AS run_record_id,
                 tr.run_id,
                 tr.workflow_id,
                 tr.flow_slug,
                 tr.status,
                 tr.error_summary,
                 tr.started_at,
                 tr.finished_at
               FROM target_runs tr
               JOIN fl_run_steps s ON s.org_id=tr.org_id AND s.run_record_id=tr.id AND s.status='waiting_approval'
               LEFT JOIN fl_state_kv at ON at.org_id=s.org_id AND at.namespace=$7 AND at.key=s.id
               WHERE tr.status IN ('pending','queued','running','waiting','waiting_approval')
               UNION ALL
               SELECT
                 tr.org_id,
                 'run.waiting_approval' AS event,
                 ':s:run:' || (rat.value_json->>'transition_id') AS transition_key,
                 COALESCE(
                   CASE WHEN jsonb_typeof(rat.value_json->'entered_at_ms') = 'number'
                     THEN (rat.value_json->'entered_at_ms')::double precision
                   END,
                   (EXTRACT(EPOCH FROM tr.started_at) * 1000)::double precision,
                   $4::double precision * 1000
                 ) AS at_ms,
                 NULL::text AS step_id,
                 tr.id AS run_record_id,
                 tr.run_id,
                 tr.workflow_id,
                 tr.flow_slug,
                 tr.status,
                 tr.error_summary,
                 tr.started_at,
                 tr.finished_at
               FROM target_runs tr
               JOIN fl_state_kv rat
                 ON rat.org_id=tr.org_id
                AND rat.namespace=$7
                AND rat.key='run:' || tr.id
                AND NULLIF(rat.value_json->>'transition_id', '') IS NOT NULL
               WHERE tr.status='waiting_approval'
                 AND NOT EXISTS (
                   SELECT 1 FROM fl_run_steps s
                   WHERE s.org_id=tr.org_id AND s.run_record_id=tr.id AND s.status='waiting_approval'
                 )
             )
             INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
             SELECT
               pe.org_id,
               $2,
               pe.run_record_id || ':' || pe.event || pe.transition_key,
               jsonb_build_object(
                 'event', pe.event,
                 'transition_key', pe.transition_key,
                 'at_ms', pe.at_ms,
                 'step_id', pe.step_id,
                 'run_record_id', pe.run_record_id,
                 'run_id', pe.run_id,
                 'workflow_id', pe.workflow_id,
                 'flow_slug', pe.flow_slug,
                 'status', pe.status,
                 'error_summary', pe.error_summary,
                 'started_at', pe.started_at,
                 'finished_at', pe.finished_at
               ),
               clock_timestamp() + interval '24 hours'
             FROM pending_entries pe
             ON CONFLICT (org_id,namespace,key) DO NOTHING`,
            [
              orgId,
              AGENT_CALLBACK_PENDING_TX_NAMESPACE,
              [...new Set(runRecordIds)],
              atSec,
              AGENT_CALLBACKS_NAMESPACE,
              opts.syncValidationNamespace,
              AGENT_CALLBACK_APPROVAL_TS_NAMESPACE,
            ],
          );
          await client.query('RELEASE SAVEPOINT agent_cb_fallback');
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT agent_cb_fallback').catch(() => {});
          await client.query('RELEASE SAVEPOINT agent_cb_fallback').catch(() => {});
        }
      } catch (rollbackErr) {
        reportError(rollbackErr, 'enqueue_rollback');
      }
      return { ok: false, enqueued: 0 };
    }
  };

  const safeEnqueueInTx = async (
    client: PoolClient,
    orgId: string,
    runRecordIds: readonly string[],
    atSec: number,
  ): Promise<number> => (await safeEnqueueWithStatusInTx(client, orgId, runRecordIds, atSec, false)).enqueued;

  const discoverRegistryOrgs = async (): Promise<string[]> => {
    const out = new Set<string>();
    for (const orgId of knownOrgs) {
      if (isAllowedOrg(orgId)) out.add(orgId);
    }
    try {
      let cursor: string | null = null;
      while (true) {
        const res = await withOrgTx(opts.pool, SYSTEM_CALLBACK_REGISTRY_ORG_ID, client =>
          client.query<{ key: string }>(
            'SELECT key FROM fl_state_kv WHERE namespace=$1 AND ($2::text IS NULL OR key > $2) ORDER BY key LIMIT 200',
            [SYSTEM_CALLBACK_REGISTRY_NAMESPACE, cursor],
          ),
        );
        for (const row of res.rows) {
          if (isAllowedOrg(row.key)) {
            out.add(row.key);
            knownOrgs.add(row.key);
          }
        }
        if (res.rows.length < 200) break;
        cursor = res.rows[res.rows.length - 1]!.key;
      }
    } catch (error) {
      reportError(error, 'discover_registry');
    }
    return [...out];
  };

  const reconcileOrgTransitionsInTx = async (
    client: PoolClient,
    orgId: string,
    atSec: number,
  ): Promise<{ unregistered: boolean; hasDueOutbox: boolean; nextRetryDelayMs: number | null }> => {
    await purgeExpiredDedupeInTx(client, orgId, atSec);
    const cbCountRes = await client.query<{ cnt: number; approval_cnt: number }>(
      `SELECT COUNT(*)::integer AS cnt,
              COUNT(*) FILTER (WHERE (value_json->'events') ? 'run.waiting_approval')::integer AS approval_cnt
       FROM fl_state_kv WHERE namespace=$1`,
      [AGENT_CALLBACKS_NAMESPACE],
    );
    const hasCallbacks = (cbCountRes.rows[0]?.cnt ?? 0) > 0;
    const hasApprovalCallbacks = (cbCountRes.rows[0]?.approval_cnt ?? 0) > 0;
    if (hasCallbacks) {
      const pendingTxRows = await client.query<{ key: string; value_json: unknown }>(
        `SELECT key, value_json
         FROM fl_state_kv
         WHERE org_id=$1
           AND namespace=$2
           AND (expires_at IS NULL OR expires_at > clock_timestamp())
         ORDER BY key ASC
         LIMIT 100
         FOR UPDATE SKIP LOCKED`,
        [orgId, AGENT_CALLBACK_PENDING_TX_NAMESPACE],
      );
      if (pendingTxRows.rows.length > 0) {
        const cbRows = await client.query<{ value_json: unknown }>(
          'SELECT value_json FROM fl_state_kv WHERE namespace=$1 ORDER BY key LIMIT $2',
          [AGENT_CALLBACKS_NAMESPACE, MAX_CALLBACKS_PER_ORG],
        );
        const callbacks: StoredAgentCallback[] = [];
        for (const row of cbRows.rows) {
          const parsed = parseStoredAgentCallback(row.value_json);
          if (parsed) callbacks.push(parsed);
        }
        const fallbackCandidates: Array<{
          dedupeKey: string;
          event: AgentCallbackEvent;
          cbId: string;
          runRecordId: string;
          item: AgentCallbackOutboxItem | null;
        }> = [];
        const seenFallbackKeys = new Set<string>();
        const processedPendingKeys: string[] = [];
        for (const pRow of pendingTxRows.rows) {
          processedPendingKeys.push(pRow.key);
          if (!isPlainObject(pRow.value_json)) continue;
          const v = pRow.value_json;
          const runRecordId = typeof v.run_record_id === 'string' ? v.run_record_id : null;
          const event =
            v.event === 'run.completed' || v.event === 'run.failed' || v.event === 'run.waiting_approval'
              ? v.event
              : null;
          const transitionKey = typeof v.transition_key === 'string' && v.transition_key.length > 0 ? v.transition_key : null;
          const status = typeof v.status === 'string' ? v.status : '';
          if (!runRecordId || !event || !transitionKey) continue;
          const runIdText = typeof v.run_id === 'string' ? v.run_id : runRecordId;
          const atMs = toFiniteNumber(v.at_ms) ?? atSec * 1000;
          const stepId = typeof v.step_id === 'string' && v.step_id.length > 0 ? v.step_id : undefined;
          const snapshot = extractCallbackRunSnapshot({
            id: runRecordId,
            run_id: runIdText,
            workflow_id: v.workflow_id,
            flow_slug: v.flow_slug,
            status,
            error_summary: v.error_summary,
            started_at: v.started_at,
            finished_at: v.finished_at,
          });
          const runFlowSlug = typeof v.flow_slug === 'string' ? v.flow_slug : null;
          for (const cb of callbacks) {
            if (!cb.events.includes(event)) continue;
            if (cb.flow_slug !== null && cb.flow_slug !== runFlowSlug) continue;
            if (!Number.isFinite(atMs) || atMs < cb.created_at_ms) continue;
            const dedupeKey = `${cb.id}:${cb.version}:${runRecordId}:${event}${transitionKey}`;
            if (seenFallbackKeys.has(dedupeKey)) continue;
            seenFallbackKeys.add(dedupeKey);
            if (!snapshot) {
              fallbackCandidates.push({ dedupeKey, event, cbId: cb.id, runRecordId, item: null });
              continue;
            }
            const transitionSnapshot: CallbackRunSnapshot =
              event === 'run.waiting_approval'
                ? {
                    ...snapshot,
                    status: 'waiting_approval',
                    ...(stepId ? { step_id: stepId } : {}),
                  }
                : snapshot;
            fallbackCandidates.push({
              dedupeKey,
              event,
              cbId: cb.id,
              runRecordId,
              item: {
                callback_id: cb.id,
                callback_version: cb.version,
                run_record_id: runRecordId,
                event,
                dedupe_key: dedupeKey,
                delivery_id: `cbdel_${randomUUID()}`,
                payload_snapshot: transitionSnapshot,
                attempts: 0,
                next_attempt_at: atSec,
                lease_until: 0,
                lease_owner: null,
                created_at_sec: atSec,
              },
            });
          }
        }
        if (fallbackCandidates.length > 0) {
          const existingDedupeRes = await client.query<{ dedupe_key: string }>(
            'SELECT dedupe_key FROM fl_dedupe_keys WHERE scope=$1 AND dedupe_key = ANY($2::text[]) AND (expires_at IS NULL OR expires_at > clock_timestamp())',
            [AGENT_CALLBACK_DEDUPE_SCOPE, fallbackCandidates.map(c => c.dedupeKey)],
          );
          const alreadySentSet = new Set(existingDedupeRes.rows.map(r => r.dedupe_key));
          const blocked = fallbackCandidates.filter(c => c.item === null && !alreadySentSet.has(c.dedupeKey));
          if (blocked.length > 0) {
            await client.query(
              `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
               SELECT $1,$2,u.dedupe_key,u.metadata_json,to_timestamp($3::double precision),clock_timestamp() + u.ttl::interval
               FROM UNNEST($4::text[],$5::jsonb[],$6::text[]) AS u(dedupe_key,metadata_json,ttl)
               ON CONFLICT (org_id,scope,dedupe_key) DO NOTHING`,
              [
                orgId,
                AGENT_CALLBACK_DEDUPE_SCOPE,
                atSec,
                blocked.map(c => c.dedupeKey),
                blocked.map(c =>
                  JSON.stringify({
                    callback_id: c.cbId,
                    run_record_id: c.runRecordId,
                    delivery_id: `cbdel_${sha256Hex(c.dedupeKey).slice(0, 32)}`,
                    event: c.event,
                    dropped: true,
                    reason: 'snapshot_blocked',
                  }),
                ),
                blocked.map(c => dedupeTtlInterval(c.event)),
              ],
            );
          }
          const outboxReady = fallbackCandidates.filter(
            (c): c is { dedupeKey: string; event: AgentCallbackEvent; cbId: string; runRecordId: string; item: AgentCallbackOutboxItem } =>
              c.item !== null && !alreadySentSet.has(c.dedupeKey),
          );
          if (outboxReady.length > 0) {
            await client.query(
              `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
               SELECT $1,$2,u.key,u.value_json,clock_timestamp() + interval '24 hours'
               FROM UNNEST($3::text[],$4::jsonb[]) AS u(key,value_json)
               ON CONFLICT (org_id,namespace,key) DO NOTHING`,
              [
                orgId,
                AGENT_CALLBACK_OUTBOX_NAMESPACE,
                outboxReady.map(c => c.dedupeKey),
                outboxReady.map(c => JSON.stringify(c.item)),
              ],
            );
          }
        }
        await client.query(
          'DELETE FROM fl_state_kv WHERE org_id=$1 AND namespace=$2 AND key = ANY($3::text[])',
          [orgId, AGENT_CALLBACK_PENDING_TX_NAMESPACE, processedPendingKeys],
        );
      }

      const expiredValidation = await client.query<{ id: string }>(
        `SELECT r.id
         FROM fl_runs r
         JOIN fl_state_kv k ON k.org_id=r.org_id AND k.namespace=$1 AND k.key=r.id
         WHERE r.status='succeeded'
           AND (
             k.value_json->>'rejected'='true'
             OR ((k.value_json->>'pending'='true' OR k.value_json->>'incomplete'='true')
                 AND COALESCE((k.value_json->>'lease_until')::double precision, 0) <= $2)
           )
         ORDER BY r.id ASC
         LIMIT 50`,
        [opts.syncValidationNamespace, atSec],
      );
      if (expiredValidation.rows.length > 0) {
        const expiredIds: string[] = [];
        for (const row of expiredValidation.rows) {
          const reconciled = await reconcileExpiredSyncValidationRowInTx(
            client,
            orgId,
            row.id,
            opts.syncValidationNamespace,
            atSec,
            opts.markValidationIncomplete,
          );
          if (reconciled === 'reconciled') {
            expiredIds.push(row.id);
          }
        }
        if (expiredIds.length > 0) {
          await safeEnqueueWithStatusInTx(client, orgId, expiredIds, atSec);
        }
      }

      if (hasApprovalCallbacks) {
        const approvalMissed = await client.query<{ id: string }>(
          `WITH active_approvals AS (
             SELECT
               r.id,
               r.org_id,
               f.slug AS flow_slug,
               COALESCE(
                 to_timestamp(
                   (CASE
                      WHEN s.id IS NOT NULL AND jsonb_typeof(at.value_json->'entered_at_ms') = 'number'
                        THEN (at.value_json->'entered_at_ms')::double precision
                      WHEN s.id IS NULL AND jsonb_typeof(rat.value_json->'entered_at_ms') = 'number'
                        THEN (rat.value_json->'entered_at_ms')::double precision
                    END) / 1000.0
                 ),
                 s.started_at,
                 r.started_at
               ) AS transition_at,
               COALESCE(
                 CASE
                   WHEN s.id IS NOT NULL AND jsonb_typeof(at.value_json->'entered_at_ms') = 'number'
                     THEN (at.value_json->'entered_at_ms')::double precision
                   WHEN s.id IS NULL AND jsonb_typeof(rat.value_json->'entered_at_ms') = 'number'
                     THEN (rat.value_json->'entered_at_ms')::double precision
                 END,
                 EXTRACT(EPOCH FROM COALESCE(s.started_at, r.started_at)) * 1000
               ) AS transition_at_ms,
               'run.waiting_approval:s:' || COALESCE(
                 CASE WHEN s.id IS NOT NULL AND NULLIF(at.value_json->>'transition_id', '') IS NOT NULL
                      THEN s.id || ':' || (at.value_json->>'transition_id')
                      ELSE s.id
                 END,
                 'run:' || (rat.value_json->>'transition_id')
               ) AS event_suffix
             FROM fl_runs r
             JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id
             LEFT JOIN fl_run_steps s
               ON s.org_id=r.org_id AND s.run_record_id=r.id AND s.status='waiting_approval'
             LEFT JOIN fl_state_kv at
               ON at.org_id=r.org_id AND at.namespace=$4 AND at.key=s.id
             LEFT JOIN fl_state_kv rat
               ON rat.org_id=r.org_id AND rat.namespace=$4 AND rat.key='run:' || r.id
             WHERE r.org_id=$5
               AND r.status IN ('pending','queued','running','waiting','waiting_approval')
               AND (
                 s.id IS NOT NULL
                 OR (r.status='waiting_approval' AND NULLIF(rat.value_json->>'transition_id', '') IS NOT NULL)
               )
               AND COALESCE(
                 to_timestamp(
                   (CASE
                      WHEN s.id IS NOT NULL AND jsonb_typeof(at.value_json->'entered_at_ms') = 'number'
                        THEN (at.value_json->'entered_at_ms')::double precision
                      WHEN s.id IS NULL AND jsonb_typeof(rat.value_json->'entered_at_ms') = 'number'
                        THEN (rat.value_json->'entered_at_ms')::double precision
                    END) / 1000.0
                 ),
                 s.started_at,
                 r.started_at
               ) >= now() - interval '24 hours'
           )
           SELECT aa.id
           FROM active_approvals aa
           WHERE EXISTS (
             SELECT 1 FROM fl_state_kv cb
             WHERE cb.org_id=aa.org_id
               AND cb.namespace=$1
               AND (cb.value_json->>'flow_slug' IS NULL OR cb.value_json->>'flow_slug'=aa.flow_slug)
               AND (cb.value_json->'events') ? 'run.waiting_approval'
               AND COALESCE((cb.value_json->>'created_at_ms')::double precision, 0) <= aa.transition_at_ms
               AND NOT EXISTS (
                 SELECT 1 FROM fl_dedupe_keys d
                 WHERE d.org_id=aa.org_id
                   AND d.scope=$2
                   AND d.dedupe_key = cb.key || ':' || COALESCE(cb.value_json->>'version','v0') || ':' || aa.id || ':' || aa.event_suffix
                   AND (d.expires_at IS NULL OR d.expires_at > clock_timestamp())
               )
               AND NOT EXISTS (
                 SELECT 1 FROM fl_state_kv o
                 WHERE o.org_id=aa.org_id
                   AND o.namespace=$3
                   AND o.key = cb.key || ':' || COALESCE(cb.value_json->>'version','v0') || ':' || aa.id || ':' || aa.event_suffix
                   AND (o.expires_at IS NULL OR o.expires_at > clock_timestamp())
               )
           )
           GROUP BY aa.id
           ORDER BY MIN(aa.transition_at) ASC, aa.id ASC
           LIMIT 100`,
          [AGENT_CALLBACKS_NAMESPACE, AGENT_CALLBACK_DEDUPE_SCOPE, AGENT_CALLBACK_OUTBOX_NAMESPACE, AGENT_CALLBACK_APPROVAL_TS_NAMESPACE, orgId],
        );
        if (approvalMissed.rows.length > 0) {
          await safeEnqueueWithStatusInTx(
            client,
            orgId,
            approvalMissed.rows.map(r => r.id),
            atSec,
            true,
          );
        }
      }

      const cursorRes = await client.query<{ watermark_iso: string | null }>(
        "SELECT value_json->>'watermark_iso' AS watermark_iso FROM fl_state_kv WHERE namespace=$1 AND key='terminal'",
        [AGENT_CALLBACK_CURSOR_NAMESPACE],
      );
      const rawWatermark = cursorRes.rows[0]?.watermark_iso ?? null;
      const validWatermark = rawWatermark && Number.isFinite(Date.parse(rawWatermark)) ? rawWatermark : null;
      const terminalMissed = await client.query<{ id: string; finished_at: Date }>(
        `WITH terminal_runs AS (
           SELECT
             r.id,
             r.org_id,
             f.slug AS flow_slug,
             r.finished_at,
             GREATEST(
               EXTRACT(EPOCH FROM r.finished_at) * 1000,
               COALESCE((CASE WHEN jsonb_typeof(sv.value_json->'failed_at_ms') = 'number' THEN (sv.value_json->'failed_at_ms')::double precision END), 0)
             ) AS effective_at_ms,
             CASE WHEN r.status='succeeded' THEN 'run.completed' ELSE 'run.failed' END AS cb_event,
             CASE
               WHEN r.status='start_failed' THEN 'run.failed:sf:' || r.run_id
               WHEN r.status='timed_out' AND r.run_id LIKE 'pending:%' THEN 'run.failed:to:' || r.run_id
               WHEN r.status='succeeded' THEN 'run.completed:term'
               ELSE 'run.failed:term'
             END AS event_suffix
           FROM fl_runs r
           JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id
           LEFT JOIN fl_state_kv sv ON sv.org_id=r.org_id AND sv.namespace=$4 AND sv.key=r.id
           WHERE r.org_id=$6
             AND r.status IN ('succeeded','failed','cancelled','timed_out','start_failed')
             AND r.finished_at IS NOT NULL
             AND r.finished_at >= GREATEST(
               now() - interval '24 hours',
               COALESCE($5::timestamptz - interval '1 hour', now() - interval '24 hours')
             )
             AND NOT (
               r.status='succeeded'
               AND sv.key IS NOT NULL
             )
         )
         SELECT tr.id, tr.finished_at
         FROM terminal_runs tr
         WHERE EXISTS (
           SELECT 1 FROM fl_state_kv cb
           WHERE cb.org_id=tr.org_id
             AND cb.namespace=$1
             AND (cb.value_json->>'flow_slug' IS NULL OR cb.value_json->>'flow_slug'=tr.flow_slug)
             AND (cb.value_json->'events') ? tr.cb_event
             AND COALESCE((cb.value_json->>'created_at_ms')::double precision, 0) <= tr.effective_at_ms
             AND NOT EXISTS (
               SELECT 1 FROM fl_dedupe_keys d
               WHERE d.org_id=tr.org_id
                 AND d.scope=$2
                 AND d.dedupe_key = cb.key || ':' || COALESCE(cb.value_json->>'version','v0') || ':' || tr.id || ':' || tr.event_suffix
                 AND (d.expires_at IS NULL OR d.expires_at > clock_timestamp())
             )
             AND NOT EXISTS (
               SELECT 1 FROM fl_state_kv o
               WHERE o.org_id=tr.org_id
                 AND o.namespace=$3
                 AND o.key = cb.key || ':' || COALESCE(cb.value_json->>'version','v0') || ':' || tr.id || ':' || tr.event_suffix
                 AND (o.expires_at IS NULL OR o.expires_at > clock_timestamp())
             )
         )
         ORDER BY tr.finished_at ASC, tr.id ASC
         LIMIT 100`,
        [
          AGENT_CALLBACKS_NAMESPACE,
          AGENT_CALLBACK_DEDUPE_SCOPE,
          AGENT_CALLBACK_OUTBOX_NAMESPACE,
          opts.syncValidationNamespace,
          validWatermark,
          orgId,
        ],
      );
      let terminalEnqueuedOk = true;
      if (terminalMissed.rows.length > 0) {
        const res = await safeEnqueueWithStatusInTx(
          client,
          orgId,
          terminalMissed.rows.map(r => r.id),
          atSec,
          true,
        );
        terminalEnqueuedOk = res.ok;
      }
      if (terminalEnqueuedOk) {
        const boundRes = await client.query<{ next_watermark: Date | null }>(
          `SELECT LEAST(
             clock_timestamp() - interval '60 seconds',
             COALESCE($2::timestamptz, clock_timestamp() - interval '60 seconds'),
             COALESCE((
               SELECT MIN(r.finished_at)
               FROM fl_runs r
               JOIN fl_state_kv v ON v.org_id=r.org_id AND v.namespace=$1 AND v.key=r.id
               WHERE r.status='succeeded' AND r.finished_at IS NOT NULL
             ), clock_timestamp() - interval '60 seconds')
           ) AS next_watermark`,
          [
            opts.syncValidationNamespace,
            terminalMissed.rows.length >= 100 ? terminalMissed.rows[terminalMissed.rows.length - 1]!.finished_at : null,
          ],
        );
        const nextWm = boundRes.rows[0]?.next_watermark;
        if (nextWm instanceof Date && Number.isFinite(nextWm.getTime())) {
          const prevMs = validWatermark ? Date.parse(validWatermark) : -Infinity;
          if (nextWm.getTime() > prevMs) {
            await client.query(
              `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
               VALUES ($1,$2,'terminal',$3,NULL)
               ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=now()`,
              [orgId, AGENT_CALLBACK_CURSOR_NAMESPACE, JSON.stringify({ watermark_iso: nextWm.toISOString() })],
            );
          }
        }
      }
    }

    await purgeExpiredOutboxInTx(client, orgId, atSec);
    const skippedPairs = activeUndecryptableForOrg(orgId, atSec);
    const dueRes = await client.query<{ total_cnt: number; due_cnt: number; min_next: number | null }>(
      `SELECT
         COUNT(*)::integer AS total_cnt,
         COUNT(*) FILTER (
           WHERE (CASE WHEN jsonb_typeof(value_json->'next_attempt_at') = 'number' THEN (value_json->'next_attempt_at')::double precision END) <= $2
             AND (CASE WHEN jsonb_typeof(value_json->'lease_until') = 'number' THEN (value_json->'lease_until')::double precision END) <= $2
             AND NOT ((value_json->>'callback_id' || ':' || COALESCE(value_json->>'callback_version','')) = ANY($3::text[]))
         )::integer AS due_cnt,
         MIN(
           CASE
             WHEN (value_json->>'callback_id' || ':' || COALESCE(value_json->>'callback_version','')) = ANY($3::text[]) THEN NULL
             WHEN (CASE WHEN jsonb_typeof(value_json->'next_attempt_at') = 'number' THEN (value_json->'next_attempt_at')::double precision END) > $2 THEN (CASE WHEN jsonb_typeof(value_json->'next_attempt_at') = 'number' THEN (value_json->'next_attempt_at')::double precision END)
             WHEN (CASE WHEN jsonb_typeof(value_json->'lease_until') = 'number' THEN (value_json->'lease_until')::double precision END) > $2 THEN (CASE WHEN jsonb_typeof(value_json->'lease_until') = 'number' THEN (value_json->'lease_until')::double precision END)
             ELSE NULL
           END
         ) AS min_next
       FROM fl_state_kv
       WHERE org_id=$1
         AND namespace='_agent_cb_outbox'
         AND (expires_at IS NULL OR expires_at > clock_timestamp())`,
      [orgId, atSec, skippedPairs],
    );
    const totalCnt = dueRes.rows[0]?.total_cnt ?? 0;
    const dueCnt = dueRes.rows[0]?.due_cnt ?? 0;
    const minNext = dueRes.rows[0]?.min_next;

    if (!hasCallbacks && totalCnt === 0) {
      await acquireCallbackRegistryLockInTx(client, orgId);
      const recheck = await client.query<{ cnt: number }>(
        'SELECT COUNT(*)::integer AS cnt FROM fl_state_kv WHERE namespace IN ($1,$2)',
        [AGENT_CALLBACKS_NAMESPACE, AGENT_CALLBACK_OUTBOX_NAMESPACE],
      );
      if ((recheck.rows[0]?.cnt ?? 0) === 0) {
        await client.query(
          `DELETE FROM fl_dedupe_keys
           WHERE (org_id, scope, dedupe_key) IN (
             SELECT org_id, scope, dedupe_key
             FROM fl_dedupe_keys
             WHERE scope=$1
             LIMIT 500
           )`,
          [AGENT_CALLBACK_DEDUPE_SCOPE],
        );
        const remainingDedupe = await client.query<{ exists_one: number }>(
          'SELECT 1 AS exists_one FROM fl_dedupe_keys WHERE scope=$1 LIMIT 1',
          [AGENT_CALLBACK_DEDUPE_SCOPE],
        );
        if (remainingDedupe.rows[0]) {
          return { unregistered: false, hasDueOutbox: false, nextRetryDelayMs: null };
        }
        await client.query(
          'DELETE FROM fl_state_kv WHERE namespace IN ($1,$2,$3)',
          [AGENT_CALLBACK_CURSOR_NAMESPACE, AGENT_CALLBACK_APPROVAL_TS_NAMESPACE, AGENT_CALLBACK_PENDING_TX_NAMESPACE],
        );
        if (opts.isTenantOrgId(orgId)) {
          await withSystemRegistryScopeInTx(client, orgId, () =>
            client.query(
              'DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2',
              [SYSTEM_CALLBACK_REGISTRY_NAMESPACE, orgId],
            ),
          );
        }
        return { unregistered: true, hasDueOutbox: false, nextRetryDelayMs: null };
      }
    }

    const nextRetryDelayMs =
      typeof minNext === 'number' && Number.isFinite(minNext) && minNext > atSec
        ? Math.max(10, Math.round((minNext - atSec) * 1000))
        : null;
    return { unregistered: false, hasDueOutbox: dueCnt > 0, nextRetryDelayMs };
  };

  const runOneJob = async (orgId: string): Promise<void> => {
    let more = false;
    try {
      if (opts.shutdownSignal?.aborted) return;
      const claimed = await withOrgTx(opts.pool, orgId, async client => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('agent-cb-claim:' || $1, 0))", [orgId]);
        if (opts.shutdownSignal?.aborted) return { kind: 'empty' as const, nextDelayMs: null };
        let txNowSec: number;
        if (opts.nowSec) {
          txNowSec = opts.nowSec();
        } else {
          const clk = await client.query<{ now_sec: number }>(
            'SELECT EXTRACT(EPOCH FROM clock_timestamp())::double precision AS now_sec',
          );
          txNowSec = clk.rows[0]?.now_sec ?? Date.now() / 1000;
        }
        const lastPurge = lastOutboxPurgeSec.get(orgId);
        if (lastPurge === undefined || txNowSec - lastPurge >= 30 || txNowSec < lastPurge) {
          await purgeExpiredOutboxInTx(client, orgId, txNowSec);
        }
        const activeRes = await client.query<{ active_cnt: number }>(
          `SELECT COUNT(*)::integer AS active_cnt FROM fl_state_kv
           WHERE org_id=$1
             AND namespace='_agent_cb_outbox'
             AND (expires_at IS NULL OR expires_at > clock_timestamp())
             AND (CASE WHEN jsonb_typeof(value_json->'lease_until') = 'number' THEN (value_json->'lease_until')::double precision END) > $2`,
          [orgId, txNowSec],
        );
        if ((activeRes.rows[0]?.active_cnt ?? 0) >= MAX_IN_FLIGHT_CALLBACKS_PER_ORG) {
          return { kind: 'busy' as const, nextDelayMs: 250 };
        }
        const skippedPairs = activeUndecryptableForOrg(orgId, txNowSec);
        const rowRes = await client.query<{ key: string; value_json: unknown }>(
          `SELECT key, value_json FROM fl_state_kv
           WHERE org_id=$1
             AND namespace='_agent_cb_outbox'
             AND (expires_at IS NULL OR expires_at > clock_timestamp())
             AND (CASE WHEN jsonb_typeof(value_json->'next_attempt_at') = 'number' THEN (value_json->'next_attempt_at')::double precision END) <= $2
             AND (CASE WHEN jsonb_typeof(value_json->'lease_until') = 'number' THEN (value_json->'lease_until')::double precision END) <= $2
             AND NOT ((value_json->>'callback_id' || ':' || COALESCE(value_json->>'callback_version','')) = ANY($3::text[]))
           ORDER BY (CASE WHEN jsonb_typeof(value_json->'next_attempt_at') = 'number' THEN (value_json->'next_attempt_at')::double precision END) ASC, key ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED`,
          [orgId, txNowSec, skippedPairs],
        );
        const row = rowRes.rows[0];
        if (!row) {
          const nextDueRes = await client.query<{ next_val: number | null }>(
            `SELECT (CASE WHEN jsonb_typeof(value_json->'next_attempt_at') = 'number' THEN (value_json->'next_attempt_at')::double precision END) AS next_val
             FROM fl_state_kv
             WHERE org_id=$1
               AND namespace='_agent_cb_outbox'
               AND (expires_at IS NULL OR expires_at > clock_timestamp())
               AND (CASE WHEN jsonb_typeof(value_json->'next_attempt_at') = 'number' THEN (value_json->'next_attempt_at')::double precision END) > $2
               AND NOT ((value_json->>'callback_id' || ':' || COALESCE(value_json->>'callback_version','')) = ANY($3::text[]))
             ORDER BY (CASE WHEN jsonb_typeof(value_json->'next_attempt_at') = 'number' THEN (value_json->'next_attempt_at')::double precision END) ASC, key ASC
             LIMIT 1`,
            [orgId, txNowSec, skippedPairs],
          );
          const nextLeaseRes = await client.query<{ next_val: number | null }>(
            `SELECT (CASE WHEN jsonb_typeof(value_json->'lease_until') = 'number' THEN (value_json->'lease_until')::double precision END) AS next_val
             FROM fl_state_kv
             WHERE org_id=$1
               AND namespace='_agent_cb_outbox'
               AND (expires_at IS NULL OR expires_at > clock_timestamp())
               AND (CASE WHEN jsonb_typeof(value_json->'lease_until') = 'number' THEN (value_json->'lease_until')::double precision END) > $2
               AND NOT ((value_json->>'callback_id' || ':' || COALESCE(value_json->>'callback_version','')) = ANY($3::text[]))
             ORDER BY (CASE WHEN jsonb_typeof(value_json->'lease_until') = 'number' THEN (value_json->'lease_until')::double precision END) ASC
             LIMIT 1`,
            [orgId, txNowSec, skippedPairs],
          );
          const dueVal = nextDueRes.rows[0]?.next_val;
          const leaseVal = nextLeaseRes.rows[0]?.next_val;
          const candidates = [dueVal, leaseVal].filter(
            (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > txNowSec,
          );
          const minNext = candidates.length > 0 ? Math.min(...candidates) : null;
          const fallbackDelay = skippedPairs.length > 0 ? CALLBACK_DECRYPT_RETRY_SEC * 1000 : null;
          const computedDelay =
            minNext !== null
              ? Math.max(10, Math.round((minNext - txNowSec) * 1000))
              : null;
          return {
            kind: 'empty' as const,
            nextDelayMs:
              computedDelay !== null && fallbackDelay !== null
                ? Math.min(computedDelay, fallbackDelay)
                : computedDelay ?? fallbackDelay,
          };
        }
        const item = parseOutboxItem(row.value_json);
        if (!item) {
          await client.query('DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2', [AGENT_CALLBACK_OUTBOX_NAMESPACE, row.key]);
          return { kind: 'continue' as const };
        }
        const alreadySent = await client.query<{ dedupe_key: string }>(
          'SELECT dedupe_key FROM fl_dedupe_keys WHERE scope=$1 AND dedupe_key=$2 AND (expires_at IS NULL OR expires_at > clock_timestamp())',
          [AGENT_CALLBACK_DEDUPE_SCOPE, item.dedupe_key],
        );
        if (alreadySent.rows[0]) {
          await client.query('DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2', [AGENT_CALLBACK_OUTBOX_NAMESPACE, row.key]);
          return { kind: 'continue' as const };
        }
        if (item.attempts >= MAX_CALLBACK_ATTEMPTS) {
          await settleOutboxItemInTx(
            client,
            orgId,
            row.key,
            item,
            { callback_id: item.callback_id, event: item.event, failed: true, attempts: item.attempts },
            txNowSec,
          );
          return { kind: 'continue' as const };
        }
        const cbRes = await client.query<{ value_json: unknown }>(
          'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2',
          [AGENT_CALLBACKS_NAMESPACE, item.callback_id],
        );
        const cb = parseStoredAgentCallback(cbRes.rows[0]?.value_json);
        if (
          !cb ||
          cb.version !== item.callback_version ||
          !cb.events.includes(item.event) ||
          (cb.flow_slug !== null && cb.flow_slug !== item.payload_snapshot.flow_slug) ||
          !parseAndValidateCallbackUrl(cb.url).ok
        ) {
          await settleOutboxItemInTx(
            client,
            orgId,
            row.key,
            item,
            { callback_id: item.callback_id, event: item.event, dropped: true },
            txNowSec,
          );
          return { kind: 'continue' as const };
        }
        const built = buildSignedCallbackDeliveryFromSnapshot(
          cb,
          opts.keyring,
          orgId,
          item.event,
          item.payload_snapshot,
          Math.floor(txNowSec),
          item.delivery_id,
        );
        if (!built.ok) {
          if (built.reason === 'secret_decrypt_failed') {
            reportError(new Error(`callback_secret_decrypt_failed:${item.callback_id}`), 'decrypt');
            markUndecryptable(orgId, item.callback_id, item.callback_version, txNowSec);
            return { kind: 'continue' as const };
          }
          await settleOutboxItemInTx(
            client,
            orgId,
            row.key,
            item,
            { callback_id: item.callback_id, event: item.event, dropped: true },
            txNowSec,
          );
          return { kind: 'continue' as const };
        }
        if (opts.shutdownSignal?.aborted) return { kind: 'empty' as const, nextDelayMs: null };
        const leaseOwner = randomUUID();
        let claimNowSec: number;
        if (opts.nowSec) {
          claimNowSec = opts.nowSec();
        } else {
          const leaseClk = await client.query<{ now_sec: number }>(
            'SELECT EXTRACT(EPOCH FROM clock_timestamp())::double precision AS now_sec',
          );
          claimNowSec = leaseClk.rows[0]?.now_sec ?? Date.now() / 1000;
        }
        const leased: AgentCallbackOutboxItem = {
          ...item,
          attempts: item.attempts + 1,
          lease_until: claimNowSec + CALLBACK_LEASE_SECONDS,
          lease_owner: leaseOwner,
        };
        await client.query(
          'UPDATE fl_state_kv SET value_json=$3,updated_at=now() WHERE namespace=$1 AND key=$2',
          [AGENT_CALLBACK_OUTBOX_NAMESPACE, row.key, JSON.stringify(leased)],
        );
        return { kind: 'send' as const, key: row.key, leaseOwner, item: leased, delivery: built.delivery };
      });
      if (claimed.kind === 'busy' || claimed.kind === 'empty') {
        if (claimed.nextDelayMs !== null && !opts.shutdownSignal?.aborted) {
          scheduleOrgRetryTimer(orgId, claimed.nextDelayMs);
        }
        return;
      }
      if (claimed.kind === 'continue') {
        more = true;
        return;
      }
      more = true;
      const sender = opts.callbackSender ?? ((delivery: AgentCallbackDelivery) => sendSignedCallbackHttps(delivery, opts.callbackDnsLookup));
      let delivered = false;
      try {
        await sender(claimed.delivery);
        delivered = true;
      } catch (err) {
        const retryable = isRetryableCallbackError(err) && claimed.item.attempts < MAX_CALLBACK_ATTEMPTS;
        if (retryable) {
          const delayMs = computeCallbackRetryDelayMs(claimed.item.attempts, opts.callbackRetryBaseMs);
          const updated = await withOrgTx(opts.pool, orgId, async client => {
            let dbNowSec: number;
            if (opts.nowSec) {
              dbNowSec = opts.nowSec();
            } else {
              const clk = await client.query<{ now_sec: number }>(
                'SELECT EXTRACT(EPOCH FROM clock_timestamp())::double precision AS now_sec',
              );
              dbNowSec = clk.rows[0]?.now_sec ?? Date.now() / 1000;
            }
            const nextItem: AgentCallbackOutboxItem = {
              ...claimed.item,
              lease_until: 0,
              lease_owner: null,
              next_attempt_at: dbNowSec + delayMs / 1000,
            };
            return client.query<{ key: string }>(
              "UPDATE fl_state_kv SET value_json=$4,updated_at=now() WHERE namespace=$1 AND key=$2 AND value_json->>'lease_owner'=$3 RETURNING key",
              [AGENT_CALLBACK_OUTBOX_NAMESPACE, claimed.key, claimed.leaseOwner, JSON.stringify(nextItem)],
            );
          });
          if (updated.rows[0] && !opts.shutdownSignal?.aborted) {
            scheduleOrgRetryTimer(orgId, delayMs);
          }
        } else {
          await withOrgTx(opts.pool, orgId, async client => {
            let dbNowSec: number;
            if (opts.nowSec) {
              dbNowSec = opts.nowSec();
            } else {
              const clk = await client.query<{ now_sec: number }>(
                'SELECT EXTRACT(EPOCH FROM clock_timestamp())::double precision AS now_sec',
              );
              dbNowSec = clk.rows[0]?.now_sec ?? Date.now() / 1000;
            }
            return settleOutboxItemInTx(
              client,
              orgId,
              claimed.key,
              claimed.item,
              { callback_id: claimed.item.callback_id, event: claimed.item.event, failed: true, attempts: claimed.item.attempts },
              dbNowSec,
              claimed.leaseOwner,
            );
          });
        }
      }
      if (delivered) {
        const settleDelivered = async () => {
          const doneNowSec = nowSec();
          await withOrgTx(opts.pool, orgId, client =>
            settleOutboxItemInTx(
              client,
              orgId,
              claimed.key,
              claimed.item,
              {
                callback_id: claimed.item.callback_id,
                event: claimed.item.event,
                attempts: claimed.item.attempts,
                payload_sha256: callbackPayloadSha256(claimed.delivery.payload),
              },
              doneNowSec,
              claimed.leaseOwner,
            ),
          );
        };
        try {
          await settleDelivered();
        } catch (firstErr) {
          try {
            await settleDelivered();
          } catch (settleErr) {
            reportError(settleErr ?? firstErr, 'settle_delivered');
          }
        }
      }
    } catch (error) {
      reportError(error, 'dispatch_job');
      return;
    } finally {
      globalInFlight = Math.max(0, globalInFlight - 1);
      const curOrg = (orgInFlight.get(orgId) ?? 1) - 1;
      if (curOrg <= 0) orgInFlight.delete(orgId);
      else orgInFlight.set(orgId, curOrg);
      if (more && !opts.shutdownSignal?.aborted) pendingOrgs.add(orgId);
      pumpQueue();
    }
  };

  const pumpQueue = (): void => {
    if (opts.shutdownSignal?.aborted) {
      pendingOrgs.clear();
      return;
    }
    while (globalInFlight < MAX_IN_FLIGHT_CALLBACKS && pendingOrgs.size > 0) {
      let pickedOrg: string | null = null;
      for (const candidateOrg of pendingOrgs) {
        if ((orgInFlight.get(candidateOrg) ?? 0) < MAX_IN_FLIGHT_CALLBACKS_PER_ORG) {
          pickedOrg = candidateOrg;
          break;
        }
      }
      if (!pickedOrg) break;
      pendingOrgs.delete(pickedOrg);
      globalInFlight += 1;
      orgInFlight.set(pickedOrg, (orgInFlight.get(pickedOrg) ?? 0) + 1);
      void trackTask(runOneJob(pickedOrg));
    }
  };

  const triggerDrain = (orgId: string): void => {
    if (opts.shutdownSignal?.aborted || !isAllowedOrg(orgId)) return;
    pendingOrgs.add(orgId);
    pumpQueue();
  };

  const scheduleDispatch = (orgId: string, runRecordId: string): void => {
    if (opts.shutdownSignal?.aborted || !isAllowedOrg(orgId)) return;
    void trackTask((async () => {
      const atSec = nowSec();
      const enqueued = await withOrgTx(opts.pool, orgId, client =>
        safeEnqueueInTx(client, orgId, [runRecordId], atSec),
      );
      if (enqueued > 0 || knownOrgs.has(orgId)) {
        triggerDrain(orgId);
      }
    })().catch(error => reportError(error, 'schedule_dispatch')));
  };

  const runSweepCycle = async (): Promise<void> => {
    if (sweepRunning || opts.shutdownSignal?.aborted) return;
    sweepRunning = true;
    const cycle = (async () => {
      try {
        const orgs = await discoverRegistryOrgs();
        if (orgs.length === 0 || opts.shutdownSignal?.aborted) return;
        const atSec = nowSec();
        let cursor = 0;
        const worker = async () => {
          while (cursor < orgs.length && !opts.shutdownSignal?.aborted) {
            const orgId = orgs[cursor++]!;
            if (activeOrgSweeps.has(orgId)) continue;
            activeOrgSweeps.add(orgId);
            try {
              const res = await withOrgTx(opts.pool, orgId, client =>
                reconcileOrgTransitionsInTx(client, orgId, atSec),
              );
              if (res.unregistered) {
                knownOrgs.delete(orgId);
                continue;
              }
              if (opts.shutdownSignal?.aborted) break;
              if (res.hasDueOutbox) triggerDrain(orgId);
              else if (res.nextRetryDelayMs !== null) scheduleOrgRetryTimer(orgId, res.nextRetryDelayMs);
            } catch (error) {
              reportError(error, 'sweep_org');
            } finally {
              activeOrgSweeps.delete(orgId);
            }
          }
        };
        const workerCount = Math.min(SWEEP_MAX_CONCURRENT_ORGS, orgs.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      } finally {
        sweepRunning = false;
      }
    })();
    await trackTask(cycle);
  };

  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  if (opts.callbackSweepIntervalMs > 0 && typeof opts.pool?.connect === 'function' && !opts.shutdownSignal?.aborted) {
    const initialDelayMs = opts.callbackSweepIntervalMs < 1_000 ? Math.min(25, opts.callbackSweepIntervalMs) : opts.callbackSweepIntervalMs;
    startupTimer = setTimeout(() => { void runSweepCycle(); }, initialDelayMs);
    startupTimer.unref?.();
    sweepTimer = setInterval(() => { void runSweepCycle(); }, opts.callbackSweepIntervalMs);
    sweepTimer.unref?.();
  }
  opts.shutdownSignal?.addEventListener('abort', () => {
    if (startupTimer) clearTimeout(startupTimer);
    if (sweepTimer) clearInterval(sweepTimer);
    pendingOrgs.clear();
    for (const entry of orgRetryTimers.values()) clearTimeout(entry.timer);
    orgRetryTimers.clear();
  }, { once: true });

  return {
    nowSec,
    trackOrg,
    isTrackedOrg,
    safeEnqueueInTx,
    triggerDrain,
    scheduleDispatch,
    drainInFlight,
  };
}
