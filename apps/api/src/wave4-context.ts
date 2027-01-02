import type { Context, Hono } from 'hono';
import type { Pool, PoolClient } from 'pg';
import type { FlowValidatorPort } from '@archwayai/flows-config';
import type { AuthIdentity } from './auth.js';
import type { CallbackDnsLookup } from './agent-callbacks.js';
import type { QuotaExceededError } from './governance.js';
import type { WorkflowStarter } from './starter-http.js';

export type JsonObject = Record<string, unknown>;
export type Wave4Env = { Variables: { identity: AuthIdentity } };
export type Wave4App = Hono<Wave4Env>;
export type Wave4RouteContext = Context<Wave4Env>;
export type Wave4RateClass = 'connections' | 'trigger' | 'webhook' | 'form' | 'chat' | 'preauth' | 'blobs' | 'read';

export const CONNECT_BINDINGS_NAMESPACE = '_connect_bindings';
export const RECENT_EVENTS_NAMESPACE = '_recent_events';
export const VENDOR_WEBHOOKS_NAMESPACE = '_vendor_webhooks';
export const VENDOR_WEBHOOK_SECRETS_NAMESPACE = 'vendor:webhook_secrets';
export const VENDOR_WEBHOOK_LEASES_NAMESPACE = 'vendor:webhook_leases';
export const REPLAY_SEEDS_NAMESPACE = '_replay_seeds';
export const GDPR_PENDING_BLOB_DELETES_NAMESPACE = 'gdpr_pending_blob_deletes';
export const WAVE4_RESERVED_NAMESPACES: ReadonlySet<string> = new Set([
  CONNECT_BINDINGS_NAMESPACE,
  RECENT_EVENTS_NAMESPACE,
  VENDOR_WEBHOOKS_NAMESPACE,
  VENDOR_WEBHOOK_SECRETS_NAMESPACE,
  VENDOR_WEBHOOK_LEASES_NAMESPACE,
  GDPR_PENDING_BLOB_DELETES_NAMESPACE,
]);

export const CHILD_SUBFLOW_RUN_NAMESPACE = '_child_subflow_run';
export const SYNC_OUTPUT_VALIDATION_NAMESPACE = '_sync_output_validation';
export const ACTIVE_RUN_STATUSES = ['pending', 'queued', 'running', 'waiting', 'waiting_approval'] as const;
export const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'start_failed']);
export const SLUG_RE = /^[a-z][a-z0-9-]{1,62}$/;
export const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const SAFE_RESOURCE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export const replayWorkflowPrefix = (orgId: string, flowSlug: string, runRecordId: string): string => `${orgId}:${flowSlug}:replay:${runRecordId}:`;

export function toIsoTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : typeof value === 'string' || typeof value === 'number' ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
}

