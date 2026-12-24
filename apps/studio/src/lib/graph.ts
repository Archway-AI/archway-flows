import type { Connection, Edge, Node } from '@xyflow/react';
import type { StudioEdge, StudioFlow, StudioNode, StudioStickyNote } from './types';

export type StudioGraphNode = Node<{ node: StudioNode; definition: StudioNode; kind: 'trigger' | 'node' | 'note'; isTrigger?: boolean; ports: string[]; note?: StudioStickyNote }, 'flow' | 'note'>;
export type StudioGraphEdge = Edge<{ definition?: StudioEdge }>;
export function getOutputPortsForNode(node: StudioNode, usedPorts: readonly string[] = []): string[] {
  let ports: string[];
  switch (node.type) {
    case 'branch': ports = ['true', 'false']; break;
    case 'approval': ports = ['approved', 'rejected', 'expired']; break;
    case 'hold_until': ports = ['matched', 'timeout']; break;
    case 'switch': ports = [...(Array.isArray(node.cases) ? node.cases.flatMap((entry: unknown) => {
      if (typeof entry === 'string') return [entry];
      if (!entry || typeof entry !== 'object') return [];
      const rec = entry as { port?: unknown; name?: unknown };
      if (typeof rec.port === 'string') return [rec.port];
      if (typeof rec.name === 'string') return [rec.name];
      return [];
    }) : []), 'default']; break;
    case 'parallel': {
      if (Array.isArray(node.branches)) {
        ports = node.branches.flatMap((branch: unknown) => {
          if (typeof branch === 'string') return [branch];
          if (branch && typeof branch === 'object' && !Array.isArray(branch)) {
            const rec = branch as { name?: unknown; port?: unknown };
            if (typeof rec.name === 'string') return [rec.name];
            if (typeof rec.port === 'string') return [rec.port];
          }
          return [];
        });
      } else {
        const implicitBranchPorts = usedPorts.filter(
          port => typeof port === 'string' && port.startsWith('branch_') && port.length > 'branch_'.length,
        );
        ports = implicitBranchPorts.length > 0 ? implicitBranchPorts : ['out'];
      }
      break;
    }
    case 'for_each': {
      ports = ['item', 'done', 'after_loop'];
      if (usedPorts.includes('out')) ports.push('out');
      break;
    }
    default: ports = ['out'];
  }
  if (node.onError && typeof node.onError === 'object' && (node.onError as { strategy?: unknown }).strategy === 'route') ports.push('error');
  return [...new Set(ports)];
}

export type GraphPositions = Record<string, { x: number; y: number }>;
export function roundCoordinate(value: number): number {
  const rounded = Math.round(value);
  return Object.is(rounded, -0) ? 0 : rounded;
}

export const STEP_ICON_SIZE = 72;
export const STEP_LABEL_GAP = 10;
export const STEP_LABEL_WIDTH = 164;
export const STEP_LABEL_HEIGHT = 54;
export const STEP_FOOTPRINT_WIDTH = Math.max(STEP_ICON_SIZE, STEP_LABEL_WIDTH);
export const STEP_FOOTPRINT_HEIGHT = STEP_ICON_SIZE + STEP_LABEL_GAP + STEP_LABEL_HEIGHT;
export const LAYER_SPACING_X = 240;
export const ROW_GAP_Y = 40;
const NODE_WIDTH = STEP_FOOTPRINT_WIDTH;
const DEFAULT_NODE_HEIGHT = STEP_FOOTPRINT_HEIGHT;
const HORIZONTAL_GAP = 32;
const VERTICAL_GAP = ROW_GAP_Y;
export const estimateNodeHeight = (_node: StudioNode) => STEP_FOOTPRINT_HEIGHT;
const nodeHeight = estimateNodeHeight;
function assignLayersWithCycleFallback(
  all: readonly StudioNode[],
  incoming: Map<string, string[]>,
  outgoing: Map<string, string[]>,
): Map<string, number> {
  const indegree = new Map(all.map(node => [node.id, incoming.get(node.id)!.length]));
  const layer = new Map(all.map(node => [node.id, 0]));
  const queue = all.filter(node => indegree.get(node.id) === 0).map(node => node.id).sort();
  while (queue.length) {
    const id = queue.shift()!;
    for (const target of outgoing.get(id)!) {
      layer.set(target, Math.max(layer.get(target)!, layer.get(id)! + 1));
      indegree.set(target, indegree.get(target)! - 1);
      if (indegree.get(target) === 0) { queue.push(target); queue.sort(); }
    }
  }
  for (const node of all) {
    if ((indegree.get(node.id) ?? 0) > 0) layer.set(node.id, 0);
  }
  return layer;
}

