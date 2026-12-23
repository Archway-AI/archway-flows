import assert from 'node:assert/strict';
import test from 'node:test';
import { scanRawSecrets } from '@archwayai/flows-config';
import {
  MAX_EXPANDED_PACK_NODES,
  OPENAPI_MAX_INPUT_BYTES,
  OpenApiPackError,
  computeToolDigest,
  generateConnectPackFromOpenApi,
  matchesJsonSchema,
  parseOpenApiDocument,
  toPinnedConnectToolDescriptors,
  validateJsonSchema,
  type OpenApiConnectorTool,
} from '../dist/index.js';

type Doc = Record<string, unknown>;

function baseSpec(paths: Doc, extra: Doc = {}): Doc {
  return { openapi: '3.0.3', info: { title: 'Acme Billing', version: '1.0.0' }, paths, ...extra };
}

const ok = (schema?: Doc): Doc => ({
  description: 'ok',
  ...(schema ? { content: { 'application/json': { schema } } } : {}),
});

function tool(tools: readonly OpenApiConnectorTool[], name: string): OpenApiConnectorTool {
  const found = tools.find(entry => entry.name === name);
  assert.ok(found, `expected tool ${name} in ${tools.map(entry => entry.name).join(', ')}`);
  return found;
}

function commerceSpec(): Doc {
  return baseSpec(
    {
      '/customers/{customerId}': {
        parameters: [{ $ref: '#/components/parameters/CustomerId' }],
        get: {
          operationId: 'getCustomer',
          summary: 'Get a customer',
          parameters: [
            { name: 'expand', in: 'query', schema: { type: 'array', items: { type: 'string' } } },
            { name: 'Authorization', in: 'header', schema: { type: 'string' } },
            { name: 'Cookie', in: 'header', schema: { type: 'string' } },
            { name: 'X-API-Key', in: 'header', schema: { type: 'string' } },
            { name: 'X-Request-Id', in: 'header', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: { '200': ok({ $ref: '#/components/schemas/Customer' }) },
        },
        put: {
          operationId: 'replaceCustomer',
          requestBody: { $ref: '#/components/requestBodies/CustomerBody' },
          responses: { '200': ok({ $ref: '#/components/schemas/Customer' }) },
        },
        patch: { operationId: 'updateCustomer', requestBody: { $ref: '#/components/requestBodies/CustomerBody' }, responses: { '200': ok({ $ref: '#/components/schemas/Customer' }) } },
        delete: { operationId: 'deleteCustomer', responses: { '204': { description: 'gone' } } },
        head: { operationId: 'customerExists', responses: { '200': { description: 'exists' } } },
        options: { operationId: 'customerOptions', responses: { '204': { description: 'ok' } } },
      },
      '/refunds': {
        post: {
          operationId: 'createRefund',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['amount'],
                  properties: { amount: { type: 'integer', minimum: 1 }, reason: { type: 'string', enum: ['duplicate', 'fraud'] } },
                },
              },
            },
          },
          responses: { '201': { $ref: '#/components/responses/RefundList' } },
        },
      },
      '/notes': {
        post: {
          operationId: 'createNote',
          requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { text: { type: 'string', maxLength: 500 } } } } } },
          responses: { '201': ok({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }) },
        },
      },
    },
    {
      servers: [{ url: 'https://api.acme.example/v1/' }],
      components: {
        securitySchemes: { acmeKey: { type: 'apiKey', in: 'header', name: 'X-Acme-Key' }, oauth: { type: 'oauth2', flows: {} } },
        parameters: { CustomerId: { name: 'customerId', in: 'path', required: true, schema: { type: 'string', maxLength: 64 } } },
        requestBodies: { CustomerBody: { required: true, content: { 'application/json; charset=utf-8': { schema: { $ref: '#/components/schemas/CustomerInput' } } } } },
        responses: { RefundList: { description: 'list', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Refund' } } } } } },
        schemas: {
          Customer: {
            type: 'object',
            required: ['id', 'email'],
            properties: {
              id: { type: 'string', readOnly: true },
              email: { type: 'string', format: 'email' },
              balance: { type: 'integer', minimum: 0 },
              created: { type: 'string', format: 'date-time' },
              metadata: { type: 'object', additionalProperties: { type: 'string' } },
            },
          },
          CustomerInput: { allOf: [{ $ref: '#/components/schemas/Customer' }, { type: 'object', properties: { note: { type: 'string', nullable: true } } }] },
          Refund: { type: 'object', properties: { id: { type: 'string' }, amount: { type: 'number', minimum: 0.5 } } },
        },
      },
    },
  );
}

test('generates a closed, typed, hash-pinned Connect pack from an OpenAPI 3.0 spec', () => {
  const { pack, report } = generateConnectPackFromOpenApi(commerceSpec());
  assert.equal(pack.schema, 'archway.connect.openapi-pack.v1');
  assert.equal(pack.slug, 'acme-billing');
  assert.equal(pack.authKind, 'oauth2');
  assert.equal(pack.baseUrl, 'https://api.acme.example/v1');
  assert.deepEqual(pack.tools.map(entry => entry.name), [...pack.tools.map(entry => entry.name)].sort());
  assert.deepEqual(pack.tools.map(entry => entry.name), [
    'acme_billing_create_note',
    'acme_billing_create_refund',
    'acme_billing_customer_exists',
    'acme_billing_customer_options',
    'acme_billing_delete_customer',
    'acme_billing_get_customer',
    'acme_billing_replace_customer',
    'acme_billing_update_customer',
  ]);
  for (const entry of pack.tools) {
    assert.match(entry.name, /^[a-z][a-z0-9_]{0,63}$/);
    assert.equal(validateJsonSchema(entry.inputSchema), true, entry.name);
    assert.equal(validateJsonSchema(entry.outputSchema), true, entry.name);
    assert.equal(entry.inputSchema.additionalProperties, false);
    assert.equal(entry.outputSchema.additionalProperties, false);
    assert.equal(entry.outputSchema.type, 'object');
    assert.equal(entry.schemaHash, computeToolDigest({ name: entry.name, description: entry.description, inputSchema: entry.inputSchema, outputSchema: entry.outputSchema, annotations: entry.annotations }));
  }
  assert.deepEqual(scanRawSecrets(pack), []);
  assert.equal(report.specVersion, '3.0.3');
  assert.equal(report.title, 'Acme Billing');
  assert.equal(report.totalOperations, 8);
  assert.equal(report.generatedTools, 8);
  assert.deepEqual(report.skippedOperations, []);
  assert.equal(report.packDigest, pack.packDigest);
  assert.match(report.packDigest, /^sha256:[0-9a-f]{64}$/);
});

test('converts parameters, bodies and responses into closed schemas with safe bounds', () => {
  const { pack, report } = generateConnectPackFromOpenApi(commerceSpec());
  const get = tool(pack.tools, 'acme_billing_get_customer');
  assert.deepEqual(get.inputSchema, {
    type: 'object',
    properties: {
      'X-Request-Id': { type: 'string', maxLength: 4096, format: 'uuid' },
      customerId: { type: 'string', maxLength: 64 },
      expand: { type: 'array', items: { type: 'string', maxLength: 4096 }, maxItems: 1000 },
    },
    required: ['X-Request-Id', 'customerId'],
    additionalProperties: false,
  });
  assert.deepEqual(get.http, {
    method: 'GET',
    path: '/customers/{customerId}',
    pathParams: ['customerId'],
    queryParams: ['expand'],
    headerParams: ['X-Request-Id'],
    parameters: [
      { name: 'customerId', in: 'path', style: 'simple', explode: false },
      { name: 'expand', in: 'query', style: 'form', explode: true },
      { name: 'X-Request-Id', in: 'header', style: 'simple', explode: false },
    ],
    body: 'none',
    authSchemes: [{ scheme: 'oauth', type: 'oauth2' }],
  });
  assert.equal(get.title, 'Get a customer');
  const output = get.outputSchema as { properties: Record<string, Record<string, unknown>>; required: string[] };
  assert.deepEqual(Object.keys(output.properties), ['balance', 'created', 'email', 'id', 'metadata']);
  assert.deepEqual(output.required, ['email', 'id']);
  assert.equal(output.properties.email!.format, undefined);
  assert.equal(output.properties.created!.format, 'date-time');
  assert.deepEqual(output.properties.metadata, { type: 'object', properties: {}, required: [], additionalProperties: false });
  assert.ok(report.warnings.some(warning => warning.includes('credential header "Authorization"')));
  assert.ok(report.warnings.some(warning => warning.includes('credential header "Cookie"')));
  assert.ok(report.warnings.some(warning => warning.includes('credential header "X-API-Key"')));
  assert.ok(report.warnings.some(warning => warning.includes('additionalProperties closed')));

  const replace = tool(pack.tools, 'acme_billing_replace_customer');
  const body = (replace.inputSchema.properties as Record<string, Record<string, unknown>>).body!;
  assert.deepEqual(Object.keys(body.properties as object), ['balance', 'created', 'email', 'metadata', 'note']);
  assert.deepEqual(body.required, ['email']);
  assert.deepEqual((body.properties as Record<string, unknown>).note, { type: ['string', 'null'], maxLength: 4096 });
  assert.deepEqual(replace.inputSchema.required, ['body', 'customerId']);
  assert.equal(replace.http.body, 'json');

  const refund = tool(pack.tools, 'acme_billing_create_refund');
  assert.deepEqual(refund.outputSchema, {
    type: 'object',
    properties: {
      data: {
        type: 'array',
        items: { type: 'object', properties: { amount: { type: 'number', minimum: 0 }, id: { type: 'string', maxLength: 4096 } }, required: [], additionalProperties: false },
        maxItems: 1000,
      },
    },
    required: ['data'],
    additionalProperties: false,
  });
  const note = tool(pack.tools, 'acme_billing_create_note');
  assert.deepEqual(note.inputSchema.required, []);
  assert.deepEqual(tool(pack.tools, 'acme_billing_delete_customer').outputSchema, {
    type: 'object',
    properties: { ok: { type: 'boolean' }, status: { type: 'integer' } },
    required: ['ok', 'status'],
    additionalProperties: false,
  });
});

test('derives MCP annotations, side effects and risk strictly from method and hints', () => {
  const { pack } = generateConnectPackFromOpenApi(commerceSpec());
  const expectations: Record<string, [string, string, string, boolean, boolean, boolean]> = {
    acme_billing_get_customer: ['query', 'none', 'low', true, false, true],
    acme_billing_customer_exists: ['query', 'none', 'low', true, false, true],
    acme_billing_customer_options: ['query', 'none', 'low', true, false, true],
    acme_billing_replace_customer: ['action', 'idempotent', 'standard', false, false, true],
    acme_billing_delete_customer: ['action', 'idempotent', 'high', false, true, true],
    acme_billing_update_customer: ['action', 'non_idempotent', 'standard', false, false, false],
    acme_billing_create_note: ['action', 'non_idempotent', 'standard', false, false, false],
    acme_billing_create_refund: ['action', 'non_idempotent', 'high', false, true, false],
  };
  for (const [name, [kind, sideEffects, risk, readOnly, destructive, idempotent]] of Object.entries(expectations)) {
    const entry = tool(pack.tools, name);
    assert.equal(entry.kind, kind, name);
    assert.equal(entry.sideEffects, sideEffects, name);
    assert.equal(entry.defaultRisk, risk, name);
    assert.deepEqual(entry.annotations, { readOnlyHint: readOnly, destructiveHint: destructive, idempotentHint: idempotent, openWorldHint: true }, name);
  }
  const hinted = generateConnectPackFromOpenApi(baseSpec({
    '/payouts': { post: { responses: { '200': ok() } } },
    '/subscriptions/{id}/cancel': { patch: { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': ok() } } },
    '/tokens/revoke': { post: { operationId: 'revokeToken', responses: { '200': ok() } } },
  }));
  for (const entry of hinted.pack.tools) {
    assert.equal(entry.defaultRisk, 'high', entry.name);
    assert.equal(entry.annotations.destructiveHint, true, entry.name);
  }
});

test('is deterministic across runs, key order and JSON versus YAML input', () => {
  const first = generateConnectPackFromOpenApi(commerceSpec());
  const second = generateConnectPackFromOpenApi(JSON.parse(JSON.stringify(commerceSpec())));
  assert.deepEqual(first, second);
  const reverse = (value: unknown): unknown => Array.isArray(value)
    ? value.map(reverse)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverse(v)]))
      : value;
  const reordered = generateConnectPackFromOpenApi(reverse(commerceSpec()));
  assert.equal(reordered.pack.packDigest, first.pack.packDigest);
  assert.equal(JSON.stringify(reordered.pack.tools), JSON.stringify(first.pack.tools));

  const yaml = [
    'openapi: 3.0.3',
    'info:',
    '  title: Acme Billing',
    '  version: "1.0.0"',
    'paths:',
    '  /refunds:',
    '    post:',
    '      operationId: createRefund',
    '      requestBody:',
    '        required: true',
    '        content:',
    '          application/json:',
    '            schema:',
    '              type: object',
    '              required: [amount]',
    '              properties:',
    '                amount: { type: integer, minimum: 1 }',
    '      responses:',
    "        '201':",
    '          description: created',
  ].join('\n');
  const json = {
    openapi: '3.0.3',
    info: { title: 'Acme Billing', version: '1.0.0' },
    paths: { '/refunds': { post: { operationId: 'createRefund', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['amount'], properties: { amount: { type: 'integer', minimum: 1 } } } } } }, responses: { '201': { description: 'created' } } } } },
  };
  assert.deepEqual(parseOpenApiDocument(yaml), json);
  assert.deepEqual(generateConnectPackFromOpenApi(parseOpenApiDocument(yaml)), generateConnectPackFromOpenApi(parseOpenApiDocument(JSON.stringify(json))));
});

