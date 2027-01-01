'use client';

import { Badge } from '@archwayai/ui/ui';
import {
  AlertTriangle,
  ExternalLink,
  GitBranch,
  History,
  RotateCcw,
  ShieldCheck,
  ShieldAlert,
} from 'lucide-react';
import { useState } from 'react';
import { buildActionLedgerUrl } from '../lib/api-client';
import type {
  ApprovalDecisionState,
  ExecutionDebuggerStatus,
  ExecutionDebuggerStep,
  ExecutionDebuggerTrace,
  ExecutionRoutingOutcomeKind,
  ExecutionStepProvenance,
} from '../lib/execution-debugger';
import { JsonTreeDiff } from './JsonTreeDiff';
import { ResultView } from './TestResultsPanel';

export interface ExecutionDebuggerPanelProps {
  readonly trace: ExecutionDebuggerTrace;
  readonly selectedSelectionKey?: string;
  readonly onSelectStep: (selectionKey: string, stepId: string) => void;
  readonly actionLedgerUrl?: string;
}

type BadgeTone = 'ok' | 'bad' | 'warn' | 'info' | 'idle' | 'neutral';

function statusBadgeTone(status: ExecutionDebuggerStatus): BadgeTone {
  switch (status) {
    case 'succeeded':
      return 'ok';
    case 'failed':
      return 'bad';
    case 'waiting_approval':
    case 'retried':
      return 'warn';
    case 'running':
      return 'info';
    case 'skipped':
    case 'cancelled':
      return 'idle';
  }
}

function provenanceBadgeTone(provenance: ExecutionStepProvenance): BadgeTone {
  switch (provenance) {
    case 'live':
      return 'ok';
    case 'simulated_demo':
      return 'warn';
    case 'pinned':
      return 'info';
    case 'dry_run':
      return 'idle';
  }
}

function routingBadgeTone(kind: ExecutionRoutingOutcomeKind): BadgeTone {
  switch (kind) {
    case 'branch_taken':
      return 'info';
    case 'not_taken':
      return 'idle';
    case 'error_routed':
    case 'routing_unknown':
      return 'warn';
  }
}

function approvalDecisionTone(decision: ApprovalDecisionState): BadgeTone {
  switch (decision) {
    case 'approved':
      return 'ok';
    case 'declined':
    case 'expired':
      return 'bad';
    case 'pending':
      return 'warn';
    case 'unknown':
      return 'idle';
  }
}

function renderSnapshotPayload(
  value: unknown,
  state: 'present' | 'missing' | 'truncated' | 'cleared',
  emptyLabel: string,
) {
  if (state === 'cleared') {
    return <p className="studio-muted">Output removed.</p>;
  }
  if (state === 'truncated') {
    return <p className="studio-muted">Output omitted (exceeds size limit).</p>;
  }
  if (state === 'missing') {
    return <p className="studio-muted">{emptyLabel}</p>;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || typeof value === 'string') {
    return (
      <code className="studio-debugger-primitive mono">
        {typeof value === 'string' ? JSON.stringify(value) : String(value)}
      </code>
    );
  }
  return <ResultView value={value} raw={false} />;
}

