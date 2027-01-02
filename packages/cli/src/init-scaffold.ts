import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  buildFlowsConfigEnvelope,
  findUnresolvedMigrationBlockers,
  importN8nWorkflow,
  importShopifyFlow,
  scanRawSecrets,
  validateFlowDefinition,
  validateFlowsConfig,
  WEBHOOK_PROVIDERS,
  type DryRunSimulationResult,
  type MigrationBlocker,
  type N8nImportOptions,
  type N8nImportResult,
  type ToolSchemaPinDescriptor,
} from '@archwayai/flows-config';
import {
  attachImportWarningHints,
  attachValidationHints,
  type DiagnosticFindingWithHint,
  type ImportWarningWithHint,
} from './diagnostics.js';

export type MigrationScaffoldSource = 'shopify' | 'n8n';

export const DEFAULT_FLOW_DIFF_GUARD_REF = 'v0.2.0';
const SAFE_GUARD_REF_RE = /^[A-Za-z0-9._/-]{1,80}$/;
const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024;
const TRIGGER_REF_RE = /(?<![A-Za-z0-9_$.])trigger\.([A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*)/g;

export interface ScaffoldDryRunSummary {
  readonly ran: boolean;
  readonly skippedReason?: 'skip_test_flag' | 'migration_blockers';
  readonly ok?: boolean;
  readonly executedExternalWrites?: number;
  readonly stepsExecuted?: number;
  readonly simulatedDecisionPathVerified?: boolean;
  readonly liveProviderVerified?: false;
  readonly inconclusive?: readonly string[];
  readonly error?: string;
}

export interface MigrationScaffoldOptions {
  readonly source: MigrationScaffoldSource;
  readonly inputPath: string;
  readonly outDir?: string;
  readonly cwd: string;
  readonly slug?: string;
  readonly profile?: string;
  readonly timezone?: string;
  readonly descriptorsPath?: string;
  readonly guardRef?: string;
  readonly force: boolean;
  readonly skipTest: boolean;
  readonly json: boolean;
  readonly loadDescriptors: (path: string | undefined) => Promise<Map<string, ToolSchemaPinDescriptor>>;
  readonly parseJsonLossless: (raw: string) => unknown;
  readonly importN8n?: (
    rawWorkflow: unknown,
    options?: N8nImportOptions & { readonly toolDescriptors?: ReadonlyMap<string, ToolSchemaPinDescriptor> },
  ) => N8nImportResult;
  readonly runDryRun: (definition: unknown, triggerPayload: unknown) => Promise<{
    readonly result: DryRunSimulationResult;
    readonly inconclusive: readonly string[];
    readonly pinWarnings: readonly string[];
  }>;
  readonly sanitize: (value: unknown) => string | null;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function collectTriggerPathsAndArrayHints(definition: unknown): {
  readonly paths: Set<string>;
  readonly arrayPaths: Set<string>;
} {
  const paths = new Set<string>();
  const arrayPaths = new Set<string>();
  const seen = new WeakSet<object>();

  const recordTriggerRefsInString = (text: string, isArrayContext: boolean): void => {
    TRIGGER_REF_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TRIGGER_REF_RE.exec(text)) !== null) {
      const subPath = match[1];
      if (!subPath) continue;
      paths.add(subPath);
      if (isArrayContext) arrayPaths.add(subPath);
    }
  };

  const walk = (value: unknown, isArrayContext: boolean, depth: number): void => {
    if (depth > 24 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      if (value.startsWith('trigger.')) {
        const subPath = value.slice('trigger.'.length);
        if (/^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*$/.test(subPath)) {
          paths.add(subPath);
          if (isArrayContext) arrayPaths.add(subPath);
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, isArrayContext, depth + 1);
      return;
    }
    if (!isRecord(value) || seen.has(value)) return;
    seen.add(value);

    if (value.type === 'split_out' && typeof value.path === 'string' && /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*$/.test(value.path)) {
      const inputExpr = isRecord(value.input) && typeof value.input.$expr === 'string' ? value.input.$expr.trim() : undefined;
      if (inputExpr === 'trigger') {
        paths.add(value.path);
        arrayPaths.add(value.path);
      } else if (inputExpr && inputExpr.startsWith('trigger.')) {
        const combined = `${inputExpr.slice('trigger.'.length)}.${value.path}`;
        paths.add(combined);
        arrayPaths.add(combined);
      }
    }
    if (typeof value.$expr === 'string') {
      recordTriggerRefsInString(value.$expr, isArrayContext);
      return;
    }
    if (typeof value.path === 'string' && value.path.startsWith('trigger.')) {
      recordTriggerRefsInString(value.path, isArrayContext);
    }
    if (typeof value.field === 'string' && value.field.startsWith('trigger.')) {
      recordTriggerRefsInString(value.field, isArrayContext);
    }
    for (const [k, v] of Object.entries(value)) {
      const nextIsArray = k === 'items' && (value.type === 'for_each' || value.type === 'split_out');
      walk(v, nextIsArray, depth + 1);
    }
  };

  walk(definition, false, 0);
  return { paths, arrayPaths };
}

function defaultSampleValueForLeaf(key: string, asArray: boolean): unknown {
  if (asArray) {
    return [
      { id: 'item_1', sku: 'SKU-SAMPLE-01', quantity: 1, price: '49.00' },
      { id: 'item_2', sku: 'SKU-SAMPLE-02', quantity: 2, price: '75.00' },
    ];
  }
  const lower = key.toLowerCase();
  if (lower.includes('email')) return 'vip@example.com';
  if (lower.includes('currency')) return 'USD';
  if (lower === 'tags') return 'VIP,repeat';
  if (lower.includes('price') || lower.includes('amount') || lower.includes('total') || lower.includes('spent')) {
    return '320.00';
  }
  if (lower.includes('count') || lower.includes('available') || lower.includes('quantity') || lower.includes('qty')) {
    return 3;
  }
  if (lower === 'name' || lower.endsWith('_name')) return '#1001';
  if (lower === 'id' || lower.endsWith('_id')) return '820982911946154501';
  if (lower.includes('status') || lower.includes('state')) return 'paid';
  if (lower.includes('verified') || lower.startsWith('is_') || lower.startsWith('has_')) return true;
  return `sample_${key}`;
}

function setPathIfMissing(target: Record<string, unknown>, dotPath: string, value: unknown): void {
  const segments = dotPath.split('.').filter(Boolean);
  if (segments.length === 0 || segments.length > 8) return;
  let curr: Record<string, unknown> = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (seg === '__proto__' || seg === 'prototype' || seg === 'constructor') return;
    if (!isRecord(curr[seg])) {
      if (curr[seg] !== undefined) return;
      curr[seg] = {};
    }
    curr = curr[seg] as Record<string, unknown>;
  }
  const leaf = segments[segments.length - 1]!;
  if (leaf === '__proto__' || leaf === 'prototype' || leaf === 'constructor') return;
  if (curr[leaf] === undefined) {
    curr[leaf] = value;
  }
}

