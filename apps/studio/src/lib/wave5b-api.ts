import {
  BINDING_AUTH_KINDS,
  sanitizeBindingMessage,
  type BindingAuthKind,
  type BindingDraft,
  type BindingStatus,
  type BindingTestResult,
  type ConnectBinding,
} from './connect-bindings';
import type { BackfillDraft, BackfillResult } from './bulk-runs';
import {
  extractChatReply,
  normalizeChatMeta,
  normalizeFormMeta,
  type PublicChatMeta,
  type PublicFormMeta,
} from './wave5b-forms';

type Row = Record<string, unknown>;
type Fetcher = typeof fetch;

const isRow = (x: unknown): x is Row => typeof x === 'object' && x !== null && !Array.isArray(x);
const str = (x: unknown): string | undefined => (typeof x === 'string' && x !== '' ? x : undefined);
const num = (x: unknown): number | undefined => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);
const pick = (row: Row, ...keys: string[]): unknown => {
  for (const key of keys) if (row[key] !== undefined) return row[key];
  return undefined;
};

export class Wave5bApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'Wave5bApiError';
  }
}

export function safeErrorMessage(status: number): string {
  if (status === 401 || status === 403) return 'You are not authorized to perform this action.';
  if (status === 404) return 'That item could not be found.';
  if (status === 409) return 'That change conflicts with the current state. Refresh and try again.';
  if (status === 422 || status === 400) return 'The request was not accepted. Check your input and try again.';
  if (status === 429) return 'Too many requests. Please wait a moment and try again.';
  if (status === 0) return 'Network error. Check your connection and try again.';
  return 'Something went wrong. Please try again.';
}

export interface Wave5bClientOptions {
  basePath?: string;
  publicBasePath?: string;
  fetch?: Fetcher;
  csrfToken?: () => string;
}

export interface AgentRunRow {
  id: string;
  flowSlug: string;
  status: string;
  startedAt?: string;
  toolCalls?: number;
  handoffFrom?: string;
}

export interface AgentOpsSummary {
  activeRuns: number;
  pendingApprovals: number;
  toolCallTotal: number;
  estimatedCostUsd: number;
  topFlows: Array<{ slug: string; runs: number }>;
  recentRuns: AgentRunRow[];
}

export type ApprovalStatus = 'pending' | 'approving' | 'rejecting' | 'approved' | 'rejected';

export interface AgentApproval {
  id: string;
  flowSlug: string;
  action: string;
  requestedBy?: string;
  requestedAt?: string;
  riskLevel?: string;
  status: ApprovalStatus;
}

export type ApprovalDecision = 'approve' | 'reject';

export interface BulkResult {
  accepted: number;
  skipped: number;
}

export type PublicLoad<T> = { status: 'ready'; meta: T } | { status: 'unavailable' };

const STATUSES: readonly BindingStatus[] = ['connected', 'degraded', 'unreachable', 'unauthorized'];

