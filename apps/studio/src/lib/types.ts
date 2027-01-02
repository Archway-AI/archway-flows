import type { FlowValidationFinding, DryRunSimulationResult, DryRunWebhookResponse, SingleStepSimulationResult, InferredOutputField } from '@archwayai/flows-config';
import type {
  CopilotDraftRequest,
  CopilotFlowDiff,
  ExtensionManifest,
  ExtensionPicker,
  FlowTemplateDescriptor,
  JsonSchema,
  ObservedSchemaEntry,
  PinnedConnectToolDescriptor,
} from '@archwayai/flows-extensions';

import type { AnalyticsResult, AuditResult, OverlapsOutcome } from './insights-api';
export interface StudioNode extends Record<string, unknown> { id: string; type: string }
export interface StudioEdge extends Record<string, unknown> { from: string; port: string; to: string }
export interface StudioStickyNote extends Record<string, unknown> { id: string; text: string; x?: number; y?: number }
export interface StudioFlow extends Record<string, unknown> {
  schema: string;
  slug: string;
  title: string;
  description?: string;
  tenant?: { connectProfileSlug?: string; consentPolicy?: { cancelOnWithdrawal?: boolean }; [key: string]: unknown };
  errorFlowSlug?: string;
  trigger: StudioNode;
  nodes: StudioNode[];
  edges: StudioEdge[];
  pinData?: Record<string, unknown>;
  ui?: { positions?: Record<string, { x: number; y: number }>; notes?: StudioStickyNote[]; [key: string]: unknown };
}
export interface StudioNodeData extends Record<string, unknown> { node: StudioNode; label?: string }
export type PaletteCategory = 'Triggers' | 'Control flow' | 'Data shaping' | 'Governance' | 'HTTP & webhooks' | 'AI & compute' | 'Extensions' | 'Connect tools';
export interface PaletteItem {
  id: string;
  title: string;
  /** Extra words the step search matches. Never shown. */
  searchTerms?: string;
  category: PaletteCategory;
  type: string;
  description?: string;
  appSlug?: string;
  toolName?: string;
  sideEffects?: 'none' | 'idempotent' | 'non_idempotent';
  defaultRisk?: 'low' | 'standard' | 'high';
  extensionId?: string;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  schemaHash?: string;
  pickers?: readonly ExtensionPicker[];
  defaults?: Record<string, unknown>;
  [key: string]: unknown;
}
export interface ValidationSummary {
  ok: boolean;
  errorCount: number;
  warningCount: number;
  findings: readonly FlowValidationFinding[];
  findingsByNode: Map<string, FlowValidationFinding[]>;
  globalFindings: FlowValidationFinding[];
}
export type StudioRunStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'waiting_approval' | 'cancelled' | 'skipped' | string;
export type PersistedStepProvenance = 'simulated' | 'live' | 'unattested' | 'internal';
export type SimulationExecutionKind = 'executed' | 'simulated' | 'pinned' | 'suppressed' | 'skipped';

export interface StudioSimulationProvenanceSummary {
  readonly executed: number;
  readonly simulated: number;
  readonly pinned: number;
  readonly suppressed: number;
  readonly skipped: number;
  readonly executedExternalWrites: number;
  readonly inconclusive: readonly string[];
  readonly missingFixtures?: readonly string[];
}

export interface StudioSingleStepSimulationResult extends SingleStepSimulationResult {
  readonly executionKind?: SimulationExecutionKind;
  readonly inconclusive?: boolean;
  readonly dependsOnSyntheticSteps?: readonly string[];
  readonly missingFixtures?: readonly string[];
}

export interface StudioRunStep {
  id?: string;
  nodeId: string;
  attempt?: number;
  flowVersionId?: string;
  toolName?: string;
  schemaHash?: string;
  usedPinData?: boolean;
  skippedWrite?: boolean;
  paused?: boolean;
  simulated?: boolean;
  executionKind?: SimulationExecutionKind;
  inconclusive?: boolean;
  dependsOnSyntheticSteps?: readonly string[];
  missingFixtures?: readonly string[];
  provenance?: PersistedStepProvenance;
  outputTruncated?: boolean;
  outputCleared?: boolean;
  outputBlobRef?: string;
  status: StudioRunStatus;
  type?: string;
  input?: unknown;
  output?: unknown;
  durationMs?: number;
  actionId?: string;
  receiptId?: string;
  error?: string;
}
/** What starts an automation, without the rest of its definition. */
export interface StudioTriggerSummary { type: string; eventName?: string; provider?: string }
export interface StudioLastRun {
  id: string;
  status: StudioRunStatus;
  startedAt?: string;
  finishedAt?: string;
  errorSummary?: string;
  /** The server's answer to whether a person has to approve something. */
  awaitingApproval?: boolean;
  dryRun?: boolean;
  has_simulated_steps?: boolean;
  hasSimulatedSteps?: boolean;
}
export type RunProvenanceMode = 'fully_simulated' | 'fully_live' | 'mixed' | 'none' | 'unknown';

