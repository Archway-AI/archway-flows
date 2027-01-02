import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isBlobRef, simulateFlowDryRun, validateFlowDefinition, validateWave4Contracts } from '../dist/index.js';
import { planApply } from '../dist/index.js';
import {
  agentLoop, blob, fetchNode, fileNode, flow, gateway, kernel, kernelCodes, llm, parseNode, put, trig, withNode, withTrigger,
} from './wave4-fixtures.mjs';

const schema = JSON.parse(readFileSync(fileURLToPath(new URL('../../../schemas/flow-definition.v1.schema.json', import.meta.url)), 'utf8'));
const defs = schema.$defs;
const tsCodes = def => validateWave4Contracts(def).map(finding => finding.rule);
const deepClone = value => JSON.parse(JSON.stringify(value));

function assertBoth(def, code, label, expectReject) {
  const ts = tsCodes(def);
  assert.equal(ts.includes(code), expectReject, `ts ${label}: ${ts}`);
  if (kernel) {
    const rust = kernelCodes(def);
    assert.equal(rust.includes(code), expectReject, `kernel ${label}: ${rust}`);
  }
}
const rejectedBy = (def, code, label) => assertBoth(def, code, label, true);
const acceptedBy = (def, code, label) => assertBoth(def, code, label, false);

const ssrfUrls = [
  'http://files.example.com/a', 'ftp://files.example.com/a', 'file:///etc/passwd', 'https://', 'https:///a',
  'https://127.0.0.1/a', 'https://10.0.0.5/a', 'https://169.254.169.254/latest/meta-data', 'https://0.0.0.0/',
  'https://2130706433/', 'https://0x7f000001/', 'https://0x7f.0.0.1/', 'https://0177.0.0.1/', 'https://017700000001/',
  'https://127.1/', 'https://1.2.3.4:8443/a', 'https://[::1]/a', 'https://[::ffff:127.0.0.1]/a', 'https://[2001:db8::1]:443/a',
  'https://localhost/a', 'https://LOCALHOST/a', 'https://localhost:8080/a', 'https://intranet/a', 'https://metadata/a',
  'https://svc.internal/a', 'https://svc.INTERNAL/a', 'https://printer.local/a', 'https://app.localhost/a',
  'https://example.com./a', 'https://.example.com/a', 'https://exa..mple.com/a', 'https://-bad.example.com/a',
  'https://bad-.example.com/a', 'https://exa_mple.com/a', 'https://user@files.example.com/a',
  'https://files.example.com@evil.example.com/a', 'https://files.example.com\\@evil.example.com/a',
  'https://files.example.com:0/a', 'https://files.example.com:65536/a', 'https://files.example.com:08080/a',
  'https://files.example.com:abc/a', 'https://files.example.com:/a', 'https://files.example.com/a#frag',
  'https://files.example.com/a b', 'https://files.example.com/a\tb', 'https://files.example.com/a\u0000b',
  'https://files.example.com/a​b', 'https://files.example.com/．', 'https://fi​les.example.com/a',
  'https://exämple.com/a', 'https://files.example.com/a?', 'https://files.example.com/a?&',
  'https://files.example.com/a?key=abc', 'https://files.example.com/a?KEY=abc', 'https://files.example.com/a?x=1&api_key=abc',
  'https://files.example.com/a?apikey=abc', 'https://files.example.com/a?Token=abc', 'https://files.example.com/a?access_token=abc',
  'https://files.example.com/a?secret=abc', 'https://files.example.com/a?password=abc', 'https://files.example.com/a?passwd=abc',
  'https://files.example.com/a?sig=abc', 'https://files.example.com/a?signature=abc', 'https://files.example.com/a?X-Amz-Signature=abc',
  'https://files.example.com/a?x-amz-credential=abc', 'https://files.example.com/a?x-amz-security-token=abc',
  'https://files.example.com/a?X-Goog-Signature=abc', 'https://files.example.com/a?auth=abc', 'https://files.example.com/a?Authorization=abc',
  'https://files.example.com/a?key', 'https://files.example.com?token=abc', 'https://files.example.com/a?%6Bey=abc',
  'https://files.example.com/a?a=1&&b=2', `https://files.example.com/${'a'.repeat(2048)}`,
  `https://${'a'.repeat(64)}.example.com/a`, `https://${'a.'.repeat(130)}example.com/a`,
];
const publicUrls = [
  'https://files.example.com', 'https://files.example.com/', 'https://files.example.com:443/a', 'https://files.example.com:65535/a',
  'https://a.b.example.co.uk/a/b.csv', 'https://xn--bcher-kva.example/a', 'https://127.0.0.1.example.com/a',
  'https://files.example.com/a@b', 'https://files.example.com/a?page=2&sort=name',
  'https://files.example.com/a?keyword=abc&monkey=1&tokens=2', 'https://files.example.com/a?name', 'https://files.example.com/a?q=a%20b',
  'https://FILES.Example.COM/a', 'https://a.io/a?x=1',
];

