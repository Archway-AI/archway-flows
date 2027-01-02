#!/usr/bin/env node
import { readFile, stat, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, Script } from 'node:vm';
import { buildFlowsConfigEnvelope, classifyDryRunStepExecutionKind, diffFlowDocuments, findUnresolvedMigrationBlockers, importN8nWorkflow, importShopifyFlow, scanRawSecrets, simulateFlowDryRun, validateFlowDefinition, validateFlowsConfig, type DryRunSimulationOptions, type DryRunSimulationResult, type DryRunStepTrace, type FlowSemanticDiff, type N8nImportOptions, type N8nImportResult, type ToolSchemaPinDescriptor } from '@archwayai/flows-config';
import { computeSimulationVerificationSummary, exportTop25ConnectTools, generateConnectPackFromOpenApi, hasMintedFlowsCredential, parseOpenApiDocument, verifyRunProvenanceBundle, type OpenApiAuthKind, type SimulationVerificationSummary } from '@archwayai/flows-extensions';
import { attachImportWarningHints, attachValidationHints, formatValidationDiagnosticsHuman, suggestImportWarningHint, suggestValidationHint } from './diagnostics.js';
import { runDoctorCommand, type DoctorProbeOverrides } from './doctor.js';
import { buildSampleTriggerFixture, DEFAULT_FLOW_DIFF_GUARD_REF, renderFlowsGuardWorkflow, runInitMigrationScaffold } from './init-scaffold.js';
import { generateMcpClientConfig, isMcpClientKind, isMcpDeployMode, writeMcpClientConfigFile, type McpClientKind, type McpDeployMode } from './mcp-client-config.js';

export {
  attachImportWarningHints,
  attachValidationHints,
  buildSampleTriggerFixture,
  DEFAULT_FLOW_DIFF_GUARD_REF,
  formatValidationDiagnosticsHuman,
  generateMcpClientConfig,
  renderFlowsGuardWorkflow,
  suggestImportWarningHint,
  suggestValidationHint,
  type DoctorProbeOverrides,
  type McpClientKind,
  type McpDeployMode,
};

export type N8nImportOptionsWithDescriptors = N8nImportOptions & {
  readonly toolDescriptors?: ReadonlyMap<string, ToolSchemaPinDescriptor>;
};

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  fetch?: typeof fetch;
  importN8n?: (rawWorkflow: unknown, options?: N8nImportOptionsWithDescriptors) => N8nImportResult;
  doctorProbes?: DoctorProbeOverrides;
}

type Options = {
  path?: string;
  secondPath?: string;
  api?: string;
  token?: string;
  out?: string;
  flow?: string;
  limit?: string;
  expectedRevision?: string;
  trigger?: string;
  input?: string;
  from?: string;
  slug?: string;
  profile?: string;
  payload?: string;
  mode?: string;
  idempotencyKey?: string;
  waitTimeoutMs?: string;
  kind?: string;
  secretRef?: string;
  prefix?: string;
  auth?: string;
  maxTools?: string;
  hmacKeyEnv?: string;
  expectedKeyId?: string;
  timezone?: string;
  descriptors?: string;
  fromShopify?: string;
  fromN8n?: string;
  mcpClient?: string;
  dir?: string;
  guardRef?: string;
  stdout: boolean;
  prune: boolean;
  live: boolean;
  dryRun: boolean;
  overridePolicy: boolean;
  ignorePins: boolean;
  strict: boolean;
  refresh: boolean;
  json: boolean;
  allowUnsigned: boolean;
  includeLayout: boolean;
  failOnRisk: boolean;
  force: boolean;
  skipTest: boolean;
  fix: boolean;
  init: boolean;
  skipPorts: boolean;
};

type CommandGroup = 'authoring' | 'importers' | 'runtime';

interface CommandHelp {
  readonly name: string;
  readonly group: CommandGroup;
  readonly usage: string;
  readonly summary: string;
  readonly options: readonly (readonly [string, string])[];
  readonly notes?: readonly string[];
  readonly examples: readonly string[];
}

const COMMANDS: readonly CommandHelp[] = [
  {
    name: 'init',
    group: 'authoring',
    usage: 'archway-flows init [path] [--stdout] | init --from-shopify <file.flow> | init --from-n8n <file.json> | init --mcp-client <claude|cursor|codex>',
    summary: 'Scaffold a starter config, one-shot Shopify/n8n migration project, or verified MCP agent client config.',
    options: [
      ['[path]', 'Output file path for starter config (fails if file already exists unless --force)'],
      ['--stdout', 'Print the starter config JSON to stdout instead of writing a file'],
      ['--from-shopify <file>', 'Convert a Shopify Flow .flow/.json export into a complete project with CI diff guard and trigger fixture'],
      ['--from-n8n <file>', 'Convert an n8n workflow JSON export into a complete project with CI diff guard and trigger fixture'],
      ['--dir <path>', 'Target directory for --from-shopify / --from-n8n scaffolding (defaults to ./<slug>)'],
      ['--slug <slug>', 'Override generated flow slug during migration scaffolding'],
      ['--profile <profile>', 'Set tenant.connectProfileSlug on the migrated flow'],
      ['--timezone <tz>', 'IANA time zone for Shopify Flow schedule triggers'],
      ['--descriptors <path>', 'Custom Connect tool descriptors overriding the bundled TOP25 catalog'],
      ['--guard-ref <ref>', `Git ref for flow-diff-guard GitHub Action (defaults to ${DEFAULT_FLOW_DIFF_GUARD_REF})`],
      ['--skip-test', 'Skip automatic zero-write dry-run simulation during migration scaffolding'],
      ['--mcp-client <client>', 'Generate verified MCP config for claude (.mcp.json), cursor (.cursor/mcp.json), or codex (~/.codex/config.toml)'],
      ['--mode <standalone|estate>', 'MCP deployment mode for --mcp-client (defaults to standalone)'],
      ['--out <path>', 'Write --mcp-client config to a file instead of stdout'],
      ['--api <url>', 'Override Archway Flows API base URL in generated --mcp-client config'],
      ['--force', 'Allow overwriting existing files (never overwrites without --force)'],
      ['--json', 'Emit machine-readable JSON summary'],
    ],
    notes: [
      'Generated MCP configs reference environment variables only (never raw secrets).',
      'Migration scaffolding validates the flow, checks for unresolved blockers, and runs zero-write dry-run simulation automatically.',
    ],
    examples: [
      'archway-flows init',
      'archway-flows init --from-shopify order-tag.flow --dir ./order-tag-project',
      'archway-flows init --from-n8n workflow.n8n.json --dir ./my-flow --json',
      'archway-flows init --mcp-client claude',
      'archway-flows init --mcp-client cursor --mode estate --out .cursor/mcp.json',
      'archway-flows init --mcp-client codex --mode standalone',
    ],
  },
  {
    name: 'validate',
    group: 'authoring',
    usage: 'archway-flows validate <file> [--json]',
    summary: 'Validate a flow definition or archway.flows.config.v1 pack locally with actionable diagnostics.',
    options: [
      ['<file>', 'Path to a flow definition or config pack JSON file'],
      ['--json', 'Emit JSON output only without human diagnostic hints on stderr'],
    ],
    examples: [
      'archway-flows validate examples/commerce-order-review.flow.json',
      'archway-flows validate examples/commerce-order-review.flow.json --json',
    ],
  },
  {
    name: 'test',
    group: 'authoring',
    usage: 'archway-flows test <file> [--input <file|json>] [--payload <file>] [--trigger <file>] [--ignore-pins] [--strict] [--dry-run]',
    summary: 'Simulate a flow locally with zero external writes and per-step provenance.',
    options: [
      ['<file>', 'Path to a flow definition JSON file'],
      ['--input <file|json>', 'Trigger payload JSON file or inline JSON (preserves 64-bit integer IDs losslessly)'],
      ['--payload <file>', 'JSON file providing the trigger payload (alias for --input <file>)'],
      ['--trigger <file>', 'JSON file providing the trigger payload (alias for --input <file>)'],
      ['--ignore-pins', 'Strip non-trigger pinData entries so custom trigger input drives all branches'],
      ['--strict', 'Verify the simulated decision path (zero inconclusive branches and zero shadowed pinWarnings; zero live provider writes) and exit 1 when simulatedDecisionPathVerified is false'],
      ['--dry-run', 'Explicitly mark dry-run simulation mode'],
    ],
    notes: [
      'simulatedDecisionPathVerified is the canonical dry-run verification field (businessOutcomeVerified is a deprecated compatibility alias), always emitted alongside liveProviderVerified: false.',
    ],
    examples: [
      'archway-flows test examples/templates/commerce-high-value-order-hold.flow.json --dry-run',
      'archway-flows test flow.json --payload fixture.json --dry-run',
      'archway-flows test flow.json --input payload.json --ignore-pins',
      'archway-flows test flow.json --input \'{"payload":{"id":9007199254740993,"total_price":"10.00"}}\' --ignore-pins --strict',
    ],
  },
  {
    name: 'diff',
    group: 'authoring',
    usage: 'archway-flows diff <before.flow.json> <after.flow.json> [--json] [--include-layout] [--fail-on-risk]',
    summary: 'Compute a semantic diff and commerce governance risk report between two flow definitions or config envelopes.',
    options: [
      ['<before.flow.json>', 'Path to the baseline flow definition or archway.flows.config.v1 JSON file'],
      ['<after.flow.json>', 'Path to the updated flow definition or archway.flows.config.v1 JSON file'],
      ['--json', 'Emit machine-readable JSON diff and risk report'],
      ['--include-layout', 'Include ui coordinate and position changes in the diff'],
      ['--fail-on-risk', 'Exit with status 2 when one or more governance risk flags are detected'],
    ],
    notes: [
      'Ignores cosmetic key order, node/edge array order, and ui layout x/y coordinate noise unless --include-layout is set.',
      'Flags new_external_write, removed_approval_gate, tool_schema_pin_changed, error_handling_weakened, trigger_changed, and code_node_modified.',
    ],
    examples: [
      'archway-flows diff before.flow.json after.flow.json',
      'archway-flows diff before.flow.json after.flow.json --fail-on-risk --json',
      'archway-flows diff before.flow.json after.flow.json --include-layout',
    ],
  },
  {
    name: 'doctor',
    group: 'authoring',
    usage: 'archway-flows doctor [--json] [--fix] [--init] [--skip-ports] [--dir <path>]',
    summary: 'Run a fast local environment readiness check for Node.js, config runtime, WASM parity, stack ports, .env hygiene, and Docker.',
    options: [
      ['--json', 'Emit machine-readable JSON health report'],
      ['--fix', 'Apply safe, reversible local hygiene fixes (chmod 0600 .env; scaffold starter config in an empty project or with --init)'],
      ['--init', 'With --fix, scaffold a starter archway.flows.config.json if missing (never overwrites existing config)'],
      ['--skip-ports', 'Skip local 127.0.0.1 TCP port availability probes (4101, 4102, 4105, 7233, 5439)'],
      ['--dir <path>', 'Project directory to inspect for .env and archway.flows.config.json (defaults to current working directory)'],
    ],
    notes: [
      'Required checks cover local authoring and CLI execution (Node.js >= 22 and @archwayai/flows-config).',
      'Optional checks report compiled @archwayai/flows-kernel-wasm parity, self-hosted tooling (docker daemon, temporal, cargo, flows-worker), local stack ports (4101/4102/4105/7233/5439), and .env 0600 hygiene.',
      '--fix never overwrites existing configs or modifies .env secret contents.',
    ],
    examples: [
      'archway-flows doctor',
      'archway-flows doctor --json',
      'archway-flows doctor --fix',
      'archway-flows doctor --fix --init --dir ./my-project',
      'archway-flows doctor --skip-ports --json',
    ],
  },
  {
    name: 'import-n8n',
    group: 'importers',
    usage: 'archway-flows import-n8n <file> [--slug <slug>] [--profile <profile>] [--descriptors <path>] [--out <path>] [--stdout]',
    summary: 'Convert an n8n workflow JSON export into a validated Archway Flow definition.',
    options: [
      ['<file>', 'Path to an n8n workflow JSON export'],
      ['--slug <slug>', 'Override the generated flow slug'],
      ['--profile <profile>', 'Set tenant.connectProfileSlug on the imported flow'],
      ['--descriptors <path>', 'JSON file of Connect tool descriptors overriding the bundled TOP25 catalog'],
      ['--out <path>', 'Write the validated flow JSON to a new file'],
      ['--stdout', 'Print only the converted flow definition JSON'],
    ],
    examples: [
      'archway-flows import-n8n workflow.n8n.json --out converted.flow.json',
      'archway-flows import-n8n workflow.n8n.json --slug stripe-alert --profile billing --out stripe.flow.json',
      'archway-flows import-n8n workflow.n8n.json --descriptors tools.json --out converted.flow.json',
    ],
  },
  {
    name: 'import-shopify-flow',
    group: 'importers',
    usage: 'archway-flows import-shopify-flow <file> [--slug <slug>] [--profile <profile>] [--timezone <tz>] [--descriptors <path>] [--out <path>] [--json]',
    summary: 'Convert a Shopify Flow .flow or JSON export into a hash-pinned Archway Flow definition.',
    options: [
      ['<file>', 'Path to a Shopify Flow .flow or JSON export (max 2 MiB)'],
      ['--slug <slug>', 'Override the generated flow slug'],
      ['--profile <profile>', 'Set tenant.connectProfileSlug on the imported flow'],
      ['--timezone <tz>', 'IANA time zone for schedule triggers (for example America/New_York)'],
      ['--descriptors <path>', 'JSON file of Connect tool descriptors overriding the bundled TOP25 catalog'],
      ['--out <path>', 'Write the validated flow JSON to a new file'],
      ['--json', 'Emit machine-readable JSON output'],
    ],
    examples: [
      'archway-flows import-shopify-flow order-tag.flow --out order-tag.flow.json',
      'archway-flows import-shopify-flow order-tag.flow --slug tag-orders --profile store-primary --json',
      'archway-flows import-shopify-flow order-tag.flow --descriptors tools.json --out order-tag.flow.json',
    ],
  },
  {
    name: 'import-openapi',
    group: 'importers',
    usage: 'archway-flows import-openapi <spec> [--prefix <prefix>] [--slug <slug>] [--auth <kind>] [--max-tools <n>] [--out <path>]',
    summary: 'Generate a deterministic, hash-pinned Connect tool pack from an OpenAPI 3.x YAML or JSON spec.',
    options: [
      ['<spec>', 'Path to an OpenAPI 3.0 or 3.1 YAML or JSON file (max 2 MiB)'],
      ['--prefix <prefix>', 'Tool name prefix matching ^[a-z][a-z0-9_]{0,31}$'],
      ['--slug <slug>', 'Pack slug matching ^[a-z][a-z0-9-]{1,62}$'],
      ['--auth <kind>', 'Auth kind: oauth2, api_key, connection_string, or signed_webhook'],
      ['--max-tools <n>', 'Maximum generated tools (1 to 200)'],
      ['--out <path>', 'Write the generated Connect pack JSON to a new file'],
    ],
    examples: [
      'archway-flows import-openapi billing.yaml --prefix acme --slug acme-billing --out acme.pack.json',
    ],
  },
  {
    name: 'verify-bundle',
    group: 'importers',
    usage: 'archway-flows verify-bundle <file> [--hmac-key-env <ENV> [--expected-key-id <ID>]] [--allow-unsigned] [--json]',
    summary: 'Verify a run provenance bundle offline for chain integrity and HMAC signatures.',
    options: [
      ['<file>', 'Path to an exported provenance bundle JSON file (max 10 MiB)'],
      ['--hmac-key-env <ENV>', 'Environment variable holding the HMAC signing key'],
      ['--expected-key-id <ID>', 'Require a specific signature key ID (requires --hmac-key-env)'],
      ['--allow-unsigned', 'Allow verification of an unsigned bundle'],
      ['--json', 'Emit machine-readable JSON output'],
    ],
    examples: [
      'archway-flows verify-bundle run.provenance.json --hmac-key-env PROVENANCE_HMAC_KEY',
      'archway-flows verify-bundle run.provenance.json --allow-unsigned --json',
    ],
  },
  {
    name: 'plan',
    group: 'runtime',
    usage: 'archway-flows plan <file> [--api <url>] [--token <token>] [--prune] [--expected-revision <rev>] [--dry-run]',
    summary: 'Preview config-as-code changes against the API without applying them.',
    options: [
      ['<file>', 'Path to a flow definition or archway.flows.config.v1 file'],
      ['--api <url>', 'Flows API base URL (or ARCHWAY_FLOWS_API_URL)'],
      ['--token <token>', 'Bearer token (or ARCHWAY_FLOWS_TOKEN)'],
      ['--prune', 'Include removals of resources absent from the config file'],
      ['--expected-revision <rev>', 'Require the current server config revision to match'],
      ['--dry-run', 'Run plan in dry-run mode (default for plan)'],
    ],
    examples: [
      'archway-flows plan archway.flows.config.json --api http://127.0.0.1:4101',
    ],
  },
  {
    name: 'apply',
    group: 'runtime',
    usage: 'archway-flows apply <file> [--live | --dry-run] [--api <url>] [--token <token>] [--prune] [--expected-revision <rev>]',
    summary: 'Apply a flow definition or config pack (dry-run by default; pass --live to write).',
    options: [
      ['<file>', 'Path to a flow definition or archway.flows.config.v1 file'],
      ['--live', 'Plan and apply changes with optimistic revision and plan-hash checks'],
      ['--dry-run', 'Validate and preview without writing (default when --live is omitted)'],
      ['--prune', 'Remove resources absent from the config file'],
      ['--expected-revision <rev>', 'Require the current server config revision to match'],
      ['--api <url>', 'Flows API base URL (or ARCHWAY_FLOWS_API_URL)'],
      ['--token <token>', 'Bearer token (or ARCHWAY_FLOWS_TOKEN)'],
    ],
    examples: [
      'archway-flows apply archway.flows.config.json --live --api http://127.0.0.1:4101',
    ],
  },
  {
    name: 'list',
    group: 'runtime',
    usage: 'archway-flows list [--api <url>] [--token <token>]',
    summary: 'List flows in the current organization.',
    options: [
      ['--api <url>', 'Flows API base URL (or ARCHWAY_FLOWS_API_URL)'],
      ['--token <token>', 'Bearer token (or ARCHWAY_FLOWS_TOKEN)'],
    ],
    examples: [
      'archway-flows list --api http://127.0.0.1:4101',
    ],
  },
  {
    name: 'export',
    group: 'runtime',
    usage: 'archway-flows export [--out <path>] [--api <url>] [--token <token>]',
    summary: 'Export live flows and schedules as an archway.flows.config.v1 pack.',
    options: [
      ['--out <path>', 'Write the exported pack to a new file instead of stdout'],
      ['--api <url>', 'Flows API base URL (or ARCHWAY_FLOWS_API_URL)'],
      ['--token <token>', 'Bearer token (or ARCHWAY_FLOWS_TOKEN)'],
    ],
    examples: [
      'archway-flows export --out archway.flows.config.json --api http://127.0.0.1:4101',
    ],
  },
  {
    name: 'runs',
    group: 'runtime',
    usage: 'archway-flows runs [--flow <slug>] [--limit <n>] [--api <url>] [--token <token>]',
    summary: 'List recent workflow runs.',
    options: [
      ['--flow <slug>', 'Filter runs by flow slug'],
      ['--limit <n>', 'Maximum number of runs to return'],
      ['--api <url>', 'Flows API base URL (or ARCHWAY_FLOWS_API_URL)'],
      ['--token <token>', 'Bearer token (or ARCHWAY_FLOWS_TOKEN)'],
    ],
    examples: [
      'archway-flows runs --flow starter-flow --limit 20',
    ],
  },
  {
    name: 'replay',
    group: 'runtime',
    usage: 'archway-flows replay <run-id> --from <node-id> [--override-policy] [--idempotency-key <key>] [--api <url>] [--token <token>]',
    summary: 'Replay a historical run starting from a specific node.',
    options: [
      ['<run-id>', 'Run ID to replay'],
      ['--from <node-id>', 'Node ID to restart execution from'],
      ['--override-policy', 'Authorize replay past governed or non-idempotent steps'],
      ['--idempotency-key <key>', 'Deduplication key for the replay request'],
      ['--api <url>', 'Flows API base URL (or ARCHWAY_FLOWS_API_URL)'],
      ['--token <token>', 'Bearer token (or ARCHWAY_FLOWS_TOKEN)'],
    ],
    examples: [
      'archway-flows replay run_123 --from notify_ops --api http://127.0.0.1:4101',
    ],
  },
  {
    name: 'discover-tools',
    group: 'runtime',
    usage: 'archway-flows discover-tools <profile> [--refresh] [--api <url>] [--token <token>]',
    summary: 'List Connect MCP tools and schema hashes for a tenant profile.',
    options: [
      ['<profile>', 'Connect profile slug (or pass --profile <slug>)'],
      ['--profile <slug>', 'Connect profile slug'],
      ['--refresh', 'Bypass cached tool schemas and re-query Connect'],
      ['--api <url>', 'Flows API base URL (or ARCHWAY_FLOWS_API_URL)'],
      ['--token <token>', 'Bearer token (or ARCHWAY_FLOWS_TOKEN)'],
    ],
    examples: [
      'archway-flows discover-tools store-primary --refresh',
    ],
  },
  {
    name: 'trigger',
    group: 'runtime',
    usage: 'archway-flows trigger <slug> [--payload <file>] [--mode <sync|async>] [--idempotency-key <key>] [--wait-timeout-ms <ms>] [--api <url>] [--token <token>]',
    summary: 'Trigger a published manual or mcp_tool flow through the agent MCP endpoint.',
    options: [
      ['<slug>', 'Published flow slug (or pass --slug <slug>)'],
      ['--slug <slug>', 'Published flow slug'],
      ['--payload <file>', 'Path to a JSON object file for the trigger payload'],
      ['--mode <sync|async>', 'Execution mode: sync or async'],
      ['--idempotency-key <key>', 'Deduplication key for safe retries'],
      ['--wait-timeout-ms <ms>', 'Sync wait timeout in milliseconds (100 to 15000)'],
      ['--api <url>', 'Flows API base URL (or ARCHWAY_FLOWS_API_URL)'],
      ['--token <token>', 'Bearer token (or ARCHWAY_FLOWS_TOKEN)'],
    ],
    examples: [
      'archway-flows trigger lookup-order --payload payload.json --mode async',
    ],
  },
  {
    name: 'watch',
    group: 'runtime',
    usage: 'archway-flows watch <run-id> [--api <url>] [--token <token>]',
    summary: 'Stream live Server-Sent Events for a workflow run until it finishes.',
    options: [
      ['<run-id>', 'Run ID to watch'],
      ['--api <url>', 'Flows API base URL (or ARCHWAY_FLOWS_API_URL)'],
      ['--token <token>', 'Bearer token (or ARCHWAY_FLOWS_TOKEN)'],
    ],
    examples: [
      'archway-flows watch run_42 --api http://127.0.0.1:4101',
    ],
  },
  {
    name: 'mint-token',
    group: 'runtime',
    usage: 'archway-flows mint-token <slug> [--kind <webhook|form|chat>] [--secret-ref <ref>] [--api <url>] [--token <token>]',
    summary: 'Mint or rotate an ingress token for a webhook, form, or chat trigger.',
    options: [
      ['<slug>', 'Flow slug (or pass --slug <slug>)'],
      ['--slug <slug>', 'Flow slug'],
      ['--kind <kind>', 'Trigger kind: webhook (default), form, or chat'],
      ['--secret-ref <ref>', 'Token-bound webhook_secret_ref (for example env:ARCHWAY_FLOWS_WH_SHOPIFY)'],
      ['--api <url>', 'Flows API base URL (or ARCHWAY_FLOWS_API_URL)'],
      ['--token <token>', 'Bearer token (or ARCHWAY_FLOWS_TOKEN)'],
    ],
    examples: [
      'archway-flows mint-token shopify-webhook-vip-order-tag --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_SHOPIFY',
      'archway-flows mint-token crm-intake --kind form',
    ],
  },
  {
    name: 'approvals',
    group: 'runtime',
    usage: 'archway-flows approvals [--flow <slug>] [--limit <n>] [--api <url>] [--token <token>]',
    summary: 'List runs currently waiting for approval (standalone or Action Ledger).',
    options: [
      ['--flow <slug>', 'Filter pending approvals by flow slug'],
      ['--limit <n>', 'Maximum number of runs to return'],
      ['--api <url>', 'Flows API base URL (or ARCHWAY_FLOWS_API_URL)'],
      ['--token <token>', 'Bearer token (or ARCHWAY_FLOWS_TOKEN)'],
    ],
    examples: [
      'archway-flows approvals --flow commerce-high-value-order-hold --limit 10',
    ],
  },
];

