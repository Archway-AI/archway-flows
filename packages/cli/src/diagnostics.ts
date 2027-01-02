import { scanRawSecrets, type FlowValidationFinding } from '@archwayai/flows-config';
import { hasMintedFlowsCredential } from '@archwayai/flows-extensions';

export interface DiagnosticFindingWithHint extends FlowValidationFinding {
  readonly hint?: string;
}

export interface ImportWarningLike {
  readonly code: string;
  readonly message: string;
  readonly nodeId?: string;
  readonly nodeName?: string;
  readonly stepId?: string;
  readonly suggestedConnectTool?: string;
}

export type ImportWarningWithHint<T extends ImportWarningLike = ImportWarningLike> = T & {
  readonly hint?: string;
};

const ANSI_SEQUENCE_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const IMPLICIT_ITEMS_FANOUT_RE = /(?:^|[^A-Za-z0-9_.])(?:\$?items\b|\$json\b|\$node\b|\$input\b)/;
const PATTERN_ANCHOR_MSG_RE = /must start with \^/i;
const PATTERN_BUDGET_MSG_RE = /too many variable repeats/i;
const PATTERN_UNSAFE_MSG_RE = /unsupported regex features|nested repeats|lookarounds|backreferences/i;
const PATTERN_INVALID_MSG_RE = /not a valid regular expression/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeSnippet(value: unknown, maxLen = 64): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(ANSI_SEQUENCE_RE, ' ')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  if (
    scanRawSecrets(cleaned).length > 0 ||
    scanRawSecrets(value).length > 0 ||
    hasMintedFlowsCredential(cleaned) ||
    hasMintedFlowsCredential(value)
  ) {
    return null;
  }
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...` : cleaned;
}

function resolveDocPath(doc: unknown, path: string): unknown {
  if (!doc || typeof doc !== 'object' || !path || !path.startsWith('$')) return undefined;
  let current: unknown = doc;
  const rest = path.slice(1);
  if (!rest) return current;
  const tokenRe = /\.([A-Za-z0-9_$-]+)|\[(\d+)\]/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(rest)) !== null) {
    if (match[1] !== undefined) {
      if (Array.isArray(current) && /^\d+$/.test(match[1])) {
        const idx = Number(match[1]);
        if (idx < 0 || idx >= current.length) return undefined;
        current = current[idx];
      } else if (isRecord(current) && Object.hasOwn(current, match[1])) {
        current = current[match[1]];
      } else {
        return undefined;
      }
    } else if (match[2] !== undefined) {
      const idx = Number(match[2]);
      if (!Array.isArray(current) || idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
    }
  }
  return current;
}

function extractNodeContext(doc: unknown, path: string): {
  readonly profile: string;
  readonly tool?: string;
  readonly expr?: string;
  readonly pattern?: string;
} {
  let profile = '<profile>';
  if (isRecord(doc) && isRecord(doc.tenant) && typeof doc.tenant.connectProfileSlug === 'string') {
    const cleanProfile = safeSnippet(doc.tenant.connectProfileSlug, 63);
    if (cleanProfile && /^[a-z][a-z0-9_-]{0,62}$/.test(cleanProfile)) {
      profile = cleanProfile;
    }
  }

  let tool: string | undefined;
  const nodeMatch = /^\$\.nodes(?:\[(\d+)\]|\.(\d+))/.exec(path);
  if (nodeMatch && isRecord(doc) && Array.isArray(doc.nodes)) {
    const idx = Number(nodeMatch[1] ?? nodeMatch[2]);
    const node = doc.nodes[idx];
    if (isRecord(node) && typeof node.tool === 'string') {
      const cleanTool = safeSnippet(node.tool, 80);
      if (cleanTool) tool = cleanTool;
    }
  } else if (path.startsWith('$.trigger.source') && isRecord(doc) && isRecord(doc.trigger) && isRecord(doc.trigger.source)) {
    if (typeof doc.trigger.source.tool === 'string') {
      const cleanTool = safeSnippet(doc.trigger.source.tool, 80);
      if (cleanTool) tool = cleanTool;
    }
  }

  const target = resolveDocPath(doc, path);
  let expr: string | undefined;
  if (isRecord(target) && typeof target.$expr === 'string') {
    expr = target.$expr;
  } else if (typeof target === 'string' && path.endsWith('.$expr')) {
    expr = target;
  }

  const pattern = findUnanchoredPatternInValue(target);
  return {
    profile,
    ...(tool ? { tool } : {}),
    ...(expr ? { expr } : {}),
    ...(pattern ? { pattern } : {}),
  };
}

function findUnanchoredPatternInValue(value: unknown, depth = 0): string | undefined {
  if (depth > 8 || value === null || value === undefined) return undefined;
  if (typeof value === 'string') return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findUnanchoredPatternInValue(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (typeof value.pattern === 'string' && !value.pattern.startsWith('^')) {
    return safeSnippet(value.pattern, 40) ?? undefined;
  }
  for (const child of Object.values(value)) {
    const found = findUnanchoredPatternInValue(child, depth + 1);
    if (found) return found;
  }
  return undefined;
}

export function suggestValidationHint(finding: FlowValidationFinding, rawDoc?: unknown): string | undefined {
  const { rule, path, message } = finding;
  const ctx = extractNodeContext(rawDoc, path);

  // 1. Schema regex pattern diagnostics (unanchored, quantifier budget, unsafe)
  if (PATTERN_ANCHOR_MSG_RE.test(message)) {
    if (ctx.pattern) {
      const suggested = ctx.pattern.endsWith('$') ? `^${ctx.pattern}` : `^${ctx.pattern}$`;
      return `Anchor the regex pattern with ^ (for example "${suggested}"). Every "|" alternation branch must also start with ^.`;
    }
    return 'Anchor the schema regex with ^ (for example "^[A-Za-z0-9_-]+$"). Every "|" alternation branch must also start with ^.';
  }
  if (PATTERN_BUDGET_MSG_RE.test(message)) {
    return 'Reduce variable quantifiers in the schema regex (keep at most one unbounded * or + quantifier and bound repeat ranges).';
  }
  if (PATTERN_UNSAFE_MSG_RE.test(message)) {
    return 'Replace nested quantifiers, lookarounds, or backreferences with a linear-time anchored regex starting with ^.';
  }
  if (PATTERN_INVALID_MSG_RE.test(message)) {
    return 'Fix the regular expression syntax and keep the pattern under 256 UTF-8 bytes starting with ^.';
  }

  // 2. Expression syntax, implicit items[] fan-out, and explicit data context
  if (rule === 'R03_EXPR_SYNTAX_AND_REFS') {
    const combinedExpr = `${ctx.expr ?? ''} ${message}`;
    if (IMPLICIT_ITEMS_FANOUT_RE.test(combinedExpr)) {
      return 'Archway Flows does not support implicit items[] fan-out. Add an explicit "for_each" node over the array and read each element via "loop.item" (valid roots: trigger, steps.<id>.output, vars, loop.item).';
    }
    if (/ERROR_PORT_OUTPUT/i.test(message)) {
      return 'On an error edge, read "steps.<id>.error" instead of "steps.<id>.output", or wrap optional outputs in coalesce().';
    }
    if (/NON_DOMINATING_STEP_REF/i.test(message)) {
      return 'Wrap branch-conditional step outputs in coalesce(steps.<id>.output.<field>, <fallback>) so every path evaluates cleanly.';
    }
    if (/unknown or incomplete scope/i.test(message)) {
      return 'Use an explicit data context root: "trigger", "steps.<id>.output", "vars", or inside a for_each body "loop.item" / "loop.index" (no implicit items[] fan-out).';
    }
    if (/unavailable value/i.test(message)) {
      return 'Ensure any referenced step is an upstream ancestor of this node, and use "loop.item" / "loop.index" only inside a for_each body.';
    }
    if (/unknown function/i.test(message)) {
      return 'Use a supported kernel expression function such as concat, coalesce, str, int, lower, upper, trim, split, join, replace, slice, contains, starts_with, ends_with, at, len, add, sub, mul, div, round, or parse_float.';
    }
    return 'Check expression syntax and reference only explicit roots: "trigger", "steps.<id>.output", "vars", or "loop.item" inside for_each.';
  }

  // 3. Unpinned / mismatched Connect tool schemaHash
  if (
    rule === 'R06_CONNECT_TOOL_SCHEMA_PIN' ||
    rule === 'SCHEMA_HASH_MISMATCH' ||
    rule === 'UNKNOWN_TOOL' ||
    rule === 'CONNECT_DISCOVERY_INCOMPLETE' ||
    /schemaHash|schema pin/i.test(message)
  ) {
    const toolLabel = ctx.tool ? ` for "${ctx.tool}"` : '';
    return `Run \`archway-flows discover-tools ${ctx.profile} --refresh\` to fetch the pinned "sha256:..." schemaHash${toolLabel}, then set "schemaHash" on the node (or pass \`--descriptors\` during import).`;
  }

  // 4. Non-idempotent write idempotencyKey
  if (rule === 'R05_NON_IDEMPOTENT_KEY' || rule === 'MISSING_IDEMPOTENCY_KEY' || rule === 'INVALID_IDEMPOTENCY_KEY') {
    return 'Add a deterministic "idempotencyKey" (for example: { "$expr": "coalesce(trigger.deliveryId, trigger.payload.id)" }) so durable Temporal retries cannot duplicate writes.';
  }

  // 5. Raw secrets forbidden (AGENTS.md #1)
  if (rule === 'R10_NO_RAW_SECRETS' || rule === 'INVALID_SECRET_REF' || rule === 'FORBIDDEN_SECRET_PROFILE') {
    return 'Remove raw credentials from flow JSON. Store credentials in Archway Connect or commerce-mcp and reference them via { "$secretRef": "connect:<profile>:<key>" } or "env:ARCHWAY_FLOWS_WH_<NAME>" for webhook signing.';
  }

  // 6. Stale trigger read after wait/hold_until
  if (rule === 'R11_WAIT_STALE_TRIGGER') {
    return 'Insert a read-only "refresh_entity" or "query" step after the wait/hold_until node and branch on steps.<refresh_id>.output instead of stale trigger fields.';
  }

  // 7. Side effects
  if (rule === 'MISSING_SIDE_EFFECTS' || rule === 'INVALID_SIDE_EFFECTS') {
    return 'Set "sideEffects" explicitly to "none" (read-only), "idempotent" (safe to retry), or "non_idempotent" (requires an idempotencyKey).';
  }

  // 8. Graph structure, ports, cron, cycles
  if (rule === 'R01_GRAPH_IDS_AND_PORTS') {
    if (path.endsWith('.cron') || /cron/i.test(message)) {
      return 'Use a 5-field cron expression ("minute hour day-of-month month day-of-week"), for example "0 9 * * 1-5".';
    }
    return 'Verify that every node has a unique snake_case id and every edge connects valid ports ("out", "then"/"else" on branch, "item"/"done" on for_each).';
  }
  if (rule === 'R02_ACYCLIC_AND_REACHABLE') {
    if (/cycle/i.test(message)) {
      return 'Workflow graphs must be acyclic DAGs. Replace loopback edges with an explicit "for_each" node.';
    }
    return 'Ensure every node is reachable from the trigger via edges and remove orphaned nodes.';
  }

  // 9. Filter AST
  if (rule === 'R04_FILTER_AST') {
    return 'Use a valid filter AST object such as { "field": "trigger.payload.currency", "op": "eq", "value": "USD" } or { "all": [...] } / { "any": [...] }.';
  }

  // 10. Approval / Agent bounds / CLI isolation
  if (rule === 'INVALID_APPROVAL_SCOPE' || rule === 'R08_AGENT_BOUNDS' || rule === 'R08_AGENT_LOOP_BOUNDS') {
    return 'Bind approval nodes to "governedTool" + "governedSchemaHash" and set explicit maxIterations, maxToolCalls, and warranted tool hashes on agent_loop nodes.';
  }
  if (rule === 'R09_CLI_ISOLATION') {
    return 'Configure isolated execution limits (timeout, memory, allowlist) or replace the cli node with a pinned "connect_tool" or pure JS "code" step.';
  }

  // 11. Trigger rules
  if (rule === 'INVALID_WEBHOOK_TRIGGER') {
    return 'Set a supported webhook provider (for example "shopify", "stripe", "loop_returns", "recharge", "archway") and bind signing secrets via "env:ARCHWAY_FLOWS_WH_<NAME>".';
  }
  if (rule === 'INVALID_FORM_TRIGGER') {
    return 'Provide a constrained JSON Schema object (type: "object" with explicit properties or additionalProperties: false) and anchored regex patterns (^...).';
  }
  if (rule === 'INVALID_POLL_TRIGGER') {
    return 'Configure source.tool, a pinned sha256 source.schemaHash, itemsPath (e.g. "items"), and a scalar dedupeKeyPath (e.g. "id").';
  }
  if (rule === 'INVALID_CODE') {
    return 'Provide pure synchronous JavaScript/TypeScript with an `export default function run(input)` entry point and explicit resource limits.';
  }
  if (rule === 'INPUT') {
    return 'Verify the file exists, contains valid UTF-8 JSON, and declares `"schema": "archway.flows.definition.v1"` or `"archway.flows.config.v1"`.';
  }

  return undefined;
}

