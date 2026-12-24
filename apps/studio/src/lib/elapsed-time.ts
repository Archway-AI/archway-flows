import type { StudioFlow } from './types';

type Span = readonly [number, number];

const HOUR = 3600;
const DAY = 86400;

function contribution(node: Record<string, unknown>): Span | null {
  if (node.type === 'wait') {
    const seconds = node.durationSec;
    return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? [seconds, seconds] : null;
  }
  if (node.type === 'hold_until') {
    const seconds = node.timeoutSec === undefined ? DAY : node.timeoutSec;
    return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? [0, seconds] : null;
  }
  if (node.type === 'approval') return null;
  return [0, 0];
}

function hasFixedLongWait(flow: StudioFlow): boolean {
  return flow.nodes.some(
    node => node.type === 'wait' && typeof node.durationSec === 'number' && node.durationSec >= HOUR,
  );
}

export function computeElapsedSpans(flow: StudioFlow): Map<string, Span | null> {
  const successors = new Map<string, string[]>();
  for (const edge of flow.edges) {
    const list = successors.get(edge.from) ?? [];
    list.push(edge.to);
    successors.set(edge.from, list);
  }
  const byId = new Map(flow.nodes.map(node => [node.id, node as Record<string, unknown>]));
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
  const arrivals = new Map<string, Span | null | undefined>();
  arrivals.set(rootId, [0, 0]);
  const result = new Map<string, Span | null>();
  for (const id of order) {
    const arrival = arrivals.get(id);
    let after: Span | null = null;
    if (arrival) {
      const own = id === rootId ? ([0, 0] as Span) : contribution(byId.get(id) ?? {});
      after = own ? [arrival[0] + own[0], arrival[1] + own[1]] : null;
    }
    if (id !== rootId) result.set(id, after);
    for (const target of successors.get(id) ?? []) {
      if (!byId.has(target) || backEdges.has(`${id}\u0000${target}`)) continue;
      const known = arrivals.get(target);
      if (after === null || known === null) {
        arrivals.set(target, null);
      } else if (known === undefined) {
        arrivals.set(target, after);
      } else {
        arrivals.set(target, [Math.min(known[0], after[0]), Math.max(known[1], after[1])]);
      }
    }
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
    return `${lowHours} to ${hourLabel(highHours)} from the start`;
  }
  if (low >= DAY) {
    if (lowDay === highDay) return `Day ${highDay} from the start`;
    return `Day ${lowDay} to ${highDay} from the start`;
  }
  return `${hourLabel(lowHours)} to Day ${highDay} from the start`;
}

export function computeElapsedLabels(flow: StudioFlow): Map<string, string> {
  const labels = new Map<string, string>();
  if (!hasFixedLongWait(flow)) return labels;
  const spans = computeElapsedSpans(flow);
  for (const node of flow.nodes) {
    if (node.type !== 'wait' && node.type !== 'hold_until') continue;
    const span = spans.get(node.id);
    if (span) labels.set(node.id, formatElapsedSpan(span));
  }
  return labels;
}
