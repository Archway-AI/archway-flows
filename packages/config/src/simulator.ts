import { canonicalizeJson } from './canonical-json.js';
import { scanRawSecrets } from './secret-scanner.js';
import { evaluateFilter, readPath } from './filter.js';
import { PureTsFlowValidator, type FlowValidationResult, type FlowValidatorPort } from './validator.js';

type RecordValue = Record<string, unknown>;
interface Node extends RecordValue { id: string; type: string }
interface Edge { from: string; to: string; port: string }
export interface DryRunSimulationOptions {
  readonly validator?: FlowValidatorPort;
  readonly pinData?: RecordValue;
  readonly triggerPayload?: unknown;
  readonly onReadOnlyTool?: (node: Node, args: unknown) => unknown | Promise<unknown>;
  readonly onApprovalDryRun?: (node: Node, args: unknown) => unknown | Promise<unknown>;
  readonly maxSteps?: number;
}
export interface DryRunStepTrace { readonly nodeId: string; readonly type: string; readonly status: 'succeeded' | 'failed'; readonly usedPinData: boolean; readonly output?: unknown; readonly error?: string; readonly skippedWrite?: boolean }
export interface DryRunWebhookResponse { readonly status: number; readonly headers: Record<string, string>; readonly body: unknown }
export interface DryRunSimulationResult { readonly ok: boolean; readonly dryRun: true; readonly executedExternalWrites: 0; readonly executedReadOnlyHooks: number; readonly finalStatus: 'succeeded' | 'failed'; readonly steps: DryRunStepTrace[]; readonly error?: string; readonly validation?: FlowValidationResult; readonly webhookResponse?: DryRunWebhookResponse }
const isRecord = (value: unknown): value is RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value);
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
class UnsafeSimulationData extends Error {}
function jsonRank(value: unknown): number {
  if (typeof value === 'boolean') return 0;
  if (typeof value === 'number') return 1;
  if (typeof value === 'string') return 2;
  if (Array.isArray(value)) return 3;
  if (isRecord(value)) return 4;
  return 5;
}
function compareStringsByScalar(a: string, b: string): number {
  let i = 0; let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!; const cb = b.codePointAt(j)!;
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1; j += cb > 0xffff ? 2 : 1;
  }
  return a.length === b.length ? 0 : i < a.length ? 1 : -1;
}
function compareJsonValues(a: unknown, b: unknown): number {
  const x = a === undefined ? null : a;
  const y = b === undefined ? null : b;
  const rx = jsonRank(x);
  const ry = jsonRank(y);
  if (rx !== ry) return rx - ry;
  if (rx === 0) return Number(x) - Number(y);
  if (rx === 1) return (x as number) < (y as number) ? -1 : (x as number) > (y as number) ? 1 : 0;
  if (rx === 2) return compareStringsByScalar(x as string, y as string);
  if (rx === 3) {
    const ax = x as unknown[]; const ay = y as unknown[];
    const len = Math.min(ax.length, ay.length);
    for (let i = 0; i < len; i++) {
      const cmp = compareJsonValues(ax[i], ay[i]);
      if (cmp !== 0) return cmp;
    }
    return ax.length - ay.length;
  }
  if (rx === 4) {
    const ox = x as RecordValue; const oy = y as RecordValue;
    const kx = Object.keys(ox).sort(compareStringsByScalar); const ky = Object.keys(oy).sort(compareStringsByScalar);
    const len = Math.min(kx.length, ky.length);
    for (let i = 0; i < len; i++) {
      const kcmp = compareStringsByScalar(kx[i]!, ky[i]!);
      if (kcmp !== 0) return kcmp;
      const vcmp = compareJsonValues(ox[kx[i]!], oy[ky[i]!]);
      if (vcmp !== 0) return vcmp;
    }
    return kx.length - ky.length;
  }
  return 0;
}
function compareWithNullsLast(a: unknown, b: unknown, direction: number): number {
  const x = a === undefined ? null : a;
  const y = b === undefined ? null : b;
  if (direction < 0 && x !== null && y !== null) return compareJsonValues(y, x);
  return compareJsonValues(x, y);
}

