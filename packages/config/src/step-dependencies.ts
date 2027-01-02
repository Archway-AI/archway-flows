import { parseKernelExpr } from './kernel-expr.js';

export interface StepDependencyRef {
  readonly stepId: string;
  readonly subPath: readonly string[];
}

export interface StepDependencyCollection {
  readonly stepRefs: readonly StepDependencyRef[];
  readonly readsLoopItem: boolean;
  readonly readsLoopAny: boolean;
}

interface MutableStepDependencyCollection {
  readonly stepRefs: StepDependencyRef[];
  readsLoopItem: boolean;
  readsLoopAny: boolean;
}

export const STEP_DEPENDENCY_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export const SIMULATION_NODE_METADATA_KEYS: ReadonlySet<string> = new Set([
  'id', 'type', 'title', 'description', 'code', 'language', 'body', 'definition', 'ui',
  'onError', 'limits', 'runMode', 'sideEffects', 'schemaHash', 'tool', 'governance', 'warrantRef',
  'warrants', 'idempotencyKey', 'retry', 'schemaHashes', 'allowedTools', 'mutationPolicy',
  'writePolicy', 'allowGovernedWrites', 'maxSteps', 'maxTurns', 'maxTokens', 'timeoutMs',
  'timeoutSec', 'timeout', 'outputSchema', 'model', 'taskQueue', 'temperature',
  'maxTotalTokens', 'maxOutputTokens', 'maxToolOutputBytes', 'maxToolCallsPerTurn',
  'preloadToolSchemas', 'toolResultSecretPolicy', 'batchSize', 'maxConcurrency',
  'provider', 'credentialRef', 'maxCostUsd', 'responseSchema', 'position',
]);

export const APPROVAL_DEPENDENCY_KEYS = [
  'target',
  'governedTool',
  'tool',
  '_governed_tool',
  'governedSchemaHash',
  'schemaHash',
  '_governed_schema_hash',
  'governedArgs',
  '_governed_args',
  'cliPayloadSha256',
  'governedCliPayloadSha256',
  'runnerQueue',
  'binaryId',
  'input',
  'args',
  'summary',
  'subject',
  'amountCents',
  'currency',
] as const;

export const AGENT_DEPENDENCY_KEYS = [
  'input',
  'instructions',
  'args',
  'params',
  'prompt',
  'stopCondition',
  'context',
  'messages',
] as const;

export const LLM_DEPENDENCY_KEYS = [
  'instructions',
  'input',
  'systemPrompt',
  'system',
  'prompt',
  'context',
  'messages',
] as const;

