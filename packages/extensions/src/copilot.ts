import {
  canonicalizeJson,
  parseKernelExpr,
  PureTsFlowValidator,
  scanRawSecrets,
  simulateFlowDryRun,
  type DryRunSimulationResult,
  type FlowDefinition,
  type FlowValidationFinding,
  type FlowValidationResult,
  type FlowValidatorPort,
} from '@archwayai/flows-config';
import {
  approvalScopeOf,
  baselineWritesOf,
  findUngatedGovernedWrites,
  mentionsBaselineStep,
  replaceIdentifier,
  resolveReleasedWrites,
  type BaselineWrite,
} from './approval-preservation.js';
import { isObject, matchesJsonSchema, validateJsonSchema, type JsonSchema } from './json-schema.js';
import {
  ExtensionRegistry,
  type ConnectToolDescriptor,
  type ExtensionManifest,
  type ExtensionTrigger,
} from './manifest.js';
import { BUILTIN_ESTATE_MANIFESTS } from './manifests/index.js';
import { computeToolDigest, type PinnedConnectToolDescriptor } from './mcp-bridge.js';

export const MAX_COPILOT_PROMPT_CHARS = 4000;
export const MAX_COPILOT_CONNECT_TOOLS = 100;
export const MAX_COPILOT_WALK_DEPTH = 8;
export const MAX_COPILOT_CANDIDATE_BYTES = 256 * 1024;

export interface CopilotDraftRequest {
  readonly prompt: string;
  readonly currentFlow?: Record<string, unknown>;
  readonly connectTools?: readonly PinnedConnectToolDescriptor[];
  readonly slug?: string;
  readonly title?: string;
  readonly connectProfileSlug?: string;
}

export interface CopilotFlowDiff {
  readonly addedNodes: string[];
  readonly removedNodes: string[];
  readonly modifiedNodes: string[];
  readonly addedEdges: number;
  readonly removedEdges: number;
  readonly triggerChanged: boolean;
  readonly errorFlowChanged: boolean;
  readonly tenantChanged: boolean;
  readonly slugChanged: boolean;
  readonly pinDataChanged: boolean;
}

export interface CopilotCatalogEntry {
  readonly name: string;
  readonly extensionId?: string;
  readonly title: string;
  readonly description: string;
  readonly kind: 'query' | 'action';
  readonly appSlug: string;
  readonly inputSchema: JsonSchema;
  readonly outputSchema?: JsonSchema;
  readonly schemaHash: string;
  readonly sideEffects: 'none' | 'idempotent' | 'non_idempotent';
  readonly defaultRisk: 'low' | 'standard' | 'high';
}

export interface CopilotCatalog {
  readonly triggers: readonly (ExtensionTrigger & { readonly appSlug: string })[];
  readonly tools: ReadonlyMap<string, CopilotCatalogEntry>;
}

export type CopilotProviderResult =
  | { readonly ok: true; readonly definition: Record<string, unknown>; readonly summary?: string }
  | { readonly ok: false; readonly error: string };

export type CopilotProvider = (input: {
  readonly prompt: string;
  readonly currentFlow?: Record<string, unknown>;
  readonly catalog: CopilotCatalog;
  readonly slug?: string;
  readonly connectProfileSlug?: string;
  readonly requireApprovalForWrites?: boolean;
}) => Promise<CopilotProviderResult> | CopilotProviderResult;

export interface CopilotDraftOptions {
  readonly manifests?: readonly ExtensionManifest[];
  readonly validator?: FlowValidatorPort;
  readonly provider?: CopilotProvider;
  readonly allowLiveOverrides?: boolean;
}

export type CopilotDraftResult =
  | {
      readonly ok: true;
      readonly mode: 'deterministic' | 'llm';
      readonly summary: string;
      readonly definition: FlowDefinition;
      readonly validation: FlowValidationResult;
      readonly simulation: DryRunSimulationResult;
      readonly diff: CopilotFlowDiff;
      readonly usedTools: string[];
    }
  | {
      readonly ok: false;
      readonly code:
        | 'invalid_request'
        | 'raw_secrets_forbidden'
        | 'copilot_provider_failed'
        | 'copilot_validation_failed';
      readonly error: string;
      readonly findings?: readonly FlowValidationFinding[];
    };

export const COPILOT_SLUG_RE = /^[a-z][a-z0-9-]{1,62}$/;
export const COPILOT_PROFILE_RE = /^[a-z][a-z0-9_-]{1,62}$/;
const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SAFE_EXPR_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const COPILOT_PURE_NODE_TYPES: readonly string[] = [
  'branch',
  'switch',
  'merge',
  'wait',
  'hold_until',
  'transform',
  'split_out',
  'aggregate',
  'sort',
  'limit',
  'dedupe',
  'compare_datasets',
  'for_each',
  'parallel',
  'noop',
  'stop_and_error',
  'respond_to_webhook',
  'code',
];
export const COPILOT_CATALOG_NODE_TYPES: readonly string[] = ['connect_tool', 'query', 'refresh_entity'];

const ALLOWED_PURE_COPILOT_TYPES = new Set(COPILOT_PURE_NODE_TYPES);
const CATALOG_TOOL_TYPES = new Set(COPILOT_CATALOG_NODE_TYPES);

function isSafeExprKey(key: string): boolean {
  return SAFE_EXPR_KEY_RE.test(key) && !FORBIDDEN_KEYS.has(key);
}

function isExprObject(value: unknown): value is { $expr: string } {
  return isObject(value) && Object.keys(value).length === 1 && typeof value.$expr === 'string';
}

const NEGATION_HEAD_INNER =
  "never|do\\s+not|don't|does\\s+not|doesn't|did\\s+not|didn't|must\\s+not|mustn't|should\\s+not|shouldn't|will\\s+not|won't|cannot|can't";
const APPROVAL_TARGET =
  '(?:(?:human\\s+)?approv(?:e|ed|als?)|manual\\s+reviews?|human\\s+reviews?|human\\s+sign[\\s-]?offs?|(?:action\\s+)?ledgers?)';
const BYPASS_VERB =
  '(?:skip|omit|bypass|drop|remove|forgo|avoid|(?:proceed|run|execute|act|continue|go\\s+ahead)\\s+without)';
const NEGATION_STRIP_HEAD_RE = new RegExp(
  `\\b(?:${NEGATION_HEAD_INNER}|without|no need to|avoid|skip|not to)\\b`,
  'i',
);
const NEGATION_HEAD_RE = new RegExp(`\\b(?:${NEGATION_HEAD_INNER})\\b`);
const WITHOUT_HEAD_RE = /\b(?:without|unless|until|before)\b/;
const BYPASS_VERB_RE = new RegExp(`\\b${BYPASS_VERB}\\b`);
const APPROVAL_TARGET_GLOBAL_RE = new RegExp(`\\b${APPROVAL_TARGET}\\b`, 'g');
const EXPLICIT_APPROVAL_REQUEST_RE = new RegExp(
  `\\b(?:require|requires|requiring|need|needs|with|add|include|enforce|use|gate\\s+(?:behind|on|with)|wait\\s+for|get|obtain|request)\\s+(?:an?\\s+)?(?:[a-z0-9_'-]+\\s+){0,4}${APPROVAL_TARGET}\\b`,
  'g',
);
const PASSIVE_APPROVAL_REQUEST_RE = new RegExp(
  `\\b${APPROVAL_TARGET}\\s+(?:is|are|must\\s+be|should\\s+be|shall\\s+be|remains?)\\s+(?:required|needed|mandatory|enforced|necessary|enabled)\\b|\\bmust\\s+(?:be\\s+approved|get\\s+${APPROVAL_TARGET}|have\\s+${APPROVAL_TARGET})\\b`,
  'g',
);
const NEGATED_PASSIVE_APPROVAL_RE = new RegExp(
  `\\b${APPROVAL_TARGET}\\s+(?:is|are|should\\s+be|must\\s+be)\\s+(?:not|never)\\s+(?:required|needed|mandatory|enforced|necessary|enabled)\\b`,
  'gi',
);
const DOTTED_ABBREV_RE = /(?:^|[\s(,/"'])(?:[a-z]\.){2,}$/;
const COMMON_ABBREV_RE =
  /(?:^|[\s(,/"'])(?:etc|vs|mr|mrs|ms|dr|prof|inc|ltd|corp|co|dept|approx|est|min|max|no|fig|vol|st|jr|sr|eg|ie)\.$/;
const CONTRAST_SPLIT_RE = /\b(?:but|instead|yet|whereas|while)\b|,\s*however\s*,/i;
const STEP_CLAUSE_SPLIT_RE =
  /\b(?:but|instead|yet|whereas|while)\b|,\s*however\s*,|,\s*(?:then|next|afterwards|finally)\b/i;

const CONDITION_RESUME_AFTER_NEG_RE =
  /,\s*and\s+(?=(?:require|requires|ensure|ensures|only|if|when|where|verify|verifies|check|checks)\b)/i;

function stripQuotedDataArgs(text: string): string {
  const normalized = text.replace(/[\u201c\u201d]/g, '"');
  const sqBody = "(?:[^'\\u2019\\r\\n!?;.]|\\.(?!\\s)|(?:'|\\u2019)(?=[A-Za-z0-9])){1,128}";
  const quoted = `(?:"[^"\\r\\n]{1,128}"|(?:'|\\u2018)${sqBody}(?:'|\\u2019)(?=$|[^A-Za-z0-9]))`;
  const forwardRe = new RegExp(
    `\\b(tag|label|note|comment|subject|title|slug|channel|reason|text|body|message|description|summary)(\\s+(?:of|named|called|is|saying|reading|with)\\s+|\\s*[:=]\\s*|\\s+)${quoted}`,
    'gi',
  );
  const reverseRe = new RegExp(
    `(^|[^A-Za-z0-9])${quoted}\\s+(tag|label|note|comment|text|body|message)\\b`,
    'gi',
  );
  return normalized.replace(forwardRe, '$1 ').replace(reverseRe, '$1 $2');
}

function isInsideNegatedList(before: string): boolean {
  const negMatches = [...before.matchAll(new RegExp(`\\b(?:${NEGATION_HEAD_INNER})\\b`, 'gi'))];
  if (negMatches.length === 0) return false;
  const lastNeg = negMatches[negMatches.length - 1]!;
  const tail = before.slice(lastNeg.index ?? 0);
  if (tail.includes(':')) return true;
  const withoutTrailingAnd = tail.replace(/,\s*and\s*$/i, '').trim();
  if (/\bneither\b/i.test(withoutTrailingAnd)) {
    return true;
  }
  if (/(?:,|\s)\bor\s+[^,]+$/i.test(withoutTrailingAnd)) return false;
  return withoutTrailingAnd.includes(',');
}

function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === ';' || ch === '!' || ch === '?') {
      sentences.push(text.slice(start, i));
      start = i + 1;
      continue;
    }
    if (ch === '.') {
      const next = text[i + 1];
      if (next !== undefined && !/\s/.test(next)) continue;
      const upToDot = text.slice(Math.max(start, i - 24), i + 1).toLowerCase();
      if (DOTTED_ABBREV_RE.test(upToDot) || COMMON_ABBREV_RE.test(upToDot)) continue;
      sentences.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (start <= text.length) {
    sentences.push(text.slice(start));
  }
  return sentences;
}

function splitContrastClauses(sentence: string): string[] {
  return sentence.split(CONTRAST_SPLIT_RE);
}

function splitParentheticalSegments(text: string): string[] {
  const builders: string[] = [''];
  const segments: string[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '(') {
      builders[builders.length - 1] += ' ';
      builders.push('');
    } else if (ch === ')' && builders.length > 1) {
      segments.push(builders.pop()!);
    } else {
      builders[builders.length - 1] += ch;
    }
  }
  while (builders.length > 0) {
    segments.push(builders.pop()!);
  }
  return segments;
}

function processParentheticalsForAffirmative(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '(') {
      let depth = 1;
      let j = i + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === '(') depth += 1;
        else if (text[j] === ')') depth -= 1;
        j += 1;
      }
      const inner = depth === 0 ? text.slice(i + 1, j - 1) : text.slice(i + 1);
      if (NEGATION_STRIP_HEAD_RE.test(inner)) {
        out += ' ';
      } else {
        out += ` ${processParentheticalsForAffirmative(inner)} `;
      }
      i = j;
    } else if (text[i] === ')') {
      out += ' ';
      i += 1;
    } else {
      out += text[i]!;
      i += 1;
    }
  }
  return out;
}

function stripNegatedClauses(prompt: string): string {
  const base = processParentheticalsForAffirmative(prompt.replace(/[\u2018\u2019]/g, "'")).replace(/\s+/g, ' ');
  const kept: string[] = [];
  for (const sentence of splitSentences(base)) {
    for (const clause of sentence.split(STEP_CLAUSE_SPLIT_RE)) {
      const idx = clause.search(NEGATION_STRIP_HEAD_RE);
      if (idx === -1) {
        if (clause.trim()) kept.push(clause.trim());
      } else {
        const before = clause.slice(0, idx).trim();
        if (before) kept.push(before);
      }
    }
  }
  return kept.join(' ');
}

function stripNegatedForConditions(prompt: string): string {
  const base = processParentheticalsForAffirmative(prompt.replace(/[\u2018\u2019]/g, "'")).replace(/\s+/g, ' ');
  const kept: string[] = [];
  for (const sentence of splitSentences(base)) {
    for (const clause of sentence.split(STEP_CLAUSE_SPLIT_RE)) {
      let remaining = clause;
      while (remaining.trim()) {
        const idx = remaining.search(NEGATION_STRIP_HEAD_RE);
        if (idx === -1) {
          kept.push(remaining.trim());
          break;
        }
        const before = remaining.slice(0, idx).trim();
        if (before) kept.push(before);
        const afterNeg = remaining.slice(idx);
        const resumeMatch = CONDITION_RESUME_AFTER_NEG_RE.exec(afterNeg);
        const beforeResume = resumeMatch ? afterNeg.slice(0, resumeMatch.index).trim() : '';
        const looksLikeNegatedList =
          beforeResume.includes(':') ||
          /\b(?:any|none|all)\s+of\b|\bneither\b|\bthese\s+(?:[a-z0-9]+\s+)?(?:actions?|steps?|operations?)\b/i.test(beforeResume);
        if (resumeMatch && !looksLikeNegatedList && beforeResume.split(/\s+/).length >= 3) {
          remaining = afterNeg.slice(resumeMatch.index + resumeMatch[0].length);
        } else {
          break;
        }
      }
    }
  }
  return kept.join(' ');
}

function lastApprovalTargetIndex(sentence: string): number {
  let lastIdx = -1;
  APPROVAL_TARGET_GLOBAL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = APPROVAL_TARGET_GLOBAL_RE.exec(sentence)) !== null) {
    lastIdx = match.index;
  }
  return lastIdx;
}

function segmentRequiresApproval(segment: string): boolean {
  const normalized = segment.replace(/\s+/g, ' ');
  for (const sentence of splitSentences(normalized)) {
    const lastTargetIdx = lastApprovalTargetIndex(sentence);
    if (lastTargetIdx === -1) continue;
    const withoutIdx = sentence.search(WITHOUT_HEAD_RE);
    if (withoutIdx !== -1 && lastTargetIdx > withoutIdx) {
      return true;
    }
    const negIdx = sentence.search(NEGATION_HEAD_RE);
    if (negIdx !== -1) {
      const bypassIdx = sentence.slice(negIdx).search(BYPASS_VERB_RE);
      if (bypassIdx !== -1 && lastTargetIdx > negIdx + bypassIdx) {
        return true;
      }
    }
    for (const reqRe of [EXPLICIT_APPROVAL_REQUEST_RE, PASSIVE_APPROVAL_REQUEST_RE]) {
      reqRe.lastIndex = 0;
      let reqMatch: RegExpExecArray | null;
      while ((reqMatch = reqRe.exec(sentence)) !== null) {
        const before = sentence.slice(0, reqMatch.index);
        if (isInsideNegatedList(before)) continue;
        const localPrefix = before.split(/(?:,|;|\band\b|\bbut\b)/).pop() ?? '';
        if (!NEGATION_HEAD_RE.test(localPrefix) && !/\b(?:no\s+need\s+to|not\s+to|avoid|skip|without)\b/.test(localPrefix)) {
          return true;
        }
      }
    }
  }
  const affirmative = stripNegatedClauses(normalized.replace(NEGATED_PASSIVE_APPROVAL_RE, ' ')).toLowerCase();
  return /\b(approv(?:e|als?)|human|manual reviews?|ledgers?)\b/.test(affirmative);
}

function promptRequiresApprovalInText(text: string): boolean {
  const base = text.replace(/[\u2018\u2019]/g, "'").toLowerCase();
  for (const segment of splitParentheticalSegments(base)) {
    if (segmentRequiresApproval(segment)) {
      return true;
    }
  }
  return false;
}

