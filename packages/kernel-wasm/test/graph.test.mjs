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
const approval = { id: "review", type: "approval", amountCents: { $expr: "trigger.properties.total_cents" } };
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
