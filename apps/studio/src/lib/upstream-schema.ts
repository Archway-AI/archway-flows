import type { ExtensionManifest, StudioFlow, StudioRunStep } from './types';

export interface UpstreamPath { path: string; type?: string; description?: string; group: 'typed' | 'recorded' | 'functions' }
const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
const safeKey = (key: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !forbidden.has(key);
const functions = ['concat', 'coalesce', 'lower', 'upper', 'length', 'string', 'number', 'contains', 'startsWith', 'endsWith'];

export function upstreamIds(flow: StudioFlow, nodeId: string): Set<string> {
  const seen = new Set<string>([nodeId]); const queue = [nodeId];
  while (queue.length) {
    const id = queue.shift()!;
    for (const edge of flow.edges) if (edge.to === id && !seen.has(edge.from)) { seen.add(edge.from); queue.push(edge.from); }
  }
  seen.delete(nodeId);
  return seen;
}

export function computeUpstreamPaths(flow: StudioFlow, nodeId: string, manifests: readonly ExtensionManifest[], runSteps: readonly StudioRunStep[] = []): UpstreamPath[] {
  const ancestors = upstreamIds(flow, nodeId); const result: UpstreamPath[] = []; const keys = new Set<string>();
  const add = (path: string, group: UpstreamPath['group'], type?: string, description?: string) => {
    if (!keys.has(`${group}:${path}`)) { keys.add(`${group}:${path}`); result.push({ path, group, ...(type ? { type } : {}), ...(description ? { description } : {}) }); }
  };
  const schema = (value: unknown, prefix: string, depth = 0) => {
    if (!value || typeof value !== 'object' || depth > 16) return;
    const obj = value as { properties?: Record<string, unknown> };
    for (const [key, child] of Object.entries(obj.properties ?? {})) {
      if (!safeKey(key) || !child || typeof child !== 'object') continue;
      const part = child as { type?: string; description?: string };
      add(`${prefix}.${key}`, 'typed', part.type, part.description); schema(child, `${prefix}.${key}`, depth + 1);
    }
  };
  const json = (value: unknown, prefix: string, depth = 0) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 16) return;
    for (const [key, child] of Object.entries(value)) {
      if (!safeKey(key)) continue;
      const path = `${prefix}.${key}`; add(path, 'recorded', Array.isArray(child) ? 'array' : child === null ? 'null' : typeof child); json(child, path, depth + 1);
    }
  };
  if (ancestors.has(flow.trigger.id)) {
    if (flow.trigger.type === 'connections_event') {
      for (const key of ['event_id', 'occurred_at', 'person_id']) add(`trigger.${key}`, 'typed', 'string');
      for (const manifest of manifests) for (const trigger of manifest.triggers ?? []) if (trigger.eventName === flow.trigger.eventName) schema(trigger.propertiesSchema, 'trigger.properties');
    } else if (flow.trigger.type === 'webhook') for (const key of ['body', 'headers', 'query']) add(`trigger.${key}`, 'typed', 'object');
    if (Object.hasOwn(flow.pinData ?? {}, flow.trigger.id)) json(flow.pinData![flow.trigger.id], 'trigger');
  }
  for (const node of flow.nodes) {
    if (!ancestors.has(node.id) || !safeKey(node.id)) continue;
    const prefix = `steps.${node.id}.output`;
    if (node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity') for (const manifest of manifests) for (const tool of [...(manifest.queries ?? []), ...(manifest.actions ?? [])]) if ((tool.connectToolName ?? tool.toolOrOperation) === node.tool) schema(tool.outputSchema, prefix);
    if (node.type === 'approval') { add(`${prefix}.approved`, 'typed', 'boolean'); add(`${prefix}.decision`, 'typed', 'string'); add(`${prefix}.warrant.actionId`, 'typed', 'string'); }
    if (node.type === 'agent') schema(node.outputSchema, prefix);
    const pinned = Object.hasOwn(flow.pinData ?? {}, node.id);
    const recorded = pinned ? flow.pinData![node.id] : [...runSteps].reverse().find(step => step.nodeId === node.id)?.output;
    json(recorded, prefix);
  }
  for (const name of functions) add(`${name}()`, 'functions');
  return result;
}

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

export function validateExpressionPreview(source: string, allowedUpstreamIds: Iterable<string>): { ok: boolean; error?: string } {
  try {
    const allowed = new Set(allowedUpstreamIds);
    for (const path of expressionPaths(source)) {
      if (!['trigger', 'steps', 'vars', 'loop'].includes(path[0]!)) throw new Error(`Unknown namespace: ${path[0]}`);
      if (path[0] === 'steps' && (!path[1] || !allowed.has(path[1]))) throw new Error(`Unknown upstream step: ${path[1] ?? ''}`);
    }
    return { ok: true };
  } catch (error) { return { ok: false, error: error instanceof Error ? error.message : 'Invalid expression' }; }
}
