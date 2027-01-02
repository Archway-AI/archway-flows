import assert from 'node:assert/strict';
import test from 'node:test';
import { checkSchemaPattern, compileSchemaPattern } from '@archwayai/flows-config';
import { matchesJsonSchema, validateJsonSchema } from '../dist/index.js';

test('V27-P2-01: runtime JSON Schema regex matching enforces pinned Unicode 16.0.0 across all Astra v27 counterexamples', () => {
  // Counterexamples 1 & 2: U+16EA0 (Beria Erfe, added in Unicode 17.0) must be rejected under pinned Unicode 16.0.0
  for (const pattern of ['^\\p{L}+$', '^\\p{Letter}+$']) {
    const schema = { type: 'string', pattern };
    assert.equal(validateJsonSchema(schema), true, `legacy validateJsonSchema should accept ${pattern}`);
    assert.equal(validateJsonSchema(schema, 0, { strictPatterns: true }), true, `strict validateJsonSchema should accept ${pattern}`);
    assert.equal(matchesJsonSchema('abc', schema), true, `${pattern} should match ASCII letters`);
    assert.equal(matchesJsonSchema('\u{16EA0}', schema), false, `${pattern} must reject U+16EA0 under pinned Unicode 16.0.0`);
    assert.equal(matchesJsonSchema('\u{10940}', schema), false, `${pattern} must reject U+10940 (Sidetic, Unicode 17.0)`);
    // Counterexample 3: U+16D40 (Kirat Rai, Unicode 16.0.0) must be accepted
    assert.equal(matchesJsonSchema('\u{16D40}', schema), true, `${pattern} must accept U+16D40 (Kirat Rai, Unicode 16.0.0)`);
    // enum/const schema self-consistency also uses pinned Unicode 16.0.0 matching
    assert.equal(validateJsonSchema({ type: 'string', pattern, const: '\u{16EA0}' }), false, `${pattern} const U+16EA0 must fail`);
    assert.equal(validateJsonSchema({ type: 'string', pattern, enum: ['abc', '\u{16EA0}'] }), false, `${pattern} enum U+16EA0 must fail`);
    assert.equal(validateJsonSchema({ type: 'string', pattern, const: '\u{16D40}' }), true, `${pattern} const U+16D40 must pass`);
  }

  // Negated \P{L} agrees with pinned Unicode 16.0.0 (U+16EA0 is unassigned -> matches \P{L}, U+16D40 is letter -> rejected)
  const nonLetterSchema = { type: 'string', pattern: '^\\P{L}+$' };
  assert.equal(validateJsonSchema(nonLetterSchema, 0, { strictPatterns: true }), true);
  assert.equal(matchesJsonSchema('\u{16EA0}', nonLetterSchema), true);
  assert.equal(matchesJsonSchema('\u{16D40}', nonLetterSchema), false);

  // Counterexample 4: Unicode 16.0.0 Kirat_Rai script property must validate and match without throwing SyntaxError
  for (const pattern of ['^\\p{Script=Kirat_Rai}+$', '^\\p{Script=Krai}+$']) {
    const schema = { type: 'string', pattern };
    assert.doesNotThrow(() => {
      assert.equal(validateJsonSchema(schema), true, `legacy validateJsonSchema should accept ${pattern}`);
      assert.equal(validateJsonSchema(schema, 0, { strictPatterns: true }), true, `strict validateJsonSchema should accept ${pattern}`);
      assert.equal(matchesJsonSchema('\u{16D40}', schema), true, `${pattern} must match U+16D40`);
      assert.equal(matchesJsonSchema('a', schema), false, `${pattern} must reject ASCII`);
      assert.equal(matchesJsonSchema('\u{16EA0}', schema), false, `${pattern} must reject U+16EA0`);
    }, pattern);
    assert.equal(validateJsonSchema({ type: 'string', pattern, const: '\u{16D40}' }), true, `${pattern} const U+16D40`);
  }

  // Nested form/agent object schema matches runtime callers (apps/api form ingress, agent-worker outputSchema)
  const objectSchema = {
    type: 'object',
    properties: {
      letters: { type: 'string', pattern: '^\\p{L}+$' },
      kirat: { type: 'string', pattern: '^\\p{Script=Kirat_Rai}+$' },
    },
    required: ['letters', 'kirat'],
    additionalProperties: false,
  };
  assert.equal(validateJsonSchema(objectSchema, 0, { strictPatterns: true }), true);
  assert.equal(matchesJsonSchema({ letters: '\u{16D40}', kirat: '\u{16D40}' }, objectSchema), true);
  assert.equal(matchesJsonSchema({ letters: '\u{16EA0}', kirat: '\u{16D40}' }, objectSchema), false);
});