const BARE_STEP_PATH_RE = /^steps\.([A-Za-z_][A-Za-z0-9_-]*)((?:\.[A-Za-z0-9_$-]+|\[\d+\])*)$/;
const BARE_LOOP_PATH_RE = /^loop(?:\.([A-Za-z_][A-Za-z0-9_-]*)(?:\.|$)|$)/;
const FILTER_SPECIAL_KEYS = new Set([
  'op',
  'path',
  'children',
  'child',
  'where',
  'all',
  'any',
  'not',
  'value',
  'values',
  'caseInsensitive',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createMutableCollection(): MutableStepDependencyCollection {
  return { stepRefs: [], readsLoopItem: false, readsLoopAny: false };
}

function stripQuotedStringLiterals(expr: string): string {
  let out = '';
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ' ';
      i += 1;
      while (i < expr.length) {
        if (expr[i] === '\\') {
          i += 2;
          continue;
        }
        if (expr[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseSubPathSegments(tail: string): string[] {
  if (!tail) return [];
  const out: string[] = [];
  for (const rawSeg of tail.split('.')) {
    if (!rawSeg) continue;
    const cleaned = rawSeg.replace(/\[\d+\]/g, '');
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function collectPathInto(path: string, out: MutableStepDependencyCollection): void {
  const stepMatch = BARE_STEP_PATH_RE.exec(path);
  if (stepMatch) {
    const stepId = stepMatch[1];
    if (stepId && !STEP_DEPENDENCY_FORBIDDEN_KEYS.has(stepId)) {
      out.stepRefs.push({
        stepId,
        subPath: parseSubPathSegments(stepMatch[2] ?? ''),
      });
    }
    return;
  }
  const loopMatch = BARE_LOOP_PATH_RE.exec(path);
  if (loopMatch) {
    out.readsLoopAny = true;
    if (loopMatch[1] === undefined || loopMatch[1] === 'item') {
      out.readsLoopItem = true;
    }
  }
}

function collectExprInto(exprSource: string, out: MutableStepDependencyCollection): void {
  try {
    const parsed = parseKernelExpr(exprSource);
    let sawStepsPath = false;
    for (const path of parsed.paths) {
      if (
        path[0] === 'steps' &&
        typeof path[1] === 'string' &&
        !STEP_DEPENDENCY_FORBIDDEN_KEYS.has(path[1])
      ) {
        sawStepsPath = true;
        out.stepRefs.push({ stepId: path[1], subPath: path.slice(2) });
      } else if (path[0] === 'loop') {
        out.readsLoopAny = true;
        if (path.length === 1 || path[1] === 'item') {
          out.readsLoopItem = true;
        }
      }
    }
    if (!sawStepsPath) {
      for (const ref of parsed.stepRefs) {
        if (!STEP_DEPENDENCY_FORBIDDEN_KEYS.has(ref.stepId)) {
          out.stepRefs.push({ stepId: ref.stepId, subPath: ref.isOutput ? ['output'] : [] });
        }
      }
    }
    return;
  } catch {
    // Non-kernel legacy expressions fall back to string-literal-safe scanning.
  }
  const stripped = stripQuotedStringLiterals(exprSource);
  for (const match of stripped.matchAll(
    /(?<![A-Za-z0-9_$.])steps\.([A-Za-z_][A-Za-z0-9_-]*)((?:\.[A-Za-z0-9_$-]+|\[\d+\])*)/g,
  )) {
    const stepId = match[1];
    if (!stepId || STEP_DEPENDENCY_FORBIDDEN_KEYS.has(stepId)) continue;
    out.stepRefs.push({ stepId, subPath: parseSubPathSegments(match[2] ?? '') });
  }
  if (/(?<![A-Za-z0-9_$.])loop\.item(?![A-Za-z0-9_])/.test(stripped)) {
    out.readsLoopItem = true;
    out.readsLoopAny = true;
  } else if (/(?<![A-Za-z0-9_$.])loop(?:\.[A-Za-z_][A-Za-z0-9_]*|(?![A-Za-z0-9_]))/.test(stripped)) {
    out.readsLoopAny = true;
  }
}

function collectValueInto(
  value: unknown,
  out: MutableStepDependencyCollection,
  depth = 0,
): void {
  if (depth > 32 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    collectPathInto(value, out);
    if (value.includes('{{')) {
      const re = /\{\{([\s\S]*?)\}\}/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(value)) !== null) {
        const inner = m[1]?.trim();
        if (inner) collectExprInto(inner, out);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectValueInto(entry, out, depth + 1);
    }
    return;
  }
  if (!isPlainRecord(value)) return;
  if (Object.hasOwn(value, '$expr') && typeof value.$expr === 'string') {
    collectExprInto(value.$expr, out);
    for (const [key, child] of Object.entries(value)) {
      if (key === '$expr') continue;
      collectValueInto(child, out, depth + 1);
    }
    return;
  }
  // Value/template positions NEVER treat ordinary objects containing `op`/`path`/`value`/etc.
  // as filter ASTs — always traverse every property so sibling `$expr` values are preserved.
  for (const child of Object.values(value)) {
    collectValueInto(child, out, depth + 1);
  }
}

function collectFilterInto(
  filter: unknown,
  out: MutableStepDependencyCollection,
  depth = 0,
): void {
  if (depth > 32 || filter === null || filter === undefined) return;
  if (typeof filter === 'string') {
    collectValueInto(filter, out, depth + 1);
    return;
  }
  if (Array.isArray(filter)) {
    for (const entry of filter) {
      collectFilterInto(entry, out, depth + 1);
    }
    return;
  }
  if (!isPlainRecord(filter)) return;
  if (Object.hasOwn(filter, '$expr') && typeof filter.$expr === 'string') {
    collectExprInto(filter.$expr, out);
    for (const [key, child] of Object.entries(filter)) {
      if (key === '$expr') continue;
      collectValueInto(child, out, depth + 1);
    }
    return;
  }
  if (typeof filter.path === 'string') {
    collectPathInto(filter.path, out);
  } else if (filter.path !== undefined) {
    collectValueInto(filter.path, out, depth + 1);
  }
  if (Array.isArray(filter.children)) {
    for (const child of filter.children) {
      collectFilterInto(child, out, depth + 1);
    }
  }
  if (filter.child !== undefined) {
    collectFilterInto(filter.child, out, depth + 1);
  }
  if (filter.where !== undefined) {
    collectFilterInto(filter.where, out, depth + 1);
  }
  if (Array.isArray(filter.all)) {
    for (const child of filter.all) {
      collectFilterInto(child, out, depth + 1);
    }
  }
  if (Array.isArray(filter.any)) {
    for (const child of filter.any) {
      collectFilterInto(child, out, depth + 1);
    }
  }
  if (filter.not !== undefined) {
    collectFilterInto(filter.not, out, depth + 1);
  }
  if (filter.value !== undefined) {
    collectValueInto(filter.value, out, depth + 1);
  }
  if (filter.values !== undefined) {
    collectValueInto(filter.values, out, depth + 1);
  }
  for (const [key, child] of Object.entries(filter)) {
    if (FILTER_SPECIAL_KEYS.has(key)) continue;
    collectValueInto(child, out, depth + 1);
  }
}

/**
 * Extracts step and loop references from an expression string.
 */
export function collectExprStepRefs(exprSource: string): StepDependencyCollection {
  const out = createMutableCollection();
  collectExprInto(exprSource, out);
  return out;
}

/**
 * Extracts step and loop references from a value/template schema position.
 * Only treats `{ $expr: string }` as an expression and recursively traverses
 * every property of ordinary objects regardless of property names (`op`, `path`,
 * `value`, `all`, `any`, `not`, `where`, etc.).
 */
export function collectValueStepRefs(value: unknown): StepDependencyCollection {
  const out = createMutableCollection();
  collectValueInto(value, out, 0);
  return out;
}

/**
 * Extracts step and loop references from an actual filter/condition schema
 * position (`branch.condition`/`when`, `switch.cases[].condition`/`when`,
 * `filter.condition`/`filter`/`where`, `hold_until.filter`, or object
 * `agent_loop.stopCondition`).
 */
export function collectFilterStepRefs(filter: unknown): StepDependencyCollection {
  const out = createMutableCollection();
  collectFilterInto(filter, out, 0);
  return out;
}

/**
 * Extracts step and loop references from the decision/filter schema positions
 * of a control-flow or filter node.
 */
export function collectNodeDecisionStepRefs(
  node: Record<string, unknown>,
): StepDependencyCollection {
  const out = createMutableCollection();
  const type = typeof node.type === 'string' ? node.type : '';
  if (type === 'branch') {
    collectFilterInto(node.condition, out, 0);
    collectFilterInto(node.when, out, 0);
  } else if (type === 'filter') {
    collectFilterInto(node.condition, out, 0);
    collectFilterInto(node.filter, out, 0);
    collectFilterInto(node.where, out, 0);
  } else if (type === 'switch') {
    collectValueInto(node.value, out, 0);
    if (Array.isArray(node.cases)) {
      for (const entry of node.cases) {
        if (!isPlainRecord(entry)) continue;
        if (entry.condition !== undefined) collectFilterInto(entry.condition, out, 0);
        if (entry.when !== undefined) collectFilterInto(entry.when, out, 0);
      }
    }
  } else if (type === 'hold_until') {
    collectFilterInto(node.filter, out, 0);
  }
  return out;
}

/**
 * Extracts step and loop references from selected schema keys on a node.
 * Filter-typed keys (`stopCondition` when an object without `$expr`) are routed
 * through `collectFilterStepRefs`; all other keys use `collectValueStepRefs`.
 */
export function collectNodeSelectedKeyStepRefs(
  node: Record<string, unknown>,
  keys: readonly string[],
): StepDependencyCollection {
  const out = createMutableCollection();
  for (const key of keys) {
    if (!Object.hasOwn(node, key) || node[key] === undefined) continue;
    const val = node[key];
    if (key === 'stopCondition' && isPlainRecord(val) && !Object.hasOwn(val, '$expr')) {
      collectFilterInto(val, out, 0);
    } else {
      collectValueInto(val, out, 0);
    }
  }
  return out;
}

/**
 * Extracts all schema-position-aware data input step and loop references for a
 * node definition. Used as the single source of truth by both `simulator.ts`
 * and `@archwayai/flows-extensions` (`simulation-verification.ts`).
 */
export function collectNodeDataStepRefs(
  node: Record<string, unknown>,
  options: { readonly incomingNodeIds?: Iterable<string> } = {},
): StepDependencyCollection {
  const out = createMutableCollection();
  const type = typeof node.type === 'string' ? node.type : '';
  if (type === 'merge') {
    if (options.incomingNodeIds) {
      for (const pred of options.incomingNodeIds) {
        if (pred && !STEP_DEPENDENCY_FORBIDDEN_KEYS.has(pred)) {
          out.stepRefs.push({ stepId: pred, subPath: ['output'] });
        }
      }
    }
    for (const key of [
      'joinKey',
      'input',
      'sources',
      'a',
      'b',
      'left',
      'right',
      'datasetA',
      'datasetB',
      'sourceA',
      'sourceB',
    ] as const) {
      if (Object.hasOwn(node, key) && node[key] !== undefined) {
        collectValueInto(node[key], out, 0);
      }
    }
    return out;
  }
  if (type === 'branch' || type === 'switch' || type === 'filter' || type === 'hold_until') {
    const decision = collectNodeDecisionStepRefs(node);
    out.stepRefs.push(...decision.stepRefs);
    out.readsLoopItem = out.readsLoopItem || decision.readsLoopItem;
    out.readsLoopAny = out.readsLoopAny || decision.readsLoopAny;
    if (type === 'filter') {
      for (const key of ['input', 'source', 'items'] as const) {
        if (Object.hasOwn(node, key) && node[key] !== undefined) {
          collectValueInto(node[key], out, 0);
        }
      }
    }
    return out;
  }
  if (type === 'agent' || type === 'agent_loop') {
    return collectNodeSelectedKeyStepRefs(node, AGENT_DEPENDENCY_KEYS);
  }
  if (type === 'llm') {
    const base = collectNodeSelectedKeyStepRefs(node, LLM_DEPENDENCY_KEYS);
    out.stepRefs.push(...base.stepRefs);
    out.readsLoopItem = out.readsLoopItem || base.readsLoopItem;
    out.readsLoopAny = out.readsLoopAny || base.readsLoopAny;
    if (isPlainRecord(node.llm)) {
      for (const key of ['systemPrompt', 'system', 'endpointUrl', 'baseUrl'] as const) {
        if (Object.hasOwn(node.llm, key) && node.llm[key] !== undefined) {
          collectValueInto(node.llm[key], out, 0);
        }
      }
    }
    return out;
  }
  if (type === 'approval') {
    return collectNodeSelectedKeyStepRefs(node, APPROVAL_DEPENDENCY_KEYS);
  }
  for (const [key, val] of Object.entries(node)) {
    if (SIMULATION_NODE_METADATA_KEYS.has(key)) continue;
    collectValueInto(val, out, 0);
  }
  return out;
}