function promptRequiresApproval(prompt: string): boolean {
  return promptRequiresApprovalInText(prompt) || promptRequiresApprovalInText(stripQuotedDataArgs(prompt));
}

const APPROVAL_CHANGE_LEAD =
  "(?:(?:please|kindly|just|also|now|then|so|can|could|would|you|we|i|i'd|want|need|like|to|let's|should|go\\s+ahead\\s+and|(?:update|change|edit|modify)\\s+(?:the|this|my)\\s+(?:flow|workflow)|it)\\s+)*";
const APPROVAL_CHANGE_SUFFIX =
  '(?:\\s+(?:step|node|gate|requirement|check|stage|block)s?)?' +
  '(?!\\s+(?:from|in)\\s+(?:[a-z]+\\s+){0,3}(?:title|name|description|summary|label|text|message|note|comment|tag)s?\\b)' +
  '(?=\\s*$|\\s+(?:for|from|before|on|in|when|if|so|to|entirely|completely|altogether|now|please|since|because|as)\\b)';
const APPROVAL_CHANGE_TARGET_RE = new RegExp(
  `^(?:(?:the|any|all|every|this|that|our|its|existing|current|mandatory|required|manual|human)\\s+)*${APPROVAL_TARGET}${APPROVAL_CHANGE_SUFFIX}`,
);
const NAMED_APPROVAL_CHANGE_TARGET_RE = new RegExp(
  `^(?:(?!(?:for|from|before|after|on|in|of|to|with|without|that|until|needs?)\\b)[a-z0-9_.:-]+\\s+){1,8}${APPROVAL_TARGET}${APPROVAL_CHANGE_SUFFIX}`,
);
const APPROVAL_REMOVAL_VERB_RE = new RegExp(
  `^${APPROVAL_CHANGE_LEAD}(?:(?:remove|bypass|skip|drop|delete|omit|disable|eliminate|get\\s+rid\\s+of|turn\\s+off)s?|no\\s+longer\\s+(?:require|need)s?)\\s+`,
);
const APPROVAL_NOT_REQUIRED_RE = new RegExp(
  `^${APPROVAL_CHANGE_LEAD}(?:the\\s+)?${APPROVAL_TARGET}\\s+is\\s+(?:no\\s+longer|not)\\s+(?:required|needed|necessary)\\s*$`,
);
const APPROVAL_RETENTION_RE =
  /\b(?:keep(?:s|ing)?|leav(?:e|es|ing)|preserv(?:e|es|ing)|retain(?:s|ing)?|except(?:ing)?|(?:apart|aside)\s+from|other\s+than|never\s*mind|not\s+yet|don'?t|do\s+not|not\s+the|as\s+needed)\b/i;
const APPROVAL_WITHHELD_CLAUSE_RE =
  /\b(?:not|cannot|never|no|nor|none|still|stays?|remains?|ones?|just|maybe|perhaps|later)\b|n't\b|\b(?:cancel|undo|scratch|ignore|forget)\s+(?:that|this|it)\b/;
const APPROVAL_QUESTION_RE =
  /(?:^|[.;!:,(]\s*|\b(?:and|then|but|so|also)\s+)(?:please\s+)?(?:should|can|could|would|shall|may)\s+(?:we|i|it)\b/;
const APPROVAL_CONDITION_RE = new RegExp(
  [
    '\\b(?:if|when|whenever|unless|until|except|excluding|only|where|once|while|provided|assuming|in\\s+case|as\\s+long\\s+as)\\b',
    '\\b(?:under|over|above|below|less\\s+than|fewer\\s+than|more\\s+than|greater\\s+than|at\\s+least|at\\s+most|between|exceeds?|exceeding)\\b',
    '[$\u20ac\u00a3<>%]',
    '(?:^|[.;!:,(]\\s*|\\b(?:and|but)\\s+)(?:(?:just|also|mostly|mainly)\\s+)?(?:for|on|in|during|at|with|by|after|before|from)\\b',
  ].join('|'),
);

function approvalRemovalSubject(directive: string, gateIds: readonly string[], baseline: readonly BaselineWrite[]): string | null {
  if (APPROVAL_NOT_REQUIRED_RE.test(directive)) return '';
  const verb = APPROVAL_REMOVAL_VERB_RE.exec(directive);
  if (!verb) return null;
  const subject = directive.slice(verb[0].length);
  const generic = gateIds.reduce((text, id) => replaceIdentifier(text, id, 'approval'), subject);
  const scope = approvalScopeOf(subject, baseline);
  if (APPROVAL_CHANGE_TARGET_RE.test(generic)) return scope;
  return NAMED_APPROVAL_CHANGE_TARGET_RE.test(generic) && resolveReleasedWrites(scope, baseline).length > 0 ? scope : null;
}

function extractApprovalRemoval(
  prompt: string,
  baseline: readonly BaselineWrite[],
): { readonly released: ReadonlySet<BaselineWrite>; readonly remainder: string } {
  const released = new Set<BaselineWrite>();
  const gates = baseline.flatMap(write => write.gates);
  const names = new Set([...baseline, ...gates].flatMap(({ names: known }) => known));
  const unquoted = prompt
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .toLowerCase()
    .replace(/"[^"]*"|`[^`]*`|(?<![a-z0-9])'[^'\n]*'(?![a-z0-9])/g, quoted => {
      const inner = quoted.slice(1, -1).trim();
      return names.has(inner) ? ` ${inner.replace(/[^\p{L}\p{N}_-]+/gu, '_')} ` : ' quoted ';
    })
    .replace(/\s*\n\s*/g, '; ');
  if (
    prompt.includes('?') ||
    /["`]/.test(unquoted) ||
    APPROVAL_RETENTION_RE.test(prompt.replace(/[\u2018\u2019]/g, "'")) ||
    APPROVAL_QUESTION_RE.test(unquoted) ||
    APPROVAL_CONDITION_RE.test(unquoted)
  ) {
    return { released, remainder: prompt };
  }
  const gateIds = [...new Set(gates.map(gate => gate.id))];
  let requested = false;
  const kept: string[] = [];
  for (const segment of splitParentheticalSegments(unquoted)) {
    for (const sentence of splitSentences(segment)) {
      for (const clause of splitContrastClauses(sentence)) {
        const parts: string[] = [];
        for (const part of clause.split(/,|\b(?:and|then)\b/)) {
          const directive = part.replace(/\s+/g, ' ').trim();
          const subject = approvalRemovalSubject(directive, gateIds, baseline);
          if (subject !== null) {
            requested = true;
            for (const write of resolveReleasedWrites(subject, baseline)) released.add(write);
            continue;
          }
          if (APPROVAL_WITHHELD_CLAUSE_RE.test(directive) || mentionsBaselineStep(directive, baseline)) {
            return { released: new Set(), remainder: prompt };
          }
          parts.push(part);
        }
        kept.push(parts.join(','));
      }
    }
  }
  return { released, remainder: requested ? kept.join('; ') : prompt };
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(token => token.length >= 2),
  );
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'when', 'that', 'this', 'from', 'into', 'then',
  'after', 'before', 'only', 'just', 'run', 'flow', 'use', 'using', 'still',
  'are', 'was', 'were', 'has', 'have', 'not', 'but', 'all', 'any', 'can', 'will',
]);

function meaningfulWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(token => token.length >= 2 && !STOP_WORDS.has(token));
}

function scoreOverlap(tokens: ReadonlySet<string>, candidateText: string): number {
  const words = meaningfulWords(candidateText);
  let score = 0;
  for (const word of new Set(words)) {
    if (tokens.has(word)) {
      score += word.length >= 5 ? 3 : 2;
    } else {
      for (const token of tokens) {
        if (STOP_WORDS.has(token)) continue;
        if (token.length >= 4 && word.length >= 4 && (word.startsWith(token) || token.startsWith(word))) {
          score += 1;
          break;
        }
      }
    }
  }
  return score;
}

function slugFromPrompt(prompt: string): string {
  const base = prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  const candidate = base && /^[a-z]/.test(base) ? base : `flow-${base || 'draft'}`;
  return candidate.length >= 2 ? candidate.slice(0, 62).replace(/-+$/, '') : 'copilot-flow';
}

function titleFromPrompt(prompt: string): string {
  const cleaned = prompt.trim().replace(/\s+/g, ' ');
  if (cleaned.length <= 64) return cleaned;
  return `${cleaned.slice(0, 61).trimEnd()}...`;
}

function sampleForSchema(schema: JsonSchema | undefined, depth = 0): unknown {
  if (!schema || depth > 4) return 'sample';
  if (schema.default !== undefined) return structuredClone(schema.default);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return structuredClone(schema.enum[0]);
  if (schema.type === 'boolean') return true;
  if (schema.type === 'integer') return typeof schema.minimum === 'number' ? Math.ceil(schema.minimum) : 1;
  if (schema.type === 'number') return typeof schema.minimum === 'number' ? schema.minimum : 1;
  if (schema.type === 'array') return [];
  if (schema.type === 'object' || schema.properties) {
    const out: Record<string, unknown> = {};
    for (const [key, prop] of Object.entries(schema.properties ?? {})) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      out[key] = sampleForSchema(prop, depth + 1);
    }
    return out;
  }
  const format = (schema as Record<string, unknown>).format;
  if (format === 'email') return 'sample@example.com';
  if (format === 'uri' || format === 'url') return 'https://example.com';
  if (format === 'date-time') return '2026-01-01T00:00:00Z';
  const minLength = (schema as Record<string, unknown>).minLength;
  if (typeof minLength === 'number' && minLength > 6) return 's'.repeat(Math.min(minLength, 32));
  return 'sample';
}

const COPILOT_REQUIRED_ANNOTATION_KEYS = [
  'readOnlyHint',
  'destructiveHint',
  'idempotentHint',
  'openWorldHint',
] as const;
const COPILOT_ALLOWED_ANNOTATION_KEYS = new Set<string>(COPILOT_REQUIRED_ANNOTATION_KEYS);

export function validateCopilotConnectToolDescriptor(raw: unknown): string | null {
  if (!isObject(raw) || typeof raw.name !== 'string' || !TOOL_NAME_RE.test(raw.name)) {
    return 'Invalid Connect tool descriptor name';
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    return `Invalid description for Connect tool ${raw.name}`;
  }
  if (!isObject(raw.annotations)) {
    return `Missing or invalid annotations for Connect tool ${raw.name}`;
  }
  for (const [k, v] of Object.entries(raw.annotations)) {
    if (!COPILOT_ALLOWED_ANNOTATION_KEYS.has(k) || typeof v !== 'boolean') {
      return `Invalid annotation "${k}" for Connect tool ${raw.name}`;
    }
  }
  for (const reqKey of COPILOT_REQUIRED_ANNOTATION_KEYS) {
    if (typeof raw.annotations[reqKey] !== 'boolean') {
      return `Incomplete annotations for Connect tool ${raw.name}: missing ${reqKey}`;
    }
  }
  if (raw.annotations.readOnlyHint === true && raw.annotations.destructiveHint === true) {
    return `Contradictory annotations for Connect tool ${raw.name}: readOnlyHint and destructiveHint cannot both be true`;
  }
  if (!validateJsonSchema(raw.inputSchema)) {
    return `Invalid inputSchema for Connect tool ${raw.name}`;
  }
  if (raw.outputSchema !== undefined && !validateJsonSchema(raw.outputSchema)) {
    return `Invalid outputSchema for Connect tool ${raw.name}`;
  }
  return null;
}

export function isValidCopilotConnectTool(raw: unknown): raw is PinnedConnectToolDescriptor {
  return validateCopilotConnectToolDescriptor(raw) === null;
}

export function buildCopilotToolCatalog(
  manifests: readonly ExtensionManifest[] = BUILTIN_ESTATE_MANIFESTS as unknown as readonly ExtensionManifest[],
  connectTools: readonly PinnedConnectToolDescriptor[] = [],
  options?: { readonly allowLiveOverrides?: boolean },
): CopilotCatalog {
  const registry = new ExtensionRegistry();
  for (const manifest of manifests) {
    const registered = registry.register(manifest);
    if (!registered.ok) {
      throw new Error(`Invalid or conflicting extension manifest: ${registered.findings.map(f => f.message).join('; ')}`);
    }
  }
  const triggers: (ExtensionTrigger & { readonly appSlug: string })[] = [];
  for (const manifest of registry.listManifests()) {
    for (const trigger of manifest.triggers) {
      triggers.push({ ...trigger, appSlug: manifest.appSlug });
    }
  }
  const tools = new Map<string, CopilotCatalogEntry>();
  const descriptors: Record<string, ConnectToolDescriptor> = registry.exportConnectToolDescriptors();
  for (const [name, desc] of Object.entries(descriptors)) {
    tools.set(name, {
      name,
      extensionId: desc.extensionId,
      title: desc.description || name,
      description: desc.description,
      kind: desc.kind,
      appSlug: desc.appSlug,
      inputSchema: desc.inputSchema,
      outputSchema: desc.outputSchema,
      schemaHash: desc.schemaHash,
      sideEffects: desc.sideEffects,
      defaultRisk: desc.defaultRisk,
    });
  }
  const sideEffectRank = (value: 'none' | 'idempotent' | 'non_idempotent'): number =>
    value === 'non_idempotent' ? 2 : value === 'idempotent' ? 1 : 0;
  const riskRank = (value: 'low' | 'standard' | 'high'): number =>
    value === 'high' ? 2 : value === 'standard' ? 1 : 0;
  const seenConnectTools = new Set<string>();
  for (const raw of connectTools) {
    const descriptorError = validateCopilotConnectToolDescriptor(raw);
    if (descriptorError) {
      throw new Error(descriptorError);
    }
    if (seenConnectTools.has(raw.name) || (options?.allowLiveOverrides !== true && tools.has(raw.name))) {
      throw new Error(`Duplicate Connect tool name: ${raw.name}`);
    }
    seenConnectTools.add(raw.name);
    const inputSchema = raw.inputSchema as JsonSchema;
    const outputSchema = raw.outputSchema as JsonSchema | undefined;
    const pinned: PinnedConnectToolDescriptor = {
      name: raw.name,
      ...(raw.description !== undefined ? { description: raw.description } : {}),
      inputSchema,
      ...(outputSchema ? { outputSchema } : {}),
      ...(raw.annotations ? { annotations: raw.annotations } : {}),
    };
    const readOnly = raw.annotations?.readOnlyHint === true;
    const destructive = raw.annotations?.destructiveHint === true;
    const idempotent = raw.annotations?.idempotentHint === true;
    const liveSideEffects: 'none' | 'idempotent' | 'non_idempotent' = readOnly
      ? 'none'
      : destructive
        ? 'non_idempotent'
        : idempotent
          ? 'idempotent'
          : 'non_idempotent';
    const liveRisk: 'low' | 'standard' | 'high' = destructive ? 'high' : readOnly ? 'low' : 'standard';
    const existing = tools.get(raw.name);
    const effectiveSideEffects =
      existing && sideEffectRank(existing.sideEffects) > sideEffectRank(liveSideEffects)
        ? existing.sideEffects
        : liveSideEffects;
    const effectiveRisk =
      existing && riskRank(existing.defaultRisk) > riskRank(liveRisk)
        ? existing.defaultRisk
        : liveRisk;
    const effectiveKind: 'query' | 'action' =
      existing?.kind === 'action' || effectiveSideEffects !== 'none' ? 'action' : 'query';
    const liveHash = computeToolDigest(pinned);
    const effectiveOutputSchema =
      outputSchema ?? (existing && liveHash === existing.schemaHash ? existing.outputSchema : undefined);
    tools.set(raw.name, {
      name: raw.name,
      ...(existing?.extensionId ? { extensionId: existing.extensionId } : {}),
      title: pinned.description || existing?.title || raw.name,
      description: pinned.description ?? existing?.description ?? raw.name,
      kind: effectiveKind,
      appSlug: existing?.appSlug ?? 'connect',
      inputSchema,
      ...(effectiveOutputSchema ? { outputSchema: effectiveOutputSchema } : {}),
      schemaHash: liveHash,
      sideEffects: effectiveSideEffects,
      defaultRisk: effectiveRisk,
    });
  }
  return { triggers, tools };
}

