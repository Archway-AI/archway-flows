import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  KernelError,
  canonicalDigest,
  canonicalJson,
  evaluateExpr,
  evaluateFilter,
  initKernel,
  loadKernel,
  toolDigest,
  validateFlow,
  validateFlowWithSchemas,
} from "../src/index.ts";

async function fixture(path) {
  return JSON.parse(await readFile(new URL("../../../" + path, import.meta.url), "utf8"));
}

const { canonicalDigests } = await fixture("tests/conformance/action-ledger-vectors.json");
const orderFlow = await fixture("examples/commerce-order-review.flow.json");
const clean = { valid: true, errors: [], warnings: [] };
const kernel = await initKernel();

test("auto-load, synchronous calls, cached initialization and independent source types", async () => {
  assert.equal(await initKernel(), kernel);
  const wasm = [
    "../dist/flows_kernel.wasm",
    "../wasm/flows_kernel.wasm",
    "../../../target/wasm32-unknown-unknown/release/flows_kernel.wasm",
  ].map(path => new URL(path, import.meta.url)).find(existsSync);
  const bytes = await readFile(wasm);
  for (const source of [wasm, wasm.href, bytes, new Response(bytes)]) {
    const loaded = await loadKernel(source);
    assert.notEqual(loaded, kernel);
    assert.equal(loaded.canonicalJson("😀"), '"😀"');
  }
  await assert.rejects(loadKernel(new Response(null, { status: 404 })), KernelError);
});

test("ABI keeps working across memory growth and kernel errors", () => {
  const large = "café😀".repeat(80_000);
  for (let i = 0; i < 3; i++) {
    assert.equal(kernel.canonicalJson(large), JSON.stringify(large));
    assert.throws(() => kernel.evaluateExpr("unknown.path", {}), error =>
      error instanceof KernelError && !!error.code && !!error.message);
  }
  assert.equal(kernel.evaluateExpr("true", {}), true);
});

for (const vector of canonicalDigests) {
  test("Action Ledger canonical bytes and SHA-256 for " + vector.name, async () => {
    assert.equal(await canonicalJson(vector.input), vector.expectedCanonical);
    assert.equal(await canonicalDigest(vector.domain, vector.input), vector.expectedSha256);
  });
}

test("ECMAScript escaping, numeric notation and domain separation", async () => {
  const values = ["\n\r\t\b\f\u001f\\/\"😀café", 1.0, 1e-6, 3.25e-7, Number.MAX_SAFE_INTEGER,
    Number.MIN_VALUE, 333333333.3333333, -1.2345678901234567e-6];
  assert.equal(await canonicalJson(values), JSON.stringify(values));
  assert.equal(
    await canonicalDigest("café", values),
    createHash("sha256").update("café\0").update(JSON.stringify(values)).digest("hex"),
  );
});

test("canonical depth and value limits are enforced in WASM", () => {
  let nested = null;
  for (let i = 0; i < 64; i++) nested = [nested];
  assert.equal(kernel.canonicalJson(nested), JSON.stringify(nested));
  assert.throws(() => kernel.canonicalJson([nested]), KernelError);
  assert.throws(() => kernel.canonicalJson(Array(100_000).fill(0)), KernelError);
});

test("guard against lossy JSON encoding before calling WASM", async () => {
  for (const bad of ["\ud800", "bad\udfff", "\udfff\ud800", NaN, Infinity, -Infinity,
    -0, 2 ** 53, -(2 ** 53)]) {
    await assert.rejects(canonicalJson({ nested: [bad] }), KernelError);
    await assert.rejects(canonicalDigest("test", bad), KernelError);
    await assert.rejects(toolDigest({ name: "test", inputSchema: { default: bad } }), KernelError);
  }
  await assert.rejects(canonicalJson({ ["\ud800"]: 1 }), KernelError);
  await assert.rejects(canonicalDigest("\ud800", null), KernelError);
  await assert.rejects(canonicalJson({ nested: undefined }), KernelError);
  const cyclic = {};
  cyclic.loop = cyclic;
  await assert.rejects(canonicalJson(cyclic), KernelError);
});

