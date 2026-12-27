'use client';

import { AlertCircle, AlertTriangle, CheckCircle2, CircleHelp, Lightbulb, X } from 'lucide-react';
import { useEffect, useRef } from 'react';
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
      <span>{view.label}</span>
    </button>
  );
}

function FindingItem({
  finding,
  stepName,
  onShowStep,
  onOpenSettings,
  autoFocus,
}: {
  finding: CheckFinding;
  stepName?: string;
  onShowStep: (nodeId: string) => void;
  onOpenSettings?: () => void;
  autoFocus: boolean;
}) {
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
        {finding.section === 'suggestion' && <span className="studio-check-tag">Suggestion</span>}
        {stepName && <span className="studio-check-step">{stepName}</span>}
        <p className="studio-check-message">{finding.message}</p>
        <p className="studio-check-suggestion">{finding.suggestion}</p>
        {finding.nodeId && (
          <button
            ref={showRef}
            type="button"
            className="studio-button studio-check-show"
            onClick={() => onShowStep(finding.nodeId!)}
          >
            Show step
          </button>
        )}
        {finding.action === 'flow-settings' && onOpenSettings && (
          <button
            ref={showRef}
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
  description,
  findings,
  stepName,
  onShowStep,
  onOpenSettings,
  focusId,
}: {
  title: string;
  description: string;
  findings: readonly CheckFinding[];
  stepName: (nodeId: string) => string | undefined;
  onShowStep: (nodeId: string) => void;
  onOpenSettings?: () => void;
  focusId?: string;
}) {
  if (findings.length === 0) return null;
  return (
    <section className="studio-check-section" aria-label={title}>
      <h3>
        {title} <span className="studio-count">{findings.length}</span>
      </h3>
      <p className="studio-muted">{description}</p>
      <ul className="studio-check-list">
        {findings.map(finding => (
          <FindingItem
            key={finding.id}
            finding={finding}
            stepName={findingStepLabel(finding, stepName)}
            onShowStep={onShowStep}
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
  onOpenSettings,
  onClose,
  focusFirstProblem = false,
  focusToken = 0,
  hidden = false,
  flowHref,
}: {
  report: CheckReport;
  stepName: (nodeId: string) => string | undefined;
  onShowStep: (nodeId: string) => void;
  onOpenSettings?: () => void;
  onClose: () => void;
  focusFirstProblem?: boolean;
  focusToken?: number;
  hidden?: boolean;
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
        <h2 tabIndex={-1} data-panel-title>Check</h2>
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
          description="These stop the automation from being published."
          findings={report.mustFix}
          stepName={stepName}
          onShowStep={onShowStep}
          onOpenSettings={onOpenSettings}
          focusId={plainFocus}
        />
        <FindingSection
          title="Worth a look"
          description="The automation can be published with these."
          findings={report.worthALook}
          stepName={stepName}
          onShowStep={onShowStep}
          onOpenSettings={onOpenSettings}
          focusId={plainFocus}
        />
        <FindingSection
          title="Suggestions"
          description="Ideas that can make the automation better."
          findings={report.suggestions}
          stepName={stepName}
          onShowStep={onShowStep}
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
                            {slug}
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
    </aside>
  );
}
