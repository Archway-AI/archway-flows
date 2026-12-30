'use client';

import { runState, stepName, stepState } from '../lib/run-words';

import { Disclosure, Button } from '@archwayai/ui/ui';

import { Copy, RotateCcw, X } from 'lucide-react';
import { useEffect, useRef, useState, type RefObject } from 'react';
import {
  buildVerifyBundleCommand,
  downloadJsonBlob,
  provenanceBundleFileName,
  type ProvenanceTimelineEntry,
  type ProvenanceView,
} from '../lib/wave5c-api';
import { useStudioOperations } from '../lib/studio-session';
import { formatLocalDateTime, type LocalTimeOptions } from '../lib/local-time';
import { useDialogFocusTrap } from './use-dialog-focus-trap';
import '../wave5c.css';

export type ProvenanceDrawerState =
  | { readonly phase: 'loading' }
  | { readonly phase: 'ready'; readonly view: ProvenanceView }
  | { readonly phase: 'failed'; readonly message: string };

const LOADING: ProvenanceDrawerState = { phase: 'loading' };
const CLIPBOARD_UNAVAILABLE = 'Clipboard access is unavailable in this browser context.';

function signatureExplanation(view: ProvenanceView): string {
  if (view.verification === 'verified' && view.signature) {
    return `Archway checked the signature and digest chain when it exported the record.`;
  }
  if (view.signature) {
    return `The record is signed, but it could not be checked here. The digest format is invalid. Check it on your computer with the verification command.`;
  }
  return 'This bundle is unsigned. Integrity is covered by the digest chain only. The Flows API checked that chain at export; use the verification command to recheck it offline.';
}

function ReceiptHash({ step }: { step: ProvenanceTimelineEntry }) {
  if (step.receiptHash) return <code className="mono">{step.receiptHash}</code>;
  return <span className="studio-muted">No receipt hash</span>;
}

function LocalTime({ value, time }: { value: string | undefined; time: LocalTimeOptions }) {
  if (!value) return <>Not known</>;
  const full = formatLocalDateTime(value, time);
  if (!Number.isFinite(Date.parse(value))) return <>Not known</>;
  let short: string;
  try {
    short = new Intl.DateTimeFormat(time.locale, {
      day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: time.timeZone,
    }).format(new Date(value));
  } catch {
    short = full;
  }
  return <time dateTime={value} title={full}>{short}</time>;
}

type RecordContext = {
  stepTitle?: ((id: string) => string) | undefined;
  awaitingApproval?: boolean | undefined;
};