test("connect-tool-digest/v1 pins only the selected fields, in UTF-16 order", async () => {
  const tool = {
    name: "orders_read",
    description: "café",
    inputSchema: { "\ue000": Number.MAX_SAFE_INTEGER, "😀": -Number.MAX_SAFE_INTEGER },
    outputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  };
  const canonical = JSON.stringify({
    annotations: tool.annotations,
    description: tool.description,
    inputSchema: { "😀": -Number.MAX_SAFE_INTEGER, "\ue000": Number.MAX_SAFE_INTEGER },
    name: tool.name,
    outputSchema: tool.outputSchema,
  });
  const expected = "sha256:" + createHash("sha256").update(canonical).digest("hex");
  assert.equal(await toolDigest(tool), expected);
  assert.equal(await toolDigest({ ...tool, version: 1.5, ignored: "extra" }), expected);
  for (const bad of [null, [], {}, { name: "" }, { name: 1 }, { name: "x", annotations: [1.5] }]) {
    await assert.rejects(toolDigest(bad), KernelError);
  }
});

function* expressions(value) {
  if (!value || typeof value !== "object") return;
  if ("$expr" in value) yield value.$expr;
  for (const child of Object.values(value)) yield* expressions(child);
}

test("commerce order review validates and evaluates all expressions and filters", async () => {
  assert.deepEqual(await validateFlow(orderFlow), clean);
  const trigger = {
    event_id: "ev1",
    identity: { user_id: "user1" },
    properties: {
      total_cents: 50_000,
      order_id: "123",
      currency: "USD",
      is_first_order: false,
      line_items: [{ tags: [] }, { tags: ["pre-order", "vip"] }],
    },
  };
  const ctx = {
    trigger,
    steps: {
      fetch_order_context: { output: { summary: "ready" } },
      approve_hold: { output: { decision: "rejected", warrant: { actionId: "act1" } } },
    },
  };
  const expected = {
    "trigger.event_id": "ev1",
    "trigger.properties.order_id": "123",
    "concat('order:', trigger.properties.order_id)": "order:123",
    "trigger.identity.user_id": "user1",
    "trigger.properties.total_cents": 50_000,
    "trigger.properties.currency": "USD",
    "steps.fetch_order_context.output": { summary: "ready" },
    "steps.approve_hold.output.warrant": { actionId: "act1" },
    "steps.approve_hold.output.warrant.actionId": "act1",
    "concat('Approved manual hold for order ', trigger.properties.order_id)":
      "Approved manual hold for order 123",
    "concat('declined:', trigger.event_id)": "declined:ev1",
    "concat('Order review not approved (', steps.approve_hold.output.decision, '): ', trigger.properties.order_id)":
      "Order review not approved (rejected): 123",
  };
  const found = [...expressions(orderFlow)];
  assert.deepEqual(new Set(found), new Set(Object.keys(expected)));
  for (const expr of found) assert.deepEqual(await evaluateExpr(expr, ctx), expected[expr], expr);

  const triggerFilter = orderFlow.trigger.filter;
  const branch = orderFlow.nodes[0].condition;
  assert.equal(await evaluateFilter(triggerFilter, trigger), true);
  assert.equal(await evaluateFilter(branch, ctx), true);
  trigger.properties.total_cents--;
  trigger.properties.line_items[1].tags = ["not-pre-order"];
  assert.equal(await evaluateFilter(triggerFilter, trigger), false);
  assert.equal(await evaluateFilter(branch, ctx), false);
  trigger.properties.risk_level = "high";
  trigger.properties.is_first_order = true;
  assert.equal(await evaluateFilter(triggerFilter, trigger), true);
  assert.equal(await evaluateFilter(branch, ctx), true);
});

const positive = { op: "gt", path: "x", value: 0 };

