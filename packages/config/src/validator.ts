import { z } from 'zod';
import { scanRawSecrets } from './secret-scanner.js';
import { canonicalizeJson } from './canonical-json.js';
import { validateFilterAst } from './filter.js';

export interface FlowValidationFinding { readonly rule: string; readonly severity: 'error' | 'warning'; readonly path: string; readonly message: string }
export interface FlowValidationResult { readonly ok: boolean; readonly findings: readonly FlowValidationFinding[] }
export interface FlowValidatorPort { validateFlow(definition: unknown): FlowValidationResult }
const id = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);
const slug = z.string().regex(/^[a-z][a-z0-9-]{1,62}$/);
const triggerTypes = ['connections_event', 'webhook', 'schedule', 'manual', 'subflow', 'mcp_tool'] as const;
const nodeTypes = ['branch', 'switch', 'connect_tool', 'query', 'refresh_entity', 'approval', 'wait', 'hold_until', 'transform', 'http_request', 'for_each', 'parallel', 'merge', 'subflow', 'code', 'agent', 'cli', 'respond_to_webhook', 'stop_and_error', 'noop', 'split_out', 'aggregate', 'sort', 'limit', 'dedupe', 'compare_datasets'] as const;
const record = z.record(z.unknown());
export const flowDefinitionSchema = z.object({
  schema: z.literal('archway.flows.definition.v1'), slug, title: z.string().min(1).max(160),
  description: z.string().max(1000).optional(), tenant: z.object({ connectProfileSlug: z.string().regex(/^[a-z][a-z0-9_-]{1,62}$/), consentPolicy: z.object({ cancelOnWithdrawal: z.boolean().optional() }).strict().optional() }).strict(),
  errorFlowSlug: slug.optional(),
  trigger: z.object({ id, type: z.enum(triggerTypes), eventName: z.string().regex(/^[a-z][a-z0-9_]{0,127}$/).optional(), cron: z.string().min(5).max(128).optional(), timezone: z.string().min(1).max(64).optional() }).passthrough(),
  nodes: z.array(z.object({ id, type: z.enum(nodeTypes) }).passthrough()).min(1).max(200),
  edges: z.array(z.object({ from: id, port: z.string().min(1).max(64), to: id }).strict()).max(400),
  pinData: record.optional(), ui: record.optional(),
}).strict();
export type FlowDefinition = z.infer<typeof flowDefinitionSchema>;

function expressionPaths(source: string): string[][] {
  if (source.length > 2048 || !source.trim()) throw new Error('Empty or oversized expression');
  const tokens: string[] = [];
  let pos = 0;
  const token = /\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|([A-Za-z_][A-Za-z0-9_]*)|(===|!==|==|!=|<=|>=|&&|\|\||[.,()+\-*/%!<>]))/y;
  while (pos < source.length) {
    if (!source.slice(pos).trim()) break;
    token.lastIndex = pos; const m = token.exec(source);
    if (!m) throw new Error('Invalid expression token');
    tokens.push(m[1] ?? m[2] ?? m[3] ?? m[4] ?? ''); pos = token.lastIndex;
    if (tokens.length > 1024) throw new Error('Expression too complex');
  }
  let i = 0; let nesting = 0; const paths: string[][] = [];
  const current = (): string | undefined => tokens[i];
  const accept = (t: string): boolean => { if (current() === t) { i++; return true; } return false; };
  const isLiteralToken = (t: string): boolean => /^(?:\d|'|")/.test(t) || ['true', 'false', 'null'].includes(t);
  const primary = (): void => {
    if (++nesting > 64) throw new Error('Expression too deep');
    try {
      if (accept('!') || accept('-') || accept('+')) { primary(); return; }
      if (accept('(')) { expr(0); if (!accept(')')) throw new Error('Missing closing parenthesis'); return; }
      const t = current();
      if (!t) throw new Error('Missing operand');
      i++;
      if (isLiteralToken(t)) return;
      if (!/^[A-Za-z_]/.test(t)) throw new Error('Invalid operand');
      if (accept('(')) {
        if (!['concat', 'coalesce', 'lower', 'upper', 'length', 'string', 'number', 'contains', 'startsWith', 'endsWith'].includes(t)) throw new Error('Unknown function');
        if (!accept(')')) { do { expr(0); } while (accept(',')); if (!accept(')')) throw new Error('Missing closing parenthesis'); }
        return;
      }
      const path = [t];
      while (accept('.')) { const part = current(); if (!part || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(part)) throw new Error('Invalid path'); path.push(part); i++; }
      if (path.some(p => ['__proto__', 'prototype', 'constructor'].includes(p))) throw new Error('Forbidden path');
      paths.push(path);
    } finally {
      nesting--;
    }
  };
  const precedence: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3, '===': 3, '!==': 3, '<': 4, '<=': 4, '>': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 };
  const expr = (min: number): void => {
    primary();
    while (current() !== undefined) { const op = current() ?? ''; const p = precedence[op]; if (p === undefined || p < min) break; i++; expr(p + 1); }
  };
  expr(0); if (i !== tokens.length) throw new Error('Unexpected expression token'); return paths;
}

