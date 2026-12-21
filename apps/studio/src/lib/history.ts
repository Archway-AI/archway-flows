export interface History<T> { readonly past: readonly T[]; readonly present: T; readonly future: readonly T[] }
const copy = <T>(value: T): T => structuredClone(value);
export function createHistory<T>(value: T): History<T> { return { past: [], present: copy(value), future: [] }; }
export function pushHistory<T>(history: History<T>, value: T): History<T> {
  return { past: [...history.past, copy(history.present)].slice(-49), present: copy(value), future: [] };
}
export function canUndo<T>(history: History<T>): boolean { return history.past.length > 0; }
export function canRedo<T>(history: History<T>): boolean { return history.future.length > 0; }
export function undoHistory<T>(history: History<T>): History<T> {
  if (!canUndo(history)) return history;
  return { past: history.past.slice(0, -1), present: copy(history.past[history.past.length - 1]!), future: [copy(history.present), ...history.future] };
}
export function redoHistory<T>(history: History<T>): History<T> {
  if (!canRedo(history)) return history;
  return { past: [...history.past, copy(history.present)].slice(-49), present: copy(history.future[0]!), future: history.future.slice(1) };
}
