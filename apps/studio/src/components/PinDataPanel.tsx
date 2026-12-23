'use client';
import { scanRawSecrets } from '@archwayai/flows-config';
import { useEffect, useRef, useState } from 'react';
import type { StudioDataSource, StudioFlow, StudioNode } from '../lib/types';

export function PinDataPanel({
  flow,
  node,
  disabled,
  dataSource,
  onChange,
  onCommitPin,
}: {
  flow: StudioFlow;
  node: StudioNode;
  disabled: boolean;
  dataSource: StudioDataSource;
  onChange: (flow: StudioFlow) => void;
  onCommitPin?: (nodeId: string, payload: unknown | null) => Promise<void>;
}) {
  const [text, setText] = useState(() => JSON.stringify(flow.pinData?.[node.id] ?? {}, null, 2));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const latestFlowRef = useRef(flow);
  latestFlowRef.current = flow;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const serialized = JSON.stringify(flow.pinData?.[node.id] ?? {}, null, 2);
  const lastPin = useRef({ slug: flow.slug, nodeId: node.id, serialized });
  const editSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const dirtyRef = useRef(false);
  useEffect(() => {
    if (lastPin.current.slug !== flow.slug || lastPin.current.nodeId !== node.id) {
      lastPin.current = { slug: flow.slug, nodeId: node.id, serialized };
      dirtyRef.current = false;
      editSeqRef.current += 1;
      saveSeqRef.current += 1;
      setSaving(false);
      setText(serialized);
      setError('');
      return;
    }
    if (lastPin.current.serialized !== serialized) {
      lastPin.current = { slug: flow.slug, nodeId: node.id, serialized };
      if (!dirtyRef.current) {
        setText(serialized);
        setError('');
      }
    }
  }, [flow.slug, node.id, serialized]);

  async function save(clear: boolean) {
    if (disabled || saving) return;
    const seqAtSave = editSeqRef.current;
    const currentSaveSeq = ++saveSeqRef.current;
    const startSlug = latestFlowRef.current.slug;
    setSaving(true);
    try {
      const parsed: unknown = clear ? null : JSON.parse(text);
      if (!clear && parsed === null) throw new Error('Use Clear to remove fixture data.');
      if (!clear && scanRawSecrets(parsed).length) throw new Error('Raw secrets are forbidden in fixture data.');
      if (onCommitPin) {
        await onCommitPin(node.id, parsed);
      } else {
        await dataSource.setPinData?.(startSlug, node.id, parsed);
        if (!mountedRef.current || saveSeqRef.current !== currentSaveSeq) return;
        const current = latestFlowRef.current;
        if (current.slug !== startSlug) return;
        const pinData = { ...current.pinData };
        if (clear) delete pinData[node.id];
        else Object.defineProperty(pinData, node.id, { value: structuredClone(parsed), enumerable: true, writable: true, configurable: true });
        onChange({ ...current, pinData });
      }
      if (
        mountedRef.current &&
        saveSeqRef.current === currentSaveSeq &&
        editSeqRef.current === seqAtSave &&
        latestFlowRef.current.slug === startSlug
      ) {
        dirtyRef.current = false;
        if (clear) setText('{}');
        setError('');
      }
    } catch (reason) {
      if (
        mountedRef.current &&
        saveSeqRef.current === currentSaveSeq &&
        editSeqRef.current === seqAtSave &&
        latestFlowRef.current.slug === startSlug
      ) {
        setError(reason instanceof Error ? reason.message : 'Unable to save fixture');
      }
    } finally {
      if (mountedRef.current && saveSeqRef.current === currentSaveSeq) {
        setSaving(false);
      }
    }
  }

  return (
    <section className="studio-inspector-section">
      <h3>Pin data</h3>
      <p className="studio-help">Use JSON as a fixture during simulation.</p>
      <textarea
        aria-label="Pinned JSON"
        className="studio-input mono"
        rows={6}
        disabled={disabled}
        value={text}
        onChange={event => {
          editSeqRef.current += 1;
          dirtyRef.current = true;
          setText(event.target.value);
        }}
      />
      {error && (
        <p className="studio-error" role="alert">
          {error}
        </p>
      )}
      <div className="studio-toolbar-group">
        <button type="button" className="studio-button" disabled={disabled || saving} onClick={() => void save(false)}>
          Save fixture
        </button>
        <button
          type="button"
          className="studio-button"
          disabled={disabled || saving || !Object.hasOwn(flow.pinData ?? {}, node.id)}
          onClick={() => void save(true)}
        >
          Clear
        </button>
      </div>
    </section>
  );
}