function buildShopifyPayloadForTopic(topic: string): Record<string, unknown> {
  const prefix = topic.split('/')[0]?.toLowerCase() ?? 'orders';
  if (prefix === 'inventory_levels' || prefix === 'inventory_items') {
    return {
      inventory_item_id: '4400112233',
      location_id: '990011',
      available: 3,
      updated_at: '2026-01-15T12:00:00Z',
    };
  }
  if (prefix === 'customers') {
    return {
      id: '700010000000001',
      admin_graphql_api_id: 'gid://shopify/Customer/700010000000001',
      email: 'vip@example.com',
      first_name: 'Alex',
      last_name: 'Rivera',
      tags: 'VIP,repeat',
      orders_count: 5,
      total_spent: '1250.00',
    };
  }
  if (prefix === 'products') {
    return {
      id: '900010000000001',
      admin_graphql_api_id: 'gid://shopify/Product/900010000000001',
      title: 'Sample Product',
      status: 'active',
      vendor: 'Archway',
      tags: 'featured',
      variants: [
        {
          id: '910010000000001',
          sku: 'SKU-SAMPLE-01',
          price: '49.00',
          inventory_quantity: 12,
        },
      ],
    };
  }
  if (prefix === 'fulfillments' || prefix === 'fulfillment_events') {
    return {
      id: '550010000000001',
      order_id: '820982911946154501',
      status: 'success',
      tracking_number: '1Z999AA10123456784',
      tracking_company: 'UPS',
    };
  }
  if (prefix === 'refunds') {
    return {
      id: '660010000000001',
      order_id: '820982911946154501',
      note: 'Partial refund',
      transactions: [{ amount: '50.00', currency: 'USD' }],
    };
  }
  return {
    id: '820982911946154501',
    admin_graphql_api_id: 'gid://shopify/Order/820982911946154501',
    name: '#1001',
    order_number: 1001,
    total_price: '320.00',
    subtotal_price: '300.00',
    currency: 'USD',
    financial_status: 'paid',
    fulfillment_status: 'unfulfilled',
    email: 'vip@example.com',
    note: 'Rush delivery',
    tags: 'VIP,repeat',
    customer: {
      id: '700010000000001',
      admin_graphql_api_id: 'gid://shopify/Customer/700010000000001',
      email: 'vip@example.com',
      first_name: 'Alex',
      last_name: 'Rivera',
      tags: 'VIP,repeat',
      orders_count: 5,
      total_spent: '1250.00',
    },
    line_items: [
      {
        id: '141249953214522974',
        sku: 'SKU-SAMPLE-01',
        title: 'Sample Product',
        quantity: 1,
        price: '300.00',
      },
    ],
  };
}

