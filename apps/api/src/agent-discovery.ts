import { CONTROL_PLANE_MCP_TOOLS } from '@archwayai/flows-extensions';

export const DEFAULT_DISCOVERY_BASE_URL = 'https://api.flows.archwayai.com';
export const FLOWS_API_VERSION = '0.1.0';
export const MCP_DISCOVERY_PROTOCOL_VERSION = '2025-06-18';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function isValidHostName(hostname: string): boolean {
  if (!hostname || hostname.length > 253) return false;
  if (hostname === '[::1]') return true;
  if (IPV4_RE.test(hostname)) return true;
  if (hostname.startsWith('.') || hostname.endsWith('.') || hostname.includes('..')) return false;
  const labels = hostname.split('.');
  return labels.every(label => DNS_LABEL_RE.test(label));
}

function parseStrictHostHeader(raw: string | null | undefined): { host: string; hostname: string } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 259 ||
    /[\s@/?#,\\\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${trimmed}`);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return null;
  }
  if (!isValidHostName(parsed.hostname)) return null;
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  }
  return { host: trimmed, hostname: parsed.hostname.toLowerCase() };
}

function parseSafeConfiguredOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const loopback = isLoopbackHostname(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    return null;
  }
  if (!isValidHostName(parsed.hostname)) return null;
  return parsed.origin;
}

