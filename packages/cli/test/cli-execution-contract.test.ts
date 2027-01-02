import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { validateFlowDefinition } from '@archwayai/flows-config';
import { computeToolDigest, TOP25_CONNECTOR_PACK } from '@archwayai/flows-extensions';

const execFileAsync = promisify(execFile);

interface FlowContractVector {
  readonly id: string;
  readonly description: string;
  readonly flow: Record<string, unknown>;
  readonly expectValid: boolean;
  readonly expectedTsRules?: readonly string[];
  readonly cliValidate?: boolean;
  readonly simulation?: {
    readonly triggerPayload: unknown;
    readonly pinData?: Record<string, unknown>;
    readonly expectOk: boolean;
    readonly expectedError?: string;
    readonly expectInconclusive?: boolean;
    readonly expectedInconclusiveSteps?: readonly string[];
    readonly expectedSyntheticDeps?: readonly string[];
    readonly expectedReachedSteps?: readonly string[];
  };
}

interface ContractSuite {
  readonly schema: string;
  readonly flowValidationVectors: readonly FlowContractVector[];
}

const CLI_BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const FIXTURES_PATH = fileURLToPath(
  new URL('../../../tests/conformance/agent-execution-contract-vectors.json', import.meta.url),
);
const suite = JSON.parse(readFileSync(FIXTURES_PATH, 'utf8')) as ContractSuite;