export function attachValidationHints(
  findings: readonly FlowValidationFinding[],
  rawDoc?: unknown,
): readonly DiagnosticFindingWithHint[] {
  return findings.map(finding => {
    const hint = suggestValidationHint(finding, rawDoc);
    return hint ? { ...finding, hint } : { ...finding };
  });
}

export function suggestImportWarningHint(warning: ImportWarningLike): string | undefined {
  const { code, suggestedConnectTool } = warning;
  const tool = safeSnippet(suggestedConnectTool, 80);

  if (code === 'SHOPIFY_CONNECT_TOOL_PIN_REQUIRED' || code === 'N8N_SAAS_DESCRIPTOR_REQUIRED') {
    const toolNote = tool ? ` so "${tool}" is pinned with its sha256 schemaHash` : '';
    return `Run \`archway-flows discover-tools <profile> --refresh > tools.json\` and re-import with \`--descriptors tools.json\`${toolNote}.`;
  }
  if (
    code === 'SHOPIFY_ACTION_UNSUPPORTED' ||
    code === 'SHOPIFY_STEP_UNSUPPORTED' ||
    code === 'SHOPIFY_RUN_CODE_UNSUPPORTED' ||
    code === 'SHOPIFY_ADMIN_API_HTTP_FALLBACK'
  ) {
    return 'Replace this placeholder step with a pinned "connect_tool" step, an "http_request" step (using $secretRef), or a pure JS "code" node, then remove "migrationPlaceholder" and "manualReviewRequired".';
  }
  if (code === 'SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW') {
    return 'Verify whether payment capture should use shop money or presentment currency on the capture step, then remove "manualReviewRequired" once confirmed.';
  }
  if (
    code === 'SHOPIFY_TRIGGER_APPROXIMATION' ||
    code === 'SHOPIFY_TRIGGER_TOPIC_REVIEW' ||
    code === 'SHOPIFY_TRIGGER_UNSUPPORTED'
  ) {
    return 'Review the mapped Shopify webhook topic and add a branch/filter matching your original Shopify Flow trigger condition, then remove "manualReviewRequired".';
  }
  if (
    code === 'SHOPIFY_SCHEDULE_UNSUPPORTED' ||
    code === 'SHOPIFY_SCHEDULE_TIMEZONE_DEFAULTED' ||
    code === 'SHOPIFY_SCHEDULE_TIMEZONE_INVALID' ||
    code === 'SHOPIFY_SCHEDULE_FIELD_INVALID'
  ) {
    return 'Pass `--timezone <IANA_TZ>` (for example `--timezone America/New_York`) or set a valid 5-field cron expression on trigger.cron.';
  }
  if (code === 'SHOPIFY_POST_WAIT_STALE_SNAPSHOT' || code === 'SHOPIFY_POST_WAIT_UNREFRESHED_FIELD') {
    return 'Insert a read-only "refresh_entity" or "query" step after the wait node and read mutable fields from steps.<refresh_id>.output.';
  }
  if (code === 'SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW' || code === 'N8N_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW') {
    return 'Ensure downstream write nodes use a durable idempotencyKey that remains unique beyond the wait window.';
  }
  if (code === 'SHOPIFY_RELEASE_HOLD_SCOPE_WARNING') {
    return 'Grant the required Shopify fulfillment hold scopes on your Connect app profile before activating this flow.';
  }
  if (code === 'SHOPIFY_SECRET_STRIPPED' || code === 'N8N_CREDENTIALS_STRIPPED' || code === 'N8N_SECRET_REDACTED') {
    return 'Store third-party credentials in Archway Connect or commerce-mcp (never in flow JSON) and run `archway-flows mint-token` for signed webhook triggers.';
  }
  if (code === 'N8N_UNSUPPORTED_NODE') {
    return 'Replace this placeholder node with a pinned "connect_tool" step, an "http_request" step (using $secretRef), or a pure JS "code" node, then remove "migrationPlaceholder".';
  }
  if (code === 'N8N_SPLIT_OUT_IMPLICIT_FANOUT' || code === 'N8N_COLLECTION_CARDINALITY_MISMATCH') {
    return 'Replace implicit n8n items[] fan-out with an explicit "for_each" node and read each item via "loop.item".';
  }
  if (code === 'N8N_UNKNOWN_OUTPUT_FIELD' || code === 'N8N_UNTRANSLATED_EXPRESSION') {
    return 'Update the expression to reference an explicit field on "trigger", "steps.<id>.output", "vars", or "loop.item", then verify with `archway-flows test <flow> --dry-run --strict`.';
  }
  if (code === 'N8N_PYTHON_CODE_UNSUPPORTED') {
    return 'Rewrite this Python code step as a pure JavaScript "code" node (QuickJS-NG) or move it behind a pinned Connect tool.';
  }
  if (code === 'N8N_HTTP_AUTH_UNSUPPORTED' || code === 'N8N_HTTP_URL_PLACEHOLDER') {
    return 'Set an explicit HTTPS URL on the http_request node and pass auth headers via { "$secretRef": "connect:<profile>:<key>" }.';
  }
  if (code === 'N8N_AGENT_WRITE_TOOL_REQUIRES_GOVERNANCE') {
    return 'Insert an "approval" node before this agent step and bind its warrant via warrants[].warrantRef.';
  }
  if (code === 'N8N_PARAMETER_DROPPED') {
    return 'Inspect the dropped n8n node parameter and map any required behavior onto explicit node fields or a preceding "transform" step.';
  }
  if (code === 'N8N_WAIT_RESUME_MIGRATION') {
    return 'Replace webhook-resume waits with an "approval" node or a separate webhook-triggered flow.';
  }
  if (code === 'N8N_AGENT_SCHEMA_PATTERN_UNSAFE') {
    return 'Anchor the schema regex pattern with ^ and remove nested quantifiers, lookarounds, or backreferences.';
  }
  return undefined;
}

export function attachImportWarningHints<T extends ImportWarningLike>(
  warnings: readonly T[],
): readonly ImportWarningWithHint<T>[] {
  return warnings.map(warning => {
    const hint = suggestImportWarningHint(warning);
    return hint ? { ...warning, hint } : { ...warning };
  });
}

export function formatValidationDiagnosticsHuman(
  findings: readonly DiagnosticFindingWithHint[],
  filePath?: string,
): string {
  if (findings.length === 0) return '';
  const errors = findings.filter(f => f.severity === 'error');
  const warnings = findings.filter(f => f.severity !== 'error');
  const header = filePath
    ? `Validation diagnostics for ${filePath} (${errors.length} error(s), ${warnings.length} warning(s)):`
    : `Validation diagnostics (${errors.length} error(s), ${warnings.length} warning(s)):`;
  const lines: string[] = [header];
  for (const finding of findings) {
    const sev = finding.severity.toUpperCase();
    const pathPart = finding.path ? ` ${finding.path}` : '';
    const msg = safeSnippet(finding.message, 200) ?? finding.message;
    lines.push(`  [${sev}] ${finding.rule}${pathPart}: ${msg}`);
    if (finding.hint) {
      lines.push(`    Hint: ${finding.hint}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
