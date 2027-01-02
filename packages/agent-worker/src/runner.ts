import { randomBytes } from 'node:crypto';
import { AGENT_EXECUTION_LIMITS, canonicalizeJson, isValidAgentModel, scanRawSecrets } from '@archwayai/flows-config';
import { computeToolDigest } from '@archwayai/flows-extensions';
import { isObject, matchesJsonSchema, validateJsonSchema, type JsonSchema } from '@archwayai/flows-extensions';
import { AGENT_ERROR_CODES, AgentError, type AgentErrorCode, type AgentModelProvider, type ModelMessage, type ModelToolDefinition } from './provider.js';
import { assertNoSelfApprovalInArgs, isSelfApprovalForbidden, validateWarrant, type AgentToolContext, type AgentToolExecutor, type AgentWarrant } from './connect-tools.js';
import { sanitizeTelemetryAttributes, sanitizeTelemetryString, type OtelSpan, type OtelSpanExporter } from './otel.js';
import { assertSafeObject, raceAbort } from './util.js';
export interface AgentRunRequest { orgId: string; connectProfileSlug: string; instructions: string; input?: unknown; allowedTools: string[]; maxSteps: number; timeoutMs: number; maxTotalTokens?: number; outputSchema: JsonSchema; allowGovernedWrites?: boolean; warrant?: AgentWarrant; schemaHashes?: Record<string, string>; maxToolOutputBytes?: number; preloadToolSchemas?: boolean; toolResultSecretPolicy?: 'redact' | 'fail_closed'; model?: string; workflowId?: string; nodeId?: string; maxOutputTokens?: number; maxToolCallsPerTurn?: number; temperature?: number }
export interface AgentWorkerDeps { provider: AgentModelProvider; toolExecutor: AgentToolExecutor; otelExporter?: OtelSpanExporter; shadowMode?: boolean }
export function isFlowsShadowModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = (env.ARCHWAY_FLOWS_SHADOW_MODE ?? '').trim().toLowerCase();
  if (mode === '1' || mode === 'true' || mode === 'yes') return true;
  return Boolean(env.ARCHWAY_FLOWS_SHADOW_SINK_URL?.trim());
}
export interface AgentToolAuditEntry { step: number; tool: string; ok: boolean; errorCode?: AgentErrorCode; durationMs: number }
export interface AgentUsage { steps: number; inputTokens: number; outputTokens: number; durationMs: number }
export type AgentRunResult = { ok: true; output: unknown; usage: AgentUsage; toolAudit: AgentToolAuditEntry[]; traceId: string } | { ok: false; code: AgentErrorCode; message: string; usage: AgentUsage; toolAudit: AgentToolAuditEntry[]; traceId: string };
const tokenCount = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const validInt = (n: unknown, min: number, max: number): boolean => Number.isSafeInteger(n) && Number(n) >= min && Number(n) <= max;
const id = (bytes: number): string => randomBytes(bytes).toString('hex');
const nowNano = () => (BigInt(Date.now()) * 1_000_000n).toString();
export interface AgentRunOptions { signal?: AbortSignal }
export async function runBoundedAgent(request: AgentRunRequest, deps: AgentWorkerDeps, options: AgentRunOptions = {}): Promise<AgentRunResult> {
  const started = Date.now(), traceId = id(16), rootId = id(8); const usage: AgentUsage = { steps: 0, inputTokens: 0, outputTokens: 0, durationMs: 0 }; const toolAudit: AgentToolAuditEntry[] = []; const spans: OtelSpan[] = [];
  const root: OtelSpan = { traceId, spanId: rootId, name: 'flows.agent.run', startTimeUnixNano: nowNano(), endTimeUnixNano: '', attributes: {} };
  const resolvedModel = typeof request?.model === 'string' && request.model.trim() ? request.model.trim() : (deps.provider.defaultModel?.trim() ?? '');
  const base = (): Record<string, string | number> => ({ 'gen_ai.system': deps.provider.system ?? 'unknown', 'gen_ai.request.model': resolvedModel, 'archway.org_id': typeof request?.orgId === 'string' ? request.orgId : '', 'archway.workflow_id': typeof request?.workflowId === 'string' ? request.workflowId : '', 'archway.node_id': typeof request?.nodeId === 'string' ? request.nodeId : '', 'archway.connect_profile_slug': typeof request?.connectProfileSlug === 'string' ? request.connectProfileSlug : '', 'archway.agent.steps': usage.steps });
  const child = (name: string, attributes: OtelSpan['attributes']): OtelSpan => ({ traceId, spanId: id(8), parentSpanId: rootId, name, startTimeUnixNano: nowNano(), endTimeUnixNano: '', attributes: sanitizeTelemetryAttributes({ ...base(), ...attributes }) });
  let timer: ReturnType<typeof setTimeout> | undefined; const controller = new AbortController();
  const external = options.signal; const onExternalAbort = (): void => controller.abort();
  if (external?.aborted) controller.abort(); else external?.addEventListener('abort', onExternalAbort, { once: true });
  try {
    const bad = () => { throw new AgentError('AGENT_MODEL_ERROR', 'Invalid agent request'); };
    if (
      !isObject(request) ||
      typeof request.orgId !== 'string' ||
      !/^[^\s\x00-\x1f\x7f]{1,128}$/.test(request.orgId) ||
      typeof request.connectProfileSlug !== 'string' ||
      !/^[a-z][a-z0-9_-]{1,62}$/.test(request.connectProfileSlug) ||
      typeof request.instructions !== 'string' ||
      !request.instructions.trim() ||
      !Array.isArray(request.allowedTools) ||
      request.allowedTools.length < 1 ||
      request.allowedTools.length > AGENT_EXECUTION_LIMITS.maxTools ||
      request.allowedTools.some(n => typeof n !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(n)) ||
      new Set(request.allowedTools).size !== request.allowedTools.length ||
      !validInt(request.maxSteps, AGENT_EXECUTION_LIMITS.minSteps, AGENT_EXECUTION_LIMITS.maxSteps) ||
      !validInt(request.timeoutMs, AGENT_EXECUTION_LIMITS.minTimeoutMs, AGENT_EXECUTION_LIMITS.maxTimeoutMs) ||
      (request.maxTotalTokens !== undefined &&
        !validInt(request.maxTotalTokens, AGENT_EXECUTION_LIMITS.minTotalTokens, AGENT_EXECUTION_LIMITS.maxTotalTokens)) ||
      (request.maxToolOutputBytes !== undefined &&
        !validInt(
          request.maxToolOutputBytes,
          AGENT_EXECUTION_LIMITS.minToolOutputBytes,
          AGENT_EXECUTION_LIMITS.maxToolOutputBytes,
        )) ||
      (request.maxOutputTokens !== undefined &&
        !validInt(
          request.maxOutputTokens,
          AGENT_EXECUTION_LIMITS.minOutputTokens,
          AGENT_EXECUTION_LIMITS.maxOutputTokens,
        )) ||
      (request.maxToolCallsPerTurn !== undefined &&
        !validInt(
          request.maxToolCallsPerTurn,
          AGENT_EXECUTION_LIMITS.minToolCallsPerTurn,
          AGENT_EXECUTION_LIMITS.maxToolCallsPerTurn,
        )) ||
      (request.temperature !== undefined &&
        (typeof request.temperature !== 'number' ||
          !Number.isFinite(request.temperature) ||
          request.temperature < AGENT_EXECUTION_LIMITS.minTemperature ||
          request.temperature > AGENT_EXECUTION_LIMITS.maxTemperature)) ||
      (request.allowGovernedWrites !== undefined && typeof request.allowGovernedWrites !== 'boolean') ||
      (request.warrant !== undefined && !isObject(request.warrant)) ||
      (request.preloadToolSchemas !== undefined && typeof request.preloadToolSchemas !== 'boolean') ||
      (request.toolResultSecretPolicy !== undefined &&
        (typeof request.toolResultSecretPolicy !== 'string' ||
          !['redact', 'fail_closed'].includes(request.toolResultSecretPolicy))) ||
      (request.model !== undefined && !isValidAgentModel(request.model)) ||
      (request.workflowId !== undefined && typeof request.workflowId !== 'string') ||
      (request.nodeId !== undefined && typeof request.nodeId !== 'string') ||
      !resolvedModel
    ) bad();
    const allowedTools = [...new Set(request.allowedTools)];
    if (allowedTools.some(name => isSelfApprovalForbidden(name))) throw new AgentError('AGENT_SELF_APPROVAL_BLOCKED', 'Self-approval is forbidden');
    if (!isObject(request.outputSchema) || Object.keys(request.outputSchema).length === 0 || !validateJsonSchema(request.outputSchema)) throw new AgentError('AGENT_OUTPUT_SCHEMA_INVALID', 'Invalid output schema');
    if (request.schemaHashes !== undefined && (!isObject(request.schemaHashes) || Object.entries(request.schemaHashes).some(([k, v]) => !allowedTools.includes(k) || typeof v !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(v)))) bad();
    if (scanRawSecrets(allowedTools).length || scanRawSecrets(request.instructions).length || scanRawSecrets(request.input).length) throw new AgentError('AGENT_SECRET_DETECTED', 'Request contains a secret');
    if (request.input !== undefined) { try { canonicalizeJson(request.input); } catch { bad(); } if (!assertSafeObject(request.input)) bad(); }
    if (request.maxToolCallsPerTurn !== undefined && !validInt(request.maxToolCallsPerTurn, 1, 16)) bad();
    const shadowMode = deps.shadowMode ?? isFlowsShadowModeEnabled();
    const effectiveAllowGovernedWrites = shadowMode ? false : request.allowGovernedWrites === true;
    const effectiveWarrant = effectiveAllowGovernedWrites ? request.warrant : undefined;
    if (effectiveAllowGovernedWrites) validateWarrant(effectiveWarrant, request.orgId);
    const consumedActionIds = new Set<string>();
    const ctx: AgentToolContext = { consumedActionIds, orgId: request.orgId, connectProfileSlug: request.connectProfileSlug, allowedTools, schemaHashes: request.schemaHashes, allowGovernedWrites: effectiveAllowGovernedWrites, warrant: effectiveWarrant, maxToolOutputBytes: request.maxToolOutputBytes, toolResultSecretPolicy: request.toolResultSecretPolicy };
    timer = setTimeout(() => controller.abort(), request.timeoutMs);
    let tools: ModelToolDefinition[] = allowedTools.map(name => ({ name, parameters: { type: 'object', additionalProperties: true } }));
    const listed = request.preloadToolSchemas || request.allowGovernedWrites ? await raceAbort(deps.toolExecutor.listTools(ctx, controller.signal), controller.signal) : [];
    if (request.preloadToolSchemas) {
      tools = listed.filter(t => allowedTools.includes(t.name) && !isSelfApprovalForbidden(t.name) && (effectiveAllowGovernedWrites === true || (t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint !== true)) && !scanRawSecrets(t).length && validateJsonSchema(t.inputSchema ?? { type: 'object' })).map(t => ({ name: t.name, description: t.description, parameters: t.inputSchema ?? { type: 'object' } }));
    }
    const messages: ModelMessage[] = [{ role: 'system', content: request.instructions }, { role: 'user', content: JSON.stringify(request.input ?? null) }];
    let totalToolCalls = 0;
    while (true) {
      if (controller.signal.aborted) throw new AgentError('AGENT_TIMEOUT', 'Agent timed out');
      if (usage.steps >= request.maxSteps) throw new AgentError('AGENT_MAX_STEPS_EXCEEDED', 'Agent step limit exceeded');
      const remaining = (request.maxTotalTokens ?? 32_000) - usage.inputTokens - usage.outputTokens;
      if (remaining <= 0) throw new AgentError('AGENT_TOKEN_BUDGET_EXCEEDED', 'Token budget exceeded');
      usage.steps++;
      const chat = child(`chat ${resolvedModel}`, { 'gen_ai.operation.name': 'chat' }); chat.kind = 3; let response;
      try {
        response = await raceAbort(deps.provider.complete({ model: resolvedModel, messages, tools, outputSchema: request.outputSchema, maxOutputTokens: Math.min(request.maxOutputTokens ?? remaining, remaining), temperature: request.temperature }, controller.signal), controller.signal);
        chat.status = { code: 1 };
      } catch (e) {
        const error = e instanceof AgentError && AGENT_ERROR_CODES.includes(e.code) ? e : new AgentError('AGENT_MODEL_ERROR', 'Model request failed');
        chat.status = { code: 2, message: error.code };
        chat.attributes = sanitizeTelemetryAttributes({ ...chat.attributes, 'error.type': error.code });
        throw error;
      } finally { chat.endTimeUnixNano = nowNano(); spans.push(chat); }
      if (!response || !isObject(response.usage) || !tokenCount(response.usage.inputTokens) || !tokenCount(response.usage.outputTokens)) throw new AgentError('AGENT_MODEL_ERROR', 'Invalid model usage');
      usage.inputTokens += response.usage.inputTokens; usage.outputTokens += response.usage.outputTokens;
      chat.attributes = sanitizeTelemetryAttributes({ ...chat.attributes, 'gen_ai.usage.input_tokens': response.usage.inputTokens, 'gen_ai.usage.output_tokens': response.usage.outputTokens, 'gen_ai.response.finish_reasons': [String(response.finishReason)] });
      if (usage.inputTokens + usage.outputTokens > (request.maxTotalTokens ?? 32_000)) throw new AgentError('AGENT_TOKEN_BUDGET_EXCEEDED', 'Token budget exceeded');
      if (typeof response.content === 'string' && scanRawSecrets(response.content).length) throw new AgentError('AGENT_SECRET_DETECTED', 'Model output contains a secret');
      if (response.toolCalls?.length) {
        if (usage.steps >= request.maxSteps) throw new AgentError('AGENT_MAX_STEPS_EXCEEDED', 'Agent step limit exceeded');
        if (!Array.isArray(response.toolCalls) || response.toolCalls.length > (request.maxToolCallsPerTurn ?? 8) || totalToolCalls + response.toolCalls.length > Math.min(request.maxSteps * 4, 32)) throw new AgentError('AGENT_MODEL_ERROR', 'Tool call limit exceeded');
        if (effectiveAllowGovernedWrites && response.toolCalls.some(call => !listed.some(t => t.name === call.name))) throw new AgentError('AGENT_TOOL_NOT_ALLOWED', 'Tool not found');
        const writes = response.toolCalls.filter(call => { const d = listed.find(t => t.name === call.name); return !!d && (d.annotations?.readOnlyHint !== true || d.annotations?.destructiveHint === true); });
        if (writes.length && response.toolCalls.length !== 1) throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Governed write must be the only tool call');
        totalToolCalls += response.toolCalls.length;
        messages.push({ role: 'assistant', content: response.content, toolCalls: response.toolCalls });
        for (const call of response.toolCalls) {
          const span = child('gen_ai.execute_tool', { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': call.name, 'gen_ai.tool.call.id': call.id }); const start = Date.now();
          const write = writes.some(w => w === call);
          try {
            if (controller.signal.aborted) throw new AgentError('AGENT_TIMEOUT', 'Agent timed out');
            if (isSelfApprovalForbidden(call.name)) throw new AgentError('AGENT_SELF_APPROVAL_BLOCKED', 'Self-approval is forbidden');
            assertNoSelfApprovalInArgs(call.arguments);
            if (!allowedTools.includes(call.name)) throw new AgentError('AGENT_TOOL_NOT_ALLOWED', 'Tool is not allowed');
            if (!isObject(call.arguments) || !assertSafeObject(call.arguments) || scanRawSecrets(call.arguments).length) throw new AgentError('AGENT_SECRET_DETECTED', 'Tool arguments rejected');
            if (write) {
              if (!effectiveAllowGovernedWrites) throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Governed writes are disabled in shadow mode');
              validateWarrant(effectiveWarrant, request.orgId, call.name);
              if (!ctx.schemaHashes?.[call.name] || consumedActionIds.size) throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Governed write rejected');
              try { if (computeToolDigest(listed.find(t => t.name === call.name)!) !== ctx.schemaHashes[call.name]) throw new Error('mismatch'); } catch { throw new AgentError('AGENT_TOOL_NOT_ALLOWED', 'Tool digest mismatch'); }
            }
            let result;
            try { result = await raceAbort(deps.toolExecutor.callTool(ctx, call, controller.signal), controller.signal); } finally { if (write && effectiveWarrant) consumedActionIds.add(effectiveWarrant.actionId); }
            if (!isObject(result) || !assertSafeObject(result) || typeof result.content !== 'string') throw new AgentError('AGENT_MODEL_ERROR', 'Invalid tool result');
            if (scanRawSecrets(result).length) throw new AgentError('AGENT_SECRET_DETECTED', 'Tool result rejected');
            if (write && result.isError === true) throw new AgentError('AGENT_MODEL_ERROR', 'Governed write tool returned error');
            span.status = { code: result.isError ? 2 : 1 };
            toolAudit.push({ step: usage.steps, tool: sanitizeTelemetryString(call.name), ok: !result.isError, durationMs: Date.now() - start });
            messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: result.content });
          } catch (e) {
            const error = e instanceof AgentError && AGENT_ERROR_CODES.includes(e.code) ? e : new AgentError('AGENT_MODEL_ERROR', 'Tool call failed');
            span.status = { code: 2, message: error.code };
            span.attributes = sanitizeTelemetryAttributes({ ...span.attributes, 'error.type': error.code });
            toolAudit.push({ step: usage.steps, tool: sanitizeTelemetryString(call.name), ok: false, errorCode: error.code, durationMs: Date.now() - start });
            if (write || ['AGENT_TOOL_NOT_ALLOWED', 'AGENT_TOOL_NOT_READ_ONLY', 'AGENT_SELF_APPROVAL_BLOCKED', 'AGENT_SECRET_DETECTED', 'AGENT_TENANT_MISMATCH', 'AGENT_TIMEOUT'].includes(error.code)) throw error;
            messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: 'Tool call failed' });
          } finally { span.endTimeUnixNano = nowNano(); spans.push(span); }
        }
        continue;
      }
      if (response.finishReason !== 'stop' || typeof response.content !== 'string' || !response.content.trim()) throw new AgentError('AGENT_OUTPUT_SCHEMA_INVALID', 'Invalid model output');
      if (scanRawSecrets(response.content).length) throw new AgentError('AGENT_SECRET_DETECTED', 'Model output contains a secret');
      let output: unknown; try { output = JSON.parse(response.content.trim()) as unknown; } catch { throw new AgentError('AGENT_OUTPUT_SCHEMA_INVALID', 'Invalid model output'); }
      if (!assertSafeObject(output)) throw new AgentError('AGENT_OUTPUT_SCHEMA_INVALID', 'Invalid model output');
      if (scanRawSecrets(output).length) throw new AgentError('AGENT_SECRET_DETECTED', 'Model output contains a secret');
      if (!matchesJsonSchema(output, request.outputSchema)) throw new AgentError('AGENT_OUTPUT_SCHEMA_INVALID', 'Invalid model output');
      root.status = { code: 1 }; usage.durationMs = Date.now() - started; return { ok: true, output, usage, toolAudit, traceId };
    }
  } catch (e) {
    const error = e instanceof AgentError && AGENT_ERROR_CODES.includes(e.code) ? e : new AgentError('AGENT_MODEL_ERROR', 'Agent run failed');
    root.status = { code: 2, message: error.code }; root.attributes = sanitizeTelemetryAttributes({ 'error.type': error.code }); usage.durationMs = Date.now() - started; return { ok: false, code: error.code, message: sanitizeTelemetryString(error.message), usage, toolAudit, traceId };
  } finally {
    if (timer) clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
    root.endTimeUnixNano = nowNano(); root.attributes = sanitizeTelemetryAttributes({ ...root.attributes, ...base(), 'gen_ai.usage.input_tokens': usage.inputTokens, 'gen_ai.usage.output_tokens': usage.outputTokens });
    try {
      if (deps.otelExporter) {
        const remaining = typeof request?.timeoutMs === 'number' ? Math.max(1, Math.min(1000, request.timeoutMs - (Date.now() - started))) : 1000;
        await raceAbort(Promise.resolve(deps.otelExporter.export([root, ...spans])), AbortSignal.timeout(remaining));
      }
    } catch {}
  }
}