export type ReconciliationPriority = 'financial' | 'recent';

export interface StudioRunReconciliationItemResolution {
  readonly resolvedAt: string;
  readonly resolvedBy: string;
  readonly note: string | null;
}

export interface StudioRunReconciliationIssueItem {
  readonly issueKey: string;
  readonly category: string;
  readonly stepId: string;
  readonly nodeId: string | null;
  readonly stepRecordId: string | null;
  readonly ledgerActionId: string | null;
  readonly evidenceDigest: string;
  readonly detailKind?: string | null;
  readonly settlementStatus?: string | null;
  readonly receiptId?: string | null;
  readonly toolName?: string | null;
  readonly errorSummary?: string | null;
  readonly resolved: boolean;
  readonly resolution: StudioRunReconciliationItemResolution | null;
}

export interface StudioRunReconciliationResolution {
  readonly issueKey?: string | null;
  readonly evidenceDigest?: string | null;
  readonly resolvedAt: string;
  readonly resolvedBy: string;
  readonly note: string | null;
  readonly stepId: string | null;
  readonly category: string | null;
  readonly alreadyResolved?: boolean;
}

export interface StudioRunReconciliationSummary {
  readonly paymentReconciliationCount: number;
  readonly firstPaymentStepId: string | null;
  readonly firstPaymentSettlementStatus: string | null;
  readonly firstPaymentReceiptId: string | null;
  readonly truncatedFulfillmentCount: number;
  readonly firstTruncatedStepId: string | null;
  readonly manualReviewRoutingCount?: number;
  readonly firstManualReviewRoutingStepId?: string | null;
  readonly expiredApprovalCount?: number;
  readonly firstExpiredApprovalStepId?: string | null;
  readonly declinedApprovalCount?: number;
  readonly firstDeclinedApprovalStepId?: string | null;
  readonly routedErrorCount: number;
  readonly firstRoutedErrorStepId: string | null;
  readonly firstRoutedErrorToolName: string | null;
  readonly recordedStepCount: number;
  readonly simulatedStepCount: number;
  readonly liveStepCount: number;
  readonly unattestedExternalStepCount: number;
  readonly provenanceMode: RunProvenanceMode;
  readonly items?: readonly StudioRunReconciliationIssueItem[];
  readonly unresolvedItems?: readonly StudioRunReconciliationIssueItem[];
  readonly resolvedItems?: readonly StudioRunReconciliationIssueItem[];
  readonly unresolvedCount?: number;
  readonly resolvedCount?: number;
  readonly resolved?: boolean;
  readonly resolvedAt?: string | null;
  readonly resolvedBy?: string | null;
  readonly resolutionNote?: string | null;
}

export interface StudioReconciliationPage {
  readonly runs: StudioRun[];
  readonly hasMore: boolean;
  readonly scanTruncated: boolean;
  readonly nextCursor: string | null;
  readonly priority: ReconciliationPriority;
}

