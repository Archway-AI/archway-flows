import { canonicalizeJson } from '@archwayai/flows-config';
import type { CopilotCatalog } from './copilot.js';
import { isObject } from './json-schema.js';

type FlowNode = Record<string, unknown> & { readonly id: string; readonly type: string };

export interface CandidateNode {
  readonly node: Record<string, unknown>;
  readonly path: string;
}

interface ApprovalGate {
  readonly id: string;
  readonly names: readonly string[];
}

export interface BaselineWrite {
  readonly id: string;
  readonly names: readonly string[];
  readonly action: string;
  readonly args: string;
  readonly governed: boolean;
  readonly gates: readonly ApprovalGate[];
}

interface NodeScope {
  readonly nodes: readonly FlowNode[];
  readonly edges: readonly { readonly from: string; readonly to: string; readonly port: string }[];
}

const DECLINED_PORTS: ReadonlySet<unknown> = new Set(['rejected', 'expired']);
const READ_ONLY_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);
const WARRANT_SOURCE_RE = /^steps\.([A-Za-z0-9_-]+)\.output\.warrant$/;
const SCOPE_FILLER_WORDS: ReadonlySet<string> = new Set(
  (
    'a an the this that these those our my its any all every each existing current mandatory required manual human ' +
    'approval approvals approve approved review reviews sign off signoff signoffs ledger ledgers ' +
    'step steps node nodes gate gates requirement requirements check checks stage stages block blocks action actions tool tools write writes call calls ' +
    'for from before on in of to flow workflow entirely completely altogether now please'
  ).split(' '),
);

