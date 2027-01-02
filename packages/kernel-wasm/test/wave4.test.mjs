import assert from "node:assert/strict";
import test from "node:test";
import { initKernel } from "../src/index.ts";

const kernel = await initKernel();

function flow(trigger, node) {
  return {
    schema: "archway.flows.definition.v1",
    slug: "wave-four",
    title: "Wave four",
    tenant: { connectProfileSlug: "shop" },
    trigger,
    nodes: [node],
    edges: [{ from: "start", to: node.id, port: "out" }],
  };
}

const manual = { type: "manual", id: "start" };
const noop = { id: "a", type: "noop" };
const blob = { $blob: { sha256: "a".repeat(64), contentType: "text/csv", bytes: 10, filename: "a.csv" } };
const llm = { provider: "openai", model: "gpt-5", credentialRef: "connect:shop/openai_key" };

function codes(definition) {
  return kernel.validateFlow(definition).errors.map(error => error.code);
}

test("reentry policy, run mode and email trigger cross the wasm boundary", () => {
  assert.equal(kernel.validateFlow(flow({ ...manual, reentryPolicy: { kind: "cooldown", seconds: 3600 } }, noop)).valid, true);
  assert.deepEqual(codes(flow({ ...manual, reentryPolicy: { kind: "cooldown", seconds: 30 } }, noop)), ["INVALID_REENTRY_POLICY"]);
  assert.equal(kernel.validateFlow(flow(manual, { ...noop, runMode: "draft" })).valid, true);
  assert.deepEqual(codes(flow(manual, { ...noop, runMode: "sleep" })), ["INVALID_RUN_MODE"]);
  assert.equal(kernel.validateFlow(flow({ type: "email", id: "start", fromAllowlist: ["@vendor.example"], maxAttachmentBytes: 1024 }, noop)).valid, true);
  assert.deepEqual(codes(flow({ type: "email", id: "start", maxAttachmentBytes: 0 }, noop)), ["INVALID_EMAIL_TRIGGER"]);
});

test("file_transform validates blob references and operation inputs", () => {
  const node = { id: "a", type: "file_transform", operation: "csv_parse", source: blob };
  assert.equal(kernel.validateFlow(flow(manual, node)).valid, true);
  assert.deepEqual(codes(flow(manual, { ...node, source: { $blob: { ...blob.$blob, bytes: 52_428_801 } } })), ["INVALID_FILE_TRANSFORM"]);
  const { source: _source, ...fetch } = node;
  assert.deepEqual(codes(flow(manual, { ...fetch, operation: "blob_fetch", url: "http://files.example.com/a" })), ["INVALID_FILE_TRANSFORM"]);
});

test("llm configuration is optional, bounded and credential-free", () => {
  const agent = { id: "a", type: "agent", instructions: "Run agent.", allowedTools: ["t"], maxSteps: 2, timeoutMs: 1000, outputSchema: { type: "object" } };
  assert.equal(kernel.validateFlow(flow(manual, agent)).valid, true);
  assert.equal(kernel.validateFlow(flow(manual, { ...agent, llm })).valid, true);
  assert.deepEqual(codes(flow(manual, { ...agent, llm: { ...llm, maxCostUsd: 51 } })), ["INVALID_LLM_CONFIG"]);
  assert.deepEqual(codes(flow(manual, { ...agent, llm: { ...llm, credentialRef: ["sk", "proj-abcdefghijklmnopqrstuvwxyz0123456789"].join("-") } })), ["RAW_SECRET"]);
});

test("credential refs, urls and nested blobs follow the hardened wave 4 rules", () => {
  const agent = { id: "a", type: "agent", instructions: "Run agent.", allowedTools: ["t"], maxSteps: 2, timeoutMs: 1000, outputSchema: { type: "object" } };
  for (const credentialRef of ["connect:other/openai_key", "connect:shop/a..b", "connect:shop/a b", "connect:shop/", "openai"]) {
    assert.deepEqual(codes(flow(manual, { ...agent, llm: { ...llm, credentialRef } })), ["INVALID_LLM_CONFIG"], credentialRef);
  }
  const fetch = url => flow(manual, { id: "a", type: "file_transform", operation: "blob_fetch", url });
  for (const url of ["https://127.0.0.1/a", "https://localhost/a", "https://svc.internal/a", "https://[::1]/a", "https://2130706433/a", "https://files.example.com/a?api_key=x", "https://files.example.com/a#x"]) {
    assert.deepEqual(codes(fetch(url)), ["INVALID_FILE_TRANSFORM"], url);
  }
  assert.equal(kernel.validateFlow(fetch("https://files.example.com/a?page=2")).valid, true);
  const node = { id: "a", type: "file_transform", operation: "csv_parse" };
  const bad = { $blob: { ...blob.$blob, sha256: "zz" } };
  assert.deepEqual(codes(flow(manual, { ...node, source: { files: [bad] } })), ["INVALID_FILE_TRANSFORM"]);
  assert.deepEqual(codes(flow(manual, { ...node, source: blob, options: { filename: "CON.txt" } })), ["INVALID_FILE_TRANSFORM"]);
  assert.deepEqual(codes(flow(manual, { ...node, source: { $blob: { ...blob.$blob, filename: "a\u202eb.csv" } } })), ["INVALID_FILE_TRANSFORM"]);
});

