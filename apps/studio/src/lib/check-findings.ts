import type { FlowAuditFinding, FlowOverlapFinding, FlowValidationFinding } from '@archwayai/flows-config';
import type { StudioFlow, StudioNode, ValidationSummary } from './types';

export type CheckSection = 'must-fix' | 'worth-a-look' | 'suggestion';

export type CheckAction = 'flow-settings';

export interface CheckFinding {
  readonly id: string;
  readonly section: CheckSection;
  readonly code: string;
  readonly nodeId?: string;
  readonly innerNodeId?: string;
  readonly action?: CheckAction;
  readonly message: string;
  readonly suggestion: string;
}

export interface SameStartFinding {
  readonly id: string;
  readonly eventName: string;
  readonly triggerKind: string;
  readonly flows: readonly string[];
  readonly reason: string;
}

export type CheckState = 'ready' | 'not-run' | 'failed';

export interface CheckReport {
  readonly state: CheckState;
  readonly mustFix: readonly CheckFinding[];
  readonly worthALook: readonly CheckFinding[];
  readonly suggestions: readonly CheckFinding[];
  readonly sameStart: readonly SameStartFinding[];
  readonly problemCount: number;
  readonly firstProblem?: CheckFinding;
  readonly suggestionsUnavailable: boolean;
}

export interface CheckInput {
  readonly flow: StudioFlow;
  readonly validation: ValidationSummary | null | undefined;
  readonly validationFailed?: boolean;
  readonly audit?: { readonly findings: readonly FlowAuditFinding[] } | 'unavailable' | null;
  readonly overlaps?: readonly FlowOverlapFinding[];
  readonly pendingInspectorErrors?: Readonly<Record<string, string>>;
}

const RULE_SUGGESTIONS: readonly (readonly [string, string])[] = [
  ['R02_', 'Connect this step to the flow, or remove it.'],
  ['R03_', 'Open the step and pick the value again from the data list.'],
  ['R04_', 'Open the step and choose a field for every condition.'],
  ['R05_', 'Add an idempotency key so the action never runs twice.'],
  ['R06_', 'Choose the app action again so its fields are up to date.'],
  ['R07_', 'Join the parallel paths with a merge step.'],
  ['R08_', 'Set a limit on turns and cost for the AI step.'],
  ['R09_', 'Run the command in its own sandbox.'],
  ['R10_', 'Remove the password or key and use a saved credential from Archway Connect.'],
  ['R11_', 'Read the data again after the wait so it is current.'],
];

const FALLBACK_SUGGESTION = 'Open the step and change the setting this names.';

export function suggestionForRule(rule: string): string {
  return RULE_SUGGESTIONS.find(([prefix]) => rule.startsWith(prefix))?.[1] ?? FALLBACK_SUGGESTION;
}

export function adviceForFinding(finding: { readonly rule: string; readonly path: string; readonly message: string }): string {
  const { rule, path, message } = finding;
  if (/^\$\.trigger\.cron\b/.test(path)) return 'Fix the schedule expression on the start step. It needs five parts, such as 0 9 * * 1.';
  if (/^\$\.trigger\.timezone\b/.test(path)) return 'Choose a time zone for the schedule on the start step.';
  if (/^\$\.tenant\.connectProfileSlug\b/.test(path)) return 'Pick a Connect profile in Flow settings.';
  if (/^\$\.tenant\b/.test(path)) return 'Open Flow settings and fix the tenant settings.';
  if (/^\$\.errorFlowSlug\b/.test(path)) return 'Open Flow settings and choose an error flow that exists, or clear it.';
  if (rule.startsWith('R01_')) {
    if (/Edge endpoint does not exist/i.test(message)) return 'Connect the line to a step that exists, or remove the line.';
    if (/Invalid source port/i.test(message)) return 'Reconnect the line to one of the exits this step has.';
    if (/Duplicate ID|Reserved ID/i.test(message)) return 'Give the step an ID of its own.';
    if (/switch case|Switch node/i.test(message)) return 'Open the step and give every case a name of its own and a condition.';
    if (/inline/i.test(message)) return 'Open the loop and fix the steps inside it.';
    return FALLBACK_SUGGESTION;
  }
  if (rule.startsWith('R02_')) {
    if (/cycle/i.test(message)) return 'Remove a line so the flow never goes back to an earlier step.';
    return 'Connect this step to the flow, or remove it.';
  }
  return suggestionForRule(rule);
}

