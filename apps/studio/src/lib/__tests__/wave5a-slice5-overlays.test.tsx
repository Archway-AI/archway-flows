import { EditorSelect } from '../../components/EditorSelect';
import type {
  FlowAnalyticsResponse,
  FlowAuditFinding,
  FlowOverlapFinding,
  NodeAnalyticsSummary,
  TriggerAnomalyReport,
} from '@archwayai/flows-config';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node, NodeProps } from '@xyflow/react';
import { ReactFlowProvider } from '@xyflow/react';
import { CheckPanel } from '../../components/CheckPanel';
import { FlowNodeCard } from '../../components/FlowNodeCard';
import { resolveStepState } from '../../components/FlowNodeCard';
import { EndCount, StepWordLines } from '../../components/StepWords';
import { ReentryPolicyField } from '../../components/ReentryPolicyField';
import { RunModeField } from '../../components/RunModeField';
import { StepMetricsPanel } from '../../components/StepMetricsPanel';
import { DailyTable, TriggerAnomalyChart } from '../../components/TriggerAnomalyChart';
import { FlowsApiClient } from '../api-client';
import {
  buildCheckReport,
  checkButtonView,
  findDirectMessageSteps,
  publishBlocked,
  sameStartText,
  type CheckInput,
  type ServerCheckState,
} from '../check-findings';
import { prepareAuditDraft } from '../audit-draft';
import { computeElapsedLabels, computeElapsedSpans, formatElapsedSpan } from '../elapsed-time';
import {
  anomalyColor,
  browserStorage,
  buildPanelMetrics,
  buildSparkline,
  buildStepMetrics,
  describeDay,
  endWordWithCount,
  failurePercent,
  indexFromPointer,
  isDropAnomaly,
  metricsHeading,
  metricsText,
  nextScrubIndex,
  NUMBERS_STORAGE_KEY,
  NUMBERS_UNAVAILABLE_MESSAGE,
  readNumbersPreference,
  SPARKLINE_HEIGHT,
  usualLabel,
  writeNumbersPreference,
  type NumbersState,
} from '../flow-analytics';
import { applyReentryPolicy, cooldownSeconds, readReentryPolicy, restoreCooldownInput, splitCooldown } from '../reentry-policy';
import {
  applyRunMode,
  isDirectMessageTool,
  findSkippedStepReferences,
  readRunMode,
  RUN_MODE_LABELS,
  shouldShowRunMode,
} from '../run-mode';
import type { StudioFlow, StudioNode, ValidationSummary } from '../types';
import { fetchFlowAnalytics, fetchFlowOverlaps, parseAnalytics, runFlowServerAudit } from '../insights-api';

const DAY = 86400;

function flowOf(nodes: StudioNode[], edges: [string, string, string?][]): StudioFlow {
  return {
    schema: 'archway.flow/v1',
    slug: 'welcome',
    title: 'Welcome',
    trigger: { id: 'start', type: 'manual' },
    nodes,
    edges: edges.map(([from, to, port]) => ({ from, to, port: port ?? 'out' })),
  };
}

const wait = (id: string, durationSec: number): StudioNode => ({ id, type: 'wait', durationSec });
const hold = (id: string, timeoutSec: number): StudioNode => ({ id, type: 'hold_until', timeoutSec });
const noop = (id: string): StudioNode => ({ id, type: 'noop' });

function summary(nodeId: string, more: Partial<NodeAnalyticsSummary> = {}): NodeAnalyticsSummary {
  return { nodeId, waiting: 0, succeeded: 0, failed: 0, skipped: 0, avgDurationMs: 0, p95DurationMs: 0, ...more };
}

function anomalyOf(more: Partial<TriggerAnomalyReport> = {}): TriggerAnomalyReport {
  return {
    detected: true,
    severity: 'warning',
    baselineDailyAvg: 44.4,
    recentDailyAvg: 20,
    dropPercent: 54.9,
    message: 'Starts fell 55% below the usual pace.',
    windowDays: 30,
    ...more,
  };
}

function analyticsOf(more: Partial<FlowAnalyticsResponse> = {}): FlowAnalyticsResponse {
  return {
    flowSlug: 'welcome',
    windowDays: 30,
    totalRuns: 1310,
    nodes: [],
    dailySeries: [
      { date: '2026-12-20', runs: 40, succeeded: 38, failed: 2 },
      { date: '2026-12-21', runs: 44, succeeded: 44, failed: 0 },
      { date: '2026-12-22', runs: 1, succeeded: 1, failed: 0 },
    ],
    anomaly: anomalyOf(),
    ...more,
  };
}

const ready = (analytics: FlowAnalyticsResponse): NumbersState => ({ status: 'ready', analytics });

describe('elapsed time on waits', () => {
  it('adds fixed waits down a line and names the day from the start', () => {
    const flow = flowOf([wait('w1', 4 * 3600), wait('w2', 2 * DAY), noop('done')], [['start', 'w1'], ['w1', 'w2'], ['w2', 'done']]);
    const labels = computeElapsedLabels(flow);
    expect(labels.get('w1')).toBe('4 hours from the start');
    expect(labels.get('w2')).toBe('Day 2 from the start');
    expect(labels.has('done')).toBe(false);
  });

  it('says 1 hour in the singular and Day 0 never appears', () => {
    const flow = flowOf([wait('w1', 3600)], [['start', 'w1']]);
    expect(computeElapsedLabels(flow).get('w1')).toBe('1 hour from the start');
    expect(formatElapsedSpan([0, 0])).not.toContain('Day 0');
    expect(formatElapsedSpan([23 * 3600, 23 * 3600])).toBe('23 hours from the start');
    expect(formatElapsedSpan([DAY, DAY])).toBe('Day 1 from the start');
  });

  it('shows a range for hold_until, from 0 up to its time limit', () => {
    const flow = flowOf([wait('w1', 2 * DAY), hold('h1', 3 * DAY)], [['start', 'w1'], ['w1', 'h1']]);
    const labels = computeElapsedLabels(flow);
    expect(labels.get('w1')).toBe('Day 2 from the start');
    expect(labels.get('h1')).toBe('Day 2 to 5 from the start');
  });

  it('shows hours to hours, and hours to a day when the range straddles 24 hours', () => {
    expect(formatElapsedSpan([4 * 3600, 12 * 3600])).toBe('4 to 12 hours from the start');
    expect(formatElapsedSpan([4 * 3600, 2 * DAY])).toBe('4 hours to Day 2 from the start');
    expect(formatElapsedSpan([DAY, 2 * DAY + 5])).toBe('Day 1 to 2 from the start');
  });

  it('shows the range between different paths', () => {
    const flow = flowOf(
      [{ id: 'check', type: 'branch' }, wait('short', 4 * 3600), wait('long', 3 * DAY), wait('after', 3600)],
      [['start', 'check'], ['check', 'short', 'true'], ['check', 'long', 'false'], ['short', 'after'], ['long', 'after']],
    );
    const labels = computeElapsedLabels(flow);
    expect(labels.get('short')).toBe('4 hours from the start');
    expect(labels.get('long')).toBe('Day 3 from the start');
    expect(labels.get('after')).toBe('5 hours to Day 3 from the start');
  });

  it('shows nothing after an approval or a wait until a date', () => {
    const flow = flowOf(
      [wait('w1', 2 * 3600), { id: 'ok', type: 'approval' }, wait('after_ok', 3600), { id: 'date', type: 'wait', until: '2027-01-01T00:00:00Z' }, wait('after_date', 3600)],
      [['start', 'w1'], ['w1', 'ok'], ['ok', 'after_ok'], ['w1', 'date'], ['date', 'after_date']],
    );
    const labels = computeElapsedLabels(flow);
    expect(labels.get('w1')).toBe('2 hours from the start');
    expect(labels.has('after_ok')).toBe(false);
    expect(labels.has('date')).toBe(false);
    expect(labels.has('after_date')).toBe(false);
  });

  it('shows nothing when one path into a step is unknown', () => {
    const flow = flowOf(
      [wait('w1', 2 * 3600), { id: 'ok', type: 'approval' }, hold('join', 3600)],
      [['start', 'w1'], ['start', 'ok'], ['w1', 'join'], ['ok', 'join']],
    );
    expect(computeElapsedLabels(flow).has('join')).toBe(false);
  });

  it('shows nothing when no fixed wait lasts an hour', () => {
    const flow = flowOf([wait('w1', 59 * 60), hold('h1', 7200)], [['start', 'w1'], ['w1', 'h1']]);
    expect(computeElapsedLabels(flow).size).toBe(0);
    const withHour = flowOf([wait('w1', 3600), hold('h1', 7200)], [['start', 'w1'], ['w1', 'h1']]);
    expect(computeElapsedLabels(withHour).size).toBe(2);
  });

  it('says under 1 hour for a step that goes on sooner than an hour', () => {
    const flow = flowOf([wait('quick', 600), wait('slow', 3600)], [['start', 'quick'], ['quick', 'slow']]);
    expect(computeElapsedLabels(flow).get('quick')).toBe('Under 1 hour from the start');
  });

  it('ends on a loop instead of running forever', () => {
    const flow = flowOf(
      [wait('w1', 3600), { id: 'again', type: 'branch' }, wait('w2', 3600)],
      [['start', 'w1'], ['w1', 'again'], ['again', 'w2', 'true'], ['w2', 'w1']],
    );
    const spans = computeElapsedSpans(flow);
    expect(spans.get('w1')).toEqual([3600, 3600]);
    expect(spans.get('w2')).toEqual([7200, 7200]);
    expect(computeElapsedLabels(flow).get('w2')).toBe('2 hours from the start');
  });

  it('ignores steps that no line reaches and edges to missing steps', () => {
    const flow = flowOf([wait('w1', 3600), wait('lost', 7200)], [['start', 'w1'], ['w1', 'ghost']]);
    const labels = computeElapsedLabels(flow);
    expect(labels.get('w1')).toBe('1 hour from the start');
    expect(labels.has('lost')).toBe(false);
  });
});