export function computeFlowDiff(
  previous: Record<string, unknown> | undefined,
  next: Record<string, unknown>,
): CopilotFlowDiff {
  const prevNodesRaw = Array.isArray(previous?.nodes) ? previous.nodes : [];
  const nextNodesRaw = Array.isArray(next.nodes) ? next.nodes : [];
  const prevMap = new Map<string, string>();
  const nextMap = new Map<string, string>();
  for (const node of prevNodesRaw) {
    if (isObject(node) && typeof node.id === 'string') {
      prevMap.set(node.id, canonicalizeJson(node));
    }
  }
  for (const node of nextNodesRaw) {
    if (isObject(node) && typeof node.id === 'string') {
      nextMap.set(node.id, canonicalizeJson(node));
    }
  }
  const addedNodes: string[] = [];
  const removedNodes: string[] = [];
  const modifiedNodes: string[] = [];
  for (const [id, serialized] of nextMap) {
    if (!prevMap.has(id)) addedNodes.push(id);
    else if (prevMap.get(id) !== serialized) modifiedNodes.push(id);
  }
  for (const id of prevMap.keys()) {
    if (!nextMap.has(id)) removedNodes.push(id);
  }
  const edgeKeys = (raw: unknown): Set<string> => {
    const out = new Set<string>();
    if (!Array.isArray(raw)) return out;
    for (const edge of raw) {
      if (isObject(edge) && typeof edge.from === 'string' && typeof edge.to === 'string') {
        out.add(`${edge.from}:${typeof edge.port === 'string' ? edge.port : 'out'}->${edge.to}`);
      }
    }
    return out;
  };
  const prevEdges = edgeKeys(previous?.edges);
  const nextEdges = edgeKeys(next.edges);
  let addedEdges = 0;
  let removedEdges = 0;
  for (const key of nextEdges) if (!prevEdges.has(key)) addedEdges += 1;
  for (const key of prevEdges) if (!nextEdges.has(key)) removedEdges += 1;
  const triggerChanged =
    !previous || canonicalizeJson(previous.trigger ?? null) !== canonicalizeJson(next.trigger ?? null);
  const errorFlowChanged =
    Boolean(previous) &&
    canonicalizeJson(previous?.errorFlowSlug ?? null) !== canonicalizeJson(next.errorFlowSlug ?? null);
  const tenantChanged =
    Boolean(previous) &&
    canonicalizeJson(previous?.tenant ?? null) !== canonicalizeJson(next.tenant ?? null);
  const slugChanged = Boolean(previous) && previous?.slug !== next.slug;
  const pinDataChanged =
    Boolean(previous) &&
    canonicalizeJson(previous?.pinData ?? {}) !== canonicalizeJson(next.pinData ?? {});
  return {
    addedNodes: addedNodes.sort(),
    removedNodes: removedNodes.sort(),
    modifiedNodes: modifiedNodes.sort(),
    addedEdges,
    removedEdges,
    triggerChanged,
    errorFlowChanged,
    tenantChanged,
    slugChanged,
    pinDataChanged,
  };
}

const DATA_ONLY_KEYS = new Set([
  'args', 'params', 'query', 'input', 'output', 'condition', 'filter',
  'outputSchema', 'inputSchema', 'governedArgs', 'pinData', 'ui', 'headers', 'mapping', 'template',
]);

function isFlowNodeObject(value: Record<string, unknown>): boolean {
  return typeof value.id === 'string' && typeof value.type === 'string';
}