test('strict YAML parser supports mappings, sequences, scalars, quotes, flow collections and block scalars', () => {
  const yaml = [
    '---',
    '# leading comment',
    'plain: hello world  # trailing comment',
    'url: https://example.com/a#frag',
    "single: 'it''s # not a comment'",
    'double: "tab\\tnew\\nline \\u00e9 \\"q\\""',
    'apostrophe: Don\'t stop',
    'nulls: [~, null, ]'.replace(', ]', ']'),
    'empty:',
    'bools: [true, False, TRUE]',
    'numbers: [0, -12, +7, 1.5, 2e3, 0123, .inf]',
    'version: 3.0.3',
    'flow: {a: 1, "b c": [x, y], d: {e: null}}',
    'multi: [',
    '  one,',
    '  two',
    ']',
    'list:',
    '- a',
    '- key: v',
    '  other: w',
    '- - nested',
    '  - deeper',
    '-',
    '  inner: 1',
    'literal: |',
    '  line one',
    '    indented',
    '',
    '  line three',
    'folded: >-',
    '  folded',
    '  text',
    '',
    '  para',
    'keep: |+',
    '  kept',
    '',
    'after: done',
    '...',
  ].join('\n');
  assert.deepEqual(parseOpenApiDocument(yaml), {
    plain: 'hello world',
    url: 'https://example.com/a#frag',
    single: "it's # not a comment",
    double: 'tab\tnew\nline é "q"',
    apostrophe: "Don't stop",
    nulls: [null, null],
    empty: null,
    bools: [true, false, true],
    numbers: [0, -12, 7, 1.5, 2000, '0123', '.inf'],
    version: '3.0.3',
    flow: { a: 1, 'b c': ['x', 'y'], d: { e: null } },
    multi: ['one', 'two'],
    list: ['a', { key: 'v', other: 'w' }, ['nested', 'deeper'], { inner: 1 }],
    literal: 'line one\n  indented\n\nline three\n',
    folded: 'folded text\npara',
    keep: 'kept\n\n',
    after: 'done',
  });
});

test('strict YAML parser rejects unsupported or malformed YAML with clear errors', () => {
  const cases: Array<[string, RegExp]> = [
    ['base: &anchor value', /anchors and aliases are not supported/],
    ['a: 1\nb: *anchor', /anchors and aliases are not supported/],
    ['a:\n  <<: {b: 1}', /merge keys are not supported/],
    ['a: !!str value', /tags are not supported/],
    ['a:\n\tb: 1', /tabs are not allowed/],
    ['a: 1\na: 2', /duplicate key "a"/],
    ['a: 1\n---\nb: 2', /multiple documents are not supported/],
    ['a: "unterminated', /unterminated quoted scalar/],
    ['a: 1\n   b: 2', /unexpected indentation/],
    ['a: b: c', /unexpected ":" in plain scalar/],
    ['__proto__:\n  polluted: true', /forbidden key "__proto__"/],
    ['a: {constructor: 1}', /forbidden key "constructor"/],
    ['%YAML 1.2\n---\na: 1', /directives are not supported/],
    ['a: [1, 2', /unterminated flow collection/],
    ['a: {b 1}', /expected ":" in flow mapping/],
    ['? complex\n: value', /complex mapping keys are not supported/],
    ['a: |2\n  text', /indentation indicators are not supported/],
    ['just a scalar', /expected a "key: value" mapping entry/],
    ['a: "bad \\q escape"', /invalid escape/],
  ];
  for (const [text, pattern] of cases) {
    assert.throws(() => parseOpenApiDocument(text), (error: unknown) => error instanceof OpenApiPackError && /Invalid YAML at line \d+|Forbidden/.test(error.message) && pattern.test(error.message), text);
  }
  assert.throws(() => parseOpenApiDocument(`${'['.repeat(200)}${']'.repeat(200)}`), /structural depth limit/);
  assert.throws(() => parseOpenApiDocument(`x: ${'['.repeat(100)}${']'.repeat(100)}`), /depth limit/);
  assert.throws(() => parseOpenApiDocument(''), /empty/);
  assert.throws(() => parseOpenApiDocument('{"openapi": '), /Invalid JSON/);
});

test('rejects prototype pollution keys, oversized input and raw secrets', () => {
  assert.throws(() => parseOpenApiDocument('{"openapi":"3.0.3","__proto__":{"polluted":true}}'), /Forbidden property name "__proto__"/);
  assert.throws(() => parseOpenApiDocument('{"openapi":"3.0.3","info":{"prototype":1}}'), /Forbidden property name "prototype"/);
  const polluted = JSON.parse('{"openapi":"3.0.3","info":{"title":"x"},"paths":{},"components":{"schemas":{"constructor":{}}}}') as unknown;
  assert.throws(() => generateConnectPackFromOpenApi(polluted), /Forbidden property name "constructor"/);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  assert.throws(() => parseOpenApiDocument(`a: ${'x'.repeat(OPENAPI_MAX_INPUT_BYTES)}`), /exceeds 2097152 bytes/);
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec({}, { 'x-blob': 'x'.repeat(OPENAPI_MAX_INPUT_BYTES) })), /exceeds 2097152 bytes/);

  const stripeKey = ['sk', 'live', '123456789012345678901234'].join('_');
  const leaky = baseSpec({ '/a': { get: { description: `Use key ${stripeKey}`, responses: { '200': ok() } } } });
  assert.throws(() => generateConnectPackFromOpenApi(leaky), (error: unknown) => error instanceof OpenApiPackError && /Raw credential is forbidden/.test(error.message) && !error.message.includes(stripeKey));
  const githubToken = ['ghp', 'abcdefghijklmnopqrstuvwxyz012345'].join('_');
  const yamlLeak = `openapi: 3.1.0\ninfo:\n  title: Leak\n  version: "1"\npaths:\n  /a:\n    get:\n      parameters:\n        - name: q\n          in: query\n          schema:\n            type: string\n            default: ${githubToken}\n      responses:\n        '200':\n          description: ok\n`;
  assert.throws(() => generateConnectPackFromOpenApi(parseOpenApiDocument(yamlLeak)), /Raw credential is forbidden/);
  const credentialUrl = ['https://', 'user', ':', 'hunter2', '@api.example.com'].join('');
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec({ '/a': { get: { responses: { '200': ok() } } } }, { servers: [{ url: credentialUrl }] })), /Raw credential is forbidden/);
});

test('resolves local refs with cycle and depth guards and rejects external refs', () => {
  for (const ref of ['https://evil.example/schema.json', 'other.yaml#/components/schemas/X', '//evil.example/x', 'file:///etc/passwd']) {
    const spec = baseSpec({ '/a': { get: { responses: { '200': ok({ $ref: ref }) } } } });
    assert.throws(() => generateConnectPackFromOpenApi(spec), /External or remote \$ref is not allowed/, ref);
  }
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec({ '/a': { get: { responses: { '200': ok({ $ref: 7 }) } } } })), /\$ref must be a string/);

  let deep: Doc = { type: 'string' };
  for (let i = 0; i < 14; i++) deep = { type: 'object', properties: { child: deep } };
  const spec = baseSpec(
    {
      '/tree': { post: { operationId: 'createTree', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } } }, responses: { '200': ok() } } },
      '/deep': { post: { operationId: 'createDeep', requestBody: { required: true, content: { 'application/json': { schema: deep } } }, responses: { '200': ok() } } },
      '/missing': { post: { operationId: 'createMissing', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Nope' } } } }, responses: { '200': ok() } } },
      '/loop': { get: { operationId: 'getLoop', parameters: [{ $ref: '#/components/parameters/A' }], responses: { '200': ok() } } },
      '/tree-out': { get: { operationId: 'getTree', responses: { '200': ok({ $ref: '#/components/schemas/Node' }) } } },
      '/ok': { get: { operationId: 'getOk', responses: { '200': ok() } } },
    },
    {
      components: {
        parameters: { A: { $ref: '#/components/parameters/B' }, B: { $ref: '#/components/parameters/A' } },
        schemas: { Node: { type: 'object', properties: { children: { type: 'array', items: { $ref: '#/components/schemas/Node' } } } } },
      },
    },
  );
  const { pack, report } = generateConnectPackFromOpenApi(spec);
  assert.deepEqual(pack.tools.map(entry => entry.name), ['acme_billing_get_ok']);
  const reasons = Object.fromEntries(report.skippedOperations.map(entry => [entry.operationId, entry.reason]));
  assert.match(reasons.createTree!, /recursive \$ref cycle through #\/components\/schemas\/Node/);
  assert.match(reasons.createDeep!, /exceeds depth 12/);
  assert.match(reasons.createMissing!, /Unresolved \$ref #\/components\/schemas\/Nope/);
  assert.match(reasons.getLoop!, /Recursive \$ref cycle/);
  assert.match(reasons.getTree!, /GET \/tree-out response 200\.children\[\]: recursive \$ref cycle through #\/components\/schemas\/Node/);
  assert.ok(!report.warnings.some(warning => warning.includes('fell back')));
  assert.equal(report.totalOperations, 6);
  assert.equal(report.generatedTools, 1);
});

test('skips unsupported operations with reasons and rejects unsafe input patterns', () => {
  const spec = baseSpec({
    '/unsafe': { get: { operationId: 'unsafePattern', parameters: [{ name: 'q', in: 'query', schema: { type: 'string', pattern: '^(a+)+$' } }], responses: { '200': ok() } } },
    '/unsafe-out': { get: { operationId: 'unsafeOut', responses: { '200': ok({ type: 'object', properties: { code: { type: 'string', pattern: '(x+x+)+y' } } }) } } },
    '/upload': { post: { operationId: 'upload', requestBody: { required: true, content: { 'multipart/form-data': { schema: { type: 'object' } } } }, responses: { '200': ok() } } },
    '/optional-upload': { post: { operationId: 'optionalUpload', requestBody: { content: { 'text/plain': { schema: { type: 'string' } } } }, responses: { '200': ok() } } },
    '/cookie': { get: { operationId: 'cookieOp', parameters: [{ name: 'session', in: 'cookie', required: true, schema: { type: 'string' } }], responses: { '200': ok() } } },
    '/old': { get: { operationId: 'oldOp', deprecated: true, responses: { '200': ok() } } },
    '/trace': { trace: { operationId: 'traceOp', responses: { '200': ok() } } },
    '/items/{id}': { get: { operationId: 'undeclared', responses: { '200': ok() } } },
    '/neg': { post: { operationId: 'negOp', requestBody: { required: true, content: { 'application/json': { schema: { not: { type: 'string' } } } } }, responses: { '200': ok() } } },
    '/dupe': { get: { operationId: 'dupe', parameters: [{ name: 'id', in: 'query', schema: { type: 'string' } }, { name: 'id', in: 'header', schema: { type: 'string' } }], responses: { '200': ok() } } },
    '/mixed': { post: { operationId: 'mixed', requestBody: { required: true, content: { 'application/json': { schema: { oneOf: [{ type: 'string' }, { type: 'object' }] } } } }, responses: { '200': ok() } } },
    '/ref-item': { $ref: '#/components/pathItems/X' },
  });
  const { pack, report } = generateConnectPackFromOpenApi(spec);
  assert.deepEqual(pack.tools.map(entry => entry.name), ['acme_billing_optional_upload', 'acme_billing_unsafe_out']);
  const reasons = Object.fromEntries(report.skippedOperations.map(entry => [entry.operationId ?? `${entry.method} ${entry.path}`, entry.reason]));
  assert.match(reasons.unsafePattern!, /unsafe or invalid regex pattern/);
  assert.match(reasons.upload!, /request body media type \(multipart\/form-data\) is not supported/);
  assert.match(reasons.cookieOp!, /cookie parameter "session" is not supported/);
  assert.equal(reasons.oldOp, 'operation is deprecated');
  assert.equal(reasons.traceOp, 'TRACE operations are not supported');
  assert.match(reasons.undeclared!, /path parameter "id" is not declared/);
  assert.match(reasons.negOp!, /"not" schemas are not supported/);
  assert.match(reasons.dupe!, /used in multiple locations/);
  assert.match(reasons.mixed!, /mixing objects with other types/);
  assert.equal(reasons['* /ref-item'], 'path item $ref is not supported');
  const unsafeOut = tool(pack.tools, 'acme_billing_unsafe_out');
  assert.deepEqual((unsafeOut.outputSchema.properties as Record<string, unknown>).code, { type: 'string', maxLength: 4096 });
  assert.ok(report.warnings.some(warning => warning.includes('unsafe or invalid regex pattern dropped')));
  assert.ok(report.warnings.some(warning => warning.includes('optional non-JSON request body ignored')));
  assert.equal(report.totalOperations, 11);
});

test('normalizes tool names deterministically with collision-safe suffixes', () => {
  const longId = `fetch${'VeryLongResourceName'.repeat(5)}`;
  const spec = baseSpec({
    '/a': { get: { operationId: 'listHTTPRoutes', responses: { '200': ok() } }, post: { operationId: 'list-http-routes', responses: { '200': ok() } } },
    '/b': { get: { operationId: 'list_http_routes', responses: { '200': ok() } } },
    '/v1/users/{userId}/api-keys': { get: { parameters: [{ name: 'userId', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': ok() } } },
    '/long': { get: { operationId: longId, responses: { '200': ok() } } },
    '/unicode': { get: { operationId: 'ünïcødé', responses: { '200': ok() } } },
  });
  const { pack, report } = generateConnectPackFromOpenApi(spec, { prefix: 'acme' });
  const names = pack.tools.map(entry => entry.name);
  assert.deepEqual(names, [...names].sort());
  assert.ok(names.includes('acme_list_http_routes'));
  assert.ok(names.includes('acme_list_http_routes_2'));
  assert.ok(names.includes('acme_list_http_routes_3'));
  assert.ok(names.includes('acme_get_v1_users_user_id_api_keys'));
  assert.equal(tool(pack.tools, 'acme_list_http_routes').http.method, 'GET');
  assert.equal(tool(pack.tools, 'acme_list_http_routes_2').http.method, 'POST');
  assert.equal(tool(pack.tools, 'acme_list_http_routes_3').http.path, '/b');
  const long = pack.tools.find(entry => entry.operationId === longId)!;
  assert.ok(long.name.length <= 64);
  assert.match(long.name, /^acme_fetch_very_long_resource_name[a-z_]*_[0-9a-f]{8}$/);
  assert.equal(pack.tools.find(entry => entry.operationId === 'ünïcødé')!.name, 'acme_n_c_d');
  assert.ok(report.warnings.some(warning => warning.includes('tool name collision')));
  for (const name of names) assert.match(name, /^[a-z][a-z0-9_]{0,63}$/);
});

test('handles OpenAPI 3.1 type arrays, composition and numeric bounds', () => {
  const spec = {
    openapi: '3.1.0',
    info: { title: 'Ledger API', version: '2' },
    paths: {
      '/entries': {
        post: {
          operationId: 'createEntry',
          requestBody: {
            required: true,
            content: {
              'application/vnd.ledger+json': {
                schema: {
                  type: 'object',
                  required: ['amount', 'kind'],
                  properties: {
                    amount: { type: 'integer', exclusiveMinimum: 0, maximum: 1000.5 },
                    kind: { enum: ['debit', 'credit'] },
                    memo: { type: ['string', 'null'], maxLength: 140 },
                    ref: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                    code: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
                    loose: {},
                    count: { type: 'integer', default: 3, enum: [1, 2, 3] },
                    level: { type: 'integer', enum: [1, 'x', 2] },
                  },
                },
              },
            },
          },
          responses: { '2XX': ok({ type: 'string' }) },
        },
      },
    },
  };
  const { pack, report } = generateConnectPackFromOpenApi(spec);
  assert.equal(report.specVersion, '3.1.0');
  const entry = tool(pack.tools, 'ledger_api_create_entry');
  const props = ((entry.inputSchema.properties as Record<string, Doc>).body!.properties) as Record<string, Doc>;
  assert.deepEqual(props.amount, { type: 'integer', minimum: 1, maximum: 1000 });
  assert.deepEqual(props.kind, { type: 'string', maxLength: 4096, enum: ['debit', 'credit'] });
  assert.deepEqual(props.memo, { type: ['string', 'null'], maxLength: 140 });
  assert.deepEqual(props.ref, { type: ['string', 'null'], maxLength: 4096 });
  assert.deepEqual(props.code, { type: ['string', 'integer'], maxLength: 4096 });
  assert.deepEqual(props.loose, { type: ['string', 'number', 'boolean', 'null'], maxLength: 4096 });
  assert.deepEqual(props.count, { type: 'integer', enum: [1, 2, 3], default: 3 });
  assert.deepEqual(props.level, { type: 'integer', enum: [1, 2] });
  assert.deepEqual(entry.outputSchema, { type: 'object', properties: { data: { type: 'string', maxLength: 4096 } }, required: ['data'], additionalProperties: false });
  assert.ok(report.warnings.some(warning => warning.includes('untyped schema')));
  assert.ok(report.warnings.some(warning => warning.includes('enum values incompatible')));
});

test('infers auth kind and base URL, honors overrides and validates options', () => {
  const paths = { '/a': { get: { responses: { '200': ok() } } } };
  const keyOnly = generateConnectPackFromOpenApi(baseSpec(paths, { components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } } }));
  assert.equal(keyOnly.report.authKind, 'api_key');
  const none = generateConnectPackFromOpenApi(baseSpec(paths));
  assert.equal(none.report.authKind, 'api_key');
  assert.ok(none.report.warnings.some(warning => warning.includes('no supported security scheme')));
  const override = generateConnectPackFromOpenApi(baseSpec(paths, { components: { securitySchemes: { o: { type: 'oauth2', flows: {} } } } }), { authKind: 'signed_webhook', slug: 'custom-slug' });
  assert.equal(override.pack.authKind, 'signed_webhook');
  assert.equal(override.pack.slug, 'custom-slug');
  assert.equal(override.pack.tools[0]!.name, 'custom_slug_get_a');
  assert.notEqual(override.pack.packDigest, none.pack.packDigest);

  const templated = generateConnectPackFromOpenApi(baseSpec(paths, { servers: [{ url: 'https://{region}.api.example.com/{version}', variables: { region: { default: 'eu' }, version: { default: 'v2' } } }] }));
  assert.equal(templated.report.baseUrl, 'https://eu.api.example.com/v2');
  for (const url of ['ftp://files.example.com', '/relative', 'https://{tenant}.example.com', 'https://api.example.com/?debug=1']) {
    const result = generateConnectPackFromOpenApi(baseSpec(paths, { servers: [{ url }] }));
    assert.equal(result.report.baseUrl, undefined, url);
    assert.equal(result.pack.baseUrl, undefined, url);
    assert.ok(result.report.warnings.some(warning => warning.includes('baseUrl omitted')), url);
  }

  const query = generateConnectPackFromOpenApi(baseSpec({ '/a': { get: { parameters: [{ name: 'api_key', in: 'query', schema: { type: 'string' } }, { name: 'page', in: 'query', schema: { type: 'integer' } }], responses: { '200': ok() } } } }, { components: { securitySchemes: { k: { type: 'apiKey', in: 'query', name: 'api_key' } } } }));
  assert.deepEqual(Object.keys(query.pack.tools[0]!.inputSchema.properties as object), ['page']);

  assert.throws(() => generateConnectPackFromOpenApi(baseSpec(paths), { slug: 'Bad Slug' }), /slug must match/);
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec(paths), { prefix: '9bad' }), /prefix must match/);
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec(paths), { authKind: 'basic' as never }), /authKind must be one of/);
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec(paths), { maxTools: 0 }), /maxTools must be an integer between 1 and 200/);
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec(paths), { maxTools: 201 }), /maxTools must be an integer between 1 and 200/);
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec(paths), { extra: true } as never), /Unknown option "extra"/);
});