test('remote urls reject ssrf and credential-bearing shapes identically in both engines and the schema', () => {
  const pattern = new RegExp(defs.publicHttpsUrl.pattern, 'u');
  for (const url of ssrfUrls) {
    rejectedBy(fetchNode({ url }), 'INVALID_FILE_TRANSFORM', `fetch ${url}`);
    rejectedBy(put({ url }), 'INVALID_FILE_TRANSFORM', `put ${url}`);
    rejectedBy(gateway({ endpointUrl: url }), 'INVALID_LLM_CONFIG', `gateway ${url}`);
    assert.equal(pattern.test(url) && url.length <= defs.publicHttpsUrl.maxLength, false, `schema ${url}`);
  }
  for (const url of publicUrls) {
    acceptedBy(fetchNode({ url }), 'INVALID_FILE_TRANSFORM', `fetch ${url}`);
    acceptedBy(put({ url }), 'INVALID_FILE_TRANSFORM', `put ${url}`);
    acceptedBy(gateway({ endpointUrl: url }), 'INVALID_LLM_CONFIG', `gateway ${url}`);
    assert.equal(pattern.test(url), true, `schema ${url}`);
  }
  acceptedBy(fetchNode({ url: { $expr: 'trigger.url' } }), 'INVALID_FILE_TRANSFORM', 'expr url');
});

test('gateway endpoints are required for gateway and forbidden for other providers', () => {
  rejectedBy(gateway({ endpointUrl: undefined }), 'INVALID_LLM_CONFIG', 'gateway without endpoint');
  rejectedBy(gateway({ endpointUrl: null }), 'INVALID_LLM_CONFIG', 'gateway null endpoint');
  rejectedBy(gateway({ provider: 'openai' }), 'INVALID_LLM_CONFIG', 'openai with endpoint');
  acceptedBy(gateway(), 'INVALID_LLM_CONFIG', 'gateway');
  const gatewayRule = defs.llmConfig.allOf[0];
  assert.deepEqual(gatewayRule.then.required, ['endpointUrl']);
  assert.deepEqual(gatewayRule.else.not.required, ['endpointUrl']);
});

const badCredentials = [
  'connect:anthropic/prod', 'connect:shop_b/key', 'connect:SHOP_A/key', 'connect: shop_a/key', 'connect:shop_a /key', ' connect:shop_a/key',
  'connect:shop_a', 'connect:shop_a/', 'connect:shop_a/1key', 'connect:shop_a/a..b', 'connect:shop_a/../key', 'connect:shop_a/a//b',
  'connect:shop_a/a/', 'connect:shop_a/a\\b', 'connect:shop_a/a b', 'connect:shop_a/a\u0000b', 'connect:shop_a/a\nb',
  'connect:shop_a/a‮b', 'connect:shop_a/Ａ', 'vault:shop_a/key', 'prod', '', 7, null,
  `connect:shop_a/k${'a'.repeat(150)}`,
];
const goodCredentials = ['connect:shop_a/anthropic_key', 'connect:shop_a/team/key-1.v2'];

test('credential refs are bound to the tenant connect profile in both engines and the schema', () => {
  const pattern = new RegExp(defs.connectCredentialRef.pattern, 'u');
  for (const credentialRef of badCredentials) {
    rejectedBy(withNode(agentLoop(llm({ credentialRef }))), 'INVALID_LLM_CONFIG', `llm ${credentialRef}`);
    rejectedBy(fetchNode({ credentialRef }), 'INVALID_FILE_TRANSFORM', `fetch ${credentialRef}`);
    rejectedBy(put({ credentialRef }), 'INVALID_FILE_TRANSFORM', `put ${credentialRef}`);
    if (typeof credentialRef === 'string') {
      const sameProfile = credentialRef.startsWith('connect:shop_a/');
      assert.equal(pattern.test(credentialRef) && credentialRef.length <= defs.connectCredentialRef.maxLength && sameProfile, false, `schema ${credentialRef}`);
    }
  }
  for (const credentialRef of goodCredentials) {
    acceptedBy(withNode(agentLoop(llm({ credentialRef }))), 'INVALID_LLM_CONFIG', `llm ${credentialRef}`);
    acceptedBy(fetchNode({ credentialRef }), 'INVALID_FILE_TRANSFORM', `fetch ${credentialRef}`);
    acceptedBy(put({ credentialRef }), 'INVALID_FILE_TRANSFORM', `put ${credentialRef}`);
    assert.equal(pattern.test(credentialRef), true, `schema ${credentialRef}`);
  }
  const otherTenant = { ...withNode(agentLoop(llm({ credentialRef: 'connect:shop_b/key' }))), tenant: { connectProfileSlug: 'shop_b' } };
  acceptedBy(otherTenant, 'INVALID_LLM_CONFIG', 'matching other tenant');
});

test('raw secrets in model, credential and url fields are refused by both engines', () => {
  const key = ['sk', 'ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'].join('-');
  const defs4 = [
    validateFlowDefinition(withNode(agentLoop(llm({ model: key })))),
    validateFlowDefinition(withNode(agentLoop(llm({ credentialRef: key })))),
    validateFlowDefinition(withNode(agentLoop(llm({ credentialRef: `connect:shop_a/${key}` })))),
    validateFlowDefinition(fetchNode({ url: 'https://user:pass@files.example.com/a' })),
  ];
  for (const result of defs4) assert.equal(result.ok, false);
  assert.equal(tsCodes(withNode(agentLoop(llm({ model: key })))).includes('INVALID_LLM_CONFIG'), true);
  if (kernel) {
    for (const def of [withNode(agentLoop(llm({ model: key }))), withNode(agentLoop(llm({ credentialRef: key }))), fetchNode({ url: 'https://user:pass@files.example.com/a' })]) {
      assert.equal(kernel.validateFlow(deepClone(def)).valid, false);
    }
  }
});

