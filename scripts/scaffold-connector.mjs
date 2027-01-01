#!/usr/bin/env node
/**
 * Community Connector Scaffold SDK (`scripts/scaffold-connector.mjs`).
 *
 * Generates a closed-schema connector implementation, a `schemaHash`-pinned
 * descriptor file compatible with `packages/extensions/src/connectors/top25.ts`,
 * and a runnable behavioral contract test suite (positive, negative, upstream
 * error/redirect refusal, resource-ID mismatch, and unconfigured fail-closed).
 *
 * Usage:
 *   node scripts/scaffold-connector.mjs --provider <slug> --display-name "<Name>" --out <dir>
 *     [--base-url <https-url>] [--auth api_key|oauth2] [--category commerce|...] [--force]
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VALID_PROVIDER_RE = /^[a-z][a-z0-9_]{1,30}$/;
const VALID_AUTH_KINDS = new Set(['api_key', 'oauth2']);
const VALID_CATEGORIES = new Set([
  'commerce',
  'payments',
  'messaging',
  'support',
  'marketing',
  'engineering',
  'crm',
  'data',
  'operations',
]);

function toPascalCase(slug) {
  return slug
    .split('_')
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('');
}

function toUpperSnake(slug) {
  return slug.toUpperCase();
}

function validateOptions(raw) {
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
  if (!VALID_PROVIDER_RE.test(provider)) {
    throw new Error(
      `Invalid --provider "${provider}". Expected lowercase snake_case matching ${VALID_PROVIDER_RE} (2-31 chars).`,
    );
  }
  const displayName = typeof raw.displayName === 'string' ? raw.displayName.trim() : '';
  if (!displayName || displayName.length > 80 || /[\r\n\x00-\x1f\x7f]/.test(displayName)) {
    throw new Error('Invalid --display-name. Expected a non-empty single-line string up to 80 characters.');
  }
  const outDir = typeof raw.outDir === 'string' ? raw.outDir.trim() : '';
  if (!outDir) {
    throw new Error('--out <dir> is required.');
  }
  const authKind = typeof raw.authKind === 'string' && raw.authKind.trim() ? raw.authKind.trim() : 'api_key';
  if (!VALID_AUTH_KINDS.has(authKind)) {
    throw new Error(`Invalid --auth "${authKind}". Allowed values: ${[...VALID_AUTH_KINDS].join(', ')}.`);
  }
  const category = typeof raw.category === 'string' && raw.category.trim() ? raw.category.trim() : 'commerce';
  if (!VALID_CATEGORIES.has(category)) {
    throw new Error(`Invalid --category "${category}". Allowed values: ${[...VALID_CATEGORIES].join(', ')}.`);
  }
  const defaultBaseUrl = `https://api.${provider.replace(/_/g, '-')}.example.com/v1`;
  const baseUrlRaw = typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? raw.baseUrl.trim() : defaultBaseUrl;
  let parsedBase;
  try {
    parsedBase = new URL(baseUrlRaw);
  } catch {
    throw new Error(`Invalid --base-url "${baseUrlRaw}". Must be a valid HTTPS URL.`);
  }
  if (parsedBase.protocol !== 'https:') {
    throw new Error(`Invalid --base-url "${baseUrlRaw}". Protocol must be https://.`);
  }
  const baseUrl = baseUrlRaw.replace(/\/+$/, '');
  return { provider, displayName, outDir: path.resolve(outDir), authKind, category, baseUrl, force: Boolean(raw.force) };
}

function renderDescriptorFile({ provider, displayName, authKind, category }) {
  const upper = toUpperSnake(provider);
  return `/**
 * Exact \`connect-tool-digest/v1\` schemaHash-pinned connector descriptor for ${displayName}.
 * Drop-in compatible with \`packages/extensions/src/connectors/top25.ts\`.
 */
import { createHash } from 'node:crypto';

