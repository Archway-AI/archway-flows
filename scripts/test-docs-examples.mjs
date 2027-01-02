#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  canonicalizeJson,
  evaluateKernelExpr,
  parseKernelExpr,
  sha256Hex,
  validateFlowDefinition,
} from '../packages/config/dist/index.js';
import {
  computeToolDigest,
  TOP25_CONNECTOR_PACK,
  validateJsonSchema,
} from '../packages/extensions/dist/index.js';
import {
  createAgentActivityServer,
  signInternalRequest,
  signStandaloneWarrant,
} from '../packages/agent-worker/dist/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOC_REL_PATH = 'docs/AGENT-FIRST-GUIDE.md';
const DOC_ABS_PATH = path.join(ROOT, DOC_REL_PATH);

const errors = [];

const SAMPLE_TRIGGER_CONTEXT = {
  trigger: {
    eventType: 'orders/create',
    payload: {
      id: 5678905099,
      admin_graphql_api_id: 'gid://shopify/Order/5678905099',
      name: '#1042',
      total_price: '920.00',
      currency: 'USD',
    },
  },
};

const BUILTIN_TOOLS_BY_NAME = new Map(
  TOP25_CONNECTOR_PACK.flatMap((pack) => pack.tools.map((tool) => [tool.name, tool])),
);

function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractFencedCodeBlocks(markdown) {
  const blocks = [];
  const fenceRe = /^```([A-Za-z0-9_-]*)[ \t]*\n([\s\S]*?)^```[ \t]*$/gm;
  for (const match of markdown.matchAll(fenceRe)) {
    blocks.push({
      lang: (match[1] ?? '').trim().toLowerCase(),
      body: match[2] ?? '',
      startLine: lineAt(markdown, match.index ?? 0),
    });
  }
  return blocks;
}

function stripFencedCodeBlocks(markdown) {
  return markdown.replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, (m) =>
    m.replace(/[^\n]/g, ' '),
  );
}

