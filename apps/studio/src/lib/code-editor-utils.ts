import { upstreamIds, type UpstreamPath } from './upstream-schema';
import type { StudioFlow } from './types';

export type CodeLanguage = 'javascript' | 'typescript';

export type CodeTokenKind = 'whitespace' | 'comment' | 'string' | 'number' | 'keyword' | 'builtin' | 'identifier' | 'punctuation';

export interface CodeToken {
  readonly kind: CodeTokenKind;
  readonly text: string;
  readonly start: number;
  readonly unterminated?: boolean;
}

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else', 'export',
  'extends', 'false', 'finally', 'for', 'function', 'if', 'in', 'instanceof', 'let', 'new', 'null', 'of', 'return', 'switch',
  'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'yield',
  'interface', 'type', 'as', 'satisfies', 'readonly', 'keyof',
]);

const BUILTINS = new Set(['input', 'console', 'JSON', 'Math', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Date', 'Map', 'Set']);

const OPERATORS = ['===', '!==', '...', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/='];

const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch);
const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch);
const isDigit = (ch: string): boolean => /[0-9]/.test(ch);
const SLASH = '/';
const STAR = '*';

function scanQuoted(source: string, start: number): { end: number; unterminated: boolean } {
  const quote = source[start]!;
  let index = start + 1;
  let depth = 0;
  while (index < source.length) {
    const ch = source[index]!;
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (quote === '`') {
      if (ch === '$' && source[index + 1] === '{') {
        depth += 1;
        index += 2;
        continue;
      }
      if (ch === '}' && depth > 0) depth -= 1;
      else if (ch === '`' && depth === 0) return { end: index + 1, unterminated: false };
    } else if (ch === quote) {
      return { end: index + 1, unterminated: false };
    } else if (ch === '\n') {
      return { end: index, unterminated: true };
    }
    index += 1;
  }
  return { end: source.length, unterminated: true };
}

export function tokenizeCode(source: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let index = 0;
  const push = (kind: CodeTokenKind, end: number, unterminated?: boolean) => {
    tokens.push({ kind, text: source.slice(index, end), start: index, ...(unterminated ? { unterminated } : {}) });
    index = end;
  };
  while (index < source.length) {
    const ch = source[index]!;
    const next = source[index + 1];
    if (/\s/.test(ch)) {
      let end = index + 1;
      while (end < source.length && /\s/.test(source[end]!)) end += 1;
      push('whitespace', end);
    } else if (ch === SLASH && next === SLASH) {
      let end = index;
      while (end < source.length && source[end] !== '\n') end += 1;
      push('comment', end);
    } else if (ch === SLASH && next === STAR) {
      const close = source.indexOf(STAR + SLASH, index + 2);
      push('comment', close === -1 ? source.length : close + 2, close === -1);
    } else if (ch === '"' || ch === "'" || ch === '`') {
      const scanned = scanQuoted(source, index);
      push('string', scanned.end, scanned.unterminated);
    } else if (isDigit(ch) || (ch === '.' && next !== undefined && isDigit(next))) {
      let end = index + 1;
      while (end < source.length && /[0-9A-Za-z_.]/.test(source[end]!)) end += 1;
      push('number', end);
    } else if (isIdentStart(ch)) {
      let end = index + 1;
      while (end < source.length && isIdentPart(source[end]!)) end += 1;
      const word = source.slice(index, end);
      push(KEYWORDS.has(word) ? 'keyword' : BUILTINS.has(word) ? 'builtin' : 'identifier', end);
    } else {
      const operator = OPERATORS.find(candidate => source.startsWith(candidate, index));
      push('punctuation', index + (operator ? operator.length : 1));
    }
  }
  return tokens;
}

export type TypeStripResult =
  | { readonly ok: true; readonly code: string }
  | { readonly ok: false; readonly error: string; readonly line: number; readonly column: number };

export function locate(source: string, offset: number): { line: number; column: number } {
  const before = source.slice(0, Math.max(0, offset));
  const line = before.split('\n').length;
  return { line, column: offset - (before.lastIndexOf('\n') + 1) + 1 };
}

class StripError extends Error {
  constructor(message: string, public readonly offset: number) {
    super(message);
  }
}

const OPENERS: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };
const TYPE_PREFIXES = new Set(['keyof', 'typeof', 'readonly', 'unique']);
const UNSUPPORTED = new Map([
  ['enum', 'enum declarations'],
  ['namespace', 'namespaces'],
  ['declare', 'declare statements'],
  ['abstract', 'abstract classes'],
  ['@', 'decorators'],
]);