export const CONNECT_TOOL_DIGEST_ALGORITHM = 'connect-tool-digest/v1';
const PINNED_TOOL_FIELDS = ['name', 'description', 'inputSchema', 'outputSchema', 'annotations'];

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalizeJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error('Connect tool descriptor JSON requires safe integers.');
    }
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return \`[\${value.map(canonicalizeJson).join(',')}]\`;
  if (typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort(compareCodeUnits);
    return \`{\${keys.map((key) => \`\${JSON.stringify(key)}:\${canonicalizeJson(value[key])}\`).join(',')}}\`;
  }
  throw new Error(\`Unsupported JSON value type: \${typeof value}\`);
}

export function computeToolDigest(tool) {
  if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name.trim()) {
    throw new Error('Tool descriptor requires a non-empty name.');
  }
  const pinned = {};
  for (const field of PINNED_TOOL_FIELDS) {
    if (Object.hasOwn(tool, field) && tool[field] !== undefined) {
      pinned[field] = tool[field];
    }
  }
  const hex = createHash('sha256').update(canonicalizeJson(pinned), 'utf8').digest('hex');
  return \`sha256:\${hex}\`;
}

function buildTool(spec) {
  const annotations = {
    readOnlyHint: spec.sideEffects === 'none',
    destructiveHint: spec.defaultRisk === 'high' && spec.sideEffects !== 'none',
    idempotentHint: spec.sideEffects !== 'non_idempotent',
    openWorldHint: true,
  };
  const schemaHash = computeToolDigest({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    outputSchema: spec.outputSchema,
    annotations,
  });
  return {
    ...spec,
    annotations,
    schemaHash,
  };
}

export const ${upper}_CONNECTOR_DESCRIPTOR = {
  slug: ${JSON.stringify(provider)},
  name: ${JSON.stringify(displayName)},
  category: ${JSON.stringify(category)},
  authKind: ${JSON.stringify(authKind)},
  description: ${JSON.stringify(`Read and create records in ${displayName} through bounded, fail-closed MCP tools.`)},
  supportsPolling: false,
  tools: [
    buildTool({
      name: ${JSON.stringify(`${provider}_get_record`)},
      title: ${JSON.stringify(`Get ${displayName} record`)},
      description: ${JSON.stringify(`Fetch a single ${displayName} record by record_id.`)},
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: {
        type: 'object',
        properties: {
          record_id: { type: 'string', minLength: 1, maxLength: 64 },
        },
        required: ['record_id'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          record_id: { type: 'string', minLength: 1, maxLength: 64 },
          status: { type: 'string', minLength: 1, maxLength: 64 },
          external_id: { type: ['string', 'null'], maxLength: 128 },
        },
        required: ['record_id', 'status'],
        additionalProperties: false,
      },
    }),
    buildTool({
      name: ${JSON.stringify(`${provider}_create_record`)},
      title: ${JSON.stringify(`Create ${displayName} record`)},
      description: ${JSON.stringify(`Create a new ${displayName} record with Idempotency-Key forwarding and resource verification.`)},
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'standard',
      inputSchema: {
        type: 'object',
        properties: {
          external_id: { type: 'string', minLength: 1, maxLength: 128 },
          note: { type: 'string', minLength: 1, maxLength: 500 },
        },
        required: ['external_id', 'note'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          record_id: { type: 'string', minLength: 1, maxLength: 64 },
          external_id: { type: 'string', minLength: 1, maxLength: 128 },
          status: { type: 'string', minLength: 1, maxLength: 64 },
        },
        required: ['record_id', 'external_id', 'status'],
        additionalProperties: false,
      },
    }),
  ],
};
`;
}

