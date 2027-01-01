'use client';

import { ConnectConnectorIcon } from '@archwayai/ui/connect';
import { currencyPlaces, decimalAmount } from '../lib/money';

import { AppIcon, type AppSlug } from '@archwayai/ui/frame';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import type { FlowDirection } from '../lib/edge-layout';
import type { NumbersState } from '../lib/flow-analytics';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDownUp,
  Bell,
  Bot,
  Clock3,
  Code2,
  CopyMinus,
  Filter,
  Gauge,
  ShoppingBag,
  GitCompare,
  Globe,
  Mail,
  MessageSquareText,
  Play,
  Reply,
  Sigma,
  Sparkles,
  Split,
  Terminal,
  Workflow,
  Wrench,
  XCircle,
} from 'lucide-react';
import { appName } from '../lib/app-names';
import { startsWhen } from '../lib/automations';
import { STEP_ICON_SIZE } from '../lib/graph';
import { isMigrationPlaceholderNode } from '../lib/migration-placeholders';
import { formatDiffKindLabel, type RunStepDiffKind } from '../lib/run-diff';
import type { NodePathState } from '../lib/test-path';
import { StepWordLines } from './StepWords';

type FlowNodeViewData = Record<string, unknown> & {
  definition: Record<string, unknown>;
  kind: string;
  ports: string[];
  isTerminal?: boolean;
  pendingChannel?: boolean;
  errorCount?: number;
  warningCount?: number;
  runStatus?: string;
  durationMs?: number;
  receiptId?: string;
  pinned?: boolean;
  pathState?: NodePathState;
  diffKind?: RunStepDiffKind;
  versionChanged?: boolean;
  direction?: FlowDirection;
  numbers?: NumbersState;
  elapsedLabel?: string;
  onOpenStart?: () => void;
};

export { STEP_ICON_SIZE };

export type StepShape = 'start' | 'check' | 'wait' | 'approval' | 'message' | 'action' | 'end';

export type MessageChannel = 'email' | 'text' | 'push';

const WAIT_OR_RULE_TYPES = new Set([
  'wait',
  'hold_until',
  'dedupe',
  'limit',
  'sort',
  'split_out',
  'aggregate',
  'compare_datasets',
]);

const CHECK_TYPES = new Set(['branch', 'switch']);

const ARCHWAY_APP_PREFIXES: readonly (readonly [string, AppSlug, string])[] = [
  ['commerce', 'commerce', 'Commerce'],
  ['subscriptions', 'subscriptions', 'Subscriptions'],
  ['reviews', 'reviews', 'Reviews'],
  ['convert', 'convert', 'Convert'],
  ['campaigns', 'campaigns', 'Campaigns'],
  ['helpdesk', 'helpdesk', 'Help Desk'],
  ['connections', 'connections', 'Connections'],
  ['attribution', 'attribution', 'Analytics'],
];

export const EXTERNAL_SERVICE_PREFIXES: readonly (readonly [string, string, string])[] = [
  ['shopify', 'Shopify', 'Sh'],
  ['stripe', 'Stripe', 'St'],
  ['slack', 'Slack', 'Sl'],
  ['gorgias', 'Gorgias', 'Go'],
  ['zendesk', 'Zendesk', 'Zd'],
  ['klaviyo', 'Klaviyo', 'Kl'],
  ['resend', 'Resend', 'Rs'],
  ['postmark', 'Postmark', 'Pm'],
  ['twilio', 'Twilio', 'Tw'],
  ['intercom', 'Intercom', 'Ic'],
  ['linear', 'Linear', 'Li'],
  ['github', 'GitHub', 'Gh'],
  ['hubspot', 'HubSpot', 'Hs'],
  ['google_sheets', 'Google Sheets', 'Gs'],
  ['postgres', 'Postgres', 'Pg'],
  ['airtable', 'Airtable', 'At'],
];

const LABEL_ONLY_PREFIXES: readonly (readonly [string, string])[] = [['crm', 'CRM']];

interface ResolvedStepVisual {
  readonly shape: StepShape;
  readonly appSlug?: AppSlug;
  readonly serviceMark?: string;
  readonly channel?: MessageChannel;
  readonly subtitle: string;
  readonly isExitEnd?: boolean;
  readonly startsCampaignsFlow?: boolean;
}

