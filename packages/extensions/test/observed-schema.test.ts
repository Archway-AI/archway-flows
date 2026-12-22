import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inferJsonSchemaFromSamples, mergeInferredSchemas } from '../dist/observed-schema.js';

test('inferJsonSchemaFromSamples merges objects, widens numbers, intersects required, and never leaks raw values', () => {
  const secretToken = 'synthetic_token_never_copy_into_schema_987654';
  const schema = inferJsonSchemaFromSamples([
    { id: 'ord_1', total: 100, customer: { email: 'a@example.com', vip: true }, tags: ['fast'], token: secretToken },
    { id: 'ord_2', total: 42.5, customer: { email: 'b@example.com', phone: null }, tags: ['vip'], extra: 1 },
  ]);
  assert.ok(schema);
  assert.equal(schema.type, 'object');
  assert.deepEqual(schema.required, ['customer', 'id', 'tags', 'total']);
  assert.equal(schema.properties?.id?.type, 'string');
  assert.equal(schema.properties?.total?.type, 'number');
  assert.equal(schema.properties?.extra?.type, 'integer');
  assert.deepEqual(schema.properties?.customer?.required, ['email']);
  assert.equal(schema.properties?.customer?.properties?.vip?.type, 'boolean');
  assert.equal(schema.properties?.customer?.properties?.phone?.type, 'null');
  assert.equal(schema.properties?.tags?.type, 'array');
  assert.equal(schema.properties?.tags?.items?.type, 'string');
  assert.ok(!JSON.stringify(schema).includes(secretToken));
  assert.ok(!JSON.stringify(schema).includes('a@example.com'));
});

test('inferJsonSchemaFromSamples enforces prototype safety, depth, and property budgets', () => {
  const payload = JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad","safe":"ok"}');
  const schema = inferJsonSchemaFromSamples([payload]);
  assert.ok(schema);
  assert.deepEqual(Object.keys(schema.properties ?? {}), ['safe']);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  const wide: Record<string, number> = {};
  for (let i = 0; i < 400; i++) wide[`f_${i}`] = i;
  const bounded = inferJsonSchemaFromSamples([wide], { maxProperties: 25 });
  assert.ok(bounded);
  assert.equal(Object.keys(bounded.properties ?? {}).length, 25);

  const repeatedSamples = Array.from({ length: 25 }, (_, idx) => ({
    f01: idx, f02: 'a', f03: true, f04: 1.5, f05: 'b',
    f06: 'c', f07: 'd', f08: 'e', f09: 'f', f10: 'g',
    f11: 'h', f12: 'i', f13: 'j', f14: 'k',
    items: Array.from({ length: 25 }, (__, j) => ({ id: `${idx}-${j}`, sku: `SKU-${j}`, qty: j })),
  }));
  const repeatedSchema = inferJsonSchemaFromSamples(repeatedSamples);
  assert.ok(repeatedSchema);
  assert.equal(Object.keys(repeatedSchema.properties ?? {}).length, 15);
  assert.equal(repeatedSchema.required?.length, 15);
  assert.deepEqual(Object.keys(repeatedSchema.properties?.items?.items?.properties ?? {}).sort(), ['id', 'qty', 'sku']);

  const left = inferJsonSchemaFromSamples([{ a: 1 }])!;
  const right = inferJsonSchemaFromSamples([{ b: { c: 1, d: 2, e: 3 } }])!;
  const mergedCapped = mergeInferredSchemas(left, right, 2);
  assert.deepEqual(Object.keys(mergedCapped.properties ?? {}).sort(), ['a', 'b']);
  assert.deepEqual(Object.keys(mergedCapped.properties?.b?.properties ?? {}), []);

  const dotted = inferJsonSchemaFromSamples([{ 'a.b': 1, a: { b: 'str' } }])!;
  assert.equal(dotted.properties?.['a.b']?.type, 'integer');
  assert.equal(dotted.properties?.a?.properties?.b?.type, 'string');

  assert.equal(inferJsonSchemaFromSamples([]), null);
});
