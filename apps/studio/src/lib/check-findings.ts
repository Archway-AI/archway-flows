import { controlIssues, pathsBlockedBySkip } from './control-issues';
import type { FlowAuditFinding, FlowOverlapFinding, FlowValidationFinding } from '@archwayai/flows-config';
import { isStepDisabled } from '../components/FlowNodeCard';
import { canSkipStep, MARKED_OFF_WARNING, ROUTING_ADVICE, findSkippedStepReferences, isDirectMessageTool, readRunMode } from './run-mode';
import type { ExtensionManifest, PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import { DEFAULT_STUDIO_MANIFESTS, inspectFlowUnavailableOptionalSteps } from './capabilities';
import {
  findManualReviewItems,
  findMigrationPlaceholderNodes,
  formatManualReviewFindingMessage,
} from './migration-placeholders';
import type { StudioFlow, StudioNode, ValidationSummary } from './types';
import type { OverlapsResult, ServerAuditResult } from './insights-api';
import { friendlyStepText } from './friendly-text';

export type ServerCheckState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'error' }
  | { readonly status: 'blocked'; readonly secretPaths: readonly string[] }
  | { readonly status: 'ready'; readonly result: ServerAuditResult };

export type CheckSection = 'must-fix' | 'worth-a-look' | 'suggestion';

export type CheckAction = 'flow-settings';

export interface CheckFinding {
  readonly id: string;
  readonly section: CheckSection;
  readonly code: string;
  readonly nodeId?: string;
  readonly innerNodeId?: string;
  readonly action?: CheckAction;
  readonly optionalStep?: { readonly toolError?: FlowValidationFinding };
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
  readonly rawSecretPaths?: readonly string[];
  readonly availableManifests?: readonly ExtensionManifest[] | null;
  readonly blocksUnavailableOptionalSteps?: boolean;
  readonly connectDiscoveryIncomplete?: boolean;
  readonly liveConnectTools?: readonly PinnedConnectToolDescriptor[];
}

