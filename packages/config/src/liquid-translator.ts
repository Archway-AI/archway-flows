import { hasLoneSurrogate } from './canonical-json.js';
import { isValidKernelPath, KERNEL_MAX_EXPR_LEN } from './kernel-expr.js';
import {
  foldConstant,
  foldFilter,
  joinRuns,
  LIQUID_BLANKS,
  LIQUID_DYNAMIC,
  LIQUID_DYNAMIC_LIST,
  LiquidExpansionError,
  probeTexts,
  renderConstant,
  type LiquidFold,
} from './liquid-fold.js';
import { scanRawSecrets } from './secret-scanner.js';

export const LIQUID_MAX_TEMPLATE_CHARS = 16_384;
export const LIQUID_MAX_FILTERS = 16;
export const LIQUID_MAX_OUTPUTS = 128;
export const LIQUID_MAX_VARIABLES = 128;
export const LIQUID_MAX_TAGS = 128;
export const LIQUID_MAX_TAG_DEPTH = 16;
export const LIQUID_MAX_LOOP_ITEMS = 10_000;
const MAX_CONSTANT_CHARS = 2 * LIQUID_MAX_TEMPLATE_CHARS;
const MAX_FOLDED_CHARS = 8 * LIQUID_MAX_TEMPLATE_CHARS;
const MAX_RENDERED_CHARS = 524_288;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const RESERVED_LOCAL_NAMES = new Set(['nil', 'null', 'true', 'false', 'blank', 'empty', 'forloop']);
const LOCAL_VAR_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

export type LiquidTranslationMode = 'expr' | 'quickjs' | 'unsupported';

export interface LiquidTranslation {
  readonly source: string;
  readonly targetKind: LiquidTranslationMode;
  readonly expression?: string;
  readonly jsCode?: string;
  readonly warnings: string[];
}

export type LiquidResolvedPath = string | { readonly path: string; readonly commaSeparatedList: true };

export interface LiquidTranslateOptions {
  readonly resolvePath: (path: string) => LiquidResolvedPath | null;
  readonly nowPath?: string | null;
  readonly normalizePropertyPath?: (segments: readonly string[]) => readonly string[] | null;
}

export interface LiquidTranslateResult {
  readonly mode: LiquidTranslationMode;
  readonly expression?: string;
  readonly jsCode?: string;
  readonly input?: Readonly<Record<string, { readonly $expr: string }>>;
  readonly liquidTranslations: LiquidTranslation[];
}

type ValueKind = 'any' | 'text' | 'number' | 'mixed' | 'list';

interface CompiledValue {
  readonly js: string;
  readonly kind: ValueKind;
  readonly literal?: string;
  readonly fold: LiquidFold;
}

type LiquidToken =
  | { readonly type: 'string'; readonly value: string }
  | { readonly type: 'number'; readonly value: string }
  | { readonly type: 'path'; readonly value: string }
  | { readonly type: 'punctuation'; readonly value: '|' | ':' | ',' };

interface FilterCall {
  readonly name: string;
  readonly args: readonly LiquidToken[];
  readonly allowFalse?: LiquidToken;
}

interface LiquidExpr {
  readonly value: LiquidToken;
  readonly filters: readonly FilterCall[];
}

type ComparisonOp = '==' | '!=' | '<' | '<=' | '>' | '>=' | 'contains';

type ConditionNode =
  | { readonly kind: 'truthy'; readonly value: LiquidToken }
  | { readonly kind: 'compare'; readonly left: LiquidToken; readonly op: ComparisonOp; readonly right: LiquidToken }
  | { readonly kind: 'logical'; readonly op: 'and' | 'or'; readonly left: ConditionNode; readonly right: ConditionNode };

type ForCollection =
  | { readonly kind: 'value'; readonly token: LiquidToken }
  | { readonly kind: 'range'; readonly start: LiquidToken; readonly end: LiquidToken };

type TemplateNode =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'output'; readonly expr: LiquidExpr }
  | {
      readonly kind: 'if';
      readonly branches: readonly { readonly cond: ConditionNode; readonly body: readonly TemplateNode[] }[];
      readonly elseBody?: readonly TemplateNode[];
    }
  | {
      readonly kind: 'unless';
      readonly cond: ConditionNode;
      readonly body: readonly TemplateNode[];
      readonly elseBody?: readonly TemplateNode[];
    }
  | {
      readonly kind: 'for';
      readonly variable: string;
      readonly collection: ForCollection;
      readonly limit?: LiquidToken;
      readonly offset?: LiquidToken;
      readonly reversed: boolean;
      readonly body: readonly TemplateNode[];
      readonly elseBody?: readonly TemplateNode[];
    }
  | { readonly kind: 'assign'; readonly variable: string; readonly expr: LiquidExpr }
  | { readonly kind: 'capture'; readonly variable: string; readonly body: readonly TemplateNode[] }
  | { readonly kind: 'break' }
  | { readonly kind: 'continue' };

class LiquidUnsupportedError extends Error {}
class LiquidCredentialError extends Error {}

const unsupported = (reason: string): never => {
  throw new LiquidUnsupportedError(reason);
};

export function quoteKernelLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}'`;
}

const js = (value: string): string => JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

