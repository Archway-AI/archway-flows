import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { scanRawSecrets } from '@archwayai/flows-config';
import { runCli, type CliIo } from '../dist/index.js';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI_BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const CORPUS_DIR = join(REPO_ROOT, 'examples', 'migration-corpus');

function capture(overrides: Partial<CliIo> = {}) {
  let stdout = '';
  let stderr = '';
  const io: CliIo = {
    stdout: text => { stdout += text; },
    stderr: text => { stderr += text; },
    env: {},
    ...overrides,
  };
  return { io, out: () => stdout, err: () => stderr };
}

test('init --from-shopify scaffolds a complete validated project, runs zero-write dry-run, and test --payload passes on first run', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-init-shopify-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  const sourcePath = join(CORPUS_DIR, 'shopify', '01-vip-order-tag-and-slack.flow');
  const projectDir = join(workDir, 'vip-project');

  const res = capture({ cwd: workDir });
  assert.equal(
    await runCli(['init', '--from-shopify', sourcePath, '--dir', projectDir, '--profile', 'acme-store'], res.io),
    0,
    res.err(),
  );
  assert.match(res.out(), /Scaffolded Archway Flows project from Shopify Flow "VIP Order Tag and Slack Alert"/);
  assert.match(res.out(), /Validation: PASS/);
  assert.match(res.out(), /Dry-run simulation: PASS \(.*0 external writes, simulatedDecisionPathVerified=true, liveProviderVerified=false\)/);
  assert.match(res.out(), /Next steps:/);
  assert.match(res.out(), /archway-flows test .* --payload .* --dry-run/);

  const flowPath = join(projectDir, 'flows', 'vip-order-tag-and-slack-alert.flow.json');
  const configPath = join(projectDir, 'archway.flows.config.json');
  const fixturePath = join(projectDir, 'fixtures', 'vip-order-tag-and-slack-alert.trigger.json');
  const guardPath = join(projectDir, '.github', 'workflows', 'flows-guard.yml');

  const flowDoc = JSON.parse(await readFile(flowPath, 'utf8')) as {
    schema: string;
    slug: string;
    tenant: { connectProfileSlug: string };
    trigger: { type: string; provider: string; topic: string };
  };
  assert.equal(flowDoc.schema, 'archway.flows.definition.v1');
  assert.equal(flowDoc.slug, 'vip-order-tag-and-slack-alert');
  assert.equal(flowDoc.tenant.connectProfileSlug, 'acme-store');
  assert.equal(flowDoc.trigger.provider, 'shopify');

  const configDoc = JSON.parse(await readFile(configPath, 'utf8')) as {
    schema: string;
    resources: { flows: Array<{ slug: string }> };
  };
  assert.equal(configDoc.schema, 'archway.flows.config.v1');
  assert.equal(configDoc.resources.flows[0]?.slug, 'vip-order-tag-and-slack-alert');

  const fixtureDoc = JSON.parse(await readFile(fixturePath, 'utf8')) as {
    provider: string;
    eventType: string;
    deliveryId: string;
    shopDomain: string;
    receivedAt: string;
    verified: boolean;
    payload: Record<string, unknown>;
  };
  assert.equal(fixtureDoc.provider, 'shopify');
  assert.equal(fixtureDoc.eventType, 'orders/create');
  assert.equal(fixtureDoc.verified, true);
  assert.ok(fixtureDoc.deliveryId.length > 0);
  assert.ok(fixtureDoc.shopDomain.endsWith('.myshopify.com'));
  assert.equal(typeof fixtureDoc.receivedAt, 'string');
  assert.equal(typeof fixtureDoc.payload, 'object');

  const guardYaml = await readFile(guardPath, 'utf8');
  assert.match(guardYaml, /uses: Archway-AI\/archway-flows\/\.github\/actions\/flow-diff-guard@v0\.2\.0/);
  assert.match(guardYaml, /fail-on-risk: 'true'/);

  // Validate scaffolded config pack
  const valRes = capture({ cwd: workDir });
  assert.equal(await runCli(['validate', configPath], valRes.io), 0);
  assert.deepEqual(JSON.parse(valRes.out()), { ok: true, findings: [] });

  // First-run test --payload --dry-run --strict works immediately
  const testRes = capture({ cwd: workDir });
  assert.equal(await runCli(['test', flowPath, '--payload', fixturePath, '--dry-run', '--strict'], testRes.io), 0, testRes.err());
  const simPayload = JSON.parse(testRes.out()) as {
    ok: boolean;
    executedExternalWrites: number;
    simulatedDecisionPathVerified: boolean;
    liveProviderVerified: boolean;
  };
  assert.equal(simPayload.ok, true);
  assert.equal(simPayload.executedExternalWrites, 0);
  assert.equal(simPayload.simulatedDecisionPathVerified, true);
  assert.equal(simPayload.liveProviderVerified, false);

  // Refuses silent overwrite without --force
  await writeFile(configPath, '{"sentinel":true}\n');
  const blockedOverwrite = capture({ cwd: workDir });
  assert.equal(await runCli(['init', '--from-shopify', sourcePath, '--dir', projectDir], blockedOverwrite.io), 1);
  assert.match(JSON.parse(blockedOverwrite.err()).error, /Refusing to overwrite existing file/);
  assert.equal(await readFile(configPath, 'utf8'), '{"sentinel":true}\n');

  // Allows overwrite with --force, supports --guard-ref, --skip-test, and --json
  const forcedJson = capture({ cwd: workDir });
  assert.equal(
    await runCli(
      ['init', '--from-shopify', sourcePath, '--dir', projectDir, '--guard-ref', 'main', '--force', '--skip-test', '--json'],
      forcedJson.io,
    ),
    0,
    forcedJson.err(),
  );
  const jsonSummary = JSON.parse(forcedJson.out()) as {
    ok: boolean;
    source: string;
    slug: string;
    dryRun: { ran: boolean; skippedReason?: string };
    files: { guardWorkflow: string };
  };
  assert.equal(jsonSummary.ok, true);
  assert.equal(jsonSummary.source, 'shopify');
  assert.equal(jsonSummary.dryRun.ran, false);
  assert.equal(jsonSummary.dryRun.skippedReason, 'skip_test_flag');
  const mainGuardYaml = await readFile(guardPath, 'utf8');
  assert.match(mainGuardYaml, /flow-diff-guard@main/);

  // Rejects unsafe --guard-ref
  const badRef = capture({ cwd: workDir });
  assert.equal(await runCli(['init', '--from-shopify', sourcePath, '--dir', join(workDir, 'bad'), '--guard-ref', '../evil'], badRef.io), 1);
  assert.match(JSON.parse(badRef.err()).error, /--guard-ref must be a valid git ref/);

  // Default directory (when --dir omitted) creates ./<slug> inside cwd
  const defaultDirRes = capture({ cwd: workDir });
  assert.equal(await runCli(['init', '--from-shopify', sourcePath, '--slug', 'default-dir-flow', '--json'], defaultDirRes.io), 0);
  const defaultSummary = JSON.parse(defaultDirRes.out()) as { dir: string; ok: boolean };
  assert.equal(defaultSummary.ok, true);
  assert.equal(defaultSummary.dir, join(workDir, 'default-dir-flow'));
  assert.ok(statSync(join(workDir, 'default-dir-flow', 'archway.flows.config.json')).isFile());
});

