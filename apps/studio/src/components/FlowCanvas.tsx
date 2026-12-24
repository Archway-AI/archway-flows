'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  addEdge,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
} from '@xyflow/react';
import {
  flowToReactFlow,
  isValidPortConnection,
  listOpenOutputPorts,
  reactFlowToFlow,
} from '../lib/graph';
import type { RunStepDiffKind } from '../lib/run-diff';
import { buildCanvasPathView } from '../lib/test-path';
import type {
  PaletteItem,
  StudioFlow,
  StudioRunStep,
  ValidationSummary,
} from '../lib/types';
import { useFlowsFrame } from './FlowsAppFrame';
import { buildStepAriaLabel, buildStepDetail, describeFlowStep, FlowNodeCard, isStepDisabled, resolveStepState, STEP_ICON_SIZE } from './FlowNodeCard';
import { StickyNoteNode } from './StickyNoteNode';

const nodeTypes = { flow: FlowNodeCard, note: StickyNoteNode };

interface FlowCanvasProps {
  flow: StudioFlow;
  editable: boolean;
  selectedNodeId?: string;
  validation: ValidationSummary;
  steps: readonly StudioRunStep[];
  onChange: (flow: StudioFlow) => void;
  onSelect: (nodeId: string) => void;
  onDropItem: (itemId: string, position?: { x: number; y: number }) => void;
  onAddNext?: (nodeId: string, port: string) => void;
  palette?: readonly PaletteItem[];
  overlay?: ReactNode;
  highlightPath?: boolean;
  diffByNode?: ReadonlyMap<string, RunStepDiffKind>;
  runStatus?: string | undefined;
  runErrorSummary?: string | undefined;
  focusNodeRequest?: { id: string; seq: number } | null;
  onFocusNodeHandled?: (seq: number) => void;
  colorMode?: CanvasColorMode | undefined;
  interactiveDelete?: boolean;
}

export function resolveEdgePathClass(onPath: boolean): string {
  return onPath ? 'studio-edge-on-path' : 'studio-edge-dimmed';
}

export type CanvasColorMode = 'light' | 'dark';

export const NODE_ADD_HANDLE_EXTENT = 40;

export const FIT_VIEW_OPTIONS = { maxZoom: 1, padding: '6%' } as const;

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
}

export function resolveSelectionSync(selectedNodeIds: readonly string[], currentSelectedId: string): string | null {
  if (selectedNodeIds.length === 1) return selectedNodeIds[0] === currentSelectedId ? null : selectedNodeIds[0]!;
  if (selectedNodeIds.length === 0) return currentSelectedId === '' ? null : '';
  return null;
}

const NON_CANVAS_KEY_TARGET = '.nokey, .react-flow__controls, input, textarea, select, [contenteditable="true"], [contenteditable=""]';

export function isCanvasDeleteTarget(
  target: Element | null | undefined,
  canvas: Pick<Element, 'contains'> | null | undefined,
): boolean {
  if (!target || !canvas || !canvas.contains(target)) return false;
  return target.closest(NON_CANVAS_KEY_TARGET) === null;
}

export function resolveDeleteKeyCode(input: { editable: boolean; interactiveDelete: boolean; canvasFocused: boolean }): string[] | null {
  return input.editable && input.interactiveDelete && input.canvasFocused ? ['Backspace', 'Delete'] : null;
}

export interface CanvasRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export function measureSidePanelOverlap(canvas: CanvasRect, panels: readonly CanvasRect[]): number {
  let width = 0;
  for (const panel of panels) {
    const visible = panel.right - panel.left > 0;
    const overlapsVertically = panel.top < canvas.bottom && panel.bottom > canvas.top;
    const onRightSide =
      panel.left > canvas.left &&
      panel.left < canvas.right &&
      panel.right > canvas.left + (canvas.right - canvas.left) / 2;
    if (visible && overlapsVertically && onRightSide) width = Math.max(width, canvas.right - panel.left);
  }
  return width;
}

export function computeVisibleCenterX(input: { nodeX: number; nodeWidth: number; handleExtent: number; overlayWidth: number; zoom: number }): number {
  const contentCenter = input.nodeX + (input.nodeWidth + input.handleExtent) / 2;
  return input.overlayWidth > 0 && input.zoom > 0 ? contentCenter + input.overlayWidth / (2 * input.zoom) : contentCenter;
}