const APPROVAL_REASON_RE = /\s(?:because|since|so)\s.*$/;
const COURTESY_RE = /^(?:(?:please|thanks|thank you)\s*)*$/;
const RETRACTION_RE = new RegExp(
  [
    '\\b(?:actually|revert|restor(?:e|es|ing)|reinstate|roll\\s*back|back|undo|disregard|ignore|forget|cancel|scratch|retract|abort|stop)\\b',
    '\\b(?:minus|save|besides|bar|barring|beyond|exclud\\w*|except\\w*|exempt\\w*|omit\\w*|skip\\w*|without|unless|until)\\b',
    '\\b(?:however|though|although|otherwise|rather|or|probably|possibly|maybe|perhaps|might|may|could|should|unsure|think|guess)\\b',
    '\\b(?:nah|nope|jk|kidding|in\\s+case|as\\s+(?:before|usual|is))\\b',
  ].join('|'),
  'u',
);
const APPROVAL_KEEPING_RE = new RegExp(
  [
    '\\b(?:first|last|again|previous|original|earlier|later|still|stays?|remains?|keep\\w*|retain\\w*|preserv\\w*)\\b',
    '\\b(?:ask\\w*|confirm\\w*|permission|consent|await\\w*|verif\\w*|check\\w*|decid\\w*|decision|agree\\w*|allow\\w*|yes|ok|okay|human|manager|manual\\w*|requir\\w*|must|needs?)\\b',
    'approv|review|authori[sz]|sign[\\s_-]?offs?|ledger|gated?\\b|sanction',
  ].join('|'),
  'u',
);
const DEFERRAL_RE = /\b(?:not|cannot|never|no|nor|none|ones?|just|only|it|them|they|those|these|that)\b|n't\b/;
const EDIT_WORD = "[\\p{L}\\p{N}#@$][\\p{L}\\p{N}#@:._/'-]*";
const EDIT_PREPOSITION = '(?:to|for|of|as|with|called|named|saying|in|on|after|before|from|about)';
const EDIT_CONNECTIVE = '(?:so|by|if|when|until|while|where|who|whom|whose|which|because|since|via|at|into|per)';
const EDIT_VALUE_WORD = `(?!(?:${EDIT_PREPOSITION}|${EDIT_CONNECTIVE})(?:\\s|$))${EDIT_WORD}`;
const EDIT_VALUE = `${EDIT_VALUE_WORD}(?:\\s+${EDIT_VALUE_WORD}){0,3}`;
const EDIT_ARTICLE = '(?:(?:an?|the|another|new)\\s+){0,2}';
const EDIT_DURATION = '\\d+(?:\\.\\d+)?[\\s-]?(?:s|m|h|d|ms|sec|min|hr|second|minute|hour|day|week)s?';
const EDIT_STEP = `(?:the\\s+)?(?:(?:${EDIT_VALUE_WORD}\\s+){0,3}(?:step|node|branch|trigger|flow|workflow)|[a-z0-9]+(?:[_-][a-z0-9]+)+)`;
const EDIT_PLACE = `(?:\\s+(?:after|before|to|in)\\s+${EDIT_STEP})?`;
const EDIT_TARGET = `(?:\\s+quoted)?(?:\\s+${EDIT_PREPOSITION}\\s+${EDIT_VALUE})?`;
const EDIT_MESSAGE = '(?:slack|email|notification|message|alert)s?(?:\\s+(?:notification|message|alert|step)s?)?';
const INDEPENDENT_EDIT_RE = new RegExp(
  `^(?:(?:please|also)\\s+)*(?:${[
    `add\\s+${EDIT_ARTICLE}(?:(?:short|${EDIT_DURATION})\\s+)?(?:delay|wait)(?:\\s+step)?(?:\\s+(?:of|for)\\s+${EDIT_DURATION})?${EDIT_PLACE}`,
    `add\\s+${EDIT_ARTICLE}(?:step|branch|log)(?:\\s+step)?${EDIT_PLACE}`,
    `add\\s+${EDIT_ARTICLE}(?:${EDIT_WORD}\\s+)?tag${EDIT_TARGET}`,
    `(?:add|send)\\s+${EDIT_ARTICLE}${EDIT_MESSAGE}${EDIT_TARGET}`,
    `(?:update|change|rename|set)\\s+(?:the\\s+)?(?:(?:order|flow|workflow)\\s+)?(?:title|name|description|threshold|channel|recipient|message|delay|wait)(?:\\s+quoted|\\s+(?:to|as)\\s+${EDIT_VALUE})?`,
    `tag\\s+(?:the\\s+)?orders?(?:\\s+(?:as|with)\\s+${EDIT_VALUE}|\\s+${EDIT_WORD})?`,
  ].join('|')})(?:\\s+(?:please|thanks|thank\\s+you))?$`,
  'u',
);
const BLANKET_SCOPE_RE = /^(?:the\s+)?(?:all|every)\b/;
const BLANKET_REMOVAL_RE = new RegExp(
  '^(?:the\\s+)?(?:all|every)\\s+(?:(?:the|our|its|existing|current|mandatory|required|manual|human|action)\\s+)*' +
    '(?:approv(?:e|ed|als?)|reviews?|sign[\\s-]?offs?|ledgers?)' +
    '(?:\\s+(?:step|node|gate|requirement|check|stage|block)s?)?(?:\\s+(?:entirely|completely|altogether|now|please))*$',
);

function isFlowNode(value: unknown): value is FlowNode {
  return isObject(value) && typeof value.id === 'string' && typeof value.type === 'string';
}

function scopeOf(rawNodes: readonly unknown[], rawEdges: unknown): NodeScope {
  const nodes = rawNodes.filter(isFlowNode);
  const edges = Array.isArray(rawEdges)
    ? rawEdges.filter(isObject).map(edge => ({ from: String(edge.from), to: String(edge.to), port: String(edge.port) }))
    : nodes.slice(1).map((node, index) => ({ from: nodes[index]!.id, to: node.id, port: 'out' }));
  return { nodes, edges };
}

function childScopes(value: unknown): NodeScope[] {
  if (Array.isArray(value)) return value.some(isFlowNode) ? [scopeOf(value, undefined)] : value.flatMap(childScopes);
  if (!isObject(value)) return [];
  return Array.isArray(value.nodes) ? [scopeOf(value.nodes, value.edges)] : Object.values(value).flatMap(childScopes);
}

function approvedNodeIds(scope: NodeScope, approvalId: string): Set<string> {
  const targets = new Map<string, string[]>();
  for (const edge of scope.edges) {
    const known = targets.get(edge.from);
    if (known) known.push(edge.to);
    else targets.set(edge.from, [edge.to]);
  }
  const pending = scope.edges.filter(edge => edge.from === approvalId && !DECLINED_PORTS.has(edge.port)).map(edge => edge.to);
  const reached = new Set<string>();
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (reached.has(id)) continue;
    reached.add(id);
    pending.push(...(targets.get(id) ?? []));
  }
  return reached;
}