test('llm model names reject unsafe characters and accept registry style names', () => {
  const pattern = new RegExp(defs.llmConfig.properties.model.pattern, 'u');
  for (const model of ['-model', '.model', 'bad model', 'm‮', 'm​', 'm\n', 'mödel', 'm;rm', '', 'm'.repeat(129), 5]) {
    rejectedBy(withNode(agentLoop(llm({ model }))), 'INVALID_LLM_CONFIG', `model ${model}`);
    if (typeof model === 'string') assert.equal(pattern.test(model), false, `schema ${model}`);
  }
  for (const model of ['gpt-5', 'vendor/model:1', 'claude-sonnet-5-5', 'gemini-2.5-pro.latest']) {
    acceptedBy(withNode(agentLoop(llm({ model }))), 'INVALID_LLM_CONFIG', `model ${model}`);
    assert.equal(pattern.test(model), true, `schema ${model}`);
  }
});

test('file sources validate nested $blob references and bounded depth', () => {
  const badBlob = { $blob: { sha256: 'zz', contentType: 'text/csv', bytes: 1 } };
  const good = blob();
  const base = { sha256: 'a'.repeat(64), contentType: 'text/csv', bytes: 1 };
  const bad = [
    { files: [badBlob] }, [badBlob], { a: { b: { c: badBlob } } }, [[{ x: badBlob }]],
    { outer: { $blob: base, extra: 1 } }, { x: { $blob: { ...base, filename: '../x' } } }, { x: { $blob: 'not-an-object' } },
    { x: { $expr: 'trigger.a', other: 1 } }, { x: [{ $expr: 1 }] }, { x: { $blob: null } },
  ];
  for (const source of bad) {
    rejectedBy(parseNode({ source }), 'INVALID_FILE_TRANSFORM', JSON.stringify(source));
    rejectedBy(put({ source }), 'INVALID_FILE_TRANSFORM', `put ${JSON.stringify(source)}`);
  }
  for (const source of [{ files: [good, good] }, [{ nested: { file: good } }], { rows: [1, 'two', null, { k: { $expr: 'trigger.v' } }] }, 'literal', 5]) {
    acceptedBy(parseNode({ source }), 'INVALID_FILE_TRANSFORM', JSON.stringify(source));
  }
  let deep = good;
  for (let i = 0; i < 40; i += 1) deep = { n: deep };
  rejectedBy(parseNode({ source: deep }), 'INVALID_FILE_TRANSFORM', 'deep source');
  rejectedBy(parseNode({ source: Array.from({ length: 5000 }, () => 1) }), 'INVALID_FILE_TRANSFORM', 'wide source');
  const sourceSchema = defs.fileTransform.properties.source;
  assert.deepEqual(sourceSchema.allOf[0], { not: { type: 'null' } });
  assert.equal(sourceSchema.allOf[1].$ref, '#/$defs/fileSourceValue');
  assert.equal(defs.fileSourceValue.if.required[0], '$blob');
  assert.equal(defs.fileSourceValue.else.then.$ref, '#/$defs/expr');
  assert.equal(defs.fileSourceValue.else.else.then.additionalProperties.$ref, '#/$defs/fileSourceValue');
  assert.equal(defs.fileSourceValue.else.else.else.then.items.$ref, '#/$defs/fileSourceValue');
  assert.equal(defs.expr.additionalProperties, false);
});

const nest = levels => {
  let inner = { type: 'string' };
  for (let i = 0; i < levels; i += 1) inner = { type: 'object', properties: { a: inner } };
  return inner;
};

