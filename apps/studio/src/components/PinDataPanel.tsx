'use client';
import { Disclosure } from '@archwayai/ui/ui';
import { scanRawSecrets } from '@archwayai/flows-config';
import { Download } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { applyLocalPin } from '../lib/pin-sync';
import type { StudioDataSource, StudioFlow, StudioNode } from '../lib/types';

const MAX_UPLOAD_BLOB_BYTES = 5 * 1024 * 1024;
const VALID_BLOB_DIGEST_RE = /^(?:[0-9a-f]{64}|[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/;

function extractBlobRefInfo(value: unknown): { sha256: string; bytes: number; storageKey: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = (value as Record<string, unknown>).$blobRef;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const ref = raw as Record<string, unknown>;
  if (
    typeof ref.sha256 !== 'string' ||
    !VALID_BLOB_DIGEST_RE.test(ref.sha256) ||
    typeof ref.bytes !== 'number' ||
    !Number.isFinite(ref.bytes) ||
    typeof ref.storageKey !== 'string'
  ) {
    return null;
  }
  return { sha256: ref.sha256, bytes: ref.bytes, storageKey: ref.storageKey };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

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
  const [editing, setEditing] = useState(false);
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
        const current = latestFlowRef.current;
        if (current.slug !== startSlug) return;
        onChange(applyLocalPin(current, node.id, parsed));
      }
      if (
        mountedRef.current &&
        saveSeqRef.current === currentSaveSeq &&
        editSeqRef.current === seqAtSave &&
        latestFlowRef.current.slug === startSlug
      ) {
        dirtyRef.current = false;
        if (clear) setText('{}');
        setEditing(false);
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

  async function attachBlobFile(file: File) {
    if (disabled || saving || !dataSource.uploadBlob) return;
    if (file.size < 1 || file.size > MAX_UPLOAD_BLOB_BYTES) {
      setError(`File must be between 1 byte and ${formatByteSize(MAX_UPLOAD_BLOB_BYTES)}.`);
      return;
    }
    const seqAtSave = editSeqRef.current;
    const currentSaveSeq = ++saveSeqRef.current;
    const startSlug = latestFlowRef.current.slug;
    setSaving(true);
    setError('');
    try {
      const buffer = new Uint8Array(await file.arrayBuffer());
      const uploaded = await dataSource.uploadBlob(bytesToBase64(buffer));
      if (!mountedRef.current || saveSeqRef.current !== currentSaveSeq || latestFlowRef.current.slug !== startSlug) return;
      const envelope = uploaded.blobRef;
      if (onCommitPin) {
        await onCommitPin(node.id, envelope);
      } else {
        onChange(applyLocalPin(latestFlowRef.current, node.id, envelope));
      }
      if (
        mountedRef.current &&
        saveSeqRef.current === currentSaveSeq &&
        editSeqRef.current === seqAtSave &&
        latestFlowRef.current.slug === startSlug
      ) {
        dirtyRef.current = false;
        setText(JSON.stringify(envelope, null, 2));
        setError('');
      }
    } catch (reason) {
      if (
        mountedRef.current &&
        saveSeqRef.current === currentSaveSeq &&
        latestFlowRef.current.slug === startSlug
      ) {
        setError('The file could not be attached. The saved values are still in place.' + (reason instanceof Error ? ' ' + reason.message : ''));
      }
    } finally {
      if (mountedRef.current && saveSeqRef.current === currentSaveSeq) {
        setSaving(false);
      }
    }
  }

  const fileRef = useRef<HTMLInputElement>(null);
  const pinnedBlob = extractBlobRefInfo(flow.pinData?.[node.id]);
  const blobUrl = pinnedBlob && dataSource.blobDownloadUrl ? dataSource.blobDownloadUrl(pinnedBlob.sha256) : null;

  return (
    <section className="studio-inspector-section saved-data">
      <h3>Saved test data</h3>
      <p className="studio-help">Tests use these values until you remove them. Live runs never do.</p>
      {pinnedBlob && (
        <div className="studio-blob-pill">
          <span className="mono">
            Attachment ({formatByteSize(pinnedBlob.bytes)})
          </span>
          <Disclosure summary="File checksum"><code>{pinnedBlob.sha256}</code></Disclosure>
          {blobUrl && (
            <a className="studio-button" href={blobUrl} download={`${pinnedBlob.sha256}.blob`}>
              <Download size={13} aria-hidden="true" />
              <span>Download</span>
            </a>
          )}
        </div>
      )}
      <div hidden={editing} className={editing ? undefined : "studio-toolbar-group"}>
        <button type="button" className="studio-button" aria-expanded={editing} disabled={saving}
          onClick={() => setEditing(true)}>Edit values</button>
        {dataSource.uploadBlob && <button type="button" className="studio-button" disabled={disabled || saving}
          onClick={() => { setEditing(true); fileRef.current?.click(); }}>Attach a file</button>}
        <button type="button" className="studio-remove-pin"
          disabled={disabled || saving || !Object.hasOwn(flow.pinData ?? {}, node.id)}
          onClick={() => void save(true)}>Remove</button>
      </div>
      <div hidden={!editing} className="pin-editor">
      <Disclosure summary="For developers" open>
      <h4>Edit values</h4>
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
      </Disclosure>
        {dataSource.uploadBlob && (
          <label className={`studio-button${disabled || saving ? ' is-disabled' : ''}`}>
            <span>Attach a file</span>
            <input
              ref={fileRef}
              type="file"
              aria-label="Attach file blob"
              hidden
              disabled={disabled || saving}
              onChange={event => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) { setEditing(true); void attachBlobFile(file); }
              }}
            />
          </label>
        )}
      {dataSource.uploadBlob && <p className="studio-help">Files must be between 1 byte and 5 MiB.</p>}
      {error && (
        <p className="text-ds-danger text-[13px] leading-[18px]" role="alert">
          {error}
        </p>
      )}
        <button
          type="button"
          className="studio-remove-pin"
          disabled={disabled || saving || !Object.hasOwn(flow.pinData ?? {}, node.id)}
          onClick={() => void save(true)}
        >
          Remove saved data
        </button>
      <div className="studio-inspector-footer">
        <button type="button" className="studio-button" disabled={saving} onClick={() => {
          editSeqRef.current += 1;
          dirtyRef.current = false;
          setText(serialized);
          setEditing(false);
          setError('');
        }}>Cancel</button>
        <button type="button" className="studio-button studio-test-primary" disabled={disabled || saving} onClick={() => void save(false)}>
          Save test data
        </button>
      </div>
      </div>
    </section>
  );
}
