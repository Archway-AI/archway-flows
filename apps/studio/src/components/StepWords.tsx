'use client';

import type { FlowAnalyticsResponse } from '@archwayai/flows-config';
import { TrendingDown } from 'lucide-react';
import {
  anomalyColor,
  buildStepMetrics,
  isDropAnomaly,
  metricsText,
  type MetricStepShape,
  type NumbersState,
  type StepMetrics,
} from '../lib/flow-analytics';

export const FEWER_STARTS_LABEL = 'Fewer starts than usual';

export function resolveStepMetrics(input: {
  readonly numbers: NumbersState | undefined;
  readonly shape: MetricStepShape;
  readonly nodeType: string;
  readonly nodeId: string;
}): StepMetrics | null {
  if (!input.numbers || input.numbers.status !== 'ready') return null;
  return buildStepMetrics({
    shape: input.shape,
    nodeType: input.nodeType,
    nodeId: input.nodeId,
    analytics: input.numbers.analytics,
  });
}

export function MetricsLine({ metrics }: { readonly metrics: StepMetrics }) {
  return (
    <span className="studio-step-metrics" data-testid="step-metrics">
      {metrics.parts.map((part, index) => (
        <span key={part.text}>
          {index > 0 && <span className="studio-step-metric-sep" aria-hidden="true"> · </span>}
          <span className={`studio-step-metric is-${part.tone}`}>{part.text}</span>
        </span>
      ))}
    </span>
  );
}

export function EndCount({ metrics }: { readonly metrics: StepMetrics }) {
  return <span className="studio-step-end-count">{metricsText(metrics)}</span>;
}

export function AnomalyLine({
  analytics,
  onOpen,
}: {
  readonly analytics: FlowAnalyticsResponse;
  readonly onOpen?: (() => void) | undefined;
}) {
  if (!isDropAnomaly(analytics.anomaly)) return null;
  return (
    <button
      type="button"
      className="studio-step-anomaly nodrag nopan nokey"
      style={{ color: anomalyColor(analytics.anomaly) }}
      data-severity={analytics.anomaly.severity}
      onClick={event => {
        event.stopPropagation();
        onOpen?.();
      }}
    >
      <TrendingDown size={12} aria-hidden="true" />
      <span>{FEWER_STARTS_LABEL}</span>
    </button>
  );
}

export function StepWordLines({
  shape,
  nodeType,
  nodeId,
  numbers,
  elapsedLabel,
  onOpenStart,
}: {
  readonly shape: MetricStepShape;
  readonly nodeType: string;
  readonly nodeId: string;
  readonly numbers?: NumbersState | undefined;
  readonly elapsedLabel?: string | undefined;
  readonly onOpenStart?: (() => void) | undefined;
}) {
  if (shape === 'end') {
    const metrics = resolveStepMetrics({ numbers, shape, nodeType, nodeId });
    return metrics ? <EndCount metrics={metrics} /> : null;
  }
  const metrics = resolveStepMetrics({ numbers, shape, nodeType, nodeId });
  const loading = numbers?.status === 'loading';
  const anomaly = shape === 'start' && numbers?.status === 'ready' ? numbers.analytics : null;
  return (
    <>
      {anomaly && <AnomalyLine analytics={anomaly} onOpen={onOpenStart} />}
      {elapsedLabel && <div className="studio-step-line studio-step-elapsed">{elapsedLabel}</div>}
      {loading && <div className="studio-step-line studio-step-metrics-skeleton" role="presentation" data-testid="metrics-skeleton" />}
      {metrics && metrics.placement === 'line' && (
        <div className="studio-step-line">
          <MetricsLine metrics={metrics} />
        </div>
      )}
    </>
  );
}
