'use client';

import { displayField, displayValue, testFields } from '../lib/display-values';

import { Badge, Disclosure, Button } from '@archwayai/ui/ui';
import { AlertCircle, AlertTriangle, Check, ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  classifyDryRunStepProvenance,
  describeDryRunExecutionKind,
  externalEffectMessage,
  externalEffectOf,
  flattenResultRows,
  formatDryRunProvenanceSummary,
  getInconclusiveStepIds,
  getRequiredFixtures,
  getStepMissingFixtures,
  hasUnverifiedDecisionPath,
  isDecisionPathVerified,
  isStepInconclusive,
  loopPassLabel,
  summarizeDryRunProvenance,
  truncationNotice,
  resolveSelectedEntryIndex,
  stepDurationLabel,
  stepStateWord,
  testDataLabel,
  type StepOwner,
  type TestDataChoice,
} from '../lib/test-results';
import { focusFirstMenuItem, handleMenuKeyDown } from '../lib/menu-keys';
import { pinConfirmationVisible, pinValueKey } from '../lib/test-path';
import type { StudioRun, StudioRunStep } from '../lib/types';

type RecentChoice = Extract<TestDataChoice, { kind: 'recent' }>;

export function TestDataMenu({
  alternate,
  choice,
  recent,
  disabled,
  onChoose,
  onOpenCustomData,
}: {
  alternate?: boolean;
  choice: TestDataChoice;
  recent: readonly RecentChoice[];
  disabled?: boolean;
  onChoose: (choice: TestDataChoice) => void;
  onOpenCustomData: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    focusFirstMenuItem(rootRef.current);
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
  }, [open]);
  const pick = (next: TestDataChoice) => {
    setOpen(false);
    onChoose(next);
  };
  return (
    <div
      ref={rootRef}
      className="studio-menu-anchor studio-test-data"
      onKeyDown={event =>
        handleMenuKeyDown(event, {
          open,
          root: rootRef.current,
          close: () => setOpen(false),
          restoreFocus: () => buttonRef.current?.focus(),
        })
      }
    >
      <button
        ref={buttonRef}
        type="button"
        className={alternate ? "studio-plain-choice" : "studio-button"}
        aria-label={testDataLabel(choice)}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(value => !value)}
      >
        <span>{alternate ? 'Use another order' : 'Test data'}</span>
        {!alternate && <ChevronDown size={14} aria-hidden="true" />}
      </button>
      {(!alternate || choice.kind !== 'sample') && <span className="studio-muted">{choice.kind === 'sample' ? 'Example event' : choice.label}</span>}
      {open && (
        <ul className="studio-menu" role="menu" aria-label="Test data">
          <li role="presentation" className="p-2 font-medium">Test data</li>
          <li role="none">
            <button type="button" role="menuitemradio" aria-checked={choice.kind === 'sample'} onClick={() => pick({ kind: 'sample' })}>
              Example event {choice.kind === 'sample' && <Check className="ml-auto" size={14} aria-hidden />}
            </button>
          </li>
          {recent.map(entry => (
            <li role="none" key={entry.id}>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={choice.kind === 'recent' && choice.id === entry.id}
                onClick={() => pick(entry)}
              >
                {entry.label}{choice.kind === 'recent' && choice.id === entry.id && <Check className="ml-auto" size={14} aria-hidden />}
              </button>
            </li>
          ))}
          <li role="none">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenCustomData();
              }}
            >
              Use custom data
            </button>
          </li>
          <li className="studio-muted" role="none">Up to 5 recent custom events from this session.</li>
          <li className="studio-muted" role="none">Saved test data applies to the steps where it is pinned.</li>
        </ul>
      )}
    </div>
  );
}