function measureRightOverlayWidth(canvas: HTMLElement | null): number {
  const workbench = canvas?.closest('.studio-workbench');
  if (!canvas || !workbench) return 0;
  const overlays = [...workbench.querySelectorAll(':scope > .studio-inspector, .studio-stage > .studio-picker')].map(element => element.getBoundingClientRect());
  return measureSidePanelOverlap(canvas.getBoundingClientRect(), overlays);
}

export function resolveCanvasColorMode(input: {
  frameMode: CanvasColorMode | undefined;
  hostDsMode?: string | null | undefined;
  hostTheme: string | null | undefined;
  hostClassDark: boolean;
  prefersDark: boolean;
}): CanvasColorMode {
  if (input.frameMode) return input.frameMode;
  if (input.hostDsMode === 'dark' || input.hostDsMode === 'light') return input.hostDsMode;
  if (input.hostTheme === 'dark' || input.hostTheme === 'light') return input.hostTheme;
  if (input.hostClassDark) return 'dark';
  return input.prefersDark ? 'dark' : 'light';
}

export const HOST_THEME_ATTRIBUTES = ['data-ds-mode', 'data-theme', 'class'];

function readExplicitColorMode(element: Element): CanvasColorMode | null {
  const dsMode = element.getAttribute('data-ds-mode');
  if (dsMode === 'dark' || dsMode === 'light') return dsMode;
  const theme = element.getAttribute('data-theme');
  if (theme === 'dark' || theme === 'light') return theme;
  if (element.classList.contains('dark')) return 'dark';
  if (element.classList.contains('light')) return 'light';
  return null;
}

export function readAncestorColorMode(start: Element | null, root: Element): CanvasColorMode | null {
  for (let node: Element | null = start ?? root; node; node = node === root ? null : node.parentElement) {
    const mode = readExplicitColorMode(node);
    if (mode) return mode;
  }
  return null;
}

function readHostColorMode(host: Element | null): CanvasColorMode {
  const root = document.documentElement;
  return resolveCanvasColorMode({
    frameMode: undefined,
    hostDsMode: readAncestorColorMode(host?.parentElement ?? null, root),
    hostTheme: null,
    hostClassDark: false,
    prefersDark: window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false,
  });
}

export function useHostColorMode(enabled: boolean, hostRef: RefObject<HTMLElement | null>): CanvasColorMode | undefined {
  const [mode, setMode] = useState<CanvasColorMode | undefined>(undefined);
  useEffect(() => {
    if (!enabled) return;
    const update = () => setMode(readHostColorMode(hostRef.current));
    update();
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    media?.addEventListener('change', update);
    const observer = new MutationObserver(update);
    const watched = new Set<Element>([document.documentElement]);
    for (let node = hostRef.current?.parentElement ?? null; node; node = node.parentElement) watched.add(node);
    for (const node of watched) observer.observe(node, { attributes: true, attributeFilter: HOST_THEME_ATTRIBUTES });
    return () => {
      media?.removeEventListener('change', update);
      observer.disconnect();
    };
  }, [enabled, hostRef]);
  return enabled ? mode : undefined;
}