function renderConnectorFile({ provider, displayName, authKind, baseUrl }) {
  const pascal = toPascalCase(provider);
  const credentialField = authKind === 'oauth2' ? 'accessToken' : 'apiKey';
  return `/**
 * Closed-schema connector implementation for ${displayName} (\`${provider}\`).
 * Enforces:
 * - Closed input validation (\`additionalProperties: false\`)
 * - Safe URL path encoding and base-URL origin/path containment
 * - Bounded HTTP client (\`redirect: 'error'\`, timeout, streamed byte limit)
 * - Fail-closed upstream HTTP/non-JSON error handling without leaking secrets
 * - Fail-closed resource-ID verification against upstream responses
 * - Fail-closed PROVIDER_UNCONFIGURED (503) when credentials are absent
 */

const PROVIDER = ${JSON.stringify(provider)};
const DEFAULT_BASE_URL = ${JSON.stringify(baseUrl)};

export class ConnectorError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'ConnectorError';
    this.code = code;
    this.provider = options.provider ?? PROVIDER;
    if (options.status !== undefined) this.status = options.status;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertClosedKeys(args, allowedKeys, toolName) {
  if (!isRecord(args)) {
    throw new ConnectorError('INVALID_ARGUMENTS', \`\${toolName}: arguments must be a JSON object\`);
  }
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new ConnectorError('INVALID_ARGUMENTS', \`\${toolName}: unexpected argument "\${key}"\`);
    }
  }
}

function requireNonEmptyString(args, field, maxLength, toolName) {
  const value = args[field];
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw new ConnectorError(
      'INVALID_ARGUMENTS',
      \`\${toolName}: "\${field}" must be a non-empty string up to \${maxLength} chars\`,
    );
  }
  return value.trim();
}

export function encodeSafePathSegment(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 256) {
    throw new ConnectorError('INVALID_ARGUMENTS', \`\${PROVIDER} path segment must be a non-empty string\`);
  }
  let candidate = raw;
  for (let round = 0; round < 3; round += 1) {
    if (
      candidate === '.' ||
      candidate === '..' ||
      candidate.includes('..') ||
      /[\\/?#\\\\\\x00-\\x1f\\x7f]/.test(candidate)
    ) {
      throw new ConnectorError('INVALID_ARGUMENTS', \`\${PROVIDER} path segment contains forbidden characters\`);
    }
    if (!candidate.includes('%')) break;
    let decoded;
    try {
      decoded = decodeURIComponent(candidate);
    } catch {
      throw new ConnectorError('INVALID_ARGUMENTS', \`\${PROVIDER} path segment contains malformed percent-encoding\`);
    }
    if (decoded === candidate) break;
    if (round === 2) {
      throw new ConnectorError('INVALID_ARGUMENTS', \`\${PROVIDER} path segment contains excessive percent-encoding\`);
    }
    candidate = decoded;
  }
  return encodeURIComponent(raw);
}

export function assertUrlWithinBase(baseUrl, resolvedUrl) {
  const base = new URL(baseUrl);
  if (resolvedUrl.origin !== base.origin) {
    throw new ConnectorError('INVALID_ARGUMENTS', \`\${PROVIDER} request URL escaped configured origin\`);
  }
  const basePathNoSlash = base.pathname.replace(/\\/+$/, '');
  if (
    basePathNoSlash.length > 0 &&
    resolvedUrl.pathname !== basePathNoSlash &&
    !resolvedUrl.pathname.startsWith(\`\${basePathNoSlash}/\`)
  ) {
    throw new ConnectorError('INVALID_ARGUMENTS', \`\${PROVIDER} request URL escaped configured base path\`);
  }
}

export async function boundedHttpFetch(url, init, ctx = {}) {
  const timeoutMs = Number.isInteger(ctx.timeoutMs) && ctx.timeoutMs > 0 ? ctx.timeoutMs : 10_000;
  const maxResponseBytes =
    Number.isInteger(ctx.maxResponseBytes) && ctx.maxResponseBytes > 0 ? ctx.maxResponseBytes : 1_048_576;
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (ctx.signal) signals.push(ctx.signal);
  const signal = AbortSignal.any(signals);

  let response;
  try {
    response = await fetchImpl(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      redirect: 'error',
      signal,
    });
  } catch (error) {
    if (error && typeof error === 'object' && error.name === 'TimeoutError') {
      throw new ConnectorError('UPSTREAM_TIMEOUT', \`\${PROVIDER} upstream request timed out\`, { status: 504 });
    }
    throw new ConnectorError('UPSTREAM_NETWORK_ERROR', \`\${PROVIDER} upstream network or redirect error\`, { status: 502 });
  }

  if (response.status >= 300 && response.status < 400) {
    throw new ConnectorError('UPSTREAM_HTTP_ERROR', \`\${PROVIDER} refused unexpected redirect HTTP \${response.status}\`, {
      status: response.status,
    });
  }

  const reader = response.body?.getReader?.();
  let bytes;
  if (reader) {
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxResponseBytes) {
        await reader.cancel().catch(() => {});
        throw new ConnectorError(
          'RESPONSE_TOO_LARGE',
          \`\${PROVIDER} response exceeded \${maxResponseBytes} byte limit\`,
          { status: 502 },
        );
      }
      chunks.push(Buffer.from(value));
    }
    bytes = Buffer.concat(chunks);
  } else {
    const textFallback = await response.text();
    bytes = Buffer.from(textFallback, 'utf8');
    if (bytes.byteLength > maxResponseBytes) {
      throw new ConnectorError(
        'RESPONSE_TOO_LARGE',
        \`\${PROVIDER} response exceeded \${maxResponseBytes} byte limit\`,
        { status: 502 },
      );
    }
  }

  const text = bytes.toString('utf8');
  let json = undefined;
  if (text.trim().length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { status: response.status, ok: response.ok, headers: response.headers, text, json };
}

function assertUpstreamOk(response, action) {
  if (!response.ok) {
    throw new ConnectorError(
      'UPSTREAM_HTTP_ERROR',
      \`\${PROVIDER} \${action} failed with HTTP \${response.status}\`,
      { status: response.status },
    );
  }
}

function assertMatchingResourceId(expectedId, returnedId, fieldName, action, status) {
  const actual =
    typeof returnedId === 'string'
      ? returnedId.trim()
      : typeof returnedId === 'number' && Number.isSafeInteger(returnedId)
        ? String(returnedId)
        : '';
  if (!actual || actual !== expectedId) {
    throw new ConnectorError(
      'UPSTREAM_ERROR',
      \`\${PROVIDER} \${action} returned mismatched \${fieldName} (expected "\${expectedId}", got "\${actual || '(missing)'}")\`,
      { status },
    );
  }
}

function resolveCredential(config) {
  const secret = typeof config?.${credentialField} === 'string' ? config.${credentialField}.trim() : '';
  if (!secret) {
    throw new ConnectorError(
      'PROVIDER_UNCONFIGURED',
      \`\${PROVIDER} provider is not configured (missing ${credentialField})\`,
      { status: 503 },
    );
  }
  return secret;
}

export function create${pascal}Handlers(config) {
  const baseUrl = (typeof config?.baseUrl === 'string' && config.baseUrl.trim()
    ? config.baseUrl.trim()
    : DEFAULT_BASE_URL
  ).replace(/\\/+$/, '');

  const buildHeaders = (secret, extra = {}) => ({
    accept: 'application/json',
    authorization: \`Bearer \${secret}\`,
    ...extra,
  });

  return {
    async ${provider}_get_record(args, ctx = {}) {
      const secret = resolveCredential(config);
      assertClosedKeys(args, new Set(['record_id']), ${JSON.stringify(`${provider}_get_record`)});
      const recordId = requireNonEmptyString(args, 'record_id', 64, ${JSON.stringify(`${provider}_get_record`)});
      const encodedId = encodeSafePathSegment(recordId);
      const url = new URL(\`\${baseUrl}/records/\${encodedId}\`);
      assertUrlWithinBase(baseUrl, url);

      const response = await boundedHttpFetch(
        url.toString(),
        { method: 'GET', headers: buildHeaders(secret) },
        ctx,
      );
      assertUpstreamOk(response, ${JSON.stringify(`${provider}_get_record`)});
      if (!isRecord(response.json)) {
        throw new ConnectorError('UPSTREAM_HTTP_ERROR', \`\${PROVIDER} returned non-JSON body\`, {
          status: response.status,
        });
      }

      const returnedId = response.json.record_id ?? response.json.id;
      assertMatchingResourceId(recordId, returnedId, 'record_id', ${JSON.stringify(`${provider}_get_record`)}, response.status);

      const status = typeof response.json.status === 'string' && response.json.status.trim()
        ? response.json.status.trim()
        : '';
      if (!status) {
        throw new ConnectorError('UPSTREAM_ERROR', \`\${PROVIDER} response missing status\`, {
          status: response.status,
        });
      }

      const externalId =
        response.json.external_id === null || response.json.external_id === undefined
          ? null
          : String(response.json.external_id);
      return {
        record_id: recordId,
        status,
        external_id: externalId,
      };
    },

    async ${provider}_create_record(args, ctx = {}) {
      const secret = resolveCredential(config);
      assertClosedKeys(args, new Set(['external_id', 'note']), ${JSON.stringify(`${provider}_create_record`)});
      const externalId = requireNonEmptyString(args, 'external_id', 128, ${JSON.stringify(`${provider}_create_record`)});
      const note = requireNonEmptyString(args, 'note', 500, ${JSON.stringify(`${provider}_create_record`)});
      const url = new URL(\`\${baseUrl}/records\`);
      assertUrlWithinBase(baseUrl, url);

      const extraHeaders = { 'content-type': 'application/json' };
      if (typeof ctx.idempotencyKey === 'string' && ctx.idempotencyKey.trim()) {
        extraHeaders['idempotency-key'] = ctx.idempotencyKey.trim();
      }

      const response = await boundedHttpFetch(
        url.toString(),
        {
          method: 'POST',
          headers: buildHeaders(secret, extraHeaders),
          body: JSON.stringify({ external_id: externalId, note }),
        },
        ctx,
      );
      assertUpstreamOk(response, ${JSON.stringify(`${provider}_create_record`)});
      if (!isRecord(response.json)) {
        throw new ConnectorError('UPSTREAM_HTTP_ERROR', \`\${PROVIDER} returned non-JSON body\`, {
          status: response.status,
        });
      }

      const rawRecordId = response.json.record_id ?? response.json.id;
      const recordId =
        typeof rawRecordId === 'string'
          ? rawRecordId.trim()
          : typeof rawRecordId === 'number' && Number.isSafeInteger(rawRecordId)
            ? String(rawRecordId)
            : '';
      if (!recordId) {
        throw new ConnectorError('UPSTREAM_ERROR', \`\${PROVIDER} create response missing record_id\`, {
          status: response.status,
        });
      }
      assertMatchingResourceId(
        externalId,
        response.json.external_id,
        'external_id',
        ${JSON.stringify(`${provider}_create_record`)},
        response.status,
      );

      const status = typeof response.json.status === 'string' && response.json.status.trim()
        ? response.json.status.trim()
        : 'created';
      return {
        record_id: recordId,
        external_id: externalId,
        status,
      };
    },
  };
}
`;
}