const CAMPAIGNS_FLOW_START = /^campaigns[._-](?:start|trigger|enroll)(?:_in)?[._-](?:flow|journey)(?:[._-]|$)/;

function campaignsFlowStart(): ResolvedStepVisual {
  return { shape: 'message', appSlug: 'campaigns', channel: 'email', subtitle: 'Flow in Campaigns', startsCampaignsFlow: true };
}

function startSubtitle(def: Record<string, unknown>, nodeType: string): string {
  const trigger = {
    type: nodeType,
    ...(typeof def.eventName === 'string' ? { eventName: def.eventName } : {}),
    ...(typeof def.provider === 'string' ? { provider: def.provider } : {}),
  };
  const app = startsWhen(trigger).app;
  if (app) return app === 'crm' ? 'CRM' : appName(app);
  return nodeType === 'webhook' ? 'Webhook' : nodeType === 'schedule' ? 'Schedule' : '';
}

const CHANNEL_LABELS: Record<MessageChannel, string> = {
  email: 'Email',
  text: 'Text message',
  push: 'App message',
};

export function detectMessageChannel(toolName: string): MessageChannel | undefined {
  const words = toolName.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const hasRun = (...run: readonly (string | readonly string[])[]) =>
    words.some((_, start) =>
      run.every((expected, offset) => {
        const word = words[start + offset];
        return word !== undefined && (typeof expected === 'string' ? word === expected : expected.includes(word));
      }),
    );
  const matches: MessageChannel[] = [];
  if (hasRun(['email', 'mail'])) matches.push('email');
  if (hasRun('sms') || hasRun('text', 'message') || hasRun('send', 'text')) matches.push('text');
  if (hasRun('push', ['notification', 'notifications']) || hasRun('send', 'push')) matches.push('push');
  return matches.length === 1 ? matches[0] : undefined;
}

function readToolName(def: Record<string, unknown>): string {
  if (typeof def.tool === 'string') return def.tool.toLowerCase();
  if (typeof def.flowSlug === 'string') return def.flowSlug.toLowerCase();
  return '';
}

function sentenceCase(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  return trimmed ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : '';
}

const ACRONYMS: Record<string, string> = {
  api: 'API',
  crm: 'CRM',
  http: 'HTTP',
  llm: 'LLM',
  sku: 'SKU',
  sla: 'SLA',
  sms: 'SMS',
  url: 'URL',
  vip: 'VIP',
};

function formatLlmSubtitle(def: Record<string, unknown>): string {
  const nested =
    def.llm && typeof def.llm === 'object' && !Array.isArray(def.llm)
      ? (def.llm as Record<string, unknown>)
      : undefined;
  const provider =
    typeof def.provider === 'string' && def.provider.trim()
      ? def.provider.trim()
      : typeof nested?.provider === 'string' && nested.provider.trim()
        ? nested.provider.trim()
        : '';
  const model =
    typeof def.model === 'string' && def.model.trim()
      ? def.model.trim()
      : typeof nested?.model === 'string' && nested.model.trim()
        ? nested.model.trim()
        : '';
  if (provider && model) return `${provider} · ${model}`;
  if (model) return `LLM · ${model}`;
  if (provider) return `LLM · ${provider}`;
  return 'LLM call';
}

export function humanizeSlug(slug: string): string {
  const spaced = slug
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._-]+/g, ' ')
    .toLowerCase()
    .split(' ')
    .map(word => ACRONYMS[word] ?? word)
    .join(' ');
  return sentenceCase(spaced);
}

function findToolPrefix(toolName: string): string | undefined {
  const prefixes = [
    ...ARCHWAY_APP_PREFIXES.map(entry => entry[0]),
    ...LABEL_ONLY_PREFIXES.map(entry => entry[0]),
    ...EXTERNAL_SERVICE_PREFIXES.map(entry => entry[0]),
  ];
  return prefixes.find(prefix => toolName.startsWith(`${prefix}.`) || toolName.startsWith(`${prefix}_`));
}