function isBaselineWrite(node: FlowNode, catalog: CopilotCatalog): boolean {
  if (node.type === 'approval') return false;
  if (node.warrantRef !== undefined || node.sideEffects === 'idempotent' || node.sideEffects === 'non_idempotent') return true;
  if (node.type === 'connect_tool') return catalog.tools.get(String(node.tool))?.sideEffects !== 'none';
  if (node.type === 'http_request') return !READ_ONLY_METHODS.has(String(node.method ?? 'GET').toUpperCase());
  return node.type === 'subflow' && !isObject(node.definition);
}

function actionOf(node: Record<string, unknown>): string {
  return typeof node.tool === 'string' ? `tool:${node.tool}` : `type:${String(node.type)}`;
}

function namesOf(...values: readonly unknown[]): string[] {
  return values.filter((value): value is string => typeof value === 'string' && value !== '').map(value => value.toLowerCase());
}

function collectBaselineWrites(scope: NodeScope, catalog: CopilotCatalog, inherited: readonly ApprovalGate[]): BaselineWrite[] {
  const approvals = scope.nodes
    .filter(node => node.type === 'approval')
    .map(node => ({ gate: { id: node.id.toLowerCase(), names: namesOf(node.id, node.title) }, nodeId: node.id, reached: approvedNodeIds(scope, node.id) }));
  const gatesOf = (node: FlowNode): readonly ApprovalGate[] => {
    if (node.warrantRef === undefined) return [...inherited, ...approvals.filter(({ reached }) => reached.has(node.id)).map(({ gate }) => gate)];
    const source = isObject(node.warrantRef) ? WARRANT_SOURCE_RE.exec(String(node.warrantRef.$expr))?.[1] : undefined;
    const own = approvals.find(({ nodeId }) => nodeId === source)?.gate;
    return [...inherited, own ?? { id: source?.toLowerCase() ?? '', names: namesOf(source) }];
  };
  return scope.nodes.flatMap(node => {
    const gates = gatesOf(node);
    const nested = Object.values(node).flatMap(childScopes).flatMap(child => collectBaselineWrites(child, catalog, gates));
    if (!isBaselineWrite(node, catalog)) return nested;
    const write = {
      id: node.id,
      names: namesOf(node.id, node.title, node.tool),
      action: actionOf(node),
      args: canonicalizeJson(node.args ?? {}),
      governed: gates.length > 0,
      gates,
    };
    return [write, ...nested];
  });
}

export function baselineWritesOf(currentFlow: Record<string, unknown>, catalog: CopilotCatalog): BaselineWrite[] {
  return childScopes(currentFlow).flatMap(scope => collectBaselineWrites(scope, catalog, []));
}

