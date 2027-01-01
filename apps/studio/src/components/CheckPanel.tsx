'use client';

import { AlertCircle, AlertTriangle, CheckCircle2, CircleHelp, Lightbulb, X } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { stepName as readableName } from '../lib/run-words';
import { handlePanelEscape } from '../lib/menu-keys';
import {
  checkButtonView,
  sameStartText,
  type CheckFinding,
  type CheckReport,
} from '../lib/check-findings';

export function CheckButton({
  report,
  open,
  onToggle,
}: {
  report: CheckReport;
  open: boolean;
  onToggle: () => void;
}) {
  const view = checkButtonView(report);
  const Icon =
    view.tone === 'error' ? AlertCircle : view.tone === 'warn' ? AlertTriangle : view.tone === 'ok' ? CheckCircle2 : CircleHelp;
  return (
    <button
      type="button"
      className={`studio-check-button is-${view.tone}`}
      aria-pressed={open}
      aria-label={view.label === 'Check' ? 'Check' : `Check: ${view.label}`}
      onClick={onToggle}
    >
      <Icon size={14} aria-hidden="true" />
      <span>{view.tone === 'ok' ? 'Check' : report.state === 'ready' && report.problemCount ? `Check, ${report.problemCount}` : view.label}</span>
    </button>
  );
}

function FindingItem({
  finding,
  stepName,
  onShowStep,
  onAddStep,
  onOpenSettings,
  autoFocus,
}: {
  finding: CheckFinding;
  stepName?: string;
  onShowStep: (nodeId: string) => void;
  onAddStep?: (nodeId: string, port: string) => void;
  onOpenSettings?: () => void;
  autoFocus: boolean;
}) {
  const titles: Record<string, string> = {
    MISSING_ACTION: 'Approval has no action',
    MISSING_TARGET: 'Approval has no target',
    INVALID_EXPIRY: 'Invalid deadline',
    INVALID_AMOUNT: 'Invalid amount',
    DECLINED_END: 'Declined orders just stop',
    NAME_STEP: 'Name the declined path',
  };
  const title = titles[finding.code];
  const message = title ?? finding.message;
  const guidance: Record<string, string> = {
    MISSING_ACTION: 'Set the approval action under For developers or the run will fail.',
    MISSING_TARGET: 'Choose an approval target or the run will fail.',
  };
  const extend = finding.code === 'DECLINED_END' && onAddStep;
  const label = extend ? 'Add step'
    : finding.code === 'NAME_STEP' && onAddStep ? 'Name it'
    : finding.code === 'ACCOUNT_REQUIRED' && onAddStep ? 'Connect'
    : finding.code === 'MIGRATION_REVIEW_REQUIRED' ? 'Review step'
    : finding.code === 'MISSING_ACTION' ? 'Set action'
    : finding.code === 'MISSING_TARGET' ? 'Set target'
    : 'Show step';
  const showRef = useRef<HTMLButtonElement>(null);
  const itemRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!autoFocus) return;
    if (showRef.current) showRef.current.focus();
    else itemRef.current?.focus();
  }, [autoFocus]);
  const Icon = finding.section === 'must-fix' ? AlertCircle : finding.section === 'worth-a-look' ? AlertTriangle : Lightbulb;
  return (
    <li ref={itemRef} tabIndex={-1} className={`studio-check-finding is-${finding.section}`} data-finding-id={finding.id}>
      <Icon size={14} aria-hidden="true" />
      <div className="studio-check-finding-body">
        {stepName && !message.startsWith(stepName + ' ') && <span className="studio-check-step">{stepName}</span>}
        <strong className="studio-check-message">{message}</strong>
        <p className="studio-check-suggestion">{guidance[finding.code] ?? (title && finding.id.startsWith('control:') ? finding.message : finding.suggestion)}</p>
        {finding.nodeId && (
          <button
            ref={showRef}
            title={stepName}
            type="button"
            className="studio-button studio-check-show"
            onClick={() => extend ? extend(finding.nodeId!, 'rejected') : onShowStep(finding.nodeId!)}
          >
            {label}
          </button>
        )}
        {finding.action === 'flow-settings' && onOpenSettings && (
          <button
            ref={showRef}
            title={stepName}
            type="button"
            className="studio-button studio-check-show"
            onClick={onOpenSettings}
          >
            Open this automation&apos;s settings
          </button>
        )}
      </div>
    </li>
  );
}

function findingStepLabel(finding: CheckFinding, stepName: (nodeId: string) => string | undefined): string | undefined {
  if (!finding.nodeId) return undefined;
  const owner = stepName(finding.nodeId);
  if (!finding.innerNodeId) return owner;
  const inner = stepName(finding.innerNodeId);
  return inner && owner ? `${inner} in ${owner}` : (inner ?? owner);
}

