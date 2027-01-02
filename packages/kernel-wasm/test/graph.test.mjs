import assert from "node:assert/strict";
import { test } from "node:test";
import { initKernel } from "../src/index.ts";

const kernel = await initKernel();
const edge = (from, to, port = "out") => ({ from, to, port });

function validate(nodes, edges) {
  return kernel.validateFlow({
    schema: "archway.flows.definition.v1", title: "Review", slug: "review",
    tenant: { connectProfileSlug: "shop" }, trigger: { id: "start", type: "manual" },
    nodes, edges,
  });
}

test("step outputs require a successful path, including in inline loops", () => {
  const a = { id: "a", type: "noop" };
  const b = { id: "b", type: "noop" };
  const edges = [edge("start", "a"), edge("a", "b", "error"), edge("b", "items")];
  function errors($expr) {
    const body = [{ id: "inner", type: "transform", output: { $expr } }];
    const report = validate([a, b, { id: "items", type: "for_each", body }], edges);
    return report.errors.map(issue => issue.code);
  }
  assert.deepEqual(errors("steps.a.error.message"), []);
  assert.deepEqual(errors("steps.a.status"), []);
  assert.deepEqual(errors("steps.a.output"), ["ERROR_PORT_OUTPUT"]);
  assert.deepEqual(errors("coalesce(steps.a.output.x, null)"), ["ERROR_PORT_OUTPUT"]);
  assert.deepEqual(errors("steps.inner.error"), ["NOT_UPSTREAM"]);
  edges.push(edge("a", "items"));
  assert.deepEqual(errors("steps.a.output"), ["NON_DOMINATING_STEP_REF"]);
  assert.deepEqual(errors("coalesce(steps.b.output, coalesce(steps.a.output, null))"), []);
  assert.deepEqual(errors("coalesce(str(steps.b.output), null)"), ["NON_DOMINATING_STEP_REF"]);
  assert.deepEqual(errors("concat(coalesce(steps.b.output, ''), steps.b.output)"),
    ["NON_DOMINATING_STEP_REF"]);
});

test("forks require distinct targets, consistent ports and achievable quorum", () => {
  const join = { id: "join", type: "merge", mode: "n_of", n: 2 };
  const nodes = [{ id: "fork", type: "parallel" }, { id: "a", type: "noop" },
    { id: "b", type: "noop" }, join];
  const edges = [edge("start", "fork"), edge("fork", "a", "branch_a"),
    edge("fork", "b", "branch_b"), edge("a", "join"), edge("b", "join")];
  const errors = () => validate(nodes, edges).errors.map(issue => issue.code);
  for (const n of [1, 2, 0, 3]) {
    join.n = n;
    assert.deepEqual(errors(), n === 1 || n === 2 ? [] : ["INVALID_MERGE"]);
  }
  join.n = 2;
  edges[2].port = "out";
  assert.deepEqual(errors(), ["INVALID_PORT"]);
  edges[2].port = "branch_b";
  edges.push(edge("fork", "a", "branch_c"));
  assert.deepEqual(errors(), ["INVALID_BRANCH"]);
});

function stale(...nodes) {
  const edges = nodes.map(({ id }, i) => {
    const prev = nodes[i - 1];
    return edge(prev?.id ?? "start", id, prev?.type === "approval" ? "approved" : "out");
  });
  const report = validate(nodes, edges);
  assert.deepEqual(report.errors, []);
  return report.warnings.map(issue => {
    assert.equal(issue.code, "STALE_TRIGGER_AFTER_WAIT");
    return issue.nodeId;
  });
}

const wait = { id: "pause", type: "wait" };
const approval = { id: "review", type: "approval", ledgerAction: "org.action.review", target: "item:1", amountCents: { $expr: "trigger.properties.total_cents" } };
const branch = { id: "check", type: "branch", condition: { $expr: "trigger.properties.status" } };

test("approval checks incoming state and starts a new stale interval", () => {
  assert.deepEqual(stale(approval, branch), ["check"]);
  assert.deepEqual(stale(wait, approval, branch), ["review", "check"]);
  const lookup = {
    id: "lookup", type: "connect_tool", tool: "shopify_getOrder", sideEffects: "none",
    schemaHash: "sha256:" + "0".repeat(64), args: { orderId: { $expr: "trigger.properties.order_id" } },
  };
  assert.deepEqual(stale(approval, lookup, branch), []);
  lookup.args.total = { $expr: "trigger.properties.total_cents" };
  assert.deepEqual(stale(approval, lookup, branch), ["lookup"]);
  lookup.sideEffects = "idempotent";
  assert.deepEqual(stale(approval, lookup, branch), ["lookup", "check"]);
});

