import { validateKernelFilter } from '@archwayai/flows-config';
import { storedConditionError } from './condition-incomplete';

export interface CodeSourceDraft {
  code?: string;
  wasmBase64?: string;
  transformSpec?: unknown;
}

export interface CodeInputDraftEntry {
  raw: string;
  syncedFrom: string;
  error: string;
}

export interface CodeInputModeCache {
  expr?: string;
  literal?: unknown;
}

export function isCodeInputExpr(value: unknown): value is { $expr: string } {
  return (
    typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && Object.keys(value as Record<string, unknown>).length === 1
    && typeof (value as Record<string, unknown>).$expr === 'string'
  );
}

export function formatCodeInputLiteral(value: unknown): string {
  return value === undefined ? 'null' : JSON.stringify(value, null, 2);
}

export function resolveCodeInputView(
  nodeInput: unknown,
  draft: CodeInputDraftEntry | undefined,
): { raw: string; error: string; formatted: string } {
  const formatted = formatCodeInputLiteral(nodeInput);
  if (draft && draft.syncedFrom === formatted) {
    return { raw: draft.raw, error: draft.error, formatted };
  }
  return { raw: formatted, error: '', formatted };
}

export function derivePendingCodeInputErrors(
  nodes: readonly { id: string; type: string; input?: unknown }[],
  drafts: Readonly<Record<string, CodeInputDraftEntry>>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const node of nodes) {
    if (node.type !== 'code' || isCodeInputExpr(node.input)) continue;
    const view = resolveCodeInputView(node.input, drafts[node.id]);
    if (view.error) {
      errors[node.id] = view.error;
    }
  }
  return errors;
}

export function getFilterFieldKey(
  node: { type: string; filter?: unknown },
  isTrigger: boolean,
): 'filter' | 'condition' | null {
  if (isTrigger) return node.filter !== undefined ? 'filter' : null;
  if (node.type === 'branch') return 'condition';
  if (node.type === 'hold_until') return 'filter';
  return null;
}

export function formatFilterLiteral(value: unknown, isTrigger: boolean): string {
  const effective = value ?? { op: 'exists', path: isTrigger ? 'properties' : 'trigger', value: true };
  return JSON.stringify(effective, null, 2);
}

export function resolveFilterDraftView(
  filterValue: unknown,
  draft: CodeInputDraftEntry | undefined,
  isTrigger: boolean,
): { raw: string; error: string; formatted: string } {
  const formatted = formatFilterLiteral(filterValue, isTrigger);
  if (draft && draft.syncedFrom === formatted) {
    return { raw: draft.raw, error: draft.error, formatted };
  }
  return { raw: formatted, error: '', formatted };
}

export function filterBlockerMessage(
  value: unknown,
  draft: CodeInputDraftEntry | undefined,
  isTrigger: boolean,
): string {
  return resolveFilterDraftView(value, draft, isTrigger).error || storedConditionError(value);
}

export function applyFilterDraftEdit(
  raw: string,
  previousFormatted: string,
  isTrigger: boolean,
): { ok: true; parsed: unknown; entry: CodeInputDraftEntry } | { ok: false; entry: CodeInputDraftEntry } {
  try {
    const parsed: unknown = JSON.parse(raw);
    const astCheck = validateKernelFilter(parsed);
    if (!astCheck.ok) {
      return {
        ok: false,
        entry: {
          raw,
          syncedFrom: previousFormatted,
          error: astCheck.error,
        },
      };
    }
    return {
      ok: true,
      parsed,
      entry: { raw, syncedFrom: formatFilterLiteral(parsed, isTrigger), error: '' },
    };
  } catch (reason) {
    return {
      ok: false,
      entry: {
        raw,
        syncedFrom: previousFormatted,
        error: reason instanceof Error ? reason.message : 'Enter valid filter JSON.',
      },
    };
  }
}

export function switchCaseDraftKey(nodeId: string, index: number): string {
  return `${nodeId}:case:${index}`;
}

export function derivePendingFilterDraftErrors(
  flow: { trigger: { id: string; type: string; filter?: unknown; condition?: unknown }; nodes: readonly { id: string; type: string; filter?: unknown; condition?: unknown; cases?: unknown }[] },
  drafts: Readonly<Record<string, CodeInputDraftEntry>>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  const check = (node: { id: string; type: string; filter?: unknown; condition?: unknown }, isTrigger: boolean) => {
    const key = getFilterFieldKey(node, isTrigger) ?? (isTrigger ? 'filter' : null);
    if (!key) return;
    const rawVal = key === 'filter' ? node.filter : node.condition;
    const message = filterBlockerMessage(rawVal, drafts[node.id], isTrigger);
    if (message) errors[node.id] = message;
  };
  check(flow.trigger, true);
  for (const node of flow.nodes) {
    check(node, false);
    if (node.type !== 'switch' || !Array.isArray(node.cases)) continue;
    node.cases.forEach((entry: unknown, index: number) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return;
      const record = entry as Record<string, unknown>;
      const caseKey = record.condition !== undefined ? 'condition' : record.when !== undefined ? 'when' : null;
      if (!caseKey) return;
      const message = filterBlockerMessage(record[caseKey], drafts[switchCaseDraftKey(node.id, index)], false);
      if (message && errors[node.id] === undefined) errors[node.id] = message;
    });
  }
  return errors;
}

export function pruneRecordByNodeIds<T>(
  record: Readonly<Record<string, T>>,
  nodes: readonly { id: string }[],
): Record<string, T> {
  const active = new Set(nodes.map(node => node.id));
  const next: Record<string, T> = {};
  for (const [id, value] of Object.entries(record)) {
    if (active.has(id) || active.has(id.split(':case:')[0])) next[id] = value;
  }
  return next;
}

export function applyCodeInputEdit(
  raw: string,
  previousFormatted: string,
): { ok: true; parsed: unknown; entry: CodeInputDraftEntry } | { ok: false; entry: CodeInputDraftEntry } {
  try {
    const parsed: unknown = JSON.parse(raw);
    return {
      ok: true,
      parsed,
      entry: { raw, syncedFrom: formatCodeInputLiteral(parsed), error: '' },
    };
  } catch {
    return {
      ok: false,
      entry: {
        raw,
        syncedFrom: previousFormatted,
        error: 'Enter valid JSON (for example null, {}, [], true, or a string).',
      },
    };
  }
}

export function switchCodeInputMode(
  currentInput: unknown,
  targetMode: 'json' | 'expr',
  cache: CodeInputModeCache | undefined,
): { nextInput: unknown; nextCache: CodeInputModeCache } {
  const nextCache: CodeInputModeCache = { ...(cache ?? {}) };
  if (targetMode === 'expr') {
    if (!isCodeInputExpr(currentInput)) {
      nextCache.literal = currentInput === undefined ? null : currentInput;
      return {
        nextInput: { $expr: nextCache.expr ?? 'trigger' },
        nextCache,
      };
    }
    return { nextInput: currentInput, nextCache };
  }
  if (isCodeInputExpr(currentInput)) {
    nextCache.expr = currentInput.$expr;
    return {
      nextInput: nextCache.literal !== undefined ? nextCache.literal : null,
      nextCache,
    };
  }
  return { nextInput: currentInput, nextCache };
}
