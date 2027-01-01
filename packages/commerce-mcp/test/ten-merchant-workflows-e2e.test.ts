import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import test from 'node:test';
import {
  evaluateKernelExpr,
  evaluateKernelFilter,
  validateFlowDefinition,
} from '@archwayai/flows-config';
import {
  exportTop25ConnectTools,
  matchesJsonSchema,
  type JsonSchema,
} from '@archwayai/flows-extensions';
import {
  WORKFLOW_TESTED_TOOLS,
  WORKFLOW_TESTED_WORKFLOWS,
  loadCommerceMcpConfigFromEnv,
  startCommerceMcpServer,
  type StartedCommerceMcpServer,
} from '../dist/index.js';

export { WORKFLOW_TESTED_TOOLS, WORKFLOW_TESTED_WORKFLOWS };

const STANDALONE_DIR = new URL('../../../examples/standalone/', import.meta.url);
const observedWorkflowTools = new Map<number, Set<string>>();
const executedStandaloneFlows = new Set<string>();
let activeWorkflowNumber: number | null = null;

function beginWorkflowTracking(workflowNumber: number): void {
  activeWorkflowNumber = workflowNumber;
  if (!observedWorkflowTools.has(workflowNumber)) {
    observedWorkflowTools.set(workflowNumber, new Set<string>());
  }
}

function assertWorkflowCoverage(workflowNumber: number): void {
  const expected = WORKFLOW_TESTED_WORKFLOWS.find(wf => wf.number === workflowNumber);
  assert.ok(expected, `missing WORKFLOW_TESTED_WORKFLOWS entry for workflow ${workflowNumber}`);
  const actual = [...(observedWorkflowTools.get(workflowNumber) ?? new Set<string>())].sort();
  assert.deepEqual(
    actual,
    [...expected.tools].sort(),
    `Workflow ${workflowNumber} invoked tools drifted from WORKFLOW_TESTED_WORKFLOWS`,
  );
  activeWorkflowNumber = null;
}

interface RecordedUpstreamCall {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
  readonly operation?: string;
}

interface MockServerHandle {
  readonly url: string;
  readonly requests: RecordedUpstreamCall[];
  readonly close: () => Promise<void>;
}

interface McpCallOutcome {
  readonly status: number;
  readonly modeHeader: string | null;
  readonly isError: boolean;
  readonly meta: unknown;
  readonly output?: Record<string, unknown>;
  readonly error?: { readonly code: string; readonly message: string; readonly provider?: string; readonly status?: number };
}

const top25ByName = new Map(exportTop25ConnectTools().map(t => [t.name, t]));
const BEARER_TOKEN = 'astra-m2-ten-workflows-e2e-token-0123456789abcdef';

async function startUpstreamServer(
  handler: (req: RecordedUpstreamCall) => { readonly status?: number; readonly body: unknown },
): Promise<MockServerHandle> {
  const requests: RecordedUpstreamCall[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let operation: string | undefined;
    if (rawBody.startsWith('{')) {
      try {
        const parsed = JSON.parse(rawBody) as { query?: string };
        if (typeof parsed.query === 'string') {
          const match = /\b(?:query|mutation)\s+([A-Za-z0-9_]+)/.exec(parsed.query);
          if (match) operation = match[1];
        }
      } catch {
        // Not GraphQL JSON
      }
    }
    const call: RecordedUpstreamCall = {
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      body: rawBody,
      ...(operation ? { operation } : {}),
    };
    requests.push(call);
    const outcome = handler(call);
    res.writeHead(outcome.status ?? 200, { 'content-type': 'application/json' });
    res.end(typeof outcome.body === 'string' ? outcome.body : JSON.stringify(outcome.body));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}

async function callMcpTool(
  baseUrl: string,
  name: string,
  args: Record<string, unknown>,
  options: { readonly idempotencyKey?: string } = {},
): Promise<McpCallOutcome> {
  if (activeWorkflowNumber !== null) {
    observedWorkflowTools.get(activeWorkflowNumber)!.add(name);
  }
  const response = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${BEARER_TOKEN}`,
      'content-type': 'application/json',
      'x-archway-org-id': 'org_merchant_e2e',
      'x-archway-connect-profile': 'store-primary',
      ...(options.idempotencyKey ? { 'idempotency-key': options.idempotencyKey } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `${name}:${Date.now()}`,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  assert.equal(response.status, 200, `${name} HTTP status`);
  const modeHeader = response.headers.get('x-archway-commerce-mode');
  assert.equal(modeHeader, 'live', `${name} must run strictly in live mode`);
  const payload = (await response.json()) as {
    result: {
      isError: boolean;
      _meta?: unknown;
      structuredContent?: Record<string, unknown>;
      content: Array<{ text: string }>;
    };
  };
  assert.equal(payload.result._meta, undefined, `${name} must never return simulated demo _meta in live mode`);
  if (payload.result.isError) {
    const parsedErr = JSON.parse(payload.result.content[0]!.text) as {
      code: string;
      message: string;
      provider?: string;
      status?: number;
    };
    return { status: response.status, modeHeader, isError: true, meta: payload.result._meta, error: parsedErr };
  }
  const output = payload.result.structuredContent!;
  const schema = top25ByName.get(name)!.outputSchema as JsonSchema;
  assert.equal(matchesJsonSchema(output, schema), true, `${name} outputSchema mismatch: ${JSON.stringify(output)}`);
  return { status: response.status, modeHeader, isError: false, meta: payload.result._meta, output };
}

interface FlowNodeSpec {
  readonly id: string;
  readonly type: string;
  readonly tool?: string;
  readonly schemaHash?: string;
  readonly sideEffects?: string;
  readonly onError?: { readonly strategy?: string };
  readonly idempotencyKey?: unknown;
  readonly args?: unknown;
  readonly output?: Record<string, unknown>;
  readonly condition?: unknown;
  readonly cases?: ReadonlyArray<{ readonly port: string; readonly condition: unknown }>;
  readonly durationSec?: number;
  readonly message?: string;
  readonly items?: unknown;
  readonly input?: unknown;
  readonly op?: string;
  readonly field?: string;
  readonly skipNulls?: boolean;
  readonly keyExpr?: string;
  readonly body?: {
    readonly entry: string;
    readonly nodes: readonly FlowNodeSpec[];
    readonly edges: readonly { readonly from: string; readonly port: string; readonly to: string }[];
  };
  readonly governedTool?: string;
  readonly governedSchemaHash?: string;
}

interface FlowDefinitionSpec {
  readonly slug: string;
  readonly trigger: {
    readonly id: string;
    readonly type: string;
    readonly provider?: string;
    readonly eventTypes?: readonly string[];
  };
  readonly nodes: readonly FlowNodeSpec[];
  readonly edges: readonly { readonly from: string; readonly port: string; readonly to: string }[];
  pinData?: unknown;
}

function resolveExprValue(value: unknown, ctx: Record<string, unknown>): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => resolveExprValue(item, ctx));
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === '$expr' && typeof record.$expr === 'string') {
    return evaluateKernelExpr(record.$expr, ctx);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = resolveExprValue(v, ctx);
  }
  return out;
}

async function listLiveMcpDigests(baseUrl: string): Promise<Map<string, string>> {
  const response = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${BEARER_TOKEN}`,
      'content-type': 'application/json',
      'x-archway-org-id': 'org_merchant_e2e',
      'x-archway-connect-profile': 'store-primary',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'list-tools-e2e', method: 'tools/list' }),
  });
  assert.equal(response.status, 200);
  const payload = (await response.json()) as {
    result: { tools: Array<{ name: string; _meta?: { digest?: string } }> };
  };
  return new Map(
    payload.result.tools
      .filter(t => typeof t._meta?.digest === 'string')
      .map(t => [t.name, t._meta!.digest!]),
  );
}

interface FlowExecutionResult {
  readonly ok: boolean;
  readonly executedNodes: string[];
  readonly waitedSec: number[];
  readonly stoppedMessage?: string;
  readonly toolError?: NonNullable<McpCallOutcome['error']>;
}

const STANDALONE_FLOW_JSON: Record<string, string> = {
  'shopify-loop-return-triage.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-loop-return-triage.flow.json', import.meta.url), 'utf8'),
  'shopify-recharge-failed-charge-recovery.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-recharge-failed-charge-recovery.flow.json', import.meta.url), 'utf8'),
  'shopify-vip-order-thank-you-email.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-vip-order-thank-you-email.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-48h-unfulfilled-alert.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-customer-vip-klaviyo.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-customer-vip-klaviyo.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-high-risk-approval-capture.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-high-risk-approval-capture.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-high-value-hold-slack.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-high-value-hold-slack.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-low-inventory-restock.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-low-inventory-restock.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-order-cancel-triage.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-order-cancel-triage.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-vip-order-tag.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-vip-order-tag.flow.json', import.meta.url), 'utf8'),
};

async function executeStandaloneFlowAgainstMcp(
  filename: string,
  baseUrl: string,
  triggerPayload: Record<string, unknown>,
  options: {
    readonly approvalDecision?: 'approved' | 'rejected' | 'expired';
    readonly onWait?: (durationSec: number, nodeId: string) => void;
  } = {},
): Promise<FlowExecutionResult> {
  const raw = STANDALONE_FLOW_JSON[filename];
  assert.ok(raw, `Unknown standalone workflow file: ${filename}`);
  const definition = JSON.parse(raw) as FlowDefinitionSpec;
  const validation = validateFlowDefinition(definition, { strict: true });
  assert.equal(validation.ok, true, `${filename}: ${JSON.stringify(validation.findings)}`);

  // Strip pinData so execution is 100% driven by live triggerPayload + live HTTP commerce-mcp responses
  delete definition.pinData;
  const liveDigests = await listLiveMcpDigests(baseUrl);
  executedStandaloneFlows.add(filename);

  const steps: Record<string, { output: unknown }> = {};
  const executedNodes: string[] = [];
  const waitedSec: number[] = [];

  const runGraph = async (
    entryId: string,
    nodes: readonly FlowNodeSpec[],
    edges: readonly { readonly from: string; readonly port: string; readonly to: string }[],
    loopCtx?: { readonly item: unknown; readonly index: number },
  ): Promise<{ readonly ok: boolean; readonly lastOutput?: unknown; readonly stoppedMessage?: string; readonly toolError?: NonNullable<McpCallOutcome['error']> }> => {
    const nodeMap = new Map(nodes.map(n => [n.id, n]));
    const nextTargets = (fromId: string, port: string): string[] =>
      edges.filter(e => e.from === fromId && e.port === port).map(e => e.to);

    const queue: string[] = nodeMap.has(entryId) ? [entryId] : nextTargets(entryId, 'out');
    let lastOutput: unknown = null;

    while (queue.length > 0) {
      const nodeId = queue.shift()!;
      const node = nodeMap.get(nodeId);
      assert.ok(node, `${filename}: missing node ${nodeId}`);
      executedNodes.push(node.id);

      const ctx: Record<string, unknown> = {
        trigger: triggerPayload,
        steps,
        vars: {},
        ...(loopCtx ? { loop: loopCtx } : {}),
      };

      let outPort = 'out';
      if (node.type === 'transform') {
        steps[node.id] = { output: resolveExprValue(node.output ?? {}, ctx) };
      } else if (node.type === 'branch') {
        const matched = evaluateKernelFilter(node.condition, ctx);
        steps[node.id] = { output: { result: matched } };
        outPort = matched ? 'true' : 'false';
      } else if (node.type === 'switch') {
        outPort = 'default';
        for (const entry of node.cases ?? []) {
          if (evaluateKernelFilter(entry.condition, ctx)) {
            outPort = entry.port;
            break;
          }
        }
        steps[node.id] = { output: { port: outPort } };
      } else if (node.type === 'wait') {
        const durationSec = Number(node.durationSec ?? 0);
        waitedSec.push(durationSec);
        options.onWait?.(durationSec, node.id);
        steps[node.id] = { output: { waitedSec: durationSec } };
      } else if (node.type === 'noop') {
        steps[node.id] = { output: { ok: true } };
      } else if (node.type === 'stop_and_error') {
        return { ok: false, stoppedMessage: node.message ?? 'STOP_AND_ERROR' };
      } else if (node.type === 'approval') {
        if (node.governedTool) {
          assert.equal(
            liveDigests.get(node.governedTool),
            node.governedSchemaHash,
            `${filename}:${node.id} governedSchemaHash must match live commerce-mcp digest`,
          );
        }
        const decision = options.approvalDecision ?? 'approved';
        const suffix = loopCtx ? `_${loopCtx.index}` : '';
        steps[node.id] = {
          output: {
            decision,
            ...(decision === 'approved'
              ? { warrant: { actionId: `act_${definition.slug}_${node.id}${suffix}`, warrantId: `war_${node.id}${suffix}` } }
              : {}),
          },
        };
        outPort = decision;
      } else if (node.type === 'for_each') {
        const items = resolveExprValue(node.items, ctx);
        assert.ok(Array.isArray(items), `${filename}:${node.id} items must resolve to array`);
        assert.ok(node.body, `${filename}:${node.id} missing for_each body`);
        const results: unknown[] = [];
        for (let idx = 0; idx < items.length; idx += 1) {
          for (const bodyNode of node.body.nodes) delete steps[bodyNode.id];
          const iterOutcome = await runGraph(node.body.entry, node.body.nodes, node.body.edges, {
            item: items[idx],
            index: idx,
          });
          if (!iterOutcome.ok) return iterOutcome;
          results.push(iterOutcome.lastOutput ?? null);
        }
        steps[node.id] = { output: { count: results.length, batchCount: results.length > 0 ? 1 : 0, results } };
        outPort = 'after_loop';
      } else if (node.type === 'aggregate') {
        const items = resolveExprValue(node.input ?? node.items, ctx);
        assert.ok(Array.isArray(items), `${filename}:${node.id} aggregate input must resolve to array`);
        const extracted = node.field
          ? items.map(item => (item && typeof item === 'object' ? (item as Record<string, unknown>)[node.field!] ?? null : null))
          : items;
        if (node.op === 'collect') {
          steps[node.id] = { output: node.skipNulls ? extracted.filter(v => v !== null && v !== undefined) : extracted };
        } else if (node.op === 'min') {
          const nonNull = extracted.filter(v => v !== null && v !== undefined);
          steps[node.id] = {
            output: nonNull.length > 0
              ? [...nonNull].sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0))[0]
              : null,
          };
        } else if (node.op === 'count') {
          steps[node.id] = { output: node.field ? extracted.filter(v => v !== null && v !== undefined).length : items.length };
        } else {
          throw new Error(`${filename}:${node.id} unsupported aggregate op ${node.op}`);
        }
      } else if (node.type === 'dedupe') {
        const items = resolveExprValue(node.items ?? node.input, ctx);
        assert.ok(Array.isArray(items), `${filename}:${node.id} dedupe items must resolve to array`);
        const seen = new Set<string>();
        const kept: unknown[] = [];
        for (let idx = 0; idx < items.length; idx += 1) {
          const item = items[idx];
          const k = node.keyExpr
            ? JSON.stringify(evaluateKernelExpr(node.keyExpr, { ...ctx, loop: { item, index: idx } }))
            : JSON.stringify(item);
          if (seen.has(k)) continue;
          seen.add(k);
          kept.push(item);
        }
        steps[node.id] = { output: kept };
      } else if (node.type === 'query' || node.type === 'refresh_entity' || node.type === 'connect_tool') {
        assert.ok(node.tool, `${filename}:${node.id} missing tool`);
        assert.equal(
          liveDigests.get(node.tool),
          node.schemaHash,
          `${filename}:${node.id} schemaHash must match live commerce-mcp digest`,
        );
        const resolvedArgs = resolveExprValue(node.args ?? {}, ctx) as Record<string, unknown>;
        const resolvedIdem = node.idempotencyKey !== undefined
          ? String(resolveExprValue(node.idempotencyKey, ctx))
          : undefined;
        const callRes = await callMcpTool(
          baseUrl,
          node.tool,
          resolvedArgs,
          resolvedIdem ? { idempotencyKey: resolvedIdem } : {},
        );
        if (callRes.isError) {
          if (node.onError?.strategy === 'route') {
            steps[node.id] = { output: { error: callRes.error } };
            outPort = 'error';
          } else {
            return { ok: false, toolError: callRes.error! };
          }
        } else {
          steps[node.id] = { output: callRes.output };
        }
      } else {
        throw new Error(`${filename}: unsupported node type ${node.type}`);
      }

      lastOutput = steps[node.id]?.output ?? null;
      const targets = nextTargets(node.id, outPort);
      if (node.type === 'for_each' && targets.length === 0) {
        for (const fallbackPort of ['done', 'out']) {
          for (const target of nextTargets(node.id, fallbackPort)) queue.push(target);
        }
      } else {
        for (const target of targets) {
          queue.push(target);
        }
      }
    }

    return { ok: true, lastOutput };
  };

  const outcome = await runGraph(definition.trigger.id, definition.nodes, definition.edges);
  return {
    ok: outcome.ok,
    executedNodes,
    waitedSec,
    ...(outcome.stoppedMessage ? { stoppedMessage: outcome.stoppedMessage } : {}),
    ...(outcome.toolError ? { toolError: outcome.toolError } : {}),
  };
}

interface ShopifyOrderTransactionRecord {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly presentmentAmount: string;
  readonly presentmentCurrencyCode: string;
  readonly shopAmount: string;
  readonly shopCurrencyCode: string;
}

interface ShopifyOrderRecord {
  id: string;
  name: string;
  email: string;
  amount: string;
  currencyCode: string;
  presentmentAmount?: string;
  presentmentCurrencyCode?: string;
  transactions?: ShopifyOrderTransactionRecord[];
  captureStatus?: 'SUCCESS' | 'PENDING' | 'AWAITING_RESPONSE';
  displayFulfillmentStatus: string;
  displayFinancialStatus: string;
  tags: string[];
  note: string | null;
  customerId: string;
  fulfillmentOrders: Array<{ id: string; status: string; holdId?: string }>;
  closedAt: string | null;
  createdAt: string;
}

interface ShopifyCustomerRecord {
  id: string;
  email: string | null;
  firstName: string;
  lastName: string;
  ordersCount: number;
  totalSpent: string;
  tags: string[];
}

interface ShopifyProductRecord {
  id: string;
  title: string;
  handle: string;
  status: string;
  totalInventory: number;
  tags: string[];
  vendor: string;
  productType: string;
  publishedPublications: Set<string>;
}

interface ShopifyInventoryRecord {
  id: string;
  sku: string;
  tracked: boolean;
  levels: Array<{ locationId: string; locationName: string; available: number }>;
}