const COMMAND_HELP = new Map<string, CommandHelp>(COMMANDS.map(cmd => [cmd.name, cmd]));
const COMMAND_USAGE_LINE = `Usage: archway-flows <${COMMANDS.map(cmd => cmd.name).join('|')}>`;
const GROUP_LABELS: readonly (readonly [CommandGroup, string])[] = [
  ['authoring', 'Authoring and validation'],
  ['importers', 'Importers and provenance'],
  ['runtime', 'Deployment and runtime'],
];

function formatTable(rows: readonly (readonly [string, string])[]): string[] {
  const width = rows.reduce((max, [label]) => Math.max(max, label.length), 0);
  return rows.map(([label, desc]) => `  ${label.padEnd(width + 2)}${desc}`);
}

function formatGlobalHelp(): string {
  const lines = [
    'archway-flows - CLI for Archway Flows workflows, importers, and runtime operations',
    '',
    'Usage:',
    '  archway-flows <command> [options]',
    '  archway-flows help <command>',
    '  archway-flows <command> --help',
    '',
  ];
  for (const [group, heading] of GROUP_LABELS) {
    lines.push(`${heading}:`);
    const rows = COMMANDS.filter(cmd => cmd.group === group).map(cmd => [cmd.name, cmd.summary] as const);
    lines.push(...formatTable(rows), '');
  }
  lines.push(
    'Global options:',
    ...formatTable([
      ['-h, --help', 'Show usage for archway-flows or a specific command'],
      ['-v, --version', 'Print the CLI version'],
      ['--api <url>', 'Flows API base URL (defaults to ARCHWAY_FLOWS_API_URL)'],
      ['--token <token>', 'Bearer token (defaults to ARCHWAY_FLOWS_TOKEN)'],
    ]),
    '',
    'Examples:',
    '  archway-flows init --from-shopify order-tag.flow --dir ./order-tag',
    '  archway-flows init --mcp-client claude',
    '  archway-flows doctor --fix',
    '  archway-flows validate examples/commerce-order-review.flow.json',
    '  archway-flows test examples/templates/commerce-high-value-order-hold.flow.json --dry-run',
    '  archway-flows plan archway.flows.config.json --api http://127.0.0.1:4101',
    '',
    'Run `archway-flows <command> --help` for detailed flags and examples.',
  );
  return `${lines.join('\n')}\n`;
}

function formatCommandHelp(spec: CommandHelp): string {
  const lines = [
    spec.summary,
    '',
    'Usage:',
    `  ${spec.usage}`,
    '',
    'Options:',
    ...formatTable([...spec.options, ['-h, --help', 'Show help for this command']]),
    ...(spec.notes && spec.notes.length > 0
      ? ['', 'Notes:', ...spec.notes.map(note => `  ${note}`)]
      : []),
    '',
    'Examples:',
    ...spec.examples.map(example => `  ${example}`),
  ];
  return `${lines.join('\n')}\n`;
}

let cachedCliVersion: string | undefined;

async function readCliVersion(): Promise<string> {
  if (cachedCliVersion !== undefined) return cachedCliVersion;
  const raw = await readFile(new URL('../package.json', import.meta.url), 'utf8');
  const parsed = JSON.parse(raw) as { version?: unknown };
  if (typeof parsed.version !== 'string' || !parsed.version.trim()) {
    throw new Error('CLI package version is unavailable');
  }
  cachedCliVersion = parsed.version.trim();
  return cachedCliVersion;
}

const valueOptions = new Map<string, 'api' | 'token' | 'out' | 'flow' | 'limit' | 'expectedRevision' | 'trigger' | 'input' | 'from' | 'slug' | 'profile' | 'payload' | 'mode' | 'idempotencyKey' | 'waitTimeoutMs' | 'kind' | 'secretRef' | 'prefix' | 'auth' | 'maxTools' | 'hmacKeyEnv' | 'expectedKeyId' | 'timezone' | 'descriptors' | 'fromShopify' | 'fromN8n' | 'mcpClient' | 'dir' | 'guardRef'>([
  ['--api', 'api'], ['--token', 'token'], ['--out', 'out'], ['--flow', 'flow'],
  ['--limit', 'limit'], ['--expected-revision', 'expectedRevision'],
  ['--trigger', 'trigger'], ['--input', 'input'], ['--from', 'from'], ['--slug', 'slug'], ['--profile', 'profile'],
  ['--payload', 'payload'], ['--mode', 'mode'], ['--idempotency-key', 'idempotencyKey'],
  ['--wait-timeout-ms', 'waitTimeoutMs'], ['--kind', 'kind'], ['--secret-ref', 'secretRef'],
  ['--prefix', 'prefix'], ['--auth', 'auth'], ['--max-tools', 'maxTools'],
  ['--hmac-key-env', 'hmacKeyEnv'], ['--expected-key-id', 'expectedKeyId'], ['--timezone', 'timezone'],
  ['--descriptors', 'descriptors'], ['--from-shopify', 'fromShopify'], ['--from-n8n', 'fromN8n'],
  ['--mcp-client', 'mcpClient'], ['--dir', 'dir'], ['--guard-ref', 'guardRef'],
] as const);
const flagOptions = new Map<string, 'stdout' | 'prune' | 'live' | 'dryRun' | 'overridePolicy' | 'ignorePins' | 'strict' | 'refresh' | 'json' | 'allowUnsigned' | 'includeLayout' | 'failOnRisk' | 'force' | 'skipTest' | 'fix' | 'init' | 'skipPorts'>([
  ['--stdout', 'stdout'], ['--prune', 'prune'], ['--live', 'live'],
  ['--dry-run', 'dryRun'], ['--override-policy', 'overridePolicy'], ['--ignore-pins', 'ignorePins'], ['--strict', 'strict'], ['--refresh', 'refresh'],
  ['--json', 'json'], ['--allow-unsigned', 'allowUnsigned'], ['--include-layout', 'includeLayout'], ['--fail-on-risk', 'failOnRisk'],
  ['--force', 'force'], ['--skip-test', 'skipTest'], ['--fix', 'fix'], ['--init', 'init'], ['--skip-ports', 'skipPorts'],
] as const);

