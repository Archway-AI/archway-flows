'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent as ReactFocusEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import {
  addEdge,
  getNodesBounds,
  getViewportForBounds,
  MiniMap,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  useViewportStore,
  useUpdateNodeInternals,
  useViewport,
  ViewportPortal,
  type Connection,
  type Viewport,
} from '@xyflow/react';
import { Minus, Plus } from 'lucide-react';
import {
  buildCanvasFocusOrder,
  flowRevisionKey,
  plusFocusKey,
  isDirectionToastCurrent,
  resolveCanvasEntry,
  resolveCanvasTab,
  resolveLeaveTarget,
  shouldRedirectCanvasEntry,
  type DirectionToast,
  type TabIntent,
} from '../lib/canvas-focus';
import {
  computeFitBounds,
  computeFlowGeometry,
  canvasDirection,
  SNAP_GRID,
  writePreferredFlowDirection,
  type FlowDirection,
  type FlowGeometry,
  type FlowLine,
  type FlowPoint,
  type FlowRect,
  type FocusEntry,
} from '../lib/edge-layout';
import {
  flowToReactFlow,
  isValidPortConnection,
  reactFlowToFlow,
  switchFlowDirection,
  type StudioGraphEdge,
  type StudioGraphNode,
} from '../lib/graph';
import { computeElapsedLabels } from '../lib/elapsed-time';
import { NUMBERS_AFTER_PUBLISH_MESSAGE, type NumbersState } from '../lib/flow-analytics';
import type { RunStepDiffKind } from '../lib/run-diff';
import { buildCanvasPathView } from '../lib/test-path';
import type {
  PaletteItem,
  StudioFlow,
  StudioRunStep,
  ValidationSummary,
} from '../lib/types';
import { useFlowsFrame } from './FlowsAppFrame';
import { FlowEdge, OpenExits, type FlowEdgeData } from './FlowEdge';
import { buildStepAriaLabel, buildStepDetail, describeFlowStep, FlowNodeCard, isStepDisabled, resolveStepState, STEP_ICON_SIZE } from './FlowNodeCard';
import { StickyNoteNode } from './StickyNoteNode';

const nodeTypes = { flow: FlowNodeCard, note: StickyNoteNode };
const edgeTypes = { flow: FlowEdge };

export interface SpliceTarget {
  ports: readonly string[];
  target: string;
}

interface FlowCanvasProps {
  panelOpen?: boolean | 'picker';
  flow: StudioFlow;
  editable: boolean;
  selectedNodeId?: string;
  validation: ValidationSummary;
  steps: readonly StudioRunStep[];
  onChange: (flow: StudioFlow) => void;
  onSelect: (nodeId: string) => void;
  onDropItem: (itemId: string, position?: { x: number; y: number }) => void;
  onAddNext?: (nodeId: string, port: string, splice?: SpliceTarget, returnFocusKey?: string) => void;
  onUndo?: () => void;
  palette?: readonly PaletteItem[];
  overlay?: ReactNode;
  compact?: ReactNode;
  onShowDiagram?: () => void;
  highlightPath?: boolean;
  pendingChannelId?: string | undefined;
  diffByNode?: ReadonlyMap<string, RunStepDiffKind>;
  runStatus?: string | undefined;
  runErrorSummary?: string | undefined;
  focusNodeRequest?: { id: string; seq: number } | null;
  onFocusNodeHandled?: (seq: number) => void;
  colorMode?: CanvasColorMode | undefined;
  interactiveDelete?: boolean;
  onAddStep?: () => void;
  numbers?: NumbersState | undefined;
  onToggleNumbers?: (() => void) | undefined;
  onOpenStart?: (() => void) | undefined;
}

export function resolveEdgePathClass(onPath: boolean): string {
  return onPath ? 'studio-edge-on-path' : 'studio-edge-dimmed';
}

export type CanvasColorMode = 'light' | 'dark';

export const NODE_ADD_HANDLE_EXTENT = 40;

export const FIT_VIEW_OPTIONS = { maxZoom: 1, padding: '6%' } as const;
export const FIT_PADDING_RATIO = 0.06;
export const CANVAS_MIN_ZOOM = 0.1;
export const TOAST_TOP_OFFSET = 12;
export const TOAST_HEIGHT = 40;
export const TOAST_CLEARANCE = TOAST_TOP_OFFSET + TOAST_HEIGHT + 16;
export const FIT_LABEL = 'Fit';

export interface FitPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export function resolveFitPadding(size: { width: number; height: number }, withToast: boolean): FitPadding {
  const x = Math.floor(size.width * FIT_PADDING_RATIO);
  const y = Math.floor(size.height * FIT_PADDING_RATIO);
  return { top: withToast ? Math.max(y, TOAST_CLEARANCE) : y, right: x, bottom: y, left: x };
}

export function resolveFitViewport(bounds: FlowRect | null, size: { width: number; height: number }, withToast: boolean, start?: FlowPoint): Viewport | null {
  if (!bounds || size.width <= 0 || size.height <= 0) return null;
  const fit = getViewportForBounds(bounds, size.width, size.height, CANVAS_MIN_ZOOM, FIT_VIEW_OPTIONS.maxZoom, resolveFitPadding(size, withToast));
  return fit;
}

