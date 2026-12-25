import type { StudioFlow } from './types';

type Span = readonly [number, number];

const HOUR = 3600;
const DAY = 86400;

type Node = Record<string, unknown>;

const WAITING_TYPES: ReadonlySet<string> = new Set(['wait', 'hold_until', 'approval', 'subflow']);

function runModeOf(node: Node): unknown {
  return node.runMode;
}

function isSkipped(node: Node): boolean {
  return runModeOf(node) === 'draft' && node.type !== 'branch' && node.type !== 'switch';
}

function isAskFirst(node: Node): boolean {
  return runModeOf(node) === 'manual';
}

function bodyNodes(node: Node): Node[] {
  const body = node.body;
  const list = Array.isArray(body)
    ? body
    : typeof body === 'object' && body !== null && Array.isArray((body as Node).nodes)
      ? ((body as Node).nodes as unknown[])
      : [];
  return list.filter((entry): entry is Node => typeof entry === 'object' && entry !== null);
}

function holdsWaiting(node: Node): boolean {
  if (isAskFirst(node)) return true;
  if (WAITING_TYPES.has(String(node.type)) && !isSkipped(node)) return true;
  return node.type === 'for_each' && bodyNodes(node).some(holdsWaiting);
}

function contribution(node: Node): Span | null {
  if (isAskFirst(node)) return null;
  if (isSkipped(node)) return [0, 0];
  if (node.type === 'wait') {
    const seconds = node.durationSec;
    return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? [seconds, seconds] : null;
  }
  if (node.type === 'hold_until') {
    const seconds = node.timeoutSec === undefined ? DAY : node.timeoutSec;
    return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? [0, seconds] : null;
  }
  if (node.type === 'approval' || node.type === 'subflow') return null;
  return [0, 0];
}

function hasFixedLongWait(flow: StudioFlow): boolean {
  return flow.nodes.some(
    node =>
      node.type === 'wait' &&
      !isSkipped(node as Node) &&
      !isAskFirst(node as Node) &&
      typeof node.durationSec === 'number' &&
      node.durationSec >= HOUR,
  );
}

function waitsAllInputs(node: Node): boolean {
  if (node.type !== 'merge') return false;
  const mode = node.mode ?? node.strategy ?? node.mergeStrategy ?? 'wait_all_reachable';
  return mode === 'wait_all_reachable' || mode === 'join_by_key';
}

function reachableFrom(starts: readonly string[], successors: ReadonlyMap<string, readonly string[]>): Set<string> {
  const seen = new Set<string>();
  const queue = [...starts];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of successors.get(id) ?? []) queue.push(next);
  }
  return seen;
}

