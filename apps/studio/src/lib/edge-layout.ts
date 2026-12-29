import type { StudioEdge, StudioFlow, StudioNode } from './types';

export type FlowDirection = 'right' | 'down';

export interface FlowPoint {
  x: number;
  y: number;
}

export interface FlowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DirectionMetrics {
  readonly lane: number;
  readonly plainGap: number;
  readonly split: number;
}

export const DEFAULT_FLOW_DIRECTION: FlowDirection = 'down';
export const FLOW_DIRECTION_STORAGE_KEY = 'archway-flows.direction';
export const DIRECTION_METRICS: Readonly<Record<FlowDirection, DirectionMetrics>> = {
  right: { lane: 184, plainGap: 98, split: 48 },
  down: { lane: 304, plainGap: 48, split: 24 },
};

export const STEP_SIZE = 72;
export const STEP_HALF = STEP_SIZE / 2;
export const WORDS_GAP_RIGHT = 10;
export const WORDS_WIDTH_RIGHT = 150;
export const WORDS_HEIGHT_RIGHT = 2 * 19 + 16 + 16;
export const WORDS_GAP_DOWN = 12;
export const WORDS_WIDTH_DOWN = 190;
export const LABEL_HEIGHT = 22;
export const LABEL_TURN_GAP = 10;
export const PLUS_SIZE = 24;
export const PLUS_HIT_SIZE = 32;
export const CORNER_RADIUS = 8;
export const LINE_WIDTH = 1.25;
export const AROUND_CLEARANCE = 16;
export const END_MARK_REACH = 92;
export const SNAP_GRID: [number, number] = [8, 8];

export function normalizeFlowDirection(value: unknown): FlowDirection {
  return value === 'right' ? 'right' : DEFAULT_FLOW_DIRECTION;
}

export function hasSavedPositions(flow: StudioFlow): boolean {
  const positions = flow.ui?.positions;
  return Boolean(positions && typeof positions === 'object' && !Array.isArray(positions) && Object.keys(positions).length > 0);
}

export function resolveFlowDirection(flow: StudioFlow): FlowDirection {
  return normalizeFlowDirection(flow.ui?.direction);
}

// Legacy layouts have coordinates but no direction. Vote by connected pairs so
// a distant branch or disconnected note cannot outweigh the rest of the flow.
export function canvasDirection(flow: StudioFlow): FlowDirection {
  const positions = flow.ui?.positions;
  if (!positions || flow.ui?.direction != null) return resolveFlowDirection(flow);
  let balance = 0;
  for (const { from, to } of flow.edges) {
    const a = positions[from];
    const b = positions[to];
    if (!a || !b) continue;
    const horizontal = Math.abs(b.x - a.x);
    const vertical = Math.abs(b.y - a.y);
    if (horizontal > vertical) balance++;
    if (vertical > horizontal) balance--;
  }
  return balance > 0 ? 'right' : 'down';
}

export function readPreferredFlowDirection(): FlowDirection {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_FLOW_DIRECTION;
    return normalizeFlowDirection(window.localStorage.getItem(FLOW_DIRECTION_STORAGE_KEY));
  } catch {
    return DEFAULT_FLOW_DIRECTION;
  }
}

export function writePreferredFlowDirection(direction: FlowDirection): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(FLOW_DIRECTION_STORAGE_KEY, direction);
  } catch {
    return;
  }
}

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

const EXIT_ORDER: Readonly<Record<string, readonly string[]>> = {
  branch: ['true', 'false'],
  approval: ['approved', 'rejected', 'expired'],
  hold_until: ['matched', 'timeout'],
  for_each: ['done', 'after_loop', 'out', 'item'],
};

const BUILT_IN_EXIT_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  branch: { true: 'Yes', false: 'No' },
  approval: { approved: 'Approved', rejected: 'Declined', expired: 'No answer' },
  hold_until: { matched: 'It happened', timeout: 'Time ran out' },
  switch: { default: 'Anything else' },
  for_each: { done: 'When all are done', after_loop: 'When all are done', item: 'Each item' },
};

function hasRouteOnError(node: StudioNode): boolean {
  return Boolean(node.onError && typeof node.onError === 'object' && (node.onError as { strategy?: unknown }).strategy === 'route');
}

function isInlineLoop(node: StudioNode): boolean {
  return node.type === 'for_each' && node.body !== undefined && node.body !== null;
}

export function listStepExits(node: StudioNode, usedPorts: readonly string[] = []): string[] {
  let ports = getOutputPortsForNode(node, usedPorts);
  if (node.type === 'for_each') {
    ports = ports.filter(port => (port === 'item' && (!isInlineLoop(node) || usedPorts.includes('item'))) || usedPorts.includes(port) || port === 'error');
    if (!ports.some(port => port !== 'item' && port !== 'error')) ports.unshift('done');
  }
  const order = EXIT_ORDER[node.type];
  if (order) {
    const rank = (port: string) => {
      const index = order.indexOf(port);
      return index < 0 ? order.length : index;
    };
    ports = [...ports].sort((a, b) => rank(a) - rank(b));
  }
  return [...ports.filter(port => port !== 'error'), ...ports.filter(port => port === 'error')];
}

interface ExitLabelPart {
  readonly text: string;
  readonly builtIn: boolean;
}

function describeExitPart(node: StudioNode, port: string): ExitLabelPart | null {
  if (port === 'out') return null;
  if (port === 'error' && hasRouteOnError(node)) return { text: 'If it fails', builtIn: true };
  const builtIn = BUILT_IN_EXIT_LABELS[node.type]?.[port];
  if (builtIn) return { text: builtIn, builtIn: true };
  return { text: port, builtIn: false };
}