export function classifyFlowStep(
  kind: string,
  def: Record<string, unknown>,
  isTerminal = true,
): ResolvedStepVisual {
  const nodeType = String(def.type ?? kind);
  if (kind === 'trigger') {
    return { shape: 'start', subtitle: startSubtitle(def, nodeType) };
  }
  if (CHECK_TYPES.has(nodeType)) {
    return { shape: 'check', subtitle: '' };
  }
  if (WAIT_OR_RULE_TYPES.has(nodeType)) {
    return { shape: 'wait', subtitle: '' };
  }
  if (nodeType === 'approval') {
    return { shape: 'approval', appSlug: 'action-ledger', subtitle: 'Action Ledger' };
  }
  if (nodeType === 'stop_and_error') {
    return { shape: 'end', subtitle: '', isExitEnd: true };
  }
  if (isMigrationPlaceholderNode(def)) {
    return { shape: 'action', subtitle: 'Migration placeholder' };
  }
  if (nodeType === 'noop' && isTerminal) {
    return { shape: 'end', subtitle: '', isExitEnd: false };
  }

  const toolName = readToolName(def);

  if (
    nodeType === 'subflow' &&
    /^campaigns[._-](?:send|notify|message|transactional|email|sms|push|journey|flow)(?:[._-]|$)/.test(toolName)
  ) {
    return campaignsFlowStart();
  }
  if (CAMPAIGNS_FLOW_START.test(toolName) && nodeType !== 'query' && nodeType !== 'refresh_entity') {
    return campaignsFlowStart();
  }

  for (const [prefix, slug, label] of ARCHWAY_APP_PREFIXES) {
    if (toolName.startsWith(`${prefix}.`) || toolName.startsWith(`${prefix}_`)) {
      if (slug === 'campaigns') {
        const isCustomerMessage =
          nodeType !== 'query' &&
          nodeType !== 'refresh_entity' &&
          /^campaigns[._](?:trigger_transactional|send|notify)(?:[._]|$)/.test(toolName);
        if (!isCustomerMessage) return { shape: 'action', appSlug: 'campaigns', subtitle: 'Campaigns' };
        const channel = detectMessageChannel(toolName);
        return {
          shape: 'message',
          appSlug: 'campaigns',
          subtitle: channel ? `${CHANNEL_LABELS[channel]} in Campaigns` : 'Campaigns',
          ...(channel ? { channel } : {}),
        };
      }
      return { shape: 'action', appSlug: slug, subtitle: label };
    }
  }

  for (const [prefix, label, mark] of EXTERNAL_SERVICE_PREFIXES) {
    if (toolName.startsWith(`${prefix}.`) || toolName.startsWith(`${prefix}_`)) {
      return {
        shape: 'action',
        serviceMark: mark,
        subtitle: label,
      };
    }
  }

  for (const [prefix, label] of LABEL_ONLY_PREFIXES) {
    if (toolName.startsWith(`${prefix}.`) || toolName.startsWith(`${prefix}_`)) return { shape: 'action', subtitle: label };
  }

  if (nodeType === 'subflow') {
    return { shape: 'action', appSlug: 'flows', subtitle: 'Another automation' };
  }

  const fallbackLabel =
    nodeType === 'http_request'
      ? 'HTTP request'
      : nodeType === 'code'
        ? 'Code'
        : nodeType === 'llm'
          ? formatLlmSubtitle(def)
          : nodeType === 'agent'
            ? 'Agent'
            : nodeType === 'agent_loop'
              ? 'Agent loop'
              : nodeType === 'cli'
                ? 'CLI command'
                : nodeType === 'respond_to_webhook'
                  ? 'Webhook reply'
                  : nodeType === 'noop'
                    ? 'No-op'
                    : toolName
                      ? 'Connected app'
                      : humanizeSlug(nodeType);

  return { shape: 'action', subtitle: fallbackLabel };
}

const UNIT_SECONDS: readonly (readonly [number, string])[] = [
  [604800, 'week'],
  [86400, 'day'],
  [3600, 'hour'],
  [60, 'minute'],
  [1, 'second'],
];

export function formatWaitDuration(seconds: number): string {
  for (const [size, unit] of UNIT_SECONDS) {
    if (seconds >= size && seconds % size === 0) {
      const count = seconds / size;
      return `${count} ${unit}${count === 1 ? '' : 's'}`;
    }
  }
  return `${seconds} seconds`;
}