const PRELUDE: Readonly<Record<string, { readonly code: string; readonly needs: readonly string[] }>> = {
  fail: {
    needs: [],
    code: "const fail = message => { throw new Error('Liquid: ' + message); };",
  },
  text: {
    needs: ['fail'],
    code: [
      'const text = value => {',
      "  if (value === null || value === undefined) return '';",
      "  if (typeof value === 'string') return value;",
      "  if (typeof value === 'boolean') return String(value);",
      "  if (typeof value !== 'number') return fail('a list or object was used where text is required');",
      '  const magnitude = Math.abs(value);',
      '  const exact = Number.isInteger(value) ? Number.isSafeInteger(value) : magnitude >= 0.0001 && magnitude < 1e16;',
      "  return exact ? String(value) : fail('number is outside the exact range');",
      '};',
    ].join('\n'),
  },
  render: {
    needs: ['text'],
    code: "const render = value => (Array.isArray(value) ? value.map(render).join('') : text(value));",
  },
  appendOut: {
    needs: ['fail', 'render'],
    code: `const appendOut = (buf, value) => { const next = buf + render(value); if (next.length > ${MAX_RENDERED_CHARS}) fail('rendered output exceeds size limit'); return next; };`,
  },
  csv: {
    needs: [],
    code: "const csv = value => (typeof value === 'string' ? value.split(',').map(item => item.trim()).filter(item => item !== '') : value);",
  },
  truthy: {
    needs: [],
    code: 'const truthy = value => value !== false && value !== null && value !== undefined;',
  },
  isEmpty: {
    needs: [],
    code: "const isEmpty = value => value === null || value === undefined || value === '' || (Array.isArray(value) ? value.length === 0 : typeof value === 'object' && Object.keys(value).length === 0);",
  },
  isBlank: {
    needs: ['isEmpty'],
    code: "const isBlank = value => value === false || isEmpty(value) || (typeof value === 'string' && value.trim() === '');",
  },
  size: {
    needs: ['fail'],
    code: [
      'const size = value => {',
      '  if (value === null || value === undefined) return 0;',
      "  if (typeof value === 'string') return [...value].length;",
      '  if (Array.isArray(value)) return value.length;',
      "  return typeof value === 'object' ? Object.keys(value).length : fail('size needs text or a list');",
      '};',
    ].join('\n'),
  },
  item: {
    needs: ['fail'],
    code: [
      'const item = (value, index) => {',
      '  if (value === null || value === undefined) return null;',
      "  return Array.isArray(value) ? value.at(index) ?? null : fail('first and last need a list');",
      '};',
    ].join('\n'),
  },
  prop: {
    needs: [],
    code: [
      'const prop = (value, key) => {',
      "  if (value === null || value === undefined || typeof value !== 'object') return null;",
      "  if (key === '__proto__' || key === 'prototype' || key === 'constructor') return null;",
      '  return Object.prototype.hasOwnProperty.call(value, key) ? value[key] : null;',
      '};',
    ].join('\n'),
  },
  getPath: {
    needs: ['prop', 'size', 'item'],
    code: [
      'const getPath = (value, path) => {',
      "  let cur = value;",
      "  for (const seg of String(path).split('.')) {",
      "    if (cur === null || cur === undefined) return null;",
      "    if (seg === 'size') cur = size(cur);",
      "    else if (seg === 'first') cur = item(cur, 0);",
      "    else if (seg === 'last') cur = item(cur, -1);",
      '    else cur = prop(cur, seg);',
      '  }',
      '  return cur;',
      '};',
    ].join('\n'),
  },
  numValue: {
    needs: [],
    code: [
      'const numValue = value => {',
      "  if (typeof value === 'number') return Number.isFinite(value) ? value : null;",
      "  if (typeof value === 'string') { const s = value.trim(); if (/^[+-]?(?:\\d+\\.?\\d*|\\.\\d+)$/.test(s)) { const n = Number(s); return Number.isFinite(n) ? n : null; } }",
      '  return null;',
      '};',
    ].join('\n'),
  },
  liquidEq: {
    needs: ['numValue'],
    code: [
      'const liquidEq = (left, right) => {',
      '  if (left === right) return true;',
      '  if ((left === null || left === undefined) && (right === null || right === undefined)) return true;',
      "  if (typeof left === 'boolean' || typeof right === 'boolean') return false;",
      '  const a = numValue(left);',
      '  const b = numValue(right);',
      '  return a !== null && b !== null && a === b;',
      '};',
    ].join('\n'),
  },
  liquidCmp: {
    needs: ['numValue'],
    code: [
      'const liquidCmp = (left, op, right) => {',
      '  const a = numValue(left);',
      '  const b = numValue(right);',
      '  if (a === null || b === null) return false;',
      "  if (op === '<') return a < b;",
      "  if (op === '<=') return a <= b;",
      "  if (op === '>') return a > b;",
      '  return a >= b;',
      '};',
    ].join('\n'),
  },
  liquidContains: {
    needs: ['text', 'liquidEq'],
    code: [
      'const liquidContains = (left, right) => {',
      '  if (left === null || left === undefined) return false;',
      '  if (Array.isArray(left)) return left.some(entry => liquidEq(entry, right));',
      "  if (typeof left === 'string') return left.includes(text(right));",
      '  return false;',
      '};',
    ].join('\n'),
  },
  decimal: {
    needs: ['fail', 'text'],
    code: [
      'const decimal = value => {',
      '  const raw = text(value).trim();',
      '  const parts = /^(-?\\d+)\\.(\\d+)$/.exec(raw);',
      '  const whole = /^[+-]?\\d+/.exec(raw);',
      '  const digits = parts ? Number(parts[1] + parts[2]) : Number(whole ? whole[0] : 0);',
      "  if (!Number.isSafeInteger(digits)) return fail('number is outside the exact range');",
      '  return { digits, scale: parts ? parts[2].length : 0, isFloat: parts !== null };',
      '};',
    ].join('\n'),
  },
  formatFloat: {
    needs: ['fail'],
    code: [
      'const formatFloat = result => {',
      "  if (result === 0) return '0.0';",
      "  if (Math.abs(result) < 0.0001 || Math.abs(result) >= 1e16) return fail('number is outside the exact range');",
      "  return Number.isInteger(result) ? result + '.0' : String(result);",
      '};',
    ].join('\n'),
  },
  calculate: {
    needs: ['fail', 'decimal', 'formatFloat'],
    code: [
      'const calculate = (leftValue, operator, rightValue) => {',
      '  const left = decimal(leftValue);',
      '  const right = decimal(rightValue);',
      '  const isFloat = left.isFloat || right.isFloat;',
      '  const scale = Math.max(left.scale, right.scale);',
      "  const exact = number => (Number.isSafeInteger(number) ? number : fail('number is outside the exact range'));",
      '  const a = exact(left.digits * 10 ** (scale - left.scale));',
      '  const b = exact(right.digits * 10 ** (scale - right.scale));',
      "  if ((operator === '/' || operator === '%') && b === 0) return fail('divided by 0');",
      '  let digits;',
      '  let places = scale;',
      "  if (operator === '+') digits = exact(a + b);",
      "  else if (operator === '-') digits = exact(a - b);",
      "  else if (operator === '*') {",
      '    digits = exact(left.digits * right.digits);',
      '    places = left.scale + right.scale;',
      "  } else if (operator === '%') digits = ((a % b) + b) % b;",
      '  else {',
      '    digits = isFloat ? a / b : Math.floor(a / b);',
      '    places = 0;',
      '  }',
      '  if (!isFloat) return String(digits);',
      "  const result = places === 0 ? digits : Number(digits + 'e-' + places);",
      '  return formatFloat(result);',
      '};',
    ].join('\n'),
  },
  decNum: {
    needs: ['decimal'],
    code: "const decNum = value => { const d = decimal(value); return d.scale === 0 ? d.digits : Number(d.digits + 'e-' + d.scale); };",
  },
  roundNum: {
    needs: ['decNum', 'formatFloat'],
    code: [
      'const roundNum = (value, placesArg) => {',
      '  const num = decNum(value);',
      '  const places = placesArg === undefined ? 0 : Math.max(0, Math.min(12, Math.trunc(decNum(placesArg))));',
      '  const factor = 10 ** places;',
      '  const rounded = (num < 0 ? -1 : 1) * Math.round(Math.abs(num) * factor + 1e-12) / factor;',
      '  return places === 0 ? String(rounded === 0 ? 0 : rounded) : formatFloat(rounded);',
      '};',
    ].join('\n'),
  },
  absNum: {
    needs: ['decimal', 'formatFloat'],
    code: [
      'const absNum = value => {',
      '  const d = decimal(value);',
      "  const n = Math.abs(d.scale === 0 ? d.digits : Number(d.digits + 'e-' + d.scale));",
      '  return d.isFloat ? formatFloat(n) : String(n);',
      '};',
    ].join('\n'),
  },
  clampNum: {
    needs: ['decimal', 'formatFloat'],
    code: [
      'const clampNum = (value, bound, isMax) => {',
      '  const l = decimal(value);',
      '  const r = decimal(bound);',
      "  const a = l.scale === 0 ? l.digits : Number(l.digits + 'e-' + l.scale);",
      "  const b = r.scale === 0 ? r.digits : Number(r.digits + 'e-' + r.scale);",
      '  const chosen = isMax ? Math.max(a, b) : Math.min(a, b);',
      '  return l.isFloat || r.isFloat ? formatFloat(chosen) : String(chosen);',
      '};',
    ].join('\n'),
  },
  formatMoney: {
    needs: ['fail', 'text'],
    code: [
      "const CURRENCY_SYMBOLS = { USD: '$', CAD: '$', AUD: '$', NZD: '$', MXN: '$', EUR: '€', GBP: '£', JPY: '¥', INR: '₹' };",
      'const formatMoney = (value, mode, currencyArg) => {',
      "  if (value === null || value === undefined || value === '') return '';",
      '  const raw = text(value).trim();',
      "  if (!/^[+-]?(?:\\d+\\.?\\d*|\\.\\d+)$/.test(raw)) return fail('money needs a numeric amount');",
      '  const parsed = Number(raw);',
      "  if (!Number.isFinite(parsed) || Math.abs(parsed) >= 1e15) return fail('number is outside the exact range');",
      '  const fixed = Math.abs(parsed).toFixed(2);',
      "  const [intPart = '0', fracPart = '00'] = fixed.split('.');",
      "  const formatted = intPart.replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',') + '.' + fracPart;",
      "  const sign = parsed < 0 && fixed !== '0.00' ? '-' : '';",
      "  if (mode === 'without') return sign + formatted;",
      "  const rawCur = currencyArg !== undefined && currencyArg !== null ? text(currencyArg).trim() : '';",
      "  const code = rawCur === '' ? 'USD' : rawCur.toUpperCase();",
      "  const symbol = Object.prototype.hasOwnProperty.call(CURRENCY_SYMBOLS, code) ? CURRENCY_SYMBOLS[code] : (/^[A-Z]{3}$/.test(code) ? '$' : rawCur);",
      "  if (mode === 'money') return sign + symbol + formatted;",
      "  const suffix = /^[A-Z]{3}$/.test(code) ? code : 'USD';",
      "  return sign + symbol + formatted + ' ' + suffix;",
      '};',
    ].join('\n'),
  },
  capitalize: {
    needs: ['text'],
    code: "const capitalize = value => { const [first = '', ...rest] = text(value); return first.toUpperCase() + rest.join('').toLowerCase(); };",
  },
  trim: {
    needs: ['text'],
    code: [
      'const trim = (value, fromStart, fromEnd) => {',
      '  const source = text(value);',
      `  const blanks = ${js(LIQUID_BLANKS)};`,
      '  let start = 0;',
      '  let end = source.length;',
      '  while (fromStart && start < end && blanks.includes(source[start])) start += 1;',
      '  while (fromEnd && end > start && blanks.includes(source[end - 1])) end -= 1;',
      '  return source.slice(start, end);',
      '};',
    ].join('\n'),
  },
  replace: {
    needs: ['fail', 'text'],
    code: [
      'const replace = (value, search, replacement) => {',
      '  const from = text(search);',
      '  const to = text(replacement);',
      "  if (from === '' || to.includes('\\\\')) return fail('replace needs non-empty search text and a replacement without backslashes');",
      '  return text(value).split(from).join(to);',
      '};',
    ].join('\n'),
  },
  replaceFirst: {
    needs: ['fail', 'text'],
    code: [
      'const replaceFirst = (value, search, replacement) => {',
      '  const src = text(value);',
      '  const from = text(search);',
      '  const to = text(replacement);',
      "  if (from === '' || to.includes('\\\\')) return fail('replace_first needs non-empty search text and a replacement without backslashes');",
      '  const idx = src.indexOf(from);',
      '  return idx === -1 ? src : src.slice(0, idx) + to + src.slice(idx + from.length);',
      '};',
    ].join('\n'),
  },
  split: {
    needs: ['text'],
    code: [
      'const split = (value, separator) => {',
      '  const source = text(value);',
      '  const by = text(separator);',
      "  if (by === ' ') return source.split(/[\\0\\t\\n\\v\\f\\r ]+/).filter(item => item !== '');",
      "  const items = by === '' ? [...source] : source.split(by);",
      "  while (items.length > 0 && items[items.length - 1] === '') items.pop();",
      '  return items;',
      '};',
    ].join('\n'),
  },
  join: {
    needs: ['text'],
    code: 'const join = (value, glue) => (Array.isArray(value) ? value.flat(Infinity).map(text).join(text(glue)) : text(value));',
  },
  asList: {
    needs: ['fail'],
    code: "const asList = (value, name) => (value === null || value === undefined ? [] : Array.isArray(value) ? value : fail(name + ' needs a list'));",
  },
  mapList: {
    needs: ['asList', 'getPath', 'text'],
    code: "const mapList = (value, key) => asList(value, 'map').map(entry => getPath(entry, text(key)));",
  },
  whereList: {
    needs: ['asList', 'getPath', 'text', 'truthy', 'liquidEq'],
    code: [
      'const whereList = (value, key, hasTarget, target) => {',
      '  const propName = text(key);',
      "  return asList(value, 'where').filter(entry => {",
      '    const field = getPath(entry, propName);',
      '    return hasTarget ? liquidEq(field, target) : truthy(field);',
      '  });',
      '};',
    ].join('\n'),
  },
  sortList: {
    needs: ['asList', 'getPath', 'text'],
    code: [
      'const sortList = (value, key) => {',
      "  const items = [...asList(value, 'sort')];",
      '  const propName = key === undefined ? null : text(key);',
      '  return items.sort((left, right) => {',
      '    const a = propName === null ? left : getPath(left, propName);',
      '    const b = propName === null ? right : getPath(right, propName);',
      '    if ((a === null || a === undefined) && (b === null || b === undefined)) return 0;',
      '    if (a === null || a === undefined) return 1;',
      '    if (b === null || b === undefined) return -1;',
      "    if (typeof a === 'number' && typeof b === 'number') return a - b;",
      '    const sa = String(a);',
      '    const sb = String(b);',
      '    return sa < sb ? -1 : sa > sb ? 1 : 0;',
      '  });',
      '};',
    ].join('\n'),
  },
  uniqList: {
    needs: ['asList'],
    code: [
      'const uniqList = value => {',
      '  const seen = new Set();',
      '  const out = [];',
      "  for (const entry of asList(value, 'uniq')) {",
      "    const key = typeof entry + ':' + JSON.stringify(entry);",
      '    if (!seen.has(key)) { seen.add(key); out.push(entry); }',
      '  }',
      '  return out;',
      '};',
    ].join('\n'),
  },
  compactList: {
    needs: ['asList'],
    code: "const compactList = value => asList(value, 'compact').filter(entry => entry !== null && entry !== undefined);",
  },
  reverseList: {
    needs: ['asList'],
    code: "const reverseList = value => [...asList(value, 'reverse')].reverse();",
  },
  sliceVal: {
    needs: ['text', 'decNum'],
    code: [
      'const sliceVal = (value, offsetArg, lengthArg) => {',
      '  const offset = Math.trunc(decNum(offsetArg));',
      '  const length = lengthArg === undefined ? 1 : Math.trunc(decNum(lengthArg));',
      '  if (Array.isArray(value)) {',
      '    if (length <= 0) return [];',
      '    const start = offset < 0 ? value.length + offset : offset;',
      '    return start < 0 || start >= value.length ? [] : value.slice(start, start + length);',
      '  }',
      '  const chars = [...text(value)];',
      "  if (length <= 0) return '';",
      '  const start = offset < 0 ? chars.length + offset : offset;',
      "  return start < 0 || start >= chars.length ? '' : chars.slice(start, start + length).join('');",
      '};',
    ].join('\n'),
  },
  truncateText: {
    needs: ['text', 'decNum'],
    code: [
      'const truncateText = (value, limitArg, ellipsisArg) => {',
      '  const source = text(value);',
      '  const limit = limitArg === undefined ? 50 : Math.max(0, Math.trunc(decNum(limitArg)));',
      "  const ellipsis = ellipsisArg === undefined ? '...' : text(ellipsisArg);",
      '  const chars = [...source];',
      '  if (chars.length <= limit) return source;',
      '  const keep = Math.max(0, limit - [...ellipsis].length);',
      "  return chars.slice(0, keep).join('') + ellipsis;",
      '};',
    ].join('\n'),
  },
  truncateWords: {
    needs: ['text', 'decNum'],
    code: [
      'const truncateWords = (value, limitArg, ellipsisArg) => {',
      '  const source = text(value);',
      '  const limit = limitArg === undefined ? 15 : Math.max(1, Math.trunc(decNum(limitArg)));',
      "  const ellipsis = ellipsisArg === undefined ? '...' : text(ellipsisArg);",
      '  const trimmed = source.trim();',
      "  const words = trimmed === '' ? [] : trimmed.split(/\\s+/);",
      '  if (words.length <= limit) return source;',
      "  return words.slice(0, limit).join(' ') + ellipsis;",
      '};',
    ].join('\n'),
  },
  newlineToBr: {
    needs: ['text'],
    code: "const newlineToBr = value => text(value).replace(/\\r?\\n/g, '<br />\\n');",
  },
  stripHtml: {
    needs: ['text'],
    code: "const stripHtml = value => text(value).replace(/<script\\b[\\s\\S]*?<\\/script>/gi, '').replace(/<style\\b[\\s\\S]*?<\\/style>/gi, '').replace(/<!--[\\s\\S]*?-->/g, '').replace(/<[^>]+>/g, '');",
  },
  escapeHtml: {
    needs: ['text'],
    code: "const escapeHtml = value => text(value).replace(/[&<>\"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[ch]));",
  },
  loopSlice: {
    needs: ['decNum'],
    code: [
      'const loopSlice = (raw, offsetArg, limitArg, reversed) => {',
      '  let list = Array.isArray(raw) ? [...raw] : [];',
      '  if (offsetArg !== undefined) { const off = Math.max(0, Math.trunc(decNum(offsetArg))); list = list.slice(off); }',
      `  const maxLen = limitArg !== undefined ? Math.max(0, Math.min(${LIQUID_MAX_LOOP_ITEMS}, Math.trunc(decNum(limitArg)))) : ${LIQUID_MAX_LOOP_ITEMS};`,
      '  list = list.slice(0, maxLen);',
      '  if (reversed) list.reverse();',
      '  return list;',
      '};',
    ].join('\n'),
  },
  rangeList: {
    needs: ['decNum'],
    code: [
      'const rangeList = (startArg, endArg) => {',
      '  const start = Math.trunc(decNum(startArg));',
      '  const end = Math.trunc(decNum(endArg));',
      '  const out = [];',
      `  for (let i = start; i <= end && out.length < ${LIQUID_MAX_LOOP_ITEMS}; i += 1) out.push(i);`,
      '  return out;',
      '};',
    ].join('\n'),
  },
  fallback: {
    needs: [],
    code: [
      'const fallback = (value, replacement, allowFalse) => {',
      "  if (value === null || value === undefined || value === '') return replacement;",
      '  if (value === false) return allowFalse ? value : replacement;',
      "  return typeof value === 'object' && Object.keys(value).length === 0 ? replacement : value;",
      '};',
    ].join('\n'),
  },
  urlEncode: {
    needs: ['text'],
    code: "const urlEncode = value => encodeURIComponent(text(value)).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g, '+');",
  },
  pad: {
    needs: [],
    code: 'const pad = (value, width, fill) => String(value).padStart(width, fill);',
  },
  names: {
    needs: [],
    code: [
      "const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];",
      "const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];",
    ].join('\n'),
  },
  instant: {
    needs: ['fail', 'text'],
    code: [
      'const instant = value => {',
      '  const source = text(value);',
      '  if (/^\\d+$/.test(source)) {',
      '    const date = new Date(Number(source) * 1000);',
      "    return Number.isNaN(date.getTime()) ? fail('date is out of range') : date;",
      '  }',
      '  const match = /^(\\d{4})-(\\d{2})-(\\d{2})(?:[T ](\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.(\\d+))?)?(?: ?(Z|[+-]\\d{2}:?\\d{2}))?)?$/i.exec(source);',
      "  if (match === null) return fail('date needs an ISO 8601 value or epoch seconds');",
      '  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(part => Number(part ?? 0));',
      "  const local = new Date(Date.UTC(year, month - 1, day, hour, minute, second, Number((match[7] ?? '').slice(0, 3).padEnd(3, '0'))));",
      '  local.setUTCFullYear(year, month - 1, day);',
      '  if (local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) {',
      "    return fail('date is out of range');",
      '  }',
      "  const zone = /^([+-])(\\d{2}):?(\\d{2})$/.exec(match[8] ?? '');",
      "  const offset = zone === null ? 0 : (zone[1] === '-' ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3]));",
      '  return new Date(local.getTime() - offset * 60_000);',
      '};',
    ].join('\n'),
  },
  formatDate: {
    needs: ['instant'],
    code: "const formatDate = (value, format) => (value === null || value === undefined || value === '' ? value : format(instant(value)));",
  },
  clock: {
    needs: ['fail'],
    code: "const clock = value => (typeof value === 'string' && value !== '' ? value : fail('the trigger did not supply its event time'));",
  },
};