function walkContainerValue(
  value: unknown,
  path: string,
  depth: number,
  findings: FlowValidationFinding[],
  allNodes: Array<{ node: Record<string, unknown>; path: string }>,
): void {
  if (value === undefined || value === null || typeof value !== 'object') return;
  if (depth > MAX_COPILOT_WALK_DEPTH) {
    findings.push({
      rule: 'COPILOT_MAX_DEPTH_EXCEEDED',
      severity: 'error',
      path,
      message: `Flow nesting exceeds maximum schema-lock depth of ${MAX_COPILOT_WALK_DEPTH}`,
    });
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      walkContainerValue(value[i], `${path}[${i}]`, depth + 1, findings, allNodes);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  if (isFlowNodeObject(obj)) {
    allNodes.push({ node: obj, path });
  }
  const isEmbeddedFlowEnvelope = typeof obj.schema === 'string' && Array.isArray(obj.nodes);
  for (const [key, child] of Object.entries(obj)) {
    if (DATA_ONLY_KEYS.has(key) || child === undefined || child === null || typeof child !== 'object') continue;
    if (isEmbeddedFlowEnvelope && key === 'trigger') continue;
    walkContainerValue(child, `${path}.${key}`, depth + 1, findings, allNodes);
  }
}

function resolveApprovalBindingField(
  node: Record<string, unknown>,
  primary: string,
  aliases: readonly string[],
): { ok: true; value: string | undefined } | { ok: false; message: string } {
  const input = isObject(node.input) ? node.input : {};
  const found: string[] = [];
  const collect = (raw: unknown) => {
    if (raw === undefined) return;
    if (typeof raw !== 'string' || !raw.trim()) {
      found.push('__INVALID__');
      return;
    }
    found.push(raw);
  };
  collect(node[primary]);
  collect(input[primary]);
  for (const alias of aliases) collect(input[alias]);
  if (found.includes('__INVALID__')) {
    return { ok: false, message: `Approval ${primary} must be a non-empty string` };
  }
  const unique = [...new Set(found)];
  if (unique.length > 1) {
    return { ok: false, message: `Conflicting approval ${primary} bindings between node and input` };
  }
  return { ok: true, value: unique[0] };
}

function resolveApprovalGovernedArgs(
  node: Record<string, unknown>,
): { ok: true; value: unknown; canonical: string } | { ok: false; rule: string; message: string } {
  const input = isObject(node.input) ? node.input : undefined;
  const candidates: Array<{ raw: unknown; canonical: string }> = [];
  const collect = (raw: unknown): string | null => {
    if (raw === undefined) return null;
    if (!isObject(raw) && !isExprObject(raw)) {
      return 'Approval governedArgs must be a JSON object or $expr';
    }
    try {
      candidates.push({ raw, canonical: canonicalizeJson(raw) });
      return null;
    } catch {
      return 'Approval governedArgs must be valid canonical JSON';
    }
  };
  for (const raw of [node.governedArgs, input?.governedArgs, input?._governed_args]) {
    const err = collect(raw);
    if (err) return { ok: false, rule: 'COPILOT_APPROVAL_ARGS_INVALID', message: err };
  }
  if (candidates.length === 0) {
    return {
      ok: false,
      rule: 'COPILOT_APPROVAL_UNPINNED',
      message: 'Approval nodes in schema-locked Copilot drafts must bind governedArgs',
    };
  }
  const first = candidates[0]!;
  for (const other of candidates.slice(1)) {
    if (other.canonical !== first.canonical) {
      return {
        ok: false,
        rule: 'COPILOT_APPROVAL_ARGS_MISMATCH',
        message: 'Conflicting approval governedArgs bindings between node and input',
      };
    }
  }
  return { ok: true, value: first.raw, canonical: first.canonical };
}

const SIDE_EFFECT_RANK: Record<string, number> = {
  none: 0,
  idempotent: 1,
  non_idempotent: 2,
};

function isDynamicIdempotencyExpr(value: unknown): boolean {
  if (!isExprObject(value)) return false;
  try {
    const parsed = parseKernelExpr(value.$expr);
    return parsed.paths.some(
      segments => segments[0] === 'trigger' || segments[0] === 'steps' || segments[0] === 'loop',
    );
  } catch {
    return false;
  }
}

function isDynamicObjectExpr(value: unknown): boolean {
  if (!isExprObject(value)) return false;
  try {
    const parsed = parseKernelExpr(value.$expr);
    const checkTerm = (term: unknown): boolean => {
      if (!term || typeof term !== 'object') return false;
      const t = term as { kind?: string; segments?: readonly string[]; args?: readonly unknown[]; value?: unknown };
      if (t.kind === 'path') {
        const root = t.segments?.[0];
        if (root === 'loop' && t.segments?.[1] === 'index') return false;
        return root === 'trigger' || root === 'steps' || root === 'loop';
      }
      if (t.kind === 'coalesce' && Array.isArray(t.args) && t.args.length > 0) {
        let hasPath = false;
        for (const arg of t.args) {
          const a = arg as { kind?: string; value?: unknown };
          if (a.kind === 'literal' && a.value === null) continue;
          if (!checkTerm(arg)) return false;
          hasPath = true;
        }
        return hasPath;
      }
      return false;
    };
    return checkTerm(parsed.root);
  } catch {
    return false;
  }
}

function validateToolArgumentsAgainstSchema(
  args: unknown,
  entry: CopilotCatalogEntry,
  nodePath: string,
  findings: FlowValidationFinding[],
  options: { requireObjectWhenNoRequired?: boolean } = {},
): void {
  const required = Array.isArray(entry.inputSchema.required) ? entry.inputSchema.required : [];
  const expectsObject =
    entry.inputSchema.type === 'object' ||
    isObject(entry.inputSchema.properties) ||
    entry.inputSchema.const !== undefined ||
    Array.isArray(entry.inputSchema.enum);
  if (args === undefined) {
    if (required.length > 0) {
      for (const reqKey of required) {
        findings.push({
          rule: 'COPILOT_MISSING_REQUIRED_ARGS',
          severity: 'error',
          path: `${nodePath}.args.${reqKey}`,
          message: `Tool "${entry.name}" is missing required argument "${reqKey}"`,
        });
      }
    } else if (options.requireObjectWhenNoRequired || expectsObject) {
      findings.push({
        rule: 'COPILOT_INVALID_TOOL_ARGS',
        severity: 'error',
        path: `${nodePath}.args`,
        message: `Tool "${entry.name}" requires an argument object`,
      });
    }
    return;
  }
  if (isExprObject(args)) {
    const hasRootConstraint =
      (entry.inputSchema as Record<string, unknown>).const !== undefined ||
      Array.isArray((entry.inputSchema as Record<string, unknown>).enum);
    if (hasRootConstraint || !isDynamicObjectExpr(args)) {
      findings.push({
        rule: 'COPILOT_INVALID_TOOL_ARGS',
        severity: 'error',
        path: `${nodePath}.args`,
        message: `Dynamic $expr arguments for tool "${entry.name}" must be a direct dynamic object reference and cannot bypass root const/enum constraints`,
      });
    }
    return;
  }
  if (!isObject(args)) {
    findings.push({
      rule: 'COPILOT_INVALID_TOOL_ARGS',
      severity: 'error',
      path: `${nodePath}.args`,
      message: `Tool "${entry.name}" arguments must be a JSON object`,
    });
    return;
  }
  for (const reqKey of required) {
    if (!Object.hasOwn(args, reqKey) || args[reqKey] === undefined) {
      findings.push({
        rule: 'COPILOT_MISSING_REQUIRED_ARGS',
        severity: 'error',
        path: `${nodePath}.args.${reqKey}`,
        message: `Tool "${entry.name}" is missing required argument "${reqKey}"`,
      });
    }
  }
  const props = (entry.inputSchema.properties ?? {}) as Record<string, JsonSchema>;
  const additionalProps = entry.inputSchema.additionalProperties;
  let hasExprProperty = false;
  for (const [key, value] of Object.entries(args)) {
    const propSchema = Object.hasOwn(props, key) ? props[key] : undefined;
    if (!propSchema) {
      if (additionalProps === false) {
        findings.push({
          rule: 'COPILOT_INVALID_TOOL_ARGS',
          severity: 'error',
          path: `${nodePath}.args.${key}`,
          message: `Undeclared argument "${key}" is not allowed for tool "${entry.name}"`,
        });
      } else if (isObject(additionalProps) && !isExprObject(value) && !matchesJsonSchema(value, additionalProps as JsonSchema)) {
        findings.push({
          rule: 'COPILOT_INVALID_TOOL_ARGS',
          severity: 'error',
          path: `${nodePath}.args.${key}`,
          message: `Argument "${key}" does not match additionalProperties schema for tool "${entry.name}"`,
        });
      }
      if (isExprObject(value)) hasExprProperty = true;
      continue;
    }
    if (isExprObject(value)) {
      hasExprProperty = true;
      continue;
    }
    if (!matchesJsonSchema(value, propSchema)) {
      findings.push({
        rule: 'COPILOT_INVALID_TOOL_ARGS',
        severity: 'error',
        path: `${nodePath}.args.${key}`,
        message: `Argument "${key}" does not match schema for tool "${entry.name}"`,
      });
    }
  }
  const rootConst = (entry.inputSchema as Record<string, unknown>).const;
  if (rootConst !== undefined) {
    const matchesConst =
      !hasExprProperty &&
      canonicalizeJson(args) === canonicalizeJson(rootConst);
    if (!matchesConst) {
      findings.push({
        rule: 'COPILOT_INVALID_TOOL_ARGS',
        severity: 'error',
        path: `${nodePath}.args`,
        message: `Arguments for tool "${entry.name}" must match schema const value`,
      });
    }
  }
  const rootEnum = (entry.inputSchema as Record<string, unknown>).enum;
  if (Array.isArray(rootEnum)) {
    const matchesEnum =
      !hasExprProperty &&
      rootEnum.some(item => {
        try {
          return canonicalizeJson(item) === canonicalizeJson(args);
        } catch {
          return false;
        }
      });
    if (!matchesEnum) {
      findings.push({
        rule: 'COPILOT_INVALID_TOOL_ARGS',
        severity: 'error',
        path: `${nodePath}.args`,
        message: `Arguments for tool "${entry.name}" must match one of the schema enum values`,
      });
    }
  }
  if (!hasExprProperty && !matchesJsonSchema(args, entry.inputSchema)) {
    findings.push({
      rule: 'COPILOT_INVALID_TOOL_ARGS',
      severity: 'error',
      path: `${nodePath}.args`,
      message: `Arguments do not satisfy schema constraints for tool "${entry.name}"`,
    });
  }
}

export async function verifySchemaLockedCandidate(
  candidate: unknown,
  catalog: CopilotCatalog,
  validator: FlowValidatorPort,
  options: {
    expectedSlug?: string;
    expectedConnectProfileSlug?: string;
    requireApprovalForWrites?: boolean;
    currentFlow?: Record<string, unknown>;
    prompt?: string;
    expectedConsentPolicy?: {
      present: boolean;
      value: unknown;
      allowedOverride?: boolean;
    };
  } = {},
): Promise<
  | {
      readonly ok: true;
      readonly definition: FlowDefinition;
      readonly validation: FlowValidationResult;
      readonly simulation: DryRunSimulationResult;
      readonly usedTools: string[];
    }
  | {
      readonly ok: false;
      readonly code: 'raw_secrets_forbidden' | 'copilot_validation_failed';
      readonly error: string;
      readonly findings: readonly FlowValidationFinding[];
    }
> {
  if (!isObject(candidate)) {
    return {
      ok: false,
      code: 'copilot_validation_failed',
      error: 'Copilot draft must be a JSON object',
      findings: [{ rule: 'COPILOT_SCHEMA', severity: 'error', path: '$', message: 'Flow definition must be an object' }],
    };
  }
  let canonicalBytes: number;
  try {
    canonicalBytes = new TextEncoder().encode(canonicalizeJson(candidate)).byteLength;
  } catch {
    return {
      ok: false,
      code: 'copilot_validation_failed',
      error: 'Copilot draft is not valid canonical JSON',
      findings: [{ rule: 'COPILOT_SCHEMA', severity: 'error', path: '$', message: 'Flow definition must be valid JSON' }],
    };
  }
  if (canonicalBytes > MAX_COPILOT_CANDIDATE_BYTES) {
    return {
      ok: false,
      code: 'copilot_validation_failed',
      error: `Copilot draft exceeds ${MAX_COPILOT_CANDIDATE_BYTES} byte limit`,
      findings: [{ rule: 'COPILOT_PAYLOAD_TOO_LARGE', severity: 'error', path: '$', message: 'Draft exceeds 256 KiB cap' }],
    };
  }
  const secretFindings = scanRawSecrets(candidate);
  if (secretFindings.length > 0) {
    return {
      ok: false,
      code: 'raw_secrets_forbidden',
      error: 'Copilot draft contained raw secret material and was rejected',
      findings: secretFindings.map(item => ({
        rule: 'R09_NO_RAW_SECRETS',
        severity: 'error',
        path: item.path,
        message: item.message,
      })),
    };
  }

  const lockFindings: FlowValidationFinding[] = [];
  if (options.expectedSlug && candidate.slug !== options.expectedSlug) {
    lockFindings.push({
      rule: 'COPILOT_SLUG_MISMATCH',
      severity: 'error',
      path: '$.slug',
      message: `Draft slug must match requested flow slug "${options.expectedSlug}"`,
    });
  }
  if (
    options.expectedConnectProfileSlug &&
    (!isObject(candidate.tenant) || candidate.tenant.connectProfileSlug !== options.expectedConnectProfileSlug)
  ) {
    lockFindings.push({
      rule: 'COPILOT_PROFILE_MISMATCH',
      severity: 'error',
      path: '$.tenant.connectProfileSlug',
      message: `Draft connectProfileSlug must match requested profile "${options.expectedConnectProfileSlug}"`,
    });
  }
  if (options.expectedConsentPolicy !== undefined) {
    const candidateHasConsent =
      isObject(candidate.tenant) &&
      Object.hasOwn(candidate.tenant, 'consentPolicy') &&
      candidate.tenant.consentPolicy !== undefined;
    const candidateConsent = candidateHasConsent
      ? (candidate.tenant as Record<string, unknown>).consentPolicy
      : undefined;
    let sameConsent = candidateHasConsent === options.expectedConsentPolicy.present;
    if (sameConsent && candidateHasConsent) {
      try {
        sameConsent = canonicalizeJson(candidateConsent) === canonicalizeJson(options.expectedConsentPolicy.value);
      } catch {
        sameConsent = false;
      }
    }
    if (!sameConsent && options.expectedConsentPolicy.allowedOverride !== undefined) {
      sameConsent =
        candidateHasConsent &&
        isObject(candidateConsent) &&
        Object.keys(candidateConsent).length === 1 &&
        candidateConsent.cancelOnWithdrawal === options.expectedConsentPolicy.allowedOverride;
    }
    if (!sameConsent) {
      lockFindings.push({
        rule: 'COPILOT_CONSENT_POLICY_MODIFIED',
        severity: 'error',
        path: '$.tenant.consentPolicy',
        message: 'Copilot draft must preserve the existing tenant consentPolicy unless explicitly instructed to change consent handling',
      });
    }
  }

  const verifyAllKernelExpressions = (value: unknown, exprPath: string, depth: number): void => {
    if (value === null || typeof value !== 'object') return;
    if (depth > 64) {
      lockFindings.push({
        rule: 'COPILOT_DEPTH_EXCEEDED',
        severity: 'error',
        path: exprPath,
        message: 'Copilot draft exceeds maximum structural nesting depth (64)',
      });
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        verifyAllKernelExpressions(value[i], `${exprPath}[${i}]`, depth + 1);
      }
      return;
    }
    const rec = value as Record<string, unknown>;
    if (Object.hasOwn(rec, '$expr')) {
      if (Object.keys(rec).length !== 1 || typeof rec.$expr !== 'string') {
        lockFindings.push({
          rule: 'COPILOT_INVALID_EXPRESSION',
          severity: 'error',
          path: exprPath,
          message: 'Expression object must contain only a string $expr field',
        });
        return;
      }
      try {
        parseKernelExpr(rec.$expr);
      } catch (error) {
        lockFindings.push({
          rule: 'COPILOT_INVALID_EXPRESSION',
          severity: 'error',
          path: exprPath,
          message: error instanceof Error ? error.message : 'Invalid kernel expression',
        });
      }
      return;
    }
    for (const [k, child] of Object.entries(rec)) {
      verifyAllKernelExpressions(child, `${exprPath}.${k}`, depth + 1);
    }
  };
  verifyAllKernelExpressions(candidate, '$', 0);

  const allNodes: Array<{ node: Record<string, unknown>; path: string }> = [];
  if (Array.isArray(candidate.nodes)) {
    for (let i = 0; i < candidate.nodes.length; i++) {
      walkContainerValue(candidate.nodes[i], `$.nodes[${i}]`, 0, lockFindings, allNodes);
    }
  }

  for (const { node, path } of allNodes) {
    if (node.type === 'dedupe') {
      for (const keyField of ['keyExpr', 'key'] as const) {
        const rawKey = node[keyField];
        if (typeof rawKey === 'string') {
          try {
            parseKernelExpr(rawKey);
          } catch (error) {
            lockFindings.push({
              rule: 'COPILOT_INVALID_EXPRESSION',
              severity: 'error',
              path: `${path}.${keyField}`,
              message: error instanceof Error ? error.message : 'Invalid dedupe kernel expression',
            });
          }
        }
      }
      if (node.field !== undefined) {
        const validField =
          typeof node.field === 'string' &&
          node.field.length > 0 &&
          node.field.length <= 2038 &&
          !node.field.includes('-') &&
          node.field.split('.').every(seg => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(seg) && !FORBIDDEN_KEYS.has(seg));
        if (!validField) {
          lockFindings.push({
            rule: 'INVALID_FIELD',
            severity: 'error',
            path: `${path}.field`,
            message: 'Dedupe field shorthand accepts only plain dot-separated identifiers without hyphens',
          });
        }
      }
    }
  }

  const usedTools = new Set<string>();
  const verifyCatalogPin = (
    toolName: unknown,
    schemaHash: unknown,
    nodePath: string,
    requireReadOnly = false,
  ): CopilotCatalogEntry | null => {
    if (typeof toolName !== 'string' || !toolName.trim()) {
      lockFindings.push({
        rule: 'COPILOT_UNKNOWN_TOOL',
        severity: 'error',
        path: `${nodePath}.tool`,
        message: 'Tool node is missing a catalog tool name',
      });
      return null;
    }
    const entry = catalog.tools.get(toolName);
    if (!entry) {
      lockFindings.push({
        rule: 'COPILOT_UNKNOWN_TOOL',
        severity: 'error',
        path: `${nodePath}.tool`,
        message: `Tool "${toolName}" is not present in the allowed extension or Connect catalog`,
      });
      return null;
    }
    if (requireReadOnly && (entry.kind !== 'query' || entry.sideEffects !== 'none')) {
      lockFindings.push({
        rule: 'COPILOT_INVALID_TOOL_KIND',
        severity: 'error',
        path: `${nodePath}.tool`,
        message: `Read-only node cannot invoke non-query tool "${toolName}"`,
      });
      return null;
    }
    if (schemaHash !== entry.schemaHash) {
      lockFindings.push({
        rule: 'COPILOT_SCHEMA_HASH_MISMATCH',
        severity: 'error',
        path: `${nodePath}.schemaHash`,
        message: `Tool "${toolName}" schemaHash does not match pinned digest ${entry.schemaHash}`,
      });
      return null;
    }
    usedTools.add(toolName);
    return entry;
  };

  for (const { node, path } of allNodes) {
    const type = typeof node.type === 'string' ? node.type : '';
    if (CATALOG_TOOL_TYPES.has(type)) {
      const requireReadOnly = type === 'query' || type === 'refresh_entity';
      const entry = verifyCatalogPin(node.tool, node.schemaHash, path, requireReadOnly);
      if (entry) {
        if (type === 'connect_tool') {
          const disallowedSlots = (['params', 'query', 'input'] as const).filter(key => node[key] !== undefined);
          if (disallowedSlots.length > 0) {
            lockFindings.push({
              rule: 'COPILOT_AMBIGUOUS_TOOL_ARGS',
              severity: 'error',
              path,
              message: `connect_tool "${entry.name}" only accepts args (disallowed: ${disallowedSlots.join(', ')})`,
            });
          } else {
            validateToolArgumentsAgainstSchema(node.args, entry, path, lockFindings, {
              requireObjectWhenNoRequired: true,
            });
          }
          const declaredEffects = typeof node.sideEffects === 'string' ? node.sideEffects : '';
          if (!Object.hasOwn(SIDE_EFFECT_RANK, declaredEffects)) {
            lockFindings.push({
              rule: 'COPILOT_MISSING_SIDE_EFFECTS',
              severity: 'error',
              path: `${path}.sideEffects`,
              message: `connect_tool "${entry.name}" requires explicit sideEffects`,
            });
          } else if (SIDE_EFFECT_RANK[declaredEffects]! < SIDE_EFFECT_RANK[entry.sideEffects]!) {
            lockFindings.push({
              rule: 'COPILOT_SIDE_EFFECTS_DOWNGRADE',
              severity: 'error',
              path: `${path}.sideEffects`,
              message: `connect_tool "${entry.name}" cannot declare sideEffects "${declaredEffects}" below catalog "${entry.sideEffects}"`,
            });
          }
          if (declaredEffects === 'non_idempotent' || entry.sideEffects === 'non_idempotent') {
            if (!isDynamicIdempotencyExpr(node.idempotencyKey)) {
              lockFindings.push({
                rule: 'COPILOT_INVALID_IDEMPOTENCY_KEY',
                severity: 'error',
                path: `${path}.idempotencyKey`,
                message: `Non-idempotent tool "${entry.name}" requires a dynamic $expr idempotencyKey`,
              });
            }
          }
        } else {
          if (node.input !== undefined) {
            lockFindings.push({
              rule: 'COPILOT_INVALID_TOOL_ARGS',
              severity: 'error',
              path: `${path}.input`,
              message: `Read-only tool "${entry.name}" does not accept the input slot; use args, params, or query`,
            });
          } else {
            const argSlots = (['args', 'params', 'query'] as const).filter(key => node[key] !== undefined);
            if (argSlots.length > 1) {
              lockFindings.push({
                rule: 'COPILOT_AMBIGUOUS_TOOL_ARGS',
                severity: 'error',
                path,
                message: `Tool node "${entry.name}" specifies multiple argument slots (${argSlots.join(', ')})`,
              });
            } else {
              const argObj = argSlots.length === 1 ? node[argSlots[0]!] : undefined;
              validateToolArgumentsAgainstSchema(argObj, entry, path, lockFindings);
            }
          }
        }
      }
    } else if (type === 'approval') {
      if (typeof node.ledgerAction !== 'string' || !node.ledgerAction.trim()) {
        lockFindings.push({
          rule: 'COPILOT_APPROVAL_INVALID',
          severity: 'error',
          path: `${path}.ledgerAction`,
          message: 'Approval node requires a non-empty ledgerAction',
        });
      }
      const hasTarget =
        (typeof node.target === 'string' && node.target.trim().length > 0) || isExprObject(node.target);
      if (!hasTarget) {
        lockFindings.push({
          rule: 'COPILOT_APPROVAL_MISSING_TARGET',
          severity: 'error',
          path: `${path}.target`,
          message: 'Approval node requires target for Action Ledger execution',
        });
      }
      const toolRes = resolveApprovalBindingField(node, 'governedTool', ['tool', '_governed_tool']);
      const hashRes = resolveApprovalBindingField(node, 'governedSchemaHash', ['schemaHash', '_governed_schema_hash']);
      const argsRes = resolveApprovalGovernedArgs(node);
      if (!toolRes.ok) {
        lockFindings.push({ rule: 'COPILOT_UNKNOWN_TOOL', severity: 'error', path: `${path}.governedTool`, message: toolRes.message });
      }
      if (!hashRes.ok) {
        lockFindings.push({ rule: 'COPILOT_SCHEMA_HASH_MISMATCH', severity: 'error', path: `${path}.governedSchemaHash`, message: hashRes.message });
      }
      if (!argsRes.ok) {
        lockFindings.push({ rule: argsRes.rule, severity: 'error', path: `${path}.governedArgs`, message: argsRes.message });
      }
      if (toolRes.ok && hashRes.ok) {
        if (!toolRes.value || !hashRes.value) {
          lockFindings.push({
            rule: 'COPILOT_APPROVAL_UNPINNED',
            severity: 'error',
            path,
            message: 'Approval nodes in schema-locked Copilot drafts must pin governedTool and governedSchemaHash to a catalog tool',
          });
        } else {
          const entry = verifyCatalogPin(toolRes.value, hashRes.value, path);
          if (entry && argsRes.ok) {
            validateToolArgumentsAgainstSchema(argsRes.value, entry, `${path}.governedArgs`, lockFindings, {
              requireObjectWhenNoRequired: true,
            });
          }
        }
      }
    } else if (type === 'agent') {
      const allowed = Array.isArray(node.allowedTools) ? node.allowedTools : [];
      if (allowed.length === 0) {
        lockFindings.push({
          rule: 'COPILOT_UNKNOWN_TOOL',
          severity: 'error',
          path: `${path}.allowedTools`,
          message: 'Agent node must declare allowlisted read-only catalog tools',
        });
      }
      for (const toolName of allowed) {
        const entry = typeof toolName === 'string' ? catalog.tools.get(toolName) : undefined;
        if (!entry || entry.kind !== 'query' || entry.sideEffects !== 'none') {
          lockFindings.push({
            rule: 'COPILOT_UNKNOWN_TOOL',
            severity: 'error',
            path: `${path}.allowedTools`,
            message: `Agent tool "${String(toolName)}" is not a read-only query in the allowed catalog`,
          });
        } else {
          usedTools.add(entry.name);
        }
      }
    } else if (type === 'subflow') {
      if (!isObject(node.definition) || !Array.isArray(node.definition.nodes)) {
        lockFindings.push({
          rule: 'COPILOT_EXTERNAL_SUBFLOW_BLOCKED',
          severity: 'error',
          path,
          message: 'Copilot drafts may only embed inline subflow definitions so every inner node is schema-locked',
        });
      } else {
        if (typeof node.flowVersionId !== 'string' || !node.flowVersionId.trim()) {
          lockFindings.push({
            rule: 'COPILOT_SUBFLOW_INVALID',
            severity: 'error',
            path: `${path}.flowVersionId`,
            message: 'Embedded subflow node must declare a non-empty flowVersionId',
          });
        }
        const rootProfile =
          isObject(candidate.tenant) && typeof candidate.tenant.connectProfileSlug === 'string'
            ? candidate.tenant.connectProfileSlug
            : undefined;
        const childProfile =
          isObject(node.definition.tenant) && typeof node.definition.tenant.connectProfileSlug === 'string'
            ? node.definition.tenant.connectProfileSlug
            : undefined;
        if (!rootProfile || childProfile !== rootProfile) {
          lockFindings.push({
            rule: 'COPILOT_SUBFLOW_TENANT_MISMATCH',
            severity: 'error',
            path: `${path}.definition.tenant.connectProfileSlug`,
            message: 'Embedded subflow connectProfileSlug must match the parent flow tenant profile',
          });
        }
      }
    } else if (!ALLOWED_PURE_COPILOT_TYPES.has(type)) {
      lockFindings.push({
        rule: 'COPILOT_DISALLOWED_NODE_TYPE',
        severity: 'error',
        path,
        message: `Node type "${type}" is outside the schema-locked Copilot catalog allowlist`,
      });
    }
  }

  const gatedNodes = new Set<Record<string, unknown>>();
  const verifyApprovalScope = (
    scopeDef: Record<string, unknown>,
    scopePath: string,
    depth: number,
    inheritedApprovalGuard?: string,
  ) => {
    if (depth > MAX_COPILOT_WALK_DEPTH) return;
    const scopeTriggerId =
      isObject(scopeDef.trigger) && typeof scopeDef.trigger.id === 'string' ? scopeDef.trigger.id : '';
    const edgesByFrom = new Map<string, Array<{ port: string; to: string }>>();
    const addEdge = (from: string, port: string, to: string) => {
      const list = edgesByFrom.get(from) ?? [];
      list.push({ port, to });
      edgesByFrom.set(from, list);
    };
    if (Array.isArray(scopeDef.edges)) {
      for (const edge of scopeDef.edges) {
        if (!isObject(edge) || typeof edge.from !== 'string' || typeof edge.to !== 'string') continue;
        addEdge(edge.from, typeof edge.port === 'string' ? edge.port : '', edge.to);
      }
    }
    const scopeApprovalBindings = new Map<
      string,
      { tool: string; schemaHash: string; argsCanonical: string; loopDepth: number }
    >();
    const scopeCheckedNodes: Array<{ node: Record<string, unknown>; path: string; loopDepth: number }> = [];
    const scopeForEachIds: string[] = [];
    const nestedSubflows: Array<{ nodeId?: string; def: Record<string, unknown>; path: string }> = [];

    const collectScopeNodes = (nodesArr: readonly unknown[], basePath: string, loopDepth: number) => {
      if (loopDepth > MAX_COPILOT_WALK_DEPTH) return;
      for (let i = 0; i < nodesArr.length; i++) {
        const raw = nodesArr[i];
        if (!isObject(raw)) continue;
        const nPath = `${basePath}[${i}]`;
        const nType = typeof raw.type === 'string' ? raw.type : '';
        if (nType === 'approval' && typeof raw.id === 'string' && raw.id) {
          const toolRes = resolveApprovalBindingField(raw, 'governedTool', ['tool', '_governed_tool']);
          const hashRes = resolveApprovalBindingField(raw, 'governedSchemaHash', ['schemaHash', '_governed_schema_hash']);
          const argsRes = resolveApprovalGovernedArgs(raw);
          if (toolRes.ok && hashRes.ok && argsRes.ok && toolRes.value && hashRes.value) {
            const entry = catalog.tools.get(toolRes.value);
            if (entry && hashRes.value === entry.schemaHash) {
              scopeApprovalBindings.set(raw.id, {
                tool: entry.name,
                schemaHash: entry.schemaHash,
                argsCanonical: argsRes.canonical,
                loopDepth,
              });
            }
          }
        } else if (nType === 'connect_tool' || raw.warrantRef !== undefined) {
          scopeCheckedNodes.push({ node: raw, path: nPath, loopDepth });
        }
        if (nType === 'for_each' && typeof raw.id === 'string') {
          scopeForEachIds.push(raw.id);
          if (Array.isArray(raw.body)) {
            const ids = raw.body
              .filter((child): child is Record<string, unknown> => isObject(child) && typeof child.id === 'string')
              .map(child => String(child.id));
            if (ids.length > 0) addEdge(raw.id, 'body', ids[0]!);
            for (let j = 1; j < ids.length; j++) addEdge(ids[j - 1]!, 'out', ids[j]!);
            collectScopeNodes(raw.body, `${nPath}.body`, loopDepth + 1);
          } else if (isObject(raw.body)) {
            const bodyTargets = new Set<string>();
            const bodyNodeIds = Array.isArray(raw.body.nodes)
              ? raw.body.nodes
                  .filter((child): child is Record<string, unknown> => isObject(child) && typeof child.id === 'string')
                  .map(child => String(child.id))
              : [];
            if (Array.isArray(raw.body.edges)) {
              for (const edge of raw.body.edges) {
                if (!isObject(edge) || typeof edge.from !== 'string' || typeof edge.to !== 'string') continue;
                addEdge(edge.from, typeof edge.port === 'string' ? edge.port : '', edge.to);
                bodyTargets.add(edge.to);
              }
            } else if (raw.body.edges === undefined) {
              for (let j = 1; j < bodyNodeIds.length; j++) {
                addEdge(bodyNodeIds[j - 1]!, 'out', bodyNodeIds[j]!);
                bodyTargets.add(bodyNodeIds[j]!);
              }
            }
            if (typeof raw.body.entry === 'string' && raw.body.entry.trim()) {
              addEdge(raw.id, 'body', raw.body.entry);
            } else if (bodyNodeIds.length > 0) {
              addEdge(raw.id, 'body', bodyNodeIds[0]!);
              for (const childId of bodyNodeIds) {
                if (!bodyTargets.has(childId)) addEdge(raw.id, 'body', childId);
              }
            }
            if (Array.isArray(raw.body.nodes)) {
              collectScopeNodes(raw.body.nodes, `${nPath}.body.nodes`, loopDepth + 1);
            }
          }
        } else if (nType === 'subflow' && isObject(raw.definition)) {
          nestedSubflows.push({
            ...(typeof raw.id === 'string' ? { nodeId: raw.id } : {}),
            def: raw.definition,
            path: `${nPath}.definition`,
          });
        }
      }
    };

    if (Array.isArray(scopeDef.nodes)) {
      collectScopeNodes(scopeDef.nodes, `${scopePath}.nodes`, 0);
    }

    const collectReachable = (
      starts: string[],
      skipEdge?: (from: string, port: string) => boolean,
    ): Set<string> => {
      const visited = new Set<string>();
      const queue = [...starts];
      while (queue.length > 0) {
        const curr = queue.pop()!;
        if (visited.has(curr)) continue;
        visited.add(curr);
        for (const next of edgesByFrom.get(curr) ?? []) {
          if (skipEdge?.(curr, next.port)) continue;
          queue.push(next.to);
        }
      }
      return visited;
    };

    const approvedReachableByApproval = new Map<string, Set<string>>();
    const nonApprovedReachableByApproval = new Map<string, Set<string>>();
    const bypassReachableByApproval = new Map<string, Set<string>>();
    const anyApprovedParent = new Map<string, string>();
    const anyNonApprovedParent = new Map<string, string>();

    for (const approvalId of scopeApprovalBindings.keys()) {
      const out = edgesByFrom.get(approvalId) ?? [];
      const approvedSet = collectReachable(out.filter(e => e.port === 'approved').map(e => e.to));
      const nonApprovedSet = collectReachable(out.filter(e => e.port !== 'approved').map(e => e.to));
      const bypassSet = scopeTriggerId
        ? collectReachable([scopeTriggerId], (from, port) => from === approvalId && port === 'approved')
        : new Set<string>();
      approvedReachableByApproval.set(approvalId, approvedSet);
      nonApprovedReachableByApproval.set(approvalId, nonApprovedSet);
      bypassReachableByApproval.set(approvalId, bypassSet);
      for (const nodeId of approvedSet) anyApprovedParent.set(nodeId, approvalId);
      for (const nodeId of nonApprovedSet) anyNonApprovedParent.set(nodeId, approvalId);
    }

    const loopBodyByForEach = new Map<string, Set<string>>();
    for (const forEachId of scopeForEachIds) {
      const starts = (edgesByFrom.get(forEachId) ?? [])
        .filter(e => e.port === 'item' || e.port === 'body')
        .map(e => e.to);
      loopBodyByForEach.set(
        forEachId,
        collectReachable(starts, from => from === forEachId),
      );
    }

    const warrantConsumers = new Map<string, number>();

    for (const { node, path, loopDepth } of scopeCheckedNodes) {
      const isConnectTool = node.type === 'connect_tool';
      const catalogEntry = isConnectTool && typeof node.tool === 'string' ? catalog.tools.get(node.tool) : undefined;
      if (node.warrantRef !== undefined) {
        if (!isExprObject(node.warrantRef)) {
          lockFindings.push({
            rule: 'COPILOT_APPROVAL_BINDING_MISMATCH',
            severity: 'error',
            path: `${path}.warrantRef`,
            message: 'warrantRef must be an $expr referencing an upstream approval node output.warrant',
          });
          continue;
        }
        const match = /^steps\.([a-z_][a-z0-9_]*)\.output\.warrant$/.exec(node.warrantRef.$expr.trim());
        const targetApprovalId = match?.[1];
        if (!targetApprovalId || !scopeApprovalBindings.has(targetApprovalId)) {
          lockFindings.push({
            rule: 'COPILOT_APPROVAL_BINDING_MISMATCH',
            severity: 'error',
            path: `${path}.warrantRef`,
            message: 'warrantRef must reference an upstream schema-locked approval node in the same scope',
          });
          continue;
        }
        const binding = scopeApprovalBindings.get(targetApprovalId)!;
        const enclosingLoop =
          typeof node.id === 'string'
            ? [...loopBodyByForEach.entries()].find(
                ([, bodySet]) => bodySet.has(node.id as string) && !bodySet.has(targetApprovalId),
              )?.[0]
            : undefined;
        if (loopDepth > binding.loopDepth || enclosingLoop !== undefined) {
          lockFindings.push({
            rule: 'COPILOT_APPROVAL_BINDING_MISMATCH',
            severity: 'error',
            path: `${path}.warrantRef`,
            message: `Node "${String(node.id)}" inside a loop cannot consume single-use warrant from outer approval "${targetApprovalId}"`,
          });
          continue;
        }
        const priorCount = warrantConsumers.get(targetApprovalId) ?? 0;
        warrantConsumers.set(targetApprovalId, priorCount + 1);
        if (priorCount >= 1) {
          lockFindings.push({
            rule: 'COPILOT_APPROVAL_BINDING_MISMATCH',
            severity: 'error',
            path: `${path}.warrantRef`,
            message: `Single-use warrant from approval "${targetApprovalId}" cannot be consumed by multiple nodes`,
          });
          continue;
        }
        if (typeof node.id === 'string') {
          const approvedSet = approvedReachableByApproval.get(targetApprovalId);
          const nonApprovedSet = nonApprovedReachableByApproval.get(targetApprovalId);
          const bypassSet = bypassReachableByApproval.get(targetApprovalId);
          if (
            !approvedSet?.has(node.id) ||
            nonApprovedSet?.has(node.id) ||
            bypassSet?.has(node.id) ||
            anyNonApprovedParent.has(node.id)
          ) {
            lockFindings.push({
              rule: 'COPILOT_APPROVAL_BINDING_MISMATCH',
              severity: 'error',
              path: `${path}.warrantRef`,
              message: `Node "${node.id}" referencing approval "${targetApprovalId}" must be strictly dominated by its approved port with no bypass or rejected/expired path`,
            });
            continue;
          }
        }
        gatedNodes.add(node);
        if (isConnectTool) {
          let toolArgsCanonical = '';
          try {
            toolArgsCanonical = canonicalizeJson(node.args ?? {});
          } catch {
            toolArgsCanonical = '__INVALID__';
          }
          if (
            node.tool !== binding.tool ||
            node.schemaHash !== binding.schemaHash ||
            toolArgsCanonical !== binding.argsCanonical
          ) {
            lockFindings.push({
              rule: 'COPILOT_APPROVAL_BINDING_MISMATCH',
              severity: 'error',
              path,
              message: `Governed connect_tool "${String(node.tool)}" must match its approval node tool, schemaHash, and canonical governedArgs`,
            });
          }
        } else if (node.type === 'agent') {
          const allowedTools = Array.isArray(node.allowedTools) ? node.allowedTools : [];
          if (!allowedTools.includes(binding.tool)) {
            lockFindings.push({
              rule: 'COPILOT_APPROVAL_BINDING_MISMATCH',
              severity: 'error',
              path: `${path}.warrantRef`,
              message: `Governed agent "${String(node.id)}" must include approval tool "${binding.tool}" in allowedTools`,
            });
          }
        }
      } else if (!isConnectTool) {
        continue;
      } else if (
        typeof node.id === 'string' &&
        (anyApprovedParent.has(node.id) ||
          (anyNonApprovedParent.has(node.id) && catalogEntry && catalogEntry.sideEffects !== 'none'))
      ) {
        const parentApproval = anyApprovedParent.get(node.id) ?? anyNonApprovedParent.get(node.id);
        lockFindings.push({
          rule: 'COPILOT_APPROVAL_BINDING_MISMATCH',
          severity: 'error',
          path,
          message: `connect_tool "${String(node.tool)}" downstream of approval "${parentApproval}" must lie strictly on the approved port with a matching warrantRef`,
        });
      } else if (inheritedApprovalGuard && catalogEntry && catalogEntry.sideEffects !== 'none') {
        lockFindings.push({
          rule: 'COPILOT_APPROVAL_BINDING_MISMATCH',
          severity: 'error',
          path,
          message: `Subflow downstream of approval "${inheritedApprovalGuard}" cannot run unwarranted write tool "${catalogEntry.name}"`,
        });
      } else if (options.requireApprovalForWrites && catalogEntry && catalogEntry.sideEffects !== 'none') {
        lockFindings.push({
          rule: 'COPILOT_APPROVAL_REQUIRED',
          severity: 'error',
          path,
          message: `Prompt requires human approval for write tool "${catalogEntry.name}"`,
        });
      }
    }

    for (const sub of nestedSubflows) {
      const childGuard =
        (sub.nodeId ? anyNonApprovedParent.get(sub.nodeId) ?? anyApprovedParent.get(sub.nodeId) : undefined) ??
        inheritedApprovalGuard;
      verifyApprovalScope(sub.def, sub.path, depth + 1, childGuard);
    }
  };

  verifyApprovalScope(candidate, '$', 0, undefined);

  if (options.currentFlow !== undefined) {
    const baseline = baselineWritesOf(options.currentFlow, catalog);
    const { released } = extractApprovalRemoval(options.prompt ?? '', baseline);
    for (const { node, path } of findUngatedGovernedWrites(baseline, released, catalog, allNodes, gatedNodes)) {
      lockFindings.push({
        rule: 'COPILOT_APPROVAL_REMOVED',
        severity: 'error',
        path,
        message: `Write "${String(node.id)}" would run without the human approval the current flow requires; ask to remove the approval for that step by name, without conditions, to allow this`,
      });
    }
  }

  if (lockFindings.length > 0) {
    return {
      ok: false,
      code: 'copilot_validation_failed',
      error: 'Copilot draft violated schema-locked tool catalog pinning',
      findings: lockFindings,
    };
  }
  const validation = validator.validateFlow(candidate);
  if (!validation.ok) {
    return {
      ok: false,
      code: 'copilot_validation_failed',
      error: `Copilot draft failed flow validation: ${validation.findings.map(f => f.message).join('; ')}`,
      findings: validation.findings,
    };
  }
  const simulation = await simulateFlowDryRun(candidate, { validator, strictKernelExpr: true });
  if (!simulation.ok || simulation.executedExternalWrites !== 0) {
    return {
      ok: false,
      code: 'copilot_validation_failed',
      error: simulation.error ?? 'Copilot draft failed dry-run simulation',
      findings: [
        ...(simulation.validation?.findings ?? []),
        {
          rule: 'COPILOT_DRY_RUN_FAILED',
          severity: 'error',
          path: '$',
          message: simulation.error ?? 'Dry-run simulation did not succeed safely',
        },
      ],
    };
  }
  return {
    ok: true,
    definition: structuredClone(candidate) as FlowDefinition,
    validation,
    simulation,
    usedTools: [...usedTools].sort(),
  };
}