test('bounds operation counts and rejects unsupported documents', () => {
  const many: Doc = {};
  for (let i = 0; i < 201; i++) many[`/r${String(i).padStart(3, '0')}`] = { get: { responses: { '200': ok() } } };
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec(many)), /declares 201 operations; the maximum is 200/);
  const three = { '/a': { get: { responses: { '200': ok() } } }, '/b': { get: { responses: { '200': ok() } } }, '/c': { get: { responses: { '200': ok() } } } };
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec(three), { maxTools: 2 }), /produces 3 tools; the limit is 2/);
  assert.equal(generateConnectPackFromOpenApi(baseSpec(three), { maxTools: 3 }).report.generatedTools, 3);

  assert.throws(() => generateConnectPackFromOpenApi({ swagger: '2.0', info: { title: 'x' }, paths: {} }), /Unsupported OpenAPI version/);
  assert.throws(() => generateConnectPackFromOpenApi({ openapi: 3.1, info: { title: 'x' }, paths: {} }), /Unsupported OpenAPI version/);
  assert.throws(() => generateConnectPackFromOpenApi({ openapi: '3.2.0', info: { title: 'x' }, paths: {} }), /Unsupported OpenAPI version/);
  assert.throws(() => generateConnectPackFromOpenApi({ openapi: '3.0.0', paths: {} }), /info\.title is required/);
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec({})), /declares no operations/);
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec({ '/a': { trace: { responses: {} } } })), /No operations could be converted \(1 skipped: TRACE \/a: TRACE operations are not supported\)/);
  assert.throws(() => generateConnectPackFromOpenApi(['not', 'an', 'object']), /must be an object/);
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec({ '/a': 'nope' })), /paths\["\/a"\] must be an object/);
});

test('exports pinned Connect tool descriptors whose digests verify', () => {
  const { pack } = generateConnectPackFromOpenApi(commerceSpec());
  const descriptors = toPinnedConnectToolDescriptors(pack);
  assert.equal(descriptors.length, pack.tools.length);
  for (const [index, descriptor] of descriptors.entries()) {
    const source = pack.tools[index]!;
    assert.deepEqual(Object.keys(descriptor).sort(), ['annotations', 'description', 'inputSchema', 'name', 'outputSchema', 'schemaHash', 'title']);
    assert.equal(descriptor.name, source.name);
    assert.equal(computeToolDigest(descriptor), descriptor.schemaHash);
    assert.notEqual(descriptor.inputSchema, source.inputSchema);
    assert.deepEqual(descriptor.inputSchema, source.inputSchema);
  }
});

function bodySchema(entry: OpenApiConnectorTool): Doc {
  return (entry.inputSchema.properties as Record<string, Doc>).body!;
}

function bodyProps(entry: OpenApiConnectorTool): Record<string, Doc> {
  return bodySchema(entry).properties as Record<string, Doc>;
}

function postBody(schema: Doc, components: Doc = {}, openapi = '3.1.0'): OpenApiConnectorTool {
  const spec = {
    openapi,
    info: { title: 'Shapes', version: '1' },
    paths: { '/shapes': { post: { operationId: 'createShape', requestBody: { required: true, content: { 'application/json': { schema } } }, responses: { '200': ok() } } } },
    components: { schemas: components },
  };
  return tool(generateConnectPackFromOpenApi(spec).pack.tools, 'shapes_create_shape');
}

test('merges OpenAPI 3.1 $ref targets with sibling constraints', () => {
  const components = {
    Amount: { type: 'integer', minimum: 0, maximum: 1000 },
    Name: { type: 'string', maxLength: 64 },
    Base: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  };
  const entry = postBody({
    type: 'object',
    properties: {
      capped: { $ref: '#/components/schemas/Amount', maximum: 10 },
      code: { $ref: '#/components/schemas/Name', minLength: 2, maxLength: 4, pattern: '^[A-Z]+$' },
      status: { $ref: '#/components/schemas/Name', enum: ['on', 'off'] },
      fixed: { $ref: '#/components/schemas/Name', const: 'v1' },
      maybe: { $ref: '#/components/schemas/Name', nullable: true },
      extended: { $ref: '#/components/schemas/Base', properties: { extra: { type: 'integer' } }, required: ['extra'] },
    },
  }, components);
  const props = bodyProps(entry);
  assert.deepEqual(props.capped, { type: 'integer', minimum: 0, maximum: 10 });
  assert.ok(matchesJsonSchema(5, props.capped!));
  assert.equal(matchesJsonSchema(11, props.capped!), false);
  assert.ok(matchesJsonSchema('AB', props.code!));
  assert.equal(matchesJsonSchema('A', props.code!), false);
  assert.equal(matchesJsonSchema('ABCDE', props.code!), false);
  assert.equal(matchesJsonSchema('ab', props.code!), false);
  assert.ok(matchesJsonSchema('on', props.status!));
  assert.equal(matchesJsonSchema('maybe', props.status!), false);
  assert.ok(matchesJsonSchema('v1', props.fixed!));
  assert.equal(matchesJsonSchema('v2', props.fixed!), false);
  assert.ok(matchesJsonSchema(null, props.maybe!));
  assert.deepEqual(props.extended!.required, ['extra', 'id']);
  assert.ok(matchesJsonSchema({ id: 'a', extra: 1 }, props.extended!));
  assert.equal(matchesJsonSchema({ id: 'a' }, props.extended!), false);
  assert.ok(validateJsonSchema(entry.inputSchema));
});

test('resolves allOf required fields against the fully merged property map', () => {
  const entry = postBody({
    allOf: [
      { $ref: '#/components/schemas/Base' },
      { type: 'object', properties: { name: { type: 'string' } } },
      { required: ['name'] },
    ],
  }, { Base: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } });
  const body = bodySchema(entry);
  assert.deepEqual(body.required, ['id', 'name']);
  assert.ok(matchesJsonSchema({ id: 'a', name: 'b' }, body));
  assert.equal(matchesJsonSchema({ id: 'a' }, body), false);
  assert.equal(matchesJsonSchema({ name: 'b' }, body), false);
  assert.ok(validateJsonSchema(entry.inputSchema));
});

function roundTrip(schema: Doc, components: Doc = {}): { input?: OpenApiConnectorTool; output?: OpenApiConnectorTool; reasons: Record<string, string>; warnings: readonly string[] } {
  const spec = {
    openapi: '3.1.0',
    info: { title: 'Shapes', version: '1' },
    paths: {
      '/in': { post: { operationId: 'sendShape', requestBody: { required: true, content: { 'application/json': { schema } } }, responses: { '204': { description: 'done' } } } },
      '/out': { get: { operationId: 'readShape', responses: { '200': ok(schema) } } },
      '/ping': { get: { operationId: 'ping', responses: { '204': { description: 'pong' } } } },
    },
    components: { schemas: components },
  };
  const { pack, report } = generateConnectPackFromOpenApi(spec);
  return {
    input: pack.tools.find(entry => entry.operationId === 'sendShape'),
    output: pack.tools.find(entry => entry.operationId === 'readShape'),
    reasons: Object.fromEntries(report.skippedOperations.map(entry => [entry.operationId ?? entry.path, entry.reason])),
    warnings: report.warnings,
  };
}

test('skips multi-variant object oneOf inputs and unions every variant in outputs', () => {
  const discriminated = {
    oneOf: [
      { type: 'object', properties: { kind: { const: 'A' }, a: { type: 'string' } }, required: ['kind', 'a'] },
      { type: 'object', properties: { kind: { const: 'B' }, b: { type: 'string' } }, required: ['kind', 'b'] },
    ],
  };
  const result = roundTrip(discriminated);
  assert.equal(result.input, undefined);
  assert.match(result.reasons.sendShape!, /oneOf with multiple object or array variants cannot be represented/);
  const output = result.output!.outputSchema;
  assert.ok(validateJsonSchema(output));
  assert.ok(matchesJsonSchema({ kind: 'A', a: 'x' }, output));
  assert.ok(matchesJsonSchema({ kind: 'B', b: 'y' }, output));
  assert.equal(matchesJsonSchema({ kind: 'C' }, output), false);
  assert.equal(matchesJsonSchema({ kind: 'A', a: 'x', extra: 1 }, output), false);

  const sibling = roundTrip({
    type: 'object',
    properties: { kind: { type: 'string' } },
    required: ['kind'],
    oneOf: [
      { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
      { type: 'object', properties: { b: { type: 'integer', minimum: 1 } }, required: ['b'] },
    ],
  });
  assert.equal(sibling.input, undefined);
  const siblingOutput = sibling.output!.outputSchema;
  assert.deepEqual(Object.keys(siblingOutput.properties as object), ['a', 'b', 'kind']);
  assert.deepEqual(siblingOutput.required, ['kind']);
  assert.ok(matchesJsonSchema({ kind: 'k', a: 'x' }, siblingOutput));
  assert.ok(matchesJsonSchema({ kind: 'k', b: 2 }, siblingOutput));
  assert.equal(matchesJsonSchema({ a: 'x' }, siblingOutput), false);

  const overlapping = roundTrip({
    anyOf: [
      { type: 'object', properties: { v: { type: 'string', enum: ['x'] } }, required: ['v'] },
      { type: 'object', properties: { v: { type: 'integer', minimum: 5, maximum: 9 } }, required: ['v'] },
      { type: 'object', properties: { v: { type: 'integer', minimum: 1, maximum: 3 } }, required: ['v'] },
    ],
  });
  assert.equal(overlapping.input, undefined);
  const overlappingOutput = overlapping.output!.outputSchema;
  for (const v of ['x', 1, 3, 5, 9]) assert.ok(matchesJsonSchema({ v }, overlappingOutput), String(v));
  assert.equal(matchesJsonSchema({ v: 10 }, overlappingOutput), false);
});

test('allows scalar input unions only when the flat schema is exact', () => {
  const props = (schema: Doc): Doc => bodyProps(postBody({ type: 'object', properties: { v: schema } })).v!;
  assert.deepEqual(props({ oneOf: [{ type: 'string', minLength: 2 }, { type: 'integer', minimum: 1 }, { type: 'boolean' }, { type: 'null' }] }), { type: ['string', 'integer', 'boolean', 'null'], minLength: 2, maxLength: 4096, minimum: 1 });
  const enums = props({ anyOf: [{ enum: ['a', 'b'] }, { const: 'c' }, { type: 'null' }] });
  assert.deepEqual(enums.enum, ['a', 'b', 'c', null]);
  assert.ok(matchesJsonSchema(null, enums));
  assert.equal(matchesJsonSchema('d', enums), false);
  assert.deepEqual(props({ oneOf: [{ enum: ['a', 'b'] }, { enum: ['b', 'c'] }] }).enum, ['a', 'c']);
  for (const schema of [
    { anyOf: [{ type: 'string', maxLength: 3 }, { type: 'string', pattern: '^x' }] },
    { oneOf: [{ type: 'integer', maximum: 3 }, { type: 'number', minimum: 10 }] },
    { anyOf: [{ type: 'string', enum: ['a'] }, { type: 'integer' }] },
    { oneOf: [{ type: ['string', 'null'] }, { type: 'null' }] },
  ]) {
    const result = roundTrip(schema);
    assert.equal(result.input, undefined, JSON.stringify(schema));
    assert.ok(result.output, JSON.stringify(schema));
  }
});

test('nullable enum and const schemas accept null', () => {
  const entry = postBody({
    type: 'object',
    properties: {
      tone: { oneOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'null' }] },
      pinned: { anyOf: [{ const: 'x' }, { type: 'null' }] },
      legacy: { type: 'string', const: 'y', nullable: true },
    },
  });
  const props = bodyProps(entry);
  assert.deepEqual(props.tone, { type: ['string', 'null'], maxLength: 4096, enum: ['a', 'b', null] });
  assert.deepEqual(props.pinned, { type: ['string', 'null'], maxLength: 4096, enum: ['x', null] });
  assert.deepEqual(props.legacy, { type: ['string', 'null'], maxLength: 4096, enum: ['y', null] });
  for (const [name, accepted, rejected] of [['tone', 'a', 'c'], ['pinned', 'x', 'y'], ['legacy', 'y', 'z']] as const) {
    assert.ok(matchesJsonSchema(null, props[name]!), name);
    assert.ok(matchesJsonSchema(accepted, props[name]!), name);
    assert.equal(matchesJsonSchema(rejected, props[name]!), false, name);
  }
  assert.ok(validateJsonSchema(entry.inputSchema));
});