test("only explicit reads refresh trigger state", () => {
  const http = { id: "get", type: "http_request" };
  for (const action of [
    { id: "sub", type: "subflow" },
    { ...http, idempotencyKey: { $expr: "trigger.id" } },
    { ...http, method: "POST", sideEffects: "idempotent", idempotencyKey: { $expr: "trigger.id" } },
    { ...http, method: "OPTIONS" },
  ]) assert.deepEqual(stale(wait, action, branch), ["check"]);
  for (const props of [{ method: "GET" }, { method: "head" }, { method: "GET", sideEffects: "none" }]) {
    assert.deepEqual(stale(wait, { ...http, ...props }, branch), []);
  }
});

test("selectors ignore identifiers, labels and element-scoped paths", () => {
  const choice = {
    id: "choice", type: "switch", label: { $expr: "trigger.x" },
    cases: [{ port: "yes", when: { op: "any", path: "vars.rows",
      where: { op: "eq", path: "trigger.x", value: 0 } } }],
  };
  for (const $expr of ["trigger.eventName", "trigger.occurred_at", "trigger.identity.user_id",
    "trigger.properties.orderId", "trigger.idempotencyKey"]) {
    assert.deepEqual(stale(approval, { ...choice, selector: { $expr } }), []);
  }
  for (const $expr of ["trigger", "trigger.x", "trigger.properties.line_items"]) {
    assert.deepEqual(stale(approval, { ...choice, selector: { $expr } }), ["choice"]);
  }
});

const pin = fill => `sha256:${fill.repeat(64)}`;
const gate = {
  id: "gate", type: "approval", ledgerAction: "commerce.order.refund",
  governedTool: "orders.refund", governedSchemaHash: pin("a"),
  governedArgs: { orderId: { $expr: "trigger.order_id" }, amountCents: 500 },
  risk: "high", target: { $expr: "concat('order:', trigger.order_id)" },
  subject: { $expr: "trigger.user_id" }, expiresInSec: 3600,
  input: { orderId: { $expr: "trigger.order_id" } },
};
const bounded = {
  id: "triage", type: "agent_loop", instructions: "Refund the order.",
  allowedTools: ["tickets.lookup", "orders.refund"],
  maxTurns: 6, maxTokens: 8000, timeoutMs: 120000,
};
const warranted = $expr => ({
  ...bounded, mutationPolicy: "warrant_required", sideEffects: "non_idempotent",
  idempotencyKey: { $expr },
  warrants: { "orders.refund": { warrantRef: { $expr: "steps.gate.output.warrant" }, schemaHash: pin("a") } },
});
const perItemKey = "concat(steps.gate.output.warrant.actionId, ':', loop.index)";

test("warranted agent loops inside a for_each need a per-item idempotency key", () => {
  const gated = $expr => ({
    nodes: [gate, warranted($expr)], edges: [edge("gate", "triage", "approved")], entry: "gate",
  });
  const nest = body => ({
    nodes: [{ id: "lines", type: "for_each", items: { $expr: "loop.item.lines" }, maxItems: 5, body }],
    entry: "lines",
  });
  const host = body => validate(
    [{ id: "each", type: "for_each", items: { $expr: "trigger.tickets" }, maxItems: 5, body }],
    [edge("start", "each")],
  );
  const keyed = body => host(body).errors
    .filter(issue => issue.path.endsWith(".idempotencyKey"))
    .map(issue => [issue.code, issue.message]);

  assert.deepEqual(keyed(gated("trigger.event_id")), [["LOOP_INVARIANT_IDEMPOTENCY_KEY",
    "Warranted agent loop mutation inside a for_each loop must include per-item identity (such as concat(trigger.event_id, ':', loop.item.id) or concat(trigger.event_id, ':', loop.index)) in idempotencyKey."]]);
  const nestedMessage = ["NESTED_LOOP_IDEMPOTENCY_KEY",
    "Warranted agent loop mutation inside nested for_each loops must include a globally unique per-item field (such as concat(trigger.event_id, ':', loop.item.id)) because inner loop.index resets per outer iteration."];
  assert.deepEqual(keyed(nest(gated("trigger.event_id"))), [nestedMessage]);
  assert.deepEqual(keyed(nest(gated("concat(trigger.event_id, ':', loop.index)"))), [nestedMessage]);
  for (const body of [
    gated("concat(trigger.event_id, ':', loop.index)"),
    gated("concat(trigger.event_id, ':', loop.item.id)"),
    nest(gated("concat(trigger.event_id, ':', loop.item.id)")),
    [{ ...bounded, allowedTools: ["tickets.lookup", "orders.lookup"] }],
  ]) assert.deepEqual(host(body).errors, []);
});

