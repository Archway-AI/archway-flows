import {
  BINDING_AUTH_KINDS,
  sanitizeBindingMessage,
  type BindingAuthKind,
  type BindingDraft,
  type BindingStatus,
  type BindingTestResult,
  type ConnectBinding,
} from './connect-bindings';
import {
  chunkRunIds,
  mergeBulkOutcomes,
  type BackfillItemResult,
  type BackfillRequest,
  type BackfillResult,
  type BulkOutcome,
  type BulkRunResult,
} from './bulk-runs';
import {
  normalizeChatMeta,
  normalizeFormMeta,
  type FormValues,
  type PublicChatMeta,
  type PublicFormMeta,
} from './wave5b-forms';

type Row = Record<string, unknown>;
type Fetcher = typeof fetch;

const isRow = (x: unknown): x is Row => typeof x === 'object' && x !== null && !Array.isArray(x);
const str = (x: unknown): string | undefined => (typeof x === 'string' && x !== '' ? x : undefined);
const num = (x: unknown): number | undefined => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);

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

export type ApprovalStatus = 'pending' | 'approving' | 'rejecting' | 'approved' | 'rejected';
export type ApprovalDecision = 'approved' | 'rejected';
export type OutboxHealth = 'idle' | 'healthy' | 'degraded';

export interface AgentApproval {
  runId: string;
  flowSlug: string;
  nodeId: string | null;
  decidable: boolean;
  startedAt: string;
  status: ApprovalStatus;
}

export interface AgentHandoff {
  runId: string;
  handoffId?: string;
  senderAgent?: string;
  targetFlowSlug?: string;
  replyChannelKind?: string;
  createdAt: string;
}

export interface ActiveAgent {
  agentId: string;
  handoffs: number;
  lastSeenAt: string;
}

export interface CallbackOutbox {
  registeredCallbacks: number;
  pending: number;
  retrying: number;
  maxAttempts: number;
  oldestAgeSec: number;
  health: OutboxHealth;
}

export interface AgentOpsSummary {
  windowDays: number;
  runs: number;
  succeeded: number;
  failed: number;
  pendingApprovals: number;
  totalTokens: number;
  totalCostUsd: number;
  avgTurns: number;
  handoffs: { total: number; recent: AgentHandoff[] };
  activeAgents: ActiveAgent[];
  callbackOutbox: CallbackOutbox;
  waitingApprovals: AgentApproval[];
}

export type FormSubmitResult = { duplicate: boolean };
export type ChatSendResult = { reply?: string; duplicate?: boolean };

export type PublicLoad<T> = { status: 'ready'; meta: T } | { status: 'unavailable' };

const STATUSES: readonly BindingStatus[] = ['connected', 'degraded', 'unreachable', 'unauthorized', 'unknown'];
const OUTBOX_HEALTH: readonly OutboxHealth[] = ['idle', 'healthy', 'degraded'];

