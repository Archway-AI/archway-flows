import { canonicalizeJson } from './canonical-json.js';
import { resolveUnicode16PropertyClassFragment } from './unicode16-properties.js';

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

const SCHEMA_REGEX_CACHE_MAX_ENTRIES = 256;
const compiledSchemaRegexCache = new Map<string, RegExp | null>();

const ECMA_SYNTAX_CHARS = new Set([
  '^', '$', '\\', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '/',
]);

function isAsciiDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return ch.length === 1 && c >= 0x30 && c <= 0x39;
}

function isAsciiHexDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return ch.length === 1 && (
    (c >= 0x30 && c <= 0x39) ||
    (c >= 0x41 && c <= 0x46) ||
    (c >= 0x61 && c <= 0x66)
  );
}

function isAsciiAlpha(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return ch.length === 1 && ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a));
}

function isAsciiIdentStart(ch: string): boolean {
  return isAsciiAlpha(ch) || ch === '_';
}

function isAsciiIdentContinue(ch: string): boolean {
  return isAsciiAlpha(ch) || isAsciiDigit(ch) || ch === '_';
}

function decGt(a: string, b: string): boolean {
  const at = a.replace(/^0+/, '');
  const bt = b.replace(/^0+/, '');
  return at.length !== bt.length ? at.length > bt.length : at > bt;
}

/**
 * Validates and rewrites an ECMAScript `'u'`-flag schema regex to pinned Unicode 16.0.0
 * semantics matching `crates/flows-kernel/src/validate/ecma_regex.rs`:
 * - Exact ECMAScript `'u'` escape whitelist (supports `\cA`-`\cZ`/`\ca`-`\cz`, `\xHH`, `\uHHHH`,
 *   `\u{H+}`, `[\b]`; rejects Rust-only escapes such as `\A`, `\z`, `\Z`, `\G`, `\Q`, `\E`,
 *   `\x{...}`, and non-syntax escapes like `\-` outside `[...]`)
 * - Rewrites `\p{...}` / `\P{...}` against pinned Unicode 16.0.0 ranges (identical across
 *   Node 22, Node 24, Node 26+, and Rust/WASM `regex-syntax 0.8.12`)
 * - Rejects empty character classes `[]`/`[^]`, invalid class ranges `[\d-a]`/`[a-\d]`,
 *   lone `]`/`}`/`{`, lone surrogates, inline modifier groups `(?i:...)`, and duplicate group names
 */