function expression(source: string, context: RecordValue): unknown {
  if (!source.trim() || source.length > 2048) throw new Error('Invalid expression');
  const tokens: string[] = []; let position = 0;
  const pattern = /\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|([A-Za-z_][A-Za-z0-9_]*)|(===|!==|==|!=|<=|>=|&&|\|\||[.,()+\-*/%!<>]))/y;
  while (position < source.length && source.slice(position).trim()) {
    pattern.lastIndex = position; const match = pattern.exec(source);
    if (!match || tokens.length >= 1024) throw new Error('Invalid expression token');
    tokens.push(match[1] ?? match[2] ?? match[3] ?? match[4] ?? ''); position = pattern.lastIndex;
  }
  let index = 0; let depth = 0;
  const accept = (token: string) => tokens[index] === token ? (++index, true) : false;
  const call = (name: string, args: unknown[]): unknown => {
    switch (name) {
      case 'concat': return args.map(v => String(v ?? '')).join('');
      case 'coalesce': return args.find(v => v !== null && v !== undefined) ?? null;
      case 'lower': return String(args[0] ?? '').toLowerCase();
      case 'upper': return String(args[0] ?? '').toUpperCase();
      case 'length': return typeof args[0] === 'string' || Array.isArray(args[0]) ? args[0].length : 0;
      case 'string': return String(args[0] ?? '');
      case 'number': return Number(args[0]);
      case 'contains': return typeof args[0] === 'string' ? args[0].includes(String(args[1])) : Array.isArray(args[0]) && args[0].includes(args[1]);
      case 'startsWith': return String(args[0] ?? '').startsWith(String(args[1] ?? ''));
      case 'endsWith': return String(args[0] ?? '').endsWith(String(args[1] ?? ''));
      default: throw new Error('Unknown expression function');
    }
  };
  const primary = (): unknown => {
    if (++depth > 64) throw new Error('Expression too deep');
    let result: unknown;
    if (accept('!')) result = !primary();
    else if (accept('-')) result = -Number(primary());
    else if (accept('+')) result = Number(primary());
    else if (accept('(')) { result = parse(0); if (!accept(')')) throw new Error('Missing parenthesis'); }
    else {
      const token = tokens[index++]; if (!token) throw new Error('Missing operand');
      if (/^\d/.test(token)) result = Number(token);
      else if (token.startsWith('"')) result = JSON.parse(token) as unknown;
      else if (token.startsWith("'")) result = token.slice(1, -1).replace(/\\(['"\\/bfnrt])/g, (_match, char: string) => ({ b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' } as Record<string, string>)[char] ?? char);
      else if (token === 'true' || token === 'false' || token === 'null') result = token === 'null' ? null : token === 'true';
      else if (/^[A-Za-z_]/.test(token)) {
        if (accept('(')) { const args: unknown[] = []; if (!accept(')')) { do { args.push(parse(0)); } while (accept(',')); if (!accept(')')) throw new Error('Missing parenthesis'); } result = call(token, args); }
        else {
          const path = [token]; while (accept('.')) { const part = tokens[index++]; if (!part || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(part)) throw new Error('Invalid path'); path.push(part); }
          if (!['trigger', 'steps', 'vars', 'loop'].includes(path[0] ?? '') || path.some(p => forbidden.has(p))) throw new Error('Forbidden path');
          result = readPath(context, path.join('.'));
        }
      } else throw new Error('Invalid operand');
    }
    depth--; return result;
  };
  const precedence: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3, '===': 3, '!==': 3, '<': 4, '<=': 4, '>': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 };
  const parse = (minimum: number): unknown => {
    let left = primary();
    for (;;) {
      const op = tokens[index] ?? ''; const p = precedence[op]; if (p === undefined || p < minimum) break;
      index++; const right = parse(p + 1);
      switch (op) {
        case '||': left = left || right; break; case '&&': left = left && right; break;
        case '==': left = left == right; break; case '!=': left = left != right; break;
        case '===': left = left === right; break; case '!==': left = left !== right; break;
        case '<': left = (left as number) < (right as number); break; case '<=': left = (left as number) <= (right as number); break;
        case '>': left = (left as number) > (right as number); break; case '>=': left = (left as number) >= (right as number); break;
        case '+': left = typeof left === 'string' || typeof right === 'string' ? String(left) + String(right) : Number(left) + Number(right); break;
        case '-': left = Number(left) - Number(right); break; case '*': left = Number(left) * Number(right); break;
        case '/': left = Number(left) / Number(right); break; case '%': left = Number(left) % Number(right); break;
      }
    }
    return left;
  };
  const result = parse(0); if (index !== tokens.length) throw new Error('Unexpected expression token'); return result;
}
function resolve(value: unknown, context: RecordValue): unknown {
  if (Array.isArray(value)) return value.map(item => resolve(item, context));
  if (!isRecord(value)) return value;
  if (Object.hasOwn(value, '$expr')) { if (Object.keys(value).length !== 1 || typeof value.$expr !== 'string') throw new Error('Invalid expression'); return expression(value.$expr, context); }
  const output: RecordValue = {};
  for (const [key, item] of Object.entries(value)) { if (forbidden.has(key)) throw new Error('Forbidden key'); Object.defineProperty(output, key, { value: resolve(item, context), enumerable: true, writable: true, configurable: true }); }
  return output;
}