interface LiveMerchantHarness {
  readonly mcp: StartedCommerceMcpServer;
  readonly mcpUnconfigured: StartedCommerceMcpServer;
  readonly shopify: MockServerHandle;
  readonly slack: MockServerHandle;
  readonly klaviyo: MockServerHandle;
  readonly gorgias: MockServerHandle;
  readonly shipstation: MockServerHandle;
  readonly recharge: MockServerHandle;
  readonly stripe: MockServerHandle;
  readonly loopReturns: MockServerHandle;
  readonly resend: MockServerHandle;
  readonly outage: {
    shopify: boolean;
    shopifyOrderTags: boolean;
    slack: boolean;
    klaviyo: boolean;
    gorgias: boolean;
    shipstation: boolean;
    recharge: boolean;
    stripe: boolean;
    loop_returns: boolean;
    resend: boolean;
  };
  readonly state: {
    orders: Map<string, ShopifyOrderRecord>;
    customers: Map<string, ShopifyCustomerRecord>;
    products: Map<string, ShopifyProductRecord>;
    inventory: Map<string, ShopifyInventoryRecord>;
    metafields: Map<string, { ownerId: string; namespace: string; key: string; type: string; value: string }>;
    capturedPayments: Map<string, { orderId: string; transactionId: string; parentTransactionId?: string; amount: string; currency: string; status: string }>;
    slackMessages: Array<{ channel: string; text: string; ts: string }>;
    klaviyoEvents: Map<string, { metric: string; profile: string }>;
    klaviyoLists: Map<string, Set<string>>;
    gorgiasTickets: Array<{ id: string; subject: string; customerEmail: string; status: string; priority: string; notes: string[] }>;
    shipstationOrders: Array<{ orderId: number; orderNumber: string; age_hours: number; warehouse: string; carrier: string; status: string }>;
    rechargeSubscriptions: Map<string, { id: string; status: string; nextChargeAt: string }>;
    rechargeSkippedCharges: Set<string>;
    stripeDisputes: Array<{ id: string; charge: string; amount: number; reason: string; status: string; paymentIntentId: string; orderId: string }>;
    stripeRefundsByIdemKey: Map<string, { id: string; paymentIntent: string; amount: number; status: string }>;
    stripeRefundCount: number;
    loopReturns: Map<string, { id: string; orderId: string | null; loopOrderId?: number; rawProviderOrderId?: string; refundCents: number; state: string; notes: string[]; asyncApprove?: boolean }>;
    resendEmails: Array<{ id: string; to: string[]; from: string; subject: string; text: string; idempotencyKey?: string }>;
    resendEmailsByIdemKey: Map<string, { id: string; to: string[]; from: string; subject: string; text: string }>;
  };
  readonly close: () => Promise<void>;
}