function renderTestFile({ provider, displayName, authKind }) {
  const pascal = toPascalCase(provider);
  const upper = toUpperSnake(provider);
  const credentialField = authKind === 'oauth2' ? 'accessToken' : 'apiKey';
  return `/**
 * Behavioral contract test suite for the ${displayName} (\`${provider}\`) connector.
 * Runs completely offline against a local loopback node:http mock server.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { ${upper}_CONNECTOR_DESCRIPTOR, computeToolDigest } from './${provider}.descriptor.mjs';
import { ConnectorError, create${pascal}Handlers } from './${provider}.connector.mjs';

async function withMockServer(handler, fn) {
  let requestCount = 0;
  const server = http.createServer((req, res) => {
    requestCount += 1;
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn({
      baseUrl: \`http://127.0.0.1:\${port}/v1\`,
      getRequestCount: () => requestCount,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('${provider} descriptor pins closed schemas, 4-flag annotations, and exact schemaHash', () => {
  assert.equal(${upper}_CONNECTOR_DESCRIPTOR.slug, ${JSON.stringify(provider)});
  assert.equal(${upper}_CONNECTOR_DESCRIPTOR.tools.length, 2);
  for (const tool of ${upper}_CONNECTOR_DESCRIPTOR.tools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.outputSchema.additionalProperties, false);
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
    assert.equal(typeof tool.annotations.destructiveHint, 'boolean');
    assert.equal(typeof tool.annotations.idempotentHint, 'boolean');
    assert.equal(typeof tool.annotations.openWorldHint, 'boolean');
    assert.match(tool.schemaHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(tool.schemaHash, computeToolDigest(tool));
  }
});

test('${provider} positive read and write contract forwards auth and Idempotency-Key', async () => {
  const seen = [];
  await withMockServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.method === 'GET' && req.url === '/v1/records/rec_101') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'rec_101', status: 'active', external_id: 'ext_101' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/records') {
      const parsed = JSON.parse(body);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'rec_202', external_id: parsed.external_id, status: 'created' }));
      return;
    }
    res.writeHead(404);
    res.end();
  }, async ({ baseUrl }) => {
    const handlers = create${pascal}Handlers({ ${credentialField}: 'tok_test_secret_1234', baseUrl });
    const fetched = await handlers.${provider}_get_record({ record_id: 'rec_101' });
    assert.deepEqual(fetched, { record_id: 'rec_101', status: 'active', external_id: 'ext_101' });

    const created = await handlers.${provider}_create_record(
      { external_id: 'ord_999', note: 'Sync order #999' },
      { idempotencyKey: 'idem_ord_999' },
    );
    assert.deepEqual(created, { record_id: 'rec_202', external_id: 'ord_999', status: 'created' });
    assert.equal(seen[0].headers.authorization, 'Bearer tok_test_secret_1234');
    assert.equal(seen[1].headers['idempotency-key'], 'idem_ord_999');
  });
});

test('${provider} rejects invalid arguments and path traversal with zero HTTP requests', async () => {
  await withMockServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'unexpected', status: 'ok' }));
  }, async ({ baseUrl, getRequestCount }) => {
    const handlers = create${pascal}Handlers({ ${credentialField}: 'tok_test_secret_1234', baseUrl });
    await assert.rejects(
      () => handlers.${provider}_get_record({ record_id: 'rec_1', extra: 'disallowed' }),
      (err) => err instanceof ConnectorError && err.code === 'INVALID_ARGUMENTS',
    );
    for (const badId of ['../secret', '%2e%2e', 'rec_1?admin=1', 'rec_1#frag', 'rec_1\\r\\nX-Test: 1']) {
      await assert.rejects(
        () => handlers.${provider}_get_record({ record_id: badId }),
        (err) => err instanceof ConnectorError && err.code === 'INVALID_ARGUMENTS',
      );
    }
    assert.equal(getRequestCount(), 0);
  });
});

test('${provider} fails closed on upstream HTTP errors, redirects, non-JSON, and oversized bodies without leaking secrets', async () => {
  const secretValue = 'super_secret_token_never_leak_987654';
  await withMockServer((req, res) => {
    if (req.url === '/v1/records/err_401') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized', echo: secretValue }));
      return;
    }
    if (req.url === '/v1/records/err_302') {
      res.writeHead(302, { location: 'https://evil.example.com/steal' });
      res.end();
      return;
    }
    if (req.url === '/v1/records/err_text') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('<html>not json</html>');
      return;
    }
    if (req.url === '/v1/records/err_big') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'err_big', status: 'ok', pad: 'x'.repeat(4096) }));
      return;
    }
    res.writeHead(500);
    res.end();
  }, async ({ baseUrl }) => {
    const handlers = create${pascal}Handlers({ ${credentialField}: secretValue, baseUrl });

    await assert.rejects(
      () => handlers.${provider}_get_record({ record_id: 'err_401' }),
      (err) =>
        err instanceof ConnectorError &&
        err.code === 'UPSTREAM_HTTP_ERROR' &&
        err.status === 401 &&
        !err.message.includes(secretValue),
    );
    await assert.rejects(
      () => handlers.${provider}_get_record({ record_id: 'err_302' }),
      (err) =>
        err instanceof ConnectorError &&
        (err.code === 'UPSTREAM_NETWORK_ERROR' || err.code === 'UPSTREAM_HTTP_ERROR') &&
        !err.message.includes(secretValue),
    );
    await assert.rejects(
      () => handlers.${provider}_get_record({ record_id: 'err_text' }),
      (err) => err instanceof ConnectorError && err.code === 'UPSTREAM_HTTP_ERROR',
    );
    await assert.rejects(
      () => handlers.${provider}_get_record({ record_id: 'err_big' }, { maxResponseBytes: 512 }),
      (err) => err instanceof ConnectorError && err.code === 'RESPONSE_TOO_LARGE',
    );
  });
});

test('${provider} fails closed when upstream returns a mismatched resource ID', async () => {
  await withMockServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'rec_wrong_999', status: 'active' }));
      return;
    }
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'rec_202', external_id: 'ord_wrong_999', status: 'created' }));
  }, async ({ baseUrl }) => {
    const handlers = create${pascal}Handlers({ ${credentialField}: 'tok_test_secret_1234', baseUrl });
    await assert.rejects(
      () => handlers.${provider}_get_record({ record_id: 'rec_123' }),
      (err) => err instanceof ConnectorError && err.code === 'UPSTREAM_ERROR',
    );
    await assert.rejects(
      () => handlers.${provider}_create_record({ external_id: 'ord_123', note: 'hello' }),
      (err) => err instanceof ConnectorError && err.code === 'UPSTREAM_ERROR',
    );
  });
});

test('${provider} fails closed with PROVIDER_UNCONFIGURED (503) when unconfigured', async () => {
  await withMockServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'rec_1', status: 'active' }));
  }, async ({ baseUrl, getRequestCount }) => {
    const handlers = create${pascal}Handlers({ baseUrl });
    await assert.rejects(
      () => handlers.${provider}_get_record({ record_id: 'rec_1' }),
      (err) => err instanceof ConnectorError && err.code === 'PROVIDER_UNCONFIGURED' && err.status === 503,
    );
    await assert.rejects(
      () => handlers.${provider}_create_record({ external_id: 'ord_1', note: 'hello' }),
      (err) => err instanceof ConnectorError && err.code === 'PROVIDER_UNCONFIGURED' && err.status === 503,
    );
    assert.equal(getRequestCount(), 0);
  });
});
`;
}