test('resolves operation and path server overrides into validated per-tool base URLs', () => {
  const get = (operationId: string, extra: Doc = {}): Doc => ({ get: { operationId, responses: { '200': ok() } }, ...extra });
  const spec = baseSpec({
    '/plain': get('plain'),
    '/files': get('files', { servers: [{ url: 'https://files.example.com/v2/' }] }),
    '/upload': { get: { operationId: 'upload', servers: [{ url: '/upload' }], responses: { '200': ok() } } },
    '/both': { servers: [{ url: 'https://path.example.com' }], get: { operationId: 'both', servers: [{ url: 'https://{region}.op.example.com', variables: { region: { default: 'eu' } } }], responses: { '200': ok() } } },
    '/script': { get: { operationId: 'script', servers: [{ url: 'javascript:alert(1)' }], responses: { '200': ok() } } },
    '/ftp': get('ftp', { servers: [{ url: 'ftp://files.example.com' }] }),
    '/creds': get('creds', { servers: [{ url: 'https://example.com/?debug=1' }] }),
  }, { servers: [{ url: 'https://api.example.com/v1' }] });
  const { pack, report } = generateConnectPackFromOpenApi(spec);
  assert.equal(pack.baseUrl, 'https://api.example.com/v1');
  assert.equal(tool(pack.tools, 'acme_billing_plain').http.baseUrl, undefined);
  assert.equal(tool(pack.tools, 'acme_billing_files').http.baseUrl, 'https://files.example.com/v2');
  assert.equal(tool(pack.tools, 'acme_billing_upload').http.baseUrl, 'https://api.example.com/upload');
  assert.equal(tool(pack.tools, 'acme_billing_both').http.baseUrl, 'https://eu.op.example.com');
  const skipped = Object.fromEntries(report.skippedOperations.map(entry => [entry.path, entry.reason]));
  assert.match(skipped['/script']!, /operation servers\[0\]\.url must use http or https/);
  assert.match(skipped['/ftp']!, /path servers\[0\]\.url must use http or https/);
  assert.match(skipped['/creds']!, /must not include credentials/);

  const relativeWithoutRoot = generateConnectPackFromOpenApi(baseSpec({ '/a': get('a'), '/b': get('b', { servers: [{ url: '/v2' }] }) }));
  assert.match(relativeWithoutRoot.report.skippedOperations[0]!.reason, /path servers\[0\]\.url is not an absolute URL/);

  const moved = structuredClone(spec);
  ((moved.paths as Doc)['/files'] as Doc).servers = [{ url: 'https://files.example.com/v3' }];
  assert.notEqual(generateConnectPackFromOpenApi(moved).pack.packDigest, pack.packDigest);
});

test('infers authKind from effective security requirements before declared schemes', () => {
  const paths = (security?: unknown): Doc => ({
    '/a': { get: { ...(security !== undefined ? { security } : {}), parameters: [{ name: 'X-Key', in: 'header', schema: { type: 'string' } }], responses: { '200': ok() } } },
    '/b': { get: { responses: { '200': ok() } } },
  });
  const securitySchemes = { oauth: { type: 'oauth2', flows: {} }, key: { type: 'apiKey', in: 'header', name: 'X-Key' } };
  const rootKey = generateConnectPackFromOpenApi(baseSpec(paths(), { components: { securitySchemes }, security: [{ key: [] }] }));
  assert.equal(rootKey.report.authKind, 'api_key');
  assert.deepEqual(Object.keys(tool(rootKey.pack.tools, 'acme_billing_get_a').inputSchema.properties as object), []);

  const opOauth = generateConnectPackFromOpenApi(baseSpec(paths([{ oauth: ['read'] }]), { components: { securitySchemes } }));
  assert.equal(opOauth.report.authKind, 'oauth2');

  const allPublic = baseSpec({ '/a': { get: { security: [], responses: { '200': ok() } } }, '/b': { get: { security: [], responses: { '200': ok() } } } }, { components: { securitySchemes }, security: [{ oauth: [] }] });
  const publicResult = generateConnectPackFromOpenApi(allPublic);
  assert.equal(publicResult.report.authKind, 'api_key');
  assert.ok(publicResult.report.warnings.some(warning => warning.includes('no supported security scheme')));

  const opOverridesRoot = generateConnectPackFromOpenApi(baseSpec(paths([{ key: [] }]), { components: { securitySchemes }, security: [] }));
  assert.equal(opOverridesRoot.report.authKind, 'api_key');

  const undeclared = generateConnectPackFromOpenApi(baseSpec(paths(), { components: { securitySchemes }, security: [{ missing: [] }, { key: [] }] }));
  assert.ok(undeclared.report.warnings.some(warning => warning.includes('undeclared scheme "missing"')));
  assert.equal(undeclared.report.authKind, 'api_key');
  assert.equal(undeclared.pack.tools.length, 2);
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec(paths(), { components: { securitySchemes }, security: [{ missing: [] }] })), /incompatible with pack authKind "api_key"/);

  const declaredOnly = generateConnectPackFromOpenApi(baseSpec(paths(), { components: { securitySchemes } }));
  assert.equal(declaredOnly.report.authKind, 'oauth2');
});

test('preserves the JSON request media type in the HTTP binding and pack digest', () => {
  const spec = (mediaType: string): Doc => baseSpec({
    '/items/{id}': {
      patch: {
        operationId: 'patchItem',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { [mediaType]: { schema: { type: 'object', properties: { name: { type: 'string' } } } } } },
        responses: { '200': ok() },
      },
    },
  });
  const json = generateConnectPackFromOpenApi(spec('application/json'));
  const mergePatch = generateConnectPackFromOpenApi(spec('application/merge-patch+json; charset=utf-8'));
  const jsonTool = tool(json.pack.tools, 'acme_billing_patch_item');
  const mergeTool = tool(mergePatch.pack.tools, 'acme_billing_patch_item');
  assert.equal(jsonTool.http.requestContentType, 'application/json');
  assert.equal(mergeTool.http.requestContentType, 'application/merge-patch+json');
  assert.deepEqual(jsonTool.inputSchema, mergeTool.inputSchema);
  assert.notEqual(json.pack.packDigest, mergePatch.pack.packDigest);
  assert.equal(tool(generateConnectPackFromOpenApi(commerceSpec()).pack.tools, 'acme_billing_get_customer').http.requestContentType, undefined);
});

test('fails with an actionable error when the expanded pack exceeds the node budget', () => {
  const level = (next?: string): Doc => {
    const properties: Doc = {};
    for (let i = 0; i < 20; i++) properties[`p${String(i).padStart(2, '0')}`] = next ? { $ref: `#/components/schemas/${next}` } : { type: 'string' };
    return { type: 'object', properties };
  };
  const paths: Doc = {};
  for (let i = 0; i < 4; i++) {
    paths[`/r${i}`] = { post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/L0' } } } }, responses: { '200': ok({ $ref: '#/components/schemas/L0' }) } } };
  }
  const spec = baseSpec(paths, { components: { schemas: { L0: level('L1'), L1: level('L2'), L2: level() } } });
  assert.ok(MAX_EXPANDED_PACK_NODES < 100_000);
  assert.throws(() => generateConnectPackFromOpenApi(spec), (error: unknown) => {
    assert.ok(error instanceof OpenApiPackError);
    assert.match(error.message, /^Expanded OpenAPI pack exceeds maximum node budget of 60000 JSON nodes/);
    assert.doesNotMatch(error.message, /structural limits/);
    return true;
  });
});

test('never mutates the input document across repeated generation', () => {
  const doc = baseSpec(
    {
      '/a': { post: { operationId: 'a', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Shared' } } } }, responses: { '200': ok({ $ref: '#/components/schemas/Shared' }) } } },
      '/b': { put: { operationId: 'b', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Shared' } } } }, responses: { '200': ok({ $ref: '#/components/schemas/Shared' }) } } },
    },
    { components: { schemas: { Shared: { type: 'object', properties: { label: { type: ['string'], nullable: true, enum: ['x', 'y'] } } } } } },
  );
  const snapshot = structuredClone(doc);
  const first = generateConnectPackFromOpenApi(doc);
  assert.deepEqual(doc, snapshot);
  const second = generateConnectPackFromOpenApi(doc);
  assert.deepEqual(doc, snapshot);
  assert.equal(first.pack.packDigest, second.pack.packDigest);
  assert.deepEqual(first.pack, second.pack);
  const label = bodyProps(tool(first.pack.tools, 'acme_billing_a')).label!;
  assert.deepEqual(label.type, ['string', 'null']);
  assert.ok(matchesJsonSchema(null, label));
});

test('intersects $ref targets with sibling constraints instead of overriding them', () => {
  const entry = postBody({
    type: 'object',
    properties: {
      capped: { $ref: '#/components/schemas/Small', maximum: 100 },
      floored: { $ref: '#/components/schemas/Floor', minimum: 1 },
      short: { $ref: '#/components/schemas/Short', maxLength: 50 },
    },
  }, { Small: { type: 'integer', maximum: 10 }, Floor: { type: 'integer', minimum: 5 }, Short: { type: 'string', maxLength: 3 } });
  const props = bodyProps(entry);
  assert.equal(props.capped!.maximum, 10);
  assert.ok(matchesJsonSchema(10, props.capped!));
  assert.equal(matchesJsonSchema(50, props.capped!), false);
  assert.equal(props.floored!.minimum, 5);
  assert.equal(matchesJsonSchema(3, props.floored!), false);
  assert.ok(matchesJsonSchema(5, props.floored!));
  assert.equal(props.short!.maxLength, 3);
  assert.ok(validateJsonSchema(entry.inputSchema));
});

test('skips operations whose $ref target and sibling constraints contradict', () => {
  const spec = baseSpec(
    { '/x': { post: { operationId: 'x', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { n: { $ref: '#/components/schemas/High', maximum: 3 } } } } } }, responses: { '200': ok() } } }, '/ok': { get: { operationId: 'ok', responses: { '200': ok() } } } },
    { components: { schemas: { High: { type: 'integer', minimum: 10 } } } },
  );
  const { report } = generateConnectPackFromOpenApi(spec);
  const skipped = report.skippedOperations.find(entry => entry.operationId === 'x');
  assert.ok(skipped);
  assert.match(skipped.reason, /contradictory schema constraints \(minimum exceeds maximum\)/);
});

test('records parameter serialization metadata in the HTTP binding and pack digest', () => {
  const spec = (explode: boolean): Doc => baseSpec({
    '/items/{id}': {
      get: {
        operationId: 'listItems',
        parameters: [
          { name: 'id', in: 'path', required: true, style: 'label', schema: { type: 'string' } },
          { name: 'tags', in: 'query', style: 'form', explode, schema: { type: 'array', items: { type: 'string' } } },
          { name: 'filter', in: 'query', style: 'deepObject', explode: true, allowReserved: true, schema: { type: 'object', properties: { q: { type: 'string' } } } },
          { name: 'X-Trace', in: 'header', schema: { type: 'string' } },
        ],
        responses: { '200': ok() },
      },
    },
  });
  const exploded = generateConnectPackFromOpenApi(spec(true));
  const joined = generateConnectPackFromOpenApi(spec(false));
  const explodedHttp = tool(exploded.pack.tools, 'acme_billing_list_items').http;
  const joinedHttp = tool(joined.pack.tools, 'acme_billing_list_items').http;
  assert.deepEqual(explodedHttp.parameters, [
    { name: 'id', in: 'path', style: 'label', explode: false },
    { name: 'filter', in: 'query', style: 'deepObject', explode: true, allowReserved: true },
    { name: 'tags', in: 'query', style: 'form', explode: true },
    { name: 'X-Trace', in: 'header', style: 'simple', explode: false },
  ]);
  assert.deepEqual(joinedHttp.parameters.find(entry => entry.name === 'tags'), { name: 'tags', in: 'query', style: 'form', explode: false });
  assert.notDeepEqual(explodedHttp, joinedHttp);
  assert.notEqual(exploded.pack.packDigest, joined.pack.packDigest);
});

test('skips operations with unsupported parameter styles', () => {
  const { report } = generateConnectPackFromOpenApi(baseSpec({
    '/bad': { get: { operationId: 'bad', parameters: [{ name: 'h', in: 'header', style: 'form', schema: { type: 'string' } }], responses: { '200': ok() } } },
    '/ok': { get: { operationId: 'ok', responses: { '200': ok() } } },
  }));
  const skipped = report.skippedOperations.find(entry => entry.operationId === 'bad');
  assert.ok(skipped);
  assert.match(skipped.reason, /unsupported header style "form"/);
});

test('resolves $ref before stripping readOnly inputs and writeOnly outputs', () => {
  const spec = baseSpec(
    {
      '/accounts': {
        post: {
          operationId: 'createAccount',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Account' } } } },
          responses: { '200': ok({ $ref: '#/components/schemas/Account' }) },
        },
      },
    },
    {
      components: {
        schemas: {
          Account: {
            type: 'object',
            required: ['id', 'name', 'password'],
            properties: { id: { $ref: '#/components/schemas/ServerId' }, name: { type: 'string' }, password: { $ref: '#/components/schemas/Secret' } },
          },
          ServerId: { type: 'string', readOnly: true },
          Secret: { type: 'string', writeOnly: true },
        },
      },
    },
  );
  const entry = tool(generateConnectPackFromOpenApi(spec).pack.tools, 'acme_billing_create_account');
  const body = bodySchema(entry);
  assert.deepEqual(Object.keys(body.properties as object), ['name', 'password']);
  assert.deepEqual(body.required, ['name', 'password']);
  const output = entry.outputSchema as { properties: Record<string, unknown>; required: string[] };
  assert.deepEqual(Object.keys(output.properties), ['id', 'name']);
  assert.deepEqual(output.required, ['id', 'name']);
});

test('applies oneOf/anyOf sibling scalar constraints to the converted schema', () => {
  const entry = postBody({
    type: 'object',
    properties: {
      nick: { anyOf: [{ type: 'string' }, { type: 'null' }], maxLength: 5 },
      level: { oneOf: [{ type: 'integer' }, { type: 'null' }], minimum: 1, maximum: 3 },
      mode: { anyOf: [{ type: 'string' }, { type: 'null' }], enum: ['a', 'b', null] },
    },
  });
  const props = bodyProps(entry);
  assert.equal(props.nick!.maxLength, 5);
  assert.ok(matchesJsonSchema('abcde', props.nick!));
  assert.ok(matchesJsonSchema(null, props.nick!));
  assert.equal(matchesJsonSchema('abcdef', props.nick!), false);
  assert.equal(matchesJsonSchema(4, props.level!), false);
  assert.ok(matchesJsonSchema(2, props.level!));
  assert.ok(matchesJsonSchema(null, props.level!));
  assert.ok(matchesJsonSchema('a', props.mode!));
  assert.equal(matchesJsonSchema('c', props.mode!), false);
  assert.ok(validateJsonSchema(entry.inputSchema));
});

test('combines inclusive and exclusive numeric bounds by taking the stricter one', () => {
  const entry = postBody({
    type: 'object',
    properties: {
      count: { type: 'integer', minimum: 10, exclusiveMinimum: 0, maximum: 30, exclusiveMaximum: 100 },
      score: { type: 'integer', minimum: 0, exclusiveMinimum: 5, maximum: 50, exclusiveMaximum: 20 },
    },
  });
  const props = bodyProps(entry);
  assert.deepEqual([props.count!.minimum, props.count!.maximum], [10, 30]);
  assert.deepEqual([props.score!.minimum, props.score!.maximum], [6, 19]);
});

test('fails closed on exclusive bounds that number schemas cannot enforce', () => {
  const spec = baseSpec({
    '/rates': { post: { operationId: 'setRate', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { rate: { type: 'number', exclusiveMinimum: 0 } } } } } }, responses: { '200': ok() } } },
    '/bounded': { post: { operationId: 'setBounded', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { rate: { type: 'number', minimum: 1, exclusiveMinimum: 0 } } } } } }, responses: { '200': ok({ type: 'object', properties: { rate: { type: 'number', exclusiveMaximum: 1 } } }) } } },
  }, { openapi: '3.1.0' });
  const { pack, report } = generateConnectPackFromOpenApi(spec);
  const skipped = report.skippedOperations.find(entry => entry.operationId === 'setRate');
  assert.ok(skipped);
  assert.match(skipped.reason, /exclusive minimum 0 on a number schema cannot be enforced/);
  assert.ok(report.warnings.some(warning => warning.includes('exclusive minimum 0 on a number schema cannot be enforced; operation skipped')));
  const bounded = tool(pack.tools, 'acme_billing_set_bounded');
  assert.equal(bodyProps(bounded).rate!.minimum, 1);
  assert.equal(matchesJsonSchema(0, bodyProps(bounded).rate!), false);
  assert.ok(report.warnings.some(warning => warning.includes('relaxed to an inclusive bound in the output schema')));
});

