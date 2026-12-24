import { isCodeInputExpr } from './code-input-draft';
import type { StudioFlow } from './types';
import { upstreamIds } from './upstream-schema';

export type CodeLanguage = 'javascript' | 'typescript';

export type CodeTokenKind =
  | 'whitespace'
  | 'comment'
  | 'string'
  | 'regex'
  | 'number'
  | 'keyword'
  | 'builtin'
  | 'identifier'
  | 'punctuation';

export interface CodeToken {
  readonly kind: CodeTokenKind;
  readonly text: string;
  readonly start: number;
  readonly unterminated?: boolean;
}

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else', 'export',
  'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of', 'return',
  'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'yield',
  'interface', 'type', 'as', 'satisfies', 'readonly', 'keyof',
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new', 'of', 'return', 'throw', 'typeof', 'void', 'yield',
]);

const BUILTINS = new Set(['input', 'console', 'JSON', 'Math', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Date', 'Map', 'Set']);

const OPERATORS = ['===', '!==', '...', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/='];

const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch);
const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch);
const isDigit = (ch: string): boolean => /[0-9]/.test(ch);
const SLASH = '/';
const STAR = '*';

export const HIGHLIGHT_MAX_CHARS = 32 * 1024;

function scanQuoted(source: string, start: number): { end: number; unterminated: boolean } {
  const quote = source[start]!;
  let index = start + 1;
  while (index < source.length) {
    const ch = source[index]!;
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === quote) return { end: index + 1, unterminated: false };
    if (ch === '\n') return { end: index, unterminated: true };
    index += 1;
  }
  return { end: source.length, unterminated: true };
}

function skipTemplateExpression(source: string, start: number): number {
  let depth = 1;
  let index = start;
  while (index < source.length) {
    const ch = source[index]!;
    const next = source[index + 1];
    if (ch === '"' || ch === "'") {
      index = scanQuoted(source, index).end;
    } else if (ch === '`') {
      index = scanTemplate(source, index).end;
    } else if (ch === SLASH && next === SLASH) {
      const newline = source.indexOf('\n', index);
      index = newline === -1 ? source.length : newline;
    } else if (ch === SLASH && next === STAR) {
      const close = source.indexOf(STAR + SLASH, index + 2);
      index = close === -1 ? source.length : close + 2;
    } else {
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return index + 1;
      }
      index += 1;
    }
  }
  return source.length;
}

function scanTemplate(source: string, start: number): { end: number; unterminated: boolean } {
  let index = start + 1;
  while (index < source.length) {
    const ch = source[index]!;
    if (ch === '\\') index += 2;
    else if (ch === '`') return { end: index + 1, unterminated: false };
    else if (ch === '$' && source[index + 1] === '{') index = skipTemplateExpression(source, index + 2);
    else index += 1;
  }
  return { end: source.length, unterminated: true };
}

function scanRegex(source: string, start: number): number {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const ch = source[index]!;
    if (ch === '\n') return -1;
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
    } else if (ch === '[') {
      inClass = true;
    } else if (ch === SLASH) {
      index += 1;
      while (index < source.length && isIdentPart(source[index]!)) index += 1;
      return index;
    }
    index += 1;
  }
  return -1;
}

function regexAllowedAfter(previous: CodeToken | undefined): boolean {
  if (!previous) return true;
  if (previous.kind === 'punctuation') return !(previous.text === ')' || previous.text === ']' || previous.text === '}');
  if (previous.kind === 'keyword') return REGEX_PRECEDING_KEYWORDS.has(previous.text);
  return false;
}

