'use client';

import { AlertCircle, ChevronDown, Pin } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  externalEffectMessage,
  externalEffectOf,
  flattenResultRows,
  loopPassLabel,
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
import type { StudioRun } from '../lib/types';

type RecentChoice = Extract<TestDataChoice, { kind: 'recent' }>;

export function TestDataMenu({
  choice,
  recent,
  disabled,
  onChoose,
  onOpenCustomData,
}: {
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
        className="studio-button"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(value => !value)}
      >
        <span>{testDataLabel(choice)}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <ul className="studio-menu" role="menu" aria-label="Test data">
          <li role="none">
            <button type="button" role="menuitemradio" aria-checked={choice.kind === 'sample'} onClick={() => pick({ kind: 'sample' })}>
              Sample event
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
                {entry.label}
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
              Your own data…
            </button>
          </li>
        </ul>
      )}
    </div>
  );
}

function ResultView({ value }: { value: unknown }) {
  const [view, setView] = useState<'table' | 'json'>('table');
  const flattened = flattenResultRows(value);
  const rows = flattened.rows;
  const notice = truncationNotice(flattened);
  return (
    <div className="studio-test-result">
      <div className="studio-segmented" role="group" aria-label="Result view">
        <button type="button" className="studio-segment-btn" aria-pressed={view === 'table'} onClick={() => setView('table')}>
          Table
        </button>
        <button type="button" className="studio-segment-btn" aria-pressed={view === 'json'} onClick={() => setView('json')}>
          JSON
        </button>
      </div>
      {view === 'table' ? (
        <>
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
                <th scope="row" className="mono">{row.name}</th>
                <td>{row.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {notice && <p className="studio-muted" role="status">{notice}</p>}
        </>
      ) : (
        <pre className="studio-test-output mono">{JSON.stringify(value ?? null, null, 2)}</pre>
      )}
    </div>
  );
}

export function TestResultsPanel({
  run,
  stale,
  busy,
  selectedNodeId,
  selectedIndex,
  stepName,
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
  run: StudioRun | null;
  stale: boolean;
  busy: boolean;
  selectedNodeId: string;
  selectedIndex: number | null;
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
      <div className="studio-test-data-bar">
        <TestDataMenu
          choice={testData}
          recent={recentEvents}
          disabled={busy}
          onChoose={onChooseTestData}
          onOpenCustomData={onOpenCustomData}
        />
      </div>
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
          <h3>Workflow changed since last test</h3>
          <p className="studio-muted">Those results came from an earlier version of this workflow. Press Test to see what each step does now.</p>
        </div>
      )}
      {run && !stale && steps.length === 0 && run.errorSummary && (
        <p className="studio-test-error" role="alert">
          <AlertCircle size={14} aria-hidden="true" />
          <span>Test run failed before any step ran. {run.errorSummary}</span>
        </p>
      )}
      {steps.length > 0 && (
        <ol className="studio-test-steps" aria-label="Steps in the order they ran">
          {steps.map((step, index) => {
            const selected = index === activeIndex;
            const canPin = editable && Boolean(onPinOutput) && step.output !== undefined && step.output !== null;
            return (
              <li key={`${step.nodeId}-${step.attempt ?? 1}-${index}`} className={selected ? 'is-selected' : undefined}>
                <button
                  type="button"
                  className="studio-test-step"
                  aria-pressed={selected}
                  onClick={() => onSelectStep(step.nodeId, index)}
                >
                  <span className="studio-test-step-name">{stepName(step.nodeId)}</span>
                  {loopPassLabel(steps, index, stepOwner) && (
                    <span className="studio-test-step-pass">{loopPassLabel(steps, index, stepOwner)}</span>
                  )}
                  {step.usedPinData && <span className="studio-test-step-note">Pinned data</span>}
                  {stepDurationLabel(step.durationMs) && (
                    <span className="studio-test-step-note mono">{stepDurationLabel(step.durationMs)}</span>
                  )}
                  <span className={`studio-node-status is-${step.status}`}>{stepStateWord(step.status)}</span>
                </button>
                {selected && (
                  <div className="studio-test-step-detail">
                    {step.error && (
                      <p className="studio-test-error" role="alert">
                        <AlertCircle size={14} aria-hidden="true" />
                        <span>{step.error}</span>
                      </p>
                    )}
                    {step.skippedWrite && <p className="studio-muted">The action was not carried out in the test.</p>}
                    {step.output === undefined ? (
                      <p className="studio-muted">This step returned no result.</p>
                    ) : (
                      <ResultView key={`${run?.id}:${index}`} value={step.output} />
                    )}
                    {step.outputTruncated && <p className="studio-muted">The result was cut short for display.</p>}
                    {canPin && (
                      <button type="button" className="studio-button" onClick={() => void pin(step.nodeId, step.output)}>
                        <Pin size={13} aria-hidden="true" />
                        <span>Pin this output</span>
                      </button>
                    )}
                    {pinConfirmationVisible(visiblePinState, pinnedValueKey(step.nodeId)) && (
                      <p className="studio-help" role="status">Pinned as test data.</p>
                    )}
                    {visiblePinState?.status === 'error' && <p className="studio-test-error">{visiblePinState.message}</p>}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {notReached.length > 0 && (
        <ul className="studio-test-steps studio-test-not-reached" aria-label="Steps that did not run">
          {notReached.map(nodeId => (
            <li key={nodeId}>
              <button type="button" className="studio-test-step" onClick={() => onSelectStep(nodeId, -1)}>
                <span className="studio-test-step-name">{stepName(nodeId)}</span>
                <span className="studio-node-status is-not-reached">Not reached</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {run && !stale && run.executedExternalWrites === 0 && (
        <p className="studio-muted">No action outside Archway was carried out.</p>
      )}
      {run && !stale && run.webhookResponse && (
        <div className="studio-field">
          <span className="studio-field-label">Webhook reply</span>
          <ResultView value={run.webhookResponse} />
        </div>
      )}
    </section>
  );
}