test('unions every declared 2xx response into one sound output schema', () => {
  const spec = baseSpec({
    '/orders': {
      post: {
        operationId: 'createOrder',
        responses: {
          '200': ok({ type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] }),
          '202': ok({ type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] }),
          '400': ok({ type: 'object', properties: { error: { type: 'string' } } }),
        },
      },
    },
    '/items/{id}': {
      put: {
        operationId: 'putItem',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': ok({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }), '204': { description: 'unchanged' } },
      },
    },
    '/xml': { get: { operationId: 'getXml', responses: { '200': { description: 'xml', content: { 'application/xml': { schema: { type: 'string' } } } } } } },
    '/untyped': { get: { operationId: 'getUntyped', responses: { '200': { description: 'json', content: { 'application/json': {} } } } } },
    '/mixed': { get: { operationId: 'getMixed', responses: { '200': ok({ type: 'string' }), '201': { description: 'xml', content: { 'application/xml': {} } } } } },
  });
  const { pack, report } = generateConnectPackFromOpenApi(spec);
  const order = tool(pack.tools, 'acme_billing_create_order').outputSchema;
  assert.ok(validateJsonSchema(order));
  assert.ok(matchesJsonSchema({ orderId: '1' }, order));
  assert.ok(matchesJsonSchema({ jobId: '2' }, order));
  assert.equal(matchesJsonSchema({ error: 'x' }, order), false);
  const item = tool(pack.tools, 'acme_billing_put_item').outputSchema;
  assert.ok(matchesJsonSchema({ id: 'a' }, item));
  assert.ok(matchesJsonSchema({ ok: true, status: 204 }, item));
  assert.equal(matchesJsonSchema({ id: 1 }, item), false);
  const reasons = Object.fromEntries(report.skippedOperations.map(entry => [entry.operationId, entry.reason]));
  assert.match(reasons.getXml!, /response 200: response media type \(application\/xml\) is not supported/);
  assert.match(reasons.getUntyped!, /response 200: JSON response declares no schema/);
  assert.match(reasons.getMixed!, /response 201: response media type \(application\/xml\) is not supported/);
});

test('intersects overlapping allOf members and rejects contradictions', () => {
  const scalar = bodyProps(postBody({ type: 'object', properties: { n: { allOf: [{ type: 'integer', minimum: 1 }, { type: 'integer', maximum: 10 }] } } })).n!;
  assert.deepEqual(scalar, { type: 'integer', minimum: 1, maximum: 10 });
  const body = bodySchema(postBody({
    allOf: [
      { type: 'object', properties: { amount: { type: 'integer', minimum: 1 }, memo: { type: 'string' } }, required: ['amount'] },
      { type: 'object', properties: { amount: { type: 'integer', maximum: 10 } } },
      { description: 'annotation only' },
    ],
  }));
  assert.deepEqual((body.properties as Record<string, Doc>).amount, { type: 'integer', minimum: 1, maximum: 10 });
  assert.deepEqual(body.required, ['amount']);
  assert.ok(matchesJsonSchema({ amount: 5 }, body));
  assert.equal(matchesJsonSchema({ amount: 999 }, body), false);
  assert.equal(matchesJsonSchema({ memo: 'x' }, body), false);

  const contradictory = roundTrip({ type: 'object', properties: { amount: { allOf: [{ type: 'integer', minimum: 10 }, { type: 'integer', maximum: 5 }] } } });
  assert.equal(contradictory.input, undefined);
  assert.equal(contradictory.output, undefined);
  assert.match(contradictory.reasons.sendShape!, /contradictory schema constraints \(minimum exceeds maximum\)/);
  assert.equal(roundTrip({ allOf: [{ type: 'string' }, { type: 'integer' }] }).reasons.sendShape!.includes('no common type'), true);
  const missing = roundTrip({ allOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { required: ['a', 'ghost'] }] });
  assert.match(missing.reasons.sendShape!, /required properties without definitions \(ghost\)/);
});

test('never lets composites bypass not or sibling constraints', () => {
  const props = bodyProps(postBody({
    type: 'object',
    properties: {
      strict: { type: 'string', anyOf: [{ type: 'string' }, { type: 'null' }] },
      legacy: { nullable: true, oneOf: [{ type: 'string', enum: ['a'] }, { type: 'integer', enum: [1] }] },
      both: { allOf: [{ type: 'integer', minimum: 0 }], anyOf: [{ type: 'integer', maximum: 5 }], maximum: 3 },
    },
  }, {}, '3.0.3'));
  assert.deepEqual(props.strict, { type: 'string', maxLength: 4096 });
  assert.equal(matchesJsonSchema(null, props.strict!), false);
  assert.ok(matchesJsonSchema(null, props.legacy!));
  assert.ok(matchesJsonSchema('a', props.legacy!));
  assert.equal(matchesJsonSchema('b', props.legacy!), false);
  assert.deepEqual(props.both, { type: 'integer', minimum: 0, maximum: 3 });
  const negated = roundTrip({ not: { const: 'x' }, anyOf: [{ type: 'string' }] });
  assert.equal(negated.input, undefined);
  assert.match(negated.reasons.sendShape!, /"not" schemas are not supported/);
  assert.ok(negated.output);
  assert.ok(negated.warnings.some(warning => warning.includes('"not" constraint ignored in output schema')));
});

test('skips fractional number bounds on inputs and relaxes them outward on outputs', () => {
  const ratio = { type: 'object', properties: { ratio: { type: 'number', minimum: 0.25, maximum: 0.75 } } };
  const result = roundTrip(ratio);
  assert.equal(result.input, undefined);
  assert.match(result.reasons.sendShape!, /minimum 0\.25 on a number schema cannot be enforced/);
  assert.ok(result.warnings.some(warning => warning.includes('minimum 0.25 on a number schema cannot be enforced; operation skipped')));
  assert.deepEqual((result.output!.outputSchema.properties as Record<string, Doc>).ratio, { type: 'number', minimum: 0, maximum: 1 });
  assert.ok(result.warnings.some(warning => warning.includes('relaxed outward to an integer bound in the output schema')));
  assert.deepEqual(bodyProps(postBody({ type: 'object', properties: { n: { type: 'integer', minimum: 0.5, exclusiveMaximum: 9.5 } } })).n, { type: 'integer', minimum: 1, maximum: 9 });
  assert.match(roundTrip({ type: 'object', properties: { n: { type: 'number', minimum: 5, maximum: 1 } } }).reasons.readShape!, /minimum exceeds maximum/);
  const weight = roundTrip({ type: 'object', properties: { w: { type: 'number', enum: [1.5, 2] } } });
  assert.equal(weight.input, undefined);
  assert.match(weight.reasons.sendShape!, /enum values cannot be represented exactly/);
  assert.deepEqual((weight.output!.outputSchema.properties as Record<string, Doc>).w, { type: 'number' });
});

test('never lowers explicit minimum lengths or item counts to fit default limits', () => {
  const props = (schema: Doc): Doc | undefined => {
    const { input } = roundTrip({ type: 'object', properties: { v: schema } });
    return input ? bodyProps(input).v : undefined;
  };
  assert.equal(props({ type: 'string', minLength: 5000 }), undefined);
  assert.match(roundTrip({ type: 'object', properties: { v: { type: 'string', minLength: 5000 } } }).reasons.sendShape!, /minLength 5000 exceeds the default maxLength 4096/);
  assert.deepEqual(props({ type: 'string', minLength: 5000, maxLength: 6000 }), { type: 'string', minLength: 5000, maxLength: 6000 });
  assert.match(roundTrip({ type: 'object', properties: { v: { type: 'string', minLength: 10, maxLength: 5 } } }).reasons.sendShape!, /minLength exceeds maxLength/);
  assert.match(roundTrip({ type: 'object', properties: { v: { type: 'array', items: { type: 'string' }, minItems: 2000 } } }).reasons.sendShape!, /minItems 2000 exceeds the default maxItems 1000/);
  assert.match(roundTrip({ type: 'object', properties: { v: { type: 'string', maxLength: -1 } } }).reasons.sendShape!, /maxLength must be a non-negative safe integer/);
  assert.match(roundTrip({ type: 'object', properties: { v: { type: 'array', items: { type: 'string' }, minItems: 1.5 } } }).reasons.sendShape!, /minItems must be a non-negative safe integer/);
});

test('preserves significant media type parameters in bindings and the pack digest', () => {
  const spec = (mediaType: string): Doc => baseSpec({
    '/items': { post: { operationId: 'createItem', requestBody: { required: true, content: { [mediaType]: { schema: { type: 'object', properties: { name: { type: 'string' } } } } } }, responses: { '200': ok() } } },
  });
  const contentType = (mediaType: string): string | undefined => tool(generateConnectPackFromOpenApi(spec(mediaType)).pack.tools, 'acme_billing_create_item').http.requestContentType;
  const v1 = generateConnectPackFromOpenApi(spec('application/json; version=1'));
  const v2 = generateConnectPackFromOpenApi(spec('application/json; version=2'));
  assert.equal(tool(v1.pack.tools, 'acme_billing_create_item').http.requestContentType, 'application/json; version=1');
  assert.equal(tool(v2.pack.tools, 'acme_billing_create_item').http.requestContentType, 'application/json; version=2');
  assert.notEqual(v1.pack.packDigest, v2.pack.packDigest);
  assert.equal(contentType('Application/JSON ;Version=1;  CHARSET="UTF-8"'), 'application/json; version=1');
  assert.equal(contentType('application/vnd.acme+json; profile=b; charset=utf-8; level=a'), 'application/vnd.acme+json; level=a; profile=b');
  assert.equal(contentType('application/json; charset=iso-8859-1'), 'application/json; charset=iso-8859-1');
});

test('rejects unsupported parameter content instead of assuming a string', () => {
  const spec = baseSpec({
    '/required': { get: { operationId: 'requiredXml', parameters: [{ name: 'filter', in: 'query', required: true, content: { 'application/xml': { schema: { type: 'string' } } } }], responses: { '200': ok() } } },
    '/optional': { get: { operationId: 'optionalXml', parameters: [{ name: 'filter', in: 'query', content: { 'application/xml': { schema: { type: 'string' } } } }], responses: { '200': ok() } } },
    '/json': { get: { operationId: 'jsonFilter', parameters: [{ name: 'filter', in: 'query', content: { 'application/json': { schema: { type: 'object', properties: { q: { type: 'string' } } } } } }], responses: { '200': ok() } } },
    '/bare': { get: { operationId: 'bare', parameters: [{ name: 'q', in: 'query' }], responses: { '200': ok() } } },
  });
  const { pack, report } = generateConnectPackFromOpenApi(spec);
  const reasons = Object.fromEntries(report.skippedOperations.map(entry => [entry.operationId, entry.reason]));
  assert.match(reasons.requiredXml!, /parameter "filter" content media type \(application\/xml\) is not supported/);
  assert.match(reasons.bare!, /parameter "q" declares neither schema nor content/);
  const optional = tool(pack.tools, 'acme_billing_optional_xml');
  assert.deepEqual(optional.inputSchema.properties, {});
  assert.deepEqual(optional.http.parameters, []);
  assert.ok(report.warnings.some(warning => warning.includes('optional parameter "filter" with unsupported content (application/xml) ignored')));
  const json = tool(pack.tools, 'acme_billing_json_filter');
  assert.deepEqual(json.http.parameters, [{ name: 'filter', in: 'query', contentType: 'application/json' }]);
  assert.equal((json.inputSchema.properties as Record<string, Doc>).filter!.type, 'object');
});