async function runCompiledCli(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN, ...args], {
      env: { ...process.env, NO_COLOR: '1' },
      maxBuffer: 10 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

test('compiled CLI validate and test --dry-run --strict enforce shared agent execution contract vectors', async t => {
  assert.equal(suite.schema, 'archway.flows.agent-execution-contract-vectors.v1');
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-exec-contract-'));
  t.after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  // 1. Validate vectors via real CLI subprocesses (run in small concurrent batches for speed)
  const validateVectors = suite.flowValidationVectors.filter(v => v.cliValidate === true);
  assert.ok(validateVectors.length >= 30);

  const flowFiles = new Map<string, string>();
  for (const vector of suite.flowValidationVectors) {
    const flowPath = join(workDir, `${vector.id}.flow.json`);
    await writeFile(flowPath, JSON.stringify(vector.flow), 'utf8');
    flowFiles.set(vector.id, flowPath);
  }

  const batchSize = 8;
  for (let i = 0; i < validateVectors.length; i += batchSize) {
    const batch = validateVectors.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async vector => {
        const res = await runCompiledCli(['validate', flowFiles.get(vector.id)!, '--json']);
        const expectedExit = vector.expectValid ? 0 : 1;
        assert.equal(
          res.code,
          expectedExit,
          `[cli validate ${vector.id}] expected exit ${expectedExit}, got ${res.code}
stdout=${res.stdout}
stderr=${res.stderr}`,
        );
        const parsed = JSON.parse(res.stdout) as { ok: boolean; findings: Array<{ rule: string }> };
        assert.equal(parsed.ok, vector.expectValid, `[cli validate ${vector.id}] ok mismatch`);
        if (!vector.expectValid && vector.expectedTsRules) {
          const rules = new Set(parsed.findings.map(f => f.rule));
          for (const rule of vector.expectedTsRules) {
            assert.ok(rules.has(rule), `[cli validate ${vector.id}] expected rule ${rule}, got ${JSON.stringify([...rules])}`);
          }
        }
      }),
    );
  }

  // 2. Strict dry-run simulation vectors via real CLI subprocesses (`test --dry-run --strict`)
  const simVectors = suite.flowValidationVectors.filter(v => v.simulation !== undefined);
  assert.ok(simVectors.length >= 12);

  for (let i = 0; i < simVectors.length; i += batchSize) {
    const batch = simVectors.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async vector => {
        const payloadPath = join(workDir, `${vector.id}.payload.json`);
        await writeFile(payloadPath, JSON.stringify(vector.simulation!.triggerPayload), 'utf8');
        let targetFlowPath = flowFiles.get(vector.id)!;
        if (vector.simulation!.pinData) {
          const triggerId = (vector.flow.trigger as { id?: string } | undefined)?.id ?? 'start';
          const pinnedFlow = {
            ...vector.flow,
            pinData: {
              [triggerId]: vector.simulation!.triggerPayload,
              ...vector.simulation!.pinData,
            },
          };
          targetFlowPath = join(workDir, `${vector.id}.pinned.flow.json`);
          await writeFile(targetFlowPath, JSON.stringify(pinnedFlow), 'utf8');
        }
        const res = await runCompiledCli([
          'test',
          targetFlowPath,
          '--input',
          payloadPath,
          '--dry-run',
          '--strict',
        ]);
        const expectedExit = vector.simulation!.expectOk && vector.simulation!.expectInconclusive !== true ? 0 : 1;
        assert.equal(
          res.code,
          expectedExit,
          `[cli test --dry-run --strict ${vector.id}] expected exit ${expectedExit}, got ${res.code}
stdout=${res.stdout}
stderr=${res.stderr}`,
        );
        const parsed = JSON.parse(res.stdout) as {
          ok: boolean;
          simulatedDecisionPathVerified?: boolean;
          steps?: Array<{ nodeId: string; inconclusive?: boolean; dependsOnSyntheticSteps?: string[] }>;
          provenanceSummary?: { inconclusive?: string[] };
        };
        assert.equal(parsed.ok, vector.simulation!.expectOk, `[cli test ${vector.id}] ok mismatch`);
        if (vector.simulation!.expectOk) {
          const expectedVerified = vector.simulation!.expectInconclusive === true ? false : true;
          assert.equal(
            parsed.simulatedDecisionPathVerified,
            expectedVerified,
            `[cli test ${vector.id}] expected simulatedDecisionPathVerified=${expectedVerified}, got ${res.stdout}`,
          );
          if (vector.simulation!.expectInconclusive === true && vector.simulation!.expectedInconclusiveSteps) {
            const inc = parsed.provenanceSummary?.inconclusive ?? [];
            for (const stepId of vector.simulation!.expectedInconclusiveSteps) {
              assert.ok(
                inc.includes(stepId),
                `[cli test ${vector.id}] expected inconclusive step ${stepId}, got ${JSON.stringify(inc)}`,
              );
            }
          }
          if (vector.simulation!.expectedSyntheticDeps) {
            const deps = new Set((parsed.steps ?? []).flatMap(s => s.dependsOnSyntheticSteps ?? []));
            for (const depId of vector.simulation!.expectedSyntheticDeps) {
              assert.ok(
                deps.has(depId),
                `[cli test ${vector.id}] expected synthetic dep ${depId}, got ${JSON.stringify([...deps])}`,
              );
            }
          }
        } else if (vector.simulation!.expectedError) {
          assert.ok(
            res.stdout.includes(vector.simulation!.expectedError) || res.stderr.includes(vector.simulation!.expectedError),
            `[cli test ${vector.id}] expected ${vector.simulation!.expectedError} in output:
${res.stdout}
${res.stderr}`,
          );
        }
      }),
    );
  }
});

