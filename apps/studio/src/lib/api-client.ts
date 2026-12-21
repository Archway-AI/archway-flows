import type { DryRunSimulationResult, ExtensionManifest, StudioDataSource, StudioFlow, StudioRun, StudioRunStep } from './types';

function safeBase(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(raw)) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
    return url;
  } catch { return null; }
}
function safeSegment(value: string, label: string): string {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(value) || value === '.' || value.includes('..') || value.includes('/')) throw new Error(`Invalid ${label}`);
  return encodeURIComponent(value);
}
function appendPath(base: URL, path: string): string {
  return `${base.origin}${base.pathname.replace(/\/+$/, '')}${path}`;
}
export function buildActionLedgerUrl(baseUrl: string, actionId: string): string | null {
  const base = safeBase(baseUrl);
  if (!base || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(actionId) || actionId.includes('..')) return null;
  return appendPath(base, `/requests/${encodeURIComponent(actionId)}`);
}
export function buildConnectKeysUrl(connectConsoleUrl: string): string | null {
  const base = safeBase(connectConsoleUrl);
  return base ? appendPath(base, '/connect/keys') : null;
}
export class FlowsApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly body: unknown) { super(message); this.name = 'FlowsApiError'; }
}
export class ReplayConflictError extends FlowsApiError {
  readonly code = 'REPLAY_NON_IDEMPOTENT_REFUSED';
  constructor(public readonly blockedNodes: string[], body: unknown) { super('Replay blocked by non-idempotent nodes', 409, body); this.name = 'ReplayConflictError'; }
}
type ApiRecord = Record<string, unknown>;
type Fetch = typeof fetch;
const object = (x: unknown): x is ApiRecord => typeof x === 'object' && x !== null && !Array.isArray(x);
const str = (x: unknown): string | undefined => typeof x === 'string' ? x : undefined;
function apiRun(row: ApiRecord): StudioRun {
  const startedAt = str(row.started_at); const finishedAt = str(row.finished_at);
  const elapsed = startedAt && finishedAt ? Date.parse(finishedAt) - Date.parse(startedAt) : NaN;
  return { id: String(row.id ?? row.run_record_id ?? row.run_id ?? ''), flowSlug: String(row.flow_slug ?? ''), status: String(row.status ?? 'pending'), ...(startedAt ? { startedAt } : {}), ...(finishedAt ? { finishedAt } : {}), ...(Number.isFinite(elapsed) ? { durationMs: elapsed } : {}), ...(str(row.error_summary) ? { errorSummary: String(row.error_summary) } : {}) };
}
function apiStep(row: ApiRecord): StudioRunStep {
  const started = str(row.started_at); const finished = str(row.finished_at); const duration = typeof row.duration_ms === 'number' ? row.duration_ms : started && finished ? Date.parse(finished) - Date.parse(started) : NaN;
  return { nodeId: String(row.node_id ?? ''), status: String(row.status ?? ''), ...(row.input_json !== undefined ? { input: row.input_json } : {}), ...(row.output_json !== undefined ? { output: row.output_json } : {}), ...(Number.isFinite(duration) ? { durationMs: duration } : {}), ...(str(row.ledger_action_id) ? { actionId: String(row.ledger_action_id) } : {}), ...(str(row.ledger_receipt_id) ? { receiptId: String(row.ledger_receipt_id) } : {}), ...(str(row.error_summary) ? { error: String(row.error_summary) } : {}) };
}
export interface FlowsApiClientOptions { baseUrl: string; token?: string | (() => string | Promise<string>); fetch?: Fetch }
export class FlowsApiClient {
  private readonly baseUrl: string;
  private readonly token?: FlowsApiClientOptions['token'];
  private readonly fetcher: Fetch;
  constructor(options: FlowsApiClientOptions | string, token?: string, fetcher?: Fetch) {
    const config = typeof options === 'string' ? { baseUrl: options, token, fetch: fetcher } : options;
    const base = safeBase(config.baseUrl);
    if (!base) throw new Error('Invalid API base URL');
    this.baseUrl = appendPath(base, ''); this.token = config.token; this.fetcher = config.fetch ?? globalThis.fetch;
  }
  private async request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const headers = new Headers({ Accept: 'application/json' });
    const token = typeof this.token === 'function' ? await this.token() : this.token;
    if (token) headers.set('Authorization', `Bearer ${token}`);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await this.fetcher(`${this.baseUrl}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text(); let result: unknown;
    try { result = text ? JSON.parse(text) : null; } catch { result = { error: text || response.statusText }; }
    if (!response.ok) {
      if (response.status === 409 && object(result) && result.code === 'REPLAY_NON_IDEMPOTENT_REFUSED') throw new ReplayConflictError(Array.isArray(result.blockedNodes) ? result.blockedNodes.filter((x): x is string => typeof x === 'string') : [], result);
      throw new FlowsApiError(object(result) ? String(result.message ?? result.error ?? result.code ?? response.statusText) : response.statusText, response.status, result);
    }
    return result as T;
  }
  listFlows() { return this.request<{ flows: ApiRecord[] }>('/v1/flows'); }
  getFlow(slug: string) { return this.request<ApiRecord>(`/v1/flows/${safeSegment(slug, 'slug')}`); }
  createFlow(flow: Pick<StudioFlow, 'slug' | 'title' | 'description'>) { return this.request<ApiRecord>('/v1/flows', 'POST', flow); }
  createVersion(slug: string, definition: StudioFlow) { return this.request<{ id: string }>(`/v1/flows/${safeSegment(slug, 'slug')}/versions`, 'POST', { definition }); }
  publishFlow(slug: string, versionId?: string) { return this.request<ApiRecord>(`/v1/flows/${safeSegment(slug, 'slug')}/publish`, 'POST', versionId ? { flow_version_id: versionId } : {}); }
  listRuns(filters: { flow?: string; status?: string } = {}) { const query = new URLSearchParams(); if (filters.flow) query.set('flow', filters.flow); if (filters.status) query.set('status', filters.status); return this.request<{ runs: ApiRecord[] }>(`/v1/runs${query.toString().length > 0 ? `?${query}` : ''}`); }
  getRun(id: string) { return this.request<ApiRecord>(`/v1/runs/${safeSegment(id, 'runId')}`); }
  getRunSteps(id: string) { return this.request<{ steps: ApiRecord[] }>(`/v1/runs/${safeSegment(id, 'runId')}/steps`); }
  replayRun(id: string, fromNodeId: string, overridePolicy = false) { safeSegment(fromNodeId, 'nodeId'); return this.request<ApiRecord>(`/v1/runs/${safeSegment(id, 'runId')}/replay`, 'POST', { fromNodeId, overridePolicy }); }
  listExtensions() { return this.request<{ extensions: ExtensionManifest[] }>('/v1/extensions'); }
  exportConfig() { return this.request<{ resources: { flows: StudioFlow[] } }>('/v1/config/export'); }
  planConfig(config: unknown) { return this.request<ApiRecord>('/v1/config/plan', 'POST', config); }
  applyConfig(config: unknown) { return this.request<ApiRecord>('/v1/config/apply', 'POST', config); }
  simulateFlow(slug: string, options: Record<string, unknown> = {}) { return this.request<DryRunSimulationResult>(`/v1/flows/${safeSegment(slug, 'slug')}/simulate`, 'POST', options); }
}
export function createApiDataSource(client: FlowsApiClient): StudioDataSource {
  // The API exposes only published definitions on export, so keep saved drafts in this session.
  const drafts = new Map<string, StudioFlow>();
  let simulationSequence = 0;
  const simulations = new Map<string, StudioRun>();
  return {
    async listFlowSummaries() { return (await client.listFlows()).flows.map(row => ({ slug: String(row.slug ?? ''), title: String(row.title ?? ''), ...(str(row.description) ? { description: String(row.description) } : {}), status: String(row.status ?? 'draft') })); },
    async listFlows() { const { resources } = await client.exportConfig(); const items = new Map(resources.flows.map(f => [f.slug, f])); drafts.forEach((v, k) => items.set(k, v)); return [...items.values()]; },
    async getFlow(slug) { const draft = drafts.get(slug); if (draft) return structuredClone(draft); const config = await client.exportConfig(); const flow = config.resources.flows.find(item => item.slug === slug); if (!flow) { await client.getFlow(slug); throw new Error('The API does not expose this draft definition'); } return flow; },
    async saveDraft(flow) { const list = await client.listFlows(); if (!list.flows.some(item => item.slug === flow.slug)) await client.createFlow({ slug: flow.slug, title: flow.title, ...(flow.description ? { description: flow.description } : {}) }); await client.createVersion(flow.slug, flow); drafts.set(flow.slug, structuredClone(flow)); return structuredClone(flow); },
    async publishFlow(slug) { await client.publishFlow(slug); drafts.delete(slug); },
    async listRuns(filters = {}) { const live = (await client.listRuns(filters)).runs.map(apiRun); const local = [...simulations.values()].filter(item => (!filters.flow || item.flowSlug === filters.flow) && (!filters.status || item.status === filters.status)); return [...local.reverse(), ...live]; },
    async getRun(id) { const local = simulations.get(id); if (local) return structuredClone(local); const run = apiRun(await client.getRun(id)); if (!run.flowSlug) run.flowSlug = (await client.listRuns()).runs.map(apiRun).find(item => item.id === run.id)?.flowSlug ?? ''; return run; },
    async getRunSteps(id) { const local = simulations.get(id); return local ? structuredClone(local.steps ?? []) : (await client.getRunSteps(id)).steps.map(apiStep); },
    async replayRun(id, fromNodeId, overridePolicy) { return client.replayRun(id, fromNodeId, overridePolicy); },
    async simulateFlow(slug) { const result = await client.simulateFlow(slug); const run: StudioRun = { id: `simulation-${++simulationSequence}`, flowSlug: slug, status: result.finalStatus, dryRun: true, steps: result.steps.map(s => ({ nodeId: s.nodeId, type: s.type, status: s.status, output: s.output, error: s.error })), ...(result.error ? { errorSummary: result.error } : {}) }; simulations.set(run.id, run); return structuredClone(run); },
    async listExtensions() { return (await client.listExtensions()).extensions; },
  };
}