test('ignores x- specification extensions under paths', () => {
  const { pack, report } = generateConnectPackFromOpenApi(baseSpec({ 'x-displayName': 'Orders', '/orders': { get: { operationId: 'listOrders', responses: { '200': ok() } } } }));
  assert.deepEqual(pack.tools.map(entry => entry.name), ['acme_billing_list_orders']);
  assert.equal(report.totalOperations, 1);
  assert.deepEqual(report.skippedOperations, []);
});

test('enforces required fields declared beside a $ref after merging the target', () => {
  const result = roundTrip({ $ref: '#/components/schemas/Base', required: ['name'] }, { Base: { type: 'object', properties: { id: { type: 'string' } } } });
  assert.equal(result.input, undefined);
  assert.match(result.reasons.sendShape!, /required properties without definitions \(name\)/);
  assert.deepEqual(result.output!.outputSchema, { type: 'object', properties: { id: { type: 'string', maxLength: 4096 } }, required: [], additionalProperties: false });
  assert.ok(result.warnings.some(warning => warning.includes('required properties without definitions (name) dropped')));
});

test('honors explicit additionalProperties: false when intersecting allOf members and $ref siblings', () => {
  const closed = { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false };
  const forbidden = roundTrip({ allOf: [closed, { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }] });
  assert.equal(forbidden.input, undefined);
  assert.match(forbidden.reasons.sendShape!, /contradictory schema constraints \(required property forbidden by additionalProperties: false\)/);
  const mirrored = roundTrip({ allOf: [{ type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }, closed] });
  assert.match(mirrored.reasons.sendShape!, /required property forbidden by additionalProperties: false/);

  const optional = postBody({ allOf: [closed, { type: 'object', properties: { name: { type: 'string' } } }] });
  assert.deepEqual(bodySchema(optional), { type: 'object', properties: { id: { type: 'string', maxLength: 4096 } }, required: [], additionalProperties: false });

  const viaRef = postBody({ $ref: '#/components/schemas/Closed', properties: { name: { type: 'string' } } }, { Closed: closed });
  assert.deepEqual(Object.keys(bodySchema(viaRef).properties as object), ['id']);
  const viaRefRequired = roundTrip({ $ref: '#/components/schemas/Closed', properties: { name: { type: 'string' } }, required: ['name'] }, { Closed: closed });
  assert.match(viaRefRequired.reasons.sendShape!, /required property forbidden by additionalProperties: false/);

  const open = postBody({ allOf: [{ type: 'object', properties: { id: { type: 'string' } } }, { type: 'object', properties: { name: { type: 'string' } } }] });
  assert.deepEqual(Object.keys(bodySchema(open).properties as object), ['id', 'name']);
});

test('skips operations whose security requirements the pack authKind cannot satisfy', () => {
  const spec = baseSpec({
    '/oauth-op': { get: { operationId: 'oauthOp', security: [{ oauth: ['read'] }], responses: { '200': ok() } } },
    '/key-op': { get: { operationId: 'keyOp', security: [{ key: [] }], responses: { '200': ok() } } },
    '/public-op': { get: { operationId: 'publicOp', security: [], responses: { '200': ok() } } },
    '/either-op': { get: { operationId: 'eitherOp', security: [{ oauth: [] }, { key: [] }], responses: { '200': ok() } } },
  }, { components: { securitySchemes: { oauth: { type: 'oauth2', flows: {} }, key: { type: 'apiKey', in: 'header', name: 'X-Key' } } } });
  const byDefault = generateConnectPackFromOpenApi(spec);
  assert.equal(byDefault.report.authKind, 'oauth2');
  assert.deepEqual(byDefault.pack.tools.map(entry => entry.operationId).sort(), ['eitherOp', 'oauthOp', 'publicOp']);
  const defaultReasons = Object.fromEntries(byDefault.report.skippedOperations.map(entry => [entry.operationId, entry.reason]));
  assert.deepEqual(defaultReasons, { keyOp: 'operation security requirements are incompatible with pack authKind "oauth2"' });

  const keyed = generateConnectPackFromOpenApi(spec, { authKind: 'api_key' });
  assert.equal(keyed.report.authKind, 'api_key');
  assert.deepEqual(keyed.pack.tools.map(entry => entry.operationId).sort(), ['eitherOp', 'keyOp', 'publicOp']);
  const keyedReasons = Object.fromEntries(keyed.report.skippedOperations.map(entry => [entry.operationId, entry.reason]));
  assert.deepEqual(keyedReasons, { oauthOp: 'operation security requirements are incompatible with pack authKind "api_key"' });

  const combined = generateConnectPackFromOpenApi(baseSpec({
    '/both': { get: { operationId: 'both', security: [{ oauth: [], key: [] }], responses: { '200': ok() } } },
    '/open': { get: { operationId: 'open', security: [], responses: { '200': ok() } } },
  }, { components: { securitySchemes: { oauth: { type: 'oauth2', flows: {} }, key: { type: 'apiKey', in: 'header', name: 'X-Key' } } } }));
  assert.deepEqual(combined.pack.tools.map(entry => entry.operationId), ['open']);
  assert.equal(combined.report.authKind, 'api_key');
  assert.match(combined.report.skippedOperations.find(entry => entry.operationId === 'both')!.reason, /incompatible with pack authKind "api_key"/);
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec({
    '/both': { get: { operationId: 'both', security: [{ oauth: [], key: [] }], responses: { '200': ok() } } },
  }, { components: { securitySchemes: { oauth: { type: 'oauth2', flows: {} }, key: { type: 'apiKey', in: 'header', name: 'X-Key' } } } }), { authKind: 'api_key' }), /No operations could be converted.*incompatible with pack authKind "api_key"/);
});

test('rejects unenforceable validation keywords on inputs and ignores them on outputs', () => {
  for (const [keyword, schema] of [['multipleOf', { type: 'integer', multipleOf: 5 }], ['uniqueItems', { type: 'array', items: { type: 'string' }, uniqueItems: true }]] as const) {
    const result = roundTrip({ type: 'object', properties: { v: schema } });
    assert.equal(result.input, undefined, keyword);
    assert.match(result.reasons.sendShape!, new RegExp(`unsupported validation keywords \\(${keyword}\\) cannot be enforced`));
    assert.ok(result.output, keyword);
    assert.ok(result.warnings.some(warning => warning.includes(`unsupported validation keywords (${keyword}) ignored in output schema`)), keyword);
    assert.equal(Object.hasOwn((result.output!.outputSchema.properties as Record<string, Doc>).v!, keyword), false);
  }
  const commerce = generateConnectPackFromOpenApi(commerceSpec());
  assert.ok(commerce.pack.tools.length > 0);
});

test('uses a default-only response as the success output schema', () => {
  const spec = baseSpec({
    '/only-default': { get: { operationId: 'onlyDefault', responses: { default: ok({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }) } } },
    '/explicit': { get: { operationId: 'explicit', responses: { '200': ok({ type: 'object', properties: { name: { type: 'string' } } }), default: ok({ type: 'object', properties: { error: { type: 'string' } } }) } } },
    '/bodyless-default': { get: { operationId: 'bodylessDefault', responses: { default: { description: 'done' } } } },
    '/xml-default': { get: { operationId: 'xmlDefault', responses: { default: { description: 'xml', content: { 'application/xml': { schema: { type: 'string' } } } } } } },
  });
  const { pack, report } = generateConnectPackFromOpenApi(spec);
  assert.deepEqual(tool(pack.tools, 'acme_billing_only_default').outputSchema, { type: 'object', properties: { id: { type: 'string', maxLength: 4096 } }, required: ['id'], additionalProperties: false });
  assert.deepEqual(Object.keys(tool(pack.tools, 'acme_billing_explicit').outputSchema.properties as object), ['name']);
  assert.deepEqual(Object.keys(tool(pack.tools, 'acme_billing_bodyless_default').outputSchema.properties as object).sort(), ['ok', 'status']);
  assert.match(report.skippedOperations.find(entry => entry.operationId === 'xmlDefault')!.reason, /response default: response media type \(application\/xml\) is not supported/);
});

test('applies default length and item limits only after merging $ref siblings', () => {
  const entry = postBody({
    type: 'object',
    properties: {
      text: { $ref: '#/components/schemas/LongText', minLength: 2 },
      list: { $ref: '#/components/schemas/LongList', minItems: 2 },
      plain: { $ref: '#/components/schemas/Plain', minLength: 1 },
    },
  }, {
    LongText: { type: 'string', maxLength: 6000 },
    LongList: { type: 'array', items: { type: 'string' }, maxItems: 2000 },
    Plain: { type: 'string' },
  });
  const props = bodyProps(entry);
  assert.deepEqual(props.text, { type: 'string', minLength: 2, maxLength: 6000 });
  assert.deepEqual(props.list, { type: 'array', items: { type: 'string', maxLength: 4096 }, minItems: 2, maxItems: 2000 });
  assert.deepEqual(props.plain, { type: 'string', minLength: 1, maxLength: 4096 });
  assert.ok(validateJsonSchema(entry.inputSchema));
  const tooLong = roundTrip({ type: 'object', properties: { v: { $ref: '#/components/schemas/Plain', minLength: 5000 } } }, { Plain: { type: 'string' } });
  assert.match(tooLong.reasons.sendShape!, /minLength 5000 exceeds the default maxLength 4096/);
});

test('normalizes negative zero integer bounds to positive zero', () => {
  const entry = postBody({ type: 'object', properties: { n: { type: 'integer', minimum: -0.5, maximum: 5 }, m: { type: 'integer', minimum: -5, maximum: -0.5 } } });
  const props = bodyProps(entry);
  assert.ok(Object.is(props.n!.minimum, 0));
  assert.equal(props.n!.maximum, 5);
  assert.equal(props.m!.maximum, -1);
});

test('skips oneOf when null matches more than one branch', () => {
  const result = roundTrip({ type: 'object', properties: { v: { oneOf: [{ type: 'null' }, { type: 'null' }] } } });
  assert.equal(result.input, undefined);
  assert.match(result.reasons.sendShape!, /contradictory schema constraints \(oneOf matches null in multiple branches\)/);
});

