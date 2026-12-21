'use client';
import { useEffect, useState } from 'react';
import type { StudioRun } from '../lib/types';
export function DryRunDrawer({ run, onSelect, onProgress }: { run: StudioRun; onSelect: (id: string) => void; onProgress: (count: number) => void }) {
  const [count, setCount] = useState(0); const [selected, setSelected] = useState('');
  useEffect(() => { setSelected(''); }, [run.id]);
  useEffect(() => {
    const steps = run.steps ?? [];
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { setCount(steps.length); onProgress(steps.length); return; }
    setCount(0); onProgress(0); let next = 0;
    const timer = window.setInterval(() => { next++; setCount(next); onProgress(next); if (next >= steps.length) window.clearInterval(timer); }, 220);
    return () => window.clearInterval(timer);
  }, [run, onProgress]);
  const steps = (run.steps ?? []).slice(0, count); const detail = steps.find(step => step.nodeId === selected);
  return <details open className="studio-inspector-section"><summary>Dry run trace <span className={`studio-validation-pill${typeof run.executedExternalWrites === 'number' && run.executedExternalWrites > 0 ? ' is-error' : ''}`}>{run.executedExternalWrites === 0 ? '0 external writes executed' : typeof run.executedExternalWrites === 'number' && run.executedExternalWrites > 0 ? `${run.executedExternalWrites} external writes executed` : 'Write count unavailable'}</span></summary>
    <ol className="studio-timeline">{steps.map((step, index) => <li key={`${step.nodeId}-${index}`}><button type="button" className="studio-step-btn" aria-pressed={selected === step.nodeId} onClick={() => { setSelected(step.nodeId); onSelect(step.nodeId); }}>{step.nodeId} {step.status} {step.usedPinData && 'Pinned data'} {step.skippedWrite && 'Write skipped'}</button></li>)}</ol>
    {detail && <pre className="studio-pre mono">{JSON.stringify(detail.output ?? null, null, 2)}</pre>}
    {run.webhookResponse && <><h3>Webhook response</h3><pre className="studio-pre mono">{JSON.stringify(run.webhookResponse, null, 2)}</pre></>}
  </details>;
}