describe('Numbers on the steps', () => {
  const analytics = analyticsOf({
    nodes: [
      summary('check', { succeeded: 1000, failed: 310 }),
      summary('pause', { waiting: 12 }),
      summary('rule', { succeeded: 1298, failed: 4 }),
      summary('send', { succeeded: 1204, failed: 8 }),
      summary('clean', { succeeded: 1204 }),
      summary('ok', { waiting: 3, succeeded: 41 }),
      summary('end', { succeeded: 35 }),
    ],
  });
  const line = (shape: Parameters<typeof buildStepMetrics>[0]['shape'], nodeId: string, nodeType: string) =>
    buildStepMetrics({ shape, nodeType, nodeId, analytics });

  it('writes the last line for every shape', () => {
    expect(metricsText(line('start', 'start', 'manual')!)).toBe('1,310 started');
    expect(metricsText(line('check', 'check', 'branch')!)).toBe('1,310 checked');
    expect(metricsText(line('check', 'check', 'switch')!)).toBe('1,310 checked');
    expect(metricsText(line('wait', 'pause', 'wait')!)).toBe('12 waiting');
    expect(metricsText(line('wait', 'pause', 'hold_until')!)).toBe('12 waiting');
    expect(metricsText(line('wait', 'rule', 'dedupe')!)).toBe('1,298 done');
    expect(metricsText(line('action', 'rule', 'transform')!)).toBe('1,298 done, 4 failed');
    expect(metricsText(line('message', 'send', 'connect_tool')!)).toBe('1,204 done, 8 failed');
    expect(metricsText(line('action', 'clean', 'http_request')!)).toBe('1,204 done');
    expect(metricsText(line('approval', 'ok', 'approval')!)).toBe('3 waiting, 41 done');
  });

  it('puts the end count after its word', () => {
    const metrics = line('end', 'end', 'noop')!;
    expect(metrics.placement).toBe('after-word');
    expect(endWordWithCount('Done', metrics)).toBe('Done 35');
    expect(endWordWithCount('Done', null)).toBe('Done');
  });

  it('never shows more than two numbers on a line', () => {
    for (const [shape, nodeId, type] of [
      ['start', 'start', 'manual'],
      ['check', 'check', 'branch'],
      ['wait', 'pause', 'wait'],
      ['message', 'send', 'connect_tool'],
      ['approval', 'ok', 'approval'],
      ['end', 'end', 'noop'],
    ] as const) {
      expect(line(shape, nodeId, type)!.parts.length).toBeLessThanOrEqual(2);
    }
  });

  it('colors failed and waiting-for-a-person and leaves the rest quiet', () => {
    expect(line('message', 'send', 'connect_tool')!.parts.map(part => part.tone)).toEqual(['muted', 'danger']);
    expect(line('approval', 'ok', 'approval')!.parts.map(part => part.tone)).toEqual(['warning', 'muted']);
    expect(line('check', 'check', 'branch')!.parts.map(part => part.tone)).toEqual(['muted']);
  });

  it('names the period on the start when nothing started and shows no zeros on other steps', () => {
    const empty = analyticsOf({ totalRuns: 0, nodes: [] });
    expect(metricsText(buildStepMetrics({ shape: 'start', nodeType: 'manual', nodeId: 'start', analytics: empty })!)).toBe('No runs in the last 30 days');
    expect(buildStepMetrics({ shape: 'action', nodeType: 'http_request', nodeId: 'x', analytics: empty })).toBeNull();
  });

  it('draws the lines in the step words with colors by tone', () => {
    const html = renderToStaticMarkup(
      <StepWordLines shape="message" nodeType="connect_tool" nodeId="send" numbers={ready(analytics)} />,
    );
    expect(html).toContain('1,204 done');
    expect(html).toContain('8 failed');
    expect(html).toContain('<span class="studio-step-metric is-danger">8 failed</span>');
    expect(html).not.toContain('studio-step-metrics-skeleton');
  });

  it('draws a skeleton of the same place while loading, and no zeros', () => {
    const html = renderToStaticMarkup(
      <StepWordLines shape="message" nodeType="connect_tool" nodeId="send" numbers={{ status: 'loading' }} />,
    );
    expect(html).toContain('studio-step-metrics-skeleton');
    expect(html).not.toMatch(/\d/);
  });

  it('draws nothing on a step when numbers are off or not available', () => {
    for (const numbers of [{ status: 'off' }, { status: 'unavailable' }] as const) {
      const html = renderToStaticMarkup(
        <StepWordLines shape="action" nodeType="http_request" nodeId="send" numbers={numbers} />,
      );
      expect(html).toBe('');
    }
    expect(NUMBERS_UNAVAILABLE_MESSAGE).toBe('Numbers are not available right now');
  });

  it('puts the elapsed time on the wait as its own line above the numbers', () => {
    const html = renderToStaticMarkup(
      <StepWordLines shape="wait" nodeType="wait" nodeId="pause" numbers={ready(analytics)} elapsedLabel="Day 2 from the start" />,
    );
    expect(html.indexOf('Day 2 from the start')).toBeGreaterThan(-1);
    expect(html.indexOf('Day 2 from the start')).toBeLessThan(html.indexOf('12 waiting'));
  });

  it('remembers the choice per person in the browser and starts off', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) };
    expect(readNumbersPreference(storage)).toBe(false);
    writeNumbersPreference(storage, true);
    expect(store.get(NUMBERS_STORAGE_KEY)).toBe('on');
    expect(readNumbersPreference(storage)).toBe(true);
    writeNumbersPreference(storage, false);
    expect(readNumbersPreference(storage)).toBe(false);
    expect(readNumbersPreference(null)).toBe(false);
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    expect(readNumbersPreference(broken)).toBe(false);
    expect(() => writeNumbersPreference(broken, true)).not.toThrow();
  });
});