test('stops auxiliary schema traversals at $ref cycles within the node budget', () => {
  const branches = Array.from({ length: 16 }, () => ({ $ref: '#/components/schemas/Node' }));
  const started = Date.now();
  const result = roundTrip(
    { type: 'object', properties: { node: { $ref: '#/components/schemas/Node' } }, required: ['node'] },
    { Node: { allOf: branches, required: ['x'] } },
  );
  assert.ok(Date.now() - started < 2000, 'cyclic allOf fan-out must not burn CPU');
  assert.equal(result.input, undefined);
  assert.equal(result.output, undefined);
  assert.match(result.reasons.sendShape!, /recursive \$ref cycle through #\/components\/schemas\/Node/);
  assert.match(result.reasons.readShape!, /recursive \$ref cycle through #\/components\/schemas\/Node/);
});

test('never echoes document excerpts in JSON parse errors', () => {
  const token = ['sk', 'live', '123456789012345678901234'].join('_');
  const documents = [
    `{"openapi": "3.1.0", "info": {"title": "Leak", "apiKey": "${token}" "version": "1"}}`,
    `{"openapi": "3.1.0", "apiKey": ${token}}`,
    `{"apiKey": "${token}"`,
  ];
  for (const malformed of documents) {
    assert.throws(() => parseOpenApiDocument(malformed), (error: unknown) => {
      assert.ok(error instanceof OpenApiPackError);
      assert.equal(error.message.includes(token), false);
      assert.equal(error.message.includes('apiKey'), false);
      assert.equal(error.message.includes('"'), false);
      assert.match(error.message, /^Invalid JSON(?: at line \d+ column \d+| at position \d+)?$/);
      return true;
    });
  }
});

test('keeps readOnly inputs and writeOnly outputs excluded across allOf members', () => {
  const flagged = { properties: { id: { type: 'string', readOnly: true }, secret: { type: 'string', writeOnly: true } } };
  const plain = { properties: { id: { type: 'string' }, secret: { type: 'string' }, name: { type: 'string' } }, required: ['id', 'secret', 'name'] };
  for (const allOf of [[flagged, plain], [plain, flagged]]) {
    const result = roundTrip({ allOf });
    assert.ok(result.input, JSON.stringify(result.reasons));
    assert.ok(result.output, JSON.stringify(result.reasons));
    const input = bodySchema(result.input);
    assert.deepEqual(Object.keys(input.properties as object), ['name', 'secret']);
    assert.deepEqual(input.required, ['name', 'secret']);
    assert.deepEqual(Object.keys(result.output.outputSchema.properties as object), ['id', 'name']);
    assert.deepEqual(result.output.outputSchema.required, ['id', 'name']);
  }
  const viaRef = roundTrip({ allOf: [{ $ref: '#/components/schemas/Flagged' }, plain] }, { Flagged: flagged });
  assert.deepEqual(Object.keys(bodySchema(viaRef.input!).properties as object), ['name', 'secret']);
  assert.deepEqual(Object.keys(viaRef.output!.outputSchema.properties as object), ['id', 'name']);
});

test('binds each operation to its effective authentication requirement', () => {
  const schemes = { components: { securitySchemes: { keyA: { type: 'apiKey', in: 'header', name: 'X-Key-A' }, keyB: { type: 'apiKey', in: 'header', name: 'X-Key-B' } } } };
  const both = generateConnectPackFromOpenApi(baseSpec({
    '/both': { get: { operationId: 'both', security: [{ keyA: [], keyB: [] }], responses: { '200': ok() } } },
    '/one': { get: { operationId: 'one', security: [{ keyA: [] }], responses: { '200': ok() } } },
  }, schemes));
  assert.deepEqual(both.pack.tools.map(entry => entry.operationId), ['one']);
  assert.match(both.report.skippedOperations.find(entry => entry.operationId === 'both')!.reason, /incompatible with pack authKind "api_key"/);

  const variant = (security: unknown[]) => generateConnectPackFromOpenApi(baseSpec({ '/item': { get: { operationId: 'getItem', security, responses: { '200': ok() } } } }, schemes), { authKind: 'api_key' });
  const required = variant([{ keyA: [] }]);
  const optional = variant([{ keyA: [] }, {}]);
  const anonymous = variant([]);
  const http = (result: ReturnType<typeof variant>) => tool(result.pack.tools, 'acme_billing_get_item').http;
  assert.equal(http(required).auth, 'required');
  assert.equal(http(optional).auth, 'optional');
  assert.equal(http(anonymous).auth, 'none');
  assert.notDeepEqual(http(required), http(optional));
  assert.notDeepEqual(http(optional), http(anonymous));
  assert.notDeepEqual(http(required), http(anonymous));
  assert.equal(new Set([required.pack.packDigest, optional.pack.packDigest, anonymous.pack.packDigest]).size, 3);
  assert.equal(tool(generateConnectPackFromOpenApi(commerceSpec()).pack.tools, 'acme_billing_get_customer').http.auth, undefined);
});

test('carries schema-valued additionalProperties through allOf intersection', () => {
  const contradiction = roundTrip({ allOf: [
    { type: 'object', additionalProperties: { type: 'integer' } },
    { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] },
  ] });
  assert.equal(contradiction.input, undefined);
  assert.equal(contradiction.output, undefined);
  assert.match(contradiction.reasons.sendShape!, /contradictory schema constraints \(no common type\)/);

  const bounded = postBody({ allOf: [
    { type: 'object', properties: { count: { type: 'integer', minimum: 1 } } },
    { type: 'object', additionalProperties: { type: 'integer', maximum: 10 } },
  ] });
  assert.deepEqual(bodyProps(bounded).count, { type: 'integer', minimum: 1, maximum: 10 });
  assert.equal(bodySchema(bounded).additionalProperties, false);
});

test('strips only credential headers and preserves application token headers', () => {
  const spec = baseSpec({
    '/pages': {
      get: {
        operationId: 'listPages',
        parameters: [
          { name: 'X-Page-Token', in: 'header', required: true, schema: { type: 'string' } },
          { name: 'X-Continuation-Token', in: 'header', schema: { type: 'string' } },
          { name: 'Authorization', in: 'header', schema: { type: 'string' } },
          { name: 'X-API-Key', in: 'header', schema: { type: 'string' } },
          { name: 'X-Auth-Token', in: 'header', schema: { type: 'string' } },
          { name: 'X-Tenant-Credential', in: 'header', schema: { type: 'string' } },
        ],
        responses: { '200': ok() },
      },
    },
  }, { components: { securitySchemes: { tenant: { type: 'apiKey', in: 'header', name: 'X-Tenant-Credential' } } } });
  const { pack, report } = generateConnectPackFromOpenApi(spec);
  const entry = tool(pack.tools, 'acme_billing_list_pages');
  assert.deepEqual(Object.keys(entry.inputSchema.properties as object), ['X-Continuation-Token', 'X-Page-Token']);
  assert.deepEqual(entry.inputSchema.required, ['X-Page-Token']);
  assert.deepEqual(entry.http.headerParams, ['X-Continuation-Token', 'X-Page-Token']);
  for (const name of ['Authorization', 'X-API-Key', 'X-Auth-Token', 'X-Tenant-Credential']) {
    assert.ok(report.warnings.some(warning => warning.includes(`credential header "${name}"`)), name);
  }
});

test('scans multi-line YAML flow collections in linear time', () => {
  const items = Array.from({ length: 15_000 }, () => 'ab').join(', ');
  const comments = Array.from({ length: 5_000 }, (_, index) => (index % 2 ? '' : '  # filler')).join('\n');
  const yaml = `values: [${items},\n${comments}\n  cd]\n`;
  const started = Date.now();
  const parsed = parseOpenApiDocument(yaml) as { values: string[] };
  assert.ok(Date.now() - started < 250, 'flow collection parsing must stay linear');
  assert.equal(parsed.values.length, 15_001);
  assert.equal(parsed.values.at(-1), 'cd');
});

test('unions every JSON response media type and pins a single non-default one', () => {
  const both = generateConnectPackFromOpenApi(baseSpec({
    '/things': { get: { operationId: 'getThing', responses: { '200': { description: 'ok', content: {
      'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
      'application/vnd.acme+json': { schema: { type: 'object', properties: { urn: { type: 'string' } }, required: ['urn'] } },
    } } } } },
  }));
  const thing = tool(both.pack.tools, 'acme_billing_get_thing');
  assert.ok(matchesJsonSchema({ id: '1' }, thing.outputSchema));
  assert.ok(matchesJsonSchema({ urn: 'urn:1' }, thing.outputSchema));
  assert.equal(thing.http.responseContentType, undefined);
  assert.deepEqual(thing.http.responseContentTypes, ['application/json', 'application/vnd.acme+json']);

  const pinned = (mediaType: string) => generateConnectPackFromOpenApi(baseSpec({
    '/things': { get: { operationId: 'getThing', responses: { '200': { description: 'ok', content: { [mediaType]: { schema: { type: 'object', properties: { urn: { type: 'string' } } } } } } } } },
  }));
  const vendor = pinned('application/vnd.acme+json');
  const plain = pinned('application/json');
  assert.equal(tool(vendor.pack.tools, 'acme_billing_get_thing').http.responseContentType, 'application/vnd.acme+json');
  assert.equal(tool(plain.pack.tools, 'acme_billing_get_thing').http.responseContentType, undefined);
  assert.notEqual(vendor.pack.packDigest, plain.pack.packDigest);
  assert.equal(tool(pinned('application/json; version=2').pack.tools, 'acme_billing_get_thing').http.responseContentType, 'application/json; version=2');
});

test('adds null to a nullable enum branch when another branch matches null', () => {
  const entry = postBody({ type: 'object', properties: { v: { anyOf: [{ type: ['string', 'null'], enum: ['a'] }, { type: 'null' }] } } });
  const prop = bodyProps(entry).v!;
  assert.equal(matchesJsonSchema(null, prop), true);
  assert.equal(matchesJsonSchema('a', prop), true);
  assert.equal(matchesJsonSchema('b', prop), false);
  assert.deepEqual(prop.enum, ['a', null]);
});

test('keeps schema metadata off the schema objects so unions of flagged objects canonicalize', () => {
  const nullable = roundTrip({ type: 'object', properties: { item: { anyOf: [
    { type: 'object', properties: { id: { type: 'string', readOnly: true }, name: { type: 'string' } }, required: ['id', 'name'] },
    { type: 'null' },
  ] } } });
  assert.ok(nullable.input, JSON.stringify(nullable.reasons));
  const item = bodyProps(nullable.input).item!;
  assert.deepEqual(item.type, ['object', 'null']);
  assert.deepEqual(Object.keys(item.properties as object), ['name']);
  assert.deepEqual(item.required, ['name']);
  assert.equal(Object.getOwnPropertySymbols(item).length, 0);
  assert.equal(matchesJsonSchema(null, item), true);
  assert.equal(matchesJsonSchema({ name: 'a' }, item), true);
  assert.equal(matchesJsonSchema({ id: 'x', name: 'a' }, item), false);

  const union = roundTrip({ oneOf: [
    { type: 'object', properties: { secret: { type: 'string', writeOnly: true }, a: { type: 'string' } }, required: ['secret', 'a'] },
    { type: 'object', properties: { b: { type: 'integer' } }, required: ['b'] },
  ] });
  assert.ok(union.output, JSON.stringify(union.reasons));
  const output = union.output.outputSchema;
  assert.deepEqual(Object.keys(output.properties as object), ['a', 'b']);
  assert.equal(Object.getOwnPropertySymbols(output).length, 0);
  assert.equal(matchesJsonSchema({ a: 'x' }, output), true);
  assert.equal(matchesJsonSchema({ b: 1 }, output), true);
  assert.equal(matchesJsonSchema({ secret: 's', a: 'x' }, output), false);
});

test('skips inputs when an unsupported additionalProperties schema governs another allOf member property', () => {
  const result = roundTrip({ allOf: [
    { type: 'object', additionalProperties: { type: 'integer', multipleOf: 5 } },
    { type: 'object', properties: { count: { type: 'integer' } } },
  ] });
  assert.equal(result.input, undefined);
  assert.match(result.reasons.sendShape!, /unsupported validation keywords \(multipleOf\)/);

  const ownOnly = roundTrip({ type: 'object', properties: { count: { type: 'integer' } }, additionalProperties: { type: 'integer', multipleOf: 5 } });
  assert.ok(ownOnly.input, JSON.stringify(ownOnly.reasons));
  assert.equal(matchesJsonSchema({ count: 3 }, bodySchema(ownOnly.input)), true);
  assert.equal(matchesJsonSchema({ count: 3, extra: 5 }, bodySchema(ownOnly.input)), false);
});

test('binds non-secret authentication scheme metadata into the HTTP binding and pack digest', () => {
  const keyed = (scheme: Doc) => generateConnectPackFromOpenApi(baseSpec(
    { '/item': { get: { operationId: 'getItem', security: [{ key: [] }], responses: { '200': ok() } } } },
    { components: { securitySchemes: { key: scheme } } },
  ));
  const header = keyed({ type: 'apiKey', in: 'header', name: 'X-Api-Key' });
  const query = keyed({ type: 'apiKey', in: 'query', name: 'api_key' });
  const headerHttp = tool(header.pack.tools, 'acme_billing_get_item').http;
  const queryHttp = tool(query.pack.tools, 'acme_billing_get_item').http;
  assert.deepEqual(headerHttp.authSchemes, [{ scheme: 'key', type: 'apiKey', in: 'header', name: 'X-Api-Key' }]);
  assert.deepEqual(queryHttp.authSchemes, [{ scheme: 'key', type: 'apiKey', in: 'query', name: 'api_key' }]);
  assert.notEqual(header.pack.packDigest, query.pack.packDigest);

  const scoped = (scopes: string[]) => generateConnectPackFromOpenApi(baseSpec(
    { '/item': { get: { operationId: 'getItem', security: [{ oauth: scopes }], responses: { '200': ok() } } } },
    { components: { securitySchemes: { oauth: { type: 'oauth2', flows: {} } } } },
  ));
  const read = scoped(['read']);
  const write = scoped(['write']);
  assert.deepEqual(tool(read.pack.tools, 'acme_billing_get_item').http.authSchemes, [{ scheme: 'oauth', type: 'oauth2', scopes: ['read'] }]);
  assert.deepEqual(tool(write.pack.tools, 'acme_billing_get_item').http.authSchemes, [{ scheme: 'oauth', type: 'oauth2', scopes: ['write'] }]);
  assert.notEqual(read.pack.packDigest, write.pack.packDigest);

  const alternatives = generateConnectPackFromOpenApi(baseSpec(
    { '/item': { get: { operationId: 'getItem', security: [{ oauth: ['write', 'read'] }, { other: [] }, { oauth: ['admin'] }], responses: { '200': ok() } } } },
    { security: [], components: { securitySchemes: { oauth: { type: 'oauth2', flows: {} }, other: { type: 'openIdConnect', openIdConnectUrl: 'https://id.example.com/.well-known/openid-configuration' } } } },
  ));
  assert.deepEqual(tool(alternatives.pack.tools, 'acme_billing_get_item').http.authSchemes, [
    { scheme: 'oauth', type: 'oauth2', scopes: ['admin'] },
    { scheme: 'oauth', type: 'oauth2', scopes: ['read', 'write'] },
    { scheme: 'other', type: 'openIdConnect' },
  ]);
  const bearer = generateConnectPackFromOpenApi(baseSpec({ '/item': { get: { operationId: 'getItem', responses: { '200': ok() } } } }, { components: { securitySchemes: { bearer: { type: 'http', scheme: 'Bearer' } } } }));
  assert.deepEqual(tool(bearer.pack.tools, 'acme_billing_get_item').http.authSchemes, [{ scheme: 'bearer', type: 'http', httpScheme: 'bearer' }]);
  const anonymous = generateConnectPackFromOpenApi(baseSpec({ '/item': { get: { operationId: 'getItem', security: [], responses: { '200': ok() } } } }, { components: { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-Key' } } } }));
  assert.equal(tool(anonymous.pack.tools, 'acme_billing_get_item').http.authSchemes, undefined);
});

test('infers authKind only from satisfiable single-scheme security requirements', () => {
  const { pack, report } = generateConnectPackFromOpenApi(baseSpec({
    '/a': { get: { operationId: 'opA', security: [{ oauth: [], key: [] }], responses: { '200': ok() } } },
    '/b': { get: { operationId: 'opB', security: [{ key: [] }], responses: { '200': ok() } } },
  }, { components: { securitySchemes: { oauth: { type: 'oauth2', flows: {} }, key: { type: 'apiKey', in: 'header', name: 'X-Key' } } } }));
  assert.equal(report.authKind, 'api_key');
  assert.deepEqual(pack.tools.map(entry => entry.operationId), ['opB']);
  assert.match(report.skippedOperations.find(entry => entry.operationId === 'opA')!.reason, /incompatible with pack authKind "api_key"/);
});

test('keeps explicit maxLength and maxItems above the defaults across output unions', () => {
  const strings = roundTrip({ anyOf: [{ type: 'string', maxLength: 8000 }, { type: 'string' }] });
  assert.ok(strings.output, JSON.stringify(strings.reasons));
  const text = (strings.output.outputSchema.properties as Record<string, Doc>).data!;
  assert.equal(text.maxLength, 8000);
  assert.equal(matchesJsonSchema({ data: 'x'.repeat(6000) }, strings.output.outputSchema), true);

  const arrays = roundTrip({ anyOf: [{ type: 'array', items: { type: 'string' }, maxItems: 2000 }, { type: 'array', items: { type: 'string' } }] });
  assert.ok(arrays.output, JSON.stringify(arrays.reasons));
  const list = (arrays.output.outputSchema.properties as Record<string, Doc>).data!;
  assert.equal(list.maxItems, 2000);
  assert.equal(matchesJsonSchema({ data: Array.from({ length: 1500 }, () => 'a') }, arrays.output.outputSchema), true);

  const responses = generateConnectPackFromOpenApi(baseSpec({ '/t': { get: { operationId: 'getT', responses: {
    '200': ok({ type: 'object', properties: { v: { type: 'string', maxLength: 8000 } } }),
    '201': ok({ type: 'object', properties: { v: { type: 'string' } } }),
  } } } }));
  const v = (tool(responses.pack.tools, 'acme_billing_get_t').outputSchema.properties as Record<string, Doc>).v!;
  assert.equal(v.maxLength, 8000);
});

test('pins every JSON response media type when several are declared', () => {
  const spec = (first: string, second: string) => generateConnectPackFromOpenApi(baseSpec({ '/things': { get: { operationId: 'getThing', responses: {
    '200': { description: 'ok', content: { [second]: { schema: { type: 'object', properties: { id: { type: 'string' } } } }, [first]: { schema: { type: 'object', properties: { id: { type: 'string' } } } } } },
  } } } }));
  const ab = spec('application/vnd.a+json', 'application/vnd.b+json');
  const cd = spec('application/vnd.c+json', 'application/vnd.d+json');
  const abHttp = tool(ab.pack.tools, 'acme_billing_get_thing').http;
  const cdHttp = tool(cd.pack.tools, 'acme_billing_get_thing').http;
  assert.deepEqual(abHttp.responseContentTypes, ['application/vnd.a+json', 'application/vnd.b+json']);
  assert.deepEqual(cdHttp.responseContentTypes, ['application/vnd.c+json', 'application/vnd.d+json']);
  assert.equal(abHttp.responseContentType, undefined);
  assert.deepEqual(tool(ab.pack.tools, 'acme_billing_get_thing').outputSchema, tool(cd.pack.tools, 'acme_billing_get_thing').outputSchema);
  assert.notEqual(ab.pack.packDigest, cd.pack.packDigest);
});

test('deduplicates hundreds of scalar union variants in a single pass', () => {
  const repeated = Array.from({ length: 400 }, (_, index) => ({ type: 'string', enum: [`v${index % 200}`] }));
  const started = Date.now();
  const enumerated = roundTrip({ anyOf: repeated });
  const identical = roundTrip({ anyOf: Array.from({ length: 400 }, () => ({ type: 'string', maxLength: 10 })) });
  assert.ok(Date.now() - started < 2000, 'union deduplication must stay linear');
  assert.ok(enumerated.input, JSON.stringify(enumerated.reasons));
  assert.ok(enumerated.output, JSON.stringify(enumerated.reasons));
  const expected = Array.from({ length: 200 }, (_, index) => `v${index}`);
  assert.deepEqual((enumerated.input.inputSchema.properties as Record<string, Doc>).body!.enum, expected);
  assert.deepEqual(((enumerated.output.outputSchema.properties as Record<string, Doc>).data!.enum as string[]), expected);
  assert.deepEqual((identical.input!.inputSchema.properties as Record<string, Doc>).body, { type: 'string', maxLength: 10 });
  assert.deepEqual((identical.output!.outputSchema.properties as Record<string, Doc>).data, { type: 'string', maxLength: 10 });
});

test('records response wrapping in the HTTP binding and pack digest', () => {
  const item = { type: 'object', properties: { id: { type: 'string' } } };
  const read = (schema: Doc) => generateConnectPackFromOpenApi(baseSpec({ '/item': { get: { operationId: 'getItem', responses: { '200': ok(schema) } } } }));
  const nullable = read({ anyOf: [item, { type: 'null' }] });
  const unwrapped = read({ type: 'object', properties: { data: { anyOf: [item, { type: 'null' }] } }, required: ['data'] });
  const nullableHttp = tool(nullable.pack.tools, 'acme_billing_get_item').http;
  const unwrappedHttp = tool(unwrapped.pack.tools, 'acme_billing_get_item').http;
  assert.equal(nullableHttp.responseWrap, 'data');
  assert.equal(Object.hasOwn(unwrappedHttp, 'responseWrap'), false);
  assert.notDeepEqual(nullableHttp, unwrappedHttp);
  assert.notEqual(nullable.pack.packDigest, unwrapped.pack.packDigest);

  const { pack } = generateConnectPackFromOpenApi(baseSpec({
    '/bodyless': { delete: { operationId: 'removeItem', responses: { '204': ok() } } },
    '/mixed': { post: { operationId: 'upsertItem', responses: { '200': ok(item), '201': ok({ type: 'string' }), '204': ok() } } },
  }));
  assert.equal(tool(pack.tools, 'acme_billing_remove_item').http.responseWrap, 'status');
  const mixed = tool(pack.tools, 'acme_billing_upsert_item').http;
  assert.equal(mixed.responseWrap, undefined);
  assert.deepEqual(mixed.responseWraps, { '200': 'none', '201': 'data', '204': 'status' });
});

test('strips credential query parameters only on operations whose effective security uses them', () => {
  const { pack } = generateConnectPackFromOpenApi(baseSpec({
    '/secure': { get: { operationId: 'getSecure', security: [{ key: [] }], parameters: [{ name: 'key', in: 'query', schema: { type: 'string' } }], responses: { '200': ok() } } },
    '/public': { get: { operationId: 'getPublic', security: [], parameters: [{ name: 'key', in: 'query', required: true, schema: { type: 'string' } }], responses: { '200': ok() } } },
  }, { components: { securitySchemes: { key: { type: 'apiKey', in: 'query', name: 'key' } } } }));
  const secure = tool(pack.tools, 'acme_billing_get_secure');
  const open = tool(pack.tools, 'acme_billing_get_public');
  assert.deepEqual(secure.http.queryParams, []);
  assert.equal(Object.hasOwn(secure.inputSchema.properties as Doc, 'key'), false);
  assert.deepEqual(open.http.queryParams, ['key']);
  assert.deepEqual(open.inputSchema.required, ['key']);
});

test('skips operations that require only cookie-based API key security', () => {
  const { pack, report } = generateConnectPackFromOpenApi(baseSpec({
    '/cookie': { get: { operationId: 'getCookie', security: [{ session: [] }], responses: { '200': ok() } } },
    '/bearer': { get: { operationId: 'getBearer', security: [{ bearer: [] }], responses: { '200': ok() } } },
  }, { components: { securitySchemes: { session: { type: 'apiKey', in: 'cookie', name: 'sid' }, bearer: { type: 'http', scheme: 'bearer' } } } }));
  assert.deepEqual(pack.tools.map(entry => entry.operationId), ['getBearer']);
  assert.equal(tool(pack.tools, 'acme_billing_get_bearer').http.auth, 'required');
  assert.match(report.skippedOperations.find(entry => entry.operationId === 'getCookie')!.reason, /incompatible with pack authKind "api_key"/);
  assert.ok(report.warnings.some(message => /cookie-based API key security schemes are not supported/.test(message)), JSON.stringify(report.warnings));
});

test('infers types for constraint-only allOf members', () => {
  const arrays = roundTrip({ allOf: [{ type: 'array', items: { type: 'string' } }, { minItems: 1 }] });
  assert.ok(arrays.input, JSON.stringify(arrays.reasons));
  assert.deepEqual((arrays.input.inputSchema.properties as Record<string, Doc>).body, { type: 'array', items: { type: 'string', maxLength: 4096 }, minItems: 1, maxItems: 1000 });
  assert.equal(arrays.warnings.some(message => /untyped schema/.test(message)), false, JSON.stringify(arrays.warnings));
  const integers = roundTrip({ allOf: [{ type: 'integer' }, { minimum: 1 }] });
  assert.ok(integers.input, JSON.stringify(integers.reasons));
  assert.deepEqual((integers.input.inputSchema.properties as Record<string, Doc>).body, { type: 'integer', minimum: 1 });
});

test('unions a thousand distinct scalar output variants in one pass', () => {
  const variants = Array.from({ length: 1000 }, (_, index) => (index % 2 ? { type: 'string', const: `v${index}` } : { type: 'integer', const: index }));
  const started = Date.now();
  const { pack, report } = generateConnectPackFromOpenApi(baseSpec({ '/v': { get: { operationId: 'getV', responses: { '200': ok({ anyOf: variants }) } } } }));
  assert.ok(Date.now() - started < 2000, 'output union must stay linear');
  const data = (tool(pack.tools, 'acme_billing_get_v').outputSchema.properties as Record<string, Doc>).data!;
  assert.deepEqual(report.skippedOperations, []);
  assert.equal((data.enum as unknown[]).length, 1000);
  assert.deepEqual(data.type, ['string', 'integer']);
});

test('skips patterned strings whose minLength exceeds the pattern match limit', () => {
  const result = roundTrip({ type: 'string', minLength: 5000, maxLength: 6000, pattern: '^a' });
  assert.equal(result.input, undefined);
  assert.equal(result.output, undefined);
  assert.match(result.reasons.sendShape!, /pattern cannot match strings longer than 4096 characters/);
  assert.match(result.reasons.readShape!, /pattern cannot match strings longer than 4096 characters/);
});

test('unions output object variants with prototype-named properties', () => {
  const result = roundTrip({ anyOf: [{ type: 'object', properties: { id: { type: 'string' } } }, { type: 'object', properties: { toString: { type: 'string' } } }] });
  assert.ok(result.output, JSON.stringify(result.reasons));
  const schema = result.output.outputSchema;
  assert.deepEqual(Object.keys(schema.properties as Doc), ['id', 'toString']);
  assert.deepEqual((schema.properties as Record<string, Doc>).toString, { type: 'string', maxLength: 4096 });
  assert.equal(matchesJsonSchema({ toString: 'x' }, schema), true);
  assert.equal(matchesJsonSchema({ id: 'a', toString: 'b' }, schema), true);
  assert.equal(matchesJsonSchema({ toString: 1 }, schema), false);
});

test('treats operations without security as anonymous when another operation declares security', () => {
  const { pack } = generateConnectPackFromOpenApi(baseSpec({
    '/secure': { get: { operationId: 'getSecure', security: [{ queryKey: [] }], responses: { '200': ok() } } },
    '/lookup': { get: { operationId: 'lookup', parameters: [{ name: 'key', in: 'query', required: true, schema: { type: 'string' } }], responses: { '200': ok() } } },
  }, { components: { securitySchemes: { queryKey: { type: 'apiKey', in: 'query', name: 'key' } } } }));
  const secure = tool(pack.tools, 'acme_billing_get_secure');
  const lookup = tool(pack.tools, 'acme_billing_lookup');
  assert.equal(secure.http.auth, 'required');
  assert.deepEqual(secure.http.authSchemes, [{ scheme: 'queryKey', type: 'apiKey', in: 'query', name: 'key' }]);
  assert.deepEqual(lookup.http.queryParams, ['key']);
  assert.deepEqual(lookup.inputSchema.required, ['key']);
  assert.equal(lookup.http.auth, 'none');
  assert.equal(Object.hasOwn(lookup.http, 'authSchemes'), false);
});

test('keeps untyped validation keywords applicable to every JSON type', () => {
  const overlapping = roundTrip({ oneOf: [{ type: 'string' }, { minimum: 1 }] });
  assert.equal(overlapping.input, undefined);
  assert.match(overlapping.reasons.sendShape!, /overlapping types/);
  const nullable = roundTrip({ allOf: [{ type: ['string', 'null'] }, { maxLength: 5 }] });
  assert.ok(nullable.input, JSON.stringify(nullable.reasons));
  const body = (nullable.input.inputSchema.properties as Record<string, Doc>).body!;
  assert.deepEqual(body, { type: ['string', 'null'], maxLength: 5 });
  assert.equal(matchesJsonSchema(null, body), true);
  assert.equal(matchesJsonSchema('abc', body), true);
  assert.equal(matchesJsonSchema('abcdef', body), false);
  const objects = roundTrip({ allOf: [{ type: 'object', properties: { id: { type: 'string' } } }, { minimum: 1 }] });
  assert.ok(objects.input, JSON.stringify(objects.reasons));
  assert.deepEqual(Object.keys((objects.input.inputSchema.properties as Record<string, Doc>).body!.properties as Doc), ['id']);
});

test('keeps anyOf object branches with different additionalProperties distinct regardless of order', () => {
  const low = { type: 'object', additionalProperties: { type: 'integer', minimum: 0 } };
  const high = { type: 'object', additionalProperties: { type: 'integer', minimum: 10 } };
  const forward = roundTrip({ anyOf: [low, high] });
  const reverse = roundTrip({ anyOf: [high, low] });
  assert.equal(forward.input, undefined);
  assert.equal(reverse.input, undefined);
  assert.match(forward.reasons.sendShape!, /multiple object or array variants/);
  assert.match(reverse.reasons.sendShape!, /multiple object or array variants/);
  assert.ok(forward.output && reverse.output);
  assert.equal(forward.output.schemaHash, reverse.output.schemaHash);
  assert.deepEqual(forward.output.outputSchema, reverse.output.outputSchema);
});

test('allows a literal "$ref" property name while still rejecting remote $ref schemas', () => {
  const withProperty = (property: Doc): Doc => baseSpec({
    '/things': { post: { operationId: 'createThing', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { $ref: property }, required: ['$ref'] } } } }, responses: { '204': { description: 'done' } } } },
  });
  const { pack } = generateConnectPackFromOpenApi(withProperty({ type: 'string', example: { $ref: 'https://example.com/data' } }));
  const body = (tool(pack.tools, 'acme_billing_create_thing').inputSchema.properties as Record<string, Doc>).body!;
  assert.deepEqual(Object.keys(body.properties as Doc), ['$ref']);
  assert.equal(matchesJsonSchema({ $ref: 'abc' }, body), true);
  assert.throws(() => generateConnectPackFromOpenApi(withProperty({ $ref: 'https://example.com/schema.json' })), /External or remote \$ref is not allowed/);
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec({ '/x': { get: { responses: { '200': ok({ $ref: 'other.yaml#/Thing' }) } } } })), /External or remote \$ref is not allowed/);
  assert.throws(() => generateConnectPackFromOpenApi(baseSpec({ '/x': { get: { responses: { '200': ok() } } } }, { components: { schemas: { Thing: { $ref: 'https://example.com/thing.json' } } } })), /External or remote \$ref is not allowed/);
});