test('init --from-n8n scaffolds batch loops and JS code flows with passing zero-write dry-run', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-init-n8n-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  for (const fixtureFile of ['10-explicit-foreach-batch-loop.json', '11-js-code-node-transform.json']) {
    const sourcePath = join(CORPUS_DIR, 'n8n', fixtureFile);
    const outDir = join(workDir, fixtureFile.replace(/\.json$/, ''));
    const res = capture({ cwd: workDir });
    assert.equal(await runCli(['init', '--from-n8n', sourcePath, '--dir', outDir, '--json'], res.io), 0, `${fixtureFile}: ${res.err()}`);
    const summary = JSON.parse(res.out()) as {
      ok: boolean;
      source: string;
      files: { flow: string; config: string; fixture: string; guardWorkflow: string };
      validation: { ok: boolean };
      dryRun: { ran: boolean; ok: boolean; executedExternalWrites: number; simulatedDecisionPathVerified: boolean };
    };
    assert.equal(summary.ok, true, fixtureFile);
    assert.equal(summary.source, 'n8n', fixtureFile);
    assert.equal(summary.validation.ok, true, fixtureFile);
    assert.equal(summary.dryRun.ran, true, fixtureFile);
    assert.equal(summary.dryRun.ok, true, fixtureFile);
    assert.equal(summary.dryRun.executedExternalWrites, 0, fixtureFile);
    assert.equal(summary.dryRun.simulatedDecisionPathVerified, true, fixtureFile);

    const testRun = capture({ cwd: workDir });
    assert.equal(
      await runCli(['test', summary.files.flow, '--payload', summary.files.fixture, '--dry-run'], testRun.io),
      0,
      `${fixtureFile} test --payload`,
    );
    assert.equal(JSON.parse(testRun.out()).ok, true, fixtureFile);
  }
});