function FindingSection({
  title,
  findings,
  stepName,
  onShowStep,
  onAddStep,
  onOpenSettings,
  focusId,
}: {
  title: string;
  findings: readonly CheckFinding[];
  stepName: (nodeId: string) => string | undefined;
  onShowStep: (nodeId: string) => void;
  onAddStep?: (nodeId: string, port: string) => void;
  onOpenSettings?: () => void;
  focusId?: string;
}) {
  if (findings.length === 0) return null;
  const missing = findings.filter(item => item.code === 'ACCOUNT_STATUS_WARNING' &&
    item.nodeId && item.message.includes('not listed in Connected accounts'));
  const grouped = missing.length > 1;
  const remaining = grouped ? findings.filter(item => !missing.includes(item)) : findings;
  return (
    <section className="studio-check-section" aria-label={title}>
      <h3>{title}</h3>
      {findings[0]?.section === 'must-fix' && (
        <p className="text-[0.8125rem] text-ds-dim">These stop the flow from being published.</p>
      )}
      <ul className="studio-check-list">
        {grouped && <li className="studio-check-finding is-worth-a-look">
          <div className="studio-check-finding-body">
            <p>{missing.length} steps use an account that is not in Connected accounts.</p>
            <p>You can publish if the account is set up on the server.</p>
            <div className="flex flex-wrap gap-2">
              {missing.map(item => <button type="button" className="studio-inline-link" key={item.id}
                autoFocus={item.id === focusId} onClick={() => onShowStep(item.nodeId!)}>
                {findingStepLabel(item, stepName) ?? 'Open step'}
              </button>)}
            </div>
          </div>
        </li>}
        {remaining.map(finding => (
          <FindingItem
            key={finding.id}
            finding={finding}
            stepName={findingStepLabel(finding, stepName)}
            onShowStep={onShowStep}
            onAddStep={onAddStep}
            onOpenSettings={onOpenSettings}
            autoFocus={finding.id === focusId}
          />
        ))}
      </ul>
    </section>
  );
}

export function CheckPanel({
  report,
  stepName,
  onShowStep,
  onAddStep,
  onOpenSettings,
  onClose,
  focusFirstProblem = false,
  focusToken = 0,
  hidden = false,
  flowHref,
  onCheckAgain,
}: {
  report: CheckReport;
  stepName: (nodeId: string) => string | undefined;
  onShowStep: (nodeId: string) => void;
  onAddStep?: (nodeId: string, port: string) => void;
  onOpenSettings?: () => void;
  onClose: () => void;
  focusFirstProblem?: boolean;
  focusToken?: number;
  hidden?: boolean;
  onCheckAgain?: () => void;
  flowHref?: (slug: string) => string;
}) {
  const focusId = focusFirstProblem && report.firstProblem ? `${report.firstProblem.id}#${focusToken}` : undefined;
  const plainFocus = focusId ? report.firstProblem!.id : undefined;
  const empty =
    report.state === 'ready' &&
    report.mustFix.length === 0 &&
    report.worthALook.length === 0 &&
    report.suggestions.length === 0 &&
    report.sameStart.length === 0;
  return (
    <aside className="studio-inspector studio-panel studio-check-panel is-floating nokey" aria-label="Check" tabIndex={-1} hidden={hidden} onKeyDown={event => handlePanelEscape(event, onClose)}>
      <div className="studio-panel-header">
        <div><h2 tabIndex={-1} data-panel-title>Check</h2>
          {report.mustFix.length > 0 && <p className="studio-muted">{report.mustFix.length} {report.mustFix.length === 1 ? 'thing' : 'things'} to fix</p>}
        </div>
        <div className="studio-panel-header-end">
          <button type="button" className="studio-icon-button" aria-label="Close check" onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="studio-inspector-body" key={focusId ?? 'check'}>
        {report.state === 'not-run' && (
          <p className="studio-muted" role="status">This automation has not been checked yet.</p>
        )}
        {report.state === 'failed' && (
          <p className="studio-check-unavailable" role="alert">The check could not run. Try again in a moment.</p>
        )}
        {empty && (
          <p className="studio-check-clear" role="status">
            <CheckCircle2 size={14} aria-hidden="true" />
            <span>No problems</span>
          </p>
        )}
        <FindingSection
          title="Must fix"
          findings={report.mustFix}
          stepName={stepName}
          onShowStep={onShowStep}
          onAddStep={onAddStep}
          onOpenSettings={onOpenSettings}
          focusId={plainFocus}
        />
        <FindingSection
          title="Worth a look"
          findings={report.worthALook}
          stepName={stepName}
          onShowStep={onShowStep}
          onAddStep={onAddStep}
          onOpenSettings={onOpenSettings}
          focusId={plainFocus}
        />
        <FindingSection
          title="Suggestions"
          findings={report.suggestions}
          stepName={stepName}
          onShowStep={onShowStep}
          onAddStep={onAddStep}
          onOpenSettings={onOpenSettings}
        />
        {report.suggestionsUnavailable && (
          <p className="studio-muted" role="status">Suggestions are not available right now.</p>
        )}
        {report.sameStart.length > 0 && (
          <section className="studio-check-section" aria-label="Same start">
            <h3>Same start</h3>
            <ul className="studio-check-list">
              {report.sameStart.map(entry => (
                <li key={entry.id} className="studio-check-finding is-same-start">
                  <div className="studio-check-finding-body">
                    <p className="studio-check-message">{sameStartText(entry)}</p>
                    <p className="studio-check-suggestion">{entry.reason}</p>
                    <ul className="studio-check-links">
                      {entry.flows.map(slug => (
                        <li key={slug}>
                          <a className="studio-inline-link" href={flowHref ? flowHref(slug) : `/flows/${encodeURIComponent(slug)}`}>
                            {readableName(slug)}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      {onCheckAgain && <div className="studio-inspector-footer">
        <button type="button" className="studio-button" onClick={onCheckAgain}>Check again</button>
      </div>}
    </aside>
  );
}