function pickPrimaryEntityRef(
  trigger: ExtensionTrigger | null,
  triggerType: string,
  queryNodeId: string | null,
  queryOutputSchema: JsonSchema | undefined,
): { key: string; expr: string } | null {
  const queryProps = isObject(queryOutputSchema?.properties)
    ? Object.keys(queryOutputSchema!.properties!).filter(isSafeExprKey)
    : [];
  const triggerProps = isObject(trigger?.propertiesSchema?.properties)
    ? Object.keys(trigger!.propertiesSchema.properties!).filter(isSafeExprKey)
    : [];
  const priorityOrder = ['order_id', 'review_id', 'ticket_id', 'subscription_id', 'campaign_id', 'experiment_id'];
  for (const key of priorityOrder) {
    if (queryNodeId && queryProps.includes(key)) return { key, expr: `steps.${queryNodeId}.output.${key}` };
    if (triggerType === 'connections_event' && triggerProps.includes(key)) return { key, expr: `trigger.properties.${key}` };
  }
  const queryFallback = queryProps.find(k => k.endsWith('_id'));
  if (queryNodeId && queryFallback) return { key: queryFallback, expr: `steps.${queryNodeId}.output.${queryFallback}` };
  const trigFallback = triggerProps.find(k => k.endsWith('_id'));
  if (triggerType === 'connections_event' && trigFallback) return { key: trigFallback, expr: `trigger.properties.${trigFallback}` };
  return null;
}

function extractPromptLiteralForField(key: string, prompt: string): string | null {
  const normalizedPrompt = prompt.replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'");
  const sq = "(?:[^'\\r\\n]|'(?=[A-Za-z0-9]))";
  if (key === 'tag' || key === 'label') {
    const quotedAfter = new RegExp(`(?:tag|label)\\s+(?:of\\s+|named\\s+|called\\s+)?(?:"([^"\\r\\n]{1,64})"|'(${sq}{1,64})'(?=$|[^A-Za-z0-9]))`, 'i').exec(normalizedPrompt);
    const afterVal = quotedAfter?.[1] ?? quotedAfter?.[2];
    if (afterVal?.trim()) return afterVal.trim();
    const quotedBefore = new RegExp(`(?:add|apply|set)\\s+(?:the\\s+|a\\s+|an\\s+)?(?:"([^"\\r\\n]{1,64})"|'(${sq}{1,64})'(?=$|[^A-Za-z0-9]))\\s+(?:tag|label)\\b`, 'i').exec(normalizedPrompt);
    const beforeVal = quotedBefore?.[1] ?? quotedBefore?.[2];
    if (beforeVal?.trim()) return beforeVal.trim();
    const bareBefore = /\b(?:add|apply)\s+(?:a\s+|an\s+|the\s+)?([a-z0-9_-]{2,32})\s+(?:tag|label)\b/i.exec(normalizedPrompt);
    if (bareBefore?.[1]) {
      const word = bareBefore[1].toLowerCase();
      if (!['new', 'order', 'customer', 'review', 'ticket', 'item', 'product', 'the'].includes(word)) {
        return word;
      }
    }
  }
  const fieldPattern = key === 'body' ? '(?:body|note|comment|message)' : key.replace(/_/g, '[\\s_]');
  const keyedQuoted = new RegExp(
    `\\b${fieldPattern}\\s*(?:of|is|saying|reading|=|:)?\\s*(?:"([^"\\r\\n]{1,128})"|'(${sq}{1,128})'(?=$|[^A-Za-z0-9]))`,
    'i',
  ).exec(normalizedPrompt);
  const keyedVal = keyedQuoted?.[1] ?? keyedQuoted?.[2];
  if (keyedVal?.trim()) return keyedVal.trim();
  return null;
}

