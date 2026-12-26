import { canonicalizeJson } from './canonical-json.js';

function hasForbiddenKeysRecursive(value: unknown, depth = 0): boolean {
  if (depth > 64) return true;
  if (Array.isArray(value)) return value.some(v => hasForbiddenKeysRecursive(v, depth + 1));
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'prototype' || k === 'constructor') return true;
      if (hasForbiddenKeysRecursive(v, depth + 1)) return true;
    }
  }
  return false;
}

const ALLOWED_FORM_SCHEMA_KEYS = new Set([
  'type', 'properties', 'required', 'items', 'additionalProperties', 'description', 'title',
  'enum', 'const', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems',
  'pattern', 'format', 'default', 'examples', '$schema',
]);
const ALLOWED_SCHEMA_TYPES = new Set(['null', 'boolean', 'object', 'array', 'number', 'integer', 'string']);
const ALLOWED_SCHEMA_FORMATS = new Set(['date-time', 'uuid', 'uri']);

const SCHEMA_PATTERN_MAX_BYTES = 256;
const utf8 = new TextEncoder();

export interface SchemaPatternOptions {
  readonly allowLegacyPatterns?: boolean;
}

export type SchemaPatternIssueReason = 'unanchored' | 'quantifier_budget' | 'unsafe' | 'invalid';

export interface SchemaPatternIssue {
  readonly field: string | null;
  readonly pattern: string;
  readonly reason: SchemaPatternIssueReason;
}

export function checkSchemaPattern(
  pattern: string,
  options: SchemaPatternOptions = {},
): SchemaPatternIssueReason | null {
  const allowLegacy = options.allowLegacyPatterns === true;
  if (!pattern || utf8.encode(pattern).byteLength > SCHEMA_PATTERN_MAX_BYTES) return 'invalid';
  if (/\\[1-9]|\(\?(?:[=!]|<[=!])/.test(pattern)) return 'unsafe';
  let inClass = false;
  let escaped = false;
  let unbounded = 0;
  let branchStart = true;
  let branchAnchored = false;
  let branchUnbounded = 0;
  let branchVarCount = 0;
  let branchVarProduct = 1n;
  let totalBranchWork = 0n;
  const groups: Array<{ complex: boolean }> = [];
  let lastGroupComplex = false;
  let prevWasQuantifier = false;

  const finishBranch = (): SchemaPatternIssueReason | null => {
    let work: bigint;
    if (branchUnbounded > 0) {
      if (!branchAnchored) return 'unanchored';
      if (branchVarProduct > 64n) return 'quantifier_budget';
      work = branchVarProduct * 64n;
    } else if (branchVarCount > 0) {
      if (branchVarProduct > 4096n) return 'quantifier_budget';
      if (!branchAnchored) {
        if (branchVarProduct > 64n) {
          return branchVarCount === 1 ? 'unanchored' : 'quantifier_budget';
        }
        work = branchVarProduct * 64n;
      } else if (branchVarCount === 1) {
        work = branchVarProduct;
      } else {
        if (branchVarProduct > 1024n) return 'quantifier_budget';
        work = branchVarProduct * 4n;
      }
    } else {
      work = 1n;
    }
    totalBranchWork += work;
    if (totalBranchWork > 4096n) return 'quantifier_budget';
    branchStart = true;
    branchAnchored = false;
    branchUnbounded = 0;
    branchVarCount = 0;
    branchVarProduct = 1n;
    return null;
  };

  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (escaped) {
      escaped = false;
      lastGroupComplex = false;
      branchStart = false;
      prevWasQuantifier = false;
      continue;
    }
    if (c === '\\') {
      escaped = true;
      branchStart = false;
      prevWasQuantifier = false;
      continue;
    }
    if (c === '[') {
      inClass = true;
      branchStart = false;
      prevWasQuantifier = false;
      continue;
    }
    if (c === ']' && inClass) {
      inClass = false;
      prevWasQuantifier = false;
      continue;
    }
    if (inClass) continue;
    if (c === '^' && branchStart && groups.length === 0) {
      branchAnchored = true;
      branchStart = false;
      lastGroupComplex = false;
      prevWasQuantifier = false;
      continue;
    }
    if (c === '(') {
      groups.push({ complex: false });
      lastGroupComplex = false;
      branchStart = false;
      prevWasQuantifier = false;
      if (pattern.slice(i, i + 3) === '(?:') i += 2;
      continue;
    }
    if (c === ')') {
      const g = groups.pop();
      lastGroupComplex = g?.complex ?? true;
      if (g?.complex && groups.length) groups[groups.length - 1]!.complex = true;
      branchStart = false;
      prevWasQuantifier = false;
      continue;
    }
    if (c === '|') {
      if (groups.length) {
        groups[groups.length - 1]!.complex = true;
      } else if (!allowLegacy) {
        const err = finishBranch();
        if (err) return err;
      }
      lastGroupComplex = false;
      prevWasQuantifier = false;
      continue;
    }
    const braceMatch = c === '{' ? /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i)) : null;
    if (c === '*' || c === '+' || c === '?' || braceMatch) {
      if (c === '?' && prevWasQuantifier) {
        lastGroupComplex = false;
        branchStart = false;
        prevWasQuantifier = false;
        continue;
      }
      if (lastGroupComplex) return 'unsafe';
      if (groups.length) groups[groups.length - 1]!.complex = true;
      const isUnbounded =
        c === '*' ||
        c === '+' ||
        (braceMatch !== null && braceMatch[0].includes(',') && !braceMatch[2]);
      if (isUnbounded) {
        if (!allowLegacy && !branchAnchored) return 'unanchored';
        if (++unbounded > 1) return 'quantifier_budget';
        branchUnbounded += 1;
      } else if (!allowLegacy) {
        let span = 1n;
        if (c === '?') {
          span = 2n;
        } else if (
          braceMatch !== null &&
          braceMatch[1] !== undefined &&
          braceMatch[2] !== undefined &&
          braceMatch[2] !== ''
        ) {
          const lo = BigInt(braceMatch[1]);
          const hi = BigInt(braceMatch[2]);
          if (hi > lo) {
            const diff = hi - lo + 1n;
            span = diff > 4097n ? 4097n : diff;
          }
        }
        if (span > 1n) {
          branchVarCount += 1;
          const nextProduct = branchVarProduct * span;
          branchVarProduct = nextProduct > 4097n ? 4097n : nextProduct;
        }
      }
      if (braceMatch) i += braceMatch[0].length - 1;
      lastGroupComplex = false;
      branchStart = false;
      prevWasQuantifier = true;
      continue;
    }
    lastGroupComplex = false;
    branchStart = false;
    prevWasQuantifier = false;
  }
  if (!allowLegacy) {
    const err = finishBranch();
    if (err) return err;
  }
  try {
    new RegExp(pattern, 'u');
  } catch {
    return 'invalid';
  }
  return null;
}

