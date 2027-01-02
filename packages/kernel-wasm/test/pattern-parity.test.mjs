import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { initKernel } from "../src/index.ts";

const kernel = await initKernel();

const CANONICAL_PAGE_PATTERN = "^(?:[1-9][0-9]{0,5}|1000000)$";

async function loadTsConfigValidator() {
  const distUrl = new URL("../../config/dist/index.js", import.meta.url);
  if (!existsSync(distUrl)) {
    const configDir = new URL("../../config/", import.meta.url);
    const tscBin = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
    execFileSync(process.execPath, [tscBin, "-b"], { cwd: configDir, stdio: "inherit" });
  }
  return import("../../config/dist/index.js");
}

const shipstationDescriptor = {
  name: "shipstation_list_awaiting_shipments",
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      cursor: {
        type: "string",
        minLength: 1,
        maxLength: 4096,
        "x-maxUtf8Bytes": 4096,
        pattern: CANONICAL_PAGE_PATTERN,
      },
    },
  },
  outputSchema: {
    type: "object",
    properties: {
      shipments: {
        type: "array",
        items: { type: "object", properties: { id: { type: "string" } } },
      },
      next_cursor: { type: "string", pattern: CANONICAL_PAGE_PATTERN },
    },
  },
};

const githubDescriptor = {
  name: "github_list_pull_requests",
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["repo"],
    properties: {
      repo: { type: "string", minLength: 1 },
      cursor: {
        type: "string",
        minLength: 1,
        maxLength: 4096,
        "x-maxUtf8Bytes": 4096,
        pattern: CANONICAL_PAGE_PATTERN,
      },
    },
  },
};

const unsafePatternDescriptor = {
  name: "unsafe_pattern_tool",
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      cursor: {
        type: "string",
        pattern: "^(a+)+$",
      },
    },
  },
};

const asciiDigitDescriptor = {
  name: "ascii_digit_tool",
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      code: {
        type: "string",
        pattern: "^\\d+$",
      },
    },
  },
};

const shipstationHash = kernel.toolDigest(shipstationDescriptor);
const githubHash = kernel.toolDigest(githubDescriptor);
const unsafeHash = kernel.toolDigest(unsafePatternDescriptor);
const asciiDigitHash = kernel.toolDigest(asciiDigitDescriptor);

const wasmSchemas = {
  shipstation_list_awaiting_shipments: shipstationDescriptor,
  github_list_pull_requests: githubDescriptor,
  unsafe_pattern_tool: unsafePatternDescriptor,
  ascii_digit_tool: asciiDigitDescriptor,
};

const tsToolSchemas = new Map([
  [
    "shipstation_list_awaiting_shipments",
    {
      name: "shipstation_list_awaiting_shipments",
      schemaHash: shipstationHash,
      inputSchema: shipstationDescriptor.inputSchema,
      outputSchema: shipstationDescriptor.outputSchema,
      readOnly: true,
    },
  ],
  [
    "github_list_pull_requests",
    {
      name: "github_list_pull_requests",
      schemaHash: githubHash,
      inputSchema: githubDescriptor.inputSchema,
      readOnly: true,
    },
  ],
  [
    "unsafe_pattern_tool",
    {
      name: "unsafe_pattern_tool",
      schemaHash: unsafeHash,
      inputSchema: unsafePatternDescriptor.inputSchema,
      readOnly: true,
    },
  ],
  [
    "ascii_digit_tool",
    {
      name: "ascii_digit_tool",
      schemaHash: asciiDigitHash,
      inputSchema: asciiDigitDescriptor.inputSchema,
      readOnly: true,
    },
  ],
]);

function makeConnectToolFlow(tool, schemaHash, args) {
  return {
    schema: "archway.flows.definition.v1",
    slug: "wasm-pattern-connect-tool",
    title: "WASM pattern connect_tool",
    tenant: { connectProfileSlug: "store-primary" },
    trigger: { id: "start", type: "manual" },
    nodes: [{ id: "fetch", type: "connect_tool", tool, schemaHash, sideEffects: "none", args }],
    edges: [{ from: "start", port: "out", to: "fetch" }],
  };
}