async function createLiveMerchantHarness(): Promise<LiveMerchantHarness> {
  const outage = {
    shopify: false,
    shopifyOrderTags: false,
    slack: false,
    klaviyo: false,
    gorgias: false,
    shipstation: false,
    recharge: false,
    stripe: false,
    loop_returns: false,
    resend: false,
  };

  const state: LiveMerchantHarness['state'] = {
    orders: new Map([
      ['5001', {
        id: 'gid://shopify/Order/5001',
        name: '#5001',
        email: 'platinum@merchant.test',
        amount: '650.00',
        currencyCode: 'USD',
        displayFulfillmentStatus: 'UNFULFILLED',
        displayFinancialStatus: 'PAID',
        tags: [],
        note: null,
        customerId: 'gid://shopify/Customer/8001',
        fulfillmentOrders: [{ id: 'gid://shopify/FulfillmentOrder/95001', status: 'OPEN' }],
        closedAt: null,
        createdAt: '2026-01-01T08:00:00Z',
      }],
      ['5002', {
        id: 'gid://shopify/Order/5002',
        name: '#5002',
        email: 'small@merchant.test',
        amount: '85.00',
        currencyCode: 'USD',
        displayFulfillmentStatus: 'FULFILLED',
        displayFinancialStatus: 'PAID',
        tags: [],
        note: null,
        customerId: 'gid://shopify/Customer/8002',
        fulfillmentOrders: [{ id: 'gid://shopify/FulfillmentOrder/95002', status: 'CLOSED' }],
        closedAt: null,
        createdAt: '2026-01-01T09:00:00Z',
      }],
      ['5003', {
        id: 'gid://shopify/Order/5003',
        name: '#5003',
        email: 'highvalue@merchant.test',
        amount: '785.00',
        currencyCode: 'USD',
        displayFulfillmentStatus: 'UNFULFILLED',
        displayFinancialStatus: 'PAID',
        tags: [],
        note: null,
        customerId: 'gid://shopify/Customer/8001',
        fulfillmentOrders: [{ id: 'gid://shopify/FulfillmentOrder/95003', status: 'OPEN' }],
        closedAt: null,
        createdAt: '2026-01-01T10:00:00Z',
      }],
      ['5005', {
        id: 'gid://shopify/Order/5005',
        name: '#5005',
        email: 'cancelled@merchant.test',
        amount: '245.00',
        currencyCode: 'USD',
        displayFulfillmentStatus: 'UNFULFILLED',
        displayFinancialStatus: 'REFUNDED',
        tags: [],
        note: null,
        customerId: 'gid://shopify/Customer/8001',
        fulfillmentOrders: [{ id: 'gid://shopify/FulfillmentOrder/95005', status: 'CANCELLED' }],
        closedAt: null,
        createdAt: '2026-01-01T11:00:00Z',
      }],
      ['5006', {
        id: 'gid://shopify/Order/5006',
        name: '#5006',
        email: 'tinycancel@merchant.test',
        amount: '15.00',
        currencyCode: 'USD',
        displayFulfillmentStatus: 'UNFULFILLED',
        displayFinancialStatus: 'VOIDED',
        tags: [],
        note: null,
        customerId: 'gid://shopify/Customer/8002',
        fulfillmentOrders: [],
        closedAt: null,
        createdAt: '2026-01-01T11:30:00Z',
      }],
      ['7001', {
        id: 'gid://shopify/Order/7001',
        name: '#7001',
        email: 'delayed@merchant.test',
        amount: '320.00',
        currencyCode: 'USD',
        displayFulfillmentStatus: 'UNFULFILLED',
        displayFinancialStatus: 'PAID',
        tags: [],
        note: null,
        customerId: 'gid://shopify/Customer/8001',
        fulfillmentOrders: [{ id: 'gid://shopify/FulfillmentOrder/97001', status: 'OPEN' }],
        closedAt: null,
        createdAt: '2025-12-30T08:00:00Z',
      }],
      ['9001', {
        id: 'gid://shopify/Order/9001',
        name: '#9001',
        email: 'dispute@merchant.test',
        amount: '250.00',
        currencyCode: 'USD',
        displayFulfillmentStatus: 'FULFILLED',
        displayFinancialStatus: 'PAID',
        tags: [],
        note: null,
        customerId: 'gid://shopify/Customer/8001',
        fulfillmentOrders: [],
        closedAt: null,
        createdAt: '2026-01-01T12:00:00Z',
      }],
      ['10001', {
        id: 'gid://shopify/Order/10001',
        name: '#10001',
        email: 'returner@merchant.test',
        amount: '149.00',
        currencyCode: 'USD',
        displayFulfillmentStatus: 'FULFILLED',
        displayFinancialStatus: 'PAID',
        tags: [],
        note: null,
        customerId: 'gid://shopify/Customer/8001',
        fulfillmentOrders: [],
        closedAt: null,
        createdAt: '2026-01-01T13:00:00Z',
      }],
      ['5099', {
        id: 'gid://shopify/Order/5099',
        name: '#5099',
        email: 'risk@merchant.test',
        amount: '920.00',
        currencyCode: 'USD',
        presentmentAmount: '920.00',
        presentmentCurrencyCode: 'USD',
        transactions: [
          {
            id: 'gid://shopify/OrderTransaction/auth_5099',
            kind: 'AUTHORIZATION',
            status: 'SUCCESS',
            presentmentAmount: '920.00',
            presentmentCurrencyCode: 'USD',
            shopAmount: '920.00',
            shopCurrencyCode: 'USD',
          },
        ],
        captureStatus: 'SUCCESS',
        displayFulfillmentStatus: 'UNFULFILLED',
        displayFinancialStatus: 'AUTHORIZED',
        tags: ['high-risk'],
        note: null,
        customerId: 'gid://shopify/Customer/8001',
        fulfillmentOrders: [{ id: 'gid://shopify/FulfillmentOrder/95099', status: 'OPEN' }],
        closedAt: null,
        createdAt: '2026-01-01T14:00:00Z',
      }],
      ['5098', {
        id: 'gid://shopify/Order/5098',
        name: '#5098',
        email: 'eur-risk@merchant.test',
        amount: '610.00',
        currencyCode: 'USD',
        presentmentAmount: '550.00',
        presentmentCurrencyCode: 'EUR',
        transactions: [
          {
            id: 'gid://shopify/OrderTransaction/auth_5098_eur',
            kind: 'AUTHORIZATION',
            status: 'SUCCESS',
            presentmentAmount: '550.00',
            presentmentCurrencyCode: 'EUR',
            shopAmount: '610.00',
            shopCurrencyCode: 'USD',
          },
        ],
        captureStatus: 'SUCCESS',
        displayFulfillmentStatus: 'UNFULFILLED',
        displayFinancialStatus: 'AUTHORIZED',
        tags: ['high-risk'],
        note: null,
        customerId: 'gid://shopify/Customer/8001',
        fulfillmentOrders: [{ id: 'gid://shopify/FulfillmentOrder/95098', status: 'OPEN' }],
        closedAt: null,
        createdAt: '2026-01-01T14:05:00Z',
      }],
      ['5097', {
        id: 'gid://shopify/Order/5097',
        name: '#5097',
        email: 'pending-risk@merchant.test',
        amount: '610.00',
        currencyCode: 'USD',
        presentmentAmount: '550.00',
        presentmentCurrencyCode: 'EUR',
        transactions: [
          {
            id: 'gid://shopify/OrderTransaction/auth_5097_eur',
            kind: 'AUTHORIZATION',
            status: 'SUCCESS',
            presentmentAmount: '550.00',
            presentmentCurrencyCode: 'EUR',
            shopAmount: '610.00',
            shopCurrencyCode: 'USD',
          },
        ],
        captureStatus: 'AWAITING_RESPONSE',
        displayFulfillmentStatus: 'UNFULFILLED',
        displayFinancialStatus: 'AUTHORIZED',
        tags: ['high-risk'],
        note: null,
        customerId: 'gid://shopify/Customer/8001',
        fulfillmentOrders: [{ id: 'gid://shopify/FulfillmentOrder/95097', status: 'OPEN' }],
        closedAt: null,
        createdAt: '2026-01-01T14:10:00Z',
      }],
      ['5096', {
        id: 'gid://shopify/Order/5096',
        name: '#5096',
        email: 'multi-auth-risk@merchant.test',
        amount: '920.00',
        currencyCode: 'USD',
        presentmentAmount: '920.00',
        presentmentCurrencyCode: 'USD',
        transactions: [
          {
            id: 'gid://shopify/OrderTransaction/auth_5096_a',
            kind: 'AUTHORIZATION',
            status: 'SUCCESS',
            presentmentAmount: '420.00',
            presentmentCurrencyCode: 'USD',
            shopAmount: '420.00',
            shopCurrencyCode: 'USD',
          },
          {
            id: 'gid://shopify/OrderTransaction/auth_5096_b',
            kind: 'AUTHORIZATION',
            status: 'SUCCESS',
            presentmentAmount: '500.00',
            presentmentCurrencyCode: 'USD',
            shopAmount: '500.00',
            shopCurrencyCode: 'USD',
          },
        ],
        captureStatus: 'SUCCESS',
        displayFulfillmentStatus: 'UNFULFILLED',
        displayFinancialStatus: 'AUTHORIZED',
        tags: ['high-risk'],
        note: null,
        customerId: 'gid://shopify/Customer/8001',
        fulfillmentOrders: [{ id: 'gid://shopify/FulfillmentOrder/95096', status: 'OPEN' }],
        closedAt: null,
        createdAt: '2026-01-01T14:15:00Z',
      }],
    ]),
    customers: new Map([
      ['8001', {
        id: 'gid://shopify/Customer/8001',
        email: 'vip-repeat@merchant.test',
        firstName: 'Maya',
        lastName: 'Chen',
        ordersCount: 5,
        totalSpent: '1850.00',
        tags: ['repeat'],
      }],
      ['8002', {
        id: 'gid://shopify/Customer/8002',
        email: 'first-time@merchant.test',
        firstName: 'Alex',
        lastName: 'Rivera',
        ordersCount: 1,
        totalSpent: '85.00',
        tags: [],
      }],
    ]),
    products: new Map([
      ['6001', {
        id: 'gid://shopify/Product/6001',
        title: 'Espresso Pro Grinder',
        handle: 'espresso-pro-grinder',
        status: 'ACTIVE',
        totalInventory: 0,
        tags: ['coffee', 'sku:ESPRESSO-PRO'],
        vendor: 'Archway Coffee',
        productType: 'Equipment',
        publishedPublications: new Set(['gid://shopify/Publication/1']),
      }],
      ['6002', {
        id: 'gid://shopify/Product/6002',
        title: 'Standard Ceramic Mug',
        handle: 'standard-ceramic-mug',
        status: 'ACTIVE',
        totalInventory: 42,
        tags: ['drinkware', 'sku:MUG-STD'],
        vendor: 'Archway Coffee',
        productType: 'Drinkware',
        publishedPublications: new Set(['gid://shopify/Publication/1']),
      }],
    ]),
    inventory: new Map([
      ['ESPRESSO-PRO', {
        id: 'gid://shopify/InventoryItem/6101',
        sku: 'ESPRESSO-PRO',
        tracked: true,
        levels: [
          { locationId: 'gid://shopify/Location/101', locationName: 'PDX-01', available: 0 },
          { locationId: 'gid://shopify/Location/102', locationName: 'NYC-02', available: 0 },
        ],
      }],
      ['MUG-STD', {
        id: 'gid://shopify/InventoryItem/6102',
        sku: 'MUG-STD',
        tracked: true,
        levels: [
          { locationId: 'gid://shopify/Location/101', locationName: 'PDX-01', available: 42 },
        ],
      }],
    ]),
    metafields: new Map(),
    capturedPayments: new Map(),
    slackMessages: [],
    klaviyoEvents: new Map(),
    klaviyoLists: new Map(),
    gorgiasTickets: [],
    shipstationOrders: [
      { orderId: 7001, orderNumber: '#7001', age_hours: 38, warehouse: 'PDX-01', carrier: 'ups', status: 'awaiting_shipment' },
      { orderId: 7002, orderNumber: '#7002', age_hours: 4, warehouse: 'PDX-01', carrier: 'usps', status: 'awaiting_shipment' },
    ],
    rechargeSubscriptions: new Map([
      ['rc_sub_801', { id: 'rc_sub_801', status: 'active', nextChargeAt: '2026-02-01T00:00:00Z' }],
      ['rc_sub_802', { id: 'rc_sub_802', status: 'cancelled', nextChargeAt: '2026-02-01T00:00:00Z' }],
      ['456', { id: '456', status: 'active', nextChargeAt: '2026-02-01T00:00:00Z' }],
    ]),
    rechargeSkippedCharges: new Set(),
    stripeDisputes: [
      { id: 'dp_9001', charge: 'ch_9001', amount: 25000, reason: 'fraudulent', status: 'needs_response', paymentIntentId: 'pi_9001', orderId: '9001' },
      { id: 'dp_9002', charge: 'ch_9002', amount: 2500, reason: 'general', status: 'needs_response', paymentIntentId: 'pi_9002', orderId: '5002' },
    ],
    stripeRefundsByIdemKey: new Map(),
    stripeRefundCount: 0,
    loopReturns: new Map([
      ['lr_1001', { id: 'lr_1001', orderId: '10001', loopOrderId: 3838173, refundCents: 14900, state: 'flagged', notes: [] }],
      ['lr_1002', { id: 'lr_1002', orderId: '5002', loopOrderId: 3838174, refundCents: 4500, state: 'closed', notes: [] }],
      ['lr_no_order', { id: 'lr_no_order', orderId: null, loopOrderId: 3838175, refundCents: 0, state: 'open', notes: [] }],
    ]),
    resendEmails: [],
    resendEmailsByIdemKey: new Map(),
  };

  const shopify = await startUpstreamServer(req => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/admin/api/2026-10/graphql.json');
    assert.equal(req.headers['x-shopify-access-token'], 'shpat_live_e2e_token');
    if (outage.shopify) {
      return { status: 503, body: { errors: [{ message: 'Shopify upstream temporarily unavailable' }] } };
    }
    const { query, variables } = JSON.parse(req.body) as { query: string; variables: Record<string, unknown> };
    const strip = (gid: string) => gid.replace(/^gid:\/\/shopify\/[^/]+\//, '');

    if (query.includes('query GetOrderFulfillmentOrdersPage')) {
      const order = state.orders.get(strip(String(variables.id)));
      if (!order) return { body: { data: { order: null } } };
      const after = String(variables.after ?? '0');
      const offset = Number(after.replace(/^fo_offset_/, '')) || 0;
      const slice = order.fulfillmentOrders.slice(offset, offset + 50);
      const nextOffset = offset + slice.length;
      const hasNextPage = nextOffset < order.fulfillmentOrders.length;
      return {
        body: {
          data: {
            order: {
              fulfillmentOrders: {
                nodes: slice.map(fo => ({ id: fo.id, status: fo.status })),
                pageInfo: {
                  hasNextPage,
                  endCursor: hasNextPage ? `fo_offset_${nextOffset}` : null,
                },
              },
            },
          },
        },
      };
    }

    if (query.includes('query GetOrder(')) {
      const order = state.orders.get(strip(String(variables.id)));
      if (!order) return { body: { data: { order: null } } };
      const presAmt = order.presentmentAmount ?? order.amount;
      const presCur = order.presentmentCurrencyCode ?? order.currencyCode;
      const txs = (order.transactions ?? []).map(tx => ({
        id: tx.id,
        kind: tx.kind,
        status: tx.status,
        amountSet: {
          presentmentMoney: { amount: tx.presentmentAmount, currencyCode: tx.presentmentCurrencyCode },
          shopMoney: { amount: tx.shopAmount, currencyCode: tx.shopCurrencyCode },
        },
        totalUnsettledSet: {
          presentmentMoney: { amount: tx.presentmentAmount, currencyCode: tx.presentmentCurrencyCode },
          shopMoney: { amount: tx.shopAmount, currencyCode: tx.shopCurrencyCode },
        },
      }));
      const firstFos = order.fulfillmentOrders.slice(0, 50);
      const hasMoreFos = order.fulfillmentOrders.length > 50;
      return {
        body: {
          data: {
            order: {
              id: order.id,
              name: order.name,
              email: order.email,
              note: order.note,
              tags: order.tags,
              displayFulfillmentStatus: order.displayFulfillmentStatus,
              displayFinancialStatus: order.displayFinancialStatus,
              currentTotalPriceSet: {
                shopMoney: { amount: order.amount, currencyCode: order.currencyCode },
                presentmentMoney: { amount: presAmt, currencyCode: presCur },
              },
              totalPriceSet: {
                shopMoney: { amount: order.amount, currencyCode: order.currencyCode },
                presentmentMoney: { amount: presAmt, currencyCode: presCur },
              },
              totalCapturableSet: {
                presentmentMoney: { amount: order.displayFinancialStatus === 'AUTHORIZED' ? presAmt : '0.00', currencyCode: presCur },
                shopMoney: { amount: order.displayFinancialStatus === 'AUTHORIZED' ? order.amount : '0.00', currencyCode: order.currencyCode },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: order.displayFinancialStatus === 'AUTHORIZED' ? presAmt : '0.00', currencyCode: presCur },
                shopMoney: { amount: order.displayFinancialStatus === 'AUTHORIZED' ? order.amount : '0.00', currencyCode: order.currencyCode },
              },
              customer: { id: order.customerId },
              fulfillmentOrders: {
                nodes: firstFos.map(fo => ({ id: fo.id, status: fo.status })),
                pageInfo: {
                  hasNextPage: hasMoreFos,
                  endCursor: hasMoreFos ? 'fo_offset_50' : null,
                },
              },
              transactionsCount: { count: txs.length, precision: 'EXACT' },
              transactions: txs,
            },
          },
        },
      };
    }

    if (query.includes('query GetOrderData')) {
      const qStr = String(variables.query ?? '');
      const matching = [...state.orders.values()].filter(order => {
        if (qStr.includes('fulfillment_status:unshipped')) {
          return order.displayFulfillmentStatus === 'UNFULFILLED';
        }
        const nameMatch = /name:(#\d+)/.exec(qStr);
        if (nameMatch) return order.name === nameMatch[1];
        return true;
      });
      return {
        body: {
          data: {
            orders: {
              edges: matching.map(order => ({
                node: {
                  id: order.id,
                  name: order.name,
                  email: order.email,
                  tags: order.tags,
                  createdAt: order.createdAt,
                  displayFulfillmentStatus: order.displayFulfillmentStatus,
                  displayFinancialStatus: order.displayFinancialStatus,
                  currentTotalPriceSet: { shopMoney: { amount: order.amount, currencyCode: order.currencyCode } },
                },
              })),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }

    if (query.includes('mutation TagsAdd')) {
      const rawId = String(variables.id);
      if (outage.shopifyOrderTags && rawId.includes('/Order/')) {
        return { status: 503, body: { errors: [{ message: 'Shopify order tagging temporarily unavailable' }] } };
      }
      const id = strip(rawId);
      const newTags = (variables.tags as string[]) ?? [];
      if (rawId.includes('/Order/')) {
        const order = state.orders.get(id);
        if (order) {
          for (const tag of newTags) {
            if (!order.tags.includes(tag)) order.tags.push(tag);
          }
        }
      } else if (rawId.includes('/Customer/')) {
        const customer = state.customers.get(id);
        if (customer) {
          for (const tag of newTags) {
            if (!customer.tags.includes(tag)) customer.tags.push(tag);
          }
        }
      }
      return { body: { data: { tagsAdd: { node: { id: rawId }, userErrors: [] } } } };
    }

    if (query.includes('mutation OrderUpdate')) {
      const input = variables.input as { id: string; note: string };
      const order = state.orders.get(strip(input.id));
      if (order) order.note = input.note;
      return { body: { data: { orderUpdate: { order: { id: input.id, note: input.note }, userErrors: [] } } } };
    }

    if (query.includes('mutation FulfillmentOrderHold')) {
      const foGid = String(variables.id);
      for (const order of state.orders.values()) {
        const fo = order.fulfillmentOrders.find(entry => entry.id === foGid);
        if (fo) {
          fo.status = 'ON_HOLD';
          fo.holdId = `gid://shopify/FulfillmentHold/hold_${strip(foGid)}`;
          return {
            body: {
              data: {
                fulfillmentOrderHold: {
                  fulfillmentHold: { id: fo.holdId, reason: 'HIGH_RISK_OF_FRAUD' },
                  fulfillmentOrder: { id: fo.id, status: fo.status },
                  userErrors: [],
                },
              },
            },
          };
        }
      }
      return { body: { data: { fulfillmentOrderHold: { fulfillmentHold: null, fulfillmentOrder: null, userErrors: [{ message: 'FulfillmentOrder not found' }] } } } };
    }

    if (query.includes('mutation OrderClose')) {
      const input = variables.input as { id: string };
      const order = state.orders.get(strip(input.id));
      if (!order) {
        return { body: { data: { orderClose: { order: null, userErrors: [{ message: 'Order not found' }] } } } };
      }
      order.closedAt = order.closedAt ?? '2026-01-02T10:00:00Z';
      return {
        body: {
          data: {
            orderClose: {
              order: { id: order.id, closed: true, closedAt: order.closedAt },
              userErrors: [],
            },
          },
        },
      };
    }

    if (query.includes('query GetCustomer')) {
      const customer = state.customers.get(strip(String(variables.id)));
      if (!customer) return { body: { data: { customer: null } } };
      return {
        body: {
          data: {
            customer: {
              id: customer.id,
              email: customer.email,
              firstName: customer.firstName,
              lastName: customer.lastName,
              state: 'ENABLED',
              numberOfOrders: String(customer.ordersCount),
              tags: customer.tags,
              amountSpent: { amount: customer.totalSpent, currencyCode: 'USD' },
              emailMarketingConsent: { marketingState: 'SUBSCRIBED' },
            },
          },
        },
      };
    }

    if (query.includes('query GetProductData')) {
      const qStr = String(variables.query ?? '');
      const matching = [...state.products.values()].filter(p => !qStr || p.tags.some(t => t.includes(qStr)) || qStr.includes('status:active'));
      return {
        body: {
          data: {
            products: {
              edges: matching.map(p => ({
                node: {
                  id: p.id,
                  title: p.title,
                  handle: p.handle,
                  status: p.status,
                  totalInventory: p.totalInventory,
                  tags: p.tags,
                  vendor: p.vendor,
                  productType: p.productType,
                },
              })),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }

    if (query.includes('query GetInventoryData')) {
      const qStr = String(variables.query ?? '');
      const skuMatch = /sku:([A-Za-z0-9_-]+)/.exec(qStr);
      const idMatch = /id:([A-Za-z0-9_-]+)/.exec(qStr);
      const matching = [...state.inventory.values()].filter(item => {
        if (skuMatch) return item.sku === skuMatch[1];
        if (idMatch) return strip(item.id) === idMatch[1];
        return true;
      });
      return {
        body: {
          data: {
            inventoryItems: {
              edges: matching.map(item => ({
                node: {
                  id: item.id,
                  sku: item.sku,
                  tracked: item.tracked,
                  inventoryLevels: {
                    edges: item.levels.map((lvl, idx) => ({
                      node: {
                        id: `gid://shopify/InventoryLevel/${idx + 1}`,
                        location: { id: lvl.locationId, name: lvl.locationName },
                        quantities: [{ name: 'available', quantity: lvl.available }],
                      },
                    })),
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              })),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }

    if (query.includes('mutation MetafieldsSet')) {
      const inputs = (variables.metafields as Array<{ ownerId: string; namespace: string; key: string; type: string; value: string }>) ?? [];
      const created = inputs.map((mf, idx) => {
        const mfKey = `${mf.ownerId}:${mf.namespace}.${mf.key}`;
        state.metafields.set(mfKey, mf);
        return { id: `gid://shopify/Metafield/${8000 + idx}`, namespace: mf.namespace, key: mf.key };
      });
      return {
        body: {
          data: {
            metafieldsSet: {
              metafields: created,
              userErrors: [],
            },
          },
        },
      };
    }

    if (query.includes('query GetOrderTransactions')) {
      const order = state.orders.get(strip(String(variables.id)));
      if (!order) return { body: { data: { order: null } } };
      const presAmt = order.presentmentAmount ?? order.amount;
      const presCur = order.presentmentCurrencyCode ?? order.currencyCode;
      const txs = (order.transactions && order.transactions.length > 0)
        ? order.transactions.map(tx => ({
            id: tx.id,
            kind: tx.kind,
            status: tx.status,
            amountSet: {
              presentmentMoney: { amount: tx.presentmentAmount, currencyCode: tx.presentmentCurrencyCode },
              shopMoney: { amount: tx.shopAmount, currencyCode: tx.shopCurrencyCode },
            },
            totalUnsettledSet: {
              presentmentMoney: { amount: tx.presentmentAmount, currencyCode: tx.presentmentCurrencyCode },
              shopMoney: { amount: tx.shopAmount, currencyCode: tx.shopCurrencyCode },
            },
          }))
        : [
            {
              id: `gid://shopify/OrderTransaction/auth_${strip(order.id)}`,
              kind: 'AUTHORIZATION',
              status: 'SUCCESS',
              amountSet: {
                presentmentMoney: { amount: presAmt, currencyCode: presCur },
                shopMoney: { amount: order.amount, currencyCode: order.currencyCode },
              },
              totalUnsettledSet: {
                presentmentMoney: { amount: presAmt, currencyCode: presCur },
                shopMoney: { amount: order.amount, currencyCode: order.currencyCode },
              },
            },
          ];
      return {
        body: {
          data: {
            order: {
              id: order.id,
              currencyCode: order.currencyCode,
              presentmentCurrencyCode: presCur,
              totalCapturableSet: {
                presentmentMoney: { amount: presAmt, currencyCode: presCur },
                shopMoney: { amount: order.amount, currencyCode: order.currencyCode },
              },
              totalOutstandingSet: {
                presentmentMoney: { amount: presAmt, currencyCode: presCur },
                shopMoney: { amount: order.amount, currencyCode: order.currencyCode },
              },
              transactionsCount: { count: txs.length, precision: 'EXACT' },
              transactions: txs,
            },
          },
        },
      };
    }

    if (query.includes('mutation OrderCapture')) {
      const input = variables.input as { id: string; parentTransactionId?: string; amount: string; currency?: string };
      const orderId = strip(input.id);
      const order = state.orders.get(orderId);
      if (!order) {
        return { body: { data: { orderCapture: { transaction: null, userErrors: [{ message: 'Order not found' }] } } } };
      }
      const txId = `cap_${orderId}`;
      const txStatus = order.captureStatus ?? 'SUCCESS';
      if (txStatus === 'SUCCESS') {
        order.displayFinancialStatus = 'PAID';
      }
      const resolvedCurrency = input.currency ?? order.presentmentCurrencyCode ?? order.currencyCode;
      state.capturedPayments.set(orderId, {
        orderId,
        transactionId: txId,
        ...(input.parentTransactionId ? { parentTransactionId: input.parentTransactionId } : {}),
        amount: input.amount,
        currency: resolvedCurrency,
        status: txStatus,
      });
      return {
        body: {
          data: {
            orderCapture: {
              transaction: {
                id: `gid://shopify/OrderTransaction/${txId}`,
                status: txStatus,
                errorCode: null,
                amountSet: {
                  presentmentMoney: { amount: input.amount, currencyCode: resolvedCurrency },
                  shopMoney: { amount: order.amount, currencyCode: order.currencyCode },
                },
              },
              userErrors: [],
            },
          },
        },
      };
    }

    if (query.includes('mutation PublishableUnpublish')) {
      const prod = state.products.get(strip(String(variables.id)));
      const pubInputs = (variables.input as Array<{ publicationId: string }>) ?? [];
      if (!prod) {
        return { body: { data: { publishableUnpublish: { publishable: null, userErrors: [{ message: 'Product not found' }] } } } };
      }
      for (const pub of pubInputs) prod.publishedPublications.delete(pub.publicationId);
      return {
        body: {
          data: {
            publishableUnpublish: {
              publishable: { id: prod.id, status: prod.publishedPublications.size === 0 ? 'UNPUBLISHED' : prod.status },
              userErrors: [],
            },
          },
        },
      };
    }

    throw new Error(`Unexpected Shopify GraphQL query in E2E harness: ${query}`);
  });

  const slack = await startUpstreamServer(req => {
    assert.equal(req.headers.authorization, 'Bearer xoxb-live-e2e-slack-token');
    if (outage.slack) return { status: 503, body: { ok: false, error: 'service_unavailable' } };
    if (req.method === 'POST' && req.url === '/chat.postMessage') {
      const parsed = JSON.parse(req.body) as { channel: string; text: string };
      const ts = `1735689600.${String(state.slackMessages.length + 1).padStart(6, '0')}`;
      state.slackMessages.push({ channel: parsed.channel, text: parsed.text, ts });
      return { body: { ok: true, channel: parsed.channel, ts } };
    }
    return { status: 404, body: { ok: false, error: 'not_found' } };
  });

  const klaviyo = await startUpstreamServer(req => {
    assert.equal(req.headers.authorization, 'Klaviyo-API-Key pk_live_e2e_klaviyo');
    assert.equal(req.headers.revision, '2026-07-15');
    if (outage.klaviyo) return { status: 503, body: { errors: [{ detail: 'Klaviyo temporarily unavailable' }] } };
    if (req.method === 'GET' && req.url.startsWith('/api/profiles/')) {
      const parsedUrl = new URL(req.url, 'http://localhost');
      const requestedSubscriptions = parsedUrl.searchParams.get('additional-fields[profile]') === 'subscriptions';
      return {
        body: {
          data: [{
            id: 'klav_prof_8001',
            attributes: {
              email: 'vip-repeat@merchant.test',
              ...(requestedSubscriptions
                ? { subscriptions: { email: { marketing: { consent: 'SUBSCRIBED' } } } }
                : {}),
            },
          }],
        },
      };
    }
    if (req.method === 'POST' && req.url === '/api/events/') {
      const parsed = JSON.parse(req.body) as {
        data: {
          attributes: {
            unique_id: string;
            metric: { data: { attributes: { name: string } } };
            profile: { data: { id?: string; attributes?: { email?: string } } };
          };
        };
      };
      const uniqueId = parsed.data.attributes.unique_id;
      if (!state.klaviyoEvents.has(uniqueId)) {
        state.klaviyoEvents.set(uniqueId, {
          metric: parsed.data.attributes.metric.data.attributes.name,
          profile: parsed.data.attributes.profile.data.id ?? parsed.data.attributes.profile.data.attributes?.email ?? '',
        });
      }
      return { status: 202, body: {} };
    }
    if (req.method === 'POST' && /^\/api\/lists\/[^/]+\/relationships\/profiles\/$/.test(req.url)) {
      const listId = req.url.split('/')[3]!;
      const parsed = JSON.parse(req.body) as { data: Array<{ id: string }> };
      const set = state.klaviyoLists.get(listId) ?? new Set<string>();
      for (const entry of parsed.data) set.add(entry.id);
      state.klaviyoLists.set(listId, set);
      return { status: 204, body: '' };
    }
    return { status: 404, body: { errors: [{ detail: 'Not found' }] } };
  });

  const gorgias = await startUpstreamServer(req => {
    assert.ok(String(req.headers.authorization).startsWith('Basic '));
    if (outage.gorgias) return { status: 503, body: { error: 'Gorgias unavailable' } };
    if (req.method === 'GET' && req.url.startsWith('/api/tickets?')) {
      return {
        body: {
          data: state.gorgiasTickets.map(t => ({ id: t.id, subject: t.subject, priority: t.priority })),
          meta: {},
        },
      };
    }
    if (req.method === 'POST' && req.url === '/api/tickets') {
      const parsed = JSON.parse(req.body) as {
        subject: string;
        priority?: string;
        customer: { email: string };
        messages?: Array<{ sender?: { email?: string } }>;
      };
      assert.equal(parsed.messages?.[0]?.sender?.email, parsed.customer.email);
      const id = String(100 + state.gorgiasTickets.length + 1);
      state.gorgiasTickets.push({
        id,
        subject: parsed.subject,
        customerEmail: parsed.customer.email,
        status: 'open',
        priority: parsed.priority ?? 'normal',
        notes: [],
      });
      return { status: 201, body: { id, subject: parsed.subject, status: 'open' } };
    }
    const noteMatch = /^\/api\/tickets\/([^/]+)\/messages$/.exec(req.url);
    if (req.method === 'POST' && noteMatch) {
      const ticket = state.gorgiasTickets.find(t => t.id === noteMatch[1]);
      const parsed = JSON.parse(req.body) as { body_text: string };
      if (ticket) ticket.notes.push(parsed.body_text);
      return { status: 201, body: { id: `note_${ticket?.notes.length ?? 1}` } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });

  const shipstation = await startUpstreamServer(req => {
    assert.ok(String(req.headers.authorization).startsWith('Basic '));
    if (outage.shipstation) return { status: 503, body: { Message: 'ShipStation unavailable' } };
    const parsedUrl = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && parsedUrl.pathname === '/orders') {
      return {
        body: {
          orders: state.shipstationOrders.map(o => ({
            orderId: o.orderId,
            orderNumber: o.orderNumber,
            age_hours: o.age_hours,
            warehouse: o.warehouse,
          })),
          page: 1,
          pages: 1,
        },
      };
    }
    if (req.method === 'GET' && parsedUrl.pathname === '/shipments') {
      const shipmentId = parsedUrl.searchParams.get('shipmentId');
      const found = state.shipstationOrders.find(o => String(o.orderId) === shipmentId);
      if (!found) return { status: 404, body: { shipments: [] } };
      return {
        body: {
          shipments: [{
            shipmentId: found.orderId,
            orderNumber: found.orderNumber,
            carrierCode: found.carrier,
            status: found.status,
          }],
        },
      };
    }
    return { status: 404, body: { Message: 'not_found' } };
  });

  const recharge = await startUpstreamServer(req => {
    assert.equal(req.headers['x-recharge-access-token'], 'rc_live_e2e_token');
    assert.equal(req.headers['x-recharge-version'], '2021-11');
    if (outage.recharge) return { status: 503, body: { error: 'Recharge unavailable' } };
    const subMatch = /^\/subscriptions\/([^/]+)$/.exec(req.url);
    if (req.method === 'GET' && subMatch) {
      const sub = state.rechargeSubscriptions.get(subMatch[1]!);
      if (!sub) return { status: 404, body: { error: 'Not found' } };
      return {
        body: {
          subscription: {
            id: sub.id,
            status: sub.status,
            next_charge_scheduled_at: sub.nextChargeAt,
          },
        },
      };
    }
    const skipMatch = /^\/charges\/([^/]+)\/skip$/.exec(req.url);
    if (req.method === 'POST' && skipMatch) {
      const chargeId = skipMatch[1]!;
      state.rechargeSkippedCharges.add(chargeId);
      return { body: { charge: { id: chargeId, status: 'SKIPPED' } } };
    }
    return { status: 404, body: { error: 'Not found' } };
  });

  const stripe = await startUpstreamServer(req => {
    assert.equal(req.headers.authorization, 'Bearer sk_live_e2e_stripe');
    if (outage.stripe) return { status: 503, body: { error: { message: 'Stripe unavailable' } } };
    if (req.method === 'GET' && req.url.startsWith('/v1/disputes')) {
      return {
        body: {
          data: state.stripeDisputes.map(d => ({
            id: d.id,
            charge: d.charge,
            amount: d.amount,
            reason: d.reason,
            status: d.status,
          })),
          has_more: false,
        },
      };
    }
    const piMatch = /^\/v1\/payment_intents\/([^/]+)$/.exec(req.url);
    if (req.method === 'GET' && piMatch) {
      const dispute = state.stripeDisputes.find(d => d.paymentIntentId === piMatch[1]);
      return {
        body: {
          id: piMatch[1],
          amount: dispute?.amount ?? 25000,
          currency: 'usd',
          status: 'succeeded',
        },
      };
    }
    if (req.method === 'POST' && req.url === '/v1/refunds') {
      const idemKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : '';
      if (idemKey && state.stripeRefundsByIdemKey.has(idemKey)) {
        const existing = state.stripeRefundsByIdemKey.get(idemKey)!;
        return { body: { id: existing.id, amount: existing.amount, status: existing.status } };
      }
      const form = new URLSearchParams(req.body);
      const paymentIntent = form.get('payment_intent') ?? '';
      const amount = Number(form.get('amount') ?? '0');
      state.stripeRefundCount += 1;
      const refund = { id: `re_live_${state.stripeRefundCount}`, paymentIntent, amount, status: 'succeeded' };
      if (idemKey) state.stripeRefundsByIdemKey.set(idemKey, refund);
      return { body: { id: refund.id, amount: refund.amount, status: refund.status } };
    }
    return { status: 404, body: { error: { message: 'Not found' } } };
  });

  const loopReturns = await startUpstreamServer(req => {
    assert.equal(req.headers['x-authorization'], 'loop_live_e2e_key');
    if (outage.loop_returns) return { status: 503, body: { error: 'Loop Returns unavailable' } };
    const parsedUrl = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && parsedUrl.pathname === '/api/v1/warehouse/return/details') {
      const returnId = parsedUrl.searchParams.get('return_id') ?? '';
      const ret = state.loopReturns.get(returnId);
      if (!ret) return { status: 404, body: { error: 'Return not found' } };
      if (ret.rawProviderOrderId !== undefined) {
        return {
          body: `{"return":{"id":${JSON.stringify(ret.id)},"order_id":${ret.loopOrderId ?? 3838173},"provider_order_id":${ret.rawProviderOrderId},"refund_cents":${ret.refundCents},"state":${JSON.stringify(ret.state)}}}`,
        };
      }
      return {
        body: {
          return: {
            id: ret.id,
            ...(ret.loopOrderId !== undefined ? { order_id: ret.loopOrderId } : {}),
            ...(ret.orderId !== null ? { provider_order_id: ret.orderId } : { provider_order_id: null }),
            refund_cents: ret.refundCents,
            state: ret.state,
          },
        },
      };
    }
    const processMatch = /^\/api\/v1\/warehouse\/return\/([^/]+)\/process$/.exec(parsedUrl.pathname);
    if (req.method === 'POST' && processMatch) {
      const ret = state.loopReturns.get(processMatch[1]!);
      if (!ret) return { status: 404, body: { error: 'Return not found' } };
      const parsed = JSON.parse(req.body || '{}') as { note?: string };
      if (parsed.note) ret.notes.push(parsed.note);
      if (ret.asyncApprove) {
        ret.state = 'processing';
        return { body: 'true' };
      }
      ret.state = 'approved';
      return { body: { id: ret.id, approved: true, status: 'approved' } };
    }
    return { status: 404, body: { error: 'Not found' } };
  });

  const resend = await startUpstreamServer(req => {
    assert.equal(req.headers.authorization, 'Bearer re_live_e2e_key');
    if (outage.resend) return { status: 503, body: { message: 'Resend unavailable' } };
    if (req.method === 'POST' && req.url === '/emails') {
      const idemKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined;
      if (idemKey && state.resendEmailsByIdemKey.has(idemKey)) {
        return { body: { id: state.resendEmailsByIdemKey.get(idemKey)!.id } };
      }
      const parsed = JSON.parse(req.body) as { to: string[]; from: string; subject: string; text: string };
      const id = `email_live_${state.resendEmails.length + 1}`;
      const record = { id, to: parsed.to, from: parsed.from, subject: parsed.subject, text: parsed.text };
      state.resendEmails.push({ ...record, ...(idemKey ? { idempotencyKey: idemKey } : {}) });
      if (idemKey) state.resendEmailsByIdemKey.set(idemKey, record);
      return { body: { id } };
    }
    return { status: 404, body: { message: 'Not found' } };
  });

  const liveCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: BEARER_TOKEN,
    // Deliberately set inherited quickstart demo flag alongside live credentials:
    // strict live mode MUST win and NEVER fall back to demo fixtures.
    COMMERCE_MCP_DEMO_MODE: '1',
    SHOPIFY_SHOP_DOMAIN: 'merchant-e2e.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_live_e2e_token',
    SHOPIFY_API_BASE_URL: shopify.url,
    SLACK_BOT_TOKEN: 'xoxb-live-e2e-slack-token',
    SLACK_API_BASE_URL: slack.url,
    KLAVIYO_API_KEY: 'pk_live_e2e_klaviyo',
    KLAVIYO_API_BASE_URL: klaviyo.url,
    GORGIAS_DOMAIN: 'merchant-e2e',
    GORGIAS_EMAIL: 'ops@merchant.test',
    GORGIAS_API_KEY: 'gorgias_live_e2e_key',
    GORGIAS_API_BASE_URL: gorgias.url,
    SHIPSTATION_API_KEY: 'ss_live_e2e_key',
    SHIPSTATION_API_SECRET: 'ss_live_e2e_secret',
    SHIPSTATION_API_BASE_URL: shipstation.url,
    RECHARGE_API_TOKEN: 'rc_live_e2e_token',
    RECHARGE_API_BASE_URL: recharge.url,
    STRIPE_SECRET_KEY: 'sk_live_e2e_stripe',
    STRIPE_API_BASE_URL: stripe.url,
    LOOP_RETURNS_API_KEY: 'loop_live_e2e_key',
    LOOP_RETURNS_API_BASE_URL: `${loopReturns.url}/api/v1`,
    RESEND_API_KEY: 're_live_e2e_key',
    RESEND_API_BASE_URL: resend.url,
  });
  assert.equal(liveCfg.mode, 'live');
  assert.equal(liveCfg.demoMode, false);

  const unconfiguredCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: BEARER_TOKEN,
    COMMERCE_MCP_MODE: 'live',
  });
  assert.equal(unconfiguredCfg.mode, 'live');

  const mcp = await startCommerceMcpServer(liveCfg);
  const mcpUnconfigured = await startCommerceMcpServer(unconfiguredCfg);

  return {
    mcp,
    mcpUnconfigured,
    shopify,
    slack,
    klaviyo,
    gorgias,
    shipstation,
    recharge,
    stripe,
    loopReturns,
    resend,
    outage,
    state,
    async close() {
      await Promise.all([
        mcp.close(),
        mcpUnconfigured.close(),
        shopify.close(),
        slack.close(),
        klaviyo.close(),
        gorgias.close(),
        shipstation.close(),
        recharge.close(),
        stripe.close(),
        loopReturns.close(),
        resend.close(),
      ]);
    },
  };
}

test('Workflow 1: Tag paid orders by spend tier (Shopify) — positive, negative, duplicate, unavailable, recovery', async (t) => {
  beginWorkflowTracking(1);
  const h = await createLiveMerchantHarness();
  t.after(() => h.close());

  async function runSpendTierWorkflow(baseUrl: string, orderId: string) {
    const orderRes = await callMcpTool(baseUrl, 'shopify_get_order', { order_id: orderId });
    if (orderRes.isError) return { ok: false as const, error: orderRes.error! };
    const totalCents = Number(orderRes.output!.total_cents);
    if (totalCents < 20_000) return { ok: true as const, tagged: false };
    const tierTag = totalCents >= 50_000 ? 'spend-platinum' : 'spend-gold';
    const tagRes = await callMcpTool(baseUrl, 'shopify_add_order_tag', { order_id: orderId, tag: tierTag });
    if (tagRes.isError) return { ok: false as const, error: tagRes.error! };
    return { ok: true as const, tagged: true, tag: tierTag };
  }

  // Positive branch: $650.00 paid order gets spend-platinum tag
  const pos = await runSpendTierWorkflow(h.mcp.url, '5001');
  assert.deepEqual(pos, { ok: true, tagged: true, tag: 'spend-platinum' });
  assert.deepEqual(h.state.orders.get('5001')!.tags, ['spend-platinum']);
  assert.equal(h.shopify.requests.filter(r => r.operation === 'TagsAdd').length, 1);

  // Negative branch: $85.00 order below tier threshold skips mutations cleanly
  const tagsBeforeNeg = h.shopify.requests.filter(r => r.operation === 'TagsAdd').length;
  const neg = await runSpendTierWorkflow(h.mcp.url, '5002');
  assert.deepEqual(neg, { ok: true, tagged: false });
  assert.equal(h.shopify.requests.filter(r => r.operation === 'TagsAdd').length, tagsBeforeNeg);
  assert.deepEqual(h.state.orders.get('5002')!.tags, []);

  // Duplicate delivery / idempotency: re-running same order keeps single spend-platinum tag
  const dup = await runSpendTierWorkflow(h.mcp.url, '5001');
  assert.deepEqual(dup, { ok: true, tagged: true, tag: 'spend-platinum' });
  assert.deepEqual(h.state.orders.get('5001')!.tags, ['spend-platinum']);

  // Unavailable provider: (a) missing credentials fails closed with PROVIDER_UNCONFIGURED
  const uncfg = await runSpendTierWorkflow(h.mcpUnconfigured.url, '5001');
  assert.equal(uncfg.ok, false);
  assert.equal(uncfg.error.code, 'PROVIDER_UNCONFIGURED');
  assert.equal(uncfg.error.provider, 'shopify');
  assert.equal(uncfg.error.status, 503);

  // Unavailable provider: (b) upstream 503 fails closed with UPSTREAM_HTTP_ERROR
  h.state.orders.get('5001')!.tags = [];
  h.outage.shopify = true;
  const down = await runSpendTierWorkflow(h.mcp.url, '5001');
  assert.equal(down.ok, false);
  assert.equal(down.error.code, 'UPSTREAM_HTTP_ERROR');
  assert.equal(down.error.status, 503);
  assert.deepEqual(h.state.orders.get('5001')!.tags, []);

  // Safe recovery: upstream returns 200 and retry succeeds cleanly
  h.outage.shopify = false;
  const recovered = await runSpendTierWorkflow(h.mcp.url, '5001');
  assert.deepEqual(recovered, { ok: true, tagged: true, tag: 'spend-platinum' });
  assert.deepEqual(h.state.orders.get('5001')!.tags, ['spend-platinum']);

  // Workflow-driven E2E: execute real examples/standalone/shopify-webhook-vip-order-tag.flow.json against live HTTP commerce-mcp
  h.state.orders.get('5001')!.tags = [];
  const flowRun = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-vip-order-tag.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/paid',
      deliveryId: 'del_e2e_wf1_5001',
      verified: true,
      payload: { id: 5001, admin_graphql_api_id: 'gid://shopify/Order/5001', name: '#5001' },
    },
  );
  assert.equal(flowRun.ok, true, JSON.stringify(flowRun));
  assert.deepEqual(h.state.orders.get('5001')!.tags, ['spend-platinum']);
  assertWorkflowCoverage(1);
});

test('Workflow 2: Alert on orders unfulfilled after 48 hours (Shopify + Slack) — positive, negative, duplicate, unavailable, recovery', async (t) => {
  beginWorkflowTracking(2);
  const h = await createLiveMerchantHarness();
  t.after(() => h.close());

  async function runUnfulfilled48hWorkflow(baseUrl: string, orderId: string) {
    const batch = await callMcpTool(baseUrl, 'shopify_get_order_data', {
      query: 'fulfillment_status:unshipped status:open',
      max_items: 25,
    });
    if (batch.isError) return { ok: false as const, error: batch.error! };
    const fresh = await callMcpTool(baseUrl, 'shopify_get_order', { order_id: orderId });
    if (fresh.isError) return { ok: false as const, error: fresh.error! };
    if (fresh.output!.fulfillment_status !== 'unfulfilled') {
      return { ok: true as const, alerted: false };
    }
    const slackRes = await callMcpTool(
      baseUrl,
      'slack_post_message',
      {
        channel: '#ops-fulfillment',
        text: `Order ${fresh.output!.order_number} (${fresh.output!.order_id}) remains unfulfilled after 48h.`,
      },
      { idempotencyKey: `unfulfilled-48h:${orderId}` },
    );
    if (slackRes.isError) return { ok: false as const, error: slackRes.error! };
    return { ok: true as const, alerted: true, ts: String(slackRes.output!.ts) };
  }

  // Positive branch: order 5001 is unfulfilled -> posts real Slack alert
  const pos = await runUnfulfilled48hWorkflow(h.mcp.url, '5001');
  assert.equal(pos.ok, true);
  assert.equal(pos.alerted, true);
  assert.equal(h.state.slackMessages.length, 1);
  assert.equal(h.state.slackMessages[0]!.channel, '#ops-fulfillment');
  assert.match(h.state.slackMessages[0]!.text, /#5001 \(5001\)/);

  // Negative branch: order 5002 is already fulfilled -> zero Slack posts
  const neg = await runUnfulfilled48hWorkflow(h.mcp.url, '5002');
  assert.deepEqual(neg, { ok: true, alerted: false });
  assert.equal(h.state.slackMessages.length, 1);

  // Duplicate delivery / idempotency: retrying same 48h alert reuses Slack dedupe cache (no duplicate upstream POST)
  const dup = await runUnfulfilled48hWorkflow(h.mcp.url, '5001');
  assert.equal(dup.ok, true);
  assert.equal(dup.ts, pos.ts);
  assert.equal(h.state.slackMessages.length, 1);
  assert.equal(h.slack.requests.length, 1);

  // Unavailable provider: (a) missing Slack token in live mode fails closed
  const noSlackCfg = loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: BEARER_TOKEN,
    COMMERCE_MCP_DEMO_MODE: '1',
    SHOPIFY_SHOP_DOMAIN: 'merchant-e2e.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_live_e2e_token',
    SHOPIFY_API_BASE_URL: h.shopify.url,
  });
  const noSlack = await startCommerceMcpServer(noSlackCfg);
  t.after(() => noSlack.close());
  const uncfg = await runUnfulfilled48hWorkflow(noSlack.url, '5001');
  assert.equal(uncfg.ok, false);
  assert.equal(uncfg.error.code, 'PROVIDER_UNCONFIGURED');
  assert.equal(uncfg.error.provider, 'slack');
  assert.equal(uncfg.error.status, 503);

  // Unavailable provider: (b) upstream Slack 503 fails closed for a fresh unfulfilled order (5003) and does not cache failure
  h.outage.slack = true;
  const down = await runUnfulfilled48hWorkflow(h.mcp.url, '5003');
  assert.equal(down.ok, false);
  assert.equal(down.error.code, 'UPSTREAM_HTTP_ERROR');
  assert.equal(down.error.provider, 'slack');
  assert.equal(down.error.status, 503);
  assert.equal(h.state.slackMessages.length, 1);

  // Safe recovery: Slack recovers and retry with same idempotency key posts alert cleanly
  h.outage.slack = false;
  const recovered = await runUnfulfilled48hWorkflow(h.mcp.url, '5003');
  assert.equal(recovered.ok, true);
  assert.equal(recovered.alerted, true);
  assert.equal(h.state.slackMessages.length, 2);
  assert.match(h.state.slackMessages[1]!.text, /#5003 \(5003\)/);

  // Workflow-driven E2E: execute real examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json (wait -> refresh_entity -> Slack + MetafieldsSet)
  const slaFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-48h-unfulfilled-alert.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/create',
      deliveryId: 'del_e2e_wf2_7001',
      verified: true,
      payload: { id: 7001, admin_graphql_api_id: 'gid://shopify/Order/7001', name: '#7001' },
    },
  );
  assert.equal(slaFlow.ok, true, JSON.stringify(slaFlow));
  assert.deepEqual(slaFlow.waitedSec, [172800]);
  assert.equal(h.state.slackMessages.length, 3);
  assert.match(h.state.slackMessages[2]!.text, /#7001/);
  assert.equal(h.state.metafields.get('gid://shopify/Order/7001:archway_ops.sla_48h_alerted')?.value, 'alerted');
  assertWorkflowCoverage(2);
});

test('Workflow 3: Hold suspicious high-value orders for review (Shopify + approval + Slack) — positive, negative, duplicate, unavailable, recovery', async (t) => {
  beginWorkflowTracking(3);
  const h = await createLiveMerchantHarness();
  t.after(() => h.close());
  const executedWarrants = new Set<string>();

  async function runHighValueHoldWorkflow(
    baseUrl: string,
    orderId: string,
    approval: { readonly approved: boolean; readonly actionId: string },
  ) {
    const orderRes = await callMcpTool(baseUrl, 'shopify_get_order', { order_id: orderId });
    if (orderRes.isError) return { ok: false as const, error: orderRes.error! };
    const totalCents = Number(orderRes.output!.total_cents);
    const fos = orderRes.output!.fulfillment_orders as Array<{ id: string; status: string }>;
    if (totalCents < 50_000 || fos.length === 0) {
      return { ok: true as const, held: false, reason: 'below_threshold' as const };
    }
    const foId = fos[0]!.id;
    const slackRes = await callMcpTool(
      baseUrl,
      'slack_post_message',
      {
        channel: '#fraud-review',
        text: `High-value order ${orderRes.output!.order_number} ($${orderRes.output!.total_price}) awaiting hold approval for FO ${foId}.`,
      },
      { idempotencyKey: `hold-review:${orderId}` },
    );
    if (slackRes.isError) return { ok: false as const, error: slackRes.error! };
    if (!approval.approved) {
      return { ok: true as const, held: false, reason: 'approval_rejected' as const };
    }
    if (!executedWarrants.has(approval.actionId)) {
      const holdRes = await callMcpTool(baseUrl, 'shopify_hold_fulfillment_order', {
        fulfillment_order_id: foId,
        reason: 'HIGH_RISK_OF_FRAUD',
        reason_notes: `Approved hold warrant ${approval.actionId}`,
      });
      if (holdRes.isError) return { ok: false as const, error: holdRes.error! };
      executedWarrants.add(approval.actionId);
    }
    const noteRes = await callMcpTool(baseUrl, 'shopify_update_order_note', {
      order_id: orderId,
      note: `Fulfillment held under warrant ${approval.actionId}`,
    });
    if (noteRes.isError) return { ok: false as const, error: noteRes.error! };
    return { ok: true as const, held: true, fulfillmentOrderId: foId };
  }

  // Positive branch: $785 order approved -> Slack review + FulfillmentOrderHold + OrderUpdate note
  const pos = await runHighValueHoldWorkflow(h.mcp.url, '5003', { approved: true, actionId: 'act_hold_5003' });
  assert.deepEqual(pos, { ok: true, held: true, fulfillmentOrderId: '95003' });
  assert.equal(h.state.orders.get('5003')!.fulfillmentOrders[0]!.status, 'ON_HOLD');
  assert.equal(h.state.orders.get('5003')!.note, 'Fulfillment held under warrant act_hold_5003');
  assert.equal(h.state.slackMessages.length, 1);
  assert.equal(h.shopify.requests.filter(r => r.operation === 'FulfillmentOrderHold').length, 1);

  // Negative branch: (a) $85 order skips Slack and hold; (b) rejected approval skips hold
  const negLow = await runHighValueHoldWorkflow(h.mcp.url, '5002', { approved: true, actionId: 'act_low_5002' });
  assert.deepEqual(negLow, { ok: true, held: false, reason: 'below_threshold' });
  const negRejected = await runHighValueHoldWorkflow(h.mcp.url, '5001', { approved: false, actionId: 'act_rej_5001' });
  assert.deepEqual(negRejected, { ok: true, held: false, reason: 'approval_rejected' });
  assert.equal(h.state.orders.get('5001')!.fulfillmentOrders[0]!.status, 'OPEN');
  assert.equal(h.shopify.requests.filter(r => r.operation === 'FulfillmentOrderHold').length, 1);

  // Duplicate delivery / idempotency: retrying approved hold 5003 does not duplicate Slack or FulfillmentOrderHold
  const slackCountBeforeDup = h.slack.requests.length;
  const dup = await runHighValueHoldWorkflow(h.mcp.url, '5003', { approved: true, actionId: 'act_hold_5003' });
  assert.deepEqual(dup, { ok: true, held: true, fulfillmentOrderId: '95003' });
  assert.equal(h.slack.requests.length, slackCountBeforeDup);
  assert.equal(h.shopify.requests.filter(r => r.operation === 'FulfillmentOrderHold').length, 1);

  // Unavailable provider: (a) unconfigured Shopify fails closed; (b) Shopify 503 fails closed cleanly
  const uncfg = await runHighValueHoldWorkflow(h.mcpUnconfigured.url, '5001', { approved: true, actionId: 'act_uncfg' });
  assert.equal(uncfg.ok, false);
  assert.equal(uncfg.error.code, 'PROVIDER_UNCONFIGURED');

  h.outage.shopify = true;
  const down = await runHighValueHoldWorkflow(h.mcp.url, '5001', { approved: true, actionId: 'act_hold_5001' });
  assert.equal(down.ok, false);
  assert.equal(down.error.code, 'UPSTREAM_HTTP_ERROR');
  assert.equal(down.error.status, 503);
  assert.equal(executedWarrants.has('act_hold_5001'), false);

  // Safe recovery: Shopify recovers and hold completes cleanly
  h.outage.shopify = false;
  const recovered = await runHighValueHoldWorkflow(h.mcp.url, '5001', { approved: true, actionId: 'act_hold_5001' });
  assert.deepEqual(recovered, { ok: true, held: true, fulfillmentOrderId: '95001' });
  assert.equal(h.state.orders.get('5001')!.fulfillmentOrders[0]!.status, 'ON_HOLD');

  // Workflow-driven E2E (a): execute real examples/standalone/shopify-webhook-high-value-hold-slack.flow.json
  h.state.orders.get('5003')!.fulfillmentOrders[0]!.status = 'OPEN';
  const holdFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-high-value-hold-slack.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/create',
      deliveryId: 'del_e2e_wf3_hold_5003',
      verified: true,
      payload: { id: 5003, admin_graphql_api_id: 'gid://shopify/Order/5003', name: '#5003' },
    },
    { approvalDecision: 'approved' },
  );
  assert.equal(holdFlow.ok, true, JSON.stringify(holdFlow));
  assert.equal(h.state.orders.get('5003')!.fulfillmentOrders[0]!.status, 'ON_HOLD');

  // Workflow-driven E2E (a2): delayed Shopify fulfillment routing — starts with [] FOs, waits 60s, routes open FO during wait, then holds it
  h.state.orders.set('5055', {
    id: 'gid://shopify/Order/5055',
    name: '#5055',
    email: 'delayed-routing@merchant.test',
    amount: '785.00',
    currencyCode: 'USD',
    displayFulfillmentStatus: 'UNFULFILLED',
    displayFinancialStatus: 'PAID',
    tags: [],
    note: null,
    customerId: 'gid://shopify/Customer/8001',
    closedAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    fulfillmentOrders: [],
  });
  const delayedHoldFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-high-value-hold-slack.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/create',
      deliveryId: 'del_e2e_wf3_delayed_5055',
      verified: true,
      payload: { id: 5055, admin_graphql_api_id: 'gid://shopify/Order/5055', name: '#5055' },
    },
    {
      approvalDecision: 'approved',
      onWait: (durationSec, nodeId) => {
        if (nodeId === 'wait_for_fulfillment_routing') {
          assert.equal(durationSec, 60);
          h.state.orders.get('5055')!.fulfillmentOrders.push({
            id: 'gid://shopify/FulfillmentOrder/95055',
            status: 'OPEN',
          });
        }
      },
    },
  );
  assert.equal(delayedHoldFlow.ok, true, JSON.stringify(delayedHoldFlow));
  assert.deepEqual(delayedHoldFlow.waitedSec, [60]);
  assert.equal(delayedHoldFlow.executedNodes.includes('refresh_order_routing'), true);
  assert.equal(delayedHoldFlow.executedNodes.includes('alert_unrouted_high_value_order'), false);
  assert.equal(h.state.orders.get('5055')!.fulfillmentOrders[0]!.status, 'ON_HOLD');

  // Workflow-driven E2E (a3): still unrouted after 60s recheck -> tags Shopify FIRST (high-value-routing-manual-review) then escalates to #ops-orders Slack
  h.state.orders.set('5056', {
    id: 'gid://shopify/Order/5056',
    name: '#5056',
    email: 'still-unrouted@merchant.test',
    amount: '785.00',
    currencyCode: 'USD',
    displayFulfillmentStatus: 'UNFULFILLED',
    displayFinancialStatus: 'PAID',
    tags: [],
    note: null,
    customerId: 'gid://shopify/Customer/8001',
    closedAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    fulfillmentOrders: [],
  });
  const slackCountBeforeUnrouted = h.state.slackMessages.length;
  const unroutedHoldFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-high-value-hold-slack.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/create',
      deliveryId: 'del_e2e_wf3_unrouted_5056',
      verified: true,
      payload: { id: 5056, admin_graphql_api_id: 'gid://shopify/Order/5056', name: '#5056' },
    },
  );
  assert.equal(unroutedHoldFlow.ok, true, JSON.stringify(unroutedHoldFlow));
  assert.deepEqual(unroutedHoldFlow.waitedSec, [60]);
  const tagNodeIdx = unroutedHoldFlow.executedNodes.indexOf('tag_unrouted_high_value_review');
  const alertNodeIdx = unroutedHoldFlow.executedNodes.indexOf('alert_unrouted_high_value_order');
  assert.ok(tagNodeIdx >= 0 && alertNodeIdx === tagNodeIdx + 1, 'tag_unrouted_high_value_review must run before alert_unrouted_high_value_order');
  assert.ok(h.state.orders.get('5056')!.tags.includes('high-value-routing-manual-review'));
  assert.equal(unroutedHoldFlow.executedNodes.at(-1), 'alert_unrouted_high_value_order');
  assert.equal(h.state.slackMessages.length, slackCountBeforeUnrouted + 1);
  assert.equal(h.state.slackMessages.at(-1)!.channel, '#ops-orders');
  assert.match(h.state.slackMessages.at(-1)!.text, /#5056/);

  // Even if Slack is unavailable (503), the high-value unrouted order is ALREADY durably tagged in Shopify Admin
  h.state.orders.set('5057', {
    id: 'gid://shopify/Order/5057',
    name: '#5057',
    email: 'unrouted-slack-down@merchant.test',
    amount: '785.00',
    currencyCode: 'USD',
    displayFulfillmentStatus: 'UNFULFILLED',
    displayFinancialStatus: 'PAID',
    tags: [],
    note: null,
    customerId: 'gid://shopify/Customer/8001',
    closedAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    fulfillmentOrders: [],
  });
  h.outage.slack = true;
  try {
    const slackDownUnrouted = await executeStandaloneFlowAgainstMcp(
      'shopify-webhook-high-value-hold-slack.flow.json',
      h.mcp.url,
      {
        provider: 'shopify',
        eventType: 'orders/create',
        deliveryId: 'del_e2e_wf3_unrouted_5057',
        verified: true,
        payload: { id: 5057, admin_graphql_api_id: 'gid://shopify/Order/5057', name: '#5057' },
      },
    );
    assert.equal(slackDownUnrouted.ok, false);
    assert.ok(slackDownUnrouted.executedNodes.includes('tag_unrouted_high_value_review'));
    assert.ok(h.state.orders.get('5057')!.tags.includes('high-value-routing-manual-review'));
  } finally {
    h.outage.slack = false;
  }

  // Workflow-driven E2E (a4): P1-7 Slack outage MUST NOT block protective approval + fulfillment hold
  h.state.orders.set('5058', {
    id: 'gid://shopify/Order/5058',
    name: '#5058',
    email: 'slack-outage-hold@merchant.test',
    amount: '785.00',
    currencyCode: 'USD',
    displayFulfillmentStatus: 'UNFULFILLED',
    displayFinancialStatus: 'PAID',
    tags: [],
    note: null,
    customerId: 'gid://shopify/Customer/8001',
    closedAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    fulfillmentOrders: [{ id: 'gid://shopify/FulfillmentOrder/95058', status: 'OPEN' }],
  });
  h.outage.slack = true;
  try {
    const slackOutageHoldFlow = await executeStandaloneFlowAgainstMcp(
      'shopify-webhook-high-value-hold-slack.flow.json',
      h.mcp.url,
      {
        provider: 'shopify',
        eventType: 'orders/create',
        deliveryId: 'del_e2e_wf3_slack_down_5058',
        verified: true,
        payload: { id: 5058, admin_graphql_api_id: 'gid://shopify/Order/5058', name: '#5058' },
      },
      { approvalDecision: 'approved' },
    );
    assert.equal(slackOutageHoldFlow.ok, true, JSON.stringify(slackOutageHoldFlow));
    assert.ok(slackOutageHoldFlow.executedNodes.includes('notify_slack'));
    assert.ok(slackOutageHoldFlow.executedNodes.includes('hold_each_fulfillment_order'));
    assert.equal(h.state.orders.get('5058')!.fulfillmentOrders[0]!.status, 'ON_HOLD');
  } finally {
    h.outage.slack = false;
  }

  // Workflow-driven E2E (a5): P1-7 pagination across >50 fulfillment orders holds ALL 60 open FOs without truncation
  h.state.orders.set('5059', {
    id: 'gid://shopify/Order/5059',
    name: '#5059',
    email: 'many-fos@merchant.test',
    amount: '950.00',
    currencyCode: 'USD',
    displayFulfillmentStatus: 'UNFULFILLED',
    displayFinancialStatus: 'PAID',
    tags: [],
    note: null,
    customerId: 'gid://shopify/Customer/8001',
    closedAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    fulfillmentOrders: Array.from({ length: 60 }, (_, idx) => ({
      id: `gid://shopify/FulfillmentOrder/${980000 + idx}`,
      status: 'OPEN',
    })),
  });
  const paginatedHoldFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-high-value-hold-slack.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/create',
      deliveryId: 'del_e2e_wf3_paginated_5059',
      verified: true,
      payload: { id: 5059, admin_graphql_api_id: 'gid://shopify/Order/5059', name: '#5059' },
    },
    { approvalDecision: 'approved' },
  );
  assert.equal(paginatedHoldFlow.ok, true, JSON.stringify(paginatedHoldFlow));
  assert.equal(h.state.orders.get('5059')!.fulfillmentOrders.every(fo => fo.status === 'ON_HOLD'), true);
  assert.equal(h.state.orders.get('5059')!.tags.includes('high-value-routing-manual-review'), false);

  // Workflow-driven E2E (a6): P1-7 >250 fulfillment orders hits 5-page cap -> flags truncation, tags manual review, and holds all 250 paginated FOs
  h.state.orders.set('5060', {
    id: 'gid://shopify/Order/5060',
    name: '#5060',
    email: 'truncated-fos@merchant.test',
    amount: '1500.00',
    currencyCode: 'USD',
    displayFulfillmentStatus: 'UNFULFILLED',
    displayFinancialStatus: 'PAID',
    tags: [],
    note: null,
    customerId: 'gid://shopify/Customer/8001',
    closedAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    fulfillmentOrders: Array.from({ length: 260 }, (_, idx) => ({
      id: `gid://shopify/FulfillmentOrder/${990000 + idx}`,
      status: 'OPEN',
    })),
  });
  const truncatedHoldFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-high-value-hold-slack.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/create',
      deliveryId: 'del_e2e_wf3_truncated_5060',
      verified: true,
      payload: { id: 5060, admin_graphql_api_id: 'gid://shopify/Order/5060', name: '#5060' },
    },
    { approvalDecision: 'approved' },
  );
  assert.equal(truncatedHoldFlow.ok, true, JSON.stringify(truncatedHoldFlow));
  assert.ok(truncatedHoldFlow.executedNodes.includes('tag_truncated_high_value_review'));
  assert.ok(h.state.orders.get('5060')!.tags.includes('high-value-routing-manual-review'));
  assert.equal(h.state.orders.get('5060')!.fulfillmentOrders.filter(fo => fo.status === 'ON_HOLD').length, 250);

  // Workflow-driven E2E (a7): P1-3 injected failure on tag_truncated_high_value_review routes via error port into notify_slack AND hold_each_fulfillment_order -> approve_hold -> hold_fulfillment
  h.state.orders.set('5061', {
    id: 'gid://shopify/Order/5061',
    name: '#5061',
    email: 'truncated-tag-fail@merchant.test',
    amount: '1500.00',
    currencyCode: 'USD',
    displayFulfillmentStatus: 'UNFULFILLED',
    displayFinancialStatus: 'PAID',
    tags: [],
    note: null,
    customerId: 'gid://shopify/Customer/8001',
    closedAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    fulfillmentOrders: Array.from({ length: 260 }, (_, idx) => ({
      id: `gid://shopify/FulfillmentOrder/${995000 + idx}`,
      status: 'OPEN',
    })),
  });
  const slackCountBeforeTagFail = h.state.slackMessages.length;
  h.outage.shopifyOrderTags = true;
  try {
    const truncatedTagFailFlow = await executeStandaloneFlowAgainstMcp(
      'shopify-webhook-high-value-hold-slack.flow.json',
      h.mcp.url,
      {
        provider: 'shopify',
        eventType: 'orders/create',
        deliveryId: 'del_e2e_wf3_truncated_tag_fail_5061',
        verified: true,
        payload: { id: 5061, admin_graphql_api_id: 'gid://shopify/Order/5061', name: '#5061' },
      },
      { approvalDecision: 'approved' },
    );
    assert.equal(truncatedTagFailFlow.ok, true, JSON.stringify(truncatedTagFailFlow));
    assert.ok(truncatedTagFailFlow.executedNodes.includes('tag_truncated_high_value_review'));
    assert.ok(truncatedTagFailFlow.executedNodes.includes('notify_slack'));
    assert.ok(truncatedTagFailFlow.executedNodes.includes('approve_hold'));
    assert.ok(truncatedTagFailFlow.executedNodes.includes('hold_fulfillment'));
    assert.equal(h.state.orders.get('5061')!.tags.includes('high-value-routing-manual-review'), false);
    assert.equal(h.state.slackMessages.length, slackCountBeforeTagFail + 1);
    assert.match(
      h.state.slackMessages.at(-1)!.text,
      /fulfillment_orders_truncated=true, truncation_review_tag_applied=false/,
    );
    assert.equal(h.state.orders.get('5061')!.fulfillmentOrders.filter(fo => fo.status === 'ON_HOLD').length, 250);
  } finally {
    h.outage.shopifyOrderTags = false;
  }

  // Workflow-driven E2E (b): execute real examples/standalone/shopify-webhook-high-risk-approval-capture.flow.json
  // First rejected -> tags capture-review-declined with zero capture; then approved -> captures payment + tags payment-captured-approved
  const capRejected = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-high-risk-approval-capture.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/create',
      deliveryId: 'del_e2e_wf3_cap_rej',
      verified: true,
      payload: { id: 5099, admin_graphql_api_id: 'gid://shopify/Order/5099', risk_level: 'high' },
    },
    { approvalDecision: 'rejected' },
  );
  assert.equal(capRejected.ok, true, JSON.stringify(capRejected));
  assert.equal(h.state.capturedPayments.has('5099'), false);
  assert.ok(h.state.orders.get('5099')!.tags.includes('capture-review-declined'));

  const capApproved = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-high-risk-approval-capture.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/create',
      deliveryId: 'del_e2e_wf3_cap_ok',
      verified: true,
      payload: { id: 5099, admin_graphql_api_id: 'gid://shopify/Order/5099', risk_level: 'high' },
    },
    { approvalDecision: 'approved' },
  );
  assert.equal(capApproved.ok, true, JSON.stringify(capApproved));
  assert.equal(h.state.capturedPayments.get('5099')?.amount, '920.00');
  assert.equal(h.state.capturedPayments.get('5099')?.currency, 'USD');
  assert.equal(h.state.capturedPayments.get('5099')?.parentTransactionId, 'gid://shopify/OrderTransaction/auth_5099');
  assert.ok(h.state.orders.get('5099')!.tags.includes('payment-captured-approved'));

  // P0-4 live E2E: multi-currency order (USD 610.00 shop / EUR 550.00 presentment + EUR auth) sends EUR 550.00 (NEVER USD 610.00)
  const capEurApproved = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-high-risk-approval-capture.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/create',
      deliveryId: 'del_e2e_wf3_cap_eur',
      verified: true,
      payload: { id: 5098, admin_graphql_api_id: 'gid://shopify/Order/5098', risk_level: 'high' },
    },
    { approvalDecision: 'approved' },
  );
  assert.equal(capEurApproved.ok, true, JSON.stringify(capEurApproved));
  assert.deepEqual(h.state.capturedPayments.get('5098'), {
    orderId: '5098',
    transactionId: 'cap_5098',
    parentTransactionId: 'gid://shopify/OrderTransaction/auth_5098_eur',
    amount: '550.00',
    currency: 'EUR',
    status: 'SUCCESS',
  });
  assert.ok(h.state.orders.get('5098')!.tags.includes('payment-captured-approved'));
  assert.equal(h.state.orders.get('5098')!.tags.includes('payment-capture-pending-reconciliation'), false);

  // P0-3 live E2E: AWAITING_RESPONSE / PENDING capture (captured: false, pending: true) routes to tag_capture_pending and NEVER tag_captured
  const capPendingRun = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-high-risk-approval-capture.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/create',
      deliveryId: 'del_e2e_wf3_cap_pending',
      verified: true,
      payload: { id: 5097, admin_graphql_api_id: 'gid://shopify/Order/5097', risk_level: 'high' },
    },
    { approvalDecision: 'approved' },
  );
  assert.equal(capPendingRun.ok, true, JSON.stringify(capPendingRun));
  assert.equal(h.state.capturedPayments.get('5097')?.amount, '550.00');
  assert.equal(h.state.capturedPayments.get('5097')?.currency, 'EUR');
  assert.ok(capPendingRun.executedNodes.includes('tag_capture_pending'));
  assert.equal(capPendingRun.executedNodes.includes('tag_captured'), false);
  assert.ok(h.state.orders.get('5097')!.tags.includes('payment-capture-pending-reconciliation'));
  assert.equal(h.state.orders.get('5097')!.tags.includes('payment-captured-approved'), false);

  // P0-4 live E2E: ambiguous multiple-authorization order (authorization_transaction_id: null) stops before approval without capturing
  const capAmbiguousRun = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-high-risk-approval-capture.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/create',
      deliveryId: 'del_e2e_wf3_cap_ambiguous',
      verified: true,
      payload: { id: 5096, admin_graphql_api_id: 'gid://shopify/Order/5096', risk_level: 'high' },
    },
    { approvalDecision: 'approved' },
  );
  assert.equal(capAmbiguousRun.ok, true, JSON.stringify(capAmbiguousRun));
  assert.equal(capAmbiguousRun.executedNodes.includes('approve_capture'), false);
  assert.equal(capAmbiguousRun.executedNodes.includes('capture_payment'), false);
  assert.equal(capAmbiguousRun.executedNodes.at(-1), 'skip_manual_capture_review');
  assert.equal(h.state.capturedPayments.has('5096'), false);
  assertWorkflowCoverage(3);
});