test('init --from-shopify and --from-n8n report migration blockers with actionable hints instead of crashing', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-init-blockers-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  const shopifyBlockerPath = join(CORPUS_DIR, 'shopify', '03-payment-capture-shop-money-blocker.flow');
  const shopifyRes = capture({ cwd: workDir });
  assert.equal(
    await runCli(['init', '--from-shopify', shopifyBlockerPath, '--dir', join(workDir, 'shopify-blocked')], shopifyRes.io),
    0,
  );
  assert.match(shopifyRes.out(), /Dry-run simulation: SKIPPED \(unresolved migration blockers/);
  assert.match(shopifyRes.out(), /Migration blockers \(1\)/);
  assert.match(shopifyRes.out(), /Hint:/);

  const n8nBlockerPath = join(CORPUS_DIR, 'n8n', '12-unsupported-node-durable-blocker.json');
  const n8nRes = capture({ cwd: workDir });
  assert.equal(
    await runCli(['init', '--from-n8n', n8nBlockerPath, '--dir', join(workDir, 'n8n-blocked'), '--json'], n8nRes.io),
    0,
  );
  const n8nJson = JSON.parse(n8nRes.out()) as {
    ok: boolean;
    migrationStatus: string;
    blockers: Array<{ nodeId: string; kind: string; hint: string }>;
    dryRun: { ran: boolean; skippedReason: string };
  };
  assert.equal(n8nJson.ok, true);
  assert.equal(n8nJson.migrationStatus, 'partial');
  assert.equal(n8nJson.blockers.length, 1);
  assert.equal(n8nJson.blockers[0]?.kind, 'placeholder');
  assert.match(n8nJson.blockers[0]?.hint ?? '', /Replace placeholder node/);
  assert.equal(n8nJson.dryRun.ran, false);
  assert.equal(n8nJson.dryRun.skippedReason, 'migration_blockers');

  // Refuses raw secret in Shopify source export without writing anything
  const rawSecret = `${'sk_live'}_${'0123456789abcdef0123456789abcdef'}`;
  const leakySource = join(workDir, 'leaky.flow');
  await writeFile(leakySource, JSON.stringify({
    name: `Leaky ${rawSecret}`,
    trigger: { type: 'order_created' },
    steps: [{ id: 'n', type: 'ACTION', action: 'send_slack_message', properties: { channel: 'ops', message: rawSecret } }],
  }));
  const leakyOutDir = join(workDir, 'leaky-out');
  const leakyRes = capture({ cwd: workDir });
  assert.equal(await runCli(['init', '--from-shopify', leakySource, '--dir', leakyOutDir, '--json'], leakyRes.io), 1);
  assert.equal(leakyRes.out().includes(rawSecret), false);
  assert.equal(leakyRes.err().includes(rawSecret), false);
  assert.equal(JSON.parse(leakyRes.out()).error, 'raw_secrets_forbidden');
});

