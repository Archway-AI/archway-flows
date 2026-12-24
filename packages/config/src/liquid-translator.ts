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
const MAX_CONSTANT_CHARS = 2 * LIQUID_MAX_TEMPLATE_CHARS;
const MAX_FOLDED_CHARS = 8 * LIQUID_MAX_TEMPLATE_CHARS;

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

type TemplatePart = { readonly text: string } | { readonly value: LiquidToken; readonly filters: readonly FilterCall[] };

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
  csv: {
    needs: [],
    code: "const csv = value => (typeof value === 'string' ? value.split(',').map(item => item.trim()).filter(item => item !== '') : value);",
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
  calculate: {
    needs: ['fail', 'decimal'],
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
      "  if (result === 0) return '0.0';",
      "  if (Math.abs(result) < 0.0001 || Math.abs(result) >= 1e16) return fail('number is outside the exact range');",
      "  return Number.isInteger(result) ? result + '.0' : String(result);",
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
    code: "const pad = (value, width, fill) => String(value).padStart(width, fill);",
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
const LIST_FILTERS: ReadonlySet<string> = new Set(['join', 'size', 'first', 'last', 'json']);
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

function parseOutput(source: string): { value: LiquidToken; filters: FilterCall[] } {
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

function parseTemplate(template: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let cursor = 0;
  let outputs = 0;
  let trimNext = false;
  const pushText = (raw: string, trimEnd: boolean): void => {
    if (raw.includes('{{') || raw.includes('{%')) unsupported(raw.includes('{%') ? 'Liquid tags are not supported' : 'an output tag is not closed or contains braces');
    const start = trimNext ? raw.trimStart() : raw;
    const text = trimEnd ? start.trimEnd() : start;
    if (text !== '') parts.push({ text });
  };
  for (const match of template.matchAll(/\{\{(-?)([^{}]*?)(-?)\}\}/g)) {
    outputs += 1;
    if (outputs > LIQUID_MAX_OUTPUTS) return unsupported(`the template has more than ${LIQUID_MAX_OUTPUTS} outputs`);
    pushText(template.slice(cursor, match.index), match[1] === '-');
    parts.push(parseOutput(match[2] ?? ''));
    trimNext = match[3] === '-';
    cursor = match.index + match[0].length;
  }
  pushText(template.slice(cursor), false);
  return parts;
}

interface DateFormat {
  readonly js: string;
  readonly runs: readonly string[];
  readonly sample: string;
}

class TemplateCompiler {
  readonly input: Record<string, { $expr: string }> = {};
  readonly needs = new Set<string>();
  readonly warnings = new Set<string>();
  readonly literals: string[] = [];
  private readonly variables = new Map<string, string>();
  private readonly scannedChars = [0, ...LIQUID_DYNAMIC.probes.map(() => 0)];

  constructor(private readonly options: LiquidTranslateOptions) {}

  compile(parts: readonly TemplatePart[]): string {
    this.use('render');
    let output: readonly string[] = [''];
    let probed = LIQUID_DYNAMIC.probes.map(() => '');
    const pieces = parts.map(part => {
      if ('text' in part) {
        this.literals.push(part.text);
        output = joinRuns(output, [part.text]);
        probed = probed.map(text => text + part.text);
        return js(part.text);
      }
      const value = part.filters.reduce<CompiledValue>((current, call, index) => this.filter(current, call, index), this.operand(part.value));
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
    return ['export default function run(input) {', ...prelude, `  return { value: ${pieces.join(' + ')} };`, '}'].join('\n');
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
    const segments = token.value.split('.');
    if (segments.length > 1 && ['size', 'first', 'last'].includes(segments.at(-1)!)) {
      return unsupported(`"${token.value.slice(0, 120)}" must use the ${segments.at(-1)} filter`);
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
    const fold = name === 'date'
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
    const parts = parseTemplate(template);
    const compiler = new TemplateCompiler(options);
    const only = parts.length === 1 ? parts[0]! : undefined;
    if (only !== undefined && 'value' in only && only.filters.length === 0 && only.value.type === 'path' && !Object.hasOwn(KEYWORDS, only.value.value)) {
      const resolved = options.resolvePath(only.value.value);
      const expression = typeof resolved === 'string' ? resolved : resolved?.path;
      if (expression !== undefined && isValidKernelPath(expression) && expression.length <= KERNEL_MAX_EXPR_LEN) {
        return result({ source: template, targetKind: 'expr', expression, warnings: [] });
      }
    }
    const jsCode = compiler.compile(parts);
    return result({ source: template, targetKind: 'quickjs', jsCode, warnings: [...compiler.warnings] }, compiler.input);
  } catch (error) {
    if (error instanceof LiquidCredentialError) return reject('the template contains a raw credential', '[redacted]');
    if (error instanceof LiquidUnsupportedError) return reject(error.message);
    if (error instanceof LiquidExpansionError) return reject('the filters expand literal text beyond the supported size');
    throw error;
  }
}
