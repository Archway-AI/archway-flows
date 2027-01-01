import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ISO_4217_ACTIVE_CURRENCIES,
  getIsoCurrencyDecimals,
  parseExactMoneyMinorUnits,
  parseJsonPreservingUnsafeIds,
  quoteUnsafeJsonIntegers,
} from '../dist/index.js';

test('quoteUnsafeJsonIntegers and parseJsonPreservingUnsafeIds preserve 64-bit signed/unsigned extremes and Shopify IDs', () => {
  const raw = `{
    "safeZero": 0,
    "safeNegZero": -0,
    "safePos": 42,
    "safeNeg": -42,
    "maxSafe": 9007199254740991,
    "minSafe": -9007199254740991,
    "justAboveSafe": 9007199254740992,
    "justAboveSafeOdd": 9007199254740993,
    "justBelowSafe": -9007199254740992,
    "justBelowSafeOdd": -9007199254740993,
    "i64Max": 9223372036854775807,
    "i64Min": -9223372036854775808,
    "u64Max": 18446744073709551615,
    "huge128": 340282366920938463463374607431768211455,
    "shopifyOrderId": 820982911946154500,
    "floatVal": 12.34,
    "negFloat": -0.005,
    "floatWithLargeInt": 9007199254740993.0,
    "sciPos": 1e20,
    "sciNeg": -2.5E-4,
    "sciPlus": 3.14e+10,
    "flagTrue": true,
    "flagFalse": false,
    "nothing": null,
    "nested": [1, 9007199254740993, {"id": 18446744073709551615, "arr": []}],
    "emptyObj": {}
  }`;

  const quoted = quoteUnsafeJsonIntegers(raw);
  assert.ok(quoted.includes('"maxSafe": 9007199254740991,'));
  assert.ok(quoted.includes('"minSafe": -9007199254740991,'));
  assert.ok(quoted.includes('"justAboveSafe": "9007199254740992",'));
  assert.ok(quoted.includes('"justBelowSafe": "-9007199254740992",'));
  assert.ok(quoted.includes('"i64Max": "9223372036854775807",'));
  assert.ok(quoted.includes('"i64Min": "-9223372036854775808",'));
  assert.ok(quoted.includes('"u64Max": "18446744073709551615",'));
  assert.ok(quoted.includes('"floatWithLargeInt": 9007199254740993.0,'));
  assert.ok(quoted.includes('"sciPos": 1e20,'));

  const parsed = parseJsonPreservingUnsafeIds(raw);
  assert.equal(parsed.safeZero, 0);
  assert.equal(Object.is(parsed.safeNegZero, -0), true);
  assert.equal(parsed.safePos, 42);
  assert.equal(parsed.safeNeg, -42);
  assert.equal(parsed.maxSafe, Number.MAX_SAFE_INTEGER);
  assert.equal(parsed.minSafe, Number.MIN_SAFE_INTEGER);
  assert.equal(parsed.justAboveSafe, '9007199254740992');
  assert.equal(parsed.justAboveSafeOdd, '9007199254740993');
  assert.equal(parsed.justBelowSafe, '-9007199254740992');
  assert.equal(parsed.justBelowSafeOdd, '-9007199254740993');
  assert.equal(parsed.i64Max, '9223372036854775807');
  assert.equal(parsed.i64Min, '-9223372036854775808');
  assert.equal(parsed.u64Max, '18446744073709551615');
  assert.equal(parsed.huge128, '340282366920938463463374607431768211455');
  assert.equal(parsed.shopifyOrderId, '820982911946154500');
  assert.equal(parsed.floatVal, 12.34);
  assert.equal(parsed.negFloat, -0.005);
  assert.equal(typeof parsed.floatWithLargeInt, 'number');
  assert.equal(parsed.sciPos, 1e20);
  assert.equal(parsed.sciNeg, -2.5e-4);
  assert.equal(parsed.sciPlus, 3.14e10);
  assert.equal(parsed.flagTrue, true);
  assert.equal(parsed.flagFalse, false);
  assert.equal(parsed.nothing, null);
  assert.deepEqual(parsed.nested, [1, '9007199254740993', { id: '18446744073709551615', arr: [] }]);
  assert.deepEqual(parsed.emptyObj, {});
});