test('V30-P2-01: compiled CLI diff --fail-on-risk exits 2 on approval binding mutations and 0 on unchanged/cosmetic edits', async t => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-approval-diff-'));
  t.after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  const docAgent = suite.flowValidationVectors.find(v => v.id === 'doc_governed_agent_positive')?.flow;
  assert.ok(docAgent);
  const basePath = join(workDir, 'base.flow.json');
  await writeFile(basePath, JSON.stringify(docAgent), 'utf8');

  const riskyMutations: Array<readonly [string, (flow: Record<string, unknown>) => void]> = [
    ['amount', f => { ((f.nodes as Array<Record<string, unknown>>)[0]!.governedArgs as Record<string, unknown>).amount = '0.50'; }],
    ['target', f => { (f.nodes as Array<Record<string, unknown>>)[0]!.target = 'gid://shopify/Order/9999'; }],
    ['ledgerAction', f => { (f.nodes as Array<Record<string, unknown>>)[0]!.ledgerAction = 'shopify.order.noop'; }],
    ['expiresInSec', f => { (f.nodes as Array<Record<string, unknown>>)[0]!.expiresInSec = 7200; }],
  ];

  for (const [label, mutate] of riskyMutations) {
    const mutated = structuredClone(docAgent);
    mutate(mutated);
    const mutatedPath = join(workDir, `mutated-${label}.flow.json`);
    await writeFile(mutatedPath, JSON.stringify(mutated), 'utf8');
    const res = await runCompiledCli(['diff', basePath, mutatedPath, '--fail-on-risk', '--json']);
    assert.equal(
      res.code,
      2,
      `[cli diff ${label}] expected exit 2, got ${res.code}
stdout=${res.stdout}
stderr=${res.stderr}`,
    );
    const parsed = JSON.parse(res.stdout) as { riskFlags: Array<{ kind: string; target: string }> };
    assert.ok(
      parsed.riskFlags.some(f => f.kind === 'approval_gate_modified' && f.target === 'approve_capture'),
      `[cli diff ${label}] expected approval_gate_modified, got ${res.stdout}`,
    );
  }

  // V31-P2-01: Relocating expiresInSec/risk/currency/subject/amountCents into input must exit 2
  const richBase = structuredClone(docAgent);
  const richApproval = (richBase.nodes as Array<Record<string, unknown>>)[0]!;
  richApproval.risk = 'high';
  richApproval.currency = 'USD';
  richApproval.subject = 'Capture payment';
  richApproval.amountCents = 92000;
  const richBasePath = join(workDir, 'rich-base.flow.json');
  await writeFile(richBasePath, JSON.stringify(richBase), 'utf8');

  const relocationMutations: Array<readonly [string, (flow: Record<string, unknown>) => void]> = [
    ['expiresInSec-into-input', f => {
      const n = (f.nodes as Array<Record<string, unknown>>)[0]!;
      n.input = { ...(n.input as Record<string, unknown> | undefined), expiresInSec: 3600 };
      delete n.expiresInSec;
    }],
    ['risk-into-input', f => {
      const n = (f.nodes as Array<Record<string, unknown>>)[0]!;
      n.input = { ...(n.input as Record<string, unknown> | undefined), risk: 'high' };
      delete n.risk;
    }],
    ['currency-into-input', f => {
      const n = (f.nodes as Array<Record<string, unknown>>)[0]!;
      n.input = { ...(n.input as Record<string, unknown> | undefined), currency: 'USD' };
      delete n.currency;
    }],
    ['subject-into-input', f => {
      const n = (f.nodes as Array<Record<string, unknown>>)[0]!;
      n.input = { ...(n.input as Record<string, unknown> | undefined), subject: 'Capture payment' };
      delete n.subject;
    }],
    ['amountCents-into-input', f => {
      const n = (f.nodes as Array<Record<string, unknown>>)[0]!;
      n.input = { ...(n.input as Record<string, unknown> | undefined), amountCents: 92000 };
      delete n.amountCents;
    }],
  ];
  for (const [label, mutate] of relocationMutations) {
    const mutated = structuredClone(richBase);
    mutate(mutated);
    const mutatedPath = join(workDir, `reloc-${label}.flow.json`);
    await writeFile(mutatedPath, JSON.stringify(mutated), 'utf8');
    const res = await runCompiledCli(['diff', richBasePath, mutatedPath, '--fail-on-risk', '--json']);
    assert.equal(res.code, 2, `[cli diff ${label}] expected exit 2, got ${res.code}: ${res.stdout}`);
    const parsed = JSON.parse(res.stdout) as { riskFlags: Array<{ kind: string; target: string }> };
    assert.ok(
      parsed.riskFlags.some(f => f.kind === 'approval_gate_modified' && f.target === 'approve_capture'),
      `[cli diff ${label}] expected approval_gate_modified, got ${res.stdout}`,
    );
  }

  // Unchanged and purely cosmetic title/description changes must exit 0
  const cosmetic = structuredClone(docAgent);
  (cosmetic.nodes as Array<Record<string, unknown>>)[0]!.title = 'Updated Title';
  (cosmetic.nodes as Array<Record<string, unknown>>)[0]!.description = 'Updated Description';
  const cosmeticPath = join(workDir, 'cosmetic.flow.json');
  await writeFile(cosmeticPath, JSON.stringify(cosmetic), 'utf8');
  const cosmeticRes = await runCompiledCli(['diff', basePath, cosmeticPath, '--fail-on-risk', '--json']);
  assert.equal(cosmeticRes.code, 0, `[cli diff cosmetic] expected exit 0, got ${cosmeticRes.code}: ${cosmeticRes.stdout}`);

  // CLI diff --help documents approval_gate_modified
  const helpRes = await runCompiledCli(['diff', '--help']);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /approval_gate_modified/);
});