function parseOptions(args: readonly string[]): Options {
  const options: Options = {
    stdout: false, prune: false, live: false, dryRun: false, overridePolicy: false, ignorePins: false, strict: false, refresh: false, json: false, allowUnsigned: false, includeLayout: false, failOnRisk: false,
    force: false, skipTest: false, fix: false, init: false, skipPorts: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    const valueOption = valueOptions.get(arg);
    if (valueOption) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      options[valueOption] = value;
    } else {
      const flag = flagOptions.get(arg);
      if (flag) options[flag] = true;
      else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
      else if (!options.path) options.path = arg;
      else if (!options.secondPath) options.secondPath = arg;
      else throw new Error('Unexpected positional argument');
    }
  }
  return options;
}

const starter = {
  schema: 'archway.flows.definition.v1', slug: 'starter-flow', title: 'Starter flow',
  tenant: { connectProfileSlug: 'store-primary' },
  trigger: { id: 'start', type: 'manual' },
  nodes: [{ id: 'done', type: 'noop' }],
  edges: [{ from: 'start', port: 'out', to: 'done' }],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const JSON_INTEGER_TOKEN_RE = /^-?(?:0|[1-9]\d*)$/;

export function parseJsonPreservingUnsafeIds(raw: string): unknown {
  const initial = JSON.parse(raw) as unknown;
  if (!/\d{16}/.test(raw)) return initial;

  let out = '';
  let lastCopied = 0;
  let mutated = false;
  let i = 0;
  const len = raw.length;

  while (i < len) {
    const ch = raw.charCodeAt(i);
    if (ch === 0x22 /* " */) {
      i += 1;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c === 0x5c /* \ */) {
          i += 2;
        } else if (c === 0x22 /* " */) {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === 0x2d /* - */ || (ch >= 0x30 /* 0 */ && ch <= 0x39 /* 9 */)) {
      const start = i;
      if (raw.charCodeAt(i) === 0x2d) i += 1;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c >= 0x30 && c <= 0x39) i += 1;
        else break;
      }
      let isInteger = true;
      if (i < len && raw.charCodeAt(i) === 0x2e /* . */) {
        isInteger = false;
        i += 1;
        while (i < len) {
          const c = raw.charCodeAt(i);
          if (c >= 0x30 && c <= 0x39) i += 1;
          else break;
        }
      }
      if (i < len && (raw.charCodeAt(i) === 0x65 /* e */ || raw.charCodeAt(i) === 0x45 /* E */)) {
        isInteger = false;
        i += 1;
        if (i < len && (raw.charCodeAt(i) === 0x2b /* + */ || raw.charCodeAt(i) === 0x2d /* - */)) {
          i += 1;
        }
        while (i < len) {
          const c = raw.charCodeAt(i);
          if (c >= 0x30 && c <= 0x39) i += 1;
          else break;
        }
      }
      if (isInteger) {
        const token = raw.slice(start, i);
        const digitLen = token.startsWith('-') ? token.length - 1 : token.length;
        if (digitLen >= 16 && JSON_INTEGER_TOKEN_RE.test(token)) {
          const big = BigInt(token);
          if (big < MIN_SAFE_BIGINT || big > MAX_SAFE_BIGINT) {
            out += raw.slice(lastCopied, start);
            out += `"${token}"`;
            lastCopied = i;
            mutated = true;
          }
        }
      }
      continue;
    }
    i += 1;
  }

  if (!mutated) return initial;
  out += raw.slice(lastCopied);
  return JSON.parse(out) as unknown;
}

async function readJson(path: string | undefined): Promise<unknown> {
  if (!path) throw new Error('A JSON file path is required');
  return parseJsonPreservingUnsafeIds(await readFile(path, 'utf8'));
}

async function readTestInput(options: Options): Promise<unknown> {
  if (options.trigger !== undefined) {
    return readJson(options.trigger);
  }
  if (options.payload !== undefined) {
    return readJson(options.payload);
  }
  if (options.input !== undefined) {
    const trimmed = options.input.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      return parseJsonPreservingUnsafeIds(trimmed);
    }
    return readJson(options.input);
  }
  return undefined;
}

function validationResult(value: unknown) {
  if (isRecord(value) && value.schema === 'archway.flows.definition.v1') return validateFlowDefinition(value);
  return validateFlowsConfig(value);
}

function packFromInput(value: unknown) {
  if (isRecord(value) && value.schema === 'archway.flows.definition.v1') {
    return buildFlowsConfigEnvelope({ flows: [value] });
  }
  return value;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export type DryRunStepProvenanceKind = 'executed' | 'simulated' | 'pinned' | 'suppressed' | 'skipped';

export type DryRunCodeEvaluator = (node: Record<string, unknown>, input: unknown) => unknown | Promise<unknown>;

type DryRunSimulationOptionsWithCode = DryRunSimulationOptions & {
  readonly codeEvaluator?: DryRunCodeEvaluator;
};

type DryRunStepTraceWithExecutionKind = DryRunStepTrace & {
  readonly executionKind?: DryRunStepProvenanceKind;
};

export interface DryRunStepProvenance {
  readonly nodeId: string;
  readonly type: string;
  readonly status: 'succeeded' | 'failed' | 'unreached';
  readonly provenance: DryRunStepProvenanceKind;
  readonly reason: string;
  readonly inconclusive?: true;
  readonly dependsOnSyntheticSteps?: readonly string[];
}

export interface DryRunProvenanceSummary {
  readonly externalCallsExecuted: 0;
  readonly counts: Readonly<Record<DryRunStepProvenanceKind, number>>;
  readonly inconclusive: readonly string[];
  readonly steps: readonly DryRunStepProvenance[];
}

interface DeclaredNodeInfo {
  readonly id: string;
  readonly type: string;
  readonly node: Record<string, unknown>;
  readonly parentLoopId?: string;
}

const DRY_RUN_CODE_TIMEOUT_MS = 150;
const DRY_RUN_CODE_MAX_SOURCE_BYTES = 512 * 1024;
const DRY_RUN_CODE_MAX_JSON_BYTES = 1024 * 1024;
const DRY_RUN_MAX_FALLBACK_CODE_PASSES = 64;
const JS_CODE_LANGUAGES = new Set(['javascript', 'js', 'typescript', 'ts']);
const EXPORT_DEFAULT_LINE_RE = /(^|\r?\n)([ \t]*)export\s+default\s+/;
const DISALLOWED_IMPORT_LINE_RE = /(^|\r?\n)[ \t]*import\s+(?:[\s\S]*?\s+from\s+)?['"]/;
const STEP_REF_PATH_RE = /^steps\.([a-z_][a-z0-9_]{0,62})(?:\.|$)/;
const LOOP_REF_PATH_RE = /^loop(?:\.|$)/;
const EXPR_STEP_REF_RE = /(?<![A-Za-z0-9_$.])steps\.([a-z_][a-z0-9_]{0,62})(?![A-Za-z0-9_])/g;
const EXPR_LOOP_REF_RE = /(?<![A-Za-z0-9_$.])loop(?:\.[A-Za-z_][A-Za-z0-9_]*|(?![A-Za-z0-9_]))/;
const EXPR_STRING_LITERAL_RE = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g;
const NODE_DATA_INPUT_KEYS = [
  'input', 'args', 'params', 'query', 'output', 'fields', 'merge', 'source', 'items',
  'left', 'right', 'sourceA', 'sourceB', 'keyExpr', 'key', 'body', 'headers', 'url',
  'mapping', 'template', 'status', 'instructions',
] as const;

const PURE_KERNEL_NODE_TYPES = new Set([
  'transform',
  'branch',
  'switch',
  'split_out',
  'aggregate',
  'sort',
  'limit',
  'dedupe',
  'compare_datasets',
  'noop',
  'for_each',
  'parallel',
  'merge',
  'respond_to_webhook',
  'stop_and_error',
]);

const EXTERNAL_ACTION_NODE_TYPES = new Set(['cli', 'subflow', 'agent', 'agent_loop']);
const READ_ONLY_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function isJsCodeNodeDef(node: Record<string, unknown> | undefined): boolean {
  if (!node || node.type !== 'code' || typeof node.code !== 'string') return false;
  if (node.language === undefined) return true;
  return typeof node.language === 'string' && JS_CODE_LANGUAGES.has(node.language.toLowerCase());
}

function stripOptionalTypeScript(source: string): string {
  const mod = nodeModule as { stripTypeScriptTypes?: (code: string) => string };
  if (typeof mod.stripTypeScriptTypes !== 'function') {
    throw new Error('TypeScript dry-run code evaluation requires Node.js stripTypeScriptTypes support');
  }
  return mod.stripTypeScriptTypes(source);
}

export function evaluateDryRunJsCode(node: Record<string, unknown>, input: unknown): unknown {
  const rawCode = typeof node.code === 'string' ? node.code : '';
  if (!rawCode.trim()) throw new Error('Code node source must be non-empty');
  if (Buffer.byteLength(rawCode, 'utf8') > DRY_RUN_CODE_MAX_SOURCE_BYTES) {
    throw new Error(`Code node source exceeds ${DRY_RUN_CODE_MAX_SOURCE_BYTES} bytes`);
  }
  if (DISALLOWED_IMPORT_LINE_RE.test(rawCode)) {
    throw new Error('Static imports are not allowed in dry-run code evaluation');
  }
  const lang = typeof node.language === 'string' ? node.language.toLowerCase() : 'javascript';
  const isTs = lang === 'typescript' || lang === 'ts';

  let preparedBody: string;
  if (EXPORT_DEFAULT_LINE_RE.test(rawCode)) {
    const stripped = isTs ? stripOptionalTypeScript(rawCode) : rawCode;
    preparedBody = stripped.replace(EXPORT_DEFAULT_LINE_RE, '$1$2const __archway_default__ = ');
  } else {
    const wrappedSource = isTs
      ? `function __archway_entry__(input: any) {\n${rawCode}\n; if (typeof run === 'function') { return run(input); }\nif (typeof main === 'function') { return main(input); }\n}`
      : `function __archway_entry__(input) {\n${rawCode}\n; if (typeof run === 'function') { return run(input); }\nif (typeof main === 'function') { return main(input); }\n}`;
    const stripped = isTs ? stripOptionalTypeScript(wrappedSource) : wrappedSource;
    preparedBody = `${stripped}\nconst __archway_default__ = __archway_entry__;`;
  }

  let inputJson: string;
  try {
    inputJson = JSON.stringify(input === undefined ? null : input);
  } catch {
    throw new Error('Code node input is not JSON-serializable');
  }
  if (typeof inputJson !== 'string') inputJson = 'null';
  if (Buffer.byteLength(inputJson, 'utf8') > DRY_RUN_CODE_MAX_JSON_BYTES) {
    throw new Error(`Code node input exceeds ${DRY_RUN_CODE_MAX_JSON_BYTES} bytes`);
  }

  const sandbox = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(sandbox, '__archwayInputJson__', {
    value: inputJson,
    writable: false,
    enumerable: false,
    configurable: true,
  });
  const context = createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });

  const runnerSource = [
    '"use strict";',
    '(() => {',
    '  const __jsonParse = JSON.parse;',
    '  const __jsonStringify = JSON.stringify;',
    '  const __objectFreeze = Object.freeze;',
    '  const __objectIsFrozen = Object.isFrozen;',
    '  const __objectKeys = Object.keys;',
    '  const __rawInput = __archwayInputJson__;',
    '  delete globalThis.__archwayInputJson__;',
    '  const __deepFreeze = (val, depth) => {',
    '    if (depth > 64 || val === null || typeof val !== "object") return val;',
    '    if (!__objectIsFrozen(val)) __objectFreeze(val);',
    '    const keys = __objectKeys(val);',
    '    for (let i = 0; i < keys.length; i++) __deepFreeze(val[keys[i]], depth + 1);',
    '    return val;',
    '  };',
    '  const __input = __deepFreeze(__jsonParse(__rawInput), 0);',
    '  const __entry = (() => {',
    preparedBody,
    '    return __archway_default__;',
    '  })();',
    '  if (typeof __entry !== "function") {',
    '    throw new TypeError("Code node default export must be a function");',
    '  }',
    '  const __out = __entry(__input);',
    '  if (__out !== null && (typeof __out === "object" || typeof __out === "function") && typeof __out.then === "function") {',
    '    throw new TypeError("Async code nodes are not supported in synchronous dry-run evaluation");',
    '  }',
    '  if (__out === undefined) return "null";',
    '  const __serialized = __jsonStringify(__out);',
    '  if (typeof __serialized !== "string") {',
    '    throw new TypeError("Code node must return a JSON-serializable value");',
    '  }',
    '  return __serialized;',
    '})()',
  ].join('\n');

  const script = new Script(runnerSource, { filename: 'archway-dry-run-code.js' });
  const serializedOutput = script.runInContext(context, { timeout: DRY_RUN_CODE_TIMEOUT_MS }) as unknown;
  if (typeof serializedOutput !== 'string') {
    throw new Error('Code node evaluation did not return serialized JSON');
  }
  if (Buffer.byteLength(serializedOutput, 'utf8') > DRY_RUN_CODE_MAX_JSON_BYTES) {
    throw new Error(`Code node output exceeds ${DRY_RUN_CODE_MAX_JSON_BYTES} bytes`);
  }
  const parsed = parseJsonPreservingUnsafeIds(serializedOutput);
  if (scanRawSecrets(parsed).length > 0) {
    throw new Error('Raw secrets forbidden in code output');
  }
  return parsed;
}

function collectDeclaredNodes(
  rawNodes: unknown,
  out: DeclaredNodeInfo[],
  byId: Map<string, Record<string, unknown>>,
  loopParents: Map<string, string>,
  parentLoopId?: string,
  depth = 0,
): void {
  if (depth > 16 || !Array.isArray(rawNodes)) return;
  for (const entry of rawNodes) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.type !== 'string') continue;
    if (!byId.has(entry.id)) {
      byId.set(entry.id, entry);
      if (parentLoopId !== undefined) loopParents.set(entry.id, parentLoopId);
      out.push({ id: entry.id, type: entry.type, node: entry, ...(parentLoopId !== undefined ? { parentLoopId } : {}) });
    }
    if (entry.type === 'for_each') {
      if (Array.isArray(entry.body)) {
        collectDeclaredNodes(entry.body, out, byId, loopParents, entry.id, depth + 1);
      } else if (isRecord(entry.body) && Array.isArray(entry.body.nodes)) {
        collectDeclaredNodes(entry.body.nodes, out, byId, loopParents, entry.id, depth + 1);
      }
    }
  }
}

