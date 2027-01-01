/**
 * End-to-end behavioral test for scripts/scaffold-connector.mjs.
 * Scaffolds a fresh connector into os.tmpdir(), loads its generated descriptor
 * and handler exports via Node, verifies connect-tool-digest/v1 schemaHash parity
 * against @archwayai/flows-extensions, and executes the generated contract test suite.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeToolDigest, matchesJsonSchema } from '../packages/extensions/dist/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCAFFOLD_SCRIPT = path.join(ROOT, 'scripts', 'scaffold-connector.mjs');

test('scaffold-connector generates a runnable closed-schema connector with exact schemaHash parity and passing contract tests', () => {
  const outDir = mkdtempSync(path.join(tmpdir(), 'flows-scaffold-e2e-'));
  try {
    const run = spawnSync(
      process.execPath,
      [
        SCAFFOLD_SCRIPT,
        '--provider',
        'acme_erp',
        '--display-name',
        'Acme ERP',
        '--out',
        outDir,
        '--base-url',
        'https://api.acme-erp.example.com/v1',
        '--auth',
        'api_key',
        '--category',
        'operations',
      ],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.equal(run.status, 0, `Scaffold CLI failed:\n${run.stderr || run.stdout}`);
    const output = JSON.parse(run.stdout);
    assert.equal(output.ok, true);
    assert.equal(output.provider, 'acme_erp');
    assert.equal(output.files.length, 3);
    for (const file of output.files) {
      assert.equal(existsSync(file), true, `Missing generated file: ${file}`);
    }

    // Load generated descriptor & handler module exports in the temp directory
    const inspectRun = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          "import { ACME_ERP_CONNECTOR_DESCRIPTOR } from './acme_erp.descriptor.mjs';",
          "import { createAcmeErpHandlers } from './acme_erp.connector.mjs';",
          'const handlers = createAcmeErpHandlers({});',
          'console.log(JSON.stringify({ descriptor: ACME_ERP_CONNECTOR_DESCRIPTOR, handlerKeys: Object.keys(handlers).sort() }));',
        ].join('\n'),
      ],
      { cwd: outDir, encoding: 'utf8' },
    );
    assert.equal(inspectRun.status, 0, `Generated modules failed to load:\n${inspectRun.stderr || inspectRun.stdout}`);
    const { descriptor, handlerKeys } = JSON.parse(inspectRun.stdout);

    assert.equal(descriptor.slug, 'acme_erp');
    assert.equal(descriptor.name, 'Acme ERP');
    assert.equal(descriptor.category, 'operations');
    assert.equal(descriptor.authKind, 'api_key');
    assert.equal(descriptor.tools.length, 2);
    assert.deepEqual(handlerKeys, ['acme_erp_create_record', 'acme_erp_get_record']);

    // Cross-check generated schemaHash byte-for-byte against @archwayai/flows-extensions
    for (const tool of descriptor.tools) {
      const canonicalHash = computeToolDigest({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        annotations: tool.annotations,
      });
      assert.equal(
        tool.schemaHash,
        canonicalHash,
        `schemaHash drift on ${tool.name}: generated ${tool.schemaHash} vs @archwayai/flows-extensions ${canonicalHash}`,
      );
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(tool.outputSchema.additionalProperties, false);
      assert.deepEqual(
        Object.keys(tool.annotations).sort(),
        ['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint'],
      );
    }

    assert.equal(
      matchesJsonSchema(
        { record_id: 'rec_1', status: 'active', external_id: 'ext_1' },
        descriptor.tools[0].outputSchema,
      ),
      true,
    );

    // Execute the generated behavioral contract test suite inside os.tmpdir()
    const generatedTestRun = spawnSync(
      process.execPath,
      ['--test', path.join(outDir, 'acme_erp.test.mjs')],
      { cwd: outDir, encoding: 'utf8' },
    );
    assert.equal(
      generatedTestRun.status,
      0,
      `Generated contract tests failed:\n${generatedTestRun.stdout}\n${generatedTestRun.stderr}`,
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('scaffold-connector rejects invalid provider slugs and non-HTTPS base URLs fail-closed', () => {
  const outDir = mkdtempSync(path.join(tmpdir(), 'flows-scaffold-neg-'));
  try {
    for (const badArgs of [
      ['--provider', '../escape', '--display-name', 'Bad', '--out', outDir],
      ['--provider', 'UpperCase', '--display-name', 'Bad', '--out', outDir],
      ['--provider', 'valid_slug', '--display-name', 'Bad URL', '--out', outDir, '--base-url', 'http://insecure.example.com'],
    ]) {
      const res = spawnSync(process.execPath, [SCAFFOLD_SCRIPT, ...badArgs], { cwd: ROOT, encoding: 'utf8' });
      assert.notEqual(res.status, 0, `Expected failure for args: ${badArgs.join(' ')}`);
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('scaffold-connector refuses to overwrite existing files by default and leaves customized files byte-for-byte intact', () => {
  const outDir = mkdtempSync(path.join(tmpdir(), 'flows-scaffold-overwrite-'));
  try {
    const baseArgs = [
      SCAFFOLD_SCRIPT,
      '--provider',
      'acme_erp',
      '--display-name',
      'Acme ERP',
      '--out',
      outDir,
    ];

    // Partial collision: only one of the three target files exists -> zero other files created
    const connectorPath = path.join(outDir, 'acme_erp.connector.mjs');
    const customPartialContent = '// custom contributor edits - do not clobber\nexport const sentinel = 42;\n';
    writeFileSync(connectorPath, customPartialContent, 'utf8');

    const partialRefusal = spawnSync(process.execPath, baseArgs, { cwd: ROOT, encoding: 'utf8' });
    assert.notEqual(partialRefusal.status, 0, 'Expected refusal on existing single target file without --force');
    assert.match(partialRefusal.stderr, /Refusing to overwrite existing scaffold file/);
    assert.match(partialRefusal.stderr, /acme_erp\.connector\.mjs/);
    assert.match(partialRefusal.stderr, /--force/);
    assert.equal(readFileSync(connectorPath, 'utf8'), customPartialContent);
    assert.equal(existsSync(path.join(outDir, 'acme_erp.descriptor.mjs')), false);
    assert.equal(existsSync(path.join(outDir, 'acme_erp.test.mjs')), false);

    // Full generation with --force overwrites cleanly
    const forceFirst = spawnSync(process.execPath, [...baseArgs, '--force'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(forceFirst.status, 0, `Expected --force overwrite to succeed:\n${forceFirst.stderr || forceFirst.stdout}`);

    // Customize generated file, then re-run without --force -> fails closed and preserves custom bytes
    const customFullContent = readFileSync(connectorPath, 'utf8') + '\n// contributor customization marker\n';
    writeFileSync(connectorPath, customFullContent, 'utf8');

    const rerunRefusal = spawnSync(process.execPath, baseArgs, { cwd: ROOT, encoding: 'utf8' });
    assert.notEqual(rerunRefusal.status, 0, 'Expected rerun without --force to fail closed');
    assert.match(rerunRefusal.stderr, /--force/);
    assert.equal(readFileSync(connectorPath, 'utf8'), customFullContent);

    // Re-run with --force succeeds, overwrites cleanly, and generated tests pass
    const rerunForce = spawnSync(process.execPath, [...baseArgs, '--force'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(rerunForce.status, 0, `Expected rerun with --force to succeed:\n${rerunForce.stderr || rerunForce.stdout}`);
    assert.equal(readFileSync(connectorPath, 'utf8').includes('// contributor customization marker'), false);

    const generatedTestRun = spawnSync(
      process.execPath,
      ['--test', path.join(outDir, 'acme_erp.test.mjs')],
      { cwd: outDir, encoding: 'utf8' },
    );
    assert.equal(
      generatedTestRun.status,
      0,
      `Generated tests failed after --force overwrite:\n${generatedTestRun.stdout}\n${generatedTestRun.stderr}`,
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
