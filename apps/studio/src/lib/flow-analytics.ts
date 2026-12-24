import type {
  FlowAnalyticsDailyPoint,
  FlowAnalyticsResponse,
  NodeAnalyticsSummary,
  TriggerAnomalyReport,
} from '@archwayai/flows-config';

export const NUMBERS_STORAGE_KEY = 'archway-flows.studio.numbers';
export const NUMBERS_UNAVAILABLE_MESSAGE = 'Numbers are not available right now';
export const MIN_FINISHED_FOR_PERCENT = 20;
export const SPARKLINE_HEIGHT = 56;
export const SPARKLINE_WIDTH = 300;

export type NumbersState =
  | { readonly status: 'off' }
  | { readonly status: 'loading' }
  | { readonly status: 'unavailable' }
  | { readonly status: 'ready'; readonly analytics: FlowAnalyticsResponse };

export type MetricTone = 'muted' | 'danger' | 'warning';

export interface MetricPart {
  readonly text: string;
  readonly tone: MetricTone;
}

export interface StepMetrics {
  readonly placement: 'line' | 'after-word';
  readonly parts: readonly MetricPart[];
}

export type MetricStepShape = 'start' | 'check' | 'wait' | 'approval' | 'message' | 'action' | 'end';

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

type StorageSource = StorageLike | null | undefined | (() => StorageLike | null | undefined);

function resolveStorage(source: StorageSource): StorageLike | null | undefined {
  return typeof source === 'function' ? source() : source;
}

export function browserStorage(): StorageLike | null {
  return window.localStorage;
}

export function readNumbersPreference(source: StorageSource): boolean {
  try {
    return resolveStorage(source)?.getItem(NUMBERS_STORAGE_KEY) === 'on';
  } catch {
    return false;
  }
}

export function writeNumbersPreference(source: StorageSource, on: boolean): void {
  try {
    resolveStorage(source)?.setItem(NUMBERS_STORAGE_KEY, on ? 'on' : 'off');
  } catch {
    return;
  }
}

export function formatCount(value: number): string {
  return Math.max(0, Math.round(value)).toLocaleString('en-US');
}

const WAIT_TYPES: ReadonlySet<string> = new Set(['wait', 'hold_until']);
const RULE_TYPES: ReadonlySet<string> = new Set([
  'dedupe',
  'limit',
  'sort',
  'split_out',
  'aggregate',
  'compare_datasets',
]);

const EMPTY_SUMMARY = (nodeId: string): NodeAnalyticsSummary => ({
  nodeId,
  waiting: 0,
  succeeded: 0,
  failed: 0,
  skipped: 0,
  avgDurationMs: 0,
  p95DurationMs: 0,
});

export function findNodeSummary(analytics: FlowAnalyticsResponse, nodeId: string): NodeAnalyticsSummary {
  return analytics.nodes.find(node => node.nodeId === nodeId) ?? EMPTY_SUMMARY(nodeId);
}

export function buildStepMetrics(input: {
  readonly shape: MetricStepShape;
  readonly nodeType: string;
  readonly nodeId: string;
  readonly analytics: FlowAnalyticsResponse;
}): StepMetrics | null {
  const { shape, nodeType, analytics } = input;
  const summary = findNodeSummary(analytics, input.nodeId);
  const muted = (text: string): MetricPart => ({ text, tone: 'muted' });
  if (shape === 'start') {
    return {
      placement: 'line',
      parts: [muted(analytics.totalRuns === 0 ? 'No runs yet' : `${formatCount(analytics.totalRuns)} started`)],
    };
  }
  if (shape === 'check') {
    return { placement: 'line', parts: [muted(`${formatCount(summary.succeeded + summary.failed)} checked`)] };
  }
  if (shape === 'approval') {
    return {
      placement: 'line',
      parts: [
        { text: `${formatCount(summary.waiting)} waiting`, tone: 'warning' },
        muted(`${formatCount(summary.succeeded)} done`),
      ],
    };
  }
  if (shape === 'end') {
    const exited = nodeType === 'stop_and_error' ? summary.failed : summary.succeeded;
    return { placement: 'after-word', parts: [muted(formatCount(exited))] };
  }
  if (shape === 'wait' && WAIT_TYPES.has(nodeType)) {
    return {
      placement: 'line',
      parts: [{ text: `${formatCount(summary.waiting)} waiting`, tone: 'muted' }],
    };
  }
  if (shape === 'wait' || RULE_TYPES.has(nodeType)) {
    return { placement: 'line', parts: [muted(`${formatCount(summary.succeeded)} done`)] };
  }
  const parts: MetricPart[] = [muted(`${formatCount(summary.succeeded)} done`)];
  if (summary.failed > 0) parts.push({ text: `${formatCount(summary.failed)} failed`, tone: 'danger' });
  return { placement: 'line', parts };
}