test("scalar filters, comparisons, booleans and string matching", () => {
  const ctx = { x: 2, empty: null, text: "Blue Sky", tags: ["Blue", "Sky"] };
  const cases = [
    [{ op: "eq", path: "missing", value: null }, true],
    [{ op: "neq", path: "empty", value: null }, false],
    [{ op: "eq", path: "x", value: "2" }, false],
    [{ op: "in", path: "x", values: [1, 2, 3] }, true],
    [{ op: "not_in", path: "x", values: [2] }, false],
    [positive, true],
    [{ op: "gte", path: "x", value: 2 }, true],
    [{ op: "lt", path: "x", value: 2 }, false],
    [{ op: "lte", path: "x", value: 2 }, true],
    [{ op: "exists", path: "x", value: true }, true],
    [{ op: "exists", path: "empty", value: false }, true],
    [{ op: "exists", path: "missing", value: true }, false],
    [{ op: "starts_with", path: "text", value: "blue", caseInsensitive: true }, true],
    [{ op: "ends_with", path: "text", value: "Sky" }, true],
    [{ op: "contains", path: "text", value: "ue s", caseInsensitive: true }, true],
    [{ op: "contains", path: "tags", value: "BLUE", caseInsensitive: true }, true],
    [{ op: "contains", path: "tags", value: "Blue" }, true],
    [{ op: "contains", path: "tags", value: "Blu" }, false],
    [{ op: "not", child: positive }, false],
    [{ op: "or", children: [positive, { op: "not", child: positive }] }, true],
    [{ op: "and", children: [positive, { op: "not", child: positive }] }, false],
  ];
  for (const [filter, expected] of cases) {
    assert.equal(kernel.evaluateFilter(filter, ctx), expected, JSON.stringify(filter));
  }
});

test("array quantifiers fail closed on missing and non-array inputs, support nested scopes", () => {
  const where = { op: "any", path: "rows", where: positive };
  const match = { rows: [{ x: -1 }, { x: 2 }] };
  const miss = { rows: [{ x: -1 }] };
  for (const [op, empty, both, mixed] of [
    ["any", false, true, true],
    ["all", true, true, false],
    ["none", true, false, false],
  ]) {
    const filter = { op, path: "items", where };
    for (const ctx of [{}, { items: null }, { items: {} }]) {
      assert.equal(kernel.evaluateFilter(filter, ctx), false);
    }
    assert.equal(kernel.evaluateFilter(filter, { items: [] }), empty);
    assert.equal(kernel.evaluateFilter(filter, { items: [match, match] }), both);
    assert.equal(kernel.evaluateFilter(filter, { items: [match, miss] }), mixed);
  }
});

let deep = positive;
for (let i = 0; i < 11; i++) deep = { op: "any", path: "items", where: deep };

test("invalid filter shape, blocked path segments, depth and node budgets", () => {
  const children = Array(32).fill(positive);
  for (const bad of [
    deep,
    { op: "or", children: [{ op: "and", children }, { op: "or", children }] },
    { op: "and", children: [] },
    { op: "in", path: "x", values: [] },
    { op: "contains", path: "x", value: "a".repeat(257) },
    ...["__proto__.x", "a.constructor", "prototype", "a..b", "2bad", "x.".repeat(8) + "x"]
      .map(path => ({ ...positive, path })),
  ]) {
    assert.throws(() => kernel.evaluateFilter(bad, {}), KernelError);
  }
});

