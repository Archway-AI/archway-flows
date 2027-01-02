import { randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import {
  CONNECT_TOOL_DIGEST_ALGORITHM,
  computeConnectorDigest,
  isObject,
  matchesJsonSchema,
} from '@archwayai/flows-extensions';
import { buildCommerceToolRegistry, type CommerceToolRegistry } from './registry.js';
import {
  CommerceMcpError,
  type CommerceMcpConfig,
  type CredentialBrokerEntry,
} from './types.js';

const PROTOCOL_VERSION = '2025-03-26';
const SERVER_NAME = 'archway-commerce-mcp';
const SERVER_VERSION = '0.1.0';
const VALID_ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const VALID_PROFILE_RE = /^[a-z][a-z0-9_-]{1,62}$/;
const VALID_CRED_KEY_RE = /^[A-Za-z][A-Za-z0-9_.:/-]{0,127}$/;

function timingSafeBearerMatch(header: string | undefined, expectedToken: string): boolean {
  if (!header) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) return false;
  const provided = Buffer.from(match[1]!, 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function hostMatchesPattern(targetHost: string, pattern: string): boolean {
  const host = targetHost.trim().replace(/\.$/, '').toLowerCase();
  const norm = pattern.trim().replace(/\.$/, '').toLowerCase();
  if (!host || !norm) return false;
  if (norm.startsWith('*.')) {
    const suffix = norm.slice(1);
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === norm;
}

function findCredential(
  entries: readonly CredentialBrokerEntry[],
  profileSlug: string,
  credentialKey: string,
): CredentialBrokerEntry | undefined {
  return (
    entries.find(e => e.profileSlug === profileSlug && e.credentialKey === credentialKey) ??
    entries.find(e => e.profileSlug === undefined && e.credentialKey === credentialKey)
  );
}

async function readBoundedBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLength = req.headers['content-length'];
  if (contentLength !== undefined && (!/^\d+$/.test(contentLength) || Number(contentLength) > maxBytes)) {
    req.resume();
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk as Uint8Array);
    size += buf.length;
    if (size > maxBytes) {
      req.resume();
      throw new Error('PAYLOAD_TOO_LARGE');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function isValidJsonRpcId(id: unknown): id is string | number | null {
  return id === null || typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id));
}

export interface CommerceMcpServerHandle {
  readonly server: http.Server;
  readonly registry: CommerceToolRegistry;
}

export function createCommerceMcpServer(config: CommerceMcpConfig): CommerceMcpServerHandle {
  const registry = buildCommerceToolRegistry(config);
  const mode = registry.mode;
  const modeHeader = { 'x-archway-commerce-mode': mode };
  const fetchImpl = config.fetchImpl ?? fetch;

  const server = http.createServer(async (req, res) => {
    try {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid_url' });
        return;
      }

      const pathname = parsedUrl.pathname;

      if ((pathname === '/healthz' || pathname === '/health') && req.method === 'GET' && !parsedUrl.search) {
        sendJson(
          res,
          200,
          {
            ok: true,
            service: SERVER_NAME,
            version: SERVER_VERSION,
            mode,
            demoMode: mode === 'demo',
            configuredProviders: [...registry.configuredProviders],
            unconfiguredProviders: [...registry.unconfiguredProviders],
            availableToolCount: registry.availableToolCount,
            catalogToolCount: registry.catalogToolCount,
            toolCount: registry.availableToolCount,
          },
          modeHeader,
        );
        return;
      }

      if (!timingSafeBearerMatch(req.headers.authorization, config.bearerToken)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }

      if (pathname === '/api/mcp' && req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (pathname === '/api/credentials/resolve') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        const orgId = typeof req.headers['x-archway-org-id'] === 'string' ? req.headers['x-archway-org-id'].trim() : '';
        const profileSlug = typeof req.headers['x-archway-connect-profile'] === 'string'
          ? req.headers['x-archway-connect-profile'].trim()
          : '';
        if (!VALID_ORG_ID_RE.test(orgId) || !VALID_PROFILE_RE.test(profileSlug)) {
          sendJson(res, 400, { ok: false, error: 'invalid_tenant_headers' });
          return;
        }
        let rawBody: Buffer;
        try {
          rawBody = await readBoundedBody(req, config.maxRequestBytes);
        } catch (error) {
          sendJson(res, error instanceof Error && error.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { ok: false, error: 'invalid_body' });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody.toString('utf8'));
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid_json' });
          return;
        }
        if (
          !isObject(parsed) ||
          typeof parsed.credentialKey !== 'string' ||
          !VALID_CRED_KEY_RE.test(parsed.credentialKey) ||
          parsed.credentialKey.includes('..') ||
          typeof parsed.targetHost !== 'string' ||
          !parsed.targetHost.trim()
        ) {
          sendJson(res, 400, { ok: false, error: 'invalid_credential_request' });
          return;
        }
        const entry = findCredential(config.credentials, profileSlug, parsed.credentialKey);
        if (!entry) {
          sendJson(res, 404, { ok: false, error: 'credential_not_found' });
          return;
        }
        if (!entry.allowedHosts.some(pattern => hostMatchesPattern(parsed.targetHost as string, pattern))) {
          sendJson(res, 403, { ok: false, error: 'host_not_allowed' });
          return;
        }
        sendJson(res, 200, {
          value: entry.value,
          allowedHosts: [...entry.allowedHosts],
        });
        return;
      }

      if (pathname !== '/api/mcp') {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return;
      }

      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return;
      }

      let rawBody: Buffer;
      try {
        rawBody = await readBoundedBody(req, config.maxRequestBytes);
      } catch (error) {
        sendJson(res, error instanceof Error && error.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawBody.toString('utf8'));
      } catch {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        return;
      }

      if (!isObject(payload) || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }

      const hasId = Object.hasOwn(payload, 'id') && payload.id !== undefined;
      if (!hasId) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (!isValidJsonRpcId(payload.id)) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }

      const id = payload.id;
      const params = isObject(payload.params) ? payload.params : {};
      const respond = (result: unknown, extraHeaders?: Record<string, string>) =>
        sendJson(res, 200, { jsonrpc: '2.0', id, result }, { ...modeHeader, ...extraHeaders });
      const fail = (code: number, message: string) =>
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code, message } }, modeHeader);

      if (payload.method === 'initialize') {
        const requestedVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : PROTOCOL_VERSION;
        respond(
          {
            protocolVersion: requestedVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
          { 'mcp-session-id': randomUUID() },
        );
        return;
      }

      if (payload.method === 'ping') {
        respond({});
        return;
      }

      if (payload.method === 'tools/list') {
        const list = registry.listSorted();
        const tools = list.map(item => ({
          ...item.descriptor,
          _meta: {
            digest: item.schemaHash,
            digestAlgorithm: CONNECT_TOOL_DIGEST_ALGORITHM,
            connectorSlug: item.connectorSlug,
          },
        }));
        respond({
          tools,
          _meta: {
            digestAlgorithm: CONNECT_TOOL_DIGEST_ALGORITHM,
            connectorDigest: computeConnectorDigest(list.map(item => item.descriptor)),
            mode,
            demoMode: mode === 'demo',
            simulated: mode === 'demo',
          },
        });
        return;
      }

      if (payload.method === 'tools/call') {
        const toolName = typeof params.name === 'string' ? params.name : '';
        const args = params.arguments === undefined ? {} : params.arguments;
        if (!toolName || !isObject(args)) {
          fail(-32602, 'Invalid params');
          return;
        }
        const registered = registry.tools.get(toolName);
        if (!registered) {
          fail(-32602, `Unknown tool: ${toolName}`);
          return;
        }
        if (!matchesJsonSchema(args, registered.descriptor.inputSchema)) {
          respond({
            content: [{ type: 'text', text: JSON.stringify({ code: 'INVALID_ARGUMENTS', message: `Arguments failed schema validation for ${toolName}` }) }],
            isError: true,
          });
          return;
        }

        const headerKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : undefined;
        const metaKey = isObject(params._meta) && typeof params._meta.idempotencyKey === 'string'
          ? params._meta.idempotencyKey.trim()
          : undefined;
        const idempotencyKey = headerKey || metaKey || undefined;
        const orgId = typeof req.headers['x-archway-org-id'] === 'string' && req.headers['x-archway-org-id'].trim()
          ? req.headers['x-archway-org-id'].trim()
          : 'org_default';
        const profileSlug = typeof req.headers['x-archway-connect-profile'] === 'string' && req.headers['x-archway-connect-profile'].trim()
          ? req.headers['x-archway-connect-profile'].trim()
          : 'store-primary';

        const disconnect = new AbortController();
        const onClose = (): void => {
          if (!res.writableEnded) disconnect.abort();
        };
        res.on('close', onClose);
        try {
          const output = await registered.execute(args, {
            orgId,
            profileSlug,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            signal: disconnect.signal,
            fetchImpl,
            timeoutMs: config.timeoutMs,
            maxResponseBytes: config.maxResponseBytes,
          });
          respond({
            content: [{ type: 'text', text: JSON.stringify(output) }],
            structuredContent: output,
            isError: false,
            ...(mode === 'demo' ? { _meta: { simulated: true, mode: 'demo' } } : {}),
          });
        } catch (error) {
          const mcpErr = error instanceof CommerceMcpError
            ? error
            : new CommerceMcpError('UPSTREAM_NETWORK_ERROR', 'Tool execution failed');
          respond({
            content: [{
              type: 'text',
              text: JSON.stringify({
                code: mcpErr.code,
                message: mcpErr.message,
                ...(mcpErr.provider ? { provider: mcpErr.provider } : {}),
                ...(mcpErr.status !== undefined ? { status: mcpErr.status } : {}),
                ...(mcpErr.retryAfterMs !== undefined ? { retryAfterMs: mcpErr.retryAfterMs } : {}),
              }),
            }],
            isError: true,
          });
        } finally {
          res.off('close', onClose);
        }
        return;
      }

      fail(-32601, 'Method not found');
    } catch {
      sendJson(res, 500, { ok: false, error: 'internal_error' });
    }
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = Math.max(30_000, config.timeoutMs + 10_000);
  return { server, registry };
}