export function stripTypeScript(source: string): TypeStripResult {
  try {
    return { ok: true, code: stripOrThrow(source) };
  } catch (reason) {
    if (reason instanceof StripError) return { ok: false, error: reason.message, ...locate(source, reason.offset) };
    throw reason;
  }
}

function stripOrThrow(source: string): string {
  const tokens = tokenizeCode(source);
  for (const token of tokens) {
    if (token.unterminated) {
      throw new StripError(token.kind === 'comment' ? 'Unterminated comment' : 'Unterminated string or template literal', token.start);
    }
  }
  const sig: number[] = [];
  tokens.forEach((token, index) => {
    if (token.kind !== 'whitespace' && token.kind !== 'comment') sig.push(index);
  });
  const text = (k: number): string => (k >= 0 && k < sig.length ? tokens[sig[k]!]!.text : '');
  const kind = (k: number): CodeTokenKind | '' => (k >= 0 && k < sig.length ? tokens[sig[k]!]!.kind : '');
  const match = new Array<number>(sig.length).fill(-1);
  const stack: number[] = [];
  for (let k = 0; k < sig.length; k += 1) {
    const value = text(k);
    if (kind(k) !== 'punctuation') continue;
    if (OPENERS[value]) stack.push(k);
    else if (value === ')' || value === ']' || value === '}') {
      const open = stack.pop();
      if (open === undefined || OPENERS[text(open)] !== value) {
        throw new StripError(`Unexpected '${value}'`, tokens[sig[k]!]!.start);
      }
      match[open] = k;
      match[k] = open;
    }
  }
  if (stack.length > 0) {
    const open = stack[stack.length - 1]!;
    throw new StripError(`Unclosed '${text(open)}'`, tokens[sig[open]!]!.start);
  }

  const removed = new Array<boolean>(sig.length).fill(false);
  const removeRange = (from: number, to: number) => {
    for (let k = from; k < to && k < sig.length; k += 1) removed[k] = true;
  };
  const matchAngle = (k: number): number => {
    let depth = 0;
    for (let cursor = k; cursor < sig.length; cursor += 1) {
      const value = text(cursor);
      if (value === '<') depth += 1;
      else if (value === '>') {
        depth -= 1;
        if (depth === 0) return cursor;
      } else if (value === ';' || value === '{' && depth === 0) break;
    }
    throw new StripError("Unclosed '<' in type", tokens[sig[k]!]!.start);
  };
  const skipAtom = (start: number): number => {
    let k = start;
    while (TYPE_PREFIXES.has(text(k))) k += 1;
    const value = text(k);
    if (value === '(') {
      k = match[k]! + 1;
      if (text(k) === '=>') k = skipType(k + 1);
      return k;
    }
    if (value === '{' || value === '[') k = match[k]! + 1;
    else if (kind(k) === 'identifier' || kind(k) === 'keyword' || kind(k) === 'builtin' || kind(k) === 'string' || kind(k) === 'number') {
      k += 1;
      while (text(k) === '.' && (kind(k + 1) === 'identifier' || kind(k + 1) === 'builtin')) k += 2;
      if (text(k) === '<') k = matchAngle(k) + 1;
    } else {
      throw new StripError('Expected a type', tokens[sig[Math.min(start, sig.length - 1)]!]!.start);
    }
    while (text(k) === '[' && match[k]! >= 0) k = match[k]! + 1;
    return k;
  };
  function skipType(start: number): number {
    let k = start;
    while (text(k) === '|' || text(k) === '&') k += 1;
    for (;;) {
      k = skipAtom(k);
      if (text(k) === '|' || text(k) === '&') k += 1;
      else return k;
    }
  }

  const startsLine = (k: number): boolean => {
    if (k === 0) return true;
    const gap = source.slice(tokens[sig[k - 1]!]!.start + tokens[sig[k - 1]!]!.text.length, tokens[sig[k]!]!.start);
    return gap.includes('\n');
  };
  const atStatementStart = (k: number): boolean => k === 0 || [';', '}', '{'].includes(text(k - 1)) || startsLine(k);

  for (let k = 0; k < sig.length; k += 1) {
    if (removed[k]) continue;
    const value = text(k);
    const tokenKind = kind(k);
    const unsupported = UNSUPPORTED.get(value);
    if (unsupported && (value === '@' ? tokenKind === 'punctuation' : atStatementStart(k) && kind(k + 1) !== 'punctuation')) {
      throw new StripError(`TypeScript ${unsupported} are not supported in preview`, tokens[sig[k]!]!.start);
    }
    if (tokenKind === 'keyword' && value === 'interface' && kind(k + 1) === 'identifier' && atStatementStart(k)) {
      let open = k + 2;
      while (open < sig.length && text(open) !== '{') open += 1;
      if (open >= sig.length) throw new StripError('Interface declaration is missing a body', tokens[sig[k]!]!.start);
      removeRange(text(k - 1) === 'export' ? k - 1 : k, match[open]! + 1);
      continue;
    }
    if (tokenKind === 'keyword' && value === 'type' && kind(k + 1) === 'identifier' && (text(k + 2) === '=' || text(k + 2) === '<') && atStatementStart(k)) {
      let cursor = k + 2;
      if (text(cursor) === '<') cursor = matchAngle(cursor) + 1;
      if (text(cursor) !== '=') throw new StripError("Expected '=' in type alias", tokens[sig[k]!]!.start);
      const end = skipType(cursor + 1);
      removeRange(text(k - 1) === 'export' ? k - 1 : k, text(end) === ';' ? end + 1 : end);
      continue;
    }
    if (tokenKind === 'identifier' && ['const', 'let', 'var'].includes(text(k - 1)) && (text(k + 1) === ':' || (text(k + 1) === '!' && text(k + 2) === ':'))) {
      const colon = text(k + 1) === ':' ? k + 1 : k + 2;
      removeRange(k + 1, skipType(colon + 1));
      continue;
    }
    if (tokenKind === 'keyword' && value === 'function' && text(k + 1) !== '(' && text(k + 2) === '<') {
      removeRange(k + 2, matchAngle(k + 2) + 1);
    }
    if (tokenKind === 'keyword' && value === 'function' && text(k + 1) === '<') {
      removeRange(k + 1, matchAngle(k + 1) + 1);
    }
    if (value === '(' && tokenKind === 'punctuation') {
      const close = match[k]!;
      const afterClose = close + 1;
      const isFunctionHead = text(k - 1) === 'function' || (kind(k - 1) === 'identifier' && text(k - 2) === 'function') || removed[k - 1] === true && text(k - 3) === 'function';
      let returnEnd = -1;
      let isParams = isFunctionHead || text(afterClose) === '=>';
      if (!isParams && text(afterClose) === ':') {
        try {
          const end = skipType(afterClose + 1);
          if (text(end) === '=>') {
            isParams = true;
            returnEnd = end;
          }
        } catch (reason) {
          if (!(reason instanceof StripError)) throw reason;
        }
      }
      if (isParams) {
        let seenEquals = false;
        let cursor = k + 1;
        while (cursor < close) {
          const part = text(cursor);
          if (part === ',') seenEquals = false;
          else if (part === '=') seenEquals = true;
          if (OPENERS[part] && kind(cursor) === 'punctuation') {
            cursor = match[cursor]! + 1;
            continue;
          }
          if (part === ':' && !seenEquals) {
            const end = skipType(cursor + 1);
            removeRange(text(cursor - 1) === '?' ? cursor - 1 : cursor, end);
            cursor = end;
            continue;
          }
          if (part === '?' && !seenEquals && [',', ')', '='].includes(text(cursor + 1))) removed[cursor] = true;
          cursor += 1;
        }
        if (text(afterClose) === ':') {
          const end = returnEnd >= 0 ? returnEnd : skipType(afterClose + 1);
          removeRange(afterClose, end);
        }
      }
      continue;
    }
    if (tokenKind === 'keyword' && (value === 'as' || value === 'satisfies')) {
      let inClause = false;
      for (let back = k - 1; back >= 0 && text(back) !== ';'; back -= 1) {
        if (text(back) === 'import' || text(back) === 'export') {
          inClause = true;
          break;
        }
      }
      const previous = kind(k - 1);
      const endsExpression = previous === 'identifier' || previous === 'builtin' || previous === 'string' || previous === 'number' || [')', ']', '}'].includes(text(k - 1)) || ['true', 'false', 'null'].includes(text(k - 1));
      if (!inClause && endsExpression) {
        removeRange(k, skipType(k + 1));
        continue;
      }
    }
    if (value === '!' && tokenKind === 'punctuation') {
      const previous = kind(k - 1);
      const followsExpression = previous === 'identifier' || previous === 'builtin' || text(k - 1) === ')' || text(k - 1) === ']';
      if (followsExpression && (['.', '[', ')', ',', ';', '}', ']', '?.'].includes(text(k + 1)) || k + 1 >= sig.length)) removed[k] = true;
    }
  }

  let output = '';
  let cursor = 0;
  for (let k = 0; k < sig.length; k += 1) {
    if (!removed[k]) continue;
    const token = tokens[sig[k]!]!;
    output += source.slice(cursor, token.start);
    cursor = token.start + token.text.length;
    let tail = k;
    while (tail + 1 < sig.length && removed[tail + 1]) tail += 1;
    const last = tokens[sig[tail]!]!;
    cursor = last.start + last.text.length;
    k = tail;
  }
  output += source.slice(cursor);
  return output.replace(/[ \t]+(\r?\n)/g, '$1');
}