export function ExecutionDebuggerPanel({
  trace,
  selectedSelectionKey,
  onSelectStep,
  actionLedgerUrl,
}: ExecutionDebuggerPanelProps) {
  const [payloadView, setPayloadView] = useState<'snapshot' | 'diff'>('snapshot');

  const selectedStep: ExecutionDebuggerStep | undefined =
    trace.timeline.find(entry => entry.selectionKey === selectedSelectionKey) ??
    trace.timeline.find(entry => entry.executed) ??
    trace.timeline[0];

  const ledgerUrl =
    selectedStep?.approvalReceipt?.actionId && actionLedgerUrl
      ? buildActionLedgerUrl(actionLedgerUrl, selectedStep.approvalReceipt.actionId)
      : null;

  return (
    <section
      className="studio-debugger-panel"
      aria-label="Execution debugger"
      data-execution-debugger="open"
    >
      <div
        className={`studio-debugger-version-bar${trace.pinnedVersion.differsFromPublished ? ' is-mismatch' : ''}`}
        data-version-mismatch={trace.pinnedVersion.differsFromPublished ? 'true' : 'false'}
      >
        <div className="studio-debugger-version-head">
          <History size={14} aria-hidden="true" />
          <Badge tone={trace.pinnedVersion.differsFromPublished ? 'warn' : 'info'}>
            {trace.pinnedVersion.badgeLabel}
          </Badge>
          {trace.provenanceMode === 'fully_simulated' && (
            <Badge tone="warn">Simulated (Demo)</Badge>
          )}
          {trace.provenanceMode === 'mixed' && (
            <Badge tone="warn">Mixed (Live + Simulated)</Badge>
          )}
          {trace.provenanceMode === 'unknown' &&
            (trace.provenance.hasSimulatedSignal ||
              trace.provenance.unattestedExternalStepCount > 0) && (
              <Badge tone="warn">Provenance unknown</Badge>
            )}
          {trace.isDryRun && (
            <Badge tone="idle">Dry-run</Badge>
          )}
        </div>
        <p className="studio-muted">{trace.pinnedVersion.replaySafetyNote}</p>
        {(trace.provenanceMode === 'mixed' ||
          (trace.provenanceMode === 'unknown' &&
            (trace.provenance.hasSimulatedSignal ||
              trace.provenance.unattestedExternalStepCount > 0))) &&
          trace.provenance.explanation && (
            <p className="studio-muted" data-debugger-provenance-warning={trace.provenanceMode}>
              {trace.provenance.explanation}
            </p>
          )}
      </div>

      <div className="studio-debugger-summary" aria-label="Execution trace summary">
        <span className="studio-debugger-stat">
          {trace.summary.executedSteps} of {trace.summary.totalSteps} steps ran
        </span>
        <span className="studio-debugger-stat">
          Duration {trace.summary.totalDurationLabel}
        </span>
        {trace.summary.retriedCount > 0 && (
          <Badge tone="warn">{trace.summary.retriedCount} retried</Badge>
        )}
        {trace.summary.errorRoutedCount > 0 && (
          <Badge tone="warn">{trace.summary.errorRoutedCount} error routed</Badge>
        )}
        {trace.summary.routingUnknownCount > 0 && (
          <Badge tone="warn">{trace.summary.routingUnknownCount} routing unknown</Badge>
        )}
        {trace.summary.failedCount > 0 && (
          <Badge tone="bad">{trace.summary.failedCount} failed</Badge>
        )}
        {trace.summary.waitingApprovalCount > 0 && (
          <Badge tone="warn">{trace.summary.waitingApprovalCount} waiting approval</Badge>
        )}
      </div>

      {trace.timeline.length === 0 ? (
        <p className="studio-muted">No steps recorded for this execution trace.</p>
      ) : (
        <ol className="studio-debugger-timeline" aria-label="Step-by-step execution timeline">
          {trace.timeline.map(entry => {
            const isSelected = selectedStep?.selectionKey === entry.selectionKey;
            return (
              <li
                key={entry.selectionKey}
                className={`studio-debugger-row${entry.executed ? '' : ' is-unreached'}`}
              >
                <button
                  type="button"
                  className={`studio-debugger-step${isSelected ? ' is-selected' : ''}`}
                  aria-pressed={isSelected}
                  data-debugger-step={entry.stepId}
                  data-debugger-status={entry.status}
                  data-debugger-provenance={entry.provenance}
                  data-routing-outcome={entry.routingOutcome?.kind}
                  onClick={() => onSelectStep(entry.selectionKey, entry.stepId)}
                >
                  <span className="studio-debugger-order" aria-hidden="true">
                    {entry.order}
                  </span>
                  <span className="studio-debugger-step-main">
                    <span className="studio-debugger-step-title">
                      <strong>{entry.title}</strong>
                      <span className="studio-debugger-role">{entry.roleLabel}</span>
                      {entry.attempt > 1 && (
                        <span className="studio-debugger-attempt mono">
                          <RotateCcw size={11} aria-hidden="true" />
                          Attempt {entry.attempt}
                        </span>
                      )}
                    </span>
                    <span className="studio-debugger-badges">
                      <Badge tone={statusBadgeTone(entry.status)}>{entry.statusLabel}</Badge>
                      <Badge tone={provenanceBadgeTone(entry.provenance)}>
                        {entry.provenanceLabel}
                      </Badge>
                      {entry.routingOutcome && (
                        <Badge tone={routingBadgeTone(entry.routingOutcome.kind)}>
                          <GitBranch size={11} aria-hidden="true" />
                          <span>
                            {entry.routingOutcome.label}
                            {entry.routingOutcome.portLabel && entry.routingOutcome.kind === 'branch_taken'
                              ? ` · ${entry.routingOutcome.portLabel}`
                              : ''}
                          </span>
                        </Badge>
                      )}
                    </span>
                  </span>
                  <span className="studio-debugger-duration mono">{entry.durationLabel}</span>
                </button>
              </li>
            );
          })}
        </ol>
      )}

      {selectedStep && (
        <section className="studio-debugger-detail" aria-label="Debugger step details">
          <div className="studio-debugger-detail-head">
            <div>
              <h4>{selectedStep.title}</h4>
              <p className="studio-muted mono">
                {selectedStep.stepId} · {selectedStep.nodeType}
                {selectedStep.toolName ? ` · ${selectedStep.toolName}` : ''}
              </p>
            </div>
            <div className="studio-debugger-badges">
              <Badge tone={statusBadgeTone(selectedStep.status)}>{selectedStep.statusLabel}</Badge>
              <Badge tone={provenanceBadgeTone(selectedStep.provenance)}>
                {selectedStep.provenanceLabel}
              </Badge>
              <span className="studio-debugger-duration mono">{selectedStep.durationLabel}</span>
            </div>
          </div>

          {selectedStep.retryCount > 0 && (
            <p className="studio-debugger-note">
              Attempt {selectedStep.attempt} ({selectedStep.retryCount}{' '}
              {selectedStep.retryCount === 1 ? 'retry' : 'retries'} recorded).
            </p>
          )}

          {selectedStep.routingOutcome && (
            <p className="studio-debugger-note" data-routing-detail={selectedStep.routingOutcome.kind}>
              <GitBranch size={13} aria-hidden="true" />
              <span>
                <strong>{selectedStep.routingOutcome.label}:</strong> {selectedStep.routingOutcome.detail}
              </span>
            </p>
          )}

          {selectedStep.enteredViaErrorRoute && (
            <p className="studio-debugger-note">
              <AlertTriangle size={13} aria-hidden="true" />
              <span>
                Entered via <code>onError</code> recovery route from {selectedStep.enteredViaErrorRoute.fromTitle}.
              </span>
            </p>
          )}

          {selectedStep.error && (
            <p className="studio-error" role="alert">
              {selectedStep.error}
            </p>
          )}

          {selectedStep.approvalReceipt && (
            <div
              className="studio-debugger-receipt is-approval"
              data-approval-receipt={selectedStep.approvalReceipt.decision}
              aria-label="Approval warrant receipt"
            >
              <div className="studio-debugger-receipt-head">
                {selectedStep.approvalReceipt.decision === 'approved' ? (
                  <ShieldCheck size={14} aria-hidden="true" />
                ) : (
                  <ShieldAlert size={14} aria-hidden="true" />
                )}
                <span className="studio-field-label">Approval warrant &amp; governance receipt</span>
                <Badge tone={approvalDecisionTone(selectedStep.approvalReceipt.decision)}>
                  {selectedStep.approvalReceipt.decisionLabel}
                </Badge>
              </div>
              <dl className="studio-operation-receipt-list">
                {selectedStep.approvalReceipt.actionId && (
                  <div className="studio-operation-receipt-item">
                    <dt>Action ID</dt>
                    <dd className="mono">{selectedStep.approvalReceipt.actionId}</dd>
                  </div>
                )}
                {selectedStep.approvalReceipt.warrantId && (
                  <div className="studio-operation-receipt-item">
                    <dt>Warrant ID</dt>
                    <dd className="mono">{selectedStep.approvalReceipt.warrantId}</dd>
                  </div>
                )}
                {selectedStep.approvalReceipt.approver && (
                  <div className="studio-operation-receipt-item">
                    <dt>Approver</dt>
                    <dd>{selectedStep.approvalReceipt.approver}</dd>
                  </div>
                )}
                {selectedStep.approvalReceipt.signer && (
                  <div className="studio-operation-receipt-item">
                    <dt>Signer</dt>
                    <dd className="mono">{selectedStep.approvalReceipt.signer}</dd>
                  </div>
                )}
                {selectedStep.approvalReceipt.amountDisplay && (
                  <div className="studio-operation-receipt-item">
                    <dt>Amount</dt>
                    <dd>{selectedStep.approvalReceipt.amountDisplay}</dd>
                  </div>
                )}
                {selectedStep.approvalReceipt.expiresAt ? (
                  <div className="studio-operation-receipt-item">
                    <dt>Expires</dt>
                    <dd className="mono">{selectedStep.approvalReceipt.expiresAt}</dd>
                  </div>
                ) : selectedStep.approvalReceipt.expiresInSec !== undefined ? (
                  <div className="studio-operation-receipt-item">
                    <dt>Expiry window</dt>
                    <dd className="mono">{selectedStep.approvalReceipt.expiresInSec}s</dd>
                  </div>
                ) : null}
                {selectedStep.approvalReceipt.risk && (
                  <div className="studio-operation-receipt-item">
                    <dt>Risk</dt>
                    <dd>{selectedStep.approvalReceipt.risk}</dd>
                  </div>
                )}
                {selectedStep.approvalReceipt.ledgerAction && (
                  <div className="studio-operation-receipt-item">
                    <dt>Action</dt>
                    <dd className="mono">{selectedStep.approvalReceipt.ledgerAction}</dd>
                  </div>
                )}
              </dl>
              {ledgerUrl && (
                <a
                  className="studio-inline-link"
                  href={ledgerUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span>View warrant in Action Ledger</span>
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
              )}
            </div>
          )}

          {selectedStep.operationReceipt && (
            <div
              className="studio-operation-receipt"
              data-debugger-operation-receipt={selectedStep.operationReceipt.mode}
              aria-label="Debugger operation receipt"
            >
              <div className="studio-operation-receipt-head">
                <span className="studio-field-label">Provider receipt</span>
                <Badge tone="ok" className="studio-provenance-badge is-live">
                  Live
                </Badge>
                {selectedStep.operationReceipt.version && (
                  <span className="studio-operation-receipt-version mono">
                    {selectedStep.operationReceipt.version}
                  </span>
                )}
              </div>
              {selectedStep.operationReceipt.identifiers.length > 0 && (
                <dl className="studio-operation-receipt-list">
                  {selectedStep.operationReceipt.identifiers.map(item => (
                    <div key={`${item.key}:${item.value}`} className="studio-operation-receipt-item">
                      <dt>{item.label}</dt>
                      <dd className="mono">{item.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          )}

          <div className="studio-debugger-io">
            <div className="studio-debugger-io-head">
              <span className="studio-muted">{selectedStep.io.summaryText}</span>
              <div className="studio-segmented" role="group" aria-label="Debugger payload mode">
                <button
                  type="button"
                  className="studio-segment-btn"
                  aria-pressed={payloadView === 'snapshot'}
                  onClick={() => setPayloadView('snapshot')}
                >
                  Snapshot
                </button>
                <button
                  type="button"
                  className="studio-segment-btn"
                  aria-pressed={payloadView === 'diff'}
                  onClick={() => setPayloadView('diff')}
                >
                  Input vs output diff
                </button>
              </div>
            </div>

            {payloadView === 'snapshot' ? (
              <div className="studio-debugger-io-grid">
                <div className="studio-json-block" data-io-side="input" data-io-state={selectedStep.io.inputState}>
                  <span className="studio-field-label">Input</span>
                  {renderSnapshotPayload(selectedStep.io.input, selectedStep.io.inputState, 'No input recorded')}
                </div>
                <div className="studio-json-block" data-io-side="output" data-io-state={selectedStep.io.outputState}>
                  <span className="studio-field-label">Output</span>
                  {renderSnapshotPayload(selectedStep.io.output, selectedStep.io.outputState, 'No output recorded')}
                </div>
              </div>
            ) : (
              <div className="studio-json-block" data-io-side="diff">
                {selectedStep.io.diffAvailable ? (
                  <JsonTreeDiff
                    before={selectedStep.io.input}
                    after={selectedStep.io.output}
                    beforeLabel="Input"
                    afterLabel="Output"
                  />
                ) : (
                  <p className="studio-muted">{selectedStep.io.summaryText}</p>
                )}
              </div>
            )}
          </div>
        </section>
      )}
    </section>
  );
}