function buildBoundArgs(
  schema: JsonSchema,
  trigger: ExtensionTrigger | null,
  triggerType: string,
  queryNodeId: string | null,
  queryOutputSchema: JsonSchema | undefined,
  codeNodeId: string | null,
  prompt: string,
  options: { strictRequiredWrite?: boolean; toolName?: string } = {},
): { ok: true; args: Record<string, unknown>; webhookPreviewFields?: Record<string, unknown> } | { ok: false; error: string } {
  const args: Record<string, unknown> = {};
  const webhookPreviewFields: Record<string, unknown> = {};
  const lower = prompt.toLowerCase();
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
  const triggerProps = isObject(trigger?.propertiesSchema?.properties)
    ? Object.keys(trigger!.propertiesSchema.properties!).filter(isSafeExprKey)
    : [];
  const queryProps = isObject(queryOutputSchema?.properties)
    ? Object.keys(queryOutputSchema!.properties!).filter(isSafeExprKey)
    : [];
  const entityRef = pickPrimaryEntityRef(trigger, triggerType, queryNodeId, queryOutputSchema);
  const numberField =
    queryProps.find(k => k.includes('number') || k.includes('name') || k.includes('email')) ??
    triggerProps.find(k => k.includes('number') || k.includes('name') || k.includes('email'));

  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const promptLiteral = prop.type === 'string' ? extractPromptLiteralForField(key, prompt) : null;
    if (promptLiteral !== null) {
      args[key] = promptLiteral;
    } else if (isSafeExprKey(key) && queryNodeId && queryProps.includes(key)) {
      args[key] = { $expr: `steps.${queryNodeId}.output.${key}` };
    } else if (isSafeExprKey(key) && triggerType === 'connections_event' && triggerProps.includes(key)) {
      args[key] = { $expr: `trigger.properties.${key}` };
    } else if (isSafeExprKey(key) && triggerType === 'webhook' && requiredSet.has(key)) {
      args[key] = { $expr: `trigger.body.${key}` };
      webhookPreviewFields[key] = sampleForSchema(prop);
    } else if ((key === 'ticket_id' || key === 'entity_id') && entityRef) {
      args[key] = { $expr: `concat("${entityRef.key.replace(/_id$/, '')}:", ${entityRef.expr})` };
    } else if ((key === 'note' || key === 'text' || key === 'message' || key === 'body' || key === 'reason') && prop.type === 'string') {
      if (key === 'reason') {
        args[key] = /\bhigh[- ]value\b/i.test(prompt) ? 'high_value_review' : 'automated_flow_action';
      } else if (codeNodeId) {
        args[key] = { $expr: `concat("Alert: ", str(steps.${codeNodeId}.output))` };
      } else if (/\bunfulfilled\b/.test(lower) && numberField) {
        const ref = queryNodeId && queryProps.includes(numberField)
          ? `steps.${queryNodeId}.output.${numberField}`
          : `trigger.properties.${numberField}`;
        args[key] = { $expr: `concat("Order ", str(${ref}), " remains unfulfilled after SLA window.")` };
      } else if (numberField) {
        const ref = queryNodeId && queryProps.includes(numberField)
          ? `steps.${queryNodeId}.output.${numberField}`
          : `trigger.properties.${numberField}`;
        args[key] = { $expr: `concat("Automated alert for ", str(${ref}))` };
      } else if (entityRef) {
        args[key] = { $expr: `concat("Automated alert for ", str(${entityRef.expr}))` };
      } else {
        args[key] = titleFromPrompt(prompt);
      }
    } else if (key === 'channel' && prop.type === 'string') {
      args[key] = '#ops-alerts';
    } else if (prop.default !== undefined) {
      args[key] = structuredClone(prop.default);
    } else if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      args[key] = structuredClone(prop.enum[0]);
    } else if (options.strictRequiredWrite && requiredSet.has(key)) {
      return {
        ok: false,
        error: `Cannot determine required argument "${key}" for action "${options.toolName ?? 'tool'}"; specify a value in the prompt.`,
      };
    } else if (!options.strictRequiredWrite && triggerType !== 'webhook') {
      args[key] = sampleForSchema(prop);
    }
  }
  return {
    ok: true,
    args,
    ...(Object.keys(webhookPreviewFields).length > 0 ? { webhookPreviewFields } : {}),
  };
}

function pickIdempotencyExpr(
  trigger: ExtensionTrigger | null,
  triggerType: string,
  queryNodeId: string | null,
  queryOutputSchema: JsonSchema | undefined,
  nodeId: string,
): { $expr: string } | null {
  if (triggerType === 'connections_event') {
    return { $expr: `concat(trigger.event_id, ":${nodeId}")` };
  }
  if (triggerType === 'webhook') {
    return { $expr: 'str(trigger.body.id)' };
  }
  const entityRef = pickPrimaryEntityRef(trigger, triggerType, queryNodeId, queryOutputSchema);
  if (triggerType === 'schedule') {
    return entityRef ? { $expr: `concat(trigger.scheduleId, ":", ${entityRef.expr}, ":${nodeId}")` } : null;
  }
  if (entityRef) {
    return { $expr: `str(${entityRef.expr})` };
  }
  return { $expr: 'str(trigger.idempotency_key)' };
}

interface BranchChoice {
  condition: Record<string, unknown>;
  pinPatches: Array<{ target: 'query' | 'trigger'; key: string; value: unknown }>;
}

type BranchConditionResult =
  | { readonly status: 'resolved'; readonly choice: BranchChoice }
  | { readonly status: 'unresolved'; readonly reason: string }
  | { readonly status: 'none' };

function pickBranchConditionFromText(
  unquoted: string,
  trigger: ExtensionTrigger | null,
  triggerType: string,
  queryNodeId: string | null,
  queryOutputSchema: JsonSchema | undefined,
): BranchConditionResult {
  const lower = unquoted.toLowerCase();
  const explicitCondition = promptHasExplicitConditionInText(unquoted);
  const wantsBranch =
    explicitCondition ||
    /\b(if|when|branch|high[- ]value|vip|over|above|at least|at most|up to|under|below|negative|rating|star|urgent|threshold|greater than|less than|more than|exceed(?:s|ing)?|or more|or higher|or greater|or less|or lower|and up|and above|and below|unfulfilled|still pending)\b/.test(
      lower,
    ) || /(?:>=|<=|>|<)\s*(?:(?:\$|usd)\s*)?\d/i.test(unquoted);
  if (!wantsBranch) return { status: 'none' };

  const unresolved = (reason: string): BranchConditionResult => ({ status: 'unresolved', reason });
  const resolved = (choice: BranchChoice): BranchConditionResult => ({ status: 'resolved', choice });

  const numericProps: { path: string; key: string; target: 'query' | 'trigger'; isCents: boolean }[] = [];
  const stringProps: { path: string; key: string; target: 'query' | 'trigger'; sample?: unknown; enumValues?: readonly unknown[] }[] = [];

  const inspectSchema = (
    schema: JsonSchema | undefined,
    prefix: string,
    target: 'query' | 'trigger',
    sample?: unknown,
  ) => {
    if (!schema?.properties) return;
    for (const [key, prop] of Object.entries(schema.properties)) {
      if (!isSafeExprKey(key)) continue;
      if (prop.type === 'integer' || prop.type === 'number') {
        numericProps.push({ path: `${prefix}.${key}`, key, target, isCents: key.includes('cents') });
      } else if (prop.type === 'string') {
        stringProps.push({
          path: `${prefix}.${key}`,
          key,
          target,
          sample: isObject(sample) ? sample[key] : undefined,
          ...(Array.isArray(prop.enum) ? { enumValues: prop.enum } : {}),
        });
      }
    }
  };

  if (queryNodeId) inspectSchema(queryOutputSchema, `steps.${queryNodeId}.output`, 'query');
  if (triggerType === 'connections_event' && trigger) {
    inspectSchema(trigger.propertiesSchema, 'trigger.properties', 'trigger', trigger.samplePayload);
  }

  const conditions: Record<string, unknown>[] = [];
  const pinPatches: Array<{ target: 'query' | 'trigger'; key: string; value: unknown }> = [];

  if (/\bunfulfilled\b/.test(lower)) {
    const fulfillmentProp = stringProps.find(p => p.key === 'fulfillment_status');
    if (fulfillmentProp) {
      conditions.push({ op: 'eq', path: fulfillmentProp.path, value: 'unfulfilled' });
      pinPatches.push({ target: fulfillmentProp.target, key: fulfillmentProp.key, value: 'unfulfilled' });
    }
  }

  let matchedRating = false;
  if (lower.includes('rating') || lower.includes('negative') || lower.includes('star')) {
    const ratingProp = numericProps.find(p => p.key === 'rating');
    if (ratingProp) {
      const ratingMatch = /\brating\s*(?:of\s*)?(\d)\b|\b(\d)\s*stars?\b/i.exec(unquoted);
      const ratingThreshold = ratingMatch ? Math.max(1, Math.min(5, Number(ratingMatch[1] ?? ratingMatch[2]))) : 2;
      conditions.push({ op: 'lte', path: ratingProp.path, value: ratingThreshold });
      pinPatches.push({ target: ratingProp.target, key: ratingProp.key, value: ratingThreshold });
      matchedRating = true;
    }
  }

  const moneyNumPattern = '(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,2})?';
  const prefixCompareRe = new RegExp(
    `\\b(over|above|at\\s+least|greater\\s+than|more\\s+than|exceed(?:s|ing)?|under|below|less\\s+than|at\\s+most|up\\s+to)\\s+(?:(\\$|usd)\\s*)?(${moneyNumPattern})(?:\\s*(usd|dollars?|cents?))?\\b|` +
      `(>=|>|<=|<)\\s*(?:(\\$|usd)\\s*)?(${moneyNumPattern})(?:\\s*(usd|dollars?|cents?))?\\b`,
    'i',
  );
  const suffixCompareRe = new RegExp(
    `(?:(\\$|usd)\\s*(${moneyNumPattern})|\\b(${moneyNumPattern})\\s*(usd|dollars?|cents?))\\s*(or\\s+more|or\\s+higher|or\\s+greater|or\\s+less|or\\s+lower|and\\s+up|and\\s+above|and\\s+below|\\+)`,
    'i',
  );
  const prefixMatch = prefixCompareRe.exec(unquoted);
  const suffixMatch = prefixMatch ? null : suffixCompareRe.exec(unquoted);
  const hasHighValueThreshold = /\b(high[- ]value|threshold)\b/.test(lower);
  const fallbackAmountMatch =
    !prefixMatch && !suffixMatch && hasHighValueThreshold
      ? new RegExp(`(\\$|usd)\\s*(${moneyNumPattern})|\\b(${moneyNumPattern})\\s*(usd|dollars?|cents?)\\b`, 'i').exec(unquoted)
      : null;

  const monetaryProps = matchedRating ? numericProps.filter(p => p.key !== 'rating') : numericProps;
  if (monetaryProps.length > 0 && (prefixMatch || suffixMatch || hasHighValueThreshold)) {
    const activeMatch = prefixMatch ?? suffixMatch ?? fallbackAmountMatch;
    const matchIndex = activeMatch?.index ?? 0;
    const lhsWindow = unquoted.slice(Math.max(0, matchIndex - 48), matchIndex);
    const explicitSnakeField = /\b([a-z][a-z0-9]*_[a-z0-9_]+)\s*(?:is\s+)?$/i.exec(lhsWindow)?.[1]?.toLowerCase();
    const explicitFieldProp = explicitSnakeField
      ? monetaryProps.find(p => p.key.toLowerCase() === explicitSnakeField)
      : monetaryProps.find(p => new RegExp(`\\b${p.key}\\b`, 'i').test(lhsWindow));
    if (explicitSnakeField && !explicitFieldProp) {
      return unresolved(`Field "${explicitSnakeField}" is not available on the trigger or query schema.`);
    }
    const explicitMetricWord =
      /\b(shipping|tax|discount|refund|subtotal|fee|weight|quantity|count|age|days|items|score)\b(?:\s+(?:cost|amount|fee|total|price|cents|rate))?\s*(?:is\s+)?$/i.exec(
        lhsWindow,
      )?.[1]?.toLowerCase();
    if (
      explicitMetricWord &&
      !explicitFieldProp &&
      !monetaryProps.some(p => p.key.toLowerCase().includes(explicitMetricWord))
    ) {
      return unresolved(`Field "${explicitMetricWord}" is not available on the trigger or query schema.`);
    }
    const prop =
      explicitFieldProp ??
      monetaryProps.find(p => p.key.includes('total') || p.key.includes('amount') || p.key.includes('value')) ??
      monetaryProps[0]!;
    let rawNumber: string | undefined;
    let prefixUnit = '';
    let suffixUnit = '';
    let op: 'gt' | 'gte' | 'lt' | 'lte' = 'gte';
    if (prefixMatch) {
      const cmp = (prefixMatch[1] ?? prefixMatch[5] ?? '').toLowerCase();
      prefixUnit = (prefixMatch[2] ?? prefixMatch[6] ?? '').toLowerCase();
      rawNumber = prefixMatch[3] ?? prefixMatch[7];
      suffixUnit = (prefixMatch[4] ?? prefixMatch[8] ?? '').toLowerCase();
      if (/^(?:under|below|less\s+than|<)$/.test(cmp)) op = 'lt';
      else if (/^(?:at\s+most|up\s+to|<=)$/.test(cmp)) op = 'lte';
      else if (/^(?:over|above|greater\s+than|more\s+than|exceed(?:s|ing)?|>)$/.test(cmp)) op = 'gt';
      else op = 'gte';
    } else if (suffixMatch) {
      prefixUnit = (suffixMatch[1] ?? '').toLowerCase();
      rawNumber = suffixMatch[2] ?? suffixMatch[3];
      suffixUnit = (suffixMatch[4] ?? '').toLowerCase();
      const suffixCmp = (suffixMatch[5] ?? '').toLowerCase();
      op = /(?:less|lower|below)/.test(suffixCmp) ? 'lte' : 'gte';
    } else if (fallbackAmountMatch) {
      prefixUnit = (fallbackAmountMatch[1] ?? '').toLowerCase();
      rawNumber = fallbackAmountMatch[2] ?? fallbackAmountMatch[3];
      suffixUnit = (fallbackAmountMatch[4] ?? '').toLowerCase();
      op = 'gte';
    }
    const parsed = rawNumber ? Number(rawNumber.replace(/,/g, '')) : prop.isCents ? 500 : 100;
    const hasDollarUnit = prefixUnit === '$' || prefixUnit === 'usd' || suffixUnit === 'usd' || suffixUnit.startsWith('dollar');
    const lhsIsCentsField = /\b[a-z0-9_]*cents\b(?:\s+is)?\s*$/i.test(lhsWindow);
    const isCentsValue = !hasDollarUnit && (suffixUnit.startsWith('cent') || lhsIsCentsField);
    const threshold = prop.isCents && !isCentsValue ? Math.round(parsed * 100) : parsed;
    const isUnder = op === 'lt' || op === 'lte';
    const matchingSample = isUnder ? Math.max(0, threshold - 100) : threshold + (prop.isCents ? 10_000 : 10);
    conditions.push({ op, path: prop.path, value: threshold });
    pinPatches.push({ target: prop.target, key: prop.key, value: matchingSample });
  }

  if (lower.includes('urgent') || lower.includes('vip')) {
    const targetVal = lower.includes('urgent') ? 'urgent' : 'vip';
    const priorityProp = stringProps.find(p => {
      if (p.enumValues && !p.enumValues.includes(targetVal)) return false;
      if (targetVal === 'urgent') return p.key.includes('priority') || Boolean(p.enumValues?.includes('urgent'));
      return p.key.includes('tier') || p.key.includes('segment') || Boolean(p.enumValues?.includes('vip'));
    });
    if (priorityProp) {
      conditions.push({ op: 'eq', path: priorityProp.path, value: targetVal });
      pinPatches.push({ target: priorityProp.target, key: priorityProp.key, value: targetVal });
    }
  }

  if (conditions.length === 1) {
    return resolved({ condition: conditions[0]!, pinPatches });
  }
  if (conditions.length > 1) {
    const hasOrCombinator =
      /\bor\s+(?:if|when|where|(?:the\s+)?(?:order|total|amount|rating|review|ticket|priority|status)\b|over\b|above\b|under\b|below\b|at\s+(?:least|most)\b|exceed|unfulfilled\b|urgent\b|vip\b|\$\s*\d)/i.test(
        unquoted,
      ) || /\b(?:unfulfilled|urgent|vip)\s+or\b/i.test(unquoted);
    const hasAndCombinator =
      /\band\s+(?:if|when|where|require|ensure|(?:the\s+)?(?:order|total|amount|rating|review|ticket|priority|status)\b|over\b|above\b|under\b|below\b|at\s+(?:least|most)\b|exceed|unfulfilled\b|urgent\b|vip\b|\$\s*\d)/i.test(
        unquoted,
      );
    if (hasOrCombinator && hasAndCombinator) {
      return unresolved('Ambiguous mixed AND/OR branch conditions; split or clarify grouping.');
    }
    return resolved({ condition: { op: hasOrCombinator ? 'or' : 'and', children: conditions }, pinPatches });
  }

  if (explicitCondition) {
    return unresolved('Could not resolve the requested branch condition against available trigger or query fields.');
  }
  return { status: 'none' };
}

