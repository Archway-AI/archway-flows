export type LiquidConstant = null | boolean | number | string | readonly LiquidConstant[];

export interface LiquidFold {
  readonly runs: readonly string[];
  readonly constant?: LiquidConstant;
  readonly probes: readonly LiquidConstant[];
}

export const LIQUID_DYNAMIC: LiquidFold = { runs: ['', ''], probes: ['', 0] };
export const LIQUID_DYNAMIC_LIST: LiquidFold = { runs: ['', ''], probes: [[], ['0']] };
export const LIQUID_BLANKS = '\0\t\n\v\f\r ';

const MAX_EXPANSION_CHARS = 65_536;

export class LiquidExpansionError extends Error {}
class LiquidRuntimeFailure extends Error {}

const failAtRuntime = (): never => {
  throw new LiquidRuntimeFailure();
};

function checkExpansion(length: number): void {
  if (length > MAX_EXPANSION_CHARS) throw new LiquidExpansionError();
}

export function trimLiquid(source: string, fromStart: boolean, fromEnd: boolean): string {
  let start = 0;
  let end = source.length;
  while (fromStart && start < end && LIQUID_BLANKS.includes(source[start]!)) start += 1;
  while (fromEnd && end > start && LIQUID_BLANKS.includes(source[end - 1]!)) end -= 1;
  return source.slice(start, end);
}

function textOf(value: LiquidConstant): string {
  if (value === null) return '';
  if (typeof value === 'object') return failAtRuntime();
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return failAtRuntime();
  return String(value);
}

export function renderConstant(value: LiquidConstant): string {
  return typeof value === 'object' && value !== null ? value.map(renderConstant).join('') : textOf(value);
}

export function foldConstant(constant: LiquidConstant): LiquidFold {
  return { constant, runs: [renderConstant(constant)], probes: LIQUID_DYNAMIC.probes.map(() => constant) };
}

export function probeTexts(probe: LiquidConstant): readonly string[] {
  return typeof probe === 'object' && probe !== null ? probe.map(renderConstant) : [renderConstant(probe)];
}

export function joinRuns(left: readonly string[], right: readonly string[]): string[] {
  return [...left.slice(0, -1), `${left.at(-1) ?? ''}${right[0] ?? ''}`, ...right.slice(1)];
}

function capitalize(value: string): string {
  const [first = '', ...rest] = value;
  return first.toUpperCase() + rest.join('').toLowerCase();
}

function urlEncode(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, '+');
}

function replaceText(value: string, search: string, replacement: string): string {
  if (search === '' || replacement.includes('\\')) return failAtRuntime();
  const pieces = value.split(search);
  checkExpansion(value.length + (pieces.length - 1) * (replacement.length - search.length));
  return pieces.join(replacement);
}

function replaceFirstText(value: string, search: string, replacement: string): string {
  if (search === '' || replacement.includes('\\')) return failAtRuntime();
  const index = value.indexOf(search);
  if (index === -1) return value;
  checkExpansion(value.length + replacement.length - search.length);
  return `${value.slice(0, index)}${replacement}${value.slice(index + search.length)}`;
}

function splitText(value: string, separator: string): string[] {
  if (separator === ' ') return value.split(/[\0\t\n\v\f\r ]+/).filter(item => item !== '');
  const items = separator === '' ? [...value] : value.split(separator);
  while (items.length > 0 && items[items.length - 1] === '') items.pop();
  return items;
}

function joinText(value: LiquidConstant, glue: string): string {
  if (value === null || typeof value !== 'object') return textOf(value);
  const items = value.map(textOf);
  checkExpansion(items.reduce((total, item) => total + item.length + glue.length, 0));
  return items.join(glue);
}

function sizeOf(value: LiquidConstant): number {
  if (value === null) return 0;
  if (typeof value === 'string') return [...value].length;
  return typeof value === 'object' ? value.length : failAtRuntime();
}

function itemOf(value: LiquidConstant, index: number): LiquidConstant {
  if (value === null) return null;
  return typeof value === 'object' ? (value.at(index) ?? null) : failAtRuntime();
}