function parseValidatedForwardedProto(raw: string | null | undefined): 'https:' | 'http:' | null {
  if (!raw) return null;
  const parts = raw
    .split(',')
    .map(part => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return null;
  if (!parts.every(part => part === 'https' || part === 'http')) return null;
  return parts[0] === 'https' ? 'https:' : 'http:';
}

export function resolveDiscoveryBaseUrl(
  rawUrl: string,
  headers: Headers,
  configuredPublicBaseUrl?: string,
): string {
  if (configuredPublicBaseUrl !== undefined && configuredPublicBaseUrl.trim() !== '') {
    return parseSafeConfiguredOrigin(configuredPublicBaseUrl) ?? DEFAULT_DISCOVERY_BASE_URL;
  }

  let reqUrl: URL | null = null;
  try {
    reqUrl = new URL(rawUrl);
  } catch {
    reqUrl = null;
  }

  const parsedHost =
    parseStrictHostHeader(headers.get('host')) ??
    (reqUrl ? parseStrictHostHeader(reqUrl.host) : null);
  if (!parsedHost) {
    return DEFAULT_DISCOVERY_BASE_URL;
  }

  const loopback = isLoopbackHostname(parsedHost.hostname);
  const forwardedProto = parseValidatedForwardedProto(headers.get('x-forwarded-proto'));
  const reqProto = reqUrl?.protocol === 'https:' || reqUrl?.protocol === 'http:' ? reqUrl.protocol : null;

  let proto: 'https:' | 'http:';
  if (loopback) {
    proto = forwardedProto ?? reqProto ?? 'http:';
  } else {
    proto = 'https:';
  }

  try {
    return new URL(`${proto}//${parsedHost.host}`).origin;
  } catch {
    return DEFAULT_DISCOVERY_BASE_URL;
  }
}

export function buildFlowsAgentCard(baseUrl: string): Record<string, unknown> {
  const origin = baseUrl.replace(/\/+$/, '');
  const controlPlaneTools = CONTROL_PLANE_MCP_TOOLS.map(tool => tool.name);

  return {
    schema: 'archway.agent-card.v1',
    protocol: 'a2a-mcp-hybrid',
    name: 'Archway Flows',
    version: FLOWS_API_VERSION,
    license: 'Apache-2.0',
    description:
      'Durable, agent-first workflow automation engine backed by Temporal, Rust/WASM validation, Postgres 18 FORCE RLS, and Action Ledger governance.',
    base_url: origin,
    openapi_url: `${origin}/v1/openapi.json`,
    llms_txt_url: `${origin}/llms.txt`,
    mcp: {
      protocol: MCP_DISCOVERY_PROTOCOL_VERSION,
      protocol_version: MCP_DISCOVERY_PROTOCOL_VERSION,
      transport: 'streamable-http',
      digest_algorithm: 'connect-tool-digest/v1',
      endpoints: {
        mcp: `${origin}/v1/mcp`,
        control_plane: `${origin}/v1/mcp/control-plane`,
        agent: `${origin}/v1/mcp/agent`,
      },
    },
    control_plane_tools: controlPlaneTools,
    endpoints: {
      agent_card: `${origin}/.well-known/agent-card.json`,
      agent_card_alias: `${origin}/.well-known/agent.json`,
      llms_txt: `${origin}/llms.txt`,
      openapi: `${origin}/v1/openapi.json`,
      mcp: `${origin}/v1/mcp`,
      mcp_control_plane: `${origin}/v1/mcp/control-plane`,
      mcp_agent: `${origin}/v1/mcp/agent`,
      flows: `${origin}/v1/flows`,
      runs: `${origin}/v1/runs`,
      blobs: `${origin}/v1/blobs`,
      webhook_providers: `${origin}/v1/webhook-providers`,
      connect_tools: `${origin}/v1/connect/tools`,
      config_export: `${origin}/v1/config/export`,
      config_plan: `${origin}/v1/config/plan`,
      config_apply: `${origin}/v1/config/apply`,
      health: `${origin}/healthz`,
      ready: `${origin}/readyz`,
    },
    auth: {
      type: 'http',
      scheme: 'Bearer',
      header: 'Authorization',
      schemes: [
        {
          type: 'http',
          scheme: 'Bearer',
          kind: 'archway_console_oidc_jwt',
          scopes: ['flows:read', 'flows:write'],
        },
        {
          type: 'http',
          scheme: 'Bearer',
          kind: 'standalone_operator_token',
        },
      ],
    },
    authentication: {
      schemes: [
        {
          type: 'http',
          scheme: 'Bearer',
          kind: 'archway_console_oidc_jwt',
          scopes: ['flows:read', 'flows:write'],
        },
        {
          type: 'http',
          scheme: 'Bearer',
          kind: 'standalone_operator_token',
        },
      ],
    },
    capabilities: {
      mcp_protocol_version: MCP_DISCOVERY_PROTOCOL_VERSION,
      mcp_transport: 'streamable-http',
      control_plane_tools: controlPlaneTools.length,
      published_flow_tools: true,
      single_step_testing: true,
      zero_write_simulation: true,
      n8n_import: true,
      gitops_config_as_code: true,
      content_addressed_blobs: true,
      action_ledger_governance: true,
    },
    client_profiles: {
      openclaw: {
        transport: 'mcp',
        endpoint: `${origin}/v1/mcp/agent`,
        discovery: `${origin}/llms.txt`,
      },
      hermes: {
        transport: 'mcp',
        endpoint: `${origin}/v1/mcp/agent`,
        discovery: `${origin}/.well-known/agent-card.json`,
      },
      grok_bot: {
        transport: 'openapi_rest',
        openapi: `${origin}/v1/openapi.json`,
        mcp: `${origin}/v1/mcp/agent`,
      },
      eve: {
        transport: 'mcp',
        endpoint: `${origin}/v1/mcp/agent`,
        discovery: `${origin}/.well-known/agent-card.json`,
      },
      archway_estate: {
        transport: 'mcp',
        auth: 'oidc_jwt_v1',
        manifest: 'console-app.manifest.json',
      },
    },
    safety_invariants: [
      'Never place raw API keys, OAuth tokens, or webhook secrets in flow definitions, pinData, or tool arguments; use { "$secretRef": "env:..." } or Connect-proxied MCP tool calls.',
      'Pin every Archway Connect tool call to a connect-tool-digest/v1 schemaHash and declare sideEffects plus an idempotencyKey on non-idempotent writes.',
      'Validate drafts and run zero-write single-step tests or simulations before publishing.',
      'Never self-approve Action Ledger warrants; surface approvalUrl to human operators.',
    ],
  };
}

export function buildFlowsLlmsTxt(baseUrl: string): string {
  const origin = baseUrl.replace(/\/+$/, '');
  return [
    '# Archway Flows',
    '',
    '> Durable, Apache-2.0 workflow automation engine backed by Temporal, Rust/WASM validation, Postgres 18 FORCE RLS, and Archway Action Ledger governance.',
    '',
    '## Discovery',
    `- Agent Card (A2A): ${origin}/.well-known/agent-card.json (alias: ${origin}/.well-known/agent.json)`,
    `- OpenAPI 3.1 JSON: ${origin}/v1/openapi.json`,
    `- LLMs Guide: ${origin}/llms.txt`,
    '',
    '## MCP Endpoints (Streamable HTTP JSON-RPC 2.0, protocol 2025-06-18)',
    `- Unified agent endpoint (${CONTROL_PLANE_MCP_TOOLS.length} archway_flows_* control-plane tools + published mcp_tool flows): POST ${origin}/v1/mcp/agent`,
    `- Control-plane endpoint (${CONTROL_PLANE_MCP_TOOLS.length} archway_flows_* authoring, validation, simulation, publish, and run tools): POST ${origin}/v1/mcp/control-plane`,
    `- Published flows endpoint (organization-published mcp_tool flows only): POST ${origin}/v1/mcp`,
    '- Authentication: Authorization: Bearer <token> (Archway Console OIDC JWT with flows:read / flows:write scopes, or standalone operator token).',
    '',
    '## Core Workflows & Endpoints',
    `- GitOps Config-as-Code: GET ${origin}/v1/config/export, POST ${origin}/v1/config/plan (returns plan_hash and before_revision), and POST ${origin}/v1/config/apply (requires dry_run: false, expected_revision, and optional matching plan_hash).`,
    `- Single-Step Testing (zero external writes): POST ${origin}/v1/flows/:slug/test-step (or MCP tool archway_flows_test_step) to test one node against pinned fixtures or a candidate draft.`,
    `- Full Dry-Run Simulation: POST ${origin}/v1/flows/:slug/simulate (or MCP tool archway_flows_simulate).`,
    '- n8n Workflow Import: call MCP tool archway_flows_import_n8n (or CLI `archway-flows import-n8n <workflow.json>`) to convert an n8n export into a strictly validated archway.flows.definition.v1 draft without writing to the database.',
    `- Live Connect Discovery & Webhook Packs: GET ${origin}/v1/connect/tools and GET ${origin}/v1/webhook-providers.`,
    `- Content-Addressed Blobs & Runs: POST ${origin}/v1/blobs, GET ${origin}/v1/blobs/:digest, GET ${origin}/v1/runs.`,
    `- Agent Handoffs: POST ${origin}/v1/agent-handoffs (or MCP tool archway_flows_handoff) starts a published flow with a signed archway.flows.agent-handoff.v1 envelope; reuse idempotencyKey to dedupe retries.`,
    `- Shopify Recipes: GET ${origin}/v1/recipes/shopify lists installed and compatible recipes. During a Connect outage it returns only installed recipes with discoveryUnavailable: true, or HTTP 503 if none are installed. POST ${origin}/v1/recipes/shopify/{slug}/install installs an idempotent draft flow (Bearer auth, or the signed shopify-flows-bridge-v1 x-archway-* headers from the Archway Shopify app).`,
    '',
    '## Safety Invariants',
    '- Store third-party credentials in Archway Connect or env: references; never embed raw secrets in flow definitions, pinData, or tool arguments.',
    '- Pin every Connect tool call with a connect-tool-digest/v1 schemaHash and declare sideEffects (none, idempotent, non_idempotent).',
    '- Route high-risk writes through Action Ledger approval nodes; agents never self-approve warrants.',
    '',
  ].join('\n');
}

export function buildFlowsOpenApiSpec(baseUrl: string): Record<string, unknown> {
  const origin = baseUrl.replace(/\/+$/, '');
  const bearerSecurity = [{ bearerAuth: [] }];
  const jsonBody = (description: string, schema: Record<string, unknown>, required = true) => ({
    required,
    description,
    content: { 'application/json': { schema } },
  });
  const okJson = (description: string) => ({
    '200': {
      description,
      content: { 'application/json': { schema: { type: 'object' } } },
    },
  });
  const recipeError = (description: string, ...examples: string[]) => ({
    description,
    content: { 'application/json': { schema: {
      type: 'object',
      required: ['ok', 'error'],
      properties: { ok: { const: false }, error: { type: 'string', examples } },
    } } },
  });
  const recipeUnavailable = recipeError(
    'Connect discovery is unavailable or busy, or signed Shopify bridge requests are not configured',
    'connect_discovery_unavailable', 'connect_discovery_busy', 'shopify_bridge_unconfigured',
  );

  return {
    openapi: '3.1.0',
    info: {
      title: 'Archway Flows API',
      version: FLOWS_API_VERSION,
      summary:
        'Durable workflow automation control plane, MCP endpoints, GitOps config-as-code, single-step testing, content-addressed blobs, and webhook provider packs.',
      license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
    },
    servers: [{ url: origin, description: 'Archway Flows API' }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'Archway Console OIDC JWT or Standalone Bearer Token',
        },
        internalSignature: {
          type: 'apiKey',
          in: 'header',
          name: 'x-archway-internal-signature',
          description: 'HMAC-SHA256 over the method, path and body with ARCHWAY_FLOWS_INTERNAL_SECRET.',
        },
        shopifyBridgeSignature: {
          type: 'apiKey',
          in: 'header',
          name: 'x-archway-signature',
          description: 'shopify-flows-bridge-v1: v2=<hex HMAC-SHA256> over context, method, pathname, x-archway-shop, x-archway-shop-id, x-archway-timestamp, x-archway-nonce and the raw body joined by newlines.',
        },
      },
    },
    paths: {
      '/healthz': {
        get: {
          tags: ['System'],
          summary: 'Liveness probe',
          responses: okJson('Service is alive'),
        },
      },
      '/readyz': {
        get: {
          tags: ['System'],
          summary: 'Readiness probe checking database connectivity',
          responses: {
            ...okJson('Service is ready'),
            '503': {
              description: 'Database unavailable',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
      '/.well-known/agent-card.json': {
        get: {
          tags: ['Agent Discovery'],
          summary: 'A2A/MCP Agent Card advertising MCP endpoints, control-plane tools, auth schemes, and discovery URLs',
          responses: okJson('Agent Card JSON'),
        },
      },
      '/.well-known/agent.json': {
        get: {
          tags: ['Agent Discovery'],
          summary: 'Alias for /.well-known/agent-card.json',
          responses: okJson('Agent Card JSON'),
        },
      },
      '/llms.txt': {
        get: {
          tags: ['Agent Discovery'],
          summary: 'Concise Markdown instructions for autonomous agents',
          responses: {
            '200': {
              description: 'Markdown agent guide',
              content: { 'text/plain': { schema: { type: 'string' } } },
            },
          },
        },
      },
      '/v1/openapi.json': {
        get: {
          tags: ['Agent Discovery'],
          summary: 'Machine-readable OpenAPI 3.1.0 specification',
          responses: okJson('OpenAPI 3.1.0 JSON'),
        },
      },
      '/v1/flows': {
        get: {
          tags: ['Flows'],
          security: bearerSecurity,
          summary: 'List flows in the authenticated organization',
          responses: okJson('List of organization flows'),
        },
        post: {
          tags: ['Flows'],
          security: bearerSecurity,
          summary: 'Create a new flow',
          requestBody: jsonBody('Flow metadata and optional initial draft definition', {
            type: 'object',
            properties: {
              slug: { type: 'string' },
              title: { type: 'string' },
              description: { type: 'string' },
              definition: { type: 'object' },
            },
            required: ['slug', 'title'],
          }),
          responses: {
            '201': {
              description: 'Flow created',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
      '/v1/flows/{slug}': {
        get: {
          tags: ['Flows'],
          security: bearerSecurity,
          summary: 'Fetch a flow, active version definition, and pinned fixtures by slug',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okJson('Flow details'),
        },
        patch: {
          tags: ['Flows'],
          security: bearerSecurity,
          summary: 'Update flow metadata or pause, resume, or archive a flow and reconcile its schedules and vendor webhooks',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody('Flow lifecycle update payload', {
            type: 'object',
            additionalProperties: false,
            properties: {
              status: { type: 'string', enum: ['inactive', 'paused', 'active', 'archived'] },
              title: { type: 'string' },
              description: { type: ['string', 'null'] },
            },
          }),
          responses: okJson('Updated flow details'),
        },
        delete: {
          tags: ['Flows'],
          security: bearerSecurity,
          summary: 'Archive a flow cleanly while preserving immutable version history, deleting trigger subscriptions and tearing down schedules and vendor webhooks',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okJson('Archived flow confirmation'),
        },
      },
      '/v1/flows/{slug}/runs': {
        post: {
          tags: ['Runs'],
          security: bearerSecurity,
          summary: 'Start a live run of a published manual-trigger flow',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody('Manual run input', {
            type: 'object',
            additionalProperties: false,
            properties: {
              payload: { type: 'object' },
              input: { type: 'object' },
              idempotencyKey: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' },
              idempotency_key: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' },
            },
          }, false),
          responses: {
            '200': {
              description: 'Idempotent replay of an earlier manual run',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '201': {
              description: 'Run started',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
      '/v1/flows/{slug}/test-step': {
        post: {
          tags: ['Flows'],
          security: bearerSecurity,
          summary: 'Dry-run a single flow node against upstream pinned fixtures with zero external writes',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody('Single-step test request', {
            type: 'object',
            properties: {
              nodeId: { type: 'string' },
              flowVersionId: { type: 'string' },
              definition: { type: 'object' },
              pinData: { type: 'object' },
              triggerPayload: { type: 'object' },
              ignoreTargetPin: { type: 'boolean' },
            },
            required: ['nodeId'],
          }),
          responses: okJson('Single-step dry-run trace and output'),
        },
      },
      '/v1/flows/{slug}/simulate': {
        post: {
          tags: ['Flows'],
          security: bearerSecurity,
          summary: 'Deterministically dry-run an entire flow with zero external writes',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody('Simulation input', { type: 'object' }, false),
          responses: okJson('Dry-run simulation trace'),
        },
      },
      '/v1/flows/{slug}/shadow-replay': {
        post: {
          tags: ['Flows'],
          security: bearerSecurity,
          summary: 'Shadow-replay recent runs against a candidate definition with zero external writes and no stale historical read pins',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody('Shadow replay request', {
            type: 'object',
            additionalProperties: false,
            properties: {
              definition: { type: 'object' },
              versionId: { type: 'string' },
              limit: { type: 'integer', minimum: 1, maximum: 20 },
              runIds: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' } },
            },
          }, false),
          responses: okJson('Per-run route, status and predicted side-effect diff with inconclusive run markers'),
        },
      },
      '/v1/flows/{slug}/publish': {
        post: {
          tags: ['Flows'],
          security: bearerSecurity,
          summary: 'Publish a validated flow version and activate its triggers and schedules',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody('Publish request', {
            type: 'object',
            properties: { version_id: { type: 'string' } },
          }),
          responses: okJson('Published flow version'),
        },
      },
      '/v1/runs': {
        get: {
          tags: ['Runs'],
          security: bearerSecurity,
          summary: 'List recent automation runs in the organization',
          parameters: [
            { name: 'flow', in: 'query', required: false, description: 'Filter runs by flow slug (also accepts flowSlug alias).', schema: { type: 'string' } },
            { name: 'status', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 500 } },
          ],
          responses: okJson('Run list'),
        },
      },
      '/v1/runs/{runId}': {
        get: {
          tags: ['Runs'],
          security: bearerSecurity,
          summary: 'Fetch status and metadata for a specific run',
          parameters: [{ name: 'runId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okJson('Run details'),
        },
      },
      '/v1/runs/{runId}/bundle': {
        get: {
          tags: ['Runs'],
          security: bearerSecurity,
          summary: 'Export a verifiable provenance bundle for a run',
          parameters: [{ name: 'runId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            ...okJson('Provenance bundle'),
            '409': {
              description: 'Embedded child runs cannot be exported',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
      '/v1/agent-handoffs': {
        post: {
          tags: ['Agents'],
          security: bearerSecurity,
          summary: 'Hand work to a published flow as a signed agent handoff envelope and start it durably',
          requestBody: jsonBody('Agent handoff request', {
            type: 'object',
            additionalProperties: false,
            required: ['targetFlowSlug', 'senderAgent', 'correlationId', 'input'],
            properties: {
              targetFlowSlug: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,62}$' },
              senderAgent: { type: 'string', pattern: '^[a-z0-9][a-z0-9_.-]{1,62}$' },
              responderAgent: { type: 'string', pattern: '^[a-z0-9][a-z0-9_.-]{1,62}$' },
              correlationId: { type: 'string', pattern: '^[a-z0-9][a-z0-9_.-]{1,62}$' },
              input: { type: 'object' },
              expectedOutputSchema: { type: 'object' },
              replyChannel: {
                type: 'object',
                additionalProperties: false,
                required: ['kind'],
                properties: {
                  kind: { type: 'string', enum: ['flow_event', 'signed_webhook'] },
                  eventName: { type: 'string' },
                  url: { type: 'string' },
                },
              },
              ttlSeconds: { type: 'integer', minimum: 30, maximum: 86400 },
              idempotencyKey: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' },
            },
          }),
          responses: {
            '200': {
              description: 'Idempotent replay of an earlier handoff',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '201': {
              description: 'Signed handoff envelope and the started run',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '503': {
              description: 'Handoff signing is not configured',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
      '/v1/recipes/shopify': {
        get: {
          tags: ['Recipes'],
          security: [...bearerSecurity, { shopifyBridgeSignature: [] }],
          summary: 'List installed Shopify recipes and new recipes supported by the connected profile',
          parameters: [{
            name: 'connectProfileSlug', in: 'query', required: false,
            description: 'Bearer only. Signed bridge v1 lists the default profile.',
            schema: { type: 'string', pattern: '^[a-z][a-z0-9_-]{1,62}$', default: 'store-primary' },
          }],
          responses: {
            '200': {
              description: 'Installed and compatible recipes. If Connect discovery fails, the partial catalog contains only installed recipes and sets discoveryUnavailable to true.',
              content: { 'application/json': { schema: {
                type: 'object',
                required: ['ok', 'recipes'],
                properties: {
                  ok: { const: true },
                  recipes: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['slug', 'installed'],
                      properties: {
                        slug: { type: 'string' },
                        title: { type: 'string' },
                        summary: { type: 'string' },
                        category: { type: 'string' },
                        triggerLabel: { type: 'string' },
                        estimatedMinutesSaved: { type: 'number' },
                        requiredModules: { type: 'array', items: { type: 'string' } },
                        installed: { type: 'boolean' },
                        installedFlowSlug: { type: 'string' },
                        installedStatus: { type: 'string' },
                        studioPath: { type: 'string' },
                      },
                    },
                  },
                  discoveryUnavailable: { type: 'boolean', const: true },
                },
              } } },
            },
            '400': recipeError(
              'Invalid connectProfileSlug or an unsupported profile selection on a signed bridge GET',
              'invalid_connect_profile',
            ),
            '401': {
              description: 'Missing or invalid Bearer token or bridge signature, or a replayed bridge nonce',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '403': {
              description: 'Caller lacks read access or the Shopify store is not linked to an organization',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '422': recipeError(
              'No recipes are installed and none are compatible with the selected Connect profile',
              'recipe_tools_unavailable',
            ),
            '429': {
              description: 'Rate limit exceeded',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '503': recipeUnavailable,
          },
        },
      },
      '/v1/recipes/shopify/{slug}/install': {
        post: {
          tags: ['Recipes'],
          security: [...bearerSecurity, { shopifyBridgeSignature: [] }],
          summary: 'Install a curated Shopify recipe as an idempotent draft flow (idempotent per organization and recipe slug)',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$' } }],
          requestBody: jsonBody('Recipe install request; shopDomain, shopId and enabledModules are required for signed bridge calls. idempotencyKey is validated and recorded in audit metadata; installs deduplicate per organization and recipe slug.', {
            type: 'object',
            additionalProperties: false,
            properties: {
              shopDomain: { type: 'string', maxLength: 255 },
              shopId: { type: 'string', maxLength: 255 },
              enabledModules: { type: 'array', maxItems: 20, items: { type: 'string', pattern: '^[a-z0-9_-]{1,64}$' } },
              connectProfileSlug: { type: 'string', pattern: '^[a-z][a-z0-9_-]{1,62}$' },
              idempotencyKey: { type: 'string', pattern: '^[A-Za-z0-9:._-]{1,256}$' },
            },
          }, false),
          responses: {
            '200': {
              description: 'The recipe flow is already installed',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '201': {
              description: 'The recipe flow was installed as a draft',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '400': recipeError(
              'Invalid JSON, invalid connectProfileSlug or other install fields, or shop header/body mismatch',
              'invalid_json', 'invalid_install_request', 'invalid_connect_profile', 'invalid_idempotency_key', 'invalid_enabled_modules', 'shop_mismatch',
            ),
            '401': {
              description: 'Missing or invalid Bearer token or bridge signature, or a replayed bridge nonce',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '403': {
              description: 'Caller lacks author access or the Shopify store is not linked to an organization',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '404': {
              description: 'Unknown recipe slug',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '413': {
              description: 'Install request body exceeds 64 KiB',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '422': recipeError(
              'Missing required shop modules, an invalid recipe, or incompatible live Connect tools for a new installation',
              'missing_required_modules', 'recipe_invalid', 'recipe_tools_unavailable',
            ),
            '429': {
              description: 'Rate limit exceeded',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            '503': recipeUnavailable,
          },
        },
      },
      '/v1/blobs': {
        post: {
          tags: ['Blobs'],
          security: bearerSecurity,
          summary: 'Upload a content-addressed blob: raw bytes up to 25 MiB with Content-Type and optional X-Filename return { blob: BlobRef }; the JSON { contentBase64 } envelope returns the legacy $blobRef',
          requestBody: jsonBody('Base64 blob upload payload', {
            type: 'object',
            properties: { contentBase64: { type: 'string' } },
            required: ['contentBase64'],
          }),
          responses: {
            '201': {
              description: 'Blob stored',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
      '/v1/blobs/{digest}': {
        get: {
          tags: ['Blobs'],
          security: bearerSecurity,
          summary: 'Download an organization-scoped content-addressed blob by SHA-256 digest',
          parameters: [{ name: 'digest', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'Raw blob payload',
              content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
            },
          },
        },
      },
      '/v1/webhook-providers': {
        get: {
          tags: ['Connectors'],
          security: bearerSecurity,
          summary: 'List built-in declarative webhook verification providers and supported event types',
          responses: okJson('Supported webhook providers'),
        },
      },
      '/v1/connect/tools': {
        get: {
          tags: ['Connectors'],
          security: bearerSecurity,
          summary: 'Discover live Archway Connect tools, JSON schemas, and pinned connect-tool-digest/v1 hashes',
          parameters: [
            { name: 'profile', in: 'query', required: true, description: 'Connect profile slug (also accepts connectProfileSlug alias).', schema: { type: 'string' } },
            { name: 'refresh', in: 'query', required: false, schema: { type: 'boolean' } },
          ],
          responses: okJson('Discovered Connect tools'),
        },
      },
      '/v1/config/export': {
        get: {
          tags: ['GitOps Config'],
          security: bearerSecurity,
          summary: 'Export active organization flows and schedules as an archway.flows.config.v1 envelope',
          responses: okJson('Exported configuration envelope'),
        },
      },
      '/v1/config/plan': {
        post: {
          tags: ['GitOps Config'],
          security: bearerSecurity,
          summary: 'Validate and preview declarative config-as-code changes and compute a plan_hash',
          requestBody: jsonBody('archway.flows.config.v1 payload', { type: 'object' }),
          responses: okJson('Configuration diff and plan_hash'),
        },
      },
      '/v1/config/apply': {
        post: {
          tags: ['GitOps Config'],
          security: bearerSecurity,
          summary: 'Apply a validated declarative configuration with dry_run: false, expected_revision, and optional matching plan_hash',
          requestBody: jsonBody('Config apply payload', {
            type: 'object',
            properties: {
              config: { type: 'object' },
              dry_run: { type: 'boolean', default: true },
              expected_revision: { type: 'string' },
              plan_hash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
              prune: { type: 'boolean', default: false },
            },
          }),
          responses: okJson('Applied configuration result'),
        },
      },
      '/v1/mcp': {
        post: {
          tags: ['MCP'],
          security: bearerSecurity,
          summary: 'Streamable HTTP JSON-RPC 2.0 MCP endpoint exposing published mcp_tool flows',
          requestBody: jsonBody('JSON-RPC 2.0 MCP request', { type: 'object' }),
          responses: okJson('JSON-RPC 2.0 MCP response'),
        },
      },
      '/v1/mcp/control-plane': {
        post: {
          tags: ['MCP'],
          security: bearerSecurity,
          summary: `Streamable HTTP JSON-RPC 2.0 MCP endpoint exposing the ${CONTROL_PLANE_MCP_TOOLS.length} built-in archway_flows_* control-plane tools`,
          requestBody: jsonBody('JSON-RPC 2.0 MCP request', { type: 'object' }),
          responses: okJson('JSON-RPC 2.0 MCP response'),
        },
      },
      '/v1/mcp/agent': {
        post: {
          tags: ['MCP'],
          security: bearerSecurity,
          summary: 'Unified Streamable HTTP JSON-RPC 2.0 MCP endpoint exposing both control-plane tools and published mcp_tool flows',
          requestBody: jsonBody('JSON-RPC 2.0 MCP request', { type: 'object' }),
          responses: okJson('JSON-RPC 2.0 MCP response'),
        },
      },
      ...buildWave4OpenApiPaths(),
    },
  };
}

type Wave4Security = 'bearer' | 'shopifyBridge' | 'internal' | 'publicToken';
type Wave4Operation = readonly [path: string, method: 'get' | 'post' | 'put' | 'delete', tag: string, security: Wave4Security, summary: string, body?: Record<string, unknown>];

const WAVE4_OPERATIONS: readonly Wave4Operation[] = [
  ['/v1/connect/bindings', 'get', 'Connect', 'bearer', 'List the organization Connect binding descriptors'],
  ['/v1/connect/bindings/{profileSlug}', 'put', 'Connect', 'bearer', 'Create or update a Connect binding descriptor (URL and credential reference only, never a raw credential)', {
    type: 'object',
    properties: {
      url: { type: 'string', format: 'uri' },
      authKind: { type: 'string', enum: ['console_oauth', 'connect_managed', 'header_ref'] },
      credentialRef: { type: 'string' },
      displayName: { type: 'string' },
      enabled: { type: 'boolean' },
    },
    required: ['url', 'authKind'],
    additionalProperties: false,
  }],
  ['/v1/connect/bindings/{profileSlug}', 'delete', 'Connect', 'bearer', 'Delete a Connect binding descriptor'],
  ['/v1/connect/bindings/{profileSlug}/test', 'post', 'Connect', 'bearer', 'Run a live probe of a Connect binding and record its status, latency and tool count'],
  ['/v1/internal/connect-bindings/{orgId}', 'get', 'Internal', 'internal', 'Worker refresh of the enabled Connect bindings for one organization'],
  ['/v1/flows/overlaps', 'get', 'Flow Intelligence', 'bearer', 'Find active flows that share a trigger event or vendor webhook topic'],
  ['/v1/flows/{slug}/analytics', 'get', 'Flow Intelligence', 'bearer', 'Per-node analytics, zero-filled daily run series and a drop-only trigger anomaly report (windowDays 1..90, default 30)'],
  ['/v1/flows/{slug}/audit', 'post', 'Flow Intelligence', 'bearer', 'Audit a stored or draft definition for validation findings, unreachable nodes, draft-node references, missing error flow, unapproved writes, unbound Connect profiles and overlaps', {
    type: 'object',
    properties: { definition: { type: 'object' } },
  }],
  ['/v1/flows/{slug}/recent-events', 'get', 'Flow Intelligence', 'bearer', 'Up to 25 scrubbed recent trigger event samples for the trigger tester'],
  ['/v1/flows/{slug}/backfill', 'post', 'Runs', 'bearer', 'Start deduplicated runs for up to 100 historical items, or preview them with dryRun', {
    type: 'object',
    properties: { items: { type: 'array', maxItems: 100, items: { type: 'object' } }, idempotencyPrefix: { type: 'string' }, dryRun: { type: 'boolean' } },
    required: ['items'],
  }],
  ['/v1/flows/{slug}/vendor-webhooks', 'get', 'Triggers', 'bearer', 'Current vendor webhook provisioning status for the flow: provider, external id, redacted target URL, events, status, last reconcile time and last error code (never a token or signing secret)'],
  ['/v1/flows/{slug}/vendor-webhooks/reconcile', 'post', 'Triggers', 'bearer', 'Idempotently provision or repair the Stripe, GitHub, Linear, Zendesk or Shopify webhook of an active auto-provisioned flow, or clean up stale ones; force re-creates it with a fresh ingress token', {
    type: 'object',
    properties: { force: { type: 'boolean' } },
    additionalProperties: false,
  }],
  ['/v1/flows/{slug}/email-token', 'post', 'Triggers', 'bearer', 'Mint the inbound email ingress token for an active email-trigger flow', {
    type: 'object',
    properties: { webhook_secret_ref: { type: 'string' } },
    required: ['webhook_secret_ref'],
  }],
  ['/v1/runs/bulk-retry', 'post', 'Runs', 'bearer', 'Replay up to 100 failed, cancelled or timed-out runs', {
    type: 'object',
    properties: { runIds: { type: 'array', maxItems: 100, items: { type: 'string' } } },
    required: ['runIds'],
  }],
  ['/v1/runs/bulk-cancel', 'post', 'Runs', 'bearer', 'Cancel up to 100 active runs', {
    type: 'object',
    properties: { runIds: { type: 'array', maxItems: 100, items: { type: 'string' } }, reason: { type: 'string' } },
    required: ['runIds'],
  }],
  ['/v1/agent-ops/summary', 'get', 'Agent Ops', 'bearer', 'Agent-triggered run totals, recent handoffs, active agents, callback outbox health and runs waiting for approval, each with its Action Ledger actionId and approvalUrl'],
  ['/v1/ingress/shopify/events', 'post', 'Shopify', 'shopifyBridge', 'Ingest a Shopify bridge event, deduplicate it on eventId and dispatch matching flows', {
    type: 'object',
    properties: { eventId: { type: 'string' }, topic: { type: 'string' }, shopDomain: { type: 'string' }, shopId: { type: 'string' }, payload: { type: 'object' } },
    required: ['eventId', 'topic', 'payload'],
  }],
  ['/v1/ingress/shopify/data-request', 'post', 'Shopify', 'shopifyBridge', 'GDPR customer data request returning up to 200 matching runs with credentials stripped; always 200, with an empty list for no match or an unlinked shop', {
    type: 'object',
    properties: { shopDomain: { type: 'string' }, shopId: { type: 'string' }, customerId: { type: 'string' }, personKey: { type: 'string' }, orderIds: { type: 'array', maxItems: 50000, items: { type: 'string' } } },
    required: ['shopDomain', 'shopId'],
  }],
  ['/v1/ingress/shopify/redact-customer', 'post', 'Shopify', 'shopifyBridge', 'GDPR customer erasure across run trigger payloads, step outputs and their blobs, replay seeds, re-entry keys, person keys and recent event samples', {
    type: 'object',
    properties: { shopDomain: { type: 'string' }, shopId: { type: 'string' }, customerId: { type: 'string' }, personKey: { type: 'string' }, orderIds: { type: 'array', maxItems: 50000, items: { type: 'string' } } },
    required: ['shopDomain', 'shopId'],
  }],
  ['/v1/ingress/shopify/redact-shop', 'post', 'Shopify', 'shopifyBridge', 'GDPR shop erasure across run trigger payloads, step outputs and their blobs, replay seeds, re-entry keys, person keys and recent event samples', {
    type: 'object',
    properties: { shopDomain: { type: 'string' }, shopId: { type: 'string' } },
    required: ['shopDomain', 'shopId'],
  }],
  ['/v1/ingress/form/{token}', 'get', 'Public Ingress', 'publicToken', 'Public-safe form metadata for rendering a hosted form'],
  ['/v1/ingress/forms/{token}', 'get', 'Public Ingress', 'publicToken', 'Public-safe form metadata for rendering a hosted form'],
  ['/v1/ingress/chat/{token}', 'get', 'Public Ingress', 'publicToken', 'Public-safe chat metadata for rendering a hosted chat'],
  ['/v1/ingress/chats/{token}', 'get', 'Public Ingress', 'publicToken', 'Public-safe chat metadata for rendering a hosted chat'],
  ['/v1/ingress/email/{token}', 'post', 'Public Ingress', 'publicToken', 'HMAC-signed inbound email with attachments stored as organization-scoped blob references', {
    type: 'object',
    properties: {
      messageId: { type: 'string' },
      from: { type: 'string' },
      to: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
      subject: { type: 'string' },
      text: { type: 'string' },
      html: { type: 'string' },
      attachments: { type: 'array', items: { type: 'object', properties: { filename: { type: 'string' }, contentType: { type: 'string' }, contentBase64: { type: 'string' } }, required: ['contentBase64'] } },
    },
    required: ['messageId', 'from', 'to'],
  }],
];

function buildWave4OpenApiPaths(): Record<string, Record<string, unknown>> {
  const security: Record<Wave4Security, unknown[]> = {
    bearer: [{ bearerAuth: [] }],
    shopifyBridge: [{ shopifyBridgeSignature: [] }],
    internal: [{ internalSignature: [] }],
    publicToken: [],
  };
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [path, method, tag, auth, summary, body] of WAVE4_OPERATIONS) {
    const parameters = [...path.matchAll(/\{([A-Za-z]+)\}/g)].map(match => ({ name: match[1], in: 'path', required: true, schema: { type: 'string' } }));
    paths[path] = {
      ...paths[path],
      [method]: {
        tags: [tag],
        security: security[auth],
        summary,
        ...(parameters.length > 0 ? { parameters } : {}),
        ...(body ? { requestBody: { required: true, content: { 'application/json': { schema: body } } } } : {}),
        responses: { '200': { description: 'Success', content: { 'application/json': { schema: { type: 'object' } } } } },
      },
    };
  }
  return paths;
}