test('Workflow 4: Upgrade repeat customers to VIP (Shopify + Klaviyo) — positive, negative, duplicate, unavailable, recovery', async (t) => {
  beginWorkflowTracking(4);
  const h = await createLiveMerchantHarness();
  t.after(() => h.close());

  async function runVipUpgradeWorkflow(baseUrl: string, customerId: string, orderId: string) {
    const custRes = await callMcpTool(baseUrl, 'shopify_get_customer', { customer_id: customerId });
    if (custRes.isError) return { ok: false as const, error: custRes.error! };
    if (Number(custRes.output!.orders_count) < 3) {
      return { ok: true as const, upgraded: false };
    }
    const tagRes = await callMcpTool(baseUrl, 'shopify_add_customer_tags', {
      customer_id: customerId,
      tags: ['vip', 'repeat-buyer'],
    });
    if (tagRes.isError) return { ok: false as const, error: tagRes.error! };

    const profRes = await callMcpTool(baseUrl, 'klaviyo_get_profile', {
      profile_id: String(custRes.output!.email),
    });
    if (profRes.isError) return { ok: false as const, error: profRes.error! };
    assert.equal(profRes.output!.subscribed, true);
    assert.equal(profRes.output!.subscription_status, 'subscribed');

    const listRes = await callMcpTool(baseUrl, 'klaviyo_add_profile_to_list', {
      list_id: 'list_vip_tier',
      profile_id: String(profRes.output!.profile_id),
    });
    if (listRes.isError) return { ok: false as const, error: listRes.error! };

    const evtRes = await callMcpTool(baseUrl, 'klaviyo_track_event', {
      profile_id: String(profRes.output!.profile_id),
      metric_name: 'VIP Tier Upgraded',
      event_id: `vip-upgrade:${customerId}:${orderId}`,
    });
    if (evtRes.isError) return { ok: false as const, error: evtRes.error! };
    return { ok: true as const, upgraded: true, profileId: String(profRes.output!.profile_id) };
  }

  // Positive branch: repeat buyer (5 orders) tagged VIP + added to Klaviyo list + tracked event
  const pos = await runVipUpgradeWorkflow(h.mcp.url, '8001', '5001');
  assert.deepEqual(pos, { ok: true, upgraded: true, profileId: 'klav_prof_8001' });
  assert.deepEqual(h.state.customers.get('8001')!.tags, ['repeat', 'vip', 'repeat-buyer']);
  assert.equal(h.state.klaviyoLists.get('list_vip_tier')!.has('klav_prof_8001'), true);
  assert.equal(h.state.klaviyoEvents.size, 1);
  assert.equal(h.state.klaviyoEvents.get('vip-upgrade:8001:5001')!.metric, 'VIP Tier Upgraded');

  // Negative branch: first-time buyer (1 order) skips all mutations
  const klavBeforeNeg = h.klaviyo.requests.length;
  const neg = await runVipUpgradeWorkflow(h.mcp.url, '8002', '5002');
  assert.deepEqual(neg, { ok: true, upgraded: false });
  assert.equal(h.klaviyo.requests.length, klavBeforeNeg);
  assert.deepEqual(h.state.customers.get('8002')!.tags, []);

  // Duplicate delivery / idempotency: retrying same order deduplicates tags, list membership, and Klaviyo event unique_id
  const dup = await runVipUpgradeWorkflow(h.mcp.url, '8001', '5001');
  assert.deepEqual(dup, { ok: true, upgraded: true, profileId: 'klav_prof_8001' });
  assert.deepEqual(h.state.customers.get('8001')!.tags, ['repeat', 'vip', 'repeat-buyer']);
  assert.equal(h.state.klaviyoLists.get('list_vip_tier')!.size, 1);
  assert.equal(h.state.klaviyoEvents.size, 1);

  // Unavailable provider: (a) missing Klaviyo key fails closed; (b) upstream Klaviyo 503 fails closed
  const noKlaviyo = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: BEARER_TOKEN,
    SHOPIFY_SHOP_DOMAIN: 'merchant-e2e.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_live_e2e_token',
    SHOPIFY_API_BASE_URL: h.shopify.url,
  }));
  t.after(() => noKlaviyo.close());
  const uncfg = await runVipUpgradeWorkflow(noKlaviyo.url, '8001', '5003');
  assert.equal(uncfg.ok, false);
  assert.equal(uncfg.error.code, 'PROVIDER_UNCONFIGURED');
  assert.equal(uncfg.error.provider, 'klaviyo');

  h.outage.klaviyo = true;
  const down = await runVipUpgradeWorkflow(h.mcp.url, '8001', '5003');
  assert.equal(down.ok, false);
  assert.equal(down.error.code, 'UPSTREAM_HTTP_ERROR');
  assert.equal(down.error.provider, 'klaviyo');
  assert.equal(down.error.status, 503);
  assert.equal(h.state.klaviyoEvents.has('vip-upgrade:8001:5003'), false);

  // Safe recovery: Klaviyo returns 200/202 and retry records new event cleanly
  h.outage.klaviyo = false;
  const recovered = await runVipUpgradeWorkflow(h.mcp.url, '8001', '5003');
  assert.deepEqual(recovered, { ok: true, upgraded: true, profileId: 'klav_prof_8001' });
  assert.equal(h.state.klaviyoEvents.has('vip-upgrade:8001:5003'), true);

  // Workflow-driven E2E (a): execute real examples/standalone/shopify-webhook-customer-vip-klaviyo.flow.json
  const vipKlaviyoFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-customer-vip-klaviyo.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/paid',
      deliveryId: 'del_e2e_wf4_vip_5001',
      verified: true,
      payload: {
        id: 5001,
        admin_graphql_api_id: 'gid://shopify/Order/5001',
        email: 'vip-repeat@merchant.test',
        customer: { id: 8001, admin_graphql_api_id: 'gid://shopify/Customer/8001', email: 'vip-repeat@merchant.test' },
      },
    },
  );
  assert.equal(vipKlaviyoFlow.ok, true, JSON.stringify(vipKlaviyoFlow));
  assert.equal(h.state.klaviyoEvents.has('vip-order:gid://shopify/Order/5001'), true);
  assert.equal(h.state.slackMessages.length, 1);

  // P1-8 Astra live E2E: customer.id "111" with orders_count=3 and get_customer.email=null:
  // (1) webhook email present -> uses webhook email for Klaviyo (never "111")
  // (2) both emails null -> skips Klaviyo completely and tags order vip-klaviyo-email-missing-review
  h.state.customers.set('111', {
    id: 'gid://shopify/Customer/111',
    email: null,
    firstName: 'NullEmail',
    lastName: 'Vip',
    ordersCount: 3,
    totalSpent: '510.00',
    tags: [],
  });
  h.state.orders.set('5111', {
    id: 'gid://shopify/Order/5111',
    name: '#5111',
    email: '',
    amount: '170.00',
    currencyCode: 'USD',
    displayFulfillmentStatus: 'UNFULFILLED',
    displayFinancialStatus: 'PAID',
    tags: [],
    note: null,
    customerId: 'gid://shopify/Customer/111',
    fulfillmentOrders: [],
    closedAt: null,
    createdAt: '2026-01-01T12:00:00Z',
  });
  const vipFallbackEmailFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-customer-vip-klaviyo.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/paid',
      deliveryId: 'del_e2e_wf4_vip_fallback_5111',
      verified: true,
      payload: {
        id: 5111,
        admin_graphql_api_id: 'gid://shopify/Order/5111',
        email: 'vip-fallback@merchant.test',
        customer: { id: 111 },
      },
    },
  );
  assert.equal(vipFallbackEmailFlow.ok, true, JSON.stringify(vipFallbackEmailFlow));
  assert.equal(h.state.klaviyoEvents.get('vip-order:gid://shopify/Order/5111')?.profile, 'vip-fallback@merchant.test');

  h.state.orders.set('5112', {
    id: 'gid://shopify/Order/5112',
    name: '#5112',
    email: '',
    amount: '170.00',
    currencyCode: 'USD',
    displayFulfillmentStatus: 'UNFULFILLED',
    displayFinancialStatus: 'PAID',
    tags: [],
    note: null,
    customerId: 'gid://shopify/Customer/111',
    fulfillmentOrders: [],
    closedAt: null,
    createdAt: '2026-01-01T12:05:00Z',
  });
  const klaviyoCountBeforeMissingEmail = h.state.klaviyoEvents.size;
  const vipMissingEmailFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-customer-vip-klaviyo.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/paid',
      deliveryId: 'del_e2e_wf4_vip_noemail_5112',
      verified: true,
      payload: {
        id: 5112,
        admin_graphql_api_id: 'gid://shopify/Order/5112',
        email: null,
        customer: { id: 111, email: null },
      },
    },
  );
  assert.equal(vipMissingEmailFlow.ok, true, JSON.stringify(vipMissingEmailFlow));
  assert.equal(h.state.klaviyoEvents.size, klaviyoCountBeforeMissingEmail, 'must never emit Klaviyo event with Shopify customer ID');
  assert.equal(vipMissingEmailFlow.executedNodes.includes('track_klaviyo'), false);
  assert.ok(h.state.orders.get('5112')!.tags.includes('vip-klaviyo-email-missing-review'));
  assert.ok(h.state.customers.get('111')!.tags.includes('vip'));

  // P2-2 live E2E: malformed emails route to tag_vip_missing_email_review (0 Klaviyo calls), while valid buyer@shop.test routes to track_klaviyo
  const malformedEmails = ['@', 'a@', '@b.com', 'user@localhost', 'bad email@shop.test'] as const;
  for (let i = 0; i < malformedEmails.length; i += 1) {
    const badEmail = malformedEmails[i]!;
    const orderId = String(5120 + i);
    h.state.orders.set(orderId, {
      id: `gid://shopify/Order/${orderId}`,
      name: `#${orderId}`,
      email: badEmail,
      amount: '170.00',
      currencyCode: 'USD',
      displayFulfillmentStatus: 'UNFULFILLED',
      displayFinancialStatus: 'PAID',
      tags: [],
      note: null,
      customerId: 'gid://shopify/Customer/111',
      fulfillmentOrders: [],
      closedAt: null,
      createdAt: '2026-01-01T12:10:00Z',
    });
    const klaviyoBeforeBad: number = h.state.klaviyoEvents.size;
    const badFlow = await executeStandaloneFlowAgainstMcp(
      'shopify-webhook-customer-vip-klaviyo.flow.json',
      h.mcp.url,
      {
        provider: 'shopify',
        eventType: 'orders/paid',
        deliveryId: `del_e2e_wf4_bad_email_${orderId}`,
        verified: true,
        payload: {
          id: Number(orderId),
          admin_graphql_api_id: `gid://shopify/Order/${orderId}`,
          email: badEmail,
          customer: { id: 111, email: badEmail },
        },
      },
    );
    assert.equal(badFlow.ok, true, `${badEmail}: ${JSON.stringify(badFlow)}`);
    assert.equal(h.state.klaviyoEvents.size, klaviyoBeforeBad, `${badEmail} must not emit Klaviyo event`);
    assert.equal(badFlow.executedNodes.includes('track_klaviyo'), false, badEmail);
    assert.ok(h.state.orders.get(orderId)!.tags.includes('vip-klaviyo-email-missing-review'), badEmail);
  }

  h.state.orders.set('5130', {
    id: 'gid://shopify/Order/5130',
    name: '#5130',
    email: 'buyer@shop.test',
    amount: '170.00',
    currencyCode: 'USD',
    displayFulfillmentStatus: 'UNFULFILLED',
    displayFinancialStatus: 'PAID',
    tags: [],
    note: null,
    customerId: 'gid://shopify/Customer/111',
    fulfillmentOrders: [],
    closedAt: null,
    createdAt: '2026-01-01T12:15:00Z',
  });
  const validEmailFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-customer-vip-klaviyo.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/paid',
      deliveryId: 'del_e2e_wf4_valid_email_5130',
      verified: true,
      payload: {
        id: 5130,
        admin_graphql_api_id: 'gid://shopify/Order/5130',
        email: 'buyer@shop.test',
        customer: { id: 111, email: 'buyer@shop.test' },
      },
    },
  );
  assert.equal(validEmailFlow.ok, true, JSON.stringify(validEmailFlow));
  assert.equal(validEmailFlow.executedNodes.includes('track_klaviyo'), true);
  assert.equal(h.state.klaviyoEvents.get('vip-order:gid://shopify/Order/5130')?.profile, 'buyer@shop.test');

  // Workflow-driven E2E (b): execute real examples/standalone/shopify-vip-order-thank-you-email.flow.json (Shopify + Resend)
  const vipEmailFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-vip-order-thank-you-email.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/paid',
      deliveryId: 'del_e2e_wf4_email_5001',
      verified: true,
      payload: {
        id: 5001,
        admin_graphql_api_id: 'gid://shopify/Order/5001',
        customer: { id: 8001, admin_graphql_api_id: 'gid://shopify/Customer/8001' },
      },
    },
  );
  assert.equal(vipEmailFlow.ok, true, JSON.stringify(vipEmailFlow));
  assert.ok(h.state.customers.get('8001')!.tags.includes('vip-thank-you-sent'));
  assert.equal(h.state.resendEmails.length, 1);
  assert.equal(h.state.resendEmails[0]!.to[0], 'vip-repeat@merchant.test');
  assert.equal(h.state.resendEmails[0]!.idempotencyKey, 'vip-thank-you:5001');
  assertWorkflowCoverage(4);
});