export function scaffoldConnector(rawOptions) {
  const opts = validateOptions(rawOptions);

  const descriptorPath = path.join(opts.outDir, `${opts.provider}.descriptor.mjs`);
  const connectorPath = path.join(opts.outDir, `${opts.provider}.connector.mjs`);
  const testPath = path.join(opts.outDir, `${opts.provider}.test.mjs`);
  const targetPaths = [descriptorPath, connectorPath, testPath];

  const existingFiles = targetPaths.filter((filePath) => existsSync(filePath));
  if (existingFiles.length > 0 && !opts.force) {
    throw new Error(
      `Refusing to overwrite existing scaffold file(s): ${existingFiles.join(', ')}. Re-run with --force to overwrite.`,
    );
  }

  mkdirSync(opts.outDir, { recursive: true });

  writeFileSync(descriptorPath, renderDescriptorFile(opts), 'utf8');
  writeFileSync(connectorPath, renderConnectorFile(opts), 'utf8');
  writeFileSync(testPath, renderTestFile(opts), 'utf8');

  return {
    provider: opts.provider,
    displayName: opts.displayName,
    authKind: opts.authKind,
    category: opts.category,
    baseUrl: opts.baseUrl,
    outDir: opts.outDir,
    files: [descriptorPath, connectorPath, testPath],
  };
}

function parseCliArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--provider') parsed.provider = argv[++i];
    else if (arg === '--display-name') parsed.displayName = argv[++i];
    else if (arg === '--out') parsed.outDir = argv[++i];
    else if (arg === '--base-url') parsed.baseUrl = argv[++i];
    else if (arg === '--auth') parsed.authKind = argv[++i];
    else if (arg === '--category') parsed.category = argv[++i];
    else if (arg === '--force') parsed.force = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return parsed;
}

function printHelp() {
  console.log(`Community Connector Scaffold SDK

Usage:
  node scripts/scaffold-connector.mjs --provider <slug> --display-name "<Name>" --out <dir> [options]

Options:
  --provider <slug>       Lowercase snake_case provider slug (e.g. shipbob, acme_erp)
  --display-name <name>   Human-readable provider name (e.g. "ShipBob")
  --out <dir>             Output directory for generated descriptor, connector, and contract tests
  --base-url <https-url>  Optional HTTPS API base URL
  --auth <kind>           Auth kind: api_key (default) or oauth2
  --category <category>   Connector category (default: commerce)
  --force                 Overwrite existing target files (default refuses overwrite fail-closed)
  -h, --help              Show this help message
`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.help) {
      printHelp();
      process.exit(0);
    }
    const result = scaffoldConnector(args);
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  } catch (error) {
    console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