describe('Numbers in the step panel', () => {
  const analytics = analyticsOf({
    windowDays: 14,
    nodes: [
      summary('send', { waiting: 2, succeeded: 90, failed: 10, skipped: 7, avgDurationMs: 1500, p95DurationMs: 4200 }),
      summary('few', { succeeded: 12, failed: 6 }),
    ],
  });

  it('uses the window from the answer in the heading', () => {
    expect(metricsHeading(14)).toBe('Last 14 days');
    expect(metricsHeading(90)).toBe('Last 90 days');
    const html = renderToStaticMarkup(<StepMetricsPanel numbers={ready(analytics)} nodeId="send" isTrigger={false} />);
    expect(html).toContain('Last 14 days');
    expect(html).not.toContain('Last 30 days');
  });

  it('shows waiting, done, failed, skipped, average time and the 95 of 100 line', () => {
    const html = renderToStaticMarkup(<StepMetricsPanel numbers={ready(analytics)} nodeId="send" isTrigger={false} />);
    for (const label of ['Waiting now', 'Done', 'Failed', 'Skipped', 'Average time', '95 of 100 finish within']) {
      expect(html).toContain(`>${label}<`);
    }
    expect(html).toContain('1.5 s');
    expect(html).toContain('4.2 s');
  });

  it('adds the failure percent from 20 finished runs, and skipped runs do not count', () => {
    expect(failurePercent({ succeeded: 90, failed: 10 })).toBe(10);
    expect(failurePercent({ succeeded: 10, failed: 10 })).toBe(50);
    expect(failurePercent({ succeeded: 19, failed: 0 })).toBeNull();
    expect(failurePercent({ succeeded: 12, failed: 6 })).toBeNull();
    const rows = buildPanelMetrics(summary('send', { succeeded: 90, failed: 10, skipped: 500 }));
    expect(rows.find(row => row.label === 'Failed')!.value).toBe('10 (10%)');
    expect(rows.find(row => row.label === 'Skipped')!.value).toBe('500');
  });

  it('shows only counts under 20 finished runs', () => {
    const html = renderToStaticMarkup(<StepMetricsPanel numbers={ready(analytics)} nodeId="few" isTrigger={false} />);
    expect(html).toContain('>6<');
    expect(html).not.toContain('%');
  });

  it('shows no share for the Yes and No exits', () => {
    const html = renderToStaticMarkup(<StepMetricsPanel numbers={ready(analytics)} nodeId="send" isTrigger={false} />);
    expect(html).not.toMatch(/Yes|No\b/);
    expect(html.match(/%/g) ?? []).toHaveLength(1);
  });

  it('shows nothing in the step panel when numbers are not available, and says so in the editor bar', () => {
    expect(renderToStaticMarkup(<StepMetricsPanel numbers={{ status: 'unavailable' }} nodeId="send" isTrigger={false} />)).toBe('');
    expect(renderToStaticMarkup(<StepMetricsPanel numbers={{ status: 'off' }} nodeId="send" isTrigger={false} />)).toBe('');
    expect(renderToStaticMarkup(<StepMetricsPanel numbers={{ status: 'loading' }} nodeId="send" isTrigger={false} />)).toContain('aria-busy="true"');
    const workspace = readFileSync(new URL('../../components/FlowsStudioWorkspace.tsx', import.meta.url), 'utf8');
    expect(workspace).toContain("numbers.status === 'unavailable'");
    expect(workspace).toContain('NUMBERS_UNAVAILABLE_MESSAGE');
  });

  it('puts the start total in the Last days section and its chart with the main fields', () => {
    const html = renderToStaticMarkup(<StepMetricsPanel numbers={ready(analytics)} nodeId="start" isTrigger />);
    expect(html).toContain('>Started<');
    expect(html).toContain('1,310');
    expect(html).not.toContain('Starts fell');
    const none = renderToStaticMarkup(<StepMetricsPanel numbers={ready(analyticsOf({ totalRuns: 0, anomaly: anomalyOf({ detected: false }) }))} nodeId="start" isTrigger />);
    expect(none).toContain('No runs in the last 30 days');
    expect(none).not.toContain('No runs yet');
    const inspector = readFileSync(new URL('../../components/NodeInspector.tsx', import.meta.url), 'utf8');
    const chart = inspector.indexOf('<TriggerAnomalyChart');
    const reentry = inspector.indexOf('{isEvent && frequency}');
    expect(chart).toBeGreaterThan(-1);
    expect(reentry).toBeGreaterThan(chart);
    expect(reentry).toBeGreaterThan(inspector.indexOf('aria-label="Condition filter preview"'));
    expect(inspector.indexOf('{!defaultControlMode && runModeField}')).toBeGreaterThan(inspector.indexOf('aria-label="Condition filter preview"'));
    expect(inspector.indexOf('<StepMetricsPanel')).toBeGreaterThan(inspector.lastIndexOf('&& failureOptions}'));
    expect(inspector.indexOf('<StepMetricsPanel')).toBeLessThan(inspector.indexOf('studio-developer-details'));
  });

  it('writes durations a person can read', () => {
    const rows = buildPanelMetrics(summary('x', { succeeded: 30, avgDurationMs: 420, p95DurationMs: 125_000 }));
    expect(rows.find(row => row.label === 'Average time')!.value).toBe('420 ms');
    expect(rows.find(row => row.label === '95 of 100 finish within')!.value).toBe('2.1 min');
  });
});