export function describeExitPort(node: StudioNode, port: string): string {
  return describeExitPart(node, port)?.text ?? '';
}

export function joinExitLabels(node: StudioNode, ports: readonly string[]): string {
  const parts = ports.flatMap(port => {
    const part = describeExitPart(node, port);
    return part ? [part] : [];
  });
  const seen = new Set<string>();
  const unique = parts.filter(part => {
    const key = part.text.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique
    .map((part, index) => (index > 0 && part.builtIn ? part.text.charAt(0).toLowerCase() + part.text.slice(1) : part.text))
    .join(' or ');
}

export function measureLabelWidth(text: string): number {
  return Math.ceil(text.length * 6.4 + 20);
}

export function stepIconRect(position: FlowPoint): FlowRect {
  return { x: position.x, y: position.y, width: STEP_SIZE, height: STEP_SIZE };
}

export function stepWordsRect(position: FlowPoint, direction: FlowDirection): FlowRect {
  if (direction === 'down') {
    return { x: position.x + STEP_SIZE + WORDS_GAP_DOWN, y: position.y, width: WORDS_WIDTH_DOWN, height: STEP_SIZE };
  }
  return {
    x: position.x + STEP_HALF - WORDS_WIDTH_RIGHT / 2,
    y: position.y + STEP_SIZE + WORDS_GAP_RIGHT,
    width: WORDS_WIDTH_RIGHT,
    height: WORDS_HEIGHT_RIGHT,
  };
}

export function stepObstacles(position: FlowPoint, direction: FlowDirection): FlowRect[] {
  return [stepIconRect(position), stepWordsRect(position, direction)];
}

export function rectsOverlap(a: FlowRect, b: FlowRect, margin = 0): boolean {
  return a.x < b.x + b.width + margin && b.x < a.x + a.width + margin && a.y < b.y + b.height + margin && b.y < a.y + a.height + margin;
}

export function segmentRect(a: FlowPoint, b: FlowPoint): FlowRect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}

export function segmentHitsRect(a: FlowPoint, b: FlowPoint, rect: FlowRect): boolean {
  const s = segmentRect(a, b);
  return s.x < rect.x + rect.width && s.x + s.width > rect.x && s.y < rect.y + rect.height && s.y + s.height > rect.y;
}

const along = (direction: FlowDirection, point: FlowPoint) => (direction === 'right' ? point.x : point.y);
const toPoint = (direction: FlowDirection, a: number, c: number): FlowPoint => (direction === 'right' ? { x: a, y: c } : { x: c, y: a });

interface StepAxes {
  readonly a: number;
  readonly c: number;
  readonly reachAfter: number;
  readonly reachBefore: number;
}

function stepAxes(position: FlowPoint, direction: FlowDirection): StepAxes {
  if (direction === 'right') {
    return { a: position.x, c: position.y + STEP_HALF, reachAfter: STEP_HALF + WORDS_GAP_RIGHT + WORDS_HEIGHT_RIGHT, reachBefore: STEP_HALF };
  }
  return { a: position.y, c: position.x + STEP_HALF, reachAfter: STEP_HALF + WORDS_GAP_DOWN + WORDS_WIDTH_DOWN, reachBefore: STEP_HALF };
}

export interface FlowIndex {
  readonly all: readonly StudioNode[];
  readonly byId: ReadonlyMap<string, StudioNode>;
  readonly outgoing: ReadonlyMap<string, readonly StudioEdge[]>;
  readonly incoming: ReadonlyMap<string, readonly StudioEdge[]>;
  readonly exits: ReadonlyMap<string, readonly string[]>;
  readonly layers: ReadonlyMap<string, number>;
}

function portOf(edge: StudioEdge): string {
  return typeof edge.port === 'string' ? edge.port : 'out';
}

export function assignFlowLayers(
  all: readonly StudioNode[],
  outgoing: ReadonlyMap<string, readonly StudioEdge[]>,
  incoming: ReadonlyMap<string, readonly StudioEdge[]>,
): Map<string, number> {
  const state = new Map<string, 'open' | 'done'>();
  const back = new Set<StudioEdge>();
  const visit = (root: string) => {
    if (state.has(root)) return;
    const stack: { id: string; index: number }[] = [{ id: root, index: 0 }];
    state.set(root, 'open');
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const edges = outgoing.get(top.id) ?? [];
      if (top.index >= edges.length) {
        state.set(top.id, 'done');
        stack.pop();
        continue;
      }
      const edge = edges[top.index++]!;
      const seen = state.get(edge.to);
      if (seen === 'open') back.add(edge);
      else if (!seen) {
        state.set(edge.to, 'open');
        stack.push({ id: edge.to, index: 0 });
      }
    }
  };
  for (const node of all) if (!(incoming.get(node.id) ?? []).length) visit(node.id);
  for (const node of all) visit(node.id);
  const indegree = new Map(all.map(node => [node.id, (incoming.get(node.id) ?? []).filter(edge => !back.has(edge)).length]));
  const layer = new Map(all.map(node => [node.id, 0]));
  const queue = all.filter(node => indegree.get(node.id) === 0).map(node => node.id);
  while (queue.length) {
    const id = queue.shift()!;
    for (const edge of outgoing.get(id) ?? []) {
      if (back.has(edge)) continue;
      layer.set(edge.to, Math.max(layer.get(edge.to)!, layer.get(id)! + 1));
      indegree.set(edge.to, indegree.get(edge.to)! - 1);
      if (indegree.get(edge.to) === 0) queue.push(edge.to);
    }
  }
  return layer;
}

