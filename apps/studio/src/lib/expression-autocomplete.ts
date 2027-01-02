import {
  KERNEL_EXPR_FUNCTIONS,
  getWebhookProvider,
  isValidKernelSegment,
  parseKernelExpr,
  type KernelExprTerm,
} from '@archwayai/flows-config';
import { exportTop25ConnectTools, type PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import type { ExtensionManifest, StudioEdge, StudioFlow, StudioNode } from './types';

export type ExpressionSuggestionSource = 'trigger' | 'step' | 'var' | 'loop' | 'fn';

export type ExpressionInputMode = 'template' | 'expr' | 'literal';

export type CompiledTemplateResult =
  | {
      readonly ok: true;
      readonly value: string | { readonly $expr: string };
      readonly compiledExpr?: string;
      readonly isDynamic: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly invalidTokens: readonly string[];
    };

export interface DecompiledTemplateResult {
  readonly template: string;
  readonly lossless: boolean;
  readonly expr?: string;
  readonly isConcatTemplate?: boolean;
}

export interface BindableCodeInputSource {
  readonly expr: string;
  readonly label: string;
  readonly source: 'trigger' | 'step' | 'loop';
}

export interface ExpressionSuggestion {
  readonly path: string;
  readonly insertText: string;
  readonly source: ExpressionSuggestionSource;
  readonly sourceLabel: string;
  readonly type?: string;
  readonly preview?: string;
  readonly detail?: string;
  readonly fromPinData?: boolean;
  readonly stepId?: string;
}

export interface ExpressionTokenRange {
  readonly start: number;
  readonly end: number;
  readonly query: string;
  readonly insideBraces: boolean;
  readonly hasClosingBraces: boolean;
  readonly braceStart?: number;
}

export interface CodeContextChip {
  readonly id: string;
  readonly label: string;
  readonly insertText: string;
  readonly source: 'input' | ExpressionSuggestionSource;
  readonly preview?: string;
  readonly detail?: string;
}

export interface JumpableStep {
  readonly id: string;
  readonly selectableId: string;
  readonly title: string;
  readonly type: string;
  readonly toolName?: string;
  readonly parentLoopId?: string;
  readonly parentLoopTitle?: string;
  readonly isTrigger: boolean;
}

export interface CollectExpressionOptions {
  readonly manifests?: readonly ExtensionManifest[];
  readonly connectTools?: readonly PinnedConnectToolDescriptor[];
}

interface FieldSpec {
  readonly relPath: string;
  readonly type: string;
  readonly detail?: string;
}

interface ScopedNodeInfo {
  readonly node: StudioNode;
  readonly scopeId: string;
  readonly parentLoopIds: readonly string[];
}

interface ScopeGraph {
  readonly id: string;
  readonly ownerLoopId?: string;
  readonly parentScopeId?: string;
  readonly nodes: readonly StudioNode[];
  readonly edges: readonly StudioEdge[];
  readonly sequential: boolean;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_WALK_DEPTH = 6;
const MAX_PREVIEW_CHARS = 44;
const TOKEN_CHAR_RE = /[A-Za-z0-9_.-]/;
const EXPR_ROOT_PREFIXES = ['trigger', 'steps', 'vars', 'loop'] as const;

const FUNCTION_SIGNATURES: Readonly<Record<string, string>> = {
  concat: 'concat(a, b, ...)',
  coalesce: 'coalesce(a, b, ...)',
  len: 'len(value)',
  lower: 'lower(text)',
  upper: 'upper(text)',
  str: 'str(value)',
  int: 'int(value)',
  trim: 'trim(text)',
  split: 'split(text, separator)',
  join: 'join(list, separator)',
  replace: 'replace(text, search, replacement)',
  slice: 'slice(value, start, end)',
  contains: 'contains(value, target)',
  starts_with: 'starts_with(text, prefix)',
  ends_with: 'ends_with(text, suffix)',
  at: 'at(collection, index)',
  add: 'add(a, b)',
  sub: 'sub(a, b)',
  mul: 'mul(a, b)',
  div: 'div(a, b)',
  round: 'round(value, digits)',
  parse_float: 'parse_float(value)',
  json_stringify: 'json_stringify(value)',
};

const SHOPIFY_ORDER_FIELDS: readonly FieldSpec[] = [
  { relPath: 'id', type: 'string', detail: 'Shopify order ID' },
  { relPath: 'name', type: 'string', detail: 'Order name (e.g. #1042)' },
  { relPath: 'order_number', type: 'number', detail: 'Order number' },
  { relPath: 'total_price', type: 'string', detail: 'Order total price' },
  { relPath: 'currency', type: 'string', detail: 'ISO currency code' },
  { relPath: 'financial_status', type: 'string', detail: 'Payment status' },
  { relPath: 'fulfillment_status', type: 'string', detail: 'Fulfillment status' },
  { relPath: 'email', type: 'string', detail: 'Order contact email' },
  { relPath: 'customer.email', type: 'string', detail: 'Customer email' },
  { relPath: 'customer.id', type: 'string', detail: 'Customer ID' },
  { relPath: 'line_items', type: 'array', detail: 'Order line items' },
  { relPath: 'tags', type: 'string', detail: 'Order tags' },
  { relPath: 'created_at', type: 'string', detail: 'Creation timestamp' },
];

const SHOPIFY_CUSTOMER_FIELDS: readonly FieldSpec[] = [
  { relPath: 'id', type: 'string', detail: 'Customer ID' },
  { relPath: 'email', type: 'string', detail: 'Customer email' },
  { relPath: 'first_name', type: 'string', detail: 'First name' },
  { relPath: 'last_name', type: 'string', detail: 'Last name' },
  { relPath: 'tags', type: 'string', detail: 'Customer tags' },
  { relPath: 'orders_count', type: 'number', detail: 'Total orders' },
  { relPath: 'total_spent', type: 'string', detail: 'Lifetime spend' },
];

const SHOPIFY_PRODUCT_FIELDS: readonly FieldSpec[] = [
  { relPath: 'id', type: 'string', detail: 'Product ID' },
  { relPath: 'title', type: 'string', detail: 'Product title' },
  { relPath: 'handle', type: 'string', detail: 'Product handle' },
  { relPath: 'status', type: 'string', detail: 'Product status' },
  { relPath: 'inventory_item_id', type: 'string', detail: 'Inventory item ID' },
  { relPath: 'available', type: 'number', detail: 'Available inventory' },
];

const SHOPIFY_LINE_ITEM_FIELDS: readonly FieldSpec[] = [
  { relPath: 'id', type: 'string', detail: 'Line item ID' },
  { relPath: 'sku', type: 'string', detail: 'Item SKU' },
  { relPath: 'title', type: 'string', detail: 'Item title' },
  { relPath: 'quantity', type: 'number', detail: 'Item quantity' },
  { relPath: 'price', type: 'string', detail: 'Unit price' },
  { relPath: 'product_id', type: 'string', detail: 'Product ID' },
  { relPath: 'variant_id', type: 'string', detail: 'Variant ID' },
];

const STRIPE_WEBHOOK_FIELDS: readonly FieldSpec[] = [
  { relPath: 'id', type: 'string', detail: 'Stripe event ID' },
  { relPath: 'type', type: 'string', detail: 'Stripe event type' },
  { relPath: 'data.object.id', type: 'string', detail: 'Object ID' },
  { relPath: 'data.object.amount', type: 'number', detail: 'Amount in minor units' },
  { relPath: 'data.object.currency', type: 'string', detail: 'Currency code' },
  { relPath: 'data.object.customer', type: 'string', detail: 'Customer ID' },
  { relPath: 'data.object.status', type: 'string', detail: 'Status' },
];

let cachedTop25ToolsByName: ReadonlyMap<string, PinnedConnectToolDescriptor> | null = null;

function getTop25ToolByName(toolName: string): PinnedConnectToolDescriptor | undefined {
  if (!cachedTop25ToolsByName) {
    const map = new Map<string, PinnedConnectToolDescriptor>();
    for (const tool of exportTop25ConnectTools()) {
      map.set(tool.name, tool);
      const normalized = normalizeToolKey(tool.name);
      if (!map.has(normalized)) map.set(normalized, tool);
    }
    cachedTop25ToolsByName = map;
  }
  return cachedTop25ToolsByName.get(toolName) ?? cachedTop25ToolsByName.get(normalizeToolKey(toolName));
}

function resolveSchemaType(schema: Record<string, unknown>): string {
  if (typeof schema.type === 'string') return schema.type;
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.find(
      (entry): entry is string => typeof entry === 'string' && entry !== 'null',
    );
    if (nonNull) return nonNull;
    if (schema.type.includes('null')) return 'null';
  }
  if (isPlainRecord(schema.properties)) return 'object';
  return 'unknown';
}

function findArrayItemSchemaForExpr(
  exprRef: string | null,
  nodeById: ReadonlyMap<string, StudioNode>,
  connectTools?: readonly PinnedConnectToolDescriptor[],
): Record<string, unknown> | undefined {
  if (!exprRef || !exprRef.startsWith('steps.')) return undefined;
  const parts = exprRef.split('.');
  if (parts.length < 4 || parts[2] !== 'output') return undefined;
  const stepId = parts[1]!;
  const step = nodeById.get(stepId);
  if (!step || typeof step.tool !== 'string' || !step.tool.trim()) return undefined;
  const liveTool = connectTools?.find(tool => tool.name === step.tool);
  const catalogTool = getTop25ToolByName(step.tool);
  let schema: unknown =
    liveTool && isPlainRecord(liveTool.outputSchema)
      ? liveTool.outputSchema
      : catalogTool && isPlainRecord(catalogTool.outputSchema)
        ? catalogTool.outputSchema
        : undefined;
  for (const seg of parts.slice(3)) {
    if (!isPlainRecord(schema) || !isPlainRecord(schema.properties) || !Object.hasOwn(schema.properties, seg)) {
      return undefined;
    }
    schema = schema.properties[seg];
  }
  if (isPlainRecord(schema) && resolveSchemaType(schema) === 'array' && isPlainRecord(schema.items)) {
    return schema.items;
  }
  return undefined;
}

/**
 * Encodes a JavaScript string as a double-quoted kernel expression literal using
 * ONLY the escape sequences accepted identically by both `packages/config/src/kernel-expr.ts`
 * and `crates/flows-kernel/src/expr.rs` (`\\`, `\"`, `\n`, `\r`, `\t`).
 */
export function encodeKernelStringLiteral(raw: string): string {
  let out = '"';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else out += ch;
  }
  out += '"';
  return out;
}