export interface CodePreviewLimits {
  readonly timeoutMs: number;
  readonly maxLogEntries: number;
  readonly maxLogChars: number;
  readonly maxOutputChars: number;
  readonly maxSourceChars: number;
}

export const DEFAULT_CODE_PREVIEW_LIMITS: CodePreviewLimits = {
  timeoutMs: 1500,
  maxLogEntries: 50,
  maxLogChars: 2000,
  maxOutputChars: 20000,
  maxSourceChars: 50000,
};

export interface CodePreviewLog {
  readonly level: 'log' | 'info' | 'warn' | 'error' | 'debug';
  readonly text: string;
}

export interface CodePreviewExecution {
  readonly ok: boolean;
  readonly logs: readonly CodePreviewLog[];
  readonly returnJson?: string;
  readonly returned: boolean;
  readonly error?: string;
  readonly durationMs: number;
  readonly truncated: boolean;
}

export interface CodePreviewRequest {
  readonly code: string;
  readonly input: unknown;
  readonly limits: CodePreviewLimits;
}

export function executeCodePreview(request: CodePreviewRequest): CodePreviewExecution {
  const limits = request.limits;
  const logs: Array<{ level: 'log' | 'info' | 'warn' | 'error' | 'debug'; text: string }> = [];
  let truncated = false;
  const now = typeof performance !== 'undefined' && typeof performance.now === 'function' ? () => performance.now() : () => Date.now();
  const render = (value: unknown): string => {
    if (typeof value === 'string') return value;
    try {
      const encoded = JSON.stringify(value);
      return encoded === undefined ? String(value) : encoded;
    } catch {
      return String(value);
    }
  };
  const record = (level: 'log' | 'info' | 'warn' | 'error' | 'debug') => (...args: unknown[]) => {
    if (logs.length >= limits.maxLogEntries) {
      truncated = true;
      return;
    }
    let text = args.map(render).join(' ');
    if (text.length > limits.maxLogChars) {
      text = text.slice(0, limits.maxLogChars);
      truncated = true;
    }
    logs.push({ level, text });
  };
  const consoleShim = { log: record('log'), info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
  const shadowed = [
    'window', 'document', 'globalThis', 'self', 'fetch', 'XMLHttpRequest', 'WebSocket', 'importScripts', 'postMessage',
    'Worker', 'process', 'require', 'localStorage', 'sessionStorage', 'indexedDB', 'navigator', 'location',
  ];
  const started = now();
  const finish = (partial: { ok: boolean; returnJson?: string; returned: boolean; error?: string }): CodePreviewExecution => ({
    ...partial,
    logs,
    durationMs: Math.max(0, Math.round((now() - started) * 100) / 100),
    truncated,
  });
  if (request.code.length > limits.maxSourceChars) {
    return finish({ ok: false, returned: false, error: `Source is larger than ${limits.maxSourceChars} characters` });
  }
  try {
    const compiled = new Function('input', 'console', ...shadowed, `"use strict";\n${request.code}`);
    const input = JSON.parse(JSON.stringify(request.input === undefined ? null : request.input));
    const value: unknown = compiled(input, consoleShim, ...shadowed.map(() => undefined));
    if (value !== null && typeof value === 'object' && typeof (value as { then?: unknown }).then === 'function') {
      return finish({ ok: false, returned: false, error: 'Async results are not supported in preview. Return a plain value.' });
    }
    if (value === undefined) return finish({ ok: true, returned: false });
    let encoded: string | undefined;
    try {
      encoded = JSON.stringify(value);
    } catch {
      return finish({ ok: false, returned: false, error: 'Return value is not JSON serializable' });
    }
    if (encoded === undefined) return finish({ ok: false, returned: false, error: 'Return value is not JSON serializable' });
    if (encoded.length > limits.maxOutputChars) {
      truncated = true;
      return finish({ ok: true, returned: true, returnJson: encoded.slice(0, limits.maxOutputChars) });
    }
    return finish({ ok: true, returned: true, returnJson: encoded });
  } catch (reason) {
    const message = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
    return finish({ ok: false, returned: false, error: message.slice(0, limits.maxLogChars) });
  }
}

export type CodePreviewRunner = (request: CodePreviewRequest) => Promise<CodePreviewExecution>;

export function createWorkerPreviewRunner(
  environment: {
    readonly Worker?: typeof Worker;
    readonly createObjectURL?: (blob: Blob) => string;
    readonly revokeObjectURL?: (url: string) => void;
  } = typeof Worker === 'undefined'
    ? {}
    : { Worker, createObjectURL: (blob: Blob) => URL.createObjectURL(blob), revokeObjectURL: (url: string) => URL.revokeObjectURL(url) },
): CodePreviewRunner | null {
  const WorkerCtor = environment.Worker;
  const create = environment.createObjectURL;
  const revoke = environment.revokeObjectURL;
  if (!WorkerCtor || !create || !revoke) return null;
  return request =>
    new Promise<CodePreviewExecution>(resolve => {
      const script = `const core = ${executeCodePreview.toString()};\nself.onmessage = event => { self.postMessage(core(event.data)); };`;
      const url = create(new Blob([script], { type: 'text/javascript' }));
      const worker = new WorkerCtor(url);
      const startedAt = Date.now();
      let settled = false;
      const settle = (result: CodePreviewExecution) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate();
        revoke(url);
        resolve(result);
      };
      const timer = setTimeout(() => {
        settle({
          ok: false,
          logs: [],
          returned: false,
          error: `Preview stopped after ${request.limits.timeoutMs} ms`,
          durationMs: Date.now() - startedAt,
          truncated: false,
        });
      }, request.limits.timeoutMs);
      worker.onmessage = event => settle(event.data as CodePreviewExecution);
      worker.onerror = () => {
        settle({ ok: false, logs: [], returned: false, error: 'Preview worker failed', durationMs: Date.now() - startedAt, truncated: false });
      };
      worker.postMessage(request);
    });
}