export function ResultView({ value, timing, skippedWrite = false, raw = true }: { value: unknown; timing?: number; skippedWrite?: boolean; raw?: boolean }) {
  const flattened = flattenResultRows(testFields(value, skippedWrite));
  const rows = flattened.rows;
  const fields = new Map(rows.map(row => [row.name, row.value]));
  const notice = truncationNotice(flattened);
  return (
    <div className="studio-test-result">
      <div>
        <table className="studio-result-table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Value</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.name}>
                <th scope="row">{displayField(row.name, row.value)}</th>
                <td>{displayValue(row.name, row.value, fields.get(row.name.replace(/[^.]+$/, 'currency')))}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {notice && <p className="studio-muted" role="status">{notice}</p>}
      </div>
      {raw && <Disclosure summary="For developers">
        {timing !== undefined && <Disclosure summary="Timing">{stepDurationLabel(timing)}</Disclosure>}
        <pre className="studio-test-output mono">{JSON.stringify(value ?? null, null, 2)}</pre>
      </Disclosure>}
    </div>
  );
}

function testOutcome(step: StudioRunStep) {
  if (step.status !== 'succeeded') return stepStateWord(step.status);
  if (step.usedPinData || step.executionKind === 'pinned') return 'Pinned data';
  if (step.executionKind === 'simulated') return 'Simulated';
  const output = step.output;
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const rec = output as Record<string, unknown>;
    if (rec.skipped === true || rec.runMode === 'draft') return 'Draft';
    if (step.paused || rec.paused === true || rec.pendingApproval === true) return 'Paused in test';
  }
  if (step.skippedWrite || step.executionKind === 'suppressed') return 'Would run';
  if (output && typeof output === 'object') {
    if (step.type === 'branch' && 'result' in output && typeof output.result === 'boolean') return output.result ? 'Yes' : 'No';
    if (step.type === 'approval' && 'decision' in output) {
      if (output.decision === 'approved') return 'Approved in test';
      if (output.decision === 'declined') return 'Declined in test';
    }
  }
  if (step.type === 'wait') return 'Would wait';
  return stepStateWord(step.status);
}