function rewriteEcmaUnicode16Pattern(pattern: string): string | null {
  const chars = Array.from(pattern);
  const len = chars.length;
  let i = 0;
  let out = '';
  let inClass = false;
  let classStart = false;
  let sawCaret = false;
  let classHasAtom = false;
  let rangeState: 'start' | 'single' | 'classEsc' | 'hyphen' = 'start';
  const seenGroupNames = new Set<string>();

  const parseFixedHex = (count: number): number | null => {
    let val = 0;
    for (let k = 0; k < count; k++) {
      if (i >= len) return null;
      const ch = chars[i++]!;
      if (!isAsciiHexDigit(ch)) return null;
      val = (val << 4) | Number.parseInt(ch, 16);
    }
    return val;
  };

  const parseBracedHex = (): number | null => {
    if (i >= len || chars[i] !== '{') return null;
    i += 1;
    let sawDigit = false;
    let val = 0;
    let overflow = false;
    while (i < len) {
      const ch = chars[i++]!;
      if (ch === '}') {
        if (!sawDigit || overflow || val > 0x10ffff) return null;
        return val;
      }
      if (!isAsciiHexDigit(ch)) return null;
      sawDigit = true;
      if (val > 0x10ffff) overflow = true;
      else val = (val << 4) | Number.parseInt(ch, 16);
    }
    return null;
  };

  const parseEscape = (insideClass: boolean): { text: string; isClassEsc: boolean } | null => {
    if (i >= len) return null;
    const next = chars[i++]!;
    switch (next) {
      case 'd':
      case 'D':
      case 'w':
      case 'W':
      case 's':
      case 'S':
        return { text: `\\${next}`, isClassEsc: true };
      case 'p':
      case 'P': {
        if (i >= len || chars[i] !== '{') return null;
        i += 1;
        let spec = '';
        let closed = false;
        while (i < len) {
          const ch = chars[i++]!;
          if (ch === '}') {
            closed = true;
            break;
          }
          spec += ch;
        }
        if (!closed || !spec) return null;
        const fragment = resolveUnicode16PropertyClassFragment(spec, next === 'P');
        if (fragment === null) return null;
        return { text: insideClass ? fragment : `[${fragment}]`, isClassEsc: true };
      }
      case '0':
        if (i < len && isAsciiDigit(chars[i]!)) return null;
        return { text: '\\x00', isClassEsc: false };
      case 'c': {
        if (i >= len) return null;
        const ctrl = chars[i++]!;
        if (!isAsciiAlpha(ctrl)) return null;
        const byte = ctrl.charCodeAt(0) & 0x1f;
        return { text: `\\x${byte.toString(16).padStart(2, '0')}`, isClassEsc: false };
      }
      case 'x': {
        const byte = parseFixedHex(2);
        if (byte === null) return null;
        return { text: `\\x${byte.toString(16).padStart(2, '0')}`, isClassEsc: false };
      }
      case 'u': {
        if (i < len && chars[i] === '{') {
          const cp = parseBracedHex();
          if (cp === null || (cp >= 0xd800 && cp <= 0xdfff)) return null;
          return { text: `\\u{${cp.toString(16).toUpperCase()}}`, isClassEsc: false };
        }
        const first = parseFixedHex(4);
        if (first === null) return null;
        if (first >= 0xd800 && first <= 0xdbff) {
          if (i + 1 >= len || chars[i] !== '\\' || chars[i + 1] !== 'u') return null;
          i += 2;
          const second = parseFixedHex(4);
          if (second === null || second < 0xdc00 || second > 0xdfff) return null;
          const cp = 0x10000 + ((first - 0xd800) << 10) + (second - 0xdc00);
          return { text: `\\u{${cp.toString(16).toUpperCase()}}`, isClassEsc: false };
        }
        if (first >= 0xdc00 && first <= 0xdfff) return null;
        return { text: `\\u{${first.toString(16).toUpperCase()}}`, isClassEsc: false };
      }
      case 'f':
      case 'n':
      case 'r':
      case 't':
      case 'v':
        return { text: `\\${next}`, isClassEsc: false };
      case 'b':
        return { text: insideClass ? '\\x08' : '\\b', isClassEsc: false };
      case 'B':
        if (insideClass) return null;
        return { text: '\\B', isClassEsc: false };
      case '-':
        if (!insideClass) return null;
        return { text: '\\-', isClassEsc: false };
      default:
        if (ECMA_SYNTAX_CHARS.has(next)) {
          return { text: `\\${next}`, isClassEsc: false };
        }
        return null;
    }
  };

  while (i < len) {
    const c = chars[i++]!;
    const cp = c.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) return null;

    if (inClass) {
      if (c === '\\') {
        const esc = parseEscape(true);
        if (!esc) return null;
        if (rangeState === 'hyphen') {
          if (esc.isClassEsc) return null;
          rangeState = 'start';
        } else {
          rangeState = esc.isClassEsc ? 'classEsc' : 'single';
        }
        out += esc.text;
        classStart = false;
        classHasAtom = true;
        continue;
      }
      if (c === ']') {
        if (!classHasAtom) return null;
        inClass = false;
        classStart = false;
        sawCaret = false;
        classHasAtom = false;
        rangeState = 'start';
        out += ']';
        continue;
      }
      if (c === '^' && classStart && !sawCaret) {
        sawCaret = true;
        out += '^';
        continue;
      }
      if (c === '-') {
        if (rangeState === 'start') {
          out += '\\-';
          rangeState = 'single';
        } else if (rangeState === 'single') {
          if (i < len && chars[i] === ']') {
            out += '\\-';
            rangeState = 'start';
          } else {
            out += '-';
            rangeState = 'hyphen';
          }
        } else if (rangeState === 'classEsc') {
          if (i < len && chars[i] === ']') {
            out += '\\-';
            rangeState = 'start';
          } else {
            return null;
          }
        } else {
          out += '\\-';
          rangeState = 'start';
        }
        classStart = false;
        classHasAtom = true;
        continue;
      }
      out += c;
      rangeState = rangeState === 'hyphen' ? 'start' : 'single';
      classStart = false;
      classHasAtom = true;
      continue;
    }

    if (c === '\\') {
      const esc = parseEscape(false);
      if (!esc) return null;
      out += esc.text;
      continue;
    }
    if (c === '[') {
      inClass = true;
      classStart = true;
      sawCaret = false;
      classHasAtom = false;
      rangeState = 'start';
      out += '[';
      continue;
    }
    if (c === ']' || c === '}') return null;
    if (c === '{') {
      let inner = '';
      let closed = false;
      while (i < len) {
        const ch = chars[i++]!;
        if (ch === '}') {
          closed = true;
          break;
        }
        if (!isAsciiDigit(ch) && ch !== ',') return null;
        inner += ch;
      }
      if (!closed || !inner) return null;
      const comma = inner.indexOf(',');
      if (comma !== -1) {
        const lo = inner.slice(0, comma);
        const hi = inner.slice(comma + 1);
        if (!lo || hi.includes(',')) return null;
        if (hi && decGt(lo, hi)) return null;
      }
      out += `{${inner}}`;
      continue;
    }
    if (c === '(') {
      out += '(';
      if (i < len && chars[i] === '?') {
        i += 1;
        if (i >= len) return null;
        const kind = chars[i++]!;
        if (kind === ':') {
          out += '?:';
        } else if (kind === '<') {
          let name = '';
          let closed = false;
          while (i < len) {
            const ch = chars[i++]!;
            if (ch === '>') {
              closed = true;
              break;
            }
            name += ch;
          }
          if (
            !closed ||
            !name ||
            !isAsciiIdentStart(name[0]!) ||
            !Array.from(name).every(isAsciiIdentContinue) ||
            seenGroupNames.has(name)
          ) {
            return null;
          }
          seenGroupNames.add(name);
          out += `?<${name}>`;
        } else {
          return null;
        }
      }
      continue;
    }
    out += c;
  }
  if (inClass) return null;
  return out;
}

