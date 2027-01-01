export const MAX_DECIMAL_SCALE = 12;

const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;
const MAX_SAFE_INTEGER_BI = BigInt(Number.MAX_SAFE_INTEGER);

interface ExactDec {
  readonly mantissa: bigint;
  readonly scale: number;
}

function inI128(value: bigint): bigint | null {
  return value >= I128_MIN && value <= I128_MAX ? value : null;
}

function pow10I128(exp: number): bigint | null {
  if (!Number.isInteger(exp) || exp < 0 || exp > 38) return null;
  return inI128(10n ** BigInt(exp));
}

function normalizeExactDec(mantissa: bigint, scale: number): ExactDec {
  if (mantissa === 0n) return { mantissa: 0n, scale: 0 };
  let m = mantissa;
  let s = scale;
  while (s > 0 && m % 10n === 0n) {
    m /= 10n;
    s -= 1;
  }
  return { mantissa: m, scale: s };
}

function parseExactDecStr(raw: string): ExactDec | null {
  const s = raw.trim();
  if (s.length === 0) return null;
  let neg = false;
  let rest = s;
  if (s[0] === '-') {
    neg = true;
    rest = s.slice(1);
  } else if (s[0] === '+') {
    rest = s.slice(1);
  }
  if (rest.length === 0) return null;

  let mantPart = rest;
  let exp = 0;
  const ePos = rest.search(/[eE]/);
  if (ePos !== -1) {
    const expStr = rest.slice(ePos + 1);
    if (!/^[+-]?\d+$/.test(expStr)) return null;
    const parsedExp = Number(expStr);
    if (!Number.isSafeInteger(parsedExp) || parsedExp < -2_147_483_648 || parsedExp > 2_147_483_647) return null;
    exp = parsedExp;
    mantPart = rest.slice(0, ePos);
  }

  let whole: string;
  let frac: string;
  const dotPos = mantPart.indexOf('.');
  if (dotPos !== -1) {
    whole = mantPart.slice(0, dotPos);
    frac = mantPart.slice(dotPos + 1);
    if (whole.length === 0 && frac.length === 0) return null;
  } else {
    if (mantPart.length === 0) return null;
    whole = mantPart;
    frac = '';
  }

  if (!/^\d*$/.test(whole) || !/^\d*$/.test(frac)) return null;
  const digits = whole + frac;
  const trimmed = digits.replace(/^0+/, '');
  if (trimmed.length === 0) return { mantissa: 0n, scale: 0 };

  let mantissa: bigint;
  try {
    mantissa = BigInt(trimmed);
  } catch {
    return null;
  }
  if (mantissa > I128_MAX) return null;

  let scale = frac.length - exp;
  while (scale > 0 && mantissa % 10n === 0n) {
    mantissa /= 10n;
    scale -= 1;
  }
  if (scale < 0) {
    const factor = pow10I128(-scale);
    if (factor === null) return null;
    const scaled = inI128(mantissa * factor);
    if (scaled === null) return null;
    mantissa = scaled;
    scale = 0;
  }
  if (scale > MAX_DECIMAL_SCALE) return null;
  if (neg) {
    const negated = inI128(-mantissa);
    if (negated === null) return null;
    mantissa = negated;
  }
  return normalizeExactDec(mantissa, scale);
}

function exactDecFromNumber(value: number): ExactDec | null {
  if (!Number.isFinite(value)) return null;
  if (Object.is(value, -0) || value === 0) return { mantissa: 0n, scale: 0 };
  if (Number.isSafeInteger(value)) return { mantissa: BigInt(value), scale: 0 };
  return parseExactDecStr(String(value));
}

function alignExactDec(
  a: ExactDec,
  b: ExactDec,
): { readonly a: bigint; readonly b: bigint; readonly scale: number } | null {
  const scale = Math.max(a.scale, b.scale);
  const fa = pow10I128(scale - a.scale);
  const fb = pow10I128(scale - b.scale);
  if (fa === null || fb === null) return null;
  const am = inI128(a.mantissa * fa);
  const bm = inI128(b.mantissa * fb);
  if (am === null || bm === null) return null;
  return { a: am, b: bm, scale };
}

function roundHalfAwayFromZero(value: number): number {
  return value < 0 ? -Math.floor(-value + 0.5) : Math.floor(value + 0.5);
}

export function cleanKernelNumber(value: number): number {
  if (!Number.isFinite(value)) throw new Error('invalid argument: numeric result is not finite');
  if (Math.abs(value) > Number.MAX_SAFE_INTEGER) {
    throw new Error('INVALID_CANONICAL_NUMBER: numeric result exceeds safe canonical range');
  }
  return Object.is(value, -0) ? 0 : value;
}

