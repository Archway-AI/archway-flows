import type { JsonSchema } from '@archwayai/flows-extensions';
import { isObject } from '@archwayai/flows-extensions';
import { assertSafeObject, raceAbort, readJson, safeUrl } from './util.js';

export const AGENT_ERROR_CODES = ['AGENT_TIMEOUT', 'AGENT_TOKEN_BUDGET_EXCEEDED', 'AGENT_MAX_STEPS_EXCEEDED', 'AGENT_TOOL_NOT_ALLOWED', 'AGENT_TOOL_NOT_READ_ONLY', 'AGENT_SELF_APPROVAL_BLOCKED', 'AGENT_OUTPUT_SCHEMA_INVALID', 'AGENT_SECRET_DETECTED', 'AGENT_TENANT_MISMATCH', 'AGENT_MODEL_ERROR'] as const;
export type AgentErrorCode = typeof AGENT_ERROR_CODES[number];
export class AgentError extends Error { constructor(readonly code: AgentErrorCode, message: string, readonly reason?: string) { super(message); this.name = 'AgentError'; } }
export type ModelMessage = { role: 'system' | 'user'; content: string } | { role: 'assistant'; content?: string; toolCalls?: ModelToolCall[] } | { role: 'tool'; toolCallId: string; name: string; content: string };
export interface ModelToolDefinition { name: string; description?: string; parameters: JsonSchema }
export interface ModelToolCall { id: string; name: string; arguments: Record<string, unknown> }
export interface ModelTurnRequest { model: string; messages: readonly ModelMessage[]; tools: readonly ModelToolDefinition[]; outputSchema?: JsonSchema; maxOutputTokens?: number; temperature?: number }
export interface ModelTurnResponse { content?: string; toolCalls?: ModelToolCall[]; usage: { inputTokens: number; outputTokens: number }; finishReason: 'stop' | 'tool_calls' | 'length'; model?: string }
export interface AgentModelProvider { readonly system?: string; readonly defaultModel?: string; complete(request: ModelTurnRequest, signal: AbortSignal): Promise<ModelTurnResponse> }
export function chatCompletionsPrompt(request: Pick<ModelTurnRequest, 'messages' | 'tools' | 'outputSchema'>): Record<string, unknown> {
  const messages = request.messages.map(m => m.role === 'assistant' ? { role: m.role, content: m.content ?? null, ...(m.toolCalls ? { tool_calls: m.toolCalls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) } : {}) } : m.role === 'tool' ? { role: m.role, tool_call_id: m.toolCallId, name: m.name, content: m.content } : m);
  return { messages, ...(request.tools.length > 0 ? { tools: request.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) } : {}), ...(request.outputSchema ? { response_format: { type: 'json_schema', json_schema: { name: 'agent_output', schema: request.outputSchema } } } : {}) };
}
export interface OpenAiCompatibleProviderOptions { baseUrl: string; apiKey?: string; defaultModel?: string; system?: string; maxResponseBytes?: number; requestTimeoutMs?: number; allowInsecureLocalhostForTests?: boolean; allowLoopbackHttp?: boolean; fetch?: typeof fetch; extraHeaders?: Readonly<Record<string, string>> }
export class OpenAiCompatibleProvider implements AgentModelProvider {
  readonly system: string; readonly defaultModel?: string; private readonly url: URL;
  constructor(private readonly options: OpenAiCompatibleProviderOptions) {
    this.system = options.system ?? 'openai_compatible'; this.defaultModel = options.defaultModel; this.url = safeUrl(options.baseUrl, options.allowInsecureLocalhostForTests, options.allowLoopbackHttp);
    const path = this.url.pathname.replace(/\/+$/, '');
    this.url.pathname = path.endsWith('/chat/completions') ? path : `${path}${path.endsWith('/v1') ? '/chat/completions' : '/v1/chat/completions'}`;
    this.url.search = ''; this.url.hash = '';
    for (const key of Object.keys(options.extraHeaders ?? {})) if (['authorization', 'host', 'content-length'].includes(key.toLowerCase())) throw new Error('Forbidden provider header');
  }
  async complete(request: ModelTurnRequest, signal: AbortSignal): Promise<ModelTurnResponse> {
    const model = request.model?.trim() || this.options.defaultModel?.trim();
    if (!model) throw new AgentError('AGENT_MODEL_ERROR', 'Model is required', 'invalid_model');
    const combined = this.options.requestTimeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(this.options.requestTimeoutMs)]);
    let response: Response | undefined;
    try {
      const headers = new Headers(this.options.extraHeaders); headers.set('content-type', 'application/json'); if (this.options.apiKey) headers.set('authorization', `Bearer ${this.options.apiKey}`);
      response = await raceAbort((this.options.fetch ?? fetch)(this.url, { method: 'POST', redirect: 'error', signal: combined, headers, body: JSON.stringify({ model, ...chatCompletionsPrompt(request), max_tokens: request.maxOutputTokens, temperature: request.temperature }) }), combined);
      if (!response.ok) throw new Error('Upstream request failed');
      const data = await readJson(response, this.options.maxResponseBytes ?? 2 * 1024 * 1024, combined);
      if (!isObject(data) || !Array.isArray(data.choices) || !isObject(data.choices[0]) || !isObject(data.choices[0].message) || !isObject(data.usage)) throw new Error('Invalid upstream response');
      const choice = data.choices[0], message = choice.message as Record<string, unknown>, usage = data.usage;
      if (!Number.isSafeInteger(usage.prompt_tokens) || Number(usage.prompt_tokens) < 0 || !Number.isSafeInteger(usage.completion_tokens) || Number(usage.completion_tokens) < 0 || !['stop', 'tool_calls', 'length'].includes(String(choice.finish_reason))) throw new Error('Invalid upstream response');
      let toolCalls: ModelToolCall[] | undefined;
      if (message.tool_calls !== undefined) {
        if (!Array.isArray(message.tool_calls) || message.tool_calls.length > 64) throw new Error('Invalid tool calls');
        toolCalls = message.tool_calls.map((call: unknown) => {
          if (!isObject(call) || typeof call.id !== 'string' || !isObject(call.function) || typeof call.function.name !== 'string' || typeof call.function.arguments !== 'string') throw new Error('Invalid tool call');
          const args: unknown = JSON.parse(call.function.arguments || '{}');
          if (!isObject(args) || !assertSafeObject(args)) throw new Error('Invalid tool arguments');
          return { id: call.id, name: call.function.name, arguments: args };
        });
        if (new Set(toolCalls.map(c => c.id)).size !== toolCalls.length) throw new Error('Duplicate tool call id');
      }
      return { content: typeof message.content === 'string' ? message.content : undefined, toolCalls, usage: { inputTokens: Number(usage.prompt_tokens), outputTokens: Number(usage.completion_tokens) }, finishReason: choice.finish_reason as ModelTurnResponse['finishReason'], model: typeof data.model === 'string' ? data.model : undefined };
    } catch (error) {
      await response?.body?.cancel().catch(() => {});
      if (combined.aborted || error instanceof AgentError && error.code === 'AGENT_TIMEOUT') throw new AgentError('AGENT_TIMEOUT', 'Model request timed out', 'provider_timeout');
      throw new AgentError('AGENT_MODEL_ERROR', 'Model request failed', 'provider_error');
    }
  }
}