export function tokenizeCode(source: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let index = 0;
  let previous: CodeToken | undefined;
  const push = (kind: CodeTokenKind, end: number, unterminated?: boolean) => {
    const token: CodeToken = { kind, text: source.slice(index, end), start: index, ...(unterminated ? { unterminated } : {}) };
    tokens.push(token);
    if (kind !== 'whitespace' && kind !== 'comment') previous = token;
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
    } else if (ch === '"' || ch === "'") {
      const scanned = scanQuoted(source, index);
      push('string', scanned.end, scanned.unterminated);
    } else if (ch === '`') {
      const scanned = scanTemplate(source, index);
      push('string', scanned.end, scanned.unterminated);
    } else if (ch === SLASH && regexAllowedAfter(previous) && scanRegex(source, index) !== -1) {
      push('regex', scanRegex(source, index));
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

export function locate(source: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < clamped; index += 1) {
    if (source.charCodeAt(index) === 10) {
      line += 1;
      lineStart = index + 1;
    }
  }
  return { line, column: clamped - lineStart + 1 };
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
  maxSourceChars: 64 * 1024,
};

export type CodePreviewLogLevel = 'log' | 'info' | 'warn' | 'error' | 'debug';

export interface CodePreviewLog {
  readonly level: CodePreviewLogLevel;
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
    'window', 'document', 'globalThis', 'self', 'parent', 'top', 'frames', 'opener', 'frameElement', 'fetch', 'XMLHttpRequest',
    'WebSocket', 'EventSource', 'importScripts', 'postMessage', 'Worker', 'SharedWorker', 'process', 'require', 'localStorage',
    'sessionStorage', 'indexedDB', 'navigator', 'location',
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

export const SANDBOX_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; connect-src 'none'; img-src 'none'; form-action 'none';";

const DEFAULT_ENTRY = '__archway_default__';

const NAMED_EXPORT_ERROR = 'Imports and exports other than "export default" are not allowed in Code nodes.';

export type PreparedCode =
  | { readonly ok: true; readonly body: string; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly error: string; readonly line: number; readonly column: number };

interface ModuleScan {
  readonly error?: { readonly message: string; readonly offset: number };
  readonly defaultExport?: { readonly start: number; readonly end: number; readonly name?: string; readonly nextKind: 'function' | 'class' | 'expression' };
  readonly usesConsole: boolean;
}

function scanModule(code: string): ModuleScan {
  const tokens = tokenizeCode(code);
  for (const token of tokens) {
    if (token.unterminated) {
      return {
        error: { message: token.kind === 'comment' ? 'Unterminated comment' : 'Unterminated string or template literal', offset: token.start },
        usesConsole: false,
      };
    }
  }
  const significant = tokens.filter(token => token.kind !== 'whitespace' && token.kind !== 'comment');
  let depth = 0;
  let usesConsole = false;
  let defaultExport: ModuleScan['defaultExport'];
  for (let index = 0; index < significant.length; index += 1) {
    const token = significant[index]!;
    const previous = significant[index - 1];
    const after = significant[index + 1];
    if (token.kind === 'punctuation') {
      if (token.text === '(' || token.text === '[' || token.text === '{') depth += 1;
      else if (token.text === ')' || token.text === ']' || token.text === '}') depth = Math.max(0, depth - 1);
      continue;
    }
    if (previous?.text === '.' || previous?.text === '?.') continue;
    if (token.text === 'console' && after?.text === '.') usesConsole = true;
    if (token.kind === 'keyword' && token.text === 'import') return { error: { message: NAMED_EXPORT_ERROR, offset: token.start }, usesConsole };
    if (token.kind === 'keyword' && token.text === 'export') {
      const keyword = after;
      if (depth !== 0 || !keyword || keyword.text !== 'default') return { error: { message: NAMED_EXPORT_ERROR, offset: token.start }, usesConsole };
      if (defaultExport) return { error: { message: 'Only one "export default" is allowed.', offset: token.start }, usesConsole };
      const target = significant[index + 2];
      const isFunction = target?.text === 'function' || (target?.text === 'async' && significant[index + 3]?.text === 'function');
      const functionIndex = target?.text === 'async' ? index + 3 : index + 2;
      const nameToken = significant[functionIndex + 1]?.text === '*' ? significant[functionIndex + 2] : significant[functionIndex + 1];
      const name = isFunction && nameToken?.kind === 'identifier' ? nameToken.text : undefined;
      defaultExport = {
        start: token.start,
        end: keyword.start + keyword.text.length,
        ...(name ? { name } : {}),
        nextKind: isFunction ? 'function' : target?.text === 'class' ? 'class' : 'expression',
      };
    }
  }
  return { ...(defaultExport ? { defaultExport } : {}), usesConsole };
}

function failure(source: string, message: string, offset: number): PreparedCode {
  return { ok: false, error: message, ...locate(source, offset) };
}

type TypeScriptApi = Pick<typeof import('typescript'), 'transpileModule' | 'ScriptTarget' | 'ModuleKind' | 'DiagnosticCategory' | 'flattenDiagnosticMessageText'>;

export type TypeScriptLoader = () => Promise<TypeScriptApi>;

const loadBundledTypeScript: TypeScriptLoader = async () => {
  const loaded = (await import('typescript')) as unknown as TypeScriptApi & { default?: TypeScriptApi };
  return loaded.default ?? loaded;
};

async function transpileTypeScript(
  source: string,
  load: TypeScriptLoader,
): Promise<{ ok: true; code: string } | { ok: false; error: string; offset: number }> {
  const ts = await load();
  const output = ts.transpileModule(source, {
    fileName: 'flow_code.ts',
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, isolatedModules: true, noResolve: true },
  });
  const diagnostic = (output.diagnostics ?? []).find(entry => entry.category === ts.DiagnosticCategory.Error);
  if (diagnostic) {
    return { ok: false, error: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'), offset: diagnostic.start ?? 0 };
  }
  return { ok: true, code: output.outputText };
}

export async function prepareCodeForExecution(
  source: string,
  language: CodeLanguage,
  options: { readonly limits?: Partial<CodePreviewLimits>; readonly loadTypeScript?: TypeScriptLoader } = {},
): Promise<PreparedCode> {
  const maxSourceChars = options.limits?.maxSourceChars ?? DEFAULT_CODE_PREVIEW_LIMITS.maxSourceChars;
  if (source.length > maxSourceChars) return failure(source, `Source is larger than ${maxSourceChars} characters`, 0);
  if (source.trim() === '') return failure(source, 'Code is empty', 0);
  let code = source;
  if (language === 'typescript') {
    const transpiled = await transpileTypeScript(source, options.loadTypeScript ?? loadBundledTypeScript);
    if (!transpiled.ok) return failure(source, transpiled.error, transpiled.offset);
    code = transpiled.code;
  }
  const scan = scanModule(code);
  if (scan.error) return failure(code, scan.error.message, scan.error.offset);
  const warnings = scan.usesConsole ? ['console is only available in this preview. The production runner does not provide it.'] : [];
  const exported = scan.defaultExport;
  if (!exported) {
    return { ok: true, body: `${code}\n; if (typeof run === "function") { return run(input); }`, warnings };
  }
  if (exported.nextKind === 'class') return failure(code, 'The default export must be a function.', exported.start);
  const entry = exported.name ?? DEFAULT_ENTRY;
  const head = code.slice(0, exported.start);
  const tail = code.slice(exported.end);
  const declaration = exported.name ? `${head}${tail}` : `var ${DEFAULT_ENTRY};${head}${DEFAULT_ENTRY} =${tail}`;
  return {
    ok: true,
    body: `${declaration}\n;if (typeof ${entry} !== "function") { throw new TypeError("The default export must be a function."); }\nreturn ${entry}(input);`,
    warnings,
  };
}

export type CodePreviewRunner = (request: CodePreviewRequest) => Promise<CodePreviewExecution>;

export interface SandboxFrame {
  setAttribute(name: string, value: string): void;
  srcdoc: string;
  remove(): void;
  readonly contentWindow: unknown;
}

export interface SandboxMessage {
  readonly source: unknown;
  readonly origin: string;
  readonly data: unknown;
}

export interface SandboxEnvironment {
  createFrame(): SandboxFrame;
  attach(frame: SandboxFrame): void;
  listen(handler: (message: SandboxMessage) => void): () => void;
  nonce(): string | null;
}

const escapeForScript = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export function buildSandboxSrcdoc(request: CodePreviewRequest, nonce: string): string {
  const runtime = [
    '(function () {',
    `var nonce = ${escapeForScript(nonce)};`,
    `var request = ${escapeForScript(request)};`,
    'var host = window.parent;',
    'var post = host.postMessage.bind(host);',
    'var stringify = JSON.stringify;',
    'var current = document.currentScript;',
    'if (current && current.parentNode) { current.parentNode.removeChild(current); }',
    "['parent', 'top', 'opener'].forEach(function (name) { try { Object.defineProperty(window, name, { value: undefined, configurable: true }); } catch (blocked) { } });",
    `var core = ${executeCodePreview.toString()};`,
    'var execution;',
    "try { execution = core(request); } catch (failure) { execution = { ok: false, logs: [], returned: false, error: 'Preview failed', durationMs: 0, truncated: false }; }",
    "post({ nonce: nonce, execution: stringify(execution) }, '*');",
    '})();',
  ].join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}"></head><body><script>${runtime}</script></body></html>`;
}

const LOG_LEVELS: ReadonlySet<string> = new Set(['log', 'info', 'warn', 'error', 'debug']);

function normalizeExecution(raw: unknown, limits: CodePreviewLimits): CodePreviewExecution | null {
  if (typeof raw !== 'string' || raw.length > limits.maxOutputChars + limits.maxLogEntries * (limits.maxLogChars + 64) + 4096) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const row = parsed as Record<string, unknown>;
  if (typeof row.ok !== 'boolean' || typeof row.returned !== 'boolean' || !Array.isArray(row.logs)) return null;
  const logs: CodePreviewLog[] = [];
  for (const entry of row.logs.slice(0, limits.maxLogEntries)) {
    if (entry === null || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.level !== 'string' || !LOG_LEVELS.has(item.level) || typeof item.text !== 'string') continue;
    logs.push({ level: item.level as CodePreviewLogLevel, text: item.text.slice(0, limits.maxLogChars) });
  }
  const duration = typeof row.durationMs === 'number' && Number.isFinite(row.durationMs) ? Math.max(0, row.durationMs) : 0;
  return {
    ok: row.ok,
    returned: row.returned,
    logs,
    durationMs: duration,
    truncated: row.truncated === true,
    ...(typeof row.returnJson === 'string' ? { returnJson: row.returnJson.slice(0, limits.maxOutputChars) } : {}),
    ...(typeof row.error === 'string' ? { error: row.error.slice(0, limits.maxLogChars) } : {}),
  };
}

function createNonce(): string | null {
  const cryptoApi = typeof globalThis.crypto === 'undefined' ? undefined : globalThis.crypto;
  if (!cryptoApi) return null;
  if (typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID();
  const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function browserSandboxEnvironment(): SandboxEnvironment | null {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null;
  return {
    createFrame: () => document.createElement('iframe'),
    attach: frame => {
      document.body.appendChild(frame as unknown as HTMLIFrameElement);
    },
    listen: handler => {
      const listener = (event: MessageEvent) => handler({ source: event.source, origin: event.origin, data: event.data });
      window.addEventListener('message', listener);
      return () => window.removeEventListener('message', listener);
    },
    nonce: createNonce,
  };
}

export function createSandboxPreviewRunner(environment: SandboxEnvironment | null = browserSandboxEnvironment()): CodePreviewRunner | null {
  if (!environment) return null;
  return request =>
    new Promise<CodePreviewExecution>(resolve => {
      const nonce = environment.nonce();
      if (!nonce) {
        resolve({ ok: false, logs: [], returned: false, error: 'Isolated preview needs a secure browser context', durationMs: 0, truncated: false });
        return;
      }
      const startedAt = Date.now();
      const frame = environment.createFrame();
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.setAttribute('aria-hidden', 'true');
      frame.setAttribute('tabindex', '-1');
      frame.setAttribute('title', 'Code preview sandbox');
      frame.setAttribute('style', 'display:none');
      frame.srcdoc = buildSandboxSrcdoc(request, nonce);
      let settled = false;
      let stopListening: () => void = () => undefined;
      const settle = (result: CodePreviewExecution) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stopListening();
        frame.remove();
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
      stopListening = environment.listen(message => {
        if (settled || message.source === null || message.source !== frame.contentWindow || message.origin !== 'null') return;
        const data = message.data;
        if (data === null || typeof data !== 'object' || (data as Record<string, unknown>).nonce !== nonce) return;
        const execution = normalizeExecution((data as Record<string, unknown>).execution, request.limits);
        settle(
          execution ?? { ok: false, logs: [], returned: false, error: 'Preview returned an invalid result', durationMs: Date.now() - startedAt, truncated: false },
        );
      });
      environment.attach(frame);
    });
}

export type CodePreviewResult =
  | ({ readonly stage: 'run'; readonly warnings: readonly string[] } & CodePreviewExecution)
  | { readonly stage: 'compile'; readonly ok: false; readonly error: string; readonly line: number; readonly column: number }
  | { readonly stage: 'unavailable'; readonly ok: false; readonly error: string };

export async function runCodePreview(
  source: string,
  language: CodeLanguage,
  input: unknown,
  options: {
    readonly limits?: Partial<CodePreviewLimits>;
    readonly runner?: CodePreviewRunner | null;
    readonly loadTypeScript?: TypeScriptLoader;
  } = {},
): Promise<CodePreviewResult> {
  const limits: CodePreviewLimits = { ...DEFAULT_CODE_PREVIEW_LIMITS, ...options.limits };
  const prepared = await prepareCodeForExecution(source, language, {
    limits,
    ...(options.loadTypeScript ? { loadTypeScript: options.loadTypeScript } : {}),
  });
  if (!prepared.ok) return { stage: 'compile', ok: false, error: prepared.error, line: prepared.line, column: prepared.column };
  const runner = options.runner === undefined ? createSandboxPreviewRunner() : options.runner;
  if (!runner) return { stage: 'unavailable', ok: false, error: 'Isolated preview is not available in this browser.' };
  return { stage: 'run', warnings: prepared.warnings, ...(await runner({ code: prepared.body, input, limits })) };
}

export interface InputSuggestion {
  readonly path: string;
  readonly insertText: string;
  readonly type?: string;
  readonly source: string;
  readonly sample?: string;
}

const MAX_SUGGESTIONS = 200;
const MAX_SUGGESTION_DEPTH = 6;
const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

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

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value === 'object' ? 'object' : typeof value;
}

function appendKey(path: string, key: string): string {
  return IDENTIFIER_RE.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

export function buildInputSuggestions(input: unknown): InputSuggestion[] {
  const out: InputSuggestion[] = [];
  const visit = (value: unknown, path: string, depth: number) => {
    if (out.length >= MAX_SUGGESTIONS) return;
    const sample = describeSample(value);
    out.push({
      path,
      insertText: path,
      type: describeType(value),
      source: 'Input',
      ...(sample && (value === null || typeof value !== 'object') ? { sample } : {}),
    });
    if (depth >= MAX_SUGGESTION_DEPTH || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      if (value.length > 0) visit(value[0], `${path}[0]`, depth + 1);
      return;
    }
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_PATH_KEYS.has(key)) continue;
      visit((value as Record<string, unknown>)[key], appendKey(path, key), depth + 1);
    }
  };
  if (input !== undefined) visit(input, 'input', 0);
  return out.length > 1 ? out.slice(1) : out;
}

export function filterInputSuggestions(suggestions: readonly InputSuggestion[], query: string): InputSuggestion[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...suggestions];
  return suggestions.filter(item => item.insertText.toLowerCase().includes(needle) || (item.type ?? '').toLowerCase().includes(needle));
}

