import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Pool, PoolClient } from 'pg';
import { lookupSubscriptionByTokenHash, withOrgTx } from '@archwayai/flows-db';
import {
  DEFAULT_CHAT_MAX_MESSAGE_BYTES,
  PureTsFlowValidator, canonicalDigest, canonicalizeJson, sha256Hex, evaluateFilter,
  exportFlowsConfig, findSchemaPatternIssue, formatSchemaPatternIssue, importN8nWorkflow, parseKernelExpr, planApply, scanRawSecrets, simulateFlowDryRun, simulateSingleStep, SECRET_REF_RE, validateFlowDefinition,
  WEBHOOK_PROVIDERS, getWebhookProvider,
} from '@archwayai/flows-config';
import type { FlowDefinition, FlowValidatorPort, FlowsConfigResources, ToolSchemaPinDescriptor } from '@archwayai/flows-config';
import * as flowsExtensions from '@archwayai/flows-extensions';
import {
  AgentCoordinationError,
  COPILOT_PROFILE_RE,
  TOP25_STARTER_TEMPLATES,
  McpControlPlaneError,
  PROVENANCE_MAX_CALLBACKS,
  PROVENANCE_MAX_STEPS,
  buildRunProvenanceBundle,
  collectFlowDefinitionNodes,
  collectScopedFlowNodes,
  computeToolDigest,
  createAgentHandoffEnvelope,
  createEstateExtensionRegistry,
  hasUnsafeControlPlaneOutput,
  verifyAgentHandoffEnvelope,
  deriveFlowToolAnnotations,
  exportTop25ConnectTools,
  flowToMcpToolDescriptor,
  getShopifyRecipe,
  SHOPIFY_RECIPE_CATALOG,
  SHOPIFY_RECIPE_SLUG_RE,
  verifyShopifyFlowsBridgeSignature,
  generateSchemaLockedFlowDraft,
  handleAgentMcpJsonRpc,
  handleControlPlaneMcpJsonRpc,
  handleFlowMcpJsonRpc,
  hasMintedFlowsCredential,
  inferJsonSchemaFromSamples,
  isValidCopilotConnectTool,
  listTop25Connectors,
  matchesJsonSchema,
  validateJsonSchema,
  verifyRunProvenanceBundle,
  type AgentHandoffEnvelope,
  type ConnectorCategory,
  type ConsoleAuthSuccess,
  type ControlPlaneHandoffArgs,
  type ControlPlaneHandoffReplyChannel,
  type ControlPlaneMcpHandlers,
  type CopilotProvider,
  type ExtensionRegistry,
  type FlowInvokeOptions,
  type JsonSchema,
  type ObservedSchemaEntry,
  type PinnedConnectToolDescriptor,
  type ProvenanceCallbackInput,
  type ProvenanceReplayAuditInput,
  type ProvenanceSigningKey,
  type PublishedFlowRecord,
  type RunProvenanceBundle,
  type ShopifyRecipe,
} from '@archwayai/flows-extensions';
import { bearer } from './auth.js';
import { isTenantOrgId } from './tenant-org-id.js';
import type { AuthIdentity, AuthResolver } from './auth.js';
import {
  deriveOrgInternalKey,
  signInternalOrgRequest,
  signInternalRequest,
  signWebhookBody,
  verifyInternalOrgSignature,
  verifyInternalSignature,
  verifyWebhookSignature,
  verifyWebhookSignatureDetailed,
} from './webhook-signature.js';
import {
  parseJsonPreservingUnsafeIds,
  resolveTriggerWebhookProvider,
  verifyProviderWebhook,
  type ProviderWebhookInput,
  type ProviderWebhookVerification,
} from './webhook-providers.js';
import {
  InMemoryBlobStore,
  LocalDiskBlobStore,
  MAX_BLOB_BYTES,
  decodeStrictBase64Blob,
  isValidBlobDigest,
  type BlobRef,
  type BlobRefEnvelope,
  type BlobStorePort,
} from './blobs.js';
import {
  AGENT_CALLBACK_APPROVAL_TS_NAMESPACE,
  AGENT_CALLBACK_CURSOR_NAMESPACE,
  AGENT_CALLBACKS_NAMESPACE,
  AGENT_CALLBACK_EVENTS,
  AGENT_CALLBACK_OUTBOX_NAMESPACE,
  AGENT_CALLBACK_PENDING_TX_NAMESPACE,
  MAX_CALLBACKS_PER_ORG,
  SYSTEM_CALLBACK_REGISTRY_NAMESPACE,
  buildCallbackKeyring,
  containsMintedFlowsCredential,
  encryptCallbackSecret,
  generateCallbackSigningSecret,
  isValidCallbackEvent,
  parseAndValidateCallbackUrl,
  resolveAndAssertPublicAddresses,
  toPublicAgentCallback,
  type AgentCallbackDelivery,
  type AgentCallbackEvent,
  type CallbackDnsLookup,
  type CallbackKeyring,
  type CallbackSender,
  type StoredAgentCallback,
} from './agent-callbacks.js';
import {
  AGENT_CALLBACK_DEDUPE_SCOPE,
  acquireCallbackRegistryLockInTx,
  createAgentCallbackDispatcher,
  parseStoredAgentCallback,
  upsertOrgInCallbackRegistryInTx,
} from './agent-callback-dispatcher.js';
import { TenantRateLimiter } from './rate-limit.js';
import { REPLAY_SEEDS_NAMESPACE, WAVE4_RESERVED_NAMESPACES, replayWorkflowPrefix, type Wave4Context } from './wave4-context.js';
import { claimReentry, registerWave4AnalyticsRoutes, releaseReentry } from './wave4-analytics.js';
import { findPublishAccountFindings, registerWave4ConnectBindingRoutes } from './wave4-connect-bindings.js';
import { GDPR_RUN_REDACTED_OUTPUT, isGdprRedactedRun, registerWave4ShopifyRoutes } from './wave4-shopify-ingress.js';
import { EMAIL_INGRESS_MAX_BODY_BYTES, WAVE4_BLOB_UPLOAD_MAX_BYTES, registerWave4BlobAndEmailRoutes } from './wave4-blobs-email.js';
import { registerWave4RunOpsRoutes } from './wave4-run-ops.js';
import { registerWave4AgentOpsRoutes } from './wave4-agent-ops.js';
import { createVendorWebhookLifecycle, registerWave4VendorWebhookRoutes, type VendorCredentialResolver, type VendorWebhookLifecycleOutcome, type VendorWebhookStatusView, type WebhookSecretDeleter, type WebhookSecretStore } from './wave4-vendor-webhooks.js';
import { createFlowRunStarter } from './wave4-run-start.js';
import { resolveClientKey, type TrustedProxyHeader } from './client-address.js';
import { LinkLimitExceededError, acquireLinkLock, effectiveLinkLimits, enforceLinkLimits, readLinkLimits, releaseLinkUsage, validateLinkLimitsUpdate, writeLinkLimits, type LinkUsageTarget } from './link-limits.js';
import {
  DEFAULT_ORG_QUOTA,
  QuotaExceededError,
  acquireQuotaLock,
  canAdminWrite,
  canAuthor,
  canExportAudit,
  canRead,
  chargeRunMetersLocked,
  consumeRunQuota,
  consumeRunQuotaBatch,
  decodeAuditCursor,
  formatAuditNdjson,
  isValidRfc3339,
  queryAuditLog,
  readOrgQuota,
  readUsageSummary,
  reapStalePendingRunsReturningIds,
  recordAuditEvent,
  recordStepUsage,
  refundRunQuota,
  refundRunQuotaBatch,
  validateQuotaUpdate,
  type OrgQuota,
} from './governance.js';
export { TenantRateLimiter, type TenantRateLimiterOptions, type RateLimitDecision } from './rate-limit.js';
export {
  DIRECT_CLIENT_KEY,
  FORWARDED_CLIENT_HEADER,
  FORWARDED_CLIENT_SIGNATURE_HEADER,
  TRUSTED_PROXY_HEADERS,
  normalizeClientAddress,
  parseForwardedClientSecrets,
  parseTrustedProxyHeader,
  parseTrustedProxyHops,
  resolveClientKey,
  signForwardedClient,
  type TrustedProxyHeader,
} from './client-address.js';
export { DEFAULT_LINK_LIMITS, effectiveLinkLimits, type LinkLimits } from './link-limits.js';
export { DEFAULT_ORG_QUOTA, HARD_MAX_QUOTA, QuotaExceededError, type OrgQuota, type QuotaMetric } from './governance.js';
import {
  findUnresolvedMigrationBlockers,
  findUnresolvedMigrationBlockersInConfigFlows,
  findUnresolvedMigrationPlaceholders,
  unresolvedMigrationBlockersResponse,
  type MigrationBlocker,
  type MigrationBlockerFinding,
  type MigrationBlockerKind,
  type MigrationBlockerScope,
  type MigrationPlaceholderFinding,
  type UnresolvedMigrationBlockersResponse,
  type UnresolvedMigrationBlockersResult,
} from './migration-blockers.js';
export {
  findUnresolvedMigrationBlockers,
  findUnresolvedMigrationPlaceholders,
  unresolvedMigrationBlockersResponse,
  type MigrationBlocker,
  type MigrationBlockerFinding,
  type MigrationBlockerKind,
  type MigrationBlockerScope,
  type MigrationPlaceholderFinding,
  type UnresolvedMigrationBlockersResponse,
  type UnresolvedMigrationBlockersResult,
};
import {
  DEFAULT_API_CODE_EVALUATOR_MAX_OUTPUT_BYTES,
  DEFAULT_API_CODE_EVALUATOR_TIMEOUT_MS,
  createApiBoundedCodeEvaluator,
  isEvaluableSimulationCodeNode,
  type ApiBoundedCodeEvaluatorOptions,
  type SimulationCodeEvaluator,
} from './simulation-code-evaluator.js';
export {
  DEFAULT_API_CODE_EVALUATOR_MAX_OUTPUT_BYTES,
  DEFAULT_API_CODE_EVALUATOR_TIMEOUT_MS,
  createApiBoundedCodeEvaluator,
  type ApiBoundedCodeEvaluatorOptions,
  type SimulationCodeEvaluator,
};
import {
  ALLOWED_RECONCILIATION_CATEGORIES,
  RECONCILIATION_EXTERNAL_STEP_TYPES,
  RECONCILIATION_INTERNAL_STEP_TYPES,
  LIVE_STEPS_NAMESPACE,
  RECONCILIATION_RESOLUTIONS_NAMESPACE,
  SIMULATED_STEPS_NAMESPACE,
  STEP_CHILD_PROVENANCE_NAMESPACE,
  classifyPersistedStepProvenance,
  collectDefinitionGraphFacts,
  computeRunHasSimulatedSteps,
  decodeReconciliationCursor,
  encodeReconciliationCursor,
  extractLiveStepIds,
  extractSimulatedStepIds,
  extractStepChildProvenanceMap,
  issueMatchesRequestedStepId,
  liveStepOutputSql,
  normalizeStepRow,
  parseReconciliationResolutions,
  parseStepChildProvenance,
  type DefinitionGraphFacts,
  paymentReconciliationStepSql,
  resolveDefinitionStepScope,
  runHasActiveFinancialIssue,
  runHasReconciliationAttention,
  selectRunTimestampIso,
  simulatedStepOutputSql,
  stepHasSimulatedEvidence,
  summarizeRunReconciliation,
  type StepChildProvenance,
  type PersistedStepProvenance,
  type PersistedStepProvenanceInput,
  type ReconciliationCursor,
  type ReconciliationIssueCategory,
  type ReconciliationPriority,
  type RunReconciliationIssueItem,
  type RunReconciliationItemResolution,
  type RunReconciliationResolution,
  type RunReconciliationSummary,
  type StoredReconciliationIssueResolution,
  type StoredReconciliationResolutionMapV2,
} from './reconciliation.js';
export {
  LIVE_STEPS_NAMESPACE,
  classifyPersistedStepProvenance,
  computeRunHasSimulatedSteps,
  runHasActiveFinancialIssue,
  runHasReconciliationAttention,
  stepHasSimulatedEvidence,
  summarizeRunReconciliation,
  type PersistedStepProvenance,
  type PersistedStepProvenanceInput,
  type ReconciliationIssueCategory,
  type RunReconciliationIssueItem,
  type RunReconciliationItemResolution,
  type RunReconciliationResolution,
  type RunReconciliationSummary,
  type StoredReconciliationIssueResolution,
};

import {
  HttpWorkflowStarter,
  WorkflowBridgeError,
  definitionRequiresV2Bridge,
  extractDiscoveryRuntimeMode,
  type DiscoveryRuntimeModeMetadata,
  type HttpWorkflowStarterOptions,
} from './starter-http.js';
import {
  buildFlowsAgentCard,
  buildFlowsLlmsTxt,
  buildFlowsOpenApiSpec,
  resolveDiscoveryBaseUrl,
} from './agent-discovery.js';
export {
  DEFAULT_DISCOVERY_BASE_URL,
  FLOWS_API_VERSION,
  MCP_DISCOVERY_PROTOCOL_VERSION,
  buildFlowsAgentCard,
  buildFlowsLlmsTxt,
  buildFlowsOpenApiSpec,
  resolveDiscoveryBaseUrl,
} from './agent-discovery.js';
export { HttpWorkflowStarter, WorkflowBridgeError, type HttpWorkflowStarterOptions };
export {
  buildFlowAuditReport,
  claimReentry,
  computeTriggerAnomaly,
  deriveReentryEntityKey,
  findFlowOverlaps,
  parseWindowDays,
  type OverlapSubscription,
  type ReentryDecision,
  type TriggerAnomaly,
} from './wave4-analytics.js';
export {
  parseConnectBindingInput,
  probeConnectBindingHealth,
  validateConnectBindingUrl,
  type ConnectBindingValidationOptions,
  type StoredConnectBinding,
} from './wave4-connect-bindings.js';
export {
  DEFAULT_SHOPIFY_LOW_INVENTORY_THRESHOLD,
  SHOPIFY_TOPIC_EVENT_NAMES,
  normalizeShopifyEventPayload,
  resolveShopifyEventName,
  scrubEventPayload,
  stripRawCredentials,
} from './wave4-shopify-ingress.js';
export {
  SHOPIFY_ADMIN_API_VERSION,
  VENDOR_WEBHOOK_ADAPTERS,
  VENDOR_WEBHOOK_VENDORS,
  VendorWebhookError,
  createVendorWebhookLifecycle,
  deleteWebhook,
  ensureWebhook,
  listRemoteVendorWebhooks,
  listVendorWebhooks,
  toShopifyGraphqlTopic,
  type EnsureVendorWebhookInput,
  type EnsureVendorWebhookResult,
  type RemoteVendorWebhookEntry,
  type VendorCredential,
  type VendorCredentialRequest,
  type VendorCredentialResolver,
  type VendorWebhookAdapter,
  type VendorWebhookCleanupOutcome,
  type VendorWebhookLifecycle,
  type VendorWebhookLifecycleOutcome,
  type VendorWebhookSecretResolver,
  type VendorWebhookTrackedEndpoint,
  type VendorWebhookLifecycleStatus,
  type VendorWebhookState,
  type VendorWebhookStatusView,
  type VendorWebhookVendor,
  type WebhookSecretDeleter,
  type WebhookSecretStore,
  type WebhookSecretStoreRequest,
} from './wave4-vendor-webhooks.js';
export {
  VENDOR_CREDENTIAL_ENV_RE,
  VENDOR_WEBHOOK_SECRET_REF_PREFIX,
  createVendorWebhookRuntime,
  type VendorWebhookRuntime,
  type VendorWebhookRuntimeOptions,
} from './vendor-webhook-runtime.js';
export { matchesAddressPattern, putOrgBlob, readOrgBlob, senderAllowed } from './wave4-blobs-email.js';
export { createStaticTokenAuthResolver, createConsoleJwtAuthResolver } from './auth.js';
export {
  deriveOrgInternalKey,
  signInternalOrgRequest,
  signInternalRequest,
  signWebhookBody,
  verifyInternalOrgSignature,
  verifyInternalSignature,
  verifyWebhookSignature,
} from './webhook-signature.js';
export {
  parseJsonPreservingUnsafeIds,
  resolveTriggerWebhookProvider,
  verifyProviderWebhook,
  type ProviderWebhookInput,
  type ProviderWebhookVerification,
} from './webhook-providers.js';
export {
  InMemoryBlobStore,
  LocalDiskBlobStore,
  MAX_BLOB_BYTES,
  computeBlobRef,
  decodeStrictBase64Blob,
  isValidBlobDigest,
  type BlobRef,
  type BlobRefEnvelope,
  type BlobStorePort,
} from './blobs.js';
export {
  AGENT_CALLBACK_EVENTS,
  CallbackDeliveryError,
  isPublicIpAddress,
  parseAndValidateCallbackUrl,
  sendSignedCallbackHttps,
  signCallbackPayload,
  type AgentCallbackDelivery,
  type AgentCallbackEvent,
  type CallbackDnsLookup,
  type CallbackSender,
} from './agent-callbacks.js';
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
  readonly strictHttpV1?: boolean;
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
export interface EventSignalRequest {
  readonly workflowId: string;
  readonly orgId: string;
  readonly eventName: string;
  readonly eventId?: string;
  readonly correlationKey?: string;
  readonly payload: Record<string, unknown>;
}
export interface DiscoveredConnectTool {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown> | boolean;
  readonly outputSchema?: Record<string, unknown>;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
  readonly schemaHash: string;
}
export interface ConnectToolsDiscoveryResult {
  readonly liveAvailable: boolean;
  readonly tools: readonly DiscoveredConnectTool[];
  readonly skippedCount: number;
  readonly truncated: boolean;
  readonly reason?: string;
  readonly demoMode?: boolean;
  readonly runtimeMode?: 'demo' | 'live' | string;
}
export interface WorkflowStarter {
  signalDecision?(req: DecisionSignalRequest): Promise<void>;
  signalEvent?(req: EventSignalRequest): Promise<void>;
  startWorkflow(req: StartWorkflowRequest): Promise<StartWorkflowResult>;
  syncSchedule?(req: SyncScheduleRequest): Promise<void>;
  deleteSchedule?(orgId: string, scheduleId: string): Promise<void>;
  signalConsentWithdrawal?(req: ConsentWithdrawalSignalRequest): Promise<void>;
  startSyncWebhook?(req: StartWorkflowRequest & { readonly timeoutMs?: number }): Promise<SyncWebhookResult>;
  listConnectTools?(req: { readonly orgId: string; readonly connectProfileSlug: string }): Promise<ConnectToolsDiscoveryResult>;
  cancelWorkflow?(req: { readonly orgId: string; readonly workflowId: string; readonly reason?: string }): Promise<void>;
  invalidateConnectBindings?(req: { readonly orgId: string }): Promise<void>;
}
export type RateLimitClass =
  | 'connections'
  | 'trigger'
  | 'webhook'
  | 'webhook_preauth'
  | 'form'
  | 'chat'
  | 'human_input'
  | 'preauth'
  | 'ledger'
  | 'mcp'
  | 'stream'
  | 'copilot'
  | 'connect_discovery_ui'
  | 'connect_discovery_val'
  | 'blobs'
  | 'test_step'
  | 'recipes'
  | 'read';

export const INGRESS_RATE_LIMIT_CLASSES = [
  'connections',
  'webhook',
  'ledger',
  'mcp',
  'blobs',
  'test_step',
] as const satisfies readonly RateLimitClass[];

export function createIngressOnlyRateLimiters(
  limiter: TenantRateLimiter,
): Partial<Record<RateLimitClass, TenantRateLimiter>> {
  return Object.fromEntries(INGRESS_RATE_LIMIT_CLASSES.map(routeClass => [routeClass, limiter]));
}

export type N8nImportOptionsWithTools = NonNullable<Parameters<typeof importN8nWorkflow>[1]> & {
  readonly toolDescriptors?: ReadonlyMap<string, ToolSchemaPinDescriptor> | Readonly<Record<string, ToolSchemaPinDescriptor>>;
};

export type N8nWorkflowImporter = (
  rawWorkflow: unknown,
  options?: N8nImportOptionsWithTools,
) => ReturnType<typeof importN8nWorkflow>;

export interface ApiDependencies {
  readonly pool: Pool;
  readonly extensionRegistry?: ExtensionRegistry;
  readonly authResolver: AuthResolver;
  readonly ingressResolver: (orgSlug: string) => { orgId: string; webhookSecret: string } | null | Promise<{ orgId: string; webhookSecret: string } | null>;
  readonly ledgerWebhookResolver?: (orgSlug: string) => { orgId: string; webhookSecret: string } | null | Promise<{ orgId: string; webhookSecret: string } | null>;
  readonly ingressRateLimiter?: TenantRateLimiter;
  readonly controlPlaneRateLimiter?: TenantRateLimiter;
  readonly rateLimiters?: Partial<Record<RateLimitClass, TenantRateLimiter>>;
  readonly allowLoopbackConnectBindings?: boolean;
  readonly allowEnvVendorSecrets?: boolean;
  readonly standaloneMode?: boolean;
  readonly standaloneShopifyRecipes?: readonly ShopifyRecipe[];
  readonly n8nImporter?: N8nWorkflowImporter;
  readonly internalAuthSecret: string;
  readonly previousInternalAuthSecrets?: readonly string[];
  readonly callbackEncryptionKeyring?: CallbackKeyring;
  readonly provenanceSigningKey?: ProvenanceSigningKey;
  readonly agentHandoffHmacSecret?: string;
  readonly agentHandoffKeyId?: string;
  readonly shopifyBridgeSecret?: string;
  readonly shopifyOrgResolver?: (shop: { shopDomain: string; shopId: string }) => string | null | Promise<string | null>;
  readonly humanInputTokenSecret?: string;
  readonly workflowStarter: WorkflowStarter;
  readonly validator?: FlowValidatorPort;
  readonly codeEvaluator?: SimulationCodeEvaluator;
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
  readonly reconciliationScanBatchSize?: number;
  readonly reconciliationScanMaxBatches?: number;
  readonly strictHttpActivation?: boolean;
  readonly strictHttpCutoverIso?: string;
  readonly publicBaseUrl?: string;
  readonly forwardedClientSecrets?: readonly string[];
  readonly trustedProxyHeader?: TrustedProxyHeader;
  readonly trustedProxyHops?: number;
  readonly syncReplyWaitMs?: number;
  readonly vendorCredentialResolver?: VendorCredentialResolver;
  readonly storeWebhookSecret?: WebhookSecretStore;
  readonly deleteWebhookSecret?: WebhookSecretDeleter;
  readonly vendorWebhookFetch?: typeof fetch;
  readonly blobStore?: BlobStorePort;
  readonly blobDir?: string;
  readonly connectProbeFetch?: typeof fetch;
  readonly callbackSender?: CallbackSender;
  readonly callbackDnsLookup?: CallbackDnsLookup;
  readonly callbackRetryBaseMs?: number;
  readonly callbackSweepIntervalMs?: number;
  readonly callbackAllowedOrgIds?: ReadonlySet<string>;
  readonly shutdownSignal?: AbortSignal;
  readonly logWarn?: (entry: Record<string, unknown>) => void;
  readonly onCallbackError?: (error: unknown, context: string) => void;
  readonly onReady?: (controls: { readonly drainCallbacks: (timeoutMs?: number) => Promise<boolean> }) => void;
}

type ObjectValue = Record<string, unknown>;
type Variables = { identity: AuthIdentity };
const slugPattern = /^[a-z][a-z0-9-]{1,62}$/;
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
const HUMAN_INPUT_TOKEN_NAMESPACE = '_human_input_token';
const CHILD_SUBFLOW_RUN_NAMESPACE = '_child_subflow_run';
const STRICT_HTTP_VERSIONS_NAMESPACE = '_strict_http_v1_versions';
const ACTIVATED_VERSIONS_NAMESPACE = '_activated_versions';
const SYNC_OUTPUT_VALIDATION_NAMESPACE = '_sync_output_validation';
const AGENT_KV_NAMESPACE_RE = /^agent:[a-z0-9][a-z0-9._-]{0,63}$/;
const AGENT_KV_KEY_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const AGENT_KV_MAX_VALUE_BYTES = 65_536;
const AGENT_KV_MAX_KEYS_PER_ORG = 500;
const AGENT_CALLBACK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const AGENT_EVENT_NAME_RE = /^[a-z][a-z0-9_]{0,127}$/;
const AGENT_EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/;
const AGENT_HANDOFF_AGENT_ID_RE = /^[a-z0-9][a-z0-9_.-]{1,62}$/;
const AGENT_HANDOFF_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const AGENT_HANDOFF_MAX_BODY_BYTES = 512 * 1024;
const AGENT_HANDOFF_DEFAULT_TTL_SEC = 3600;
const AGENT_HANDOFF_MIN_TTL_SEC = 30;
const AGENT_HANDOFF_MAX_TTL_SEC = 86_400;
const AGENT_HANDOFF_MAX_HOPS = 4;
const AGENT_HANDOFF_REQUEST_KEYS = new Set([
  'targetFlowSlug', 'senderAgent', 'responderAgent', 'correlationId', 'input',
  'expectedOutputSchema', 'replyChannel', 'ttlSeconds', 'idempotencyKey',
]);
const SHOPIFY_RECIPE_INSTALL_MAX_BODY_BYTES = 64 * 1024;
const SHOPIFY_RECIPES_PATH = '/v1/recipes/shopify';
const SHOPIFY_RECIPE_INSTALL_PATH_RE = /^\/v1\/recipes\/shopify\/[^/]+\/install$/;
const SHOPIFY_BRIDGE_NONCE_SCOPE = 'shopify_bridge_nonce';
const SHOPIFY_BRIDGE_NONCE_TTL_SEC = 605;
const SHOPIFY_RECIPE_INSTALL_KEYS = new Set(['shopDomain', 'shopId', 'enabledModules', 'connectProfileSlug', 'idempotencyKey']);
const SHOPIFY_MODULE_RE = /^[a-z0-9_-]{1,64}$/;
const SHOPIFY_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:._-]{1,256}$/;
const SHOPIFY_CONNECT_PROFILE_RE = /^[a-z][a-z0-9_-]{1,62}$/;
const isShopifyRecipeRequest = (method: string, path: string): boolean =>
  (method === 'GET' && path === SHOPIFY_RECIPES_PATH) ||
  (method === 'POST' && SHOPIFY_RECIPE_INSTALL_PATH_RE.test(path));

function loadStandaloneShopifyRecipes(): readonly ShopifyRecipe[] {
  const raw =
    Reflect.get(flowsExtensions, 'STANDALONE_SHOPIFY_RECIPE_CATALOG') ??
    Reflect.get(flowsExtensions, 'STANDALONE_SHOPIFY_RECIPES');
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is ShopifyRecipe =>
    object(item) &&
    typeof item.slug === 'string' &&
    SHOPIFY_RECIPE_SLUG_RE.test(item.slug) &&
    typeof item.title === 'string' &&
    typeof item.summary === 'string' &&
    typeof item.category === 'string' &&
    typeof item.triggerLabel === 'string' &&
    typeof item.estimatedMinutesSaved === 'number' &&
    Array.isArray(item.requiredModules) &&
    typeof item.buildDefinition === 'function',
  );
}
export type SimulationExecutionKind =
  | 'executed'
  | 'simulated'
  | 'pinned'
  | 'suppressed'
  | 'skipped';

export interface SimulationProvenanceSummary {
  readonly executed: number;
  readonly simulated: number;
  readonly pinned: number;
  readonly suppressed: number;
  readonly skipped: number;
  readonly executed_external_writes: number;
  readonly inconclusive: string[];
}

type WithEnrichedSteps<T extends object> = T extends { readonly steps: readonly (infer S)[] }
  ? Omit<T, 'steps'> & { readonly steps: Array<S & { readonly execution_kind: SimulationExecutionKind }> }
  : T;

type WithEnrichedTrace<T extends object> = T extends { readonly trace: readonly (infer S)[] }
  ? Omit<T, 'trace'> & { readonly trace: Array<S & { readonly execution_kind: SimulationExecutionKind }> }
  : T;

export type EnrichedSimulationResponse<T extends object> = WithEnrichedTrace<WithEnrichedSteps<T>> & {
  readonly provenance_summary: SimulationProvenanceSummary;
};

const SIMULATION_EXECUTION_KINDS: ReadonlySet<string> = new Set<SimulationExecutionKind>([
  'executed',
  'simulated',
  'pinned',
  'suppressed',
  'skipped',
]);

const SYNTHETIC_SIMULATED_NODE_TYPES: ReadonlySet<string> = new Set([
  'query',
  'refresh_entity',
  'llm',
  'approval',
  'hold_until',
  'wait',
]);

const SIMULATION_FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const SIMULATION_NODE_METADATA_KEYS: ReadonlySet<string> = new Set([
  'id', 'type', 'title', 'description', 'code', 'language', 'body', 'definition', 'ui',
  'onError', 'limits', 'runMode', 'sideEffects', 'schemaHash', 'tool', 'governance', 'warrantRef',
]);
const MAX_FALLBACK_CODE_EVAL_PASSES = 32;

function isSimulationExecutionKind(value: unknown): value is SimulationExecutionKind {
  return typeof value === 'string' && SIMULATION_EXECUTION_KINDS.has(value);
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function extractStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') return null;
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function stripQuotedStringLiterals(expr: string): string {
  let out = '';
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      out += ' ';
      i += 1;
      while (i < expr.length) {
        if (expr[i] === '\\') {
          i += 2;
          continue;
        }
        if (expr[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function collectExprDependencies(
  expr: string,
  stepRefs: Set<string>,
  flags: { readsLoopItem: boolean },
): void {
  try {
    const parsed = parseKernelExpr(expr);
    for (const ref of parsed.stepRefs) {
      stepRefs.add(ref.stepId);
    }
    for (const path of parsed.paths) {
      if (path[0] === 'loop' && path[1] === 'item') {
        flags.readsLoopItem = true;
      }
    }
    return;
  } catch {
    // Non-kernel comparison expressions (e.g. legacy simulator syntax) fall back to string-safe scan.
  }
  const stripped = stripQuotedStringLiterals(expr);
  for (const match of stripped.matchAll(/\bsteps\.([A-Za-z_][A-Za-z0-9_-]*)\b/g)) {
    const stepId = match[1];
    if (stepId && !SIMULATION_FORBIDDEN_KEYS.has(stepId)) stepRefs.add(stepId);
  }
  if (/\bloop\.item\b/.test(stripped)) {
    flags.readsLoopItem = true;
  }
}

function collectValueDependencies(
  value: unknown,
  stepRefs: Set<string>,
  flags: { readsLoopItem: boolean },
  depth = 0,
): void {
  if (depth > 32 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (value.startsWith('steps.')) {
      const stepId = value.split('.')[1];
      if (stepId && !SIMULATION_FORBIDDEN_KEYS.has(stepId)) stepRefs.add(stepId);
    } else if (value === 'loop.item' || value.startsWith('loop.item.')) {
      flags.readsLoopItem = true;
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectValueDependencies(entry, stepRefs, flags, depth + 1);
    }
    return;
  }
  if (!object(value)) return;
  if (Object.hasOwn(value, '$expr') && typeof value.$expr === 'string') {
    collectExprDependencies(value.$expr, stepRefs, flags);
    return;
  }
  if (typeof value.op === 'string') {
    if (typeof value.path === 'string') {
      if (value.path.startsWith('steps.')) {
        const stepId = value.path.split('.')[1];
        if (stepId && !SIMULATION_FORBIDDEN_KEYS.has(stepId)) stepRefs.add(stepId);
      } else if (value.path === 'loop.item' || value.path.startsWith('loop.item.')) {
        flags.readsLoopItem = true;
      }
    }
    if (Array.isArray(value.children)) collectValueDependencies(value.children, stepRefs, flags, depth + 1);
    if (value.child !== undefined) collectValueDependencies(value.child, stepRefs, flags, depth + 1);
    if (value.where !== undefined) collectValueDependencies(value.where, stepRefs, flags, depth + 1);
    return;
  }
  for (const child of Object.values(value)) {
    collectValueDependencies(child, stepRefs, flags, depth + 1);
  }
}

interface SimulationGraphIndex {
  readonly nodesById: Map<string, ObjectValue>;
  readonly incomingByNodeId: Map<string, Set<string>>;
  readonly parentLoopByNodeId: Map<string, string>;
}

function buildSimulationGraphIndex(definition: unknown): SimulationGraphIndex {
  const nodesById = new Map<string, ObjectValue>();
  const incomingByNodeId = new Map<string, Set<string>>();
  const parentLoopByNodeId = new Map<string, string>();
  const addIncoming = (from: string, to: string) => {
    let set = incomingByNodeId.get(to);
    if (!set) {
      set = new Set();
      incomingByNodeId.set(to, set);
    }
    set.add(from);
  };
  const visitScope = (nodesRaw: unknown, edgesRaw: unknown, parentLoopId: string | undefined, depth: number): void => {
    if (depth > 16 || !Array.isArray(nodesRaw)) return;
    const scopeNodes: ObjectValue[] = [];
    for (const raw of nodesRaw) {
      if (!object(raw) || typeof raw.id !== 'string' || !raw.id) continue;
      scopeNodes.push(raw);
      nodesById.set(raw.id, raw);
      if (parentLoopId !== undefined) parentLoopByNodeId.set(raw.id, parentLoopId);
    }
    const scopeEdges: Array<{ from: string; to: string; port: string }> = [];
    if (Array.isArray(edgesRaw)) {
      for (const rawEdge of edgesRaw) {
        if (!object(rawEdge) || typeof rawEdge.from !== 'string' || typeof rawEdge.to !== 'string') continue;
        const port = typeof rawEdge.port === 'string' ? rawEdge.port : 'out';
        scopeEdges.push({ from: rawEdge.from, to: rawEdge.to, port });
        addIncoming(rawEdge.from, rawEdge.to);
      }
    }
    for (const node of scopeNodes) {
      if (node.type !== 'for_each') continue;
      const loopId = node.id as string;
      if (Array.isArray(node.body)) {
        const linearEdges = node.body
          .slice(1)
          .map((child, idx) => {
            const prev = (node.body as unknown[])[idx];
            return object(prev) && typeof prev.id === 'string' && object(child) && typeof child.id === 'string'
              ? { from: prev.id, to: child.id, port: 'out' }
              : null;
          })
          .filter((e): e is { from: string; to: string; port: string } => e !== null);
        visitScope(node.body, linearEdges, loopId, depth + 1);
      } else if (object(node.body) && Array.isArray(node.body.nodes)) {
        visitScope(node.body.nodes, node.body.edges, loopId, depth + 1);
      } else {
        const bodyStarts = scopeEdges
          .filter(e => e.from === loopId && (e.port === 'item' || e.port === 'body'))
          .map(e => e.to);
        const reachable = new Set<string>(bodyStarts);
        const queue = [...bodyStarts];
        while (queue.length > 0) {
          const curr = queue.shift()!;
          for (const e of scopeEdges) {
            if (e.from === curr && e.to !== loopId && !reachable.has(e.to)) {
              reachable.add(e.to);
              queue.push(e.to);
            }
          }
        }
        for (const bodyNodeId of reachable) {
          parentLoopByNodeId.set(bodyNodeId, loopId);
        }
      }
    }
  };
  if (object(definition)) {
    visitScope(definition.nodes, definition.edges, undefined, 0);
  }
  return { nodesById, incomingByNodeId, parentLoopByNodeId };
}

function collectNodeDependencies(
  nodeDef: ObjectValue,
  graph: SimulationGraphIndex,
): { readonly stepRefs: Set<string>; readonly readsLoopItem: boolean } {
  const stepRefs = new Set<string>();
  const flags = { readsLoopItem: false };
  const type = typeof nodeDef.type === 'string' ? nodeDef.type : '';
  if (type === 'branch') {
    collectValueDependencies(nodeDef.condition, stepRefs, flags);
  } else if (type === 'switch') {
    if (Array.isArray(nodeDef.cases)) {
      for (const entry of nodeDef.cases) {
        if (!object(entry)) continue;
        if (entry.condition !== undefined) collectValueDependencies(entry.condition, stepRefs, flags);
        if (entry.when !== undefined) collectValueDependencies(entry.when, stepRefs, flags);
      }
    }
  } else if (type === 'merge') {
    const incoming = graph.incomingByNodeId.get(String(nodeDef.id ?? ''));
    if (incoming) {
      for (const pred of incoming) stepRefs.add(pred);
    }
  } else {
    for (const [key, val] of Object.entries(nodeDef)) {
      if (SIMULATION_NODE_METADATA_KEYS.has(key)) continue;
      collectValueDependencies(val, stepRefs, flags);
    }
  }
  return { stepRefs, readsLoopItem: flags.readsLoopItem };
}

function deriveInconclusiveSteps(
  definition: unknown,
  enrichedItems: readonly unknown[],
): string[] {
  const inconclusive: string[] = [];
  const seenInconclusive = new Set<string>();
  const markInconclusive = (nodeId: string) => {
    if (!seenInconclusive.has(nodeId)) {
      seenInconclusive.add(nodeId);
      inconclusive.push(nodeId);
    }
  };

  const hasDefinition = object(definition) && Array.isArray(definition.nodes);
  const graph = hasDefinition ? buildSimulationGraphIndex(definition) : null;
  const taintedStepIds = new Set<string>();

  const isEnclosingLoopTainted = (nodeId: string): boolean => {
    if (!graph) return false;
    let cursor = graph.parentLoopByNodeId.get(nodeId);
    const visited = new Set<string>();
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      if (taintedStepIds.has(cursor)) return true;
      const loopNode = graph.nodesById.get(cursor);
      if (loopNode) {
        const loopDeps = collectNodeDependencies(loopNode, graph);
        for (const ref of loopDeps.stepRefs) {
          if (taintedStepIds.has(ref)) return true;
        }
      }
      cursor = graph.parentLoopByNodeId.get(cursor);
    }
    return false;
  };

  for (const rawItem of enrichedItems) {
    if (!object(rawItem) || typeof rawItem.nodeId !== 'string' || !rawItem.nodeId) continue;
    const nodeId = rawItem.nodeId;
    if (rawItem.inconclusive === true) {
      markInconclusive(nodeId);
    }
    const kind = rawItem.execution_kind;
    if (kind === 'pinned') {
      taintedStepIds.delete(nodeId);
      continue;
    }
    if (kind === 'simulated' || kind === 'suppressed') {
      taintedStepIds.add(nodeId);
      continue;
    }
    if (kind === 'skipped') {
      if (object(rawItem.output) && rawItem.output.dryRun === true) {
        taintedStepIds.add(nodeId);
      }
      continue;
    }
    if (kind !== 'executed' || !graph) continue;
    const nodeDef = graph.nodesById.get(nodeId);
    if (!nodeDef) continue;
    const deps = collectNodeDependencies(nodeDef, graph);
    let dependsOnSynthetic = false;
    for (const refId of deps.stepRefs) {
      if (taintedStepIds.has(refId)) {
        dependsOnSynthetic = true;
        break;
      }
    }
    if (!dependsOnSynthetic && deps.readsLoopItem && isEnclosingLoopTainted(nodeId)) {
      dependsOnSynthetic = true;
    }
    if (dependsOnSynthetic) {
      if (rawItem.type === 'branch' || rawItem.type === 'switch') {
        markInconclusive(nodeId);
      } else {
        taintedStepIds.add(nodeId);
      }
    }
  }

  return inconclusive;
}

export function classifySimulationStepExecutionKind(entry: object): SimulationExecutionKind {
  const step = entry as ObjectValue;
  if (isSimulationExecutionKind(step.executionKind)) return step.executionKind;
  if (isSimulationExecutionKind(step.execution_kind)) return step.execution_kind;
  if (step.usedPinData === true) return 'pinned';
  const out = object(step.output) ? step.output : null;
  const matchesEntryNodeId = (candidate: ObjectValue): boolean =>
    candidate.nodeId === undefined || candidate.nodeId === step.nodeId;
  if (
    step.status === 'skipped' ||
    step.skipped === true ||
    (out !== null &&
      out.dryRun === true &&
      out.skipped === true &&
      out.runMode === 'draft' &&
      matchesEntryNodeId(out))
  ) {
    return 'skipped';
  }
  if (step.status === 'failed') return 'executed';
  if (
    step.skippedWrite === true ||
    (out !== null && out.dryRun === true && out.skippedWrite === true && matchesEntryNodeId(out))
  ) {
    return 'suppressed';
  }
  if (step.paused === true) return 'simulated';
  if (step.type === 'file_transform') return 'simulated';
  if (
    out !== null &&
    ((typeof step.type === 'string' &&
      SYNTHETIC_SIMULATED_NODE_TYPES.has(step.type) &&
      (out.dryRun === true || out.simulated === true)) ||
      (out.dryRun === true && out.simulated === true && matchesEntryNodeId(out)))
  ) {
    return 'simulated';
  }
  return 'executed';
}

function enrichSimulationTraceItems(items: readonly unknown[]): unknown[] {
  return items.map(entry => {
    if (!object(entry)) return entry;
    const execution_kind = classifySimulationStepExecutionKind(entry);
    return { ...entry, execution_kind };
  });
}

function resolveSimulationProvenanceSummary(
  result: ObjectValue,
  enrichedItems: readonly unknown[],
  definition?: unknown,
): SimulationProvenanceSummary {
  const executedExternalWrites = isNonNegativeSafeInt(result.executedExternalWrites)
    ? result.executedExternalWrites
    : isNonNegativeSafeInt(result.executed_external_writes)
      ? result.executed_external_writes
      : 0;
  const rawSummary = object(result.provenanceSummary)
    ? result.provenanceSummary
    : object(result.provenance_summary)
      ? result.provenance_summary
      : null;
  const explicitInconclusive =
    (rawSummary !== null ? extractStringArray(rawSummary.inconclusive) : null) ??
    extractStringArray(result.inconclusive);
  const inconclusive = explicitInconclusive ?? deriveInconclusiveSteps(definition, enrichedItems);
  if (
    rawSummary !== null &&
    isNonNegativeSafeInt(rawSummary.executed) &&
    isNonNegativeSafeInt(rawSummary.simulated) &&
    isNonNegativeSafeInt(rawSummary.pinned) &&
    isNonNegativeSafeInt(rawSummary.suppressed) &&
    isNonNegativeSafeInt(rawSummary.skipped)
  ) {
    const summaryWrites = isNonNegativeSafeInt(rawSummary.executedExternalWrites)
      ? rawSummary.executedExternalWrites
      : isNonNegativeSafeInt(rawSummary.executed_external_writes)
        ? rawSummary.executed_external_writes
        : executedExternalWrites;
    return {
      executed: rawSummary.executed,
      simulated: rawSummary.simulated,
      pinned: rawSummary.pinned,
      suppressed: rawSummary.suppressed,
      skipped: rawSummary.skipped,
      executed_external_writes: summaryWrites,
      inconclusive,
    };
  }
  const counts: Record<SimulationExecutionKind, number> = {
    executed: 0,
    simulated: 0,
    pinned: 0,
    suppressed: 0,
    skipped: 0,
  };
  for (const item of enrichedItems) {
    if (object(item) && isSimulationExecutionKind(item.execution_kind)) {
      counts[item.execution_kind] += 1;
    }
  }
  return {
    ...counts,
    executed_external_writes: executedExternalWrites,
    inconclusive,
  };
}

export function enrichSimulationResponse<T extends object>(
  result: T,
  definition?: unknown,
): EnrichedSimulationResponse<T> {
  const raw = result as ObjectValue;
  const enrichedSteps = Array.isArray(raw.steps)
    ? enrichSimulationTraceItems(raw.steps)
    : undefined;
  const enrichedTrace = Array.isArray(raw.trace)
    ? enrichSimulationTraceItems(raw.trace)
    : undefined;
  const summarySource =
    enrichedSteps && (enrichedSteps.length > 0 || !enrichedTrace)
      ? enrichedSteps
      : (enrichedTrace ?? []);
  const provenance_summary = resolveSimulationProvenanceSummary(raw, summarySource, definition);
  return {
    ...result,
    ...(enrichedSteps !== undefined ? { steps: enrichedSteps } : {}),
    ...(enrichedTrace !== undefined ? { trace: enrichedTrace } : {}),
    provenance_summary,
  } as EnrichedSimulationResponse<T>;
}

type SimulateFlowOptionsWithCodeEvaluator = NonNullable<Parameters<typeof simulateFlowDryRun>[1]> & {
  readonly codeEvaluator?: SimulationCodeEvaluator;
};

type SimulatedFlowStep = Awaited<ReturnType<typeof simulateFlowDryRun>>['steps'][number];

function assertSafeCanonicalSimulationValue(value: unknown, depth = 0): void {
  if (depth > 64) throw new Error('CODE_INVALID_OUTPUT');
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER || Object.is(value, -0)) {
      throw new Error('CODE_INVALID_OUTPUT');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertSafeCanonicalSimulationValue(item, depth + 1);
    return;
  }
  if (object(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (SIMULATION_FORBIDDEN_KEYS.has(key)) throw new Error('CODE_UNSAFE_OUTPUT_KEY');
      assertSafeCanonicalSimulationValue(child, depth + 1);
    }
  }
}

function normalizeFallbackEvaluatedCodeSteps(
  steps: readonly SimulatedFlowStep[],
  evaluatedCodeNodeIds: ReadonlySet<string>,
  evaluatedCodeDurations: ReadonlyMap<string, number>,
): Array<SimulatedFlowStep & { readonly executionKind?: SimulationExecutionKind }> {
  return steps.map(step => {
    if (!evaluatedCodeNodeIds.has(step.nodeId)) return step;
    const { skippedWrite: _removedSkippedWrite, ...rest } = step;
    return {
      ...rest,
      usedPinData: false,
      executionKind: 'executed' as const,
      ...(evaluatedCodeDurations.has(step.nodeId) ? { durationMs: evaluatedCodeDurations.get(step.nodeId) } : {}),
    };
  });
}

async function runSimulationWithCodeEvaluator(
  definition: ObjectValue,
  baseOptions: NonNullable<Parameters<typeof simulateFlowDryRun>[1]>,
  codeEvaluator: SimulationCodeEvaluator,
): Promise<Awaited<ReturnType<typeof simulateFlowDryRun>>> {
  let nativeCodeEvaluatorInvoked = false;
  const trackedCodeEvaluator: SimulationCodeEvaluator = async (node, input) => {
    nativeCodeEvaluatorInvoked = true;
    return codeEvaluator(node, input);
  };

  const invokeDryRun = (pinData: Record<string, unknown>) =>
    simulateFlowDryRun(definition, {
      ...baseOptions,
      pinData,
      codeEvaluator: trackedCodeEvaluator,
    } as SimulateFlowOptionsWithCodeEvaluator);

  const workingPinData: Record<string, unknown> = { ...(baseOptions.pinData ?? {}) };
  let simulationResult = await invokeDryRun(workingPinData);
  if (nativeCodeEvaluatorInvoked) {
    return simulationResult;
  }

  // Fallback for base simulateFlowDryRun (before PR #90 adds native codeEvaluator hook):
  // detect stubbed unpinned live JS code steps, evaluate them via the bounded evaluator,
  // and replay cleanly with evaluated outputs while preserving executed provenance.
  const graph = buildSimulationGraphIndex(definition);
  const evaluatedCodeNodeIds = new Set<string>();
  const evaluatedCodeDurations = new Map<string, number>();

  for (let pass = 0; pass < MAX_FALLBACK_CODE_EVAL_PASSES; pass += 1) {
    if (nativeCodeEvaluatorInvoked) break;
    const stubIndex = simulationResult.steps.findIndex(step => {
      if (step.type !== 'code' || step.usedPinData === true || step.status !== 'succeeded') return false;
      if (evaluatedCodeNodeIds.has(step.nodeId) || SIMULATION_FORBIDDEN_KEYS.has(step.nodeId)) return false;
      if (
        !object(step.output) ||
        step.output.dryRun !== true ||
        step.output.skippedWrite !== true ||
        step.output.nodeId !== step.nodeId
      ) {
        return false;
      }
      const nodeDef = graph.nodesById.get(step.nodeId);
      if (!nodeDef || !isEvaluableSimulationCodeNode(nodeDef)) return false;
      const occurrences = simulationResult.steps.filter(s => s.nodeId === step.nodeId).length;
      return occurrences === 1;
    });
    if (stubIndex === -1) break;

    const stubStep = simulationResult.steps[stubIndex]!;
    const nodeDef = graph.nodesById.get(stubStep.nodeId)!;
    const stubInput = object(stubStep.output) && Object.hasOwn(stubStep.output, 'args') ? stubStep.output.args : {};
    const startedAt = Date.now();
    try {
      const evaluated = await codeEvaluator(nodeDef, stubInput);
      const durationMs = Math.max(0, Date.now() - startedAt);
      if (scanRawSecrets(evaluated).length > 0) {
        throw new Error('RAW_SECRET_IN_CODE_OUTPUT');
      }
      assertSafeCanonicalSimulationValue(evaluated);
      canonicalizeJson(evaluated);
      Object.defineProperty(workingPinData, stubStep.nodeId, {
        value: evaluated,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      evaluatedCodeNodeIds.add(stubStep.nodeId);
      evaluatedCodeDurations.set(stubStep.nodeId, durationMs);
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const errorCode =
        err instanceof Error && err.message.trim().length > 0 ? err.message.trim() : 'CODE_EVALUATION_FAILED';
      const priorSteps = normalizeFallbackEvaluatedCodeSteps(
        simulationResult.steps.slice(0, stubIndex),
        evaluatedCodeNodeIds,
        evaluatedCodeDurations,
      );
      return {
        ok: false,
        dryRun: true,
        executedExternalWrites: 0,
        executedReadOnlyHooks: simulationResult.executedReadOnlyHooks,
        finalStatus: 'failed',
        steps: [
          ...priorSteps,
          {
            nodeId: stubStep.nodeId,
            type: stubStep.type,
            status: 'failed',
            usedPinData: false,
            durationMs,
            error: errorCode,
          },
        ],
        error: errorCode,
      };
    }

    simulationResult = await invokeDryRun(workingPinData);
  }

  if (evaluatedCodeNodeIds.size === 0) {
    return simulationResult;
  }

  return {
    ...simulationResult,
    steps: normalizeFallbackEvaluatedCodeSteps(
      simulationResult.steps,
      evaluatedCodeNodeIds,
      evaluatedCodeDurations,
    ),
  };
}

const POLL_SCHEDULE_PREFIX = 'poll.';
const LEGACY_POLL_ACTION_VERSION = 1;
const POLL_ACTION_VERSION = 2;
const PIN_CLEARED_MARKER = '__archwayPinCleared';
const CONNECTOR_CATEGORIES = new Set<string>([
  'commerce', 'payments', 'messaging', 'support', 'marketing', 'engineering', 'crm', 'data', 'operations',
]);
const CACHED_TOP25_TOOLS = exportTop25ConnectTools();
const BUILTIN_ESTATE_TOOLS = Object.values(createEstateExtensionRegistry().exportConnectToolDescriptors());
const staticToolSchemaEntry = (tool: (typeof CACHED_TOP25_TOOLS)[number] | (typeof BUILTIN_ESTATE_TOOLS)[number]) => [
  tool.name,
  {
    name: tool.name,
    schemaHash: tool.schemaHash,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    readOnly:
      tool.annotations.readOnlyHint === true &&
      tool.annotations.destructiveHint !== true &&
      tool.sideEffects === 'none',
    idempotent:
      (tool.annotations.idempotentHint === true || tool.annotations.readOnlyHint === true) &&
      tool.annotations.destructiveHint !== true &&
      tool.sideEffects !== 'non_idempotent',
    nonIdempotent:
      tool.annotations.idempotentHint === false ||
      tool.annotations.destructiveHint === true ||
      tool.sideEffects === 'non_idempotent',
  },
] as const;
const DEFAULT_KNOWN_TOOL_SCHEMAS = new Map(CACHED_TOP25_TOOLS.map(staticToolSchemaEntry));
const estateToolEntries = BUILTIN_ESTATE_TOOLS.map(staticToolSchemaEntry);
const DRAFT_STATIC_TOOL_SCHEMAS = new Map([...estateToolEntries, ...DEFAULT_KNOWN_TOOL_SCHEMAS]);
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,63}$/;
const HOLD_EVENT_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/;
const isValidHoldEventName = (name: unknown): name is string =>
  typeof name === 'string' && HOLD_EVENT_NAME_RE.test(name) && !name.includes('..');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ACTIVE_HUMAN_INPUT_TOKENS_PER_ORG = 200;
const MAX_SYNC_INGRESS_IN_FLIGHT_PER_ORG = 64;
const MAX_SYNC_INGRESS_IN_FLIGHT_PER_LINK = 32;
const MAX_SYNC_INGRESS_IN_FLIGHT_PER_CALLER = 2;
const DEFAULT_SYNC_REPLY_WAIT_MS = 3_000;
const SYNC_REPLY_POLL_MS = 200;
const INGRESS_FINGERPRINT_SCOPE = 'ingress_request_fingerprint';

function mergeSchedulePlans(a: ScheduleSyncPlan, b: ScheduleSyncPlan): ScheduleSyncPlan {
  const syncById = new Map<string, SyncScheduleRequest>();
  for (const item of [...a.toSync, ...b.toSync]) syncById.set(item.scheduleId, item);
  const deleteById = new Map<string, ScheduleDeleteOp>();
  for (const item of [...a.toDelete, ...b.toDelete]) deleteById.set(item.scheduleId, item);
  for (const id of syncById.keys()) deleteById.delete(id);
  return {
    toSync: [...syncById.values()],
    toDelete: [...deleteById.values()].sort((x, y) => (x.scheduleId < y.scheduleId ? -1 : x.scheduleId > y.scheduleId ? 1 : 0)),
  };
}

function hasRespondToWebhookNode(definition: ObjectValue): boolean {
  const scan = (nodes: unknown): boolean => {
    if (!Array.isArray(nodes)) return false;
    for (const raw of nodes) {
      if (!object(raw)) continue;
      if (raw.type === 'respond_to_webhook') return true;
      if (raw.type === 'for_each') {
        if (Array.isArray(raw.body) && scan(raw.body)) return true;
        if (object(raw.body) && scan(raw.body.nodes)) return true;
      }
    }
    return false;
  };
  return scan(definition.nodes);
}

function collectRespondNodeIds(definition: ObjectValue): string[] {
  const ids: string[] = [];
  const scan = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) return;
    for (const raw of nodes) {
      if (!object(raw)) continue;
      if (raw.type === 'respond_to_webhook' && typeof raw.id === 'string') ids.push(raw.id);
      if (raw.type === 'for_each') {
        if (Array.isArray(raw.body)) scan(raw.body);
        else if (object(raw.body)) scan(raw.body.nodes);
      }
    }
  };
  scan(definition.nodes);
  return ids;
}

const MAX_PAID_SCAN_DEPTH = 8;

function hasPaidAnswerNode(definition: ObjectValue, subflows: Readonly<Record<string, ObjectValue>> = {}): boolean {
  const visitedPins = new Set<string>();
  const scan = (nodes: unknown, depth: number): boolean => {
    if (!Array.isArray(nodes) || depth > MAX_PAID_SCAN_DEPTH) return false;
    for (const raw of nodes) {
      if (!object(raw)) continue;
      if (raw.type === 'agent' || raw.type === 'agent_loop') return true;
      if (raw.type === 'for_each') {
        if (Array.isArray(raw.body) && scan(raw.body, depth)) return true;
        if (object(raw.body) && scan(raw.body.nodes, depth)) return true;
      } else if (raw.type === 'subflow') {
        if (object(raw.definition)) {
          if (scan(raw.definition.nodes, depth + 1)) return true;
          continue;
        }
        const ref = resolveExternalSubflowPin(raw);
        if (!ref || visitedPins.has(ref.pin)) continue;
        visitedPins.add(ref.pin);
        const snapshot = Object.hasOwn(subflows, ref.pin) ? subflows[ref.pin] : undefined;
        if (snapshot && object(snapshot) && scan(snapshot.nodes, depth + 1)) return true;
      }
    }
    return false;
  };
  return scan(definition.nodes, 0);
}

function requestFingerprintsMatch(stored: unknown, incoming: string): boolean {
  if (typeof stored !== 'string' || stored.length !== incoming.length) return false;
  return timingSafeEqual(Buffer.from(stored, 'utf8'), Buffer.from(incoming, 'utf8'));
}

function storedSyncReply(outputJson: unknown): SyncWebhookResult | null {
  if (!object(outputJson) || typeof outputJson.status !== 'number' || !Number.isInteger(outputJson.status)) return null;
  const headers: Record<string, string> = {};
  if (object(outputJson.headers)) {
    for (const [name, value] of Object.entries(outputJson.headers)) {
      if (typeof value === 'string') headers[name] = value;
    }
  }
  return { status: outputJson.status, headers, body: outputJson.body };
}

function parsePollCursorRow(raw: unknown): { cursor: string | null; revision: number } {
  if (object(raw)) {
    const cursor = typeof raw.cursor === 'string' ? raw.cursor : null;
    const rev = typeof raw.revision === 'number' && Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0;
    return { cursor, revision: rev };
  }
  if (typeof raw === 'string') return { cursor: raw, revision: 0 };
  return { cursor: null, revision: 0 };
}

function computePollSourceScope(definition: ObjectValue): string | null {
  const trigger = definition.trigger;
  if (!object(trigger) || trigger.type !== 'poll' || !object(trigger.source)) return null;
  const source = trigger.source;
  const connectProfileSlug =
    object(definition.tenant) && typeof definition.tenant.connectProfileSlug === 'string'
      ? definition.tenant.connectProfileSlug
      : '';
  const itemsPath = typeof trigger.itemsPath === 'string' ? trigger.itemsPath : '';
  const dedupeKeyPath = typeof trigger.dedupeKeyPath === 'string' ? trigger.dedupeKeyPath : '';
  const cursorPath = typeof trigger.cursorPath === 'string' ? trigger.cursorPath : null;
  if (source.kind === 'connect_tool') {
    const cursorParam = typeof source.cursorParam === 'string' ? source.cursorParam : null;
    const scopedArgs = Object.create(null) as ObjectValue;
    if (object(source.args)) {
      for (const [key, value] of Object.entries(source.args)) {
        if (key === 'limit' && typeof value === 'number' && Number.isSafeInteger(value)) continue;
        Object.defineProperty(scopedArgs, key, { value, enumerable: true, writable: true, configurable: true });
      }
    }
    return sha256Hex(canonicalizeJson({
      v: 1,
      kind: 'connect_tool',
      connectProfileSlug,
      tool: typeof source.tool === 'string' ? source.tool : '',
      args: scopedArgs,
      cursorParam,
      itemsPath,
      cursorPath,
      dedupeKeyPath,
    })).slice(0, 16);
  }
  if (source.kind === 'http_request') {
    const cursorQueryParam = typeof source.cursorQueryParam === 'string' ? source.cursorQueryParam : null;
    const normalizedHeaders = Object.create(null) as ObjectValue;
    if (object(source.headers)) {
      for (const [key, value] of Object.entries(source.headers)) {
        Object.defineProperty(normalizedHeaders, key.toLowerCase(), {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return sha256Hex(canonicalizeJson({
      v: 1,
      kind: 'http_request',
      url: typeof source.url === 'string' ? source.url : '',
      headers: normalizedHeaders,
      cursorQueryParam,
      itemsPath,
      cursorPath,
      dedupeKeyPath,
    })).slice(0, 16);
  }
  return null;
}

function pollCursorKey(flowSlug: string, definition: ObjectValue): string {
  const scope = computePollSourceScope(definition);
  return scope ? `${flowSlug}:${scope}` : flowSlug;
}

function readSafeDotPath(root: ObjectValue, dotPath: string): unknown {
  const parts = dotPath.split('.');
  if (parts.length < 1 || parts.length > 8) return undefined;
  let current: unknown = root;
  for (const seg of parts) {
    if (!seg || ['__proto__', 'prototype', 'constructor'].includes(seg) || !object(current)) return undefined;
    if (!Object.hasOwn(current, seg)) return undefined;
    current = current[seg];
  }
  return current;
}

function deriveHumanInputOrgKey(secret: string, orgId: string): string {
  return createHmac('sha256', secret).update(`archway.flows.human_input_key.v1:${orgId}`).digest('hex');
}

function signHumanInputToken(secret: string, orgId: string, tokenId: string, expSec: number): string {
  const payloadB64 = Buffer.from(JSON.stringify({ v: 1, o: orgId, j: tokenId, e: expSec }), 'utf8').toString('base64url');
  const orgKey = deriveHumanInputOrgKey(secret, orgId);
  const sigHex = createHmac('sha256', orgKey).update(`human_input_token.v1:${payloadB64}`).digest('hex');
  return `flh_${payloadB64}.${sigHex}`;
}

function verifyHumanInputToken(
  secret: string,
  token: string,
  nowSec: number,
): { orgId: string; tokenId: string; expSec: number } | null {
  if (!token.startsWith('flh_') || token.length > 1024) return null;
  const raw = token.slice(4);
  const dot = raw.indexOf('.');
  if (dot <= 0 || dot !== raw.lastIndexOf('.')) return null;
  const payloadB64 = raw.slice(0, dot);
  const sigHex = raw.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(payloadB64) || !/^[0-9a-f]{64}$/.test(sigHex)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!object(parsed) || parsed.v !== 1 || typeof parsed.o !== 'string' || !isTenantOrgId(parsed.o)) return null;
  if (typeof parsed.j !== 'string' || !UUID_RE.test(parsed.j)) return null;
  if (typeof parsed.e !== 'number' || !Number.isSafeInteger(parsed.e) || parsed.e <= nowSec) return null;
  const orgKey = deriveHumanInputOrgKey(secret, parsed.o);
  const expected = createHmac('sha256', orgKey).update(`human_input_token.v1:${payloadB64}`).digest();
  const actual = Buffer.from(sigHex, 'hex');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  return { orgId: parsed.o, tokenId: parsed.j, expSec: parsed.e };
}

function canonicalDecimal(raw: string): { neg: boolean; digits: string; exp: number } | null {
  const trimmed = raw.trim();
  const match = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(trimmed);
  if (!match) return null;
  const neg = match[1] === '-';
  const intPart = match[2] ?? '';
  const fracPart = match[3] ?? match[4] ?? '';
  const combined = intPart + fracPart;
  let start = 0;
  while (start < combined.length && combined.charCodeAt(start) === 48) start += 1;
  if (start === combined.length) return { neg: false, digits: '0', exp: 0 };
  let end = combined.length;
  while (end > start && combined.charCodeAt(end - 1) === 48) end -= 1;
  const rawExp = match[5] !== undefined ? Number(match[5]) : 0;
  if (!Number.isSafeInteger(rawExp)) return null;
  const stripped = combined.slice(start, end);
  const trailingZeros = combined.length - end;
  return { neg, digits: stripped, exp: rawExp - fracPart.length + trailingZeros };
}

function isFormNumberTooLong(rawText: string, parsed: number): boolean {
  if (!Number.isFinite(parsed)) return true;
  const typed = canonicalDecimal(rawText);
  if (!typed) return true;
  const kept = canonicalDecimal(String(parsed));
  if (!kept) return true;
  return typed.neg !== kept.neg || typed.digits !== kept.digits || typed.exp !== kept.exp;
}

function extractFormFieldNumberTokens(rawJson: string): Map<string, string> {
  const tokens = new Map<string, string>();
  const len = rawJson.length;
  let pos = 0;

  const skipWs = () => {
    while (pos < len) {
      const ch = rawJson.charCodeAt(pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) pos += 1;
      else break;
    }
  };

  const readString = (): string | null => {
    if (pos >= len || rawJson.charCodeAt(pos) !== 34) return null;
    const start = pos;
    pos += 1;
    while (pos < len) {
      const ch = rawJson.charCodeAt(pos);
      if (ch === 92) {
        pos += 2;
        continue;
      }
      if (ch === 34) {
        pos += 1;
        return JSON.parse(rawJson.slice(start, pos)) as string;
      }
      pos += 1;
    }
    return null;
  };

  const skipValue = () => {
    skipWs();
    if (pos >= len) return;
    const ch = rawJson.charCodeAt(pos);
    if (ch === 34) {
      readString();
      return;
    }
    if (ch === 123 || ch === 91) {
      let depth = 1;
      pos += 1;
      while (pos < len && depth > 0) {
        const cur = rawJson.charCodeAt(pos);
        if (cur === 34) {
          readString();
        } else if (cur === 123 || cur === 91) {
          depth += 1;
          pos += 1;
        } else if (cur === 125 || cur === 93) {
          depth -= 1;
          pos += 1;
        } else {
          pos += 1;
        }
      }
      return;
    }
    while (pos < len) {
      const cur = rawJson.charCodeAt(pos);
      if (cur === 44 || cur === 125 || cur === 93 || cur === 32 || cur === 9 || cur === 10 || cur === 13) break;
      pos += 1;
    }
  };

  skipWs();
  if (pos >= len || rawJson.charCodeAt(pos) !== 123) return tokens;
  pos += 1;
  while (pos < len) {
    skipWs();
    if (pos >= len || rawJson.charCodeAt(pos) === 125) break;
    const topKey = readString();
    if (topKey === null) break;
    skipWs();
    if (rawJson.charCodeAt(pos) !== 58) break;
    pos += 1;
    skipWs();
    if (topKey === 'fields') {
      tokens.clear();
      if (pos < len && rawJson.charCodeAt(pos) === 123) {
        pos += 1;
        while (pos < len) {
          skipWs();
          if (pos >= len || rawJson.charCodeAt(pos) === 125) {
            if (pos < len) pos += 1;
            break;
          }
          const fieldKey = readString();
          if (fieldKey === null) break;
          skipWs();
          if (rawJson.charCodeAt(pos) !== 58) break;
          pos += 1;
          skipWs();
          const valStart = pos;
          const first = pos < len ? rawJson.charCodeAt(pos) : -1;
          if (first === 45 || (first >= 48 && first <= 57)) {
            skipValue();
            tokens.set(fieldKey, rawJson.slice(valStart, pos));
          } else {
            tokens.delete(fieldKey);
            skipValue();
          }
          skipWs();
          if (pos < len && rawJson.charCodeAt(pos) === 44) pos += 1;
        }
      } else {
        skipValue();
      }
    } else {
      skipValue();
    }
    skipWs();
    if (pos < len && rawJson.charCodeAt(pos) === 44) pos += 1;
  }
  return tokens;
}

function validateFormSubmission(
  trigger: ObjectValue,
  fields: ObjectValue,
  rawNumberTokens?: ReadonlyMap<string, string>,
): { ok: true } | { ok: false; error: string } {
  if (Array.isArray(trigger.fields)) {
    const allowedNames = new Set<string>();
    for (const rawField of trigger.fields) {
      if (!object(rawField) || typeof rawField.name !== 'string' || typeof rawField.type !== 'string') continue;
      allowedNames.add(rawField.name);
      const val = Object.hasOwn(fields, rawField.name) ? fields[rawField.name] : undefined;
      if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
        if (rawField.required === true) return { ok: false, error: `Missing required form field: ${rawField.name}` };
        continue;
      }
      switch (rawField.type) {
        case 'string':
        case 'textarea':
          if (typeof val !== 'string' || val.length > 16384) return { ok: false, error: `Invalid string field: ${rawField.name}` };
          break;
        case 'email':
          if (typeof val !== 'string' || val.length > 254 || !EMAIL_RE.test(val)) return { ok: false, error: `Invalid email field: ${rawField.name}` };
          break;
        case 'number': {
          if (typeof val !== 'number' || !Number.isFinite(val)) return { ok: false, error: `Invalid number field: ${rawField.name}` };
          const rawToken = rawNumberTokens?.get(rawField.name);
          if (isFormNumberTooLong(rawToken ?? String(val), val)) {
            return { ok: false, error: `Invalid number field: ${rawField.name}` };
          }
          if (val === 0) fields[rawField.name] = 0;
          break;
        }
        case 'integer': {
          if (typeof val !== 'number' || !Number.isSafeInteger(val)) return { ok: false, error: `Invalid integer field: ${rawField.name}` };
          const rawToken = rawNumberTokens?.get(rawField.name);
          if (isFormNumberTooLong(rawToken ?? String(val), val)) {
            return { ok: false, error: `Invalid integer field: ${rawField.name}` };
          }
          if (val === 0) fields[rawField.name] = 0;
          break;
        }
        case 'boolean':
        case 'checkbox':
          if (typeof val !== 'boolean') return { ok: false, error: `Invalid boolean field: ${rawField.name}` };
          if (rawField.required === true && val !== true) return { ok: false, error: `Required field must be accepted: ${rawField.name}` };
          break;
        case 'select':
          if (typeof val !== 'string' || !Array.isArray(rawField.options) || !rawField.options.includes(val)) {
            return { ok: false, error: `Invalid select option for field: ${rawField.name}` };
          }
          break;
        default:
          return { ok: false, error: `Unsupported field type: ${rawField.name}` };
      }
    }
    for (const key of Object.keys(fields)) {
      if (!allowedNames.has(key)) return { ok: false, error: `Unexpected form field: ${key}` };
    }
  }
  if (object(trigger.inputSchema)) {
    if (!matchesJsonSchema(fields, trigger.inputSchema as JsonSchema)) {
      return { ok: false, error: 'Form submission failed inputSchema validation' };
    }
  }
  return { ok: true };
}

function buildSyncHttpResponse(response: SyncWebhookResult): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers ?? {})) {
    const lower = name.toLowerCase();
    const allowed = ['content-type', 'content-language', 'etag', 'vary'].includes(lower) || (lower.startsWith('x-') && !lower.startsWith('x-forwarded-'));
    if (allowed && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) && typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value)) {
      try { headers.set(name, value); } catch {}
    }
  }
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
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
async function loadSimulatedStepIdsInTx(client: PoolClient, runRecordId: string): Promise<Set<string>> {
  const row = await client.query<{ value_json: unknown }>(
    'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2',
    [SIMULATED_STEPS_NAMESPACE, runRecordId],
  );
  return extractSimulatedStepIds(row.rows[0]?.value_json);
}

async function persistSimulatedStepIdsInTx(
  client: PoolClient,
  orgId: string,
  runRecordId: string,
  stepIds: readonly string[],
): Promise<void> {
  const unique = [...new Set(stepIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (unique.length === 0) return;
  const patch: Record<string, true> = {};
  for (const id of unique) patch[id] = true;
  await client.query(
    `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
     VALUES ($1,$2,$3,jsonb_build_object('step_ids', $4::jsonb),NULL)
     ON CONFLICT (org_id,namespace,key) DO UPDATE
       SET value_json = jsonb_build_object(
             'step_ids',
             COALESCE(fl_state_kv.value_json->'step_ids', '{}'::jsonb) || (EXCLUDED.value_json->'step_ids')
           ),
           updated_at = now()`,
    [orgId, SIMULATED_STEPS_NAMESPACE, runRecordId, JSON.stringify(patch)],
  );
}

async function loadLiveStepIdsInTx(client: PoolClient, runRecordId: string): Promise<Set<string>> {
  const row = await client.query<{ value_json: unknown }>(
    'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2',
    [LIVE_STEPS_NAMESPACE, runRecordId],
  );
  return extractLiveStepIds(row.rows[0]?.value_json);
}

async function persistLiveStepIdsInTx(
  client: PoolClient,
  orgId: string,
  runRecordId: string,
  stepIds: readonly string[],
): Promise<void> {
  const unique = [...new Set(stepIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (unique.length === 0) return;
  const patch: Record<string, true> = {};
  for (const id of unique) patch[id] = true;
  await client.query(
    `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
     VALUES ($1,$2,$3,jsonb_build_object('step_ids', $4::jsonb),NULL)
     ON CONFLICT (org_id,namespace,key) DO UPDATE
       SET value_json = jsonb_build_object(
             'step_ids',
             COALESCE(fl_state_kv.value_json->'step_ids', '{}'::jsonb) || (EXCLUDED.value_json->'step_ids')
           ),
           updated_at = now()`,
    [orgId, LIVE_STEPS_NAMESPACE, runRecordId, JSON.stringify(patch)],
  );
}
async function loadRunProvenanceKvInTx(
  client: PoolClient,
  orgId: string,
  runRecordId: string,
): Promise<{
  readonly simulatedStepIds: Set<string>;
  readonly liveStepIds: Set<string>;
  readonly stepChildProvenance: Map<string, StepChildProvenance>;
}> {
  const rows = await client.query<{ namespace: string; value_json: unknown }>(
    'SELECT namespace, value_json FROM fl_state_kv WHERE org_id = $1 AND key = $2 AND namespace IN ($3, $4, $5)',
    [orgId, runRecordId, SIMULATED_STEPS_NAMESPACE, LIVE_STEPS_NAMESPACE, STEP_CHILD_PROVENANCE_NAMESPACE],
  );
  let simulatedStepIds = new Set<string>();
  let liveStepIds = new Set<string>();
  let stepChildProvenance = new Map<string, StepChildProvenance>();
  for (const row of rows.rows) {
    if (row.namespace === SIMULATED_STEPS_NAMESPACE) {
      simulatedStepIds = extractSimulatedStepIds(row.value_json);
    } else if (row.namespace === LIVE_STEPS_NAMESPACE) {
      liveStepIds = extractLiveStepIds(row.value_json);
    } else if (row.namespace === STEP_CHILD_PROVENANCE_NAMESPACE) {
      stepChildProvenance = extractStepChildProvenanceMap(row.value_json);
    }
  }
  return { simulatedStepIds, liveStepIds, stepChildProvenance };
}

async function persistStepChildProvenanceInTx(
  client: PoolClient,
  orgId: string,
  runRecordId: string,
  entries: ReadonlyArray<readonly [string, StepChildProvenance]>,
): Promise<void> {
  const patch: Record<string, { simulated_count: number; live_count: number; unattested_count: number }> = {};
  for (const [stepId, prov] of entries) {
    if (!stepId) continue;
    patch[stepId] = {
      simulated_count: prov.simulatedCount,
      live_count: prov.liveCount,
      unattested_count: prov.unattestedCount,
    };
  }
  if (Object.keys(patch).length === 0) return;
  await client.query(
    `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
     VALUES ($1,$2,$3,jsonb_build_object('steps', $4::jsonb),NULL)
     ON CONFLICT (org_id,namespace,key) DO UPDATE
       SET value_json = jsonb_build_object(
             'steps',
             COALESCE(fl_state_kv.value_json->'steps', '{}'::jsonb) || (EXCLUDED.value_json->'steps')
           ),
           updated_at = now()`,
    [orgId, STEP_CHILD_PROVENANCE_NAMESPACE, runRecordId, JSON.stringify(patch)],
  );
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
function resolveExternalSubflowPin(
  node: ObjectValue,
): { slug: string; versionId: string; pin: string } | null {
  const slug =
    typeof node.flowSlug === 'string' && node.flowSlug.trim()
      ? node.flowSlug.trim()
      : typeof node.slug === 'string' && node.slug.trim()
        ? node.slug.trim()
        : null;
  const versionId =
    typeof node.flowVersionId === 'string' && node.flowVersionId.trim()
      ? node.flowVersionId.trim()
      : null;
  return slug && versionId ? { slug, versionId, pin: `${slug}:${versionId}` } : null;
}

function canonicalizeExternalSubflowPins(definition: ObjectValue, depth = 0): ObjectValue {
  if (depth >= 8) return definition;
  const rewriteNodes = (nodes: unknown): { changed: boolean; value: unknown } => {
    if (!Array.isArray(nodes)) return { changed: false, value: nodes };
    let anyChanged = false;
    const out = nodes.map((raw) => {
      if (!object(raw)) return raw;
      if (raw.type === 'for_each') {
        if (Array.isArray(raw.body)) {
          const inner = rewriteNodes(raw.body);
          if (inner.changed) {
            anyChanged = true;
            return { ...raw, body: inner.value };
          }
          return raw;
        }
        if (object(raw.body) && Array.isArray(raw.body.nodes)) {
          const inner = rewriteNodes(raw.body.nodes);
          if (inner.changed) {
            anyChanged = true;
            return { ...raw, body: { ...raw.body, nodes: inner.value } };
          }
        }
        return raw;
      }
      if (raw.type === 'subflow') {
        if (object(raw.definition)) {
          const nextDef = canonicalizeExternalSubflowPins(raw.definition, depth + 1);
          if (nextDef !== raw.definition) {
            anyChanged = true;
            return { ...raw, definition: nextDef };
          }
          return raw;
        }
        const ref = resolveExternalSubflowPin(raw);
        if (!ref) return raw;
        const alreadyCanonical =
          raw.flowSlug === ref.slug &&
          raw.flowVersionId === ref.versionId &&
          !Object.hasOwn(raw, 'slug');
        if (alreadyCanonical) return raw;
        const next: ObjectValue = { ...raw, flowSlug: ref.slug, flowVersionId: ref.versionId };
        delete next.slug;
        anyChanged = true;
        return next;
      }
      return raw;
    });
    return anyChanged ? { changed: true, value: out } : { changed: false, value: nodes };
  };
  const rewritten = rewriteNodes(definition.nodes);
  return rewritten.changed ? { ...definition, nodes: rewritten.value } : definition;
}

function selectSubflowsForDefinition(
  definition: ObjectValue,
  pool: Readonly<Record<string, ObjectValue>>,
  depth = 0,
  out: Record<string, ObjectValue> = {},
): Record<string, ObjectValue> {
  if (depth >= 8) return out;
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
    const ref = resolveExternalSubflowPin(node);
    if (!ref || Object.hasOwn(out, ref.pin)) continue;
    const snapshot = Object.hasOwn(pool, ref.pin) ? pool[ref.pin] : undefined;
    if (snapshot && object(snapshot)) {
      out[ref.pin] = snapshot;
      selectSubflowsForDefinition(snapshot, pool, depth + 1, out);
    }
  }
  return out;
}

function collectExternalSubflowRefs(
  definition: ObjectValue,
  out: Array<{ slug: string; versionId: string; pin: string }>,
  seenPins: Set<string>,
  resolved: Readonly<Record<string, ObjectValue>>,
): void {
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
    const ref = resolveExternalSubflowPin(node);
    if (!ref || Object.hasOwn(resolved, ref.pin) || seenPins.has(ref.pin)) continue;
    seenPins.add(ref.pin);
    out.push(ref);
  }
}

async function resolveSubflowSnapshotsBatch(
  client: PoolClient,
  definitions: readonly ObjectValue[],
  resolved: Record<string, ObjectValue> = {},
  startDepth = 0,
): Promise<Record<string, ObjectValue>> {
  let frontier: ObjectValue[] = [...definitions];
  for (let depth = startDepth; depth < 8 && frontier.length > 0; depth++) {
    const refs: Array<{ slug: string; versionId: string; pin: string }> = [];
    const seenPins = new Set<string>();
    for (const def of frontier) {
      collectExternalSubflowRefs(def, refs, seenPins, resolved);
    }
    if (refs.length === 0) break;
    const res = await client.query<{ slug: string; version_id: string; definition_json: ObjectValue }>(
      `SELECT f.slug, v.id AS version_id, v.definition_json
       FROM UNNEST($1::text[], $2::text[]) AS u(slug, version_id)
       JOIN fl_flows f ON f.slug = u.slug
       JOIN fl_flow_versions v ON v.org_id = f.org_id AND v.flow_id = f.id AND v.id = u.version_id`,
      [refs.map(r => r.slug), refs.map(r => r.versionId)],
    );
    const nextFrontier: ObjectValue[] = [];
    for (const row of res.rows) {
      const snapshot = row.definition_json;
      if (!snapshot || !object(snapshot)) continue;
      const pin = `${row.slug}:${row.version_id}`;
      if (Object.hasOwn(resolved, pin)) continue;
      resolved[pin] = snapshot;
      nextFrontier.push(snapshot);
    }
    frontier = nextFrontier;
  }
  return resolved;
}

async function resolveSubflowSnapshots(
  client: PoolClient,
  definition: ObjectValue,
  depth = 0,
  resolved: Record<string, ObjectValue> = {},
): Promise<Record<string, ObjectValue>> {
  return resolveSubflowSnapshotsBatch(client, [definition], resolved, depth);
}
async function markVersionStrictHttpV1(client: PoolClient, orgId: string, versionId: string): Promise<void> {
  await client.query(
    'INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,$2,$3,$4,NULL) ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()',
    [orgId, STRICT_HTTP_VERSIONS_NAMESPACE, versionId, JSON.stringify({ strict: true })],
  );
}
async function markVersionsStrictHttpV1Batch(client: PoolClient, orgId: string, versionIds: readonly string[]): Promise<void> {
  const uniqueSorted = [...new Set(versionIds)].sort();
  if (uniqueSorted.length === 0) return;
  await client.query(
    `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
     SELECT $1,$2,u.key,$3::jsonb,NULL
     FROM UNNEST($4::text[]) AS u(key)
     ORDER BY u.key
     ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()`,
    [orgId, STRICT_HTTP_VERSIONS_NAMESPACE, JSON.stringify({ strict: true }), uniqueSorted],
  );
}
async function hasStrictHttpV1Marker(client: PoolClient, versionId: string): Promise<boolean> {
  const res = await client.query<{ key: string }>(
    'SELECT key FROM fl_state_kv WHERE namespace=$1 AND key=$2 LIMIT 1',
    [STRICT_HTTP_VERSIONS_NAMESPACE, versionId],
  );
  return res.rows.length > 0;
}
async function loadStrictHttpV1Markers(client: PoolClient, versionIds: readonly string[]): Promise<Set<string>> {
  const uniqueIds = [...new Set(versionIds)];
  if (uniqueIds.length === 0) return new Set();
  const res = await client.query<{ key: string }>(
    'SELECT key FROM fl_state_kv WHERE namespace=$1 AND key = ANY($2::text[])',
    [STRICT_HTTP_VERSIONS_NAMESPACE, uniqueIds],
  );
  return new Set(res.rows.map(r => r.key));
}
async function markVersionActivated(client: PoolClient, orgId: string, versionId: string): Promise<void> {
  await client.query(
    'INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,$2,$3,$4,NULL) ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()',
    [orgId, ACTIVATED_VERSIONS_NAMESPACE, versionId, JSON.stringify({ activated: true })],
  );
}
async function wasVersionPreviouslyActivated(client: PoolClient, flowId: string, versionId: string): Promise<boolean> {
  const marked = await client.query<{ key: string }>(
    'SELECT key FROM fl_state_kv WHERE namespace=$1 AND key=$2 LIMIT 1',
    [ACTIVATED_VERSIONS_NAMESPACE, versionId],
  );
  if (marked.rows.length > 0) return true;
  const sub = await client.query<{ id: string }>(
    'SELECT id FROM fl_trigger_subscriptions WHERE flow_id=$1 AND flow_version_id=$2 LIMIT 1',
    [flowId, versionId],
  );
  if (sub.rows.length > 0) return true;
  const audit = await client.query<{ id: string }>(
    "SELECT id FROM fl_audit_log WHERE action='flow.published' AND metadata_json->>'flow_version_id'=$1 LIMIT 1",
    [versionId],
  );
  return audit.rows.length > 0;
}
async function enqueueScheduleOutbox(client: PoolClient, orgId: string, ops: ScheduleSyncPlan): Promise<void> {
  const entries = new Map<string, string>();
  for (const req of ops.toSync) {
    const key = req.scheduleId;
    const isPoll = req.scheduleId.startsWith(POLL_SCHEDULE_PREFIX);
    const actionVer = typeof req.actionVersion === 'number' ? req.actionVersion : 0;
    const def = object(req.definition) ? req.definition : undefined;
    const needsV2 =
      (isPoll && actionVer >= 2) ||
      (!isPoll && actionVer >= 3) ||
      definitionRequiresV2Bridge(def, req.subflows);
    entries.set(
      key,
      JSON.stringify({ op: needsV2 ? 'sync_v2' : 'sync', request: req, ownerFlowId: req.flowId, ownerFlowSlug: req.flowSlug }),
    );
  }
  for (const del of ops.toDelete) {
    entries.set(
      del.scheduleId,
      JSON.stringify({ op: 'delete', scheduleId: del.scheduleId, ...(del.ownerFlowId ? { ownerFlowId: del.ownerFlowId } : {}) }),
    );
  }
  if (entries.size === 0) return;
  const sorted = [...entries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  await client.query(
    `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
     SELECT $1,$2,u.key,u.value_json,NULL
     FROM UNNEST($3::text[],$4::jsonb[]) AS u(key,value_json)
     ORDER BY u.key
     ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()`,
    [orgId, SCHEDULE_OUTBOX_NAMESPACE, sorted.map(([k]) => k), sorted.map(([, v]) => v)],
  );
}
async function collectOwnedOutboxScheduleIds(
  client: PoolClient,
  ownerFlowIds: ReadonlySet<string>,
  ownerFlowSlugs: ReadonlySet<string>,
  explicitScheduleIds: ReadonlySet<string>,
): Promise<Set<string>> {
  const owned = new Set<string>(explicitScheduleIds);
  for (const slug of ownerFlowSlugs) owned.add(`${POLL_SCHEDULE_PREFIX}${slug}`);
  const queued = await client.query<{ key: string; value_json: unknown }>(
    'SELECT key,value_json FROM fl_state_kv WHERE namespace=$1 ORDER BY key',
    [SCHEDULE_OUTBOX_NAMESPACE],
  );
  const legacyDeleteIds: string[] = [];
  for (const row of queued.rows) {
    const item = row.value_json;
    if (!object(item)) continue;
    const ownerFlowId =
      typeof item.ownerFlowId === 'string'
        ? item.ownerFlowId
        : object(item.request) && typeof item.request.flowId === 'string'
          ? item.request.flowId
          : undefined;
    const ownerFlowSlug =
      typeof item.ownerFlowSlug === 'string'
        ? item.ownerFlowSlug
        : object(item.request) && typeof item.request.flowSlug === 'string'
          ? item.request.flowSlug
          : undefined;
    if (ownerFlowId !== undefined || ownerFlowSlug !== undefined) {
      if (
        (ownerFlowId !== undefined && ownerFlowIds.has(ownerFlowId)) ||
        (ownerFlowSlug !== undefined && ownerFlowSlugs.has(ownerFlowSlug))
      ) {
        owned.add(row.key);
      }
    } else if (item.op === 'delete' && typeof item.scheduleId === 'string' && !owned.has(row.key)) {
      legacyDeleteIds.push(item.scheduleId);
    }
  }
  if (legacyDeleteIds.length > 0 && ownerFlowIds.size > 0) {
    const owners = await client.query<{ schedule_id: string; flow_id: string }>(
      `SELECT DISTINCT ON (schedule_id) schedule_id, flow_id
       FROM fl_trigger_subscriptions
       WHERE schedule_id = ANY($1::text[])
       ORDER BY schedule_id, enabled DESC, updated_at DESC, created_at DESC, id DESC`,
      [legacyDeleteIds],
    );
    for (const row of owners.rows) {
      if (ownerFlowIds.has(row.flow_id)) owned.add(row.schedule_id);
    }
  }
  return owned;
}
function parseAgentHandoffRequest(body: unknown): { ok: true; value: ControlPlaneHandoffArgs } | { ok: false; error: string } {
  if (!object(body) || Object.keys(body).some(key => !AGENT_HANDOFF_REQUEST_KEYS.has(key))) {
    return { ok: false, error: 'invalid_handoff_request' };
  }
  const { targetFlowSlug, senderAgent, responderAgent, correlationId, input, expectedOutputSchema, replyChannel, ttlSeconds, idempotencyKey } = body;
  if (typeof targetFlowSlug !== 'string') return { ok: false, error: 'invalid_target_flow_slug' };
  if (typeof senderAgent !== 'string') return { ok: false, error: 'invalid_sender_agent' };
  if (responderAgent !== undefined && typeof responderAgent !== 'string') return { ok: false, error: 'invalid_responder_agent' };
  if (typeof correlationId !== 'string') return { ok: false, error: 'invalid_correlation_id' };
  if (!object(input)) return { ok: false, error: 'invalid_input' };
  if (expectedOutputSchema !== undefined && !object(expectedOutputSchema)) return { ok: false, error: 'invalid_expected_output_schema' };
  if (ttlSeconds !== undefined && (typeof ttlSeconds !== 'number' || !Number.isSafeInteger(ttlSeconds))) return { ok: false, error: 'invalid_ttl_seconds' };
  if (idempotencyKey !== undefined && typeof idempotencyKey !== 'string') return { ok: false, error: 'invalid_idempotency_key' };
  let channel: ControlPlaneHandoffReplyChannel | undefined;
  if (replyChannel !== undefined) {
    if (!object(replyChannel)) return { ok: false, error: 'invalid_reply_channel' };
    const keys = Object.keys(replyChannel).sort().join(',');
    if (replyChannel.kind === 'flow_event' && keys === 'eventName,kind' && typeof replyChannel.eventName === 'string') {
      channel = { kind: 'flow_event', eventName: replyChannel.eventName };
    } else if (replyChannel.kind === 'signed_webhook' && keys === 'kind,url' && typeof replyChannel.url === 'string') {
      channel = { kind: 'signed_webhook', url: replyChannel.url };
    } else {
      return { ok: false, error: 'invalid_reply_channel' };
    }
  }
  const value: ControlPlaneHandoffArgs = {
    targetFlowSlug,
    senderAgent,
    ...(typeof responderAgent === 'string' ? { responderAgent } : {}),
    correlationId,
    input,
    ...(object(expectedOutputSchema) ? { expectedOutputSchema } : {}),
    ...(channel ? { replyChannel: channel } : {}),
    ...(typeof ttlSeconds === 'number' ? { ttlSeconds } : {}),
    ...(typeof idempotencyKey === 'string' ? { idempotencyKey } : {}),
  };
  return { ok: true, value };
}
function agentHandoffArgsFormatError(args: ControlPlaneHandoffArgs): string | null {
  if (typeof args.targetFlowSlug !== 'string' || !slugPattern.test(args.targetFlowSlug)) return 'invalid_target_flow_slug';
  if (typeof args.senderAgent !== 'string' || !AGENT_HANDOFF_AGENT_ID_RE.test(args.senderAgent)) return 'invalid_sender_agent';
  if (args.responderAgent !== undefined && (typeof args.responderAgent !== 'string' || !AGENT_HANDOFF_AGENT_ID_RE.test(args.responderAgent))) {
    return 'invalid_responder_agent';
  }
  if (typeof args.correlationId !== 'string' || !AGENT_HANDOFF_AGENT_ID_RE.test(args.correlationId)) return 'invalid_correlation_id';
  if (!object(args.input)) return 'invalid_input';
  if (args.expectedOutputSchema !== undefined && !object(args.expectedOutputSchema)) return 'invalid_expected_output_schema';
  if (args.idempotencyKey !== undefined && (typeof args.idempotencyKey !== 'string' || !AGENT_HANDOFF_IDEMPOTENCY_KEY_RE.test(args.idempotencyKey))) {
    return 'invalid_idempotency_key';
  }
  const channel: unknown = args.replyChannel;
  if (channel === undefined) return null;
  if (!object(channel)) return 'invalid_reply_channel';
  const keys = Object.keys(channel).sort().join(',');
  if (channel.kind === 'flow_event') {
    return keys === 'eventName,kind' && typeof channel.eventName === 'string' && AGENT_EVENT_NAME_RE.test(channel.eventName)
      ? null
      : 'invalid_reply_channel';
  }
  if (channel.kind === 'signed_webhook') {
    return keys === 'kind,url' && typeof channel.url === 'string' && channel.url.length >= 12 && channel.url.length <= 512
      ? null
      : 'invalid_reply_channel';
  }
  return 'invalid_reply_channel';
}
function agentHandoffErrorStatus(error: McpControlPlaneError): 400 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503 {
  if (error.kind === 'forbidden') return 403;
  if (error.kind === 'invalid_params') {
    if (error.message === 'payload_too_large') return 413;
    return error.message.startsWith('callback_') ? 422 : 400;
  }
  if (error.message === 'handoff_signing_unconfigured' || error.message.startsWith('workflow_start_')) return 503;
  if (error.message === 'not_found') return 404;
  if (error.message === 'rate_limited') return 429;
  if (['flow_not_active', 'trigger_not_supported', 'trigger_disabled', 'conflicting_event_identity', 'idempotency_key_reused'].includes(error.message)) return 409;
  return 500;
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
    {
      status: 429,
      headers: {
        'content-type': 'application/json',
        'Retry-After': '60',
        ...(options?.redactDetails ? { 'Referrer-Policy': 'no-referrer' } : {}),
      },
    },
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
    "UPDATE fl_runs SET error_summary=CASE WHEN error_summary='uncertain_in_flight' THEN 'uncertain_reclaim' ELSE 'uncertain_start' END WHERE id=$1 AND status='pending' AND run_id=$2",
    [runRecordId, attemptRunId],
  );
}
async function markRunConfirmedStartedUnrecorded(client: PoolClient, runRecordId: string, attemptRunId: string): Promise<void> {
  await client.query(
    "UPDATE fl_runs SET status='running',error_summary='confirmed_started_unrecorded',lease_expires_at=NULL WHERE id=$1 AND status='pending' AND run_id=$2",
    [runRecordId, attemptRunId],
  );
}
async function markRunStartFailedRow(
  client: PoolClient,
  runRecordId: string,
  attemptRunId: string,
  summary: string,
  fallbackNowSec: number,
): Promise<number | null> {
  const updated = await client.query<{ started_sec?: number | string | null }>(
    "UPDATE fl_runs SET status='start_failed',finished_at=now(),lease_expires_at=NULL,error_summary=$3 WHERE id=$1 AND status='pending' AND run_id=$2 AND error_summary IS DISTINCT FROM 'uncertain_in_flight' RETURNING FLOOR(EXTRACT(EPOCH FROM started_at))::bigint AS started_sec",
    [runRecordId, attemptRunId, summary],
  );
  const row = updated.rows[0];
  if (!row) return null;
  const raw = row.started_sec;
  return typeof raw === 'number' && Number.isFinite(raw)
    ? raw
    : typeof raw === 'string' && /^-?\d+$/.test(raw)
      ? Number(raw)
      : fallbackNowSec;
}
async function markRunStartFailedAndRefundRow(
  client: PoolClient,
  orgId: string,
  runRecordId: string,
  attemptRunId: string,
  summary: string,
  fallbackNowSec: number,
): Promise<boolean> {
  const startedSec = await markRunStartFailedRow(client, runRecordId, attemptRunId, summary, fallbackNowSec);
  if (startedSec === null) return false;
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
interface DraftVersionRow extends VersionRow { version_num: number }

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

interface ScheduleDeleteOp {
  readonly scheduleId: string;
  readonly ownerFlowId?: string;
}

interface ScheduleSyncPlan {
  readonly toSync: SyncScheduleRequest[];
  readonly toDelete: ScheduleDeleteOp[];
}

const LEGACY_SCHEDULE_ACTION_VERSION = 2;
const SCHEDULE_ACTION_VERSION = 4;

interface SyncSchedulesOptions {
  readonly actionVersion?: number;
  readonly markStrict?: boolean;
  readonly allowDowngrade?: boolean;
  readonly skipLegacyUpgradeScheduleIds?: ReadonlySet<string>;
}

async function syncSchedules(
  client: PoolClient,
  orgId: string,
  schedules: NonNullable<FlowsConfigResources['schedules']>,
  flowScope?: string,
  options: SyncSchedulesOptions = {},
): Promise<ScheduleSyncPlan> {
  const targetActionVersion = options.actionVersion ?? SCHEDULE_ACTION_VERSION;
  const markStrict = options.markStrict ?? targetActionVersion >= 3;
  const allowDowngrade = options.allowDowngrade === true;
  const skipLegacyUpgradeScheduleIds = options.skipLegacyUpgradeScheduleIds;
  const latest = await client.query<{ snapshot_json: FlowsConfigResources }>('SELECT snapshot_json FROM fl_config_revisions ORDER BY applied_at DESC,id DESC LIMIT 1');
  const previous = new Map((latest.rows[0]?.snapshot_json.schedules ?? []).map(schedule => [schedule.slug, schedule]));
  const rows = await client.query<{ id: string; flow_id: string; flow_version_id: string; schedule_id: string; filter_ast: unknown }>("SELECT id,flow_id,flow_version_id,schedule_id,filter_ast FROM fl_trigger_subscriptions WHERE schedule_id IS NOT NULL AND trigger_kind='schedule' AND enabled=TRUE AND ($1::text IS NULL OR flow_id=$1) ORDER BY id FOR UPDATE", [flowScope ?? null]);
  const enabledSchedulesBySlug = new Map<string, NonNullable<FlowsConfigResources['schedules']>[number]>();
  const neededFlowSlugs = new Set<string>();
  for (const item of schedules) {
    if (item.enabled === false) continue;
    if (!enabledSchedulesBySlug.has(item.slug)) enabledSchedulesBySlug.set(item.slug, item);
    neededFlowSlugs.add(item.flowSlug);
  }
  const activeFlowsBySlug = new Map<string, { id: string; slug: string; active_version_id: string; definition_json: ObjectValue }>();
  if (neededFlowSlugs.size > 0) {
    const flowsRes = await client.query<{ id: string; slug: string; active_version_id: string; definition_json: ObjectValue }>(
      "SELECT f.id,f.slug,f.active_version_id,v.definition_json FROM fl_flows f JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id WHERE f.slug = ANY($1::text[]) AND f.status='active'",
      [[...neededFlowSlugs]],
    );
    for (const flow of flowsRes.rows) {
      activeFlowsBySlug.set(flow.slug, flow);
    }
  }
  const activeFlowList = [...activeFlowsBySlug.values()];
  const strictMarkers = !allowDowngrade && activeFlowList.length > 0
    ? await loadStrictHttpV1Markers(client, activeFlowList.map(f => f.active_version_id))
    : new Set<string>();
  const subflowPool = activeFlowList.length > 0
    ? await resolveSubflowSnapshotsBatch(client, activeFlowList.map(f => f.definition_json))
    : {};
  const retained = new Set<string>();
  const activeSlugs = new Set(enabledSchedulesBySlug.keys());
  const toDeleteMap = new Map<string, ScheduleDeleteOp>();
  const obsoleteSubscriptionIds: string[] = [];
  const toSync: SyncScheduleRequest[] = [];
  for (const row of rows.rows) {
    const schedule = enabledSchedulesBySlug.get(row.schedule_id);
    const flow = schedule ? activeFlowsBySlug.get(schedule.flowSlug) : undefined;
    const rowActionVer = object(row.filter_ast) && typeof row.filter_ast.actionVersion === 'number' ? row.filter_ast.actionVersion : 0;
    const isSkippedLegacy = skipLegacyUpgradeScheduleIds?.has(row.schedule_id) === true;
    let actionVersionCurrent = isSkippedLegacy || rowActionVer === targetActionVersion;
    if (!actionVersionCurrent && !allowDowngrade && flow?.active_version_id && rowActionVer >= SCHEDULE_ACTION_VERSION) {
      if (strictMarkers.has(flow.active_version_id)) {
        actionVersionCurrent = true;
      } else {
        const subflows = selectSubflowsForDefinition(flow.definition_json, subflowPool);
        if (definitionRequiresV2Bridge(flow.definition_json, subflows)) {
          actionVersionCurrent = true;
        }
      }
    }
    if (schedule && actionVersionCurrent && flow?.id === row.flow_id && flow.active_version_id === row.flow_version_id && previous.has(schedule.slug) && canonicalizeJson(previous.get(schedule.slug)) === canonicalizeJson(schedule) && !retained.has(schedule.slug)) retained.add(schedule.slug);
    else {
      obsoleteSubscriptionIds.push(row.id);
      if (!activeSlugs.has(row.schedule_id)) toDeleteMap.set(row.schedule_id, { scheduleId: row.schedule_id, ownerFlowId: row.flow_id });
    }
  }
  if (obsoleteSubscriptionIds.length > 0) {
    await client.query('UPDATE fl_trigger_subscriptions SET enabled=FALSE,updated_at=now() WHERE id = ANY($1::text[])', [obsoleteSubscriptionIds]);
  }
  const insertIds: string[] = [];
  const insertFlowIds: string[] = [];
  const insertFlowVersionIds: string[] = [];
  const insertScheduleIds: string[] = [];
  const insertFilterAsts: string[] = [];
  const strictVersionsToMark = new Set<string>();
  for (const schedule of schedules) {
    if (schedule.enabled === false || retained.has(schedule.slug)) continue;
    const flow = activeFlowsBySlug.get(schedule.flowSlug);
    if (!flow?.active_version_id) throw new Error('Schedule references an unpublished flow');
    if (object(flow.definition_json.trigger) && flow.definition_json.trigger.type === 'poll') {
      throw new Error('Poll flows manage their own poll schedule and cannot attach explicit schedules');
    }
    const subflows = selectSubflowsForDefinition(flow.definition_json, subflowPool);
    const requiresV2 = definitionRequiresV2Bridge(flow.definition_json, subflows, { isScheduleInvocation: true });
    const alreadyStrict = !allowDowngrade && strictMarkers.has(flow.active_version_id);
    const isSkippedLegacy = skipLegacyUpgradeScheduleIds?.has(schedule.slug) === true;
    const effectiveRowVersion =
      alreadyStrict
        ? SCHEDULE_ACTION_VERSION
        : isSkippedLegacy
          ? LEGACY_SCHEDULE_ACTION_VERSION
          : requiresV2
            ? SCHEDULE_ACTION_VERSION
            : targetActionVersion;
    insertIds.push(randomUUID());
    insertFlowIds.push(flow.id);
    insertFlowVersionIds.push(flow.active_version_id);
    insertScheduleIds.push(schedule.slug);
    insertFilterAsts.push(JSON.stringify({ actionVersion: effectiveRowVersion }));
    if (!isSkippedLegacy && (markStrict || requiresV2)) {
      strictMarkers.add(flow.active_version_id);
      strictVersionsToMark.add(flow.active_version_id);
    }
    toSync.push({
      orgId,
      scheduleId: schedule.slug,
      flowId: flow.id,
      flowSlug: schedule.flowSlug,
      flowVersionId: flow.active_version_id,
      actionVersion: effectiveRowVersion,
      cron: schedule.cron,
      timezone: schedule.timezone,
      ...(schedule.overlapPolicy === undefined ? {} : { overlapPolicy: schedule.overlapPolicy }),
      definition: flow.definition_json,
      ...(Object.keys(subflows).length > 0 ? { subflows } : {}),
      enabled: true,
    });
  }
  if (insertIds.length > 0) {
    await client.query(
      `INSERT INTO fl_trigger_subscriptions (id,org_id,flow_id,flow_version_id,trigger_kind,schedule_id,filter_ast,enabled)
       SELECT u.id,$1,u.flow_id,u.flow_version_id,'schedule',u.schedule_id,u.filter_ast,TRUE
       FROM UNNEST($2::text[],$3::text[],$4::text[],$5::text[],$6::jsonb[]) WITH ORDINALITY AS u(id,flow_id,flow_version_id,schedule_id,filter_ast,ord)
       ORDER BY u.ord`,
      [orgId, insertIds, insertFlowIds, insertFlowVersionIds, insertScheduleIds, insertFilterAsts],
    );
  }
  if (strictVersionsToMark.size > 0) {
    await markVersionsStrictHttpV1Batch(client, orgId, [...strictVersionsToMark]);
  }
  return {
    toSync,
    toDelete: [...toDeleteMap.values()].sort((x, y) => (x.scheduleId < y.scheduleId ? -1 : x.scheduleId > y.scheduleId ? 1 : 0)),
  };
}

async function syncPollSchedules(
  client: PoolClient,
  orgId: string,
  flowScope?: string,
  options: {
    readonly actionVersion?: number;
    readonly markStrict?: boolean;
    readonly allowDowngrade?: boolean;
    readonly skipLegacyUpgradeScheduleIds?: ReadonlySet<string>;
  } = {},
): Promise<ScheduleSyncPlan> {
  const defaultPollActionVersion = options.actionVersion ?? POLL_ACTION_VERSION;
  const markStrict = options.markStrict ?? defaultPollActionVersion >= POLL_ACTION_VERSION;
  const allowDowngrade = options.allowDowngrade === true;
  const skipLegacyUpgradeScheduleIds = options.skipLegacyUpgradeScheduleIds;
  const existingRows = await client.query<{ id: string; flow_id: string; flow_version_id: string; schedule_id: string; filter_ast: unknown }>(
    "SELECT id,flow_id,flow_version_id,schedule_id,filter_ast FROM fl_trigger_subscriptions WHERE schedule_id IS NOT NULL AND trigger_kind='poll' AND enabled=TRUE AND ($1::text IS NULL OR flow_id=$1) ORDER BY id FOR UPDATE",
    [flowScope ?? null],
  );
  const activeFlows = await client.query<{ id: string; slug: string; active_version_id: string; definition_json: ObjectValue }>(
    "SELECT f.id,f.slug,f.active_version_id,v.definition_json FROM fl_flows f JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id WHERE f.status='active' AND ($1::text IS NULL OR f.id=$1) ORDER BY f.slug",
    [flowScope ?? null],
  );
  const pollFlows: Array<{
    flow: { id: string; slug: string; active_version_id: string; definition_json: ObjectValue };
    scheduleId: string;
    cron?: string;
    intervalSec?: number;
    timezone?: string;
  }> = [];
  for (const flow of activeFlows.rows) {
    const trig = object(flow.definition_json.trigger) ? flow.definition_json.trigger : null;
    if (!trig || trig.type !== 'poll') continue;
    const scheduleId = `${POLL_SCHEDULE_PREFIX}${flow.slug}`;
    const cron = typeof trig.cron === 'string' ? trig.cron : undefined;
    const intervalSec = typeof trig.intervalSec === 'number' && Number.isSafeInteger(trig.intervalSec) ? trig.intervalSec : undefined;
    if ((cron === undefined) === (intervalSec === undefined)) continue;
    const timezone = typeof trig.timezone === 'string' ? trig.timezone : undefined;
    pollFlows.push({
      flow,
      scheduleId,
      ...(cron !== undefined ? { cron } : {}),
      ...(intervalSec !== undefined ? { intervalSec } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
    });
  }
  const subflowPool = pollFlows.length > 0
    ? await resolveSubflowSnapshotsBatch(client, pollFlows.map(p => p.flow.definition_json))
    : {};
  const strictMarkers = !allowDowngrade && pollFlows.length > 0
    ? await loadStrictHttpV1Markers(client, pollFlows.map(p => p.flow.active_version_id))
    : new Set<string>();
  const desiredPoll = new Map<string, { flowId: string; flowSlug: string; versionId: string; definition: ObjectValue; subflows: Record<string, ObjectValue>; fingerprint: ObjectValue; actionVersion: number; requiresV2: boolean; isSkippedLegacy: boolean; cron?: string; intervalSec?: number; timezone?: string }>();
  for (const { flow, scheduleId, cron, intervalSec, timezone } of pollFlows) {
    const subflows = selectSubflowsForDefinition(flow.definition_json, subflowPool);
    const requiresV2 = definitionRequiresV2Bridge(flow.definition_json, subflows);
    const alreadyStrict = !allowDowngrade && strictMarkers.has(flow.active_version_id);
    const isSkippedLegacy = skipLegacyUpgradeScheduleIds?.has(scheduleId) === true;
    const effectiveActionVersion = alreadyStrict
      ? POLL_ACTION_VERSION
      : isSkippedLegacy
        ? LEGACY_POLL_ACTION_VERSION
        : requiresV2
          ? POLL_ACTION_VERSION
          : defaultPollActionVersion;
    const fingerprint: ObjectValue = {
      actionVersion: effectiveActionVersion,
      flowVersionId: flow.active_version_id,
      ...(cron !== undefined ? { cron } : {}),
      ...(intervalSec !== undefined ? { intervalSec } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
    };
    desiredPoll.set(scheduleId, {
      flowId: flow.id,
      flowSlug: flow.slug,
      versionId: flow.active_version_id,
      definition: flow.definition_json,
      subflows,
      fingerprint,
      actionVersion: effectiveActionVersion,
      requiresV2,
      isSkippedLegacy,
      ...(cron !== undefined ? { cron } : {}),
      ...(intervalSec !== undefined ? { intervalSec } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
    });
  }
  const retained = new Set<string>();
  const toDeleteMap = new Map<string, ScheduleDeleteOp>();
  const obsoleteSubscriptionIds: string[] = [];
  const toSync: SyncScheduleRequest[] = [];
  for (const row of existingRows.rows) {
    const want = desiredPoll.get(row.schedule_id);
    const isSkippedLegacy = skipLegacyUpgradeScheduleIds?.has(row.schedule_id) === true;
    const cadenceMatches =
      want !== undefined &&
      object(row.filter_ast) &&
      row.filter_ast.flowVersionId === want.versionId &&
      row.filter_ast.cron === want.cron &&
      row.filter_ast.intervalSec === want.intervalSec &&
      row.filter_ast.timezone === want.timezone;
    if (
      want &&
      row.flow_id === want.flowId &&
      row.flow_version_id === want.versionId &&
      object(row.filter_ast) &&
      (canonicalizeJson(row.filter_ast) === canonicalizeJson(want.fingerprint) || (isSkippedLegacy && cadenceMatches)) &&
      !retained.has(row.schedule_id)
    ) {
      retained.add(row.schedule_id);
    } else {
      obsoleteSubscriptionIds.push(row.id);
      if (!want) toDeleteMap.set(row.schedule_id, { scheduleId: row.schedule_id, ownerFlowId: row.flow_id });
    }
  }
  if (obsoleteSubscriptionIds.length > 0) {
    await client.query('UPDATE fl_trigger_subscriptions SET enabled=FALSE,updated_at=now() WHERE id = ANY($1::text[])', [obsoleteSubscriptionIds]);
  }
  const insertIds: string[] = [];
  const insertFlowIds: string[] = [];
  const insertFlowVersionIds: string[] = [];
  const insertScheduleIds: string[] = [];
  const insertFilterAsts: string[] = [];
  const strictVersionsToMark = new Set<string>();
  for (const [scheduleId, want] of desiredPoll.entries()) {
    if (retained.has(scheduleId)) continue;
    insertIds.push(randomUUID());
    insertFlowIds.push(want.flowId);
    insertFlowVersionIds.push(want.versionId);
    insertScheduleIds.push(scheduleId);
    insertFilterAsts.push(JSON.stringify(want.fingerprint));
    if (!want.isSkippedLegacy && ((markStrict && want.actionVersion >= POLL_ACTION_VERSION) || want.requiresV2)) {
      strictVersionsToMark.add(want.versionId);
    }
    toSync.push({
      orgId,
      scheduleId,
      flowId: want.flowId,
      flowSlug: want.flowSlug,
      flowVersionId: want.versionId,
      actionVersion: want.actionVersion,
      ...(want.cron !== undefined ? { cron: want.cron } : { intervalSec: want.intervalSec }),
      ...(want.timezone !== undefined ? { timezone: want.timezone } : {}),
      overlapPolicy: 'skip',
      definition: want.definition,
      ...(Object.keys(want.subflows).length > 0 ? { subflows: want.subflows } : {}),
      enabled: true,
    });
  }
  if (insertIds.length > 0) {
    await client.query(
      `INSERT INTO fl_trigger_subscriptions (id,org_id,flow_id,flow_version_id,trigger_kind,schedule_id,filter_ast,enabled)
       SELECT u.id,$1,u.flow_id,u.flow_version_id,'poll',u.schedule_id,u.filter_ast,TRUE
       FROM UNNEST($2::text[],$3::text[],$4::text[],$5::text[],$6::jsonb[]) WITH ORDINALITY AS u(id,flow_id,flow_version_id,schedule_id,filter_ast,ord)
       ORDER BY u.ord`,
      [orgId, insertIds, insertFlowIds, insertFlowVersionIds, insertScheduleIds, insertFilterAsts],
    );
  }
  if (strictVersionsToMark.size > 0) {
    await markVersionsStrictHttpV1Batch(client, orgId, [...strictVersionsToMark]);
  }
  return {
    toSync,
    toDelete: [...toDeleteMap.values()].sort((x, y) => (x.scheduleId < y.scheduleId ? -1 : x.scheduleId > y.scheduleId ? 1 : 0)),
  };
}

function applySyncValidationMask(row: ObjectValue, nowSec: number): ObjectValue {
  const marker = row.sync_validation_marker;
  if (row.status !== 'succeeded' || !object(marker)) return row;
  if (marker.rejected === true) {
    return { ...row, status: 'failed', error_summary: 'output_rejected' };
  }
  const leaseUntil =
    typeof marker.lease_until === 'number' && Number.isFinite(marker.lease_until)
      ? marker.lease_until
      : 0;
  if (nowSec < leaseUntil) {
    return { ...row, status: 'running' };
  }
  return { ...row, status: 'failed', error_summary: 'output_validation_incomplete' };
}

// The steps of one run that wait for approval.
function waitingStepsSql(orgId: string, runRecordId: string): string {
  return `SELECT 1 AS waits FROM fl_run_steps s WHERE s.org_id = ${orgId} AND s.run_record_id = ${runRecordId} AND s.status = 'waiting_approval'`;
}

// A definition also holds filters and secret references, so a list reads only these three.
function triggerColumns(definition: string): string {
  return `${definition}->'trigger'->>'type' AS trigger_type, ${definition}->'trigger'->>'eventName' AS trigger_event_name, ${definition}->'trigger'->>'provider' AS trigger_provider`;
}

function triggerSummary(row: ObjectValue): ObjectValue | null {
  if (typeof row.trigger_type !== 'string') return null;
  return {
    type: row.trigger_type,
    ...(typeof row.trigger_event_name === 'string' ? { event_name: row.trigger_event_name } : {}),
    ...(typeof row.trigger_provider === 'string' ? { provider: row.trigger_provider } : {}),
  };
}

function markValidationIncomplete(
  client: PoolClient,
  orgId: string,
  runRecordId: string,
  expiredLeaseUntilSec?: number | null,
) {
  if (expiredLeaseUntilSec !== undefined) {
    const validLease =
      typeof expiredLeaseUntilSec === 'number' && Number.isFinite(expiredLeaseUntilSec) && expiredLeaseUntilSec > 0
        ? expiredLeaseUntilSec
        : null;
    return client.query(
      `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
       VALUES (
         $1,$2,$3,
         CASE
           WHEN $4::double precision IS NOT NULL THEN jsonb_build_object(
             'incomplete', true,
             'lease_until', 0,
             'failed_at_ms', LEAST($4::double precision * 1000.0, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::double precision)
           )
           ELSE '{"incomplete":true,"lease_until":0}'::jsonb
         END,
         NULL
       )
       ON CONFLICT (org_id,namespace,key) DO UPDATE
         SET value_json = CASE
               WHEN jsonb_typeof(fl_state_kv.value_json->'failed_at_ms') = 'number' THEN jsonb_build_object(
                 'incomplete', true,
                 'lease_until', 0,
                 'failed_at_ms', (fl_state_kv.value_json->'failed_at_ms')::double precision
               )
               WHEN $4::double precision IS NOT NULL THEN jsonb_build_object(
                 'incomplete', true,
                 'lease_until', 0,
                 'failed_at_ms', LEAST($4::double precision * 1000.0, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::double precision)
               )
               ELSE '{"incomplete":true,"lease_until":0}'::jsonb
             END,
             expires_at=NULL,
             updated_at=now()`,
      [orgId, SYNC_OUTPUT_VALIDATION_NAMESPACE, runRecordId, validLease],
    );
  }
  return client.query(
    `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
     VALUES (
       $1,$2,$3,
       jsonb_build_object(
         'incomplete', true,
         'lease_until', 0,
         'failed_at_ms', (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::double precision
       ),
       NULL
     )
     ON CONFLICT (org_id,namespace,key) DO UPDATE
       SET value_json = jsonb_build_object(
             'incomplete', true,
             'lease_until', 0,
             'failed_at_ms',
             COALESCE(
               (CASE WHEN jsonb_typeof(fl_state_kv.value_json->'failed_at_ms') = 'number' THEN (fl_state_kv.value_json->'failed_at_ms')::double precision END),
               (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::double precision
             )
           ),
           expires_at=NULL,
           updated_at=now()`,
    [orgId, SYNC_OUTPUT_VALIDATION_NAMESPACE, runRecordId],
  );
}

function markValidationIncompleteForAttempt(
  client: PoolClient,
  orgId: string,
  runRecordId: string,
  attemptRunId: string,
) {
  return client.query(
    `UPDATE fl_state_kv
     SET value_json = jsonb_build_object(
           'incomplete', true,
           'lease_until', 0,
           'attempt_run_id', COALESCE(fl_state_kv.value_json->>'attempt_run_id', $4::text),
           'failed_at_ms',
           COALESCE(
             (CASE WHEN jsonb_typeof(fl_state_kv.value_json->'failed_at_ms') = 'number' THEN (fl_state_kv.value_json->'failed_at_ms')::double precision END),
             (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::double precision
           )
         ),
         expires_at=NULL,
         updated_at=now()
     WHERE org_id=$1
       AND namespace=$2
       AND key=$3
       AND (value_json->>'attempt_run_id' IS NULL OR value_json->>'attempt_run_id'=$4)`,
    [orgId, SYNC_OUTPUT_VALIDATION_NAMESPACE, runRecordId, attemptRunId],
  );
}

async function isSyncAttemptOwnerInTx(
  client: PoolClient,
  runRecordId: string,
  attemptRunId: string,
): Promise<{ owned: boolean; lockedStatus?: string; lockedRunId?: string; lockedErr?: string | null; marker?: unknown }> {
  const locked = await client.query<{ status: string; run_id: string; error_summary: string | null }>(
    'SELECT status,run_id,error_summary FROM fl_runs WHERE id=$1 FOR UPDATE',
    [runRecordId],
  );
  const lockedRow = locked.rows[0];
  const lockedStatus = lockedRow?.status;
  const lockedRunId = lockedRow?.run_id;
  const lockedErr = lockedRow?.error_summary ?? null;
  const markerRes = await client.query<{ value_json: unknown }>(
    'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2',
    [SYNC_OUTPUT_VALIDATION_NAMESPACE, runRecordId],
  );
  const marker = markerRes.rows[0]?.value_json;
  if (lockedStatus !== undefined && marker === undefined) {
    return { owned: false, lockedStatus, lockedRunId, lockedErr, marker };
  }
  if (object(marker) && typeof marker.attempt_run_id === 'string' && marker.attempt_run_id !== attemptRunId) {
    return { owned: false, lockedStatus, lockedRunId, lockedErr, marker };
  }
  if (
    typeof lockedRunId === 'string' &&
    lockedRunId.startsWith('pending:') &&
    lockedRunId !== attemptRunId &&
    lockedStatus !== 'timed_out'
  ) {
    return { owned: false, lockedStatus, lockedRunId, lockedErr, marker };
  }
  return { owned: true, lockedStatus, lockedRunId, lockedErr, marker };
}

async function lookupRun(client: PoolClient, id: string, abortSignal?: AbortSignal, deadlineMs?: number) {
  if (abortSignal?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs)) return { rows: [] as ObjectValue[] };
  const direct = await client.query('SELECT r.*,f.slug AS flow_slug FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id WHERE r.id=$1', [id]);
  if (direct.rows[0] || abortSignal?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs)) return direct;
  return client.query('SELECT r.*,f.slug AS flow_slug FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id WHERE r.run_id=$1 ORDER BY r.started_at DESC,r.id DESC LIMIT 1', [id]);
}

async function lookupRunWithValidation(
  client: PoolClient,
  id: string,
  abortSignal?: AbortSignal,
  deadlineMs?: number,
) {
  if (abortSignal?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs)) return { rows: [] as ObjectValue[] };
  const selectCols =
    'SELECT r.*,f.slug AS flow_slug,(SELECT k.value_json FROM fl_state_kv k WHERE k.org_id=r.org_id AND k.namespace=$2 AND k.key=r.id) AS sync_validation_marker FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id';
  const direct = await client.query<ObjectValue>(`${selectCols} WHERE r.id=$1`, [id, SYNC_OUTPUT_VALIDATION_NAMESPACE]);
  if (direct.rows[0] || abortSignal?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs)) return direct;
  return client.query<ObjectValue>(`${selectCols} WHERE r.run_id=$1 ORDER BY r.started_at DESC,r.id DESC LIMIT 1`, [
    id,
    SYNC_OUTPUT_VALIDATION_NAMESPACE,
  ]);
}

async function lookupRunSummary(client: PoolClient, id: string, abortSignal?: AbortSignal, deadlineMs?: number) {
  if (abortSignal?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs)) return { rows: [] as ObjectValue[] };
  const cols = 'r.id,r.org_id,r.flow_id,f.slug AS flow_slug,r.flow_version_id,r.workflow_id,r.run_id,r.status,r.trigger_event_id,r.started_at,r.finished_at,r.error_summary,r.is_embedded_child,(SELECT k.value_json FROM fl_state_kv k WHERE k.org_id=r.org_id AND k.namespace=$2 AND k.key=r.id) AS sync_validation_marker';
  const direct = await client.query(`SELECT ${cols} FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id WHERE r.id=$1`, [id, SYNC_OUTPUT_VALIDATION_NAMESPACE]);
  if (direct.rows[0] || abortSignal?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs)) return direct;
  return client.query(`SELECT ${cols} FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id WHERE r.run_id=$1 ORDER BY r.started_at DESC,r.id DESC LIMIT 1`, [id, SYNC_OUTPUT_VALIDATION_NAMESPACE]);
}

function sanitizeSseRun(row: ObjectValue): ObjectValue {
  const keys = ['id', 'org_id', 'flow_id', 'flow_slug', 'flow_version_id', 'workflow_id', 'run_id', 'status', 'trigger_event_id', 'started_at', 'finished_at', 'error_summary', 'is_embedded_child', 'has_simulated_steps'] as const;
  const out: ObjectValue = {};
  for (const key of keys) {
    if (Object.hasOwn(row, key) && row[key] !== undefined) {
      const val = row[key];
      if (key === 'error_summary' && typeof val === 'string') {
        out[key] =
          scanRawSecrets(val).length > 0 || containsMintedFlowsCredential(val)
            ? '[redacted]'
            : val.length > 2048
              ? val.slice(0, 2048)
              : val;
      } else {
        out[key] = val;
      }
    }
  }
  return out;
}

async function publishDefinition(client: PoolClient, orgId: string, actorId: string, definition: ObjectValue, markStrict = false): Promise<void> {
  const slug = definition.slug;
  const title = definition.title;
  if (typeof slug !== 'string' || typeof title !== 'string') throw new Error('Validated flow has no slug or title');
  const existing = await client.query<FlowRow>('SELECT id, slug, title, description, status, active_version_id FROM fl_flows WHERE slug = $1 FOR UPDATE', [slug]);
  const flowId = existing.rows[0]?.id ?? randomUUID();
  const description = typeof definition.description === 'string' ? definition.description : null;
  if (existing.rows.length === 0) {
    await client.query(`INSERT INTO fl_flows (id, org_id, slug, title, description, status) VALUES ($1,$2,$3,$4,$5,'draft')`, [flowId, orgId, slug, title, description]);
  }
  definition = canonicalizeExternalSubflowPins(definition);
  const hash = sha256Hex(canonicalizeJson(definition));
  const active = existing.rows[0]?.active_version_id;
  const previous = active ? await client.query<VersionRow>('SELECT id, definition_json, content_sha256 FROM fl_flow_versions WHERE id = $1', [active]) : null;
  let versionId = previous?.rows[0]?.content_sha256 === hash ? active : undefined;
  if (!versionId) {
    versionId = randomUUID();
    await client.query(`INSERT INTO fl_flow_versions (id, org_id, flow_id, version_num, definition_json, content_sha256, schema_pins_json, published_by) VALUES ($1,$2,$3,(SELECT COALESCE(MAX(version_num),0)+1 FROM fl_flow_versions WHERE flow_id=$3),$4,$5,$6,$7)`, [versionId, orgId, flowId, JSON.stringify(definition), hash, '{}', actorId]);
  }
  await client.query(`UPDATE fl_flows SET title=$2, description=$3, status='active', active_version_id=$4, updated_at=now() WHERE id=$1`, [flowId, title, description, versionId]);
  await markVersionActivated(client, orgId, versionId);
  if (markStrict) {
    await markVersionStrictHttpV1(client, orgId, versionId);
  }
  await syncSubscription(client, orgId, flowId, versionId, definition);
}

class ReplaySeedExpiredError extends Error {
  constructor() {
    super('replay_seed_expired');
  }
}

interface VendorWebhookApplyResult {
  readonly flow_slug: string;
  readonly webhooks: readonly VendorWebhookStatusView[];
  readonly reconcile?: 'in_progress' | 'failed';
  readonly in_progress?: true;
  readonly pruned?: true;
}

function vendorWebhookReport(outcome: VendorWebhookLifecycleOutcome): { readonly webhooks: readonly VendorWebhookStatusView[]; readonly reconcile?: 'in_progress' | 'failed' } {
  if (outcome.kind === 'in_progress') return { webhooks: [], reconcile: 'in_progress' };
  if (outcome.kind === 'ok' || outcome.kind === 'inactive') return { webhooks: outcome.webhooks };
  return { webhooks: [] };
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
  const app = new Hono<{ Variables: Variables }>();
  const warn = deps.logWarn ?? ((entry: Record<string, unknown>) => { process.stderr.write(`${JSON.stringify(entry)}\n`); });
  app.onError((err, c) => {
    warn({
      level: 'error',
      component: 'flows_api',
      method: c.req.method,
      path: c.req.path,
      error: err instanceof Error ? err.message : String(err),
    });
    return c.json({ ok: false, error: 'internal_error' }, 500, { 'Referrer-Policy': 'no-referrer' });
  });
  const internalAuthSecrets = [deps.internalAuthSecret, ...(deps.previousInternalAuthSecrets ?? [])];
  const verifyAnyInternalSignature = (
    method: string,
    path: string,
    rawBody: Buffer,
    signatureHeader: string | null | undefined,
  ): boolean =>
    internalAuthSecrets.some(secret =>
      verifyInternalSignature(method, path, rawBody, signatureHeader, secret, { nowSec: deps.nowSec?.() }),
    );
  const verifyAnyInternalOrgSignature = (
    method: string,
    path: string,
    rawBody: Buffer,
    signatureHeader: string | null | undefined,
    orgId: string,
  ): boolean =>
    internalAuthSecrets.some(secret =>
      verifyInternalOrgSignature(method, path, rawBody, signatureHeader, secret, orgId, { nowSec: deps.nowSec?.() }),
    );
  const defaultCopilotLimiter = new TenantRateLimiter({ capacity: 30, refillPerSec: 0.5 });
  const defaultConnectDiscoveryUiLimiter = new TenantRateLimiter({ capacity: 30, refillPerSec: 0.5 });
  const defaultConnectDiscoveryValLimiter = new TenantRateLimiter({ capacity: 60, refillPerSec: 2 });
  const defaultStreamLimiter = new TenantRateLimiter({ capacity: 60, refillPerSec: 1 });
  const defaultPublicIngressLimiter = new TenantRateLimiter({ capacity: 60, refillPerSec: 1 });
  const defaultPreAuthLimiter = new TenantRateLimiter({ capacity: 120, refillPerSec: 2 });
  const defaultControlPlaneLimiter = new TenantRateLimiter({ capacity: 60, refillPerSec: 1 });
  const activeSyncIngressByOrg = new Map<string, number>();
  const activeSyncIngressByLink = new Map<string, number>();
  const activeSyncIngressByCaller = new Map<string, number>();
  const adjustSyncCount = (counts: Map<string, number>, key: string, delta: number): void => {
    const next = (counts.get(key) ?? 0) + delta;
    if (next <= 0) counts.delete(key);
    else counts.set(key, next);
  };
  const rateLimit = (routeClass: RateLimitClass, key: string): Response | null => {
    const limiter =
      routeClass === 'webhook_preauth'
        ? (deps.rateLimiters?.webhook_preauth ?? deps.rateLimiters?.preauth ?? defaultPreAuthLimiter)
        : deps.rateLimiters?.[routeClass] ??
          (routeClass === 'preauth'
            ? (deps.ingressRateLimiter ?? defaultPreAuthLimiter)
            : routeClass === 'trigger' || routeClass === 'recipes' || routeClass === 'read'
              ? (deps.controlPlaneRateLimiter ?? defaultControlPlaneLimiter)
              : deps.ingressRateLimiter ??
                (routeClass === 'copilot'
                  ? defaultCopilotLimiter
                  : routeClass === 'connect_discovery_ui'
                    ? defaultConnectDiscoveryUiLimiter
                    : routeClass === 'connect_discovery_val'
                      ? defaultConnectDiscoveryValLimiter
                      : routeClass === 'stream'
                        ? defaultStreamLimiter
                        : routeClass === 'form' || routeClass === 'chat' || routeClass === 'human_input'
                          ? defaultPublicIngressLimiter
                          : undefined));
    const bucketKey = routeClass === 'webhook_preauth' ? `preauth:webhook:${key}` : `${routeClass}:${key}`;
    const decision = limiter?.consume(bucketKey);
    return decision && !decision.allowed
      ? new Response(JSON.stringify({ ok: false, error: 'rate_limited', retry_after_sec: decision.retryAfterSec }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'Retry-After': String(decision.retryAfterSec), 'Referrer-Policy': 'no-referrer' },
        })
      : null;
  };
  const noReferrerJson = (payload: unknown, status: number, extraHeaders?: Record<string, string>) =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json', 'Referrer-Policy': 'no-referrer', ...(extraHeaders ?? {}) },
    });
  let strictHttpActivation = false;
  if (deps.strictHttpActivation !== undefined) {
    strictHttpActivation = deps.strictHttpActivation;
  } else {
    const rawActivation = process.env.ARCHWAY_FLOWS_STRICT_HTTP_ACTIVATION?.trim().toLowerCase();
    if (rawActivation === undefined || rawActivation === '' || rawActivation === 'off' || rawActivation === '0' || rawActivation === 'false') {
      strictHttpActivation = false;
    } else if (rawActivation === 'on' || rawActivation === '1' || rawActivation === 'true') {
      strictHttpActivation = true;
    } else {
      throw new Error(`Invalid ARCHWAY_FLOWS_STRICT_HTTP_ACTIVATION value: ${process.env.ARCHWAY_FLOWS_STRICT_HTTP_ACTIVATION}`);
    }
  }
  const effectiveScheduleActionVersion = strictHttpActivation
    ? SCHEDULE_ACTION_VERSION
    : LEGACY_SCHEDULE_ACTION_VERSION;
  const effectivePollActionVersion = strictHttpActivation
    ? POLL_ACTION_VERSION
    : LEGACY_POLL_ACTION_VERSION;
  const strictHttpCutoverRaw = deps.strictHttpCutoverIso ?? process.env.ARCHWAY_FLOWS_STRICT_HTTP_CUTOVER_ISO;
  let strictHttpCutoverMs: number | null = null;
  if (typeof strictHttpCutoverRaw === 'string' && strictHttpCutoverRaw.trim().length > 0) {
    const trimmed = strictHttpCutoverRaw.trim();
    const parsed = isValidRfc3339(trimmed) ? Date.parse(trimmed) : Number.NaN;
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid ARCHWAY_FLOWS_STRICT_HTTP_CUTOVER_ISO timestamp: ${trimmed}`);
    }
    strictHttpCutoverMs = parsed;
  }
  const resolveStrictHttpV1 = (
    definition: ObjectValue,
    subflows: Record<string, ObjectValue>,
    versionPublishedAt?: unknown,
    hasStrictMarker = false,
  ): boolean => {
    if (definitionRequiresV2Bridge(definition, subflows)) return true;
    if (hasStrictMarker) return true;
    if (!strictHttpActivation) return false;
    if (strictHttpCutoverMs !== null) {
      const publishedMs =
        versionPublishedAt instanceof Date
          ? versionPublishedAt.getTime()
          : typeof versionPublishedAt === 'string'
            ? Date.parse(versionPublishedAt)
            : Number.NaN;
      return Number.isFinite(publishedMs) && publishedMs >= strictHttpCutoverMs;
    }
    return false;
  };
  const clampFinite = (raw: number | undefined, fallback: number, min: number, max: number): number => {
    const num = typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
    return Math.max(min, Math.min(num, max));
  };
  const activeSseStreams = new Map<string, number>();
  let totalActiveSseStreams = 0;
  const activeMcpWaitsByOrg = new Map<string, number>();
  let totalActiveMcpWaits = 0;
  const MAX_MCP_WAITS_PER_ORG = 16;
  const MAX_TOTAL_MCP_WAITS = 64;
  let runUpdateSeq = 0;
  const runStreamWaiters = new Map<string, Set<() => void>>();
  const runStreamKey = (orgId: string, runRecordId: string) => `${orgId}\0${runRecordId}`;
  const subscribeRunUpdate = (orgId: string, runRecordId: string, listener: () => void): (() => void) => {
    const key = runStreamKey(orgId, runRecordId);
    let listeners = runStreamWaiters.get(key);
    if (!listeners) {
      listeners = new Set();
      runStreamWaiters.set(key, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = runStreamWaiters.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) runStreamWaiters.delete(key);
    };
  };
  const callbackKeyring = buildCallbackKeyring(
    deps.internalAuthSecret,
    deps.previousInternalAuthSecrets,
    deps.callbackEncryptionKeyring,
  );
  const callbackRetryBaseMs = clampFinite(deps.callbackRetryBaseMs, 1_000, 10, 60_000);
  const callbackSweepIntervalMs =
    deps.callbackSweepIntervalMs === 0 ? 0 : clampFinite(deps.callbackSweepIntervalMs, 5_000, 20, 60_000);
  const callbackDispatcher = createAgentCallbackDispatcher({
    pool: deps.pool,
    keyring: callbackKeyring,
    isTenantOrgId,
    syncValidationNamespace: SYNC_OUTPUT_VALIDATION_NAMESPACE,
    markValidationIncomplete,
    ...(deps.nowSec ? { nowSec: deps.nowSec } : {}),
    ...(deps.callbackSender ? { callbackSender: deps.callbackSender } : {}),
    ...(deps.callbackDnsLookup ? { callbackDnsLookup: deps.callbackDnsLookup } : {}),
    callbackRetryBaseMs,
    callbackSweepIntervalMs,
    ...(deps.callbackAllowedOrgIds ? { allowedOrgIds: deps.callbackAllowedOrgIds } : {}),
    ...(deps.shutdownSignal ? { shutdownSignal: deps.shutdownSignal } : {}),
    ...(deps.onCallbackError ? { onCallbackError: deps.onCallbackError } : {}),
  });
  const callbackNowSec = callbackDispatcher.nowSec;
  const safeEnqueueAgentCallbacksInTx = callbackDispatcher.safeEnqueueInTx;
  const triggerAgentCallbackDrain = callbackDispatcher.triggerDrain;
  const scheduleAgentCallbackDispatch = callbackDispatcher.scheduleDispatch;
  const postCommitDrainClients = new WeakMap<PoolClient, Set<string>>();
  const postCommitApprovalRepairs = new WeakMap<PoolClient, Array<{ orgId: string; runRecordId: string; stepId?: string; transitionId: string; atMs: number }>>();
  const queueApprovalRepair = (
    client: PoolClient,
    repair: { orgId: string; runRecordId: string; stepId?: string; transitionId: string; atMs: number },
  ): void => {
    let repairs = postCommitApprovalRepairs.get(client);
    if (!repairs) {
      repairs = [];
      postCommitApprovalRepairs.set(client, repairs);
    }
    repairs.push(repair);
  };
  const stampRunApprovalEnteredInTx = async (client: PoolClient, orgId: string, runRecordId: string): Promise<void> => {
    const transitionId = randomUUID();
    const atMs = Date.now();
    await client.query('SAVEPOINT agent_cb_run_approval_ts');
    try {
      await client.query(
        `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
         SELECT $1,$2,$3,jsonb_build_object('entered_at_ms',(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::double precision,'transition_id',$6::text),clock_timestamp() + interval '30 days'
         WHERE EXISTS (SELECT 1 FROM fl_state_kv WHERE org_id=$1 AND namespace=$4)
           AND NOT EXISTS (SELECT 1 FROM fl_run_steps WHERE org_id=$1 AND run_record_id=$5 AND status='waiting_approval')
         ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=EXCLUDED.expires_at,updated_at=now()`,
        [orgId, AGENT_CALLBACK_APPROVAL_TS_NAMESPACE, `run:${runRecordId}`, AGENT_CALLBACKS_NAMESPACE, runRecordId, transitionId],
      );
      await client.query('RELEASE SAVEPOINT agent_cb_run_approval_ts');
    } catch (error) {
      deps.onCallbackError?.(error, 'run_approval_ts');
      await client.query('ROLLBACK TO SAVEPOINT agent_cb_run_approval_ts').catch(() => {});
      await client.query('RELEASE SAVEPOINT agent_cb_run_approval_ts').catch(() => {});
      await client.query('SAVEPOINT agent_cb_run_approval_fb').catch(() => {});
      try {
        await client.query(
          `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
           SELECT
             r.org_id,
             $2,
             r.id || ':run.waiting_approval:s:run:' || $5,
             jsonb_build_object(
               'event', 'run.waiting_approval',
               'transition_key', ':s:run:' || $5,
               'at_ms', $6::double precision,
               'step_id', NULL,
               'run_record_id', r.id,
               'run_id', r.run_id,
               'workflow_id', r.workflow_id,
               'flow_slug', f.slug,
               'status', 'waiting_approval',
               'error_summary', r.error_summary,
               'started_at', r.started_at,
               'finished_at', r.finished_at
             ),
             clock_timestamp() + interval '24 hours'
           FROM fl_runs r
           JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id
           WHERE r.org_id=$1
             AND r.id=$3
             AND EXISTS (SELECT 1 FROM fl_state_kv WHERE org_id=$1 AND namespace=$4)
             AND NOT EXISTS (SELECT 1 FROM fl_run_steps WHERE org_id=$1 AND run_record_id=$3 AND status='waiting_approval')
           ON CONFLICT (org_id,namespace,key) DO NOTHING`,
          [orgId, AGENT_CALLBACK_PENDING_TX_NAMESPACE, runRecordId, AGENT_CALLBACKS_NAMESPACE, transitionId, atMs],
        );
        await client.query('RELEASE SAVEPOINT agent_cb_run_approval_fb');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT agent_cb_run_approval_fb').catch(() => {});
        await client.query('RELEASE SAVEPOINT agent_cb_run_approval_fb').catch(() => {});
      }
      queueApprovalRepair(client, { orgId, runRecordId, transitionId, atMs });
    }
  };
  deps.onReady?.({ drainCallbacks: callbackDispatcher.drainInFlight });
  const queueDrainOnCommit = (client: PoolClient, orgId: string): void => {
    let set = postCommitDrainClients.get(client);
    if (!set) {
      set = new Set();
      postCommitDrainClients.set(client, set);
    }
    set.add(orgId);
  };
  const enqueueRunCallbacks = async (txClient: PoolClient, txOrgId: string, reapedIds: readonly string[], atSec: number): Promise<void> => {
    const enq = await safeEnqueueAgentCallbacksInTx(txClient, txOrgId, [...reapedIds], atSec);
    if (enq > 0) queueDrainOnCommit(txClient, txOrgId);
  };
  const consumeQuota = (client: PoolClient, orgId: string, nowSec: number, excludeRunId?: string, chargeRun = true) =>
    consumeRunQuota(client, orgId, nowSec, {
      ...(excludeRunId ? { excludeRunId } : {}),
      defaultQuota: defaultFreshQuota,
      chargeRun,
      onReapedRuns: enqueueRunCallbacks,
    });
  const withCallbackCommitTx = async <T>(orgId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> => {
    let txClient: PoolClient | null = null;
    try {
      const result = await withOrgTx(deps.pool, orgId, async client => {
        txClient = client;
        return fn(client);
      });
      if (txClient) {
        const pending = postCommitDrainClients.get(txClient);
        postCommitDrainClients.delete(txClient);
        const repairs = postCommitApprovalRepairs.get(txClient);
        postCommitApprovalRepairs.delete(txClient);
        if (repairs && repairs.length > 0 && !deps.shutdownSignal?.aborted) {
          for (const repair of repairs) {
            void withOrgTx(deps.pool, repair.orgId, async repClient => {
              if (repair.stepId !== undefined) {
                await repClient.query(
                  `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
                   SELECT $1,$2,$3,jsonb_build_object('entered_at_ms',$6::double precision,'transition_id',$5::text),clock_timestamp() + interval '30 days'
                   WHERE EXISTS (SELECT 1 FROM fl_state_kv WHERE org_id=$1 AND namespace=$4)
                     AND EXISTS (SELECT 1 FROM fl_run_steps WHERE org_id=$1 AND id=$3 AND status='waiting_approval')
                   ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=EXCLUDED.expires_at,updated_at=now()`,
                  [
                    repair.orgId,
                    AGENT_CALLBACK_APPROVAL_TS_NAMESPACE,
                    repair.stepId,
                    AGENT_CALLBACKS_NAMESPACE,
                    repair.transitionId,
                    repair.atMs,
                  ],
                );
              } else {
                await repClient.query(
                  `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
                   SELECT $1,$2,$3,jsonb_build_object('entered_at_ms',$6::double precision,'transition_id',$5::text),clock_timestamp() + interval '30 days'
                   WHERE EXISTS (SELECT 1 FROM fl_state_kv WHERE org_id=$1 AND namespace=$4)
                     AND EXISTS (SELECT 1 FROM fl_runs WHERE org_id=$1 AND id=$7 AND status='waiting_approval')
                     AND NOT EXISTS (SELECT 1 FROM fl_run_steps WHERE org_id=$1 AND run_record_id=$7 AND status='waiting_approval')
                   ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=EXCLUDED.expires_at,updated_at=now()`,
                  [
                    repair.orgId,
                    AGENT_CALLBACK_APPROVAL_TS_NAMESPACE,
                    `run:${repair.runRecordId}`,
                    AGENT_CALLBACKS_NAMESPACE,
                    repair.transitionId,
                    repair.atMs,
                    repair.runRecordId,
                  ],
                );
              }
              const enq = await safeEnqueueAgentCallbacksInTx(repClient, repair.orgId, [repair.runRecordId], callbackNowSec());
              if (enq > 0) {
                callbackDispatcher.trackOrg(repair.orgId);
                triggerAgentCallbackDrain(repair.orgId);
              }
            }).catch(err => deps.onCallbackError?.(err, repair.stepId ? 'step_approval_repair' : 'run_approval_repair'));
          }
        }
        if (pending && !deps.shutdownSignal?.aborted) {
          for (const drainedOrg of pending) {
            callbackDispatcher.trackOrg(drainedOrg);
            triggerAgentCallbackDrain(drainedOrg);
          }
        }
      }
      return result;
    } catch (error) {
      if (txClient) {
        postCommitDrainClients.delete(txClient);
        postCommitApprovalRepairs.delete(txClient);
      }
      throw error;
    }
  };
  const markRunStartFailedAndRefund = async (
    client: PoolClient,
    orgId: string,
    runRecordId: string,
    attemptRunId: string,
    summary: string,
    fallbackNowSec: number,
  ): Promise<boolean> => {
    const transitioned = await markRunStartFailedAndRefundRow(
      client,
      orgId,
      runRecordId,
      attemptRunId,
      summary,
      fallbackNowSec,
    );
    if (transitioned) {
      const enqueued = await safeEnqueueAgentCallbacksInTx(client, orgId, [runRecordId], fallbackNowSec);
      if (enqueued > 0) queueDrainOnCommit(client, orgId);
    }
    return transitioned;
  };
  const notifyRunUpdate = (orgId: string, runRecordId: string, options?: { enqueue?: boolean }): void => {
    runUpdateSeq += 1;
    const listeners = runStreamWaiters.get(runStreamKey(orgId, runRecordId));
    if (listeners) {
      for (const listener of [...listeners]) {
        try { listener(); } catch {}
      }
    }
    if (options?.enqueue) {
      scheduleAgentCallbackDispatch(orgId, runRecordId);
    }
  };
  const ssePollIntervalMs = clampFinite(deps.ssePollIntervalMs, 500, 250, 10_000);
  const sseHeartbeatMs = clampFinite(deps.sseHeartbeatMs, 5_000, 250, 30_000);
  const sseMaxDurationMs = clampFinite(deps.sseMaxDurationMs, 60_000, 500, 300_000);
  const sseMaxStreamsPerOrg = Math.trunc(clampFinite(deps.sseMaxStreamsPerOrg, 8, 1, 64));
  const sseMaxTotalStreams = Math.trunc(clampFinite(deps.sseMaxTotalStreams, 32, 1, 256));
  const SSE_MAX_STEP_OUTPUT_BYTES = 262_144;
  const SSE_MAX_SNAPSHOT_OUTPUT_BYTES = 512 * 1024;
  const ALLOWED_RUN_STATUSES = new Set(['pending', 'queued', 'running', 'waiting', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'timed_out', 'start_failed']);
  const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'start_failed']);
  // The one rule for "waits for approval": the run is not over, and it or one of its steps waits.
  // The status filter of the run queries says the same in SQL.
  const awaitsApproval = (status: unknown, waitingStep: unknown): boolean =>
    !TERMINAL_RUN_STATUSES.has(String(status)) && (status === 'waiting_approval' || waitingStep === true);
  const validator = deps.validator ?? new PureTsFlowValidator({ strict: true, toolSchemas: DEFAULT_KNOWN_TOOL_SCHEMAS });
  const LIVE_TOOL_SCHEMA_TTL_MS = 30_000;
  const NEGATIVE_LIVE_TOOL_SCHEMA_TTL_MS = 5_000;
  const MAX_LIVE_TOOL_SCHEMA_CACHE_ENTRIES = 128;
  const MAX_GLOBAL_DISCOVERY_IN_FLIGHT = 8;
  const MAX_PER_ORG_DISCOVERY_IN_FLIGHT = 2;
  const MAX_GLOBAL_DISCOVERY_WAITERS = 32;
  const MAX_PER_ORG_DISCOVERY_WAITERS = 8;
  const DISCOVERY_QUEUE_TIMEOUT_MS = 5_000;
  class DiscoveryBusyError extends Error {
    constructor() {
      super('connect_discovery_busy');
      this.name = 'DiscoveryBusyError';
    }
  }
  class DiscoverySupersededError extends Error {
    constructor() {
      super('connect_discovery_superseded');
      this.name = 'DiscoverySupersededError';
    }
  }
  type LiveDiscoverySnapshot =
    | {
        readonly liveAvailable: true;
        readonly tools: readonly DiscoveredConnectTool[];
        readonly schemas: Map<string, ToolSchemaPinDescriptor>;
        readonly truncated: boolean;
        readonly skippedCount: number;
        readonly fingerprint: string;
        readonly demoMode?: boolean;
        readonly runtimeMode?: 'demo' | 'live' | string;
      }
    | {
        readonly liveAvailable: false;
        readonly reason?: string;
        readonly fingerprint?: string;
        readonly demoMode?: boolean;
        readonly runtimeMode?: 'demo' | 'live' | string;
      };
  type LiveDiscoveryResult = {
    readonly snapshot: LiveDiscoverySnapshot;
    readonly gen: number;
    readonly expiresAtMs: number;
  };
  type LiveToolCacheEntry = LiveDiscoveryResult;
  const liveToolSchemaCache = new Map<string, LiveToolCacheEntry>();
  const latestCompletedDiscoveryGen = new Map<string, number>();
  const activeDiscoveryFlightsByKey = new Map<string, number>();
  const MAX_DISCOVERY_WATERMARK_ENTRIES = 4096;
  const inFlightLiveToolDiscoveries = new Map<string, Promise<LiveDiscoveryResult>>();
  const inFlightRefreshDiscoveries = new Map<string, Promise<LiveDiscoveryResult>>();
  let discoverySeq = 0;
  let activeGlobalDiscoveries = 0;
  const activeOrgDiscoveries = new Map<string, number>();
  type DiscoveryWaiter = {
    readonly orgId: string;
    readonly resolve: () => void;
    readonly reject: (err: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  };
  const discoverySlotWaiters: DiscoveryWaiter[] = [];
  const releaseDiscoverySlot = (orgId: string): void => {
    const curOrg = activeOrgDiscoveries.get(orgId) ?? 0;
    if (curOrg <= 1) activeOrgDiscoveries.delete(orgId);
    else activeOrgDiscoveries.set(orgId, curOrg - 1);
    for (let i = 0; i < discoverySlotWaiters.length; i += 1) {
      const waiter = discoverySlotWaiters[i]!;
      const waiterOrgCount = activeOrgDiscoveries.get(waiter.orgId) ?? 0;
      if (waiterOrgCount < MAX_PER_ORG_DISCOVERY_IN_FLIGHT) {
        discoverySlotWaiters.splice(i, 1);
        clearTimeout(waiter.timer);
        activeOrgDiscoveries.set(waiter.orgId, waiterOrgCount + 1);
        waiter.resolve();
        return;
      }
    }
    activeGlobalDiscoveries = Math.max(0, activeGlobalDiscoveries - 1);
  };
  const acquireDiscoverySlot = async (orgId: string): Promise<void> => {
    const orgCount = activeOrgDiscoveries.get(orgId) ?? 0;
    if (activeGlobalDiscoveries < MAX_GLOBAL_DISCOVERY_IN_FLIGHT && orgCount < MAX_PER_ORG_DISCOVERY_IN_FLIGHT) {
      activeGlobalDiscoveries += 1;
      activeOrgDiscoveries.set(orgId, orgCount + 1);
      return;
    }
    const orgWaiters = discoverySlotWaiters.filter(w => w.orgId === orgId).length;
    if (discoverySlotWaiters.length >= MAX_GLOBAL_DISCOVERY_WAITERS || orgWaiters >= MAX_PER_ORG_DISCOVERY_WAITERS) {
      throw new DiscoveryBusyError();
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: DiscoveryWaiter = {
        orgId,
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = discoverySlotWaiters.indexOf(waiter);
          if (idx !== -1) discoverySlotWaiters.splice(idx, 1);
          reject(new DiscoveryBusyError());
        }, DISCOVERY_QUEUE_TIMEOUT_MS),
      };
      waiter.timer.unref?.();
      discoverySlotWaiters.push(waiter);
    });
  };
  const withDiscoverySlot = async <T>(orgId: string, fn: () => Promise<T>): Promise<T> => {
    await acquireDiscoverySlot(orgId);
    try {
      return await fn();
    } finally {
      releaseDiscoverySlot(orgId);
    }
  };
  const currentTimeMs = () => (deps.nowSec ? deps.nowSec() * 1000 : Date.now());
  const overlayLiveToolSchemas = (
    tools: readonly DiscoveredConnectTool[],
  ): { readonly schemas: Map<string, ToolSchemaPinDescriptor>; readonly malformedCount: number } => {
    const liveSchemas = new Map<string, ToolSchemaPinDescriptor>();
    let malformedCount = 0;
    for (const tool of tools) {
      if (!tool || typeof tool.name !== 'string' || !tool.name.trim()) {
        malformedCount += 1;
        continue;
      }
      try {
        const schemaHash =
          typeof tool.schemaHash === 'string' && /^sha256:[0-9a-f]{64}$/.test(tool.schemaHash)
            ? tool.schemaHash
            : computeToolDigest(tool as PinnedConnectToolDescriptor);
        const inputSchema =
          tool.inputSchema === true
            ? {}
            : object(tool.inputSchema)
              ? tool.inputSchema
              : { type: 'object', properties: {}, additionalProperties: false };
        const outputSchema = object(tool.outputSchema) ? tool.outputSchema : undefined;
        const staticEntry = DEFAULT_KNOWN_TOOL_SCHEMAS.get(tool.name);
        const hasAnnotations = tool.annotations !== undefined && tool.annotations !== null && typeof tool.annotations === 'object';
        const liveReadOnly =
          hasAnnotations &&
          tool.annotations?.readOnlyHint === true &&
          tool.annotations?.destructiveHint !== true;
        const liveIdempotent =
          hasAnnotations &&
          (tool.annotations?.idempotentHint === true || tool.annotations?.readOnlyHint === true) &&
          tool.annotations?.destructiveHint !== true;
        const effectiveReadOnly = staticEntry
          ? Boolean(staticEntry.readOnly) && liveReadOnly
          : liveReadOnly;
        const effectiveIdempotent = staticEntry
          ? Boolean(staticEntry.idempotent) && liveIdempotent
          : liveIdempotent;
        liveSchemas.set(tool.name, {
          name: tool.name,
          schemaHash,
          inputSchema,
          ...(outputSchema ? { outputSchema } : {}),
          readOnly: effectiveReadOnly,
          idempotent: effectiveIdempotent,
          nonIdempotent: !effectiveIdempotent,
        });
      } catch {
        malformedCount += 1;
      }
    }
    return { schemas: liveSchemas, malformedCount };
  };
  const recordCompletedDiscoveryGen = (key: string, seq: number): void => {
    const prev = latestCompletedDiscoveryGen.get(key) ?? 0;
    const next = Math.max(prev, seq);
    latestCompletedDiscoveryGen.delete(key);
    latestCompletedDiscoveryGen.set(key, next);
    if (latestCompletedDiscoveryGen.size > MAX_DISCOVERY_WATERMARK_ENTRIES) {
      for (const candidateKey of latestCompletedDiscoveryGen.keys()) {
        if (candidateKey === key) continue;
        if (liveToolSchemaCache.has(candidateKey)) continue;
        if ((activeDiscoveryFlightsByKey.get(candidateKey) ?? 0) === 0) {
          latestCompletedDiscoveryGen.delete(candidateKey);
          if (latestCompletedDiscoveryGen.size <= MAX_DISCOVERY_WATERMARK_ENTRIES) break;
        }
      }
    }
  };
  const freshWinningEntry = (key: string, minGen: number): LiveDiscoveryResult | null => {
    const existing = liveToolSchemaCache.get(key);
    if (existing && existing.gen >= minGen && existing.expiresAtMs > currentTimeMs()) {
      return { snapshot: existing.snapshot, gen: existing.gen, expiresAtMs: existing.expiresAtMs };
    }
    return null;
  };
  const setLiveToolCacheEntry = (
    key: string,
    snapshot: LiveDiscoverySnapshot,
    ttlMs: number,
    seq: number,
  ): LiveDiscoveryResult => {
    const now = currentTimeMs();
    const completedGen = latestCompletedDiscoveryGen.get(key) ?? 0;
    if (seq < completedGen) {
      return freshWinningEntry(key, completedGen) ?? {
        snapshot: { liveAvailable: false, reason: 'connect_discovery_superseded' },
        gen: completedGen,
        expiresAtMs: 0,
      };
    }
    const existing = liveToolSchemaCache.get(key);
    if (existing && existing.gen > seq && existing.expiresAtMs > now) {
      return { snapshot: existing.snapshot, gen: existing.gen, expiresAtMs: existing.expiresAtMs };
    }
    liveToolSchemaCache.delete(key);
    if (liveToolSchemaCache.size >= MAX_LIVE_TOOL_SCHEMA_CACHE_ENTRIES) {
      const oldest = liveToolSchemaCache.keys().next().value;
      if (oldest !== undefined) liveToolSchemaCache.delete(oldest);
    }
    const entry: LiveDiscoveryResult = { expiresAtMs: now + ttlMs, gen: seq, snapshot };
    liveToolSchemaCache.set(key, entry);
    return entry;
  };
  const resolveDiscoveryRuntimeMode = (
    discovery: Pick<ConnectToolsDiscoveryResult, 'liveAvailable' | 'demoMode' | 'runtimeMode'>,
  ): DiscoveryRuntimeModeMetadata => {
    const fromBridge = extractDiscoveryRuntimeMode(discovery as unknown as Record<string, unknown>);
    if (fromBridge.demoMode !== undefined || fromBridge.runtimeMode !== undefined) {
      return fromBridge;
    }
    if (
      discovery.liveAvailable &&
      (process.env.COMMERCE_MCP_DEMO_MODE?.trim() === '1' ||
        process.env.COMMERCE_MCP_MODE?.trim().toLowerCase() === 'demo')
    ) {
      return { demoMode: true, runtimeMode: 'demo' };
    }
    return {};
  };
  const cacheLiveDiscovery = (
    orgId: string,
    profile: string,
    discovery: {
      readonly tools: readonly DiscoveredConnectTool[];
      readonly truncated: boolean;
      readonly skippedCount: number;
      readonly demoMode?: boolean;
      readonly runtimeMode?: 'demo' | 'live' | string;
    },
    seq: number,
  ): LiveDiscoveryResult => {
    const key = `${orgId}\0${profile}`;
    const overlaid = overlayLiveToolSchemas(discovery.tools);
    const totalSkipped = discovery.skippedCount + overlaid.malformedCount;
    const fingerprint = sha256Hex(
      canonicalizeJson({
        liveAvailable: true,
        truncated: discovery.truncated,
        skippedCount: totalSkipped,
        ...(discovery.demoMode !== undefined ? { demoMode: discovery.demoMode } : {}),
        ...(discovery.runtimeMode !== undefined ? { runtimeMode: discovery.runtimeMode } : {}),
        tools: [...overlaid.schemas.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, desc]) => [name, desc.schemaHash, desc.readOnly, desc.idempotent, desc.nonIdempotent]),
      }),
    );
    const snapshot: LiveDiscoverySnapshot = {
      liveAvailable: true,
      tools: discovery.tools,
      schemas: overlaid.schemas,
      truncated: discovery.truncated,
      skippedCount: totalSkipped,
      fingerprint,
      ...(discovery.demoMode !== undefined ? { demoMode: discovery.demoMode } : {}),
      ...(discovery.runtimeMode !== undefined ? { runtimeMode: discovery.runtimeMode } : {}),
    };
    const existing = liveToolSchemaCache.get(key);
    const now = currentTimeMs();
    if (
      existing &&
      existing.expiresAtMs > now &&
      existing.snapshot.liveAvailable &&
      existing.snapshot.fingerprint === fingerprint
    ) {
      const refreshed: LiveDiscoveryResult = {
        snapshot,
        gen: existing.gen,
        expiresAtMs: now + LIVE_TOOL_SCHEMA_TTL_MS,
      };
      liveToolSchemaCache.delete(key);
      liveToolSchemaCache.set(key, refreshed);
      return refreshed;
    }
    recordCompletedDiscoveryGen(key, seq);
    return setLiveToolCacheEntry(key, snapshot, LIVE_TOOL_SCHEMA_TTL_MS, seq);
  };
  const cacheUnavailableDiscovery = (
    orgId: string,
    profile: string,
    seq: number,
    reason?: string,
    mode?: DiscoveryRuntimeModeMetadata,
  ): LiveDiscoveryResult => {
    const key = `${orgId}\0${profile}`;
    recordCompletedDiscoveryGen(key, seq);
    return setLiveToolCacheEntry(
      key,
      {
        liveAvailable: false,
        ...(reason ? { reason } : {}),
        ...(mode?.demoMode !== undefined ? { demoMode: mode.demoMode } : {}),
        ...(mode?.runtimeMode !== undefined ? { runtimeMode: mode.runtimeMode } : {}),
      },
      NEGATIVE_LIVE_TOOL_SCHEMA_TTL_MS,
      seq,
    );
  };
  const runLiveDiscoveryFlight = async (orgId: string, profile: string): Promise<LiveDiscoveryResult> => {
    const key = `${orgId}\0${profile}`;
    const seq = ++discoverySeq;
    activeDiscoveryFlightsByKey.set(key, (activeDiscoveryFlightsByKey.get(key) ?? 0) + 1);
    try {
      return await withDiscoverySlot(orgId, async (): Promise<LiveDiscoveryResult> => {
        try {
          const discovery = await deps.workflowStarter.listConnectTools!({ orgId, connectProfileSlug: profile });
          const completedGen = latestCompletedDiscoveryGen.get(key) ?? 0;
          if (seq < completedGen) {
            return freshWinningEntry(key, completedGen) ?? {
              snapshot: { liveAvailable: false, reason: 'connect_discovery_superseded' },
              gen: completedGen,
              expiresAtMs: 0,
            };
          }
          const runtimeModeMeta = resolveDiscoveryRuntimeMode(discovery);
          if (!discovery.liveAvailable) {
            return cacheUnavailableDiscovery(orgId, profile, seq, discovery.reason, runtimeModeMeta);
          }
          return cacheLiveDiscovery(
            orgId,
            profile,
            {
              tools: discovery.tools,
              truncated: discovery.truncated,
              skippedCount: discovery.skippedCount,
              ...(runtimeModeMeta.demoMode !== undefined ? { demoMode: runtimeModeMeta.demoMode } : {}),
              ...(runtimeModeMeta.runtimeMode !== undefined ? { runtimeMode: runtimeModeMeta.runtimeMode } : {}),
            },
            seq,
          );
        } catch (err) {
          if (err instanceof DiscoveryBusyError) throw err;
          const completedGen = latestCompletedDiscoveryGen.get(key) ?? 0;
          if (seq < completedGen) {
            return freshWinningEntry(key, completedGen) ?? {
              snapshot: { liveAvailable: false, reason: 'connect_discovery_superseded' },
              gen: completedGen,
              expiresAtMs: 0,
            };
          }
          cacheUnavailableDiscovery(orgId, profile, seq, 'connect_discovery_unavailable');
          throw err;
        }
      });
    } finally {
      const remaining = (activeDiscoveryFlightsByKey.get(key) ?? 1) - 1;
      if (remaining <= 0) activeDiscoveryFlightsByKey.delete(key);
      else activeDiscoveryFlightsByKey.set(key, remaining);
    }
  };
  const startOrdinaryDiscoveryFlight = (orgId: string, profile: string): Promise<LiveDiscoveryResult> => {
    const key = `${orgId}\0${profile}`;
    const existing = inFlightLiveToolDiscoveries.get(key);
    if (existing) return existing;
    const flight = runLiveDiscoveryFlight(orgId, profile);
    inFlightLiveToolDiscoveries.set(key, flight);
    void flight.finally(() => {
      if (inFlightLiveToolDiscoveries.get(key) === flight) {
        inFlightLiveToolDiscoveries.delete(key);
      }
    }).catch(() => {});
    return flight;
  };
  type CapturedDiscoveryGen = { readonly gen: number; readonly expiresAtMs: number };
  type LiveSchemaLookupResult =
    | {
        readonly ok: true;
        readonly snapshot: LiveDiscoverySnapshot;
        readonly gen: number;
        readonly expiresAtMs: number;
      }
    | { readonly ok: false; readonly errorResponse: Response };
  const areCapturedGenerationsCurrent = (captured: ReadonlyMap<string, CapturedDiscoveryGen>): boolean => {
    const now = currentTimeMs();
    for (const [key, cap] of captured) {
      if ((latestCompletedDiscoveryGen.get(key) ?? 0) !== cap.gen || cap.expiresAtMs <= now) {
        return false;
      }
    }
    return true;
  };
  const assertCapturedGenerationsCurrent = (captured: ReadonlyMap<string, CapturedDiscoveryGen>): void => {
    if (!areCapturedGenerationsCurrent(captured)) {
      throw new DiscoverySupersededError();
    }
  };
  const getLiveToolSchemas = async (orgId: string, profile: string): Promise<LiveSchemaLookupResult> => {
    const key = `${orgId}\0${profile}`;
    const cached = liveToolSchemaCache.get(key);
    if (cached && cached.expiresAtMs > currentTimeMs()) {
      return { ok: true, snapshot: cached.snapshot, gen: cached.gen, expiresAtMs: cached.expiresAtMs };
    }
    if (cached) liveToolSchemaCache.delete(key);
    if (!deps.workflowStarter.listConnectTools) {
      return { ok: true, snapshot: { liveAvailable: false }, gen: 0, expiresAtMs: 0 };
    }
    const existingFlight = inFlightLiveToolDiscoveries.get(key);
    if (existingFlight) {
      try {
        const res = await existingFlight;
        return { ok: true, snapshot: res.snapshot, gen: res.gen, expiresAtMs: res.expiresAtMs };
      } catch (err) {
        if (err instanceof DiscoveryBusyError) {
          return {
            ok: false,
            errorResponse: new Response(JSON.stringify({ ok: false, error: 'connect_discovery_busy' }), {
              status: 503,
              headers: { 'content-type': 'application/json' },
            }),
          };
        }
        return { ok: true, snapshot: { liveAvailable: false }, gen: 0, expiresAtMs: 0 };
      }
    }
    const limited = rateLimit('connect_discovery_val', orgId);
    if (limited) return { ok: false, errorResponse: limited };
    const flight = startOrdinaryDiscoveryFlight(orgId, profile);
    try {
      const res = await flight;
      return { ok: true, snapshot: res.snapshot, gen: res.gen, expiresAtMs: res.expiresAtMs };
    } catch (err) {
      if (err instanceof DiscoveryBusyError) {
        return {
          ok: false,
          errorResponse: new Response(JSON.stringify({ ok: false, error: 'connect_discovery_busy' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          }),
        };
      }
      return { ok: true, snapshot: { liveAvailable: false }, gen: 0, expiresAtMs: 0 };
    }
  };
  const hasExternalSubflowRef = (def: unknown, depth = 0): boolean => {
    if (!object(def)) return false;
    if (depth > 4) return true;
    const stack: unknown[] = [];
    if (Array.isArray(def.nodes)) stack.push(def.nodes);
    let visited = 0;
    while (stack.length > 0 && visited < 500) {
      const group = stack.pop();
      if (!Array.isArray(group)) continue;
      for (const raw of group) {
        if (++visited > 500) return true;
        if (!object(raw)) continue;
        if (raw.type === 'subflow') {
          if (object(raw.definition)) {
            if (hasExternalSubflowRef(raw.definition, depth + 1)) return true;
          } else {
            return true;
          }
        } else if (raw.type === 'for_each') {
          if (Array.isArray(raw.body)) stack.push(raw.body);
          else if (object(raw.body) && Array.isArray(raw.body.nodes)) stack.push(raw.body.nodes);
        }
      }
    }
    return stack.length > 0;
  };
  const loadExternalSubflowsForDefinitions = async (
    orgId: string,
    definitions: readonly unknown[],
  ): Promise<Record<string, ObjectValue>> => {
    const candidates = definitions.filter((def): def is ObjectValue => object(def) && hasExternalSubflowRef(def));
    if (candidates.length === 0) return {};
    return withOrgTx(deps.pool, orgId, (client) => resolveSubflowSnapshotsBatch(client, candidates));
  };
  const validateExternalSubflows = (
    flowValidator: FlowValidatorPort,
    subflows: Record<string, ObjectValue>,
  ): { ok: true } | { ok: false; findings: Array<{ rule: string; severity: 'error'; path: string; message: string }> } => {
    const errors: Array<{ rule: string; severity: 'error'; path: string; message: string }> = [];
    for (const [key, snapshot] of Object.entries(subflows)) {
      const checked = flowValidator.validateFlow(snapshot);
      if (!checked.ok) {
        let added = false;
        for (const finding of checked.findings) {
          if (finding.severity === 'error') {
            added = true;
            errors.push({
              rule: finding.rule,
              severity: 'error',
              path: `$.subflows.${key}${finding.path.startsWith('$') ? finding.path.slice(1) : `.${finding.path}`}`,
              message: finding.message,
            });
          }
        }
        if (!added) {
          errors.push({
            rule: 'FLOW_VALIDATOR_REJECTED',
            severity: 'error',
            path: `$.subflows.${key}`,
            message: `Referenced subflow "${key}" failed live validation`,
          });
        }
      }
    }
    return errors.length > 0 ? { ok: false, findings: errors } : { ok: true };
  };
  const extractConnectProfileSlug = (def: unknown): string | null => {
    if (!object(def) || !object(def.tenant) || typeof def.tenant.connectProfileSlug !== 'string') return null;
    const slug = def.tenant.connectProfileSlug.trim();
    return /^[a-z][a-z0-9_-]{1,62}$/.test(slug) ? slug : null;
  };
  const collectToolProfiles = (
    def: unknown,
    out: Set<string>,
    state: { missingValidProfile: boolean },
    depth = 0,
  ): void => {
    if (!object(def)) return;
    if (depth > 4) {
      state.missingValidProfile = true;
      return;
    }
    let usesConnectTools = false;
    if (object(def.trigger) && def.trigger.type === 'poll' && object(def.trigger.source) && def.trigger.source.kind === 'connect_tool') {
      usesConnectTools = true;
    }
    const stack: unknown[] = [];
    if (Array.isArray(def.nodes)) stack.push(def.nodes);
    let visitedNodes = 0;
    while (stack.length > 0 && visitedNodes < 500) {
      const group = stack.pop();
      if (!Array.isArray(group)) continue;
      for (const raw of group) {
        if (++visitedNodes > 500) {
          usesConnectTools = true;
          break;
        }
        if (!object(raw)) continue;
        if (raw.type === 'connect_tool' || raw.type === 'query' || raw.type === 'refresh_entity') {
          usesConnectTools = true;
        }
        if (raw.type === 'for_each') {
          if (Array.isArray(raw.body)) stack.push(raw.body);
          else if (object(raw.body) && Array.isArray(raw.body.nodes)) stack.push(raw.body.nodes);
        } else if (raw.type === 'subflow' && object(raw.definition)) {
          collectToolProfiles(raw.definition, out, state, depth + 1);
        }
      }
    }
    if (visitedNodes >= 500 && stack.length > 0) {
      usesConnectTools = true;
    }
    if (usesConnectTools) {
      const profile = extractConnectProfileSlug(def);
      if (profile) out.add(profile);
      else state.missingValidProfile = true;
    }
  };
  const composeValidators = (
    primary: FlowValidatorPort,
    secondary: FlowValidatorPort,
  ): FlowValidatorPort => ({
    validateFlow(definition: unknown) {
      const a = primary.validateFlow(definition);
      const b = secondary.validateFlow(definition);
      return { ok: a.ok && b.ok, findings: [...a.findings, ...b.findings] };
    },
  });
  type ResolvedValidatorResult =
    | {
        readonly ok: true;
        readonly validator: FlowValidatorPort;
        readonly legacyPatternsValidator: FlowValidatorPort;
        readonly capturedGenerations: ReadonlyMap<string, CapturedDiscoveryGen>;
      }
    | { readonly ok: false; readonly errorResponse: Response };
  const makeLegacyMainValidator = (allowLegacyPatterns = false): FlowValidatorPort => {
    const legacy = new PureTsFlowValidator({
      strict: true,
      legacyHttpCompat: true,
      ...(allowLegacyPatterns ? { allowLegacyPatterns: true } : {}),
      toolSchemas: DEFAULT_KNOWN_TOOL_SCHEMAS,
    });
    return deps.validator ? composeValidators(deps.validator, legacy) : legacy;
  };
  const resolveValidatorForDefinitions = async (
    orgId: string,
    definitions: readonly unknown[],
    externalSubflows?: Readonly<Record<string, ObjectValue>>,
    options?: {
      readonly forceStrict?: boolean;
      readonly allowDraftConnectFallback?: boolean;
      readonly allowLegacyPatterns?: boolean;
    },
  ): Promise<ResolvedValidatorResult> => {
    const requiresV2 = definitions.some(
      def => object(def) && definitionRequiresV2Bridge(def, externalSubflows),
    );
    if (!strictHttpActivation && !options?.forceStrict && !requiresV2) {
      const legacy = makeLegacyMainValidator(options?.allowLegacyPatterns === true);
      const legacyPatterns = options?.allowLegacyPatterns === true ? legacy : makeLegacyMainValidator(true);
      return {
        ok: true,
        validator: legacy,
        legacyPatternsValidator: legacyPatterns,
        capturedGenerations: new Map(),
      };
    }
    const profiles = new Set<string>();
    const state = { missingValidProfile: false };
    for (const def of definitions) collectToolProfiles(def, profiles, state);
    const hasSubflowRefs = externalSubflows !== undefined && definitions.some(def => hasExternalSubflowRef(def));
    if (profiles.size === 0 && !state.missingValidProfile) {
      const makeNoProfileValidator = (allowLegacyPatterns: boolean): FlowValidatorPort => {
        if (!hasSubflowRefs && !allowLegacyPatterns) return validator;
        const next = new PureTsFlowValidator({
          strict: true,
          ...(allowLegacyPatterns ? { allowLegacyPatterns: true } : {}),
          toolSchemas: DEFAULT_KNOWN_TOOL_SCHEMAS,
          ...(hasSubflowRefs ? { externalSubflows } : {}),
        });
        return deps.validator ? composeValidators(deps.validator, next) : next;
      };
      const resolvedValidator = makeNoProfileValidator(options?.allowLegacyPatterns === true);
      const resolvedLegacyPatterns = options?.allowLegacyPatterns === true
        ? resolvedValidator
        : makeNoProfileValidator(true);
      return {
        ok: true,
        validator: resolvedValidator,
        legacyPatternsValidator: resolvedLegacyPatterns,
        capturedGenerations: new Map(),
      };
    }
    if (profiles.size > 0 && !deps.workflowStarter.listConnectTools && !options?.allowDraftConnectFallback) {
      return {
        ok: false,
        errorResponse: new Response(
          JSON.stringify({ ok: false, error: 'connect_discovery_unavailable', profile: [...profiles][0] }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        ),
      };
    }
    const profileList = [...profiles];
    const toolSchemasByProfile = new Map<string, Map<string, ToolSchemaPinDescriptor>>();
    const incompleteDiscoveryProfiles = new Set<string>();
    const capturedGenerations = new Map<string, CapturedDiscoveryGen>();
    const staticDraftProfiles = new Set<string>();
    for (let i = 0; i < profileList.length; i += MAX_PER_ORG_DISCOVERY_IN_FLIGHT) {
      const batch = profileList.slice(i, i + MAX_PER_ORG_DISCOVERY_IN_FLIGHT);
      const results = await Promise.all(
        batch.map(async (profile) => [profile, await getLiveToolSchemas(orgId, profile)] as const),
      );
      for (const [profile, res] of results) {
        if (!res.ok) return { ok: false, errorResponse: res.errorResponse };
        if (!res.snapshot.liveAvailable) {
          if (options?.allowDraftConnectFallback) {
            toolSchemasByProfile.set(profile, DRAFT_STATIC_TOOL_SCHEMAS);
            staticDraftProfiles.add(profile);
            continue;
          }
          return {
            ok: false,
            errorResponse: new Response(
              JSON.stringify({ ok: false, error: 'connect_discovery_unavailable', profile }),
              { status: 503, headers: { 'content-type': 'application/json' } },
            ),
          };
        }
        capturedGenerations.set(`${orgId}\0${profile}`, { gen: res.gen, expiresAtMs: res.expiresAtMs });
        toolSchemasByProfile.set(profile, res.snapshot.schemas);
        if (res.snapshot.truncated || res.snapshot.skippedCount > 0) {
          incompleteDiscoveryProfiles.add(profile);
        }
      }
    }
    const buildRoutedValidator = (allowLegacyPatterns: boolean): FlowValidatorPort => {
      const profileValidator = (requireLiveReadOnlyVerification: boolean) => new PureTsFlowValidator({
        strict: true,
        ...(allowLegacyPatterns ? { allowLegacyPatterns: true } : {}),
        toolSchemas: DEFAULT_KNOWN_TOOL_SCHEMAS,
        toolSchemasByProfile,
        incompleteDiscoveryProfiles,
        requireLiveReadOnlyVerification,
        ...(externalSubflows !== undefined ? { externalSubflows } : {}),
      });
      const liveValidator = profileValidator(true);
      const staticDraftValidator = staticDraftProfiles.size > 0 ? profileValidator(false) : liveValidator;
      const routedValidator: FlowValidatorPort = {
        validateFlow: definition =>
          (staticDraftProfiles.has(extractConnectProfileSlug(definition) ?? '') ? staticDraftValidator : liveValidator).validateFlow(definition),
      };
      return deps.validator ? composeValidators(deps.validator, routedValidator) : routedValidator;
    };
    const resolvedValidator = buildRoutedValidator(options?.allowLegacyPatterns === true);
    const resolvedLegacyPatterns = options?.allowLegacyPatterns === true
      ? resolvedValidator
      : buildRoutedValidator(true);
    return {
      ok: true,
      validator: resolvedValidator,
      legacyPatternsValidator: resolvedLegacyPatterns,
      capturedGenerations,
    };
  };
  const extensionRegistry = deps.extensionRegistry ?? createEstateExtensionRegistry('providers');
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
  const drainScheduleOutbox = async (orgId: string, targetScheduleIds?: ReadonlySet<string>): Promise<void> => {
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
      const failedSnapshots = new Map<string, string>();
      const entryErrors = new Map<string, unknown>();
      try {
        for (let pass = 0; pass < 8; pass++) {
          const queued = await withOrgTx(deps.pool, orgId, client => client.query<{ key: string; value_json: unknown }>(
            'SELECT key,value_json FROM fl_state_kv WHERE namespace=$1 ORDER BY key',
            [SCHEDULE_OUTBOX_NAMESPACE],
          ));
          if (queued.rows.length === 0) break;
          let drainedAny = false;
          for (const entry of queued.rows) {
            const item = entry.value_json;
            if (!object(item)) continue;
            let snapshotJson: string;
            try {
              snapshotJson = canonicalizeJson(item);
            } catch (error) {
              let rawSnapshot: string;
              try {
                rawSnapshot = JSON.stringify(item);
              } catch {
                rawSnapshot = '__unserializable__';
              }
              failedSnapshots.set(entry.key, rawSnapshot);
              entryErrors.set(entry.key, error);
              continue;
            }
            if (failedSnapshots.get(entry.key) === snapshotJson) continue;
            if ((item.op === 'sync' || item.op === 'sync_v2') && object(item.request)) {
              if (!deps.workflowStarter.syncSchedule) continue;
              await renewLease();
              try {
                await deps.workflowStarter.syncSchedule(item.request as SyncScheduleRequest);
              } catch (error) {
                failedSnapshots.set(entry.key, snapshotJson);
                entryErrors.set(entry.key, error);
                continue;
              }
            } else if (item.op === 'delete' && typeof item.scheduleId === 'string') {
              if (!deps.workflowStarter.deleteSchedule) continue;
              await renewLease();
              try {
                await deps.workflowStarter.deleteSchedule(orgId, item.scheduleId);
              } catch (error) {
                failedSnapshots.set(entry.key, snapshotJson);
                entryErrors.set(entry.key, error);
                continue;
              }
            } else {
              continue;
            }
            failedSnapshots.delete(entry.key);
            entryErrors.delete(entry.key);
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
              if (current.rows[0]) {
                let currentSnapshot: string | null = null;
                try {
                  currentSnapshot = canonicalizeJson(current.rows[0].value_json);
                } catch {
                  currentSnapshot = null;
                }
                if (currentSnapshot === snapshotJson) {
                  await client.query('DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2', [SCHEDULE_OUTBOX_NAMESPACE, entry.key]);
                }
              }
            });
          }
          if (!drainedAny) break;
        }
      } finally {
        await withOrgTx(deps.pool, orgId, client => client.query(
          "DELETE FROM fl_state_kv WHERE namespace=$1 AND key='lock' AND value_json->>'owner'=$2",
          [SCHEDULE_OUTBOX_LEASE_NAMESPACE, leaseOwner],
        ));
      }
      if (entryErrors.size > 0) {
        if (targetScheduleIds) {
          for (const scheduleId of targetScheduleIds) {
            if (entryErrors.has(scheduleId)) throw entryErrors.get(scheduleId);
          }
        } else {
          throw entryErrors.values().next().value;
        }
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
  const declaredOverLimit = (length: string | undefined, maxSize: number): boolean =>
    length !== undefined && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > maxSize);
  const limited = (maxSize: number) => {
    const middleware = bodyLimit({ maxSize, onError: c => c.json({ ok: false, error: 'payload_too_large' }, 413) });
    return async (c: import('hono').Context<{ Variables: Variables }>, next: import('hono').Next) => {
      const length = c.req.header('content-length');
      if (declaredOverLimit(length, maxSize)) return c.json({ ok: false, error: 'payload_too_large' }, 413);
      if (c.req.raw.body && length !== undefined) {
        const headers = new Headers(c.req.raw.headers); headers.delete('content-length');
        c.req.raw = new Request(c.req.raw, { headers });
      }
      return middleware(c, next);
    };
  };
  const ingressLimit = limited(1024 * 1024);
  const copilotLimit = limited(256 * 1024);
  const declaredLimit = (maxSize: number) => async (c: import('hono').Context<{ Variables: Variables }>, next: import('hono').Next) =>
    declaredOverLimit(c.req.header('content-length'), maxSize) ? c.json({ ok: false, error: 'payload_too_large' }, 413) : next();
  const blobLimit = declaredLimit(WAVE4_BLOB_UPLOAD_MAX_BYTES);
  const emailIngressLimit = declaredLimit(EMAIL_INGRESS_MAX_BODY_BYTES);
  const v1Limit = limited(4 * 1024 * 1024);
  const agentHandoffBodyLimit = limited(AGENT_HANDOFF_MAX_BODY_BYTES);
  const recipeInstallBodyLimit = limited(SHOPIFY_RECIPE_INSTALL_MAX_BODY_BYTES);
  const blobStore: BlobStorePort | null = deps.blobStore ?? null;
  app.use('/v1/ingress/*', (c, next) => (c.req.path.startsWith('/v1/ingress/email/') ? emailIngressLimit(c, next) : ingressLimit(c, next)));
  app.use('/v1/copilot/*', copilotLimit);
  app.use('/v1/blobs', blobLimit);
  app.use('/internal/*', ingressLimit);
  app.use('/v1/*', async (c, next) =>
    c.req.path.startsWith('/v1/ingress/') ||
    c.req.path.startsWith('/v1/copilot/') ||
    c.req.path === '/v1/blobs'
      ? next()
      : c.req.path === '/v1/agent-handoffs'
        ? agentHandoffBodyLimit(c, next)
        : SHOPIFY_RECIPE_INSTALL_PATH_RE.test(c.req.path)
          ? recipeInstallBodyLimit(c, next)
          : v1Limit(c, next),
  );
  app.get('/healthz', (c) => c.json({ ok: true, status: 'ok' }));
  app.get('/readyz', async (c) => {
    try { await deps.pool.query('SELECT 1'); return c.json({ ok: true, db: 'ok' }); }
    catch { return c.json({ ok: false, db: 'error' }, 503); }
  });
  const discoveryOrigin = (c: import('hono').Context<{ Variables: Variables }>) =>
    resolveDiscoveryBaseUrl(c.req.url, c.req.raw.headers, deps.publicBaseUrl);
  const discoveryJson = (payload: Record<string, unknown>) =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'x-content-type-options': 'nosniff',
      },
    });
  app.get('/.well-known/agent-card.json', (c) => discoveryJson(buildFlowsAgentCard(discoveryOrigin(c))));
  app.get('/.well-known/agent.json', (c) => discoveryJson(buildFlowsAgentCard(discoveryOrigin(c))));
  app.get('/llms.txt', (c) =>
    new Response(buildFlowsLlmsTxt(discoveryOrigin(c)), {
      status: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'x-content-type-options': 'nosniff',
      },
    }),
  );
  const forwardedClientSecrets = (deps.forwardedClientSecrets ?? []).filter(secret => secret.length > 0);
  let lastWarnedForwardedUnconfiguredSec = Number.NEGATIVE_INFINITY;
  let lastWarnedForwardedInvalidSec = Number.NEGATIVE_INFINITY;
  const preAuthClientKey = (c: import('hono').Context<{ Variables: Variables }>) => {
    const peer = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
    const nowSec = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    return resolveClientKey({
      header: name => c.req.header(name),
      peer,
      trustedHeader: deps.trustedProxyHeader,
      trustedHops: deps.trustedProxyHops,
      forwardedSecrets: forwardedClientSecrets,
      nowSec,
      onForwardedAddressIgnored: (reason) => {
        if (reason === 'unconfigured' && nowSec - lastWarnedForwardedUnconfiguredSec >= 60) {
          lastWarnedForwardedUnconfiguredSec = nowSec;
          warn({ level: 'warn', component: 'client_address', reason: 'forwarded_ip_secret_unconfigured', message: 'Received a signed forwarded client address without ARCHWAY_FLOWS_FORWARDED_IP_SECRET configured; ignoring it.' });
        }
        if (reason === 'invalid_signature' && nowSec - lastWarnedForwardedInvalidSec >= 60) {
          lastWarnedForwardedInvalidSec = nowSec;
          warn({ level: 'warn', component: 'client_address', reason: 'forwarded_ip_signature_invalid', message: 'Received a signed forwarded client address that failed verification; ignoring it.' });
        }
      },
    });
  };
  app.get('/v1/openapi.json', (c) => discoveryJson(buildFlowsOpenApiSpec(discoveryOrigin(c))));
  app.use('/v1/*', async (c, next) => {
    if (c.req.path.startsWith('/v1/ingress/') || c.req.path.startsWith('/v1/internal/')) return next();
    if (isShopifyRecipeRequest(c.req.method, c.req.path) && c.req.header('x-archway-signature') !== undefined) return next();
    const token = bearer(c.req.header('authorization'));
    const identity = token ? await deps.authResolver(token) : null;
    if (identity && !('orgId' in identity)) return c.json({ ok: false, error: identity.error }, identity.status);
    if (!identity || !isTenantOrgId(identity.orgId)) return unauthorized();
    if (
      c.req.path !== '/v1/mcp' &&
      c.req.path !== '/v1/mcp/control-plane' &&
      c.req.path !== '/v1/mcp/agent' &&
      !canRead(identity)
    ) return c.json({ ok: false, error: 'forbidden' }, 403);
    c.set('identity', identity);
    return next();
  });
  app.get('/v1/extensions', c => c.json({ ok: true, extensions: extensionRegistry.listManifests(), palette: extensionRegistry.exportPaletteMetadata() }));
  app.get('/v1/webhook-providers', c => c.json({ ok: true, providers: WEBHOOK_PROVIDERS }));
  type RecipeCaller =
    | { readonly kind: 'bearer'; readonly orgId: string; readonly actorId: string; readonly actorRole: string }
    | { readonly kind: 'bridge'; readonly orgId: string; readonly actorId: string; readonly actorRole: string; readonly shopDomain: string; readonly rawShopId: string };
  type RecipeInstallOutcome = { readonly status: 'installed' | 'already_installed'; readonly versionId: string | null };
  const recipeNowSec = () => (deps.nowSec ? deps.nowSec() : Math.floor(Date.now() / 1000));
  type BridgeShop = { readonly shopDomain: string; readonly shopId: string; readonly rawShopId: string };
  type LinkedBridgeShop = BridgeShop & { readonly orgId: string };
  type UnlinkedBridgeShop = BridgeShop & { readonly orgId: null };
  const authenticateShopifyBridgeShop = async (
    c: import('hono').Context<{ Variables: Variables }>,
    method: 'GET' | 'POST',
    rawBody: Uint8Array,
    routeClass: 'recipes' | 'connections',
  ): Promise<LinkedBridgeShop | UnlinkedBridgeShop | Response> => {
    const signature = c.req.header('x-archway-signature') ?? '';
    if (!deps.shopifyBridgeSecret) return c.json({ ok: false, error: 'shopify_bridge_unconfigured' }, 503);
    const nonce = c.req.header('x-archway-nonce') ?? '';
    const rawShopId = c.req.header('x-archway-shop-id') ?? '';
    const verified = verifyShopifyFlowsBridgeSignature({
      secret: deps.shopifyBridgeSecret,
      method,
      pathname: c.req.path,
      shopDomain: c.req.header('x-archway-shop') ?? '',
      shopId: rawShopId,
      timestamp: c.req.header('x-archway-timestamp') ?? '',
      nonce,
      rawBody,
      signature,
      nowSec: recipeNowSec(),
    });
    if (!verified.ok) {
      const invalidThrottled = rateLimit('preauth', `shopify_recipes_invalid:${preAuthClientKey(c)}`);
      if (invalidThrottled) return invalidThrottled;
      return unauthorized();
    }
    const orgId = deps.shopifyOrgResolver
      ? await deps.shopifyOrgResolver({ shopDomain: verified.shopDomain, shopId: verified.shopId })
      : `org_shopify_${sha256Hex(verified.shopId).slice(0, 16)}`;
    if (typeof orgId !== 'string' || !isTenantOrgId(orgId)) {
      const unlinkedThrottled = rateLimit('preauth', `shopify_unlinked:${verified.shopId}`);
      if (unlinkedThrottled) return unlinkedThrottled;
      return { orgId: null, shopDomain: verified.shopDomain, shopId: verified.shopId, rawShopId };
    }
    const throttled = rateLimit(routeClass, orgId);
    if (throttled) return throttled;
    const nowSec = recipeNowSec();
    const fresh = await withOrgTx(deps.pool, orgId, client => client.query(
      `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
       VALUES ($1,$2,$3,$4,to_timestamp($5::double precision),to_timestamp($5::double precision + $6::double precision))
       ON CONFLICT (org_id,scope,dedupe_key) DO UPDATE
         SET metadata_json=EXCLUDED.metadata_json,created_at=EXCLUDED.created_at,expires_at=EXCLUDED.expires_at
         WHERE fl_dedupe_keys.expires_at IS NOT NULL AND fl_dedupe_keys.expires_at < to_timestamp($5::double precision)
       RETURNING dedupe_key`,
      [orgId, SHOPIFY_BRIDGE_NONCE_SCOPE, `${verified.shopId}:${nonce}`, JSON.stringify({ shop_domain: verified.shopDomain, method, pathname: c.req.path }), nowSec, SHOPIFY_BRIDGE_NONCE_TTL_SEC],
    ));
    if (fresh.rows.length === 0) return c.json({ ok: false, error: 'replayed_nonce' }, 401);
    return { orgId, shopDomain: verified.shopDomain, shopId: verified.shopId, rawShopId };
  };
  const authenticateShopifyBridge = async (
    c: import('hono').Context<{ Variables: Variables }>,
    method: 'GET' | 'POST',
    rawBody: Uint8Array,
    routeClass: 'recipes' | 'connections',
  ): Promise<LinkedBridgeShop | Response> => {
    const bridge = await authenticateShopifyBridgeShop(c, method, rawBody, routeClass);
    if (bridge instanceof Response || bridge.orgId !== null) return bridge;
    return c.json({ ok: false, error: 'shop_not_linked' }, 403);
  };
  const authenticateRecipeCaller = async (
    c: import('hono').Context<{ Variables: Variables }>,
    method: 'GET' | 'POST',
    rawBody: Uint8Array,
  ): Promise<RecipeCaller | Response> => {
    if (c.req.header('x-archway-signature') === undefined) {
      const identity = c.get('identity');
      if (method === 'POST' && !canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
      const throttled = rateLimit('recipes', identity.orgId);
      if (throttled) return throttled;
      return { kind: 'bearer', orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'unknown' };
    }
    const bridge = await authenticateShopifyBridge(c, method, rawBody, 'recipes');
    if (bridge instanceof Response) return bridge;
    return { kind: 'bridge', orgId: bridge.orgId, actorId: `shopify:${bridge.shopDomain}`, actorRole: 'shopify_bridge', shopDomain: bridge.shopDomain, rawShopId: bridge.rawShopId };
  };
  const wave4: Wave4Context = {
    app,
    pool: deps.pool,
    workflowStarter: deps.workflowStarter,
    validator,
    internalAuthSecrets,
    blobDir: deps.blobDir?.trim() || null,
    ...(deps.allowLoopbackConnectBindings === true ? { allowLoopbackConnectBindings: true } : {}),
    ...(deps.allowEnvVendorSecrets === true ? { allowEnvVendorSecrets: true } : {}),
    ...(deps.callbackDnsLookup ? { dnsLookup: deps.callbackDnsLookup } : {}),
    ...(deps.connectProbeFetch ? { probeFetch: deps.connectProbeFetch } : {}),
    nowSec: recipeNowSec,
    rateLimit,
    preAuthClientKey,
    authenticateShopifyBridge: async (c, rawBody) => {
      const bridge = await authenticateShopifyBridge(c, 'POST', rawBody, 'connections');
      return bridge instanceof Response
        ? bridge
        : { orgId: bridge.orgId, shopDomain: bridge.shopDomain, shopId: bridge.shopId, orgDerivedFromShop: !deps.shopifyOrgResolver };
    },
    authenticateShopifyCompliance: async (c, rawBody) => {
      const bridge = await authenticateShopifyBridgeShop(c, 'POST', rawBody, 'connections');
      if (bridge instanceof Response) return bridge;
      return bridge.orgId === null
        ? { orgId: null, shopDomain: bridge.shopDomain, shopId: bridge.shopId }
        : { orgId: bridge.orgId, shopDomain: bridge.shopDomain, shopId: bridge.shopId, orgDerivedFromShop: !deps.shopifyOrgResolver };
    },
    dispatchConnectionsEvent: (orgId, event) => dispatchConnectionsEventForOrg(orgId, event),
    signalWithdrawal,
    replayRun: (identity, runId, fromNodeId, idempotencyKey) => executeReplayRunForOrg(identity, runId, fromNodeId, false, idempotencyKey),
    startFlowRun: createFlowRunStarter({
      workflowStarter: deps.workflowStarter,
      nowSec: recipeNowSec,
      withOrgCommitTx: withCallbackCommitTx,
      consumeQuota: (client, orgId, nowSec, excludeRunId) => consumeQuota(client, orgId, nowSec, excludeRunId, true),
      resolveSubflowSnapshots: (client, definition) => resolveSubflowSnapshots(client, definition),
      hasStrictHttpV1Marker,
      resolveStrictHttpV1,
      markRunStarted: (client, runRecordId, runId, attemptRunId) => markRunStartedInTx(client, runRecordId, runId, attemptRunId),
      markRunStartFailedAndRefund,
      markRunUncertainStart,
      markRunConfirmedStartedUnrecorded,
      isConfirmedNotStarted,
      isConfirmedStarted,
      isWorkflowAlreadyExists: error => isWorkflowAlreadyExistsError(error),
      isQuotaExceeded: (error): error is QuotaExceededError => error instanceof QuotaExceededError,
      personKey,
      cancelOnWithdrawal,
    }),
    notifyRunUpdate: (orgId, runRecordId) => notifyRunUpdate(orgId, runRecordId, { enqueue: true }),
    resolveWebhookSecret: async (ref, orgId) => (await deps.webhookSecretResolver?.(ref, orgId)) ?? null,
    invalidateLiveTools: (orgId, profileSlug) => { liveToolSchemaCache.delete(`${orgId}\0${profileSlug}`); },
  };
  registerWave4ConnectBindingRoutes(wave4);
  registerWave4AnalyticsRoutes(wave4);
  registerWave4ShopifyRoutes(wave4);
  registerWave4BlobAndEmailRoutes(wave4);
  registerWave4RunOpsRoutes(wave4);
  registerWave4AgentOpsRoutes(wave4);
  const vendorWebhooks = createVendorWebhookLifecycle({
    pool: deps.pool,
    nowSec: recipeNowSec,
    ...(deps.publicBaseUrl ? { publicBaseUrl: deps.publicBaseUrl } : {}),
    ...(deps.vendorCredentialResolver ? { credentialResolver: deps.vendorCredentialResolver } : {}),
    ...(deps.storeWebhookSecret ? { storeWebhookSecret: deps.storeWebhookSecret } : {}),
    ...(deps.deleteWebhookSecret ? { deleteWebhookSecret: deps.deleteWebhookSecret } : {}),
    ...(deps.webhookSecretResolver ? { webhookSecretResolver: deps.webhookSecretResolver } : {}),
    ...(deps.vendorWebhookFetch ? { fetchImpl: deps.vendorWebhookFetch } : {}),
  });
  registerWave4VendorWebhookRoutes(wave4, vendorWebhooks);
  const standaloneShopifyRecipes = deps.standaloneShopifyRecipes ?? loadStandaloneShopifyRecipes();
  const standaloneShopifyRecipeBySlug = new Map(standaloneShopifyRecipes.map(recipe => [recipe.slug, recipe]));
  const standaloneShopifyRecipeSlugs = new Set(standaloneShopifyRecipeBySlug.keys());
  const allShopifyRecipes: readonly ShopifyRecipe[] = (() => {
    if (standaloneShopifyRecipes.length === 0) return SHOPIFY_RECIPE_CATALOG;
    const merged: ShopifyRecipe[] = [];
    const seen = new Set<string>();
    const appendUnique = (list: readonly ShopifyRecipe[]) => {
      for (const recipe of list) {
        if (seen.has(recipe.slug)) continue;
        seen.add(recipe.slug);
        merged.push(recipe);
      }
    };
    if (deps.standaloneMode === true) {
      appendUnique(standaloneShopifyRecipes);
      appendUnique(SHOPIFY_RECIPE_CATALOG);
    } else {
      appendUnique(SHOPIFY_RECIPE_CATALOG);
      appendUnique(standaloneShopifyRecipes);
    }
    return merged;
  })();
  const resolveShopifyRecipe = (slug: string): ShopifyRecipe | undefined =>
    deps.standaloneMode === true
      ? (standaloneShopifyRecipeBySlug.get(slug) ?? getShopifyRecipe(slug))
      : (getShopifyRecipe(slug) ?? standaloneShopifyRecipeBySlug.get(slug));
  app.get(SHOPIFY_RECIPES_PATH, async (c) => {
    const caller = await authenticateRecipeCaller(c, 'GET', new Uint8Array());
    if (caller instanceof Response) return caller;
    const profile = c.req.query('connectProfileSlug');
    // Bridge v1 signs the pathname and body only. Use the default profile for bridge GETs.
    if (profile !== undefined && (caller.kind === 'bridge' || !SHOPIFY_CONNECT_PROFILE_RE.test(profile))) {
      return c.json({ ok: false, error: 'invalid_connect_profile' }, 400);
    }
    const installed = await withOrgTx(deps.pool, caller.orgId, client => client.query<{ slug: string; status: string }>(
      'SELECT slug, status FROM fl_flows WHERE org_id = $1 AND slug = ANY($2::text[])',
      [caller.orgId, allShopifyRecipes.map(recipe => recipe.slug)],
    ), { readOnly: true });
    const bySlug = new Map(installed.rows.map(row => [row.slug, row]));
    // Existing drafts remain accessible during a Connect outage. New
    // recipes must be satisfiable by the selected profile, including schema pins.
    const candidates = allShopifyRecipes
      .filter(recipe => !bySlug.has(recipe.slug))
      .map(recipe => recipe.buildDefinition(profile ? { connectProfileSlug: profile } : undefined));
    const resolved = await resolveValidatorForDefinitions(caller.orgId, candidates, undefined, { forceStrict: true });
    if (!resolved.ok && bySlug.size === 0) return resolved.errorResponse;
    const unavailable = new Set(candidates.filter(definition =>
      !resolved.ok || !resolved.validator.validateFlow(definition).ok,
    ).map(definition => definition.slug));
    const candidateProfiles = new Set<string>();
    for (const definition of candidates) {
      const candidateProfile = extractConnectProfileSlug(definition);
      if (candidateProfile) candidateProfiles.add(candidateProfile);
    }
    if (candidateProfiles.size === 0) {
      candidateProfiles.add(profile ?? 'store-primary');
    }
    const nowMs = currentTimeMs();
    let hasStandaloneShopifyTools = false;
    let hasEstateCommerceTools = false;
    for (const candidateProfile of candidateProfiles) {
      const cached = liveToolSchemaCache.get(`${caller.orgId}\0${candidateProfile}`);
      if (!cached || cached.expiresAtMs <= nowMs || !cached.snapshot.liveAvailable) continue;
      if (cached.snapshot.schemas.has('shopify_get_order') || cached.snapshot.schemas.has('shopify_add_order_tag')) {
        hasStandaloneShopifyTools = true;
      }
      if (cached.snapshot.schemas.has('commerce_get_order') || cached.snapshot.schemas.has('commerce_add_order_tag')) {
        hasEstateCommerceTools = true;
      }
    }
    const preferStandalone =
      standaloneShopifyRecipes.length > 0 &&
      (deps.standaloneMode === true || (hasStandaloneShopifyTools && !hasEstateCommerceTools));
    const orderedCatalog: readonly ShopifyRecipe[] = preferStandalone
      ? [
          ...standaloneShopifyRecipes,
          ...SHOPIFY_RECIPE_CATALOG.filter(recipe => !standaloneShopifyRecipeSlugs.has(recipe.slug)),
        ]
      : allShopifyRecipes;
    const recipes = orderedCatalog.filter(recipe => !unavailable.has(recipe.slug)).map(recipe => {
      const existing = bySlug.get(recipe.slug);
      return {
        slug: recipe.slug,
        title: recipe.title,
        summary: recipe.summary,
        category: recipe.category,
        triggerLabel: recipe.triggerLabel,
        estimatedMinutesSaved: recipe.estimatedMinutesSaved,
        requiredModules: [...recipe.requiredModules],
        installed: existing !== undefined,
        ...(existing ? { installedFlowSlug: existing.slug, installedStatus: existing.status, studioPath: `/flows/${existing.slug}` } : {}),
      };
    });
    if (!recipes.length && unavailable.size > 0) {
      return c.json({ ok: false, error: 'recipe_tools_unavailable' }, 422, { 'Cache-Control': 'private, no-store' });
    }
    return c.json({ ok: true, recipes, ...(!resolved.ok ? { discoveryUnavailable: true } : {}) }, 200, { 'Cache-Control': 'private, no-store' });
  });
  app.post(`${SHOPIFY_RECIPES_PATH}/:slug/install`, async (c) => {
    const rawBody = new Uint8Array(await c.req.arrayBuffer());
    const caller = await authenticateRecipeCaller(c, 'POST', rawBody);
    if (caller instanceof Response) return caller;
    const slug = c.req.param('slug');
    const recipe = SHOPIFY_RECIPE_SLUG_RE.test(slug) ? resolveShopifyRecipe(slug) : undefined;
    if (!recipe) return c.json({ ok: false, error: 'recipe_not_found' }, 404);
    let body: unknown;
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
      body = text.trim() ? JSON.parse(text) : {};
    } catch {
      return c.json({ ok: false, error: 'invalid_json' }, 400);
    }
    if (!object(body) || Object.keys(body).some(key => !SHOPIFY_RECIPE_INSTALL_KEYS.has(key))) {
      return c.json({ ok: false, error: 'invalid_install_request' }, 400);
    }
    if (caller.kind === 'bridge' && (body.shopDomain !== caller.shopDomain || body.shopId !== caller.rawShopId)) {
      return c.json({ ok: false, error: 'shop_mismatch' }, 400);
    }
    for (const key of ['shopDomain', 'shopId'] as const) {
      if (body[key] !== undefined && (typeof body[key] !== 'string' || body[key].length > 255)) return c.json({ ok: false, error: 'invalid_install_request' }, 400);
    }
    const profile = body.connectProfileSlug;
    if (profile !== undefined && (typeof profile !== 'string' || !SHOPIFY_CONNECT_PROFILE_RE.test(profile))) {
      return c.json({ ok: false, error: 'invalid_connect_profile' }, 400);
    }
    const idempotencyKey = body.idempotencyKey;
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !SHOPIFY_IDEMPOTENCY_KEY_RE.test(idempotencyKey))) {
      return c.json({ ok: false, error: 'invalid_idempotency_key' }, 400);
    }
    const enabled = body.enabledModules;
    if (caller.kind === 'bridge' && enabled === undefined) {
      return c.json({ ok: false, error: 'invalid_enabled_modules' }, 400);
    }
    if (enabled !== undefined) {
      if (!Array.isArray(enabled) || enabled.length > 20 || !enabled.every(module => typeof module === 'string' && SHOPIFY_MODULE_RE.test(module))) {
        return c.json({ ok: false, error: 'invalid_enabled_modules' }, 400);
      }
      const missingModules = recipe.requiredModules.filter(module => !enabled.includes(module));
      if (missingModules.length > 0) return c.json({ ok: false, error: 'missing_required_modules', missingModules }, 422);
    }
    const definition = recipe.buildDefinition(typeof profile === 'string' ? { connectProfileSlug: profile } : undefined);
    const validation = validateFlowDefinition(definition, { strict: true });
    if (!validation.ok) return c.json({ ok: false, error: 'recipe_invalid', findings: validation.findings }, 422);
    const readInstalled = async (client: PoolClient) => (await client.query<{ version_id: string | null }>(
      `SELECT (SELECT v.id FROM fl_flow_versions v WHERE v.org_id = f.org_id AND v.flow_id = f.id ORDER BY v.version_num DESC LIMIT 1) AS version_id
       FROM fl_flows f WHERE f.org_id = $1 AND f.slug = $2`,
      [caller.orgId, slug],
    )).rows[0];
    let installed: RecipeInstallOutcome | undefined;
    const live = await resolveValidatorForDefinitions(caller.orgId, [definition], undefined, { forceStrict: true });
    const check = live.ok ? live.validator.validateFlow(definition) : undefined;
    if (!check?.ok) {
      const existing = await withOrgTx(deps.pool, caller.orgId, readInstalled, { readOnly: true });
      if (!existing) {
        if (!live.ok) return live.errorResponse;
        return c.json({ ok: false, error: 'recipe_tools_unavailable', findings: check?.findings }, 422);
      }
      installed = { status: 'already_installed', versionId: existing.version_id };
    }
    const outcome: RecipeInstallOutcome = installed ?? await withOrgTx(deps.pool, caller.orgId, async (client): Promise<RecipeInstallOutcome> => {
      const existing = await readInstalled(client);
      if (existing) return { status: 'already_installed', versionId: existing.version_id };
      const flowId = randomUUID();
      const created = await client.query(
        `INSERT INTO fl_flows (id, org_id, slug, title, description, status) VALUES ($1,$2,$3,$4,$5,'draft') ON CONFLICT (org_id, slug) DO NOTHING RETURNING id`,
        [flowId, caller.orgId, slug, definition.title, definition.description ?? null],
      );
      if (created.rows.length === 0) return { status: 'already_installed', versionId: (await readInstalled(client))?.version_id ?? null };
      const versionId = randomUUID();
      const contentSha256 = sha256Hex(canonicalizeJson(definition));
      await client.query(
        `INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,schema_pins_json,published_by) VALUES ($1,$2,$3,1,$4,$5,'{}',$6)`,
        [versionId, caller.orgId, flowId, JSON.stringify(definition), contentSha256, caller.actorId],
      );
      await recordAuditEvent(client, {
        orgId: caller.orgId,
        actorId: caller.actorId,
        actorRole: caller.actorRole,
        action: 'flow.recipe_installed',
        resourceType: 'flow',
        resourceId: slug,
        summary: `Installed Shopify recipe ${slug}`,
        metadata: {
          flow_id: flowId,
          flow_version_id: versionId,
          recipe_slug: slug,
          content_sha256: contentSha256,
          via: caller.kind === 'bridge' ? 'shopify_bridge' : 'bearer',
          ...(caller.kind === 'bridge' ? { shop_domain: caller.shopDomain } : {}),
          ...(typeof idempotencyKey === 'string' ? { idempotency_key: idempotencyKey } : {}),
        },
      });
      return { status: 'installed', versionId };
    }).catch(async (error: unknown): Promise<RecipeInstallOutcome> => {
      if (!object(error) || error.code !== '23505') throw error;
      const raced = await withOrgTx(deps.pool, caller.orgId, readInstalled, { readOnly: true });
      if (!raced) throw error;
      return { status: 'already_installed', versionId: raced.version_id };
    });
    return c.json(
      {
        ok: true,
        status: outcome.status,
        recipeSlug: slug,
        flowSlug: slug,
        ...(outcome.versionId !== null ? { versionId: outcome.versionId } : {}),
        studioPath: `/flows/${slug}`,
      },
      outcome.status === 'installed' ? 201 : 200,
      { 'Cache-Control': 'private, no-store' },
    );
  });
  app.post('/v1/blobs', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    if (!blobStore) return c.json({ ok: false, error: 'blob_storage_not_configured' }, 503);
    const text = await c.req.text();
    let body: unknown;
    try {
      body = text.trim() ? JSON.parse(text) : null;
    } catch {
      return invalid('Invalid JSON');
    }
    if (!object(body) || typeof body.contentBase64 !== 'string') {
      return invalid('contentBase64 string is required');
    }
    const decoded = decodeStrictBase64Blob(body.contentBase64, MAX_BLOB_BYTES);
    if (!decoded) {
      return invalid(`Blob must be valid non-empty base64 up to ${MAX_BLOB_BYTES} bytes`);
    }
    try {
      const ref = await blobStore.put(identity.orgId, decoded);
      const envelope: BlobRefEnvelope = { $blobRef: ref };
      return c.json({ ok: true, blobRef: envelope, sha256: ref.sha256, bytes: ref.bytes, storageKey: ref.storageKey }, 201);
    } catch {
      return c.json({ ok: false, error: 'blob_storage_unavailable' }, 503);
    }
  });
  app.get('/v1/blobs/:digest', async (c) => {
    const identity = c.get('identity');
    if (!blobStore) return c.json({ ok: false, error: 'blob_storage_not_configured' }, 503);
    const digest = c.req.param('digest');
    if (!isValidBlobDigest(digest)) return invalid('Invalid blob digest');
    const bytes = await blobStore.get(identity.orgId, digest);
    if (!bytes) return c.json({ ok: false, error: 'not_found' }, 404);
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${digest}.blob"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      },
    });
  });
  app.get('/v1/connect/tools', async (c) => {
    const identity = c.get('identity');
    const limited = rateLimit('connect_discovery_ui', identity.orgId);
    if (limited) return limited;
    const profileParam = c.req.query('profile')?.trim();
    const aliasParam = c.req.query('connectProfileSlug')?.trim();
    if (profileParam && aliasParam && profileParam !== aliasParam) {
      return invalid('Conflicting profile and connectProfileSlug query parameters');
    }
    const profile = profileParam || aliasParam;
    if (!profile || !/^[a-z][a-z0-9_-]{1,62}$/.test(profile)) {
      return invalid('Valid profile query parameter is required');
    }
    const refreshRaw = c.req.query('refresh');
    const forceRefresh = refreshRaw === '1' || refreshRaw === 'true';
    if (forceRefresh && !canAuthor(identity)) {
      return c.json({ ok: false, error: 'forbidden' }, 403);
    }
    if (!deps.workflowStarter.listConnectTools) {
      return c.json({
        ok: true,
        profile,
        liveAvailable: false,
        reason: 'bridge_discovery_unavailable',
        tools: [],
        skippedCount: 0,
        truncated: false,
      });
    }
    const key = `${identity.orgId}\0${profile}`;
    const formatSnapshot = (snap: LiveDiscoverySnapshot) =>
      snap.liveAvailable
        ? c.json({
            ok: true,
            profile,
            liveAvailable: true,
            tools: snap.tools,
            skippedCount: snap.skippedCount,
            truncated: snap.truncated,
            ...(snap.demoMode !== undefined ? { demoMode: snap.demoMode } : {}),
            ...(snap.runtimeMode !== undefined ? { runtimeMode: snap.runtimeMode } : {}),
          })
        : c.json({
            ok: true,
            profile,
            liveAvailable: false,
            tools: [],
            skippedCount: 0,
            truncated: false,
            ...(snap.reason ? { reason: snap.reason } : {}),
            ...(snap.demoMode !== undefined ? { demoMode: snap.demoMode } : {}),
            ...(snap.runtimeMode !== undefined ? { runtimeMode: snap.runtimeMode } : {}),
          });
    if (!forceRefresh) {
      const cached = liveToolSchemaCache.get(key);
      if (cached && cached.expiresAtMs > currentTimeMs()) {
        return formatSnapshot(cached.snapshot);
      }
      if (cached) liveToolSchemaCache.delete(key);
      try {
        const res = await startOrdinaryDiscoveryFlight(identity.orgId, profile);
        return formatSnapshot(res.snapshot);
      } catch (error) {
        if (error instanceof DiscoveryBusyError) {
          return c.json({ ok: false, error: 'connect_discovery_busy' }, 503);
        }
        if (error instanceof WorkflowBridgeError && error.status === 504) {
          return c.json({ ok: false, error: 'connect_timeout' }, 504);
        }
        return c.json({ ok: false, error: 'connect_discovery_unavailable' }, 502);
      }
    }
    let refreshFlight = inFlightRefreshDiscoveries.get(key);
    if (!refreshFlight) {
      refreshFlight = runLiveDiscoveryFlight(identity.orgId, profile);
      inFlightRefreshDiscoveries.set(key, refreshFlight);
      void refreshFlight.finally(() => {
        if (inFlightRefreshDiscoveries.get(key) === refreshFlight) {
          inFlightRefreshDiscoveries.delete(key);
        }
      }).catch(() => {});
    }
    try {
      const res = await refreshFlight;
      return formatSnapshot(res.snapshot);
    } catch (error) {
      if (error instanceof DiscoveryBusyError) {
        return c.json({ ok: false, error: 'connect_discovery_busy' }, 503);
      }
      if (error instanceof WorkflowBridgeError && error.status === 504) {
        return c.json({ ok: false, error: 'connect_timeout' }, 504);
      }
      return c.json({ ok: false, error: 'connect_discovery_unavailable' }, 502);
    }
  });
  app.get('/v1/connectors', (c) => {
    const categoryRaw = c.req.query('category');
    if (categoryRaw !== undefined && !CONNECTOR_CATEGORIES.has(categoryRaw)) {
      return invalid('Invalid connector category');
    }
    const q = c.req.query('q');
    if (q !== undefined && q.length > 128) return invalid('Invalid connector search query');
    const connectors = listTop25Connectors({
      ...(categoryRaw ? { category: categoryRaw as ConnectorCategory } : {}),
      ...(q ? { query: q } : {}),
    });
    const connectorSlugs = new Set(connectors.map(entry => entry.slug));
    const tools = CACHED_TOP25_TOOLS.filter(t => connectorSlugs.has(t.connectorSlug));
    const templates = TOP25_STARTER_TEMPLATES.filter(tpl =>
      (!categoryRaw || tpl.category === categoryRaw) &&
      (!q || tpl.slug.includes(q.toLowerCase()) || tpl.title.toLowerCase().includes(q.toLowerCase())),
    );
    return c.json({ ok: true, count: connectors.length, connectors, tools, templates });
  });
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
    const explicitCopilotProfile =
      typeof body.connectProfileSlug === 'string' ? body.connectProfileSlug.trim() : null;
    if (body.connectProfileSlug !== undefined && (explicitCopilotProfile === null || !COPILOT_PROFILE_RE.test(explicitCopilotProfile))) {
      return c.json({ ok: false, code: 'invalid_request', error: 'Invalid connectProfileSlug' }, 400);
    }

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

    const derivedCopilotProfile =
      !explicitCopilotProfile && currentFlow ? extractConnectProfileSlug(currentFlow) : null;
    const effectiveCopilotProfile = explicitCopilotProfile ?? derivedCopilotProfile;
    let copilotValidator: FlowValidatorPort = validator;
    let copilotConnectToolsInput: readonly PinnedConnectToolDescriptor[] | undefined =
      Array.isArray(body.connectTools) ? (body.connectTools as PinnedConnectToolDescriptor[]) : undefined;
    let allowLiveOverrides = false;
    if (effectiveCopilotProfile && deps.workflowStarter.listConnectTools) {
      const liveLookup = await getLiveToolSchemas(identity.orgId, effectiveCopilotProfile);
      const discoveryUnavailable = !liveLookup.ok || !liveLookup.snapshot.liveAvailable;
      if (discoveryUnavailable) {
        if (explicitCopilotProfile) {
          if (!liveLookup.ok) return liveLookup.errorResponse;
          return c.json({ ok: false, error: 'connect_discovery_unavailable', profile: effectiveCopilotProfile }, 503);
        }
      } else {
        if (Array.isArray(body.connectTools)) {
          for (const rawTool of body.connectTools) {
            if (!isValidCopilotConnectTool(rawTool)) {
              return c.json({ ok: false, code: 'invalid_request', error: 'Invalid Connect tool descriptor' }, 400);
            }
            const liveDesc = liveLookup.snapshot.schemas.get(rawTool.name);
            const computedHash = computeToolDigest(rawTool);
            const providedHash =
              typeof rawTool.schemaHash === 'string' && /^sha256:[0-9a-f]{64}$/.test(rawTool.schemaHash)
                ? rawTool.schemaHash
                : undefined;
            if (!liveDesc || liveDesc.schemaHash !== computedHash || (providedHash !== undefined && providedHash !== computedHash)) {
              return c.json({ ok: false, code: 'invalid_request', error: `Connect tool "${rawTool.name}" does not match live discovery` }, 400);
            }
          }
        }
        const serverLiveTools: PinnedConnectToolDescriptor[] = [];
        for (const liveTool of liveLookup.snapshot.tools) {
          if (serverLiveTools.length >= 100) break;
          if (!object(liveTool) || typeof liveTool.name !== 'string') continue;
          const candidate: PinnedConnectToolDescriptor = {
            name: liveTool.name,
            ...(typeof liveTool.description === 'string' ? { description: liveTool.description } : {}),
            inputSchema: liveTool.inputSchema as JsonSchema,
            ...(liveTool.outputSchema !== undefined ? { outputSchema: liveTool.outputSchema as JsonSchema } : {}),
            ...(liveTool.annotations ? { annotations: liveTool.annotations } : {}),
          };
          if (isValidCopilotConnectTool(candidate)) serverLiveTools.push(candidate);
        }
        copilotConnectToolsInput = serverLiveTools;
        allowLiveOverrides = true;
        const toolSchemasByProfile = new Map<string, Map<string, ToolSchemaPinDescriptor>>([
          [effectiveCopilotProfile, liveLookup.snapshot.schemas],
        ]);
        const incompleteDiscoveryProfiles = new Set<string>();
        if (liveLookup.snapshot.truncated || liveLookup.snapshot.skippedCount > 0) {
          incompleteDiscoveryProfiles.add(effectiveCopilotProfile);
        }
        const liveValidator = new PureTsFlowValidator({
          strict: true,
          toolSchemas: DEFAULT_KNOWN_TOOL_SCHEMAS,
          toolSchemasByProfile,
          incompleteDiscoveryProfiles,
          requireLiveReadOnlyVerification: true,
        });
        copilotValidator = deps.validator ? composeValidators(deps.validator, liveValidator) : liveValidator;
      }
    } else if (Array.isArray(body.connectTools) && body.connectTools.length > 0 && !deps.workflowStarter.listConnectTools) {
      const overlaid = overlayLiveToolSchemas(body.connectTools as DiscoveredConnectTool[]);
      const mergedSchemas = new Map<string, ToolSchemaPinDescriptor>(DEFAULT_KNOWN_TOOL_SCHEMAS);
      for (const [name, desc] of overlaid.schemas) mergedSchemas.set(name, desc);
      const overlayValidator = new PureTsFlowValidator({
        strict: true,
        toolSchemas: mergedSchemas,
      });
      copilotValidator = deps.validator ? composeValidators(deps.validator, overlayValidator) : overlayValidator;
    }

    const result = await generateSchemaLockedFlowDraft(
      {
        prompt: body.prompt,
        ...(currentFlow ? { currentFlow } : {}),
        ...(copilotConnectToolsInput ? { connectTools: copilotConnectToolsInput } : {}),
        ...(typeof body.slug === 'string' ? { slug: body.slug } : {}),
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(explicitCopilotProfile ? { connectProfileSlug: explicitCopilotProfile } : {}),
      },
      {
        manifests: extensionRegistry.listManifests(),
        validator: copilotValidator,
        allowLiveOverrides,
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
  interface RunStepProvenanceContext {
    readonly graphFacts: DefinitionGraphFacts;
    readonly simulatedStepIds: ReadonlySet<string>;
    readonly liveStepIds: ReadonlySet<string>;
    readonly stepChildProvenance: ReadonlyMap<string, StepChildProvenance>;
    readonly anySimMatchedByRowId: boolean;
    readonly anyLiveMatchedByRowId: boolean;
    readonly anyChildProvMatchedByRowId: boolean;
  }

  // Canonical step provenance column projection shared identically across REST `/v1/runs/:id/steps`,
  // SSE snapshots, SSE incremental updates, and MCP `getRun` summaries (V21-P1-05 + V21-P2-02).
  const RUN_STEP_PROVENANCE_COLUMNS_SQL = `id, org_id, run_record_id, node_id, attempt, status, input_sha256, output_sha256, output_blob_ref,
                  (output_json IS NOT NULL) AS has_output,
                  (output_json IS NOT NULL AND jsonb_typeof(output_json) <> 'null') AS has_output_json,
                  ${simulatedStepOutputSql('output_json')} AS output_simulated,
                  ${liveStepOutputSql('output_json')} AS output_live,
                  ledger_action_id, ledger_receipt_id, duration_ms, error_summary, started_at, finished_at`;

  const buildBudgetedRunStepsSql = (whereClause: string): string =>
    `WITH base AS (
       SELECT ${RUN_STEP_PROVENANCE_COLUMNS_SQL},
              output_json,
              CASE WHEN output_json IS NULL THEN NULL ELSE octet_length(output_json::text) END AS output_bytes
       FROM fl_run_steps WHERE ${whereClause}
     ),
     sized AS (
       SELECT id, org_id, run_record_id, node_id, attempt, status, input_sha256, output_sha256, output_blob_ref,
              has_output, has_output_json, output_simulated, output_live,
              ledger_action_id, ledger_receipt_id, duration_ms, error_summary, started_at, finished_at,
              output_bytes,
              CASE WHEN output_bytes IS NULL OR output_bytes > $2 THEN NULL ELSE output_json END AS raw_output_json
       FROM base
     ),
     budgeted AS (
       SELECT *,
              SUM(CASE WHEN raw_output_json IS NULL THEN 0 ELSE COALESCE(output_bytes, 0) END)
                OVER (ORDER BY started_at, node_id, attempt ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_bytes
       FROM sized
     )
     SELECT id, org_id, run_record_id, node_id, attempt, status, input_sha256, output_sha256, output_blob_ref,
            has_output, has_output_json, output_bytes, output_simulated, output_live,
            CASE WHEN output_bytes IS NOT NULL AND (output_bytes > $2 OR cum_bytes > $3) THEN TRUE ELSE FALSE END AS sql_truncated,
            CASE WHEN raw_output_json IS NOT NULL AND cum_bytes <= $3 THEN raw_output_json ELSE NULL END AS output_json,
            ledger_action_id, ledger_receipt_id, duration_ms, error_summary, started_at, finished_at
     FROM budgeted ORDER BY started_at,node_id,attempt`;

  const loadDefinitionGraphFactsInTx = async (
    client: PoolClient,
    flowVersionId: unknown,
  ): Promise<DefinitionGraphFacts> => {
    let definitionJson: unknown = null;
    if (typeof flowVersionId === 'string' && flowVersionId.length > 0) {
      const verRes = await client.query<{ definition_json: unknown }>(
        'SELECT definition_json FROM fl_flow_versions WHERE id=$1',
        [flowVersionId],
      );
      definitionJson = verRes.rows[0]?.definition_json ?? null;
    }
    return collectDefinitionGraphFacts(definitionJson);
  };

  const loadRunStepProvenanceContextInTx = async (
    client: PoolClient,
    orgId: string,
    runRecordId: string,
    flowVersionId: unknown,
    allStepRowIds: readonly string[],
    cachedGraphFacts?: DefinitionGraphFacts | null,
  ): Promise<RunStepProvenanceContext> => {
    const { simulatedStepIds, liveStepIds, stepChildProvenance } = await loadRunProvenanceKvInTx(
      client,
      orgId,
      runRecordId,
    );
    const graphFacts = cachedGraphFacts ?? await loadDefinitionGraphFactsInTx(client, flowVersionId);
    let anySimMatchedByRowId = false;
    let anyLiveMatchedByRowId = false;
    let anyChildProvMatchedByRowId = false;
    for (const stepId of allStepRowIds) {
      if (!stepId) continue;
      if (!anySimMatchedByRowId && simulatedStepIds.has(stepId)) anySimMatchedByRowId = true;
      if (!anyLiveMatchedByRowId && liveStepIds.has(stepId)) anyLiveMatchedByRowId = true;
      if (!anyChildProvMatchedByRowId && stepChildProvenance.has(stepId)) anyChildProvMatchedByRowId = true;
      if (anySimMatchedByRowId && anyLiveMatchedByRowId && anyChildProvMatchedByRowId) break;
    }
    return {
      graphFacts,
      simulatedStepIds,
      liveStepIds,
      stepChildProvenance,
      anySimMatchedByRowId,
      anyLiveMatchedByRowId,
      anyChildProvMatchedByRowId,
    };
  };

  const resolveStepProvenanceOverrides = (
    row: ObjectValue,
    ctx: RunStepProvenanceContext,
  ) => {
    const stepId = typeof row.id === 'string' ? row.id : '';
    const nodeId = typeof row.node_id === 'string' ? row.node_id : '';
    const defNode = nodeId ? ctx.graphFacts.nodesById.get(nodeId) : undefined;
    const { isInternalOnly, isExternalCapableComposite } = resolveDefinitionStepScope(
      nodeId,
      ctx.graphFacts,
    );
    const isSimOverride =
      (stepId.length > 0 && ctx.simulatedStepIds.has(stepId)) ||
      (!ctx.anySimMatchedByRowId && nodeId.length > 0 && ctx.simulatedStepIds.has(nodeId));
    const isLiveOverride =
      (stepId.length > 0 && ctx.liveStepIds.has(stepId)) ||
      (!ctx.anyLiveMatchedByRowId && nodeId.length > 0 && ctx.liveStepIds.has(nodeId));
    // Authoritative child provenance comes strictly from the persisted worker KV sidecar `_step_child_provenance`.
    const childProvenance =
      (stepId.length > 0 ? ctx.stepChildProvenance.get(stepId) : undefined) ??
      (!ctx.anyChildProvMatchedByRowId && nodeId.length > 0 ? ctx.stepChildProvenance.get(nodeId) : undefined) ??
      null;
    return { defNode, isInternalOnly, isExternalCapableComposite, isSimOverride, isLiveOverride, childProvenance };
  };

  const normalizeStepRowWithProvenanceContext = (
    row: ObjectValue,
    ctx: RunStepProvenanceContext,
    extra?: { readonly outputCleared?: boolean },
  ): ObjectValue => {
    const { defNode, isInternalOnly, isExternalCapableComposite, isSimOverride, isLiveOverride, childProvenance } =
      resolveStepProvenanceOverrides(row, ctx);
    // Compute canonical step provenance BEFORE detail-response budget truncation strips oversized output_json.
    const clean = normalizeStepRow(row, isSimOverride, {
      isInternalOnly,
      isExternalCapableComposite,
      childProvenance,
      isAttestedLive: isLiveOverride,
      ...(typeof row.has_output_json === 'boolean' ? { hasNonNullOutputJson: row.has_output_json } : {}),
      ...(typeof row.output_live === 'boolean' ? { hasLiveMarker: row.output_live } : {}),
      ...(extra?.outputCleared === true ? { outputCleared: true } : {}),
    });
    return {
      ...clean,
      ...(defNode?.type && clean.type === undefined ? { type: defNode.type } : {}),
      ...(defNode?.tool && clean.tool_name === undefined ? { tool_name: defNode.tool } : {}),
    };
  };

  const runHasSimulatedEvidenceFromRows = (
    rows: readonly ObjectValue[],
    provCtx: RunStepProvenanceContext,
  ): boolean => {
    const normalizedSteps = rows.map(row => normalizeStepRowWithProvenanceContext(row, provCtx));
    return computeRunHasSimulatedSteps({
      steps: normalizedSteps,
      simulatedStepIds: provCtx.simulatedStepIds,
      childProvenanceByStepId: provCtx.stepChildProvenance,
    });
  };

  const runHasSimulatedEvidenceInTx = async (
    client: PoolClient,
    orgId: string,
    runRecordId: string,
    flowVersionId: unknown,
  ): Promise<boolean> => {
    const metaRes = await client.query<ObjectValue>(
      `SELECT ${RUN_STEP_PROVENANCE_COLUMNS_SQL}
       FROM fl_run_steps WHERE run_record_id=$1 ORDER BY started_at,node_id,attempt`,
      [runRecordId],
    );
    const stepRowIds = metaRes.rows
      .map(row => (typeof row.id === 'string' ? row.id : ''))
      .filter(Boolean);
    const provCtx = await loadRunStepProvenanceContextInTx(client, orgId, runRecordId, flowVersionId, stepRowIds);
    return runHasSimulatedEvidenceFromRows(metaRes.rows, provCtx);
  };

  const loadBudgetedRunStepsWithProvenance = async (
    orgId: string,
    runIdOrRecordId: string,
    abortSignal?: AbortSignal,
    deadlineMs?: number,
  ): Promise<{ readonly steps: ObjectValue[]; readonly hasSimulatedSteps: boolean } | null> => {
    const expired = () => Boolean(abortSignal?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs));
    if (expired()) return null;
    const result = await withOrgTx(deps.pool, orgId, async (client) => {
      if (expired()) return null;
      const run = await lookupRunSummary(client, runIdOrRecordId, abortSignal, deadlineMs);
      if (!run.rows[0] || expired()) return null;
      const stepsRes = await client.query<ObjectValue>(
        buildBudgetedRunStepsSql('run_record_id=$1'),
        [run.rows[0].id, SSE_MAX_STEP_OUTPUT_BYTES, SSE_MAX_SNAPSHOT_OUTPUT_BYTES],
      );
      const stepRowIds = stepsRes.rows
        .map(row => (typeof row.id === 'string' ? row.id : ''))
        .filter(Boolean);
      const provCtx = await loadRunStepProvenanceContextInTx(
        client,
        orgId,
        String(run.rows[0].id),
        run.rows[0].flow_version_id,
        stepRowIds,
      );
      return { rows: stepsRes.rows, provCtx };
    });
    if (!result || expired()) return null;
    const stepsEncoder = new TextEncoder();
    let budget = SSE_MAX_SNAPSHOT_OUTPUT_BYTES;
    const steps: ObjectValue[] = [];
    for (const row of result.rows) {
      const sqlTruncated = row.sql_truncated === true;
      const enriched = normalizeStepRowWithProvenanceContext(row, result.provCtx);
      const rawBytes = typeof enriched.output_bytes === 'number'
        ? enriched.output_bytes
        : typeof enriched.output_bytes === 'string' && /^\d+$/.test(enriched.output_bytes)
          ? Number(enriched.output_bytes)
          : enriched.output_json !== undefined && enriched.output_json !== null
            ? stepsEncoder.encode(JSON.stringify(enriched.output_json)).byteLength
            : null;
      const { output_bytes: _ignoredBytes, sql_truncated: _ignoredSql, ...stripped } = enriched;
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
    const hasSimulatedSteps = computeRunHasSimulatedSteps({
      steps,
      simulatedStepIds: result.provCtx.simulatedStepIds,
      childProvenanceByStepId: result.provCtx.stepChildProvenance,
    });
    return { steps, hasSimulatedSteps };
  };

  const loadBudgetedRunSteps = async (
    orgId: string,
    runIdOrRecordId: string,
    abortSignal?: AbortSignal,
    deadlineMs?: number,
  ): Promise<ObjectValue[] | null> => {
    const loaded = await loadBudgetedRunStepsWithProvenance(orgId, runIdOrRecordId, abortSignal, deadlineMs);
    return loaded?.steps ?? null;
  };

  const raceDeadlineOrAbort = async <T>(
    promise: Promise<T>,
    deadline: number,
    abortSignal?: AbortSignal,
  ): Promise<{ readonly kind: 'value'; readonly value: T } | { readonly kind: 'timeout' } | { readonly kind: 'aborted' }> => {
    if (abortSignal?.aborted) {
      void promise.catch(() => {});
      return { kind: 'aborted' };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      void promise.catch(() => {});
      return { kind: 'timeout' };
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        abortSignal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        void promise.catch(() => {});
        resolve({ kind: 'aborted' });
      };
      abortSignal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        void promise.catch(() => {});
        resolve({ kind: 'timeout' });
      }, remaining);
      promise.then(
        value => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ kind: 'value', value });
        },
        err => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
    });
  };

  const waitForRunCompletion = async (
    orgId: string,
    runIdOrRecordId: string,
    requestedTimeoutMs?: number,
    abortSignal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    const timeoutMs = Math.trunc(clampFinite(requestedTimeoutMs, 5_000, 100, 15_000));
    const deadline = Date.now() + timeoutMs;
    if (abortSignal?.aborted) {
      throw new McpControlPlaneError('tool_error', 'request_aborted');
    }
    const orgWaits = activeMcpWaitsByOrg.get(orgId) ?? 0;
    if (orgWaits >= MAX_MCP_WAITS_PER_ORG || totalActiveMcpWaits >= MAX_TOTAL_MCP_WAITS) {
      throw new McpControlPlaneError('tool_error', 'too_many_concurrent_waits');
    }
    activeMcpWaitsByOrg.set(orgId, orgWaits + 1);
    totalActiveMcpWaits += 1;
    let released = false;
    const releaseWaitSlot = () => {
      if (released) return;
      released = true;
      totalActiveMcpWaits = Math.max(0, totalActiveMcpWaits - 1);
      const current = activeMcpWaitsByOrg.get(orgId) ?? 0;
      if (current <= 1) activeMcpWaitsByOrg.delete(orgId);
      else activeMcpWaitsByOrg.set(orgId, current - 1);
    };
    let unsubscribe: (() => void) | null = null;
    let wakeResolve: (() => void) | null = null;
    let pendingWake = false;
    const waitCtrl = new AbortController();
    const triggerWake = () => {
      pendingWake = true;
      if (wakeResolve) {
        const fn = wakeResolve;
        wakeResolve = null;
        fn();
      }
    };
    const onAbort = () => {
      waitCtrl.abort();
      triggerWake();
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    const deadlineTimer = setTimeout(() => {
      waitCtrl.abort();
      triggerWake();
    }, timeoutMs);
    try {
      const initialRace = await raceDeadlineOrAbort(
        withOrgTx(deps.pool, orgId, client => lookupRunWithValidation(client, runIdOrRecordId, waitCtrl.signal, deadline)),
        deadline,
        abortSignal,
      );
      if (initialRace.kind === 'aborted') {
        throw new McpControlPlaneError('tool_error', 'request_aborted');
      }
      if (initialRace.kind === 'timeout') {
        return {
          ok: true,
          completed: false,
          pendingApproval: false,
          timedOut: true,
          runId: runIdOrRecordId,
          steps: [],
          pollTool: 'archway_flows_get_run',
        };
      }
      const rawInitial = initialRace.value.rows[0] as ObjectValue | undefined;
      if (!rawInitial) {
        if (abortSignal?.aborted) throw new McpControlPlaneError('tool_error', 'request_aborted');
        if (waitCtrl.signal.aborted || Date.now() >= deadline) {
          return {
            ok: true,
            completed: false,
            pendingApproval: false,
            timedOut: true,
            runId: runIdOrRecordId,
            steps: [],
            pollTool: 'archway_flows_get_run',
          };
        }
        throw new McpControlPlaneError('tool_error', 'not_found');
      }
      let latest = applySyncValidationMask(rawInitial, deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
      const runRecordId = String(latest.id);
      const isSettled = (row: ObjectValue): boolean => {
        const status = typeof row.status === 'string' ? row.status : '';
        return TERMINAL_RUN_STATUSES.has(status) || status === 'waiting_approval';
      };
      if (!isSettled(latest) && Date.now() < deadline && !abortSignal?.aborted) {
        unsubscribe = subscribeRunUpdate(orgId, runRecordId, triggerWake);
        while (!abortSignal?.aborted && !waitCtrl.signal.aborted && Date.now() < deadline) {
          const checkRace = await raceDeadlineOrAbort(
            withOrgTx(deps.pool, orgId, client => lookupRunWithValidation(client, runRecordId, waitCtrl.signal, deadline)),
            deadline,
            abortSignal,
          );
          if (checkRace.kind === 'aborted') {
            throw new McpControlPlaneError('tool_error', 'request_aborted');
          }
          if (checkRace.kind === 'timeout') break;
          if (checkRace.value.rows[0]) {
            latest = applySyncValidationMask(
              checkRace.value.rows[0] as ObjectValue,
              deps.nowSec?.() ?? Math.floor(Date.now() / 1000),
            );
          }
          if (!latest || isSettled(latest)) break;
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          if (pendingWake) {
            pendingWake = false;
            continue;
          }
          await new Promise<void>(resolve => {
            let timer: ReturnType<typeof setTimeout> | null = null;
            const done = () => {
              if (timer !== null) {
                clearTimeout(timer);
                timer = null;
              }
              if (wakeResolve === done) wakeResolve = null;
              resolve();
            };
            wakeResolve = done;
            if (abortSignal?.aborted || waitCtrl.signal.aborted) {
              done();
              return;
            }
            timer = setTimeout(done, Math.min(250, remaining));
          });
          pendingWake = false;
        }
      }
      if (abortSignal?.aborted) {
        throw new McpControlPlaneError('tool_error', 'request_aborted');
      }
      const status = typeof latest.status === 'string' ? latest.status : 'running';
      const completed = TERMINAL_RUN_STATUSES.has(status);
      const pendingApproval = status === 'waiting_approval';
      const timedOut = !completed && !pendingApproval;
      let steps: ObjectValue[] = [];
      if (!waitCtrl.signal.aborted && Date.now() < deadline) {
        const stepsRace = await raceDeadlineOrAbort(
          loadBudgetedRunSteps(orgId, runRecordId, waitCtrl.signal, deadline),
          deadline,
          abortSignal,
        );
        if (stepsRace.kind === 'aborted' || abortSignal?.aborted) {
          throw new McpControlPlaneError('tool_error', 'request_aborted');
        }
        if (stepsRace.kind === 'value') {
          steps = stepsRace.value ?? [];
        }
      }
      return {
        ok: true,
        completed,
        pendingApproval,
        timedOut,
        run: sanitizeSseRun(latest),
        steps,
        ...(timedOut || pendingApproval ? { pollTool: 'archway_flows_get_run' } : {}),
      };
    } finally {
      clearTimeout(deadlineTimer);
      waitCtrl.abort();
      abortSignal?.removeEventListener('abort', onAbort);
      if (unsubscribe) unsubscribe();
      releaseWaitSlot();
    }
  };

  const raceSyncWithApprovalWatch = async (
    orgId: string,
    runRecordId: string,
    startSync: () => Promise<SyncWebhookResult>,
  ): Promise<
    | { readonly kind: 'sync'; readonly result: SyncWebhookResult }
    | { readonly kind: 'waiting_approval'; readonly row: ObjectValue }
    | { readonly kind: 'error'; readonly error: unknown }
  > => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    let checking = false;
    let recheck = false;
    return new Promise(resolve => {
      const finish = (
        outcome:
          | { readonly kind: 'sync'; readonly result: SyncWebhookResult }
          | { readonly kind: 'waiting_approval'; readonly row: ObjectValue }
          | { readonly kind: 'error'; readonly error: unknown },
      ) => {
        if (settled) return;
        settled = true;
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        resolve(outcome);
      };
      const inspectApproval = () => {
        if (settled) return;
        if (checking) {
          recheck = true;
          return;
        }
        checking = true;
        void withOrgTx(deps.pool, orgId, client => lookupRun(client, runRecordId))
          .then(res => {
            const row = res.rows[0] as ObjectValue | undefined;
            if (!settled && row && row.status === 'waiting_approval') {
              finish({ kind: 'waiting_approval', row });
            }
          })
          .catch(() => {})
          .finally(() => {
            checking = false;
            if (recheck && !settled) {
              recheck = false;
              inspectApproval();
            }
          });
      };
      unsubscribe = subscribeRunUpdate(orgId, runRecordId, inspectApproval);
      void startSync().then(
        result => finish({ kind: 'sync', result }),
        error => finish({ kind: 'error', error }),
      );
    });
  };

  const queryRunsWithValidation = async (
    orgId: string,
    filter: { flowSlug?: string | null; status?: string | null; statuses?: readonly string[] | null; sinceSec?: number | null; orderBy?: 'started_at' | 'finished_at'; limit: number },
    includeCount: boolean,
  ): Promise<{ rows: ObjectValue[]; totalCount: number }> => {
    const nowSec = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    const selectClause = includeCount ? 'SELECT *, COUNT(*) OVER ()::integer AS total_count FROM masked' : 'SELECT * FROM masked';
    const orderClause = filter.orderBy === 'finished_at' ? 'ORDER BY COALESCE(finished_at, started_at) DESC, id DESC' : 'ORDER BY started_at DESC, id DESC';
    const statuses = filter.statuses?.length ? [...filter.statuses] : filter.status ? [filter.status] : null;
    const result = await withOrgTx(deps.pool, orgId, client =>
      client.query<ObjectValue>(
        `WITH masked AS (
           SELECT r.*, f.slug AS flow_slug, k.value_json AS sync_validation_marker,
                  CASE
                    WHEN r.status = 'succeeded' AND k.value_json IS NOT NULL THEN
                      CASE
                        WHEN k.value_json->>'rejected' = 'true' THEN 'failed'
                        WHEN COALESCE((k.value_json->>'lease_until')::double precision, 0) > $4::double precision THEN 'running'
                        ELSE 'failed'
                      END
                    ELSE r.status
                  END AS effective_status
           FROM fl_runs r
           JOIN fl_flows f ON f.org_id = r.org_id AND f.id = r.flow_id
           LEFT JOIN fl_state_kv k ON k.org_id = r.org_id AND k.namespace = $3 AND k.key = r.id
           WHERE ($1::text IS NULL OR f.slug = $1)
             AND ($7::double precision IS NULL OR COALESCE(r.finished_at, r.started_at) >= to_timestamp($7::double precision))
         )
         ${selectClause}
         WHERE ($2::text[] IS NULL OR CASE
             WHEN effective_status <> ALL($6::text[]) AND EXISTS (${waitingStepsSql('masked.org_id', 'masked.id')}) THEN 'waiting_approval'
             ELSE effective_status
           END = ANY($2::text[]))
         ${orderClause}
         LIMIT $5`,
        [filter.flowSlug ?? null, statuses, SYNC_OUTPUT_VALIDATION_NAMESPACE, nowSec, filter.limit, [...TERMINAL_RUN_STATUSES], filter.sinceSec ?? null],
      ),
    );
    const firstTotal = includeCount ? result.rows[0]?.total_count : undefined;
    const totalCount =
      typeof firstTotal === 'number'
        ? firstTotal
        : typeof firstTotal === 'string' && /^\d+$/.test(firstTotal)
          ? Number(firstTotal)
          : result.rows.length;
    const rows = result.rows.map(row => {
      const masked = applySyncValidationMask(row, nowSec);
      const { sync_validation_marker: _m, effective_status: _e, total_count: _t, ...clean } = masked;
      return clean;
    });
    return { rows, totalCount };
  };

  const listRunsWithValidationAndCount = (
    orgId: string,
    filter: { flowSlug?: string | null; status?: string | null; statuses?: readonly string[] | null; sinceSec?: number | null; orderBy?: 'started_at' | 'finished_at'; limit: number },
  ): Promise<{ rows: ObjectValue[]; totalCount: number }> => queryRunsWithValidation(orgId, filter, true);

  const listRunsWithValidation = async (
    orgId: string,
    filter: { flowSlug?: string | null; status?: string | null; statuses?: readonly string[] | null; limit: number },
  ): Promise<ObjectValue[]> => (await queryRunsWithValidation(orgId, filter, false)).rows;

  const queryRunReconciliationFactsInTx = (client: PoolClient, runIds: readonly string[]) =>
    client.query<ObjectValue>(
      `SELECT r.id, f.title AS flow_title, ${triggerColumns('v.definition_json')},
              to_char(r.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS run_started_at,
              to_char(r.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS run_finished_at,
              v.definition_json AS flow_definition_json,
              EXISTS (${waitingStepsSql('r.org_id', 'r.id')}) AS waiting_step,
              (SELECT s.ledger_action_id FROM fl_run_steps s
               WHERE s.org_id = r.org_id AND s.run_record_id = r.id AND s.status = 'waiting_approval' AND s.ledger_action_id IS NOT NULL
               ORDER BY s.started_at DESC NULLS LAST, s.attempt DESC, s.node_id LIMIT 1) AS pending_action_id,
              (SELECT sk.value_json->'step_ids'
               FROM fl_state_kv sk
               WHERE sk.org_id = r.org_id AND sk.namespace = $2 AND sk.key = r.id
                 AND jsonb_typeof(sk.value_json->'step_ids') = 'object'
               LIMIT 1) AS simulated_step_ids,
              (SELECT lk.value_json->'step_ids'
               FROM fl_state_kv lk
               WHERE lk.org_id = r.org_id AND lk.namespace = $5 AND lk.key = r.id
                 AND jsonb_typeof(lk.value_json->'step_ids') = 'object'
               LIMIT 1) AS live_step_ids,
              (SELECT cp.value_json->'steps'
               FROM fl_state_kv cp
               WHERE cp.org_id = r.org_id AND cp.namespace = $4 AND cp.key = r.id
                 AND jsonb_typeof(cp.value_json->'steps') = 'object'
               LIMIT 1) AS step_child_provenance,
              (SELECT rk.value_json
               FROM fl_state_kv rk
               WHERE rk.org_id = r.org_id AND rk.namespace = $3 AND rk.key = r.id
               LIMIT 1) AS reconciliation_resolution_json,
              COALESCE((
                SELECT jsonb_agg(
                  jsonb_build_object(
                    'id', s.id,
                    'node_id', s.node_id,
                    'attempt', s.attempt,
                    'status', s.status,
                    'started_at', to_char(s.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                    'finished_at', to_char(s.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                    'error_summary', s.error_summary,
                    'ledger_action_id', s.ledger_action_id,
                    'ledger_receipt_id', s.ledger_receipt_id,
                    'has_output_json', (s.output_json IS NOT NULL AND jsonb_typeof(s.output_json) <> 'null'),
                    'has_output_blob', s.output_blob_ref IS NOT NULL,
                    'has_output_sha256', s.output_sha256 IS NOT NULL,
                    'out_status', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN s.output_json->>'status' ELSE NULL END,
                    'out_reconciliation_required', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN (
                      s.output_json->'reconciliationRequired' = 'true'::jsonb
                      OR s.output_json->'reconciliation_required' = 'true'::jsonb
                    ) ELSE FALSE END,
                    'out_settlement_status', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN COALESCE(
                      s.output_json->>'settlementStatus',
                      s.output_json->>'settlement_status',
                      s.output_json->'data'->>'settlementStatus',
                      s.output_json->'data'->>'settlement_status',
                      s.output_json->'result'->>'settlementStatus',
                      s.output_json->'result'->>'settlement_status'
                    ) ELSE NULL END,
                    'out_captured', CASE WHEN jsonb_typeof(s.output_json) = 'object' AND jsonb_typeof(s.output_json->'captured') = 'boolean' THEN (s.output_json->>'captured')::boolean ELSE NULL END,
                    'out_pending', CASE WHEN jsonb_typeof(s.output_json) = 'object' AND jsonb_typeof(s.output_json->'pending') = 'boolean' THEN (s.output_json->>'pending')::boolean ELSE NULL END,
                    'out_receipt_id', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN COALESCE(
                      s.output_json->>'captureId', s.output_json->>'capture_id',
                      s.output_json->>'transactionId', s.output_json->>'transaction_id',
                      s.output_json->>'paymentId', s.output_json->>'payment_id',
                      s.output_json->>'orderId', s.output_json->>'order_id',
                      s.output_json->>'receiptId', s.output_json->>'receipt_id',
                      s.output_json->'data'->>'captureId', s.output_json->'data'->>'transactionId',
                      s.output_json->'result'->>'captureId', s.output_json->'result'->>'transactionId',
                      s.output_json->'body'->>'captureId', s.output_json->'body'->>'transactionId',
                      s.output_json->'receipt'->>'captureId', s.output_json->'receipt'->>'transactionId'
                    ) ELSE NULL END,
                    'out_action_id', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN COALESCE(
                      s.output_json->>'actionId',
                      s.output_json->>'action_id',
                      s.output_json->'warrant'->>'actionId',
                      s.output_json->'warrant'->>'action_id'
                    ) ELSE NULL END,
                    'out_nested_reconciliation', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN (
                      COALESCE(
                        s.output_json->'data'->>'status',
                        s.output_json->'result'->>'status',
                        s.output_json->'body'->>'status',
                        s.output_json->'receipt'->>'status'
                      ) = 'reconciliation_required'
                      OR s.output_json->'data'->'reconciliationRequired' = 'true'::jsonb
                      OR s.output_json->'data'->'reconciliation_required' = 'true'::jsonb
                      OR s.output_json->'result'->'reconciliationRequired' = 'true'::jsonb
                      OR s.output_json->'result'->'reconciliation_required' = 'true'::jsonb
                    ) ELSE FALSE END,
                    'out_payment_pending_tag', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN (
                      s.output_json->>'tag' = 'payment-capture-pending-reconciliation'
                      OR s.output_json->>'added_tag' = 'payment-capture-pending-reconciliation'
                    ) ELSE FALSE END,
                    'out_fulfillment_truncated', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN (
                      s.output_json->'fulfillment_orders_truncated' = 'true'::jsonb
                      OR s.output_json->'fulfillmentOrdersTruncated' = 'true'::jsonb
                      OR s.output_json->'data'->'fulfillment_orders_truncated' = 'true'::jsonb
                      OR s.output_json->'result'->'fulfillment_orders_truncated' = 'true'::jsonb
                      OR s.output_json->'body'->'fulfillment_orders_truncated' = 'true'::jsonb
                    ) ELSE FALSE END,
                    'out_truncated', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN (
                      s.output_json->'truncated' = 'true'::jsonb
                      OR s.output_json->'data'->'truncated' = 'true'::jsonb
                      OR s.output_json->'result'->'truncated' = 'true'::jsonb
                      OR s.output_json->'body'->'truncated' = 'true'::jsonb
                    ) ELSE FALSE END,
                    'out_has_fulfillment_orders', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN (
                      s.output_json ? 'fulfillment_orders'
                      OR s.output_json ? 'fulfillmentOrders'
                      OR (jsonb_typeof(s.output_json->'data') = 'object' AND (s.output_json->'data' ? 'fulfillment_orders' OR s.output_json->'data' ? 'fulfillmentOrders'))
                    ) ELSE FALSE END,
                    'out_manual_review_routing', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN (
                      s.output_json->>'tag' = 'high-value-routing-manual-review'
                      OR s.output_json->>'added_tag' = 'high-value-routing-manual-review'
                      OR s.output_json->'manual_review_required' = 'true'::jsonb
                      OR s.output_json->'manualReviewRequired' = 'true'::jsonb
                      OR s.output_json->'data'->'manual_review_required' = 'true'::jsonb
                      OR s.output_json->'result'->'manual_review_required' = 'true'::jsonb
                    ) ELSE FALSE END,
                    'out_decision', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN lower(COALESCE(s.output_json->>'decision', '')) ELSE NULL END,
                    'out_has_warrant', CASE WHEN jsonb_typeof(s.output_json) = 'object' AND jsonb_typeof(s.output_json->'warrant') = 'object' THEN TRUE ELSE FALSE END,
                    'out_declined_approval_tag', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN (
                      s.output_json->>'tag' IN ('hold-not-approved', 'capture-review-declined')
                      OR s.output_json->>'added_tag' IN ('hold-not-approved', 'capture-review-declined')
                    ) ELSE FALSE END,
                    'out_error_routed_to', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN COALESCE(
                      s.output_json->>'errorRoutedToStepId',
                      s.output_json->>'error_routed_to_step_id'
                    ) ELSE NULL END,
                    'out_tool_name', CASE WHEN jsonb_typeof(s.output_json) = 'object' THEN COALESCE(
                      s.output_json->>'toolName',
                      s.output_json->>'tool_name',
                      s.output_json->>'tool'
                    ) ELSE NULL END,
                    'out_simulated_marker', ${simulatedStepOutputSql('s.output_json')},
                    'out_live_marker', ${liveStepOutputSql('s.output_json')}
                  )
                  ORDER BY s.started_at ASC NULLS LAST, s.attempt ASC, s.node_id ASC
                )
                FROM fl_run_steps s
                WHERE s.org_id = r.org_id AND s.run_record_id = r.id
              ), '[]'::jsonb) AS step_facts,
              (
                EXISTS (
                  SELECT 1 FROM fl_state_kv sk
                  WHERE sk.org_id = r.org_id AND sk.namespace = $2 AND sk.key = r.id
                    AND jsonb_typeof(sk.value_json->'step_ids') = 'object'
                    AND sk.value_json->'step_ids' <> '{}'::jsonb
                )
                OR EXISTS (
                  SELECT 1 FROM fl_state_kv cp
                  WHERE cp.org_id = r.org_id AND cp.namespace = $4 AND cp.key = r.id
                    AND jsonb_typeof(cp.value_json->'steps') = 'object'
                    AND EXISTS (
                      SELECT 1
                      FROM jsonb_each(cp.value_json->'steps') AS entry(k, v)
                      WHERE jsonb_typeof(entry.v) = 'object'
                        AND COALESCE((entry.v->>'simulated_count')::integer, (entry.v->>'simulatedCount')::integer, 0) > 0
                    )
                )
              ) AS has_simulated_steps
       FROM fl_runs r
       JOIN fl_flows f ON f.org_id = r.org_id AND f.id = r.flow_id
       LEFT JOIN fl_flow_versions v ON v.org_id = r.org_id AND v.flow_id = r.flow_id AND v.id = r.flow_version_id
       WHERE r.id = ANY($1::text[])`,
      [runIds, SIMULATED_STEPS_NAMESPACE, RECONCILIATION_RESOLUTIONS_NAMESPACE, STEP_CHILD_PROVENANCE_NAMESPACE, LIVE_STEPS_NAMESPACE],
    );

  // `runs` are already masked, so a run that reads as finished never offers an approval.
  const describeRuns = async (orgId: string, runs: ObjectValue[]): Promise<ObjectValue[]> => {
    if (runs.length === 0) return runs;
    const found = await withOrgTx(deps.pool, orgId, client =>
      queryRunReconciliationFactsInTx(client, runs.map(run => String(run.id))),
    );
    const facts = new Map(found.rows.map(row => [row.id, row]));
    return runs.map(run => {
      const fact = facts.get(run.id) ?? {};
      const waits = awaitsApproval(run.status, fact.waiting_step);
      const {
        summary: reconciliationSummary,
        resolution: reconciliationResolution,
        hasSimulatedSteps,
      } = summarizeRunReconciliation(fact, {
        status: typeof run.status === 'string' ? run.status : null,
        errorSummary: typeof run.error_summary === 'string' ? run.error_summary : null,
        awaitingApproval: waits,
        pendingActionId: waits && typeof fact.pending_action_id === 'string' ? fact.pending_action_id : null,
        startedAt: selectRunTimestampIso(fact.run_started_at ?? fact.started_at_iso, run.started_at),
        finishedAt: selectRunTimestampIso(fact.run_finished_at ?? fact.finished_at_iso, run.finished_at),
      });
      return {
        ...run,
        flow_title: fact.flow_title ?? null,
        trigger: triggerSummary(fact),
        awaiting_approval: waits,
        pending_action_id: waits ? fact.pending_action_id ?? null : null,
        has_simulated_steps: hasSimulatedSteps,
        provenance_mode: reconciliationSummary.provenance_mode,
        reconciliation_summary: reconciliationSummary,
        reconciliation_resolution: reconciliationResolution,
      };
    });
  };

  const listReconciliationRuns = async (
    orgId: string,
    filter: {
      flowSlug?: string | null;
      statuses?: readonly string[] | null;
      limit: number;
      includeResolved: boolean;
      priority: ReconciliationPriority;
      cursor?: ReconciliationCursor | null;
    },
  ): Promise<{
    readonly runs: ObjectValue[];
    readonly hasMore: boolean;
    readonly scanTruncated: boolean;
    readonly nextCursor: string | null;
    readonly priority: ReconciliationPriority;
  }> => {
    const nowSec = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    const collected: ObjectValue[] = [];
    const batchSize =
      typeof deps.reconciliationScanBatchSize === 'number' &&
      Number.isInteger(deps.reconciliationScanBatchSize) &&
      deps.reconciliationScanBatchSize > 0
        ? deps.reconciliationScanBatchSize
        : Math.min(Math.max(filter.limit * 2, 100), 250);
    const maxBatches =
      typeof deps.reconciliationScanMaxBatches === 'number' &&
      Number.isInteger(deps.reconciliationScanMaxBatches) &&
      deps.reconciliationScanMaxBatches > 0
        ? deps.reconciliationScanMaxBatches
        : 10;
    const maxPhase = filter.priority === 'financial' ? 1 : 0;
    let phase = filter.cursor ? filter.cursor.r : 0;
    let cursorStartedAt: string | null = filter.cursor?.t ?? null;
    let cursorId: string | null = filter.cursor?.id ?? null;
    let lastReturnedCursor: ReconciliationCursor | null = null;
    let lastScannedCursor: ReconciliationCursor | null = null;
    let hasMore = false;
    let scanTruncated = false;
    let exhausted = false;
    let batchesUsed = 0;

    while (batchesUsed < maxBatches) {
      const financialOnly = filter.priority === 'financial' && phase === 0;
      const result = await withOrgTx(deps.pool, orgId, client =>
        client.query<ObjectValue>(
          `WITH masked AS (
             SELECT r.*, f.slug AS flow_slug, k.value_json AS sync_validation_marker,
                    CASE
                      WHEN r.status = 'succeeded' AND k.value_json IS NOT NULL THEN
                        CASE
                          WHEN k.value_json->>'rejected' = 'true' THEN 'failed'
                          WHEN COALESCE((k.value_json->>'lease_until')::double precision, 0) > $4::double precision THEN 'running'
                          ELSE 'failed'
                        END
                      ELSE r.status
                    END AS effective_status
             FROM fl_runs r
             JOIN fl_flows f ON f.org_id = r.org_id AND f.id = r.flow_id
             LEFT JOIN fl_state_kv k ON k.org_id = r.org_id AND k.namespace = $3 AND k.key = r.id
             WHERE ($1::text IS NULL OR f.slug = $1)
           ),
           candidates AS (
             SELECT masked.*,
                    to_char(masked.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_started_at
             FROM masked
             WHERE ($2::text[] IS NULL OR CASE
                 WHEN effective_status <> ALL($6::text[]) AND EXISTS (${waitingStepsSql('masked.org_id', 'masked.id')}) THEN 'waiting_approval'
                 ELSE effective_status
               END = ANY($2::text[]))
               AND (
                 NOT $10::boolean
                 OR (
                   masked.error_summary IS NOT NULL AND (
                     masked.error_summary LIKE '%reconciliation_required%'
                     OR masked.error_summary LIKE '%payment-capture-pending-reconciliation%'
                   )
                 )
                 OR EXISTS (
                   SELECT 1 FROM fl_run_steps s
                   WHERE s.org_id = masked.org_id AND s.run_record_id = masked.id
                     AND ${paymentReconciliationStepSql('s')}
                 )
               )
               AND (
                 effective_status IN ('failed', 'timed_out', 'start_failed', 'waiting_approval')
                 OR (effective_status <> ALL($6::text[]) AND EXISTS (${waitingStepsSql('masked.org_id', 'masked.id')}))
                 OR (
                   masked.error_summary IS NOT NULL AND (
                     masked.error_summary LIKE '%reconciliation_required%'
                     OR masked.error_summary LIKE '%payment-capture-pending-reconciliation%'
                     OR masked.error_summary LIKE '%fulfillment_orders_truncated%'
                     OR masked.error_summary LIKE '%high-value-routing-manual-review%'
                   )
                 )
                 OR EXISTS (
                   SELECT 1 FROM fl_state_kv sk
                   WHERE sk.org_id = masked.org_id AND sk.namespace = $7 AND sk.key = masked.id
                     AND jsonb_typeof(sk.value_json->'step_ids') = 'object'
                     AND sk.value_json->'step_ids' <> '{}'::jsonb
                 )
                 OR EXISTS (
                   SELECT 1 FROM fl_state_kv cp
                   WHERE cp.org_id = masked.org_id AND cp.namespace = $11 AND cp.key = masked.id
                     AND jsonb_typeof(cp.value_json->'steps') = 'object'
                     AND cp.value_json->'steps' <> '{}'::jsonb
                 )
                 OR EXISTS (
                   SELECT 1
                   FROM fl_flow_versions v
                   CROSS JOIN LATERAL jsonb_array_elements(
                     CASE WHEN jsonb_typeof(v.definition_json->'nodes') = 'array' THEN v.definition_json->'nodes' ELSE '[]'::jsonb END
                   ) AS n
                   JOIN fl_run_steps s
                     ON s.org_id = masked.org_id
                    AND s.run_record_id = masked.id
                    AND s.node_id = n->>'id'
                   WHERE v.org_id = masked.org_id
                     AND v.flow_id = masked.flow_id
                     AND v.id = masked.flow_version_id
                     AND n->>'type' IN ('for_each', 'subflow')
                     AND s.status NOT IN ('waiting_approval', 'waiting', 'running', 'skipped', 'cancelled', 'pending', 'queued')
                 )
                 OR EXISTS (
                   SELECT 1 FROM fl_run_steps s
                   WHERE s.org_id = masked.org_id AND s.run_record_id = masked.id
                     AND (
                       s.status = 'expired'
                       OR (
                         s.status IN ('failed', 'timed_out')
                         AND NOT EXISTS (
                           SELECT 1 FROM fl_run_steps s2
                           WHERE s2.org_id = s.org_id AND s2.run_record_id = s.run_record_id
                             AND s2.node_id = s.node_id AND s2.attempt > s.attempt
                         )
                       )
                       OR (
                         (s.output_json IS NULL OR jsonb_typeof(s.output_json) = 'null')
                         AND s.output_blob_ref IS NOT NULL
                         AND s.status NOT IN ('waiting_approval', 'waiting', 'running', 'skipped', 'cancelled', 'pending', 'queued')
                       )
                       OR (
                         (s.output_json IS NULL OR jsonb_typeof(s.output_json) = 'null')
                         AND s.ledger_receipt_id IS NULL
                         AND s.ledger_action_id IS NULL
                         AND s.status IN ('succeeded', 'completed')
                       )
                       OR ${paymentReconciliationStepSql('s')}
                       OR (
                         jsonb_typeof(s.output_json) = 'object' AND (
                           s.output_json->>'tag' IN ('high-value-routing-manual-review', 'hold-not-approved', 'capture-review-declined')
                           OR s.output_json->>'added_tag' IN ('high-value-routing-manual-review', 'hold-not-approved', 'capture-review-declined')
                           OR s.output_json->'fulfillment_orders_truncated' = 'true'::jsonb
                           OR s.output_json->'fulfillmentOrdersTruncated' = 'true'::jsonb
                           OR s.output_json->'data'->'fulfillment_orders_truncated' = 'true'::jsonb
                           OR s.output_json->'result'->'fulfillment_orders_truncated' = 'true'::jsonb
                           OR s.output_json->'body'->'fulfillment_orders_truncated' = 'true'::jsonb
                           OR s.output_json->'truncated' = 'true'::jsonb
                           OR s.output_json->'data'->'truncated' = 'true'::jsonb
                           OR s.output_json->'result'->'truncated' = 'true'::jsonb
                           OR s.output_json->'body'->'truncated' = 'true'::jsonb
                           OR s.output_json->'manual_review_required' = 'true'::jsonb
                           OR s.output_json->'manualReviewRequired' = 'true'::jsonb
                           OR s.output_json->'data'->'manual_review_required' = 'true'::jsonb
                           OR s.output_json->'result'->'manual_review_required' = 'true'::jsonb
                           OR lower(COALESCE(s.output_json->>'decision', '')) IN ('expired', 'rejected', 'declined')
                           OR ${simulatedStepOutputSql('s.output_json')}
                         )
                       )
                     )
                 )
               )
           )
           SELECT * FROM candidates
           WHERE (
             $8::timestamptz IS NULL
             OR (started_at, id) < ($8::timestamptz, $9::text)
           )
           ORDER BY started_at DESC, id DESC
           LIMIT $5`,
          [
            filter.flowSlug ?? null,
            filter.statuses?.length ? [...filter.statuses] : null,
            SYNC_OUTPUT_VALIDATION_NAMESPACE,
            nowSec,
            batchSize,
            [...TERMINAL_RUN_STATUSES],
            SIMULATED_STEPS_NAMESPACE,
            cursorStartedAt,
            cursorId,
            financialOnly,
            STEP_CHILD_PROVENANCE_NAMESPACE,
          ],
        ),
      );

      if (result.rows.length === 0) {
        if (phase < maxPhase) {
          phase += 1;
          cursorStartedAt = null;
          cursorId = null;
          continue;
        }
        exhausted = true;
        break;
      }

      batchesUsed += 1;

      const rowCursors: ReconciliationCursor[] = result.rows.map(row => ({
        v: 1,
        p: filter.priority,
        r: phase,
        t:
          typeof row.cursor_started_at === 'string'
            ? row.cursor_started_at
            : row.started_at instanceof Date
              ? row.started_at.toISOString()
              : String(row.started_at ?? ''),
        id: String(row.id),
      }));

      const maskedRows = result.rows.map(row => {
        const masked = applySyncValidationMask(row, nowSec);
        const {
          sync_validation_marker: _m,
          effective_status: _e,
          cursor_started_at: _cs,
          ...clean
        } = masked;
        return clean;
      });
      const described = await describeRuns(orgId, maskedRows);

      let foundOverflowMatch = false;
      for (let i = 0; i < described.length; i += 1) {
        const run = described[i]!;
        const rowCursor = rowCursors[i]!;
        const hasAttention = runHasReconciliationAttention(run, {
          includeResolved: filter.includeResolved,
        });
        const matchesPhase =
          hasAttention &&
          (filter.priority !== 'financial'
            ? true
            : phase === 0
              ? runHasActiveFinancialIssue(run)
              : !runHasActiveFinancialIssue(run));
        if (!matchesPhase) {
          lastScannedCursor = rowCursor;
          continue;
        }
        if (collected.length < filter.limit) {
          collected.push(run);
          lastReturnedCursor = rowCursor;
          lastScannedCursor = rowCursor;
        } else {
          hasMore = true;
          foundOverflowMatch = true;
          break;
        }
      }

      if (foundOverflowMatch) break;
      if (result.rows.length < batchSize) {
        if (phase < maxPhase) {
          phase += 1;
          cursorStartedAt = null;
          cursorId = null;
          continue;
        }
        exhausted = true;
        break;
      }
      if (!lastScannedCursor) {
        exhausted = true;
        break;
      }
      cursorStartedAt = lastScannedCursor.t;
      cursorId = lastScannedCursor.id;
    }

    if (!hasMore && !exhausted && lastScannedCursor !== null) {
      scanTruncated = true;
      hasMore = true;
    }

    const nextCursorPayload = hasMore
      ? lastScannedCursor ?? lastReturnedCursor
      : null;

    return {
      runs: collected,
      hasMore,
      scanTruncated,
      nextCursor: nextCursorPayload ? encodeReconciliationCursor(nextCursorPayload) : null,
      priority: filter.priority,
    };
  };

  const isWorkflowAlreadyExistsError = (error: unknown): boolean =>
    error !== null &&
    typeof error === 'object' &&
    (('alreadyExists' in error && error.alreadyExists === true) ||
      ('name' in error && error.name === 'WorkflowExecutionAlreadyStartedError') ||
      ('code' in error && error.code === 'ALREADY_EXISTS'));

  const markRunStartedInTx = async (
    client: PoolClient,
    runRecordId: string,
    temporalRunId: string,
    attemptRunId: string,
  ): Promise<void> => {
    await client.query(
      "UPDATE fl_runs SET run_id=$2,status=CASE WHEN status='pending' OR status='timed_out' THEN 'running' ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$3 OR (run_id LIKE 'pending:%' AND status='timed_out'))",
      [runRecordId, temporalRunId, attemptRunId],
    );
  };

  const reconcileSyncRunSuccessInTx = async (
    client: PoolClient,
    runRecordId: string,
    runId: string | null,
    status: string,
    attemptRunId: string,
    clearLease: (client: PoolClient, id: string) => Promise<unknown>,
  ): Promise<{ reconciledTerminalStatus?: 'failed' | 'cancelled' | 'timed_out' | 'start_failed'; earlyReturnFailedIncomplete: boolean; superseded?: boolean }> => {
    const locked = await client.query<{ status: string; run_id: string; error_summary: string | null }>(
      'SELECT status,run_id,error_summary FROM fl_runs WHERE id=$1 FOR UPDATE',
      [runRecordId],
    );
    const lockedRow = locked.rows[0];
    const lockedStatus = lockedRow?.status;
    const lockedRunId = lockedRow?.run_id;
    const lockedErr = lockedRow?.error_summary;
    const markerRes = await client.query<{ value_json: unknown }>(
      'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2',
      [SYNC_OUTPUT_VALIDATION_NAMESPACE, runRecordId],
    );
    const marker = markerRes.rows[0]?.value_json;
    if (lockedStatus !== undefined && marker === undefined) {
      return { earlyReturnFailedIncomplete: false, superseded: true };
    }
    if (object(marker) && typeof marker.attempt_run_id === 'string' && marker.attempt_run_id !== attemptRunId) {
      return { earlyReturnFailedIncomplete: false, superseded: true };
    }
    if (
      typeof lockedRunId === 'string' &&
      lockedRunId.startsWith('pending:') &&
      lockedRunId !== attemptRunId &&
      lockedStatus !== 'timed_out'
    ) {
      return { earlyReturnFailedIncomplete: false, superseded: true };
    }
    const nowSecCheck = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    const markerExpiredOrRejected =
      object(marker) &&
      (marker.rejected === true ||
        marker.incomplete === true ||
        (typeof marker.lease_until === 'number' && Number.isFinite(marker.lease_until) && nowSecCheck >= marker.lease_until));
    if (lockedStatus === 'failed' || lockedStatus === 'cancelled' || lockedStatus === 'timed_out' || lockedStatus === 'start_failed') {
      await clearLease(client, runRecordId);
      return {
        reconciledTerminalStatus: lockedStatus,
        earlyReturnFailedIncomplete: lockedErr === 'output_validation_incomplete' || lockedErr === 'output_rejected',
      };
    }
    if (markerExpiredOrRejected && lockedStatus === 'succeeded') {
      const failErr = object(marker) && marker.rejected === true ? 'output_rejected' : 'output_validation_incomplete';
      await client.query(
        "UPDATE fl_runs SET run_id=COALESCE($2,run_id),status='failed',error_summary=$3,finished_at=now(),lease_expires_at=NULL WHERE id=$1 AND status='succeeded'",
        [runRecordId, runId, failErr],
      );
      await clearLease(client, runRecordId);
      return { reconciledTerminalStatus: 'failed', earlyReturnFailedIncomplete: true };
    }
    const updated = await client.query<{ id: string }>(
      "UPDATE fl_runs SET run_id=COALESCE($2,run_id),status=CASE WHEN status='pending' OR status='timed_out' THEN $3 ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN (status='pending' OR status='timed_out') AND $3 IN ('succeeded','failed','cancelled','timed_out') THEN now() WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$4 OR (run_id LIKE 'pending:%' AND status='timed_out')) RETURNING id",
      [runRecordId, runId, status, attemptRunId],
    );
    if (updated.rows[0] || (typeof lockedRunId === 'string' && !lockedRunId.startsWith('pending:'))) {
      await clearLease(client, runRecordId);
    }
    return { earlyReturnFailedIncomplete: false };
  };

  const createPublishedMcpFlowBridge = (
    identity: AuthIdentity,
    quotaRef: { error: QuotaExceededError | null },
  ) => {
    const flowIndex = new Map<string, { flowId: string; flowSlug: string; versionId: string; definition: ObjectValue; versionCreatedAt?: unknown }>();
    return {
      async listFlows(orgId: string): Promise<PublishedFlowRecord[]> {
        if (orgId !== identity.orgId) return [];
        const rows = await withOrgTx(deps.pool, identity.orgId, client => client.query<{ id: string; slug: string; active_version_id: string; definition_json: ObjectValue; trigger_enabled: boolean; version_created_at?: unknown }>(
          `SELECT f.id, f.slug, f.active_version_id, v.definition_json, COALESCE(s.enabled, FALSE) AS trigger_enabled, v.published_at AS version_created_at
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
            flowIndex.set(toolName, { flowId: row.id, flowSlug: row.slug, versionId: row.active_version_id, definition: row.definition_json, versionCreatedAt: row.version_created_at });
          }
          records.push({ flow: row.definition_json as FlowDefinition, published: true, enabled: row.trigger_enabled });
        }
        return records;
      },
      async invokeFlow(
        orgId: string,
        toolName: string,
        args: Record<string, unknown>,
        callerAuth: ConsoleAuthSuccess,
        options?: FlowInvokeOptions,
      ) {
        if (orgId !== identity.orgId || callerAuth.orgId !== identity.orgId) throw new Error('Forbidden');
        const target = flowIndex.get(toolName);
        if (!target) throw new Error('Unknown MCP flow');
        const runRecordId = randomUUID();
        const attemptRunId = `pending:${runRecordId}`;
        const eventId = `mcp:${randomUUID()}`;
        const workflowId = `${identity.orgId}:${target.flowSlug}:mcp:${randomUUID()}`;
        const eventPayload: ObjectValue = { trigger: 'mcp_tool', toolName, arguments: args, actor: { subject: callerAuth.subject, orgRole: callerAuth.orgRole } };
        const person = object(args) ? personKey(args) : undefined;
        const needsSyncValidationLease = options?.executionMode !== 'async' && Boolean(deps.workflowStarter.startSyncWebhook);
        const clearBridgeValidationLease = (client: PoolClient, id: string) =>
          client.query(
            "DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND (value_json->>'attempt_run_id' IS NULL OR value_json->>'attempt_run_id'=$3)",
            [SYNC_OUTPUT_VALIDATION_NAMESPACE, id, attemptRunId],
          );
        const mcpExec = await withCallbackCommitTx(identity.orgId, async client => {
          const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
          try {
            await consumeQuota(client, identity.orgId, now);
          } catch (error) {
            if (error instanceof QuotaExceededError) quotaRef.error = error;
            throw error;
          }
          const resolved = await resolveSubflowSnapshots(client, target.definition);
          const strictMarker = await hasStrictHttpV1Marker(client, target.versionId);
          await client.query(
            "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,started_at,lease_expires_at) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,to_timestamp($11::double precision),to_timestamp($11::double precision + 60))",
            [runRecordId, identity.orgId, target.flowId, target.versionId, workflowId, attemptRunId, eventId, JSON.stringify(eventPayload), person ?? null, cancelOnWithdrawal(target.definition), now],
          );
          if (needsSyncValidationLease) {
            await client.query(
              `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
               VALUES ($1,$2,$3,$4,NULL)
               ON CONFLICT (org_id,namespace,key) DO UPDATE
                 SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()`,
              [
                identity.orgId,
                SYNC_OUTPUT_VALIDATION_NAMESPACE,
                runRecordId,
                JSON.stringify({ pending: true, lease_until: now + 60, attempt_run_id: attemptRunId }),
              ],
            );
          }
          await recordAuditEvent(client, {
            orgId: identity.orgId,
            actorId: callerAuth.subject,
            actorRole: callerAuth.orgRole,
            action: 'run.triggered_by_agent',
            resourceType: 'run',
            resourceId: runRecordId,
            summary: `Invoked published MCP flow ${target.flowSlug}`,
            metadata: {
              flow_slug: target.flowSlug,
              mode: needsSyncValidationLease ? 'sync' : 'async',
              tool_name: toolName,
            },
          });
          return { subflows: resolved, strictMarker };
        });
        const { subflows, strictMarker } = mcpExec;
        let expectedOutputSchema: JsonSchema | undefined;
        try {
          expectedOutputSchema = flowToMcpToolDescriptor({
            flow: target.definition as FlowDefinition,
            published: true,
            enabled: true,
          }).outputSchema;
        } catch {
          expectedOutputSchema = undefined;
        }
        const request: StartWorkflowRequest = { workflowId, orgId: identity.orgId, flowId: target.flowId, flowSlug: target.flowSlug, flowVersionId: target.versionId, runRecordId, definition: target.definition, ...(Object.keys(subflows).length > 0 ? { subflows } : {}), triggerEventId: eventId, event: eventPayload, ...(person ? { personKey: person } : {}), cancelOnWithdrawal: cancelOnWithdrawal(target.definition), strictHttpV1: resolveStrictHttpV1(target.definition, subflows, target.versionCreatedAt, strictMarker) };
        if (options?.executionMode !== 'async' && deps.workflowStarter.startSyncWebhook) {
          let keepValidationMarker = false;
          let leaseCleared = false;
          try {
            const startSync = deps.workflowStarter.startSyncWebhook.bind(deps.workflowStarter);
            const syncOutcome = await raceSyncWithApprovalWatch(identity.orgId, runRecordId, () => startSync(request));
            if (syncOutcome.kind === 'waiting_approval') {
              keepValidationMarker = true;
              const watchOutcome = await withCallbackCommitTx(identity.orgId, async client => {
                const locked = await client.query<{ status: string }>(
                  'SELECT status FROM fl_runs WHERE id=$1 FOR UPDATE',
                  [runRecordId],
                );
                const lockedStatus = locked.rows[0]?.status;
                let preservedIncompleteMarker = false;
                let failedIncomplete = false;
                if (lockedStatus === 'succeeded') {
                  await client.query(
                    "UPDATE fl_runs SET status='failed',error_summary='output_validation_incomplete',finished_at=COALESCE(finished_at,now()),lease_expires_at=NULL WHERE id=$1 AND status='succeeded'",
                    [runRecordId],
                  );
                  await clearBridgeValidationLease(client, runRecordId);
                  failedIncomplete = true;
                } else if (lockedStatus === 'failed' || lockedStatus === 'cancelled') {
                  await clearBridgeValidationLease(client, runRecordId);
                } else if (
                  expectedOutputSchema === undefined &&
                  (lockedStatus === 'waiting_approval' ||
                    lockedStatus === 'running' ||
                    lockedStatus === 'waiting' ||
                    lockedStatus === 'queued')
                ) {
                  await clearBridgeValidationLease(client, runRecordId);
                } else {
                  await markValidationIncomplete(client, identity.orgId, runRecordId);
                  preservedIncompleteMarker = true;
                }
                const row = (await lookupRun(client, runRecordId)).rows[0] as ObjectValue | undefined;
                const enq = await safeEnqueueAgentCallbacksInTx(client, identity.orgId, [runRecordId], callbackNowSec());
                if (enq > 0) queueDrainOnCommit(client, identity.orgId);
                return { row: row ?? syncOutcome.row, preservedIncompleteMarker, failedIncomplete, superseded: false };
              });
              leaseCleared = !watchOutcome.preservedIncompleteMarker;
              keepValidationMarker = watchOutcome.preservedIncompleteMarker;
              if (watchOutcome.superseded) {
                throw new McpControlPlaneError('tool_error', 'workflow_start_uncertain', { workflowId, runRecordId });
              }
              notifyRunUpdate(identity.orgId, runRecordId);
              const persistedRunId =
                typeof watchOutcome.row.run_id === 'string' && !watchOutcome.row.run_id.startsWith('pending:')
                  ? watchOutcome.row.run_id
                  : runRecordId;
              const watchStatus =
                typeof watchOutcome.row.status === 'string' ? watchOutcome.row.status : 'waiting_approval';
              if (watchOutcome.failedIncomplete) {
                return {
                  workflowId,
                  runId: persistedRunId,
                  status: 'failed',
                  output: null,
                  outputRejected: true,
                };
              }
              if (watchStatus === 'waiting_approval') {
                return {
                  workflowId,
                  runId: persistedRunId,
                  status: 'waiting_approval',
                  pendingApproval: true,
                  output: {
                    pendingApproval: true,
                    workflowId,
                    runId: persistedRunId,
                    runRecordId,
                    status: 'waiting_approval',
                  },
                };
              }
              const watchIsAsyncResumed =
                watchStatus === 'running' || watchStatus === 'waiting' || watchStatus === 'queued';
              return {
                workflowId,
                runId: persistedRunId,
                status: watchStatus,
                output: undefined,
                ...(watchIsAsyncResumed ? { asyncAccepted: true, resumedFromApproval: true } : {}),
              };
            }
            if (syncOutcome.kind === 'error') {
              const error = syncOutcome.error;
              if (isConfirmedNotStarted(error)) {
                await withCallbackCommitTx(identity.orgId, async client => {
                  await markRunStartFailedAndRefund(client, identity.orgId, runRecordId, attemptRunId, 'MCP flow start failed', deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
                  await clearBridgeValidationLease(client, runRecordId);
                });
                leaseCleared = true;
                notifyRunUpdate(identity.orgId, runRecordId);
              } else if (isConfirmedStarted(error)) {
                const bridgeStatus = error instanceof WorkflowBridgeError ? error.status : undefined;
                const bridgeOutputRejected = error instanceof WorkflowBridgeError && error.outputRejected === true;
                keepValidationMarker = true;
                const reconciledOutcome = await withCallbackCommitTx(identity.orgId, async client => {
                  const locked = await client.query<{ status: string }>(
                    'SELECT status FROM fl_runs WHERE id=$1 FOR UPDATE',
                    [runRecordId],
                  );
                  const lockedStatus = locked.rows[0]?.status;
                  let preservedIncompleteMarker = false;
                  if (bridgeStatus === 422) {
                    await client.query(
                      "UPDATE fl_runs SET status='failed',error_summary=$2,finished_at=COALESCE(finished_at,now()),lease_expires_at=NULL WHERE id=$1 AND status NOT IN ('failed','cancelled','waiting_approval')",
                      [runRecordId, bridgeOutputRejected ? 'output_rejected' : 'workflow_execution_failed'],
                    );
                    if (lockedStatus === 'waiting_approval' && expectedOutputSchema !== undefined) {
                      await markValidationIncomplete(client, identity.orgId, runRecordId);
                      preservedIncompleteMarker = true;
                    } else {
                      await clearBridgeValidationLease(client, runRecordId);
                    }
                  } else {
                    if (lockedStatus === 'pending') {
                      await markRunConfirmedStartedUnrecorded(client, runRecordId, attemptRunId);
                    }
                    if (lockedStatus === 'succeeded') {
                      await client.query(
                        "UPDATE fl_runs SET status='failed',error_summary='output_validation_incomplete',finished_at=COALESCE(finished_at,now()),lease_expires_at=NULL WHERE id=$1 AND status='succeeded'",
                        [runRecordId],
                      );
                      await clearBridgeValidationLease(client, runRecordId);
                    } else if (lockedStatus === 'failed' || lockedStatus === 'cancelled') {
                      await clearBridgeValidationLease(client, runRecordId);
                    } else if (lockedStatus === 'waiting_approval' && expectedOutputSchema === undefined) {
                      await clearBridgeValidationLease(client, runRecordId);
                    } else {
                      await markValidationIncomplete(client, identity.orgId, runRecordId);
                      preservedIncompleteMarker = true;
                    }
                  }
                  const row = (await lookupRun(client, runRecordId)).rows[0] as ObjectValue | undefined;
                  const enq = await safeEnqueueAgentCallbacksInTx(client, identity.orgId, [runRecordId], callbackNowSec());
                  if (enq > 0) queueDrainOnCommit(client, identity.orgId);
                  return { row, preservedIncompleteMarker, superseded: false };
                });
                const reconciled = reconciledOutcome.row;
                leaseCleared = !reconciledOutcome.preservedIncompleteMarker;
                keepValidationMarker = reconciledOutcome.preservedIncompleteMarker;
                if (reconciledOutcome.superseded) {
                  throw new McpControlPlaneError('tool_error', 'workflow_start_uncertain', { workflowId, runRecordId });
                }
                notifyRunUpdate(identity.orgId, runRecordId);
                const persistedRunId =
                  reconciled && typeof reconciled.run_id === 'string' && !reconciled.run_id.startsWith('pending:')
                    ? reconciled.run_id
                    : runRecordId;
                if (reconciled && reconciled.status === 'waiting_approval') {
                  return {
                    workflowId,
                    runId: persistedRunId,
                    status: 'waiting_approval',
                    pendingApproval: true,
                    output: {
                      pendingApproval: true,
                      workflowId,
                      runId: persistedRunId,
                      runRecordId,
                      status: 'waiting_approval',
                    },
                  };
                }
                if (bridgeStatus === 422) {
                  return {
                    workflowId,
                    runId: persistedRunId,
                    status: 'failed',
                    output: bridgeOutputRejected ? null : { error: 'workflow_execution_failed' },
                    ...(bridgeOutputRejected ? { outputRejected: true } : {}),
                  };
                }
              } else {
                keepValidationMarker = true;
                await withOrgTx(deps.pool, identity.orgId, client => markRunUncertainStart(client, runRecordId, attemptRunId)).catch(() => {});
                notifyRunUpdate(identity.orgId, runRecordId);
              }
              throw error;
            }
            const syncRes = syncOutcome.result;
            const runId = nonempty(syncRes.runId) ? syncRes.runId : runRecordId;
            const status = normalizedRunStatus(syncRes.runStatus);
            const output = syncRes.output !== undefined ? syncRes.output : syncRes.body;
            const outputRejected =
              scanRawSecrets(output).length > 0 ||
              (['succeeded', 'completed'].includes(status) &&
                expectedOutputSchema !== undefined &&
                !matchesJsonSchema(output, expectedOutputSchema));
            const syncOutputValidated = !outputRejected && ['succeeded', 'completed'].includes(status);
            if (!syncOutputValidated) keepValidationMarker = true;
            let earlyReturnMarkedIncomplete = false;
            let earlyReturnFailedIncomplete = false;
            let reconciledTerminalStatus: 'failed' | 'cancelled' | 'timed_out' | 'start_failed' | undefined;
            try {
              await withCallbackCommitTx(identity.orgId, async client => {
                if (outputRejected) {
                  await client.query(
                    "UPDATE fl_runs SET run_id=COALESCE($2,run_id),status='failed',error_summary='output_rejected',finished_at=now(),lease_expires_at=NULL WHERE id=$1 AND status NOT IN ('failed','cancelled','timed_out','start_failed')",
                    [runRecordId, runId],
                  );
                  await clearBridgeValidationLease(client, runRecordId);
                } else if (!syncOutputValidated) {
                  const locked = await client.query<{ status: string }>(
                    'SELECT status FROM fl_runs WHERE id=$1 FOR UPDATE',
                    [runRecordId],
                  );
                  const lockedStatus = locked.rows[0]?.status;
                  if (lockedStatus === 'succeeded') {
                    await client.query(
                      "UPDATE fl_runs SET run_id=COALESCE($2,run_id),status='failed',error_summary='output_validation_incomplete',finished_at=COALESCE(finished_at,now()),lease_expires_at=NULL WHERE id=$1 AND status='succeeded'",
                      [runRecordId, runId],
                    );
                    await clearBridgeValidationLease(client, runRecordId);
                    earlyReturnFailedIncomplete = true;
                  } else {
                    const updated = await client.query<{ status: string; prev_status: string | null }>(
                      "UPDATE fl_runs SET run_id=COALESCE($2,run_id),status=CASE WHEN status='pending' OR status='timed_out' THEN $3 ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN (status='pending' OR status='timed_out') AND $3 IN ('succeeded','failed','cancelled','timed_out') THEN now() WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$4 OR (run_id LIKE 'pending:%' AND status='timed_out')) RETURNING status, OLD.status AS prev_status",
                      [runRecordId, runId, status, attemptRunId],
                    );
                    if (updated.rows[0]?.status === 'waiting_approval' && updated.rows[0]?.prev_status !== 'waiting_approval') {
                      await stampRunApprovalEnteredInTx(client, identity.orgId, runRecordId);
                    }
                    const postStatus = updated.rows[0]?.status ?? lockedStatus;
                    if (postStatus === 'failed' || postStatus === 'cancelled') {
                      reconciledTerminalStatus = postStatus;
                      await clearBridgeValidationLease(client, runRecordId);
                    } else if (
                      expectedOutputSchema === undefined &&
                      (status === 'running' || status === 'waiting_approval') &&
                      (postStatus === 'running' || postStatus === 'waiting_approval')
                    ) {
                      await clearBridgeValidationLease(client, runRecordId);
                    } else {
                      await markValidationIncomplete(client, identity.orgId, runRecordId);
                      earlyReturnMarkedIncomplete = true;
                    }
                  }
                } else {
                  const reconciled = await reconcileSyncRunSuccessInTx(
                    client,
                    runRecordId,
                    runId,
                    status,
                    attemptRunId,
                    clearBridgeValidationLease,
                  );
                  if (reconciled.reconciledTerminalStatus) reconciledTerminalStatus = reconciled.reconciledTerminalStatus;
                  if (reconciled.earlyReturnFailedIncomplete) earlyReturnFailedIncomplete = true;
                }
                const enq = await safeEnqueueAgentCallbacksInTx(client, identity.orgId, [runRecordId], callbackNowSec());
                if (enq > 0) queueDrainOnCommit(client, identity.orgId);
              });
              leaseCleared = !earlyReturnMarkedIncomplete;
              keepValidationMarker = earlyReturnMarkedIncomplete;
              notifyRunUpdate(identity.orgId, runRecordId);
            } catch (error) {
              keepValidationMarker = true;
              if (outputRejected) {
                await withOrgTx(deps.pool, identity.orgId, client =>
                  client.query(
                    `UPDATE fl_state_kv SET value_json='{"rejected":true}'::jsonb,expires_at=NULL,updated_at=now() WHERE namespace=$1 AND key=$2 AND (value_json->>'attempt_run_id' IS NULL OR value_json->>'attempt_run_id'=$3)`,
                    [SYNC_OUTPUT_VALIDATION_NAMESPACE, runRecordId, attemptRunId],
                  ),
                ).catch(() => {});
              } else if (!syncOutputValidated) {
                await withOrgTx(deps.pool, identity.orgId, client =>
                  markValidationIncomplete(client, identity.orgId, runRecordId),
                ).catch(() => {});
              } else {
                await withOrgTx(deps.pool, identity.orgId, client => markRunConfirmedStartedUnrecorded(client, runRecordId, attemptRunId)).catch(() => {});
              }
              notifyRunUpdate(identity.orgId, runRecordId, { enqueue: true });
              throw error;
            }
            if (earlyReturnFailedIncomplete) {
              return {
                workflowId,
                runId,
                status: 'failed',
                output: null,
                outputRejected: true,
              };
            }
            const responseStatus = reconciledTerminalStatus ?? (outputRejected ? 'failed' : status);
            return {
              workflowId,
              runId,
              status: responseStatus,
              output: reconciledTerminalStatus ? undefined : output,
              ...(responseStatus === 'waiting_approval' && !outputRejected ? { pendingApproval: true } : {}),
            };
          } finally {
            if (!leaseCleared && !keepValidationMarker) {
              await withOrgTx(deps.pool, identity.orgId, client => clearBridgeValidationLease(client, runRecordId)).catch(() => {});
              notifyRunUpdate(identity.orgId, runRecordId, { enqueue: true });
            }
          }
        }
        let started: StartWorkflowResult;
        try {
          started = await deps.workflowStarter.startWorkflow(request);
          if (started.workflowId !== workflowId || !nonempty(started.runId)) throw new Error('Invalid workflow starter result');
        } catch (error) {
          if (isConfirmedNotStarted(error)) {
            await withCallbackCommitTx(identity.orgId, client => markRunStartFailedAndRefund(client, identity.orgId, runRecordId, attemptRunId, 'MCP flow start failed', deps.nowSec?.() ?? Math.floor(Date.now() / 1000)));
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
        if (options?.executionMode === 'async') {
          return {
            workflowId: started.workflowId,
            runId: started.runId,
            status: 'running',
            asyncAccepted: true,
            output: {
              accepted: true,
              workflowId: started.workflowId,
              runId: started.runId,
              runRecordId,
              status: 'running',
              pollTool: 'archway_flows_get_run',
            },
          };
        }
        return { workflowId: started.workflowId, runId: started.runId, status: 'running', output: { workflowId: started.workflowId, runId: started.runId, status: 'running' } };
      },
    };
  };

  const createControlPlaneMcpHandlers = (
    identity: AuthIdentity,
    auth: ConsoleAuthSuccess,
    rawAuthHeader: string | undefined,
    quotaRef: { error: QuotaExceededError | null; extra?: Record<string, unknown> },
    rateLimitRef: { response: Response | null },
    abortSignal?: AbortSignal,
  ): ControlPlaneMcpHandlers => {
    const callInternalApi = async (
      method: 'GET' | 'POST',
      path: string,
      body?: unknown,
    ): Promise<Record<string, unknown>> => {
      const headers = new Headers();
      if (rawAuthHeader) headers.set('authorization', rawAuthHeader);
      if (body !== undefined) headers.set('content-type', 'application/json');
      const res = await app.request(new URL(path, 'http://internal.flows.local').toString(), {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      let parsed: unknown = null;
      if (text.trim()) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
      if (res.status === 429) {
        const safeHeaders = new Headers({ 'content-type': res.headers.get('content-type') ?? 'application/json' });
        const retryAfter = res.headers.get('retry-after');
        if (retryAfter) safeHeaders.set('retry-after', retryAfter);
        const refPolicy = res.headers.get('referrer-policy');
        if (refPolicy) safeHeaders.set('referrer-policy', refPolicy);
        rateLimitRef.response = new Response(text, { status: 429, headers: safeHeaders });
        throw new McpControlPlaneError('tool_error', 'rate_limited', object(parsed) ? parsed : undefined);
      }
      if (res.status === 403) {
        throw new McpControlPlaneError('forbidden', 'Forbidden');
      }
      if (res.status === 400) {
        const msg = object(parsed) && typeof parsed.error === 'string' ? parsed.error : 'Invalid params';
        throw new McpControlPlaneError('invalid_params', msg);
      }
      if (!res.ok) {
        const msg = object(parsed) && typeof parsed.error === 'string' ? parsed.error : `http_${res.status}`;
        throw new McpControlPlaneError('tool_error', msg, object(parsed) ? parsed : undefined);
      }
      return object(parsed) ? parsed : { ok: true, data: parsed };
    };

    const parseErrorResponse = async (res: Response): Promise<Record<string, unknown>> => {
      const text = await res.text();
      if (res.status === 429) {
        const safeHeaders = new Headers({ 'content-type': res.headers.get('content-type') ?? 'application/json' });
        const retryAfter = res.headers.get('retry-after');
        if (retryAfter) safeHeaders.set('retry-after', retryAfter);
        rateLimitRef.response = new Response(text, { status: 429, headers: safeHeaders });
      }
      try {
        const parsed = JSON.parse(text);
        return object(parsed) ? parsed : { ok: false, error: `http_${res.status}` };
      } catch {
        return { ok: false, error: `http_${res.status}` };
      }
    };

    const handlers: ControlPlaneMcpHandlers = {
      auth,
      async listFlows(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        const rows = await withOrgTx(deps.pool, identity.orgId, client =>
          client.query<{
            id: string;
            slug: string;
            title: string;
            description: string | null;
            status: string;
            active_version_id: string | null;
            active_version_num: number | null;
            latest_version_id: string | null;
            latest_version_num: number | null;
            trigger_type: string | null;
          }>(
            `SELECT f.id, f.slug, f.title, f.description, f.status, f.active_version_id,
                    av.version_num AS active_version_num,
                    lv.id AS latest_version_id,
                    lv.version_num AS latest_version_num,
                    COALESCE(av.definition_json->'trigger'->>'type', lv.definition_json->'trigger'->>'type') AS trigger_type
             FROM fl_flows f
             LEFT JOIN fl_flow_versions av ON av.org_id = f.org_id AND av.flow_id = f.id AND av.id = f.active_version_id
             LEFT JOIN LATERAL (
               SELECT id, version_num, definition_json
               FROM fl_flow_versions
               WHERE org_id = f.org_id AND flow_id = f.id
               ORDER BY version_num DESC
               LIMIT 1
             ) lv ON TRUE
             WHERE ($1::text IS NULL OR f.status = $1)
             ORDER BY f.slug`,
            [args.status ?? null],
          ),
        );
        return { ok: true, count: rows.rows.length, flows: rows.rows };
      },
      async getFlow(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        const flow = await callInternalApi('GET', `/v1/flows/${encodeURIComponent(args.slug)}`);
        return { ok: true, flow };
      },
      async discoverTools(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        const qs = new URLSearchParams({ profile: args.connectProfileSlug });
        if (args.refresh === true) qs.set('refresh', '1');
        const data = await callInternalApi('GET', `/v1/connect/tools?${qs.toString()}`);
        return {
          ...data,
          ...(args.includeWebhookProviders === true ? { webhookProviders: WEBHOOK_PROVIDERS } : {}),
        };
      },
      async getObservedSchemas(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        return callInternalApi('GET', `/v1/flows/${encodeURIComponent(args.slug)}/observed-schemas`);
      },
      async validateFlow(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        const secrets = scanRawSecrets(args.definition);
        if (secrets.length > 0) {
          return {
            ok: false,
            findings: secrets.map(finding => ({ ...finding, severity: 'error', rule: 'R10_NO_RAW_SECRETS' })),
          };
        }
        const subflows = await loadExternalSubflowsForDefinitions(identity.orgId, [args.definition]);
        const resolved = await resolveValidatorForDefinitions(
          identity.orgId,
          [args.definition, ...Object.values(subflows)],
          subflows,
        );
        if (!resolved.ok) {
          const details = await parseErrorResponse(resolved.errorResponse);
          throw new McpControlPlaneError(
            'tool_error',
            typeof details.error === 'string' ? details.error : 'connect_discovery_unavailable',
            details,
          );
        }
        const result = resolved.validator.validateFlow(args.definition);
        const subflowCheck = validateExternalSubflows(resolved.legacyPatternsValidator, subflows);
        const findings = [...result.findings, ...(subflowCheck.ok ? [] : subflowCheck.findings)];
        return { ok: result.ok && subflowCheck.ok, findings };
      },
      async importN8n(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        const toolDescriptors = new Map<string, ToolSchemaPinDescriptor>(DEFAULT_KNOWN_TOOL_SCHEMAS);
        const effectiveProfile =
          args.connectProfileSlug && COPILOT_PROFILE_RE.test(args.connectProfileSlug)
            ? args.connectProfileSlug
            : 'default';
        if (deps.workflowStarter.listConnectTools) {
          const live = await getLiveToolSchemas(identity.orgId, effectiveProfile);
          if (live.ok && live.snapshot.liveAvailable) {
            for (const [toolName, descriptor] of live.snapshot.schemas) {
              toolDescriptors.set(toolName, descriptor);
            }
          }
        }
        const runImportN8n: N8nWorkflowImporter = deps.n8nImporter ?? importN8nWorkflow;
        try {
          const imported = runImportN8n(args.workflow, {
            ...(args.slug ? { slug: args.slug } : {}),
            ...(args.title ? { title: args.title } : {}),
            ...(args.connectProfileSlug ? { connectProfileSlug: args.connectProfileSlug } : {}),
            toolDescriptors,
          });
          return { ok: imported.ok, definition: imported.definition, report: imported.report };
        } catch (cause) {
          throw new McpControlPlaneError(
            'tool_error',
            cause instanceof Error ? cause.message : 'n8n_import_failed',
          );
        }
      },
      async saveDraft(orgId, args, callerAuth) {
        if (orgId !== identity.orgId || callerAuth.orgId !== identity.orgId || !canAuthor(identity)) {
          throw new McpControlPlaneError('forbidden', 'Forbidden');
        }
        const definition = args.definition;
        const secrets = scanRawSecrets(definition);
        if (secrets.length > 0) {
          return {
            ok: false,
            findings: secrets.map(finding => ({ ...finding, severity: 'error', rule: 'R10_NO_RAW_SECRETS' })),
          };
        }
        if (
          typeof definition.slug !== 'string' ||
          !slugPattern.test(definition.slug) ||
          !nonempty(definition.title) ||
          definition.title.length > 160 ||
          (definition.description !== undefined &&
            (typeof definition.description !== 'string' || definition.description.length > 1000))
        ) {
          throw new McpControlPlaneError('invalid_params', 'Flow definition requires valid slug and title');
        }
        const slug = definition.slug;
        const title = definition.title;
        const description = typeof definition.description === 'string' ? definition.description : null;
        const verSubflows = await loadExternalSubflowsForDefinitions(identity.orgId, [definition]);
        let outcome:
          | { readonly retryDiscovery: true }
          | { readonly kind: 'conflict' }
          | {
              readonly kind: 'ok';
              readonly created: boolean;
              readonly flowId: string;
              readonly flowVersionId: string;
              readonly versionNum: number;
              readonly contentSha256: string;
            } = { retryDiscovery: true };
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const resolvedVal = await resolveValidatorForDefinitions(
            identity.orgId,
            [definition, ...Object.values(verSubflows)],
            verSubflows,
          );
          if (!resolvedVal.ok) {
            const details = await parseErrorResponse(resolvedVal.errorResponse);
            throw new McpControlPlaneError(
              'tool_error',
              typeof details.error === 'string' ? details.error : 'connect_discovery_unavailable',
              details,
            );
          }
          const validation = resolvedVal.validator.validateFlow(definition);
          if (!validation.ok) return { ok: false, findings: validation.findings };
          const subflowCheck = validateExternalSubflows(resolvedVal.legacyPatternsValidator, verSubflows);
          if (!subflowCheck.ok) return { ok: false, findings: subflowCheck.findings };
          outcome = await withOrgTx(deps.pool, identity.orgId, async (client) => {
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
            assertCapturedGenerationsCurrent(resolvedVal.capturedGenerations);
            const existing = await client.query<FlowRow>(
              'SELECT id,slug,title,description,status,active_version_id FROM fl_flows WHERE slug=$1 FOR UPDATE',
              [slug],
            );
            assertCapturedGenerationsCurrent(resolvedVal.capturedGenerations);
            if (existing.rows[0] && args.createOnly === true) {
              return { kind: 'conflict' as const };
            }
            let flowId = existing.rows[0]?.id;
            let created = false;
            if (!flowId) {
              flowId = randomUUID();
              created = true;
              await client.query(
                `INSERT INTO fl_flows (id, org_id, slug, title, description, status) VALUES ($1,$2,$3,$4,$5,'draft')`,
                [flowId, identity.orgId, slug, title, description],
              );
              await recordAuditEvent(client, {
                orgId: identity.orgId,
                actorId: identity.actorId,
                actorRole: identity.orgRole ?? 'editor',
                action: 'flow.created',
                resourceType: 'flow',
                resourceId: slug,
                summary: `Created flow ${slug}`,
                metadata: { flow_id: flowId, via: 'mcp_control_plane' },
              });
            }
            const canonicalDefinition = canonicalizeExternalSubflowPins(definition);
            const inserted = await client.query<{ id: string; version_num: number; content_sha256: string }>(
              `INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,schema_pins_json,published_by)
               VALUES ($1,$2,$3,(SELECT COALESCE(MAX(version_num),0)+1 FROM fl_flow_versions WHERE flow_id=$3),$4,$5,$6,$7)
               RETURNING id,version_num,content_sha256`,
              [
                randomUUID(),
                identity.orgId,
                flowId,
                JSON.stringify(canonicalDefinition),
                sha256Hex(canonicalizeJson(canonicalDefinition)),
                '{}',
                identity.actorId,
              ],
            );
            const ver = inserted.rows[0]!;
            await recordAuditEvent(client, {
              orgId: identity.orgId,
              actorId: identity.actorId,
              actorRole: identity.orgRole ?? 'editor',
              action: 'flow.version_created',
              resourceType: 'flow_version',
              resourceId: ver.id,
              summary: `Created version for ${slug}`,
              metadata: { flow_slug: slug, content_sha256: ver.content_sha256, via: 'mcp_control_plane' },
            });
            assertCapturedGenerationsCurrent(resolvedVal.capturedGenerations);
            return {
              kind: 'ok' as const,
              created,
              flowId,
              flowVersionId: ver.id,
              versionNum: Number(ver.version_num),
              contentSha256: ver.content_sha256,
            };
          }).catch((err: unknown) => {
            if (err instanceof DiscoverySupersededError) return { retryDiscovery: true as const };
            throw err;
          });
          if ('retryDiscovery' in outcome) continue;
          break;
        }
        if ('retryDiscovery' in outcome) {
          throw new McpControlPlaneError('tool_error', 'connect_discovery_superseded');
        }
        if (outcome.kind === 'conflict') {
          throw new McpControlPlaneError('tool_error', 'slug_already_exists', { slug });
        }
        return {
          ok: true,
          created: outcome.created,
          flowId: outcome.flowId,
          slug,
          flowVersionId: outcome.flowVersionId,
          versionNum: outcome.versionNum,
          contentSha256: outcome.contentSha256,
        };
      },
      async testStep(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        return callInternalApi('POST', `/v1/flows/${encodeURIComponent(args.slug)}/test-step`, {
          nodeId: args.nodeId,
          ...(args.flowVersionId ? { flow_version_id: args.flowVersionId } : {}),
          ...(args.definition ? { definition: args.definition } : {}),
          ...(args.pinData ? { pinData: args.pinData } : {}),
          ...(args.triggerPayload !== undefined ? { triggerPayload: args.triggerPayload } : {}),
          ...(args.ignoreTargetPin !== undefined ? { ignoreTargetPin: args.ignoreTargetPin } : {}),
        });
      },
      async simulateFlow(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        return callInternalApi('POST', `/v1/flows/${encodeURIComponent(args.slug)}/simulate`, {
          ...(args.flowVersionId ? { flow_version_id: args.flowVersionId } : {}),
          ...(args.pinData ? { pinData: args.pinData } : {}),
          ...(args.triggerPayload !== undefined ? { triggerPayload: args.triggerPayload } : {}),
        });
      },
      async publishFlow(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        return callInternalApi('POST', `/v1/flows/${encodeURIComponent(args.slug)}/publish`, {
          flow_version_id: args.flowVersionId,
        });
      },
      async triggerRun(orgId, args, callerAuth) {
        if (orgId !== identity.orgId || callerAuth.orgId !== identity.orgId) {
          throw new McpControlPlaneError('forbidden', 'Forbidden');
        }
        const loaded = await withOrgTx(deps.pool, identity.orgId, async client => {
          const row = await client.query<{
            id: string;
            slug: string;
            status: string;
            active_version_id: string | null;
            definition_json: ObjectValue | null;
            version_created_at?: unknown;
            mcp_trigger_enabled: boolean;
          }>(
            `SELECT f.id, f.slug, f.status, f.active_version_id, v.definition_json, v.published_at AS version_created_at,
                    COALESCE(s.enabled, FALSE) AS mcp_trigger_enabled
             FROM fl_flows f
             LEFT JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id
             LEFT JOIN fl_trigger_subscriptions s ON s.org_id=f.org_id AND s.flow_id=f.id AND s.flow_version_id=f.active_version_id AND s.trigger_kind='mcp_tool' AND s.enabled=TRUE
             WHERE f.slug=$1`,
            [args.slug],
          );
          return row.rows[0] ?? null;
        });
        if (!loaded) throw new McpControlPlaneError('tool_error', 'not_found', { slug: args.slug });
        if (loaded.status !== 'active' || !loaded.active_version_id || !loaded.definition_json) {
          throw new McpControlPlaneError('tool_error', 'flow_not_active', { slug: args.slug });
        }
        const definition = loaded.definition_json;
        const trigger = object(definition.trigger) ? definition.trigger : null;
        const triggerType = trigger && typeof trigger.type === 'string' ? trigger.type : 'unknown';
        if (triggerType !== 'manual' && triggerType !== 'mcp_tool') {
          throw new McpControlPlaneError('tool_error', 'trigger_not_supported', { triggerType });
        }
        const payload = object(args.payload) ? args.payload : {};
        const checkTriggerPermission = (def: ObjectValue, desc: ReturnType<typeof flowToMcpToolDescriptor> | null): boolean => {
          const ann = desc?.annotations ?? deriveFlowToolAnnotations(def as FlowDefinition);
          return ann.readOnlyHint
            ? ['owner', 'admin', 'editor'].includes(callerAuth.orgRole) &&
              (callerAuth.scopes.includes('flows:read') || callerAuth.firstPartyProfileSession === true)
            : ['owner', 'admin'].includes(callerAuth.orgRole) &&
              (callerAuth.scopes.includes('flows:write') || callerAuth.firstPartyProfileSession === true);
        };
        let mcpDescriptor: ReturnType<typeof flowToMcpToolDescriptor> | null = null;
        if (triggerType === 'mcp_tool') {
          if (!loaded.mcp_trigger_enabled) {
            throw new McpControlPlaneError('tool_error', 'trigger_disabled', { slug: args.slug });
          }
          try {
            mcpDescriptor = flowToMcpToolDescriptor({
              flow: definition as FlowDefinition,
              published: true,
              enabled: true,
            });
          } catch {
            throw new McpControlPlaneError('tool_error', 'invalid_mcp_tool_descriptor', { slug: args.slug });
          }
        }
        if (args.idempotencyKey === undefined) {
          if (triggerType === 'mcp_tool' && mcpDescriptor && !matchesJsonSchema(payload, mcpDescriptor.inputSchema)) {
            throw new McpControlPlaneError('invalid_params', 'Payload does not match flow inputSchema');
          }
          if (!checkTriggerPermission(definition, mcpDescriptor)) {
            throw new McpControlPlaneError('forbidden', 'Forbidden');
          }
        }
        const keySuffix = args.idempotencyKey ?? randomUUID();
        const workflowId = `${identity.orgId}:${loaded.slug}:agent:${keySuffix}`;
        const triggerEventId = `agent:${keySuffix}`;
        const freshRunRecordId = randomUUID();
        const attemptRunId = `pending:${freshRunRecordId}`;
        const eventPayload: ObjectValue =
          triggerType === 'mcp_tool'
            ? {
                trigger: 'mcp_tool',
                toolName: mcpDescriptor?.name ?? mcpToolNameForFlow(definition) ?? loaded.slug,
                arguments: payload,
                actor: { subject: callerAuth.subject, orgRole: callerAuth.orgRole },
              }
            : {
                ...payload,
                trigger: 'manual',
                actor: { subject: callerAuth.subject, orgRole: callerAuth.orgRole },
              };
        const effectiveMode = args.mode ?? 'sync';
        const needsSyncValidationLease = effectiveMode === 'sync' && Boolean(deps.workflowStarter.startSyncWebhook);
        const person = personKey(payload);
        const lookupDuplicateWithValidation = (
          client: PoolClient,
          keySql: string,
          param: string,
          signal?: AbortSignal,
          deadlineMs?: number,
        ) => {
          if (signal?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs)) {
            return Promise.resolve({ rows: [] as ObjectValue[] });
          }
          return client.query<ObjectValue>(
            `SELECT r.*, f.slug AS flow_slug,
                    (SELECT k.value_json FROM fl_state_kv k
                     WHERE k.org_id = r.org_id
                       AND k.namespace = $2
                       AND k.key = r.id) AS sync_validation_marker
             FROM fl_runs r
             JOIN fl_flows f ON f.org_id = r.org_id AND f.id = r.flow_id
             WHERE ${keySql}`,
            [param, SYNC_OUTPUT_VALIDATION_NAMESPACE],
          );
        };
        const clearValidationLease = (client: PoolClient, id: string) =>
          client.query(
            "DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND (value_json->>'attempt_run_id' IS NULL OR value_json->>'attempt_run_id'=$3)",
            [SYNC_OUTPUT_VALIDATION_NAMESPACE, id, attemptRunId],
          );
        const isValidationInFlight = (row: ObjectValue, nowSec: number): boolean => {
          if (row.status !== 'succeeded' || !object(row.sync_validation_marker)) return false;
          if (row.sync_validation_marker.rejected === true) return false;
          const leaseUntil =
            typeof row.sync_validation_marker.lease_until === 'number' &&
            Number.isFinite(row.sync_validation_marker.lease_until)
              ? row.sync_validation_marker.lease_until
              : 0;
          return nowSec < leaseUntil;
        };
        const claim = await withCallbackCommitTx(identity.orgId, async client => {
          const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
          const inserted = await client.query<{
            id: string;
            prev_status: string | null;
            flow_id: string;
            flow_version_id: string;
            trigger_event_id: string | null;
            trigger_payload_json: unknown;
            person_key: string | null;
            cancel_on_withdrawal: boolean;
          }>(
            `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,started_at,lease_expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,to_timestamp($11::double precision),to_timestamp($11::double precision + 60))
             ON CONFLICT (org_id,workflow_id) DO UPDATE
               SET flow_id = CASE WHEN fl_runs.status = 'start_failed' THEN EXCLUDED.flow_id ELSE fl_runs.flow_id END,
                   flow_version_id = CASE WHEN fl_runs.status = 'start_failed' THEN EXCLUDED.flow_version_id ELSE fl_runs.flow_version_id END,
                   run_id = EXCLUDED.run_id,
                   status = 'pending',
                   trigger_event_id = CASE WHEN fl_runs.status = 'start_failed' THEN EXCLUDED.trigger_event_id ELSE fl_runs.trigger_event_id END,
                   trigger_payload_json = CASE WHEN fl_runs.status = 'start_failed' THEN EXCLUDED.trigger_payload_json ELSE fl_runs.trigger_payload_json END,
                   person_key = CASE WHEN fl_runs.status = 'start_failed' THEN EXCLUDED.person_key ELSE fl_runs.person_key END,
                   cancel_on_withdrawal = CASE WHEN fl_runs.status = 'start_failed' THEN EXCLUDED.cancel_on_withdrawal ELSE fl_runs.cancel_on_withdrawal END,
                   error_summary = CASE WHEN fl_runs.status = 'start_failed' THEN NULL ELSE 'uncertain_in_flight' END,
                   started_at = CASE WHEN fl_runs.status = 'start_failed' THEN EXCLUDED.started_at ELSE fl_runs.started_at END,
                   finished_at = NULL,
                   lease_expires_at = EXCLUDED.lease_expires_at
               WHERE fl_runs.flow_id = EXCLUDED.flow_id
                 AND fl_runs.trigger_event_id = EXCLUDED.trigger_event_id
                 AND fl_runs.trigger_payload_json->>'trigger' IN ('manual', 'mcp_tool')
                 AND (
                   fl_runs.status = 'start_failed'
                   OR (fl_runs.status = 'pending' AND fl_runs.error_summary IS DISTINCT FROM 'confirmed_started_unrecorded' AND COALESCE(fl_runs.lease_expires_at, fl_runs.started_at + interval '60 seconds') <= to_timestamp($11::double precision))
                   OR (fl_runs.status = 'timed_out' AND fl_runs.run_id LIKE 'pending:%' AND fl_runs.error_summary IS DISTINCT FROM 'confirmed_started_unrecorded')
                 )
             RETURNING id, OLD.status AS prev_status, flow_id, flow_version_id, trigger_event_id, trigger_payload_json, person_key, cancel_on_withdrawal`,
            [
              freshRunRecordId,
              identity.orgId,
              loaded.id,
              loaded.active_version_id,
              workflowId,
              attemptRunId,
              triggerEventId,
              JSON.stringify(eventPayload),
              person ?? null,
              cancelOnWithdrawal(definition),
              now,
            ],
          );
          if (!inserted.rows[0]) {
            const existing = await lookupDuplicateWithValidation(client, 'r.workflow_id=$1', workflowId);
            const dupRow = existing.rows[0] ?? null;
            if (dupRow) {
              const dupTriggerPayload = dupRow.trigger_payload_json;
              const dupHasValidTriggerTag =
                dupTriggerPayload === undefined ||
                (object(dupTriggerPayload) &&
                  (dupTriggerPayload.trigger === 'manual' || dupTriggerPayload.trigger === 'mcp_tool'));
              if (
                dupRow.flow_id !== loaded.id ||
                (typeof dupRow.trigger_event_id === 'string' && dupRow.trigger_event_id !== triggerEventId) ||
                !dupHasValidTriggerTag
              ) {
                throw new McpControlPlaneError('tool_error', 'conflicting_event_identity', { workflowId });
              }
            }
            let dupDef = definition;
            let dupDesc = mcpDescriptor;
            if (dupRow && typeof dupRow.flow_version_id === 'string' && dupRow.flow_version_id !== loaded.active_version_id) {
              const dupVer = await client.query<{ definition_json: ObjectValue }>(
                'SELECT definition_json FROM fl_flow_versions WHERE id=$1 AND flow_id=$2',
                [dupRow.flow_version_id, dupRow.flow_id],
              );
              if (!dupVer.rows[0] || !object(dupVer.rows[0].definition_json)) {
                throw new McpControlPlaneError('tool_error', 'flow_version_unavailable', { slug: args.slug });
              }
              dupDef = dupVer.rows[0].definition_json;
              const dupTrigType = object(dupDef.trigger) && typeof dupDef.trigger.type === 'string' ? dupDef.trigger.type : '';
              if (dupTrigType !== 'manual' && dupTrigType !== 'mcp_tool') {
                throw new McpControlPlaneError('tool_error', 'conflicting_event_identity', { workflowId });
              }
              if (dupTrigType === 'mcp_tool') {
                try {
                  dupDesc = flowToMcpToolDescriptor({ flow: dupDef as FlowDefinition, published: true, enabled: true });
                } catch {
                  dupDesc = null;
                }
              } else {
                dupDesc = null;
              }
            }
            if (!checkTriggerPermission(dupDef, dupDesc)) {
              throw new McpControlPlaneError('forbidden', 'Forbidden');
            }
            return { kind: 'duplicate' as const, run: dupRow };
          }
          const claimedRow = inserted.rows[0];
          const claimedId = claimedRow.id;
          const reclaimedUncertain =
            typeof claimedRow.prev_status === 'string' && claimedRow.prev_status !== 'start_failed';
          let effectiveDefinition = definition;
          let effectiveVersionId = loaded.active_version_id!;
          let effectiveVersionCreatedAt = loaded.version_created_at;
          let effectiveTriggerType = triggerType;
          let effectiveMcpDescriptor = mcpDescriptor;
          if (
            reclaimedUncertain &&
            typeof claimedRow.flow_version_id === 'string' &&
            claimedRow.flow_version_id !== loaded.active_version_id
          ) {
            const pinnedVer = await client.query<{ definition_json: ObjectValue; version_created_at?: unknown }>(
              'SELECT definition_json, published_at AS version_created_at FROM fl_flow_versions WHERE id=$1 AND flow_id=$2',
              [claimedRow.flow_version_id, claimedRow.flow_id],
            );
            if (!pinnedVer.rows[0] || !object(pinnedVer.rows[0].definition_json)) {
              throw new McpControlPlaneError('tool_error', 'flow_version_unavailable', { slug: args.slug });
            }
            effectiveDefinition = pinnedVer.rows[0].definition_json;
            effectiveVersionId = claimedRow.flow_version_id;
            effectiveVersionCreatedAt = pinnedVer.rows[0].version_created_at;
            effectiveTriggerType = object(effectiveDefinition.trigger) && typeof effectiveDefinition.trigger.type === 'string'
              ? effectiveDefinition.trigger.type
              : '';
            if (effectiveTriggerType !== 'manual' && effectiveTriggerType !== 'mcp_tool') {
              throw new McpControlPlaneError('tool_error', 'conflicting_event_identity', { workflowId });
            }
            if (effectiveTriggerType === 'mcp_tool') {
              try {
                effectiveMcpDescriptor = flowToMcpToolDescriptor({
                  flow: effectiveDefinition as FlowDefinition,
                  published: true,
                  enabled: true,
                });
              } catch {
                throw new McpControlPlaneError('tool_error', 'invalid_mcp_tool_descriptor', { slug: args.slug });
              }
            } else {
              effectiveMcpDescriptor = null;
            }
          }
          if (!checkTriggerPermission(effectiveDefinition, effectiveMcpDescriptor)) {
            throw new McpControlPlaneError('forbidden', 'Forbidden');
          }
          if (effectiveTriggerType === 'mcp_tool' && effectiveMcpDescriptor) {
            const candidateArgs = reclaimedUncertain
              ? (object(claimedRow.trigger_payload_json) && object(claimedRow.trigger_payload_json.arguments)
                  ? claimedRow.trigger_payload_json.arguments
                  : {})
              : payload;
            if (!matchesJsonSchema(candidateArgs, effectiveMcpDescriptor.inputSchema)) {
              throw new McpControlPlaneError('invalid_params', 'Payload does not match flow inputSchema');
            }
          }
          try {
            if (claimedRow.prev_status === 'timed_out') {
              await consumeQuota(client, identity.orgId, now, claimedId, false);
            } else if (claimedRow.prev_status !== 'pending') {
              await consumeQuota(client, identity.orgId, now, claimedId, true);
            }
          } catch (error) {
            if (error instanceof QuotaExceededError) quotaRef.error = error;
            throw error;
          }
          const leaseNow = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
          if (leaseNow > now) {
            await client.query(
              "UPDATE fl_runs SET lease_expires_at = to_timestamp($2::double precision + 60) WHERE id=$1 AND status='pending'",
              [claimedId, leaseNow],
            );
          }
          let effectiveModeForRun: 'sync' | 'async' = effectiveMode;
          if (reclaimedUncertain) {
            const existingVal = await client.query<{ value_json: unknown }>(
              'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2',
              [SYNC_OUTPUT_VALIDATION_NAMESPACE, claimedId],
            );
            if (existingVal.rows[0]) {
              if (!deps.workflowStarter.startSyncWebhook) {
                throw new McpControlPlaneError('tool_error', 'workflow_start_uncertain', {
                  workflowId,
                  runRecordId: claimedId,
                });
              }
              effectiveModeForRun = 'sync';
              await client.query(
                `UPDATE fl_state_kv
                 SET value_json=$3, expires_at=NULL, updated_at=now()
                 WHERE namespace=$1 AND key=$2`,
                [
                  SYNC_OUTPUT_VALIDATION_NAMESPACE,
                  claimedId,
                  JSON.stringify({ pending: true, lease_until: leaseNow + 60, attempt_run_id: attemptRunId }),
                ],
              );
            } else if (!deps.workflowStarter.startSyncWebhook) {
              const origTriggerAudit = await client.query<{ mode: string | null }>(
                `SELECT metadata_json->>'mode' AS mode
                 FROM fl_audit_log
                 WHERE action='run.triggered_by_agent'
                   AND resource_type='run'
                   AND resource_id=$1
                 ORDER BY created_at ASC
                 LIMIT 1`,
                [claimedId],
              );
              effectiveModeForRun = origTriggerAudit.rows[0]?.mode === 'sync' ? 'sync' : 'async';
            } else {
              effectiveModeForRun = 'async';
            }
          } else if (needsSyncValidationLease) {
            await client.query(
              `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
               VALUES ($1,$2,$3,$4,NULL)
               ON CONFLICT (org_id,namespace,key) DO UPDATE
                 SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()`,
              [
                identity.orgId,
                SYNC_OUTPUT_VALIDATION_NAMESPACE,
                claimedId,
                JSON.stringify({ pending: true, lease_until: leaseNow + 60, attempt_run_id: attemptRunId }),
              ],
            );
          }
          await recordAuditEvent(client, {
            orgId: identity.orgId,
            actorId: identity.actorId,
            actorRole: identity.orgRole ?? 'editor',
            action: 'run.triggered_by_agent',
            resourceType: 'run',
            resourceId: claimedId,
            summary: `Triggered ${loaded.slug} via MCP control plane`,
            metadata: {
              flow_slug: loaded.slug,
              mode: effectiveModeForRun,
              has_idempotency_key: args.idempotencyKey !== undefined,
            },
          });
          const subflows = await resolveSubflowSnapshots(client, effectiveDefinition);
          const strictMarker = await hasStrictHttpV1Marker(client, effectiveVersionId);
          return {
            kind: 'claimed' as const,
            runRecordId: claimedId,
            flowVersionId: effectiveVersionId,
            definition: effectiveDefinition,
            versionCreatedAt: effectiveVersionCreatedAt,
            triggerType: effectiveTriggerType,
            mcpDescriptor: effectiveMcpDescriptor,
            effectiveMode: effectiveModeForRun,
            triggerEventId: typeof claimedRow.trigger_event_id === 'string' ? claimedRow.trigger_event_id : triggerEventId,
            eventPayload: object(claimedRow.trigger_payload_json) ? claimedRow.trigger_payload_json : eventPayload,
            personKey: typeof claimedRow.person_key === 'string' ? claimedRow.person_key : undefined,
            cancelOnWithdrawal: typeof claimedRow.cancel_on_withdrawal === 'boolean' ? claimedRow.cancel_on_withdrawal : cancelOnWithdrawal(effectiveDefinition),
            subflows,
            strictMarker,
          };
        });
        if (claim.kind === 'duplicate') {
          if (!claim.run) throw new McpControlPlaneError('tool_error', 'duplicate_run_unavailable');
          let dupRun = claim.run;
          const dupId = String(dupRun.id);
          const dupWaitMs = Math.trunc(clampFinite(args.waitTimeoutMs, 5_000, 100, 15_000));
          const dupDeadline = Date.now() + dupWaitMs;
          if (abortSignal?.aborted) {
            throw new McpControlPlaneError('tool_error', 'request_aborted');
          }
          const nowInit = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
          if (isValidationInFlight(dupRun, nowInit)) {
            let valWake: (() => void) | null = null;
            const onValWake = () => {
              if (valWake) {
                const fn = valWake;
                valWake = null;
                fn();
              }
            };
            const unsubVal = subscribeRunUpdate(identity.orgId, dupId, onValWake);
            abortSignal?.addEventListener('abort', onValWake, { once: true });
            try {
              while (!abortSignal?.aborted && Date.now() < dupDeadline) {
                const nowLoop = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
                if (!isValidationInFlight(dupRun, nowLoop)) break;
                const remaining = dupDeadline - Date.now();
                if (remaining <= 0) break;
                await new Promise<void>(resolve => {
                  let timer: ReturnType<typeof setTimeout> | null = null;
                  const done = () => {
                    if (timer !== null) {
                      clearTimeout(timer);
                      timer = null;
                    }
                    if (valWake === done) valWake = null;
                    resolve();
                  };
                  valWake = done;
                  if (abortSignal?.aborted) {
                    done();
                    return;
                  }
                  timer = setTimeout(done, Math.min(50, remaining));
                });
                if (abortSignal?.aborted) {
                  throw new McpControlPlaneError('tool_error', 'request_aborted');
                }
                if (Date.now() >= dupDeadline) break;
                const refreshedRace = await raceDeadlineOrAbort(
                  withOrgTx(deps.pool, identity.orgId, client =>
                    lookupDuplicateWithValidation(client, 'r.id=$1', dupId, abortSignal, dupDeadline),
                  ),
                  dupDeadline,
                  abortSignal,
                );
                if (refreshedRace.kind === 'aborted') {
                  throw new McpControlPlaneError('tool_error', 'request_aborted');
                }
                if (refreshedRace.kind === 'timeout') break;
                if (refreshedRace.value.rows[0]) dupRun = refreshedRace.value.rows[0];
              }
            } finally {
              unsubVal();
              abortSignal?.removeEventListener('abort', onValWake);
            }
          }
          if (abortSignal?.aborted) {
            throw new McpControlPlaneError('tool_error', 'request_aborted');
          }
          const maskedDup = applySyncValidationMask(dupRun, deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
          const dupStatus = typeof maskedDup.status === 'string' ? maskedDup.status : 'running';
          const dupUncertainPending =
            dupStatus === 'pending' && dupRun.error_summary !== 'confirmed_started_unrecorded';
          if (dupUncertainPending) {
            throw new McpControlPlaneError('tool_error', 'workflow_start_uncertain', {
              workflowId: String(maskedDup.workflow_id),
              runId: dupId,
              runRecordId: dupId,
              deduplicated: true,
              status: 'pending',
            });
          }
          const dupFailed = ['failed', 'cancelled', 'timed_out', 'start_failed'].includes(dupStatus);
          const rawDupRunId = typeof maskedDup.run_id === 'string' ? maskedDup.run_id : dupId;
          const stableRunId = rawDupRunId.startsWith('pending:') ? dupId : rawDupRunId;
          let steps: ObjectValue[] = [];
          if (Date.now() < dupDeadline) {
            const stepsRace = await raceDeadlineOrAbort(
              loadBudgetedRunSteps(identity.orgId, dupId, abortSignal, dupDeadline),
              dupDeadline,
              abortSignal,
            );
            if (stepsRace.kind === 'aborted' || abortSignal?.aborted) {
              throw new McpControlPlaneError('tool_error', 'request_aborted');
            }
            if (stepsRace.kind === 'value') {
              steps = stepsRace.value ?? [];
            }
          }
          const sanitizedDup = sanitizeSseRun(maskedDup);
          if (typeof sanitizedDup.run_id === 'string' && sanitizedDup.run_id.startsWith('pending:')) {
            sanitizedDup.run_id = dupId;
          }
          return {
            ok: !dupFailed,
            deduplicated: true,
            workflowId: String(maskedDup.workflow_id),
            runId: stableRunId,
            runRecordId: dupId,
            status: dupStatus,
            run: sanitizedDup,
            steps,
            ...(dupStatus === 'waiting_approval' ? { pendingApproval: true, pollTool: 'archway_flows_get_run' } : {}),
            ...(!TERMINAL_RUN_STATUSES.has(dupStatus) && dupStatus !== 'waiting_approval'
              ? { asyncAccepted: true, pollTool: 'archway_flows_get_run' }
              : {}),
          };
        }
        const runRecordId = claim.runRecordId;
        const request: StartWorkflowRequest = {
          workflowId,
          orgId: identity.orgId,
          flowId: loaded.id,
          flowSlug: loaded.slug,
          flowVersionId: claim.flowVersionId,
          runRecordId,
          definition: claim.definition,
          ...(Object.keys(claim.subflows).length > 0 ? { subflows: claim.subflows } : {}),
          triggerEventId: claim.triggerEventId,
          event: claim.eventPayload,
          ...(claim.personKey ? { personKey: claim.personKey } : {}),
          cancelOnWithdrawal: claim.cancelOnWithdrawal,
          strictHttpV1: resolveStrictHttpV1(claim.definition, claim.subflows, claim.versionCreatedAt, claim.strictMarker),
        };
        const effectiveOutputDescriptor = claim.mcpDescriptor;
        const requiresSyncOutputSchema =
          claim.triggerType === 'mcp_tool' && effectiveOutputDescriptor?.outputSchema !== undefined;
        const runMode = claim.effectiveMode;
        if (runMode === 'sync' && deps.workflowStarter.startSyncWebhook) {
          let keepValidationMarker = false;
          let leaseCleared = false;
          try {
            const startSync = deps.workflowStarter.startSyncWebhook.bind(deps.workflowStarter);
            const syncRequest = {
              ...request,
              ...(args.waitTimeoutMs !== undefined ? { timeoutMs: args.waitTimeoutMs } : {}),
            };
            const syncOutcome = await raceSyncWithApprovalWatch(identity.orgId, runRecordId, () => startSync(syncRequest));
            if (syncOutcome.kind === 'waiting_approval') {
              keepValidationMarker = true;
              const watchOutcome = await withCallbackCommitTx(identity.orgId, async client => {
                const ownership = await isSyncAttemptOwnerInTx(client, runRecordId, attemptRunId);
                if (!ownership.owned) {
                  const row = (await lookupRun(client, runRecordId)).rows[0] as ObjectValue | undefined;
                  return { row: row ?? syncOutcome.row, preservedIncompleteMarker: true, failedIncomplete: false, superseded: true };
                }
                const lockedStatus = ownership.lockedStatus;
                let preservedIncompleteMarker = false;
                let failedIncomplete = false;
                if (lockedStatus === 'succeeded') {
                  await client.query(
                    "UPDATE fl_runs SET status='failed',error_summary='output_validation_incomplete',finished_at=COALESCE(finished_at,now()),lease_expires_at=NULL WHERE id=$1 AND status='succeeded'",
                    [runRecordId],
                  );
                  await clearValidationLease(client, runRecordId);
                  failedIncomplete = true;
                } else if (lockedStatus === 'failed' || lockedStatus === 'cancelled') {
                  await clearValidationLease(client, runRecordId);
                } else if (
                  !requiresSyncOutputSchema &&
                  (lockedStatus === 'waiting_approval' ||
                    lockedStatus === 'running' ||
                    lockedStatus === 'waiting' ||
                    lockedStatus === 'queued')
                ) {
                  await clearValidationLease(client, runRecordId);
                } else {
                  await markValidationIncompleteForAttempt(client, identity.orgId, runRecordId, attemptRunId);
                  preservedIncompleteMarker = true;
                }
                const row = (await lookupRun(client, runRecordId)).rows[0] as ObjectValue | undefined;
                const enq = await safeEnqueueAgentCallbacksInTx(client, identity.orgId, [runRecordId], callbackNowSec());
                if (enq > 0) queueDrainOnCommit(client, identity.orgId);
                return { row: row ?? syncOutcome.row, preservedIncompleteMarker, failedIncomplete, superseded: false };
              });
              leaseCleared = !watchOutcome.preservedIncompleteMarker;
              keepValidationMarker = watchOutcome.preservedIncompleteMarker;
              if (watchOutcome.superseded) {
                throw new McpControlPlaneError('tool_error', 'workflow_start_uncertain', { workflowId, runRecordId });
              }
              notifyRunUpdate(identity.orgId, runRecordId);
              const persistedRunId =
                typeof watchOutcome.row.run_id === 'string' && !watchOutcome.row.run_id.startsWith('pending:')
                  ? watchOutcome.row.run_id
                  : runRecordId;
              if (watchOutcome.failedIncomplete) {
                throw new McpControlPlaneError('tool_error', 'Flow output was rejected.', {
                  workflowId,
                  runId: persistedRunId,
                  runRecordId,
                  status: 'failed',
                });
              }
              const watchStatus =
                typeof watchOutcome.row.status === 'string' ? watchOutcome.row.status : 'waiting_approval';
              const steps = (await loadBudgetedRunSteps(identity.orgId, runRecordId)) ?? [];
              const watchIsApproval = watchStatus === 'waiting_approval';
              const watchIsCompleted = TERMINAL_RUN_STATUSES.has(watchStatus);
              const watchIsAsyncResumed =
                watchStatus === 'running' || watchStatus === 'waiting' || watchStatus === 'queued';
              const watchIsFailed = ['failed', 'cancelled', 'timed_out', 'start_failed'].includes(watchStatus);
              return {
                ok: !watchIsFailed && (watchIsApproval || watchIsAsyncResumed || watchIsCompleted),
                mode: 'sync',
                workflowId,
                runId: persistedRunId,
                runRecordId,
                status: watchStatus,
                ...(watchIsCompleted ? { completed: true } : {}),
                ...(watchIsApproval ? { pendingApproval: true, pollTool: 'archway_flows_get_run' } : {}),
                ...(watchIsAsyncResumed ? { asyncAccepted: true, pollTool: 'archway_flows_get_run' } : {}),
                run: sanitizeSseRun(watchOutcome.row),
                steps,
              };
            }
            if (syncOutcome.kind === 'error') {
              const error = syncOutcome.error;
              if (isConfirmedNotStarted(error)) {
                const transitioned = await withCallbackCommitTx(identity.orgId, async client => {
                  const ok = await markRunStartFailedAndRefund(client, identity.orgId, runRecordId, attemptRunId, 'Agent flow start failed', deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
                  if (ok) {
                    await clearValidationLease(client, runRecordId);
                  } else {
                    await markRunUncertainStart(client, runRecordId, attemptRunId);
                  }
                  return ok;
                });
                if (transitioned) {
                  leaseCleared = true;
                  notifyRunUpdate(identity.orgId, runRecordId);
                  throw new McpControlPlaneError('tool_error', 'workflow_start_failed');
                }
                keepValidationMarker = true;
                notifyRunUpdate(identity.orgId, runRecordId);
                throw new McpControlPlaneError('tool_error', 'workflow_start_uncertain');
              }
              if (isConfirmedStarted(error)) {
                const bridgeStatus = error instanceof WorkflowBridgeError ? error.status : undefined;
                const bridgeOutputRejected = error instanceof WorkflowBridgeError && error.outputRejected === true;
                keepValidationMarker = true;
                const reconciledOutcome = await withCallbackCommitTx(identity.orgId, async client => {
                  const ownership = await isSyncAttemptOwnerInTx(client, runRecordId, attemptRunId);
                  if (!ownership.owned) {
                    const row = (await lookupRun(client, runRecordId)).rows[0] as ObjectValue | undefined;
                    return { row, preservedIncompleteMarker: true, superseded: true };
                  }
                  const lockedStatus = ownership.lockedStatus;
                  let preservedIncompleteMarker = false;
                  if (bridgeStatus === 422) {
                    await client.query(
                      "UPDATE fl_runs SET status='failed',error_summary=$2,finished_at=COALESCE(finished_at,now()),lease_expires_at=NULL WHERE id=$1 AND status NOT IN ('failed','cancelled','waiting_approval')",
                      [runRecordId, bridgeOutputRejected ? 'output_rejected' : 'workflow_execution_failed'],
                    );
                    if (lockedStatus === 'waiting_approval' && requiresSyncOutputSchema) {
                      await markValidationIncompleteForAttempt(client, identity.orgId, runRecordId, attemptRunId);
                      preservedIncompleteMarker = true;
                    } else {
                      await clearValidationLease(client, runRecordId);
                    }
                  } else {
                    if (lockedStatus === 'pending') {
                      await markRunConfirmedStartedUnrecorded(client, runRecordId, attemptRunId);
                    }
                    if (lockedStatus === 'succeeded') {
                      await client.query(
                        "UPDATE fl_runs SET status='failed',error_summary='output_validation_incomplete',finished_at=COALESCE(finished_at,now()),lease_expires_at=NULL WHERE id=$1 AND status='succeeded'",
                        [runRecordId],
                      );
                      await clearValidationLease(client, runRecordId);
                    } else if (lockedStatus === 'failed' || lockedStatus === 'cancelled') {
                      await clearValidationLease(client, runRecordId);
                    } else if (
                      !requiresSyncOutputSchema &&
                      (lockedStatus === 'waiting_approval' ||
                        (bridgeStatus === 504 && (lockedStatus === 'running' || lockedStatus === 'pending')))
                    ) {
                      await clearValidationLease(client, runRecordId);
                    } else {
                      await markValidationIncompleteForAttempt(client, identity.orgId, runRecordId, attemptRunId);
                      preservedIncompleteMarker = true;
                    }
                  }
                  const row = (await lookupRun(client, runRecordId)).rows[0] as ObjectValue | undefined;
                  const enq = await safeEnqueueAgentCallbacksInTx(client, identity.orgId, [runRecordId], callbackNowSec());
                  if (enq > 0) queueDrainOnCommit(client, identity.orgId);
                  return { row, preservedIncompleteMarker, superseded: false };
                });
                const reconciled = reconciledOutcome.row;
                leaseCleared = !reconciledOutcome.preservedIncompleteMarker;
                keepValidationMarker = reconciledOutcome.preservedIncompleteMarker;
                if (reconciledOutcome.superseded) {
                  throw new McpControlPlaneError('tool_error', 'workflow_start_uncertain', { workflowId, runRecordId });
                }
                notifyRunUpdate(identity.orgId, runRecordId);
                if (reconciled) {
                  const persistedStatus = typeof reconciled.status === 'string' ? reconciled.status : 'running';
                  const persistedRunId =
                    typeof reconciled.run_id === 'string' && !reconciled.run_id.startsWith('pending:')
                      ? reconciled.run_id
                      : runRecordId;
                  const steps = (await loadBudgetedRunSteps(identity.orgId, runRecordId)) ?? [];
                  const isPendingApproval = persistedStatus === 'waiting_approval';
                  const isCompleted = TERMINAL_RUN_STATUSES.has(persistedStatus);
                  const isFailed = ['failed', 'cancelled', 'timed_out', 'start_failed'].includes(persistedStatus);
                  if (isPendingApproval || isCompleted) {
                    return {
                      ok: !isFailed,
                      mode: 'sync',
                      workflowId,
                      runId: persistedRunId,
                      runRecordId,
                      status: persistedStatus,
                      completed: isCompleted,
                      pendingApproval: isPendingApproval,
                      timedOut: false,
                      run: sanitizeSseRun(reconciled),
                      steps,
                      ...(isPendingApproval ? { pollTool: 'archway_flows_get_run' } : {}),
                    };
                  }
                  if (bridgeStatus === 504) {
                    return {
                      ok: true,
                      mode: 'sync',
                      workflowId,
                      runId: persistedRunId,
                      runRecordId,
                      status: persistedStatus,
                      completed: false,
                      pendingApproval: false,
                      timedOut: true,
                      asyncAccepted: true,
                      pollTool: 'archway_flows_get_run',
                      run: sanitizeSseRun(reconciled),
                      steps,
                    };
                  }
                  throw new McpControlPlaneError('tool_error', 'workflow_sync_failed', {
                    workflowId,
                    runId: persistedRunId,
                    runRecordId,
                    status: persistedStatus,
                    ...(bridgeStatus !== undefined ? { bridgeStatus } : {}),
                  });
                }
              } else {
                keepValidationMarker = true;
                await withOrgTx(deps.pool, identity.orgId, async client => {
                  await markRunUncertainStart(client, runRecordId, attemptRunId);
                }).catch(() => {});
                notifyRunUpdate(identity.orgId, runRecordId);
              }
              throw new McpControlPlaneError('tool_error', 'workflow_start_uncertain');
            }
            const syncRes = syncOutcome.result;
            const runId = nonempty(syncRes.runId) ? syncRes.runId : runRecordId;
            const status = normalizedRunStatus(syncRes.runStatus);
            const output = syncRes.output !== undefined ? syncRes.output : syncRes.body;
            const outputRejected =
              scanRawSecrets(output).length > 0 ||
              (requiresSyncOutputSchema &&
                ['succeeded', 'completed'].includes(status) &&
                !matchesJsonSchema(output, effectiveOutputDescriptor!.outputSchema!));
            const syncOutputValidated = !outputRejected && ['succeeded', 'completed'].includes(status);
            if (!syncOutputValidated) keepValidationMarker = true;
            let earlyReturnMarkedIncomplete = false;
            let earlyReturnFailedIncomplete = false;
            let reconciledTerminalStatus: 'failed' | 'cancelled' | 'timed_out' | 'start_failed' | undefined;
            let staleAttemptSuperseded = false;
            try {
              await withCallbackCommitTx(identity.orgId, async client => {
                if (outputRejected) {
                  const ownership = await isSyncAttemptOwnerInTx(client, runRecordId, attemptRunId);
                  if (!ownership.owned) {
                    staleAttemptSuperseded = true;
                    earlyReturnMarkedIncomplete = true;
                    return;
                  }
                  await client.query(
                    "UPDATE fl_runs SET run_id=COALESCE($2,run_id),status='failed',error_summary='output_rejected',finished_at=now(),lease_expires_at=NULL WHERE id=$1 AND status NOT IN ('failed','cancelled','timed_out','start_failed')",
                    [runRecordId, runId],
                  );
                  await clearValidationLease(client, runRecordId);
                } else if (!syncOutputValidated) {
                  const ownership = await isSyncAttemptOwnerInTx(client, runRecordId, attemptRunId);
                  if (!ownership.owned) {
                    staleAttemptSuperseded = true;
                    earlyReturnMarkedIncomplete = true;
                    return;
                  }
                  const lockedStatus = ownership.lockedStatus;
                  if (lockedStatus === 'succeeded') {
                    await client.query(
                      "UPDATE fl_runs SET run_id=COALESCE($2,run_id),status='failed',error_summary='output_validation_incomplete',finished_at=COALESCE(finished_at,now()),lease_expires_at=NULL WHERE id=$1 AND status='succeeded'",
                      [runRecordId, runId],
                    );
                    await clearValidationLease(client, runRecordId);
                    earlyReturnFailedIncomplete = true;
                  } else {
                    const updated = await client.query<{ status: string; prev_status: string | null }>(
                      "UPDATE fl_runs SET run_id=COALESCE($2,run_id),status=CASE WHEN status='pending' OR status='timed_out' THEN $3 ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN (status='pending' OR status='timed_out') AND $3 IN ('succeeded','failed','cancelled','timed_out') THEN now() WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$4 OR (run_id LIKE 'pending:%' AND status='timed_out')) RETURNING status, OLD.status AS prev_status",
                      [runRecordId, runId, status, attemptRunId],
                    );
                    if (updated.rows[0]?.status === 'waiting_approval' && updated.rows[0]?.prev_status !== 'waiting_approval') {
                      await stampRunApprovalEnteredInTx(client, identity.orgId, runRecordId);
                    }
                    const postStatus = updated.rows[0]?.status ?? lockedStatus;
                    if (postStatus === 'failed' || postStatus === 'cancelled') {
                      reconciledTerminalStatus = postStatus;
                      await clearValidationLease(client, runRecordId);
                    } else if (
                      !requiresSyncOutputSchema &&
                      (status === 'running' || status === 'waiting_approval') &&
                      (postStatus === 'running' || postStatus === 'waiting_approval')
                    ) {
                      await clearValidationLease(client, runRecordId);
                    } else {
                      await markValidationIncompleteForAttempt(client, identity.orgId, runRecordId, attemptRunId);
                      earlyReturnMarkedIncomplete = true;
                    }
                  }
                } else {
                  const reconciled = await reconcileSyncRunSuccessInTx(
                    client,
                    runRecordId,
                    runId,
                    status,
                    attemptRunId,
                    clearValidationLease,
                  );
                  if (reconciled.superseded) {
                    staleAttemptSuperseded = true;
                    earlyReturnMarkedIncomplete = true;
                    return;
                  }
                  if (reconciled.reconciledTerminalStatus) reconciledTerminalStatus = reconciled.reconciledTerminalStatus;
                  if (reconciled.earlyReturnFailedIncomplete) earlyReturnFailedIncomplete = true;
                }
                const enq = await safeEnqueueAgentCallbacksInTx(client, identity.orgId, [runRecordId], callbackNowSec());
                if (enq > 0) queueDrainOnCommit(client, identity.orgId);
              });
              leaseCleared = !earlyReturnMarkedIncomplete;
              keepValidationMarker = earlyReturnMarkedIncomplete;
              if (!staleAttemptSuperseded) {
                notifyRunUpdate(identity.orgId, runRecordId);
              }
            } catch {
              keepValidationMarker = true;
              if (outputRejected) {
                await withOrgTx(deps.pool, identity.orgId, client =>
                  client.query(
                    `UPDATE fl_state_kv SET value_json='{"rejected":true}'::jsonb,expires_at=NULL,updated_at=now() WHERE namespace=$1 AND key=$2 AND (value_json->>'attempt_run_id' IS NULL OR value_json->>'attempt_run_id'=$3)`,
                    [SYNC_OUTPUT_VALIDATION_NAMESPACE, runRecordId, attemptRunId],
                  ),
                ).catch(() => {});
              } else if (!syncOutputValidated) {
                await withOrgTx(deps.pool, identity.orgId, client =>
                  markValidationIncompleteForAttempt(client, identity.orgId, runRecordId, attemptRunId),
                ).catch(() => {});
              } else {
                await withOrgTx(deps.pool, identity.orgId, client =>
                  markRunConfirmedStartedUnrecorded(client, runRecordId, attemptRunId),
                ).catch(() => {});
              }
              notifyRunUpdate(identity.orgId, runRecordId, { enqueue: true });
              throw new McpControlPlaneError('tool_error', 'run_persistence_failed');
            }
            if (staleAttemptSuperseded) {
              throw new McpControlPlaneError('tool_error', 'workflow_start_uncertain', {
                workflowId,
                runRecordId,
              });
            }
            if (outputRejected || earlyReturnFailedIncomplete) {
              throw new McpControlPlaneError('tool_error', 'Flow output was rejected.', {
                workflowId,
                runId,
                runRecordId,
                status: 'failed',
              });
            }
            const responseStatus = reconciledTerminalStatus ?? status;
            const includeOutput =
              !reconciledTerminalStatus &&
              (syncOutputValidated ||
                !requiresSyncOutputSchema ||
                matchesJsonSchema(output, effectiveOutputDescriptor!.outputSchema!));
            return {
              ok: !['failed', 'cancelled', 'timed_out', 'start_failed'].includes(responseStatus),
              mode: 'sync',
              workflowId,
              runId,
              runRecordId,
              status: responseStatus,
              ...(includeOutput ? { output } : {}),
              ...(responseStatus === 'waiting_approval' ? { pendingApproval: true, pollTool: 'archway_flows_get_run' } : {}),
              ...(responseStatus === 'running' ? { asyncAccepted: true, pollTool: 'archway_flows_get_run' } : {}),
            };
          } finally {
            if (!leaseCleared && !keepValidationMarker) {
              await withOrgTx(deps.pool, identity.orgId, client => clearValidationLease(client, runRecordId)).catch(() => {});
              notifyRunUpdate(identity.orgId, runRecordId, { enqueue: true });
            }
          }
        }
        let started: StartWorkflowResult;
        try {
          started = await deps.workflowStarter.startWorkflow(request);
          if (started.workflowId !== workflowId || !nonempty(started.runId)) throw new Error('Invalid workflow starter result');
        } catch (error) {
          if (isWorkflowAlreadyExistsError(error)) {
            const existingRunId = error !== null && typeof error === 'object' && 'runId' in error && nonempty(error.runId) ? error.runId : null;
            try {
              const reconciledStatus = await withOrgTx(deps.pool, identity.orgId, async client => {
                if (existingRunId) {
                  await markRunStartedInTx(client, runRecordId, existingRunId, attemptRunId);
                } else {
                  await markRunConfirmedStartedUnrecorded(client, runRecordId, attemptRunId);
                }
                const row = (await lookupRunWithValidation(client, runRecordId)).rows[0];
                const masked = row ? applySyncValidationMask(row, deps.nowSec?.() ?? Math.floor(Date.now() / 1000)) : null;
                return typeof masked?.status === 'string' ? masked.status : 'running';
              });
              const failed = ['failed', 'cancelled', 'timed_out', 'start_failed'].includes(reconciledStatus);
              return {
                ok: !failed,
                deduplicated: true,
                mode: effectiveMode,
                workflowId,
                runId: existingRunId ?? runRecordId,
                runRecordId,
                status: reconciledStatus,
                ...(reconciledStatus === 'waiting_approval' ? { pendingApproval: true, pollTool: 'archway_flows_get_run' } : {}),
                ...(!TERMINAL_RUN_STATUSES.has(reconciledStatus) && reconciledStatus !== 'waiting_approval'
                  ? { asyncAccepted: true, pollTool: 'archway_flows_get_run' }
                  : {}),
              };
            } catch {
              throw new McpControlPlaneError('tool_error', 'run_persistence_failed');
            }
          }
          if (isConfirmedNotStarted(error)) {
            const transitioned = await withCallbackCommitTx(identity.orgId, async client => {
              const ok = await markRunStartFailedAndRefund(client, identity.orgId, runRecordId, attemptRunId, 'Agent flow start failed', deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
              if (!ok) await markRunUncertainStart(client, runRecordId, attemptRunId);
              return ok;
            });
            if (transitioned) {
              throw new McpControlPlaneError('tool_error', 'workflow_start_failed');
            }
            throw new McpControlPlaneError('tool_error', 'workflow_start_uncertain');
          }
          if (isConfirmedStarted(error)) {
            await withOrgTx(deps.pool, identity.orgId, client => markRunConfirmedStartedUnrecorded(client, runRecordId, attemptRunId));
          } else {
            await withOrgTx(deps.pool, identity.orgId, client => markRunUncertainStart(client, runRecordId, attemptRunId));
          }
          throw new McpControlPlaneError('tool_error', 'workflow_start_uncertain');
        }
        let persistedAfterStartStatus = 'running';
        try {
          persistedAfterStartStatus = await withOrgTx(deps.pool, identity.orgId, async client => {
            await markRunStartedInTx(client, runRecordId, started.runId, attemptRunId);
            const row = (await lookupRunWithValidation(client, runRecordId)).rows[0];
            const masked = row ? applySyncValidationMask(row, deps.nowSec?.() ?? Math.floor(Date.now() / 1000)) : null;
            return typeof masked?.status === 'string' ? masked.status : 'running';
          });
        } catch {
          await withOrgTx(deps.pool, identity.orgId, client => markRunConfirmedStartedUnrecorded(client, runRecordId, attemptRunId)).catch(() => {});
          throw new McpControlPlaneError('tool_error', 'run_persistence_failed');
        }
        if (started.alreadyExists) {
          const failed = ['failed', 'cancelled', 'timed_out', 'start_failed'].includes(persistedAfterStartStatus);
          return {
            ok: !failed,
            deduplicated: true,
            mode: runMode,
            workflowId: started.workflowId,
            runId: started.runId,
            runRecordId,
            status: persistedAfterStartStatus,
            ...(persistedAfterStartStatus === 'waiting_approval' ? { pendingApproval: true, pollTool: 'archway_flows_get_run' } : {}),
            ...(!TERMINAL_RUN_STATUSES.has(persistedAfterStartStatus) && persistedAfterStartStatus !== 'waiting_approval'
              ? { asyncAccepted: true, pollTool: 'archway_flows_get_run' }
              : {}),
          };
        }
        if (runMode === 'async') {
          const failed = ['failed', 'cancelled', 'timed_out', 'start_failed'].includes(persistedAfterStartStatus);
          return {
            ok: !failed,
            mode: 'async',
            ...(!TERMINAL_RUN_STATUSES.has(persistedAfterStartStatus) && persistedAfterStartStatus !== 'waiting_approval'
              ? { asyncAccepted: true, pollTool: 'archway_flows_get_run' }
              : {}),
            ...(persistedAfterStartStatus === 'waiting_approval' ? { pendingApproval: true, pollTool: 'archway_flows_get_run' } : {}),
            workflowId: started.workflowId,
            runId: started.runId,
            runRecordId,
            status: persistedAfterStartStatus,
          };
        }
        try {
          const waited = await waitForRunCompletion(identity.orgId, runRecordId, args.waitTimeoutMs ?? 5_000, abortSignal);
          const runObj = object(waited.run) ? waited.run : null;
          const runStatus = runObj && typeof runObj.status === 'string' ? runObj.status : 'running';
          return {
            ...waited,
            ok: !['failed', 'cancelled', 'timed_out', 'start_failed'].includes(runStatus),
            mode: 'sync',
            workflowId: started.workflowId,
            runId: started.runId,
            runRecordId,
            status: runStatus,
            ...(waited.timedOut === true ? { asyncAccepted: true, pollTool: 'archway_flows_get_run' } : {}),
          };
        } catch (cause) {
          if (
            cause instanceof McpControlPlaneError &&
            (cause.message === 'too_many_concurrent_waits' || cause.message === 'request_aborted')
          ) {
            return {
              ok: true,
              mode: 'sync',
              asyncAccepted: true,
              workflowId: started.workflowId,
              runId: started.runId,
              runRecordId,
              status: 'running',
              pollTool: 'archway_flows_get_run',
            };
          }
          throw cause;
        }
      },
      async listRuns(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        const rows = await listRunsWithValidation(identity.orgId, {
          flowSlug: args.flowSlug ?? null,
          status: args.status ?? null,
          limit: args.limit ?? 50,
        });
        const runs = rows.map(sanitizeSseRun);
        return { ok: true, count: runs.length, runs };
      },
      async getRun(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        const found = await withOrgTx(deps.pool, identity.orgId, client => lookupRunWithValidation(client, args.runId));
        const rawRow = found.rows[0] as ObjectValue | undefined;
        if (!rawRow) throw new McpControlPlaneError('tool_error', 'not_found');
        const row = applySyncValidationMask(rawRow, deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
        const includeSteps = args.includeSteps !== false;
        let steps: ObjectValue[] | undefined;
        let hasSimulatedSteps: boolean;
        if (includeSteps) {
          const loaded = await loadBudgetedRunStepsWithProvenance(identity.orgId, String(row.id));
          steps = loaded?.steps ?? [];
          hasSimulatedSteps = loaded?.hasSimulatedSteps ?? false;
        } else {
          hasSimulatedSteps = await withOrgTx(
            deps.pool,
            identity.orgId,
            client => runHasSimulatedEvidenceInTx(client, identity.orgId, String(row.id), row.flow_version_id),
            { readOnly: true },
          );
        }
        return {
          ok: true,
          run: sanitizeSseRun({ ...row, has_simulated_steps: hasSimulatedSteps }),
          ...(includeSteps ? { steps } : {}),
        };
      },
      async exportBundle(orgId, args) {
        if (orgId !== identity.orgId || !canRead(identity)) throw new McpControlPlaneError('forbidden', 'Forbidden');
        const exported = await exportRunProvenanceBundleForOrg(identity, args.runId);
        if (exported.kind === 'forbidden') throw new McpControlPlaneError('forbidden', 'Forbidden');
        if (exported.kind === 'missing') throw new McpControlPlaneError('tool_error', 'not_found');
        if (exported.kind === 'embedded_child') throw new McpControlPlaneError('tool_error', 'embedded_child_run_unsupported');
        if (exported.kind === 'too_large') throw new McpControlPlaneError('tool_error', 'bundle_too_large');
        if (exported.kind === 'audit_too_large') throw new McpControlPlaneError('tool_error', 'bundle_audit_metadata_too_large');
        if (exported.kind === 'failed') throw new McpControlPlaneError('tool_error', 'bundle_verification_failed');
        return { ok: true, bundle: exported.bundle, verification: exported.verification.summary };
      },
      async shadowReplay(orgId, args) {
        if (orgId !== identity.orgId || !canAuthor(identity)) throw new McpControlPlaneError('forbidden', 'Forbidden');
        const throttled = rateLimit('test_step', identity.orgId);
        if (throttled) {
          const text = await throttled.text();
          let parsedBody: unknown = null;
          if (text.trim()) {
            try {
              parsedBody = JSON.parse(text);
            } catch {
              parsedBody = null;
            }
          }
          const safeHeaders = new Headers({ 'content-type': throttled.headers.get('content-type') ?? 'application/json' });
          const retryAfter = throttled.headers.get('retry-after');
          if (retryAfter) safeHeaders.set('retry-after', retryAfter);
          const refPolicy = throttled.headers.get('referrer-policy');
          if (refPolicy) safeHeaders.set('referrer-policy', refPolicy);
          rateLimitRef.response = new Response(text, { status: 429, headers: safeHeaders });
          throw new McpControlPlaneError('tool_error', 'rate_limited', object(parsedBody) ? parsedBody : undefined);
        }
        const { slug, ...rest } = args;
        const parsed = parseShadowReplayRequest(rest);
        if (!parsed.ok) {
          throw new McpControlPlaneError('tool_error', parsed.error, parsed.findings ? { findings: parsed.findings } : undefined);
        }
        const replayed = await runShadowReplayForOrg(identity, slug, parsed.value);
        if (replayed.kind === 'forbidden') throw new McpControlPlaneError('forbidden', 'Forbidden');
        if (replayed.kind === 'invalid' || replayed.kind === 'missing') throw new McpControlPlaneError('tool_error', replayed.error);
        if (replayed.kind === 'unsafe') throw new McpControlPlaneError('tool_error', 'shadow_replay_unsafe');
        return replayed.response;
      },
      async waitRun(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        return waitForRunCompletion(identity.orgId, args.runId, args.timeoutMs ?? 5_000, abortSignal);
      },
      async mintTriggerToken(orgId, args) {
        if (orgId !== identity.orgId || !canWrite(identity)) {
          throw new McpControlPlaneError('forbidden', 'Forbidden');
        }
        const minted = await mintTriggerTokenForOrg(identity, args.slug, args.kind, args.webhookSecretRef);
        if (minted.kind === 'not_found') {
          throw new McpControlPlaneError('tool_error', 'not_found');
        }
        if (minted.kind === 'secret_required') {
          throw new McpControlPlaneError('tool_error', 'webhook_secret_ref_required', { provider: minted.provider });
        }
        if (minted.kind === 'secret_unresolvable') {
          throw new McpControlPlaneError('tool_error', 'webhook_secret_ref_unresolvable');
        }
        return {
          ok: true,
          kind: args.kind,
          flowSlug: args.slug,
          token: minted.token,
          subscriptionId: minted.subscriptionId,
          ingressPath: minted.ingressPath,
          ...(args.kind === 'webhook'
            ? {
                provider: minted.provider,
                requiresSecretRef: minted.requiresSecretRef,
                signatureHeader: minted.signatureHeader,
              }
            : {}),
        };
      },
      async replayRun(orgId, args) {
        if (orgId !== identity.orgId || !canWrite(identity)) {
          throw new McpControlPlaneError('forbidden', 'Forbidden');
        }
        const replayed = await executeReplayRunForOrg(
          identity,
          args.runId,
          args.fromNodeId,
          args.overridePolicy === true,
          args.idempotencyKey,
        );
        if (replayed.kind === 'quota_exceeded') {
          quotaRef.error = replayed.error;
          throw replayed.error;
        }
        if (replayed.kind === 'forbidden') throw new McpControlPlaneError('forbidden', 'Forbidden');
        if (replayed.kind === 'missing') throw new McpControlPlaneError('tool_error', 'not_found');
        if (replayed.kind === 'embedded') throw new McpControlPlaneError('tool_error', 'embedded_child_replay_unsupported');
        if (replayed.kind === 'child_subflow') throw new McpControlPlaneError('tool_error', 'child_subflow_replay_unsupported');
        if (replayed.kind === 'invalid') throw new McpControlPlaneError('tool_error', 'invalid_replay_node');
        if (replayed.kind === 'idempotency_conflict') {
          throw new McpControlPlaneError('tool_error', 'REPLAY_LEGACY_IDEMPOTENCY_KEY_CONFLICT', {
            conflictingNodes: replayed.conflictingNodes,
          });
        }
        if (replayed.kind === 'blocked') {
          throw new McpControlPlaneError('tool_error', 'REPLAY_NON_IDEMPOTENT_REFUSED', {
            blockedNodes: replayed.blockedNodes,
          });
        }
        if (replayed.kind === 'replay_conflict') {
          throw new McpControlPlaneError('tool_error', 'replay_workflow_conflict', {
            workflowId: replayed.workflowId,
          });
        }
        if (replayed.kind === 'start_failed') throw new McpControlPlaneError('tool_error', 'workflow_start_failed');
        if (replayed.kind === 'start_uncertain') {
          throw new McpControlPlaneError('tool_error', 'workflow_start_uncertain', {
            workflowId: replayed.workflowId,
            runRecordId: replayed.runRecordId,
          });
        }
        if (replayed.kind === 'persistence_failed') {
          throw new McpControlPlaneError('tool_error', 'run_persistence_failed', {
            workflowId: replayed.workflowId,
            runRecordId: replayed.runRecordId,
          });
        }
        const replayFailed = ['failed', 'cancelled', 'timed_out', 'start_failed'].includes(replayed.status);
        if (replayed.kind === 'deduplicated') {
          return {
            ok: !replayFailed,
            deduplicated: true,
            workflowId: replayed.workflowId,
            runId: replayed.runId,
            runRecordId: replayed.runRecordId,
            fromNodeId: args.fromNodeId,
            replayedFromRunId: args.runId,
            status: replayed.status,
          };
        }
        return {
          ok: !replayFailed,
          workflowId: replayed.workflowId,
          runId: replayed.runId,
          runRecordId: replayed.runRecordId,
          fromNodeId: args.fromNodeId,
          replayedFromRunId: args.runId,
          status: replayed.status,
        };
      },
      async resumeRun(orgId, args) {
        if (orgId !== identity.orgId || !canWrite(identity)) {
          throw new McpControlPlaneError('forbidden', 'Forbidden');
        }
        const resumed = await submitHumanEventForOrg(identity, args.runId, {
          eventName: args.eventName,
          payload: args.payload,
          ...(args.correlationKey !== undefined ? { correlationKey: args.correlationKey } : {}),
          ...(args.eventId !== undefined ? { eventId: args.eventId } : {}),
        });
        if (resumed.kind === 'invalid') throw new McpControlPlaneError('invalid_params', resumed.message);
        if (resumed.kind === 'raw_secrets') throw new McpControlPlaneError('invalid_params', 'raw_secrets_forbidden');
        if (resumed.kind === 'unavailable') throw new McpControlPlaneError('tool_error', 'event_signal_unavailable');
        if (resumed.kind === 'not_found') throw new McpControlPlaneError('tool_error', 'not_found');
        if (resumed.kind === 'not_active') throw new McpControlPlaneError('tool_error', 'run_not_active');
        if (resumed.kind === 'delivery_failed') {
          throw new McpControlPlaneError('tool_error', 'signal_delivery_failed', {
            eventId: resumed.eventId,
            runId: resumed.runId,
            workflowId: resumed.workflowId,
          });
        }
        return {
          ok: true,
          runId: resumed.runId,
          workflowId: resumed.workflowId,
          kind: 'event',
          eventId: resumed.eventId,
        };
      },
      async stateKv(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        return manageAgentStateKvForOrg(identity, args);
      },
      async emitEvent(orgId, args) {
        if (orgId !== identity.orgId || !canWrite(identity)) {
          throw new McpControlPlaneError('forbidden', 'Forbidden');
        }
        if (args.eventName === 'consent_updated') {
          throw new McpControlPlaneError('invalid_params', 'consent_updated cannot be emitted via MCP');
        }
        if (!AGENT_EVENT_NAME_RE.test(args.eventName) || !AGENT_EVENT_ID_RE.test(args.eventId)) {
          throw new McpControlPlaneError('invalid_params', 'Invalid event');
        }
        const eventBody: ObjectValue = {
          ...args.payload,
          event_id: args.eventId,
          event_name: args.eventName,
          ...(args.personKey !== undefined ? { person_key: args.personKey } : {}),
        };
        if (scanRawSecrets(eventBody).length > 0 || containsMintedFlowsCredential(eventBody)) {
          throw new McpControlPlaneError('invalid_params', 'raw_secrets_forbidden');
        }
        const dispatched = await dispatchConnectionsEventForOrg(identity.orgId, eventBody, identity);
        if (dispatched.failures.length > 0) {
          throw new McpControlPlaneError('tool_error', 'retryable_error', {
            eventId: args.eventId,
            started: dispatched.started,
            duplicates: dispatched.duplicates,
            failures: dispatched.failures,
            ...(dispatched.conflicts.length > 0 ? { conflicts: dispatched.conflicts } : {}),
            ...(dispatched.quotaFailure ? { quotaExceeded: true, quotaMetric: dispatched.quotaFailure.metric } : {}),
          });
        }
        if (dispatched.quotaFailure) {
          quotaRef.error = dispatched.quotaFailure;
          quotaRef.extra = {
            event_id: args.eventId,
            started: dispatched.started,
            duplicates: dispatched.duplicates,
            ...(dispatched.conflicts.length > 0 ? { conflicts: dispatched.conflicts } : {}),
          };
          throw dispatched.quotaFailure;
        }
        if (dispatched.conflicts.length > 0) {
          throw new McpControlPlaneError('tool_error', 'conflicting_event_identity', {
            eventId: args.eventId,
            started: dispatched.started,
            duplicates: dispatched.duplicates,
            conflicts: dispatched.conflicts,
          });
        }
        return {
          ok: true,
          status: dispatched.started.length ? 'accepted' : dispatched.duplicates.length ? 'duplicate' : 'ignored',
          eventId: args.eventId,
          eventName: args.eventName,
          started: dispatched.started,
          duplicates: dispatched.duplicates,
        };
      },
      async opsStatus(orgId, args) {
        if (orgId !== identity.orgId || !canRead(identity)) {
          throw new McpControlPlaneError('forbidden', 'Forbidden');
        }
        const limit = args.limit ?? 20;
        const nowSec = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
        const [usage, pendingApprovals, recentFailures, callbacks] = await Promise.all([
          withOrgTx(deps.pool, identity.orgId, client => readUsageSummary(client, nowSec, 7, defaultFreshQuota)),
          listRunsWithValidationAndCount(identity.orgId, { flowSlug: args.flowSlug ?? null, status: 'waiting_approval', limit }),
          listRunsWithValidationAndCount(identity.orgId, {
            flowSlug: args.flowSlug ?? null,
            statuses: ['failed', 'start_failed', 'timed_out'],
            sinceSec: nowSec - 7 * 86_400,
            orderBy: 'finished_at',
            limit,
          }),
          listAgentCallbacksForOrg(identity.orgId),
        ]);
        if (callbacks.length > 0) callbackDispatcher.trackOrg(identity.orgId);
        return {
          ok: true,
          orgId: identity.orgId,
          quotas: usage.quotas,
          quotasDefault: usage.quotas_default,
          usage: {
            periodDay: usage.period_day,
            periodMonth: usage.period_month,
            activeRuns: usage.active_runs,
            dayRunsStarted: usage.day.runs_started,
            dayStepsRecorded: usage.day.steps_recorded,
            monthRunsStarted: usage.month.runs_started,
            monthStepsRecorded: usage.month.steps_recorded,
          },
          pendingApprovalCount: pendingApprovals.totalCount,
          pendingApprovalsTruncated: pendingApprovals.totalCount > pendingApprovals.rows.length,
          pendingApprovals: pendingApprovals.rows.map(sanitizeSseRun),
          recentFailureCount: recentFailures.totalCount,
          recentFailuresTruncated: recentFailures.totalCount > recentFailures.rows.length,
          recentFailures: recentFailures.rows.map(sanitizeSseRun),
          registeredCallbackCount: callbacks.length,
        };
      },
      async manageCallbacks(orgId, args) {
        if (orgId !== identity.orgId) throw new McpControlPlaneError('forbidden', 'Forbidden');
        if (args.op === 'list') {
          if (!canRead(identity)) throw new McpControlPlaneError('forbidden', 'Forbidden');
          const callbacks = await listAgentCallbacksForOrg(identity.orgId);
          return { ok: true, op: 'list', count: callbacks.length, callbacks };
        }
        if (!canWrite(identity)) throw new McpControlPlaneError('forbidden', 'Forbidden');
        if (args.op === 'register') {
          const registered = await registerAgentCallbackForOrg(identity, {
            id: args.id,
            url: args.url,
            events: args.events,
            flowSlug: args.flowSlug,
          });
          if (!registered.ok) {
            if (registered.status === 409) {
              throw new McpControlPlaneError('tool_error', registered.error);
            }
            throw new McpControlPlaneError('invalid_params', registered.error);
          }
          return {
            ok: true,
            op: 'register',
            callback: registered.callback,
            signingSecret: registered.signingSecret,
          };
        }
        const deleted = await deleteAgentCallbackForOrg(identity, String(args.id ?? ''));
        if (!deleted.ok) {
          throw new McpControlPlaneError('tool_error', deleted.error);
        }
        return { ok: true, op: 'delete', id: deleted.id, deleted: true };
      },
      async handoff(orgId, args, callerAuth) {
        const actorRole = identity.orgRole;
        if (orgId !== identity.orgId || callerAuth.orgId !== identity.orgId || !canAuthor(identity) || actorRole === undefined) {
          throw new McpControlPlaneError('forbidden', 'Forbidden');
        }
        const throttled = rateLimit('trigger', identity.orgId);
        if (throttled) {
          rateLimitRef.response = throttled;
          throw new McpControlPlaneError('tool_error', 'rate_limited');
        }
        const formatError = agentHandoffArgsFormatError(args);
        if (formatError !== null) throw new McpControlPlaneError('invalid_params', formatError);
        const hmacSecret = deps.agentHandoffHmacSecret;
        if (!hmacSecret) throw new McpControlPlaneError('tool_error', 'handoff_signing_unconfigured');
        if (Buffer.byteLength(JSON.stringify(args), 'utf8') > AGENT_HANDOFF_MAX_BODY_BYTES) {
          throw new McpControlPlaneError('invalid_params', 'payload_too_large');
        }
        if (scanRawSecrets(args).length > 0 || containsMintedFlowsCredential(args)) {
          throw new McpControlPlaneError('invalid_params', 'raw_secrets_forbidden');
        }
        if (args.responderAgent !== undefined && args.responderAgent === args.senderAgent) {
          throw new McpControlPlaneError('invalid_params', 'handoff_cycle_detected');
        }
        const ttlSeconds = args.ttlSeconds ?? AGENT_HANDOFF_DEFAULT_TTL_SEC;
        if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < AGENT_HANDOFF_MIN_TTL_SEC || ttlSeconds > AGENT_HANDOFF_MAX_TTL_SEC) {
          throw new McpControlPlaneError('invalid_params', 'invalid_ttl_seconds');
        }
        let webhookTarget: string | null = null;
        let replyHost: string | null = null;
        if (args.replyChannel?.kind === 'signed_webhook') {
          const validatedUrl = parseAndValidateCallbackUrl(args.replyChannel.url);
          if (!validatedUrl.ok) throw new McpControlPlaneError('invalid_params', validatedUrl.error);
          try {
            await resolveAndAssertPublicAddresses(validatedUrl.hostname, deps.callbackDnsLookup);
          } catch (error) {
            const reason = error instanceof Error && error.message.startsWith('callback_') ? error.message : 'callback_host_forbidden';
            throw new McpControlPlaneError('invalid_params', reason);
          }
          webhookTarget = validatedUrl.url.toString();
          replyHost = validatedUrl.url.host;
        }
        const requestFingerprint = sha256Hex(canonicalizeJson({
          senderAgent: args.senderAgent,
          responderAgent: args.responderAgent ?? null,
          targetFlowSlug: args.targetFlowSlug,
          correlationId: args.correlationId,
          input: args.input,
          expectedOutputSchema: args.expectedOutputSchema ?? null,
          replyChannel: args.replyChannel ?? null,
          ttlSeconds: args.ttlSeconds ?? null,
        }));
        const handoffId = args.idempotencyKey === undefined
          ? `ho-${randomUUID().replace(/-/g, '')}`
          : `ho-${sha256Hex(canonicalizeJson(['archway.flows.agent-handoff.id.v1', identity.orgId, args.senderAgent, args.targetFlowSlug, args.idempotencyKey])).slice(0, 40)}`;
        const nowMs = deps.nowSec ? deps.nowSec() * 1000 : Date.now();
        const deadlineIso = new Date(nowMs + ttlSeconds * 1000).toISOString();
        const replyChannel = webhookTarget !== null
          ? { kind: 'signed_webhook' as const, target: webhookTarget, expiresAt: deadlineIso }
          : args.replyChannel?.kind === 'flow_event'
            ? { kind: 'kv_mailbox' as const, target: `flow_event:${args.replyChannel.eventName}`, expiresAt: deadlineIso }
            : { kind: 'kv_mailbox' as const, target: `handoff:${handoffId}`, expiresAt: deadlineIso };
        let handoff: AgentHandoffEnvelope;
        try {
          handoff = createAgentHandoffEnvelope(
            {
              handoffId,
              correlationId: args.correlationId,
              orgId: identity.orgId,
              sourceAgent: { id: args.senderAgent, kind: 'agent' },
              targetFlowSlug: args.targetFlowSlug,
              replyChannel,
              input: args.input,
              ...(args.expectedOutputSchema === undefined ? {} : { expectedOutputSchema: args.expectedOutputSchema }),
              deadlineIso,
              maxHops: AGENT_HANDOFF_MAX_HOPS,
            },
            { hmacSecret },
          );
        } catch (error) {
          if (!(error instanceof AgentCoordinationError)) throw error;
          if (error.code === 'SIGNING_SECRET_INVALID') throw new McpControlPlaneError('tool_error', 'handoff_signing_unconfigured');
          throw new McpControlPlaneError('invalid_params', error.code === 'RAW_SECRET_FORBIDDEN' ? 'raw_secrets_forbidden' : error.code.toLowerCase());
        }
        const started = await handlers.triggerRun(
          identity.orgId,
          {
            slug: args.targetFlowSlug,
            payload: {
              handoff,
              handoffRequestFingerprint: requestFingerprint,
              ...(args.responderAgent === undefined ? {} : { responderAgent: args.responderAgent }),
            },
            mode: 'async',
            idempotencyKey: `handoff:${handoffId}`,
          },
          callerAuth,
        );
        const runRecordId = typeof started.runRecordId === 'string' ? started.runRecordId : String(started.runId);
        if (started.ok === false) {
          throw new McpControlPlaneError('tool_error', 'workflow_start_failed', {
            runRecordId,
            ...(typeof started.status === 'string' ? { status: started.status } : {}),
          });
        }
        const deduplicated = started.deduplicated === true;
        let effective: Record<string, unknown> = { ...handoff };
        if (deduplicated) {
          const stored = await withOrgTx(deps.pool, identity.orgId, client =>
            client.query<{ trigger_payload_json: unknown }>(
              'SELECT trigger_payload_json FROM fl_runs WHERE id=$1 AND org_id=$2',
              [runRecordId, identity.orgId],
            ),
          );
          const payloadJson = stored.rows[0]?.trigger_payload_json;
          const container = !object(payloadJson)
            ? null
            : object(payloadJson.handoff)
              ? payloadJson
              : object(payloadJson.arguments) && object(payloadJson.arguments.handoff)
                ? payloadJson.arguments
                : null;
          const storedHandoff = container ? container.handoff : null;
          const storedFingerprint = container ? container.handoffRequestFingerprint : null;
          const verified = verifyAgentHandoffEnvelope(storedHandoff, { hmacSecret, now: new Date(nowMs).toISOString() });
          if (
            !verified.ok ||
            verified.envelope.handoffId !== handoffId ||
            verified.envelope.orgId !== identity.orgId ||
            verified.envelope.targetFlowSlug !== args.targetFlowSlug ||
            typeof storedFingerprint !== 'string' ||
            storedFingerprint !== requestFingerprint
          ) {
            throw new McpControlPlaneError('tool_error', 'idempotency_key_reused');
          }
          effective = { ...verified.envelope };
        }
        const result: Record<string, unknown> = {
          ok: true,
          deduplicated,
          handoff: effective,
          signingKeyId: deps.agentHandoffKeyId ?? 'default',
          runId: started.runId,
          runRecordId,
          workflowId: started.workflowId,
          status: started.status,
        };
        if (hasUnsafeControlPlaneOutput('archway_flows_handoff', result)) {
          throw new McpControlPlaneError('tool_error', 'output_rejected');
        }
        if (!deduplicated) {
          await withOrgTx(deps.pool, identity.orgId, client =>
            recordAuditEvent(client, {
              orgId: identity.orgId,
              actorId: identity.actorId,
              actorRole,
              action: 'agent_handoff.dispatched',
              resourceType: 'run',
              resourceId: runRecordId,
              summary: `Dispatched agent handoff to ${args.targetFlowSlug}`,
              metadata: {
                handoff_id: handoff.handoffId,
                correlation_id: handoff.correlationId,
                target_flow_slug: args.targetFlowSlug,
                envelope_digest: handoff.envelopeDigest,
                sender_agent: args.senderAgent,
                reply_channel_kind: handoff.replyChannel.kind,
                reply_host: replyHost,
                signing_key_id: deps.agentHandoffKeyId ?? 'default',
                has_idempotency_key: args.idempotencyKey !== undefined,
              },
            }),
          );
        }
        return result;
      },
    };
    return handlers;
  };

  app.post('/v1/mcp', async (c) => {
    const identity = c.get('identity');
    const auth = verifiedConsoleAuth(identity);
    if (!auth) return c.json({ ok: false, error: 'forbidden' }, 403);
    const limited = rateLimit('mcp', identity.orgId); if (limited) return limited;
    let rpcRequest: unknown;
    try { rpcRequest = JSON.parse(await c.req.text()); } catch { return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
    const quotaRef: { error: QuotaExceededError | null } = { error: null };
    const bridge = createPublishedMcpFlowBridge(identity, quotaRef);
    const rpcResponse = await handleFlowMcpJsonRpc(rpcRequest, {
      auth,
      listFlows: bridge.listFlows,
      invokeFlow: bridge.invokeFlow,
    });
    if (quotaRef.error) return quotaExceededResponse(quotaRef.error);
    if (rpcResponse === null) return new Response(null, { status: 202 });
    return c.json(rpcResponse, 200);
  });

  app.post('/v1/mcp/control-plane', async (c) => {
    const identity = c.get('identity');
    const auth = verifiedConsoleAuth(identity);
    if (!auth) return c.json({ ok: false, error: 'forbidden' }, 403);
    const limited = rateLimit('mcp', identity.orgId); if (limited) return limited;
    let rpcRequest: unknown;
    try { rpcRequest = JSON.parse(await c.req.text()); } catch { return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
    const quotaRef: { error: QuotaExceededError | null; extra?: Record<string, unknown> } = { error: null };
    const rateLimitRef: { response: Response | null } = { response: null };
    const handlers = createControlPlaneMcpHandlers(identity, auth, c.req.header('authorization'), quotaRef, rateLimitRef, c.req.raw.signal);
    const rpcResponse = await handleControlPlaneMcpJsonRpc(rpcRequest, handlers);
    if (quotaRef.error) return quotaExceededResponse(quotaRef.error, quotaRef.extra ? { extra: quotaRef.extra } : undefined);
    if (rateLimitRef.response) return rateLimitRef.response;
    if (rpcResponse === null) return new Response(null, { status: 202 });
    return c.json(rpcResponse, 200);
  });

  app.post('/v1/mcp/agent', async (c) => {
    const identity = c.get('identity');
    const auth = verifiedConsoleAuth(identity);
    if (!auth) return c.json({ ok: false, error: 'forbidden' }, 403);
    const limited = rateLimit('mcp', identity.orgId); if (limited) return limited;
    let rpcRequest: unknown;
    try { rpcRequest = JSON.parse(await c.req.text()); } catch { return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
    const quotaRef: { error: QuotaExceededError | null; extra?: Record<string, unknown> } = { error: null };
    const rateLimitRef: { response: Response | null } = { response: null };
    const bridge = createPublishedMcpFlowBridge(identity, quotaRef);
    const handlers = createControlPlaneMcpHandlers(identity, auth, c.req.header('authorization'), quotaRef, rateLimitRef, c.req.raw.signal);
    const rpcResponse = await handleAgentMcpJsonRpc(rpcRequest, {
      ...handlers,
      listPublishedMcpFlows: bridge.listFlows,
      invokePublishedMcpFlow: bridge.invokeFlow,
    });
    if (quotaRef.error) return quotaExceededResponse(quotaRef.error, quotaRef.extra ? { extra: quotaRef.extra } : undefined);
    if (rateLimitRef.response) return rateLimitRef.response;
    if (rpcResponse === null) return new Response(null, { status: 202 });
    return c.json(rpcResponse, 200);
  });
  app.post('/v1/agent-handoffs', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const auth = verifiedConsoleAuth(identity);
    if (!auth) return c.json({ ok: false, error: 'forbidden' }, 403);
    const text = await c.req.text();
    let body: unknown;
    try { body = JSON.parse(text); } catch { return invalid('Invalid JSON'); }
    const parsed = parseAgentHandoffRequest(body);
    if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, 400);
    const quotaRef: { error: QuotaExceededError | null; extra?: Record<string, unknown> } = { error: null };
    const rateLimitRef: { response: Response | null } = { response: null };
    const handlers = createControlPlaneMcpHandlers(identity, auth, c.req.header('authorization'), quotaRef, rateLimitRef, c.req.raw.signal);
    try {
      const result = await handlers.handoff!(identity.orgId, parsed.value, auth);
      return c.json(result, result.deduplicated === true ? 200 : 201);
    } catch (error) {
      if (rateLimitRef.response) return rateLimitRef.response;
      if (quotaRef.error) return quotaExceededResponse(quotaRef.error, quotaRef.extra ? { extra: quotaRef.extra } : undefined);
      if (error instanceof QuotaExceededError) return quotaExceededResponse(error);
      if (!(error instanceof McpControlPlaneError)) throw error;
      const details = error.details && scanRawSecrets(error.details).length === 0 ? error.details : {};
      return c.json({ ...details, ok: false, error: error.message }, agentHandoffErrorStatus(error));
    }
  });

  // `last_run` counts embedded child runs, as GET /v1/runs does.
  app.get('/v1/flows', async (c) => {
    const includeArchivedRaw = c.req.query('include_archived');
    const includeArchived = includeArchivedRaw === 'true' || includeArchivedRaw === '1';
    const result = await withOrgTx(deps.pool, c.get('identity').orgId, (client) =>
      client.query<ObjectValue>(
        `SELECT f.id, f.slug, f.title, f.description, f.status, f.active_version_id, v.version_num AS active_version_num,
                t.trigger_type, t.trigger_event_name, t.trigger_provider,
                l.id AS last_run_id, l.status AS last_run_status, l.started_at AS last_run_started_at,
                l.finished_at AS last_run_finished_at, l.error_summary AS last_run_error_summary, w.waits IS NOT NULL AS last_run_waiting_step, k.value_json AS sync_validation_marker
         FROM fl_flows f
         LEFT JOIN fl_flow_versions v ON v.org_id = f.org_id AND v.flow_id = f.id AND v.id = f.active_version_id
         LEFT JOIN LATERAL (
           SELECT ${triggerColumns('n.definition_json')} FROM fl_flow_versions n
           WHERE n.org_id = f.org_id AND n.flow_id = f.id
           ORDER BY (n.id IS NOT DISTINCT FROM f.active_version_id) DESC, n.version_num DESC LIMIT 1
         ) t ON TRUE
         LEFT JOIN LATERAL (
           SELECT r.id, r.status, r.started_at, r.finished_at, r.error_summary FROM fl_runs r
           WHERE r.org_id = f.org_id AND r.flow_id = f.id
           ORDER BY r.started_at DESC, r.id DESC LIMIT 1
         ) l ON TRUE
         LEFT JOIN LATERAL (${waitingStepsSql('f.org_id', 'l.id')} LIMIT 1) w ON TRUE
         LEFT JOIN fl_state_kv k ON k.org_id = f.org_id AND k.namespace = $1 AND k.key = l.id
         WHERE ($2::boolean OR f.status <> 'archived')
         ORDER BY f.slug`,
        [SYNC_OUTPUT_VALIDATION_NAMESPACE, includeArchived],
      ),
    );
    const nowSec = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    const flows = result.rows.map(row => {
      const {
        trigger_type: _type, trigger_event_name: _event, trigger_provider: _provider,
        last_run_id: id, last_run_status: status, last_run_started_at: started_at,
        last_run_finished_at: finished_at, last_run_error_summary: error_summary, last_run_waiting_step: waitingStep, sync_validation_marker,
        ...flow
      } = row;
      const masked = id ? applySyncValidationMask({ status, error_summary, sync_validation_marker }, nowSec) : null;
      return {
        ...flow,
        trigger: triggerSummary(row),
        last_run: masked
          ? { id, status: masked.status, started_at, finished_at, error_summary: masked.error_summary, awaiting_approval: awaitsApproval(masked.status, waitingStep) }
          : null,
      };
    });
    return c.json({ flows });
  });
  app.get('/v1/flows/:slug', async (c) => {
    const result = await withOrgTx(deps.pool, c.get('identity').orgId, async (client) => {
      const flow = await client.query<FlowRow>('SELECT id,slug,title,description,status,active_version_id FROM fl_flows WHERE slug=$1', [c.req.param('slug')]);
      const row = flow.rows[0];
      if (!row) return null;
      const version = row.active_version_id
        ? await client.query<{ id: string; definition_json: ObjectValue }>('SELECT id,definition_json FROM fl_flow_versions WHERE flow_id=$1 AND id=$2', [row.id, row.active_version_id])
        : await client.query<{ id: string; definition_json: ObjectValue }>('SELECT id,definition_json FROM fl_flow_versions WHERE flow_id=$1 ORDER BY version_num DESC LIMIT 1', [row.id]);
      const pins = await client.query<{ node_id: string; payload_json: unknown }>('SELECT node_id,payload_json FROM fl_pinned_data WHERE flow_id=$1 ORDER BY node_id', [row.id]);
      const resolved = applyStoredPins(version.rows[0]?.definition_json, pins.rows);
      return { ...row, ...(version.rows[0]?.id ? { loaded_version_id: version.rows[0].id } : {}), ...(resolved.definition ? { definition: resolved.definition } : {}), pin_data: resolved.pinData };
    });
    return result ? c.json(result) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  app.post('/v1/flows/:slug/runs', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const limited = rateLimit('trigger', identity.orgId);
    if (limited) return limited;
    const slug = c.req.param('slug');
    if (!slugPattern.test(slug)) return invalid('Invalid flow slug');
    const text = await c.req.text();
    let body: unknown;
    try {
      body = text.trim() ? JSON.parse(text) : {};
    } catch {
      return invalid('Invalid JSON');
    }
    if (!object(body)) return invalid('Invalid run request');
    const allowedRunKeys = new Set(['payload', 'input', 'idempotencyKey', 'idempotency_key']);
    if (Object.keys(body).some(key => !allowedRunKeys.has(key))) return invalid('Unsupported fields in run request');
    const secretsResponse = rawSecretFindings(body);
    if (secretsResponse) return secretsResponse;
    if (body.payload !== undefined && !object(body.payload)) return invalid('payload must be an object');
    if (body.input !== undefined && !object(body.input)) return invalid('input must be an object');
    if (body.payload !== undefined && body.input !== undefined && canonicalizeJson(body.payload) !== canonicalizeJson(body.input)) {
      return invalid('Conflicting payload and input fields');
    }
    const rawKey = body.idempotencyKey ?? body.idempotency_key;
    if (
      body.idempotencyKey !== undefined &&
      body.idempotency_key !== undefined &&
      body.idempotencyKey !== body.idempotency_key
    ) {
      return invalid('Conflicting idempotencyKey and idempotency_key fields');
    }
    if (rawKey !== undefined && (typeof rawKey !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(rawKey))) {
      return invalid('Invalid idempotencyKey');
    }
    const payload: ObjectValue = (body.payload as ObjectValue | undefined) ?? (body.input as ObjectValue | undefined) ?? {};
    const inspected = await withOrgTx(deps.pool, identity.orgId, async (client) => {
      const row = await client.query<{ id: string; status: string; active_version_id: string | null; definition_json: ObjectValue | null }>(
        `SELECT f.id, f.status, f.active_version_id, v.definition_json
         FROM fl_flows f
         LEFT JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id
         WHERE f.slug=$1`,
        [slug],
      );
      return row.rows[0] ?? null;
    }, { readOnly: true });
    if (!inspected) return c.json({ ok: false, error: 'not_found' }, 404);
    if (inspected.status !== 'active' || !inspected.active_version_id || !inspected.definition_json) {
      return c.json({ ok: false, error: 'flow_not_active' }, 409);
    }
    const trigger = object(inspected.definition_json.trigger) ? inspected.definition_json.trigger : null;
    const triggerType = trigger && typeof trigger.type === 'string' ? trigger.type : 'unknown';
    if (triggerType !== 'manual') {
      return c.json({ ok: false, error: 'trigger_not_manual', trigger_type: triggerType }, 422);
    }
    const keySuffix = typeof rawKey === 'string' ? rawKey : randomUUID();
    const workflowId = `${identity.orgId}:${slug}:manual:${keySuffix}`;
    const triggerEventId = `manual:${keySuffix}`;
    const event: ObjectValue = {
      ...payload,
      trigger: 'manual',
      actor: { subject: identity.actorId, orgRole: identity.orgRole ?? 'unknown' },
    };
    const outcome = await wave4.startFlowRun({
      orgId: identity.orgId,
      flowSlug: slug,
      workflowId,
      triggerEventId,
      event,
      expectedTriggerKind: 'manual',
    });
    if (outcome.kind === 'quota_exceeded') return quotaExceededResponse(outcome.error);
    if (outcome.kind === 'inactive') return c.json({ ok: false, error: 'flow_not_active' }, 409);
    if (outcome.kind === 'reentry_blocked') {
      return c.json({ ok: false, error: 'reentry_blocked', entity_key: outcome.entityKey }, 409);
    }
    if (outcome.kind === 'filtered') return c.json({ ok: true, filtered: true }, 202);
    if (outcome.kind === 'start_failed') {
      return c.json({ ok: false, error: 'workflow_start_failed', detail: outcome.error }, 503);
    }
    if (outcome.kind === 'start_uncertain') {
      return c.json({ ok: false, error: 'workflow_start_uncertain', workflow_id: outcome.workflowId, run_record_id: outcome.runRecordId }, 504);
    }
    if (outcome.kind === 'duplicate') {
      const existing = await withOrgTx(
        deps.pool,
        identity.orgId,
        client => client.query<{ id: string; run_id: string; status: string }>('SELECT id, run_id, status FROM fl_runs WHERE workflow_id=$1', [outcome.workflowId]),
        { readOnly: true },
      );
      const row = existing.rows[0];
      return c.json(
        {
          ok: true,
          deduplicated: true,
          id: row?.id ?? null,
          run_record_id: row?.id ?? null,
          run_id: row?.run_id ?? null,
          workflow_id: outcome.workflowId,
          flow_slug: slug,
          status: row?.status ?? 'running',
        },
        200,
      );
    }
    if (outcome.kind !== 'started') {
      return c.json({ ok: false, error: 'workflow_start_failed' }, 503);
    }
    await withOrgTx(deps.pool, identity.orgId, client =>
      recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'editor',
        action: 'flow.run_started',
        resourceType: 'run',
        resourceId: outcome.runRecordId,
        summary: `Started manual run for flow ${slug}`,
        metadata: { flow_slug: slug, workflow_id: outcome.workflowId, run_id: outcome.runId, trigger: 'manual' },
      }),
    );
    notifyRunUpdate(identity.orgId, outcome.runRecordId, { enqueue: true });
    return c.json(
      {
        ok: true,
        id: outcome.runRecordId,
        run_record_id: outcome.runRecordId,
        run_id: outcome.runId,
        workflow_id: outcome.workflowId,
        flow_slug: slug,
        status: 'running',
      },
      201,
    );
  });
  app.patch('/v1/flows/:slug', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const limited = rateLimit('trigger', identity.orgId);
    if (limited) return limited;
    const slug = c.req.param('slug');
    if (!slugPattern.test(slug)) return invalid('Invalid flow slug');
    const body = await jsonBody(c.req.raw);
    if (!object(body)) return invalid('Invalid update payload');
    const allowedPatchKeys = new Set(['status', 'title', 'description']);
    const keys = Object.keys(body);
    if (keys.length === 0 || keys.some(key => !allowedPatchKeys.has(key))) {
      return invalid('Invalid flow update fields');
    }
    const secretsResponse = rawSecretFindings(body);
    if (secretsResponse) return secretsResponse;
    const requestedStatus = body.status;
    if (
      requestedStatus !== undefined &&
      requestedStatus !== 'inactive' &&
      requestedStatus !== 'paused' &&
      requestedStatus !== 'active' &&
      requestedStatus !== 'archived'
    ) {
      return c.json({ ok: false, error: 'invalid_status' }, 400);
    }
    const normalizedStatus: 'inactive' | 'active' | 'archived' | undefined =
      requestedStatus === 'paused' ? 'inactive' : requestedStatus;
    if (normalizedStatus === 'archived' && !canAdminWrite(identity)) {
      return c.json({ ok: false, error: 'forbidden' }, 403);
    }
    const requestedTitle = body.title;
    if (requestedTitle !== undefined && (!nonempty(requestedTitle) || requestedTitle.length > 200)) {
      return invalid('Invalid title');
    }
    const hasDescription = Object.hasOwn(body, 'description');
    const requestedDescription = body.description;
    if (hasDescription && requestedDescription !== null && (typeof requestedDescription !== 'string' || requestedDescription.length > 2000)) {
      return invalid('Invalid description');
    }
    const outcome = await withOrgTx(deps.pool, identity.orgId, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
      const flowRes = await client.query<FlowRow>(
        'SELECT id,slug,title,description,status,active_version_id FROM fl_flows WHERE slug=$1 FOR UPDATE',
        [slug],
      );
      const flow = flowRes.rows[0];
      if (!flow) return { kind: 'not_found' as const };
      const nextStatus = normalizedStatus ?? flow.status;
      if (flow.status === 'archived' && nextStatus !== 'archived') {
        return { kind: 'flow_archived' as const };
      }
      let activeVersionDefinition: ObjectValue | undefined;
      if (normalizedStatus === 'active') {
        if (flow.active_version_id) {
          const versionRes = await client.query<{ definition_json: ObjectValue }>(
            'SELECT definition_json FROM fl_flow_versions WHERE flow_id=$1 AND id=$2',
            [flow.id, flow.active_version_id],
          );
          activeVersionDefinition = versionRes.rows[0]?.definition_json;
          if (activeVersionDefinition) {
            const subflowPool = await resolveSubflowSnapshotsBatch(client, [activeVersionDefinition]);
            const blockers = findUnresolvedMigrationBlockers(
              activeVersionDefinition,
              selectSubflowsForDefinition(activeVersionDefinition, subflowPool),
            );
            if (blockers.blockers.length > 0) {
              return { kind: 'unresolved_migration_blockers' as const, blockers };
            }
          }
        } else {
          const draftVersionRes = await client.query<{ definition_json: ObjectValue }>(
            'SELECT definition_json FROM fl_flow_versions WHERE flow_id=$1 ORDER BY version_num DESC LIMIT 1',
            [flow.id],
          );
          const draftDefinition = draftVersionRes.rows[0]?.definition_json;
          if (draftDefinition) {
            const subflowPool = await resolveSubflowSnapshotsBatch(client, [draftDefinition]);
            const blockers = findUnresolvedMigrationBlockers(
              draftDefinition,
              selectSubflowsForDefinition(draftDefinition, subflowPool),
            );
            if (blockers.blockers.length > 0) {
              return { kind: 'unresolved_migration_blockers' as const, blockers };
            }
          }
          return { kind: 'no_published_version' as const };
        }
      }
      const nextTitle = typeof requestedTitle === 'string' ? requestedTitle.trim() : flow.title;
      const nextDescription = hasDescription ? (requestedDescription as string | null) : flow.description;
      await client.query(
        `UPDATE fl_flows
         SET status=$2, title=$3, description=$4,
             error_flow_id = CASE WHEN $2='archived' THEN NULL ELSE error_flow_id END,
             updated_at=now()
         WHERE id=$1`,
        [flow.id, nextStatus, nextTitle, nextDescription],
      );
      let targetScheduleIds: string[] = [];
      if (normalizedStatus === 'inactive' || normalizedStatus === 'archived') {
        const activeSchedules = await client.query<{ schedule_id: string }>(
          'SELECT DISTINCT schedule_id FROM fl_trigger_subscriptions WHERE flow_id=$1 AND schedule_id IS NOT NULL AND enabled=TRUE',
          [flow.id],
        );
        const scheduleOps: ScheduleSyncPlan = {
          toSync: [],
          toDelete: activeSchedules.rows.map(row => ({ scheduleId: row.schedule_id, ownerFlowId: flow.id })),
        };
        if (normalizedStatus === 'inactive') {
          await client.query(
            'UPDATE fl_trigger_subscriptions SET enabled=FALSE, updated_at=now() WHERE flow_id=$1 AND enabled=TRUE',
            [flow.id],
          );
        } else {
          await client.query(
            'UPDATE fl_trigger_subscriptions SET enabled=FALSE, subscription_token_hash=NULL, updated_at=now() WHERE flow_id=$1 AND (enabled=TRUE OR subscription_token_hash IS NOT NULL)',
            [flow.id],
          );
          await client.query('DELETE FROM fl_pinned_data WHERE flow_id=$1', [flow.id]);
          await client.query('UPDATE fl_flows SET error_flow_id=NULL, updated_at=now() WHERE error_flow_id=$1', [flow.id]);
        }
        await enqueueScheduleOutbox(client, identity.orgId, scheduleOps);
        const explicitScheduleIds = new Set(scheduleOps.toDelete.map(del => del.scheduleId));
        targetScheduleIds = [
          ...(await collectOwnedOutboxScheduleIds(client, new Set([flow.id]), new Set([flow.slug]), explicitScheduleIds)),
        ];
      } else if (normalizedStatus === 'active' && flow.active_version_id) {
        const definition = activeVersionDefinition;
        if (definition) {
          const triggerKind = object(definition.trigger) && typeof definition.trigger.type === 'string'
            ? definition.trigger.type
            : null;
          const existingEnabled = await client.query<{ id: string }>(
            'SELECT id FROM fl_trigger_subscriptions WHERE flow_id=$1 AND flow_version_id=$2 AND schedule_id IS NULL AND enabled=TRUE LIMIT 1',
            [flow.id, flow.active_version_id],
          );
          if (existingEnabled.rows.length === 0) {
            const disabledSub = triggerKind
              ? await client.query<{ id: string }>(
                  `SELECT id
                   FROM fl_trigger_subscriptions
                   WHERE flow_id=$1 AND flow_version_id=$2 AND trigger_kind=$3 AND schedule_id IS NULL AND enabled=FALSE
                   ORDER BY (subscription_token_hash IS NOT NULL) DESC, updated_at DESC, id DESC
                   LIMIT 1 FOR UPDATE`,
                  [flow.id, flow.active_version_id, triggerKind],
                )
              : { rows: [] as Array<{ id: string }> };
            if (disabledSub.rows[0]) {
              await client.query(
                'UPDATE fl_trigger_subscriptions SET enabled=TRUE, updated_at=now() WHERE id=$1',
                [disabledSub.rows[0].id],
              );
            } else {
              await syncSubscription(client, identity.orgId, flow.id, flow.active_version_id, definition);
            }
          }
          const current = await currentResources(client);
          const regularScheduleOps = await syncSchedules(
            client,
            identity.orgId,
            (current.schedules ?? []).filter(schedule => schedule.flowSlug === flow.slug),
            flow.id,
            { actionVersion: effectiveScheduleActionVersion, markStrict: strictHttpActivation },
          );
          const pollScheduleOps = await syncPollSchedules(client, identity.orgId, flow.id, {
            actionVersion: effectivePollActionVersion,
            markStrict: strictHttpActivation,
          });
          const scheduleOps = mergeSchedulePlans(regularScheduleOps, pollScheduleOps);
          await enqueueScheduleOutbox(client, identity.orgId, scheduleOps);
          const explicitScheduleIds = new Set([
            ...scheduleOps.toSync.map(req => req.scheduleId),
            ...scheduleOps.toDelete.map(del => del.scheduleId),
          ]);
          targetScheduleIds = [
            ...(await collectOwnedOutboxScheduleIds(client, new Set([flow.id]), new Set([flow.slug]), explicitScheduleIds)),
          ];
        }
      }
      const auditAction =
        normalizedStatus === 'inactive'
          ? 'flow.paused'
          : normalizedStatus === 'active'
            ? 'flow.resumed'
            : normalizedStatus === 'archived'
              ? 'flow.archived'
              : 'flow.updated';
      await recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'editor',
        action: auditAction,
        resourceType: 'flow',
        resourceId: flow.slug,
        summary: `Updated flow ${flow.slug} (${flow.status} -> ${nextStatus})`,
        metadata: { flow_id: flow.id, previous_status: flow.status, status: nextStatus },
      });
      return {
        kind: 'ok' as const,
        flow: {
          id: flow.id,
          slug: flow.slug,
          title: nextTitle,
          description: nextDescription,
          status: nextStatus,
          active_version_id: flow.active_version_id,
        },
        targetScheduleIds,
      };
    });
    if (outcome.kind === 'not_found') return c.json({ ok: false, error: 'not_found' }, 404);
    if (outcome.kind === 'flow_archived') return c.json({ ok: false, error: 'flow_archived' }, 409);
    if (outcome.kind === 'no_published_version') return c.json({ ok: false, error: 'no_published_version' }, 409);
    if (outcome.kind === 'unresolved_migration_blockers') {
      return c.json(unresolvedMigrationBlockersResponse(outcome.blockers), 422);
    }
    if (outcome.targetScheduleIds.length > 0) {
      await drainScheduleOutbox(identity.orgId, new Set(outcome.targetScheduleIds));
    }
    const actor = { actorId: identity.actorId, actorRole: identity.orgRole ?? 'editor' };
    let vendorWebhooksOut: readonly VendorWebhookStatusView[] | undefined;
    let vendorReconcile: string | undefined;
    if (normalizedStatus === 'inactive' || normalizedStatus === 'archived') {
      const cleanup = await vendorWebhooks.cleanup(identity.orgId, slug, actor).then(
        res => (res.kind === 'in_progress' ? { webhooks: [] as readonly VendorWebhookStatusView[], reconcile: 'in_progress' } : { webhooks: res.webhooks }),
        () => ({ webhooks: [] as readonly VendorWebhookStatusView[], reconcile: 'failed' }),
      );
      if (cleanup.webhooks.length > 0) vendorWebhooksOut = cleanup.webhooks;
      if ('reconcile' in cleanup && cleanup.reconcile) vendorReconcile = cleanup.reconcile;
    } else if (normalizedStatus === 'active') {
      const report = await vendorWebhooks.reconcile(identity.orgId, slug, actor).then(
        res => vendorWebhookReport(res),
        () => ({ webhooks: [] as readonly VendorWebhookStatusView[], reconcile: 'failed' as const }),
      );
      if (report.webhooks.length > 0) vendorWebhooksOut = report.webhooks;
      if (report.reconcile !== undefined) vendorReconcile = report.reconcile;
    }
    return c.json({
      ok: true,
      ...outcome.flow,
      ...(vendorWebhooksOut !== undefined ? { vendor_webhooks: vendorWebhooksOut } : {}),
      ...(vendorReconcile !== undefined ? { vendor_webhook_reconcile: vendorReconcile } : {}),
    });
  });
  app.delete('/v1/flows/:slug', async (c) => {
    const identity = c.get('identity');
    if (!canAdminWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const limited = rateLimit('trigger', identity.orgId);
    if (limited) return limited;
    const slug = c.req.param('slug');
    if (!slugPattern.test(slug)) return invalid('Invalid flow slug');
    const outcome = await withOrgTx(deps.pool, identity.orgId, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
      const flowRes = await client.query<FlowRow>(
        'SELECT id,slug,title,description,status,active_version_id FROM fl_flows WHERE slug=$1 FOR UPDATE',
        [slug],
      );
      const flow = flowRes.rows[0];
      if (!flow) return null;
      const activeSchedules = await client.query<{ schedule_id: string }>(
        'SELECT DISTINCT schedule_id FROM fl_trigger_subscriptions WHERE flow_id=$1 AND schedule_id IS NOT NULL AND enabled=TRUE',
        [flow.id],
      );
      const scheduleOps: ScheduleSyncPlan = {
        toSync: [],
        toDelete: activeSchedules.rows.map(row => ({ scheduleId: row.schedule_id, ownerFlowId: flow.id })),
      };
      const deletedSubs = await client.query('DELETE FROM fl_trigger_subscriptions WHERE flow_id=$1', [flow.id]);
      await client.query('DELETE FROM fl_pinned_data WHERE flow_id=$1', [flow.id]);
      await client.query('UPDATE fl_flows SET error_flow_id=NULL, updated_at=now() WHERE error_flow_id=$1', [flow.id]);
      await client.query(
        "UPDATE fl_flows SET status='archived', error_flow_id=NULL, updated_at=now() WHERE id=$1",
        [flow.id],
      );
      await enqueueScheduleOutbox(client, identity.orgId, scheduleOps);
      const explicitScheduleIds = new Set(scheduleOps.toDelete.map(del => del.scheduleId));
      const targetScheduleIds = [
        ...(await collectOwnedOutboxScheduleIds(client, new Set([flow.id]), new Set([flow.slug]), explicitScheduleIds)),
      ];
      await recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'admin',
        action: 'flow.deleted',
        resourceType: 'flow',
        resourceId: flow.slug,
        summary: `Archived and deactivated flow ${flow.slug}`,
        metadata: {
          flow_id: flow.id,
          previous_status: flow.status,
          deleted_subscriptions: deletedSubs.rowCount ?? 0,
          removed_schedules: scheduleOps.toDelete.length,
        },
      });
      return {
        id: flow.id,
        slug: flow.slug,
        deletedSubscriptions: deletedSubs.rowCount ?? 0,
        targetScheduleIds,
      };
    });
    if (!outcome) return c.json({ ok: false, error: 'not_found' }, 404);
    if (outcome.targetScheduleIds.length > 0) {
      await drainScheduleOutbox(identity.orgId, new Set(outcome.targetScheduleIds));
    }
    const actor = { actorId: identity.actorId, actorRole: identity.orgRole ?? 'admin' };
    const cleanup = await vendorWebhooks.cleanup(identity.orgId, slug, actor).then(
      res => (res.kind === 'in_progress' ? { webhooks: [] as readonly VendorWebhookStatusView[], reconcile: 'in_progress' } : { webhooks: res.webhooks }),
      () => ({ webhooks: [] as readonly VendorWebhookStatusView[], reconcile: 'failed' }),
    );
    return c.json({
      ok: true,
      id: outcome.id,
      slug: outcome.slug,
      status: 'archived',
      deleted: true,
      deleted_subscriptions: outcome.deletedSubscriptions,
      ...(cleanup.webhooks.length > 0 ? { vendor_webhooks: cleanup.webhooks } : {}),
      ...('reconcile' in cleanup && cleanup.reconcile ? { vendor_webhook_reconcile: cleanup.reconcile } : {}),
    });
  });
  app.get('/v1/flows/:slug/observed-schemas', async (c) => {
    const slug = c.req.param('slug');
    const result = await withOrgTx(deps.pool, c.get('identity').orgId, async (client) => {
      const flowRes = await client.query<FlowRow>(
        'SELECT id, slug, title, description, status, active_version_id FROM fl_flows WHERE slug=$1',
        [slug],
      );
      const flow = flowRes.rows[0];
      if (!flow) return null;
      const versionRes = flow.active_version_id
        ? await client.query<{ id: string; definition_json: ObjectValue }>(
            'SELECT id, definition_json FROM fl_flow_versions WHERE flow_id=$1 AND id=$2',
            [flow.id, flow.active_version_id],
          )
        : await client.query<{ id: string; definition_json: ObjectValue }>(
            'SELECT id, definition_json FROM fl_flow_versions WHERE flow_id=$1 ORDER BY version_num DESC LIMIT 1',
            [flow.id],
          );
      const selectedVersion = versionRes.rows[0] ?? null;
      const embeddedPinKeys =
        selectedVersion?.definition_json && object(selectedVersion.definition_json.pinData)
          ? Object.keys(selectedVersion.definition_json.pinData)
          : [];
      const pinsRes = await client.query<{ node_id: string; payload_json: unknown }>(
        `WITH raw_pins AS (
           SELECT node_id,
                  (node_id = ANY($2::text[])) AS overrides_embedded,
                  CASE
                    WHEN payload_json IS NULL
                      OR (payload_json ? '$blobRef')
                      OR octet_length(payload_json::text) > 65536
                    THEN '{"__archwayPinCleared":true}'::jsonb
                    ELSE payload_json
                  END AS effective_json,
                  CASE
                    WHEN payload_json IS NULL
                      OR (payload_json ? '$blobRef')
                      OR octet_length(payload_json::text) > 65536
                    THEN 0
                    ELSE octet_length(payload_json::text)
                  END AS payload_bytes,
                  ROW_NUMBER() OVER (ORDER BY (node_id = ANY($2::text[])) DESC, node_id ASC) AS rn
           FROM fl_pinned_data
           WHERE flow_id = $1
         ),
         selected_pins AS (
           SELECT node_id, overrides_embedded, effective_json, payload_bytes
           FROM raw_pins
           WHERE overrides_embedded OR rn <= 200
         ),
         budgeted AS (
           SELECT node_id, effective_json,
                  SUM(payload_bytes) OVER (ORDER BY node_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_bytes
           FROM selected_pins
         )
         SELECT node_id,
                CASE WHEN cum_bytes <= 524288 THEN effective_json ELSE '{"__archwayPinCleared":true}'::jsonb END AS payload_json
         FROM budgeted
         ORDER BY node_id`,
        [flow.id, embeddedPinKeys],
      );
      const stepsRes = selectedVersion
        ? await client.query<{ node_id: string; output_json: unknown }>(
            `WITH recent_runs AS (
               SELECT org_id, id
               FROM fl_runs
               WHERE flow_id = $1
                 AND flow_version_id = $2
                 AND NOT COALESCE(is_embedded_child, FALSE)
               ORDER BY started_at DESC, id DESC
               LIMIT 100
             ),
             ranked AS (
               SELECT s.node_id, s.output_json,
                      octet_length(s.output_json::text) AS output_bytes,
                      ROW_NUMBER() OVER (PARTITION BY s.node_id ORDER BY s.finished_at DESC NULLS LAST, s.id DESC) AS rn
               FROM fl_run_steps s
               JOIN recent_runs r ON r.org_id = s.org_id AND r.id = s.run_record_id
               WHERE s.status = 'succeeded'
                 AND s.output_blob_ref IS NULL
                 AND s.output_json IS NOT NULL
                 AND NOT (s.output_json ? '$blobRef')
                 AND octet_length(s.output_json::text) <= 65536
             ),
             capped AS (
               SELECT node_id, output_json, output_bytes, rn
               FROM ranked
               WHERE rn <= 10
             ),
             budgeted AS (
               SELECT node_id, output_json, rn,
                      SUM(output_bytes) OVER (ORDER BY rn, node_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_bytes
               FROM capped
             )
             SELECT node_id, output_json
             FROM budgeted
             WHERE cum_bytes <= 524288
             ORDER BY rn, node_id
             LIMIT 500`,
            [flow.id, selectedVersion.id],
          )
        : { rows: [] as Array<{ node_id: string; output_json: unknown }> };
      return {
        flowVersionId: selectedVersion?.id ?? null,
        connectProfileSlug:
          selectedVersion?.definition_json &&
          object(selectedVersion.definition_json.tenant) &&
          typeof selectedVersion.definition_json.tenant.connectProfileSlug === 'string'
            ? selectedVersion.definition_json.tenant.connectProfileSlug
            : null,
        definition: selectedVersion?.definition_json ?? null,
        pins: pinsRes.rows,
        steps: stepsRes.rows,
      };
    });
    if (!result) return c.json({ ok: false, error: 'not_found' }, 404);

    const toolByNodeId = new Map<string, string>();
    const nodeMetadata: Record<string, { type: string; tool?: string; schemaHash?: string; method?: string | { $expr: string }; paginationMode?: string; url?: string | { $expr: string } }> = {};
    const collectNodes = (rootNodes: unknown) => {
      if (!Array.isArray(rootNodes)) return;
      const stack: unknown[] = [rootNodes];
      let visited = 0;
      while (stack.length > 0 && visited < 500) {
        const group = stack.pop();
        if (!Array.isArray(group)) continue;
        for (const raw of group) {
          if (++visited > 500) break;
          if (!object(raw)) continue;
          if (
            typeof raw.id === 'string' &&
            typeof raw.type === 'string' &&
            !['__proto__', 'constructor', 'prototype'].includes(raw.id)
          ) {
            const meta: { type: string; tool?: string; schemaHash?: string; method?: string | { $expr: string }; paginationMode?: string; url?: string | { $expr: string } } = { type: raw.type };
            if (typeof raw.tool === 'string') meta.tool = raw.tool;
            if (typeof raw.schemaHash === 'string') meta.schemaHash = raw.schemaHash;
            if (raw.type === 'http_request') {
              if (typeof raw.method === 'string') meta.method = raw.method.toUpperCase();
              else if (object(raw.method) && typeof raw.method.$expr === 'string') meta.method = { $expr: raw.method.$expr };
              if (typeof raw.url === 'string') meta.url = raw.url.trim();
              else if (object(raw.url) && typeof raw.url.$expr === 'string') meta.url = { $expr: raw.url.$expr };
              meta.paginationMode =
                raw.paginate === true
                  ? 'link_header'
                  : object(raw.pagination) && typeof raw.pagination.mode === 'string'
                    ? raw.pagination.mode
                    : 'none';
            }
            Object.defineProperty(nodeMetadata, raw.id, {
              value: meta,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
          if (
            typeof raw.id === 'string' &&
            typeof raw.tool === 'string' &&
            (raw.type === 'connect_tool' || raw.type === 'query' || raw.type === 'refresh_entity')
          ) {
            toolByNodeId.set(raw.id, raw.tool);
          }
          if (raw.type === 'for_each') {
            if (Array.isArray(raw.body)) stack.push(raw.body);
            else if (object(raw.body) && Array.isArray(raw.body.nodes)) stack.push(raw.body.nodes);
          }
        }
      }
    };
    if (result.definition) collectNodes(result.definition.nodes);

    const MAX_OBSERVED_SAMPLE_BYTES = 65_536;
    const MAX_OBSERVED_SOURCE_BYTES = 524_288;
    const observedBytesBySource = { pinned: 0, recorded: 0 };
    const samplesByNode = new Map<string, { samples: unknown[]; sources: Set<'pinned' | 'recorded'> }>();
    const pushSample = (nodeId: string, sample: unknown, source: 'pinned' | 'recorded') => {
      if (sample === undefined || sample === null || ['__proto__', 'constructor', 'prototype'].includes(nodeId)) return;
      if (object(sample) && Object.hasOwn(sample, '$blobRef')) return;
      let sampleBytes = 0;
      try {
        sampleBytes = Buffer.byteLength(JSON.stringify(sample), 'utf8');
      } catch {
        return;
      }
      if (sampleBytes > MAX_OBSERVED_SAMPLE_BYTES || observedBytesBySource[source] + sampleBytes > MAX_OBSERVED_SOURCE_BYTES) {
        return;
      }
      let bucket = samplesByNode.get(nodeId);
      if (!bucket) {
        bucket = { samples: [], sources: new Set() };
        samplesByNode.set(nodeId, bucket);
      }
      if (bucket.samples.length < 25) {
        bucket.samples.push(sample);
        bucket.sources.add(source);
        observedBytesBySource[source] += sampleBytes;
      }
    };
    const effectivePins = applyStoredPins(result.definition ?? undefined, result.pins).pinData;
    for (const nodeId of Object.keys(effectivePins).sort()) {
      const payload = effectivePins[nodeId];
      if (isPinCleared(payload)) continue;
      pushSample(nodeId, payload, 'pinned');
    }
    for (const step of result.steps) {
      pushSample(step.node_id, step.output_json, 'recorded');
    }

    const byNodeId: Record<string, ObservedSchemaEntry> = {};
    const toolSamples = new Map<string, { samples: unknown[]; sources: Set<'pinned' | 'recorded'> }>();
    const scopedToolSamples = new Map<string, { samples: unknown[]; sources: Set<'pinned' | 'recorded'> }>();
    const toolIdentitySignatures = new Map<string, Set<string>>();
    for (const [nodeId, bucket] of samplesByNode) {
      const schema = inferJsonSchemaFromSamples(bucket.samples);
      if (!schema) continue;
      Object.defineProperty(byNodeId, nodeId, {
        value: {
          schema,
          sampleCount: bucket.samples.length,
          sources: [...bucket.sources].sort(),
        },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      const toolName = toolByNodeId.get(nodeId);
      const nodeMeta = Object.hasOwn(nodeMetadata, nodeId) ? nodeMetadata[nodeId] : undefined;
      if (toolName && nodeMeta && !['__proto__', 'constructor', 'prototype'].includes(toolName)) {
        const scopedKey = JSON.stringify([nodeMeta.type, toolName, nodeMeta.schemaHash ?? '']);
        let stb = scopedToolSamples.get(scopedKey);
        if (!stb) {
          stb = { samples: [], sources: new Set() };
          scopedToolSamples.set(scopedKey, stb);
        }
        let sAdded = false;
        for (const s of bucket.samples) {
          if (stb.samples.length < 25) {
            stb.samples.push(s);
            sAdded = true;
          }
        }
        if (sAdded) {
          for (const src of bucket.sources) stb.sources.add(src);
        }

        let sigs = toolIdentitySignatures.get(toolName);
        if (!sigs) {
          sigs = new Set();
          toolIdentitySignatures.set(toolName, sigs);
        }
        sigs.add(scopedKey);

        let tb = toolSamples.get(toolName);
        if (!tb) {
          tb = { samples: [], sources: new Set() };
          toolSamples.set(toolName, tb);
        }
        let added = false;
        for (const s of bucket.samples) {
          if (tb.samples.length < 25) {
            tb.samples.push(s);
            added = true;
          }
        }
        if (added) {
          for (const src of bucket.sources) tb.sources.add(src);
        }
      }
    }

    const byToolName: Record<string, ObservedSchemaEntry> = {};
    for (const [toolName, bucket] of toolSamples) {
      if ((toolIdentitySignatures.get(toolName)?.size ?? 0) > 1) continue;
      const schema = inferJsonSchemaFromSamples(bucket.samples);
      if (!schema) continue;
      Object.defineProperty(byToolName, toolName, {
        value: {
          schema,
          sampleCount: bucket.samples.length,
          sources: [...bucket.sources].sort(),
        },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    const byScopedTool: Record<string, ObservedSchemaEntry> = {};
    for (const [scopedKey, bucket] of scopedToolSamples) {
      const schema = inferJsonSchemaFromSamples(bucket.samples);
      if (!schema) continue;
      Object.defineProperty(byScopedTool, scopedKey, {
        value: {
          schema,
          sampleCount: bucket.samples.length,
          sources: [...bucket.sources].sort(),
        },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    return c.json({
      ok: true,
      flowSlug: slug,
      flowVersionId: result.flowVersionId,
      connectProfileSlug: result.connectProfileSlug,
      nodeMetadata,
      byNodeId,
      byToolName,
      byScopedTool,
    });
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
      const flow = await client.query<{ id: string; definition_json: ObjectValue }>(
        `SELECT f.id, v.definition_json
         FROM fl_flows f
         JOIN fl_flow_versions v
           ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=COALESCE(
             $2,
             f.active_version_id,
             (SELECT id FROM fl_flow_versions WHERE org_id=f.org_id AND flow_id=f.id ORDER BY version_num DESC LIMIT 1)
           )
         WHERE f.slug=$1`,
        [c.req.param('slug'), body.flow_version_id ?? null],
      );
      if (!flow.rows[0]) return null;
      const pins = await client.query<{ node_id: string; payload_json: unknown }>('SELECT node_id,payload_json FROM fl_pinned_data WHERE flow_id=$1', [flow.rows[0].id]);
      const resolved = applyStoredPins(flow.rows[0].definition_json, pins.rows);
      return { definition: resolved.definition ?? flow.rows[0].definition_json, pinData: resolved.pinData };
    });
    if (!data) return c.json({ ok: false, error: 'not_found' }, 404);
    const simSubflows = await loadExternalSubflowsForDefinitions(c.get('identity').orgId, [data.definition]);
    const resolvedSim = await resolveValidatorForDefinitions(c.get('identity').orgId, [data.definition, ...Object.values(simSubflows)], simSubflows, { allowLegacyPatterns: true });
    if (!resolvedSim.ok) return resolvedSim.errorResponse;
    const simSubflowCheck = validateExternalSubflows(resolvedSim.legacyPatternsValidator, simSubflows);
    if (!simSubflowCheck.ok) return c.json({ ok: false, findings: simSubflowCheck.findings }, 422);
    const simulationCodeEvaluator = deps.codeEvaluator ?? createApiBoundedCodeEvaluator();
    const simulationResult = await runSimulationWithCodeEvaluator(
      data.definition,
      {
        validator: resolvedSim.validator,
        strictKernelExpr: true,
        pinData: { ...data.pinData, ...(object(body.pinData) ? body.pinData : {}) },
        ...(body.triggerPayload !== undefined ? { triggerPayload: body.triggerPayload } : {}),
      },
      simulationCodeEvaluator,
    );
    return c.json(enrichSimulationResponse(simulationResult, data.definition));
  });
  app.post('/v1/flows/:slug/test-step', async (c) => {
    const identity = c.get('identity');
    const throttled = rateLimit('test_step', identity.orgId);
    if (throttled) return throttled;
    const text = await c.req.text();
    let body: unknown;
    try {
      body = text.trim() ? JSON.parse(text) : null;
    } catch {
      return invalid('Invalid JSON');
    }
    if (
      !object(body) ||
      !nonempty(body.nodeId) ||
      (body.pinData !== undefined && !object(body.pinData)) ||
      (body.flow_version_id !== undefined && !nonempty(body.flow_version_id)) ||
      (body.definition !== undefined && !object(body.definition)) ||
      (body.ignoreTargetPin !== undefined && typeof body.ignoreTargetPin !== 'boolean')
    ) {
      return invalid('Invalid test-step request');
    }
    const customDefinition: ObjectValue | undefined = object(body.definition) ? body.definition : undefined;
    if (customDefinition !== undefined && !canAuthor(identity)) {
      return c.json({ ok: false, error: 'forbidden' }, 403);
    }
    if (
      scanRawSecrets(customDefinition).length ||
      scanRawSecrets(body.pinData).length ||
      scanRawSecrets(body.triggerPayload).length
    ) {
      return c.json({ ok: false, error: 'raw_secrets_forbidden' }, 422);
    }
    const slug = c.req.param('slug');
    if (customDefinition && customDefinition.slug !== slug) {
      return invalid('Definition slug must match route slug');
    }
    const data = await withOrgTx(deps.pool, identity.orgId, async client => {
      const flow = await client.query<{ id: string; definition_json: ObjectValue | null }>(
        `SELECT f.id, v.definition_json
         FROM fl_flows f
         LEFT JOIN fl_flow_versions v
           ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=COALESCE(
             $2,
             f.active_version_id,
             (SELECT id FROM fl_flow_versions WHERE org_id=f.org_id AND flow_id=f.id ORDER BY version_num DESC LIMIT 1)
           )
         WHERE f.slug=$1`,
        [slug, body.flow_version_id ?? null],
      );
      if (!flow.rows[0]) return null;
      const baseDef = customDefinition ?? flow.rows[0].definition_json;
      if (!baseDef) return null;
      const pins = await client.query<{ node_id: string; payload_json: unknown }>(
        'SELECT node_id, payload_json FROM fl_pinned_data WHERE flow_id=$1',
        [flow.rows[0].id],
      );
      const resolved = applyStoredPins(baseDef, pins.rows);
      return { definition: resolved.definition ?? baseDef, pinData: resolved.pinData };
    });
    if (!data) return c.json({ ok: false, error: 'not_found' }, 404);
    const simSubflows = await loadExternalSubflowsForDefinitions(identity.orgId, [data.definition]);
    const resolvedSim = await resolveValidatorForDefinitions(identity.orgId, [data.definition, ...Object.values(simSubflows)], simSubflows, { allowLegacyPatterns: customDefinition === undefined });
    if (!resolvedSim.ok) return resolvedSim.errorResponse;
    const simSubflowCheck = validateExternalSubflows(resolvedSim.legacyPatternsValidator, simSubflows);
    if (!simSubflowCheck.ok) return c.json({ ok: false, findings: simSubflowCheck.findings }, 422);
    const stepResult = await simulateSingleStep(data.definition, body.nodeId, {
      validator: resolvedSim.validator,
      strictKernelExpr: true,
      pinData: { ...data.pinData, ...(object(body.pinData) ? body.pinData : {}) },
      ...(body.triggerPayload !== undefined ? { triggerPayload: body.triggerPayload } : {}),
      ...(body.ignoreTargetPin !== undefined ? { ignoreTargetPin: body.ignoreTargetPin } : {}),
    });
    return c.json(stepResult);
  });
  const mintTriggerTokenForOrg = async (
    identity: AuthIdentity,
    slug: string,
    kind: 'webhook' | 'form' | 'chat' | 'email',
    webhookSecretRef?: string,
  ) => {
    if (webhookSecretRef !== undefined) {
      let resolved: string | null = null;
      try {
        resolved = (await deps.webhookSecretResolver?.(webhookSecretRef, identity.orgId)) ?? null;
      } catch {
        return { kind: 'secret_unresolvable' as const };
      }
      if (!nonempty(resolved)) {
        return { kind: 'secret_unresolvable' as const };
      }
    }
    const prefix = { webhook: 'flw', form: 'flf', chat: 'flc', email: 'fle' }[kind];
    const token = `${prefix}_${randomBytes(24).toString('base64url')}`;
    if (kind === 'webhook') {
      const outcome = await withOrgTx(deps.pool, identity.orgId, async client => {
        const active = await client.query<{ id: string; definition_json: ObjectValue }>(
          `SELECT s.id, v.definition_json
           FROM fl_trigger_subscriptions s
           JOIN fl_flows f ON f.org_id=s.org_id AND f.id=s.flow_id AND f.active_version_id=s.flow_version_id
           JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id
           WHERE f.slug=$1 AND f.status='active' AND s.trigger_kind='webhook' AND s.enabled=TRUE
           LIMIT 1 FOR UPDATE OF s`,
          [slug],
        );
        if (!active.rows[0]) return { kind: 'not_found' as const };
        const providerConfig = resolveTriggerWebhookProvider(active.rows[0].definition_json);
        const descriptor = getWebhookProvider(providerConfig.provider);
        if (descriptor?.requiresSecretRef && !webhookSecretRef) {
          return { kind: 'secret_required' as const, provider: providerConfig.provider };
        }
        await client.query(
          'UPDATE fl_trigger_subscriptions SET subscription_token_hash=$2,webhook_secret_ref=$3,updated_at=now() WHERE id=$1',
          [active.rows[0].id, sha256Hex(token), webhookSecretRef ?? null],
        );
        await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'admin', action: 'webhook.token_minted', resourceType: 'flow', resourceId: slug, summary: 'Minted webhook trigger token', metadata: { subscription_id: active.rows[0].id, has_secret_ref: webhookSecretRef !== undefined, provider: providerConfig.provider } });
        return {
          kind: 'ok' as const,
          token,
          subscriptionId: active.rows[0].id,
          provider: providerConfig.provider,
          requiresSecretRef: Boolean(descriptor?.requiresSecretRef),
          signatureHeader: descriptor?.signatureHeader ?? 'X-Archway-Signature',
          ingressPath: `/v1/ingress/webhooks/${token}`,
        };
      });
      return outcome;
    }
    const subscription = await withOrgTx(deps.pool, identity.orgId, async client => {
      const updated = await client.query<{ id: string }>(`UPDATE fl_trigger_subscriptions s SET subscription_token_hash=$2,webhook_secret_ref=$3,updated_at=now() FROM fl_flows f WHERE s.org_id=f.org_id AND s.flow_id=f.id AND f.slug=$1 AND f.status='active' AND s.flow_version_id=f.active_version_id AND s.trigger_kind=$4 AND s.schedule_id IS NULL AND s.enabled=TRUE RETURNING s.id`, [slug, sha256Hex(token), webhookSecretRef ?? null, kind]);
      if (updated.rows[0]) {
        await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'admin', action: `${kind}.token_minted`, resourceType: 'flow', resourceId: slug, summary: `Minted ${kind} trigger token`, metadata: { subscription_id: updated.rows[0].id, has_secret_ref: webhookSecretRef !== undefined } });
      }
      return updated;
    });
    if (!subscription.rows[0]) return { kind: 'not_found' as const };
    return {
      kind: 'ok' as const,
      token,
      subscriptionId: subscription.rows[0].id,
      provider: undefined,
      requiresSecretRef: false,
      signatureHeader: undefined,
      ingressPath: `/v1/ingress/${kind === 'form' ? 'forms' : kind}/${token}`,
    };
  };
  const listAgentCallbacksForOrg = async (orgId: string) => {
    const rows = await withOrgTx(deps.pool, orgId, client =>
      client.query<{ value_json: unknown }>(
        'SELECT value_json FROM fl_state_kv WHERE namespace=$1 ORDER BY key LIMIT $2',
        [AGENT_CALLBACKS_NAMESPACE, MAX_CALLBACKS_PER_ORG],
      ),
    );
    const out = [];
    for (const row of rows.rows) {
      const parsed = parseStoredAgentCallback(row.value_json);
      if (parsed) out.push(toPublicAgentCallback(parsed));
    }
    return out;
  };
  const registerAgentCallbackForOrg = async (
    identity: AuthIdentity,
    input: { id?: unknown; url?: unknown; events?: unknown; flowSlug?: unknown },
  ) => {
    const validatedUrl = parseAndValidateCallbackUrl(input.url);
    if (!validatedUrl.ok) return { ok: false as const, status: 422 as const, error: validatedUrl.error };
    if (!Array.isArray(input.events) || input.events.length === 0 || input.events.length > AGENT_CALLBACK_EVENTS.length) {
      return { ok: false as const, status: 422 as const, error: 'invalid_callback_events' };
    }
    const events: AgentCallbackEvent[] = [];
    const seenEvents = new Set<string>();
    for (const ev of input.events) {
      if (!isValidCallbackEvent(ev)) return { ok: false as const, status: 422 as const, error: 'invalid_callback_events' };
      if (!seenEvents.has(ev)) {
        seenEvents.add(ev);
        events.push(ev);
      }
    }
    let flowSlug: string | null = null;
    if (input.flowSlug !== undefined && input.flowSlug !== null) {
      if (typeof input.flowSlug !== 'string' || !slugPattern.test(input.flowSlug)) {
        return { ok: false as const, status: 422 as const, error: 'invalid_flow_slug' };
      }
      flowSlug = input.flowSlug;
    }
    let callbackId: string;
    if (input.id !== undefined && input.id !== null) {
      if (typeof input.id !== 'string' || !AGENT_CALLBACK_ID_RE.test(input.id)) {
        return { ok: false as const, status: 422 as const, error: 'invalid_callback_id' };
      }
      callbackId = input.id;
    } else {
      callbackId = `cb_${randomBytes(8).toString('hex')}`;
    }
    try {
      await resolveAndAssertPublicAddresses(validatedUrl.hostname, deps.callbackDnsLookup);
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'callback_host_forbidden';
      return { ok: false as const, status: 422 as const, error: msg };
    }
    const signingSecret = generateCallbackSigningSecret();
    const encrypted = encryptCallbackSecret(signingSecret, callbackKeyring, identity.orgId, callbackId);
    const version = randomUUID();
    const saved = await withOrgTx(deps.pool, identity.orgId, async client => {
      await acquireCallbackRegistryLockInTx(client, identity.orgId);
      const tsRes = await client.query<{ ts: Date; ts_ms: number | string }>(
        'WITH t AS (SELECT clock_timestamp() AS ts) SELECT ts, (EXTRACT(EPOCH FROM ts) * 1000)::double precision AS ts_ms FROM t',
      );
      const tsDate = tsRes.rows[0]?.ts instanceof Date ? tsRes.rows[0].ts : new Date();
      const rawTsMs = tsRes.rows[0]?.ts_ms;
      const createdAtMs = typeof rawTsMs === 'number' && Number.isFinite(rawTsMs) ? rawTsMs : tsDate.getTime();
      const stored: StoredAgentCallback = {
        id: callbackId,
        version,
        url: validatedUrl.url.toString(),
        events,
        flow_slug: flowSlug,
        created_at: tsDate.toISOString(),
        created_at_ms: createdAtMs,
        created_by: identity.actorId,
        ...encrypted,
      };
      const existing = await client.query<{ key: string }>(
        'SELECT key FROM fl_state_kv WHERE namespace=$1 AND key=$2',
        [AGENT_CALLBACKS_NAMESPACE, callbackId],
      );
      if (!existing.rows[0]) {
        const countRes = await client.query<{ cnt: number }>(
          'SELECT COUNT(*)::integer AS cnt FROM fl_state_kv WHERE namespace=$1',
          [AGENT_CALLBACKS_NAMESPACE],
        );
        if ((countRes.rows[0]?.cnt ?? 0) >= MAX_CALLBACKS_PER_ORG) {
          return { ok: false as const, status: 409 as const, error: 'callback_limit_exceeded' };
        }
      }
      await client.query(
        `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
         VALUES ($1,$2,$3,$4,NULL)
         ON CONFLICT (org_id,namespace,key) DO UPDATE
           SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()`,
        [identity.orgId, AGENT_CALLBACKS_NAMESPACE, callbackId, JSON.stringify(stored)],
      );
      await client.query(
        "DELETE FROM fl_state_kv WHERE namespace=$1 AND value_json->>'callback_id'=$2 AND COALESCE(value_json->>'callback_version','') <> $3",
        [AGENT_CALLBACK_OUTBOX_NAMESPACE, callbackId, version],
      );
      await recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'admin',
        action: 'agent_callback.registered',
        resourceType: 'agent_callback',
        resourceId: callbackId,
        summary: `Registered agent callback ${callbackId}`,
        metadata: { host: validatedUrl.hostname, events, flow_slug: flowSlug },
      });
      await upsertOrgInCallbackRegistryInTx(client, identity.orgId, createdAtMs);
      return { ok: true as const, stored };
    });
    if (!saved.ok) return saved;
    callbackDispatcher.trackOrg(identity.orgId);
    return { ok: true as const, callback: toPublicAgentCallback(saved.stored), signingSecret };
  };
  const deleteAgentCallbackForOrg = async (identity: AuthIdentity, callbackId: string) => {
    if (!AGENT_CALLBACK_ID_RE.test(callbackId)) return { ok: false as const, status: 422 as const, error: 'invalid_callback_id' };
    const deleted = await withOrgTx(deps.pool, identity.orgId, async client => {
      const res = await client.query<{ key: string }>(
        'DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2 RETURNING key',
        [AGENT_CALLBACKS_NAMESPACE, callbackId],
      );
      if (!res.rows[0]) return false;
      await client.query(
        "DELETE FROM fl_state_kv WHERE namespace=$1 AND value_json->>'callback_id'=$2",
        [AGENT_CALLBACK_OUTBOX_NAMESPACE, callbackId],
      );
      await recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'admin',
        action: 'agent_callback.deleted',
        resourceType: 'agent_callback',
        resourceId: callbackId,
        summary: `Deleted agent callback ${callbackId}`,
        metadata: { callback_id: callbackId },
      });
      return true;
    });
    return deleted ? { ok: true as const, id: callbackId } : { ok: false as const, status: 404 as const, error: 'not_found' };
  };
  const manageAgentStateKvForOrg = async (
    identity: AuthIdentity,
    args: { op: 'get' | 'set' | 'delete' | 'list'; namespace: string; key?: string; value?: unknown; ttlSeconds?: number; limit?: number; cursor?: string },
  ): Promise<Record<string, unknown>> => {
    if (!AGENT_KV_NAMESPACE_RE.test(args.namespace)) {
      throw new McpControlPlaneError('invalid_params', 'namespace must start with agent:');
    }
    const injectedNowSec = deps.nowSec ? deps.nowSec() : null;
    if (args.op === 'list') {
      if (!canRead(identity)) throw new McpControlPlaneError('forbidden', 'Forbidden');
      if (args.cursor !== undefined && (typeof args.cursor !== 'string' || !AGENT_KV_KEY_RE.test(args.cursor))) {
        throw new McpControlPlaneError('invalid_params', 'Invalid cursor');
      }
      const limit = Math.trunc(clampFinite(args.limit, 50, 1, 100));
      const rows = await withOrgTx(deps.pool, identity.orgId, client =>
        injectedNowSec !== null
          ? client.query<{ key: string; expires_at: Date | null; updated_at: Date | null }>(
              'SELECT key,expires_at,updated_at FROM fl_state_kv WHERE namespace=$1 AND (expires_at IS NULL OR expires_at > to_timestamp($2::double precision)) AND ($3::text IS NULL OR key > $3) ORDER BY key LIMIT $4',
              [args.namespace, injectedNowSec, args.cursor ?? null, limit + 1],
            )
          : client.query<{ key: string; expires_at: Date | null; updated_at: Date | null }>(
              'SELECT key,expires_at,updated_at FROM fl_state_kv WHERE namespace=$1 AND (expires_at IS NULL OR expires_at > clock_timestamp()) AND ($2::text IS NULL OR key > $2) ORDER BY key LIMIT $3',
              [args.namespace, args.cursor ?? null, limit + 1],
            ),
      );
      const hasMore = rows.rows.length > limit;
      const page = hasMore ? rows.rows.slice(0, limit) : rows.rows;
      const nextCursor = hasMore ? (page[page.length - 1]?.key ?? null) : null;
      return {
        ok: true,
        op: 'list',
        namespace: args.namespace,
        count: page.length,
        hasMore,
        nextCursor,
        keys: page.map(row => ({
          key: row.key,
          expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : row.expires_at ?? null,
          updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at ?? null,
        })),
      };
    }
    if (typeof args.key !== 'string' || !AGENT_KV_KEY_RE.test(args.key)) {
      throw new McpControlPlaneError('invalid_params', 'Invalid state key');
    }
    if (args.op === 'get') {
      if (!canRead(identity)) throw new McpControlPlaneError('forbidden', 'Forbidden');
      const row = await withOrgTx(deps.pool, identity.orgId, client =>
        injectedNowSec !== null
          ? client.query<{ value_json: unknown; expires_at: Date | null; updated_at: Date | null }>(
              'SELECT value_json,expires_at,updated_at FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND (expires_at IS NULL OR expires_at > to_timestamp($3::double precision))',
              [args.namespace, args.key, injectedNowSec],
            )
          : client.query<{ value_json: unknown; expires_at: Date | null; updated_at: Date | null }>(
              'SELECT value_json,expires_at,updated_at FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND (expires_at IS NULL OR expires_at > clock_timestamp())',
              [args.namespace, args.key],
            ),
      );
      const found = row.rows[0];
      if (!found) return { ok: true, op: 'get', found: false, namespace: args.namespace, key: args.key };
      return {
        ok: true,
        op: 'get',
        found: true,
        namespace: args.namespace,
        key: args.key,
        value: found.value_json,
        expiresAt: found.expires_at instanceof Date ? found.expires_at.toISOString() : found.expires_at ?? null,
        updatedAt: found.updated_at instanceof Date ? found.updated_at.toISOString() : found.updated_at ?? null,
      };
    }
    if (!canAuthor(identity)) throw new McpControlPlaneError('forbidden', 'Forbidden');
    if (args.op === 'delete') {
      const deleted = await withOrgTx(deps.pool, identity.orgId, async client => {
        const res = await client.query<{ key: string }>(
          'DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2 RETURNING key',
          [args.namespace, args.key],
        );
        if (res.rows[0]) {
          await recordAuditEvent(client, {
            orgId: identity.orgId,
            actorId: identity.actorId,
            actorRole: identity.orgRole ?? 'editor',
            action: 'agent_kv.deleted',
            resourceType: 'state_kv',
            resourceId: `${args.namespace}/${args.key}`,
            summary: `Deleted agent state key ${args.namespace}/${args.key}`,
            metadata: { namespace: args.namespace, key: args.key },
          });
        }
        return Boolean(res.rows[0]);
      });
      return { ok: true, op: 'delete', namespace: args.namespace, key: args.key, deleted };
    }
    if (args.value === undefined || scanRawSecrets(args.value).length > 0 || containsMintedFlowsCredential(args.value)) {
      throw new McpControlPlaneError('invalid_params', 'Invalid or unsafe state value');
    }
    let encoded: string;
    try {
      encoded = JSON.stringify(args.value);
    } catch {
      throw new McpControlPlaneError('invalid_params', 'State value must be JSON serializable');
    }
    if (encoded === undefined || Buffer.byteLength(encoded, 'utf8') > AGENT_KV_MAX_VALUE_BYTES) {
      throw new McpControlPlaneError('invalid_params', 'State value exceeds 64 KiB limit');
    }
    let ttlSeconds: number | null = null;
    if (args.ttlSeconds !== undefined) {
      if (!Number.isSafeInteger(args.ttlSeconds) || args.ttlSeconds < 1 || args.ttlSeconds > 2_592_000) {
        throw new McpControlPlaneError('invalid_params', 'Invalid ttlSeconds');
      }
      ttlSeconds = args.ttlSeconds;
    }
    const persistedExpiresAtSec = await withOrgTx(deps.pool, identity.orgId, async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('agent-kv:' || $1, 0))", [identity.orgId]);
      let txNowSec: number;
      if (deps.nowSec) {
        txNowSec = deps.nowSec();
      } else {
        const clk = await client.query<{ now_sec: number }>(
          'SELECT EXTRACT(EPOCH FROM clock_timestamp())::double precision AS now_sec',
        );
        txNowSec = clk.rows[0]?.now_sec ?? Date.now() / 1000;
      }
      const expiresAtSec = ttlSeconds !== null ? txNowSec + ttlSeconds : null;
      await client.query(
        "DELETE FROM fl_state_kv WHERE namespace LIKE 'agent:%' AND expires_at IS NOT NULL AND expires_at <= to_timestamp($1::double precision)",
        [txNowSec],
      );
      const exists = await client.query<{ key: string }>(
        'SELECT key FROM fl_state_kv WHERE namespace=$1 AND key=$2',
        [args.namespace, args.key],
      );
      if (!exists.rows[0]) {
        const countRes = await client.query<{ cnt: number }>(
          "SELECT COUNT(*)::integer AS cnt FROM fl_state_kv WHERE namespace LIKE 'agent:%'",
        );
        if ((countRes.rows[0]?.cnt ?? 0) >= AGENT_KV_MAX_KEYS_PER_ORG) {
          throw new McpControlPlaneError('tool_error', 'agent_kv_limit_exceeded');
        }
      }
      await client.query(
        `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
         VALUES ($1,$2,$3,$4,CASE WHEN $5::double precision IS NULL THEN NULL ELSE to_timestamp($5) END)
         ON CONFLICT (org_id,namespace,key) DO UPDATE
           SET value_json=EXCLUDED.value_json,expires_at=EXCLUDED.expires_at,updated_at=now()`,
        [identity.orgId, args.namespace, args.key, encoded, expiresAtSec],
      );
      await recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'editor',
        action: 'agent_kv.set',
        resourceType: 'state_kv',
        resourceId: `${args.namespace}/${args.key}`,
        summary: `Updated agent state key ${args.namespace}/${args.key}`,
        metadata: { namespace: args.namespace, key: args.key, has_ttl: expiresAtSec !== null },
      });
      return expiresAtSec;
    });
    return {
      ok: true,
      op: 'set',
      namespace: args.namespace,
      key: args.key,
      expiresAt: persistedExpiresAtSec !== null ? new Date(persistedExpiresAtSec * 1000).toISOString() : null,
    };
  };
  app.get('/v1/agent-callbacks', async (c) => {
    const identity = c.get('identity');
    if (!canRead(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const callbacks = await listAgentCallbacksForOrg(identity.orgId);
    return c.json({ ok: true, count: callbacks.length, callbacks });
  });
  app.post('/v1/agent-callbacks', async (c) => {
    const identity = c.get('identity');
    if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const body = await jsonBody(c.req.raw);
    if (!object(body)) return invalid('Invalid agent callback request');
    const allowedKeys = new Set(['id', 'url', 'events', 'flow_slug', 'flowSlug']);
    if (Object.keys(body).some(k => !allowedKeys.has(k))) return invalid('Invalid agent callback request');
    if (body.flow_slug !== undefined && body.flowSlug !== undefined && body.flow_slug !== body.flowSlug) {
      return invalid('Conflicting flow_slug and flowSlug fields');
    }
    const registered = await registerAgentCallbackForOrg(identity, {
      id: body.id,
      url: body.url,
      events: body.events,
      flowSlug: body.flow_slug ?? body.flowSlug,
    });
    if (!registered.ok) return c.json({ ok: false, error: registered.error }, registered.status);
    return c.json({ ok: true, callback: registered.callback, signing_secret: registered.signingSecret }, 201);
  });
  app.delete('/v1/agent-callbacks/:id', async (c) => {
    const identity = c.get('identity');
    if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const deleted = await deleteAgentCallbackForOrg(identity, c.req.param('id'));
    if (!deleted.ok) return c.json({ ok: false, error: deleted.error }, deleted.status);
    return c.json({ ok: true, id: deleted.id, deleted: true });
  });
  app.post('/v1/flows/:slug/webhook-token', async (c) => {
    const identity = c.get('identity'); if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const text = await c.req.text(); let body: unknown; try { body = text.trim() ? JSON.parse(text) : {}; } catch { return invalid('Invalid JSON'); }
    if (!object(body) || (body.webhook_secret_ref !== undefined && (typeof body.webhook_secret_ref !== 'string' || !SECRET_REF_RE.test(body.webhook_secret_ref)))) return invalid('Invalid webhook secret reference');
    const outcome = await mintTriggerTokenForOrg(
      identity,
      c.req.param('slug'),
      'webhook',
      typeof body.webhook_secret_ref === 'string' ? body.webhook_secret_ref : undefined,
    );
    if (outcome.kind === 'not_found') return c.json({ ok: false, error: 'not_found' }, 404);
    if (outcome.kind === 'secret_required') {
      return c.json({ ok: false, error: 'webhook_secret_ref_required', provider: outcome.provider }, 422);
    }
    if (outcome.kind === 'secret_unresolvable') {
      return c.json({ ok: false, error: 'webhook_secret_ref_unresolvable' }, 422);
    }
    return c.json({
      ok: true,
      token: outcome.token,
      subscription_id: outcome.subscriptionId,
      flow_slug: c.req.param('slug'),
      provider: outcome.provider,
      requires_secret_ref: outcome.requiresSecretRef,
      signature_header: outcome.signatureHeader,
      ingress_path: outcome.ingressPath,
    }, 201);
  });
  const mintTriggerTokenRoute = (triggerKind: 'form' | 'chat' | 'email') => async (c: import('hono').Context<{ Variables: Variables }>) => {
    const identity = c.get('identity'); if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const slug = c.req.param('slug'); if (!slug) return invalid('Invalid flow slug');
    const text = await c.req.text(); let body: unknown; try { body = text.trim() ? JSON.parse(text) : {}; } catch { return invalid('Invalid JSON'); }
    if (!object(body) || (body.webhook_secret_ref !== undefined && (typeof body.webhook_secret_ref !== 'string' || !SECRET_REF_RE.test(body.webhook_secret_ref)))) return invalid('Invalid webhook secret reference');
    if (triggerKind === 'email' && body.webhook_secret_ref === undefined) return c.json({ ok: false, error: 'webhook_secret_ref_required' }, 422);
    const outcome = await mintTriggerTokenForOrg(
      identity,
      slug,
      triggerKind,
      typeof body.webhook_secret_ref === 'string' ? body.webhook_secret_ref : undefined,
    );
    if (outcome.kind === 'secret_unresolvable') {
      return c.json({ ok: false, error: 'webhook_secret_ref_unresolvable' }, 422);
    }
    return outcome.kind === 'ok'
      ? c.json({ ok: true, token: outcome.token, subscription_id: outcome.subscriptionId, flow_slug: slug, ingress_path: outcome.ingressPath }, 201)
      : c.json({ ok: false, error: 'not_found' }, 404);
  };
  app.post('/v1/flows/:slug/form-token', mintTriggerTokenRoute('form'));
  app.post('/v1/flows/:slug/chat-token', mintTriggerTokenRoute('chat'));
  app.post('/v1/flows/:slug/email-token', mintTriggerTokenRoute('email'));
  const validateDraftDefinition = async (
    orgId: string,
    definition: ObjectValue,
    subflows: Record<string, ObjectValue>,
  ): Promise<
    | { readonly errorResponse: Response }
    | { readonly capturedGenerations: ReadonlyMap<string, CapturedDiscoveryGen> }
  > => {
    const resolved = await resolveValidatorForDefinitions(orgId, [definition, ...Object.values(subflows)], subflows, { allowDraftConnectFallback: true });
    if (!resolved.ok) return { errorResponse: resolved.errorResponse };
    const result = resolved.validator.validateFlow(definition);
    if (!result.ok) return { errorResponse: Response.json(result, { status: 422 }) };
    const subflowCheck = validateExternalSubflows(resolved.legacyPatternsValidator, subflows);
    if (!subflowCheck.ok) return { errorResponse: Response.json({ ok: false, findings: subflowCheck.findings }, { status: 422 }) };
    return { capturedGenerations: resolved.capturedGenerations };
  };
  const insertDraftVersion = async (
    client: PoolClient,
    identity: AuthIdentity,
    flow: FlowRow,
    definition: ObjectValue,
  ): Promise<DraftVersionRow | undefined> => {
    const canonicalDefinition = canonicalizeExternalSubflowPins(definition);
    const inserted = await client.query<DraftVersionRow>(`INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,schema_pins_json,published_by) VALUES ($1,$2,$3,(SELECT COALESCE(MAX(version_num),0)+1 FROM fl_flow_versions WHERE flow_id=$3),$4,$5,$6,$7) RETURNING id,version_num,definition_json,content_sha256`, [randomUUID(), identity.orgId, flow.id, JSON.stringify(canonicalDefinition), sha256Hex(canonicalizeJson(canonicalDefinition)), '{}', identity.actorId]);
    const row = inserted.rows[0];
    if (row) {
      await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'editor', action: 'flow.version_created', resourceType: 'flow_version', resourceId: row.id, summary: `Created version for ${flow.slug}`, metadata: { flow_slug: flow.slug, content_sha256: row.content_sha256 } });
    }
    return row;
  };
  const rawSecretFindings = (definition: unknown): Response | null => {
    const secrets = scanRawSecrets(definition);
    return secrets.length
      ? Response.json({ ok: false, findings: secrets.map((finding) => ({ ...finding, severity: 'error', rule: 'R10_NO_RAW_SECRETS' })) }, { status: 422 })
      : null;
  };
  app.post('/v1/flows', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const body = await jsonBody(c.req.raw);
    if (!object(body)) return invalid('Invalid flow');
    const { definition, ...meta } = body;
    if (scanRawSecrets(meta).length > 0 || typeof body.slug !== 'string' || !slugPattern.test(body.slug) || !nonempty(body.title) || body.title.length > 160 || (body.description !== undefined && (typeof body.description !== 'string' || body.description.length > 1000))) return invalid('Invalid flow');
    if (definition !== undefined) {
      const secretsResponse = rawSecretFindings(definition);
      if (secretsResponse) return secretsResponse;
      if (!object(definition) || definition.slug !== body.slug) return invalid('Flow slug mismatch');
    }
    const subflows = definition === undefined ? {} : await loadExternalSubflowsForDefinitions(identity.orgId, [definition]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let capturedGenerations: ReadonlyMap<string, CapturedDiscoveryGen> = new Map();
      if (definition !== undefined) {
        const validated = await validateDraftDefinition(identity.orgId, definition, subflows);
        if ('errorResponse' in validated) return validated.errorResponse;
        capturedGenerations = validated.capturedGenerations;
      }
      try {
        const created = await withOrgTx(deps.pool, identity.orgId, async (client) => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
          assertCapturedGenerationsCurrent(capturedGenerations);
          const inserted = await client.query<FlowRow>(`INSERT INTO fl_flows (id, org_id, slug, title, description, status) VALUES ($1,$2,$3,$4,$5,'draft') RETURNING id,slug,title,description,status,active_version_id`, [randomUUID(), identity.orgId, body.slug, body.title, body.description ?? null]);
          const flow = inserted.rows[0];
          if (!flow) throw new Error('Flow insert returned no row');
          await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'editor', action: 'flow.created', resourceType: 'flow', resourceId: flow.slug, summary: `Created flow ${flow.slug}`, metadata: { flow_id: flow.id } });
          if (definition === undefined) return flow;
          const version = await insertDraftVersion(client, identity, flow, definition);
          if (!version) throw new Error('Flow version insert returned no row');
          assertCapturedGenerationsCurrent(capturedGenerations);
          return { ...flow, version };
        });
        return c.json(created, 201);
      } catch (error) {
        if (error instanceof DiscoverySupersededError) continue;
        if (object(error) && error.code === '23505') {
          return c.json({ ok: false, error: 'slug_already_exists' }, 409);
        }
        throw error;
      }
    }
    return c.json({ ok: false, error: 'connect_discovery_superseded' }, 503);
  });
  app.post('/v1/flows/:slug/versions', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const input = await jsonBody(c.req.raw);
    const definition = object(input) && 'definition' in input ? input.definition : input;
    const secretsResponse = rawSecretFindings(definition);
    if (secretsResponse) return secretsResponse;
    if (!object(definition) || definition.slug !== c.req.param('slug')) return invalid('Flow slug mismatch');
    const verSubflows = await loadExternalSubflowsForDefinitions(identity.orgId, [definition]);
    let versionResult:
      | null
      | { readonly retryDiscovery: true }
      | { readonly ok: true; readonly row: DraftVersionRow } = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const validated = await validateDraftDefinition(identity.orgId, definition, verSubflows);
      if ('errorResponse' in validated) return validated.errorResponse;
      versionResult = await withOrgTx(deps.pool, identity.orgId, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
        assertCapturedGenerationsCurrent(validated.capturedGenerations);
        const flow = await client.query<FlowRow>('SELECT id,slug,title,description,status,active_version_id FROM fl_flows WHERE slug=$1 FOR UPDATE', [c.req.param('slug')]);
        assertCapturedGenerationsCurrent(validated.capturedGenerations);
        if (!flow.rows[0]) return null;
        const row = await insertDraftVersion(client, identity, flow.rows[0], definition);
        assertCapturedGenerationsCurrent(validated.capturedGenerations);
        return row ? { ok: true as const, row } : null;
      }).catch((err: unknown) => {
        if (err instanceof DiscoverySupersededError) return { retryDiscovery: true as const };
        throw err;
      });
      if (versionResult && 'retryDiscovery' in versionResult) continue;
      break;
    }
    if (versionResult && 'retryDiscovery' in versionResult) {
      return c.json({ ok: false, error: 'connect_discovery_superseded' }, 503);
    }
    return versionResult ? c.json(versionResult.row, 201) : c.json({ ok: false, error: 'not_found' }, 404);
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
    const loadCandidate = async (versionId: string | null) =>
      withOrgTx(deps.pool, identity.orgId, async (client) => {
        const row = await client.query<{
          flow_id: string;
          id: string;
          definition_json: ObjectValue;
          version_num: number;
          active_version_id: string | null;
          active_version_num: number | null;
        }>(
          `SELECT f.id AS flow_id, v.id, v.definition_json, v.version_num, f.active_version_id, av.version_num AS active_version_num
           FROM fl_flows f
           JOIN fl_flow_versions v ON v.org_id = f.org_id AND v.flow_id = f.id
           LEFT JOIN fl_flow_versions av ON av.org_id = f.org_id AND av.flow_id = f.id AND av.id = f.active_version_id
           WHERE f.slug = $1 AND ($2::text IS NULL OR v.id = $2)
           ORDER BY v.version_num DESC LIMIT 1`,
          [c.req.param('slug'), versionId],
        );
        const found = row.rows[0];
        if (!found) return null;
        const hasStrictMarker = await hasStrictHttpV1Marker(client, found.id);
        const wasPreviouslyActivated =
          found.active_version_id === found.id ||
          (await wasVersionPreviouslyActivated(client, found.flow_id, found.id));
        return { ...found, hasStrictMarker, wasPreviouslyActivated };
      });
    let candidate = await loadCandidate(requestedVersion);
    let result:
      | null
      | { readonly findings: unknown }
      | { readonly retryDiscovery: true }
      | { readonly retryCandidate: { flow_id: string; id: string; definition_json: ObjectValue; version_num: number; active_version_id: string | null; active_version_num: number | null; hasStrictMarker: boolean; wasPreviouslyActivated: boolean } }
      | { readonly ok: true; readonly flow_version_id: string; readonly targetScheduleIds: string[] } = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const pubSubflows = candidate
        ? await loadExternalSubflowsForDefinitions(identity.orgId, [candidate.definition_json])
        : {};
      if (candidate) {
        const def = candidate.definition_json;
        const earlyBlockers = findUnresolvedMigrationBlockers(def, pubSubflows);
        if (earlyBlockers.blockers.length > 0) {
          return c.json(unresolvedMigrationBlockersResponse(earlyBlockers), 422);
        }
        const earlyAccountCheck = await withOrgTx(deps.pool, identity.orgId, async (earlyClient) => {
          return findPublishAccountFindings(earlyClient, def, pubSubflows);
        });
        if (earlyAccountCheck.length > 0) {
          const stepIds = earlyAccountCheck.map(f => f.stepId);
          const message = earlyAccountCheck.length === 1
            ? `${earlyAccountCheck[0]!.message} Connect the account or choose another one.`
            : `${earlyAccountCheck.length} steps need a connected account before this flow can go live. Connect the accounts or choose other ones.`;
          return c.json({ ok: false, message, steps: stepIds, findings: earlyAccountCheck }, 422);
        }
      }
      const candidateRequiresV2 =
        candidate !== null && definitionRequiresV2Bridge(candidate.definition_json, pubSubflows);
      const isRollback =
        requestedVersion !== null &&
        candidate !== null &&
        candidate.wasPreviouslyActivated &&
        candidate.active_version_num !== null &&
        Number(candidate.version_num) < Number(candidate.active_version_num);
      const allowLegacyPatternsForPublish =
        candidate !== null && candidate.wasPreviouslyActivated;
      const isLegacyRollback =
        isRollback &&
        candidate !== null &&
        !candidate.hasStrictMarker &&
        !candidateRequiresV2;
      const resolvedPub =
        candidate && !isLegacyRollback
          ? await resolveValidatorForDefinitions(
              identity.orgId,
              [candidate.definition_json, ...Object.values(pubSubflows)],
              pubSubflows,
              { allowLegacyPatterns: allowLegacyPatternsForPublish },
            )
          : {
              ok: true as const,
              validator: isLegacyRollback ? makeLegacyMainValidator(true) : validator,
              legacyPatternsValidator: makeLegacyMainValidator(true),
              capturedGenerations: new Map<string, CapturedDiscoveryGen>(),
            };
      if (!resolvedPub.ok) return resolvedPub.errorResponse;
      const publishValidator = resolvedPub.validator;
      const expectedVersionId = candidate?.id ?? null;
      result = await withOrgTx(deps.pool, identity.orgId, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
        assertCapturedGenerationsCurrent(resolvedPub.capturedGenerations);
        const flow = await client.query<FlowRow>('SELECT id,slug,title,description,status,active_version_id FROM fl_flows WHERE slug=$1 FOR UPDATE', [c.req.param('slug')]);
        if (!flow.rows[0]) return null;
        const versions = await client.query<VersionRow & { version_num?: number }>('SELECT id,definition_json,content_sha256,version_num FROM fl_flow_versions WHERE flow_id=$1 AND ($2::text IS NULL OR id=$2) ORDER BY version_num DESC LIMIT 1', [flow.rows[0].id, requestedVersion]);
        const version = versions.rows[0];
        if (!version) return null;
        const activeVerRes = flow.rows[0].active_version_id
          ? await client.query<{ version_num: number }>('SELECT version_num FROM fl_flow_versions WHERE id=$1', [flow.rows[0].active_version_id])
          : null;
        const activeVersionNumNow = activeVerRes?.rows[0] ? Number(activeVerRes.rows[0].version_num) : null;
        const versionNumNow = Number(version.version_num ?? 0);
        const markerNow = await hasStrictHttpV1Marker(client, version.id);
        const isOlderRequestedNow =
          requestedVersion !== null &&
          activeVersionNumNow !== null &&
          versionNumNow < activeVersionNumNow;
        const wasActivatedNow =
          flow.rows[0].active_version_id === version.id ||
          (await wasVersionPreviouslyActivated(client, flow.rows[0].id, version.id));
        const isRollbackNow = isOlderRequestedNow && wasActivatedNow;
        const allowLegacyPatternsNow = wasActivatedNow;
        const isLegacyRollbackNow =
          isRollbackNow &&
          !markerNow &&
          !definitionRequiresV2Bridge(version.definition_json, pubSubflows);
        if (
          expectedVersionId !== version.id ||
          isRollbackNow !== isRollback ||
          allowLegacyPatternsNow !== allowLegacyPatternsForPublish ||
          isLegacyRollbackNow !== isLegacyRollback
        ) {
          return {
            retryCandidate: {
              flow_id: flow.rows[0].id,
              id: version.id,
              definition_json: version.definition_json,
              version_num: versionNumNow,
              active_version_id: flow.rows[0].active_version_id,
              active_version_num: activeVersionNumNow,
              hasStrictMarker: markerNow,
              wasPreviouslyActivated: wasActivatedNow,
            },
          };
        }
        assertCapturedGenerationsCurrent(resolvedPub.capturedGenerations);
        const secrets = scanRawSecrets(version.definition_json);
        if (secrets.length) return { findings: { ok: false, findings: secrets.map((finding) => ({ ...finding, severity: 'error', rule: 'R10_NO_RAW_SECRETS' })) } };
        const blockers = findUnresolvedMigrationBlockers(version.definition_json, pubSubflows);
        if (blockers.blockers.length > 0) {
          return { findings: unresolvedMigrationBlockersResponse(blockers) };
        }
        const findings = publishValidator.validateFlow(version.definition_json);
        if (!findings.ok) return { findings };
        const accountFindings = await findPublishAccountFindings(client, version.definition_json, pubSubflows);
        if (accountFindings.length > 0) {
          const stepIds = accountFindings.map(f => f.stepId);
          const message = accountFindings.length === 1
            ? `${accountFindings[0]!.message} Connect the account or choose another one.`
            : `${accountFindings.length} steps need a connected account before this flow can go live. Connect the accounts or choose other ones.`;
          return { findings: { ok: false, message, steps: stepIds, findings: accountFindings } };
        }
        const pubSubflowCheck = validateExternalSubflows(resolvedPub.legacyPatternsValidator, pubSubflows);
        if (!pubSubflowCheck.ok) return { findings: { ok: false, findings: pubSubflowCheck.findings } };
        const errorFlow = await resolveErrorFlowId(client, flow.rows[0].slug, version.definition_json);
        if (!errorFlow.ok) return { findings: { ok: false, error: errorFlow.error, findings: [{ rule: 'ERROR_FLOW_REF', severity: 'error', path: '$.errorFlowSlug', message: errorFlow.error }] } };
        if (object(version.definition_json.trigger) && version.definition_json.trigger.type === 'poll') {
          const existingResources = await currentResources(client);
          const hasConflictingSchedule = (existingResources.schedules ?? []).some(
            schedule => schedule.flowSlug === flow.rows[0]?.slug,
          );
          if (hasConflictingSchedule) {
            return {
              findings: {
                ok: false,
                findings: [
                  {
                    rule: 'CONFIG_POLL_SCHEDULE_CONFLICT',
                    severity: 'error',
                    path: '$.trigger',
                    message: 'Remove explicit schedules targeting this flow before publishing a poll trigger',
                  },
                ],
              },
            };
          }
        }
        assertCapturedGenerationsCurrent(resolvedPub.capturedGenerations);
        await client.query(`UPDATE fl_flows SET active_version_id=$2,error_flow_id=$3,status='active',updated_at=now() WHERE id=$1`, [flow.rows[0].id, version.id, errorFlow.errorFlowId]);
        await markVersionActivated(client, identity.orgId, version.id);
        const shouldMarkStrict = (strictHttpActivation || candidateRequiresV2) && !isLegacyRollback;
        if (shouldMarkStrict) {
          await markVersionStrictHttpV1(client, identity.orgId, version.id);
        }
        await syncSubscription(client, identity.orgId, flow.rows[0].id, version.id, version.definition_json);
        const current = await currentResources(client);
        const regularScheduleOps = await syncSchedules(
          client,
          identity.orgId,
          (current.schedules ?? []).filter((schedule) => schedule.flowSlug === flow.rows[0]?.slug),
          flow.rows[0].id,
          {
            actionVersion: isLegacyRollback ? LEGACY_SCHEDULE_ACTION_VERSION : effectiveScheduleActionVersion,
            markStrict: shouldMarkStrict,
            allowDowngrade: isLegacyRollback,
          },
        );
        const pollScheduleOps = await syncPollSchedules(client, identity.orgId, flow.rows[0].id, {
          actionVersion: isLegacyRollback ? LEGACY_POLL_ACTION_VERSION : effectivePollActionVersion,
          markStrict: shouldMarkStrict,
          allowDowngrade: isLegacyRollback,
        });
        const scheduleOps = mergeSchedulePlans(regularScheduleOps, pollScheduleOps);
        await enqueueScheduleOutbox(client, identity.orgId, scheduleOps);
        const explicitScheduleIds = new Set<string>([
          ...scheduleOps.toSync.map(req => req.scheduleId),
          ...scheduleOps.toDelete.map(del => del.scheduleId),
        ]);
        const owned = await collectOwnedOutboxScheduleIds(
          client,
          new Set([flow.rows[0].id]),
          new Set([flow.rows[0].slug]),
          explicitScheduleIds,
        );
        await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'admin', action: 'flow.published', resourceType: 'flow', resourceId: flow.rows[0].slug, summary: `Published flow ${flow.rows[0].slug}`, metadata: { flow_version_id: version.id, content_sha256: version.content_sha256 } });
        assertCapturedGenerationsCurrent(resolvedPub.capturedGenerations);
        return { ok: true as const, flow_version_id: version.id, targetScheduleIds: [...owned] };
      }).catch((err: unknown) => {
        if (err instanceof DiscoverySupersededError) return { retryDiscovery: true as const };
        throw err;
      });
      if (result && 'retryCandidate' in result) {
        candidate = result.retryCandidate;
        continue;
      }
      if (result && 'retryDiscovery' in result) {
        continue;
      }
      break;
    }
    if (!result) return c.json({ ok: false, error: 'not_found' }, 404);
    if ('retryDiscovery' in result) return c.json({ ok: false, error: 'connect_discovery_superseded' }, 503);
    if ('retryCandidate' in result) return c.json({ ok: false, error: 'publish_version_changed' }, 409);
    if ('findings' in result) return c.json(result.findings, 422);
    await drainScheduleOutbox(identity.orgId, new Set(result.targetScheduleIds));
    const vendorReport = await vendorWebhooks
      .reconcile(identity.orgId, c.req.param('slug'), { actorId: identity.actorId, actorRole: identity.orgRole ?? 'admin' })
      .then(outcome => vendorWebhookReport(outcome), () => ({ webhooks: [] as readonly VendorWebhookStatusView[], reconcile: 'failed' as const }));
    return c.json({
      ok: true,
      flow_version_id: result.flow_version_id,
      ...(vendorReport.webhooks.length > 0 ? { vendor_webhooks: vendorReport.webhooks } : {}),
      ...(vendorReport.reconcile === undefined ? {} : { vendor_webhook_reconcile: vendorReport.reconcile }),
    });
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
    let ownedConfigScheduleIds: Set<string> | undefined;
    let prunedFlowSlugs: string[] = [];
    let reconcileFlowSlugs: string[] = [];
    let errorFlowFailure: { ok: false; conflict: false; code: 'VALIDATION_ERROR'; error: string; findings: Array<{ rule: string; severity: 'error'; path: string; message: string }> } | null = null;
    const collectOwnedConfigSchedules = async (client: PoolClient, ops: ScheduleSyncPlan): Promise<Set<string> | undefined> => {
      if (body.prune === true) return undefined;
      const explicitScheduleIds = new Set<string>([
        ...ops.toSync.map(req => req.scheduleId),
        ...ops.toDelete.map(del => del.scheduleId),
      ]);
      const desiredRes = object(desired) && object(desired.resources) ? desired.resources : null;
      const desiredFlowSlugs = new Set<string>();
      if (desiredRes && Array.isArray(desiredRes.schedules)) {
        for (const sched of desiredRes.schedules) {
          if (object(sched) && typeof sched.slug === 'string') explicitScheduleIds.add(sched.slug);
        }
      }
      if (desiredRes && Array.isArray(desiredRes.flows)) {
        for (const fl of desiredRes.flows) {
          if (object(fl) && typeof fl.slug === 'string') desiredFlowSlugs.add(fl.slug);
        }
      }
      const desiredFlowIds = new Set<string>();
      if (desiredFlowSlugs.size > 0) {
        const flowRows = await client.query<{ id: string }>('SELECT id FROM fl_flows WHERE slug = ANY($1::text[])', [[...desiredFlowSlugs]]);
        for (const row of flowRows.rows) desiredFlowIds.add(row.id);
      }
      return collectOwnedOutboxScheduleIds(client, desiredFlowIds, desiredFlowSlugs, explicitScheduleIds);
    };
    const desiredFlows =
      object(desired) && object(desired.resources) && Array.isArray(desired.resources.flows)
        ? desired.resources.flows
        : [];
    const desiredSchedules =
      object(desired) && object(desired.resources) && Array.isArray(desired.resources.schedules)
        ? desired.resources.schedules
        : [];
    const desiredFlowSlugSet = new Set<string>();
    for (const fl of desiredFlows) {
      if (object(fl) && typeof fl.slug === 'string') desiredFlowSlugSet.add(fl.slug);
    }
    const desiredScheduleBySlug = new Map<string, Record<string, unknown>>();
    for (const sched of desiredSchedules) {
      if (object(sched) && typeof sched.slug === 'string') {
        desiredScheduleBySlug.set(sched.slug, sched);
      }
    }
    const isEffectiveLegacyRepair = (row: { schedule_id: string; flow_slug: string }): boolean => {
      const managed = desiredScheduleBySlug.get(row.schedule_id);
      if (!managed) return body.prune !== true;
      if (managed.enabled === false) return false;
      return typeof managed.flowSlug === 'string' && managed.flowSlug === row.flow_slug;
    };
    const referencedExistingSlugs = new Set<string>();
    if (body.prune !== true) {
      for (const sched of desiredSchedules) {
        if (
          object(sched) &&
          typeof sched.flowSlug === 'string' &&
          sched.enabled !== false &&
          !desiredFlowSlugSet.has(sched.flowSlug)
        ) {
          referencedExistingSlugs.add(sched.flowSlug);
        }
      }
    }
    const loadReferencedExistingFlows = async (
      client: PoolClient,
    ): Promise<{
      flows: Map<string, { definition: ObjectValue; sha256: string }>;
      changedScheduleTargetSlugs: Set<string>;
    }> => {
      const out = new Map<string, { definition: ObjectValue; sha256: string }>();
      const changedScheduleTargetSlugs = new Set<string>();
      const latestSnapRes = await client.query<{ snapshot_json: FlowsConfigResources }>(
        'SELECT snapshot_json FROM fl_config_revisions ORDER BY applied_at DESC, id DESC LIMIT 1',
      );
      const priorSchedulesBySlug = new Map<string, Record<string, unknown>>();
      for (const sched of latestSnapRes.rows[0]?.snapshot_json?.schedules ?? []) {
        if (object(sched) && typeof sched.slug === 'string') {
          priorSchedulesBySlug.set(sched.slug, sched);
        }
      }
      if (body.prune !== true) {
        for (const sched of desiredSchedules) {
          if (
            !object(sched) ||
            typeof sched.slug !== 'string' ||
            typeof sched.flowSlug !== 'string' ||
            sched.enabled === false ||
            desiredFlowSlugSet.has(sched.flowSlug)
          ) {
            continue;
          }
          const prior = priorSchedulesBySlug.get(sched.slug);
          let changed = !prior || prior.enabled === false;
          if (!changed) {
            try {
              changed = canonicalizeJson(prior) !== canonicalizeJson(sched);
            } catch {
              changed = true;
            }
          }
          if (changed) changedScheduleTargetSlugs.add(sched.flowSlug);
        }
      }
      const slugsToLoad = new Set<string>(referencedExistingSlugs);
      if (body.prune !== true && strictHttpActivation) {
        const legacyTargets = await client.query<{ schedule_id: string; flow_slug: string }>(
          `SELECT s.schedule_id, f.slug AS flow_slug
           FROM fl_trigger_subscriptions s
           JOIN fl_flows f ON f.org_id = s.org_id AND f.id = s.flow_id
           WHERE s.schedule_id IS NOT NULL
             AND s.trigger_kind = 'schedule'
             AND s.enabled = TRUE
             AND f.status = 'active'
             AND (s.filter_ast IS NULL OR COALESCE((s.filter_ast->>'actionVersion')::int, 0) < $1)`,
          [effectiveScheduleActionVersion],
        );
        for (const row of legacyTargets.rows) {
          if (isEffectiveLegacyRepair(row) && !desiredFlowSlugSet.has(row.flow_slug)) {
            slugsToLoad.add(row.flow_slug);
          }
        }
        const legacyPollTargets = await client.query<{ schedule_id: string; flow_slug: string }>(
          `SELECT s.schedule_id, f.slug AS flow_slug
           FROM fl_trigger_subscriptions s
           JOIN fl_flows f ON f.org_id = s.org_id AND f.id = s.flow_id
           WHERE s.schedule_id IS NOT NULL
             AND s.trigger_kind = 'poll'
             AND s.enabled = TRUE
             AND f.status = 'active'
             AND (s.filter_ast IS NULL OR COALESCE((s.filter_ast->>'actionVersion')::int, 0) < $1)`,
          [effectivePollActionVersion],
        );
        for (const row of legacyPollTargets.rows) {
          if (!desiredFlowSlugSet.has(row.flow_slug)) {
            slugsToLoad.add(row.flow_slug);
          }
        }
      }
      if (slugsToLoad.size === 0) return { flows: out, changedScheduleTargetSlugs };
      const rows = await client.query<{ slug: string; definition_json: ObjectValue }>(
        `SELECT f.slug, v.definition_json
         FROM fl_flows f
         JOIN fl_flow_versions v ON v.org_id = f.org_id AND v.id = f.active_version_id
         WHERE f.status = 'active' AND f.slug = ANY($1::text[])
         ORDER BY f.slug`,
        [[...slugsToLoad]],
      );
      for (const row of rows.rows) {
        out.set(row.slug, {
          definition: row.definition_json,
          sha256: sha256Hex(canonicalizeJson(row.definition_json)),
        });
      }
      return { flows: out, changedScheduleTargetSlugs };
    };
    const initialPreload =
      body.prune !== true
        ? await withOrgTx(deps.pool, identity.orgId, loadReferencedExistingFlows)
        : {
            flows: new Map<string, { definition: ObjectValue; sha256: string }>(),
            changedScheduleTargetSlugs: new Set<string>(),
          };
    let preloadedReferenced = initialPreload.flows;
    let preloadedChangedScheduleSlugs = initialPreload.changedScheduleTargetSlugs;
    let result:
      | (ReturnType<typeof planApply> & { warnings?: Array<{ rule: string; path: string; message: string }> })
      | (UnresolvedMigrationBlockersResponse & { conflict: false; code: 'VALIDATION_ERROR' })
      | { ok: false; conflict: false; code: 'VALIDATION_ERROR'; error: string; findings: Array<{ rule: string; severity: 'error'; path: string; message: string }> }
      | { ok: false; conflict: true; code: 'CONFIG_TARGET_FLOW_CHANGED'; error: string }
      | { retryDiscovery: true }
      | { retryReferenced: { flows: Map<string, { definition: ObjectValue; sha256: string }>; changedScheduleTargetSlugs: Set<string> } }
      | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const explicitReferencedDefs: unknown[] = [];
      const legacyOnlyReferencedBySlug = new Map<string, ObjectValue>();
      for (const [slug, entry] of preloadedReferenced) {
        if (preloadedChangedScheduleSlugs.has(slug)) {
          explicitReferencedDefs.push(entry.definition);
        } else {
          legacyOnlyReferencedBySlug.set(slug, entry.definition);
        }
      }
      const desiredScheduleTargetSlugs = new Set<string>(
        desiredSchedules
          .filter((s): s is ObjectValue => object(s) && s.enabled !== false && typeof s.flowSlug === 'string')
          .map(s => s.flowSlug as string),
      );
      const requiredBaseDefs: unknown[] = [...desiredFlows, ...explicitReferencedDefs];
      const requiredSubflows = await loadExternalSubflowsForDefinitions(identity.orgId, requiredBaseDefs);
      const desiredBlockers = findUnresolvedMigrationBlockersInConfigFlows(
        desiredFlows,
        flow => selectSubflowsForDefinition(flow, requiredSubflows),
      );
      if (desiredBlockers.blockers.length > 0) {
        return c.json(
          {
            ...unresolvedMigrationBlockersResponse(desiredBlockers),
            conflict: false,
            code: 'VALIDATION_ERROR',
          },
          422,
        );
      }
      const defRequiresV2InBatch = (def: unknown): boolean => {
        if (!object(def)) return false;
        const ownSubflows = selectSubflowsForDefinition(def, requiredSubflows);
        const isScheduled =
          typeof def.slug === 'string' && desiredScheduleTargetSlugs.has(def.slug);
        return definitionRequiresV2Bridge(def, ownSubflows, { isScheduleInvocation: isScheduled });
      };
      const strictBaseDefs = strictHttpActivation
        ? requiredBaseDefs
        : requiredBaseDefs.filter(def => defRequiresV2InBatch(def));
      const strictSubflows = strictHttpActivation
        ? requiredSubflows
        : strictBaseDefs.length > 0
          ? strictBaseDefs.reduce<Record<string, ObjectValue>>((acc, def) => {
              if (object(def)) selectSubflowsForDefinition(def, requiredSubflows, 0, acc);
              return acc;
            }, {})
          : {};
      const requiredDefsToValidate: unknown[] = [...strictBaseDefs, ...Object.values(strictSubflows)];
      const resolvedConfig =
        strictBaseDefs.length > 0
          ? await resolveValidatorForDefinitions(identity.orgId, requiredDefsToValidate, strictSubflows, { forceStrict: true })
          : {
              ok: true as const,
              validator: makeLegacyMainValidator(false),
              legacyPatternsValidator: makeLegacyMainValidator(true),
              capturedGenerations: new Map<string, CapturedDiscoveryGen>(),
            };
      if (!resolvedConfig.ok) return resolvedConfig.errorResponse;
      const legacyMainConfigValidator = makeLegacyMainValidator(false);
      const legacyMainUnchangedConfigValidator = makeLegacyMainValidator(true);
      const configValidator: FlowValidatorPort = strictHttpActivation
        ? resolvedConfig.validator
        : {
            validateFlow(def: unknown) {
              if (defRequiresV2InBatch(def)) {
                return resolvedConfig.validator.validateFlow(def);
              }
              return legacyMainConfigValidator.validateFlow(def);
            },
          };
      const configUnchangedValidator: FlowValidatorPort = strictHttpActivation
        ? resolvedConfig.legacyPatternsValidator
        : {
            validateFlow(def: unknown) {
              if (defRequiresV2InBatch(def)) {
                return resolvedConfig.legacyPatternsValidator.validateFlow(def);
              }
              return legacyMainUnchangedConfigValidator.validateFlow(def);
            },
          };
      const legacyValidatorBySlug = new Map<
        string,
        {
          validator: FlowValidatorPort;
          subflows: Record<string, ObjectValue>;
          capturedGenerations: ReadonlyMap<string, CapturedDiscoveryGen>;
        }
      >();
      const legacyDiscoveryFailedSlugs = new Set<string>();
      for (const [slug, def] of legacyOnlyReferencedBySlug) {
        const subMap = await loadExternalSubflowsForDefinitions(identity.orgId, [def]);
        const resolvedLegacy = await resolveValidatorForDefinitions(identity.orgId, [def, ...Object.values(subMap)], subMap, { forceStrict: true, allowLegacyPatterns: true });
        if (resolvedLegacy.ok) {
          legacyValidatorBySlug.set(slug, {
            validator: resolvedLegacy.validator,
            subflows: subMap,
            capturedGenerations: resolvedLegacy.capturedGenerations,
          });
        } else {
          legacyDiscoveryFailedSlugs.add(slug);
        }
      }
      errorFlowFailure = null;
      scheduleOps = { toSync: [], toDelete: [] };
      ownedConfigScheduleIds = undefined;
      prunedFlowSlugs = [];
      reconcileFlowSlugs = [];
      result = await withOrgTx(deps.pool, identity.orgId, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flows-config:' || $1, 0))", [identity.orgId]);
        assertCapturedGenerationsCurrent(resolvedConfig.capturedGenerations);
        const current = await currentResources(client);
        const legacySubsRes = strictHttpActivation
          ? await client.query<{ schedule_id: string; flow_slug: string }>(
              `SELECT s.schedule_id, f.slug AS flow_slug
               FROM fl_trigger_subscriptions s
               JOIN fl_flows f ON f.org_id = s.org_id AND f.id = s.flow_id
               WHERE s.schedule_id IS NOT NULL
                 AND s.trigger_kind = 'schedule'
                 AND s.enabled = TRUE
                 AND f.status = 'active'
                 AND (s.filter_ast IS NULL OR COALESCE((s.filter_ast->>'actionVersion')::int, 0) < $1)`,
              [effectiveScheduleActionVersion],
            )
          : { rows: [] as Array<{ schedule_id: string; flow_slug: string }> };
        const legacyPollsRes = strictHttpActivation
          ? await client.query<{ schedule_id: string; flow_slug: string }>(
              `SELECT s.schedule_id, f.slug AS flow_slug
               FROM fl_trigger_subscriptions s
               JOIN fl_flows f ON f.org_id = s.org_id AND f.id = s.flow_id
               WHERE s.schedule_id IS NOT NULL
                 AND s.trigger_kind = 'poll'
                 AND s.enabled = TRUE
                 AND f.status = 'active'
                 AND (s.filter_ast IS NULL OR COALESCE((s.filter_ast->>'actionVersion')::int, 0) < $1)`,
              [effectivePollActionVersion],
            )
          : { rows: [] as Array<{ schedule_id: string; flow_slug: string }> };
        assertCapturedGenerationsCurrent(resolvedConfig.capturedGenerations);
        const effectiveLegacyRepairRows = legacySubsRes.rows.filter(isEffectiveLegacyRepair);
        const legacyRepairSlugs = new Set<string>(effectiveLegacyRepairRows.map(r => r.flow_slug));
        const allTargetExistingSlugs = new Set<string>(referencedExistingSlugs);
        if (body.prune !== true) {
          for (const slug of legacyRepairSlugs) {
            if (!desiredFlowSlugSet.has(slug)) allTargetExistingSlugs.add(slug);
          }
          for (const row of legacyPollsRes.rows) {
            if (!desiredFlowSlugSet.has(row.flow_slug)) allTargetExistingSlugs.add(row.flow_slug);
          }
        }
        const strictlyValidatedConfigSlugs = new Set<string>(desiredFlowSlugSet);
        const skipLegacyUpgradeScheduleIds = new Set<string>();
        const skipLegacyUpgradePollScheduleIds = new Set<string>();
        const legacyRepairWarnings: Array<{ rule: string; path: string; message: string }> = [];
        const repairCapturedGenerations = new Map<string, CapturedDiscoveryGen>();
        const addRepairGenerations = (gens: ReadonlyMap<string, CapturedDiscoveryGen>) => {
          for (const [k, v] of gens) {
            const configGen = resolvedConfig.capturedGenerations.get(k);
            if (configGen && configGen.gen !== v.gen) {
              throw new DiscoverySupersededError();
            }
            const prior = repairCapturedGenerations.get(k);
            if (prior && prior.gen !== v.gen) {
              throw new DiscoverySupersededError();
            }
            repairCapturedGenerations.set(k, v);
          }
        };
        if (allTargetExistingSlugs.size > 0) {
          const currentBySlug = new Map<string, { definition: ObjectValue; sha256: string }>();
          for (const fl of current.flows) {
            if (object(fl) && typeof fl.slug === 'string' && allTargetExistingSlugs.has(fl.slug)) {
              currentBySlug.set(fl.slug, {
                definition: fl,
                sha256: sha256Hex(canonicalizeJson(fl)),
              });
            }
          }
          const currentSchedulesBySlug = new Map<string, Record<string, unknown>>();
          for (const sched of current.schedules ?? []) {
            if (object(sched) && typeof sched.slug === 'string') {
              currentSchedulesBySlug.set(sched.slug, sched);
            }
          }
          const explicitActivatedSlugs = new Set<string>();
          for (const sched of desiredSchedules) {
            if (
              !object(sched) ||
              typeof sched.slug !== 'string' ||
              typeof sched.flowSlug !== 'string' ||
              sched.enabled === false ||
              !allTargetExistingSlugs.has(sched.flowSlug)
            ) {
              continue;
            }
            const prior = currentSchedulesBySlug.get(sched.slug);
            let scheduleChanged = !prior || prior.enabled === false;
            if (!scheduleChanged) {
              try {
                scheduleChanged = canonicalizeJson(prior) !== canonicalizeJson(sched);
              } catch {
                scheduleChanged = true;
              }
            }
            if (scheduleChanged) {
              explicitActivatedSlugs.add(sched.flowSlug);
            }
          }
          let changed = currentBySlug.size !== preloadedReferenced.size;
          if (!changed) {
            for (const [slug, cur] of currentBySlug) {
              if (preloadedReferenced.get(slug)?.sha256 !== cur.sha256) {
                changed = true;
                break;
              }
            }
          }
          if (!changed) {
            for (const slug of explicitActivatedSlugs) {
              if (!preloadedChangedScheduleSlugs.has(slug)) {
                changed = true;
                break;
              }
            }
          }
          if (changed) {
            return { retryReferenced: { flows: currentBySlug, changedScheduleTargetSlugs: explicitActivatedSlugs } };
          }
          const targetFindings: Array<{ rule: string; severity: 'error'; path: string; message: string }> = [];
          for (const flowSlug of explicitActivatedSlugs) {
            strictlyValidatedConfigSlugs.add(flowSlug);
            const entry = currentBySlug.get(flowSlug);
            if (!entry) {
              targetFindings.push({
                rule: 'CONFIG_SCHEDULE_FLOW',
                severity: 'error',
                path: '$.resources.schedules',
                message: 'Schedule references an unknown flow',
              });
              continue;
            }
            const checked = configUnchangedValidator.validateFlow(entry.definition);
            if (!checked.ok) {
              let added = false;
              for (const finding of checked.findings) {
                if (finding.severity === 'error') {
                  added = true;
                  targetFindings.push({
                    rule: finding.rule,
                    severity: 'error',
                    path: `$.resources.flows.${flowSlug}${finding.path.startsWith('$') ? finding.path.slice(1) : `.${finding.path}`}`,
                    message: finding.message,
                  });
                }
              }
              if (!added) {
                targetFindings.push({
                  rule: 'FLOW_VALIDATOR_REJECTED',
                  severity: 'error',
                  path: `$.resources.flows.${flowSlug}`,
                  message: `Target flow "${flowSlug}" failed live validation`,
                });
              }
            }
          }
          if (targetFindings.length > 0) {
            return {
              ok: false as const,
              conflict: false as const,
              code: 'VALIDATION_ERROR' as const,
              error: 'Target flow referenced by schedule failed live validation',
              findings: targetFindings,
            };
          }
          for (const row of effectiveLegacyRepairRows) {
            if (desiredFlowSlugSet.has(row.flow_slug) || explicitActivatedSlugs.has(row.flow_slug)) continue;
            const entry = currentBySlug.get(row.flow_slug);
            if (!entry || legacyDiscoveryFailedSlugs.has(row.flow_slug)) {
              skipLegacyUpgradeScheduleIds.add(row.schedule_id);
              legacyRepairWarnings.push({
                rule: 'LEGACY_SCHEDULE_REPAIR_SKIPPED',
                path: `$.resources.schedules.${row.schedule_id}`,
                message: `Skipped upgrading unchanged legacy schedule "${row.schedule_id}" because live discovery for flow "${row.flow_slug}" was unavailable.`,
              });
              continue;
            }
            const legacyEntry = legacyValidatorBySlug.get(row.flow_slug);
            const legacyVal = legacyEntry?.validator ?? configUnchangedValidator;
            const checked = legacyVal.validateFlow(entry.definition);
            const legacySubCheck = legacyEntry
              ? validateExternalSubflows(legacyVal, legacyEntry.subflows)
              : { ok: true as const };
            if (!checked.ok || !legacySubCheck.ok) {
              skipLegacyUpgradeScheduleIds.add(row.schedule_id);
              legacyRepairWarnings.push({
                rule: 'LEGACY_SCHEDULE_REPAIR_SKIPPED',
                path: `$.resources.schedules.${row.schedule_id}`,
                message: `Skipped upgrading unchanged legacy schedule "${row.schedule_id}" because flow "${row.flow_slug}" did not pass strict validation.`,
              });
            } else {
              if (legacyEntry) addRepairGenerations(legacyEntry.capturedGenerations);
              strictlyValidatedConfigSlugs.add(row.flow_slug);
            }
          }
          for (const row of legacyPollsRes.rows) {
            if (desiredFlowSlugSet.has(row.flow_slug)) continue;
            const entry = currentBySlug.get(row.flow_slug);
            if (!entry || legacyDiscoveryFailedSlugs.has(row.flow_slug)) {
              skipLegacyUpgradePollScheduleIds.add(row.schedule_id);
              legacyRepairWarnings.push({
                rule: 'LEGACY_POLL_REPAIR_SKIPPED',
                path: `$.resources.flows.${row.flow_slug}.trigger`,
                message: `Skipped upgrading unchanged legacy poll "${row.schedule_id}" because live discovery for flow "${row.flow_slug}" was unavailable.`,
              });
              continue;
            }
            const legacyEntry = legacyValidatorBySlug.get(row.flow_slug);
            const legacyVal = legacyEntry?.validator ?? configUnchangedValidator;
            const checked = legacyVal.validateFlow(entry.definition);
            const legacySubCheck = legacyEntry
              ? validateExternalSubflows(legacyVal, legacyEntry.subflows)
              : { ok: true as const };
            if (!checked.ok || !legacySubCheck.ok) {
              skipLegacyUpgradePollScheduleIds.add(row.schedule_id);
              legacyRepairWarnings.push({
                rule: 'LEGACY_POLL_REPAIR_SKIPPED',
                path: `$.resources.flows.${row.flow_slug}.trigger`,
                message: `Skipped upgrading unchanged legacy poll "${row.schedule_id}" because flow "${row.flow_slug}" did not pass strict validation.`,
              });
            } else {
              if (legacyEntry) addRepairGenerations(legacyEntry.capturedGenerations);
              strictlyValidatedConfigSlugs.add(row.flow_slug);
            }
          }
        }
        const subflowCheck = validateExternalSubflows(resolvedConfig.legacyPatternsValidator, strictSubflows);
        if (!subflowCheck.ok) {
          return {
            ok: false as const,
            conflict: false as const,
            code: 'VALIDATION_ERROR' as const,
            error: 'Referenced subflow failed live validation',
            findings: subflowCheck.findings,
          };
        }
        assertCapturedGenerationsCurrent(resolvedConfig.capturedGenerations);
        assertCapturedGenerationsCurrent(repairCapturedGenerations);
        const plan = planApply(current, desired, { dryRun, prune: body.prune === true, expectedPlanHash: typeof body.plan_hash === 'string' ? body.plan_hash : undefined, expectedRevision: typeof body.expected_revision === 'string' ? body.expected_revision : undefined, validator: configValidator, unchangedFlowValidator: configUnchangedValidator });
        assertCapturedGenerationsCurrent(resolvedConfig.capturedGenerations);
        assertCapturedGenerationsCurrent(repairCapturedGenerations);
        const planWithWarnings =
          legacyRepairWarnings.length > 0 ? { ...plan, warnings: legacyRepairWarnings } : plan;
        if (!plan.ok || dryRun) return planWithWarnings;
        if (!plan.has_changes) {
          const hasRegularRepair = effectiveLegacyRepairRows.some(r => !skipLegacyUpgradeScheduleIds.has(r.schedule_id));
          if (hasRegularRepair) {
            scheduleOps = await syncSchedules(client, identity.orgId, plan.effective_resources.schedules ?? [], undefined, {
              actionVersion: effectiveScheduleActionVersion,
              markStrict: strictHttpActivation,
              skipLegacyUpgradeScheduleIds,
            });
          }
          const hasPollRepair = legacyPollsRes.rows.some(r => !skipLegacyUpgradePollScheduleIds.has(r.schedule_id));
          if (hasPollRepair) {
            const pollOps = await syncPollSchedules(client, identity.orgId, undefined, {
              actionVersion: effectivePollActionVersion,
              markStrict: strictHttpActivation,
              skipLegacyUpgradeScheduleIds: skipLegacyUpgradePollScheduleIds,
            });
            scheduleOps = mergeSchedulePlans(scheduleOps, pollOps);
          }
          if (scheduleOps.toSync.length > 0 || scheduleOps.toDelete.length > 0) {
            await enqueueScheduleOutbox(client, identity.orgId, scheduleOps);
          }
          ownedConfigScheduleIds = await collectOwnedConfigSchedules(client, scheduleOps);
          assertCapturedGenerationsCurrent(resolvedConfig.capturedGenerations);
          assertCapturedGenerationsCurrent(repairCapturedGenerations);
          return planWithWarnings;
        }
        reconcileFlowSlugs = plan.operations.flatMap(operation => (operation.resource === 'flow' && (operation.action === 'create' || operation.action === 'update') ? [operation.slug] : []));
        const effectiveFlows: ObjectValue[] = [];
        for (const flow of plan.effective_resources.flows) {
          if (!object(flow)) throw new Error('Invalid effective flow');
          effectiveFlows.push(flow);
        }
        const effectiveSubflowPool = effectiveFlows.length > 0
          ? await resolveSubflowSnapshotsBatch(client, effectiveFlows)
          : {};
        const effectiveTargetFlows = effectiveFlows.filter(
          flow => typeof flow.slug === 'string' && (desiredFlowSlugSet.has(flow.slug) || reconcileFlowSlugs.includes(flow.slug)),
        );
        const txBlockers = findUnresolvedMigrationBlockersInConfigFlows(
          effectiveTargetFlows,
          flow => selectSubflowsForDefinition(flow, effectiveSubflowPool),
        );
        if (txBlockers.blockers.length > 0) {
          return {
            ...unresolvedMigrationBlockersResponse(txBlockers),
            conflict: false as const,
            code: 'VALIDATION_ERROR' as const,
          };
        }
        for (const flow of effectiveFlows) {
          const flowSlug = typeof flow.slug === 'string' ? flow.slug : '';
          const isSkippedPoll = flowSlug ? skipLegacyUpgradePollScheduleIds.has(`${POLL_SCHEDULE_PREFIX}${flowSlug}`) : false;
          const isSkippedSchedule = flowSlug
            ? (plan.effective_resources.schedules ?? []).some(
                s => object(s) && s.flowSlug === flowSlug && typeof s.slug === 'string' && skipLegacyUpgradeScheduleIds.has(s.slug),
              )
            : false;
          const flowSubflows = selectSubflowsForDefinition(flow, effectiveSubflowPool);
          const isScheduledTarget = flowSlug
            ? (plan.effective_resources.schedules ?? []).some(s => object(s) && s.enabled !== false && s.flowSlug === flowSlug)
            : false;
          const flowRequiresV2 = definitionRequiresV2Bridge(flow, flowSubflows, { isScheduleInvocation: isScheduledTarget });
          const isStrictlyValidated = Boolean(flowSlug && strictlyValidatedConfigSlugs.has(flowSlug));
          const shouldMarkStrict =
            !isSkippedPoll &&
            !isSkippedSchedule &&
            isStrictlyValidated &&
            (strictHttpActivation || flowRequiresV2);
          await publishDefinition(client, identity.orgId, identity.actorId, flow, shouldMarkStrict);
        }
        const errorFlowTargetSlugs = new Set<string>();
        for (const flow of effectiveFlows) {
          if (typeof flow.slug !== 'string') throw new Error('Invalid effective flow');
          if (flow.errorFlowSlug === undefined) continue;
          if (typeof flow.errorFlowSlug !== 'string' || !slugPattern.test(flow.errorFlowSlug) || flow.errorFlowSlug === flow.slug) {
            break;
          }
          errorFlowTargetSlugs.add(flow.errorFlowSlug);
        }
        const errorFlowIdByTargetSlug = new Map<string, string>();
        if (errorFlowTargetSlugs.size > 0) {
          const targetRes = await client.query<{ slug: string; id: string }>(
            'SELECT slug, id FROM fl_flows WHERE slug = ANY($1::text[])',
            [[...errorFlowTargetSlugs]],
          );
          for (const row of targetRes.rows) {
            errorFlowIdByTargetSlug.set(row.slug, row.id);
          }
        }
        const errorFlowUpdates = new Map<string, string | null>();
        for (const flow of effectiveFlows) {
          if (typeof flow.slug !== 'string') throw new Error('Invalid effective flow');
          if (flow.errorFlowSlug === undefined) {
            errorFlowUpdates.set(flow.slug, null);
            continue;
          }
          if (typeof flow.errorFlowSlug !== 'string' || !slugPattern.test(flow.errorFlowSlug) || flow.errorFlowSlug === flow.slug) {
            errorFlowFailure = { ok: false, conflict: false, code: 'VALIDATION_ERROR', error: 'invalid_error_flow', findings: [{ rule: 'ERROR_FLOW_REF', severity: 'error', path: `$.resources.flows.${flow.slug}.errorFlowSlug`, message: 'invalid_error_flow' }] };
            throw new Error('ROLLBACK_ERROR_FLOW');
          }
          const targetId = errorFlowIdByTargetSlug.get(flow.errorFlowSlug);
          if (!targetId) {
            errorFlowFailure = { ok: false, conflict: false, code: 'VALIDATION_ERROR', error: 'unknown_error_flow', findings: [{ rule: 'ERROR_FLOW_REF', severity: 'error', path: `$.resources.flows.${flow.slug}.errorFlowSlug`, message: 'unknown_error_flow' }] };
            throw new Error('ROLLBACK_ERROR_FLOW');
          }
          errorFlowUpdates.set(flow.slug, targetId);
        }
        if (errorFlowUpdates.size > 0) {
          const updateEntries = [...errorFlowUpdates.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
          await client.query(
            `UPDATE fl_flows f
             SET error_flow_id = u.error_flow_id, updated_at = now()
             FROM UNNEST($1::text[], $2::text[]) AS u(slug, error_flow_id)
             WHERE f.slug = u.slug`,
            [updateEntries.map(([slug]) => slug), updateEntries.map(([, id]) => id)],
          );
        }
        scheduleOps = await syncSchedules(client, identity.orgId, plan.effective_resources.schedules ?? [], undefined, {
          actionVersion: effectiveScheduleActionVersion,
          markStrict: strictHttpActivation,
          skipLegacyUpgradeScheduleIds,
        });
        if (body.prune === true) {
          const slugs = plan.effective_resources.flows.map((flow) => { if (!object(flow) || typeof flow.slug !== 'string') throw new Error('Invalid effective flow slug'); return flow.slug; });
          const locked = await client.query<{ id: string; slug: string }>("SELECT id, slug FROM fl_flows WHERE NOT (slug = ANY($1::text[])) ORDER BY id FOR UPDATE", [slugs]);
          const prunedIds = locked.rows.map(row => row.id);
          prunedFlowSlugs = locked.rows.map(row => row.slug);
          if (prunedIds.length > 0) {
            const prunedSchedules = await client.query<{ schedule_id: string; flow_id: string }>('SELECT DISTINCT schedule_id, flow_id FROM fl_trigger_subscriptions WHERE flow_id = ANY($1::text[]) AND schedule_id IS NOT NULL AND enabled=TRUE', [prunedIds]);
            for (const row of prunedSchedules.rows) {
              if (!scheduleOps.toDelete.some(del => del.scheduleId === row.schedule_id)) {
                scheduleOps.toDelete.push({ scheduleId: row.schedule_id, ownerFlowId: row.flow_id });
              }
            }
            await client.query(`UPDATE fl_flows SET status='inactive',error_flow_id=NULL,updated_at=now() WHERE id = ANY($1::text[]) AND status='active'`, [prunedIds]);
            await client.query(`UPDATE fl_trigger_subscriptions SET enabled=FALSE,updated_at=now() WHERE flow_id = ANY($1::text[]) AND enabled=TRUE`, [prunedIds]);
          }
        }
        const pollOps = await syncPollSchedules(client, identity.orgId, undefined, {
          actionVersion: effectivePollActionVersion,
          markStrict: strictHttpActivation,
          skipLegacyUpgradeScheduleIds: skipLegacyUpgradePollScheduleIds,
        });
        scheduleOps = mergeSchedulePlans(scheduleOps, pollOps);
        await enqueueScheduleOutbox(client, identity.orgId, scheduleOps);
        ownedConfigScheduleIds = await collectOwnedConfigSchedules(client, scheduleOps);
        await client.query(`INSERT INTO fl_config_revisions (id,org_id,revision,plan_hash,content_sha256,snapshot_json,applied_by,applied_at) VALUES ($1,$2,$3,$4,$5,$6,$7,GREATEST(clock_timestamp(),COALESCE((SELECT MAX(applied_at) + interval '1 microsecond' FROM fl_config_revisions),'-infinity'::timestamptz)))`, [randomUUID(), identity.orgId, plan.after_revision, plan.plan_hash, plan.after_content_sha256, JSON.stringify(plan.effective_resources), identity.actorId]);
        await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'admin', action: 'config.applied', resourceType: 'config_revision', resourceId: plan.after_revision, summary: `Applied config revision ${plan.after_revision}`, metadata: { plan_hash: plan.plan_hash, operations: plan.operations.length, prune: body.prune === true } });
        assertCapturedGenerationsCurrent(resolvedConfig.capturedGenerations);
        assertCapturedGenerationsCurrent(repairCapturedGenerations);
        return planWithWarnings;
      }).catch((err: unknown) => {
        if (err instanceof DiscoverySupersededError) return { retryDiscovery: true as const };
        if (errorFlowFailure && err instanceof Error && err.message === 'ROLLBACK_ERROR_FLOW') return errorFlowFailure;
        throw err;
      });
      if (result && 'retryDiscovery' in result) {
        continue;
      }
      if (result && 'retryReferenced' in result) {
        preloadedReferenced = result.retryReferenced.flows;
        preloadedChangedScheduleSlugs = result.retryReferenced.changedScheduleTargetSlugs;
        continue;
      }
      break;
    }
    if (result && 'retryDiscovery' in result) {
      return c.json({ ok: false, error: 'connect_discovery_superseded' }, 503);
    }
    if (!result || 'retryReferenced' in result) {
      return c.json({ ok: false, conflict: true, code: 'CONFIG_TARGET_FLOW_CHANGED', error: 'Target flow changed during validation' }, 409);
    }
    if (!result.ok) return c.json(result, result.conflict ? 409 : 422);
    if (!dryRun) {
      await drainScheduleOutbox(identity.orgId, ownedConfigScheduleIds);
      const actor = { actorId: identity.actorId, actorRole: identity.orgRole ?? 'admin' };
      const vendorWebhookResults: VendorWebhookApplyResult[] = [];
      for (const prunedSlug of prunedFlowSlugs) {
        const cleanup = await vendorWebhooks.cleanup(identity.orgId, prunedSlug, actor).then(
          outcome => (outcome.kind === 'in_progress'
            ? { flow_slug: prunedSlug, webhooks: [], reconcile: 'in_progress' as const, in_progress: true as const }
            : { flow_slug: prunedSlug, webhooks: outcome.webhooks, pruned: true as const }),
          () => ({ flow_slug: prunedSlug, webhooks: [], reconcile: 'failed' as const, pruned: true as const }),
        );
        if (cleanup.webhooks.length > 0 || 'reconcile' in cleanup) vendorWebhookResults.push(cleanup);
      }
      for (const flowSlug of reconcileFlowSlugs) {
        const report = await vendorWebhooks.reconcile(identity.orgId, flowSlug, actor).then(
          outcome => vendorWebhookReport(outcome),
          () => ({ webhooks: [] as readonly VendorWebhookStatusView[], reconcile: 'failed' as const }),
        );
        if (report.webhooks.length > 0 || report.reconcile !== undefined) {
          vendorWebhookResults.push({
            flow_slug: flowSlug,
            webhooks: report.webhooks,
            ...(report.reconcile === undefined ? {} : { reconcile: report.reconcile }),
            ...(report.reconcile === 'in_progress' ? { in_progress: true as const } : {}),
          });
        }
      }
      if (vendorWebhookResults.length > 0) return c.json({ ...result, vendor_webhooks: vendorWebhookResults });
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
    if (!isTenantOrgId(orgId) || (orgHeader !== undefined && orgHeader !== orgId) || !verifyAnyInternalSignature(c.req.method, c.req.path, raw, c.req.header('x-archway-internal-signature'))) return unauthorized();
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
  app.put('/internal/orgs/:orgId/link-limits', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    const orgId = c.req.param('orgId');
    const orgHeader = c.req.header('x-archway-org-id');
    if (!isTenantOrgId(orgId) || (orgHeader !== undefined && orgHeader !== orgId) || !verifyAnyInternalSignature(c.req.method, c.req.path, raw, c.req.header('x-archway-internal-signature'))) return unauthorized();
    let body: unknown;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    const updated = await withOrgTx(deps.pool, orgId, async client => {
      await acquireQuotaLock(client, orgId);
      const existing = await readLinkLimits(client, orgId);
      const quota = (await readOrgQuota(client, defaultFreshQuota)).quota;
      const checked = validateLinkLimitsUpdate(body, existing, quota);
      if (!checked.ok) return checked;
      await writeLinkLimits(client, orgId, checked.stored);
      await recordAuditEvent(client, { orgId, actorId: 'platform-operator', actorRole: 'operator', action: 'link_limits.operator_updated', resourceType: 'org_link_limits', resourceId: orgId, summary: 'Operator updated public link limits', metadata: { ...checked.limits } });
      return { ...checked, effective: effectiveLinkLimits(checked.limits, quota) };
    });
    if (!updated.ok) return c.json({ ok: false, error: updated.error }, 400);
    return c.json({ ok: true, org_id: orgId, ...updated.limits, effective: updated.effective });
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

  type PollAdmitResult =
    | { kind: 'not_found' }
    | { kind: 'invalid'; message: string }
    | { kind: 'conflict'; error: 'flow_version_superseded' | 'poll_cursor_conflict'; cursor: string | null; revision: number }
    | { kind: 'ok'; cursor: string | null; revision: number; started: Array<{ key: string; workflow_id: string; run_id: string }>; duplicates: Array<{ key: string; workflow_id: string }> }
    | { kind: 'retryable_error'; started: Array<{ key: string; workflow_id: string; run_id: string }>; duplicates: Array<{ key: string; workflow_id: string }>; failures: Array<{ key: string; workflow_id: string; error: string }> }
    | { kind: 'quota_exceeded'; error: QuotaExceededError; cursor: string | null; revision: number; started: Array<{ key: string; workflow_id: string; run_id: string }>; duplicates: Array<{ key: string; workflow_id: string }> };

  const MAX_POLL_CURSOR_BYTES = 4096;
  const isValidPollCursor = (value: unknown): value is string =>
    typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= MAX_POLL_CURSOR_BYTES;

  const admitPollBatch = async (
    orgId: string,
    flowSlug: string,
    items: readonly PollSourceItem[],
    nextCursor: string | null | undefined,
    options?: {
      readonly flowId?: string;
      readonly flowVersionId?: string;
      readonly expectedRevision?: number;
      readonly requirePollTrigger?: boolean;
      readonly preloaded?: { flow: { id: string; slug: string; active_version_id: string; definition_json: ObjectValue; version_created_at?: unknown; strict_http_marker?: boolean }; subflows: Record<string, ObjectValue>; cursor: string | null; revision: number };
    },
  ): Promise<PollAdmitResult> => {
    if (items.length > 100) return { kind: 'invalid', message: 'Poll batch exceeds 100 item limit' };
    for (const item of items) {
      if (!object(item) || !nonempty(item.key) || item.key.length > 128 || /\s/.test(item.key) || !object(item.payload)) {
        return { kind: 'invalid', message: 'Invalid poll item' };
      }
      if (scanRawSecrets(item).length > 0) return { kind: 'invalid', message: 'Raw secrets forbidden in poll item' };
    }
    if (nextCursor !== undefined && nextCursor !== null && !isValidPollCursor(nextCursor)) {
      return { kind: 'invalid', message: 'Invalid nextCursor' };
    }
    const state = options?.preloaded ?? await withOrgTx(deps.pool, orgId, async client => {
      const flow = await client.query<{ id: string; slug: string; active_version_id: string; definition_json: ObjectValue; version_created_at?: unknown }>(
        "SELECT f.id,f.slug,f.active_version_id,v.definition_json,v.published_at AS version_created_at FROM fl_flows f JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id WHERE f.slug=$1 AND f.status='active'",
        [flowSlug],
      );
      if (!flow.rows[0]) return null;
      if (options?.requirePollTrigger) {
        const trig = flow.rows[0].definition_json.trigger;
        if (!object(trig) || trig.type !== 'poll') return null;
      }
      const subflows = await resolveSubflowSnapshots(client, flow.rows[0].definition_json);
      const strictMarker = await hasStrictHttpV1Marker(client, flow.rows[0].active_version_id);
      const cursorRow = await client.query<{ value_json: unknown }>("SELECT value_json FROM fl_state_kv WHERE namespace='poll_cursor' AND key=$1", [pollCursorKey(flowSlug, flow.rows[0].definition_json)]);
      const parsed = parsePollCursorRow(cursorRow.rows[0]?.value_json);
      return { flow: { ...flow.rows[0], strict_http_marker: strictMarker }, subflows, cursor: parsed.cursor, revision: parsed.revision };
    });
    if (!state) return { kind: 'not_found' };
    const sourceScope = computePollSourceScope(state.flow.definition_json);
    const cursorKey = sourceScope ? `${flowSlug}:${sourceScope}` : flowSlug;
    const enforceLockGuards =
      options?.flowId !== undefined ||
      options?.flowVersionId !== undefined ||
      options?.expectedRevision !== undefined ||
      options?.requirePollTrigger === true;

    const verifyLockedPollState = async (client: PoolClient) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('poll-cursor:' || $1 || ':' || $2, 0))", [orgId, flowSlug]);
      const liveFlow = options?.requirePollTrigger
        ? await client.query<{ id: string; active_version_id: string | null; definition_json?: ObjectValue }>(
            "SELECT f.id,f.active_version_id,v.definition_json FROM fl_flows f JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id WHERE f.slug=$1 AND f.status='active' FOR SHARE OF f",
            [flowSlug],
          )
        : await client.query<{ id: string; active_version_id: string | null; definition_json?: ObjectValue }>(
            "SELECT id,active_version_id FROM fl_flows WHERE slug=$1 AND status='active' FOR SHARE",
            [flowSlug],
          );
      const curRow = await client.query<{ value_json: unknown }>("SELECT value_json FROM fl_state_kv WHERE namespace='poll_cursor' AND key=$1 FOR SHARE", [cursorKey]);
      const current = parsePollCursorRow(curRow.rows[0]?.value_json);
      const row = liveFlow.rows[0];
      if (
        !row ||
        row.id !== state.flow.id ||
        row.active_version_id !== state.flow.active_version_id ||
        (options?.requirePollTrigger && (!object(row.definition_json?.trigger) || row.definition_json.trigger.type !== 'poll')) ||
        (options?.flowId !== undefined && row.id !== options.flowId) ||
        (options?.flowVersionId !== undefined && row.active_version_id !== options.flowVersionId)
      ) {
        return { ok: false as const, error: 'flow_version_superseded' as const, cursor: current.cursor, revision: current.revision };
      }
      if (options?.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
        return { ok: false as const, error: 'poll_cursor_conflict' as const, cursor: current.cursor, revision: current.revision };
      }
      return { ok: true as const, cursor: current.cursor, revision: current.revision };
    };

    if (items.length === 0 && nextCursor === undefined && enforceLockGuards) {
      const check = await withOrgTx(deps.pool, orgId, verifyLockedPollState);
      if (!check.ok) {
        return { kind: 'conflict', error: check.error, cursor: check.cursor, revision: check.revision };
      }
      return { kind: 'ok', cursor: check.cursor, revision: check.revision, started: [], duplicates: [] };
    }

    const dedupeScope = sourceScope ? `poll_item:${flowSlug}:${sourceScope}` : `poll_item:${flowSlug}`;
    const started: Array<{ key: string; workflow_id: string; run_id: string }> = [];
    const duplicateEntries: Array<{ idx: number; key: string; workflow_id: string }> = [];
    const failures: Array<{ key: string; workflow_id: string; error: string }> = [];
    let quotaFailure: QuotaExceededError | null = null;

    type PollCursorLockPrep =
      | { ok: true; cursor: string | null; revision: number }
      | { ok: false; error: 'flow_version_superseded' | 'poll_cursor_conflict'; cursor: string | null; revision: number };

    // Always acquired BEFORE any fl_runs locks so every transaction follows the global lock order:
    // poll-cursor -> fl_flows -> fl_state_kv -> fl_runs -> flows-quota -> fl_usage_meters.
    const preparePollCursorLock = async (client: PoolClient): Promise<PollCursorLockPrep> => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('poll-cursor:' || $1 || ':' || $2, 0))", [orgId, flowSlug]);
      if (options?.flowId !== undefined || options?.flowVersionId !== undefined || options?.requirePollTrigger) {
        const curFlow = options?.requirePollTrigger
          ? await client.query<{ id: string; active_version_id: string | null; definition_json?: ObjectValue }>(
              "SELECT f.id,f.active_version_id,v.definition_json FROM fl_flows f JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id WHERE f.slug=$1 AND f.status='active' FOR SHARE OF f",
              [flowSlug],
            )
          : await client.query<{ id: string; active_version_id: string | null; definition_json?: ObjectValue }>(
              "SELECT id,active_version_id FROM fl_flows WHERE slug=$1 AND status='active' FOR SHARE",
              [flowSlug],
            );
        const row = curFlow.rows[0];
        if (
          !row ||
          row.id !== state.flow.id ||
          row.active_version_id !== state.flow.active_version_id ||
          (options?.requirePollTrigger && (!object(row.definition_json?.trigger) || row.definition_json.trigger.type !== 'poll')) ||
          (options?.flowId !== undefined && row.id !== options.flowId) ||
          (options?.flowVersionId !== undefined && row.active_version_id !== options.flowVersionId)
        ) {
          const curRow = await client.query<{ value_json: unknown }>("SELECT value_json FROM fl_state_kv WHERE namespace='poll_cursor' AND key=$1 FOR UPDATE", [cursorKey]);
          const parsed = parsePollCursorRow(curRow.rows[0]?.value_json);
          return { ok: false, error: 'flow_version_superseded', cursor: parsed.cursor, revision: parsed.revision };
        }
      }
      const curRow = await client.query<{ value_json: unknown }>("SELECT value_json FROM fl_state_kv WHERE namespace='poll_cursor' AND key=$1 FOR UPDATE", [cursorKey]);
      const current = parsePollCursorRow(curRow.rows[0]?.value_json);
      if (options?.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
        return { ok: false, error: 'poll_cursor_conflict', cursor: current.cursor, revision: current.revision };
      }
      return { ok: true, cursor: nextCursor as string | null, revision: current.revision + 1 };
    };

    const writePollCursorLocked = async (client: PoolClient, nextRevision: number): Promise<void> => {
      await client.query(
        "INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,'poll_cursor',$2,$3,NULL) ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()",
        [orgId, cursorKey, JSON.stringify({ cursor: nextCursor, revision: nextRevision })],
      );
    };

    interface PollUniqueEntry {
      readonly firstIdx: number;
      readonly item: PollSourceItem;
      readonly workflowId: string;
      readonly triggerEventId: string;
      readonly runRecordId: string;
      readonly attemptRunId: string;
    }
    interface ClaimedPollItem {
      readonly entry: PollUniqueEntry;
      readonly id: string;
      readonly attemptRunId: string;
      readonly versionId: string;
      readonly definition: ObjectValue;
      readonly subflows: Record<string, ObjectValue>;
      readonly versionCreatedAt?: unknown;
      readonly strictMarker: boolean;
      readonly payload: ObjectValue;
      readonly person: string | undefined;
      readonly cancel: boolean;
    }

    const uniqueEntries: PollUniqueEntry[] = [];
    const seenBatchKeys = new Map<string, PollUniqueEntry>();
    const intraBatchRepeats: Array<{ idx: number; key: string; workflowId: string }> = [];
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx]!;
      const workflowId = sourceScope ? `${orgId}:${flowSlug}:poll:${sourceScope}:${item.key}` : `${orgId}:${flowSlug}:poll:${item.key}`;
      if (seenBatchKeys.has(item.key)) {
        intraBatchRepeats.push({ idx, key: item.key, workflowId });
        continue;
      }
      const triggerEventId = sourceScope ? `poll:${flowSlug}:${sourceScope}:${item.key}` : `poll:${flowSlug}:${item.key}`;
      const runRecordId = randomUUID();
      const entry: PollUniqueEntry = {
        firstIdx: idx,
        item,
        workflowId,
        triggerEventId,
        runRecordId,
        attemptRunId: `pending:${runRecordId}`,
      };
      seenBatchKeys.set(item.key, entry);
      uniqueEntries.push(entry);
    }

    type Stage1Result =
      | { kind: 'conflict'; error: 'flow_version_superseded' | 'poll_cursor_conflict'; cursor: string | null; revision: number }
      | {
          kind: 'claimed_batch';
          dedupedKeys: Set<string>;
          claimed: ClaimedPollItem[];
          unclaimableStatus: Map<string, { status: string; error_summary?: string | null }>;
          quotaFailure: QuotaExceededError | null;
          quotaStopIdx: number;
        };

    type StartOutcome =
      | { kind: 'started'; item: ClaimedPollItem; run: StartWorkflowResult }
      | { kind: 'failed'; item: ClaimedPollItem; failureClass: 'confirmed_not_started' | 'confirmed_started' | 'uncertain'; summary: string };

    // Single parallel wave per claim chunk keeps worst-case settlement (15s HTTP starter timeout)
    // well below the 60s fl_runs pending lease.
    const POLL_WAVE_SIZE = 20;
    let quotaStopIdx = Infinity;
    let processedStopIdx = 0;
    let cursorCommitResult: PollCursorLockPrep | null = null;

    for (let waveStart = 0; waveStart < uniqueEntries.length; waveStart += POLL_WAVE_SIZE) {
      const waveEntries = uniqueEntries.slice(waveStart, waveStart + POLL_WAVE_SIZE);
      const isFinalWave = waveStart + POLL_WAVE_SIZE >= uniqueEntries.length;
      const nextWaveStartOriginalIdx = isFinalWave
        ? items.length
        : (uniqueEntries[waveStart + POLL_WAVE_SIZE]?.firstIdx ?? items.length);

      const stage1: Stage1Result = await withCallbackCommitTx(orgId, async client => {
        if (enforceLockGuards) {
          const check = await verifyLockedPollState(client);
          if (!check.ok) {
            return { kind: 'conflict' as const, error: check.error, cursor: check.cursor, revision: check.revision };
          }
        } else {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended('poll-cursor:' || $1 || ':' || $2, 0))", [orgId, flowSlug]);
        }
        const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
        const claimWallStartMs = Date.now();
        const dedupedRes = await client.query<{ dedupe_key: string }>(
          "SELECT dedupe_key FROM fl_dedupe_keys WHERE scope=$1 AND dedupe_key = ANY($2::text[]) AND metadata_json->>'state'='accepted' AND (expires_at IS NULL OR expires_at > to_timestamp($3::double precision))",
          [dedupeScope, waveEntries.map(e => e.item.key), now],
        );
        const dedupedKeys = new Set(dedupedRes.rows.map(r => r.dedupe_key));
        const candidates = waveEntries.filter(e => !dedupedKeys.has(e.item.key));
        if (candidates.length === 0) {
          return {
            kind: 'claimed_batch' as const,
            dedupedKeys,
            claimed: [],
            unclaimableStatus: new Map(),
            quotaFailure: null,
            quotaStopIdx: Infinity,
          };
        }

        const cancelFlag = cancelOnWithdrawal(state.flow.definition_json);
        const bulkInsertRuns = async (rows: readonly PollUniqueEntry[]) => {
          if (rows.length === 0) return [];
          const sorted = [...rows].sort((a, b) => a.workflowId.localeCompare(b.workflowId));
          const res = await client.query<{
            id: string;
            workflow_id: string;
            flow_version_id: string;
            trigger_payload_json: unknown;
            person_key: string | null;
            cancel_on_withdrawal: boolean;
            prev_status?: string | null;
          }>(
            `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,started_at,lease_expires_at)
             SELECT u.id,$1::text,$2::text,$3::text,u.workflow_id,u.run_id,'pending',u.trigger_event_id,u.trigger_payload_json,u.person_key,$4::boolean,to_timestamp($5::double precision),to_timestamp($5::double precision + 60)
             FROM UNNEST($6::text[],$7::text[],$8::text[],$9::text[],$10::jsonb[],$11::text[])
               WITH ORDINALITY AS u(id,workflow_id,run_id,trigger_event_id,trigger_payload_json,person_key,ord)
             ORDER BY u.ord
             ON CONFLICT (org_id,workflow_id) DO UPDATE
               SET run_id=EXCLUDED.run_id,
                   status='pending',
                   started_at=CASE WHEN fl_runs.status='start_failed' THEN to_timestamp($5::double precision) ELSE fl_runs.started_at END,
                   lease_expires_at=to_timestamp($5::double precision + 60),
                   finished_at=NULL,
                   error_summary=CASE WHEN fl_runs.status='start_failed' THEN NULL ELSE 'uncertain_in_flight' END
               WHERE fl_runs.status='start_failed'
                  OR (fl_runs.status='pending' AND fl_runs.error_summary='uncertain_start')
                  OR (fl_runs.status='pending' AND fl_runs.error_summary IS DISTINCT FROM 'confirmed_started_unrecorded' AND COALESCE(fl_runs.lease_expires_at, fl_runs.started_at + interval '60 seconds') <= to_timestamp($5::double precision))
                  OR (fl_runs.status='timed_out' AND fl_runs.run_id LIKE 'pending:%' AND fl_runs.error_summary IS DISTINCT FROM 'confirmed_started_unrecorded')
             RETURNING id,workflow_id,flow_version_id,trigger_payload_json,person_key,cancel_on_withdrawal,OLD.status AS prev_status`,
            [
              orgId,
              state.flow.id,
              state.flow.active_version_id,
              cancelFlag,
              now,
              sorted.map(r => r.runRecordId),
              sorted.map(r => r.workflowId),
              sorted.map(r => r.attemptRunId),
              sorted.map(r => r.triggerEventId),
              sorted.map(r => JSON.stringify(r.item.payload)),
              sorted.map(r => personKey(r.item.payload) ?? null),
            ],
          );
          return res.rows;
        };

        let reapedBeforeRetry = false;
        const reapedIdsForCallbacks: string[] = [];
        let rowByWorkflowId = new Map<string, Awaited<ReturnType<typeof bulkInsertRuns>>[number]>();
        let finalClaimed: Array<{ candidate: PollUniqueEntry; row: Awaited<ReturnType<typeof bulkInsertRuns>>[number] }> = [];
        let stageQuotaFailure: QuotaExceededError | null = null;
        let waveQuotaStopIdx = Infinity;

        for (;;) {
          await client.query('SAVEPOINT poll_bulk_claim');
          const insertedRows = await bulkInsertRuns(candidates);
          rowByWorkflowId = new Map(insertedRows.map(r => [r.workflow_id, r]));
          const orderedClaimed = candidates
            .map(candidate => ({ candidate, row: rowByWorkflowId.get(candidate.workflowId) }))
            .filter((x): x is { candidate: PollUniqueEntry; row: (typeof insertedRows)[number] } => x.row !== undefined);

          const quotaResult = await consumeRunQuotaBatch(
            client,
            orgId,
            now,
            orderedClaimed.map(({ row }) => ({
              id: row.id,
              needsConcurrency: row.prev_status !== 'pending',
              chargeRun: row.prev_status !== 'pending' && row.prev_status !== 'timed_out',
            })),
            { defaultQuota: defaultFreshQuota, deferCharge: true },
          );

          finalClaimed = orderedClaimed;
          stageQuotaFailure = quotaResult.exceeded;
          waveQuotaStopIdx = Infinity;

          if (stageQuotaFailure) {
            const rejected = orderedClaimed[quotaResult.admittedCount];
            waveQuotaStopIdx = rejected ? rejected.candidate.firstIdx : Infinity;
            let admittedCandidates = orderedClaimed.slice(0, quotaResult.admittedCount).map(x => x.candidate);
            await client.query('ROLLBACK TO SAVEPOINT poll_bulk_claim');

            if (stageQuotaFailure.metric === 'max_concurrent_runs' && !reapedBeforeRetry) {
              reapedBeforeRetry = true;
              const reapedIds = await reapStalePendingRunsReturningIds(
                client,
                orgId,
                now,
                300,
                [],
                candidates.map(c => c.workflowId),
              );
              if (reapedIds.length > 0) {
                reapedIdsForCallbacks.push(...reapedIds);
                await client.query('RELEASE SAVEPOINT poll_bulk_claim');
                continue;
              }
            }

            finalClaimed = [];
            rowByWorkflowId = new Map();
            while (admittedCandidates.length > 0) {
              const reInserted = await bulkInsertRuns(admittedCandidates);
              const reMap = new Map(reInserted.map(r => [r.workflow_id, r]));
              const reOrdered = admittedCandidates
                .map(candidate => ({ candidate, row: reMap.get(candidate.workflowId) }))
                .filter((x): x is { candidate: PollUniqueEntry; row: (typeof reInserted)[number] } => x.row !== undefined);
              const reQuota = await consumeRunQuotaBatch(
                client,
                orgId,
                now,
                reOrdered.map(({ row }) => ({
                  id: row.id,
                  needsConcurrency: row.prev_status !== 'pending',
                  chargeRun: row.prev_status !== 'pending' && row.prev_status !== 'timed_out',
                })),
                { defaultQuota: defaultFreshQuota, deferCharge: true },
              );
              if (!reQuota.exceeded) {
                if (reQuota.reapedRunIds.length > 0) {
                  reapedIdsForCallbacks.push(...reQuota.reapedRunIds);
                }
                if (reQuota.chargedCount > 0) {
                  await chargeRunMetersLocked(client, orgId, now, reQuota.chargedCount);
                }
                rowByWorkflowId = reMap;
                finalClaimed = reOrdered;
                break;
              }
              stageQuotaFailure = reQuota.exceeded;
              const nextRejected = reOrdered[reQuota.admittedCount];
              if (nextRejected) waveQuotaStopIdx = Math.min(waveQuotaStopIdx, nextRejected.candidate.firstIdx);
              admittedCandidates = reOrdered.slice(0, reQuota.admittedCount).map(x => x.candidate);
              await client.query('ROLLBACK TO SAVEPOINT poll_bulk_claim');
            }
          } else {
            if (quotaResult.reapedRunIds.length > 0) {
              reapedIdsForCallbacks.push(...quotaResult.reapedRunIds);
            }
            if (quotaResult.chargedCount > 0) {
              await chargeRunMetersLocked(client, orgId, now, quotaResult.chargedCount);
            }
          }
          await client.query('RELEASE SAVEPOINT poll_bulk_claim');
          break;
        }
        if (reapedIdsForCallbacks.length > 0) {
          const claimedIds = new Set(finalClaimed.map(x => x.row.id));
          const terminalReapedIds = [...new Set(reapedIdsForCallbacks)].filter(id => !claimedIds.has(id));
          if (terminalReapedIds.length > 0) {
            const enq = await safeEnqueueAgentCallbacksInTx(client, orgId, terminalReapedIds, now);
            if (enq > 0) queueDrainOnCommit(client, orgId);
          }
        }

        // If waiting on the quota lock consumed significant wall or logical time, refresh
        // lease_expires_at on our already-locked claimed rows before releasing the transaction.
        const postQuotaNow = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
        if (finalClaimed.length > 0 && (Date.now() - claimWallStartMs >= 5_000 || postQuotaNow - now >= 5)) {
          const refreshIds = [...finalClaimed]
            .sort((a, b) => a.candidate.workflowId.localeCompare(b.candidate.workflowId))
            .map(x => x.row.id);
          await client.query(
            "UPDATE fl_runs SET lease_expires_at = to_timestamp($2::double precision + 60) WHERE id = ANY($1::text[]) AND status = 'pending'",
            [refreshIds, postQuotaNow],
          );
        }

        const unclaimableWfIds = candidates
          .filter(c => c.firstIdx < waveQuotaStopIdx && !rowByWorkflowId.has(c.workflowId))
          .map(c => c.workflowId);
        const unclaimableStatus = new Map<string, { status: string; error_summary?: string | null }>();
        if (unclaimableWfIds.length > 0) {
          const currentRuns = await client.query<{ workflow_id: string; status: string; error_summary?: string | null }>(
            'SELECT workflow_id, status, error_summary FROM fl_runs WHERE workflow_id = ANY($1::text[])',
            [unclaimableWfIds],
          );
          for (const row of currentRuns.rows) unclaimableStatus.set(row.workflow_id, row);
        }

        const extraVersionIds = [...new Set(
          finalClaimed
            .map(x => x.row.flow_version_id)
            .filter(vid => vid !== state.flow.active_version_id),
        )];
        const versionDefs = new Map<string, { definition: ObjectValue; subflows: Record<string, ObjectValue>; versionCreatedAt?: unknown; strictMarker: boolean }>();
        if (extraVersionIds.length > 0) {
          const pinnedRes = await client.query<{ id: string; definition_json: ObjectValue; published_at?: unknown }>(
            'SELECT id, definition_json, published_at FROM fl_flow_versions WHERE flow_id=$1 AND id = ANY($2::text[])',
            [state.flow.id, extraVersionIds],
          );
          for (const pr of pinnedRes.rows) {
            versionDefs.set(pr.id, {
              definition: pr.definition_json,
              subflows: await resolveSubflowSnapshots(client, pr.definition_json),
              versionCreatedAt: pr.published_at,
              strictMarker: await hasStrictHttpV1Marker(client, pr.id),
            });
          }
        }

        const claimed: ClaimedPollItem[] = finalClaimed.map(({ candidate, row }) => {
          const storedPayload = object(row.trigger_payload_json) ? row.trigger_payload_json : candidate.item.payload;
          const pinned = row.flow_version_id === state.flow.active_version_id
            ? { definition: state.flow.definition_json, subflows: state.subflows, versionCreatedAt: state.flow.version_created_at, strictMarker: state.flow.strict_http_marker === true }
            : (versionDefs.get(row.flow_version_id) ?? { definition: state.flow.definition_json, subflows: state.subflows, versionCreatedAt: state.flow.version_created_at, strictMarker: state.flow.strict_http_marker === true });
          return {
            entry: candidate,
            id: row.id,
            attemptRunId: candidate.attemptRunId,
            versionId: row.flow_version_id,
            definition: pinned.definition,
            subflows: pinned.subflows,
            versionCreatedAt: pinned.versionCreatedAt,
            strictMarker: pinned.strictMarker,
            payload: storedPayload,
            person: row.person_key ?? personKey(storedPayload),
            cancel: row.cancel_on_withdrawal,
          };
        });

        return {
          kind: 'claimed_batch' as const,
          dedupedKeys,
          claimed,
          unclaimableStatus,
          quotaFailure: stageQuotaFailure,
          quotaStopIdx: waveQuotaStopIdx,
        };
      });

      if (stage1.kind === 'conflict') {
        return { kind: 'conflict', error: stage1.error, cursor: stage1.cursor, revision: stage1.revision };
      }

      if (stage1.quotaFailure) {
        quotaFailure = stage1.quotaFailure;
        quotaStopIdx = Math.min(quotaStopIdx, stage1.quotaStopIdx);
      }

      const claimedWfSet = new Set(stage1.claimed.map(c => c.entry.workflowId));
      for (const entry of waveEntries) {
        if (entry.firstIdx >= stage1.quotaStopIdx) break;
        if (stage1.dedupedKeys.has(entry.item.key)) {
          duplicateEntries.push({ idx: entry.firstIdx, key: entry.item.key, workflow_id: entry.workflowId });
        } else if (!claimedWfSet.has(entry.workflowId)) {
          const cur = stage1.unclaimableStatus.get(entry.workflowId);
          if (cur?.status === 'pending' && cur.error_summary !== 'confirmed_started_unrecorded') {
            failures.push({ key: entry.item.key, workflow_id: entry.workflowId, error: 'delivery_in_progress' });
          } else {
            duplicateEntries.push({ idx: entry.firstIdx, key: entry.item.key, workflow_id: entry.workflowId });
          }
        }
      }

      const claimedItems = stage1.claimed;
      const startOutcomes: StartOutcome[] = new Array(claimedItems.length);
      if (claimedItems.length > 0) {
        await Promise.all(
          claimedItems.map(async (claimed, idx) => {
            try {
              const run = await deps.workflowStarter.startWorkflow({
                workflowId: claimed.entry.workflowId,
                orgId,
                flowId: state.flow.id,
                flowSlug,
                flowVersionId: claimed.versionId,
                runRecordId: claimed.id,
                definition: claimed.definition,
                ...(Object.keys(claimed.subflows).length > 0 ? { subflows: claimed.subflows } : {}),
                triggerEventId: claimed.entry.triggerEventId,
                event: claimed.payload,
                ...(claimed.person ? { personKey: claimed.person } : {}),
                cancelOnWithdrawal: claimed.cancel,
                strictHttpV1: resolveStrictHttpV1(claimed.definition, claimed.subflows, claimed.versionCreatedAt, claimed.strictMarker),
              });
              if (run.workflowId !== claimed.entry.workflowId || !nonempty(run.runId)) {
                throw new Error('Invalid workflow starter result');
              }
              startOutcomes[idx] = { kind: 'started', item: claimed, run };
            } catch (error) {
              const summary = (error instanceof Error ? error.message : String(error)).slice(0, 500);
              const failureClass = isConfirmedNotStarted(error)
                ? 'confirmed_not_started'
                : isConfirmedStarted(error)
                  ? 'confirmed_started'
                  : 'uncertain';
              startOutcomes[idx] = { kind: 'failed', item: claimed, failureClass, summary };
            }
          }),
        );
      }

      const startedOutcomes = startOutcomes.filter((o): o is Extract<StartOutcome, { kind: 'started' }> => o?.kind === 'started');
      const failedOutcomes = startOutcomes.filter((o): o is Extract<StartOutcome, { kind: 'failed' }> => o?.kind === 'failed');

      const commitCursorThisWave =
        isFinalWave && failedOutcomes.length === 0 && failures.length === 0 && !quotaFailure && nextCursor !== undefined;
      if (startedOutcomes.length > 0 || commitCursorThisWave) {
        const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
        const sortedStarted = [...startedOutcomes].sort((a, b) =>
          a.item.entry.workflowId.localeCompare(b.item.entry.workflowId),
        );
        const sortedDedupe = [...startedOutcomes].sort((a, b) => a.item.entry.item.key.localeCompare(b.item.entry.item.key));
        try {
          const waveCursorRes = await withOrgTx(deps.pool, orgId, async client => {
            const cursorPrep = commitCursorThisWave ? await preparePollCursorLock(client) : null;
            if (!commitCursorThisWave) {
              await client.query("SELECT pg_advisory_xact_lock(hashtextextended('poll-cursor:' || $1 || ':' || $2, 0))", [orgId, flowSlug]);
            }
            if (sortedStarted.length > 0) {
              await client.query(
                `WITH locked AS MATERIALIZED (
                   SELECT r.id, u.run_id
                   FROM fl_runs r
                   JOIN UNNEST($1::text[], $2::text[], $3::text[])
                     WITH ORDINALITY AS u(id, run_id, attempt, ord)
                     ON r.id = u.id
                   WHERE r.run_id = u.attempt OR (r.run_id LIKE 'pending:%' AND r.status = 'timed_out')
                   ORDER BY u.ord
                   FOR UPDATE OF r
                 )
                 UPDATE fl_runs r
                 SET run_id = l.run_id,
                     status = CASE WHEN r.status = 'pending' OR r.status = 'timed_out' THEN 'running' ELSE r.status END,
                     error_summary = CASE WHEN r.status = 'pending' OR r.status = 'timed_out' THEN NULL ELSE r.error_summary END,
                     finished_at = CASE WHEN r.status = 'timed_out' THEN NULL ELSE r.finished_at END,
                     lease_expires_at = NULL
                 FROM locked l
                 WHERE r.id = l.id`,
                [
                  sortedStarted.map(s => s.item.id),
                  sortedStarted.map(s => s.run.runId),
                  sortedStarted.map(s => s.item.attemptRunId),
                ],
              );
              await client.query(
                `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
                 SELECT $1::text,$2::text,u.dedupe_key,u.metadata_json,to_timestamp($3::double precision),to_timestamp($3::double precision + 2592000)
                 FROM UNNEST($4::text[], $5::jsonb[]) AS u(dedupe_key, metadata_json)
                 ON CONFLICT (org_id,scope,dedupe_key) DO UPDATE SET metadata_json=EXCLUDED.metadata_json,expires_at=EXCLUDED.expires_at`,
                [
                  orgId,
                  dedupeScope,
                  now,
                  sortedDedupe.map(s => s.item.entry.item.key),
                  sortedDedupe.map(s => JSON.stringify({ state: 'accepted', workflow_id: s.item.entry.workflowId })),
                ],
              );
            }
            if (cursorPrep?.ok) {
              await writePollCursorLocked(client, cursorPrep.revision);
            }
            return cursorPrep;
          });
          if (commitCursorThisWave) cursorCommitResult = waveCursorRes;
          for (const s of startedOutcomes) {
            notifyRunUpdate(orgId, s.item.id);
            if (s.run.alreadyExists) {
              duplicateEntries.push({ idx: s.item.entry.firstIdx, key: s.item.entry.item.key, workflow_id: s.item.entry.workflowId });
            } else {
              started.push({ key: s.item.entry.item.key, workflow_id: s.item.entry.workflowId, run_id: s.run.runId });
            }
          }
        } catch (error) {
          if (startedOutcomes.length > 0) {
            await withOrgTx(deps.pool, orgId, async client => {
              await client.query("SELECT pg_advisory_xact_lock(hashtextextended('poll-cursor:' || $1 || ':' || $2, 0))", [orgId, flowSlug]);
              await client.query(
                `WITH locked AS MATERIALIZED (
                   SELECT r.id
                   FROM fl_runs r
                   JOIN UNNEST($1::text[], $2::text[])
                     WITH ORDINALITY AS u(id, attempt, ord)
                     ON r.id = u.id
                   WHERE r.status = 'pending' AND r.run_id = u.attempt
                   ORDER BY u.ord
                   FOR UPDATE OF r
                 )
                 UPDATE fl_runs r
                 SET status = 'running', error_summary = 'confirmed_started_unrecorded', lease_expires_at = NULL
                 FROM locked l
                 WHERE r.id = l.id`,
                [sortedStarted.map(s => s.item.id), sortedStarted.map(s => s.item.attemptRunId)],
              );
            }).catch(() => {});
            const summary = (error instanceof Error ? error.message : String(error)).slice(0, 500);
            for (const s of startedOutcomes) {
              failures.push({ key: s.item.entry.item.key, workflow_id: s.item.entry.workflowId, error: summary });
            }
          } else {
            throw error;
          }
        }
      }

      if (failedOutcomes.length > 0) {
        const sortedFailures = [...failedOutcomes].sort((a, b) =>
          a.item.entry.workflowId.localeCompare(b.item.entry.workflowId),
        );
        await withCallbackCommitTx(orgId, async client => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended('poll-cursor:' || $1 || ':' || $2, 0))", [orgId, flowSlug]);
          const updated = await client.query<{ id: string; status: string; started_sec: number | string }>(
            `WITH locked AS MATERIALIZED (
               SELECT r.id, u.kind, u.summary
               FROM fl_runs r
               JOIN UNNEST($1::text[], $2::text[], $3::text[], $4::text[])
                 WITH ORDINALITY AS u(id, attempt, kind, summary, ord)
                 ON r.id = u.id
               WHERE r.status = 'pending' AND r.run_id = u.attempt
               ORDER BY u.ord
               FOR UPDATE OF r
             )
             UPDATE fl_runs r
             SET status = CASE
                   WHEN l.kind = 'confirmed_not_started' AND r.error_summary IS DISTINCT FROM 'uncertain_in_flight' THEN 'start_failed'
                   WHEN l.kind = 'confirmed_started' THEN 'running'
                   ELSE r.status
                 END,
                 finished_at = CASE
                   WHEN l.kind = 'confirmed_not_started' AND r.error_summary IS DISTINCT FROM 'uncertain_in_flight' THEN now()
                   ELSE r.finished_at
                 END,
                 error_summary = CASE
                   WHEN l.kind = 'confirmed_not_started' AND r.error_summary IS DISTINCT FROM 'uncertain_in_flight' THEN l.summary
                   WHEN l.kind = 'confirmed_started' THEN 'confirmed_started_unrecorded'
                   WHEN r.error_summary = 'uncertain_in_flight' THEN 'uncertain_reclaim'
                   ELSE 'uncertain_start'
                 END,
                 lease_expires_at = CASE
                   WHEN l.kind = 'confirmed_not_started' AND r.error_summary IS DISTINCT FROM 'uncertain_in_flight' THEN NULL
                   WHEN l.kind = 'confirmed_started' THEN NULL
                   ELSE r.lease_expires_at
                 END
             FROM locked l
             WHERE r.id = l.id
             RETURNING r.id, r.status, FLOOR(EXTRACT(EPOCH FROM r.started_at))::bigint AS started_sec`,
            [
              sortedFailures.map(f => f.item.id),
              sortedFailures.map(f => f.item.attemptRunId),
              sortedFailures.map(f => f.failureClass),
              sortedFailures.map(f => f.summary),
            ],
          );
          const startFailedRows = updated.rows.filter(r => r.status === 'start_failed');
          const startedSecs = startFailedRows
            .map(r => Number(r.started_sec))
            .filter(Number.isFinite);
          if (startedSecs.length > 0) {
            await refundRunQuotaBatch(client, orgId, startedSecs);
          }
          if (startFailedRows.length > 0) {
            const enq = await safeEnqueueAgentCallbacksInTx(
              client,
              orgId,
              startFailedRows.map(r => r.id),
              callbackNowSec(),
            );
            if (enq > 0) queueDrainOnCommit(client, orgId);
          }
        });
        for (const f of failedOutcomes) {
          failures.push({ key: f.item.entry.item.key, workflow_id: f.item.entry.workflowId, error: f.summary });
        }
      }

      processedStopIdx = nextWaveStartOriginalIdx;
      if (quotaFailure || failures.length > 0) break;
    }

    if (uniqueEntries.length === 0 && nextCursor !== undefined && failures.length === 0 && !quotaFailure) {
      cursorCommitResult = await withOrgTx(deps.pool, orgId, async client => {
        const cursorPrep = await preparePollCursorLock(client);
        if (cursorPrep.ok) {
          await writePollCursorLocked(client, cursorPrep.revision);
        }
        return cursorPrep;
      });
    }

    if (intraBatchRepeats.length > 0) {
      const failedWfIds = new Set(failures.map(f => f.workflow_id));
      const effectiveStopIdx = Math.min(processedStopIdx, quotaStopIdx);
      for (const repeat of intraBatchRepeats) {
        if (repeat.idx < effectiveStopIdx && !failedWfIds.has(repeat.workflowId)) {
          duplicateEntries.push({ idx: repeat.idx, key: repeat.key, workflow_id: repeat.workflowId });
        }
      }
    }
    const duplicates = duplicateEntries
      .sort((a, b) => a.idx - b.idx)
      .map(({ key, workflow_id }) => ({ key, workflow_id }));
    if (failures.length > 0) return { kind: 'retryable_error', started, duplicates, failures };
    if (quotaFailure) return { kind: 'quota_exceeded', error: quotaFailure, cursor: state.cursor, revision: state.revision, started, duplicates };
    if (cursorCommitResult) {
      if (!cursorCommitResult.ok) {
        return { kind: 'conflict', error: cursorCommitResult.error, cursor: cursorCommitResult.cursor, revision: cursorCommitResult.revision };
      }
      return { kind: 'ok', cursor: cursorCommitResult.cursor, revision: cursorCommitResult.revision, started, duplicates };
    }
    return { kind: 'ok', cursor: state.cursor, revision: state.revision, started, duplicates };
  };

  app.post('/v1/triggers/poll/:flowSlug', async (c) => {
    const identity = c.get('identity');
    if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const text = await c.req.text();
    let body: unknown;
    try { body = text.trim() ? JSON.parse(text) : {}; } catch { return invalid('Invalid JSON'); }
    if (!object(body) || scanRawSecrets(body).length > 0) return invalid('Invalid poll request');
    if (body.cursorOverride !== undefined && body.cursorOverride !== null && !isValidPollCursor(body.cursorOverride)) {
      return invalid('Invalid cursorOverride');
    }
    const flowSlug = c.req.param('flowSlug');
    const state = await withOrgTx(deps.pool, identity.orgId, async client => {
      const flow = await client.query<{ id: string; slug: string; active_version_id: string; definition_json: ObjectValue; version_created_at?: unknown }>(
        "SELECT f.id,f.slug,f.active_version_id,v.definition_json,v.published_at AS version_created_at FROM fl_flows f JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id WHERE f.slug=$1 AND f.status='active'",
        [flowSlug],
      );
      if (!flow.rows[0]) return null;
      const subflows = await resolveSubflowSnapshots(client, flow.rows[0].definition_json);
      const strictMarker = await hasStrictHttpV1Marker(client, flow.rows[0].active_version_id);
      const cursorRow = await client.query<{ value_json: unknown }>("SELECT value_json FROM fl_state_kv WHERE namespace='poll_cursor' AND key=$1", [pollCursorKey(flowSlug, flow.rows[0].definition_json)]);
      const parsed = parsePollCursorRow(cursorRow.rows[0]?.value_json);
      return { flow: { ...flow.rows[0], strict_http_marker: strictMarker }, subflows, cursor: parsed.cursor, revision: parsed.revision };
    });
    if (!state) return c.json({ ok: false, error: 'not_found' }, 404);
    let items: readonly PollSourceItem[];
    let nextCursor: string | null | undefined;
    if (body.items !== undefined) {
      if (!Array.isArray(body.items) || (body.nextCursor !== undefined && body.nextCursor !== null && typeof body.nextCursor !== 'string')) return invalid('Invalid poll items');
      items = body.items as PollSourceItem[];
      nextCursor = body.nextCursor === undefined ? undefined : (body.nextCursor as string | null);
    } else if (deps.pollSource) {
      const effectiveCursor = body.cursorOverride !== undefined ? (body.cursorOverride as string | null) : state.cursor;
      const batch = await deps.pollSource({ orgId: identity.orgId, flowSlug, cursor: effectiveCursor, definition: state.flow.definition_json });
      if (!batch || !Array.isArray(batch.items) || scanRawSecrets(batch).length > 0) return invalid('Invalid poll source response');
      items = batch.items;
      nextCursor = batch.nextCursor;
    } else if (body.cursorOverride !== undefined) {
      items = [];
      nextCursor = body.cursorOverride as string | null;
    } else return invalid('Poll items or pollSource adapter required');

    const result = await admitPollBatch(identity.orgId, flowSlug, items, nextCursor, {
      flowId: state.flow.id,
      flowVersionId: state.flow.active_version_id,
      ...(body.cursorOverride === undefined ? { expectedRevision: state.revision } : {}),
      preloaded: state,
    });
    if (result.kind === 'not_found') return c.json({ ok: false, error: 'not_found' }, 404);
    if (result.kind === 'invalid') return invalid(result.message);
    if (result.kind === 'conflict') return c.json({ ok: false, error: result.error, flow_slug: flowSlug, cursor: result.cursor, revision: result.revision }, 409);
    if (result.kind === 'retryable_error') return c.json({ ok: false, status: 'retryable_error', flow_slug: flowSlug, started: result.started, duplicates: result.duplicates, failures: result.failures }, 503);
    if (result.kind === 'quota_exceeded') return quotaExceededResponse(result.error, { extra: { flow_slug: flowSlug, cursor: result.cursor, revision: result.revision, started: result.started, duplicates: result.duplicates } });
    await withOrgTx(deps.pool, identity.orgId, client =>
      recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'admin',
        action: 'poll.triggered',
        resourceType: 'flow',
        resourceId: flowSlug,
        summary: `Triggered manual poll for ${flowSlug}`,
        metadata: {
          has_cursor_override: body.cursorOverride !== undefined,
          started_count: result.started.length,
          duplicate_count: result.duplicates.length,
          revision: result.revision,
        },
      }),
    );
    return c.json({ ok: true, flow_slug: flowSlug, cursor: result.cursor, revision: result.revision, started: result.started, duplicates: result.duplicates }, 202);
  });

  app.post('/internal/triggers/poll/:orgId/:flowSlug/cursor', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    const orgId = c.req.param('orgId');
    const orgHeader = c.req.header('x-archway-org-id');
    if (
      !isTenantOrgId(orgId) ||
      orgHeader !== orgId ||
      !verifyAnyInternalOrgSignature(c.req.method, c.req.path, raw, c.req.header('x-archway-internal-signature'), orgId)
    ) {
      return unauthorized();
    }
    const flowSlug = c.req.param('flowSlug');
    if (!slugPattern.test(flowSlug)) return invalid('Invalid flow slug');
    let body: unknown;
    try { body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch { return invalid('Invalid JSON'); }
    if (!object(body)) return invalid('Invalid cursor request');
    const flowId = body.flowId;
    const flowVersionId = body.flowVersionId;
    if (!nonempty(flowId) || flowId.length > 128) return invalid('Invalid flowId');
    if (!nonempty(flowVersionId) || flowVersionId.length > 128) return invalid('Invalid flowVersionId');

    const found = await withOrgTx(deps.pool, orgId, async client => {
      const flow = await client.query<{ id: string; active_version_id: string; definition_json: ObjectValue }>(
        "SELECT f.id,f.active_version_id,v.definition_json FROM fl_flows f JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id JOIN fl_trigger_subscriptions s ON s.org_id=f.org_id AND s.flow_id=f.id AND s.flow_version_id=f.active_version_id WHERE f.slug=$1 AND f.status='active' AND s.trigger_kind='poll' AND s.enabled=TRUE LIMIT 1",
        [flowSlug],
      );
      const row = flow.rows[0];
      if (!row) return { kind: 'not_found' as const };
      if (row.id !== flowId || row.active_version_id !== flowVersionId) {
        return { kind: 'superseded' as const };
      }
      const cursorRow = await client.query<{ value_json: unknown }>("SELECT value_json FROM fl_state_kv WHERE namespace='poll_cursor' AND key=$1", [pollCursorKey(flowSlug, row.definition_json)]);
      const parsed = parsePollCursorRow(cursorRow.rows[0]?.value_json);
      return { kind: 'ok' as const, cursor: parsed.cursor, revision: parsed.revision };
    });
    if (found.kind === 'not_found') return c.json({ ok: false, error: 'not_found' }, 404);
    if (found.kind === 'superseded') return c.json({ ok: false, error: 'flow_version_superseded' }, 409);
    return c.json({ ok: true, flow_slug: flowSlug, cursor: found.cursor, revision: found.revision });
  });

  app.post('/internal/triggers/poll/:orgId/:flowSlug', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    const orgId = c.req.param('orgId');
    const orgHeader = c.req.header('x-archway-org-id');
    if (
      !isTenantOrgId(orgId) ||
      orgHeader !== orgId ||
      !verifyAnyInternalOrgSignature(c.req.method, c.req.path, raw, c.req.header('x-archway-internal-signature'), orgId)
    ) {
      return unauthorized();
    }
    const flowSlug = c.req.param('flowSlug');
    if (!slugPattern.test(flowSlug)) return invalid('Invalid flow slug');
    let body: unknown;
    try { body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch { return invalid('Invalid JSON'); }
    if (!object(body) || !Array.isArray(body.items) || (body.nextCursor !== undefined && body.nextCursor !== null && typeof body.nextCursor !== 'string')) {
      return invalid('Invalid poll batch');
    }
    if (!nonempty(body.flowId) || body.flowId.length > 128) return invalid('Invalid flowId');
    if (!nonempty(body.flowVersionId) || body.flowVersionId.length > 128) return invalid('Invalid flowVersionId');
    if (typeof body.expectedRevision !== 'number' || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) {
      return invalid('Invalid expectedRevision');
    }
    if (scanRawSecrets(body).length > 0) return c.json({ ok: false, error: 'raw_secrets_forbidden' }, 422);
    const result = await admitPollBatch(orgId, flowSlug, body.items as PollSourceItem[], body.nextCursor as string | null | undefined, {
      requirePollTrigger: true,
      flowId: body.flowId,
      flowVersionId: body.flowVersionId,
      expectedRevision: body.expectedRevision,
    });
    if (result.kind === 'not_found') return c.json({ ok: false, error: 'not_found' }, 404);
    if (result.kind === 'invalid') return invalid(result.message);
    if (result.kind === 'conflict') return c.json({ ok: false, error: result.error, flow_slug: flowSlug, cursor: result.cursor, revision: result.revision }, 409);
    if (result.kind === 'retryable_error') return c.json({ ok: false, status: 'retryable_error', flow_slug: flowSlug, started: result.started, duplicates: result.duplicates, failures: result.failures }, 503);
    if (result.kind === 'quota_exceeded') return quotaExceededResponse(result.error, { extra: { flow_slug: flowSlug, cursor: result.cursor, revision: result.revision, started: result.started, duplicates: result.duplicates } });
    return c.json({ ok: true, flow_slug: flowSlug, cursor: result.cursor, revision: result.revision, started: result.started, duplicates: result.duplicates }, 202);
  });

  const handleFormOrChatIngress = (kind: 'form' | 'chat') => async (c: import('hono').Context<{ Variables: Variables }>) => {
    const preLimited = rateLimit('preauth', `${kind}:${preAuthClientKey(c)}`);
    if (preLimited) return preLimited;
    const raw = Buffer.from(await c.req.arrayBuffer());
    const routeToken = c.req.param('token');
    if (!routeToken) return noReferrerJson({ ok: false, error: 'unauthorized' }, 401);
    const tokenHash = sha256Hex(routeToken);
    const lookup = await lookupSubscriptionByTokenHash(deps.pool, tokenHash);
    if (!lookup) return noReferrerJson({ ok: false, error: 'unauthorized' }, 401);
    const flow = await withOrgTx(deps.pool, lookup.org_id, async client => {
      const rows = await client.query<{ id: string; slug: string; version_id: string; definition_json: ObjectValue; webhook_secret_ref: string | null; version_created_at?: unknown }>(
        `SELECT f.id,f.slug,v.id AS version_id,v.definition_json,s.webhook_secret_ref,v.published_at AS version_created_at
         FROM fl_trigger_subscriptions s
         JOIN fl_flows f ON f.org_id=s.org_id AND f.id=s.flow_id
         JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id
         WHERE s.id=$1 AND s.subscription_token_hash=$2 AND s.enabled AND s.trigger_kind=$3 AND s.schedule_id IS NULL AND s.flow_version_id=f.active_version_id AND f.status='active'`,
        [lookup.subscription_id, tokenHash, kind],
      );
      if (!rows.rows[0]) return null;
      const subflows = await resolveSubflowSnapshots(client, rows.rows[0].definition_json);
      const strictMarker = await hasStrictHttpV1Marker(client, rows.rows[0].version_id);
      return { ...rows.rows[0], subflows, strictMarker };
    });
    if (!flow) return noReferrerJson({ ok: false, error: 'unauthorized' }, 401);
    const trigger = object(flow.definition_json.trigger) ? flow.definition_json.trigger : {};
    const authMode = typeof trigger.authMode === 'string' ? trigger.authMode : 'public_signed';
    let actorMeta: { actorId: string; orgRole?: string } | undefined;
    if (authMode === 'authenticated') {
      const rawBearer = bearer(c.req.header('authorization'));
      const identity = rawBearer ? await deps.authResolver(rawBearer) : null;
      if (!identity || !('orgId' in identity) || identity.orgId !== lookup.org_id) {
        return noReferrerJson({ ok: false, error: 'unauthorized' }, 401);
      }
      actorMeta = { actorId: identity.actorId, ...(identity.orgRole ? { orgRole: identity.orgRole } : {}) };
    }
    let verifiedSignature: { timestamp: number; matchedSignatureHex: string } | null = null;
    if (flow.webhook_secret_ref) {
      let secret: string | null = null;
      try { secret = await deps.webhookSecretResolver?.(flow.webhook_secret_ref, lookup.org_id) ?? null; } catch { return noReferrerJson({ ok: false, error: 'unauthorized' }, 401); }
      const checked = secret ? verifyWebhookSignatureDetailed(raw, c.req.header('x-archway-signature'), secret, { nowSec: deps.nowSec?.() }) : { ok: false as const };
      if (!checked.ok) return noReferrerJson({ ok: false, error: 'unauthorized' }, 401);
      verifiedSignature = { timestamp: checked.timestamp, matchedSignatureHex: checked.matchedSignatureHex };
    }
    const limited = rateLimit(kind, lookup.subscription_id);
    if (limited) return limited;
    const rawText = raw.length ? raw.toString('utf8') : '';
    let body: unknown;
    try { body = rawText ? JSON.parse(rawText) : {}; } catch { return noReferrerJson({ ok: false, error: 'Invalid JSON' }, 400); }
    if (!object(body)) return noReferrerJson({ ok: false, error: `Invalid ${kind} payload` }, 400);
    if (scanRawSecrets(body).length > 0) return noReferrerJson({ ok: false, error: 'raw_secrets_forbidden' }, 422);

    const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    const idempHeader = c.req.header('x-idempotency-key');
    if (idempHeader !== undefined && !/^[A-Za-z0-9_.:-]{1,128}$/.test(idempHeader)) {
      return noReferrerJson({ ok: false, error: 'Invalid x-idempotency-key' }, 400);
    }

    let eventPayload: ObjectValue;
    let extraMeta: ObjectValue;
    let derivedPersonKey: string | undefined;
    let explicitIdempKey: string | undefined = idempHeader;
    let fingerprintSource: ObjectValue;
    const fingerprintActor = authMode === 'authenticated' ? actorMeta?.actorId ?? null : null;

    if (kind === 'form') {
      const allowedTopKeys = new Set(['fields', 'submissionId', 'metadata']);
      for (const k of Object.keys(body)) {
        if (!allowedTopKeys.has(k)) return noReferrerJson({ ok: false, error: `Unexpected top-level key: ${k}` }, 400);
      }
      if (!object(body.fields)) return noReferrerJson({ ok: false, error: 'Form payload requires a fields object' }, 400);
      if (body.metadata !== undefined && !object(body.metadata)) return noReferrerJson({ ok: false, error: 'Invalid metadata' }, 400);
      if (body.submissionId !== undefined && (typeof body.submissionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(body.submissionId))) {
        return noReferrerJson({ ok: false, error: 'Invalid submissionId' }, 400);
      }
      const rawFields = body.fields;
      const rawNumberTokens = rawText ? extractFormFieldNumberTokens(rawText) : undefined;
      const checked = validateFormSubmission(trigger, rawFields, rawNumberTokens);
      if (!checked.ok) return noReferrerJson({ ok: false, error: checked.error }, 400);
      if (typeof body.submissionId === 'string') explicitIdempKey ??= body.submissionId;
      const submissionId = typeof body.submissionId === 'string' ? body.submissionId : `sub_${randomUUID()}`;
      const metadata = object(body.metadata) ? body.metadata : undefined;
      eventPayload = {
        type: 'form',
        submissionId,
        submittedAt: new Date(now * 1000).toISOString(),
        fields: rawFields,
        ...(metadata ? { metadata } : {}),
        ...(actorMeta ? { actor: actorMeta } : {}),
      };
      derivedPersonKey = actorMeta?.actorId;
      extraMeta = { submission_id: submissionId };
      fingerprintSource = { kind, fields: rawFields, actorId: fingerprintActor };
    } else {
      const allowedTopKeys = new Set(['message', 'messageId', 'sessionId', 'metadata']);
      for (const k of Object.keys(body)) {
        if (!allowedTopKeys.has(k)) return noReferrerJson({ ok: false, error: `Unexpected top-level key: ${k}` }, 400);
      }
      if (typeof body.message !== 'string' || !body.message.trim()) return noReferrerJson({ ok: false, error: 'Chat message is required' }, 400);
      const maxBytes = typeof trigger.maxMessageBytes === 'number' && Number.isSafeInteger(trigger.maxMessageBytes) ? trigger.maxMessageBytes : DEFAULT_CHAT_MAX_MESSAGE_BYTES;
      if (Buffer.byteLength(body.message, 'utf8') > maxBytes) return noReferrerJson({ ok: false, error: `Chat message exceeds ${maxBytes} bytes` }, 400);
      if (body.messageId !== undefined && (typeof body.messageId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(body.messageId))) {
        return noReferrerJson({ ok: false, error: 'Invalid messageId' }, 400);
      }
      if (body.sessionId !== undefined && (typeof body.sessionId !== 'string' || body.sessionId.trim().length === 0 || body.sessionId.length > 128)) {
        return noReferrerJson({ ok: false, error: 'Invalid sessionId' }, 400);
      }
      if (body.metadata !== undefined && !object(body.metadata)) return noReferrerJson({ ok: false, error: 'Invalid metadata' }, 400);
      if (typeof body.messageId === 'string') explicitIdempKey ??= body.messageId;
      const messageId = typeof body.messageId === 'string' ? body.messageId : `msg_${randomUUID()}`;
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : `sess_${randomUUID()}`;
      const metadata = object(body.metadata) ? body.metadata : undefined;
      eventPayload = {
        type: 'chat',
        messageId,
        sessionId,
        message: body.message,
        ...(metadata ? { metadata } : {}),
        ...(actorMeta ? { actor: actorMeta } : {}),
      };
      const sessionPathValue = typeof trigger.sessionKeyPath === 'string' ? readSafeDotPath(eventPayload, trigger.sessionKeyPath) : undefined;
      const cleanSessionVal = typeof sessionPathValue === 'string' && sessionPathValue.trim() && sessionPathValue.trim().length <= 128 ? sessionPathValue.trim() : undefined;
      if (cleanSessionVal) {
        derivedPersonKey = `chat:${flow.slug}:${cleanSessionVal}`;
      } else if (actorMeta) {
        derivedPersonKey = actorMeta.actorId;
      }
      extraMeta = { message_id: messageId, session_id: sessionId };
      fingerprintSource = {
        kind,
        message: body.message,
        sessionId: typeof body.sessionId === 'string' ? body.sessionId.trim() : null,
        metadata: metadata ?? null,
        actorId: fingerprintActor,
      };
    }

    if (object(trigger.filter)) {
      let matched = false;
      try { matched = evaluateFilter(trigger.filter, eventPayload); } catch { matched = false; }
      if (!matched) {
        return noReferrerJson({ ok: true, filtered: true, ...extraMeta }, 202);
      }
    }

    const replayGuardSpec: { digest: string; ttlSec: number; isSignature: boolean; isTemporaryContentDedupe: boolean } | null = verifiedSignature
      ? {
          digest: sha256Hex(`${kind}:${tokenHash}:${verifiedSignature.timestamp}:${verifiedSignature.matchedSignatureHex}`),
          ttlSec: Math.max(301, verifiedSignature.timestamp + 301 - now),
          isSignature: true,
          isTemporaryContentDedupe: false,
        }
      : explicitIdempKey
        ? {
            digest: sha256Hex(`${kind}:idemp:${tokenHash}:${explicitIdempKey}`),
            ttlSec: 3600,
            isSignature: false,
            isTemporaryContentDedupe: false,
          }
        : authMode === 'public_signed'
          ? {
              digest: sha256Hex(`${kind}:body:${tokenHash}:${sha256Hex(raw)}`),
              ttlSec: 60,
              isSignature: false,
              isTemporaryContentDedupe: true,
            }
          : null;

    const sigDigest = replayGuardSpec?.digest ?? null;
    let requestFingerprint: string | null = null;
    if (replayGuardSpec && !replayGuardSpec.isSignature && !replayGuardSpec.isTemporaryContentDedupe) {
      try {
        requestFingerprint = sha256Hex(canonicalizeJson(fingerprintSource));
      } catch {
        return noReferrerJson({ ok: false, error: `Invalid ${kind} payload` }, 400);
      }
    }
    const fingerprintMatches = async (client: PoolClient, workflowId: string): Promise<boolean> => {
      if (requestFingerprint === null) return true;
      const storedFingerprint = await client.query<{ fingerprint: string | null }>(
        "SELECT metadata_json->>'fingerprint' AS fingerprint FROM fl_dedupe_keys WHERE scope=$1 AND dedupe_key=$2",
        [INGRESS_FINGERPRINT_SCOPE, workflowId],
      );
      return requestFingerprintsMatch(storedFingerprint.rows[0]?.fingerprint, requestFingerprint);
    };
    const replayNonce = sigDigest ? randomUUID() : null;
    const initialId = randomUUID();
    const attemptRunId = `pending:${initialId}`;
    const defaultEventId = sigDigest && !replayGuardSpec?.isTemporaryContentDedupe ? `${kind}_${sigDigest.slice(0, 32)}` : randomUUID();
    const defaultWorkflowId = `${lookup.org_id}:${flow.slug}:${kind}:${defaultEventId}`;
    const effectiveSync = hasRespondToWebhookNode(flow.definition_json);
    if (effectiveSync && !deps.workflowStarter.startSyncWebhook) {
      return noReferrerJson({ ok: false, error: 'sync_webhook_unavailable' }, 503);
    }

    let syncSlotAcquired = false;
    const syncLinkKey = lookup.subscription_id;
    const syncCallerKey = `${lookup.subscription_id}\u0000${preAuthClientKey(c)}`;
    if (effectiveSync) {
      if (
        (activeSyncIngressByCaller.get(syncCallerKey) ?? 0) >= MAX_SYNC_INGRESS_IN_FLIGHT_PER_CALLER ||
        (activeSyncIngressByLink.get(syncLinkKey) ?? 0) >= MAX_SYNC_INGRESS_IN_FLIGHT_PER_LINK ||
        (activeSyncIngressByOrg.get(lookup.org_id) ?? 0) >= MAX_SYNC_INGRESS_IN_FLIGHT_PER_ORG
      ) {
        return noReferrerJson({ ok: false, error: 'sync_ingress_busy' }, 429, { 'Retry-After': '2' });
      }
      adjustSyncCount(activeSyncIngressByCaller, syncCallerKey, 1);
      adjustSyncCount(activeSyncIngressByLink, syncLinkKey, 1);
      adjustSyncCount(activeSyncIngressByOrg, lookup.org_id, 1);
      syncSlotAcquired = true;
    }
    const linkUsage: LinkUsageTarget = {
      orgId: lookup.org_id,
      flowId: flow.id,
      kind,
      nowSec: now,
      paidAnswer: kind === 'chat' && hasPaidAnswerNode(flow.definition_json, flow.subflows),
      defaultQuota: defaultFreshQuota,
    };
    const linkLimitOptions = { onReapedRuns: enqueueRunCallbacks };

    class IdempotencyConflict extends Error {}
    class FormDeliveryInProgress extends Error {}
    class FormDuplicateClaim extends Error {}
    class FormUnauthorizedClaim extends Error {}
    try {
      if (effectiveSync && explicitIdempKey && !verifiedSignature) {
        const waitMs = deps.syncReplyWaitMs ?? DEFAULT_SYNC_REPLY_WAIT_MS;
        const deadline = Date.now() + waitMs;
        for (;;) {
          const stored = await withOrgTx(deps.pool, lookup.org_id, async client => {
            const runRow = await client.query<{ id: string; status: string; definition_json: ObjectValue }>(
              `SELECT r.id,r.status,v.definition_json FROM fl_runs r
               JOIN fl_flow_versions v ON v.org_id=r.org_id AND v.flow_id=r.flow_id AND v.id=r.flow_version_id
               WHERE r.org_id=$1 AND r.workflow_id=$2`,
              [lookup.org_id, defaultWorkflowId],
            );
            const found = runRow.rows[0];
            if (found && !(await fingerprintMatches(client, defaultWorkflowId))) return { kind: 'conflict' as const };
            if (!found || found.status === 'start_failed') return { kind: 'none' as const };
            const respondIds = collectRespondNodeIds(found.definition_json);
            if (respondIds.length > 0) {
              const step = await client.query<{ output_json: unknown }>(
                `SELECT output_json FROM fl_run_steps
                 WHERE org_id=$1 AND run_record_id=$2 AND node_id = ANY($3::text[]) AND status='succeeded' AND output_json IS NOT NULL
                 ORDER BY COALESCE((output_json->>'responded')='true', false) DESC, finished_at ASC NULLS LAST LIMIT 1`,
                [lookup.org_id, found.id, respondIds],
              );
              const reply = storedSyncReply(step.rows[0]?.output_json);
              if (reply) return { kind: 'reply' as const, reply };
            }
            return { kind: ['pending', 'queued', 'running', 'waiting', 'waiting_approval'].includes(found.status) ? 'open' as const : 'none' as const };
          });
          if (stored.kind === 'conflict') return noReferrerJson({ ok: false, error: 'idempotency_conflict' }, 409);
          if (stored.kind === 'reply') return buildSyncHttpResponse(stored.reply);
          if (stored.kind === 'none' || Date.now() >= deadline) break;
          await new Promise(resolve => setTimeout(resolve, SYNC_REPLY_POLL_MS));
        }
      }
      let claimed:
        | { kind: 'duplicate' }
        | { kind: 'in_progress' }
        | { kind: 'reentry_blocked' }
        | { kind: 'claimed'; id: string; paidAnswer: boolean; attemptRunId: string; workflowId: string; eventId: string; versionId: string; definition: ObjectValue; subflows: Record<string, ObjectValue>; versionCreatedAt?: unknown; strictMarker: boolean; event: ObjectValue; personKey: string | undefined; cancel: boolean };
      try {
        claimed = await withCallbackCommitTx(lookup.org_id, async client => {
          await acquireLinkLock(client, linkUsage);
          let resolvedEventId = defaultEventId;
          let resolvedWorkflowId = defaultWorkflowId;
          if (sigDigest && replayNonce) {
            if (replayGuardSpec?.isTemporaryContentDedupe) {
              await client.query(
                "SELECT pg_advisory_xact_lock(hashtextextended('form-dedupe:' || $1 || ':' || $2, 0))",
                [lookup.org_id, sigDigest],
              );
              const prevGuard = await client.query<{
                metadata_json: { state?: string; workflow_id?: string; event_id?: string } | null;
                expired: boolean;
                created_at_sec: number;
              }>(
                "SELECT metadata_json, (expires_at IS NOT NULL AND expires_at <= to_timestamp($2::double precision)) AS expired, EXTRACT(EPOCH FROM created_at)::double precision AS created_at_sec FROM fl_dedupe_keys WHERE scope='webhook_signature' AND dedupe_key=$1 FOR UPDATE",
                [sigDigest, now],
              );
              const prev = prevGuard.rows[0];
              const prevState = prev?.metadata_json?.state;
              const canReuseIdentity =
                prev !== undefined &&
                typeof prev.metadata_json?.workflow_id === 'string' &&
                typeof prev.metadata_json?.event_id === 'string' &&
                ((prevState === 'uncertain' && !prev.expired) ||
                  (prevState === 'pending' && Number.isFinite(prev.created_at_sec) && now <= prev.created_at_sec + 300));
              if (canReuseIdentity) {
                resolvedWorkflowId = prev.metadata_json!.workflow_id!;
                resolvedEventId = prev.metadata_json!.event_id!;
              }
            }
            const guardMeta: ObjectValue = replayGuardSpec?.isTemporaryContentDedupe
              ? { state: 'pending', nonce: replayNonce, workflow_id: resolvedWorkflowId, event_id: resolvedEventId }
              : { state: 'pending', nonce: replayNonce };
            const replayGuard = await client.query(
              `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
               VALUES ($1,'webhook_signature',$2,$3,to_timestamp($4::double precision),to_timestamp($4::double precision + 60))
               ON CONFLICT (org_id,scope,dedupe_key) DO UPDATE
                 SET metadata_json=EXCLUDED.metadata_json,created_at=EXCLUDED.created_at,expires_at=EXCLUDED.expires_at
                 WHERE (fl_dedupe_keys.expires_at IS NOT NULL AND fl_dedupe_keys.expires_at <= to_timestamp($4::double precision))
                    OR fl_dedupe_keys.metadata_json->>'state' = 'uncertain'
               RETURNING dedupe_key`,
              [lookup.org_id, sigDigest, JSON.stringify(guardMeta), now],
            );
            if (replayGuard.rowCount === 0) {
              if (!(await fingerprintMatches(client, resolvedWorkflowId))) throw new IdempotencyConflict();
              const existingGuard = await client.query<{ metadata_json: { state?: string } | null }>(
                "SELECT metadata_json FROM fl_dedupe_keys WHERE scope='webhook_signature' AND dedupe_key=$1",
                [sigDigest],
              );
              return existingGuard.rows[0]?.metadata_json?.state === 'pending' ? { kind: 'in_progress' as const } : { kind: 'duplicate' as const };
            }
          }
          const priorRun = await client.query<{ status: string }>('SELECT status FROM fl_runs WHERE workflow_id=$1', [resolvedWorkflowId]);
          if (priorRun.rows[0] && !(await fingerprintMatches(client, resolvedWorkflowId))) throw new IdempotencyConflict();
          if (!priorRun.rows[0] || priorRun.rows[0].status === 'start_failed') {
            const reentry = await claimReentry(client, {
              orgId: lookup.org_id, flowId: flow.id, definition: flow.definition_json, event: eventPayload,
              personKey: derivedPersonKey, workflowId: resolvedWorkflowId, nowSec: now,
            });
            if (!reentry.allowed) {
              if (replayGuardSpec && sigDigest && replayNonce) {
                await client.query(
                  `UPDATE fl_dedupe_keys SET metadata_json=metadata_json || '{"state":"accepted"}'::jsonb,expires_at=to_timestamp($3::double precision)
                   WHERE scope='webhook_signature' AND dedupe_key=$1 AND metadata_json->>'nonce'=$2`,
                  [sigDigest, replayNonce, now + replayGuardSpec.ttlSec],
                );
              }
              return { kind: 'reentry_blocked' as const };
            }
          }
          const inserted = await client.query<{ id: string }>(
            `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,started_at,lease_expires_at)
             SELECT $1,$2,f.id,f.active_version_id,$3,$4,'pending',$5,$6,$11,$12,to_timestamp($13::double precision),to_timestamp($13::double precision + 60)
             FROM fl_flows f JOIN fl_trigger_subscriptions s ON s.org_id=f.org_id AND s.flow_id=f.id AND s.flow_version_id=f.active_version_id
             WHERE f.id=$7 AND f.status='active' AND s.id=$8 AND s.enabled AND s.subscription_token_hash=$9 AND f.active_version_id=$10
             ON CONFLICT (org_id,workflow_id) DO NOTHING RETURNING id`,
            [initialId, lookup.org_id, resolvedWorkflowId, attemptRunId, resolvedEventId, JSON.stringify(eventPayload), flow.id, lookup.subscription_id, tokenHash, flow.version_id, derivedPersonKey ?? null, cancelOnWithdrawal(flow.definition_json), now],
          );
          if (inserted.rows[0]) {
            await enforceLinkLimits(client, { ...linkUsage, excludeRunId: inserted.rows[0].id }, linkLimitOptions);
            await consumeQuota(client, lookup.org_id, now, inserted.rows[0].id, true);
            if (requestFingerprint !== null) {
              await client.query(
                `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json) VALUES ($1,$2,$3,$4::jsonb)
                 ON CONFLICT (org_id,scope,dedupe_key) DO UPDATE SET metadata_json=EXCLUDED.metadata_json,created_at=now(),expires_at=NULL`,
                [lookup.org_id, INGRESS_FINGERPRINT_SCOPE, resolvedWorkflowId, JSON.stringify({ fingerprint: requestFingerprint })],
              );
            }
            return {
              kind: 'claimed' as const,
              id: inserted.rows[0].id,
              paidAnswer: linkUsage.paidAnswer,
              attemptRunId,
              workflowId: resolvedWorkflowId,
              eventId: resolvedEventId,
              versionId: flow.version_id,
              definition: flow.definition_json,
              subflows: flow.subflows,
              versionCreatedAt: flow.version_created_at,
              strictMarker: flow.strictMarker,
              event: eventPayload,
              personKey: derivedPersonKey,
              cancel: cancelOnWithdrawal(flow.definition_json),
            };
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
              [resolvedWorkflowId, attemptRunId, flow.id, lookup.subscription_id, tokenHash, flow.version_id, now],
            );
            if (reclaimed.rows[0]) {
              const row = reclaimed.rows[0];
              let definition = flow.definition_json;
              let subflows = flow.subflows;
              let versionCreatedAt = flow.version_created_at;
              let strictMarker = flow.strictMarker;
              if (row.flow_version_id !== flow.version_id) {
                const ver = await client.query<{ definition_json: ObjectValue; published_at?: unknown }>('SELECT definition_json,published_at FROM fl_flow_versions WHERE id=$1', [row.flow_version_id]);
                if (ver.rows[0]) {
                  definition = ver.rows[0].definition_json;
                  subflows = await resolveSubflowSnapshots(client, definition);
                  versionCreatedAt = ver.rows[0].published_at;
                  strictMarker = await hasStrictHttpV1Marker(client, row.flow_version_id);
                }
              }
              const reclaimPaid = kind === 'chat' && hasPaidAnswerNode(definition, subflows);
              if (row.prev_status === 'timed_out') {
                await enforceLinkLimits(client, { ...linkUsage, paidAnswer: reclaimPaid, excludeRunId: row.id, chargeUsage: false }, linkLimitOptions);
                await consumeQuota(client, lookup.org_id, now, row.id, false);
              } else if (row.prev_status !== 'pending') {
                await enforceLinkLimits(client, { ...linkUsage, paidAnswer: reclaimPaid, excludeRunId: row.id }, linkLimitOptions);
                await consumeQuota(client, lookup.org_id, now, row.id, true);
              }
              return {
                kind: 'claimed' as const,
                id: row.id,
                paidAnswer: reclaimPaid,
                attemptRunId,
                workflowId: resolvedWorkflowId,
                eventId: resolvedEventId,
                versionId: row.flow_version_id,
                definition,
                subflows,
                versionCreatedAt,
                strictMarker,
                event: object(row.trigger_payload_json) ? row.trigger_payload_json : eventPayload,
                personKey: row.person_key ?? undefined,
                cancel: Boolean(row.cancel_on_withdrawal),
              };
            }
            const activeSub = await client.query(
              "SELECT 1 FROM fl_flows f JOIN fl_trigger_subscriptions s ON s.org_id=f.org_id AND s.flow_id=f.id AND s.flow_version_id=f.active_version_id WHERE f.id=$1 AND f.status='active' AND s.id=$2 AND s.enabled AND s.subscription_token_hash=$3 AND f.active_version_id=$4",
              [flow.id, lookup.subscription_id, tokenHash, flow.version_id],
            );
            if (activeSub.rows[0]) {
              const existingRun = await client.query<{ status: string; error_summary: string | null }>(
                'SELECT status,error_summary FROM fl_runs WHERE workflow_id=$1',
                [resolvedWorkflowId],
              );
              if (existingRun.rows[0]?.status === 'pending' && existingRun.rows[0]?.error_summary !== 'confirmed_started_unrecorded') {
                throw new FormDeliveryInProgress();
              }
              throw new FormDuplicateClaim();
            }
          }
          throw new FormUnauthorizedClaim();
        });
      } catch (error) {
        if (error instanceof IdempotencyConflict) return noReferrerJson({ ok: false, error: 'idempotency_conflict' }, 409);
        if (error instanceof FormDeliveryInProgress) return noReferrerJson({ ok: false, error: 'delivery_in_progress' }, 503, { 'Retry-After': '1' });
        if (error instanceof FormDuplicateClaim) {
          return noReferrerJson({ ok: false, error: replayGuardSpec?.isSignature ? 'duplicate_webhook_signature' : 'duplicate_submission' }, 409);
        }
        if (error instanceof FormUnauthorizedClaim) return noReferrerJson({ ok: false, error: 'unauthorized' }, 401);
        if (error instanceof LinkLimitExceededError) return noReferrerJson({ ok: false, error: 'link_limit_exceeded' }, 429, { 'Retry-After': String(error.retryAfterSec) });
        if (error instanceof QuotaExceededError) return quotaExceededResponse(error, { redactDetails: true });
        throw error;
      }
      if (claimed.kind === 'in_progress') return noReferrerJson({ ok: false, error: 'delivery_in_progress' }, 503, { 'Retry-After': '1' });
      if (claimed.kind === 'reentry_blocked') return noReferrerJson({ ok: true, ignored: true, reason: 'reentry_blocked', ...extraMeta }, 202);
      if (claimed.kind === 'duplicate') {
        return noReferrerJson({ ok: false, error: replayGuardSpec?.isSignature ? 'duplicate_webhook_signature' : 'duplicate_submission' }, 409);
      }

      const claimedId = claimed.id;
      const claimedAttempt = claimed.attemptRunId;
      const workflowId = claimed.workflowId;
      const eventId = claimed.eventId;
      const sealGuard = async (client: PoolClient, state: 'accepted' | 'uncertain') => {
        if (!replayGuardSpec || !sigDigest || !replayNonce) return;
        const expiresAtSec =
          state === 'uncertain' && replayGuardSpec.isTemporaryContentDedupe
            ? now + Math.max(replayGuardSpec.ttlSec, 300)
            : now + replayGuardSpec.ttlSec;
        const nextMeta: ObjectValue = replayGuardSpec.isTemporaryContentDedupe
          ? { state, nonce: replayNonce, workflow_id: workflowId, event_id: eventId }
          : { state, nonce: replayNonce };
        await client.query(
          "UPDATE fl_dedupe_keys SET metadata_json=$3,expires_at=to_timestamp($4::double precision) WHERE scope='webhook_signature' AND dedupe_key=$1 AND metadata_json->>'nonce'=$2",
          [sigDigest, replayNonce, JSON.stringify(nextMeta), expiresAtSec],
        );
      };
      const markStartFailed = async () => withCallbackCommitTx(lookup.org_id, async client => {
        await acquireLinkLock(client, linkUsage);
        const startedSec = await markRunStartFailedRow(client, claimedId, claimedAttempt, 'Workflow start failed', now);
        if (startedSec !== null) {
          await releaseLinkUsage(client, { ...linkUsage, paidAnswer: claimed.paidAnswer }, startedSec);
          await refundRunQuota(client, lookup.org_id, startedSec);
          await enqueueRunCallbacks(client, lookup.org_id, [claimedId], now);
          await releaseReentry(client, flow.id, workflowId);
          if (sigDigest && replayNonce) {
            await client.query("DELETE FROM fl_dedupe_keys WHERE scope='webhook_signature' AND dedupe_key=$1 AND metadata_json->>'nonce'=$2", [sigDigest, replayNonce]);
          }
        } else {
          await markRunUncertainStart(client, claimedId, claimedAttempt);
          await sealGuard(client, 'uncertain');
        }
      });

      const request: StartWorkflowRequest = {
        workflowId,
        orgId: lookup.org_id,
        flowId: flow.id,
        flowSlug: flow.slug,
        flowVersionId: claimed.versionId,
        runRecordId: claimedId,
        definition: claimed.definition,
        ...(Object.keys(claimed.subflows).length > 0 ? { subflows: claimed.subflows } : {}),
        triggerEventId: eventId,
        event: claimed.event,
        ...(claimed.personKey ? { personKey: claimed.personKey } : {}),
        cancelOnWithdrawal: claimed.cancel,
        strictHttpV1: resolveStrictHttpV1(claimed.definition, claimed.subflows, claimed.versionCreatedAt, claimed.strictMarker),
      };

      const isSyncRun = hasRespondToWebhookNode(claimed.definition);
      if (isSyncRun && deps.workflowStarter.startSyncWebhook) {
        let response: SyncWebhookResult;
        try {
          response = await deps.workflowStarter.startSyncWebhook(request);
        } catch (error) {
          if (isConfirmedNotStarted(error)) {
            await markStartFailed();
            return noReferrerJson({ ok: false, error: 'workflow_start_failed' }, 503);
          }
          await withOrgTx(deps.pool, lookup.org_id, async client => {
            if (isConfirmedStarted(error)) {
              await markRunConfirmedStartedUnrecorded(client, claimedId, claimedAttempt);
              await sealGuard(client, 'accepted');
            } else {
              await markRunUncertainStart(client, claimedId, claimedAttempt);
              await sealGuard(client, 'uncertain');
            }
          });
          const timeout = (error instanceof WorkflowBridgeError && error.status === 504) || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'));
          return noReferrerJson({ ok: false, error: timeout ? 'webhook_response_timeout' : 'webhook_execution_failed' }, timeout ? 504 : 502);
        }
        try {
          await withCallbackCommitTx(lookup.org_id, async client => {
            const syncUpd = await client.query<{ status: string; prev_status: string | null }>(
              "UPDATE fl_runs SET run_id=COALESCE($2,run_id),status=CASE WHEN status='pending' OR status='timed_out' THEN $3 ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN (status='pending' OR status='timed_out') AND $3 IN ('succeeded','failed','cancelled','timed_out') THEN now() WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$4 OR (run_id LIKE 'pending:%' AND status='timed_out')) RETURNING status, OLD.status AS prev_status",
              [claimedId, nonempty(response.runId) ? response.runId : null, normalizedRunStatus(response.runStatus), claimedAttempt],
            );
            if (syncUpd.rows[0]?.status === 'waiting_approval' && syncUpd.rows[0]?.prev_status !== 'waiting_approval') {
              await stampRunApprovalEnteredInTx(client, lookup.org_id, claimedId);
            }
            await sealGuard(client, 'accepted');
            const enq = await safeEnqueueAgentCallbacksInTx(client, lookup.org_id, [claimedId], callbackNowSec());
            if (enq > 0) queueDrainOnCommit(client, lookup.org_id);
          });
          notifyRunUpdate(lookup.org_id, claimedId);
        } catch {
          await withOrgTx(deps.pool, lookup.org_id, async client => {
            await markRunConfirmedStartedUnrecorded(client, claimedId, claimedAttempt);
            await sealGuard(client, 'accepted');
          }).catch(() => {});
          return noReferrerJson({ ok: false, error: 'run_persistence_failed' }, 503);
        }
        return buildSyncHttpResponse(response);
      }

      let run: StartWorkflowResult;
      try {
        run = await deps.workflowStarter.startWorkflow(request);
        if (run.workflowId !== workflowId || !nonempty(run.runId)) throw new Error('Invalid workflow starter result');
      } catch (error) {
        if (isConfirmedNotStarted(error)) {
          await markStartFailed();
          return noReferrerJson({ ok: false, error: 'workflow_start_failed' }, 503);
        }
        await withOrgTx(deps.pool, lookup.org_id, async client => {
          if (isConfirmedStarted(error)) {
            await markRunConfirmedStartedUnrecorded(client, claimedId, claimedAttempt);
            await sealGuard(client, 'accepted');
          } else {
            await markRunUncertainStart(client, claimedId, claimedAttempt);
            await sealGuard(client, 'uncertain');
          }
        });
        return noReferrerJson({ ok: false, error: 'workflow_start_uncertain' }, 504);
      }
      try {
        await withOrgTx(deps.pool, lookup.org_id, async client => {
          await client.query("UPDATE fl_runs SET run_id=$2,status=CASE WHEN status='pending' OR status='timed_out' THEN 'running' ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$3 OR (run_id LIKE 'pending:%' AND status='timed_out'))", [claimedId, run.runId, claimedAttempt]);
          await sealGuard(client, 'accepted');
        });
      } catch {
        await withOrgTx(deps.pool, lookup.org_id, async client => {
          await markRunConfirmedStartedUnrecorded(client, claimedId, claimedAttempt);
          await sealGuard(client, 'accepted');
        }).catch(() => {});
        return noReferrerJson({ ok: false, error: 'run_persistence_failed' }, 503);
      }
      const responseMeta: ObjectValue =
        kind === 'form'
          ? { submission_id: typeof claimed.event.submissionId === 'string' ? claimed.event.submissionId : extraMeta.submission_id }
          : {
              message_id: typeof claimed.event.messageId === 'string' ? claimed.event.messageId : extraMeta.message_id,
              session_id: typeof claimed.event.sessionId === 'string' ? claimed.event.sessionId : extraMeta.session_id,
            };
      return noReferrerJson({ ok: true, workflow_id: workflowId, run_id: run.runId, ...responseMeta }, 202);
    } finally {
      if (syncSlotAcquired) {
        adjustSyncCount(activeSyncIngressByCaller, syncCallerKey, -1);
        adjustSyncCount(activeSyncIngressByLink, syncLinkKey, -1);
        adjustSyncCount(activeSyncIngressByOrg, lookup.org_id, -1);
      }
    }
  };

  app.post('/v1/ingress/forms/:token', handleFormOrChatIngress('form'));
  app.post('/v1/ingress/chat/:token', handleFormOrChatIngress('chat'));

  app.post('/v1/ingress/human-input/:token', async (c) => {
    const preLimited = rateLimit('preauth', `human_input:${preAuthClientKey(c)}`);
    if (preLimited) return preLimited;
    if (!nonempty(deps.humanInputTokenSecret)) {
      return noReferrerJson({ ok: false, error: 'human_input_tokens_unconfigured' }, 503);
    }
    const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    const verified = verifyHumanInputToken(deps.humanInputTokenSecret, c.req.param('token'), now);
    if (!verified) return noReferrerJson({ ok: false, error: 'unauthorized' }, 401);
    const limited = rateLimit('human_input', verified.orgId);
    if (limited) return limited;
    const raw = Buffer.from(await c.req.arrayBuffer());
    let body: unknown;
    try { body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch { return noReferrerJson({ ok: false, error: 'Invalid JSON' }, 400); }
    if (!object(body)) return noReferrerJson({ ok: false, error: 'Invalid human input payload' }, 400);
    if (scanRawSecrets(body).length > 0) return noReferrerJson({ ok: false, error: 'raw_secrets_forbidden' }, 422);
    let payload: ObjectValue;
    if (Object.hasOwn(body, 'payload')) {
      if (!object(body.payload) || Object.keys(body).length !== 1) {
        return noReferrerJson({ ok: false, error: 'Invalid human input payload' }, 400);
      }
      payload = body.payload;
    } else {
      payload = body;
    }
    if (!deps.workflowStarter.signalEvent) return noReferrerJson({ ok: false, error: 'event_signal_unavailable' }, 503);

    const claimNonce = randomUUID();
    const claimed = await withOrgTx(deps.pool, verified.orgId, async client => {
      const row = await client.query<{ value_json: unknown }>(
        'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND expires_at > to_timestamp($3::double precision) FOR UPDATE',
        [HUMAN_INPUT_TOKEN_NAMESPACE, verified.tokenId, now],
      );
      const record = row.rows[0]?.value_json;
      if (
        !object(record) ||
        record.state !== 'active' ||
        typeof record.run_record_id !== 'string' ||
        typeof record.workflow_id !== 'string' ||
        typeof record.event_name !== 'string'
      ) {
        return { kind: 'unauthorized' as const };
      }
      if (object(record.input_schema) && !matchesJsonSchema(payload, record.input_schema as JsonSchema)) {
        return { kind: 'invalid_payload' as const };
      }
      const runRes = await client.query<{ id: string; status: string; workflow_id: string }>(
        'SELECT id,status,workflow_id FROM fl_runs WHERE id=$1',
        [record.run_record_id],
      );
      const runRow = runRes.rows[0];
      if (!runRow || TERMINAL_RUN_STATUSES.has(runRow.status)) return { kind: 'unauthorized' as const };
      const updatedRecord: ObjectValue = { ...record, state: 'consumed', claim_nonce: claimNonce, consumed_at: now };
      await client.query(
        'UPDATE fl_state_kv SET value_json=$3,updated_at=now() WHERE namespace=$1 AND key=$2',
        [HUMAN_INPUT_TOKEN_NAMESPACE, verified.tokenId, JSON.stringify(updatedRecord)],
      );
      return {
        kind: 'claimed' as const,
        runId: runRow.id,
        workflowId: runRow.workflow_id,
        eventName: record.event_name,
        correlationKey: typeof record.correlation_key === 'string' ? record.correlation_key : undefined,
        originalRecord: record,
      };
    });

    if (claimed.kind === 'unauthorized') return noReferrerJson({ ok: false, error: 'unauthorized' }, 401);
    if (claimed.kind === 'invalid_payload') return noReferrerJson({ ok: false, error: 'Human input failed inputSchema validation' }, 400);

    const eventId = `human_tok:${verified.tokenId}`;
    try {
      await deps.workflowStarter.signalEvent({
        workflowId: claimed.workflowId,
        orgId: verified.orgId,
        eventName: claimed.eventName,
        eventId,
        ...(claimed.correlationKey ? { correlationKey: claimed.correlationKey } : {}),
        payload,
      });
    } catch (error) {
      if (isConfirmedNotStarted(error)) {
        await withOrgTx(deps.pool, verified.orgId, client =>
          client.query(
            "UPDATE fl_state_kv SET value_json=$3,updated_at=now() WHERE namespace=$1 AND key=$2 AND value_json->>'claim_nonce'=$4",
            [HUMAN_INPUT_TOKEN_NAMESPACE, verified.tokenId, JSON.stringify(claimed.originalRecord), claimNonce],
          ),
        ).catch(() => {});
      }
      return noReferrerJson({ ok: false, error: 'signal_delivery_failed' }, 503);
    }

    await withOrgTx(deps.pool, verified.orgId, async client => {
      await client.query(
        "DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND value_json->>'claim_nonce'=$3",
        [HUMAN_INPUT_TOKEN_NAMESPACE, verified.tokenId, claimNonce],
      );
      await recordAuditEvent(client, {
        orgId: verified.orgId,
        actorId: 'human_input_token',
        actorRole: 'external',
        action: 'run.human_input_token_consumed',
        resourceType: 'run',
        resourceId: claimed.runId,
        summary: `Resumed run ${claimed.runId} via signed human input token`,
        metadata: { event_name: claimed.eventName, workflow_id: claimed.workflowId },
      });
    });

    return noReferrerJson({ ok: true, run_id: claimed.runId, workflow_id: claimed.workflowId, event_id: eventId }, 200);
  });

  app.post('/v1/ingress/webhooks/:token', async (c) => {
    const preLimited = rateLimit('webhook_preauth', preAuthClientKey(c));
    if (preLimited) return preLimited;
    const raw = Buffer.from(await c.req.arrayBuffer()); const tokenHash = sha256Hex(c.req.param('token'));
    const lookup = await lookupSubscriptionByTokenHash(deps.pool, tokenHash); if (!lookup) return unauthorized();
    const flow = await withOrgTx(deps.pool, lookup.org_id, async client => {
      const rows = await client.query<{ id: string; slug: string; version_id: string; definition_json: ObjectValue; webhook_secret_ref: string | null; version_created_at?: unknown }>(`SELECT f.id,f.slug,v.id AS version_id,v.definition_json,s.webhook_secret_ref,v.published_at AS version_created_at FROM fl_trigger_subscriptions s JOIN fl_flows f ON f.org_id=s.org_id AND f.id=s.flow_id JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id WHERE s.id=$1 AND s.subscription_token_hash=$2 AND s.enabled AND s.trigger_kind='webhook' AND s.flow_version_id=f.active_version_id AND f.status='active'`, [lookup.subscription_id, tokenHash]);
      if (!rows.rows[0]) return null;
      const subflows = await resolveSubflowSnapshots(client, rows.rows[0].definition_json);
      const strictMarker = await hasStrictHttpV1Marker(client, rows.rows[0].version_id);
      return { ...rows.rows[0], subflows, strictMarker };
    });
    if (!flow) return unauthorized();
    const providerConfig = resolveTriggerWebhookProvider(flow.definition_json);
    const nowSec = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    let resolvedSecret: string | null = null;
    if (flow.webhook_secret_ref) {
      try { resolvedSecret = await deps.webhookSecretResolver?.(flow.webhook_secret_ref, lookup.org_id) ?? null; } catch { return unauthorized(); }
      if (!resolvedSecret) return unauthorized();
    } else if (providerConfig.provider !== 'archway') {
      return unauthorized();
    }
    let canonicalUrl = c.req.url;
    if (deps.publicBaseUrl) {
      try {
        const parsedReq = new URL(c.req.url);
        canonicalUrl = `${deps.publicBaseUrl.replace(/\/$/, '')}${parsedReq.pathname}${parsedReq.search}`;
      } catch {
        canonicalUrl = c.req.url;
      }
    }
    const verified = verifyProviderWebhook({
      provider: providerConfig.provider,
      rawBody: raw,
      headers: c.req.raw.headers,
      secret: resolvedSecret,
      canonicalUrl,
      nowSec,
    });
    if (!verified.ok) return verified.status === 401 ? unauthorized() : invalid(verified.error);
    const limited = rateLimit('webhook', lookup.org_id); if (limited) return limited;
    if (verified.kind === 'challenge') {
      return c.json(verified.responseBody, verified.status);
    }
    const candidateEventTypes =
      verified.eventTypes && verified.eventTypes.length > 0
        ? verified.eventTypes
        : [verified.eventType];
    const matchedEventTypes = providerConfig.eventTypes
      ? candidateEventTypes.filter(item => providerConfig.eventTypes!.includes(item))
      : candidateEventTypes;
    if (providerConfig.eventTypes && matchedEventTypes.length === 0) {
      return c.json({ ok: true, ignored: true, provider: verified.provider, eventType: verified.eventType }, 202);
    }
    const effectiveEventType = matchedEventTypes[0] ?? verified.eventType;
    let normalizedPayload: ObjectValue = verified.payload;
    if (
      verified.provider === 'hubspot' &&
      providerConfig.eventTypes &&
      Array.isArray(verified.payload.items)
    ) {
      normalizedPayload = {
        ...verified.payload,
        items: verified.payload.items.filter(entry => {
          if (!object(entry)) return false;
          const entryType =
            typeof entry.subscriptionType === 'string'
              ? entry.subscriptionType
              : typeof entry.eventType === 'string'
                ? entry.eventType
                : '';
          return providerConfig.eventTypes!.includes(entryType);
        }),
      };
    }
    const event: ObjectValue = providerConfig.explicit
      ? {
          provider: verified.provider,
          eventType: effectiveEventType,
          ...(verified.deliveryId ? { deliveryId: verified.deliveryId } : {}),
          ...(verified.shopDomain ? { shopDomain: verified.shopDomain } : {}),
          ...(verified.apiVersion ? { apiVersion: verified.apiVersion } : {}),
          ...(verified.triggeredAt ? { triggeredAt: verified.triggeredAt } : {}),
          verified: verified.verified,
          receivedAt: new Date(nowSec * 1000).toISOString(),
          payload: normalizedPayload,
        }
      : normalizedPayload;
    if (scanRawSecrets(event).length) return invalid('Invalid webhook payload');
    const triggerFilter = object(flow.definition_json.trigger) && object(flow.definition_json.trigger.filter)
      ? flow.definition_json.trigger.filter
      : null;
    if (triggerFilter && !evaluateFilter(triggerFilter, event)) {
      return c.json({ ok: true, filtered: true, provider: verified.provider, eventType: effectiveEventType }, 202);
    }
    const isSyncDef = (def: ObjectValue) => Array.isArray(def.nodes) && def.nodes.some(node => object(node) && node.type === 'respond_to_webhook');
    const providerDescriptor = getWebhookProvider(verified.provider);
    const verifiedSignature = verified.verified && verified.dedupeDigest
      ? {
          timestamp: verified.timestamp,
          ttlSec:
            verified.deliveryId || !providerDescriptor?.replayWindowSec
              ? 86_400
              : 301,
        }
      : null;
    const sigDigest = verifiedSignature
      ? sha256Hex(
          providerConfig.explicit
            ? `${tokenHash}:${verified.provider}:${verified.dedupeDigest}`
            : `${tokenHash}:${verified.dedupeDigest}`,
        )
      : null;
    const replayNonce = sigDigest ? randomUUID() : null;
    const initialId = randomUUID();
    const attemptRunId = `pending:${initialId}`;
    const eventId = sigDigest ? `wh_${sigDigest.slice(0, 32)}` : randomUUID();
    const workflowId = `${lookup.org_id}:${flow.slug}:webhook:${eventId}`;
    class UnauthorizedWebhookClaim extends Error {}
    class DuplicateWebhookClaim extends Error {}
    class WebhookDeliveryInProgress extends Error {}
    class SyncWebhookUnavailable extends Error {}
    type WebhookClaimResult =
      | { kind: 'duplicate' }
      | { kind: 'in_progress' }
      | { kind: 'reentry_blocked' }
      | { kind: 'claimed'; id: string; attemptRunId: string; versionId: string; definition: ObjectValue; subflows: Record<string, ObjectValue>; versionCreatedAt?: unknown; strictMarker: boolean; event: ObjectValue; personKey: string | undefined; cancel: boolean };
    let claimed: WebhookClaimResult;
    try {
      claimed = await withCallbackCommitTx(lookup.org_id, async client => {
        const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
        const priorRun = await client.query<{ status: string }>('SELECT status FROM fl_runs WHERE workflow_id=$1', [workflowId]);
        if (!priorRun.rows[0] || priorRun.rows[0].status === 'start_failed') {
          const reentry = await claimReentry(client, {
            orgId: lookup.org_id, flowId: flow.id, definition: flow.definition_json, event: event as ObjectValue,
            personKey: personKey(event), workflowId, nowSec: now,
          });
          if (!reentry.allowed) return { kind: 'reentry_blocked' as const };
        }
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
          return { kind: 'claimed' as const, id: inserted.rows[0].id, attemptRunId, versionId: flow.version_id, definition: flow.definition_json, subflows: flow.subflows, versionCreatedAt: flow.version_created_at, strictMarker: flow.strictMarker, event: event as ObjectValue, personKey: personKey(event), cancel: cancelOnWithdrawal(flow.definition_json) };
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
            let versionCreatedAt = flow.version_created_at;
            let strictMarker = flow.strictMarker;
            if (row.flow_version_id !== flow.version_id) {
              const ver = await client.query<{ definition_json: ObjectValue; published_at?: unknown }>('SELECT definition_json,published_at FROM fl_flow_versions WHERE id=$1', [row.flow_version_id]);
              if (ver.rows[0]) {
                definition = ver.rows[0].definition_json;
                subflows = await resolveSubflowSnapshots(client, definition);
                versionCreatedAt = ver.rows[0].published_at;
                strictMarker = await hasStrictHttpV1Marker(client, row.flow_version_id);
              }
            }
            if (isSyncDef(definition) && !deps.workflowStarter.startSyncWebhook) throw new SyncWebhookUnavailable();
            if (row.prev_status === 'timed_out') {
              await consumeQuota(client, lookup.org_id, now, row.id, false);
            } else if (row.prev_status !== 'pending') {
              await consumeQuota(client, lookup.org_id, now, row.id, true);
            }
            return { kind: 'claimed' as const, id: row.id, attemptRunId, versionId: row.flow_version_id, definition, subflows, versionCreatedAt, strictMarker, event: object(row.trigger_payload_json) ? row.trigger_payload_json : event as ObjectValue, personKey: row.person_key ?? undefined, cancel: Boolean(row.cancel_on_withdrawal) };
          }
          const activeSub = await client.query('SELECT 1 FROM fl_flows f JOIN fl_trigger_subscriptions s ON s.org_id=f.org_id AND s.flow_id=f.id AND s.flow_version_id=f.active_version_id WHERE f.id=$1 AND f.status=\'active\' AND s.id=$2 AND s.enabled AND s.subscription_token_hash=$3 AND f.active_version_id=$4', [flow.id, lookup.subscription_id, tokenHash, flow.version_id]);
          if (activeSub.rows[0]) {
            const existingRun = await client.query<{ status: string; error_summary: string | null }>(
              'SELECT status,error_summary FROM fl_runs WHERE workflow_id=$1',
              [workflowId],
            );
            if (existingRun.rows[0]?.status === 'pending' && existingRun.rows[0]?.error_summary !== 'confirmed_started_unrecorded') {
              throw new WebhookDeliveryInProgress();
            }
            throw new DuplicateWebhookClaim();
          }
        }
        throw new UnauthorizedWebhookClaim();
      });
    } catch (error) {
      if (error instanceof UnauthorizedWebhookClaim) return unauthorized();
      if (error instanceof WebhookDeliveryInProgress) return c.json({ ok: false, error: 'delivery_in_progress' }, 503, { 'Retry-After': '1' });
      if (error instanceof DuplicateWebhookClaim) return c.json({ ok: false, error: 'duplicate_webhook_signature' }, 409);
      if (error instanceof SyncWebhookUnavailable) return c.json({ ok: false, error: 'sync_webhook_unavailable' }, 503);
      if (error instanceof QuotaExceededError) return quotaExceededResponse(error, { redactDetails: true });
      throw error;
    }
    if (claimed.kind === 'in_progress') return c.json({ ok: false, error: 'delivery_in_progress' }, 503, { 'Retry-After': '1' });
    if (claimed.kind === 'duplicate') return c.json({ ok: false, error: 'duplicate_webhook_signature' }, 409);
    if (claimed.kind === 'reentry_blocked') return c.json({ ok: true, ignored: true, reason: 'reentry_blocked' }, 202);
    const id = claimed.id;
    const claimedAttempt = claimed.attemptRunId;
    const effectiveSync = isSyncDef(claimed.definition);
    const sealAcceptedGuard = async (client: PoolClient) => {
      if (!verifiedSignature || !sigDigest || !replayNonce) return;
      const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
      const expiresAtSec = Math.max(now + verifiedSignature.ttlSec, verifiedSignature.timestamp + verifiedSignature.ttlSec);
      await client.query(
        `UPDATE fl_dedupe_keys SET metadata_json=$3,expires_at=to_timestamp($4::double precision)
         WHERE scope='webhook_signature' AND dedupe_key=$1 AND metadata_json->>'nonce'=$2`,
        [sigDigest, replayNonce, JSON.stringify({ state: 'accepted', nonce: replayNonce }), expiresAtSec],
      );
    };
    const markGuardUncertain = async (client: PoolClient) => {
      if (!verifiedSignature || !sigDigest || !replayNonce) return;
      const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
      const expiresAtSec = Math.max(now + verifiedSignature.ttlSec, verifiedSignature.timestamp + verifiedSignature.ttlSec);
      await client.query(
        `UPDATE fl_dedupe_keys SET metadata_json=$3,expires_at=to_timestamp($4::double precision)
         WHERE scope='webhook_signature' AND dedupe_key=$1 AND metadata_json->>'nonce'=$2`,
        [sigDigest, replayNonce, JSON.stringify({ state: 'uncertain', nonce: replayNonce }), expiresAtSec],
      );
    };
    const markStartFailed = async () => withCallbackCommitTx(lookup.org_id, async client => {
      const transitioned = await markRunStartFailedAndRefund(client, lookup.org_id, id, claimedAttempt, 'Workflow start failed', deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
      if (transitioned) {
        await releaseReentry(client, flow.id, workflowId);
        if (sigDigest && replayNonce) {
          await client.query("DELETE FROM fl_dedupe_keys WHERE scope='webhook_signature' AND dedupe_key=$1 AND metadata_json->>'nonce'=$2", [sigDigest, replayNonce]);
        }
      } else {
        await markRunUncertainStart(client, id, claimedAttempt);
        await markGuardUncertain(client);
      }
    });
    const request: StartWorkflowRequest = { workflowId, orgId: lookup.org_id, flowId: flow.id, flowSlug: flow.slug, flowVersionId: claimed.versionId, runRecordId: id, definition: claimed.definition, ...(Object.keys(claimed.subflows).length > 0 ? { subflows: claimed.subflows } : {}), triggerEventId: eventId, event: claimed.event, ...(claimed.personKey ? { personKey: claimed.personKey } : {}), cancelOnWithdrawal: claimed.cancel, strictHttpV1: resolveStrictHttpV1(claimed.definition, claimed.subflows, claimed.versionCreatedAt, claimed.strictMarker) };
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
        await withCallbackCommitTx(lookup.org_id, async client => {
          const syncUpd = await client.query<{ status: string; prev_status: string | null }>(
            "UPDATE fl_runs SET run_id=COALESCE($2,run_id),status=CASE WHEN status='pending' OR status='timed_out' THEN $3 ELSE status END,error_summary=CASE WHEN status='pending' OR status='timed_out' THEN NULL ELSE error_summary END,finished_at=CASE WHEN (status='pending' OR status='timed_out') AND $3 IN ('succeeded','failed','cancelled','timed_out') THEN now() WHEN status='timed_out' THEN NULL ELSE finished_at END,lease_expires_at=NULL WHERE id=$1 AND (run_id=$4 OR (run_id LIKE 'pending:%' AND status='timed_out')) RETURNING status, OLD.status AS prev_status",
            [id, nonempty(response.runId) ? response.runId : null, normalizedRunStatus(response.runStatus), claimedAttempt],
          );
          if (syncUpd.rows[0]?.status === 'waiting_approval' && syncUpd.rows[0]?.prev_status !== 'waiting_approval') {
            await stampRunApprovalEnteredInTx(client, lookup.org_id, id);
          }
          await sealAcceptedGuard(client);
          const enq = await safeEnqueueAgentCallbacksInTx(client, lookup.org_id, [id], callbackNowSec());
          if (enq > 0) queueDrainOnCommit(client, lookup.org_id);
        });
        notifyRunUpdate(lookup.org_id, id);
      } catch {
        await withOrgTx(deps.pool, lookup.org_id, async client => {
          await markRunConfirmedStartedUnrecorded(client, id, claimedAttempt);
          await sealAcceptedGuard(client);
        }).catch(() => {});
        return c.json({ ok: false, error: 'run_persistence_failed' }, 503);
      }
      return buildSyncHttpResponse(response);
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
    if (!ledger || !isTenantOrgId(ledger.orgId) || !verifyWebhookSignature(rawBody, c.req.header('x-archway-signature'), ledger.webhookSecret, { nowSec: deps.nowSec?.() })) return unauthorized();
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
    if (!ingress || !isTenantOrgId(ingress.orgId) || !verifyWebhookSignature(raw, c.req.header('x-archway-signature'), ingress.webhookSecret, { nowSec: deps.nowSec?.() })) return unauthorized();
    const limited = rateLimit('connections', ingress.orgId); if (limited) return limited;
    let event: unknown; try { event = JSON.parse(raw.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    if (!object(event) || !nonempty(event.event_id) || !nonempty(event.person_key) || (event.reason !== undefined && typeof event.reason !== 'string')) return invalid('Invalid consent withdrawal');
    try { return c.json({ ok: true, signalled: await signalWithdrawal(ingress.orgId, event.person_key, event.event_id, event.reason as string | undefined) }); }
    catch { return c.json({ ok: false, error: 'consent_signal_failed' }, 503); }
  });
  const dispatchConnectionsEventForOrg = async (
    orgId: string,
    event: ObjectValue,
    auditActor?: AuthIdentity,
  ) => {
    const eventId = String(event.event_id);
    const eventName = String(event.event_name);
    const subscriptions = await withOrgTx(deps.pool, orgId, async (client) => {
      if (auditActor) {
        await recordAuditEvent(client, {
          orgId,
          actorId: auditActor.actorId,
          actorRole: auditActor.orgRole ?? 'admin',
          action: 'event.emitted_by_agent',
          resourceType: 'event',
          resourceId: eventId,
          summary: `Emitted custom event ${eventName} via MCP`,
          metadata: { event_name: eventName, event_id: eventId },
        });
      }
      return client.query<{ flow_id: string }>(
        `SELECT DISTINCT flow_id FROM (
           SELECT flow_id FROM fl_trigger_subscriptions WHERE enabled=TRUE AND trigger_kind='connections_event' AND event_name=$1
           UNION
           SELECT flow_id FROM fl_runs WHERE trigger_event_id=$2 AND trigger_payload_json->>'event_name'=$1 AND (status IN ('start_failed','pending') OR (status='timed_out' AND run_id LIKE 'pending:%'))
         ) candidates ORDER BY flow_id`,
        [eventName, eventId],
      );
    });
    const started: Array<{ flow_slug: string; workflow_id: string; run_id: string }> = [];
    const duplicates: Array<{ flow_slug: string; workflow_id: string }> = [];
    const failures: Array<{ flow_slug: string; workflow_id: string; error: string }> = [];
    const conflicts: Array<{ flow_slug: string; workflow_id: string; error: string }> = [];
    const skipped: Array<{ flow_slug: string; reason: 'reentry_blocked'; entity_key: string }> = [];
    let quotaFailure: QuotaExceededError | null = null;
    for (const candidate of subscriptions.rows) {
      let claim;
      try {
        claim = await withCallbackCommitTx(orgId, async (client) => {
          const flowRes = await client.query<Pick<FlowRow, 'id' | 'slug' | 'active_version_id' | 'status'>>(
            'SELECT id,slug,active_version_id,status FROM fl_flows WHERE id=$1 FOR SHARE',
            [candidate.flow_id],
          );
          const lockedFlow = flowRes.rows[0];
          if (!lockedFlow || lockedFlow.status !== 'active') return { kind: 'skipped' as const };
          const activeVersionRow = lockedFlow.active_version_id
            ? (await client.query<{ definition_json: ObjectValue; published_at?: unknown }>('SELECT definition_json,published_at FROM fl_flow_versions WHERE flow_id=$1 AND id=$2', [lockedFlow.id, lockedFlow.active_version_id])).rows[0] ?? null
            : null;
          const flow = { ...lockedFlow, definition_json: activeVersionRow?.definition_json ?? null, version_created_at: activeVersionRow?.published_at };
          const workflowId = `${orgId}:${flow.slug}:${eventId}`;
          const existingRun = await client.query<{
            id: string;
            flow_version_id: string;
            status: string;
            stored_event_name: string | null;
            stored_trigger_event_id: string | null;
            stored_trigger_type: string | null;
            stored_definition: ObjectValue | null;
          }>(
            `SELECT r.id, r.flow_version_id, r.status,
                    r.trigger_payload_json->>'event_name' AS stored_event_name,
                    r.trigger_event_id AS stored_trigger_event_id,
                    v.definition_json->'trigger'->>'type' AS stored_trigger_type,
                    v.definition_json AS stored_definition
             FROM fl_runs r
             LEFT JOIN fl_flow_versions v ON v.org_id=r.org_id AND v.id=r.flow_version_id
             WHERE r.workflow_id=$1`,
            [workflowId],
          );
          if (existingRun.rows[0]) {
            if (
              existingRun.rows[0].stored_trigger_type !== 'connections_event' ||
              existingRun.rows[0].stored_event_name !== eventName ||
              existingRun.rows[0].stored_trigger_event_id !== eventId
            ) {
              return { kind: 'conflict' as const, slug: flow.slug, workflowId };
            }
            if (existingRun.rows[0].status === 'start_failed' && existingRun.rows[0].stored_definition) {
              const reentry = await claimReentry(client, {
                orgId, flowId: flow.id, definition: existingRun.rows[0].stored_definition, event, personKey: personKey(event), workflowId,
                nowSec: deps.nowSec?.() ?? Math.floor(Date.now() / 1000),
              });
              if (!reentry.allowed) return { kind: 'reentry_blocked' as const, slug: flow.slug, entityKey: reentry.entityKey };
            }
          } else {
            if (!flow.active_version_id || !flow.definition_json) return { kind: 'skipped' as const };
            const current = await client.query<{ filter_ast: unknown }>("SELECT filter_ast FROM fl_trigger_subscriptions WHERE flow_id=$1 AND flow_version_id=$2 AND trigger_kind='connections_event' AND event_name=$3 AND enabled=TRUE ORDER BY created_at,id LIMIT 1 FOR SHARE", [flow.id, flow.active_version_id, eventName]);
            if (!current.rows[0]) return { kind: 'skipped' as const };
            try { if (current.rows[0].filter_ast !== null && !evaluateFilter(current.rows[0].filter_ast, event)) return { kind: 'skipped' as const }; } catch { return { kind: 'skipped' as const }; }
            const reentry = await claimReentry(client, {
              orgId, flowId: flow.id, definition: flow.definition_json, event, personKey: personKey(event), workflowId,
              nowSec: deps.nowSec?.() ?? Math.floor(Date.now() / 1000),
            });
            if (!reentry.allowed) return { kind: 'reentry_blocked' as const, slug: flow.slug, entityKey: reentry.entityKey };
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
               WHERE fl_runs.trigger_event_id = $7
                 AND fl_runs.trigger_payload_json->>'event_name' = $12
                 AND EXISTS (
                   SELECT 1 FROM fl_flow_versions v
                   WHERE v.org_id = fl_runs.org_id
                     AND v.id = fl_runs.flow_version_id
                     AND v.definition_json->'trigger'->>'type' = 'connections_event'
                 )
                 AND (
                   fl_runs.status = 'start_failed'
                   OR (fl_runs.status = 'pending' AND fl_runs.error_summary = 'uncertain_start')
                   OR (fl_runs.status = 'pending' AND fl_runs.error_summary IS DISTINCT FROM 'confirmed_started_unrecorded' AND COALESCE(fl_runs.lease_expires_at, fl_runs.started_at + interval '60 seconds') <= to_timestamp($11::double precision))
                   OR (fl_runs.status = 'timed_out' AND fl_runs.run_id LIKE 'pending:%' AND fl_runs.error_summary IS DISTINCT FROM 'confirmed_started_unrecorded')
                 )
             RETURNING id,flow_version_id,trigger_payload_json,person_key,cancel_on_withdrawal,OLD.status AS prev_status`,
            [id, orgId, flow.id, insertVersionId, workflowId, attemptRunId, eventId, JSON.stringify(event), personKey(event) ?? null, Boolean(flow.definition_json && cancelOnWithdrawal(flow.definition_json)), now, eventName],
          );
          if (!inserted.rows[0]) {
            const currentRun = await client.query<{
              status: string;
              error_summary?: string | null;
              stored_event_name: string | null;
              stored_trigger_event_id: string | null;
              stored_trigger_type: string | null;
            }>(
              `SELECT r.status, r.error_summary,
                      r.trigger_payload_json->>'event_name' AS stored_event_name,
                      r.trigger_event_id AS stored_trigger_event_id,
                      v.definition_json->'trigger'->>'type' AS stored_trigger_type
               FROM fl_runs r
               LEFT JOIN fl_flow_versions v ON v.org_id=r.org_id AND v.id=r.flow_version_id
               WHERE r.workflow_id=$1`,
              [workflowId],
            );
            if (
              currentRun.rows[0]?.stored_trigger_type !== 'connections_event' ||
              currentRun.rows[0]?.stored_event_name !== eventName ||
              currentRun.rows[0]?.stored_trigger_event_id !== eventId
            ) {
              return { kind: 'conflict' as const, slug: flow.slug, workflowId };
            }
            if (currentRun.rows[0]?.status === 'pending' && currentRun.rows[0]?.error_summary !== 'confirmed_started_unrecorded') return { kind: 'in_progress' as const, slug: flow.slug, workflowId };
            return { kind: 'duplicate' as const, slug: flow.slug, workflowId };
          }
          const row = inserted.rows[0];
          if (row.prev_status === 'timed_out') {
            await consumeQuota(client, orgId, now, row.id, false);
          } else if (row.prev_status !== 'pending') {
            await consumeQuota(client, orgId, now, row.id, true);
          }
          const effectiveVersionId = row.flow_version_id;
          let effectiveDefinition = effectiveVersionId === flow.active_version_id ? flow.definition_json : null;
          let effectiveVersionCreatedAt = effectiveVersionId === flow.active_version_id ? flow.version_created_at : undefined;
          if (!effectiveDefinition) {
            const pinned = await client.query<{ definition_json: ObjectValue; published_at?: unknown }>('SELECT definition_json,published_at FROM fl_flow_versions WHERE flow_id=$1 AND id=$2', [flow.id, effectiveVersionId]);
            effectiveDefinition = pinned.rows[0]?.definition_json ?? null;
            effectiveVersionCreatedAt = pinned.rows[0]?.published_at;
          }
          if (!effectiveDefinition) return { kind: 'skipped' as const };
          const storedEvent = object(row.trigger_payload_json) ? row.trigger_payload_json : event;
          const subflows = await resolveSubflowSnapshots(client, effectiveDefinition);
          const strictMarker = await hasStrictHttpV1Marker(client, effectiveVersionId);
          return {
            kind: 'claimed' as const, id: row.id, attemptRunId, workflowId,
            flowId: flow.id, slug: flow.slug, versionId: effectiveVersionId, definition: effectiveDefinition, subflows,
            versionCreatedAt: effectiveVersionCreatedAt, strictMarker,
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
      if (claim.kind === 'reentry_blocked') { skipped.push({ flow_slug: claim.slug, reason: 'reentry_blocked', entity_key: claim.entityKey }); continue; }
      if (claim.kind === 'conflict') { conflicts.push({ flow_slug: claim.slug, workflow_id: claim.workflowId, error: 'conflicting_event_identity' }); continue; }
      if (claim.kind === 'in_progress') { failures.push({ flow_slug: claim.slug, workflow_id: claim.workflowId, error: 'delivery_in_progress' }); continue; }
      if (claim.kind === 'duplicate') { duplicates.push({ flow_slug: claim.slug, workflow_id: claim.workflowId }); continue; }
      let run: StartWorkflowResult;
      try {
        run = await deps.workflowStarter.startWorkflow({
          workflowId: claim.workflowId, orgId, runRecordId: claim.id,
          flowId: claim.flowId, flowSlug: claim.slug, flowVersionId: claim.versionId,
          definition: claim.definition, ...(Object.keys(claim.subflows).length > 0 ? { subflows: claim.subflows } : {}), triggerEventId: eventId, event: claim.event, ...(claim.person ? { personKey: claim.person } : {}), cancelOnWithdrawal: claim.cancel,
          strictHttpV1: resolveStrictHttpV1(claim.definition, claim.subflows, claim.versionCreatedAt, claim.strictMarker),
        });
        if (run.workflowId !== claim.workflowId || !nonempty(run.runId)) throw new Error('Invalid workflow starter result');
      } catch (error) {
        if (isWorkflowAlreadyExistsError(error)) {
          const existingRunId = error !== null && typeof error === 'object' && 'runId' in error && nonempty(error.runId) ? error.runId : null;
          if (existingRunId) {
            await withOrgTx(deps.pool, orgId, client => markRunStartedInTx(client, claim.id, existingRunId, claim.attemptRunId)).catch(() => {});
          } else {
            await withOrgTx(deps.pool, orgId, client => markRunConfirmedStartedUnrecorded(client, claim.id, claim.attemptRunId)).catch(() => {});
          }
          duplicates.push({ flow_slug: claim.slug, workflow_id: claim.workflowId });
          continue;
        }
        const summary = (error instanceof Error ? error.message : String(error)).slice(0, 500);
        if (isConfirmedNotStarted(error)) {
          await withCallbackCommitTx(orgId, async client => {
            const transitioned = await markRunStartFailedAndRefund(client, orgId, claim.id, claim.attemptRunId, summary, deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
            if (!transitioned) await markRunUncertainStart(client, claim.id, claim.attemptRunId);
            else await releaseReentry(client, claim.flowId, claim.workflowId);
          });
        } else if (isConfirmedStarted(error)) {
          await withOrgTx(deps.pool, orgId, client => markRunConfirmedStartedUnrecorded(client, claim.id, claim.attemptRunId));
        } else {
          await withOrgTx(deps.pool, orgId, client => markRunUncertainStart(client, claim.id, claim.attemptRunId));
        }
        failures.push({ flow_slug: claim.slug, workflow_id: claim.workflowId, error: summary });
        continue;
      }
      try {
        await withOrgTx(deps.pool, orgId, client => markRunStartedInTx(client, claim.id, run.runId, claim.attemptRunId));
      } catch (error) {
        await withOrgTx(deps.pool, orgId, client => markRunConfirmedStartedUnrecorded(client, claim.id, claim.attemptRunId)).catch(() => {});
        const summary = (error instanceof Error ? error.message : String(error)).slice(0, 500);
        failures.push({ flow_slug: claim.slug, workflow_id: claim.workflowId, error: summary });
        continue;
      }
      if (run.alreadyExists) duplicates.push({ flow_slug: claim.slug, workflow_id: claim.workflowId });
      else started.push({ flow_slug: claim.slug, workflow_id: claim.workflowId, run_id: run.runId });
    }
    return { started, duplicates, failures, conflicts, skipped, quotaFailure };
  };
  app.post('/v1/ingress/connections/:orgSlug', async (c) => {
    const rawBody = Buffer.from(await c.req.arrayBuffer());
    const ingress = await deps.ingressResolver(c.req.param('orgSlug'));
    if (!ingress || !isTenantOrgId(ingress.orgId) || !verifyWebhookSignature(rawBody, c.req.header('x-archway-signature'), ingress.webhookSecret, { nowSec: deps.nowSec?.() })) return unauthorized();
    const limited = rateLimit('connections', ingress.orgId); if (limited) return limited;
    let event: unknown;
    try { event = parseJsonPreservingUnsafeIds(rawBody.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    if (!object(event) || (typeof event.event_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/.test(event.event_id)) || !nonempty(event.event_name) || scanRawSecrets(event).length) return invalid('Invalid event');
    const eventId = event.event_id;
    const eventName = event.event_name;
    let signalled: string[] | undefined;
    if (eventName === 'consent_updated' && object(event.consent) && (event.consent.scope === 'denied' || event.consent.gpc === true)) {
      const person = personKey(event); if (!person) return invalid('Missing person key');
      try { signalled = await signalWithdrawal(ingress.orgId, person, eventId); } catch { return c.json({ ok: false, error: 'consent_signal_failed' }, 503); }
    }
    const { started, duplicates, failures, conflicts, skipped, quotaFailure } = await dispatchConnectionsEventForOrg(ingress.orgId, event);
    if (failures.length > 0) {
      return c.json({ ok: false, status: 'retryable_error', event_id: eventId, started, duplicates, failures, ...(conflicts.length > 0 ? { conflicts } : {}), ...(quotaFailure ? { quota_exceeded: true, quota_metric: quotaFailure.metric } : {}) }, 503);
    }
    if (quotaFailure) {
      return quotaExceededResponse(quotaFailure, { extra: { event_id: eventId, started, duplicates, ...(conflicts.length > 0 ? { conflicts } : {}) } });
    }
    if (conflicts.length > 0) {
      return c.json({ ok: false, error: 'conflicting_event_identity', event_id: eventId, started, duplicates, conflicts }, 409);
    }
    return c.json({ ...(signalled ? { ok: true, signalled } : {}), status: started.length ? 'accepted' : duplicates.length ? 'duplicate' : 'ignored', event_id: eventId, started, duplicates, ...(skipped.length > 0 ? { skipped } : {}) }, 202);
  });

  const parseOptionalBoolQuery = (raw: string | undefined): { ok: true; value: boolean } | { ok: false } => {
    if (raw === undefined) return { ok: true, value: false };
    if (raw === 'true' || raw === '1') return { ok: true, value: true };
    if (raw === 'false' || raw === '0') return { ok: true, value: false };
    return { ok: false };
  };

  app.get('/v1/runs', async (c) => {
    const flowParam = c.req.query('flow');
    const flowSlugParam = c.req.query('flowSlug');
    if (flowParam !== undefined && flowSlugParam !== undefined && flowParam !== flowSlugParam) {
      return invalid('Conflicting flow and flowSlug query parameters');
    }
    const flow = flowParam ?? flowSlugParam;
    // One status, or several with commas between them.
    const statuses = c.req.query('status')?.split(',');
    if (statuses?.some(status => !ALLOWED_RUN_STATUSES.has(status))) return invalid('Invalid status');
    const attentionOnlyParsed = parseOptionalBoolQuery(c.req.query('attention_only'));
    if (!attentionOnlyParsed.ok) return invalid('Invalid attention_only');
    const includeResolvedParsed = parseOptionalBoolQuery(c.req.query('include_resolved'));
    if (!includeResolvedParsed.ok) return invalid('Invalid include_resolved');
    const limitText = c.req.query('limit');
    const maxLimit = attentionOnlyParsed.value ? 200 : 500;
    const limit = limitText === undefined ? 50 : Number(limitText);
    if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) return invalid('Invalid limit');
    const orgId = c.get('identity').orgId;
    if (attentionOnlyParsed.value) {
      const priorityParam = c.req.query('priority') ?? 'financial';
      if (priorityParam !== 'financial' && priorityParam !== 'recent') return invalid('Invalid priority');
      const cursorParam = c.req.query('cursor');
      const parsedCursor = cursorParam !== undefined ? decodeReconciliationCursor(cursorParam, priorityParam) : null;
      if (cursorParam !== undefined && !parsedCursor) return invalid('Invalid cursor');
      const page = await listReconciliationRuns(orgId, {
        flowSlug: flow ?? null,
        statuses: statuses ?? null,
        limit,
        includeResolved: includeResolvedParsed.value,
        priority: priorityParam,
        cursor: parsedCursor,
      });
      const lines = page.runs.map(({ trigger_payload_json: _event, person_key: _person, ...line }) => line);
      return c.json({
        runs: lines,
        include_resolved: includeResolvedParsed.value,
        priority: page.priority,
        has_more: page.hasMore,
        scan_truncated: page.scanTruncated,
        next_cursor: page.nextCursor,
      });
    }
    const runs = await listRunsWithValidation(orgId, { flowSlug: flow ?? null, statuses: statuses ?? null, limit });
    // A line holds what a list shows. Reading one run gives the event and the person too.
    const lines = (await describeRuns(orgId, runs)).map(({ trigger_payload_json: _event, person_key: _person, ...line }) => line);
    return c.json({ runs: lines });
  });
  app.get('/v1/runs/reconciliation', async (c) => {
    const flowParam = c.req.query('flow');
    const flowSlugParam = c.req.query('flowSlug');
    if (flowParam !== undefined && flowSlugParam !== undefined && flowParam !== flowSlugParam) {
      return invalid('Conflicting flow and flowSlug query parameters');
    }
    const flow = flowParam ?? flowSlugParam;
    const statuses = c.req.query('status')?.split(',');
    if (statuses?.some(status => !ALLOWED_RUN_STATUSES.has(status))) return invalid('Invalid status');
    const includeResolvedParsed = parseOptionalBoolQuery(c.req.query('include_resolved'));
    if (!includeResolvedParsed.ok) return invalid('Invalid include_resolved');
    const priorityParam = c.req.query('priority') ?? 'financial';
    if (priorityParam !== 'financial' && priorityParam !== 'recent') return invalid('Invalid priority');
    const cursorParam = c.req.query('cursor');
    const parsedCursor = cursorParam !== undefined ? decodeReconciliationCursor(cursorParam, priorityParam) : null;
    if (cursorParam !== undefined && !parsedCursor) return invalid('Invalid cursor');
    const limitText = c.req.query('limit');
    const limit = limitText === undefined ? 50 : Number(limitText);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return invalid('Invalid limit');
    const orgId = c.get('identity').orgId;
    const page = await listReconciliationRuns(orgId, {
      flowSlug: flow ?? null,
      statuses: statuses ?? null,
      limit,
      includeResolved: includeResolvedParsed.value,
      priority: priorityParam,
      cursor: parsedCursor,
    });
    const lines = page.runs.map(({ trigger_payload_json: _event, person_key: _person, ...line }) => line);
    return c.json({
      runs: lines,
      include_resolved: includeResolvedParsed.value,
      priority: page.priority,
      has_more: page.hasMore,
      scan_truncated: page.scanTruncated,
      next_cursor: page.nextCursor,
    });
  });
  app.post('/v1/runs/:runId/reconciliation/resolve', async (c) => {
    const identity = c.get('identity');
    if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const rawBody = (await c.req.text()).trim();
    if (rawBody.length === 0) return invalid('category and step_id are required');
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return invalid('Invalid JSON');
    }
    if (!object(parsed)) return invalid('Invalid reconciliation resolve request');
    const body = parsed;
    const rawNote = body.note;
    if (rawNote !== undefined && rawNote !== null && typeof rawNote !== 'string') {
      return invalid('Invalid note');
    }
    const note = typeof rawNote === 'string' && rawNote.trim().length > 0 ? rawNote.trim() : null;
    if (note !== null && (note.length > 1000 || scanRawSecrets(note).length > 0)) {
      return invalid('Invalid note');
    }
    const rawIssueKey = body.issueKey ?? body.issue_key;
    if (rawIssueKey !== undefined && rawIssueKey !== null && typeof rawIssueKey !== 'string') {
      return invalid('Invalid issue_key');
    }
    const issueKey =
      typeof rawIssueKey === 'string' && rawIssueKey.trim().length > 0 ? rawIssueKey.trim() : null;
    if (
      issueKey !== null &&
      (issueKey.length > 256 || !/^[a-z0-9_]+:[A-Za-z0-9_.:-]+:[0-9a-f]{8,64}$/.test(issueKey))
    ) {
      return invalid('Invalid issue_key');
    }

    const rawCategory = body.category;
    let category: ReconciliationIssueCategory | null = null;
    if (rawCategory !== undefined && rawCategory !== null) {
      if (
        typeof rawCategory !== 'string' ||
        !ALLOWED_RECONCILIATION_CATEGORIES.has(rawCategory.trim() as ReconciliationIssueCategory)
      ) {
        return invalid('Invalid or missing category');
      }
      category = rawCategory.trim() as ReconciliationIssueCategory;
    } else if (issueKey === null) {
      return invalid('Invalid or missing category');
    }

    const rawStepId = body.stepId ?? body.step_id;
    let stepId: string | null = null;
    if (rawStepId !== undefined && rawStepId !== null) {
      if (typeof rawStepId !== 'string') {
        return invalid('Invalid or missing stepId');
      }
      const trimmedStepId = rawStepId.trim();
      if (!trimmedStepId || trimmedStepId.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(trimmedStepId)) {
        return invalid('Invalid or missing stepId');
      }
      stepId = trimmedStepId;
    } else if (issueKey === null) {
      return invalid('Invalid or missing stepId');
    }

    const rawEvidenceDigest = body.evidenceDigest ?? body.evidence_digest;
    if (rawEvidenceDigest !== undefined && rawEvidenceDigest !== null && typeof rawEvidenceDigest !== 'string') {
      return invalid('Invalid evidence_digest');
    }
    const evidenceDigest =
      typeof rawEvidenceDigest === 'string' && rawEvidenceDigest.trim().length > 0
        ? rawEvidenceDigest.trim().toLowerCase()
        : null;
    if (evidenceDigest !== null && !/^[0-9a-f]{8,64}$/.test(evidenceDigest)) {
      return invalid('Invalid evidence_digest');
    }
    const nowSec = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    const resolvedAt = deps.nowSec
      ? new Date(deps.nowSec() * 1000).toISOString()
      : new Date().toISOString();

    type ResolveOutcome =
      | { readonly kind: 'not_found' }
      | { readonly kind: 'issue_not_found' }
      | { readonly kind: 'ambiguous'; readonly count: number }
      | {
          readonly kind: 'resolved';
          readonly runRecordId: string;
          readonly alreadyResolved: boolean;
          readonly item: RunReconciliationIssueItem;
          readonly entry: StoredReconciliationIssueResolution;
        };

    const outcome: ResolveOutcome = await withOrgTx(deps.pool, identity.orgId, async client => {
      const found = await lookupRunWithValidation(client, c.req.param('runId'));
      const rawRunRow = found.rows[0];
      if (!rawRunRow) return { kind: 'not_found' };
      const runRecordId = String(rawRunRow.id);
      // Lock the run row so concurrent per-issue resolutions on the same run never overwrite each other.
      await client.query('SELECT id FROM fl_runs WHERE id=$1 FOR UPDATE', [runRecordId]);

      const maskedRun = applySyncValidationMask(rawRunRow, nowSec);
      const factRes = await queryRunReconciliationFactsInTx(client, [runRecordId]);
      const fact = factRes.rows[0] ?? {};
      const waits = awaitsApproval(maskedRun.status, fact.waiting_step);
      const { summary } = summarizeRunReconciliation(fact, {
        status: typeof maskedRun.status === 'string' ? maskedRun.status : null,
        errorSummary: typeof maskedRun.error_summary === 'string' ? maskedRun.error_summary : null,
        awaitingApproval: waits,
        pendingActionId: waits && typeof fact.pending_action_id === 'string' ? fact.pending_action_id : null,
        startedAt: selectRunTimestampIso(fact.run_started_at ?? fact.started_at_iso, maskedRun.started_at),
        finishedAt: selectRunTimestampIso(fact.run_finished_at ?? fact.finished_at_iso, maskedRun.finished_at),
      });

      // Match across the ENTIRE set of current issues (both resolved and unresolved) so a bare retry
      // never silently resolves a sibling issue sharing the same (category, step_id) alias.
      const matchingAll = summary.items.filter(item => {
        if (issueKey !== null && item.issue_key !== issueKey) return false;
        if (category !== null && item.category !== category) return false;
        if (stepId !== null && !issueMatchesRequestedStepId(item, stepId)) return false;
        if (evidenceDigest !== null && item.evidence_digest !== evidenceDigest) return false;
        return true;
      });

      if (matchingAll.length === 0) return { kind: 'issue_not_found' };
      if (matchingAll.length > 1) {
        return { kind: 'ambiguous', count: matchingAll.length };
      }

      const targetItem = matchingAll[0]!;

      const existingParsed = parseReconciliationResolutions(fact.reconciliation_resolution_json);
      const existingEntry = existingParsed.byIssueKey.get(targetItem.issue_key);
      if (existingEntry) {
        return {
          kind: 'resolved',
          runRecordId,
          alreadyResolved: true,
          item: targetItem,
          entry: existingEntry,
        };
      }
      if (targetItem.resolved && targetItem.resolution) {
        return {
          kind: 'resolved',
          runRecordId,
          alreadyResolved: true,
          item: targetItem,
          entry: {
            issue_key: targetItem.issue_key,
            category: targetItem.category,
            step_id: targetItem.step_id,
            evidence_digest: targetItem.evidence_digest,
            resolved_at: targetItem.resolution.resolved_at,
            resolved_by: targetItem.resolution.resolved_by,
            note: targetItem.resolution.note,
          },
        };
      }

      const entry: StoredReconciliationIssueResolution = {
        issue_key: targetItem.issue_key,
        category: targetItem.category,
        step_id: targetItem.step_id,
        evidence_digest: targetItem.evidence_digest,
        resolved_at: resolvedAt,
        resolved_by: identity.actorId,
        note,
      };
      const nextItems: Record<string, StoredReconciliationIssueResolution> = {};
      for (const [k, v] of existingParsed.byIssueKey) {
        nextItems[k] = v;
      }
      if (existingParsed.legacyScoped !== null) {
        for (const resolvedItem of summary.resolved_items) {
          if (nextItems[resolvedItem.issue_key] || !resolvedItem.resolution) continue;
          nextItems[resolvedItem.issue_key] = {
            issue_key: resolvedItem.issue_key,
            category: resolvedItem.category,
            step_id: resolvedItem.step_id,
            evidence_digest: resolvedItem.evidence_digest,
            resolved_at: resolvedItem.resolution.resolved_at,
            resolved_by: resolvedItem.resolution.resolved_by,
            note: resolvedItem.resolution.note,
          };
        }
      }
      nextItems[entry.issue_key] = entry;
      const nextPayload: StoredReconciliationResolutionMapV2 = {
        version: 2,
        items: nextItems,
      };

      await client.query(
        `INSERT INTO fl_state_kv (org_id, namespace, key, value_json, expires_at)
         VALUES ($1, $2, $3, $4::jsonb, NULL)
         ON CONFLICT (org_id, namespace, key) DO UPDATE
           SET value_json = EXCLUDED.value_json,
               expires_at = NULL,
               updated_at = now()`,
        [identity.orgId, RECONCILIATION_RESOLUTIONS_NAMESPACE, runRecordId, JSON.stringify(nextPayload)],
      );
      await recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'admin',
        action: 'run.reconciliation_resolved',
        resourceType: 'run',
        resourceId: runRecordId,
        summary: note
          ? `Marked reconciliation issue ${entry.issue_key} resolved: ${note.slice(0, 120)}`
          : `Marked reconciliation issue ${entry.issue_key} resolved`,
        metadata: {
          issue_key: entry.issue_key,
          category: entry.category,
          step_id: entry.step_id,
          node_id: targetItem.node_id,
          step_record_id: targetItem.step_record_id,
          ledger_action_id: targetItem.ledger_action_id,
          evidence_digest: entry.evidence_digest,
          resolved_at: entry.resolved_at,
          resolved_by: entry.resolved_by,
          note: entry.note,
        },
      });
      return {
        kind: 'resolved',
        runRecordId,
        alreadyResolved: false,
        item: targetItem,
        entry,
      };
    });

    if (outcome.kind === 'not_found') return c.json({ ok: false, error: 'not_found' }, 404);
    if (outcome.kind === 'issue_not_found') {
      return c.json(
        {
          ok: false,
          error: 'reconciliation_issue_not_found',
          message: 'No matching active reconciliation issue exists on this run.',
        },
        404,
      );
    }
    if (outcome.kind === 'ambiguous') {
      return c.json(
        {
          ok: false,
          code: 'AMBIGUOUS_RECONCILIATION_ISSUE',
          error: 'AMBIGUOUS_RECONCILIATION_ISSUE',
          message: `Matched ${outcome.count} reconciliation issues for category and step_id; provide evidence_digest or issue_key.`,
        },
        409,
      );
    }
    return c.json({
      ok: true,
      run_id: outcome.runRecordId,
      resolved: true,
      already_resolved: outcome.alreadyResolved,
      issue_key: outcome.entry.issue_key,
      evidence_digest: outcome.entry.evidence_digest,
      resolved_at: outcome.entry.resolved_at,
      resolved_by: outcome.entry.resolved_by,
      note: outcome.entry.note,
      step_id: outcome.entry.step_id,
      node_id: outcome.item.node_id,
      step_record_id: outcome.item.step_record_id,
      ledger_action_id: outcome.item.ledger_action_id,
      category: outcome.entry.category,
      reconciliation_resolution: outcome.entry,
    });
  });
  app.get('/v1/runs/:runId', async (c) => {
    const result = await withOrgTx(deps.pool, c.get('identity').orgId, (client) => lookupRunWithValidation(client, c.req.param('runId')));
    const raw = result.rows[0];
    if (!raw) return c.json({ ok: false, error: 'not_found' }, 404);
    const masked = applySyncValidationMask(raw, deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
    const { sync_validation_marker: _omitted, ...clean } = masked;
    const [run] = await describeRuns(c.get('identity').orgId, [clean]);
    return c.json(run);
  });
  app.get('/v1/runs/:runId/steps', async (c) => {
    const identity = c.get('identity');
    if (!canRead(identity)) {
      return c.json({ ok: false, error: 'forbidden' }, 403);
    }
    const steps = await loadBudgetedRunSteps(identity.orgId, c.req.param('runId'));
    if (!steps) return c.json({ ok: false, error: 'not_found' }, 404);
    return c.json({ steps });
  });
  app.get('/v1/runs/:runId/stream', async (c) => {
    const identity = c.get('identity');
    if (!canRead(identity)) {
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

    const normalizeSseStep = (
      row: ObjectValue,
      provCtx: RunStepProvenanceContext,
      forceTruncate = false,
      outputClearedTransition = false,
    ): ObjectValue => {
      const clean = normalizeStepRowWithProvenanceContext(
        row,
        provCtx,
        outputClearedTransition ? { outputCleared: true } : undefined,
      );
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
      if (outputClearedTransition) {
        const { output_json: _dropped, ...rest } = withoutHas;
        if (rest.provenance !== 'live' && rest.simulated === false) delete rest.simulated;
        return { ...rest, output_cleared: true };
      }
      return withoutHas;
    };

    let pinnedGraphFacts: DefinitionGraphFacts | null = null;
    let pinnedFlowVersionId: unknown = null;

    const loadInitialSnapshot = async () =>
      withOrgTx(deps.pool, identity.orgId, async client => {
        const runRes = await lookupRunSummary(client, runIdParam);
        const rawRun = runRes.rows[0];
        if (!rawRun) return null;
        const run = applySyncValidationMask(rawRun, deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
        const stepsRes = await client.query<ObjectValue>(
          buildBudgetedRunStepsSql('run_record_id=$1'),
          [run.id, SSE_MAX_STEP_OUTPUT_BYTES, SSE_MAX_SNAPSHOT_OUTPUT_BYTES],
        );
        const stepRowIds = stepsRes.rows
          .map(row => (typeof row.id === 'string' ? row.id : ''))
          .filter(Boolean);
        const provCtx = await loadRunStepProvenanceContextInTx(
          client,
          identity.orgId,
          String(run.id),
          run.flow_version_id,
          stepRowIds,
        );
        pinnedGraphFacts = provCtx.graphFacts;
        pinnedFlowVersionId = run.flow_version_id;
        const hasSimulatedSteps = runHasSimulatedEvidenceFromRows(stepsRes.rows, provCtx);
        return { run: sanitizeSseRun({ ...run, has_simulated_steps: hasSimulatedSteps }), steps: stepsRes.rows, provCtx };
      });

    const loadStepMetadata = async (runRecordId: string) =>
      withOrgTx(deps.pool, identity.orgId, async client => {
        const runRes = await lookupRunSummary(client, runRecordId);
        const rawRun = runRes.rows[0];
        if (!rawRun) return null;
        const run = applySyncValidationMask(rawRun, deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
        const metaRes = await client.query<ObjectValue>(
          `SELECT ${RUN_STEP_PROVENANCE_COLUMNS_SQL}
           FROM fl_run_steps WHERE run_record_id=$1 ORDER BY started_at,node_id,attempt`,
          [runRecordId],
        );
        const stepRowIds = metaRes.rows
          .map(row => (typeof row.id === 'string' ? row.id : ''))
          .filter(Boolean);
        const provCtx = await loadRunStepProvenanceContextInTx(
          client,
          identity.orgId,
          runRecordId,
          run.flow_version_id,
          stepRowIds,
          pinnedGraphFacts,
        );
        const hasSimulatedSteps = runHasSimulatedEvidenceFromRows(metaRes.rows, provCtx);
        return { run: sanitizeSseRun({ ...run, has_simulated_steps: hasSimulatedSteps }), meta: metaRes.rows, provCtx, allStepRowIds: stepRowIds };
      });

    const loadChangedStepsByIds = async (
      stepIds: readonly string[],
      runRecordId: string,
      allStepRowIds: readonly string[],
    ) =>
      withOrgTx(deps.pool, identity.orgId, async client => {
        const res = await client.query<ObjectValue>(
          buildBudgetedRunStepsSql('id = ANY($1::text[])'),
          [stepIds, SSE_MAX_STEP_OUTPUT_BYTES, SSE_MAX_SNAPSHOT_OUTPUT_BYTES],
        );
        const provCtx = await loadRunStepProvenanceContextInTx(
          client,
          identity.orgId,
          runRecordId,
          pinnedFlowVersionId,
          allStepRowIds,
          pinnedGraphFacts,
        );
        return { rows: res.rows, provCtx };
      });

    const seqBeforeSnapshot = runUpdateSeq;
    let initial: { run: ObjectValue; steps: ObjectValue[]; provCtx: RunStepProvenanceContext } | null;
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
    const stepMetaDigest = (row: ObjectValue, provCtx: RunStepProvenanceContext) => {
      const normalized = normalizeStepRowWithProvenanceContext(row, provCtx);
      return JSON.stringify([
        row.status ?? null,
        row.duration_ms ?? null,
        row.finished_at ?? null,
        row.ledger_action_id ?? null,
        row.ledger_receipt_id ?? null,
        row.error_summary ?? null,
        row.output_sha256 ?? null,
        row.output_blob_ref ?? null,
        Boolean(row.has_output),
        normalized.provenance ?? null,
        normalized.simulated ?? null,
        normalized.child_provenance ?? null,
      ]);
    };
    const stepOutputKey = (row: ObjectValue) =>
      JSON.stringify([row.output_sha256 ?? null, Boolean(row.has_output)]);
    const runDigest = (row: ObjectValue) =>
      JSON.stringify([row.status ?? null, row.finished_at ?? null, row.error_summary ?? null, row.has_simulated_steps === true]);

    let closed = false;
    let pendingWake = false;
    let wakeCancel: (() => void) | null = null;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let wakeOnUpdate: (() => void) | null = null;
    const tryWake = () => {
      if (closed || signal.aborted) return;
      if (pendingWake && (streamController?.desiredSize ?? 1) > 0) {
        wakeOnUpdate?.();
      }
    };
    const unsubscribeRunUpdate = subscribeRunUpdate(identity.orgId, runRecordId, () => {
      if (closed || signal.aborted) return;
      pendingWake = true;
      tryWake();
    });
    if (runUpdateSeq !== seqBeforeSnapshot) {
      pendingWake = true;
    }
    let shuttingDown = Boolean(deps.shutdownSignal?.aborted);
    const onAbort = () => stop();
    const onShutdown = () => {
      shuttingDown = true;
      wakeCancel?.();
    };
    const stop = () => {
      closed = true;
      unsubscribeRunUpdate();
      signal.removeEventListener('abort', onAbort);
      deps.shutdownSignal?.removeEventListener('abort', onShutdown);
      wakeCancel?.();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    deps.shutdownSignal?.addEventListener('abort', onShutdown, { once: true });

    const waitCancelable = (ms: number) =>
      new Promise<void>(resolve => {
        if (closed || signal.aborted || shuttingDown) { resolve(); return; }
        if (pendingWake && (streamController?.desiredSize ?? 1) > 0) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          wakeCancel = null;
          wakeOnUpdate = null;
          resolve();
        }, ms);
        const finish = () => {
          clearTimeout(timer);
          wakeCancel = null;
          wakeOnUpdate = null;
          resolve();
        };
        wakeCancel = finish;
        wakeOnUpdate = finish;
      });

    const pump = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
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
        const seenHadOutput = new Map<string, boolean>();
        const safeRun = sanitizeSseRun(initial!.run);
        const runOverhead = encoder.encode(JSON.stringify(safeRun)).byteLength + 128;
        let outputBudget = SSE_MAX_SNAPSHOT_OUTPUT_BYTES;
        let frameBytesRemaining = Math.max(0, SSE_MAX_SNAPSHOT_OUTPUT_BYTES - runOverhead);
        const snapshotSteps: ObjectValue[] = [];
        const overflowSteps: ObjectValue[] = [];
        for (const row of initial!.steps) {
          const key = stepKey(row);
          seenMeta.set(key, stepMetaDigest(row, initial!.provCtx));
          seenOutput.set(key, stepOutputKey(row));
          seenHadOutput.set(key, row.has_output === true);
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
            prepared = normalizeSseStep(row, initial!.provCtx, true);
          } else {
            prepared = normalizeSseStep(row, initial!.provCtx, false);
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
          if (shuttingDown) {
            sendEvent('done', { reason: 'server_shutdown' });
            break;
          }
          const elapsed = Date.now() - startedAt;
          const remaining = sseMaxDurationMs - elapsed;
          if (remaining <= 0) {
            sendEvent('done', { reason: 'timeout' });
            break;
          }
          await waitCancelable(Math.min(remaining, ssePollIntervalMs));
          if (closed || signal.aborted) break;
          if (shuttingDown) {
            sendEvent('done', { reason: 'server_shutdown' });
            break;
          }
          if (Date.now() - startedAt >= sseMaxDurationMs) {
            sendEvent('done', { reason: 'timeout' });
            break;
          }
          if ((controller.desiredSize ?? 1) <= 0) {
            continue;
          }
          pendingWake = false;

          const latest = await loadStepMetadata(runRecordId);
          if (!latest) {
            sendEvent('done', { reason: 'not_found' });
            break;
          }

          const changedMetaEntries: Array<{ row: ObjectValue; key: string; digest: string; outKey: string }> = [];
          const changedFullEntries: Array<{ id: string; key: string; digest: string; outKey: string }> = [];
          for (const row of latest.meta) {
            const key = stepKey(row);
            const digest = stepMetaDigest(row, latest.provCtx);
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
            const outputClearedTransition =
              seenHadOutput.get(entry.key) === true && entry.row.has_output === false;
            sendEvent('step', normalizeSseStep(entry.row, latest.provCtx, false, outputClearedTransition));
            seenMeta.set(entry.key, entry.digest);
            seenOutput.set(entry.key, entry.outKey);
            seenHadOutput.set(entry.key, entry.row.has_output === true);
            emitted = true;
          }
          if (!backpressured && changedFullEntries.length > 0 && !closed && !signal.aborted) {
            const fullById = new Map(changedFullEntries.map(e => [e.id, e]));
            const fullResult = await loadChangedStepsByIds(
              changedFullEntries.map(e => e.id),
              runRecordId,
              latest.allStepRowIds,
            );
            let pollOutputBudget = SSE_MAX_SNAPSHOT_OUTPUT_BYTES;
            for (const fullRow of fullResult.rows) {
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
              sendEvent('step', normalizeSseStep(fullRow, fullResult.provCtx, forceTruncate));
              const meta = typeof fullRow.id === 'string' ? fullById.get(fullRow.id) : undefined;
              if (meta) {
                seenMeta.set(meta.key, meta.digest);
                seenOutput.set(meta.key, meta.outKey);
                seenHadOutput.set(meta.key, fullRow.has_output === true);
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
          } else {
            pendingWake = true;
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
        unsubscribeRunUpdate();
        signal.removeEventListener('abort', onAbort);
        deps.shutdownSignal?.removeEventListener('abort', onShutdown);
        releaseSlot();
        try { controller.close(); } catch {}
      }
    };

    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          streamController = controller;
          void pump(controller);
        },
        pull(controller) {
          streamController = controller;
          tryWake();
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
  const submitHumanEventForOrg = async (
    identity: AuthIdentity,
    runIdParam: string,
    input: { eventName: unknown; payload: unknown; correlationKey?: unknown; eventId?: unknown },
  ) => {
    if (!isValidHoldEventName(input.eventName)) return { kind: 'invalid' as const, message: 'Invalid eventName' };
    if (!object(input.payload)) return { kind: 'invalid' as const, message: 'payload must be an object' };
    if (input.correlationKey !== undefined && (typeof input.correlationKey !== 'string' || input.correlationKey.trim().length === 0 || input.correlationKey.length > 128)) {
      return { kind: 'invalid' as const, message: 'Invalid correlationKey' };
    }
    if (input.eventId !== undefined && (typeof input.eventId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.eventId))) {
      return { kind: 'invalid' as const, message: 'Invalid eventId' };
    }
    if (scanRawSecrets(input).length > 0 || containsMintedFlowsCredential(input)) return { kind: 'raw_secrets' as const };
    if (!deps.workflowStarter.signalEvent) return { kind: 'unavailable' as const };

    const eventId = typeof input.eventId === 'string' ? input.eventId : `human:${randomUUID()}`;
    const nowSec = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    const prepared = await withOrgTx(deps.pool, identity.orgId, async client => {
      const found = await lookupRunWithValidation(client, runIdParam);
      const runRow = found.rows[0] ?? null;
      if (!runRow) return { kind: 'not_found' as const };
      const maskedRun = applySyncValidationMask(runRow, nowSec);
      if (TERMINAL_RUN_STATUSES.has(String(runRow.status ?? '')) || TERMINAL_RUN_STATUSES.has(String(maskedRun.status ?? ''))) {
        return { kind: 'not_active' as const };
      }
      await recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'admin',
        action: 'run.human_input_dispatched',
        resourceType: 'run',
        resourceId: String(runRow.id),
        summary: `Dispatching human event ${input.eventName} to run ${runRow.id}`,
        metadata: { event_name: input.eventName, event_id: eventId, workflow_id: String(runRow.workflow_id) },
      });
      return { kind: 'ready' as const, runId: String(runRow.id), workflowId: String(runRow.workflow_id) };
    });
    if (prepared.kind !== 'ready') return prepared;

    try {
      await deps.workflowStarter.signalEvent({
        workflowId: prepared.workflowId,
        orgId: identity.orgId,
        eventName: input.eventName,
        eventId,
        ...(typeof input.correlationKey === 'string' ? { correlationKey: input.correlationKey.trim() } : {}),
        payload: input.payload,
      });
    } catch {
      try {
        await withOrgTx(deps.pool, identity.orgId, client =>
          recordAuditEvent(client, {
            orgId: identity.orgId,
            actorId: identity.actorId,
            actorRole: identity.orgRole ?? 'admin',
            action: 'run.human_input_failed',
            resourceType: 'run',
            resourceId: prepared.runId,
            summary: `Failed human event ${input.eventName} to run ${prepared.runId}`,
            metadata: { event_name: input.eventName, event_id: eventId, workflow_id: prepared.workflowId },
          }),
        );
      } catch (auditErr) {
        deps.onCallbackError?.(auditErr, 'human_input_audit');
      }
      return { kind: 'delivery_failed' as const, eventId, runId: prepared.runId, workflowId: prepared.workflowId };
    }
    try {
      await withOrgTx(deps.pool, identity.orgId, client =>
        recordAuditEvent(client, {
          orgId: identity.orgId,
          actorId: identity.actorId,
          actorRole: identity.orgRole ?? 'admin',
          action: 'run.human_input_submitted',
          resourceType: 'run',
          resourceId: prepared.runId,
          summary: `Submitted human event ${input.eventName} to run ${prepared.runId}`,
          metadata: { event_name: input.eventName, event_id: eventId, workflow_id: prepared.workflowId },
        }),
      );
    } catch (auditErr) {
      deps.onCallbackError?.(auditErr, 'human_input_audit');
    }
    return { kind: 'ok' as const, runId: prepared.runId, workflowId: prepared.workflowId, eventId };
  };
  app.post('/v1/runs/:runId/human-input', async (c) => {
    const identity = c.get('identity');
    if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const body = await jsonBody(c.req.raw);
    if (!object(body)) return invalid('Invalid human input request');
    const kind = body.kind;
    if (kind !== 'event' && kind !== 'approval') return invalid('kind must be event or approval');

    if (kind === 'event') {
      const submitted = await submitHumanEventForOrg(identity, c.req.param('runId'), {
        eventName: body.eventName,
        payload: body.payload,
        ...(body.correlationKey !== undefined ? { correlationKey: body.correlationKey } : {}),
        ...(body.eventId !== undefined ? { eventId: body.eventId } : {}),
      });
      if (submitted.kind === 'invalid') return invalid(submitted.message);
      if (submitted.kind === 'raw_secrets') return c.json({ ok: false, error: 'raw_secrets_forbidden' }, 422);
      if (submitted.kind === 'unavailable') return c.json({ ok: false, error: 'event_signal_unavailable' }, 503);
      if (submitted.kind === 'not_found') return c.json({ ok: false, error: 'not_found' }, 404);
      if (submitted.kind === 'not_active') return c.json({ ok: false, error: 'run_not_active' }, 409);
      if (submitted.kind === 'delivery_failed') {
        return c.json(
          { ok: false, error: 'signal_delivery_failed', event_id: submitted.eventId, run_id: submitted.runId, workflow_id: submitted.workflowId },
          503,
        );
      }
      return c.json({ ok: true, run_id: submitted.runId, workflow_id: submitted.workflowId, kind: 'event', event_id: submitted.eventId }, 200);
    }

    if (typeof body.actionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(body.actionId)) return invalid('Invalid actionId');
    if (typeof body.decision !== 'string' || !['approved', 'declined', 'cancelled', 'expired'].includes(body.decision)) return invalid('Invalid decision');
    const decision = body.decision as LedgerDecision;
    if (body.warrantToken != null && (typeof body.warrantToken !== 'string' || body.warrantToken.length < 1 || body.warrantToken.length > 8192 || /[\s\x00-\x1f\x7f]/.test(body.warrantToken))) {
      return invalid('Invalid warrantToken');
    }
    if (body.warrantToken != null && decision !== 'approved') return invalid('warrantToken is only allowed for approved decisions');
    if (body.reason != null && (typeof body.reason !== 'string' || body.reason.length > 1000 || scanRawSecrets(body.reason).length > 0)) {
      return invalid('Invalid reason');
    }
    if (!deps.workflowStarter.signalDecision) return c.json({ ok: false, error: 'decision_signal_unavailable' }, 503);

    const runRow = await withOrgTx(deps.pool, identity.orgId, async client => {
      const found = await lookupRun(client, c.req.param('runId'));
      return found.rows[0] ?? null;
    });
    if (!runRow) return c.json({ ok: false, error: 'not_found' }, 404);
    if (TERMINAL_RUN_STATUSES.has(String(runRow.status ?? ''))) return c.json({ ok: false, error: 'run_not_active' }, 409);

    try {
      await deps.workflowStarter.signalDecision({
        workflowId: String(runRow.workflow_id),
        orgId: identity.orgId,
        actionId: body.actionId,
        decision,
        ...(typeof body.warrantToken === 'string' ? { warrantToken: body.warrantToken } : {}),
        ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
      });
    } catch {
      return c.json({ ok: false, error: 'signal_delivery_failed' }, 503);
    }
    await withOrgTx(deps.pool, identity.orgId, client =>
      recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'admin',
        action: 'run.human_approval_submitted',
        resourceType: 'run',
        resourceId: String(runRow.id),
        summary: `Submitted approval decision ${decision} for action ${body.actionId}`,
        metadata: { action_id: body.actionId, decision, workflow_id: String(runRow.workflow_id), has_warrant: typeof body.warrantToken === 'string' },
      }),
    );
    return c.json({ ok: true, run_id: runRow.id, workflow_id: runRow.workflow_id, kind: 'approval', action_id: body.actionId, decision }, 200);
  });

  app.post('/v1/runs/:runId/human-input-token', async (c) => {
    const identity = c.get('identity');
    if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    if (!nonempty(deps.humanInputTokenSecret)) {
      return c.json({ ok: false, error: 'human_input_tokens_unconfigured' }, 503);
    }
    const body = await jsonBody(c.req.raw);
    if (!object(body)) return invalid('Invalid human input token request');
    if (!isValidHoldEventName(body.eventName)) return invalid('Invalid eventName');
    if (body.correlationKey !== undefined && (typeof body.correlationKey !== 'string' || body.correlationKey.trim().length === 0 || body.correlationKey.length > 128)) {
      return invalid('Invalid correlationKey');
    }
    const ttlSec = body.ttlSec === undefined ? 86400 : body.ttlSec;
    if (typeof ttlSec !== 'number' || !Number.isSafeInteger(ttlSec) || ttlSec < 60 || ttlSec > 604800) {
      return invalid('ttlSec must be an integer between 60 and 604800');
    }
    if (body.inputSchema !== undefined) {
      if (!object(body.inputSchema) || body.inputSchema.type !== 'object' || !validateJsonSchema(body.inputSchema, 0, { strictPatterns: true })) {
        const patternIssue = findSchemaPatternIssue(body.inputSchema);
        return invalid(patternIssue ? formatSchemaPatternIssue(patternIssue) : 'inputSchema must be a valid JSON object schema');
      }
    }
    if (scanRawSecrets(body).length > 0) return c.json({ ok: false, error: 'raw_secrets_forbidden' }, 422);

    const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    const expSec = now + ttlSec;
    const tokenId = randomUUID();
    const secret = deps.humanInputTokenSecret;

    const minted = await withOrgTx(deps.pool, identity.orgId, async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('human-input-tokens:' || $1, 0))", [identity.orgId]);
      const found = await lookupRun(client, c.req.param('runId'));
      const runRow = found.rows[0];
      if (!runRow) return { kind: 'missing' as const };
      if (TERMINAL_RUN_STATUSES.has(String(runRow.status ?? ''))) return { kind: 'not_active' as const };
      await client.query(
        'DELETE FROM fl_state_kv WHERE namespace=$1 AND expires_at <= to_timestamp($2::double precision)',
        [HUMAN_INPUT_TOKEN_NAMESPACE, now],
      );
      const countRes = await client.query<{ cnt: number }>(
        'SELECT COUNT(*)::int AS cnt FROM fl_state_kv WHERE namespace=$1 AND expires_at > to_timestamp($2::double precision)',
        [HUMAN_INPUT_TOKEN_NAMESPACE, now],
      );
      if ((countRes.rows[0]?.cnt ?? 0) >= MAX_ACTIVE_HUMAN_INPUT_TOKENS_PER_ORG) {
        return { kind: 'limit_exceeded' as const };
      }
      const record: ObjectValue = {
        run_record_id: String(runRow.id),
        workflow_id: String(runRow.workflow_id),
        event_name: body.eventName,
        correlation_key: typeof body.correlationKey === 'string' ? body.correlationKey.trim() : null,
        input_schema: object(body.inputSchema) ? body.inputSchema : null,
        created_by: identity.actorId,
        state: 'active',
      };
      await client.query(
        'INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,$2,$3,$4,to_timestamp($5::double precision))',
        [identity.orgId, HUMAN_INPUT_TOKEN_NAMESPACE, tokenId, JSON.stringify(record), expSec],
      );
      await recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'admin',
        action: 'run.human_input_token_minted',
        resourceType: 'run',
        resourceId: String(runRow.id),
        summary: `Minted single-use human input token for run ${runRow.id}`,
        metadata: { event_name: body.eventName, expires_at: new Date(expSec * 1000).toISOString() },
      });
      return { kind: 'ok' as const, runId: String(runRow.id), workflowId: String(runRow.workflow_id) };
    });

    if (minted.kind === 'missing') return c.json({ ok: false, error: 'not_found' }, 404);
    if (minted.kind === 'not_active') return c.json({ ok: false, error: 'run_not_active' }, 409);
    if (minted.kind === 'limit_exceeded') return c.json({ ok: false, error: 'human_input_token_limit_exceeded' }, 429);
    const token = signHumanInputToken(secret, identity.orgId, tokenId, expSec);
    return c.json({
      ok: true,
      token,
      token_id: tokenId,
      expires_at: new Date(expSec * 1000).toISOString(),
      run_id: minted.runId,
      workflow_id: minted.workflowId,
    }, 201);
  });

  const executeReplayRunForOrg = async (
    identity: AuthIdentity,
    runIdParam: string,
    fromNodeId: string,
    overridePolicy: boolean,
    idempotencyKey?: string,
  ) => {
    if (overridePolicy && identity.orgRole !== 'owner' && identity.orgRole !== 'admin') {
      return { kind: 'forbidden' as const };
    }
    const claim = await withCallbackCommitTx(identity.orgId, async client => {
      const found = await lookupRun(client, runIdParam);
      const run = found.rows[0]; if (!run) return { kind: 'missing' as const };
      if (run.is_embedded_child === true) return { kind: 'embedded' as const };
      const childMarker = await client.query<{ key: string }>(
        'SELECT key FROM fl_state_kv WHERE namespace=$1 AND key=$2',
        [CHILD_SUBFLOW_RUN_NAMESPACE, run.id],
      );
      const legacyChildMatch =
        childMarker.rows.length === 0 &&
        typeof run.workflow_id === 'string' &&
        run.workflow_id.endsWith(':subflow') &&
        typeof run.trigger_event_id === 'string' &&
        run.trigger_event_id.length > 0
          ? await client.query<{ id: string }>(
              "SELECT id FROM fl_runs WHERE id=$1 AND starts_with($2, workflow_id || ':') AND right($2, 8) = ':subflow' LIMIT 1",
              [run.trigger_event_id, run.workflow_id],
            )
          : { rows: [] };
      if (childMarker.rows.length > 0 || legacyChildMatch.rows.length > 0) {
        return { kind: 'child_subflow' as const };
      }
      const version = await client.query<{ definition_json: ObjectValue; slug: string; version_created_at?: unknown }>('SELECT v.definition_json,f.slug,v.published_at AS version_created_at FROM fl_flow_versions v JOIN fl_flows f ON f.org_id=v.org_id AND f.id=v.flow_id WHERE v.id=$1 AND v.flow_id=$2', [run.flow_version_id, run.flow_id]);
      const source = version.rows[0]; if (!source || !Array.isArray(source.definition_json.nodes) || !Array.isArray(source.definition_json.edges)) return { kind: 'invalid' as const };
      if (object(source.definition_json.trigger) && source.definition_json.trigger.type === 'subflow') {
        return { kind: 'child_subflow' as const };
      }
      const nodes = source.definition_json.nodes.filter(object); const edges = source.definition_json.edges.filter(object);
      const targetNode = nodes.find(node => node.id === fromNodeId);
      if (!targetNode || targetNode.type === 'merge') return { kind: 'invalid' as const };
      const subflows = await resolveSubflowSnapshots(client, source.definition_json);
      const traverse = (start: string, reverse: boolean) => { const seen = new Set<string>(); const pending = [start]; while (pending.length) { const id = pending.pop(); if (!id || seen.has(id)) continue; seen.add(id); for (const edge of edges) { const from = reverse ? edge.to : edge.from; const to = reverse ? edge.from : edge.to; if (from === id && typeof to === 'string') pending.push(to); } } return seen; };
      const downstream = traverse(fromNodeId, false); const upstream = traverse(fromNodeId, true);
      const candidates: ObjectValue[] = [];
      const conflictingIdempotencyNodes = new Set<string>();
      const nestedValidator = new PureTsFlowValidator({ strict: true, allowLegacyPatterns: true });
      const checkHttpIdempotencyConflict = (node: ObjectValue) => {
        if (node.type !== 'http_request' || node.idempotencyKey === undefined || !object(node.headers)) return;
        for (const [headerName, headerVal] of Object.entries(node.headers)) {
          if (headerName.toLowerCase() !== 'idempotency-key') continue;
          let same = false;
          try {
            same = canonicalizeJson(headerVal) === canonicalizeJson(node.idempotencyKey);
          } catch {
            same = false;
          }
          if (!same && typeof node.id === 'string') {
            conflictingIdempotencyNodes.add(node.id);
          }
        }
      };
      const maxScannedDepthByPin = new Map<string, number>();
      const MAX_CONFLICT_SCAN_NODES = 10_000;
      let scannedConflictNodes = 0;
      let conflictScanIncomplete = false;
      const collectConflictNodes = (rootNode: ObjectValue) => {
        const stack: Array<{ node: ObjectValue; subflowDepth: number }> = [{ node: rootNode, subflowDepth: 0 }];
        while (stack.length > 0) {
          if (++scannedConflictNodes > MAX_CONFLICT_SCAN_NODES) {
            conflictScanIncomplete = true;
            return;
          }
          const frame = stack.pop()!;
          const current = frame.node;
          checkHttpIdempotencyConflict(current);
          if (current.type === 'for_each') {
            const nested = Array.isArray(current.body) ? current.body : object(current.body) && Array.isArray(current.body.nodes) ? current.body.nodes : [];
            for (const child of nested) {
              if (object(child)) stack.push({ node: child, subflowDepth: frame.subflowDepth });
            }
          } else if (current.type === 'subflow') {
            if (frame.subflowDepth >= 4) {
              conflictScanIncomplete = true;
              continue;
            }
            if (object(current.definition)) {
              if (!Array.isArray(current.definition.nodes)) {
                conflictScanIncomplete = true;
                continue;
              }
              for (const child of current.definition.nodes) {
                if (object(child)) stack.push({ node: child, subflowDepth: frame.subflowDepth + 1 });
              }
            } else {
              const ref = resolveExternalSubflowPin(current);
              const hasExternalRefAttempt =
                current.flowSlug !== undefined || current.slug !== undefined || current.flowVersionId !== undefined;
              if (!ref) {
                if (hasExternalRefAttempt || overridePolicy) {
                  conflictScanIncomplete = true;
                }
              } else if (!Object.hasOwn(subflows, ref.pin)) {
                conflictScanIncomplete = true;
              } else {
                const extDef = subflows[ref.pin];
                if (!object(extDef) || !Array.isArray(extDef.nodes)) {
                  conflictScanIncomplete = true;
                } else {
                  const prevDepth = maxScannedDepthByPin.get(ref.pin);
                  if (prevDepth === undefined || frame.subflowDepth > prevDepth) {
                    maxScannedDepthByPin.set(ref.pin, frame.subflowDepth);
                    for (const child of extDef.nodes) {
                      if (object(child)) stack.push({ node: child, subflowDepth: frame.subflowDepth + 1 });
                    }
                  }
                }
              }
            }
          }
        }
      };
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
      for (const node of nodes) {
        if (typeof node.id === 'string' && downstream.has(node.id)) {
          collectConflictNodes(node);
          collect(node);
        }
      }
      if (conflictingIdempotencyNodes.size > 0) {
        return { kind: 'idempotency_conflict' as const, conflictingNodes: [...conflictingIdempotencyNodes].sort() };
      }
      if (conflictScanIncomplete) return { kind: 'invalid' as const };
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
      if (blockedNodes.length && !overridePolicy) return { kind: 'blocked' as const, blockedNodes };
      const nodeIdSet = new Set(nodes.map(n => n.id).filter((nid): nid is string => typeof nid === 'string'));
      const strictlyUpstreamOf = (nodeId: string): Set<string> => {
        const up = traverse(nodeId, true);
        const down = traverse(nodeId, false);
        return new Set([...up].filter(n => !down.has(n)));
      };
      const intersectSets = (a: Set<string>, b: Set<string>): Set<string> => {
        const out = new Set<string>();
        for (const item of a) {
          if (b.has(item)) out.add(item);
        }
        return out;
      };
      const parseCapturedSteps = (raw: unknown): Record<string, number> | null => {
        if (!object(raw)) return null;
        const out: Record<string, number> = {};
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return null;
          out[k] = v;
        }
        return out;
      };
      const lookupReplayAudit = async (childRunId: string) => {
        const auditRes = await client.query<{
          source_run_id: string | null;
          from_node_id: string | null;
          cutoff_iso: string | null;
          captured_steps: unknown;
        }>(
          `SELECT metadata_json->>'source_run_id' AS source_run_id,
                  metadata_json->>'from_node_id' AS from_node_id,
                  COALESCE(
                    metadata_json->>'snapshot_cutoff_iso',
                    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                  ) AS cutoff_iso,
                  metadata_json->'captured_steps' AS captured_steps
           FROM fl_audit_log
           WHERE action='run.replayed'
             AND resource_type='run'
             AND resource_id=$1
           ORDER BY created_at ASC
           LIMIT 1`,
          [childRunId],
        );
        return auditRes.rows[0] ?? null;
      };
      const reconstructHistoricalSeeds = async (
        targetRunId: string,
        initialAllowed: Set<string>,
        requireAudit: boolean,
      ): Promise<{ ok: true; seeds: Record<string, unknown> } | { ok: false }> => {
        const rootAudit = await lookupReplayAudit(targetRunId);
        if (!rootAudit || typeof rootAudit.source_run_id !== 'string' || rootAudit.source_run_id.length === 0) {
          return requireAudit ? { ok: false } : { ok: true, seeds: {} };
        }
        if (typeof rootAudit.from_node_id !== 'string' || !nodeIdSet.has(rootAudit.from_node_id)) {
          return { ok: false };
        }
        const lineage: Array<{ id: string; allowed: Set<string>; cutoffAt: string | null; capturedSteps: Record<string, number> | null }> = [];
        let ancestorSeeds: Record<string, unknown> = {};
        const visited = new Set<string>([targetRunId]);
        let cumulativeAllowed = intersectSets(initialAllowed, strictlyUpstreamOf(rootAudit.from_node_id));
        let childCutoffIso: string | null = rootAudit.cutoff_iso;
        let childCapturedSteps: Record<string, number> | null = parseCapturedSteps(rootAudit.captured_steps);
        let parentId: string | null = rootAudit.source_run_id;
        let resolvedRoot = false;
        while (parentId && lineage.length < 16) {
          if (visited.has(parentId)) return { ok: false };
          visited.add(parentId);
          const parentRes = await client.query<{
            id: string;
            flow_version_id: string;
            seed_json: unknown;
          }>(
            `SELECT r.id, r.flow_version_id, k.value_json AS seed_json
             FROM fl_runs r
             LEFT JOIN fl_state_kv k ON k.org_id=r.org_id AND k.namespace=$2 AND k.key=r.id AND (k.expires_at IS NULL OR k.expires_at > clock_timestamp())
             WHERE r.id=$1`,
            [parentId, REPLAY_SEEDS_NAMESPACE],
          );
          const parentRow = parentRes.rows[0];
          if (!parentRow || parentRow.flow_version_id !== run.flow_version_id) {
            return { ok: false };
          }
          lineage.push({ id: parentRow.id, allowed: new Set(cumulativeAllowed), cutoffAt: childCutoffIso, capturedSteps: childCapturedSteps });
          if (object(parentRow.seed_json)) {
            ancestorSeeds = { ...parentRow.seed_json };
            resolvedRoot = true;
            break;
          }
          const parentAudit = await lookupReplayAudit(parentRow.id);
          if (!parentAudit || typeof parentAudit.source_run_id !== 'string' || parentAudit.source_run_id.length === 0) {
            resolvedRoot = true;
            break;
          }
          if (typeof parentAudit.from_node_id !== 'string' || !nodeIdSet.has(parentAudit.from_node_id)) {
            return { ok: false };
          }
          cumulativeAllowed = intersectSets(cumulativeAllowed, strictlyUpstreamOf(parentAudit.from_node_id));
          childCutoffIso = parentAudit.cutoff_iso;
          childCapturedSteps = parseCapturedSteps(parentAudit.captured_steps);
          parentId = parentAudit.source_run_id;
        }
        if (!resolvedRoot) {
          return { ok: false };
        }
        const reconstructed: Record<string, unknown> = {};
        const rootAllowed = lineage[lineage.length - 1]?.allowed ?? cumulativeAllowed;
        for (const [k, v] of Object.entries(ancestorSeeds)) {
          if (rootAllowed.has(k)) reconstructed[k] = v;
        }
        for (let i = lineage.length - 1; i >= 0; i--) {
          const entry = lineage[i]!;
          if (entry.capturedSteps !== null) {
            const stepNodes: string[] = [];
            const stepAttempts: number[] = [];
            for (const [nodeId, attempt] of Object.entries(entry.capturedSteps)) {
              if (entry.allowed.has(nodeId)) {
                stepNodes.push(nodeId);
                stepAttempts.push(attempt);
              }
            }
            if (stepNodes.length > 0) {
              const ancSteps = await client.query<{ node_id: string; output_json: unknown }>(
                `SELECT s.node_id, s.output_json
                 FROM fl_run_steps s
                 JOIN UNNEST($2::text[], $3::integer[]) AS u(node_id, attempt)
                   ON s.node_id = u.node_id AND s.attempt = u.attempt
                 WHERE s.run_record_id=$1 AND s.status='succeeded'`,
                [entry.id, stepNodes, stepAttempts],
              );
              if (ancSteps.rows.length !== stepNodes.length) {
                return { ok: false };
              }
              for (const step of ancSteps.rows) {
                reconstructed[step.node_id] = { output: step.output_json };
              }
            }
          } else {
            const allowedList = [...entry.allowed];
            if (allowedList.length > 0) {
              if (entry.cutoffAt) {
                const ambiguousRes = await client.query<{ exists_one: number }>(
                  `SELECT 1 AS exists_one
                   FROM fl_run_steps
                   WHERE run_record_id=$1
                     AND status='succeeded'
                     AND node_id = ANY($2::text[])
                     AND finished_at IS NULL
                   LIMIT 1`,
                  [entry.id, allowedList],
                );
                if (ambiguousRes.rows[0]) {
                  return { ok: false };
                }
              }
              const ancSteps = await client.query<{ node_id: string; output_json: unknown }>(
                "SELECT DISTINCT ON (node_id) node_id,output_json FROM fl_run_steps WHERE run_record_id=$1 AND status='succeeded' AND node_id = ANY($2::text[]) AND ($3::timestamptz IS NULL OR finished_at <= $3::timestamptz) ORDER BY node_id,attempt DESC",
                [entry.id, allowedList, entry.cutoffAt ?? null],
              );
              for (const step of ancSteps.rows) {
                reconstructed[step.node_id] = { output: step.output_json };
              }
            }
          }
        }
        return { ok: true, seeds: reconstructed };
      };
      const loadFreshSourceSeeds = async (): Promise<{
        seededSteps: Record<string, unknown>;
        snapshotCutoffIso: string | undefined;
        capturedSteps: Record<string, number>;
      }> => {
        const snapshotCutoffRes = await client.query<{ ts: string }>(
          "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS ts",
        );
        const freshCutoffIso = snapshotCutoffRes.rows[0]?.ts;
        const recorded = await client.query<{ node_id: string; attempt: number; output_json: unknown }>(
          "SELECT DISTINCT ON (node_id) node_id,attempt,output_json FROM fl_run_steps WHERE run_record_id=$1 AND status='succeeded' ORDER BY node_id,attempt DESC",
          [run.id],
        );
        const freshCapturedSteps: Record<string, number> = {};
        for (const step of recorded.rows) {
          if (upstream.has(step.node_id) && !downstream.has(step.node_id)) {
            freshCapturedSteps[step.node_id] = step.attempt;
          }
        }
        const inheritedSeedRes = await client.query<{ value_json: unknown }>(
          'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND (expires_at IS NULL OR expires_at > clock_timestamp())',
          [REPLAY_SEEDS_NAMESPACE, run.id],
        );
        const inheritedSeeds: Record<string, unknown> = object(inheritedSeedRes.rows[0]?.value_json)
          ? { ...inheritedSeedRes.rows[0].value_json }
          : {};
        if (!object(inheritedSeedRes.rows[0]?.value_json)) {
          const recon = await reconstructHistoricalSeeds(
            String(run.id),
            new Set([...upstream].filter(n => !downstream.has(n))),
            false,
          );
          if (!recon.ok) throw new ReplaySeedExpiredError();
          Object.assign(inheritedSeeds, recon.seeds);
        }
        for (const step of recorded.rows) {
          inheritedSeeds[step.node_id] = { output: step.output_json };
        }
        const freshSeeds: Record<string, unknown> = Object.fromEntries(
          Object.entries(inheritedSeeds).filter(([nodeId]) => upstream.has(nodeId) && !downstream.has(nodeId)),
        );
        return {
          seededSteps: freshSeeds,
          snapshotCutoffIso: freshCutoffIso,
          capturedSteps: freshCapturedSteps,
        };
      };
      let seededSteps: Record<string, unknown> = {};
      const workflowId = idempotencyKey
        ? `${replayWorkflowPrefix(identity.orgId, source.slug, run.id)}${fromNodeId}:${sha256Hex(idempotencyKey).slice(0, 24)}`
        : `${replayWorkflowPrefix(identity.orgId, source.slug, run.id)}${fromNodeId}:${randomUUID()}`;
      const basePayload: ObjectValue = object(run.trigger_payload_json) ? { ...run.trigger_payload_json } : {};
      delete basePayload._replayAudit;
      const auditPayload = {
        ...basePayload,
        _replayAudit: {
          actorId: identity.actorId,
          orgRole: identity.orgRole,
          sourceRunId: run.id,
          fromNodeId,
          overridePolicy,
          blockedNodes,
        },
      };
      const now = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
      const id = randomUUID();
      const attemptRunId = `pending:${id}`;
      let effectiveEvent: ObjectValue = basePayload;
      let effectivePersonKey: string | undefined = typeof run.person_key === 'string' ? run.person_key : undefined;
      let effectiveCancel = Boolean(run.cancel_on_withdrawal);
      let claimedId: string = id;
      let reclaimedExisting = false;
      let effectiveSnapshotCutoffIso: string | undefined;
      let effectiveCapturedSteps: Record<string, number> | undefined;
      if (idempotencyKey) {
        const inserted = await client.query<{
          id: string;
          prev_status: string | null;
          trigger_payload_json: unknown;
          person_key: string | null;
          cancel_on_withdrawal: boolean;
        }>(
          `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,is_error_handler,is_embedded_child,started_at,lease_expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,$11,FALSE,to_timestamp($12::double precision),to_timestamp($12::double precision + 60))
           ON CONFLICT (org_id,workflow_id) DO UPDATE
             SET run_id=EXCLUDED.run_id,
                 status='pending',
                 error_summary=CASE WHEN fl_runs.status='start_failed' THEN NULL ELSE 'uncertain_in_flight' END,
                 finished_at=NULL,
                 started_at=CASE WHEN fl_runs.status='start_failed' THEN EXCLUDED.started_at ELSE fl_runs.started_at END,
                 lease_expires_at=EXCLUDED.lease_expires_at,
                 trigger_payload_json=fl_runs.trigger_payload_json
             WHERE fl_runs.flow_version_id = $4
               AND fl_runs.trigger_payload_json->'_replayAudit'->>'sourceRunId' = $13
               AND fl_runs.trigger_payload_json->'_replayAudit'->>'fromNodeId' = $14
               AND (
                 fl_runs.status='start_failed'
                 OR (fl_runs.status='pending' AND fl_runs.error_summary IS DISTINCT FROM 'confirmed_started_unrecorded' AND COALESCE(fl_runs.lease_expires_at, fl_runs.started_at + interval '60 seconds') <= to_timestamp($12::double precision))
                 OR (fl_runs.status='timed_out' AND fl_runs.run_id LIKE 'pending:%' AND fl_runs.error_summary IS DISTINCT FROM 'confirmed_started_unrecorded')
               )
           RETURNING id, OLD.status AS prev_status, trigger_payload_json, person_key, cancel_on_withdrawal`,
          [id, identity.orgId, run.flow_id, run.flow_version_id, workflowId, attemptRunId, run.trigger_event_id, JSON.stringify(auditPayload), run.person_key ?? null, Boolean(run.cancel_on_withdrawal), Boolean(run.is_error_handler), now, run.id, fromNodeId],
        );
        if (!inserted.rows[0]) {
          const existing = await client.query<{
            id: string;
            run_id: string;
            status: string;
            error_summary: string | null;
            flow_version_id: string;
            replay_source_run_id: string | null;
            replay_from_node_id: string | null;
          }>(
            `SELECT id, run_id, status, error_summary, flow_version_id,
                    trigger_payload_json->'_replayAudit'->>'sourceRunId' AS replay_source_run_id,
                    trigger_payload_json->'_replayAudit'->>'fromNodeId' AS replay_from_node_id
             FROM fl_runs WHERE workflow_id=$1`,
            [workflowId],
          );
          const row = existing.rows[0];
          if (row) {
            if (
              row.flow_version_id !== run.flow_version_id ||
              row.replay_source_run_id !== run.id ||
              row.replay_from_node_id !== fromNodeId
            ) {
              return { kind: 'replay_conflict' as const, workflowId };
            }
            if (row.status === 'pending' && row.error_summary !== 'confirmed_started_unrecorded') {
              return { kind: 'start_uncertain' as const, workflowId, runRecordId: row.id };
            }
            const safeRunId = typeof row.run_id === 'string' && !row.run_id.startsWith('pending:') ? row.run_id : row.id;
            return {
              kind: 'deduplicated' as const,
              workflowId,
              runId: safeRunId,
              runRecordId: row.id,
              status: row.status,
            };
          }
          return { kind: 'invalid' as const };
        }
        claimedId = inserted.rows[0].id;
        if (typeof inserted.rows[0].prev_status === 'string') {
          reclaimedExisting = true;
          if (object(inserted.rows[0].trigger_payload_json)) {
            const restored: ObjectValue = { ...inserted.rows[0].trigger_payload_json };
            delete restored._replayAudit;
            effectiveEvent = restored;
          }
          effectivePersonKey = typeof inserted.rows[0].person_key === 'string' ? inserted.rows[0].person_key : undefined;
          effectiveCancel = Boolean(inserted.rows[0].cancel_on_withdrawal);
          const savedSeedRes = await client.query<{ value_json: unknown }>(
            'SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2 AND (expires_at IS NULL OR expires_at > clock_timestamp())',
            [REPLAY_SEEDS_NAMESPACE, claimedId],
          );
          const origAudit = await lookupReplayAudit(claimedId);
          const preserveOriginalAuditMeta = () => {
            if (!origAudit) return;
            effectiveSnapshotCutoffIso = origAudit.cutoff_iso ?? effectiveSnapshotCutoffIso;
            effectiveCapturedSteps = parseCapturedSteps(origAudit.captured_steps) ?? undefined;
          };
          if (object(savedSeedRes.rows[0]?.value_json)) {
            seededSteps = { ...savedSeedRes.rows[0].value_json };
            await client.query(
              "UPDATE fl_state_kv SET expires_at=clock_timestamp() + interval '90 days', updated_at=now() WHERE namespace=$1 AND key=$2",
              [REPLAY_SEEDS_NAMESPACE, claimedId],
            );
            preserveOriginalAuditMeta();
          } else if ([...upstream].filter(nodeId => !downstream.has(nodeId) && nodeIdSet.has(nodeId)).length === 0) {
            seededSteps = {};
            effectiveCapturedSteps = {};
            if (origAudit?.cutoff_iso) effectiveSnapshotCutoffIso = origAudit.cutoff_iso;
          } else if (inserted.rows[0].prev_status === 'start_failed') {
            const recon = await reconstructHistoricalSeeds(
              claimedId,
              new Set([...upstream].filter(n => !downstream.has(n))),
              true,
            );
            if (!recon.ok) {
              throw new ReplaySeedExpiredError();
            }
            seededSteps = recon.seeds;
            preserveOriginalAuditMeta();
            await client.query(
              `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
               VALUES ($1,$2,$3,$4,clock_timestamp() + interval '90 days')
               ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=EXCLUDED.expires_at,updated_at=now()`,
              [identity.orgId, REPLAY_SEEDS_NAMESPACE, claimedId, JSON.stringify(seededSteps)],
            );
          } else {
            throw new ReplaySeedExpiredError();
          }
        }
        if (!reclaimedExisting) {
          const fresh = await loadFreshSourceSeeds();
          seededSteps = fresh.seededSteps;
          effectiveSnapshotCutoffIso = fresh.snapshotCutoffIso;
          effectiveCapturedSteps = fresh.capturedSteps;
        }
        if (inserted.rows[0].prev_status === 'timed_out') {
          await consumeQuota(client, identity.orgId, now, claimedId, false);
        } else if (inserted.rows[0].prev_status !== 'pending') {
          await consumeQuota(client, identity.orgId, now, claimedId, true);
        }
      } else {
        const fresh = await loadFreshSourceSeeds();
        seededSteps = fresh.seededSteps;
        effectiveSnapshotCutoffIso = fresh.snapshotCutoffIso;
        effectiveCapturedSteps = fresh.capturedSteps;
        await consumeQuota(client, identity.orgId, now);
        await client.query("INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,is_error_handler,is_embedded_child,started_at,lease_expires_at) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,$11,FALSE,to_timestamp($12::double precision),to_timestamp($12::double precision + 60))", [id, identity.orgId, run.flow_id, run.flow_version_id, workflowId, attemptRunId, run.trigger_event_id, JSON.stringify(auditPayload), run.person_key ?? null, Boolean(run.cancel_on_withdrawal), Boolean(run.is_error_handler), now]);
      }
      if (!reclaimedExisting) {
        await client.query(
          `DELETE FROM fl_state_kv
           WHERE (org_id, namespace, key) IN (
             SELECT org_id, namespace, key
             FROM fl_state_kv
             WHERE namespace=$1 AND expires_at IS NOT NULL AND expires_at <= clock_timestamp()
             LIMIT 200
           )`,
          [REPLAY_SEEDS_NAMESPACE],
        );
        await client.query(
          `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
           VALUES ($1,$2,$3,$4,clock_timestamp() + interval '90 days')
           ON CONFLICT (org_id,namespace,key) DO NOTHING`,
          [identity.orgId, REPLAY_SEEDS_NAMESPACE, claimedId, JSON.stringify(seededSteps)],
        );
      }
      const computeSeededStepsDigest = (stepsMap: Record<string, unknown>): { sha256: string; encoding: 'per_step_canonical_sha256' } => {
        const sortedIds = Object.keys(stepsMap).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const pairs: Array<[string, string]> = sortedIds.map(nodeId => {
          const entry = stepsMap[nodeId];
          let stepHex: string;
          try {
            stepHex = canonicalDigest('archway.flows.output.v1', entry);
          } catch {
            stepHex = sha256Hex(JSON.stringify(entry) ?? 'null');
          }
          return [nodeId, `sha256:${stepHex}`];
        });
        return {
          sha256: `sha256:${canonicalDigest('archway.flows.replay-seeds.v2', pairs)}`,
          encoding: 'per_step_canonical_sha256',
        };
      };
      const seededDigest = computeSeededStepsDigest(seededSteps);
      await recordAuditEvent(client, { orgId: identity.orgId, actorId: identity.actorId, actorRole: identity.orgRole ?? 'admin', action: 'run.replayed', resourceType: 'run', resourceId: claimedId, summary: `Replayed run ${run.id} from ${fromNodeId}`, metadata: { source_run_id: run.id, from_node_id: fromNodeId, override_policy: overridePolicy, blocked_nodes: blockedNodes, seeded_steps_sha256: seededDigest.sha256, seeded_steps_digest_encoding: seededDigest.encoding, ...(effectiveSnapshotCutoffIso ? { snapshot_cutoff_iso: effectiveSnapshotCutoffIso } : {}), ...(effectiveCapturedSteps ? { captured_steps: effectiveCapturedSteps } : {}), ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}) } });
      const strictMarker = await hasStrictHttpV1Marker(client, run.flow_version_id as string);
      const leaseNow = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
      await client.query(
        "UPDATE fl_runs SET lease_expires_at = to_timestamp($2::double precision + 60) WHERE id=$1 AND status='pending' AND run_id=$3",
        [claimedId, Math.max(leaseNow, now), attemptRunId],
      );
      return { kind: 'claimed' as const, id: claimedId, attemptRunId, workflowId, slug: source.slug, definition: source.definition_json, subflows, versionCreatedAt: source.version_created_at, strictMarker, flowId: run.flow_id as string, versionId: run.flow_version_id as string, event: effectiveEvent, eventId: typeof run.trigger_event_id === 'string' ? run.trigger_event_id : claimedId, seededSteps, personKey: effectivePersonKey, cancelOnWithdrawal: effectiveCancel };
    }).catch((error: unknown) => {
      if (error instanceof QuotaExceededError) return { kind: 'quota_exceeded' as const, error };
      if (error instanceof ReplaySeedExpiredError) return { kind: 'invalid' as const };
      throw error;
    });
    if (claim.kind !== 'claimed') return claim;
    const readCurrentRunStatusInTx = async (client: PoolClient, runRecordId: string): Promise<string> => {
      const row = (await lookupRunWithValidation(client, runRecordId)).rows[0];
      const masked = row ? applySyncValidationMask(row, deps.nowSec?.() ?? Math.floor(Date.now() / 1000)) : null;
      return typeof masked?.status === 'string' ? masked.status : 'running';
    };
    let run: StartWorkflowResult;
    try {
      run = await deps.workflowStarter.startWorkflow({ workflowId: claim.workflowId, orgId: identity.orgId, flowId: claim.flowId, flowSlug: claim.slug, flowVersionId: claim.versionId, runRecordId: claim.id, definition: claim.definition, ...(Object.keys(claim.subflows).length > 0 ? { subflows: claim.subflows } : {}), event: claim.event, triggerEventId: claim.eventId, ...(claim.personKey ? { personKey: claim.personKey } : {}), cancelOnWithdrawal: claim.cancelOnWithdrawal, strictHttpV1: resolveStrictHttpV1(claim.definition, claim.subflows, claim.versionCreatedAt, claim.strictMarker), replay: { startFromNodeId: fromNodeId, seededSteps: claim.seededSteps, overrideNonIdempotent: overridePolicy } });
      if (run.workflowId !== claim.workflowId || !nonempty(run.runId)) throw new Error('Invalid workflow starter result');
    } catch (error) {
      if (isWorkflowAlreadyExistsError(error)) {
        const existingRunId = error !== null && typeof error === 'object' && 'runId' in error && nonempty(error.runId) ? error.runId : null;
        try {
          const currentStatus = await withOrgTx(deps.pool, identity.orgId, async client => {
            if (existingRunId) {
              await markRunStartedInTx(client, claim.id, existingRunId, claim.attemptRunId);
            } else {
              await markRunConfirmedStartedUnrecorded(client, claim.id, claim.attemptRunId);
            }
            return readCurrentRunStatusInTx(client, claim.id);
          });
          return { kind: 'deduplicated' as const, workflowId: claim.workflowId, runId: existingRunId ?? claim.id, runRecordId: claim.id, status: currentStatus };
        } catch {
          return { kind: 'persistence_failed' as const, workflowId: claim.workflowId, runRecordId: claim.id };
        }
      }
      if (isConfirmedNotStarted(error)) {
        const transitioned = await withCallbackCommitTx(identity.orgId, async client => {
          const ok = await markRunStartFailedAndRefund(client, identity.orgId, claim.id, claim.attemptRunId, 'Workflow start failed', deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
          if (!ok) await markRunUncertainStart(client, claim.id, claim.attemptRunId);
          return ok;
        });
        if (transitioned) return { kind: 'start_failed' as const };
        return { kind: 'start_uncertain' as const, workflowId: claim.workflowId, runRecordId: claim.id };
      }
      if (isConfirmedStarted(error)) {
        await withOrgTx(deps.pool, identity.orgId, client => markRunConfirmedStartedUnrecorded(client, claim.id, claim.attemptRunId));
      } else {
        await withOrgTx(deps.pool, identity.orgId, client => markRunUncertainStart(client, claim.id, claim.attemptRunId));
      }
      return { kind: 'start_uncertain' as const, workflowId: claim.workflowId, runRecordId: claim.id };
    }
    let persistedStatus = 'running';
    try {
      persistedStatus = await withOrgTx(deps.pool, identity.orgId, async client => {
        await markRunStartedInTx(client, claim.id, run.runId, claim.attemptRunId);
        return readCurrentRunStatusInTx(client, claim.id);
      });
    } catch {
      await withOrgTx(deps.pool, identity.orgId, client => markRunConfirmedStartedUnrecorded(client, claim.id, claim.attemptRunId)).catch(() => {});
      return { kind: 'persistence_failed' as const, workflowId: claim.workflowId, runRecordId: claim.id };
    }
    if (run.alreadyExists) {
      return { kind: 'deduplicated' as const, workflowId: claim.workflowId, runId: run.runId, runRecordId: claim.id, status: persistedStatus };
    }
    return { kind: 'ok' as const, workflowId: claim.workflowId, runId: run.runId, runRecordId: claim.id, status: persistedStatus };
  };
  const BUNDLE_OUTPUT_JSON_MAX_BYTES = 65_536;
  const BUNDLE_AGGREGATE_MAX_BYTES = 4_194_304;
  const BUNDLE_APPROVAL_FIELD_MAX_BYTES = 256;
  const BUNDLE_REPLAY_AUDIT_MAX_BYTES = 8_192;
  const BUNDLE_CAPTURED_STEPS_MAX_BYTES = 4_096;
  const SHADOW_REPLAY_MAX_RUNS = 20;
  const SHADOW_REPLAY_MAX_STEPS_PER_RUN = 200;
  const SHADOW_REPLAY_OUTPUT_MAX_BYTES = 65_536;
  const SHADOW_REPLAY_RUN_OUTPUT_BUDGET_BYTES = 196_608;
  const SHADOW_REPLAY_AGGREGATE_OUTPUT_BUDGET_BYTES = SHADOW_REPLAY_RUN_OUTPUT_BUDGET_BYTES * SHADOW_REPLAY_MAX_RUNS;
  const SHADOW_REPLAY_TRIGGER_MAX_BYTES = 262_144;
  const SHADOW_REPLAY_AGGREGATE_TRIGGER_BUDGET_BYTES = 4_194_304;
  const SHADOW_SUBFLOW_MAX_DEPTH = 8;
  const SIMULATION_STEP_LIMIT_MESSAGE = 'Simulation step limit exceeded';
  const SHADOW_REPLAY_FAILED_STATUSES = new Set(['failed', 'timed_out', 'start_failed']);
  const SAFE_RESOURCE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
  const toIsoTimestamp = (value: unknown): string | null => {
    if (value === null || value === undefined) return null;
    const date = value instanceof Date ? value : typeof value === 'string' || typeof value === 'number' ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
  };
  const MICROSECOND_ISO_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/;
  const toPreciseIsoTimestamp = (value: unknown): string | null => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      const match = MICROSECOND_ISO_RE.exec(trimmed);
      if (match) {
        const prefix = match[1]!;
        const frac = match[2];
        const probe = new Date(`${prefix}Z`);
        if (!Number.isNaN(probe.getTime()) && probe.toISOString().slice(0, 19) === prefix) {
          return frac !== undefined ? `${prefix}.${frac}Z` : `${prefix}Z`;
        }
        return null;
      }
    }
    return toIsoTimestamp(value);
  };
  const computePerStepSeedDigest = (stepsMap: Record<string, unknown>): { sha256: string; encoding: 'per_step_canonical_sha256' } => {
    const sortedIds = Object.keys(stepsMap).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const pairs: Array<[string, string]> = sortedIds.map(nodeId => {
      const entry = stepsMap[nodeId];
      let stepHex: string;
      try {
        stepHex = canonicalDigest('archway.flows.output.v1', entry);
      } catch {
        stepHex = sha256Hex(JSON.stringify(entry) ?? 'null');
      }
      return [nodeId, `sha256:${stepHex}`];
    });
    return {
      sha256: `sha256:${canonicalDigest('archway.flows.replay-seeds.v2', pairs)}`,
      encoding: 'per_step_canonical_sha256',
    };
  };
  const compareTimestamps = (a: string | null, b: string | null): number => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1);
  const exportRunProvenanceBundleForOrg = async (identity: AuthIdentity, runIdParam: string) => {
    if (!canRead(identity)) return { kind: 'forbidden' as const };
    if (!SAFE_RESOURCE_ID_RE.test(runIdParam)) return { kind: 'missing' as const };
    const loaded = await withOrgTx(deps.pool, identity.orgId, async client => {
      const found = await lookupRunSummary(client, runIdParam);
      const raw = found.rows[0] as ObjectValue | undefined;
      if (!raw || raw.org_id !== identity.orgId) return null;
      if (raw.is_embedded_child === true) return { embedded: true as const };
      const run = applySyncValidationMask(raw, deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
      const version = await client.query<{ id: string; definition_json: unknown; content_sha256: string }>(
        'SELECT id,definition_json,content_sha256 FROM fl_flow_versions WHERE org_id=$1 AND flow_id=$2 AND id=$3',
        [identity.orgId, run.flow_id, run.flow_version_id],
      );
      const topLevelNodes = collectFlowDefinitionNodes(version.rows[0]?.definition_json);
      const approvalNodeIds = [...topLevelNodes.entries()]
        .filter(([, node]) => node.type === 'approval')
        .map(([nodeId]) => nodeId);
      const trigger = await client.query<{
        trigger_bytes: number | string;
        trigger_payload_json: unknown;
        trigger_text_sha256: string | null;
        replay_audit_json: unknown;
        replay_audit_oversized: boolean | null;
        is_replay_run: boolean | null;
        is_child_subflow: boolean | null;
        replay_actor_id: string | null;
        replay_actor_role: string | null;
        replay_audit_meta: unknown;
        captured_steps_small: unknown;
        replay_seeds_json: unknown;
        replay_seeds_text_sha256: string | null;
      }>(
        `WITH src AS (
           SELECT
             (ra.id IS NOT NULL) AS is_replay_run,
             (
               EXISTS (
                 SELECT 1 FROM fl_state_kv ck
                 WHERE ck.org_id = r.org_id
                   AND ck.namespace = $7
                   AND ck.key = r.id
               )
               OR (
                 right(r.workflow_id, 8) = ':subflow'
                 AND r.trigger_event_id IS NOT NULL
                 AND EXISTS (
                   SELECT 1 FROM fl_runs p
                   WHERE p.org_id = r.org_id
                     AND p.id = r.trigger_event_id
                     AND starts_with(r.workflow_id, p.workflow_id || ':')
                 )
               )
             ) AS is_child_subflow,
             ra.actor_id AS replay_actor_id,
             ra.actor_role AS replay_actor_role,
             ra.metadata_json AS replay_audit_meta,
             ra.captured_steps_small,
             CASE
               WHEN ra.id IS NOT NULL AND rs.value_json IS NOT NULL AND octet_length(rs.value_json::text) <= $3
               THEN rs.value_json
               ELSE NULL
             END AS replay_seeds_json,
             CASE
               WHEN ra.id IS NOT NULL AND rs.value_json IS NOT NULL AND octet_length(rs.value_json::text) > $3
               THEN encode(sha256(convert_to(rs.value_json::text, 'UTF8')), 'hex')
               ELSE NULL
             END AS replay_seeds_text_sha256,
             r.trigger_payload_json
           FROM fl_runs r
           LEFT JOIN LATERAL (
             SELECT a.id, a.actor_id, a.actor_role,
                    CASE
                      WHEN jsonb_typeof(a.metadata_json) = 'object' THEN
                        jsonb_strip_nulls(jsonb_build_object(
                          'source_run_id', a.metadata_json->'source_run_id',
                          'sourceRunId', a.metadata_json->'sourceRunId',
                          'from_node_id', a.metadata_json->'from_node_id',
                          'fromNodeId', a.metadata_json->'fromNodeId',
                          'override_policy', a.metadata_json->'override_policy',
                          'overridePolicy', a.metadata_json->'overridePolicy',
                          'blocked_nodes', a.metadata_json->'blocked_nodes',
                          'blockedNodes', a.metadata_json->'blockedNodes',
                          'snapshot_cutoff_iso', a.metadata_json->'snapshot_cutoff_iso',
                          'snapshotCutoffIso', a.metadata_json->'snapshotCutoffIso',
                          'seeded_steps_sha256', a.metadata_json->'seeded_steps_sha256',
                          'seededStepsSha256', a.metadata_json->'seededStepsSha256',
                          'seeded_steps_digest_encoding', a.metadata_json->'seeded_steps_digest_encoding',
                          'seededStepsDigestEncoding', a.metadata_json->'seededStepsDigestEncoding'
                        ))
                      ELSE NULL
                    END AS metadata_json,
                    CASE
                      WHEN jsonb_typeof(a.metadata_json) = 'object'
                        AND jsonb_typeof(a.metadata_json->'captured_steps') = 'object'
                        AND octet_length((a.metadata_json->'captured_steps')::text) <= $6
                      THEN a.metadata_json->'captured_steps'
                      ELSE NULL
                    END AS captured_steps_small
             FROM fl_audit_log a
             WHERE a.org_id = r.org_id
               AND a.action = 'run.replayed'
               AND a.resource_type = 'run'
               AND a.resource_id = r.id
             ORDER BY a.created_at DESC, a.id DESC
             LIMIT 1
           ) ra ON TRUE
           LEFT JOIN fl_state_kv rs
             ON rs.org_id = r.org_id
            AND rs.namespace = $5
            AND rs.key = r.id
           WHERE r.org_id=$1 AND r.id=$2
         ), parted AS (
           SELECT
             src.is_replay_run,
             src.is_child_subflow,
             src.replay_actor_id,
             src.replay_actor_role,
             src.captured_steps_small,
             src.replay_seeds_json,
             src.replay_seeds_text_sha256,
             CASE
               WHEN src.is_replay_run
                 AND src.replay_audit_meta IS NOT NULL
                 AND octet_length(src.replay_audit_meta::text) <= $4
               THEN src.replay_audit_meta
               ELSE NULL
             END AS replay_audit_meta,
             CASE
               WHEN src.is_replay_run
                 AND jsonb_typeof(src.trigger_payload_json) = 'object'
                 AND jsonb_typeof(src.trigger_payload_json->'_replayAudit') = 'object'
                 AND jsonb_typeof(src.trigger_payload_json->'_replayAudit'->'sourceRunId') = 'string'
                 AND jsonb_typeof(src.trigger_payload_json->'_replayAudit'->'fromNodeId') = 'string'
               THEN src.trigger_payload_json - '_replayAudit'
               ELSE src.trigger_payload_json
             END AS effective_trigger,
             CASE
               WHEN src.is_replay_run
                 AND jsonb_typeof(src.trigger_payload_json) = 'object'
                 AND jsonb_typeof(src.trigger_payload_json->'_replayAudit') = 'object'
                 AND jsonb_typeof(src.trigger_payload_json->'_replayAudit'->'sourceRunId') = 'string'
                 AND jsonb_typeof(src.trigger_payload_json->'_replayAudit'->'fromNodeId') = 'string'
                 AND octet_length((src.trigger_payload_json->'_replayAudit')::text) <= $4
               THEN src.trigger_payload_json->'_replayAudit'
               ELSE NULL
             END AS replay_audit_json,
             (
               (
                 src.is_replay_run
                 AND jsonb_typeof(src.trigger_payload_json) = 'object'
                 AND jsonb_typeof(src.trigger_payload_json->'_replayAudit') = 'object'
                 AND jsonb_typeof(src.trigger_payload_json->'_replayAudit'->'sourceRunId') = 'string'
                 AND jsonb_typeof(src.trigger_payload_json->'_replayAudit'->'fromNodeId') = 'string'
                 AND octet_length((src.trigger_payload_json->'_replayAudit')::text) > $4
               )
               OR (
                 src.is_replay_run
                 AND src.replay_audit_meta IS NOT NULL
                 AND octet_length(src.replay_audit_meta::text) > $4
               )
             ) AS replay_audit_oversized
           FROM src
         )
         SELECT t.n AS trigger_bytes,
                CASE WHEN t.n <= $3 THEN parted.effective_trigger END AS trigger_payload_json,
                CASE WHEN t.n > $3 THEN encode(sha256(convert_to(parted.effective_trigger::text,'UTF8')),'hex') END AS trigger_text_sha256,
                parted.replay_audit_json,
                parted.replay_audit_oversized,
                parted.is_replay_run,
                parted.is_child_subflow,
                parted.replay_actor_id,
                parted.replay_actor_role,
                parted.replay_audit_meta,
                parted.captured_steps_small,
                parted.replay_seeds_json,
                parted.replay_seeds_text_sha256
         FROM parted CROSS JOIN LATERAL (SELECT COALESCE(octet_length(parted.effective_trigger::text),0) AS n) t`,
        [
          identity.orgId,
          run.id,
          BUNDLE_OUTPUT_JSON_MAX_BYTES,
          BUNDLE_REPLAY_AUDIT_MAX_BYTES,
          REPLAY_SEEDS_NAMESPACE,
          BUNDLE_CAPTURED_STEPS_MAX_BYTES,
          CHILD_SUBFLOW_RUN_NAMESPACE,
        ],
      );
      const triggerRow = trigger.rows[0];
      const triggerInlineBytes = triggerRow && triggerRow.trigger_text_sha256 === null ? Number(triggerRow.trigger_bytes) : 0;
      const steps = await client.query<{
        node_id: string;
        attempt: number | null;
        status: string;
        input_sha256: string | null;
        output_sha256: string | null;
        output_json: unknown;
        output_text_sha256: string | null;
        ledger_action_id: string | null;
        warrant_id: string | null;
        output_action_id: string | null;
        warrant_action_id: string | null;
        warrant_action_id_invalid: boolean | null;
        ledger_receipt_id: string | null;
        error_summary: string | null;
        started_at: unknown;
        finished_at: unknown;
      }>(
        `WITH base AS (
           SELECT node_id,attempt,status,input_sha256,output_sha256,output_json,
                  CASE
                    WHEN node_id = ANY($6::text[]) AND status = 'succeeded' AND jsonb_typeof(output_json) = 'object' AND jsonb_typeof(output_json->'warrant') = 'object' THEN
                      CASE
                        WHEN jsonb_typeof(output_json->'decision') = 'string' AND jsonb_typeof(output_json#>'{warrant,warrantId}') = 'string' THEN
                          CASE
                            WHEN octet_length(output_json->>'decision') <= $7
                              AND output_json->>'decision' = 'approved'
                              AND octet_length(output_json#>>'{warrant,warrantId}') <= $7
                            THEN output_json#>>'{warrant,warrantId}'
                            ELSE NULL
                          END
                        ELSE NULL
                      END
                    ELSE NULL
                  END AS warrant_id,
                  CASE
                    WHEN node_id = ANY($6::text[]) AND status = 'succeeded' AND jsonb_typeof(output_json) = 'object' THEN
                      CASE
                        WHEN jsonb_typeof(output_json->'actionId') = 'string' AND octet_length(output_json->>'actionId') <= $7
                        THEN output_json->>'actionId'
                        ELSE NULL
                      END
                    ELSE NULL
                  END AS output_action_id,
                  CASE
                    WHEN node_id = ANY($6::text[]) AND status = 'succeeded' AND jsonb_typeof(output_json) = 'object' AND jsonb_typeof(output_json->'warrant') = 'object' THEN
                      CASE
                        WHEN jsonb_typeof(output_json#>'{warrant,actionId}') = 'string' AND octet_length(output_json#>>'{warrant,actionId}') <= $7
                        THEN output_json#>>'{warrant,actionId}'
                        ELSE NULL
                      END
                    ELSE NULL
                  END AS warrant_action_id,
                  CASE
                    WHEN node_id = ANY($6::text[]) AND status = 'succeeded' AND jsonb_typeof(output_json) = 'object' AND jsonb_typeof(output_json->'warrant') = 'object' AND output_json#>'{warrant,actionId}' IS NOT NULL THEN
                      CASE
                        WHEN jsonb_typeof(output_json#>'{warrant,actionId}') <> 'string' THEN TRUE
                        WHEN octet_length(output_json#>>'{warrant,actionId}') > $7 THEN TRUE
                        ELSE FALSE
                      END
                    ELSE FALSE
                  END AS warrant_action_id_invalid,
                  ledger_action_id,ledger_receipt_id,error_summary,started_at,finished_at,
                  CASE WHEN output_sha256 IS NULL AND output_json IS NOT NULL THEN octet_length(output_json::text) END AS out_bytes
           FROM fl_run_steps WHERE org_id=$1 AND run_record_id=$2
           ORDER BY started_at ASC NULLS LAST, finished_at ASC NULLS LAST, attempt ASC, node_id ASC LIMIT $4
         ), sized AS (
           SELECT base.*,
                  SUM(CASE WHEN out_bytes <= $3 THEN out_bytes ELSE 0 END)
                    OVER (ORDER BY started_at ASC NULLS LAST, finished_at ASC NULLS LAST, attempt ASC, node_id ASC) AS cum_bytes
           FROM base
         )
         SELECT node_id,attempt,status,input_sha256,output_sha256,
                CASE WHEN out_bytes IS NOT NULL AND out_bytes <= $3 AND cum_bytes <= $5 THEN output_json END AS output_json,
                CASE WHEN out_bytes IS NOT NULL AND NOT (out_bytes <= $3 AND cum_bytes <= $5) THEN encode(sha256(convert_to(output_json::text,'UTF8')),'hex') END AS output_text_sha256,
                ledger_action_id,warrant_id,output_action_id,warrant_action_id,warrant_action_id_invalid,ledger_receipt_id,error_summary,started_at,finished_at
         FROM sized
         ORDER BY started_at ASC NULLS LAST, finished_at ASC NULLS LAST, attempt ASC, node_id ASC`,
        [
          identity.orgId,
          run.id,
          BUNDLE_OUTPUT_JSON_MAX_BYTES,
          PROVENANCE_MAX_STEPS + 1,
          Math.max(0, BUNDLE_AGGREGATE_MAX_BYTES - triggerInlineBytes),
          approvalNodeIds,
          BUNDLE_APPROVAL_FIELD_MAX_BYTES,
        ],
      );
      const callbackRows = await client.query<{ source: string; ref: string; data: unknown; at: unknown }>(
        `SELECT source,ref,data,at FROM (
           SELECT CASE WHEN action='agent_callback.failed' THEN 'failure' ELSE 'audit' END AS source,
                  0 AS rank, id AS ref, metadata_json AS data, created_at AS at
           FROM fl_audit_log WHERE org_id=$1 AND action IN ('agent_callback.delivered','agent_callback.failed')
             AND resource_type='run' AND resource_id=$3
           UNION ALL
           SELECT 'sent' AS source, 1 AS rank, dedupe_key AS ref, metadata_json AS data, created_at AS at
           FROM fl_dedupe_keys WHERE org_id=$1 AND scope='_agent_cb_sent' AND COALESCE(metadata_json->>'run_record_id', split_part(dedupe_key, ':', 3))=$3
           UNION ALL
           SELECT 'pending' AS source, 2 AS rank, key AS ref, value_json AS data, NULL::timestamptz AS at
           FROM fl_state_kv WHERE org_id=$1 AND namespace='_agent_cb_outbox' AND value_json->>'run_record_id'=$3
         ) callbacks
         ORDER BY rank ASC, ref ASC LIMIT $2`,
        [identity.orgId, PROVENANCE_MAX_CALLBACKS * 2 + 1, run.id],
      );
      return { run, version: version.rows[0] ?? null, trigger: triggerRow ?? null, steps: steps.rows, callbackRows: callbackRows.rows };
    }, { isolationLevel: 'repeatable_read', readOnly: true });
    if (!loaded) return { kind: 'missing' as const };
    if ('embedded' in loaded) return { kind: 'embedded_child' as const };
    if (!loaded.version || !loaded.trigger) return { kind: 'failed' as const };
    if (loaded.steps.length > PROVENANCE_MAX_STEPS) return { kind: 'too_large' as const };
    if (loaded.callbackRows.length >= PROVENANCE_MAX_CALLBACKS * 2 + 1) return { kind: 'too_large' as const };
    const callbackByDelivery = new Map<string, ProvenanceCallbackInput>();
    for (const row of loaded.callbackRows) {
      const data = object(row.data) ? row.data : {};
      const nativeDeliveryId = typeof data.delivery_id === 'string' && data.delivery_id.trim().length > 0 ? data.delivery_id.trim() : null;
      const deliveryId =
        nativeDeliveryId ??
        (row.source === 'audit'
          ? SAFE_RESOURCE_ID_RE.test(`audit:${row.ref}`)
            ? `audit:${row.ref}`
            : `audit:${sha256Hex(row.ref).slice(0, 32)}`
          : `legacy:${sha256Hex(`${row.source}:${row.ref}`).slice(0, 32)}`);
      if (callbackByDelivery.has(deliveryId)) continue;
      if (row.source === 'failure') {
        callbackByDelivery.set(deliveryId, {
          deliveryId,
          eventType: typeof data.event === 'string' ? data.event : 'unknown',
          status: 'failed',
          payloadSha256: null,
          deliveredAt: null,
        });
      } else if (row.source === 'audit') {
        const rawPayloadSha = data.payload_sha256;
        const payloadMissing = rawPayloadSha === undefined || rawPayloadSha === null;
        callbackByDelivery.set(deliveryId, {
          deliveryId,
          eventType: typeof data.event === 'string' ? data.event : 'unknown',
          status: 'delivered',
          ...(payloadMissing
            ? { payloadSha256: null, payloadHashUnavailable: true }
            : { payloadSha256: typeof rawPayloadSha === 'string' ? rawPayloadSha : 'invalid' }),
          deliveredAt: toIsoTimestamp(data.delivered_at) ?? toIsoTimestamp(row.at),
        });
      } else if (row.source === 'sent') {
        const sentStatus = data.failed === true ? 'failed' : data.dropped === true ? 'dropped' : 'delivered';
        const rawPayloadSha = data.payload_sha256;
        const payloadMissing = rawPayloadSha === undefined || rawPayloadSha === null;
        callbackByDelivery.set(deliveryId, {
          deliveryId,
          eventType: typeof data.event === 'string' ? data.event : 'unknown',
          status: sentStatus,
          ...(payloadMissing
            ? sentStatus === 'delivered'
              ? { payloadSha256: null, payloadHashUnavailable: true }
              : { payloadSha256: null }
            : { payloadSha256: typeof rawPayloadSha === 'string' ? rawPayloadSha : 'invalid' }),
          deliveredAt: sentStatus === 'delivered' ? toIsoTimestamp(row.at) : null,
        });
      } else {
        callbackByDelivery.set(deliveryId, {
          deliveryId,
          eventType: typeof data.event === 'string' ? data.event : 'unknown',
          status: 'pending',
          payloadSha256: null,
          deliveredAt: null,
        });
      }
    }
    if (callbackByDelivery.size > PROVENANCE_MAX_CALLBACKS) return { kind: 'too_large' as const };
    const callbacks = [...callbackByDelivery.values()];
    const run = loaded.run;
    const topLevelNodes = collectFlowDefinitionNodes(loaded.version.definition_json);
    const warrantIdOf = (step: (typeof loaded.steps)[number]): string | null => {
      if (topLevelNodes.get(step.node_id)?.type !== 'approval') return null;
      if (step.status !== 'succeeded') return null;
      if (typeof step.ledger_action_id !== 'string' || step.ledger_action_id.length === 0) return null;
      if (step.output_action_id !== step.ledger_action_id) return null;
      if (step.warrant_action_id_invalid === true) return null;
      if (step.warrant_action_id !== null && step.warrant_action_id !== step.ledger_action_id) return null;
      return typeof step.warrant_id === 'string' && SAFE_RESOURCE_ID_RE.test(step.warrant_id) ? step.warrant_id : null;
    };
    if (loaded.trigger.replay_audit_oversized === true) return { kind: 'audit_too_large' as const };
    let replayAudit: ProvenanceReplayAuditInput | undefined;
    if (
      loaded.trigger.is_replay_run === true ||
      (loaded.trigger.replay_audit_json !== null && loaded.trigger.replay_audit_json !== undefined)
    ) {
      const rawReplayAudit = loaded.trigger.replay_audit_json;
      const rawAuditMeta = loaded.trigger.replay_audit_meta;
      if (rawReplayAudit !== null && rawReplayAudit !== undefined) {
        if (!object(rawReplayAudit) || scanRawSecrets(rawReplayAudit).length > 0 || hasMintedFlowsCredential(rawReplayAudit)) {
          return { kind: 'failed' as const };
        }
      }
      if (rawAuditMeta !== null && rawAuditMeta !== undefined) {
        if (!object(rawAuditMeta) || scanRawSecrets(rawAuditMeta).length > 0 || hasMintedFlowsCredential(rawAuditMeta)) {
          return { kind: 'failed' as const };
        }
      }
      const fallbackObj = object(rawReplayAudit) ? rawReplayAudit : null;
      const metaObj = object(rawAuditMeta) ? rawAuditMeta : null;
      const pickStr = (...candidates: unknown[]): string | undefined => {
        for (const candidate of candidates) {
          if (typeof candidate === 'string' && candidate.length > 0) return candidate;
        }
        return undefined;
      };
      const sourceRunId = pickStr(metaObj?.source_run_id, metaObj?.sourceRunId, fallbackObj?.sourceRunId);
      const fromNodeId = pickStr(metaObj?.from_node_id, metaObj?.fromNodeId, fallbackObj?.fromNodeId);
      if (sourceRunId !== undefined && fromNodeId !== undefined) {
        const actorId = pickStr(loaded.trigger.replay_actor_id, fallbackObj?.actorId);
        const orgRole = pickStr(loaded.trigger.replay_actor_role, fallbackObj?.orgRole);
        const rawOverride =
          metaObj && Object.hasOwn(metaObj, 'override_policy')
            ? metaObj.override_policy
            : metaObj && Object.hasOwn(metaObj, 'overridePolicy')
              ? metaObj.overridePolicy
              : fallbackObj?.overridePolicy;
        if (rawOverride !== undefined && rawOverride !== null && typeof rawOverride !== 'boolean') {
          return { kind: 'failed' as const };
        }
        const rawBlocked =
          metaObj && Object.hasOwn(metaObj, 'blocked_nodes')
            ? metaObj.blocked_nodes
            : metaObj && Object.hasOwn(metaObj, 'blockedNodes')
              ? metaObj.blockedNodes
              : fallbackObj?.blockedNodes;
        if (
          rawBlocked !== undefined &&
          rawBlocked !== null &&
          (!Array.isArray(rawBlocked) || !rawBlocked.every((item): item is string => typeof item === 'string'))
        ) {
          return { kind: 'failed' as const };
        }
        if (actorId !== undefined && (scanRawSecrets(actorId).length > 0 || hasMintedFlowsCredential(actorId))) {
          return { kind: 'failed' as const };
        }
        if (orgRole !== undefined && (scanRawSecrets(orgRole).length > 0 || hasMintedFlowsCredential(orgRole))) {
          return { kind: 'failed' as const };
        }
        const rawSnapshotCutoff = pickStr(metaObj?.snapshot_cutoff_iso, metaObj?.snapshotCutoffIso);
        const snapshotCutoffIso = rawSnapshotCutoff !== undefined ? (toPreciseIsoTimestamp(rawSnapshotCutoff) ?? undefined) : undefined;
        let seededStepsSha256 = pickStr(metaObj?.seeded_steps_sha256, metaObj?.seededStepsSha256);
        const rawSeedEncoding = pickStr(metaObj?.seeded_steps_digest_encoding, metaObj?.seededStepsDigestEncoding);
        let seededStepsDigestEncoding: 'canonical_json' | 'postgres_jsonb_text' | 'per_step_canonical_sha256' | undefined =
          seededStepsSha256 !== undefined
            ? rawSeedEncoding === 'per_step_canonical_sha256' || rawSeedEncoding === 'postgres_jsonb_text' || rawSeedEncoding === 'canonical_json'
              ? rawSeedEncoding
              : 'canonical_json'
            : undefined;
        if (seededStepsSha256 === undefined) {
          if (object(loaded.trigger.replay_seeds_json)) {
            const seedDigest = computePerStepSeedDigest(loaded.trigger.replay_seeds_json);
            seededStepsSha256 = seedDigest.sha256;
            seededStepsDigestEncoding = seedDigest.encoding;
          } else if (typeof loaded.trigger.replay_seeds_text_sha256 === 'string' && loaded.trigger.replay_seeds_text_sha256.length > 0) {
            seededStepsSha256 = `sha256:${loaded.trigger.replay_seeds_text_sha256}`;
            seededStepsDigestEncoding = 'postgres_jsonb_text';
          }
        }
        let capturedStepAttempts: Record<string, number> | undefined;
        if (object(loaded.trigger.captured_steps_small)) {
          const parsedAttempts: Record<string, number> = {};
          let validAttempts = true;
          const entries = Object.entries(loaded.trigger.captured_steps_small);
          if (entries.length <= 500) {
            for (const [nodeId, attempt] of entries) {
              if (!SAFE_RESOURCE_ID_RE.test(nodeId) || typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 1) {
                validAttempts = false;
                break;
              }
              parsedAttempts[nodeId] = attempt;
            }
            if (validAttempts) capturedStepAttempts = parsedAttempts;
          }
        }
        replayAudit = {
          sourceRunId,
          fromNodeId,
          ...(actorId !== undefined ? { actorId } : {}),
          ...(orgRole !== undefined ? { orgRole } : {}),
          ...(typeof rawOverride === 'boolean' ? { overridePolicy: rawOverride } : {}),
          ...(Array.isArray(rawBlocked) ? { blockedNodes: rawBlocked } : {}),
          ...(snapshotCutoffIso !== undefined ? { snapshotCutoffIso } : {}),
          ...(seededStepsSha256 !== undefined ? { seededStepsSha256 } : {}),
          ...(seededStepsDigestEncoding !== undefined ? { seededStepsDigestEncoding } : {}),
          ...(capturedStepAttempts !== undefined ? { capturedStepAttempts } : {}),
        };
      } else if (fallbackObj !== null) {
        return { kind: 'failed' as const };
      }
    }
    const versionTrigger =
      object(loaded.version.definition_json) && object(loaded.version.definition_json.trigger)
        ? loaded.version.definition_json.trigger
        : null;
    const triggerPayloadSanitized = loaded.trigger.is_child_subflow === true || versionTrigger?.type === 'subflow';
    const signingKey = deps.provenanceSigningKey;
    let bundle: RunProvenanceBundle;
    try {
      bundle = buildRunProvenanceBundle({
        orgId: identity.orgId,
        flowSlug: String(run.flow_slug),
        flowId: String(run.flow_id),
        flowVersionId: String(run.flow_version_id),
        runId: String(run.id),
        workflowId: String(run.workflow_id),
        runStatus: typeof run.status === 'string' ? run.status : 'unknown',
        startedAt: toIsoTimestamp(run.started_at),
        finishedAt: toIsoTimestamp(run.finished_at),
        definition: loaded.version.definition_json,
        storedContentSha256: loaded.version.content_sha256,
        ...(loaded.trigger.trigger_text_sha256 !== null
          ? { triggerPayloadSha256: loaded.trigger.trigger_text_sha256, triggerPayloadDigestEncoding: 'postgres_jsonb_text' as const }
          : { triggerPayload: loaded.trigger.trigger_payload_json ?? null }),
        ...(triggerPayloadSanitized ? { triggerPayloadSanitized: true, triggerHashUnavailable: true } : {}),
        ...(replayAudit ? { replayAudit } : {}),
        steps: loaded.steps.map(step => ({
          nodeId: step.node_id,
          attempt: typeof step.attempt === 'number' ? step.attempt : Number(step.attempt ?? 1),
          status: step.status,
          startedAt: toIsoTimestamp(step.started_at),
          finishedAt: toIsoTimestamp(step.finished_at),
          inputSha256: step.input_sha256,
          outputSha256: step.output_sha256 ?? step.output_text_sha256,
          ...(step.output_sha256 === null && step.output_text_sha256 !== null ? { outputDigestEncoding: 'postgres_jsonb_text' as const } : {}),
          ...(step.output_sha256 === null && step.output_text_sha256 === null && step.output_json !== null && step.output_json !== undefined ? { output: step.output_json } : {}),
          ...(step.ledger_action_id ? { actionId: step.ledger_action_id } : {}),
          ...(warrantIdOf(step) !== null ? { warrantId: warrantIdOf(step) as string } : {}),
          receiptId: step.ledger_receipt_id,
          errorCode: step.error_summary,
        })),
        callbacks,
        ...(signingKey ? { signingKey } : {}),
      });
    } catch {
      return { kind: 'failed' as const };
    }
    const verification = verifyRunProvenanceBundle(
      bundle,
      signingKey ? { hmacKey: signingKey.secret, expectedKeyId: signingKey.keyId, requireSignature: true } : {},
    );
    if (!verification.ok) return { kind: 'failed' as const };
    return { kind: 'ok' as const, bundle, verification };
  };
  type ShadowReplayRequest = { definition?: ObjectValue; versionId?: string; limit?: number; runIds?: string[] };
  const SHADOW_REPLAY_KEYS = new Set(['definition', 'versionId', 'limit', 'runIds']);
  const parseShadowReplayRequest = (
    body: unknown,
  ): { ok: true; value: ShadowReplayRequest } | { ok: false; error: string; findings?: unknown } => {
    if (!object(body)) return { ok: false, error: 'invalid_shadow_replay_request' };
    const unknownKey = Object.keys(body).find(key => !SHADOW_REPLAY_KEYS.has(key));
    if (unknownKey !== undefined) return { ok: false, error: 'unknown_field' };
    const { definition: bodyDefinition, ...bodyRest } = body;
    if (scanRawSecrets(bodyRest).length > 0 || hasMintedFlowsCredential(bodyRest)) return { ok: false, error: 'raw_secrets_forbidden' };
    if (bodyDefinition !== undefined && (scanRawSecrets(bodyDefinition).length > 0 || hasMintedFlowsCredential(bodyDefinition))) return { ok: false, error: 'raw_secrets_forbidden' };
    if (body.definition !== undefined && !object(body.definition)) return { ok: false, error: 'invalid_definition' };
    if (body.versionId !== undefined && (typeof body.versionId !== 'string' || !SAFE_RESOURCE_ID_RE.test(body.versionId))) return { ok: false, error: 'invalid_version_id' };
    if (body.definition !== undefined && body.versionId !== undefined) return { ok: false, error: 'definition_and_version_conflict' };
    if (body.limit !== undefined && (typeof body.limit !== 'number' || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > SHADOW_REPLAY_MAX_RUNS)) {
      return { ok: false, error: 'invalid_limit' };
    }
    let runIds: string[] | undefined;
    if (body.runIds !== undefined) {
      if (
        !Array.isArray(body.runIds) ||
        body.runIds.length < 1 ||
        body.runIds.length > SHADOW_REPLAY_MAX_RUNS ||
        body.runIds.some(id => typeof id !== 'string' || !SAFE_RESOURCE_ID_RE.test(id))
      ) {
        return { ok: false, error: 'invalid_run_ids' };
      }
      runIds = [...new Set(body.runIds as string[])];
    }
    if (object(body.definition)) {
      const inlineLegacyHttpCompat = !strictHttpActivation && !definitionRequiresV2Bridge(body.definition);
      const validation = validateFlowDefinition(body.definition, { strict: true, legacyHttpCompat: inlineLegacyHttpCompat });
      if (!validation.ok) return { ok: false, error: 'invalid_definition', findings: validation.findings };
    }
    return {
      ok: true,
      value: {
        ...(object(body.definition) ? { definition: body.definition } : {}),
        ...(typeof body.versionId === 'string' ? { versionId: body.versionId } : {}),
        ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
        ...(runIds ? { runIds } : {}),
      },
    };
  };
  const isReadOnlyShadowNode = (node: ObjectValue): boolean =>
    node.type === 'query' ||
    node.type === 'refresh_entity' ||
    (node.type === 'connect_tool' && node.sideEffects === 'none') ||
    (node.type === 'http_request' &&
      typeof node.method === 'string' &&
      /^(?:GET|HEAD|OPTIONS)$/i.test(node.method) &&
      (node.sideEffects === undefined || node.sideEffects === 'none'));
  const shadowSideEffectOf = (node: ObjectValue): string | null => {
    const declared = node.sideEffects === 'idempotent' || node.sideEffects === 'non_idempotent' ? node.sideEffects : null;
    if (node.type === 'query' || node.type === 'refresh_entity') return null;
    if (node.type === 'connect_tool') return node.sideEffects === 'none' ? null : declared ?? 'non_idempotent';
    if (node.type === 'http_request') return isReadOnlyShadowNode(node) ? null : declared ?? 'non_idempotent';
    if (node.type === 'approval') return 'governed';
    if (node.type === 'cli') return declared ?? 'non_idempotent';
    if (node.type === 'agent') return node.sideEffects === 'none' ? null : declared ?? 'non_idempotent';
    return declared;
  };
  const isScopedDedupeNode = (node: ObjectValue): boolean =>
    node.type === 'dedupe' && ((node.scopeKey !== undefined && node.scopeKey !== null) || (node.scope !== undefined && node.scope !== null));
  const isPinnableShadowNode = (node: ObjectValue): boolean => isReadOnlyShadowNode(node) || isScopedDedupeNode(node);
  const SHADOW_CONNECT_READ_TYPES = new Set(['connect_tool', 'query', 'refresh_entity']);
  const SHADOW_CONNECT_BOUND_TYPES = new Set(['connect_tool', 'query', 'refresh_entity', 'approval', 'agent', 'agent_loop']);
  const SHADOW_COSMETIC_NODE_KEYS = new Set(['title', 'description', 'notes', 'ui']);
  const SHADOW_COSMETIC_FLOW_KEYS = new Set(['pinData', 'ui', 'title', 'description', 'notes']);
  const SHADOW_FILTERED_TRIGGER_TYPES = new Set(['connections_event', 'webhook', 'form', 'chat', 'poll']);
  const WORKER_OUTPUT_EXTERNALIZE_MAX_BYTES = 65_536;
  const SHADOW_SIM_TOTAL_OUTPUT_MAX_BYTES = 1_048_576;
  const SHADOW_MAX_SUBFLOW_DEFINITIONS = 16;
  const SHADOW_MAX_SUBFLOW_QUERIES = 16;
  const SHADOW_MAX_SUBFLOW_BYTES = 512 * 1024;
  const loadBoundedShadowSubflows = async (
    orgId: string,
    rootDefinition: ObjectValue,
  ): Promise<{ subflows: Record<string, ObjectValue>; budgetExceeded: boolean }> => {
    if (!hasExternalSubflowRef(rootDefinition)) return { subflows: {}, budgetExceeded: false };
    const resolved: Record<string, ObjectValue> = {};
    const state = { definitions: 0, queries: 0, bytes: 0, budgetExceeded: false };
    await withOrgTx(deps.pool, orgId, async client => {
      const visit = async (definition: ObjectValue, depth: number): Promise<void> => {
        if (depth >= SHADOW_SUBFLOW_MAX_DEPTH || state.budgetExceeded) return;
        const pending: ObjectValue[] = [];
        const collect = (nodes: unknown) => {
          if (!Array.isArray(nodes)) return;
          for (const raw of nodes) {
            if (!object(raw)) continue;
            pending.push(raw);
            if (raw.type === 'for_each') {
              if (Array.isArray(raw.body)) collect(raw.body);
              else if (object(raw.body) && Array.isArray(raw.body.nodes)) collect(raw.body.nodes);
            } else if (raw.type === 'subflow' && object(raw.definition)) {
              collect(raw.definition.nodes);
            }
          }
        };
        collect(definition.nodes);
        for (const node of pending) {
          if (state.budgetExceeded) break;
          if (node.type !== 'subflow' || object(node.definition)) continue;
          const ref = resolveExternalSubflowPin(node);
          if (!ref || Object.hasOwn(resolved, ref.pin)) continue;
          if (state.queries >= SHADOW_MAX_SUBFLOW_QUERIES || state.definitions >= SHADOW_MAX_SUBFLOW_DEFINITIONS) {
            state.budgetExceeded = true;
            break;
          }
          state.queries += 1;
          const row = await client.query<{ definition_json: ObjectValue }>(
            'SELECT v.definition_json FROM fl_flow_versions v JOIN fl_flows f ON f.org_id=v.org_id AND f.id=v.flow_id WHERE f.slug=$1 AND v.id=$2 AND v.org_id=$3 AND f.org_id=$3',
            [ref.slug, ref.versionId, orgId],
          );
          const snapshot = row.rows[0]?.definition_json;
          if (!snapshot || !object(snapshot)) continue;
          let snapshotBytes = SHADOW_MAX_SUBFLOW_BYTES + 1;
          try {
            snapshotBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
          } catch {
            snapshotBytes = SHADOW_MAX_SUBFLOW_BYTES + 1;
          }
          if (state.bytes + snapshotBytes > SHADOW_MAX_SUBFLOW_BYTES) {
            state.budgetExceeded = true;
            break;
          }
          state.definitions += 1;
          state.bytes += snapshotBytes;
          resolved[ref.pin] = snapshot;
          await visit(snapshot, depth + 1);
        }
      };
      await visit(rootDefinition, 0);
    });
    return { subflows: resolved, budgetExceeded: state.budgetExceeded };
  };
  const WORKER_SANITIZED_KEY_SUFFIXES = [
    'authorization',
    'cookie',
    'passwd',
    'password',
    'passphrase',
    'secret',
    'token',
    'apikey',
    'privatekey',
  ];
  const isWorkerSanitizedKey = (key: string): boolean => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || key === '$expr' || key === '$secretRef') {
      return true;
    }
    const normalized = key.replace(/[-_]/g, '').toLowerCase();
    return WORKER_SANITIZED_KEY_SUFFIXES.some(suffix => normalized.endsWith(suffix)) || scanRawSecrets(key).length > 0;
  };
  const sanitizeWorkerOutput = (value: unknown, depth = 0): unknown => {
    if (depth > 64 || value === null || value === undefined) return value;
    if (typeof value === 'string') {
      return scanRawSecrets(value).length > 0 ||
        hasMintedFlowsCredential(value) ||
        /\b(?:Bearer|Basic)\s+\S+/i.test(value) ||
        /war_v1\./.test(value)
        ? null
        : value;
    }
    if (Array.isArray(value)) {
      return value.map(item => sanitizeWorkerOutput(item, depth + 1));
    }
    if (object(value)) {
      const out: ObjectValue = {};
      for (const [k, v] of Object.entries(value)) {
        if (isWorkerSanitizedKey(k)) continue;
        out[k] = sanitizeWorkerOutput(v, depth + 1);
      }
      return out;
    }
    return value;
  };
  const pollFilterMayBeSanitized = (filter: unknown, payload: unknown): boolean => {
    const checkPath = (value: unknown, segments: readonly string[]): boolean => {
      let current: unknown = value;
      for (const seg of segments) {
        if (isWorkerSanitizedKey(seg)) return true;
        if (!object(current) || !Object.hasOwn(current, seg)) return true;
        current = current[seg];
      }
      return current === null || current === undefined;
    };
    const visit = (node: unknown, value: unknown, depth: number): boolean => {
      if (depth > 12 || !object(node) || typeof node.op !== 'string') return false;
      if (node.op === 'and' || node.op === 'or') {
        return Array.isArray(node.children) && node.children.some(child => visit(child, value, depth + 1));
      }
      if (node.op === 'not') {
        return visit(node.child, value, depth + 1);
      }
      if (typeof node.path !== 'string' || node.path.length === 0) return false;
      const segments = node.path.split('.');
      if (node.op === 'any' || node.op === 'all' || node.op === 'none') {
        if (checkPath(value, segments)) return true;
        let arr: unknown = value;
        for (const seg of segments) {
          arr = object(arr) ? arr[seg] : undefined;
        }
        if (!Array.isArray(arr)) return true;
        return arr.some(item => visit(node.where, item, depth + 1));
      }
      return checkPath(value, segments);
    };
    return visit(filter, payload, 0);
  };
  const pollSourceSignature = (trigger: ObjectValue, definition: unknown): string | null => {
    const src = object(trigger.source) ? trigger.source : null;
    const usesConnect = src !== null && src.kind === 'connect_tool';
    try {
      return canonicalizeJson({
        source: trigger.source ?? null,
        url: trigger.url ?? null,
        tool: trigger.tool ?? null,
        itemsPath: trigger.itemsPath ?? null,
        cursorPath: trigger.cursorPath ?? null,
        dedupeKeyPath: trigger.dedupeKeyPath ?? null,
        ...(usesConnect ? { connectProfileSlug: connectProfileSlugOf(definition) } : {}),
      });
    } catch {
      return null;
    }
  };
  const collectOutgoingEdgeNodeIds = (definition: unknown): Set<string> => {
    const out = new Set<string>();
    const visit = (rawNodes: unknown, rawEdges: unknown, depth: number): void => {
      if (depth > 16) return;
      const nodes = Array.isArray(rawNodes) ? rawNodes.filter(object) : [];
      const edges = Array.isArray(rawEdges) ? rawEdges.filter(object) : [];
      for (const edge of edges) {
        if (typeof edge.from === 'string') out.add(edge.from);
      }
      for (const node of nodes) {
        if (node.type !== 'for_each') continue;
        if (Array.isArray(node.body)) {
          const bodyNodes = node.body.filter(object);
          for (let i = 0; i + 1 < bodyNodes.length; i++) {
            if (typeof bodyNodes[i]!.id === 'string') out.add(bodyNodes[i]!.id as string);
          }
          visit(bodyNodes, [], depth + 1);
        } else if (object(node.body) && Array.isArray(node.body.nodes)) {
          const bodyNodes = node.body.nodes.filter(object);
          const bodyEdges = Array.isArray(node.body.edges) ? node.body.edges : [];
          if (bodyEdges.length === 0) {
            for (let i = 0; i + 1 < bodyNodes.length; i++) {
              if (typeof bodyNodes[i]!.id === 'string') out.add(bodyNodes[i]!.id as string);
            }
          }
          visit(bodyNodes, bodyEdges, depth + 1);
        }
      }
    };
    if (object(definition)) visit(definition.nodes, definition.edges, 0);
    return out;
  };
  const readTargetSignature = (node: ObjectValue): string | null => {
    const type = typeof node.type === 'string' ? node.type : '';
    if (!SHADOW_CONNECT_READ_TYPES.has(type) && type !== 'http_request' && !isScopedDedupeNode(node)) return null;
    const picked: ObjectValue = {};
    for (const [key, value] of Object.entries(node)) {
      if (SHADOW_COSMETIC_NODE_KEYS.has(key) || value === undefined) continue;
      picked[key] = key === 'method' && typeof value === 'string' ? value.toUpperCase() : value;
    }
    try {
      return canonicalizeJson(picked);
    } catch {
      return null;
    }
  };
  const readTargetsEquivalent = (historical: ObjectValue, candidate: ObjectValue): boolean => {
    if (historical.type !== candidate.type) return false;
    const a = readTargetSignature(historical);
    const b = readTargetSignature(candidate);
    return a !== null && b !== null && a === b;
  };
  const collectLoopBodyNodeIds = (definition: unknown): Set<string> => {
    const out = new Set<string>();
    if (!object(definition)) return out;
    const nodes = Array.isArray(definition.nodes) ? definition.nodes.filter(object) : [];
    const edges = Array.isArray(definition.edges) ? definition.edges.filter(object) : [];
    for (const node of nodes) {
      if (node.type !== 'for_each' || typeof node.id !== 'string') continue;
      const inlineBody = Array.isArray(node.body) ? node.body : object(node.body) && Array.isArray(node.body.nodes) ? node.body.nodes : null;
      if (inlineBody) {
        for (const scoped of collectScopedFlowNodes({ nodes: inlineBody })) out.add(String(scoped.node.id));
        continue;
      }
      const queue = edges
        .filter(edge => edge.from === node.id && (edge.port === 'item' || edge.port === 'body') && typeof edge.to === 'string')
        .map(edge => edge.to as string);
      const seen = new Set<string>(queue);
      while (queue.length > 0) {
        const current = queue.pop()!;
        for (const edge of edges) {
          if (edge.from === current && typeof edge.to === 'string' && edge.to !== node.id && !seen.has(edge.to)) {
            seen.add(edge.to);
            queue.push(edge.to);
          }
        }
      }
      for (const id of seen) out.add(id);
    }
    return out;
  };
  type ShadowRewrite = { flow: (definition: ObjectValue) => ObjectValue; node: (node: ObjectValue) => ObjectValue };
  const omitKeys = (value: ObjectValue, keys: ReadonlySet<string>): ObjectValue => {
    const out: ObjectValue = {};
    for (const [key, inner] of Object.entries(value)) if (!keys.has(key)) out[key] = inner;
    return out;
  };
  const rewriteShadowNode = (value: unknown, rewrite: ShadowRewrite): unknown => {
    if (!object(value)) return value;
    const next = rewrite.node(value);
    if (next.type === 'subflow' && object(next.definition)) next.definition = rewriteShadowFlow(next.definition, rewrite);
    if (next.type === 'for_each') {
      if (Array.isArray(next.body)) next.body = next.body.map(inner => rewriteShadowNode(inner, rewrite));
      else if (object(next.body) && Array.isArray(next.body.nodes)) next.body = { ...next.body, nodes: next.body.nodes.map(inner => rewriteShadowNode(inner, rewrite)) };
    }
    return next;
  };
  const rewriteShadowFlow = (value: unknown, rewrite: ShadowRewrite): unknown => {
    if (!object(value)) return value;
    const next = rewrite.flow(value);
    if (Array.isArray(next.nodes)) next.nodes = next.nodes.map(inner => rewriteShadowNode(inner, rewrite));
    return next;
  };
  const SHADOW_COSMETIC_REWRITE: ShadowRewrite = {
    flow: definition => omitKeys(definition, SHADOW_COSMETIC_FLOW_KEYS),
    node: node => omitKeys(node, SHADOW_COSMETIC_NODE_KEYS),
  };
  const SHADOW_PIN_REWRITE: ShadowRewrite = {
    flow: definition => omitKeys(definition, new Set(['pinData'])),
    node: node => ({ ...node }),
  };
  const stripShadowCosmetic = (value: unknown): unknown => rewriteShadowNode(value, SHADOW_COSMETIC_REWRITE);
  const stripPinData = (value: unknown): unknown => rewriteShadowFlow(value, SHADOW_PIN_REWRITE);
  const containsBlobRef = (value: unknown, depth = 0): boolean => {
    if (depth > 64) return true;
    if (Array.isArray(value)) return value.some(inner => containsBlobRef(inner, depth + 1));
    if (!object(value)) return false;
    if (Object.hasOwn(value, '$blobRef')) return true;
    return Object.values(value).some(inner => containsBlobRef(inner, depth + 1));
  };
  const connectProfileSlugOf = (definition: unknown): string | null =>
    object(definition) && object(definition.tenant) && typeof definition.tenant.connectProfileSlug === 'string' ? definition.tenant.connectProfileSlug : null;
  const shadowEdgesOf = (definition: unknown): ObjectValue[] =>
    object(definition) && Array.isArray(definition.edges) ? definition.edges.filter(object) : [];
  const shadowTriggerIdOf = (definition: unknown): string | null =>
    object(definition) && object(definition.trigger) && typeof definition.trigger.id === 'string' ? definition.trigger.id : null;
  const staticDedupeScopeOf = (node: ObjectValue): string | null => {
    const raw = node.scopeKey !== undefined && node.scopeKey !== null ? node.scopeKey : node.scope;
    return typeof raw === 'string' ? raw : null;
  };
  type ScopedDedupeEntry = {
    readonly scopedId: string;
    readonly topLevelOwnerId: string;
    readonly staticScope: string | null;
    readonly strippedCanonical: string;
  };
  type ShadowDefinitionIndex = {
    readonly definition: ObjectValue;
    readonly nodes: Map<string, ObjectValue>;
    readonly triggerId: string | null;
    readonly incoming: Map<string, ObjectValue[]>;
    readonly outgoing: Map<string, ObjectValue[]>;
    readonly edgeCanonical: Map<ObjectValue, string>;
    readonly strippedCanonicalById: Map<string, string>;
    readonly referencedStepIdsById: Map<string, readonly string[]>;
    readonly connectBoundIds: Set<string>;
    readonly scopedDedupes: readonly ScopedDedupeEntry[];
    readonly baseSignatureCache: Map<string, string | null>;
    readonly fullSignatureCache: Map<string, string | null>;
  };
  const STEP_REF_DOT_RE = /\bsteps\.([A-Za-z0-9_-]+)/g;
  const STEP_REF_BRACKET_RE = /\bsteps\[['"]([A-Za-z0-9_-]+)['"]\]/g;
  const STEP_REF_EXPR_KEYS = new Set([
    '$expr',
    'path',
    'items',
    'field',
    'key',
    'keyExpr',
    'source',
    'input',
    'left',
    'right',
    'valuePath',
    'expression',
    'idempotencyKey',
  ]);
  const collectReferencedStepIds = (
    value: unknown,
    knownNodeIds: ReadonlySet<string>,
    out: Set<string>,
    inExprContext = false,
    depth = 0,
  ): void => {
    if (depth > 32 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      if (!value.includes('steps')) return;
      for (const re of [STEP_REF_DOT_RE, STEP_REF_BRACKET_RE]) {
        re.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = re.exec(value)) !== null) {
          const id = match[1];
          if (id && (inExprContext || knownNodeIds.has(id))) out.add(id);
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collectReferencedStepIds(item, knownNodeIds, out, inExprContext, depth + 1);
      return;
    }
    if (object(value)) {
      for (const [k, v] of Object.entries(value)) {
        if (depth === 0 && (k === 'id' || k === 'type')) continue;
        collectReferencedStepIds(v, knownNodeIds, out, inExprContext || STEP_REF_EXPR_KEYS.has(k), depth + 1);
      }
    }
  };
  const shadowDefIndexCache = new WeakMap<ObjectValue, ShadowDefinitionIndex>();
  const getShadowDefinitionIndex = (definition: unknown): ShadowDefinitionIndex | null => {
    if (!object(definition)) return null;
    const cached = shadowDefIndexCache.get(definition);
    if (cached) return cached;
    const nodes = collectFlowDefinitionNodes(definition);
    const scopedEntries = collectScopedFlowNodes(definition);
    const knownNodeIds = new Set<string>(nodes.keys());
    for (const entry of scopedEntries) {
      if (entry.ancestors.length > 0 && entry.ancestors.every(a => a.type === 'for_each') && typeof entry.node.id === 'string') {
        knownNodeIds.add(entry.node.id);
      }
    }
    const triggerId = shadowTriggerIdOf(definition);
    const incoming = new Map<string, ObjectValue[]>();
    const outgoing = new Map<string, ObjectValue[]>();
    const edgeCanonical = new Map<ObjectValue, string>();
    for (const edge of shadowEdgesOf(definition)) {
      if (typeof edge.to === 'string') {
        const list = incoming.get(edge.to) ?? [];
        list.push(edge);
        incoming.set(edge.to, list);
      }
      if (typeof edge.from === 'string') {
        const list = outgoing.get(edge.from) ?? [];
        list.push(edge);
        outgoing.set(edge.from, list);
      }
      try {
        edgeCanonical.set(edge, canonicalizeJson(edge));
      } catch {
        return null;
      }
    }
    const strippedCanonicalById = new Map<string, string>();
    const referencedStepIdsById = new Map<string, readonly string[]>();
    const connectBoundIds = new Set<string>();
    const isConnectBoundNode = (node: ObjectValue | undefined): boolean => {
      if (!node) return false;
      if (typeof node.type === 'string' && SHADOW_CONNECT_BOUND_TYPES.has(node.type)) return true;
      if (node.type === 'for_each') {
        const inlineBody = Array.isArray(node.body)
          ? node.body
          : object(node.body) && Array.isArray(node.body.nodes)
            ? node.body.nodes
            : null;
        if (
          inlineBody &&
          collectScopedFlowNodes({ nodes: inlineBody }).some(
            entry => typeof entry.node.type === 'string' && SHADOW_CONNECT_BOUND_TYPES.has(entry.node.type),
          )
        ) {
          return true;
        }
      }
      if (node.type === 'subflow' && object(node.definition)) {
        if (
          collectScopedFlowNodes(node.definition).some(
            entry => typeof entry.node.type === 'string' && SHADOW_CONNECT_BOUND_TYPES.has(entry.node.type),
          )
        ) {
          return true;
        }
      }
      return false;
    };
    try {
      if (triggerId !== null) {
        const strippedTrigger = stripShadowCosmetic({ ...(object(definition.trigger) ? definition.trigger : {}), id: triggerId });
        strippedCanonicalById.set(triggerId, canonicalizeJson(strippedTrigger));
      }
      for (const [id, node] of nodes.entries()) {
        const strippedNode = stripShadowCosmetic(node);
        strippedCanonicalById.set(id, canonicalizeJson(strippedNode));
        const refs = new Set<string>();
        collectReferencedStepIds(strippedNode, knownNodeIds, refs);
        refs.delete(id);
        if (refs.size > 0) referencedStepIdsById.set(id, [...refs].sort());
        if (isConnectBoundNode(node)) connectBoundIds.add(id);
      }
      for (const entry of scopedEntries) {
        if (entry.ancestors.length === 0 || !entry.ancestors.every(a => a.type === 'for_each')) continue;
        if (typeof entry.node.id !== 'string' || strippedCanonicalById.has(entry.node.id)) continue;
        const id = entry.node.id;
        const strippedNode = stripShadowCosmetic(entry.node);
        strippedCanonicalById.set(id, canonicalizeJson(strippedNode));
        const refs = new Set<string>();
        collectReferencedStepIds(strippedNode, knownNodeIds, refs);
        const parentLoop = entry.ancestors[entry.ancestors.length - 1];
        if (parentLoop && typeof parentLoop.id === 'string') refs.add(parentLoop.id);
        refs.delete(id);
        if (refs.size > 0) referencedStepIdsById.set(id, [...refs].sort());
        if (isConnectBoundNode(entry.node)) connectBoundIds.add(id);
      }
    } catch {
      return null;
    }
    const scopedDedupes: ScopedDedupeEntry[] = [];
    for (const entry of scopedEntries) {
      if (!isScopedDedupeNode(entry.node)) continue;
      const topOwner = entry.ancestors.length > 0 && typeof entry.ancestors[0]?.id === 'string'
        ? (entry.ancestors[0].id as string)
        : String(entry.node.id);
      try {
        scopedDedupes.push({
          scopedId: entry.scopedId,
          topLevelOwnerId: topOwner,
          staticScope: staticDedupeScopeOf(entry.node),
          strippedCanonical: canonicalizeJson(stripShadowCosmetic(entry.node)),
        });
      } catch {
        return null;
      }
    }
    scopedDedupes.sort((a, b) => (a.scopedId < b.scopedId ? -1 : a.scopedId > b.scopedId ? 1 : 0));
    const built: ShadowDefinitionIndex = {
      definition,
      nodes,
      triggerId,
      incoming,
      outgoing,
      edgeCanonical,
      strippedCanonicalById,
      referencedStepIdsById,
      connectBoundIds,
      scopedDedupes,
      baseSignatureCache: new Map(),
      fullSignatureCache: new Map(),
    };
    shadowDefIndexCache.set(definition, built);
    return built;
  };
  const baseUpstreamSignature = (index: ShadowDefinitionIndex, nodeId: string): string | null => {
    if (index.baseSignatureCache.has(nodeId)) return index.baseSignatureCache.get(nodeId) ?? null;
    const seen = new Set<string>();
    const expanded = new Set<string>();
    const usedEdges = new Set<string>();
    const recordEdge = (edge: ObjectValue): void => {
      const encoded = index.edgeCanonical.get(edge);
      if (encoded !== undefined) usedEdges.add(encoded);
    };
    const queue = [nodeId];
    try {
      while (queue.length > 0) {
        const current = queue.pop()!;
        if (expanded.has(current)) continue;
        expanded.add(current);
        for (const edge of index.incoming.get(current) ?? []) {
          recordEdge(edge);
          if (typeof edge.from === 'string' && !seen.has(edge.from)) {
            seen.add(edge.from);
            queue.push(edge.from);
          }
        }
        for (const refId of index.referencedStepIdsById.get(current) ?? []) {
          if (refId !== current && !seen.has(refId)) {
            seen.add(refId);
            queue.push(refId);
          }
        }
        if (index.nodes.get(current)?.type === 'for_each') {
          const loopQueue: string[] = [];
          for (const outEdge of index.outgoing.get(current) ?? []) {
            if (outEdge.port !== 'item' && outEdge.port !== 'body') continue;
            recordEdge(outEdge);
            if (typeof outEdge.to === 'string' && !seen.has(outEdge.to)) {
              seen.add(outEdge.to);
              loopQueue.push(outEdge.to);
            }
          }
          while (loopQueue.length > 0) {
            const bodyId = loopQueue.pop()!;
            queue.push(bodyId);
            for (const bodyEdge of index.outgoing.get(bodyId) ?? []) {
              recordEdge(bodyEdge);
              if (typeof bodyEdge.to === 'string' && bodyEdge.to !== current && !seen.has(bodyEdge.to)) {
                seen.add(bodyEdge.to);
                loopQueue.push(bodyEdge.to);
              }
            }
          }
        }
      }
      if (index.triggerId !== null) seen.add(index.triggerId);
      const usesConnectProfile =
        index.connectBoundIds.has(nodeId) || [...seen].some(id => index.connectBoundIds.has(id));
      const ancestors = [...seen].sort().map(id => index.strippedCanonicalById.get(id) ?? canonicalizeJson({ id, missing: true }));
      const sig = canonicalizeJson({
        ancestors,
        edges: [...usedEdges].sort(),
        vars: index.definition.vars ?? null,
        ...(usesConnectProfile ? { connectProfileSlug: connectProfileSlugOf(index.definition) } : {}),
      });
      index.baseSignatureCache.set(nodeId, sig);
      return sig;
    } catch {
      index.baseSignatureCache.set(nodeId, null);
      return null;
    }
  };
  const upstreamSignature = (definition: unknown, nodeId: string): string | null => {
    const index = getShadowDefinitionIndex(definition);
    if (!index) return null;
    if (index.fullSignatureCache.has(nodeId)) return index.fullSignatureCache.get(nodeId) ?? null;
    const base = baseUpstreamSignature(index, nodeId);
    if (base === null) {
      index.fullSignatureCache.set(nodeId, null);
      return null;
    }
    const targetNode = index.nodes.get(nodeId);
    if (!targetNode || !isScopedDedupeNode(targetNode)) {
      index.fullSignatureCache.set(nodeId, base);
      return base;
    }
    const targetScope = staticDedupeScopeOf(targetNode);
    const interacting = index.scopedDedupes
      .filter(entry => targetScope === null || entry.staticScope === null || entry.staticScope === targetScope)
      .map(entry => ({
        scopedId: entry.scopedId,
        node: entry.strippedCanonical,
        upstream: baseUpstreamSignature(index, entry.topLevelOwnerId),
      }));
    try {
      const full = canonicalizeJson({ base, interactingDedupes: interacting });
      index.fullSignatureCache.set(nodeId, full);
      return full;
    } catch {
      index.fullSignatureCache.set(nodeId, null);
      return null;
    }
  };
  const shadowReadInputsUnchanged = (historical: ObjectValue, candidate: ObjectValue, historicalDefinition: unknown, candidateDefinition: unknown): boolean => {
    if (typeof candidate.id !== 'string') return false;
    if (typeof candidate.type === 'string' && SHADOW_CONNECT_READ_TYPES.has(candidate.type) && connectProfileSlugOf(historicalDefinition) !== connectProfileSlugOf(candidateDefinition)) return false;
    const a = upstreamSignature(historicalDefinition, candidate.id);
    const b = upstreamSignature(candidateDefinition, candidate.id);
    return a !== null && b !== null && a === b && historical.id === candidate.id;
  };
  const topologicalRanks = (definition: unknown): Map<string, number> => {
    const ranks = new Map<string, number>();
    const triggerId = shadowTriggerIdOf(definition);
    if (triggerId === null) return ranks;
    const edges = shadowEdgesOf(definition).filter(edge => typeof edge.from === 'string' && typeof edge.to === 'string') as Array<{ from: string; to: string }>;
    const reachable = new Set<string>([triggerId]);
    const frontier = [triggerId];
    while (frontier.length > 0) {
      const current = frontier.pop()!;
      for (const edge of edges) {
        if (edge.from === current && !reachable.has(edge.to)) {
          reachable.add(edge.to);
          frontier.push(edge.to);
        }
      }
    }
    const indegree = new Map<string, number>([...reachable].map(id => [id, 0]));
    const scoped = edges.filter(edge => reachable.has(edge.from) && reachable.has(edge.to));
    for (const edge of scoped) indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
    const ready = [...reachable].filter(id => (indegree.get(id) ?? 0) === 0).sort();
    while (ready.length > 0) {
      const current = ready.shift()!;
      ranks.set(current, ranks.size);
      for (const edge of scoped) {
        if (edge.from !== current) continue;
        const remaining = (indegree.get(edge.to) ?? 0) - 1;
        indegree.set(edge.to, remaining);
        if (remaining === 0) {
          ready.push(edge.to);
          ready.sort();
        }
      }
    }
    return ranks;
  };
  type ShadowSubflowWrite = { node: ObjectValue; scopedId: string };
  type ShadowSubflowInspection = { writes: ShadowSubflowWrite[]; unknown: boolean };
  type ShadowSubflowBudget = { visitedNodes: number; maxNodes: number; emittedWrites: number; maxWrites: number; exceeded: boolean };
  const newShadowSubflowBudget = (): ShadowSubflowBudget => ({ visitedNodes: 0, maxNodes: 500, emittedWrites: 0, maxWrites: 100, exceeded: false });
  const inspectShadowSubflow = (
    node: ObjectValue,
    resolved: Record<string, ObjectValue>,
    depth: number,
    trail: readonly string[],
    budget: ShadowSubflowBudget,
  ): ShadowSubflowInspection => {
    if (budget.exceeded) return { writes: [], unknown: true };
    if (depth > SHADOW_SUBFLOW_MAX_DEPTH) return { writes: [], unknown: true };
    let definition: unknown = object(node.definition) ? node.definition : null;
    let nextTrail = trail;
    if (!definition) {
      const ref = resolveExternalSubflowPin(node);
      if (!ref || trail.includes(ref.pin)) return { writes: [], unknown: true };
      definition = Object.hasOwn(resolved, ref.pin) ? resolved[ref.pin] : null;
      nextTrail = [...trail, ref.pin];
    }
    if (!object(definition)) return { writes: [], unknown: true };
    const writes: ShadowSubflowWrite[] = [];
    let unknown = false;
    for (const { scopedId, node: inner } of collectScopedFlowNodes(definition)) {
      if (++budget.visitedNodes > budget.maxNodes) {
        budget.exceeded = true;
        return { writes, unknown: true };
      }
      if (inner.type === 'subflow' && !object(inner.definition)) {
        const nested = inspectShadowSubflow(inner, resolved, depth + 1, nextTrail, budget);
        writes.push(...nested.writes.map(write => ({ node: write.node, scopedId: `${scopedId}/${write.scopedId}` })));
        unknown = unknown || nested.unknown;
        if (budget.exceeded) return { writes, unknown: true };
        continue;
      }
      if (shadowSideEffectOf(inner) !== null) {
        if (++budget.emittedWrites > budget.maxWrites) {
          budget.exceeded = true;
          return { writes, unknown: true };
        }
        writes.push({ node: inner, scopedId });
      }
    }
    return { writes, unknown };
  };
  const workerOutputDigestMatches = (output: unknown, recorded: string): boolean => {
    try {
      return canonicalDigest('archway.flows.output.v1', output) === recorded.trim().toLowerCase().replace(/^sha256:/, '');
    } catch {
      return false;
    }
  };
  const parallelBranchEdgesOf = (node: ObjectValue, edges: readonly ObjectValue[]): ObjectValue[] => {
    const routesErrors = object(node.onError) && node.onError.strategy === 'route';
    const outgoing = edges.filter(edge => edge.from === node.id && typeof edge.to === 'string' && !(routesErrors && edge.port === 'error'));
    if (Array.isArray(node.branches)) {
      const names = new Set(
        node.branches
          .map(entry =>
            typeof entry === 'string'
              ? entry
              : object(entry) && typeof entry.name === 'string'
                ? entry.name
                : object(entry) && typeof entry.port === 'string'
                  ? entry.port
                  : null,
          )
          .filter((name): name is string => name !== null),
      );
      return outgoing.filter(edge => typeof edge.port === 'string' && names.has(edge.port));
    }
    const branchPrefixed = outgoing.filter(edge => typeof edge.port === 'string' && edge.port.startsWith('branch_') && edge.port.length > 'branch_'.length);
    return branchPrefixed.length > 0 ? branchPrefixed : outgoing.filter(edge => edge.port === 'out');
  };
  const findParallelMergeId = (parallelNode: ObjectValue, nodes: ReadonlyMap<string, ObjectValue>, edges: readonly ObjectValue[]): string | null => {
    const branchEdges = parallelBranchEdgesOf(parallelNode, edges);
    const targets = [...new Set(branchEdges.map(edge => edge.to as string))];
    if (targets.length < 2) return null;
    const outgoing = new Map<string, string[]>();
    for (const edge of edges) {
      if (typeof edge.from !== 'string' || typeof edge.to !== 'string') continue;
      const src = nodes.get(edge.from);
      if (src?.type === 'for_each' && (edge.port === 'item' || edge.port === 'body')) continue;
      const list = outgoing.get(edge.from) ?? [];
      list.push(edge.to);
      outgoing.set(edge.from, list);
    }
    const subNodes = new Set<string>(targets);
    const queue = [...targets];
    while (queue.length > 0) {
      const current = queue.pop()!;
      for (const next of outgoing.get(current) ?? []) {
        if (!subNodes.has(next)) {
          subNodes.add(next);
          queue.push(next);
        }
      }
    }
    const indegree = new Map<string, number>([...subNodes].map(id => [id, 0]));
    for (const from of subNodes) {
      for (const to of outgoing.get(from) ?? []) {
        if (subNodes.has(to)) indegree.set(to, (indegree.get(to) ?? 0) + 1);
      }
    }
    const ready = [...subNodes].filter(id => (indegree.get(id) ?? 0) === 0).sort();
    const ordered: string[] = [];
    while (ready.length > 0) {
      const current = ready.shift()!;
      ordered.push(current);
      for (const to of outgoing.get(current) ?? []) {
        if (!subNodes.has(to)) continue;
        const remaining = (indegree.get(to) ?? 0) - 1;
        indegree.set(to, remaining);
        if (remaining === 0) {
          ready.push(to);
          ready.sort();
        }
      }
    }
    const reachableFrom = new Map<string, Set<string>>();
    for (const target of targets) reachableFrom.set(target, new Set([target]));
    for (const candidateId of ordered) {
      const sources = reachableFrom.get(candidateId);
      if (!sources) continue;
      reachableFrom.delete(candidateId);
      if (sources.size === targets.length && nodes.get(candidateId)?.type === 'merge') return candidateId;
      for (const next of outgoing.get(candidateId) ?? []) {
        const nextSources = reachableFrom.get(next) ?? new Set<string>();
        for (const source of sources) nextSources.add(source);
        reachableFrom.set(next, nextSources);
      }
    }
    return null;
  };
  type ShadowScopeGraph = { nodes: Map<string, ObjectValue>; edges: ObjectValue[] };
  const collectShadowScopeGraphs = (definition: unknown): Map<string, ShadowScopeGraph> => {
    const byParallelId = new Map<string, ShadowScopeGraph>();
    const visitScope = (rawNodes: unknown, rawEdges: unknown, depth: number): void => {
      if (depth > 16 || !Array.isArray(rawNodes)) return;
      const nodes = new Map<string, ObjectValue>();
      for (const item of rawNodes) {
        if (object(item) && typeof item.id === 'string' && !nodes.has(item.id)) nodes.set(item.id, item);
      }
      const edges = Array.isArray(rawEdges) ? rawEdges.filter(object) : [];
      const scope: ShadowScopeGraph = { nodes, edges };
      for (const node of nodes.values()) {
        if (node.type === 'parallel' && typeof node.id === 'string' && !byParallelId.has(node.id)) {
          byParallelId.set(node.id, scope);
        }
        if (node.type === 'for_each' && object(node.body) && Array.isArray(node.body.nodes)) {
          visitScope(node.body.nodes, node.body.edges, depth + 1);
        }
      }
    };
    if (object(definition)) visitScope(definition.nodes, definition.edges, 0);
    return byParallelId;
  };
  const safeShadowCode = (value: unknown): string =>
    typeof value === 'string' && /^[A-Za-z0-9_.: -]{1,120}$/.test(value) && scanRawSecrets(value).length === 0 && !hasMintedFlowsCredential(value) ? value : 'SIMULATION_ERROR';
  const firstOccurrenceOrder = (ids: readonly string[]): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of ids) if (!seen.has(id)) { seen.add(id); out.push(id); }
    return out;
  };
  const runShadowReplayForOrg = async (identity: AuthIdentity, slug: string, request: ShadowReplayRequest) => {
    if (!canAuthor(identity)) return { kind: 'forbidden' as const };
    if (!slugPattern.test(slug)) return { kind: 'missing' as const, error: 'not_found' };
    if (request.definition && request.definition.slug !== slug) return { kind: 'invalid' as const, error: 'definition_slug_mismatch' };
    type ShadowRunRow = {
      id: string;
      workflow_id: string;
      run_id: string | null;
      flow_version_id: string;
      status: string;
      output_validation_failed: boolean | null;
      is_replay_run: boolean | null;
      is_error_handler: boolean | null;
      is_child_subflow: boolean | null;
      mcp_execution_mode: string | null;
      trigger_payload_json: unknown;
      trigger_payload_oversized: boolean | null;
      started_at: unknown;
      finished_at: unknown;
    };
    type ShadowStepRow = {
      run_record_id: string;
      node_id: string;
      attempt: number | null;
      status: string;
      output_sha256: string | null;
      output_json: unknown;
      output_truncated: boolean | null;
      budget_exhausted: boolean | null;
      output_externalized: boolean | null;
      rn: number | string;
      started_at: unknown;
      finished_at: unknown;
    };
    const loaded = await withOrgTx(deps.pool, identity.orgId, async client => {
      const flow = await client.query<{ id: string; slug: string }>('SELECT id,slug FROM fl_flows WHERE org_id=$1 AND slug=$2', [identity.orgId, slug]);
      const flowRow = flow.rows[0];
      if (!flowRow) return { kind: 'missing' as const, error: 'not_found' };
      let candidate: unknown = request.definition;
      let candidateVersionId: string | null = null;
      let candidatePublishedAt: unknown = null;
      let candidateStrictMarker = false;
      if (candidate === undefined) {
        const version = request.versionId
          ? await client.query<{ id: string; definition_json: unknown; published_at: unknown }>(
              'SELECT id,definition_json,published_at FROM fl_flow_versions WHERE org_id=$1 AND flow_id=$2 AND id=$3',
              [identity.orgId, flowRow.id, request.versionId],
            )
          : await client.query<{ id: string; definition_json: unknown; published_at: unknown }>(
              'SELECT id,definition_json,published_at FROM fl_flow_versions WHERE org_id=$1 AND flow_id=$2 ORDER BY version_num DESC LIMIT 1',
              [identity.orgId, flowRow.id],
            );
        const versionRow = version.rows[0];
        if (!versionRow) return { kind: 'missing' as const, error: request.versionId ? 'version_not_found' : 'no_version' };
        candidate = versionRow.definition_json;
        candidateVersionId = versionRow.id;
        candidatePublishedAt = versionRow.published_at ?? null;
        candidateStrictMarker = await hasStrictHttpV1Marker(client, versionRow.id);
      }
      const runLimit = request.limit ?? (request.runIds ? SHADOW_REPLAY_MAX_RUNS : 5);
      const nowSec = deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
      const runParams: unknown[] = request.runIds
        ? [identity.orgId, flowRow.id, request.runIds, runLimit, SYNC_OUTPUT_VALIDATION_NAMESPACE, nowSec, CHILD_SUBFLOW_RUN_NAMESPACE]
        : [identity.orgId, flowRow.id, runLimit, SYNC_OUTPUT_VALIDATION_NAMESPACE, nowSec, CHILD_SUBFLOW_RUN_NAMESPACE];
      const runIdFilter = request.runIds
        ? 'AND r.id = ANY($3::text[])'
        : '';
      const terminalFilter = request.runIds ? '' : "WHERE status IN ('succeeded','failed','cancelled','timed_out','start_failed')";
      const runLimitParam = request.runIds ? '$4' : '$3';
      const namespaceParam = request.runIds ? '$5' : '$4';
      const nowParam = request.runIds ? '$6' : '$5';
      const childNsParam = request.runIds ? '$7' : '$6';
      const triggerWithinBudget = `(trigger_bytes <= ${SHADOW_REPLAY_TRIGGER_MAX_BYTES} AND SUM(CASE WHEN trigger_bytes <= ${SHADOW_REPLAY_TRIGGER_MAX_BYTES} THEN trigger_bytes ELSE 0 END) OVER (ORDER BY started_at DESC, id DESC) <= ${SHADOW_REPLAY_AGGREGATE_TRIGGER_BUDGET_BYTES})`;
      const runs = await client.query<ShadowRunRow>(
        `WITH masked AS (
           SELECT r.id,r.workflow_id,r.run_id,r.flow_version_id,r.started_at,r.finished_at,r.trigger_payload_json,
                  CASE
                    WHEN r.status = 'succeeded' AND k.value_json IS NOT NULL THEN
                      CASE
                        WHEN k.value_json->>'rejected' = 'true' THEN 'failed'
                        WHEN COALESCE((k.value_json->>'lease_until')::double precision, 0) > ${nowParam}::double precision THEN 'running'
                        ELSE 'failed'
                      END
                    ELSE r.status
                  END AS status,
                  CASE
                    WHEN r.status = 'failed' AND r.error_summary IN ('output_rejected', 'output_validation_incomplete') THEN TRUE
                    WHEN r.status = 'succeeded' AND k.value_json IS NOT NULL THEN
                      CASE
                        WHEN k.value_json->>'rejected' = 'true' THEN TRUE
                        WHEN COALESCE((k.value_json->>'lease_until')::double precision, 0) > ${nowParam}::double precision THEN FALSE
                        ELSE TRUE
                      END
                    ELSE FALSE
                  END AS output_validation_failed,
                  EXISTS (
                    SELECT 1 FROM fl_audit_log a
                    WHERE a.org_id = r.org_id
                      AND a.action = 'run.replayed'
                      AND a.resource_type = 'run'
                      AND a.resource_id = r.id
                  ) AS is_replay_run,
                  COALESCE(r.is_error_handler, FALSE) AS is_error_handler,
                  (
                    EXISTS (
                      SELECT 1 FROM fl_state_kv ck
                      WHERE ck.org_id = r.org_id
                        AND ck.namespace = ${childNsParam}
                        AND ck.key = r.id
                    )
                    OR (
                      right(r.workflow_id, 8) = ':subflow'
                      AND r.trigger_event_id IS NOT NULL
                      AND EXISTS (
                        SELECT 1 FROM fl_runs p
                        WHERE p.org_id = r.org_id
                          AND p.id = r.trigger_event_id
                          AND starts_with(r.workflow_id, p.workflow_id || ':')
                      )
                    )
                  ) AS is_child_subflow
           FROM fl_runs r
           LEFT JOIN fl_state_kv k ON k.org_id = r.org_id AND k.namespace = ${namespaceParam} AND k.key = r.id
           WHERE r.org_id=$1 AND r.flow_id=$2 AND NOT COALESCE(r.is_embedded_child, FALSE) ${runIdFilter}
         ), picked AS (
           SELECT id,workflow_id,run_id,flow_version_id,status,output_validation_failed,is_replay_run,is_error_handler,is_child_subflow,started_at,finished_at,trigger_payload_json,
                  COALESCE(octet_length(trigger_payload_json::text),0) AS trigger_bytes
           FROM masked
           ${terminalFilter}
           ORDER BY started_at DESC, id DESC LIMIT ${runLimitParam}
         )
         SELECT id,workflow_id,run_id,flow_version_id,status,output_validation_failed,is_replay_run,is_error_handler,is_child_subflow,started_at,finished_at,
                (
                  SELECT a.metadata_json->>'mode'
                  FROM fl_audit_log a
                  WHERE a.org_id = $1
                    AND a.action = 'run.triggered_by_agent'
                    AND a.resource_type = 'run'
                    AND a.resource_id = picked.id
                  ORDER BY a.created_at DESC, a.id DESC
                  LIMIT 1
                ) AS mcp_execution_mode,
                CASE WHEN ${triggerWithinBudget} THEN trigger_payload_json END AS trigger_payload_json,
                NOT ${triggerWithinBudget} AS trigger_payload_oversized
         FROM picked ORDER BY started_at DESC, id DESC`,
        runParams,
      );
      const runRows = runs.rows.slice(0, SHADOW_REPLAY_MAX_RUNS);
      const runIdsLoaded = runRows.map(row => row.id);
      const versionIds = [...new Set(runRows.map(row => row.flow_version_id))];
      const versions = versionIds.length === 0
        ? { rows: [] as Array<{ id: string; definition_json: unknown }> }
        : await client.query<{ id: string; definition_json: unknown }>(
            'SELECT id,definition_json FROM fl_flow_versions WHERE org_id=$1 AND flow_id=$2 AND id = ANY($3::text[])',
            [identity.orgId, flowRow.id, versionIds],
          );
      const steps = runRows.length === 0
        ? { rows: [] as ShadowStepRow[] }
        : await client.query<ShadowStepRow>(
            `WITH windowed AS (
               SELECT id,run_record_id,
                      ROW_NUMBER() OVER (PARTITION BY run_record_id ORDER BY started_at ASC NULLS LAST, id ASC) AS rn
               FROM fl_run_steps WHERE org_id=$1 AND run_record_id = ANY($2::text[])
             ), bounded AS (
               SELECT s.id,s.run_record_id,s.node_id,s.attempt,s.status,s.output_sha256,s.started_at,s.finished_at,s.output_json,
                      (s.output_blob_ref IS NOT NULL) AS output_externalized,w.rn,
                      CASE WHEN s.output_json IS NULL THEN 0 ELSE octet_length(s.output_json::text) END AS out_bytes
               FROM windowed w JOIN fl_run_steps s ON s.id = w.id
               WHERE w.rn <= $3
             ), per_run AS (
               SELECT bounded.*,
                      (out_bytes <= $4 AND SUM(CASE WHEN out_bytes <= $4 THEN out_bytes ELSE 0 END) OVER (PARTITION BY run_record_id ORDER BY rn) <= $5) AS run_admitted
               FROM bounded
             ), sized AS (
               SELECT per_run.*,
                      SUM(CASE WHEN run_admitted THEN out_bytes ELSE 0 END) OVER (ORDER BY run_record_id, rn) AS all_cum
               FROM per_run
             )
             SELECT run_record_id,node_id,attempt,status,output_sha256,started_at,finished_at,rn,output_externalized,
                    CASE WHEN run_admitted AND all_cum <= $6 THEN output_json END AS output_json,
                    (output_json IS NOT NULL AND out_bytes > $4) AS output_truncated,
                    (output_json IS NOT NULL AND out_bytes <= $4 AND NOT (run_admitted AND all_cum <= $6)) AS budget_exhausted
             FROM sized ORDER BY run_record_id, rn`,
            [
              identity.orgId,
              runIdsLoaded,
              SHADOW_REPLAY_MAX_STEPS_PER_RUN + 1,
              SHADOW_REPLAY_OUTPUT_MAX_BYTES,
              SHADOW_REPLAY_RUN_OUTPUT_BUDGET_BYTES,
              SHADOW_REPLAY_AGGREGATE_OUTPUT_BUDGET_BYTES,
            ],
          );
      const historicalDefinitions = new Map<string, unknown>(versions.rows.map(row => [row.id, row.definition_json]));
      return {
        kind: 'ok' as const,
        flowSlug: flowRow.slug,
        candidate,
        candidateVersionId,
        candidatePublishedAt,
        candidateStrictMarker,
        runs: runRows,
        steps: steps.rows,
        historicalDefinitions,
      };
    });
    if (loaded.kind !== 'ok') return loaded;
    const candidate = loaded.candidate;
    let candidateDefinitionSha256: string;
    try {
      candidateDefinitionSha256 = `sha256:${sha256Hex(canonicalizeJson(candidate))}`;
    } catch {
      return { kind: 'invalid' as const, error: 'invalid_definition' };
    }
    const candidateNodes = collectFlowDefinitionNodes(candidate);
    const candidateLoopBodyIds = collectLoopBodyNodeIds(candidate);
    const candidateOutgoingEdgeNodeIds = collectOutgoingEdgeNodeIds(candidate);
    const executableNodeLookup = (definition: unknown): Map<string, ObjectValue> => {
      const lookup = collectFlowDefinitionNodes(definition);
      for (const { node, ancestors } of collectScopedFlowNodes(definition)) {
        if (ancestors.length > 0 && ancestors.every(ancestor => ancestor.type === 'for_each') && typeof node.id === 'string' && !lookup.has(node.id)) lookup.set(node.id, node);
      }
      return lookup;
    };
    const candidateExecutableNodes = executableNodeLookup(candidate);
    const candidateParallelScopes = collectShadowScopeGraphs(candidate);
    const simulationCandidate = stripPinData(candidate);
    let resolvedSubflows: Record<string, ObjectValue> = {};
    let subflowLoadBudgetExceeded = false;
    if (loaded.runs.length > 0 && object(candidate)) {
      try {
        const subflowLoaded = await loadBoundedShadowSubflows(identity.orgId, candidate);
        resolvedSubflows = subflowLoaded.subflows;
        subflowLoadBudgetExceeded = subflowLoaded.budgetExceeded;
      } catch {
        resolvedSubflows = {};
      }
    }
    const candidateStrictHttpV1 = !object(candidate)
      ? true
      : loaded.candidateVersionId !== null
        ? resolveStrictHttpV1(candidate, resolvedSubflows, loaded.candidatePublishedAt, loaded.candidateStrictMarker)
        : strictHttpActivation || definitionRequiresV2Bridge(candidate, resolvedSubflows);
    const simulationValidator =
      !candidateStrictHttpV1 || loaded.candidateVersionId !== null
        ? new PureTsFlowValidator({
            strict: true,
            ...(loaded.candidateVersionId !== null ? { allowLegacyPatterns: true } : {}),
            ...(!candidateStrictHttpV1 ? { legacyHttpCompat: true } : {}),
          })
        : undefined;
    const stepsByRun = new Map<string, ShadowStepRow[]>();
    for (const step of loaded.steps) {
      const list = stepsByRun.get(step.run_record_id) ?? [];
      list.push(step);
      stepsByRun.set(step.run_record_id, list);
    }
    let zeroExternalWritesVerified = true;
    const results: Record<string, unknown>[] = [];
    for (const run of loaded.runs) {
      const runSteps = stepsByRun.get(run.id) ?? [];
      const overflowed = runSteps.some(step => Number(step.rn) > SHADOW_REPLAY_MAX_STEPS_PER_RUN);
      const budgetExhausted = runSteps.some(step => step.budget_exhausted === true);
      const incompleteHistory = overflowed || budgetExhausted;
      const inconclusiveReasons: string[] = [];
      if (overflowed) {
        inconclusiveReasons.push('HISTORY_STEP_LIMIT_EXCEEDED');
        inconclusiveReasons.push('HISTORY_TRUNCATED');
      }
      if (budgetExhausted) inconclusiveReasons.push('HISTORY_BYTE_BUDGET_EXCEEDED');
      const historicalDefinition = loaded.historicalDefinitions.get(run.flow_version_id);
      if (historicalDefinition === undefined) inconclusiveReasons.push('HISTORICAL_DEFINITION_UNAVAILABLE');
      const historicalDefinitionNodes = collectFlowDefinitionNodes(historicalDefinition);
      const historicalLoopBodyIds = collectLoopBodyNodeIds(historicalDefinition);
      const historicalRanks = topologicalRanks(historicalDefinition);
      const rankOf = (nodeId: string): number => historicalRanks.get(nodeId) ?? Number.MAX_SAFE_INTEGER;
      const replayedHistorical = run.is_replay_run === true;
      if (replayedHistorical) inconclusiveReasons.push('HISTORICAL_REPLAY_RUN');
      const historicalSteps = runSteps
        .filter(step => Number(step.rn) <= SHADOW_REPLAY_MAX_STEPS_PER_RUN)
        .map(step => ({ ...step, startedIso: toIsoTimestamp(step.started_at), finishedIso: toIsoTimestamp(step.finished_at), attemptNum: Number(step.attempt ?? 1) }))
        .sort((a, b) =>
          compareTimestamps(a.startedIso, b.startedIso) ||
          rankOf(a.node_id) - rankOf(b.node_id) ||
          compareTimestamps(a.finishedIso, b.finishedIso) ||
          a.attemptNum - b.attemptNum ||
          (a.node_id < b.node_id ? -1 : a.node_id > b.node_id ? 1 : 0),
        );
      const pinData: ObjectValue = {};
      const seededReadOnlyNodes: string[] = [];
      const externalizedReadNodes = new Set<string>();
      const sanitizedReadNodes = new Set<string>();
      const latestStepByNode = new Map<string, (typeof historicalSteps)[number]>();
      for (const step of historicalSteps) {
        const prev = latestStepByNode.get(step.node_id);
        if (
          !prev ||
          step.attemptNum > prev.attemptNum ||
          (step.attemptNum === prev.attemptNum && compareTimestamps(prev.startedIso, step.startedIso) <= 0)
        ) {
          latestStepByNode.set(step.node_id, step);
        }
      }
      const evaluatedPinNodes = new Set<string>();
      if (!overflowed) {
        for (const step of historicalSteps) {
          if (evaluatedPinNodes.has(step.node_id)) continue;
          evaluatedPinNodes.add(step.node_id);
          const authoritative = latestStepByNode.get(step.node_id);
          if (!authoritative) continue;
          const node = candidateNodes.get(authoritative.node_id);
          const historicalNode = historicalDefinitionNodes.get(authoritative.node_id);
          if (!node || !historicalNode || !isPinnableShadowNode(node) || !isPinnableShadowNode(historicalNode)) continue;
          if (candidateLoopBodyIds.has(authoritative.node_id) || historicalLoopBodyIds.has(authoritative.node_id)) continue;
          if (authoritative.output_externalized === true || containsBlobRef(authoritative.output_json)) {
            externalizedReadNodes.add(authoritative.node_id);
            continue;
          }
          if (authoritative.status !== 'succeeded' || authoritative.output_truncated === true || authoritative.output_json === null || authoritative.output_json === undefined) continue;
          if (!readTargetsEquivalent(historicalNode, node)) continue;
          if (!shadowReadInputsUnchanged(historicalNode, node, historicalDefinition, candidate)) continue;
          if (typeof authoritative.output_sha256 !== 'string' || authoritative.output_sha256.trim().length === 0) continue;
          if (!workerOutputDigestMatches(authoritative.output_json, authoritative.output_sha256)) {
            sanitizedReadNodes.add(authoritative.node_id);
            continue;
          }
          if (scanRawSecrets(authoritative.output_json).length > 0 || hasMintedFlowsCredential(authoritative.output_json)) continue;
          pinData[authoritative.node_id] = authoritative.output_json;
          if (isReadOnlyShadowNode(node) && !seededReadOnlyNodes.includes(authoritative.node_id)) seededReadOnlyNodes.push(authoritative.node_id);
        }
      }
      const triggerOversized = run.trigger_payload_oversized === true;
      const nonObjectTrigger = !triggerOversized && run.trigger_payload_json !== undefined && !object(run.trigger_payload_json);
      const rawTrigger = object(run.trigger_payload_json) ? { ...run.trigger_payload_json } : {};
      if (replayedHistorical) delete rawTrigger._replayAudit;
      const triggerHasBlobRef = !triggerOversized && !nonObjectTrigger && containsBlobRef(rawTrigger);
      let simTrigger: ObjectValue = rawTrigger;
      const historicalNodes = firstOccurrenceOrder(historicalSteps.filter(step => !historicalLoopBodyIds.has(step.node_id)).map(step => step.node_id));
      let simulated: Awaited<ReturnType<typeof simulateFlowDryRun>>;
      const nonTerminalHistorical = !TERMINAL_RUN_STATUSES.has(run.status);
      const historicalTrigger = object(historicalDefinition) && object(historicalDefinition.trigger) ? historicalDefinition.trigger : null;
      const scheduledInvocationHistorical =
        typeof run.workflow_id === 'string' && run.workflow_id.startsWith('sched:');
      const historicalTriggerType = ((): string | null => {
        if (scheduledInvocationHistorical) return 'schedule';
        if (historicalTrigger && typeof historicalTrigger.type === 'string') {
          return historicalTrigger.type;
        }
        if (typeof rawTrigger.trigger === 'string') return rawTrigger.trigger;
        if (typeof rawTrigger.event_name === 'string') return 'connections_event';
        if (typeof rawTrigger.provider === 'string' && typeof rawTrigger.eventType === 'string') return 'webhook';
        if (rawTrigger.type === 'schedule') return 'schedule';
        return null;
      })();
      const childTriggerSanitized =
        run.is_child_subflow === true ||
        (historicalTrigger !== null && historicalTrigger.type === 'subflow');
      const candidateTrigger = object(candidate) && object(candidate.trigger) ? candidate.trigger : null;
      const candidateTriggerType = candidateTrigger && typeof candidateTrigger.type === 'string' ? candidateTrigger.type : null;
      let candidateMcpOutputSchema: JsonSchema | undefined;
      let triggerFilteredOut = false;
      let webhookEventTypeUnavailable = false;
      let webhookBatchItemsUnavailable = false;
      let hubspotBatchIncomplete = false;
      let webhookEnvelopeChanged = false;
      let pollSourceChangedOrUnavailable = false;
      let pollFilterInputUnavailable = false;
      let authModeChangedUnverifiable = false;
      const hubspotEntryEventType = (entry: unknown): string | null => {
        if (!object(entry)) return null;
        if (typeof entry.subscriptionType === 'string' && entry.subscriptionType.trim().length > 0) return entry.subscriptionType.trim();
        if (typeof entry.eventType === 'string' && entry.eventType.trim().length > 0) return entry.eventType.trim();
        return null;
      };
      const errorHandlerHistorical = run.is_error_handler === true;
      if (
        scheduledInvocationHistorical &&
        !errorHandlerHistorical &&
        !replayedHistorical &&
        !nonTerminalHistorical &&
        !triggerOversized &&
        !nonObjectTrigger &&
        !childTriggerSanitized &&
        !triggerHasBlobRef &&
        candidateTriggerType === 'poll'
      ) {
        triggerFilteredOut = true;
      } else if (
        triggerHasBlobRef &&
        !errorHandlerHistorical &&
        !replayedHistorical &&
        !nonTerminalHistorical &&
        !childTriggerSanitized &&
        candidateTrigger &&
        candidateTriggerType !== null
      ) {
        if (candidateTriggerType === 'webhook' && candidateTrigger.provider === 'hubspot') {
          webhookBatchItemsUnavailable = true;
        } else if (candidateTriggerType === 'poll') {
          pollSourceChangedOrUnavailable = true;
        }
      } else if (
        !scheduledInvocationHistorical &&
        !errorHandlerHistorical &&
        !replayedHistorical &&
        !nonTerminalHistorical &&
        !triggerOversized &&
        !nonObjectTrigger &&
        !childTriggerSanitized &&
        !triggerHasBlobRef &&
        candidateTrigger &&
        candidateTriggerType !== null
      ) {
        if (historicalTriggerType !== null && candidateTriggerType !== historicalTriggerType) {
          triggerFilteredOut = true;
        } else if (
          candidateTriggerType === 'connections_event' &&
          typeof candidateTrigger.eventName === 'string' &&
          rawTrigger.event_name !== candidateTrigger.eventName
        ) {
          triggerFilteredOut = true;
        } else if (candidateTriggerType === 'form') {
          const histAuthMode =
            historicalTrigger && typeof historicalTrigger.authMode === 'string'
              ? historicalTrigger.authMode
              : 'public_signed';
          const candAuthMode =
            typeof candidateTrigger.authMode === 'string' ? candidateTrigger.authMode : 'public_signed';
          if (histAuthMode !== 'authenticated' && candAuthMode === 'authenticated') {
            authModeChangedUnverifiable = true;
          } else {
            if (histAuthMode === 'authenticated' && candAuthMode !== 'authenticated') {
              const { actor: _removedActor, ...withoutActor } = simTrigger;
              simTrigger = withoutActor;
            }
            if (!object(rawTrigger.fields)) {
              triggerFilteredOut = true;
            } else {
              const checked = validateFormSubmission(candidateTrigger, rawTrigger.fields);
              if (!checked.ok) triggerFilteredOut = true;
            }
          }
        } else if (candidateTriggerType === 'chat') {
          const histAuthMode =
            historicalTrigger && typeof historicalTrigger.authMode === 'string'
              ? historicalTrigger.authMode
              : 'public_signed';
          const candAuthMode =
            typeof candidateTrigger.authMode === 'string' ? candidateTrigger.authMode : 'public_signed';
          if (histAuthMode !== 'authenticated' && candAuthMode === 'authenticated') {
            authModeChangedUnverifiable = true;
          } else {
            if (histAuthMode === 'authenticated' && candAuthMode !== 'authenticated') {
              const { actor: _removedActor, ...withoutActor } = simTrigger;
              simTrigger = withoutActor;
            }
            const maxBytes =
              typeof candidateTrigger.maxMessageBytes === 'number' && Number.isSafeInteger(candidateTrigger.maxMessageBytes)
                ? candidateTrigger.maxMessageBytes
                : DEFAULT_CHAT_MAX_MESSAGE_BYTES;
            if (
              typeof rawTrigger.message !== 'string' ||
              !rawTrigger.message.trim() ||
              Buffer.byteLength(rawTrigger.message, 'utf8') > maxBytes
            ) {
              triggerFilteredOut = true;
            }
          }
        } else if (candidateTriggerType === 'mcp_tool') {
          try {
            const mcpDescriptor = flowToMcpToolDescriptor({
              flow: candidate as FlowDefinition,
              published: true,
              enabled: true,
            });
            candidateMcpOutputSchema = mcpDescriptor.outputSchema;
            const mcpArgs = object(rawTrigger.arguments) ? rawTrigger.arguments : {};
            if (
              (typeof rawTrigger.toolName === 'string' && rawTrigger.toolName !== mcpDescriptor.name) ||
              !matchesJsonSchema(mcpArgs, mcpDescriptor.inputSchema)
            ) {
              triggerFilteredOut = true;
            }
          } catch {
            triggerFilteredOut = true;
          }
        } else if (candidateTriggerType === 'poll') {
          const histSig = historicalTrigger !== null ? pollSourceSignature(historicalTrigger, historicalDefinition) : null;
          const candSig = pollSourceSignature(candidateTrigger, candidate);
          if (
            Object.keys(rawTrigger).length === 0 ||
            containsBlobRef(rawTrigger) ||
            histSig === null ||
            candSig === null ||
            histSig !== candSig
          ) {
            pollSourceChangedOrUnavailable = true;
          }
        } else if (candidateTriggerType === 'webhook') {
          const historicalExplicitProvider =
            historicalTrigger !== null
              ? historicalTrigger.provider !== undefined
              : typeof rawTrigger.provider === 'string' && typeof rawTrigger.eventType === 'string' && object(rawTrigger.payload);
          const candidateExplicitProvider = candidateTrigger.provider !== undefined;
          if (historicalExplicitProvider !== candidateExplicitProvider) {
            webhookEnvelopeChanged = true;
          } else if (
            typeof candidateTrigger.provider === 'string' &&
            typeof rawTrigger.provider === 'string' &&
            rawTrigger.provider !== candidateTrigger.provider
          ) {
            triggerFilteredOut = true;
          } else {
            const candidateEventTypes = Array.isArray(candidateTrigger.eventTypes)
              ? candidateTrigger.eventTypes.filter((item): item is string => typeof item === 'string')
              : [];
            const historicalEventTypes =
              historicalTrigger && Array.isArray(historicalTrigger.eventTypes)
                ? historicalTrigger.eventTypes.filter((item): item is string => typeof item === 'string')
                : [];
            const isHubspotWebhook = candidateTrigger.provider === 'hubspot';
            if (isHubspotWebhook) {
              const historicalFilterNarrower =
                historicalEventTypes.length > 0 &&
                (candidateEventTypes.length === 0 || candidateEventTypes.some(eventType => !historicalEventTypes.includes(eventType)));
              if (historicalFilterNarrower) hubspotBatchIncomplete = true;
              const envelopePayload = object(rawTrigger.payload) ? rawTrigger.payload : null;
              const envelopeItems = envelopePayload ? envelopePayload.items : undefined;
              const directItems = !envelopePayload ? rawTrigger.items : undefined;
              const batchItems = Array.isArray(envelopeItems) ? envelopeItems : Array.isArray(directItems) ? directItems : null;
              const payloadBlobRef =
                (envelopePayload !== null && containsBlobRef(envelopePayload)) ||
                (envelopePayload === null && directItems !== undefined && containsBlobRef(directItems));
              if (candidateEventTypes.length > 0) {
                if (payloadBlobRef) {
                  webhookBatchItemsUnavailable = true;
                } else if (batchItems !== null) {
                  const matchedItems = batchItems.filter(entry => {
                    const entryType = hubspotEntryEventType(entry);
                    return entryType !== null && candidateEventTypes.includes(entryType);
                  });
                  if (matchedItems.length > 0) {
                    const firstMatchedType = hubspotEntryEventType(matchedItems[0]);
                    simTrigger = envelopePayload
                      ? {
                          ...rawTrigger,
                          ...(firstMatchedType ? { eventType: firstMatchedType } : {}),
                          payload: { ...envelopePayload, items: matchedItems },
                        }
                      : {
                          ...rawTrigger,
                          ...(firstMatchedType ? { eventType: firstMatchedType } : {}),
                          items: matchedItems,
                        };
                  } else if (historicalFilterNarrower) {
                    webhookBatchItemsUnavailable = true;
                  } else {
                    triggerFilteredOut = true;
                  }
                } else {
                  const singleEventType = envelopePayload
                    ? hubspotEntryEventType(envelopePayload)
                    : hubspotEntryEventType(rawTrigger);
                  if (singleEventType === null) {
                    webhookBatchItemsUnavailable = true;
                  } else if (!candidateEventTypes.includes(singleEventType)) {
                    if (historicalFilterNarrower) webhookBatchItemsUnavailable = true;
                    else triggerFilteredOut = true;
                  }
                }
              } else if (payloadBlobRef) {
                webhookBatchItemsUnavailable = true;
              }
            } else if (candidateEventTypes.length > 0) {
              let webhookEventType: string | null;
              if (candidateTrigger.provider === undefined) {
                const rawImplicitEvent = rawTrigger.type ?? rawTrigger.event_name;
                const cleanedImplicit =
                  typeof rawImplicitEvent === 'string' &&
                  rawImplicitEvent.trim().length > 0 &&
                  rawImplicitEvent.trim().length <= 128
                    ? rawImplicitEvent.trim()
                    : null;
                webhookEventType = cleanedImplicit ?? 'webhook';
              } else {
                webhookEventType =
                  typeof rawTrigger.eventType === 'string' && rawTrigger.eventType.trim().length > 0
                    ? rawTrigger.eventType.trim()
                    : null;
              }
              if (webhookEventType === null) {
                webhookEventTypeUnavailable = true;
              } else if (!candidateEventTypes.includes(webhookEventType)) {
                triggerFilteredOut = true;
              }
            }
          }
        }
        if (
          !triggerFilteredOut &&
          !authModeChangedUnverifiable &&
          !webhookEventTypeUnavailable &&
          !webhookBatchItemsUnavailable &&
          !webhookEnvelopeChanged &&
          !pollSourceChangedOrUnavailable &&
          SHADOW_FILTERED_TRIGGER_TYPES.has(candidateTriggerType) &&
          candidateTrigger.filter !== undefined
        ) {
          if (candidateTriggerType === 'poll' && pollFilterMayBeSanitized(candidateTrigger.filter, simTrigger)) {
            pollFilterInputUnavailable = true;
          } else {
            try {
              triggerFilteredOut = !evaluateFilter(candidateTrigger.filter, simTrigger);
            } catch {
              triggerFilteredOut = true;
            }
          }
        }
      }
      const simulationSkipped =
        replayedHistorical ||
        nonTerminalHistorical ||
        triggerOversized ||
        nonObjectTrigger ||
        triggerHasBlobRef ||
        childTriggerSanitized ||
        authModeChangedUnverifiable ||
        webhookEventTypeUnavailable ||
        webhookBatchItemsUnavailable ||
        webhookEnvelopeChanged ||
        pollFilterInputUnavailable;
      if (nonTerminalHistorical) inconclusiveReasons.push('NON_TERMINAL_HISTORICAL_RUN');
      if (triggerOversized) inconclusiveReasons.push('TRIGGER_PAYLOAD_TOO_LARGE');
      if (nonObjectTrigger) inconclusiveReasons.push('NON_OBJECT_TRIGGER_NOT_SIMULATED');
      if (triggerHasBlobRef) inconclusiveReasons.push('BLOB_REF_NOT_HYDRATED');
      if (childTriggerSanitized) inconclusiveReasons.push('CHILD_TRIGGER_INPUT_SANITIZED');
      if (authModeChangedUnverifiable) inconclusiveReasons.push('AUTH_MODE_CHANGED_UNVERIFIABLE');
      if (webhookEventTypeUnavailable) inconclusiveReasons.push('WEBHOOK_EVENT_TYPE_UNAVAILABLE');
      if (webhookBatchItemsUnavailable || hubspotBatchIncomplete) inconclusiveReasons.push('WEBHOOK_BATCH_ITEMS_UNAVAILABLE');
      if (webhookEnvelopeChanged) inconclusiveReasons.push('WEBHOOK_ENVELOPE_CHANGED');
      if (pollSourceChangedOrUnavailable) inconclusiveReasons.push('POLL_SOURCE_CHANGED_OR_UNAVAILABLE');
      if (pollFilterInputUnavailable) inconclusiveReasons.push('POLL_FILTER_INPUT_UNAVAILABLE');
      if (run.output_validation_failed === true) inconclusiveReasons.push('SYNC_OUTPUT_VALIDATION_NOT_SIMULATED');
      if (simulationSkipped || triggerFilteredOut) {
        simulated = { ok: true, dryRun: true, executedExternalWrites: 0, executedReadOnlyHooks: 0, finalStatus: 'succeeded', steps: [] };
      } else {
        try {
          simulated = await simulateFlowDryRun(simulationCandidate, {
            triggerPayload: simTrigger,
            pinData,
            strictKernelExpr: true,
            maxSteps: 2_000,
            maxStepOutputBytes: WORKER_OUTPUT_EXTERNALIZE_MAX_BYTES,
            maxTotalOutputBytes: SHADOW_SIM_TOTAL_OUTPUT_MAX_BYTES,
            ...(simulationValidator ? { validator: simulationValidator } : {}),
          });
        } catch {
          simulated = { ok: false, dryRun: true, executedExternalWrites: 0, executedReadOnlyHooks: 0, finalStatus: 'failed', steps: [], error: 'SIMULATION_ERROR' };
        }
      }
      let outputBudgetExceeded = false;
      if (!simulationSkipped && !triggerFilteredOut) {
        const externalizedSimNodes = new Set<string>();
        if (
          typeof simulated.error === 'string' &&
          (simulated.error.startsWith('SIMULATION_STEP_OUTPUT_TOO_LARGE:') ||
            simulated.error.startsWith('SIMULATION_TOTAL_OUTPUT_TOO_LARGE:'))
        ) {
          outputBudgetExceeded = true;
          const offendingNode = simulated.error.slice(simulated.error.indexOf(':') + 1);
          if (offendingNode.length > 0) {
            externalizedSimNodes.add(offendingNode);
            inconclusiveReasons.push(`OUTPUT_EXTERNALIZATION_NOT_SIMULATED:${offendingNode}`);
          }
        }
        for (const step of simulated.steps) {
          if (step.output === undefined || step.output === null || externalizedSimNodes.has(step.nodeId)) continue;
          let serialized: string | undefined;
          try {
            serialized = JSON.stringify(step.output);
          } catch {
            serialized = undefined;
          }
          if (typeof serialized === 'string' && Buffer.byteLength(serialized, 'utf8') > WORKER_OUTPUT_EXTERNALIZE_MAX_BYTES) {
            externalizedSimNodes.add(step.nodeId);
            inconclusiveReasons.push(`OUTPUT_EXTERNALIZATION_NOT_SIMULATED:${step.nodeId}`);
          }
        }
      }
      if (simulated.executedExternalWrites !== 0 || simulated.executedReadOnlyHooks !== 0) zeroExternalWritesVerified = false;
      const unverifiedReads = firstOccurrenceOrder(
        simulated.steps
          .filter(step => {
            const node = candidateExecutableNodes.get(step.nodeId);
            return node !== undefined && isReadOnlyShadowNode(node) && !step.usedPinData;
          })
          .map(step => step.nodeId),
      );
      for (const nodeId of unverifiedReads) {
        inconclusiveReasons.push(`UNVERIFIED_READ:${nodeId}`);
        if (externalizedReadNodes.has(nodeId)) inconclusiveReasons.push(`EXTERNALIZED_READ_OUTPUT:${nodeId}`);
        if (sanitizedReadNodes.has(nodeId)) inconclusiveReasons.push(`SANITIZED_READ_OUTPUT:${nodeId}`);
      }
      const unverifiedScopedDedupes = firstOccurrenceOrder(
        simulated.steps
          .filter(step => {
            const node = candidateExecutableNodes.get(step.nodeId);
            return node !== undefined && isScopedDedupeNode(node) && !step.usedPinData;
          })
          .map(step => step.nodeId),
      );
      for (const nodeId of unverifiedScopedDedupes) {
        inconclusiveReasons.push(`PERSISTENT_DEDUPE_NOT_SIMULATED:${nodeId}`);
        if (externalizedReadNodes.has(nodeId)) inconclusiveReasons.push(`EXTERNALIZED_READ_OUTPUT:${nodeId}`);
        if (sanitizedReadNodes.has(nodeId)) inconclusiveReasons.push(`SANITIZED_READ_OUTPUT:${nodeId}`);
      }
      const candidateRoute = firstOccurrenceOrder(simulated.steps.filter(step => !candidateLoopBodyIds.has(step.nodeId)).map(step => step.nodeId));
      const historicalSet = new Set(historicalNodes);
      const candidateSet = new Set(candidateRoute);
      let divergedAtNodeId: string | null = null;
      for (let i = 0; i < Math.max(historicalNodes.length, candidateRoute.length); i++) {
        if (historicalNodes[i] !== candidateRoute[i]) {
          divergedAtNodeId = candidateRoute[i] ?? historicalNodes[i] ?? null;
          break;
        }
      }
      type PredictedSideEffect = {
        nodeId: string;
        nodeType: string;
        tool?: string;
        subflowNodeId?: string;
        sideEffects: string;
        wouldExecuteWrite: true;
        executed: false;
        count: number;
        staticEstimate?: true;
        potential?: true;
      };
      const predictedByKey = new Map<string, PredictedSideEffect>();
      const addPredicted = (key: string, entry: Omit<PredictedSideEffect, 'count' | 'wouldExecuteWrite' | 'executed'>): void => {
        const existing = predictedByKey.get(key);
        if (existing) existing.count += 1;
        else predictedByKey.set(key, { ...entry, wouldExecuteWrite: true, executed: false, count: 1 });
      };
      const describeWrite = (node: ObjectValue, subflowNodeId?: string, scopedId?: string): Omit<PredictedSideEffect, 'count' | 'wouldExecuteWrite' | 'executed'> => {
        const tool =
          typeof node.tool === 'string'
            ? node.tool
            : typeof node.governedTool === 'string'
              ? node.governedTool
              : node.type === 'approval'
                ? 'ledger.propose_action'
                : undefined;
        return {
          nodeId: scopedId ?? String(node.id),
          nodeType: String(node.type),
          ...(tool ? { tool } : {}),
          ...(subflowNodeId ? { subflowNodeId } : {}),
          sideEffects: shadowSideEffectOf(node) ?? 'non_idempotent',
        };
      };
      const subflowReasons = new Set<string>();
      const parallelReasons = new Set<string>();
      const subflowBudget = newShadowSubflowBudget();
      const visitedParallelIds: string[] = [];
      const simulatedSubflowIds = new Set<string>();
      for (const step of simulated.steps) {
        const node = candidateExecutableNodes.get(step.nodeId);
        if (!node) continue;
        if (node.type === 'parallel') {
          if (!visitedParallelIds.includes(step.nodeId)) visitedParallelIds.push(step.nodeId);
          continue;
        }
        if (node.type === 'subflow') {
          if (step.status === 'failed' && step.skippedWrite !== true) continue;
          simulatedSubflowIds.add(step.nodeId);
          subflowReasons.add(`SUBFLOW_NOT_SIMULATED:${step.nodeId}`);
          const inspected = inspectShadowSubflow(node, resolvedSubflows, 0, [], subflowBudget);
          for (const inner of inspected.writes) addPredicted(`${step.nodeId}\0${inner.scopedId}`, { ...describeWrite(inner.node, step.nodeId, inner.scopedId), staticEstimate: true, potential: true });
          if (inspected.unknown) {
            addPredicted(`${step.nodeId}\0unknown`, { nodeId: step.nodeId, nodeType: 'subflow', sideEffects: 'unknown', staticEstimate: true, potential: true });
            subflowReasons.add(`UNRESOLVED_SUBFLOW:${step.nodeId}`);
          }
          if (subflowBudget.exceeded || subflowLoadBudgetExceeded) subflowReasons.add(`SUBFLOW_EXPANSION_BUDGET_EXCEEDED:${step.nodeId}`);
          if (inspected.writes.length > 0) subflowReasons.add(`SUBFLOW_SIDE_EFFECTS_ESTIMATED:${step.nodeId}`);
          continue;
        }
        if (shadowSideEffectOf(node) !== null && (step.skippedWrite === true || step.status !== 'failed')) {
          addPredicted(step.nodeId, describeWrite(node));
        }
      }
      for (const parallelId of visitedParallelIds) {
        parallelReasons.add(`PARALLEL_BRANCHES_NOT_CONCURRENTLY_SIMULATED:${parallelId}`);
        const scope = candidateParallelScopes.get(parallelId);
        const parallelNode = scope?.nodes.get(parallelId) ?? candidateExecutableNodes.get(parallelId);
        if (!scope || !parallelNode) continue;
        const mergeId = findParallelMergeId(parallelNode, scope.nodes, scope.edges);
        const outgoingByNode = new Map<string, string[]>();
        for (const edge of scope.edges) {
          if (typeof edge.from !== 'string' || typeof edge.to !== 'string') continue;
          const list = outgoingByNode.get(edge.from) ?? [];
          list.push(edge.to);
          outgoingByNode.set(edge.from, list);
        }
        const inspectBranchNode = (branchNode: ObjectValue): void => {
          if (branchNode.type === 'subflow') {
            const subId = String(branchNode.id);
            if (simulatedSubflowIds.has(subId)) return;
            subflowReasons.add(`SUBFLOW_NOT_SIMULATED:${subId}`);
            const inspected = inspectShadowSubflow(branchNode, resolvedSubflows, 0, [], subflowBudget);
            for (const inner of inspected.writes) {
              const key = `${subId}\0${inner.scopedId}`;
              if (!predictedByKey.has(key)) addPredicted(key, { ...describeWrite(inner.node, subId, inner.scopedId), staticEstimate: true, potential: true });
            }
            if (inspected.unknown) {
              const key = `${subId}\0unknown`;
              if (!predictedByKey.has(key)) addPredicted(key, { nodeId: subId, nodeType: 'subflow', sideEffects: 'unknown', staticEstimate: true, potential: true });
              subflowReasons.add(`UNRESOLVED_SUBFLOW:${subId}`);
            }
            if (subflowBudget.exceeded || subflowLoadBudgetExceeded) subflowReasons.add(`SUBFLOW_EXPANSION_BUDGET_EXCEEDED:${subId}`);
            if (inspected.writes.length > 0) subflowReasons.add(`SUBFLOW_SIDE_EFFECTS_ESTIMATED:${subId}`);
            return;
          }
          if (shadowSideEffectOf(branchNode) !== null) {
            const key = String(branchNode.id);
            if (!predictedByKey.has(key)) {
              if (++subflowBudget.emittedWrites > subflowBudget.maxWrites) {
                subflowBudget.exceeded = true;
                return;
              }
              addPredicted(key, { ...describeWrite(branchNode), staticEstimate: true, potential: true });
            }
          }
        };
        const branchStarts = parallelBranchEdgesOf(parallelNode, scope.edges).map(edge => edge.to as string);
        const seenBranchNodes = new Set<string>([parallelId]);
        const queue = [...branchStarts];
        while (queue.length > 0 && !subflowBudget.exceeded) {
          const currentId = queue.shift()!;
          if (currentId === mergeId || seenBranchNodes.has(currentId)) continue;
          seenBranchNodes.add(currentId);
          const currentNode = scope.nodes.get(currentId);
          if (!currentNode) continue;
          if (++subflowBudget.visitedNodes > subflowBudget.maxNodes) {
            subflowBudget.exceeded = true;
            break;
          }
          inspectBranchNode(currentNode);
          if (subflowBudget.exceeded) break;
          if (currentNode.type === 'for_each') {
            const inlineBody = Array.isArray(currentNode.body)
              ? currentNode.body
              : object(currentNode.body) && Array.isArray(currentNode.body.nodes)
                ? currentNode.body.nodes
                : null;
            if (inlineBody) {
              for (const { node: innerNode } of collectScopedFlowNodes({ nodes: inlineBody })) {
                if (++subflowBudget.visitedNodes > subflowBudget.maxNodes) {
                  subflowBudget.exceeded = true;
                  break;
                }
                inspectBranchNode(innerNode);
                if (subflowBudget.exceeded) break;
              }
            }
          }
          for (const nextId of outgoingByNode.get(currentId) ?? []) {
            if (nextId !== mergeId && !seenBranchNodes.has(nextId)) queue.push(nextId);
          }
        }
        if (subflowBudget.exceeded) {
          parallelReasons.add(`PARALLEL_EXPANSION_BUDGET_EXCEEDED:${parallelId}`);
          const unknownKey = `${parallelId}\0unknown`;
          if (!predictedByKey.has(unknownKey)) {
            addPredicted(unknownKey, { nodeId: parallelId, nodeType: 'parallel', sideEffects: 'unknown', staticEstimate: true, potential: true });
          }
        }
      }
      for (const reason of subflowReasons) inconclusiveReasons.push(reason);
      for (const reason of parallelReasons) inconclusiveReasons.push(reason);
      const predictedSideEffects = [...predictedByKey.values()];
      const historicalFailedNodeIds = new Set(
        historicalSteps.filter(step => step.status === 'failed' || step.status === 'timed_out' || step.status === 'error').map(step => step.node_id),
      );
      const predictedNodeIds = new Set(predictedSideEffects.flatMap(entry => [entry.nodeId, ...(entry.subflowNodeId ? [entry.subflowNodeId] : [])]));
      const failedAtSkippedSideEffect = simulated.steps.some(step => {
        if (!historicalFailedNodeIds.has(step.nodeId)) return false;
        const node = candidateExecutableNodes.get(step.nodeId);
        return step.skippedWrite === true || predictedNodeIds.has(step.nodeId) || node?.type === 'approval' || node?.type === 'subflow';
      });
      if (failedAtSkippedSideEffect) inconclusiveReasons.push('HISTORICAL_FAILURE_AT_SKIPPED_SIDE_EFFECT');
      const historicalFailed = SHADOW_REPLAY_FAILED_STATUSES.has(run.status);
      const SYNTHETIC_RESULT_NODE_TYPES = new Set(['approval', 'agent', 'agent_loop', 'cli', 'code', 'hold_until', 'wait']);
      simulated.steps.forEach((step, index) => {
        if (step.usedPinData) return;
        const node = candidateExecutableNodes.get(step.nodeId);
        if (!node || node.type === 'subflow' || isReadOnlyShadowNode(node)) return;
        const synthetic = step.skippedWrite === true || SYNTHETIC_RESULT_NODE_TYPES.has(String(node.type));
        if (!synthetic) return;
        const hasDownstream = index < simulated.steps.length - 1;
        const hasConfiguredOutgoing = candidateOutgoingEdgeNodeIds.has(step.nodeId);
        const historicalIdx = historicalNodes.indexOf(step.nodeId);
        const hasHistoricalDownstream = historicalIdx >= 0 && historicalIdx < historicalNodes.length - 1;
        if (hasDownstream || historicalFailed || hasConfiguredOutgoing || hasHistoricalDownstream) {
          inconclusiveReasons.push(`SIMULATED_EXTERNAL_RESULT:${step.nodeId}`);
        }
      });
      const stepLimitExceeded =
        !simulationSkipped &&
        !triggerFilteredOut &&
        (simulated.error === SIMULATION_STEP_LIMIT_MESSAGE || simulated.steps.some(step => step.status === 'failed' && step.error === SIMULATION_STEP_LIMIT_MESSAGE));
      if (stepLimitExceeded) inconclusiveReasons.push('SIMULATION_STEP_LIMIT_EXCEEDED');
      const preExecutionFailure = run.status === 'start_failed' || (run.status === 'timed_out' && (String(run.run_id ?? '').startsWith('pending:') || historicalSteps.length === 0));
      if (preExecutionFailure) inconclusiveReasons.push('PRE_EXECUTION_FAILURE');
      if (run.status === 'timed_out') inconclusiveReasons.push('EXECUTION_TIMEOUT_NOT_SIMULATED');
      if (run.status === 'cancelled') inconclusiveReasons.push('CANCELLATION_NOT_SIMULATED');
      if (historicalFailed && historicalSteps.length === 0) inconclusiveReasons.push('MISSING_HISTORICAL_STEPS');
      const hasLatestFailedStep = [...latestStepByNode.values()].some(
        step => step.status === 'failed' || step.status === 'timed_out' || step.status === 'error',
      );
      if (
        run.status === 'failed' &&
        historicalSteps.length > 0 &&
        !hasLatestFailedStep &&
        run.output_validation_failed !== true
      ) {
        inconclusiveReasons.push('UNATTRIBUTED_HISTORICAL_FAILURE');
      }
      const blockedExternalWrites = predictedSideEffects.reduce((sum, entry) => sum + entry.count, 0);
      const failedSteps = simulated.steps.filter(step => step.status === 'failed');
      const candidateErrors = failedSteps.length > 0
        ? failedSteps.map(step => ({ nodeId: step.nodeId, code: safeShadowCode(step.error) }))
        : simulated.error ? [{ nodeId: null, code: safeShadowCode(simulated.error) }] : [];
      let candidateFailed = !simulationSkipped && !triggerFilteredOut && !stepLimitExceeded && !outputBudgetExceeded && simulated.finalStatus === 'failed';
      const routeSkipped = simulationSkipped || triggerFilteredOut;
      let inconclusive = inconclusiveReasons.length > 0;
      let mcpOutputRejected = false;
      if (!routeSkipped && !candidateFailed && !inconclusive && candidateMcpOutputSchema !== undefined) {
        const mcpMode = run.mcp_execution_mode === 'sync' || run.mcp_execution_mode === 'async' ? run.mcp_execution_mode : null;
        if (mcpMode === 'sync') {
          const lastStep = simulated.steps.length > 0 ? simulated.steps[simulated.steps.length - 1] : undefined;
          const lastNode = lastStep ? candidateExecutableNodes.get(lastStep.nodeId) : undefined;
          const lastStepSynthetic =
            lastStep !== undefined &&
            !lastStep.usedPinData &&
            (lastStep.skippedWrite === true ||
              (lastNode !== undefined &&
                (lastNode.type === 'subflow' ||
                  SYNTHETIC_RESULT_NODE_TYPES.has(String(lastNode.type)) ||
                  shadowSideEffectOf(lastNode) !== null)));
          if (lastStepSynthetic) {
            inconclusiveReasons.push('SYNTHETIC_OUTPUT_NOT_VALIDATED');
            inconclusive = true;
          } else {
            const rawFinalOutput = lastStep ? (lastStep.output ?? null) : null;
            const sanitizedFinalOutput = sanitizeWorkerOutput(rawFinalOutput);
            if (
              scanRawSecrets(sanitizedFinalOutput).length > 0 ||
              hasMintedFlowsCredential(sanitizedFinalOutput) ||
              !matchesJsonSchema(sanitizedFinalOutput, candidateMcpOutputSchema)
            ) {
              mcpOutputRejected = true;
              candidateFailed = true;
            }
          }
        } else if (mcpMode === null) {
          inconclusiveReasons.push('MCP_EXECUTION_MODE_UNKNOWN');
          inconclusive = true;
        }
      }
      if (!routeSkipped) {
        const skippedHttpWriteNodes = firstOccurrenceOrder(
          simulated.steps
            .filter(step => {
              const node = candidateExecutableNodes.get(step.nodeId);
              return step.skippedWrite === true && !step.usedPinData && node?.type === 'http_request' && !isReadOnlyShadowNode(node);
            })
            .map(step => step.nodeId),
        );
        for (const nodeId of skippedHttpWriteNodes) {
          inconclusiveReasons.push(`HTTP_REQUEST_PREFLIGHT_NOT_SIMULATED:${nodeId}`);
        }
        const skippedConnectWriteNodes = firstOccurrenceOrder(
          simulated.steps
            .filter(step => {
              const node = candidateExecutableNodes.get(step.nodeId);
              return (
                step.skippedWrite === true &&
                !step.usedPinData &&
                node !== undefined &&
                (node.type === 'connect_tool' || node.type === 'cli' || node.type === 'agent') &&
                !isReadOnlyShadowNode(node)
              );
            })
            .map(step => step.nodeId),
        );
        for (const nodeId of skippedConnectWriteNodes) {
          inconclusiveReasons.push(`CONNECT_WRITE_PREFLIGHT_NOT_SIMULATED:${nodeId}`);
        }
        if (skippedHttpWriteNodes.length > 0 || skippedConnectWriteNodes.length > 0) inconclusive = true;
      }
      const effectiveCandidateErrors = mcpOutputRejected
        ? [{ nodeId: null, code: 'output_rejected' }]
        : candidateErrors;
      const effectiveCandidateStatus = triggerFilteredOut
        ? 'filtered_out'
        : simulationSkipped
          ? 'skipped'
          : mcpOutputRejected
            ? 'failed'
            : simulated.finalStatus;
      results.push({
        runId: run.id,
        workflowId: run.workflow_id,
        historicalVersionId: run.flow_version_id,
        startedAt: toIsoTimestamp(run.started_at),
        seededReadOnlyNodes,
        incompleteHistory,
        inconclusive,
        inconclusiveReasons,
        triggerFilteredOut,
        branchRouteDiff: triggerFilteredOut
          ? {
              historicalNodes,
              candidateNodes: [],
              addedNodes: [],
              removedNodes: historicalNodes,
              divergedAtNodeId: historicalNodes[0] ?? null,
              routesMatch: historicalNodes.length === 0,
            }
          : {
              historicalNodes,
              candidateNodes: simulationSkipped ? [] : candidateRoute,
              addedNodes: simulationSkipped ? [] : candidateRoute.filter(id => !historicalSet.has(id)),
              removedNodes: simulationSkipped ? [] : historicalNodes.filter(id => !candidateSet.has(id)),
              divergedAtNodeId: simulationSkipped ? null : divergedAtNodeId,
              routesMatch: simulationSkipped ? null : divergedAtNodeId === null,
            },
        statusDiff: {
          historicalStatus: run.status,
          candidateStatus: effectiveCandidateStatus,
          newError: !routeSkipped && candidateFailed && !historicalFailed && !inconclusive,
          resolvedError: !routeSkipped && historicalFailed && !candidateFailed && !inconclusive,
          candidateErrors: routeSkipped ? [] : effectiveCandidateErrors,
        },
        predictedSideEffects,
        blockedExternalWrites,
        executedExternalWrites: 0,
      });
    }
    if (!zeroExternalWritesVerified) return { kind: 'unsafe' as const };
    const summary = {
      totalReplayed: results.length,
      matchingRoutes: results.filter(r => (r.branchRouteDiff as { routesMatch: boolean | null }).routesMatch === true).length,
      divergedRoutes: results.filter(r => (r.branchRouteDiff as { routesMatch: boolean | null }).routesMatch === false).length,
      newErrors: results.filter(r => (r.statusDiff as { newError: boolean }).newError).length,
      resolvedErrors: results.filter(r => (r.statusDiff as { resolvedError: boolean }).resolvedError).length,
      inconclusiveRuns: results.filter(r => r.inconclusive === true).length,
      totalBlockedExternalWrites: results.reduce((sum, r) => sum + Number(r.blockedExternalWrites), 0),
    };
    const response = {
      ok: true,
      flowSlug: loaded.flowSlug,
      candidateDefinitionSha256,
      candidateSource: request.definition ? 'draft' : request.versionId ? 'version' : 'latest',
      ...(loaded.candidateVersionId ? { candidateVersionId: loaded.candidateVersionId } : {}),
      zeroExternalWritesVerified: true as const,
      summary,
      results,
    };
    if (scanRawSecrets(response).length > 0 || hasMintedFlowsCredential(response)) return { kind: 'unsafe' as const };
    await withOrgTx(deps.pool, identity.orgId, client =>
      recordAuditEvent(client, {
        orgId: identity.orgId,
        actorId: identity.actorId,
        actorRole: identity.orgRole ?? 'editor',
        action: 'flow.shadow_replayed',
        resourceType: 'flow',
        resourceId: loaded.flowSlug,
        summary: `Shadow replayed ${summary.totalReplayed} runs of ${loaded.flowSlug}`,
        metadata: {
          candidate_definition_sha256: candidateDefinitionSha256,
          candidate_source: response.candidateSource,
          ...(loaded.candidateVersionId ? { candidate_version_id: loaded.candidateVersionId } : {}),
          run_ids: results.map(r => r.runId),
          total_replayed: summary.totalReplayed,
          diverged_routes: summary.divergedRoutes,
          new_errors: summary.newErrors,
          resolved_errors: summary.resolvedErrors,
          inconclusive_runs: summary.inconclusiveRuns,
          blocked_external_writes: summary.totalBlockedExternalWrites,
          zero_external_writes_verified: true,
        },
      }),
    );
    return { kind: 'ok' as const, response };
  };
  app.get('/v1/runs/:runId/bundle', async (c) => {
    const identity = c.get('identity');
    const runId = c.req.param('runId');
    const exported = await exportRunProvenanceBundleForOrg(identity, runId);
    if (exported.kind === 'forbidden') return c.json({ ok: false, error: 'forbidden' }, 403);
    if (exported.kind === 'missing') return c.json({ ok: false, error: 'not_found' }, 404);
    if (exported.kind === 'embedded_child') return c.json({ ok: false, error: 'embedded_child_run_unsupported' }, 409);
    if (exported.kind === 'too_large') return c.json({ ok: false, error: 'bundle_too_large' }, 422);
    if (exported.kind === 'audit_too_large') return c.json({ ok: false, error: 'bundle_audit_metadata_too_large' }, 422);
    if (exported.kind === 'failed') return c.json({ ok: false, error: 'bundle_verification_failed' }, 500);
    const safeRunId = exported.bundle.runId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 128);
    return c.json({ ok: true, bundle: exported.bundle }, 200, {
      'content-disposition': `attachment; filename="run-${safeRunId}.provenance.json"`,
      'cache-control': 'no-store',
    });
  });
  app.post('/v1/flows/:slug/shadow-replay', async (c) => {
    const identity = c.get('identity');
    if (!canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const throttled = rateLimit('test_step', identity.orgId);
    if (throttled) return throttled;
    const text = await c.req.text();
    let body: unknown;
    try { body = text.trim() ? JSON.parse(text) : {}; } catch { return invalid('Invalid JSON'); }
    const parsed = parseShadowReplayRequest(body);
    if (!parsed.ok) return c.json({ ok: false, error: parsed.error, ...(parsed.findings ? { findings: parsed.findings } : {}) }, 400);
    const result = await runShadowReplayForOrg(identity, c.req.param('slug'), parsed.value);
    if (result.kind === 'forbidden') return c.json({ ok: false, error: 'forbidden' }, 403);
    if (result.kind === 'invalid') return c.json({ ok: false, error: result.error }, 400);
    if (result.kind === 'missing') return c.json({ ok: false, error: result.error }, 404);
    if (result.kind === 'unsafe') return c.json({ ok: false, error: 'shadow_replay_unsafe' }, 500);
    return c.json(result.response, 200);
  });
  app.post('/v1/runs/:runId/replay', async (c) => {
    const identity = c.get('identity');
    if (!canWrite(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const body = await jsonBody(c.req.raw);
    if (!object(body) || typeof body.fromNodeId !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(body.fromNodeId) || (body.overridePolicy !== undefined && typeof body.overridePolicy !== 'boolean')) return invalid('Invalid replay request');
    const bodyKey = body.idempotencyKey;
    const headerKey = c.req.header('x-idempotency-key');
    if (bodyKey !== undefined && (typeof bodyKey !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(bodyKey))) return invalid('Invalid idempotencyKey');
    if (headerKey !== undefined && !/^[A-Za-z0-9_.:-]{1,128}$/.test(headerKey)) return invalid('Invalid x-idempotency-key');
    if (bodyKey !== undefined && headerKey !== undefined && bodyKey !== headerKey) return invalid('Conflicting idempotencyKey');
    const replayIdempKey = typeof bodyKey === 'string' ? bodyKey : headerKey;
    const result = await executeReplayRunForOrg(identity, c.req.param('runId'), body.fromNodeId, body.overridePolicy === true, replayIdempKey);
    if (result.kind === 'forbidden') return c.json({ ok: false, error: 'forbidden' }, 403);
    if (result.kind === 'quota_exceeded') return quotaExceededResponse(result.error);
    if (result.kind === 'missing') return c.json({ ok: false, error: 'not_found' }, 404);
    if (result.kind === 'embedded') return c.json({ ok: false, error: 'embedded_child_replay_unsupported' }, 422);
    if (result.kind === 'child_subflow') return c.json({ ok: false, error: 'child_subflow_replay_unsupported' }, 422);
    if (result.kind === 'invalid') return c.json({ ok: false, error: 'invalid_replay_node' }, 422);
    if (result.kind === 'idempotency_conflict') return c.json({ ok: false, code: 'REPLAY_LEGACY_IDEMPOTENCY_KEY_CONFLICT', conflictingNodes: result.conflictingNodes }, 409);
    if (result.kind === 'blocked') return c.json({ ok: false, code: 'REPLAY_NON_IDEMPOTENT_REFUSED', blockedNodes: result.blockedNodes }, 409);
    if (result.kind === 'replay_conflict') return c.json({ ok: false, error: 'replay_workflow_conflict', workflow_id: result.workflowId }, 409);
    if (result.kind === 'start_failed') return c.json({ ok: false, error: 'workflow_start_failed' }, 503);
    if (result.kind === 'start_uncertain') return c.json({ ok: false, error: 'workflow_start_uncertain', workflow_id: result.workflowId, run_record_id: result.runRecordId }, 504);
    if (result.kind === 'persistence_failed') return c.json({ ok: false, error: 'run_persistence_failed', workflow_id: result.workflowId, run_record_id: result.runRecordId }, 503);
    if (result.kind === 'deduplicated') {
      const replayFailed = ['failed', 'cancelled', 'timed_out', 'start_failed'].includes(result.status);
      return c.json({ ok: !replayFailed, deduplicated: true, workflow_id: result.workflowId, run_id: result.runId, run_record_id: result.runRecordId, status: result.status }, 200);
    }
    const replayFailed = ['failed', 'cancelled', 'timed_out', 'start_failed'].includes(result.status);
    return c.json({ ok: !replayFailed, workflow_id: result.workflowId, run_id: result.runId, run_record_id: result.runRecordId, status: result.status }, 201);
  });
  app.on(['GET', 'PUT', 'DELETE'], '/internal/state/:orgId/:namespace/:key', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    const orgId = c.req.param('orgId'); const orgHeader = c.req.header('x-archway-org-id');
    if (!isTenantOrgId(orgId) || (orgHeader !== undefined && orgHeader !== orgId) || !verifyAnyInternalSignature(c.req.method, c.req.path, raw, c.req.header('x-archway-internal-signature'))) return unauthorized();
    const namespace = c.req.param('namespace'); const key = c.req.param('key');
    if (namespace === 'poll_cursor' || namespace === SCHEDULE_OUTBOX_NAMESPACE || namespace === SCHEDULE_OUTBOX_LEASE_NAMESPACE || namespace === HUMAN_INPUT_TOKEN_NAMESPACE || namespace === CHILD_SUBFLOW_RUN_NAMESPACE || namespace === REPLAY_SEEDS_NAMESPACE || namespace === STRICT_HTTP_VERSIONS_NAMESPACE || namespace === ACTIVATED_VERSIONS_NAMESPACE || namespace === SYNC_OUTPUT_VALIDATION_NAMESPACE || namespace === SIMULATED_STEPS_NAMESPACE || namespace === LIVE_STEPS_NAMESPACE || namespace === STEP_CHILD_PROVENANCE_NAMESPACE || namespace === RECONCILIATION_RESOLUTIONS_NAMESPACE || namespace === AGENT_CALLBACKS_NAMESPACE || namespace === AGENT_CALLBACK_OUTBOX_NAMESPACE || namespace === AGENT_CALLBACK_CURSOR_NAMESPACE || namespace === AGENT_CALLBACK_APPROVAL_TS_NAMESPACE || namespace === AGENT_CALLBACK_PENDING_TX_NAMESPACE || namespace === SYSTEM_CALLBACK_REGISTRY_NAMESPACE || WAVE4_RESERVED_NAMESPACES.has(namespace)) return c.json({ ok: false, error: 'forbidden' }, 403);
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
    if (!object(body) || !Object.hasOwn(body, 'value') || scanRawSecrets(body).length || containsMintedFlowsCredential(body)) return invalid('Invalid state value');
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
    if (!isTenantOrgId(orgId) || (orgHeader !== undefined && orgHeader !== orgId) || !verifyAnyInternalSignature(c.req.method, c.req.path, raw, c.req.header('x-archway-internal-signature'))) return unauthorized();
    if (c.req.param('scope') === AGENT_CALLBACK_DEDUPE_SCOPE) return c.json({ ok: false, error: 'forbidden' }, 403);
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
    if (!verifyAnyInternalSignature(c.req.method, c.req.path, rawBody, c.req.header('x-archway-internal-signature'))) return unauthorized();
    let body: unknown;
    try { body = JSON.parse(rawBody.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    if (!object(body)) return invalid('Invalid run registration');
    const orgHeader = c.req.header('x-archway-org-id');
    if (typeof body.org_id !== 'string' || !isTenantOrgId(body.org_id) || (orgHeader !== undefined && orgHeader !== body.org_id)) return unauthorized();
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
    const registered = await withCallbackCommitTx(orgId, async client => {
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
      if (target.rows[0] && !parentRunRecordId && !explicitEmbedded && object(body.trigger_payload_json)) {
        const priorRun = await client.query('SELECT 1 FROM fl_runs WHERE workflow_id=$1', [workflowId]);
        if (priorRun.rows.length === 0) {
          const reentry = await claimReentry(client, {
            orgId, flowId: resolvedFlowId, definition: target.rows[0].definition_json, event: body.trigger_payload_json,
            personKey: resolvedPerson ?? undefined, workflowId, nowSec: deps.nowSec?.() ?? Math.floor(Date.now() / 1000),
          });
          if (!reentry.allowed) return { kind: 'reentry_blocked' as const };
        }
      }
      const newId = randomUUID();
      const inserted = await client.query<{ id: string; is_new?: boolean }>(
        `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,person_key,cancel_on_withdrawal,is_embedded_child)
         VALUES ($1,$2,$3,$4,$5,$6,'running',$7,$8,$9,$10,$11)
         ON CONFLICT (org_id,workflow_id) DO UPDATE
           SET is_embedded_child = fl_runs.is_embedded_child OR EXCLUDED.is_embedded_child
         RETURNING id, (xmax = 0) AS is_new`,
        [newId, orgId, resolvedFlowId, resolvedVersionId, workflowId, runId, triggerEventId, JSON.stringify(triggerPayload), resolvedPerson, Boolean(explicitCancel) || defCancel, embeddedChild],
      );
      const resolvedRunRecordId =
        inserted.rows[0]?.id ??
        (await client.query<{ id: string }>('SELECT id FROM fl_runs WHERE workflow_id=$1', [workflowId])).rows[0]?.id ??
        null;
      if (resolvedRunRecordId) {
        if (parentRunRecordId) {
          await client.query(
            `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
             VALUES ($1,$2,$3,$4,NULL)
             ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=now()`,
            [
              orgId,
              CHILD_SUBFLOW_RUN_NAMESPACE,
              resolvedRunRecordId,
              JSON.stringify({ parent_run_record_id: parentRunRecordId, workflow_id: workflowId }),
            ],
          );
        }
        if (inserted.rows[0] && !embeddedChild && inserted.rows[0].is_new !== false) {
          await consumeQuota(client, orgId, deps.nowSec?.() ?? Math.floor(Date.now() / 1000), inserted.rows[0].id);
        }
        return { kind: 'ok' as const, id: resolvedRunRecordId };
      }
      return { kind: 'missing' as const };
    }).catch((error: unknown) => {
      if (error instanceof QuotaExceededError) return { kind: 'quota_exceeded' as const, error };
      if (error instanceof ReplaySeedExpiredError) return { kind: 'invalid' as const };
      throw error;
    });
    if (registered.kind === 'quota_exceeded') return quotaExceededResponse(registered.error);
    if (registered.kind === 'reentry_blocked') return c.json({ ok: true, skipped: true, reason: 'reentry_blocked' });
    return registered.kind === 'ok' ? c.json({ ok: true, id: registered.id }) : c.json({ ok: false, error: 'not_found' }, 404);
  });
  app.on('POST', ['/internal/runs/:runId/steps', '/internal/runs/:runId/steps/batch'], async (c) => {
    const batch = c.req.path.endsWith('/batch');
    const rawBody = Buffer.from(await c.req.arrayBuffer());
    if (!verifyAnyInternalSignature(c.req.method, c.req.path, rawBody, c.req.header('x-archway-internal-signature'))) return unauthorized();
    let body: unknown;
    try { body = JSON.parse(rawBody.toString('utf8')); } catch { return invalid('Invalid JSON'); }
    if (!object(body)) return invalid('Invalid step');
    const orgHeader = c.req.header('x-archway-org-id');
    if (typeof body.org_id !== 'string' || !isTenantOrgId(body.org_id) || body.run_id !== c.req.param('runId') || (orgHeader !== undefined && orgHeader !== body.org_id)) return unauthorized();
    if (scanRawSecrets(body).length > 0) return invalid('Invalid step');
    const orgId = body.org_id;
    const steps = batch ? body.steps : [body];
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > 64 || !steps.every(object)) return invalid('Invalid steps');
    const allowedRunStatuses = new Set(['pending', 'queued', 'running', 'waiting', 'waiting_approval', 'succeeded', 'failed', 'cancelled']);
    const allowedStepStatuses = new Set([...allowedRunStatuses, 'skipped']);
    const nonExecutedStepStatuses = new Set(['waiting_approval', 'waiting', 'running', 'skipped', 'cancelled', 'pending', 'queued']);
    const records: { body: ObjectValue; nodeId: string; attempt: number; simulated: boolean; attestedLive: boolean; childProvenance: StepChildProvenance | null }[] = [];
    for (const step of steps) {
      if ((step.org_id !== undefined && step.org_id !== orgId) || (step.run_id !== undefined && step.run_id !== body.run_id)) return unauthorized();
      if (!nonempty(step.node_id) || step.node_id.length > 128 || typeof step.status !== 'string' || !allowedStepStatuses.has(step.status)) return invalid('Invalid step');
      if (step.run_status !== undefined && (typeof step.run_status !== 'string' || !allowedRunStatuses.has(step.run_status))) return invalid('Invalid run_status');
      const attempt = step.attempt ?? 1;
      if (!Number.isSafeInteger(attempt) || typeof attempt !== 'number' || attempt < 1) return invalid('Invalid attempt');
      if (step.simulated !== undefined && typeof step.simulated !== 'boolean') return invalid('Invalid simulated');
      if (step.live_attested !== undefined && typeof step.live_attested !== 'boolean') return invalid('Invalid live_attested');
      if (step.simulated === true && step.live_attested === true) return invalid('Conflicting simulated and live_attested');
      let childProvenance: StepChildProvenance | null = null;
      if (step.child_provenance !== undefined && step.child_provenance !== null) {
        childProvenance = parseStepChildProvenance(step.child_provenance);
        if (!childProvenance) return invalid('Invalid child_provenance');
      }
      // HARD INVARIANT #2 (V21-P1-04): NEVER derive `_simulated_steps` from ordinary business output JSON.
      // Only explicit worker-attested `simulated: true` persists into `_simulated_steps`, and explicit
      // worker-attested `simulated: false` or `live_attested: true` persists into `_live_steps`.
      const simulated = step.simulated === true;
      const attestedLive =
        !simulated &&
        !nonExecutedStepStatuses.has(step.status) &&
        (step.simulated === false || step.live_attested === true);
      records.push({ body: step, nodeId: step.node_id, attempt, simulated, attestedLive, childProvenance });
    }
    const result = await withCallbackCommitTx(orgId, async (client) => {
      const run = await lookupRun(client, c.req.param('runId'));
      if (!run.rows[0]) return null;
      const runRow = run.rows[0];
      const locked = await client.query<{ trigger_payload_json: unknown }>('SELECT trigger_payload_json FROM fl_runs WHERE id=$1 FOR UPDATE', [runRow.id]);
      if (isGdprRedactedRun(locked.rows[0]?.trigger_payload_json)) {
        for (const { body: record } of records) {
          if (record.output_json !== undefined && record.output_json !== null) record.output_json = { ...GDPR_RUN_REDACTED_OUTPUT };
          record.output_blob_ref = null;
          record.output_sha256 = null;
          record.error_summary = null;
          record.run_error_summary = null;
        }
      }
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
      let hasCallbackTransition = false;
      const flushBatchApprovalEnqueueInTx = async (): Promise<void> => {
        const enq = await safeEnqueueAgentCallbacksInTx(client, orgId, [String(runRow.id)], callbackNowSec());
        if (enq > 0) queueDrainOnCommit(client, orgId);
      };
      const stampApprovalEnteredInTx = async (stepId: string): Promise<void> => {
        hasCallbackTransition = true;
        const transitionId = randomUUID();
        const atMs = Date.now();
        await client.query('SAVEPOINT agent_cb_approval_ts');
        try {
          await client.query(
            `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
             SELECT $1,$2,$3,jsonb_build_object('entered_at_ms',(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::double precision,'transition_id',$5::text),clock_timestamp() + interval '30 days'
             WHERE EXISTS (SELECT 1 FROM fl_state_kv WHERE org_id=$1 AND namespace=$4)
             ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=EXCLUDED.expires_at,updated_at=now()`,
            [orgId, AGENT_CALLBACK_APPROVAL_TS_NAMESPACE, stepId, AGENT_CALLBACKS_NAMESPACE, transitionId],
          );
          await client.query('RELEASE SAVEPOINT agent_cb_approval_ts');
        } catch (error) {
          deps.onCallbackError?.(error, 'approval_ts');
          await client.query('ROLLBACK TO SAVEPOINT agent_cb_approval_ts').catch(() => {});
          await client.query('RELEASE SAVEPOINT agent_cb_approval_ts').catch(() => {});
          await client.query('SAVEPOINT agent_cb_step_approval_fb').catch(() => {});
          try {
            await client.query(
              `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
               SELECT
                 r.org_id,
                 $2,
                 r.id || ':run.waiting_approval:s:' || $6 || ':' || $5,
                 jsonb_build_object(
                   'event', 'run.waiting_approval',
                   'transition_key', ':s:' || $6 || ':' || $5,
                   'at_ms', $7::double precision,
                   'step_id', $6,
                   'run_record_id', r.id,
                   'run_id', r.run_id,
                   'workflow_id', r.workflow_id,
                   'flow_slug', f.slug,
                   'status', 'waiting_approval',
                   'error_summary', r.error_summary,
                   'started_at', r.started_at,
                   'finished_at', r.finished_at
                 ),
                 clock_timestamp() + interval '24 hours'
               FROM fl_runs r
               JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id
               WHERE r.org_id=$1
                 AND r.id=$3
                 AND EXISTS (SELECT 1 FROM fl_state_kv WHERE org_id=$1 AND namespace=$4)
               ON CONFLICT (org_id,namespace,key) DO NOTHING`,
              [orgId, AGENT_CALLBACK_PENDING_TX_NAMESPACE, String(runRow.id), AGENT_CALLBACKS_NAMESPACE, transitionId, stepId, atMs],
            );
            await client.query('RELEASE SAVEPOINT agent_cb_step_approval_fb');
          } catch {
            await client.query('ROLLBACK TO SAVEPOINT agent_cb_step_approval_fb').catch(() => {});
            await client.query('RELEASE SAVEPOINT agent_cb_step_approval_fb').catch(() => {});
          }
          queueApprovalRepair(client, { orgId, runRecordId: String(runRow.id), stepId, transitionId, atMs });
        }
      };
      const applyRunTransition = async (record: ObjectValue, nodeId: string) => {
        if (record.run_status === undefined && record.run_finished_at === undefined && record.run_error_summary === undefined) return;
        const runTerminal = record.run_status === 'succeeded' || record.run_status === 'failed' || record.run_status === 'cancelled';
        const finishedAt = record.run_finished_at ?? (runTerminal ? record.finished_at : null) ?? null;
        const summary = record.run_error_summary ?? (runTerminal ? record.error_summary : null) ?? null;
        if (lockedRunStatus !== undefined && lockedRunStatus === record.run_status && finishedAt === null && summary === null) return;
        const updated = await client.query<{ status: string; error_summary: string | null; prev_status: string | null }>(
          `UPDATE fl_runs
           SET status=COALESCE($2,status),
               finished_at=CASE
                 WHEN $2 IN ('succeeded','failed','cancelled') THEN COALESCE($3::timestamptz,finished_at,now())
                 WHEN $2 IN ('running','waiting','waiting_approval','queued') THEN NULL
                 ELSE finished_at
               END,
               error_summary=CASE
                 WHEN $2 IN ('running','waiting','waiting_approval','queued','succeeded') THEN NULL
                 ELSE COALESCE($4,error_summary)
               END
           WHERE id=$1 AND status NOT IN ('succeeded','failed','cancelled') AND (status <> 'running' OR $2 IS DISTINCT FROM 'pending')
           RETURNING status,error_summary,OLD.status AS prev_status`,
          [runRow.id, record.run_status ?? null, finishedAt, summary],
        );
        if (updated.rows[0]) {
          lockedRunStatus = updated.rows[0].status;
          if (
            updated.rows[0].status !== updated.rows[0].prev_status &&
            (lockedRunStatus === 'waiting_approval' ||
              lockedRunStatus === 'succeeded' ||
              lockedRunStatus === 'failed' ||
              lockedRunStatus === 'cancelled' ||
              lockedRunStatus === 'timed_out' ||
              lockedRunStatus === 'start_failed')
          ) {
            hasCallbackTransition = true;
          }
          if (
            record.status !== 'waiting_approval' &&
            lockedRunStatus === 'waiting_approval' &&
            updated.rows[0].prev_status !== 'waiting_approval'
          ) {
            await stampRunApprovalEnteredInTx(client, orgId, String(runRow.id));
            if (records.length > 1) {
              await flushBatchApprovalEnqueueInTx();
            }
          }
          if (lockedRunStatus === 'failed' && runRow.is_error_handler !== true && runRow.is_embedded_child !== true) {
            failure = { nodeId, summary: updated.rows[0].error_summary ?? (typeof record.error_summary === 'string' ? record.error_summary : null) };
          }
        }
      };
      const simulatedStepIdsToPersist: string[] = [];
      const liveStepIdsToPersist: string[] = [];
      const childProvenanceToPersist: Array<readonly [string, StepChildProvenance]> = [];
      const hasMixedApprovalTransitions =
        records.some(r => r.body.status === 'waiting_approval') &&
        records.some(r => r.body.status !== 'waiting_approval' && r.body.run_status === 'waiting_approval');
      const distinctBatchKeys = batch && records.length > 1 && !hasMixedApprovalTransitions
        ? new Set(records.map(r => `${r.nodeId}\0${r.attempt}`))
        : null;
      if (distinctBatchKeys !== null && distinctBatchKeys.size === records.length) {
        const ids: string[] = [];
        const nodeIds: string[] = [];
        const attempts: number[] = [];
        const statuses: string[] = [];
        const inputShas: unknown[] = [];
        const outputShas: unknown[] = [];
        const blobRefs: unknown[] = [];
        const outputJsons: Array<string | null> = [];
        const actionIds: unknown[] = [];
        const receiptIds: unknown[] = [];
        const durations: unknown[] = [];
        const errorSummaries: unknown[] = [];
        const startedAts: unknown[] = [];
        const finishedAts: unknown[] = [];
        for (const { body: record, nodeId, attempt } of records) {
          ids.push(randomUUID());
          nodeIds.push(nodeId);
          attempts.push(attempt);
          statuses.push(String(record.status));
          inputShas.push(record.input_sha256 ?? null);
          outputShas.push(record.output_sha256 ?? null);
          blobRefs.push(record.output_blob_ref ?? null);
          outputJsons.push(record.output_json === undefined || record.output_json === null ? null : JSON.stringify(record.output_json));
          actionIds.push(record.ledger_action_id ?? null);
          receiptIds.push(record.ledger_receipt_id ?? null);
          durations.push(record.duration_ms ?? null);
          errorSummaries.push(record.error_summary ?? null);
          startedAts.push(record.started_at ?? null);
          finishedAts.push(record.finished_at ?? null);
        }
        const bulk = await client.query<{ id: string; node_id: string; attempt: number; is_new: boolean; prev_status: string | null }>(
          `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,input_sha256,output_sha256,output_blob_ref,output_json,ledger_action_id,ledger_receipt_id,duration_ms,error_summary,started_at,finished_at)
           SELECT u.id,$1::text,$2::text,u.node_id,u.attempt,u.status,u.input_sha256,u.output_sha256,u.output_blob_ref,u.output_json,u.ledger_action_id,u.ledger_receipt_id,u.duration_ms,u.error_summary,COALESCE(u.started_at,clock_timestamp()),u.finished_at
           FROM UNNEST($3::text[],$4::text[],$5::integer[],$6::text[],$7::text[],$8::text[],$9::text[],$10::jsonb[],$11::text[],$12::text[],$13::bigint[],$14::text[],$15::timestamptz[],$16::timestamptz[])
             WITH ORDINALITY AS u(id,node_id,attempt,status,input_sha256,output_sha256,output_blob_ref,output_json,ledger_action_id,ledger_receipt_id,duration_ms,error_summary,started_at,finished_at,ord)
           ORDER BY u.ord
           ON CONFLICT (org_id,run_record_id,node_id,attempt) DO UPDATE SET
             status=EXCLUDED.status,input_sha256=EXCLUDED.input_sha256,output_sha256=EXCLUDED.output_sha256,
             output_blob_ref=EXCLUDED.output_blob_ref,output_json=EXCLUDED.output_json,
             ledger_action_id=COALESCE(fl_run_steps.ledger_action_id,EXCLUDED.ledger_action_id),
             ledger_receipt_id=COALESCE(fl_run_steps.ledger_receipt_id,EXCLUDED.ledger_receipt_id),
             duration_ms=EXCLUDED.duration_ms,error_summary=EXCLUDED.error_summary,finished_at=EXCLUDED.finished_at
           WHERE fl_run_steps.status NOT IN ('succeeded','failed','cancelled')
           RETURNING id, node_id, attempt, (xmax = 0) AS is_new, OLD.status AS prev_status`,
          [orgId, runRow.id, ids, nodeIds, attempts, statuses, inputShas, outputShas, blobRefs, outputJsons, actionIds, receiptIds, durations, errorSummaries, startedAts, finishedAts],
        );
        const appliedByKey = new Map<string, { id: string; node_id: string; attempt: number; is_new: boolean; prev_status: string | null }>();
        for (const row of bulk.rows) {
          appliedByKey.set(`${row.node_id}\0${row.attempt}`, row);
          if (row.is_new !== false) newStepsCount++;
        }
        for (let i = records.length - 1; i >= 0; i--) {
          const hit = appliedByKey.get(`${records[i]!.nodeId}\0${records[i]!.attempt}`);
          if (hit) {
            savedStep = hit as unknown as ObjectValue;
            break;
          }
        }
        let bulkEnteredStepApproval = false;
        for (const { body: record, nodeId, attempt, simulated, attestedLive, childProvenance } of records) {
          const hit = appliedByKey.get(`${nodeId}\0${attempt}`);
          if (!hit) continue;
          if (simulated) simulatedStepIdsToPersist.push(hit.id);
          if (attestedLive) liveStepIdsToPersist.push(hit.id);
          if (childProvenance) childProvenanceToPersist.push([hit.id, childProvenance]);
          if (record.status === 'waiting_approval' && hit.prev_status !== 'waiting_approval') {
            await stampApprovalEnteredInTx(hit.id);
            bulkEnteredStepApproval = true;
          }
        }
        if (bulkEnteredStepApproval) {
          await flushBatchApprovalEnqueueInTx();
        }
        for (const { body: record, nodeId, attempt } of records) {
          const hit = appliedByKey.get(`${nodeId}\0${attempt}`);
          if (!hit) continue;
          await applyRunTransition(record, nodeId);
        }
      } else {
        for (const { body: record, nodeId, attempt, simulated, attestedLive, childProvenance } of records) {
          const step = await client.query<ObjectValue>(
            `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,input_sha256,output_sha256,output_blob_ref,output_json,ledger_action_id,ledger_receipt_id,duration_ms,error_summary,started_at,finished_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,COALESCE($15::timestamptz,${batch ? 'clock_timestamp()' : 'now()'}),$16)
             ON CONFLICT (org_id,run_record_id,node_id,attempt) DO UPDATE SET
               status=EXCLUDED.status,input_sha256=EXCLUDED.input_sha256,output_sha256=EXCLUDED.output_sha256,
               output_blob_ref=EXCLUDED.output_blob_ref,output_json=EXCLUDED.output_json,
               ledger_action_id=COALESCE(fl_run_steps.ledger_action_id,EXCLUDED.ledger_action_id),
               ledger_receipt_id=COALESCE(fl_run_steps.ledger_receipt_id,EXCLUDED.ledger_receipt_id),
               duration_ms=EXCLUDED.duration_ms,error_summary=EXCLUDED.error_summary,finished_at=EXCLUDED.finished_at
             WHERE fl_run_steps.status NOT IN ('succeeded','failed','cancelled') RETURNING ${batch ? 'id' : '*'}, (xmax = 0) AS is_new, OLD.status AS prev_status`,
            [randomUUID(), orgId, runRow.id, nodeId, attempt, record.status, record.input_sha256 ?? null,
              record.output_sha256 ?? null, record.output_blob_ref ?? null, record.output_json === undefined || record.output_json === null ? null : JSON.stringify(record.output_json),
              record.ledger_action_id ?? null, record.ledger_receipt_id ?? null, record.duration_ms ?? null, record.error_summary ?? null,
              record.started_at ?? null, record.finished_at ?? null],
          );
          if (!step.rows[0]) {
            if (batch) continue;
            const existing = await client.query<ObjectValue>('SELECT * FROM fl_run_steps WHERE run_record_id=$1 AND node_id=$2 AND attempt=$3', [runRow.id, nodeId, attempt]);
            const existingRow = existing.rows[0];
            const simIds = existingRow && typeof existingRow.id === 'string'
              ? await loadSimulatedStepIdsInTx(client, String(runRow.id))
              : null;
            const liveIds = existingRow && typeof existingRow.id === 'string'
              ? await loadLiveStepIdsInTx(client, String(runRow.id))
              : null;
            return {
              terminal: true as const,
              step: existingRow,
              stepSimulated: Boolean(existingRow && typeof existingRow.id === 'string' && simIds?.has(existingRow.id)),
              stepAttestedLive: Boolean(existingRow && typeof existingRow.id === 'string' && liveIds?.has(existingRow.id)),
            };
          }
          savedStep = step.rows[0];
          if (simulated && typeof step.rows[0].id === 'string') {
            simulatedStepIdsToPersist.push(step.rows[0].id);
          }
          if (attestedLive && typeof step.rows[0].id === 'string') {
            liveStepIdsToPersist.push(step.rows[0].id);
          }
          if (childProvenance && typeof step.rows[0].id === 'string') {
            childProvenanceToPersist.push([step.rows[0].id, childProvenance]);
          }
          const enteredStepApproval =
            record.status === 'waiting_approval' &&
            step.rows[0].prev_status !== 'waiting_approval' &&
            typeof step.rows[0].id === 'string';
          if (enteredStepApproval) {
            await stampApprovalEnteredInTx(String(step.rows[0].id));
          }
          if (step.rows[0].is_new !== false) {
            newStepsCount++;
          }
          await applyRunTransition(record, nodeId);
          if (enteredStepApproval && records.length > 1) {
            await flushBatchApprovalEnqueueInTx();
          }
        }
      }
      if (simulatedStepIdsToPersist.length > 0) {
        await persistSimulatedStepIdsInTx(client, orgId, String(runRow.id), simulatedStepIdsToPersist);
      }
      if (liveStepIdsToPersist.length > 0) {
        await persistLiveStepIdsInTx(client, orgId, String(runRow.id), liveStepIdsToPersist);
      }
      if (childProvenanceToPersist.length > 0) {
        await persistStepChildProvenanceInTx(client, orgId, String(runRow.id), childProvenanceToPersist);
      }
      let savedStepSimulated = false;
      let savedStepAttestedLive = false;
      if (!batch && savedStep) {
        const savedId = typeof savedStep.id === 'string' ? savedStep.id : '';
        if (savedId && simulatedStepIdsToPersist.includes(savedId)) {
          savedStepSimulated = true;
        } else if (savedId && savedStep.is_new === false) {
          const simIds = await loadSimulatedStepIdsInTx(client, String(runRow.id));
          savedStepSimulated = simIds.has(savedId);
        }
        if (savedId && liveStepIdsToPersist.includes(savedId)) {
          savedStepAttestedLive = true;
        } else if (savedId && savedStep.is_new === false) {
          const liveIds = await loadLiveStepIdsInTx(client, String(runRow.id));
          savedStepAttestedLive = liveIds.has(savedId);
        }
      }
      if (newStepsCount > 0) {
        await recordStepUsage(client, orgId, newStepsCount, deps.nowSec?.() ?? Math.floor(Date.now() / 1000));
      }
      let errorLaunch: (StartWorkflowRequest & { attemptRunId: string }) | null = null;
      if (failure) {
        const target = await client.query<{ failed_slug: string; error_flow_id: string; error_flow_slug: string; error_version_id: string; error_definition: ObjectValue; error_version_created_at?: unknown }>(
          `SELECT f.slug AS failed_slug, ef.id AS error_flow_id, ef.slug AS error_flow_slug, ef.active_version_id AS error_version_id, ev.definition_json AS error_definition, ev.published_at AS error_version_created_at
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
              const strictMarker = await hasStrictHttpV1Marker(client, ef.error_version_id);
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
                strictHttpV1: resolveStrictHttpV1(ef.error_definition, subflows, ef.error_version_created_at, strictMarker),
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
      if (hasCallbackTransition) {
        const enq = await safeEnqueueAgentCallbacksInTx(client, orgId, [String(runRow.id)], callbackNowSec());
        if (enq > 0) queueDrainOnCommit(client, orgId);
      }
      return { terminal: false as const, runRecordId: String(runRow.id), step: savedStep, stepSimulated: savedStepSimulated, stepAttestedLive: savedStepAttestedLive, errorLaunch };
    });
    if (result?.terminal) return c.json({ ok: false, error: 'step_already_terminal', step: result.step ? normalizeStepRow(result.step, result.stepSimulated, { isAttestedLive: result.stepAttestedLive }) : result.step }, 409);
    if (!result) return c.json({ ok: false, error: 'not_found' }, 404);
    notifyRunUpdate(orgId, result.runRecordId);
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
          await withCallbackCommitTx(orgId, client => markRunStartFailedAndRefund(client, orgId, launch.runRecordId!, attemptRunId, summary, deps.nowSec?.() ?? Math.floor(Date.now() / 1000)));
        } else if (isConfirmedStarted(error)) {
          await withOrgTx(deps.pool, orgId, client => markRunConfirmedStartedUnrecorded(client, launch.runRecordId!, attemptRunId));
        } else {
          await withOrgTx(deps.pool, orgId, client => markRunUncertainStart(client, launch.runRecordId!, attemptRunId));
        }
      }
      if (started) {
        try {
          await withOrgTx(deps.pool, orgId, client => markRunStartedInTx(client, launch.runRecordId!, started.runId, attemptRunId));
        } catch {
          await withOrgTx(deps.pool, orgId, client => markRunConfirmedStartedUnrecorded(client, launch.runRecordId!, attemptRunId)).catch(() => {});
        }
      }
    }
    return batch ? c.json({ ok: true }) : c.json(result.step ? normalizeStepRow(result.step, result.stepSimulated, { isAttestedLive: result.stepAttestedLive }) : result.step);
  });
  return app;
}