const DIRECT_MESSAGE_TOOL = /^(?:resend|postmark|twilio)[._]|(?:^|[._])send_(?:email|sms)(?:[._]|$)/i;

function asNodeList(value: unknown): StudioNode[] {
  if (Array.isArray(value)) return value.filter((entry): entry is StudioNode => Boolean(entry) && typeof entry === 'object');
  if (value && typeof value === 'object' && Array.isArray((value as { nodes?: unknown }).nodes)) {
    return asNodeList((value as { nodes: unknown }).nodes);
  }
  return [];
}

function childNodeLists(node: StudioNode): StudioNode[][] {
  const lists: StudioNode[][] = [asNodeList(node.body), asNodeList(node.definition), asNodeList(node.nodes)];
  if (Array.isArray(node.branches)) {
    for (const branch of node.branches) lists.push(asNodeList(branch));
  }
  return lists;
}

export function collectNodes(nodes: readonly StudioNode[], depth = 0): StudioNode[] {
  if (depth > 8) return [];
  const all: StudioNode[] = [];
  for (const node of nodes) {
    all.push(node);
    for (const list of childNodeLists(node)) all.push(...collectNodes(list, depth + 1));
  }
  return all;
}

export function selectableStepId(flow: StudioFlow, nodeId: string): string {
  if (flow.trigger.id === nodeId) return nodeId;
  for (const top of flow.nodes) {
    if (top.id === nodeId) return nodeId;
    if (collectNodes([top]).some(entry => entry.id === nodeId)) return top.id;
  }
  return nodeId;
}

export function isDirectMessageStep(node: StudioNode): boolean {
  return typeof node.tool === 'string' && DIRECT_MESSAGE_TOOL.test(node.tool);
}

