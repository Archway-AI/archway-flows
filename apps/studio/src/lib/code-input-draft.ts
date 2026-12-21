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

export function pruneRecordByNodeIds<T>(
  record: Readonly<Record<string, T>>,
  nodes: readonly { id: string }[],
): Record<string, T> {
  const active = new Set(nodes.map(node => node.id));
  const next: Record<string, T> = {};
  for (const [id, value] of Object.entries(record)) {
    if (active.has(id)) next[id] = value;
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