export function findSchemaPatternIssue(
  schema: unknown,
  options: SchemaPatternOptions = {},
  depth = 0,
  fieldPath = '',
): SchemaPatternIssue | null {
  if (depth > 32 || !schema || typeof schema !== 'object' || Array.isArray(schema)) return null;
  const rec = schema as Record<string, unknown>;
  if (typeof rec.pattern === 'string') {
    const reason = checkSchemaPattern(rec.pattern, options);
    if (reason) {
      return {
        field: fieldPath || null,
        pattern: rec.pattern,
        reason,
      };
    }
  }
  if (rec.properties && typeof rec.properties === 'object' && !Array.isArray(rec.properties)) {
    for (const [k, v] of Object.entries(rec.properties as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'prototype' || k === 'constructor') continue;
      const next = fieldPath ? `${fieldPath}.${k}` : k;
      const issue = findSchemaPatternIssue(v, options, depth + 1, next);
      if (issue) return issue;
    }
  }
  if (rec.items && typeof rec.items === 'object' && !Array.isArray(rec.items)) {
    const next = fieldPath ? `${fieldPath}[]` : '[]';
    const issue = findSchemaPatternIssue(rec.items, options, depth + 1, next);
    if (issue) return issue;
  }
  if (rec.additionalProperties && typeof rec.additionalProperties === 'object' && !Array.isArray(rec.additionalProperties)) {
    const next = fieldPath ? `${fieldPath}.*` : '*';
    const issue = findSchemaPatternIssue(rec.additionalProperties, options, depth + 1, next);
    if (issue) return issue;
  }
  return null;
}

export function formatSchemaPatternIssue(issue: SchemaPatternIssue): string {
  const label = issue.field ? `The pattern for \`${issue.field}\`` : 'This schema pattern';
  if (issue.reason === 'unanchored') {
    if (issue.pattern.startsWith('^')) {
      return `${label} must start with ^ on every branch.`;
    }
    const example = issue.pattern.endsWith('$') ? `^${issue.pattern}` : `^${issue.pattern}$`;
    if (example.length <= 48 && checkSchemaPattern(example) === null) {
      return `${label} must start with ^, such as ${example}.`;
    }
    return `${label} must start with ^ on every branch.`;
  }
  if (issue.reason === 'quantifier_budget') {
    return `${label} has too many variable repeats. Simplify or bound the repetition.`;
  }
  if (issue.reason === 'unsafe') {
    return `${label} uses unsupported regex features such as nested repeats, lookarounds, or backreferences.`;
  }
  return `${label} is not a valid regular expression within 256 bytes.`;
}

export function matchesStaticType(value: unknown, kind: string): boolean {
  switch (kind) {
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0);
    default: return false;
  }
}