const OPERATOR_WORDS: Record<string, string> = {
  eq: 'is',
  neq: 'is not',
  gt: 'is over',
  gte: 'is at least',
  lt: 'is under',
  lte: 'is at most',
  in: 'is one of',
  contains: 'contains',
};

function formatConditionValue(value: unknown, places?: number): string | undefined {
  if (typeof value === 'number') return places !== undefined && Number.isSafeInteger(value)
    ? Number(decimalAmount(value, places)).toLocaleString('en-US', { maximumFractionDigits: places }) : String(value);
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'string' && value.trim()) return /^[a-z0-9_]+$/.test(value) ? value.replaceAll('_', ' ') : value.trim();
  return undefined;
}

function lastPathSegment(path: unknown): string | undefined {
  if (typeof path !== 'string' || !path.trim()) return undefined;
  const segments = path.split('.').filter(Boolean);
  return segments.length ? humanizeSlug(segments[segments.length - 1]!) : undefined;
}

export function describeCondition(condition: unknown): string | undefined {
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) return undefined;
  const rec = condition as Record<string, unknown>;
  const op = typeof rec.op === 'string' ? rec.op : '';
  if ((op === 'and' || op === 'or') && Array.isArray(rec.children)) {
    const count = rec.children.length;
    return count === 1 ? describeCondition(rec.children[0]) : `${count} conditions match`;
  }
  const rawField = lastPathSegment(rec.path);
  if (!rawField) return undefined;
  const cents = / cents$/.test(rawField);
  const places = cents ? currencyPlaces(rec.currency ?? 'USD') : undefined;
  const field = places !== undefined ? rawField.replace(/ cents$/, '') : rawField;
  if (op === 'exists') return rec.value === false ? `${field} is not set` : `${field} is set`;
  const words = OPERATOR_WORDS[op];
  if (!words) return undefined;
  const value =
    op === 'in' && Array.isArray(rec.values)
      ? rec.values.map(entry => formatConditionValue(entry, places)).filter(Boolean).join(', ') || undefined
      : formatConditionValue(rec.value, places);
  if (!value) return undefined;
  if (op === 'in' && Array.isArray(rec.values) && rec.values.length === 1) return `${field} is ${value}`;
  return `${field} ${words} ${value}`;
}

const TRIGGER_TITLES: Record<string, string> = {
  webhook: 'Webhook received',
  manual: 'Started by hand',
  schedule: 'On a schedule',
  form: 'Form submitted',
  poll: 'New data found',
};

const RULE_TITLES: Record<string, string> = {
  hold_until: 'Wait for a change',
  dedupe: 'Skip duplicates',
  limit: 'Limit items',
  sort: 'Sort items',
  split_out: 'Split into items',
  aggregate: 'Combine items',
  compare_datasets: 'Compare data sets',
};

const BUILT_IN_TITLES: Record<string, string> = {
  approval: 'Ask for approval',
  code: 'Run code',
  transform: 'Shape data',
  http_request: 'Call a web address',
  llm: 'LLM call',
  agent: 'Ask an agent',
  agent_loop: 'Agent loop',
  cli: 'Run a command',
  respond_to_webhook: 'Reply to webhook',
  stop_and_error: 'Exit',
  noop: 'Done',
  subflow: 'Run another automation',
  for_each: 'For each item',
  parallel: 'Run side by side',
};

const UNSET_TRIGGER_TYPES = new Set(['', 'unset', 'none', 'trigger']);

export function isTriggerUnset(def: Record<string, unknown>): boolean {
  return typeof def.type !== 'string' || UNSET_TRIGGER_TYPES.has(def.type.trim());
}

