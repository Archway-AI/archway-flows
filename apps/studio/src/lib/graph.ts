import type { Connection, Edge, Node } from '@xyflow/react';
import {
  ancestorsOf,
  descendantsOf,
  DIRECTION_METRICS,
  getOutputPortsForNode,
  hasSavedPositions,
  indexFlow,
  layoutFlow,
  listStepExits,
  pointAt,
  positionsMatchLayout,
  rectsOverlap,
  resolveFlowDirection,
  STEP_SIZE,
  stepAlong,
  stepCross,
  stepGapAfter,
  stepObstacles,
  type FlowDirection,
} from './edge-layout';
import type { StudioEdge, StudioFlow, StudioNode, StudioStickyNote } from './types';

export { getOutputPortsForNode };

export type StudioGraphNode = Node<{ node: StudioNode; definition: StudioNode; kind: 'trigger' | 'node' | 'note'; isTrigger?: boolean; ports: string[]; note?: StudioStickyNote }, 'flow' | 'note'>;
export type StudioGraphEdge = Edge<{ definition?: StudioEdge }, 'flow'>;
export type GraphPositions = Record<string, { x: number; y: number }>;
export function roundCoordinate(value: number): number {
  const rounded = Math.round(value);
  return Object.is(rounded, -0) ? 0 : rounded;
}

export const STEP_ICON_SIZE = STEP_SIZE;
export const STEP_LABEL_GAP = 10;
export const STEP_LABEL_WIDTH = 164;
export const STEP_LABEL_HEIGHT = 54;
export const STEP_FOOTPRINT_WIDTH = Math.max(STEP_ICON_SIZE, STEP_LABEL_WIDTH);
export const STEP_FOOTPRINT_HEIGHT = STEP_ICON_SIZE + STEP_LABEL_GAP + STEP_LABEL_HEIGHT;
export const LAYER_SPACING_X = STEP_SIZE + DIRECTION_METRICS.right.plainGap;
const NODE_WIDTH = STEP_FOOTPRINT_WIDTH;
const DEFAULT_NODE_HEIGHT = STEP_FOOTPRINT_HEIGHT;
const HORIZONTAL_GAP = 32;
const VERTICAL_GAP = 40;
export const estimateNodeHeight = (_node: StudioNode) => STEP_FOOTPRINT_HEIGHT;

export interface LayoutOptions {
  forceLayout?: boolean;
  direction?: FlowDirection;
}

export function computeAutoLayout(flow: StudioFlow, options: LayoutOptions = {}): GraphPositions {
  const direction = options.direction ?? resolveFlowDirection(flow);
  const layout = layoutFlow(flow, direction);
  const index = indexFlow(flow);
  const result: GraphPositions = Object.create(null);
  const saved = options.forceLayout || !isPlainUiRecord(flow.ui?.positions) ? {} : flow.ui.positions;
  const taken: LayoutBox[] = [];
  const savedIds = new Set<string>();
  for (const node of index.all) {
    const pos = Object.hasOwn(saved, node.id) ? saved[node.id] : undefined;
    if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
      result[node.id] = { x: pos.x, y: pos.y };
      taken.push({ ...pos, width: NODE_WIDTH, height: DEFAULT_NODE_HEIGHT });
      savedIds.add(node.id);
    }
  }
  if (!savedIds.size) {
    for (const node of index.all) result[node.id] = { ...layout[node.id]! };
    return result;
  }
  const layerOf = (id: string) => index.layers.get(id) ?? 0;
  const ordered = [...index.all].sort((a, b) => layerOf(a.id) - layerOf(b.id));
  for (const node of ordered) {
    if (result[node.id]) continue;
    const target = layout[node.id]!;
    const predecessors = (index.incoming.get(node.id) ?? [])
      .map(edge => edge.from)
      .filter(from => result[from] && (savedIds.has(from) || layerOf(from) < layerOf(node.id)));
    let placed: { x: number; y: number };
    if (predecessors.length) {
      const alongValue = Math.max(
        stepAlong(direction, target),
        ...predecessors.map(from => stepAlong(direction, result[from]!) + STEP_SIZE + stepGapAfter(index.byId.get(from)!, index, direction)),
      );
      const anchor = predecessors.find(from => savedIds.has(from));
      const crossValue = anchor ? stepCross(direction, result[anchor]!) : stepCross(direction, target);
      placed = findClearSpot(result, pointAt(direction, alongValue, crossValue), direction, node.id);
    } else {
      placed = resolveNonOverlappingPosition(target, taken);
    }
    result[node.id] = placed;
    taken.push({ ...placed, width: NODE_WIDTH, height: DEFAULT_NODE_HEIGHT });
  }
  return result;
}