export function replaceIdentifier(text: string, identifier: string, replacement: string): string {
  if (/^[a-z]*$/.test(identifier)) return text;
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`, 'g'), replacement);
}

function scopeWords(text: string): Set<string> {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word !== '' && !SCOPE_FILLER_WORDS.has(word));
  return new Set(words.map(word => (word.length > 3 ? word.replace(/s$/, '') : word)));
}

function matchByWords<T extends { readonly names: readonly string[] }>(candidates: readonly T[], wanted: ReadonlySet<string>): T[] {
  const covering = (exact: boolean): T[] =>
    candidates.filter(({ names }) =>
      names.some(name => {
        const words = scopeWords(name);
        return (!exact || words.size === wanted.size) && [...wanted].every(word => words.has(word));
      }),
    );
  const exact = covering(true);
  return exact.length > 0 ? exact : covering(false);
}

function mentionsBaselineStep(text: string, baseline: readonly BaselineWrite[]): boolean {
  const words = scopeWords(text);
  if (words.size === 0) return true;
  const names = baseline.flatMap(write => [write, ...write.gates].flatMap(step => step.names));
  return names.some(
    name =>
      [...scopeWords(name)].some(word => words.has(word)) ||
      [name, name.replace(/[^\p{L}\p{N}_-]+/gu, '_')].some(form => replaceIdentifier(text, form, '') !== text),
  );
}

export function isHarmlessLeftover(clause: string, gateIds: readonly string[]): boolean {
  if (COURTESY_RE.test(clause)) return true;
  const text = gateIds.reduce((current, id) => replaceIdentifier(current, id, 'approval'), clause);
  return INDEPENDENT_EDIT_RE.test(text) && !RETRACTION_RE.test(text) && !APPROVAL_KEEPING_RE.test(text) && !DEFERRAL_RE.test(text);
}

export function approvalScopeOf(subject: string, baseline: readonly BaselineWrite[]): string {
  const reason = APPROVAL_REASON_RE.exec(subject);
  if (!reason || BLANKET_SCOPE_RE.test(subject) || RETRACTION_RE.test(reason[0]) || mentionsBaselineStep(reason[0], baseline)) return subject;
  return subject.slice(0, reason.index);
}

export function resolveReleasedWrites(subject: string, baseline: readonly BaselineWrite[]): BaselineWrite[] {
  const governed = baseline.filter(write => write.governed);
  if (BLANKET_SCOPE_RE.test(subject)) return BLANKET_REMOVAL_RE.test(subject.trim()) ? governed : [];
  const gates = [...new Set(governed.flatMap(write => write.gates))];
  const mentions = (name: string): boolean => replaceIdentifier(subject, name, '') !== subject;
  const namedGates = gates.filter(gate => mentions(gate.id));
  const namedWrites = baseline.filter(write => write.names.some(mentions));
  if (namedGates.length > 1 || namedWrites.length > 1) return [];
  const behindOnly = (gate: ApprovalGate): BaselineWrite[] => governed.filter(write => write.gates.every(candidate => candidate === gate));
  const pool = (namedGates[0] ? behindOnly(namedGates[0]) : baseline).filter(write => namedWrites.length === 0 || namedWrites.includes(write));
  const identifiers = [...namedGates.map(gate => gate.id), ...namedWrites.flatMap(write => write.names)];
  const wanted = scopeWords(identifiers.reduce((text, name) => replaceIdentifier(text, name, ' '), subject));
  if (wanted.size === 0) {
    if (namedGates.length > 0 || namedWrites.length > 0) return pool.filter(write => write.governed);
    return gates.length === 1 ? governed : [];
  }
  const matched = matchByWords(pool, wanted);
  if (matched.length > 0 || namedWrites.length > 0) return matched.length === 1 ? matched.filter(write => write.governed) : [];
  const matchedGates = matchByWords(namedGates.length > 0 ? namedGates : gates, wanted);
  return matchedGates.length === 1 ? behindOnly(matchedGates[0]!) : [];
}

export function findUngatedGovernedWrites(
  baselineWrites: readonly BaselineWrite[],
  released: ReadonlySet<BaselineWrite>,
  catalog: CopilotCatalog,
  candidateNodes: readonly CandidateNode[],
  gatedNodes: ReadonlySet<Record<string, unknown>>,
): CandidateNode[] {
  const baseline = baselineWrites.map(write => (released.has(write) ? { ...write, governed: false } : write));
  const governed = baseline.filter(write => write.governed);
  if (governed.length === 0) return [];
  const governedIds = new Set(governed.map(write => write.id));
  const governedActions = new Set(governed.map(write => write.action));
  const gated = candidateNodes.filter(({ node }) => gatedNodes.has(node));
  const hasMissingWrite = governed.some(
    write => !gated.some(({ node }) => node.id === write.id || actionOf(node) === write.action),
  );
  return candidateNodes.filter(({ node }) => {
    if (gatedNodes.has(node) || node.type !== 'connect_tool') return false;
    if (catalog.tools.get(String(node.tool))?.sideEffects === 'none') return false;
    const action = actionOf(node);
    const wasUngoverned = baseline.some(
      write =>
        !write.governed &&
        write.id === node.id &&
        write.action === action &&
        (!governedActions.has(action) || write.args === canonicalizeJson(node.args ?? {})),
    );
    return !wasUngoverned && (hasMissingWrite || governedIds.has(String(node.id)) || governedActions.has(action));
  });
}