export interface StudioRun {
  id: string;
  flowSlug: string;
  flowTitle?: string;
  trigger?: StudioTriggerSummary;
  /** The server's answer to whether a person has to approve something. */
  awaitingApproval?: boolean;
  /** The open approval in Action Ledger this run waits for. */
  pendingActionId?: string;
  flowVersionId?: string;
  isEmbeddedChild?: boolean;
  status: StudioRunStatus;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  errorSummary?: string;
  steps?: StudioRunStep[];
  dryRun?: boolean;
  has_simulated_steps?: boolean;
  hasSimulatedSteps?: boolean;
  provenanceMode?: RunProvenanceMode;
  provenance_mode?: RunProvenanceMode;
  reconciliationSummary?: StudioRunReconciliationSummary;
  reconciliation_summary?: StudioRunReconciliationSummary;
  reconciliationResolution?: StudioRunReconciliationResolution | null;
  reconciliation_resolution?: StudioRunReconciliationResolution | null;
  executedExternalWrites?: number;
  webhookResponse?: DryRunWebhookResponse;
  liveProviderVerified?: boolean;
  simulatedDecisionPathVerified?: boolean;
  requiredFixtures?: string[];
  provenanceSummary?: StudioSimulationProvenanceSummary;
  pinWarnings?: string[];
}
export interface StudioFlowSummary {
  slug: string;
  title: string;
  description?: string;
  status: string;
  activeVersionNum?: number;
  trigger?: StudioTriggerSummary;
  /** Null when it never ran. Missing when the server does not say. */
  lastRun?: StudioLastRun | null;
}
export interface StudioFlowVersion {
  id: string;
  version: number;
  createdAt: string;
  contentSha256: string;
  definition: StudioFlow;
  published: boolean;
}
export interface StudioRunStreamHandlers {
  onSnapshot?: (run: StudioRun, steps: StudioRunStep[]) => void;
  onStep?: (step: StudioRunStep) => void;
  onStatus?: (run: StudioRun) => void;
  onDone?: (reason: string) => void;
  onError?: (error: Error) => void;
}
export interface StudioCopilotDraftRequest {
  prompt: string;
  currentFlow?: StudioFlow;
  connectTools?: readonly PinnedConnectToolDescriptor[];
  slug?: string;
  title?: string;
  connectProfileSlug?: string;
}
export interface StudioCopilotDraftResponse {
  ok: true;
  mode: 'deterministic' | 'llm';
  summary: string;
  definition: StudioFlow;
  validation: { ok: boolean; findings: readonly FlowValidationFinding[] };
  simulation: DryRunSimulationResult;
  diff: CopilotFlowDiff;
  usedTools: string[];
}
export interface StudioConnectToolsDiscoveryMeta {
  mode?: 'live' | 'demo' | 'catalog' | string;
  runtimeMode?: 'live' | 'demo' | 'catalog' | string;
  runtime_mode?: 'live' | 'demo' | 'catalog' | string;
  demoMode?: boolean;
  demo_mode?: boolean;
  simulated?: boolean;
  [key: string]: unknown;
}
export interface StudioConnectToolsDiscovery {
  liveAvailable: boolean;
  available?: boolean;
  live_available?: boolean;
  tools: PinnedConnectToolDescriptor[];
  skippedCount: number;
  truncated: boolean;
  reason?: string;
  demoMode?: boolean;
  demo_mode?: boolean;
  simulated?: boolean;
  runtimeMode?: 'live' | 'demo' | 'catalog' | string;
  runtime_mode?: 'live' | 'demo' | 'catalog' | string;
  mode?: 'live' | 'demo' | 'catalog' | string;
  _meta?: StudioConnectToolsDiscoveryMeta;
  meta?: StudioConnectToolsDiscoveryMeta;
}
export interface StudioObservedNodeMetadata {
  type: string;
  tool?: string;
  schemaHash?: string;
  method?: string | { $expr: string };
  url?: string | { $expr: string };
  paginationMode?: string;
  paginationSignature?: string;
}
export interface StudioObservedSchemas {
  flowVersionId?: string | null;
  connectProfileSlug?: string | null;
  nodeMetadata?: Record<string, StudioObservedNodeMetadata>;
  byNodeId: Record<string, ObservedSchemaEntry>;
  byToolName: Record<string, ObservedSchemaEntry>;
  byScopedTool?: Record<string, ObservedSchemaEntry>;
  suppressedPinNodeIds?: readonly string[];
}
export interface StudioBlobUploadResult {
  readonly blobRef: {
    readonly $blobRef: {
      readonly sha256: string;
      readonly bytes: number;
      readonly orgId: string;
      readonly storageKey: string;
    };
  };
  readonly sha256: string;
  readonly bytes: number;
  readonly storageKey: string;
}
export interface StudioSimulateOptions {
  readonly triggerPayload?: Record<string, unknown>;
}
export type TriggerEndpointKind = 'webhook' | 'form' | 'chat' | 'email';
export interface MintedTriggerEndpoint {
  readonly kind: TriggerEndpointKind;
  readonly token: string;
  readonly ingressPath: string;
  readonly subscriptionId?: string;
  readonly provider?: string;
  readonly requiresSecretRef?: boolean;
  readonly signatureHeader?: string;
}
export interface StartFlowRunResult {
  readonly runId?: string;
  readonly workflowId?: string;
  readonly status?: string;
}
export type FlowLifecycleStatus = 'active' | 'inactive' | 'paused';
export interface HumanApprovalResult {
  readonly ok: boolean;
  readonly runId?: string;
  readonly actionId: string;
  readonly decision: 'approved' | 'declined';
}
export interface StudioDataSource {
  /** Standalone publication rejects drafts using unavailable optional steps. */
  readonly blocksUnavailableOptionalSteps?: boolean;
  listFlowSummaries(): Promise<StudioFlowSummary[]>;
  listFlows(): Promise<StudioFlow[]>;
  getFlow(slug: string): Promise<StudioFlow>;
  getServerPinData?(slug: string): Promise<Record<string, unknown>>;
  getLoadedVersionId?(slug: string): string | undefined;
  getLoadedVersionPinData?(slug: string): Record<string, unknown> | undefined;
  createNewFlow?(flow: StudioFlow): Promise<StudioFlow>;
  saveDraft(flow: StudioFlow): Promise<StudioFlow>;
  saveDraftWithVersion?(flow: StudioFlow): Promise<{ flow: StudioFlow; versionId?: string }>;
  publishFlow(slug: string, versionId?: string): Promise<void>;
  startRun?(slug: string, payload?: Record<string, unknown>): Promise<StartFlowRunResult>;
  setFlowStatus?(slug: string, status: FlowLifecycleStatus): Promise<void>;
  deleteFlow?(slug: string): Promise<void>;
  mintTriggerEndpoint?(
    slug: string,
    kind: TriggerEndpointKind,
    options?: { webhookSecretRef?: string },
  ): Promise<MintedTriggerEndpoint>;
  submitApproval?(
    runId: string,
    input: { actionId: string; decision: 'approved' | 'declined'; reason?: string },
  ): Promise<HumanApprovalResult>;
  listVersions?(slug: string): Promise<StudioFlowVersion[]>;
  listTemplates?(): Promise<FlowTemplateDescriptor[]>;
  copiedFrom?(slug: string): string | undefined;
  createFlowFromTemplate?(templateSlug: string, newSlug: string, title: string): Promise<StudioFlow>;
  setPinData?(slug: string, nodeId: string, payload: unknown | null): Promise<void>;
  listRuns(filters?: { flow?: string; status?: string }): Promise<StudioRun[]>;
  listReconciliationRuns?(filters?: {
    flow?: string;
    limit?: number;
    includeResolved?: boolean;
    cursor?: string;
    priority?: ReconciliationPriority;
  }): Promise<StudioRun[]>;
  listReconciliationRunsPage?(filters?: {
    flow?: string;
    limit?: number;
    includeResolved?: boolean;
    cursor?: string;
    priority?: ReconciliationPriority;
  }): Promise<StudioReconciliationPage>;
  resolveReconciliation?(
    runId: string,
    input?: { note?: string; stepId?: string; category?: string; evidenceDigest?: string; issueKey?: string },
  ): Promise<StudioRunReconciliationResolution>;
  loadRunRecord?(id: string): Promise<import('./wave5c-api').ProvenanceView>;
  stopRun?(id: string): Promise<{ ok: boolean; error?: string }>;
  getRun(id: string): Promise<StudioRun>;
  getRunSteps(id: string): Promise<StudioRunStep[]>;
  subscribeRunStream?(id: string, handlers: StudioRunStreamHandlers): () => void;
  replayRun(id: string, fromNodeId: string, overridePolicy?: boolean, idempotencyKey?: string): Promise<unknown>;
  simulateFlow(slug: string, options?: StudioSimulateOptions): Promise<StudioRun>;
  testStep?(
    slug: string,
    nodeId: string,
    options?: {
      definition?: StudioFlow;
      pinData?: Record<string, unknown>;
      triggerPayload?: unknown;
      ignoreTargetPin?: boolean;
    },
  ): Promise<StudioSingleStepSimulationResult>;
  uploadBlob?(contentBase64: string): Promise<StudioBlobUploadResult>;
  blobDownloadUrl?(sha256: string): string;
  draftWithCopilot?(request: StudioCopilotDraftRequest): Promise<StudioCopilotDraftResponse>;
  listExtensions(): Promise<ExtensionManifest[]>;
  listConnectTools?(profileSlug: string, options?: { refresh?: boolean }): Promise<StudioConnectToolsDiscovery>;
  getObservedSchemas?(slug: string): Promise<StudioObservedSchemas>;
  fetchFlowAnalytics?(slug: string, windowDays?: number): Promise<AnalyticsResult>;
  runServerAudit?(slug: string, definition?: StudioFlow): Promise<AuditResult>;
  fetchFlowOverlaps?(): Promise<OverlapsOutcome>;
}
export type { CopilotDraftRequest, CopilotFlowDiff, DryRunSimulationResult, SingleStepSimulationResult, InferredOutputField, FlowValidationFinding, ExtensionManifest, ObservedSchemaEntry };