function buildFallbackTitle(kind: string, def: Record<string, unknown>, visual: ResolvedStepVisual): string {
  const nodeType = String(def.type ?? kind);
  if (kind === 'trigger') {
    if (isTriggerUnset(def)) return 'Choose what starts this';
    if (typeof def.eventName === 'string' && def.eventName.trim()) return humanizeSlug(def.eventName);
    return TRIGGER_TITLES[nodeType] ?? humanizeSlug(nodeType);
  }
  if (nodeType === 'wait') {
    return typeof def.durationSec === 'number' && Number.isFinite(def.durationSec) && def.durationSec > 0
      ? `Wait ${formatWaitDuration(def.durationSec)}`
      : 'Wait';
  }
  if (nodeType === 'branch') return describeCondition(def.condition) ?? 'Check a condition';
  if (nodeType === 'switch') {
    const firstCase = Array.isArray(def.cases) ? (def.cases[0] as { condition?: { path?: unknown } } | undefined) : undefined;
    const field = lastPathSegment(firstCase?.condition?.path);
    return field ? `Route by ${field.replace(/ cents$/, '').toLowerCase()}` : 'Choose a path';
  }
  if (RULE_TITLES[nodeType]) return RULE_TITLES[nodeType]!;
  if (isMigrationPlaceholderNode(def)) return 'Migration placeholder';
  if (visual.shape === 'end') return visual.isExitEnd ? 'Exit' : 'Done';
  const toolName = typeof def.tool === 'string' ? def.tool : typeof def.flowSlug === 'string' ? def.flowSlug : '';
  if (toolName) {
    const prefix = findToolPrefix(toolName.toLowerCase());
    const rest = prefix ? toolName.slice(prefix.length + 1) : toolName;
    const title = humanizeSlug(rest);
    if (title) return title;
  }
  return BUILT_IN_TITLES[nodeType] ?? humanizeSlug(nodeType);
}

export interface StepWords {
  readonly title: string;
  readonly subtitle: string;
}

export function describeFlowStep(kind: string, def: Record<string, unknown>, isTerminal = true, pendingChannel = false): StepWords {
  const visual = classifyFlowStep(kind, def, isTerminal);
  const explicit = [def.title, def.name].find(value => typeof value === 'string' && value.trim()) as string | undefined;
  const title = explicit ? explicit.trim() : buildFallbackTitle(kind, def, visual);
  if (pendingChannel && visual.subtitle === 'Slack') {
    const channel = def.args && typeof def.args === 'object' && 'channel' in def.args ? def.args.channel : undefined;
    return {
      title: !explicit && title === 'Post message' ? 'Post to the team' : title,
      subtitle: typeof channel === 'string' && channel.trim() ? 'Slack, confirm channel' : 'Slack, no channel yet',
    };
  }
  return { title, subtitle: visual.subtitle };
}

export type StepStateKind =
  | 'failed'
  | 'canceled'
  | 'waiting'
  | 'running'
  | 'problem'
  | 'changed'
  | 'off'
  | 'diff'
  | 'pinned'
  | 'skipped'
  | 'status'
  | 'done'
  | 'run-mode';

export interface StepState {
  readonly kind: StepStateKind;
  readonly label: string;
  readonly tone: 'danger' | 'warning' | 'accent' | 'neutral' | 'brand' | 'subtle';
}

export interface StepStateInput {
  readonly runStatus?: string | undefined;
  readonly pathState?: NodePathState | undefined;
  readonly errorCount?: number | undefined;
  readonly warningCount?: number | undefined;
  readonly versionChanged?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly diffKind?: RunStepDiffKind | undefined;
  readonly pinned?: boolean | undefined;
  readonly runMode?: unknown;
  readonly nodeType?: string | undefined;
}

const WAITING_STATUSES = new Set(['waiting', 'waiting_approval']);
const CANCELED_STATUSES = new Set(['cancelled', 'canceled']);
const KNOWN_STATUSES = new Set(['failed', 'running', 'succeeded', 'skipped', ...WAITING_STATUSES, ...CANCELED_STATUSES]);

function resolveRunModeState(runMode: unknown, nodeType: string | undefined): StepState | undefined {
  if (nodeType === 'parallel') return undefined;
  if (nodeType === 'merge' && (runMode === 'draft' || runMode === 'manual')) {
    return { kind: 'run-mode', label: 'Runs at parallel joins', tone: 'warning' };
  }
  if (runMode === 'manual') return { kind: 'run-mode', label: 'Asks first', tone: 'warning' };
  if (runMode === 'draft' && !(nodeType !== undefined && CHECK_TYPES.has(nodeType))) return { kind: 'run-mode', label: 'Skipped', tone: 'subtle' };
  return undefined;
}

