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

test("V26-P2-01 cross-runtime ECMAScript regex parity: all 8 Astra v26 counterexamples + escapes + Unicode 16.0 boundaries", async () => {
  const { checkSchemaPattern, validateFlowDefinition } = await loadTsConfigValidator();

  const cases = [
    // All 8 Astra v26 counterexamples
    { name: "v26_1_La_Tin", pattern: "^\\p{Script=La_Tin}+$", expectedValidPattern: false, samples: [["a", false]] },
    { name: "v26_2_Lat_In", pattern: "^\\p{Script=Lat_In}+$", expectedValidPattern: false, samples: [["a", false]] },
    { name: "v26_3_Olditalic", pattern: "^\\p{Script=Olditalic}+$", expectedValidPattern: false, samples: [["\u{10300}", false]] },
    { name: "v26_4_Canadianaboriginal", pattern: "^\\p{Script=Canadianaboriginal}+$", expectedValidPattern: false, samples: [["\u{1401}", false]] },
    { name: "v26_5_ctrl_A", pattern: "^\\cA$", expectedValidPattern: true, samples: [["\u0001", true], ["A", false], ["\u0002", false]] },
    { name: "v26_6_rust_anchor_A", pattern: "^\\A.$", expectedValidPattern: false, samples: [["a", false]] },
    { name: "v26_7_pL_u16EA0", pattern: "^\\p{L}+$", expectedValidPattern: true, samples: [["abc", true], ["\u{16D40}", true], ["\u{16EA0}", false], ["\u{10940}", false]] },
    { name: "v26_8_pLetter_u16EA0", pattern: "^\\p{Letter}+$", expectedValidPattern: true, samples: [["abc", true], ["\u{16D40}", true], ["\u{16EA0}", false], ["\u{10940}", false]] },

    // Canonical Unicode 16.0 scripts & ISO-15924 aliases
    { name: "canonical_Old_Italic", pattern: "^\\p{Script=Old_Italic}+$", expectedValidPattern: true, samples: [["\u{10300}", true], ["a", false]] },
    { name: "canonical_Ital", pattern: "^\\p{Script=Ital}+$", expectedValidPattern: true, samples: [["\u{10300}", true], ["a", false]] },
    { name: "canonical_Canadian_Aboriginal", pattern: "^\\p{Script=Canadian_Aboriginal}+$", expectedValidPattern: true, samples: [["\u{1401}", true], ["a", false]] },
    { name: "canonical_Cans", pattern: "^\\p{Script=Cans}+$", expectedValidPattern: true, samples: [["\u{1401}", true], ["a", false]] },
    { name: "canonical_Qaac", pattern: "^\\p{Script=Qaac}+$", expectedValidPattern: true, samples: [["\u2C80", true], ["a", false]] },
    { name: "canonical_Qaai", pattern: "^\\p{Script=Qaai}+$", expectedValidPattern: true, samples: [["\u0301", true], ["a", false]] },
    { name: "negated_PL_u16EA0", pattern: "^\\P{L}+$", expectedValidPattern: true, samples: [["\u{16EA0}", true], ["123", true], ["a", false]] },
    { name: "class_pL_and_P_Latin", pattern: "^[\\p{L}\\P{Script=Latin}]+$", expectedValidPattern: true, samples: [["\u{16EA0}", true], ["a", true]] },

    // Escapes, groups, character classes, and Unicode 17.0-only scripts
    { name: "ctrl_lower_a", pattern: "^\\ca$", expectedValidPattern: true, samples: [["\u0001", true], ["a", false]] },
    { name: "ctrl_Z", pattern: "^\\cZ$", expectedValidPattern: true, samples: [["\u001a", true], ["Z", false]] },
    { name: "ctrl_invalid_digit", pattern: "^\\c0$", expectedValidPattern: false, samples: [["0", false]] },
    { name: "rust_z", pattern: "^a\\z$", expectedValidPattern: false, samples: [["a", false]] },
    { name: "rust_Z", pattern: "^a\\Z$", expectedValidPattern: false, samples: [["a", false]] },
    { name: "rust_G", pattern: "^\\Ga$", expectedValidPattern: false, samples: [["a", false]] },
    { name: "rust_QE", pattern: "^\\Qa\\E$", expectedValidPattern: false, samples: [["a", false]] },
    { name: "escape_hyphen_outside", pattern: "^\\-$", expectedValidPattern: false, samples: [["-", false]] },
    { name: "escape_hyphen_inside", pattern: "^[\\-]$", expectedValidPattern: true, samples: [["-", true], ["a", false]] },
    { name: "class_backspace", pattern: "^[\\b]$", expectedValidPattern: true, samples: [["\b", true], ["b", false]] },
    { name: "rust_braced_x", pattern: "^\\x{41}$", expectedValidPattern: false, samples: [["A", false]] },
    { name: "long_braced_u", pattern: "^\\u{000000041}$", expectedValidPattern: true, samples: [["A", true], ["B", false]] },
    { name: "inline_modifier", pattern: "^(?i:abc)$", expectedValidPattern: false, samples: [["ABC", false]] },
    { name: "unicode17_Sidetic", pattern: "^\\p{Script=Sidetic}+$", expectedValidPattern: false, samples: [["\u{10940}", false]] },
    { name: "script_Unknown", pattern: "^\\p{Script=Unknown}+$", expectedValidPattern: false, samples: [["\u{16EA0}", false]] },
    { name: "gc_Cs", pattern: "^\\p{Cs}$", expectedValidPattern: false, samples: [["a", false]] },
    { name: "class_range_from_esc", pattern: "^[\\d-a]$", expectedValidPattern: false, samples: [["a", false]] },
    { name: "class_range_to_esc", pattern: "^[a-\\d]$", expectedValidPattern: false, samples: [["a", false]] },
    { name: "class_trailing_hyphen", pattern: "^[\\d-]+$", expectedValidPattern: true, samples: [["1-2", true], ["a", false]] },
    { name: "empty_class", pattern: "^[]$", expectedValidPattern: false, samples: [["a", false]] },
    { name: "empty_neg_class", pattern: "^[^]$", expectedValidPattern: false, samples: [["a", false]] },
  ];

  for (const spec of cases) {
    // 1. Form-schema pattern acceptance parity (TS form-schema vs WASM form trigger)
    const tsPatternOk = checkSchemaPattern(spec.pattern) === null;
    assert.equal(tsPatternOk, spec.expectedValidPattern, `[TS checkSchemaPattern] ${spec.name} (${spec.pattern})`);

    const formFlow = {
      schema: "archway.flows.definition.v1",
      slug: `v26-form-${spec.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      title: `V26 Form ${spec.name}`,
      tenant: { connectProfileSlug: "store-primary" },
      trigger: {
        id: "start",
        type: "form",
        inputSchema: {
          type: "object",
          properties: { v: { type: "string", pattern: spec.pattern } },
          required: ["v"],
          additionalProperties: false,
        },
      },
      nodes: [{ id: "done", type: "noop" }],
      edges: [{ from: "start", port: "out", to: "done" }],
    };
    const tsFormRes = validateFlowDefinition(formFlow, { strict: true });
    const wasmFormRes = kernel.validateFlow(formFlow);
    assert.equal(tsFormRes.ok, spec.expectedValidPattern, `[TS form] ${spec.name}: ${JSON.stringify(tsFormRes.findings)}`);
    assert.equal(wasmFormRes.valid, spec.expectedValidPattern, `[WASM form] ${spec.name}: ${JSON.stringify(wasmFormRes.errors)}`);
    assert.equal(wasmFormRes.valid, tsFormRes.ok, `TS/WASM form divergence on ${spec.name}`);

    // 2. Static tool schema matching parity
    const toolName = `v26_tool_${spec.name}`;
    const descriptor = {
      name: toolName,
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["v"],
        properties: { v: { type: "string", pattern: spec.pattern } },
      },
    };
    const hash = kernel.toolDigest(descriptor);
    const localWasmSchemas = { [toolName]: descriptor };
    const localTsSchemas = new Map([
      [toolName, { name: toolName, schemaHash: hash, inputSchema: descriptor.inputSchema, readOnly: true }],
    ]);
    for (const [val, expectedMatch] of spec.samples) {
      const flow = {
        schema: "archway.flows.definition.v1",
        slug: `v26-match-${spec.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        title: `V26 Match ${spec.name}`,
        tenant: { connectProfileSlug: "store-primary" },
        trigger: { id: "start", type: "manual" },
        nodes: [
          {
            id: "call",
            type: "connect_tool",
            tool: toolName,
            schemaHash: hash,
            sideEffects: "none",
            args: { v: val },
          },
        ],
        edges: [{ from: "start", port: "out", to: "call" }],
      };
      const tsRes = validateFlowDefinition(flow, { strict: true, toolSchemas: localTsSchemas });
      const wasmRes = kernel.validateFlowWithSchemas(flow, localWasmSchemas);
      assert.equal(tsRes.ok, expectedMatch, `[TS match] ${spec.name} val=${JSON.stringify(val)}: ${JSON.stringify(tsRes.findings)}`);
      assert.equal(wasmRes.valid, expectedMatch, `[WASM match] ${spec.name} val=${JSON.stringify(val)}: ${JSON.stringify(wasmRes.errors)}`);
      assert.equal(wasmRes.valid, tsRes.ok, `TS/WASM match divergence on ${spec.name} val=${JSON.stringify(val)}`);
    }
  }
});