test("bounded expression built-ins, missing values and scope restrictions", () => {
  const ctx = { trigger: { a: null }, loop: { item: "A", index: 3 }, vars: { tags: [1, 2] } };
  for (const [expr, expected] of [
    ["concat(loop.item, '-', loop.index, null, false)", "A-3false"],
    ["coalesce(trigger.a, vars.missing, 'ok')", "ok"],
    ["len(vars.tags)", 2],
    ["len('😀')", 1],
    ["lower('HeLLo')", "hello"],
    ['upper("hello")', "HELLO"],
    ["str(true)", "true"],
    ["int('-42')", -42],
    ["int(true)", 1],
    ["steps.fetch.output.missing", null],
    ["trigger.a.missing", null],
  ]) assert.deepEqual(kernel.evaluateExpr(expr, ctx), expected, expr);
  for (const bad of ["unknown.path", "steps", "loop.other", "vars.__proto__", "trigger.constructor",
    "len(null)", "int(2.5)", "concat()", "now()", "str(".repeat(33) + "1" + ")".repeat(33)]) {
    assert.throws(() => kernel.evaluateExpr(bad, ctx), KernelError, bad);
  }
});

function edge(from, to, port = "out") {
  return { from, port, to };
}

function flow(...nodes) {
  return {
    schema: "archway.flows.definition.v1",
    slug: "review",
    title: "Review",
    tenant: { connectProfileSlug: "primary" },
    trigger: { id: "start", type: "manual" },
    nodes,
    edges: nodes.map(({ id }, i) => edge(nodes[i - 1]?.id ?? "start", id)),
  };
}

function invalid(definition) {
  const report = kernel.validateFlow(definition);
  assert.equal(report.valid, false);
  assert.ok(report.errors.length > 0);
  for (const issue of report.errors) {
    assert.equal(issue.severity, "error");
    assert.ok(issue.code && issue.message && typeof issue.path === "string");
  }
}

test("validator rejects bad envelopes, duplicate IDs, bad endpoints, ports, cycles and unreachable nodes", () => {
  const a = { id: "a", type: "noop" };
  const b = { id: "b", type: "noop" };
  assert.deepEqual(kernel.validateFlow(flow(a, b)), clean);
  invalid({ ...flow(a), slug: "Bad!" });
  invalid(flow(a, a));
  invalid(flow({ ...a, id: "start" }));
  invalid({ ...flow(a), edges: [edge("start", "a", "invalid")] });
  invalid({ ...flow(a), edges: [edge("start", "a"), edge("a", "missing")] });
  invalid({ ...flow(a, b), edges: [edge("start", "a"), edge("a", "b"), edge("b", "a")] });
  invalid({ ...flow(a, b), edges: [edge("start", "a")] });
});

test("validator checks expression ancestry, loop scope, filter bounds, idempotency and schema pins", () => {
  for (const change of [
    def => { def.trigger.idempotencyKey.$expr = "steps.fetch_order_context.output"; },
    def => { def.nodes[1].args.orderId.$expr = "steps.approve_hold.output"; },
    def => { def.nodes[1].args.orderId.$expr = "loop.item"; },
    def => { def.trigger.filter = deep; },
    def => { def.nodes[0].condition = deep; },
    def => { delete def.nodes[3].idempotencyKey; },
    def => { def.nodes[3].idempotencyKey = ""; },
    def => { def.nodes[3].idempotencyKey = ["steps.missing"]; },
    def => { def.nodes[1].schemaHash = "sha256:" + "A".repeat(64); },
    def => { delete def.nodes[1].schemaHash; },
  ]) {
    const def = structuredClone(orderFlow);
    change(def);
    invalid(def);
  }
});

test("validator requires converging parallel branches and a configured merge", () => {
  const fork = { id: "fork", type: "parallel" };
  const a = { id: "a", type: "noop" };
  const b = { id: "b", type: "noop" };
  const join = { id: "join", type: "merge", mode: "wait_all_reachable" };
  const def = flow(fork, a, b, join);
  def.edges = [
    edge("start", "fork"),
    edge("fork", "a", "branch_a"),
    edge("fork", "b", "branch_b"),
    edge("a", "join"),
    edge("b", "join"),
  ];
  assert.deepEqual(kernel.validateFlow(def), clean);
  invalid({ ...def, nodes: [fork, a, b], edges: def.edges.slice(0, 3) });
  invalid({ ...def, edges: def.edges.slice(0, 4) });
  for (const mode of ["n_of", "join_by_key", "invalid"]) {
    invalid({ ...def, nodes: [fork, a, b, { ...join, mode }] });
  }
});