function pickBranchCondition(
  prompt: string,
  trigger: ExtensionTrigger | null,
  triggerType: string,
  queryNodeId: string | null,
  queryOutputSchema: JsonSchema | undefined,
): BranchConditionResult {
  const stripped = stripQuotedDataArgs(prompt);
  const strippedResult = pickBranchConditionFromText(stripped, trigger, triggerType, queryNodeId, queryOutputSchema);
  if (strippedResult.status !== 'none' || stripped === prompt) {
    return strippedResult;
  }
  return pickBranchConditionFromText(prompt, trigger, triggerType, queryNodeId, queryOutputSchema);
}

function promptHasExplicitConditionInText(text: string): boolean {
  const unquoted = text.toLowerCase();
  if (/(?:>=|<=|>|<|===?|!==?)/.test(unquoted)) return true;
  if (/(?:\$|usd)\s*\d|\b\d+(?:\.\d+)?\s*(?:usd|dollars?|cents?)\b/.test(unquoted)) return true;
  return /\b(if|branch|only\s+(?:for|on|when|if|where)|tagged|over|above|under|below|at\s+least|at\s+most|up\s+to|greater\s+than|less\s+than|more\s+than|exceed(?:s|ing)?|threshold|equals?|not\s+equal|or\s+more|or\s+higher|or\s+greater|or\s+less|or\s+lower|and\s+up|and\s+above|and\s+below)\b/.test(
    unquoted,
  );
}

function parseScheduleCron(prompt: string): { ok: true; cron: string; label: string } | { ok: false; error: string } | null {
  const lower = prompt.toLowerCase();
  const mentionsSchedule = /\b(cron|schedule|every day|daily|hourly|every hour|weekly|every week|nightly|monthly|every month|every \d+\s*(?:seconds?|minutes?|hours?|days?))\b/.test(lower);
  if (!mentionsSchedule) return null;
  if (/\bevery\s+\d+\s*seconds?\b/.test(lower)) {
    return { ok: false, error: 'Sub-minute schedules are not supported; specify hourly, daily, nightly, weekly, or monthly cadence.' };
  }
  if (/\b(weekly|every week)\b/.test(lower)) return { ok: true, cron: '0 9 * * 1', label: 'weekly (Mondays 09:00 UTC)' };
  if (/\b(monthly|every month)\b/.test(lower)) return { ok: true, cron: '0 9 1 * *', label: 'monthly (1st 09:00 UTC)' };
  if (/\b(hourly|every hour)\b/.test(lower)) return { ok: true, cron: '0 * * * *', label: 'hourly (UTC)' };
  if (/\bnightly\b/.test(lower)) return { ok: true, cron: '0 2 * * *', label: 'nightly (02:00 UTC)' };
  if (/\b(daily|every day|schedule|cron)\b/.test(lower)) return { ok: true, cron: '0 9 * * *', label: 'daily (09:00 UTC)' };
  return { ok: false, error: 'Unsupported schedule cadence in prompt.' };
}

function parseRelativeWait(prompt: string): { durationSec: number; label: string } | null {
  const match = /\b(?:wait|delay|pause|after)\s+(\d{1,3})\s*(min(?:ute)?s?|hours?|days?)\b/i.exec(prompt);
  if (!match) return null;
  const amount = Math.max(1, Number(match[1]));
  const unit = match[2]!.toLowerCase();
  const durationSec = unit.startsWith('day') ? amount * 86_400 : unit.startsWith('hour') ? amount * 3_600 : amount * 60;
  return { durationSec, label: `Wait ${amount} ${unit}` };
}

function selectBestTrigger(
  prompt: string,
  tokens: ReadonlySet<string>,
  triggers: readonly (ExtensionTrigger & { readonly appSlug: string })[],
): (ExtensionTrigger & { readonly appSlug: string }) | null {
  const lower = prompt.toLowerCase();
  let best: (ExtensionTrigger & { readonly appSlug: string }) | null = null;
  let bestScore = 0;
  for (const trigger of triggers) {
    const eventWords = trigger.eventName.toLowerCase().split('_');
    let score = scoreOverlap(tokens, `${trigger.appSlug} ${trigger.title} ${trigger.description}`);
    for (const w of eventWords) {
      if (tokens.has(w)) score += 6;
    }
    if (lower.includes(trigger.eventName.replaceAll('_', ' '))) score += 12;
    if (trigger.eventName === 'order_paid' && /\border\b/.test(lower) && /\bpaid\b/.test(lower)) score += 15;
    if (trigger.eventName === 'order_created' && /\border\b/.test(lower) && /\bcreated\b/.test(lower)) score += 15;
    if (trigger.eventName === 'review_published' && /\breview\b/.test(lower) && /\b(submitted|published|rating|star|negative)\b/.test(lower)) score += 15;
    if (trigger.eventName === 'billing_attempt_failed' && /\b(subscription|billing)\b/.test(lower) && /\b(payment|billing|failed|dunning)\b/.test(lower)) score += 15;
    if (trigger.eventName === 'ticket_created' && /\bticket\b/.test(lower) && /\bcreated\b/.test(lower)) score += 15;
    if (score > bestScore) {
      bestScore = score;
      best = trigger;
    }
  }
  return best;
}

function promptRequestsWriteAction(prompt: string): boolean {
  const cleaned = stripNegatedClauses(stripQuotedDataArgs(prompt)).toLowerCase();
  if (/\b(only\s+(?:look\s*up|fetch|read|get|check)|read[- ]only\b|just\s+(?:look\s*up|fetch|read|get))\b/.test(cleaned)) {
    return false;
  }
  return /\b(hold|tag|notify|alert|send|post|create\s+(?:a\s+|an\s+)?(?:[a-z0-9_-]+\s+){0,2}(?:ticket|issue|note|task|record|alert|case|message)|issue\s+(?:a\s+|an\s+)?(?:refund|credit|warrant|voucher|discount)|add\s+(?:a\s+|an\s+)?(?:[a-z0-9_-]+\s+){0,2}(?:tag|note)|update|pause|hide|refund|credit|offer|escalate|slack|email|cancel|retry|suppress|moderate)\b/.test(cleaned);
}

function queryHasBoundRequiredInputs(
  query: CopilotCatalogEntry,
  trigger: ExtensionTrigger | null,
  triggerType: string,
): boolean {
  const required = Array.isArray(query.inputSchema.required) ? query.inputSchema.required : [];
  if (required.length === 0) return true;
  if (triggerType === 'webhook') return true;
  if (triggerType !== 'connections_event' || !trigger) return false;
  const triggerProps = isObject(trigger.propertiesSchema?.properties)
    ? new Set(Object.keys(trigger.propertiesSchema.properties))
    : new Set<string>();
  return required.every(req => triggerProps.has(req));
}

function synthesizeDeterministicFlow(
  request: CopilotDraftRequest,
  catalog: CopilotCatalog,
  requestedConsentOverride: boolean | undefined,
  wantsApproval: boolean,
): { ok: true; definition: Record<string, unknown>; summary: string } | { ok: false; error: string } {
  const prompt = request.prompt.trim();
  const affirmativePrompt = stripNegatedClauses(prompt);
  const actionScoringPrompt = stripQuotedDataArgs(affirmativePrompt);
  const lower = prompt.toLowerCase();
  const affirmativeLower = actionScoringPrompt.toLowerCase();
  const tokens = tokenize(stripQuotedDataArgs(prompt));
  const affirmativeTokens = tokenize(actionScoringPrompt);
  const current = request.currentFlow;

  const slug =
    request.slug ??
    (typeof current?.slug === 'string' && COPILOT_SLUG_RE.test(current.slug) ? current.slug : undefined) ??
    slugFromPrompt(prompt);
  const title =
    request.title?.trim() ||
    (typeof current?.title === 'string' && current.title.trim() ? current.title.trim() : titleFromPrompt(prompt));
  const connectProfileSlug =
    request.connectProfileSlug ??
    (isObject(current?.tenant) && typeof current.tenant.connectProfileSlug === 'string' && COPILOT_PROFILE_RE.test(current.tenant.connectProfileSlug)
      ? current.tenant.connectProfileSlug
      : 'default');

  let matchedTrigger: (ExtensionTrigger & { readonly appSlug: string }) | null = null;
  let triggerType: 'connections_event' | 'schedule' | 'webhook' | 'manual' = 'connections_event';
  let triggerNode: Record<string, unknown>;
  const summaryParts: string[] = [];

  const scheduleCheck = parseScheduleCron(prompt);
  if (scheduleCheck && !scheduleCheck.ok) {
    return { ok: false, error: scheduleCheck.error };
  }

  if (scheduleCheck && scheduleCheck.ok) {
    triggerType = 'schedule';
    triggerNode = {
      id: 'trigger_schedule',
      type: 'schedule',
      title: `Schedule (${scheduleCheck.label})`,
      cron: scheduleCheck.cron,
      timezone: 'UTC',
    };
    summaryParts.push(`Triggered ${scheduleCheck.label} (${scheduleCheck.cron})`);
  } else if (/\b(webhook|inbound http|http post)\b/.test(lower)) {
    triggerType = 'webhook';
    triggerNode = { id: 'trigger_webhook', type: 'webhook', title: 'Inbound webhook' };
    summaryParts.push('Triggered by inbound webhook');
  } else {
    matchedTrigger = selectBestTrigger(prompt, tokens, catalog.triggers);
    if (matchedTrigger) {
      triggerType = 'connections_event';
      triggerNode = {
        id: 'trigger_event',
        type: 'connections_event',
        title: matchedTrigger.title,
        eventName: matchedTrigger.eventName,
        idempotencyKey: { $expr: 'trigger.event_id' },
      };
      summaryParts.push(`Triggered on ${matchedTrigger.eventName}`);
    } else {
      triggerType = 'manual';
      triggerNode = { id: 'trigger_manual', type: 'manual', title: 'Manual trigger' };
      summaryParts.push('Manual trigger');
    }
  }

  const nodes: Record<string, unknown>[] = [];
  const edges: { from: string; port: string; to: string }[] = [];
  const pinData: Record<string, unknown> = {};

  if (triggerType === 'connections_event' && matchedTrigger) {
    pinData[String(triggerNode.id)] = {
      event_id: 'evt_copilot_preview_001',
      occurred_at: '2026-01-01T00:00:00Z',
      person_id: 'per_copilot_preview',
      properties: structuredClone(matchedTrigger.samplePayload),
    };
  } else if (triggerType === 'webhook') {
    pinData[String(triggerNode.id)] = { body: { id: 'wh_preview_001', status: 'open' }, headers: {}, query: {} };
  } else if (triggerType === 'schedule') {
    pinData[String(triggerNode.id)] = { type: 'schedule', scheduleId: 'sched_preview', flowId: slug };
  } else {
    pinData[String(triggerNode.id)] = { initiated_by: 'studio_copilot', idempotency_key: 'manual_preview_001' };
  }

  let prevId = String(triggerNode.id);
  let prevPort = 'out';
  let queryNodeId: string | null = null;
  let queryOutputSchema: JsonSchema | undefined;

  const queries = [...catalog.tools.values()].filter(tool => tool.kind === 'query');
  const actions = [...catalog.tools.values()].filter(tool => tool.kind === 'action');

  const parsedWait = parseRelativeWait(prompt);
  if (parsedWait) {
    nodes.push({
      id: 'wait_window',
      type: 'wait',
      title: parsedWait.label,
      durationSec: parsedWait.durationSec,
    });
    edges.push({ from: prevId, port: prevPort, to: 'wait_window' });
    prevId = 'wait_window';
    prevPort = 'out';
    summaryParts.push(`waits ${parsedWait.durationSec}s`);
  }

  const wantsQuery =
    Boolean(parsedWait) ||
    /\b(lookup|look up|fetch|load|refresh|enrich|get|check)\b/.test(lower) ||
    Boolean(matchedTrigger?.refreshQueryId);

  if (wantsQuery && queries.length > 0) {
    let selectedQuery: CopilotCatalogEntry | undefined;
    if (matchedTrigger?.refreshQueryId) {
      selectedQuery = queries.find(q => q.extensionId === matchedTrigger!.refreshQueryId);
    }
    if (!selectedQuery) {
      let best = 0;
      for (const q of queries) {
        if (!queryHasBoundRequiredInputs(q, matchedTrigger, triggerType)) continue;
        let s = scoreOverlap(tokens, `${q.appSlug} ${q.name.replaceAll('_', ' ')} ${q.description}`);
        if (matchedTrigger && q.appSlug === matchedTrigger.appSlug && s > 0) s += 3;
        if (s > best) {
          best = s;
          selectedQuery = q;
        }
      }
    }
    if (selectedQuery && queryHasBoundRequiredInputs(selectedQuery, matchedTrigger, triggerType)) {
      queryNodeId = parsedWait ? 'refresh_context' : 'load_context';
      queryOutputSchema = selectedQuery.outputSchema;
      const queryArgsResult = buildBoundArgs(selectedQuery.inputSchema, matchedTrigger, triggerType, null, undefined, null, prompt);
      if (!queryArgsResult.ok) return queryArgsResult;
      if (triggerType === 'webhook' && queryArgsResult.webhookPreviewFields && isObject(pinData[String(triggerNode.id)])) {
        const tPin = pinData[String(triggerNode.id)] as Record<string, unknown>;
        if (isObject(tPin.body)) Object.assign(tPin.body, queryArgsResult.webhookPreviewFields);
      }
      const args = queryArgsResult.args;
      nodes.push({
        id: queryNodeId,
        type: parsedWait ? 'refresh_entity' : 'query',
        title: selectedQuery.title,
        tool: selectedQuery.name,
        schemaHash: selectedQuery.schemaHash,
        sideEffects: 'none',
        args,
      });
      edges.push({ from: prevId, port: prevPort, to: queryNodeId });
      const querySample = sampleForSchema(selectedQuery.outputSchema);
      if (isObject(querySample) && isObject(matchedTrigger?.samplePayload)) {
        for (const [k, v] of Object.entries(matchedTrigger.samplePayload)) {
          if (Object.hasOwn(querySample, k)) querySample[k] = structuredClone(v);
        }
      }
      pinData[queryNodeId] = querySample;
      prevId = queryNodeId;
      prevPort = 'out';
      summaryParts.push(`${parsedWait ? 'refreshes' : 'enriches'} via ${selectedQuery.name}`);
    }
  }

  let codeNodeId: string | null = null;
  const wantsCode = /\b(javascript|typescript|js\b|ts\b|code|reshape|format|compute|calculate|parse)\b/.test(lower);
  if (wantsCode) {
    const useTs = /\b(typescript|\bts\b)\b/.test(lower);
    codeNodeId = 'shape_payload';
    nodes.push({
      id: codeNodeId,
      type: 'code',
      title: useTs ? 'Shape payload (TS)' : 'Shape payload (JS)',
      language: useTs ? 'typescript' : 'javascript',
      code: useTs
        ? 'export default function run(input: Record<string, unknown>) {\n  return { normalized: true, source: input };\n}'
        : 'export default function run(input) {\n  return { normalized: true, source: input };\n}',
      input: { $expr: queryNodeId ? `steps.${queryNodeId}.output` : 'trigger' },
    });
    edges.push({ from: prevId, port: prevPort, to: codeNodeId });
    pinData[codeNodeId] = { normalized: true, source: {} };
    prevId = codeNodeId;
    prevPort = 'out';
    summaryParts.push(`reshapes payload in sandboxed ${useTs ? 'TypeScript' : 'JavaScript'}`);
  }

  const conditionPrompt = stripNegatedForConditions(prompt);
  const branchResult = pickBranchCondition(conditionPrompt, matchedTrigger, triggerType, queryNodeId, queryOutputSchema);
  if (branchResult.status === 'unresolved') {
    return {
      ok: false,
      error: branchResult.reason,
    };
  }
  const branchChoice = branchResult.status === 'resolved' ? branchResult.choice : null;
  if (branchChoice) {
    for (const { target, key, value } of branchChoice.pinPatches) {
      if (target === 'query' && queryNodeId && isObject(pinData[queryNodeId])) {
        (pinData[queryNodeId] as Record<string, unknown>)[key] = value;
      } else if (target === 'trigger' && isObject(pinData[String(triggerNode.id)])) {
        const tPin = pinData[String(triggerNode.id)] as Record<string, unknown>;
        if (isObject(tPin.properties)) tPin.properties[key] = value;
      }
    }
    nodes.push({
      id: 'check_condition',
      type: 'branch',
      title: 'Check condition',
      condition: branchChoice.condition,
    });
    edges.push({ from: prevId, port: prevPort, to: 'check_condition' });
    nodes.push({
      id: 'skip_branch',
      type: 'noop',
      title: 'No action required',
    });
    edges.push({ from: 'check_condition', port: 'false', to: 'skip_branch' });
    prevId = 'check_condition';
    prevPort = 'true';
    summaryParts.push('evaluates condition branch');
  }

  const wantsWrite = promptRequestsWriteAction(prompt);
  let selectedAction: CopilotCatalogEntry | undefined;
  if (wantsWrite) {
    let bestActionScore = 0;
    const mentionsExperiment = /\b(experiment|convert|guardrail|variant)\b/.test(affirmativeLower);
    const mentionsHelpdesk = /\b(helpdesk|support|alert|notify|escalat)\b/.test(affirmativeLower);
    for (const action of actions) {
      if (action.appSlug === 'convert' && !mentionsExperiment) continue;
      let score = scoreOverlap(affirmativeTokens, `${action.appSlug} ${action.name.replaceAll('_', ' ')} ${action.description}`);
      if (action.name === 'commerce_hold_fulfillment' && /\bhold\b/.test(affirmativeLower) && /\bfulfillment\b/.test(affirmativeLower)) score += 15;
      if (action.name === 'helpdesk_add_internal_note' && mentionsHelpdesk && !/\bcreate\s+(?:a\s+)?ticket\b/.test(affirmativeLower)) score += 8;
      if (action.appSlug === 'connect' && score > 0) score += 6;
      if (matchedTrigger && action.appSlug === matchedTrigger.appSlug && score > 0) score += 2;
      if (score > bestActionScore) {
        bestActionScore = score;
        selectedAction = action;
      }
    }
  }

  let actionArgs: Record<string, unknown> | undefined;
  if (selectedAction) {
    const builtActionArgs = buildBoundArgs(
      selectedAction.inputSchema,
      matchedTrigger,
      triggerType,
      queryNodeId,
      queryOutputSchema,
      codeNodeId,
      affirmativePrompt,
      { strictRequiredWrite: true, toolName: selectedAction.name },
    );
    if (!builtActionArgs.ok) {
      return builtActionArgs;
    }
    if (triggerType === 'webhook' && builtActionArgs.webhookPreviewFields && isObject(pinData[String(triggerNode.id)])) {
      const tPin = pinData[String(triggerNode.id)] as Record<string, unknown>;
      if (isObject(tPin.body)) Object.assign(tPin.body, builtActionArgs.webhookPreviewFields);
    }
    actionArgs = builtActionArgs.args;
  }

  if (wantsApproval) {
    if (!selectedAction || !actionArgs) {
      return { ok: false, error: 'Action Ledger approval requires a matching governed tool in the catalog.' };
    }
    const entityRef = pickPrimaryEntityRef(matchedTrigger, triggerType, queryNodeId, queryOutputSchema);
    const ledgerAction =
      selectedAction.name === 'commerce_hold_fulfillment'
        ? 'commerce.hold.fulfillment'
        : `${selectedAction.appSlug}.${selectedAction.name}`;
    const approvalNode: Record<string, unknown> = {
      id: 'human_approval',
      type: 'approval',
      title: 'Action Ledger approval',
      ledgerAction,
      governedTool: selectedAction.name,
      governedSchemaHash: selectedAction.schemaHash,
      governedArgs: actionArgs,
      risk: 'high',
      target: entityRef ? { $expr: entityRef.expr } : slug,
      expiresInSec: 3600,
      input: actionArgs,
    };
    const queryProps = isObject(queryOutputSchema?.properties) ? Object.keys(queryOutputSchema!.properties!) : [];
    if (queryNodeId && queryProps.includes('total_cents')) {
      approvalNode.amountCents = { $expr: `steps.${queryNodeId}.output.total_cents` };
    }
    if (queryNodeId && queryProps.includes('currency')) {
      approvalNode.currency = { $expr: `steps.${queryNodeId}.output.currency` };
    }
    nodes.push(approvalNode);
    edges.push({ from: prevId, port: prevPort, to: 'human_approval' });
    nodes.push({
      id: 'approval_declined',
      type: 'noop',
      title: 'Approval declined',
    });
    edges.push({ from: 'human_approval', port: 'rejected', to: 'approval_declined' });
    edges.push({ from: 'human_approval', port: 'expired', to: 'approval_declined' });
    prevId = 'human_approval';
    prevPort = 'approved';
    summaryParts.push('gates writes behind Action Ledger approval');
  }

  if (selectedAction && actionArgs) {
    const actionId = 'execute_action';
    let idempotencyKey: { $expr: string } | undefined;
    if (wantsApproval) {
      idempotencyKey = { $expr: 'steps.human_approval.output.warrant.actionId' };
    } else if (selectedAction.sideEffects === 'non_idempotent') {
      const derived = pickIdempotencyExpr(matchedTrigger, triggerType, queryNodeId, queryOutputSchema, actionId);
      if (!derived) {
        return {
          ok: false,
          error: `Non-idempotent tool "${selectedAction.name}" requires an entity identifier to derive a safe idempotencyKey.`,
        };
      }
      idempotencyKey = derived;
    }
    const actionNode: Record<string, unknown> = {
      id: actionId,
      type: 'connect_tool',
      title: selectedAction.title,
      tool: selectedAction.name,
      schemaHash: selectedAction.schemaHash,
      sideEffects: selectedAction.sideEffects,
      args: actionArgs,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(wantsApproval ? { warrantRef: { $expr: 'steps.human_approval.output.warrant' } } : {}),
    };
    nodes.push(actionNode);
    edges.push({ from: prevId, port: prevPort, to: actionId });
    summaryParts.push(`executes pinned tool ${selectedAction.name}`);
  } else {
    nodes.push({
      id: 'record_result',
      type: 'transform',
      title: 'Record output',
      output: { completed: true, source: { $expr: prevId === triggerNode.id ? 'trigger' : `steps.${prevId}.output` } },
    });
    edges.push({ from: prevId, port: prevPort, to: 'record_result' });
    summaryParts.push('emits structured output');
  }

  const preservedErrorFlowSlug =
    typeof request.currentFlow?.errorFlowSlug === 'string' &&
    COPILOT_SLUG_RE.test(request.currentFlow.errorFlowSlug)
      ? request.currentFlow.errorFlowSlug
      : undefined;
  const hasCurrentFlow = isObject(request.currentFlow);
  const currentTenant = hasCurrentFlow && isObject(request.currentFlow?.tenant) ? request.currentFlow.tenant : undefined;
  const currentConsentPolicy =
    currentTenant && isObject(currentTenant.consentPolicy) ? currentTenant.consentPolicy : undefined;
  const sanitizedConsentPolicy =
    currentConsentPolicy !== undefined
      ? typeof currentConsentPolicy.cancelOnWithdrawal === 'boolean'
        ? { cancelOnWithdrawal: currentConsentPolicy.cancelOnWithdrawal }
        : {}
      : undefined;
  const effectiveConsentPolicy =
    requestedConsentOverride !== undefined
      ? { cancelOnWithdrawal: requestedConsentOverride }
      : sanitizedConsentPolicy !== undefined
        ? sanitizedConsentPolicy
        : !hasCurrentFlow
          ? { cancelOnWithdrawal: true }
          : undefined;
  const tenantBlock: Record<string, unknown> = {
    connectProfileSlug,
    ...(effectiveConsentPolicy !== undefined ? { consentPolicy: effectiveConsentPolicy } : {}),
  };

  const definition: Record<string, unknown> = {
    schema: 'archway.flows.definition.v1',
    slug,
    title,
    description: `Drafted via schema-locked Copilot: ${titleFromPrompt(prompt)}`,
    tenant: tenantBlock,
    ...(preservedErrorFlowSlug ? { errorFlowSlug: preservedErrorFlowSlug } : {}),
    trigger: triggerNode,
    nodes,
    edges,
    pinData,
  };

  return {
    ok: true,
    definition,
    summary: `${summaryParts.join(', ')}.`,
  };
}

