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
  if (result === 0) return '0.0';
  if (Math.abs(result) < 0.0001 || Math.abs(result) >= 1e16) return failAtRuntime();
  return Number.isInteger(result) ? `${result}.0` : String(result);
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
    case 'split': {
      const separator = args[0]?.constant;
      return typeof separator === 'string' && separator !== '' ? runs.map(run => run.replaceAll(separator, '')) : runs;
    }
    case 'join':
      return hasText ? runs : [...runs, ...argument, ''];
    case 'default':
      return hasText ? runs : [...runs, ...argument, ''];
    case 'first':
    case 'last':
    case 'json':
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
