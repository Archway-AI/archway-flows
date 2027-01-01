'use client';

import {
  AlertTriangle,
  ArrowRight,
  Check,
  Copy,
  Download,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import Link from 'next/link';
import {
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import {
  MAX_PLAYGROUND_DECODED_SOURCE_BYTES,
  MAX_PLAYGROUND_TRIGGER_BYTES,
  PLAYGROUND_SAMPLES,
  type PlaygroundEvaluationResponse,
  type PlaygroundFormat,
  type PlaygroundNodeRole,
  type PlaygroundProvenanceKind,
  type PlaygroundSample,
} from '../lib/playground-samples';
import '../playground.css';
import { PublicBrandHeader } from './PublicBrandHeader';

export interface MigrationPlaygroundProps {
  readonly initialSampleId?: string;
  readonly initialResult?: PlaygroundEvaluationResponse | null;
  readonly evaluateUrl?: string;
}

type ResultTab = 'graph' | 'trace' | 'checklist' | 'export';

type StagedFileState =
  | {
      readonly fileId: number;
      readonly filename: string;
      readonly byteLength: number;
      readonly isBinary: boolean;
      readonly submissionState: 'reading';
      readonly sourceText: null;
      readonly sourceBase64: null;
    }
  | {
      readonly fileId: number;
      readonly filename: string;
      readonly byteLength: number;
      readonly isBinary: false;
      readonly submissionState: 'staged' | 'submitting' | 'submitted' | 'error';
      readonly sourceText: string;
      readonly sourceBase64: null;
    }
  | {
      readonly fileId: number;
      readonly filename: string;
      readonly byteLength: number;
      readonly isBinary: true;
      readonly submissionState: 'staged' | 'submitting' | 'submitted' | 'error';
      readonly sourceText: null;
      readonly sourceBase64: string;
    };

const UTF8_ENCODER = new TextEncoder();

const ROLE_LABELS: Readonly<Record<PlaygroundNodeRole, string>> = {
  trigger: 'Trigger',
  refresh: 'Refresh',
  check: 'Check',
  wait: 'Wait',
  approval: 'Approval',
  action: 'Action',
  code: 'Code',
  done: 'Done',
};

const PROVENANCE_LABELS: Readonly<Record<PlaygroundProvenanceKind, string>> = {
  executed: 'Executed',
  simulated: 'Simulated',
  pinned: 'Pinned',
  suppressed: 'Suppressed',
  skipped: 'Skipped',
};

const PROVENANCE_TONE: Readonly<Record<PlaygroundProvenanceKind, 'ok' | 'info' | 'warn' | 'muted'>> = {
  executed: 'ok',
  simulated: 'info',
  pinned: 'info',
  suppressed: 'warn',
  skipped: 'muted',
};

function utf8Bytes(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function formatKiB(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function formatOutputPreview(output: unknown): string {
  try {
    const serialized = JSON.stringify(output, null, 2);
    if (!serialized) return '';
    return serialized.length > 1200 ? `${serialized.slice(0, 1200)}\n…` : serialized;
  } catch {
    return String(output);
  }
}

export function MigrationPlayground({
  initialSampleId = PLAYGROUND_SAMPLES[0]!.id,
  initialResult = null,
  evaluateUrl = '/api/playground/evaluate',
}: MigrationPlaygroundProps) {
  const defaultSample =
    PLAYGROUND_SAMPLES.find(sample => sample.id === initialSampleId) ?? PLAYGROUND_SAMPLES[0]!;

  const [selectedSampleId, setSelectedSampleId] = useState<string | null>(defaultSample.id);
  const [format, setFormat] = useState<PlaygroundFormat>('auto');
  const [source, setSource] = useState<string>(defaultSample.source);
  const [stagedFile, setStagedFile] = useState<StagedFileState | null>(null);
  const [binaryUpload, setBinaryUpload] = useState<{
    readonly filename: string;
    readonly base64: string;
    readonly byteLength: number;
  } | null>(null);
  const [triggerInputJson, setTriggerInputJson] = useState<string>(defaultSample.triggerInputJson);
  const [ignorePins, setIgnorePins] = useState<boolean>(false);
  const [dragging, setDragging] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [result, setResult] = useState<PlaygroundEvaluationResponse | null>(initialResult);
  const [activeTab, setActiveTab] = useState<ResultTab>('graph');
  const [copiedState, setCopiedState] = useState<'cli' | 'json' | 'trigger' | null>(null);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const requestSeqRef = useRef(0);
  const fileIdSeqRef = useRef(0);
  const activeFileIdRef = useRef<number | null>(null);
  const readingFileIdRef = useRef<number | null>(null);
  const formatSelectId = useId();
  const sourceTextareaId = useId();
  const triggerTextareaId = useId();
  const fileInputId = useId();

  const isReadingFile = stagedFile?.submissionState === 'reading';
  const sourceBytes = isReadingFile
    ? stagedFile.byteLength
    : binaryUpload
      ? binaryUpload.byteLength
      : utf8Bytes(source);
  const triggerBytes = utf8Bytes(triggerInputJson);
  const overSourceCap = sourceBytes > MAX_PLAYGROUND_DECODED_SOURCE_BYTES;
  const overTriggerCap = triggerBytes > MAX_PLAYGROUND_TRIGGER_BYTES;
  const overPayloadCap = overSourceCap || overTriggerCap;

  async function runEvaluation(overrides?: {
    readonly format?: PlaygroundFormat;
    readonly source?: string;
    readonly sourceBase64?: string | null;
    readonly triggerInputJson?: string;
    readonly ignorePins?: boolean;
  }): Promise<void> {
    const isExplicitSourceOverride = overrides?.source !== undefined;
    if (
      !isExplicitSourceOverride &&
      (stagedFile?.submissionState === 'reading' || readingFileIdRef.current !== null)
    ) {
      return;
    }

    const submittedFile =
      !isExplicitSourceOverride && stagedFile !== null && stagedFile.submissionState !== 'reading'
        ? stagedFile
        : null;
    const nextFormat = overrides?.format ?? format;
    const nextSource =
      overrides?.source ?? (submittedFile && !submittedFile.isBinary ? submittedFile.sourceText : source);
    const nextBase64 =
      overrides?.sourceBase64 !== undefined
        ? overrides.sourceBase64
        : submittedFile !== null
          ? submittedFile.sourceBase64
          : binaryUpload?.base64 ?? null;
    const nextTrigger = overrides?.triggerInputJson ?? triggerInputJson;
    const nextIgnorePins = overrides?.ignorePins ?? ignorePins;

    const submittedFileId = submittedFile?.fileId ?? null;
    const seq = ++requestSeqRef.current;
    setLoading(true);
    if (submittedFile !== null && submittedFileId !== null) {
      setStagedFile(prev =>
        prev && prev.fileId === submittedFileId && prev.submissionState !== 'reading'
          ? { ...prev, submissionState: 'submitting' }
          : prev,
      );
      setUploadNotice(`Submitting ${submittedFile.filename} to /api/playground/evaluate...`);
    }
    try {
      const payload: Record<string, unknown> = {
        format: nextFormat,
        ignorePins: nextIgnorePins,
        ...(nextBase64 ? { sourceBase64: nextBase64 } : { source: nextSource }),
        ...(nextTrigger.trim() ? { triggerInputJson: nextTrigger } : {}),
      };
      const response = await fetch(evaluateUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      let data: PlaygroundEvaluationResponse | null = null;
      try {
        data = (await response.json()) as PlaygroundEvaluationResponse;
      } catch {
        data = {
          ok: false,
          errorCode: 'INVALID_REQUEST',
          error: `Evaluation failed with HTTP ${response.status}.`,
          executedExternalWrites: 0,
          liveProviderVerified: false,
          secretFindings: [],
        };
      }
      if (seq !== requestSeqRef.current) return;
      if (submittedFileId !== null && activeFileIdRef.current !== submittedFileId) return;
      setResult(data);
      if (submittedFile !== null && submittedFileId !== null) {
        const nextSubmissionState = data.ok ? 'submitted' : 'error';
        setStagedFile(prev =>
          prev && prev.fileId === submittedFileId && prev.submissionState !== 'reading'
            ? { ...prev, submissionState: nextSubmissionState }
            : prev,
        );
        setUploadNotice(
          data.ok
            ? `Submitted ${submittedFile.filename} (${formatKiB(submittedFile.byteLength)} decoded) to /api/playground/evaluate (stateless, no database storage).`
            : `Submission of ${submittedFile.filename} to /api/playground/evaluate returned an error (stateless, no database storage).`,
        );
      }
    } catch {
      if (seq !== requestSeqRef.current) return;
      if (submittedFileId !== null && activeFileIdRef.current !== submittedFileId) return;
      if (submittedFile !== null && submittedFileId !== null) {
        setStagedFile(prev =>
          prev && prev.fileId === submittedFileId && prev.submissionState !== 'reading'
            ? { ...prev, submissionState: 'error' }
            : prev,
        );
        setUploadNotice(
          `Submission of ${submittedFile.filename} to /api/playground/evaluate failed. Retry in a moment.`,
        );
      }
      setResult({
        ok: false,
        errorCode: 'INVALID_REQUEST',
        error: 'Unable to reach the playground evaluator. Retry in a moment.',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      });
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }

  function handleSelectSample(sample: PlaygroundSample): void {
    requestSeqRef.current += 1;
    activeFileIdRef.current = null;
    readingFileIdRef.current = null;
    setSelectedSampleId(sample.id);
    setFormat('auto');
    setSource(sample.source);
    setStagedFile(null);
    setBinaryUpload(null);
    setUploadNotice(null);
    setTriggerInputJson(sample.triggerInputJson);
    void runEvaluation({
      format: 'auto',
      source: sample.source,
      sourceBase64: null,
      triggerInputJson: sample.triggerInputJson,
      ignorePins,
    });
  }

  async function ingestFile(file: File): Promise<void> {
    const ingestSeq = ++requestSeqRef.current;
    setLoading(false);
    setSelectedSampleId(null);

    if (file.size > MAX_PLAYGROUND_DECODED_SOURCE_BYTES) {
      activeFileIdRef.current = null;
      readingFileIdRef.current = null;
      setStagedFile(null);
      setBinaryUpload(null);
      setSource('');
      setUploadNotice(
        `${file.name} is ${formatKiB(file.size)}, which exceeds the 512 KiB decoded source limit.`,
      );
      setResult({
        ok: false,
        errorCode: 'PAYLOAD_TOO_LARGE',
        error: `Selected file "${file.name}" exceeds the 512 KiB decoded source playground limit.`,
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      });
      return;
    }

    const fileId = ++fileIdSeqRef.current;
    activeFileIdRef.current = fileId;
    readingFileIdRef.current = fileId;
    setBinaryUpload(null);
    setSource('');
    setStagedFile({
      fileId,
      filename: file.name,
      byteLength: file.size,
      isBinary: false,
      submissionState: 'reading',
      sourceText: null,
      sourceBase64: null,
    });
    setUploadNotice(`Reading ${file.name} (${formatKiB(file.size)}) locally...`);

    let buffer: ArrayBuffer;
    try {
      buffer = await file.arrayBuffer();
    } catch {
      if (ingestSeq !== requestSeqRef.current || activeFileIdRef.current !== fileId) return;
      if (readingFileIdRef.current === fileId) readingFileIdRef.current = null;
      activeFileIdRef.current = null;
      setStagedFile(null);
      setUploadNotice(`Unable to read ${file.name}. Select the file again to retry.`);
      setResult({
        ok: false,
        errorCode: 'INVALID_REQUEST',
        error: `Unable to read selected file "${file.name}".`,
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      });
      return;
    }

    if (ingestSeq !== requestSeqRef.current || activeFileIdRef.current !== fileId) return;
    if (readingFileIdRef.current === fileId) readingFileIdRef.current = null;
    const bytes = new Uint8Array(buffer);

    // Stage locally without auto-submitting; submission happens only on explicit Import & Simulate click.
    try {
      const decodedText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      setBinaryUpload(null);
      setSource(decodedText);
      setStagedFile({
        fileId,
        filename: file.name,
        byteLength: bytes.byteLength,
        isBinary: false,
        submissionState: 'staged',
        sourceText: decodedText,
        sourceBase64: null,
      });
      setUploadNotice(
        `Staged ${file.name} (${formatKiB(bytes.byteLength)} decoded) locally. Review the server-side notice and click Import & Simulate to evaluate.`,
      );
    } catch {
      const base64 = bytesToBase64(bytes);
      setFormat('shopify_flow');
      setBinaryUpload({ filename: file.name, base64, byteLength: bytes.byteLength });
      setSource(`[Staged binary .flow file: ${file.name}, ${formatKiB(bytes.byteLength)} decoded]`);
      setStagedFile({
        fileId,
        filename: file.name,
        byteLength: bytes.byteLength,
        isBinary: true,
        submissionState: 'staged',
        sourceText: null,
        sourceBase64: base64,
      });
      setUploadNotice(
        `Staged binary Shopify .flow export ${file.name} (${formatKiB(bytes.byteLength)} decoded) locally. Click Import & Simulate to evaluate.`,
      );
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>): void {
    const file = event.target.files?.[0];
    if (file) {
      void ingestFile(file);
    }
    event.target.value = '';
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) {
      void ingestFile(file);
    }
  }

  function downloadTextFile(filename: string, contents: string): void {
    const blob = new Blob([contents], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function handleDownloadJson(): void {
    if (!result || !result.ok) return;
    downloadTextFile(result.exportFilename, result.definitionJson);
  }

  function handleDownloadTrigger(): void {
    if (!result || !result.ok || !result.triggerFixtureJson) return;
    downloadTextFile(result.exportTriggerFilename ?? 'trigger.json', result.triggerFixtureJson);
  }

  async function handleCopy(kind: 'cli' | 'json' | 'trigger', text: string): Promise<void> {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedState(kind);
      window.setTimeout(() => {
        setCopiedState(prev => (prev === kind ? null : prev));
      }, 2000);
    } catch {
      setCopiedState(null);
    }
  }

  const assessmentStatusTone =
    result && result.ok
      ? result.assessment.status === 'blocked'
        ? 'danger'
        : result.assessment.status === 'needs_review'
          ? 'warn'
          : 'ok'
      : 'danger';

  const nodeTitleById = new Map<string, string>(
    result && result.ok ? result.graph.nodes.map(node => [node.id, node.title]) : [],
  );

  return (
    <div className="pg-shell">
      <header className="pg-header">
        <div className="pg-header-left">
          <PublicBrandHeader brand={{ name: 'Archway Flows · Migration Playground' }} />
        </div>
        <div className="pg-header-right">
          <span className="pg-pill" data-tone="ok">
            <ShieldCheck size={14} aria-hidden="true" />
            0 external writes
          </span>
          <span className="pg-pill" data-tone="muted">
            No login · No database
          </span>
          <Link href="/" className="pg-header-link">
            Open Studio
          </Link>
        </div>
      </header>

      <section className="pg-intro">
        <h1 className="pg-intro-title">Shopify Flow &amp; n8n Migration Playground</h1>
        <p className="pg-intro-copy">
          Stage or paste a Shopify <code>.flow</code> export or n8n <code>.json</code> workflow to
          translate it into a hash-pinned Archway Flow, inspect automatic post-wait{' '}
          <code>refresh_entity</code> steps and manual-review blockers, and run a stateless
          zero-write dry-run simulation on this Studio server.
        </p>
      </section>

      <main className="pg-main">
        <section className="pg-panel" aria-label="Workflow input">
          <div>
            <p className="pg-section-label">1. Try a sample workflow</p>
          </div>

          <div className="pg-samples-grid" role="group" aria-label="Sample workflows">
            {PLAYGROUND_SAMPLES.map(sample => {
              const pressed = selectedSampleId === sample.id;
              return (
                <button
                  key={sample.id}
                  type="button"
                  className="pg-sample-pill"
                  aria-pressed={pressed}
                  onClick={() => handleSelectSample(sample)}
                >
                  <span className="pg-sample-top">
                    <span className="pg-sample-name">{sample.shortLabel}</span>
                    <span className="pg-sample-tag">{sample.badge}</span>
                  </span>
                  <span className="pg-sample-hint">{sample.highlight}</span>
                </button>
              );
            })}
          </div>

          <div className="pg-field">
            <label htmlFor={formatSelectId}>Source format</label>
            <select
              id={formatSelectId}
              className="pg-select"
              value={format}
              onChange={event => setFormat(event.target.value as PlaygroundFormat)}
            >
              <option value="auto">Auto-detect (.flow or n8n .json)</option>
              <option value="shopify_flow">Shopify Flow (.flow)</option>
              <option value="n8n">n8n workflow (.json)</option>
            </select>
          </div>

          <div className="pg-callout" data-tone="info" data-privacy-disclosure="true">
            <p className="pg-callout-title">Stateless server-side evaluation notice</p>
            <p className="pg-muted">
              Selecting or dropping a file stages it locally without uploading. Clicking{' '}
              <strong>Import &amp; Simulate</strong> sends your workflow and trigger JSON to this
              Studio instance’s <code>/api/playground/evaluate</code> endpoint for stateless
              validation and simulation with no database storage (<code>Cache-Control: no-store</code>
              ), fail-closed secret rejection, and custom JavaScript <code>code</code> execution
              disabled in public mode.
            </p>
          </div>

          <div
            className="pg-dropzone"
            data-dragging={dragging ? 'true' : 'false'}
            onDragOver={event => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
          >
            <div className="pg-dropzone-text">
              <span className="pg-dropzone-title">Stage a .flow or .json export</span>
              <span className="pg-dropzone-sub">
                {uploadNotice ??
                  'Supports checksum-prefixed Shopify .flow & n8n .json up to 512 KiB decoded (staged locally until you click Import & Simulate)'}
              </span>
            </div>
            <label htmlFor={fileInputId} className="pg-secondary-btn">
              <Upload size={14} aria-hidden="true" />
              Choose file
            </label>
            <input
              ref={fileInputRef}
              id={fileInputId}
              className="pg-file-input"
              type="file"
              accept=".flow,.json,application/json"
              onChange={handleFileChange}
            />
          </div>

          {stagedFile && (
            <div
              className="pg-callout"
              data-tone={stagedFile.submissionState === 'submitted' ? 'ok' : 'warn'}
              data-staged-file="true"
              data-submission-state={stagedFile.submissionState}
            >
              <p className="pg-callout-title">
                {stagedFile.submissionState === 'reading'
                  ? 'Reading file: '
                  : stagedFile.submissionState === 'submitted'
                    ? 'Evaluated file: '
                    : stagedFile.submissionState === 'submitting'
                      ? 'Submitting file: '
                      : stagedFile.submissionState === 'error'
                        ? 'File submission error: '
                        : 'Staged file: '}
                <code className="pg-mono">{stagedFile.filename}</code> (
                {formatKiB(stagedFile.byteLength)} decoded
                {stagedFile.isBinary ? ', binary .flow' : ''})
              </p>
              <p className="pg-muted">
                {stagedFile.submissionState === 'reading' && (
                  <>Reading file...</>
                )}
                {stagedFile.submissionState === 'staged' && (
                  <>
                    Not yet submitted. Click <strong>Import &amp; Simulate</strong> below to send this
                    file to <code>/api/playground/evaluate</code>.
                  </>
                )}
                {stagedFile.submissionState === 'submitting' && (
                  <>
                    Submitting to <code>/api/playground/evaluate</code>...
                  </>
                )}
                {stagedFile.submissionState === 'submitted' && (
                  <>
                    Submitted to <code>/api/playground/evaluate</code> (stateless, no database
                    storage).
                  </>
                )}
                {stagedFile.submissionState === 'error' && (
                  <>
                    Submission to <code>/api/playground/evaluate</code> did not succeed (stateless,
                    no database storage). Review the error details or click{ }
                    <strong>Import &amp; Simulate</strong> to retry.
                  </>
                )}
              </p>
            </div>
          )}

          <div className="pg-field">
            <div className="pg-field-header">
              <label htmlFor={sourceTextareaId}>Workflow source (.flow or .json)</label>
              <span className="pg-meta-counter" data-over={overSourceCap ? 'true' : 'false'}>
                {formatKiB(sourceBytes)} / 512 KiB
              </span>
            </div>
            <textarea
              id={sourceTextareaId}
              className="pg-textarea"
              spellCheck={false}
              value={source}
              onChange={event => {
                requestSeqRef.current += 1;
                activeFileIdRef.current = null;
                readingFileIdRef.current = null;
                setLoading(false);
                setSelectedSampleId(null);
                setStagedFile(null);
                setBinaryUpload(null);
                setUploadNotice(null);
                setSource(event.target.value);
              }}
              placeholder="Paste a Shopify Flow (.flow) or n8n (.json) workflow export..."
            />
          </div>

          <div className="pg-field">
            <div className="pg-field-header">
              <label htmlFor={triggerTextareaId}>Custom trigger JSON (optional)</label>
              <span className="pg-meta-counter" data-over={overTriggerCap ? 'true' : 'false'}>
                {formatKiB(triggerBytes)} / 128 KiB
              </span>
            </div>
            <textarea
              id={triggerTextareaId}
              className="pg-textarea pg-textarea-compact"
              spellCheck={false}
              value={triggerInputJson}
              onChange={event => setTriggerInputJson(event.target.value)}
              placeholder='{"payload": {"id": 9007199254740993, "total_price": "349.50"}}'
            />
          </div>

          <label className="pg-checkbox-row">
            <input
              type="checkbox"
              checked={ignorePins}
              onChange={event => setIgnorePins(event.target.checked)}
            />
            <span>Ignore static pins (force custom trigger input to drive every branch)</span>
          </label>

          <button
            type="button"
            className="pg-primary-btn"
            disabled={loading || isReadingFile || overPayloadCap}
            onClick={() => void runEvaluation()}
          >
            <Play size={15} aria-hidden="true" />
            {loading ? 'Evaluating…' : 'Import & Simulate (0 external writes)'}
          </button>
        </section>

        <section className="pg-results-col" aria-label="Migration and simulation results">
          {!result && (
            <div className="pg-banner">
              <p className="pg-muted">
                Choose a sample workflow or stage your own export, then press{' '}
                <strong>Import &amp; Simulate (0 external writes)</strong>.
              </p>
            </div>
          )}

          {result && !result.ok && (
            <div className="pg-banner" data-status="blocked" role="alert">
              <div className="pg-banner-head">
                <div className="pg-banner-title-group">
                  <span className="pg-pill" data-tone="danger">
                    <ShieldAlert size={14} aria-hidden="true" />
                    {result.errorCode === 'RAW_SECRET_DETECTED'
                      ? 'Raw secret blocked'
                      : result.errorCode === 'PAYLOAD_TOO_LARGE'
                        ? 'Payload exceeds 512 KiB'
                        : 'Evaluation failed'}
                  </span>
                </div>
                <div className="pg-pill-row">
                  <span className="pg-pill" data-tone="ok">
                    0 external writes performed
                  </span>
                  <span className="pg-pill" data-tone="muted">
                    Live provider: Not verified
                  </span>
                </div>
              </div>
              <p className="pg-callout-title">{result.error}</p>
              {result.secretFindings.length > 0 && (
                <div className="pg-callout" data-tone="danger">
                  <p className="pg-callout-title">
                    Secret scan findings ({result.secretFindings.length}) — values withheld
                  </p>
                  <ul className="pg-callout-list">
                    {result.secretFindings.map((finding, index) => (
                      <li key={`${finding.path}-${index}`}>
                        <code className="pg-mono">{finding.path}</code>: {finding.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {result && result.ok && (
            <>
              <div
                className="pg-banner"
                data-status={result.assessment.status}
                aria-label="Migration assessment"
              >
                <div className="pg-banner-head">
                  <div className="pg-banner-title-group">
                    <span className="pg-pill" data-tone={assessmentStatusTone}>
                      {result.assessment.status === 'blocked' ? (
                        <ShieldAlert size={14} aria-hidden="true" />
                      ) : result.assessment.status === 'needs_review' ? (
                        <AlertTriangle size={14} aria-hidden="true" />
                      ) : (
                        <ShieldCheck size={14} aria-hidden="true" />
                      )}
                      {result.assessment.label}
                    </span>
                    <h2 className="pg-flow-title">{result.sourceName}</h2>
                    <span className="pg-pill" data-tone="muted">
                      {result.detectedFormat === 'shopify_flow' ? 'Shopify Flow' : 'n8n'}
                    </span>
                  </div>
                </div>

                <div className="pg-pill-row">
                  <span className="pg-pill" data-tone="ok">
                    0 external writes performed
                  </span>
                  <span
                    className="pg-pill"
                    data-tone={result.simulatedDecisionPathVerified ? 'ok' : 'warn'}
                  >
                    {result.simulatedDecisionPathVerified
                      ? 'Simulated decision path: Verified'
                      : 'Simulated decision path: Unverified'}
                  </span>
                  <span className="pg-pill" data-tone="muted">
                    Live provider: Not verified
                  </span>
                  <span className="pg-pill" data-tone={result.validation.ok ? 'ok' : 'danger'}>
                    {result.validation.wasm.available
                      ? `Validated: TS + WASM (${result.validation.ok ? 'pass' : `${result.validation.errorCount} errors`})`
                      : `Validated: TS (${result.validation.ok ? 'pass' : `${result.validation.errorCount} errors`})`}
                  </span>
                </div>

                <div className="pg-metrics-grid">
                  <div className="pg-metric">
                    <span className="pg-metric-label">Translated source steps</span>
                    <span className="pg-metric-value">
                      {result.assessment.translatedSteps} / {result.assessment.sourceStepCount}
                    </span>
                  </div>
                  <div className="pg-metric">
                    <span className="pg-metric-label">Generated helper steps</span>
                    <span className="pg-metric-value">
                      {result.assessment.generatedHelperSteps}
                    </span>
                  </div>
                  <div className="pg-metric">
                    <span className="pg-metric-label">Manual review / Unsupported</span>
                    <span className="pg-metric-value">
                      {result.assessment.manualReviewSteps} / {result.assessment.unsupportedSteps}
                    </span>
                  </div>
                  <div className="pg-metric">
                    <span className="pg-metric-label">External write steps</span>
                    <span className="pg-metric-value">
                      {result.checklist.externalWriteSteps.length} (suppressed)
                    </span>
                  </div>
                </div>

                {result.codeExecutionDisabled && result.simulation.codeExecutionWarning && (
                  <div className="pg-callout" data-tone="warn" data-code-execution-disabled="true">
                    <p className="pg-callout-title">
                      Custom JavaScript code execution disabled in public playground
                    </p>
                    <p className="pg-muted">{result.simulation.codeExecutionWarning}</p>
                  </div>
                )}

                {result.assessment.autoInsertedRefreshCount > 0 && (
                  <div className="pg-callout" data-tone="info">
                    <p className="pg-callout-title">
                      Automatic post-wait refresh inserted ({result.assessment.autoInsertedRefreshCount})
                    </p>
                    <p className="pg-muted">
                      Archway inserted read-only <code>refresh_entity</code> step(s) after{' '}
                      <code>wait</code> so downstream conditions read fresh Shopify state instead of
                      the stale pre-wait webhook snapshot.
                    </p>
                  </div>
                )}

                {result.assessment.blockers.length > 0 && (
                  <div className="pg-callout" data-tone="danger">
                    <p className="pg-callout-title">
                      Activation blocked — {result.assessment.blockers.length}{' '}
                      {result.assessment.blockers.length === 1 ? 'blocker requires' : 'blockers require'}{' '}
                      review before publishing
                    </p>
                    <ul className="pg-callout-list">
                      {result.assessment.blockers.map(blocker => (
                        <li key={`${blocker.scope}-${blocker.nodeId}`}>
                          <strong>{nodeTitleById.get(blocker.nodeId) ?? blocker.nodeId}</strong>{' '}
                          (<code className="pg-mono">{blocker.nodeId}</code> ·{' '}
                          {blocker.kind === 'manual_review' ? 'manual review' : 'placeholder'}):{' '}
                          {blocker.reasons.join(' ')}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              <div className="pg-panel">
                <div className="pg-tabs" role="tablist" aria-label="Playground inspection views">
                  <button
                    type="button"
                    role="tab"
                    className="pg-tab"
                    aria-selected={activeTab === 'graph'}
                    onClick={() => setActiveTab('graph')}
                  >
                    Translated Graph
                    <span className="pg-tab-count">{result.graph.nodes.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="pg-tab"
                    aria-selected={activeTab === 'trace'}
                    onClick={() => setActiveTab('trace')}
                  >
                    Simulation Trace
                    <span className="pg-tab-count">{result.simulation.steps.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="pg-tab"
                    aria-selected={activeTab === 'checklist'}
                    onClick={() => setActiveTab('checklist')}
                  >
                    Pre-Activation Checklist
                    <span className="pg-tab-count">
                      {result.checklist.placeholderDefaults.length +
                        result.checklist.requiredAccounts.length}
                    </span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="pg-tab"
                    aria-selected={activeTab === 'export'}
                    onClick={() => setActiveTab('export')}
                  >
                    Export &amp; Run Locally
                  </button>
                </div>

                {activeTab === 'graph' && (
                  <div role="tabpanel" aria-label="Translated Graph">
                    <ol className="pg-node-list">
                      {result.graph.nodes.map(node => (
                        <li
                          key={node.id}
                          className="pg-node-card"
                          data-refresh={node.autoInsertedRefresh ? 'true' : 'false'}
                          data-blocked={node.blockerKind ? 'true' : 'false'}
                        >
                          <div className="pg-node-top">
                            <div className="pg-node-ident">
                              <span className="pg-role-badge" data-role={node.role}>
                                {ROLE_LABELS[node.role]}
                              </span>
                              <span className="pg-node-title">{node.title}</span>
                              {node.appLabel && (
                                <span className="pg-pill" data-tone="muted">
                                  {node.appLabel}
                                </span>
                              )}
                            </div>
                            <div className="pg-pill-row">
                              {node.autoInsertedRefresh && (
                                <span className="pg-pill" data-tone="info">
                                  <RefreshCw size={12} aria-hidden="true" />
                                  Auto-inserted post-wait refresh
                                </span>
                              )}
                              {node.blockerKind && (
                                <span className="pg-pill" data-tone="danger">
                                  <ShieldAlert size={12} aria-hidden="true" />
                                  {node.blockerKind === 'manual_review'
                                    ? 'Manual review required'
                                    : 'Unresolved placeholder'}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="pg-node-sub">
                            <span>{node.id}</span>
                            {node.subtitle ? ` · ${node.subtitle}` : ''}
                            {node.sideEffects ? ` · sideEffects: ${node.sideEffects}` : ''}
                          </div>

                          {node.blockerReasons && node.blockerReasons.length > 0 && (
                            <p className="pg-muted">{node.blockerReasons.join(' ')}</p>
                          )}

                          {node.outgoingEdges.length > 0 && (
                            <div className="pg-edge-row">
                              <span>Goes to:</span>
                              {node.outgoingEdges.map((edge, idx) => (
                                <span key={`${edge.port}-${edge.to}-${idx}`} className="pg-edge-chip">
                                  <strong>{edge.label}</strong>
                                  <ArrowRight size={12} aria-hidden="true" />
                                  <span>{nodeTitleById.get(edge.to) ?? edge.to}</span>
                                </span>
                              ))}
                            </div>
                          )}
                        </li>
                      ))}
                    </ol>
                  </div>
                )}

                {activeTab === 'trace' && (
                  <div role="tabpanel" aria-label="Simulation Trace" className="pg-results-col">
                    <div className="pg-pill-row">
                      <span className="pg-pill" data-tone="ok">
                        Executed: {result.simulation.provenanceCounts.executed}
                      </span>
                      <span className="pg-pill" data-tone="info">
                        Simulated: {result.simulation.provenanceCounts.simulated}
                      </span>
                      <span className="pg-pill" data-tone="warn">
                        Suppressed writes: {result.simulation.provenanceCounts.suppressed}
                      </span>
                      <span className="pg-pill" data-tone="info">
                        Pinned: {result.simulation.provenanceCounts.pinned}
                      </span>
                      <span className="pg-pill" data-tone="muted">
                        Skipped: {result.simulation.provenanceCounts.skipped}
                      </span>
                    </div>

                    {result.simulation.pinWarnings.length > 0 && (
                      <div className="pg-callout" data-tone="warn">
                        <p className="pg-callout-title">
                          Pin warnings ({result.simulation.pinWarnings.length})
                        </p>
                        <ul className="pg-callout-list">
                          {result.simulation.pinWarnings.map((warning, idx) => (
                            <li key={idx}>{warning}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {result.simulation.inconclusiveSteps.length > 0 && (
                      <div className="pg-callout" data-tone="warn">
                        <p className="pg-callout-title">
                          Inconclusive branch step(s):{' '}
                          {result.simulation.inconclusiveSteps.join(', ')}
                        </p>
                        <p className="pg-muted">
                          A downstream branch depended on a simulated upstream lookup (such as an
                          auto-inserted post-wait <code>refresh_entity</code>). Pin a fixture for
                          that lookup locally or verify with <code>--strict</code> in CI.
                        </p>
                      </div>
                    )}

                    <ol className="pg-node-list">
                      {result.simulation.steps.map(step => (
                        <li key={step.nodeId} className="pg-node-card">
                          <div className="pg-node-top">
                            <div className="pg-node-ident">
                              <span className="pg-role-badge" data-role={step.role}>
                                {ROLE_LABELS[step.role]}
                              </span>
                              <span className="pg-node-title">{step.title}</span>
                              <code className="pg-node-sub">{step.nodeId}</code>
                            </div>
                            <div className="pg-pill-row">
                              <span
                                className="pg-pill"
                                data-tone={PROVENANCE_TONE[step.provenance]}
                              >
                                {PROVENANCE_LABELS[step.provenance]}
                              </span>
                              <span
                                className="pg-pill"
                                data-tone={
                                  step.status === 'failed'
                                    ? 'danger'
                                    : step.status === 'unreached'
                                      ? 'muted'
                                      : 'ok'
                                }
                              >
                                {step.status === 'succeeded'
                                  ? 'Done'
                                  : step.status === 'failed'
                                    ? 'Failed'
                                    : 'Not reached'}
                              </span>
                              {step.inconclusive && (
                                <span className="pg-pill" data-tone="warn">
                                  Inconclusive
                                </span>
                              )}
                            </div>
                          </div>

                          {step.error && (
                            <p className="pg-callout-title">{step.error}</p>
                          )}

                          {step.output !== undefined && (
                            <pre className="pg-code-block">{formatOutputPreview(step.output)}</pre>
                          )}
                        </li>
                      ))}
                    </ol>
                  </div>
                )}

                {activeTab === 'checklist' && (
                  <div role="tabpanel" aria-label="Pre-Activation Checklist" className="pg-results-col">
                    <div className="pg-checklist-group">
                      <div className="pg-row">
                        <strong>Provider connection status</strong>
                        <span className="pg-pill" data-tone="warn">
                          {result.checklist.providerState.label}
                        </span>
                      </div>
                      <p className="pg-muted">{result.checklist.providerState.reason}</p>
                    </div>

                    <div className="pg-checklist-group">
                      <strong>
                        Required provider accounts ({result.checklist.requiredAccounts.length})
                      </strong>
                      {result.checklist.requiredAccounts.length === 0 ? (
                        <p className="pg-muted">No external provider accounts required.</p>
                      ) : (
                        <div className="pg-pill-row">
                          {result.checklist.requiredAccounts.map(account => (
                            <span key={account} className="pg-pill" data-tone="muted">
                              {account}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="pg-checklist-group">
                      <strong>
                        Merchant placeholder defaults (
                        {result.checklist.placeholderDefaults.length})
                      </strong>
                      {result.checklist.placeholderDefaults.length === 0 ? (
                        <p className="pg-muted">
                          No sample Slack channels or placeholder <code>.example</code> email
                          addresses detected.
                        </p>
                      ) : (
                        <ul className="pg-checklist-list">
                          {result.checklist.placeholderDefaults.map(item => (
                            <li key={`${item.nodeId}-${item.fieldPath}-${item.currentValue}`}>
                              <strong>{item.nodeLabel}</strong> ({item.fieldLabel}:{' '}
                              <code className="pg-mono">{item.currentValue}</code>) —{' '}
                              {item.suggestion}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className="pg-checklist-group">
                      <strong>
                        External write steps ({result.checklist.externalWriteSteps.length}) &amp;
                        Approval gates ({result.checklist.approvalGates.length})
                      </strong>
                      {result.checklist.externalWriteSteps.length === 0 &&
                      result.checklist.approvalGates.length === 0 ? (
                        <p className="pg-muted">This workflow performs no external writes.</p>
                      ) : (
                        <ul className="pg-checklist-list">
                          {result.checklist.externalWriteSteps.map(item => (
                            <li key={`write-${item.nodeId}`}>
                              <strong>{item.nodeLabel}</strong> (
                              <code className="pg-mono">{item.tool ?? item.type}</code>
                              {item.sideEffects ? ` · ${item.sideEffects}` : ''})
                            </li>
                          ))}
                          {result.checklist.approvalGates.map(item => (
                            <li key={`approval-${item.nodeId}`}>
                              <strong>{item.nodeLabel}</strong> (Approval gate)
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                )}

                {activeTab === 'export' && (
                  <div role="tabpanel" aria-label="Export and Run Locally" className="pg-results-col">
                    <div className="pg-row">
                      <button
                        type="button"
                        className="pg-secondary-btn"
                        onClick={handleDownloadJson}
                      >
                        <Download size={14} aria-hidden="true" />
                        Download {result.exportFilename}
                      </button>
                      {result.triggerFixtureJson && (
                        <button
                          type="button"
                          className="pg-secondary-btn"
                          onClick={handleDownloadTrigger}
                        >
                          <Download size={14} aria-hidden="true" />
                          Download {result.exportTriggerFilename ?? 'trigger.json'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="pg-secondary-btn"
                        onClick={() => void handleCopy('json', result.definitionJson)}
                      >
                        {copiedState === 'json' ? (
                          <Check size={14} aria-hidden="true" />
                        ) : (
                          <Copy size={14} aria-hidden="true" />
                        )}
                        {copiedState === 'json' ? 'Copied JSON' : 'Copy JSON'}
                      </button>
                      {result.triggerFixtureJson && (
                        <button
                          type="button"
                          className="pg-secondary-btn"
                          onClick={() => void handleCopy('trigger', result.triggerFixtureJson!)}
                        >
                          {copiedState === 'trigger' ? (
                            <Check size={14} aria-hidden="true" />
                          ) : (
                            <Copy size={14} aria-hidden="true" />
                          )}
                          {copiedState === 'trigger' ? 'Copied trigger JSON' : 'Copy trigger JSON'}
                        </button>
                      )}
                    </div>

                    <div className="pg-cli-box">
                      <code className="pg-cli-cmd">{result.cliCommand}</code>
                      <button
                        type="button"
                        className="pg-secondary-btn"
                        onClick={() => void handleCopy('cli', result.cliCommand)}
                      >
                        {copiedState === 'cli' ? (
                          <Check size={14} aria-hidden="true" />
                        ) : (
                          <Copy size={14} aria-hidden="true" />
                        )}
                        {copiedState === 'cli' ? 'Copied CLI command' : 'Copy CLI command'}
                      </button>
                    </div>

                    {result.localCliExecutionNote && (
                      <div className="pg-callout" data-tone="warn" data-local-cli-note="true">
                        <p className="pg-callout-title">Local CLI execution note</p>
                        <p className="pg-muted">{result.localCliExecutionNote}</p>
                      </div>
                    )}

                    <pre className="pg-code-block">{result.definitionJson}</pre>
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </main>
    </div>
  );
}