test('V31-P1-01: shipped shopify-webhook-high-risk-approval-capture passes unmutated and rejects mutated pinned capture amount', async t => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-shopify-warrant-'));
  t.after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  const examplePath = fileURLToPath(
    new URL('../../../examples/standalone/shopify-webhook-high-risk-approval-capture.flow.json', import.meta.url),
  );

  // 1. Unmutated shipped example passes strict dry-run with simulatedDecisionPathVerified: true and 0 external writes
  const validRes = await runCompiledCli(['test', examplePath, '--dry-run', '--strict']);
  assert.equal(validRes.code, 0, `unmutated example failed: stdout=${validRes.stdout}\nstderr=${validRes.stderr}`);
  const validJson = JSON.parse(validRes.stdout) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    executedExternalWrites: number;
  };
  assert.equal(validJson.ok, true);
  assert.equal(validJson.simulatedDecisionPathVerified, true);
  assert.equal(validJson.executedExternalWrites, 0);

  // 2. Mutate ONLY capture_payment.args.amount to "10.00" while keeping existing approval binding and capture output pin "920.00"
  const mutatedFlow = JSON.parse(readFileSync(examplePath, 'utf8')) as {
    nodes: Array<Record<string, unknown>>;
  };
  const captureNode = mutatedFlow.nodes.find(n => n.id === 'capture_payment');
  assert.ok(captureNode && typeof captureNode.args === 'object' && captureNode.args !== null);
  (captureNode.args as Record<string, unknown>).amount = '10.00';
  const mutatedPath = join(workDir, 'mutated-shopify-capture.flow.json');
  await writeFile(mutatedPath, JSON.stringify(mutatedFlow), 'utf8');

  const mutatedRes = await runCompiledCli(['test', mutatedPath, '--dry-run', '--strict']);
  assert.equal(mutatedRes.code, 1, `mutated capture_payment.args.amount MUST exit 1, got ${mutatedRes.code}: ${mutatedRes.stdout}`);
  const mutatedJson = JSON.parse(mutatedRes.stdout) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    error?: string;
  };
  assert.equal(mutatedJson.ok, false);
  assert.equal(mutatedJson.simulatedDecisionPathVerified, false);
  assert.match(mutatedRes.stdout, /WARRANT_BINDING_MISMATCH/);
});