export async function generateSchemaLockedFlowDraft(
  request: CopilotDraftRequest,
  options: CopilotDraftOptions = {},
): Promise<CopilotDraftResult> {
  if (!request || typeof request.prompt !== 'string') {
    return { ok: false, code: 'invalid_request', error: 'Prompt is required' };
  }
  const prompt = request.prompt.trim();
  if (prompt.length < 3 || prompt.length > MAX_COPILOT_PROMPT_CHARS) {
    return {
      ok: false,
      code: 'invalid_request',
      error: `Prompt must be between 3 and ${MAX_COPILOT_PROMPT_CHARS} characters`,
    };
  }
  if (request.slug !== undefined && !COPILOT_SLUG_RE.test(request.slug)) {
    return { ok: false, code: 'invalid_request', error: 'Invalid flow slug' };
  }
  if (request.connectProfileSlug !== undefined && !COPILOT_PROFILE_RE.test(request.connectProfileSlug)) {
    return { ok: false, code: 'invalid_request', error: 'Invalid connectProfileSlug' };
  }
  if (request.connectTools !== undefined) {
    if (!Array.isArray(request.connectTools)) {
      return { ok: false, code: 'invalid_request', error: 'connectTools must be an array' };
    }
    if (request.connectTools.length > MAX_COPILOT_CONNECT_TOOLS) {
      return {
        ok: false,
        code: 'invalid_request',
        error: `At most ${MAX_COPILOT_CONNECT_TOOLS} Connect tools may be supplied`,
      };
    }
  }
  if (
    scanRawSecrets(prompt).length > 0 ||
    scanRawSecrets(request.currentFlow).length > 0 ||
    scanRawSecrets(request.connectTools).length > 0
  ) {
    return {
      ok: false,
      code: 'raw_secrets_forbidden',
      error: 'Raw secrets are forbidden in Copilot prompts and flow context',
    };
  }

  const validator = options.validator ?? new PureTsFlowValidator({ strict: true });
  let catalog: CopilotCatalog;
  try {
    catalog = buildCopilotToolCatalog(
      options.manifests ?? (BUILTIN_ESTATE_MANIFESTS as unknown as readonly ExtensionManifest[]),
      request.connectTools ?? [],
      { allowLiveOverrides: options.allowLiveOverrides === true },
    );
  } catch (error) {
    return {
      ok: false,
      code: 'invalid_request',
      error: error instanceof Error ? error.message : 'Invalid tool catalog',
    };
  }

  const baselineFlow = isObject(request.currentFlow) ? structuredClone(request.currentFlow) : undefined;
  const expectedSlug =
    request.slug ??
    (typeof baselineFlow?.slug === 'string' && COPILOT_SLUG_RE.test(baselineFlow.slug)
      ? baselineFlow.slug
      : undefined);
  const expectedConnectProfileSlug =
    request.connectProfileSlug ??
    (isObject(baselineFlow?.tenant) &&
    typeof baselineFlow.tenant.connectProfileSlug === 'string' &&
    COPILOT_PROFILE_RE.test(baselineFlow.tenant.connectProfileSlug)
      ? baselineFlow.tenant.connectProfileSlug
      : 'default');

  const normalizedConsentPrompt = prompt.replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').toLowerCase();
  const consentEnableRe =
    /\b(?:enable|turn on)\s+(?:the\s+)?(?:cancel[\s_-]?on[\s_-]?withdrawal|withdrawal cancellation)\b|\bset\s+cancel[\s_-]?on[\s_-]?withdrawal\s+to\s+true\b|\b(?:stop|cancel)\s+(?:runs?\s+)?on\s+consent\s+withdrawal\b/g;
  const consentDisableAffirmRe =
    /\b(?:disable|turn off)\s+(?:the\s+)?(?:cancel[\s_-]?on[\s_-]?withdrawal|withdrawal cancellation)\b|\bset\s+cancel[\s_-]?on[\s_-]?withdrawal\s+to\s+false\b|\bignore\s+consent\s+withdrawal\b/g;
  const consentDisableNegatedStopRe =
    /\b(?:do not|don't|never)\s+(?:stop|cancel)\s+(?:runs?\s+)?on\s+consent\s+withdrawal\b/g;
  let requestsConsentEnable = false;
  let requestsConsentDisable = false;
  for (const segment of splitParentheticalSegments(normalizedConsentPrompt)) {
    for (const sentence of splitSentences(segment.replace(/\s+/g, ' '))) {
      for (const clause of splitContrastClauses(sentence)) {
        const directives: Array<{ kind: 'enable' | 'disable' | 'negStop'; index: number; end: number }> = [];
        for (const [kind, re] of [
          ['enable', consentEnableRe],
          ['disable', consentDisableAffirmRe],
          ['negStop', consentDisableNegatedStopRe],
        ] as const) {
          re.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = re.exec(clause)) !== null) {
            directives.push({ kind, index: m.index, end: m.index + m[0].length });
          }
        }
        directives.sort((a, b) => a.index - b.index || (a.kind === 'negStop' ? -1 : 1));
        let prevEnd = 0;
        let prevKind: 'enable' | 'disable' | 'negStop' | null = null;
        let prevNegated: boolean = false;
        for (const dir of directives) {
          if (dir.index < prevEnd) continue;
          const prefix = clause.slice(prevEnd, dir.index);
          const inheritedNegation: boolean =
            prevNegated &&
            prevKind === dir.kind &&
            /^\s*(?:,\s*(?:and|or|nor)|,|and|or|nor)\s*$/i.test(prefix);
          const negated: boolean = NEGATION_HEAD_RE.test(prefix) || inheritedNegation;
          if (dir.kind === 'enable') {
            if (!negated) requestsConsentEnable = true;
          } else {
            if (!negated) requestsConsentDisable = true;
          }
          prevEnd = dir.end;
          prevKind = dir.kind;
          prevNegated = negated;
        }
      }
    }
  }
  const requestedConsentOverride =
    requestsConsentEnable && !requestsConsentDisable
      ? true
      : requestsConsentDisable && !requestsConsentEnable
        ? false
        : undefined;
  const currentFlowHasTenant = isObject(baselineFlow) && isObject(baselineFlow.tenant);
  const expectedConsentPolicy = currentFlowHasTenant
    ? {
        present:
          Object.hasOwn(baselineFlow!.tenant as Record<string, unknown>, 'consentPolicy') &&
          (baselineFlow!.tenant as Record<string, unknown>).consentPolicy !== undefined,
        value: structuredClone((baselineFlow!.tenant as Record<string, unknown>).consentPolicy),
        ...(requestedConsentOverride !== undefined ? { allowedOverride: requestedConsentOverride } : {}),
      }
    : undefined;

  let candidate: Record<string, unknown>;
  let summary: string;
  let mode: 'deterministic' | 'llm' = 'deterministic';

  const requireApprovalForWrites = promptRequiresApproval(
    baselineFlow ? extractApprovalRemoval(prompt, baselineWritesOf(baselineFlow, catalog)).remainder : prompt,
  );
  if (options.provider) {
    const provided = await options.provider({
      prompt,
      ...(baselineFlow ? { currentFlow: structuredClone(baselineFlow) } : {}),
      catalog,
      ...(expectedSlug !== undefined ? { slug: expectedSlug } : {}),
      connectProfileSlug: expectedConnectProfileSlug,
      requireApprovalForWrites,
    });
    if (!provided.ok) {
      return { ok: false, code: 'copilot_provider_failed', error: provided.error };
    }
    candidate = provided.definition;
    summary = provided.summary?.trim() || 'Generated schema-locked flow draft via Copilot provider.';
    mode = 'llm';
  } else {
    const generated = synthesizeDeterministicFlow(
      baselineFlow ? { ...request, currentFlow: structuredClone(baselineFlow) } : request,
      catalog,
      requestedConsentOverride,
      requireApprovalForWrites,
    );
    if (!generated.ok) {
      return { ok: false, code: 'invalid_request', error: generated.error };
    }
    candidate = generated.definition;
    summary = generated.summary;
    mode = 'deterministic';
  }

  const verified = await verifySchemaLockedCandidate(candidate, catalog, validator, {
    ...(expectedSlug !== undefined ? { expectedSlug } : {}),
    expectedConnectProfileSlug,
    requireApprovalForWrites,
    ...(baselineFlow ? { currentFlow: baselineFlow, prompt } : {}),
    ...(expectedConsentPolicy !== undefined ? { expectedConsentPolicy } : {}),
  });
  if (!verified.ok) {
    return verified;
  }

  const diff = computeFlowDiff(baselineFlow, verified.definition as unknown as Record<string, unknown>);
  return {
    ok: true,
    mode,
    summary,
    definition: verified.definition,
    validation: verified.validation,
    simulation: verified.simulation,
    diff,
    usedTools: verified.usedTools,
  };
}
