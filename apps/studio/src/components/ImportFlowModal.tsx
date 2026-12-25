'use client';

import type { N8nCredentialMapping } from '@archwayai/flows-config';
import type { OpenApiAuthKind } from '@archwayai/flows-extensions/openapi-pack';
import { AlertCircle, CheckCircle2, Copy, Download, ExternalLink, FileUp, RefreshCw, TriangleAlert, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  applyImportAccounts,
  chooseImportAccount,
  describeImportIssue,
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
  type CredentialMappingDraft,
  type CredentialMappingRowState,
  type ImportAccountNeed,
  type ImportAccountRow,
  type ImportAccountStep,
  type ImportGraphPreview,
  type ImportPlaceholderWarning,
  type ImportReachSummary,
  type LiquidTranslationPreviewRow,
  type StudioImportTab,
} from '../lib/import-flow';
import { isSlugConflictError } from '../lib/overview';
import { handleTablistKeyDown } from '../lib/tabs';
import type { StudioDataSource, StudioFlow } from '../lib/types';
import { getDefaultWave5cClient, type ConnectedAccount, type ConnectedAccountsResult } from '../lib/wave5c-api';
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
  baseId,
  index,
  accountsState,
  connectionsHref,
  disabled,
  onChooseAccount,
}: {
  row: ImportAccountRow;
  baseId: string;
  index: number;
  accountsState: ConnectedAccountsState;
  connectionsHref: string;
  disabled: boolean;
  onChooseAccount: (row: ImportAccountRow, profileSlug: string) => void;
}) {
  const selectId = `${baseId}-account-${index}`;
  const { need } = row;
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
        <span className="w5c-import-status">
          {rowReady ? <CheckCircle2 size={14} aria-hidden="true" /> : <AlertCircle size={14} aria-hidden="true" />}
          <span>{statusLabel}</span>
        </span>
        <strong>{need.serviceLabel}</strong>
        <span className="studio-muted">{`Used by ${stepList(need.steps)}`}</span>
      </div>
      {accountsState.phase === 'ok' && options.length > 0 && (
        <label className="studio-field" htmlFor={selectId}>
          <span className="studio-field-label">
            {row.fits.length > 0 ? 'Account' : 'Or choose another connected account'}
          </span>
          <select
            id={selectId}
            className="studio-input"
            disabled={disabled}
            value={row.chosen}
            onChange={event => onChooseAccount(row, event.target.value)}
          >
            <option value="">Choose later</option>
            {options.map(account => (
              <option key={account.profileSlug} value={account.profileSlug}>
                {account.displayName}
              </option>
            ))}
          </select>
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

function OtherNeedRow({ need }: { need: ImportAccountNeed }) {
  return (
    <li className="w5c-import-credential">
      <div className="w5c-import-credential-head">
        <span className="w5c-import-status">
          <span>Not used</span>
        </span>
        <strong>{need.serviceLabel}</strong>
        <span className="studio-muted">{`On ${stepList(need.steps)}`}</span>
      </div>
    </li>
  );
}

export function CredentialMappingChecklist({
  rows,
  otherNeeds = [],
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
          <span className="studio-test-chip">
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
          {"AI steps use the flow's account. Set it in Flow settings."}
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
          A flow can use one account for its web requests.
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
        <details className="w5c-import-developers">
        <summary>For developers</summary>
        <ul className="w5c-import-credentials">
          {developerRows.map((row, index) => {
            const errorId = `${baseId}-error-${index}`;
            return (
              <li key={row.mapping.id} className="w5c-import-credential">
                <div className="w5c-import-credential-head">
                  <strong>{row.mapping.n8nNodeName}</strong>
                  <span className="studio-muted mono">{row.mapping.credentialType}</span>
                  {row.mapping.targetFlowNodeId === '' && <span className="studio-muted">Step not imported</span>}
                </div>
                <div className="studio-two-col">
                  <label className="studio-field">
                    <span className="studio-field-label">Connect profile</span>
                    <input
                      className="studio-input mono"
                      spellCheck={false}
                      autoComplete="off"
                      disabled={disabled}
                      aria-invalid={!row.ready}
                      aria-describedby={row.error ? errorId : undefined}
                      value={row.draft.connectProfile}
                      onChange={event => onDeveloperChange(syncCredentialRefProfile(row.draft, event.target.value))}
                    />
                  </label>
                  <label className="studio-field">
                    <span className="studio-field-label">Reference</span>
                    <input
                      className="studio-input mono"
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
                {row.error && (
                  <p id={errorId} className="w5c-import-inline-error" role="alert">
                    {row.error}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </details>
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
              <th scope="col">In this flow</th>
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
          ? '1 step could not be brought over and was left empty. Replace it before publishing.'
          : `${count} steps could not be brought over and were left empty. Replace them before publishing.`}
      </p>
      <ul className="studio-issue-list">
        {warnings.slice(0, PLACEHOLDERS_SHOWN).map(warning => (
          <li key={warning.nodeId}>
            <strong>{warning.title}</strong>: {plainImportText(warning.message, 'This step needs a replacement before publishing.')}
          </li>
        ))}
      </ul>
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
  onImportedFlow: (flow: StudioFlow, details?: ImportedFlowDetails) => void;
  loadConnectedAccounts?: () => Promise<ConnectedAccountsResult>;
  connectConsoleUrl?: string;
}

export interface ImportedFlowDetails {
  readonly stepsNeedingAccount: readonly ImportAccountStep[];
}

function defaultLoadConnectedAccounts(): Promise<ConnectedAccountsResult> {
  return getDefaultWave5cClient().fetchConnectedAccounts();
}

function toAccountsState(result: ConnectedAccountsResult): ConnectedAccountsState {
  return result.status === 'ok' ? { phase: 'ok', accounts: result.accounts } : { phase: 'unavailable', reason: result.reason };
}

export function ImportFlowModal({
  open,
  dataSource,
  initialTab = 'n8n',
  onClose,
  onImportedFlow,
  loadConnectedAccounts = defaultLoadConnectedAccounts,
  connectConsoleUrl,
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
  const loadAccountsRef = useRef(loadConnectedAccounts);
  loadAccountsRef.current = loadConnectedAccounts;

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
      !accountState.blockingError &&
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
                    <span className="studio-test-chip">{preview.nodeCount === 1 ? '1 step' : `${preview.nodeCount} steps`}</span>
                    {preview.fallbackNodes > 0 && (
                      <span className="studio-test-chip">{preview.fallbackNodes === 1 ? '1 step to replace' : `${preview.fallbackNodes} steps to replace`}</span>
                    )}
                    {preview.strippedCredentials > 0 && (
                      <span className="studio-test-chip">
                        {preview.strippedCredentials === 1 ? '1 sign-in detail left out' : `${preview.strippedCredentials} sign-in details left out`}
                      </span>
                    )}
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
                          {describeImportIssue(issue, 'error')}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {preview.kind === 'flow' && preview.definition && preview.graph && (
                  <ImportGraphPreviewSvg graph={preview.graph} />
                )}

                {preview.kind === 'flow' && preview.ok && preview.credentialMappings.length > 0 && (
                  <CredentialMappingChecklist
                    rows={accountState.rows}
                    otherNeeds={accountState.otherNeeds}
                    developerRows={accountState.developerRows}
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
                    onDeveloperChange={draft => {
                      setCommitError('');
                      setCredentialDrafts(prev => ({ ...prev, [draft.id]: draft }));
                    }}
                    onCheckAgain={refreshAccounts}
                  />
                )}

                {preview.kind === 'flow' && preview.ok && <ImportReachList reach={reach} />}

                {preview.kind === 'flow' && preview.liquidTranslations.length > 0 && (
                  <LiquidTranslationTable rows={preview.liquidTranslations} />
                )}

                {preview.kind === 'flow' && preview.placeholderWarnings.length > 0 && (
                  <PlaceholderStepList warnings={preview.placeholderWarnings} />
                )}

                {preview.warnings.length > 0 && (
                  <div className="studio-import-warnings">
                    <span className="studio-field-label">
                      Warnings ({preview.warnings.length})
                    </span>
                    <ul className="studio-issue-list">
                      {preview.warnings.slice(0, 10).map((warning, idx) => (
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

        <div className="studio-modal-footer">
          {(commitError || (tab !== 'openapi' && accountState.blockingError)) && (
            <p className="w5c-import-inline-error" role="alert">
              {commitError || (tab !== 'openapi' ? accountState.blockingError : '')}
            </p>
          )}
          <div className="studio-modal-footer-actions">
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
                  <span>{busy ? 'Creating…' : 'Create draft'}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
