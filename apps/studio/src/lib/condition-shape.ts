export type ConditionNode = Record<string, unknown>;

export const TEXT_MATCH_OPS: ReadonlySet<string> = new Set(['contains', 'starts_with', 'ends_with']);
export const NUMERIC_OPS: ReadonlySet<string> = new Set(['gt', 'gte', 'lt', 'lte']);
export const SCALAR_OPS: ReadonlySet<string> = new Set(['eq', 'neq']);
export const CHOICE_OPS: ReadonlySet<string> = new Set(['in', 'not_in']);
export function isRecord(value: unknown): value is ConditionNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function onlyKeys(node: ConditionNode, allowed: readonly string[]): boolean {
  return Object.keys(node).every(key => allowed.includes(key));
}

export function isFormulaCondition(value: unknown): value is { $expr: string } {
  return isRecord(value) && Object.keys(value).length === 1 && typeof value.$expr === 'string';
}

export function isBuilderLeaf(node: unknown): boolean {
  if (!isRecord(node) || typeof node.op !== 'string' || typeof node.path !== 'string') return false;
  const { op } = node;
  if (op === 'eq' || op === 'neq') {
    return onlyKeys(node, ['op', 'path', 'value'])
      && (node.value === null || typeof node.value === 'string' || typeof node.value === 'boolean' || (typeof node.value === 'number' && Number.isFinite(node.value)));
  }
  if (op === 'in' || op === 'not_in') {
    if (!onlyKeys(node, ['op', 'path', 'values']) || !Array.isArray(node.values) || node.values.length === 0) return false;
    if (node.values.length === 1 && node.values[0] === '') return true;
    const allText = node.values.every(item => typeof item === 'string' && isChoiceText(item));
    const allNumbers = node.values.every(item => typeof item === 'number' && Number.isFinite(item));
    return allText || allNumbers;
  }
  if (NUMERIC_OPS.has(op)) {
    return onlyKeys(node, ['op', 'path', 'value'])
      && (node.value === '' || (typeof node.value === 'number' && Number.isFinite(node.value)));
  }
  if (TEXT_MATCH_OPS.has(op)) {
    return onlyKeys(node, ['op', 'path', 'value', 'caseInsensitive'])
      && typeof node.value === 'string'
      && (node.caseInsensitive === undefined || typeof node.caseInsensitive === 'boolean');
  }
  if (op === 'exists') return onlyKeys(node, ['op', 'path', 'value']) && typeof node.value === 'boolean';
  return false;
}

function isChoiceText(text: string): boolean {
  return text.length > 0 && !text.includes('\n');
}

function isBuilderGroup(node: unknown, allowGroups: boolean): node is ConditionNode & { children: unknown[] } {
  if (!isRecord(node) || (node.op !== 'and' && node.op !== 'or')) return false;
  if (!onlyKeys(node, ['op', 'children']) || !Array.isArray(node.children) || node.children.length === 0) return false;
  return node.children.every(child => isBuilderLeaf(child) || (allowGroups && isBuilderGroup(child, false)));
}

export type ConditionClass =
  | { kind: 'empty' }
  | { kind: 'formula'; expr: string }
  | { kind: 'builder'; shape: 'leaf' | 'group' }
  | { kind: 'fallback' };

export function classifyCondition(value: unknown): ConditionClass {
  if (value === undefined) return { kind: 'empty' };
  if (isFormulaCondition(value)) return { kind: 'formula', expr: value.$expr };
  if (isBuilderLeaf(value)) return { kind: 'builder', shape: 'leaf' };
  if (isBuilderGroup(value, true)) return { kind: 'builder', shape: 'group' };
  return { kind: 'fallback' };
}