export function computeElapsedSpans(flow: StudioFlow): Map<string, Span | null> {
  const successors = new Map<string, string[]>();
  const incoming = new Map<string, { from: string; port: string }[]>();
  const portTargets = new Map<string, Set<string>>();
  const portSuccessors = new Map<string, string[]>();
  for (const edge of flow.edges) {
    const list = successors.get(edge.from) ?? [];
    list.push(edge.to);
    successors.set(edge.from, list);
    const inputs = incoming.get(edge.to) ?? [];
    inputs.push({ from: edge.from, port: edge.port });
    incoming.set(edge.to, inputs);
    const key = `${edge.from}\u0000${edge.port}`;
    const targets = portTargets.get(key) ?? new Set<string>();
    targets.add(edge.to);
    portTargets.set(key, targets);
    const onPort = portSuccessors.get(key) ?? [];
    onPort.push(edge.to);
    portSuccessors.set(key, onPort);
  }
  const byId = new Map(flow.nodes.map(node => [node.id, node as Node]));
  const rootId = flow.trigger.id;
  const state = new Map<string, 'open' | 'done'>();
  const order: string[] = [];
  const backEdges = new Set<string>();
  const stack: { id: string; next: number }[] = [{ id: rootId, next: 0 }];
  state.set(rootId, 'open');
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    const targets = successors.get(frame.id) ?? [];
    if (frame.next >= targets.length) {
      state.set(frame.id, 'done');
      order.push(frame.id);
      stack.pop();
      continue;
    }
    const target = targets[frame.next++]!;
    if (!byId.has(target)) continue;
    const seen = state.get(target);
    if (seen === 'open') {
      backEdges.add(`${frame.id}\u0000${target}`);
    } else if (seen === undefined) {
      state.set(target, 'open');
      stack.push({ id: target, next: 0 });
    }
  }
  order.reverse();
  const loopHoldsWaiting = new Map<string, boolean>();
  for (const node of flow.nodes) {
    if (node.type !== 'for_each') continue;
    const itemStarts = portSuccessors.get(`${node.id}\u0000item`) ?? [];
    const viaItems = [...reachableFrom(itemStarts, successors)].some(id => {
      const inner = byId.get(id);
      return inner !== undefined && holdsWaiting(inner);
    });
    loopHoldsWaiting.set(node.id, holdsWaiting(node as Node) || viaItems);
  }
  const afterOf = new Map<string, Span | null>();
  const result = new Map<string, Span | null>();
  const edgeSpan = (from: string, port: string): Span | null => {
    const after = afterOf.get(from);
    if (!after) return null;
    if ((portTargets.get(`${from}\u0000${port}`)?.size ?? 0) > 1) return null;
    if (loopHoldsWaiting.get(from) === true && port !== 'item') return null;
    return after;
  };
  for (const id of order) {
    let arrival: Span | null;
    if (id === rootId) {
      arrival = [0, 0];
    } else {
      const inputs = (incoming.get(id) ?? []).filter(
        input => byId.has(input.from) || input.from === rootId,
      ).filter(input => !backEdges.has(`${input.from}\u0000${id}`));
      const spans = inputs.map(input => edgeSpan(input.from, input.port));
      if (spans.length === 0 || spans.some(span => span === null)) {
        arrival = null;
      } else {
        const known = spans as Span[];
        arrival = waitsAllInputs(byId.get(id) ?? {})
          ? [Math.max(...known.map(span => span[0])), Math.max(...known.map(span => span[1]))]
          : [Math.min(...known.map(span => span[0])), Math.max(...known.map(span => span[1]))];
        const node = byId.get(id);
        if (node && node.type === 'merge' && !waitsAllInputs(node)) arrival = null;
      }
    }
    let after: Span | null = null;
    if (arrival) {
      const own = id === rootId ? ([0, 0] as Span) : contribution(byId.get(id) ?? {});
      after = own ? [arrival[0] + own[0], arrival[1] + own[1]] : null;
    }
    afterOf.set(id, after);
    if (id !== rootId) result.set(id, after);
  }
  return result;
}

function hourLabel(hours: number): string {
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

export function formatElapsedSpan(span: Span): string {
  const [low, high] = span;
  const lowDay = Math.floor(low / DAY);
  const highDay = Math.floor(high / DAY);
  const lowHours = Math.floor(low / HOUR);
  const highHours = Math.floor(high / HOUR);
  if (high < DAY) {
    if (high < HOUR) return 'Under 1 hour from the start';
    if (lowHours === highHours) return `${hourLabel(highHours)} from the start`;
    if (low === 0) return `Up to ${hourLabel(highHours)} from the start`;
    return `${lowHours} to ${hourLabel(highHours)} from the start`;
  }
  if (low >= DAY) {
    if (lowDay === highDay) return `Day ${highDay} from the start`;
    return `Day ${lowDay} to ${highDay} from the start`;
  }
  if (low === 0) return `Up to Day ${highDay} from the start`;
  return `${hourLabel(lowHours)} to Day ${highDay} from the start`;
}

export function computeElapsedLabels(flow: StudioFlow): Map<string, string> {
  const labels = new Map<string, string>();
  if (!hasFixedLongWait(flow)) return labels;
  const spans = computeElapsedSpans(flow);
  for (const node of flow.nodes) {
    if (node.type !== 'wait' && node.type !== 'hold_until') continue;
    if (isSkipped(node as Node)) continue;
    const span = spans.get(node.id);
    if (span) labels.set(node.id, formatElapsedSpan(span));
  }
  return labels;
}