export function buildSampleTriggerFixture(definition: unknown): Record<string, unknown> {
  const def = isRecord(definition) ? definition : {};
  const slug = typeof def.slug === 'string' && def.slug ? def.slug : 'migrated-flow';
  const trigger = isRecord(def.trigger) ? def.trigger : {};
  const triggerType = typeof trigger.type === 'string' ? trigger.type : 'manual';
  const { paths, arrayPaths } = collectTriggerPathsAndArrayHints(def);

  let fixture: Record<string, unknown>;

  if (triggerType === 'webhook') {
    const provider = typeof trigger.provider === 'string' ? trigger.provider : 'archway';
    if (provider === 'shopify') {
      const eventType =
        typeof trigger.topic === 'string' && trigger.topic.trim()
          ? trigger.topic.trim()
          : 'orders/create';
      fixture = {
        provider: 'shopify',
        eventType,
        deliveryId: `wh_sample_${slug}_001`,
        shopDomain: 'example-store.myshopify.com',
        receivedAt: '2026-01-15T12:00:00Z',
        verified: true,
        payload: buildShopifyPayloadForTopic(eventType),
      };
    } else {
      const descriptor = WEBHOOK_PROVIDERS.find(p => p.id === provider);
      const eventType =
        (typeof trigger.topic === 'string' && trigger.topic.trim()) ||
        (typeof trigger.eventType === 'string' && trigger.eventType.trim()) ||
        descriptor?.sampleEventType ||
        'custom.event';
      const usesPayloadEnvelope = [...paths].some(p => p === 'payload' || p.startsWith('payload.'));
      if (provider !== 'archway' || usesPayloadEnvelope) {
        fixture = {
          provider,
          eventType,
          deliveryId: `wh_sample_${slug}_001`,
          receivedAt: '2026-01-15T12:00:00Z',
          verified: true,
          payload: descriptor ? cloneJson(descriptor.samplePayload) : { id: 'evt_sample_001' },
        };
      } else {
        fixture = {
          deliveryId: `wh_sample_${slug}_001`,
          eventType,
          receivedAt: '2026-01-15T12:00:00Z',
        };
      }
    }
  } else if (triggerType === 'schedule') {
    fixture = {
      scheduledAt: '2026-01-15T12:00:00Z',
      timezone: typeof trigger.timezone === 'string' && trigger.timezone ? trigger.timezone : 'UTC',
    };
  } else {
    fixture = {
      eventId: `evt_sample_${slug}_001`,
    };
    if (isRecord(trigger.inputSchema) && isRecord(trigger.inputSchema.properties)) {
      for (const [propKey, propSchema] of Object.entries(trigger.inputSchema.properties)) {
        if (propKey === '__proto__' || propKey === 'prototype' || propKey === 'constructor') continue;
        const propType = isRecord(propSchema) ? propSchema.type : undefined;
        if (propType === 'number' || propType === 'integer') fixture[propKey] = 1;
        else if (propType === 'boolean') fixture[propKey] = true;
        else if (propType === 'array') fixture[propKey] = defaultSampleValueForLeaf(propKey, true);
        else if (propType === 'object') fixture[propKey] = {};
        else fixture[propKey] = defaultSampleValueForLeaf(propKey, false);
      }
    }
  }

  const envelopeFallbackKeys = new Set([
    'deliveryId', 'delivery_id', 'eventType', 'provider', 'receivedAt', 'verified', 'shopDomain',
    'event_id', 'eventId', 'submissionId', 'messageId', 'message_id', 'executionId', 'request_id', 'requestId',
    'payload.MessageID', 'webhook_id',
  ]);
  // Ensure every referenced trigger.* path has a sensible sample value for first-run dry-run execution.
  for (const refPath of paths) {
    if (envelopeFallbackKeys.has(refPath)) {
      continue;
    }
    const leaf = refPath.split('.').pop() ?? refPath;
    const isArray = arrayPaths.has(refPath);
    const val = defaultSampleValueForLeaf(leaf, isArray);
    // Keep numeric values numeric for generic n8n JSON comparisons when not inside Shopify string money payloads.
    const isShopify = triggerType === 'webhook' && trigger.provider === 'shopify';
    const adjustedVal =
      !isShopify &&
      !isArray &&
      typeof val === 'string' &&
      /^\d+\.\d+$/.test(val)
        ? Number(val)
        : val;
    setPathIfMissing(fixture, refPath, adjustedVal);
  }

  return fixture;
}