test('init --mcp-client generates verified secret-free MCP configs for claude, cursor, and codex in standalone and estate modes', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-mcp-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  const sensitiveEnv = {
    ARCHWAY_FLOWS_TOKEN: `${'sk_live'}_${'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'}`,
    COMMERCE_MCP_TOKEN: `${'sk_live'}_${'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'}`,
    ARCHWAY_CONNECT_TOKEN: `${'sk_live'}_${'cccccccccccccccccccccccccccccccc'}`,
  };

  // Claude standalone
  const claudeStandalone = capture({ cwd: workDir, env: sensitiveEnv });
  assert.equal(await runCli(['init', '--mcp-client', 'claude'], claudeStandalone.io), 0);
  const claudeCfg = JSON.parse(claudeStandalone.out()) as {
    mcpServers: Record<string, { type: string; url: string; headers: { Authorization: string } }>;
  };
  assert.equal(claudeCfg.mcpServers['archway-commerce-mcp']?.type, 'http');
  assert.equal(claudeCfg.mcpServers['archway-commerce-mcp']?.url, 'http://127.0.0.1:4105/api/mcp');
  assert.equal(claudeCfg.mcpServers['archway-commerce-mcp']?.headers.Authorization, 'Bearer ${COMMERCE_MCP_TOKEN}');
  assert.equal(claudeCfg.mcpServers['archway-flows']?.url, 'http://127.0.0.1:4101/v1/mcp/control-plane');
  assert.equal(claudeCfg.mcpServers['archway-flows']?.headers.Authorization, 'Bearer ${ARCHWAY_FLOWS_TOKEN}');
  assert.equal(scanRawSecrets(claudeStandalone.out()).length, 0);
  for (const rawVal of Object.values(sensitiveEnv)) {
    assert.equal(claudeStandalone.out().includes(rawVal), false);
    assert.equal(claudeStandalone.err().includes(rawVal), false);
  }

  // Cursor estate written to --out nested path
  const cursorOutPath = join(workDir, '.cursor', 'mcp.json');
  const cursorEstate = capture({ cwd: workDir, env: sensitiveEnv });
  assert.equal(
    await runCli(['init', '--mcp-client', 'cursor', '--mode', 'estate', '--out', cursorOutPath, '--json'], cursorEstate.io),
    0,
  );
  const cursorPayload = JSON.parse(cursorEstate.out()) as {
    ok: boolean;
    client: string;
    mode: string;
    estateInteroperability: { connectUrlEnv: string; actionLedgerUrlEnv: string };
  };
  assert.equal(cursorPayload.ok, true);
  assert.equal(cursorPayload.client, 'cursor');
  assert.equal(cursorPayload.mode, 'estate');
  assert.equal(cursorPayload.estateInteroperability.connectUrlEnv, 'ARCHWAY_CONNECT_URL');
  assert.equal(cursorPayload.estateInteroperability.actionLedgerUrlEnv, 'ACTION_LEDGER_URL');
  const writtenCursor = JSON.parse(await readFile(cursorOutPath, 'utf8')) as {
    mcpServers: Record<string, { url: string; headers: { Authorization: string } }>;
  };
  assert.equal(writtenCursor.mcpServers['archway-commerce-mcp']?.url, '${env:ARCHWAY_CONNECT_URL}');
  assert.equal(writtenCursor.mcpServers['archway-commerce-mcp']?.headers.Authorization, 'Bearer ${env:ARCHWAY_CONNECT_TOKEN}');
  assert.equal(writtenCursor.mcpServers['archway-flows']?.headers.Authorization, 'Bearer ${env:ARCHWAY_FLOWS_TOKEN}');

  // Refuses overwriting --out without --force; succeeds with --force
  const noForceCursor = capture({ cwd: workDir });
  assert.equal(await runCli(['init', '--mcp-client', 'cursor', '--out', cursorOutPath], noForceCursor.io), 1);
  assert.match(JSON.parse(noForceCursor.err()).error, /Refusing to overwrite existing file/);
  const forceCursor = capture({ cwd: workDir });
  assert.equal(await runCli(['init', '--mcp-client', 'cursor', '--out', cursorOutPath, '--force'], forceCursor.io), 0);

  // Codex standalone & estate TOML
  const codexStandalone = capture({ cwd: workDir, env: sensitiveEnv });
  assert.equal(await runCli(['init', '--mcp-client', 'codex', '--api', 'https://flows.acme.example'], codexStandalone.io), 0);
  assert.match(codexStandalone.out(), /\[mcp_servers\.archway_commerce\]/);
  assert.match(codexStandalone.out(), /url = "http:\/\/127\.0\.0\.1:4105\/api\/mcp"/);
  assert.match(codexStandalone.out(), /bearer_token_env_var = "COMMERCE_MCP_TOKEN"/);
  assert.match(codexStandalone.out(), /\[mcp_servers\.archway_flows\]/);
  assert.match(codexStandalone.out(), /url = "https:\/\/flows\.acme\.example\/v1\/mcp\/control-plane"/);
  assert.match(codexStandalone.out(), /bearer_token_env_var = "ARCHWAY_FLOWS_TOKEN"/);

  const codexEstate = capture({ cwd: workDir, env: sensitiveEnv });
  assert.equal(await runCli(['init', '--mcp-client', 'codex', '--mode', 'estate'], codexEstate.io), 0);
  assert.match(codexEstate.out(), /ARCHWAY_CONNECT_URL/);
  assert.match(codexEstate.out(), /ACTION_LEDGER_URL/);
  assert.match(codexEstate.out(), /bearer_token_env_var = "ARCHWAY_CONNECT_TOKEN"/);
  assert.equal(scanRawSecrets(codexEstate.out()).length, 0);

  // Rejects raw --token, invalid client, invalid mode, and mutually exclusive init modes
  for (const [argv, pattern] of [
    [['init', '--mcp-client', 'claude', '--token', 'raw_secret'], /--token is not supported/],
    [['init', '--mcp-client', 'vscode'], /--mcp-client must be claude, cursor, or codex/],
    [['init', '--mcp-client', 'claude', '--mode', 'cloud'], /--mode must be standalone or estate/],
    [['init', '--mcp-client', 'claude', '--from-shopify', 'a.flow'], /mutually exclusive/],
  ] as Array<[string[], RegExp]>) {
    const failed = capture({ cwd: workDir });
    assert.equal(await runCli(argv, failed.io), 1, argv.join(' '));
    assert.match(JSON.parse(failed.err()).error, pattern, argv.join(' '));
  }
});