export function noteRects(nodes: readonly Pick<StudioGraphNode, 'position' | 'measured' | 'data'>[]): FlowRect[] {
  return nodes
    .filter(node => node.data.kind === 'note')
    .map(node => ({ x: node.position.x, y: node.position.y, width: node.measured?.width ?? 0, height: node.measured?.height ?? 0 }));
}

export function edgesOnSameLine(edgeId: string, edgeIds: readonly string[], lineByEdge: ReadonlyMap<string, { line: Pick<FlowLine, 'id'> }>): Set<string> {
  const lineId = lineByEdge.get(edgeId)?.line.id;
  if (!lineId) return new Set([edgeId]);
  return new Set(edgeIds.filter(id => lineByEdge.get(id)?.line.id === lineId));
}

export function applyCanvasDelete(input: {
  nodes: StudioGraphNode[];
  edges: readonly StudioGraphEdge[];
  flow: StudioFlow;
  deletedNodeIds: ReadonlySet<string>;
  deletedEdgeIds: ReadonlySet<string>;
}): StudioFlow | null {
  const deleted = new Set([...input.deletedNodeIds].filter(id => input.nodes.some(node => node.id === id && node.data.isTrigger !== true)));
  if (!deleted.size && !input.deletedEdgeIds.size) return null;
  const remainingNodes = input.nodes.filter(node => !deleted.has(node.id));
  const remainingEdges = input.edges.filter(edge => !input.deletedEdgeIds.has(edge.id) && !deleted.has(edge.source) && !deleted.has(edge.target));
  return reactFlowToFlow(remainingNodes, remainingEdges, input.flow);
}

export interface FocusableCanvas {
  focus: (options?: FocusOptions) => void;
}

export function createLineActions(input: {
  edges: () => readonly StudioGraphEdge[];
  nodes: () => StudioGraphNode[];
  flow: () => StudioFlow;
  lineByEdge: () => ReadonlyMap<string, { line: Pick<FlowLine, 'id'> }>;
  setEdges: (edges: StudioGraphEdge[]) => void;
  commit: (flow: StudioFlow) => void;
  canvas: () => FocusableCanvas | null;
  editable: () => boolean;
}) {
  const sameLine = (edgeId: string) => edgesOnSameLine(edgeId, input.edges().map(edge => edge.id), input.lineByEdge());
  const focusCanvas = () => input.canvas()?.focus({ preventScroll: true });
  return {
    select(edgeId: string) {
      const ids = sameLine(edgeId);
      input.setEdges(input.edges().map(edge => ({ ...edge, selected: ids.has(edge.id) })));
      focusCanvas();
    },
    expand(edgeIds: Iterable<string>): Set<string> {
      const result = new Set<string>();
      for (const id of edgeIds) for (const same of sameLine(id)) result.add(same);
      return result;
    },
    remove(edgeId: string) {
      if (!input.editable()) return;
      const ids = sameLine(edgeId);
      const next = applyCanvasDelete({ nodes: input.nodes(), edges: input.edges(), flow: input.flow(), deletedNodeIds: new Set(), deletedEdgeIds: ids });
      if (!next) return;
      input.setEdges(input.edges().filter(edge => !ids.has(edge.id)));
      input.commit(next);
      focusCanvas();
    },
  };
}

export const CANVAS_SNAP_GRID = SNAP_GRID;

export const DIRECTION_CHOICES: readonly { readonly direction: FlowDirection; readonly label: string; readonly announcement: string }[] = [
  { direction: 'right', label: 'Left to right', announcement: 'Steps arranged left to right' },
  { direction: 'down', label: 'Top to bottom', announcement: 'Steps arranged top to bottom' },
];

export const TOAST_DURATION_MS = 8000;

export function describeDirectionSwitch(direction: FlowDirection): string {
  return DIRECTION_CHOICES.find(choice => choice.direction === direction)!.announcement;
}

export function nextFocusEntry(order: readonly FocusEntry[], current: FocusEntry, backwards: boolean, exists: (entry: FocusEntry) => boolean): FocusEntry | null {
  const index = order.findIndex(entry => entry.kind === current.kind && entry.id === current.id);
  if (index < 0) return null;
  for (let i = index + (backwards ? -1 : 1); i >= 0 && i < order.length; i += backwards ? -1 : 1) {
    if (exists(order[i]!)) return order[i]!;
  }
  return null;
}

export function openExitConnection(line: Pick<FlowLine, 'from' | 'ports'>, targetId: string): Connection | null {
  const port = line.ports[0];
  if (!port || !targetId || targetId === line.from) return null;
  return { source: line.from, sourceHandle: port, target: targetId, targetHandle: null };
}

export function mapEdgesToLines(
  edges: readonly { id: string; source: string; target: string }[],
  geometry: FlowGeometry,
): Map<string, { line: FlowLine; primary: boolean }> {
  const byKey = new Map(geometry.lines.filter(line => line.to).map(line => [`${line.from}>${line.to}`, line]));
  const claimed = new Set<string>();
  const result = new Map<string, { line: FlowLine; primary: boolean }>();
  for (const edge of edges) {
    const line = byKey.get(`${edge.source}>${edge.target}`);
    if (!line) continue;
    result.set(edge.id, { line, primary: !claimed.has(line.id) });
    claimed.add(line.id);
  }
  return result;
}

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
}