test('Workflow 5: Escalate cancelled orders (Shopify + Gorgias) — positive, negative, duplicate, unavailable, recovery', async (t) => {
  beginWorkflowTracking(5);
  const h = await createLiveMerchantHarness();
  t.after(() => h.close());

  async function runCancelledOrderWorkflow(baseUrl: string, orderId: string, cancelReason: string) {
    const orderRes = await callMcpTool(baseUrl, 'shopify_get_order', { order_id: orderId });
    if (orderRes.isError) return { ok: false as const, error: orderRes.error! };
    const totalCents = Number(orderRes.output!.total_cents);
    if (totalCents < 10_000 && cancelReason !== 'inventory') {
      return { ok: true as const, escalated: false };
    }
    const subject = `Cancelled Shopify order ${orderRes.output!.order_number}`;
    const openRes = await callMcpTool(baseUrl, 'gorgias_list_open_tickets', { limit: 50 });
    if (openRes.isError) return { ok: false as const, error: openRes.error! };
    const existing = (openRes.output!.tickets as Array<{ ticket_id: string; subject: string }>)
      .find(tk => tk.subject === subject);

    let ticketId = existing?.ticket_id;
    if (!ticketId) {
      const createRes = await callMcpTool(baseUrl, 'gorgias_create_ticket', {
        customer_email: String(orderRes.output!.email),
        subject,
        body: `Order ${orderRes.output!.order_id} ($${orderRes.output!.total_price}) cancelled (${cancelReason}).`,
        channel: 'api',
        priority: 'high',
      });
      if (createRes.isError) return { ok: false as const, error: createRes.error! };
      ticketId = String(createRes.output!.ticket_id);

      const noteRes = await callMcpTool(baseUrl, 'gorgias_add_internal_note', {
        ticket_id: ticketId,
        body: `Automated escalation for Shopify order ${orderRes.output!.order_number} (reason: ${cancelReason}).`,
      });
      if (noteRes.isError) return { ok: false as const, error: noteRes.error! };
    }

    const tagRes = await callMcpTool(baseUrl, 'shopify_add_order_tag', {
      order_id: orderId,
      tag: 'cancel-escalated',
    });
    if (tagRes.isError) return { ok: false as const, error: tagRes.error! };
    return { ok: true as const, escalated: true, ticketId };
  }

  // Positive branch: cancelled $245 order opens Gorgias ticket + internal note + tags Shopify order
  const pos = await runCancelledOrderWorkflow(h.mcp.url, '5005', 'inventory');
  assert.equal(pos.ok, true);
  assert.equal(pos.escalated, true);
  assert.equal(h.state.gorgiasTickets.length, 1);
  assert.equal(h.state.gorgiasTickets[0]!.customerEmail, 'cancelled@merchant.test');
  assert.equal(h.state.gorgiasTickets[0]!.notes.length, 1);
  assert.deepEqual(h.state.orders.get('5005')!.tags, ['cancel-escalated']);

  // Negative branch: low-value $15 customer-requested cancellation skips Gorgias & tagging
  const neg = await runCancelledOrderWorkflow(h.mcp.url, '5006', 'customer');
  assert.deepEqual(neg, { ok: true, escalated: false });
  assert.equal(h.state.gorgiasTickets.length, 1);
  assert.deepEqual(h.state.orders.get('5006')!.tags, []);

  // Duplicate delivery / idempotency: retry sees existing open Gorgias ticket and does NOT create duplicate
  const dup = await runCancelledOrderWorkflow(h.mcp.url, '5005', 'inventory');
  assert.equal(dup.ok, true);
  assert.equal(dup.ticketId, pos.ticketId);
  assert.equal(h.state.gorgiasTickets.length, 1);
  assert.deepEqual(h.state.orders.get('5005')!.tags, ['cancel-escalated']);

  // Unavailable provider: (a) missing Gorgias config fails closed; (b) upstream Gorgias 503 fails closed
  const noGorgias = await startCommerceMcpServer(loadCommerceMcpConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: BEARER_TOKEN,
    SHOPIFY_SHOP_DOMAIN: 'merchant-e2e.myshopify.com',
    SHOPIFY_ACCESS_TOKEN: 'shpat_live_e2e_token',
    SHOPIFY_API_BASE_URL: h.shopify.url,
  }));
  t.after(() => noGorgias.close());
  const uncfg = await runCancelledOrderWorkflow(noGorgias.url, '5001', 'inventory');
  assert.equal(uncfg.ok, false);
  assert.equal(uncfg.error.code, 'PROVIDER_UNCONFIGURED');
  assert.equal(uncfg.error.provider, 'gorgias');

  h.outage.gorgias = true;
  const down = await runCancelledOrderWorkflow(h.mcp.url, '5001', 'inventory');
  assert.equal(down.ok, false);
  assert.equal(down.error.code, 'UPSTREAM_HTTP_ERROR');
  assert.equal(down.error.provider, 'gorgias');
  assert.equal(down.error.status, 503);
  assert.equal(h.state.gorgiasTickets.length, 1);

  // Safe recovery: Gorgias recovers and retry creates ticket for 5001 cleanly
  h.outage.gorgias = false;
  const recovered = await runCancelledOrderWorkflow(h.mcp.url, '5001', 'inventory');
  assert.equal(recovered.ok, true);
  assert.equal(recovered.escalated, true);
  assert.equal(h.state.gorgiasTickets.length, 2);

  // Workflow-driven E2E: execute real examples/standalone/shopify-webhook-order-cancel-triage.flow.json
  const cancelFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-order-cancel-triage.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'orders/cancelled',
      deliveryId: 'del_e2e_wf5_cancel_7741',
      verified: true,
      payload: {
        id: 7741,
        admin_graphql_api_id: 'gid://shopify/Order/7741',
        name: '#7741',
        total_price: '189.00',
        email: 'cancelled@merchant.test',
        cancel_reason: 'inventory',
      },
    },
  );
  assert.equal(cancelFlow.ok, true, JSON.stringify(cancelFlow));
  assert.equal(h.state.gorgiasTickets.length, 3);
  assert.equal(h.state.slackMessages.length, 1);
  assertWorkflowCoverage(5);
});