export function indexFlow(flow: StudioFlow): FlowIndex {
  const all = [flow.trigger, ...flow.nodes];
  const byId = new Map(all.map(node => [node.id, node]));
  const outgoing = new Map(all.map(node => [node.id, [] as StudioEdge[]]));
  const incoming = new Map(all.map(node => [node.id, [] as StudioEdge[]]));
  for (const edge of flow.edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to) || edge.from === edge.to) continue;
    outgoing.get(edge.from)!.push(edge);
    incoming.get(edge.to)!.push(edge);
  }
  const exits = new Map(all.map(node => [node.id, listStepExits(node, outgoing.get(node.id)!.map(portOf))]));
  return { all, byId, outgoing, incoming, exits, layers: assignFlowLayers(all, outgoing, incoming) };
}

function isEndStep(node: StudioNode, index: FlowIndex): boolean {
  if (node.id === index.all[0]?.id) return false;
  if (node.type === 'stop_and_error') return true;
  return node.type === 'noop' && !(index.outgoing.get(node.id) ?? []).length;
}

function openablePorts(node: StudioNode, index: FlowIndex): Set<string> {
  const exits = index.exits.get(node.id) ?? [];
  if (node.type === 'stop_and_error') {
    const strategy = node.onError && typeof node.onError === 'object' ? (node.onError as { strategy?: unknown }).strategy : undefined;
    if (strategy === 'continue') return new Set(exits.filter(port => port === 'out'));
    if (strategy === 'route') return new Set(exits.filter(port => port === 'error'));
    return new Set();
  }
  if (isEndStep(node, index)) return new Set();
  return new Set(exits);
}

export interface ExitGroup {
  readonly key: string;
  readonly from: string;
  readonly to?: string;
  readonly ports: readonly string[];
  readonly label: string;
  readonly danger: boolean;
  readonly first: boolean;
}

export function collectExitGroups(node: StudioNode, index: FlowIndex): ExitGroup[] {
  const exits = index.exits.get(node.id) ?? [];
  const edges = index.outgoing.get(node.id) ?? [];
  const openable = openablePorts(node, index);
  const groups = new Map<string, { to?: string; ports: string[]; first: boolean }>();
  for (const [order, port] of exits.entries()) {
    const targets = edges.filter(edge => portOf(edge) === port).map(edge => edge.to);
    if (!targets.length) {
      if (!openable.has(port)) continue;
      groups.set(`open:${port}`, { ports: [port], first: order === 0 });
      continue;
    }
    for (const to of targets) {
      const existing = groups.get(to);
      if (existing) existing.ports.push(port);
      else groups.set(to, { to, ports: [port], first: order === 0 });
    }
  }
  for (const edge of edges) {
    if (exits.includes(portOf(edge)) || groups.has(edge.to)) continue;
    groups.set(edge.to, { to: edge.to, ports: [portOf(edge)], first: false });
  }
  return [...groups.entries()].map(([key, group]) => ({
    key,
    from: node.id,
    ...(group.to ? { to: group.to } : {}),
    ports: group.ports,
    label: joinExitLabels(node, group.ports),
    danger: group.ports.every(port => port === 'error') && hasRouteOnError(node),
    first: group.first,
  }));
}

function labeledGap(direction: FlowDirection, longestLabel: number): number {
  const { split } = DIRECTION_METRICS[direction];
  return direction === 'right'
    ? split + LABEL_TURN_GAP + longestLabel + LABEL_TURN_GAP + PLUS_SIZE + LABEL_TURN_GAP
    : split + LABEL_TURN_GAP + LABEL_HEIGHT + LABEL_TURN_GAP + PLUS_SIZE + LABEL_TURN_GAP;
}

export function stepGapAfter(node: StudioNode, index: FlowIndex, direction: FlowDirection): number {
  let longest = 0;
  for (const group of collectExitGroups(node, index)) {
    if (group.label) longest = Math.max(longest, direction === 'right' ? measureLabelWidth(group.label) : LABEL_HEIGHT);
  }
  return longest ? labeledGap(direction, longest) : DIRECTION_METRICS[direction].plainGap;
}

function assignLanes(index: FlowIndex): Map<string, number> {
  const lane = new Map<string, number>();
  const cells = new Set<string>();
  const key = (c: number, r: number) => `${c}:${r}`;
  const layerOf = (id: string) => index.layers.get(id) ?? 0;
  const edgesOn = (id: string, port: string) => (index.outgoing.get(id) ?? []).filter(edge => portOf(edge) === port);
  const exitsOf = (id: string) => index.exits.get(id) ?? [];
  const openSides = (id: string) => {
    const node = index.byId.get(id)!;
    const openable = openablePorts(node, index);
    return exitsOf(id).slice(1).filter(port => openable.has(port) && !edgesOn(id, port).length);
  };
  const chain = (start: string) => {
    const list: string[] = [];
    let current: string | undefined = start;
    while (current && !lane.has(current) && !list.includes(current)) {
      list.push(current);
      const first: string | undefined = exitsOf(current)[0];
      current = first ? edgesOn(current, first)[0]?.to : undefined;
    }
    return list;
  };
  const place = (start: string, from: string | null) => {
    const list = chain(start);
    if (!list.length) return;
    const rows = list.map(layerOf);
    const rStart = from ? Math.min(layerOf(from), ...rows) : Math.min(...rows);
    const rEnd = Math.max(...rows, from ? layerOf(from) : rows[0]!);
    const fits = (c: number) => {
      for (let r = rStart; r <= rEnd; r++) if (cells.has(key(c, r))) return false;
      return !list.some(id => openSides(id).length && cells.has(key(c + 1, layerOf(id))));
    };
    let c = from ? lane.get(from)! + 1 : 0;
    if (from && openSides(from).length) c++;
    while (!fits(c)) c++;
    for (const id of list) lane.set(id, c);
    for (let r = rStart; r <= rEnd; r++) cells.add(key(c, r));
    if (from) for (let k = lane.get(from)! + 1; k < c; k++) cells.add(key(k, layerOf(from)));
    for (const id of list) if (openSides(id).length) cells.add(key(c + 1, layerOf(id)));
    for (const id of [...list].reverse()) {
      const exits = exitsOf(id);
      for (const port of exits.slice(1)) for (const edge of edgesOn(id, port)) place(edge.to, id);
      for (const edge of index.outgoing.get(id) ?? []) if (!exits.includes(portOf(edge))) place(edge.to, id);
      if (exits[0]) for (const edge of edgesOn(id, exits[0])) place(edge.to, id);
    }
  };
  for (const node of index.all) if (!lane.has(node.id) && !(index.incoming.get(node.id) ?? []).length) place(node.id, null);
  for (const node of index.all) if (!lane.has(node.id)) place(node.id, null);
  return lane;
}