export async function simulateFlowDryRun(definition: unknown, options: DryRunSimulationOptions = {}): Promise<DryRunSimulationResult> {
  const validation = (options.validator ?? new PureTsFlowValidator()).validateFlow(definition);
  if (!validation.ok) return { ok: false, dryRun: true, executedExternalWrites: 0, executedReadOnlyHooks: 0, finalStatus: 'failed', steps: [], error: 'Invalid flow definition', validation };
  const steps: DryRunStepTrace[] = []; let executedReadOnlyHooks = 0; let webhookResponse: DryRunWebhookResponse | undefined;
  const result = (error?: string): DryRunSimulationResult => ({ ok: !error, dryRun: true, executedExternalWrites: 0, executedReadOnlyHooks, finalStatus: error ? 'failed' : 'succeeded', steps, ...(error ? { error } : {}), ...(webhookResponse ? { webhookResponse } : {}) });
  try {
    if (!isRecord(definition) || !isRecord(definition.trigger) || typeof definition.trigger.id !== 'string' || !Array.isArray(definition.nodes) || !Array.isArray(definition.edges)) throw new Error('Invalid flow definition');
    const nodes = new Map((definition.nodes as Node[]).map(node => [node.id, node]));
    const edges = definition.edges as Edge[];
    const pins = { ...(isRecord(definition.pinData) ? definition.pinData : {}), ...options.pinData };
    if (scanRawSecrets(pins).length) throw new Error('Raw secrets forbidden in pin data');
    const context: RecordValue = { trigger: options.triggerPayload ?? pins[definition.trigger.id] ?? {}, steps: Object.create(null) as RecordValue, vars: {}, loop: {} };
    const maxSteps = Math.max(1, Math.min(options.maxSteps ?? 10_000, 100_000));
    let count = 0;
    const outgoing = (id: string, port?: string) => edges.filter(edge => edge.from === id && (port === undefined || edge.port === port));
    const choose = (value: unknown): boolean => isRecord(value) && !Object.hasOwn(value, '$expr') ? evaluateFilter(value, context) : Boolean(resolve(value, context));
    const field = (value: unknown, item: unknown): unknown => typeof value === 'string' ? readPath(item, value) : value === undefined ? item : resolve(value, context);
    const input = (value: unknown): unknown => typeof value === 'string' && /^(trigger|steps|vars|loop)(\.|$)/.test(value) ? readPath(context, value) : resolve(value, context);
    const array = (value: unknown): unknown[] => { const resolved = input(value); return Array.isArray(resolved) ? resolved : []; };
    const key = (value: unknown): string => canonicalizeJson(value === undefined ? null : value);
    const setStep = (node: Node, trace: DryRunStepTrace) => { steps.push(trace); (context.steps as RecordValue)[node.id] = trace.status === 'failed' ? { error: trace.error } : { output: trace.output }; };
    const execute = async (id: string, stop?: string, localNodes = nodes, localEdges = edges, visited = new Set<string>()): Promise<void> => {
      if (id === stop || visited.has(id)) return;
      visited.add(id);
      const node = localNodes.get(id); if (!node) return;
      if (++count > maxSteps) throw new Error('Simulation step limit exceeded');
      const hasPin = Object.hasOwn(pins, node.id); let usedPin = hasPin; let output: unknown = hasPin ? pins[node.id] : undefined;
      let skippedWrite = false; let port = 'out'; let failed: string | undefined;
      const args = () => resolve(node.args ?? node.params ?? node.query ?? node.input ?? {}, context);
      const readOnly = node.type === 'query' || node.type === 'refresh_entity';
      const external = ['connect_tool', 'query', 'refresh_entity', 'http_request', 'subflow', 'code', 'agent', 'cli'].includes(node.type);
      try {
      if (external) {
        skippedWrite = !readOnly;
        if (!hasPin) output = readOnly ? options.onReadOnlyTool ? (executedReadOnlyHooks++, await options.onReadOnlyTool(node, args())) : { dryRun: true, simulated: true, nodeId: node.id, tool: node.tool ?? node.type, args: args() } : { dryRun: true, skippedWrite: true, nodeId: node.id, args: args() };
      } else if (node.type === 'approval') {
        if (!hasPin) output = options.onApprovalDryRun ? await options.onApprovalDryRun(node, args()) : { decision: 'approved', warrant: { actionId: `dry_run_action_${node.id}`, warrantId: `dry_run_warrant_${node.id}` }, dryRun: true };
        const decision = isRecord(output) ? output.decision : undefined;
        port = decision === 'rejected' || decision === 'expired' ? decision : 'approved';
      } else if (node.type === 'branch') { output = choose(node.condition); port = output ? 'true' : 'false'; usedPin = false; }
      else if (node.type === 'switch') {
        port = 'default'; for (const entry of Array.isArray(node.cases) ? node.cases : []) if (isRecord(entry) && choose(entry.condition ?? entry.when)) { port = typeof entry.port === 'string' ? entry.port : 'default'; break; } output = { port }; usedPin = false;
      } else if (node.type === 'stop_and_error') { failed = String(resolve(node.message ?? node.error ?? 'Flow stopped', context)); usedPin = false; }
      else if (node.type === 'hold_until') { if (!hasPin) output = { matched: true, dryRun: true }; port = isRecord(output) && (output.timeout === true || output.matched === false) ? 'timeout' : 'matched'; }
      else if (node.type === 'wait') { if (!hasPin) output = { dryRun: true }; }
      else if (node.type === 'noop') { if (!hasPin) output = resolve(node.output ?? {}, context); }
      else if (node.type === 'transform') { if (!hasPin) output = resolve(node.output ?? node.mapping ?? node.template ?? {}, context); }
      else if (node.type === 'split_out') { if (!hasPin) {
        if (node.input === undefined && node.source === undefined) throw new Error('InvalidConfig');
        if (node.includeParentFields !== undefined && !Array.isArray(node.includeParentFields)) throw new Error('InvalidConfig');
        if (typeof node.path !== 'string') throw new Error('InvalidConfig');
        let maxItems = 10_000;
        if (node.maxItems !== undefined && node.maxItems !== null) {
          if (typeof node.maxItems !== 'number' || !Number.isSafeInteger(node.maxItems) || node.maxItems < 0) throw new Error('InvalidConfig');
          if (node.maxItems > 10_000) throw new Error('ItemLimitExceeded');
          maxItems = node.maxItems;
        }
        const encoder = new TextEncoder();
        const MAX_DATA_KEY_BYTES = 1024;
        const MAX_SPLIT_OUT_BYTES = 16 * 1024 * 1024;
        const MAX_DATA_DEPTH = 64;
        const validateSegment = (seg: string): void => {
          if (!seg || forbidden.has(seg) || encoder.encode(seg).byteLength > MAX_DATA_KEY_BYTES) throw new Error('InvalidPath');
        };
        const validateDataKey = (key: string): void => {
          if (forbidden.has(key) || encoder.encode(key).byteLength > MAX_DATA_KEY_BYTES) throw new Error('InvalidPath');
        };
        const boundedMeasure = (val: unknown, remaining: number, depth = 0): number => {
          if (depth > MAX_DATA_DEPTH) throw new Error('DepthLimitExceeded');
          if (val === null || val === undefined) return remaining < 4 ? -1 : 4;
          if (typeof val === 'boolean') { const n = val ? 4 : 5; return remaining < n ? -1 : n; }
          if (typeof val === 'number') { const n = String(val).length; return remaining < n ? -1 : n; }
          if (typeof val === 'string') {
            if (val.length + 2 > remaining) return -1;
            const n = encoder.encode(JSON.stringify(val)).byteLength;
            return n > remaining ? -1 : n;
          }
          if (Array.isArray(val)) {
            let used = 2;
            if (used > remaining) return -1;
            for (let i = 0; i < val.length; i++) {
              if (i > 0) { used += 1; if (used > remaining) return -1; }
              const itemSize = boundedMeasure(val[i], remaining - used, depth + 1);
              if (itemSize < 0) return -1;
              used += itemSize;
            }
            return used;
          }
          if (isRecord(val)) {
            let used = 2;
            if (used > remaining) return -1;
            let first = true;
            for (const [k, v] of Object.entries(val)) {
              validateDataKey(k);
              if (!first) { used += 1; if (used > remaining) return -1; }
              first = false;
              const keySize = encoder.encode(JSON.stringify(k)).byteLength + 1;
              if (used + keySize > remaining) return -1;
              used += keySize;
              const valSize = boundedMeasure(v, remaining - used, depth + 1);
              if (valSize < 0) return -1;
              used += valSize;
            }
            return used;
          }
          return -1;
        };
        const readSplitPath = (root: unknown, rawPath: string): unknown => {
          const parts = rawPath.split('.');
          for (const part of parts) validateSegment(part);
          let current: unknown = root;
          for (const part of parts) {
            if (!isRecord(current) || !Object.hasOwn(current, part)) return undefined;
            current = current[part];
          }
          return current;
        };
        const sourceValue = input(node.input ?? node.source);
        const rawList = readSplitPath(sourceValue, node.path);
        if (rawList === undefined) throw new Error('MissingPath');
        if (!Array.isArray(rawList)) throw new Error('NotAnArray');
        const list = rawList;
        if (list.length > maxItems) throw new Error('ItemLimitExceeded');
        const parents: RecordValue = Object.create(null) as RecordValue;
        let parentBytes = 2;
        let parentCount = 0;
        for (const path of Array.isArray(node.includeParentFields) ? node.includeParentFields : []) {
          if (typeof path !== 'string') throw new Error('InvalidConfig');
          const parts = path.split('.');
          for (const part of parts) validateSegment(part);
          const value = readSplitPath(sourceValue, path);
          if (value === undefined) throw new Error('MissingPath');
          const name = parts.at(-1) ?? '';
          const valBytes = boundedMeasure(value, MAX_SPLIT_OUT_BYTES);
          if (valBytes < 0) throw new Error('ByteLimitExceeded');
          const keyBytes = encoder.encode(JSON.stringify(name)).byteLength + 1 + (parentCount > 0 ? 1 : 0);
          if (parentBytes + keyBytes + valBytes > MAX_SPLIT_OUT_BYTES) throw new Error('ByteLimitExceeded');
          if (Object.hasOwn(parents, name)) throw new Error('DuplicateKey');
          parentBytes += keyBytes + valBytes;
          parentCount++;
          parents[name] = value;
        }
        if (parentCount > 0 && parentBytes * list.length > MAX_SPLIT_OUT_BYTES) throw new Error('ByteLimitExceeded');
        let totalBytes = 2;
        const rows: unknown[] = [];
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          const itemBytes = boundedMeasure(item, MAX_SPLIT_OUT_BYTES);
          if (itemBytes < 0) throw new Error('ByteLimitExceeded');
          let row: unknown;
          let rowBytes: number;
          if (parentCount === 0) {
            row = item;
            rowBytes = itemBytes;
          } else {
            const values = isRecord(item) ? item : { item };
            if (Object.keys(values).some(name => Object.hasOwn(parents, name))) throw new Error('DuplicateKey');
            row = { ...parents, ...values };
            const measured = boundedMeasure(row, MAX_SPLIT_OUT_BYTES - totalBytes - (i > 0 ? 1 : 0));
            if (measured < 0) throw new Error('ByteLimitExceeded');
            rowBytes = measured;
          }
          totalBytes += rowBytes + (i > 0 ? 1 : 0);
          if (totalBytes > MAX_SPLIT_OUT_BYTES) throw new Error('ByteLimitExceeded');
          rows.push(row);
        }
        output = rows;
      } }
      else if (node.type === 'sort') {
        if (!hasPin) {
          const list = array(node.items ?? node.input ?? node.path);
          const keys = Array.isArray(node.keys) && node.keys.length > 0
            ? node.keys.filter(isRecord).map(entry => ({ by: entry.field ?? entry.by ?? entry.key, direction: entry.direction === 'desc' || entry.order === 'desc' ? -1 : 1 }))
            : [{ by: node.by ?? node.field ?? node.key, direction: node.order === 'desc' || node.direction === 'desc' ? -1 : 1 }];
          output = list.map((value, index) => ({ value, index })).sort((a, b) => {
            for (const spec of keys) {
              const x = field(spec.by, a.value); const y = field(spec.by, b.value);
              const cmp = compareWithNullsLast(x, y, spec.direction);
              if (cmp !== 0) return cmp;
            }
            return a.index - b.index;
          }).map(item => item.value);
        }
      } else if (node.type === 'limit') {
        if (!hasPin) { const list = array(node.items ?? node.input ?? node.path); const offset = Math.max(0, Math.trunc(Number(node.offset ?? 0))); const limit = Math.max(0, Math.trunc(Number(node.limit ?? node.maxItems ?? node.count ?? list.length))); output = list.slice(offset, offset + limit); }
      } else if (node.type === 'dedupe') {
        if (!hasPin) {
          const seen = new Set<string>();
          const keyExprSource = typeof node.keyExpr === 'string' ? node.keyExpr : isRecord(node.keyExpr) && typeof node.keyExpr.$expr === 'string' ? node.keyExpr.$expr : typeof node.key === 'string' && /^(loop|trigger|steps|vars)(\.|$)/.test(node.key) ? node.key : isRecord(node.key) && typeof node.key.$expr === 'string' ? node.key.$expr : null;
          const priorLoop = context.loop;
          output = array(node.items ?? node.input ?? node.path).filter((item, index) => {
            let raw: unknown;
            if (keyExprSource !== null) { context.loop = { item, index }; raw = expression(keyExprSource, context); }
            else raw = field(node.by ?? node.key ?? node.field, item);
            const k = key(raw); if (seen.has(k)) return false; seen.add(k); return true;
          });
          context.loop = priorLoop;
        }
      } else if (node.type === 'aggregate') {
        if (!hasPin) {
          const list = array(node.items ?? node.input ?? node.path);
          const spec = isRecord(node.spec) ? node.spec : node;
          const computeAgg = (rows: unknown[], aggSpec: RecordValue): unknown => {
            const op = String(aggSpec.op ?? aggSpec.operation ?? 'count');
            const targetField = aggSpec.valueField ?? aggSpec.field;
            if (op === 'group_by' || aggSpec.groupBy !== undefined) {
              const groupField = aggSpec.groupBy ?? aggSpec.field;
              const buckets = new Map<string, unknown[]>();
              for (const item of rows) {
                const rawGroup = field(groupField, item);
                const bucketKey = typeof rawGroup === 'string' ? rawGroup : key(rawGroup);
                const bucket = buckets.get(bucketKey) ?? []; bucket.push(item); buckets.set(bucketKey, bucket);
              }
              const subAggs = isRecord(aggSpec.aggregations) ? aggSpec.aggregations : null;
              const grouped: RecordValue = Object.create(null) as RecordValue;
              for (const [bucketKey, bucketRows] of buckets) {
                if (forbidden.has(bucketKey)) throw new Error('Forbidden key');
                if (subAggs && Object.keys(subAggs).length > 0) {
                  const rowObj: RecordValue = Object.create(null) as RecordValue;
                  for (const [name, childSpec] of Object.entries(subAggs)) {
                    if (forbidden.has(name) || !isRecord(childSpec)) throw new Error('Invalid aggregation');
                    rowObj[name] = computeAgg(bucketRows, childSpec);
                  }
                  grouped[bucketKey] = rowObj;
                } else if (aggSpec.groupBy !== undefined && op !== 'group_by') {
                  grouped[bucketKey] = computeAgg(bucketRows, { ...aggSpec, groupBy: undefined });
                } else {
                  grouped[bucketKey] = bucketRows;
                }
              }
              return grouped;
            }
            const rawValues = rows.map(item => targetField === undefined ? item : field(targetField, item));
            const nonNull = rawValues.filter(v => v !== null && v !== undefined);
            if (op === 'count') return targetField === undefined ? rows.length : nonNull.length;
            if (op === 'collect') return aggSpec.skipNulls === true ? nonNull : rawValues;
            if (op === 'min') return nonNull.length ? nonNull.reduce((a, b) => compareJsonValues(a, b) <= 0 ? a : b) : null;
            if (op === 'max') return nonNull.length ? nonNull.reduce((a, b) => compareJsonValues(a, b) >= 0 ? a : b) : null;
            const nums = nonNull.map(Number).filter(Number.isFinite);
            if (op === 'sum') return nums.reduce((a, b) => a + b, 0);
            if (op === 'avg') return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
            return null;
          };
          output = computeAgg(list, spec);
        }
      } else if (node.type === 'compare_datasets') {
        if (!hasPin) {
          const left = array(node.a ?? node.left ?? node.datasetA ?? node.sourceA);
          const right = array(node.b ?? node.right ?? node.datasetB ?? node.sourceB);
          const by = node.keyField ?? node.key ?? node.by ?? node.joinKey;
          const indexDataset = (rows: unknown[]) => {
            const indexed = new Map<string, { rawKey: unknown; item: unknown }>();
            for (const item of rows) {
              const rawKey = field(by, item);
              if (rawKey === undefined || rawKey === null) throw new Error('MissingPath');
              const canonicalKey = key(rawKey);
              if (indexed.has(canonicalKey)) throw new Error('DuplicateKey');
              indexed.set(canonicalKey, { rawKey, item });
            }
            return indexed;
          };
          const leftMap = indexDataset(left);
          const rightMap = indexDataset(right);
          const only_in_a: unknown[] = [];
          const same: unknown[] = [];
          const changed: Array<{ key: unknown; before: unknown; after: unknown }> = [];
          for (const [canonicalKey, leftEntry] of [...leftMap.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
            const rightEntry = rightMap.get(canonicalKey);
            if (!rightEntry) { only_in_a.push(leftEntry.item); continue; }
            rightMap.delete(canonicalKey);
            if (key(leftEntry.item) === key(rightEntry.item)) same.push(leftEntry.item);
            else changed.push({ key: leftEntry.rawKey, before: leftEntry.item, after: rightEntry.item });
          }
          const only_in_b = [...rightMap.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, entry]) => entry.item);
          output = { only_in_a, only_in_b, same, changed };
        }
      } else if (node.type === 'respond_to_webhook') {
        if (!hasPin) output = resolve({ status: node.status ?? 200, headers: node.headers ?? {}, body: node.body ?? null }, context);
        if (!isRecord(output) || typeof output.status !== 'number' || !Number.isInteger(output.status) || output.status < 200 || output.status > 599 || !isRecord(output.headers) || Object.values(output.headers).some(v => typeof v !== 'string')) throw new Error('Invalid webhook response');
        if (scanRawSecrets({ headers: output.headers, body: output.body }).length) throw new UnsafeSimulationData('Raw secrets forbidden in webhook response');
        if (Object.entries(output.headers).some(([name, value]) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\x00-\x1f\x7f]/.test(String(value)))) throw new Error('Invalid webhook response headers');
        webhookResponse = { status: output.status, headers: output.headers as Record<string, string>, body: output.body };
      } else if (node.type === 'for_each') {
        const items = array(node.items ?? node.input); output = hasPin ? output : { items }; setStep(node, { nodeId: node.id, type: node.type, status: 'succeeded', usedPinData: hasPin, output });
        const priorLoop = context.loop;
        for (const [index, item] of items.entries()) {
          context.loop = { item, index };
          const loopVisited = new Set<string>();
          if (Array.isArray(node.body)) { const inline = new Map((node.body as Node[]).map(n => [n.id, n])); for (const n of inline.values()) await execute(n.id, undefined, inline, [], loopVisited); }
          else if (isRecord(node.body) && Array.isArray(node.body.nodes)) { const inline = new Map((node.body.nodes as Node[]).map(n => [n.id, n])); const inlineEdges = Array.isArray(node.body.edges) ? node.body.edges as Edge[] : []; if (typeof node.body.entry === 'string') await execute(node.body.entry, undefined, inline, inlineEdges, loopVisited); }
          else for (const edge of localEdges.filter(e => e.from === node.id && (e.port === 'body' || e.port === 'item'))) await execute(edge.to, node.id, localNodes, localEdges, loopVisited);
        }
        context.loop = priorLoop;
        for (const edge of localEdges.filter(e => e.from === node.id && (e.port === 'after_loop' || e.port === 'out'))) await execute(edge.to, stop, localNodes, localEdges, visited);
        return;
      } else if (node.type === 'parallel') {
        if (!hasPin) output = {};
        setStep(node, { nodeId: node.id, type: node.type, status: 'succeeded', usedPinData: hasPin, output });
        const branches = localEdges.filter(e => e.from === node.id);
        const reachable = (start: string): Set<string> => { const seen = new Set<string>(); const pending = [start]; while (pending.length) { const next = pending.shift(); if (!next || seen.has(next)) continue; seen.add(next); pending.push(...localEdges.filter(e => e.from === next).map(e => e.to)); } return seen; };
        const reachableSets = branches.map(edge => reachable(edge.to));
        const merge = [...(reachableSets[0] ?? [])].find(candidate => localNodes.get(candidate)?.type === 'merge' && reachableSets.every(set => set.has(candidate)));
        if (!merge) throw new Error('Parallel branches have no matching merge');
        const mergeNode = localNodes.get(merge); if (!mergeNode) throw new Error('Missing merge');
        const mode = mergeNode.mode ?? mergeNode.strategy ?? mergeNode.mergeStrategy ?? 'wait_all_reachable';
        const requested = mergeNode.n ?? mergeNode.count;
        const limit = mode === 'first_completed' ? 1 : mode === 'n_of' && typeof requested === 'number' && Number.isInteger(requested) && requested > 0 ? Math.min(branches.length, requested) : branches.length;
        const branchOutputs: unknown[] = [];
        for (const edge of branches.slice(0, limit)) { const before = steps.length; await execute(edge.to, merge, localNodes, localEdges, visited); branchOutputs.push(steps.slice(before).at(-1)?.output); }
        let computedMerge: unknown = { branches: branchOutputs };
        if (mode === 'join_by_key' && mergeNode.joinKey !== undefined) {
          const buckets = new Map<string, unknown[]>();
          const priorLoop = context.loop;
          for (const branchOut of branchOutputs) {
            const entries = Array.isArray(branchOut) ? branchOut : [branchOut];
            for (const entry of entries) {
              context.loop = { item: entry };
              const k = key(typeof mergeNode.joinKey === 'string' ? readPath(entry, mergeNode.joinKey) : resolve(mergeNode.joinKey, context));
              const group = buckets.get(k) ?? []; group.push(entry); buckets.set(k, group);
            }
          }
          context.loop = priorLoop;
          computedMerge = { joined: [...buckets.values()].map(group => Object.assign({}, ...group.filter(isRecord))) };
        }
        const mergeOutput = Object.hasOwn(pins, merge) ? pins[merge] : computedMerge;
        visited.add(merge);
        setStep(mergeNode, { nodeId: merge, type: 'merge', status: 'succeeded', usedPinData: Object.hasOwn(pins, merge), output: mergeOutput });
        for (const edge of localEdges.filter(e => e.from === merge && e.port === 'out')) await execute(edge.to, stop, localNodes, localEdges, visited);
        return;
      } else if (node.type === 'merge') { if (!hasPin) output = {}; }
      else throw new Error(`Unsupported node type: ${node.type}`);
      } catch (error) { if (error instanceof UnsafeSimulationData) throw error; failed = error instanceof Error ? error.message : String(error); }
      if (failed !== undefined) {
        setStep(node, { nodeId: node.id, type: node.type, status: 'failed', usedPinData: false, error: failed });
        if (isRecord(node.onError) && node.onError.strategy === 'route') port = 'error'; else if (!(isRecord(node.onError) && node.onError.strategy === 'continue')) throw new Error(failed);
      } else setStep(node, { nodeId: node.id, type: node.type, status: 'succeeded', usedPinData: usedPin, output, ...(skippedWrite ? { skippedWrite: true } : {}) });
      for (const edge of localEdges.filter(e => e.from === node.id && e.port === port)) await execute(edge.to, stop, localNodes, localEdges, visited);
    };
    const visited = new Set<string>();
    for (const edge of outgoing(definition.trigger.id, 'out')) await execute(edge.to, undefined, nodes, edges, visited);
    return result();
  } catch (error) { return result(error instanceof Error ? error.message : String(error)); }
}
