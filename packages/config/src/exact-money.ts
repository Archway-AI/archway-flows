const ISO_4217_ZERO_DECIMAL_CURRENCIES = [
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'ISK',
  'JPY',
  'KMF',
  'KRW',
  'PYG',
  'RWF',
  'UGX',
  'UYI',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
] as const;

const ISO_4217_THREE_DECIMAL_CURRENCIES = [
  'BHD',
  'IQD',
  'JOD',
  'KWD',
  'LYD',
  'OMR',
  'TND',
] as const;

const ISO_4217_FOUR_DECIMAL_CURRENCIES = [
  'CLF',
  'UYW',
] as const;

const ISO_4217_TWO_DECIMAL_CURRENCIES = [
  'AED',
  'AFN',
  'ALL',
  'AMD',
  'AOA',
  'ARS',
  'AUD',
  'AWG',
  'AZN',
  'BAM',
  'BBD',
  'BDT',
  'BGN',
  'BMD',
  'BND',
  'BOB',
  'BOV',
  'BRL',
  'BSD',
  'BTN',
  'BWP',
  'BYN',
  'BZD',
  'CAD',
  'CDF',
  'CHE',
  'CHF',
  'CHW',
  'CNY',
  'COP',
  'COU',
  'CRC',
  'CUC',
  'CUP',
  'CVE',
  'CZK',
  'DKK',
  'DOP',
  'DZD',
  'EGP',
  'ERN',
  'ETB',
  'EUR',
  'FJD',
  'FKP',
  'GBP',
  'GEL',
  'GHS',
  'GIP',
  'GMD',
  'GTQ',
  'GYD',
  'HKD',
  'HNL',
  'HTG',
  'HUF',
  'IDR',
  'ILS',
  'INR',
  'IRR',
  'JMD',
  'KES',
  'KGS',
  'KHR',
  'KPW',
  'KYD',
  'KZT',
  'LAK',
  'LBP',
  'LKR',
  'LRD',
  'LSL',
  'MAD',
  'MDL',
  'MGA',
  'MKD',
  'MMK',
  'MNT',
  'MOP',
  'MRU',
  'MUR',
  'MVR',
  'MWK',
  'MXN',
  'MXV',
  'MYR',
  'MZN',
  'NAD',
  'NGN',
  'NIO',
  'NOK',
  'NPR',
  'NZD',
  'PAB',
  'PEN',
  'PGK',
  'PHP',
  'PKR',
  'PLN',
  'QAR',
  'RON',
  'RSD',
  'RUB',
  'SAR',
  'SBD',
  'SCR',
  'SDG',
  'SEK',
  'SGD',
  'SHP',
  'SLE',
  'SOS',
  'SRD',
  'SSP',
  'STN',
  'SVC',
  'SYP',
  'SZL',
  'THB',
  'TJS',
  'TMT',
  'TOP',
  'TRY',
  'TTD',
  'TWD',
  'TZS',
  'UAH',
  'USD',
  'USN',
  'UYU',
  'UZS',
  'VED',
  'VES',
  'WST',
  'XAD',
  'XCD',
  'XCG',
  'YER',
  'ZAR',
  'ZMW',
  'ZWG',
] as const;

const ISO_4217_DECIMALS_MAP: ReadonlyMap<string, number> = new Map<string, number>([
  ...ISO_4217_ZERO_DECIMAL_CURRENCIES.map((code): readonly [string, number] => [code, 0]),
  ...ISO_4217_TWO_DECIMAL_CURRENCIES.map((code): readonly [string, number] => [code, 2]),
  ...ISO_4217_THREE_DECIMAL_CURRENCIES.map((code): readonly [string, number] => [code, 3]),
  ...ISO_4217_FOUR_DECIMAL_CURRENCIES.map((code): readonly [string, number] => [code, 4]),
]);

/**
 * Complete set of active ISO-4217 Table A.1 decimal 3-letter currency and funds codes.
 */
export const ISO_4217_ACTIVE_CURRENCIES: ReadonlySet<string> = new Set<string>(
  [...ISO_4217_DECIMALS_MAP.keys()].sort(),
);