test('V27-P2-01: malformed, unsupported, unsafe, and oversized patterns return clean validation failures without throwing', () => {
  const invalidPatterns = [
    '^\\p{Script=La_Tin}+$',
    '^\\p{Script=Lat_In}+$',
    '^\\p{Script=Olditalic}+$',
    '^\\p{Script=Canadianaboriginal}+$',
    '^\\p{Script=Sidetic}+$',
    '^\\p{Script=Unknown}+$',
    '^\\p{Cs}$',
    '^\\A.$',
    '^a\\z$',
    '^a\\Z$',
    '^\\Ga$',
    '^\\Qa\\E$',
    '^\\-$',
    '^\\x{41}$',
    '^\\c0$',
    '^(?i:abc)$',
    '^[unclosed',
    '^(unclosed',
    '^[]$',
    '^[^]$',
    '^[\\d-a]$',
    '^[a-\\d]$',
    '^(a+)+$',
    '(a)\\1',
    '(?<x>a)\\k<x>',
    '(?=x)',
    `^${'a'.repeat(255)}$`,
    `^${'\u00e9'.repeat(128)}$`, // 130 UTF-16 code units, 258 UTF-8 bytes (> 256)
  ];

  for (const pattern of invalidPatterns) {
    const schema = { type: 'string', pattern };
    assert.doesNotThrow(() => {
      assert.equal(validateJsonSchema(schema), false, `legacy validateJsonSchema must reject ${pattern}`);
      assert.equal(validateJsonSchema(schema, 0, { strictPatterns: true }), false, `strict validateJsonSchema must reject ${pattern}`);
      assert.equal(matchesJsonSchema('a', schema), false, `matchesJsonSchema must cleanly reject ${pattern}`);
      assert.equal(matchesJsonSchema('\u{16EA0}', schema), false, `matchesJsonSchema must cleanly reject ${pattern} on U+16EA0`);
    }, pattern);
  }
});

test('V27-P2-01: canonical ShipStation/GitHub cursor pattern and config pattern parity', () => {
  const cursorPattern = '^(?:[1-9][0-9]{0,5}|1000000)$';
  const cursorSchema = { type: 'string', pattern: cursorPattern };
  assert.equal(validateJsonSchema(cursorSchema), true);
  assert.equal(validateJsonSchema(cursorSchema, 0, { strictPatterns: true }), true);
  for (const good of ['1', '9', '42', '999999', '1000000']) {
    assert.equal(matchesJsonSchema(good, cursorSchema), true, `cursor should accept ${good}`);
  }
  for (const bad of ['', '0', '01', '000001', '1000001', '-1', 'abc', '1 ']) {
    assert.equal(matchesJsonSchema(bad, cursorSchema), false, `cursor should reject ${bad}`);
  }

  // Cross-check parity with @archwayai/flows-config compileSchemaPattern / checkSchemaPattern
  const parityCases: ReadonlyArray<{ pattern: string; samples: ReadonlyArray<string> }> = [
    { pattern: '^\\p{L}+$', samples: ['abc', '\u{16D40}', '\u{16EA0}', '123'] },
    { pattern: '^\\p{Letter}+$', samples: ['abc', '\u{16D40}', '\u{16EA0}', '123'] },
    { pattern: '^\\p{Script=Kirat_Rai}+$', samples: ['\u{16D40}', 'a', '\u{16EA0}'] },
    { pattern: '^\\p{Script=Old_Italic}+$', samples: ['\u{10300}', 'a'] },
    { pattern: '^\\p{Script=Ital}+$', samples: ['\u{10300}', 'a'] },
    { pattern: '^\\p{Script=Canadian_Aboriginal}+$', samples: ['\u{1401}', 'a'] },
    { pattern: '^\\p{Script=Cans}+$', samples: ['\u{1401}', 'a'] },
    { pattern: '^\\cA$', samples: ['\u0001', 'A'] },
    { pattern: '^[\\b]$', samples: ['\b', 'b'] },
    { pattern: '^[\\-]$', samples: ['-', 'a'] },
    { pattern: '^\\u{000000041}$', samples: ['A', 'B'] },
    { pattern: '^\\p{Script=La_Tin}+$', samples: ['a'] },
    { pattern: '^\\A.$', samples: ['a'] },
    { pattern: '^[unclosed', samples: ['a'] },
    { pattern: cursorPattern, samples: ['1', '01', '1000000', '1000001'] },
  ];

  for (const { pattern, samples } of parityCases) {
    const configValid = checkSchemaPattern(pattern) === null;
    assert.equal(validateJsonSchema({ type: 'string', pattern }, 0, { strictPatterns: true }), configValid, `strict parity for ${pattern}`);
    const compiled = compileSchemaPattern(pattern, { allowLegacyPatterns: true });
    for (const sample of samples) {
      const expected = compiled !== null && compiled.test(sample);
      assert.equal(matchesJsonSchema(sample, { type: 'string', pattern }), expected, `runtime match parity for ${pattern} on ${JSON.stringify(sample)}`);
    }
  }

  // Legacy empty pattern preserves backward compatibility while strictPatterns rejects it
  assert.equal(validateJsonSchema({ type: 'string', pattern: '' }), true);
  assert.equal(validateJsonSchema({ type: 'string', pattern: '' }, 0, { strictPatterns: true }), false);
  assert.equal(matchesJsonSchema('abc', { type: 'string', pattern: '' }), true);
  assert.equal(matchesJsonSchema('a'.repeat(4097), { type: 'string', pattern: '' }), false);
});