test('doctor inspects local ports, Docker daemon, .env hygiene, and --fix safely enforces chmod 0600 without clobbering configs', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-doctor-fix-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  // Bind an ephemeral loopback port to test real TCP port detection
  const listener = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolvePromise);
  });
  t.after(async () => {
    await new Promise<void>(resolvePromise => listener.close(() => resolvePromise()));
  });
  const addr = listener.address();
  assert.ok(addr && typeof addr === 'object');
  const busyPort = addr.port;

  // Prepare .env with permissive 0644 mode and partial keys
  const envPath = join(workDir, '.env');
  const envContent = 'ARCHWAY_FLOWS_TOKEN=local_test_placeholder_token_value\nFLOWS_API_PORT=4101\n';
  await writeFile(envPath, envContent);
  if (process.platform !== 'win32') {
    await chmod(envPath, 0o644);
  }
  const existingConfigPath = join(workDir, 'archway.flows.config.json');
  const existingConfigBody = '{"sentinel":"keep-existing"}\n';
  await writeFile(existingConfigPath, existingConfigBody);

  // Doctor WITHOUT --fix: detects busy port, docker daemon stopped, permissive .env, missing keys, and does NOT mutate .env
  const beforeFix = capture({
    cwd: workDir,
    env: { PATH: process.env.PATH ?? '', FLOWS_API_PORT: String(busyPort) },
    doctorProbes: {
      checkDockerDaemon: async () => ({
        checked: true,
        running: false,
        required: false,
        reason: 'daemon_not_running',
      }),
    },
  });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--json'], beforeFix.io), 0);
  const beforeReport = JSON.parse(beforeFix.out()) as {
    ok: boolean;
    ports: Array<{ service: string; port: number; status: string }>;
    dockerDaemon: { checked: boolean; running: boolean };
    envFile: { exists: boolean; permissionsOk: boolean | null; mode: string | null; missingRequiredKeys: string[] };
    remediations: Array<{ id: string; command?: string; autoFixable?: boolean }>;
    fixesApplied: unknown[];
  };
  assert.equal(beforeReport.ok, true);
  const apiPortReport = beforeReport.ports.find(p => p.service === 'api');
  assert.equal(apiPortReport?.port, busyPort);
  assert.equal(apiPortReport?.status, 'in_use');
  assert.equal(beforeReport.ports.length, 5);
  assert.equal(beforeReport.dockerDaemon.running, false);
  assert.equal(beforeReport.envFile.exists, true);
  assert.ok(beforeReport.envFile.missingRequiredKeys.includes('COMMERCE_MCP_TOKEN'));
  assert.equal(beforeReport.envFile.missingRequiredKeys.includes('ARCHWAY_FLOWS_TOKEN'), false);
  assert.equal(beforeFix.out().includes('local_test_placeholder_token_value'), false);
  assert.equal(beforeReport.fixesApplied.length, 0);
  assert.ok(beforeReport.remediations.some(r => r.id === 'port_api_in_use' && r.command?.includes(String(busyPort))));
  if (process.platform !== 'win32') {
    assert.equal(beforeReport.envFile.permissionsOk, false);
    assert.equal(beforeReport.envFile.mode, '0644');
    assert.equal(statSync(envPath).mode & 0o777, 0o644);
    assert.ok(beforeReport.remediations.some(r => r.id === 'env_permissions' && r.autoFixable === true));
  }

  // Doctor WITH --fix: tightens .env to 0600, preserves .env content and existing archway.flows.config.json
  const afterFix = capture({
    cwd: workDir,
    env: { PATH: '' },
  });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--fix', '--json'], afterFix.io), 0);
  const afterReport = JSON.parse(afterFix.out()) as {
    ok: boolean;
    ports: Array<{ status: string }>;
    envFile: { permissionsOk: boolean | null; mode: string | null; fixed?: boolean };
    fixesApplied: Array<{ kind: string; beforeMode?: string; afterMode?: string; verified?: boolean }>;
  };
  assert.equal(afterReport.ok, true);
  assert.ok(afterReport.ports.every(p => p.status === 'skipped'));
  if (process.platform !== 'win32') {
    assert.equal(statSync(envPath).mode & 0o777, 0o600);
    assert.equal(afterReport.envFile.permissionsOk, true);
    assert.equal(afterReport.envFile.mode, '0600');
    assert.equal(afterReport.envFile.fixed, true);
    assert.ok(afterReport.fixesApplied.some(f => f.kind === 'chmod_env' && f.afterMode === '0600' && f.verified === true));
  }
  assert.equal(await readFile(envPath, 'utf8'), envContent);
  assert.equal(await readFile(existingConfigPath, 'utf8'), existingConfigBody);

  // Doctor --fix on an empty directory scaffolds a valid starter archway.flows.config.json
  const emptyDir = await mkdtemp(join(tmpdir(), 'flows-cli-doctor-empty-'));
  t.after(async () => { await rm(emptyDir, { recursive: true, force: true }); });
  const scaffoldRes = capture({ cwd: emptyDir, env: { PATH: '' } });
  assert.equal(await runCli(['doctor', '--dir', emptyDir, '--skip-ports', '--fix', '--json'], scaffoldRes.io), 0);
  const scaffoldReport = JSON.parse(scaffoldRes.out()) as { fixesApplied: Array<{ kind: string; path: string }> };
  assert.ok(scaffoldReport.fixesApplied.some(f => f.kind === 'scaffold_config'));
  const scaffoldConfig = join(emptyDir, 'archway.flows.config.json');
  assert.equal(await runCli(['validate', scaffoldConfig], capture().io), 0);

  // Doctor --init without --fix fails closed
  const badInit = capture({ cwd: emptyDir });
  assert.equal(await runCli(['doctor', '--init'], badInit.io), 1);
  assert.match(JSON.parse(badInit.err()).error, /--init requires --fix/);
});