test('quoteUnsafeJsonIntegers preserves escaped strings, unicode escapes, and top-level primitives verbatim', () => {
  const stringHeavy = String.raw`{"note":"id: 9223372036854775807 \"quoted\" \\\\ \/ \b\f\n\r\t \u0041\u2603","after":9223372036854775807}`;
  const quoted = quoteUnsafeJsonIntegers(stringHeavy);
  assert.equal(
    quoted,
    String.raw`{"note":"id: 9223372036854775807 \"quoted\" \\\\ \/ \b\f\n\r\t \u0041\u2603","after":"9223372036854775807"}`,
  );
  const parsed = parseJsonPreservingUnsafeIds(stringHeavy);
  assert.equal(parsed.note, 'id: 9223372036854775807 "quoted" \\\\ / \b\f\n\r\t A\u2603');
  assert.equal(parsed.after, '9223372036854775807');

  assert.equal(quoteUnsafeJsonIntegers(' \t\r\n9223372036854775807\n '), ' \t\r\n"9223372036854775807"\n ');
  assert.equal(parseJsonPreservingUnsafeIds('9223372036854775807'), '9223372036854775807');
  assert.equal(parseJsonPreservingUnsafeIds('-9223372036854775808'), '-9223372036854775808');
  assert.equal(parseJsonPreservingUnsafeIds('9007199254740991'), 9007199254740991);
  assert.equal(parseJsonPreservingUnsafeIds('true'), true);
  assert.equal(parseJsonPreservingUnsafeIds('false'), false);
  assert.equal(parseJsonPreservingUnsafeIds('null'), null);
  assert.equal(parseJsonPreservingUnsafeIds('"hello"'), 'hello');

  // Unchanged input returns identical string reference without rewriting
  const safeInput = '{"a":1,"b":"9223372036854775807"}';
  assert.equal(quoteUnsafeJsonIntegers(safeInput), safeInput);
});

test('quoteUnsafeJsonIntegers and parseJsonPreservingUnsafeIds strictly reject malformed RFC 8259 JSON', () => {
  const invalidInputs = [
    '',
    '   \t\r\n ',
    '\uFEFF{}', // BOM
    '\u00A0{}', // non-RFC-8259 whitespace
    '{9223372036854775807: 1}', // unquoted unsafe integer as object key MUST NOT become valid JSON
    '{"a": 1, 9223372036854775807: 2}',
    '{a: 1}',
    "{'a': 1}",
    '{"a": 1,}', // trailing comma in object
    '[1,]', // trailing comma in array
    '[,]',
    '{,}',
    '{"a"}',
    '{"a":}',
    '[1 2]',
    '{"a":1 "b":2}',
    '{} {}',
    '123 456',
    'truefalse',
    '123abc',
    '[1, 2',
    '{"a": 1',
    '[}',
    '{]',
    '01', // leading zero
    '-01',
    '00',
    '+1', // leading plus
    '.5',
    '1.',
    '1.e5',
    '1e',
    '1e+',
    '1e-',
    '-',
    '--1',
    'NaN',
    'Infinity',
    '-Infinity',
    'undefined',
    '0x10',
    '"unterminated',
    '"bad\\escape"',
    '"\\u123"', // short unicode escape
    '"\\u123g"', // non-hex unicode escape
    '"raw\nnewline"', // unescaped control char
    '"raw\ttab"',
    '"raw\x00nul"',
    '// comment\n{}',
    '/* comment */ {}',
  ];

  for (const bad of invalidInputs) {
    assert.throws(
      () => quoteUnsafeJsonIntegers(bad),
      SyntaxError,
      `quoteUnsafeJsonIntegers must reject malformed JSON: ${JSON.stringify(bad)}`,
    );
    assert.throws(
      () => parseJsonPreservingUnsafeIds(bad),
      SyntaxError,
      `parseJsonPreservingUnsafeIds must reject malformed JSON: ${JSON.stringify(bad)}`,
    );
  }

  assert.throws(() => quoteUnsafeJsonIntegers(/** @type {any} */ (null)), TypeError);
});

