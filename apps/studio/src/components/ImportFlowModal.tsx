'use client';

import type { OpenApiAuthKind } from '@archwayai/flows-extensions/openapi-pack';
import { AlertCircle, CheckCircle2, Copy, Download, FileUp, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  commitImportedStudioFlow,
  formatConnectPackJson,
  MAX_IMPORT_FILE_BYTES,
  previewStudioImport,
  type StudioImportTab,
} from '../lib/import-flow';
import { isSlugConflictError } from '../lib/overview';
import { handleTablistKeyDown } from '../lib/tabs';
import type { StudioDataSource, StudioFlow } from '../lib/types';

const IMPORT_TABS: readonly StudioImportTab[] = ['n8n', 'shopify', 'openapi'];

const TAB_LABELS: Readonly<Record<StudioImportTab, string>> = {
  n8n: 'n8n (v1/v2)',
  shopify: 'Shopify Flow',
  openapi: 'OpenAPI Connect Pack',
};

const TAB_PLACEHOLDERS: Readonly<Record<StudioImportTab, string>> = {
  n8n: '{"name": "Order Escalation", "nodes": [...], "connections": {...}}',
  shopify: '{"name": "Tag High Value Orders", "steps": [...]}',
  openapi: 'openapi: 3.1.0\ninfo:\n  title: Billing API\n  version: 1.0.0\npaths:\n  /invoices:\n    get:\n      operationId: listInvoices',
};

export interface ImportFlowModalProps {
  open: boolean;
  dataSource: StudioDataSource;
  initialTab?: StudioImportTab;
  onClose: () => void;
  onImportedFlow: (flow: StudioFlow) => void;
}