function exactDecToNumber(dec: ExactDec): number {
  const d = normalizeExactDec(dec.mantissa, dec.scale);
  if (d.scale === 0) {
    const abs = d.mantissa < 0n ? -d.mantissa : d.mantissa;
    if (abs > MAX_SAFE_INTEGER_BI) {
      throw new Error('INVALID_CANONICAL_NUMBER: numeric result exceeds safe canonical range');
    }
    return Number(d.mantissa);
  }
  const neg = d.mantissa < 0n;
  const digits = (neg ? -d.mantissa : d.mantissa).toString();
  let formatted: string;
  if (digits.length <= d.scale) {
    formatted = `${neg ? '-' : ''}0.${'0'.repeat(d.scale - digits.length)}${digits}`;
  } else {
    const split = digits.length - d.scale;
    formatted = `${neg ? '-' : ''}${digits.slice(0, split)}.${digits.slice(split)}`;
  }
  return cleanKernelNumber(Number(formatted));
}

export function exactDecimalAdd(a: number, b: number): number {
  const da = exactDecFromNumber(a);
  const db = exactDecFromNumber(b);
  if (da && db) {
    const aligned = alignExactDec(da, db);
    if (aligned) {
      const sum = inI128(aligned.a + aligned.b);
      if (sum !== null) return exactDecToNumber({ mantissa: sum, scale: aligned.scale });
    }
  }
  return cleanKernelNumber(a + b);
}

export function exactDecimalSub(a: number, b: number): number {
  const da = exactDecFromNumber(a);
  const db = exactDecFromNumber(b);
  if (da && db) {
    const aligned = alignExactDec(da, db);
    if (aligned) {
      const diff = inI128(aligned.a - aligned.b);
      if (diff !== null) return exactDecToNumber({ mantissa: diff, scale: aligned.scale });
    }
  }
  return cleanKernelNumber(a - b);
}

export function exactDecimalMul(a: number, b: number): number {
  const da = exactDecFromNumber(a);
  const db = exactDecFromNumber(b);
  if (da && db) {
    const prod = inI128(da.mantissa * db.mantissa);
    if (prod !== null) {
      let m = prod;
      let s = da.scale + db.scale;
      while (s > 0 && m % 10n === 0n) {
        m /= 10n;
        s -= 1;
      }
      if (s <= MAX_DECIMAL_SCALE) {
        return exactDecToNumber({ mantissa: m, scale: s });
      }
    }
  }
  return cleanKernelNumber(a * b);
}

export function exactDecimalDiv(a: number, b: number): number {
  if (b === 0) throw new Error('invalid argument: division by zero');
  const da = exactDecFromNumber(a);
  const db = exactDecFromNumber(b);
  if (da && db) {
    const aligned = alignExactDec(da, db);
    if (aligned && aligned.b !== 0n) {
      if (aligned.a % aligned.b === 0n) {
        return exactDecToNumber({ mantissa: aligned.a / aligned.b, scale: 0 });
      }
      for (let extra = 1; extra <= MAX_DECIMAL_SCALE; extra++) {
        const factor = pow10I128(extra);
        if (factor === null) break;
        const scaled = inI128(aligned.a * factor);
        if (scaled !== null && scaled % aligned.b === 0n) {
          return exactDecToNumber({ mantissa: scaled / aligned.b, scale: extra });
        }
      }
    }
  }
  return cleanKernelNumber(a / b);
}

export function exactDecimalRound(value: number, decimals: number): number {
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > MAX_DECIMAL_SCALE) {
    throw new Error('invalid argument: round decimals must be an integer from 0 to 12');
  }
  const d = exactDecFromNumber(value);
  if (d) {
    if (d.scale <= decimals) return exactDecToNumber(d);
    const drop = d.scale - decimals;
    const factor = pow10I128(drop);
    if (factor !== null) {
      const half = factor / 2n;
      const quot = d.mantissa / factor;
      const rawRem = d.mantissa % factor;
      const rem = rawRem < 0n ? -rawRem : rawRem;
      const rounded = rem >= half ? inI128(d.mantissa >= 0n ? quot + 1n : quot - 1n) : quot;
      if (rounded !== null) {
        return exactDecToNumber({ mantissa: rounded, scale: decimals });
      }
    }
  }
  if (decimals === 0) return cleanKernelNumber(roundHalfAwayFromZero(value));
  const factor = 10 ** decimals;
  return cleanKernelNumber(roundHalfAwayFromZero(value * factor) / factor);
}

export function exactDecimalParseFloat(raw: unknown): number {
  if (typeof raw === 'number') {
    const dec = exactDecFromNumber(raw);
    return dec ? exactDecToNumber(dec) : cleanKernelNumber(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
      const dec = parseExactDecStr(trimmed);
      if (dec) return exactDecToNumber(dec);
      return cleanKernelNumber(Number(trimmed));
    }
  }
  throw new Error('invalid argument: parse_float requires a numeric value or decimal string');
}