test('validate and importers emit actionable field-path remediation hints while keeping JSON schemas backwards-compatible', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-diagnostics-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  // 1. Unanchored schema regex pattern -> suggests ^...$
  const patternFlowPath = join(workDir, 'unanchored-pattern.flow.json');
  await writeFile(patternFlowPath, JSON.stringify({
    schema: 'archway.flows.definition.v1',
    slug: 'pattern-check',
    title: 'Pattern check',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'form',
      inputSchema: {
        type: 'object',
        properties: {
          orderCode: { type: 'string', pattern: 'ORD-[0-9]+' },
        },
        additionalProperties: false,
      },
    },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  }));
  const patternRes = capture();
  assert.equal(await runCli(['validate', patternFlowPath], patternRes.io), 1);
  const patternJson = JSON.parse(patternRes.out()) as {
    ok: boolean;
    findings: Array<{ rule: string; path: string; message: string; hint?: string }>;
  };
  assert.equal(patternJson.ok, false);
  assert.ok(patternJson.findings.some(f => f.hint?.includes('^ORD-[0-9]+$')));
  assert.match(patternRes.err(), /Hint: Anchor the regex pattern with \^/);

  // validate --json suppresses human stderr hints while keeping JSON findings + hint
  const patternJsonOnly = capture();
  assert.equal(await runCli(['validate', patternFlowPath, '--json'], patternJsonOnly.io), 1);
  assert.equal(patternJsonOnly.err(), '');
  assert.ok(JSON.parse(patternJsonOnly.out()).findings.some((f: { hint?: string }) => f.hint?.includes('^ORD-[0-9]+$')));

  // 2. Implicit items[] fan-out expression -> explains explicit for_each + loop.item
  const itemsFlowPath = join(workDir, 'implicit-items.flow.json');
  await writeFile(itemsFlowPath, JSON.stringify({
    schema: 'archway.flows.definition.v1',
    slug: 'implicit-items',
    title: 'Implicit items',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'extract', type: 'transform', output: { sku: { $expr: 'items[0].sku' } } },
    ],
    edges: [{ from: 'start', port: 'out', to: 'extract' }],
  }));
  const itemsRes = capture();
  assert.equal(await runCli(['validate', itemsFlowPath], itemsRes.io), 1);
  const itemsJson = JSON.parse(itemsRes.out()) as { findings: Array<{ rule: string; hint?: string }> };
  assert.ok(itemsJson.findings.some(f => f.rule === 'R03_EXPR_SYNTAX_AND_REFS' && f.hint?.includes('for_each') && f.hint?.includes('loop.item')));
  assert.match(itemsRes.err(), /Hint: Archway Flows does not support implicit items\[\] fan-out/);

  // 3. Unpinned Connect tool schemaHash -> shows exact discover-tools command with profile & tool name
  const unpinnedFlowPath = join(workDir, 'unpinned-tool.flow.json');
  await writeFile(unpinnedFlowPath, JSON.stringify({
    schema: 'archway.flows.definition.v1',
    slug: 'unpinned-tool',
    title: 'Unpinned tool',
    tenant: { connectProfileSlug: 'shop-eu' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'tag', type: 'connect_tool', tool: 'shopify_add_order_tag', sideEffects: 'idempotent', args: { order_id: '1', tag: 'VIP' } },
    ],
    edges: [{ from: 'start', port: 'out', to: 'tag' }],
  }));
  const unpinnedRes = capture();
  assert.equal(await runCli(['validate', unpinnedFlowPath], unpinnedRes.io), 1);
  const unpinnedJson = JSON.parse(unpinnedRes.out()) as { findings: Array<{ rule: string; hint?: string }> };
  assert.ok(
    unpinnedJson.findings.some(
      f =>
        f.rule === 'R06_CONNECT_TOOL_SCHEMA_PIN' &&
        f.hint?.includes('archway-flows discover-tools shop-eu --refresh') &&
        f.hint?.includes('shopify_add_order_tag'),
    ),
  );
  assert.match(unpinnedRes.err(), /archway-flows discover-tools shop-eu --refresh/);

  // 4. import-shopify-flow human and JSON modes attach remediation hints
  const shopifyBlockerPath = join(CORPUS_DIR, 'shopify', '03-payment-capture-shop-money-blocker.flow');
  const shopifyHuman = capture();
  assert.equal(await runCli(['import-shopify-flow', shopifyBlockerPath], shopifyHuman.io), 0);
  assert.match(shopifyHuman.out(), /Hint: Verify whether payment capture should use shop money/);
  const shopifyJson = capture();
  assert.equal(await runCli(['import-shopify-flow', shopifyBlockerPath, '--json'], shopifyJson.io), 0);
  const shopifyReport = JSON.parse(shopifyJson.out()) as { report: { warnings: Array<{ code: string; hint?: string }> } };
  assert.ok(shopifyReport.report.warnings.some(w => w.code === 'SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW' && typeof w.hint === 'string'));

  // 5. import-n8n attaches remediation hints on blocked nodes while preserving JSON schema
  const n8nBlockerPath = join(CORPUS_DIR, 'n8n', '12-unsupported-node-durable-blocker.json');
  const n8nRes = capture();
  assert.equal(await runCli(['import-n8n', n8nBlockerPath], n8nRes.io), 0);
  const n8nParsed = JSON.parse(n8nRes.out()) as {
    ok: boolean;
    definition: unknown;
    report: { warnings: Array<{ code: string; hint?: string }> };
  };
  assert.equal(n8nParsed.ok, true);
  assert.ok(n8nParsed.report.warnings.some(w => w.code === 'N8N_UNSUPPORTED_NODE' && w.hint?.includes('Replace this placeholder node')));
  assert.match(n8nRes.err(), /Hint: Replace this placeholder node/);
});