const DATE_NUMBERS: Readonly<Record<string, readonly [expression: string, width: number, fill: '0' | ' ']>> = {
  Y: ['at.getUTCFullYear()', 4, '0'],
  y: ['at.getUTCFullYear() % 100', 2, '0'],
  m: ['at.getUTCMonth() + 1', 2, '0'],
  d: ['at.getUTCDate()', 2, '0'],
  e: ['at.getUTCDate()', 2, ' '],
  H: ['at.getUTCHours()', 2, '0'],
  k: ['at.getUTCHours()', 2, ' '],
  I: ['at.getUTCHours() % 12 || 12', 2, '0'],
  l: ['at.getUTCHours() % 12 || 12', 2, ' '],
  M: ['at.getUTCMinutes()', 2, '0'],
  S: ['at.getUTCSeconds()', 2, '0'],
  L: ['at.getUTCMilliseconds()', 3, '0'],
  j: ['Math.floor((at.getTime() - Date.UTC(at.getUTCFullYear(), 0, 1)) / 86_400_000) + 1', 3, '0'],
};
const DATE_TEXT: Readonly<Record<string, { readonly js: string; readonly needs?: readonly string[] }>> = {
  s: { js: 'String(Math.floor(at.getTime() / 1000))' },
  A: { js: 'DAYS[at.getUTCDay()]', needs: ['names'] },
  a: { js: 'DAYS[at.getUTCDay()].slice(0, 3)', needs: ['names'] },
  B: { js: 'MONTHS[at.getUTCMonth()]', needs: ['names'] },
  b: { js: 'MONTHS[at.getUTCMonth()].slice(0, 3)', needs: ['names'] },
  p: { js: "(at.getUTCHours() < 12 ? 'AM' : 'PM')" },
  P: { js: "(at.getUTCHours() < 12 ? 'am' : 'pm')" },
};
const DATE_LITERALS: Readonly<Record<string, string>> = { z: '+0000', ':z': '+00:00', Z: 'UTC', '%': '%' };
const DATE_SHORTHANDS: Readonly<Record<string, string>> = { F: '%Y-%m-%d', T: '%H:%M:%S', R: '%H:%M', D: '%m/%d/%y' };
const UTC_WARNING =
  'Dates are formatted in UTC. If the original workflow relied on the store time zone, output near a day or month boundary can differ.';
const EVENT_TIME_WARNING =
  '"now" uses the time the trigger event was received, so retries and replays of the same run produce the same text.';

const KEYWORDS: Readonly<Record<string, CompiledValue>> = {
  nil: { js: 'null', kind: 'any', fold: foldConstant(null) },
  null: { js: 'null', kind: 'any', fold: foldConstant(null) },
  true: { js: 'true', kind: 'any', fold: foldConstant(true) },
  false: { js: 'false', kind: 'any', fold: foldConstant(false) },
  blank: { js: '""', kind: 'text', fold: foldConstant('') },
  empty: { js: '""', kind: 'text', fold: foldConstant('') },
};
const LIST_FILTERS: ReadonlySet<string> = new Set([
  'join',
  'size',
  'first',
  'last',
  'json',
  'map',
  'where',
  'sort',
  'uniq',
  'compact',
  'reverse',
  'slice',
  'default',
]);
const ARITHMETIC: Readonly<Record<string, string>> = { plus: '+', minus: '-', times: '*', divided_by: '/', modulo: '%' };
const FILTER_ARITY: Readonly<Record<string, readonly [min: number, max: number]>> = {
  date: [1, 1],
  downcase: [0, 0],
  upcase: [0, 0],
  capitalize: [0, 0],
  strip: [0, 0],
  lstrip: [0, 0],
  rstrip: [0, 0],
  replace: [1, 2],
  remove: [1, 1],
  replace_first: [1, 2],
  remove_first: [1, 1],
  split: [1, 1],
  join: [0, 1],
  size: [0, 0],
  first: [0, 0],
  last: [0, 0],
  plus: [1, 1],
  minus: [1, 1],
  times: [1, 1],
  divided_by: [1, 1],
  modulo: [1, 1],
  default: [0, 1],
  append: [1, 1],
  prepend: [1, 1],
  json: [0, 0],
  url_encode: [0, 0],
  money: [0, 1],
  money_with_currency: [0, 1],
  money_without_currency: [0, 0],
  round: [0, 1],
  floor: [0, 0],
  ceil: [0, 0],
  abs: [0, 0],
  at_least: [1, 1],
  at_most: [1, 1],
  map: [1, 1],
  where: [1, 2],
  sort: [0, 1],
  uniq: [0, 0],
  compact: [0, 0],
  reverse: [0, 0],
  slice: [1, 2],
  truncate: [0, 2],
  truncatewords: [0, 2],
  newline_to_br: [0, 0],
  strip_html: [0, 0],
  escape: [0, 0],
};
export const LIQUID_SUPPORTED_FILTERS: readonly string[] = Object.keys(FILTER_ARITY);

