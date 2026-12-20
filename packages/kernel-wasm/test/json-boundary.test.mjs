import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { initKernel, KernelError, MAX_WASM_INPUT_BYTES, validateFlowWithSchemas } from "../src/index.ts";

const kernel = await initKernel();
const hasCode = code => error => error instanceof KernelError && error.code === code;
const tooLarge = hasCode("INPUT_TOO_LARGE");
const invalid = hasCode("INVALID_JSON");

test("the raw WASM ABI rejects oversized allocations and calls before reading memory", async () => {
  assert.equal(MAX_WASM_INPUT_BYTES, 16 * 1024 * 1024);
  const bytes = await readFile(new URL("../dist/flows_kernel.wasm", import.meta.url));
  const { instance: { exports: wasm } } = await WebAssembly.instantiate(bytes);
  const size = MAX_WASM_INPUT_BYTES + 1;
  assert.equal(wasm.alloc(size), 0);
  for (const [name, operation] of Object.entries(wasm)) {
    if (!name.endsWith("_json")) continue;
    const packed = operation(0, size);
    const ptr = Number(packed >> 32n);
    const length = Number(packed & 0xffffffffn);
    const response = JSON.parse(new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, ptr, length)));
    wasm.dealloc(ptr, length);
    assert.equal(response.error.code, "INPUT_TOO_LARGE", name);
  }
});

test("the byte limit includes UTF-8 encoding, escaping, keys, and the entire request", () => {
  const room = MAX_WASM_INPUT_BYTES - JSON.stringify({ expr: "true", context: "" }).length;
  assert.equal(kernel.evaluateExpr("true", "a".repeat(room)), true);
  assert.throws(() => kernel.evaluateExpr("true", "a".repeat(room + 1)), tooLarge);
  const half = MAX_WASM_INPUT_BYTES / 2;
  assert.throws(() => kernel.validateFlow("é".repeat(half)), tooLarge);
  assert.throws(() => kernel.canonicalJson("\n".repeat(half)), tooLarge);
  const repeated = "a".repeat(half);
  assert.throws(() => kernel.evaluateExpr("true", { [repeated]: repeated + "a" }), tooLarge);
});

test("node budget counts each visit, while cycles are distinct from shared references", () => {
  const shared = { ok: 1 };
  assert.equal(kernel.canonicalJson([shared, shared]), '[{"ok":1},{"ok":1}]');
  let graph = [];
  for (let i = 0; i < 60; i++) graph = [graph, graph];
  assert.throws(() => kernel.canonicalJson(graph), tooLarge);
  assert.throws(() => kernel.validateFlow(graph), tooLarge);
  const context = Array(99_997).fill(0);
  assert.equal(kernel.evaluateExpr("true", context), true);
  context.push(0);
  assert.throws(() => kernel.evaluateExpr("true", context), tooLarge);
  const cycle = {};
  cycle.loop = [cycle];
  assert.throws(() => kernel.canonicalJson(cycle), invalid);
  assert.throws(() => kernel.validateFlowWithSchemas({}, { cycle }), invalid);
});

test("canonical methods require plain objects and dense arrays of own enumerable data", () => {
  class Derived extends Array {}
  class Record {}
  let reads = 0;
  const getter = { get x() { reads++; return 1; } };
  for (const value of [
    new Date(), new Map(), new Set(), /abc/, new URL("https://example.org"), new Error(),
    new Uint8Array(1), new Derived(), new Record(), Object(1), Object("x"), Object(false),
    { [Symbol()]: 1 }, Object.assign([], { [Symbol()]: true }),
    getter, { set x(_) {} }, Object.defineProperty({}, "hidden", { value: true }),
    Object.defineProperty([1], "0", { enumerable: false }),
    Object.defineProperty([1], "0", { get() { reads++; return 1; } }),
    Array(1), Object.assign([1], { other: true }), Object.assign(Array(1), { "01": true }),
  ]) {
    assert.throws(() => kernel.canonicalJson({ value }), invalid);
    assert.throws(() => kernel.canonicalDigest("domain", value), invalid);
    assert.throws(() => kernel.toolDigest({ name: "test", inputSchema: value }), invalid);
  }
  assert.equal(reads, 0);
  const plain = Object.assign(Object.create(null), { a: Object.freeze([1]) });
  assert.equal(kernel.canonicalJson(plain), '{"a":[1]}');
});

test("general JSON admits finite numbers, preserves __proto__ and enforces depth and value types", () => {
  for (const value of [1e20, -0]) {
    assert.equal(kernel.evaluateExpr("trigger", { trigger: value }), value === 0 ? 0 : value);
    assert.equal(kernel.evaluateFilter({ op: "eq", path: "x", value }, { x: value }), true);
    assert.throws(() => kernel.canonicalJson(value), hasCode("INVALID_NUMBER"));
  }
  const payload = JSON.parse('{"__proto__":{"preserved":true}}');
  assert.deepEqual(kernel.evaluateExpr("trigger", { trigger: payload }), payload);
  assert.equal(kernel.canonicalJson(payload), JSON.stringify(payload));
  for (const value of [NaN, Infinity, -Infinity, undefined, () => 1, Symbol(), 3n, "\ud800"]) {
    assert.throws(() => kernel.evaluateExpr("true", [value]), KernelError);
    assert.throws(() => kernel.validateFlow({ value }), KernelError);
  }
  let nested = null;
  for (let i = 0; i < 126; i++) nested = [nested];
  assert.equal(kernel.evaluateExpr("true", nested), true);
  assert.throws(() => kernel.evaluateExpr("true", [nested]), invalid);
});

test("schema-aware validation exposes strict mode and rejects malformed requests", async () => {
  const flow = JSON.parse(await readFile(new URL("../../../examples/commerce-order-review.flow.json",
    import.meta.url), "utf8"));
  flow.ui = { amount: 1e20 };
  assert.deepEqual(await validateFlowWithSchemas(flow, {}), { valid: true, errors: [], warnings: [] });
  assert.deepEqual(
    await validateFlowWithSchemas(flow, {}, { strictTools: undefined }),
    { valid: true, errors: [], warnings: [] },
  );
  const strict = await validateFlowWithSchemas(flow, {}, { strictTools: true });
  assert.equal(strict.valid, false);
  assert.ok(strict.errors.some(issue => issue.code === "UNKNOWN_TOOL"));
  assert.deepEqual(kernel.validateFlowWithSchemas(flow, {}, { strictTools: true }), strict);
  await assert.rejects(validateFlowWithSchemas(flow, []), hasCode("INVALID_INPUT"));
  await assert.rejects(validateFlowWithSchemas(flow, {}, { strictTools: "yes" }), hasCode("INVALID_INPUT"));
});