export function resolveSelectionSync(selectedNodeIds: readonly string[], currentSelectedId: string): string | null {
  if (selectedNodeIds.length === 1) return selectedNodeIds[0] === currentSelectedId ? null : selectedNodeIds[0]!;
  if (selectedNodeIds.length === 0) return currentSelectedId === '' ? null : '';
  return null;
}

const TABBABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]';
const FORM_FIELD_SELECTOR = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]';

export function isCanvasFlowItem(element: Element | null | undefined, canvas: Pick<Element, 'contains'> | null | undefined): boolean {
  if (!element || !canvas || !canvas.contains(element)) return false;
  return element.classList.contains('react-flow__node') || (element.getAttribute('data-focus-key') ?? '').startsWith('plus:');
}

function listTabStops(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)].filter(
    element => element.tabIndex >= 0 && !element.closest('[inert], [hidden]') && element.getClientRects().length > 0,
  );
}

function findLeaveTarget(canvas: HTMLElement, backwards: boolean): HTMLElement | null {
  const surface = canvas.querySelector<HTMLElement>('.react-flow__renderer') ?? canvas;
  const before: HTMLElement[] = [];
  const after: HTMLElement[] = [];
  for (const element of listTabStops()) {
    if (isCanvasFlowItem(element, canvas) || surface.contains(element)) continue;
    const position = surface.compareDocumentPosition(element);
    if (position & Node.DOCUMENT_POSITION_PRECEDING) before.push(element);
    else if (position & Node.DOCUMENT_POSITION_FOLLOWING) after.push(element);
  }
  return resolveLeaveTarget(backwards, { before, after });
}

export function shouldCloseFromInspectorField(input: {
  defaultPrevented: boolean;
  isComposing: boolean;
  inInspector: boolean;
  isFormField: boolean;
  popupOpen: boolean;
}): boolean {
  return input.inInspector && input.isFormField && !input.defaultPrevented && !input.isComposing && !input.popupOpen;
}

const OPEN_POPUP_SELECTOR = '[aria-expanded="true"]';
const ESCAPE_OWNER_SELECTOR = `${FORM_FIELD_SELECTOR}, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .studio-picker, ${OPEN_POPUP_SELECTOR}`;

export function isEscapeOwnedByPopup(target: { closest: (selector: string) => unknown }): boolean {
  return Boolean(target.closest(ESCAPE_OWNER_SELECTOR));
}

export function createInspectorFieldEscape(input: { selected: () => string | null; close: (id: string) => void }) {
  const popupEscapes = new WeakSet<Event>();
  function onFieldKeyDownCapture(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(OPEN_POPUP_SELECTOR)) popupEscapes.add(event);
  }
  function onFieldKeyDown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    const target = event.target as HTMLElement | null;
    if (!target || target.closest('[role="dialog"], .studio-picker')) return;
    const close = shouldCloseFromInspectorField({
      defaultPrevented: event.defaultPrevented,
      isComposing: event.isComposing,
      inInspector: Boolean(target.closest('.studio-inspector')),
      isFormField: Boolean(target.closest(FORM_FIELD_SELECTOR)),
      popupOpen: popupEscapes.has(event) || Boolean(target.closest(OPEN_POPUP_SELECTOR)),
    });
    const id = input.selected();
    if (!close || !id) return;
    event.preventDefault();
    input.close(id);
  }
  return { onFieldKeyDownCapture, onFieldKeyDown };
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

export interface CanvasViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface CanvasNodeBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function resolvePanelReveal(input: {
  node: CanvasNodeBox;
  viewport: CanvasViewport;
  canvasWidth: number;
  panelInset: number;
}): { x: number; y: number; zoom: number } | null {
  const { node, viewport, canvasWidth, panelInset } = input;
  if (panelInset <= 0 || viewport.zoom <= 0) return null;
  const screenLeft = node.x * viewport.zoom + viewport.x;
  const screenRight = (node.x + node.width) * viewport.zoom + viewport.x;
  const visibleRight = canvasWidth - panelInset;
  if (screenRight <= visibleRight || screenLeft >= canvasWidth) return null;
  return {
    x: node.x + node.width / 2 + panelInset / (2 * viewport.zoom),
    y: node.y + node.height / 2,
    zoom: viewport.zoom,
  };
}

export const MINIMAP_ZOOM_THRESHOLD = 0.5;

export const PHONE_MAX_WIDTH = 767;

export function needsMinimap(fitZoom: number, viewportWidth?: number): boolean {
  if (viewportWidth !== undefined && viewportWidth <= PHONE_MAX_WIDTH) return false;
  return Number.isFinite(fitZoom) && fitZoom < MINIMAP_ZOOM_THRESHOLD;
}

function motionDuration(ms: number): number {
  if (typeof window === 'undefined') return ms;
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : ms;
}