export function parseTestResult(raw: unknown): BindingTestResult | undefined {
  if (!isRow(raw)) return undefined;
  const status = STATUSES.find(s => s === raw.status);
  if (!status) return undefined;
  const toolCount = num(raw.toolCount);
  const latencyMs = num(raw.latencyMs);
  const message = sanitizeBindingMessage(str(raw.error));
  return {
    status,
    ...(toolCount !== undefined ? { toolCount } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(message ? { message } : {}),
  };
}

export function parseBinding(raw: unknown): ConnectBinding | null {
  if (!isRow(raw)) return null;
  const profileSlug = str(raw.profileSlug);
  const url = str(raw.url);
  const authKind: BindingAuthKind | undefined = BINDING_AUTH_KINDS.find(k => k.id === raw.authKind)?.id;
  if (!profileSlug || !url || !authKind) return null;
  const credentialRef = str(raw.credentialRef);
  const lastTestedAt = str(raw.lastTestedAt);
  const lastError = sanitizeBindingMessage(str(raw.lastError));
  const toolCount = num(raw.toolCount);
  return {
    profileSlug,
    displayName: str(raw.displayName) ?? profileSlug,
    url,
    authKind,
    enabled: raw.enabled !== false,
    status: STATUSES.find(s => s === raw.status) ?? 'unknown',
    ...(credentialRef ? { credentialRef } : {}),
    ...(lastTestedAt ? { lastTestedAt } : {}),
    ...(lastError ? { lastError } : {}),
    ...(toolCount !== undefined ? { toolCount } : {}),
  };
}

function parseWaitingApprovals(raw: unknown): AgentApproval[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(entry => {
    if (!isRow(entry)) return [];
    const runId = str(entry.runId);
    if (!runId) return [];
    return [
      {
        runId,
        flowSlug: str(entry.flowSlug) ?? '',
        nodeId: str(entry.nodeId) ?? null,
        decidable: entry.decidable === true,
        startedAt: str(entry.startedAt) ?? '',
        status: 'pending' as const,
      },
    ];
  });
}

function parseHandoffs(raw: unknown): { total: number; recent: AgentHandoff[] } {
  const row = isRow(raw) ? raw : {};
  const recent = Array.isArray(row.recent)
    ? row.recent.flatMap(entry => {
        if (!isRow(entry)) return [];
        const runId = str(entry.runId);
        if (!runId) return [];
        const handoffId = str(entry.handoffId);
        const senderAgent = str(entry.senderAgent);
        const targetFlowSlug = str(entry.targetFlowSlug);
        const replyChannelKind = str(entry.replyChannelKind);
        return [
          {
            runId,
            createdAt: str(entry.createdAt) ?? '',
            ...(handoffId ? { handoffId } : {}),
            ...(senderAgent ? { senderAgent } : {}),
            ...(targetFlowSlug ? { targetFlowSlug } : {}),
            ...(replyChannelKind ? { replyChannelKind } : {}),
          },
        ];
      })
    : [];
  return { total: num(row.total) ?? recent.length, recent };
}

function parseActiveAgents(raw: unknown): ActiveAgent[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(entry => {
    if (!isRow(entry)) return [];
    const agentId = str(entry.agentId);
    return agentId ? [{ agentId, handoffs: num(entry.handoffs) ?? 0, lastSeenAt: str(entry.lastSeenAt) ?? '' }] : [];
  });
}

function parseOutbox(raw: unknown): CallbackOutbox {
  const row = isRow(raw) ? raw : {};
  return {
    registeredCallbacks: num(row.registeredCallbacks) ?? 0,
    pending: num(row.pending) ?? 0,
    retrying: num(row.retrying) ?? 0,
    maxAttempts: num(row.maxAttempts) ?? 0,
    oldestAgeSec: num(row.oldestAgeSec) ?? 0,
    health: OUTBOX_HEALTH.find(h => h === row.health) ?? 'idle',
  };
}

export function parseSummary(raw: unknown): AgentOpsSummary {
  const row = isRow(raw) ? raw : {};
  return {
    windowDays: num(row.windowDays) ?? 7,
    runs: num(row.runs) ?? 0,
    succeeded: num(row.succeeded) ?? 0,
    failed: num(row.failed) ?? 0,
    pendingApprovals: num(row.pendingApprovals) ?? 0,
    totalTokens: num(row.totalTokens) ?? 0,
    totalCostUsd: num(row.totalCostUsd) ?? 0,
    avgTurns: num(row.avgTurns) ?? 0,
    handoffs: parseHandoffs(row.handoffs),
    activeAgents: parseActiveAgents(row.activeAgents),
    callbackOutbox: parseOutbox(row.callbackOutbox),
    waitingApprovals: parseWaitingApprovals(row.waitingApprovals),
  };
}

export function markApproval(approvals: readonly AgentApproval[], runId: string, status: ApprovalStatus): AgentApproval[] {
  return approvals.map(a => (a.runId === runId ? { ...a, status } : a));
}

export function parseBulkOutcome(raw: unknown, operation: BulkOutcome['operation']): BulkOutcome | null {
  if (!isRow(raw) || raw.operation !== operation) return null;
  const requested = num(raw.requested);
  const succeeded = num(raw.succeeded);
  const failed = num(raw.failed);
  if (requested === undefined || succeeded === undefined || failed === undefined || !Array.isArray(raw.results)) return null;
  const results: BulkRunResult[] = raw.results.flatMap(entry => {
    if (!isRow(entry)) return [];
    const runId = str(entry.runId);
    if (!runId || typeof entry.ok !== 'boolean') return [];
    const error = str(entry.error);
    return [{ runId, ok: entry.ok, ...(error ? { error } : {}) }];
  });
  return { operation, requested, succeeded, failed, results };
}

export function parseBackfillResult(raw: unknown): BackfillResult | null {
  if (!isRow(raw) || typeof raw.dryRun !== 'boolean') return null;
  const requested = num(raw.requested);
  if (requested === undefined || !Array.isArray(raw.results)) return null;
  const results: BackfillItemResult[] = raw.results.flatMap(entry => {
    if (!isRow(entry)) return [];
    const index = num(entry.index);
    const status = str(entry.status);
    if (index === undefined || !status) return [];
    const workflowId = str(entry.workflowId);
    const runId = str(entry.runId);
    const error = str(entry.error);
    return [{ index, status, ...(workflowId ? { workflowId } : {}), ...(runId ? { runId } : {}), ...(error ? { error } : {}) }];
  });
  return {
    dryRun: raw.dryRun,
    requested,
    wouldStart: num(raw.wouldStart) ?? 0,
    started: num(raw.started) ?? 0,
    skipped: num(raw.skipped) ?? 0,
    duplicates: num(raw.duplicates) ?? 0,
    failed: num(raw.failed) ?? 0,
    results,
  };
}

const NODE_ID_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_REASON_CHARS = 1000;

export function createWave5bClient(options: Wave5bClientOptions = {}) {
  const basePath = (options.basePath ?? '/api/flows').replace(/\/+$/, '');
  const publicBase = (options.publicBasePath ?? '/api/public').replace(/\/+$/, '');
  const fetcher: Fetcher = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const seg = (value: string): string => encodeURIComponent(value);

  async function exchange(
    url: string,
    method: string,
    body?: unknown,
    extra?: Record<string, string>,
    tolerate: readonly number[] = [],
  ): Promise<{ status: number; body: unknown }> {
    const headers: Record<string, string> = { Accept: 'application/json', ...(extra ?? {}) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      response = await fetcher(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    } catch {
      throw new Wave5bApiError(safeErrorMessage(0), 0);
    }
    if (!response.ok && !tolerate.includes(response.status)) throw new Wave5bApiError(safeErrorMessage(response.status), response.status);
    const text = await response.text();
    if (!text) return { status: response.status, body: null };
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: response.status, body: null };
    }
  }

  async function call(
    url: string,
    method: string,
    body?: unknown,
    extra?: Record<string, string>,
    tolerate: readonly number[] = [],
  ): Promise<unknown> {
    return (await exchange(url, method, body, extra, tolerate)).body;
  }

  const authed = (path: string, method = 'GET', body?: unknown, tolerate?: readonly number[]): Promise<unknown> =>
    call(`${basePath}${path}`, method, body, undefined, tolerate);

  async function bulk(operation: BulkOutcome['operation'], runIds: readonly string[]): Promise<BulkOutcome> {
    const path = operation === 'retry' ? '/v1/runs/bulk-retry' : '/v1/runs/bulk-cancel';
    const outcomes: BulkOutcome[] = [];
    for (const chunk of chunkRunIds(runIds)) {
      try {
        const parsed = parseBulkOutcome(await authed(path, 'POST', { runIds: chunk }), operation);
        outcomes.push(parsed ?? failedChunk(operation, chunk, 'invalid_response'));
      } catch (caught) {
        outcomes.push(failedChunk(operation, chunk, caught instanceof Wave5bApiError && caught.status > 0 ? `http_${caught.status}` : 'request_failed'));
      }
    }
    return mergeBulkOutcomes(operation, outcomes);
  }

  return {
    async listBindings(): Promise<ConnectBinding[]> {
      const raw = await authed('/v1/connect/bindings');
      const list = isRow(raw) && Array.isArray(raw.bindings) ? raw.bindings : [];
      return list.flatMap(entry => {
        const binding = parseBinding(entry);
        return binding ? [binding] : [];
      });
    },
    async putBinding(draft: BindingDraft, enabled = true): Promise<ConnectBinding> {
      const credentialRef = draft.credentialRef.trim();
      const body = {
        url: draft.url.trim(),
        authKind: draft.authKind,
        ...(credentialRef ? { credentialRef } : {}),
        displayName: draft.displayName.trim(),
        enabled,
      };
      const raw = await authed(`/v1/connect/bindings/${seg(draft.profileSlug)}`, 'PUT', body);
      const parsed = isRow(raw) ? parseBinding(raw.binding) : null;
      if (!parsed) throw new Wave5bApiError(safeErrorMessage(500), 500);
      return parsed;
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
    async decideApproval(runId: string, decision: ApprovalDecision, nodeId: string | null, reason?: string): Promise<void> {
      const trimmed = reason?.trim();
      await authed(`/v1/agent-ops/approvals/${seg(runId)}/decide`, 'POST', {
        decision,
        ...(nodeId && NODE_ID_PATTERN.test(nodeId) ? { nodeId } : {}),
        ...(trimmed ? { reason: trimmed.slice(0, MAX_REASON_CHARS) } : {}),
      });
    },
    bulkRetry: (runIds: readonly string[]): Promise<BulkOutcome> => bulk('retry', runIds),
    bulkCancel: (runIds: readonly string[]): Promise<BulkOutcome> => bulk('cancel', runIds),
    async backfill(flowSlug: string, request: BackfillRequest): Promise<BackfillResult> {
      const { status, body } = await exchange(`${basePath}/v1/flows/${seg(flowSlug)}/backfill`, 'POST', request, undefined, [429]);
      if (status === 429 && (!isRow(body) || body.error === 'rate_limited' || !Array.isArray(body.results))) {
        throw new Wave5bApiError('Too many requests. Try again shortly.', 429);
      }
      const parsed = parseBackfillResult(body);
      if (!parsed) throw new Wave5bApiError(safeErrorMessage(500), 500);
      return parsed;
    },
    async loadPublicForm(token: string): Promise<PublicLoad<PublicFormMeta>> {
      try {
        const meta = normalizeFormMeta(await call(`${publicBase}/forms/${seg(token)}`, 'GET'));
        return meta ? { status: 'ready', meta } : { status: 'unavailable' };
      } catch {
        return { status: 'unavailable' };
      }
    },
    async submitPublicForm(token: string, fields: FormValues | Record<string, string | number | boolean>,
      submissionId: string,
    ): Promise<FormSubmitResult> {
      const raw = await call(
        `${publicBase}/forms/${seg(token)}`,
        'POST',
        { fields, submissionId },
        csrfHeaders(options.csrfToken),
      );
      return { duplicate: isRow(raw) && raw.duplicate === true };
    },
    async loadPublicChat(token: string): Promise<PublicLoad<PublicChatMeta>> {
      try {
        const meta = normalizeChatMeta(await call(`${publicBase}/chats/${seg(token)}`, 'GET'));
        return meta ? { status: 'ready', meta } : { status: 'unavailable' };
      } catch {
        return { status: 'unavailable' };
      }
    },
    async sendChatMessage(token: string, sessionId: string, message: string, messageId: string): Promise<ChatSendResult> {
      const raw = await call(
        `${publicBase}/chat/${seg(token)}`,
        'POST',
        { message, messageId, sessionId },
        csrfHeaders(options.csrfToken),
      );
      if (!isRow(raw) || raw.ok !== true) throw new Wave5bApiError(safeErrorMessage(500), 500);
      const reply = typeof raw.reply === 'string' && raw.reply.trim() ? raw.reply : undefined;
      return { ...(reply ? { reply } : {}), ...(raw.duplicate === true ? { duplicate: true } : {}) };
    },
  };
}

function csrfHeaders(csrfToken: (() => string) | undefined): Record<string, string> {
  return csrfToken ? { 'X-CSRF-Token': csrfToken() } : {};
}

function failedChunk(operation: BulkOutcome['operation'], runIds: readonly string[], error: string): BulkOutcome {
  return {
    operation,
    requested: runIds.length,
    succeeded: 0,
    failed: runIds.length,
    results: runIds.map(runId => ({ runId, ok: false, error })),
  };
}

export type Wave5bClient = ReturnType<typeof createWave5bClient>;