export function computeAutoLayout(flow: StudioFlow, options: { forceLayout?: boolean } = {}): GraphPositions {
  const all = [flow.trigger, ...flow.nodes];
  const byId = new Map(all.map(node => [node.id, node]));
  const incoming = new Map(all.map(node => [node.id, [] as string[]]));
  const outgoing = new Map(all.map(node => [node.id, [] as string[]]));
  for (const edge of flow.edges) if (byId.has(edge.from) && byId.has(edge.to) && edge.from !== edge.to) {
    outgoing.get(edge.from)!.push(edge.to); incoming.get(edge.to)!.push(edge.from);
  }
  const layer = assignLayersWithCycleFallback(all, incoming, outgoing);
  const layers = new Map<number, string[]>();
  for (const node of all) { const n = layer.get(node.id)!; layers.set(n, [...(layers.get(n) ?? []), node.id]); }
  const levels = [...layers.keys()].sort((a, b) => a - b);
  for (const ids of layers.values()) ids.sort();
  for (let pass = 0; pass < 4; pass++) {
    const forward = pass % 2 === 0;
    for (const level of forward ? levels : [...levels].reverse()) {
      const ids = layers.get(level)!;
      const neighborLayers = [...layers.values()];
      const order = new Map<string, number>();
      for (const row of neighborLayers) row.forEach((id, index) => order.set(id, index));
      const score = (id: string) => { const peers = (forward ? incoming : outgoing).get(id)!.filter(x => order.has(x)); return peers.length ? peers.reduce((sum, x) => sum + order.get(x)!, 0) / peers.length : Number.POSITIVE_INFINITY; };
      ids.sort((a, b) => score(a) - score(b) || a.localeCompare(b));
    }
  }
  const result: GraphPositions = Object.create(null);
  const occupied: { x: number; y: number; width: number; height: number }[] = [];
  const saved = options.forceLayout || !isPlainUiRecord(flow.ui?.positions) ? {} : flow.ui.positions;
  for (const node of all) {
    const pos = Object.hasOwn(saved, node.id) ? saved[node.id] : undefined;
    if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) { result[node.id] = { ...pos }; occupied.push({ ...pos, width: NODE_WIDTH, height: nodeHeight(node) }); }
  }
  const savedIds = new Set(Object.keys(result));
  for (const level of levels) {
    let cursor = 0;
    for (const id of layers.get(level)!) {
      const node = byId.get(id)!;
      if (result[id]) continue;
      const placedPredecessors = incoming.get(id)!.filter(from => result[from] && (savedIds.has(from) || layer.get(from)! < level));
      const savedPredecessors = placedPredecessors.filter(from => savedIds.has(from));
      const x = Math.max(level * LAYER_SPACING_X, ...placedPredecessors.map(from => result[from]!.x + LAYER_SPACING_X));
      const anchorY = savedPredecessors.length ? result[savedPredecessors[0]!]!.y : undefined;
      let y = anchorY ?? cursor;
      const height = nodeHeight(node);
      const blocks = (box: { x: number; y: number; width: number; height: number }) => x < box.x + box.width + HORIZONTAL_GAP && x + NODE_WIDTH + HORIZONTAL_GAP > box.x && y < box.y + box.height + VERTICAL_GAP && y + height + VERTICAL_GAP > box.y;
      while (occupied.some(blocks)) {
        y = Math.max(...occupied.filter(blocks).map(box => box.y + box.height + VERTICAL_GAP));
      }
      result[id] = { x, y }; occupied.push({ x, y, width: NODE_WIDTH, height });
      if (anchorY === undefined) cursor = y + height + VERTICAL_GAP;
    }
  }
  return result;
}
const FORBIDDEN_UI_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const isPlainUiRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateStudioUiMetadata(ui: unknown): string | null {
  if (ui === undefined) return null;
  if (!isPlainUiRecord(ui)) return 'Flow ui metadata must be an object.';
  if (ui.positions !== undefined) {
    if (!isPlainUiRecord(ui.positions)) return 'Flow ui.positions must be an object.';
    for (const [key, entry] of Object.entries(ui.positions)) {
      if (FORBIDDEN_UI_KEYS.has(key)) return 'Flow ui.positions contains a forbidden key.';
      if (
        !isPlainUiRecord(entry) ||
        typeof entry.x !== 'number' ||
        typeof entry.y !== 'number' ||
        !Number.isFinite(entry.x) ||
        !Number.isFinite(entry.y)
      ) {
        return `Flow ui.positions["${key}"] must have finite numeric x and y coordinates.`;
      }
    }
  }
  if (ui.notes !== undefined) {
    if (!Array.isArray(ui.notes)) return 'Flow ui.notes must be an array.';
    if (ui.notes.length > 200) return 'Flow ui.notes cannot exceed 200 notes.';
    const seenNoteIds = new Set<string>();
    for (let i = 0; i < ui.notes.length; i++) {
      const note = ui.notes[i];
      if (!isPlainUiRecord(note)) return `Flow ui.notes[${i}] must be an object.`;
      if (typeof note.id !== 'string' || !note.id.trim() || FORBIDDEN_UI_KEYS.has(note.id)) {
        return `Flow ui.notes[${i}].id must be a non-empty string.`;
      }
      if (seenNoteIds.has(note.id)) {
        return `Flow ui.notes contains duplicate note id "${note.id}".`;
      }
      seenNoteIds.add(note.id);
      if (note.text !== undefined && typeof note.text !== 'string') {
        return `Flow ui.notes[${i}].text must be a string.`;
      }
      for (const coord of ['x', 'y', 'width', 'height'] as const) {
        if (note[coord] !== undefined && (typeof note[coord] !== 'number' || !Number.isFinite(note[coord]))) {
          return `Flow ui.notes[${i}].${coord} must be a finite number.`;
        }
      }
      if (note.color !== undefined && typeof note.color !== 'string') {
        return `Flow ui.notes[${i}].color must be a string.`;
      }
    }
  }
  return null;
}

