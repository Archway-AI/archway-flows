import { randomBytes } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import { canonicalizeJson, scanRawSecrets } from '@archwayai/flows-config';

export const DEFAULT_API_CODE_EVALUATOR_TIMEOUT_MS = 150;
export const DEFAULT_API_CODE_EVALUATOR_MAX_OUTPUT_BYTES = 256 * 1024;
export const DEFAULT_API_CODE_EVALUATOR_MAX_SOURCE_BYTES = 512 * 1024;
export const DEFAULT_API_CODE_EVALUATOR_MAX_INPUT_BYTES = 512 * 1024;

const MAX_LEXER_NESTING = 64;
const MAX_OUTPUT_DEPTH = 64;
const MAX_OUTPUT_VALUES = 100_000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type SimulationCodeEvaluator = (
  node: Readonly<Record<string, unknown>>,
  input: unknown,
) => unknown | Promise<unknown>;

export interface ApiBoundedCodeEvaluatorOptions {
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly maxSourceBytes?: number;
  readonly maxInputBytes?: number;
}

type TokenKind =
  | 'whitespace'
  | 'comment'
  | 'string'
  | 'regex'
  | 'number'
  | 'keyword'
  | 'identifier'
  | 'punctuation';

interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly start: number;
  readonly unterminated?: boolean;
}

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete',
  'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in',
  'instanceof', 'let', 'new', 'null', 'of', 'return', 'switch', 'this', 'throw', 'true', 'try',
  'typeof', 'undefined', 'var', 'void', 'while', 'yield',
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new', 'of', 'return', 'throw',
  'typeof', 'void', 'yield',
]);

const OPERATORS = [
  '===', '!==', '...', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=',
  '-=', '*=', '/=',
];

const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch);
const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch);
const isDigit = (ch: string): boolean => /[0-9]/.test(ch);

class LexerNestingError extends Error {}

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
    if (ch === '\\') {
      index += 2;
    } else if (ch === '`') {
      return { end: index + 1, unterminated: false };
    } else if (ch === '$' && source[index + 1] === '{') {
      const inner = lexSource(source, index + 2, true, depth + 1);
      if (!inner.closed || inner.tokens.some(token => token.unterminated)) {
        return { end: source.length, unterminated: true };
      }
      index = inner.end;
    } else {
      index += 1;
    }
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
    } else if (ch === '/') {
      index += 1;
      while (index < source.length && isIdentPart(source[index]!)) index += 1;
      return index;
    }
    index += 1;
  }
  return -1;
}

function regexAllowedAfter(previous: Token | undefined): boolean {
  if (!previous) return true;
  if (previous.kind === 'punctuation') {
    return !(previous.text === ')' || previous.text === ']' || previous.text === '}');
  }
  if (previous.kind === 'keyword') return REGEX_PRECEDING_KEYWORDS.has(previous.text);
  return false;
}

function lexSource(
  source: string,
  start: number,
  closeTemplate: boolean,
  depth: number,
): { tokens: Token[]; end: number; closed: boolean } {
  if (depth > MAX_LEXER_NESTING) throw new LexerNestingError();
  const tokens: Token[] = [];
  let index = start;
  let previous: Token | undefined;
  let braces = 0;

  const push = (kind: TokenKind, end: number, unterminated?: boolean) => {
    const token: Token = {
      kind,
      text: source.slice(index, end),
      start: index,
      ...(unterminated ? { unterminated } : {}),
    };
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
    } else if (ch === '/' && next === '/') {
      let end = index;
      while (end < source.length && source[end] !== '\n') end += 1;
      push('comment', end);
    } else if (ch === '/' && next === '*') {
      const close = source.indexOf('*/', index + 2);
      push('comment', close === -1 ? source.length : close + 2, close === -1);
    } else if (ch === '"' || ch === "'") {
      const scanned = scanQuoted(source, index);
      push('string', scanned.end, scanned.unterminated);
    } else if (ch === '`') {
      const scanned = scanTemplate(source, index, depth);
      push('string', scanned.end, scanned.unterminated);
    } else if (ch === '/' && regexAllowedAfter(previous)) {
      const regexEnd = scanRegex(source, index);
      if (regexEnd !== -1) {
        push('regex', regexEnd);
      } else {
        const operator = OPERATORS.find(candidate => source.startsWith(candidate, index));
        push('punctuation', index + (operator ? operator.length : 1));
      }
    } else if (isDigit(ch) || (ch === '.' && next !== undefined && isDigit(next))) {
      let end = index + 1;
      while (end < source.length && /[0-9A-Za-z_.]/.test(source[end]!)) end += 1;
      push('number', end);
    } else if (isIdentStart(ch)) {
      let end = index + 1;
      while (end < source.length && isIdentPart(source[end]!)) end += 1;
      const word = source.slice(index, end);
      push(KEYWORDS.has(word) ? 'keyword' : 'identifier', end);
    } else {
      if (closeTemplate && ch === '}' && braces === 0) {
        return { tokens, end: index + 1, closed: true };
      }
      if (closeTemplate && ch === '{') braces += 1;
      else if (closeTemplate && ch === '}') braces -= 1;
      const operator = OPERATORS.find(candidate => source.startsWith(candidate, index));
      push('punctuation', index + (operator ? operator.length : 1));
    }
  }
  return { tokens, end: source.length, closed: false };
}