const LAYOUT_PASSES = 6;

export function layoutFlow(flow: StudioFlow, direction: FlowDirection): Record<string, FlowPoint> {
  const index = indexFlow(flow);
  const lanes = assignLanes(index);
  const metrics = DIRECTION_METRICS[direction];
  const maxLayer = Math.max(0, ...index.layers.values());
  const gaps: number[] = [];
  for (let l = 0; l <= maxLayer; l++) {
    const members = index.all.filter(node => index.layers.get(node.id) === l);
    gaps[l] = Math.max(metrics.plainGap, ...members.map(node => stepGapAfter(node, index, direction)));
  }
  const place = () => {
    const at: number[] = [0];
    for (let l = 1; l <= maxLayer; l++) at[l] = at[l - 1]! + STEP_SIZE + gaps[l - 1]!;
    const positions: Record<string, FlowPoint> = Object.create(null);
    for (const node of index.all) {
      const a = at[index.layers.get(node.id) ?? 0]!;
      const c = (lanes.get(node.id) ?? 0) * metrics.lane;
      positions[node.id] = direction === 'right' ? { x: a, y: c } : { x: c, y: a };
    }
    return positions;
  };
  let best = place();
  let bestBlocked = blockedLabelLayers(flow, index, best, direction);
  for (let pass = 0; pass < LAYOUT_PASSES && bestBlocked.size; pass++) {
    for (const layer of bestBlocked) gaps[layer] = gaps[layer]! + metrics.split;
    const positions = place();
    const blocked = blockedLabelLayers(flow, index, positions, direction);
    if (blocked.size < bestBlocked.size) {
      best = positions;
      bestBlocked = blocked;
    }
  }
  return best;
}

function blockedLabelLayers(flow: StudioFlow, index: FlowIndex, positions: Record<string, FlowPoint>, direction: FlowDirection): Set<number> {
  const layers = new Set<number>();
  for (const line of computeFlowGeometry(flow, positions, direction).lines) {
    if (line.labelBlocked) layers.add(index.layers.get(line.from) ?? 0);
  }
  return layers;
}

export interface FlowLine {
  readonly id: string;
  readonly from: string;
  readonly to?: string;
  readonly ports: readonly string[];
  readonly label: string;
  readonly danger: boolean;
  readonly open: boolean;
  readonly points: readonly FlowPoint[];
  readonly labelWidth: number;
  labelAt?: FlowPoint;
  labelShared?: boolean;
  labelBlocked?: boolean;
  plusAt?: FlowPoint;
  endAt?: FlowPoint;
}

export interface FlowGeometry {
  readonly direction: FlowDirection;
  readonly lines: FlowLine[];
  readonly obstacles: ReadonlyMap<string, readonly FlowRect[]>;
  readonly focusOrder: readonly FocusEntry[];
}

export type FocusEntry = { readonly kind: 'step'; readonly id: string } | { readonly kind: 'plus'; readonly id: string };

function countCollisions(points: readonly FlowPoint[], obstacles: ReadonlyMap<string, readonly FlowRect[]>): number {
  let hits = 0;
  for (let i = 1; i < points.length; i++) {
    for (const rects of obstacles.values()) for (const rect of rects) if (segmentHitsRect(points[i - 1]!, points[i]!, rect)) hits++;
  }
  return hits;
}

function simplify(points: readonly FlowPoint[]): FlowPoint[] {
  const out: FlowPoint[] = [];
  for (const point of points) {
    const last = out[out.length - 1];
    if (last && last.x === point.x && last.y === point.y) continue;
    out.push(point);
    while (out.length >= 3) {
      const [p, q, r] = out.slice(-3) as [FlowPoint, FlowPoint, FlowPoint];
      if ((p.x === q.x && q.x === r.x) || (p.y === q.y && q.y === r.y)) out.splice(out.length - 2, 1);
      else break;
    }
  }
  return out;
}

