'use client';

import { canonicalizeJson, sha256Hex } from '@archwayai/flows-config';
import type { ExtensionManifest, ExtensionPicker, PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  LayoutGrid,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Redo2,
  Save,
  StickyNote,
  Trash2,
  Undo2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ensureBrowserBuffer } from '../lib/browser-shims/ensure-buffer';
import {
  derivePendingCodeInputErrors,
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
import type {
  PaletteItem,
  StudioDataSource,
  StudioFlow,
  StudioNode,
  StudioRunStep,
  StudioRun,
  StudioStickyNote,
} from '../lib/types';
import { validateStudioFlow } from '../lib/validation';
import { DryRunDrawer } from './DryRunDrawer';
import { GitOpsPanel } from './GitOpsPanel';
import { FlowCanvas } from './FlowCanvas';
import { NodeInspector } from './NodeInspector';
import { NodePalette } from './NodePalette';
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

export function FlowsStudioWorkspace({
  initialFlow,
  dataSource,
  initialQuery,
  onQueryChange,
  actionLedgerUrl,
  connectConsoleUrl,
  connectTools = [],
}: FlowsStudioWorkspaceProps) {
  const rootRef = useRef<HTMLElement>(null);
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
  const [runRefreshToken, setRunRefreshToken] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(true);
  const [manifests, setManifests] = useState<ExtensionManifest[] | undefined>(undefined);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [codeDrafts, setCodeDrafts] = useState<Record<string, CodeSourceDraft>>({});
  const [codeInputDrafts, setCodeInputDrafts] = useState<Record<string, CodeInputDraftEntry>>({});
  const [codeInputModes, setCodeInputModes] = useState<Record<string, CodeInputModeCache>>({});
  const [jsonDraft, setJsonDraft] = useState<string>(() => JSON.stringify(initialFlow, null, 2));
  const [jsonDirty, setJsonDirty] = useState(false);

  const flow = history.present;
  const editable = mode === 'edit';

  useEffect(() => {
    flowRevision.current += 1;
    setDryRun(null);
    setHistory(createHistory(initialFlow));
    setJsonDraft(JSON.stringify(initialFlow, null, 2));
    setJsonDirty(false);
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

  useEffect(() => {
    if (!jsonDirty) {
      setJsonDraft(JSON.stringify(flow, null, 2));
    }
  }, [flow, jsonDirty]);

  const { palette, paletteWarnings } = useMemo(() => {
    const paletteWarnings: string[] = [];
    const palette = buildNodePalette(manifests, connectTools, message => paletteWarnings.push(message));
    return { palette, paletteWarnings };
  }, [manifests, connectTools]);

  const allPickers = useMemo<ExtensionPicker[]>(
    () => (manifests ?? []).flatMap(manifest => Array.isArray(manifest?.pickers) ? manifest.pickers : []),
    [manifests],
  );

  const validation = useMemo(() => validateStudioFlow(flow), [flow]);

  const pendingInspectorErrors = useMemo(
    () => derivePendingCodeInputErrors(flow.nodes, codeInputDrafts),
    [flow.nodes, codeInputDrafts],
  );
  const hasPendingInspectorErrors = Object.keys(pendingInspectorErrors).length > 0;

  const contentSha256 = useMemo(() => {
    try {
      return sha256Hex(canonicalizeJson(flow));
    } catch {
      return 'invalid-json';
    }
  }, [flow]);

  const commitFlow = useCallback((next: StudioFlow) => {
    flowRevision.current += 1;
    setHistory(prev => pushHistory(prev, next));
    setDryRun(null);
    setJsonDirty(false);
    setErrorMessage('');
    setCodeDrafts(prev => pruneRecordByNodeIds(prev, next.nodes));
    setCodeInputDrafts(prev => pruneRecordByNodeIds(prev, next.nodes));
    setCodeInputModes(prev => pruneRecordByNodeIds(prev, next.nodes));
  }, []);

  const handleUndo = useCallback(() => {
    flowRevision.current += 1;
    setHistory(prev => undoHistory(prev));
    setDryRun(null);
    setJsonDirty(false);
  }, []);

  const handleRedo = useCallback(() => {
    flowRevision.current += 1;
    setHistory(prev => redoHistory(prev));
    setDryRun(null);
    setJsonDirty(false);
  }, []);

  useEffect(() => {
    if (!editable) return;
    function onKeyDown(event: KeyboardEvent) {
      if (!rootRef.current?.contains(event.target as Node)) return;
      const target = event.target as HTMLElement | null;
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
      const nextTrigger: StudioNode = {
        ...flow.trigger,
        type: item.type,
        ...(item.defaults ? structuredClone(item.defaults) : {}),
      };
      commitFlow({ ...flow, trigger: nextTrigger });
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
    setBusyAction('save');
    setErrorMessage('');
    setStatusMessage('');
    try {
      const saved = await dataSource.saveDraft(flow);
      setHistory(prev => ({ ...prev, present: saved }));
      setStatusMessage('Saved draft version.');
    } catch (reason) {
      setErrorMessage(reason instanceof Error ? reason.message : 'Unable to save draft');
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePublish() {
    if (hasPendingInspectorErrors) {
      setErrorMessage('Fix unresolved JSON input errors before publishing.');
      return;
    }
    setBusyAction('publish');
    setErrorMessage('');
    setStatusMessage('');
    try {
      await dataSource.saveDraft(flow);
      await dataSource.publishFlow(flow.slug);
      setStatusMessage('Published active flow version.');
    } catch (reason) {
      setErrorMessage(reason instanceof Error ? reason.message : 'Unable to publish flow');
    } finally {
      setBusyAction(null);
    }
  }

  const handleDryRun = useCallback(async () => {
    if (hasPendingInspectorErrors) {
      setErrorMessage('Fix unresolved JSON input errors before running a dry run.');
      return;
    }
    const revision = flowRevision.current;
    setBusyAction('simulate');
    setErrorMessage('');
    setStatusMessage('');
    try {
      if (editable) {
        await dataSource.saveDraft(flow);
      }
      const run = await dataSource.simulateFlow(flow.slug);
      if (revision !== flowRevision.current) { setStatusMessage('Flow changed during the dry run. Run it again to see the current trace.'); return; }
      setRunSteps(run.steps ?? []);
      setRunRefreshToken(value => value + 1);
      setSelectedRunId(run.id);
      setDryRun(run);
      setTab('editor');
      onQueryChange?.({ tab: 'editor', run: run.id });
      setStatusMessage(`Dry run ${run.id} finished (${run.status}).`);
    } catch (reason) {
      setErrorMessage(reason instanceof Error ? reason.message : 'Unable to run simulation');
    } finally {
      setBusyAction(null);
    }
  }, [dataSource, editable, flow, hasPendingInspectorErrors, onQueryChange]);

  function handleApplyJson() {
    setErrorMessage('');
    try {
      const parsed = JSON.parse(jsonDraft) as StudioFlow;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Flow JSON must be an object.');
      }
      commitFlow(parsed);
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
      commitFlow({ ...flow, trigger: updated });
    } else {
      commitFlow({
        ...flow,
        nodes: flow.nodes.map(entry => (entry.id === updated.id ? updated : entry)),
      });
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

  const showPalette = editable && tab !== 'json' && tab !== 'gitops' && paletteOpen;

  return (
    <section ref={rootRef} className="studio-workspace" aria-label={`Flow studio for ${flow.title}`}>
      <header className="studio-toolbar">
        <div className="studio-toolbar-title">
          <h1>{flow.title}</h1>
          <span className="studio-code-tag mono">{flow.slug}</span>
        </div>

        <div className="studio-toolbar-controls">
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
            <button
              type="button"
              className="studio-button"
              disabled={busyAction !== null}
              onClick={() => void handleDryRun()}
            >
              <Play size={14} aria-hidden="true" />
              <span>{busyAction === 'simulate' ? 'Running' : 'Dry run'}</span>
            </button>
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
                <button
                  type="button"
                  className="studio-button studio-primary"
                  disabled={busyAction !== null || !validation.ok || hasPendingInspectorErrors}
                  onClick={() => void handlePublish()}
                >
                  <Upload size={14} aria-hidden="true" />
                  <span>{busyAction === 'publish' ? 'Publishing' : 'Publish'}</span>
                </button>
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
          {tab === 'gitops' ? <GitOpsPanel flow={flow} editable={editable} dataSource={dataSource} onChange={commitFlow} onReplaceFlow={next => { flowRevision.current += 1; setHistory(createHistory(next)); setDryRun(null); setJsonDirty(false); setErrorMessage(''); }} /> : tab === 'json' ? (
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
            {dryRun && tab === 'editor' && <DryRunDrawer run={dryRun} onSelect={updateSelectedNode} onProgress={setRevealCount} />}
            </>
          )}
        </div>

        {tab === 'runs' ? (
          <RunInspector
            dataSource={dataSource}
            flowSlug={flow.slug}
            runId={selectedRunId || undefined}
            selectedNodeId={selectedNodeId || undefined}
            refreshToken={runRefreshToken}
            onRunChange={updateSelectedRun}
            onNodeChange={updateSelectedNode}
            onStepsLoaded={setRunSteps}
            onRunDrySimulation={() => void handleDryRun()}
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
            runSteps={runSteps}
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
            onCodeDraftsChange={setCodeDrafts}
            codeInputDrafts={codeInputDrafts}
            onCodeInputDraftsChange={setCodeInputDrafts}
            codeInputModes={codeInputModes}
            onCodeInputModesChange={setCodeInputModes}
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
    </section>
  );
}
