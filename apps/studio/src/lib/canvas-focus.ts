import type { FocusEntry } from './edge-layout';
import type { StudioFlow } from './types';

export type TabIntent = 'forward' | 'backward' | null;

export type CanvasTabMove =
  | { readonly kind: 'focus'; readonly entry: FocusEntry }
  | { readonly kind: 'leave'; readonly backwards: boolean };

export const NOTE_ID_PREFIX = '__note__:';

export function sameFocusEntry(a: FocusEntry, b: FocusEntry): boolean {
  return a.kind === b.kind && a.id === b.id;
}

export function buildCanvasFocusOrder(flowOrder: readonly FocusEntry[], nodeIds: readonly string[]): FocusEntry[] {
  const notes = nodeIds.filter(id => id.startsWith(NOTE_ID_PREFIX)).map(id => ({ kind: 'step', id }) as const);
  return [...flowOrder, ...notes];
}

export function resolveCanvasEntry(order: readonly FocusEntry[], backwards: boolean, exists: (entry: FocusEntry) => boolean): FocusEntry | null {
  const candidates = backwards ? [...order].reverse() : order;
  return candidates.find(exists) ?? null;
}

export function resolveCanvasTab(
  order: readonly FocusEntry[],
  current: FocusEntry,
  backwards: boolean,
  exists: (entry: FocusEntry) => boolean,
): CanvasTabMove {
  const index = order.findIndex(entry => sameFocusEntry(entry, current));
  if (index < 0) {
    const entry = resolveCanvasEntry(order, backwards, exists);
    return entry ? { kind: 'focus', entry } : { kind: 'leave', backwards };
  }
  const step = backwards ? -1 : 1;
  for (let i = index + step; i >= 0 && i < order.length; i += step) {
    if (exists(order[i]!)) return { kind: 'focus', entry: order[i]! };
  }
  return { kind: 'leave', backwards };
}

export function shouldRedirectCanvasEntry(input: { intent: TabIntent; targetIsItem: boolean; previousIsItem: boolean }): boolean {
  return input.intent !== null && input.targetIsItem && !input.previousIsItem;
}

export function resolveLeaveTarget<T>(backwards: boolean, stops: { readonly before: readonly T[]; readonly after: readonly T[] }): T | null {
  return backwards ? (stops.before[stops.before.length - 1] ?? null) : (stops.after[0] ?? null);
}

export function flowRevisionKey(flow: StudioFlow): string {
  return JSON.stringify(flow);
}

export interface DirectionToast {
  readonly message: string;
  readonly seq: number;
  readonly revision: string;
}

export function isDirectionToastCurrent(toast: DirectionToast | null, flow: StudioFlow, editable: boolean): toast is DirectionToast {
  return toast !== null && editable && toast.revision === flowRevisionKey(flow);
}

export function plusFocusKey(lineId: string): string {
  return `plus:${lineId}`;
}

export interface FocusKeyRoot {
  querySelector: (selector: string) => { focus: (options?: FocusOptions) => void } | null;
}

export function focusKeySelector(key: string): string {
  return `[data-focus-key="${key.replace(/["\\]/g, '\\$&')}"]`;
}

export function shouldReturnPickerFocus(input: { returnKey: string | null; added: boolean; activeIsLost: boolean }): boolean {
  return Boolean(input.returnKey) && !input.added && input.activeIsLost;
}

export function returnFocusToKey(root: FocusKeyRoot | null, key: string | null): boolean {
  if (!root || !key) return false;
  const target = root.querySelector(focusKeySelector(key));
  if (!target) return false;
  target.focus({ preventScroll: true });
  return true;
}