function collectEdgeLoopParents(
  rawEdges: unknown,
  nodeMap: Map<string, Record<string, unknown>>,
  loopParents: Map<string, string>,
): void {
  if (!Array.isArray(rawEdges)) return;
  const edges = rawEdges.filter(
    (e): e is { from: string; to: string; port: string } =>
      isRecord(e) && typeof e.from === 'string' && typeof e.to === 'string' && typeof e.port === 'string',
  );
  for (const [id, node] of nodeMap) {
    if (node.type !== 'for_each' || Array.isArray(node.body) || (isRecord(node.body) && Array.isArray(node.body.nodes))) {
      continue;
    }
    const starts = edges.filter(e => e.from === id && (e.port === 'item' || e.port === 'body')).map(e => e.to);
    const seen = new Set<string>(starts);
    const queue = [...starts];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      if (!loopParents.has(curr)) loopParents.set(curr, id);
      for (const e of edges) {
        if (e.from === curr && e.to !== id && !seen.has(e.to)) {
          seen.add(e.to);
          queue.push(e.to);
        }
      }
    }
  }
}

function extractStepAndLoopRefs(
  value: unknown,
  stepRefs: Set<string>,
  state: { usesLoop: boolean },
  allowBareScopeString = false,
  depth = 0,
): void {
  if (depth > 32 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (!allowBareScopeString) return;
    const stepMatch = STEP_REF_PATH_RE.exec(value);
    if (stepMatch?.[1]) stepRefs.add(stepMatch[1]);
    if (LOOP_REF_PATH_RE.test(value)) state.usesLoop = true;
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractStepAndLoopRefs(item, stepRefs, state, false, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  if (typeof value.$expr === 'string') {
    const stripped = value.$expr.replace(EXPR_STRING_LITERAL_RE, '""');
    EXPR_STEP_REF_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = EXPR_STEP_REF_RE.exec(stripped)) !== null) {
      if (match[1]) stepRefs.add(match[1]);
    }
    if (EXPR_LOOP_REF_RE.test(stripped)) state.usesLoop = true;
    return;
  }
  if (typeof value.path === 'string') {
    const stepMatch = STEP_REF_PATH_RE.exec(value.path);
    if (stepMatch?.[1]) stepRefs.add(stepMatch[1]);
    if (LOOP_REF_PATH_RE.test(value.path)) state.usesLoop = true;
  }
  for (const child of Object.values(value)) {
    extractStepAndLoopRefs(child, stepRefs, state, false, depth + 1);
  }
}

function collectNodeDependencyRefs(
  nodeDef: Record<string, unknown> | undefined,
  mode: 'condition' | 'inputs',
): { readonly stepRefs: Set<string>; readonly usesLoop: boolean } {
  const stepRefs = new Set<string>();
  const state = { usesLoop: false };
  if (!nodeDef) return { stepRefs, usesLoop: false };
  if (mode === 'condition') {
    if (nodeDef.type === 'branch') {
      extractStepAndLoopRefs(nodeDef.condition, stepRefs, state, false, 0);
    } else if (nodeDef.type === 'switch' && Array.isArray(nodeDef.cases)) {
      for (const entry of nodeDef.cases) {
        if (!isRecord(entry)) continue;
        extractStepAndLoopRefs(entry.condition ?? entry.when, stepRefs, state, false, 0);
      }
    }
    return { stepRefs, usesLoop: state.usesLoop };
  }
  for (const key of NODE_DATA_INPUT_KEYS) {
    if (Object.hasOwn(nodeDef, key)) {
      extractStepAndLoopRefs(nodeDef[key], stepRefs, state, true, 0);
    }
  }
  return { stepRefs, usesLoop: state.usesLoop };
}

function classifyDryRunStep(
  step: DryRunStepTraceWithExecutionKind,
  nodeDef: Record<string, unknown> | undefined,
  executedReadOnlyHooks: number,
): { readonly provenance: DryRunStepProvenanceKind; readonly reason: string } {
  if (step.usedPinData || step.executionKind === 'pinned') {
    return { provenance: 'pinned', reason: 'pin_data' };
  }
  const outputObj = isRecord(step.output) ? step.output : null;
  if (
    outputObj !== null &&
    outputObj.skipped === true &&
    (outputObj.runMode === 'draft' || nodeDef?.runMode === 'draft')
  ) {
    return { provenance: 'skipped', reason: 'draft_mode' };
  }
  if (
    step.paused === true ||
    (outputObj !== null && outputObj.paused === true && (outputObj.runMode === 'manual' || nodeDef?.runMode === 'manual'))
  ) {
    return { provenance: 'suppressed', reason: 'manual_approval_paused' };
  }
  if (step.type === 'approval') {
    return {
      provenance: classifyDryRunStepExecutionKind(nodeDef ?? { type: step.type }, { usedPin: false, runMode: 'live' }),
      reason: 'approval_suppressed_in_dry_run',
    };
  }
  if (step.type === 'http_request') {
    const provenance = classifyDryRunStepExecutionKind(nodeDef ?? { type: step.type }, { usedPin: false, runMode: 'live' });
    return provenance === 'simulated'
      ? { provenance, reason: 'synthetic_http_read_output' }
      : { provenance, reason: 'http_write_suppressed' };
  }
  if (step.type === 'connect_tool') {
    const provenance = classifyDryRunStepExecutionKind(nodeDef ?? { type: step.type }, { usedPin: false, runMode: 'live' });
    return provenance === 'simulated'
      ? { provenance, reason: 'synthetic_read_only_tool_output' }
      : { provenance, reason: 'external_write_suppressed' };
  }
  if (EXTERNAL_ACTION_NODE_TYPES.has(step.type)) {
    const provenance = classifyDryRunStepExecutionKind(nodeDef ?? { type: step.type }, { usedPin: false, runMode: 'live' });
    return provenance === 'suppressed'
      ? { provenance, reason: 'external_action_suppressed' }
      : { provenance, reason: 'synthetic_read_only_output' };
  }
  if (step.type === 'file_transform') {
    const provenance = step.skippedWrite === true
      ? 'suppressed'
      : classifyDryRunStepExecutionKind(nodeDef ?? { type: step.type }, { usedPin: false, runMode: 'live' });
    return provenance === 'suppressed'
      ? { provenance, reason: 'external_write_suppressed' }
      : { provenance, reason: 'synthetic_file_transform_output' };
  }
  if (step.type === 'code') {
    if (step.executionKind === 'executed') {
      return { provenance: 'executed', reason: 'code_evaluated' };
    }
    const isStubbedCode =
      step.executionKind === 'simulated' ||
      step.skippedWrite === true ||
      (outputObj !== null &&
        outputObj.dryRun === true &&
        (outputObj.skippedWrite === true || outputObj.simulated === true));
    return isStubbedCode
      ? { provenance: 'simulated', reason: 'code_not_evaluated_in_dry_run' }
      : { provenance: 'executed', reason: 'code_evaluated' };
  }
  if (step.type === 'query' || step.type === 'refresh_entity') {
    if (step.executionKind === 'executed') {
      return { provenance: 'executed', reason: 'read_only_hook_executed' };
    }
    const isSynthetic = outputObj !== null && outputObj.dryRun === true;
    return !isSynthetic && executedReadOnlyHooks > 0
      ? { provenance: 'executed', reason: 'read_only_hook_executed' }
      : { provenance: 'simulated', reason: 'synthetic_read_only_output' };
  }
  if (step.type === 'wait' || step.type === 'hold_until') {
    return { provenance: 'simulated', reason: 'timer_simulated' };
  }
  if (step.type === 'llm') {
    return { provenance: 'simulated', reason: 'synthetic_llm_preview' };
  }
  if (step.skippedWrite === true) {
    return { provenance: 'suppressed', reason: 'external_write_suppressed' };
  }
  if (outputObj !== null && outputObj.dryRun === true && outputObj.simulated === true) {
    return { provenance: 'simulated', reason: 'synthetic_dry_run_output' };
  }
  if (PURE_KERNEL_NODE_TYPES.has(step.type)) {
    return { provenance: 'executed', reason: 'kernel_evaluated' };
  }
  return { provenance: step.executionKind ?? 'simulated', reason: 'synthetic_dry_run_output' };
}

export function buildDryRunProvenance(
  definition: unknown,
  result: DryRunSimulationResult & { readonly trace?: readonly DryRunStepTraceWithExecutionKind[] },
): DryRunProvenanceSummary {
  const declaredNodes: DeclaredNodeInfo[] = [];
  const nodeMap = new Map<string, Record<string, unknown>>();
  const loopParents = new Map<string, string>();
  if (isRecord(definition)) {
    collectDeclaredNodes(definition.nodes, declaredNodes, nodeMap, loopParents);
    collectEdgeLoopParents(definition.edges, nodeMap, loopParents);
  }
  const traceSteps: readonly DryRunStepTraceWithExecutionKind[] = Array.isArray(result.steps)
    ? result.steps
    : Array.isArray(result.trace)
      ? result.trace
      : [];
  const reachedIds = new Set<string>();
  const classifiedSteps: DryRunStepProvenance[] = [];
  const syntheticSourcesByStep = new Map<string, Set<string>>();
  const inconclusiveBranchIds: string[] = [];
  const seenInconclusive = new Set<string>();

  const collectSyntheticDeps = (nodeId: string, refs: { readonly stepRefs: Set<string>; readonly usesLoop: boolean }): string[] => {
    const found = new Set<string>();
    for (const refId of refs.stepRefs) {
      const sources = syntheticSourcesByStep.get(refId);
      if (sources) {
        for (const src of sources) found.add(src);
      }
    }
    if (refs.usesLoop) {
      const parentLoop = loopParents.get(nodeId);
      if (parentLoop) {
        const sources = syntheticSourcesByStep.get(parentLoop);
        if (sources) {
          for (const src of sources) found.add(src);
        }
      }
    }
    return [...found];
  };

  for (const step of traceSteps) {
    reachedIds.add(step.nodeId);
    const nodeDef = nodeMap.get(step.nodeId);
    const { provenance, reason } = classifyDryRunStep(
      step,
      nodeDef,
      result.executedReadOnlyHooks,
    );
    let inconclusiveDeps: string[] = [];
    if (step.type === 'branch' || step.type === 'switch') {
      inconclusiveDeps = collectSyntheticDeps(step.nodeId, collectNodeDependencyRefs(nodeDef, 'condition'));
      if (inconclusiveDeps.length > 0 && !seenInconclusive.has(step.nodeId)) {
        seenInconclusive.add(step.nodeId);
        inconclusiveBranchIds.push(step.nodeId);
      }
    }
    if (provenance === 'simulated' || provenance === 'suppressed') {
      syntheticSourcesByStep.set(step.nodeId, new Set([step.nodeId]));
    } else if (provenance === 'pinned') {
      syntheticSourcesByStep.delete(step.nodeId);
    } else if (provenance === 'executed') {
      const inheritedDeps =
        step.type === 'branch' || step.type === 'switch'
          ? inconclusiveDeps
          : collectSyntheticDeps(step.nodeId, collectNodeDependencyRefs(nodeDef, 'inputs'));
      if (inheritedDeps.length > 0) {
        syntheticSourcesByStep.set(step.nodeId, new Set(inheritedDeps));
      } else {
        syntheticSourcesByStep.delete(step.nodeId);
      }
    }
    classifiedSteps.push({
      nodeId: step.nodeId,
      type: step.type,
      status: step.status,
      provenance,
      reason,
      ...(inconclusiveDeps.length > 0
        ? { inconclusive: true as const, dependsOnSyntheticSteps: inconclusiveDeps }
        : {}),
    });
  }
  for (const declared of declaredNodes) {
    if (!reachedIds.has(declared.id)) {
      classifiedSteps.push({
        nodeId: declared.id,
        type: declared.type,
        status: 'unreached',
        provenance: 'skipped',
        reason: 'unreached',
      });
    }
  }
  const counts: Record<DryRunStepProvenanceKind, number> = {
    executed: 0,
    simulated: 0,
    pinned: 0,
    suppressed: 0,
    skipped: 0,
  };
  for (const entry of classifiedSteps) {
    counts[entry.provenance] += 1;
  }
  return {
    externalCallsExecuted: 0,
    counts,
    inconclusive: inconclusiveBranchIds,
    steps: classifiedSteps,
  };
}

