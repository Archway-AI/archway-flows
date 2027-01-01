'use client';

import { stepName } from '../lib/run-words';
import { EditorSelect } from './EditorSelect';
import { Disclosure, Button, DataTable, Badge, Card, CardHeader, CardTitle, CardContent } from '@archwayai/ui/ui';

import type { N8nCredentialMapping } from '@archwayai/flows-config';
import type { PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import type { OpenApiAuthKind } from '@archwayai/flows-extensions/openapi-pack';
import { AlertCircle, ArrowRight, CheckCircle2, ExternalLink, RefreshCw, ShieldCheck, TriangleAlert, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  applyImportAccounts,
  chooseImportAccount,
  describeImportIssue,
  formatMigrationAssessmentSummary,
  importNotices,
  commitImportedStudioFlow,
  formatConnectPackJson,
  IMPORT_GRAPH_LIMITS,
  MAX_IMPORT_FILE_BYTES,
  plainImportText,
  previewStudioImport,
  resolveImportAccounts,
  seedImportAccountDrafts,
  summarizeImportReach,
  importNodeTypes,
  syncCredentialRefProfile,
  serviceLabelFor,
  type CredentialMappingDraft,
  type CredentialMappingRowState,
  type ImportAccountNeed,
  type ImportAccountRow,
  type ImportAccountStep,
  type ImportGraphPreview,
  type ImportPlaceholderWarning,
  type ImportTurnedOffStep,
  type ImportReachSummary,
  type LiquidTranslationPreviewRow,
  type MigrationAssessment,
  type StudioImportTab,
} from '../lib/import-flow';
import { isSlugConflictError } from '../lib/overview';
import { handleTablistKeyDown } from '../lib/tabs';
import type { StudioDataSource, StudioFlow } from '../lib/types';
import type { ConnectedAccount, ConnectedAccountsResult } from '../lib/wave5c-api';
import { useStudioOperations } from '../lib/studio-session';
import '../wave5c.css';

const IMPORT_TABS: readonly StudioImportTab[] = ['n8n', 'shopify', 'openapi'];
const NO_CREDENTIAL_MAPPINGS: readonly N8nCredentialMapping[] = [];
const LIQUID_ROWS_SHOWN = 24;
const PLACEHOLDERS_SHOWN = 20;
const GRAPH_MARGIN = 8;

export type ConnectedAccountsState =
  | { readonly phase: 'loading' }
  | { readonly phase: 'ok'; readonly accounts: readonly ConnectedAccount[] }
  | { readonly phase: 'unavailable'; readonly reason: string };

export function buildConnectionsHref(connectConsoleUrl: string | undefined): string {
  if (!connectConsoleUrl) return '/settings';
  try {
    const base = new URL(connectConsoleUrl);
    if (base.protocol !== 'https:' && base.protocol !== 'http:') return '/settings';
    return `${base.origin}${base.pathname.replace(/\/+$/, '')}/connect/federation`;
  } catch {
    return '/settings';
  }
}

function stepList(steps: readonly ImportAccountStep[]): string {
  const titles = steps.map(step => step.title);
  if (titles.length <= 1) return titles[0] ?? '';
  return `${titles.slice(0, -1).join(', ')} and ${titles[titles.length - 1]}`;
}

function AccountRow({
  row,
  placeholderIds,
  baseId,
  index,
  accountsState,
  connectionsHref,
  disabled,
  onChooseAccount,
}: {
  row: ImportAccountRow;
  placeholderIds: ReadonlySet<string>;
  baseId: string;
  index: number;
  accountsState: ConnectedAccountsState;
  connectionsHref: string;
  disabled: boolean;
  onChooseAccount: (row: ImportAccountRow, profileSlug: string) => void;
}) {
  const selectId = `${baseId}-account-${index}`;
  const { need } = row;
  const placeholders = need.steps.filter(step => placeholderIds.has(step.nodeId));
  const options = row.fits.length > 0 ? row.fits : row.others;
  const chosenAccountObj = accountsState.phase === 'ok' && row.chosen !== ''
    ? accountsState.accounts.find(a => a.profileSlug === row.chosen)
    : undefined;
  const rowReady = row.chosen !== '' && !row.needsSignIn;
  const statusLabel = row.chosen === ''
    ? 'Needs an account'
    : row.connected
      ? 'Connected'
      : row.needsSignIn
        ? 'Needs a new sign-in'
        : chosenAccountObj?.status === 'unknown'
          ? 'Not checked yet'
          : 'Check account';
  return (
    <li className={`w5c-import-credential${rowReady ? ' is-ready' : ' is-attention'}`}>
      <div className="w5c-import-credential-head">
        <span className={row.needsSignIn || row.chosen ? 'w5c-import-status' : 'studio-sr-only'}>
          {rowReady ? <CheckCircle2 size={14} aria-hidden="true" /> : <AlertCircle size={14} aria-hidden="true" />}
          <span>{statusLabel}</span>
        </span>
        <span>{need.serviceLabel}</span>
        <span className="studio-sr-only">{`Used by ${stepList(need.steps)}`}</span>
      </div>
      {placeholders.length > 0 && (
        <p className="studio-muted [overflow-wrap:anywhere]">
          {placeholders.length === 1
            ? `“${stepList(placeholders)}” is a placeholder. Choosing an account won’t make it run. Replace or remove it before publishing.`
            : `${stepList(placeholders)} are placeholders. Choosing an account won’t make them run. Replace or remove them before publishing.`}
        </p>
      )}
      {accountsState.phase === 'ok' && (
        <label className="studio-field" data-unassigned={!row.chosen} htmlFor={selectId}>
          <span className="studio-sr-only">
            {row.fits.length > 0 ? 'Account' : 'Or choose another connected account'}
          </span>
          <EditorSelect
            id={selectId}
            disabled={disabled || !options.length}
            value={row.chosen}
            onValueChange={value => onChooseAccount(row, value)}
            options={[{ value: '', label: 'Choose later' }, ...options.map(account => ({
              value: account.profileSlug,
              label: options.some(other => other !== account && other.displayName === account.displayName)
                ? `${account.displayName} (${account.profileSlug})` : account.displayName,
            }))]}
          />
        </label>
      )}
      {accountsState.phase === 'ok' && ((row.chosen === '' && row.fits.length === 0) || row.needsSignIn) && (
        <a className="studio-button w5c-import-connect" href={connectionsHref} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={13} aria-hidden="true" />
          <span>{row.needsSignIn ? 'Sign in again in Connections' : `Connect ${need.serviceLabel}`}</span>
        </a>
      )}
    </li>
  );
}

function importedStepName(type: string) {
  const names: Record<string, string> = {
    manual: 'Manual', http_request: 'Web request', branch: 'Check', noop: 'No action',
    approval: 'Ask for approval', connect_tool: 'Outside tool', hold_until: 'Wait for an event',
  };
  return names[type] ?? stepName(type);
}

function OtherNeedRow({ need }: { need: ImportAccountNeed }) {
  return (
    <li className="w5c-import-credential">
      <div className="w5c-import-credential-head">
        <span className="w5c-import-status">
          <span>Not used</span>
        </span>
        <span>{need.serviceLabel}</span>
        <span className="studio-muted">{`On ${stepList(need.steps)}`}</span>
      </div>
    </li>
  );
}

function CredentialFields({ developerRows, onDeveloperChange, disabled }: {
  developerRows: readonly CredentialMappingRowState[];
  onDeveloperChange: (draft: CredentialMappingDraft) => void;
  disabled: boolean;
}) {
  const baseId = useId();
  return (
        <ul className="w5c-import-credentials">
          {developerRows.map((row, index) => {
            const errorId = `${baseId}-error-${index}`;
            return (
              <li key={row.mapping.id} className="w5c-import-credential">
                <div className="w5c-import-credential-head">
                  <strong>{row.mapping.n8nNodeName}</strong>
                  <span className="studio-muted">{serviceLabelFor(row.mapping)}</span>
                  {row.mapping.targetFlowNodeId === '' && <span className="studio-muted">Step not imported</span>}
                </div>
                <div className="studio-two-col">
                  <label className="studio-field">
                    <span className="studio-field-label">Connect profile</span>
                    <input
                      className="studio-input"
                      spellCheck={false}
                      autoComplete="off"
                      disabled={disabled}
                      aria-invalid={!row.ready}
                      aria-describedby={row.error ? errorId : undefined}
                      value={row.draft.connectProfile}
                      onChange={event => onDeveloperChange(syncCredentialRefProfile(row.draft, event.target.value))}
                    />
                  </label>
                  <div>
                    <code>{row.mapping.credentialType}</code>
                    <label className="studio-field">
                    <span className="studio-field-label">Reference</span>
                    <input
                      className="studio-input"
                      spellCheck={false}
                      autoComplete="off"
                      disabled={disabled}
                      aria-invalid={!row.ready}
                      aria-describedby={row.error ? errorId : undefined}
                      placeholder={`connect:${row.draft.connectProfile || 'profile'}/key`}
                      value={row.draft.credentialRef}
                      onChange={event => onDeveloperChange({ ...row.draft, credentialRef: event.target.value })}
                    />
                    </label>
                  </div>
                </div>
                {row.error && (
                  <p id={errorId} className="w5c-import-inline-error" role="alert">
                    {row.error}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
  );
}

export function CredentialMappingChecklist({
  rows,
  otherNeeds = [],
  placeholderWarnings = [],
  developerRows,
  accountsState,
  connectionsHref = '/settings',
  blockingError = '',
  disabled = false,
  triggerSignInExcluded = false,
  onChooseAccount,
  onDeveloperChange,
  onCheckAgain,
}: {
  rows: readonly ImportAccountRow[];
  otherNeeds?: readonly ImportAccountNeed[];
  placeholderWarnings?: readonly ImportPlaceholderWarning[];
  developerRows: readonly CredentialMappingRowState[];
  accountsState: ConnectedAccountsState;
  connectionsHref?: string;
  blockingError?: string;
  disabled?: boolean;
  triggerSignInExcluded?: boolean;
  onChooseAccount: (row: ImportAccountRow, profileSlug: string) => void;
  onDeveloperChange: (draft: CredentialMappingDraft) => void;
  onCheckAgain?: () => void;
}) {
  const baseId = useId();
  const placeholderIds = new Set(placeholderWarnings.map(warning => warning.nodeId));
  const chosenCount = rows.filter(row => row.chosen !== '').length;
  const signInCount = rows.filter(row => row.needsSignIn).length;
  const unusedNeeds = otherNeeds.filter(need => need.kind === 'unused');
  const hasAiNeed = otherNeeds.some(need => need.kind === 'ai');
  const hasUnbroughtNeed = otherNeeds.some(need => need.kind === 'unbrought');
  const waiting = rows.filter(row => row.chosen === '' || row.needsSignIn).flatMap(row => row.need.steps);
  return (
    <section className="w5c-import-section" aria-labelledby={`${baseId}-title`}>
      <div className="studio-field-heading">
        <span id={`${baseId}-title`} className="studio-field-label">
          Accounts
        </span>
        {rows.length > 0 && (
          <span className="studio-sr-only">
            {chosenCount} of {rows.length} chosen
            {signInCount > 0 && `, ${signInCount} ${signInCount === 1 ? 'needs' : 'need'} a new sign-in`}
          </span>
        )}
        {onCheckAgain && (
          <button type="button" className="studio-button" disabled={disabled || accountsState.phase === 'loading'} onClick={onCheckAgain}>
            <RefreshCw size={13} aria-hidden="true" />
            <span>Check again</span>
          </button>
        )}
      </div>
      {accountsState.phase === 'loading' && (
        <p className="studio-muted" role="status">
          Loading connected accounts…
        </p>
      )}
      {accountsState.phase === 'unavailable' && (
        <p className="studio-muted" role="status">
          {`${accountsState.reason} You can still finish the import and choose accounts later.`}
        </p>
      )}
      {rows.length > 0 && (
        <ul className="w5c-import-credentials">
          {rows.map((row, index) => (
            <AccountRow
              key={row.need.key}
              placeholderIds={placeholderIds}
              row={row}
              baseId={baseId}
              index={index}
              accountsState={accountsState}
              connectionsHref={connectionsHref}
              disabled={disabled}
              onChooseAccount={onChooseAccount}
            />
          ))}
        </ul>
      )}
      {unusedNeeds.length > 0 && (
        <ul className="w5c-import-credentials">
          {unusedNeeds.map(need => (
            <OtherNeedRow key={need.key} need={need} />
          ))}
        </ul>
      )}
      {hasAiNeed && (
        <p className="studio-muted">
          {"AI steps use the automation's account. Set it in this automation's settings."}
        </p>
      )}
      {hasUnbroughtNeed && (
        <p className="studio-muted">
          The key typed into this step is not brought in. Set the sign-in in the step.
        </p>
      )}
      {triggerSignInExcluded && (
        <p className="studio-muted">
          {"The trigger's sign-in is not brought in. Set it up in the trigger step."}
        </p>
      )}
      {rows.length > 1 && (
        <p className="studio-muted">
          An automation can use one account for its web requests.
        </p>
      )}
      {waiting.length > 0 && (
        <p className="studio-muted">
          {`${waiting.length === 1 ? '1 step still needs' : `${waiting.length} steps still need`} an account. The draft opens anyway, and Check lists ${waiting.length === 1 ? 'it' : 'them'}. Only publishing waits.`}
        </p>
      )}
      {blockingError && (
        <p className="w5c-import-inline-error" role="status">
          {blockingError}
        </p>
      )}
      {developerRows.length > 0 && (
        <Disclosure className="w5c-import-developers" open={Boolean(blockingError)} summary="For developers">
          <CredentialFields {...{ developerRows, onDeveloperChange, disabled }} />
      </Disclosure>
      )}
    </section>
  );
}

export function LiquidTranslationTable({ rows }: { rows: readonly LiquidTranslationPreviewRow[] }) {
  const shown = rows.slice(0, LIQUID_ROWS_SHOWN);
  return (
    <section className="w5c-import-section">
      <span className="studio-field-label">Translated text ({rows.length})</span>
      <div className="w5c-import-table-wrap">
        <table className="w5c-import-liquid">
          <thead>
            <tr>
              <th scope="col">In Shopify Flow</th>
              <th scope="col">In this automation</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row, index) => (
              <tr key={index}>
                {row.withheld ? (
                  <td colSpan={2} className="studio-muted">
                    Expression withheld because it looks like it holds a credential.
                  </td>
                ) : (
                  <>
                    <td>
                      <code className="mono">{row.source}</code>
                    </td>
                    <td>
                      {row.targetKind === 'quickjs' && <span className="w5c-import-kind">Code</span>}
                      {row.targetKind === 'unsupported' && (
                        <span className="w5c-import-kind is-unsupported">Not translated</span>
                      )}
                      {row.target && <code className="mono">{row.target}</code>}
                      {row.warnings.length > 0 && (
                        <ul className="w5c-import-row-warnings">
                          {row.warnings.map((warning, warningIndex) => (
                            <li key={warningIndex}>{plainImportText(warning, 'This part could not be translated.')}</li>
                          ))}
                        </ul>
                      )}
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > shown.length && (
        <p className="studio-muted">
          Showing {shown.length} of {rows.length} translations.
        </p>
      )}
    </section>
  );
}

export function PlaceholderStepList({ warnings }: { warnings: readonly ImportPlaceholderWarning[] }) {
  const count = warnings.length;
  return (
    <section className="w5c-import-section w5c-import-placeholders">
      <span className="w5c-import-placeholder-head">
        <TriangleAlert size={14} aria-hidden="true" />
        <span className="studio-field-label">Steps to replace</span>
      </span>
      <p>
        {count === 1
          ? '1 unresolved migration placeholder blocks publishing until you replace or remove it.'
          : `${count} unresolved migration placeholders block publishing until you replace or remove them.`}
        {' '}Placeholders do nothing.
        {count > PLACEHOLDERS_SHOWN && ` Showing the first ${PLACEHOLDERS_SHOWN} of ${count} placeholders.`}
      </p>
      <ul className="studio-issue-list">
        {warnings.slice(0, PLACEHOLDERS_SHOWN).map(warning => (
          <li key={warning.nodeId}>
            <strong>{warning.title}</strong>: {plainImportText(warning.message, 'This step blocks publishing until you replace or remove it.')}
          </li>
        ))}
      </ul>
    </section>
  );
}

function turnedOffStepText(step: ImportTurnedOffStep, refused: boolean): string {
  if (refused) return 'This step was turned off in the file. Nothing from this file is saved.';
  if (!step.reviewReason) return describeImportIssue({ code: 'N8N_DISABLED_NODE', message: '' }, 'warning');
  return `This step was turned off in the file, but it needs review, so it blocks publishing. ${step.reviewReason} Replace it or remove it before publishing.`;
}

export function TurnedOffStepList({ steps, refused = false }: { steps: readonly ImportTurnedOffStep[]; refused?: boolean }) {
  const count = steps.length;
  const reviewFirst = [...steps.filter(step => step.reviewReason), ...steps.filter(step => !step.reviewReason)];
  return (
    <section className="w5c-import-section">
      <span className="studio-field-label">Turned-off steps</span>
      {count > PLACEHOLDERS_SHOWN && <p>{`Showing the first ${PLACEHOLDERS_SHOWN} of ${count} turned-off steps.`}</p>}
      <ul className="studio-issue-list">
        {reviewFirst.slice(0, PLACEHOLDERS_SHOWN).map(step => (
          <li key={step.nodeId}>
            <strong>{step.title}</strong>: {turnedOffStepText(step, refused)}
          </li>
        ))}
      </ul>
    </section>
  );
}

function formatTranslatedStepType(translatedType: string): string {
  if (translatedType.startsWith('connect_tool:')) {
    return `${importedStepName('connect_tool')} · ${stepName(translatedType.slice('connect_tool:'.length))}`;
  }
  return importedStepName(translatedType);
}

export function MigrationAssessmentCard({
  assessment,
  sourceLabel,
  accountsNeeded,
  executedExternalWrites = 0,
}: {
  assessment: MigrationAssessment;
  sourceLabel: string;
  accountsNeeded?: number;
  executedExternalWrites?: number;
}) {
  const effectiveAccountsNeeded = accountsNeeded ?? assessment.accountsRequiredCount;
  const summaryLine = formatMigrationAssessmentSummary(assessment, { accountsNeeded: effectiveAccountsNeeded });
  const badgeTone =
    assessment.status === 'blocked' ? 'bad' : assessment.status === 'needs_review' ? 'warn' : 'ok';
  const badgeLabel =
    assessment.status === 'blocked'
      ? 'Activation blocked'
      : assessment.status === 'needs_review'
        ? 'Needs review'
        : 'Migration complete';
  const readyAccountNote =
    assessment.status === 'ready'
      ? 'Workflow structure translated cleanly; live provider accounts still govern activation.'
      : undefined;

  return (
    <section
      className={`w5c-import-section w5c-migration-card is-${assessment.status}`}
      aria-label="Migration assessment"
    >
      <div className="w5c-migration-head">
        <span className="studio-field-label">Migration assessment</span>
        <Badge tone={badgeTone} title={readyAccountNote}>
          {badgeLabel}
        </Badge>
      </div>
      <p className="w5c-migration-summary">{summaryLine}</p>
      {readyAccountNote && <p className="w5c-migration-note studio-muted">{readyAccountNote}</p>}
      <p className="w5c-migration-dryrun">
        <ShieldCheck size={14} aria-hidden="true" />
        <span>
          {executedExternalWrites === 0
            ? 'No external writes performed'
            : `${executedExternalWrites} external ${executedExternalWrites === 1 ? 'write' : 'writes'} performed`}
        </span>
      </p>
      {assessment.stepDiffs.length > 0 && (
        <Disclosure
          className="w5c-migration-map"
          open={assessment.activationBlocked ? true : undefined}
          summary={`Step-by-step migration map (${assessment.stepDiffs.length})`}
        >
          <div className="w5c-import-table-wrap">
            <table className="w5c-import-liquid w5c-migration-table" aria-label="Step-by-step migration map">
              <thead>
                <tr>
                  <th scope="col">{`In ${sourceLabel}`}</th>
                  <th scope="col" aria-hidden="true" />
                  <th scope="col">In Archway</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {assessment.stepDiffs.map((diff, index) => {
                  const statusTone =
                    diff.status === 'placeholder' ? 'bad' : diff.status === 'manual_review' ? 'warn' : 'ok';
                  const statusText =
                    diff.status === 'placeholder'
                      ? 'Placeholder'
                      : diff.status === 'manual_review'
                        ? 'Needs adaptation'
                        : 'Translated';
                  return (
                    <tr key={`${diff.translatedId}-${index}`}>
                      <td>
                        <strong>{diff.sourceName}</strong>
                        <span className="block studio-muted mono">{diff.sourceType}</span>
                      </td>
                      <td className="w5c-migration-arrow" aria-hidden="true">
                        <ArrowRight size={13} />
                      </td>
                      <td>
                        <span>{formatTranslatedStepType(diff.translatedType)}</span>
                        <span className="block studio-muted mono">{diff.translatedId}</span>
                      </td>
                      <td>
                        <Badge tone={statusTone}>{statusText}</Badge>
                        {diff.note && <p className="w5c-migration-note studio-muted">{diff.note}</p>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Disclosure>
      )}
    </section>
  );
}

export function ImportReachList({ reach }: { reach: ImportReachSummary }) {
  if (reach.hosts.length === 0 && reach.openDestinations.length === 0 && reach.codeSteps.length === 0) return null;
  return (
    <section className="w5c-import-section" aria-label="What this brings in">
      <span className="studio-field-label">What this brings in</span>
      <ul className="studio-issue-list">
        {reach.hosts.map(host => (
          <li key={`host-${host}`}>{`Sends data to ${host}`}</li>
        ))}
        {reach.openDestinations.map(title => (
          <li key={`open-${title}`}>{`Sends data to an address worked out while it runs: ${title}`}</li>
        ))}
        {reach.codeSteps.map(title => (
          <li key={`code-${title}`}>{`Contains code: ${title}`}</li>
        ))}
      </ul>
    </section>
  );
}

export function ImportGraphPreviewSvg({ graph }: { graph: ImportGraphPreview }) {
  const markerId = `w5c-import-arrow-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`;
  const { nodeWidth, nodeHeight, maxNodes } = IMPORT_GRAPH_LIMITS;
  const label = `Workflow preview: ${graph.stepCount} ${graph.stepCount === 1 ? 'step' : 'steps'}`;
  const width = graph.width + GRAPH_MARGIN * 2;
  const height = graph.height + GRAPH_MARGIN * 2;
  return (
    <section className="w5c-import-section">
      <span className="studio-field-label">Graph preview</span>
      <div className="w5c-import-graph">
        <svg
          role="img"
          aria-label={label}
          className="w5c-import-graph-svg"
          width={width}
          height={height}
          viewBox={`${-GRAPH_MARGIN} ${-GRAPH_MARGIN} ${width} ${height}`}
        >
          <title>{label}</title>
          <defs>
            <marker id={markerId} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M 0 0 L 8 4 L 0 8 z" className="w5c-import-graph-arrow" />
            </marker>
          </defs>
          {graph.edges.map((edge, index) => (
            <path
              key={`${edge.from}-${edge.port}-${edge.to}-${index}`}
              d={edge.path}
              className="w5c-import-graph-edge"
              markerEnd={`url(#${markerId})`}
            />
          ))}
          {graph.nodes.map(node => {
            const badge = node.role === 'trigger' ? 'Trigger' : node.role === 'placeholder' ? 'Placeholder' : '';
            return (
              <g
                key={node.id}
                className={`w5c-import-graph-node is-${node.role}`}
                transform={`translate(${node.x} ${node.y})`}
              >
                <title>{`${node.label} (${node.type || node.id})`}</title>
                <rect className="w5c-import-graph-rect" width={nodeWidth} height={nodeHeight} rx={8} />
                {badge && (
                  <text className="w5c-import-graph-badge" x={10} y={12}>
                    {badge}
                  </text>
                )}
                <text className="w5c-import-graph-label" x={10} y={badge ? 27 : nodeHeight / 2 + 4}>
                  {node.label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <p className="studio-muted w5c-import-graph-caption">
        Trigger {graph.triggerLabel} with {graph.stepCount} {graph.stepCount === 1 ? 'step' : 'steps'}.
        {graph.truncated && ` Showing first ${maxNodes} steps.`}
      </p>
    </section>
  );
}

const TAB_LABELS: Readonly<Record<StudioImportTab, string>> = {
  n8n: 'n8n',
  shopify: 'Shopify Flow',
  openapi: 'API file',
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
  initialText?: string;
  initialFileName?: string;
  initialAddress?: string;
  onClose: () => void;
  onImportedFlow: (flow: StudioFlow, details?: ImportedFlowDetails) => void;
  loadConnectedAccounts?: () => Promise<ConnectedAccountsResult>;
  connectConsoleUrl?: string;
  connectTools?: readonly PinnedConnectToolDescriptor[];
}

export interface ImportedFlowDetails {
  readonly stepsNeedingAccount: readonly ImportAccountStep[];
}

function toAccountsState(result: ConnectedAccountsResult): ConnectedAccountsState {
  return result.status === 'ok' ? { phase: 'ok', accounts: result.accounts } : { phase: 'unavailable', reason: result.reason };
}

export function ImportFlowModal({
  open,
  dataSource,
  initialTab = 'n8n',
  initialText = '',
  initialFileName = '',
  initialAddress = '',
  onClose,
  onImportedFlow,
  loadConnectedAccounts,
  connectConsoleUrl,
  connectTools,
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
  const [accountsState, setAccountsState] = useState<ConnectedAccountsState>({ phase: 'loading' });
  const accountsSeqRef = useRef(0);
  const operations = useStudioOperations();
  const loadAccountsRef = useRef(loadConnectedAccounts ?? operations.fetchConnectedAccounts);
  loadAccountsRef.current = loadConnectedAccounts ?? operations.fetchConnectedAccounts;

  function refreshAccounts() {
    const seq = ++accountsSeqRef.current;
    setAccountsState({ phase: 'loading' });
    loadAccountsRef.current().then(
      result => {
        if (seq === accountsSeqRef.current) setAccountsState(toAccountsState(result));
      },
      (reason: unknown) => {
        if (seq !== accountsSeqRef.current) return;
        setAccountsState({
          phase: 'unavailable',
          reason: reason instanceof Error && reason.message ? reason.message : 'Connected accounts could not be loaded.',
        });
      },
    );
  }

  useEffect(() => {
    if (open) refreshAccounts();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setRawText(initialText);
    setRawBytes(undefined);
    setFileName(initialFileName);
    setFileError('');
    setSlugOverride(initialAddress);
    setPrefixOverride('');
    setAuthKindOverride('');
    setCommitError('');
    setCopyNotice('');
  }, [open, initialTab, initialText, initialAddress, initialFileName]);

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
      ...(connectTools && connectTools.length > 0 ? { toolDescriptors: connectTools } : {}),
    });
  }, [tab, rawText, rawBytes, slugOverride, prefixOverride, authKindOverride, connectTools]);

  const credentialMappings =
    preview?.kind === 'flow' ? preview.credentialMappings : NO_CREDENTIAL_MAPPINGS;
  const connectedAccounts = accountsState.phase === 'ok' ? accountsState.accounts : null;
  const credentialKey = useMemo(() => JSON.stringify(credentialMappings), [credentialMappings]);
  const accountsKey = useMemo(() => JSON.stringify(connectedAccounts), [connectedAccounts]);
  const previewTriggerId = preview?.kind === 'flow' && preview.definition?.trigger?.id
    ? String(preview.definition.trigger.id)
    : undefined;
  const previewNodeTypes = useMemo(
    () => importNodeTypes(preview?.kind === 'flow' ? preview.definition : null),
    [preview],
  );
  const [credentialDraftKey, setCredentialDraftKey] = useState(credentialKey);
  const [accountsDraftKey, setAccountsDraftKey] = useState(accountsKey);
  const [credentialDrafts, setCredentialDrafts] = useState<Record<string, CredentialMappingDraft>>(() =>
    seedImportAccountDrafts(credentialMappings, connectedAccounts, undefined, previewTriggerId, previewNodeTypes),
  );
  if (credentialDraftKey !== credentialKey) {
    setCredentialDraftKey(credentialKey);
    setAccountsDraftKey(accountsKey);
    setCredentialDrafts(seedImportAccountDrafts(credentialMappings, connectedAccounts, undefined, previewTriggerId, previewNodeTypes));
  } else if (accountsDraftKey !== accountsKey) {
    setAccountsDraftKey(accountsKey);
    setCredentialDrafts(seedImportAccountDrafts(credentialMappings, connectedAccounts, credentialDrafts, previewTriggerId, previewNodeTypes));
  }
  const accountState = useMemo(
    () => resolveImportAccounts(credentialMappings, connectedAccounts, credentialDrafts, previewTriggerId, previewNodeTypes),
    [credentialMappings, connectedAccounts, credentialDrafts, previewTriggerId, previewNodeTypes],
  );

  const showsSteps = preview?.kind === 'flow' && preview.ok && preview.graph && !preview.graph.truncated;
  const allPlaceholdersInTable = Boolean(
    showsSteps &&
      preview.placeholderWarnings.every(warning =>
        preview.graph!.nodes.some(node => node.id === warning.nodeId && node.role === 'placeholder'),
      ),
  );
  const turnedOffCount = preview?.kind === 'flow' ? preview.turnedOffSteps.length : 0;
  const reviewOffCount = preview?.kind === 'flow' ? preview.turnedOffSteps.filter(step => step.reviewReason).length : 0;
  const quietOffCount = turnedOffCount - reviewOffCount;
  const allTurnedOffInTable = Boolean(
    showsSteps && preview.turnedOffSteps.every(step => preview.graph!.nodes.some(node => node.id === step.nodeId)),
  );
  const notices = importNotices(preview?.warnings ?? [], {
    replacements: Boolean(
      preview?.kind === 'flow' &&
        allPlaceholdersInTable &&
        (preview.placeholderWarnings.length > 0 || preview.fallbackNodes > 0),
    ),
    accounts: Boolean(showsSteps && preview.credentialMappings.length && accountState.triggerSignInExcluded && accountState.rows.length),
  });
  const reach = useMemo(
    () => summarizeImportReach(preview && preview.kind === 'flow' ? preview.definition : null),
    [preview],
  );

  if (!open) return null;

  async function loadFile(file: File | undefined) {
    if (!file) return;
    const seq = ++fileLoadSeqRef.current;
    setFileError('');
    setCommitError('');
    setCopyNotice('');
    setRawText('');
    setRawBytes(undefined);
    setFileName(file.name);
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      setFileError(`File "${file.name}" exceeds the 1 MiB import limit.`);
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (fileLoadSeqRef.current !== seq) return;
      setRawBytes(bytes);
      setRawText(new TextDecoder().decode(bytes));
    } catch {
      if (fileLoadSeqRef.current !== seq) return;
      setFileError(`Unable to read "${file.name}".`);
    }
  }

  async function handleCreateWorkflow() {
    if (
      busyRef.current ||
      fileError ||
      !preview ||
      preview.kind !== 'flow' ||
      !preview.ok ||
      !preview.definition ||
      accountState.blockingError
    ) {
      return;
    }
    let definition = preview.definition;
    let stepsNeedingAccount: readonly ImportAccountStep[] = [];
    if (preview.credentialMappings.length > 0) {
      const mapped = applyImportAccounts(definition, preview.credentialMappings, connectedAccounts, credentialDrafts);
      if (mapped.ok) {
        definition = mapped.definition;
        stepsNeedingAccount = mapped.stepsNeedingAccount;
      } else {
        setCommitError(mapped.error);
        return;
      }
    }
    busyRef.current = true;
    setBusy(true);
    setCommitError('');
    const explicitSlug = slugOverride.trim();
    try {
      const saved = await commitImportedStudioFlow(
        dataSource,
        definition,
        explicitSlug || undefined,
      );
      onImportedFlow(saved, { stepsNeedingAccount });
      onClose();
    } catch (reason) {
      setCommitError(
        isSlugConflictError(reason) && explicitSlug
          ? `An automation already uses the address "${explicitSlug}".`
          : reason instanceof Error
            ? reason.message
            : 'Unable to import automation.',
      );
    } finally {
      busyRef.current = false;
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
      !accountState.blockingError &&
      preview &&
      preview.kind === 'flow' &&
      preview.ok &&
      preview.definition,
  );
  const canExportPack = Boolean(
    !fileError && preview && preview.kind === 'openapi' && preview.ok && preview.pack,
  );

  function changeCredential(draft: CredentialMappingDraft) {
    setCommitError('');
    setCredentialDrafts(prev => ({ ...prev, [draft.id]: draft }));
  }
  const fileChoice = (<div
              data-api={tab === 'openapi'} className={`studio-dropzone${dragActive ? ' is-dragging' : ''}`}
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
              <span>
                {fileName
                  ? fileName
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
            </div>);
  const documentField = (<label className="studio-field">
                <span className={tab === 'openapi' ? 'studio-sr-only' : 'studio-field-label'}>
                  {tab === 'openapi' ? 'OpenAPI 3.0 / 3.1 JSON or YAML' : 'Imported definition'}
                </span>
                <textarea
                  className={tab === 'openapi' ? 'studio-textarea mono' : 'studio-textarea'}
                  rows={tab === 'openapi' ? 9 : 1}
                  aria-label={`${TAB_LABELS[tab]} document`}
                  placeholder={TAB_PLACEHOLDERS[tab]}
                  value={rawText}
                  onChange={event => {
                    fileLoadSeqRef.current += 1;
                    setFileError('');
                    setCommitError('');
                    setCopyNotice('');
                    setRawBytes(undefined);
                    setFileName('');
                    setRawText(event.target.value);
                  }}
                />
              </label>);
  const overrides = (<div className="grid gap-3">
                <label className="studio-field">Address name
                <input
                  className="studio-input"
                  aria-label="Optional slug override"
                  placeholder={preview?.kind === 'flow' ? preview.definition?.slug : 'Optional pack slug'}
                  value={slugOverride}
                  onChange={event => setSlugOverride(event.target.value)}
                />
                </label>
                {tab === 'openapi' && (
                  <>
                    <label className="studio-field">Tool prefix
                    <input
                      className="studio-input"
                      aria-label="Optional tool prefix"
                      placeholder="Optional tool prefix"
                      value={prefixOverride}
                      onChange={event => setPrefixOverride(event.target.value)}
                    />
                    </label>
                    <div className="studio-field"><span>Sign-in method</span>
                    <EditorSelect aria-label="Auth kind override" value={authKindOverride}
                      onValueChange={value => setAuthKindOverride(value as OpenApiAuthKind | '')}
                      options={[
                        { value: '', label: 'Use the file settings' },
                        { value: 'oauth2', label: 'OAuth 2.0' },
                        { value: 'api_key', label: 'API key' },
                        { value: 'connection_string', label: 'Connection string' },
                        { value: 'signed_webhook', label: 'Signed webhook' },
                      ]} />
                    </div>
                  </>
                )}
              </div>);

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
        className="studio-modal is-wide studio-import-review" data-importing={busy} data-preview={!busy && Boolean(preview?.ok || initialText || tab === 'openapi')}
      >
        {busy && preview?.kind === 'flow' ? <div className="studio-import-progress" role="status">
          <h2 id="studio-import-modal-title">{preview.sourceName || 'Import from a file'}</h2>
          <p>{[TAB_LABELS[tab], fileName].filter(Boolean).join(' · ')}</p>
          <dl>
            <div><dt>Steps brought in</dt><dd>{preview.mappedNodes} of {preview.mappedNodes + preview.fallbackNodes}</dd></div>
            <div><dt>Accounts chosen</dt><dd>{accountState.rows.filter(row => row.chosen).length} of {accountState.rows.length}</dd></div>
            <div><dt>Saved passwords</dt><dd>0</dd></div>
          </dl>
          <div className="flex gap-2"><Button disabled>Cancel</Button><Button disabled>Importing…</Button></div>
        </div> : <>
        <div className="studio-modal-header">
          <div className="flex items-center gap-2 min-w-0">
          <button type="button" className="studio-import-back" disabled={busy} onClick={onClose}>Automations</button>
          <h2 id="studio-import-modal-title">
            {tab === 'openapi' ? 'Make app steps from an API file' : preview?.kind === 'flow' && preview.sourceName || 'Import from a file'}
          </h2></div>
        <div className="studio-import-actions">
          {(commitError || (tab !== 'openapi' && accountState.blockingError)) && (
            <p className="w5c-import-inline-error" role="alert">
              {commitError || (tab !== 'openapi' ? accountState.blockingError : '')}
            </p>
          )}
          <div className="studio-modal-footer-actions">
            <button type="button" ref={closeButtonRef} className={tab === 'openapi' ? 'sr-only focus:not-sr-only' : 'studio-button'} disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <div className="studio-toolbar-group">
              {tab === 'openapi' ? (
                null
              ) : (
                <Button
                  type="button"
                  variant="primary"
                  disabled={!canCreateWorkflow}
                  onClick={() => void handleCreateWorkflow()}
                >

                  <span>{busy ? 'Importing…' : 'Import and open'}</span>
                </Button>
              )}
            </div>
          </div>
        </div>
        </div>
        <div className="studio-modal-body">
          <p className="studio-muted">Passwords and keys are removed, or the file is refused.</p>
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
            className="studio-modal-fields" data-source={tab}
          >
            <div className="studio-import-source">
              {tab === 'openapi' && <Card>
                <CardHeader><CardTitle>API file</CardTitle></CardHeader>
                <CardContent>{fileChoice}<Disclosure summary="For developers" open>{documentField}</Disclosure></CardContent>
              </Card>}
              {tab === 'openapi' ? <Card>
                <CardHeader><CardTitle>For developers</CardTitle></CardHeader>
                <CardContent>{overrides}</CardContent>
              </Card> : <>
                {fileChoice}
                {preview?.kind === 'flow' && preview.ok && <>
                  <Button onClick={refreshAccounts} disabled={busy || accountsState.phase === 'loading'}>Check again</Button>
                </>}
                <Disclosure summary="For developers" openOnError open={(!initialText && !accountState.developerRows.length) || accountState.developerRows.some(row => row.error || !row.ready) ? true : undefined}>
                  {preview?.kind === 'flow' && preview.ok && accountState.developerRows.length > 0 && <CredentialFields developerRows={accountState.developerRows} onDeveloperChange={changeCredential} disabled={busy} />}
                  {overrides}
                  {documentField}
                  {preview?.kind === 'flow' && preview.graph && <Disclosure summary="Show connections">
                    <ImportGraphPreviewSvg graph={preview.graph} />
                  </Disclosure>}
                </Disclosure>
              </>}
            </div>
            {fileError && (
              <p className="studio-error" role="alert">
                {fileError}
              </p>
            )}

            {preview && (
              <div className="studio-import-preview">
                {(!preview.ok || preview.kind === 'openapi') && <div className="studio-field-heading">
                  <span
                    className={preview.ok ? "studio-import-ready" : "studio-validation-pill is-error"}
                  >
                    {preview.ok ? (
                      <span className="size-1.5 rounded-full bg-ds-success" aria-hidden="true" />
                    ) : (
                      <AlertCircle size={14} aria-hidden="true" />
                    )}
                    <span>{preview.ok ? 'Ready to import' : 'Blocked'}</span>
                  </span>
                  {preview.kind === 'flow' && preview.sourceName && (
                    <strong>{preview.sourceName}</strong>
                  )}
                  {preview.kind === 'openapi' && preview.title && (
                    <strong>
                      {preview.title} (OpenAPI {preview.specVersion})
                    </strong>
                  )}
                </div>}

                {preview.kind === 'flow' && preview.ok && preview.graph && (
                  <dl className="studio-run-facts">
                    <div><dt>From</dt><dd>{TAB_LABELS[tab]}</dd>{fileName && <span>{fileName}</span>}</div>
                    <div><dt>Steps brought in</dt><dd>{`${preview.mappedNodes} of ${preview.mappedNodes + preview.fallbackNodes}`}</dd>
                      {preview.fallbackNodes > 0 && <span>{preview.fallbackNodes} not translated</span>}
                    </div>
                    <div><dt>Accounts chosen</dt><dd>{`${accountState.rows.filter(row => row.chosen).length} of ${accountState.rows.length}`}</dd></div>
                    <div><dt>Saved passwords</dt><dd>0</dd><span>{preview.strippedCredentials} left out</span></div>
                  </dl>
                )}

                {preview.kind === 'flow' && preview.migrationAssessment.totalSteps > 0 && (
                  <MigrationAssessmentCard
                    assessment={preview.migrationAssessment}
                    sourceLabel={TAB_LABELS[tab]}
                    accountsNeeded={
                      preview.ok && accountState.rows.length > 0
                        ? accountState.rows.filter(row => row.chosen === '' || row.needsSignIn).length
                        : preview.migrationAssessment.accountsRequiredCount
                    }
                    executedExternalWrites={0}
                  />
                )}

                {preview.kind === 'openapi' && preview.ok && (
                  <>
                    <dl className="studio-run-facts">
                      <div><dt>Read</dt><dd>{preview.readToolCount}</dd></div>
                      <div><dt>Write</dt><dd>{preview.writeToolCount}</dd></div>
                      <div><dt>Skipped</dt><dd>{preview.skippedCount}</dd></div>
                    </dl>
                    <div className="studio-import-tools">
                    <div className="flex justify-between"><span>Tool</span><span>Use</span></div>
                    {preview.tools.map(tool => (
                      <div className="flex justify-between gap-3" key={tool.name}>
                        <span>{stepName(tool.name)}</span>
                        <span>{tool.access === 'read' ? 'Read' : 'Write'}</span>
                      </div>
                    ))}
                    </div>
                    <Disclosure summary="Generated tool details">
                      <p>{preview.generatedTools} tools</p>
                      {preview.authKind && <p>Authentication · {preview.authKind}</p>}
                      {preview.packDigest && <p className="studio-hash mono">Pack digest: {preview.packDigest}</p>}
                      {preview.tools.map(tool => (
                        <p key={tool.name} className="mono break-all">{tool.name} · {tool.method} {tool.path} · {tool.schemaHash}</p>
                      ))}
                    </Disclosure>
                    <p>Download the app steps file to install it.</p>
                    <div className="studio-toolbar-group">
                      <button
                        type="button"
                        className="studio-button"
                        disabled={!canExportPack}
                        onClick={() => void handleCopyPack()}
                      >
                        <span>Copy file contents</span>
                      </button>
                      <Button
                        type="button"
                        variant="primary"
                        disabled={!canExportPack}
                        onClick={handleDownloadPack}
                      >
                        <span>Download app steps</span>
                      </Button>
                    </div>
                  </>
                )}

                {preview.errors.length > 0 && (
                  <div className="studio-error" role="alert">
                    <strong>Blocking issues ({preview.errors.length})</strong>
                    <ul className="studio-issue-list">
                      {preview.errors.map((issue, idx) => (
                        <li key={`${issue.code}-${idx}`}>
                          {describeImportIssue(issue, 'error')}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {preview.kind === 'flow' && preview.definition && preview.graph && (
                  <div className="studio-import-steps">
                    <DataTable label="Imported steps" rows={[...preview.graph.nodes]} rowId={node => node.id}
                      columns={[
                        { id: 'name', label: 'Step', phone: 'primary', cell: node =>
                          <div className="studio-import-step-name">{node.stepLabel ?? 'Name unavailable'}</div> },
                        { id: 'type', label: 'Here', phone: 'secondary', cell: node =>
                          node.role === 'placeholder' ? 'Placeholder' : importedStepName(node.type) },
                        { id: 'role', label: 'State', phone: 'state', cell: node =>
                          preview.turnedOffSteps.some(step => step.nodeId === node.id && !step.reviewReason) ? <Badge tone="idle">Not translated</Badge>
                            : node.role === 'placeholder' ? <Badge tone="warn">Blocks publishing</Badge>
                            : accountState.rows.some(row => (!row.chosen || row.needsSignIn) && row.need.steps.some(step => step.nodeId === node.id))
                              ? <Badge tone="warn">Needs an account</Badge> : <Badge tone="ok">Brought in</Badge> },
                      ]} />
                    {preview.graph.truncated && <p>Showing the first {preview.graph.nodes.length} items in the preview.</p>}
                    {preview.placeholderWarnings.length > 0 ? (
                      <p className="studio-muted import-placeholder-note" role="status">
                        {preview.source === 'shopify' && 'One step in the original file can create several rows. '}
                        {preview.placeholderWarnings.length === 1
                          ? '1 step stays as an unresolved migration placeholder. Publishing is blocked until you replace or remove it.'
                          : `${preview.placeholderWarnings.length} steps stay as unresolved migration placeholders. Publishing is blocked until you replace or remove them.`}
                      </p>
                    ) : preview.fallbackNodes > turnedOffCount ? (
                      <p className="studio-muted import-placeholder-note">
                        {preview.source === 'shopify' && 'One step in the original file can create several rows. '}
                        {preview.fallbackNodes - turnedOffCount === 1
                          ? 'One step stays as a placeholder. Replace it or remove it before publishing.'
                          : 'Some steps stay as placeholders. Replace or remove them before publishing.'}
                      </p>
                    ) : null}
                    {reviewOffCount > 0 && (
                      <p className="studio-muted import-placeholder-note" role="status">
                        {reviewOffCount === 1
                          ? 'One turned-off step needs review, so it blocks publishing. Replace it or remove it before publishing.'
                          : `${reviewOffCount} turned-off steps need review, so they block publishing. Replace or remove them before publishing.`}
                      </p>
                    )}
                    {quietOffCount > 0 && (
                      <p className="studio-muted import-placeholder-note">
                        {quietOffCount === 1
                          ? 'One turned-off step stays as a placeholder that does nothing. It does not block publishing.'
                          : `${quietOffCount} turned-off steps stay as placeholders that do nothing. They do not block publishing.`}
                      </p>
                    )}
                  </div>
                )}

                {preview.kind === 'flow' && preview.ok && preview.credentialMappings.length > 0 && (
                  <CredentialMappingChecklist
                    rows={accountState.rows}
                    otherNeeds={accountState.otherNeeds}
                    placeholderWarnings={preview.placeholderWarnings}
                    developerRows={[]}
                    accountsState={accountsState}
                    connectionsHref={buildConnectionsHref(connectConsoleUrl)}
                    blockingError={accountState.blockingError}
                    disabled={busy}
                    triggerSignInExcluded={accountState.triggerSignInExcluded}
                    onChooseAccount={(row, profileSlug) => {
                      setCommitError('');
                      setCredentialDrafts(prev =>
                        chooseImportAccount(
                          prev,
                          row.need,
                          credentialMappings,
                          (connectedAccounts ?? []).find(account => account.profileSlug === profileSlug) ?? null,
                        ),
                      );
                    }}
                    onDeveloperChange={changeCredential}
                    onCheckAgain={accountsState.phase === 'unavailable' ? refreshAccounts : undefined}
                  />
                )}

                {preview.kind === 'flow' && preview.ok && <ImportReachList reach={reach} />}

                {preview.kind === 'flow' && preview.liquidTranslations.length > 0 && (
                  <LiquidTranslationTable rows={preview.liquidTranslations} />
                )}

                {preview.kind === 'flow' && !allPlaceholdersInTable && preview.placeholderWarnings.length > 0 && (
                  <PlaceholderStepList warnings={preview.placeholderWarnings} />
                )}

                {preview.kind === 'flow' && (!allTurnedOffInTable || reviewOffCount > 0) && preview.turnedOffSteps.length > 0 && (
                  <TurnedOffStepList steps={preview.turnedOffSteps} refused={!preview.ok} />
                )}

                {notices.length > 0 && (
                  <div className="studio-import-warnings">
                    <span className="studio-field-label">
                      Warnings ({notices.length})
                    </span>
                    <ul className="studio-issue-list">
                      {notices.map((warning, idx) => (
                        <li key={`${warning.code}-${idx}`} className="studio-muted">
                          {describeImportIssue(warning, 'warning')}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {commitError && tab === 'openapi' && (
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
        </>}


      </div>
    </div>
  );
}
