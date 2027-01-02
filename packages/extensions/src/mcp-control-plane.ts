import { canonicalizeJson, scanRawSecrets } from '@archwayai/flows-config';
import type { ConsoleAuthSuccess } from './console-auth.js';
import { isObject, matchesJsonSchema, validateJsonSchema, type JsonSchema } from './json-schema.js';
import { hasMintedFlowsCredential } from './provenance-bundle.js';
import { attachSimulationVerificationSummary } from './simulation-verification.js';
import {
  CONNECT_TOOL_DIGEST_ALGORITHM,
  buildMcpEnvelopeOutputSchema,
  computeConnectorDigest,
  computeToolDigest,
  flowToMcpToolDescriptor,
  hasUnsafeMetaSecrets,
  type FlowInvocation,
  type FlowInvokeOptions,
  type JsonRpcResponse,
  type PinnedConnectToolDescriptor,
  type PublishedFlowRecord,
  type ToolAnnotations,
} from './mcp-bridge.js';

export const CONTROL_PLANE_TOOL_PREFIX = 'archway_flows_';

export type ControlPlaneAccessLevel = 'read' | 'author' | 'admin' | 'dynamic';

export type ControlPlaneToolName =
  | 'archway_flows_discover_tools'
  | 'archway_flows_emit_event'
  | 'archway_flows_export_bundle'
  | 'archway_flows_get'
  | 'archway_flows_get_run'
  | 'archway_flows_handoff'
  | 'archway_flows_import_n8n'
  | 'archway_flows_list'
  | 'archway_flows_list_runs'
  | 'archway_flows_manage_callbacks'
  | 'archway_flows_mint_trigger_token'
  | 'archway_flows_observed_schemas'
  | 'archway_flows_ops_status'
  | 'archway_flows_publish'
  | 'archway_flows_replay_run'
  | 'archway_flows_resume_run'
  | 'archway_flows_save_draft'
  | 'archway_flows_shadow_replay'
  | 'archway_flows_simulate'
  | 'archway_flows_state_kv'
  | 'archway_flows_test_step'
  | 'archway_flows_trigger_run'
  | 'archway_flows_validate'
  | 'archway_flows_wait_run';

export interface ControlPlaneToolDescriptor extends PinnedConnectToolDescriptor {
  readonly name: ControlPlaneToolName;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly annotations: ToolAnnotations;
  readonly schemaHash: string;
  readonly requiredAccess: ControlPlaneAccessLevel;
}

export class McpControlPlaneError extends Error {
  constructor(
    public readonly kind: 'forbidden' | 'invalid_params' | 'tool_error',
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'McpControlPlaneError';
  }
}

export type ControlPlaneHandoffReplyChannel =
  | { readonly kind: 'flow_event'; readonly eventName: string }
  | { readonly kind: 'signed_webhook'; readonly url: string };

export interface ControlPlaneHandoffArgs {
  readonly targetFlowSlug: string;
  readonly senderAgent: string;
  readonly responderAgent?: string;
  readonly correlationId: string;
  readonly input: Record<string, unknown>;
  readonly expectedOutputSchema?: Record<string, unknown>;
  readonly replyChannel?: ControlPlaneHandoffReplyChannel;
  readonly ttlSeconds?: number;
  readonly idempotencyKey?: string;
}

export interface ControlPlaneMcpHandlers {
  readonly auth: ConsoleAuthSuccess;
  listFlows(orgId: string, args: { status?: string }): Promise<Record<string, unknown>>;
  getFlow(orgId: string, args: { slug: string }): Promise<Record<string, unknown>>;
  discoverTools(
    orgId: string,
    args: { connectProfileSlug: string; includeWebhookProviders?: boolean; refresh?: boolean },
  ): Promise<Record<string, unknown>>;
  getObservedSchemas(orgId: string, args: { slug: string }): Promise<Record<string, unknown>>;
  validateFlow(orgId: string, args: { definition: Record<string, unknown> }): Promise<Record<string, unknown>>;
  importN8n(
    orgId: string,
    args: { workflow: Record<string, unknown>; slug?: string; title?: string; connectProfileSlug?: string },
  ): Promise<Record<string, unknown>>;
  saveDraft(
    orgId: string,
    args: { definition: Record<string, unknown>; createOnly?: boolean },
    auth: ConsoleAuthSuccess,
  ): Promise<Record<string, unknown>>;
  testStep(
    orgId: string,
    args: {
      slug: string;
      nodeId: string;
      flowVersionId?: string;
      definition?: Record<string, unknown>;
      pinData?: Record<string, unknown>;
      triggerPayload?: unknown;
      ignoreTargetPin?: boolean;
    },
    auth: ConsoleAuthSuccess,
  ): Promise<Record<string, unknown>>;
  simulateFlow(
    orgId: string,
    args: {
      slug: string;
      flowVersionId?: string;
      pinData?: Record<string, unknown>;
      triggerPayload?: unknown;
    },
    auth: ConsoleAuthSuccess,
  ): Promise<Record<string, unknown>>;
  publishFlow(
    orgId: string,
    args: { slug: string; flowVersionId: string; confirm: true },
    auth: ConsoleAuthSuccess,
  ): Promise<Record<string, unknown>>;
  triggerRun(
    orgId: string,
    args: {
      slug: string;
      payload?: Record<string, unknown>;
      mode?: 'sync' | 'async';
      waitTimeoutMs?: number;
      idempotencyKey?: string;
    },
    auth: ConsoleAuthSuccess,
  ): Promise<Record<string, unknown>>;
  listRuns(
    orgId: string,
    args: { flowSlug?: string; status?: string; limit?: number },
  ): Promise<Record<string, unknown>>;
  getRun(
    orgId: string,
    args: { runId: string; includeSteps?: boolean },
  ): Promise<Record<string, unknown>>;
  waitRun(
    orgId: string,
    args: { runId: string; timeoutMs?: number },
  ): Promise<Record<string, unknown>>;
  mintTriggerToken?(
    orgId: string,
    args: { slug: string; kind: 'webhook' | 'form' | 'chat'; webhookSecretRef?: string; confirm: true },
    auth: ConsoleAuthSuccess,
  ): Promise<Record<string, unknown>>;
  replayRun?(
    orgId: string,
    args: { runId: string; fromNodeId: string; overridePolicy?: boolean; idempotencyKey?: string; confirm: true },
    auth: ConsoleAuthSuccess,
  ): Promise<Record<string, unknown>>;
  resumeRun?(
    orgId: string,
    args: { runId: string; eventName: string; payload: Record<string, unknown>; correlationKey?: string; eventId?: string },
    auth: ConsoleAuthSuccess,
  ): Promise<Record<string, unknown>>;
  stateKv?(
    orgId: string,
    args: { op: 'get' | 'set' | 'delete' | 'list'; namespace: string; key?: string; value?: unknown; ttlSeconds?: number; limit?: number; cursor?: string },
    auth: ConsoleAuthSuccess,
  ): Promise<Record<string, unknown>>;
  emitEvent?(
    orgId: string,
    args: { eventName: string; eventId: string; payload: Record<string, unknown>; personKey?: string; confirm: true },
    auth: ConsoleAuthSuccess,
  ): Promise<Record<string, unknown>>;
  opsStatus?(
    orgId: string,
    args: { flowSlug?: string; limit?: number },
  ): Promise<Record<string, unknown>>;
  exportBundle?(
    orgId: string,
    args: { runId: string },
  ): Promise<Record<string, unknown>>;
  shadowReplay?(
    orgId: string,
    args: { slug: string; definition?: Record<string, unknown>; versionId?: string; limit?: number; runIds?: string[] },
    auth: ConsoleAuthSuccess,
  ): Promise<Record<string, unknown>>;
  handoff?(
    orgId: string,
    args: ControlPlaneHandoffArgs,
    auth: ConsoleAuthSuccess,
  ): Promise<Record<string, unknown>>;
  manageCallbacks?(
    orgId: string,
    args: { op: 'list' | 'register' | 'delete'; id?: string; url?: string; events?: ('run.completed' | 'run.failed' | 'run.waiting_approval')[]; flowSlug?: string; confirm?: boolean },
    auth: ConsoleAuthSuccess,
  ): Promise<Record<string, unknown>>;
}

