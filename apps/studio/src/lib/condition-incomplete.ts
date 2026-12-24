export const INCOMPLETE_FIELD_MESSAGE = 'Choose a field';
export const NUMBER_MESSAGE = 'Enter a number.';
export const CHOICES_MESSAGE = 'Add at least one choice.';

type Node = Record<string, unknown>;

const NUMERIC_COMPARISONS = new Set(['gt', 'gte', 'lt', 'lte']);
const CHOICE_COMPARISONS = new Set(['in', 'not_in']);

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

export function hasIncompleteLeaf(node: unknown): boolean {
  if (!isNode(node)) return false;
  if (Array.isArray(node.children)) return node.children.some(hasIncompleteLeaf);
  return isIncompleteLeaf(node) || isEmptyNumberLeaf(node) || isEmptyChoiceLeaf(node);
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
  if (isEmptyNumberLeaf(node)) return NUMBER_MESSAGE;
  if (isEmptyChoiceLeaf(node)) return CHOICES_MESSAGE;
  return '';
}