function makeQueryFlow(tool, schemaHash, args) {
  return {
    schema: "archway.flows.definition.v1",
    slug: "wasm-pattern-query",
    title: "WASM pattern query",
    tenant: { connectProfileSlug: "store-primary" },
    trigger: { id: "start", type: "manual" },
    nodes: [{ id: "fetch", type: "query", tool, schemaHash, args }],
    edges: [{ from: "start", port: "out", to: "fetch" }],
  };
}

function makePollFlow(tool, schemaHash, args) {
  return {
    schema: "archway.flows.definition.v1",
    slug: "wasm-pattern-poll",
    title: "WASM pattern poll",
    tenant: { connectProfileSlug: "store-primary" },
    trigger: {
      id: "start",
      type: "poll",
      intervalSec: 60,
      source: { kind: "connect_tool", tool, schemaHash, args, sideEffects: "none" },
      itemsPath: "shipments",
      dedupeKeyPath: "id",
    },
    nodes: [{ id: "done", type: "noop" }],
    edges: [{ from: "start", port: "out", to: "done" }],
  };
}

test("WASM enforces canonical ShipStation & GitHub cursor pattern across connect_tool, query, and poll", () => {
  for (const good of ["1", "42", "999999", "1000000"]) {
    const ct = kernel.validateFlowWithSchemas(
      makeConnectToolFlow("shipstation_list_awaiting_shipments", shipstationHash, { cursor: good }),
      wasmSchemas,
    );
    assert.equal(ct.valid, true, `connect_tool good cursor ${good}: ${JSON.stringify(ct.errors)}`);

    const q = kernel.validateFlowWithSchemas(
      makeQueryFlow("github_list_pull_requests", githubHash, { repo: "archway/storefront", cursor: good }),
      wasmSchemas,
    );
    assert.equal(q.valid, true, `query good cursor ${good}: ${JSON.stringify(q.errors)}`);

    const p = kernel.validateFlowWithSchemas(
      makePollFlow("shipstation_list_awaiting_shipments", shipstationHash, { cursor: good }),
      wasmSchemas,
    );
    assert.equal(p.valid, true, `poll good cursor ${good}: ${JSON.stringify(p.errors)}`);
  }

  for (const bad of ["0", "01", "-1", "1000001", "", "abc", " 1 ", "{{ trigger.cursor }}"]) {
    const ct = kernel.validateFlowWithSchemas(
      makeConnectToolFlow("shipstation_list_awaiting_shipments", shipstationHash, { cursor: bad }),
      wasmSchemas,
    );
    assert.equal(ct.valid, false, `connect_tool bad cursor ${JSON.stringify(bad)} must reject`);
    assert.ok(ct.errors.some(e => e.code === "INVALID_ARGUMENTS"), JSON.stringify(ct.errors));

    const q = kernel.validateFlowWithSchemas(
      makeQueryFlow("github_list_pull_requests", githubHash, { repo: "archway/storefront", cursor: bad }),
      wasmSchemas,
    );
    assert.equal(q.valid, false, `query bad cursor ${JSON.stringify(bad)} must reject`);
    assert.ok(q.errors.some(e => e.code === "INVALID_ARGUMENTS"), JSON.stringify(q.errors));

    const p = kernel.validateFlowWithSchemas(
      makePollFlow("shipstation_list_awaiting_shipments", shipstationHash, { cursor: bad }),
      wasmSchemas,
    );
    assert.equal(p.valid, false, `poll bad cursor ${JSON.stringify(bad)} must reject`);
    assert.ok(p.errors.some(e => e.code === "INVALID_ARGUMENTS"), JSON.stringify(p.errors));
  }

  // Runtime $expr templates remain accepted on connect_tool and query, rejected on poll
  assert.equal(
    kernel.validateFlowWithSchemas(
      makeConnectToolFlow("shipstation_list_awaiting_shipments", shipstationHash, { cursor: { $expr: "trigger.cursor" } }),
      wasmSchemas,
    ).valid,
    true,
  );
  assert.equal(
    kernel.validateFlowWithSchemas(
      makeQueryFlow("github_list_pull_requests", githubHash, { repo: "archway/storefront", cursor: { $expr: "trigger.cursor" } }),
      wasmSchemas,
    ).valid,
    true,
  );
  const pollExpr = kernel.validateFlowWithSchemas(
    makePollFlow("shipstation_list_awaiting_shipments", shipstationHash, { cursor: { $expr: "trigger.cursor" } }),
    wasmSchemas,
  );
  assert.equal(pollExpr.valid, false);
  assert.ok(pollExpr.errors.some(e => e.code === "INVALID_ARGUMENTS"));
});