export function resolveStepState(input: StepStateInput): StepState | undefined {
  if (input.runStatus === 'failed' || input.pathState === 'failed') return { kind: 'failed', label: 'Failed', tone: 'danger' };
  if ((input.runStatus && CANCELED_STATUSES.has(input.runStatus)) || input.pathState === 'cancelled') {
    return { kind: 'canceled', label: 'Canceled', tone: 'warning' };
  }
  if (input.runStatus && WAITING_STATUSES.has(input.runStatus)) return { kind: 'waiting', label: 'Waiting', tone: 'warning' };
  if (input.runStatus === 'running') return { kind: 'running', label: 'Running', tone: 'brand' };
  const errors = input.errorCount ?? 0;
  const problems = errors + (input.warningCount ?? 0);
  if (problems && !errors) return { kind: 'problem', label: `${problems} to check`, tone: 'warning' };
  if (problems > 0) {
    return { kind: 'problem', label: `${problems} ${problems === 1 ? 'problem' : 'problems'}`, tone: errors > 0 ? 'danger' : 'warning' };
  }
  if (input.versionChanged) return { kind: 'changed', label: 'Changed', tone: 'accent' };
  if (input.disabled) return { kind: 'off', label: 'Still runs', tone: 'warning' };
  if (input.diffKind && input.diffKind !== 'unchanged') {
    return { kind: 'diff', label: formatDiffKindLabel(input.diffKind), tone: input.diffKind === 'status_changed' || input.diffKind === 'error_changed' ? 'danger' : 'warning' };
  }
  if (input.pinned) return { kind: 'pinned', label: 'Pinned', tone: 'neutral' };
  if (input.runStatus === 'skipped') return { kind: 'skipped', label: 'Skipped', tone: 'subtle' };
  if (input.runStatus && !KNOWN_STATUSES.has(input.runStatus)) {
    return { kind: 'status', label: humanizeSlug(input.runStatus) || input.runStatus, tone: 'subtle' };
  }
  if (input.runStatus === 'succeeded' || (!input.runStatus && input.pathState === 'on-path')) {
    return { kind: 'done', label: 'Done', tone: 'brand' };
  }
  return resolveRunModeState(input.runMode, input.nodeType);
}

export function isStepDisabled(def: Record<string, unknown>): boolean {
  return def.disabled === true || def.enabled === false;
}

export interface StepDetailInput {
  readonly durationMs?: number | undefined;
  readonly pinned?: boolean | undefined;
  readonly receiptId?: string | undefined;
}

export function buildStepDetail(input: StepDetailInput): string[] {
  return [
    typeof input.durationMs === 'number' ? `${input.durationMs} ms` : '',
    input.pinned ? 'Pinned test data' : '',
    typeof input.receiptId === 'string' && input.receiptId ? `Action Ledger receipt ${input.receiptId}` : '',
  ].filter(Boolean);
}

export function buildStepAriaLabel(words: StepWords, state: StepState | undefined, detail: readonly string[] = []): string {
  return [words.title, words.subtitle, state?.label, ...detail].filter(Boolean).join(', ');
}

const HEXAGON_POINTS = '18,0.75 54,0.75 71.25,36 54,71.25 18,71.25 0.75,36';
const HEXAGON_RING_POINTS = '16,-3.25 56,-3.25 75.75,36 56,75.25 16,75.25 -3.75,36';

function RuleIcon({ nodeType }: { nodeType: string }) {
  const props = { size: 30, 'aria-hidden': true } as const;
  switch (nodeType) {
    case 'wait':
    case 'hold_until':
      return <Clock3 {...props} />;
    case 'dedupe':
      return <CopyMinus {...props} />;
    case 'limit':
      return <Gauge {...props} />;
    case 'sort':
      return <ArrowDownUp {...props} />;
    case 'split_out':
      return <Split {...props} />;
    case 'aggregate':
      return <Sigma {...props} />;
    case 'compare_datasets':
      return <GitCompare {...props} />;
    default:
      return <Filter {...props} />;
  }
}