export interface AgentMcpServices extends ControlPlaneMcpHandlers {
  listPublishedMcpFlows(orgId: string): Promise<readonly PublishedFlowRecord[]> | readonly PublishedFlowRecord[];
  invokePublishedMcpFlow(
    orgId: string,
    toolName: string,
    args: Record<string, unknown>,
    auth: ConsoleAuthSuccess,
    options?: FlowInvokeOptions,
  ): Promise<FlowInvocation> | FlowInvocation;
  onSkippedFlow?: (record: PublishedFlowRecord, error: unknown) => void;
}

const SLUG_PATTERN = '^[a-z][a-z0-9-]{1,62}$';
const PROFILE_PATTERN = '^[a-z][a-z0-9_-]{1,62}$';
const NODE_ID_PATTERN = '^[a-z_][a-z0-9_]{0,62}$';
const SAFE_ID_PATTERN = '^[A-Za-z0-9_.:-]{1,128}$';
const EVENT_NAME_PATTERN = '^[a-z][a-z0-9_]{0,127}$';
const HOLD_EVENT_NAME_PATTERN = '^[A-Za-z][A-Za-z0-9_.:-]{0,127}$';
const EVENT_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$';
const AGENT_KV_NAMESPACE_PATTERN = '^agent:[a-z0-9][a-z0-9._-]{0,63}$';
const AGENT_KV_KEY_PATTERN = '^[A-Za-z0-9._:/-]{1,128}$';
const CALLBACK_ID_PATTERN = '^[a-z0-9][a-z0-9_-]{0,63}$';
const SECRET_REF_PATTERN = '^(env|custody|connect|vault|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}$';
const AGENT_ID_PATTERN = '^[a-z0-9][a-z0-9_.-]{1,62}$';
const CALLBACK_EVENTS = ['run.completed', 'run.failed', 'run.waiting_approval'];
const MINTED_TRIGGER_TOKEN_RE = /^fl[wfc]_[A-Za-z0-9_-]{32}$/;
const MINTED_CALLBACK_SECRET_RE = /^flcb_[A-Za-z0-9_-]{32}$/;
const RUN_STATUSES = [
  'pending',
  'queued',
  'running',
  'waiting',
  'waiting_approval',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'start_failed',
];

const READ_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const AUTHOR_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const HANDOFF_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

const WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

function makeDescriptor(spec: {
  name: ControlPlaneToolName;
  description: string;
  inputSchema: JsonSchema;
  annotations: ToolAnnotations;
  requiredAccess: ControlPlaneAccessLevel;
}): ControlPlaneToolDescriptor {
  if (!validateJsonSchema(spec.inputSchema) || spec.inputSchema.type !== 'object') {
    throw new Error(`Invalid control plane MCP tool input schema for ${spec.name}`);
  }
  const pinned: PinnedConnectToolDescriptor = {
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    annotations: spec.annotations,
  };
  return {
    ...spec,
    schemaHash: computeToolDigest(pinned),
  };
}