function valueSatisfiesLeafConstraints(value: unknown, rec: Record<string, unknown>, typeList: string[] | null): boolean {
  if (typeList && !typeList.some(t => matchesStaticType(value, t))) return false;
  if (typeof value === 'number') {
    if (typeof rec.minimum === 'number' && value < rec.minimum) return false;
    if (typeof rec.maximum === 'number' && value > rec.maximum) return false;
  } else if (typeof value === 'string') {
    const len = [...value].length;
    if (typeof rec.minLength === 'number' && len < rec.minLength) return false;
    if (typeof rec.maxLength === 'number' && len > rec.maxLength) return false;
  } else if (Array.isArray(value)) {
    if (typeof rec.minItems === 'number' && value.length < rec.minItems) return false;
    if (typeof rec.maxItems === 'number' && value.length > rec.maxItems) return false;
  }
  return true;
}

export function validJsonSchemaSubset(
  schema: unknown,
  depth = 0,
  requireConstrainedObjectRoot = false,
  options: SchemaPatternOptions = {},
): boolean {
  if (depth > 32 || !schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  const rec = schema as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor' || !ALLOWED_FORM_SCHEMA_KEYS.has(key)) return false;
  }
  if (depth === 0 && requireConstrainedObjectRoot) {
    if (rec.type !== 'object') return false;
    const hasProps = Boolean(rec.properties && typeof rec.properties === 'object' && !Array.isArray(rec.properties) && Object.keys(rec.properties as Record<string, unknown>).length > 0);
    const closed = rec.additionalProperties === false;
    if (!hasProps && !closed) return false;
  }
  if (rec.type !== undefined) {
    const types = Array.isArray(rec.type) ? rec.type : [rec.type];
    if (!types.length || types.some(t => typeof t !== 'string' || !ALLOWED_SCHEMA_TYPES.has(t)) || new Set(types).size !== types.length) return false;
  }
  for (const k of ['description', 'title', 'format', '$schema']) {
    if (rec[k] !== undefined && typeof rec[k] !== 'string') return false;
  }
  if (rec.format !== undefined && !ALLOWED_SCHEMA_FORMATS.has(rec.format as string)) return false;
  if (rec.pattern !== undefined) {
    if (typeof rec.pattern !== 'string' || checkSchemaPattern(rec.pattern, options) !== null) return false;
  }
  for (const k of ['minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (rec[k] !== undefined && (typeof rec[k] !== 'number' || !Number.isSafeInteger(rec[k]) || (rec[k] as number) < 0)) return false;
  }
  for (const k of ['minimum', 'maximum']) {
    if (rec[k] !== undefined && (typeof rec[k] !== 'number' || !Number.isSafeInteger(rec[k]))) return false;
  }
  for (const [lo, hi] of [['minimum', 'maximum'], ['minLength', 'maxLength'], ['minItems', 'maxItems']] as const) {
    if (typeof rec[lo] === 'number' && typeof rec[hi] === 'number' && (rec[lo] as number) > (rec[hi] as number)) return false;
  }
  const typeList = rec.type === undefined ? null : (Array.isArray(rec.type) ? rec.type : [rec.type]) as string[];
  if (rec.enum !== undefined) {
    if (!Array.isArray(rec.enum) || rec.enum.length === 0 || rec.enum.length > 100) return false;
    if (rec.enum.some(v => !valueSatisfiesLeafConstraints(v, rec, typeList))) return false;
  }
  if (Object.hasOwn(rec, 'const')) {
    if (!valueSatisfiesLeafConstraints(rec.const, rec, typeList)) return false;
    if (Array.isArray(rec.enum)) {
      const same = (a: unknown, b: unknown): boolean => {
        try { return canonicalizeJson(a) === canonicalizeJson(b); } catch { return Object.is(a, b); }
      };
      if (!rec.enum.some(v => same(v, rec.const))) return false;
    }
  }
  if (rec.required !== undefined) {
    if (!Array.isArray(rec.required) || rec.required.some(k => typeof k !== 'string' || k === '__proto__' || k === 'prototype' || k === 'constructor') || new Set(rec.required).size !== rec.required.length) return false;
    if (rec.additionalProperties === false) {
      const props = rec.properties && typeof rec.properties === 'object' && !Array.isArray(rec.properties) ? (rec.properties as Record<string, unknown>) : null;
      if (rec.required.some(k => !props || !Object.hasOwn(props, k as string))) return false;
    }
  }
  if (rec.properties !== undefined) {
    if (!rec.properties || typeof rec.properties !== 'object' || Array.isArray(rec.properties)) return false;
    for (const [k, v] of Object.entries(rec.properties as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'prototype' || k === 'constructor' || !validJsonSchemaSubset(v, depth + 1, requireConstrainedObjectRoot, options)) return false;
    }
  }
  if (rec.items !== undefined && !validJsonSchemaSubset(rec.items, depth + 1, requireConstrainedObjectRoot, options)) return false;
  if (rec.additionalProperties !== undefined && typeof rec.additionalProperties !== 'boolean' && !validJsonSchemaSubset(rec.additionalProperties, depth + 1, requireConstrainedObjectRoot, options)) return false;
  return depth > 0 || !hasForbiddenKeysRecursive(schema, 0);
}

export function validFormInputSchema(
  schema: unknown,
  depth = 0,
  options: SchemaPatternOptions = {},
): boolean {
  return validJsonSchemaSubset(schema, depth, true, options);
}