export function withFlowDirection(flow: StudioFlow, direction: FlowDirection): StudioFlow {
  return { ...flow, ui: { ...(flow.ui ?? {}), direction } };
}

export function layoutTemplateCopy(flow: StudioFlow): StudioFlow {
  const { positions: _positions, ...ui } = flow.ui ?? {};
  return { ...flow, ui: { ...ui, direction: 'down' } };
}

export function stampNewFlowDirection(flow: StudioFlow, preferred: FlowDirection = 'down'): StudioFlow {
  const stored = flow.ui?.direction;
  if (stored === 'right' || stored === 'down' || hasSavedPositions(flow)) return flow;
  return { ...flow, ui: { ...(flow.ui ?? {}), direction: preferred } };
}

const FORBIDDEN_UI_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const isPlainUiRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateStudioUiMetadata(ui: unknown): string | null {
  if (ui === undefined) return null;
  if (!isPlainUiRecord(ui)) return 'Automation ui metadata must be an object.';
  if (ui.positions !== undefined) {
    if (!isPlainUiRecord(ui.positions)) return 'Automation ui.positions must be an object.';
    for (const [key, entry] of Object.entries(ui.positions)) {
      if (FORBIDDEN_UI_KEYS.has(key)) return 'Automation ui.positions contains a forbidden key.';
      if (
        !isPlainUiRecord(entry) ||
        typeof entry.x !== 'number' ||
        typeof entry.y !== 'number' ||
        !Number.isFinite(entry.x) ||
        !Number.isFinite(entry.y)
      ) {
        return `Automation ui.positions["${key}"] must have finite numeric x and y coordinates.`;
      }
    }
  }
  if (ui.notes !== undefined) {
    if (!Array.isArray(ui.notes)) return 'Automation ui.notes must be an array.';
    if (ui.notes.length > 200) return 'Automation ui.notes cannot exceed 200 notes.';
    const seenNoteIds = new Set<string>();
    for (let i = 0; i < ui.notes.length; i++) {
      const note = ui.notes[i];
      if (!isPlainUiRecord(note)) return `Automation ui.notes[${i}] must be an object.`;
      if (typeof note.id !== 'string' || !note.id.trim() || FORBIDDEN_UI_KEYS.has(note.id)) {
        return `Automation ui.notes[${i}].id must be a non-empty string.`;
      }
      if (seenNoteIds.has(note.id)) {
        return `Automation ui.notes contains duplicate note id "${note.id}".`;
      }
      seenNoteIds.add(note.id);
      if (note.text !== undefined && typeof note.text !== 'string') {
        return `Automation ui.notes[${i}].text must be a string.`;
      }
      for (const coord of ['x', 'y', 'width', 'height'] as const) {
        if (note[coord] !== undefined && (typeof note[coord] !== 'number' || !Number.isFinite(note[coord]))) {
          return `Automation ui.notes[${i}].${coord} must be a finite number.`;
        }
      }
      if (note.color !== undefined && typeof note.color !== 'string') {
        return `Automation ui.notes[${i}].color must be a string.`;
      }
    }
  }
  return null;
}