export function TestResultsPanel({
  trigger,
  run,
  stale,
  busy,
  selectedNodeId,
  selectedIndex,
  stepName,
  stepIcon,
  onTest,
  onSelectStep,
  stepOwner,
  notReached = [],
  testData,
  recentEvents,
  onChooseTestData,
  onOpenCustomData,
  editable,
  pinnedData,
  onPinOutput,
}: {
  trigger?: { id: string; eventName?: unknown };
  run: StudioRun | null;
  stale: boolean;
  busy: boolean;
  selectedNodeId: string;
  selectedIndex: number | null;
  stepIcon?: (id: string) => React.ReactNode;
  onTest?: () => void;
  stepName: (nodeId: string) => string;
  onSelectStep: (nodeId: string, index: number) => void;
  stepOwner?: StepOwner;
  notReached?: readonly string[];
  testData: TestDataChoice;
  recentEvents: readonly RecentChoice[];
  onChooseTestData: (choice: TestDataChoice) => void;
  onOpenCustomData: () => void;
  editable: boolean;
  pinnedData?: Record<string, unknown>;
  onPinOutput?: (nodeId: string, output: unknown) => Promise<void>;
}) {
  const [pinState, setPinState] = useState<{ key: string; status: 'saved' | 'error'; valueKey?: string; message?: string } | null>(null);
  const steps = run && !stale ? run.steps ?? [] : [];
  const activeIndex = resolveSelectedEntryIndex(steps, selectedNodeId, selectedIndex, stepOwner);
  const effect = run && !stale ? externalEffectOf(run) : null;
  const inconclusiveStepIds = run && !stale ? getInconclusiveStepIds(run) : [];
  const requiredFixtures = run && !stale ? getRequiredFixtures(run) : [];
  const decisionPathUnverified = run && !stale ? hasUnverifiedDecisionPath(run) : false;
  const decisionPathVerified = run && !stale ? isDecisionPathVerified(run) : false;
  const provenanceSummary = run && !stale && (steps.length > 0 || notReached.length > 0)
    ? formatDryRunProvenanceSummary(summarizeDryRunProvenance(steps, notReached.length, run))
    : '';
  const pinKey = `${run?.id ?? ''}:${activeIndex ?? ''}`;

  const visiblePinState = pinState?.key === pinKey ? pinState : null;

  async function pin(nodeId: string, output: unknown) {
    if (!onPinOutput) return;
    try {
      await onPinOutput(nodeId, output);
      setPinState({ key: pinKey, status: 'saved', valueKey: pinValueKey(output) });
    } catch (reason) {
      setPinState({ key: pinKey, status: 'error', message: reason instanceof Error ? reason.message : 'Unable to pin this output.' });
    }
  }

  const pinnedValueKey = (nodeId: string) =>
    pinnedData && Object.hasOwn(pinnedData, nodeId) ? pinValueKey(pinnedData[nodeId]) : null;

  return (
    <section className="studio-test-panel" aria-label="Test results">
      {run && !busy && !stale && <p className="studio-muted" role="status">
        {run.status !== 'succeeded' || run.executedExternalWrites !== 0 ? 'Test finished: ' + run.status.replaceAll('_', ' ') + '.' : null}
        {run.executedExternalWrites === 0 && ' Nothing outside Archway was changed.'}</p>}
      {run && !busy && !stale && provenanceSummary && (
        <p className="studio-provenance-summary studio-muted" aria-label="Dry-run step provenance summary">
          {provenanceSummary}
        </p>
      )}
      {run && !busy && !stale && decisionPathUnverified && (
        <div
          className="studio-test-inconclusive-banner"
          role="status"
          data-decision-path-verified="false"
        >
          <AlertTriangle size={14} aria-hidden="true" />
          <div>
            <p className="studio-test-inconclusive-title">Decision path inconclusive</p>
            <p className="studio-muted">
              {inconclusiveStepIds.length > 0
                ? `Decision depended on synthetic dry-run output (${inconclusiveStepIds.join(', ')}), so this path is not verified.`
                : 'This dry run could not verify the decision path.'}
              {run.liveProviderVerified === false ? ' Live provider responses were not verified.' : ''}
            </p>
            {requiredFixtures.length > 0 && (
              <p className="studio-test-required-fixtures">
                Pin fixture for:{' '}
                {requiredFixtures.map((fixtureId, idx) => (
                  <span key={fixtureId}>
                    {idx > 0 ? ', ' : null}
                    <code className="mono">{fixtureId}</code>
                  </span>
                ))}
              </p>
            )}
            {run.pinWarnings && run.pinWarnings.length > 0 && (
              <ul className="studio-test-pin-warnings">
                {run.pinWarnings.map((warning, idx) => (
                  <li key={idx}>{warning}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
      {run && !busy && !stale && !decisionPathUnverified && decisionPathVerified && (
        <p
          className="studio-provenance-verification studio-muted"
          data-decision-path-verified="true"
          data-live-provider-verified={run.liveProviderVerified === false ? 'false' : undefined}
        >
          Simulated decision path verified{run.liveProviderVerified === false ? ' · Live provider not verified' : ''}.
        </p>
      )}
      {run && !stale && effect && (
        <p className="studio-test-warning" role="alert">
          <AlertCircle size={14} aria-hidden="true" />
          <span>{externalEffectMessage(effect, run.executedExternalWrites)}</span>
        </p>
      )}
      {busy && <p className="studio-muted" role="status">Testing…</p>}
      {!run && !busy && (
        <div className="studio-test-empty">
          <h3>No test results yet</h3>
          <p className="studio-muted">Press Test to see what each step receives and returns.</p>
        </div>
      )}
      {run && stale && (
        <div className="studio-test-empty">
          <h3>Automation changed since last test</h3>
          <p className="studio-muted">Those results came from an earlier version of this automation. Press Test to see what each step does now.</p>
        </div>
      )}
      {run && !stale && steps.length === 0 && run.errorSummary && (
        <p className="studio-test-error" role="alert">
          <AlertCircle size={14} aria-hidden="true" />
          <span>Test run failed before any step ran. {run.errorSummary}</span>
        </p>
      )}
      {(steps.length > 0 || notReached.length > 0) && (
        <ol className="studio-test-steps" aria-label="Steps in the order they ran">
          {trigger && steps.length > 0 && !steps.some(step => step.nodeId === trigger.id) && (
            <li className="studio-test-step">
              {stepIcon?.(trigger.id)}
              <span className="studio-test-step-name">{stepName(trigger.id)}</span>
              <span className="studio-muted">{testData.kind === 'recent' ? testData.label :
                String(trigger.eventName).startsWith('order') ? 'Example order' : 'Example event'}</span>
            </li>
          )}
          {steps.map((step, index) => {
            const selected = index === activeIndex;
            const showProvenance = step.status !== 'failed' && step.status !== 'cancelled';
            const provenance = showProvenance ? classifyDryRunStepProvenance(step, run) : null;
            const stepInconclusive = provenance ? provenance.inconclusive : isStepInconclusive(step, run);
            const stepMissingFixtures = provenance?.missingFixtures ?? getStepMissingFixtures(step);
            const secondaryExecution =
              provenance && provenance.inconclusive && provenance.executionKind !== 'executed'
                ? describeDryRunExecutionKind(provenance.executionKind)
                : null;
            const outcome = testOutcome(step);
            const statusClass =
              step.status === 'succeeded' && provenance && provenance.kind !== 'executed'
                ? `provenance-${provenance.kind}`
                : step.status;

            return (
              <li key={`${step.nodeId}-${step.attempt ?? 1}-${index}`} className={selected ? 'is-selected' : undefined}>
                <button
                  type="button"
                  className="studio-test-step"
                  aria-pressed={selected}
                  data-provenance={provenance?.kind}
                  data-execution-kind={provenance?.executionKind}
                  data-inconclusive={stepInconclusive ? 'true' : undefined}
                  onClick={() => onSelectStep(step.nodeId, index)}
                >
                  {stepIcon?.(step.nodeId)}
                  <span className="studio-test-step-name">{stepName(step.nodeId)}</span>
                  {loopPassLabel(steps, index, stepOwner) && (
                    <span className="studio-test-step-pass">{loopPassLabel(steps, index, stepOwner)}</span>
                  )}
                  {secondaryExecution && (
                    <Badge
                      tone={secondaryExecution.tone}
                      className={`studio-provenance-badge is-${secondaryExecution.kind}`}
                      title={secondaryExecution.description}
                    >
                      {secondaryExecution.label}
                    </Badge>
                  )}
                  {provenance ? (
                    <Badge
                      tone={provenance.tone}
                      className={`studio-provenance-badge is-${provenance.kind}`}
                      title={provenance.description}
                    >
                      {provenance.label}
                    </Badge>
                  ) : stepInconclusive ? (
                    <Badge
                      tone="warn"
                      className="studio-provenance-badge is-inconclusive"
                      title="Depended on synthetic upstream output. Pin upstream fixtures to verify this decision path."
                    >
                      Inconclusive
                    </Badge>
                  ) : null}
                  {stepMissingFixtures.length > 0 && (
                    <span className="studio-test-step-note">
                      Needs fixture: {stepMissingFixtures.join(', ')}
                    </span>
                  )}
                  {(!provenance || outcome !== provenance.label) && (
                    <span className={`studio-node-status is-${statusClass}`}>{outcome}</span>
                  )}
                </button>
              </li>
            );
          })}
          {notReached.map(nodeId => (
            <li key={nodeId}>
              <button type="button" className="studio-test-step" data-provenance="skipped" onClick={() => onSelectStep(nodeId, -1)}>
                {stepIcon?.(nodeId)}
                <span className="studio-test-step-name">{stepName(nodeId)}</span>
                <Badge tone="idle" className="studio-provenance-badge is-skipped" title="Step was not reached along the dry-run path.">
                  Skipped
                </Badge>
                <span className="studio-node-status is-not-reached">Not reached</span>
              </button>
            </li>
          ))}
        </ol>
      )}
      {steps.map((step, index) => {
        if (index !== activeIndex) return null;
        const canPin = editable && Boolean(onPinOutput) && step.output !== undefined && step.output !== null;
        const showProvenance = step.status !== 'failed' && step.status !== 'cancelled';
        const provenance = showProvenance ? classifyDryRunStepProvenance(step, run) : null;
        const stepMissingFixtures = provenance?.missingFixtures ?? getStepMissingFixtures(step);
        const secondaryExecution =
          provenance && provenance.inconclusive && provenance.executionKind !== 'executed'
            ? describeDryRunExecutionKind(provenance.executionKind)
            : null;
        return <div key={index} className="studio-test-step-detail">
          <h3>{stepName(step.nodeId)}</h3>
                    {provenance && (
                      <p
                        className="studio-test-provenance-detail"
                        data-provenance={provenance.kind}
                        data-inconclusive={provenance.inconclusive ? 'true' : undefined}
                      >
                        {secondaryExecution && (
                          <Badge tone={secondaryExecution.tone} className={`studio-provenance-badge is-${secondaryExecution.kind}`}>
                            {secondaryExecution.label}
                          </Badge>
                        )}
                        <Badge tone={provenance.tone} className={`studio-provenance-badge is-${provenance.kind}`}>
                          {provenance.label}
                        </Badge>
                        <span className="studio-muted">{provenance.description}</span>
                      </p>
                    )}
                    {stepMissingFixtures.length > 0 && (
                      <p className="studio-test-required-fixtures">
                        Pin fixture for:{' '}
                        {stepMissingFixtures.map((fixtureId, idx) => (
                          <span key={fixtureId}>
                            {idx > 0 ? ', ' : null}
                            <code className="mono">{fixtureId}</code>
                          </span>
                        ))}
                      </p>
                    )}
                    {step.error && (
                      <p className="studio-test-error" role="alert">
                        <AlertCircle size={14} aria-hidden="true" />
                        <span>{step.error}</span>
                      </p>
                    )}
                    {step.skippedWrite && run?.executedExternalWrites !== 0 && <p className="studio-muted">The action was not carried out in the test.</p>}
                    {step.output === undefined ? (
                      <><p className="studio-muted">This step returned no result.</p>
                        {step.durationMs !== undefined && <Disclosure summary="For developers"><Disclosure summary="Timing">{stepDurationLabel(step.durationMs)}</Disclosure></Disclosure>}</>
                    ) : (
                      <ResultView key={`${run?.id}:${index}`} value={step.output} timing={step.durationMs} skippedWrite={Boolean(step.skippedWrite)} />
                    )}
                    {step.outputTruncated && <p className="studio-muted">The result was cut short for display.</p>}
                    {canPin && (
                      <button type="button" className="studio-button" onClick={() => void pin(step.nodeId, step.output)}>
                        <span>Save output as test data</span>
                      </button>
                    )}
                    {pinConfirmationVisible(visiblePinState, pinnedValueKey(step.nodeId)) && (
                      <p className="studio-help" role="status">Pinned as test data.</p>
                    )}
                    {visiblePinState?.status === 'error' && <p className="studio-test-error">{visiblePinState.message}</p>}
                          </div>;
      })}
      {run && !stale && run.webhookResponse && (
        <div className="studio-field">
          <span className="studio-field-label">Webhook reply</span>
          <ResultView value={run.webhookResponse} />
        </div>
      )}
      <div className="studio-test-data-bar">
        {onTest && <Button disabled={busy} onClick={onTest}>Test again</Button>}
        <TestDataMenu
          alternate={Boolean(run && steps.some(step => /order/i.test(stepName(step.nodeId))))}
          choice={testData}
          recent={recentEvents}
          disabled={busy}
          onChoose={onChooseTestData}
          onOpenCustomData={onOpenCustomData}
        />
      </div>
    </section>
  );
}