test("cross-runtime parity: TS validateFlowDefinition and WASM validateFlowWithSchemas agree on pattern matrix", async () => {
  const { validateFlowDefinition } = await loadTsConfigValidator();

  const cases = [
    // Valid ShipStation / GitHub cursors
    ...["1", "42", "999999", "1000000"].flatMap(cursor => [
      { label: `connect_tool shipstation good ${cursor}`, flow: makeConnectToolFlow("shipstation_list_awaiting_shipments", shipstationHash, { cursor }), expectedOk: true },
      { label: `query github good ${cursor}`, flow: makeQueryFlow("github_list_pull_requests", githubHash, { repo: "archway/storefront", cursor }), expectedOk: true },
      { label: `poll shipstation good ${cursor}`, flow: makePollFlow("shipstation_list_awaiting_shipments", shipstationHash, { cursor }), expectedOk: true },
    ]),
    // Invalid ShipStation / GitHub cursors
    ...["0", "01", "-1", "1000001", "", "abc", "{{ trigger.cursor }}"].flatMap(cursor => [
      { label: `connect_tool shipstation bad ${JSON.stringify(cursor)}`, flow: makeConnectToolFlow("shipstation_list_awaiting_shipments", shipstationHash, { cursor }), expectedOk: false },
      { label: `query github bad ${JSON.stringify(cursor)}`, flow: makeQueryFlow("github_list_pull_requests", githubHash, { repo: "archway/storefront", cursor }), expectedOk: false },
      { label: `poll shipstation bad ${JSON.stringify(cursor)}`, flow: makePollFlow("shipstation_list_awaiting_shipments", shipstationHash, { cursor }), expectedOk: false },
    ]),
    // Runtime $expr template handling
    {
      label: "connect_tool dynamic $expr cursor",
      flow: makeConnectToolFlow("shipstation_list_awaiting_shipments", shipstationHash, { cursor: { $expr: "trigger.cursor" } }),
      expectedOk: true,
    },
    {
      label: "query dynamic $expr cursor",
      flow: makeQueryFlow("github_list_pull_requests", githubHash, { repo: "archway/storefront", cursor: { $expr: "trigger.cursor" } }),
      expectedOk: true,
    },
    {
      label: "poll dynamic $expr cursor rejected",
      flow: makePollFlow("shipstation_list_awaiting_shipments", shipstationHash, { cursor: { $expr: "trigger.cursor" } }),
      expectedOk: false,
    },
    // Unsafe catastrophic regex pattern fails closed in both runtimes
    {
      label: "unsafe regex pattern fails closed",
      flow: makeQueryFlow("unsafe_pattern_tool", unsafeHash, { cursor: "aaa" }),
      expectedOk: false,
    },
    // ASCII \d semantics parity (JS RegExp 'u' rejects Arabic-Indic digits)
    {
      label: "ascii digits pass \\d+",
      flow: makeQueryFlow("ascii_digit_tool", asciiDigitHash, { code: "12345" }),
      expectedOk: true,
    },
    {
      label: "arabic-indic digits rejected by \\d+",
      flow: makeQueryFlow("ascii_digit_tool", asciiDigitHash, { code: "١٢٣" }),
      expectedOk: false,
    },
  ];

  for (const tc of cases) {
    const tsRes = validateFlowDefinition(tc.flow, { strict: true, toolSchemas: tsToolSchemas });
    const wasmRes = kernel.validateFlowWithSchemas(tc.flow, wasmSchemas);
    assert.equal(tsRes.ok, tc.expectedOk, `[TS] ${tc.label}: ${JSON.stringify(tsRes.findings)}`);
    assert.equal(wasmRes.valid, tc.expectedOk, `[WASM] ${tc.label}: ${JSON.stringify(wasmRes.errors)}`);
    assert.equal(
      wasmRes.valid,
      tsRes.ok,
      `TS/WASM divergence on ${tc.label}: ts=${tsRes.ok} wasm=${wasmRes.valid}`,
    );
    if (!tc.expectedOk) {
      assert.ok(tsRes.findings.some(f => f.rule === "INVALID_ARGUMENTS"), `[TS] ${tc.label}`);
      assert.ok(wasmRes.errors.some(e => e.code === "INVALID_ARGUMENTS"), `[WASM] ${tc.label}`);
    }
  }
});