export function flowToReactFlow(flow: StudioFlow, options: LayoutOptions = {}): { nodes: StudioGraphNode[]; edges: StudioGraphEdge[] } {
  const positions = computeAutoLayout(flow, options);
  const usedBySource = new Map<string, string[]>();
  for (const edge of flow.edges) {
    usedBySource.set(edge.from, [...(usedBySource.get(edge.from) ?? []), edge.port]);
  }
  const nodes: StudioGraphNode[] = [flow.trigger, ...flow.nodes].map((node, index) => ({ id: node.id, type: 'flow', position: positions[node.id]!, ...(index === 0 ? { deletable: false } : {}), data: { node: structuredClone(node), definition: structuredClone(node), kind: index === 0 ? 'trigger' : 'node', isTrigger: index === 0, ports: getOutputPortsForNode(node, usedBySource.get(node.id) ?? []) } }));
  const safeNotes = Array.isArray(flow.ui?.notes) ? flow.ui.notes : [];
  const seenNotes = new Set<string>();
  for (const note of safeNotes) {
    if (!isPlainUiRecord(note) || typeof note.id !== 'string' || !note.id.trim() || seenNotes.has(note.id)) continue;
    seenNotes.add(note.id);
    const placeholder: StudioNode = { id: note.id, type: 'note' };
    const x = typeof note.x === 'number' && Number.isFinite(note.x) ? note.x : 0;
    const y = typeof note.y === 'number' && Number.isFinite(note.y) ? note.y : 0;
    nodes.push({ id: `__note__:${note.id}`, type: 'note', position: { x, y }, data: { node: placeholder, definition: placeholder, kind: 'note', ports: [], note: structuredClone(note) } });
  }
  const edges: StudioGraphEdge[] = flow.edges.map((edge, index) => ({ id: `edge:${index}:${edge.from}:${edge.port}:${edge.to}`, type: 'flow', source: edge.from, sourceHandle: edge.port, target: edge.to, data: { definition: structuredClone(edge) } }));
  return { nodes, edges };
}
export function applyAutoLayoutToFlow(flow: StudioFlow, direction: FlowDirection = resolveFlowDirection(flow)): StudioFlow {
  const positions = computeAutoLayout(flow, { forceLayout: true, direction });
  return withFlowDirection({ ...structuredClone(flow), ui: { ...(flow.ui ? structuredClone(flow.ui) : {}), positions } }, direction);
}

export function switchFlowDirection(flow: StudioFlow, direction: FlowDirection): StudioFlow {
  const positions = computeAutoLayout(flow, { forceLayout: true, direction });
  return { ...structuredClone(flow), ui: { ...(flow.ui ? structuredClone(flow.ui) : {}), positions, direction } };
}

