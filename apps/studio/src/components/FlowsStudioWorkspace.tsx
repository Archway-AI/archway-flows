'use client';

import { canonicalizeJson, scanRawSecrets, sha256Hex } from '@archwayai/flows-config';
import {
  exportTop25ConnectTools,
  isValidCopilotConnectTool,
  type ExtensionManifest,
  type ExtensionPicker,
  type PinnedConnectToolDescriptor,
} from '@archwayai/flows-extensions';
import { ChevronDown, MoreHorizontal, Redo2, Trash2, Undo2, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getDefaultWave5cClient, type ConnectedAccount } from '../lib/wave5c-api';
import { pruneStaleCredentialMappings } from '../lib/import-flow';
import { ensureBrowserBuffer } from '../lib/browser-shims/ensure-buffer';
import {
  derivePendingCodeInputErrors,
  derivePendingFilterDraftErrors,
  pruneRecordByNodeIds,
  type CodeInputDraftEntry,
  type CodeInputModeCache,
  type CodeSourceDraft,
} from '../lib/code-input-draft';
import { returnFocusToKey, shouldReturnPickerFocus } from '../lib/canvas-focus';
import type { FilterDraftEntry } from '../lib/condition-builder';
import { derivePendingReentryErrors, offersReentryPolicy, type ReentryDraftEntry } from '../lib/reentry-policy';
import { applyAutoLayoutToFlow, insertNodeIntoFlow, type PendingNodeSource } from '../lib/graph';
import {
  canRedo,
  canUndo,
  createHistory,
  pushHistory,
  redoHistory,
  undoHistory,
} from '../lib/history';
import {
  buildNodePalette,
  createNodeFromPaletteItem,
  generateUniqueNodeId,
  isTriggerPaletteItem,
  resolvePickerItems,
} from '../lib/palette';
import {
  canPinFromSource,
  computeDefinitionSignature,
  derivePersistedPinState,
  dryRunMatchesDraft as matchesDryRunDraft,
  historicalRunMatchesDraft as matchesHistoricalRun,
  isDryRunStale,
  needsSaveBeforeDryRun,
  invalidatePersistedSync,
  pinRefusalMessage,
  planDryRun,
  planStepTest,
  resolvePinnedIdentities,
  resolveSelectedStep,
  resolveWorkspaceShortcut,
  shouldHandleWorkspaceShortcut,
  shouldHighlightRunPath,
  shouldSyncPinsBeforeDryRun,
  withPersistedPins,
  type PinIdentityLedger,
  type PinSource,
  type StepTestPlan,
} from '../lib/test-path';
import {
  adoptPersistedPinState,
  adoptSavedPinState,
  applyPinSyncWrites,
  commitLocalPin,
  findStaleHttpPinIds,
  listOrphanPinIds,
  pruneOrphanPins,
  readServerPinStore,
  reconcileServerPins,
} from '../lib/pin-sync';
import {
  filterCompatibleRecordedSteps,
  mergeLocalObservedSchemas,
  pruneSuppressedFlowPins,
} from '../lib/upstream-schema';
import { runDiffMapsEqual, type RunStepDiffKind } from '../lib/run-diff';
import type {
  PaletteItem,
  StudioDataSource,
  StudioFlow,
  StudioNode,
  StudioObservedSchemas,
  StudioRunStep,
  StudioRun,
  StudioStickyNote,
} from '../lib/types';
import { validateStudioFlow } from '../lib/validation';
import { DEFAULT_STUDIO_MANIFESTS } from '../lib/capabilities';
import { prepareAuditDraft } from '../lib/audit-draft';
import { createBackGuard, type BackGuard } from '../lib/back-guard';
import { friendlyStepText } from '../lib/friendly-text';
import {
  buildCheckReport,
  collectNodes,
  publishBlocked,
  selectableStepId,
  sharedStartOverlaps,
  setupFindings,
  type ServerCheckState,
  withoutUnfinishedRuleFindings,
} from '../lib/check-findings';
import {
  NUMBERS_AFTER_PUBLISH_MESSAGE,
  NUMBERS_UNAVAILABLE_MESSAGE,
  browserStorage,
  readNumbersPreference,
  writeNumbersPreference,
  type NumbersState,
} from '../lib/flow-analytics';
import type { AnalyticsResult, OverlapsResult } from '../lib/insights-api';
import {
  createPanelFocus,
  focusButtonByLabel,
  focusLost,
  focusPanelTitle,
  focusStrandedOnHistoryStep,
  isNarrowViewport,
  preferredScrollBehavior,
} from '../lib/panel-focus';
import { resolveRightPanel } from '../lib/right-panel';
import {
  createCommitGate,
  createLeaveGuard,
  createHashLinkHandler,
  createLeaveLinkHandler,
  editingControls,
  hasUnsavedWork,
  JSON_BLOCK_MESSAGE,
  type LeaveGuardState,
} from '../lib/workspace-guards';
import { runState } from '../lib/run-words';
import { focusFirstMenuItem, handleMenuKeyDown, handlePanelEscape } from '../lib/menu-keys';
import {
  buildEditorActions,
  createEditPublishGuard,
  PUBLISH_WAIT_MESSAGE,
  EDITOR_VIEWS,
  editorViewLabel,
  guardBusy,
  runListHref,
  statusWord,
  toFrameActions,
  type EditorAction,
  type EditorActionList,
} from '../lib/editor-actions';
import { rememberRecentEvent, selectTestResult, stepsNotReached, type TestDataChoice } from '../lib/test-results';
import { CheckButton, CheckPanel } from './CheckPanel';
import { CopilotPanel } from './CopilotPanel';
import {
  useFlowsFrame,
  useFlowsPageHeader,
  type FlowsPageHeaderOverride,
} from './FlowsAppFrame';
import { GitOpsPanel } from './GitOpsPanel';
import { FlowCanvas, useHostColorMode } from './FlowCanvas';
import { buildInsertAfterLabel } from './FlowEdge';
import { ImportFlowModal } from './ImportFlowModal';
import { LeaveDialog } from './LeaveDialog';
import { describeFlowStep } from './FlowNodeCard';
import { NodeInspector, type InspectorTab } from './NodeInspector';
import { NodePalette } from './NodePalette';
import { RunInspector } from './RunInspector';
import { TestResultsPanel } from './TestResultsPanel';
import { TriggerTesterModal } from './TriggerTesterModal';

ensureBrowserBuffer();

export type StudioTab = 'editor' | 'runs' | 'gitops' | 'json';
export type StudioMode = 'view' | 'edit';

export interface StudioQueryState {
  tab?: string;
  mode?: string;
  run?: string;
  node?: string;
}

export interface FlowsStudioWorkspaceProps {
  initialFlow: StudioFlow;
  dataSource: StudioDataSource;
  initialQuery?: StudioQueryState;
  onQueryChange?: (query: Partial<StudioQueryState>) => void;
  onNavigateToFlow?: (slug: string) => void;
  actionLedgerUrl?: string;
  connectConsoleUrl?: string;
  connectTools?: readonly PinnedConnectToolDescriptor[];
  embedded?: boolean;
}

const normalizeTab = (raw?: string): StudioTab =>
  raw === 'runs' || raw === 'gitops' || raw === 'json' ? raw : 'editor';

const normalizeMode = (raw?: string): StudioMode =>
  raw === 'edit' ? 'edit' : 'view';

const DEFAULT_TOP25_CONNECT_TOOLS: readonly PinnedConnectToolDescriptor[] = exportTop25ConnectTools();
const TRIGGER_SPECIFIC_KEYS = [
  'eventName', 'cron', 'intervalSec', 'timezone', 'source', 'itemsPath', 'cursorPath',
  'dedupeKeyPath', 'maxItemsPerPoll', 'authMode', 'title', 'submitLabel', 'fields', 'inputSchema',
  'sessionKeyPath', 'welcomeMessage', 'maxMessageBytes', 'toolName', 'webhookSecretRef', 'filter',
  'provider', 'eventTypes',
] as const;

export function applyTriggerUpdate(flow: StudioFlow, nextTrigger: StudioNode): StudioFlow {
  const triggerShapeChanged =
    flow.trigger.type !== nextTrigger.type ||
    flow.trigger.provider !== nextTrigger.provider;
  const nextFlow: StudioFlow = { ...flow, trigger: nextTrigger };
  if (triggerShapeChanged && flow.pinData && Object.hasOwn(flow.pinData, flow.trigger.id)) {
    const rest = { ...flow.pinData };
    delete rest[flow.trigger.id];
    if (Object.keys(rest).length > 0) {
      nextFlow.pinData = rest;
    } else {
      delete nextFlow.pinData;
    }
  }
  return nextFlow;
}

export function replaceTriggerType(current: StudioNode, item: PaletteItem): StudioNode {
  const next: StudioNode = { ...current };
  for (const key of TRIGGER_SPECIFIC_KEYS) {
    delete next[key];
  }
  return {
    ...next,
    type: item.type,
    ...(item.defaults ? structuredClone(item.defaults) : {}),
  };
}

export function resolveWorkspaceConnectTools(
  customTools?: readonly PinnedConnectToolDescriptor[],
  liveTools?: readonly PinnedConnectToolDescriptor[],
): readonly PinnedConnectToolDescriptor[] {
  const merged: PinnedConnectToolDescriptor[] = [];
  const seen = new Set<string>();
  for (const list of [customTools, liveTools, DEFAULT_TOP25_CONNECT_TOOLS]) {
    if (!list) continue;
    for (const tool of list) {
      if (tool?.name && !seen.has(tool.name)) {
        seen.add(tool.name);
        merged.push(tool);
      }
    }
  }
  return merged;
}

export function selectCopilotConnectTools(
  tools: readonly PinnedConnectToolDescriptor[],
  maxTools = 100,
): readonly PinnedConnectToolDescriptor[] {
  const selected: PinnedConnectToolDescriptor[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    if (selected.length >= maxTools) break;
    if (!isValidCopilotConnectTool(tool) || seen.has(tool.name)) continue;
    seen.add(tool.name);
    selected.push(tool);
  }
  return selected;
}

export function stepDisplayName(flow: StudioFlow, nodeId: string): string {
  const isTrigger = flow.trigger.id === nodeId;
  const node = isTrigger ? flow.trigger : collectNodes(flow.nodes).find(entry => entry.id === nodeId);
  if (!node) return 'Removed step';
  if (typeof node.title === 'string' && node.title.trim()) return node.title.trim();
  if (typeof node.name === 'string' && node.name.trim()) return node.name.trim();
  if (isTrigger) return 'Start';
  return describeFlowStep('node', node, !flow.edges.some(edge => edge.from === node.id)).title;
}

export interface MoreMenuItem {
  readonly label: string;
  readonly onSelect: (origin: HTMLElement | null) => void;
  readonly disabled?: boolean;
  readonly reason?: string;
}