const RULE_SUGGESTIONS: readonly (readonly [string, string])[] = [
  ['R02_', 'Connect this step to the automation, or remove it.'],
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

const REFRESH_TOOLS = 'Select Refresh tools in Settings, or reopen the draft to check again.';
const FALLBACK_SUGGESTION = 'Open the step and change the setting this names.';

export function suggestionForRule(rule: string): string {
  return RULE_SUGGESTIONS.find(([prefix]) => rule.startsWith(prefix))?.[1] ?? FALLBACK_SUGGESTION;
}

export function adviceForFinding(finding: { readonly rule: string; readonly path: string; readonly message: string }): string {
  const { rule, path, message } = finding;
  if (rule === 'ACCOUNT_LIST_UNAVAILABLE') return 'Refresh the page or check your connection to check accounts.';
  if (rule === 'CONNECT_DISCOVERY_INCOMPLETE') return REFRESH_TOOLS;
  if (message.includes('must start with ^')) {
    return 'Open the step and start the field pattern with ^, or remove the pattern.';
  }
  if (
    message.includes('too many variable repeats') ||
    message.includes('unsupported regex features') ||
    message.includes('not a valid regular expression')
  ) {
    return 'Open the step and simplify the field pattern, or remove it.';
  }
  if (message.includes('JSON Schema keyword that Flows does not support')) {
    return 'Open the step and simplify the output schema to supported JSON Schema fields.';
  }
  if (rule === 'OPTIONAL_STEP_UNAVAILABLE') {
    return 'Replace this step with an available step, or connect a provider that supports it before publishing.';
  }
  if (rule === 'MIGRATION_PLACEHOLDER_UNRESOLVED') {
    return 'Replace this unresolved migration placeholder with a supported step, or remove it before publishing.';
  }
  if (rule === 'MIGRATION_REVIEW_REQUIRED') {
    return 'Inspect the migration review reasons on this step and select Mark reviewed before publishing.';
  }
  if (/^\$\.trigger\.cron\b/.test(path)) return 'Fix the schedule expression on the start step. It needs five parts, such as 0 9 * * 1.';
  if (/^\$\.trigger\.timezone\b/.test(path)) return 'Choose a time zone for the schedule on the start step.';
  if (/^\$\.tenant\.connectProfileSlug\b/.test(path)) return "Pick a Connect profile in this automation's settings.";
  if (/^\$\.tenant\b/.test(path)) return "Open this automation's settings and fix the tenant settings.";
  if (/^\$\.errorFlowSlug\b/.test(path)) return "Open this automation's settings and choose an error automation that exists, or clear it.";
  if (rule.startsWith('R01_')) {
    if (/Edge endpoint does not exist/i.test(message)) return 'Connect the line to a step that exists, or remove the line.';
    if (/Invalid source port/i.test(message)) return 'Reconnect the line to one of the exits this step has.';
    if (/Duplicate ID|Reserved ID/i.test(message)) return 'Give the step an ID of its own.';
    if (/switch case|Switch node/i.test(message)) return 'Open the step and give every case a name of its own and a condition.';
    if (/inline/i.test(message)) return 'Open the loop and fix the steps inside it.';
    return FALLBACK_SUGGESTION;
  }
  if (rule.startsWith('R02_')) {
    if (/cycle/i.test(message)) return 'Remove a line so the automation never goes back to an earlier step.';
    return 'Connect this step to the automation, or remove it.';
  }
  if (rule === 'ACCOUNT_REQUIRED') return 'Connect the account or choose another one.';
  if (rule === 'ACCOUNT_STATUS_WARNING') {
    if (message.includes('key typed into this step')) {
      return 'Open the step and set the sign-in, or keep it without that key.';
    }
    return 'Check the account in Connected accounts, or publish if it is set on the server.';
  }
  return suggestionForRule(rule);
}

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

export function withoutUnfinishedRuleFindings(
  flow: StudioFlow,
  validation: ValidationSummary,
  pendingErrors: Readonly<Record<string, string>>,
): ValidationSummary {
  const unfinished = new Set(Object.keys(pendingErrors).map(nodeId => selectableStepId(flow, nodeId)));
  if (unfinished.size === 0) return validation;
  const hidden = new Set<FlowValidationFinding>();
  const findingsByNode = new Map<string, FlowValidationFinding[]>();
  for (const [nodeId, list] of validation.findingsByNode) {
    const kept = list.filter(finding => {
      const drop = finding.rule.startsWith('R04_') && unfinished.has(nodeId);
      if (drop) hidden.add(finding);
      return !drop;
    });
    findingsByNode.set(nodeId, kept);
  }
  if (hidden.size === 0) return validation;
  const findings = validation.findings.filter(finding => !hidden.has(finding));
  return {
    ...validation,
    findings,
    findingsByNode,
    errorCount: findings.filter(finding => finding.severity === 'error').length,
    warningCount: findings.filter(finding => finding.severity === 'warning').length,
  };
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
  return typeof node.tool === 'string' && readRunMode(node) !== 'draft' && isDirectMessageTool(node.tool);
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
    else if (isRecordValue(value)) {
      container = value;
      if (typeof value.id === 'string') innerId = value.id;
    }
  }
  return { ownerId: owner.id, innerId };
}

function nodeIdForFinding(validation: ValidationSummary, finding: FlowValidationFinding): string | undefined {
  for (const [nodeId, list] of validation.findingsByNode) {
    if (list.includes(finding)) return nodeId;
  }
  return undefined;
}

function fromValidation(
  flow: StudioFlow,
  validation: ValidationSummary,
  unfinished: ReadonlySet<string>,
  optional: readonly CheckFinding[],
): CheckFinding[] {
  const kept = validation.findings.filter(finding => {
    if (optional.some(item => item.optionalStep?.toolError === finding)) return false;
    if (!finding.rule.startsWith('R04_')) return true;
    const owner = nodeIdForFinding(validation, finding);
    return owner === undefined || !unfinished.has(owner);
  });
  return kept.map(finding => {
    const index = validation.findings.indexOf(finding);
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
    suggestion: 'Open the step and fix this input, or put back the last good value. Until then the automation cannot be saved or published.',
  }));
}

function localKeys(validation: ValidationSummary | null | undefined): Set<string> {
  const keys = new Set<string>();
  for (const finding of validation?.findings ?? []) {
    keys.add(`${finding.rule}\u0000${finding.message}`);
    keys.add(`${finding.rule}\u0000${finding.message} (${finding.path})`);
  }
  return keys;
}