export function reactFlowToFlow(nodes: StudioGraphNode[], edges: StudioGraphEdge[], baseFlow: StudioFlow, options: { persistPositions?: boolean; direction?: FlowDirection } = {}): StudioFlow {
  const trigger = nodes.find(node => node.data.kind === 'trigger');
  const seen = new Set<string>();
  const uniqueEdges = edges.filter(edge => {
    const key = JSON.stringify([edge.source, edge.sourceHandle ?? 'out', edge.target]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const flow: StudioFlow = { ...structuredClone(baseFlow), trigger: structuredClone(trigger?.data.node ?? baseFlow.trigger), nodes: nodes.filter(node => node.data.kind === 'node').map(node => structuredClone(node.data.node)), edges: uniqueEdges.map(edge => ({ ...(edge.data?.definition ?? {}), from: edge.source, port: edge.sourceHandle ?? 'out', to: edge.target })) };
  const notes = nodes.filter(node => node.data.kind === 'note').flatMap(node => node.data.note ? [{ ...structuredClone(node.data.note), ...(options.persistPositions ? { x: roundCoordinate(node.position.x), y: roundCoordinate(node.position.y) } : {}) }] : []);
  if (baseFlow.ui?.notes !== undefined || notes.length) flow.ui = { ...flow.ui, notes };
  if (options.persistPositions) {
    const positions: GraphPositions = Object.assign(Object.create(null), flow.ui?.positions);
    const valid = new Set(nodes.filter(node => node.data.kind !== 'note').map(node => node.id));
    for (const id of Object.keys(positions)) if (!valid.has(id)) delete positions[id];
    for (const node of nodes) {
      if (node.data.kind === 'note') continue;
      const saved = positions[node.id];
      if (saved?.x === node.position.x && saved.y === node.position.y) continue;
      positions[node.id] = { x: roundCoordinate(node.position.x), y: roundCoordinate(node.position.y) };
    }
    flow.ui = { ...flow.ui, positions };
    if (options.direction && !hasSavedPositions(baseFlow)) return withFlowDirection(flow, options.direction);
  }
  return flow;
}
export function isValidPortConnection(connection: Connection, flow: StudioFlow): boolean {
  if (!connection.source || !connection.target || connection.source === connection.target || connection.target === flow.trigger.id || !flow.nodes.some(node => node.id === connection.target)) return false;
  const source = [flow.trigger, ...flow.nodes].find(node => node.id === connection.source);
  const port = connection.sourceHandle ?? 'out';
  if (!source) return false;
  const usedPorts = flow.edges
    .filter(edge => edge.from === connection.source && typeof edge.port === 'string')
    .map(edge => edge.port);
  const allowed = source.type === 'for_each'
    ? [...new Set([...getOutputPortsForNode(source, usedPorts), 'done', 'out'])].filter(entry => entry !== 'item' || !hasInlineLoopBody(source))
    : getOutputPortsForNode(source, usedPorts);
  return allowed.includes(port) && !flow.edges.some(edge => edge.from === connection.source && edge.port === port && edge.to === connection.target);
}

export interface PendingNodeSource {
  nodeId: string;
  port: string;
  ports?: readonly string[];
  target?: string;
}

function readErrorStrategy(node: StudioNode): unknown {
  return node.onError && typeof node.onError === 'object' ? (node.onError as { strategy?: unknown }).strategy : undefined;
}

export function hasInlineLoopBody(node: StudioNode): boolean {
  return node.type === 'for_each' && node.body !== undefined && node.body !== null;
}

export function listContextualNextPorts(node: StudioNode, ports: readonly string[]): string[] {
  if (hasInlineLoopBody(node)) return ports.filter(port => port !== 'error' && port !== 'item');
  if (node.type !== 'stop_and_error') return ports.filter(port => port !== 'error');
  const strategy = readErrorStrategy(node);
  if (strategy === 'continue') return ['out'];
  if (strategy === 'route') return ports.includes('error') ? ['error'] : [];
  return [];
}

export function listOpenOutputPorts(flow: StudioFlow, nodeId: string, ports: readonly string[]): string[] {
  const used = new Set(flow.edges.filter(edge => edge.from === nodeId).map(edge => edge.port));
  const node = [flow.trigger, ...flow.nodes].find(entry => entry.id === nodeId);
  const candidates = node ? listContextualNextPorts(node, ports) : ports.filter(port => port !== 'error');
  return candidates.filter(port => !used.has(port));
}

const MAX_LAYOUT_COORDINATE = 1_000_000;
const SNAP = 8;
const MAX_COLLISION_STEPS = 64;
const MAX_COLLISION_COLUMNS = 16;

function clampLayoutCoordinate(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return roundCoordinate(Math.min(MAX_LAYOUT_COORDINATE, Math.max(-MAX_LAYOUT_COORDINATE, value)));
}

export interface LayoutBox {
  x: number;
  y: number;
  width?: number;
  height?: number;
}

function boxesCollide(x: number, y: number, size: { width: number; height: number }, box: LayoutBox): boolean {
  const width = box.width ?? NODE_WIDTH;
  const height = box.height ?? DEFAULT_NODE_HEIGHT;
  return (
    x < box.x + width + HORIZONTAL_GAP &&
    x + size.width + HORIZONTAL_GAP > box.x &&
    y < box.y + height + VERTICAL_GAP &&
    y + size.height + VERTICAL_GAP > box.y
  );
}

export function resolveNonOverlappingPosition(
  start: { x: number; y: number },
  taken: readonly LayoutBox[],
  size: { width: number; height: number } = { width: NODE_WIDTH, height: DEFAULT_NODE_HEIGHT },
): { x: number; y: number } {
  const initialX = clampLayoutCoordinate(start.x);
  const initialY = clampLayoutCoordinate(start.y);
  const horizontalStep = size.width + HORIZONTAL_GAP;
  let fallback = { x: initialX, y: initialY };
  for (let column = 0; column < MAX_COLLISION_COLUMNS; column++) {
    const x = clampLayoutCoordinate(initialX + column * horizontalStep);
    let y = initialY;
    for (let step = 0; step <= MAX_COLLISION_STEPS; step++) {
      const colliding = taken.filter(box => boxesCollide(x, y, size, box));
      if (!colliding.length) return { x, y };
      if (step === MAX_COLLISION_STEPS) break;
      const nextY = clampLayoutCoordinate(
        Math.max(...colliding.map(box => box.y + (box.height ?? DEFAULT_NODE_HEIGHT) + VERTICAL_GAP)),
      );
      if (nextY <= y) break;
      y = nextY;
    }
    if (column === 0) fallback = { x, y };
  }
  return fallback;
}

function spliceEdges(flow: StudioFlow, node: StudioNode, source: PendingNodeSource): StudioEdge[] | null {
  const target = source.target;
  if (!target || !flow.nodes.some(entry => entry.id === target)) return null;
  const ports = new Set(source.ports?.length ? source.ports : [source.port]);
  const replaced = flow.edges.filter(edge => edge.from === source.nodeId && edge.to === target && ports.has(edge.port));
  if (!replaced.length) return null;
  const firstExit = listStepExits(node, [])[0];
  if (!firstExit || node.type === 'stop_and_error') return null;
  const edges: StudioEdge[] = [];
  for (const edge of flow.edges) {
    if (replaced.includes(edge)) edges.push({ ...structuredClone(edge), to: node.id });
    else edges.push(edge);
  }
  edges.push({ from: node.id, port: firstExit, to: target });
  return edges;
}

function findClearSpot(positions: GraphPositions, start: { x: number; y: number }, direction: FlowDirection, skipId: string, firstLane = 0): { x: number; y: number } {
  const lane = DIRECTION_METRICS[direction].lane;
  const others = Object.entries(positions).filter(([id]) => id !== skipId).map(([, pos]) => stepObstacles(pos, direction));
  const fits = (candidate: { x: number; y: number }) => {
    const mine = stepObstacles(candidate, direction);
    return !others.some(rects => rects.some(rect => mine.some(own => rectsOverlap(own, rect, 16))));
  };
  const alongValue = stepAlong(direction, start);
  const crossValue = stepCross(direction, start);
  for (let k = firstLane; k <= 64; k++) {
    const candidate = pointAt(direction, alongValue, crossValue + k * lane);
    const rounded = { x: clampLayoutCoordinate(candidate.x), y: clampLayoutCoordinate(candidate.y) };
    if (fits(rounded)) return rounded;
  }
  return { x: clampLayoutCoordinate(start.x), y: clampLayoutCoordinate(start.y) };
}

function collidesWith(position: { x: number; y: number }, others: readonly { x: number; y: number }[], direction: FlowDirection): boolean {
  const mine = stepObstacles(position, direction);
  return others.some(other => stepObstacles(other, direction).some(rect => mine.some(own => rectsOverlap(own, rect, 16))));
}

const MAX_SPLICE_PUSH = 4096;

function spliceBetween(flow: StudioFlow, positions: GraphPositions, fromId: string, targetId: string, newId: string, direction: FlowDirection): GraphPositions {
  const index = indexFlow(flow);
  const origin = positions[fromId]!;
  const target = positions[targetId]!;
  const earliest = stepAlong(direction, origin) + STEP_SIZE + stepGapAfter(index.byId.get(fromId)!, index, direction);
  const room = STEP_SIZE + stepGapAfter(index.byId.get(newId)!, index, direction);
  const slack = stepAlong(direction, target) - (earliest + room);
  const shift = Math.max(0, -slack);
  const alongNew = earliest + Math.max(0, Math.floor(slack / 2));
  const upstream = ancestorsOf(flow, newId);
  const moving = [...descendantsOf(flow, targetId)].filter(id => !upstream.has(id) && positions[id]);
  const movingSet = new Set(moving);
  const fixed = Object.entries(positions).filter(([id]) => id !== newId && !movingSet.has(id)).map(([, position]) => position);
  const pushed = (extra: number) => Object.fromEntries(moving.map(id => {
    const moved = pointAt(direction, stepAlong(direction, positions[id]!) + extra, stepCross(direction, positions[id]!));
    return [id, { x: clampLayoutCoordinate(moved.x), y: clampLayoutCoordinate(moved.y) }];
  }));
  let extra = shift;
  let moved = pushed(extra);
  while (extra > 0 && extra < shift + MAX_SPLICE_PUSH && Object.values(moved).some(position => collidesWith(position, fixed, direction))) {
    extra += SNAP;
    moved = pushed(extra);
  }
  const result: GraphPositions = Object.assign(Object.create(null), positions, moved);
  const desired = pointAt(direction, alongNew, stepCross(direction, target));
  result[newId] = findClearSpot(result, { x: clampLayoutCoordinate(desired.x), y: clampLayoutCoordinate(desired.y) }, direction, newId);
  return result;
}

function placeAfter(flow: StudioFlow, positions: GraphPositions, fromId: string, port: string, newId: string, direction: FlowDirection): { x: number; y: number } {
  const origin = positions[fromId]!;
  const index = indexFlow(flow);
  const fromNode = index.byId.get(fromId)!;
  const alongValue = stepAlong(direction, origin) + STEP_SIZE + stepGapAfter(fromNode, index, direction);
  const first = (index.exits.get(fromId) ?? [])[0] === port;
  return findClearSpot(positions, pointAt(direction, alongValue, stepCross(direction, origin)), direction, newId, first ? 0 : 1);
}

export function insertNodeIntoFlow(
  flow: StudioFlow,
  node: StudioNode,
  options: { source?: PendingNodeSource; position?: { x: number; y: number }; direction?: FlowDirection } = {},
): { flow: StudioFlow; connected: boolean } {
  const withNode: StudioFlow = { ...flow, nodes: [...flow.nodes, node] };
  const source = options.source;
  const splicedEdges = source ? spliceEdges(flow, node, source) : null;
  const connected =
    splicedEdges !== null ||
    (source !== undefined &&
      source.target === undefined &&
      isValidPortConnection({ source: source.nodeId, sourceHandle: source.port, target: node.id, targetHandle: null }, withNode));
  if (!connected && !options.position) return { flow: withNode, connected: false };
  const direction = options.direction ?? resolveFlowDirection(flow);
  const edges = splicedEdges ?? (connected && source ? [...flow.edges, { from: source.nodeId, port: source.port, to: node.id }] : flow.edges);
  const next: StudioFlow = { ...withNode, edges };
  let positions: GraphPositions;
  if (options.position) {
    positions = Object.assign(Object.create(null), computeAutoLayout(flow, { direction }));
    positions[node.id] = { x: roundCoordinate(options.position.x), y: roundCoordinate(options.position.y) };
  } else if (positionsMatchLayout(flow, direction)) {
    positions = Object.assign(Object.create(null), layoutFlow(next, direction));
  } else {
    positions = Object.assign(Object.create(null), computeAutoLayout(flow, { direction }));
    const target = splicedEdges && source?.target ? positions[source.target] : undefined;
    const origin = source ? positions[source.nodeId] : undefined;
    if (source && target && origin && stepAlong(direction, target) > stepAlong(direction, origin)) {
      positions = spliceBetween(next, positions, source.nodeId, source.target!, node.id, direction);
    } else if (source && origin) {
      positions[node.id] = placeAfter(next, positions, source.nodeId, source.port, node.id, direction);
    }
  }
  return {
    flow: withFlowDirection({ ...next, ui: { ...(flow.ui ?? {}), positions } }, direction),
    connected,
  };
}