const TOKEN_RE =
  /\s*(?:"([^"]*)"|'([^']*)'|(-?\d+(?:\.\d+)?)(?![\w.])|([A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*|\[(?:"[^"]*"|'[^']*')\])*)|([|:,]))\s*/y;

function tokenize(output: string): LiquidToken[] {
  const source = output.trim();
  const tokens: LiquidToken[] = [];
  TOKEN_RE.lastIndex = 0;
  while (TOKEN_RE.lastIndex < source.length) {
    const match = TOKEN_RE.exec(source);
    if (match === null) return unsupported('the expression contains syntax that is not supported');
    const text = match[1] ?? match[2];
    if (text !== undefined) tokens.push({ type: 'string', value: text });
    else if (match[3] !== undefined) tokens.push({ type: 'number', value: match[3] });
    else if (match[4] !== undefined) tokens.push({ type: 'path', value: match[4] });
    else tokens.push({ type: 'punctuation', value: match[5] as '|' | ':' | ',' });
  }
  return tokens;
}

function parseOutput(source: string): LiquidExpr {
  const tokens = tokenize(source);
  let cursor = 0;
  const isPunctuation = (value: string): boolean => tokens[cursor]?.type === 'punctuation' && tokens[cursor]?.value === value;
  const operand = (): LiquidToken => {
    const token = tokens[cursor];
    if (token === undefined || token.type === 'punctuation') return unsupported('the expression is missing a value');
    cursor += 1;
    return token;
  };
  const value = operand();
  const filters: FilterCall[] = [];
  while (cursor < tokens.length) {
    if (!isPunctuation('|')) return unsupported('the expression contains syntax that is not supported');
    cursor += 1;
    const name = operand();
    if (name.type !== 'path') return unsupported('a filter name is missing');
    if (filters.length === LIQUID_MAX_FILTERS) return unsupported(`more than ${LIQUID_MAX_FILTERS} filters are chained`);
    const args: LiquidToken[] = [];
    let allowFalse: LiquidToken | undefined;
    if (isPunctuation(':')) {
      do {
        cursor += 1;
        const argument = operand();
        if (!isPunctuation(':')) {
          args.push(argument);
          continue;
        }
        cursor += 1;
        if (name.value !== 'default' || argument.type !== 'path' || argument.value !== 'allow_false') {
          return unsupported(`filter "${name.value}" does not support named arguments`);
        }
        allowFalse = operand();
      } while (isPunctuation(','));
    }
    filters.push({ name: name.value, args, ...(allowFalse === undefined ? {} : { allowFalse }) });
  }
  return { value, filters };
}

type CondToken =
  | LiquidToken
  | { readonly type: 'op'; readonly value: ComparisonOp }
  | { readonly type: 'logic'; readonly value: 'and' | 'or' };

const COND_TOKEN_RE =
  /\s*(?:"([^"]*)"|'([^']*)'|(==|!=|<=|>=|<|>)|(-?\d+(?:\.\d+)?)(?![\w.])|([A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*|\[(?:"[^"]*"|'[^']*')\])*))\s*/y;

function tokenizeCondition(source: string): CondToken[] {
  const trimmed = source.trim();
  const tokens: CondToken[] = [];
  COND_TOKEN_RE.lastIndex = 0;
  while (COND_TOKEN_RE.lastIndex < trimmed.length) {
    const match = COND_TOKEN_RE.exec(trimmed);
    if (match === null) return unsupported('the condition contains syntax that is not supported');
    const text = match[1] ?? match[2];
    if (text !== undefined) tokens.push({ type: 'string', value: text });
    else if (match[3] !== undefined) tokens.push({ type: 'op', value: match[3] as ComparisonOp });
    else if (match[4] !== undefined) tokens.push({ type: 'number', value: match[4] });
    else {
      const ident = match[5]!;
      if (ident === 'and' || ident === 'or') tokens.push({ type: 'logic', value: ident });
      else if (ident === 'contains') tokens.push({ type: 'op', value: 'contains' });
      else tokens.push({ type: 'path', value: ident });
    }
  }
  return tokens;
}

function parseCondition(source: string): ConditionNode {
  const tokens = tokenizeCondition(source);
  if (tokens.length === 0) return unsupported('the condition is empty');
  let cursor = 0;
  const parseValue = (): LiquidToken => {
    const token = tokens[cursor];
    if (token === undefined || token.type === 'op' || token.type === 'logic' || token.type === 'punctuation') {
      return unsupported('the condition is missing a value');
    }
    cursor += 1;
    return token;
  };
  const parseComparison = (): ConditionNode => {
    const left = parseValue();
    const next = tokens[cursor];
    if (next !== undefined && next.type === 'op') {
      cursor += 1;
      const right = parseValue();
      return { kind: 'compare', left, op: next.value, right };
    }
    return { kind: 'truthy', value: left };
  };
  const parseAnd = (): ConditionNode => {
    let node = parseComparison();
    while (tokens[cursor]?.type === 'logic' && tokens[cursor]?.value === 'and') {
      cursor += 1;
      node = { kind: 'logical', op: 'and', left: node, right: parseComparison() };
    }
    return node;
  };
  const parseOr = (): ConditionNode => {
    let node = parseAnd();
    while (tokens[cursor]?.type === 'logic' && tokens[cursor]?.value === 'or') {
      cursor += 1;
      node = { kind: 'logical', op: 'or', left: node, right: parseAnd() };
    }
    return node;
  };
  const node = parseOr();
  if (cursor < tokens.length) return unsupported('the condition contains syntax that is not supported');
  return node;
}

function assertLocalName(name: string): string {
  if (!LOCAL_VAR_RE.test(name) || FORBIDDEN_SEGMENTS.has(name) || RESERVED_LOCAL_NAMES.has(name)) {
    return unsupported(`variable name "${name.slice(0, 64)}" is not allowed`);
  }
  return name;
}

