import { evaluateKernelExpr, parseKernelExpr, type ParsedKernelExpr } from '@archwayai/flows-config';
import { isCodeInputExpr } from './code-input-draft';
import type { StudioFlow, StudioNode } from './types';
import { normalizeExplicitProviderWebhookSample } from './webhook-envelope';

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
const HIGHLIGHT_MAX_NESTING = 24;

class NestingLimitError extends Error {}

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

function scanTemplate(source: string, start: number, depth: number): { end: number; unterminated: boolean } {
  let index = start + 1;
  while (index < source.length) {
    const ch = source[index]!;
    if (ch === '\\') index += 2;
    else if (ch === '`') return { end: index + 1, unterminated: false };
    else if (ch === '$' && source[index + 1] === '{') {
      const inner = lex(source, index + 2, true, depth + 1);
      if (!inner.closed || inner.tokens.some(token => token.unterminated)) return { end: source.length, unterminated: true };
      index = inner.end;
    } else index += 1;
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

function lex(source: string, start: number, closeTemplate: boolean, depth: number): { tokens: CodeToken[]; end: number; closed: boolean } {
  if (depth > HIGHLIGHT_MAX_NESTING) throw new NestingLimitError();
  const tokens: CodeToken[] = [];
  let index = start;
  let previous: CodeToken | undefined;
  let braces = 0;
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
      const scanned = scanTemplate(source, index, depth);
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
      if (closeTemplate && ch === '}' && braces === 0) return { tokens, end: index + 1, closed: true };
      if (closeTemplate && ch === '{') braces += 1;
      else if (closeTemplate && ch === '}') braces -= 1;
      const operator = OPERATORS.find(candidate => source.startsWith(candidate, index));
      push('punctuation', index + (operator ? operator.length : 1));
    }
  }
  return { tokens, end: source.length, closed: false };
}

function tokenizeStrict(source: string): CodeToken[] {
  return lex(source, 0, false, 0).tokens;
}