async function runCliDryRun(
  definition: unknown,
  triggerPayload: unknown,
  options: { readonly ignorePins?: boolean; readonly strict?: boolean } = {},
): Promise<{
  readonly result: DryRunSimulationResult & { readonly steps: readonly DryRunStepTraceWithExecutionKind[] };
  readonly provenance: DryRunProvenanceSummary;
  readonly pinWarnings: readonly string[];
  readonly verification: SimulationVerificationSummary;
}> {
  const triggerId =
    isRecord(definition) && isRecord(definition.trigger) && typeof definition.trigger.id === 'string'
      ? definition.trigger.id
      : undefined;
  const rawPinData =
    isRecord(definition) && isRecord(definition.pinData) ? definition.pinData : undefined;

  let effectiveDefinition: unknown = definition;
  if (options.ignorePins && isRecord(definition) && rawPinData) {
    if (triggerPayload === undefined && triggerId !== undefined && Object.hasOwn(rawPinData, triggerId)) {
      effectiveDefinition = {
        ...definition,
        pinData: { [triggerId]: rawPinData[triggerId] },
      };
    } else {
      const { pinData: _omitPinData, ...withoutPins } = definition;
      effectiveDefinition = withoutPins;
    }
  }

  const declaredNodes: DeclaredNodeInfo[] = [];
  const nodeMap = new Map<string, Record<string, unknown>>();
  const loopParents = new Map<string, string>();
  if (isRecord(effectiveDefinition)) {
    collectDeclaredNodes(effectiveDefinition.nodes, declaredNodes, nodeMap, loopParents);
    collectEdgeLoopParents(effectiveDefinition.edges, nodeMap, loopParents);
  }
  const existingPins: Record<string, unknown> =
    isRecord(effectiveDefinition) && isRecord(effectiveDefinition.pinData) ? { ...effectiveDefinition.pinData } : {};

  let nativeCodeEvaluatorCalled = false;
  const trackedEvaluator: DryRunCodeEvaluator = (node, input) => {
    nativeCodeEvaluatorCalled = true;
    return evaluateDryRunJsCode(node, input);
  };

  let simResult: DryRunSimulationResult = await simulateFlowDryRun(definition, {
    ...(triggerPayload !== undefined ? { triggerPayload } : {}),
    ...(options.ignorePins ? { ignorePins: true } : {}),
    ...(options.strict ? { strictKernelExpr: true } : {}),
    codeEvaluator: trackedEvaluator,
  } as DryRunSimulationOptionsWithCode);

  const evaluatedCodeOutputs = new Map<string, unknown>();

  if (!nativeCodeEvaluatorCalled && simResult.ok) {
    for (let pass = 0; pass < DRY_RUN_MAX_FALLBACK_CODE_PASSES; pass++) {
      const stepCounts = new Map<string, number>();
      for (const s of simResult.steps) {
        stepCounts.set(s.nodeId, (stepCounts.get(s.nodeId) ?? 0) + 1);
      }
      let targetIdx = -1;
      for (let i = 0; i < simResult.steps.length; i++) {
        const step = simResult.steps[i]!;
        if (
          step.type !== 'code' ||
          step.status !== 'succeeded' ||
          step.usedPinData ||
          step.skippedWrite !== true ||
          evaluatedCodeOutputs.has(step.nodeId) ||
          (stepCounts.get(step.nodeId) ?? 0) !== 1
        ) {
          continue;
        }
        const nodeDef = nodeMap.get(step.nodeId);
        if (!isJsCodeNodeDef(nodeDef) || (nodeDef?.runMode !== undefined && nodeDef.runMode !== 'live')) {
          continue;
        }
        if (isRecord(step.output) && step.output.dryRun === true && step.output.skippedWrite === true) {
          targetIdx = i;
          break;
        }
      }
      if (targetIdx === -1) break;
      const targetStep = simResult.steps[targetIdx]!;
      const targetNodeDef = nodeMap.get(targetStep.nodeId)!;
      const resolvedInput = isRecord(targetStep.output) ? targetStep.output.args : undefined;
      try {
        const evaluated = evaluateDryRunJsCode(targetNodeDef, resolvedInput);
        evaluatedCodeOutputs.set(targetStep.nodeId, evaluated);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const failedStep: DryRunStepTraceWithExecutionKind = {
          nodeId: targetStep.nodeId,
          type: targetStep.type,
          status: 'failed',
          usedPinData: false,
          executionKind: 'executed',
          ...(targetStep.durationMs !== undefined ? { durationMs: targetStep.durationMs } : {}),
          error: message,
        };
        const prefixSteps: DryRunStepTraceWithExecutionKind[] = simResult.steps.slice(0, targetIdx).map((s) => {
          if (!evaluatedCodeOutputs.has(s.nodeId)) return s;
          const { skippedWrite: _omit, ...rest } = s;
          return { ...rest, usedPinData: false, executionKind: 'executed' as const };
        });
        simResult = {
          ...simResult,
          ok: false,
          finalStatus: 'failed',
          error: message,
          steps: [...prefixSteps, failedStep],
        };
        break;
      }
      const nextPins: Record<string, unknown> = { ...existingPins };
      for (const [nodeId, outVal] of evaluatedCodeOutputs) {
        nextPins[nodeId] = outVal;
      }
      simResult = await simulateFlowDryRun(effectiveDefinition, {
        ...(triggerPayload !== undefined ? { triggerPayload } : {}),
        ...(options.strict ? { strictKernelExpr: true } : {}),
        pinData: nextPins,
        codeEvaluator: trackedEvaluator,
      } as DryRunSimulationOptionsWithCode);
      if (!simResult.ok) break;
    }
  }

  const normalizedSteps: DryRunStepTraceWithExecutionKind[] = (simResult.steps as readonly DryRunStepTraceWithExecutionKind[]).map((step) => {
    if (!evaluatedCodeOutputs.has(step.nodeId)) return step;
    const { skippedWrite: _omit, ...rest } = step;
    return {
      ...rest,
      usedPinData: false,
      executionKind: 'executed' as const,
    };
  });

  const pinWarnings = [...(simResult.pinWarnings ?? [])];
  const { pinWarnings: _simPinWarnings, ...simResultWithoutPinWarnings } = simResult;
  const normalizedResult: DryRunSimulationResult & { readonly steps: readonly DryRunStepTraceWithExecutionKind[] } = {
    ...simResultWithoutPinWarnings,
    ...(pinWarnings.length > 0 ? { pinWarnings } : {}),
    steps: normalizedSteps,
  };
  const provenance = buildDryRunProvenance(effectiveDefinition, normalizedResult);
  const stepsWithExecutionKind: DryRunStepTraceWithExecutionKind[] = normalizedSteps.map((step, index) => ({
    ...step,
    executionKind: step.executionKind ?? provenance.steps[index]?.provenance ?? 'simulated',
  }));
  const finalResult = {
    ...normalizedResult,
    steps: stepsWithExecutionKind,
  };
  const verification = computeSimulationVerificationSummary({
    ...finalResult,
    provenance,
    pinWarnings,
  });

  return {
    result: finalResult,
    provenance,
    pinWarnings,
    verification,
  };
}

function computeRequiredFixtures(
  provenance: DryRunProvenanceSummary,
  steps: readonly DryRunStepTraceWithExecutionKind[],
): string[] {
  if (provenance.inconclusive.length === 0) return [];
  const required = new Set<string>();
  for (const step of provenance.steps) {
    if (step.inconclusive && step.dependsOnSyntheticSteps) {
      for (const depId of step.dependsOnSyntheticSteps) {
        required.add(depId);
      }
    }
  }
  for (const step of steps) {
    if (step.executionKind === 'simulated') {
      required.add(step.nodeId);
    }
  }
  return [...required];
}

async function responseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  try { return parseJsonPreservingUnsafeIds(text); }
  catch {
    if (response.ok) throw new Error('Invalid JSON response');
    return { ok: false, status: response.status, error: text };
  }
}

const OPENAPI_MAX_SPEC_BYTES = 2 * 1024 * 1024;
const OPENAPI_AUTH_KINDS: readonly OpenApiAuthKind[] = ['oauth2', 'api_key', 'connection_string', 'signed_webhook'];
const OPENAPI_ALLOWED_OPTIONS = new Set<keyof Options>(['path', 'out', 'prefix', 'slug', 'auth', 'maxTools']);

function optionFlag(key: keyof Options): string {
  for (const [flag, name] of valueOptions) if (name === key) return flag;
  for (const [flag, name] of flagOptions) if (name === key) return flag;
  return key;
}

async function importOpenApi(options: Options, io: CliIo): Promise<number> {
  for (const [key, value] of Object.entries(options) as [keyof Options, unknown][]) {
    if (value !== undefined && value !== false && !OPENAPI_ALLOWED_OPTIONS.has(key)) throw new Error(`${optionFlag(key)} is not supported by import-openapi`);
  }
  if (!options.path) throw new Error('import-openapi requires an OpenAPI spec file path');
  if (options.auth !== undefined && !OPENAPI_AUTH_KINDS.includes(options.auth as OpenApiAuthKind)) throw new Error('--auth must be oauth2, api_key, connection_string, or signed_webhook');
  if (options.prefix !== undefined && !/^[a-z][a-z0-9_]{0,31}$/.test(options.prefix)) throw new Error('--prefix must match ^[a-z][a-z0-9_]{0,31}$');
  if (options.slug !== undefined && !/^[a-z][a-z0-9-]{1,62}$/.test(options.slug)) throw new Error('--slug must match ^[a-z][a-z0-9-]{1,62}$');
  if (options.maxTools !== undefined && (!/^[1-9]\d{0,2}$/.test(options.maxTools) || Number(options.maxTools) > 200)) throw new Error('--max-tools must be an integer between 1 and 200');
  const info = await stat(options.path);
  if (!info.isFile()) throw new Error('OpenAPI spec path must be a file');
  if (info.size > OPENAPI_MAX_SPEC_BYTES) throw new Error(`OpenAPI spec exceeds ${OPENAPI_MAX_SPEC_BYTES} bytes`);
  const document = parseOpenApiDocument(await readFile(options.path, 'utf8'));
  const { pack, report } = generateConnectPackFromOpenApi(document, {
    ...(options.prefix ? { prefix: options.prefix } : {}),
    ...(options.slug ? { slug: options.slug } : {}),
    ...(options.auth ? { authKind: options.auth as OpenApiAuthKind } : {}),
    ...(options.maxTools ? { maxTools: Number(options.maxTools) } : {}),
  });
  if (options.out) {
    await writeFile(options.out, json(pack), { flag: 'wx' });
    io.stdout(json({ ok: true, out: options.out, report }));
  } else {
    io.stdout(json({ ok: true, pack, report }));
  }
  return 0;
}

const DESCRIPTORS_MAX_FILE_BYTES = 5 * 1024 * 1024;
const DESCRIPTOR_SCHEMA_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const FORBIDDEN_DESCRIPTOR_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SHOPIFY_FLOW_MAX_FILE_BYTES = 2 * 1024 * 1024;
const SHOPIFY_FLOW_ALLOWED_OPTIONS = new Set<keyof Options>(['path', 'slug', 'profile', 'timezone', 'descriptors', 'out', 'json']);
const SHOPIFY_FLOW_USAGE = COMMAND_HELP.get('import-shopify-flow')!.usage;

function isIanaTimeZone(value: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function buildBundledToolDescriptors(): Map<string, ToolSchemaPinDescriptor> {
  const descriptors = new Map<string, ToolSchemaPinDescriptor>();
  for (const tool of exportTop25ConnectTools()) {
    const readOnly = tool.sideEffects === 'none';
    const idempotent = tool.sideEffects === 'idempotent' || readOnly;
    descriptors.set(tool.name, {
      name: tool.name,
      schemaHash: tool.schemaHash,
      inputSchema: isRecord(tool.inputSchema) ? tool.inputSchema : {},
      ...(isRecord(tool.outputSchema) ? { outputSchema: tool.outputSchema } : {}),
      readOnly,
      idempotent,
      nonIdempotent: tool.sideEffects === 'non_idempotent',
    });
  }
  return descriptors;
}

function normalizeDescriptorEntry(raw: unknown, fallbackName?: string): ToolSchemaPinDescriptor {
  if (!isRecord(raw)) {
    throw new Error(`Invalid tool descriptor${fallbackName ? ` "${fallbackName}"` : ''}: expected a JSON object`);
  }
  let name: string;
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string' || !raw.name.trim()) {
      throw new Error('Tool descriptor is missing a valid string "name"');
    }
    name = raw.name.trim();
    if (fallbackName !== undefined && name !== fallbackName) {
      throw new Error(`Tool descriptor name "${name}" does not match key "${fallbackName}"`);
    }
  } else if (fallbackName !== undefined && fallbackName.trim()) {
    name = fallbackName.trim();
  } else {
    throw new Error('Tool descriptor is missing a valid string "name"');
  }
  if (typeof raw.schemaHash !== 'string' || !DESCRIPTOR_SCHEMA_HASH_RE.test(raw.schemaHash)) {
    throw new Error(`Invalid tool descriptor "${name}": schemaHash must match sha256:<64 hex chars>`);
  }
  if (raw.inputSchema !== undefined && typeof raw.inputSchema !== 'boolean' && !isRecord(raw.inputSchema)) {
    throw new Error(`Invalid tool descriptor "${name}": inputSchema must be a JSON object`);
  }
  if (raw.outputSchema !== undefined && !isRecord(raw.outputSchema)) {
    throw new Error(`Invalid tool descriptor "${name}": outputSchema must be a JSON object`);
  }
  const inputSchema: Record<string, unknown> = isRecord(raw.inputSchema) ? raw.inputSchema : {};
  let readOnly: boolean | undefined;
  let idempotent: boolean | undefined;
  let nonIdempotent: boolean | undefined;
  if (raw.readOnly !== undefined || raw.idempotent !== undefined || raw.nonIdempotent !== undefined) {
    if (raw.readOnly !== undefined && typeof raw.readOnly !== 'boolean') {
      throw new Error(`Invalid tool descriptor "${name}": readOnly must be a boolean`);
    }
    if (raw.idempotent !== undefined && typeof raw.idempotent !== 'boolean') {
      throw new Error(`Invalid tool descriptor "${name}": idempotent must be a boolean`);
    }
    if (raw.nonIdempotent !== undefined && typeof raw.nonIdempotent !== 'boolean') {
      throw new Error(`Invalid tool descriptor "${name}": nonIdempotent must be a boolean`);
    }
    readOnly = raw.readOnly;
    idempotent = raw.idempotent;
    nonIdempotent = raw.nonIdempotent;
  } else if (raw.sideEffects === 'none' || raw.sideEffects === 'idempotent' || raw.sideEffects === 'non_idempotent') {
    readOnly = raw.sideEffects === 'none';
    idempotent = raw.sideEffects === 'idempotent' || readOnly;
    nonIdempotent = raw.sideEffects === 'non_idempotent';
  } else if (isRecord(raw.annotations)) {
    const ro = raw.annotations.readOnlyHint === true;
    const nonIdem = !ro && (raw.annotations.destructiveHint === true || raw.annotations.idempotentHint === false);
    const idem = ro || (raw.annotations.idempotentHint === true && !nonIdem);
    readOnly = ro;
    idempotent = idem;
    nonIdempotent = nonIdem;
  }
  return {
    name,
    schemaHash: raw.schemaHash,
    inputSchema,
    ...(isRecord(raw.outputSchema) ? { outputSchema: raw.outputSchema } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(idempotent !== undefined ? { idempotent } : {}),
    ...(nonIdempotent !== undefined ? { nonIdempotent } : {}),
  };
}

export async function loadToolDescriptors(path: string | undefined): Promise<Map<string, ToolSchemaPinDescriptor>> {
  if (path === undefined) return buildBundledToolDescriptors();
  const info = await stat(path);
  if (!info.isFile()) throw new Error('Descriptors path must be a file');
  if (info.size > DESCRIPTORS_MAX_FILE_BYTES) throw new Error(`Descriptors file exceeds ${DESCRIPTORS_MAX_FILE_BYTES} bytes`);
  let parsed: unknown;
  try {
    parsed = parseJsonPreservingUnsafeIds(await readFile(path, 'utf8'));
  } catch {
    throw new Error('Descriptors file is not valid JSON');
  }
  const descriptors = new Map<string, ToolSchemaPinDescriptor>();
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      const normalized = normalizeDescriptorEntry(entry);
      descriptors.set(normalized.name, normalized);
    }
    return descriptors;
  }
  if (isRecord(parsed) && Array.isArray(parsed.tools)) {
    for (const entry of parsed.tools) {
      const normalized = normalizeDescriptorEntry(entry);
      descriptors.set(normalized.name, normalized);
    }
    return descriptors;
  }
  if (isRecord(parsed)) {
    for (const [key, entry] of Object.entries(parsed)) {
      if (FORBIDDEN_DESCRIPTOR_KEYS.has(key)) {
        throw new Error(`Invalid tool descriptor key "${key}"`);
      }
      const normalized = normalizeDescriptorEntry(entry, key);
      descriptors.set(normalized.name, normalized);
    }
    return descriptors;
  }
  throw new Error('--descriptors file must contain a JSON array, a { tools: [...] } object, or a map of tool descriptors');
}

