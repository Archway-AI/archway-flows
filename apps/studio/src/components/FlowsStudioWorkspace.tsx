'use client';

import { canonicalizeJson, scanRawSecrets, sha256Hex } from '@archwayai/flows-config';
import {
  exportTop25ConnectTools,
  isValidCopilotConnectTool,
  type ExtensionManifest,
  type ExtensionPicker,
  type PinnedConnectToolDescriptor,
} from '@archwayai/flows-extensions';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  FileUp,
  LayoutGrid,
  LoaderCircle,
  Play,
  Plus,
  Redo2,
  Save,
  Search,
  Settings2,
  SlidersHorizontal,
  StickyNote,
  Trash2,
  Undo2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getDefaultWave5cClient, type ConnectedAccount } from '../lib/wave5c-api';
import { ensureBrowserBuffer } from '../lib/browser-shims/ensure-buffer';
import {
  derivePendingCodeInputErrors,
  derivePendingFilterDraftErrors,
  pruneRecordByNodeIds,
  type CodeInputDraftEntry,
  type CodeInputModeCache,
  type CodeSourceDraft,
} from '../lib/code-input-draft';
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
import { CopilotPanel } from './CopilotPanel';
import { DryRunDrawer } from './DryRunDrawer';
import {
  useFlowsFrame,
  useFlowsPageHeader,
  type FlowsPageHeaderOverride,
} from './FlowsAppFrame';
import { GitOpsPanel } from './GitOpsPanel';
import { FlowCanvas, useHostColorMode } from './FlowCanvas';
import { ImportFlowModal } from './ImportFlowModal';
import { NodeInspector } from './NodeInspector';
import { NodePalette } from './NodePalette';
import { RunInspector } from './RunInspector';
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
  const [liveConnectAvailable, setLiveConnectAvailable] = useState(false);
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
  const [dryRun, setDryRun] = useState<StudioRun | null>(null);
  const [dryRunDefinitionSig, setDryRunDefinitionSig] = useState<string | undefined>(undefined);
  const [dryRunStepSelection, setDryRunStepSelection] = useState<{ run: StudioRun; index: number } | null>(null);
  const [focusNodeRequest, setFocusNodeRequest] = useState<{ id: string; seq: number } | null>(null);
  const handleFocusNodeHandled = useCallback((seq: number) => {
    setFocusNodeRequest(prev => (prev && prev.seq === seq ? null : prev));
  }, []);
  const [revealCount, setRevealCount] = useState(0);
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
    return token;
  }, []);
  const releaseMutationLock = useCallback((token: symbol) => {
    if (mutationLockTokenRef.current !== token) return;
    mutationLockTokenRef.current = null;
    busyActionRef.current = null;
    setBusyAction(null);
  }, []);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [codeDrafts, setCodeDrafts] = useState<Record<string, CodeSourceDraft>>({});
  const [codeInputDrafts, setCodeInputDrafts] = useState<Record<string, CodeInputDraftEntry>>({});
  const [codeInputModes, setCodeInputModes] = useState<Record<string, CodeInputModeCache>>({});
  const [filterDrafts, setFilterDrafts] = useState<Record<string, CodeInputDraftEntry>>({});
  const [jsonDraft, setJsonDraft] = useState<string>(() => JSON.stringify(initialFlow, null, 2));
  const [jsonDirty, setJsonDirty] = useState(false);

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
    setLiveConnectAvailable(false);
    if (!dataSource.listConnectTools || !profile) {
      return;
    }
    dataSource
      .listConnectTools(profile, forceRefresh ? { refresh: true } : undefined)
      .then(result => {
        if (active) {
          setLiveConnectAvailable(result.liveAvailable === true);
          setLiveConnectTools(result.liveAvailable ? result.tools : []);
        }
      })
      .catch(() => {
        if (active) {
          setLiveConnectAvailable(false);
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
  const cancelAccountRefreshRef = useRef<(() => void) | undefined>(undefined);
  const refreshConnectedAccounts = useCallback(() => {
    cancelAccountRefreshRef.current?.();
    let active = true;
    cancelAccountRefreshRef.current = () => { active = false; };
    getDefaultWave5cClient()
      .fetchConnectedAccounts()
      .then(result => {
        if (active) setConnectedAccounts(result.status === 'ok' ? result.accounts : null);
      })
      .catch(() => {
        if (active) setConnectedAccounts(null);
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

  const validation = useMemo(
    () =>
      liveConnectAvailable
        ? validateStudioFlow(flow, liveConnectTools, { liveOnly: true, connectedAccounts })
        : validateStudioFlow(flow, effectiveConnectTools, { connectedAccounts }),
    [flow, liveConnectAvailable, liveConnectTools, effectiveConnectTools, connectedAccounts],
  );

  const pendingInspectorErrors = useMemo(
    () => ({
      ...derivePendingCodeInputErrors(flow.nodes, codeInputDrafts),
      ...derivePendingFilterDraftErrors(flow, filterDrafts),
    }),
    [flow, codeInputDrafts, filterDrafts],
  );
  const hasPendingInspectorErrors = Object.keys(pendingInspectorErrors).length > 0;

  const contentSha256 = useMemo(() => {
    try {
      return sha256Hex(canonicalizeJson(flow));
    } catch {
      return 'invalid-json';
    }
  }, [flow]);

  const baselineSha256 = useMemo(() => {
    try {
      return sha256Hex(canonicalizeJson(baselineFlow));
    } catch {
      return 'invalid-json';
    }
  }, [baselineFlow]);
  const draftDirty = jsonDirty || contentSha256 !== baselineSha256;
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

  const commitFlow = useCallback((candidate: StudioFlow, options?: { preserveJsonDraft?: boolean }) => {
    const next = pruneOrphanPins(candidate);
    latestFlowRef.current = next;
    flowRevision.current += 1;
    setHistory(prev => pushHistory(prev, next));
    if (!(options?.preserveJsonDraft && jsonDirtyRef.current)) {
      setJsonDirty(false);
    }
    setErrorMessage('');
    setCodeDrafts(prev => pruneRecordByNodeIds(prev, next.nodes));
    setCodeInputDrafts(prev => pruneRecordByNodeIds(prev, next.nodes));
    setCodeInputModes(prev => pruneRecordByNodeIds(prev, next.nodes));
    setFilterDrafts(prev => pruneRecordByNodeIds(prev, [next.trigger, ...next.nodes]));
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
    if (!canUndo(history)) return;
    const next = undoHistory(history);
    latestFlowRef.current = next.present;
    flowRevision.current += 1;
    setHistory(next);
    setJsonDirty(false);
    setCodeDrafts(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setCodeInputDrafts(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setCodeInputModes(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setFilterDrafts({});
  }, [history]);

  const handleRedo = useCallback(() => {
    if (!canRedo(history)) return;
    const next = redoHistory(history);
    latestFlowRef.current = next.present;
    flowRevision.current += 1;
    setHistory(next);
    setJsonDirty(false);
    setCodeDrafts(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setCodeInputDrafts(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setCodeInputModes(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setFilterDrafts({});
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

  const closePicker = useCallback(() => {
    setPickerOpen(false);
    setPendingSource(null);
  }, []);

  const openPicker = useCallback(
    (options: { source?: PendingNodeSource } = {}) => {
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
    closePicker();
    setSettingsOpen(false);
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
    setFocusNodeRequest(previous => ({ id: created.id, seq: (previous?.seq ?? 0) + 1 }));
    setStatusMessage(
      inserted.connected && source
        ? `Added ${item.title} (${created.id}) after ${source.nodeId}.`
        : `Added ${item.title} (${created.id}).`,
    );
  }

  function addDropItem(itemId: string, position?: { x: number; y: number }) {
    const item = palette.find(entry => entry.id === itemId);
    if (item) addPaletteItem(item, position);
  }

  function handleCanvasSelect(nodeId: string) {
    closePicker();
    setSettingsOpen(false);
    setDryRunStepSelection(null);
    updateSelectedNode(nodeId);
  }

  function handleDryRunStepSelect(nodeId: string, index: number) {
    closePicker();
    setSettingsOpen(false);
    setDryRunStepSelection(dryRun ? { run: dryRun, index } : null);
    updateSelectedNode(nodeId);
  }

  function handleAutoLayout() {
    if (!editable) return;
    commitFlow(applyAutoLayoutToFlow(flow));
    setStatusMessage('Applied deterministic topological layout.');
  }

  function handleAddStickyNote() {
    if (!editable) return;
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
    setStatusMessage('Added sticky note.');
  }

  function jumpToFirstFinding() {
    const firstNodeId = [...validation.findingsByNode.keys()][0];
    if (firstNodeId) {
      updateTab('editor');
      closePicker();
      setSettingsOpen(false);
      updateSelectedNode(firstNodeId);
    } else if (validation.globalFindings.length > 0) {
      updateTab('editor');
      updateSelectedNode('');
      closePicker();
      setSettingsOpen(true);
    }
  }

  async function handleSaveDraft() {
    if (hasPendingInspectorErrors) {
      setErrorMessage('Fix unresolved JSON input errors before saving.');
      return;
    }
    if (jsonDirty) {
      setErrorMessage('Apply or discard pending raw JSON edits before saving.');
      return;
    }
    const lockToken = acquireMutationLock('save');
    if (!lockToken) return;
    const initiatingSlug = latestFlowRef.current.slug;
    setErrorMessage('');
    setStatusMessage('');
    try {
      await ensureServerPinsKnown(initiatingSlug);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      const revision = flowRevision.current;
      const { flow: flowToSave, suppressedNodeIds } = sanitizeFlowPinsForPersistence(latestFlowRef.current);
      const saved = await dataSource.saveDraft(flowToSave);
      persistedDefinitionSigRef.current = computeDefinitionSignature(saved);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      const cleanSaved = pruneSuppressedFlowPins(saved, [...suppressedNodeIds]);
      adoptSavedPins(cleanSaved);
      setBaselineFlow(cleanSaved);
      syncCurrentFlowVersionId(dataSource.getLoadedVersionId?.(cleanSaved.slug));
      await syncPinsToServer(flowToSave, suppressedNodeIds);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      if (revision === flowRevision.current) {
        latestFlowRef.current = cleanSaved;
        setHistory(prev => ({ ...prev, present: cleanSaved }));
        setCodeInputDrafts({});
        setFilterDrafts({});
        setStatusMessage('Saved draft version.');
      } else {
        setStatusMessage('Saved earlier draft; newer local edits were preserved.');
      }
      setRunRefreshToken(value => value + 1);
    } catch (reason) {
      if (mountedRef.current && latestFlowRef.current.slug === initiatingSlug) {
        setErrorMessage(reason instanceof Error ? reason.message : 'Unable to save draft');
      }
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
      setErrorMessage('Apply or discard pending raw JSON edits before publishing.');
      return;
    }
    const lockToken = acquireMutationLock('publish');
    if (!lockToken) return;
    const initiatingSlug = latestFlowRef.current.slug;
    setErrorMessage('');
    setStatusMessage('');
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
          ? 'Published active flow version.'
          : 'Published earlier draft; newer local edits remain unpublished.',
      );
      if (revision === flowRevision.current) {
        latestFlowRef.current = cleanPublished;
        setHistory(prev => ({ ...prev, present: cleanPublished }));
        setCodeInputDrafts({});
        setFilterDrafts({});
      }
    } catch (reason) {
      if (mountedRef.current && latestFlowRef.current.slug === initiatingSlug) {
        setErrorMessage(reason instanceof Error ? reason.message : 'Unable to publish flow');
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
          ? `Cleared fixture for ${nodeId}. Save the workflow to keep this change.`
          : `Pinned output for ${nodeId}. Save the workflow to keep this fixture.`,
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
      setErrorMessage('Apply or discard pending raw JSON edits before applying a Copilot draft.');
      return;
    }
    if (expectedFingerprint !== contentSha256) {
      setErrorMessage('The flow changed since this Copilot draft was generated. Generate a fresh draft before applying.');
      return;
    }
    if (nextFlow.slug !== latestFlowRef.current.slug) {
      setErrorMessage('Refused Copilot draft whose flow slug does not match the open flow.');
      return;
    }
    if (scanRawSecrets(nextFlow).length > 0) {
      setErrorMessage('Refused Copilot draft containing raw secrets.');
      return;
    }
    const checked = liveConnectAvailable
      ? validateStudioFlow(nextFlow, liveConnectTools, { liveOnly: true })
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
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> => {
    if (hasPendingInspectorErrors) {
      const error = 'Fix unresolved JSON input errors before running a dry run.';
      setErrorMessage(error);
      return { ok: false, error };
    }
    if (jsonDirty) {
      const error = 'Apply or discard pending raw JSON edits before running a dry run.';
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
      return { ok: false, error: 'Another workflow action is currently in progress. Wait for it to finish and try again.' };
    }
    const initiatingSlug = latestFlowRef.current.slug;
    setErrorMessage('');
    setStatusMessage('');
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
        const error = 'Workflow has unsaved changes. Switch to Edit to save them, or discard them, before testing.';
        setErrorMessage(error);
        return { ok: false, error };
      }
      await ensureServerPinsKnown(initiatingSlug);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) {
        return { ok: false, error: 'Workflow changed before simulation started.' };
      }
      if (plan === 'save-then-simulate') {
        const savedForDryRun = await dataSource.saveDraft(flowForDryRun);
        persistedDefinitionSigRef.current = computeDefinitionSignature(savedForDryRun);
        if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) {
          return { ok: false, error: 'Workflow changed before simulation started.' };
        }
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
        return { ok: false, error: 'Workflow changed before simulation started.' };
      }
      const simulatedDefinitionSignature = computeDefinitionSignature(latestFlowRef.current);
      const run = await dataSource.simulateFlow(
        flowForDryRun.slug,
        options?.triggerPayload !== undefined ? { triggerPayload: options.triggerPayload } : undefined,
      );
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) {
        return { ok: false, error: 'Workflow changed during simulation.' };
      }
      if (revision !== flowRevision.current) {
        const error = 'Flow changed during the dry run. Run it again to see the current trace.';
        setStatusMessage(error);
        return { ok: false, error };
      }
      setRunSteps(run.steps ?? []);
      setRunStepsSource('simulated');
      setRunRefreshToken(value => value + 1);
      setSelectedRunId(run.id);
      setDryRun(run);
      setDryRunDefinitionSig(simulatedDefinitionSignature);
      setTab('editor');
      onQueryChange?.({ tab: 'editor', run: run.id });
      setStatusMessage(`Dry run ${run.id} finished (${run.status}).`);
      return { ok: true };
    } catch (reason) {
      const error = reason instanceof Error ? reason.message : 'Unable to run simulation';
      if (mountedRef.current && latestFlowRef.current.slug === initiatingSlug) {
        setErrorMessage(error);
      }
      return { ok: false, error };
    } finally {
      releaseMutationLock(lockToken);
    }
  }, [acquireMutationLock, adoptSavedPins, dataSource, ensureServerPinsKnown, editable, hasPendingInspectorErrors, jsonDirty, onQueryChange, releaseMutationLock, sanitizeFlowPinsForPersistence, syncPinsToServer]);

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
        throw new Error('Flow JSON must include slug, title, trigger (with id and type), nodes array, and valid edges.');
      }
      if (parsed.slug !== latestFlowRef.current.slug) {
        throw new Error('Flow JSON slug must match the open flow.');
      }
      if (parsed.tenant !== undefined) {
        if (!parsed.tenant || typeof parsed.tenant !== 'object' || Array.isArray(parsed.tenant)) {
          throw new Error('Flow JSON tenant must be an object.');
        }
        const rawSlug = (parsed.tenant as Record<string, unknown>).connectProfileSlug;
        if (rawSlug !== undefined && typeof rawSlug !== 'string') {
          throw new Error('Flow JSON tenant.connectProfileSlug must be a string.');
        }
      }
      const nextFlow = pruneStaleHttpPins(parsed as unknown as StudioFlow).flow;
      commitFlow(nextFlow);
      setStatusMessage('Applied JSON changes to canvas.');
    } catch (reason) {
      setErrorMessage(reason instanceof Error ? reason.message : 'Invalid JSON');
    }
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
    ? (validation.findingsByNode.get(selectedNodeId) ?? [])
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
    setStatusMessage(`Deleted node ${selectedNode.id}.`);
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
        heldRuns: serverRuns.filter(r => r.status === 'waiting_approval' || r.status === 'waiting').length,
        failedRuns: serverRuns.filter(r => r.status === 'failed' || r.status === 'start_failed').length,
      });
    });
    return () => {
      active = false;
    };
  }, [dataSource, flow.slug, runRefreshToken]);

  const dryRunHandlerRef = useRef<() => void>(() => {});
  const modeHandlerRef = useRef<(next: StudioMode) => void>(() => {});
  const applyCopilotRef = useRef<
    (nextFlow: StudioFlow, summary: string, expectedFingerprint: string) => void
  >(() => {});

  const showPicker = editable && tab === 'editor' && pickerOpen;
  const copilotAvailable = Boolean(dataSource.draftWithCopilot) && canEditFlow;
  const showInlineCopilot = !frame && copilotOpen && canEditFlow;
  const showSidePanel =
    showInlineCopilot ||
    Boolean(selectedNote) ||
    Boolean(selectedNode) ||
    tab === 'runs' ||
    settingsOpen;
  const pickerItems = useMemo(() => resolvePickerItems(palette, pendingSource !== null), [palette, pendingSource]);
  const selectedDryRunStepIndex =
    dryRun && dryRunStepSelection?.run === dryRun ? dryRunStepSelection.index : null;
  const selectedDryRunStep = useMemo(
    () => resolveSelectedStep(dryRun?.steps ?? [], selectedNodeId, selectedDryRunStepIndex),
    [dryRun, selectedNodeId, selectedDryRunStepIndex],
  );
  const pendingSourceLabel = pendingSource
    ? `After ${pendingSource.nodeId}${pendingSource.port === 'out' ? '' : ` · ${pendingSource.port}`}`
    : undefined;

  const frameHeaderOverride = useMemo<FlowsPageHeaderOverride | null>(() => {
    if (!frame) return null;
    return {
      title: flow.title,
      back: { label: frame.appName, href: '/' },
      actions: {
        secondary: [
          {
            label: busyAction === 'simulate' ? 'Testing' : 'Test',
            onSelect: () => dryRunHandlerRef.current(),
          },
        ],
        ...(canEditFlow
          ? {
              primary: {
                label: editable ? 'Done' : 'Edit',
                onSelect: () => modeHandlerRef.current(editable ? 'view' : 'edit'),
              },
            }
          : {}),
      },
      ...(dataSource.draftWithCopilot && canEditFlow
        ? {
            assistant: {
              name: 'Eve',
              context: flow.title,
              open: copilotOpen,
              onOpenChange: setCopilotOpen,
              content: (
                <div className="studio-frame-body">
                  <CopilotPanel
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
                    inFrame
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
    busyAction,
    canEditFlow,
    editable,
    dataSource,
    copilotOpen,
    contentSha256,
    jsonDirty,
    copilotConnectTools,
  ]);
  useFlowsPageHeader(frameHeaderOverride);

  dryRunHandlerRef.current = () => {
    if (busyActionRef.current !== null) return;
    void handleDryRun();
  };
  modeHandlerRef.current = next => {
    if (!canEditFlow && next === 'edit') return;
    updateMode(next);
  };
  applyCopilotRef.current = (nextFlow, summary, expectedFingerprint) => {
    handleApplyCopilotDraft(nextFlow, summary, expectedFingerprint);
  };

  return (
    <section
      ref={rootRef}
      className="studio-workspace"
      data-ds-theme={frame ? undefined : 'archway'}
      data-ds-mode={frame ? undefined : hostColorMode}
      aria-label={`Automation editor for ${flow.title}`}>
      <header className="studio-toolbar nokey">
        {frame ? (
          <div className="studio-status-strip" aria-label="Automation status">
            {flowMeta ? (
              <>
                <span
                  className={`studio-live-pill${flowMeta.status === 'active' ? ' is-on' : ''}`}
                >
                  <span className="studio-live-dot" aria-hidden="true" />
                  <span>{flowMeta.status === 'active' ? 'On' : flowMeta.status === 'draft' ? 'Draft' : 'Off'}</span>
                </span>
                {flowMeta.versionLabel && (
                  <strong className="studio-version-label">{flowMeta.versionLabel}</strong>
                )}
                <span className="studio-muted">Recent runs</span>
                <span className="studio-run-counts">
                  <span>
                    {flowMeta.totalRuns}
                    {flowMeta.runsCapped ? '+' : ''} run{flowMeta.totalRuns === 1 && !flowMeta.runsCapped ? '' : 's'}
                  </span>
                  <span>{flowMeta.heldRuns} held</span>
                  <span>{flowMeta.failedRuns} failed</span>
                </span>
              </>
            ) : (
              <span className="studio-code-tag mono">{flow.slug}</span>
            )}
            <button
              type="button"
              className="studio-button"
              onClick={() => updateTab(tab === 'runs' ? 'editor' : 'runs')}
            >
              {tab === 'runs' ? 'Back to flow' : 'See runs'}
            </button>
          </div>
        ) : (
          <div className="studio-toolbar-title">
            <h1>{flow.title}</h1>
            <span className="studio-code-tag mono">{flow.slug}</span>
          </div>
        )}

        <div className="studio-toolbar-controls">
          {!frame && (
            <div className="studio-segmented" role="group" aria-label="Workspace mode">
              <button
                type="button"
                className="studio-segment-btn"
                aria-pressed={mode === 'view'}
                onClick={() => updateMode('view')}
              >
                View
              </button>
              <button
                type="button"
                className="studio-segment-btn"
                aria-pressed={mode === 'edit'}
                onClick={() => updateMode('edit')}
              >
                Edit
              </button>
            </div>
          )}

          {editable && (
            <div className="studio-toolbar-group" role="group" aria-label="Canvas tools">
              <button
                type="button"
                className="studio-icon-button"
                aria-label="Undo"
                disabled={!canUndo(history)}
                onClick={handleUndo}
              >
                <Undo2 size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="studio-icon-button"
                aria-label="Redo"
                disabled={!canRedo(history)}
                onClick={handleRedo}
              >
                <Redo2 size={15} aria-hidden="true" />
              </button>
            </div>
          )}

          {tab === 'editor' && (
            <button
              type="button"
              className="studio-button"
              aria-pressed={settingsOpen && !selectedNode && !selectedNote}
              onClick={() => {
                if (settingsOpen && !selectedNode && !selectedNote) {
                  setSettingsOpen(false);
                  return;
                }
                closePicker();
                updateSelectedNode('');
                setSettingsOpen(true);
              }}
            >
              <Settings2 size={14} aria-hidden="true" />
              <span>Flow settings</span>
            </button>
          )}

          <button
            type="button"
            className={`studio-validation-pill${validation.errorCount > 0 ? ' is-error' : validation.warningCount > 0 ? ' is-warn' : ' is-ok'}`}
            onClick={jumpToFirstFinding}
          >
            {validation.errorCount > 0 ? (
              <AlertCircle size={14} aria-hidden="true" />
            ) : validation.warningCount > 0 ? (
              <AlertTriangle size={14} aria-hidden="true" />
            ) : (
              <CheckCircle2 size={14} aria-hidden="true" />
            )}
            <span className="mono">
              {validation.errorCount > 0
                ? `${validation.errorCount} error${validation.errorCount === 1 ? '' : 's'}`
                : validation.warningCount > 0
                  ? `${validation.warningCount} warning${validation.warningCount === 1 ? '' : 's'}`
                  : 'Valid'}
            </span>
          </button>

          <div className="studio-segmented" role="tablist" aria-label="Workspace view">
            <button
              type="button"
              role="tab"
              className="studio-segment-btn"
              aria-selected={tab === 'editor'}
              onClick={() => updateTab('editor')}
            >
              Canvas
            </button>
            <button
              type="button"
              role="tab"
              className="studio-segment-btn"
              aria-selected={tab === 'runs'}
              onClick={() => updateTab('runs')}
            >
              Run trace
            </button>
            <button type="button" role="tab" className="studio-segment-btn" aria-selected={tab === 'gitops'} onClick={() => updateTab('gitops')}>GitOps</button>
            <button
              type="button"
              role="tab"
              className="studio-segment-btn"
              aria-selected={tab === 'json'}
              onClick={() => updateTab('json')}
            >
              JSON
            </button>
          </div>

          <div className="studio-toolbar-group">
            {canEditFlow && (
              <button
                type="button"
                className="studio-button"
                onClick={() => setImportModalOpen(true)}
              >
                <FileUp size={14} aria-hidden="true" />
                <span>Import</span>
              </button>
            )}
            {!frame && dataSource.draftWithCopilot && canEditFlow && (
              <button
                type="button"
                className="studio-button"
                aria-pressed={copilotOpen}
                onClick={() => setCopilotOpen(open => !open)}
              >
                <Wand2 size={14} aria-hidden="true" />
                <span>Copilot</span>
              </button>
            )}
            {!frame && (
              <button
                type="button"
                className="studio-button"
                disabled={busyAction !== null}
                onClick={() => void handleDryRun()}
              >
                <Play size={14} aria-hidden="true" />
                <span>{busyAction === 'simulate' ? 'Running' : 'Dry run'}</span>
              </button>
            )}
            {editable && (
              <>
                <button
                  type="button"
                  className="studio-button"
                  disabled={busyAction !== null || hasPendingInspectorErrors}
                  onClick={() => void handleSaveDraft()}
                >
                  <Save size={14} aria-hidden="true" />
                  <span>{busyAction === 'save' ? 'Saving' : 'Save draft'}</span>
                </button>
                {canPublishFlow && (
                  <button
                    type="button"
                    className="studio-button studio-primary"
                    disabled={busyAction !== null || !validation.ok || hasPendingInspectorErrors}
                    onClick={() => void handlePublish()}
                  >
                    <Upload size={14} aria-hidden="true" />
                    <span>{busyAction === 'publish' ? 'Publishing' : 'Publish'}</span>
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </header>

      {extensionsUnavailable && (
        <div className="studio-banner nokey" role="status">
          Extensions are unavailable. Showing built-in extensions.
        </div>
      )}

      {paletteWarnings.length > 0 && <div className="studio-banner nokey" role="status">{paletteWarnings.join(' ')}</div>}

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
          {tab === 'gitops' ? <GitOpsPanel flow={flow} editable={editable} canPublish={canPublishFlow} mutationBusy={Boolean(busyAction)} hasUnappliedDrafts={jsonDirty || hasPendingInspectorErrors} acquireMutationLock={() => acquireMutationLock('gitops')} releaseMutationLock={releaseMutationLock} dataSource={dataSource} onChange={commitFlow} getFlowRevision={() => flowRevision.current} onPublished={() => setRunRefreshToken(count => count + 1)} onServerMutated={() => invalidatePersistedSync({ definitionSignature: persistedDefinitionSigRef, versionId: persistedVersionIdRef, serverPins: serverPinsRef })} onReplaceFlow={(next, expectedRevision, replaceOptions) => { adoptPersistedFlow(next, replaceOptions); syncCurrentFlowVersionId(dataSource.getLoadedVersionId?.(next.slug) ?? undefined); setObservedRefreshToken(count => count + 1); const hasLocalDrafts = jsonDirty || hasPendingInspectorErrors; if ((expectedRevision !== undefined && flowRevision.current !== expectedRevision) || hasLocalDrafts) { setStatusMessage('Applied draft; newer local edits were preserved.'); return; } latestFlowRef.current = next; flowRevision.current += 1; setHistory(createHistory(next)); setDryRun(null); setJsonDirty(false); setCodeDrafts({}); setCodeInputDrafts({}); setCodeInputModes({}); setFilterDrafts({}); setErrorMessage(''); }} /> : tab === 'json' ? (
            <div className="studio-json-pane">
              <div className="studio-json-bar">
                <span className="studio-muted mono">SHA-256 {contentSha256}</span>
                {editable && (
                  <button
                    type="button"
                    className="studio-button studio-primary"
                    disabled={!jsonDirty}
                    onClick={handleApplyJson}
                  >
                    Apply JSON
                  </button>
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
              editable={editable}
              selectedNodeId={selectedNodeId}
              validation={validation}
              steps={tab === 'runs' ? runSteps : dryRun ? (dryRun.steps ?? []).slice(0, revealCount) : []}
              palette={palette}
              onChange={commitFlow}
              onSelect={handleCanvasSelect}
              onDropItem={addDropItem}
              onAddNext={tab === 'editor' ? (nodeId, port) => openPicker({ source: { nodeId, port } }) : undefined}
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
              overlay={
                tab === 'editor' ? (
                  <div className="studio-stage-cta nokey">
                    <button
                      type="button"
                      className="studio-button studio-primary studio-test-cta"
                      disabled={busyAction !== null}
                      aria-busy={busyAction === 'simulate'}
                      onClick={() => void handleDryRun()}
                    >
                      {busyAction === 'simulate' ? (
                        <LoaderCircle size={15} className="studio-spin" aria-hidden="true" />
                      ) : (
                        <Play size={15} aria-hidden="true" />
                      )}
                      <span>{busyAction === 'simulate' ? 'Testing workflow…' : 'Test workflow'}</span>
                    </button>
                    <button
                      type="button"
                      className="studio-button studio-test-input-cta"
                      disabled={busyAction !== null}
                      onClick={() => setTriggerTesterOpen(true)}
                    >
                      <SlidersHorizontal size={14} aria-hidden="true" />
                      <span>Test with custom input</span>
                    </button>
                  </div>
                ) : undefined
              }
            />
            {tab === 'editor' && editable && (
              <div className="studio-tool-rail nokey" role="toolbar" aria-label="Canvas tools" aria-orientation="vertical">
                <button
                  type="button"
                  className="studio-rail-button"
                  aria-label="Add node"
                  title="Add node (Cmd+K)"
                  aria-pressed={pickerOpen && !pendingSource}
                  onClick={() => (pickerOpen ? closePicker() : openPicker())}
                >
                  <Plus size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="studio-rail-button"
                  aria-label="Search nodes"
                  title="Search nodes"
                  onClick={() => openPicker()}
                >
                  <Search size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="studio-rail-button"
                  aria-label="Add note"
                  title="Add note"
                  onClick={handleAddStickyNote}
                >
                  <StickyNote size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="studio-rail-button"
                  aria-label="Auto-layout"
                  title="Auto-layout"
                  onClick={handleAutoLayout}
                >
                  <LayoutGrid size={16} aria-hidden="true" />
                </button>
                {copilotAvailable && (
                  <button
                    type="button"
                    className="studio-rail-button"
                    aria-label="AI Copilot"
                    title="AI Copilot"
                    aria-pressed={copilotOpen}
                    onClick={() => {
                      if (!copilotOpen) closePicker();
                      setCopilotOpen(open => !open);
                    }}
                  >
                    <Wand2 size={16} aria-hidden="true" />
                  </button>
                )}
              </div>
            )}
            {showPicker && (
              <NodePalette
                items={pickerItems}
                onAdd={item => addPaletteItem(item)}
                onClose={closePicker}
                focusToken={pickerFocusToken}
                contextLabel={pendingSourceLabel}
                excludeTriggers={pendingSource !== null}
              />
            )}
            {dryRun && tab === 'editor' && (
              <div className="studio-dryrun-dock">
                <DryRunDrawer
                  run={dryRun}
                  editable={editable}
                  selectedIndex={selectedDryRunStepIndex}
                  onSelect={handleDryRunStepSelect}
                  onProgress={setRevealCount}
                  onPinOutput={editable && dryRunMatchesDraft ? pinDryRunStepOutput : undefined}
                />
              </div>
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
        ) : tab === 'runs' ? (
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
            onRunDrySimulation={() => void handleDryRun()}
            simulationDisabled={Boolean(busyAction)}
            onPinOutput={editable && historicalRunMatchesDraft ? pinHistoricalStepOutput : undefined}
            actionLedgerUrl={actionLedgerUrl}
          />
        ) : selectedNote ? (
          <aside className="studio-inspector studio-panel nokey" aria-label="Sticky note settings" hidden={showPicker}>
            <div className="studio-panel-header">
              <h2>Sticky note</h2>
              <div className="studio-panel-header-end">
                <span className="studio-code-tag mono">{selectedNote.id}</span>
                <button type="button" className="studio-icon-button" aria-label="Close inspector" onClick={() => updateSelectedNode('')}>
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
                  disabled={!editable}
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
        ) : selectedNode ? (
          <NodeInspector
            hidden={showPicker}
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
            disabled={!editable}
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
            onCommitPin={editable ? handleCommitPinData : undefined}
            prepareStepTest={prepareStepTest}
            onChange={handleUpdateNode}
            onDelete={!isSelectedTrigger ? handleDeleteSelectedNode : undefined}
            onClose={() => updateSelectedNode('')}
            testSteps={dryRunMatchesDraft ? (dryRun?.steps ?? []) : []}
            testStep={dryRunMatchesDraft ? selectedDryRunStep : undefined}
            testRunActive={dryRunMatchesDraft}
            testRunStale={isDryRunStale(Boolean(dryRun), dryRunMatchesDraft)}
            testRunStatus={dryRun?.status}
            testRunId={dryRun?.id}
            testRunErrorSummary={dryRun?.errorSummary}
            testBusy={busyAction === 'simulate'}
            onTestWorkflow={() => void handleDryRun()}
            onPinOutput={editable && dryRunMatchesDraft ? pinDryRunStepOutput : undefined}
            connectedAccounts={connectedAccounts}
            onAssignStepAccount={editable ? (nodeId, account) => {
              const next = JSON.parse(JSON.stringify(flow)) as StudioFlow;
              const setRef = (obj: unknown, depth: number): void => {
                if (depth > 32 || !obj || typeof obj !== 'object') return;
                if (Array.isArray(obj)) { for (const item of obj) setRef(item, depth + 1); return; }
                const rec = obj as Record<string, unknown>;
                if (typeof rec.$secretRef === 'string' && /^connect:/.test(rec.$secretRef) && account.credentialRef) {
                  rec.$secretRef = account.credentialRef;
                }
                for (const child of Object.values(rec)) setRef(child, depth + 1);
              };
              const updateNodes = (list: unknown[], depth: number): boolean => {
                if (depth > 8) return false;
                for (const item of list) {
                  if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
                  const rec = item as Record<string, unknown>;
                  if (rec.id === nodeId) {
                    setRef(rec, 0);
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
          <aside className="studio-inspector studio-panel nokey" aria-label="Flow settings" hidden={showPicker}>
            <div className="studio-panel-header">
              <h2>Flow settings</h2>
              <div className="studio-panel-header-end">
                <span className="studio-count mono">{flow.nodes.length} nodes</span>
                <button type="button" className="studio-icon-button" aria-label="Close flow settings" onClick={() => setSettingsOpen(false)}>
                  <X size={15} aria-hidden="true" />
                </button>
              </div>
            </div>

            <section className="studio-inspector-section">
              <label className="studio-field">
                <span className="studio-field-label">Title</span>
                <input
                  className="studio-input"
                  disabled={!editable}
                  value={flow.title}
                  onChange={event => commitFlow({ ...flow, title: event.target.value })}
                />
              </label>
              <label className="studio-field">
                <span className="studio-field-label">Description</span>
                <textarea
                  className="studio-input"
                  rows={3}
                  disabled={!editable}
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
                <span className="studio-field-label">Connect profile slug</span>
                <input
                  className="studio-input mono"
                  disabled={!editable}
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
                  disabled={!editable}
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
                <span className="studio-field-label">Error handler flow slug</span>
                <input
                  className="studio-input mono"
                  disabled={!editable}
                  placeholder="Optional error flow slug"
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

            <section className="studio-inspector-section">
              <h3>Validation findings</h3>
              {validation.findings.length === 0 ? (
                <p className="studio-muted">All schema, graph, expression, and governance checks passed.</p>
              ) : (
                <ul className="studio-findings-list">
                  {validation.findings.map((finding, index) => {
                    const targetNodeId = [...validation.findingsByNode.entries()].find(([, list]) =>
                      list.includes(finding),
                    )?.[0];
                    return (
                      <li
                        key={`${finding.rule}-${index}`}
                        className={
                          finding.severity === 'error' ? 'studio-finding-error' : 'studio-finding-warn'
                        }
                      >
                        {finding.severity === 'error' ? (
                          <AlertCircle size={14} aria-hidden="true" />
                        ) : (
                          <AlertTriangle size={14} aria-hidden="true" />
                        )}
                        <div>
                          <strong className="mono">{finding.rule}</strong>
                          <p>{finding.message}</p>
                          {targetNodeId && (
                            <button
                              type="button"
                              className="studio-link-btn"
                              onClick={() => updateSelectedNode(targetNodeId)}
                            >
                              Inspect {targetNodeId}
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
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
        onRunSimulation={payload => handleDryRun({ triggerPayload: payload })}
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
          const hasUnsaved = draftDirtyRef.current || jsonDirtyRef.current;
          if (hasUnsaved) {
            const leave =
              typeof window !== 'undefined' && typeof window.confirm === 'function'
                ? window.confirm(
                    `Imported workflow "${saved.slug}". You have unsaved changes on this workflow. Leave and open "${saved.slug}"?`,
                  )
                : false;
            if (!leave) {
              setStatusMessage(
                `Imported workflow "${saved.slug}". Save your current changes before opening it.`,
              );
              return;
            }
          }
          if (onNavigateToFlow) {
            onNavigateToFlow(saved.slug);
          } else {
            window.location.assign(`/flows/${encodeURIComponent(saved.slug)}?mode=edit`);
          }
        }}
      />
    </section>
  );
}
