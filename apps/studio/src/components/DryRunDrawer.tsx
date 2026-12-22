'use client';

import { Pin } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { StudioRun } from '../lib/types';

export function DryRunDrawer({
  run,
  editable,
  onSelect,
  onProgress,
  onPinOutput,
}: {
  run: StudioRun;
  editable?: boolean;
  onSelect: (id: string) => void;
  onProgress: (count: number) => void;
  onPinOutput?: (nodeId: string, output: unknown) => Promise<void> | void;
}) {
  const [count, setCount] = useState(0);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [pinNotice, setPinNotice] = useState('');
  const [pinning, setPinning] = useState(false);
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;

  useEffect(() => {
    setSelectedIndex(null);
    setPinNotice('');
  }, [run.id]);

  useEffect(() => {
    const steps = run.steps ?? [];
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setCount(steps.length);
      onProgressRef.current(steps.length);
      return;
    }
    setCount(0);
    onProgressRef.current(0);
    let next = 0;
    const timer = window.setInterval(() => {
      next++;
      setCount(next);
      onProgressRef.current(next);
      if (next >= steps.length) window.clearInterval(timer);
    }, 220);
    return () => window.clearInterval(timer);
  }, [run]);

  const steps = (run.steps ?? []).slice(0, count);
  const detail = selectedIndex !== null && selectedIndex >= 0 && selectedIndex < steps.length ? steps[selectedIndex] : undefined;
  const canPinDetail = Boolean(
    detail && onPinOutput && detail.output !== undefined && detail.output !== null,
  );

  async function handlePin() {
    if (!detail || !onPinOutput || detail.output === undefined || detail.output === null) return;
    setPinning(true);
    setPinNotice('');
    try {
      await onPinOutput(detail.nodeId, detail.output);
      setPinNotice(`Pinned output for ${detail.nodeId}.`);
    } catch (reason) {
      setPinNotice(reason instanceof Error ? reason.message : 'Unable to pin output');
    } finally {
      setPinning(false);
    }
  }

  return (
    <details open className="studio-inspector-section">
      <summary>
        Dry run trace{' '}
        <span
          className={`studio-validation-pill${typeof run.executedExternalWrites === 'number' && run.executedExternalWrites > 0 ? ' is-error' : ''}`}
        >
          {run.executedExternalWrites === 0
            ? '0 external writes executed'
            : typeof run.executedExternalWrites === 'number' && run.executedExternalWrites > 0
              ? `${run.executedExternalWrites} external writes executed`
              : 'Write count unavailable'}
        </span>
      </summary>
      <ol className="studio-timeline">
        {steps.map((step, index) => (
          <li key={`${step.nodeId}-${step.attempt ?? 1}-${index}`}>
            <button
              type="button"
              className="studio-step-btn"
              aria-pressed={selectedIndex === index}
              onClick={() => {
                setSelectedIndex(index);
                setPinNotice('');
                onSelect(step.nodeId);
              }}
            >
              {step.nodeId} {step.status} {step.usedPinData && 'Pinned data'}{' '}
              {step.skippedWrite && 'Write skipped'}
            </button>
          </li>
        ))}
      </ol>
      {detail && (
        <div className="studio-json-block">
          <div className="studio-field-heading">
            <span className="studio-field-label mono">{detail.nodeId} output</span>
            {onPinOutput && (
              <button
                type="button"
                className="studio-button"
                disabled={pinning || editable === false || !canPinDetail}
                title={canPinDetail ? undefined : 'Null or absent step outputs cannot be pinned as fixtures'}
                onClick={() => void handlePin()}
              >
                <Pin size={13} aria-hidden="true" />
                <span>{pinning ? 'Pinning' : 'Pin this output'}</span>
              </button>
            )}
          </div>
          {pinNotice && (
            <p className="studio-help" role="status">
              {pinNotice}
            </p>
          )}
          <pre className="studio-pre mono">{JSON.stringify(detail.output ?? null, null, 2)}</pre>
        </div>
      )}
      {run.webhookResponse && (
        <>
          <h3>Webhook response</h3>
          <pre className="studio-pre mono">{JSON.stringify(run.webhookResponse, null, 2)}</pre>
        </>
      )}
    </details>
  );
}