test("validator bounds agents and restricts CLI queue and risk", () => {
  const agent = {
    id: "summarize", type: "agent", instructions: "Summarize the input.", maxSteps: 2, allowedTools: ["read"],
    timeoutMs: 100, outputSchema: { type: "object" },
  };
  const cli = { id: "run", type: "cli", risk: "high", runnerQueue: "flows-runner-acme",
    idempotencyKey: { $expr: "trigger.event_id" } };
  assert.deepEqual(kernel.validateFlow(flow(agent, cli)), clean);
  for (const patch of [{ maxSteps: 0 }, { allowedTools: [""] }, { timeoutMs: 0 }, { outputSchema: {} }]) {
    invalid(flow({ ...agent, ...patch }));
  }
  invalid(flow({ ...cli, risk: "low" }));
  invalid(flow({ ...cli, runnerQueue: "flows-worker" }));
});

test("validator rejects secrets in keys and values, accepts portable references", () => {
  const def = flow({ id: "a", type: "noop" });
  const text = "sk_test_" + "z".repeat(24);
  invalid({ ...def, ui: { [text]: "x" } });
  invalid({ ...def, pinData: { args: [{ text }] } });
  assert.deepEqual(kernel.validateFlow({
    ...def, pinData: { credential: { $secretRef: "connect:primary/orders" } },
  }), clean);
});

test("wait before a trigger condition warns only on paths without a refresh", () => {
  const wait = { id: "pause", type: "wait", durationMs: 10 };
  const branch = orderFlow.nodes[0];
  const refresh = orderFlow.nodes[1];
  const stale = kernel.validateFlow(flow(wait, branch));
  assert.equal(stale.valid, true);
  assert.deepEqual(stale.errors, []);
  assert.equal(stale.warnings.length, 1);
  assert.equal(stale.warnings[0].severity, "warning");
  assert.equal(stale.warnings[0].code, "STALE_TRIGGER_AFTER_WAIT");
  assert.equal(stale.warnings[0].nodeId, branch.id);
  const fresh = flow(wait, refresh, branch);
  assert.deepEqual(kernel.validateFlow(fresh), clean);
  fresh.edges.push(edge(wait.id, branch.id));
  assert.equal(kernel.validateFlow(fresh).warnings[0]?.code, "STALE_TRIGGER_AFTER_WAIT");
});

test("raw JSON preserves distinct integers across all numeric filter operations", async () => {
  const bytes = await readFile(new URL("../dist/flows_kernel.wasm", import.meta.url));
  const { instance: { exports: wasm } } = await WebAssembly.instantiate(bytes);
  function compare(op, actual, expected) {
    const operand = op.endsWith("in") ? `"values":[${expected}]` : `"value":${expected}`;
    const input = Buffer.from(`{"filter":{"op":"${op}","path":"x",${operand}},"context":{"x":${actual}}}`);
    const ptr = wasm.alloc(input.length);
    new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
    const packed = wasm.eval_filter_json(ptr, input.length);
    const out = Number(packed >> 32n);
    const len = Number(packed & 0xffffffffn);
    const result = Buffer.from(wasm.memory.buffer, out, len).toString();
    wasm.dealloc(out, len);
    wasm.dealloc(ptr, input.length);
    return JSON.parse(result);
  }
  for (const [a, b] of [
    ["9007199254740993", "9007199254740992"],
    ["9007199254740993", "9007199254740992.0"],
    ["18446744073709551616.0", "18446744073709551615"],
    ["-1", "-1.25"],
  ]) {
    for (const [op, value] of Object.entries({
      eq: false, neq: true, gt: true, gte: true, lt: false, lte: false, in: false, not_in: true,
    })) {
      assert.deepEqual(compare(op, a, b), { ok: true, value }, op);
    }
  }
  assert.deepEqual(compare("eq", "1.0", "1"), { ok: true, value: true });
});