function parseForHeader(rest: string): {
  variable: string;
  collection: ForCollection;
  limit?: LiquidToken;
  offset?: LiquidToken;
  reversed: boolean;
} {
  const headMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s+in\s+([\s\S]+)$/.exec(rest.trim());
  if (headMatch === null) return unsupported('the "for" tag has invalid syntax');
  const variable = assertLocalName(headMatch[1]!);
  let tail = headMatch[2]!.trim();
  let collection: ForCollection;
  const rangeMatch = /^\(\s*([^.)\s]+)\s*\.\.\s*([^.)\s]+)\s*\)([\s\S]*)$/.exec(tail);
  if (rangeMatch !== null) {
    const startTokens = tokenize(rangeMatch[1]!);
    const endTokens = tokenize(rangeMatch[2]!);
    if (startTokens.length !== 1 || endTokens.length !== 1 || startTokens[0]!.type === 'punctuation' || endTokens[0]!.type === 'punctuation') {
      return unsupported('the "for" range has invalid bounds');
    }
    collection = { kind: 'range', start: startTokens[0]!, end: endTokens[0]! };
    tail = rangeMatch[3]!.trim();
  } else {
    const colMatch = /^([A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*|\[(?:"[^"]*"|'[^']*')\])*)([\s\S]*)$/.exec(tail);
    if (colMatch === null) return unsupported('the "for" tag collection is invalid');
    collection = { kind: 'value', token: { type: 'path', value: colMatch[1]! } };
    tail = colMatch[2]!.trim();
  }
  let limit: LiquidToken | undefined;
  let offset: LiquidToken | undefined;
  let reversed = false;
  if (tail.length > 0) {
    const optTokens = tokenize(tail);
    let cursor = 0;
    while (cursor < optTokens.length) {
      const key = optTokens[cursor]!;
      if (key.type !== 'path') return unsupported('the "for" tag option is invalid');
      cursor += 1;
      if (key.value === 'reversed') {
        reversed = true;
        continue;
      }
      if ((key.value === 'limit' || key.value === 'offset') && optTokens[cursor]?.type === 'punctuation' && optTokens[cursor]?.value === ':') {
        cursor += 1;
        const val = optTokens[cursor];
        if (val === undefined || val.type === 'punctuation') return unsupported(`the "for" tag "${key.value}" option is missing a value`);
        cursor += 1;
        if (key.value === 'limit') limit = val;
        else offset = val;
        continue;
      }
      return unsupported(`the "for" tag option "${key.value.slice(0, 32)}" is not supported`);
    }
  }
  return { variable, collection, ...(limit === undefined ? {} : { limit }), ...(offset === undefined ? {} : { offset }), reversed };
}

type BlockFrame =
  | {
      readonly kind: 'if';
      readonly branches: Array<{ readonly cond: ConditionNode; readonly body: TemplateNode[] }>;
      elseBody?: TemplateNode[];
      target: TemplateNode[];
    }
  | {
      readonly kind: 'unless';
      readonly cond: ConditionNode;
      readonly body: TemplateNode[];
      elseBody?: TemplateNode[];
      target: TemplateNode[];
    }
  | {
      readonly kind: 'for';
      readonly header: ReturnType<typeof parseForHeader>;
      readonly body: TemplateNode[];
      elseBody?: TemplateNode[];
      target: TemplateNode[];
    }
  | {
      readonly kind: 'capture';
      readonly variable: string;
      readonly body: TemplateNode[];
      target: TemplateNode[];
    };

function parseTemplate(template: string): { nodes: TemplateNode[]; hasTags: boolean } {
  const root: TemplateNode[] = [];
  const stack: BlockFrame[] = [];
  let cursor = 0;
  let outputs = 0;
  let tags = 0;
  let hasTags = false;
  let trimNext = false;
  let inComment = false;

  const currentList = (): TemplateNode[] => (stack.length === 0 ? root : stack[stack.length - 1]!.target);

  const pushText = (raw: string, trimEnd: boolean): void => {
    if (inComment) return;
    if (raw.includes('{{') || raw.includes('{%')) {
      unsupported(raw.includes('{%') ? 'a tag is not closed or contains braces' : 'an output tag is not closed or contains braces');
    }
    const start = trimNext ? raw.trimStart() : raw;
    const text = trimEnd ? start.trimEnd() : start;
    if (text !== '') currentList().push({ kind: 'text', text });
  };

  for (const match of template.matchAll(/\{\{(-?)([^{}]*?)(-?)\}\}|\{%(-?)([\s\S]*?)(-?)%\}/g)) {
    const isOutput = match[0].startsWith('{{');
    const trimBefore = isOutput ? match[1] === '-' : match[4] === '-';
    const trimAfter = isOutput ? match[3] === '-' : match[6] === '-';
    pushText(template.slice(cursor, match.index), trimBefore);
    cursor = match.index + match[0].length;
    trimNext = trimAfter;

    if (isOutput) {
      if (inComment) continue;
      outputs += 1;
      if (outputs > LIQUID_MAX_OUTPUTS) return unsupported(`the template has more than ${LIQUID_MAX_OUTPUTS} outputs`);
      currentList().push({ kind: 'output', expr: parseOutput(match[2] ?? '') });
      continue;
    }

    const rawTag = match[5] ?? '';
    if (rawTag.includes('{%') || rawTag.includes('{{')) return unsupported('a tag is not closed or contains braces');
    const tagMatch = /^\s*([A-Za-z_][A-Za-z0-9_-]*)([\s\S]*)$/.exec(rawTag);
    if (tagMatch === null) return unsupported('a Liquid tag is empty or invalid');
    const tagName = tagMatch[1]!;
    const tagRest = tagMatch[2]!.trim();

    if (inComment) {
      if (tagName === 'endcomment') {
        if (tagRest !== '') return unsupported('the "endcomment" tag does not take arguments');
        inComment = false;
      }
      continue;
    }

    tags += 1;
    if (tags > LIQUID_MAX_TAGS) return unsupported(`the template has more than ${LIQUID_MAX_TAGS} tags`);
    hasTags = true;

    const pushFrame = (frame: BlockFrame): void => {
      if (stack.length >= LIQUID_MAX_TAG_DEPTH) return unsupported(`Liquid tags are nested more than ${LIQUID_MAX_TAG_DEPTH} levels deep`);
      stack.push(frame);
    };

    switch (tagName) {
      case 'comment':
        if (tagRest !== '') return unsupported('the "comment" tag does not take arguments');
        inComment = true;
        break;
      case 'if': {
        const body: TemplateNode[] = [];
        pushFrame({ kind: 'if', branches: [{ cond: parseCondition(tagRest), body }], target: body });
        break;
      }
      case 'elsif': {
        const top = stack[stack.length - 1];
        if (!top || top.kind !== 'if' || top.elseBody !== undefined) return unsupported('unexpected "elsif" tag');
        const body: TemplateNode[] = [];
        top.branches.push({ cond: parseCondition(tagRest), body });
        top.target = body;
        break;
      }
      case 'else': {
        const top = stack[stack.length - 1];
        if (tagRest !== '') return unsupported('the "else" tag does not take arguments');
        if (!top || (top.kind !== 'if' && top.kind !== 'unless' && top.kind !== 'for') || top.elseBody !== undefined) {
          return unsupported('unexpected "else" tag');
        }
        const elseBody: TemplateNode[] = [];
        top.elseBody = elseBody;
        top.target = elseBody;
        break;
      }
      case 'endif': {
        const top = stack.pop();
        if (tagRest !== '' || !top || top.kind !== 'if') return unsupported('unexpected "endif" tag');
        currentList().push({ kind: 'if', branches: top.branches, ...(top.elseBody === undefined ? {} : { elseBody: top.elseBody }) });
        break;
      }
      case 'unless': {
        const body: TemplateNode[] = [];
        pushFrame({ kind: 'unless', cond: parseCondition(tagRest), body, target: body });
        break;
      }
      case 'endunless': {
        const top = stack.pop();
        if (tagRest !== '' || !top || top.kind !== 'unless') return unsupported('unexpected "endunless" tag');
        currentList().push({ kind: 'unless', cond: top.cond, body: top.body, ...(top.elseBody === undefined ? {} : { elseBody: top.elseBody }) });
        break;
      }
      case 'for': {
        const body: TemplateNode[] = [];
        pushFrame({ kind: 'for', header: parseForHeader(tagRest), body, target: body });
        break;
      }
      case 'endfor': {
        const top = stack.pop();
        if (tagRest !== '' || !top || top.kind !== 'for') return unsupported('unexpected "endfor" tag');
        currentList().push({
          kind: 'for',
          variable: top.header.variable,
          collection: top.header.collection,
          ...(top.header.limit === undefined ? {} : { limit: top.header.limit }),
          ...(top.header.offset === undefined ? {} : { offset: top.header.offset }),
          reversed: top.header.reversed,
          body: top.body,
          ...(top.elseBody === undefined ? {} : { elseBody: top.elseBody }),
        });
        break;
      }
      case 'assign': {
        const assignMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*([\s\S]+)$/.exec(tagRest);
        if (assignMatch === null) return unsupported('the "assign" tag has invalid syntax');
        const variable = assertLocalName(assignMatch[1]!);
        currentList().push({ kind: 'assign', variable, expr: parseOutput(assignMatch[2]!) });
        break;
      }
      case 'capture': {
        const variable = assertLocalName(tagRest);
        const body: TemplateNode[] = [];
        pushFrame({ kind: 'capture', variable, body, target: body });
        break;
      }
      case 'endcapture': {
        const top = stack.pop();
        if (tagRest !== '' || !top || top.kind !== 'capture') return unsupported('unexpected "endcapture" tag');
        currentList().push({ kind: 'capture', variable: top.variable, body: top.body });
        break;
      }
      case 'break':
      case 'continue': {
        if (tagRest !== '') return unsupported(`the "${tagName}" tag does not take arguments`);
        if (!stack.some(frame => frame.kind === 'for')) return unsupported(`the "${tagName}" tag can only be used inside a "for" loop`);
        currentList().push({ kind: tagName });
        break;
      }
      default:
        return unsupported(`Liquid tag "${tagName.slice(0, 64)}" is not supported`);
    }
  }

  pushText(template.slice(cursor), false);
  if (inComment) return unsupported('unclosed "comment" tag');
  if (stack.length > 0) return unsupported(`unclosed "${stack[stack.length - 1]!.kind}" tag`);
  return { nodes: root, hasTags };
}

const PATH_SEGMENT_RE = /(?:^|\.)([A-Za-z_][\w-]*)|\[(?:"([^"]*)"|'([^']*)')\]/g;

function splitPathSegments(raw: string): string[] {
  if (!raw.includes('[')) {
    if (!raw.includes('.')) {
      if (!raw || FORBIDDEN_SEGMENTS.has(raw)) return unsupported(`path "${raw.slice(0, 120)}" contains a forbidden property`);
      return [raw];
    }
    const parts = raw.split('.');
    for (const part of parts) {
      if (!part || FORBIDDEN_SEGMENTS.has(part)) return unsupported(`path "${raw.slice(0, 120)}" contains a forbidden property`);
    }
    return parts;
  }
  const segments: string[] = [];
  let lastEnd = 0;
  for (const match of raw.matchAll(PATH_SEGMENT_RE)) {
    if (match.index !== lastEnd) return unsupported(`path "${raw.slice(0, 120)}" has invalid syntax`);
    lastEnd = match.index + match[0].length;
    const seg = match[1] ?? match[2] ?? match[3] ?? '';
    if (!seg || FORBIDDEN_SEGMENTS.has(seg)) return unsupported(`path "${raw.slice(0, 120)}" contains a forbidden property`);
    segments.push(seg);
  }
  if (lastEnd !== raw.length || segments.length === 0) return unsupported(`path "${raw.slice(0, 120)}" has invalid syntax`);
  return segments;
}

function hasMagicCollectionSegment(path: string): boolean {
  const segments = splitPathSegments(path);
  return segments.slice(1).some(seg => seg === 'size' || seg === 'first' || seg === 'last');
}

interface DateFormat {
  readonly js: string;
  readonly runs: readonly string[];
  readonly sample: string;
}

interface LoopScope {
  readonly variable: string;
  readonly itemJs: string;
  readonly forloopJs: string;
}

class TemplateCompiler {
  readonly input: Record<string, { $expr: string }> = {};
  readonly needs = new Set<string>();
  readonly warnings = new Set<string>();
  readonly literals: string[] = [];
  private readonly variables = new Map<string, string>();
  private readonly scannedChars = [0, ...LIQUID_DYNAMIC.probes.map(() => 0)];
  private readonly loopStack: LoopScope[] = [];
  private readonly declaredLocals = new Set<string>();
  private readonly localFolds = new Map<string, LiquidFold>();
  private usesLocals = false;
  private tempCounter = 0;

  constructor(private readonly options: LiquidTranslateOptions) {}

  compile(nodes: readonly TemplateNode[], hasTags: boolean): string {
    if (!hasTags) return this.compileFlat(nodes);
    this.use('appendOut');
    const bodyLines: string[] = [];
    const blockFold = this.compileBlock(nodes, '__out', '  ', bodyLines, false);
    this.inspectFold(blockFold);
    this.inspect([this.literals.join('')]);
    const prelude = Object.entries(PRELUDE)
      .filter(([name]) => this.needs.has(name))
      .map(([, helper]) => helper.code.replace(/^/gm, '  '));
    const localsInit = this.usesLocals ? ['  const __locals = Object.create(null);'] : [];
    return [
      'export default function run(input) {',
      ...prelude,
      ...localsInit,
      "  let __out = '';",
      ...bodyLines,
      '  return { value: __out };',
      '}',
    ].join('\n');
  }

  private compileFlat(nodes: readonly TemplateNode[]): string {
    this.use('render');
    let output: readonly string[] = [''];
    let probed = LIQUID_DYNAMIC.probes.map(() => '');
    const pieces = nodes.map(node => {
      if (node.kind === 'text') {
        this.literals.push(node.text);
        output = joinRuns(output, [node.text]);
        probed = probed.map(text => text + node.text);
        return js(node.text);
      }
      if (node.kind !== 'output') return unsupported('unexpected node in flat template');
      const value = this.compileExpr(node.expr);
      if (value.kind === 'list') return unsupported('a list is inserted into text; add a join filter');
      output = joinRuns(output, value.fold.runs);
      probed = probed.map((text, index) => text + renderConstant(value.fold.probes[index] ?? null));
      return value.fold.constant === undefined ? `render(${value.js})` : js(value.fold.runs.join(''));
    });
    this.inspectFold({ runs: output, probes: probed });
    this.inspect([this.literals.join('')]);
    const prelude = Object.entries(PRELUDE)
      .filter(([name]) => this.needs.has(name))
      .map(([, helper]) => helper.code.replace(/^/gm, '  '));
    return ['export default function run(input) {', ...prelude, `  return { value: ${pieces.length === 0 ? '""' : pieces.join(' + ')} };`, '}'].join('\n');
  }

  private compileBlock(
    nodes: readonly TemplateNode[],
    buf: string,
    indent: string,
    lines: string[],
    conditional: boolean,
  ): LiquidFold {
    let runs: readonly string[] = [''];
    let probed = LIQUID_DYNAMIC.probes.map(() => '');
    for (const node of nodes) {
      switch (node.kind) {
        case 'text':
          this.literals.push(node.text);
          runs = joinRuns(runs, [node.text]);
          probed = probed.map(text => text + node.text);
          lines.push(`${indent}${buf} = appendOut(${buf}, ${js(node.text)});`);
          break;
        case 'output': {
          const val = this.compileExpr(node.expr);
          if (val.kind === 'list') return unsupported('a list is inserted into text; add a join filter');
          runs = joinRuns(runs, val.fold.runs);
          probed = probed.map((text, index) => text + renderConstant(val.fold.probes[index] ?? null));
          const exprJs = val.fold.constant === undefined ? val.js : js(val.fold.runs.join(''));
          lines.push(`${indent}${buf} = appendOut(${buf}, ${exprJs});`);
          break;
        }
        case 'assign': {
          const val = this.compileExpr(node.expr);
          this.inspectFold(val.fold);
          this.usesLocals = true;
          this.declaredLocals.add(node.variable);
          this.localFolds.set(node.variable, conditional ? LIQUID_DYNAMIC : val.fold);
          lines.push(`${indent}__locals[${js(node.variable)}] = ${val.js};`);
          break;
        }
        case 'capture': {
          const capBuf = `__cap${this.tempCounter++}`;
          lines.push(`${indent}let ${capBuf} = '';`);
          const capFold = this.compileBlock(node.body, capBuf, indent, lines, conditional);
          this.inspectFold(capFold);
          this.usesLocals = true;
          this.declaredLocals.add(node.variable);
          this.localFolds.set(node.variable, conditional ? LIQUID_DYNAMIC : capFold);
          lines.push(`${indent}__locals[${js(node.variable)}] = ${capBuf};`);
          break;
        }
        case 'if': {
          const branchRuns: string[] = [];
          node.branches.forEach((branch, index) => {
            const condJs = this.compileCondition(branch.cond);
            lines.push(`${indent}${index === 0 ? 'if' : '} else if'} (${condJs}) {`);
            const savedFolds = new Map(this.localFolds);
            const bf = this.compileBlock(branch.body, buf, `${indent}  `, lines, true);
            this.inspectFold(bf);
            this.inspect(joinRuns(runs, bf.runs));
            branchRuns.push(...bf.runs);
            for (const [k] of this.localFolds) {
              if (!savedFolds.has(k) || savedFolds.get(k) !== this.localFolds.get(k)) this.localFolds.set(k, LIQUID_DYNAMIC);
            }
          });
          if (node.elseBody !== undefined) {
            lines.push(`${indent}} else {`);
            const savedFolds = new Map(this.localFolds);
            const ef = this.compileBlock(node.elseBody, buf, `${indent}  `, lines, true);
            this.inspectFold(ef);
            this.inspect(joinRuns(runs, ef.runs));
            branchRuns.push(...ef.runs);
            for (const [k] of this.localFolds) {
              if (!savedFolds.has(k) || savedFolds.get(k) !== this.localFolds.get(k)) this.localFolds.set(k, LIQUID_DYNAMIC);
            }
          }
          lines.push(`${indent}}`);
          runs = [...runs, ...branchRuns, ''];
          probed = LIQUID_DYNAMIC.probes.map(() => '');
          break;
        }
        case 'unless': {
          const condJs = this.compileCondition(node.cond);
          lines.push(`${indent}if (!(${condJs})) {`);
          const savedFolds = new Map(this.localFolds);
          const bf = this.compileBlock(node.body, buf, `${indent}  `, lines, true);
          this.inspectFold(bf);
          this.inspect(joinRuns(runs, bf.runs));
          const branchRuns: string[] = [...bf.runs];
          for (const [k] of this.localFolds) {
            if (!savedFolds.has(k) || savedFolds.get(k) !== this.localFolds.get(k)) this.localFolds.set(k, LIQUID_DYNAMIC);
          }
          if (node.elseBody !== undefined) {
            lines.push(`${indent}} else {`);
            const savedElse = new Map(this.localFolds);
            const ef = this.compileBlock(node.elseBody, buf, `${indent}  `, lines, true);
            this.inspectFold(ef);
            this.inspect(joinRuns(runs, ef.runs));
            branchRuns.push(...ef.runs);
            for (const [k] of this.localFolds) {
              if (!savedElse.has(k) || savedElse.get(k) !== this.localFolds.get(k)) this.localFolds.set(k, LIQUID_DYNAMIC);
            }
          }
          lines.push(`${indent}}`);
          runs = [...runs, ...branchRuns, ''];
          probed = LIQUID_DYNAMIC.probes.map(() => '');
          break;
        }
        case 'for': {
          const id = this.tempCounter++;
          const arrVar = `__arr${id}`;
          const idxVar = `__i${id}`;
          const lenVar = `__len${id}`;
          const itemVar = `__item${id}`;
          const flVar = `__fl${id}`;
          const parentFl = this.loopStack.length > 0 ? this.loopStack[this.loopStack.length - 1]!.forloopJs : 'null';
          const rawCollectionJs =
            node.collection.kind === 'range'
              ? `${this.use('rangeList')}(${this.operand(node.collection.start).js}, ${this.operand(node.collection.end).js})`
              : this.operand(node.collection.token).js;
          const offsetJs = node.offset === undefined ? 'undefined' : this.operand(node.offset).js;
          const limitJs = node.limit === undefined ? 'undefined' : this.operand(node.limit).js;
          lines.push(`${indent}const ${arrVar} = ${this.use('loopSlice')}(${rawCollectionJs}, ${offsetJs}, ${limitJs}, ${node.reversed});`);
          lines.push(`${indent}const ${lenVar} = ${arrVar}.length;`);
          if (node.elseBody !== undefined) lines.push(`${indent}if (${lenVar} === 0) {`);
          if (node.elseBody !== undefined) {
            const ef = this.compileBlock(node.elseBody, buf, `${indent}  `, lines, true);
            this.inspectFold(ef);
            this.inspect(joinRuns(runs, ef.runs));
            lines.push(`${indent}} else {`);
          }
          const loopIndent = node.elseBody !== undefined ? `${indent}  ` : indent;
          lines.push(`${loopIndent}for (let ${idxVar} = 0; ${idxVar} < ${lenVar}; ${idxVar} += 1) {`);
          lines.push(`${loopIndent}  const ${itemVar} = ${arrVar}[${idxVar}];`);
          lines.push(
            `${loopIndent}  const ${flVar} = { first: ${idxVar} === 0, last: ${idxVar} === ${lenVar} - 1, index: ${idxVar} + 1, index0: ${idxVar}, rindex: ${lenVar} - ${idxVar}, rindex0: ${lenVar} - ${idxVar} - 1, length: ${lenVar}, parentloop: ${parentFl} };`,
          );
          this.loopStack.push({ variable: node.variable, itemJs: itemVar, forloopJs: flVar });
          const savedFolds = new Map(this.localFolds);
          const bf = this.compileBlock(node.body, buf, `${loopIndent}  `, lines, true);
          this.loopStack.pop();
          this.inspectFold(bf);
          this.inspect(joinRuns(runs, bf.runs));
          for (const [k] of this.localFolds) {
            if (!savedFolds.has(k) || savedFolds.get(k) !== this.localFolds.get(k)) this.localFolds.set(k, LIQUID_DYNAMIC);
          }
          lines.push(`${loopIndent}}`);
          if (node.elseBody !== undefined) lines.push(`${indent}}`);
          runs = [...runs, ...bf.runs, ''];
          probed = LIQUID_DYNAMIC.probes.map(() => '');
          break;
        }
        case 'break':
          lines.push(`${indent}break;`);
          break;
        case 'continue':
          lines.push(`${indent}continue;`);
          break;
      }
    }
    return { runs, probes: probed };
  }

  private compileCondition(node: ConditionNode): string {
    if (node.kind === 'logical') {
      const left = this.compileCondition(node.left);
      const right = this.compileCondition(node.right);
      return `(${left} ${node.op === 'and' ? '&&' : '||'} ${right})`;
    }
    if (node.kind === 'truthy') {
      const val = this.operand(node.value);
      return `${this.use('truthy')}(${val.js})`;
    }
    const isSpecial = (token: LiquidToken): 'blank' | 'empty' | null =>
      token.type === 'path' && (token.value === 'blank' || token.value === 'empty') ? token.value : null;
    const leftSpecial = isSpecial(node.left);
    const rightSpecial = isSpecial(node.right);
    if ((node.op === '==' || node.op === '!=') && (leftSpecial !== null || rightSpecial !== null)) {
      const kind = rightSpecial ?? leftSpecial!;
      const other = rightSpecial !== null ? this.operand(node.left) : this.operand(node.right);
      const fn = this.use(kind === 'blank' ? 'isBlank' : 'isEmpty');
      return node.op === '==' ? `${fn}(${other.js})` : `!${fn}(${other.js})`;
    }
    const left = this.operand(node.left);
    const right = this.operand(node.right);
    switch (node.op) {
      case '==':
        return `${this.use('liquidEq')}(${left.js}, ${right.js})`;
      case '!=':
        return `!${this.use('liquidEq')}(${left.js}, ${right.js})`;
      case 'contains':
        return `${this.use('liquidContains')}(${left.js}, ${right.js})`;
      default:
        return `${this.use('liquidCmp')}(${left.js}, ${js(node.op)}, ${right.js})`;
    }
  }

  private compileExpr(expr: LiquidExpr): CompiledValue {
    return expr.filters.reduce<CompiledValue>((current, call, index) => this.filter(current, call, index), this.operand(expr.value));
  }

  private inspectFold(fold: LiquidFold): void {
    this.inspect(fold.runs);
    fold.probes.forEach((probe, index) => this.inspect(probeTexts(probe), index + 1));
  }

  private inspect(runs: readonly string[], channel = 0): void {
    const joined = runs.join('');
    const scanned = (this.scannedChars[channel] ?? 0) + joined.length;
    this.scannedChars[channel] = scanned;
    if (joined.length > MAX_CONSTANT_CHARS || scanned > MAX_FOLDED_CHARS) {
      return unsupported('the filters expand literal text beyond the supported size');
    }
    if (joined.length === 0) return;
    if (scanRawSecrets([...new Set([joined, ...runs])]).length > 0) throw new LiquidCredentialError();
  }

  private use(name: string): string {
    if (!this.needs.has(name)) {
      this.needs.add(name);
      for (const dependency of PRELUDE[name]!.needs) this.use(dependency);
    }
    return name;
  }

  private bind(path: string): string {
    if (!isValidKernelPath(path)) return unsupported('a variable does not resolve to a workflow path');
    const existing = this.variables.get(path);
    if (existing !== undefined) return `input.${existing}`;
    if (this.variables.size === LIQUID_MAX_VARIABLES) return unsupported(`the template uses more than ${LIQUID_MAX_VARIABLES} different variables`);
    const key = `v${this.variables.size}`;
    this.variables.set(path, key);
    this.input[key] = { $expr: path };
    return `input.${key}`;
  }

  private walkMemberChain(base: CompiledValue, segments: readonly string[], normalize: boolean, magicMembers = true): CompiledValue {
    let cur = base;
    let index = 0;
    while (index < segments.length) {
      const seg = segments[index]!;
      if (magicMembers && seg === 'size') {
        if (index !== segments.length - 1) return unsupported('".size" cannot be followed by another property');
        if (cur.kind === 'number' || cur.kind === 'mixed') return unsupported('".size" needs text or a list');
        const fold = foldFilter('size', cur.fold, [], false);
        this.inspectFold(fold);
        return { js: `${this.use('size')}(${cur.js})`, kind: 'number', fold };
      }
      if (magicMembers && (seg === 'first' || seg === 'last')) {
        if (cur.kind !== 'any' && cur.kind !== 'list') return unsupported(`".${seg}" needs a list`);
        const fold = foldFilter(seg, cur.fold, [], false);
        this.inspectFold(fold);
        cur = { js: `${this.use('item')}(${cur.js}, ${seg === 'first' ? 0 : -1})`, kind: 'any', fold };
        index += 1;
        continue;
      }
      let end = index;
      while (end < segments.length && !(magicMembers && ['size', 'first', 'last'].includes(segments[end]!))) end += 1;
      const run = segments.slice(index, end);
      const mapped = normalize && this.options.normalizePropertyPath ? (this.options.normalizePropertyPath(run) ?? run) : run;
      for (const propName of mapped) {
        cur = { js: `${this.use('prop')}(${cur.js}, ${js(propName)})`, kind: 'any', fold: LIQUID_DYNAMIC };
      }
      index = end;
    }
    return cur;
  }

  private operand(token: LiquidToken): CompiledValue {
    if (token.type === 'string') {
      this.literals.push(token.value);
      return { js: js(token.value), kind: 'text', literal: token.value, fold: foldConstant(token.value) };
    }
    if (token.type === 'number') {
      this.literals.push(token.value);
      const parsed = Number(token.value);
      const value = parsed === 0 ? 0 : parsed;
      if (!token.value.includes('.') && Number.isSafeInteger(value)) return { js: String(value), kind: 'number', fold: foldConstant(value) };
      return { js: js(token.value), kind: 'number', fold: foldConstant(token.value) };
    }
    if (Object.hasOwn(KEYWORDS, token.value)) return KEYWORDS[token.value]!;

    const segments = splitPathSegments(token.value);
    const root = segments[0]!;
    const rest = segments.slice(1);

    if (root === 'forloop' && this.loopStack.length > 0) {
      const fl = this.loopStack[this.loopStack.length - 1]!.forloopJs;
      return this.walkMemberChain({ js: fl, kind: 'any', fold: LIQUID_DYNAMIC }, rest, false, false);
    }

    for (let i = this.loopStack.length - 1; i >= 0; i -= 1) {
      const scope = this.loopStack[i]!;
      if (scope.variable === root) {
        return this.walkMemberChain({ js: scope.itemJs, kind: 'any', fold: LIQUID_DYNAMIC }, rest, true);
      }
    }

    if (this.declaredLocals.has(root)) {
      this.usesLocals = true;
      const baseFold = this.localFolds.get(root) ?? LIQUID_DYNAMIC;
      const base: CompiledValue = { js: `__locals[${js(root)}]`, kind: 'any', fold: baseFold };
      return rest.length === 0 ? base : this.walkMemberChain(base, rest, true);
    }

    const magicIndex = segments.findIndex((seg, idx) => idx > 0 && (seg === 'size' || seg === 'first' || seg === 'last'));
    if (magicIndex > 0) {
      const prefix = segments.slice(0, magicIndex).join('.');
      const resolved = this.options.resolvePath(prefix);
      if (resolved === null) return unsupported(`variable "${prefix.slice(0, 120)}" cannot be resolved to a workflow path`);
      const base: CompiledValue =
        typeof resolved === 'string'
          ? { js: this.bind(resolved), kind: 'any', fold: LIQUID_DYNAMIC }
          : { js: `${this.use('csv')}(${this.bind(resolved.path)})`, kind: 'list', fold: LIQUID_DYNAMIC_LIST };
      return this.walkMemberChain(base, segments.slice(magicIndex), true);
    }

    const resolved = this.options.resolvePath(token.value);
    if (resolved === null) return unsupported(`variable "${token.value.slice(0, 120)}" cannot be resolved to a workflow path`);
    if (typeof resolved === 'string') return { js: this.bind(resolved), kind: 'any', fold: LIQUID_DYNAMIC };
    return { js: `${this.use('csv')}(${this.bind(resolved.path)})`, kind: 'list', fold: LIQUID_DYNAMIC_LIST };
  }

  private filter(value: CompiledValue, call: FilterCall, index: number): CompiledValue {
    const { name } = call;
    const arity = Object.hasOwn(FILTER_ARITY, name) ? FILTER_ARITY[name] : undefined;
    if (arity === undefined) return unsupported(`filter "${name.slice(0, 64)}" is not supported`);
    if (call.args.length < arity[0] || call.args.length > arity[1]) return unsupported(`filter "${name}" has the wrong number of arguments`);
    if (value.kind === 'list' && !LIST_FILTERS.has(name)) return unsupported(`filter "${name}" cannot be applied to a list`);
    const args = call.args.map(argument => this.operand(argument));
    if (args.some(argument => argument.kind === 'list')) return unsupported(`filter "${name}" cannot take a list argument`);
    const argument = args[0]?.js ?? '""';
    const numberText = name === 'json' && value.kind === 'number' && value.fold.constant !== undefined;
    const fold =
      name === 'date'
        ? LIQUID_DYNAMIC
        : numberText
          ? foldConstant(value.fold.runs.join(''))
          : foldFilter(name, value.fold, args.map(item => item.fold), call.allowFalse?.value === 'true');
    this.inspectFold(fold);
    const text = (code: string): CompiledValue => ({ js: code, kind: 'text', fold });
    const asText = (code: string): string => `${this.use('text')}(${code})`;
    if (Object.hasOwn(ARITHMETIC, name)) {
      return { js: `${this.use('calculate')}(${value.js}, "${ARITHMETIC[name]!}", ${argument})`, kind: 'number', fold };
    }
    switch (name) {
      case 'date':
        return this.date(value, args[0]!, index);
      case 'downcase':
        return text(`${asText(value.js)}.toLowerCase()`);
      case 'upcase':
        return text(`${asText(value.js)}.toUpperCase()`);
      case 'capitalize':
        return text(`${this.use('capitalize')}(${value.js})`);
      case 'strip':
        return text(`${this.use('trim')}(${value.js}, true, true)`);
      case 'lstrip':
        return text(`${this.use('trim')}(${value.js}, true, false)`);
      case 'rstrip':
        return text(`${this.use('trim')}(${value.js}, false, true)`);
      case 'replace':
      case 'remove':
        if (args[0]!.literal === '') return unsupported(`filter "${name}" needs non-empty search text`);
        if (args[1]?.literal?.includes('\\')) return unsupported('filter "replace" does not support backslashes in the replacement');
        return text(`${this.use('replace')}(${value.js}, ${argument}, ${args[1]?.js ?? '""'})`);
      case 'replace_first':
      case 'remove_first':
        if (args[0]!.literal === '') return unsupported(`filter "${name}" needs non-empty search text`);
        if (args[1]?.literal?.includes('\\')) return unsupported('filter "replace_first" does not support backslashes in the replacement');
        return text(`${this.use('replaceFirst')}(${value.js}, ${argument}, ${args[1]?.js ?? '""'})`);
      case 'append':
        return text(`(${asText(value.js)} + ${asText(argument)})`);
      case 'prepend':
        return text(`(${asText(argument)} + ${asText(value.js)})`);
      case 'url_encode':
        return text(`${this.use('urlEncode')}(${value.js})`);
      case 'split':
        return { js: `${this.use('split')}(${value.js}, ${argument})`, kind: 'list', fold };
      case 'join':
        return text(`${this.use('join')}(${value.js}, ${args[0]?.js ?? '" "'})`);
      case 'size':
        if (value.kind === 'number' || value.kind === 'mixed') return unsupported('filter "size" needs text or a list');
        return { js: `${this.use('size')}(${value.js})`, kind: 'number', fold };
      case 'first':
      case 'last':
        if (value.kind !== 'any' && value.kind !== 'list') return unsupported(`filter "${name}" needs a list`);
        return { js: `${this.use('item')}(${value.js}, ${name === 'first' ? 0 : -1})`, kind: 'any', fold };
      case 'default':
        return this.fallback(value, args[0] ?? KEYWORDS.blank!, call.allowFalse, fold);
      case 'json':
        if (value.kind === 'mixed') return unsupported('filter "json" cannot follow a default that mixes text and numbers');
        return text(value.kind === 'number' ? asText(value.js) : `JSON.stringify(${value.js} ?? null)`);
      case 'money':
        return text(`${this.use('formatMoney')}(${value.js}, "money"${args[0] ? `, ${args[0].js}` : ''})`);
      case 'money_with_currency':
        return text(`${this.use('formatMoney')}(${value.js}, "with"${args[0] ? `, ${args[0].js}` : ''})`);
      case 'money_without_currency':
        return text(`${this.use('formatMoney')}(${value.js}, "without")`);
      case 'round':
        return { js: `${this.use('roundNum')}(${value.js}${args[0] ? `, ${args[0].js}` : ''})`, kind: 'number', fold };
      case 'floor':
        return { js: `String(Math.floor(${this.use('decNum')}(${value.js})))`, kind: 'number', fold };
      case 'ceil':
        return { js: `String(Math.ceil(${this.use('decNum')}(${value.js})))`, kind: 'number', fold };
      case 'abs':
        return { js: `${this.use('absNum')}(${value.js})`, kind: 'number', fold };
      case 'at_least':
        return { js: `${this.use('clampNum')}(${value.js}, ${argument}, true)`, kind: 'number', fold };
      case 'at_most':
        return { js: `${this.use('clampNum')}(${value.js}, ${argument}, false)`, kind: 'number', fold };
      case 'map': {
        if (value.kind !== 'any' && value.kind !== 'list') return unsupported('filter "map" needs a list');
        const mapKey =
          args[0]!.literal !== undefined && this.options.normalizePropertyPath
            ? (this.options.normalizePropertyPath(args[0]!.literal.split('.'))?.join('.') ?? args[0]!.literal)
            : null;
        return { js: `${this.use('mapList')}(${value.js}, ${mapKey !== null ? js(mapKey) : argument})`, kind: 'list', fold };
      }
      case 'where': {
        if (value.kind !== 'any' && value.kind !== 'list') return unsupported('filter "where" needs a list');
        const whereKey =
          args[0]!.literal !== undefined && this.options.normalizePropertyPath
            ? (this.options.normalizePropertyPath(args[0]!.literal.split('.'))?.join('.') ?? args[0]!.literal)
            : null;
        return {
          js: `${this.use('whereList')}(${value.js}, ${whereKey !== null ? js(whereKey) : argument}, ${args.length > 1}, ${args[1]?.js ?? 'undefined'})`,
          kind: 'list',
          fold,
        };
      }
      case 'sort': {
        if (value.kind !== 'any' && value.kind !== 'list') return unsupported('filter "sort" needs a list');
        const sortKey =
          args[0]?.literal !== undefined && this.options.normalizePropertyPath
            ? (this.options.normalizePropertyPath(args[0].literal.split('.'))?.join('.') ?? args[0].literal)
            : null;
        return {
          js: `${this.use('sortList')}(${value.js}${args[0] ? `, ${sortKey !== null ? js(sortKey) : args[0].js}` : ''})`,
          kind: 'list',
          fold,
        };
      }
      case 'uniq':
        if (value.kind !== 'any' && value.kind !== 'list') return unsupported('filter "uniq" needs a list');
        return { js: `${this.use('uniqList')}(${value.js})`, kind: 'list', fold };
      case 'compact':
        if (value.kind !== 'any' && value.kind !== 'list') return unsupported('filter "compact" needs a list');
        return { js: `${this.use('compactList')}(${value.js})`, kind: 'list', fold };
      case 'reverse':
        if (value.kind !== 'any' && value.kind !== 'list') return unsupported('filter "reverse" needs a list');
        return { js: `${this.use('reverseList')}(${value.js})`, kind: 'list', fold };
      case 'slice':
        return {
          js: `${this.use('sliceVal')}(${value.js}, ${argument}${args[1] ? `, ${args[1].js}` : ''})`,
          kind: value.kind === 'list' ? 'list' : value.kind === 'text' ? 'text' : 'any',
          fold,
        };
      case 'truncate':
        return text(`${this.use('truncateText')}(${value.js}, ${args[0]?.js ?? 'undefined'}, ${args[1]?.js ?? 'undefined'})`);
      case 'truncatewords':
        return text(`${this.use('truncateWords')}(${value.js}, ${args[0]?.js ?? 'undefined'}, ${args[1]?.js ?? 'undefined'})`);
      case 'newline_to_br':
        return text(`${this.use('newlineToBr')}(${value.js})`);
      case 'strip_html':
        return text(`${this.use('stripHtml')}(${value.js})`);
      case 'escape':
        return text(`${this.use('escapeHtml')}(${value.js})`);
      default:
        return unsupported(`filter "${name}" is not supported`);
    }
  }

  private fallback(value: CompiledValue, replacement: CompiledValue, allowFalse: LiquidToken | undefined, fold: LiquidFold): CompiledValue {
    if (allowFalse !== undefined && (allowFalse.type !== 'path' || !['true', 'false'].includes(allowFalse.value))) {
      return unsupported('filter "default" needs allow_false to be true or false');
    }
    const kind = value.kind === replacement.kind ? value.kind : value.kind === 'number' || replacement.kind === 'number' ? 'mixed' : 'any';
    return { js: `${this.use('fallback')}(${value.js}, ${replacement.js}, ${allowFalse?.value ?? 'false'})`, kind, fold };
  }

  private date(value: CompiledValue, format: CompiledValue, index: number): CompiledValue {
    if (format.literal === undefined) return unsupported('filter "date" needs a literal format');
    if (format.literal === '') return value;
    const formatter = this.dateFormat(format.literal);
    let runs: readonly string[] = formatter.runs;
    this.warnings.add(UTC_WARNING);
    let source = value.js;
    if (value.literal !== undefined) {
      const literal = value.literal.toLowerCase();
      if (literal === 'now' || literal === 'today') {
        if (!this.options.nowPath) return unsupported(`"${literal}" has no fixed event time at this step`);
        this.warnings.add(EVENT_TIME_WARNING);
        source = `${this.use('clock')}(${this.bind(this.options.nowPath)})`;
      } else if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?$/.test(value.literal)) {
        return unsupported('filter "date" needs "now", a UTC ISO 8601 date or a variable');
      } else {
        runs = [formatter.sample];
      }
    } else if (index > 0 && value.kind === 'text') {
      return unsupported('filter "date" must come before text filters');
    }
    const isLiteral = value.literal !== undefined;
    const fold = { runs, probes: value.fold.probes.map(probe => (!isLiteral && (probe === '' || probe === null) ? probe : formatter.sample)) };
    this.inspectFold(fold);
    return { js: `${this.use('formatDate')}(${source}, at => ${formatter.js})`, kind: 'text', fold };
  }

  private dateFormat(format: string): DateFormat {
    const pieces: string[] = [];
    let runs: readonly string[] = [''];
    let sample = '';
    let literal = '';
    const flush = (): void => {
      if (literal !== '') pieces.push(js(literal));
      runs = joinRuns(runs, [literal]);
      sample += literal;
      literal = '';
    };
    for (const match of format.matchAll(/%(-?)(:z|[A-Za-z%])|%|[^%]+/g)) {
      const directive = match[2];
      if (match[0] === '%') return unsupported('the date format contains a directive that is not supported');
      if (directive === undefined) {
        literal += match[0];
        continue;
      }
      const number = Object.hasOwn(DATE_NUMBERS, directive) ? DATE_NUMBERS[directive] : undefined;
      if (match[1] === '-' && number === undefined) return unsupported(`date directive "${match[0]}" is not supported`);
      if (Object.hasOwn(DATE_LITERALS, directive)) {
        literal += DATE_LITERALS[directive]!;
        continue;
      }
      flush();
      if (Object.hasOwn(DATE_SHORTHANDS, directive)) {
        const shorthand = this.dateFormat(DATE_SHORTHANDS[directive]!);
        pieces.push(shorthand.js);
        runs = joinRuns(runs, shorthand.runs);
        sample += shorthand.sample;
        continue;
      }
      runs = joinRuns(runs, LIQUID_DYNAMIC.runs);
      sample += '0'.repeat(number?.[1] ?? 10);
      if (number !== undefined) {
        pieces.push(match[1] === '-' ? `String(${number[0]})` : `${this.use('pad')}(${number[0]}, ${number[1]}, "${number[2]}")`);
        continue;
      }
      const text = Object.hasOwn(DATE_TEXT, directive) ? DATE_TEXT[directive] : undefined;
      if (text === undefined) return unsupported(`date directive "${match[0]}" is not supported`);
      text.needs?.forEach(name => this.use(name));
      pieces.push(text.js);
    }
    flush();
    return { js: pieces.join(' + '), runs, sample };
  }
}

const result = (translation: LiquidTranslation, input?: LiquidTranslateResult['input']): LiquidTranslateResult => ({
  mode: translation.targetKind,
  ...(translation.expression === undefined ? {} : { expression: translation.expression }),
  ...(translation.jsCode === undefined ? {} : { jsCode: translation.jsCode }),
  ...(input === undefined ? {} : { input }),
  liquidTranslations: [translation],
});

export function translateLiquidTemplate(template: string, options: LiquidTranslateOptions): LiquidTranslateResult {
  const reject = (reason: string, source = template): LiquidTranslateResult =>
    result({ source, targetKind: 'unsupported', warnings: [reason] });
  if (typeof template !== 'string') return reject('the template is not text', '');
  if (template.length > LIQUID_MAX_TEMPLATE_CHARS) {
    return reject(`the template is longer than ${LIQUID_MAX_TEMPLATE_CHARS} characters`, template.slice(0, 256));
  }
  if (hasLoneSurrogate(template)) return reject('the template contains invalid Unicode', '');
  if (scanRawSecrets(template).length > 0) return reject('the template contains a raw credential', '[redacted]');
  const literalExpression = quoteKernelLiteral(template);
  if (!/\{[{%]/.test(template) && [...literalExpression].length <= KERNEL_MAX_EXPR_LEN) {
    return { mode: 'expr', expression: literalExpression, liquidTranslations: [] };
  }
  try {
    const { nodes, hasTags } = parseTemplate(template);
    const compiler = new TemplateCompiler(options);
    const only = !hasTags && nodes.length === 1 ? nodes[0]! : undefined;
    if (
      only !== undefined &&
      only.kind === 'output' &&
      only.expr.filters.length === 0 &&
      only.expr.value.type === 'path' &&
      !Object.hasOwn(KEYWORDS, only.expr.value.value) &&
      !hasMagicCollectionSegment(only.expr.value.value)
    ) {
      const resolved = options.resolvePath(only.expr.value.value);
      const expression = typeof resolved === 'string' ? resolved : resolved?.path;
      if (expression !== undefined && isValidKernelPath(expression) && expression.length <= KERNEL_MAX_EXPR_LEN) {
        return result({ source: template, targetKind: 'expr', expression, warnings: [] });
      }
    }
    const jsCode = compiler.compile(nodes, hasTags);
    return result({ source: template, targetKind: 'quickjs', jsCode, warnings: [...compiler.warnings] }, compiler.input);
  } catch (error) {
    if (error instanceof LiquidCredentialError) return reject('the template contains a raw credential', '[redacted]');
    if (error instanceof LiquidUnsupportedError) return reject(error.message);
    if (error instanceof LiquidExpansionError) return reject('the filters expand literal text beyond the supported size');
    throw error;
  }
}