function BuiltInIcon({ nodeType }: { nodeType: string }) {
  const props = { size: 30, 'aria-hidden': true } as const;
  switch (nodeType) {
    case 'http_request':
      return <Globe {...props} />;
    case 'code':
    case 'transform':
      return <Code2 {...props} />;
    case 'llm':
      return <Sparkles {...props} />;
    case 'agent':
    case 'agent_loop':
      return <Bot {...props} />;
    case 'cli':
      return <Terminal {...props} />;
    case 'respond_to_webhook':
      return <Reply {...props} />;
    default:
      return <Wrench {...props} />;
  }
}

function ChannelIcon({ channel }: { channel: MessageChannel }) {
  const props = { size: 30, 'aria-hidden': true } as const;
  if (channel === 'push') return <Bell {...props} />;
  if (channel === 'text') return <MessageSquareText {...props} />;
  return <Mail {...props} />;
}

export function StepIcon({ visual, nodeType }: { visual: ResolvedStepVisual; nodeType: string }) {
  switch (visual.shape) {
    case 'start':
      return visual.subtitle === 'Commerce' ? <ShoppingBag size={30} aria-hidden /> : <Play size={30} aria-hidden="true" />;
    case 'check':
      return (
        <>
          <svg className="studio-check-outline" viewBox="0 0 72 72" aria-hidden="true" focusable="false">
            <polygon className="studio-check-ring" points={HEXAGON_RING_POINTS} />
            <polygon className="studio-check-shape" points={HEXAGON_POINTS} />
          </svg>
          <svg className="studio-step-glyph" width="28" height="28" viewBox="0 0 28 28" fill="currentColor" aria-hidden="true">
            <path d="M6 14 21 6M6 14l15 8" stroke="currentColor" strokeWidth="2" />
            <circle cx="6" cy="14" r="3" /><circle cx="21" cy="6" r="3" /><circle cx="21" cy="22" r="3" />
          </svg>
        </>
      );
    case 'wait':
      return <RuleIcon nodeType={nodeType} />;
    case 'end':
      return <span className={`studio-step-end-mark${visual.isExitEnd ? ' is-exit' : ''}`} aria-hidden="true" />;
    case 'message':
      if (visual.startsCampaignsFlow) return <Workflow size={30} aria-hidden="true" />;
      if (visual.channel) return <ChannelIcon channel={visual.channel} />;
      return (
        <span className="studio-step-app-icon" aria-hidden="true">
          <AppIcon slug="campaigns" size="lg" />
        </span>
      );
    case 'approval':
      return (
        <span className="studio-step-app-icon is-ledger" aria-hidden="true">
          <AppIcon slug="action-ledger" size="lg" />
        </span>
      );
    default:
      if (visual.appSlug) {
        return (
          <span className="studio-step-app-icon" aria-hidden="true">
            <AppIcon slug={visual.appSlug} size="lg" />
          </span>
        );
      }
      if (visual.serviceMark === 'Sl' && visual.subtitle === 'Slack') {
        return <ConnectConnectorIcon slug="slack" category="external_mcp" />;
      }
      if (visual.serviceMark) {
        return (
          <span className="studio-step-service-mark" aria-hidden="true">
            {visual.serviceMark}
          </span>
        );
      }
      return <BuiltInIcon nodeType={nodeType} />;
  }
}

export function StepStatePill({ state, detail = [], diffKind }: { state: StepState; detail?: string[]; diffKind?: string | undefined }) {
  return (
    <span
      className={`studio-step-state-pill is-${state.kind} is-tone-${state.tone}${state.kind === 'diff' ? ` studio-node-diff-badge is-${diffKind}` : ''}`}
      title={detail.length ? `${state.label}, ${detail.join(', ')}` : state.label}
    >
      <StatePillIcon state={state} />
      <span>{state.label}</span>
    </span>
  );
}

function StatePillIcon({ state }: { state: StepState }) {
  if (state.kind === 'failed') return <XCircle size={11} aria-hidden="true" />;
  if (state.kind === 'problem') {
    return state.tone === 'danger' ? <AlertCircle size={11} aria-hidden="true" /> : <AlertTriangle size={11} aria-hidden="true" />;
  }
  return null;
}

export function isCanvasKey(key: string): boolean {
  return key === 'Enter' || key === ' ' || key.startsWith('Arrow') || key === 'Backspace' || key === 'Delete';
}