test("V25-P2-05 cross-runtime ECMAScript u-flag regex parity: whitespace, Unicode properties, and 100-node cache", async () => {
  const { validateFlowDefinition } = await loadTsConfigValidator();

  const patterns = [
    { name: "ws_plus", pattern: "^\\s+$", cases: [[" ", true], ["\t\n\r", true], ["\u0085", false], ["\u00A0", true], ["\uFEFF", true], ["\u2028", true], ["\u2029", true], ["\u200B", false], ["a", false]] },
    { name: "non_ws_plus", pattern: "^\\S+$", cases: [["abc", true], ["\u0085", true], ["\u200B", true], ["\u00A0", false], ["\uFEFF", false], ["\u2028", false], [" ", false]] },
    { name: "class_ws_plus", pattern: "^[\\s]+$", cases: [[" ", true], ["\u0085", false], ["\u00A0", true], ["\uFEFF", true], ["\u2028", true], ["\u200B", false]] },
    { name: "class_non_ws_plus", pattern: "^[^\\s]+$", cases: [["a", true], ["\u0085", true], ["\u200B", true], ["\u00A0", false], ["\uFEFF", false], ["\u2028", false]] },
    { name: "unicode_l", pattern: "^\\p{L}+$", cases: [["Café", true], ["Hello", true], ["日本語", true], ["Hello1", false], ["123", false]] },
    { name: "unicode_letter", pattern: "^\\p{Letter}+$", cases: [["Hello", true], ["Café", true], ["123", false]] },
    { name: "unicode_gc_letter", pattern: "^\\p{General_Category=Letter}+$", cases: [["Café", true], ["123", false]] },
    { name: "unicode_n", pattern: "^\\p{N}+$", cases: [["123", true], ["١٢٣", true], ["abc", false]] },
    { name: "unicode_script_latin", pattern: "^\\p{Script=Latin}+$", cases: [["Café", true], ["Hello", true], ["日本語", false]] },
    { name: "unicode_class_mix", pattern: "^[\\p{L}\\d]+$", cases: [["Café123", true], ["Café_123", false], ["١٢٣", false]] },
    { name: "ascii_d", pattern: "^\\d+$", cases: [["12345", true], ["١٢٣", false]] },
    // Rust-only Unicode property syntax must fail closed identically in TS and WASM
    { name: "bad_unbraced_prop", pattern: "^\\pL+$", cases: [["Hello", false]] },
    { name: "bad_caret_prop", pattern: "^\\p{^L}+$", cases: [["123", false]] },
    { name: "bad_lowercase_prop", pattern: "^\\p{letter}+$", cases: [["Hello", false]] },
    { name: "bad_bare_script", pattern: "^\\p{Latin}+$", cases: [["Hello", false]] },
  ];

  const extraWasmSchemas = {};
  const extraTsSchemas = new Map();
  const extraHashes = new Map();
  for (const spec of patterns) {
    const tool = `v25_${spec.name}`;
    const desc = {
      name: tool,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["v"],
        properties: { v: { type: "string", pattern: spec.pattern } },
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    };
    const hash = kernel.toolDigest(desc);
    extraWasmSchemas[tool] = desc;
    extraTsSchemas.set(tool, { name: tool, schemaHash: hash, inputSchema: desc.inputSchema, annotations: desc.annotations, readOnly: true });
    extraHashes.set(tool, hash);
  }

  for (const spec of patterns) {
    const tool = `v25_${spec.name}`;
    const hash = extraHashes.get(tool);
    for (const [val, expectedOk] of spec.cases) {
      const flow = makeQueryFlow(tool, hash, { v: val });
      const tsRes = validateFlowDefinition(flow, { strict: true, toolSchemas: extraTsSchemas });
      const wasmRes = kernel.validateFlowWithSchemas(flow, extraWasmSchemas);
      assert.equal(tsRes.ok, expectedOk, `[TS] ${spec.name} ${spec.pattern} val=${JSON.stringify(val)}: ${JSON.stringify(tsRes.findings)}`);
      assert.equal(wasmRes.valid, expectedOk, `[WASM] ${spec.name} ${spec.pattern} val=${JSON.stringify(val)}: ${JSON.stringify(wasmRes.errors)}`);
      assert.equal(wasmRes.valid, tsRes.ok, `TS/WASM divergence on ${spec.name} val=${JSON.stringify(val)}`);
    }
  }

  // 100-node repeated-pattern cache smoke check
  const nodes = Array.from({ length: 100 }, (_, i) => ({
    id: `ship_${i}`,
    type: "connect_tool",
    tool: "shipstation_list_awaiting_shipments",
    schemaHash: shipstationHash,
    sideEffects: "none",
    args: { cursor: String((i % 50) + 1) },
  }));
  const edges = [
    { from: "start", port: "out", to: "ship_0" },
    ...Array.from({ length: 99 }, (_, i) => ({ from: `ship_${i}`, port: "out", to: `ship_${i + 1}` })),
  ];
  const benchFlow = {
    schema: "archway.flows.definition.v1",
    slug: "shipstation-100-cache",
    title: "ShipStation 100-node cache check",
    tenant: { connectProfileSlug: "store-primary" },
    trigger: { id: "start", type: "manual" },
    nodes,
    edges,
  };
  const validRes = kernel.validateFlowWithSchemas(benchFlow, wasmSchemas);
  assert.equal(validRes.valid, true, JSON.stringify(validRes));
  const badBench = structuredClone(benchFlow);
  badBench.nodes[99].args.cursor = "01";
  const invalidRes = kernel.validateFlowWithSchemas(badBench, wasmSchemas);
  assert.equal(invalidRes.valid, false);
  assert.ok(invalidRes.errors.some(e => e.code === "INVALID_ARGUMENTS" && e.nodeId === "ship_99"));
});