function routeConnected(
  from: StepAxes,
  to: StepAxes,
  next: boolean,
  direction: FlowDirection,
  obstacles: ReadonlyMap<string, readonly FlowRect[]>,
): FlowPoint[] {
  const { split } = DIRECTION_METRICS[direction];
  const s0 = from.a + STEP_SIZE;
  const turn = s0 + split;
  const inset = direction === 'right' ? (WORDS_WIDTH_RIGHT - STEP_SIZE) / 2 + LABEL_TURN_GAP : Math.min(split, 20);
  const P = (a: number, c: number) => toPoint(direction, a, c);
  const straight = [P(s0, from.c), P(to.a, to.c)];
  const side = [P(s0, from.c), P(turn, from.c), P(turn, to.c), P(to.a, to.c)];
  const around = (crossAt: number) => [P(s0, from.c), P(turn, from.c), P(turn, crossAt), P(to.a - inset, crossAt), P(to.a - inset, to.c), P(to.a, to.c)];
  const after = around(to.c + to.reachAfter + AROUND_CLEARANCE);
  const before = around(to.c - to.reachBefore - AROUND_CLEARANCE);
  const ahead = to.a >= turn + 8;
  const candidates: FlowPoint[][] = [];
  if (to.c === from.c && next && to.a > s0) candidates.push(straight);
  if (ahead && (to.c > from.c || next)) candidates.push(side);
  candidates.push(after, before);
  if (ahead && !candidates.includes(side)) candidates.push(side);
  if (to.c === from.c && to.a > s0 && !candidates.includes(straight)) candidates.push(straight);
  const lower = to.c > from.c ? from : to;
  const upper = to.c > from.c ? to : from;
  const gapStart = lower.c + lower.reachAfter;
  const gapEnd = upper.c - upper.reachBefore;
  if (gapEnd - gapStart >= 2 * AROUND_CLEARANCE) candidates.push(around((gapStart + gapEnd) / 2));
  const exitZone = segmentRect(P(to.a + STEP_SIZE, to.c - 2), P(to.a + STEP_SIZE + split + PLUS_SIZE, to.c + 2));
  let best = candidates[0]!;
  let bestHits = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const hits = countCollisions(candidate, obstacles) + (candidate.some((point, i) => i > 0 && segmentHitsRect(candidate[i - 1]!, point, exitZone)) ? 1 : 0);
    if (hits === 0) return simplify(candidate);
    if (hits < bestHits) {
      best = candidate;
      bestHits = hits;
    }
  }
  return simplify(best);
}

function openExitLength(direction: FlowDirection, label: string): number {
  const { split } = DIRECTION_METRICS[direction];
  if (!label) return split;
  return direction === 'right'
    ? split + LABEL_TURN_GAP + measureLabelWidth(label) + LABEL_TURN_GAP
    : split + LABEL_TURN_GAP + LABEL_HEIGHT + LABEL_TURN_GAP;
}

export function openEndRect(direction: FlowDirection, end: FlowPoint): FlowRect {
  if (direction === 'right') return { x: end.x, y: end.y - 13, width: END_MARK_REACH, height: 26 };
  return { x: end.x - END_MARK_REACH / 2, y: end.y, width: END_MARK_REACH, height: PLUS_SIZE + 4 };
}

function segmentsTouch(a: FlowPoint, b: FlowPoint, c: FlowPoint, d: FlowPoint): boolean {
  const r = segmentRect(a, b);
  const t = segmentRect(c, d);
  return r.x <= t.x + t.width && t.x <= r.x + r.width && r.y <= t.y + t.height && t.y <= r.y + r.height;
}

function pastTurn(points: readonly FlowPoint[], direction: FlowDirection, turn: number): FlowPoint[] {
  const out: FlowPoint[] = [];
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1]!;
    const q = points[i]!;
    if (along(direction, q) <= turn) continue;
    const start = along(direction, p) > turn ? p : toPoint(direction, turn + 1, direction === 'right' ? q.y : q.x);
    if (!out.length) out.push(start);
    out.push(q);
  }
  return out;
}

function crossesLines(points: readonly FlowPoint[], endBox: FlowRect, lines: readonly FlowLine[], from: string, direction: FlowDirection, turn: number, siblings: boolean): boolean {
  const ownPart = pastTurn(points, direction, turn);
  return lines.some(line => {
    const sibling = line.from === from;
    if (sibling !== siblings) return false;
    const mine = sibling ? ownPart : points;
    for (let j = 1; j < line.points.length; j++) {
      const c = line.points[j - 1]!;
      const d = line.points[j]!;
      if (segmentHitsRect(c, d, endBox)) return true;
      for (let i = 1; i < mine.length; i++) if (segmentsTouch(mine[i - 1]!, mine[i]!, c, d)) return true;
    }
    return false;
  });
}

export function openExitLane(line: Pick<FlowLine, 'points'>, fromCross: number, direction: FlowDirection): number {
  const end = line.points[line.points.length - 1]!;
  return Math.round(((direction === 'right' ? end.y : end.x) - fromCross) / DIRECTION_METRICS[direction].lane);
}

function routeOpen(
  from: StepAxes,
  group: ExitGroup,
  direction: FlowDirection,
  obstacles: ReadonlyMap<string, readonly FlowRect[]>,
  reserved: FlowRect[],
  lines: readonly FlowLine[],
  minLane: number,
): { points: FlowPoint[]; end: FlowPoint; lane: number; crossing: boolean } {
  const { split, lane } = DIRECTION_METRICS[direction];
  const s0 = from.a + STEP_SIZE;
  const length = openExitLength(direction, group.label);
  const P = (a: number, c: number) => toPoint(direction, a, c);
  const attempt = (c: number) => {
    const points = c === from.c ? [P(s0, from.c), P(s0 + length, c)] : [P(s0, from.c), P(s0 + split, from.c), P(s0 + split, c), P(s0 + length, c)];
    const end = P(s0 + length, c);
    const endBox = openEndRect(direction, end);
    const blocked =
      countCollisions(points, obstacles) > 0 ||
      [...obstacles.values()].some(rects => rects.some(rect => rectsOverlap(endBox, rect))) ||
      reserved.some(rect => rectsOverlap(endBox, rect, 4)) ||
      crossesLines(points, endBox, lines, group.from, direction, s0 + split, true);
    const crossing = crossesLines(points, endBox, lines, group.from, direction, s0 + split, false);
    return { points: simplify(points), end, endBox, blocked, crossing };
  };
  const lanes = group.first ? [0] : [];
  for (let k = Math.max(1, minLane); k <= minLane + 40; k++) lanes.push(k);
  const tried = lanes.map(k => ({ ...attempt(from.c + k * lane), lane: k }));
  const chosen = tried.find(result => !result.blocked && !result.crossing) ?? tried.find(result => !result.blocked) ?? tried[0]!;
  reserved.push(chosen.endBox);
  return { points: chosen.points, end: chosen.end, lane: chosen.lane, crossing: chosen.crossing };
}