export function formatKernelExprTerm(term: KernelExprTerm): string {
  switch (term.kind) {
    case 'literal':
      if (typeof term.value === 'string') return encodeKernelStringLiteral(term.value);
      if (typeof term.value === 'number') return term.rawNumber ?? String(term.value);
      if (typeof term.value === 'boolean') return term.value ? 'true' : 'false';
      return 'null';
    case 'path':
      return term.segments.join('.');
    case 'concat':
      return `concat(${term.args.map(formatKernelExprTerm).join(', ')})`;
    case 'coalesce':
      return `coalesce(${term.args.map(formatKernelExprTerm).join(', ')})`;
    case 'unary':
      return `${term.fn}(${formatKernelExprTerm(term.arg)})`;
    case 'call':
      return `${term.fn}(${term.args.map(formatKernelExprTerm).join(', ')})`;
  }
}

export function validateKernelExprSyntax(expr: string): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const trimmed = expr.trim();
  if (!trimmed) return { ok: false, error: 'Expression cannot be empty.' };
  try {
    parseKernelExpr(trimmed);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid expression syntax.' };
  }
}

interface ParsedTemplateSegment {
  readonly kind: 'literal' | 'expr';
  readonly value: string;
}

function scanTemplateSegments(template: string):
  | { readonly ok: true; readonly segments: readonly ParsedTemplateSegment[] }
  | { readonly ok: false; readonly error: string; readonly invalidTokens: readonly string[] } {
  const segments: ParsedTemplateSegment[] = [];
  let cursor = 0;

  while (cursor < template.length) {
    const openIdx = template.indexOf('{{', cursor);
    if (openIdx === -1) {
      if (cursor < template.length) {
        segments.push({ kind: 'literal', value: template.slice(cursor) });
      }
      break;
    }

    if (openIdx > cursor) {
      segments.push({ kind: 'literal', value: template.slice(cursor, openIdx) });
    }

    // Scan forward for matching `}}`, ignoring `}}` inside single- or double-quoted strings.
    let i = openIdx + 2;
    let quote: '"' | "'" | null = null;
    let closeIdx = -1;
    while (i < template.length) {
      const ch = template[i]!;
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
        }
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '}' && template[i + 1] === '}') {
        closeIdx = i;
        break;
      }
      i += 1;
    }

    if (closeIdx === -1) {
      const unclosed = template.slice(openIdx);
      return {
        ok: false,
        error: 'Unclosed {{ expression. Add closing }} or switch to Literal mode.',
        invalidTokens: [unclosed],
      };
    }

    const inner = template.slice(openIdx + 2, closeIdx).trim();
    if (!inner) {
      return {
        ok: false,
        error: 'Empty {{ }} expression. Choose a field or switch to Literal mode.',
        invalidTokens: [''],
      };
    }

    segments.push({ kind: 'expr', value: inner });
    cursor = closeIdx + 2;
  }

  return { ok: true, segments };
}

/**
 * Compiles a Studio template string containing optional `{{ ... }}` placeholders
 * into an executable flow value (`string` when purely literal, or `{ $expr }`
 * validated with `parseKernelExpr`).
 */
export function compileTemplateToFlowValue(template: string): CompiledTemplateResult {
  const scanned = scanTemplateSegments(template);
  if (!scanned.ok) return scanned;

  const exprSegments = scanned.segments.filter(seg => seg.kind === 'expr');
  if (exprSegments.length === 0) {
    return { ok: true, value: template, isDynamic: false };
  }

  const invalidTokens: string[] = [];
  let firstError: string | null = null;
  for (const seg of exprSegments) {
    try {
      parseKernelExpr(seg.value);
    } catch (err) {
      invalidTokens.push(seg.value);
      if (!firstError) {
        firstError = err instanceof Error ? err.message : `Invalid expression "${seg.value}"`;
      }
    }
  }
  if (invalidTokens.length > 0) {
    return {
      ok: false,
      error: firstError ?? 'Invalid expression inside {{ ... }}.',
      invalidTokens,
    };
  }

  if (scanned.segments.length === 1 && scanned.segments[0]!.kind === 'expr') {
    const compiledExpr = scanned.segments[0]!.value;
    return {
      ok: true,
      value: { $expr: compiledExpr },
      compiledExpr,
      isDynamic: true,
    };
  }

  const concatArgs = scanned.segments
    .filter(seg => seg.kind === 'expr' || seg.value.length > 0)
    .map(seg => (seg.kind === 'literal' ? encodeKernelStringLiteral(seg.value) : seg.value));

  const compiledExpr = `concat(${concatArgs.join(', ')})`;
  try {
    parseKernelExpr(compiledExpr);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Compiled template exceeds expression limits.',
      invalidTokens: exprSegments.map(seg => seg.value),
    };
  }

  return {
    ok: true,
    value: { $expr: compiledExpr },
    compiledExpr,
    isDynamic: true,
  };
}

function normalizeConcatArgs(args: readonly KernelExprTerm[]): string[] {
  const out: string[] = [];
  let pendingString = '';
  const flushString = () => {
    if (pendingString.length > 0) {
      out.push(encodeKernelStringLiteral(pendingString));
      pendingString = '';
    }
  };
  for (const arg of args) {
    if (arg.kind === 'literal' && typeof arg.value === 'string') {
      pendingString += arg.value;
    } else {
      flushString();
      out.push(formatKernelExprTerm(arg));
    }
  }
  flushString();
  return out;
}

/**
 * Decompiles a persisted flow value (`string` or `{ $expr: string }`) back into
 * Studio template syntax (`{{ ... }}`) using `parseKernelExpr` AST inspection.
 */
export function decompileFlowValueToTemplate(value: unknown): DecompiledTemplateResult {
  if (typeof value === 'string') {
    return { template: value, lossless: true };
  }
  if (
    !isPlainRecord(value) ||
    Object.keys(value).length !== 1 ||
    typeof value.$expr !== 'string'
  ) {
    return { template: '', lossless: value === undefined || value === null };
  }

  const rawExpr = value.$expr.trim();
  if (!rawExpr) {
    return { template: '', lossless: true, expr: '' };
  }

  let parsed;
  try {
    parsed = parseKernelExpr(rawExpr);
  } catch {
    return { template: `{{ ${rawExpr} }}`, lossless: false, expr: rawExpr };
  }

  if (parsed.root.kind === 'concat' && parsed.root.args.length >= 2) {
    const hasDynamicArg = parsed.root.args.some(
      arg => !(arg.kind === 'literal' && typeof arg.value === 'string'),
    );
    if (hasDynamicArg) {
      let template = '';
      let lossless = true;
      for (const arg of parsed.root.args) {
        if (arg.kind === 'literal' && typeof arg.value === 'string') {
          if (arg.value.includes('{{')) {
            lossless = false;
          }
          template += arg.value;
        } else {
          template += `{{ ${formatKernelExprTerm(arg)} }}`;
        }
      }
      if (lossless) {
        const roundTrip = compileTemplateToFlowValue(template);
        if (!roundTrip.ok || !roundTrip.isDynamic || roundTrip.compiledExpr === undefined) {
          lossless = false;
        } else {
          try {
            const roundTripParsed = parseKernelExpr(roundTrip.compiledExpr);
            if (roundTripParsed.root.kind !== 'concat') {
              lossless = false;
            } else {
              const originalNorm = normalizeConcatArgs(parsed.root.args);
              const roundTripNorm = normalizeConcatArgs(roundTripParsed.root.args);
              if (
                originalNorm.length !== roundTripNorm.length ||
                originalNorm.some((entry, idx) => entry !== roundTripNorm[idx])
              ) {
                lossless = false;
              }
            }
          } catch {
            lossless = false;
          }
        }
      }
      if (!lossless) {
        return {
          template: `{{ ${rawExpr} }}`,
          lossless: false,
          expr: rawExpr,
          isConcatTemplate: false,
        };
      }
      return { template, lossless: true, expr: rawExpr, isConcatTemplate: true };
    }
  }

  return {
    template: `{{ ${rawExpr} }}`,
    lossless: true,
    expr: rawExpr,
    isConcatTemplate: false,
  };
}