function ProvenanceReady({
  stepTitle,
  awaitingApproval,
  runId,
  view,
  time,
  onCopyDigest,
}: RecordContext & {
  runId: string;
  view: ProvenanceView;
  time: LocalTimeOptions;
  onCopyDigest: () => void;
}) {
  const status = runState({ status: view.runStatus, awaitingApproval: Boolean(awaitingApproval && view.runStatus === 'running') });
  const verified = view.verification === 'verified';
  const timeline = [...view.timeline].sort((a, b) => a.seq - b.seq);
  return (
    <>
      <dl className="w5c-prov-meta"><div><dt>Run ID</dt><dd className="break-all">{runId}</dd></div></dl>
      <section className="w5c-prov-section" aria-labelledby="w5c-prov-signature-title">
        <div className="w5c-prov-section-head">
          <h3 id="w5c-prov-signature-title">Signature</h3>
          <span className={`w5c-prov-badge ${verified ? 'is-verified' : 'is-unverified'}`}>
            <span>{!view.signature ? 'Not signed' : verified ? 'Verified' : 'Not checked'}</span>
          </span>
        </div>
        <p className="w5c-prov-explain">{signatureExplanation(view)}</p>
      </section>

      <dl className="w5c-prov-meta">
        <div>
          <dt>Run status</dt>
          <dd>{status.filter ? status.word : 'Not known'}</dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd>
            <LocalTime value={view.startedAt} time={time} />
          </dd>
        </div>
        <div>
          <dt>Finished</dt>
          <dd>
            <LocalTime value={view.finishedAt} time={time} />
          </dd>
        </div>
      </dl>

      <section className="w5c-prov-section" aria-labelledby="w5c-prov-timeline-title">
        <h3 id="w5c-prov-timeline-title">Steps recorded</h3>
        {timeline.length === 0 ? (
          <p className="studio-muted">This run recorded no steps.</p>
        ) : (
          <ol className="w5c-prov-timeline">
            {timeline.map(step => (
              <li key={`${step.seq}-${step.nodeId}-${step.attempt}`} className="w5c-prov-step">
                <div className="w5c-prov-step-head">
                  <strong>{stepTitle?.(step.nodeId) || stepName(step.nodeId)}</strong>
                  <span className="w5c-prov-step-status" data-status={step.status}>{step.status === 'succeeded' ? 'Succeeded' : stepState(step.status)}</span>
                </div>
                <p className="studio-muted">Try {step.attempt}{step.startedAt && <> · <LocalTime value={step.startedAt} time={time} /></>}</p>
                <Disclosure summary="Step details">
                <dl className="w5c-prov-step-facts">
                  <div>
                    <dt>Receipt hash</dt>
                    <dd>
                      <ReceiptHash step={step} />
                    </dd>
                  </div>
                  {step.actionId && (
                    <div>
                      <dt>Action ID</dt>
                      <dd>
                        <code className="mono">{step.actionId}</code>
                      </dd>
                    </div>
                  )}
                  <div>
                    <dt>Output hash</dt>
                    <dd>
                      {step.outputSha256 ? (
                        <code className="mono">{step.outputSha256}</code>
                      ) : (
                        <span className="studio-muted">No output hash</span>
                      )}
                    </dd>
                  </div>
                </dl>
                </Disclosure>
              </li>
            ))}
          </ol>
        )}
      </section>

      <Disclosure summary="For developers" open>
      <dl className="w5c-prov-meta">
        <div>
          <dt>Flow</dt>
          <dd>{view.flowSlug || 'Not known'}</dd>
        </div>
        <div>
          <dt>Version</dt>
          <dd>{view.flowVersionId || 'Not known'}</dd>
        </div>
      </dl>
      <section className="w5c-prov-section" aria-labelledby="w5c-prov-digest-title">
        <div className="w5c-prov-section-head">
          <h3 id="w5c-prov-digest-title">Digest (SHA-256)</h3>
          <button type="button" className="studio-button w5c-prov-copy" onClick={onCopyDigest}>
            <Copy size={13} aria-hidden="true" />
            <span>Copy digest</span>
          </button>
        </div>
        <code className="w5c-prov-digest mono" title={view.bundleDigest}>{view.bundleDigest.replace(/^sha256:/, '')}</code>
      </section>

      <Disclosure summary="Verification details">
      <dl className="w5c-prov-meta">
        {timeline.map(step => <div key={step.seq}><dt>{step.nodeId}</dt><dd>{step.nodeType}</dd></div>)}
        <div>
          {view.signature && <><dt>Signature</dt><dd>Signed with {view.signature.algorithm} using key {view.signature.keyId}</dd></>}
        </div>
        <div>
          <dt>Definition hash</dt>
          <dd className="mono w5c-prov-hash">{view.definitionSha256}</dd>
        </div>
      </dl>
      <section className="w5c-prov-section" aria-labelledby="w5c-prov-verify-title">
        <h3 id="w5c-prov-verify-title">Verify offline</h3>
        <p className="studio-muted">Download the bundle JSON, then run this command where the bundle is saved.</p>
        <code className="w5c-prov-command mono">{buildVerifyBundleCommand(view)}</code>
      </section>
      </Disclosure>
      </Disclosure>
    </>
  );
}

export interface ProvenanceDrawerViewProps extends RecordContext {
  inline?: boolean;
  children?: React.ReactNode;
  state: ProvenanceDrawerState;
  runId: string;
  copyNotice: string;
  onCopyCommand: () => void;
  onCopyDigest?: () => void;
  onDownload: () => void;
  onRetry: () => void;
  onClose: () => void;
  dialogRef?: RefObject<HTMLDivElement | null>;
  closeButtonRef?: RefObject<HTMLButtonElement | null>;
  timeZone?: string;
  locale?: string;
}