function stubRects(points: readonly FlowPoint[], end: FlowPoint, direction: FlowDirection): FlowRect[] {
  const rects: FlowRect[] = [];
  const first = points.length > 2 ? 1 : 0;
  for (let i = first + 1; i < points.length; i++) {
    const rect = segmentRect(points[i - 1]!, points[i]!);
    rects.push({ x: rect.x - 2, y: rect.y - 2, width: rect.width + 4, height: rect.height + 4 });
  }
  rects.push(openEndRect(direction, end));
  return rects;
}

function lineTouchesRects(points: readonly FlowPoint[], rects: readonly FlowRect[]): boolean {
  for (let i = 1; i < points.length; i++) {
    const segment = segmentRect(points[i - 1]!, points[i]!);
    if (rects.some(rect => segment.x <= rect.x + rect.width && rect.x <= segment.x + segment.width && segment.y <= rect.y + rect.height && rect.y <= segment.y + segment.height)) return true;
  }
  return false;
}

interface Piece {
  readonly p: FlowPoint;
  readonly q: FlowPoint;
  readonly rect: FlowRect;
  lead?: number;
}

function boxAt(center: FlowPoint, width: number, height: number): FlowRect {
  return { x: center.x - width / 2, y: center.y - height / 2, width, height };
}

function spotsOn(piece: Piece, width: number, height: number, mode: 'start' | 'end' | 'mid'): FlowPoint[] {
  const horizontal = piece.p.y === piece.q.y;
  const length = Math.hypot(piece.q.x - piece.p.x, piece.q.y - piece.p.y);
  const half = (horizontal ? width : height) / 2;
  if (length < half * 2 + 8) return [];
  const dx = (piece.q.x - piece.p.x) / length;
  const dy = (piece.q.y - piece.p.y) / length;
  const from = half + (mode === 'start' ? piece.lead ?? LABEL_TURN_GAP : 6);
  const to = length - half - (mode === 'end' ? LABEL_TURN_GAP : 6);
  const steps: number[] = [];
  for (let k = from; k <= to; k += 6) steps.push(k);
  if (mode === 'end') {
    steps.push(to);
    steps.sort((a, b) => b - a);
  }
  if (mode === 'mid') {
    steps.push(length / 2);
    steps.sort((a, b) => Math.abs(a - length / 2) - Math.abs(b - length / 2));
  }
  return steps.map(k => ({ x: piece.p.x + dx * k, y: piece.p.y + dy * k }));
}

export function placeLabelsAndPluses(lines: FlowLine[], obstacles: ReadonlyMap<string, readonly FlowRect[]>, direction: FlowDirection): void {
  const { split } = DIRECTION_METRICS[direction];
  const rects = [...obstacles.values()].flat();
  const pieces: Piece[][] = lines.map(line => line.points.slice(1).map((q, i) => ({ p: line.points[i]!, q, rect: segmentRect(line.points[i]!, q) })));
  const taken: FlowRect[] = [];
  const tight = new Set<number>();
  const twins = (i: number, j: number) => Boolean(lines[i]!.label) && lines[i]!.label === lines[j]!.label && lines[i]!.to !== undefined && lines[i]!.to === lines[j]!.to;
  const free = (i: number, box: FlowRect, allowTwins: boolean) =>
    !rects.some(rect => rectsOverlap(box, rect, 2)) &&
    !taken.some(rect => rectsOverlap(box, rect, 4)) &&
    !pieces.some((own, j) => j !== i && !(allowTwins && twins(i, j)) && own.some(piece => rectsOverlap(box, piece.rect, 3)));
  const labelOrder = [...lines.keys()].sort((a, b) => Number(lines[b]!.open) - Number(lines[a]!.open) || a - b);
  labelOrder.forEach(i => {
    const line = lines[i]!;
    if (!line.label) return;
    const own = pieces[i]!;
    if (own.length === 1) own[0]!.lead = split + LABEL_TURN_GAP;
    const width = line.labelWidth;
    for (const piece of [...own].reverse()) {
      for (const spot of spotsOn(piece, width, LABEL_HEIGHT, 'start')) {
        const box = boxAt(spot, width, LABEL_HEIGHT);
        if (free(i, box, false)) {
          line.labelAt = spot;
          taken.push(box);
          return;
        }
      }
    }
    const placedTwin = lines.findIndex((other, j) => j !== i && other.labelAt && !tight.has(j) && twins(i, j));
    if (placedTwin < 0) {
      for (const piece of [...own].reverse()) {
        for (const spot of spotsOn(piece, width, LABEL_HEIGHT, 'start')) {
          const box = boxAt(spot, width, LABEL_HEIGHT);
          if (free(i, box, true)) {
            line.labelAt = spot;
            taken.push(box);
            return;
          }
        }
      }
    }
    if (lines.some((other, j) => j !== i && other.labelAt && twins(i, j))) {
      line.labelShared = true;
      return;
    }
    for (const piece of [...own].reverse()) {
      for (const spot of spotsOn(piece, width, LABEL_HEIGHT, 'start')) {
        const box = boxAt(spot, width, LABEL_HEIGHT);
        if (!rects.some(rect => rectsOverlap(box, rect, 2)) && !taken.some(rect => rectsOverlap(box, rect, 4))) {
          line.labelAt = spot;
          line.labelBlocked = true;
          taken.push(box);
          tight.add(i);
          return;
        }
      }
    }
    const last = own[own.length - 1]!;
    line.labelAt = spotsOn(last, 40, LABEL_HEIGHT, 'start')[0] ?? { ...last.p };
    line.labelBlocked = true;
    tight.add(i);
  });
  lines.forEach((line, i) => {
    const own = pieces[i]!;
    if (line.open) {
      const end = line.points[line.points.length - 1]!;
      const center = direction === 'right' ? { x: end.x + PLUS_SIZE / 2, y: end.y } : { x: end.x, y: end.y + PLUS_SIZE / 2 };
      line.plusAt = center;
      line.endAt = end;
      taken.push(boxAt(center, PLUS_SIZE, PLUS_SIZE));
      return;
    }
    const order: [Piece, 'mid' | 'end'][] = line.label
      ? [...own].reverse().map((piece, k) => [piece, k ? 'mid' : 'end'])
      : [...own].sort((a, b) => b.rect.width + b.rect.height - a.rect.width - a.rect.height).map(piece => [piece, 'mid']);
    for (const [piece, mode] of order) {
      for (const spot of spotsOn(piece, PLUS_SIZE, PLUS_SIZE, mode)) {
        const box = boxAt(spot, PLUS_SIZE, PLUS_SIZE);
        if (free(i, box, false)) {
          line.plusAt = spot;
          taken.push(box);
          return;
        }
      }
    }
  });
}