describe('Fewer starts than usual', () => {
  it('shows only for a drop that was detected', () => {
    expect(isDropAnomaly(anomalyOf())).toBe(true);
    expect(isDropAnomaly(anomalyOf({ detected: false }))).toBe(false);
    expect(isDropAnomaly(anomalyOf({ dropPercent: 0 }))).toBe(false);
    expect(isDropAnomaly(anomalyOf({ dropPercent: -30 }))).toBe(false);
    expect(isDropAnomaly(undefined)).toBe(false);
  });

  it('puts the line on the start above its number and never for a rise', () => {
    const drop = renderToStaticMarkup(<StepWordLines shape="start" nodeType="manual" nodeId="start" numbers={ready(analyticsOf())} />);
    expect(drop).toContain('Fewer starts than usual');
    expect(drop.indexOf('Fewer starts than usual')).toBeLessThan(drop.indexOf('1,310 started'));
    const rise = renderToStaticMarkup(
      <StepWordLines shape="start" nodeType="manual" nodeId="start" numbers={ready(analyticsOf({ anomaly: anomalyOf({ detected: false, severity: 'none', dropPercent: 0 }) }))} />,
    );
    expect(rise).not.toContain('Fewer starts than usual');
    const other = renderToStaticMarkup(<StepWordLines shape="action" nodeType="http_request" nodeId="x" numbers={ready(analyticsOf())} />);
    expect(other).not.toContain('Fewer starts than usual');
  });

  it('follows the severity color', () => {
    expect(anomalyColor({ severity: 'warning' })).toBe('var(--ds-warning)');
    expect(anomalyColor({ severity: 'critical' })).toBe('var(--ds-danger)');
    const critical = renderToStaticMarkup(
      <StepWordLines shape="start" nodeType="manual" nodeId="start" numbers={ready(analyticsOf({ anomaly: anomalyOf({ severity: 'critical' }) }))} />,
    );
    expect(critical).toContain('color:var(--ds-danger)');
    expect(critical).toContain('data-severity="critical"');
    const warning = renderToStaticMarkup(<StepWordLines shape="start" nodeType="manual" nodeId="start" numbers={ready(analyticsOf())} />);
    expect(warning).toContain('color:var(--ds-warning)');
  });

  it('draws a 56 px line chart with a usual line and a plain label', () => {
    const html = renderToStaticMarkup(<TriggerAnomalyChart anomaly={anomalyOf()} series={analyticsOf().dailySeries} />);
    expect(html).toContain('Starts fell 55% below the usual pace.');
    expect(html).toContain('Usual: 44 a day');
    expect(html).toContain('height="56"');
    expect(html).toContain('viewBox="0 0 300 56"');
    expect(html).toContain('role="img"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('studio-anomaly-line');
    expect(html).toContain('studio-anomaly-baseline');
    expect(SPARKLINE_HEIGHT).toBe(56);
    expect(usualLabel(44.5)).toBe('Usual: 45 a day');
  });

  it('builds the line from the daily runs and puts the usual line at its height', () => {
    const geometry = buildSparkline(analyticsOf().dailySeries, 44.4);
    expect(geometry.points).toHaveLength(3);
    expect(geometry.path.startsWith('M')).toBe(true);
    expect(geometry.points[1]!.y).toBeLessThan(geometry.points[0]!.y);
    expect(geometry.points[2]!.y).toBeGreaterThan(geometry.points[0]!.y);
    expect(geometry.baselineY).toBeLessThanOrEqual(geometry.points[1]!.y);
    expect(geometry.baselineY).toBeLessThan(geometry.points[0]!.y);
    const lowBaseline = buildSparkline(analyticsOf().dailySeries, 20);
    expect(lowBaseline.baselineY).toBeGreaterThan(lowBaseline.points[1]!.y);
    expect(lowBaseline.baselineY).toBeLessThan(lowBaseline.points[2]!.y);
    for (const point of geometry.points) {
      expect(point.y).toBeGreaterThanOrEqual(0);
      expect(point.y).toBeLessThanOrEqual(SPARKLINE_HEIGHT);
    }
    expect(buildSparkline([], 0).path).toBe('');
    expect(buildSparkline([{ date: '2026-12-20', runs: 3, succeeded: 3, failed: 0 }], 3).points).toHaveLength(1);
  });

  it('moves between days with the arrow keys', () => {
    expect(nextScrubIndex(-1, 'ArrowRight', 7)).toBe(0);
    expect(nextScrubIndex(0, 'ArrowRight', 7)).toBe(1);
    expect(nextScrubIndex(6, 'ArrowRight', 7)).toBe(6);
    expect(nextScrubIndex(3, 'ArrowLeft', 7)).toBe(2);
    expect(nextScrubIndex(0, 'ArrowLeft', 7)).toBe(0);
    expect(nextScrubIndex(3, 'Home', 7)).toBe(0);
    expect(nextScrubIndex(3, 'End', 7)).toBe(6);
    expect(nextScrubIndex(3, 'a', 7)).toBeNull();
    expect(nextScrubIndex(0, 'ArrowRight', 0)).toBeNull();
  });

  it('finds the day under the pointer', () => {
    expect(indexFromPointer(0, 300, 7)).toBe(0);
    expect(indexFromPointer(300, 300, 7)).toBe(6);
    expect(indexFromPointer(150, 300, 7)).toBe(3);
    expect(indexFromPointer(-20, 300, 7)).toBe(0);
    expect(indexFromPointer(900, 300, 7)).toBe(6);
    expect(indexFromPointer(10, 0, 7)).toBe(0);
  });

  it('says the day and the count for the hover and the announcement', () => {
    expect(describeDay({ date: '2026-12-21', runs: 44, succeeded: 44, failed: 0 })).toBe('Mon, Dec 21: 44 starts');
    expect(describeDay({ date: '2026-12-22', runs: 1, succeeded: 1, failed: 0 })).toBe('Tue, Dec 22: 1 start');
    expect(describeDay({ date: 'unknown', runs: 2, succeeded: 2, failed: 0 })).toBe('unknown: 2 starts');
  });

  it('reads out the chosen day in a live region', () => {
    const html = renderToStaticMarkup(<TriggerAnomalyChart anomaly={anomalyOf()} series={analyticsOf().dailySeries} />);
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('left and right arrow keys');
  });

  it('offers Show as table with every daily count', () => {
    const html = renderToStaticMarkup(<TriggerAnomalyChart anomaly={anomalyOf()} series={analyticsOf().dailySeries} />);
    expect(html).toContain('Show as table');
    expect(html).toContain('aria-pressed="false"');
    expect(html).not.toContain('<table');
  });

  it('gives the table every day with its count', () => {
    const html = renderToStaticMarkup(<DailyTable series={analyticsOf().dailySeries} caption="Starts each day" />);
    expect(html).toContain('<caption>Starts each day</caption>');
    expect(html.match(/<tr>/g)).toHaveLength(4);
    expect(html).toContain('<th scope="row">2026-12-21</th><td>44</td>');
    expect(html).toContain('<th scope="row">2026-12-22</th><td>1</td>');
  });
});

describe('When this step runs', () => {
  it.each([['live', 'Runs by itself'], ['manual', 'Asks first'], ['draft', 'Skipped']] as const)(
    'shows the selected mode %s on the closed control', (runMode, label) => {
      const html = renderToStaticMarkup(<RunModeField node={{ id: 'send', type: 'connect_tool', runMode }}
        disabled={false} onChange={() => undefined} />);
      expect(html.match(/role="combobox".*?<\/button>/s)?.[0]).toContain('>' + label + '<');
    },
  );

  it('names the three modes in plain words and never says Draft', () => {
    expect(RUN_MODE_LABELS).toEqual({ live: 'Runs by itself', manual: 'Asks first', draft: 'Skipped' });
    const html = renderToStaticMarkup(<RunModeField node={{ id: 'send', type: 'connect_tool', runMode: 'draft' }} disabled={false} onChange={() => undefined} />);
    expect(html).toContain('When this step runs');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('Skipped');
    expect(html).not.toContain('Draft');
    expect(html).toContain('aria-label="When this step runs"');
  });

  it('treats a missing or unknown mode as Runs by itself', () => {
    expect(readRunMode({})).toBe('live');
    expect(readRunMode({ runMode: 'live' })).toBe('live');
    expect(readRunMode({ runMode: 'nonsense' })).toBe('live');
    expect(readRunMode({ runMode: 'manual' })).toBe('manual');
    const html = renderToStaticMarkup(<RunModeField node={{ id: 'send', type: 'connect_tool' }} disabled={false} onChange={() => undefined} />);
    expect(html).toContain('Runs by itself');
  });

  it('stores the original values and clears the key for live', () => {
    const node: StudioNode = { id: 'send', type: 'connect_tool' };
    expect(applyRunMode(node, 'manual')).toEqual({ id: 'send', type: 'connect_tool', runMode: 'manual' });
    expect(applyRunMode(node, 'draft')).toEqual({ id: 'send', type: 'connect_tool', runMode: 'draft' });
    expect(applyRunMode({ ...node, runMode: 'draft' }, 'live')).toEqual(node);
    expect('runMode' in applyRunMode({ ...node, runMode: 'draft' }, 'live')).toBe(false);
  });

  it('offers the field on messages and actions, and on any step that already has a value', () => {
    for (const type of ['connect_tool', 'http_request', 'agent', 'agent_loop', 'code', 'cli', 'subflow', 'query', 'refresh_entity', 'file_transform', 'transform']) {
      expect(shouldShowRunMode({ id: 'a', type })).toBe(true);
    }
    expect(shouldShowRunMode({ id: 'b', type: 'branch' })).toBe(false);
    expect(shouldShowRunMode({ id: 'b', type: 'wait' })).toBe(false);
    expect(shouldShowRunMode({ id: 'b', type: 'wait', runMode: 'live' })).toBe(false);
    expect(shouldShowRunMode({ id: 'b', type: 'wait', runMode: 'manual' })).toBe(true);
    expect(shouldShowRunMode({ id: 'b', type: 'branch', runMode: 'draft' })).toBe(false);
    expect(shouldShowRunMode({ id: 'b', type: 'branch', runMode: 'manual' })).toBe(true);
  });

  it('puts a pill on the canvas step only when it is not live, and after every state word', () => {
    expect(resolveStepState({})).toBeUndefined();
    expect(resolveStepState({ runMode: 'live' })).toBeUndefined();
    expect(resolveStepState({ runMode: 'manual' })).toMatchObject({ label: 'Asks first', tone: 'warning' });
    expect(resolveStepState({ runMode: 'draft' })).toMatchObject({ label: 'Skipped', tone: 'subtle' });
    expect(resolveStepState({ runMode: 'manual', pinned: true })?.label).toBe('Pinned');
    expect(resolveStepState({ runMode: 'draft', runStatus: 'succeeded' })?.label).toBe('Done');
  });

  it('warns when a later step reads the result of a skipped step', () => {
    const flow = flowOf(
      [
        { id: 'lookup', type: 'http_request', title: 'Look up order', runMode: 'draft' },
        { id: 'notify', type: 'connect_tool', title: 'Tell the team', args: { text: { $expr: 'steps.lookup.output.status' } } },
        { id: 'bracket', type: 'connect_tool', args: { text: { $expr: "steps['lookup'].output" } } },
        { id: 'live_ref', type: 'connect_tool', args: { text: { $expr: 'steps.other.output' } } },
      ],
      [['start', 'lookup'], ['lookup', 'notify']],
    );
    const found = findSkippedStepReferences(flow);
    expect(found.map(item => item.nodeId).sort()).toEqual(['bracket', 'notify']);
    expect(found.find(item => item.nodeId === 'notify')!.skippedName).toBe('Look up order');
    const report = buildCheckReport({ flow, validation: baseValidation() });
    const warning = report.worthALook.find(item => item.nodeId === 'notify')!;
    expect(warning.message).toContain('Look up order');
    expect(warning.message).toContain('Skipped');
    expect(warning.message).not.toContain('Draft');
  });

  it('does not warn when the step that is skipped is only read by another skipped step or not read at all', () => {
    const flow = flowOf(
      [
        { id: 'a', type: 'http_request', runMode: 'draft' },
        { id: 'b', type: 'http_request', runMode: 'draft', args: { v: { $expr: 'steps.a.output' } } },
        { id: 'c', type: 'http_request', runMode: 'manual', args: { v: { $expr: 'steps.b' } } },
      ],
      [['start', 'a']],
    );
    expect(findSkippedStepReferences(flow).map(item => item.nodeId)).toEqual(['c']);
    expect(findSkippedStepReferences(flowOf([{ id: 'a', type: 'http_request' }], [])).length).toBe(0);
  });

  it('warns about a step that sends email or text messages directly', () => {
    const flow = flowOf(
      [
        { id: 'mail', type: 'connect_tool', tool: 'gmail.send_email' },
        { id: 'text', type: 'connect_tool', tool: 'twilio.sms.send' },
        { id: 'safe', type: 'connect_tool', tool: 'campaigns.send_email' },
        { id: 'quiet', type: 'connect_tool', tool: 'gmail.send_email', runMode: 'draft' },
        { id: 'other', type: 'connect_tool', tool: 'shopify.get_order' },
      ],
      [],
    );
    expect(findDirectMessageSteps(flow).map(item => item.id)).toEqual(['mail', 'text']);
  });
});

describe('How often can the same person or item start this', () => {
  const trigger: StudioNode = { id: 'start', type: 'manual' };

  it('stores every time as the default by clearing the key', () => {
    expect(readReentryPolicy(trigger)).toBe('always');
    expect('reentryPolicy' in applyReentryPolicy({ ...trigger, reentryPolicy: 'once' }, 'always')).toBe(false);
  });

  it('stores only once and again after', () => {
    expect(applyReentryPolicy(trigger, 'once').reentryPolicy).toBe('once');
    expect(applyReentryPolicy(trigger, { kind: 'cooldown', seconds: 604800 }).reentryPolicy).toEqual({ kind: 'cooldown', seconds: 604800 });
    expect(readReentryPolicy({ reentryPolicy: 'once' })).toBe('once');
    expect(readReentryPolicy({ reentryPolicy: { kind: 'cooldown', seconds: 600 } })).toEqual({ kind: 'cooldown', seconds: 600 });
    expect(readReentryPolicy({ reentryPolicy: { kind: 'cooldown', seconds: 5 } })).toBe('always');
    expect(readReentryPolicy({ reentryPolicy: 'sometimes' })).toBe('always');
  });

  it('turns minutes, hours and days into seconds inside the allowed range', () => {
    expect(cooldownSeconds('1', 'minutes')).toEqual({ ok: true, seconds: 60 });
    expect(cooldownSeconds('90', 'minutes')).toEqual({ ok: true, seconds: 5400 });
    expect(cooldownSeconds('36', 'hours')).toEqual({ ok: true, seconds: 129600 });
    expect(cooldownSeconds('7', 'days')).toEqual({ ok: true, seconds: 604800 });
    expect(cooldownSeconds('365', 'days')).toEqual({ ok: true, seconds: 31_536_000 });
    expect(cooldownSeconds(2, 'days')).toEqual({ ok: true, seconds: 172800 });
  });

  it('refuses what the server would refuse', () => {
    expect(cooldownSeconds('366', 'days').ok).toBe(false);
    expect(cooldownSeconds('8761', 'hours').ok).toBe(false);
    expect(cooldownSeconds('525601', 'minutes').ok).toBe(false);
    expect(cooldownSeconds('0', 'minutes').ok).toBe(false);
    expect(cooldownSeconds('-3', 'days').ok).toBe(false);
    expect(cooldownSeconds('1.5', 'hours').ok).toBe(false);
    expect(cooldownSeconds('', 'days').ok).toBe(false);
    expect(cooldownSeconds('abc', 'days').ok).toBe(false);
    const tooLong = cooldownSeconds('366', 'days');
    expect(tooLong.ok === false && tooLong.error).toBe('The longest wait is 365 days.');
  });

  it('shows stored seconds in the largest even unit', () => {
    expect(splitCooldown(604800)).toEqual({ amount: 7, unit: 'days' });
    expect(splitCooldown(7200)).toEqual({ amount: 2, unit: 'hours' });
    expect(splitCooldown(90 * 60)).toEqual({ amount: 90, unit: 'minutes' });
    expect(splitCooldown(60)).toEqual({ amount: 1, unit: 'minutes' });
    expect(splitCooldown(31_536_000)).toEqual({ amount: 365, unit: 'days' });
  });

  it('draws the heading and the three choices with the saved one chosen', () => {
    vi.mocked(EditorSelect).mockClear();
    const always = renderToStaticMarkup(<ReentryPolicyField node={trigger} disabled={false} draft={undefined} onDraftChange={() => undefined} onChange={() => undefined} />);
    expect(always).toContain('How often can the same person or item start this?');
    expect(always).toContain('data-slot="radio-group"');
    expect(always).toContain('Every time');
    expect(always).toContain('Only once');
    expect(always).toContain('Again after');
    expect(menuLabels()).toContain('Minutes');
    expect(menuLabels()).toContain('Hours');
    expect(menuLabels()).toContain('Days');
    expect(always).toMatch(/<input type="radio"[^>]*checked=""[^>]*\/>(?:<span[^>]*>)+?Every time/);
    const once = renderToStaticMarkup(<ReentryPolicyField node={{ ...trigger, reentryPolicy: 'once' }} disabled={false} draft={undefined} onDraftChange={() => undefined} onChange={() => undefined} />);
    expect(once).toMatch(/checked=""[^>]*\/>(?:<span[^>]*>)+?Only once/);
    const cooldown = renderToStaticMarkup(
      <ReentryPolicyField node={{ ...trigger, reentryPolicy: { kind: 'cooldown', seconds: 604800 } }} disabled={false} draft={undefined} onDraftChange={() => undefined} onChange={() => undefined} />,
    );
    expect(cooldown).toMatch(/checked=""[^>]*\/>(?:<span[^>]*>)+?Again after/);
    expect(cooldown).toContain('value="7"');
    expect(cooldown).toMatch(/aria-label="Unit of time".*>Days<\/span>/);
  });
});

const baseValidation = (over: Partial<ValidationSummary> = {}): ValidationSummary => ({
  ok: true,
  errorCount: 0,
  warningCount: 0,
  findings: [],
  findingsByNode: new Map(),
  globalFindings: [],
  ...over,
});

function validationWith(findings: { rule: string; severity: 'error' | 'warning'; message: string; nodeId?: string }[]): ValidationSummary {
  const full = findings.map(item => ({ rule: item.rule, severity: item.severity, path: '$.nodes.0', message: item.message }));
  const byNode = new Map<string, typeof full>();
  findings.forEach((item, index) => {
    if (!item.nodeId) return;
    byNode.set(item.nodeId, [...(byNode.get(item.nodeId) ?? []), full[index]!]);
  });
  return baseValidation({
    ok: !findings.some(item => item.severity === 'error'),
    errorCount: findings.filter(item => item.severity === 'error').length,
    warningCount: findings.filter(item => item.severity === 'warning').length,
    findings: full,
    findingsByNode: byNode,
  });
}

const finding = (over: Partial<FlowAuditFinding> & Pick<FlowAuditFinding, 'id' | 'severity' | 'code'>): FlowAuditFinding => ({
  message: `${over.code} message`,
  suggestion: `${over.code} suggestion`,
  ...over,
});

const overlap = (flows: string[], over: Partial<FlowOverlapFinding> = {}): FlowOverlapFinding => ({
  triggerKind: 'connections_event',
  eventName: 'order.created',
  flows,
  severity: 'warning',
  reason: 'These flows start on the same event.',
  ...over,
});

const serverReady = (
  findings: FlowAuditFinding[],
  overlaps: FlowOverlapFinding[] = [],
): ServerCheckState => ({
  status: 'ready',
  result: { findings, overlaps, checkedAt: '2026-12-24T10:00:00.000Z', truncated: false },
});

function checkInput(server: ServerCheckState): Pick<CheckInput, 'audit' | 'overlaps' | 'rawSecretPaths'> {
  if (server.status === 'ready') return { audit: server.result, overlaps: server.result.overlaps };
  if (server.status === 'error') return { audit: 'unavailable' };
  if (server.status === 'blocked') return { rawSecretPaths: server.secretPaths };
  return { audit: null };
}

function reportFor(flow: StudioFlow, validation: ValidationSummary | null, server: ServerCheckState = { status: 'idle' }) {
  return buildCheckReport({ flow, validation, ...checkInput(server) });
}

function panelHtml(report: ReturnType<typeof reportFor>, flow?: StudioFlow): string {
  return renderToStaticMarkup(
    <CheckPanel
      report={report}
      stepName={id => flow?.nodes.find(node => node.id === id)?.id}
      onShowStep={() => undefined}
      onClose={() => undefined}
    />,
  );
}

describe('Check with the server', () => {
  const flow = flowOf([{ id: 'send', type: 'http_request' }], [['start', 'send']]);

  it('sorts into Must fix, Worth a look, Suggestions and Same start', () => {
    const report = reportFor(
      flow,
      validationWith([
        { rule: 'R01', severity: 'error', message: 'Local error', nodeId: 'send' },
        { rule: 'R09', severity: 'warning', message: 'Local warning' },
      ]),
      serverReady(
        [
          finding({ id: 'a', severity: 'error', code: 'UNBOUND_CONNECT_PROFILE', nodeId: 'send' }),
          finding({ id: 'b', severity: 'warning', code: 'UNREACHABLE_NODE', nodeId: 'send' }),
          finding({ id: 'c', severity: 'info', code: 'MISSING_ERROR_FLOW' }),
          finding({ id: 'd', severity: 'warning', code: 'FLOW_OVERLAP' }),
        ],
        [overlap(['welcome', 'win-back', 'vip'])],
      ),
    );
    expect(report.mustFix.map(item => item.message)).toEqual(['Local error', 'UNBOUND_CONNECT_PROFILE message']);
    expect(report.worthALook.map(item => item.message)).toEqual(['Local warning', 'UNREACHABLE_NODE message']);
    expect(report.suggestions.map(item => item.message)).toEqual(['MISSING_ERROR_FLOW message']);
    expect(report.sameStart).toHaveLength(1);
    expect(sameStartText(report.sameStart[0]!)).toBe('2 other automations also start on this event');
    expect(report.sameStart[0]!.flows).toEqual(['win-back', 'vip']);
  });

  it('counts errors and warnings but never suggestions or the same start', () => {
    const report = reportFor(
      flow,
      validationWith([{ rule: 'R01', severity: 'error', message: 'Local error' }]),
      serverReady(
        [
          finding({ id: 'a', severity: 'warning', code: 'UNREACHABLE_NODE' }),
          finding({ id: 'b', severity: 'info', code: 'MISSING_ERROR_FLOW' }),
          finding({ id: 'c', severity: 'info', code: 'OTHER_HINT' }),
          finding({ id: 'd', severity: 'warning', code: 'FLOW_OVERLAP' }),
        ],
        [overlap(['welcome', 'win-back'])],
      ),
    );
    expect(report.problemCount).toBe(2);
    expect(checkButtonView(report).label).toBe('2 problems');
    const onlySoft = reportFor(
      flow,
      baseValidation(),
      serverReady([finding({ id: 'b', severity: 'info', code: 'MISSING_ERROR_FLOW' })], [overlap(['welcome', 'x'])]),
    );
    expect(onlySoft.problemCount).toBe(0);
    expect(checkButtonView(onlySoft).label).toBe('No problems');
  });

  it('says 1 other automation in the singular and drops a flow that only lists itself', () => {
    const report = reportFor(
      flow,
      baseValidation(),
      serverReady([], [overlap(['welcome', 'win-back']), overlap(['welcome'], { eventName: 'x' })]),
    );
    expect(report.sameStart).toHaveLength(1);
    expect(sameStartText(report.sameStart[0]!)).toBe('1 other automation also starts on this event');
  });

  it('keeps the local result and says suggestions are not available when the server does not answer', () => {
    const report = reportFor(
      flow,
      validationWith([{ rule: 'R01', severity: 'error', message: 'Local error', nodeId: 'send' }]),
      { status: 'error' },
    );
    expect(report.mustFix).toHaveLength(1);
    expect(report.problemCount).toBe(1);
    expect(report.suggestionsUnavailable).toBe(true);
    const html = panelHtml(report, flow);
    expect(html).toContain('Local error');
    expect(html).toContain('Suggestions are not available right now');
  });

  it('says No problems when the local check ran clean even if the server did not answer', () => {
    const report = reportFor(flow, baseValidation(), { status: 'error' });
    const html = panelHtml(report);
    expect(html).toContain('No problems');
    expect(html).toContain('Suggestions are not available right now');
  });

  it('never says No problems when the local check has not run', () => {
    const report = reportFor(flow, null, serverReady([]));
    expect(report.state).toBe('not-run');
    expect(checkButtonView(report).label).toBe('Check');
    expect(panelHtml(report)).not.toContain('No problems');
  });

  it('does not say Suggestions are not available while it is still looking', () => {
    for (const server of [{ status: 'idle' }, { status: 'loading' }] as const) {
      const report = reportFor(flow, baseValidation(), server);
      expect(report.suggestionsUnavailable).toBe(false);
      expect(panelHtml(report)).not.toContain('not available');
    }
  });

  it('adds the local warnings for a skipped result and for a direct message', () => {
    const risky = flowOf(
      [
        { id: 'lookup', type: 'http_request', runMode: 'draft' },
        { id: 'mail', type: 'connect_tool', tool: 'gmail.send_email', args: { to: { $expr: 'steps.lookup.output.email' } } },
      ],
      [['start', 'lookup'], ['lookup', 'mail']],
    );
    const report = reportFor(risky, baseValidation(), { status: 'error' });
    expect(report.worthALook.map(item => item.code).sort()).toEqual(['DIRECT_CUSTOMER_MESSAGE', 'DRAFT_NODE_REFERENCED']);
    expect(report.mustFix).toHaveLength(0);
    expect(report.problemCount).toBe(2);
  });

  it('keeps only the local warning for a skipped result and drops the server error', () => {
    const risky = flowOf(
      [
        { id: 'lookup', type: 'http_request', runMode: 'draft' },
        { id: 'notify', type: 'connect_tool', args: { text: { $expr: 'steps.lookup.output' } } },
      ],
      [],
    );
    const report = reportFor(
      risky,
      baseValidation(),
      serverReady([finding({ id: 'x', severity: 'error', code: 'DRAFT_NODE_REFERENCED', nodeId: 'notify' })]),
    );
    expect(report.mustFix).toHaveLength(0);
    expect(report.worthALook.filter(item => item.code === 'DRAFT_NODE_REFERENCED')).toHaveLength(1);
    expect(publishBlocked(report)).toBe(false);
  });

  it('gives each entry a Show step button only when it has a step', () => {
    const report = reportFor(
      flow,
      validationWith([
        { rule: 'R01', severity: 'error', message: 'On a step', nodeId: 'send' },
        { rule: 'R02', severity: 'error', message: 'On the whole flow' },
      ]),
      serverReady([
        finding({ id: 'w', severity: 'warning', code: 'UNREACHABLE_NODE', nodeId: 'send' }),
        finding({ id: 'i', severity: 'info', code: 'MISSING_ERROR_FLOW' }),
      ]),
    );
    const html = panelHtml(report, flow);
    expect(html.match(/Show step/g)).toHaveLength(2);
    expect(report.mustFix.find(item => item.message === 'On the whole flow')!.nodeId).toBeUndefined();
    expect(report.worthALook[0]!.nodeId).toBe('send');
  });

  it('draws the four groups with links to the other automations and no score', () => {
    const report = reportFor(
      flow,
      validationWith([{ rule: 'R01', severity: 'error', message: 'Local error' }]),
      serverReady(
        [finding({ id: 'w', severity: 'warning', code: 'UNREACHABLE_NODE' }), finding({ id: 'i', severity: 'info', code: 'MISSING_ERROR_FLOW' })],
        [overlap(['welcome', 'win-back', 'vip'])],
      ),
    );
    const html = panelHtml(report);
    for (const heading of ['Must fix', 'Worth a look', 'Suggestions', 'Same start']) expect(html).toContain(`aria-label="${heading}"`);
    expect(html).toContain('class="studio-check-suggestion"');
    expect(html).toContain('2 other automations also start on this event');
    expect(html).toContain('href="/flows/win-back"');
    expect(html).toContain('href="/flows/vip"');
    expect(html).not.toContain('href="/flows/welcome"');
    expect(html.toLowerCase()).not.toContain('score');
    expect(html).not.toContain('Suggestions are not available right now');
  });

  it('leaves out groups that have nothing in them', () => {
    const report = reportFor(flow, baseValidation(), serverReady([]));
    const html = panelHtml(report);
    expect(html).toContain('No problems');
    for (const heading of ['Must fix', 'Worth a look', 'Suggestions', 'Same start']) expect(html).not.toContain(`aria-label="${heading}"`);
  });

  it('merges the shared starts from the overlaps endpoint with the audit and lists each once', () => {
    const report = buildCheckReport({
      flow,
      validation: baseValidation(),
      audit: { findings: [] },
      overlaps: [overlap(['welcome', 'win-back']), overlap(['welcome', 'win-back'])],
    });
    expect(report.sameStart).toHaveLength(1);
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function clientWith(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return handler(String(input), init);
  }) as unknown as typeof fetch;
  return { client: new FlowsApiClient({ baseUrl: '/api/flows', fetch: fetcher }), calls };
}

describe('the typed calls to the server', () => {
  const answer = { ok: true, ...analyticsOf() };

  it('reads the analytics of a flow and its window', async () => {
    const { client, calls } = clientWith(() => jsonResponse(answer));
    const result = await fetchFlowAnalytics('welcome', 14, { client });
    expect(calls[0]).toMatchObject({ url: '/api/flows/v1/flows/welcome/analytics?windowDays=14', method: 'GET' });
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.data.windowDays).toBe(30);
      expect(result.data.totalRuns).toBe(1310);
      expect(result.data.dailySeries).toHaveLength(3);
      expect(result.data.anomaly.detected).toBe(true);
    }
    await fetchFlowAnalytics('welcome', undefined, { client });
    expect(calls[1]!.url).toBe('/api/flows/v1/flows/welcome/analytics');
  });

  it('says not found for a 404 and unavailable for a server error, with no zeros made up', async () => {
    const missing = clientWith(() => jsonResponse({ ok: false, error: 'not_found' }, 404));
    expect(await fetchFlowAnalytics('welcome', undefined, { client: missing.client })).toEqual({ status: 'not_found' });
    const broken = clientWith(() => jsonResponse({ ok: false, error: 'boom' }, 503));
    expect(await fetchFlowAnalytics('welcome', undefined, { client: broken.client })).toEqual({ status: 'unavailable' });
    const offline = clientWith(() => {
      throw new TypeError('offline');
    });
    expect(await fetchFlowAnalytics('welcome', undefined, { client: offline.client })).toEqual({ status: 'unavailable' });
    const garbled = clientWith(() => jsonResponse({ ok: true, flowSlug: 'welcome' }));
    expect(await fetchFlowAnalytics('welcome', undefined, { client: garbled.client })).toEqual({ status: 'unavailable' });
    expect(parseAnalytics({ ...answer, totalRuns: -1 })).toBeNull();
    expect(parseAnalytics({ ...answer, anomaly: { detected: true } })).toBeNull();
    expect(parseAnalytics(null)).toBeNull();
  });

  it('refuses a slug that could leave the path', async () => {
    const { client, calls } = clientWith(() => jsonResponse(answer));
    expect(await fetchFlowAnalytics('../secrets', undefined, { client })).toEqual({ status: 'unavailable' });
    expect(calls).toHaveLength(0);
  });

  it('sends the draft to the audit and returns findings, overlaps, time and truncation without the score', async () => {
    const body = {
      ok: true,
      flowSlug: 'welcome',
      score: 42,
      findings: [{ id: 'a', severity: 'warning', code: 'UNREACHABLE_NODE', nodeId: 'send', message: 'm', suggestion: 's' }],
      overlaps: [overlap(['welcome', 'other'])],
      checkedAt: '2026-12-24T10:00:00.000Z',
      truncated: true,
    };
    const { client, calls } = clientWith(() => jsonResponse(body));
    const draft = flowOf([{ id: 'send', type: 'http_request' }], []);
    const result = await runFlowServerAudit('welcome', draft, { client });
    expect(calls[0]).toMatchObject({ url: '/api/flows/v1/flows/welcome/audit', method: 'POST', body: { definition: draft } });
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(Object.keys(result.data).sort()).toEqual(['checkedAt', 'findings', 'overlaps', 'truncated']);
      expect(result.data.truncated).toBe(true);
      expect(result.data.findings[0]!.nodeId).toBe('send');
      expect(result.data.overlaps[0]!.flows).toEqual(['welcome', 'other']);
      expect(JSON.stringify(result.data)).not.toContain('score');
    }
    await runFlowServerAudit('welcome', undefined, { client });
    expect(calls[1]!.body).toEqual({});
  });

  it('says unavailable when the audit fails or answers something else', async () => {
    for (const handler of [
      () => jsonResponse({ ok: false, error: 'not_found' }, 404),
      () => jsonResponse({ ok: false }, 500),
      () => jsonResponse({ ok: true, findings: 'nope', checkedAt: 'now' }),
      () => jsonResponse({ ok: true, findings: [{ id: 1 }], overlaps: [], checkedAt: 'now' }),
      () => jsonResponse({ ok: true, findings: [], overlaps: [], checkedAt: 5 }),
    ]) {
      const { client } = clientWith(handler);
      expect(await runFlowServerAudit('welcome', undefined, { client })).toEqual({ status: 'unavailable' });
    }
  });

  it('reads the flows that share a start', async () => {
    const { client, calls } = clientWith(() => jsonResponse({ ok: true, overlaps: [overlap(['a', 'b'])], truncated: false, checkedAt: '2026-12-24T10:00:00.000Z' }));
    const result = await fetchFlowOverlaps({ client });
    expect(calls[0]).toMatchObject({ url: '/api/flows/v1/flows/overlaps', method: 'GET' });
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.data.overlaps[0]!.flows).toEqual(['a', 'b']);
      expect(result.data.truncated).toBe(false);
    }
    const broken = clientWith(() => jsonResponse({ ok: false }, 500));
    expect(await fetchFlowOverlaps({ client: broken.client })).toEqual({ status: 'unavailable' });
  });
});