function fromAudit(
  findings: readonly FlowAuditFinding[],
  skipKeys: ReadonlySet<string>,
  unfinished: ReadonlySet<string>,
): CheckFinding[] {
  const result: CheckFinding[] = [];
  for (const finding of findings) {
    if (finding.code === 'FLOW_OVERLAP' || finding.code === 'DRAFT_NODE_REFERENCED') continue;
    if (finding.code.startsWith('R04_') && finding.nodeId !== undefined && unfinished.has(finding.nodeId)) continue;
    if (skipKeys.has(`${finding.code}\u0000${finding.message}`)) continue;
    result.push({
      id: `audit:${finding.id}`,
      section: finding.severity === 'error' ? 'must-fix' : finding.severity === 'warning' ? 'worth-a-look' : 'suggestion',
      code: finding.code,
      ...(finding.nodeId ? { nodeId: finding.nodeId } : {}),
      ...(!finding.nodeId ? { action: 'flow-settings' as const } : {}),
      message: finding.message,
      suggestion: finding.suggestion,
    });
  }
  return result;
}

function rawSecretFindings(paths: readonly string[]): CheckFinding[] {
  return paths.map(path => ({
    id: `local:RAW_SECRET:${path}`,
    section: 'must-fix',
    code: 'RAW_SECRET',
    message: `A raw secret is typed into this automation at ${path}, so the check was not sent to the server.`,
    suggestion: 'Move it into a saved connection or secret in Archway Connect, then check again.',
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

function skippedStepWarnings(flow: StudioFlow): CheckFinding[] {
  return findSkippedStepReferences(flow)
    .map(reference => ({
      id: `skipped:${reference.nodeId}:${reference.skippedId}`,
      section: 'worth-a-look',
      code: 'DRAFT_NODE_REFERENCED',
      nodeId: reference.nodeId,
      message: `"${reference.nodeName}" uses the result of "${reference.skippedName}", which is set to Skipped and never runs.`,
      suggestion: `Set "${reference.skippedName}" to Runs by itself, or stop using its result.`,
    }));
}

function optionalStepFindings(input: CheckInput): CheckFinding[] {
  const { flow, availableManifests, liveConnectTools } = input;
  if (availableManifests === undefined) return [];
  const findings: CheckFinding[] = [];
  for (const usage of inspectFlowUnavailableOptionalSteps(flow, availableManifests ?? DEFAULT_STUDIO_MANIFESTS, liveConnectTools)) {
    for (const nodeId of usage.nodeIds) {
      const ownerId = selectableStepId(flow, nodeId);
      const toolError = input.validationFailed ? undefined : input.validation?.findingsByNode.get(ownerId)?.find(error =>
        (error.rule === 'UNKNOWN_TOOL' || error.rule === 'CONNECT_DISCOVERY_INCOMPLETE') &&
        (resolveFindingNodes(flow, error.path).innerId ?? ownerId) === nodeId);
      const unknown = availableManifests === null ||
        (usage.kind !== 'event' && (input.connectDiscoveryIncomplete || toolError?.rule === 'CONNECT_DISCOVERY_INCOMPLETE'));
      const code = unknown ? 'OPTIONAL_STEP_UNKNOWN' : 'OPTIONAL_STEP_UNAVAILABLE';
      findings.push({
        id: `optional:${ownerId}:${nodeId}:${usage.operation}`,
        section: toolError?.severity === 'error' || (!unknown && input.blocksUnavailableOptionalSteps) ? 'must-fix' : 'worth-a-look',
        code: toolError?.rule ?? code,
        optionalStep: { toolError },
        nodeId: ownerId,
        ...(nodeId !== ownerId ? { innerNodeId: nodeId } : {}),
        message: unknown
          ? `Studio could not verify whether ${usage.name} is available for ${usage.appName}.`
          : `${usage.name} is an optional ${usage.appName} step that is not available in this deployment.`,
        suggestion: unknown
          ? usage.kind === 'event' ? 'Reopen the draft to check the start event again.' : REFRESH_TOOLS
          : 'Replace this step with an available step, or connect a provider that supports it before publishing.',
      });
    }
  }
  return findings;
}

export function setupFindings(validation: ValidationSummary, report: CheckReport, nodeId: string): FlowValidationFinding[] {
  const original = validation.findingsByNode.get(nodeId) ?? [];
  const steps = [...report.mustFix, ...report.worthALook].filter(item => item.nodeId === nodeId && item.optionalStep);
  return [
    ...original.filter(error => !steps.some(item => item.optionalStep?.toolError === error)),
    ...steps.map((item): FlowValidationFinding => ({
      rule: item.code,
      path: item.optionalStep?.toolError?.path ?? '$',
      severity: item.section === 'must-fix' ? 'error' : 'warning',
      message: `${item.message} ${item.suggestion}`,
    })),
  ];
}

function fromOverlaps(overlaps: readonly FlowOverlapFinding[], flowSlug: string): SameStartFinding[] {
  const seen = new Set<string>();
  const result: SameStartFinding[] = [];
  for (const overlap of overlaps) {
    const key = `${overlap.triggerKind}\u0000${overlap.eventName}`;
    const others = overlap.flows.filter(slug => slug !== flowSlug);
    if (seen.has(key) || others.length === 0) continue;
    seen.add(key);
    result.push({
      id: `overlap:${result.length}:${overlap.eventName}`,
      eventName: overlap.eventName,
      triggerKind: overlap.triggerKind,
      flows: others,
      reason: overlap.reason,
    });
  }
  return result;
}

export function sharedStartOverlaps(result: OverlapsResult | null, flowSlug: string): readonly FlowOverlapFinding[] {
  return result ? result.overlaps.filter(overlap => overlap.flows.includes(flowSlug)) : [];
}

function declinedPaths(flow: StudioFlow): CheckFinding[] {
  const findings: CheckFinding[] = [];
  for (const approval of flow.nodes) {
    if (approval.type !== 'approval') continue;
    const paths = flow.edges.filter(edge => edge.from === approval.id && edge.port === 'rejected');
    if (!paths.length) {
      findings.push({
        id: 'declined:' + approval.id, nodeId: approval.id, code: 'DECLINED_END', section: 'worth-a-look',
        message: 'This path ends when the request is declined.',
        suggestion: 'Add a step if the team needs to follow up.',
      });
    }
    for (const path of paths) {
      const target = flow.nodes.find(node => node.id === path.to);
      if (!target || target.title || target.name || findings.some(item => item.nodeId === target.id)) continue;
      findings.push({
        id: 'name:' + target.id, nodeId: target.id, code: 'NAME_STEP', section: 'suggestion',
        message: 'Name the step that follows a decline.',
        suggestion: 'Runs are easier to read',
      });
    }
  }
  return findings;
}

function controlFindings(flow: StudioFlow): CheckFinding[] {
  const blocked = pathsBlockedBySkip(flow);
  const findings: CheckFinding[] = [];
  function visit(node: StudioNode, topId: string, parentSkipped: boolean, depth: number) {
    if (depth > 8) return;
    const skipped = parentSkipped || readRunMode(node) === 'draft';
    for (const issue of controlIssues(node, blocked.has(topId), skipped)) {
      findings.push({
        id: `control:${findings.length}:${issue.code}`, nodeId: topId,
        code: issue.code, message: issue.message,
        section: issue.advisory ? 'worth-a-look' : 'must-fix',
        suggestion: issue.advisory ? 'Correct the settings before enabling this path.' : 'Correct the step settings before publishing.',
      });
    }
    for (const list of childNodeLists(node)) {
      for (const child of list) visit(child, topId, skipped, depth + 1);
    }
  }
  for (const node of flow.nodes) visit(node, node.id, false, 0);
  return findings;
}

function migrationPlaceholderFindings(flow: StudioFlow, existing: readonly CheckFinding[]): CheckFinding[] {
  const covered = new Set(
    existing
      .filter(finding => finding.code === 'MIGRATION_PLACEHOLDER_UNRESOLVED')
      .map(finding => `${finding.nodeId ?? ''}\u0000${finding.innerNodeId ?? ''}`),
  );
  const findings: CheckFinding[] = [];
  for (const entry of findMigrationPlaceholderNodes(flow)) {
    const innerNodeId = entry.nodeId !== entry.ownerId ? entry.nodeId : undefined;
    const key = `${entry.ownerId}\u0000${innerNodeId ?? ''}`;
    if (covered.has(key)) continue;
    covered.add(key);
    findings.push({
      id: `placeholder:${entry.ownerId}:${entry.nodeId}:${entry.path}`,
      section: 'must-fix',
      code: 'MIGRATION_PLACEHOLDER_UNRESOLVED',
      nodeId: entry.ownerId,
      ...(innerNodeId ? { innerNodeId } : {}),
      message: entry.suggestedConnectTool
        ? `"${entry.title}" is an unresolved migration placeholder and blocks publishing. Replace it with "${entry.suggestedConnectTool}" or remove it.`
        : `"${entry.title}" is an unresolved migration placeholder and blocks publishing. Replace it with a supported step or remove it.`,
      suggestion: 'Replace this unresolved migration placeholder with a supported step, or remove it before publishing.',
    });
  }
  return findings;
}

function manualReviewFindings(flow: StudioFlow, existing: readonly CheckFinding[]): CheckFinding[] {
  const covered = new Set(
    existing
      .filter(finding => finding.code === 'MIGRATION_REVIEW_REQUIRED')
      .map(finding => `${finding.nodeId ?? ''}\u0000${finding.innerNodeId ?? ''}`),
  );
  const findings: CheckFinding[] = [];
  for (const entry of findManualReviewItems(flow)) {
    const innerNodeId = entry.nodeId !== entry.ownerId ? entry.nodeId : undefined;
    const key = `${entry.ownerId}\u0000${innerNodeId ?? ''}`;
    if (covered.has(key)) continue;
    covered.add(key);
    findings.push({
      id: `manual-review:${entry.ownerId}:${entry.nodeId}:${entry.path}`,
      section: 'must-fix',
      code: 'MIGRATION_REVIEW_REQUIRED',
      nodeId: entry.ownerId,
      ...(innerNodeId ? { innerNodeId } : {}),
      message: formatManualReviewFindingMessage(entry),
      suggestion: 'Inspect the migration review reasons on this step and select Mark reviewed before publishing.',
    });
  }
  return findings;
}

export function buildCheckReport(input: CheckInput): CheckReport {
  const auditList = input.audit && input.audit !== 'unavailable' ? input.audit.findings : [];
  const sameStart = fromOverlaps(input.overlaps ?? [], input.flow.slug);
  const suggestionsUnavailable = input.audit === 'unavailable';
  const state: CheckState = input.validationFailed ? 'failed' : input.validation ? 'ready' : 'not-run';
  const pendingErrors = input.pendingInspectorErrors ?? {};
  const unfinished = new Set(Object.keys(pendingErrors).map(nodeId => selectableStepId(input.flow, nodeId)));
  const optional = optionalStepFindings(input);
  const local = state === 'ready' && input.validation ? fromValidation(input.flow, input.validation, unfinished, optional) : [];
  const pending = fromPendingInspectorErrors(input.flow, pendingErrors);
  const markedOff: CheckFinding[] = input.flow.nodes.filter(isStepDisabled).map(node => ({
    id: `marked-off:${node.id}`,
    section: 'worth-a-look',
    code: 'MARKED_OFF',
    nodeId: node.id,
    message: MARKED_OFF_WARNING,
    suggestion: canSkipStep(input.flow, node) ? 'Open the step and choose “Skip this step”.' : ROUTING_ADVICE,
  }));
  const flowWarnings = [
    ...markedOff,
    ...directMessageWarnings(input.flow),
    ...skippedStepWarnings(input.flow),
    ...optional,
  ];
  const all = [
    ...controlFindings(input.flow),
    ...pending,
    ...local,
    ...migrationPlaceholderFindings(input.flow, local),
    ...manualReviewFindings(input.flow, local),
    ...rawSecretFindings(input.rawSecretPaths ?? []),
    ...flowWarnings,
    ...(state === 'ready' ? declinedPaths(input.flow) : []),
    ...fromAudit(auditList, localKeys(input.validation), unfinished),
  ];
  const friendly = all.map(finding => ({
    ...finding,
    message: friendlyStepText(input.flow, finding.message),
    suggestion: friendlyStepText(input.flow, finding.suggestion),
  }));
  const mustFix = friendly.filter(finding => finding.section === 'must-fix');
  const worthALook = friendly.filter(finding => finding.section === 'worth-a-look');
  const suggestions = friendly.filter(finding => finding.section === 'suggestion');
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
  if (!report.mustFix.length) return { label: `${report.problemCount} thing${report.problemCount === 1 ? '' : 's'} to look at`, tone: 'warn' };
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
