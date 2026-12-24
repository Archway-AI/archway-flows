export const INCOMPLETE_FIELD_MESSAGE = 'Choose a field';
export const NUMBER_MESSAGE = 'Enter a number.';
export const CHOICES_MESSAGE = 'Add at least one choice.';
export const TEXT_MATCH_MESSAGE = 'Enter the text to look for.';
export const EMPTY_MATCH_NOTE = 'An empty text matches every value.';
export const EMPTY_TEXT_NOTE = 'Matches only an empty text';

type Node = Record<string, unknown>;

const NUMERIC_COMPARISONS = new Set(['gt', 'gte', 'lt', 'lte']);
const CHOICE_COMPARISONS = new Set(['in', 'not_in']);
const FORBIDDEN_PARTS = new Set(['__proto__', 'prototype', 'constructor']);
const PATH_PART = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function pathProblem(path: string): string {
  if (path.length === 0) return INCOMPLETE_FIELD_MESSAGE;
  if (path.length > 256) return 'A field path holds at most 256 characters.';
  const parts = path.split('.');
  if (parts.length > 8) return 'A field path has at most 8 parts separated by dots.';
  for (const part of parts) {
    if (part.length === 0) return 'A field path cannot have an empty part between dots.';
    if (/^\d+$/.test(part)) return `"${part}" is a list position. A field path cannot point into a list by number.`;
    if (!/^[A-Za-z_]/.test(part)) return 'Each part of a field path starts with a letter or an underscore.';
    if (!/^[A-Za-z0-9_-]+$/.test(part)) return 'A field path uses only letters, numbers, underscores and hyphens, with no spaces.';
    if (part.length > 64) return 'Each part of a field path holds at most 64 characters.';
    if (FORBIDDEN_PARTS.has(part) || !PATH_PART.test(part)) return `"${part}" is not allowed in a field path.`;
  }
  return '';
}

export function isIncompleteLeaf(node: unknown): boolean {
  return isNode(node) && typeof node.path === 'string' && node.path.length === 0 && typeof node.op === 'string' && !('children' in node);
}

export function isEmptyNumberLeaf(node: unknown): boolean {
  return isNode(node) && NUMERIC_COMPARISONS.has(String(node.op)) && node.value === '';
}

export function isEmptyChoiceLeaf(node: unknown): boolean {
  if (!isNode(node) || !CHOICE_COMPARISONS.has(String(node.op))) return false;
  return !Array.isArray(node.values) || node.values.length === 0 || (node.values.length === 1 && node.values[0] === '');
}

export function storedConditionError(node: unknown): string {
  if (!isNode(node)) return '';
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = storedConditionError(child);
      if (found) return found;
    }
    return '';
  }
  if (isIncompleteLeaf(node)) return INCOMPLETE_FIELD_MESSAGE;
  if (typeof node.path === 'string') {
    const problem = pathProblem(node.path);
    if (problem) return problem;
  }
  if (isEmptyNumberLeaf(node)) return NUMBER_MESSAGE;
  if (isEmptyChoiceLeaf(node)) return CHOICES_MESSAGE;
  return '';
}

export function hasIncompleteLeaf(node: unknown): boolean {
  return storedConditionError(node) !== '';
}