const MAX_SUBFLOW_DEPTH = 4;
const MAX_INLINE_CODE_BYTES = 512 * 1024;
const trimAsciiWs = (s: string): string => s.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');

function validTransformSpec(spec: unknown): boolean {
  if (spec === 'Identity') return true;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return false;
  const entries = Object.entries(spec as Record<string, unknown>);
  if (entries.length !== 1) return false;
  const [variant, body] = entries[0]!;
  if (variant === 'Constant') return true;
  if (variant === 'Wrap') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    const keys = Object.keys(body as Record<string, unknown>);
    return keys.length === 1 && typeof (body as Record<string, unknown>).key === 'string' && ((body as Record<string, unknown>).key as string).length > 0;
  }
  if (variant === 'IntArithmetic') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    const obj = body as Record<string, unknown>;
    return Object.keys(obj).length === 2
      && (obj.op === 'Add' || obj.op === 'Sub' || obj.op === 'Mul')
      && typeof obj.operand === 'number'
      && Number.isSafeInteger(obj.operand);
  }
  return false;
}

export class PureTsFlowValidator implements FlowValidatorPort {
  validateFlow(definition: unknown, depth = 0): FlowValidationResult {
    const findings: FlowValidationFinding[] = [];
    const add = (rule: string, path: string, message: string, severity: 'error' | 'warning' = 'error'): void => { findings.push({ rule, severity, path, message }); };
    try { canonicalizeJson(definition); } catch (e) { add('R10_NO_RAW_SECRETS', '$', e instanceof Error ? e.message : 'Invalid JSON'); return { ok: false, findings }; }
    for (const f of scanRawSecrets(definition)) add('R10_NO_RAW_SECRETS', f.path, f.message);
    if (findings.length) return { ok: false, findings };
    const parsed = flowDefinitionSchema.safeParse(definition);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) add('R01_GRAPH_IDS_AND_PORTS', '$.' + issue.path.join('.'), issue.message);
      return { ok: false, findings };
    }
    const original = parsed.data;
    const expandedNodes = [...original.nodes];
    const expandedEdges = [...original.edges];
    const nodeSchema = z.object({ id, type: z.enum(nodeTypes) }).passthrough();
    const edgeSchema = z.object({ from: id, port: z.string().min(1).max(64), to: id }).strict();
    const expandBody = (node: typeof original.nodes[number], path: string): void => {
      if (node.type !== 'for_each' || node.body === undefined) return;
      let children: unknown[]; let rawEdges: unknown[]; let entry: unknown;
      if (Array.isArray(node.body)) {
        children = node.body; rawEdges = []; entry = (children[0] as { id?: unknown } | undefined)?.id;
        for (let i = 1; i < children.length; i++) rawEdges.push({ from: (children[i - 1] as { id?: unknown })?.id, port: 'out', to: (children[i] as { id?: unknown })?.id });
      } else if (node.body && typeof node.body === 'object' && Array.isArray((node.body as Record<string, unknown>).nodes) && Array.isArray((node.body as Record<string, unknown>).edges)) {
        const body = node.body as { nodes: unknown[]; edges: unknown[]; entry?: unknown };
        children = body.nodes; rawEdges = body.edges; entry = body.entry;
      } else { add('R01_GRAPH_IDS_AND_PORTS', path, 'Invalid inline loop body'); return; }
      const childrenParsed = children.map((child, i) => {
        const parsedChild = nodeSchema.safeParse(child);
        if (!parsedChild.success) { add('R01_GRAPH_IDS_AND_PORTS', `${path}.nodes.${i}`, 'Invalid inline node'); return null; }
        return parsedChild.data;
      });
      if (children.length && (typeof entry !== 'string' || !childrenParsed.some(child => child?.id === entry))) add('R01_GRAPH_IDS_AND_PORTS', path, 'Invalid inline entry');
      else if (typeof entry === 'string') expandedEdges.push({ from: node.id, port: 'body', to: entry });
      for (const [i, edge] of rawEdges.entries()) {
        const parsedEdge = edgeSchema.safeParse(edge);
        if (!parsedEdge.success) add('R01_GRAPH_IDS_AND_PORTS', `${path}.edges.${i}`, 'Invalid inline edge');
        else if (!childrenParsed.some(child => child?.id === parsedEdge.data.from) || !childrenParsed.some(child => child?.id === parsedEdge.data.to)) add('R01_GRAPH_IDS_AND_PORTS', `${path}.edges.${i}`, 'Edge endpoint outside inline body');
        else expandedEdges.push(parsedEdge.data);
      }
      for (const [i, child] of childrenParsed.entries()) if (child) { expandedNodes.push(child); expandBody(child, `${path}.nodes.${i}.body`); }
    };
    for (const [i, node] of original.nodes.entries()) expandBody(node, `$.nodes.${i}.body`);
    const flow = { ...original, nodes: expandedNodes, edges: expandedEdges };
    const nodes = new Map(flow.nodes.map(n => [n.id, n]));
    const ids = new Set<string>([flow.trigger.id]);
    if (['__proto__', 'constructor', 'prototype'].includes(flow.trigger.id)) add('R01_GRAPH_IDS_AND_PORTS', '$.trigger.id', 'Reserved ID');
    flow.nodes.forEach((n, i) => { if (ids.has(n.id)) add('R01_GRAPH_IDS_AND_PORTS', `$.nodes.${i}.id`, 'Duplicate ID'); if (['__proto__', 'constructor', 'prototype'].includes(n.id)) add('R01_GRAPH_IDS_AND_PORTS', `$.nodes.${i}.id`, 'Reserved ID'); ids.add(n.id); });
    const outgoing = new Map<string, string[]>(); const incoming = new Map<string, string[]>();
    for (const [i, edge] of flow.edges.entries()) {
      if (!ids.has(edge.from) || !nodes.has(edge.to)) { add('R01_GRAPH_IDS_AND_PORTS', `$.edges.${i}`, 'Edge endpoint does not exist'); continue; }
      const source = nodes.get(edge.from);
      let ports: string[] = ['out'];
      if (source?.type === 'branch') ports = ['true', 'false'];
      else if (source?.type === 'approval') ports = ['approved', 'rejected', 'expired'];
      else if (source?.type === 'hold_until') ports = ['matched', 'timeout'];
      else if (source?.type === 'for_each') ports = ['body', 'item', 'after_loop', 'out'];
      else if (source?.type === 'parallel') ports = ['out', ...Object.keys(source).filter(k => k === 'branches').flatMap(() => Array.isArray(source.branches) ? source.branches.filter((v): v is string => typeof v === 'string') : [])];
      else if (source?.type === 'switch') ports = ['default', ...(Array.isArray(source.cases) ? source.cases.flatMap(c => typeof c === 'string' ? [c] : typeof c === 'object' && c !== null && 'port' in c && typeof c.port === 'string' ? [c.port] : []) : [])];
      if (source && typeof source.onError === 'object' && source.onError !== null && (source.onError as Record<string, unknown>).strategy === 'route') ports = [...ports, 'error'];
      if (!ports.includes(edge.port)) add('R01_GRAPH_IDS_AND_PORTS', `$.edges.${i}.port`, 'Invalid source port');
      outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]); incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge.from]);
    }
    const descendants = (start: string): Set<string> => {
      const seen = new Set<string>(); const pending = [...(outgoing.get(start) ?? [])];
      while (pending.length) { const next = pending.pop(); if (next === undefined || seen.has(next)) continue; seen.add(next); pending.push(...(outgoing.get(next) ?? [])); }
      return seen;
    };
    const reachable = descendants(flow.trigger.id);
    for (const n of flow.nodes) if (!reachable.has(n.id)) add('R02_ACYCLIC_AND_REACHABLE', '$.nodes', `Node ${n.id} is unreachable`);
    for (const nodeId of ids) if (descendants(nodeId).has(nodeId)) { add('R02_ACYCLIC_AND_REACHABLE', '$.edges', 'Graph contains a cycle'); break; }
    const ancestors = (nodeId: string): Set<string> => {
      const found = new Set<string>(); const pending = [...(incoming.get(nodeId) ?? [])];
      while (pending.length) { const next = pending.pop(); if (next === undefined || found.has(next)) continue; found.add(next); pending.push(...(incoming.get(next) ?? [])); }
      found.delete(nodeId); return found;
    };
    const inspect = (value: unknown, path: string, nodeId: string | undefined, inLoop: boolean): void => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { value.forEach((v, i) => inspect(v, `${path}.${i}`, nodeId, inLoop)); return; }
      const obj = value as Record<string, unknown>;
      if ('$expr' in obj) {
        try {
          if (Object.keys(obj).length !== 1 || typeof obj.$expr !== 'string') throw new Error('Invalid expression object');
          for (const p of expressionPaths(obj.$expr)) {
            if (p[0] === 'trigger' || p[0] === 'vars') continue;
            if (p[0] === 'loop' && inLoop && p[1] === 'item') continue;
            if (p[0] === 'steps' && nodeId && p[1] && ancestors(nodeId).has(p[1])) continue;
            throw new Error('Expression references an unavailable value');
          }
        } catch (err) { add('R03_EXPR_SYNTAX_AND_REFS', path, err instanceof Error ? err.message : 'Invalid expression'); }
      }
      for (const [key, child] of Object.entries(obj)) if (key !== '$expr') inspect(child, `${path}.${key}`, nodeId, inLoop);
    };
    inspect(flow.trigger, '$.trigger', undefined, false);
    if (flow.trigger.filter !== undefined && !validateFilterAst(flow.trigger.filter)) add('R04_FILTER_AST', '$.trigger.filter', 'Invalid filter');
    for (const [i, n] of flow.nodes.entries()) {
      const path = `$.nodes.${i}`;
      const inLoop = flow.nodes.filter(loop => loop.type === 'for_each').some(loop => {
        const bodyTargets = flow.edges.filter(e => e.from === loop.id && (e.port === 'body' || e.port === 'item')).map(e => e.to);
        if (!bodyTargets.some(target => target === n.id || descendants(target).has(n.id))) return false;
        const seen = new Set<string>(); const pending = [flow.trigger.id];
        while (pending.length) {
          const current = pending.pop(); if (!current || seen.has(current)) continue; seen.add(current);
          for (const e of flow.edges) if (e.from === current && !(e.from === loop.id && (e.port === 'body' || e.port === 'item'))) pending.push(e.to);
        }
        return !seen.has(n.id);
      });
      if (n.type === 'for_each' && n.body !== undefined) { const { body: _body, ...rest } = n; inspect(rest, path, n.id, inLoop); }
      else if (n.type === 'subflow' && n.definition !== undefined) {
        const { definition: childDef, ...rest } = n;
        inspect(rest, path, n.id, inLoop);
        if (depth >= MAX_SUBFLOW_DEPTH) {
          add('SUBFLOW_DEPTH', `${path}.definition`, 'Embedded subflow nesting limit exceeded');
        } else {
          const childResult = this.validateFlow(childDef, depth + 1);
          for (const f of childResult.findings) {
            const suffix = f.path.startsWith('$.') ? f.path.slice(2) : f.path === '$' ? '' : f.path;
            add(f.rule, suffix ? `${path}.definition.${suffix}` : `${path}.definition`, f.message, f.severity);
          }
        }
      }
      else inspect(n, path, n.id, inLoop);
      for (const key of ['condition', 'filter']) if (n[key] !== undefined && !(key === 'condition' && n[key] !== null && typeof n[key] === 'object' && '$expr' in n[key]) && !validateFilterAst(n[key])) add('R04_FILTER_AST', `${path}.${key}`, 'Invalid filter');
      if (n.sideEffects === 'non_idempotent' && !(typeof n.idempotencyKey === 'string' && n.idempotencyKey.trim()) && !(n.idempotencyKey && typeof n.idempotencyKey === 'object' && '$expr' in n.idempotencyKey && typeof n.idempotencyKey.$expr === 'string' && n.idempotencyKey.$expr.trim())) add('R05_NON_IDEMPOTENT_KEY', path, 'Non-idempotent node requires idempotencyKey');
      if ((n.type === 'query' || n.type === 'refresh_entity') && ((n.sideEffects !== undefined && n.sideEffects !== 'none') || typeof n.tool !== 'string' || !n.tool.trim() || typeof n.schemaHash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(n.schemaHash) || ['args', 'params', 'query', 'input'].filter(key => n[key] !== undefined).length > 1)) add('R06_CONNECT_TOOL_SCHEMA_PIN', path, 'Read-only tool requires a tool name, schema pin, and at most one argument source');
      if (n.type === 'connect_tool' && (typeof n.schemaHash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(n.schemaHash) || !n.args || typeof n.args !== 'object' || Array.isArray(n.args))) add('R06_CONNECT_TOOL_SCHEMA_PIN', path, 'Connect tool requires a schema pin and object arguments');
      if (n.type === 'code') {
        const hasCode = n.code !== undefined;
        const hasWasm = n.wasmBase64 !== undefined;
        const hasTransform = n.transformSpec !== undefined;
        const sourceCount = Number(hasCode) + Number(hasWasm) + Number(hasTransform);
        if (sourceCount !== 1) add('INVALID_CODE', path, 'Code node must specify exactly one of code, wasmBase64, or transformSpec');
        if (hasCode && (typeof n.code !== 'string' || !trimAsciiWs(n.code) || new TextEncoder().encode(n.code).byteLength > MAX_INLINE_CODE_BYTES)) {
          add('INVALID_CODE', `${path}.code`, 'Inline code must be a non-empty string within the 512 KiB limit');
        }
        if (hasWasm && (typeof n.wasmBase64 !== 'string' || !trimAsciiWs(n.wasmBase64))) {
          add('INVALID_CODE', `${path}.wasmBase64`, 'wasmBase64 must be a non-empty string');
        }
        if (hasTransform && !validTransformSpec(n.transformSpec)) {
          add('INVALID_CODE', `${path}.transformSpec`, 'Unsupported transformSpec for code node');
        }
        if (n.language !== undefined) {
          const validLang = hasCode
            ? typeof n.language === 'string' && ['javascript', 'js', 'typescript', 'ts'].includes(n.language)
            : n.language === 'wasm';
          if (!validLang) add('INVALID_CODE', `${path}.language`, 'Unsupported language for code node source');
        }
      }
      if (n.type === 'parallel') {
        const branches = outgoing.get(n.id) ?? [];
        const validMerge = [...descendants(n.id)].some(d => {
          const m = nodes.get(d);
          const strategy = m?.strategy ?? m?.mergeStrategy ?? m?.mode;
          return m?.type === 'merge' && ['wait_all_reachable', 'first_completed', 'n_of', 'join_by_key'].includes(String(strategy)) && branches.every(branch => branch === d || descendants(branch).has(d));
        });
        if (branches.length < 2 || !validMerge) add('R07_PARALLEL_MERGE', path, 'Every parallel branch must reach the same valid merge');
      }
      if (n.type === 'agent' && (!Array.isArray(n.allowedTools) || n.allowedTools.length === 0 || n.allowedTools.some(t => typeof t !== 'string' || !t.trim()) || typeof n.maxSteps !== 'number' || !Number.isFinite(n.maxSteps) || n.maxSteps <= 0 || typeof (n.timeoutMs ?? n.timeout) !== 'number' || !Number.isFinite(n.timeoutMs ?? n.timeout) || Number(n.timeoutMs ?? n.timeout) <= 0 || !n.outputSchema || typeof n.outputSchema !== 'object' || Array.isArray(n.outputSchema))) add('R08_AGENT_BOUNDS', path, 'Agent requires tool, step, timeout and output bounds');
      if (n.type === 'cli' && (typeof n.runnerQueue !== 'string' || !/^flows-runner-[a-z0-9-]+$/.test(n.runnerQueue) || n.risk !== 'high')) add('R09_CLI_ISOLATION', path, 'CLI requires an isolated runner and high risk');
    }
    for (const start of flow.nodes.filter(n => n.type === 'wait' || n.type === 'hold_until')) {
      const pending = [...(outgoing.get(start.id) ?? [])]; const seen = new Set<string>();
      while (pending.length) {
        const id = pending.pop(); if (id === undefined || seen.has(id)) continue; seen.add(id);
        const n = nodes.get(id); if (!n) continue;
        if (n.type === 'connect_tool' || n.type === 'http_request' || n.type === 'query' || n.type === 'refresh_entity') continue;
        if ((n.type === 'branch' || n.type === 'switch') && JSON.stringify(n).includes('trigger.')) add('R11_WAIT_STALE_TRIGGER', '$.nodes', `Node ${id} reads trigger data after ${start.id} without a refresh`, 'warning');
        pending.push(...(outgoing.get(id) ?? []));
      }
    }
    return { ok: !findings.some(f => f.severity === 'error'), findings };
  }
}
export function validateFlowDefinition(definition: unknown): FlowValidationResult { return new PureTsFlowValidator().validateFlow(definition); }