export function metricsText(metrics: StepMetrics): string {
  return metrics.parts.map(part => part.text).join(' · ');
}

export function endWordWithCount(word: string, metrics: StepMetrics | null): string {
  return metrics ? `${word} ${metricsText(metrics)}` : word;
}

export function metricsHeading(windowDays: number): string {
  return `Last ${windowDays} ${windowDays === 1 ? 'day' : 'days'}`;
}

export function failurePercent(summary: Pick<NodeAnalyticsSummary, 'succeeded' | 'failed'>): number | null {
  const finished = summary.succeeded + summary.failed;
  if (finished < MIN_FINISHED_FOR_PERCENT) return null;
  return Number(((summary.failed / finished) * 100).toFixed(1));
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(1))} s`;
  if (ms < 3_600_000) return `${Number((ms / 60_000).toFixed(1))} min`;
  return `${Number((ms / 3_600_000).toFixed(1))} h`;
}

export interface PanelMetricRow {
  readonly label: string;
  readonly value: string;
}

export function buildPanelMetrics(summary: NodeAnalyticsSummary): readonly PanelMetricRow[] {
  const percent = failurePercent(summary);
  return [
    { label: 'Waiting', value: formatCount(summary.waiting) },
    { label: 'Done', value: formatCount(summary.succeeded) },
    {
      label: 'Failed',
      value: percent === null ? formatCount(summary.failed) : `${formatCount(summary.failed)} (${percent}%)`,
    },
    { label: 'Skipped', value: formatCount(summary.skipped) },
    { label: 'Average time', value: formatDuration(summary.avgDurationMs) },
    { label: '95 of 100 finish within', value: formatDuration(summary.p95DurationMs) },
  ];
}

export function isDropAnomaly(anomaly: TriggerAnomalyReport | undefined): anomaly is TriggerAnomalyReport {
  return Boolean(anomaly) && anomaly!.detected === true && anomaly!.dropPercent > 0;
}

export function anomalyColor(anomaly: Pick<TriggerAnomalyReport, 'severity'>): string {
  return anomaly.severity === 'critical' ? 'var(--ds-danger)' : 'var(--ds-warning)';
}

export function usualLabel(baselineDailyAvg: number): string {
  return `Usual: ${Math.round(baselineDailyAvg)} a day`;
}

export interface SparklineGeometry {
  readonly path: string;
  readonly points: readonly { readonly x: number; readonly y: number }[];
  readonly baselineY: number;
}

export function buildSparkline(
  series: readonly FlowAnalyticsDailyPoint[],
  baselineDailyAvg: number,
  width = SPARKLINE_WIDTH,
  height = SPARKLINE_HEIGHT,
): SparklineGeometry {
  const pad = 3;
  const peak = Math.max(1, baselineDailyAvg, ...series.map(point => point.runs));
  const yFor = (value: number) => Number((height - pad - (value / peak) * (height - pad * 2)).toFixed(2));
  const step = series.length > 1 ? (width - pad * 2) / (series.length - 1) : 0;
  const points = series.map((point, index) => ({
    x: Number((series.length > 1 ? pad + step * index : width / 2).toFixed(2)),
    y: yFor(point.runs),
  }));
  const path = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x} ${point.y}`).join(' ');
  return { path, points, baselineY: yFor(baselineDailyAvg) };
}

export function nextScrubIndex(current: number, key: string, length: number): number | null {
  if (length <= 0) return null;
  const last = length - 1;
  if (key === 'ArrowLeft') return Math.max(0, current - 1);
  if (key === 'ArrowRight') return Math.min(last, current < 0 ? 0 : current + 1);
  if (key === 'Home') return 0;
  if (key === 'End') return last;
  return null;
}

export function indexFromPointer(offsetX: number, width: number, length: number): number {
  if (length <= 0 || width <= 0) return 0;
  const ratio = Math.min(1, Math.max(0, offsetX / width));
  return Math.round(ratio * (length - 1));
}

export function describeDay(point: FlowAnalyticsDailyPoint): string {
  const parsed = new Date(`${point.date}T00:00:00Z`);
  const label = Number.isNaN(parsed.getTime())
    ? point.date
    : parsed.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${label}: ${formatCount(point.runs)} ${point.runs === 1 ? 'start' : 'starts'}`;
}