function MoreMenu({ items }: { items: readonly MoreMenuItem[] }) {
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
  return (
    <div
      ref={rootRef}
      className="studio-menu-anchor"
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
        className="studio-icon-button studio-more-button"
        aria-label="More"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      {open && (
        <ul className="studio-menu is-end" role="menu" aria-label="More">
          {items.map(item => (
            <li role="none" key={item.label}>
              <button
                type="button"
                role="menuitem"
                disabled={item.disabled}
                title={item.disabled ? item.reason : undefined}
                aria-describedby={item.disabled && item.reason ? `studio-more-reason-${item.label.replaceAll(' ', '-').toLowerCase()}` : undefined}
                onClick={() => {
                  setOpen(false);
                  item.onSelect(buttonRef.current);
                }}
              >
                {item.label}
                {item.disabled && item.reason && (
                  <span id={`studio-more-reason-${item.label.replaceAll(' ', '-').toLowerCase()}`} className="studio-menu-reason">
                    {item.reason}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function EditorActionButtons({ actions }: { actions: EditorActionList }) {
  const render = (action: EditorAction, primary: boolean) => (
    <button
      key={action.id}
      type="button"
      className={primary ? 'studio-button studio-primary' : 'studio-button'}
      aria-busy={action.busy}
      disabled={action.disabled}
      onClick={action.onSelect}
    >
      {action.label}
    </button>
  );
  return (
    <div className="studio-editor-actions" role="group" aria-label="Flow actions">
      {actions.secondary.map(action => render(action, false))}
      {actions.primary && render(actions.primary, actions.primary.id !== 'edit')}
    </div>
  );
}

export function FlowsStudioWorkspace({
  initialFlow,
  dataSource,
  initialQuery,
  onQueryChange,
  onNavigateToFlow,
  actionLedgerUrl,
  connectConsoleUrl,
  connectTools,
}: FlowsStudioWorkspaceProps) {
  const [liveConnectTools, setLiveConnectTools] = useState<readonly PinnedConnectToolDescriptor[]>([]);
  const [discovery, setDiscovery] = useState<'unknown' | 'partial' | 'complete'>('unknown');
  const liveConnectAvailable = discovery !== 'unknown';
  const partialDiscovery = discovery === 'partial';
  const connectDiscoveryIncomplete = Boolean(dataSource.listConnectTools) && discovery !== 'complete';
  const manualRefreshRequestedRef = useRef(false);
  const [liveConnectRefreshToken, setLiveConnectRefreshToken] = useState(0);
  const [observedRefreshToken, setObservedRefreshToken] = useState(0);
  const observedRequestSeqRef = useRef(0);
  const [serverObservedSchemas, setServerObservedSchemas] = useState<StudioObservedSchemas | null>(null);
  const effectiveConnectTools = useMemo(
    () => resolveWorkspaceConnectTools(connectTools, liveConnectTools),
    [connectTools, liveConnectTools],
  );
  const liveConnectToolNames = useMemo(
    () => new Set(liveConnectTools.map(tool => tool.name)),
    [liveConnectTools],
  );
  const rootRef = useRef<HTMLElement>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const flowRevision = useRef(0);
  const [extensionsUnavailable, setExtensionsUnavailable] = useState(false);
  const [history, setHistory] = useState(() => createHistory(initialFlow));
  const [mode, setMode] = useState<StudioMode>(() => normalizeMode(initialQuery?.mode));
  const [tab, setTab] = useState<StudioTab>(() => normalizeTab(initialQuery?.tab));
  const [selectedNodeId, setSelectedNodeId] = useState<string>(initialQuery?.node ?? '');
  const [selectedRunId, setSelectedRunId] = useState<string>(initialQuery?.run ?? '');
  const selectedNodeIdRef = useRef(selectedNodeId);
  selectedNodeIdRef.current = selectedNodeId;
  const [dryRun, setDryRun] = useState<StudioRun | null>(null);
  const [dryRunDefinitionSig, setDryRunDefinitionSig] = useState<string | undefined>(undefined);
  const [dryRunStepSelection, setDryRunStepSelection] = useState<{ run: StudioRun; index: number } | null>(null);
  const [focusNodeRequest, setFocusNodeRequest] = useState<{ id: string; seq: number } | null>(null);
  const handleFocusNodeHandled = useCallback((seq: number) => {
    setFocusNodeRequest(prev => (prev && prev.seq === seq ? null : prev));
  }, []);
  const [checkOpen, setCheckOpen] = useState(false);
  const [numbersOn, setNumbersOn] = useState(false);
  const [analyticsResult, setAnalyticsResult] = useState<AnalyticsResult | 'loading' | null>(null);
  const [serverCheckStamp, setServerCheckStamp] = useState<{ readonly state: ServerCheckState; readonly sha: string }>({
    state: { status: 'idle' },
    sha: '',
  });
  const [overlapsResult, setOverlapsResult] = useState<OverlapsResult | null>(null);
  const [checkFocus, setCheckFocus] = useState<{ token: number; first: boolean }>({ token: 0, first: false });
  const [panelTab, setPanelTab] = useState<InspectorTab>('setup');
  const [testData, setTestData] = useState<TestDataChoice>({ kind: 'sample' });
  const [recentEvents, setRecentEvents] = useState<Extract<TestDataChoice, { kind: 'recent' }>[]>([]);
  const [runSteps, setRunSteps] = useState<StudioRunStep[]>([]);
  const [runStepsSource, setRunStepsSource] = useState<'recorded' | 'simulated'>('recorded');
  const [runStepsVersionId, setRunStepsVersionId] = useState<string | undefined>(undefined);
  const [runDiffByNode, setRunDiffByNode] = useState<ReadonlyMap<string, RunStepDiffKind>>(() => new Map());
  const handleRunDiffChange = useCallback((next: ReadonlyMap<string, RunStepDiffKind>) => {
    setRunDiffByNode(prev => (runDiffMapsEqual(prev, next) ? prev : next));
  }, []);
  const [triggerTesterOpen, setTriggerTesterOpen] = useState(false);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [baselineFlow, setBaselineFlow] = useState<StudioFlow>(initialFlow);
  const pinIdentityLedgerRef = useRef<PinIdentityLedger>(
    derivePersistedPinState(initialFlow, undefined, dataSource.getLoadedVersionPinData?.(initialFlow.slug)).ledger,
  );
  const [currentFlowVersionId, setCurrentFlowVersionId] = useState<string | undefined>(() =>
    dataSource.getLoadedVersionId?.(initialFlow.slug),
  );
  const [runRefreshToken, setRunRefreshToken] = useState(0);
  const [editorSaveToken, setEditorSaveToken] = useState(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerFocusToken, setPickerFocusToken] = useState(0);
  const [pendingSource, setPendingSource] = useState<PendingNodeSource | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [copilotOpen, setCopilotOpen] = useState(false);
  const [manifests, setManifests] = useState<ExtensionManifest[] | undefined>(undefined);
  const [flowMeta, setFlowMeta] = useState<{
    status: string;
    versionLabel?: string;
    totalRuns: number;
    runsCapped: boolean;
    heldRuns: number;
    failedRuns: number;
  } | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const busyActionRef = useRef<string | null>(null);
  busyActionRef.current = busyAction;
  const mutationLockTokenRef = useRef<symbol | null>(null);
  const acquireMutationLock = useCallback((action: string): symbol | null => {
    if (mutationLockTokenRef.current !== null || busyActionRef.current) return null;
    const token = Symbol(action);
    mutationLockTokenRef.current = token;
    busyActionRef.current = action;
    setBusyAction(action);
    setErrorMessage('');
    setStatusMessage('');
    return token;
  }, []);
  const releaseMutationLock = useCallback((token: symbol) => {
    if (mutationLockTokenRef.current !== token) return;
    if (busyActionRef.current === 'save' || busyActionRef.current === 'publish') {
      setEditorSaveToken(value => value + 1);
    }
    mutationLockTokenRef.current = null;
    busyActionRef.current = null;
    setBusyAction(null);
  }, []);
  const [codeDrafts, setCodeDrafts] = useState<Record<string, CodeSourceDraft>>({});
  const [codeInputDrafts, setCodeInputDrafts] = useState<Record<string, CodeInputDraftEntry>>({});
  const [codeInputModes, setCodeInputModes] = useState<Record<string, CodeInputModeCache>>({});
  const [filterDrafts, setFilterDrafts] = useState<Record<string, FilterDraftEntry>>({});
  const [reentryDrafts, setReentryDrafts] = useState<Record<string, ReentryDraftEntry>>({});
  const [jsonDraft, setJsonDraft] = useState<string>(() => JSON.stringify(initialFlow, null, 2));
  const [jsonDirty, setJsonDirty] = useState(false);
  const [leaveState, setLeaveState] = useState<LeaveGuardState>({ open: false, saving: false, error: '' });
  const [panelFocusSeq, setPanelFocusSeq] = useState(0);
  const panelFocus = useMemo(
    () =>
      createPanelFocus({
        active: () => document.activeElement as HTMLElement | null,
        body: () => document.body,
      }),
    [],
  );

  const frame = useFlowsFrame();
  const hostColorMode = useHostColorMode(!frame, rootRef);
  const canEditFlow =
    !frame?.consoleConfigured ||
    frame.orgRole === 'owner' ||
    frame.orgRole === 'admin' ||
    frame.orgRole === 'editor';
  const canPublishFlow =
    !frame?.consoleConfigured || frame.orgRole === 'owner' || frame.orgRole === 'admin';
  const flow = history.present;
  const flowNodeOrder = useMemo(
    () => [flow.trigger.id, ...flow.nodes.map(node => node.id)],
    [flow.trigger.id, flow.nodes],
  );
  const editable = canEditFlow && mode === 'edit';
  const latestFlowRef = useRef(flow);
  latestFlowRef.current = flow;
  const jsonDirtyRef = useRef(jsonDirty);
  jsonDirtyRef.current = jsonDirty;
  const serverPinsRef = useRef<Record<string, unknown> | null>(structuredClone(initialFlow.pinData ?? {}));
  const persistedDefinitionSigRef = useRef<string | null>(computeDefinitionSignature(initialFlow));
  const persistedVersionIdRef = useRef<string | null | undefined>(dataSource.getLoadedVersionId?.(initialFlow.slug));
  const currentFlowVersionIdRef = useRef(currentFlowVersionId);
  currentFlowVersionIdRef.current = currentFlowVersionId;
  const syncCurrentFlowVersionId = useCallback((versionId: string | undefined) => {
    persistedVersionIdRef.current = versionId;
    setCurrentFlowVersionId(versionId);
  }, []);
  const adoptPersistedFlow = useCallback((next: StudioFlow, options: { pinsAuthoritative: boolean }) => {
    persistedDefinitionSigRef.current = computeDefinitionSignature(next);
    const adopted = adoptPersistedPinState(
      next,
      serverPinsRef.current,
      { ...options, embeddedPins: dataSource.getLoadedVersionPinData?.(next.slug) },
      pinIdentityLedgerRef.current,
    );
    serverPinsRef.current = adopted.serverPins;
    pinIdentityLedgerRef.current = adopted.ledger;
    setBaselineFlow(adopted.baselineFlow);
  }, [dataSource]);
  const adoptSavedPins = useCallback((saved: StudioFlow) => {
    const adopted = adoptSavedPinState(
      saved,
      { serverPins: serverPinsRef.current, ledger: pinIdentityLedgerRef.current },
      typeof dataSource.setPinData === 'function',
    );
    serverPinsRef.current = adopted.serverPins;
    pinIdentityLedgerRef.current = adopted.ledger;
  }, [dataSource]);
  const syncBaselinePinsToServer = useCallback(() => {
    if (serverPinsRef.current === null) return;
    const persisted = structuredClone(serverPinsRef.current);
    setBaselineFlow(prev => withPersistedPins(prev, persisted));
  }, []);

  useEffect(() => {
    latestFlowRef.current = initialFlow;
    persistedDefinitionSigRef.current = computeDefinitionSignature(initialFlow);
    const persistedPins = derivePersistedPinState(initialFlow, undefined, dataSource.getLoadedVersionPinData?.(initialFlow.slug));
    serverPinsRef.current = persistedPins.serverPins;
    pinIdentityLedgerRef.current = persistedPins.ledger;
    flowRevision.current += 1;
    setDryRun(null);
    setRunSteps([]);
    setRunStepsSource('recorded');
    setRunStepsVersionId(undefined);
    setRunDiffByNode(new Map());
    setBaselineFlow(initialFlow);
    syncCurrentFlowVersionId(dataSource.getLoadedVersionId?.(initialFlow.slug));
    setHistory(createHistory(initialFlow));
    setJsonDraft(JSON.stringify(initialFlow, null, 2));
    setJsonDirty(false);
    setCodeDrafts({});
    setCodeInputDrafts({});
    setCodeInputModes({});
    setFilterDrafts({});
    setReentryDrafts({});
    setStatusMessage('');
    setErrorMessage('');
  }, [initialFlow]);

  useEffect(() => {
    let active = true;
    dataSource
      .listExtensions()
      .then(items => {
        if (active) { setManifests(items); setExtensionsUnavailable(false); }
      })
      .catch(() => {
        if (active) { setManifests(undefined); setExtensionsUnavailable(true); }
      });
    return () => {
      active = false;
    };
  }, [dataSource]);

  const copilotConnectTools = useMemo(
    () => selectCopilotConnectTools(liveConnectAvailable ? liveConnectTools : effectiveConnectTools),
    [liveConnectAvailable, liveConnectTools, effectiveConnectTools],
  );

  useEffect(() => {
    let active = true;
    const rawProfile = flow.tenant?.connectProfileSlug;
    const profile = typeof rawProfile === 'string' ? rawProfile.trim() : '';
    const forceRefresh = manualRefreshRequestedRef.current;
    manualRefreshRequestedRef.current = false;
    setLiveConnectTools([]);
    setDiscovery('unknown');
    if (!dataSource.listConnectTools || !profile) {
      return;
    }
    dataSource
      .listConnectTools(profile, forceRefresh ? { refresh: true } : undefined)
      .then(result => {
        if (active) {
          const partial = result.truncated || result.skippedCount > 0;
          setDiscovery(result.liveAvailable ? (partial ? 'partial' : 'complete') : 'unknown');
          setLiveConnectTools(result.liveAvailable ? result.tools : []);
        }
      })
      .catch(() => {
        if (active) {
          setDiscovery('unknown');
          setLiveConnectTools([]);
        }
      });
    return () => {
      active = false;
    };
  }, [dataSource, flow.tenant?.connectProfileSlug, liveConnectRefreshToken]);

  useEffect(() => {
    let active = true;
    const seq = ++observedRequestSeqRef.current;
    if (!dataSource.getObservedSchemas) {
      setServerObservedSchemas(null);
      return;
    }
    dataSource
      .getObservedSchemas(flow.slug)
      .then(observed => {
        if (active && seq === observedRequestSeqRef.current) {
          setServerObservedSchemas(observed);
        }
      })
      .catch(() => {
        if (active && seq === observedRequestSeqRef.current) {
          setServerObservedSchemas(null);
        }
      });
    return () => {
      active = false;
    };
  }, [dataSource, flow.slug, runRefreshToken, observedRefreshToken]);

  useEffect(() => {
    let active = true;
    const cached = dataSource.getLoadedVersionId?.(flow.slug);
    if (cached) {
      syncCurrentFlowVersionId(cached);
      return;
    }
    if (!dataSource.listVersions) return;
    dataSource
      .listVersions(flow.slug)
      .then(versions => {
        if (!active) return;
        const activeVer = versions.find(v => v.published) ?? versions[0];
        if (activeVer?.id) syncCurrentFlowVersionId(activeVer.id);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [dataSource, flow.slug, runRefreshToken, syncCurrentFlowVersionId]);

  const recordedRunSteps = useMemo(
    () =>
      runStepsSource === 'recorded'
        ? filterCompatibleRecordedSteps(flow, runSteps, {
            baselineFlow,
            serverObserved: serverObservedSchemas,
            runFlowVersionId: runStepsVersionId,
            currentFlowVersionId,
          })
        : [],
    [flow, runSteps, runStepsSource, baselineFlow, serverObservedSchemas, runStepsVersionId, currentFlowVersionId],
  );

  const observedSchemas = useMemo(
    () =>
      mergeLocalObservedSchemas(flow, recordedRunSteps, serverObservedSchemas, {
        baselineFlow,
        pinnedIdentities: resolvePinnedIdentities(pinIdentityLedgerRef.current, flow),
        runFlowVersionId: runStepsVersionId,
        currentFlowVersionId,
      }),
    [flow, recordedRunSteps, serverObservedSchemas, baselineFlow, runStepsVersionId, currentFlowVersionId],
  );

  useEffect(() => {
    if (!jsonDirty) {
      setJsonDraft(JSON.stringify(flow, null, 2));
    }
  }, [flow, jsonDirty]);

  const { palette, paletteWarnings } = useMemo(() => {
    const paletteWarnings: string[] = [];
    const palette = buildNodePalette(manifests, effectiveConnectTools, message => paletteWarnings.push(message));
    return { palette, paletteWarnings };
  }, [manifests, effectiveConnectTools]);

  const allPickers = useMemo<ExtensionPicker[]>(
    () => (manifests ?? []).flatMap(manifest => Array.isArray(manifest?.pickers) ? manifest.pickers : []),
    [manifests],
  );

  const [connectedAccounts, setConnectedAccounts] = useState<readonly ConnectedAccount[] | null>(null);
  const [connectedAccountsUnavailable, setConnectedAccountsUnavailable] = useState(false);
  const cancelAccountRefreshRef = useRef<(() => void) | undefined>(undefined);
  const refreshConnectedAccounts = useCallback(() => {
    cancelAccountRefreshRef.current?.();
    let active = true;
    cancelAccountRefreshRef.current = () => { active = false; };
    getDefaultWave5cClient()
      .fetchConnectedAccounts()
      .then(result => {
        if (!active) return;
        setConnectedAccounts(result.status === 'ok' ? result.accounts : null);
        setConnectedAccountsUnavailable(result.status !== 'ok');
      })
      .catch(() => {
        if (!active) return;
        setConnectedAccounts(null);
        setConnectedAccountsUnavailable(true);
      });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (importModalOpen) return;
    return refreshConnectedAccounts();
  }, [importModalOpen, refreshConnectedAccounts]);
  useEffect(() => {
    const onFocus = () => refreshConnectedAccounts();
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      cancelAccountRefreshRef.current?.();
    };
  }, [refreshConnectedAccounts]);

  const validationResult = useMemo(() => {
    try {
      return {
        summary: liveConnectAvailable
          ? validateStudioFlow(flow, liveConnectTools, { liveOnly: true, partialDiscovery, connectedAccounts, connectedAccountsUnavailable })
          : validateStudioFlow(flow, effectiveConnectTools, { connectedAccounts, connectedAccountsUnavailable }),
        failed: false,
      };
    } catch {
      return { summary: null, failed: true };
    }
  }, [flow, liveConnectAvailable, partialDiscovery, liveConnectTools, effectiveConnectTools, connectedAccounts, connectedAccountsUnavailable]);
  const validation = useMemo(
    () =>
      validationResult.summary ?? {
        ok: false,
        errorCount: 0,
        warningCount: 0,
        findings: [],
        findingsByNode: new Map(),
        globalFindings: [],
      },
    [validationResult],
  );
  const canShowNumbers = Boolean(dataSource.fetchFlowAnalytics);

  useEffect(() => {
    setNumbersOn(readNumbersPreference(browserStorage));
  }, []);

  useEffect(() => {
    if (!numbersOn || !dataSource.fetchFlowAnalytics) {
      setAnalyticsResult(null);
      return;
    }
    let cancelled = false;
    setAnalyticsResult('loading');
    void dataSource.fetchFlowAnalytics(flow.slug).then(result => {
      if (!cancelled) setAnalyticsResult(result);
    });
    return () => {
      cancelled = true;
    };
  }, [numbersOn, dataSource, flow.slug, runRefreshToken]);

  const numbers = useMemo<NumbersState>(() => {
    if (!numbersOn || !canShowNumbers) return { status: 'off' };
    if (analyticsResult === null || analyticsResult === 'loading') return { status: 'loading' };
    if (analyticsResult.status === 'ok') return { status: 'ready', analytics: analyticsResult.data };
    return analyticsResult.status === 'not_found' ? { status: 'none' } : { status: 'unavailable' };
  }, [numbersOn, canShowNumbers, analyticsResult]);

  function toggleNumbers() {
    const next = !numbersOn;
    setNumbersOn(next);
    writeNumbersPreference(browserStorage, next);
  }

  const pendingInspectorErrors = useMemo(
    () => ({
      ...derivePendingCodeInputErrors(flow.nodes, codeInputDrafts),
      ...derivePendingFilterDraftErrors(flow, filterDrafts),
      ...(offersReentryPolicy(flow.trigger.type) ? derivePendingReentryErrors(flow.trigger, reentryDrafts) : {}),
    }),
    [flow, codeInputDrafts, filterDrafts, reentryDrafts],
  );
  const contentSha256 = useMemo(() => {
    try {
      return sha256Hex(canonicalizeJson(flow));
    } catch {
      return 'invalid-json';
    }
  }, [flow]);

  const serverCheck = useMemo<ServerCheckState>(
    () => (serverCheckStamp.sha === contentSha256 ? serverCheckStamp.state : { status: 'idle' }),
    [serverCheckStamp, contentSha256],
  );
  const checkReport = useMemo(
    () =>
      buildCheckReport({
        flow,
        validation: validationResult.summary,
        validationFailed: validationResult.failed,
        pendingInspectorErrors,
        audit: serverCheck.status === 'ready' ? serverCheck.result : serverCheck.status === 'error' ? 'unavailable' : null,
        overlaps: [...(serverCheck.status === 'ready' ? serverCheck.result.overlaps : []), ...sharedStartOverlaps(overlapsResult, flow.slug)],
        rawSecretPaths: serverCheck.status === 'blocked' ? serverCheck.secretPaths : [],
        availableManifests: manifests ?? (dataSource.blocksUnavailableOptionalSteps ? DEFAULT_STUDIO_MANIFESTS : null),
        blocksUnavailableOptionalSteps: dataSource.blocksUnavailableOptionalSteps,
        connectDiscoveryIncomplete,
        liveConnectTools: liveConnectAvailable ? liveConnectTools : undefined,
      }),
    [flow, validationResult, pendingInspectorErrors, serverCheck, overlapsResult, manifests, dataSource.blocksUnavailableOptionalSteps, connectDiscoveryIncomplete, liveConnectAvailable, liveConnectTools],
  );
  const hasPendingInspectorErrors = Object.keys(pendingInspectorErrors).length > 0;
  const [firstBlockedStep] = Object.keys(pendingInspectorErrors);
  const saveBlockedMessage = firstBlockedStep === undefined
    ? ''
    : `Save is off until this is fixed. ${stepDisplayName(flow, firstBlockedStep)}: ${friendlyStepText(flow, pendingInspectorErrors[firstBlockedStep] ?? '')}`;
  const stepValidation = useMemo(
    () => withoutUnfinishedRuleFindings(flow, validation, pendingInspectorErrors),
    [flow, validation, pendingInspectorErrors],
  );

  const baselineSha256 = useMemo(() => {
    try {
      return sha256Hex(canonicalizeJson(baselineFlow));
    } catch {
      return 'invalid-json';
    }
  }, [baselineFlow]);
  const draftDirty = jsonDirty || contentSha256 !== baselineSha256;

  useEffect(() => {
    if (!checkOpen || !dataSource.runServerAudit) return;
    const draft = prepareAuditDraft(flow, { canEdit: canEditFlow, editable, hasUnsavedChanges: draftDirty });
    if (draft.kind === 'blocked') {
      setServerCheckStamp({ state: { status: 'blocked', secretPaths: draft.secretPaths }, sha: contentSha256 });
      return;
    }
    let cancelled = false;
    setServerCheckStamp(previous =>
      previous.sha === contentSha256 && previous.state.status === 'ready' ? previous : { state: { status: 'loading' }, sha: contentSha256 },
    );
    const timer = window.setTimeout(() => {
      void dataSource.runServerAudit!(flow.slug, draft.kind === 'send' ? draft.definition : undefined).then(result => {
        if (cancelled) return;
        setServerCheckStamp({
          state: result.status === 'ok' ? { status: 'ready', result: result.data } : { status: 'error' },
          sha: contentSha256,
        });
      });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [checkOpen, dataSource, flow, editable, canEditFlow, draftDirty, contentSha256]);

  useEffect(() => {
    if (!checkOpen || !dataSource.fetchFlowOverlaps) return;
    let cancelled = false;
    void dataSource.fetchFlowOverlaps().then(result => {
      if (!cancelled) setOverlapsResult(result.status === 'ok' ? result.data : null);
    });
    return () => {
      cancelled = true;
    };
  }, [checkOpen, dataSource, flow.slug, runRefreshToken]);
  const definitionSignature = useMemo(() => computeDefinitionSignature(flow), [flow]);
  const dryRunMatchesDraft = Boolean(dryRun) && matchesDryRunDraft(dryRunDefinitionSig, definitionSignature);
  const baselineDefinitionSignature = useMemo(() => computeDefinitionSignature(baselineFlow), [baselineFlow]);
  const historicalRunMatchesDraft = matchesHistoricalRun({
    dirty: jsonDirty || definitionSignature !== baselineDefinitionSignature,
    runStepsSource,
    runVersionId: runStepsVersionId,
    currentVersionId: currentFlowVersionId,
  });
  const pinCompatibilityRef = useRef({ dryRunMatchesDraft, historicalRunMatchesDraft });
  pinCompatibilityRef.current = { dryRunMatchesDraft, historicalRunMatchesDraft };
  const draftDirtyRef = useRef(draftDirty);
  draftDirtyRef.current = draftDirty;

  const commitGate = useMemo(
    () => createCommitGate({ isJsonDirty: () => jsonDirtyRef.current, onBlocked: setErrorMessage }),
    [],
  );

  const commitFlow = useCallback((candidate: StudioFlow, options?: { preserveJsonDraft?: boolean; applyingJson?: boolean }) => {
    if (!commitGate(options)) return;
    const next = pruneOrphanPins(candidate);
    const committed = pruneStaleCredentialMappings(next);
    latestFlowRef.current = committed;
    flowRevision.current += 1;
    setHistory(prev => pushHistory(prev, committed));
    if (!(options?.preserveJsonDraft && jsonDirtyRef.current)) {
      setJsonDirty(false);
    }
    setErrorMessage('');
    setCodeDrafts(prev => pruneRecordByNodeIds(prev, committed.nodes));
    setCodeInputDrafts(prev => pruneRecordByNodeIds(prev, committed.nodes));
    setCodeInputModes(prev => pruneRecordByNodeIds(prev, committed.nodes));
    setFilterDrafts(prev => pruneRecordByNodeIds(prev, [committed.trigger, ...committed.nodes]));
    setReentryDrafts(prev => pruneRecordByNodeIds(prev, [committed.trigger, ...committed.nodes]));
  }, []);

  const pruneStaleHttpPins = useCallback(
    (candidate: StudioFlow): { flow: StudioFlow; prunedIds: string[] } => {
      const prunedIds = findStaleHttpPinIds(candidate, resolvePinnedIdentities(pinIdentityLedgerRef.current, candidate), baselineFlow);
      if (prunedIds.length === 0) return { flow: candidate, prunedIds };
      return { flow: pruneSuppressedFlowPins(candidate, prunedIds), prunedIds };
    },
    [baselineFlow],
  );

  const sanitizeFlowPinsForPersistence = useCallback(
    (candidate: StudioFlow): { flow: StudioFlow; suppressedNodeIds: Set<string> } => {
      const { flow: afterLocalPrune, prunedIds } = pruneStaleHttpPins(candidate);
      const merged = mergeLocalObservedSchemas(afterLocalPrune, recordedRunSteps, serverObservedSchemas, {
        baselineFlow,
        pinnedIdentities: resolvePinnedIdentities(pinIdentityLedgerRef.current, afterLocalPrune),
        runFlowVersionId: runStepsVersionId,
        currentFlowVersionId,
      });
      const suppressed = [...new Set([...prunedIds, ...(merged.suppressedPinNodeIds ?? []), ...listOrphanPinIds(afterLocalPrune)])];
      return {
        flow: pruneSuppressedFlowPins(afterLocalPrune, suppressed),
        suppressedNodeIds: new Set(suppressed),
      };
    },
    [baselineFlow, currentFlowVersionId, pruneStaleHttpPins, recordedRunSteps, runStepsVersionId, serverObservedSchemas],
  );

  const ensureServerPinsKnown = useCallback(
    async (slug: string): Promise<void> => {
      if (typeof dataSource.setPinData !== 'function' || serverPinsRef.current !== null) return;
      const refreshed = await readServerPinStore(dataSource, slug);
      if (mountedRef.current && latestFlowRef.current.slug === slug && serverPinsRef.current === null) {
        serverPinsRef.current = refreshed;
      }
    },
    [dataSource],
  );

  const syncPinsToServer = useCallback(
    async (targetFlow: StudioFlow, suppressedNodeIds?: ReadonlySet<string>): Promise<void> => {
      const setPinData = dataSource.setPinData;
      if (typeof setPinData !== 'function') return;
      const isActive = () => mountedRef.current && latestFlowRef.current.slug === targetFlow.slug;
      if (!isActive()) return;
      const reconciled = await reconcileServerPins({
        serverPins: serverPinsRef.current,
        refreshServerPins: () => readServerPinStore(dataSource, targetFlow.slug),
        readLatestPins: () => targetFlow.pinData,
        savedNodeIds: new Set([targetFlow.trigger.id, ...targetFlow.nodes.map(node => node.id)]),
        suppressedNodeIds,
      });
      if (!isActive()) return;
      if (reconciled.refreshed) serverPinsRef.current = reconciled.serverPins;
      const serverPins = serverPinsRef.current ?? reconciled.serverPins;
      const applied = await applyPinSyncWrites({
        slug: targetFlow.slug,
        writes: reconciled.writes,
        setPinData,
        serverPins,
        isActive,
        markServerPinsUnknown: () => {
          serverPinsRef.current = null;
        },
      });
      if (applied > 0 && isActive()) {
        syncBaselinePinsToServer();
        observedRequestSeqRef.current += 1;
        setServerObservedSchemas(null);
        setRunSteps(prev => prev.filter(step => !step.usedPinData && !step.skippedWrite && step.status !== 'skipped'));
        setObservedRefreshToken(value => value + 1);
      }
    },
    [dataSource, syncBaselinePinsToServer],
  );

  const handleUndo = useCallback(() => {
    if (jsonDirtyRef.current) {
      setErrorMessage(JSON_BLOCK_MESSAGE);
      return;
    }
    if (!canUndo(history)) return;
    const next = undoHistory(history);
    latestFlowRef.current = next.present;
    flowRevision.current += 1;
    setHistory(next);
    setJsonDirty(false);
    setCodeDrafts(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setCodeInputDrafts(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setCodeInputModes(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setFilterDrafts(prev => pruneRecordByNodeIds(prev, [next.present.trigger, ...next.present.nodes]));
    setReentryDrafts({});
  }, [history]);

  const settleHistoryFocus = useCallback((selectors: readonly string[]) => {
    window.requestAnimationFrame(() => {
      focusStrandedOnHistoryStep({
        root: rootRef.current,
        active: document.activeElement as HTMLElement | null,
        body: document.body,
        selectors,
      });
    });
  }, []);

  const handleRedo = useCallback(() => {
    if (jsonDirtyRef.current) {
      setErrorMessage(JSON_BLOCK_MESSAGE);
      return;
    }
    if (!canRedo(history)) return;
    const next = redoHistory(history);
    latestFlowRef.current = next.present;
    flowRevision.current += 1;
    setHistory(next);
    setJsonDirty(false);
    setCodeDrafts(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setCodeInputDrafts(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setCodeInputModes(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setFilterDrafts(prev => pruneRecordByNodeIds(prev, [next.present.trigger, ...next.present.nodes]));
    setReentryDrafts({});
  }, [history]);

  useEffect(() => {
    if (!editable) return;
    function onKeyDown(event: KeyboardEvent) {
      const shortcut = resolveWorkspaceShortcut(event);
      if (!shortcut) return;
      const target = event.target as HTMLElement | null;
      const allowed = shouldHandleWorkspaceShortcut(shortcut, {
        isBody: target === document.body,
        insideWorkspace: Boolean(target && rootRef.current?.contains(target)),
        editable: Boolean(
          target &&
            (target.tagName === 'INPUT' ||
              target.tagName === 'TEXTAREA' ||
              target.tagName === 'SELECT' ||
              target.isContentEditable),
        ),
      });
      if (!allowed) return;
      if (shortcut === 'picker') {
        if (tabRef.current !== 'editor') return;
        event.preventDefault();
        togglePickerRef.current();
        return;
      }
      event.preventDefault();
      if (shortcut === 'redo') handleRedo();
      else handleUndo();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editable, handleUndo, handleRedo]);

  function updateTab(nextTab: StudioTab) {
    if (nextTab !== 'editor') {
      setPickerOpen(false);
      setPendingSource(null);
      setSettingsOpen(false);
      setCheckOpen(false);
    }
    if (nextTab !== 'runs') {
      setRunDiffByNode(new Map());
    }
    setTab(nextTab);
    onQueryChange?.({ tab: nextTab });
  }

  function updateMode(nextMode: StudioMode) {
    setMode(nextMode);
    onQueryChange?.({ mode: nextMode });
  }

  const updateSelectedNode = useCallback(
    (nodeId: string) => {
      setSelectedNodeId(nodeId);
      onQueryChange?.({ node: nodeId || undefined });
    },
    [onQueryChange],
  );

  const updateSelectedRun = useCallback(
    (runId: string) => {
      setSelectedRunId(runId);
      onQueryChange?.({ run: runId || undefined });
    },
    [onQueryChange],
  );

  const pickerReturnKeyRef = useRef<string | null>(null);

  const closePicker = useCallback(() => {
    setPickerOpen(false);
    setPendingSource(null);
  }, []);

  const dismissPicker = useCallback(() => {
    const returnKey = pickerReturnKeyRef.current;
    pickerReturnKeyRef.current = null;
    closePicker();
    window.requestAnimationFrame(() => {
      const active = document.activeElement;
      const activeIsLost = !active || active === document.body || !active.isConnected;
      if (shouldReturnPickerFocus({ returnKey, added: false, activeIsLost })) returnFocusToKey(document, returnKey);
    });
  }, [closePicker]);

  const openPicker = useCallback(
    (options: { source?: PendingNodeSource; returnFocusKey?: string } = {}) => {
      if (jsonDirtyRef.current) {
        setErrorMessage(JSON_BLOCK_MESSAGE);
        return;
      }
      pickerReturnKeyRef.current = options.returnFocusKey ?? null;
      setPendingSource(options.source ?? null);
      setPickerOpen(true);
      setCopilotOpen(false);
      setPickerFocusToken(token => token + 1);
    },
    [],
  );

  const tabRef = useRef(tab);
  tabRef.current = tab;
  const togglePickerRef = useRef<() => void>(() => {});
  togglePickerRef.current = () => {
    if (pickerOpen) closePicker();
    else openPicker();
  };

  function addPaletteItem(item: PaletteItem, position?: { x: number; y: number }) {
    if (!editable) return;
    const source = pendingSource ?? undefined;
    if (source && isTriggerPaletteItem(item)) return;
    pickerReturnKeyRef.current = null;
    closePicker();
    setSettingsOpen(false);
    setCheckOpen(false);
    if (isTriggerPaletteItem(item)) {
      const nextTrigger = replaceTriggerType(flow.trigger, item);
      commitFlow(applyTriggerUpdate(flow, nextTrigger));
      updateSelectedNode(nextTrigger.id);
      setStatusMessage(`Updated trigger to ${item.title}.`);
      return;
    }

    const existingIds = [flow.trigger.id, ...flow.nodes.map(node => node.id)];
    const baseName = item.toolName ?? item.type;
    const nextId = generateUniqueNodeId(baseName, existingIds);
    const created = createNodeFromPaletteItem(item, nextId);
    const inserted = insertNodeIntoFlow(flow, created, {
      ...(source ? { source } : {}),
      ...(position ? { position } : {}),
    });
    commitFlow(inserted.flow);
    updateSelectedNode(created.id);
    requestPanelFocus();
    setFocusNodeRequest(previous => ({ id: created.id, seq: (previous?.seq ?? 0) + 1 }));
    setStatusMessage(
      inserted.connected && source
        ? `Added ${item.title} after ${stepDisplayName(flow, source.nodeId)}.`
        : `Added ${item.title}.`,
    );
  }

  function addDropItem(itemId: string, position?: { x: number; y: number }) {
    const item = palette.find(entry => entry.id === itemId);
    if (item) addPaletteItem(item, position);
  }

  function focusLater(find: () => HTMLElement | null | undefined) {
    window.requestAnimationFrame(() => {
      const target = find();
      if (!target) return;
      if (!target.hasAttribute('tabindex') && !/^(BUTTON|INPUT|SELECT|TEXTAREA|A)$/.test(target.tagName)) {
        target.setAttribute('tabindex', '-1');
      }
      target.focus();
    });
  }

  function canvasFocusTarget(nodeId?: string): HTMLElement | null {
    const root = rootRef.current;
    if (!root) return null;
    if (nodeId) {
      const node = Array.from(root.querySelectorAll<HTMLElement>('.react-flow__node')).find(
        entry => entry.getAttribute('data-id') === nodeId,
      );
      if (node) return node;
    }
    return root.querySelector<HTMLElement>('.react-flow') ?? root.querySelector<HTMLElement>('.studio-canvas');
  }

  function requestPanelFocus() {
    setPanelFocusSeq(value => value + 1);
  }

  function closeCheck() {
    setCheckOpen(false);
    panelFocus.restore(() => rootRef.current?.querySelector<HTMLElement>('.studio-check-button'));
  }

  function closeSelectedPanel() {
    const closing = selectedNodeIdRef.current;
    updateSelectedNode('');
    panelFocus.restore(() => canvasFocusTarget(closing));
  }

  function closeFlowSettings() {
    setSettingsOpen(false);
    panelFocus.restore(() => rootRef.current?.querySelector<HTMLElement>('.studio-more-button'));
  }

  function handleCanvasSelect(nodeId: string) {
    closePicker();
    setSettingsOpen(false);
    if (nodeId) {
      panelFocus.remember();
      setCheckOpen(false);
      setCopilotOpen(false);
    }
    setDryRunStepSelection(null);
    updateSelectedNode(nodeId);
    if (nodeId) requestPanelFocus();
    else if (!checkOpen) panelFocus.clear();
  }

  const stepOwner = useCallback((nodeId: string) => selectableStepId(flow, nodeId), [flow]);
  function openStartPanel() {
    setPanelTab('setup');
    handleCanvasSelect(flow.trigger.id);
  }

  function handleDryRunStepSelect(nodeId: string, index: number) {
    const selection = selectTestResult({ nodeId, index, owner: stepOwner });
    closePicker();
    setSettingsOpen(false);
    setCheckOpen(false);
    setCopilotOpen(false);
    setDryRunStepSelection(dryRun ? { run: dryRun, index: selection.index } : null);
    updateSelectedNode(selection.selectedNodeId);
    setPanelTab(selection.panelTab);
    setFocusNodeRequest(previous => ({ id: selection.focusNodeId, seq: (previous?.seq ?? 0) + 1 }));
  }

  function openCheck(options: { focusFirst: boolean }) {
    panelFocus.remember();
    updateTab('editor');
    closePicker();
    setSettingsOpen(false);
    setCopilotOpen(false);
    updateSelectedNode('');
    setCheckFocus(previous => ({ token: previous.token + 1, first: options.focusFirst }));
    setCheckOpen(true);
    if (!options.focusFirst) requestPanelFocus();
  }

  function toggleCheck() {
    if (checkOpen && tab === 'editor') {
      setCheckOpen(false);
      return;
    }
    openCheck({ focusFirst: false });
  }

  function showStepFromCheck(nodeId: string) {
    const targetId = selectableStepId(flow, nodeId);
    setCheckOpen(false);
    setCopilotOpen(false);
    closePicker();
    setSettingsOpen(false);
    setPanelTab('setup');
    updateSelectedNode(targetId);
    setFocusNodeRequest(previous => ({ id: targetId, seq: (previous?.seq ?? 0) + 1 }));
    requestPanelFocus();
  }

  function openFlowSettings(origin?: HTMLElement | null) {
    panelFocus.remember(origin);
    updateTab('editor');
    closePicker();
    setCheckOpen(false);
    setCopilotOpen(false);
    updateSelectedNode('');
    setSettingsOpen(true);
    requestPanelFocus();
  }

  function handleAutoLayout() {
    if (!editable) return;
    if (jsonDirtyRef.current) {
      setErrorMessage(JSON_BLOCK_MESSAGE);
      return;
    }
    commitFlow(applyAutoLayoutToFlow(flow));
    setStatusMessage('Tidied up the steps.');
  }

  function handleAddStickyNote(origin?: HTMLElement | null) {
    if (!editable) return;
    if (jsonDirtyRef.current) {
      setErrorMessage(JSON_BLOCK_MESSAGE);
      return;
    }
    panelFocus.remember(origin);
    setCheckOpen(false);
    setSettingsOpen(false);
    setCopilotOpen(false);
    closePicker();
    const existingNotes = flow.ui?.notes ?? [];
    const nextNote: StudioStickyNote = {
      id: `note_${existingNotes.length + 1}`,
      text: 'Workflow note',
      x: 40 + existingNotes.length * 32,
      y: 260 + existingNotes.length * 24,
    };
    commitFlow({
      ...flow,
      ui: {
        ...(flow.ui ?? {}),
        notes: [...existingNotes, nextNote],
      },
    });
    updateSelectedNode(`__note__:${nextNote.id}`);
    requestPanelFocus();
    setStatusMessage('Added sticky note.');
  }

  async function handleSaveDraft(): Promise<boolean> {
    if (hasPendingInspectorErrors) {
      setErrorMessage(saveBlockedMessage);
      return false;
    }
    if (jsonDirty) {
      setErrorMessage(JSON_BLOCK_MESSAGE);
      return false;
    }
    const lockToken = acquireMutationLock('save');
    if (!lockToken) return false;
    let saveCurrent = false;
    const initiatingSlug = latestFlowRef.current.slug;
    try {
      await ensureServerPinsKnown(initiatingSlug);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return false;
      const revision = flowRevision.current;
      const { flow: flowToSave, suppressedNodeIds } = sanitizeFlowPinsForPersistence(latestFlowRef.current);
      const saved = await dataSource.saveDraft(flowToSave);
      persistedDefinitionSigRef.current = computeDefinitionSignature(saved);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return false;
      const cleanSaved = pruneSuppressedFlowPins(saved, [...suppressedNodeIds]);
      adoptSavedPins(cleanSaved);
      setBaselineFlow(cleanSaved);
      syncCurrentFlowVersionId(dataSource.getLoadedVersionId?.(cleanSaved.slug));
      await syncPinsToServer(flowToSave, suppressedNodeIds);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return false;
      if (revision === flowRevision.current) {
        saveCurrent = true;
        latestFlowRef.current = cleanSaved;
        setHistory(prev => ({ ...prev, present: cleanSaved }));
        setCodeInputDrafts({});
        setFilterDrafts({});
    setReentryDrafts({});
        setStatusMessage('Saved draft version.');
      } else {
        setStatusMessage('Saved earlier draft; newer local edits were preserved.');
      }
      setRunRefreshToken(value => value + 1);
      return saveCurrent;
    } catch (reason) {
      if (mountedRef.current && latestFlowRef.current.slug === initiatingSlug) {
        setErrorMessage(reason instanceof Error ? reason.message : 'Unable to save draft');
      }
      return false;
    } finally {
      releaseMutationLock(lockToken);
    }
  }

  async function handlePublish() {
    if (hasPendingInspectorErrors) {
      setErrorMessage('Fix unresolved JSON input errors before publishing.');
      return;
    }
    if (jsonDirty) {
      setErrorMessage(JSON_BLOCK_MESSAGE);
      return;
    }
    const lockToken = acquireMutationLock('publish');
    if (!lockToken) return;
    const initiatingSlug = latestFlowRef.current.slug;
    try {
      await ensureServerPinsKnown(initiatingSlug);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      const revision = flowRevision.current;
      const { flow: flowToPublish, suppressedNodeIds } = sanitizeFlowPinsForPersistence(latestFlowRef.current);
      const savedResult = dataSource.saveDraftWithVersion
        ? await dataSource.saveDraftWithVersion(flowToPublish)
        : { flow: await dataSource.saveDraft(flowToPublish), versionId: dataSource.getLoadedVersionId?.(flowToPublish.slug) };
      persistedDefinitionSigRef.current = computeDefinitionSignature(savedResult.flow);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      const cleanPublished = pruneSuppressedFlowPins(savedResult.flow, [...suppressedNodeIds]);
      adoptSavedPins(cleanPublished);
      setBaselineFlow(cleanPublished);
      syncCurrentFlowVersionId(savedResult.versionId ?? dataSource.getLoadedVersionId?.(flowToPublish.slug));
      await syncPinsToServer(flowToPublish, suppressedNodeIds);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      await dataSource.publishFlow(flowToPublish.slug, savedResult.versionId);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      syncCurrentFlowVersionId(savedResult.versionId ?? dataSource.getLoadedVersionId?.(flowToPublish.slug));
      setRunRefreshToken(value => value + 1);
      setStatusMessage(
        revision === flowRevision.current
          ? 'Published active automation version.'
          : 'Published earlier draft; newer local edits remain unpublished.',
      );
      if (revision === flowRevision.current) {
        latestFlowRef.current = cleanPublished;
        setHistory(prev => ({ ...prev, present: cleanPublished }));
        setCodeInputDrafts({});
        setFilterDrafts({});
    setReentryDrafts({});
      }
    } catch (reason) {
      if (mountedRef.current && latestFlowRef.current.slug === initiatingSlug) {
        setErrorMessage(reason instanceof Error ? reason.message : 'Unable to publish automation');
      }
    } finally {
      releaseMutationLock(lockToken);
    }
  }

  const handleCommitPinData = useCallback(
    async (nodeId: string, payload: unknown | null) => {
      if (!editable) return;
      let nextFlow: StudioFlow;
      try {
        nextFlow = commitLocalPin({ flow: latestFlowRef.current, nodeId, payload, ledger: pinIdentityLedgerRef.current });
      } catch (reason) {
        const message = reason instanceof Error ? reason.message : 'Unable to pin output';
        setErrorMessage(message);
        throw reason;
      }
      latestFlowRef.current = nextFlow;
      flowRevision.current += 1;
      setHistory(prev => pushHistory(prev, nextFlow));
      setErrorMessage('');
      setStatusMessage(
        payload === null
          ? `Cleared fixture for ${nodeId}. Save the automation to keep this change.`
          : `Pinned output for ${nodeId}. Save the automation to keep this fixture.`,
      );
    },
    [editable],
  );

  const handlePinStepOutput = useCallback(
    async (nodeId: string, output: unknown, source: PinSource) => {
      if (!canPinFromSource(source, pinCompatibilityRef.current)) {
        const message = pinRefusalMessage(source);
        setStatusMessage(message);
        throw new Error(message);
      }
      if (output === undefined || output === null) {
        throw new Error('Null or absent step outputs cannot be pinned as fixtures.');
      }
      await handleCommitPinData(nodeId, output);
    },
    [handleCommitPinData],
  );
  const pinDryRunStepOutput = useCallback(
    (nodeId: string, output: unknown) => handlePinStepOutput(nodeId, output, 'dryRun'),
    [handlePinStepOutput],
  );
  const pinHistoricalStepOutput = useCallback(
    (nodeId: string, output: unknown) => handlePinStepOutput(nodeId, output, 'historicalRun'),
    [handlePinStepOutput],
  );

  function handleApplyCopilotDraft(nextFlow: StudioFlow, summary: string, expectedFingerprint: string) {
    if (!editable) return;
    if (jsonDirty) {
      setErrorMessage(JSON_BLOCK_MESSAGE);
      return;
    }
    if (expectedFingerprint !== contentSha256) {
      setErrorMessage('The automation changed since this Copilot draft was generated. Generate a fresh draft before applying.');
      return;
    }
    if (nextFlow.slug !== latestFlowRef.current.slug) {
      setErrorMessage('Refused Copilot draft whose automation slug does not match the open automation.');
      return;
    }
    if (scanRawSecrets(nextFlow).length > 0) {
      setErrorMessage('Refused Copilot draft containing raw secrets.');
      return;
    }
    const checked = liveConnectAvailable
      ? validateStudioFlow(nextFlow, liveConnectTools, { liveOnly: true, partialDiscovery })
      : validateStudioFlow(nextFlow, effectiveConnectTools);
    if (!checked.ok) {
      setErrorMessage('Refused Copilot draft that failed Studio validation.');
      return;
    }
    const laidOut = pruneStaleHttpPins(applyAutoLayoutToFlow(nextFlow)).flow;
    commitFlow(laidOut);
    setCopilotOpen(false);
    updateTab('editor');
    updateSelectedNode(laidOut.nodes[0]?.id ?? laidOut.trigger.id);
    setStatusMessage(`Applied Copilot draft: ${summary}`);
  }

  const handleDryRun = useCallback(async (
    options?: { triggerPayload?: Record<string, unknown> },
  ): Promise<{ readonly ok: true; readonly openedResults: boolean } | { readonly ok: false; readonly error: string }> => {
    if (hasPendingInspectorErrors) {
      const error = 'Fix unresolved JSON input errors before running a dry run.';
      setErrorMessage(error);
      return { ok: false, error };
    }
    if (jsonDirty) {
      const error = JSON_BLOCK_MESSAGE;
      setErrorMessage(error);
      return { ok: false, error };
    }
    if (options?.triggerPayload !== undefined && scanRawSecrets(options.triggerPayload).length > 0) {
      const error = 'Raw secrets are forbidden in synthetic trigger payloads.';
      setErrorMessage(error);
      return { ok: false, error };
    }
    const lockToken = acquireMutationLock('simulate');
    if (!lockToken) {
      return { ok: false, error: 'Another automation action is currently in progress. Wait for it to finish and try again.' };
    }
    const initiatingSlug = latestFlowRef.current.slug;
    try {
      const revision = flowRevision.current;
      const { flow: flowForDryRun, suppressedNodeIds } = sanitizeFlowPinsForPersistence(latestFlowRef.current);
      const pinsNeedSync = shouldSyncPinsBeforeDryRun(flowForDryRun.pinData, serverPinsRef.current);
      const definitionOutOfSyncWithServer =
        needsSaveBeforeDryRun({
          dirty: draftDirtyRef.current,
          definitionSignature: computeDefinitionSignature(latestFlowRef.current),
          persistedDefinitionSignature: persistedDefinitionSigRef.current,
          versionId: currentFlowVersionIdRef.current,
          persistedVersionId: persistedVersionIdRef.current,
        }) ||
        (pinsNeedSync && typeof dataSource.setPinData !== 'function');
      const plan = planDryRun(definitionOutOfSyncWithServer, editable, pinsNeedSync);
      if (plan === 'blocked-unsaved-view') {
        const error = 'Automation has unsaved changes. Switch to Edit to save them, or discard them, before testing.';
        setErrorMessage(error);
        return { ok: false, error };
      }
      await ensureServerPinsKnown(initiatingSlug);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) {
        return { ok: false, error: 'Automation changed before simulation started.' };
      }
      if (plan === 'save-then-simulate') {
        const savedForDryRun = await dataSource.saveDraft(flowForDryRun);
        persistedDefinitionSigRef.current = computeDefinitionSignature(savedForDryRun);
        if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) {
          return { ok: false, error: 'Automation changed before simulation started.' };
        }
        setEditorSaveToken(value => value + 1);
        const cleanSavedForDryRun = pruneSuppressedFlowPins(savedForDryRun, [...suppressedNodeIds]);
        adoptSavedPins(cleanSavedForDryRun);
        setBaselineFlow(cleanSavedForDryRun);
        syncCurrentFlowVersionId(dataSource.getLoadedVersionId?.(cleanSavedForDryRun.slug));
        if (revision === flowRevision.current) {
          latestFlowRef.current = cleanSavedForDryRun;
          setHistory(prev => ({ ...prev, present: cleanSavedForDryRun }));
        }
        await syncPinsToServer(flowForDryRun, suppressedNodeIds);
      } else if (pinsNeedSync) {
        await syncPinsToServer(flowForDryRun, suppressedNodeIds);
        if (mountedRef.current && revision === flowRevision.current && suppressedNodeIds.size > 0) {
          latestFlowRef.current = flowForDryRun;
          setHistory(prev => ({ ...prev, present: flowForDryRun }));
        }
      }
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) {
        return { ok: false, error: 'Automation changed before simulation started.' };
      }
      const simulatedDefinitionSignature = computeDefinitionSignature(latestFlowRef.current);
      const run = await dataSource.simulateFlow(
        flowForDryRun.slug,
        options?.triggerPayload !== undefined ? { triggerPayload: options.triggerPayload } : undefined,
      );
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) {
        return { ok: false, error: 'Automation changed during simulation.' };
      }
      if (revision !== flowRevision.current) {
        const error = 'Automation changed during the dry run. Run it again to see the current trace.';
        setStatusMessage(error);
        return { ok: false, error };
      }
      setRunSteps(run.steps ?? []);
      setRunStepsSource('simulated');
      setRunRefreshToken(value => value + 1);
      setSelectedRunId(run.id);
      setDryRun(run);
      setDryRunDefinitionSig(simulatedDefinitionSignature);
      const active = document.activeElement;
      const typing =
        active instanceof HTMLElement &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.tagName === 'SELECT' ||
          active.isContentEditable);
      if (!typing) {
        setTab('editor');
        onQueryChange?.({ tab: 'editor', run: run.id });
        setPanelTab('results');
        setCheckOpen(false);
        setCopilotOpen(false);
        setSettingsOpen(false);
        setPickerOpen(false);
        setPendingSource(null);
        if (!selectedNodeIdRef.current || selectedNodeIdRef.current.startsWith('__note__:')) {
          updateSelectedNode(latestFlowRef.current.trigger.id);
        }
      }
      setStatusMessage(`Test finished: ${run.status.replaceAll('_', ' ')}.`);
      return { ok: true, openedResults: !typing };
    } catch (reason) {
      const error = reason instanceof Error ? reason.message : 'Unable to run simulation';
      if (mountedRef.current && latestFlowRef.current.slug === initiatingSlug) {
        setErrorMessage(error);
      }
      return { ok: false, error };
    } finally {
      releaseMutationLock(lockToken);
    }
  }, [acquireMutationLock, adoptSavedPins, dataSource, ensureServerPinsKnown, editable, hasPendingInspectorErrors, jsonDirty, onQueryChange, releaseMutationLock, sanitizeFlowPinsForPersistence, syncPinsToServer, updateSelectedNode]);

  const prepareStepTest = useCallback((): StepTestPlan => {
    const current = latestFlowRef.current;
    const { flow: sanitized } = sanitizeFlowPinsForPersistence(current);
    return planStepTest({
      editMode: editable,
      dirty: needsSaveBeforeDryRun({
        dirty: draftDirtyRef.current,
        definitionSignature: computeDefinitionSignature(current),
        persistedDefinitionSignature: persistedDefinitionSigRef.current,
        versionId: currentFlowVersionIdRef.current,
        persistedVersionId: persistedVersionIdRef.current,
      }),
      localPins: sanitized.pinData,
      serverPins: serverPinsRef.current,
    });
  }, [editable, sanitizeFlowPinsForPersistence]);

  function handleApplyJson() {
    setErrorMessage('');
    try {
      const parsed = JSON.parse(jsonDraft) as Record<string, unknown>;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        typeof parsed.slug !== 'string' ||
        typeof parsed.title !== 'string' ||
        !parsed.trigger ||
        typeof parsed.trigger !== 'object' ||
        Array.isArray(parsed.trigger) ||
        typeof (parsed.trigger as Record<string, unknown>).id !== 'string' ||
        typeof (parsed.trigger as Record<string, unknown>).type !== 'string' ||
        !Array.isArray(parsed.nodes) ||
        !Array.isArray(parsed.edges) ||
        parsed.edges.some(
          edge =>
            !edge ||
            typeof edge !== 'object' ||
            Array.isArray(edge) ||
            typeof (edge as Record<string, unknown>).from !== 'string' ||
            typeof (edge as Record<string, unknown>).port !== 'string' ||
            typeof (edge as Record<string, unknown>).to !== 'string',
        )
      ) {
        throw new Error('Automation JSON must include slug, title, trigger (with id and type), nodes array, and valid edges.');
      }
      if (parsed.slug !== latestFlowRef.current.slug) {
        throw new Error('Automation JSON slug must match the open automation.');
      }
      if (parsed.tenant !== undefined) {
        if (!parsed.tenant || typeof parsed.tenant !== 'object' || Array.isArray(parsed.tenant)) {
          throw new Error('Automation JSON tenant must be an object.');
        }
        const rawSlug = (parsed.tenant as Record<string, unknown>).connectProfileSlug;
        if (rawSlug !== undefined && typeof rawSlug !== 'string') {
          throw new Error('Automation JSON tenant.connectProfileSlug must be a string.');
        }
      }
      const nextFlow = pruneStaleHttpPins(parsed as unknown as StudioFlow).flow;
      commitFlow(nextFlow, { applyingJson: true });
      setStatusMessage('Applied JSON changes to canvas.');
    } catch (reason) {
      setErrorMessage(reason instanceof Error ? reason.message : 'Invalid JSON');
    }
  }

  function handleDiscardJson() {
    setJsonDraft(JSON.stringify(latestFlowRef.current, null, 2));
    setJsonDirty(false);
    setErrorMessage('');
    setStatusMessage('Discarded the JSON that was not applied.');
  }

  const isSelectedNote = selectedNodeId.startsWith('__note__:');
  const selectedNoteId = isSelectedNote ? selectedNodeId.slice('__note__:'.length) : '';
  const selectedNote = isSelectedNote
    ? (flow.ui?.notes ?? []).find(note => note.id === selectedNoteId)
    : undefined;

  const isSelectedTrigger = selectedNodeId === flow.trigger.id;
  const selectedNode: StudioNode | undefined = isSelectedTrigger
    ? flow.trigger
    : flow.nodes.find(node => node.id === selectedNodeId);

  const selectedNodeFindings = selectedNodeId
    ? setupFindings(stepValidation, checkReport, selectedNodeId)
    : [];

  function handleUpdateNode(updated: StudioNode) {
    if (!editable) return;
    if (isSelectedTrigger) {
      commitFlow(applyTriggerUpdate(flow, updated));
    } else {
      const candidateFlow: StudioFlow = {
        ...flow,
        nodes: flow.nodes.map(entry => (entry.id === updated.id ? updated : entry)),
      };
      commitFlow(pruneStaleHttpPins(candidateFlow).flow);
    }
  }

  function handleDeleteSelectedNode() {
    if (!editable || !selectedNode || isSelectedTrigger) return;
    commitFlow({
      ...flow,
      nodes: flow.nodes.filter(entry => entry.id !== selectedNode.id),
      edges: flow.edges.filter(
        edge => edge.from !== selectedNode.id && edge.to !== selectedNode.id,
      ),
    });
    updateSelectedNode('');
    setStatusMessage(`Deleted ${stepDisplayName(flow, selectedNode.id)}.`);
  }

  function handleUpdateNote(text: string) {
    if (!editable || !selectedNote) return;
    commitFlow({
      ...flow,
      ui: {
        ...(flow.ui ?? {}),
        notes: (flow.ui?.notes ?? []).map(note =>
          note.id === selectedNote.id ? { ...note, text } : note,
        ),
      },
    });
  }

  function handleDeleteNote() {
    if (!editable || !selectedNote) return;
    commitFlow({
      ...flow,
      ui: {
        ...(flow.ui ?? {}),
        notes: (flow.ui?.notes ?? []).filter(note => note.id !== selectedNote.id),
      },
    });
    updateSelectedNode('');
    setStatusMessage('Deleted sticky note.');
  }

  useEffect(() => {
    let active = true;
    Promise.allSettled([
      dataSource.listFlowSummaries(),
      dataSource.listRuns({ flow: flow.slug }),
      dataSource.listVersions ? dataSource.listVersions(flow.slug) : Promise.resolve([]),
    ]).then(([summariesRes, runsRes, versionsRes]) => {
      if (!active) return;
      if (summariesRes.status !== 'fulfilled' || runsRes.status !== 'fulfilled') {
        setFlowMeta(null);
        return;
      }
      const summary = summariesRes.value.find(item => item.slug === flow.slug);
      if (!summary) {
        setFlowMeta(null);
        return;
      }
      const serverRuns = runsRes.value.filter(run => !run.dryRun);
      const versions = versionsRes.status === 'fulfilled' ? versionsRes.value : [];
      const publishedVersion =
        summary.activeVersionNum ?? versions.find(item => item.published)?.version;
      const latestVersion = versions.reduce((max, item) => Math.max(max, item.version), 0);
      const versionLabel =
        publishedVersion !== undefined
          ? `Version ${publishedVersion}`
          : summary.status === 'draft' && latestVersion > 0
            ? `Draft v${latestVersion}`
            : undefined;
      setFlowMeta({
        status: summary.status,
        ...(versionLabel ? { versionLabel } : {}),
        totalRuns: serverRuns.length,
        runsCapped: serverRuns.length >= 50,
        heldRuns: serverRuns.filter(r => runState(r).filter === 'waiting_approval').length,
        failedRuns: serverRuns.filter(r => runState(r).filter === 'failed').length,
      });
    });
    return () => {
      active = false;
    };
  }, [dataSource, flow.slug, runRefreshToken]);

  const dryRunHandlerRef = useRef<() => void>(() => {});
  const publishHandlerRef = useRef<() => void>(() => {});
  const saveHandlerRef = useRef<() => void>(() => {});
  const modeHandlerRef = useRef<(next: StudioMode) => void>(() => {});
  const applyCopilotRef = useRef<
    (nextFlow: StudioFlow, summary: string, expectedFingerprint: string) => void
  >(() => {});

  const stepName = useCallback((nodeId: string) => stepDisplayName(flow, nodeId), [flow]);
  const showPicker = editable && tab === 'editor' && pickerOpen;
  const copilotAvailable = Boolean(dataSource.draftWithCopilot) && canEditFlow;
  const assistantInFrameOpen = Boolean(frame) && copilotOpen && copilotAvailable;
  const rightPanel = resolveRightPanel({
    tab,
    assistantInFrameOpen,
    inlineAssistantOpen: !frame && copilotOpen && canEditFlow,
    checkOpen,
    hasNote: Boolean(selectedNote),
    hasStep: Boolean(selectedNode),
    settingsOpen,
  });
  const showInlineCopilot = rightPanel === 'assistant';
  const showCheck = rightPanel === 'check';
  const showSidePanel = rightPanel !== 'none';
  const contentEditable = editable && !jsonDirty;
  const unsaved = hasUnsavedWork({ dirty: draftDirty, jsonDirty, pendingInspectorErrors: hasPendingInspectorErrors });
  const unsavedRef = useRef(unsaved);
  unsavedRef.current = unsaved;
  const errorMessageRef = useRef(errorMessage);
  errorMessageRef.current = errorMessage;
  const saveBlockedRef = useRef(saveBlockedMessage);
  saveBlockedRef.current = saveBlockedMessage;
  const saveForLeaveRef = useRef<() => Promise<boolean>>(async () => false);
  saveForLeaveRef.current = () => handleSaveDraft();
  const leaveGuard = useMemo(
    () =>
      createLeaveGuard({
        isUnsaved: () => unsavedRef.current,
        save: () => saveForLeaveRef.current(),
        onChange: setLeaveState,
        saveFailedMessage: () => saveBlockedRef.current || errorMessageRef.current,
      }),
    [],
  );
  const editPublishGuard = useMemo(() => createEditPublishGuard(), []);
  const backGuardRef = useRef<BackGuard | null>(null);
  const leavingRef = useRef(false);
  const leavingTimerRef = useRef(0);
  const markLeaving = useCallback(() => {
    leavingRef.current = true;
    window.clearTimeout(leavingTimerRef.current);
    leavingTimerRef.current = window.setTimeout(() => {
      leavingRef.current = false;
    }, 3000);
  }, []);
  useEffect(() => {
    if (!unsaved) return;
    const handleLink = createLeaveLinkHandler({
      guard: leaveGuard,
      isUnsaved: () => unsavedRef.current,
      location: window.location,
      navigate: href => {
        markLeaving();
        if (backGuardRef.current?.isArmed()) window.location.replace(href);
        else window.location.assign(href);
      },
    });
    const onClick = (event: MouseEvent) => {
      handleLink({
        target: event.target instanceof Element ? event.target : null,
        button: event.button,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        defaultPrevented: event.defaultPrevented,
        preventDefault: () => event.preventDefault(),
        stopImmediatePropagation: () => event.stopImmediatePropagation(),
      });
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (leavingRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const backGuard = backGuardRef.current ?? createBackGuard({
      history: window.history,
      href: () => window.location.href,
      isUnsaved: () => unsavedRef.current,
      request: proceed => leaveGuard.request(proceed),
      onLeaving: markLeaving,
      onNoEarlierPage: () => window.location.replace('/'),
    });
    backGuardRef.current = backGuard;
    backGuard.arm();
    document.addEventListener('click', onClick, true);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      document.removeEventListener('click', onClick, true);
      window.removeEventListener('beforeunload', onBeforeUnload);
      queueMicrotask(() => {
        if (mountedRef.current && !leavingRef.current && !unsavedRef.current) backGuard.disarm();
      });
    };
  }, [unsaved, leaveGuard, markLeaving]);
  useEffect(() => {
    const handleHash = createHashLinkHandler({
      find: id => document.getElementById(id),
      location: window.location,
      replaceUrl: url => window.history.replaceState(window.history.state, '', url),
      reveal: target => {
        if (!target.matches('a[href], button, input, select, textarea, [tabindex]')) target.setAttribute('tabindex', '-1');
        target.scrollIntoView?.();
        target.focus({ preventScroll: true });
      },
    });
    const onClick = (event: MouseEvent) => {
      handleHash({
        target: event.target instanceof Element ? event.target : null,
        button: event.button,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        defaultPrevented: event.defaultPrevented,
        preventDefault: () => event.preventDefault(),
        stopImmediatePropagation: () => event.stopImmediatePropagation(),
      });
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, []);
  const publishWaitTimerRef = useRef(0);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat && event.key === 'Enter') editPublishGuard.markRepeat();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.clearTimeout(publishWaitTimerRef.current);
    };
  }, [editPublishGuard]);
  const prevPhonePanelRef = useRef<{ panel: typeof rightPanel; tab: InspectorTab; step: string } | null>(null);
  useEffect(() => {
    const prev = prevPhonePanelRef.current;
    prevPhonePanelRef.current = { panel: rightPanel, tab: panelTab, step: selectedNodeId };
    if (!isNarrowViewport(window)) return;
    const behavior = preferredScrollBehavior(window);
    if (
      rightPanel !== 'none' &&
      (prev === null ||
        prev.panel !== rightPanel ||
        (rightPanel === 'step' && (prev.tab !== panelTab || prev.step !== selectedNodeId)))
    ) {
      const panel = rootRef.current?.querySelector<HTMLElement>('.studio-inspector:not([hidden])');
      panel?.scrollIntoView?.({ block: 'start', behavior });
    } else if (prev !== null && prev.panel !== 'none' && rightPanel === 'none') {
      const target = canvasFocusTarget(prev.step) ?? rootRef.current?.querySelector<HTMLElement>('.studio-canvas');
      target?.scrollIntoView?.({ block: 'start', behavior });
    }
  }, [rightPanel, panelTab, selectedNodeId]);
  useEffect(() => {
    const onPop = () => backGuardRef.current?.onPopState();
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => {
    if (panelFocusSeq === 0) return;
    let attempts = 0;
    let handle = 0;
    const attempt = () => {
      focusPanelTitle(rootRef.current);
      attempts += 1;
      if (attempts < 2) handle = window.requestAnimationFrame(attempt);
    };
    handle = window.requestAnimationFrame(attempt);
    return () => window.cancelAnimationFrame(handle);
  }, [panelFocusSeq]);
  const notReachedIds = useMemo(
    () =>
      dryRunMatchesDraft && dryRun
        ? stepsNotReached(flow.nodes.map(node => node.id), dryRun.steps ?? [], stepOwner)
        : [],
    [dryRunMatchesDraft, dryRun, flow.nodes, stepOwner],
  );
  const pickerItems = useMemo(() => resolvePickerItems(palette, pendingSource !== null, Boolean(pendingSource?.target)), [palette, pendingSource]);
  const selectedDryRunStepIndex =
    dryRun && dryRunStepSelection?.run === dryRun ? dryRunStepSelection.index : null;
  const selectedDryRunStep = useMemo(
    () => resolveSelectedStep(dryRun?.steps ?? [], selectedNodeId, selectedDryRunStepIndex, stepOwner),
    [dryRun, selectedNodeId, selectedDryRunStepIndex, stepOwner],
  );
  const pendingSourceLabel = pendingSource ? buildInsertAfterLabel(flow, pendingSource) : undefined;

  function handleTestResultSelect(nodeId: string, index: number) {
    handleDryRunStepSelect(nodeId, index);
  }

  const editorActions = useMemo(
    () =>
      buildEditorActions({
        editing: editable,
        canEdit: canEditFlow,
        canPublish: canPublishFlow,
        busyAction,
        draftsBlocked: hasPendingInspectorErrors,
        onTest: () => dryRunHandlerRef.current(),
        onSaveDraft: () => saveHandlerRef.current(),
        onPublish: () => publishHandlerRef.current(),
        onEdit: () => {
          editPublishGuard.markEdit();
          modeHandlerRef.current('edit');
        },
      }),
    [editable, canEditFlow, canPublishFlow, busyAction, hasPendingInspectorErrors, editPublishGuard],
  );

  const frameHeaderOverride = useMemo<FlowsPageHeaderOverride | null>(() => {
    if (!frame) return null;
    return {
      title: flow.title,
      back: { label: frame.appName, href: '/' },
      actions: toFrameActions(editorActions),
      ...(copilotAvailable
        ? {
            assistant: {
              name: 'Copilot',
              context: flow.title,
              open: copilotOpen,
              onOpenChange: setCopilotOpen,
              content: (
                <div className="studio-frame-body">
                  <CopilotPanel
                    inFrame
                    flow={flow}
                    flowFingerprint={contentSha256}
                    hasUnappliedJson={jsonDirty}
                    dataSource={dataSource}
                    editable={editable}
                    canAuthor={canEditFlow}
                    connectTools={copilotConnectTools}
                    onApply={(nextFlow, summary, expectedFingerprint) =>
                      applyCopilotRef.current(nextFlow, summary, expectedFingerprint)
                    }
                    onClose={() => setCopilotOpen(false)}
                  />
                </div>
              ),
            },
          }
        : {}),
    };
  }, [
    frame,
    flow,
    editorActions,
    copilotAvailable,
    canEditFlow,
    editable,
    dataSource,
    copilotOpen,
    contentSha256,
    jsonDirty,
    copilotConnectTools,
  ]);
  useFlowsPageHeader(frameHeaderOverride);

  const isBusy = () => busyActionRef.current !== null;
  dryRunHandlerRef.current = guardBusy(isBusy, () => {
    void handleDryRun(testData.kind === 'recent' ? { triggerPayload: testData.payload } : undefined).then(result => {
      if (result.ok && result.openedResults) requestPanelFocus();
      window.requestAnimationFrame(() => {
        if (focusLost(document.activeElement, document.body)) focusButtonByLabel(document, ['Test', 'Testing…']);
      });
    });
  });
  saveHandlerRef.current = guardBusy(isBusy, () => {
    const restore = () =>
      window.requestAnimationFrame(() => {
        if (focusLost(document.activeElement, document.body)) focusButtonByLabel(document, ['Save draft', 'Saving…']);
      });
    restore();
    void handleSaveDraft().finally(restore);
  });
  publishHandlerRef.current = guardBusy(isBusy, () => {
    const blockReason = editPublishGuard.publishBlockReason();
    if (blockReason === 'repeat') return;
    if (blockReason === 'edit') {
      setStatusMessage(PUBLISH_WAIT_MESSAGE);
      window.clearTimeout(publishWaitTimerRef.current);
      publishWaitTimerRef.current = window.setTimeout(() => {
        setStatusMessage(prev => (prev === PUBLISH_WAIT_MESSAGE ? '' : prev));
      }, Math.max(1, editPublishGuard.remainingWaitMs()));
      return;
    }
    window.clearTimeout(publishWaitTimerRef.current);
    if (publishBlocked(checkReport)) {
      openCheck({ focusFirst: true });
      return;
    }
    void handlePublish();
  });
  modeHandlerRef.current = next => {
    if (!canEditFlow && next === 'edit') return;
    updateMode(next);
  };
  applyCopilotRef.current = (nextFlow, summary, expectedFingerprint) => {
    handleApplyCopilotDraft(nextFlow, summary, expectedFingerprint);
  };

  const controls = editingControls({ editable, jsonDirty, canUndo: canUndo(history), canRedo: canRedo(history) });
  const moreItems: MoreMenuItem[] = [
    { label: "This automation's settings", onSelect: openFlowSettings },
    { label: 'Tidy up', onSelect: handleAutoLayout, disabled: controls.tidyUp.disabled, ...(controls.tidyUp.reason ? { reason: controls.tidyUp.reason } : {}) },
    { label: 'Add note', onSelect: handleAddStickyNote, disabled: controls.addNote.disabled, ...(controls.addNote.reason ? { reason: controls.addNote.reason } : {}) },
    ...(canEditFlow ? [{ label: 'Import', onSelect: () => setImportModalOpen(true) }] : []),
    { label: 'GitOps', onSelect: () => updateTab('gitops') },
  ];

  return (
    <section
      ref={rootRef}
      className="studio-workspace"
      data-ds-theme={frame ? undefined : 'archway'}
      data-ds-mode={frame ? undefined : hostColorMode}
      data-outline-primary={editorActions.primary?.id === 'edit' ? '' : undefined}
      aria-label={`Automation editor for ${flow.title}`}>
      <header className="studio-editor-bar nokey">
        <div className="studio-editor-bar-start" aria-label="Automation status">
          {!frame && <h1 className="studio-editor-title">{flow.title}</h1>}
          {flowMeta && (
            <span className={`studio-live-pill${flowMeta.status === 'active' ? ' is-on' : ''}`}>
              <span className="studio-live-dot" aria-hidden="true" />
              <span>{statusWord(flowMeta.status)}</span>
            </span>
          )}
          {flowMeta?.versionLabel && <span className="studio-version-label">{flowMeta.versionLabel}</span>}
          {(numbers.status === 'unavailable' || numbers.status === 'none') && (
            <span className="studio-numbers-note" role="status">
              {numbers.status === 'none' ? NUMBERS_AFTER_PUBLISH_MESSAGE : NUMBERS_UNAVAILABLE_MESSAGE}
            </span>
          )}
          {unsaved && <span className="studio-unsaved">Unsaved changes</span>}
          {!editable && flowMeta && (
            <span className="studio-run-counts">
              <a href={runListHref(flow.slug)}>
                {flowMeta.totalRuns}
                {flowMeta.runsCapped ? '+' : ''} run{flowMeta.totalRuns === 1 && !flowMeta.runsCapped ? '' : 's'}
              </a>
              <a href={runListHref(flow.slug, 'waiting_approval')}>{flowMeta.heldRuns} held</a>
              <a href={runListHref(flow.slug, 'failed')}>{flowMeta.failedRuns} failed</a>
            </span>
          )}
        </div>

        <div className="studio-editor-bar-middle">
          <div className="studio-segmented studio-view-tabs" role="tablist" aria-label="Workspace view">
            {EDITOR_VIEWS.map(view => (
              <button
                key={view.id}
                type="button"
                role="tab"
                className="studio-segment-btn"
                aria-selected={tab === view.id}
                onClick={() => updateTab(view.id)}
              >
                {view.label}
              </button>
            ))}
          </div>
          <label className="studio-view-menu">
            <span className="studio-sr-only">View</span>
            <select
              className="studio-input"
              aria-label="View"
              value={tab}
              onChange={event => updateTab(normalizeTab(event.target.value))}
            >
              {EDITOR_VIEWS.map(view => (
                <option key={view.id} value={view.id}>
                  {view.label}
                </option>
              ))}
              {tab === 'gitops' && <option value="gitops">{editorViewLabel('gitops')}</option>}
            </select>
            <ChevronDown size={14} aria-hidden="true" />
          </label>
        </div>

        <div className="studio-editor-bar-end">
          {editable && (
            <div className="studio-toolbar-group" role="group" aria-label="History">
              <button
                type="button"
                className="studio-icon-button"
                aria-label="Undo"
                disabled={controls.undo.disabled}
                title={controls.undo.reason}
                onClick={() => {
                  handleUndo();
                  settleHistoryFocus(['[aria-label="Redo"]', '.studio-canvas']);
                }}
              >
                <Undo2 size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="studio-icon-button"
                aria-label="Redo"
                disabled={controls.redo.disabled}
                title={controls.redo.reason}
                onClick={() => {
                  handleRedo();
                  settleHistoryFocus(['[aria-label="Undo"]', '.studio-canvas']);
                }}
              >
                <Redo2 size={15} aria-hidden="true" />
              </button>
            </div>
          )}
          <CheckButton report={checkReport} open={showCheck} onToggle={toggleCheck} />
          <MoreMenu items={moreItems} />
          {editable && (
            <button
              type="button"
              className="studio-button"
              onClick={() => {
                modeHandlerRef.current('view');
                window.requestAnimationFrame(() => {
                  if (focusLost(document.activeElement, document.body)) focusButtonByLabel(document, ['Edit']);
                });
              }}
            >
              Done
            </button>
          )}
          {!frame && <EditorActionButtons actions={editorActions} />}
          {!frame && copilotAvailable && (
            <button
              type="button"
              className="studio-button studio-copilot-button"
              title="AI Copilot"
              aria-pressed={copilotOpen}
              onClick={() => {
                if (!copilotOpen) {
                  closePicker();
                  setCheckOpen(false);
                  setSettingsOpen(false);
                  updateSelectedNode('');
                }
                setCopilotOpen(open => !open);
              }}
            >
              <span className="studio-copilot-label">AI Copilot</span>
            </button>
          )}
        </div>
      </header>

      {extensionsUnavailable && (
        <div className="studio-banner nokey" role="status">
          Extensions are unavailable. Showing built-in provider extensions.
        </div>
      )}

      {paletteWarnings.length > 0 && <div className="studio-banner nokey" role="status">{paletteWarnings.join(' ')}</div>}

      {jsonDirty && tab !== 'json' && (
        <div className="studio-banner nokey" role="status">
          <span>{JSON_BLOCK_MESSAGE}. Your typed JSON is waiting on the JSON view.</span>
          <button type="button" className="studio-button" onClick={() => updateTab('json')}>
            Open JSON
          </button>
        </div>
      )}

      {saveBlockedMessage && !errorMessage && (
        <div className="studio-banner is-error nokey" role="alert" data-save-blocked>
          <span>{saveBlockedMessage}</span>
        </div>
      )}

      {(statusMessage || errorMessage) && (
        <div
          className={errorMessage ? 'studio-banner is-error nokey' : 'studio-banner nokey'}
          role={errorMessage ? 'alert' : 'status'}
        >
          <span>{errorMessage || statusMessage}</span>
          <button
            type="button"
            className="studio-button"
            onClick={() => {
              setStatusMessage('');
              setErrorMessage('');
            }}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className={`studio-workbench${showSidePanel && !showPicker ? ' has-side-panel' : ''}`}>
        <div className={`studio-stage${showPicker ? ' has-drawer' : ''}`}>
          {tab === 'gitops' ? <GitOpsPanel flow={flow} editorSaveToken={editorSaveToken} editable={editable} canPublish={canPublishFlow} mutationBusy={Boolean(busyAction)} hasUnappliedDrafts={jsonDirty || hasPendingInspectorErrors} acquireMutationLock={() => acquireMutationLock('gitops')} releaseMutationLock={releaseMutationLock} dataSource={dataSource} onChange={commitFlow} getFlowRevision={() => flowRevision.current} onPublished={() => setRunRefreshToken(count => count + 1)} onServerMutated={() => invalidatePersistedSync({ definitionSignature: persistedDefinitionSigRef, versionId: persistedVersionIdRef, serverPins: serverPinsRef })} onReplaceFlow={(next, expectedRevision, replaceOptions) => { adoptPersistedFlow(next, replaceOptions); syncCurrentFlowVersionId(dataSource.getLoadedVersionId?.(next.slug) ?? undefined); setObservedRefreshToken(count => count + 1); const hasLocalDrafts = jsonDirty || hasPendingInspectorErrors; if ((expectedRevision !== undefined && flowRevision.current !== expectedRevision) || hasLocalDrafts) { setStatusMessage('Applied draft; newer local edits were preserved.'); return; } latestFlowRef.current = next; flowRevision.current += 1; setHistory(createHistory(next)); setDryRun(null); setJsonDirty(false); setCodeDrafts({}); setCodeInputDrafts({}); setCodeInputModes({}); setFilterDrafts({}); setReentryDrafts({}); setErrorMessage(''); }} /> : tab === 'json' ? (
            <div className="studio-json-pane">
              <div className="studio-json-bar">
                <span className="studio-muted mono">SHA-256 {contentSha256}</span>
                {editable && (
                  <div className="studio-toolbar-group">
                    <button type="button" className="studio-button" disabled={!jsonDirty} onClick={handleDiscardJson}>
                      Discard JSON
                    </button>
                    <button
                      type="button"
                      className="studio-button"
                      disabled={!jsonDirty}
                      onClick={handleApplyJson}
                    >
                      Apply JSON
                    </button>
                  </div>
                )}
              </div>
              <textarea
                aria-label="Canonical flow definition JSON"
                className="studio-json-editor mono"
                readOnly={!editable}
                value={jsonDraft}
                onChange={event => {
                  flowRevision.current += 1;
                  setJsonDraft(event.target.value);
                  setJsonDirty(true);
                }}
              />
            </div>
          ) : (
            <>
            <FlowCanvas
              flow={flow}
              editable={contentEditable}
              selectedNodeId={selectedNodeId}
              validation={stepValidation}
              steps={tab === 'runs' ? runSteps : dryRun ? (dryRun.steps ?? []) : []}
              palette={palette}
              onChange={commitFlow}
              onSelect={handleCanvasSelect}
              onDropItem={addDropItem}
              onAddNext={tab === 'editor' && !jsonDirty ? (nodeId, port, splice, returnFocusKey) => openPicker({ source: { nodeId, port, ...splice }, ...(returnFocusKey ? { returnFocusKey } : {}) }) : undefined}
              onAddStep={tab === 'editor' && !jsonDirty ? () => (pickerOpen && !pendingSource ? closePicker() : openPicker()) : undefined}
              onUndo={handleUndo}
              runStatus={tab === 'runs' ? undefined : dryRun?.status}
              runErrorSummary={tab === 'runs' ? undefined : dryRun?.errorSummary}
              highlightPath={shouldHighlightRunPath({
                historical: tab === 'runs',
                dirty: draftDirty,
                runStepsSource,
                runVersionId: runStepsVersionId,
                currentVersionId: currentFlowVersionId,
                dryRunMatchesDraft,
              })}
              diffByNode={tab === 'runs' ? runDiffByNode : undefined}
              focusNodeRequest={focusNodeRequest}
              onFocusNodeHandled={handleFocusNodeHandled}
              colorMode={hostColorMode}
              interactiveDelete={tab === 'editor'}
              numbers={canShowNumbers ? numbers : undefined}
              onToggleNumbers={canShowNumbers ? toggleNumbers : undefined}
              onOpenStart={openStartPanel}
            />
            {showPicker && (
              <NodePalette
                items={pickerItems}
                onAdd={item => addPaletteItem(item)}
                onClose={dismissPicker}
                focusToken={pickerFocusToken}
                {...(pendingSourceLabel ? { insertAfterLabel: pendingSourceLabel } : {})}
                excludeTriggers={pendingSource !== null}
              />
            )}
            </>
          )}
        </div>

        {showSidePanel && (<>

        {showInlineCopilot ? (
          <CopilotPanel
            flow={flow}
            flowFingerprint={contentSha256}
            hasUnappliedJson={jsonDirty}
            dataSource={dataSource}
            editable={editable}
            canAuthor={canEditFlow}
            connectTools={copilotConnectTools}
            onApply={handleApplyCopilotDraft}
            onClose={() => setCopilotOpen(false)}
          />
        ) : rightPanel === 'runs' ? (
          <RunInspector
            dataSource={dataSource}
            flowSlug={flow.slug}
            runId={selectedRunId || undefined}
            selectedNodeId={selectedNodeId || undefined}
            nodeOrder={flowNodeOrder}
            refreshToken={runRefreshToken}
            editable={editable}
            canReplay={canPublishFlow}
            onRunChange={updateSelectedRun}
            onNodeChange={updateSelectedNode}
            onStepsLoaded={(steps, source, flowVersionId) => {
              setRunSteps(steps);
              setRunStepsSource(source);
              setRunStepsVersionId(flowVersionId);
            }}
            onDiffChange={handleRunDiffChange}
            onRunReplayed={newRunId => {
              setRunRefreshToken(value => value + 1);
              if (newRunId) updateSelectedRun(newRunId);
            }}
            onRunDrySimulation={() => dryRunHandlerRef.current()}
            simulationDisabled={Boolean(busyAction)}
            onPinOutput={editable && historicalRunMatchesDraft ? pinHistoricalStepOutput : undefined}
            actionLedgerUrl={actionLedgerUrl}
          />
        ) : showCheck ? (
          <CheckPanel
            report={checkReport}
            stepName={stepName}
            onShowStep={showStepFromCheck}
            onOpenSettings={() => openFlowSettings()}
            onClose={closeCheck}
            focusFirstProblem={checkFocus.first}
            focusToken={checkFocus.token}
            hidden={showPicker}
          />
        ) : rightPanel === 'note' && selectedNote ? (
          <aside
            className="studio-inspector studio-panel nokey"
            aria-label="Sticky note settings"
            hidden={showPicker}
            tabIndex={-1}
            onKeyDown={event => handlePanelEscape(event, closeSelectedPanel)}
          >
            <div className="studio-panel-header">
              <h2 tabIndex={-1} data-panel-title>Sticky note</h2>
              <div className="studio-panel-header-end">
                <span className="studio-code-tag mono">{selectedNote.id}</span>
                <button type="button" className="studio-icon-button" aria-label="Close inspector" onClick={closeSelectedPanel}>
                  <X size={15} aria-hidden="true" />
                </button>
              </div>
            </div>
            <div className="studio-inspector-section">
              <label className="studio-field">
                <span className="studio-field-label">Note text</span>
                <textarea
                  className="studio-input"
                  rows={5}
                  disabled={!contentEditable}
                  value={selectedNote.text}
                  onChange={event => handleUpdateNote(event.target.value)}
                />
              </label>
              {editable && (
                <button
                  type="button"
                  className="studio-button studio-danger-btn"
                  onClick={handleDeleteNote}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  <span>Delete note</span>
                </button>
              )}
            </div>
          </aside>
        ) : rightPanel === 'step' && selectedNode ? (
          <NodeInspector
            hidden={showPicker}
            numbers={canShowNumbers ? numbers : undefined}
            flow={flow}
            dataSource={dataSource}
            manifests={manifests ?? []}
            connectTools={effectiveConnectTools}
            liveConnectTools={liveConnectTools}
            liveConnectToolNames={liveConnectToolNames}
            observedSchemas={observedSchemas}
            onRefreshConnectTools={
              dataSource.listConnectTools
                ? () => {
                    manualRefreshRequestedRef.current = true;
                    setLiveConnectRefreshToken(count => count + 1);
                  }
                : undefined
            }
            runSteps={recordedRunSteps}
            commitFlow={commitFlow}
            node={selectedNode}
            isTrigger={isSelectedTrigger}
            palette={palette}
            pickers={allPickers}
            findings={selectedNodeFindings}
            disabled={!contentEditable}
            connectProfileSlug={flow.tenant?.connectProfileSlug}
            connectConsoleUrl={connectConsoleUrl}
            codeDrafts={codeDrafts}
            onCodeDraftsChange={updater => {
              flowRevision.current += 1;
              setCodeDrafts(updater);
            }}
            codeInputDrafts={codeInputDrafts}
            onCodeInputDraftsChange={updater => {
              flowRevision.current += 1;
              setCodeInputDrafts(updater);
            }}
            codeInputModes={codeInputModes}
            onCodeInputModesChange={setCodeInputModes}
            filterDrafts={filterDrafts}
            onFilterDraftsChange={updater => {
              flowRevision.current += 1;
              setFilterDrafts(updater);
            }}
            reentryDrafts={reentryDrafts}
            onReentryDraftsChange={updater => {
              flowRevision.current += 1;
              setReentryDrafts(updater);
            }}
            onCommitPin={contentEditable ? handleCommitPinData : undefined}
            onOpenFlowSettings={isSelectedTrigger ? () => openFlowSettings() : undefined}
            prepareStepTest={prepareStepTest}
            onChange={handleUpdateNode}
            onDelete={!isSelectedTrigger ? handleDeleteSelectedNode : undefined}
            onClose={closeSelectedPanel}
            testSteps={dryRunMatchesDraft ? (dryRun?.steps ?? []) : []}
            testStep={dryRunMatchesDraft ? selectedDryRunStep : undefined}
            testRunActive={dryRunMatchesDraft}
            testRunStale={isDryRunStale(Boolean(dryRun), dryRunMatchesDraft)}
            testRunStatus={dryRun?.status}
            testRunErrorSummary={dryRun?.errorSummary}
            tab={panelTab}
            onTabChange={setPanelTab}
            stepTitle={stepName(selectedNode.id)}
            testResults={
              <TestResultsPanel
                run={dryRun}
                stale={!dryRunMatchesDraft}
                busy={busyAction === 'simulate'}
                selectedNodeId={selectedNodeId}
                selectedIndex={selectedDryRunStepIndex}
                stepName={stepName}
                onSelectStep={handleTestResultSelect}
                stepOwner={stepOwner}
                notReached={notReachedIds}
                testData={testData}
                recentEvents={recentEvents}
                onChooseTestData={setTestData}
                onOpenCustomData={() => setTriggerTesterOpen(true)}
                editable={editable}
                pinnedData={flow.pinData}
                onPinOutput={editable && dryRunMatchesDraft ? pinDryRunStepOutput : undefined}
              />
            }
            connectedAccounts={connectedAccounts}
            onAssignStepAccount={editable ? (nodeId, account) => {
              const next = JSON.parse(JSON.stringify(flow)) as StudioFlow;
              const setRef = (obj: unknown, depth: number): boolean => {
                if (depth > 32 || !obj || typeof obj !== 'object') return false;
                if (Array.isArray(obj)) {
                  let hit = false;
                  for (const item of obj) if (setRef(item, depth + 1)) hit = true;
                  return hit;
                }
                const rec = obj as Record<string, unknown>;
                let hit = false;
                if (typeof rec.$secretRef === 'string' && /^connect:/.test(rec.$secretRef) && account.credentialRef) {
                  rec.$secretRef = account.credentialRef;
                  hit = true;
                }
                for (const child of Object.values(rec)) if (setRef(child, depth + 1)) hit = true;
                return hit;
              };
              const updateNodes = (list: unknown[], depth: number): boolean => {
                if (depth > 8) return false;
                for (const item of list) {
                  if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
                  const rec = item as Record<string, unknown>;
                  if (rec.id === nodeId) {
                    const replaced = setRef(rec, 0);
                    if (!replaced && rec.type === 'http_request' && account.credentialRef) {
                      const headers = rec.headers && typeof rec.headers === 'object' && !Array.isArray(rec.headers)
                        ? { ...(rec.headers as Record<string, unknown>) }
                        : {};
                      headers.Authorization = { $secretRef: account.credentialRef };
                      rec.headers = headers;
                    }
                    return true;
                  }
                  if (rec.type === 'for_each' && rec.body && typeof rec.body === 'object' && !Array.isArray(rec.body) && Array.isArray((rec.body as Record<string, unknown>).nodes)) {
                    if (updateNodes((rec.body as Record<string, unknown>).nodes as unknown[], depth + 1)) return true;
                  }
                }
                return false;
              };
              const updated = nodeId === next.trigger.id
                ? (setRef(next.trigger, 0), true)
                : updateNodes(next.nodes, 0);
              if (!updated) return;
              const nextFlow = { ...next, tenant: { ...next.tenant, connectProfileSlug: account.profileSlug } } as StudioFlow;
              const ui = nextFlow.ui ?? {} as Record<string, unknown>;
              const cm = (ui as Record<string, unknown>).credentialMappings;
              const cmRec: Record<string, unknown> = cm && typeof cm === 'object' && !Array.isArray(cm) ? { ...cm as Record<string, unknown> } : {};
              for (const [key, val] of Object.entries(cmRec)) {
                if (val && typeof val === 'object' && !Array.isArray(val) && (val as Record<string, unknown>).nodeId === nodeId && (val as Record<string, unknown>).open === true) {
                  delete cmRec[key];
                }
              }
              nextFlow.ui = { ...ui, credentialMappings: cmRec } as StudioFlow['ui'];
              commitFlow(nextFlow);
            } : undefined}
          />
        ) : (
          <aside
            className="studio-inspector studio-panel nokey"
            aria-label="This automation's settings"
            hidden={showPicker}
            tabIndex={-1}
            onKeyDown={event => handlePanelEscape(event, closeFlowSettings)}
          >
            <div className="studio-panel-header">
              <h2 tabIndex={-1} data-panel-title>This automation&apos;s settings</h2>
              <div className="studio-panel-header-end">
                                <button type="button" className="studio-icon-button" aria-label="Close this automation's settings" onClick={closeFlowSettings}>
                  <X size={15} aria-hidden="true" />
                </button>
              </div>
            </div>

            <section className="studio-inspector-section">
              <label className="studio-field">
                <span className="studio-field-label">Title</span>
                <input
                  className="studio-input"
                  disabled={!contentEditable}
                  value={flow.title}
                  onChange={event => commitFlow({ ...flow, title: event.target.value })}
                />
              </label>
              <label className="studio-field">
                <span className="studio-field-label">Description</span>
                <textarea
                  className="studio-input"
                  rows={3}
                  disabled={!contentEditable}
                  value={flow.description ?? ''}
                  onChange={event => {
                    const next: StudioFlow = { ...flow };
                    if (event.target.value) next.description = event.target.value;
                    else delete next.description;
                    commitFlow(next);
                  }}
                />
              </label>
              <label className="studio-field">
                <span className="studio-field-label">Connect profile</span>
                <input
                  className="studio-input mono"
                  disabled={!contentEditable}
                  value={flow.tenant?.connectProfileSlug ?? ''}
                  onChange={event =>
                    commitFlow({
                      ...flow,
                      tenant: {
                        ...(flow.tenant ?? {}),
                        connectProfileSlug: event.target.value,
                      },
                    })
                  }
                />
              </label>
              <label className="studio-checkbox-row">
                <input
                  type="checkbox"
                  disabled={!contentEditable}
                  checked={flow.tenant?.consentPolicy?.cancelOnWithdrawal === true}
                  onChange={event =>
                    commitFlow({
                      ...flow,
                      tenant: {
                        ...(flow.tenant ?? {}),
                        consentPolicy: {
                          ...(flow.tenant?.consentPolicy ?? {}),
                          cancelOnWithdrawal: event.target.checked,
                        },
                      },
                    })
                  }
                />
                <span>Cancel active runs on consent withdrawal</span>
              </label>
              <label className="studio-field">
                <span className="studio-field-label">Automation to run on errors</span>
                <input
                  className="studio-input mono"
                  disabled={!contentEditable}
                  placeholder="Optional automation slug"
                  value={flow.errorFlowSlug ?? ''}
                  onChange={event => {
                    const next: StudioFlow = { ...flow };
                    if (event.target.value) next.errorFlowSlug = event.target.value;
                    else delete next.errorFlowSlug;
                    commitFlow(next);
                  }}
                />
              </label>
            </section>

          </aside>
        )}
        </>)}
      </div>

      <TriggerTesterModal
        open={triggerTesterOpen}
        flow={flow}
        editable={editable}
        busy={busyAction === 'simulate'}
        onClose={() => setTriggerTesterOpen(false)}
        onRunSimulation={async payload => {
          const outcome = await handleDryRun({ triggerPayload: payload });
          if (outcome.ok) {
            const next = rememberRecentEvent(recentEvents, payload, new Date());
            setRecentEvents(next);
            if (next[0]) setTestData(next[0]);
          }
          return outcome;
        }}
        onPinFixture={
          editable ? payload => handleCommitPinData(flow.trigger.id, payload) : undefined
        }
      />

      <ImportFlowModal
        open={importModalOpen}
        dataSource={dataSource}
        connectConsoleUrl={connectConsoleUrl}
        onClose={() => setImportModalOpen(false)}
        onImportedFlow={saved => {
          const open = () => {
            if (onNavigateToFlow) {
              onNavigateToFlow(saved.slug);
            } else {
              window.location.assign(`/flows/${encodeURIComponent(saved.slug)}?mode=edit`);
            }
          };
          setImportModalOpen(false);
          leaveGuard.request(open);
        }}
      />
      {leaveState.open && <LeaveDialog state={leaveState} onChoose={choice => void leaveGuard.choose(choice)} />}
    </section>
  );
}
