import { isNodeRunMode, type NodeRunMode } from '@archwayai/flows-config';
import { classifyFlowStep } from '../components/FlowNodeCard';
import type { StudioFlow, StudioNode } from './types';

export const RUN_MODE_LABELS: Readonly<Record<NodeRunMode, string>> = {
  live: 'Runs by itself',
  manual: 'Asks first',
  draft: 'Skipped',
};

export const RUN_MODE_OPTIONS: readonly NodeRunMode[] = ['live', 'manual', 'draft'];

const CHECK_NODE_TYPES: ReadonlySet<string> = new Set(['branch', 'switch']);

export function isCheckNodeType(type: unknown): boolean {
  return typeof type === 'string' && CHECK_NODE_TYPES.has(type);
}

export function readRunMode(node: Readonly<Record<string, unknown>>): NodeRunMode {
  if (!isNodeRunMode(node.runMode)) return 'live';
  return node.runMode === 'draft' && isCheckNodeType(node.type) ? 'live' : node.runMode;
}

export function runModeOptionsFor(node: Readonly<Record<string, unknown>>): readonly NodeRunMode[] {
  return isCheckNodeType(node.type) ? RUN_MODE_OPTIONS.filter(mode => mode !== 'draft') : RUN_MODE_OPTIONS;
}

export function shouldShowRunMode(node: StudioNode): boolean {
  if (readRunMode(node) !== 'live') return true;
  const shape = classifyFlowStep(node.type, node).shape;
  return shape === 'action' || shape === 'message';
}

export function applyRunMode(node: StudioNode, mode: NodeRunMode): StudioNode {
  const { runMode: _previous, ...rest } = node;
  return mode === 'live' ? (rest as StudioNode) : { ...rest, runMode: mode };
}

function collectExprs(value: unknown, out: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectExprs(item, out);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const record = value as Record<string, unknown>;
  if (typeof record.$expr === 'string') out.push(record.$expr);
  for (const [key, child] of Object.entries(record)) if (key !== '$expr') collectExprs(child, out);
}

export function referencedStepIds(node: unknown): Set<string> {
  const exprs: string[] = [];
  collectExprs(node, exprs);
  const ids = new Set<string>();
  for (const expr of exprs) {
    for (const match of expr.matchAll(/\bsteps\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*)|\[\s*(?:"([^"]+)"|'([^']+)')\s*\])/g)) {
      const id = match[1] ?? match[2] ?? match[3];
      if (id) ids.add(id);
    }
  }
  return ids;
}

export interface SkippedStepReference {
  readonly nodeId: string;
  readonly nodeName: string;
  readonly skippedId: string;
  readonly skippedName: string;
}

function stepName(node: StudioNode): string {
  return String(node.title ?? node.name ?? node.id);
}

export function findSkippedStepReferences(flow: StudioFlow): SkippedStepReference[] {
  const skipped = new Map(flow.nodes.filter(node => readRunMode(node) === 'draft').map(node => [node.id, node]));
  if (skipped.size === 0) return [];
  const references: SkippedStepReference[] = [];
  for (const node of flow.nodes) {
    if (skipped.has(node.id)) continue;
    for (const ref of referencedStepIds(node)) {
      const target = skipped.get(ref);
      if (!target) continue;
      references.push({ nodeId: node.id, nodeName: stepName(node), skippedId: ref, skippedName: stepName(target) });
    }
  }
  return references;
}

const MESSAGE_PROVIDER = /^(?:gmail|resend|postmark|sendgrid|mailgun|ses|smtp|twilio|vonage|plivo|messagebird|sms|email|mms)(?:[._-]|$)/;
const READ_VERB = /(?:^|[._-])(?:get|list|search|find|read|fetch|query|count|lookup|retrieve|describe|check|stats)(?:[_-]|$)/;
const SEND_MESSAGE_ACTION = /(?:^|[._-])(?:send[_-]?(?:email|sms|text|mms|mail|transactional)|deliver[_-]?(?:email|sms)|(?:email|sms|mms|text)[._-]send)(?:$|[._-])/;
const SEND_ON_PROVIDER = /(?:^|[._-])(?:send|create[_-]?message)(?:$|[._-])/;

export function isDirectMessageTool(tool: string): boolean {
  const lower = tool.toLowerCase();
  if (/^campaigns[._-]/.test(lower)) return false;
  const onProvider = MESSAGE_PROVIDER.test(lower);
  const action = onProvider ? lower.replace(MESSAGE_PROVIDER, '') : lower;
  if (READ_VERB.test(action)) return false;
  return SEND_MESSAGE_ACTION.test(action) || (onProvider && SEND_ON_PROVIDER.test(action));
}