function CanvasInner({
  flow,
  editable,
  selectedNodeId,
  validation,
  steps,
  onChange,
  onSelect,
  onDropItem,
  onAddNext,
  overlay,
  highlightPath = true,
  diffByNode,
  runStatus,
  runErrorSummary,
  focusNodeRequest = null,
  onFocusNodeHandled,
  colorMode,
  interactiveDelete = true,
}: FlowCanvasProps) {
  const frame = useFlowsFrame();
  const deleteEnabled = editable && interactiveDelete;
  const [canvasFocused, setCanvasFocused] = useState(false);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const selectedRef = useRef(selectedNodeId ?? '');
  selectedRef.current = selectedNodeId ?? '';
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onFocusNodeHandledRef = useRef(onFocusNodeHandled);
  onFocusNodeHandledRef.current = onFocusNodeHandled;
  const dispatchSelect = useCallback((nodeId: string) => {
    selectedRef.current = nodeId;
    onSelectRef.current(nodeId);
  }, []);
  const reportSelect = useCallback((nodeId: string) => {
    if (selectedRef.current === nodeId) return;
    dispatchSelect(nodeId);
  }, [dispatchSelect]);
  const handleSelectionChange = useCallback(
    ({ nodes: selectedNodes }: { nodes: readonly { id: string }[] }) => {
      const next = resolveSelectionSync(selectedNodes.map(node => node.id), selectedRef.current);
      if (next !== null) reportSelect(next);
    },
    [reportSelect],
  );
  const { screenToFlowPosition, getInternalNode, getZoom, setCenter } = useReactFlow();
  const handledFocusSeqRef = useRef<number | null>(null);
  const addNextRef = useRef(onAddNext);
  addNextRef.current = onAddNext;
  const handleAddNext = useCallback((nodeId: string, port: string) => addNextRef.current?.(nodeId, port), []);
  const canAddNext = editable && Boolean(onAddNext);
  const converted = useMemo(() => flowToReactFlow(flow), [flow]);
  const [initialNodes] = useState(() => converted.nodes.map(node => ({ ...node, selected: node.id === selectedNodeId })));
  const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(converted.edges);

  const pathView = useMemo(
    () => buildCanvasPathView({ steps, flow, highlightPath, runStatus, errorSummary: runErrorSummary }),
    [steps, flow, highlightPath, runStatus, runErrorSummary],
  );

  useEffect(() => {
    const outgoingNodeIds = new Set(converted.edges.map(edge => edge.source));
    setNodes(
      converted.nodes.map(node => {
        const findings = validation.findingsByNode.get(node.id) ?? [];
        const decoration = node.data.kind === 'note' ? { step: undefined, pathState: undefined } : pathView.nodeDecoration(node.id);
        const step = decoration.step;
        const isTerminal = !outgoingNodeIds.has(node.id);
        const errorCount = findings.filter(finding => finding.severity === 'error').length;
        const warningCount = findings.filter(finding => finding.severity === 'warning').length;
        const isPinned = Object.hasOwn(flow.pinData ?? {}, node.id);
        const stepState =
          node.data.kind === 'note'
            ? undefined
            : resolveStepState({
                runStatus: step?.status,
                pathState: decoration.pathState,
                errorCount,
                warningCount,
                disabled: isStepDisabled(node.data.definition),
                diffKind: diffByNode?.get(node.id),
                pinned: isPinned,
                runMode: node.data.definition.runMode,
              });
        const ariaLabel =
          node.data.kind === 'note'
            ? undefined
            : buildStepAriaLabel(
                describeFlowStep(node.data.kind, node.data.definition, isTerminal),
                stepState,
                buildStepDetail({
                  durationMs: step?.durationMs,
                  pinned: isPinned && stepState?.kind !== 'pinned',
                  receiptId: step?.receiptId,
                }),
              );
        return {
          ...node,
          ...(ariaLabel ? { ariaLabel } : {}),
          selected: selectedNodeId === node.id,
          data: {
            ...node.data,
            isTerminal,
            errorCount,
            warningCount,
            pinned: isPinned,
            runStatus: step?.status,
            pathState: decoration.pathState,
            diffKind: node.data.kind === 'note' ? undefined : diffByNode?.get(node.id),
            durationMs: step?.durationMs,
            receiptId: step?.receiptId,
            ...(canAddNext && node.data.kind !== 'note'
              ? { addNextPorts: listOpenOutputPorts(flow, node.id, node.data.ports), onAddNext: handleAddNext }
              : {}),
          },
        };
      }),
    );
    setEdges(previous => {
      const selectedEdgeIds = new Set(previous.filter(edge => edge.selected).map(edge => edge.id));
      return converted.edges.map(edge => {
        const label = edge.sourceHandle && edge.sourceHandle !== 'out' ? edge.sourceHandle : undefined;
        const selected = selectedEdgeIds.has(edge.id);
        const onPath = pathView.edgeOnPath({ source: edge.source, target: edge.target, port: edge.sourceHandle });
        if (onPath === undefined) return { ...edge, label, selected };
        return {
          ...edge,
          label,
          selected,
          className: resolveEdgePathClass(onPath),
          zIndex: onPath ? 1 : 0,
        };
      });
    });
  }, [converted, flow, validation, pathView, diffByNode, selectedNodeId, canAddNext, handleAddNext, setNodes, setEdges]);

  useEffect(() => {
    if (!focusNodeRequest || handledFocusSeqRef.current === focusNodeRequest.seq) return;
    const target = getInternalNode(focusNodeRequest.id);
    if (!target) return;
    handledFocusSeqRef.current = focusNodeRequest.seq;
    onFocusNodeHandledRef.current?.(focusNodeRequest.seq);
    const width = target.measured.width ?? STEP_ICON_SIZE;
    const height = target.measured.height ?? STEP_ICON_SIZE;
    const { x, y } = target.internals.positionAbsolute;
    const zoom = Math.max(getZoom(), 0.85);
    const centerX = computeVisibleCenterX({
      nodeX: x,
      nodeWidth: width,
      handleExtent: NODE_ADD_HANDLE_EXTENT,
      overlayWidth: measureRightOverlayWidth(canvasRef.current),
      zoom,
    });
    void setCenter(centerX, y + height / 2, { zoom, duration: prefersReducedMotion() ? 0 : 220 });
  }, [focusNodeRequest, nodes, getInternalNode, getZoom, setCenter]);

  function handleConnect(connection: Connection) {
    if (!editable || !isValidPortConnection(connection, flow)) return;
    const nextEdges = addEdge(connection, edges);
    setEdges(nextEdges);
    onChange(reactFlowToFlow(nodes, nextEdges, flow));
  }

  return (
    <div
      ref={canvasRef}
      className="studio-canvas"
      onFocus={event => setCanvasFocused(isCanvasDeleteTarget(event.target, event.currentTarget))}
      onBlur={event => setCanvasFocused(isCanvasDeleteTarget(event.relatedTarget as Element | null, event.currentTarget))}
      data-ds-theme={frame ? undefined : 'archway'}
      data-ds-mode={frame ? undefined : colorMode}
      onDragOver={event => {
        if (editable) {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={event => {
        event.preventDefault();
        const itemId = event.dataTransfer.getData('application/flows-palette');
        if (editable && itemId) onDropItem(itemId, screenToFlowPosition({ x: event.clientX, y: event.clientY }));
      }}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodesDraggable={editable}
        nodesConnectable={editable}
        elementsSelectable
        onConnect={handleConnect}
        isValidConnection={connection => isValidPortConnection(connection as Connection, flow)}
        onSelectionChange={handleSelectionChange}
        onNodeClick={(_, node) => dispatchSelect(node.id)}
        onPaneClick={() => dispatchSelect('')}
        onNodeDragStop={(_, node) => {
          if (!editable) return;
          const nextNodes = nodes.map(entry =>
            entry.id === node.id ? { ...entry, position: node.position } : entry,
          );
          onChange(reactFlowToFlow(nextNodes, edges, flow, { persistPositions: true }));
        }}
        onBeforeDelete={async ({ nodes: deletedNodes, edges: deletedEdges }) => ({
          nodes: deletedNodes.filter(node => node.data.isTrigger !== true),
          edges: deletedEdges,
        })}
        onDelete={({ nodes: deletedNodes, edges: deletedEdges }) => {
          if (!deleteEnabled) return;
          const deleted = new Set(deletedNodes.filter(node => node.data.isTrigger !== true).map(node => node.id));
          const deletedEdgeIds = new Set(deletedEdges.map(edge => edge.id));
          if (!deleted.size && !deletedEdgeIds.size) return;
          const remainingNodes = nodes.filter(node => !deleted.has(node.id) || node.data.isTrigger === true);
          const remainingEdges = edges.filter(edge => !deletedEdgeIds.has(edge.id) && !deleted.has(edge.source) && !deleted.has(edge.target));
          onChange(reactFlowToFlow(remainingNodes, remainingEdges, flow));
          if (selectedRef.current && deleted.has(selectedRef.current)) reportSelect('');
        }}
        deleteKeyCode={resolveDeleteKeyCode({ editable, interactiveDelete, canvasFocused })}
        fitView
        fitViewOptions={FIT_VIEW_OPTIONS}
        forceColorMode={frame?.mode ?? colorMode}
      >
        <Controls className="nokey" fitViewOptions={FIT_VIEW_OPTIONS} />
        <MiniMap
          nodeColor={() => 'var(--studio-node-border)'}
          maskColor="var(--studio-canvas-bg)"
        />
      </ReactFlow>
      {overlay}
    </div>
  );
}

export function FlowCanvas(props: FlowCanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  );
}