function isWasmRequired() {
  const raw = (process.env.FLOWS_REQUIRE_WASM ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

async function loadWasmValidator() {
  const entryPath = path.join(ROOT, 'packages/kernel-wasm/dist/index.js');
  const wasmPath = path.join(ROOT, 'packages/kernel-wasm/dist/flows_kernel.wasm');
  if (!existsSync(entryPath) || !existsSync(wasmPath)) {
    return null;
  }
  const mod = await import(pathToFileURL(entryPath).href);
  if (typeof mod.validateFlow !== 'function') {
    return null;
  }
  return mod.validateFlow;
}

function collectApiRoutes() {
  const routes = new Map();
  const addRoute = (routePath, method = '*') => {
    const existing = routes.get(routePath) ?? new Set();
    existing.add(method.toUpperCase());
    routes.set(routePath, existing);
  };

  // 1. apps/api/src/index.ts Hono routes
  const apiIndexPath = path.join(ROOT, 'apps/api/src/index.ts');
  const apiSource = readFileSync(apiIndexPath, 'utf8');
  const constStrings = new Map();
  for (const match of apiSource.matchAll(/const\s+([A-Z0-9_]+)\s*=\s*['"]([^'"]+)['"]/g)) {
    constStrings.set(match[1], match[2]);
  }
  for (const match of apiSource.matchAll(/\bapp\.(get|post|put|patch|delete|all)\(\s*(['"`])([^'"`]+)\2/g)) {
    const method = match[1].toUpperCase();
    let routePath = match[3];
    routePath = routePath.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => constStrings.get(name) ?? `\${${name}}`);
    addRoute(routePath, method);
  }

  // 2. packages/commerce-mcp/src/server.ts routes
  const commerceServerPath = path.join(ROOT, 'packages/commerce-mcp/src/server.ts');
  if (existsSync(commerceServerPath)) {
    const commerceSource = readFileSync(commerceServerPath, 'utf8');
    if (commerceSource.includes("pathname === '/healthz'")) addRoute('/healthz', 'GET');
    if (commerceSource.includes("pathname === '/health'")) addRoute('/health', 'GET');
    if (commerceSource.includes("pathname === '/api/credentials/resolve'")) addRoute('/api/credentials/resolve', 'POST');
    if (commerceSource.includes("pathname !== '/api/mcp'") || commerceSource.includes("pathname === '/api/mcp'")) {
      addRoute('/api/mcp', 'POST');
      addRoute('/api/mcp', 'DELETE');
    }
  }

  // 3. apps/studio/src/app/api/**/route.ts Next.js routes
  const studioApiRoot = path.join(ROOT, 'apps/studio/src/app/api');
  if (existsSync(studioApiRoot)) {
    const walk = (dir) => {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
        } else if (entry === 'route.ts' || entry === 'route.js') {
          const relDir = path.relative(studioApiRoot, dir).split(path.sep).filter(Boolean);
          const routePath = `/api/${relDir.join('/')}`;
          const src = readFileSync(full, 'utf8');
          for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
            if (new RegExp(`export\\s+(?:async\\s+)?function\\s+${m}\\b|export\\s+const\\s+${m}\\b`).test(src)) {
              addRoute(routePath, m);
            }
          }
          addRoute(routePath, '*');
        }
      }
    };
    walk(studioApiRoot);
  }

  return routes;
}

function evaluateTemplateValue(value, context) {
  if (isPlainObject(value) && Object.keys(value).length === 1 && typeof value.$expr === 'string') {
    return evaluateKernelExpr(value.$expr, context);
  }
  if (Array.isArray(value)) {
    return value.map((item) => evaluateTemplateValue(item, context));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = evaluateTemplateValue(entry, context);
    }
    return out;
  }
  return value;
}

function collectTriggerExprReferences(value, out = []) {
  if (isPlainObject(value) && Object.keys(value).length === 1 && typeof value.$expr === 'string') {
    const parsed = parseKernelExpr(value.$expr);
    for (const segments of parsed.paths) {
      if (segments[0] === 'trigger' && segments.length > 1) {
        out.push(segments.join('.'));
      }
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTriggerExprReferences(item, out);
  } else if (isPlainObject(value)) {
    for (const entry of Object.values(value)) collectTriggerExprReferences(entry, out);
  }
  return out;
}

function validateAgentInputBinding(node, label, blockLine) {
  if (!isPlainObject(node.input) || Object.keys(node.input).length === 0) {
    errors.push(
      `[agent-input] ${DOC_REL_PATH}:${blockLine}: ${label} node "${node.id}" must declare a non-empty "input" object referencing trigger fields so the agent executor never receives null business input.`,
    );
    return null;
  }
  let triggerRefs = [];
  try {
    triggerRefs = collectTriggerExprReferences(node.input);
  } catch (err) {
    errors.push(
      `[agent-input] ${DOC_REL_PATH}:${blockLine}: ${label} node "${node.id}" has an invalid $expr in input: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  if (triggerRefs.length === 0) {
    errors.push(
      `[agent-input] ${DOC_REL_PATH}:${blockLine}: ${label} node "${node.id}" input must reference at least one trigger.* field via $expr.`,
    );
    return null;
  }
  let evaluated;
  try {
    evaluated = evaluateTemplateValue(node.input, SAMPLE_TRIGGER_CONTEXT);
  } catch (err) {
    errors.push(
      `[agent-input] ${DOC_REL_PATH}:${blockLine}: ${label} node "${node.id}" input failed to evaluate against sample trigger payload: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  if (!isPlainObject(evaluated) || Object.keys(evaluated).length === 0) {
    errors.push(
      `[agent-input] ${DOC_REL_PATH}:${blockLine}: ${label} node "${node.id}" input evaluated to an empty or non-object value.`,
    );
    return null;
  }
  for (const [key, val] of Object.entries(evaluated)) {
    if (val === null || val === undefined || (typeof val === 'string' && val.trim().length === 0)) {
      errors.push(
        `[agent-input] ${DOC_REL_PATH}:${blockLine}: ${label} node "${node.id}" input.${key} evaluated to empty/null against sample Shopify orders/create trigger.`,
      );
    }
  }
  return evaluated;
}

function buildAgentWorkerHttpRequest(flow, node, evaluatedInput, internalSecret, approvalById) {
  const orgId = 'org_docs_contract';
  const connectProfileSlug = flow?.tenant?.connectProfileSlug ?? 'store-primary';
  const instructions = typeof node.instructions === 'string'
    ? node.instructions
    : String(evaluateTemplateValue(node.instructions, SAMPLE_TRIGGER_CONTEXT));
  const nowMs = Date.now();
  const issuedAt = new Date(nowMs - 5_000).toISOString();
  const expiresAt = new Date(nowMs + 900_000).toISOString();
  const samplePayloadSha256 = sha256Hex(canonicalizeJson({ orderId: evaluatedInput.orderId ?? 'sample' }));

  if (node.type === 'agent') {
    const refExpr = isPlainObject(node.warrantRef) ? node.warrantRef.$expr : null;
    const match = typeof refExpr === 'string' ? /^steps\.([a-z_][a-z0-9_]{0,62})\.output\.warrant$/.exec(refExpr) : null;
    const approval = match ? approvalById.get(match[1]) : undefined;
    const governedTool = approval?.governedTool ?? 'shopify_capture_payment';
    const actionId = 'local_act_docs_agent_1';
    const warrantToken = signStandaloneWarrant(
      {
        warrantId: 'local_war_docs_agent_1',
        actionId,
        orgId,
        action: approval?.ledgerAction ?? 'shopify.order.capture_payment',
        payloadSha256: samplePayloadSha256,
        issuedAt,
        expiresAt,
      },
      internalSecret,
    );
    return {
      orgId,
      connectProfileSlug,
      instructions,
      input: evaluatedInput,
      allowedTools: node.allowedTools,
      maxSteps: node.maxSteps,
      timeoutMs: node.timeoutMs,
      outputSchema: node.outputSchema,
      allowGovernedWrites: node.allowGovernedWrites === true,
      ...(isPlainObject(node.schemaHashes) ? { schemaHashes: node.schemaHashes } : {}),
      ...(node.allowGovernedWrites === true
        ? {
            warrant: {
              actionId,
              warrantToken,
              orgId,
              tool: governedTool,
              expiresAt,
            },
          }
        : {}),
      workflowId: `wf_${flow.slug}`,
      nodeId: node.id,
    };
  }

  const idempotencyKey = node.idempotencyKey !== undefined
    ? String(evaluateTemplateValue(node.idempotencyKey, SAMPLE_TRIGGER_CONTEXT))
    : undefined;
  const resolvedWarrants = {};
  if (node.mutationPolicy === 'warrant_required' && isPlainObject(node.warrants)) {
    for (const [tool, binding] of Object.entries(node.warrants)) {
      const refExpr = isPlainObject(binding) && isPlainObject(binding.warrantRef) ? binding.warrantRef.$expr : null;
      const match = typeof refExpr === 'string' ? /^steps\.([a-z_][a-z0-9_]{0,62})\.output\.warrant$/.exec(refExpr) : null;
      const approval = match ? approvalById.get(match[1]) : undefined;
      const actionId = `local_act_docs_loop_${tool}`;
      const warrantToken = signStandaloneWarrant(
        {
          warrantId: `local_war_docs_loop_${tool}`,
          actionId,
          orgId,
          action: approval?.ledgerAction ?? 'shopify.order.capture_payment',
          payloadSha256: samplePayloadSha256,
          issuedAt,
          expiresAt,
        },
        internalSecret,
      );
      const evaluatedGovernedArgs = isPlainObject(approval?.governedArgs)
        ? evaluateTemplateValue(approval.governedArgs, SAMPLE_TRIGGER_CONTEXT)
        : { order_id: String(evaluatedInput.orderId ?? 'gid://shopify/Order/5678905099') };
      resolvedWarrants[tool] = {
        actionId,
        warrantToken,
        orgId,
        tool,
        expiresAt,
        schemaHash: binding.schemaHash,
        argsSha256: `sha256:${sha256Hex(canonicalizeJson(evaluatedGovernedArgs))}`,
      };
    }
  }

  return {
    mode: 'agent_loop',
    orgId,
    connectProfileSlug,
    instructions,
    input: evaluatedInput,
    allowedTools: node.allowedTools,
    maxTurns: node.maxTurns,
    maxTokens: node.maxTokens,
    timeoutMs: node.timeoutMs,
    mutationPolicy: node.mutationPolicy ?? 'read_only',
    ...(Object.keys(resolvedWarrants).length > 0 ? { resolvedWarrants } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    outputSchema: node.outputSchema,
    workflowId: `wf_${flow.slug}`,
    nodeId: node.id,
    invocationId: `inv_${flow.slug}_${node.id}`,
  };
}

async function verifyAgentWorkerHttpContract(payloads) {
  if (payloads.length === 0) return;
  const internalSecret = 'docs-example-contract-check-secret-0123456789';
  const receivedUserMessages = [];
  const server = createAgentActivityServer({
    internalAuthSecret: internalSecret,
    deps: {
      provider: {
        system: 'docs_contract_stub',
        defaultModel: 'docs-contract-model',
        async complete(req) {
          const userMsg = req.messages.find((m) => m.role === 'user');
          receivedUserMessages.push(userMsg?.content ?? null);
          return {
            content: JSON.stringify({ captured: false, summary: 'Verified request payload contract' }),
            usage: { inputTokens: 16, outputTokens: 12 },
            finishReason: 'stop',
          };
        },
      },
      toolExecutor: {
        async listTools(ctx) {
          return ctx.allowedTools.map((name) => {
            const builtin = BUILTIN_TOOLS_BY_NAME.get(name);
            if (!builtin) {
              return { name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } };
            }
            return {
              name: builtin.name,
              description: builtin.description,
              inputSchema: builtin.inputSchema,
              outputSchema: builtin.outputSchema,
              annotations: builtin.annotations,
            };
          });
        },
        async callTool() {
          throw new Error('unexpected tool call during contract check');
        },
      },
    },
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  try {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    let idx = 0;
    for (const { label, blockLine, flow, node, evaluatedInput, approvalById } of payloads) {
      idx += 1;
      const reqPayload = buildAgentWorkerHttpRequest(flow, node, evaluatedInput, internalSecret, approvalById);
      const rawBody = JSON.stringify(reqPayload);
      const nowSec = Math.floor(Date.now() / 1000);
      const sig = signInternalRequest('POST', '/activities/agent.run', rawBody, internalSecret, nowSec);
      const res = await fetch(`${baseUrl}/activities/agent.run`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-org-id': reqPayload.orgId,
          'x-archway-internal-signature': sig,
          'x-archway-request-id': `docs_contract_${idx}`,
        },
        body: rawBody,
      });
      if (res.status !== 200) {
        errors.push(
          `[agent-http-contract] ${DOC_REL_PATH}:${blockLine}: ${label} node "${node.id}" HTTP request returned status ${res.status} (${await res.text()}).`,
        );
        continue;
      }
      const body = await res.json();
      if (!body?.ok) {
        errors.push(
          `[agent-http-contract] ${DOC_REL_PATH}:${blockLine}: ${label} node "${node.id}" rejected by packages/agent-worker: ${body?.code ?? 'UNKNOWN'} (${body?.message ?? ''}).`,
        );
        continue;
      }
      const userContent = receivedUserMessages.at(-1);
      let parsedUser;
      try {
        parsedUser = typeof userContent === 'string' ? JSON.parse(userContent) : null;
      } catch {
        parsedUser = null;
      }
      if (!isPlainObject(parsedUser) || Object.keys(parsedUser).length === 0) {
        errors.push(
          `[agent-http-contract] ${DOC_REL_PATH}:${blockLine}: ${label} node "${node.id}" delivered empty/null business input to model prompt.`,
        );
      }
    }
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

function validateAgentWorkerRuntimeContract(flow, blockLine, httpContractTargets) {
  const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
  const edges = Array.isArray(flow.edges) ? flow.edges : [];
  const approvalById = new Map(
    nodes
      .filter((n) => isPlainObject(n) && n.type === 'approval' && typeof n.id === 'string')
      .map((n) => [n.id, n]),
  );

  const hasApprovedEdge = (approvalId, targetId) =>
    edges.some((e) => isPlainObject(e) && e.from === approvalId && e.port === 'approved' && e.to === targetId);

  const checkClosedOutputSchema = (node, label) => {
    const schema = node.outputSchema;
    if (
      !isPlainObject(schema) ||
      schema.type !== 'object' ||
      !isPlainObject(schema.properties) ||
      Object.keys(schema.properties).length === 0 ||
      schema.additionalProperties !== false ||
      !validateJsonSchema(schema)
    ) {
      errors.push(
        `[workflow-schema] ${DOC_REL_PATH}:${blockLine}: ${label} node "${node.id}" must declare a valid closed object outputSchema with properties and additionalProperties: false.`,
      );
    }
  };

  const verifyBuiltinPin = (toolName, schemaHash, label) => {
    const builtin = BUILTIN_TOOLS_BY_NAME.get(toolName);
    if (!builtin) return;
    const expected = computeToolDigest(builtin);
    if (schemaHash !== expected) {
      errors.push(
        `[schema-hash-drift] ${DOC_REL_PATH}:${blockLine}: ${label} pins "${toolName}" to ${schemaHash}, expected ${expected}.`,
      );
    }
  };

  for (const node of nodes) {
    if (!isPlainObject(node)) continue;
    if (node.type === 'approval' && typeof node.governedTool === 'string' && typeof node.governedSchemaHash === 'string') {
      verifyBuiltinPin(node.governedTool, node.governedSchemaHash, `approval node "${node.id}"`);
      if (node.target === undefined) {
        errors.push(`[approval-runtime] ${DOC_REL_PATH}:${blockLine}: approval node "${node.id}" must declare a non-empty target.`);
      } else {
        const evaluatedTarget = evaluateTemplateValue(node.target, SAMPLE_TRIGGER_CONTEXT);
        if (typeof evaluatedTarget !== 'string' || evaluatedTarget.trim().length === 0) {
          errors.push(`[approval-runtime] ${DOC_REL_PATH}:${blockLine}: approval node "${node.id}" target evaluated to empty/non-string value.`);
        }
      }
      if (!isPlainObject(node.governedArgs) || Object.keys(node.governedArgs).length === 0) {
        errors.push(`[approval-runtime] ${DOC_REL_PATH}:${blockLine}: approval node "${node.id}" must declare a non-empty governedArgs object.`);
      } else {
        const evaluatedArgs = evaluateTemplateValue(node.governedArgs, SAMPLE_TRIGGER_CONTEXT);
        const toolSpec = BUILTIN_TOOLS_BY_NAME.get(node.governedTool);
        if (toolSpec) {
          const toolHash = computeToolDigest({
            name: toolSpec.name,
            inputSchema: toolSpec.inputSchema,
            outputSchema: toolSpec.outputSchema,
            annotations: toolSpec.annotations,
          });
          const probe = validateFlowDefinition(
            {
              schema: 'archway.flows.definition.v1',
              slug: 'docs-governed-args-probe',
              title: 'Docs governedArgs probe',
              tenant: { connectProfileSlug: 'store-primary' },
              trigger: { id: 'start', type: 'manual' },
              nodes: [
                {
                  id: 'probe_tool',
                  type: 'connect_tool',
                  tool: toolSpec.name,
                  schemaHash: toolHash,
                  sideEffects: 'non_idempotent',
                  idempotencyKey: { $expr: 'trigger.id' },
                  args: evaluatedArgs,
                },
              ],
              edges: [{ from: 'start', port: 'out', to: 'probe_tool' }],
            },
            {
              strict: true,
              toolSchemas: new Map([
                [
                  toolSpec.name,
                  {
                    name: toolSpec.name,
                    schemaHash: toolHash,
                    inputSchema: toolSpec.inputSchema,
                    outputSchema: toolSpec.outputSchema,
                    annotations: toolSpec.annotations,
                  },
                ],
              ]),
            },
          );
          if (!probe.ok) {
            errors.push(
              `[approval-runtime] ${DOC_REL_PATH}:${blockLine}: approval node "${node.id}" evaluated governedArgs ${JSON.stringify(evaluatedArgs)} do not match ${node.governedTool} inputSchema: ${probe.findings.map((f) => f.message).join('; ')}`,
            );
          }
        }
      }
    } else if (node.type === 'agent') {
      const instr = node.instructions;
      const validInstr =
        (typeof instr === 'string' && instr.trim().length > 0) ||
        (isPlainObject(instr) && Object.keys(instr).length === 1 && typeof instr.$expr === 'string' && instr.$expr.trim().length > 0);
      if (!validInstr) {
        errors.push(`[agent-runtime] ${DOC_REL_PATH}:${blockLine}: agent node "${node.id}" requires non-empty instructions.`);
      }
      const timeoutMs =
        typeof node.timeoutMs === 'number'
          ? node.timeoutMs
          : typeof node.timeoutSec === 'number'
            ? node.timeoutSec * 1000
            : typeof node.timeout === 'number'
              ? node.timeout * 1000
              : NaN;
      if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 300_000) {
        errors.push(`[agent-runtime] ${DOC_REL_PATH}:${blockLine}: agent node "${node.id}" requires timeoutMs in 100..300000.`);
      }
      checkClosedOutputSchema(node, 'agent');
      if (isPlainObject(node.schemaHashes)) {
        for (const [toolName, hash] of Object.entries(node.schemaHashes)) {
          if (typeof hash === 'string') verifyBuiltinPin(toolName, hash, `agent node "${node.id}"`);
        }
      }
      if (node.allowGovernedWrites === true) {
        const refExpr = isPlainObject(node.warrantRef) ? node.warrantRef.$expr : null;
        const m = typeof refExpr === 'string' ? /^steps\.([a-z_][a-z0-9_]{0,62})\.output\.warrant$/.exec(refExpr) : null;
        if (!m || !approvalById.has(m[1])) {
          errors.push(
            `[agent-runtime] ${DOC_REL_PATH}:${blockLine}: agent node "${node.id}" with allowGovernedWrites: true must bind warrantRef to an approval node.`,
          );
        } else if (!hasApprovedEdge(m[1], node.id)) {
          errors.push(
            `[agent-runtime] ${DOC_REL_PATH}:${blockLine}: approval node "${m[1]}" must connect its "approved" port to agent node "${node.id}".`,
          );
        }
      }
      const evaluatedInput = validateAgentInputBinding(node, 'agent', blockLine);
      if (evaluatedInput) {
        httpContractTargets.push({ label: 'agent', blockLine, flow, node, evaluatedInput, approvalById });
      }
    } else if (node.type === 'agent_loop') {
      checkClosedOutputSchema(node, 'agent_loop');
      if (node.mutationPolicy === 'warrant_required' && isPlainObject(node.warrants)) {
        for (const [tool, warrant] of Object.entries(node.warrants)) {
          const refExpr = isPlainObject(warrant) && isPlainObject(warrant.warrantRef) ? warrant.warrantRef.$expr : null;
          const m = typeof refExpr === 'string' ? /^steps\.([a-z_][a-z0-9_]{0,62})\.output\.warrant$/.exec(refExpr) : null;
          if (!m || !approvalById.has(m[1]) || !hasApprovedEdge(m[1], node.id)) {
            errors.push(
              `[agent-loop-runtime] ${DOC_REL_PATH}:${blockLine}: warranted tool "${tool}" on agent_loop "${node.id}" must be gated by an approval "approved" edge.`,
            );
          }
          if (isPlainObject(warrant) && typeof warrant.schemaHash === 'string') {
            verifyBuiltinPin(tool, warrant.schemaHash, `agent_loop node "${node.id}"`);
          }
        }
      }
      const evaluatedInput = validateAgentInputBinding(node, 'agent_loop', blockLine);
      if (evaluatedInput) {
        httpContractTargets.push({ label: 'agent_loop', blockLine, flow, node, evaluatedInput, approvalById });
      }
    }
  }
}

function extractDocumentedRoutes(markdown) {
  const found = [];
  const seen = new Set();

  // Match explicit HTTP method + path: e.g. `POST /v1/flows/:slug/shadow-replay`
  const methodPathRe = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/(?:v1\/|\.well-known\/|llms\.txt\b|healthz\b|api\/)[A-Za-z0-9_.:/-]*)/g;
  for (const match of markdown.matchAll(methodPathRe)) {
    const method = match[1];
    const routePath = match[2].replace(/[),.;]+$/, '');
    const line = lineAt(markdown, match.index ?? 0);
    const key = `${line}:${method}:${routePath}`;
    if (!seen.has(key)) {
      seen.add(key);
      found.push({ method, routePath, line });
    }
  }

  // Match bare route paths in inline code or URLs (e.g. `/.well-known/agent.json`, `/v1/mcp`, `http://127.0.0.1:4101/v1/mcp/agent`)
  const barePathRe = /(?:https?:\/\/[0-9A-Za-z.:-]+|(?<![A-Za-z0-9_:/.-]))(\/(?:v1\/|\.well-known\/|llms\.txt\b|healthz\b|api\/)[A-Za-z0-9_.:/-]*)/g;
  for (const match of markdown.matchAll(barePathRe)) {
    const routePath = match[1].replace(/[),.;"'\]]+$/, '');
    const line = lineAt(markdown, match.index ?? 0);
    const alreadyOnLine = found.some((entry) => entry.line === line && entry.routePath === routePath);
    if (!alreadyOnLine) {
      const key = `${line}:*:${routePath}`;
      if (!seen.has(key)) {
        seen.add(key);
        found.push({ method: null, routePath, line });
      }
    }
  }

  return found;
}

function extractInternalMarkdownLinks(markdown) {
  const scrubbed = stripFencedCodeBlocks(markdown);
  const links = [];
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
  for (const match of scrubbed.matchAll(linkRe)) {
    const rawTarget = (match[1] ?? '').trim().split(/\s+/)[0] ?? '';
    if (
      !rawTarget ||
      rawTarget.startsWith('#') ||
      rawTarget.startsWith('http://') ||
      rawTarget.startsWith('https://') ||
      rawTarget.startsWith('mailto:')
    ) {
      continue;
    }
    const cleanTarget = rawTarget.split('#')[0].split('?')[0];
    if (!cleanTarget) continue;
    links.push({
      target: cleanTarget,
      line: lineAt(scrubbed, match.index ?? 0),
    });
  }
  return links;
}

async function main() {
  if (!existsSync(DOC_ABS_PATH)) {
    console.error(`Missing documentation file: ${DOC_REL_PATH}`);
    process.exit(1);
  }
  const markdown = readFileSync(DOC_ABS_PATH, 'utf8');
  const requireWasm = isWasmRequired();
  let wasmValidateFlow = null;
  try {
    wasmValidateFlow = await loadWasmValidator();
  } catch (err) {
    if (requireWasm) {
      errors.push(
        `[wasm-required] FLOWS_REQUIRE_WASM=1 is set, but loading packages/kernel-wasm/dist failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (requireWasm && !wasmValidateFlow) {
    errors.push(
      '[wasm-required] FLOWS_REQUIRE_WASM=1 is set, but packages/kernel-wasm/dist/index.js or flows_kernel.wasm is missing or does not export validateFlow.',
    );
  }

  // 1. Parse and validate all fenced JSON workflow examples
  const blocks = extractFencedCodeBlocks(markdown);
  const jsonBlocks = blocks.filter((b) => b.lang === 'json');
  let workflowExamplesChecked = 0;
  let sawAgentNode = false;
  let sawAgentLoopNode = false;
  const httpContractTargets = [];

  for (const block of jsonBlocks) {
    let parsed;
    try {
      parsed = JSON.parse(block.body);
    } catch (err) {
      errors.push(
        `[json-parse] ${DOC_REL_PATH}:${block.startLine}: fenced \`\`\`json block is invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    const isWorkflowExample =
      isPlainObject(parsed) &&
      (Array.isArray(parsed.nodes) ||
        (typeof parsed.schema === 'string' && parsed.schema.startsWith('archway.flows.')) ||
        (Object.hasOwn(parsed, 'version') && Object.hasOwn(parsed, 'nodes')));
    if (!isWorkflowExample) continue;

    workflowExamplesChecked += 1;
    const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
    if (nodes.some((n) => isPlainObject(n) && n.type === 'agent')) sawAgentNode = true;
    if (nodes.some((n) => isPlainObject(n) && n.type === 'agent_loop')) sawAgentLoopNode = true;

    const tsResult = validateFlowDefinition(parsed, { strict: true });
    const tsErrors = tsResult.findings.filter((f) => f.severity === 'error');
    if (!tsResult.ok || tsErrors.length > 0) {
      for (const f of tsErrors) {
        errors.push(`[ts-validate] ${DOC_REL_PATH}:${block.startLine}: ${f.rule} at ${f.path}: ${f.message}`);
      }
      if (tsErrors.length === 0) {
        errors.push(`[ts-validate] ${DOC_REL_PATH}:${block.startLine}: validateFlowDefinition returned ok=false.`);
      }
    }

    if (wasmValidateFlow) {
      const wasmResult = await wasmValidateFlow(parsed);
      const wasmErrors = Array.isArray(wasmResult?.errors) ? wasmResult.errors : [];
      if (!wasmResult?.valid || wasmErrors.length > 0) {
        for (const f of wasmErrors) {
          errors.push(
            `[wasm-validate] ${DOC_REL_PATH}:${block.startLine}: ${f.code ?? 'WASM_ERROR'} at ${f.path ?? '$'}: ${f.message ?? JSON.stringify(f)}`,
          );
        }
        if (wasmErrors.length === 0) {
          errors.push(`[wasm-validate] ${DOC_REL_PATH}:${block.startLine}: WASM validateFlow returned valid=false.`);
        }
      }
    }

    validateAgentWorkerRuntimeContract(parsed, block.startLine, httpContractTargets);
  }

  if (workflowExamplesChecked < 2 || !sawAgentNode || !sawAgentLoopNode) {
    errors.push(
      `[workflow-coverage] ${DOC_REL_PATH}: expected complete validated workflow examples for both "agent" and "agent_loop" (found ${workflowExamplesChecked} workflow examples; agent=${sawAgentNode}, agent_loop=${sawAgentLoopNode}).`,
    );
  }

  if (httpContractTargets.length > 0) {
    await verifyAgentWorkerHttpContract(httpContractTargets);
  }

  // 2. Verify accurate agent-worker HTTP execution wiring & Compose profile documentation
  for (const needle of [
    'ARCHWAY_FLOWS_AGENT_WORKER_URL=http://127.0.0.1:4106',
    'ARCHWAY_AGENT_LLM_BASE_URL=',
    'ARCHWAY_FLOWS_STANDALONE_APPROVALS=1',
  ]) {
    if (!markdown.includes(needle)) {
      errors.push(`[agent-wiring-doc] ${DOC_REL_PATH}: missing required agent-worker wiring reference "${needle}".`);
    }
  }
  if (/docker\s+compose\s+--profile\s+agents\b/.test(markdown)) {
    errors.push(
      `[agent-wiring-doc] ${DOC_REL_PATH}: found bare "docker compose --profile agents" without an explicit -f <compose-file>; default docker-compose.yml only defines postgres and temporal.`,
    );
  }
  const composeFiles = new Set();
  for (const match of markdown.matchAll(/docker\s+compose\s+-f\s+([A-Za-z0-9_.-]+)\s+--profile\s+agents\b/g)) {
    composeFiles.add(match[1]);
  }
  for (const requiredFile of ['compose.quickstart.yml', 'docker-compose.prebuilt.yml']) {
    if (!composeFiles.has(requiredFile)) {
      errors.push(
        `[agent-wiring-doc] ${DOC_REL_PATH}: missing documented Compose command using "docker compose -f ${requiredFile} --profile agents ...".`,
      );
    }
  }
  const extractServiceBlock = (yamlText, serviceName) => {
    const lines = yamlText.split(/\r?\n/);
    const startIdx = lines.findIndex((line) => line === `  ${serviceName}:`);
    if (startIdx === -1) return '';
    const block = [];
    for (let i = startIdx + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^[a-zA-Z0-9_-]+:/.test(line) || /^  [a-zA-Z0-9_-]+:/.test(line)) break;
      block.push(line);
    }
    return block.join('\n');
  };
  const dockerCheck = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
  const hasDockerCompose = dockerCheck.status === 0;
  const composePlaceholders = {
    POSTGRES_ADMIN_PASSWORD: 'docs-check-pg-admin-password',
    FLOWS_APP_PASSWORD: 'docs-check-flows-app-password',
    ARCHWAY_FLOWS_INTERNAL_SECRET: 'docs-check-internal-secret',
    ARCHWAY_FLOWS_BRIDGE_SECRET: 'docs-check-bridge-secret',
    ARCHWAY_FLOWS_TOKEN: 'docs-check-flows-token',
    COMMERCE_MCP_TOKEN: 'docs-check-commerce-token',
    ARCHWAY_FLOWS_AGENT_WORKER_URL: 'http://127.0.0.1:4106',
    ARCHWAY_AGENT_LLM_BASE_URL: 'https://api.openai.com/v1',
  };
  const composeSandbox = hasDockerCompose ? mkdtempSync(path.join(tmpdir(), 'flows-docs-compose-')) : null;
  const composeEnvFile = composeSandbox ? path.join(composeSandbox, '.env') : null;
  try {
    if (composeEnvFile) {
      writeFileSync(
        composeEnvFile,
        Object.entries(composePlaceholders)
          .map(([k, v]) => `${k}=${v}`)
          .join('\n') + '\n',
        'utf8',
      );
    }
    const cleanComposeEnv = { ...process.env, ...composePlaceholders };
    for (const fileName of composeFiles) {
      const composePath = path.join(ROOT, fileName);
      if (!existsSync(composePath)) {
        errors.push(`[agent-wiring-doc] ${DOC_REL_PATH}: referenced Compose file "${fileName}" does not exist.`);
        continue;
      }
      const yamlText = readFileSync(composePath, 'utf8');
      const flowsWorkerBlock = extractServiceBlock(yamlText, 'flows-worker');
      const agentWorkerBlock = extractServiceBlock(yamlText, 'agent-worker');
      if (!flowsWorkerBlock) {
        errors.push(`[agent-wiring-doc] ${fileName}: missing "flows-worker" service required by documented agents profile.`);
      } else if (!flowsWorkerBlock.includes('ARCHWAY_FLOWS_AGENT_WORKER_URL')) {
        errors.push(`[agent-wiring-doc] ${fileName}: "flows-worker" service does not forward ARCHWAY_FLOWS_AGENT_WORKER_URL.`);
      }
      if (!agentWorkerBlock) {
        errors.push(`[agent-wiring-doc] ${fileName}: missing "agent-worker" service required by documented agents profile.`);
      } else {
        if (!/profiles:\s*(?:\[\s*["']?agents["']?\s*\]|\r?\n\s*-\s*["']?agents["']?)/.test(agentWorkerBlock)) {
          errors.push(`[agent-wiring-doc] ${fileName}: "agent-worker" service is not attached to the "agents" profile.`);
        }
        if (!agentWorkerBlock.includes('ARCHWAY_AGENT_LLM_BASE_URL')) {
          errors.push(`[agent-wiring-doc] ${fileName}: "agent-worker" service does not declare ARCHWAY_AGENT_LLM_BASE_URL.`);
        }
      }
      if (hasDockerCompose && composeEnvFile) {
        const rendered = spawnSync(
          'docker',
          ['compose', '--env-file', composeEnvFile, '-f', composePath, '--profile', 'agents', 'config', '--services'],
          { cwd: ROOT, env: cleanComposeEnv, encoding: 'utf8' },
        );
        if (rendered.status !== 0) {
          errors.push(`[agent-wiring-doc] docker compose -f ${fileName} --profile agents config --services failed: ${(rendered.stderr || rendered.stdout || '').trim()}`);
        } else {
          const services = new Set(rendered.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
          for (const requiredService of ['flows-worker', 'agent-worker']) {
            if (!services.has(requiredService)) {
              errors.push(`[agent-wiring-doc] docker compose -f ${fileName} --profile agents config --services did not render "${requiredService}".`);
            }
          }
        }
      }
    }
  } finally {
    if (composeSandbox) {
      rmSync(composeSandbox, { recursive: true, force: true });
    }
  }

  // 3. Verify every documented API route exists in apps/api, commerce-mcp, or studio
  const knownRoutes = collectApiRoutes();
  const documentedRoutes = extractDocumentedRoutes(markdown);
  if (documentedRoutes.length === 0) {
    errors.push(`[routes] ${DOC_REL_PATH}: no documented API routes extracted.`);
  }
  for (const { method, routePath, line } of documentedRoutes) {
    const methods = knownRoutes.get(routePath);
    if (!methods) {
      errors.push(`[phantom-route] ${DOC_REL_PATH}:${line}: documented route "${method ? `${method} ` : ''}${routePath}" does not exist in API/MCP/Studio route definitions.`);
    } else if (method && !methods.has(method) && !methods.has('ALL') && !methods.has('*')) {
      errors.push(
        `[route-method] ${DOC_REL_PATH}:${line}: documented route "${method} ${routePath}" is registered only for [${[...methods].sort().join(', ')}].`,
      );
    }
  }

  // 4. Verify every internal Markdown link resolves to an existing file
  const links = extractInternalMarkdownLinks(markdown);
  const docDir = path.dirname(DOC_ABS_PATH);
  for (const { target, line } of links) {
    const resolved = path.resolve(docDir, target);
    if (!existsSync(resolved)) {
      errors.push(`[broken-link] ${DOC_REL_PATH}:${line}: internal Markdown link "${target}" does not resolve to an existing file (${path.relative(ROOT, resolved)}).`);
    }
  }

  if (errors.length > 0) {
    console.error(`docs/AGENT-FIRST-GUIDE.md verification FAILED (${errors.length} issue${errors.length === 1 ? '' : 's'}):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `docs/AGENT-FIRST-GUIDE.md verification PASSED: ` +
      `${jsonBlocks.length} JSON blocks parsed, ` +
      `${workflowExamplesChecked} workflow examples validated (TS strict${wasmValidateFlow ? ' + WASM' : ', WASM unavailable'}), ` +
      `${httpContractTargets.length} agent-worker HTTP payloads verified, ` +
      `${documentedRoutes.length} documented API routes verified, ` +
      `${links.length} internal Markdown links resolved.`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