export function insertAtSelection(source: string, start: number, end: number, insert: string): { value: string; cursor: number } {
  const from = Math.max(0, Math.min(start, source.length));
  const to = Math.max(from, Math.min(end, source.length));
  return { value: `${source.slice(0, from)}${insert}${source.slice(to)}`, cursor: from + insert.length };
}

type PreviewScope = { trigger: unknown; steps: Record<string, { output: unknown }>; vars: Record<string, unknown> };

function buildPreviewScope(flow: StudioFlow, nodeId: string): PreviewScope {
  const pins = flow.pinData ?? {};
  const steps: Record<string, { output: unknown }> = {};
  for (const id of upstreamIds(flow, nodeId)) {
    if (id === flow.trigger.id || !Object.hasOwn(pins, id)) continue;
    steps[id] = { output: pins[id] };
  }
  return { trigger: Object.hasOwn(pins, flow.trigger.id) ? pins[flow.trigger.id] : {}, steps, vars: {} };
}

function readPath(scope: unknown, expression: string): unknown {
  const parts = expression.trim().match(/[^.[\]]+|\[\d+\]/g);
  if (!parts || parts.join('') === '') return undefined;
  let current: unknown = scope;
  for (const part of parts) {
    const key = part.startsWith('[') ? part.slice(1, -1) : part;
    if (FORBIDDEN_PATH_KEYS.has(key) || current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function resolveInputValue(value: unknown, scope: PreviewScope, depth: number): unknown {
  if (isCodeInputExpr(value)) return readPath(scope, value.$expr) ?? null;
  if (depth > 16 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => resolveInputValue(item, scope, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (!FORBIDDEN_PATH_KEYS.has(key)) out[key] = resolveInputValue((value as Record<string, unknown>)[key], scope, depth + 1);
  }
  return out;
}

export function buildPreviewInput(flow: StudioFlow, nodeId: string): unknown {
  const node = flow.nodes.find(entry => entry.id === nodeId);
  const declared = node && node.input !== undefined ? node.input : { $expr: 'trigger' };
  return resolveInputValue(declared, buildPreviewScope(flow, nodeId), 0);
}

export function formatReturnJson(json: string): string {
  try {
    return JSON.stringify(JSON.parse(json), null, 2);
  } catch {
    return json;
  }
}