function isBlank(value: LiquidConstant): boolean {
  return value === null || value === '' || (typeof value === 'object' && value.length === 0);
}

interface Decimal {
  readonly digits: number;
  readonly scale: number;
  readonly isFloat: boolean;
}

function exact(value: number): number {
  return Number.isSafeInteger(value) ? value : failAtRuntime();
}

function decimalOf(value: LiquidConstant): Decimal {
  const raw = textOf(value).trim();
  const parts = /^(-?\d+)\.(\d+)$/.exec(raw);
  if (parts) return { digits: exact(Number(`${parts[1]}${parts[2]}`)), scale: parts[2]!.length, isFloat: true };
  return { digits: exact(Number(/^[+-]?\d+/.exec(raw)?.[0] ?? 0)), scale: 0, isFloat: false };
}

function decimalToNumber(dec: Decimal): number {
  return dec.scale === 0 ? dec.digits : Number(`${dec.digits}e-${dec.scale}`);
}

function formatFloat(result: number): string {
  if (result === 0) return '0.0';
  if (Math.abs(result) < 0.0001 || Math.abs(result) >= 1e16) return failAtRuntime();
  return Number.isInteger(result) ? `${result}.0` : String(result);
}

function calculate(leftValue: LiquidConstant, name: string, rightValue: LiquidConstant): string {
  const left = decimalOf(leftValue);
  const right = decimalOf(rightValue);
  const isFloat = left.isFloat || right.isFloat;
  const scale = Math.max(left.scale, right.scale);
  const a = exact(left.digits * 10 ** (scale - left.scale));
  const b = exact(right.digits * 10 ** (scale - right.scale));
  if ((name === 'divided_by' || name === 'modulo') && b === 0) return failAtRuntime();
  let digits: number;
  let places = scale;
  if (name === 'plus') digits = exact(a + b);
  else if (name === 'minus') digits = exact(a - b);
  else if (name === 'times') {
    digits = exact(left.digits * right.digits);
    places = left.scale + right.scale;
  } else if (name === 'modulo') digits = ((a % b) + b) % b;
  else {
    digits = isFloat ? a / b : Math.floor(a / b);
    places = 0;
  }
  if (!isFloat) return String(digits);
  const result = places === 0 ? digits : Number(`${digits}e-${places}`);
  return formatFloat(result);
}

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  USD: '$',
  CAD: '$',
  AUD: '$',
  NZD: '$',
  MXN: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
  INR: '₹',
};

function formatMoney(value: LiquidConstant, mode: 'money' | 'money_with_currency' | 'money_without_currency', currencyArg?: LiquidConstant): string {
  if (value === null || value === '') return '';
  const raw = textOf(value).trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(raw)) return failAtRuntime();
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || Math.abs(parsed) >= 1e15) return failAtRuntime();
  const fixed = Math.abs(parsed).toFixed(2);
  const [intPart = '0', fracPart = '00'] = fixed.split('.');
  const formatted = `${intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${fracPart}`;
  const sign = parsed < 0 && fixed !== '0.00' ? '-' : '';
  if (mode === 'money_without_currency') return `${sign}${formatted}`;
  const rawCur = currencyArg !== undefined && currencyArg !== null ? textOf(currencyArg).trim() : '';
  const code = rawCur === '' ? 'USD' : rawCur.toUpperCase();
  const symbol = Object.hasOwn(CURRENCY_SYMBOLS, code)
    ? CURRENCY_SYMBOLS[code]!
    : /^[A-Z]{3}$/.test(code)
      ? '$'
      : rawCur;
  if (mode === 'money') return `${sign}${symbol}${formatted}`;
  const suffix = /^[A-Z]{3}$/.test(code) ? code : 'USD';
  return `${sign}${symbol}${formatted} ${suffix}`;
}

