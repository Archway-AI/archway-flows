import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { test } from 'node:test';
import { parseIngressConfig, scanRawSecrets } from '@archwayai/flows-config';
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
  const legacyConfigPath = join(projectDir, 'archway.flows.config.json');
  const fixturePath = join(projectDir, 'fixtures', 'vip-order-tag-and-slack-alert.trigger.json');
  const guardPath = join(projectDir, '.github', 'workflows', 'flows-guard.yml');

  // Single canonical flow definition: must NOT scaffold a divergent duplicate archway.flows.config.json
  assert.equal(existsSync(legacyConfigPath), false);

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
  assert.match(guardYaml, /uses: actions\/checkout@v4/);
  assert.match(guardYaml, /fetch-depth: 0/);
  assert.match(guardYaml, /# Tip: pin to a release tag \(e\.g\. @v0\.2\.0\) or full 40-char commit SHA once cut via --guard-ref <ref>/);
  assert.match(guardYaml, /uses: Archway-AI\/archway-flows\/\.github\/actions\/flow-diff-guard@main/);
  assert.match(guardYaml, /-\s+'\*\*\/\*\.flow\.json'/);
  assert.match(guardYaml, /-\s+'\*\*\/archway\.flows\.config\.json'/);
  assert.match(guardYaml, /paths: '\*\*\/\*\.flow\.json,\*\*\/archway\.flows\.config\.json'/);
  assert.equal(guardYaml.includes('flows-glob:'), false);
  assert.match(guardYaml, /fail-on-risk: 'true'/);

  // Next steps reference the single canonical flow file for validate, test, and plan
  assert.match(res.out(), /archway-flows validate .*vip-order-tag-and-slack-alert\.flow\.json/);
  assert.match(res.out(), /archway-flows plan .*vip-order-tag-and-slack-alert\.flow\.json/);

  // Validate scaffolded canonical flow directly
  const valRes = capture({ cwd: workDir });
  assert.equal(await runCli(['validate', flowPath], valRes.io), 0);
  assert.deepEqual(JSON.parse(valRes.out()), { ok: true, findings: [] });

  // Plan directly against the canonical .flow.json file (CLI wraps it into archway.flows.config.v1)
  const plannedBodies: Array<{ config?: { schema?: string; resources?: { flows?: Array<{ slug?: string }> } } }> = [];
  const planRes = capture({
    cwd: workDir,
    fetch: async (_input, init) => {
      plannedBodies.push(JSON.parse(String(init?.body ?? '{}')) as (typeof plannedBodies)[number]);
      return new Response(JSON.stringify({ ok: true, operations: [{ resource: 'flow', action: 'create', slug: 'vip-order-tag-and-slack-alert' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(await runCli(['plan', flowPath, '--api', 'http://127.0.0.1:4101'], planRes.io), 0, planRes.err());
  assert.equal(plannedBodies[0]?.config?.schema, 'archway.flows.config.v1');
  assert.equal(plannedBodies[0]?.config?.resources?.flows?.[0]?.slug, 'vip-order-tag-and-slack-alert');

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
  await writeFile(flowPath, '{"sentinel":true}\n');
  const blockedOverwrite = capture({ cwd: workDir });
  assert.equal(await runCli(['init', '--from-shopify', sourcePath, '--dir', projectDir], blockedOverwrite.io), 1);
  assert.match(JSON.parse(blockedOverwrite.err()).error, /Refusing to overwrite existing file/);
  assert.equal(await readFile(flowPath, 'utf8'), '{"sentinel":true}\n');

  // Allows overwrite with --force, supports --guard-ref (commit SHA or tag), --skip-test, and --json
  const pinnedSha = '0123456789abcdef0123456789abcdef01234567';
  const forcedJson = capture({ cwd: workDir });
  assert.equal(
    await runCli(
      ['init', '--from-shopify', sourcePath, '--dir', projectDir, '--guard-ref', pinnedSha, '--force', '--skip-test', '--json'],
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
    files: { flow: string; fixture: string; guardWorkflow: string; config?: string };
  };
  assert.equal(jsonSummary.ok, true);
  assert.equal(jsonSummary.source, 'shopify');
  assert.equal(jsonSummary.dryRun.ran, false);
  assert.equal(jsonSummary.dryRun.skippedReason, 'skip_test_flag');
  assert.equal(jsonSummary.files.config, undefined);
  const shaGuardYaml = await readFile(guardPath, 'utf8');
  assert.match(shaGuardYaml, new RegExp(`flow-diff-guard@${pinnedSha}`));

  // Explicit tag override via --guard-ref
  const tagOverride = capture({ cwd: workDir });
  assert.equal(
    await runCli(
      ['init', '--from-shopify', sourcePath, '--dir', projectDir, '--guard-ref', 'v0.2.0', '--force', '--skip-test', '--json'],
      tagOverride.io,
    ),
    0,
    tagOverride.err(),
  );
  assert.match(await readFile(guardPath, 'utf8'), /flow-diff-guard@v0\.2\.0/);

  // Rejects unsafe --guard-ref
  const badRef = capture({ cwd: workDir });
  assert.equal(await runCli(['init', '--from-shopify', sourcePath, '--dir', join(workDir, 'bad'), '--guard-ref', '../evil'], badRef.io), 1);
  assert.match(JSON.parse(badRef.err()).error, /--guard-ref must be a valid git ref/);

  // Default directory (when --dir omitted) creates ./<slug> inside cwd with single canonical .flow.json
  const defaultDirRes = capture({ cwd: workDir });
  assert.equal(await runCli(['init', '--from-shopify', sourcePath, '--slug', 'default-dir-flow', '--json'], defaultDirRes.io), 0);
  const defaultSummary = JSON.parse(defaultDirRes.out()) as { dir: string; ok: boolean };
  assert.equal(defaultSummary.ok, true);
  assert.equal(defaultSummary.dir, join(workDir, 'default-dir-flow'));
  assert.ok(statSync(join(workDir, 'default-dir-flow', 'flows', 'default-dir-flow.flow.json')).isFile());
  assert.equal(existsSync(join(workDir, 'default-dir-flow', 'archway.flows.config.json')), false);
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
      files: { flow: string; fixture: string; guardWorkflow: string };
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

test('doctor aligns stack port defaults (FLOWS_PG_PORT=5439), respects .env port overrides, and validates API ingress alternatives', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-doctor-env-ports-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  const probedPorts: number[] = [];
  const baseKeys = [
    'POSTGRES_ADMIN_PASSWORD=test_pg_admin_password_value_0123456789',
    'FLOWS_APP_PASSWORD=test_app_password_value_0123456789',
    'ARCHWAY_FLOWS_INTERNAL_SECRET=test_internal_secret_value_0123456789',
    'ARCHWAY_FLOWS_BRIDGE_SECRET=test_bridge_secret_value_0123456789',
    'ARCHWAY_FLOWS_TOKEN=test_flows_token_value_0123456789',
    'COMMERCE_MCP_TOKEN=test_commerce_mcp_token_value_0123456789',
  ];

  // 1. No .env, no env overrides -> defaults to launcher ports including Postgres 5439 (NOT 5432)
  const defaultRes = capture({
    cwd: workDir,
    env: { PATH: '', PGPORT: '5432' },
    doctorProbes: {
      checkPort: async (port) => {
        probedPorts.push(port);
        return { status: 'available' };
      },
    },
  });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--json'], defaultRes.io), 0);
  const defaultReport = JSON.parse(defaultRes.out()) as {
    ports: Array<{ service: string; port: number }>;
    envFile: { exists: boolean; ingressConfigured: boolean | null };
  };
  assert.deepEqual(
    defaultReport.ports.map(p => [p.service, p.port]),
    [
      ['api', 4101],
      ['studio', 4102],
      ['commerce-mcp', 4105],
      ['temporal', 7233],
      ['postgres', 5439],
    ],
  );
  assert.deepEqual(probedPorts, [4101, 4102, 4105, 7233, 5439]);
  assert.equal(defaultReport.envFile.ingressConfigured, null);

  // 2. .env port overrides respected (FLOWS_PG_PORT, legacy FLOWS_TEMPORAL_PORT fallback, canonical TEMPORAL_PORT precedence); missing ingress flagged
  const envPath = join(workDir, '.env');
  await writeFile(
    envPath,
    [
      ...baseKeys,
      'FLOWS_API_PORT=4201',
      'FLOWS_STUDIO_PORT=4202',
      'COMMERCE_MCP_PORT=4205',
      'FLOWS_TEMPORAL_PORT=7333',
      'FLOWS_PG_PORT=5544',
    ].join('\n') + '\n',
  );
  if (process.platform !== 'win32') await chmod(envPath, 0o600);

  const dotenvRes = capture({
    cwd: workDir,
    env: { PATH: '', FLOWS_STUDIO_PORT: '4902' },
    doctorProbes: {
      checkPort: async () => ({ status: 'available' }),
    },
  });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--json'], dotenvRes.io), 0);
  const dotenvReport = JSON.parse(dotenvRes.out()) as {
    ports: Array<{ service: string; port: number }>;
    envFile: { missingRequiredKeys: string[]; ingressConfigured: boolean | null; ingressError?: string };
    remediations: Array<{ id: string; message: string }>;
  };
  assert.deepEqual(
    dotenvReport.ports.map(p => [p.service, p.port]),
    [
      ['api', 4201],
      ['studio', 4902], // explicit env wins over .env
      ['commerce-mcp', 4205],
      ['temporal', 7333], // legacy FLOWS_TEMPORAL_PORT fallback works when TEMPORAL_PORT is unset
      ['postgres', 5544], // FLOWS_PG_PORT from .env
    ],
  );
  assert.deepEqual(dotenvReport.envFile.missingRequiredKeys, []);
  assert.equal(dotenvReport.envFile.ingressConfigured, false);
  assert.ok(dotenvReport.remediations.some(r => r.id === 'env_missing_ingress'));

  // 2b. Canonical TEMPORAL_PORT wins over legacy FLOWS_TEMPORAL_PORT in both .env and process env (V24-P2-05)
  await writeFile(
    envPath,
    [
      ...baseKeys,
      'TEMPORAL_PORT=7444',
      'FLOWS_TEMPORAL_PORT=7333',
    ].join('\n') + '\n',
  );
  const temporalDotenvRes = capture({
    cwd: workDir,
    env: { PATH: '', FLOWS_TEMPORAL_PORT: '7999' },
    doctorProbes: {
      checkPort: async () => ({ status: 'available' }),
    },
  });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--json'], temporalDotenvRes.io), 0);
  const temporalDotenvReport = JSON.parse(temporalDotenvRes.out()) as {
    ports: Array<{ service: string; port: number }>;
  };
  assert.equal(temporalDotenvReport.ports.find(p => p.service === 'temporal')?.port, 7444);

  const temporalEnvRes = capture({
    cwd: workDir,
    env: { PATH: '', TEMPORAL_PORT: '7555', FLOWS_TEMPORAL_PORT: '7333' },
    doctorProbes: {
      checkPort: async () => ({ status: 'available' }),
    },
  });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--json'], temporalEnvRes.io), 0);
  const temporalEnvReport = JSON.parse(temporalEnvRes.out()) as {
    ports: Array<{ service: string; port: number }>;
  };
  assert.equal(temporalEnvReport.ports.find(p => p.service === 'temporal')?.port, 7555);

  // 3. Valid ARCHWAY_FLOWS_WEBHOOK_SECRET clears ingress remediation without leaking the secret
  const secretValue = 'super_secret_ingress_webhook_key_0123456789abcdef';
  await writeFile(envPath, [...baseKeys, `ARCHWAY_FLOWS_WEBHOOK_SECRET=${secretValue}`].join('\n') + '\n');
  const withSecretRes = capture({ cwd: workDir, env: { PATH: '' } });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], withSecretRes.io), 0);
  const withSecretReport = JSON.parse(withSecretRes.out()) as {
    envFile: { ingressConfigured: boolean | null };
    remediations: Array<{ id: string }>;
  };
  assert.equal(withSecretReport.envFile.ingressConfigured, true);
  assert.equal(withSecretReport.remediations.some(r => r.id === 'env_missing_ingress'), false);
  assert.equal(withSecretRes.out().includes(secretValue), false);

  // 4. Valid ARCHWAY_FLOWS_INGRESS_TARGETS_JSON (without ARCHWAY_FLOWS_WEBHOOK_SECRET) also satisfies ingress check
  const targetsSecret = 'target_org_a_webhook_secret_value_0123456789abcdef';
  await writeFile(
    envPath,
    [
      ...baseKeys,
      `ARCHWAY_FLOWS_INGRESS_TARGETS_JSON='{"org-a":{"orgId":"org_a","webhookSecret":"${targetsSecret}"}}'`,
    ].join('\n') + '\n',
  );
  const withTargetsRes = capture({ cwd: workDir, env: { PATH: '' } });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], withTargetsRes.io), 0);
  const withTargetsReport = JSON.parse(withTargetsRes.out()) as {
    envFile: { ingressConfigured: boolean | null };
    remediations: Array<{ id: string }>;
  };
  assert.equal(withTargetsReport.envFile.ingressConfigured, true);
  assert.equal(withTargetsReport.remediations.some(r => r.id === 'env_missing_ingress'), false);
  assert.equal(withTargetsRes.out().includes(targetsSecret), false);

  // 5. Malformed ARCHWAY_FLOWS_INGRESS_TARGETS_JSON flags env_missing_ingress with actionable error
  await writeFile(envPath, [...baseKeys, "ARCHWAY_FLOWS_INGRESS_TARGETS_JSON='{not-json'"].join('\n') + '\n');
  const badTargetsRes = capture({ cwd: workDir, env: { PATH: '' } });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], badTargetsRes.io), 0);
  const badTargetsReport = JSON.parse(badTargetsRes.out()) as {
    envFile: { ingressConfigured: boolean | null; ingressError?: string };
    remediations: Array<{ id: string; message: string }>;
  };
  assert.equal(badTargetsReport.envFile.ingressConfigured, false);
  assert.match(badTargetsReport.envFile.ingressError ?? '', /valid JSON/i);
  assert.ok(badTargetsReport.remediations.some(r => r.id === 'env_missing_ingress'));

  // 6. V24-P2-04 parity: dotted orgId ("org.demo") MUST be rejected by doctor just like apps/api
  await writeFile(
    envPath,
    [
      ...baseKeys,
      `ARCHWAY_FLOWS_INGRESS_TARGETS_JSON='{"demo":{"orgId":"org.demo","webhookSecret":"${targetsSecret}"}}'`,
    ].join('\n') + '\n',
  );
  const dottedOrgRes = capture({ cwd: workDir, env: { PATH: '' } });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], dottedOrgRes.io), 0);
  const dottedOrgReport = JSON.parse(dottedOrgRes.out()) as {
    envFile: { ingressConfigured: boolean | null; ingressError?: string };
    remediations: Array<{ id: string }>;
  };
  assert.equal(dottedOrgReport.envFile.ingressConfigured, false);
  assert.match(dottedOrgReport.envFile.ingressError ?? '', /valid tenant orgId/i);
  assert.ok(dottedOrgReport.remediations.some(r => r.id === 'env_missing_ingress'));

  // 7. V24-P2-04 parity: JSON target slug "demo" colliding with legacy ARCHWAY_FLOWS_INGRESS_ORG_SLUG=demo + ARCHWAY_FLOWS_WEBHOOK_SECRET
  await writeFile(
    envPath,
    [
      ...baseKeys,
      'ARCHWAY_FLOWS_ORG_ID=org_demo',
      'ARCHWAY_FLOWS_INGRESS_ORG_SLUG=demo',
      `ARCHWAY_FLOWS_WEBHOOK_SECRET=${secretValue}`,
      `ARCHWAY_FLOWS_INGRESS_TARGETS_JSON='{"demo":{"orgId":"org_demo","webhookSecret":"${targetsSecret}"}}'`,
    ].join('\n') + '\n',
  );
  const slugCollisionRes = capture({ cwd: workDir, env: { PATH: '' } });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], slugCollisionRes.io), 0);
  const slugCollisionReport = JSON.parse(slugCollisionRes.out()) as {
    envFile: { ingressConfigured: boolean | null; ingressError?: string };
    remediations: Array<{ id: string }>;
  };
  assert.equal(slugCollisionReport.envFile.ingressConfigured, false);
  assert.match(slugCollisionReport.envFile.ingressError ?? '', /conflicts with the legacy ingress slug/i);
  assert.ok(slugCollisionReport.remediations.some(r => r.id === 'env_missing_ingress'));
  assert.equal(slugCollisionRes.out().includes(targetsSecret), false);
  assert.equal(slugCollisionRes.out().includes(secretValue), false);

  // 8. V24-P2-04 parity: Duplicate JSON keys in ARCHWAY_FLOWS_INGRESS_TARGETS_JSON MUST be rejected by doctor
  await writeFile(
    envPath,
    [
      ...baseKeys,
      `ARCHWAY_FLOWS_INGRESS_TARGETS_JSON='{"demo":{"orgId":"org_a","webhookSecret":"${targetsSecret}"},"demo":{"orgId":"org_b","webhookSecret":"${secretValue}"}}'`,
    ].join('\n') + '\n',
  );
  const dupKeyRes = capture({ cwd: workDir, env: { PATH: '' } });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], dupKeyRes.io), 0);
  const dupKeyReport = JSON.parse(dupKeyRes.out()) as {
    envFile: { ingressConfigured: boolean | null; ingressError?: string };
    remediations: Array<{ id: string }>;
  };
  assert.equal(dupKeyReport.envFile.ingressConfigured, false);
  assert.match(dupKeyReport.envFile.ingressError ?? '', /duplicate keys/i);
  assert.ok(dupKeyReport.remediations.some(r => r.id === 'env_missing_ingress'));

  // 9. V25-P2-03 parity: Explicitly empty ARCHWAY_FLOWS_INGRESS_TARGETS_JSON= in .env alongside valid
  // ARCHWAY_FLOWS_WEBHOOK_SECRET MUST be rejected identically to apps/api parseIngressConfig().
  await writeFile(
    envPath,
    [
      ...baseKeys,
      `ARCHWAY_FLOWS_WEBHOOK_SECRET=${secretValue}`,
      'ARCHWAY_FLOWS_INGRESS_TARGETS_JSON=',
    ].join('\n') + '\n',
  );
  const blankDotenvRes = capture({ cwd: workDir, env: { PATH: '' } });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], blankDotenvRes.io), 0);
  const blankDotenvReport = JSON.parse(blankDotenvRes.out()) as {
    envFile: { ingressConfigured: boolean | null; ingressError?: string };
    remediations: Array<{ id: string; message: string }>;
  };
  assert.equal(blankDotenvReport.envFile.ingressConfigured, false);
  assert.match(blankDotenvReport.envFile.ingressError ?? '', /ARCHWAY_FLOWS_INGRESS_TARGETS_JSON must contain valid JSON/);
  assert.ok(blankDotenvReport.remediations.some(r => r.id === 'env_missing_ingress'));
  assert.equal(blankDotenvRes.out().includes(secretValue), false);

  // 10. V25-P2-03 parity: Whitespace-only ARCHWAY_FLOWS_INGRESS_TARGETS_JSON=   (unquoted and quoted) in .env
  // MUST also be rejected identically to apps/api parseIngressConfig().
  for (const blankLine of [
    'ARCHWAY_FLOWS_INGRESS_TARGETS_JSON=   ',
    'ARCHWAY_FLOWS_INGRESS_TARGETS_JSON="   "',
    'ARCHWAY_FLOWS_INGRESS_TARGETS_JSON=""',
  ]) {
    await writeFile(
      envPath,
      [
        ...baseKeys,
        `ARCHWAY_FLOWS_WEBHOOK_SECRET=${secretValue}`,
        blankLine,
      ].join('\n') + '\n',
    );
    const wsDotenvRes = capture({ cwd: workDir, env: { PATH: '' } });
    assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], wsDotenvRes.io), 0, blankLine);
    const wsDotenvReport = JSON.parse(wsDotenvRes.out()) as {
      envFile: { ingressConfigured: boolean | null; ingressError?: string };
      remediations: Array<{ id: string }>;
    };
    assert.equal(wsDotenvReport.envFile.ingressConfigured, false, blankLine);
    assert.match(wsDotenvReport.envFile.ingressError ?? '', /ARCHWAY_FLOWS_INGRESS_TARGETS_JSON must contain valid JSON/, blankLine);
    assert.ok(wsDotenvReport.remediations.some(r => r.id === 'env_missing_ingress'), blankLine);
    assert.equal(wsDotenvRes.out().includes(secretValue), false, blankLine);
  }

  // 11. V25-P2-03 parity: process.env overriding valid .env JSON with ARCHWAY_FLOWS_INGRESS_TARGETS_JSON=""
  // MUST be rejected identically to Node/dotenv/Compose runtime semantics.
  const validTargetsJson = JSON.stringify({
    'org-a': { orgId: 'org_a', webhookSecret: targetsSecret },
  });
  await writeFile(
    envPath,
    [
      ...baseKeys,
      `ARCHWAY_FLOWS_WEBHOOK_SECRET=${secretValue}`,
      `ARCHWAY_FLOWS_INGRESS_TARGETS_JSON='${validTargetsJson}'`,
    ].join('\n') + '\n',
  );
  const envBlankOverrideRes = capture({
    cwd: workDir,
    env: { PATH: '', ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: '' },
  });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], envBlankOverrideRes.io), 0);
  const envBlankOverrideReport = JSON.parse(envBlankOverrideRes.out()) as {
    envFile: { ingressConfigured: boolean | null; ingressError?: string };
    remediations: Array<{ id: string }>;
  };
  assert.equal(envBlankOverrideReport.envFile.ingressConfigured, false);
  assert.match(envBlankOverrideReport.envFile.ingressError ?? '', /ARCHWAY_FLOWS_INGRESS_TARGETS_JSON must contain valid JSON/);
  assert.ok(envBlankOverrideReport.remediations.some(r => r.id === 'env_missing_ingress'));
  assert.equal(envBlankOverrideRes.out().includes(targetsSecret), false);
  assert.equal(envBlankOverrideRes.out().includes(secretValue), false);

  // 12. V25-P2-03 parity: process.env overriding empty .env ARCHWAY_FLOWS_INGRESS_TARGETS_JSON= with valid JSON
  // MUST be accepted identically to apps/api parseIngressConfig().
  await writeFile(
    envPath,
    [
      ...baseKeys,
      'ARCHWAY_FLOWS_INGRESS_TARGETS_JSON=',
    ].join('\n') + '\n',
  );
  const envValidOverrideRes = capture({
    cwd: workDir,
    env: { PATH: '', ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: validTargetsJson },
  });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], envValidOverrideRes.io), 0);
  const envValidOverrideReport = JSON.parse(envValidOverrideRes.out()) as {
    envFile: { ingressConfigured: boolean | null; ingressError?: string };
    remediations: Array<{ id: string }>;
  };
  assert.equal(envValidOverrideReport.envFile.ingressConfigured, true);
  assert.equal(envValidOverrideReport.envFile.ingressError, undefined);
  assert.equal(envValidOverrideReport.remediations.some(r => r.id === 'env_missing_ingress'), false);
  assert.equal(envValidOverrideRes.out().includes(targetsSecret), false);

  // 13. V25-P2-03 parity: Blank required key (e.g. COMMERCE_MCP_TOKEN=) is still reported missing,
  // and absent .env with an invalid process.env ingress var reports invalid ingress cleanly.
  await writeFile(
    envPath,
    [
      ...baseKeys.filter(k => !k.startsWith('COMMERCE_MCP_TOKEN=')),
      'COMMERCE_MCP_TOKEN=',
      `ARCHWAY_FLOWS_WEBHOOK_SECRET=${secretValue}`,
    ].join('\n') + '\n',
  );
  const blankReqKeyRes = capture({ cwd: workDir, env: { PATH: '' } });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], blankReqKeyRes.io), 0);
  const blankReqKeyReport = JSON.parse(blankReqKeyRes.out()) as {
    envFile: { missingRequiredKeys: string[]; ingressConfigured: boolean | null };
  };
  assert.deepEqual(blankReqKeyReport.envFile.missingRequiredKeys, ['COMMERCE_MCP_TOKEN']);
  assert.equal(blankReqKeyReport.envFile.ingressConfigured, true);

  const noEnvDir = await mkdtemp(join(tmpdir(), 'flows-cli-doctor-no-env-ingress-'));
  t.after(async () => { await rm(noEnvDir, { recursive: true, force: true }); });
  const absentCleanRes = capture({ cwd: noEnvDir, env: { PATH: '' } });
  assert.equal(await runCli(['doctor', '--dir', noEnvDir, '--skip-ports', '--json'], absentCleanRes.io), 0);
  const absentCleanReport = JSON.parse(absentCleanRes.out()) as {
    envFile: { exists: boolean; ingressConfigured: boolean | null };
    remediations: Array<{ id: string }>;
  };
  assert.equal(absentCleanReport.envFile.exists, false);
  assert.equal(absentCleanReport.envFile.ingressConfigured, null);
  assert.equal(absentCleanReport.remediations.some(r => r.id === 'env_missing_ingress'), false);

  const absentBadEnvRes = capture({
    cwd: noEnvDir,
    env: { PATH: '', ARCHWAY_FLOWS_WEBHOOK_SECRET: secretValue, ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: '' },
  });
  assert.equal(await runCli(['doctor', '--dir', noEnvDir, '--skip-ports', '--json'], absentBadEnvRes.io), 0);
  const absentBadEnvReport = JSON.parse(absentBadEnvRes.out()) as {
    envFile: { exists: boolean; ingressConfigured: boolean | null; ingressError?: string };
    remediations: Array<{ id: string }>;
  };
  assert.equal(absentBadEnvReport.envFile.exists, false);
  assert.equal(absentBadEnvReport.envFile.ingressConfigured, false);
  assert.match(absentBadEnvReport.envFile.ingressError ?? '', /ARCHWAY_FLOWS_INGRESS_TARGETS_JSON must contain valid JSON/);
  assert.ok(absentBadEnvReport.remediations.some(r => r.id === 'env_missing_ingress'));
  assert.equal(absentBadEnvRes.out().includes(secretValue), false);
});