test('Workflow 6: Alert on low warehouse inventory (Shopify + Slack) — positive, negative, duplicate, unavailable, recovery', async (t) => {
  beginWorkflowTracking(6);
  const h = await createLiveMerchantHarness();
  t.after(() => h.close());

  async function runLowInventoryWorkflow(baseUrl: string, sku: string, lowThreshold = 5) {
    const invRes = await callMcpTool(baseUrl, 'shopify_get_inventory_data', { query: `sku:${sku}`, max_items: 10 });
    if (invRes.isError) return { ok: false as const, error: invRes.error! };
    const items = invRes.output!.inventory_items as Array<{ inventory_item_id: string; sku: string | null; total_available: number }>;
    const match = items.find(i => i.sku === sku);
    if (!match || match.total_available > lowThreshold) {
      return { ok: true as const, alerted: false, hidden: false };
    }

    let hidden = false;
    if (match.total_available <= 0) {
      const prodRes = await callMcpTool(baseUrl, 'shopify_get_product_data', { query: `sku:${sku}`, max_items: 5 });
      if (prodRes.isError) return { ok: false as const, error: prodRes.error! };
      const prod = (prodRes.output!.products as Array<{ product_id: string }>)[0];
      if (prod) {
        const hideRes = await callMcpTool(baseUrl, 'shopify_hide_product', {
          product_id: prod.product_id,
          publication_id: 'gid://shopify/Publication/1',
        });
        if (hideRes.isError) return { ok: false as const, error: hideRes.error! };
        hidden = true;
      }
    }

    const slackRes = await callMcpTool(
      baseUrl,
      'slack_post_message',
      {
        channel: '#warehouse-alerts',
        text: `Low inventory alert: SKU ${sku} available=${match.total_available} (hidden=${hidden}).`,
      },
      { idempotencyKey: `low-inv:${sku}:${match.total_available}` },
    );
    if (slackRes.isError) return { ok: false as const, error: slackRes.error! };
    return { ok: true as const, alerted: true, hidden };
  }

  // Positive branch: ESPRESSO-PRO at 0 stock -> unpublishes product + posts Slack alert
  const pos = await runLowInventoryWorkflow(h.mcp.url, 'ESPRESSO-PRO');
  assert.deepEqual(pos, { ok: true, alerted: true, hidden: true });
  assert.equal(h.state.products.get('6001')!.publishedPublications.size, 0);
  assert.equal(h.state.slackMessages.length, 1);
  assert.match(h.state.slackMessages[0]!.text, /ESPRESSO-PRO available=0 \(hidden=true\)/);

  // Negative branch: MUG-STD at 42 stock -> zero hides, zero Slack alerts
  const neg = await runLowInventoryWorkflow(h.mcp.url, 'MUG-STD');
  assert.deepEqual(neg, { ok: true, alerted: false, hidden: false });
  assert.equal(h.state.products.get('6002')!.publishedPublications.size, 1);
  assert.equal(h.state.slackMessages.length, 1);

  // Duplicate delivery / idempotency: retry keeps product hidden and deduplicates Slack alert
  const dup = await runLowInventoryWorkflow(h.mcp.url, 'ESPRESSO-PRO');
  assert.deepEqual(dup, { ok: true, alerted: true, hidden: true });
  assert.equal(h.state.slackMessages.length, 1);
  assert.equal(h.slack.requests.length, 1);

  // Unavailable provider: (a) unconfigured fails closed; (b) Shopify 503 fails closed cleanly
  const uncfg = await runLowInventoryWorkflow(h.mcpUnconfigured.url, 'ESPRESSO-PRO');
  assert.equal(uncfg.ok, false);
  assert.equal(uncfg.error.code, 'PROVIDER_UNCONFIGURED');

  h.outage.shopify = true;
  const down = await runLowInventoryWorkflow(h.mcp.url, 'ESPRESSO-PRO');
  assert.equal(down.ok, false);
  assert.equal(down.error.code, 'UPSTREAM_HTTP_ERROR');
  assert.equal(down.error.status, 503);

  // Safe recovery: Shopify recovers -> workflow completes cleanly
  h.outage.shopify = false;
  h.state.inventory.get('ESPRESSO-PRO')!.levels[0]!.available = 2;
  const recovered = await runLowInventoryWorkflow(h.mcp.url, 'ESPRESSO-PRO');
  assert.deepEqual(recovered, { ok: true, alerted: true, hidden: false });
  assert.equal(h.state.slackMessages.length, 2);

  // Workflow-driven E2E: execute real examples/standalone/shopify-webhook-low-inventory-restock.flow.json
  const lowInvFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-webhook-low-inventory-restock.flow.json',
    h.mcp.url,
    {
      provider: 'shopify',
      eventType: 'inventory_levels/update',
      deliveryId: 'del_e2e_wf6_inv_6101',
      verified: true,
      payload: {
        inventory_item_id: 6101,
        location_id: 101,
        available: 2,
        admin_graphql_api_id: 'gid://shopify/InventoryLevel/6101',
      },
    },
  );
  assert.equal(lowInvFlow.ok, true, JSON.stringify(lowInvFlow));
  assert.equal(h.state.slackMessages.length, 3);
  assert.match(h.state.slackMessages[2]!.text, /ESPRESSO-PRO.*2 total unit/);
  assertWorkflowCoverage(6);
});