export const CONTROL_PLANE_MCP_TOOLS: readonly ControlPlaneToolDescriptor[] = [
  makeDescriptor({
    name: 'archway_flows_discover_tools',
    description: 'Discover live Archway Connect tools, schemas, and pinned digests for a Connect profile.',
    requiredAccess: 'dynamic',
    annotations: { ...READ_ANNOTATIONS, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        connectProfileSlug: { type: 'string', pattern: PROFILE_PATTERN },
        includeWebhookProviders: { type: 'boolean' },
        refresh: { type: 'boolean' },
      },
      required: ['connectProfileSlug'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_emit_event',
    description: 'Emit a deduplicated custom domain event into active connections_event flows in this organization.',
    requiredAccess: 'admin',
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        eventName: { type: 'string', pattern: EVENT_NAME_PATTERN },
        eventId: { type: 'string', pattern: EVENT_ID_PATTERN },
        payload: { type: 'object' },
        personKey: { type: 'string', minLength: 1, maxLength: 128 },
        confirm: { type: 'boolean', const: true },
      },
      required: ['eventName', 'eventId', 'payload', 'confirm'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_export_bundle',
    description: 'Export a secret-free, hash-chained provenance bundle for a run that auditors can verify offline.',
    requiredAccess: 'read',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_get',
    description: 'Fetch a flow definition, version metadata, status, and pinned fixtures by slug.',
    requiredAccess: 'read',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', pattern: SLUG_PATTERN },
      },
      required: ['slug'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_get_run',
    description: 'Fetch execution status, timing, step outputs, and Action Ledger receipt IDs for a run.',
    requiredAccess: 'read',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
        includeSteps: { type: 'boolean' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_handoff',
    description: 'Hand work to a published flow as a signed archway.flows.agent-handoff.v1 envelope and start it durably.',
    requiredAccess: 'author',
    annotations: HANDOFF_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        targetFlowSlug: { type: 'string', pattern: SLUG_PATTERN },
        senderAgent: { type: 'string', pattern: AGENT_ID_PATTERN },
        responderAgent: { type: 'string', pattern: AGENT_ID_PATTERN },
        correlationId: { type: 'string', pattern: AGENT_ID_PATTERN },
        input: { type: 'object' },
        expectedOutputSchema: { type: 'object' },
        replyChannel: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['flow_event', 'signed_webhook'] },
            eventName: { type: 'string', pattern: EVENT_NAME_PATTERN },
            url: { type: 'string', minLength: 12, maxLength: 512 },
          },
          required: ['kind'],
          additionalProperties: false,
        },
        ttlSeconds: { type: 'integer', minimum: 30, maximum: 86400 },
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
      },
      required: ['targetFlowSlug', 'senderAgent', 'correlationId', 'input'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_import_n8n',
    description: 'Convert an n8n workflow JSON export into a strictly validated Archway Flow definition without saving.',
    requiredAccess: 'read',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        workflow: { type: 'object' },
        slug: { type: 'string', pattern: SLUG_PATTERN },
        title: { type: 'string', minLength: 1, maxLength: 160 },
        connectProfileSlug: { type: 'string', pattern: PROFILE_PATTERN },
      },
      required: ['workflow'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_list',
    description: 'List flows in the organization with status, trigger type, and active version number.',
    requiredAccess: 'read',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['active', 'draft', 'inactive'] },
      },
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_list_runs',
    description: 'List recent automation runs in the organization with optional flow slug and status filters.',
    requiredAccess: 'read',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        flowSlug: { type: 'string', pattern: SLUG_PATTERN },
        status: { type: 'string', enum: RUN_STATUSES },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_manage_callbacks',
    description: 'List, register, or delete signed HTTPS outbound wakeup callbacks for run completion, failure, or approval waits.',
    requiredAccess: 'dynamic',
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['list', 'register', 'delete'] },
        id: { type: 'string', pattern: CALLBACK_ID_PATTERN },
        url: { type: 'string', format: 'uri', maxLength: 512 },
        events: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', enum: CALLBACK_EVENTS } },
        flowSlug: { type: 'string', pattern: SLUG_PATTERN },
        confirm: { type: 'boolean' },
      },
      required: ['op'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_mint_trigger_token',
    description: 'Mint or rotate a webhook, form, or chat ingress trigger token for an active flow.',
    requiredAccess: 'admin',
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', pattern: SLUG_PATTERN },
        kind: { type: 'string', enum: ['webhook', 'form', 'chat'] },
        webhookSecretRef: { type: 'string', pattern: SECRET_REF_PATTERN },
        confirm: { type: 'boolean', const: true },
      },
      required: ['slug', 'kind', 'confirm'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_observed_schemas',
    description: 'Inspect inferred structural output schemas for a flow from pinned fixtures and succeeded runs.',
    requiredAccess: 'read',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', pattern: SLUG_PATTERN },
      },
      required: ['slug'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_ops_status',
    description: 'Inspect organization quota limits, daily and monthly usage meters, active run count, pending approval runs, and recent failures.',
    requiredAccess: 'read',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        flowSlug: { type: 'string', pattern: SLUG_PATTERN },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_publish',
    description: 'Publish a specific validated flow version to activate its trigger and schedules.',
    requiredAccess: 'admin',
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', pattern: SLUG_PATTERN },
        flowVersionId: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
        confirm: { type: 'boolean', const: true },
      },
      required: ['slug', 'flowVersionId', 'confirm'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_replay_run',
    description: 'Replay a historical run from a specific node with fail-closed non-idempotent effect protection.',
    requiredAccess: 'admin',
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
        fromNodeId: { type: 'string', pattern: NODE_ID_PATTERN },
        overridePolicy: { type: 'boolean' },
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
        confirm: { type: 'boolean', const: true },
      },
      required: ['runId', 'fromNodeId', 'confirm'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_resume_run',
    description: 'Deliver a hold_until or human-input event signal to resume a paused workflow run without approving Action Ledger warrants.',
    requiredAccess: 'admin',
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
        eventName: { type: 'string', pattern: HOLD_EVENT_NAME_PATTERN },
        payload: { type: 'object' },
        correlationKey: { type: 'string', minLength: 1, maxLength: 128 },
        eventId: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
      },
      required: ['runId', 'eventName', 'payload'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_save_draft',
    description: 'Create a new flow or save a validated draft version after strict schema and secret checks.',
    requiredAccess: 'author',
    annotations: AUTHOR_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        definition: { type: 'object' },
        createOnly: { type: 'boolean' },
      },
      required: ['definition'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_shadow_replay',
    description: 'Replay recent historical runs against a candidate definition in zero-write shadow mode and report route, status and blocked side-effect diffs.',
    requiredAccess: 'author',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', pattern: SLUG_PATTERN },
        definition: { type: 'object' },
        versionId: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
        runIds: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
        },
      },
      required: ['slug'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_simulate',
    description: 'Dry-run a flow deterministically with zero external writes and return step traces.',
    requiredAccess: 'dynamic',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', pattern: SLUG_PATTERN },
        flowVersionId: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
        pinData: { type: 'object' },
        triggerPayload: { type: 'object' },
      },
      required: ['slug'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_state_kv',
    description: 'Read, write, list, or delete durable secret-free cross-run state in isolated agent:* namespaces.',
    requiredAccess: 'dynamic',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['get', 'set', 'delete', 'list'] },
        namespace: { type: 'string', pattern: AGENT_KV_NAMESPACE_PATTERN },
        key: { type: 'string', pattern: AGENT_KV_KEY_PATTERN },
        value: {},
        ttlSeconds: { type: 'integer', minimum: 1, maximum: 2592000 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        cursor: { type: 'string', pattern: AGENT_KV_KEY_PATTERN },
      },
      required: ['op', 'namespace'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_test_step',
    description: 'Dry-run a single flow node against upstream fixtures with zero external writes.',
    requiredAccess: 'dynamic',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', pattern: SLUG_PATTERN },
        nodeId: { type: 'string', pattern: NODE_ID_PATTERN },
        flowVersionId: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
        definition: { type: 'object' },
        pinData: { type: 'object' },
        triggerPayload: { type: 'object' },
        ignoreTargetPin: { type: 'boolean' },
      },
      required: ['slug', 'nodeId'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_trigger_run',
    description: 'Start a published manual or mcp_tool flow on Temporal in sync inline mode or durable async handoff mode.',
    requiredAccess: 'dynamic',
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', pattern: SLUG_PATTERN },
        payload: { type: 'object' },
        mode: { type: 'string', enum: ['sync', 'async'] },
        waitTimeoutMs: { type: 'integer', minimum: 100, maximum: 15000 },
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
      },
      required: ['slug'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_validate',
    description: 'Validate a candidate archway.flows.definition.v1 JSON strictly against static rules, secrets, and Connect schemas.',
    requiredAccess: 'read',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        definition: { type: 'object' },
      },
      required: ['definition'],
      additionalProperties: false,
    },
  }),
  makeDescriptor({
    name: 'archway_flows_wait_run',
    description: 'Wait up to 15 seconds for an async or approval-gated run to complete or pause for approval.',
    requiredAccess: 'read',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', minLength: 1, maxLength: 128, pattern: SAFE_ID_PATTERN },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 15000 },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  }),
];

const CONTROL_PLANE_BY_NAME = new Map<string, ControlPlaneToolDescriptor>(
  CONTROL_PLANE_MCP_TOOLS.map(tool => [tool.name, tool]),
);

const READ_ROLES = new Set(['owner', 'admin', 'editor', 'member', 'viewer']);
const AUTHOR_ROLES = new Set(['owner', 'admin', 'editor']);
const ADMIN_ROLES = new Set(['owner', 'admin']);

function canReadMcp(auth: ConsoleAuthSuccess): boolean {
  return (
    READ_ROLES.has(auth.orgRole) &&
    (auth.scopes.includes('flows:read') || auth.firstPartyProfileSession === true)
  );
}

function canAuthorMcp(auth: ConsoleAuthSuccess): boolean {
  return (
    AUTHOR_ROLES.has(auth.orgRole) &&
    (auth.scopes.includes('flows:write') || auth.firstPartyProfileSession === true)
  );
}

function canAdminMcp(auth: ConsoleAuthSuccess): boolean {
  return (
    ADMIN_ROLES.has(auth.orgRole) &&
    (auth.scopes.includes('flows:write') || auth.firstPartyProfileSession === true)
  );
}

function formatControlPlaneToolEntry(descriptor: ControlPlaneToolDescriptor) {
  return {
    name: descriptor.name,
    description: descriptor.description,
    inputSchema: descriptor.inputSchema,
    annotations: descriptor.annotations,
    _meta: {
      digest: descriptor.schemaHash,
      digestAlgorithm: CONNECT_TOOL_DIGEST_ALGORITHM,
      surface: 'control-plane',
    },
  };
}

function assertControlPlaneAccess(
  descriptor: ControlPlaneToolDescriptor,
  args: Record<string, unknown>,
  auth: ConsoleAuthSuccess,
): void {
  if (descriptor.requiredAccess === 'read') {
    if (!canReadMcp(auth)) throw new McpControlPlaneError('forbidden', 'Forbidden');
    return;
  }
  if (descriptor.requiredAccess === 'author') {
    if (!canAuthorMcp(auth)) throw new McpControlPlaneError('forbidden', 'Forbidden');
    return;
  }
  if (descriptor.requiredAccess === 'admin') {
    if (!canAdminMcp(auth)) throw new McpControlPlaneError('forbidden', 'Forbidden');
    return;
  }
  if (descriptor.name === 'archway_flows_discover_tools') {
    if (args.refresh === true) {
      if (!canAuthorMcp(auth)) throw new McpControlPlaneError('forbidden', 'Forbidden');
    } else if (!canReadMcp(auth)) {
      throw new McpControlPlaneError('forbidden', 'Forbidden');
    }
    return;
  }
  if (descriptor.name === 'archway_flows_test_step' || descriptor.name === 'archway_flows_simulate') {
    const suppliesCustomInput =
      Object.hasOwn(args, 'definition') || Object.hasOwn(args, 'pinData');
    if (suppliesCustomInput) {
      if (!canAuthorMcp(auth)) throw new McpControlPlaneError('forbidden', 'Forbidden');
    } else if (!canReadMcp(auth)) {
      throw new McpControlPlaneError('forbidden', 'Forbidden');
    }
    return;
  }
  if (descriptor.name === 'archway_flows_manage_callbacks') {
    if (args.op === 'list') {
      if (!canReadMcp(auth)) throw new McpControlPlaneError('forbidden', 'Forbidden');
    } else if (!canAdminMcp(auth)) {
      throw new McpControlPlaneError('forbidden', 'Forbidden');
    }
    return;
  }
  if (descriptor.name === 'archway_flows_state_kv') {
    if (args.op === 'get' || args.op === 'list') {
      if (!canReadMcp(auth)) throw new McpControlPlaneError('forbidden', 'Forbidden');
    } else if (!canAuthorMcp(auth)) {
      throw new McpControlPlaneError('forbidden', 'Forbidden');
    }
    return;
  }
  if (descriptor.name === 'archway_flows_trigger_run') {
    if (!canReadMcp(auth) && !canAdminMcp(auth)) {
      throw new McpControlPlaneError('forbidden', 'Forbidden');
    }
  }
}

async function dispatchControlPlaneTool(
  descriptor: ControlPlaneToolDescriptor,
  args: Record<string, unknown>,
  handlers: ControlPlaneMcpHandlers,
): Promise<Record<string, unknown>> {
  const { auth } = handlers;
  switch (descriptor.name) {
    case 'archway_flows_list':
      return handlers.listFlows(auth.orgId, {
        ...(typeof args.status === 'string' ? { status: args.status } : {}),
      });
    case 'archway_flows_get':
      return handlers.getFlow(auth.orgId, { slug: String(args.slug) });
    case 'archway_flows_discover_tools':
      return handlers.discoverTools(auth.orgId, {
        connectProfileSlug: String(args.connectProfileSlug),
        ...(typeof args.includeWebhookProviders === 'boolean'
          ? { includeWebhookProviders: args.includeWebhookProviders }
          : {}),
        ...(typeof args.refresh === 'boolean' ? { refresh: args.refresh } : {}),
      });
    case 'archway_flows_observed_schemas':
      return handlers.getObservedSchemas(auth.orgId, { slug: String(args.slug) });
    case 'archway_flows_validate':
      return handlers.validateFlow(auth.orgId, {
        definition: args.definition as Record<string, unknown>,
      });
    case 'archway_flows_import_n8n':
      return handlers.importN8n(auth.orgId, {
        workflow: args.workflow as Record<string, unknown>,
        ...(typeof args.slug === 'string' ? { slug: args.slug } : {}),
        ...(typeof args.title === 'string' ? { title: args.title } : {}),
        ...(typeof args.connectProfileSlug === 'string'
          ? { connectProfileSlug: args.connectProfileSlug }
          : {}),
      });
    case 'archway_flows_save_draft':
      return handlers.saveDraft(
        auth.orgId,
        {
          definition: args.definition as Record<string, unknown>,
          ...(typeof args.createOnly === 'boolean' ? { createOnly: args.createOnly } : {}),
        },
        auth,
      );
    case 'archway_flows_test_step':
      return handlers.testStep(
        auth.orgId,
        {
          slug: String(args.slug),
          nodeId: String(args.nodeId),
          ...(typeof args.flowVersionId === 'string' ? { flowVersionId: args.flowVersionId } : {}),
          ...(isObject(args.definition) ? { definition: args.definition } : {}),
          ...(isObject(args.pinData) ? { pinData: args.pinData } : {}),
          ...(Object.hasOwn(args, 'triggerPayload') ? { triggerPayload: args.triggerPayload } : {}),
          ...(typeof args.ignoreTargetPin === 'boolean' ? { ignoreTargetPin: args.ignoreTargetPin } : {}),
        },
        auth,
      );
    case 'archway_flows_simulate': {
      const simResult = await handlers.simulateFlow(
        auth.orgId,
        {
          slug: String(args.slug),
          ...(typeof args.flowVersionId === 'string' ? { flowVersionId: args.flowVersionId } : {}),
          ...(isObject(args.pinData) ? { pinData: args.pinData } : {}),
          ...(Object.hasOwn(args, 'triggerPayload') ? { triggerPayload: args.triggerPayload } : {}),
        },
        auth,
      );
      return attachSimulationVerificationSummary(simResult);
    }
    case 'archway_flows_publish':
      return handlers.publishFlow(
        auth.orgId,
        {
          slug: String(args.slug),
          flowVersionId: String(args.flowVersionId),
          confirm: true,
        },
        auth,
      );
    case 'archway_flows_trigger_run':
      return handlers.triggerRun(
        auth.orgId,
        {
          slug: String(args.slug),
          ...(isObject(args.payload) ? { payload: args.payload } : {}),
          ...(args.mode === 'sync' || args.mode === 'async' ? { mode: args.mode } : {}),
          ...(typeof args.waitTimeoutMs === 'number' ? { waitTimeoutMs: args.waitTimeoutMs } : {}),
          ...(typeof args.idempotencyKey === 'string' ? { idempotencyKey: args.idempotencyKey } : {}),
        },
        auth,
      );
    case 'archway_flows_list_runs':
      return handlers.listRuns(auth.orgId, {
        ...(typeof args.flowSlug === 'string' ? { flowSlug: args.flowSlug } : {}),
        ...(typeof args.status === 'string' ? { status: args.status } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      });
    case 'archway_flows_get_run':
      return handlers.getRun(auth.orgId, {
        runId: String(args.runId),
        ...(typeof args.includeSteps === 'boolean' ? { includeSteps: args.includeSteps } : {}),
      });
    case 'archway_flows_wait_run':
      return handlers.waitRun(auth.orgId, {
        runId: String(args.runId),
        ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
      });
    case 'archway_flows_emit_event':
      if (!handlers.emitEvent) throw new McpControlPlaneError('tool_error', 'emit_event_unavailable');
      return handlers.emitEvent(
        auth.orgId,
        {
          eventName: String(args.eventName),
          eventId: String(args.eventId),
          payload: args.payload as Record<string, unknown>,
          ...(typeof args.personKey === 'string' ? { personKey: args.personKey } : {}),
          confirm: true,
        },
        auth,
      );
    case 'archway_flows_manage_callbacks': {
      if (!handlers.manageCallbacks) throw new McpControlPlaneError('tool_error', 'callbacks_unavailable');
      const op = args.op as 'list' | 'register' | 'delete';
      if (op === 'list') {
        if (
          args.id !== undefined ||
          args.url !== undefined ||
          args.events !== undefined ||
          args.flowSlug !== undefined ||
          args.confirm !== undefined
        ) {
          throw new McpControlPlaneError('invalid_params', 'Invalid params');
        }
      } else if (op === 'register') {
        if (args.confirm !== true || typeof args.url !== 'string' || !Array.isArray(args.events) || args.events.length === 0) {
          throw new McpControlPlaneError('invalid_params', 'Invalid params');
        }
      } else if (op === 'delete') {
        if (
          args.confirm !== true ||
          typeof args.id !== 'string' ||
          args.url !== undefined ||
          args.events !== undefined ||
          args.flowSlug !== undefined
        ) {
          throw new McpControlPlaneError('invalid_params', 'Invalid params');
        }
      }
      return handlers.manageCallbacks(
        auth.orgId,
        {
          op,
          ...(typeof args.id === 'string' ? { id: args.id } : {}),
          ...(typeof args.url === 'string' ? { url: args.url } : {}),
          ...(Array.isArray(args.events)
            ? { events: args.events as ('run.completed' | 'run.failed' | 'run.waiting_approval')[] }
            : {}),
          ...(typeof args.flowSlug === 'string' ? { flowSlug: args.flowSlug } : {}),
          ...(typeof args.confirm === 'boolean' ? { confirm: args.confirm } : {}),
        },
        auth,
      );
    }
    case 'archway_flows_mint_trigger_token':
      if (!handlers.mintTriggerToken) throw new McpControlPlaneError('tool_error', 'mint_trigger_token_unavailable');
      return handlers.mintTriggerToken(
        auth.orgId,
        {
          slug: String(args.slug),
          kind: args.kind as 'webhook' | 'form' | 'chat',
          ...(typeof args.webhookSecretRef === 'string' ? { webhookSecretRef: args.webhookSecretRef } : {}),
          confirm: true,
        },
        auth,
      );
    case 'archway_flows_ops_status':
      if (!handlers.opsStatus) throw new McpControlPlaneError('tool_error', 'ops_status_unavailable');
      return handlers.opsStatus(auth.orgId, {
        ...(typeof args.flowSlug === 'string' ? { flowSlug: args.flowSlug } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      });
    case 'archway_flows_replay_run':
      if (!handlers.replayRun) throw new McpControlPlaneError('tool_error', 'replay_run_unavailable');
      return handlers.replayRun(
        auth.orgId,
        {
          runId: String(args.runId),
          fromNodeId: String(args.fromNodeId),
          ...(typeof args.overridePolicy === 'boolean' ? { overridePolicy: args.overridePolicy } : {}),
          ...(typeof args.idempotencyKey === 'string' ? { idempotencyKey: args.idempotencyKey } : {}),
          confirm: true,
        },
        auth,
      );
    case 'archway_flows_export_bundle':
      if (!handlers.exportBundle) throw new McpControlPlaneError('tool_error', 'export_bundle_unavailable');
      return handlers.exportBundle(auth.orgId, { runId: String(args.runId) });
    case 'archway_flows_shadow_replay':
      if (!handlers.shadowReplay) throw new McpControlPlaneError('tool_error', 'shadow_replay_unavailable');
      if (isObject(args.definition) && args.versionId !== undefined) {
        throw new McpControlPlaneError('invalid_params', 'Invalid params');
      }
      return handlers.shadowReplay(
        auth.orgId,
        {
          slug: String(args.slug),
          ...(isObject(args.definition) ? { definition: args.definition } : {}),
          ...(typeof args.versionId === 'string' ? { versionId: args.versionId } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          ...(Array.isArray(args.runIds) ? { runIds: args.runIds.map(String) } : {}),
        },
        auth,
      );
    case 'archway_flows_handoff': {
      if (!handlers.handoff) throw new McpControlPlaneError('tool_error', 'handoff_unavailable');
      const channel = isObject(args.replyChannel) ? args.replyChannel : undefined;
      if (
        channel &&
        (channel.kind === 'flow_event'
          ? typeof channel.eventName !== 'string' || channel.url !== undefined
          : typeof channel.url !== 'string' || channel.eventName !== undefined)
      ) {
        throw new McpControlPlaneError('invalid_params', 'Invalid params');
      }
      return handlers.handoff(
        auth.orgId,
        {
          targetFlowSlug: String(args.targetFlowSlug),
          senderAgent: String(args.senderAgent),
          ...(typeof args.responderAgent === 'string' ? { responderAgent: args.responderAgent } : {}),
          correlationId: String(args.correlationId),
          input: args.input as Record<string, unknown>,
          ...(isObject(args.expectedOutputSchema) ? { expectedOutputSchema: args.expectedOutputSchema } : {}),
          ...(channel?.kind === 'flow_event'
            ? { replyChannel: { kind: 'flow_event' as const, eventName: String(channel.eventName) } }
            : channel?.kind === 'signed_webhook'
              ? { replyChannel: { kind: 'signed_webhook' as const, url: String(channel.url) } }
              : {}),
          ...(typeof args.ttlSeconds === 'number' ? { ttlSeconds: args.ttlSeconds } : {}),
          ...(typeof args.idempotencyKey === 'string' ? { idempotencyKey: args.idempotencyKey } : {}),
        },
        auth,
      );
    }
    case 'archway_flows_resume_run':
      if (!handlers.resumeRun) throw new McpControlPlaneError('tool_error', 'resume_run_unavailable');
      if (String(args.eventName).includes('..')) {
        throw new McpControlPlaneError('invalid_params', 'Invalid eventName');
      }
      return handlers.resumeRun(
        auth.orgId,
        {
          runId: String(args.runId),
          eventName: String(args.eventName),
          payload: args.payload as Record<string, unknown>,
          ...(typeof args.correlationKey === 'string' ? { correlationKey: args.correlationKey } : {}),
          ...(typeof args.eventId === 'string' ? { eventId: args.eventId } : {}),
        },
        auth,
      );
    case 'archway_flows_state_kv': {
      if (!handlers.stateKv) throw new McpControlPlaneError('tool_error', 'state_kv_unavailable');
      const op = args.op as 'get' | 'set' | 'delete' | 'list';
      if (op === 'list') {
        if (args.key !== undefined || Object.hasOwn(args, 'value') || args.ttlSeconds !== undefined) {
          throw new McpControlPlaneError('invalid_params', 'Invalid params');
        }
      } else if (op === 'get' || op === 'delete') {
        if (
          typeof args.key !== 'string' ||
          Object.hasOwn(args, 'value') ||
          args.ttlSeconds !== undefined ||
          args.limit !== undefined ||
          args.cursor !== undefined
        ) {
          throw new McpControlPlaneError('invalid_params', 'Invalid params');
        }
      } else if (op === 'set') {
        if (
          typeof args.key !== 'string' ||
          !Object.hasOwn(args, 'value') ||
          args.limit !== undefined ||
          args.cursor !== undefined
        ) {
          throw new McpControlPlaneError('invalid_params', 'Invalid params');
        }
      }
      return handlers.stateKv(
        auth.orgId,
        {
          op,
          namespace: String(args.namespace),
          ...(typeof args.key === 'string' ? { key: args.key } : {}),
          ...(Object.hasOwn(args, 'value') ? { value: args.value } : {}),
          ...(typeof args.ttlSeconds === 'number' ? { ttlSeconds: args.ttlSeconds } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
        },
        auth,
      );
    }
  }
}

function parseRpcEnvelope(request: unknown):
  | { kind: 'notification' }
  | { kind: 'error'; response: JsonRpcResponse }
  | { kind: 'request'; id: string | number | null; method: string; params: unknown } {
  const validId = (id: unknown): id is string | number | null =>
    id === null || typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id));
  const id = isObject(request) && validId(request.id) ? request.id : null;
  const err = (code: number, message: string): JsonRpcResponse => ({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  });
  if (isObject(request) && typeof request.method === 'string' && (!Object.hasOwn(request, 'id') || request.id === undefined)) {
    return { kind: 'notification' };
  }
  try {
    canonicalizeJson(request);
  } catch {
    return { kind: 'error', response: err(-32600, 'Invalid Request') };
  }
  if (
    !isObject(request) ||
    request.jsonrpc !== '2.0' ||
    typeof request.method !== 'string' ||
    ('id' in request && !validId(request.id)) ||
    Object.keys(request).some(k => !['jsonrpc', 'method', 'id', 'params'].includes(k))
  ) {
    return { kind: 'error', response: err(-32600, 'Invalid Request') };
  }
  return { kind: 'request', id, method: request.method, params: request.params };
}

function hasUnsafeControlPlaneArgs(toolName: ControlPlaneToolName, args: Record<string, unknown>): boolean {
  if (
    (toolName === 'archway_flows_export_bundle' ||
      toolName === 'archway_flows_shadow_replay' ||
      toolName === 'archway_flows_handoff') &&
    hasMintedFlowsCredential(args)
  ) {
    return true;
  }
  if (
    (toolName === 'archway_flows_validate' ||
      toolName === 'archway_flows_save_draft' ||
      toolName === 'archway_flows_shadow_replay' ||
      toolName === 'archway_flows_test_step') &&
    isObject(args.definition)
  ) {
    if (scanRawSecrets(args.definition).length > 0) return true;
    const { definition: _omitted, ...rest } = args;
    return scanRawSecrets(rest).length > 0;
  }
  return scanRawSecrets(args).length > 0;
}

export function hasUnsafeControlPlaneOutput(
  toolName: ControlPlaneToolName,
  output: Record<string, unknown>,
): boolean {
  if (
    (toolName === 'archway_flows_export_bundle' ||
      toolName === 'archway_flows_shadow_replay' ||
      toolName === 'archway_flows_handoff') &&
    hasMintedFlowsCredential(output)
  ) {
    return true;
  }
  if (toolName === 'archway_flows_get' && isObject(output.flow) && isObject(output.flow.definition)) {
    if (scanRawSecrets(output.flow.definition).length > 0) return true;
    const { definition: _omittedDef, ...restFlow } = output.flow;
    const { flow: _omittedFlow, ...restOutput } = output;
    return scanRawSecrets({ ...restOutput, flow: restFlow }).length > 0;
  }
  if (toolName === 'archway_flows_import_n8n' && isObject(output.definition)) {
    if (scanRawSecrets(output.definition).length > 0) return true;
    const { definition: _omitted, ...rest } = output;
    return scanRawSecrets(rest).length > 0;
  }
  if (toolName === 'archway_flows_mint_trigger_token' && typeof output.token === 'string') {
    if (!MINTED_TRIGGER_TOKEN_RE.test(output.token) || scanRawSecrets(output.token).length > 0) return true;
    const { token: _omitted, ...rest } = output;
    return scanRawSecrets(rest).length > 0;
  }
  if (
    toolName === 'archway_flows_manage_callbacks' &&
    output.op === 'register' &&
    typeof output.signingSecret === 'string'
  ) {
    if (!MINTED_CALLBACK_SECRET_RE.test(output.signingSecret) || scanRawSecrets(output.signingSecret).length > 0) {
      return true;
    }
    const { signingSecret: _omitted, ...rest } = output;
    return scanRawSecrets(rest).length > 0;
  }
  return scanRawSecrets(output).length > 0;
}

export async function handleControlPlaneMcpJsonRpc(
  request: unknown,
  handlers: ControlPlaneMcpHandlers,
): Promise<JsonRpcResponse | null> {
  const parsed = parseRpcEnvelope(request);
  if (parsed.kind === 'notification') return null;
  if (parsed.kind === 'error') return parsed.response;
  const { id, method, params } = parsed;
  const respond = (result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result });
  const error = (code: number, message: string): JsonRpcResponse => ({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  });

  if (method === 'initialize') {
    return respond({
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'archway-flows-control-plane', version: '0.1.0' },
    });
  }
  if (method === 'ping') return respond({});
  if (method !== 'tools/list' && method !== 'tools/call') return error(-32601, 'Method not found');

  const { auth } = handlers;
  if (!auth || auth.ok !== true || !auth.orgId || !Array.isArray(auth.scopes)) {
    return error(-32003, 'Forbidden');
  }

  if (method === 'tools/list') {
    if (!canReadMcp(auth)) return error(-32003, 'Forbidden');
    const tools = CONTROL_PLANE_MCP_TOOLS.map(formatControlPlaneToolEntry);
    return respond({
      tools,
      _meta: {
        digestAlgorithm: CONNECT_TOOL_DIGEST_ALGORITHM,
        connectorDigest: computeConnectorDigest(CONTROL_PLANE_MCP_TOOLS),
      },
    });
  }

  if (
    !isObject(params) ||
    typeof params.name !== 'string' ||
    Object.keys(params).some(k => !['name', 'arguments', '_meta'].includes(k)) ||
    (Object.hasOwn(params, 'arguments') && !isObject(params.arguments)) ||
    (Object.hasOwn(params, '_meta') && !isObject(params._meta))
  ) {
    return error(-32602, 'Invalid params');
  }
  const descriptor = CONTROL_PLANE_BY_NAME.get(params.name);
  const args = isObject(params.arguments) ? params.arguments : {};
  const meta = isObject(params._meta) ? params._meta : undefined;
  if (
    !descriptor ||
    hasUnsafeControlPlaneArgs(descriptor.name, args) ||
    (meta && hasUnsafeMetaSecrets(meta)) ||
    !matchesJsonSchema(args, descriptor.inputSchema)
  ) {
    return error(-32602, 'Invalid params');
  }

  try {
    assertControlPlaneAccess(descriptor, args, auth);
    const structuredContent = await dispatchControlPlaneTool(descriptor, args, handlers);
    if (hasUnsafeControlPlaneOutput(descriptor.name, structuredContent)) {
      return respond({
        content: [{ type: 'text', text: 'Tool output was rejected.' }],
        isError: true,
      });
    }
    const isError = structuredContent.ok === false;
    return respond({
      content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
      structuredContent,
      isError,
    });
  } catch (cause) {
    if (cause instanceof McpControlPlaneError) {
      if (cause.kind === 'forbidden') return error(-32003, 'Forbidden');
      if (cause.kind === 'invalid_params') return error(-32602, cause.message);
      const payload = { ok: false, error: cause.message, ...(cause.details ?? {}) };
      if (scanRawSecrets(payload).length > 0) {
        return respond({ content: [{ type: 'text', text: 'Tool error output was rejected.' }], isError: true });
      }
      return respond({
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        structuredContent: payload,
        isError: true,
      });
    }
    return error(-32603, 'Internal error');
  }
}

export async function handleAgentMcpJsonRpc(
  request: unknown,
  services: AgentMcpServices,
): Promise<JsonRpcResponse | null> {
  const parsed = parseRpcEnvelope(request);
  if (parsed.kind === 'notification') return null;
  if (parsed.kind === 'error') return parsed.response;
  const { id, method, params } = parsed;
  const respond = (result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result });
  const error = (code: number, message: string): JsonRpcResponse => ({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  });

  if (method === 'initialize') {
    return respond({
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'archway-flows-agent', version: '0.1.0' },
    });
  }
  if (method === 'ping') return respond({});
  if (method !== 'tools/list' && method !== 'tools/call') return error(-32601, 'Method not found');

  const { auth } = services;
  if (!auth || auth.ok !== true || !auth.orgId || !Array.isArray(auth.scopes)) {
    return error(-32003, 'Forbidden');
  }

  if (method === 'tools/call') {
    if (
      !isObject(params) ||
      typeof params.name !== 'string' ||
      Object.keys(params).some(k => !['name', 'arguments', '_meta'].includes(k)) ||
      (Object.hasOwn(params, 'arguments') && !isObject(params.arguments)) ||
      (Object.hasOwn(params, '_meta') && !isObject(params._meta))
    ) {
      return error(-32602, 'Invalid params');
    }
    if (CONTROL_PLANE_BY_NAME.has(params.name)) {
      return handleControlPlaneMcpJsonRpc(request, services);
    }
  }

  try {
    if (method === 'tools/list' && !canReadMcp(auth)) return error(-32003, 'Forbidden');
    const publishedFlows: { record: PublishedFlowRecord; descriptor: ReturnType<typeof flowToMcpToolDescriptor> }[] = [];
    for (const record of await services.listPublishedMcpFlows(auth.orgId)) {
      try {
        if (!record.published || !record.enabled || record.flow.trigger.type !== 'mcp_tool') continue;
        const descriptor = flowToMcpToolDescriptor(record);
        if (descriptor.name.startsWith(CONTROL_PLANE_TOOL_PREFIX) || CONTROL_PLANE_BY_NAME.has(descriptor.name)) {
          services.onSkippedFlow?.(record, new Error('Tool name uses reserved archway_flows_ prefix'));
          continue;
        }
        publishedFlows.push({ record, descriptor });
      } catch (cause) {
        try {
          services.onSkippedFlow?.(record, cause);
        } catch {}
      }
    }
    publishedFlows.sort((a, b) => (a.descriptor.name < b.descriptor.name ? -1 : a.descriptor.name > b.descriptor.name ? 1 : 0));
    if (publishedFlows.some((v, i) => i > 0 && publishedFlows[i - 1]?.descriptor.name === v.descriptor.name)) {
      throw new Error('Duplicate tool name');
    }

    if (method === 'tools/list') {
      const flowListed = publishedFlows.map(({ record, descriptor }) => {
        const { schemaHash: _flowHash, outputSchema, ...rest } = descriptor;
        const advertised: PinnedConnectToolDescriptor = outputSchema
          ? { ...rest, outputSchema: buildMcpEnvelopeOutputSchema(outputSchema, false) }
          : rest;
        const digest = computeToolDigest(advertised);
        return {
          advertised,
          entry: {
            ...advertised,
            _meta: {
              digest,
              digestAlgorithm: CONNECT_TOOL_DIGEST_ALGORITHM,
              flowSlug: record.flow.slug,
              surface: 'published-flow',
              ...(outputSchema ? { flowOutputSchema: outputSchema } : {}),
            },
          },
        };
      });
      const allEntries = [...CONTROL_PLANE_MCP_TOOLS.map(formatControlPlaneToolEntry), ...flowListed.map(x => x.entry)].sort(
        (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
      );
      const allPinned: PinnedConnectToolDescriptor[] = [
        ...CONTROL_PLANE_MCP_TOOLS,
        ...flowListed.map(x => x.advertised),
      ];
      return respond({
        tools: allEntries,
        _meta: {
          digestAlgorithm: CONNECT_TOOL_DIGEST_ALGORITHM,
          connectorDigest: computeConnectorDigest(allPinned),
        },
      });
    }

    const callParams = params as Record<string, unknown>;
    const found = publishedFlows.find(x => x.descriptor.name === callParams.name);
    const args = isObject(callParams.arguments) ? callParams.arguments : {};
    const meta = isObject(callParams._meta) ? callParams._meta : undefined;
    const hasNamespacedMode = meta !== undefined && Object.hasOwn(meta, 'archway.flows/executionMode');
    const hasDirectMode = meta !== undefined && Object.hasOwn(meta, 'executionMode');
    if (hasNamespacedMode && hasDirectMode && meta['archway.flows/executionMode'] !== meta.executionMode) {
      return error(-32602, 'Invalid params');
    }
    const rawMode = hasNamespacedMode ? meta['archway.flows/executionMode'] : hasDirectMode ? meta.executionMode : undefined;
    const executionMode = rawMode === 'async' || rawMode === 'sync' ? rawMode : undefined;
    if ((hasNamespacedMode || hasDirectMode) && executionMode === undefined) {
      return error(-32602, 'Invalid params');
    }
    if (!found || scanRawSecrets(args).length > 0 || (meta && hasUnsafeMetaSecrets(meta)) || !matchesJsonSchema(args, found.descriptor.inputSchema)) {
      return error(-32602, 'Invalid params');
    }
    if (
      found.descriptor.annotations.readOnlyHint
        ? !['owner', 'admin', 'editor'].includes(auth.orgRole) || (!auth.scopes.includes('flows:read') && auth.firstPartyProfileSession !== true)
        : !['owner', 'admin'].includes(auth.orgRole) || (!auth.scopes.includes('flows:write') && auth.firstPartyProfileSession !== true)
    ) {
      return error(-32003, 'Forbidden');
    }
    const result = await services.invokePublishedMcpFlow(
      auth.orgId,
      found.descriptor.name,
      args,
      auth,
      executionMode ? { executionMode } : undefined,
    );
    const isCompleted = ['succeeded', 'completed'].includes(result.status);
    const isAsyncAccepted =
      result.asyncAccepted === true &&
      ((executionMode === 'async' && result.status === 'running') ||
        (result.resumedFromApproval === true && ['queued', 'running', 'waiting'].includes(result.status)));
    const isPendingApproval = result.status === 'waiting_approval';
    if (
      result.outputRejected === true ||
      scanRawSecrets(result.output).length > 0 ||
      (isCompleted && found.descriptor.outputSchema && !matchesJsonSchema(result.output, found.descriptor.outputSchema))
    ) {
      return respond({ content: [{ type: 'text', text: 'Flow output was rejected.' }], isError: true });
    }
    const includeOutput =
      result.output !== undefined &&
      (isCompleted ||
        (!found.descriptor.outputSchema) ||
        matchesJsonSchema(result.output, found.descriptor.outputSchema));
    const structuredContent = {
      workflowId: result.workflowId,
      runId: result.runId,
      status: result.status,
      ...(includeOutput ? { output: result.output } : {}),
      ...(isAsyncAccepted ? { asyncAccepted: true, pollTool: 'archway_flows_get_run' } : {}),
      ...(isPendingApproval ? { pendingApproval: true, pollTool: 'archway_flows_get_run' } : {}),
    };
    return respond({
      content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
      structuredContent,
      isError: !isCompleted && !isAsyncAccepted && !isPendingApproval,
    });
  } catch {
    return error(-32603, 'Internal error');
  }
}