export function parseTestResult(raw: unknown): BindingTestResult | undefined {
  if (!isRow(raw)) return undefined;
  const source = isRow(raw.result) ? raw.result : raw;
  const status = STATUSES.find(s => s === source.status);
  if (!status) return undefined;
  const toolCount = num(pick(source, 'toolCount', 'tool_count'));
  const latencyMs = num(pick(source, 'latencyMs', 'latency_ms'));
  const testedAt = str(pick(source, 'testedAt', 'tested_at'));
  const message = sanitizeBindingMessage(str(pick(source, 'message', 'error')));
  return {
    status,
    ...(toolCount !== undefined ? { toolCount } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(testedAt ? { testedAt } : {}),
    ...(message ? { message } : {}),
  };
}

export function parseBinding(raw: unknown): ConnectBinding | null {
  if (!isRow(raw)) return null;
  const profileSlug = str(pick(raw, 'profileSlug', 'profile_slug'));
  const url = str(raw.url);
  if (!profileSlug || !url) return null;
  const authRaw = pick(raw, 'authKind', 'auth_kind');
  const authKind: BindingAuthKind = BINDING_AUTH_KINDS.find(k => k.id === authRaw)?.id ?? 'console_oauth';
  const credentialRef = str(pick(raw, 'credentialRef', 'credential_ref'));
  const lastTest = parseTestResult(pick(raw, 'lastTest', 'last_test'));
  return {
    profileSlug,
    displayName: str(pick(raw, 'displayName', 'display_name')) ?? profileSlug,
    url,
    authKind,
    enabled: raw.enabled !== false,
    ...(credentialRef ? { credentialRef } : {}),
    ...(lastTest ? { lastTest } : {}),
  };
}

export function parseSummary(raw: unknown): AgentOpsSummary {
  const row = isRow(raw) ? (isRow(raw.summary) ? raw.summary : raw) : {};
  const topRaw = pick(row, 'topFlows', 'top_flows');
  const recentRaw = pick(row, 'recentRuns', 'recent_runs', 'handoffs');
  const topFlows = Array.isArray(topRaw)
    ? topRaw.flatMap(entry => {
        if (!isRow(entry)) return [];
        const slug = str(pick(entry, 'slug', 'flowSlug', 'flow_slug'));
        return slug ? [{ slug, runs: num(pick(entry, 'runs', 'count')) ?? 0 }] : [];
      })
    : [];
  const recentRuns = Array.isArray(recentRaw)
    ? recentRaw.flatMap(entry => {
        if (!isRow(entry)) return [];
        const id = str(pick(entry, 'id', 'runId', 'run_id'));
        if (!id) return [];
        const startedAt = str(pick(entry, 'startedAt', 'started_at'));
        const toolCalls = num(pick(entry, 'toolCalls', 'tool_calls'));
        const handoffFrom = str(pick(entry, 'handoffFrom', 'handoff_from'));
        return [
          {
            id,
            flowSlug: str(pick(entry, 'flowSlug', 'flow_slug', 'flow')) ?? '',
            status: str(entry.status) ?? 'unknown',
            ...(startedAt ? { startedAt } : {}),
            ...(toolCalls !== undefined ? { toolCalls } : {}),
            ...(handoffFrom ? { handoffFrom } : {}),
          },
        ];
      })
    : [];
  return {
    activeRuns: num(pick(row, 'activeRuns', 'active_runs')) ?? 0,
    pendingApprovals: num(pick(row, 'pendingApprovals', 'pending_approvals')) ?? 0,
    toolCallTotal: num(pick(row, 'toolCallTotal', 'tool_call_total', 'toolCalls', 'tool_calls')) ?? 0,
    estimatedCostUsd: num(pick(row, 'estimatedCostUsd', 'estimated_cost_usd')) ?? 0,
    topFlows,
    recentRuns,
  };
}

export function parseApprovals(raw: unknown): AgentApproval[] {
  const list = Array.isArray(raw) ? raw : isRow(raw) && Array.isArray(raw.approvals) ? raw.approvals : [];
  return list.flatMap(entry => {
    if (!isRow(entry)) return [];
    const id = str(entry.id);
    if (!id) return [];
    const requestedBy = str(pick(entry, 'requestedBy', 'requested_by'));
    const requestedAt = str(pick(entry, 'requestedAt', 'requested_at'));
    const riskLevel = str(pick(entry, 'riskLevel', 'risk_level'));
    return [
      {
        id,
        flowSlug: str(pick(entry, 'flowSlug', 'flow_slug')) ?? '',
        action: str(pick(entry, 'action', 'summary')) ?? 'Action',
        status: 'pending' as const,
        ...(requestedBy ? { requestedBy } : {}),
        ...(requestedAt ? { requestedAt } : {}),
        ...(riskLevel ? { riskLevel } : {}),
      },
    ];
  });
}

export function markApproval(approvals: readonly AgentApproval[], id: string, status: ApprovalStatus): AgentApproval[] {
  return approvals.map(a => (a.id === id ? { ...a, status } : a));
}

export function createWave5bClient(options: Wave5bClientOptions = {}) {
  const basePath = (options.basePath ?? '/api/flows').replace(/\/+$/, '');
  const publicBase = (options.publicBasePath ?? '/api/public').replace(/\/+$/, '');
  const fetcher: Fetcher = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const seg = (value: string): string => encodeURIComponent(value);

  async function call(url: string, method: string, body?: unknown, extra?: Record<string, string>): Promise<unknown> {
    const headers: Record<string, string> = { Accept: 'application/json', ...(extra ?? {}) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      response = await fetcher(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    } catch {
      throw new Wave5bApiError(safeErrorMessage(0), 0);
    }
    if (!response.ok) throw new Wave5bApiError(safeErrorMessage(response.status), response.status);
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }

  const authed = (path: string, method = 'GET', body?: unknown): Promise<unknown> => call(`${basePath}${path}`, method, body);

  return {
    async listBindings(): Promise<ConnectBinding[]> {
      const raw = await authed('/v1/connect/bindings');
      const list = Array.isArray(raw) ? raw : isRow(raw) && Array.isArray(raw.bindings) ? raw.bindings : [];
      return list.flatMap(entry => {
        const binding = parseBinding(entry);
        return binding ? [binding] : [];
      });
    },
    async putBinding(draft: BindingDraft, enabled = true): Promise<ConnectBinding> {
      const body = {
        profileSlug: draft.profileSlug,
        displayName: draft.displayName.trim(),
        url: draft.url.trim(),
        authKind: draft.authKind,
        enabled,
        ...(draft.credentialRef.trim() ? { credentialRef: draft.credentialRef.trim() } : {}),
      };
      const raw = await authed(`/v1/connect/bindings/${seg(draft.profileSlug)}`, 'PUT', body);
      const source = isRow(raw) && isRow(raw.binding) ? raw.binding : raw;
      return parseBinding(source) ?? body;
    },
    async deleteBinding(profileSlug: string): Promise<void> {
      await authed(`/v1/connect/bindings/${seg(profileSlug)}`, 'DELETE');
    },
    async testBinding(profileSlug: string): Promise<BindingTestResult> {
      const raw = await authed(`/v1/connect/bindings/${seg(profileSlug)}/test`, 'POST', {});
      return parseTestResult(raw) ?? { status: 'unreachable', message: 'Test returned no result.' };
    },
    async agentSummary(): Promise<AgentOpsSummary> {
      return parseSummary(await authed('/v1/agent-ops/summary'));
    },
    async listApprovals(): Promise<AgentApproval[]> {
      return parseApprovals(await authed('/v1/agent-ops/approvals'));
    },
    async decideApproval(id: string, decision: ApprovalDecision, reason?: string): Promise<void> {
      const trimmed = reason?.trim();
      await authed(`/v1/agent-ops/approvals/${seg(id)}/decide`, 'POST', {
        decision,
        confirmed: true,
        ...(trimmed ? { reason: trimmed.slice(0, 500) } : {}),
      });
    },
    async bulkRetry(runIds: readonly string[]): Promise<BulkResult> {
      return parseBulk(await authed('/v1/runs/bulk-retry', 'POST', { runIds }), runIds.length);
    },
    async bulkCancel(runIds: readonly string[]): Promise<BulkResult> {
      return parseBulk(await authed('/v1/runs/bulk-cancel', 'POST', { runIds }), runIds.length);
    },
    async backfill(draft: BackfillDraft): Promise<BackfillResult> {
      const raw = await authed(`/v1/flows/${seg(draft.flowSlug)}/backfill`, 'POST', {
        fromIso: draft.fromIso,
        toIso: draft.toIso,
        dryRun: draft.dryRun,
        maxRuns: draft.maxRuns,
      });
      const row = isRow(raw) ? raw : {};
      return {
        started: num(row.started) ?? 0,
        skipped: num(row.skipped) ?? 0,
        filtered: num(row.filtered) ?? 0,
        dryRun: typeof row.dryRun === 'boolean' ? row.dryRun : typeof row.dry_run === 'boolean' ? row.dry_run : draft.dryRun,
      };
    },
    async loadPublicForm(token: string): Promise<PublicLoad<PublicFormMeta>> {
      try {
        const meta = normalizeFormMeta(await call(`${publicBase}/forms/${seg(token)}`, 'GET'));
        return meta ? { status: 'ready', meta } : { status: 'unavailable' };
      } catch {
        return { status: 'unavailable' };
      }
    },
    async submitPublicForm(token: string, values: Record<string, string | number | boolean>): Promise<void> {
      await call(`${publicBase}/forms/${seg(token)}`, 'POST', { values }, csrfHeaders(options.csrfToken));
    },
    async loadPublicChat(token: string): Promise<PublicLoad<PublicChatMeta>> {
      try {
        const meta = normalizeChatMeta(await call(`${publicBase}/chats/${seg(token)}`, 'GET'));
        return meta ? { status: 'ready', meta } : { status: 'unavailable' };
      } catch {
        return { status: 'unavailable' };
      }
    },
    async sendChatMessage(token: string, sessionId: string, message: string): Promise<string> {
      const raw = await call(`${publicBase}/chat/${seg(token)}`, 'POST', { sessionId, message }, csrfHeaders(options.csrfToken));
      const reply = extractChatReply(raw);
      if (!reply) throw new Wave5bApiError(safeErrorMessage(500), 500);
      return reply;
    },
  };
}

function csrfHeaders(csrfToken: (() => string) | undefined): Record<string, string> {
  return csrfToken ? { 'X-CSRF-Token': csrfToken() } : {};
}

function parseBulk(raw: unknown, requested: number): BulkResult {
  const row = isRow(raw) ? raw : {};
  const accepted = num(pick(row, 'accepted', 'retried', 'canceled', 'cancelled', 'count')) ?? requested;
  return { accepted, skipped: num(row.skipped) ?? Math.max(0, requested - accepted) };
}

export type Wave5bClient = ReturnType<typeof createWave5bClient>;