test('help text documents all new init/doctor flags and real CLI subprocess runs end-to-end cleanly', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-e2e-bin-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  const initHelp = capture();
  assert.equal(await runCli(['init', '--help'], initHelp.io), 0);
  for (const needle of ['--from-shopify', '--from-n8n', '--mcp-client', '--mode', '--dir', '--force', '--skip-test', '--guard-ref']) {
    assert.ok(initHelp.out().includes(needle), `init --help should mention ${needle}`);
  }

  const doctorHelp = capture();
  assert.equal(await runCli(['doctor', '--help'], doctorHelp.io), 0);
  for (const needle of ['--json', '--fix', '--init', '--skip-ports', '--dir', '4101', '0600']) {
    assert.ok(doctorHelp.out().includes(needle), `doctor --help should mention ${needle}`);
  }

  // Real spawned CLI binary: init --from-shopify -> test --payload -> init --mcp-client codex -> doctor --fix
  const shopifySrc = join(CORPUS_DIR, 'shopify', '01-vip-order-tag-and-slack.flow');
  const outDir = join(workDir, 'spawned-project');
  const initBin = spawnSync(process.execPath, [CLI_BIN, 'init', '--from-shopify', shopifySrc, '--dir', outDir], {
    cwd: workDir,
    encoding: 'utf8',
  });
  assert.equal(initBin.status, 0, initBin.stderr);
  assert.match(initBin.stdout, /Dry-run simulation: PASS/);

  const testBin = spawnSync(
    process.execPath,
    [
      CLI_BIN,
      'test',
      join(outDir, 'flows', 'vip-order-tag-and-slack-alert.flow.json'),
      '--payload',
      join(outDir, 'fixtures', 'vip-order-tag-and-slack-alert.trigger.json'),
      '--dry-run',
      '--strict',
    ],
    { cwd: workDir, encoding: 'utf8' },
  );
  assert.equal(testBin.status, 0, testBin.stderr);
  assert.equal(JSON.parse(testBin.stdout).simulatedDecisionPathVerified, true);

  const mcpBin = spawnSync(process.execPath, [CLI_BIN, 'init', '--mcp-client', 'codex', '--mode', 'estate'], {
    cwd: workDir,
    encoding: 'utf8',
  });
  assert.equal(mcpBin.status, 0, mcpBin.stderr);
  assert.match(mcpBin.stdout, /\[mcp_servers\.archway_commerce\]/);
  assert.match(mcpBin.stdout, /\[mcp_servers\.archway_flows\]/);

  const envPath = join(outDir, '.env');
  await writeFile(envPath, 'ARCHWAY_FLOWS_TOKEN=demo\n');
  if (process.platform !== 'win32') await chmod(envPath, 0o644);
  const doctorBin = spawnSync(process.execPath, [CLI_BIN, 'doctor', '--dir', outDir, '--skip-ports', '--fix', '--json'], {
    cwd: workDir,
    encoding: 'utf8',
  });
  assert.equal(doctorBin.status, 0, doctorBin.stderr);
  assert.equal(JSON.parse(doctorBin.stdout).ok, true);
  if (process.platform !== 'win32') {
    assert.equal(statSync(envPath).mode & 0o777, 0o600);
  }
});