test('resolves local $ref entries in components.securitySchemes', () => {
  const { pack, report } = generateConnectPackFromOpenApi(baseSpec({
    '/items': { get: { operationId: 'listItems', security: [{ primary: [] }], parameters: [{ name: 'X-Custom-Key', in: 'header', schema: { type: 'string' } }, { name: 'limit', in: 'query', schema: { type: 'integer' } }], responses: { '200': ok() } } },
  }, {
    components: {
      securitySchemes: {
        primary: { $ref: '#/components/securitySchemes/baseKey' },
        baseKey: { type: 'apiKey', in: 'header', name: 'X-Custom-Key' },
        looped: { $ref: '#/components/securitySchemes/looped' },
      },
    },
  }));
  assert.equal(pack.authKind, 'api_key');
  const items = tool(pack.tools, 'acme_billing_list_items');
  assert.equal(items.http.auth, 'required');
  assert.deepEqual(items.http.authSchemes, [{ scheme: 'primary', type: 'apiKey', in: 'header', name: 'X-Custom-Key' }]);
  assert.deepEqual(items.http.headerParams, []);
  assert.deepEqual(Object.keys(items.inputSchema.properties as Doc), ['limit']);
  assert.ok(report.warnings.some(message => /security scheme "looped" ignored: Recursive \$ref cycle/.test(message)), JSON.stringify(report.warnings));
});