function roundNumber(value: LiquidConstant, placesArg?: LiquidConstant): string {
  const dec = decimalOf(value);
  const num = decimalToNumber(dec);
  const places = placesArg === undefined ? 0 : Math.max(0, Math.min(12, Math.trunc(decimalToNumber(decimalOf(placesArg)))));
  const factor = 10 ** places;
  const shifted = Math.abs(num) * factor;
  const rounded = (num < 0 ? -1 : 1) * Math.round(shifted + 1e-12) / factor;
  if (places === 0) return String(rounded === 0 ? 0 : rounded);
  return formatFloat(rounded);
}

function absNumber(value: LiquidConstant): string {
  const dec = decimalOf(value);
  const num = Math.abs(decimalToNumber(dec));
  return dec.isFloat ? formatFloat(num) : String(num);
}

function clampNumber(value: LiquidConstant, bound: LiquidConstant, mode: 'min' | 'max'): string {
  const left = decimalOf(value);
  const right = decimalOf(bound);
  const a = decimalToNumber(left);
  const b = decimalToNumber(right);
  const chosen = mode === 'max' ? Math.max(a, b) : Math.min(a, b);
  return left.isFloat || right.isFloat ? formatFloat(chosen) : String(chosen);
}

function sliceValue(value: LiquidConstant, offsetArg: LiquidConstant, lengthArg?: LiquidConstant): LiquidConstant {
  const offset = Math.trunc(decimalToNumber(decimalOf(offsetArg)));
  const length = lengthArg === undefined ? 1 : Math.trunc(decimalToNumber(decimalOf(lengthArg)));
  if (value !== null && typeof value === 'object') {
    if (length <= 0) return [];
    const start = offset < 0 ? value.length + offset : offset;
    if (start < 0 || start >= value.length) return [];
    return value.slice(start, start + length);
  }
  const chars = [...textOf(value)];
  if (length <= 0) return '';
  const start = offset < 0 ? chars.length + offset : offset;
  if (start < 0 || start >= chars.length) return '';
  return chars.slice(start, start + length).join('');
}

function truncateText(value: LiquidConstant, limitArg?: LiquidConstant, ellipsisArg?: LiquidConstant): string {
  const source = textOf(value);
  const limit = limitArg === undefined ? 50 : Math.max(0, Math.trunc(decimalToNumber(decimalOf(limitArg))));
  const ellipsis = ellipsisArg === undefined ? '...' : textOf(ellipsisArg);
  const chars = [...source];
  if (chars.length <= limit) return source;
  const ellChars = [...ellipsis];
  const keep = Math.max(0, limit - ellChars.length);
  const out = `${chars.slice(0, keep).join('')}${ellipsis}`;
  checkExpansion(out.length);
  return out;
}

function truncateWordsText(value: LiquidConstant, limitArg?: LiquidConstant, ellipsisArg?: LiquidConstant): string {
  const source = textOf(value);
  const limit = limitArg === undefined ? 15 : Math.max(1, Math.trunc(decimalToNumber(decimalOf(limitArg))));
  const ellipsis = ellipsisArg === undefined ? '...' : textOf(ellipsisArg);
  const trimmed = source.trim();
  const words = trimmed === '' ? [] : trimmed.split(/\s+/);
  if (words.length <= limit) return source;
  const out = `${words.slice(0, limit).join(' ')}${ellipsis}`;
  checkExpansion(out.length);
  return out;
}

function newlineToBr(value: string): string {
  const out = value.replace(/\r?\n/g, '<br />\n');
  checkExpansion(out.length);
  return out;
}

function stripHtml(value: string): string {
  return value
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, '');
}