export function FlowNodeCard({ id, data, selected }: NodeProps<Node<FlowNodeViewData>>) {
  const def = data.definition;
  const down = data.direction === 'down';
  const status = data.runStatus;
  const isDisabled = isStepDisabled(def);
  const nodeType = String(def.type ?? data.kind);
  const visual = classifyFlowStep(data.kind, def, data.isTerminal ?? true);
  const words = describeFlowStep(data.kind, def, data.isTerminal ?? true, data.pendingChannel);

  const diffKind = data.diffKind && data.diffKind !== 'unchanged' ? data.diffKind : undefined;
  const diffClass = diffKind ? ` is-diff-diverged is-diff-${diffKind}` : '';

  const state = resolveStepState({
    runStatus: status,
    pathState: data.pathState,
    errorCount: data.errorCount,
    warningCount: data.warningCount,
    versionChanged: data.versionChanged,
    disabled: isDisabled,
    diffKind,
    pinned: data.pinned,
    runMode: def.runMode,
    nodeType: typeof def.type === 'string' ? def.type : undefined,
  });

  const isUnfinishedStatus = status === 'skipped' || (status !== undefined && !KNOWN_STATUSES.has(status));
  const pathClass =
    data.pathState === 'on-path'
      ? isUnfinishedStatus
        ? ''
        : ' is-on-path'
      : data.pathState === 'failed'
        ? ' is-path-failed'
        : data.pathState === 'cancelled'
          ? ' is-path-cancelled'
          : '';

  const stateClass = state ? ` is-state-${state.kind}` : '';
  const channelClass = visual.channel ? ` is-channel-${visual.channel}` : '';
  const serviceClass = visual.serviceMark ? ' has-service-mark' : '';
  const appClass = visual.appSlug && !visual.channel ? ' has-app-icon' : '';
  const detail = buildStepDetail({ durationMs: data.durationMs, pinned: data.pinned && state?.kind !== 'pinned', receiptId: data.receiptId });
  const pill = state ? <StepStatePill state={state} detail={detail} diffKind={diffKind} /> : null;
  const nodeTitle = [words.title, words.subtitle, state?.label, ...detail].filter(Boolean).join(', ');

  return (
    <div
      className={`studio-flow-node is-dir-${down ? 'down' : 'right'} is-shape-${visual.shape}${channelClass}${serviceClass}${appClass}${selected ? ' is-selected' : ''}${isDisabled ? ' is-disabled' : ''}${data.kind === 'trigger' ? ' is-trigger' : ''}${data.versionChanged ? ' is-version-changed' : ''}${pathClass}${diffClass}${stateClass}`}
      title={nodeTitle}
      data-step-shape={visual.shape}
      data-flow-start={visual.startsCampaignsFlow ? 'campaigns' : undefined}
      data-direction={down ? 'down' : 'right'}
      data-step-state={state?.kind}
      data-run-status={status ?? undefined}
      data-path-state={data.pathState}
      data-diff-kind={diffKind}
    >
      {data.kind !== 'trigger' && (
        <Handle type="target" position={down ? Position.Top : Position.Left} className="studio-handle studio-anchor-handle" isConnectable={false} />
      )}

      <div className="studio-node-tile">
        <StepIcon visual={visual} nodeType={nodeType} />
      </div>

      {!down && pill}

      <div className={`studio-step-words ${down ? 'is-ttb' : 'is-ltr'}`} title={words.title}>
        <div className="studio-step-title">{words.title}</div>
        {down && pill}
        {words.subtitle && <div className="studio-step-subtitle">{words.subtitle}</div>}
        <StepWordLines
          shape={visual.shape}
          nodeType={nodeType}
          nodeId={id}
          numbers={data.numbers}
          elapsedLabel={data.elapsedLabel}
          onOpenStart={data.onOpenStart}
        />
      </div>

      {visual.shape !== 'end' && data.ports.length > 0 && (
        <div className="studio-node-ports">
          {data.ports.map(port => (
            <Handle
              key={port}
              type="source"
              id={port}
              position={down ? Position.Bottom : Position.Right}
              className="studio-handle studio-anchor-handle"
              isConnectable={false}
            />
          ))}
        </div>
      )}
    </div>
  );
}