const KNOWN_NODE_OUTPUT_FIELDS: Readonly<Record<string, readonly FieldSpec[]>> = {
  approval: [
    { relPath: 'decision', type: 'string', detail: 'Approval decision' },
    { relPath: 'reason', type: 'string', detail: 'Reviewer reason' },
    { relPath: 'actor', type: 'string', detail: 'Approver identifier' },
    { relPath: 'actionId', type: 'string', detail: 'Action Ledger ID' },
    { relPath: 'receiptId', type: 'string', detail: 'Receipt ID' },
  ],
  http_request: [
    { relPath: 'status', type: 'number', detail: 'HTTP status code' },
    { relPath: 'body', type: 'object', detail: 'Response body' },
    { relPath: 'headers', type: 'object', detail: 'Response headers' },
  ],
  llm: [
    { relPath: 'text', type: 'string', detail: 'Model text output' },
    { relPath: 'json', type: 'object', detail: 'Structured JSON output' },
    { relPath: 'model', type: 'string', detail: 'Model identifier' },
  ],
  agent: [
    { relPath: 'text', type: 'string', detail: 'Agent final response' },
    { relPath: 'json', type: 'object', detail: 'Structured JSON output' },
    { relPath: 'model', type: 'string', detail: 'Model identifier' },
  ],
  agent_loop: [
    { relPath: 'text', type: 'string', detail: 'Agent final response' },
    { relPath: 'json', type: 'object', detail: 'Structured JSON output' },
    { relPath: 'model', type: 'string', detail: 'Model identifier' },
  ],
  branch: [{ relPath: 'result', type: 'boolean', detail: 'Branch evaluation result' }],
  switch: [{ relPath: 'port', type: 'string', detail: 'Selected case port' }],
  for_each: [
    { relPath: 'count', type: 'number', detail: 'Processed item count' },
    { relPath: 'results', type: 'array', detail: 'Collected iteration outputs' },
  ],
  aggregate: [
    { relPath: 'value', type: 'number', detail: 'Aggregated result' },
    { relPath: 'count', type: 'number', detail: 'Input item count' },
  ],
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeSegment(segment: string): boolean {
  return !FORBIDDEN_KEYS.has(segment) && isValidKernelSegment(segment);
}

function valueTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function formatScalarPreview(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return 'null';
  if (typeof value === 'string') {
    const trimmed = value.replace(/\s+/g, ' ').trim();
    const quoted = JSON.stringify(trimmed);
    return quoted.length > MAX_PREVIEW_CHARS ? `${quoted.slice(0, MAX_PREVIEW_CHARS - 2)}…"` : quoted;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.length} ${value.length === 1 ? 'item' : 'items'}]`;
  return undefined;
}

function humanizeIdentifier(raw: string): string {
  const cleaned = raw.replace(/[._-]+/g, ' ').trim();
  if (!cleaned) return raw;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function stepLabelOf(node: StudioNode, isTrigger = false): string {
  if (typeof node.title === 'string' && node.title.trim()) return node.title.trim();
  if (typeof node.name === 'string' && node.name.trim()) return node.name.trim();
  if (isTrigger) return 'Trigger';
  if (typeof node.tool === 'string' && node.tool.trim()) return humanizeIdentifier(node.tool);
  return humanizeIdentifier(node.type);
}

function readNestedValue(root: unknown, relPath: string): unknown {
  if (!relPath) return root;
  let current: unknown = root;
  for (const part of relPath.split('.')) {
    if (!part || FORBIDDEN_KEYS.has(part) || !isPlainRecord(current) || !Object.hasOwn(current, part)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

function normalizeToolKey(toolName: string): string {
  return toolName.trim().toLowerCase().replace(/\./g, '_');
}

function extractBodySpec(node: StudioNode): { nodes: StudioNode[]; edges: StudioEdge[]; sequential: boolean } | null {
  if (node.type !== 'for_each' || node.body === undefined || node.body === null) return null;
  if (Array.isArray(node.body)) {
    const nodes = node.body.filter((entry): entry is StudioNode => isPlainRecord(entry) && typeof entry.id === 'string' && typeof entry.type === 'string');
    return nodes.length > 0 ? { nodes, edges: [], sequential: true } : null;
  }
  if (isPlainRecord(node.body) && Array.isArray(node.body.nodes)) {
    const nodes = node.body.nodes.filter((entry): entry is StudioNode => isPlainRecord(entry) && typeof entry.id === 'string' && typeof entry.type === 'string');
    const edges = Array.isArray(node.body.edges)
      ? node.body.edges.filter(
          (edge): edge is StudioEdge =>
            isPlainRecord(edge) &&
            typeof edge.from === 'string' &&
            typeof edge.port === 'string' &&
            typeof edge.to === 'string',
        )
      : [];
    return nodes.length > 0 ? { nodes, edges, sequential: edges.length === 0 } : null;
  }
  return null;
}

function buildScopeIndex(flow: StudioFlow): {
  scopes: Map<string, ScopeGraph>;
  nodeInfo: Map<string, ScopedNodeInfo>;
  nodeById: Map<string, StudioNode>;
} {
  const scopes = new Map<string, ScopeGraph>();
  const nodeInfo = new Map<string, ScopedNodeInfo>();
  const nodeById = new Map<string, StudioNode>();
  nodeById.set(flow.trigger.id, flow.trigger);

  const registerScope = (
    id: string,
    nodes: readonly StudioNode[],
    edges: readonly StudioEdge[],
    sequential: boolean,
    parentLoopIds: readonly string[],
    ownerLoopId?: string,
    parentScopeId?: string,
    depth = 0,
  ) => {
    if (depth > 8) return;
    scopes.set(id, { id, ownerLoopId, parentScopeId, nodes, edges, sequential });
    for (const node of nodes) {
      nodeById.set(node.id, node);
      if (!nodeInfo.has(node.id)) {
        nodeInfo.set(node.id, { node, scopeId: id, parentLoopIds });
      }
      const body = extractBodySpec(node);
      if (body) {
        registerScope(
          `loop:${node.id}`,
          body.nodes,
          body.edges,
          body.sequential,
          [...parentLoopIds, node.id],
          node.id,
          id,
          depth + 1,
        );
      }
    }
  };

  registerScope('root', flow.nodes, flow.edges, false, []);
  return { scopes, nodeInfo, nodeById };
}

function collectEdgeLoopAncestors(flow: StudioFlow, targetNodeId: string): string[] {
  if (targetNodeId === flow.trigger.id) return [];
  const forEachNodes = flow.nodes.filter(node => node.type === 'for_each');
  if (forEachNodes.length === 0) return [];

  const outgoing = new Map<string, StudioEdge[]>();
  const incoming = new Map<string, StudioEdge[]>();
  for (const edge of flow.edges) {
    const outList = outgoing.get(edge.from) ?? [];
    outList.push(edge);
    outgoing.set(edge.from, outList);
    const inList = incoming.get(edge.to) ?? [];
    inList.push(edge);
    incoming.set(edge.to, inList);
  }

  const distToTarget = new Map<string, number>([[targetNodeId, 0]]);
  const revQueue = [targetNodeId];
  while (revQueue.length > 0) {
    const current = revQueue.shift()!;
    const dist = distToTarget.get(current)!;
    for (const edge of incoming.get(current) ?? []) {
      if (!distToTarget.has(edge.from)) {
        distToTarget.set(edge.from, dist + 1);
        revQueue.push(edge.from);
      }
    }
  }

  const enclosing: Array<{ id: string; distance: number }> = [];
  for (const loop of forEachNodes) {
    if (loop.id === targetNodeId) continue;
    const itemTargets = (outgoing.get(loop.id) ?? [])
      .filter(edge => edge.port === 'item' || edge.port === 'body')
      .map(edge => edge.to);
    if (itemTargets.length === 0) continue;

    const fromBody = new Set<string>();
    const queue = [...itemTargets];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (fromBody.has(current)) continue;
      fromBody.add(current);
      for (const edge of outgoing.get(current) ?? []) {
        if (!fromBody.has(edge.to)) queue.push(edge.to);
      }
    }
    if (!fromBody.has(targetNodeId)) continue;

    const reachableWithoutBody = new Set<string>();
    const bypassQueue = [flow.trigger.id];
    while (bypassQueue.length > 0) {
      const current = bypassQueue.shift()!;
      if (reachableWithoutBody.has(current)) continue;
      reachableWithoutBody.add(current);
      for (const edge of outgoing.get(current) ?? []) {
        if (edge.from === loop.id && (edge.port === 'item' || edge.port === 'body')) continue;
        if (!reachableWithoutBody.has(edge.to)) bypassQueue.push(edge.to);
      }
    }
    if (!reachableWithoutBody.has(targetNodeId)) {
      enclosing.push({ id: loop.id, distance: distToTarget.get(loop.id) ?? Number.MAX_SAFE_INTEGER });
    }
  }

  enclosing.sort((a, b) => b.distance - a.distance);
  return enclosing.map(entry => entry.id);
}

function collectUpstreamScopeData(
  flow: StudioFlow,
  nodeId: string,
): {
  upstreamSteps: StudioNode[];
  enclosingLoops: StudioNode[];
  nodeById: Map<string, StudioNode>;
} {
  const { scopes, nodeInfo, nodeById } = buildScopeIndex(flow);
  if (nodeId === flow.trigger.id) {
    return { upstreamSteps: [], enclosingLoops: [], nodeById };
  }

  const info = nodeInfo.get(nodeId);
  const inlineLoopIds = info ? [...info.parentLoopIds] : [];
  const topAnchorId = inlineLoopIds.length > 0 ? inlineLoopIds[0]! : nodeId;
  const edgeLoopIds = collectEdgeLoopAncestors(flow, topAnchorId);
  const enclosingLoopIds = [...new Set([...edgeLoopIds, ...inlineLoopIds])];
  const enclosingLoopSet = new Set(enclosingLoopIds);

  const visited = new Set<string>([nodeId]);
  const upstreamIdsInOrder: string[] = [];

  const walkScopeBackward = (scopeId: string, startId: string) => {
    const scope = scopes.get(scopeId);
    if (!scope) return;
    if (scope.sequential && scope.edges.length === 0) {
      const idx = scope.nodes.findIndex(entry => entry.id === startId);
      for (let i = idx - 1; i >= 0; i -= 1) {
        const prev = scope.nodes[i]!;
        if (!visited.has(prev.id)) {
          visited.add(prev.id);
          upstreamIdsInOrder.push(prev.id);
        }
      }
      return;
    }

    const incoming = new Map<string, string[]>();
    for (const edge of scope.edges) {
      const list = incoming.get(edge.to) ?? [];
      list.push(edge.from);
      incoming.set(edge.to, list);
    }

    const queue = [startId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const predId of incoming.get(current) ?? []) {
        if (visited.has(predId)) continue;
        visited.add(predId);
        if (predId !== flow.trigger.id) {
          upstreamIdsInOrder.push(predId);
        }
        queue.push(predId);
      }
    }
  };

  if (info) {
    walkScopeBackward(info.scopeId, nodeId);
    let currentScope = scopes.get(info.scopeId);
    while (currentScope?.parentScopeId && currentScope.ownerLoopId) {
      visited.add(currentScope.ownerLoopId);
      walkScopeBackward(currentScope.parentScopeId, currentScope.ownerLoopId);
      currentScope = scopes.get(currentScope.parentScopeId);
    }
  }

  const upstreamSteps: StudioNode[] = [];
  for (const id of upstreamIdsInOrder) {
    if (enclosingLoopSet.has(id)) continue;
    const candidate = nodeById.get(id);
    if (candidate) upstreamSteps.push(candidate);
  }

  const enclosingLoops = enclosingLoopIds
    .map(id => nodeById.get(id))
    .filter((node): node is StudioNode => node !== undefined && node.type === 'for_each');

  return { upstreamSteps, enclosingLoops, nodeById };
}

const WEBHOOK_ENVELOPE_MARKER_KEYS = new Set([
  'payload',
  'provider',
  'eventType',
  'deliveryId',
  'shopDomain',
  'apiVersion',
  'triggeredAt',
  'receivedAt',
  'verified',
]);

const BASE_WEBHOOK_ENVELOPE_ROOT_KEYS = [
  'provider',
  'eventType',
  'receivedAt',
  'verified',
  'payload',
] as const;

const SHOPIFY_WEBHOOK_ENVELOPE_ROOT_KEYS = [
  'shopDomain',
  'apiVersion',
  'triggeredAt',
] as const;

function allowedWebhookEnvelopeRootKeys(
  providerId: string,
  supportsDeliveryId: boolean,
): Set<string> {
  const keys = new Set<string>(BASE_WEBHOOK_ENVELOPE_ROOT_KEYS);
  if (supportsDeliveryId) keys.add('deliveryId');
  if (providerId === 'shopify') {
    for (const key of SHOPIFY_WEBHOOK_ENVELOPE_ROOT_KEYS) keys.add(key);
  }
  return keys;
}

function normalizedTriggerProvider(trigger: StudioNode): string {
  return typeof trigger.provider === 'string' ? trigger.provider.trim().toLowerCase() : '';
}

function triggerEventMarkers(trigger: StudioNode): string[] {
  const markers: string[] = [];
  for (const field of ['eventType', 'eventName', 'topic', 'event']) {
    const val = trigger[field];
    if (typeof val === 'string' && val.trim()) markers.push(val.trim().toLowerCase());
  }
  if (Array.isArray(trigger.eventTypes)) {
    for (const entry of trigger.eventTypes) {
      if (typeof entry === 'string' && entry.trim()) markers.push(entry.trim().toLowerCase());
    }
  }
  return markers;
}

function isShopifyCustomerTrigger(trigger: StudioNode): boolean {
  const provider = normalizedTriggerProvider(trigger);
  if (provider && provider !== 'shopify') return false;
  const markers = triggerEventMarkers(trigger);
  return markers.some(marker => marker.startsWith('customers/') || marker.startsWith('customer.') || marker.startsWith('customer_'));
}

function isShopifyProductTrigger(trigger: StudioNode): boolean {
  const provider = normalizedTriggerProvider(trigger);
  if (provider && provider !== 'shopify') return false;
  const markers = triggerEventMarkers(trigger);
  return markers.some(
    marker =>
      marker.startsWith('products/') ||
      marker.startsWith('product.') ||
      marker.startsWith('inventory_levels/') ||
      marker.startsWith('inventory.'),
  );
}

function isShopifyOrderTrigger(trigger: StudioNode): boolean {
  const provider = normalizedTriggerProvider(trigger);
  if (provider && provider !== 'shopify') return false;
  const markers = triggerEventMarkers(trigger);
  if (markers.some(marker => marker.startsWith('orders/') || marker.startsWith('order.') || marker.startsWith('order_'))) {
    return true;
  }
  if (provider === 'shopify') {
    if (markers.length === 0) return true;
    return !isShopifyCustomerTrigger(trigger) && !isShopifyProductTrigger(trigger);
  }
  return false;
}

function extractLoopExpressionRef(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const braceMatch = trimmed.match(/^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}$/);
    if (braceMatch) return braceMatch[1]!;
    if (/^(trigger|steps|vars|loop)\b/.test(trimmed)) return trimmed;
    return null;
  }
  if (isPlainRecord(raw) && typeof raw.$expr === 'string') {
    return raw.$expr.trim();
  }
  return null;
}

function resolveLoopSampleItems(
  flow: StudioFlow,
  enclosingLoops: readonly StudioNode[],
): { items: unknown[]; fromPinData: boolean; exprRef: string | null } {
  let outerSampleItem: unknown = undefined;
  let lastItems: unknown[] = [];
  let lastFromPin = false;
  let lastExprRef: string | null = null;

  for (const loopNode of enclosingLoops) {
    const rawItems = loopNode.items ?? loopNode.collection ?? loopNode.input;
    lastExprRef = extractLoopExpressionRef(rawItems);
    if (Array.isArray(rawItems)) {
      lastItems = rawItems;
      lastFromPin = false;
      outerSampleItem = rawItems[0];
      continue;
    }

    let resolved: unknown = undefined;
    let fromPin = false;
    if (lastExprRef) {
      if (lastExprRef === 'trigger') {
        resolved = flow.pinData?.[flow.trigger.id];
        fromPin = resolved !== undefined;
      } else if (lastExprRef.startsWith('trigger.')) {
        const pinned = flow.pinData?.[flow.trigger.id];
        if (pinned !== undefined) {
          resolved = readNestedValue(pinned, lastExprRef.slice('trigger.'.length));
          fromPin = resolved !== undefined;
        }
      } else if (lastExprRef.startsWith('steps.')) {
        const parts = lastExprRef.split('.');
        const stepId = parts[1];
        if (stepId && parts[2] === 'output') {
          const pinned = flow.pinData?.[stepId];
          if (pinned !== undefined) {
            const rel = parts.slice(3).join('.');
            resolved = rel ? readNestedValue(pinned, rel) : pinned;
            fromPin = resolved !== undefined;
          }
        }
      } else if (lastExprRef === 'loop.item') {
        resolved = outerSampleItem;
        fromPin = lastFromPin;
      } else if (lastExprRef.startsWith('loop.item.') && outerSampleItem !== undefined) {
        resolved = readNestedValue(outerSampleItem, lastExprRef.slice('loop.item.'.length));
        fromPin = lastFromPin;
      }
    }

    if (Array.isArray(resolved)) {
      lastItems = resolved;
      lastFromPin = fromPin;
      outerSampleItem = resolved[0];
    } else {
      lastItems = [];
      lastFromPin = false;
      outerSampleItem = undefined;
    }
  }

  return { items: lastItems, fromPinData: lastFromPin, exprRef: lastExprRef };
}

function collectDeclaredVars(node: StudioNode): Array<{ key: string; value?: unknown }> {
  if (node.type !== 'set_var' && node.type !== 'set_vars' && node.type !== 'vars') return [];
  const entries: Array<{ key: string; value?: unknown }> = [];
  for (const field of ['key', 'name', 'var', 'variable']) {
    const raw = node[field];
    if (typeof raw === 'string' && isSafeSegment(raw.trim())) {
      entries.push({ key: raw.trim(), value: node.value });
    }
  }
  for (const mapField of ['vars', 'values', 'variables']) {
    const rawMap = node[mapField];
    if (isPlainRecord(rawMap)) {
      for (const [key, val] of Object.entries(rawMap)) {
        if (isSafeSegment(key)) entries.push({ key, value: val });
      }
    }
  }
  if (Array.isArray(node.assignments)) {
    for (const item of node.assignments) {
      if (!isPlainRecord(item)) continue;
      const key = typeof item.key === 'string' ? item.key : typeof item.name === 'string' ? item.name : '';
      if (key && isSafeSegment(key.trim())) entries.push({ key: key.trim(), value: item.value });
    }
  }
  return entries;
}

export function collectExpressionSuggestions(
  flow: StudioFlow,
  nodeId: string,
  options?: CollectExpressionOptions,
): ExpressionSuggestion[] {
  const byPath = new Map<string, ExpressionSuggestion>();

  const add = (suggestion: ExpressionSuggestion) => {
    if (suggestion.path === 'items' || suggestion.path.startsWith('items[') || suggestion.path.includes('items[]')) {
      return;
    }
    const existing = byPath.get(suggestion.path);
    if (!existing) {
      byPath.set(suggestion.path, suggestion);
      return;
    }
    if (!existing.fromPinData && suggestion.fromPinData) {
      byPath.set(suggestion.path, suggestion);
      return;
    }
    if (!existing.detail && suggestion.detail) {
      byPath.set(suggestion.path, { ...existing, detail: suggestion.detail });
    }
  };

  const walkObjectValue = (
    value: unknown,
    prefix: string,
    meta: { source: ExpressionSuggestionSource; sourceLabel: string; fromPinData: boolean; stepId?: string },
    depth = 0,
  ) => {
    if (!isPlainRecord(value) || depth >= MAX_WALK_DEPTH) return;
    for (const [key, child] of Object.entries(value)) {
      if (!isSafeSegment(key)) continue;
      const fullPath = `${prefix}.${key}`;
      const preview = formatScalarPreview(child);
      add({
        path: fullPath,
        insertText: fullPath,
        source: meta.source,
        sourceLabel: meta.sourceLabel,
        type: valueTypeOf(child),
        ...(preview !== undefined ? { preview } : {}),
        ...(meta.fromPinData ? { fromPinData: true } : {}),
        ...(meta.stepId ? { stepId: meta.stepId } : {}),
      });
      if (isPlainRecord(child)) {
        walkObjectValue(child, fullPath, meta, depth + 1);
      }
    }
  };

  const walkJsonSchema = (
    schema: unknown,
    prefix: string,
    meta: { source: ExpressionSuggestionSource; sourceLabel: string; sampleRoot?: unknown; fromPinData?: boolean; stepId?: string },
    relPrefix = '',
    depth = 0,
  ) => {
    if (!isPlainRecord(schema) || depth >= MAX_WALK_DEPTH) return;
    const props = schema.properties;
    if (!isPlainRecord(props)) return;
    for (const [key, child] of Object.entries(props)) {
      if (!isSafeSegment(key) || !isPlainRecord(child)) continue;
      const fullPath = `${prefix}.${key}`;
      const rel = relPrefix ? `${relPrefix}.${key}` : key;
      const sample = meta.sampleRoot !== undefined ? readNestedValue(meta.sampleRoot, rel) : undefined;
      const preview = formatScalarPreview(sample);
      const fieldType = resolveSchemaType(child);
      const detail = typeof child.description === 'string' && child.description.trim() ? child.description.trim() : undefined;
      add({
        path: fullPath,
        insertText: fullPath,
        source: meta.source,
        sourceLabel: meta.sourceLabel,
        type: fieldType,
        ...(preview !== undefined ? { preview } : {}),
        ...(detail ? { detail } : {}),
        ...(sample !== undefined && meta.fromPinData ? { fromPinData: true } : {}),
        ...(meta.stepId ? { stepId: meta.stepId } : {}),
      });
      walkJsonSchema(child, fullPath, meta, rel, depth + 1);
    }
  };

  const addFieldSpecs = (
    specs: readonly FieldSpec[],
    prefix: string,
    meta: { source: ExpressionSuggestionSource; sourceLabel: string; sampleRoot?: unknown; fromPinData?: boolean; stepId?: string },
  ) => {
    for (const spec of specs) {
      const fullPath = `${prefix}.${spec.relPath}`;
      const sample = meta.sampleRoot !== undefined ? readNestedValue(meta.sampleRoot, spec.relPath) : undefined;
      const preview = formatScalarPreview(sample);
      add({
        path: fullPath,
        insertText: fullPath,
        source: meta.source,
        sourceLabel: meta.sourceLabel,
        type: spec.type,
        ...(preview !== undefined ? { preview } : {}),
        ...(spec.detail ? { detail: spec.detail } : {}),
        ...(sample !== undefined && meta.fromPinData ? { fromPinData: true } : {}),
        ...(meta.stepId ? { stepId: meta.stepId } : {}),
      });
    }
  };

  const triggerLabel = stepLabelOf(flow.trigger, true);
  const hasPinnedTrigger = Boolean(flow.pinData && Object.hasOwn(flow.pinData, flow.trigger.id));
  const rawPinnedTrigger = hasPinnedTrigger ? flow.pinData![flow.trigger.id] : undefined;
  const providerId = normalizedTriggerProvider(flow.trigger);
  const isExplicitWebhookProvider = flow.trigger.type === 'webhook' && providerId.length > 0;
  const providerMeta = isExplicitWebhookProvider ? getWebhookProvider(providerId) : undefined;
  const webhookSourceLabel = providerMeta ? `${providerMeta.name} webhook` : triggerLabel;

  let pinnedTrigger = rawPinnedTrigger;
  let pinnedWebhookPayload: unknown = undefined;

  if (isExplicitWebhookProvider) {
    const supportsDeliveryId = !providerMeta || providerMeta.supportsDeliveryId;
    const allowedRootKeys = allowedWebhookEnvelopeRootKeys(providerId, supportsDeliveryId);
    if (isPlainRecord(rawPinnedTrigger)) {
      const hasEnvelopeMarker = Object.keys(rawPinnedTrigger).some(key => WEBHOOK_ENVELOPE_MARKER_KEYS.has(key));
      if (hasEnvelopeMarker) {
        const sanitizedEnvelope: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(rawPinnedTrigger)) {
          if (allowedRootKeys.has(key)) sanitizedEnvelope[key] = val;
        }
        pinnedTrigger = sanitizedEnvelope;
        pinnedWebhookPayload = readNestedValue(sanitizedEnvelope, 'payload');
        if (hasPinnedTrigger) {
          walkObjectValue(sanitizedEnvelope, 'trigger', {
            source: 'trigger',
            sourceLabel: webhookSourceLabel,
            fromPinData: true,
          });
        }
      } else {
        pinnedTrigger = undefined;
        pinnedWebhookPayload = rawPinnedTrigger;
        if (hasPinnedTrigger) {
          walkObjectValue(rawPinnedTrigger, 'trigger.payload', {
            source: 'trigger',
            sourceLabel: webhookSourceLabel,
            fromPinData: true,
          });
        }
      }
    }
  } else if (hasPinnedTrigger) {
    walkObjectValue(pinnedTrigger, 'trigger', {
      source: 'trigger',
      sourceLabel: triggerLabel,
      fromPinData: true,
    });
  }

  if (flow.trigger.type === 'webhook') {
    if (isExplicitWebhookProvider) {
      const supportsDeliveryId = !providerMeta || providerMeta.supportsDeliveryId;
      addFieldSpecs(
        [
          { relPath: 'provider', type: 'string', detail: 'Webhook provider' },
          { relPath: 'eventType', type: 'string', detail: 'Webhook event type' },
          ...(supportsDeliveryId ? [{ relPath: 'deliveryId', type: 'string', detail: 'Delivery ID' }] : []),
          ...(providerId === 'shopify'
            ? [{ relPath: 'shopDomain', type: 'string', detail: 'Shopify shop domain' }]
            : []),
          { relPath: 'receivedAt', type: 'string', detail: 'Receipt timestamp' },
          { relPath: 'verified', type: 'boolean', detail: 'Signature verified' },
          { relPath: 'payload', type: 'object', detail: 'Provider payload' },
        ],
        'trigger',
        { source: 'trigger', sourceLabel: webhookSourceLabel, sampleRoot: pinnedTrigger, fromPinData: hasPinnedTrigger },
      );

      if (providerId === 'stripe') {
        addFieldSpecs(STRIPE_WEBHOOK_FIELDS, 'trigger.payload', {
          source: 'trigger',
          sourceLabel: webhookSourceLabel,
          sampleRoot: pinnedWebhookPayload,
          fromPinData: hasPinnedTrigger,
        });
      } else if (providerId === 'shopify') {
        if (isShopifyCustomerTrigger(flow.trigger)) {
          addFieldSpecs(SHOPIFY_CUSTOMER_FIELDS, 'trigger.payload', {
            source: 'trigger',
            sourceLabel: webhookSourceLabel,
            sampleRoot: pinnedWebhookPayload,
            fromPinData: hasPinnedTrigger,
          });
        } else if (isShopifyProductTrigger(flow.trigger)) {
          addFieldSpecs(SHOPIFY_PRODUCT_FIELDS, 'trigger.payload', {
            source: 'trigger',
            sourceLabel: webhookSourceLabel,
            sampleRoot: pinnedWebhookPayload,
            fromPinData: hasPinnedTrigger,
          });
        } else {
          addFieldSpecs(SHOPIFY_ORDER_FIELDS, 'trigger.payload', {
            source: 'trigger',
            sourceLabel: webhookSourceLabel,
            sampleRoot: pinnedWebhookPayload,
            fromPinData: hasPinnedTrigger,
          });
        }
      } else if (providerMeta) {
        walkObjectValue(providerMeta.samplePayload, 'trigger.payload', {
          source: 'trigger',
          sourceLabel: webhookSourceLabel,
          fromPinData: false,
        });
      }
    } else {
      addFieldSpecs(
        [
          { relPath: 'body', type: 'object', detail: 'Webhook request body' },
          { relPath: 'headers', type: 'object', detail: 'Webhook headers' },
          { relPath: 'query', type: 'object', detail: 'Query parameters' },
          { relPath: 'eventType', type: 'string', detail: 'Event type' },
          { relPath: 'receivedAt', type: 'string', detail: 'Receipt timestamp' },
        ],
        'trigger',
        { source: 'trigger', sourceLabel: triggerLabel, sampleRoot: pinnedTrigger, fromPinData: hasPinnedTrigger },
      );
    }
  } else if (flow.trigger.type === 'schedule') {
    addFieldSpecs(
      [
        { relPath: 'scheduledAt', type: 'string', detail: 'RFC3339 scheduled run timestamp' },
        { relPath: 'executionId', type: 'string', detail: 'Unique scheduled execution ID' },
        { relPath: 'event_id', type: 'string', detail: 'Scheduled event identifier' },
        { relPath: 'scheduleId', type: 'string', detail: 'Schedule identifier' },
        { relPath: 'flowId', type: 'string', detail: 'Flow identifier' },
        { relPath: 'type', type: 'string', detail: 'Trigger type ("schedule")' },
      ],
      'trigger',
      { source: 'trigger', sourceLabel: triggerLabel, sampleRoot: pinnedTrigger, fromPinData: hasPinnedTrigger },
    );
  } else if (flow.trigger.type === 'manual') {
    addFieldSpecs(
      [
        { relPath: 'actor', type: 'string', detail: 'Person who started the run' },
        { relPath: 'triggered_at', type: 'string', detail: 'Start timestamp' },
        { relPath: 'input', type: 'object', detail: 'Manual trigger input' },
      ],
      'trigger',
      { source: 'trigger', sourceLabel: triggerLabel, sampleRoot: pinnedTrigger, fromPinData: hasPinnedTrigger },
    );
  } else if (flow.trigger.type === 'form') {
    addFieldSpecs(
      [
        { relPath: 'submissionId', type: 'string', detail: 'Form submission ID' },
        { relPath: 'submittedAt', type: 'string', detail: 'Submission timestamp' },
        { relPath: 'fields', type: 'object', detail: 'Submitted form fields' },
      ],
      'trigger',
      { source: 'trigger', sourceLabel: triggerLabel, sampleRoot: pinnedTrigger, fromPinData: hasPinnedTrigger },
    );
    if (Array.isArray(flow.trigger.fields)) {
      for (const rawField of flow.trigger.fields) {
        if (!isPlainRecord(rawField) || typeof rawField.name !== 'string' || !isSafeSegment(rawField.name)) continue;
        const rel = `fields.${rawField.name}`;
        const sample = pinnedTrigger !== undefined ? readNestedValue(pinnedTrigger, rel) : undefined;
        const preview = formatScalarPreview(sample);
        add({
          path: `trigger.${rel}`,
          insertText: `trigger.${rel}`,
          source: 'trigger',
          sourceLabel: triggerLabel,
          type: typeof rawField.type === 'string' ? rawField.type : 'string',
          ...(typeof rawField.label === 'string' ? { detail: rawField.label } : {}),
          ...(preview !== undefined ? { preview } : {}),
          ...(sample !== undefined && hasPinnedTrigger ? { fromPinData: true } : {}),
        });
      }
    }
    if (isPlainRecord(flow.trigger.inputSchema)) {
      walkJsonSchema(flow.trigger.inputSchema, 'trigger.fields', {
        source: 'trigger',
        sourceLabel: triggerLabel,
        sampleRoot: pinnedTrigger !== undefined ? readNestedValue(pinnedTrigger, 'fields') : undefined,
        fromPinData: hasPinnedTrigger,
      });
    }
  } else if (flow.trigger.type === 'chat') {
    addFieldSpecs(
      [
        { relPath: 'messageId', type: 'string', detail: 'Chat message ID' },
        { relPath: 'sessionId', type: 'string', detail: 'Chat session ID' },
        { relPath: 'message', type: 'string', detail: 'User message text' },
        { relPath: 'metadata', type: 'object', detail: 'Session metadata' },
      ],
      'trigger',
      { source: 'trigger', sourceLabel: triggerLabel, sampleRoot: pinnedTrigger, fromPinData: hasPinnedTrigger },
    );
  } else if (flow.trigger.type === 'email') {
    addFieldSpecs(
      [
        { relPath: 'from', type: 'string', detail: 'Sender address' },
        { relPath: 'to', type: 'string', detail: 'Recipient address' },
        { relPath: 'subject', type: 'string', detail: 'Email subject' },
        { relPath: 'text', type: 'string', detail: 'Plain-text body' },
        { relPath: 'attachments', type: 'array', detail: 'Email attachments' },
      ],
      'trigger',
      { source: 'trigger', sourceLabel: triggerLabel, sampleRoot: pinnedTrigger, fromPinData: hasPinnedTrigger },
    );
  } else if (flow.trigger.type === 'poll') {
    addFieldSpecs(
      [
        { relPath: 'id', type: 'string', detail: 'Polled item ID' },
        { relPath: 'cursor', type: 'string', detail: 'Poll cursor' },
      ],
      'trigger',
      { source: 'trigger', sourceLabel: triggerLabel, sampleRoot: pinnedTrigger, fromPinData: hasPinnedTrigger },
    );
    if (typeof flow.trigger.dedupeKeyPath === 'string' && flow.trigger.dedupeKeyPath.split('.').every(isSafeSegment)) {
      const rel = flow.trigger.dedupeKeyPath;
      const sample = pinnedTrigger !== undefined ? readNestedValue(pinnedTrigger, rel) : undefined;
      const preview = formatScalarPreview(sample);
      add({
        path: `trigger.${rel}`,
        insertText: `trigger.${rel}`,
        source: 'trigger',
        sourceLabel: triggerLabel,
        type: 'string',
        detail: 'Deduplication key',
        ...(preview !== undefined ? { preview } : {}),
        ...(sample !== undefined && hasPinnedTrigger ? { fromPinData: true } : {}),
      });
    }
  } else if (flow.trigger.type === 'connections_event') {
    addFieldSpecs(
      [
        { relPath: 'event_id', type: 'string', detail: 'Event identifier' },
        { relPath: 'occurred_at', type: 'string', detail: 'Event timestamp' },
        { relPath: 'person_id', type: 'string', detail: 'Person identifier' },
        { relPath: 'properties', type: 'object', detail: 'Event properties' },
      ],
      'trigger',
      { source: 'trigger', sourceLabel: triggerLabel, sampleRoot: pinnedTrigger, fromPinData: hasPinnedTrigger },
    );
    for (const manifest of options?.manifests ?? []) {
      for (const trig of manifest.triggers ?? []) {
        if (trig.eventName === flow.trigger.eventName && isPlainRecord(trig.propertiesSchema)) {
          walkJsonSchema(trig.propertiesSchema, 'trigger.properties', {
            source: 'trigger',
            sourceLabel: triggerLabel,
            sampleRoot: pinnedTrigger !== undefined ? readNestedValue(pinnedTrigger, 'properties') : trig.samplePayload,
            fromPinData: hasPinnedTrigger,
          });
        }
      }
    }
    const pinnedProps = pinnedTrigger !== undefined ? readNestedValue(pinnedTrigger, 'properties') : undefined;
    if (isShopifyOrderTrigger(flow.trigger)) {
      addFieldSpecs(SHOPIFY_ORDER_FIELDS, 'trigger.properties', {
        source: 'trigger',
        sourceLabel: triggerLabel,
        sampleRoot: pinnedProps,
        fromPinData: hasPinnedTrigger,
      });
    } else if (isShopifyCustomerTrigger(flow.trigger)) {
      addFieldSpecs(SHOPIFY_CUSTOMER_FIELDS, 'trigger.properties', {
        source: 'trigger',
        sourceLabel: triggerLabel,
        sampleRoot: pinnedProps,
        fromPinData: hasPinnedTrigger,
      });
    } else if (isShopifyProductTrigger(flow.trigger)) {
      addFieldSpecs(SHOPIFY_PRODUCT_FIELDS, 'trigger.properties', {
        source: 'trigger',
        sourceLabel: triggerLabel,
        sampleRoot: pinnedProps,
        fromPinData: hasPinnedTrigger,
      });
    }
  }

  const { upstreamSteps, enclosingLoops, nodeById } = collectUpstreamScopeData(flow, nodeId);

  if (isPlainRecord(flow.vars)) {
    for (const [key, value] of Object.entries(flow.vars)) {
      if (!isSafeSegment(key)) continue;
      const preview = formatScalarPreview(value);
      add({
        path: `vars.${key}`,
        insertText: `vars.${key}`,
        source: 'var',
        sourceLabel: 'Flow variable',
        type: valueTypeOf(value),
        ...(preview !== undefined ? { preview } : {}),
      });
    }
  }

  for (const step of upstreamSteps) {
    if (!isSafeSegment(step.id)) continue;
    const stepLabel = stepLabelOf(step);
    const prefix = `steps.${step.id}.output`;
    const hasPin = Boolean(flow.pinData && Object.hasOwn(flow.pinData, step.id));
    const pinnedOutput = hasPin ? flow.pinData![step.id] : undefined;

    for (const declared of collectDeclaredVars(step)) {
      const preview = formatScalarPreview(declared.value);
      add({
        path: `vars.${declared.key}`,
        insertText: `vars.${declared.key}`,
        source: 'var',
        sourceLabel: stepLabel,
        type: declared.value !== undefined ? valueTypeOf(declared.value) : 'unknown',
        ...(preview !== undefined ? { preview } : {}),
        stepId: step.id,
      });
    }

    add({
      path: prefix,
      insertText: prefix,
      source: 'step',
      sourceLabel: stepLabel,
      type: pinnedOutput !== undefined ? valueTypeOf(pinnedOutput) : 'object',
      ...(hasPin ? { fromPinData: true } : {}),
      stepId: step.id,
    });

    if (hasPin) {
      walkObjectValue(pinnedOutput, prefix, {
        source: 'step',
        sourceLabel: stepLabel,
        fromPinData: true,
        stepId: step.id,
      });
    }

    if (typeof step.tool === 'string' && step.tool.trim()) {
      const liveTool = options?.connectTools?.find(tool => tool.name === step.tool);
      const catalogTool = getTop25ToolByName(step.tool);
      const toolOutputSchema =
        liveTool && isPlainRecord(liveTool.outputSchema)
          ? liveTool.outputSchema
          : catalogTool && isPlainRecord(catalogTool.outputSchema)
            ? catalogTool.outputSchema
            : undefined;
      if (toolOutputSchema) {
        walkJsonSchema(toolOutputSchema, prefix, {
          source: 'step',
          sourceLabel: stepLabel,
          sampleRoot: pinnedOutput,
          fromPinData: hasPin,
          stepId: step.id,
        });
      }
    }

    const nodeSpecs = KNOWN_NODE_OUTPUT_FIELDS[step.type];
    if (nodeSpecs) {
      addFieldSpecs(nodeSpecs, prefix, {
        source: 'step',
        sourceLabel: stepLabel,
        sampleRoot: pinnedOutput,
        fromPinData: hasPin,
        stepId: step.id,
      });
    }

    if (step.type === 'transform' && isPlainRecord(step.output)) {
      for (const [key, val] of Object.entries(step.output)) {
        if (!isSafeSegment(key)) continue;
        const fullPath = `${prefix}.${key}`;
        add({
          path: fullPath,
          insertText: fullPath,
          source: 'step',
          sourceLabel: stepLabel,
          type: isPlainRecord(val) && typeof val.$expr === 'string' ? 'expr' : valueTypeOf(val),
          stepId: step.id,
        });
      }
    }

    if (step.type === 'llm' || step.type === 'agent' || step.type === 'agent_loop' || step.type === 'code') {
      const nestedLlm = isPlainRecord(step.llm) ? step.llm : undefined;
      const outSchema = step.outputSchema ?? nestedLlm?.responseSchema ?? nestedLlm?.outputSchema;
      if (isPlainRecord(outSchema)) {
        walkJsonSchema(outSchema, prefix, {
          source: 'step',
          sourceLabel: stepLabel,
          sampleRoot: pinnedOutput,
          fromPinData: hasPin,
          stepId: step.id,
        });
      }
    }
  }

  if (enclosingLoops.length > 0) {
    const innermost = enclosingLoops[enclosingLoops.length - 1]!;
    const loopLabel = stepLabelOf(innermost);
    const { items, fromPinData, exprRef } = resolveLoopSampleItems(flow, enclosingLoops);
    const firstItem = items[0];

    add({
      path: 'loop.item',
      insertText: 'loop.item',
      source: 'loop',
      sourceLabel: loopLabel,
      type: firstItem !== undefined ? valueTypeOf(firstItem) : 'object',
      detail: 'Current loop item',
      ...(fromPinData ? { fromPinData: true } : {}),
    });
    add({
      path: 'loop.index',
      insertText: 'loop.index',
      source: 'loop',
      sourceLabel: loopLabel,
      type: 'number',
      detail: 'Zero-based loop index',
    });

    for (const sample of items.slice(0, 5)) {
      if (isPlainRecord(sample)) {
        walkObjectValue(sample, 'loop.item', {
          source: 'loop',
          sourceLabel: loopLabel,
          fromPinData,
        });
      }
    }

    if (items.length === 0) {
      const arrayItemSchema = findArrayItemSchemaForExpr(exprRef, nodeById, options?.connectTools);
      if (arrayItemSchema) {
        walkJsonSchema(arrayItemSchema, 'loop.item', {
          source: 'loop',
          sourceLabel: loopLabel,
          fromPinData: false,
        });
      } else if (exprRef && /line_items$/i.test(exprRef)) {
        addFieldSpecs(SHOPIFY_LINE_ITEM_FIELDS, 'loop.item', {
          source: 'loop',
          sourceLabel: loopLabel,
          fromPinData: false,
        });
      }
    }
  }

  for (const fn of KERNEL_EXPR_FUNCTIONS) {
    const call = `${fn}()`;
    add({
      path: call,
      insertText: call,
      source: 'fn',
      sourceLabel: 'Function',
      type: 'fn',
      detail: FUNCTION_SIGNATURES[fn] ?? call,
    });
  }

  const sourceOrder: Readonly<Record<ExpressionSuggestionSource, number>> = {
    trigger: 0,
    step: 1,
    var: 2,
    loop: 3,
    fn: 4,
  };

  return [...byPath.values()].sort((a, b) => {
    const sourceDiff = sourceOrder[a.source] - sourceOrder[b.source];
    if (sourceDiff !== 0) return sourceDiff;
    const pinDiff = Number(Boolean(b.fromPinData)) - Number(Boolean(a.fromPinData));
    if (pinDiff !== 0) return pinDiff;
    return a.path.localeCompare(b.path);
  });
}

export function findActiveExpressionToken(
  text: string,
  cursorPos: number,
  mode: ExpressionInputMode,
  options?: { readonly manual?: boolean; readonly manualAnchor?: number | null },
): ExpressionTokenRange | null {
  if (mode === 'literal') return null;
  const cursor = Math.max(0, Math.min(cursorPos, text.length));

  if (mode === 'template') {
    const beforeCursor = text.slice(0, cursor);
    const braceStart = beforeCursor.lastIndexOf('{{');
    const closeBeforeCursor = braceStart !== -1 ? beforeCursor.indexOf('}}', braceStart + 2) : -1;
    if (braceStart !== -1 && closeBeforeCursor === -1) {
      let start = cursor;
      while (start > braceStart + 2 && TOKEN_CHAR_RE.test(text[start - 1]!)) {
        start -= 1;
      }
      let end = cursor;
      if (start < cursor) {
        while (end < text.length && TOKEN_CHAR_RE.test(text[end]!)) {
          end += 1;
        }
      }

      const nextOpen = text.indexOf('{{', end);
      const nextClose = text.indexOf('}}', end);
      const hasClosingBraces = nextClose !== -1 && (nextOpen === -1 || nextClose < nextOpen);

      return {
        start,
        end,
        query: text.slice(start, cursor),
        insideBraces: true,
        hasClosingBraces,
        braceStart,
      };
    }

    if (options?.manualAnchor !== undefined && options.manualAnchor !== null) {
      const anchor = Math.max(0, Math.min(options.manualAnchor, text.length));
      if (cursor >= anchor) {
        const query = text.slice(anchor, cursor);
        if (query === '' || /^[A-Za-z0-9_.-]+$/.test(query)) {
          return {
            start: anchor,
            end: cursor,
            query,
            insideBraces: false,
            hasClosingBraces: false,
          };
        }
      }
    }

    if (options?.manual) {
      return {
        start: cursor,
        end: cursor,
        query: '',
        insideBraces: false,
        hasClosingBraces: false,
      };
    }

    return null;
  }

  let start = cursor;
  while (start > 0 && TOKEN_CHAR_RE.test(text[start - 1]!)) {
    start -= 1;
  }
  let end = cursor;
  if (start < cursor) {
    while (end < text.length && TOKEN_CHAR_RE.test(text[end]!)) {
      end += 1;
    }
  }

  return {
    start,
    end,
    query: text.slice(start, cursor),
    insideBraces: false,
    hasClosingBraces: false,
  };
}

export function shouldAutoOpenExpressionToken(
  token: ExpressionTokenRange | null,
  mode: ExpressionInputMode,
  suggestions: readonly ExpressionSuggestion[],
): boolean {
  if (!token || mode === 'literal') return false;
  if (mode === 'template') return token.insideBraces;
  const q = token.query.trim().toLowerCase();
  if (!q) return false;
  if (
    q.startsWith('trigger.') ||
    q.startsWith('steps.') ||
    q.startsWith('vars.') ||
    q.startsWith('loop.')
  ) {
    return true;
  }
  if (q.length >= 2 && EXPR_ROOT_PREFIXES.some(root => root.startsWith(q))) {
    return true;
  }
  if (q.length >= 2 && suggestions.some(item => item.source === 'fn' && item.path.toLowerCase().startsWith(q))) {
    return true;
  }
  return false;
}

function fuzzyScore(haystack: string, needle: string): number | null {
  let hi = 0;
  let gaps = 0;
  let lastMatch = -1;
  for (let ni = 0; ni < needle.length; ni += 1) {
    const ch = needle[ni]!;
    const found = haystack.indexOf(ch, hi);
    if (found === -1) return null;
    if (lastMatch !== -1 && found > lastMatch + 1) {
      gaps += found - lastMatch - 1;
    }
    lastMatch = found;
    hi = found + 1;
  }
  return gaps;
}

export function filterExpressionSuggestions(
  suggestions: readonly ExpressionSuggestion[],
  query: string,
): ExpressionSuggestion[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...suggestions];

  const scored: Array<{
    item: ExpressionSuggestion;
    tier: number;
    penalty: number;
    index: number;
  }> = [];

  for (let index = 0; index < suggestions.length; index += 1) {
    const item = suggestions[index]!;
    const pathLower = item.path.toLowerCase();
    const labelLower = item.sourceLabel.toLowerCase();
    const segments = pathLower.replace(/\(\)$/, '').split('.');

    if (pathLower === needle) {
      scored.push({ item, tier: 0, penalty: 0, index });
    } else if (pathLower.startsWith(needle)) {
      scored.push({ item, tier: 1, penalty: pathLower.length - needle.length, index });
    } else if (segments.some(segment => segment.startsWith(needle))) {
      scored.push({ item, tier: 2, penalty: pathLower.length, index });
    } else if (pathLower.includes(needle)) {
      scored.push({ item, tier: 3, penalty: pathLower.indexOf(needle), index });
    } else if (labelLower.includes(needle)) {
      scored.push({ item, tier: 4, penalty: labelLower.indexOf(needle), index });
    } else {
      const gaps = fuzzyScore(pathLower, needle);
      if (gaps !== null) {
        scored.push({ item, tier: 5, penalty: gaps, index });
      }
    }
  }

  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    const pinDiff = Number(Boolean(b.item.fromPinData)) - Number(Boolean(a.item.fromPinData));
    if (pinDiff !== 0) return pinDiff;
    if (a.penalty !== b.penalty) return a.penalty - b.penalty;
    if (a.item.path.length !== b.item.path.length) return a.item.path.length - b.item.path.length;
    return a.index - b.index;
  });

  return scored.map(entry => entry.item);
}

export function applyExpressionSuggestion(
  text: string,
  tokenRange: ExpressionTokenRange,
  suggestion: ExpressionSuggestion,
  mode: ExpressionInputMode,
): { value: string; cursor: number } {
  const start = Math.max(0, Math.min(tokenRange.start, text.length));
  const end = Math.max(start, Math.min(tokenRange.end, text.length));
  const insert = suggestion.insertText;
  const isFnCall = suggestion.source === 'fn' && insert.endsWith('()');

  if (mode === 'template' && tokenRange.insideBraces) {
    const before = text.slice(0, start);
    const after = text.slice(end);
    const needsLeadingSpace =
      tokenRange.braceStart !== undefined &&
      start === tokenRange.braceStart + 2 &&
      !before.endsWith(' ');
    const leading = needsLeadingSpace ? ' ' : '';

    if (tokenRange.hasClosingBraces) {
      const value = `${before}${leading}${insert}${after}`;
      const insertedEnd = before.length + leading.length + insert.length;
      if (isFnCall) return { value, cursor: insertedEnd - 1 };
      const closeMatch = after.match(/^(\s*\}\})/);
      return {
        value,
        cursor: closeMatch ? insertedEnd + closeMatch[1]!.length : insertedEnd,
      };
    }

    const closing = ' }}';
    const value = `${before}${leading}${insert}${closing}${after}`;
    const insertedEnd = before.length + leading.length + insert.length;
    return {
      value,
      cursor: isFnCall ? insertedEnd - 1 : insertedEnd + closing.length,
    };
  }

  if (mode === 'template' && !tokenRange.insideBraces) {
    const before = text.slice(0, start);
    const after = text.slice(end);
    const wrapped = `{{ ${insert} }}`;
    const value = `${before}${wrapped}${after}`;
    const insertedEnd = before.length + 3 + insert.length;
    return {
      value,
      cursor: isFnCall ? insertedEnd - 1 : before.length + wrapped.length,
    };
  }

  const before = text.slice(0, start);
  const after = text.slice(end);
  const value = `${before}${insert}${after}`;
  const insertedEnd = before.length + insert.length;
  return {
    value,
    cursor: isFnCall ? insertedEnd - 1 : insertedEnd,
  };
}

function appendJsProperty(base: string, key: string, optional: boolean): string {
  const isIdent = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key);
  if (optional) {
    return isIdent ? `${base}?.${key}` : `${base}?.[${JSON.stringify(key)}]`;
  }
  return isIdent ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

function safeJsPropertyChain(base: string, relPath: string, rootOptional = false): string {
  const parts = relPath.split('.').filter(Boolean);
  let out = base;
  for (let index = 0; index < parts.length; index += 1) {
    out = appendJsProperty(out, parts[index]!, rootOptional || index > 0);
  }
  return out;
}

export function collectBindableCodeInputSources(
  suggestions: readonly ExpressionSuggestion[],
): BindableCodeInputSource[] {
  const seen = new Set<string>();
  const sources: BindableCodeInputSource[] = [];
  const push = (entry: BindableCodeInputSource) => {
    if (seen.has(entry.expr)) return;
    seen.add(entry.expr);
    sources.push(entry);
  };

  push({ expr: 'trigger', label: 'Trigger payload (trigger)', source: 'trigger' });
  for (const item of suggestions) {
    if (item.source === 'step' && item.stepId && item.path === `steps.${item.stepId}.output`) {
      push({
        expr: item.path,
        label: `${item.sourceLabel} (${item.path})`,
        source: 'step',
      });
    } else if (item.source === 'loop' && item.path === 'loop.item') {
      push({
        expr: 'loop.item',
        label: `${item.sourceLabel} (loop.item)`,
        source: 'loop',
      });
    }
  }
  return sources;
}

/**
 * Generates JavaScript quick-insert chips rooted exclusively at `input` (the only
 * data binding exposed in the Code node sandbox alongside `console`).
 * Never emits undefined global identifiers like `steps.*`, `trigger.*`, `vars.*`, or `loop.*`.
 */
export function buildCodeContextChips(
  suggestions: readonly ExpressionSuggestion[],
  previewInput?: unknown,
  inputExpr?: string,
): CodeContextChip[] {
  const chips: CodeContextChip[] = [];
  const seen = new Set<string>();
  const normalizedBinding = typeof inputExpr === 'string' ? inputExpr.trim() : '';
  const rootNullable = !isPlainRecord(previewInput);

  const push = (chip: CodeContextChip) => {
    if (seen.has(chip.insertText)) return;
    seen.add(chip.insertText);
    chips.push(chip);
  };

  const walkPreview = (value: unknown, prefix: string, depth = 0) => {
    if (!isPlainRecord(value) || depth >= 4 || chips.length >= 24) return;
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const insertText = appendJsProperty(prefix, key, depth > 0);
      const preview = formatScalarPreview(child);
      push({
        id: `preview:${insertText}`,
        label: insertText,
        insertText,
        source: 'input',
        ...(preview !== undefined ? { preview } : {}),
        detail: `From bound input (${valueTypeOf(child)})`,
      });
      if (isPlainRecord(child)) {
        walkPreview(child, insertText, depth + 1);
      }
    }
  };

  if (isPlainRecord(previewInput)) {
    walkPreview(previewInput, 'input');
  }

  if (normalizedBinding) {
    for (const suggestion of suggestions) {
      if (suggestion.source === 'fn') continue;
      if (suggestion.path === normalizedBinding) {
        push({
          id: `ctx:${suggestion.path}`,
          label: 'input',
          insertText: 'input',
          source: 'input',
          ...(suggestion.preview !== undefined ? { preview: suggestion.preview } : {}),
          detail: rootNullable
            ? `${suggestion.sourceLabel} · bound to ${suggestion.path} (unpinned — preview input is null)`
            : `${suggestion.sourceLabel} · bound to ${suggestion.path}`,
        });
        continue;
      }
      if (!suggestion.path.startsWith(`${normalizedBinding}.`)) continue;
      const rel = suggestion.path.slice(normalizedBinding.length + 1);
      if (!rel) continue;
      const insertText = safeJsPropertyChain('input', rel, rootNullable);
      push({
        id: `ctx:${suggestion.path}`,
        label: insertText,
        insertText,
        source: 'input',
        ...(suggestion.preview !== undefined ? { preview: suggestion.preview } : {}),
        detail: `${suggestion.sourceLabel} · ${suggestion.path}`,
      });
    }
  }

  if (chips.length === 0 && (previewInput !== undefined || normalizedBinding)) {
    push({
      id: 'input:root',
      label: 'input',
      insertText: 'input',
      source: 'input',
      detail: normalizedBinding ? `Bound to ${normalizedBinding}` : 'Code node input',
    });
  }

  return chips;
}

export function collectJumpableSteps(flow: StudioFlow): JumpableStep[] {
  const steps: JumpableStep[] = [
    {
      id: flow.trigger.id,
      selectableId: flow.trigger.id,
      title: stepLabelOf(flow.trigger, true),
      type: flow.trigger.type,
      ...(typeof flow.trigger.provider === 'string' && flow.trigger.provider.trim()
        ? { toolName: flow.trigger.provider.trim() }
        : typeof flow.trigger.eventName === 'string' && flow.trigger.eventName.trim()
          ? { toolName: flow.trigger.eventName.trim() }
          : {}),
      isTrigger: true,
    },
  ];

  const seen = new Set<string>([flow.trigger.id]);

  const walk = (
    nodes: readonly StudioNode[],
    topSelectableId: string | null,
    parentLoop: { id: string; title: string } | undefined,
    depth: number,
  ) => {
    if (depth > 8) return;
    for (const node of nodes) {
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      const selectableId = topSelectableId ?? node.id;
      const title = stepLabelOf(node);
      steps.push({
        id: node.id,
        selectableId,
        title,
        type: node.type,
        ...(typeof node.tool === 'string' && node.tool.trim() ? { toolName: node.tool.trim() } : {}),
        ...(parentLoop ? { parentLoopId: parentLoop.id, parentLoopTitle: parentLoop.title } : {}),
        isTrigger: false,
      });

      const body = extractBodySpec(node);
      if (body) {
        walk(body.nodes, selectableId, { id: node.id, title }, depth + 1);
      }

      if (isPlainRecord(node.definition) && Array.isArray(node.definition.nodes)) {
        const subNodes = node.definition.nodes.filter(
          (entry): entry is StudioNode => isPlainRecord(entry) && typeof entry.id === 'string' && typeof entry.type === 'string',
        );
        walk(subNodes, selectableId, parentLoop, depth + 1);
      }
    }
  };

  walk(flow.nodes, null, undefined, 0);
  return steps;
}

export function filterJumpableSteps(steps: readonly JumpableStep[], query: string): JumpableStep[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...steps];

  const scored: Array<{ step: JumpableStep; rank: number; index: number }> = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    const fields = [
      step.title.toLowerCase(),
      step.id.toLowerCase(),
      step.type.toLowerCase(),
      (step.toolName ?? '').toLowerCase(),
      (step.parentLoopTitle ?? '').toLowerCase(),
    ];

    let bestRank = Number.POSITIVE_INFINITY;
    for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
      const value = fields[fieldIndex]!;
      if (!value) continue;
      if (value === needle) {
        bestRank = Math.min(bestRank, fieldIndex);
      } else if (value.startsWith(needle)) {
        bestRank = Math.min(bestRank, 10 + fieldIndex);
      } else if (value.includes(needle)) {
        bestRank = Math.min(bestRank, 20 + fieldIndex);
      }
    }

    if (Number.isFinite(bestRank)) {
      scored.push({ step, rank: bestRank, index });
    }
  }

  scored.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index));
  return scored.map(entry => entry.step);
}