test('doctor matches node:util.parseEnv for quoted .env values with inline # comments (V26-P2-03)', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-doctor-dotenv-comments-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  const envPath = join(workDir, '.env');
  const baseKeys = [
    'POSTGRES_ADMIN_PASSWORD=test_pg_admin_password_value_0123456789',
    'FLOWS_APP_PASSWORD=test_app_password_value_0123456789',
    'ARCHWAY_FLOWS_INTERNAL_SECRET=test_internal_secret_value_0123456789',
    'ARCHWAY_FLOWS_BRIDGE_SECRET=test_bridge_secret_value_0123456789',
    'ARCHWAY_FLOWS_TOKEN=test_flows_token_value_0123456789',
    'COMMERCE_MCP_TOKEN=test_commerce_mcp_token_value_0123456789',
  ];

  // 1. Exact Astra v26 reproduction: single-quoted JSON followed by trailing `# demo` comment
  const exactSecret = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const exactDotenv = [
    ...baseKeys,
    `ARCHWAY_FLOWS_INGRESS_TARGETS_JSON='{"org-a":{"orgId":"org_a","webhookSecret":"${exactSecret}"}}' # demo`,
  ].join('\n') + '\n';
  await writeFile(envPath, exactDotenv);
  if (process.platform !== 'win32') await chmod(envPath, 0o600);

  const parsedExact = parseEnv(exactDotenv);
  assert.deepEqual(parseIngressConfig(parsedExact).ingressResolver('org-a'), {
    orgId: 'org_a',
    webhookSecret: exactSecret,
  });

  const exactRes = capture({ cwd: workDir, env: { PATH: '' } });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], exactRes.io), 0);
  const exactReport = JSON.parse(exactRes.out()) as {
    envFile: { missingRequiredKeys: string[]; ingressConfigured: boolean | null; ingressError?: string };
    remediations: Array<{ id: string }>;
  };
  assert.deepEqual(exactReport.envFile.missingRequiredKeys, []);
  assert.equal(exactReport.envFile.ingressConfigured, true);
  assert.equal(exactReport.envFile.ingressError, undefined);
  assert.equal(exactReport.remediations.some(r => r.id === 'env_missing_ingress'), false);
  assert.equal(exactRes.out().includes(exactSecret), false);

  // Own-property process.env="" still overrides valid quoted .env + trailing `# demo` comment
  const overrideRes = capture({
    cwd: workDir,
    env: { PATH: '', ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: '' },
  });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], overrideRes.io), 0);
  const overrideReport = JSON.parse(overrideRes.out()) as {
    envFile: { ingressConfigured: boolean | null; ingressError?: string };
    remediations: Array<{ id: string }>;
  };
  assert.equal(overrideReport.envFile.ingressConfigured, false);
  assert.match(overrideReport.envFile.ingressError ?? '', /ARCHWAY_FLOWS_INGRESS_TARGETS_JSON must contain valid JSON/);
  assert.ok(overrideReport.remediations.some(r => r.id === 'env_missing_ingress'));

  // 2. Single-quoted JSON containing `#` INSIDE the secret + trailing `# demo` comment
  const hashSecret = 'short#tail_makes_it_at_least_32_bytes_long';
  const hashJsonDotenv = [
    ...baseKeys,
    `ARCHWAY_FLOWS_INGRESS_TARGETS_JSON='{"org-a":{"orgId":"org_a","webhookSecret":"${hashSecret}"}}' # demo`,
  ].join('\n') + '\n';
  await writeFile(envPath, hashJsonDotenv);

  const parsedHashJson = parseEnv(hashJsonDotenv);
  assert.deepEqual(parseIngressConfig(parsedHashJson).ingressResolver('org-a'), {
    orgId: 'org_a',
    webhookSecret: hashSecret,
  });

  const hashJsonRes = capture({ cwd: workDir, env: { PATH: '' } });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--skip-ports', '--json'], hashJsonRes.io), 0);
  const hashJsonReport = JSON.parse(hashJsonRes.out()) as {
    envFile: { ingressConfigured: boolean | null; ingressError?: string };
    remediations: Array<{ id: string }>;
  };
  assert.equal(hashJsonReport.envFile.ingressConfigured, true);
  assert.equal(hashJsonReport.envFile.ingressError, undefined);
  assert.equal(hashJsonReport.remediations.some(r => r.id === 'env_missing_ingress'), false);
  assert.equal(hashJsonRes.out().includes(hashSecret), false);

  // 3. Double-quoted values containing `#` inside quotes + trailing `# comment`, plus `export` lines
  const doubleQuotedSecret = '#hash_inside_double_quotes_0123456789abcdef';
  const doubleQuotedToken = '#tok_with_#_hash_0123456789abcdef';
  const doubleQuotedDotenv = [
    ...baseKeys.filter(k => !k.startsWith('COMMERCE_MCP_TOKEN=')),
    `COMMERCE_MCP_TOKEN="${doubleQuotedToken}" # trailing comment`,
    `ARCHWAY_FLOWS_WEBHOOK_SECRET="${doubleQuotedSecret}" # trailing comment`,
    'FLOWS_API_PORT="4321" # port comment',
    'FLOWS_STUDIO_PORT="4322#not_a_comment" # trailing comment',
    "export FLOWS_PG_PORT='5555' # exported single-quoted port",
  ].join('\n') + '\n';
  await writeFile(envPath, doubleQuotedDotenv);

  const parsedDouble = parseEnv(doubleQuotedDotenv);
  assert.equal(parsedDouble.COMMERCE_MCP_TOKEN, doubleQuotedToken);
  assert.equal(parsedDouble.ARCHWAY_FLOWS_WEBHOOK_SECRET, doubleQuotedSecret);
  assert.equal(parsedDouble.FLOWS_API_PORT, '4321');
  assert.equal(parsedDouble.FLOWS_STUDIO_PORT, '4322#not_a_comment');
  assert.equal(parsedDouble.FLOWS_PG_PORT, '5555');
  assert.doesNotThrow(() => parseIngressConfig(parsedDouble));

  const doubleRes = capture({
    cwd: workDir,
    env: { PATH: '' },
    doctorProbes: {
      checkPort: async () => ({ status: 'available' }),
    },
  });
  assert.equal(await runCli(['doctor', '--dir', workDir, '--json'], doubleRes.io), 0);
  const doubleReport = JSON.parse(doubleRes.out()) as {
    ports: Array<{ service: string; port: number }>;
    envFile: { missingRequiredKeys: string[]; ingressConfigured: boolean | null; ingressError?: string };
    remediations: Array<{ id: string }>;
  };
  assert.deepEqual(doubleReport.envFile.missingRequiredKeys, []);
  assert.equal(doubleReport.envFile.ingressConfigured, true);
  assert.equal(doubleReport.envFile.ingressError, undefined);
  assert.equal(doubleReport.remediations.some(r => r.id === 'env_missing_ingress'), false);
  // Quoted port with trailing comment is stripped -> 4321; `#` inside double quotes is preserved -> invalid port -> default 4102
  assert.equal(doubleReport.ports.find(p => p.service === 'api')?.port, 4321);
  assert.equal(doubleReport.ports.find(p => p.service === 'studio')?.port, 4102);
  assert.equal(doubleReport.ports.find(p => p.service === 'postgres')?.port, 5555);
  assert.equal(doubleRes.out().includes(doubleQuotedSecret), false);
  assert.equal(doubleRes.out().includes(doubleQuotedToken), false);
});
