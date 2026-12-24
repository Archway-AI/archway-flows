import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { CONTROL_PLANE_MCP_TOOLS, FLOWS_CONSOLE_APP_MANIFEST } from '@archwayai/flows-extensions';
import {
  DEFAULT_DISCOVERY_BASE_URL,
  MCP_DISCOVERY_PROTOCOL_VERSION,
  createApp,
  createStaticTokenAuthResolver,
  resolveDiscoveryBaseUrl,
} from '../dist/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function makeTestApp(publicBaseUrl?: string) {
  const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
  return createApp({
    pool,
    authResolver: createStaticTokenAuthResolver({
      good: { orgId: 'org_test', actorId: 'actor_1' },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-discovery-test-secret',
    ...(publicBaseUrl !== undefined ? { publicBaseUrl } : {}),
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });
}

test('universal agent discovery endpoints serve agent card, alias, llms.txt, and OpenAPI 3.1.0 without auth', async () => {
  const app = makeTestApp('https://api.flows.archwayai.com/v1');

  const cardRes = await app.request('/.well-known/agent-card.json');
  assert.equal(cardRes.status, 200);
  assert.match(cardRes.headers.get('content-type') ?? '', /^application\/json/i);
  assert.equal(cardRes.headers.get('x-content-type-options'), 'nosniff');
  assert.match(cardRes.headers.get('cache-control') ?? '', /public/);

  const card = (await cardRes.json()) as Record<string, any>;
  assert.equal(card.schema, 'archway.agent-card.v1');
  assert.equal(card.name, 'Archway Flows');
  assert.equal(card.version, '0.1.0');
  assert.equal(card.base_url, 'https://api.flows.archwayai.com');
  assert.equal(card.openapi_url, 'https://api.flows.archwayai.com/v1/openapi.json');
  assert.equal(card.llms_txt_url, 'https://api.flows.archwayai.com/llms.txt');
  assert.equal(card.mcp.protocol, MCP_DISCOVERY_PROTOCOL_VERSION);
  assert.equal(card.mcp.protocol_version, '2025-06-18');
  assert.equal(card.mcp.endpoints.mcp, 'https://api.flows.archwayai.com/v1/mcp');
  assert.equal(card.mcp.endpoints.control_plane, 'https://api.flows.archwayai.com/v1/mcp/control-plane');
  assert.equal(card.mcp.endpoints.agent, 'https://api.flows.archwayai.com/v1/mcp/agent');
  assert.equal(card.auth.scheme, 'Bearer');
  assert.deepEqual(
    card.control_plane_tools,
    CONTROL_PLANE_MCP_TOOLS.map(tool => tool.name),
  );
  assert.equal(card.control_plane_tools.length, 24);

  const aliasRes = await app.request('/.well-known/agent.json');
  assert.equal(aliasRes.status, 200);
  assert.deepEqual(await aliasRes.json(), card);

  const llmsRes = await app.request('/llms.txt');
  assert.equal(llmsRes.status, 200);
  assert.match(llmsRes.headers.get('content-type') ?? '', /^text\/plain/i);
  assert.equal(llmsRes.headers.get('x-content-type-options'), 'nosniff');
  const llmsText = await llmsRes.text();
  for (const snippet of [
    '# Archway Flows',
    'https://api.flows.archwayai.com/v1/mcp/agent',
    'https://api.flows.archwayai.com/v1/mcp/control-plane',
    'https://api.flows.archwayai.com/v1/mcp',
    '/v1/config/export',
    '/v1/config/plan',
    '/v1/config/apply',
    'POST https://api.flows.archwayai.com/v1/flows/:slug/test-step',
    'import-n8n',
    'archway_flows_import_n8n',
    'POST https://api.flows.archwayai.com/v1/agent-handoffs',
    'archway_flows_handoff',
    'Authorization: Bearer',
  ]) {
    assert.ok(llmsText.includes(snippet), `llms.txt missing expected content: ${snippet}`);
  }

  const openapiRes = await app.request('/v1/openapi.json');
  assert.equal(openapiRes.status, 200);
  assert.match(openapiRes.headers.get('content-type') ?? '', /^application\/json/i);
  assert.equal(openapiRes.headers.get('x-content-type-options'), 'nosniff');
  const openapi = (await openapiRes.json()) as Record<string, any>;
  assert.equal(openapi.openapi, '3.1.0');
  assert.equal(openapi.info.title, 'Archway Flows API');
  assert.deepEqual(openapi.servers, [{ url: 'https://api.flows.archwayai.com', description: 'Archway Flows API' }]);
  assert.equal(openapi.components.securitySchemes.bearerAuth.type, 'http');
  assert.equal(openapi.components.securitySchemes.bearerAuth.scheme, 'bearer');
  for (const requiredPath of [
    '/healthz',
    '/readyz',
    '/v1/flows',
    '/v1/flows/{slug}/test-step',
    '/v1/runs',
    '/v1/blobs',
    '/v1/webhook-providers',
    '/v1/connect/tools',
    '/v1/config/export',
    '/v1/config/plan',
    '/v1/config/apply',
    '/v1/mcp',
    '/v1/mcp/control-plane',
    '/v1/mcp/agent',
    '/v1/agent-handoffs',
    '/.well-known/agent-card.json',
    '/.well-known/agent.json',
    '/llms.txt',
    '/v1/openapi.json',
  ]) {
    assert.ok(openapi.paths[requiredPath], `OpenAPI missing required path: ${requiredPath}`);
  }

  // Non-GET requests against /v1/openapi.json still fail closed at auth middleware
  const postOpenApi = await app.request('/v1/openapi.json', { method: 'POST', body: '{}' });
  assert.equal(postOpenApi.status, 401);
});

test('discovery base_url resists header spoofing and validates forwarded proto and host safely', async () => {
  // Configured publicBaseUrl always wins and strips any trailing resource path such as /v1
  const pinnedApp = makeTestApp('https://api.flows.archwayai.com/v1');
  const spoofedRes = await pinnedApp.request('/.well-known/agent-card.json', {
    headers: {
      host: 'attacker.example',
      'x-forwarded-host': 'evil.example',
      'x-forwarded-proto': 'http',
      origin: 'https://evil.example',
    },
  });
  assert.equal(spoofedRes.status, 200);
  const spoofedCard = (await spoofedRes.json()) as Record<string, unknown>;
  assert.equal(spoofedCard.base_url, 'https://api.flows.archwayai.com');

  // Misconfigured publicBaseUrl fails closed to canonical default rather than echoing untrusted headers
  assert.equal(
    resolveDiscoveryBaseUrl(
      'http://localhost/.well-known/agent-card.json',
      new Headers({ host: 'attacker.example', 'x-forwarded-proto': 'http' }),
      'javascript:alert(1)',
    ),
    DEFAULT_DISCOVERY_BASE_URL,
  );
  assert.equal(
    resolveDiscoveryBaseUrl(
      'http://localhost/.well-known/agent-card.json',
      new Headers({ host: 'attacker.example' }),
      'http://insecure.example.com',
    ),
    DEFAULT_DISCOVERY_BASE_URL,
  );
  assert.equal(
    resolveDiscoveryBaseUrl(
      'http://localhost/.well-known/agent-card.json',
      new Headers({ host: 'attacker.example' }),
      'http://127.0.0.1:4101/v1',
    ),
    'http://127.0.0.1:4101',
  );

  // Without configured publicBaseUrl: valid host + x-forwarded-proto works, x-forwarded-host & origin ignored
  const unpinnedApp = makeTestApp();
  const proxiedRes = await unpinnedApp.request('/.well-known/agent-card.json', {
    headers: {
      host: 'flows-api.example.com',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'evil.example.com',
      origin: 'https://evil.example.com',
    },
  });
  assert.equal(((await proxiedRes.json()) as Record<string, unknown>).base_url, 'https://flows-api.example.com');

  // Non-loopback host refuses http downgrade via x-forwarded-proto
  assert.equal(
    resolveDiscoveryBaseUrl(
      'http://localhost/.well-known/agent-card.json',
      new Headers({ host: 'flows-api.example.com', 'x-forwarded-proto': 'http' }),
    ),
    'https://flows-api.example.com',
  );

  // Malformed Host headers are rejected and fall back to validated request URL origin
  for (const badHost of ['evil.example/path', 'user@evil.example', 'evil.example,other.example', 'bad host', 'evil.example:99999']) {
    assert.equal(
      resolveDiscoveryBaseUrl(
        'http://127.0.0.1:4101/.well-known/agent-card.json',
        new Headers({ host: badHost, 'x-forwarded-proto': 'javascript' }),
      ),
      'http://127.0.0.1:4101',
      `failed to reject malformed Host header: ${badHost}`,
    );
  }
});

test('console-app.manifest.json aligns roles, pairedApps, and discovery surfaces with FLOWS_CONSOLE_APP_MANIFEST', () => {
  const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, 'console-app.manifest.json'), 'utf8')) as Record<string, any>;
  assert.deepEqual(manifest, FLOWS_CONSOLE_APP_MANIFEST);
  assert.deepEqual(manifest.auth.allowedRoles, ['owner', 'admin', 'member', 'viewer']);
  assert.equal(manifest.auth.allowedRoles.includes('editor'), false);
  assert.deepEqual(manifest.auth.roleMap, {
    owner: 'operator',
    admin: 'operator',
    member: 'read_only',
    viewer: 'read_only',
  });
  assert.ok(manifest.pairedApps.includes('crm'));
  assert.ok(manifest.pairedApps.includes('action-ledger'));
  assert.equal(manifest.surfaces.openapiPath, '/v1/openapi.json');
  assert.equal(manifest.surfaces.agentCardPath, '/.well-known/agent-card.json');
  assert.equal(manifest.surfaces.llmsTxtPath, '/llms.txt');
});