function CanvasControls({
  onAddStep,
  onFit,
  direction,
  onSwitchDirection,
  numbersOn,
  numbersHint,
  onToggleNumbers,
}: {
  onFit: () => void;
  onAddStep?: (() => void) | undefined;
  direction: FlowDirection;
  onSwitchDirection?: ((direction: FlowDirection) => void) | undefined;
  numbersOn?: boolean | undefined;
  numbersHint?: string | undefined;
  onToggleNumbers?: (() => void) | undefined;
}) {
  const { zoomIn, zoomOut, zoomTo } = useReactFlow();
  const { zoom } = useViewport();
  return (
    <div className="studio-canvas-controls nokey" role="toolbar" aria-label="Canvas controls">
      <div className="studio-canvas-controls-group">
        <button
          type="button"
          className="studio-canvas-control"
          aria-label={FIT_LABEL}
          onClick={onFit}
        >
          Fit
        </button>
        <details className="canvas-zoom-menu" onKeyDown={event => {
          if (event.key === 'Escape') {
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary')?.focus();
          }
        }}>
          <summary className="studio-canvas-control studio-canvas-zoom" title="Zoom and canvas options">{Math.round(zoom * 100)}%</summary>
      <div className="canvas-options">
        <button type="button" className="studio-canvas-control" aria-label="Zoom out" onClick={() => void zoomOut({ duration: motionDuration(150) })}>
          <Minus size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="studio-canvas-control studio-canvas-zoom"
          aria-label={`Zoom ${Math.round(zoom * 100)}%, show at 100%`}
          onClick={() => void zoomTo(1, { duration: motionDuration(150) })}
        >
          {Math.round(zoom * 100)}%
        </button>
        <button type="button" className="studio-canvas-control" aria-label="Zoom in" onClick={() => void zoomIn({ duration: motionDuration(150) })}>
          <Plus size={14} aria-hidden="true" />
        </button>
        {onToggleNumbers && (
          <button
            type="button"
            className={`studio-canvas-control studio-numbers-button${numbersOn ? ' is-active' : ''}`}
            aria-pressed={numbersOn}
            title={numbersHint}
            onClick={onToggleNumbers}
          >
            Numbers
          </button>
        )}
      {onAddStep && (
        <button type="button" aria-label="Add step" aria-keyshortcuts="Meta+Shift+K Control+Shift+K" className="studio-canvas-control studio-canvas-add" onClick={onAddStep}>
          <Plus size={14} aria-hidden="true" />
          <span>Add step</span><kbd aria-hidden="true">⇧⌘K</kbd>
        </button>
      )}
      </div>
        </details>
        {onSwitchDirection &&
          DIRECTION_CHOICES.map(choice => choice.direction !== direction && (
            <button
              key={choice.direction}
              type="button"
              className={`studio-canvas-control studio-direction-button${choice.direction === direction ? ' is-active' : ''}`}
              aria-label={choice.label}
              title={choice.label}
              aria-pressed={choice.direction === direction}
              onClick={() => onSwitchDirection(choice.direction)}
            >
              {choice.label}
            </button>
          ))}
      </div>
    </div>
  );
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
  flow: savedFlow,
  editable,
  selectedNodeId,
  validation,
  steps,
  onChange,
  onSelect,
  onDropItem,
  onAddNext,
  onUndo,
  overlay,
  compact,
  onShowDiagram,
  highlightPath = true,
  pendingChannelId,
  diffByNode,
  runStatus,
  runErrorSummary,
  focusNodeRequest = null,
  onFocusNodeHandled,
  colorMode,
  interactiveDelete = true,
  onAddStep,
  panelOpen,
  numbers,
  onToggleNumbers,
  onOpenStart,
}: FlowCanvasProps) {
  const frame = useFlowsFrame();
  const [viewDirection, setViewDirection] = useState<FlowDirection>();
  const flow = useMemo(() => !editable && viewDirection && viewDirection !== canvasDirection(savedFlow)
    ? switchFlowDirection(savedFlow, viewDirection) : savedFlow, [editable, viewDirection, savedFlow]);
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
  const { screenToFlowPosition, getInternalNode, getViewport, setCenter, setViewport } = useReactFlow();
  const paneWidth = useViewportStore(state => state.width);
  const paneHeight = useViewportStore(state => state.height);
  const updateNodeInternals = useUpdateNodeInternals();
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  useEffect(() => {
    const element = canvasRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      const box = entries[0]?.contentRect;
      if (box) setCanvasSize({ width: box.width, height: box.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const handledFocusSeqRef = useRef<number | null>(null);
  const addNextRef = useRef(onAddNext);
  addNextRef.current = onAddNext;
  const onUndoRef = useRef(onUndo);
  onUndoRef.current = onUndo;
  const canAddNext = editable && Boolean(onAddNext);
  const direction = canvasDirection(flow);
  const [toast, setToast] = useState<DirectionToast | null>(null);
  const pendingRefitRef = useRef(false);
  const fittedPanel = useRef<string | undefined>(undefined);
  const flowRef = useRef(flow);
  flowRef.current = flow;
  const editableRef = useRef(editable);
  editableRef.current = editable;
  const toastCurrent = isDirectionToastCurrent(toast, flow, editable);
  useEffect(() => {
    if (toast && !toastCurrent) setToast(null);
  }, [toast, toastCurrent]);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(current => (current?.seq === toast.seq ? null : current)), TOAST_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [toast]);
  const converted = useMemo(() => flowToReactFlow(flow, { direction }), [flow, direction]);
  const [initialNodes] = useState(() => converted.nodes.map(node => ({ ...node, selected: node.id === selectedNodeId })));
  const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(converted.edges);

  const elapsedLabels = useMemo(() => computeElapsedLabels(flow), [flow]);
  const onOpenStartRef = useRef(onOpenStart);
  onOpenStartRef.current = onOpenStart;
  const handleOpenStart = useCallback(() => onOpenStartRef.current?.(), []);

  const pathView = useMemo(
    () => buildCanvasPathView({ steps, flow, highlightPath, runStatus, errorSummary: runErrorSummary }),
    [steps, flow, highlightPath, runStatus, runErrorSummary],
  );

  useEffect(() => {
    const outgoingNodeIds = new Set(converted.edges.map(edge => edge.source));
    setNodes(previous => {
      const measuredById = new Map(previous.map(entry => [entry.id, entry.measured]));
      return converted.nodes.map(node => {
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
                nodeType: typeof node.data.definition.type === 'string' ? node.data.definition.type : undefined,
              });
        const ariaLabel =
          node.data.kind === 'note'
            ? undefined
            : buildStepAriaLabel(
                describeFlowStep(node.data.kind, node.data.definition, isTerminal, node.id === pendingChannelId),
                stepState,
                buildStepDetail({
                  durationMs: step?.durationMs,
                  pinned: isPinned && stepState?.kind !== 'pinned',
                  receiptId: step?.receiptId,
                }),
              );
        const measured = measuredById.get(node.id);
        return {
          ...node,
          ...(measured ? { measured } : {}),
          ...(ariaLabel ? { ariaLabel } : {}),
          selected: selectedNodeId === node.id,
          data: {
            ...node.data,
            direction,
            isTerminal,
            pendingChannel: node.id === pendingChannelId,
            errorCount,
            warningCount,
            pinned: isPinned,
            runStatus: step?.status,
            pathState: decoration.pathState,
            diffKind: node.data.kind === 'note' ? undefined : diffByNode?.get(node.id),
            durationMs: step?.durationMs,
            receiptId: step?.receiptId,
            numbers,
            elapsedLabel: elapsedLabels.get(node.id),
            onOpenStart: handleOpenStart,
          },
        };
      });
    });
    setEdges(previous => {
      const selectedEdgeIds = new Set(previous.filter(edge => edge.selected).map(edge => edge.id));
      return converted.edges.map(edge => {
        const selected = selectedEdgeIds.has(edge.id);
        const onPath = pathView.edgeOnPath({ source: edge.source, target: edge.target, port: edge.sourceHandle });
        if (onPath === undefined) return { ...edge, selected };
        return {
          ...edge,
          selected,
          className: resolveEdgePathClass(onPath),
          zIndex: onPath ? 1 : 0,
        };
      });
    });
  }, [converted, flow, validation, pathView, pendingChannelId, diffByNode, selectedNodeId, direction, numbers, elapsedLabels, handleOpenStart, setNodes, setEdges]);

  const renderedDirection = (nodes.find(node => node.data.kind !== 'note')?.data as { direction?: string } | undefined)?.direction;
  const stepIdsKey = nodes.filter(node => node.data.kind !== 'note').map(node => node.id).join('\n');
  useEffect(() => {
    if (!renderedDirection || !stepIdsKey) return;
    updateNodeInternals(stepIdsKey.split('\n'));
  }, [renderedDirection, stepIdsKey, updateNodeInternals]);

  const positionsKey = nodes
    .filter(node => node.data.kind !== 'note')
    .map(node => `${node.id}:${node.position.x}:${node.position.y}`)
    .join('|');
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const geometry = useMemo(() => {
    const positions: Record<string, FlowPoint> = Object.create(null);
    for (const node of nodesRef.current) if (node.data.kind !== 'note') positions[node.id] = node.position;
    return computeFlowGeometry(flow, positions, direction);
  }, [flow, direction, positionsKey]);

  const geometryRef = useRef(geometry);
  geometryRef.current = geometry;
  const fitViewport = useCallback(
    (options: { animate: boolean; withToast: boolean; opening?: boolean }) => {
      const positions: Record<string, FlowPoint> = Object.create(null);
      for (const node of nodesRef.current) if (node.data.kind !== 'note') positions[node.id] = node.position;
      const viewport = resolveFitViewport(computeFitBounds(geometryRef.current, positions, noteRects(nodesRef.current)), { width: paneWidth, height: paneHeight }, options.withToast, options.opening ? positions[flow.trigger.id] : undefined);
      if (viewport) void setViewport(viewport, { duration: options.animate && !prefersReducedMotion() ? 220 : 0 });
    },
    [paneWidth, paneHeight, setViewport, flow.trigger.id],
  );

  useEffect(() => {
    const key = [flow.slug, panelOpen, paneWidth, paneHeight].join(':');
    if (!paneWidth || !paneHeight || fittedPanel.current === key || renderedDirection !== direction) return;
    const frame = window.requestAnimationFrame(() => {
      fittedPanel.current = key;
      fitViewport({ animate: false, withToast: false, opening: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [flow.slug, panelOpen, paneWidth, paneHeight, renderedDirection, direction, fitViewport]);

  useEffect(() => {
    const previous = new Map(nodesRef.current.map(node => [node.id, node.position]));
    let moved = 0;
    for (const node of converted.nodes) {
      const before = previous.get(node.id);
      if (before && (before.x !== node.position.x || before.y !== node.position.y)) moved++;
    }
    if (moved > 1) pendingRefitRef.current = true;
  }, [converted]);

  useEffect(() => {
    if (!pendingRefitRef.current || renderedDirection !== direction) return;
    const frame = window.requestAnimationFrame(() => {
      pendingRefitRef.current = false;
      fitViewport({ animate: true, withToast: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [geometry, renderedDirection, direction, fitViewport]);

  const titles = useMemo(() => {
    const outgoing = new Set(flow.edges.map(edge => edge.from));
    const map = new Map<string, string>();
    map.set(flow.trigger.id, describeFlowStep('trigger', flow.trigger, false).title);
    for (const node of flow.nodes) map.set(node.id, describeFlowStep('node', node, !outgoing.has(node.id)).title);
    return map;
  }, [flow]);

  const insertOnLine = useCallback((line: FlowLine) => {
    const port = line.ports[0];
    if (!port) return;
    const returnFocusKey = plusFocusKey(line.id);
    if (line.to) addNextRef.current?.(line.from, port, { ports: line.ports, target: line.to }, returnFocusKey);
    else addNextRef.current?.(line.from, port, undefined, returnFocusKey);
  }, []);

  const lineByEdge = useMemo(() => mapEdgesToLines(edges, geometry), [edges, geometry]);
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const lineByEdgeRef = useRef(lineByEdge);
  lineByEdgeRef.current = lineByEdge;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const interactiveDeleteRef = useRef(interactiveDelete);
  interactiveDeleteRef.current = interactiveDelete;
  const lineActions = useMemo(
    () =>
      createLineActions({
        edges: () => edgesRef.current,
        nodes: () => nodesRef.current,
        flow: () => flowRef.current,
        lineByEdge: () => lineByEdgeRef.current,
        setEdges,
        commit: next => onChangeRef.current(next),
        canvas: () => canvasRef.current,
        editable: () => editableRef.current && interactiveDeleteRef.current,
      }),
    [setEdges],
  );
  const removeLine = useCallback((edgeId: string) => lineActions.remove(edgeId), [lineActions]);

  const displayEdges = useMemo(() => {
    const lines = lineByEdge;
    return edges.map(edge => {
      const match = lines.get(edge.id);
      const data: FlowEdgeData = {
        ...(edge.data ?? {}),
        ...(match ? { line: match.line, primary: match.primary } : {}),
        editing: canAddNext,
        fromTitle: titles.get(edge.source) ?? edge.source,
        direction,
        ...(canAddNext ? { onInsert: insertOnLine } : {}),
        ...(deleteEnabled ? { onRemove: removeLine } : {}),
      };
      return { ...edge, type: 'flow' as const, data };
    });
  }, [edges, lineByEdge, canAddNext, titles, insertOnLine, direction, deleteEnabled, removeLine]);

  const fitFlow = (options: Parameters<typeof fitViewport>[0]) => {
    if (compact) onShowDiagram?.();
    fitViewport(options);
  };

  const switchDirection = useCallback(
    (next: FlowDirection) => {
      if (compact) onShowDiagram?.();
      if (next === direction) return;
      if (!editable) {
        setViewDirection(next);
        pendingRefitRef.current = true;
        return;
      }
      writePreferredFlowDirection(next);
      const switched = switchFlowDirection(flow, next);
      onChange(switched);
      setToast({ message: describeDirectionSwitch(next), seq: Date.now(), revision: flowRevisionKey(switched) });
      pendingRefitRef.current = true;
    },
    [editable, direction, flow, onChange, compact, onShowDiagram],
  );

  const focusEntry = useCallback((entry: FocusEntry): HTMLElement | null => {
    const root = canvasRef.current;
    if (!root) return null;
    const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(entry.id) : entry.id.replace(/["\\]/g, '\\$&');
    return entry.kind === 'step'
      ? root.querySelector<HTMLElement>(`.react-flow__node[data-id="${escaped}"]`)
      : root.querySelector<HTMLElement>(`[data-focus-key="plus:${escaped}"]`);
  }, []);

  const stepIdsInOrder = useMemo(() => nodes.map(node => node.id), [nodes]);
  const focusOrder = useMemo(() => buildCanvasFocusOrder(geometry.focusOrder, stepIdsInOrder), [geometry.focusOrder, stepIdsInOrder]);
  const focusOrderRef = useRef(focusOrder);
  focusOrderRef.current = focusOrder;
  const tabIntentRef = useRef<TabIntent>(null);
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      tabIntentRef.current = event.key === 'Tab' ? (event.shiftKey ? 'backward' : 'forward') : null;
    }
    function onPointerDown() {
      tabIntentRef.current = null;
    }
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, []);

  function handleCanvasFocus(event: ReactFocusEvent<HTMLDivElement>) {
    const canvas = event.currentTarget;
    setCanvasFocused(isCanvasDeleteTarget(event.target, canvas));
    const intent = tabIntentRef.current;
    tabIntentRef.current = null;
    const redirect = shouldRedirectCanvasEntry({
      intent,
      targetIsItem: isCanvasFlowItem(event.target, canvas),
      previousIsItem: isCanvasFlowItem(event.relatedTarget as Element | null, canvas),
    });
    if (!redirect) return;
    const entry = resolveCanvasEntry(focusOrderRef.current, intent === 'backward', candidate => focusEntry(candidate) !== null);
    const element = entry ? focusEntry(entry) : null;
    if (element && element !== event.target) element.focus();
  }

  function handleCanvasKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    const nodeId = target.classList.contains('react-flow__node') ? target.getAttribute('data-id') : null;
    const plusKey = target.getAttribute('data-focus-key');
    if (event.key === 'Tab' && (nodeId || plusKey?.startsWith('plus:'))) {
      event.preventDefault();
      tabIntentRef.current = null;
      const current: FocusEntry = nodeId ? { kind: 'step', id: nodeId } : { kind: 'plus', id: plusKey!.slice('plus:'.length) };
      const move = resolveCanvasTab(focusOrder, current, event.shiftKey, entry => focusEntry(entry) !== null);
      if (move.kind === 'focus') {
        focusEntry(move.entry)?.focus();
        return;
      }
      const outside = findLeaveTarget(event.currentTarget, move.backwards);
      if (outside) outside.focus();
      else target.blur();
      return;
    }
    if (event.key === 'Enter' && nodeId && !nodeId.startsWith('__note__:')) {
      dispatchSelect(nodeId);
    }
  }

  const focusEntryRef = useRef(focusEntry);
  focusEntryRef.current = focusEntry;
  useEffect(() => {
    if (!selectedNodeId) return;
    function closeAndReturnFocus(id: string) {
      dispatchSelect('');
      window.requestAnimationFrame(() => focusEntryRef.current({ kind: 'step', id })?.focus());
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (!target || isEscapeOwnedByPopup(target)) return;
      const inCanvas = canvasRef.current?.contains(target) ?? false;
      if (!inCanvas && target !== document.body) return;
      const id = selectedRef.current;
      if (!id) return;
      if (inCanvas && target.classList.contains('react-flow__node')) {
        event.stopPropagation();
        event.preventDefault();
        dispatchSelect('');
        return;
      }
      closeAndReturnFocus(id);
    }
    const { onFieldKeyDownCapture, onFieldKeyDown } = createInspectorFieldEscape({
      selected: () => selectedRef.current,
      close: closeAndReturnFocus,
    });
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keydown', onFieldKeyDownCapture, true);
    document.addEventListener('keydown', onFieldKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('keydown', onFieldKeyDownCapture, true);
      document.removeEventListener('keydown', onFieldKeyDown);
    };
  }, [selectedNodeId, dispatchSelect]);

  useEffect(() => {
    if (!focusNodeRequest || handledFocusSeqRef.current === focusNodeRequest.seq) return;
    const target = getInternalNode(focusNodeRequest.id);
    if (!target) return;
    handledFocusSeqRef.current = focusNodeRequest.seq;
    onFocusNodeHandledRef.current?.(focusNodeRequest.seq);
    const width = target.measured.width ?? STEP_ICON_SIZE;
    const height = target.measured.height ?? STEP_ICON_SIZE;
    const { x, y } = target.internals.positionAbsolute;
    const zoom = Math.max(0.8, getViewport().zoom);
    const centerX = computeVisibleCenterX({
      nodeX: x,
      nodeWidth: width,
      handleExtent: NODE_ADD_HANDLE_EXTENT,
      overlayWidth: measureRightOverlayWidth(canvasRef.current),
      zoom,
    });
    void setCenter(centerX, y + height / 2, { zoom, duration: motionDuration(220) });
  }, [focusNodeRequest, nodes, getInternalNode, getViewport, setCenter]);

  const revealedSelectionRef = useRef('');
  useEffect(() => {
    const id = selectedNodeId ?? '';
    if (revealedSelectionRef.current === id) return;
    revealedSelectionRef.current = id;
    if (!id || focusNodeRequest?.id === id) return;
    const target = getInternalNode(id);
    const canvas = canvasRef.current;
    if (!target || !canvas) return;
    const reveal = resolvePanelReveal({
      node: {
        x: target.internals.positionAbsolute.x,
        y: target.internals.positionAbsolute.y,
        width: target.measured.width ?? STEP_ICON_SIZE,
        height: target.measured.height ?? STEP_ICON_SIZE,
      },
      viewport: getViewport(),
      canvasWidth: canvas.getBoundingClientRect().width,
      panelInset: measureRightOverlayWidth(canvas),
    });
    if (reveal) void setCenter(reveal.x, reveal.y, { zoom: reveal.zoom, duration: motionDuration(220) });
  }, [selectedNodeId, focusNodeRequest, getInternalNode, getViewport, setCenter]);

  const showMinimap = useMemo(() => {
    if (canvasSize.width <= 0 || canvasSize.height <= 0 || nodes.length === 0) return false;
    const bounds = getNodesBounds(nodes);
    if (bounds.width <= 0 || bounds.height <= 0) return false;
    return needsMinimap(
      getViewportForBounds(bounds, canvasSize.width, canvasSize.height, CANVAS_MIN_ZOOM, 1, FIT_PADDING_RATIO).zoom,
      typeof window === 'undefined' ? undefined : window.innerWidth,
    );
  }, [nodes, canvasSize]);

  function handleConnect(connection: Connection) {
    if (!editable || !isValidPortConnection(connection, flow)) return;
    const nextEdges = addEdge({ ...connection, type: 'flow' }, edges);
    setEdges(nextEdges);
    onChange(reactFlowToFlow(nodes, nextEdges, flow));
  }

  return (
    <div
      ref={canvasRef}
      tabIndex={-1}
      className={compact ? 'studio-canvas studio-compact-canvas' : 'studio-canvas'}
      data-direction={direction}
      onKeyDown={handleCanvasKeyDown}
      onFocus={handleCanvasFocus}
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
      {compact}
      <ReactFlow
        nodes={nodes}
        edges={displayEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodesDraggable={editable}
        selectNodesOnDrag={false}
        nodesConnectable={editable}
        edgesFocusable={false}
        elementsSelectable
        onConnect={handleConnect}
        isValidConnection={connection => isValidPortConnection(connection as Connection, flow)}
        onSelectionChange={handleSelectionChange}
        onNodeClick={(_, node) => dispatchSelect(node.id)}
        onEdgeClick={(_, edge) => lineActions.select(edge.id)}
        onPaneClick={() => dispatchSelect('')}
        onNodeDragStop={(_, node) => {
          if (!editable) return;
          const nextNodes = nodes.map(entry =>
            entry.id === node.id ? { ...entry, position: node.position } : entry,
          );
          onChange(reactFlowToFlow(nextNodes, edges, flow, { persistPositions: true, direction }));
        }}
        onBeforeDelete={async ({ nodes: deletedNodes, edges: deletedEdges }) => ({
          nodes: deletedNodes.filter(node => node.data.isTrigger !== true),
          edges: deletedEdges,
        })}
        onDelete={({ nodes: deletedNodes, edges: deletedEdges }) => {
          if (!deleteEnabled) return;
          const deletedNodeIds = new Set(deletedNodes.map(node => node.id));
          const next = applyCanvasDelete({ nodes, edges, flow, deletedNodeIds, deletedEdgeIds: lineActions.expand(deletedEdges.map(edge => edge.id)) });
          if (!next) return;
          onChange(next);
          if (selectedRef.current && deletedNodeIds.has(selectedRef.current) && selectedRef.current !== flow.trigger.id) reportSelect('');
        }}
        deleteKeyCode={resolveDeleteKeyCode({ editable, interactiveDelete, canvasFocused })}
        snapToGrid
        snapGrid={CANVAS_SNAP_GRID}
        minZoom={CANVAS_MIN_ZOOM}
        forceColorMode={frame?.mode ?? colorMode}
      >
        <ViewportPortal>
          <OpenExits
            lines={geometry.lines.filter(line => line.open)}
            editing={canAddNext}
            direction={direction}
            titles={titles}
            emptyFlow={flow.nodes.length === 0}
            {...(canAddNext ? { onInsert: insertOnLine, onConnect: (line: FlowLine, targetId: string) => {
              const connection = openExitConnection(line, targetId);
              if (connection) handleConnect(connection);
            }, toFlowPoint: screenToFlowPosition } : {})}
          />
        </ViewportPortal>
        {toastCurrent && (
          <Panel position="top-center" className="studio-canvas-toast nokey" role="status" aria-live="polite" style={{ marginTop: TOAST_TOP_OFFSET }}>
            <span>{toast.message}</span>
            {onUndo && (
              <button
                type="button"
                className="studio-canvas-toast-action"
                onClick={() => {
                  const current = isDirectionToastCurrent(toast, flowRef.current, editableRef.current);
                  setToast(null);
                  if (current) onUndoRef.current?.();
                }}
              >
                Undo
              </button>
            )}
          </Panel>
        )}
        {showMinimap && (
          <MiniMap
            nodeColor={() => 'var(--ds-line)'}
            maskColor="var(--ds-subtle)"
          />
        )}
      </ReactFlow>
      <CanvasControls onFit={() => fitFlow({ animate: true, withToast: toastCurrent })} onAddStep={editable ? onAddStep : undefined} direction={direction} onSwitchDirection={switchDirection} numbersOn={numbers ? numbers.status !== 'off' && numbers.status !== 'none' : undefined} numbersHint={numbers?.status === 'none' ? NUMBERS_AFTER_PUBLISH_MESSAGE : undefined} onToggleNumbers={numbers ? onToggleNumbers : undefined} />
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