test('ISO_4217_ACTIVE_CURRENCIES and getIsoCurrencyDecimals cover complete active ISO-4217 set and reject unknown codes', () => {
  assert.ok(ISO_4217_ACTIVE_CURRENCIES instanceof Set);
  assert.equal(ISO_4217_ACTIVE_CURRENCIES.size, 166);

  const scaleCounts = new Map([
    [0, 0],
    [2, 0],
    [3, 0],
    [4, 0],
  ]);
  for (const code of ISO_4217_ACTIVE_CURRENCIES) {
    assert.match(code, /^[A-Z]{3}$/);
    const decimals = getIsoCurrencyDecimals(code);
    assert.ok(scaleCounts.has(decimals), `${code} decimals=${decimals}`);
    scaleCounts.set(decimals, (scaleCounts.get(decimals) ?? 0) + 1);
  }
  assert.deepEqual(Object.fromEntries(scaleCounts), { 0: 17, 2: 140, 3: 7, 4: 2 });

  for (const zeroCode of ['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'UGX', 'RWF', 'BIF', 'DJF', 'GNF', 'KMF', 'PYG', 'VUV', 'XAF', 'XOF', 'XPF', 'UYI']) {
    assert.equal(ISO_4217_ACTIVE_CURRENCIES.has(zeroCode), true, zeroCode);
    assert.equal(getIsoCurrencyDecimals(zeroCode), 0, zeroCode);
  }

  for (const threeCode of ['KWD', 'BHD', 'OMR', 'JOD', 'TND', 'IQD', 'LYD']) {
    assert.equal(ISO_4217_ACTIVE_CURRENCIES.has(threeCode), true, threeCode);
    assert.equal(getIsoCurrencyDecimals(threeCode), 3, threeCode);
  }

  for (const fourCode of ['CLF', 'UYW']) {
    assert.equal(ISO_4217_ACTIVE_CURRENCIES.has(fourCode), true, fourCode);
    assert.equal(getIsoCurrencyDecimals(fourCode), 4, fourCode);
  }

  for (const twoCode of ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'CHF', 'CNY', 'INR', 'BRL', 'MXN', 'AED', 'SAR', 'XCG', 'ZWG', 'SLE', 'VED', 'XAD']) {
    assert.equal(ISO_4217_ACTIVE_CURRENCIES.has(twoCode), true, twoCode);
    assert.equal(getIsoCurrencyDecimals(twoCode), 2, twoCode);
  }

  // Case-insensitive & whitespace-trimmed lookups normalize cleanly
  assert.equal(getIsoCurrencyDecimals('usd'), 2);
  assert.equal(getIsoCurrencyDecimals(' kwd '), 3);
  assert.equal(getIsoCurrencyDecimals('jpy'), 0);

  for (const retiredCode of ['BGN', 'ANG', 'HRK', 'SLL', 'ZWL']) {
    assert.equal(ISO_4217_ACTIVE_CURRENCIES.has(retiredCode), false, retiredCode);
    assert.throws(
      () => getIsoCurrencyDecimals(retiredCode),
      /ISO-4217/i,
      `must reject retired currency "${retiredCode}"`,
    );
    assert.throws(
      () => parseExactMoneyMinorUnits('10.00', retiredCode),
      /ISO-4217/i,
      `parseExactMoneyMinorUnits must reject retired currency "${retiredCode}"`,
    );
  }

  for (const invalidCode of ['ZZZ', 'XXX', 'XTS', 'XAU', 'XDR', 'BTC', 'US', 'USDX', '', '   ', '123', '__proto__', 'constructor', 'toString']) {
    assert.throws(
      () => getIsoCurrencyDecimals(invalidCode),
      /ISO-4217/i,
      `must reject non-active currency "${invalidCode}"`,
    );
  }
});

