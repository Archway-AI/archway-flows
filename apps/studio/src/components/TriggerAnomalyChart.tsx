'use client';

import type { FlowAnalyticsDailyPoint, TriggerAnomalyReport } from '@archwayai/flows-config';
import { useId, useState, type KeyboardEvent, type PointerEvent } from 'react';
import {
  buildSparkline,
  describeDay,
  formatCount,
  indexFromPointer,
  nextScrubIndex,
  SPARKLINE_HEIGHT,
  SPARKLINE_WIDTH,
  usualLabel,
} from '../lib/flow-analytics';

export function DailyTable({ series, caption }: { readonly series: readonly FlowAnalyticsDailyPoint[]; readonly caption: string }) {
  return (
    <table className="studio-anomaly-table">
      <caption>{caption}</caption>
      <thead>
        <tr>
          <th scope="col">Day</th>
          <th scope="col">Starts</th>
        </tr>
      </thead>
      <tbody>
        {series.map(point => (
          <tr key={point.date}>
            <th scope="row">{point.date}</th>
            <td>{formatCount(point.runs)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function TriggerAnomalyChart({
  anomaly,
  series,
}: {
  readonly anomaly: TriggerAnomalyReport;
  readonly series: readonly FlowAnalyticsDailyPoint[];
}) {
  const [active, setActive] = useState(-1);
  const [asTable, setAsTable] = useState(false);
  const captionId = useId();
  const geometry = buildSparkline(series, anomaly.baselineDailyAvg);
  const activePoint = active >= 0 ? geometry.points[active] : undefined;
  const announcement = active >= 0 && series[active] ? describeDay(series[active]!) : '';
  const label = usualLabel(anomaly.baselineDailyAvg);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = nextScrubIndex(active, event.key, series.length);
    if (next === null) return;
    event.preventDefault();
    setActive(next);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    setActive(indexFromPointer(event.clientX - box.left, box.width, series.length));
  };

  return (
    <div className="studio-anomaly">
      <p className="studio-anomaly-message">{anomaly.message}</p>
      <div className="studio-anomaly-head">
        <span className="studio-anomaly-usual">{label}</span>
        <button
          type="button"
          className="studio-link-btn"
          aria-pressed={asTable}
          onClick={() => setAsTable(value => !value)}
        >
          {asTable ? 'Show as chart' : 'Show as table'}
        </button>
      </div>
      {asTable ? (
        <DailyTable series={series} caption="Starts each day" />
      ) : (
        <div
          className="studio-anomaly-scrub"
          role="img"
          tabIndex={0}
          aria-label={`Starts each day, ${series.length} days. ${label}. Use the left and right arrow keys to read each day.`}
          aria-describedby={captionId}
          onKeyDown={onKeyDown}
          onPointerMove={onPointerMove}
          onPointerLeave={() => setActive(-1)}
          onBlur={() => setActive(-1)}
        >
          <svg
            className="studio-anomaly-svg"
            viewBox={`0 0 ${SPARKLINE_WIDTH} ${SPARKLINE_HEIGHT}`}
            preserveAspectRatio="none"
            width="100%"
            height={SPARKLINE_HEIGHT}
            focusable="false"
            aria-hidden="true"
          >
            <line
              className="studio-anomaly-baseline"
              x1={0}
              x2={SPARKLINE_WIDTH}
              y1={geometry.baselineY}
              y2={geometry.baselineY}
              vectorEffect="non-scaling-stroke"
            />
            <path className="studio-anomaly-line" d={geometry.path} vectorEffect="non-scaling-stroke" fill="none" />
            {activePoint && (
              <line
                className="studio-anomaly-cursor"
                x1={activePoint.x}
                x2={activePoint.x}
                y1={0}
                y2={SPARKLINE_HEIGHT}
                vectorEffect="non-scaling-stroke"
              />
            )}
          </svg>
        </div>
      )}
      <p id={captionId} className="studio-anomaly-readout" role="status" aria-live="polite">
        {asTable ? '' : announcement}
      </p>
    </div>
  );
}