test("blob_put needs an idempotency key, response schemas are hardened and llm stays on agents", () => {
  const put = { id: "a", type: "file_transform", operation: "blob_put", source: blob, url: "https://files.example.com/a" };
  assert.deepEqual(codes(flow(manual, put)), ["MISSING_IDEMPOTENCY_KEY"]);
  assert.equal(kernel.validateFlow(flow(manual, { ...put, idempotencyKey: { $expr: "concat('put:', trigger.event_id)" } })).valid, true);
  const agent = { id: "a", type: "agent", instructions: "Run agent.", allowedTools: ["t"], maxSteps: 2, timeoutMs: 1000, outputSchema: { type: "object" } };
  const withSchema = responseSchema => flow(manual, { ...agent, llm: { ...llm, responseSchema } });
  assert.deepEqual(codes(withSchema({ type: "object", properties: { a: { type: "string", pattern: "(a+)+$" } } })), ["INVALID_LLM_CONFIG"]);
  assert.deepEqual(codes(withSchema({ type: "object", properties: { a: { $ref: "#/x" } } })), ["INVALID_LLM_CONFIG"]);
  assert.deepEqual(codes(withSchema(JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}'))), ["INVALID_LLM_CONFIG"]);
  assert.equal(kernel.validateFlow(withSchema({ type: "object", properties: { $ref: { type: "string" } } })).valid, true);
  assert.deepEqual(codes(flow(manual, { ...noop, llm })), ["INVALID_LLM_CONFIG"]);
  assert.deepEqual(codes(flow({ ...manual, includeAttachments: true }, noop)), ["INVALID_EMAIL_TRIGGER"]);
});

test("the legacy replay options are refused at the wasm boundary", () => {
  const invalid = flow(manual, { ...noop, runMode: "sleep" });
  assert.throws(() => kernel.validateFlowWithSchemas(invalid, {}, { allowLegacyWave4: true }), /allowLegacyWave4|INVALID_INPUT/);
  assert.equal(kernel.validateFlowWithSchemas(invalid, {}, {}).valid, false);
  const legacyForm = flow(
    { id: "start", type: "form", inputSchema: { type: "object", properties: { code: { type: "string", pattern: "\\d+" } }, additionalProperties: false } },
    noop,
  );
  assert.throws(() => kernel.validateFlowWithSchemas(legacyForm, {}, { allowLegacyPatterns: true }), /allowLegacyPatterns|INVALID_INPUT/);
  assert.throws(() => kernel.validateFlowWithSchemas(invalid, {}, { allowLegacyWhitespace: true }), /allowLegacyWhitespace|INVALID_INPUT/);
  const report = kernel.validateFlow(legacyForm);
  assert.equal(report.valid, false);
  assert.match(report.errors[0].message, /`code`/);
  assert.match(report.errors[0].message, /must start with \^/);
});

test("error trigger, env llm credential refs, and agent_loop llm.maxTokens validate via wasm", () => {
  assert.equal(kernel.validateFlow(flow({ id: "start", type: "error" }, noop)).valid, true);
  const agent = {
    id: "a",
    type: "agent",
    instructions: "Run agent.",
    allowedTools: ["t"],
    maxSteps: 2,
    timeoutMs: 1000,
    outputSchema: { type: "object" },
    llm: { ...llm, credentialRef: "env:OPENAI_API_KEY" },
  };
  assert.equal(kernel.validateFlow(flow(manual, agent)).valid, true);
  const loop = {
    id: "loop",
    type: "agent_loop",
    instructions: "Review order",
    allowedTools: ["t"],
    maxTurns: 3,
    timeoutMs: 1000,
    outputSchema: { type: "object", properties: { summary: { type: "string" } }, additionalProperties: false },
    llm: { ...llm, maxTokens: 512 },
  };
  assert.equal(kernel.validateFlow(flow(manual, loop)).valid, true);
  assert.equal(kernel.validateFlow(flow(manual, { ...loop, llm: { ...llm, maxTokens: 100 } })).valid, false);
  assert.equal(kernel.validateFlow(flow(manual, { ...loop, llm: { ...llm, maxTokens: 1024 } })).valid, true);
  assert.deepEqual(
    codes(flow(manual, { ...loop, maxTokens: 512 })),
    ["INVALID_LLM_CONFIG"],
  );
});

test("standalone type: llm nodes validate via wasm without dummy allowedTools", () => {
  const flat = {
    id: "gen",
    type: "llm",
    instructions: "Draft a short reply",
    provider: "openai",
    model: "gpt-5",
    credentialRef: "env:OPENAI_API_KEY",
    system: "Be concise.",
    maxTokens: 256,
    temperature: 0.4,
    sideEffects: "none",
  };
  assert.equal(kernel.validateFlow(flow(manual, flat)).valid, true);
  const nested = {
    id: "gen2",
    type: "llm",
    instructions: "Summarize",
    llm: { ...llm, credentialRef: "connect:shop/openai_key", maxTokens: 64 },
  };
  assert.equal(kernel.validateFlow(flow(manual, nested)).valid, true);
  assert.equal(
    kernel.validateFlow(flow(manual, { id: "gen3", type: "llm", instructions: "Hi", provider: "openai", model: "gpt-5" })).valid,
    true,
  );
  assert.equal(
    kernel.validateFlow(flow(manual, { id: "gen4", type: "llm", instructions: "Hi", provider: "gateway", model: "vendor/m", baseUrl: "https://gateway.example.com/v1" })).valid,
    true,
  );
  assert.deepEqual(codes(flow(manual, { ...flat, allowedTools: ["t"] })), ["INVALID_LLM_CONFIG"]);
  assert.deepEqual(codes(flow(manual, { ...flat, mutationPolicy: "read_only" })), ["INVALID_LLM_CONFIG"]);
  assert.deepEqual(codes(flow(manual, { ...flat, sideEffects: "non_idempotent" })), ["INVALID_SIDE_EFFECTS"]);
});