export function renderFlowsGuardWorkflow(guardRef = DEFAULT_FLOW_DIFF_GUARD_REF): string {
  const ref = guardRef.trim();
  if (!SAFE_GUARD_REF_RE.test(ref) || ref.includes('..') || ref.startsWith('/') || ref.endsWith('/')) {
    throw new Error('--guard-ref must be a valid git ref (for example v0.2.0 or main)');
  }
  return [
    'name: Archway Flows Diff Guard',
    '',
    'on:',
    '  pull_request:',
    '    paths:',
    "      - 'flows/**/*.flow.json'",
    "      - 'archway.flows.config.json'",
    '',
    'permissions:',
    '  contents: read',
    '  pull-requests: write',
    '',
    'jobs:',
    '  flow-diff-guard:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - name: Checkout repository',
    '        uses: actions/checkout@v4',
    '        with:',
    '          fetch-depth: 0',
    '',
    '      - name: Run Archway Flows semantic diff guard',
    `        uses: Archway-AI/archway-flows/.github/actions/flow-diff-guard@${ref}`,
    '        with:',
    "          flows-glob: 'flows/**/*.flow.json'",
    "          fail-on-risk: 'true'",
    '',
  ].join('\n');
}

function blockerRemediationHint(blocker: MigrationBlocker): string {
  if (blocker.scope === 'trigger') {
    return `Review trigger "${blocker.nodeId}" in the generated flow, add a filter/branch if the trigger was approximated, and remove "manualReviewRequired".`;
  }
  if (blocker.kind === 'placeholder') {
    return `Replace placeholder node "${blocker.nodeId}" with a pinned "connect_tool", "http_request" (with $secretRef), or pure JS "code" node, then remove "migrationPlaceholder".`;
  }
  return `Review node "${blocker.nodeId}" (${blocker.reasons[0] ?? 'manual review required'}) and remove "manualReviewRequired" once verified.`;
}

function formatRelPath(cwd: string, fullPath: string): string {
  const rel = relative(cwd, fullPath);
  return rel && !rel.startsWith('..') ? rel : fullPath;
}