export function ImportFlowModal({
  open,
  dataSource,
  initialTab = 'n8n',
  onClose,
  onImportedFlow,
}: ImportFlowModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [tab, setTab] = useState<StudioImportTab>(initialTab);
  const [rawText, setRawText] = useState('');
  const [rawBytes, setRawBytes] = useState<Uint8Array | undefined>(undefined);
  const [fileName, setFileName] = useState('');
  const [fileError, setFileError] = useState('');
  const [slugOverride, setSlugOverride] = useState('');
  const [prefixOverride, setPrefixOverride] = useState('');
  const [authKindOverride, setAuthKindOverride] = useState<OpenApiAuthKind | ''>('');
  const [dragActive, setDragActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [commitError, setCommitError] = useState('');
  const [copyNotice, setCopyNotice] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const fileLoadSeqRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setRawText('');
    setRawBytes(undefined);
    setFileName('');
    setFileError('');
    setSlugOverride('');
    setPrefixOverride('');
    setAuthKindOverride('');
    setCommitError('');
    setCopyNotice('');
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!busyRef.current) onCloseRef.current();
        return;
      }
      if (event.key === 'Tab') {
        const focusable = [
          ...(dialogRef.current?.querySelectorAll<HTMLElement>(
            'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ) ?? []),
        ];
        if (!focusable.length) {
          event.preventDefault();
          return;
        }
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        if (event.shiftKey && (document.activeElement === first || !dialogRef.current?.contains(document.activeElement))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !dialogRef.current?.contains(document.activeElement))) {
          event.preventDefault();
          first.focus();
        }
      }
    }

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previouslyFocused?.focus();
    };
  }, [open]);

  const preview = useMemo(() => {
    if (!rawText.trim()) return null;
    return previewStudioImport({
      tab,
      rawText,
      ...(rawBytes ? { rawBytes } : {}),
      ...(slugOverride.trim() ? { slug: slugOverride.trim() } : {}),
      ...(prefixOverride.trim() ? { prefix: prefixOverride.trim() } : {}),
      ...(authKindOverride ? { authKind: authKindOverride } : {}),
    });
  }, [tab, rawText, rawBytes, slugOverride, prefixOverride, authKindOverride]);

  if (!open) return null;

  async function loadFile(file: File | undefined) {
    if (!file) return;
    const seq = ++fileLoadSeqRef.current;
    setFileError('');
    setCommitError('');
    setCopyNotice('');
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      setFileName(file.name);
      setRawText('');
      setRawBytes(undefined);
      setFileError(`File "${file.name}" exceeds the 1 MiB import limit.`);
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (fileLoadSeqRef.current !== seq) return;
      setFileName(file.name);
      setRawBytes(bytes);
      setRawText(new TextDecoder().decode(bytes));
    } catch {
      if (fileLoadSeqRef.current !== seq) return;
      setFileError(`Unable to read "${file.name}".`);
    }
  }

  async function handleCreateWorkflow() {
    if (
      busy ||
      fileError ||
      !preview ||
      preview.kind !== 'flow' ||
      !preview.ok ||
      !preview.definition
    ) {
      return;
    }
    setBusy(true);
    setCommitError('');
    const explicitSlug = slugOverride.trim();
    try {
      const saved = await commitImportedStudioFlow(
        dataSource,
        preview.definition,
        explicitSlug || undefined,
      );
      onImportedFlow(saved);
      onClose();
    } catch (reason) {
      setCommitError(
        isSlugConflictError(reason) && explicitSlug
          ? `Flow slug "${explicitSlug}" already exists.`
          : reason instanceof Error
            ? reason.message
            : 'Unable to import workflow.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyPack() {
    if (!preview || preview.kind !== 'openapi' || !preview.ok || !preview.pack) return;
    setCopyNotice('');
    setCommitError('');
    try {
      await navigator.clipboard.writeText(formatConnectPackJson(preview.pack));
      setCopyNotice('Copied Connect pack JSON to clipboard.');
    } catch {
      setCopyNotice('');
      setCommitError('Clipboard access is unavailable in this browser context.');
    }
  }

  function handleDownloadPack() {
    if (!preview || preview.kind !== 'openapi' || !preview.ok || !preview.pack) return;
    const json = formatConnectPackJson(preview.pack);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${preview.pack.slug}-connect-pack.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const canCreateWorkflow = Boolean(
    !busy &&
      !fileError &&
      preview &&
      preview.kind === 'flow' &&
      preview.ok &&
      preview.definition,
  );
  const canExportPack = Boolean(
    !fileError && preview && preview.kind === 'openapi' && preview.ok && preview.pack,
  );

  return (
    <div
      className="studio-modal-backdrop nokey"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="studio-import-modal-title"
        className="studio-modal is-wide"
      >
        <div className="studio-modal-header">
          <div>
            <h2 id="studio-import-modal-title">Import workflow or Connect pack</h2>
            <p className="studio-muted">
              Import n8n v1/v2 workflows, Shopify Flow exports, or OpenAPI 3.x Connect packs. Raw credentials are stripped and invalid documents stay blocked.
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="studio-icon-button"
            aria-label="Close import modal"
            disabled={busy}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="studio-modal-body">
          <div
            className="studio-segmented"
            role="tablist"
            aria-label="Import source format"
            onKeyDown={event =>
              handleTablistKeyDown(event, IMPORT_TABS, tab, next => {
                setTab(next);
                setCommitError('');
                setCopyNotice('');
              })
            }
          >
            {IMPORT_TABS.map(entry => (
              <button
                key={entry}
                type="button"
                role="tab"
                id={`studio-import-tab-${entry}`}
                aria-controls={`studio-import-panel-${entry}`}
                aria-selected={tab === entry}
                tabIndex={tab === entry ? 0 : -1}
                className="studio-segment-btn"
                onClick={() => {
                  setTab(entry);
                  setCommitError('');
                  setCopyNotice('');
                }}
              >
                {TAB_LABELS[entry]}
              </button>
            ))}
          </div>

          <div
            role="tabpanel"
            id={`studio-import-panel-${tab}`}
            aria-labelledby={`studio-import-tab-${tab}`}
            className="studio-modal-fields"
          >
            <div
              className={`studio-dropzone${dragActive ? ' is-dragging' : ''}`}
              onDragOver={event => {
                event.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={event => {
                event.preventDefault();
                setDragActive(false);
                void loadFile(event.dataTransfer.files?.[0]);
              }}
            >
              <FileUp size={16} aria-hidden="true" />
              <span>
                {fileName
                  ? `Loaded ${fileName}`
                  : 'Drop a .json, .yaml, .yml, or .flow file (max 1 MiB)'}
              </span>
              <button
                type="button"
                className="studio-button"
                onClick={() => fileInputRef.current?.click()}
              >
                Choose file
              </button>
              <input
                ref={fileInputRef}
                type="file"
                className="studio-sr-only"
                accept=".json,.yaml,.yml,.flow,application/json,text/yaml,application/x-yaml"
                aria-label="Choose workflow or OpenAPI file"
                onChange={event => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  void loadFile(file);
                }}
              />
            </div>

            <div className="studio-filters">
              <input
                className="studio-input mono"
                aria-label="Optional slug override"
                placeholder={tab === 'openapi' ? 'Optional pack slug' : 'Optional workflow slug'}
                value={slugOverride}
                onChange={event => setSlugOverride(event.target.value)}
              />
              {tab === 'openapi' && (
                <>
                  <input
                    className="studio-input mono"
                    aria-label="Optional tool prefix"
                    placeholder="Optional tool prefix"
                    value={prefixOverride}
                    onChange={event => setPrefixOverride(event.target.value)}
                  />
                  <select
                    className="studio-input"
                    aria-label="Auth kind override"
                    value={authKindOverride}
                    onChange={event =>
                      setAuthKindOverride(event.target.value as OpenApiAuthKind | '')
                    }
                  >
                    <option value="">Auto-detect auth</option>
                    <option value="oauth2">OAuth 2.0</option>
                    <option value="api_key">API key</option>
                    <option value="connection_string">Connection string</option>
                    <option value="signed_webhook">Signed webhook</option>
                  </select>
                </>
              )}
            </div>

            <label className="studio-field">
              <span className="studio-field-label">
                {tab === 'openapi' ? 'OpenAPI 3.0 / 3.1 JSON or YAML' : `${TAB_LABELS[tab]} JSON`}
              </span>
              <textarea
                className="studio-textarea mono"
                rows={7}
                aria-label={`${TAB_LABELS[tab]} document`}
                placeholder={TAB_PLACEHOLDERS[tab]}
                value={rawText}
                onChange={event => {
                  fileLoadSeqRef.current += 1;
                  setFileError('');
                  setCommitError('');
                  setCopyNotice('');
                  setRawBytes(undefined);
                  setRawText(event.target.value);
                }}
              />
            </label>

            {fileError && (
              <p className="studio-error" role="alert">
                {fileError}
              </p>
            )}

            {preview && (
              <div className="studio-import-preview">
                <div className="studio-field-heading">
                  <span
                    className={`studio-validation-pill${preview.ok ? ' is-ok' : ' is-error'}`}
                  >
                    {preview.ok ? (
                      <CheckCircle2 size={14} aria-hidden="true" />
                    ) : (
                      <AlertCircle size={14} aria-hidden="true" />
                    )}
                    <span>{preview.ok ? 'Ready to import' : 'Blocked'}</span>
                  </span>
                  {preview.kind === 'flow' && preview.sourceName && (
                    <strong className="mono">{preview.sourceName}</strong>
                  )}
                  {preview.kind === 'openapi' && preview.title && (
                    <strong className="mono">
                      {preview.title} (OpenAPI {preview.specVersion})
                    </strong>
                  )}
                </div>

                {preview.kind === 'flow' && (
                  <div className="studio-test-meta">
                    <span className="studio-test-chip mono">{preview.nodeCount} nodes</span>
                    <span className="studio-test-chip mono">{preview.mappedNodes} mapped</span>
                    <span className="studio-test-chip mono">{preview.fallbackNodes} placeholder</span>
                    <span className="studio-test-chip mono">
                      {preview.strippedCredentials} credentials stripped
                    </span>
                  </div>
                )}

                {preview.kind === 'openapi' && preview.ok && (
                  <>
                    <div className="studio-test-meta">
                      <span className="studio-test-chip mono">{preview.generatedTools} tools</span>
                      <span className="studio-test-chip mono">{preview.readToolCount} read</span>
                      <span className="studio-test-chip mono">{preview.writeToolCount} write</span>
                      {preview.skippedCount > 0 && (
                        <span className="studio-test-chip mono">{preview.skippedCount} skipped</span>
                      )}
                      {preview.authKind && (
                        <span className="studio-test-chip mono">auth: {preview.authKind}</span>
                      )}
                    </div>
                    {preview.packDigest && (
                      <p className="studio-hash mono">Pack digest: {preview.packDigest}</p>
                    )}
                    <div className="studio-openapi-tools">
                      {preview.tools.slice(0, 24).map(tool => (
                        <div key={tool.name} className="studio-openapi-tool-row">
                          <span className="mono">
                            <strong>{tool.name}</strong>
                          </span>
                          <span className="studio-muted mono">
                            {tool.method} {tool.path}
                          </span>
                          <span
                            className={`studio-diff-badge${tool.access === 'read' ? ' is-unchanged' : ' is-output_changed'}`}
                          >
                            {tool.access === 'read' ? 'Read' : 'Write'}
                          </span>
                          <span className="studio-hash mono" title={tool.schemaHash}>
                            {tool.schemaHash.slice(0, 12)}
                          </span>
                        </div>
                      ))}
                      {preview.tools.length > 24 && (
                        <p className="studio-muted">
                          Showing 24 of {preview.tools.length} generated tools.
                        </p>
                      )}
                    </div>
                  </>
                )}

                {preview.errors.length > 0 && (
                  <div className="studio-error" role="alert">
                    <strong>Blocking issues ({preview.errors.length})</strong>
                    <ul className="studio-issue-list">
                      {preview.errors.slice(0, 10).map((issue, idx) => (
                        <li key={`${issue.code}-${idx}`}>
                          <code className="mono">{issue.code}</code>: {issue.message}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {preview.warnings.length > 0 && (
                  <div className="studio-import-warnings">
                    <span className="studio-field-label">
                      Warnings ({preview.warnings.length})
                    </span>
                    <ul className="studio-issue-list">
                      {preview.warnings.slice(0, 10).map((warning, idx) => (
                        <li key={`${warning.code}-${idx}`} className="studio-muted">
                          <code className="mono">{warning.code}</code>: {warning.message}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {commitError && (
              <p className="studio-error" role="alert">
                {commitError}
              </p>
            )}

            {copyNotice && (
              <p className="studio-notice" role="status">
                {copyNotice}
              </p>
            )}
          </div>
        </div>

        <div className="studio-modal-footer">
          <button type="button" className="studio-button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <div className="studio-toolbar-group">
            {tab === 'openapi' ? (
              <>
                <button
                  type="button"
                  className="studio-button"
                  disabled={!canExportPack}
                  onClick={() => void handleCopyPack()}
                >
                  <Copy size={14} aria-hidden="true" />
                  <span>Copy pack JSON</span>
                </button>
                <button
                  type="button"
                  className="studio-button studio-primary"
                  disabled={!canExportPack}
                  onClick={handleDownloadPack}
                >
                  <Download size={14} aria-hidden="true" />
                  <span>Download pack JSON</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                className="studio-button studio-primary"
                disabled={!canCreateWorkflow}
                onClick={() => void handleCreateWorkflow()}
              >
                <FileUp size={14} aria-hidden="true" />
                <span>{busy ? 'Creating…' : 'Create workflow'}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