export function ProvenanceDrawerView({
  stepTitle, awaitingApproval,
  inline,
  children,
  state,
  runId,
  copyNotice,
  onCopyCommand,
  onCopyDigest,
  onDownload,
  onRetry,
  onClose,
  dialogRef,
  closeButtonRef,
  timeZone,
  locale,
}: ProvenanceDrawerViewProps) {
  const time: LocalTimeOptions = { ...(timeZone ? { timeZone } : {}), ...(locale ? { locale } : {}) };
  if (inline) {
    const details = children && <Disclosure summary="For developers">{children}</Disclosure>;
    if (state.phase === 'loading') return <><p role="status">Loading run record…</p>{details}</>;
    if (state.phase === 'failed') return <><div role="alert">{state.message} <Button onClick={onRetry}>Try again</Button></div>{details}</>;
    const { view } = state;
    return <>
      <p className="flex justify-between">Run record <span className="studio-proof-state" data-verified={view.verification === 'verified'}>{view.signature ? view.verification === 'verified' ? 'Signed' : 'Signature not verified' : 'Unsigned'}</span></p>
      <Button onClick={onDownload}>Download run record</Button>
      <Disclosure summary="For developers">
        {children}
        <div className="grid gap-2">
          <Button onClick={onCopyDigest}>Copy digest</Button>
          <Button onClick={onCopyCommand}>Copy verification command</Button>
          <Button onClick={onClose}>Open run record</Button>
        </div>
      </Disclosure>
      {copyNotice && <p role="status">{copyNotice}</p>}
    </>;
  }
  return (
    <div
      className="studio-modal-backdrop w5c-prov-backdrop nokey"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="w5c-prov-title"
        className="w5c-prov-drawer"
      >
        <div className="w5c-prov-header">
          <div>
            <h2 id="w5c-prov-title">Run record</h2>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="studio-icon-button"
            aria-label="Close provenance drawer"
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="w5c-prov-body">
          {state.phase === 'loading' && (
            <div className="w5c-prov-loading" role="status" aria-busy="true">
              <span>Loading run record…</span>
              {Array.from({ length: 5 }, (_, index) => <span key={index} className="w5c-prov-skeleton" aria-hidden="true" />)}
            </div>
          )}
          {state.phase === 'failed' && (
            <div className="studio-error w5c-prov-error" role="alert">
              <p>{state.message}</p>
              <button type="button" className="studio-button" onClick={onRetry}>
                <RotateCcw size={14} aria-hidden="true" />
                <span>Try again</span>
              </button>
            </div>
          )}
          {state.phase === 'ready' && <ProvenanceReady runId={runId} stepTitle={stepTitle} awaitingApproval={awaitingApproval} view={state.view} time={time} onCopyDigest={() => onCopyDigest?.()} />}
          {copyNotice && (
            <p className="w5c-prov-notice" role="status">
              {copyNotice}
            </p>
          )}
        </div>

        {state.phase === 'ready' && (
          <div className="w5c-prov-footer" data-verified={state.view.verification === 'verified'}>
            <Button type="button" onClick={onCopyCommand}>Copy verification command</Button>
            <Button type="button" variant="primary" onClick={onDownload}>Download run record</Button>
          </div>
        )}
      </div>
    </div>
  );
}

export interface ProvenanceDrawerProps extends RecordContext {
  inline?: boolean;
  children?: React.ReactNode;
  open: boolean;
  runId: string;
  loadProvenance?: (runId: string) => Promise<ProvenanceView>;
  onClose: () => void;
  initialState?: ProvenanceDrawerState;
  timeZone?: string;
  locale?: string;
}

export function ProvenanceDrawer({ stepTitle, awaitingApproval, inline, children, open, runId, loadProvenance, onClose, initialState, timeZone, locale }: ProvenanceDrawerProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const operations = useStudioOperations();
  const loaderRef = useRef(loadProvenance);
  loaderRef.current = loadProvenance;
  const [state, setState] = useState<ProvenanceDrawerState>(initialState ?? LOADING);
  const [copyNotice, setCopyNotice] = useState('');
  const [attempt, setAttempt] = useState(0);
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    if (!open) return;
    setState(LOADING);
    setCopyNotice('');
    const load = loaderRef.current ?? operations.fetchRunProvenance;
    load(runId).then(
      view => {
        if (seq !== seqRef.current) return;
        setState(view.runId === runId ? { phase: 'ready', view }
          : { phase: 'failed', message: 'The record did not match this run.' });
      },
      (reason: unknown) => {
        if (seq !== seqRef.current) return;
        setState({
          phase: 'failed',
          message: reason instanceof Error && reason.message ? reason.message : 'The provenance bundle could not be loaded.',
        });
      },
    );
  }, [open, runId, attempt, operations]);

  useDialogFocusTrap(open && !inline, dialogRef, closeButtonRef, () => onCloseRef.current());

  if (!open) return null;

  function copyText(text: string, success: string) {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (!clipboard) {
      setCopyNotice(CLIPBOARD_UNAVAILABLE);
      return;
    }
    clipboard.writeText(text).then(
      () => setCopyNotice(success),
      () => setCopyNotice(CLIPBOARD_UNAVAILABLE),
    );
  }

  return (
    <ProvenanceDrawerView
      stepTitle={stepTitle} awaitingApproval={awaitingApproval}
      inline={inline}
      children={children}
      state={state}
      runId={runId}
      copyNotice={copyNotice}
      onCopyCommand={() => {
        if (state.phase === 'ready') copyText(buildVerifyBundleCommand(state.view), 'Copied the CLI verify command.');
      }}
      onCopyDigest={() => {
        if (state.phase === 'ready') copyText(state.view.bundleDigest, 'Copied the bundle digest.');
      }}
      onDownload={() => {
        if (state.phase !== 'ready') return;
        const saved = downloadJsonBlob(provenanceBundleFileName(state.view.runId), state.view.bundle);
        setCopyNotice(saved ? `Downloaded ${provenanceBundleFileName(state.view.runId)}.` : 'Download is unavailable in this browser context.');
      }}
      onRetry={() => setAttempt(value => value + 1)}
      onClose={onClose}
      dialogRef={dialogRef}
      closeButtonRef={closeButtonRef}
      {...(timeZone ? { timeZone } : {})}
      {...(locale ? { locale } : {})}
    />
  );
}
