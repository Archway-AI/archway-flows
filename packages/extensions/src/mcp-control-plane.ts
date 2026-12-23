import { canonicalizeJson, scanRawSecrets } from '@archwayai/flows-config';
import type { ConsoleAuthSuccess } from './console-auth.js';
import { isObject, matchesJsonSchema, validateJsonSchema, type JsonSchema } from './json-schema.js';
import {
  CONNECT_TOOL_DIGEST_ALGORITHM,
  buildMcpEnvelopeOutputSchema,
  computeConnectorDigest,
  computeToolDigest,
  flowToMcpToolDescriptor,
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
  | 'archway_flows_get'
  | 'archway_flows_get_run'
  | 'archway_flows_import_n8n'
  | 'archway_flows_list'
  | 'archway_flows_list_runs'
  | 'archway_flows_observed_schemas'
  | 'archway_flows_publish'
  | 'archway_flows_save_draft'
  | 'archway_flows_simulate'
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
    case 'archway_flows_simulate':
      return handlers.simulateFlow(
        auth.orgId,
        {
          slug: String(args.slug),
          ...(typeof args.flowVersionId === 'string' ? { flowVersionId: args.flowVersionId } : {}),
          ...(isObject(args.pinData) ? { pinData: args.pinData } : {}),
          ...(Object.hasOwn(args, 'triggerPayload') ? { triggerPayload: args.triggerPayload } : {}),
        },
        auth,
      );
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

function hasUnsafeMetaSecrets(meta: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(meta)) {
    if (key === 'progressToken') {
      if (
        (typeof value !== 'string' && !(typeof value === 'number' && Number.isSafeInteger(value))) ||
        scanRawSecrets(value).length > 0
      ) {
        return true;
      }
      continue;
    }
    if (scanRawSecrets({ [key]: value }).length > 0) return true;
  }
  return false;
}

function hasUnsafeControlPlaneArgs(toolName: ControlPlaneToolName, args: Record<string, unknown>): boolean {
  if (
    (toolName === 'archway_flows_validate' ||
      toolName === 'archway_flows_save_draft' ||
      toolName === 'archway_flows_test_step') &&
    isObject(args.definition)
  ) {
    if (scanRawSecrets(args.definition).length > 0) return true;
    const { definition: _omitted, ...rest } = args;
    return scanRawSecrets(rest).length > 0;
  }
  return scanRawSecrets(args).length > 0;
}

function hasUnsafeControlPlaneOutput(
  toolName: ControlPlaneToolName,
  output: Record<string, unknown>,
): boolean {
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
    const isAsyncAccepted = executionMode === 'async' && result.status === 'running' && result.asyncAccepted === true;
    const isPendingApproval = result.status === 'waiting_approval';
    if (
      scanRawSecrets(result.output).length > 0 ||
      (isCompleted && found.descriptor.outputSchema && !matchesJsonSchema(result.output, found.descriptor.outputSchema))
    ) {
      return respond({ content: [{ type: 'text', text: 'Flow output was rejected.' }], isError: true });
    }
    const includeOutput =
      isCompleted ||
      (!found.descriptor.outputSchema) ||
      matchesJsonSchema(result.output, found.descriptor.outputSchema);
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