export function tokenizeCode(source: string): CodeToken[] {
  try {
    return tokenizeStrict(source);
  } catch (reason) {
    if (reason instanceof NestingLimitError || reason instanceof RangeError) {
      return source === '' ? [] : [{ kind: 'whitespace', text: source, start: 0 }];
    }
    throw reason;
  }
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
  const started = now();
  const finish = (partial: { ok: boolean; returnJson?: string; returned: boolean; error?: string }): CodePreviewExecution => ({
    ...partial,
    logs,
    durationMs: Math.max(0, Math.round((now() - started) * 100) / 100),
    truncated,
  });
  const objectPrototype = Object.prototype;
  const arrayPrototype = Array.prototype;
  const unsafeKeys = ['__proto__', 'constructor', 'prototype'];
  const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  let visited = 0;
  const invalid = (path: string, reason: string): string => `Return value is not valid JSON output at ${path}: ${reason}`;
  const validate = (value: unknown, path: string, depth: number, ancestors: object[]): string | null => {
    visited += 1;
    if (visited > 100000) return invalid(path, 'more than 100000 values');
    if (depth > 64) return invalid(path, 'nested deeper than 64 levels');
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return null;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return invalid(path, `${String(value)} is not a JSON number`);
      if (value === 0 && 1 / value < 0) return invalid(path, '-0 is not a JSON number');
      return null;
    }
    if (value === undefined) return invalid(path, 'undefined is not allowed');
    if (typeof value === 'bigint') return invalid(path, 'BigInt is not allowed');
    if (typeof value === 'function') return invalid(path, 'functions are not allowed');
    if (typeof value === 'symbol') return invalid(path, 'symbols are not allowed');
    const target = value as object;
    if (ancestors.indexOf(target) !== -1) return invalid(path, 'circular reference');
    if (Object.getOwnPropertySymbols(target).length > 0) return invalid(path, 'symbol keys are not allowed');
    const prototype = Object.getPrototypeOf(target);
    if (Array.isArray(target)) {
      if (prototype !== arrayPrototype) return invalid(path, 'arrays must be plain arrays');
      if (Object.getOwnPropertyNames(target).length !== target.length + 1) return invalid(path, 'sparse arrays and extra array properties are not allowed');
      ancestors.push(target);
      for (let index = 0; index < target.length; index += 1) {
        const itemPath = `${path}[${index}]`;
        const descriptor = Object.getOwnPropertyDescriptor(target, String(index));
        const problem =
          !descriptor || !descriptor.enumerable || !('value' in descriptor)
            ? invalid(itemPath, 'array items must be plain values')
            : validate(descriptor.value, itemPath, depth + 1, ancestors);
        if (problem) return problem;
      }
      ancestors.pop();
      return null;
    }
    if (prototype !== objectPrototype && prototype !== null) {
      const tag = Object.prototype.toString.call(target).slice(8, -1);
      return invalid(path, `${tag === 'Object' ? 'class instances' : tag} values are not allowed`);
    }
    ancestors.push(target);
    for (const key of Object.getOwnPropertyNames(target)) {
      const keyPath = identifier.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
      if (unsafeKeys.indexOf(key) !== -1) return invalid(keyPath, `the key "${key}" is not allowed`);
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      const problem =
        !descriptor || !descriptor.enumerable || !('value' in descriptor)
          ? invalid(keyPath, 'getters, setters, and hidden properties are not allowed')
          : validate(descriptor.value, keyPath, depth + 1, ancestors);
      if (problem) return problem;
    }
    ancestors.pop();
    return null;
  };
  if (request.code.length > limits.maxSourceChars) {
    return finish({ ok: false, returned: false, error: `Source is larger than ${limits.maxSourceChars} characters` });
  }
  try {
    const compiled = new Function('input', 'console', `"use strict";\n${request.code}`);
    const input = JSON.parse(JSON.stringify(request.input === undefined ? null : request.input));
    const value: unknown = compiled(input, consoleShim);
    if (value !== null && typeof value === 'object' && typeof (value as { then?: unknown }).then === 'function') {
      return finish({ ok: false, returned: false, error: 'Async results are not supported in preview. Return a plain value.' });
    }
    if (value === undefined) {
      return finish({ ok: false, returned: false, error: 'The code returned undefined. Return a JSON value: null, a boolean, a number, a string, an array, or a plain object.' });
    }
    const problem = validate(value, 'return', 0, []);
    if (problem) return finish({ ok: false, returned: false, error: problem.slice(0, limits.maxLogChars) });
    const encoded = JSON.stringify(value);
    if (typeof encoded !== 'string') return finish({ ok: false, returned: false, error: 'Return value is not JSON serializable' });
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

export function lockDownWorkerScope(scope: object): (message: string) => void {
  const host = scope as { postMessage: (message: unknown) => void };
  const send = host.postMessage.bind(host);
  const blocked = [
    'fetch', 'XMLHttpRequest', 'WebSocket', 'WebSocketStream', 'EventSource', 'WebTransport', 'importScripts', 'navigator', 'Worker',
    'SharedWorker', 'BroadcastChannel', 'indexedDB', 'caches', 'cookieStore', 'RTCPeerConnection', 'RTCDataChannel', 'postMessage', 'close',
  ];
  const chain: object[] = [];
  for (let current: object | null = scope; current !== null && current !== Object.prototype; current = Object.getPrototypeOf(current)) chain.push(current);
  for (const name of blocked) {
    for (const holder of chain) {
      if (holder !== scope && !Object.prototype.hasOwnProperty.call(holder, name)) continue;
      try {
        Object.defineProperty(holder, name, { value: undefined, writable: false, enumerable: false, configurable: false });
      } catch {
        try {
          delete (holder as Record<string, unknown>)[name];
        } catch {
          continue;
        }
      }
    }
  }
  return send;
}

export const SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:; connect-src 'none'; img-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

const DEFAULT_ENTRY = '__archway_default__';

const NESTING_ERROR = 'This code is nested too deeply to preview.';
const NAMED_EXPORT_ERROR = 'Imports and exports other than "export default" are not allowed in Code nodes.';

export type PreparedCode =
  | { readonly ok: true; readonly body: string; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly error: string; readonly line: number; readonly column: number };

interface ModuleScan {
  readonly error?: { readonly message: string; readonly offset: number };
  readonly defaultExport?: { readonly start: number; readonly end: number; readonly name?: string; readonly nextKind: 'function' | 'class' | 'expression' };
  readonly usesConsole: boolean;
}

function closingParen(tokens: readonly CodeToken[], open: number): number {
  let depth = 0;
  for (let index = open; index < tokens.length; index += 1) {
    const text = tokens[index]!.text;
    if (text === '(') depth += 1;
    else if (text === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return tokens.length;
}

function scanModule(code: string): ModuleScan {
  const tokens = tokenizeStrict(code);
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
    if (token.kind === 'keyword' && token.text === 'import') {
      if (after?.text === '(') {
        if (significant[closingParen(significant, index + 1) + 1]?.text === '{') continue;
        return { error: { message: NAMED_EXPORT_ERROR, offset: token.start }, usesConsole };
      }
      if (depth === 0 && after?.text !== '.') return { error: { message: NAMED_EXPORT_ERROR, offset: token.start }, usesConsole };
      continue;
    }
    if (token.kind === 'keyword' && token.text === 'export') {
      if (depth !== 0) continue;
      const keyword = after;
      if (!keyword || keyword.text !== 'default') return { error: { message: NAMED_EXPORT_ERROR, offset: token.start }, usesConsole };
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
  let sourceScan: ModuleScan;
  try {
    sourceScan = scanModule(source);
  } catch (reason) {
    if (reason instanceof NestingLimitError || reason instanceof RangeError) return failure(source, NESTING_ERROR, 0);
    throw reason;
  }
  if (sourceScan.error) return failure(source, sourceScan.error.message, sourceScan.error.offset);
  let code = source;
  if (language === 'typescript') {
    const transpiled = await transpileTypeScript(source, options.loadTypeScript ?? loadBundledTypeScript);
    if (!transpiled.ok) return failure(source, transpiled.error, transpiled.offset);
    code = transpiled.code;
  }
  let scan: ModuleScan;
  try {
    scan = scanModule(code);
  } catch (reason) {
    if (reason instanceof NestingLimitError || reason instanceof RangeError) return failure(code, NESTING_ERROR, 0);
    throw reason;
  }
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

export interface SandboxPort {
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}

export interface SandboxChannel {
  readonly port1: SandboxPort;
  readonly port2: unknown;
}

export interface SandboxTarget {
  postMessage(message: unknown, targetOrigin: string, transfer: unknown[]): void;
}

export interface SandboxFrame {
  setAttribute(name: string, value: string): void;
  srcdoc: string;
  remove(): void;
  readonly contentWindow: SandboxTarget | null;
  addEventListener(type: 'load', listener: () => void, options: { readonly once: boolean }): void;
}

export interface SandboxEnvironment {
  createFrame(): SandboxFrame;
  attach(frame: SandboxFrame): void;
  createChannel(): SandboxChannel | null;
}

export const SANDBOX_HANDSHAKE = 'archway-code-preview';

const escapeForScript = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export function buildPreviewWorkerSource(): string {
  return [
    '(function () {',
    "'use strict';",
    `var lockDown = (${lockDownWorkerScope.toString()});`,
    `var core = (${executeCodePreview.toString()});`,
    'var stringify = JSON.stringify;',
    'var scope = self;',
    'var send = lockDown(scope);',
    'scope.onmessage = function (event) {',
    'scope.onmessage = null;',
    'var execution;',
    "try { execution = core(event.data); } catch (failure) { execution = { ok: false, logs: [], returned: false, error: 'Preview failed', durationMs: 0, truncated: false }; }",
    'var encoded;',
    "try { encoded = stringify(execution); } catch (failure) { encoded = stringify({ ok: false, logs: [], returned: false, error: 'Preview failed', durationMs: 0, truncated: false }); }",
    'send(encoded);',
    '};',
    '})();',
  ].join('\n');
}

export function buildSandboxBootstrap(workerSource: string = buildPreviewWorkerSource()): string {
  return [
    '(function () {',
    "'use strict';",
    `var workerSource = ${escapeForScript(workerSource)};`,
    `var handshake = ${escapeForScript(SANDBOX_HANDSHAKE)};`,
    'var host = window.parent;',
    'var started = false;',
    'function onHandshake(event) {',
    'if (started || event.source !== host || !event.ports || event.ports.length !== 1) { return; }',
    'var data = event.data;',
    "if (!data || typeof data !== 'object' || data.type !== handshake) { return; }",
    'started = true;',
    "window.removeEventListener('message', onHandshake);",
    'var port = event.ports[0];',
    'var request = data.request;',
    "var timeoutMs = request && request.limits && typeof request.limits.timeoutMs === 'number' ? request.limits.timeoutMs : 1500;",
    'var url = null;',
    'var worker = null;',
    'var finished = false;',
    'var timer = 0;',
    'function finish(reply) {',
    'if (finished) { return; }',
    'finished = true;',
    'clearTimeout(timer);',
    'if (worker) { worker.onmessage = null; worker.onerror = null; worker.terminate(); }',
    'if (url) { URL.revokeObjectURL(url); }',
    'port.postMessage(reply);',
    'port.close();',
    '}',
    'try {',
    "url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));",
    'worker = new Worker(url);',
    '} catch (failure) {',
    "finish({ kind: 'failure', error: 'Preview worker could not start' });",
    'return;',
    '}',
    "worker.onmessage = function (message) { finish({ kind: 'execution', execution: message.data }); };",
    "worker.onerror = function (failure) { if (failure && failure.preventDefault) { failure.preventDefault(); } finish({ kind: 'failure', error: 'Preview worker failed' }); };",
    "timer = setTimeout(function () { finish({ kind: 'timeout' }); }, timeoutMs);",
    'worker.postMessage(request);',
    '}',
    "window.addEventListener('message', onHandshake);",
    '})();',
  ].join('\n');
}

export function buildSandboxSrcdoc(workerSource?: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}"></head><body><script>${buildSandboxBootstrap(workerSource)}</script></body></html>`;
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

function browserSandboxEnvironment(): SandboxEnvironment | null {
  if (typeof document === 'undefined' || typeof window === 'undefined' || typeof MessageChannel === 'undefined') return null;
  return {
    createFrame: () => document.createElement('iframe') as unknown as SandboxFrame,
    attach: frame => {
      document.body.appendChild(frame as unknown as HTMLIFrameElement);
    },
    createChannel: () => new MessageChannel() as unknown as SandboxChannel,
  };
}

export const SANDBOX_GRACE_MS = 500;

function previewFailure(error: string, durationMs = 0): CodePreviewExecution {
  return { ok: false, logs: [], returned: false, error, durationMs, truncated: false };
}

export function createSandboxPreviewRunner(environment: SandboxEnvironment | null = browserSandboxEnvironment()): CodePreviewRunner | null {
  if (!environment) return null;
  const workerSource = buildPreviewWorkerSource();
  return request =>
    new Promise<CodePreviewExecution>(resolve => {
      let payload: CodePreviewRequest;
      try {
        payload = {
          code: request.code,
          input: JSON.parse(JSON.stringify(request.input === undefined ? null : request.input)) as unknown,
          limits: { ...request.limits },
        };
      } catch {
        resolve(previewFailure('Preview input is not JSON serializable'));
        return;
      }
      const channel = environment.createChannel();
      if (!channel) {
        resolve(previewFailure('Isolated preview is not available in this browser'));
        return;
      }
      const startedAt = Date.now();
      const frame = environment.createFrame();
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.setAttribute('aria-hidden', 'true');
      frame.setAttribute('tabindex', '-1');
      frame.setAttribute('title', 'Code preview sandbox');
      frame.setAttribute('style', 'display:none');
      frame.srcdoc = buildSandboxSrcdoc(workerSource);
      const port = channel.port1;
      let settled = false;
      const stopped = () => previewFailure(`Preview stopped after ${request.limits.timeoutMs} ms`, Date.now() - startedAt);
      const settle = (result: CodePreviewExecution) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        port.onmessage = null;
        port.close();
        frame.remove();
        resolve(result);
      };
      const timer = setTimeout(() => settle(stopped()), request.limits.timeoutMs + SANDBOX_GRACE_MS);
      port.onmessage = event => {
        const reply = event.data;
        const row = reply !== null && typeof reply === 'object' ? (reply as Record<string, unknown>) : {};
        if (row.kind === 'timeout') {
          settle(stopped());
          return;
        }
        if (row.kind === 'failure') {
          settle(previewFailure(typeof row.error === 'string' ? row.error.slice(0, request.limits.maxLogChars) : 'Preview failed', Date.now() - startedAt));
          return;
        }
        const execution = row.kind === 'execution' ? normalizeExecution(row.execution, request.limits) : null;
        settle(execution ?? previewFailure('Preview returned an invalid result', Date.now() - startedAt));
      };
      frame.addEventListener(
        'load',
        () => {
          if (settled) return;
          const target = frame.contentWindow;
          if (!target) {
            settle(previewFailure('Isolated preview could not start'));
            return;
          }
          target.postMessage({ type: SANDBOX_HANDSHAKE, request: payload }, '*', [channel.port2]);
        },
        { once: true },
      );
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

export async function runCodePreviewGuarded(
  source: string,
  language: CodeLanguage,
  input: unknown,
  options: {
    readonly flush: (source: string) => void;
    readonly runner?: CodePreviewRunner | null;
    readonly loadTypeScript?: TypeScriptLoader;
  },
): Promise<CodePreviewResult> {
  options.flush(source);
  try {
    return await runCodePreview(source, language, input, {
      ...(options.runner === undefined ? {} : { runner: options.runner }),
      ...(options.loadTypeScript ? { loadTypeScript: options.loadTypeScript } : {}),
    });
  } catch {
    return {
      stage: 'unavailable',
      ok: false,
      error:
        language === 'typescript'
          ? 'The TypeScript part could not be loaded, so the preview could not run. Try again, or switch to JavaScript.'
          : 'This code could not be read, so the preview could not run.',
    };
  }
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

export type CodePreviewInputState =
  | { readonly kind: 'omitted'; readonly value: null }
  | { readonly kind: 'literal'; readonly value: unknown }
  | { readonly kind: 'bound_pinned'; readonly expr: string; readonly value: unknown; readonly error?: string }
  | { readonly kind: 'bound_unpinned'; readonly expr: string; readonly value: null; readonly sourceId?: string };

type PreviewScopeData = {
  trigger: unknown;
  steps: Record<string, { output: unknown }>;
  vars: Record<string, unknown>;
  loop?: { item: unknown; index: number; length: number };
};

type PreviewScope = {
  readonly data: PreviewScopeData;
  readonly hasPinnedTrigger: boolean;
  readonly pinnedStepIds: ReadonlySet<string>;
  readonly hasLoopSample: boolean;
  readonly loopSourceId?: string;
};

type EvaluatedBoundExpr =
  | { readonly kind: 'ok'; readonly value: unknown }
  | { readonly kind: 'unpinned'; readonly sourceId?: string }
  | { readonly kind: 'error'; readonly error: string };

interface ExpandedFlowGraph {
  readonly nodes: readonly StudioNode[];
  readonly nodeById: ReadonlyMap<string, StudioNode>;
  readonly edges: ReadonlyArray<{ readonly from: string; readonly port: string; readonly to: string }>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStudioNodeLike(value: unknown): value is StudioNode {
  return isPlainObject(value) && typeof value.id === 'string' && typeof value.type === 'string';
}

function expandFlowGraph(flow: StudioFlow): ExpandedFlowGraph {
  const nodes: StudioNode[] = [];
  const nodeById = new Map<string, StudioNode>();
  const edges: Array<{ from: string; port: string; to: string }> = flow.edges.map(edge => ({
    from: edge.from,
    port: edge.port,
    to: edge.to,
  }));

  const visitNode = (node: StudioNode, depth: number): void => {
    if (depth > 16) return;
    nodes.push(node);
    if (!nodeById.has(node.id)) nodeById.set(node.id, node);
    if (node.type !== 'for_each' || node.body === undefined || node.body === null) return;

    let bodyNodes: StudioNode[] = [];
    let bodyEdges: Array<{ from: string; port: string; to: string }> = [];
    let explicitEntry: string | undefined;

    if (Array.isArray(node.body)) {
      bodyNodes = node.body.filter(isStudioNodeLike);
      for (let i = 1; i < bodyNodes.length; i += 1) {
        bodyEdges.push({ from: bodyNodes[i - 1]!.id, port: 'out', to: bodyNodes[i]!.id });
      }
      explicitEntry = bodyNodes[0]?.id;
    } else if (isPlainObject(node.body) && Array.isArray(node.body.nodes)) {
      bodyNodes = node.body.nodes.filter(isStudioNodeLike);
      if (Array.isArray(node.body.edges)) {
        bodyEdges = node.body.edges
          .filter(
            (edge): edge is { from: string; port: string; to: string } =>
              isPlainObject(edge) &&
              typeof edge.from === 'string' &&
              typeof edge.port === 'string' &&
              typeof edge.to === 'string',
          )
          .map(edge => ({ from: edge.from, port: edge.port, to: edge.to }));
      } else {
        for (let i = 1; i < bodyNodes.length; i += 1) {
          bodyEdges.push({ from: bodyNodes[i - 1]!.id, port: 'out', to: bodyNodes[i]!.id });
        }
      }
      explicitEntry = typeof node.body.entry === 'string' ? node.body.entry : bodyNodes[0]?.id;
    }

    if (bodyNodes.length === 0) return;

    const hasExplicitEntryEdge = bodyEdges.some(edge => edge.from === node.id);
    if (hasExplicitEntryEdge) {
      for (const edge of bodyEdges) {
        if (edge.from === node.id) {
          edges.push({ from: node.id, port: 'item', to: edge.to });
        } else {
          edges.push(edge);
        }
      }
    } else {
      if (explicitEntry && bodyNodes.some(child => child.id === explicitEntry)) {
        edges.push({ from: node.id, port: 'item', to: explicitEntry });
      }
      edges.push(...bodyEdges);
    }

    for (const child of bodyNodes) {
      visitNode(child, depth + 1);
    }
  };

  for (const node of flow.nodes) {
    visitNode(node, 0);
  }

  return { nodes, nodeById, edges };
}

function collectUpstreamIdsInGraph(graph: ExpandedFlowGraph, targetId: string): Set<string> {
  const incoming = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const list = incoming.get(edge.to) ?? [];
    list.push(edge.from);
    incoming.set(edge.to, list);
  }
  const seen = new Set<string>([targetId]);
  const queue = [targetId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const prev of incoming.get(current) ?? []) {
      if (!seen.has(prev)) {
        seen.add(prev);
        queue.push(prev);
      }
    }
  }
  seen.delete(targetId);
  return seen;
}

function findEnclosingLoopsInGraph(
  flow: StudioFlow,
  graph: ExpandedFlowGraph,
  targetId: string,
): StudioNode[] {
  if (targetId === flow.trigger.id) return [];
  const forEachNodes = graph.nodes.filter(node => node.type === 'for_each');
  if (forEachNodes.length === 0) return [];

  const outgoing = new Map<string, Array<{ from: string; port: string; to: string }>>();
  const incoming = new Map<string, Array<{ from: string; port: string; to: string }>>();
  for (const edge of graph.edges) {
    const outList = outgoing.get(edge.from) ?? [];
    outList.push(edge);
    outgoing.set(edge.from, outList);
    const inList = incoming.get(edge.to) ?? [];
    inList.push(edge);
    incoming.set(edge.to, inList);
  }

  const distToTarget = new Map<string, number>([[targetId, 0]]);
  const revQueue = [targetId];
  while (revQueue.length > 0) {
    const current = revQueue.shift()!;
    const dist = distToTarget.get(current)!;
    for (const edge of incoming.get(current) ?? []) {
      if (!distToTarget.has(edge.from)) {
        distToTarget.set(edge.from, dist + 1);
        revQueue.push(edge.from);
      }
    }
  }

  const enclosing: Array<{ node: StudioNode; fromBody: Set<string>; distance: number }> = [];
  for (const loop of forEachNodes) {
    if (loop.id === targetId) continue;
    const itemTargets = (outgoing.get(loop.id) ?? [])
      .filter(edge => edge.port === 'item' || edge.port === 'body')
      .map(edge => edge.to);
    if (itemTargets.length === 0) continue;

    const fromBody = new Set<string>();
    const queue = [...itemTargets];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (fromBody.has(current)) continue;
      fromBody.add(current);
      for (const edge of outgoing.get(current) ?? []) {
        if (edge.to !== loop.id && !fromBody.has(edge.to)) queue.push(edge.to);
      }
    }
    if (!fromBody.has(targetId)) continue;

    const reachableWithoutBody = new Set<string>();
    const bypassQueue = [flow.trigger.id];
    while (bypassQueue.length > 0) {
      const current = bypassQueue.shift()!;
      if (reachableWithoutBody.has(current)) continue;
      reachableWithoutBody.add(current);
      for (const edge of outgoing.get(current) ?? []) {
        if (edge.from === loop.id && (edge.port === 'item' || edge.port === 'body')) continue;
        if (!reachableWithoutBody.has(edge.to)) bypassQueue.push(edge.to);
      }
    }
    if (!reachableWithoutBody.has(targetId)) {
      enclosing.push({
        node: loop,
        fromBody,
        distance: distToTarget.get(loop.id) ?? Number.MAX_SAFE_INTEGER,
      });
    }
  }

  enclosing.sort((a, b) => {
    const aContainsB = a.fromBody.has(b.node.id);
    const bContainsA = b.fromBody.has(a.node.id);
    if (aContainsB && !bContainsA) return -1;
    if (bContainsA && !aContainsB) return 1;
    return b.distance - a.distance;
  });

  return enclosing.map(entry => entry.node);
}

function findMissingPinnedSource(
  parsed: ParsedKernelExpr,
  flow: StudioFlow,
  scope: PreviewScope,
): { readonly unpinned: true; readonly sourceId?: string } | { readonly unpinned: false } {
  for (const segments of parsed.paths) {
    const root = segments[0];
    if (root === 'trigger') {
      if (!scope.hasPinnedTrigger) {
        return { unpinned: true, sourceId: flow.trigger.id };
      }
    } else if (root === 'steps' && segments.length >= 2) {
      const stepId = segments[1]!;
      if (!scope.pinnedStepIds.has(stepId)) {
        return { unpinned: true, sourceId: stepId };
      }
    } else if (root === 'loop') {
      if (!scope.hasLoopSample) {
        return {
          unpinned: true,
          ...(scope.loopSourceId ? { sourceId: scope.loopSourceId } : {}),
        };
      }
    }
  }
  return { unpinned: false };
}

function evaluateBoundExpr(expr: string, flow: StudioFlow, scope: PreviewScope): EvaluatedBoundExpr {
  let parsed: ParsedKernelExpr;
  try {
    parsed = parseKernelExpr(expr);
  } catch (err) {
    return {
      kind: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const missing = findMissingPinnedSource(parsed, flow, scope);
  if (missing.unpinned) {
    return {
      kind: 'unpinned',
      ...(missing.sourceId ? { sourceId: missing.sourceId } : {}),
    };
  }

  try {
    const evaluated = evaluateKernelExpr(expr, scope.data);
    return { kind: 'ok', value: evaluated === undefined ? null : evaluated };
  } catch (err) {
    return {
      kind: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function buildPinnedStepsForNode(
  flow: StudioFlow,
  graph: ExpandedFlowGraph,
  targetId: string,
  excludedLoopIds: ReadonlySet<string>,
): { steps: Record<string, { output: unknown }>; pinnedStepIds: Set<string> } {
  const pins = flow.pinData ?? {};
  const steps: Record<string, { output: unknown }> = {};
  const pinnedStepIds = new Set<string>();
  for (const id of collectUpstreamIdsInGraph(graph, targetId)) {
    if (id === flow.trigger.id || excludedLoopIds.has(id) || !Object.hasOwn(pins, id)) continue;
    steps[id] = { output: pins[id] };
    pinnedStepIds.add(id);
  }
  return { steps, pinnedStepIds };
}

function buildPreviewScope(flow: StudioFlow, graph: ExpandedFlowGraph, nodeId: string): PreviewScope {
  const pins = flow.pinData ?? {};
  const hasPinnedTrigger = Object.hasOwn(pins, flow.trigger.id);
  const triggerValue = hasPinnedTrigger
    ? normalizeExplicitProviderWebhookSample(flow.trigger, pins[flow.trigger.id])
    : undefined;
  const vars: Record<string, unknown> = {};

  const enclosingLoops = findEnclosingLoopsInGraph(flow, graph, nodeId);
  let currentLoop: { item: unknown; index: number; length: number } | undefined;
  let hasLoopSample = false;
  let loopSourceId: string | undefined;

  const activeOuterLoopIds = new Set<string>();
  for (const loopNode of enclosingLoops) {
    const { steps: loopSteps, pinnedStepIds: loopPinnedStepIds } = buildPinnedStepsForNode(
      flow,
      graph,
      loopNode.id,
      activeOuterLoopIds,
    );
    const loopEvalScope: PreviewScope = {
      data: {
        trigger: triggerValue,
        steps: loopSteps,
        vars,
        ...(currentLoop ? { loop: currentLoop } : {}),
      },
      hasPinnedTrigger,
      pinnedStepIds: loopPinnedStepIds,
      hasLoopSample,
      ...(loopSourceId ? { loopSourceId } : {}),
    };

    const rawItems = loopNode.items ?? loopNode.collection ?? loopNode.input;
    let items: unknown = undefined;
    let missingSourceId: string | undefined;
    if (Array.isArray(rawItems)) {
      items = resolveInputValue(rawItems, flow, loopEvalScope, 0);
    } else if (isCodeInputExpr(rawItems)) {
      const evaluated = evaluateBoundExpr(rawItems.$expr.trim(), flow, loopEvalScope);
      if (evaluated.kind === 'ok') {
        items = evaluated.value;
      } else if (evaluated.kind === 'unpinned') {
        missingSourceId = evaluated.sourceId;
      }
    }

    if (Array.isArray(items) && items.length > 0) {
      currentLoop = { item: items[0], index: 0, length: items.length };
      hasLoopSample = true;
      loopSourceId = loopNode.id;
    } else {
      currentLoop = undefined;
      hasLoopSample = false;
      loopSourceId = missingSourceId ?? loopNode.id;
    }
    activeOuterLoopIds.add(loopNode.id);
  }

  const { steps, pinnedStepIds } = buildPinnedStepsForNode(flow, graph, nodeId, activeOuterLoopIds);
  const baseData: PreviewScopeData = {
    trigger: triggerValue,
    steps,
    vars,
    ...(currentLoop ? { loop: currentLoop } : {}),
  };

  return {
    data: baseData,
    hasPinnedTrigger,
    pinnedStepIds,
    hasLoopSample,
    ...(loopSourceId ? { loopSourceId } : {}),
  };
}

function resolveInputValue(value: unknown, flow: StudioFlow, scope: PreviewScope, depth: number): unknown {
  if (isCodeInputExpr(value)) {
    const evaluated = evaluateBoundExpr(value.$expr.trim(), flow, scope);
    return evaluated.kind === 'ok' ? evaluated.value : null;
  }
  if (depth > 16 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => resolveInputValue(item, flow, scope, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (!FORBIDDEN_PATH_KEYS.has(key)) out[key] = resolveInputValue((value as Record<string, unknown>)[key], flow, scope, depth + 1);
  }
  return out;
}

export function resolveCodePreviewInput(flow: StudioFlow, nodeId: string): CodePreviewInputState {
  const graph = expandFlowGraph(flow);
  const node = graph.nodeById.get(nodeId);
  if (!node || node.input === undefined) {
    return { kind: 'omitted', value: null };
  }
  const scope = buildPreviewScope(flow, graph, nodeId);
  if (isCodeInputExpr(node.input)) {
    const expr = node.input.$expr.trim();
    const evaluated = evaluateBoundExpr(expr, flow, scope);
    if (evaluated.kind === 'unpinned') {
      return {
        kind: 'bound_unpinned',
        expr,
        value: null,
        ...(evaluated.sourceId ? { sourceId: evaluated.sourceId } : {}),
      };
    }
    if (evaluated.kind === 'error') {
      return {
        kind: 'bound_pinned',
        expr,
        value: null,
        error: evaluated.error,
      };
    }
    return {
      kind: 'bound_pinned',
      expr,
      value: evaluated.value,
    };
  }
  return {
    kind: 'literal',
    value: resolveInputValue(node.input, flow, scope, 0),
  };
}

export function buildPreviewInput(flow: StudioFlow, nodeId: string): unknown {
  return resolveCodePreviewInput(flow, nodeId).value;
}

export function formatReturnJson(json: string): string {
  try {
    return JSON.stringify(JSON.parse(json), null, 2);
  } catch {
    return json;
  }
}