test("expressions format scalar numbers and structured JSON consistently", () => {
  const precise = 9.054794520547945;
  assert.equal(kernel.evaluateExpr("trigger", { trigger: precise }), precise);
  assert.equal(kernel.canonicalJson(precise), JSON.stringify(precise));
  for (const [literal, expected] of [
    ["1e-6", "0.000001"], ["-0.0", "0"], ["3.0", "3"], ["1e20", "100000000000000000000"],
    ["1e21", "1e+21"], ["18446744073709551615", "18446744073709551615"],
  ]) {
    assert.equal(kernel.evaluateExpr(`str(${literal})`, {}), expected);
  }
  let nested = null;
  for (let i = 0; i < 65; i++) nested = [nested];
  for (const source of ["str(trigger)", "concat(trigger)"]) {
    const trigger = [{ "\ue000": 3, "😀": 1e-6 }];
    assert.equal(kernel.evaluateExpr(source, { trigger }), '[{"😀":0.000001,"\ue000":3}]');
    assert.throws(() => kernel.evaluateExpr(source, { trigger: nested }), { code: "EXPR_ERROR" });
  }
  assert.throws(() => kernel.evaluateExpr("concat(trigger, trigger)", {
    trigger: ["x".repeat(8 * 1024 * 1024)],
  }), { code: "EXPR_ERROR" });
});

test("writes require explicit Connect effects and a runtime-dependent key", () => {
  const tool = { id: "read", type: "connect_tool", tool: "read", schemaHash: "sha256:" + "a".repeat(64) };
  const http = { id: "call", type: "http_request" };
  const cli = { id: "run", type: "cli", risk: "high", runnerQueue: "flows-runner-acme" };
  function rejects(node, code) {
    const report = kernel.validateFlow(flow(node));
    assert.ok(report.errors.some(issue => issue.code === code), JSON.stringify(report));
  }
  rejects(tool, "MISSING_SIDE_EFFECTS");
  for (const node of [cli, http, { ...http, method: "post" }, { ...tool, sideEffects: "non_idempotent" },
    { ...http, method: "GET", sideEffects: "non_idempotent" }]) {
    rejects(node, "MISSING_IDEMPOTENCY_KEY");
    for (const key of ["order", ...["x", "'x'", "concat(a,b)", "concat('a','b')", "vars.k"].map($expr => ({ $expr }))]) {
      rejects({ ...node, idempotencyKey: key }, "INVALID_IDEMPOTENCY_KEY");
    }
    const keyed = $expr => ({ ...node, idempotencyKey: { $expr } });
    assert.deepEqual(kernel.validateFlow(flow(keyed("trigger.event_id"))), clean);
    assert.deepEqual(kernel.validateFlow(flow({ id: "a", type: "noop" }, keyed("steps.a.output.id"))), clean);
    if (node.type === "http_request") {
      rejects({ id: "items", type: "for_each", body: [keyed("loop.index")] }, "INVALID_IDEMPOTENCY_KEY");
    }
    assert.deepEqual(kernel.validateFlow(flow({ id: "items", type: "for_each", body: [keyed("concat('key:', loop.index)")] })), clean);
  }
  for (const method of ["get", "HeAd", "OPTIONS"]) {
    assert.deepEqual(kernel.validateFlow(flow({ ...http, method })), clean);
  }
});