function buildFocusOrder(index: FlowIndex, lines: readonly FlowLine[], positions: Readonly<Record<string, FlowPoint>>, direction: FlowDirection): FocusEntry[] {
  const order: FocusEntry[] = [];
  const visited = new Set<string>();
  const linesFrom = new Map<string, FlowLine[]>();
  for (const line of lines) linesFrom.set(line.from, [...(linesFrom.get(line.from) ?? []), line]);
  const visit = (start: string) => {
    const stack = [start];
    while (stack.length) {
      const id = stack.pop()!;
      if (visited.has(id) || !positions[id]) continue;
      visited.add(id);
      order.push({ kind: 'step', id });
      const own = linesFrom.get(id) ?? [];
      for (const line of own) if (line.plusAt) order.push({ kind: 'plus', id: line.id });
      for (const line of [...own].reverse()) if (line.to && !visited.has(line.to)) stack.push(line.to);
    }
  };
  visit(index.all[0]!.id);
  const rest = index.all
    .filter(node => !visited.has(node.id) && positions[node.id])
    .sort((a, b) => along(direction, positions[a.id]!) - along(direction, positions[b.id]!) || a.id.localeCompare(b.id));
  for (const node of rest) visit(node.id);
  return order;
}

export function computeFlowGeometry(flow: StudioFlow, positions: Readonly<Record<string, FlowPoint>>, direction: FlowDirection): FlowGeometry {
  const index = indexFlow(flow);
  const obstacles = new Map<string, FlowRect[]>();
  for (const node of index.all) {
    const position = positions[node.id];
    if (position) obstacles.set(node.id, stepObstacles(position, direction));
  }
  const lines: FlowLine[] = [];
  const reserved: FlowRect[] = [];
  const openGroups: [StepAxes, ExitGroup][] = [];
  const routes = new Map<FlowLine, { from: StepAxes; to: StepAxes; next: boolean }>();
  for (const node of index.all) {
    const position = positions[node.id];
    if (!position) continue;
    const from = stepAxes(position, direction);
    for (const group of collectExitGroups(node, index)) {
      if (!group.to) {
        openGroups.push([from, group]);
        continue;
      }
      const target = positions[group.to];
      if (!target) continue;
      const to = stepAxes(target, direction);
      const next = (index.layers.get(group.to) ?? 0) === (index.layers.get(node.id) ?? 0) + 1;
      const line: FlowLine = {
        id: `${node.id}>${group.to}`,
        from: node.id,
        to: group.to,
        ports: group.ports,
        label: group.label,
        danger: group.danger,
        open: false,
        points: routeConnected(from, to, next, direction, obstacles),
        labelWidth: measureLabelWidth(group.label),
      };
      lines.push(line);
      routes.set(line, { from, to, next });
    }
  }
  const lastOpenLane = new Map<string, number>();
  const stubs: { from: string; rects: FlowRect[] }[] = [];
  for (const [from, group] of openGroups) {
    const route = routeOpen(from, group, direction, obstacles, reserved, lines, (lastOpenLane.get(group.from) ?? 0) + 1);
    lastOpenLane.set(group.from, route.lane);
    lines.push({
      id: `${group.from}>open:${group.ports.join('+')}`,
      from: group.from,
      ports: group.ports,
      label: group.label,
      danger: group.danger,
      open: true,
      points: route.points,
      labelWidth: measureLabelWidth(group.label),
      endAt: route.end,
    });
    if (route.crossing) stubs.push({ from: group.from, rects: stubRects(route.points, route.end, direction) });
  }
  if (stubs.length) {
    lines.forEach((line, i) => {
      const route = routes.get(line);
      if (!route) return;
      const foreign = stubs.filter(stub => stub.from !== line.from);
      const blockers = foreign.flatMap(stub => stub.rects);
      if (!lineTouchesRects(line.points, blockers)) return;
      const avoid = new Map<string, readonly FlowRect[]>(obstacles);
      foreign.forEach((stub, k) => avoid.set(`stub:${k}`, stub.rects));
      const points = routeConnected(route.from, route.to, route.next, direction, avoid);
      if (countCollisions(points, obstacles) === 0 && !lineTouchesRects(points, blockers)) lines[i] = { ...line, points };
    });
  }
  const placementObstacles = new Map<string, FlowRect[]>(obstacles);
  reserved.forEach((rect, i) => placementObstacles.set(`open:${i}`, [rect]));
  placeLabelsAndPluses(lines, placementObstacles, direction);
  return { direction, lines, obstacles, focusOrder: buildFocusOrder(index, lines, positions, direction) };
}

