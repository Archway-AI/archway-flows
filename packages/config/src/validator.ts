import { z } from 'zod';
import { scanRawSecrets } from './secret-scanner.js';
import { canonicalizeJson } from './canonical-json.js';
import { validateFilterAst } from './filter.js';
import { parseKernelExpr } from './kernel-expr.js';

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
        if (!['concat', 'coalesce', 'len', 'lower', 'upper', 'str', 'int', 'length', 'string', 'number', 'contains', 'startsWith', 'endsWith'].includes(t)) throw new Error('Unknown function');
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

export interface PureTsValidatorOptions {
  readonly strict?: boolean;
}

function extractParallelBranchName(entry: unknown): string | null {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const rec = entry as Record<string, unknown>;
    if (typeof rec.name === 'string') return rec.name;
    if (typeof rec.port === 'string') return rec.port;
  }
  return null;
}

export class PureTsFlowValidator implements FlowValidatorPort {
  constructor(private readonly options: PureTsValidatorOptions = {}) {}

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
      } else if (
        node.body &&
        typeof node.body === 'object' &&
        Array.isArray((node.body as Record<string, unknown>).nodes) &&
        ((node.body as Record<string, unknown>).edges === undefined ||
          Array.isArray((node.body as Record<string, unknown>).edges))
      ) {
        const body = node.body as { nodes: unknown[]; edges?: unknown[]; entry?: unknown };
        children = body.nodes;
        if (body.edges === undefined) {
          rawEdges = [];
          for (let i = 1; i < children.length; i++) {
            rawEdges.push({
              from: (children[i - 1] as { id?: unknown })?.id,
              port: 'out',
              to: (children[i] as { id?: unknown })?.id,
            });
          }
        } else {
          rawEdges = body.edges;
        }
        entry = body.entry === undefined ? (children[0] as { id?: unknown } | undefined)?.id : body.entry;
      } else { add('R01_GRAPH_IDS_AND_PORTS', path, 'Invalid inline loop body'); return; }
      const childrenParsed = children.map((child, i) => {
        const parsedChild = nodeSchema.safeParse(child);
        if (!parsedChild.success) { add('R01_GRAPH_IDS_AND_PORTS', `${path}.nodes.${i}`, 'Invalid inline node'); return null; }
        return parsedChild.data;
      });
      if (children.length && (typeof entry !== 'string' || !childrenParsed.some(child => child?.id === entry))) add('R01_GRAPH_IDS_AND_PORTS', path, 'Invalid inline entry');
      else if (typeof entry === 'string') expandedEdges.push({ from: node.id, port: 'item', to: entry });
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
    const parallelBranchPortFlags = new Map<string, boolean>();
    for (const edge of flow.edges) {
      const src = nodes.get(edge.from);
      if (src?.type === 'parallel' && !Array.isArray(src.branches) && edge.port.startsWith('branch_') && edge.port.length > 'branch_'.length) {
        parallelBranchPortFlags.set(edge.from, true);
      }
    }
    const outgoing = new Map<string, string[]>(); const incoming = new Map<string, string[]>();
    for (const [i, edge] of flow.edges.entries()) {
      if (!ids.has(edge.from) || !nodes.has(edge.to)) { add('R01_GRAPH_IDS_AND_PORTS', `$.edges.${i}`, 'Edge endpoint does not exist'); continue; }
      const source = nodes.get(edge.from);
      let ports: string[] = ['out'];
      if (source?.type === 'branch') ports = ['true', 'false'];
      else if (source?.type === 'approval') ports = ['approved', 'rejected', 'expired'];
      else if (source?.type === 'hold_until') ports = ['matched', 'timeout'];
      else if (source?.type === 'for_each') ports = this.options.strict ? ['item', 'done', 'after_loop', 'out'] : ['body', 'item', 'done', 'after_loop', 'out'];
      else if (source?.type === 'parallel') {
        if (Array.isArray(source.branches)) {
          ports = source.branches
            .map(extractParallelBranchName)
            .filter((v): v is string => v !== null);
        } else {
          const hasBranchPorts = parallelBranchPortFlags.get(edge.from) === true;
          ports = hasBranchPorts ? [] : ['out'];
          if (edge.port.startsWith('branch_') && edge.port.length > 'branch_'.length) {
            ports = [...ports, edge.port];
          }
        }
      }
      else if (source?.type === 'switch') ports = ['default', ...(Array.isArray(source.cases) ? source.cases.flatMap(c => typeof c === 'string' ? [c] : typeof c === 'object' && c !== null ? (typeof (c as Record<string, unknown>).port === 'string' ? [String((c as Record<string, unknown>).port)] : typeof (c as Record<string, unknown>).name === 'string' ? [String((c as Record<string, unknown>).name)] : []) : []) : [])];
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
    const incomingEdges = new Map<string, Array<{ from: string; port: string }>>();
    for (const edge of flow.edges) {
      if (!ids.has(edge.from) || !nodes.has(edge.to)) continue;
      incomingEdges.set(edge.to, [...(incomingEdges.get(edge.to) ?? []), { from: edge.from, port: edge.port }]);
    }
    const outputAncestorsMap = new Map<string, Set<string>>();
    const outputDominatorsMap = new Map<string, Set<string>>();
    outputAncestorsMap.set(flow.trigger.id, new Set());
    outputDominatorsMap.set(flow.trigger.id, new Set());
    const indeg = new Map<string, number>();
    for (const idKey of ids) indeg.set(idKey, 0);
    for (const edge of flow.edges) {
      if (ids.has(edge.from) && nodes.has(edge.to)) indeg.set(edge.to, (indeg.get(edge.to) ?? 0) + 1);
    }
    const topoQueue = [...ids].filter(k => (indeg.get(k) ?? 0) === 0);
    const topoOrder: string[] = [];
    while (topoQueue.length) {
      const cur = topoQueue.shift()!;
      topoOrder.push(cur);
      for (const nxt of outgoing.get(cur) ?? []) {
        const nextDeg = (indeg.get(nxt) ?? 0) - 1;
        indeg.set(nxt, nextDeg);
        if (nextDeg === 0) topoQueue.push(nxt);
      }
    }
    for (const cur of topoOrder) {
      if (cur === flow.trigger.id) continue;
      const inc = (incomingEdges.get(cur) ?? []).filter(e => e.from === flow.trigger.id || reachable.has(e.from));
      if (inc.length === 0) continue;
      const anc = new Set<string>();
      let dom: Set<string> | null = null;
      for (const edge of inc) {
        const srcAnc = new Set(outputAncestorsMap.get(edge.from) ?? []);
        const srcDom = new Set(outputDominatorsMap.get(edge.from) ?? []);
        if (edge.from !== flow.trigger.id && edge.port !== 'error') {
          srcAnc.add(edge.from);
          srcDom.add(edge.from);
        }
        for (const a of srcAnc) anc.add(a);
        if (dom === null) {
          dom = srcDom;
        } else {
          for (const d of [...dom]) {
            if (!srcDom.has(d)) dom.delete(d);
          }
        }
      }
      outputAncestorsMap.set(cur, anc);
      outputDominatorsMap.set(cur, dom ?? new Set());
    }
    const inspect = (value: unknown, path: string, nodeId: string | undefined, inLoop: boolean, strictKernel = false): void => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { value.forEach((v, i) => inspect(v, `${path}.${i}`, nodeId, inLoop, strictKernel)); return; }
      const obj = value as Record<string, unknown>;
      if ('$expr' in obj) {
        try {
          if (Object.keys(obj).length !== 1 || typeof obj.$expr !== 'string') throw new Error('Invalid expression object');
          let paths: readonly (readonly string[])[];
          let parsedStepRefs: readonly { readonly stepId: string; readonly isOutput: boolean; readonly inCoalesce: boolean }[] | null = null;
          if (strictKernel) {
            const parsedKernel = parseKernelExpr(obj.$expr);
            paths = parsedKernel.paths;
            parsedStepRefs = parsedKernel.stepRefs;
          } else {
            try {
              const parsedKernel = parseKernelExpr(obj.$expr);
              paths = parsedKernel.paths;
              parsedStepRefs = parsedKernel.stepRefs;
            } catch {
              paths = expressionPaths(obj.$expr);
            }
          }
          for (const p of paths) {
            if (p[0] === 'trigger' || p[0] === 'vars') continue;
            if (p[0] === 'loop' && inLoop && (p[1] === 'item' || (p[1] === 'index' && p.length === 2))) continue;
            if (p[0] === 'steps' && nodeId && p[1] && ancestors(nodeId).has(p[1])) continue;
            throw new Error('Expression references an unavailable value');
          }
          if (parsedStepRefs && nodeId) {
            const outAnc = outputAncestorsMap.get(nodeId) ?? new Set<string>();
            const outDom = outputDominatorsMap.get(nodeId) ?? new Set<string>();
            for (const ref of parsedStepRefs) {
              if (!ref.isOutput) continue;
              if (!outAnc.has(ref.stepId)) {
                throw new Error('ERROR_PORT_OUTPUT: Step output is unavailable on its error path');
              }
              if (!ref.inCoalesce && !outDom.has(ref.stepId)) {
                throw new Error('NON_DOMINATING_STEP_REF: Use coalesce for a step output unavailable on some paths');
              }
            }
          }
        } catch (err) { add('R03_EXPR_SYNTAX_AND_REFS', path, err instanceof Error ? err.message : 'Invalid expression'); }
      }
      for (const [key, child] of Object.entries(obj)) if (key !== '$expr') inspect(child, `${path}.${key}`, nodeId, inLoop, strictKernel);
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
      else if (n.type === 'dedupe') {
        const { keyExpr, key, ...rest } = n;
        inspect(rest, path, n.id, inLoop);
        const inspectDedupeKey = (rawKey: unknown, keyPath: string) => {
          if (rawKey === undefined) return;
          if (typeof rawKey === 'string') {
            inspect({ $expr: rawKey }, keyPath, n.id, true, true);
          } else if (rawKey !== null && typeof rawKey === 'object' && !Array.isArray(rawKey) && '$expr' in rawKey) {
            inspect(rawKey, keyPath, n.id, true, true);
          } else {
            add('INVALID_DEDUPE', keyPath, 'Dedupe key must be a kernel expression string or $expr object');
          }
        };
        inspectDedupeKey(keyExpr, `${path}.keyExpr`);
        inspectDedupeKey(key, `${path}.key`);
        if (n.field !== undefined) {
          const validDedupeField =
            typeof n.field === 'string' &&
            n.field.length > 0 &&
            n.field.length <= 2038 &&
            !n.field.includes('-') &&
            n.field.split('.').every(seg => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(seg) && !['__proto__', 'prototype', 'constructor'].includes(seg));
          if (!validDedupeField) {
            add('INVALID_FIELD', `${path}.field`, 'Dedupe field shorthand accepts only plain dot-separated identifiers without hyphens');
          }
        }
      }
      else if (n.type === 'merge') {
        const { joinKey, ...rest } = n;
        inspect(rest, path, n.id, inLoop);
        if (joinKey !== undefined) {
          inspect(joinKey, `${path}.joinKey`, n.id, true, true);
        }
        const validModes = ['wait_all_reachable', 'first_completed', 'n_of', 'join_by_key'];
        if (this.options.strict && (typeof n.mode !== 'string' || !validModes.includes(n.mode))) {
          add('INVALID_MERGE', `${path}.mode`, 'Merge requires a valid mode');
        }
        const incomingCount = (incomingEdges.get(n.id) ?? []).length;
        if ((this.options.strict || typeof n.mode === 'string') && incomingCount < 2) {
          add('INVALID_MERGE', path, 'Merge requires at least two incoming edges');
        }
        if (n.mode === 'join_by_key') {
          const validJoinKey =
            (typeof joinKey === 'string' && joinKey.trim().length > 0) ||
            (joinKey !== null && typeof joinKey === 'object' && !Array.isArray(joinKey) && '$expr' in joinKey && typeof (joinKey as Record<string, unknown>).$expr === 'string');
          if (!validJoinKey) {
            add('INVALID_MERGE', `${path}.joinKey`, 'join_by_key merge requires a non-empty joinKey string or $expr');
          }
        } else if (n.mode === 'n_of') {
          const requestedN = n.n;
          if (
            typeof requestedN !== 'number' ||
            !Number.isInteger(requestedN) ||
            requestedN < 1 ||
            requestedN > incomingCount
          ) {
            add('INVALID_MERGE', `${path}.n`, 'n_of merge requires an integer n between 1 and its incoming edge count');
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
        if (Array.isArray(n.branches)) {
          const seenBranchNames = new Set<string>();
          let validBranchNames = true;
          for (const branch of n.branches) {
            const name = extractParallelBranchName(branch);
            if (!name || !name.trim() || [...name].length > 64 || seenBranchNames.has(name)) {
              validBranchNames = false;
              break;
            }
            seenBranchNames.add(name);
          }
          if (!validBranchNames) {
            add('INVALID_BRANCH', path, 'Parallel branches need distinct non-empty names.');
          }
        }
        const routesErrors =
          typeof n.onError === 'object' &&
          n.onError !== null &&
          (n.onError as Record<string, unknown>).strategy === 'route';
        const branchEdges = flow.edges.filter(
          e => e.from === n.id && !(routesErrors && e.port === 'error'),
        );
        const branchTargets = branchEdges.map(e => e.to);
        const distinctTargets = new Set(branchTargets).size === branchTargets.length;
        const logicalBranches = new Set(
          branchEdges.map(e => (e.port === 'out' && !Array.isArray(n.branches) ? e.to : e.port)),
        );
        const validMerge = [...descendants(n.id)].some(d => {
          const m = nodes.get(d);
          const strategy = this.options.strict ? m?.mode : (m?.mode ?? m?.strategy ?? m?.mergeStrategy);
          return (
            m?.type === 'merge' &&
            ['wait_all_reachable', 'first_completed', 'n_of', 'join_by_key'].includes(String(strategy)) &&
            branchTargets.every(branch => branch === d || descendants(branch).has(d))
          );
        });
        if (!distinctTargets || logicalBranches.size < 2 || !validMerge) {
          add('R07_PARALLEL_MERGE', path, 'Every parallel branch must reach the same valid merge');
        }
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
export function validateFlowDefinition(definition: unknown, options?: PureTsValidatorOptions): FlowValidationResult { return new PureTsFlowValidator(options).validateFlow(definition); }