interface DefaultExportSpec {
  readonly start: number;
  readonly end: number;
  readonly name?: string;
  readonly nextKind: 'function' | 'class' | 'expression';
}

interface PreparedModuleSource {
  readonly mode: 'esm_default' | 'script_or_cjs';
  readonly body: string;
  readonly entryName?: string;
}

function closingParenIndex(tokens: readonly Token[], open: number): number {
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

function prepareJsSource(source: string, defaultBindingName: string): PreparedModuleSource {
  let tokens: Token[];
  try {
    tokens = lexSource(source, 0, false, 0).tokens;
  } catch (err) {
    if (err instanceof LexerNestingError || err instanceof RangeError) {
      throw new Error('CODE_COMPILATION_FAILED');
    }
    throw err;
  }
  for (const token of tokens) {
    if (token.unterminated) throw new Error('CODE_COMPILATION_FAILED');
  }

  const significant = tokens.filter(token => token.kind !== 'whitespace' && token.kind !== 'comment');
  const delimiterStack: string[] = [];
  let defaultExport: DefaultExportSpec | undefined;

  for (let index = 0; index < significant.length; index += 1) {
    const token = significant[index]!;
    const previous = significant[index - 1];
    const after = significant[index + 1];

    if (token.kind === 'punctuation') {
      if (token.text === '(' || token.text === '[' || token.text === '{') {
        delimiterStack.push(token.text);
        if (delimiterStack.length > 128) throw new Error('CODE_COMPILATION_FAILED');
        continue;
      }
      if (token.text === ')' || token.text === ']' || token.text === '}') {
        const expected = token.text === ')' ? '(' : token.text === ']' ? '[' : '{';
        if (delimiterStack.pop() !== expected) {
          throw new Error('CODE_COMPILATION_FAILED');
        }
        continue;
      }
    }

    if (previous?.text === '.' || previous?.text === '?.') continue;

    if (token.kind === 'keyword' && token.text === 'import') {
      if (after?.text === '(') {
        if (significant[closingParenIndex(significant, index + 1) + 1]?.text === '{') continue;
        throw new Error('CODE_DISALLOWED_IMPORT');
      }
      if (delimiterStack.length === 0 && after?.text !== '.') {
        throw new Error('CODE_DISALLOWED_IMPORT');
      }
      continue;
    }

    if (token.kind === 'keyword' && token.text === 'export') {
      if (delimiterStack.length !== 0) continue;
      if (!after || after.text !== 'default') {
        throw new Error('CODE_DISALLOWED_EXPORT');
      }
      if (defaultExport) {
        throw new Error('CODE_COMPILATION_FAILED');
      }
      const target = significant[index + 2];
      const isFunction =
        target?.text === 'function' ||
        (target?.text === 'async' && significant[index + 3]?.text === 'function');
      const fnIdx = target?.text === 'async' ? index + 3 : index + 2;
      const nameToken =
        significant[fnIdx + 1]?.text === '*' ? significant[fnIdx + 2] : significant[fnIdx + 1];
      const name = isFunction && nameToken?.kind === 'identifier' ? nameToken.text : undefined;
      defaultExport = {
        start: token.start,
        end: after.start + after.text.length,
        ...(name ? { name } : {}),
        nextKind: isFunction ? 'function' : target?.text === 'class' ? 'class' : 'expression',
      };
    }
  }

  if (delimiterStack.length !== 0) {
    throw new Error('CODE_COMPILATION_FAILED');
  }

  if (!defaultExport) {
    return { mode: 'script_or_cjs', body: source };
  }
  if (defaultExport.nextKind === 'class') {
    throw new Error('CODE_COMPILATION_FAILED');
  }
  const head = source.slice(0, defaultExport.start);
  const tail = source.slice(defaultExport.end);
  if (defaultExport.name) {
    return {
      mode: 'esm_default',
      body: `${head}${tail}`,
      entryName: defaultExport.name,
    };
  }
  return {
    mode: 'esm_default',
    body: `var ${defaultBindingName};\n${head}${defaultBindingName} =${tail}`,
    entryName: defaultBindingName,
  };
}

function stripTypeScriptIfNeeded(source: string, language: unknown): string {
  if (language !== 'typescript' && language !== 'ts') return source;
  try {
    return stripTypeScriptTypes(source, { mode: 'strip' });
  } catch {
    try {
      const wrappedPrefix = 'function __archway_ts_wrap__(input: unknown) {\n';
      const wrappedSuffix = '\n}';
      const stripped = stripTypeScriptTypes(`${wrappedPrefix}${source}${wrappedSuffix}`, { mode: 'strip' });
      const open = stripped.indexOf('{');
      const close = stripped.lastIndexOf('}');
      if (open !== -1 && close > open) {
        return stripped.slice(open + 1, close);
      }
    } catch {
      // fall through
    }
    throw new Error('CODE_COMPILATION_FAILED');
  }
}

function safeJsStringLiteral(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function isEvaluableSimulationCodeNode(node: Readonly<Record<string, unknown>>): boolean {
  if (node.type !== 'code') return false;
  if (typeof node.code !== 'string') return false;
  if (node.runMode !== undefined && node.runMode !== 'live') return false;
  const lang = node.language;
  return (
    lang === undefined ||
    lang === 'javascript' ||
    lang === 'js' ||
    lang === 'typescript' ||
    lang === 'ts'
  );
}

function assertSafeCanonicalOutput(value: unknown, depth = 0): void {
  if (depth > MAX_OUTPUT_DEPTH) throw new Error('CODE_INVALID_OUTPUT');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER || Object.is(value, -0)) {
      throw new Error('CODE_INVALID_OUTPUT');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertSafeCanonicalOutput(item, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k)) throw new Error('CODE_UNSAFE_OUTPUT_KEY');
      assertSafeCanonicalOutput(v, depth + 1);
    }
    return;
  }
  throw new Error('CODE_INVALID_OUTPUT');
}