test('response schemas reuse the hardened form schema rules in both engines', () => {
  const badSchemas = [
    { type: 'object', properties: { a: { type: 'string', pattern: '(a+)+$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '(a|aa)*b' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '(?=x)a' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '[a-z]+$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '[a-z]+b' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: 'a.*b' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '^foo|[a-z]+$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '[a-z]{1,4096}$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '^a{1,2000}a{1,2000}$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: `^${'a{0,2}'.repeat(14)}!$` } } },
    { type: 'object', properties: { a: { type: 'string', pattern: `${'a{0,64}'.repeat(3)}!` } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '^.*a{0,64}a{0,64}!$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: 'a{0,63}!|a{0,63}!' } } },
    JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}'),
    { type: 'object', properties: { constructor: { type: 'string' } } },
    { type: 'object', properties: { prototype: { type: 'string' } } },
    JSON.parse('{"type":"object","properties":{"a":{"type":"object","properties":{"__proto__":{"type":"string"}}}}}'),
    { type: 'object', properties: { a: { type: 'string' } }, required: ['__proto__'] },
    { type: 'object', properties: { a: { $ref: '#/$defs/x' } } },
    { type: 'object', $ref: '#/$defs/x', properties: { a: { type: 'string' } } },
    { type: 'object', $defs: { x: { type: 'string' } }, properties: { a: { type: 'string' } } },
    { type: 'object', $id: 'https://x.example/s', properties: { a: { type: 'string' } } },
    { type: 'object', $anchor: 'a', properties: { a: { type: 'string' } } },
    { type: 'object', $dynamicRef: '#x', properties: { a: { type: 'string' } } },
    { type: 'object', allOf: [{ type: 'object' }], properties: { a: { type: 'string' } } },
    { type: 'object' },
    { type: 'object', properties: {} },
    { type: 'object', properties: { a: { type: 'string', format: 'hostname' } } },
    { type: 'object', properties: { a: { type: 'string', minLength: 5, maxLength: 1 } } },
    nest(13),
    { type: 'object', properties: { a: { type: 'string', description: 'x'.repeat(33_000) } } },
  ];
  for (const responseSchema of badSchemas) {
    rejectedBy(gateway({ responseSchema }), 'INVALID_LLM_CONFIG', JSON.stringify(responseSchema).slice(0, 80));
    rejectedBy(withNode(agentLoop(llm({ responseSchema }))), 'INVALID_LLM_CONFIG', `loop ${JSON.stringify(responseSchema).slice(0, 80)}`);
  }
  const okSchemas = [
    { type: 'object', properties: { a: { type: 'string', pattern: '^[a-z]{1,8}$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '^[a-z]+$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,256}$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '\\d{4}-\\d{2}-\\d{2}' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '[a-z]{1,16}' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '^[a-z]{1,4096}$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '^\\+?[1-9]\\d{1,14}$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '^[1-9][0-9]{3}\\s?[A-Z]{2}$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '^[A-Z]{1,2}\\d[A-Z\\d]?\\s?\\d[A-Z]{2}$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$' } } },
    { type: 'object', properties: { a: { type: 'string', pattern: '^[A-Z]{2,3}-\\d+$' } } },
    { type: 'object', properties: { $ref: { type: 'string' }, $id: { type: 'string' }, $defs: { type: 'string' } } },
    { type: 'object', properties: { a: { type: 'array', items: { type: 'integer', minimum: 0 } } }, required: ['a'], additionalProperties: false },
    { type: 'object', properties: { a: { enum: ['x', 'y'] } } },
    nest(4),
  ];
  for (const responseSchema of okSchemas) acceptedBy(gateway({ responseSchema }), 'INVALID_LLM_CONFIG', JSON.stringify(responseSchema).slice(0, 80));
  const node = defs.responseSchemaNode;
  assert.equal(node.additionalProperties, false);
  assert.deepEqual(node.propertyNames.not.enum, ['__proto__', 'prototype', 'constructor']);
  assert.equal(Object.hasOwn(node.properties, '$ref'), false);
});

const unsafeCodePoints = new Set([
  ...Array.from({ length: 0x20 }, (_, i) => i), 0x7f, ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i),
  0xfeff, ...Array.from({ length: 5 }, (_, i) => 0x200b + i), ...Array.from({ length: 5 }, (_, i) => 0x202a + i),
  ...Array.from({ length: 4 }, (_, i) => 0x2066 + i),
]);

test('exactly one character set is unsafe in text fields for both engines and the schema', () => {
  const clean = new RegExp(defs.fileTransform.properties.options.properties.sheetName.anyOf[0].pattern, 'u');
  const filename = new RegExp(defs.safeFilename.pattern, 'u');
  const codePoints = [];
  for (let cp = 0; cp <= 0x2100; cp += 1) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    codePoints.push(cp);
  }
  codePoints.push(0xfeff, 0xfffd, 0x10000, 0x1f600);
  const batch = codePoints.map(cp => ({ cp, char: String.fromCodePoint(cp) }));
  for (const { cp, char } of batch) {
    const text = `a${char}b`;
    const expectUnsafe = unsafeCodePoints.has(cp);
    const sheet = parseNode({ options: { sheetName: text } });
    const tsRejects = tsCodes(sheet).includes('INVALID_FILE_TRANSFORM');
    assert.equal(tsRejects, expectUnsafe, `ts sheetName U+${cp.toString(16)}`);
    assert.equal(clean.test(text), !expectUnsafe, `schema sheetName U+${cp.toString(16)}`);
    if (kernel) assert.equal(kernelCodes(sheet).includes('INVALID_FILE_TRANSFORM'), expectUnsafe, `kernel sheetName U+${cp.toString(16)}`);
    const separator = cp === 0x2f || cp === 0x5c || cp === 0x3a;
    const named = parseNode({ options: { filename: text } });
    const expectFilenameBad = expectUnsafe || separator;
    assert.equal(tsCodes(named).includes('INVALID_FILE_TRANSFORM'), expectFilenameBad, `ts filename U+${cp.toString(16)}`);
    assert.equal(filename.test(text), !expectFilenameBad, `schema filename U+${cp.toString(16)}`);
    if (kernel) assert.equal(kernelCodes(named).includes('INVALID_FILE_TRANSFORM'), expectFilenameBad, `kernel filename U+${cp.toString(16)}`);
  }
});

test('email address fields and urls reject the same unsafe characters in both engines', () => {
  const token = new RegExp(defs.trigger.properties.toAddressPattern.pattern, 'u');
  const from = new RegExp(defs.trigger.properties.fromAllowlist.items.pattern, 'u');
  for (const char of ['\u0085', '​', '‮', '⁦', '﻿', '\u0000', ' ', ' ', '　', ' ']) {
    const address = `a${char}b@x.example`;
    rejectedBy(trig({ toAddressPattern: address }), 'INVALID_EMAIL_TRIGGER', `to ${JSON.stringify(char)}`);
    rejectedBy(trig({ fromAllowlist: [address] }), 'INVALID_EMAIL_TRIGGER', `from ${JSON.stringify(char)}`);
    assert.equal(token.test(address), false, `schema to ${JSON.stringify(char)}`);
    assert.equal(from.test(address), false, `schema from ${JSON.stringify(char)}`);
  }
  for (const address of ['a@x.example', '@vendor.example', 'aé@x.example']) {
    acceptedBy(trig({ toAddressPattern: address }), 'INVALID_EMAIL_TRIGGER', address);
    acceptedBy(trig({ fromAllowlist: [address] }), 'INVALID_EMAIL_TRIGGER', address);
  }
});

const badFilenames = [
  '.', '..', '...', ' a.csv', 'a.csv ', '\ta.csv', '.hidden', 'a.csv.', 'a.', 'a/b', '../a', 'a\\b', 'a:b.csv', 'C:evil.csv',
  'CON', 'con', 'Con.txt', 'PRN', 'prn.csv', 'AUX', 'aux.tar.gz', 'NUL', 'nul.txt', 'COM1', 'com9.csv', 'LPT1', 'lpt9.txt',
  'CON .txt', 'con.', 'a　', ' a.csv', 'a'.repeat(256), '', 'a\u0085b', 'a‮b.csv', 'a​b.csv',
];
const goodFilenames = [
  'orders.csv', 'a b.csv', 'CONSOLE.txt', 'COM0.csv', 'COM10.csv', 'LPT0', 'CON-1.csv', 'my.CON.csv', 'report (1).csv', 'é.csv', 'a',
  'a b.csv', 'a'.repeat(255),
];

test('filenames reject traversal, spoofing and reserved device names in both engines and the schema', () => {
  const pattern = new RegExp(defs.safeFilename.pattern, 'u');
  const asBlob = filename => parseNode({ source: blob({ filename }) });
  const asOption = filename => parseNode({ options: { filename } });
  for (const filename of badFilenames) {
    rejectedBy(asBlob(filename), 'INVALID_FILE_TRANSFORM', `blob ${JSON.stringify(filename)}`);
    rejectedBy(asOption(filename), 'INVALID_FILE_TRANSFORM', `option ${JSON.stringify(filename)}`);
    assert.equal(pattern.test(filename) && filename.length >= 1 && filename.length <= 255, false, `schema ${JSON.stringify(filename)}`);
  }
  for (const filename of goodFilenames) {
    acceptedBy(asBlob(filename), 'INVALID_FILE_TRANSFORM', `blob ${JSON.stringify(filename)}`);
    acceptedBy(asOption(filename), 'INVALID_FILE_TRANSFORM', `option ${JSON.stringify(filename)}`);
    assert.equal(pattern.test(filename), true, `schema ${JSON.stringify(filename)}`);
  }
  assert.equal(defs.blobRef.properties.$blob.properties.filename.$ref, '#/$defs/safeFilename');
  assert.equal(isBlobRef(blob({ filename: '../x' })), false);
  assert.equal(isBlobRef(blob({ filename: 'CON.txt' })), false);
});

test('file options accept expressions for every key in both engines and the schema', () => {
  const options = {
    delimiter: { $expr: 'trigger.d' }, sheetName: { $expr: 'trigger.s' }, headers: { $expr: 'trigger.h' },
    contentType: { $expr: 'trigger.c' }, filename: { $expr: 'trigger.f' }, maxRows: { $expr: 'trigger.m' },
  };
  acceptedBy(parseNode({ options }), 'INVALID_FILE_TRANSFORM', 'expr options');
  rejectedBy(parseNode({ options: { maxRows: { $expr: 'trigger.m', extra: 1 } } }), 'INVALID_FILE_TRANSFORM', 'expr extra key');
  rejectedBy(parseNode({ options: { maxRows: { $expr: 5 } } }), 'INVALID_FILE_TRANSFORM', 'expr non-string');
  for (const key of Object.keys(options)) {
    const alternatives = defs.fileTransform.properties.options.properties[key].anyOf;
    assert.ok(alternatives.some(alt => alt.$ref === '#/$defs/expr'), key);
  }
});

test('email trigger fields are forbidden on every other trigger kind', () => {
  const fields = [
    { toAddressPattern: 'orders@inbound.example.com' }, { fromAllowlist: ['@vendor.example'] },
    { includeAttachments: true }, { maxAttachmentBytes: 10 },
  ];
  for (const type of ['manual', 'webhook', 'schedule', 'poll', 'form', 'chat', 'subflow', 'connections_event', 'mcp_tool']) {
    for (const patch of fields) {
      rejectedBy(withTrigger({ type, id: 'start', ...patch }), 'INVALID_EMAIL_TRIGGER', `${type} ${Object.keys(patch)}`);
    }
  }
  acceptedBy(trig({ includeAttachments: false }), 'INVALID_EMAIL_TRIGGER', 'email');
  const gate = defs.trigger.allOf[0];
  assert.equal(gate.if.properties.type.const, 'email');
  assert.deepEqual(gate.else.not.anyOf.map(entry => entry.required[0]).sort(), ['fromAllowlist', 'includeAttachments', 'maxAttachmentBytes', 'toAddressPattern']);
});

test('blob_put requires a dynamic idempotency key while reads do not', () => {
  const withoutKey = deepClone(put({}));
  delete withoutKey.nodes[0].idempotencyKey;
  const tsFindings = validateFlowDefinition(withoutKey).findings.map(finding => finding.rule);
  assert.ok(tsFindings.includes('R05_NON_IDEMPOTENT_KEY'), tsFindings.join());
  if (kernel) assert.ok(kernelCodes(withoutKey).includes('MISSING_IDEMPOTENCY_KEY'));
  for (const idempotencyKey of ['static', { $expr: "'constant'" }]) {
    const def = put({ idempotencyKey });
    assert.equal(validateFlowDefinition(def, { strict: true }).ok, false, JSON.stringify(idempotencyKey));
    if (kernel) assert.equal(kernel.validateFlow(deepClone(def)).valid, false);
  }
  assert.ok(validateFlowDefinition(withoutKey, { strict: true }).findings.some(finding => finding.rule === 'R05_NON_IDEMPOTENT_KEY'));
  assert.equal(validateFlowDefinition(put({})).ok, true);
  assert.equal(validateFlowDefinition(fetchNode({})).ok, true);
  assert.equal(validateFlowDefinition(parseNode({})).ok, true);
  const rule = defs.fileTransform.allOf[2];
  assert.deepEqual(rule.then.required, ['idempotencyKey']);
});

test('llm is limited to agent nodes with unambiguous overrides', () => {
  for (const node of [
    { id: 'a', type: 'noop', llm: llm() },
    { id: 'a', type: 'transform', expression: '1', llm: llm() },
    { id: 'a', type: 'file_transform', operation: 'csv_parse', source: 'x', llm: llm() },
    { id: 'a', type: 'noop', llm: 'not-an-object' },
  ]) rejectedBy(withNode(node), 'INVALID_LLM_CONFIG', JSON.stringify(node).slice(0, 60));
  rejectedBy(withNode({ ...agentLoop(llm({ maxTokens: 1024 })) }), 'INVALID_LLM_CONFIG', 'maxTokens overlap');
  rejectedBy(withNode({ ...agentLoop(llm({ temperature: 0.5 })), temperature: 0.5 }), 'INVALID_LLM_CONFIG', 'temperature overlap');
  acceptedBy(withNode(agentLoop(llm({ temperature: 0.5 }))), 'INVALID_LLM_CONFIG', 'llm temperature only');
  acceptedBy(withNode({ ...agentLoop(llm()), temperature: 0.5 }), 'INVALID_LLM_CONFIG', 'loop temperature only');
  const host = defs.embeddedFlowHost.allOf;
  assert.deepEqual(host[1].else, { not: { required: ['llm'] } });
  assert.deepEqual(host[2].then, { not: { required: ['maxTokens'] } });
  assert.deepEqual(host[3].then, { not: { required: ['temperature'] } });
});

test('nested for_each bodies are validated at any depth and bounded by graph size', () => {
  const badLeaf = { id: 'leaf', type: 'file_transform', operation: 'blob_fetch', url: 'https://127.0.0.1/a' };
  let body = [badLeaf];
  for (let level = 0; level < 20; level += 1) body = [{ id: `loop_${level}`, type: 'for_each', items: { $expr: 'trigger.items' }, body }];
  const def = flow({ type: 'manual', id: 'start' }, body);
  assert.ok(tsCodes(def).includes('INVALID_FILE_TRANSFORM'));
  if (kernel) assert.ok(kernelCodes(def).includes('INVALID_FILE_TRANSFORM'));
  const badMode = [{ id: 'leaf', type: 'noop', runMode: 'paused' }];
  let wrapped = badMode;
  for (let level = 0; level < 12; level += 1) wrapped = [{ id: `l${level}`, type: 'for_each', items: { $expr: 'trigger.items' }, body: { nodes: wrapped } }];
  const objectBody = flow({ type: 'manual', id: 'start' }, wrapped);
  assert.ok(tsCodes(objectBody).includes('INVALID_RUN_MODE'));
  if (kernel) assert.ok(kernelCodes(objectBody).includes('INVALID_RUN_MODE'));
  const wide = flow({ type: 'manual', id: 'start' }, [{
    id: 'outer', type: 'for_each', items: { $expr: 'trigger.items' },
    body: Array.from({ length: 201 }, (_, i) => ({ id: `n${i}`, type: 'noop' })),
  }]);
  assert.deepEqual(validateFlowDefinition(wide).findings.map(finding => finding.rule), ['GRAPH_SIZE']);
  assert.deepEqual(tsCodes(wide), []);
  if (kernel) assert.ok(kernelCodes(wide).includes('GRAPH_SIZE'));
});

test('the wasm boundary never exposes the legacy replay escape hatch', () => {
  if (!kernel) return;
  const invalid = deepClone(withNode({ id: 'a', type: 'noop', runMode: 'paused' }));
  assert.equal(kernel.validateFlow(invalid).valid, false);
  assert.throws(() => kernel.validateFlowWithSchemas(invalid, {}, { allowLegacyWave4: true }), /INVALID_INPUT|reserved/);
  assert.equal(validateFlowDefinition(invalid).ok, false);
});

const stepsOf = result => Object.fromEntries(result.steps.map(step => [step.nodeId, step]));
const chain = (first, ...rest) => {
  const nodes = [first, ...rest];
  return {
    ...flow({ type: 'manual', id: 'start' }, nodes),
    edges: [{ from: 'start', port: 'out', to: nodes[0].id }, ...nodes.slice(1).map((node, i) => ({ from: nodes[i].id, port: 'out', to: node.id }))],
  };
};
const tail = { id: 'after', type: 'noop' };

test('simulator applies runMode before dispatch for every executable node type', async () => {
  const nodes = [
    { id: 'n', type: 'noop' },
    { id: 'n', type: 'transform', expression: { $expr: '1' } },
    { id: 'n', type: 'branch', condition: { $expr: 'true' } },
    { id: 'n', type: 'wait', seconds: 1 },
    { id: 'n', type: 'approval', ledgerAction: 'org.action.review', target: 'item:1', input: {} },
    { id: 'n', type: 'for_each', items: { $expr: 'trigger.items' }, body: [{ id: 'inner', type: 'noop' }] },
    { id: 'n', type: 'switch', cases: [] },
    { id: 'n', type: 'http_request', method: 'GET', url: 'https://api.example.com/x' },
    { id: 'n', type: 'file_transform', operation: 'csv_parse', source: { $expr: 'trigger.attachment' } },
  ];
  for (const node of nodes) {
    for (const runMode of ['draft', 'manual']) {
      const label = `${node.type} ${runMode}`;
      const result = await simulateFlowDryRun(withNode({ ...node, runMode }), { triggerPayload: { items: [1, 2] } });
      assert.equal(result.ok, true, `${label}: ${result.error}`);
      const step = stepsOf(result).n;
      assert.ok(step, label);
      assert.equal(step.status, 'succeeded', label);
      const ignoredDraft = runMode === 'draft' && (node.type === 'branch' || node.type === 'switch');
      if (ignoredDraft) {
        assert.notEqual(step.output?.skipped, true, label);
        assert.equal(step.output?.runMode, undefined, label);
        continue;
      }
      assert.equal(step.output.runMode, runMode, label);
      assert.equal(step.output.skipped === true, runMode === 'draft', label);
      assert.equal(step.paused === true, runMode === 'manual', label);
      assert.equal(stepsOf(result).inner, undefined, label);
      assert.equal(result.executedExternalWrites, 0, label);
    }
  }
  for (const node of [{ id: 'n', type: 'noop' }, { id: 'n', type: 'transform', expression: { $expr: '1' } }, { id: 'n', type: 'wait', seconds: 1 }]) {
    const result = await simulateFlowDryRun(chain({ ...node, runMode: 'manual' }, tail));
    assert.equal(stepsOf(result).n.paused, true, node.type);
    assert.equal(stepsOf(result).after, undefined, `${node.type} must stop downstream`);
  }
});

test('simulator continues past draft nodes but stops the manual branch only', async () => {
  const def = {
    ...flow({ type: 'manual', id: 'start' }, [
      { id: 'gate', type: 'noop', runMode: 'manual' },
      { id: 'sibling', type: 'noop' },
      { id: 'after_gate', type: 'noop' },
      { id: 'after_sibling', type: 'noop' },
    ]),
    edges: [
      { from: 'start', port: 'out', to: 'gate' }, { from: 'start', port: 'out', to: 'sibling' },
      { from: 'gate', port: 'out', to: 'after_gate' }, { from: 'sibling', port: 'out', to: 'after_sibling' },
    ],
  };
  const result = await simulateFlowDryRun(def);
  const steps = stepsOf(result);
  assert.equal(steps.gate.paused, true);
  assert.equal(steps.after_gate, undefined);
  assert.equal(steps.after_sibling.status, 'succeeded');
  assert.equal(result.finalStatus, 'succeeded');
  const draft = await simulateFlowDryRun(chain({ id: 'gate', type: 'noop', runMode: 'draft' }, tail));
  assert.equal(stepsOf(draft).after.status, 'succeeded');
});

test('simulator computes skippedWrite from the operation for non-live file_transform', async () => {
  for (const runMode of ['draft', 'manual']) {
    const fetched = await simulateFlowDryRun(chain({ id: 'f', type: 'file_transform', operation: 'blob_fetch', url: 'https://files.example.com/a', runMode }));
    assert.equal(stepsOf(fetched).f.skippedWrite, undefined, `fetch ${runMode}`);
    const stored = await simulateFlowDryRun(put({ runMode }));
    assert.equal(stepsOf(stored).a.skippedWrite, true, `put ${runMode}`);
    const parsed = await simulateFlowDryRun(chain({ ...fileNode(), id: 'p', runMode }));
    assert.equal(stepsOf(parsed).p.skippedWrite, undefined, `parse ${runMode}`);
    const read = await simulateFlowDryRun(chain({ id: 'q', type: 'query', tool: 'orders.get', schemaHash: `sha256:${'a'.repeat(64)}`, args: {}, runMode }));
    assert.equal(stepsOf(read).q.skippedWrite, undefined, `query ${runMode}`);
  }
});

test('simulator keeps idempotency and warrant checks on non-live external nodes', async () => {
  const missing = deepClone(put({ runMode: 'draft' }));
  delete missing.nodes[0].idempotencyKey;
  const result = await simulateFlowDryRun(missing, { strictKernelExpr: true });
  assert.equal(result.ok, false);
  const http = await simulateFlowDryRun(chain({ id: 'h', type: 'http_request', method: 'POST', url: 'https://api.example.com/x', runMode: 'manual' }), { strictKernelExpr: true });
  assert.equal(http.ok, false);
  const warrant = await simulateFlowDryRun(chain({
    id: 'w', type: 'connect_tool', tool: 'orders.cancel', schemaHash: `sha256:${'a'.repeat(64)}`, args: {}, sideEffects: 'non_idempotent',
    idempotencyKey: { $expr: 'concat(trigger.event_id, ":x")' }, requireApproval: true, runMode: 'draft',
  }), { strictKernelExpr: true, triggerPayload: { event_id: 'e1' } });
  assert.equal(warrant.ok, false);
});

test('simulator evaluates file_transform source, url and options and reports bad paths', async () => {
  const good = await simulateFlowDryRun(parseNode({ source: { $expr: 'trigger.attachment' }, options: { sheetName: { $expr: 'trigger.sheet' } } }), {
    triggerPayload: { attachment: 'a,b', sheet: 'S1' },
  });
  assert.equal(good.ok, true);
  for (const [def, payload] of [
    [parseNode({ source: { $expr: 'trigger.missing.path' } }), {}],
    [parseNode({ source: { $expr: 'trigger.attachment' } }), { attachment: null }],
    [parseNode({ options: { sheetName: { $expr: 'trigger.sheet' } } }), { attachment: 'x', sheet: 7 }],
    [parseNode({ options: { filename: { $expr: 'trigger.name' } } }), { attachment: 'x', name: '../x' }],
    [parseNode({ options: { maxRows: { $expr: 'trigger.rows' } } }), { attachment: 'x', rows: 0 }],
    [fetchNode({ url: { $expr: 'trigger.url' } }), { url: 'https://127.0.0.1/a' }],
    [fetchNode({ url: { $expr: 'trigger.url' } }), { url: 5 }],
    [fetchNode({ url: { $expr: 'trigger.url' } }), {}],
    [put({ url: { $expr: 'trigger.url' } }), { url: 'http://files.example.com/a' }],
    [parseNode({ source: { files: [{ $blob: { sha256: 'a'.repeat(64), contentType: 'text/csv', bytes: 1 } }] } }), {}],
  ]) {
    const result = await simulateFlowDryRun(def, { triggerPayload: payload, strictKernelExpr: true });
    const expectOk = JSON.stringify(def).includes('"files"');
    assert.equal(result.ok, expectOk, JSON.stringify([def.nodes[0], payload]));
  }
  const lenient = await simulateFlowDryRun(parseNode({ source: { $expr: 'trigger.attachment' } }));
  assert.equal(lenient.ok, true);
  const okUrl = await simulateFlowDryRun(fetchNode({ url: { $expr: 'trigger.url' } }), { triggerPayload: { url: 'https://files.example.com/a.csv' } });
  assert.equal(okUrl.ok, true);
});

test('simulator emits a synthetic $blob output in blob mode', async () => {
  const generated = await simulateFlowDryRun(chain({ ...fileNode({ operation: 'csv_generate' }), id: 'g' }, { id: 'use', type: 'file_transform', operation: 'csv_parse', source: { $expr: 'steps.g.output' } }));
  assert.equal(generated.ok, true);
  const steps = stepsOf(generated);
  assert.equal(isBlobRef(steps.g.output), true);
  assert.deepEqual(Object.keys(steps.g.output), ['$blob']);
  assert.equal(steps.g.output.$blob.bytes, 0);
  assert.equal(steps.use.status, 'succeeded');
  const named = await simulateFlowDryRun(put({ options: { contentType: 'text/csv', filename: 'out.csv' } }));
  assert.equal(isBlobRef(stepsOf(named).a.output), true);
  assert.equal(stepsOf(named).a.output.$blob.filename, 'out.csv');
  assert.equal(stepsOf(named).a.output.$blob.contentType, 'text/csv');
  assert.equal(stepsOf(named).a.skippedWrite, true);
  const json = await simulateFlowDryRun(parseNode({ outputMode: 'json' }));
  assert.equal(stepsOf(json).a.output.outputMode, 'json');
  assert.equal(isBlobRef(stepsOf(json).a.output), false);
  const jsonGenerate = await simulateFlowDryRun(parseNode({ operation: 'csv_generate', outputMode: 'json' }));
  assert.equal(isBlobRef(stepsOf(jsonGenerate).a.output), false);
});

test('pattern messages name the field and anchor, agent and mcp_tool schemas are checked, and unchanged config flows pass', () => {
  const legacySchema = {
    type: 'object',
    properties: { code: { type: 'string', pattern: '\\d+' } },
    required: ['code'],
    additionalProperties: false,
  };
  const formFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'legacy-form-flow',
    title: 'Legacy form flow',
    tenant: { connectProfileSlug: 'shop_a' },
    trigger: { id: 'start', type: 'form', inputSchema: legacySchema },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  const mcpFlow = {
    ...formFlow,
    slug: 'legacy-mcp-flow',
    trigger: { id: 'start', type: 'mcp_tool', inputSchema: legacySchema },
  };
  const agentFlow = withNode({
    id: 'a',
    type: 'agent',
    instructions: 'Run agent.',
    allowedTools: ['t'],
    maxSteps: 3,
    timeoutMs: 1000,
    outputSchema: legacySchema,
  });
  const loopFlow = withNode({ ...agentLoop(llm()), outputSchema: legacySchema });
  const llmFlow = gateway({ responseSchema: legacySchema });

  for (const candidate of [formFlow, mcpFlow, agentFlow, loopFlow, llmFlow]) {
    const strictRes = validateFlowDefinition(candidate);
    assert.equal(strictRes.ok, false);
    const msg = strictRes.findings.map(f => f.message).join(' ');
    assert.match(msg, /`code`/);
    assert.match(msg, /must start with \^/);
    assert.match(msg, /\^\\d\+\$/);

    const legacyRes = validateFlowDefinition(candidate, { allowLegacyPatterns: true });
    assert.equal(legacyRes.ok, true, JSON.stringify(legacyRes.findings));
  }

  const budgetFlow = {
    ...formFlow,
    trigger: {
      id: 'start',
      type: 'form',
      inputSchema: {
        type: 'object',
        properties: { code: { type: 'string', pattern: `^${'a{0,2}'.repeat(14)}!$` } },
        additionalProperties: false,
      },
    },
  };
  const budgetRes = validateFlowDefinition(budgetFlow);
  assert.equal(budgetRes.ok, false);
  assert.match(budgetRes.findings.map(f => f.message).join(' '), /`code` has too many variable repeats/);

  const newValidFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'new-valid-flow',
    title: 'New valid flow',
    tenant: { connectProfileSlug: 'shop_a' },
    trigger: {
      id: 'start',
      type: 'form',
      inputSchema: { type: 'object', properties: { code: { type: 'string', pattern: '^\\d+$' } }, additionalProperties: false },
    },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  const planOk = planApply(
    { flows: [formFlow] },
    { schema: 'archway.flows.config.v1', schema_version: '1', resources: { flows: [formFlow, newValidFlow] } },
    { dryRun: true },
  );
  assert.equal(planOk.ok, true, JSON.stringify(planOk));

  const editedLegacy = { ...formFlow, title: 'Renamed legacy flow' };
  const planEdited = planApply(
    { flows: [formFlow] },
    { schema: 'archway.flows.config.v1', schema_version: '1', resources: { flows: [editedLegacy] } },
    { dryRun: true },
  );
  assert.equal(planEdited.ok, false);
  if (!planEdited.ok && 'findings' in planEdited) {
    assert.match(planEdited.findings.map(f => f.message).join(' '), /`code` must start with \^/);
  }
});