test('Workflow 7: Detect delayed shipments (ShipStation + Shopify) — positive, negative, duplicate, unavailable, recovery', async (t) => {
  beginWorkflowTracking(7);
  const h = await createLiveMerchantHarness();
  t.after(() => h.close());

  async function runDelayedShipmentsWorkflow(baseUrl: string, slaHours = 24) {
    const listRes = await callMcpTool(baseUrl, 'shipstation_list_awaiting_shipments', { limit: 50 });
    if (listRes.isError) return { ok: false as const, error: listRes.error! };
    const shipments = listRes.output!.shipments as Array<{ shipment_id: string; order_number: string; age_hours: number; warehouse?: string }>;
    const delayed = shipments.filter(s => s.age_hours >= slaHours);
    const updatedOrders: string[] = [];

    for (const shipment of delayed) {
      const detailRes = await callMcpTool(baseUrl, 'shipstation_get_shipment', { shipment_id: shipment.shipment_id });
      if (detailRes.isError) return { ok: false as const, error: detailRes.error! };

      const orderData = await callMcpTool(baseUrl, 'shopify_get_order_data', {
        query: `name:${shipment.order_number}`,
        max_items: 5,
      });
      if (orderData.isError) return { ok: false as const, error: orderData.error! };
      const order = (orderData.output!.orders as Array<{ order_id: string }>)[0];
      if (!order) continue;

      const tagRes = await callMcpTool(baseUrl, 'shopify_add_order_tag', {
        order_id: order.order_id,
        tag: 'shipment-delayed',
      });
      if (tagRes.isError) return { ok: false as const, error: tagRes.error! };

      const noteRes = await callMcpTool(baseUrl, 'shopify_update_order_note', {
        order_id: order.order_id,
        note: `ShipStation ${shipment.shipment_id} delayed ${shipment.age_hours}h at ${shipment.warehouse ?? 'default'}`,
      });
      if (noteRes.isError) return { ok: false as const, error: noteRes.error! };
      updatedOrders.push(order.order_id);
    }
    return { ok: true as const, updatedOrders };
  }

  // Positive branch: shipment 7001 (38h) tags and notes Shopify order 7001; shipment 7002 (4h) ignored
  const pos = await runDelayedShipmentsWorkflow(h.mcp.url, 24);
  assert.deepEqual(pos, { ok: true, updatedOrders: ['7001'] });
  assert.deepEqual(h.state.orders.get('7001')!.tags, ['shipment-delayed']);
  assert.equal(h.state.orders.get('7001')!.note, 'ShipStation 7001 delayed 38h at PDX-01');

  // Negative branch: higher SLA threshold (48h) skips all mutations cleanly
  const tagsBeforeNeg = h.shopify.requests.filter(r => r.operation === 'TagsAdd').length;
  const neg = await runDelayedShipmentsWorkflow(h.mcp.url, 48);
  assert.deepEqual(neg, { ok: true, updatedOrders: [] });
  assert.equal(h.shopify.requests.filter(r => r.operation === 'TagsAdd').length, tagsBeforeNeg);

  // Duplicate delivery / idempotency: polling again keeps single tag and deterministic note
  const dup = await runDelayedShipmentsWorkflow(h.mcp.url, 24);
  assert.deepEqual(dup, { ok: true, updatedOrders: ['7001'] });
  assert.deepEqual(h.state.orders.get('7001')!.tags, ['shipment-delayed']);
  assert.equal(h.state.orders.get('7001')!.note, 'ShipStation 7001 delayed 38h at PDX-01');

  // Unavailable provider: (a) missing ShipStation credentials fails closed; (b) ShipStation 503 fails closed
  const uncfg = await runDelayedShipmentsWorkflow(h.mcpUnconfigured.url, 24);
  assert.equal(uncfg.ok, false);
  assert.equal(uncfg.error.code, 'PROVIDER_UNCONFIGURED');
  assert.equal(uncfg.error.provider, 'shipstation');

  h.outage.shipstation = true;
  const down = await runDelayedShipmentsWorkflow(h.mcp.url, 24);
  assert.equal(down.ok, false);
  assert.equal(down.error.code, 'UPSTREAM_HTTP_ERROR');
  assert.equal(down.error.provider, 'shipstation');
  assert.equal(down.error.status, 503);

  // Safe recovery: ShipStation recovers and poll succeeds cleanly
  h.outage.shipstation = false;
  const recovered = await runDelayedShipmentsWorkflow(h.mcp.url, 24);
  assert.deepEqual(recovered, { ok: true, updatedOrders: ['7001'] });
  assertWorkflowCoverage(7);
});

test('Workflow 8: Recover failed subscription charges (Recharge + Klaviyo) — positive, negative, duplicate, unavailable, recovery', async (t) => {
  beginWorkflowTracking(8);
  const h = await createLiveMerchantHarness();
  t.after(() => h.close());

  async function runDunningRecoveryWorkflow(baseUrl: string, subscriptionId: string, chargeId: string, customerEmail: string) {
    const subRes = await callMcpTool(baseUrl, 'recharge_get_subscription', { subscription_id: subscriptionId });
    if (subRes.isError) return { ok: false as const, error: subRes.error! };
    if (subRes.output!.status !== 'active') {
      return { ok: true as const, recovered: false };
    }
    const skipRes = await callMcpTool(baseUrl, 'recharge_skip_charge', {
      subscription_id: subscriptionId,
      charge_id: chargeId,
    });
    if (skipRes.isError) return { ok: false as const, error: skipRes.error! };

    const evtRes = await callMcpTool(baseUrl, 'klaviyo_track_event', {
      profile_id: customerEmail,
      metric_name: 'Subscription Charge Recovery',
      event_id: `dunning:${chargeId}`,
    });
    if (evtRes.isError) return { ok: false as const, error: evtRes.error! };
    return { ok: true as const, recovered: true, chargeId: String(skipRes.output!.charge_id) };
  }

  // Positive branch: active subscription skips failed charge and triggers Klaviyo recovery event
  const pos = await runDunningRecoveryWorkflow(h.mcp.url, 'rc_sub_801', 'rc_chg_801', 'vip-repeat@merchant.test');
  assert.deepEqual(pos, { ok: true, recovered: true, chargeId: 'rc_chg_801' });
  assert.equal(h.state.rechargeSkippedCharges.has('rc_chg_801'), true);
  assert.equal(h.state.klaviyoEvents.get('dunning:rc_chg_801')!.metric, 'Subscription Charge Recovery');

  // Negative branch: cancelled subscription skips Recharge mutation and Klaviyo event
  const skipCountBeforeNeg = h.state.rechargeSkippedCharges.size;
  const neg = await runDunningRecoveryWorkflow(h.mcp.url, 'rc_sub_802', 'rc_chg_802', 'first-time@merchant.test');
  assert.deepEqual(neg, { ok: true, recovered: false });
  assert.equal(h.state.rechargeSkippedCharges.size, skipCountBeforeNeg);
  assert.equal(h.state.klaviyoEvents.has('dunning:rc_chg_802'), false);

  // Duplicate delivery / idempotency: retrying same failed charge is idempotent across Recharge and Klaviyo
  const dup = await runDunningRecoveryWorkflow(h.mcp.url, 'rc_sub_801', 'rc_chg_801', 'vip-repeat@merchant.test');
  assert.deepEqual(dup, { ok: true, recovered: true, chargeId: 'rc_chg_801' });
  assert.equal(h.state.rechargeSkippedCharges.size, 1);
  assert.equal(h.state.klaviyoEvents.size, 1);

  // Unavailable provider: (a) missing Recharge token fails closed; (b) upstream Recharge 503 fails closed
  const uncfg = await runDunningRecoveryWorkflow(h.mcpUnconfigured.url, 'rc_sub_801', 'rc_chg_803', 'vip-repeat@merchant.test');
  assert.equal(uncfg.ok, false);
  assert.equal(uncfg.error.code, 'PROVIDER_UNCONFIGURED');
  assert.equal(uncfg.error.provider, 'recharge');

  h.outage.recharge = true;
  const down = await runDunningRecoveryWorkflow(h.mcp.url, 'rc_sub_801', 'rc_chg_803', 'vip-repeat@merchant.test');
  assert.equal(down.ok, false);
  assert.equal(down.error.code, 'UPSTREAM_HTTP_ERROR');
  assert.equal(down.error.provider, 'recharge');
  assert.equal(down.error.status, 503);
  assert.equal(h.state.rechargeSkippedCharges.has('rc_chg_803'), false);

  // Safe recovery: Recharge recovers -> retry skips charge and tracks recovery cleanly
  h.outage.recharge = false;
  const recovered = await runDunningRecoveryWorkflow(h.mcp.url, 'rc_sub_801', 'rc_chg_803', 'vip-repeat@merchant.test');
  assert.deepEqual(recovered, { ok: true, recovered: true, chargeId: 'rc_chg_803' });
  assert.equal(h.state.rechargeSkippedCharges.has('rc_chg_803'), true);
  assert.equal(h.state.klaviyoEvents.has('dunning:rc_chg_803'), true);

  // Workflow-driven E2E: execute real examples/standalone/shopify-recharge-failed-charge-recovery.flow.json (Recharge + Klaviyo + Resend)
  const rcFlowDef = JSON.parse(STANDALONE_FLOW_JSON['shopify-recharge-failed-charge-recovery.flow.json']!) as FlowDefinitionSpec;
  assert.equal(rcFlowDef.trigger.provider, 'recharge');
  assert.deepEqual(rcFlowDef.trigger.eventTypes, ['charge/failed']);
  const rcFlow = await executeStandaloneFlowAgainstMcp(
    'shopify-recharge-failed-charge-recovery.flow.json',
    h.mcp.url,
    {
      provider: 'recharge',
      eventType: 'charge/failed',
      deliveryId: 'del_e2e_wf8_rc_804',
      verified: true,
      receivedAt: '2026-01-01T14:00:00.000Z',
      payload: {
        charge: {
          id: 'rc_chg_804',
          status: 'error',
          customer: { email: 'vip-repeat@merchant.test' },
          line_items: [{ purchase_item_type: 'subscription', purchase_item_id: 'rc_sub_801' }],
        },
      },
    },
  );
  assert.equal(rcFlow.ok, true, JSON.stringify(rcFlow));
  assert.equal(h.state.klaviyoEvents.has('recharge-failed-charge:rc_chg_804'), true);
  assert.equal(h.state.resendEmails.length, 1);
  assert.equal(h.state.resendEmails[0]!.idempotencyKey, 'recharge-recovery-email:rc_chg_804');
  // Duplicate delivery deduplicates Resend email via Idempotency-Key
  const rcFlowDup = await executeStandaloneFlowAgainstMcp(
    'shopify-recharge-failed-charge-recovery.flow.json',
    h.mcp.url,
    {
      provider: 'recharge',
      eventType: 'charge/failed',
      deliveryId: 'del_e2e_wf8_rc_804',
      verified: true,
      receivedAt: '2026-01-01T14:00:00.000Z',
      payload: {
        charge: {
          id: 'rc_chg_804',
          status: 'error',
          customer: { email: 'vip-repeat@merchant.test' },
          line_items: [{ purchase_item_type: 'subscription', purchase_item_id: 'rc_sub_801' }],
        },
      },
    },
  );
  assert.equal(rcFlowDup.ok, true);
  assert.equal(h.state.resendEmails.length, 1);

  // Astra 6.3 v5 P0-1 live E2E: official Recharge 2021-11 raw top-level failed-charge payload routes cleanly
  const rcFlowRaw = await executeStandaloneFlowAgainstMcp(
    'shopify-recharge-failed-charge-recovery.flow.json',
    h.mcp.url,
    {
      charge: {
        id: 123,
        status: 'error',
        customer: { email: 'audit@example.test' },
        line_items: [{ purchase_item_type: 'subscription', purchase_item_id: 456 }],
      },
    },
  );
  assert.equal(rcFlowRaw.ok, true, JSON.stringify(rcFlowRaw));
  assert.equal(h.state.klaviyoEvents.has('recharge-failed-charge:123'), true);
  assert.equal(h.state.resendEmails.length, 2);
  assert.equal(h.state.resendEmails[1]!.to[0], 'audit@example.test');

  // Astra 6.3 v5 P0-1 live E2E: status: "success" MUST stop with 0 Klaviyo/Resend calls
  const klaviyoBeforeSuccess = h.state.klaviyoEvents.size;
  const resendBeforeSuccess = h.state.resendEmails.length;
  const rcSuccessSkipped = await executeStandaloneFlowAgainstMcp(
    'shopify-recharge-failed-charge-recovery.flow.json',
    h.mcp.url,
    {
      charge: {
        id: 124,
        status: 'success',
        customer: { email: 'audit@example.test' },
        line_items: [{ purchase_item_type: 'subscription', purchase_item_id: 456 }],
      },
    },
  );
  assert.equal(rcSuccessSkipped.ok, true, JSON.stringify(rcSuccessSkipped));
  assert.equal(h.state.klaviyoEvents.size, klaviyoBeforeSuccess);
  assert.equal(h.state.resendEmails.length, resendBeforeSuccess);

  // Astra 6.3 v5 P0-1 live E2E: multiple distinct subscription line items MUST stop safely without guessing
  const rcMultiSub = await executeStandaloneFlowAgainstMcp(
    'shopify-recharge-failed-charge-recovery.flow.json',
    h.mcp.url,
    {
      charge: {
        id: 125,
        status: 'error',
        customer: { email: 'multi@example.test' },
        line_items: [
          { purchase_item_type: 'subscription', purchase_item_id: 456 },
          { purchase_item_type: 'subscription', purchase_item_id: 789 },
        ],
      },
    },
  );
  assert.equal(rcMultiSub.ok, false);
  assert.match(rcMultiSub.stoppedMessage ?? '', /multiple distinct subscription/i);
  assert.equal(h.state.klaviyoEvents.size, klaviyoBeforeSuccess);
  assert.equal(h.state.resendEmails.length, resendBeforeSuccess);
  assertWorkflowCoverage(8);
});