export function flowToReactFlow(flow: StudioFlow, options: { forceLayout?: boolean } = {}): { nodes: StudioGraphNode[]; edges: StudioGraphEdge[] } {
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
  const edges: StudioGraphEdge[] = flow.edges.map((edge, index) => ({ id: `edge:${index}:${edge.from}:${edge.port}:${edge.to}`, source: edge.from, sourceHandle: edge.port, target: edge.to, data: { definition: structuredClone(edge) } }));
  return { nodes, edges };
}
export function applyAutoLayoutToFlow(flow: StudioFlow): StudioFlow {
  const positions = computeAutoLayout(flow, { forceLayout: true });
  return { ...structuredClone(flow), ui: { ...(flow.ui ? structuredClone(flow.ui) : {}), positions } };
}
export function reactFlowToFlow(nodes: StudioGraphNode[], edges: StudioGraphEdge[], baseFlow: StudioFlow, options: { persistPositions?: boolean } = {}): StudioFlow {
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
    for (const node of nodes) if (node.data.kind !== 'note') positions[node.id] = { x: roundCoordinate(node.position.x), y: roundCoordinate(node.position.y) };
    flow.ui = { ...flow.ui, positions };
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

export function insertNodeIntoFlow(
  flow: StudioFlow,
  node: StudioNode,
  options: { source?: PendingNodeSource; position?: { x: number; y: number } } = {},
): { flow: StudioFlow; connected: boolean } {
  const withNode: StudioFlow = { ...flow, nodes: [...flow.nodes, node] };
  const source = options.source;
  const connected =
    source !== undefined &&
    isValidPortConnection({ source: source.nodeId, sourceHandle: source.port, target: node.id, targetHandle: null }, withNode);
  if (!connected && !options.position) return { flow: withNode, connected: false };
  const positions: GraphPositions = Object.assign(Object.create(null), computeAutoLayout(flow));
  let target = options.position ? { x: roundCoordinate(options.position.x), y: roundCoordinate(options.position.y) } : undefined;
  if (!target && source && positions[source.nodeId]) {
    const origin = positions[source.nodeId]!;
    const heights = new Map([flow.trigger, ...flow.nodes].map(entry => [entry.id, estimateNodeHeight(entry)]));
    const boxes = Object.entries(positions).map(([id, pos]) => ({ ...pos, width: NODE_WIDTH, height: heights.get(id) ?? DEFAULT_NODE_HEIGHT }));
    target = resolveNonOverlappingPosition({ x: origin.x + LAYER_SPACING_X, y: origin.y }, boxes, { width: NODE_WIDTH, height: estimateNodeHeight(node) });
  }
  if (target) positions[node.id] = target;
  return {
    flow: {
      ...withNode,
      ...(connected && source ? { edges: [...flow.edges, { from: source.nodeId, port: source.port, to: node.id }] } : {}),
      ui: { ...(flow.ui ?? {}), positions },
    },
    connected,
  };
}
