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
  LayoutGrid,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plus,
  Redo2,
  Save,
  StickyNote,
  Trash2,
  Undo2,
  Upload,
  Wand2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ensureBrowserBuffer } from '../lib/browser-shims/ensure-buffer';
import {
  derivePendingCodeInputErrors,
  derivePendingFilterDraftErrors,
  pruneRecordByNodeIds,
  type CodeInputDraftEntry,
  type CodeInputModeCache,
  type CodeSourceDraft,
} from '../lib/code-input-draft';
import { applyAutoLayoutToFlow } from '../lib/graph';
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
} from '../lib/palette';
import {
  captureNodeObservationIdentity,
  filterCompatibleRecordedSteps,
  mergeLocalObservedSchemas,
  nodeIdentityMatches,
  pruneSuppressedFlowPins,
} from '../lib/upstream-schema';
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
import { FlowCanvas } from './FlowCanvas';
import { NodeInspector } from './NodeInspector';
import { NodePalette } from './NodePalette';
import { QuickAddPaletteModal } from './QuickAddPaletteModal';
import { RunInspector } from './RunInspector';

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
  const [revealCount, setRevealCount] = useState(0);
  const [runSteps, setRunSteps] = useState<StudioRunStep[]>([]);
  const [runStepsSource, setRunStepsSource] = useState<'recorded' | 'simulated'>('recorded');
  const [runStepsVersionId, setRunStepsVersionId] = useState<string | undefined>(undefined);
  const [baselineFlow, setBaselineFlow] = useState<StudioFlow>(initialFlow);
  const pinnedNodeIdentityRef = useRef<Map<string, ReturnType<typeof captureNodeObservationIdentity>>>(
    new Map(
      initialFlow.nodes
        .filter(n => n.type === 'http_request' && Object.hasOwn(initialFlow.pinData ?? {}, n.id))
        .map(n => [n.id, captureNodeObservationIdentity(n)]),
    ),
  );
  const [currentFlowVersionId, setCurrentFlowVersionId] = useState<string | undefined>(() =>
    dataSource.getLoadedVersionId?.(initialFlow.slug),
  );
  const [runRefreshToken, setRunRefreshToken] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(true);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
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
  const canEditFlow =
    !frame?.consoleConfigured ||
    frame.orgRole === 'owner' ||
    frame.orgRole === 'admin' ||
    frame.orgRole === 'editor';
  const canPublishFlow =
    !frame?.consoleConfigured || frame.orgRole === 'owner' || frame.orgRole === 'admin';
  const flow = history.present;
  const editable = canEditFlow && mode === 'edit';
  const latestFlowRef = useRef(flow);
  latestFlowRef.current = flow;
  const jsonDirtyRef = useRef(jsonDirty);
  jsonDirtyRef.current = jsonDirty;
  const pinQueueByNodeRef = useRef(new Map<string, Promise<void>>());
  const serverPinsRef = useRef<Record<string, unknown>>(structuredClone(initialFlow.pinData ?? {}));

  useEffect(() => {
    latestFlowRef.current = initialFlow;
    serverPinsRef.current = structuredClone(initialFlow.pinData ?? {});
    pinnedNodeIdentityRef.current = new Map(
      initialFlow.nodes
        .filter(n => n.type === 'http_request' && Object.hasOwn(initialFlow.pinData ?? {}, n.id))
        .map(n => [n.id, captureNodeObservationIdentity(n)]),
    );
    flowRevision.current += 1;
    setDryRun(null);
    setRunSteps([]);
    setRunStepsSource('recorded');
    setRunStepsVersionId(undefined);
    setBaselineFlow(initialFlow);
    setCurrentFlowVersionId(dataSource.getLoadedVersionId?.(initialFlow.slug));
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
      setCurrentFlowVersionId(cached);
      return;
    }
    if (!dataSource.listVersions) return;
    dataSource
      .listVersions(flow.slug)
      .then(versions => {
        if (!active) return;
        const activeVer = versions.find(v => v.published) ?? versions[0];
        if (activeVer?.id) setCurrentFlowVersionId(activeVer.id);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [dataSource, flow.slug, runRefreshToken]);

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

  const validation = useMemo(
    () =>
      liveConnectAvailable
        ? validateStudioFlow(flow, liveConnectTools, { liveOnly: true })
        : validateStudioFlow(flow, effectiveConnectTools),
    [flow, liveConnectAvailable, liveConnectTools, effectiveConnectTools],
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

  const commitFlow = useCallback((next: StudioFlow, options?: { preserveJsonDraft?: boolean }) => {
    latestFlowRef.current = next;
    flowRevision.current += 1;
    setHistory(prev => pushHistory(prev, next));
    setDryRun(null);
    if (!(options?.preserveJsonDraft && jsonDirtyRef.current)) {
      setJsonDirty(false);
    }
    setErrorMessage('');
    setCodeDrafts(prev => pruneRecordByNodeIds(prev, next.nodes));
    setCodeInputDrafts(prev => pruneRecordByNodeIds(prev, next.nodes));
    setCodeInputModes(prev => pruneRecordByNodeIds(prev, next.nodes));
    setFilterDrafts(prev => pruneRecordByNodeIds(prev, [next.trigger, ...next.nodes]));
  }, []);

  const enqueueServerPinWrite = useCallback(
    (slug: string, nodeId: string, payload: unknown | null): Promise<void> => {
      if (!dataSource.setPinData) return Promise.resolve();
      if (['__proto__', 'constructor', 'prototype'].includes(nodeId)) return Promise.resolve();
      const saveKey = `${slug}:${nodeId}`;
      const snapshot = payload === null ? null : structuredClone(payload);
      const previous = pinQueueByNodeRef.current.get(saveKey) ?? Promise.resolve();
      const queued = previous
        .catch(() => {})
        .then(async () => {
          if (!mountedRef.current || latestFlowRef.current.slug !== slug) return;
          await dataSource.setPinData?.(slug, nodeId, snapshot);
          if (!mountedRef.current || latestFlowRef.current.slug !== slug) return;
          if (snapshot === null) {
            delete serverPinsRef.current[nodeId];
          } else {
            Object.defineProperty(serverPinsRef.current, nodeId, {
              value: structuredClone(snapshot),
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        });
      pinQueueByNodeRef.current.set(saveKey, queued);
      return queued.finally(() => {
        if (pinQueueByNodeRef.current.get(saveKey) === queued) {
          pinQueueByNodeRef.current.delete(saveKey);
        }
      });
    },
    [dataSource],
  );

  const awaitPendingPinWrites = useCallback(async (): Promise<void> => {
    while (pinQueueByNodeRef.current.size > 0) {
      const pending = [...pinQueueByNodeRef.current.values()];
      await Promise.allSettled(pending);
    }
  }, []);

  const pruneStaleHttpPins = useCallback(
    (candidate: StudioFlow): { flow: StudioFlow; prunedIds: string[] } => {
      if (!candidate.pinData) return { flow: candidate, prunedIds: [] };
      const prunedIds: string[] = [];
      for (const node of candidate.nodes) {
        if (node.type !== 'http_request' || !Object.hasOwn(candidate.pinData, node.id)) continue;
        const recordedMeta = pinnedNodeIdentityRef.current.get(node.id);
        const baselineNode = baselineFlow.nodes.find(entry => entry.id === node.id);
        const refMeta = recordedMeta ?? (baselineNode ? captureNodeObservationIdentity(baselineNode) : undefined);
        if (refMeta && !nodeIdentityMatches(node, refMeta)) {
          prunedIds.push(node.id);
        }
      }
      if (prunedIds.length === 0) return { flow: candidate, prunedIds };
      for (const id of prunedIds) {
        pinnedNodeIdentityRef.current.delete(id);
      }
      return { flow: pruneSuppressedFlowPins(candidate, prunedIds), prunedIds };
    },
    [baselineFlow],
  );

  const sanitizeFlowPinsForPersistence = useCallback(
    (candidate: StudioFlow): { flow: StudioFlow; suppressedNodeIds: Set<string> } => {
      const { flow: afterLocalPrune, prunedIds } = pruneStaleHttpPins(candidate);
      const merged = mergeLocalObservedSchemas(afterLocalPrune, recordedRunSteps, serverObservedSchemas, {
        baselineFlow,
        runFlowVersionId: runStepsVersionId,
        currentFlowVersionId,
      });
      const suppressed = [...new Set([...prunedIds, ...(merged.suppressedPinNodeIds ?? [])])];
      return {
        flow: pruneSuppressedFlowPins(afterLocalPrune, suppressed),
        suppressedNodeIds: new Set(suppressed),
      };
    },
    [baselineFlow, currentFlowVersionId, pruneStaleHttpPins, recordedRunSteps, runStepsVersionId, serverObservedSchemas],
  );

  const syncPinsToServer = useCallback(
    async (targetFlow: StudioFlow, suppressedNodeIds?: ReadonlySet<string>): Promise<void> => {
      if (!dataSource.setPinData) return;
      await awaitPendingPinWrites();
      const latest = latestFlowRef.current;
      if (!mountedRef.current || latest.slug !== targetFlow.slug) return;
      const rawLatestPins = latest.pinData ?? {};
      const latestPins: Record<string, unknown> = {};
      for (const [nodeId, value] of Object.entries(rawLatestPins)) {
        if (suppressedNodeIds?.has(nodeId)) continue;
        latestPins[nodeId] = value;
      }
      const savedNodeIds = new Set([targetFlow.trigger.id, ...targetFlow.nodes.map(node => node.id)]);
      const serverPins = serverPinsRef.current;
      const allKeys = new Set([...Object.keys(serverPins), ...Object.keys(latestPins)]);
      const tasks: Promise<void>[] = [];
      for (const nodeId of allKeys) {
        const hasLatest = Object.hasOwn(latestPins, nodeId);
        const hasServer = Object.hasOwn(serverPins, nodeId);
        if (!hasLatest && hasServer) {
          tasks.push(enqueueServerPinWrite(targetFlow.slug, nodeId, null));
        } else if (hasLatest && savedNodeIds.has(nodeId)) {
          let changed = !hasServer;
          if (!changed) {
            try {
              changed = canonicalizeJson(latestPins[nodeId]) !== canonicalizeJson(serverPins[nodeId]);
            } catch {
              changed = true;
            }
          }
          if (changed && scanRawSecrets(latestPins[nodeId]).length === 0) {
            tasks.push(enqueueServerPinWrite(targetFlow.slug, nodeId, latestPins[nodeId]));
          }
        }
      }
      if (tasks.length > 0) {
        await Promise.all(tasks);
        if (!mountedRef.current || latestFlowRef.current.slug !== targetFlow.slug) return;
        observedRequestSeqRef.current += 1;
        setServerObservedSchemas(null);
        setDryRun(null);
        setRunSteps(prev => prev.filter(step => !step.usedPinData && !step.skippedWrite && step.status !== 'skipped'));
        setObservedRefreshToken(value => value + 1);
      }
    },
    [awaitPendingPinWrites, dataSource, enqueueServerPinWrite],
  );

  const handleUndo = useCallback(() => {
    if (!canUndo(history)) return;
    const next = undoHistory(history);
    latestFlowRef.current = next.present;
    flowRevision.current += 1;
    setHistory(next);
    setDryRun(null);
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
    setDryRun(null);
    setJsonDirty(false);
    setCodeDrafts(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setCodeInputDrafts(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setCodeInputModes(prev => pruneRecordByNodeIds(prev, next.present.nodes));
    setFilterDrafts({});
  }, [history]);

  useEffect(() => {
    if (!editable) return;
    function onKeyDown(event: KeyboardEvent) {
      if (!rootRef.current?.contains(event.target as Node)) return;
      const target = event.target as HTMLElement | null;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setQuickAddOpen(open => !open);
        return;
      }
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) handleRedo();
        else handleUndo();
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'y') {
        event.preventDefault();
        handleRedo();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editable, handleUndo, handleRedo]);

  function updateTab(nextTab: StudioTab) {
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

  function addPaletteItem(item: PaletteItem) {
    if (!editable) return;
    if (item.category === 'Triggers') {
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
    const nextFlow: StudioFlow = {
      ...flow,
      nodes: [...flow.nodes, created],
    };
    commitFlow(nextFlow);
    updateSelectedNode(created.id);
    setStatusMessage(`Added ${item.title} (${created.id}).`);
  }

  function addDropItem(itemId: string) {
    const item = palette.find(entry => entry.id === itemId);
    if (item) addPaletteItem(item);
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
      updateSelectedNode(firstNodeId);
    } else if (validation.globalFindings.length > 0) {
      updateTab('editor');
      updateSelectedNode('');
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
      await awaitPendingPinWrites();
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      const revision = flowRevision.current;
      const { flow: flowToSave, suppressedNodeIds } = sanitizeFlowPinsForPersistence(latestFlowRef.current);
      const saved = await dataSource.saveDraft(flowToSave);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      await syncPinsToServer(flowToSave, suppressedNodeIds);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      const cleanSaved = pruneSuppressedFlowPins(saved, [...suppressedNodeIds]);
      setBaselineFlow(cleanSaved);
      setCurrentFlowVersionId(dataSource.getLoadedVersionId?.(cleanSaved.slug));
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
      await awaitPendingPinWrites();
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      const revision = flowRevision.current;
      const { flow: flowToPublish, suppressedNodeIds } = sanitizeFlowPinsForPersistence(latestFlowRef.current);
      const savedResult = dataSource.saveDraftWithVersion
        ? await dataSource.saveDraftWithVersion(flowToPublish)
        : { flow: await dataSource.saveDraft(flowToPublish), versionId: dataSource.getLoadedVersionId?.(flowToPublish.slug) };
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      await syncPinsToServer(flowToPublish, suppressedNodeIds);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      await dataSource.publishFlow(flowToPublish.slug, savedResult.versionId);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      const cleanPublished = pruneSuppressedFlowPins(savedResult.flow, [...suppressedNodeIds]);
      setBaselineFlow(cleanPublished);
      setCurrentFlowVersionId(savedResult.versionId ?? dataSource.getLoadedVersionId?.(flowToPublish.slug));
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
      if (['__proto__', 'constructor', 'prototype'].includes(nodeId)) {
        throw new Error('Reserved node ID');
      }
      const startFlow = latestFlowRef.current;
      const startSlug = startFlow.slug;
      if (nodeId !== startFlow.trigger.id && !startFlow.nodes.some(node => node.id === nodeId)) {
        throw new Error(`Node ${nodeId} is not part of this flow.`);
      }
      if (payload !== null && scanRawSecrets(payload).length > 0) {
        setErrorMessage('Raw secrets are forbidden in fixture data.');
        throw new Error('Raw secrets are forbidden in fixture data.');
      }
      const saveKey = `${startSlug}:${nodeId}`;
      const snapshotPayload = payload === null ? null : structuredClone(payload);
      const startNode = latestFlowRef.current.nodes.find(node => node.id === nodeId);
      const capturedStartIdentity =
        snapshotPayload !== null && startNode?.type === 'http_request'
          ? captureNodeObservationIdentity(startNode)
          : null;
      const capturedTriggerShape =
        snapshotPayload !== null && nodeId === startFlow.trigger.id
          ? {
              type: startFlow.trigger.type,
              provider: typeof startFlow.trigger.provider === 'string' ? startFlow.trigger.provider : undefined,
            }
          : null;
      const previous = pinQueueByNodeRef.current.get(saveKey) ?? Promise.resolve();
      const queued = previous
        .catch(() => {})
        .then(async () => {
          if (!mountedRef.current || latestFlowRef.current.slug !== startSlug) return;
          await dataSource.setPinData?.(startSlug, nodeId, snapshotPayload);
          const currentAfterWrite = latestFlowRef.current;
          const nodeAfterWrite = currentAfterWrite.nodes.find(node => node.id === nodeId);
          const identityDriftedDuringWrite =
            mountedRef.current &&
            capturedStartIdentity !== null &&
            currentAfterWrite.slug === startSlug &&
            (!nodeAfterWrite || !nodeIdentityMatches(nodeAfterWrite, capturedStartIdentity));
          const triggerDriftedDuringWrite =
            mountedRef.current &&
            capturedTriggerShape !== null &&
            currentAfterWrite.slug === startSlug &&
            (currentAfterWrite.trigger.id !== nodeId ||
              currentAfterWrite.trigger.type !== capturedTriggerShape.type ||
              (typeof currentAfterWrite.trigger.provider === 'string'
                ? currentAfterWrite.trigger.provider
                : undefined) !== capturedTriggerShape.provider);
          if (identityDriftedDuringWrite || triggerDriftedDuringWrite) {
            let cleanedUp = true;
            try {
              await dataSource.setPinData?.(startSlug, nodeId, null);
            } catch {
              cleanedUp = false;
            }
            if (mountedRef.current && latestFlowRef.current.slug === startSlug) {
              if (cleanedUp) {
                delete serverPinsRef.current[nodeId];
              } else {
                Object.defineProperty(serverPinsRef.current, nodeId, {
                  value: structuredClone(snapshotPayload),
                  enumerable: true,
                  writable: true,
                  configurable: true,
                });
              }
              pinnedNodeIdentityRef.current.delete(nodeId);
              setServerObservedSchemas(null);
              observedRequestSeqRef.current += 1;
              setObservedRefreshToken(value => value + 1);
              setStatusMessage(
                triggerDriftedDuringWrite
                  ? `Discarded stale fixture for ${nodeId} because the trigger changed while saving.`
                  : `Discarded stale fixture for ${nodeId} because the HTTP node changed while saving.`,
              );
            }
            return;
          }
          if (!mountedRef.current || latestFlowRef.current.slug !== startSlug) {
            return;
          }
          if (snapshotPayload === null) {
            delete serverPinsRef.current[nodeId];
            pinnedNodeIdentityRef.current.delete(nodeId);
            setServerObservedSchemas(null);
          } else {
            Object.defineProperty(serverPinsRef.current, nodeId, {
              value: structuredClone(snapshotPayload),
              enumerable: true,
              writable: true,
              configurable: true,
            });
            if (capturedStartIdentity !== null) {
              pinnedNodeIdentityRef.current.set(nodeId, capturedStartIdentity);
            }
          }
          observedRequestSeqRef.current += 1;
          setRunSteps(prev => prev.filter(step => !step.usedPinData && !step.skippedWrite && step.status !== 'skipped'));
          setObservedRefreshToken(value => value + 1);
          const current = latestFlowRef.current;
          const canApply =
            current.slug === startSlug &&
            (nodeId === current.trigger.id || current.nodes.some(node => node.id === nodeId));
          if (!canApply) {
            setStatusMessage(`Updated fixture for ${nodeId} on server, but local canvas changed before applying.`);
            return;
          }
          const applyPinToFlow = (cur: StudioFlow): StudioFlow => {
            const nextPinData: Record<string, unknown> = { ...(cur.pinData ?? {}) };
            if (snapshotPayload === null) {
              delete nextPinData[nodeId];
            } else {
              Object.defineProperty(nextPinData, nodeId, {
                value: structuredClone(snapshotPayload),
                enumerable: true,
                writable: true,
                configurable: true,
              });
            }
            const nextFlow: StudioFlow = { ...cur };
            if (Object.keys(nextPinData).length > 0) {
              nextFlow.pinData = nextPinData;
            } else {
              delete nextFlow.pinData;
            }
            return nextFlow;
          };
          latestFlowRef.current = applyPinToFlow(current);
          flowRevision.current += 1;
          setHistory(prev => {
            const cur = prev.present;
            if (
              cur.slug !== startSlug ||
              (nodeId !== cur.trigger.id && !cur.nodes.some(node => node.id === nodeId))
            ) {
              return prev;
            }
            return pushHistory(prev, applyPinToFlow(cur));
          });
          setDryRun(null);
          if (!jsonDirtyRef.current) setJsonDirty(false);
          setErrorMessage('');
          setStatusMessage(
            snapshotPayload === null
              ? `Cleared fixture for ${nodeId}.`
              : `Pinned output for ${nodeId}.`,
          );
        });
      pinQueueByNodeRef.current.set(saveKey, queued);
      try {
        await queued;
      } finally {
        if (pinQueueByNodeRef.current.get(saveKey) === queued) {
          pinQueueByNodeRef.current.delete(saveKey);
        }
      }
    },
    [commitFlow, dataSource, editable],
  );

  const handlePinStepOutput = useCallback(
    async (nodeId: string, output: unknown) => {
      if (output === undefined || output === null) {
        throw new Error('Null or absent step outputs cannot be pinned as fixtures.');
      }
      await handleCommitPinData(nodeId, output);
    },
    [handleCommitPinData],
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

  const handleDryRun = useCallback(async () => {
    if (hasPendingInspectorErrors) {
      setErrorMessage('Fix unresolved JSON input errors before running a dry run.');
      return;
    }
    if (jsonDirty) {
      setErrorMessage('Apply or discard pending raw JSON edits before running a dry run.');
      return;
    }
    const lockToken = acquireMutationLock('simulate');
    if (!lockToken) return;
    const initiatingSlug = latestFlowRef.current.slug;
    setErrorMessage('');
    setStatusMessage('');
    try {
      await awaitPendingPinWrites();
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      const revision = flowRevision.current;
      const { flow: flowForDryRun, suppressedNodeIds } = sanitizeFlowPinsForPersistence(latestFlowRef.current);
      if (editable) {
        const savedForDryRun = await dataSource.saveDraft(flowForDryRun);
        if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
        await syncPinsToServer(flowForDryRun, suppressedNodeIds);
        if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
        const cleanSavedForDryRun = pruneSuppressedFlowPins(savedForDryRun, [...suppressedNodeIds]);
        setBaselineFlow(cleanSavedForDryRun);
        if (revision === flowRevision.current) {
          latestFlowRef.current = cleanSavedForDryRun;
          setHistory(prev => ({ ...prev, present: cleanSavedForDryRun }));
        }
      }
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      const run = await dataSource.simulateFlow(flowForDryRun.slug);
      if (!mountedRef.current || latestFlowRef.current.slug !== initiatingSlug) return;
      if (revision !== flowRevision.current) { setStatusMessage('Flow changed during the dry run. Run it again to see the current trace.'); return; }
      setRunSteps(run.steps ?? []);
      setRunStepsSource('simulated');
      setRunRefreshToken(value => value + 1);
      setSelectedRunId(run.id);
      setDryRun(run);
      setTab('editor');
      onQueryChange?.({ tab: 'editor', run: run.id });
      setStatusMessage(`Dry run ${run.id} finished (${run.status}).`);
    } catch (reason) {
      if (mountedRef.current && latestFlowRef.current.slug === initiatingSlug) {
        setErrorMessage(reason instanceof Error ? reason.message : 'Unable to run simulation');
      }
    } finally {
      releaseMutationLock(lockToken);
    }
  }, [acquireMutationLock, awaitPendingPinWrites, dataSource, editable, hasPendingInspectorErrors, jsonDirty, onQueryChange, releaseMutationLock, sanitizeFlowPinsForPersistence, syncPinsToServer]);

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

  const showPalette = editable && tab !== 'json' && tab !== 'gitops' && paletteOpen;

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
                />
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
    <section ref={rootRef} className="studio-workspace" aria-label={`Automation editor for ${flow.title}`}>
      <header className="studio-toolbar">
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
                aria-label={paletteOpen ? 'Collapse node palette' : 'Expand node palette'}
                onClick={() => setPaletteOpen(open => !open)}
              >
                {paletteOpen ? (
                  <PanelLeftClose size={15} aria-hidden="true" />
                ) : (
                  <PanelLeftOpen size={15} aria-hidden="true" />
                )}
              </button>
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
              <button
                type="button"
                className="studio-button"
                onClick={() => setQuickAddOpen(true)}
              >
                <Plus size={14} aria-hidden="true" />
                <span>Quick add</span>
              </button>
              <button
                type="button"
                className="studio-button"
                onClick={handleAutoLayout}
              >
                <LayoutGrid size={14} aria-hidden="true" />
                <span>Auto-layout</span>
              </button>
              <button
                type="button"
                className="studio-button"
                onClick={handleAddStickyNote}
              >
                <StickyNote size={14} aria-hidden="true" />
                <span>Add note</span>
              </button>
            </div>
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
        <div className="studio-banner" role="status">
          Extensions are unavailable. Showing built-in extensions.
        </div>
      )}

      {paletteWarnings.length > 0 && <div className="studio-banner" role="status">{paletteWarnings.join(' ')}</div>}

      {(statusMessage || errorMessage) && (
        <div
          className={errorMessage ? 'studio-banner is-error' : 'studio-banner'}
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

      <div className={`studio-workbench${showPalette ? ' has-palette' : ''}`}>
        {showPalette && <NodePalette items={palette} onAdd={addPaletteItem} />}

        <div className="studio-stage">
          {tab === 'gitops' ? <GitOpsPanel flow={flow} editable={editable} canPublish={canPublishFlow} mutationBusy={Boolean(busyAction)} hasUnappliedDrafts={jsonDirty || hasPendingInspectorErrors} acquireMutationLock={() => acquireMutationLock('gitops')} releaseMutationLock={releaseMutationLock} dataSource={dataSource} onChange={commitFlow} getFlowRevision={() => flowRevision.current} onPublished={() => setRunRefreshToken(count => count + 1)} onReplaceFlow={(next, expectedRevision) => { setBaselineFlow(next); setCurrentFlowVersionId(dataSource.getLoadedVersionId?.(next.slug) ?? undefined); setObservedRefreshToken(count => count + 1); const hasLocalDrafts = jsonDirty || hasPendingInspectorErrors; if ((expectedRevision !== undefined && flowRevision.current !== expectedRevision) || hasLocalDrafts) { setStatusMessage('Applied draft; newer local edits were preserved.'); return; } latestFlowRef.current = next; flowRevision.current += 1; setHistory(createHistory(next)); setDryRun(null); setJsonDirty(false); setCodeDrafts({}); setCodeInputDrafts({}); setCodeInputModes({}); setFilterDrafts({}); setErrorMessage(''); }} /> : tab === 'json' ? (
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
              onSelect={updateSelectedNode}
              onDropItem={addDropItem}
            />
            {dryRun && tab === 'editor' && (
              <DryRunDrawer
                run={dryRun}
                editable={editable}
                onSelect={updateSelectedNode}
                onProgress={setRevealCount}
                onPinOutput={editable ? handlePinStepOutput : undefined}
              />
            )}
            </>
          )}
        </div>

        {!frame && copilotOpen && canEditFlow ? (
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
            onRunDrySimulation={() => void handleDryRun()}
            simulationDisabled={Boolean(busyAction)}
            onPinOutput={editable ? handlePinStepOutput : undefined}
            actionLedgerUrl={actionLedgerUrl}
          />
        ) : selectedNote ? (
          <aside className="studio-inspector studio-panel" aria-label="Sticky note settings">
            <div className="studio-panel-header">
              <h2>Sticky note</h2>
              <span className="studio-code-tag mono">{selectedNote.id}</span>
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
            onChange={handleUpdateNode}
            onDelete={!isSelectedTrigger ? handleDeleteSelectedNode : undefined}
          />
        ) : (
          <aside className="studio-inspector studio-panel" aria-label="Flow settings">
            <div className="studio-panel-header">
              <h2>Flow settings</h2>
              <span className="studio-count mono">{flow.nodes.length} nodes</span>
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
      </div>
      <QuickAddPaletteModal
        open={editable && quickAddOpen}
        items={palette}
        onSelect={addPaletteItem}
        onClose={() => setQuickAddOpen(false)}
      />
    </section>
  );
}