const loopNode = { id: "each", type: "for_each", items: { $expr: "trigger.tickets" }, maxItems: 5 };

test("an approval before an edge-defined for_each cannot warrant a loop-body agent loop", () => {
  const beforeLoop = validate(
    [gate, loopNode, warranted(perItemKey)],
    [edge("start", "gate"), edge("gate", "each", "approved"), edge("each", "triage", "item")],
  );
  assert.deepEqual(
    beforeLoop.errors.filter(issue => issue.path.endsWith(".warrants")).map(issue => issue.code),
    ["INVALID_AGENT_LOOP"],
  );
  assert.equal(beforeLoop.valid, false);

  const insideLoop = validate(
    [loopNode, gate, warranted(perItemKey)],
    [edge("start", "each"), edge("each", "gate", "item"), edge("gate", "triage", "approved")],
  );
  assert.deepEqual(insideLoop.errors, []);
  assert.equal(insideLoop.valid, true);
});

test("a warranted tool mapping must match the approval governedTool and governedSchemaHash", () => {
  const governed = extra => validate(
    [{ ...gate, ...extra }, warranted("trigger.event_id")],
    [edge("start", "gate"), edge("gate", "triage", "approved")],
  );
  assert.deepEqual(governed({}).errors, []);
  for (const extra of [{ governedTool: "orders.cancel" }, { governedSchemaHash: pin("b") }]) {
    const report = governed(extra);
    assert.equal(report.valid, false, JSON.stringify(extra));
    assert.deepEqual(
      report.errors.filter(issue => issue.code === "INVALID_AGENT_LOOP").map(issue => issue.path),
      ["nodes[1].warrants"],
      JSON.stringify(extra),
    );
  }
});

const notify = { id: "notify", type: "http_request", method: "GET", url: "https://api.example.com/notify", sideEffects: "none" };
const loopBody = body => validate(
  [{ id: "each", type: "for_each", items: { $expr: "trigger.tickets" }, maxItems: 5, body }],
  [edge("start", "each")],
);
const scopeIssues = report => report.errors.filter(issue => issue.code === "INVALID_APPROVAL_SCOPE").map(issue => issue.path);

test("a legacy approval and http_request body stays valid while an approval beside an agent_loop is rejected", () => {
  assert.deepEqual(scopeIssues(loopBody([gate, notify])), []);
  assert.deepEqual(scopeIssues(loopBody({ nodes: [gate, notify], entry: "gate" })), []);
  assert.deepEqual(scopeIssues(loopBody([gate, warranted(perItemKey)])), ["nodes[0].body[0]"]);
  assert.deepEqual(
    scopeIssues(loopBody({ nodes: [gate, warranted(perItemKey)], entry: "gate" })),
    ["nodes[0].body.nodes[0]"],
  );
});

test("agent_loop tool output, temperature and unicode whitespace bounds reject in the kernel", () => {
  const verdict = changes => validate([{ ...bounded, ...changes }], [edge("start", "triage")]);
  for (const changes of [{ maxToolOutputBytes: 1 }, { maxToolOutputBytes: 524288 }, { temperature: 0 }, { temperature: 2 }]) {
    assert.equal(verdict(changes).valid, true, JSON.stringify(changes));
  }
  for (const changes of [
    { maxToolOutputBytes: 0 }, { maxToolOutputBytes: 524289 }, { maxToolOutputBytes: 1.5 },
    { temperature: -0.1 }, { temperature: 2.01 }, { temperature: "1" },
    { instructions: " " }, { instructions: "   " }, { stopCondition: " " },
  ]) {
    const report = verdict(changes);
    assert.equal(report.valid, false, JSON.stringify(changes));
    assert.ok(report.errors.some(issue => issue.code === "INVALID_AGENT_LOOP"), JSON.stringify(changes));
  }
});