test("V26-P1-01 / V26-P1-02 / V26-P2-02 cross-runtime TS vs WASM parity for plain approvals, governed agents, and alias/null conflicts", async () => {
  const { validateFlowDefinition } = await loadTsConfigValidator();

  // 1. V26-P1-01 plain approval parity
  const makePlainFlow = approval => ({
    schema: "archway.flows.definition.v1",
    slug: "v26-plain-approval-parity",
    title: "V26 Plain Approval Parity",
    tenant: { connectProfileSlug: "store-primary" },
    trigger: { id: "start", type: "manual" },
    nodes: [approval],
    edges: [{ from: "start", port: "out", to: "a" }],
  });

  for (const [label, approval, expectedOk] of [
    ["bare approval", { id: "a", type: "approval" }, false],
    ["only target", { id: "a", type: "approval", target: "ord_1" }, false],
    ["only ledgerAction", { id: "a", type: "approval", ledgerAction: "orders.review" }, false],
    ["expiresInSec=0", { id: "a", type: "approval", ledgerAction: "orders.review", target: "ord_1", expiresInSec: 0 }, false],
    ["expiresInSec=604801", { id: "a", type: "approval", ledgerAction: "orders.review", target: "ord_1", expiresInSec: 604801 }, false],
    ["expiresInSec=1.5", { id: "a", type: "approval", ledgerAction: "orders.review", target: "ord_1", expiresInSec: 1.5 }, false],
    ["expiresInSec=null", { id: "a", type: "approval", ledgerAction: "orders.review", target: "ord_1", expiresInSec: null }, false],
    ["input=[]", { id: "a", type: "approval", ledgerAction: "orders.review", target: "ord_1", input: [] }, false],
    ["input=null", { id: "a", type: "approval", ledgerAction: "orders.review", target: "ord_1", input: null }, false],
    ["input='str'", { id: "a", type: "approval", ledgerAction: "orders.review", target: "ord_1", input: "str" }, false],
    ["input=123", { id: "a", type: "approval", ledgerAction: "orders.review", target: "ord_1", input: 123 }, false],
    ["valid minimal", { id: "a", type: "approval", ledgerAction: "orders.review", target: "ord_1" }, true],
    ["valid full", { id: "a", type: "approval", ledgerAction: "orders.review", target: { $expr: "trigger.id" }, expiresInSec: 604800, input: { note: "ok" } }, true],
  ]) {
    const flow = makePlainFlow(approval);
    const tsRes = validateFlowDefinition(flow, { strict: true });
    const wasmRes = kernel.validateFlow(flow);
    assert.equal(tsRes.ok, expectedOk, `[TS] ${label}: ${JSON.stringify(tsRes.findings)}`);
    assert.equal(wasmRes.valid, expectedOk, `[WASM] ${label}: ${JSON.stringify(wasmRes.errors)}`);
    assert.equal(wasmRes.valid, tsRes.ok, `TS/WASM divergence on ${label}`);
  }

  // 2. V26-P1-02 verbatim shopify-warranted-agent-capture parity
  const baseShopifyApproval = {
    id: "approve_capture",
    type: "approval",
    ledgerAction: "shopify.order.capture_payment",
    target: { $expr: "str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))" },
    governedTool: "shopify_capture_payment",
    governedSchemaHash: "sha256:d49ef615d54851dbf3ec36e084120ccda67ad6299876dbd1cd27c3ead776d3ca",
    governedArgs: {
      order_id: { $expr: "str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))" },
      amount: { $expr: "trigger.payload.total_price" },
      currency: { $expr: "trigger.payload.currency" },
    },
    expiresInSec: 3600,
    summary: { $expr: "concat('Approve payment capture for order ', trigger.payload.name)" },
  };
  const makeShopifyAgentFlow = approval => ({
    schema: "archway.flows.definition.v1",
    slug: "shopify-warranted-agent-capture",
    title: "Warranted Agent Payment Capture",
    tenant: { connectProfileSlug: "store-primary" },
    trigger: { id: "on_order_created", type: "webhook", provider: "shopify", eventTypes: ["orders/create"] },
    nodes: [
      approval,
      {
        id: "triage_and_capture",
        type: "agent",
        instructions: "Inspect the Shopify order and capture the approved payment only if the authorized balance is still open.",
        input: {
          orderId: { $expr: "str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))" },
          orderName: { $expr: "trigger.payload.name" },
          totalPrice: { $expr: "trigger.payload.total_price" },
          currency: { $expr: "trigger.payload.currency" },
        },
        allowedTools: ["shopify_get_order", "shopify_capture_payment"],
        schemaHashes: {
          shopify_get_order: "sha256:60b186462a419b272936f5f8bd73ba31c6d04f92778aeb4cd3fc77be39db7dc0",
          shopify_capture_payment: "sha256:d49ef615d54851dbf3ec36e084120ccda67ad6299876dbd1cd27c3ead776d3ca",
        },
        allowGovernedWrites: true,
        warrantRef: { $expr: "steps.approve_capture.output.warrant" },
        sideEffects: "non_idempotent",
        idempotencyKey: { $expr: "concat('capture:', trigger.payload.id)" },
        maxSteps: 4,
        timeoutMs: 30000,
        outputSchema: {
          type: "object",
          properties: { captured: { type: "boolean" }, summary: { type: "string" } },
          required: ["captured", "summary"],
          additionalProperties: false,
        },
      },
    ],
    edges: [
      { from: "on_order_created", port: "out", to: "approve_capture" },
      { from: "approve_capture", port: "approved", to: "triage_and_capture" },
    ],
  });

  const { governedTool: _delTool, ...noGovernedTool } = baseShopifyApproval;
  for (const [label, approval, expectedOk] of [
    ["verbatim shopify-warranted-agent-capture", baseShopifyApproval, true],
    ["delete approval.governedTool", noGovernedTool, false],
    ["governedTool not in allowlist", { ...baseShopifyApproval, governedTool: "not_in_allowlist" }, false],
    ["governedTool=null with input.governedTool fallback", { ...baseShopifyApproval, governedTool: null, input: { governedTool: "shopify_capture_payment" } }, false],
    ["conflicting governedTool vs input.tool", { ...baseShopifyApproval, input: { tool: "shopify_get_order" } }, false],
    ["single valid input.tool alias", { ...noGovernedTool, input: { tool: "shopify_capture_payment" } }, true],
    ["mismatched governedSchemaHash vs agent.schemaHashes", { ...baseShopifyApproval, governedSchemaHash: `sha256:${"e".repeat(64)}` }, false],
  ]) {
    const flow = makeShopifyAgentFlow(approval);
    const tsRes = validateFlowDefinition(flow, { strict: true });
    const wasmRes = kernel.validateFlow(flow);
    assert.equal(tsRes.ok, expectedOk, `[TS] ${label}: ${JSON.stringify(tsRes.findings)}`);
    assert.equal(wasmRes.valid, expectedOk, `[WASM] ${label}: ${JSON.stringify(wasmRes.errors)}`);
    assert.equal(wasmRes.valid, tsRes.ok, `TS/WASM divergence on ${label}`);
  }

  // 3. V26-P2-02 exact repro + unified alias/null/conflict matrix on agent_loop
  const makeLoopFlow = approval => ({
    schema: "archway.flows.definition.v1",
    slug: "v26-p2-02-parity",
    title: "V26 P2-02 Parity",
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
            schemaHash: baseShopifyApproval.governedSchemaHash,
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

  const { governedArgs: _delArgs, ...noTopArgs } = baseShopifyApproval;
  for (const [label, approval, expectedOk] of [
    ["exact V26-P2-02 repro: governedArgs=null + input.governedArgs", { ...baseShopifyApproval, input: { governedArgs: baseShopifyApproval.governedArgs }, governedArgs: null }, false],
    ["input.governedArgs=null", { ...baseShopifyApproval, input: { governedArgs: null } }, false],
    ["input._governed_args=null", { ...noTopArgs, input: { _governed_args: null } }, false],
    ["conflicting governedArgs vs input._governed_args", { ...baseShopifyApproval, input: { _governed_args: { order_id: "other" } } }, false],
    ["equal reordered governedArgs + input._governed_args", { ...baseShopifyApproval, input: { _governed_args: { currency: baseShopifyApproval.governedArgs.currency, amount: baseShopifyApproval.governedArgs.amount, order_id: baseShopifyApproval.governedArgs.order_id } } }, true],
    ["single valid input.governedArgs", { ...noTopArgs, input: { governedArgs: baseShopifyApproval.governedArgs } }, true],
    ["input.ledgerAction=null", { ...baseShopifyApproval, input: { ledgerAction: null } }, false],
    ["input.ledgerAction conflict", { ...baseShopifyApproval, input: { ledgerAction: "other.action" } }, false],
    ["input.target=null", { ...baseShopifyApproval, input: { target: null } }, false],
    ["input.expiresInSec=null", { ...baseShopifyApproval, input: { expiresInSec: null } }, false],
    ["input.expiresInSec conflict", { ...baseShopifyApproval, input: { expiresInSec: 60 } }, false],
  ]) {
    const flow = makeLoopFlow(approval);
    const tsRes = validateFlowDefinition(flow, { strict: true });
    const wasmRes = kernel.validateFlow(flow);
    assert.equal(tsRes.ok, expectedOk, `[TS] ${label}: ${JSON.stringify(tsRes.findings)}`);
    assert.equal(wasmRes.valid, expectedOk, `[WASM] ${label}: ${JSON.stringify(wasmRes.errors)}`);
    assert.equal(wasmRes.valid, tsRes.ok, `TS/WASM divergence on ${label}`);
  }
});


test("V27-P2-02 cross-runtime ECMAScript regex quantifier & assertion parity (form-schema + static tool args)", async () => {
  const { validateFlowDefinition } = await loadTsConfigValidator();

  const cases = [
    ["stacked brace quantifiers ^a{1}{2}$", "^a{1}{2}$", false, "a"],
    ["quantifier after optional ^a?{2}$", "^a?{2}$", false, "a"],
    ["quantifier after lazy ^a??+$", "^a??+$", false, "a"],
    ["quantified end anchor ^a$?", "^a$?", false, "a"],
    ["quantified word boundary ^\\b?$", "^\\b?$", false, ""],
    ["quantified non-word boundary ^\\B+$", "^\\B+$", false, ""],
    ["quantified start anchor ^*$", "^*$", false, ""],
    ["double lazy ^a{1,2}??$", "^a{1,2}??$", false, "a"],
    ["valid lazy brace ^a{1,2}?$", "^a{1,2}?$", true, "a"],
    ["valid lazy plus ^a+?$", "^a+?$", true, "aa"],
    ["valid lazy star ^a*?$", "^a*?$", true, ""],
    ["valid lazy optional ^a??$", "^a??$", true, "a"],
  ];

  for (const [label, pattern, expectedOk, sampleValue] of cases) {
    // 1. Form schema validation
    const formFlow = {
      schema: "archway.flows.definition.v1",
      slug: "v27-p2-02-form-parity",
      title: "V27 P2-02 Form Parity",
      tenant: { connectProfileSlug: "store-primary" },
      trigger: {
        id: "start",
        type: "form",
        inputSchema: {
          type: "object",
          properties: { code: { type: "string", pattern } },
          required: ["code"],
          additionalProperties: false,
        },
      },
      nodes: [{ id: "done", type: "noop" }],
      edges: [{ from: "start", port: "out", to: "done" }],
    };
    const tsForm = validateFlowDefinition(formFlow, { strict: true });
    const wasmForm = kernel.validateFlow(formFlow);
    assert.equal(tsForm.ok, expectedOk, `[TS form] ${label}: ${JSON.stringify(tsForm.findings)}`);
    assert.equal(wasmForm.valid, expectedOk, `[WASM form] ${label}: ${JSON.stringify(wasmForm.errors)}`);
    assert.equal(wasmForm.valid, tsForm.ok, `form TS/WASM divergence on ${label}`);

    // 2. Static connect_tool argument validation
    const desc = {
      name: "v27_regex_tool",
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["code"],
        properties: { code: { type: "string", pattern } },
      },
    };
    const hash = kernel.toolDigest(desc);
    const toolFlow = {
      schema: "archway.flows.definition.v1",
      slug: "v27-p2-02-tool-parity",
      title: "V27 P2-02 Tool Parity",
      tenant: { connectProfileSlug: "store-primary" },
      trigger: { id: "start", type: "manual" },
      nodes: [
        {
          id: "q",
          type: "query",
          tool: "v27_regex_tool",
          schemaHash: hash,
          sideEffects: "none",
          args: { code: sampleValue },
        },
      ],
      edges: [{ from: "start", port: "out", to: "q" }],
    };
    const tsTool = validateFlowDefinition(toolFlow, {
      strict: true,
      toolSchemas: new Map([["v27_regex_tool", { name: "v27_regex_tool", schemaHash: hash, inputSchema: desc.inputSchema, readOnly: true }]]),
    });
    const wasmTool = kernel.validateFlowWithSchemas(toolFlow, { v27_regex_tool: desc }, { strictTools: true });
    assert.equal(tsTool.ok, expectedOk, `[TS tool] ${label}: ${JSON.stringify(tsTool.findings)}`);
    assert.equal(wasmTool.valid, expectedOk, `[WASM tool] ${label}: ${JSON.stringify(wasmTool.errors)}`);
    assert.equal(wasmTool.valid, tsTool.ok, `tool TS/WASM divergence on ${label}`);
  }
});

test("V27-P1-02 / V27-P1-03 / V27-P1-04 / V27-P2-03 cross-runtime TS vs WASM parity", async () => {
  const { validateFlowDefinition } = await loadTsConfigValidator();
  const pinA = `sha256:${"a".repeat(64)}`;
  const pinB = `sha256:${"b".repeat(64)}`;

  const plainFlow = approval => ({
    schema: "archway.flows.definition.v1",
    slug: "v27-plain-approval-parity",
    title: "V27 Plain Approval Parity",
    tenant: { connectProfileSlug: "store-primary" },
    trigger: { id: "start", type: "manual" },
    nodes: [approval],
    edges: [{ from: "start", port: "out", to: "a" }],
  });

  for (const [label, approval, expectedOk] of [
    ["input static $expr 1", { id: "a", type: "approval", ledgerAction: "orders.review", target: "order", input: { $expr: "1" } }, false],
    ["input static $expr null", { id: "a", type: "approval", ledgerAction: "orders.review", target: "order", input: { $expr: "null" } }, false],
    ["input static $expr array", { id: "a", type: "approval", ledgerAction: "orders.review", target: "order", input: { $expr: "split('a,b', ',')" } }, false],
    ["governedArgs static $expr null", { id: "a", type: "approval", ledgerAction: "orders.review", target: "order", governedArgs: { $expr: "null" } }, false],
    ["governedArgs static $expr int", { id: "a", type: "approval", ledgerAction: "orders.review", target: "order", governedArgs: { $expr: "1" } }, false],
    ["target static $expr blank", { id: "a", type: "approval", ledgerAction: "orders.review", target: { $expr: "'  '" } }, false],
    ["governedTool static $expr BOM", { id: "a", type: "approval", ledgerAction: "orders.review", target: "order", governedTool: { $expr: "'\uFEFF'" } }, false],
    ["governedSchemaHash static $expr invalid", { id: "a", type: "approval", ledgerAction: "orders.review", target: "order", governedSchemaHash: { $expr: "'bad'" } }, false],
    ["ledgerAction U+0085 NEL accepted", { id: "a", type: "approval", ledgerAction: "\u0085", target: "\u0085" }, true],
    ["ledgerAction U+FEFF BOM rejected", { id: "a", type: "approval", ledgerAction: "\uFEFF", target: "order" }, false],
    ["risk integer 12 rejected", { id: "a", type: "approval", ledgerAction: "orders.review", target: "order", risk: 12 }, false],
    ["risk null rejected", { id: "a", type: "approval", ledgerAction: "orders.review", target: "order", risk: null }, false],
    ["risk string high accepted", { id: "a", type: "approval", ledgerAction: "orders.review", target: "order", risk: "high" }, true],
    ["dynamic $expr on approval fields accepted", { id: "a", type: "approval", ledgerAction: "orders.review", target: { $expr: "trigger.id" }, input: { $expr: "trigger.body" }, governedArgs: { $expr: "trigger.args" }, governedTool: { $expr: "trigger.tool" }, governedSchemaHash: { $expr: "trigger.hash" } }, true],
  ]) {
    const flow = plainFlow(approval);
    const tsRes = validateFlowDefinition(flow, { strict: true });
    const wasmRes = kernel.validateFlow(flow);
    assert.equal(tsRes.ok, expectedOk, `[TS] ${label}: ${JSON.stringify(tsRes.findings)}`);
    assert.equal(wasmRes.valid, expectedOk, `[WASM] ${label}: ${JSON.stringify(wasmRes.errors)}`);
    assert.equal(wasmRes.valid, tsRes.ok, `TS/WASM divergence on ${label}`);
  }

  // V27-P1-03 & V27-P1-04 governed agent + bounds parity
  const baseAgent = {
    id: "triage",
    type: "agent",
    instructions: "Capture approved payment.",
    allowedTools: ["shopify_get_order", "shopify_capture_payment"],
    schemaHashes: { shopify_get_order: pinB, shopify_capture_payment: pinA },
    allowGovernedWrites: true,
    warrantRef: { $expr: "steps.approve.output.warrant" },
    sideEffects: "non_idempotent",
    idempotencyKey: { $expr: "trigger.id" },
    maxSteps: 4,
    timeoutMs: 30000,
    outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, additionalProperties: false },
  };
  const agentFlow = (agent, edges) => ({
    schema: "archway.flows.definition.v1",
    slug: "v27-agent-parity",
    title: "V27 Agent Parity",
    tenant: { connectProfileSlug: "store-primary" },
    trigger: { id: "start", type: "manual" },
    nodes: [
      {
        id: "approve",
        type: "approval",
        ledgerAction: "shopify.order.capture_payment",
        target: "ord_1",
        governedTool: "shopify_capture_payment",
        governedSchemaHash: pinA,
        governedArgs: { order_id: "ord_1" },
      },
      agent,
    ],
    edges,
  });
  const okEdges = [
    { from: "start", port: "out", to: "approve" },
    { from: "approve", port: "approved", to: "triage" },
  ];
  const { schemaHashes: _noHashes, ...agentWithoutHashes } = baseAgent;
  const { instructions: _noInstr, ...agentWithoutInstr } = baseAgent;

  for (const [label, agent, edges, expectedOk] of [
    ["valid governed agent", baseAgent, okEdges, true],
    ["missing governed write schemaHash pin", { ...baseAgent, schemaHashes: { shopify_get_order: pinB } }, okEdges, false],
    ["deleted schemaHashes object", agentWithoutHashes, okEdges, false],
    ["rejected port edge to governed agent", baseAgent, [{ from: "start", port: "out", to: "approve" }, { from: "approve", port: "rejected", to: "triage" }], false],
    ["expired port edge to governed agent", baseAgent, [{ from: "start", port: "out", to: "approve" }, { from: "approve", port: "expired", to: "triage" }], false],
    ["bypass edge to governed agent", baseAgent, [...okEdges, { from: "start", port: "out", to: "triage" }], false],
    ["maxSteps 26", { ...baseAgent, maxSteps: 26 }, okEdges, false],
    ["timeoutMs 50", { ...baseAgent, timeoutMs: 50 }, okEdges, false],
    ["missing instructions", agentWithoutInstr, okEdges, false],
    ["allowGovernedWrites string", { ...baseAgent, allowGovernedWrites: "true" }, okEdges, false],
    ["malformed read tool schemaHash", { ...baseAgent, schemaHashes: { shopify_get_order: "bad", shopify_capture_payment: pinA } }, okEdges, false],
  ]) {
    const flow = agentFlow(agent, edges);
    const tsRes = validateFlowDefinition(flow, { strict: true });
    const wasmRes = kernel.validateFlow(flow);
    assert.equal(tsRes.ok, expectedOk, `[TS] ${label}: ${JSON.stringify(tsRes.findings)}`);
    assert.equal(wasmRes.valid, expectedOk, `[WASM] ${label}: ${JSON.stringify(wasmRes.errors)}`);
    assert.equal(wasmRes.valid, tsRes.ok, `TS/WASM divergence on ${label}`);
  }

  // V27-P1-03 warranted agent_loop approved-port dominance parity
  const makeLoopFlow = edges => ({
    schema: "archway.flows.definition.v1",
    slug: "v27-loop-dominance-parity",
    title: "V27 Loop Dominance Parity",
    tenant: { connectProfileSlug: "store-primary" },
    trigger: { id: "start", type: "manual" },
    nodes: [
      {
        id: "approve",
        type: "approval",
        ledgerAction: "shopify.order.capture_payment",
        target: "ord_1",
        governedTool: "shopify_capture_payment",
        governedSchemaHash: pinA,
        governedArgs: { order_id: "ord_1" },
      },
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
            warrantRef: { $expr: "steps.approve.output.warrant" },
            schemaHash: pinA,
          },
        },
        maxTurns: 4,
        maxTokens: 2048,
        timeoutMs: 30000,
        outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, additionalProperties: false },
      },
    ],
    edges,
  });
  for (const [label, edges, expectedOk] of [
    ["approved port dominates agent_loop", okEdges, true],
    ["rejected port to agent_loop", [{ from: "start", port: "out", to: "approve" }, { from: "approve", port: "rejected", to: "triage" }], false],
    ["expired port to agent_loop", [{ from: "start", port: "out", to: "approve" }, { from: "approve", port: "expired", to: "triage" }], false],
    ["bypass edge to agent_loop", [...okEdges, { from: "start", port: "out", to: "triage" }], false],
  ]) {
    const flow = makeLoopFlow(edges);
    const tsRes = validateFlowDefinition(flow, { strict: true });
    const wasmRes = kernel.validateFlow(flow);
    assert.equal(tsRes.ok, expectedOk, `[TS] ${label}: ${JSON.stringify(tsRes.findings)}`);
    assert.equal(wasmRes.valid, expectedOk, `[WASM] ${label}: ${JSON.stringify(wasmRes.errors)}`);
    assert.equal(wasmRes.valid, tsRes.ok, `TS/WASM divergence on ${label}`);
  }
});