test("V25-P1-02 cross-runtime parity: TS and WASM reject missing approval target and missing governedArgs on warranted agent_loop", async () => {
  const { validateFlowDefinition } = await loadTsConfigValidator();
  const pin = `sha256:${"b".repeat(64)}`;
  const baseApproval = {
    id: "approve_capture",
    type: "approval",
    ledgerAction: "shopify.order.capture_payment",
    target: { $expr: "str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))" },
    governedTool: "shopify_capture_payment",
    governedSchemaHash: pin,
    governedArgs: { order_id: { $expr: "trigger.payload.id" }, amount: "920.00", currency: "USD" },
    expiresInSec: 3600,
  };
  const makeFlow = approval => ({
    schema: "archway.flows.definition.v1",
    slug: "approval-parity-check",
    title: "Approval Parity Check",
    tenant: { connectProfileSlug: "store-primary" },
    trigger: { id: "start", type: "manual" },
    nodes: [
      approval,
      {
        id: "triage",
        type: "agent_loop",
        instructions: "Capture approved payment.",
        allowedTools: ["shopify_get_order", "shopify_capture_payment"],
        mutationPolicy: "warrant_required",
        sideEffects: "non_idempotent",
        idempotencyKey: { $expr: "trigger.id" },
        warrants: {
          shopify_capture_payment: {
            warrantRef: { $expr: "steps.approve_capture.output.warrant" },
            schemaHash: pin,
          },
        },
        maxTurns: 4,
        maxTokens: 2048,
        timeoutMs: 30000,
        outputSchema: {
          type: "object",
          properties: { captured: { type: "boolean" } },
          required: ["captured"],
          additionalProperties: false,
        },
      },
    ],
    edges: [
      { from: "start", port: "out", to: "approve_capture" },
      { from: "approve_capture", port: "approved", to: "triage" },
    ],
  });

  const { target: _t, ...noTarget } = baseApproval;
  const { governedArgs: _g, ...noArgs } = baseApproval;
  for (const [label, approval, expectedOk] of [
    ["valid approval", baseApproval, true],
    ["missing target", noTarget, false],
    ["empty target", { ...baseApproval, target: "   " }, false],
    ["missing governedArgs", noArgs, false],
    ["empty governedArgs", { ...baseApproval, governedArgs: {} }, false],
  ]) {
    const flow = makeFlow(approval);
    const tsRes = validateFlowDefinition(flow, { strict: true });
    const wasmRes = kernel.validateFlow(flow);
    assert.equal(tsRes.ok, expectedOk, `[TS] ${label}: ${JSON.stringify(tsRes.findings)}`);
    assert.equal(wasmRes.valid, expectedOk, `[WASM] ${label}: ${JSON.stringify(wasmRes.errors)}`);
    assert.equal(wasmRes.valid, tsRes.ok, `TS/WASM divergence on ${label}`);
  }
});