export const END_WORDS_HEIGHT = 16;

export function openEndWordsRect(direction: FlowDirection, end: FlowPoint): FlowRect {
  if (direction === 'right') return { x: end.x, y: end.y - END_WORDS_HEIGHT / 2, width: END_MARK_REACH, height: END_WORDS_HEIGHT };
  return { x: end.x - 4, y: end.y + 4, width: END_MARK_REACH, height: END_WORDS_HEIGHT };
}

export function unionRects(rects: readonly FlowRect[]): FlowRect | null {
  if (!rects.length) return null;
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const rect of rects) {
    left = Math.min(left, rect.x);
    top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.width);
    bottom = Math.max(bottom, rect.y + rect.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function flowContentRects(geometry: FlowGeometry, positions: Readonly<Record<string, FlowPoint>>): FlowRect[] {
  const rects: FlowRect[] = [];
  for (const position of Object.values(positions)) rects.push(...stepObstacles(position, geometry.direction));
  for (const line of geometry.lines) {
    for (const point of line.points) rects.push({ x: point.x, y: point.y, width: 0, height: 0 });
    if (line.labelAt && line.label) rects.push(boxAt(line.labelAt, line.labelWidth, LABEL_HEIGHT));
    if (line.plusAt) rects.push(boxAt(line.plusAt, PLUS_HIT_SIZE, PLUS_HIT_SIZE));
    if (line.open && line.endAt) rects.push(openEndRect(geometry.direction, line.endAt), openEndWordsRect(geometry.direction, line.endAt));
  }
  return rects;
}

export function computeFitBounds(geometry: FlowGeometry, positions: Readonly<Record<string, FlowPoint>>, extra: readonly FlowRect[] = []): FlowRect | null {
  return unionRects([...flowContentRects(geometry, positions), ...extra]);
}

export function buildRoundedPath(points: readonly FlowPoint[], radius = CORNER_RADIUS): string {
  if (!points.length) return '';
  const fmt = (value: number) => String(Math.round(value * 100) / 100);
  let d = `M ${fmt(points[0]!.x)} ${fmt(points[0]!.y)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1]!;
    const corner = points[i]!;
    const next = points[i + 1]!;
    const inLength = Math.hypot(corner.x - prev.x, corner.y - prev.y);
    const outLength = Math.hypot(next.x - corner.x, next.y - corner.y);
    const r = Math.min(radius, inLength / 2, outLength / 2);
    if (r <= 0) {
      d += ` L ${fmt(corner.x)} ${fmt(corner.y)}`;
      continue;
    }
    const startX = corner.x - ((corner.x - prev.x) / inLength) * r;
    const startY = corner.y - ((corner.y - prev.y) / inLength) * r;
    const endX = corner.x + ((next.x - corner.x) / outLength) * r;
    const endY = corner.y + ((next.y - corner.y) / outLength) * r;
    d += ` L ${fmt(startX)} ${fmt(startY)} Q ${fmt(corner.x)} ${fmt(corner.y)} ${fmt(endX)} ${fmt(endY)}`;
  }
  const last = points[points.length - 1]!;
  if (points.length > 1) d += ` L ${fmt(last.x)} ${fmt(last.y)}`;
  return d;
}

export function descendantsOf(flow: StudioFlow, start: string, stopAt: ReadonlySet<string> = new Set()): Set<string> {
  const result = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const id = stack.pop()!;
    if (result.has(id) || stopAt.has(id)) continue;
    result.add(id);
    for (const edge of flow.edges) if (edge.from === id) stack.push(edge.to);
  }
  return result;
}

export function ancestorsOf(flow: StudioFlow, start: string): Set<string> {
  const result = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const id = stack.pop()!;
    if (result.has(id)) continue;
    result.add(id);
    for (const edge of flow.edges) if (edge.to === id) stack.push(edge.from);
  }
  return result;
}

export function positionsMatchLayout(flow: StudioFlow, direction: FlowDirection): boolean {
  const saved = flow.ui?.positions;
  if (!saved || typeof saved !== 'object' || !Object.keys(saved).length) return true;
  const layout = layoutFlow(flow, direction);
  return [flow.trigger, ...flow.nodes].every(node => {
    const position = Object.hasOwn(saved, node.id) ? saved[node.id] : undefined;
    const expected = layout[node.id]!;
    return Boolean(position) && position!.x === expected.x && position!.y === expected.y;
  });
}

export function stepAlong(direction: FlowDirection, position: FlowPoint): number {
  return along(direction, position);
}

export function stepCross(direction: FlowDirection, position: FlowPoint): number {
  return direction === 'right' ? position.y : position.x;
}

export function pointAt(direction: FlowDirection, alongValue: number, crossValue: number): FlowPoint {
  return toPoint(direction, alongValue, crossValue);
}