async function importShopifyFlowFile(options: Options, io: CliIo): Promise<number> {
  for (const [key, value] of Object.entries(options) as [keyof Options, unknown][]) {
    if (value !== undefined && value !== false && !SHOPIFY_FLOW_ALLOWED_OPTIONS.has(key)) throw new Error(`${optionFlag(key)} is not supported by import-shopify-flow`);
  }
  if (!options.path) throw new Error(`import-shopify-flow requires a Shopify Flow export file path (usage: ${SHOPIFY_FLOW_USAGE})`);
  if (options.slug !== undefined && !/^[a-z][a-z0-9-]{1,62}$/.test(options.slug)) throw new Error('--slug must match ^[a-z][a-z0-9-]{1,62}$');
  if (options.profile !== undefined && !/^[a-z][a-z0-9_-]{1,62}$/.test(options.profile)) throw new Error('--profile must match ^[a-z][a-z0-9_-]{1,62}$');
  if (options.timezone !== undefined && !isIanaTimeZone(options.timezone)) throw new Error('--timezone must be a valid IANA time zone');
  const info = await stat(options.path);
  if (!info.isFile()) throw new Error('Shopify Flow path must be a file');
  if (info.size > SHOPIFY_FLOW_MAX_FILE_BYTES) throw new Error(`Shopify Flow file exceeds ${SHOPIFY_FLOW_MAX_FILE_BYTES} bytes`);
  const toolDescriptors = await loadToolDescriptors(options.descriptors);
  const raw = new Uint8Array(await readFile(options.path));
  const imported = importShopifyFlow(raw, {
    ...(options.slug ? { slug: options.slug } : {}),
    ...(options.profile ? { connectProfileSlug: options.profile } : {}),
    ...(options.timezone ? { timezone: options.timezone } : {}),
    toolDescriptors,
  });
  const leakedSecrets = scanRawSecrets(imported.definition).length + scanRawSecrets(imported.report).length;
  const ok = imported.ok && leakedSecrets === 0;
  const slug = typeof imported.definition.slug === 'string' ? imported.definition.slug : null;
  const { report } = imported;
  const safeSourceName = sanitizeUntrustedText(report.sourceName) ?? 'Untitled';
  if (ok && options.out) await writeFile(options.out, json(imported.definition), { flag: 'wx' });
  if (options.json) {
    if (leakedSecrets > 0) {
      io.stdout(json({
        ok: false,
        slug: null,
        error: 'raw_secrets_forbidden',
        leakedSecrets,
        counts: {
          mappedNodes: report.mappedNodes,
          fallbackNodes: report.fallbackNodes,
          totalSourceNodes: report.totalSourceNodes,
          strippedCredentials: report.strippedCredentials,
        },
      }));
      return 1;
    }
    const enrichedReport = {
      ...report,
      warnings: attachImportWarningHints(report.warnings),
      validation: {
        ...report.validation,
        findings: attachValidationHints(report.validation.findings, imported.definition),
      },
    };
    io.stdout(json({
      ok,
      slug,
      ...(ok && options.out ? { out: options.out } : {}),
      ...(ok && !options.out ? { definition: imported.definition } : {}),
      report: enrichedReport,
    }));
    return ok ? 0 : 1;
  }
  if (leakedSecrets > 0) {
    io.stderr(
      [
        `Failed to import Shopify Flow "${safeSourceName}"`,
        'Refused: raw secrets were detected in the imported flow or report; output withheld',
        'Nothing written',
      ].join('\n') + '\n',
    );
    return 1;
  }
  const enrichedFindings = attachValidationHints(report.validation.findings, imported.definition);
  const enrichedWarnings = attachImportWarningHints(report.warnings);
  const errors = enrichedFindings.filter(finding => finding.severity === 'error');
  const lines = [
    `${ok ? 'Imported' : 'Failed to import'} Shopify Flow "${safeSourceName}"${slug ? ` as ${slug}` : ''}`,
    `Nodes: ${report.mappedNodes} mapped, ${report.fallbackNodes} fallback, ${report.totalSourceNodes} source`,
    `Expressions translated: ${report.translatedExpressions}; credentials stripped: ${report.strippedCredentials}; cycles dropped: ${report.droppedCycles}`,
    ...(errors.length
      ? [
          `Errors (${errors.length}):`,
          ...errors.flatMap(finding => [
            `  - ${finding.rule} ${sanitizeUntrustedText(finding.path) ?? ''}: ${sanitizeUntrustedText(finding.message) ?? ''}`,
            ...(finding.hint ? [`    Hint: ${finding.hint}`] : []),
          ]),
        ]
      : []),
    ...(enrichedWarnings.length
      ? [
          `Warnings (${enrichedWarnings.length}):`,
          ...enrichedWarnings.flatMap(warning => [
            `  - ${warning.code}: ${sanitizeUntrustedText(warning.message) ?? ''}`,
            ...(warning.hint ? [`    Hint: ${warning.hint}`] : []),
          ]),
        ]
      : []),
    ok ? (options.out ? `Wrote ${options.out}` : 'Pass --out <path> to write the definition or --json to print it') : 'Nothing written',
  ];
  (ok ? io.stdout : io.stderr)(`${lines.join('\n')}\n`);
  return ok ? 0 : 1;
}

const DIFF_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DIFF_ALLOWED_OPTIONS = new Set<keyof Options>(['path', 'secondPath', 'json', 'includeLayout', 'failOnRisk']);
const DIFF_USAGE = COMMAND_HELP.get('diff')!.usage;

function formatHumanFlowDiff(beforePath: string, afterPath: string, diff: FlowSemanticDiff): string {
  const lines: string[] = [
    `Flow diff: ${beforePath} -> ${afterPath}`,
  ];
  const s = diff.summary;
  if (!s.hasChanges && !s.hasRiskFlags) {
    lines.push('No semantic changes.');
    if (diff.metadata.layoutChanged && !diff.includeLayout) {
      lines.push('Note: layout coordinates changed (pass --include-layout to inspect).');
    }
    return `${lines.join('\n')}\n`;
  }

  lines.push(
    `Summary: +${s.addedNodes}/-${s.removedNodes}/~${s.modifiedNodes} nodes, +${s.addedEdges}/-${s.removedEdges} edges, ${s.metadataChanges} metadata, ${s.triggerChanges} trigger, ${s.riskCount} risk flag(s)`,
  );

  if (diff.metadata.changes.length > 0) {
    lines.push('', 'Metadata changes:');
    for (const change of diff.metadata.changes) {
      lines.push(`  ~ ${sanitizeUntrustedText(change.field) ?? change.field}`);
    }
  }

  if (diff.metadata.triggerChanges.length > 0) {
    lines.push('', 'Trigger changes:');
    for (const change of diff.metadata.triggerChanges) {
      lines.push(`  ~ trigger.${sanitizeUntrustedText(change.field) ?? change.field}`);
    }
  }

  if (diff.nodes.added.length > 0 || diff.nodes.removed.length > 0 || diff.nodes.modified.length > 0) {
    lines.push('', 'Nodes:');
    for (const node of diff.nodes.added) {
      const detail = node.tool ? `${node.type}:${node.tool}` : node.type;
      lines.push(`  + ${sanitizeUntrustedText(node.id) ?? node.id} (${sanitizeUntrustedText(detail) ?? detail})`);
    }
    for (const node of diff.nodes.removed) {
      const detail = node.tool ? `${node.type}:${node.tool}` : node.type;
      lines.push(`  - ${sanitizeUntrustedText(node.id) ?? node.id} (${sanitizeUntrustedText(detail) ?? detail})`);
    }
    for (const node of diff.nodes.modified) {
      const fields = node.changedFields.map(f => sanitizeUntrustedText(f.field) ?? f.field).join(', ');
      lines.push(`  ~ ${sanitizeUntrustedText(node.id) ?? node.id} (${fields})`);
    }
  }

  if (diff.edges.added.length > 0 || diff.edges.removed.length > 0) {
    lines.push('', 'Edges:');
    for (const edge of diff.edges.added) {
      lines.push(`  + ${sanitizeUntrustedText(edge.label) ?? edge.label}`);
    }
    for (const edge of diff.edges.removed) {
      lines.push(`  - ${sanitizeUntrustedText(edge.label) ?? edge.label}`);
    }
  }

  if (diff.riskFlags.length > 0) {
    lines.push('', `Risk flags (${diff.riskFlags.length}):`);
    for (const flag of diff.riskFlags) {
      const sev = flag.severity.toUpperCase();
      lines.push(
        `  [${sev}] ${flag.kind} (${sanitizeUntrustedText(flag.target) ?? flag.target}): ${sanitizeUntrustedText(flag.message) ?? flag.message}`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

async function readBoundedFlowJson(path: string, label: string): Promise<unknown> {
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`Diff ${label} path must be a file`);
  if (info.size > DIFF_MAX_FILE_BYTES) throw new Error(`Diff ${label} file exceeds ${DIFF_MAX_FILE_BYTES} bytes`);
  try {
    return parseJsonPreservingUnsafeIds(await readFile(path, 'utf8'));
  } catch {
    throw new Error(`Diff ${label} file is not valid JSON`);
  }
}

async function diffFlowFiles(options: Options, io: CliIo): Promise<number> {
  for (const [key, value] of Object.entries(options) as [keyof Options, unknown][]) {
    if (value !== undefined && value !== false && !DIFF_ALLOWED_OPTIONS.has(key)) {
      throw new Error(`${optionFlag(key)} is not supported by diff`);
    }
  }
  if (!options.path || !options.secondPath) {
    throw new Error(`diff requires two flow JSON file paths (usage: ${DIFF_USAGE})`);
  }
  const [beforeDoc, afterDoc] = await Promise.all([
    readBoundedFlowJson(options.path, 'before'),
    readBoundedFlowJson(options.secondPath, 'after'),
  ]);
  const diff = diffFlowDocuments(beforeDoc, afterDoc, { includeLayout: options.includeLayout });
  const riskGateFailed = options.failOnRisk && diff.riskFlags.length > 0;
  if (options.json) {
    io.stdout(json({
      ok: !riskGateFailed,
      riskGateFailed,
      before: options.path,
      after: options.secondPath,
      ...diff,
    }));
    return riskGateFailed ? 2 : 0;
  }
  io.stdout(formatHumanFlowDiff(options.path, options.secondPath, diff));
  if (riskGateFailed) {
    io.stderr(`Risk gate failed: ${diff.riskFlags.length} risk flag(s) detected.\n`);
    return 2;
  }
  return 0;
}

const DOCTOR_ALLOWED_OPTIONS = new Set<keyof Options>(['json', 'fix', 'init', 'skipPorts', 'dir']);

async function runDoctor(options: Options, io: CliIo): Promise<number> {
  if (options.path !== undefined || options.secondPath !== undefined) {
    throw new Error('Unexpected positional argument');
  }
  for (const [key, value] of Object.entries(options) as [keyof Options, unknown][]) {
    if (value !== undefined && value !== false && !DOCTOR_ALLOWED_OPTIONS.has(key)) {
      throw new Error(`${optionFlag(key)} is not supported by doctor`);
    }
  }
  if (options.init && !options.fix) {
    throw new Error('--init requires --fix on doctor');
  }
  return await runDoctorCommand({
    json: options.json,
    fix: options.fix,
    init: options.init,
    skipPorts: options.skipPorts,
    workDir: options.dir ? resolve(io.cwd ?? process.cwd(), options.dir) : (io.cwd ?? process.cwd()),
    env: io.env ?? process.env,
    stdout: io.stdout,
    sanitize: value => sanitizeUntrustedText(value),
    ...(io.doctorProbes ? { probes: io.doctorProbes } : {}),
  });
}

const INIT_STARTER_ALLOWED_OPTIONS = new Set<keyof Options>(['path', 'stdout', 'force', 'json']);
const INIT_MIGRATION_ALLOWED_OPTIONS = new Set<keyof Options>([
  'fromShopify', 'fromN8n', 'dir', 'slug', 'profile', 'timezone', 'descriptors', 'guardRef', 'force', 'skipTest', 'json',
]);
const INIT_MCP_ALLOWED_OPTIONS = new Set<keyof Options>(['mcpClient', 'mode', 'out', 'api', 'force', 'json']);

async function runInit(options: Options, io: CliIo): Promise<number> {
  const modeCount =
    (options.fromShopify !== undefined ? 1 : 0) +
    (options.fromN8n !== undefined ? 1 : 0) +
    (options.mcpClient !== undefined ? 1 : 0);
  if (modeCount > 1) {
    throw new Error('--from-shopify, --from-n8n, and --mcp-client are mutually exclusive');
  }

  const cwd = io.cwd ?? process.cwd();

  if (options.mcpClient !== undefined) {
    for (const [key, value] of Object.entries(options) as [keyof Options, unknown][]) {
      if (value !== undefined && value !== false && !INIT_MCP_ALLOWED_OPTIONS.has(key)) {
        throw new Error(`${optionFlag(key)} is not supported by init --mcp-client`);
      }
    }
    if (!isMcpClientKind(options.mcpClient)) {
      throw new Error('--mcp-client must be claude, cursor, or codex');
    }
    const modeRaw = options.mode ?? 'standalone';
    if (!isMcpDeployMode(modeRaw)) {
      throw new Error('--mode must be standalone or estate for init --mcp-client');
    }
    const generated = generateMcpClientConfig({
      client: options.mcpClient,
      mode: modeRaw,
      ...(options.api ? { apiUrl: options.api } : {}),
    });
    if (options.out) {
      const targetOut = resolve(cwd, options.out);
      await writeMcpClientConfigFile(targetOut, generated.content, { force: options.force });
      if (options.json) {
        io.stdout(json({ ok: true, out: options.out, ...generated }));
      } else {
        const lines = [
          `Wrote ${generated.client} MCP config (${generated.mode} mode) to ${options.out}`,
          `Required env vars: ${generated.requiredEnvVars.join(', ')}`,
          ...(generated.optionalEnvVars.length > 0 ? [`Optional env vars: ${generated.optionalEnvVars.join(', ')}`] : []),
          ...generated.notes.map(note => `Note: ${note}`),
        ];
        io.stdout(`${lines.join('\n')}\n`);
      }
      return 0;
    }
    if (options.json) {
      io.stdout(json({ ok: true, ...generated }));
      return 0;
    }
    io.stdout(generated.content);
    io.stderr(
      [
        `# Target file: ${generated.targetPathHint} (${generated.client}, mode=${generated.mode})`,
        `# Required env vars: ${generated.requiredEnvVars.join(', ')}`,
        ...(generated.optionalEnvVars.length > 0 ? [`# Optional env vars: ${generated.optionalEnvVars.join(', ')}`] : []),
        ...generated.notes.map(note => `# ${note}`),
      ].join('\n') + '\n',
    );
    return 0;
  }

  if (options.fromShopify !== undefined || options.fromN8n !== undefined) {
    for (const [key, value] of Object.entries(options) as [keyof Options, unknown][]) {
      if (value !== undefined && value !== false && !INIT_MIGRATION_ALLOWED_OPTIONS.has(key)) {
        throw new Error(`${optionFlag(key)} is not supported by init migration scaffolding`);
      }
    }
    const source = options.fromShopify !== undefined ? 'shopify' : 'n8n';
    if (source === 'n8n' && options.timezone !== undefined) {
      throw new Error('--timezone is only supported by import-shopify-flow (and init --from-shopify)');
    }
    const inputPath = (source === 'shopify' ? options.fromShopify : options.fromN8n)!;
    const outDir = options.dir ? resolve(cwd, options.dir) : undefined;
    return await runInitMigrationScaffold({
      source,
      inputPath,
      ...(outDir ? { outDir } : {}),
      cwd,
      ...(options.slug ? { slug: options.slug } : {}),
      ...(options.profile ? { profile: options.profile } : {}),
      ...(options.timezone ? { timezone: options.timezone } : {}),
      ...(options.descriptors ? { descriptorsPath: options.descriptors } : {}),
      ...(options.guardRef ? { guardRef: options.guardRef } : {}),
      force: options.force,
      skipTest: options.skipTest,
      json: options.json,
      loadDescriptors: loadToolDescriptors,
      parseJsonLossless: parseJsonPreservingUnsafeIds,
      ...(io.importN8n ? { importN8n: io.importN8n } : {}),
      runDryRun: async (definition, triggerPayload) => {
        const { result, provenance, pinWarnings } = await runCliDryRun(definition, triggerPayload);
        return { result, inconclusive: provenance.inconclusive, pinWarnings };
      },
      sanitize: value => sanitizeUntrustedText(value),
      stdout: io.stdout,
      stderr: io.stderr,
    });
  }

  for (const [key, value] of Object.entries(options) as [keyof Options, unknown][]) {
    if (value !== undefined && value !== false && !INIT_STARTER_ALLOWED_OPTIONS.has(key)) {
      throw new Error(`${optionFlag(key)} is not supported by init`);
    }
  }
  const content = json(buildFlowsConfigEnvelope({ flows: [starter] }));
  if (options.stdout) io.stdout(content);
  else {
    const path = options.path ?? 'archway.flows.config.json';
    await writeFile(path, content, { flag: options.force ? 'w' : 'wx' });
    io.stdout(json({ ok: true, path }));
  }
  return 0;
}

const BUNDLE_MAX_FILE_BYTES = 10 * 1024 * 1024;
const VERIFY_BUNDLE_ALLOWED_OPTIONS = new Set<keyof Options>(['path', 'json', 'hmacKeyEnv', 'expectedKeyId', 'allowUnsigned']);

async function verifyBundleFile(options: Options, io: CliIo): Promise<number> {
  for (const [key, value] of Object.entries(options) as [keyof Options, unknown][]) {
    if (value !== undefined && value !== false && !VERIFY_BUNDLE_ALLOWED_OPTIONS.has(key)) throw new Error(`${optionFlag(key)} is not supported by verify-bundle`);
  }
  if (!options.path) {
    throw new Error('verify-bundle requires a provenance bundle JSON file path (usage: archway-flows verify-bundle <file> [--hmac-key-env <ENV> [--expected-key-id <ID>]] [--allow-unsigned] [--json])');
  }
  if (options.expectedKeyId !== undefined) {
    if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(options.expectedKeyId)) throw new Error('--expected-key-id must match ^[A-Za-z0-9_.:-]{1,64}$');
    if (options.hmacKeyEnv === undefined) throw new Error('--expected-key-id requires --hmac-key-env');
  }
  if (options.allowUnsigned && options.hmacKeyEnv !== undefined) {
    throw new Error('--allow-unsigned cannot be combined with --hmac-key-env');
  }
  let hmacKey: string | undefined;
  if (options.hmacKeyEnv !== undefined) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(options.hmacKeyEnv)) throw new Error('--hmac-key-env must name an environment variable');
    const value = (io.env ?? process.env)[options.hmacKeyEnv];
    if (!value) throw new Error(`Environment variable ${options.hmacKeyEnv} is not set`);
    hmacKey = value;
  }
  const info = await stat(options.path);
  if (!info.isFile()) throw new Error('Bundle path must be a file');
  if (info.size > BUNDLE_MAX_FILE_BYTES) throw new Error(`Bundle exceeds ${BUNDLE_MAX_FILE_BYTES} bytes`);
  let parsed: unknown;
  try { parsed = parseJsonPreservingUnsafeIds(await readFile(options.path, 'utf8')); }
  catch { throw new Error('Bundle file is not valid JSON'); }
  const document = isRecord(parsed) && parsed.ok === true && isRecord(parsed.bundle) ? parsed.bundle : parsed;
  const hasSignature = isRecord(document) && document.signature !== undefined;
  const verifyOpts =
    hmacKey !== undefined
      ? {
          hmacKey,
          requireSignature: true,
          ...(options.expectedKeyId !== undefined ? { expectedKeyId: options.expectedKeyId } : {}),
        }
      : options.allowUnsigned && !hasSignature
        ? {}
        : { requireSignature: true };
  const result = verifyRunProvenanceBundle(document, verifyOpts);
  const safe = sanitizeVerification(result);
  if (options.json) {
    io.stdout(json({ ok: safe.ok, summary: safe.summary, errors: safe.errors }));
    return result.ok ? 0 : 1;
  }
  const s = safe.summary;
  const signature = s.signatureVerified ? 'verified' : hasSignature ? 'unverified' : 'unsigned';
  io.stdout(`${result.ok ? 'PASS' : 'FAIL'} provenance bundle run=${s.runId ?? '-'} flow=${s.flowSlug ?? '-'} org=${s.orgId ?? '-'} steps=${s.stepCount} actions=${s.actionCount} warrants=${s.warrantCount} receipts=${s.receiptCount} callbacks=${s.callbackCount} signature=${signature} digest=${s.bundleDigest ?? '-'}\n`);
  if (!result.ok) io.stderr(json({ ok: false, errors: safe.errors }));
  return result.ok ? 0 : 1;
}

