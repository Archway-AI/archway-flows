import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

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
    readonly expectOk: boolean;
    readonly expectedError?: string;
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
        const res = await runCompiledCli([
          'test',
          flowFiles.get(vector.id)!,
          '--input',
          payloadPath,
          '--dry-run',
          '--strict',
        ]);
        const expectedExit = vector.simulation!.expectOk ? 0 : 1;
        assert.equal(
          res.code,
          expectedExit,
          `[cli test --dry-run --strict ${vector.id}] expected exit ${expectedExit}, got ${res.code}
stdout=${res.stdout}
stderr=${res.stderr}`,
        );
        const parsed = JSON.parse(res.stdout) as { ok: boolean; simulatedDecisionPathVerified?: boolean };
        assert.equal(parsed.ok, vector.simulation!.expectOk, `[cli test ${vector.id}] ok mismatch`);
        if (vector.simulation!.expectOk) {
          assert.equal(parsed.simulatedDecisionPathVerified, true, `[cli test ${vector.id}] expected verified path`);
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