export interface ExactMoneyMinorUnits {
  readonly formatted: string;
  readonly minorUnits: bigint;
  readonly decimals: number;
  readonly currency: string;
}

const EXACT_DECIMAL_PATTERN = /^([+-])?(?:(\d+)(?:\.(\d+))?|\.(\d+))$/;

function normalizeIsoCurrency(currency: string): string {
  if (typeof currency !== 'string') {
    throw new Error('ISO-4217 currency code must be a string');
  }
  const normalized = currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(normalized) || !ISO_4217_DECIMALS_MAP.has(normalized)) {
    throw new Error(`Unknown or unsupported ISO-4217 currency code: "${currency}"`);
  }
  return normalized;
}

/**
 * Returns the official ISO-4217 minor unit decimal count (0, 2, 3, or 4) for an active
 * ISO-4217 currency code. Throws strictly on unknown, retired, non-decimal, or malformed codes.
 */
export function getIsoCurrencyDecimals(currency: string): number {
  const normalized = normalizeIsoCurrency(currency);
  return ISO_4217_DECIMALS_MAP.get(normalized)!;
}

/**
 * Parses a decimal monetary amount into exact integer minor units (`bigint`) and a normalized
 * decimal string using pure decimal string/BigInt arithmetic (zero IEEE-754 float rounding).
 * Rejects unknown ISO-4217 currencies, non-finite/unsafe JS numbers, malformed strings, and
 * any non-zero fractional digits beyond the currency's ISO-4217 minor unit scale.
 */
export function parseExactMoneyMinorUnits(
  value: string | number,
  currency: string,
): ExactMoneyMinorUnits {
  const normalizedCurrency = normalizeIsoCurrency(currency);
  const decimals = ISO_4217_DECIMALS_MAP.get(normalizedCurrency)!;

  let rawDecimal: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Monetary amount must be a finite number, received ${String(value)}`);
    }
    if (Math.abs(value) > Number.MAX_SAFE_INTEGER) {
      throw new Error(
        `Numeric monetary amount ${String(value)} exceeds Number.MAX_SAFE_INTEGER; pass an exact decimal string instead`,
      );
    }
    if (Object.is(value, -0) || value === 0) {
      rawDecimal = '0';
    } else {
      rawDecimal = String(value);
      if (rawDecimal.includes('e') || rawDecimal.includes('E')) {
        throw new Error(
          `Monetary amount "${rawDecimal}" has excess fractional precision for ${normalizedCurrency} (max ${decimals} decimal places)`,
        );
      }
    }
  } else if (typeof value === 'string') {
    rawDecimal = value.trim();
    if (rawDecimal.length === 0) {
      throw new Error('Monetary amount string must not be empty');
    }
  } else {
    throw new Error('Monetary amount must be a decimal string or finite number');
  }

  const match = EXACT_DECIMAL_PATTERN.exec(rawDecimal);
  if (!match) {
    throw new Error(`Invalid decimal monetary amount: "${rawDecimal}"`);
  }

  const negative = match[1] === '-';
  const wholePart = match[2] ?? '0';
  const fracPart = match[3] ?? match[4] ?? '';

  const significantFrac = fracPart.replace(/0+$/, '');
  if (significantFrac.length > decimals) {
    throw new Error(
      `Monetary amount "${rawDecimal}" has ${significantFrac.length} fractional digits, exceeding ${decimals} allowed for ${normalizedCurrency}`,
    );
  }

  const normalizedWhole = wholePart.replace(/^0+/, '') || '0';
  const paddedFrac = significantFrac.padEnd(decimals, '0');
  const magnitude = BigInt(normalizedWhole + paddedFrac);
  const isZero = magnitude === 0n;
  const minorUnits = negative && !isZero ? -magnitude : magnitude;
  const signPrefix = negative && !isZero ? '-' : '';
  const formatted =
    decimals === 0 ? `${signPrefix}${normalizedWhole}` : `${signPrefix}${normalizedWhole}.${paddedFrac}`;

  return {
    formatted,
    minorUnits,
    decimals,
    currency: normalizedCurrency,
  };
}
