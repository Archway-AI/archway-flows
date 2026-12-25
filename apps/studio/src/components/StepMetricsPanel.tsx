'use client';

import {
  buildPanelMetrics,
  findNodeSummary,
  formatCount,
  metricsHeading,
  noRunsText,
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
  const all = isTrigger
    ? [{ label: 'Started', value: analytics.totalRuns === 0 ? noRunsText(analytics.windowDays) : formatCount(analytics.totalRuns) }]
    : buildPanelMetrics(findNodeSummary(analytics, nodeId));
  const waitingNow = all.filter(row => row.label === 'Waiting now');
  const rows = all.filter(row => row.label !== 'Waiting now');
  const renderRows = (list: readonly { label: string; value: string }[]) => (
    <dl className="studio-metrics-list">
      {list.map(row => (
        <div key={row.label} className="studio-metrics-row">
          <dt>{row.label}</dt>
          <dd>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
  return (
    <section className="studio-inspector-section">
      {waitingNow.length > 0 && renderRows(waitingNow)}
      <h3>{metricsHeading(analytics.windowDays)}</h3>
      {renderRows(rows)}
    </section>
  );
}