function compileSchemaPatternUncached(pattern: string): RegExp | null {
  const rewritten = rewriteEcmaUnicode16Pattern(pattern);
  if (rewritten === null) return null;
  try {
    return new RegExp(rewritten, 'u');
  } catch {
    return null;
  }
}

function getCompiledSchemaPattern(pattern: string): RegExp | null {
  if (compiledSchemaRegexCache.has(pattern)) {
    return compiledSchemaRegexCache.get(pattern) ?? null;
  }
  const compiled = compileSchemaPatternUncached(pattern);
  if (compiledSchemaRegexCache.size >= SCHEMA_REGEX_CACHE_MAX_ENTRIES) {
    compiledSchemaRegexCache.clear();
  }
  compiledSchemaRegexCache.set(pattern, compiled);
  return compiled;
}

function checkSchemaPatternStructure(
  pattern: string,
  allowLegacy: boolean,
): SchemaPatternIssueReason | null {
  if (!pattern || utf8.encode(pattern).byteLength > SCHEMA_PATTERN_MAX_BYTES) return 'invalid';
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
      if ((c >= '1' && c <= '9') || (c === 'k' && !inClass)) return 'unsafe';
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
      if (pattern[i + 1] === '?') {
        const next = pattern[i + 2];
        if (next === '=' || next === '!') return 'unsafe';
        if (next === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) return 'unsafe';
        if (next === ':') i += 2;
      }
      groups.push({ complex: false });
      lastGroupComplex = false;
      branchStart = false;
      prevWasQuantifier = false;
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
  return null;
}

export function compileSchemaPattern(
  pattern: string,
  options: SchemaPatternOptions = {},
): RegExp | null {
  if (checkSchemaPatternStructure(pattern, options.allowLegacyPatterns === true) !== null) {
    return null;
  }
  return getCompiledSchemaPattern(pattern);
}

export function checkSchemaPattern(
  pattern: string,
  options: SchemaPatternOptions = {},
): SchemaPatternIssueReason | null {
  const err = checkSchemaPatternStructure(pattern, options.allowLegacyPatterns === true);
  if (err !== null) return err;
  if (getCompiledSchemaPattern(pattern) === null) return 'invalid';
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