function escapeHtml(value: string): string {
  const table: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const out = value.replace(/[&<>"']/g, ch => table[ch]!);
  checkExpansion(out.length);
  return out;
}

function sortList(value: LiquidConstant): LiquidConstant[] {
  if (value === null) return [];
  if (typeof value !== 'object') return failAtRuntime();
  return [...value].sort((left, right) => {
    if (left === null && right === null) return 0;
    if (left === null) return 1;
    if (right === null) return -1;
    if (typeof left === 'number' && typeof right === 'number') return left - right;
    const a = String(left);
    const b = String(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function uniqList(value: LiquidConstant): LiquidConstant[] {
  if (value === null) return [];
  if (typeof value !== 'object') return failAtRuntime();
  const seen = new Set<string>();
  const out: LiquidConstant[] = [];
  for (const entry of value) {
    const key = `${typeof entry}:${JSON.stringify(entry)}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(entry);
    }
  }
  return out;
}

function compactList(value: LiquidConstant): LiquidConstant[] {
  if (value === null) return [];
  if (typeof value !== 'object') return failAtRuntime();
  return value.filter(entry => entry !== null);
}

function reverseList(value: LiquidConstant): LiquidConstant[] {
  if (value === null) return [];
  if (typeof value !== 'object') return failAtRuntime();
  return [...value].reverse();
}

function applyFilter(name: string, value: LiquidConstant, args: readonly LiquidConstant[], allowFalse: boolean): LiquidConstant {
  const argument = args[0] ?? null;
  switch (name) {
    case 'downcase':
      return textOf(value).toLowerCase();
    case 'upcase':
      return textOf(value).toUpperCase();
    case 'capitalize':
      return capitalize(textOf(value));
    case 'strip':
    case 'lstrip':
    case 'rstrip':
      return trimLiquid(textOf(value), name !== 'rstrip', name !== 'lstrip');
    case 'replace':
    case 'remove':
      return replaceText(textOf(value), textOf(argument), textOf(args[1] ?? null));
    case 'replace_first':
    case 'remove_first':
      return replaceFirstText(textOf(value), textOf(argument), textOf(args[1] ?? null));
    case 'append':
      return textOf(value) + textOf(argument);
    case 'prepend':
      return textOf(argument) + textOf(value);
    case 'url_encode':
      return urlEncode(textOf(value));
    case 'split':
      return splitText(textOf(value), textOf(argument));
    case 'join':
      return joinText(value, args.length === 0 ? ' ' : textOf(argument));
    case 'size':
      return sizeOf(value);
    case 'first':
      return itemOf(value, 0);
    case 'last':
      return itemOf(value, -1);
    case 'default':
      return isBlank(value) || (value === false && !allowFalse) ? (args.length === 0 ? '' : argument) : value;
    case 'json':
      return JSON.stringify(value);
    case 'money':
    case 'money_with_currency':
    case 'money_without_currency':
      return formatMoney(value, name, args[0]);
    case 'round':
      return roundNumber(value, args[0]);
    case 'floor':
      return String(Math.floor(decimalToNumber(decimalOf(value))));
    case 'ceil':
      return String(Math.ceil(decimalToNumber(decimalOf(value))));
    case 'abs':
      return absNumber(value);
    case 'at_least':
      return clampNumber(value, argument, 'max');
    case 'at_most':
      return clampNumber(value, argument, 'min');
    case 'slice':
      return sliceValue(value, argument, args[1]);
    case 'truncate':
      return truncateText(value, args[0], args[1]);
    case 'truncatewords':
      return truncateWordsText(value, args[0], args[1]);
    case 'newline_to_br':
      return newlineToBr(textOf(value));
    case 'strip_html':
      return stripHtml(textOf(value));
    case 'escape':
      return escapeHtml(textOf(value));
    case 'sort':
      return args.length === 0 ? sortList(value) : failAtRuntime();
    case 'uniq':
      return uniqList(value);
    case 'compact':
      return compactList(value);
    case 'reverse':
      return reverseList(value);
    case 'map':
    case 'where':
      return failAtRuntime();
    default:
      return calculate(value, name, argument);
  }
}

function foldDynamicFilter(name: string, value: LiquidFold, args: readonly LiquidFold[]): readonly string[] {
  const { runs } = value;
  const argument = args[0]?.runs ?? [''];
  const hasText = runs.some(run => run !== '');
  switch (name) {
    case 'downcase':
      return runs.map(run => run.toLowerCase());
    case 'upcase':
      return runs.map(run => run.toUpperCase());
    case 'capitalize':
      return runs.map((run, index) => (index === 0 ? capitalize(run) : run.toLowerCase()));
    case 'strip':
    case 'lstrip':
    case 'rstrip':
      return runs.map((run, index) =>
        trimLiquid(run, name !== 'rstrip' && index === 0, name !== 'lstrip' && index === runs.length - 1),
      );
    case 'url_encode':
      return runs.map(urlEncode);
    case 'escape':
      return runs.map(escapeHtml);
    case 'newline_to_br':
      return runs.map(newlineToBr);
    case 'strip_html':
      return runs.map(stripHtml);
    case 'append':
      return joinRuns(runs, argument);
    case 'prepend':
      return joinRuns(argument, runs);
    case 'replace':
    case 'remove': {
      const replacement = args[1]?.runs ?? [''];
      const search = args[0]?.constant;
      if (!hasText || typeof search !== 'string' || search === '') return [...runs, ...replacement, ''];
      return runs.flatMap(run => {
        const pieces = run.split(search);
        checkExpansion(run.length + pieces.length * replacement.join('').length);
        const [first = '', ...rest] = pieces;
        const replaced = [first];
        for (const piece of rest) {
          replaced[replaced.length - 1] += replacement[0] ?? '';
          replaced.push(...replacement.slice(1));
          replaced[replaced.length - 1] += piece;
        }
        return replaced;
      });
    }
    case 'replace_first':
    case 'remove_first': {
      const replacement = args[1]?.runs ?? [''];
      const search = args[0]?.constant;
      if (!hasText || typeof search !== 'string' || search === '') return [...runs, ...replacement, ''];
      let replacedOnce = false;
      return runs.flatMap(run => {
        if (replacedOnce) return [run];
        const index = run.indexOf(search);
        if (index === -1) return [run];
        replacedOnce = true;
        checkExpansion(run.length + replacement.join('').length);
        const before = run.slice(0, index);
        const after = run.slice(index + search.length);
        if (replacement.length <= 1) return [`${before}${replacement[0] ?? ''}${after}`];
        return [before + (replacement[0] ?? ''), ...replacement.slice(1, -1), (replacement.at(-1) ?? '') + after];
      });
    }
    case 'split': {
      const separator = args[0]?.constant;
      return typeof separator === 'string' && separator !== '' ? runs.map(run => run.replaceAll(separator, '')) : runs;
    }
    case 'join':
    case 'default':
      return hasText ? runs : [...runs, ...argument, ''];
    case 'truncate':
    case 'truncatewords': {
      const ellipsis = args[1]?.runs ?? ['...'];
      return [...runs, ...ellipsis, ''];
    }
    case 'money':
    case 'money_with_currency':
      return [...argument, ''];
    case 'first':
    case 'last':
    case 'json':
    case 'uniq':
    case 'compact':
    case 'reverse':
    case 'sort':
    case 'slice':
      return runs;
    default:
      return LIQUID_DYNAMIC.runs;
  }
}

function attemptFilter(name: string, value: LiquidConstant, args: readonly LiquidConstant[], allowFalse: boolean): LiquidConstant | undefined {
  try {
    return applyFilter(name, value, args, allowFalse);
  } catch (error) {
    if (error instanceof LiquidRuntimeFailure) return undefined;
    throw error;
  }
}

export function foldFilter(name: string, value: LiquidFold, args: readonly LiquidFold[], allowFalse: boolean): LiquidFold {
  const constants = args.flatMap(argument => (argument.constant === undefined ? [] : [argument.constant]));
  if (value.constant === undefined || constants.length !== args.length) {
    const probes = LIQUID_DYNAMIC.probes.map(
      (seed, index) => attemptFilter(name, value.probes[index] ?? null, args.map(argument => argument.probes[index] ?? null), allowFalse) ?? seed,
    );
    return { runs: foldDynamicFilter(name, value, args), probes };
  }
  const folded = attemptFilter(name, value.constant, constants, allowFalse);
  return folded === undefined ? LIQUID_DYNAMIC : foldConstant(folded);
}