describe('audit fixes', () => {
  const analytics = analyticsOf({
    nodes: [
      summary('hold', { waiting: 5 }),
      summary('ask', { waiting: 2, succeeded: 4 }),
      summary('stop', { failed: 9, succeeded: 0 }),
      summary('done', { succeeded: 12 }),
      summary('shape', { succeeded: 30, failed: 3 }),
    ],
  });
  const line = (shape: Parameters<typeof buildStepMetrics>[0]['shape'], nodeId: string, nodeType: string) =>
    buildStepMetrics({ shape, nodeType, nodeId, analytics });

  it('keeps Check from counting the same problem twice and keeps Show step', () => {
    const flow = flowOf([{ id: 'send', type: 'http_request' }], [['start', 'send']]);
    const locals = [
      { rule: 'R01', severity: 'error' as const, message: 'First', nodeId: 'send' },
      { rule: 'R02', severity: 'error' as const, message: 'Second', nodeId: 'send' },
      { rule: 'R03', severity: 'error' as const, message: 'Third', nodeId: 'send' },
    ];
    const echoed = locals.map(item =>
      finding({ id: item.rule, severity: 'error', code: item.rule, message: `${item.message} ($.nodes.0)` }),
    );
    const report = reportFor(
      flow,
      validationWith(locals),
      serverReady([...echoed, finding({ id: 'u', severity: 'error', code: 'UNREACHABLE_NODE', nodeId: 'send' })]),
    );
    expect(report.mustFix).toHaveLength(4);
    expect(report.problemCount).toBe(4);
    expect(report.mustFix.filter(item => item.nodeId === 'send' && item.id.startsWith('local:'))).toHaveLength(3);
    expect(panelHtml(report, flow).match(/Show step/g)).toHaveLength(4);
  });

  it('uses muted for a wait on an event and warning only for a person', () => {
    expect(line('wait', 'hold', 'hold_until')!.parts[0]!.tone).toBe('muted');
    expect(line('wait', 'hold', 'wait')!.parts[0]!.tone).toBe('muted');
    expect(line('approval', 'ask', 'approval')!.parts[0]!.tone).toBe('warning');
  });

  it('counts runs that exited on an Exit end', () => {
    expect(endWordWithCount('Exit', line('end', 'stop', 'stop_and_error'))).toBe('Exit 9');
    expect(endWordWithCount('Done', line('end', 'done', 'noop'))).toBe('Done 12');
  });

  it('shows failures on transform', () => {
    expect(metricsText(line('action', 'shape', 'transform')!)).toBe('30 done, 3 failed');
  });

  it('draws the end count outside the end box so Numbers never moves it', () => {
    const css = readFileSync(new URL('../../studio.css', import.meta.url), 'utf8');
    const count = css.match(/\.studio-step-end-count\s*\{[^}]*\}/)![0];
    expect(count).toContain('position: absolute');
    expect(count).toContain('left: 100%');
    expect(count).toContain('white-space: nowrap');
    expect(css).toMatch(/\.studio-step-words\s*\{[^}]*position: absolute/);
    const html = renderToStaticMarkup(<EndCount metrics={line('end', 'done', 'noop')!} />);
    expect(html).toContain('studio-step-end-count');
  });

  it('presses Numbers with the soft accent inside the canvas controls', () => {
    const css = readFileSync(new URL('../../studio.css', import.meta.url), 'utf8');
    const pressed = css.match(/\.studio-canvas-control\.studio-numbers-button\.is-active\s*\{[^}]*\}/)![0];
    expect(pressed).toContain('background-color: var(--ds-accent-soft)');
    expect(pressed).toContain('color: var(--ds-accent)');
    expect(css).not.toContain('studio-numbers-toggle');
    expect(css).not.toContain('studio-numbers-bar');
  });

  describe('blocked browser storage', () => {
    afterEach(() => {
      Reflect.deleteProperty(globalThis, 'window');
    });

    it('never throws when reading the storage itself is refused', () => {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          get localStorage(): Storage {
            throw new DOMException('denied', 'SecurityError');
          },
        },
      });
      expect(() => browserStorage()).toThrow();
      expect(readNumbersPreference(browserStorage)).toBe(false);
      expect(() => writeNumbersPreference(browserStorage, true)).not.toThrow();
    });
  });

  it('says suggestions are not available only when the server failed', () => {
    const flow = flowOf([{ id: 'send', type: 'http_request' }], [['start', 'send']]);
    const render = (server: ServerCheckState) => panelHtml(reportFor(flow, baseValidation(), server));
    expect(render({ status: 'idle' })).not.toContain('Suggestions are not available right now');
    expect(render({ status: 'loading' })).not.toContain('Suggestions are not available right now');
    expect(render({ status: 'error' })).toContain('Suggestions are not available right now');
  });

  describe('the draft sent to the server', () => {
    const base = flowOf([{ id: 'send', type: 'http_request' }], [['start', 'send']]);
    const withPins: StudioFlow = { ...base, pinData: { send: [{ ok: true }] } };

    it('sends the draft without pins to people who can edit, in Edit or with unsaved changes', () => {
      const edit = prepareAuditDraft(withPins, { canEdit: true, editable: true, hasUnsavedChanges: false });
      expect(edit.kind).toBe('send');
      expect(edit.kind === 'send' && 'pinData' in edit.definition).toBe(false);
      expect(prepareAuditDraft(withPins, { canEdit: true, editable: false, hasUnsavedChanges: true }).kind).toBe('send');
      expect(prepareAuditDraft(withPins, { canEdit: true, editable: false, hasUnsavedChanges: false }).kind).toBe('saved');
    });

    it('never sends the draft for viewers', () => {
      expect(prepareAuditDraft(withPins, { canEdit: false, editable: true, hasUnsavedChanges: true }).kind).toBe('saved');
    });

    it('blocks a draft that holds a raw secret and shows it as Must fix without the value', () => {
      const leaky: StudioFlow = {
        ...base,
        nodes: [{ id: 'send', type: 'http_request', headers: { Authorization: `Bearer ${['sk', 'live', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_')}` } }],
      };
      const draft = prepareAuditDraft(leaky, { canEdit: true, editable: true, hasUnsavedChanges: true });
      expect(draft.kind).toBe('blocked');
      const report = reportFor(leaky, baseValidation(), {
        status: 'blocked',
        secretPaths: draft.kind === 'blocked' ? draft.secretPaths : [],
      });
      expect(report.mustFix.length).toBeGreaterThan(0);
      expect(JSON.stringify(report)).not.toContain('sk_live');
    });
  });

  it('warns only for real sends of email or text', () => {
    for (const tool of ['resend.send_email', 'twilio.send_sms', 'gmail.send_email', 'twilio.sms.send', 'postmark.send_transactional', 'twilio.create_message']) {
      expect(isDirectMessageTool(tool), tool).toBe(true);
    }
    expect(findDirectMessageSteps(flowOf([{ id: 'loop', type: 'for_each', body: { nodes: [{ id: 'inner', type: 'tool', tool: 'resend.send_email' }] } }], [])).map(item => item.id)).toEqual(['inner']);
    for (const tool of ['gmail.search_email', 'resend.get_email', 'twilio.list_messages', 'postmark.get_bounce', 'campaigns_enroll_journey', 'campaigns.send_email', 'slack.send_message', 'shopify.create_message']) {
      expect(isDirectMessageTool(tool), tool).toBe(false);
    }
  });

  it('puts a valid cooldown back when Again after is picked after clearing the amount', () => {
    expect(restoreCooldownInput({ amount: '', unit: 'hours' }, { amount: '3', unit: 'days' })).toEqual({ amount: '3', unit: 'days' });
    expect(restoreCooldownInput({ amount: '0', unit: 'hours' }, null)).toEqual({ amount: '7', unit: 'days' });
    expect(restoreCooldownInput({ amount: '', unit: 'days' }, { amount: '', unit: 'days' })).toEqual({ amount: '7', unit: 'days' });
    expect(restoreCooldownInput({ amount: '2', unit: 'hours' }, { amount: '3', unit: 'days' })).toEqual({ amount: '2', unit: 'hours' });
  });

  it('gives hold_until without a time limit one day, like the worker', () => {
    const flow = flowOf([{ id: 'h1', type: 'hold_until' }], [['start', 'h1']]);
    expect(computeElapsedSpans(flow).get('h1')).toEqual([0, DAY]);
    const joined = flowOf([wait('w1', 2 * 3600), { id: 'h1', type: 'hold_until' }], [['start', 'w1'], ['w1', 'h1']]);
    expect(computeElapsedSpans(joined).get('h1')).toEqual([2 * 3600, 2 * 3600 + DAY]);
    expect(computeElapsedLabels(joined).get('h1')).toBe('2 hours to Day 1 from the start');
  });
});

