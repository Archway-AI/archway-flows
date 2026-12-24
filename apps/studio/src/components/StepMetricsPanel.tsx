'use client';

import {
  buildPanelMetrics,
  findNodeSummary,
  formatCount,
  metricsHeading,
  type NumbersState,
} from '../lib/flow-analytics';

export function StepMetricsPanel({
  numbers,
  nodeId,
  isTrigger,
}: {
  readonly numbers: NumbersState | undefined;
  readonly nodeId: string;
  readonly isTrigger: boolean;
}) {
  if (!numbers || numbers.status === 'off') return null;
  if (numbers.status === 'loading') {
    return (
      <section className="studio-inspector-section" aria-busy="true" aria-label="Loading numbers">
        <span className="studio-step-metrics-skeleton" role="presentation" />
      </section>
    );
  }
  if (numbers.status !== 'ready') return null;
  const { analytics } = numbers;
  const rows = isTrigger
    ? [{ label: 'Started', value: analytics.totalRuns === 0 ? 'No runs yet' : formatCount(analytics.totalRuns) }]
    : buildPanelMetrics(findNodeSummary(analytics, nodeId));
  return (
    <section className="studio-inspector-section">
      <h3>{metricsHeading(analytics.windowDays)}</h3>
      <dl className="studio-metrics-list">
        {rows.map(row => (
          <div key={row.label} className="studio-metrics-row">
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