test("Connect descriptors pin name and digest, including in inline bodies", async () => {
  const descriptor = {
    name: "read",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  const lookup = {
    id: "lookup", type: "connect_tool", sideEffects: "none", tool: "read",
    schemaHash: kernel.toolDigest(descriptor),
  };
  const definition = flow({ id: "items", type: "for_each", body: [lookup] });
  const check = entry => validateFlowWithSchemas(definition, { read: entry }, { strictTools: true });
  assert.deepEqual(await check(descriptor), clean);
  assert.deepEqual(await check(descriptor.inputSchema), clean);
  const unannotated = { name: "read", inputSchema: { type: "object" } };
  const unannotatedDef = flow({
    id: "items", type: "for_each",
    body: [{ ...lookup, schemaHash: kernel.toolDigest(unannotated) }],
  });
  assert.equal(
    (await validateFlowWithSchemas(unannotatedDef, { read: unannotated }, { strictTools: true })).errors[0].code,
    "INVALID_SIDE_EFFECTS",
  );
  const destructive = {
    name: "read",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true },
  };
  const idempDef = flow({
    id: "items", type: "for_each",
    body: [{ ...lookup, sideEffects: "idempotent", schemaHash: kernel.toolDigest(destructive) }],
  });
  assert.equal(
    (await validateFlowWithSchemas(idempDef, { read: destructive }, { strictTools: true })).errors[0].code,
    "INVALID_SIDE_EFFECTS",
  );
  for (const bad of [{ ...descriptor, description: "edited" }, { ...descriptor, annotations: [1.5] }]) {
    assert.equal((await check(bad)).errors[0].code, "SCHEMA_HASH_MISMATCH");
  }
  const other = { ...descriptor, name: "other" };
  lookup.schemaHash = kernel.toolDigest(other);
  assert.equal((await check(other)).errors[0].code, "SCHEMA_HASH_MISMATCH");
});

test("schema checks recurse through arrays, declared properties and additional properties", () => {
  const schema = {
    type: "object", required: ["items"], additionalProperties: false,
    properties: {
      items: { type: "array", items: {
        type: "object", required: ["qty", "sku"], additionalProperties: { type: "string" },
        properties: {
          qty: { type: "integer" }, sku: { type: "string", enum: ["A", "B"] }, price: { type: "number" },
          flag: { type: ["boolean", "null"] }, kind: { const: "order" }, disabled: false, any: true,
        },
      } },
    },
  };
  function check(args, inputSchema = schema) {
    const definition = flow({
      id: "lookup", type: "connect_tool", tool: "read", sideEffects: "none",
      schemaHash: "sha256:" + "a".repeat(64), args,
    });
    return kernel.validateFlowWithSchemas(definition, { read: inputSchema });
  }
  const item = { qty: 2, sku: "A", price: 1.5, flag: null, kind: "order", extra: "yes", any: [1] };
  assert.deepEqual(check({ items: [item] }), clean);
  for (const leaf of [{ $expr: "trigger.x" }, { $secretRef: "vault:store/key" }]) {
    assert.deepEqual(check(leaf), clean);
    assert.deepEqual(check({ items: [leaf, { qty: leaf, sku: leaf }] }), clean);
    assert.equal(check({ items: [leaf, { qty: 1.5, sku: leaf }] }).errors[0].code, "INVALID_ARGUMENTS");
    assert.equal(check({ items: [], extra: leaf }).errors[0].code, "INVALID_ARGUMENTS");
  }
  for (const patch of [{ qty: 1.5 }, { qty: "1" }, { qty: true }, { sku: "C" }, { kind: "wrong" },
    { price: false }, { flag: 1 }, { extra: 1 }, { disabled: null }]) {
    assert.equal(check({ items: [{ ...item, ...patch }] }).errors[0].code, "INVALID_ARGUMENTS");
  }
  for (const args of [null, {}, [], { items: {} }, { items: [{ qty: 1 }] }]) {
    assert.equal(check(args).errors[0].code, "INVALID_ARGUMENTS");
  }
  let nested = { type: "integer" };
  let value = 1;
  for (let i = 0; i < 64; i++) {
    nested = { items: nested };
    value = [value];
  }
  assert.deepEqual(check(value, nested), clean);
  assert.equal(check([value], { items: nested }).errors[0].code, "INVALID_ARGUMENTS");
});