function buildVmScriptSource(params: {
  readonly prepared: PreparedModuleSource;
  readonly inputJson: string;
  readonly maxOutputBytes: number;
  readonly nonce: string;
}): string {
  const p = `__aw_${params.nonce}_`;
  const noDirect = `${p}no_direct`;
  const inputVar = `${p}input`;
  const serializeFn = `${p}serialize`;
  const okPrefix = safeJsStringLiteral(`${params.nonce}:ok:`);
  const errPrefix = safeJsStringLiteral(`${params.nonce}:err:`);
  const inputLiteral = safeJsStringLiteral(params.inputJson);

  const userInvocation =
    params.prepared.mode === 'esm_default'
      ? [
          `const ${p}run = (function (${p}arg) {`,
          '  "use strict";',
          params.prepared.body,
          `; if (typeof ${params.prepared.entryName} !== "function") { throw new ${p}TypeError("CODE_INVALID_EXPORT"); }`,
          `  return ${params.prepared.entryName}(${p}arg);`,
          '});',
          `${p}result = ${p}run(${inputVar});`,
        ].join('\n')
      : [
          `const ${p}exports = ${p}ObjectCreate(null);`,
          `const ${p}module = { exports: ${p}exports };`,
          `const ${p}direct = (function (module, exports) {`,
          '  "use strict";',
          `  return (function (input) {`,
          params.prepared.body,
          '; if (typeof run === "function") { return run(input); }',
          `  return ${noDirect};`,
          `  })(${inputVar});`,
          `})(${p}module, ${p}exports);`,
          `if (${p}direct !== ${noDirect}) {`,
          `  ${p}result = ${p}direct;`,
          '} else {',
          `  const ${p}mod = ${p}module.exports;`,
          `  if (typeof ${p}mod === "function") {`,
          `    ${p}result = ${p}mod(${inputVar});`,
          `  } else if (${p}mod !== null && typeof ${p}mod === "object") {`,
          `    if (typeof ${p}mod.default === "function") {`,
          `      ${p}result = ${p}mod.default(${inputVar});`,
          `    } else if (typeof ${p}mod.run === "function") {`,
          `      ${p}result = ${p}mod.run(${inputVar});`,
          '    } else {',
          `      ${p}result = undefined;`,
          '    }',
          '  } else {',
          `    ${p}result = undefined;`,
          '  }',
          '}',
        ].join('\n');

  return [
    '(function () {',
    '  "use strict";',
    `  const ${p}JSONParse = JSON.parse;`,
    `  const ${p}JSONStringify = JSON.stringify;`,
    `  const ${p}ObjectCreate = Object.create;`,
    `  const ${p}ObjectFreeze = Object.freeze;`,
    `  const ${p}ObjectProto = Object.prototype;`,
    `  const ${p}ArrayProto = Array.prototype;`,
    `  const ${p}ArrayIsArray = Array.isArray;`,
    `  const ${p}GetProto = Object.getPrototypeOf;`,
    `  const ${p}GetOwnNames = Object.getOwnPropertyNames;`,
    `  const ${p}GetOwnSymbols = Object.getOwnPropertySymbols;`,
    `  const ${p}GetOwnDesc = Object.getOwnPropertyDescriptor;`,
    `  const ${p}NumberIsFinite = Number.isFinite;`,
    `  const ${p}MaxSafeInt = Number.MAX_SAFE_INTEGER;`,
    `  const ${p}MathAbs = Math.abs;`,
    `  const ${p}ObjectIs = Object.is;`,
    `  const ${p}Symbol = Symbol;`,
    `  const ${p}Error = Error;`,
    `  const ${p}TypeError = TypeError;`,
    `  const ${p}CharCodeAt = Function.prototype.call.bind(String.prototype.charCodeAt);`,
    `  const ${p}MaxBytes = ${params.maxOutputBytes};`,
    `  const ${p}MaxDepth = ${MAX_OUTPUT_DEPTH};`,
    `  const ${p}MaxValues = ${MAX_OUTPUT_VALUES};`,
    `  const ${noDirect} = ${p}Symbol("no_direct");`,
    // Remove context global escapes/non-deterministic host handles before executing user code.
    '  try { delete this.globalThis; } catch {}',
    '  try { delete this.eval; } catch {}',
    '  try { delete this.WebAssembly; } catch {}',
    '  try { delete this.console; } catch {}',
    '  try { delete this.SharedArrayBuffer; } catch {}',
    '  try { delete this.Atomics; } catch {}',
    '  try { delete this.FinalizationRegistry; } catch {}',
    '  try { delete this.WeakRef; } catch {}',
    `  const ${p}utf8Bytes = function (str) {`,
    '    let bytes = 0;',
    '    for (let i = 0; i < str.length; i += 1) {',
    `      const code = ${p}CharCodeAt(str, i);`,
    '      if (code <= 0x7f) bytes += 1;',
    '      else if (code <= 0x7ff) bytes += 2;',
    '      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {',
    `        const next = ${p}CharCodeAt(str, i + 1);`,
    '        if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i += 1; } else { bytes += 3; }',
    '      } else bytes += 3;',
    '    }',
    '    return bytes;',
    '  };',
    `  const ${p}deepFreeze = function (value) {`,
    '    if (value === null || typeof value !== "object") return value;',
    `    const names = ${p}GetOwnNames(value);`,
    '    for (let i = 0; i < names.length; i += 1) {',
    `      const desc = ${p}GetOwnDesc(value, names[i]);`,
    `      if (desc && "value" in desc) ${p}deepFreeze(desc.value);`,
    '    }',
    `    return ${p}ObjectFreeze(value);`,
    '  };',
    `  const ${serializeFn} = function (root) {`,
    '    let usedBytes = 0;',
    '    let visited = 0;',
    `    const ancestors = ${p}ObjectCreate(null);`,
    '    let ancLen = 0;',
    '    const fail = function (code) { const e = new ' + `${p}Error(code); e.${p}code = code; throw e; };`,
    '    const addBytes = function (n) {',
    '      usedBytes += n;',
    `      if (usedBytes > ${p}MaxBytes) fail("CODE_OUTPUT_TOO_LARGE");`,
    '    };',
    '    const visit = function (val, depth) {',
    `      if (depth > ${p}MaxDepth) fail("CODE_INVALID_OUTPUT");`,
    '      visited += 1;',
    `      if (visited > ${p}MaxValues) fail("CODE_OUTPUT_TOO_LARGE");`,
    '      if (val === null) { addBytes(4); return "null"; }',
    '      const t = typeof val;',
    '      if (t === "boolean") { addBytes(val ? 4 : 5); return val ? "true" : "false"; }',
    '      if (t === "number") {',
    `        if (!${p}NumberIsFinite(val) || ${p}MathAbs(val) > ${p}MaxSafeInt || ${p}ObjectIs(val, -0)) fail("CODE_INVALID_OUTPUT");`,
    `        const s = ${p}JSONStringify(val);`,
    '        addBytes(s.length);',
    '        return s;',
    '      }',
    '      if (t === "string") {',
    `        if (val.length + 2 > ${p}MaxBytes - usedBytes) fail("CODE_OUTPUT_TOO_LARGE");`,
    `        const s = ${p}JSONStringify(val);`,
    `        addBytes(${p}utf8Bytes(s));`,
    '        return s;',
    '      }',
    '      if (t !== "object") fail("CODE_INVALID_OUTPUT");',
    '      for (let i = 0; i < ancLen; i += 1) {',
    '        if (ancestors[i] === val) fail("CODE_INVALID_OUTPUT");',
    '      }',
    `      if (${p}GetOwnSymbols(val).length > 0) fail("CODE_INVALID_OUTPUT");`,
    `      const proto = ${p}GetProto(val);`,
    `      if (${p}ArrayIsArray(val)) {`,
    `        if (proto !== ${p}ArrayProto) fail("CODE_INVALID_OUTPUT");`,
    `        const names = ${p}GetOwnNames(val);`,
    '        if (names.length !== val.length + 1) fail("CODE_INVALID_OUTPUT");',
    '        addBytes(2);',
    '        ancestors[ancLen] = val;',
    '        ancLen += 1;',
    '        let out = "[";',
    '        for (let i = 0; i < val.length; i += 1) {',
    '          if (i > 0) { addBytes(1); out += ","; }',
    `          const desc = ${p}GetOwnDesc(val, "" + i);`,
    '          if (!desc || !desc.enumerable || !("value" in desc)) fail("CODE_INVALID_OUTPUT");',
    '          out += visit(desc.value, depth + 1);',
    '        }',
    '        ancLen -= 1;',
    '        ancestors[ancLen] = undefined;',
    '        return out + "]";',
    '      }',
    `      if (proto !== ${p}ObjectProto && proto !== null) fail("CODE_INVALID_OUTPUT");`,
    `      const keys = ${p}GetOwnNames(val);`,
    '      addBytes(2);',
    '      ancestors[ancLen] = val;',
    '      ancLen += 1;',
    '      let out = "{";',
    '      for (let i = 0; i < keys.length; i += 1) {',
    '        const k = keys[i];',
    '        if (k === "__proto__" || k === "constructor" || k === "prototype") fail("CODE_UNSAFE_OUTPUT_KEY");',
    `        const desc = ${p}GetOwnDesc(val, k);`,
    '        if (!desc || !desc.enumerable || !("value" in desc)) fail("CODE_INVALID_OUTPUT");',
    '        if (i > 0) { addBytes(1); out += ","; }',
    `        const keyJson = ${p}JSONStringify(k);`,
    `        addBytes(${p}utf8Bytes(keyJson) + 1);`,
    '        out += keyJson + ":" + visit(desc.value, depth + 1);',
    '      }',
    '      ancLen -= 1;',
    '      ancestors[ancLen] = undefined;',
    '      return out + "}";',
    '    };',
    '    return visit(root, 0);',
    '  };',
    `  const ${inputVar} = ${p}deepFreeze(${p}JSONParse(${inputLiteral}));`,
    '  try {',
    `    let ${p}result;`,
    userInvocation,
    `    const ${p}encoded = ${serializeFn}(${p}result);`,
    `    return ${okPrefix} + ${p}encoded;`,
    '  } catch (err) {',
    `    const ${p}known = err && typeof err === "object" && typeof err.${p}code === "string" ? err.${p}code : null;`,
    `    if (${p}known) return ${errPrefix} + ${p}known;`,
    `    const ${p}msg = err && typeof err === "object" && typeof err.message === "string" ? err.message : "";`,
    `    if (${p}msg === "CODE_INVALID_EXPORT") return ${errPrefix} + "CODE_INVALID_EXPORT";`,
    `    return ${errPrefix} + "CODE_RUNTIME_ERROR";`,
    '  }',
    '}).call(this);',
  ].join('\n');
}

function isVmTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; message?: unknown };
  if (rec.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return true;
  return typeof rec.message === 'string' && /timed out/i.test(rec.message);
}

export function createApiBoundedCodeEvaluator(
  options: ApiBoundedCodeEvaluatorOptions = {},
): SimulationCodeEvaluator {
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.max(1, Math.min(Math.trunc(options.timeoutMs), 5_000))
      : DEFAULT_API_CODE_EVALUATOR_TIMEOUT_MS;
  const maxOutputBytes =
    typeof options.maxOutputBytes === 'number' && Number.isFinite(options.maxOutputBytes) && options.maxOutputBytes > 0
      ? Math.trunc(options.maxOutputBytes)
      : DEFAULT_API_CODE_EVALUATOR_MAX_OUTPUT_BYTES;
  const maxSourceBytes =
    typeof options.maxSourceBytes === 'number' && Number.isFinite(options.maxSourceBytes) && options.maxSourceBytes > 0
      ? Math.trunc(options.maxSourceBytes)
      : DEFAULT_API_CODE_EVALUATOR_MAX_SOURCE_BYTES;
  const maxInputBytes =
    typeof options.maxInputBytes === 'number' && Number.isFinite(options.maxInputBytes) && options.maxInputBytes > 0
      ? Math.trunc(options.maxInputBytes)
      : DEFAULT_API_CODE_EVALUATOR_MAX_INPUT_BYTES;

  return function evaluateApiSimulationCode(
    node: Readonly<Record<string, unknown>>,
    input: unknown,
  ): unknown {
    const rawSource = node.code;
    if (typeof rawSource !== 'string' || rawSource.trim().length === 0) {
      throw new Error('CODE_EMPTY');
    }
    if (Buffer.byteLength(rawSource, 'utf8') > maxSourceBytes) {
      throw new Error('CODE_TOO_LARGE');
    }
    const language = node.language;
    if (
      language !== undefined &&
      language !== 'javascript' &&
      language !== 'js' &&
      language !== 'typescript' &&
      language !== 'ts'
    ) {
      throw new Error('CODE_UNSUPPORTED_LANGUAGE');
    }

    let inputJson: string | undefined;
    try {
      inputJson = JSON.stringify(input === undefined ? null : input);
    } catch {
      throw new Error('CODE_INVALID_INPUT');
    }
    if (typeof inputJson !== 'string') {
      throw new Error('CODE_INVALID_INPUT');
    }
    if (Buffer.byteLength(inputJson, 'utf8') > maxInputBytes) {
      throw new Error('CODE_INPUT_TOO_LARGE');
    }

    const nonce = randomBytes(12).toString('hex');
    const jsSource = stripTypeScriptIfNeeded(rawSource, language);
    const prepared = prepareJsSource(jsSource, `__aw_${nonce}_default`);
    const scriptSource = buildVmScriptSource({
      prepared,
      inputJson,
      maxOutputBytes,
      nonce,
    });

    let script: vm.Script;
    try {
      script = new vm.Script(scriptSource, { filename: 'flow-code.js' });
    } catch {
      throw new Error('CODE_COMPILATION_FAILED');
    }

    const context = vm.createContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false },
      microtaskMode: 'afterEvaluate',
    });

    let rawResult: unknown;
    try {
      rawResult = script.runInContext(context, { timeout: timeoutMs });
    } catch (err) {
      if (isVmTimeoutError(err)) {
        throw new Error('CODE_EVALUATION_TIMEOUT');
      }
      throw new Error('CODE_RUNTIME_ERROR');
    }

    if (typeof rawResult !== 'string') {
      throw new Error('CODE_INVALID_OUTPUT');
    }
    const okPrefix = `${nonce}:ok:`;
    const errPrefix = `${nonce}:err:`;
    if (rawResult.startsWith(errPrefix)) {
      const code = rawResult.slice(errPrefix.length);
      throw new Error(code || 'CODE_RUNTIME_ERROR');
    }
    if (!rawResult.startsWith(okPrefix)) {
      throw new Error('CODE_INVALID_OUTPUT');
    }

    const outputJson = rawResult.slice(okPrefix.length);
    if (Buffer.byteLength(outputJson, 'utf8') > maxOutputBytes) {
      throw new Error('CODE_OUTPUT_TOO_LARGE');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(outputJson) as unknown;
    } catch {
      throw new Error('CODE_INVALID_OUTPUT');
    }

    assertSafeCanonicalOutput(parsed);
    if (scanRawSecrets(parsed).length > 0) {
      throw new Error('RAW_SECRET_IN_CODE_OUTPUT');
    }
    try {
      canonicalizeJson(parsed);
    } catch {
      throw new Error('CODE_INVALID_OUTPUT');
    }
    return parsed;
  };
}