test('V30-P2-02: 88-tool registry descriptors reject stale governed pins in both TS validator and compiled WASM kernel', async () => {
  const allTools = TOP25_CONNECTOR_PACK.flatMap(pack => pack.tools);
  assert.equal(allTools.length, 88, `expected 88 tools in TOP25_CONNECTOR_PACK, got ${allTools.length}`);

  const tsToolSchemas = new Map(
    allTools.map(tool => [
      tool.name,
      {
        name: tool.name,
        schemaHash: computeToolDigest(tool),
        inputSchema: tool.inputSchema ?? { type: 'object' },
        readOnly: tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true,
        idempotent: tool.annotations?.idempotentHint === true && tool.annotations?.destructiveHint !== true,
        nonIdempotent: tool.annotations?.destructiveHint === true,
      },
    ]),
  );
  const wasmDescriptors = Object.fromEntries(allTools.map(tool => [tool.name, tool]));
  const wasmMod = await import('../../kernel-wasm/dist/index.js');

  const docAgent = suite.flowValidationVectors.find(v => v.id === 'doc_governed_agent_positive')?.flow;
  const docLoop = suite.flowValidationVectors.find(v => v.id === 'doc_warranted_agent_loop_positive')?.flow;
  assert.ok(docAgent && docLoop);

  // Positive controls: both documented governed workflows validate cleanly against the 88-tool registry
  for (const [label, flow] of [['doc_governed_agent_positive', docAgent], ['doc_warranted_agent_loop_positive', docLoop]] as const) {
    const tsValid = validateFlowDefinition(flow, { strict: true, toolSchemas: tsToolSchemas });
    assert.equal(tsValid.ok, true, `[TS 88-tool ${label}] ${JSON.stringify(tsValid.findings)}`);
    const wasmValid = await wasmMod.validateFlowWithSchemas(flow, wasmDescriptors, { strictTools: true });
    assert.equal(wasmValid.valid, true, `[WASM 88-tool ${label}] ${JSON.stringify(wasmValid.errors)}`);
  }

  // Negative controls: mutating both approval and agent/agent_loop pins to a well-formed stale SHA-256 fails in BOTH TS and WASM
  const staleDigest = `sha256:${'f'.repeat(64)}`;
  const staleAgent = structuredClone(docAgent);
  (staleAgent.nodes as Array<Record<string, unknown>>)[0]!.governedSchemaHash = staleDigest;
  ((staleAgent.nodes as Array<Record<string, unknown>>)[1]!.schemaHashes as Record<string, unknown>).shopify_capture_payment = staleDigest;

  const staleLoop = structuredClone(docLoop);
  (staleLoop.nodes as Array<Record<string, unknown>>)[0]!.governedSchemaHash = staleDigest;
  (((staleLoop.nodes as Array<Record<string, unknown>>)[1]!.warrants as Record<string, Record<string, unknown>>).shopify_capture_payment)!.schemaHash = staleDigest;

  for (const [label, flow] of [['stale_governed_agent', staleAgent], ['stale_warranted_agent_loop', staleLoop]] as const) {
    const tsInvalid = validateFlowDefinition(flow, { strict: true, toolSchemas: tsToolSchemas });
    assert.equal(tsInvalid.ok, false, `[TS 88-tool ${label}] expected rejection`);
    assert.ok(
      tsInvalid.findings.some(f => f.rule === 'SCHEMA_HASH_MISMATCH'),
      `[TS 88-tool ${label}] expected SCHEMA_HASH_MISMATCH, got ${JSON.stringify(tsInvalid.findings)}`,
    );
    const wasmInvalid = await wasmMod.validateFlowWithSchemas(flow, wasmDescriptors, { strictTools: true });
    assert.equal(wasmInvalid.valid, false, `[WASM 88-tool ${label}] expected rejection`);
    assert.ok(
      wasmInvalid.errors.some(e => e.code === 'SCHEMA_HASH_MISMATCH'),
      `[WASM 88-tool ${label}] expected SCHEMA_HASH_MISMATCH, got ${JSON.stringify(wasmInvalid.errors)}`,
    );
  }
});