export type CodePreviewResult =
  | ({ readonly stage: 'run' } & CodePreviewExecution)
  | { readonly stage: 'strip'; readonly ok: false; readonly error: string; readonly line: number; readonly column: number }
  | { readonly stage: 'unavailable'; readonly ok: false; readonly error: string };

export async function runCodePreview(
  source: string,
  language: CodeLanguage,
  input: unknown,
  options: { readonly limits?: Partial<CodePreviewLimits>; readonly runner?: CodePreviewRunner | null } = {},
): Promise<CodePreviewResult> {
  const limits: CodePreviewLimits = { ...DEFAULT_CODE_PREVIEW_LIMITS, ...options.limits };
  let code = source;
  if (language === 'typescript') {
    const stripped = stripTypeScript(source);
    if (!stripped.ok) return { stage: 'strip', ok: false, error: stripped.error, line: stripped.line, column: stripped.column };
    code = stripped.code;
  }
  const runner = options.runner === undefined ? createWorkerPreviewRunner() : options.runner;
  if (!runner) return { stage: 'unavailable', ok: false, error: 'Isolated preview is not available in this browser.' };
  return { stage: 'run', ...(await runner({ code, input, limits })) };
}

export interface InputSuggestion {
  readonly path: string;
  readonly insertText: string;
  readonly type?: string;
  readonly source: string;
  readonly sample?: string;
}