export function findDirectMessageSteps(flow: StudioFlow): StudioNode[] {
  return collectNodes(flow.nodes).filter(isDirectMessageStep);
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function resolveFindingNodes(flow: StudioFlow, path: string): { readonly ownerId?: string; readonly innerId?: string } {
  const parts = path.split('.');
  if (parts[0] !== '$' || parts[1] !== 'nodes' || !/^\d+$/.test(parts[2] ?? '')) return {};
  const owner = flow.nodes[Number(parts[2])];
  if (!owner) return {};
  let innerId = owner.id;
  let container: Record<string, unknown> = owner;
  let list: unknown[] | undefined;
  for (const part of parts.slice(3)) {
    if (/^\d+$/.test(part)) {
      const entry = list?.[Number(part)];
      list = undefined;
      if (isRecordValue(entry) && typeof entry.id === 'string') {
        container = entry;
        innerId = entry.id;
      } else if (Array.isArray(entry)) {
        list = entry;
      }
      continue;
    }
    const value = container[part];
    list = undefined;
    if (Array.isArray(value)) list = value;
    else if (isRecordValue(value)) container = value;
  }
  return { ownerId: owner.id, innerId };
}

function nodeIdForFinding(validation: ValidationSummary, finding: FlowValidationFinding): string | undefined {
  for (const [nodeId, list] of validation.findingsByNode) {
    if (list.includes(finding)) return nodeId;
  }
  return undefined;
}

function fromValidation(flow: StudioFlow, validation: ValidationSummary): CheckFinding[] {
  return validation.findings.map((finding, index) => {
    const mapped = nodeIdForFinding(validation, finding);
    const nested = resolveFindingNodes(flow, finding.path);
    const nodeId = mapped;
    const innerNodeId = nested.ownerId === nodeId && nested.innerId && nested.innerId !== nodeId ? nested.innerId : undefined;
    const action: CheckAction | undefined = nodeId ? undefined : 'flow-settings';
    return {
      id: `local:${index}:${finding.rule}`,
      section: finding.severity === 'error' ? 'must-fix' : 'worth-a-look',
      code: finding.rule,
      ...(nodeId ? { nodeId } : {}),
      ...(innerNodeId ? { innerNodeId } : {}),
      ...(action ? { action } : {}),
      message: finding.message,
      suggestion: adviceForFinding(finding),
    };
  });
}

function fromPendingInspectorErrors(flow: StudioFlow, errors: Readonly<Record<string, string>>): CheckFinding[] {
  return Object.entries(errors).map(([nodeId, message]) => ({
    id: `pending:${nodeId}`,
    section: 'must-fix' as const,
    code: 'UNSAVED_INPUT',
    nodeId: selectableStepId(flow, nodeId),
    ...(selectableStepId(flow, nodeId) !== nodeId ? { innerNodeId: nodeId } : {}),
    message,
    suggestion: 'Open the step and fix this input, or put back the last good value. Until then the flow cannot be saved or published.',
  }));
}

function fromAudit(findings: readonly FlowAuditFinding[]): CheckFinding[] {
  return findings.map(finding => ({
    id: `audit:${finding.id}`,
    section: finding.severity === 'error' ? 'must-fix' : finding.severity === 'warning' ? 'worth-a-look' : 'suggestion',
    code: finding.code,
    ...(finding.nodeId ? { nodeId: finding.nodeId } : {}),
    message: finding.message,
    suggestion: finding.suggestion,
  }));
}

function directMessageWarnings(flow: StudioFlow): CheckFinding[] {
  return findDirectMessageSteps(flow).map(node => ({
    id: `message:${node.id}`,
    section: 'worth-a-look',
    code: 'DIRECT_CUSTOMER_MESSAGE',
    nodeId: node.id,
    message: 'This step sends an email or text message to a customer directly.',
    suggestion: 'Start a flow in Campaigns instead. Campaigns checks that the customer agreed to get messages.',
  }));
}

function fromOverlaps(overlaps: readonly FlowOverlapFinding[]): SameStartFinding[] {
  return overlaps.map((overlap, index) => ({
    id: `overlap:${index}:${overlap.eventName}`,
    eventName: overlap.eventName,
    triggerKind: overlap.triggerKind,
    flows: overlap.flows,
    reason: overlap.reason,
  }));
}

export function buildCheckReport(input: CheckInput): CheckReport {
  const auditFindings = input.audit && input.audit !== 'unavailable' ? fromAudit(input.audit.findings) : [];
  const sameStart = fromOverlaps(input.overlaps ?? []);
  const suggestionsUnavailable = input.audit === 'unavailable';
  const state: CheckState = input.validationFailed ? 'failed' : input.validation ? 'ready' : 'not-run';
  const local = state === 'ready' && input.validation ? fromValidation(input.flow, input.validation) : [];
  const pending = fromPendingInspectorErrors(input.flow, input.pendingInspectorErrors ?? {});
  const all = [...pending, ...local, ...directMessageWarnings(input.flow), ...auditFindings];
  const mustFix = all.filter(finding => finding.section === 'must-fix');
  const worthALook = all.filter(finding => finding.section === 'worth-a-look');
  const suggestions = all.filter(finding => finding.section === 'suggestion');
  const firstProblem = mustFix[0] ?? worthALook[0];
  return {
    state,
    mustFix,
    worthALook,
    suggestions,
    sameStart,
    problemCount: mustFix.length + worthALook.length,
    ...(firstProblem ? { firstProblem } : {}),
    suggestionsUnavailable,
  };
}

export type CheckTone = 'ok' | 'warn' | 'error' | 'unknown';

export function checkButtonView(report: CheckReport): { readonly label: string; readonly tone: CheckTone } {
  if (report.state === 'failed') return { label: 'Check did not run', tone: 'unknown' };
  if (report.state === 'not-run') return { label: 'Check', tone: 'unknown' };
  if (report.problemCount === 0) return { label: 'No problems', tone: 'ok' };
  const label = `${report.problemCount} problem${report.problemCount === 1 ? '' : 's'}`;
  return { label, tone: report.mustFix.length > 0 ? 'error' : 'warn' };
}

export function publishBlocked(report: CheckReport): boolean {
  return report.state !== 'ready' || report.mustFix.length > 0;
}

export function sameStartText(entry: SameStartFinding): string {
  const count = entry.flows.length;
  return `${count} other automation${count === 1 ? '' : 's'} also start${count === 1 ? 's' : ''} on this event`;
}