describe('the stacked editor', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  type CardData = Record<string, unknown> & { definition: Record<string, unknown>; kind: string; ports: string[] };
  const card = (definition: Record<string, unknown>, data: Partial<CardData>): string => {
    const full = { definition, kind: definition.type === 'manual' ? 'trigger' : 'node', ports: ['out'], isTerminal: true, ...data } as CardData;
    const props = { id: String(definition.id), data: full, selected: false } as unknown as NodeProps<Node<CardData>>;
    return renderToStaticMarkup(
      <ReactFlowProvider>
        <FlowNodeCard {...props} />
      </ReactFlowProvider>,
    );
  };
  const wordsOf = (html: string) => html.slice(html.indexOf('studio-step-words'), html.indexOf('</div></div>', html.indexOf('studio-step-words')));
  const analytics = analyticsOf({
    nodes: [
      summary('mail', { succeeded: 1204, failed: 8 }),
      summary('ask', { waiting: 3, succeeded: 41 }),
      summary('pause', { waiting: 12 }),
      summary('end', { succeeded: 35 }),
      summary('stop', { failed: 9 }),
    ],
  });

  it('keeps every Numbers line inside the step words in both directions', () => {
    for (const direction of ['right', 'down'] as const) {
      const start = card({ id: 'start', type: 'manual' }, { direction, numbers: ready(analytics) });
      const words = wordsOf(start);
      expect(words.indexOf('Fewer starts than usual')).toBeGreaterThan(-1);
      expect(words.indexOf('Fewer starts than usual')).toBeLessThan(words.indexOf('1,310 started'));
      const message = card({ id: 'mail', type: 'connect_tool', tool: 'campaigns.send_email' }, { direction, numbers: ready(analytics) });
      expect(wordsOf(message)).toContain('1,204 done');
      expect(wordsOf(message)).toContain('<span class="studio-step-metric is-danger">8 failed</span>');
      const approval = card({ id: 'ask', type: 'approval' }, { direction, numbers: ready(analytics) });
      expect(wordsOf(approval)).toContain('<span class="studio-step-metric is-warning">3 waiting</span>');
      expect(wordsOf(approval)).toContain('41 done');
      const waiting = card({ id: 'pause', type: 'wait', durationSec: 7200 }, { direction, numbers: ready(analytics), elapsedLabel: '2 hours from the start' });
      const waitWords = wordsOf(waiting);
      expect(waitWords.indexOf('2 hours from the start')).toBeLessThan(waitWords.indexOf('12 waiting'));
      expect(waitWords).not.toContain('is-warning');
    }
  });

  it('shows the period on the start when nothing has run', () => {
    const empty = ready(analyticsOf({ totalRuns: 0, anomaly: anomalyOf({ detected: false }) }));
    expect(wordsOf(card({ id: 'start', type: 'manual' }, { numbers: empty }))).toContain('No runs in the last 30 days');
    expect(wordsOf(card({ id: 'start', type: 'manual' }, { numbers: empty }))).not.toContain('Fewer starts');
  });

  it('puts the end count in a suffix that adds nothing to the square or the word', () => {
    for (const direction of ['right', 'down'] as const) {
      const off = card({ id: 'end', type: 'noop' }, { direction });
      const on = card({ id: 'end', type: 'noop' }, { direction, numbers: ready(analytics) });
      expect(on).toContain('<span class="studio-step-end-count">35</span>');
      expect(on.replace('<span class="studio-step-end-count">35</span>', '')).toBe(off);
      const exit = card({ id: 'stop', type: 'stop_and_error' }, { direction, numbers: ready(analytics) });
      expect(exit).toContain('<span class="studio-step-end-count">9</span>');
    }
  });

  it('keeps the single state pill order with the run mode last', () => {
    expect(card({ id: 'x', type: 'connect_tool', tool: 'shopify.get_order', runMode: 'manual' }, {})).toContain('Asks first');
    expect(card({ id: 'x', type: 'connect_tool', tool: 'shopify.get_order', runMode: 'draft' }, {})).toContain('Skipped');
    expect(card({ id: 'x', type: 'connect_tool', tool: 'shopify.get_order' }, {})).not.toContain('studio-step-state-pill');
    const pinned = card({ id: 'x', type: 'connect_tool', tool: 'shopify.get_order', runMode: 'manual' }, { pinned: true });
    expect(pinned).toContain('Pinned');
    expect(pinned).not.toContain('Asks first');
  });

  it('keeps Numbers and Add step in the zoom menu before the direction switch', () => {
    const canvas = read('../../components/FlowCanvas.tsx');
    expect(canvas).not.toContain('studio-numbers-bar');
    expect(canvas).not.toContain('<Panel position="bottom-left"');
    const controls = canvas.slice(canvas.indexOf('function CanvasControls'), canvas.indexOf('export function resolveCanvasColorMode'));
    const order = ['Fit\n', 'Math.round(zoom * 100)', 'Zoom out', 'Zoom in', 'Numbers\n', '<span>Add step</span>', 'DIRECTION_CHOICES'].map(marker => controls.indexOf(marker));
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(controls).toContain('aria-pressed={numbersOn}');
    expect(controls).toContain("studio-numbers-button${numbersOn ? ' is-active' : ''}");
  });

  it('sends Check to the server and reads the shared starts, with Publish blocked by the same report', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('prepareAuditDraft(flow');
    expect(workspace).toContain('dataSource.runServerAudit!(flow.slug');
    expect(workspace).toContain('dataSource.fetchFlowOverlaps()');
    expect(workspace).toContain('sharedStartOverlaps(overlapsResult, flow.slug)');
    expect(workspace).toContain('publishBlocked(checkReport)');
    expect(workspace).not.toContain('ServerAuditSection');
    expect(workspace).not.toContain('check-report');
  });

  it('keeps one Check builder and no second panel', () => {
    expect(() => read('../check-report.ts')).toThrow();
    expect(() => read('../classify-step.ts')).toThrow();
    expect(() => read('../../components/ServerAuditSection.tsx')).toThrow();
  });

  it('places every overlay rule inside the nested workspace block and keeps the token blocks at the top', () => {
    const css = read('../../studio.css');
    const lines = css.split('\n');
    let depth = 0;
    let close = -1;
    let opened = false;
    for (const [index, line] of lines.entries()) {
      if (!opened && line.startsWith('.studio-canvas[data-ds-mode] {') && index > lines.indexOf('.studio-workspace {')) opened = true;
      if (!opened) continue;
      for (const char of line) {
        if (char === '{') depth += 1;
        if (char === '}') depth -= 1;
      }
      if (opened && depth === 0 && close < 0) close = index;
    }
    for (const selector of ['.studio-step-line {', '.studio-step-end-count {', '.studio-anomaly {', '.studio-canvas-control.studio-numbers-button.is-active {', '.studio-numbers-note {']) {
      const at = lines.findIndex(line => line === selector);
      expect(at, selector).toBeGreaterThan(-1);
      expect(at, selector).toBeLessThan(close);
    }
    const dark = lines.findIndex(line => line === "[data-ds-mode='dark'] .studio-canvas,");
    expect(dark).toBeGreaterThan(close);
    expect(lines.some(line => line.startsWith('@keyframes'))).toBe(true);
    expect(lines.findIndex(line => line.startsWith('@keyframes'))).toBeGreaterThan(close);
  });
});

// Closed menus render only the selected label on the server.
vi.mock('../../components/EditorSelect', { spy: true });
function menuLabels() {
  return vi.mocked(EditorSelect).mock.calls.flatMap(([props]) => props.options.map(option => option.label));
}