export async function runInitMigrationScaffold(options: MigrationScaffoldOptions): Promise<number> {
  if (options.slug !== undefined && !/^[a-z][a-z0-9-]{1,62}$/.test(options.slug)) {
    throw new Error('--slug must match ^[a-z][a-z0-9-]{1,62}$');
  }
  if (options.profile !== undefined && !/^[a-z][a-z0-9_-]{1,62}$/.test(options.profile)) {
    throw new Error('--profile must match ^[a-z][a-z0-9_-]{1,62}$');
  }
  const guardRef = options.guardRef ?? DEFAULT_FLOW_DIFF_GUARD_REF;
  const guardYaml = renderFlowsGuardWorkflow(guardRef);

  const info = await stat(options.inputPath);
  if (!info.isFile()) {
    throw new Error(`Migration source path must be a file: ${options.inputPath}`);
  }
  if (info.size > MAX_SOURCE_FILE_BYTES) {
    throw new Error(`Migration source file exceeds ${MAX_SOURCE_FILE_BYTES} bytes`);
  }

  const toolDescriptors = await options.loadDescriptors(options.descriptorsPath);

  let ok: boolean;
  let definition: Record<string, unknown>;
  let sourceName: string;
  let migrationStatus: string;
  let mappedNodes: number;
  let fallbackNodes: number;
  let totalSourceNodes: number;
  let rawWarnings: readonly ImportWarningWithHint[];
  let rawValidationFindings: readonly DiagnosticFindingWithHint[];
  let reportForSecretScan: unknown;

  if (options.source === 'shopify') {
    const rawBytes = new Uint8Array(await readFile(options.inputPath));
    const imported = importShopifyFlow(rawBytes, {
      ...(options.slug ? { slug: options.slug } : {}),
      ...(options.profile ? { connectProfileSlug: options.profile } : {}),
      ...(options.timezone ? { timezone: options.timezone } : {}),
      toolDescriptors,
    });
    ok = imported.ok;
    definition = imported.definition;
    sourceName = imported.report.sourceName;
    migrationStatus = imported.report.migrationStatus;
    mappedNodes = imported.report.mappedNodes;
    fallbackNodes = imported.report.fallbackNodes;
    totalSourceNodes = imported.report.totalSourceNodes;
    rawWarnings = attachImportWarningHints(imported.report.warnings);
    rawValidationFindings = attachValidationHints(imported.report.validation.findings, imported.definition);
    reportForSecretScan = imported.report;
  } else {
    const rawJson = options.parseJsonLossless(await readFile(options.inputPath, 'utf8'));
    const imported = (options.importN8n ?? importN8nWorkflow)(rawJson, {
      ...(options.slug ? { slug: options.slug } : {}),
      ...(options.profile ? { connectProfileSlug: options.profile } : {}),
      toolDescriptors,
    });
    ok = imported.ok;
    definition = imported.definition;
    sourceName = imported.report.sourceName;
    migrationStatus = imported.report.migrationStatus;
    mappedNodes = imported.report.mappedNodes;
    fallbackNodes = imported.report.fallbackNodes;
    totalSourceNodes = imported.report.totalSourceNodes;
    rawWarnings = attachImportWarningHints(imported.report.warnings);
    rawValidationFindings = attachValidationHints(imported.report.validation.findings, imported.definition);
    reportForSecretScan = imported.report;
  }

  const leakedSecrets = scanRawSecrets(definition).length + scanRawSecrets(reportForSecretScan).length;
  if (leakedSecrets > 0) {
    if (options.json) {
      options.stdout(`${JSON.stringify({ ok: false, error: 'raw_secrets_forbidden', leakedSecrets }, null, 2)}\n`);
    } else {
      options.stderr(
        'Refused: raw secrets were detected in the imported flow or report; nothing written.\n' +
        '  Hint: Remove raw credentials from the source export and bind secrets in Archway Connect or commerce-mcp.\n',
      );
    }
    return 1;
  }

  const safeSourceName = options.sanitize(sourceName) ?? 'Untitled';
  const sourceLabel = options.source === 'shopify' ? 'Shopify Flow' : 'n8n';

  if (!ok) {
    const errors = rawValidationFindings.filter(f => f.severity === 'error');
    if (options.json) {
      options.stdout(
        `${JSON.stringify({
          ok: false,
          source: options.source,
          sourceName: safeSourceName,
          errors,
          warnings: rawWarnings,
        }, null, 2)}\n`,
      );
    } else {
      const lines = [
        `Failed to scaffold from ${sourceLabel} "${safeSourceName}"`,
        ...(errors.length > 0
          ? [
              `Errors (${errors.length}):`,
              ...errors.flatMap(finding => [
                `  - ${finding.rule} ${options.sanitize(finding.path) ?? ''}: ${options.sanitize(finding.message) ?? ''}`,
                ...(finding.hint ? [`    Hint: ${finding.hint}`] : []),
              ]),
            ]
          : []),
        ...(rawWarnings.length > 0
          ? [
              `Warnings (${rawWarnings.length}):`,
              ...rawWarnings.flatMap(warning => [
                `  - ${warning.code}: ${options.sanitize(warning.message) ?? ''}`,
                ...(warning.hint ? [`    Hint: ${warning.hint}`] : []),
              ]),
            ]
          : []),
        'Nothing written',
      ];
      options.stderr(`${lines.join('\n')}\n`);
    }
    return 1;
  }

  const slug = typeof definition.slug === 'string' && /^[a-z][a-z0-9-]{1,62}$/.test(definition.slug)
    ? definition.slug
    : 'migrated-flow';
  const targetDir = options.outDir ? options.outDir : join(options.cwd, slug);

  const flowPath = join(targetDir, 'flows', `${slug}.flow.json`);
  const configPath = join(targetDir, 'archway.flows.config.json');
  const fixturePath = join(targetDir, 'fixtures', `${slug}.trigger.json`);
  const guardPath = join(targetDir, '.github', 'workflows', 'flows-guard.yml');
  const plannedPaths = [flowPath, configPath, fixturePath, guardPath] as const;

  if (!options.force) {
    const existing: string[] = [];
    for (const filePath of plannedPaths) {
      try {
        await stat(filePath);
        existing.push(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      }
    }
    if (existing.length > 0) {
      throw new Error(
        `Refusing to overwrite existing file(s): ${existing.join(', ')}. Pass --force to overwrite or --dir <new-dir> to target a fresh directory.`,
      );
    }
  }

  const configEnvelope = buildFlowsConfigEnvelope({ flows: [definition] });
  const fixture = buildSampleTriggerFixture(definition);
  if (scanRawSecrets(fixture).length > 0) {
    throw new Error('Refused to write fixture containing raw secrets');
  }

  await Promise.all([
    mkdir(join(targetDir, 'flows'), { recursive: true }),
    mkdir(join(targetDir, 'fixtures'), { recursive: true }),
    mkdir(join(targetDir, '.github', 'workflows'), { recursive: true }),
  ]);

  const writeFlag = options.force ? 'w' : 'wx';
  await Promise.all([
    writeFile(flowPath, `${JSON.stringify(definition, null, 2)}\n`, { flag: writeFlag }),
    writeFile(configPath, `${JSON.stringify(configEnvelope, null, 2)}\n`, { flag: writeFlag }),
    writeFile(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`, { flag: writeFlag }),
    writeFile(guardPath, guardYaml, { flag: writeFlag }),
  ]);

  const flowValidation = validateFlowDefinition(definition);
  const configValidation = validateFlowsConfig(configEnvelope);
  const validationOk = flowValidation.ok && configValidation.ok;
  const validationFindings = attachValidationHints(
    [...flowValidation.findings, ...configValidation.findings],
    definition,
  );

  const blockers = findUnresolvedMigrationBlockers(definition);
  const blockersWithHints = blockers.map(blocker => ({
    ...blocker,
    hint: blockerRemediationHint(blocker),
  }));

  let dryRun: ScaffoldDryRunSummary;
  if (options.skipTest) {
    dryRun = { ran: false, skippedReason: 'skip_test_flag', liveProviderVerified: false };
  } else if (blockers.length > 0) {
    dryRun = { ran: false, skippedReason: 'migration_blockers', liveProviderVerified: false };
  } else {
    const sim = await options.runDryRun(definition, fixture);
    const simulatedDecisionPathVerified =
      sim.result.ok && sim.inconclusive.length === 0 && sim.pinWarnings.length === 0;
    dryRun = {
      ran: true,
      ok: sim.result.ok,
      executedExternalWrites: sim.result.executedExternalWrites,
      stepsExecuted: sim.result.steps.length,
      simulatedDecisionPathVerified,
      liveProviderVerified: false,
      inconclusive: sim.inconclusive,
      ...(sim.result.error ? { error: sim.result.error } : {}),
    };
  }

  const relFlowPath = formatRelPath(options.cwd, flowPath);
  const relConfigPath = formatRelPath(options.cwd, configPath);
  const relFixturePath = formatRelPath(options.cwd, fixturePath);
  const relGuardPath = formatRelPath(options.cwd, guardPath);

  const nextSteps: string[] = [];
  if (blockersWithHints.length > 0) {
    nextSteps.push(`Resolve the ${blockersWithHints.length} migration blocker(s) in ${relFlowPath}, then run:`);
    nextSteps.push(`archway-flows test ${relFlowPath} --payload ${relFixturePath} --dry-run --strict`);
  } else {
    nextSteps.push(`archway-flows test ${relFlowPath} --payload ${relFixturePath} --dry-run`);
  }
  nextSteps.push(`archway-flows validate ${relConfigPath}`);
  nextSteps.push('archway-flows init --mcp-client claude  # or cursor / codex');
  nextSteps.push(`archway-flows plan ${relConfigPath} --api http://127.0.0.1:4101`);

  const summaryPayload = {
    ok: validationOk && (dryRun.ran ? dryRun.ok === true : true),
    source: options.source,
    sourceName: safeSourceName,
    slug,
    dir: targetDir,
    migrationStatus,
    counts: {
      mappedNodes,
      fallbackNodes,
      totalSourceNodes,
    },
    files: {
      flow: flowPath,
      config: configPath,
      fixture: fixturePath,
      guardWorkflow: guardPath,
    },
    validation: {
      ok: validationOk,
      findings: validationFindings,
    },
    blockers: blockersWithHints,
    warnings: rawWarnings,
    dryRun,
    nextSteps,
  };

  if (options.json) {
    options.stdout(`${JSON.stringify(summaryPayload, null, 2)}\n`);
    return summaryPayload.ok ? 0 : 1;
  }

  const lines: string[] = [
    `Scaffolded Archway Flows project from ${sourceLabel} "${safeSourceName}" (slug: ${slug})`,
    `Nodes: ${mappedNodes} mapped, ${fallbackNodes} fallback, ${totalSourceNodes} source (status: ${migrationStatus})`,
    '',
    'Files written:',
    `  - ${relFlowPath}`,
    `  - ${relConfigPath}`,
    `  - ${relFixturePath}`,
    `  - ${relGuardPath}`,
    '',
    `Validation: ${validationOk ? 'PASS' : 'FAIL'} (${validationFindings.length} finding(s))`,
  ];

  if (dryRun.ran) {
    lines.push(
      `Dry-run simulation: ${dryRun.ok ? 'PASS' : 'FAIL'} (${dryRun.stepsExecuted ?? 0} step(s), ${dryRun.executedExternalWrites ?? 0} external writes, simulatedDecisionPathVerified=${dryRun.simulatedDecisionPathVerified}, liveProviderVerified=false)`,
    );
    if (dryRun.error) {
      lines.push(`  Error: ${options.sanitize(dryRun.error) ?? dryRun.error}`);
    }
  } else if (dryRun.skippedReason === 'migration_blockers') {
    lines.push('Dry-run simulation: SKIPPED (unresolved migration blockers require review first)');
  } else {
    lines.push('Dry-run simulation: SKIPPED (--skip-test)');
  }

  if (blockersWithHints.length > 0) {
    lines.push('', `Migration blockers (${blockersWithHints.length}) — action required before activation:`);
    for (const blocker of blockersWithHints) {
      lines.push(`  - [${blocker.scope}:${blocker.kind}] ${blocker.nodeId}: ${options.sanitize(blocker.reasons.join('; ')) ?? ''}`);
      lines.push(`    Hint: ${blocker.hint}`);
    }
  }

  if (rawWarnings.length > 0) {
    lines.push('', `Warnings (${rawWarnings.length}):`);
    for (const warning of rawWarnings) {
      lines.push(`  - ${warning.code}: ${options.sanitize(warning.message) ?? ''}`);
      if (warning.hint) {
        lines.push(`    Hint: ${warning.hint}`);
      }
    }
  }

  lines.push('', 'Next steps:');
  for (const step of nextSteps) {
    lines.push(`  ${step}`);
  }

  options.stdout(`${lines.join('\n')}\n`);
  return summaryPayload.ok ? 0 : 1;
}
