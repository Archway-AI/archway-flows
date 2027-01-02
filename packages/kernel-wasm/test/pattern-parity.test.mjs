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