test("only a single string $expr bypasses filter preflight", () => {
  for (const $expr of [1, "trigger.x"]) {
    const condition = { $expr, op: "not", child: deep };
    for (const node of [
      { id: "a", type: "branch", condition },
      { id: "a", type: "switch", cases: [{ port: "match", when: condition }] },
    ]) {
      assert.equal(kernel.validateFlow(flow(node)).errors[0].code, "INVALID_FILTER");
    }
  }
  assert.deepEqual(kernel.validateFlow(flow({ id: "a", type: "branch", condition: { $expr: "trigger.x" } })), clean);
});

test("commerce expression helpers evaluate deterministically across the wasm boundary", () => {
  const ctx = {
    trigger: {
      raw: "  vip, wholesale , rush  ",
      price: "19.99",
      obj: { ok: true, n: 1 },
      items: [{ sku: "A-1", price: "19.99" }, { sku: "B-2", price: "0.01" }],
    },
  };
  assert.equal(kernel.evaluateExpr("trim(trigger.raw)", ctx), "vip, wholesale , rush");
  assert.equal(kernel.evaluateExpr("join(split('a,b,c', ','), '|')", ctx), "a|b|c");
  assert.equal(kernel.evaluateExpr("replace('SKU-100-old', 'old', 'new')", ctx), "SKU-100-new");
  assert.equal(kernel.evaluateExpr("slice('shopify', 0, 4)", ctx), "shop");
  assert.equal(kernel.evaluateExpr("contains('vip-order', 'vip')", ctx), true);
  assert.equal(kernel.evaluateExpr("starts_with('vip-order', 'vip')", ctx), true);
  assert.equal(kernel.evaluateExpr("ends_with('vip-order', 'order')", ctx), true);
  assert.deepEqual(kernel.evaluateExpr("at(trigger.items, -1)", ctx), { sku: "B-2", price: "0.01" });
  assert.equal(kernel.evaluateExpr("add(0.1, 0.2)", ctx), 0.3);
  assert.equal(kernel.evaluateExpr("sub(10, 0.01)", ctx), 9.99);
  assert.equal(kernel.evaluateExpr("mul(19.99, 3)", ctx), 59.97);
  assert.equal(kernel.evaluateExpr("round(div(10, 3), 2)", ctx), 3.33);
  assert.equal(kernel.evaluateExpr("parse_float(trigger.price)", ctx), 19.99);
  assert.equal(kernel.evaluateExpr("json_stringify(trigger.obj)", ctx), '{"n":1,"ok":true}');
});

test("loop_returns and recharge webhook providers validate via wasm and schema while bogus providers fail", async () => {
  const schema = await fixture("schemas/flow-definition.v1.schema.json");
  const schemaProviders = schema.$defs.trigger.properties.provider.enum;
  assert.ok(schemaProviders.includes("loop_returns"));
  assert.ok(schemaProviders.includes("recharge"));

  for (const [provider, eventType] of [
    ["loop_returns", "return.created"],
    ["recharge", "charge/failed"],
  ]) {
    const def = {
      ...flow({ id: "done", type: "noop" }),
      trigger: { id: "start", type: "webhook", provider, eventTypes: [eventType] },
    };
    assert.deepEqual(kernel.validateFlow(def), clean, `${provider} should validate cleanly in wasm`);
  }

  for (const bogus of ["bogus_provider", "loop-returns", 123, null]) {
    const def = {
      ...flow({ id: "done", type: "noop" }),
      trigger: { id: "start", type: "webhook", provider: bogus },
    };
    const report = kernel.validateFlow(def);
    assert.equal(report.valid, false, `bogus provider ${JSON.stringify(bogus)} should fail`);
    assert.ok(
      report.errors.some(err => err.code === "INVALID_WEBHOOK_TRIGGER" && err.path === "trigger.provider"),
      `expected INVALID_WEBHOOK_TRIGGER at trigger.provider for ${JSON.stringify(bogus)}: ${JSON.stringify(report.errors)}`,
    );
  }
});