const SANITIZED_FIELD_MAX_CHARS = 128;
const ANSI_SEQUENCE_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;
const BIDI_ZERO_WIDTH_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

function sanitizeUntrustedText(value: unknown, maxChars: number | null = SANITIZED_FIELD_MAX_CHARS): string | null {
  if (typeof value !== 'string') return null;
  const stripped = value
    .replace(ANSI_SEQUENCE_RE, ' ')
    .replace(BIDI_ZERO_WIDTH_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (scanRawSecrets(stripped).length > 0 || scanRawSecrets(value).length > 0 || hasMintedFlowsCredential(stripped) || hasMintedFlowsCredential(value)) return '[redacted]';
  return maxChars !== null && stripped.length > maxChars ? `${stripped.slice(0, maxChars)}...` : stripped;
}

function sanitizeVerification(result: ReturnType<typeof verifyRunProvenanceBundle>): ReturnType<typeof verifyRunProvenanceBundle> {
  const summary = result.summary;
  const maxChars = result.ok ? null : SANITIZED_FIELD_MAX_CHARS;
  return {
    ok: result.ok,
    summary: {
      ...summary,
      orgId: sanitizeUntrustedText(summary.orgId, maxChars),
      flowSlug: sanitizeUntrustedText(summary.flowSlug, maxChars),
      runId: sanitizeUntrustedText(summary.runId, maxChars),
      workflowId: sanitizeUntrustedText(summary.workflowId, maxChars),
      bundleDigest: sanitizeUntrustedText(summary.bundleDigest, maxChars),
    },
    errors: result.errors.map(error => ({
      ...error,
      code: sanitizeUntrustedText(error.code) ?? '',
      path: sanitizeUntrustedText(error.path) ?? '',
      message: sanitizeUntrustedText(error.message) ?? '',
    })),
  };
}

const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'start_failed']);

function extractRunStatus(parsed: unknown): string | undefined {
  if (!isRecord(parsed)) return undefined;
  if (isRecord(parsed.run) && typeof parsed.run.status === 'string') return parsed.run.status;
  if (typeof parsed.status === 'string') return parsed.status;
  return undefined;
}