export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function readJsonObject(request: Request): Promise<JsonObject | null> {
  try {
    const text = await request.text();
    const parsed: unknown = text.trim() ? JSON.parse(text) : {};
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface ShopifyBridgeCaller {
  readonly orgId: string;
  readonly shopDomain: string;
  readonly shopId: string;
  readonly orgDerivedFromShop: boolean;
}

export interface UnlinkedShopifyShop {
  readonly orgId: null;
  readonly shopDomain: string;
  readonly shopId: string;
}

export interface ConnectionsDispatchResult {
  readonly started: ReadonlyArray<{ flow_slug: string; workflow_id: string; run_id: string }>;
  readonly duplicates: ReadonlyArray<{ flow_slug: string; workflow_id: string }>;
  readonly failures: ReadonlyArray<{ flow_slug: string; workflow_id: string; error: string }>;
  readonly conflicts: ReadonlyArray<{ flow_slug: string; workflow_id: string; error: string }>;
  readonly skipped: ReadonlyArray<{ flow_slug: string; reason: 'reentry_blocked'; entity_key: string }>;
  readonly quotaFailure: QuotaExceededError | null;
}

export interface ReplayRunResult {
  readonly kind: string;
  readonly workflowId?: string;
  readonly runId?: string;
  readonly runRecordId?: string;
  readonly status?: string;
}

export interface RunStartPrimitives {
  readonly workflowStarter: WorkflowStarter;
  readonly nowSec: () => number;
  readonly withOrgCommitTx: <T>(orgId: string, fn: (client: PoolClient) => Promise<T>) => Promise<T>;
  readonly consumeQuota: (client: PoolClient, orgId: string, nowSec: number, excludeRunId: string) => Promise<unknown>;
  readonly resolveSubflowSnapshots: (client: PoolClient, definition: JsonObject) => Promise<Record<string, JsonObject>>;
  readonly hasStrictHttpV1Marker: (client: PoolClient, versionId: string) => Promise<boolean>;
  readonly resolveStrictHttpV1: (definition: JsonObject, subflows: Record<string, JsonObject>, publishedAt: unknown, strictMarker: boolean) => boolean;
  readonly markRunStarted: (client: PoolClient, runRecordId: string, runId: string, attemptRunId: string) => Promise<void>;
  readonly markRunStartFailedAndRefund: (client: PoolClient, orgId: string, runRecordId: string, attemptRunId: string, summary: string, nowSec: number) => Promise<boolean>;
  readonly markRunUncertainStart: (client: PoolClient, runRecordId: string, attemptRunId: string) => Promise<void>;
  readonly markRunConfirmedStartedUnrecorded: (client: PoolClient, runRecordId: string, attemptRunId: string) => Promise<void>;
  readonly isConfirmedNotStarted: (error: unknown) => boolean;
  readonly isConfirmedStarted: (error: unknown) => boolean;
  readonly isWorkflowAlreadyExists: (error: unknown) => boolean;
  readonly isQuotaExceeded: (error: unknown) => error is QuotaExceededError;
  readonly personKey: (event: JsonObject) => string | undefined;
  readonly cancelOnWithdrawal: (definition: JsonObject) => boolean;
}

export interface BackfillPreview {
  readonly workflowIds: ReadonlySet<string>;
  readonly reentryUntilSec: ReadonlyMap<string, number | null>;
}

export interface PreviewReservation {
  readonly key: string;
  readonly expiresAtSec: number | null;
}

export interface StartFlowRunInput {
  readonly orgId: string;
  readonly flowSlug: string;
  readonly workflowId: string;
  readonly triggerEventId: string;
  readonly event: JsonObject;
  readonly expectedTriggerKind?: string;
  readonly preview?: BackfillPreview;
}

export type StartFlowRunOutcome =
  | { readonly kind: 'started'; readonly runRecordId: string; readonly workflowId: string; readonly runId: string }
  | { readonly kind: 'would_start'; readonly workflowId: string; readonly reservation?: PreviewReservation }
  | { readonly kind: 'duplicate'; readonly workflowId: string }
  | { readonly kind: 'reentry_blocked'; readonly entityKey: string }
  | { readonly kind: 'filtered' }
  | { readonly kind: 'inactive' }
  | { readonly kind: 'quota_exceeded'; readonly error: QuotaExceededError }
  | { readonly kind: 'start_failed'; readonly error: string }
  | { readonly kind: 'start_uncertain'; readonly workflowId: string; readonly runRecordId: string };

export interface Wave4Context {
  readonly app: Wave4App;
  readonly pool: Pool;
  readonly workflowStarter: WorkflowStarter;
  readonly validator: FlowValidatorPort;
  readonly internalAuthSecrets: readonly string[];
  readonly blobDir: string | null;
  readonly allowLoopbackConnectBindings?: boolean;
  readonly allowEnvVendorSecrets?: boolean;
  readonly dnsLookup?: CallbackDnsLookup;
  readonly probeFetch?: typeof fetch;
  readonly nowSec: () => number;
  readonly rateLimit: (routeClass: Wave4RateClass, key: string) => Response | null;
  readonly preAuthClientKey: (c: Wave4RouteContext) => string;
  readonly authenticateShopifyBridge: (c: Wave4RouteContext, rawBody: Uint8Array) => Promise<ShopifyBridgeCaller | Response>;
  readonly authenticateShopifyCompliance: (c: Wave4RouteContext, rawBody: Uint8Array) => Promise<ShopifyBridgeCaller | UnlinkedShopifyShop | Response>;
  readonly dispatchConnectionsEvent: (orgId: string, event: JsonObject) => Promise<ConnectionsDispatchResult>;
  readonly signalWithdrawal: (orgId: string, personKey: string, eventId: string, reason?: string) => Promise<string[]>;
  readonly replayRun: (identity: AuthIdentity, runId: string, fromNodeId: string, idempotencyKey: string) => Promise<ReplayRunResult>;
  readonly startFlowRun: (input: StartFlowRunInput) => Promise<StartFlowRunOutcome>;
  readonly notifyRunUpdate: (orgId: string, runRecordId: string) => void;
  readonly resolveWebhookSecret: (ref: string, orgId: string) => Promise<string | null>;
  readonly invalidateLiveTools: (orgId: string, profileSlug: string) => void;
}