test('parseExactMoneyMinorUnits performs exact zero-float parsing, normalization, and precision enforcement', () => {
  // Prompt canonical examples
  assert.deepEqual(parseExactMoneyMinorUnits('5000.0', 'JPY'), {
    formatted: '5000',
    minorUnits: 5000n,
    decimals: 0,
    currency: 'JPY',
  });
  assert.deepEqual(parseExactMoneyMinorUnits('12.3', 'EUR'), {
    formatted: '12.30',
    minorUnits: 1230n,
    decimals: 2,
    currency: 'EUR',
  });
  assert.deepEqual(parseExactMoneyMinorUnits('499.999', 'KWD'), {
    formatted: '499.999',
    minorUnits: 499999n,
    decimals: 3,
    currency: 'KWD',
  });

  // Trailing zero normalization, leading zeros, signs, numeric inputs, and 4-decimal funds
  assert.deepEqual(parseExactMoneyMinorUnits('5000.000', 'jpy'), {
    formatted: '5000',
    minorUnits: 5000n,
    decimals: 0,
    currency: 'JPY',
  });
  assert.deepEqual(parseExactMoneyMinorUnits(5000.0, 'JPY'), {
    formatted: '5000',
    minorUnits: 5000n,
    decimals: 0,
    currency: 'JPY',
  });
  assert.deepEqual(parseExactMoneyMinorUnits('12.3400', 'USD'), {
    formatted: '12.34',
    minorUnits: 1234n,
    decimals: 2,
    currency: 'USD',
  });
  assert.deepEqual(parseExactMoneyMinorUnits(19.99, 'USD'), {
    formatted: '19.99',
    minorUnits: 1999n,
    decimals: 2,
    currency: 'USD',
  });
  assert.deepEqual(parseExactMoneyMinorUnits('00042', 'USD'), {
    formatted: '42.00',
    minorUnits: 4200n,
    decimals: 2,
    currency: 'USD',
  });
  assert.deepEqual(parseExactMoneyMinorUnits('.5', 'USD'), {
    formatted: '0.50',
    minorUnits: 50n,
    decimals: 2,
    currency: 'USD',
  });
  assert.deepEqual(parseExactMoneyMinorUnits('-12.3', 'EUR'), {
    formatted: '-12.30',
    minorUnits: -1230n,
    decimals: 2,
    currency: 'EUR',
  });
  assert.deepEqual(parseExactMoneyMinorUnits('+12.3', 'EUR'), {
    formatted: '12.30',
    minorUnits: 1230n,
    decimals: 2,
    currency: 'EUR',
  });
  assert.deepEqual(parseExactMoneyMinorUnits('-0.00', 'USD'), {
    formatted: '0.00',
    minorUnits: 0n,
    decimals: 2,
    currency: 'USD',
  });
  assert.deepEqual(parseExactMoneyMinorUnits(-0, 'JPY'), {
    formatted: '0',
    minorUnits: 0n,
    decimals: 0,
    currency: 'JPY',
  });
  for (const replacementCode of ['EUR', 'XCG', 'SLE', 'ZWG']) {
    assert.deepEqual(parseExactMoneyMinorUnits('12.3', replacementCode), {
      formatted: '12.30',
      minorUnits: 1230n,
      decimals: 2,
      currency: replacementCode,
    });
  }
  for (const fourDecimalCode of ['CLF', 'UYW']) {
    assert.deepEqual(parseExactMoneyMinorUnits('1.2345', fourDecimalCode), {
      formatted: '1.2345',
      minorUnits: 12345n,
      decimals: 4,
      currency: fourDecimalCode,
    });
  }
  // Beyond IEEE-754 safe integer: exact BigInt preservation with zero float rounding
  assert.deepEqual(parseExactMoneyMinorUnits('9007199254740993.99', 'USD'), {
    formatted: '9007199254740993.99',
    minorUnits: 900719925474099399n,
    decimals: 2,
    currency: 'USD',
  });

  // Strict rejection of excess fractional digits (zero rounding!)
  assert.throws(() => parseExactMoneyMinorUnits(1.999, 'USD'), /fractional/i);
  assert.throws(() => parseExactMoneyMinorUnits('1.999', 'USD'), /fractional/i);
  assert.throws(() => parseExactMoneyMinorUnits('1.001', 'USD'), /fractional/i);
  assert.throws(() => parseExactMoneyMinorUnits(0.5, 'JPY'), /fractional/i);
  assert.throws(() => parseExactMoneyMinorUnits('0.5', 'JPY'), /fractional/i);
  assert.throws(() => parseExactMoneyMinorUnits('499.9991', 'KWD'), /fractional/i);
  assert.throws(() => parseExactMoneyMinorUnits(0.1 + 0.2, 'USD'), /fractional/i);
  assert.throws(() => parseExactMoneyMinorUnits(1e-7, 'USD'), /fractional/i);

  // Strict rejection of unknown currencies, unsafe numbers, non-finite numbers, and malformed strings
  assert.throws(() => parseExactMoneyMinorUnits('10.00', 'ZZZ'), /ISO-4217/i);
  assert.throws(() => parseExactMoneyMinorUnits(Number.NaN, 'USD'), /finite/i);
  assert.throws(() => parseExactMoneyMinorUnits(Number.POSITIVE_INFINITY, 'USD'), /finite/i);
  assert.throws(() => parseExactMoneyMinorUnits(9007199254740992, 'USD'), /MAX_SAFE_INTEGER/i);
  for (const bad of ['', '   ', '$12.34', '1,000.00', '12.', '.', '1.2.3', '1e2', 'NaN', 'abc']) {
    assert.throws(() => parseExactMoneyMinorUnits(bad, 'USD'), `must reject malformed amount "${bad}"`);
  }
});