test('agent-pack/mcp.json uses ARCHWAY_FLOWS_API_URL placeholder and agent-pack manifest digests match exactly', () => {
  const mcpConfig = JSON.parse(readFileSync(path.join(REPO_ROOT, 'agent-pack/mcp.json'), 'utf8')) as {
    schema: string;
    mcpServers: Record<string, { transport: string; url: string; headers: Record<string, string> }>;
  };
  assert.equal(mcpConfig.schema, 'archway.mcp_client.v1');
  assert.equal(mcpConfig.mcpServers['archway-flows']?.url, '${ARCHWAY_FLOWS_API_URL}/v1/mcp');
  assert.equal(mcpConfig.mcpServers['archway-flows-agent']?.url, '${ARCHWAY_FLOWS_API_URL}/v1/mcp/agent');
  assert.equal(
    mcpConfig.mcpServers['archway-flows-control-plane']?.url,
    '${ARCHWAY_FLOWS_API_URL}/v1/mcp/control-plane',
  );
  for (const server of Object.values(mcpConfig.mcpServers)) {
    assert.equal(server.url.includes('api.flows.example.com'), false);
    assert.equal(server.headers.Authorization, 'Bearer ${ARCHWAY_FLOWS_TOKEN}');
  }

  const packManifest = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'agent-pack/archway.manifest.json'), 'utf8'),
  ) as {
    schema: string;
    files: Record<string, { sha256: string; bytes: number }>;
  };
  assert.equal(packManifest.schema, 'archway.agent_pack.v1');
  const actualFiles: string[] = [];
  const walk = (dir: string, prefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (rel !== 'archway.manifest.json') actualFiles.push(rel);
    }
  };
  walk(path.join(REPO_ROOT, 'agent-pack'));
  actualFiles.sort();
  assert.deepEqual(Object.keys(packManifest.files).sort(), actualFiles);
  for (const rel of actualFiles) {
    const buf = readFileSync(path.join(REPO_ROOT, 'agent-pack', rel));
    const expectedSha = `sha256:${createHash('sha256').update(buf).digest('hex')}`;
    assert.equal(packManifest.files[rel]?.bytes, buf.length, `byte length mismatch for agent-pack/${rel}`);
    assert.equal(packManifest.files[rel]?.sha256, expectedSha, `sha256 mismatch for agent-pack/${rel}`);
  }
});