test("V28-P1-02 & V28-P2-01 cross-runtime TS vs WASM parity: dynamic governedTool pins, all 8 optional agent bounds, and static $expr instructions", async () => {
  const { validateFlowDefinition } = await loadTsConfigValidator();
  const pinRead = `sha256:${"a".repeat(64)}`;
  const pinWrite = `sha256:${"b".repeat(64)}`;
  const pinOther = `sha256:${"c".repeat(64)}`;

  const makeDynamicGovFlow = (approvalOverrides = {}, agentOverrides = {}, omitHashes = false) => {
    const agent = {
      id: "triage",
      type: "agent",
      instructions: "Inspect and capture.",
      allowedTools: ["shopify_get_order", "shopify_capture_payment"],
      ...(omitHashes ? {} : { schemaHashes: { shopify_get_order: pinRead, shopify_capture_payment: pinWrite } }),
      allowGovernedWrites: true,
      warrantRef: { $expr: "steps.approve.output.warrant" },
      sideEffects: "non_idempotent",
      idempotencyKey: { $expr: "trigger.id" },
      maxSteps: 4,
      timeoutMs: 30000,
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, additionalProperties: false },
      ...agentOverrides,
    };
    return {
      schema: "archway.flows.definition.v1",
      slug: "v28-dynamic-governed-parity",
      title: "V28 Dynamic Governed Parity",
      tenant: { connectProfileSlug: "store-primary" },
      trigger: { id: "start", type: "manual" },
      nodes: [
        {
          id: "approve",
          type: "approval",
          ledgerAction: "shopify.order.capture_payment",
          target: "ord_1",
          governedTool: { $expr: "trigger.tool" },
          governedArgs: { order_id: "ord_1" },
          ...approvalOverrides,
        },
        agent,
      ],
      edges: [
        { from: "start", port: "out", to: "approve" },
        { from: "approve", port: "approved", to: "triage" },
      ],
    };
  };

  for (const [label, flow, expectedOk] of [
    ["dynamic governedTool without schemaHashes", makeDynamicGovFlow({}, {}, true), false],
    ["dynamic governedTool with partial schemaHashes", makeDynamicGovFlow({}, { schemaHashes: { shopify_get_order: pinRead } }), false],
    ["dynamic governedTool with all allowedTools pinned", makeDynamicGovFlow(), true],
    ["dynamic governedTool + dynamic governedSchemaHash + full pins", makeDynamicGovFlow({ governedSchemaHash: { $expr: "trigger.schemaHash" } }), true],
    ["dynamic governedTool + matching static governedSchemaHash + full pins", makeDynamicGovFlow({ governedSchemaHash: pinWrite }), true],
    ["dynamic governedTool + mismatched static governedSchemaHash", makeDynamicGovFlow({ governedSchemaHash: pinOther }), false],
  ]) {
    const tsRes = validateFlowDefinition(flow, { strict: true });
    const wasmRes = kernel.validateFlow(flow);
    assert.equal(tsRes.ok, expectedOk, `[TS] ${label}: ${JSON.stringify(tsRes.findings)}`);
    assert.equal(wasmRes.valid, expectedOk, `[WASM] ${label}: ${JSON.stringify(wasmRes.errors)}`);
    assert.equal(wasmRes.valid, tsRes.ok, `TS/WASM divergence on ${label}`);
  }

  const makeAgentFlow = extra => ({
    schema: "archway.flows.definition.v1",
    slug: "v28-agent-bounds-parity",
    title: "V28 Agent Bounds Parity",
    tenant: { connectProfileSlug: "store-primary" },
    trigger: { id: "start", type: "manual" },
    nodes: [
      {
        id: "ag",
        type: "agent",
        instructions: "Inspect order.",
        allowedTools: ["shopify_get_order"],
        maxSteps: 4,
        timeoutMs: 30000,
        outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, additionalProperties: false },
        ...extra,
      },
    ],
    edges: [{ from: "start", port: "out", to: "ag" }],
  });

  for (const [label, extra, expectedOk] of [
    ["maxTotalTokens 1", { maxTotalTokens: 1 }, true],
    ["maxTotalTokens 250000", { maxTotalTokens: 250000 }, true],
    ["maxTotalTokens 0", { maxTotalTokens: 0 }, false],
    ["maxTotalTokens 250001", { maxTotalTokens: 250001 }, false],
    ["maxTotalTokens float", { maxTotalTokens: 1.5 }, false],
    ["maxOutputTokens 1", { maxOutputTokens: 1 }, true],
    ["maxOutputTokens 250000", { maxOutputTokens: 250000 }, true],
    ["maxOutputTokens 0", { maxOutputTokens: 0 }, false],
    ["maxOutputTokens 250001", { maxOutputTokens: 250001 }, false],
    ["maxToolOutputBytes 1", { maxToolOutputBytes: 1 }, true],
    ["maxToolOutputBytes 524288", { maxToolOutputBytes: 524288 }, true],
    ["maxToolOutputBytes 0", { maxToolOutputBytes: 0 }, false],
    ["maxToolOutputBytes 524289", { maxToolOutputBytes: 524289 }, false],
    ["maxToolCallsPerTurn 1", { maxToolCallsPerTurn: 1 }, true],
    ["maxToolCallsPerTurn 16", { maxToolCallsPerTurn: 16 }, true],
    ["maxToolCallsPerTurn 0", { maxToolCallsPerTurn: 0 }, false],
    ["maxToolCallsPerTurn 17", { maxToolCallsPerTurn: 17 }, false],
    ["temperature 0", { temperature: 0 }, true],
    ["temperature 2", { temperature: 2 }, true],
    ["temperature -0.1", { temperature: -0.1 }, false],
    ["temperature 3", { temperature: 3 }, false],
    ["model valid", { model: "gpt-4o-mini" }, true],
    ["model U+0085 NEL accepted", { model: "\u0085" }, true],
    ["model blank", { model: "   " }, false],
    ["model U+FEFF BOM rejected", { model: "\uFEFF" }, false],
    ["model number", { model: 42 }, false],
    ["preloadToolSchemas true", { preloadToolSchemas: true }, true],
    ["preloadToolSchemas false", { preloadToolSchemas: false }, true],
    ["preloadToolSchemas 1", { preloadToolSchemas: 1 }, false],
    ["preloadToolSchemas string", { preloadToolSchemas: "true" }, false],
    ["toolResultSecretPolicy redact", { toolResultSecretPolicy: "redact" }, true],
    ["toolResultSecretPolicy fail_closed", { toolResultSecretPolicy: "fail_closed" }, true],
    ["toolResultSecretPolicy xxx", { toolResultSecretPolicy: "xxx" }, false],
    ["toolResultSecretPolicy null", { toolResultSecretPolicy: null }, false],
    ["instructions static blank", { instructions: { $expr: "'   '" } }, false],
    ["instructions static BOM", { instructions: { $expr: "'\uFEFF'" } }, false],
    ["instructions static number", { instructions: { $expr: "42" } }, false],
    ["instructions dynamic expr", { instructions: { $expr: "trigger.instruction" } }, true],
  ]) {
    const flow = makeAgentFlow(extra);
    const tsRes = validateFlowDefinition(flow, { strict: true });
    const wasmRes = kernel.validateFlow(flow);
    assert.equal(tsRes.ok, expectedOk, `[TS] ${label}: ${JSON.stringify(tsRes.findings)}`);
    assert.equal(wasmRes.valid, expectedOk, `[WASM] ${label}: ${JSON.stringify(wasmRes.errors)}`);
    assert.equal(wasmRes.valid, tsRes.ok, `TS/WASM divergence on ${label}`);
  }
});