const MAX_SUGGESTIONS = 200;

function describeSample(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) return undefined;
    return encoded.length > 48 ? `${encoded.slice(0, 47)}…` : encoded;
  } catch {
    return undefined;
  }
}

export function buildInputSuggestions(paths: readonly UpstreamPath[]): InputSuggestion[] {
  const seen = new Set<string>();
  const out: InputSuggestion[] = [];
  for (const entry of paths) {
    if (entry.group === 'functions') continue;
    if (!entry.path.startsWith('trigger.') && !entry.path.startsWith('steps.')) continue;
    const insertText = `input.${entry.path}`;
    if (seen.has(insertText)) continue;
    seen.add(insertText);
    const sample = describeSample(entry.sampleValue);
    out.push({
      path: entry.path,
      insertText,
      ...(entry.type ? { type: entry.type } : {}),
      source: entry.sourceLabel ?? (entry.path.startsWith('trigger.') ? 'Trigger' : entry.sourceId ?? 'Step'),
      ...(sample ? { sample } : {}),
    });
    if (out.length >= MAX_SUGGESTIONS) break;
  }
  return out;
}

export function filterInputSuggestions(suggestions: readonly InputSuggestion[], query: string): InputSuggestion[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...suggestions];
  return suggestions.filter(item => item.insertText.toLowerCase().includes(needle) || item.source.toLowerCase().includes(needle));
}

export function insertAtSelection(source: string, start: number, end: number, insert: string): { value: string; cursor: number } {
  const from = Math.max(0, Math.min(start, source.length));
  const to = Math.max(from, Math.min(end, source.length));
  return { value: `${source.slice(0, from)}${insert}${source.slice(to)}`, cursor: from + insert.length };
}

export function buildPreviewInput(flow: StudioFlow, nodeId: string): { trigger: unknown; steps: Record<string, { output: unknown }>; vars: Record<string, unknown> } {
  const pins = flow.pinData ?? {};
  const steps: Record<string, { output: unknown }> = {};
  for (const id of upstreamIds(flow, nodeId)) {
    if (id === flow.trigger.id || !Object.hasOwn(pins, id)) continue;
    steps[id] = { output: pins[id] };
  }
  return { trigger: Object.hasOwn(pins, flow.trigger.id) ? pins[flow.trigger.id] : {}, steps, vars: {} };
}

export function formatReturnJson(json: string): string {
  try {
    return JSON.stringify(JSON.parse(json), null, 2);
  } catch {
    return json;
  }
}