async function watchRunStream(
  url: URL,
  headers: Record<string, string>,
  io: CliIo,
): Promise<number> {
  const maxReconnects = 60;
  const maxTransientDrops = 3;
  let consecutiveDrops = 0;
  const sleep = (ms: number) =>
    io.fetch
      ? Promise.resolve()
      : new Promise<void>(resolve => {
          setTimeout(resolve, ms);
        });
  for (let attempt = 0; attempt <= maxReconnects; attempt++) {
    let streamResponse: Response;
    try {
      streamResponse = await (io.fetch ?? fetch)(url, {
        headers: { ...headers, accept: 'text/event-stream' },
      });
    } catch (error) {
      if (consecutiveDrops < maxTransientDrops && attempt < maxReconnects) {
        consecutiveDrops += 1;
        await sleep(Math.min(1_000, 150 * consecutiveDrops));
        continue;
      }
      throw error;
    }
    if (!streamResponse.ok) {
      if ([502, 503, 504].includes(streamResponse.status) && consecutiveDrops < maxTransientDrops && attempt < maxReconnects) {
        consecutiveDrops += 1;
        await sleep(Math.min(1_000, 150 * consecutiveDrops));
        continue;
      }
      io.stdout(json(await responseBody(streamResponse)));
      return 1;
    }
    const reader = streamResponse.body?.getReader();
    let buffer = '';
    let currentEvent = 'message';
    let currentData: string[] = [];
    const watchState: { outcome: 'none' | 'terminal' | 'timeout' | 'shutdown' | 'stream_error' | 'error'; terminalStatus?: string; lastTerminalStatus?: string } = { outcome: 'none' };
    const flushBlock = () => {
      if (currentData.length === 0) {
        currentEvent = 'message';
        return;
      }
      const rawData = currentData.join('\n');
      let parsed: unknown = rawData;
      try { parsed = parseJsonPreservingUnsafeIds(rawData); } catch {}
      io.stdout(`${JSON.stringify({ event: currentEvent, data: parsed })}\n`);
      if (currentEvent === 'done') {
        const reason = isRecord(parsed) && typeof parsed.reason === 'string' ? parsed.reason : undefined;
        if (reason === 'terminal') {
          watchState.outcome = 'terminal';
          const status = extractRunStatus(parsed) ?? watchState.lastTerminalStatus;
          if (status !== undefined) watchState.terminalStatus = status;
        } else if (reason === 'timeout') watchState.outcome = 'timeout';
        else if (reason === 'server_shutdown') watchState.outcome = 'shutdown';
        else watchState.outcome = 'error';
      } else if (currentEvent === 'stream_error') {
        watchState.outcome = 'stream_error';
      } else if (currentEvent === 'error') {
        watchState.outcome = isRecord(parsed) && parsed.error === 'stream_error' ? 'stream_error' : 'error';
      } else if (currentEvent === 'run' || currentEvent === 'status' || currentEvent === 'snapshot') {
        const status = extractRunStatus(parsed);
        if (status !== undefined && TERMINAL_RUN_STATUSES.has(status)) {
          watchState.lastTerminalStatus = status;
        }
      }
      currentEvent = 'message';
      currentData = [];
    };
    const feedLines = (lines: readonly string[]) => {
      for (const line of lines) {
        if (line === '') {
          flushBlock();
          if (watchState.outcome !== 'none') return;
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          currentData.push(line.slice(5).trimStart());
        }
      }
    };
    let readFailed = false;
    if (!reader) {
      feedLines((await streamResponse.text()).split(/\r?\n/));
      if (watchState.outcome === 'none') flushBlock();
    } else {
      const decoder = new TextDecoder();
      const readWithDeadline = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          return await Promise.race([
            reader.read(),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error('watch_stream_inactivity_timeout')), 35_000);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      try {
        while (watchState.outcome === 'none') {
          const { done, value } = await readWithDeadline();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          feedLines(lines);
        }
        if (watchState.outcome === 'none') {
          buffer += decoder.decode();
          feedLines(buffer.split(/\r?\n/));
          if (watchState.outcome === 'none') flushBlock();
        }
      } catch (error) {
        if (consecutiveDrops < maxTransientDrops && attempt < maxReconnects) {
          readFailed = true;
        } else {
          throw error;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
    if (watchState.outcome === 'terminal') {
      return watchState.terminalStatus === 'succeeded' ? 0 : 1;
    }
    if ((watchState.outcome === 'timeout' || watchState.outcome === 'shutdown') && attempt < maxReconnects) {
      consecutiveDrops = 0;
      if (watchState.outcome === 'shutdown') await sleep(200);
      continue;
    }
    if ((watchState.outcome === 'none' || watchState.outcome === 'stream_error' || readFailed) && consecutiveDrops < maxTransientDrops && attempt < maxReconnects) {
      consecutiveDrops += 1;
      await sleep(Math.min(1_000, 150 * consecutiveDrops));
      continue;
    }
    io.stderr(json({ ok: false, error: watchState.outcome === 'timeout' ? 'watch_timeout_limit_exceeded' : 'watch_stream_incomplete' }));
    return 1;
  }
  return 1;
}

export async function runCli(argv: readonly string[], io: CliIo = {
  stdout: (text) => { process.stdout.write(text); },
  stderr: (text) => { process.stderr.write(text); },
}): Promise<number> {
  try {
    const [command, ...args] = argv;
    if (!command || command === '--help' || command === '-h') {
      io.stdout(formatGlobalHelp());
      return 0;
    }
    if (command === '--version' || command === '-v') {
      io.stdout(`${await readCliVersion()}\n`);
      return 0;
    }
    if (command === 'help') {
      const target = args[0];
      if (!target || target === '--help' || target === '-h') {
        io.stdout(formatGlobalHelp());
        return 0;
      }
      if (args.length > 1) throw new Error('Unexpected positional argument');
      const helpSpec = COMMAND_HELP.get(target);
      if (!helpSpec) throw new Error(`Unknown command: ${target}`);
      io.stdout(formatCommandHelp(helpSpec));
      return 0;
    }
    const commandSpec = COMMAND_HELP.get(command);
    if (!commandSpec) {
      throw new Error(COMMAND_USAGE_LINE);
    }
    if (args.includes('--help') || args.includes('-h')) {
      io.stdout(formatCommandHelp(commandSpec));
      return 0;
    }
    const options = parseOptions(args);
    if (options.secondPath !== undefined && command !== 'diff') throw new Error('Unexpected positional argument');
    if ((options.includeLayout || options.failOnRisk) && command !== 'diff') {
      throw new Error('--include-layout and --fail-on-risk are only supported by diff');
    }
    if (options.dryRun && command !== 'apply' && command !== 'plan' && command !== 'test') throw new Error('--dry-run is only supported by test, plan and apply');
    if (options.overridePolicy && command !== 'replay') throw new Error('--override-policy is only supported by replay');
    if (options.ignorePins && command !== 'test') throw new Error('--ignore-pins is only supported by test');
    if (options.strict && command !== 'test') throw new Error('--strict is only supported by test');
    if (options.input !== undefined && command !== 'test') throw new Error('--input is only supported by test');
    if (options.trigger !== undefined && command !== 'test') throw new Error('--trigger is only supported by test');
    if (options.payload !== undefined && command !== 'trigger' && command !== 'test') throw new Error('--payload is only supported by trigger and test');
    if (options.refresh && command !== 'discover-tools') throw new Error('--refresh is only supported by discover-tools');
    if (options.idempotencyKey !== undefined && command !== 'trigger' && command !== 'replay') {
      throw new Error('--idempotency-key is only supported by trigger and replay');
    }
    if (options.dryRun && options.live) throw new Error('--dry-run cannot be combined with --live');
    if ((options.prefix !== undefined || options.auth !== undefined || options.maxTools !== undefined) && command !== 'import-openapi') {
      throw new Error('--prefix, --auth and --max-tools are only supported by import-openapi');
    }
    if (options.json && command !== 'verify-bundle' && command !== 'import-shopify-flow' && command !== 'diff' && command !== 'doctor' && command !== 'init' && command !== 'validate') {
      throw new Error('--json is only supported by verify-bundle, import-shopify-flow, diff, and doctor (plus init and validate)');
    }
    if ((options.hmacKeyEnv !== undefined || options.expectedKeyId !== undefined || options.allowUnsigned) && command !== 'verify-bundle') {
      throw new Error('--hmac-key-env, --expected-key-id and --allow-unsigned are only supported by verify-bundle');
    }
    if (options.timezone !== undefined && command !== 'import-shopify-flow' && !(command === 'init' && options.fromShopify !== undefined)) {
      throw new Error('--timezone is only supported by import-shopify-flow (and init --from-shopify)');
    }
    if (options.descriptors !== undefined && command !== 'import-n8n' && command !== 'import-shopify-flow' && !(command === 'init' && (options.fromShopify !== undefined || options.fromN8n !== undefined))) {
      throw new Error('--descriptors is only supported by import-n8n and import-shopify-flow (and init --from-shopify/--from-n8n)');
    }
    if ((options.fromShopify !== undefined || options.fromN8n !== undefined || options.mcpClient !== undefined || options.guardRef !== undefined || options.force || options.skipTest) && command !== 'init') {
      throw new Error('--from-shopify, --from-n8n, --mcp-client, --guard-ref, --force and --skip-test are only supported by init');
    }
    if ((options.fix || options.init || options.skipPorts) && command !== 'doctor') {
      throw new Error('--fix, --init and --skip-ports are only supported by doctor');
    }
    if (options.dir !== undefined && command !== 'init' && command !== 'doctor') {
      throw new Error('--dir is only supported by init and doctor');
    }
    if (command === 'diff') return await diffFlowFiles(options, io);
    if (command === 'doctor') return await runDoctor(options, io);
    if (command === 'import-openapi') return await importOpenApi(options, io);
    if (command === 'import-shopify-flow') return await importShopifyFlowFile(options, io);
    if (command === 'verify-bundle') return await verifyBundleFile(options, io);
    if (command === 'init') return await runInit(options, io);
    if (command === 'validate') {
      let rawDoc: unknown;
      let rawResult: { readonly ok: boolean; readonly findings: readonly { readonly rule: string; readonly severity: 'error' | 'warning'; readonly path: string; readonly message: string }[] };
      try {
        rawDoc = await readJson(options.path);
        rawResult = validationResult(rawDoc);
      } catch (error) {
        rawResult = { ok: false, findings: [{ rule: 'INPUT', severity: 'error', path: '', message: error instanceof Error ? error.message : String(error) }] };
      }
      const findings = attachValidationHints(rawResult.findings, rawDoc);
      io.stdout(json({ ok: rawResult.ok, findings }));
      if (!options.json && findings.length > 0) {
        io.stderr(formatValidationDiagnosticsHuman(findings, options.path));
      }
      return rawResult.ok ? 0 : 1;
    }
    if (command === 'test') {
      if (options.trigger !== undefined && options.input !== undefined) {
        throw new Error('--trigger cannot be combined with --input');
      }
      if (options.payload !== undefined && (options.input !== undefined || options.trigger !== undefined)) {
        throw new Error('--payload cannot be combined with --input or --trigger');
      }
      const definition = await readJson(options.path);
      const triggerPayload = await readTestInput(options);
      const { result, provenance, pinWarnings, verification } = await runCliDryRun(definition, triggerPayload, {
        ignorePins: options.ignorePins,
        strict: options.strict,
      });
      const requiredFixtures = computeRequiredFixtures(provenance, result.steps);
      const { simulatedDecisionPathVerified, liveProviderVerified } = verification;
      const businessOutcomeVerified = simulatedDecisionPathVerified;
      if (pinWarnings.length > 0) {
        for (const warning of pinWarnings) {
          io.stderr(`Warning: ${warning}\n`);
        }
      }
      if (result.ok && !simulatedDecisionPathVerified) {
        const details: string[] = [];
        if (provenance.inconclusive.length > 0) {
          details.push(`inconclusive=[${provenance.inconclusive.join(', ')}]`);
        }
        if (requiredFixtures.length > 0) {
          details.push(`requiredFixtures=[${requiredFixtures.join(', ')}]`);
        }
        if (pinWarnings.length > 0) {
          details.push(`pinWarnings=${pinWarnings.length}`);
        }
        if (options.strict) {
          const hints: string[] = [];
          if (requiredFixtures.length > 0) {
            hints.push(`add pinData fixtures for [${requiredFixtures.join(', ')}]`);
          }
          if (pinWarnings.length > 0) {
            hints.push('re-run with --ignore-pins or remove shadowing static pinData');
          }
          const actionHint = hints.length > 0 ? ` Next step: ${hints.join(' and ')}.` : '';
          io.stderr(
            `Strict test failed: simulatedDecisionPathVerified=false (${details.join('; ')}; liveProviderVerified=false).${actionHint}\n`,
          );
        } else {
          io.stderr(
            `Dry-run summary: simulatedDecisionPathVerified=false (${details.join('; ')}; liveProviderVerified=false). Pass --strict to fail CI when the simulated decision path is unverified.\n`,
          );
        }
      }
      io.stdout(json({
        ...result,
        simulatedDecisionPathVerified,
        businessOutcomeVerified,
        liveProviderVerified,
        requiredFixtures,
        provenance,
        ...(pinWarnings.length > 0 ? { pinWarnings } : {}),
      }));
      if (!result.ok) return 1;
      if (options.strict && !simulatedDecisionPathVerified) return 1;
      return 0;
    }
    if (command === 'import-n8n') {
      const raw = await readJson(options.path);
      const toolDescriptors = await loadToolDescriptors(options.descriptors);
      const importOptions: N8nImportOptionsWithDescriptors = {
        ...(options.slug ? { slug: options.slug } : {}),
        ...(options.profile ? { connectProfileSlug: options.profile } : {}),
        toolDescriptors,
      };
      const imported = (io.importN8n ?? importN8nWorkflow)(raw, importOptions);
      const enrichedWarnings = attachImportWarningHints(imported.report.warnings);
      const enrichedFindings = attachValidationHints(imported.report.validation.findings, imported.definition);
      const enrichedReport = {
        ...imported.report,
        warnings: enrichedWarnings,
        validation: {
          ...imported.report.validation,
          findings: enrichedFindings,
        },
      };
      const enrichedResult = {
        ...imported,
        report: enrichedReport,
      };
      if (options.out) {
        if (imported.ok) {
          await writeFile(options.out, json(imported.definition), { flag: 'wx' });
        }
        io.stdout(json({ ok: imported.ok, ...(imported.ok ? { out: options.out } : {}), report: enrichedReport }));
      } else {
        io.stdout(json(options.stdout ? imported.definition : enrichedResult));
      }
      const blockers = findUnresolvedMigrationBlockers(imported.definition);
      if (!options.stdout && (!imported.ok || blockers.length > 0)) {
        const hintLines: string[] = [];
        for (const finding of enrichedFindings) {
          if (finding.severity === 'error' && finding.hint) {
            hintLines.push(`  - [${finding.rule}] ${sanitizeUntrustedText(finding.path) ?? ''}: ${sanitizeUntrustedText(finding.message) ?? ''}`);
            hintLines.push(`    Hint: ${finding.hint}`);
          }
        }
        for (const warning of enrichedWarnings) {
          if (warning.hint) {
            hintLines.push(`  - [${warning.code}] ${sanitizeUntrustedText(warning.message) ?? ''}`);
            hintLines.push(`    Hint: ${warning.hint}`);
          }
        }
        if (hintLines.length > 0) {
          io.stderr(`n8n import remediation hints:\n${hintLines.join('\n')}\n`);
        }
      }
      return imported.ok ? 0 : 1;
    }
    const env = io.env ?? process.env;
    const api = options.api ?? env.ARCHWAY_FLOWS_API_URL;
    if (!api) throw new Error('API URL required (--api or ARCHWAY_FLOWS_API_URL)');
    const base = new URL(api.endsWith('/') ? api : `${api}/`);
    if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error('API URL must use HTTP or HTTPS');
    const token = options.token ?? env.ARCHWAY_FLOWS_TOKEN;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    let url: URL;
    let request: RequestInit = { headers };
    if (command === 'watch') {
      if (!options.path || !/^[A-Za-z0-9_.:-]{1,128}$/.test(options.path) || options.path === '.' || options.path === '..') {
        throw new Error('Watch requires a valid run ID');
      }
      return await watchRunStream(new URL(`v1/runs/${encodeURIComponent(options.path)}/stream`, base), headers, io);
    }
    if (command === 'discover-tools') {
      const profile = options.profile ?? options.path;
      if (!profile || !/^[a-z][a-z0-9_-]{1,62}$/.test(profile)) throw new Error('discover-tools requires a valid --profile slug');
      url = new URL('v1/connect/tools', base);
      url.searchParams.set('profile', profile);
      if (options.refresh) url.searchParams.set('refresh', 'true');
    } else if (command === 'trigger') {
      const slug = options.slug ?? options.path;
      if (!slug || !/^[a-z][a-z0-9-]{1,62}$/.test(slug)) throw new Error('trigger requires a valid flow slug');
      if (options.mode && options.mode !== 'sync' && options.mode !== 'async') throw new Error('--mode must be sync or async');
      let waitTimeoutMs: number | undefined;
      if (options.waitTimeoutMs !== undefined) {
        if (!/^[1-9]\d*$/.test(options.waitTimeoutMs)) throw new Error('--wait-timeout-ms must be an integer between 100 and 15000');
        waitTimeoutMs = Number(options.waitTimeoutMs);
        if (waitTimeoutMs < 100 || waitTimeoutMs > 15000) throw new Error('--wait-timeout-ms must be an integer between 100 and 15000');
      }
      if (options.idempotencyKey !== undefined && !/^[A-Za-z0-9_.:-]{1,128}$/.test(options.idempotencyKey)) {
        throw new Error('Invalid --idempotency-key');
      }
      let payload: unknown;
      if (options.payload) {
        payload = await readJson(options.payload);
        if (!isRecord(payload)) throw new Error('--payload file must contain a JSON object');
      }
      url = new URL('v1/mcp/agent', base);
      headers['content-type'] = 'application/json';
      request = {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'archway_flows_trigger_run',
            arguments: {
              slug,
              ...(payload !== undefined ? { payload } : {}),
              ...(options.mode ? { mode: options.mode } : {}),
              ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
              ...(waitTimeoutMs !== undefined ? { waitTimeoutMs } : {}),
            },
          },
        }),
      };
      const triggerResp = await (io.fetch ?? fetch)(url, request);
      const triggerBody: unknown = await responseBody(triggerResp);
      if (isRecord(triggerBody) && isRecord(triggerBody.result)) {
        const structured = isRecord(triggerBody.result.structuredContent)
          ? triggerBody.result.structuredContent
          : null;
        const output = structured ?? triggerBody.result;
        io.stdout(json(output));
        const validAccepted =
          structured !== null &&
          structured.ok !== false &&
          structured.status !== 'pending' &&
          (structured.ok === true ||
            typeof structured.runRecordId === 'string' ||
            typeof structured.workflowId === 'string');
        return triggerResp.ok && triggerBody.result.isError !== true && validAccepted ? 0 : 1;
      }
      io.stdout(json(triggerBody));
      return 1;
    } else if (command === 'mint-token') {
      const slug = options.slug ?? options.path;
      if (!slug || !/^[a-z][a-z0-9-]{1,62}$/.test(slug)) throw new Error('mint-token requires a valid flow slug');
      const kind = options.kind ?? 'webhook';
      if (kind !== 'webhook' && kind !== 'form' && kind !== 'chat') throw new Error('--kind must be webhook, form, or chat');
      url = new URL(`v1/flows/${encodeURIComponent(slug)}/${kind}-token`, base);
      headers['content-type'] = 'application/json';
      request = {
        method: 'POST',
        headers,
        body: JSON.stringify(options.secretRef ? { webhook_secret_ref: options.secretRef } : {}),
      };
    } else if (command === 'approvals') {
      url = new URL('v1/runs', base);
      url.searchParams.set('status', 'waiting_approval');
      if (options.flow) url.searchParams.set('flow', options.flow);
      if (options.limit) {
        if (!/^[1-9]\d*$/.test(options.limit)) throw new Error('--limit must be a positive integer');
        url.searchParams.set('limit', options.limit);
      }
    } else if (command === 'replay') {
      if (!options.path || !options.from) throw new Error('Replay requires a run ID and --from node ID');
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(options.path)) throw new Error('Invalid replay run ID');
      if (options.idempotencyKey !== undefined && !/^[A-Za-z0-9_.:-]{1,128}$/.test(options.idempotencyKey)) {
        throw new Error('Invalid --idempotency-key');
      }
      url = new URL(`v1/runs/${encodeURIComponent(options.path)}/replay`, base);
      headers['content-type'] = 'application/json';
      request = {
        method: 'POST',
        headers,
        body: JSON.stringify({
          fromNodeId: options.from,
          ...(options.overridePolicy ? { overridePolicy: true } : {}),
          ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        }),
      };
    } else if (command === 'plan' || command === 'apply') {
      const config = packFromInput(await readJson(options.path));
      url = new URL(`v1/config/${command}`, base);
      headers['content-type'] = 'application/json';
      request = { method: 'POST', headers, body: JSON.stringify({
        config, dry_run: command === 'plan' || !options.live, prune: options.prune,
        ...(options.expectedRevision === undefined ? {} : { expected_revision: options.expectedRevision }),
      }) };
      if (command === 'apply' && options.live) {
        const planResponse = await (io.fetch ?? fetch)(new URL('v1/config/plan', base), { method: 'POST', headers, body: JSON.stringify({ config, dry_run: true, prune: options.prune, ...(options.expectedRevision === undefined ? {} : { expected_revision: options.expectedRevision }) }) });
        const planBody: unknown = await responseBody(planResponse);
        if (!planResponse.ok || !isRecord(planBody) || planBody.ok !== true || typeof planBody.before_revision !== 'string' || typeof planBody.plan_hash !== 'string') { io.stdout(json(planBody)); return 1; }
        request = { method: 'POST', headers, body: JSON.stringify({ config, dry_run: false, prune: options.prune, expected_revision: planBody.before_revision, plan_hash: planBody.plan_hash }) };
      }
    } else if (command === 'list') {
      if (options.path) throw new Error('Unexpected positional argument');
      url = new URL('v1/flows', base);
    } else if (command === 'export') {
      url = new URL('v1/config/export', base);
    } else {
      url = new URL('v1/runs', base);
      if (options.flow) url.searchParams.set('flow', options.flow);
      if (options.limit) {
        if (!/^[1-9]\d*$/.test(options.limit)) throw new Error('--limit must be a positive integer');
        url.searchParams.set('limit', options.limit);
      }
    }
    const response = await (io.fetch ?? fetch)(url, request);
    const body: unknown = await responseBody(response);
    if (command === 'replay' && response.status === 409 && isRecord(body) && body.code === 'REPLAY_NON_IDEMPOTENT_REFUSED' && !options.overridePolicy) io.stderr('Replay refused because it can perform a governed or non-idempotent action. Use --override-policy to authorize it.\n');
    if (command === 'export' && options.out && response.ok) await writeFile(options.out, json(body), { flag: 'wx' });
    else io.stdout(json(body));
    return response.ok && !(command === 'replay' && isRecord(body) && body.ok === false) ? 0 : 1;
  } catch (error) {
    io.stderr(json({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return 1;
  }
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await runCli(process.argv.slice(2));
}
