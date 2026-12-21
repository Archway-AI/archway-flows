'use client';
import { scanRawSecrets } from '@archwayai/flows-config';
import { useEffect, useRef, useState } from 'react';
import type { StudioDataSource, StudioFlow, StudioNode } from '../lib/types';

export function PinDataPanel({ flow, node, disabled, dataSource, onChange }: { flow: StudioFlow; node: StudioNode; disabled: boolean; dataSource: StudioDataSource; onChange: (flow: StudioFlow) => void }) {
  const [text, setText] = useState(() => JSON.stringify(flow.pinData?.[node.id] ?? {}, null, 2));
  const [error, setError] = useState('');
  const serialized = JSON.stringify(flow.pinData?.[node.id] ?? {}, null, 2);
  const lastPin = useRef({ nodeId: node.id, serialized });
  useEffect(() => {
    if (lastPin.current.nodeId !== node.id || lastPin.current.serialized !== serialized) {
      lastPin.current = { nodeId: node.id, serialized }; setText(serialized); setError('');
    }
  }, [node.id, serialized]);
  async function save(clear: boolean) {
    if (disabled) return;
    try {
      const parsed: unknown = clear ? null : JSON.parse(text);
      if (!clear && parsed === null) throw new Error('Use Clear to remove fixture data.');
      if (!clear && scanRawSecrets(parsed).length) throw new Error('Raw secrets are forbidden in fixture data.');
      const pinData = { ...flow.pinData };
      if (clear) delete pinData[node.id]; else pinData[node.id] = parsed;
      await dataSource.setPinData?.(flow.slug, node.id, parsed);
      onChange({ ...flow, pinData }); setError('');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to save fixture'); }
  }
  return <section className="studio-inspector-section"><h3>Pin data</h3><p className="studio-help">Use JSON as a fixture during simulation.</p>
    <textarea aria-label="Pinned JSON" className="studio-input mono" rows={6} disabled={disabled} value={text} onChange={event => setText(event.target.value)} />
    {error && <p className="studio-error" role="alert">{error}</p>}
    <div className="studio-toolbar-group"><button type="button" className="studio-button" disabled={disabled} onClick={() => void save(false)}>Save fixture</button><button type="button" className="studio-button" disabled={disabled || !Object.hasOwn(flow.pinData ?? {}, node.id)} onClick={() => void save(true)}>Clear</button></div>
  </section>;
}
