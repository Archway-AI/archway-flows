import { canonicalizeJson, sha256Hex, scanRawSecrets, type FlowDefinition } from '@archwayai/flows-config';
import { isObject, matchesJsonSchema, validateJsonSchema, type JsonSchema } from './json-schema.js';
import type { ConsoleAuthSuccess } from './console-auth.js';

export const CONNECT_TOOL_DIGEST_ALGORITHM = 'connect-tool-digest/v1';
export const PINNED_TOOL_FIELDS = ['name', 'description', 'inputSchema', 'outputSchema', 'annotations'] as const;
export interface ToolAnnotations { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean }
export interface PinnedConnectToolDescriptor { name: string; title?: string; description?: string; inputSchema?: JsonSchema; outputSchema?: JsonSchema; annotations?: Partial<ToolAnnotations>; schemaHash?: string }
export interface FlowToolDescriptor extends PinnedConnectToolDescriptor { inputSchema: JsonSchema; annotations: ToolAnnotations; schemaHash: string }
export interface PublishedFlowRecord { flow: FlowDefinition; published: boolean; enabled: boolean }
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

export function canonicalizeConnectJson(value: unknown): string {
  const encoded = canonicalizeJson(value);
  const check = (item: unknown): void => {
    if (typeof item === 'number' && !Number.isSafeInteger(item)) throw new Error('Connect JSON requires safe integers');
    if (Array.isArray(item)) item.forEach(check);
    else if (isObject(item)) Object.values(item).forEach(check);
  };
  check(value);
  return encoded;
}
export function computeToolDigest(tool: PinnedConnectToolDescriptor): string {
  if (!isObject(tool) || typeof tool.name !== 'string' || !tool.name.trim()) throw new Error('Tool requires a name');
  const pinned: Record<string, unknown> = {};
  for (const field of PINNED_TOOL_FIELDS) if (Object.hasOwn(tool, field) && tool[field] !== undefined) pinned[field] = tool[field];
  return `sha256:${sha256Hex(canonicalizeConnectJson(pinned))}`;
}
export function computeConnectorDigest(tools: readonly PinnedConnectToolDescriptor[]): string {
  const sorted = [...tools].sort((a, b) => compare(a.name, b.name));
  if (sorted.some((tool, i) => i > 0 && sorted[i - 1]?.name === tool.name)) throw new Error('Duplicate tool name');
  const pins = sorted.map(tool => ({ name: tool.name, digest: computeToolDigest(tool) }));
  return `sha256:${sha256Hex(canonicalizeConnectJson({ algorithm: CONNECT_TOOL_DIGEST_ALGORITHM, tools: pins }))}`;
}
export function deriveFlowToolAnnotations(flow: Pick<FlowDefinition, 'nodes'>): ToolAnnotations {
  const result: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const visit = (nodes: readonly unknown[]): void => {
    for (const node of nodes) {
      if (!isObject(node)) { result.readOnlyHint = false; result.destructiveHint = true; result.idempotentHint = false; result.openWorldHint = true; continue; }
      const type = node.type;
      if (type === 'for_each') {
        if (Array.isArray(node.body)) visit(node.body);
        else if (isObject(node.body) && Array.isArray(node.body.nodes)) visit(node.body.nodes);
      }
      if (['branch', 'switch', 'transform', 'merge', 'parallel', 'wait', 'hold_until', 'noop', 'respond_to_webhook', 'stop_and_error', 'for_each', 'split_out', 'aggregate', 'sort', 'limit', 'dedupe', 'compare_datasets'].includes(String(type))) continue;
      if ((type === 'query' || type === 'refresh_entity' || type === 'llm') && (node.sideEffects === undefined || node.sideEffects === 'none')) { result.openWorldHint = true; continue; }
      if (type === 'code') { result.readOnlyHint = false; result.idempotentHint = false; continue; }
      if (type === 'approval') { result.readOnlyHint = false; result.idempotentHint = false; result.openWorldHint = true; continue; }
      result.openWorldHint = true;
      if (type === 'connect_tool' || type === 'http_request') {
        if (type === 'http_request' && !(typeof node.method === 'string' && ['GET', 'HEAD', 'OPTIONS'].includes(node.method.toUpperCase()))) {
          result.readOnlyHint = false;
          if (typeof node.method === 'string' && ['PUT', 'DELETE'].includes(node.method.toUpperCase()) && node.sideEffects === 'idempotent') continue;
          result.destructiveHint = true; result.idempotentHint = false; continue;
        }
        const effects = node.sideEffects ?? (type === 'http_request' && typeof node.method === 'string' && ['GET', 'HEAD', 'OPTIONS'].includes(node.method.toUpperCase()) ? 'none' : undefined);
        if (effects === 'none') continue;
        result.readOnlyHint = false;
        if (effects === 'idempotent') continue;
      } else result.readOnlyHint = false;
      result.destructiveHint = true; result.idempotentHint = false;
    }
  };
  visit(flow.nodes);
  return result;
}
const toolName = /^[A-Za-z0-9_-]{1,128}$/;
export function flowToMcpToolDescriptor(record: PublishedFlowRecord): FlowToolDescriptor {
  const { flow } = record;
  if (!record.published || !record.enabled || flow.trigger.type !== 'mcp_tool') throw new Error('Flow is not an enabled published MCP tool');
  const candidate = flow.trigger.toolName;
  if (candidate !== undefined && (typeof candidate !== 'string' || !toolName.test(candidate))) throw new Error('Invalid tool name');
  const name = typeof candidate === 'string' ? candidate : `flow_${flow.slug.replace(/-/g, '_')}`;
  if (!toolName.test(name)) throw new Error('Invalid tool name');
  const inputSchema = flow.trigger.inputSchema ?? { type: 'object', properties: {}, additionalProperties: false };
  if (!validateJsonSchema(inputSchema) || inputSchema.type !== 'object') throw new Error('Invalid input schema');
  const outputSchema = flow.trigger.outputSchema;
  if (outputSchema !== undefined && !validateJsonSchema(outputSchema)) throw new Error('Invalid output schema');
  const pinned: PinnedConnectToolDescriptor & { inputSchema: JsonSchema; annotations: ToolAnnotations } = { name, description: flow.description ?? flow.title, inputSchema, annotations: deriveFlowToolAnnotations(flow) };
  if (isObject(outputSchema)) pinned.outputSchema = outputSchema;
  return { ...pinned, schemaHash: computeToolDigest(pinned) };
}
export interface FlowInvocation {
  workflowId: string;
  runId: string;
  status: string;
  output: unknown;
  asyncAccepted?: boolean;
  resumedFromApproval?: boolean;
  pendingApproval?: boolean;
  outputRejected?: boolean;
}
export interface FlowInvokeOptions {
  executionMode?: 'sync' | 'async';
}
export interface McpBridgeServices {
  auth: ConsoleAuthSuccess;
  listFlows: (orgId: string) => Promise<readonly PublishedFlowRecord[]> | readonly PublishedFlowRecord[];
  invokeFlow: (
    orgId: string,
    toolName: string,
    args: Record<string, unknown>,
    auth: ConsoleAuthSuccess,
    options?: FlowInvokeOptions,
  ) => Promise<FlowInvocation> | FlowInvocation;
  onSkippedFlow?: (record: PublishedFlowRecord, error: unknown) => void;
}
export type JsonRpcResponse = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } };
export function hasUnsafeMetaSecrets(meta: Record<string, unknown>): boolean {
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
export function buildMcpEnvelopeOutputSchema(
  flowOutputSchema: JsonSchema,
  publishedOnly = false,
): JsonSchema {
  const build = (outputProp: JsonSchema): JsonSchema => ({
    type: 'object',
    properties: {
      workflowId: { type: 'string' },
      runId: { type: 'string' },
      status: { type: 'string' },
      output: outputProp,
      asyncAccepted: { type: 'boolean' },
      pendingApproval: { type: 'boolean' },
      pollTool: { type: 'string' },
      ...(publishedOnly
        ? {
            controlPlaneEndpoint: { type: 'string' },
            pollPath: { type: 'string' },
          }
        : {}),
    },
    required: ['workflowId', 'runId', 'status'],
    additionalProperties: false,
  });
  const wrapped = build(flowOutputSchema);
  return validateJsonSchema(wrapped) ? wrapped : build({});
}
export async function handleFlowMcpJsonRpc(request: unknown, services: McpBridgeServices): Promise<JsonRpcResponse | null> {
  const validId = (id: unknown): id is string | number | null => id === null || typeof id === 'string' || typeof id === 'number' && Number.isSafeInteger(id);
  const id = isObject(request) && validId(request.id) ? request.id : null;
  const error = (code: number, message: string): JsonRpcResponse => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (isObject(request) && typeof request.method === 'string' && (!Object.hasOwn(request, 'id') || request.id === undefined)) return null;
  try { canonicalizeJson(request); } catch { return error(-32600, 'Invalid Request'); }
  if (!isObject(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' || ('id' in request && !validId(request.id)) || Object.keys(request).some(k => !['jsonrpc', 'method', 'id', 'params'].includes(k))) return error(-32600, 'Invalid Request');
  const respond = (result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result });
  if (request.method === 'initialize') return respond({ protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'archway-flows', version: '0.1.0' } });
  if (request.method === 'ping') return respond({});
  if (request.method !== 'tools/list' && request.method !== 'tools/call') return error(-32601, 'Method not found');
  try {
    const auth = services.auth;
    if (!auth || auth.ok !== true || !auth.orgId || !Array.isArray(auth.scopes)) return error(-32003, 'Forbidden');
    if (request.method === 'tools/list' && !auth.scopes.includes('flows:read')) return error(-32003, 'Forbidden');
    const available: { record: PublishedFlowRecord; descriptor: FlowToolDescriptor }[] = [];
    for (const record of await services.listFlows(auth.orgId)) {
      try {
        if (record.published && record.enabled && record.flow.trigger.type === 'mcp_tool') available.push({ record, descriptor: flowToMcpToolDescriptor(record) });
      } catch (cause) { try { services.onSkippedFlow?.(record, cause); } catch {} }
    }
    available.sort((a, b) => compare(a.descriptor.name, b.descriptor.name));
    if (available.some((v, i) => i > 0 && available[i - 1]?.descriptor.name === v.descriptor.name)) throw new Error('Duplicate tool name');
    if (request.method === 'tools/list') {
      const listed = available.map(({ record, descriptor }) => {
        const { schemaHash: _flowHash, outputSchema, ...rest } = descriptor;
        const advertised: PinnedConnectToolDescriptor = outputSchema
          ? { ...rest, outputSchema: buildMcpEnvelopeOutputSchema(outputSchema, true) }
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
              ...(outputSchema ? { flowOutputSchema: outputSchema } : {}),
            },
          },
        };
      });
      return respond({
        tools: listed.map(item => item.entry),
        _meta: {
          digestAlgorithm: CONNECT_TOOL_DIGEST_ALGORITHM,
          connectorDigest: computeConnectorDigest(listed.map(item => item.advertised)),
        },
      });
    }
    if (!isObject(request.params) || typeof request.params.name !== 'string' || Object.keys(request.params).some(k => !['name', 'arguments', '_meta'].includes(k)) || (Object.hasOwn(request.params, 'arguments') && !isObject(request.params.arguments)) || (Object.hasOwn(request.params, '_meta') && !isObject(request.params._meta))) return error(-32602, 'Invalid params');
    const found = available.find(x => x.descriptor.name === (request.params as Record<string, unknown>).name);
    const args = isObject(request.params.arguments) ? request.params.arguments : {};
    const meta = isObject(request.params._meta) ? request.params._meta : undefined;
    const rawNamespacedMode = meta && Object.hasOwn(meta, 'archway.flows/executionMode') ? meta['archway.flows/executionMode'] : undefined;
    const executionMode = rawNamespacedMode === 'async' || rawNamespacedMode === 'sync' ? rawNamespacedMode : undefined;
    if (meta && Object.hasOwn(meta, 'archway.flows/executionMode') && executionMode === undefined) return error(-32602, 'Invalid params');
    if (!found || scanRawSecrets(args).length || (meta && hasUnsafeMetaSecrets(meta)) || !matchesJsonSchema(args, found.descriptor.inputSchema)) return error(-32602, 'Invalid params');
    if (found.descriptor.annotations.readOnlyHint ? !['owner', 'admin', 'editor'].includes(auth.orgRole) || !auth.scopes.includes('flows:read') : !['owner', 'admin'].includes(auth.orgRole) || !auth.scopes.includes('flows:write')) return error(-32003, 'Forbidden');
    const result = await services.invokeFlow(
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
    if (result.outputRejected === true || scanRawSecrets(result.output).length || (isCompleted && found.descriptor.outputSchema && !matchesJsonSchema(result.output, found.descriptor.outputSchema))) {
      return respond({ content: [{ type: 'text', text: 'Flow output was rejected.' }], isError: true });
    }
    const pollHints = {
      controlPlaneEndpoint: '/v1/mcp/control-plane',
      pollTool: 'archway_flows_get_run',
      pollPath: `/v1/runs/${encodeURIComponent(result.runId)}`,
    };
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
      ...(isAsyncAccepted ? { asyncAccepted: true, ...pollHints } : {}),
      ...(isPendingApproval ? { pendingApproval: true, ...pollHints } : {}),
    };
    return respond({
      content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
      structuredContent,
      isError: !isCompleted && !isAsyncAccepted && !isPendingApproval,
    });
  } catch { return error(-32603, 'Internal error'); }
}
