import { timingSafeEqual } from 'node:crypto';
import { scanRawSecrets } from '@archwayai/flows-config';
import { computeToolDigest, type PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import { isObject } from '@archwayai/flows-extensions';
import { AgentError } from './provider.js';
import { assertSafeObject, cleanValue, raceAbort, readJson, safeUrl, truncateUtf8 } from './util.js';

export type ProfileTokenResolver = (orgId: string, connectProfileSlug: string, signal?: AbortSignal) => Promise<string> | string;
export interface AgentWarrant { warrantToken?: string; actionId: string; orgId?: string; tool?: string; expiresAt?: string | number; warrantId?: string; payloadSha256?: string }
export type WarrantVerifier = (params: { orgId: string; connectProfileSlug: string; toolName: string; schemaHash: string; arguments: Record<string, unknown>; warrant: AgentWarrant }, signal?: AbortSignal) => Promise<{ ok: true; actionId: string } | { ok: false; reason?: string }>;
export interface ConnectMcpToolDescriptor extends PinnedConnectToolDescriptor { _meta?: Record<string, unknown> }
export interface AgentToolContext { orgId: string; connectProfileSlug: string; allowedTools: readonly string[]; schemaHashes?: Readonly<Record<string, string>>; allowGovernedWrites?: boolean; warrant?: AgentWarrant; consumedActionIds?: Set<string>; idempotencyKey?: string; maxToolOutputBytes?: number; toolResultSecretPolicy?: 'redact' | 'fail_closed' }
export interface AgentToolCall { id?: string; name: string; arguments: Record<string, unknown> }
export interface AgentToolCallResult { content: string; structuredContent?: unknown; isError?: boolean; redacted?: boolean; truncated?: boolean; ledgerSealed?: 'succeeded' | 'failed' }
export interface AgentToolExecutor { readonly tracksPreDispatch?: boolean; listTools(ctx: AgentToolContext, signal: AbortSignal): Promise<readonly ConnectMcpToolDescriptor[]>; callTool(ctx: AgentToolContext, call: AgentToolCall, signal: AbortSignal, onBeforeDispatch?: () => void, onConfirmedWrite?: (actionId: string) => void): Promise<AgentToolCallResult> }
export function isMcpCallToolResult(value: Record<string, unknown>): boolean {
  if (value.isError !== undefined && typeof value.isError !== 'boolean') return false;
  const hasContent = value.content !== undefined;
  if (hasContent && (!Array.isArray(value.content) || value.content.some(block => !isObject(block) || typeof block.type !== 'string' || !block.type.trim()))) return false;
  const hasStructuredContent = value.structuredContent !== undefined;
  if (hasStructuredContent && !isObject(value.structuredContent)) return false;
  return hasContent || hasStructuredContent;
}
export function validateWarrant(warrant: AgentWarrant | undefined, orgId: string, tool?: string): asserts warrant is AgentWarrant {
  if (!warrant || typeof warrant.actionId !== 'string' || !warrant.actionId.trim() || warrant.actionId !== warrant.actionId.trim() || typeof warrant.warrantToken !== 'string' || !warrant.warrantToken.trim() || warrant.orgId !== orgId || typeof warrant.tool !== 'string' || !warrant.tool.trim() || (tool !== undefined && warrant.tool !== tool) || (typeof warrant.expiresAt !== 'string' && typeof warrant.expiresAt !== 'number') || !Number.isFinite(new Date(warrant.expiresAt).getTime()) || new Date(warrant.expiresAt).getTime() <= Date.now()) throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Invalid warrant');
}
function decodePercent(value: string): string {
  let out = value.normalize('NFKC').replace(/\p{Cf}/gu, '');
  for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(out); i++) out = out.replace(/(?:%[0-9a-f]{2})+/gi, encoded => { try { return decodeURIComponent(encoded); } catch { return encoded.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))); } }).normalize('NFKC').replace(/\p{Cf}/gu, '');
  if (/%[0-9a-f]{2}/i.test(out)) throw new AgentError('AGENT_SELF_APPROVAL_BLOCKED', 'Invalid encoded argument');
  return out;
}
export function isSelfApprovalForbidden(name: string, targetUrl?: string): boolean {
  const normalized = name.normalize('NFKC').replace(/\p{Cf}/gu, '').toLowerCase().replace(/[_\-.:/\s]+/g, '');
  if (/(?:killswitch|humandecision|submitapproval|(?:actionledger|ledger)(?:approve|decide|deny|reject|reconcile|feedback|warrant|killswitch)|(?:approve|decide|deny|reject|reconcile)action|warrantverify)/.test(normalized)) return true;
  if (!targetUrl) return false;
  const decoded = decodePercent(targetUrl).toLowerCase();
  const route = /\/v1\/(?:orgs\/[^/?#]+\/)?(?:actions\/[^/?#]+\/(?:decide|approve|deny|reject|reconcile|feedback|warrant)|kill[-_]?switch|warrants?)(?:[^/?#]*)/;
  const collapse = (value: string) => value.replace(/\/{2,}/g, '/');
  if (route.test(collapse(decoded))) return true;
  try {
    const url = new URL(decoded.replace(/([^:]|^)\/{2,}/g, '$1/'), 'https://agent.invalid');
    const normalizedUrl = new URL(collapse(url.pathname), url.origin);
    if (route.test(normalizedUrl.pathname) || route.test(collapse(decodePercent(url.search)))) return true;
    for (const [key, value] of url.searchParams) for (const part of [key, value]) {
      const candidate = new URL(collapse(decodePercent(part)), 'https://agent.invalid');
      if (route.test(candidate.pathname)) return true;
    }
    return false;
  } catch (error) { if (error instanceof AgentError) throw error; return false; }
}
export function assertNoSelfApprovalInArgs(args: unknown): void {
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): void => {
    if (depth > 64) throw new AgentError('AGENT_SELF_APPROVAL_BLOCKED', 'Invalid tool arguments');
    if (typeof v === 'string' && isSelfApprovalForbidden('', v)) throw new AgentError('AGENT_SELF_APPROVAL_BLOCKED', 'Self-approval is forbidden');
    if (v && typeof v === 'object') { if (seen.has(v)) throw new AgentError('AGENT_SELF_APPROVAL_BLOCKED', 'Invalid tool arguments'); seen.add(v); for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(v))) { walk(key, depth + 1); if ('value' in d) walk(d.value, depth + 1); } seen.delete(v); }
  }; walk(args, 0);
}
export interface ConnectMcpToolExecutorOptions {
  baseUrl: string; tokenResolver: ProfileTokenResolver; warrantVerifier?: WarrantVerifier;
  completeAction?: (params: { orgId: string; actionId: string; warrant: AgentWarrant; status: 'succeeded' | 'failed' | 'unknown' }, signal?: AbortSignal) => Promise<void>;
  allowInsecureLocalhostForTests?: boolean; allowLoopbackHttp?: boolean; maxResponseBytes?: number; requestTimeoutMs?: number; fetch?: typeof fetch; cacheTtlMs?: number;
}
export class ConnectMcpToolExecutor implements AgentToolExecutor {
  readonly tracksPreDispatch = true;
  private readonly url: URL; private readonly cache = new Map<string, { expires: number; tools: ConnectMcpToolDescriptor[] }>();
  constructor(private readonly options: ConnectMcpToolExecutorOptions) {
    this.url = safeUrl(options.baseUrl, options.allowInsecureLocalhostForTests, options.allowLoopbackHttp);
    const trimmedPath = this.url.pathname.replace(/\/+$/, '');
    this.url.pathname = trimmedPath.endsWith('/api/mcp') || trimmedPath.endsWith('/mcp')
      ? trimmedPath
      : `${trimmedPath}${trimmedPath.endsWith('/api') ? '/mcp' : '/api/mcp'}`;
    this.url.search = '';
    this.url.hash = '';
  }
  private async rpc(ctx: AgentToolContext, method: string, params: unknown, signal: AbortSignal, idempotencyKey?: string, beforeSend?: () => Promise<void>, onBeforeDispatch?: () => void): Promise<unknown> {
    const combined = this.options.requestTimeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(this.options.requestTimeoutMs)]);
    try {
      const token = await raceAbort(Promise.resolve(this.options.tokenResolver(ctx.orgId, ctx.connectProfileSlug, combined)), combined);
      if (typeof token !== 'string' || !token.trim() || /[\r\n\x00-\x1f\x7f]/.test(token)) throw new AgentError('AGENT_MODEL_ERROR', 'Invalid Connect profile token');
      if (beforeSend) await raceAbort(beforeSend(), combined);
      combined.throwIfAborted();
      onBeforeDispatch?.();
      const response = await raceAbort((this.options.fetch ?? fetch)(this.url, { method: 'POST', signal: combined, redirect: 'error', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-archway-org-id': ctx.orgId, 'x-archway-connect-profile': ctx.connectProfileSlug, ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), combined);
      if (!response.ok) throw new Error('Connect request failed');
      const data = await readJson(response, this.options.maxResponseBytes ?? 2 * 1024 * 1024, combined);
      if (!isObject(data) || data.jsonrpc !== '2.0' || data.id !== 1 || !isObject(data.result) || data.error !== undefined) throw new Error('Invalid Connect response');
      return data.result;
    } catch (e) { if (combined.aborted || e instanceof AgentError && e.code === 'AGENT_TIMEOUT') throw new AgentError('AGENT_TIMEOUT', 'Connect request timed out'); if (e instanceof AgentError) throw e; throw new AgentError('AGENT_MODEL_ERROR', 'Connect request failed'); }
  }
  async listTools(ctx: AgentToolContext, signal: AbortSignal): Promise<readonly ConnectMcpToolDescriptor[]> {
    if (!ctx.allowedTools.length) throw new AgentError('AGENT_TOOL_NOT_ALLOWED', 'Tool allowlist is empty');
    const key = JSON.stringify([ctx.orgId, ctx.connectProfileSlug]); let entry = this.cache.get(key);
    if (!entry || entry.expires <= Date.now()) {
      const response = await this.rpc(ctx, 'tools/list', {}, signal);
      if (!isObject(response) || !Array.isArray(response.tools) || response.tools.some(t => !isObject(t) || typeof t.name !== 'string')) throw new AgentError('AGENT_MODEL_ERROR', 'Invalid Connect tool list');
      const tools = response.tools.filter((t: ConnectMcpToolDescriptor) => !isSelfApprovalForbidden(t.name)) as ConnectMcpToolDescriptor[];
      if (new Set(tools.map(t => t.name)).size !== tools.length) throw new AgentError('AGENT_MODEL_ERROR', 'Duplicate Connect tool');
      entry = { expires: Date.now() + (this.options.cacheTtlMs ?? 30_000), tools }; this.cache.set(key, entry);
    }
    return structuredClone(entry.tools.filter(t => ctx.allowedTools.includes(t.name)));
  }
  async callTool(ctx: AgentToolContext, call: AgentToolCall, signal: AbortSignal, onBeforeDispatch?: () => void, onConfirmedWrite?: (actionId: string) => void): Promise<AgentToolCallResult> {
    if (ctx.allowGovernedWrites) validateWarrant(ctx.warrant, ctx.orgId);
    if (isSelfApprovalForbidden(call.name)) throw new AgentError('AGENT_SELF_APPROVAL_BLOCKED', 'Self-approval is forbidden');
    assertNoSelfApprovalInArgs(call.arguments);
    if (!ctx.allowedTools.length || !ctx.allowedTools.includes(call.name)) throw new AgentError('AGENT_TOOL_NOT_ALLOWED', 'Tool is not allowed');
    if (!isObject(call.arguments) || !assertSafeObject(call.arguments) || scanRawSecrets(call.arguments).length) throw new AgentError('AGENT_SECRET_DETECTED', 'Tool arguments rejected');
    const descriptor = (await this.listTools(ctx, signal)).find(t => t.name === call.name);
    if (!descriptor) throw new AgentError('AGENT_TOOL_NOT_ALLOWED', 'Tool not found');
    if (ctx.schemaHashes?.[call.name]) {
      let actual: string; try { actual = computeToolDigest(descriptor); } catch { throw new AgentError('AGENT_TOOL_NOT_ALLOWED', 'Tool digest rejected'); }
      const a = Buffer.from(actual), b = Buffer.from(ctx.schemaHashes[call.name]!);
      if (a.length !== b.length || !timingSafeEqual(a, b)) throw new AgentError('AGENT_TOOL_NOT_ALLOWED', 'Tool digest mismatch');
    }
    const write = descriptor.annotations?.readOnlyHint !== true || descriptor.annotations?.destructiveHint === true;
    let actionId: string | undefined; let verified = false; let dispatched = false; let sealed = false; let sealedStatus: 'succeeded' | 'failed' | undefined;
    if (write) {
      if (!ctx.allowGovernedWrites || !ctx.warrant || !this.options.warrantVerifier || !this.options.completeAction) throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Governed write requires ledger verification and completion');
      validateWarrant(ctx.warrant, ctx.orgId, call.name);
      if (!ctx.schemaHashes?.[call.name]) throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Governed write requires a schema hash');
      ctx.consumedActionIds ??= new Set<string>();
      if (ctx.consumedActionIds.size) throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Warrant already consumed');
      actionId = ctx.warrant.actionId;
    }
    const verify = actionId ? async () => {
      if (ctx.consumedActionIds?.size) throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Warrant already consumed');
      validateWarrant(ctx.warrant, ctx.orgId, call.name);
      ctx.consumedActionIds?.add(actionId!);
      const result = await this.options.warrantVerifier!({ orgId: ctx.orgId, connectProfileSlug: ctx.connectProfileSlug, toolName: call.name, schemaHash: ctx.schemaHashes![call.name]!, arguments: call.arguments, warrant: ctx.warrant! }, signal);
      if (!result.ok || result.actionId !== actionId) throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Warrant rejected');
      verified = true;
    } : undefined;
    const idempotencyKey = actionId === undefined ? undefined : ctx.idempotencyKey ?? actionId;
    if (actionId !== undefined && ctx.idempotencyKey !== undefined && !/^[\x21-\x7e]{1,512}$/.test(ctx.idempotencyKey)) throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Invalid idempotency key');
    let result: unknown;
    try {
      result = await this.rpc(ctx, 'tools/call', { name: call.name, arguments: call.arguments, ...(idempotencyKey ? { _meta: { idempotencyKey } } : {}) }, signal, idempotencyKey, verify, () => { onBeforeDispatch?.(); dispatched = true; });
      if (!isObject(result) || !assertSafeObject(result) || !isMcpCallToolResult(result)) throw new AgentError('AGENT_MODEL_ERROR', 'Invalid tool result');
      if (actionId) {
        const status: 'succeeded' | 'failed' = isObject(result) && result.isError === true ? 'failed' : 'succeeded';
        await raceAbort(this.options.completeAction!({ orgId: ctx.orgId, actionId, warrant: ctx.warrant!, status }, signal), signal);
        sealed = true; sealedStatus = status;
        if (status === 'succeeded') onConfirmedWrite?.(actionId);
      }
    } catch (error) { if (actionId && dispatched && verified && !sealed) { try { await raceAbort(this.options.completeAction!({ orgId: ctx.orgId, actionId, warrant: ctx.warrant!, status: 'unknown' }, AbortSignal.timeout(5000)), AbortSignal.timeout(5000)); } catch {} } throw error; }
    if (!isObject(result)) throw new AgentError('AGENT_MODEL_ERROR', 'Invalid tool result');
    const found = scanRawSecrets(result).length > 0;
    if (found && ctx.toolResultSecretPolicy === 'fail_closed') throw new AgentError('AGENT_SECRET_DETECTED', 'Tool result rejected');
    const cleaned = found ? cleanValue(result) : result;
    if (!isObject(cleaned) || scanRawSecrets(cleaned).length) throw new AgentError('AGENT_SECRET_DETECTED', 'Tool result rejected');
    const text = Array.isArray(cleaned.content) ? cleaned.content.map(x => isObject(x) && typeof x.text === 'string' ? x.text : '').filter(Boolean).join('\n') : '';
    const max = ctx.maxToolOutputBytes ?? 65_536; const content = truncateUtf8(text, max); const truncated = Buffer.byteLength(text) > max;
    const structured = cleaned.structuredContent;
    return { content, structuredContent: structured !== undefined && Buffer.byteLength(content) + Buffer.byteLength(JSON.stringify(structured)) <= max && !truncated ? structured : undefined, isError: cleaned.isError === true, redacted: found || undefined, truncated: truncated || undefined, ...(sealedStatus === undefined ? {} : { ledgerSealed: sealedStatus }) };
  }
}
