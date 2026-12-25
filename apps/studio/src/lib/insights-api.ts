import type {
  FlowAnalyticsResponse,
  FlowAuditFinding,
  FlowOverlapFinding,
} from '@archwayai/flows-config';
import { FlowsApiClient, FlowsApiError } from './api-client';
import type { StudioFlow } from './types';

export type AnalyticsResult =
  | { readonly status: 'ok'; readonly data: FlowAnalyticsResponse }
  | { readonly status: 'not_found' }
  | { readonly status: 'unavailable' };

export interface ServerAuditResult {
  readonly findings: readonly FlowAuditFinding[];
  readonly overlaps: readonly FlowOverlapFinding[];
  readonly checkedAt: string;
  readonly truncated: boolean;
}

export type AuditResult =
  | { readonly status: 'ok'; readonly data: ServerAuditResult }
  | { readonly status: 'unavailable' };

export interface OverlapsResult {
  readonly overlaps: readonly FlowOverlapFinding[];
  readonly truncated: boolean;
  readonly checkedAt: string;
}

export type OverlapsOutcome =
  | { readonly status: 'ok'; readonly data: OverlapsResult }
  | { readonly status: 'unavailable' };

export const ANALYTICS_TIMEOUT_MS = 10_000;

export interface Wave5aApiOptions {
  readonly client?: FlowsApiClient;
  readonly timeoutMs?: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

let defaultClient: FlowsApiClient | undefined;
function resolveClient(options?: Wave5aApiOptions): FlowsApiClient {
  if (options?.client) return options.client;
  defaultClient ??= new FlowsApiClient({ baseUrl: '/api/flows' });
  return defaultClient;
}

export function parseAnalytics(value: unknown): FlowAnalyticsResponse | null {
  if (!isObject(value) || typeof value.flowSlug !== 'string') return null;
  const anomaly = value.anomaly;
  if (!isCount(value.windowDays) || !isCount(value.totalRuns)) return null;
  if (!Array.isArray(value.nodes) || !Array.isArray(value.dailySeries) || !isObject(anomaly)) return null;
  const nodesValid = value.nodes.every(
    node =>
      isObject(node) &&
      typeof node.nodeId === 'string' &&
      [node.waiting, node.succeeded, node.failed, node.skipped, node.avgDurationMs, node.p95DurationMs].every(isCount),
  );
  const seriesValid = value.dailySeries.every(
    point => isObject(point) && typeof point.date === 'string' && isCount(point.runs),
  );
  const anomalyValid =
    typeof anomaly.detected === 'boolean' &&
    (anomaly.severity === 'none' || anomaly.severity === 'warning' || anomaly.severity === 'critical') &&
    isCount(anomaly.baselineDailyAvg) &&
    isCount(anomaly.dropPercent) &&
    typeof anomaly.message === 'string';
  if (!nodesValid || !seriesValid || !anomalyValid) return null;
  return value as unknown as FlowAnalyticsResponse;
}

export async function fetchFlowAnalytics(
  slug: string,
  windowDays?: number,
  options?: Wave5aApiOptions,
): Promise<AnalyticsResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<AnalyticsResult>(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ status: 'unavailable' });
    }, options?.timeoutMs ?? ANALYTICS_TIMEOUT_MS);
  });
  const answer = (async (): Promise<AnalyticsResult> => {
    try {
      const body = await resolveClient(options).getFlowAnalytics(slug, windowDays, controller.signal);
      const parsed = parseAnalytics(body);
      return parsed ? { status: 'ok', data: parsed } : { status: 'unavailable' };
    } catch (error) {
      if (error instanceof FlowsApiError && error.status === 404) return { status: 'not_found' };
      return { status: 'unavailable' };
    }
  })();
  try {
    return await Promise.race([answer, stalled]);
  } finally {
    clearTimeout(timer);
  }
}

const SEVERITIES: ReadonlySet<unknown> = new Set(['info', 'warning', 'error']);

function parseFindings(value: unknown): FlowAuditFinding[] | null {
  if (!Array.isArray(value)) return null;
  const findings: FlowAuditFinding[] = [];
  for (const item of value) {
    if (!isObject(item) || typeof item.id !== 'string' || typeof item.code !== 'string') return null;
    if (!SEVERITIES.has(item.severity) || typeof item.message !== 'string') return null;
    findings.push({
      id: item.id,
      severity: item.severity as FlowAuditFinding['severity'],
      code: item.code,
      ...(typeof item.nodeId === 'string' ? { nodeId: item.nodeId } : {}),
      message: item.message,
      suggestion: typeof item.suggestion === 'string' ? item.suggestion : '',
    });
  }
  return findings;
}

function parseOverlaps(value: unknown): FlowOverlapFinding[] | null {
  if (!Array.isArray(value)) return null;
  const overlaps: FlowOverlapFinding[] = [];
  for (const item of value) {
    if (!isObject(item) || typeof item.triggerKind !== 'string' || typeof item.eventName !== 'string') return null;
    if (!Array.isArray(item.flows) || !item.flows.every(slug => typeof slug === 'string')) return null;
    if (item.severity !== 'info' && item.severity !== 'warning') return null;
    overlaps.push({
      triggerKind: item.triggerKind,
      eventName: item.eventName,
      flows: item.flows as string[],
      severity: item.severity,
      reason: typeof item.reason === 'string' ? item.reason : '',
    });
  }
  return overlaps;
}

export async function runFlowServerAudit(
  slug: string,
  definition?: StudioFlow,
  options?: Wave5aApiOptions,
): Promise<AuditResult> {
  try {
    const body = await resolveClient(options).auditFlow(slug, definition);
    if (!isObject(body)) return { status: 'unavailable' };
    const findings = parseFindings(body.findings);
    const overlaps = parseOverlaps(body.overlaps ?? []);
    if (!findings || !overlaps || typeof body.checkedAt !== 'string') return { status: 'unavailable' };
    return {
      status: 'ok',
      data: { findings, overlaps, checkedAt: body.checkedAt, truncated: body.truncated === true },
    };
  } catch {
    return { status: 'unavailable' };
  }
}

export async function fetchFlowOverlaps(options?: Wave5aApiOptions): Promise<OverlapsOutcome> {
  try {
    const body = await resolveClient(options).getFlowOverlaps();
    if (!isObject(body)) return { status: 'unavailable' };
    const overlaps = parseOverlaps(body.overlaps);
    if (!overlaps || typeof body.checkedAt !== 'string') return { status: 'unavailable' };
    return { status: 'ok', data: { overlaps, truncated: body.truncated === true, checkedAt: body.checkedAt } };
  } catch {
    return { status: 'unavailable' };
  }
}