test('Workflow 9: Escalate refund or dispute exceptions (Stripe + Shopify + Slack) — positive, negative, duplicate, unavailable, recovery', async (t) => {
  beginWorkflowTracking(9);
  const h = await createLiveMerchantHarness();
  t.after(() => h.close());

  async function runDisputeEscalationWorkflow(
    baseUrl: string,
    disputeId: string,
    paymentIntentId: string,
    orderId: string,
    minAmountCents = 10_000,
  ) {
    const disputesRes = await callMcpTool(baseUrl, 'stripe_list_disputes', { limit: 25 });
    if (disputesRes.isError) return { ok: false as const, error: disputesRes.error! };
    const dispute = (disputesRes.output!.disputes as Array<{ dispute_id: string; amount_cents: number; reason: string }>)
      .find(d => d.dispute_id === disputeId);
    if (!dispute || dispute.amount_cents < minAmountCents) {
      return { ok: true as const, escalated: false };
    }

    const piRes = await callMcpTool(baseUrl, 'stripe_get_payment_intent', { payment_intent_id: paymentIntentId });
    if (piRes.isError) return { ok: false as const, error: piRes.error! };

    const orderRes = await callMcpTool(baseUrl, 'shopify_get_order', { order_id: orderId });
    if (orderRes.isError) return { ok: false as const, error: orderRes.error! };

    const tagRes = await callMcpTool(baseUrl, 'shopify_add_order_tag', {
      order_id: orderId,
      tag: 'stripe-dispute-open',
    });
    if (tagRes.isError) return { ok: false as const, error: tagRes.error! };

    const refundRes = await callMcpTool(
      baseUrl,
      'stripe_create_refund',
      {
        payment_intent_id: paymentIntentId,
        amount_cents: Math.min(2500, Number(piRes.output!.amount_cents)),
        reason: 'requested_by_customer',
      },
      { idempotencyKey: `dispute-refund:${disputeId}` },
    );
    if (refundRes.isError) return { ok: false as const, error: refundRes.error! };

    const slackRes = await callMcpTool(
      baseUrl,
      'slack_post_message',
      {
        channel: '#payments-disputes',
        text: `Escalated dispute ${disputeId} on order ${orderRes.output!.order_number} (refund ${refundRes.output!.refund_id}).`,
      },
      { idempotencyKey: `dispute-alert:${disputeId}` },
    );
    if (slackRes.isError) return { ok: false as const, error: slackRes.error! };

    return {
      ok: true as const,
      escalated: true,
      refundId: String(refundRes.output!.refund_id),
    };
  }

  // Positive branch: $250 dispute tags Shopify order, issues keyed Stripe refund, alerts Slack
  const pos = await runDisputeEscalationWorkflow(h.mcp.url, 'dp_9001', 'pi_9001', '9001');
  assert.deepEqual(pos, { ok: true, escalated: true, refundId: 're_live_1' });
  assert.deepEqual(h.state.orders.get('9001')!.tags, ['stripe-dispute-open']);
  assert.equal(h.state.stripeRefundCount, 1);
  assert.equal(h.state.slackMessages.length, 1);
  assert.match(h.state.slackMessages[0]!.text, /dp_9001.*#9001.*re_live_1/);

  // Negative branch: $25 dispute below threshold skips refund, Shopify tag, and Slack alert
  const neg = await runDisputeEscalationWorkflow(h.mcp.url, 'dp_9002', 'pi_9002', '5002');
  assert.deepEqual(neg, { ok: true, escalated: false });
  assert.equal(h.state.stripeRefundCount, 1);
  assert.equal(h.state.slackMessages.length, 1);
  assert.deepEqual(h.state.orders.get('5002')!.tags, []);

  // Duplicate delivery / idempotency: retry forwards Stripe Idempotency-Key and reuses Slack dedupe cache (no second refund or alert)
  const dup = await runDisputeEscalationWorkflow(h.mcp.url, 'dp_9001', 'pi_9001', '9001');
  assert.deepEqual(dup, { ok: true, escalated: true, refundId: 're_live_1' });
  assert.equal(h.state.stripeRefundCount, 1);
  assert.equal(h.state.slackMessages.length, 1);
  assert.equal(h.slack.requests.length, 1);

  // Unavailable provider: (a) missing Stripe key fails closed; (b) Stripe 503 fails closed
  const uncfg = await runDisputeEscalationWorkflow(h.mcpUnconfigured.url, 'dp_9001', 'pi_9001', '9001');
  assert.equal(uncfg.ok, false);
  assert.equal(uncfg.error.code, 'PROVIDER_UNCONFIGURED');
  assert.equal(uncfg.error.provider, 'stripe');

  h.outage.stripe = true;
  const down = await runDisputeEscalationWorkflow(h.mcp.url, 'dp_9001', 'pi_9001', '9001');
  assert.equal(down.ok, false);
  assert.equal(down.error.code, 'UPSTREAM_HTTP_ERROR');
  assert.equal(down.error.provider, 'stripe');
  assert.equal(down.error.status, 503);

  // Safe recovery: Stripe recovers and retry succeeds cleanly without duplicating refund
  h.outage.stripe = false;
  const recovered = await runDisputeEscalationWorkflow(h.mcp.url, 'dp_9001', 'pi_9001', '9001');
  assert.deepEqual(recovered, { ok: true, escalated: true, refundId: 're_live_1' });
  assert.equal(h.state.stripeRefundCount, 1);
  assertWorkflowCoverage(9);
});

test('Workflow 10: Process approved returns (Loop Returns + Shopify) — positive, negative, duplicate, unavailable, recovery', async (t) => {
  beginWorkflowTracking(10);
  const h = await createLiveMerchantHarness();
  t.after(() => h.close());

  async function runApprovedReturnWorkflow(baseUrl: string, returnId: string) {
    const retRes = await callMcpTool(baseUrl, 'loop_returns_get_return', { return_id: returnId });
    if (retRes.isError) return { ok: false as const, error: retRes.error! };
    const stateVal = String(retRes.output!.state);
    const orderId = String(retRes.output!.order_id);

    if (stateVal === 'closed') {
      return { ok: true as const, processed: false };
    }
    const orderRes = await callMcpTool(baseUrl, 'shopify_get_order', { order_id: orderId });
    if (orderRes.isError) return { ok: false as const, error: orderRes.error! };

    if (stateVal === 'flagged') {
      const approveRes = await callMcpTool(baseUrl, 'loop_returns_approve_return', {
        return_id: returnId,
        reason: 'Warehouse inspection verified',
      });
      if (approveRes.isError) return { ok: false as const, error: approveRes.error! };
      // Handle Loop's asynchronous queued acknowledgement (`approved: false, approval_requested: true, status: 'requested'`)
      // honestly instead of prematurely archiving the Shopify order before approval completes.
      if (approveRes.output!.approved !== true) {
        const queuedTagRes = await callMcpTool(baseUrl, 'shopify_add_order_tag', {
          order_id: orderId,
          tag: 'return-approval-requested',
        });
        if (queuedTagRes.isError) return { ok: false as const, error: queuedTagRes.error! };
        return {
          ok: true as const,
          processed: false,
          approvalRequested: approveRes.output!.approval_requested === true,
          status: String(approveRes.output!.status ?? 'requested'),
          orderId,
          archived: false,
        };
      }
    }

    const tagRes = await callMcpTool(baseUrl, 'shopify_add_order_tag', {
      order_id: orderId,
      tag: 'return-approved',
    });
    if (tagRes.isError) return { ok: false as const, error: tagRes.error! };

    const archiveRes = await callMcpTool(baseUrl, 'shopify_archive_order', {
      order_id: orderId,
    });
    if (archiveRes.isError) return { ok: false as const, error: archiveRes.error! };

    return { ok: true as const, processed: true, orderId, archived: archiveRes.output!.archived === true };
  }

  // Positive branch (synchronous approval completion): flagged return lr_1001 approves in Loop + tags & archives Shopify order 10001
  const pos = await runApprovedReturnWorkflow(h.mcp.url, 'lr_1001');
  assert.deepEqual(pos, { ok: true, processed: true, orderId: '10001', archived: true });
  assert.equal(h.state.loopReturns.get('lr_1001')!.state, 'approved');
  assert.deepEqual(h.state.orders.get('10001')!.tags, ['return-approved']);
  assert.ok(h.state.orders.get('10001')!.closedAt);
  assert.equal(h.loopReturns.requests.filter(r => r.method === 'POST').length, 1);

  // Async Loop acknowledgement (bare JSON `true`): returns approved: false, approval_requested: true, status: "requested"
  // -> tags return-approval-requested without prematurely tagging return-approved or archiving the Shopify order
  h.state.orders.set('10004', {
    id: 'gid://shopify/Order/10004',
    name: '#10004',
    email: 'async-return@merchant.test',
    amount: '149.00',
    currencyCode: 'USD',
    displayFulfillmentStatus: 'FULFILLED',
    displayFinancialStatus: 'PAID',
    tags: [],
    note: null,
    customerId: 'gid://shopify/Customer/8001',
    fulfillmentOrders: [],
    closedAt: null,
    createdAt: '2026-01-01T13:00:00Z',
  });
  h.state.loopReturns.set('lr_async_1004', {
    id: 'lr_async_1004',
    orderId: '10004',
    refundCents: 14900,
    state: 'flagged',
    notes: [],
    asyncApprove: true,
  });
  const asyncPos = await runApprovedReturnWorkflow(h.mcp.url, 'lr_async_1004');
  assert.deepEqual(asyncPos, {
    ok: true,
    processed: false,
    approvalRequested: true,
    status: 'requested',
    orderId: '10004',
    archived: false,
  });
  assert.deepEqual(h.state.orders.get('10004')!.tags, ['return-approval-requested']);
  assert.equal(h.state.orders.get('10004')!.closedAt, null);

  // Negative branch: already-closed return lr_1002 skips Loop approval and Shopify mutations
  const loopPostsBeforeNeg = h.loopReturns.requests.filter(r => r.method === 'POST').length;
  const neg = await runApprovedReturnWorkflow(h.mcp.url, 'lr_1002');
  assert.deepEqual(neg, { ok: true, processed: false });
  assert.equal(h.loopReturns.requests.filter(r => r.method === 'POST').length, loopPostsBeforeNeg);
  assert.deepEqual(h.state.orders.get('5002')!.tags, []);

  // Duplicate delivery / idempotency: retrying lr_1001 sees state='approved', does NOT re-POST Loop process, keeps Shopify order cleanly archived
  const dup = await runApprovedReturnWorkflow(h.mcp.url, 'lr_1001');
  assert.deepEqual(dup, { ok: true, processed: true, orderId: '10001', archived: true });
  assert.equal(h.loopReturns.requests.filter(r => r.method === 'POST').length, loopPostsBeforeNeg);
  assert.deepEqual(h.state.orders.get('10001')!.tags, ['return-approved']);

  // Unavailable provider: (a) missing Loop Returns key fails closed; (b) upstream Loop Returns 503 fails closed
  const uncfg = await runApprovedReturnWorkflow(h.mcpUnconfigured.url, 'lr_1001');
  assert.equal(uncfg.ok, false);
  assert.equal(uncfg.error.code, 'PROVIDER_UNCONFIGURED');
  assert.equal(uncfg.error.provider, 'loop_returns');

  h.state.loopReturns.set('lr_1003', { id: 'lr_1003', orderId: '5001', refundCents: 19900, state: 'flagged', notes: [] });
  h.outage.loop_returns = true;
  const down = await runApprovedReturnWorkflow(h.mcp.url, 'lr_1003');
  assert.equal(down.ok, false);
  assert.equal(down.error.code, 'UPSTREAM_HTTP_ERROR');
  assert.equal(down.error.provider, 'loop_returns');
  assert.equal(down.error.status, 503);
  assert.equal(h.state.loopReturns.get('lr_1003')!.state, 'flagged');

  // Safe recovery: Loop Returns recovers and retry completes approval + tag + archive cleanly
  h.outage.loop_returns = false;
  const recovered = await runApprovedReturnWorkflow(h.mcp.url, 'lr_1003');
  assert.deepEqual(recovered, { ok: true, processed: true, orderId: '5001', archived: true });
  assert.equal(h.state.loopReturns.get('lr_1003')!.state, 'approved');
  assert.deepEqual(h.state.orders.get('5001')!.tags, ['return-approved']);
  assert.ok(h.state.orders.get('5001')!.closedAt);

  // Workflow-driven E2E: execute real examples/standalone/shopify-loop-return-triage.flow.json
  // Positive: official native Loop envelope with customer_detail.email + provider_order_id 10001 -> tags Shopify order + opens Gorgias triage ticket
  const loopFlowDef = JSON.parse(STANDALONE_FLOW_JSON['shopify-loop-return-triage.flow.json']!) as FlowDefinitionSpec;
  assert.equal(loopFlowDef.trigger.provider, 'loop_returns');
  assert.deepEqual(loopFlowDef.trigger.eventTypes, ['return.created', 'return.updated']);
  const loopTriagePos = await executeStandaloneFlowAgainstMcp(
    'shopify-loop-return-triage.flow.json',
    h.mcp.url,
    {
      provider: 'loop_returns',
      eventType: 'return.created',
      deliveryId: 'del_e2e_wf10_lr_1001',
      verified: true,
      receivedAt: '2026-01-01T13:00:00.000Z',
      payload: {
        id: 'lr_1001',
        trigger: 'return.created',
        topic: 'return',
        customer: 'returner@merchant.test',
        customer_detail: { email: 'returner@merchant.test' },
        order_id: 3838173,
        provider_order_id: '10001',
      },
    },
  );
  assert.equal(loopTriagePos.ok, true, JSON.stringify(loopTriagePos));
  assert.ok(h.state.orders.get('10001')!.tags.includes('loop-return-triage'));
  assert.equal(h.state.gorgiasTickets.length, 1);

  // Astra 6.3 v5 P0-1 & P0-2 live E2E: official raw top-level Loop Returns payload with string customer + 64-bit numeric provider_order_id
  h.state.orders.set('9007199254740993', {
    id: 'gid://shopify/Order/9007199254740993',
    name: '#9007199254740993',
    email: 'audit@example.test',
    amount: '210.00',
    currencyCode: 'USD',
    displayFulfillmentStatus: 'FULFILLED',
    displayFinancialStatus: 'PAID',
    tags: [],
    note: null,
    customerId: 'gid://shopify/Customer/8001',
    fulfillmentOrders: [],
    closedAt: null,
    createdAt: '2026-01-01T13:10:00Z',
  });
  h.state.loopReturns.set('lr_big64', {
    id: 'lr_big64',
    orderId: '9007199254740993',
    loopOrderId: 3838179,
    rawProviderOrderId: '9007199254740993',
    refundCents: 21000,
    state: 'open',
    notes: [],
  });
  const loopTriageRaw = await executeStandaloneFlowAgainstMcp(
    'shopify-loop-return-triage.flow.json',
    h.mcp.url,
    {
      id: 'lr_big64',
      customer: 'audit@example.test',
    },
  );
  assert.equal(loopTriageRaw.ok, true, JSON.stringify(loopTriageRaw));
  assert.ok(h.state.orders.get('9007199254740993')!.tags.includes('loop-return-triage'));
  assert.equal(h.state.gorgiasTickets.length, 2);
  assert.equal(h.state.gorgiasTickets[1]!.customerEmail, 'audit@example.test');

  // Safety guard (Astra 6.3 v5 P0-2): lr_no_order has Loop internal order_id 3838175 but provider_order_id: null -> stops cleanly WITHOUT tagging Shopify or opening ticket
  const tagsBeforeNull = h.shopify.requests.filter(r => r.operation === 'TagsAdd').length;
  const loopTriageNull = await executeStandaloneFlowAgainstMcp(
    'shopify-loop-return-triage.flow.json',
    h.mcp.url,
    {
      deliveryId: 'del_e2e_wf10_lr_null',
      payload: { id: 'lr_no_order', customer: 'returner@merchant.test', order_id: 3838175 },
    },
  );
  assert.equal(loopTriageNull.ok, false);
  assert.match(loopTriageNull.stoppedMessage ?? '', /no linked Shopify provider_order_id/);
  assert.equal(h.shopify.requests.filter(r => r.operation === 'TagsAdd').length, tagsBeforeNull);
  assert.equal(h.state.gorgiasTickets.length, 2);
  assertWorkflowCoverage(10);
});

test('WORKFLOW_TESTED_TOOLS matches exact union of tools exercised across Workflows 1-10 and all 10 standalone .flow.json files executed live', () => {
  assert.equal(observedWorkflowTools.size, 10);
  const allObserved = [...new Set([...observedWorkflowTools.values()].flatMap(set => [...set]))].sort();
  assert.deepEqual(allObserved, [...WORKFLOW_TESTED_TOOLS].sort());

  const diskStandaloneFiles = readdirSync(STANDALONE_DIR)
    .filter(name => name.endsWith('.flow.json'))
    .sort();
  assert.equal(diskStandaloneFiles.length, 10);
  assert.deepEqual([...executedStandaloneFlows].sort(), diskStandaloneFiles);
});
