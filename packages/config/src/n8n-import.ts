import { isValidKernelPath } from './kernel-expr.js';
import { scanRawSecrets } from './secret-scanner.js';
import {
  isValidFiveFieldCron,
  validateFlowDefinition,
  type FlowValidationFinding,
  type FlowValidationResult,
} from './validator.js';
import type { WebhookProviderId } from './webhook-providers.js';

type RecordValue = Record<string, unknown>;

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_N8N_NODES = 200;
const PASSTHROUGH_NODE_TYPES = new Set(['branch', 'switch', 'wait', 'noop']);

export interface N8nImportOptions {
  readonly slug?: string;
  readonly title?: string;
  readonly connectProfileSlug?: string;
}

export interface N8nImportWarning {
  readonly nodeName?: string;
  readonly nodeId?: string;
  readonly code: string;
  readonly message: string;
  readonly suggestedConnectTool?: string;
}

export interface N8nImportReport {
  readonly sourceName: string;
  readonly totalSourceNodes: number;
  readonly mappedNodes: number;
  readonly fallbackNodes: number;
  readonly stickyNotes: number;
  readonly translatedExpressions: number;
  readonly strippedCredentials: number;
  readonly droppedCycles: number;
  readonly warnings: readonly N8nImportWarning[];
  readonly validation: FlowValidationResult;
}

export interface N8nImportResult {
  readonly ok: boolean;
  readonly definition: RecordValue;
  readonly report: N8nImportReport;
}

interface RawN8nNode {
  name: string;
  type: string;
  parameters: RecordValue;
  position?: [number, number];
  credentials?: RecordValue;
  disabled?: boolean;
}

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toSafeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-')
    .slice(0, 62);
  if (/^[a-z][a-z0-9-]{1,62}$/.test(cleaned)) return cleaned;
  const prefixed = `flow-${cleaned || 'imported'}`.slice(0, 62).replace(/-+$/, '');
  return /^[a-z][a-z0-9-]{1,62}$/.test(prefixed) ? prefixed : 'imported-n8n-flow';
}

function toSafeNodeId(name: string, used: Set<string>): string {
  let base = name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^[^a-z_]+/, '')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 50);
  if (!base || FORBIDDEN_KEYS.has(base)) base = 'step';
  if (!/^[a-z_]/.test(base)) base = `step_${base}`;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let counter = 2;
  while (used.has(`${base}_${counter}`) || FORBIDDEN_KEYS.has(`${base}_${counter}`)) {
    counter += 1;
  }
  const unique = `${base}_${counter}`;
  used.add(unique);
  return unique;
}

function isN8nExpressionString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().startsWith('=');
}

function toSafePathSegments(rawPath: string): string | null {
  if (/\[\s*\d+\s*\]/.test(rawPath)) return null;
  const cleaned = rawPath
    .replace(/\[['"]([^'"]+)['"]\]/g, '.$1')
    .replace(/^\.+|\.+$/g, '');
  if (!cleaned) return '';
  const parts = cleaned.split('.').filter(Boolean);
  if (parts.length > 16) return null;
  for (const part of parts) {
    if (FORBIDDEN_KEYS.has(part) || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(part)) return null;
  }
  return parts.join('.');
}

const SAAS_TRIGGER_PROVIDER_MAP: Readonly<Record<string, WebhookProviderId>> = {
  'n8n-nodes-base.shopifytrigger': 'shopify',
  'n8n-nodes-base.stripetrigger': 'stripe',
  'n8n-nodes-base.slacktrigger': 'slack',
  'n8n-nodes-base.githubtrigger': 'github',
  'n8n-nodes-base.lineartrigger': 'linear',
  'n8n-nodes-base.hubspottrigger': 'hubspot',
  'n8n-nodes-base.zendesktrigger': 'zendesk',
  'n8n-nodes-base.intercomtrigger': 'intercom',
  'n8n-nodes-base.twiliotrigger': 'twilio',
  'n8n-nodes-base.postmarktrigger': 'postmark',
  'n8n-nodes-base.gorgiastrigger': 'gorgias',
  'n8n-nodes-base.klaviyotrigger': 'klaviyo',
};

const SAAS_CONNECT_SUGGESTIONS: Readonly<Record<string, string>> = {
  'n8n-nodes-base.slack': 'slack_post_message',
  'n8n-nodes-base.shopify': 'shopify_get_order',
  'n8n-nodes-base.stripe': 'stripe_get_customer',
  'n8n-nodes-base.github': 'github_create_issue',
  'n8n-nodes-base.linear': 'linear_create_issue',
  'n8n-nodes-base.hubspot': 'hubspot_upsert_contact',
  'n8n-nodes-base.zendesk': 'zendesk_create_ticket',
  'n8n-nodes-base.gorgias': 'gorgias_create_ticket',
  'n8n-nodes-base.intercom': 'intercom_reply_conversation',
  'n8n-nodes-base.klaviyo': 'klaviyo_track_event',
  'n8n-nodes-base.resend': 'resend_send_email',
  'n8n-nodes-base.postmark': 'postmark_send_email',
  'n8n-nodes-base.twilio': 'twilio_send_sms',
  'n8n-nodes-base.googlesheets': 'google_sheets_append_row',
  'n8n-nodes-base.postgres': 'postgres_query',
  'n8n-nodes-base.notion': 'notion_create_page',
  'n8n-nodes-base.jira': 'jira_create_issue',
};

function isTriggerNodeType(rawType: string): boolean {
  const lower = rawType.toLowerCase();
  if (Object.hasOwn(SAAS_TRIGGER_PROVIDER_MAP, lower)) return true;
  return (
    lower === 'n8n-nodes-base.webhook' ||
    lower === 'n8n-nodes-base.manualtrigger' ||
    lower === 'n8n-nodes-base.start' ||
    lower === 'n8n-nodes-base.scheduletrigger' ||
    lower === 'n8n-nodes-base.cron' ||
    lower === 'n8n-nodes-base.formtrigger' ||
    lower === '@n8n/n8n-nodes-langchain.chattrigger' ||
    lower.endsWith('trigger')
  );
}

function classifyActionNodeType(rawType: string): string {
  switch (rawType.toLowerCase()) {
    case 'n8n-nodes-base.if':
      return 'branch';
    case 'n8n-nodes-base.switch':
      return 'switch';
    case 'n8n-nodes-base.set':
      return 'transform';
    case 'n8n-nodes-base.code':
    case 'n8n-nodes-base.function':
    case 'n8n-nodes-base.functionitem':
      return 'code';
    case 'n8n-nodes-base.httprequest':
      return 'http_request';
    case 'n8n-nodes-base.splitout':
    case 'n8n-nodes-base.itemlists':
      return 'split_out';
    case 'n8n-nodes-base.sort':
      return 'sort';
    case 'n8n-nodes-base.limit':
      return 'limit';
    case 'n8n-nodes-base.aggregate':
    case 'n8n-nodes-base.summarize':
      return 'aggregate';
    case 'n8n-nodes-base.removeduplicates':
      return 'dedupe';
    case 'n8n-nodes-base.comparedatasets':
      return 'compare_datasets';
    case 'n8n-nodes-base.merge':
      return 'merge';
    case 'n8n-nodes-base.wait':
      return 'wait';
    case 'n8n-nodes-base.respondtowebhook':
      return 'respond_to_webhook';
    case 'n8n-nodes-base.stopanderror':
      return 'stop_and_error';
    case 'n8n-nodes-base.noop':
      return 'noop';
    case '@n8n/n8n-nodes-langchain.agent':
      return 'agent';
    default:
      return 'noop';
  }
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function parseOptionalIntInRange(value: unknown, min: number, max: number, fallback: number): number | null {
  if (value === undefined) return fallback;
  if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) return value;
  return null;
}

function deriveCronFromScheduleParams(
  params: RecordValue,
): { cron: string; supported: boolean; reason?: string } {
  const rule = isRecord(params.rule) ? params.rule : null;
  const intervals = rule && Array.isArray(rule.interval) ? rule.interval : [];
  if (intervals.length > 1) {
    return {
      cron: '0 * * * *',
      supported: false,
      reason: `schedule trigger defines ${intervals.length} separate interval rules; configure one 5-field cron expression`,
    };
  }
  const first = intervals.length === 1 && isRecord(intervals[0]) ? intervals[0] : null;
  if (first) {
    if (typeof first.expression === 'string' && first.expression.trim().length > 0) {
      const expr = first.expression.trim();
      if (isValidFiveFieldCron(expr)) return { cron: expr, supported: true };
      return {
        cron: '0 * * * *',
        supported: false,
        reason: `cron expression "${expr}" is not a valid 5-field cron expression`,
      };
    }
    if (first.field === 'minutes') {
      const interval = parseOptionalIntInRange(first.minutesInterval, 1, 59, 5);
      if (interval !== null) return { cron: `*/${interval} * * * *`, supported: true };
      return { cron: '0 * * * *', supported: false, reason: `invalid minutesInterval "${String(first.minutesInterval)}"` };
    }
    if (first.field === 'hours') {
      const interval = parseOptionalIntInRange(first.hoursInterval, 1, 23, 1);
      const minute = parseOptionalIntInRange(first.triggerAtMinute, 0, 59, 0);
      if (interval !== null && minute !== null) {
        return { cron: `${minute} */${interval} * * *`, supported: true };
      }
      return { cron: '0 * * * *', supported: false, reason: 'invalid hours schedule interval or triggerAtMinute' };
    }
    if (first.field === 'days') {
      const daysInterval = first.daysInterval;
      if (daysInterval !== undefined && daysInterval !== 1) {
        return { cron: '0 0 * * *', supported: false, reason: `daysInterval=${String(daysInterval)} cannot be represented cleanly in 5-field cron` };
      }
      const hour = parseOptionalIntInRange(first.triggerAtHour, 0, 23, 0);
      const minute = parseOptionalIntInRange(first.triggerAtMinute, 0, 59, 0);
      if (hour === null || minute === null) {
        return { cron: '0 0 * * *', supported: false, reason: 'invalid daily schedule triggerAtHour or triggerAtMinute' };
      }
      return { cron: `${minute} ${hour} * * *`, supported: true };
    }
    if (first.field === 'weeks') {
      const weeksInterval = first.weeksInterval;
      if (weeksInterval !== undefined && weeksInterval !== 1) {
        return { cron: '0 0 * * 0', supported: false, reason: `weeksInterval=${String(weeksInterval)} cannot be represented cleanly in 5-field cron` };
      }
      let rawDays: number[] | null = null;
      if (first.triggerAtDay === undefined) {
        rawDays = [0];
      } else if (Array.isArray(first.triggerAtDay)) {
        const allValid = first.triggerAtDay.length > 0 && first.triggerAtDay.every(d => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6);
        rawDays = allValid ? (first.triggerAtDay as number[]) : null;
      } else if (typeof first.triggerAtDay === 'number' && Number.isInteger(first.triggerAtDay) && first.triggerAtDay >= 0 && first.triggerAtDay <= 6) {
        rawDays = [first.triggerAtDay];
      }
      const hour = parseOptionalIntInRange(first.triggerAtHour, 0, 23, 0);
      const minute = parseOptionalIntInRange(first.triggerAtMinute, 0, 59, 0);
      if (!rawDays || hour === null || minute === null) {
        return { cron: '0 0 * * 0', supported: false, reason: 'invalid weekly schedule triggerAtDay, triggerAtHour, or triggerAtMinute' };
      }
      const daySpec = [...new Set(rawDays)].sort((a, b) => a - b).join(',');
      return { cron: `${minute} ${hour} * * ${daySpec}`, supported: true };
    }
    if (first.field === 'months') {
      const monthsInterval = first.monthsInterval;
      if (monthsInterval !== undefined && monthsInterval !== 1) {
        return { cron: '0 0 1 * *', supported: false, reason: `monthsInterval=${String(monthsInterval)} cannot be represented cleanly in 5-field cron` };
      }
      const dom = parseOptionalIntInRange(first.triggerAtDayOfMonth, 1, 31, 1);
      const hour = parseOptionalIntInRange(first.triggerAtHour, 0, 23, 0);
      const minute = parseOptionalIntInRange(first.triggerAtMinute, 0, 59, 0);
      if (dom === null || hour === null || minute === null) {
        return { cron: '0 0 1 * *', supported: false, reason: 'invalid monthly schedule triggerAtDayOfMonth, triggerAtHour, or triggerAtMinute' };
      }
      return { cron: `${minute} ${hour} ${dom} * *`, supported: true };
    }
    return {
      cron: '0 * * * *',
      supported: false,
      reason: `schedule interval field "${String(first.field ?? 'unknown')}" is not supported`,
    };
  }
  if (typeof params.cronExpression === 'string' && params.cronExpression.trim().length > 0) {
    const expr = params.cronExpression.trim();
    if (isValidFiveFieldCron(expr)) return { cron: expr, supported: true };
    return { cron: '0 * * * *', supported: false, reason: `cronExpression "${expr}" is not a valid 5-field cron expression` };
  }
  return {
    cron: '0 * * * *',
    supported: false,
    reason: 'schedule trigger has no supported interval or 5-field cronExpression',
  };
}

type PlannedAggregate =
  | { readonly supported: true; readonly spec: RecordValue; readonly scalarOutputKeys?: readonly string[] }
  | { readonly supported: false; readonly reason: string };

function planAggregateNode(lower: string, params: RecordValue): PlannedAggregate {
  if (lower === 'n8n-nodes-base.aggregate') {
    const mode = typeof params.aggregate === 'string' ? params.aggregate : 'aggregateAllItemData';
    if (mode === 'aggregateAllItemData') {
      const dest =
        typeof params.destinationFieldName === 'string' && toSafePathSegments(params.destinationFieldName)
          ? toSafePathSegments(params.destinationFieldName)!
          : 'data';
      return { supported: true, spec: { op: 'collect' }, scalarOutputKeys: [dest] };
    }
    if (mode === 'aggregateIndividualFields') {
      const list =
        isRecord(params.fieldsToAggregate) && Array.isArray(params.fieldsToAggregate.fieldToAggregate)
          ? params.fieldsToAggregate.fieldToAggregate.filter(isRecord)
          : [];
      if (list.length === 1 && typeof list[0]!.fieldToAggregate === 'string') {
        const safeField = toSafePathSegments(list[0]!.fieldToAggregate);
        if (safeField) {
          const leafSegment = safeField.split('.').at(-1) ?? safeField;
          const renamed =
            list[0]!.renameField === true &&
            typeof list[0]!.outputFieldName === 'string' &&
            toSafePathSegments(list[0]!.outputFieldName)
              ? toSafePathSegments(list[0]!.outputFieldName)!
              : leafSegment;
          return {
            supported: true,
            spec: { op: 'collect', field: safeField },
            scalarOutputKeys: [...new Set([renamed, leafSegment, safeField])],
          };
        }
        return { supported: false, reason: `field "${list[0]!.fieldToAggregate}" is not a valid dot path` };
      }
      return { supported: false, reason: 'aggregateIndividualFields with multiple or missing fields' };
    }
    return { supported: false, reason: `aggregate mode "${mode}"` };
  }

  const opMap: Readonly<Record<string, string>> = {
    count: 'count',
    sum: 'sum',
    min: 'min',
    max: 'max',
    append: 'collect',
  };
  const rawVals =
    isRecord(params.fieldsToSummarize) && Array.isArray(params.fieldsToSummarize.values)
      ? params.fieldsToSummarize.values.filter(isRecord)
      : [];
  const splitRaw = typeof params.fieldsToSplitBy === 'string' ? params.fieldsToSplitBy.trim() : '';
  const splitFields = splitRaw ? splitRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
  if (rawVals.length === 0) {
    return { supported: false, reason: 'summarize node has no aggregations configured' };
  }
  if (splitFields.length > 1) {
    return { supported: false, reason: 'multi-field fieldsToSplitBy grouping' };
  }
  const translatedSpecs: Array<{ key: string; n8nKeys: string[]; spec: RecordValue }> = [];
  for (let idx = 0; idx < rawVals.length; idx++) {
    const item = rawVals[idx]!;
    const rawOp = typeof item.aggregation === 'string' ? item.aggregation : '';
    const mappedOp = opMap[rawOp];
    if (!mappedOp) {
      return { supported: false, reason: `summarize aggregation "${rawOp || 'unknown'}"` };
    }
    const rawField = typeof item.field === 'string' && item.field.trim() ? item.field.trim() : '';
    const safeField = rawField ? toSafePathSegments(rawField) : '';
    if (rawField && !safeField) {
      return { supported: false, reason: `field "${rawField}" is not a valid dot path` };
    }
    const fieldKeyPart = safeField ? safeField.replace(/\./g, '_') : '';
    const aggKey = fieldKeyPart ? `${mappedOp}_${fieldKeyPart}` : `${mappedOp}_${idx}`;
    const n8nKeys = fieldKeyPart
      ? [...new Set([`${rawOp}_${fieldKeyPart}`, `${mappedOp}_${fieldKeyPart}`, rawOp === 'append' ? `appended_${fieldKeyPart}` : aggKey])]
      : [aggKey, rawOp, mappedOp];
    translatedSpecs.push({
      key: aggKey,
      n8nKeys,
      spec: { op: mappedOp, ...(safeField ? { field: safeField } : {}) },
    });
  }
  if (splitFields.length === 1) {
    const safeSplit = toSafePathSegments(splitFields[0]!);
    if (!safeSplit) {
      return { supported: false, reason: `split field "${splitFields[0]}" is not a valid dot path` };
    }
    const aggregations: RecordValue = {};
    for (const entry of translatedSpecs) aggregations[entry.key] = entry.spec;
    return {
      supported: true,
      spec: { op: 'group_by', field: safeSplit, aggregations },
    };
  }
  if (translatedSpecs.length === 1) {
    return {
      supported: true,
      spec: translatedSpecs[0]!.spec,
      scalarOutputKeys: translatedSpecs[0]!.n8nKeys,
    };
  }
  return { supported: false, reason: 'multiple summarize aggregations without fieldsToSplitBy' };
}

function mapWaitSeconds(params: RecordValue): number {
  const rawAmount = typeof params.amount === 'number' && Number.isFinite(params.amount) && params.amount > 0 ? params.amount : 60;
  const unit = typeof params.unit === 'string' ? params.unit.toLowerCase() : 'seconds';
  const mult = unit === 'days' ? 86_400 : unit === 'hours' ? 3_600 : unit === 'minutes' ? 60 : 1;
  return Math.max(1, Math.min(31_536_000, Math.round(rawAmount * mult)));
}

function isSensitiveKey(key: string): boolean {
  return /(secret|token|password|passwd|passphrase|api[_-]?key|access[_-]?key|authorization|bearer|private[_-]?key|credential|cookie)/i.test(key);
}

function hasSensitiveKeysDeep(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object') return false;
  if (depth > 64) return true;
  if (Array.isArray(value)) return value.some(item => hasSensitiveKeysDeep(item, depth + 1));
  for (const [k, v] of Object.entries(value as RecordValue)) {
    if (isSensitiveKey(k) || hasSensitiveKeysDeep(v, depth + 1)) return true;
  }
  return false;
}

export function isN8nWorkflowDocument(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.schema === 'archway.flows.definition.v1') return false;
  return Array.isArray(value.nodes) && value.nodes.some(n => isRecord(n) && typeof n.type === 'string' && typeof n.name === 'string');
}

export function importN8nWorkflow(rawWorkflow: unknown, options: N8nImportOptions = {}): N8nImportResult {
  if (!isRecord(rawWorkflow) || !Array.isArray(rawWorkflow.nodes)) {
    throw new Error('Expected an n8n workflow JSON object with a nodes array.');
  }
  if (rawWorkflow.nodes.length === 0) {
    throw new Error('n8n workflow contains no nodes.');
  }
  if (rawWorkflow.nodes.length > MAX_N8N_NODES) {
    throw new Error(`n8n workflow exceeds maximum supported node count (${MAX_N8N_NODES}).`);
  }

  const sourceName =
    typeof rawWorkflow.name === 'string' && rawWorkflow.name.trim()
      ? rawWorkflow.name.trim().slice(0, 160)
      : 'Imported n8n workflow';
  const title = options.title?.trim() ? options.title.trim().slice(0, 160) : sourceName;
  const slug = options.slug?.trim() ? toSafeSlug(options.slug.trim()) : toSafeSlug(sourceName);
  const connectProfileSlug =
    options.connectProfileSlug && /^[a-z][a-z0-9_-]{1,62}$/.test(options.connectProfileSlug)
      ? options.connectProfileSlug
      : 'default';

  const rawNodes: RawN8nNode[] = [];
  const stickyNotes: Array<{ id: string; text: string; x: number; y: number }> = [];
  const warnings: N8nImportWarning[] = [];
  const importErrorFindings: FlowValidationFinding[] = [];
  const pushImportError = (rule: string, path: string, message: string, nodeName?: string, nodeId?: string) => {
    importErrorFindings.push({ rule, severity: 'error', path, message });
    warnings.push({
      ...(nodeName ? { nodeName } : {}),
      ...(nodeId ? { nodeId } : {}),
      code: rule,
      message,
    });
  };
  let strippedCredentials = 0;

  for (let i = 0; i < rawWorkflow.nodes.length; i++) {
    const entry = rawWorkflow.nodes[i];
    if (!isRecord(entry) || typeof entry.name !== 'string' || typeof entry.type !== 'string') {
      throw new Error(`Invalid n8n node at index ${i}.`);
    }
    const pos =
      Array.isArray(entry.position) &&
      entry.position.length >= 2 &&
      typeof entry.position[0] === 'number' &&
      typeof entry.position[1] === 'number' &&
      Number.isFinite(entry.position[0]) &&
      Number.isFinite(entry.position[1])
        ? ([Math.round(entry.position[0]), Math.round(entry.position[1])] as [number, number])
        : undefined;
    const params = isRecord(entry.parameters) ? entry.parameters : {};

    if (entry.type.toLowerCase() === 'n8n-nodes-base.stickynote') {
      const text = typeof params.content === 'string' ? params.content.slice(0, 2000) : entry.name;
      stickyNotes.push({
        id: `note_${stickyNotes.length + 1}`,
        text,
        x: pos?.[0] ?? 120 + stickyNotes.length * 40,
        y: pos?.[1] ?? 60,
      });
      continue;
    }

    if (isRecord(entry.credentials) && Object.keys(entry.credentials).length > 0) {
      strippedCredentials += Object.keys(entry.credentials).length;
      warnings.push({
        nodeName: entry.name,
        code: 'N8N_CREDENTIALS_STRIPPED',
        message: `Stripped n8n credential bindings on "${entry.name}". Configure Archway Connect or $secretRef before publishing.`,
      });
    }

    rawNodes.push({
      name: entry.name,
      type: entry.type,
      parameters: params,
      position: pos,
      credentials: isRecord(entry.credentials) ? entry.credentials : undefined,
      disabled: entry.disabled === true,
    });
  }

  const usedIds = new Set<string>();
  const triggerIndex = rawNodes.findIndex(node => isTriggerNodeType(node.type) && node.disabled !== true);
  const disabledTriggerNode =
    triggerIndex < 0 ? rawNodes.find(node => isTriggerNodeType(node.type) && node.disabled === true) : undefined;
  const triggerRaw = triggerIndex >= 0 ? rawNodes[triggerIndex]! : null;
  const triggerId = triggerRaw ? toSafeNodeId(triggerRaw.name, usedIds) : toSafeNodeId('trigger', usedIds);

  const nameToId = new Map<string, string>();
  if (triggerRaw) nameToId.set(triggerRaw.name, triggerId);
  const actionRawNodes = rawNodes.filter((_, idx) => idx !== triggerIndex);
  const switchCasePortsById = new Map<string, string[]>();
  const nodeTypeById = new Map<string, string>();
  const aggregatePlansById = new Map<string, PlannedAggregate>();
  const scalarAggregateOutputKeys = new Map<string, Set<string>>();

  for (const node of actionRawNodes) {
    const id = toSafeNodeId(node.name, usedIds);
    nameToId.set(node.name, id);
    if (node.disabled === true) {
      nodeTypeById.set(id, 'noop');
      continue;
    }
    const lower = node.type.toLowerCase();
    let mappedType = classifyActionNodeType(node.type);
    if (lower === 'n8n-nodes-base.aggregate' || lower === 'n8n-nodes-base.summarize') {
      const plan = planAggregateNode(lower, node.parameters);
      aggregatePlansById.set(id, plan);
      if (!plan.supported) {
        mappedType = 'noop';
      } else if (plan.scalarOutputKeys && plan.scalarOutputKeys.length > 0) {
        scalarAggregateOutputKeys.set(id, new Set(plan.scalarOutputKeys));
      }
    }
    nodeTypeById.set(id, mappedType);
    if (mappedType === 'switch') {
      const rules = isRecord(node.parameters.rules) && Array.isArray(node.parameters.rules.values)
        ? node.parameters.rules.values
        : [];
      const caseCount = Math.max(2, Math.min(8, rules.length || 2));
      switchCasePortsById.set(id, Array.from({ length: caseCount }, (_, idx) => `case_${idx}`));
    }
  }

  const positions: Record<string, { x: number; y: number }> = {};
  if (triggerRaw?.position) {
    positions[triggerId] = { x: triggerRaw.position[0], y: triggerRaw.position[1] };
  }

  let trigger: RecordValue;
  const formFieldByRawKey = new Map<string, string>();
  if (!triggerRaw) {
    trigger = { id: triggerId, type: 'manual' };
    if (disabledTriggerNode) {
      pushImportError(
        'N8N_DISABLED_TRIGGER',
        '$.trigger',
        `Trigger "${disabledTriggerNode.name}" is disabled in n8n and cannot be imported as an active trigger; enable it or replace the trigger in Studio.`,
        disabledTriggerNode.name,
        triggerId,
      );
    } else {
      warnings.push({
        nodeId: triggerId,
        code: 'N8N_SYNTHETIC_MANUAL_TRIGGER',
        message: 'No trigger node found in n8n workflow; added a manual trigger.',
      });
    }
  } else {
    const tLower = triggerRaw.type.toLowerCase();
    const provider = SAAS_TRIGGER_PROVIDER_MAP[tLower];
    if (provider) {
      trigger = { id: triggerId, type: 'webhook', provider };
    } else if (tLower === 'n8n-nodes-base.webhook') {
      trigger = { id: triggerId, type: 'webhook' };
    } else if (tLower === 'n8n-nodes-base.scheduletrigger' || tLower === 'n8n-nodes-base.cron') {
      const derived = deriveCronFromScheduleParams(triggerRaw.parameters);
      trigger = { id: triggerId, type: 'schedule', cron: derived.cron, timezone: 'UTC' };
      if (!derived.supported) {
        pushImportError(
          'N8N_SCHEDULE_UNSUPPORTED',
          '$.trigger.cron',
          `Schedule trigger "${triggerRaw.name}" could not be converted accurately (${derived.reason ?? 'unsupported schedule'}); configure a 5-field cron expression in Studio.`,
          triggerRaw.name,
          triggerId,
        );
      }
    } else if (tLower === 'n8n-nodes-base.manualtrigger' || tLower === 'n8n-nodes-base.start') {
      trigger = { id: triggerId, type: 'manual' };
    } else if (tLower === 'n8n-nodes-base.formtrigger') {
      const rawFields = isRecord(triggerRaw.parameters.formFields) && Array.isArray(triggerRaw.parameters.formFields.values)
        ? triggerRaw.parameters.formFields.values
        : [];
      const usedFormFieldNames = new Set<string>();
      const fields = rawFields
        .filter(isRecord)
        .slice(0, 20)
        .map((field, idx) => {
          const label = typeof field.fieldLabel === 'string' && field.fieldLabel.trim() ? field.fieldLabel.trim().slice(0, 80) : `Field ${idx + 1}`;
          const safeName = toSafeNodeId(label, usedFormFieldNames);
          formFieldByRawKey.set(label, safeName);
          formFieldByRawKey.set(label.toLowerCase(), safeName);
          formFieldByRawKey.set(safeName, safeName);
          const rawType = typeof field.fieldType === 'string' ? field.fieldType.toLowerCase() : 'text';
          const mappedType = rawType === 'number' ? 'number' : rawType === 'email' ? 'email' : rawType === 'checkbox' ? 'boolean' : 'string';
          return { name: safeName, label, type: mappedType, required: field.requiredField === true };
        });
      trigger = {
        id: triggerId,
        type: 'form',
        authMode: 'public_signed',
        title: typeof triggerRaw.parameters.formTitle === 'string' && triggerRaw.parameters.formTitle.trim()
          ? triggerRaw.parameters.formTitle.trim().slice(0, 120)
          : title,
        submitLabel: 'Submit',
        fields: fields.length > 0 ? fields : [{ name: 'summary', label: 'Summary', type: 'string', required: true }],
      };
    } else if (tLower === '@n8n/n8n-nodes-langchain.chattrigger') {
      trigger = {
        id: triggerId,
        type: 'chat',
        authMode: 'public_signed',
        welcomeMessage: 'How can I help?',
        maxMessageBytes: 4096,
      };
    } else {
      trigger = { id: triggerId, type: 'webhook' };
      warnings.push({
        nodeName: triggerRaw.name,
        nodeId: triggerId,
        code: 'N8N_TRIGGER_FALLBACK',
        message: `Unmapped n8n trigger "${triggerRaw.type}" converted to generic webhook trigger.`,
      });
    }
  }
  nodeTypeById.set(triggerId, String(trigger.type));

  const rawOutgoing = new Map<string, Array<{ port: string; to: string }>>();
  const rawEdgeKeys = new Set<string>();
  const rawConnections = isRecord(rawWorkflow.connections) ? rawWorkflow.connections : {};
  for (const [fromName, connSpec] of Object.entries(rawConnections)) {
    const fromId = nameToId.get(fromName);
    if (!fromId || !isRecord(connSpec) || !Array.isArray(connSpec.main)) continue;
    const fromType = nodeTypeById.get(fromId);
    for (let branchIdx = 0; branchIdx < connSpec.main.length; branchIdx++) {
      const branchOutputs = connSpec.main[branchIdx];
      if (!Array.isArray(branchOutputs)) continue;
      let port = 'out';
      if (fromType === 'branch') {
        port = branchIdx === 0 ? 'true' : 'false';
      } else if (fromType === 'switch') {
        const ports = switchCasePortsById.get(fromId) ?? [];
        port = ports[branchIdx] ?? 'default';
      }
      for (const target of branchOutputs) {
        if (!isRecord(target) || typeof target.node !== 'string') continue;
        const toId = nameToId.get(target.node);
        if (!toId || toId === triggerId || toId === fromId) continue;
        const key = `${fromId}:${port}:${toId}`;
        if (rawEdgeKeys.has(key)) continue;
        rawEdgeKeys.add(key);
        const list = rawOutgoing.get(fromId) ?? [];
        list.push({ port, to: toId });
        rawOutgoing.set(fromId, list);
      }
    }
  }

  const edges: Array<{ from: string; port: string; to: string }> = [];
  const edgeKeys = new Set<string>();
  const visited = new Set<string>();
  const onStack = new Set<string>();
  let droppedCycles = 0;

  const dfsBuildDag = (current: string) => {
    visited.add(current);
    onStack.add(current);
    for (const outEdge of rawOutgoing.get(current) ?? []) {
      if (onStack.has(outEdge.to)) {
        droppedCycles += 1;
        warnings.push({
          nodeId: current,
          code: 'N8N_CYCLE_DROPPED',
          message: `Dropped cyclic edge ${current} to ${outEdge.to}; use a for_each node for bounded loops.`,
        });
        continue;
      }
      const key = `${current}:${outEdge.port}:${outEdge.to}`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push({ from: current, port: outEdge.port, to: outEdge.to });
      }
      if (!visited.has(outEdge.to)) {
        dfsBuildDag(outEdge.to);
      }
    }
    onStack.delete(current);
  };

  dfsBuildDag(triggerId);

  const reachableFromTrigger = new Set<string>(visited);
  const reachableActionRawNodes: RawN8nNode[] = [];
  for (const rawNode of actionRawNodes) {
    const id = nameToId.get(rawNode.name)!;
    if (reachableFromTrigger.has(id)) {
      reachableActionRawNodes.push(rawNode);
    } else {
      warnings.push({
        nodeName: rawNode.name,
        nodeId: id,
        code: 'N8N_ORPHAN_SKIPPED',
        message: `Unreachable node "${rawNode.name}" had no path from the trigger and was skipped.`,
      });
    }
  }

  const incomingFrom = new Map<string, string[]>();
  for (const edge of edges) {
    const list = incomingFrom.get(edge.to) ?? [];
    if (!list.includes(edge.from)) list.push(edge.from);
    incomingFrom.set(edge.to, list);
  }

  const resolveDataSourceId = (startId: string | undefined): string => {
    const seen = new Set<string>();
    let cursor = startId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      if (cursor === triggerId) return triggerId;
      const nodeType = nodeTypeById.get(cursor);
      if (!nodeType || !PASSTHROUGH_NODE_TYPES.has(nodeType)) {
        return cursor;
      }
      cursor = (incomingFrom.get(cursor) ?? [])[0];
    }
    return triggerId;
  };

  const resolveTriggerPath = (rawSegments: string, leadingBracketKey?: string): string | null => {
    const isProviderWebhook =
      trigger.type === 'webhook' &&
      typeof trigger.provider === 'string' &&
      trigger.provider !== 'archway';
    if (trigger.type === 'form') {
      if (!rawSegments && !leadingBracketKey) return 'trigger.fields';
      if (leadingBracketKey) {
        const mapped =
          formFieldByRawKey.get(leadingBracketKey) ??
          formFieldByRawKey.get(leadingBracketKey.toLowerCase());
        const first = mapped ?? toSafePathSegments(leadingBracketKey);
        if (!first) return null;
        const full = rawSegments ? `trigger.fields.${first}.${rawSegments}` : `trigger.fields.${first}`;
        return isValidKernelPath(full) ? full : null;
      }
      const dotIdx = rawSegments.indexOf('.');
      const firstRaw = dotIdx >= 0 ? rawSegments.slice(0, dotIdx) : rawSegments;
      const tail = dotIdx >= 0 ? rawSegments.slice(dotIdx + 1) : '';
      const mapped =
        formFieldByRawKey.get(firstRaw) ??
        formFieldByRawKey.get(firstRaw.toLowerCase()) ??
        firstRaw;
      const full = tail ? `trigger.fields.${mapped}.${tail}` : `trigger.fields.${mapped}`;
      return isValidKernelPath(full) ? full : null;
    }
    if (isProviderWebhook) {
      if (!rawSegments && !leadingBracketKey) return 'trigger.payload';
      const combined = leadingBracketKey
        ? toSafePathSegments(rawSegments ? `${leadingBracketKey}.${rawSegments}` : leadingBracketKey)
        : rawSegments;
      if (combined === null) return null;
      const full = combined ? `trigger.payload.${combined}` : 'trigger.payload';
      return isValidKernelPath(full) ? full : null;
    }
    if (trigger.type === 'chat') {
      if (!rawSegments && !leadingBracketKey) return 'trigger';
      const combined = leadingBracketKey
        ? toSafePathSegments(rawSegments ? `${leadingBracketKey}.${rawSegments}` : leadingBracketKey)
        : rawSegments;
      if (combined === null) return null;
      if (combined === 'chatInput') return 'trigger.message';
      const full = combined ? `trigger.${combined}` : 'trigger';
      return isValidKernelPath(full) ? full : null;
    }
    const combined = leadingBracketKey
      ? toSafePathSegments(rawSegments ? `${leadingBracketKey}.${rawSegments}` : leadingBracketKey)
      : rawSegments;
    if (combined === null) return null;
    const full = combined ? `trigger.${combined}` : 'trigger';
    return isValidKernelPath(full) ? full : null;
  };

  const resolveSourceExpr = (sourceId: string, rawSegments: string, leadingBracketKey?: string): string | null => {
    if (sourceId === triggerId) {
      return resolveTriggerPath(rawSegments, leadingBracketKey);
    }
    const combined = leadingBracketKey
      ? toSafePathSegments(rawSegments ? `${leadingBracketKey}.${rawSegments}` : leadingBracketKey)
      : rawSegments;
    if (combined === null) return null;
    const scalarKeys = scalarAggregateOutputKeys.get(sourceId);
    if (scalarKeys) {
      if (!combined || scalarKeys.has(combined)) {
        return `steps.${sourceId}.output`;
      }
      return null;
    }
    const full = combined ? `steps.${sourceId}.output.${combined}` : `steps.${sourceId}.output`;
    return isValidKernelPath(full) ? full : null;
  };

  const resolveDataSourceBase = (currentNodeId: string): string => {
    const parent = (incomingFrom.get(currentNodeId) ?? [])[0];
    const sourceId = resolveDataSourceId(parent);
    return resolveSourceExpr(sourceId, '') ?? 'trigger';
  };

  let translatedExpressions = 0;
  const translateExpressionValue = (value: unknown, currentNodeId: string): unknown => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    const exprBody = trimmed.startsWith('={{') && trimmed.endsWith('}}')
      ? trimmed.slice(3, -2).trim()
      : trimmed.startsWith('=')
        ? trimmed.slice(1).trim()
        : null;
    if (!exprBody) return value;

    const jsonMatch =
      /^\$json(?:\.([A-Za-z0-9_.\[\]'"]+)|\[['"]([^'"]+)['"]\](?:\.([A-Za-z0-9_.\[\]'"]+))?)?$/.exec(exprBody);
    if (jsonMatch) {
      const leadingBracket = jsonMatch[2];
      const rawTail = leadingBracket ? (jsonMatch[3] ?? '') : (jsonMatch[1] ?? '');
      const segs = rawTail ? toSafePathSegments(rawTail) : '';
      if (segs !== null) {
        const parent = (incomingFrom.get(currentNodeId) ?? [])[0];
        const sourceId = resolveDataSourceId(parent);
        const expr = resolveSourceExpr(sourceId, segs, leadingBracket);
        if (expr) {
          translatedExpressions += 1;
          return { $expr: expr };
        }
      }
    }

    const namedNodeMatch =
      /^\$\(\s*['"]([^'"]+)['"]\s*\)\.(?:item|first\(\))\.json(?:\.([A-Za-z0-9_.\[\]'"]+)|\[['"]([^'"]+)['"]\](?:\.([A-Za-z0-9_.\[\]'"]+))?)?$/.exec(exprBody) ??
      /^\$node\[['"]([^'"]+)['"]\]\.json(?:\.([A-Za-z0-9_.\[\]'"]+)|\[['"]([^'"]+)['"]\](?:\.([A-Za-z0-9_.\[\]'"]+))?)?$/.exec(exprBody);
    if (namedNodeMatch) {
      const targetName = namedNodeMatch[1]!;
      const targetId = nameToId.get(targetName);
      const leadingBracket = namedNodeMatch[3];
      const rawTail = leadingBracket ? (namedNodeMatch[4] ?? '') : (namedNodeMatch[2] ?? '');
      const segs = rawTail ? toSafePathSegments(rawTail) : '';
      if (targetId && segs !== null) {
        const resolvedId = resolveDataSourceId(targetId);
        const expr = resolveSourceExpr(resolvedId, segs, leadingBracket);
        if (expr) {
          translatedExpressions += 1;
          return { $expr: expr };
        }
      }
    }

    warnings.push({
      nodeId: currentNodeId,
      code: 'N8N_UNTRANSLATED_EXPRESSION',
      message: `Expression on node "${currentNodeId}" could not be automatically translated; review manually.`,
    });
    return value.replace(/^=+/, '');
  };

  const translateBranchCondition = (
    cond: RecordValue,
    nodeName: string,
    nodeId: string,
    inheritedCaseInsensitive: boolean,
  ): RecordValue => {
    const leftExpr = translateExpressionValue(cond.leftValue, nodeId);
    const rightVal = cond.rightValue;
    const leftPath =
      isRecord(leftExpr) && typeof leftExpr.$expr === 'string' && isValidKernelPath(leftExpr.$expr)
        ? leftExpr.$expr
        : null;
    if (!leftPath) {
      pushImportError(
        'N8N_BRANCH_CONDITION_UNSUPPORTED',
        `$.nodes.${nodeId}.condition`,
        `Branch "${nodeName}" has a left-hand expression that could not be translated into a valid path.`,
        nodeName,
        nodeId,
      );
      return { op: 'exists', path: 'trigger', value: true };
    }
    const opSpec = isRecord(cond.operator) ? cond.operator : null;
    const opType = typeof opSpec?.type === 'string' ? opSpec.type.toLowerCase() : undefined;
    const opName = typeof opSpec?.operation === 'string'
      ? opSpec.operation
      : typeof cond.operation === 'string'
        ? cond.operation
        : 'exists';
    const caseInsensitive =
      inheritedCaseInsensitive ||
      (isRecord(cond.options) && cond.options.caseSensitive === false);

    const dynamicRight = isN8nExpressionString(rightVal);
    const isStaticPrimitive = (v: unknown): v is string | number | boolean | null =>
      !dynamicRight &&
      (typeof v === 'string' ||
        (typeof v === 'number' && Number.isFinite(v)) ||
        typeof v === 'boolean' ||
        v === null);

    if ((opName === 'equals' || opName === 'equal') && isStaticPrimitive(rightVal)) {
      if (caseInsensitive && typeof rightVal === 'string') {
        pushImportError(
          'N8N_BRANCH_CONDITION_UNSUPPORTED',
          `$.nodes.${nodeId}.condition`,
          `Branch "${nodeName}" uses case-insensitive equality, which static filters cannot represent; normalize with lower() before branching.`,
          nodeName,
          nodeId,
        );
        return { op: 'eq', path: leftPath, value: rightVal };
      }
      return { op: 'eq', path: leftPath, value: rightVal };
    }
    if ((opName === 'notEquals' || opName === 'notEqual') && isStaticPrimitive(rightVal)) {
      if (caseInsensitive && typeof rightVal === 'string') {
        pushImportError(
          'N8N_BRANCH_CONDITION_UNSUPPORTED',
          `$.nodes.${nodeId}.condition`,
          `Branch "${nodeName}" uses case-insensitive inequality, which static filters cannot represent; normalize with lower() before branching.`,
          nodeName,
          nodeId,
        );
        return { op: 'neq', path: leftPath, value: rightVal };
      }
      return { op: 'neq', path: leftPath, value: rightVal };
    }
    if (opName === 'contains' && !dynamicRight && typeof rightVal === 'string') {
      return { op: 'contains', path: leftPath, value: rightVal, ...(caseInsensitive ? { caseInsensitive: true } : {}) };
    }
    if (opName === 'notContains' && !dynamicRight && typeof rightVal === 'string') {
      return { op: 'not', child: { op: 'contains', path: leftPath, value: rightVal, ...(caseInsensitive ? { caseInsensitive: true } : {}) } };
    }
    if (opName === 'startsWith' && !dynamicRight && typeof rightVal === 'string') {
      return { op: 'starts_with', path: leftPath, value: rightVal, ...(caseInsensitive ? { caseInsensitive: true } : {}) };
    }
    if (opName === 'notStartsWith' && !dynamicRight && typeof rightVal === 'string') {
      return { op: 'not', child: { op: 'starts_with', path: leftPath, value: rightVal, ...(caseInsensitive ? { caseInsensitive: true } : {}) } };
    }
    if (opName === 'endsWith' && !dynamicRight && typeof rightVal === 'string') {
      return { op: 'ends_with', path: leftPath, value: rightVal, ...(caseInsensitive ? { caseInsensitive: true } : {}) };
    }
    if (opName === 'notEndsWith' && !dynamicRight && typeof rightVal === 'string') {
      return { op: 'not', child: { op: 'ends_with', path: leftPath, value: rightVal, ...(caseInsensitive ? { caseInsensitive: true } : {}) } };
    }
    if ((opName === 'gt' || opName === 'larger') && typeof rightVal === 'number' && Number.isFinite(rightVal)) {
      return { op: 'gt', path: leftPath, value: rightVal };
    }
    if ((opName === 'gte' || opName === 'largerEqual') && typeof rightVal === 'number' && Number.isFinite(rightVal)) {
      return { op: 'gte', path: leftPath, value: rightVal };
    }
    if ((opName === 'lt' || opName === 'smaller') && typeof rightVal === 'number' && Number.isFinite(rightVal)) {
      return { op: 'lt', path: leftPath, value: rightVal };
    }
    if ((opName === 'lte' || opName === 'smallerEqual') && typeof rightVal === 'number' && Number.isFinite(rightVal)) {
      return { op: 'lte', path: leftPath, value: rightVal };
    }
    if (opName === 'true') {
      return { op: 'eq', path: leftPath, value: true };
    }
    if (opName === 'false') {
      return { op: 'eq', path: leftPath, value: false };
    }
    if (opName === 'exists') {
      return { op: 'exists', path: leftPath, value: true };
    }
    if (opName === 'notExists') {
      return { op: 'exists', path: leftPath, value: false };
    }
    if (opName === 'empty' && (!opType || opType === 'string')) {
      return {
        op: 'or',
        children: [
          { op: 'exists', path: leftPath, value: false },
          { op: 'eq', path: leftPath, value: '' },
        ],
      };
    }
    if (opName === 'notEmpty' && (!opType || opType === 'string')) {
      return {
        op: 'and',
        children: [
          { op: 'exists', path: leftPath, value: true },
          { op: 'neq', path: leftPath, value: '' },
        ],
      };
    }

    pushImportError(
      'N8N_BRANCH_CONDITION_UNSUPPORTED',
      `$.nodes.${nodeId}.condition`,
      dynamicRight
        ? `Branch "${nodeName}" compares against a dynamic right-hand expression for "${opName}"; compute the boolean in a code node before branching.`
        : `Branch "${nodeName}" comparison "${opType ? `${opType}.` : ''}${opName}" cannot be represented exactly as a static filter; replace with a code node or edit in Studio.`,
      nodeName,
      nodeId,
    );
    return { op: 'exists', path: leftPath, value: true };
  };

  let mappedNodes = triggerRaw ? 1 : 0;
  let fallbackNodes = 0;
  const convertedNodes: RecordValue[] = [];

  for (const rawNode of reachableActionRawNodes) {
    const nodeId = nameToId.get(rawNode.name)!;
    if (rawNode.position) {
      positions[nodeId] = { x: rawNode.position[0], y: rawNode.position[1] };
    }
    const lower = rawNode.type.toLowerCase();
    const params = rawNode.parameters;
    let converted: RecordValue;

    if (rawNode.disabled === true) {
      fallbackNodes += 1;
      warnings.push({
        nodeName: rawNode.name,
        nodeId,
        code: 'N8N_DISABLED_NODE',
        message: `Disabled n8n node "${rawNode.name}" was converted to a noop placeholder so it will not execute.`,
      });
      converted = { id: nodeId, type: 'noop', title: rawNode.name };
    } else if (lower === 'n8n-nodes-base.if') {
      mappedNodes += 1;
      const condObj = isRecord(params.conditions) ? params.conditions : null;
      const inheritedCaseInsensitive =
        (isRecord(condObj?.options) && condObj.options.caseSensitive === false) ||
        (isRecord(params.options) && params.options.ignoreCase === true);
      const condList: RecordValue[] = [];
      let unsupportedLegacyBucket = false;
      if (condObj && Array.isArray(condObj.conditions)) {
        for (const item of condObj.conditions) {
          if (isRecord(item)) condList.push(item);
        }
      } else if (condObj) {
        for (const [bucket, entries] of Object.entries(condObj)) {
          if (bucket === 'combinator' || bucket === 'options') continue;
          if (!Array.isArray(entries) || entries.length === 0) continue;
          if (bucket !== 'string' && bucket !== 'number' && bucket !== 'boolean') {
            unsupportedLegacyBucket = true;
            pushImportError(
              'N8N_BRANCH_CONDITION_UNSUPPORTED',
              `$.nodes.${nodeId}.condition`,
              `Branch "${rawNode.name}" uses unsupported legacy condition type "${bucket}"; replace with a code node or edit in Studio.`,
              rawNode.name,
              nodeId,
            );
            continue;
          }
          for (const item of entries) {
            if (!isRecord(item)) continue;
            condList.push({
              leftValue: item.value1,
              rightValue: item.value2,
              operator: { type: bucket, operation: typeof item.operation === 'string' ? item.operation : 'equals' },
            });
          }
        }
      }
      if (condList.length === 0 && !unsupportedLegacyBucket) {
        pushImportError(
          'N8N_BRANCH_CONDITION_UNSUPPORTED',
          `$.nodes.${nodeId}.condition`,
          `Branch "${rawNode.name}" has no translatable conditions; configure the branch filter in Studio.`,
          rawNode.name,
          nodeId,
        );
      }
      const combinator = condObj?.combinator === 'or' || params.combineOperation === 'any' ? 'or' : 'and';
      const translatedConds = condList.map(c =>
        translateBranchCondition(c, rawNode.name, nodeId, inheritedCaseInsensitive),
      );
      const filter: RecordValue =
        translatedConds.length === 0
          ? { op: 'exists', path: 'trigger', value: true }
          : translatedConds.length === 1
            ? translatedConds[0]!
            : { op: combinator, children: translatedConds };
      converted = { id: nodeId, type: 'branch', title: rawNode.name, condition: filter };
    } else if (lower === 'n8n-nodes-base.switch') {
      mappedNodes += 1;
      const ports = switchCasePortsById.get(nodeId) ?? ['case_0', 'case_1'];
      const cases: RecordValue[] = ports.map(port => ({
        port,
        condition: { op: 'exists', path: 'trigger', value: true },
      }));
      warnings.push({
        nodeName: rawNode.name,
        nodeId,
        code: 'N8N_SWITCH_CONDITIONS_REVIEW',
        message: `Switch "${rawNode.name}" created ${ports.length} placeholder cases; configure case conditions in Studio.`,
      });
      converted = { id: nodeId, type: 'switch', title: rawNode.name, cases };
    } else if (lower === 'n8n-nodes-base.set') {
      mappedNodes += 1;
      const assignments =
        isRecord(params.assignments) && Array.isArray(params.assignments.assignments)
          ? params.assignments.assignments
          : [];
      const setMap: RecordValue = {};
      for (const item of assignments) {
        if (!isRecord(item) || typeof item.name !== 'string') continue;
        const safeKey = toSafePathSegments(item.name);
        if (!safeKey || isSensitiveKey(safeKey)) {
          if (safeKey && isSensitiveKey(safeKey)) strippedCredentials += 1;
          continue;
        }
        const translated = translateExpressionValue(item.value, nodeId);
        if (scanRawSecrets(translated).length === 0) {
          setMap[safeKey] = translated;
        } else {
          strippedCredentials += 1;
        }
      }
      converted = {
        id: nodeId,
        type: 'transform',
        title: rawNode.name,
        input: {},
        fields: Object.keys(setMap).length > 0 ? setMap : { imported: true },
      };
    } else if (
      lower === 'n8n-nodes-base.code' ||
      lower === 'n8n-nodes-base.function' ||
      lower === 'n8n-nodes-base.functionitem'
    ) {
      mappedNodes += 1;
      const rawJs =
        typeof params.jsCode === 'string'
          ? params.jsCode
          : typeof params.functionCode === 'string'
            ? params.functionCode
            : 'return input;';
      const hasN8nHelpers = /\$input|\$items|\$node|\$json/.test(rawJs);
      const safeCode =
        scanRawSecrets(rawJs).length > 0
          ? 'export default function run(input) {\n  return input;\n}'
          : `export default function run(input) {\n  const $json = input;\n  ${rawJs.trim()}\n}`;
      if (scanRawSecrets(rawJs).length > 0) {
        strippedCredentials += 1;
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_CODE_SECRET_REDACTED',
          message: `Code node "${rawNode.name}" contained a raw secret literal and was reset to a safe stub.`,
        });
      } else if (hasN8nHelpers) {
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_CODE_ADAPT_HELPERS',
          message: `Code node "${rawNode.name}" references n8n helpers ($input/$items/$node); adapt to run(input) signature.`,
        });
      }
      converted = {
        id: nodeId,
        type: 'code',
        title: rawNode.name,
        language: 'javascript',
        code: safeCode,
        input: { $expr: resolveDataSourceBase(nodeId) },
      };
    } else if (lower === 'n8n-nodes-base.httprequest') {
      mappedNodes += 1;
      const rawMethod = typeof params.method === 'string' ? params.method.toUpperCase() : 'GET';
      const method = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(rawMethod) ? rawMethod : 'GET';
      const isReadOnly = method === 'GET' || method === 'HEAD';
      const rawParamUrl = typeof params.url === 'string' ? params.url : undefined;
      const staticPrefixedUrl =
        rawParamUrl !== undefined &&
        isN8nExpressionString(rawParamUrl) &&
        !/\{\{[\s\S]*?\}\}/.test(rawParamUrl) &&
        isSafeHttpUrl(rawParamUrl.replace(/^=+/, '').trim())
          ? rawParamUrl.replace(/^=+/, '').trim()
          : undefined;
      const rawUrl =
        staticPrefixedUrl !== undefined
          ? staticPrefixedUrl
          : rawParamUrl !== undefined
            ? translateExpressionValue(rawParamUrl, nodeId)
            : 'https://api.example.com';
      let url: string | RecordValue = 'https://api.example.com';
      const hasInlineTemplate =
        staticPrefixedUrl === undefined &&
        rawParamUrl !== undefined &&
        (isN8nExpressionString(rawParamUrl) || /\{\{[\s\S]*?\}\}/.test(rawParamUrl));
      if (isRecord(rawUrl) && typeof rawUrl.$expr === 'string') {
        url = rawUrl;
      } else if (hasInlineTemplate) {
        const hasQueryTemplate = rawParamUrl.includes('?');
        pushImportError(
          hasQueryTemplate ? 'N8N_HTTP_QUERY_UNSUPPORTED' : 'N8N_HTTP_URL_UNSUPPORTED',
          `$.nodes.${nodeId}.url`,
          hasQueryTemplate
            ? `HTTP request "${rawNode.name}" embeds a dynamic expression inside the URL query string; build the URL with concat(...) in Studio.`
            : `HTTP request "${rawNode.name}" uses an interpolated URL expression that cannot be translated automatically; build the URL with concat(...) in Studio.`,
          rawNode.name,
          nodeId,
        );
      } else if (typeof rawUrl === 'string' && isSafeHttpUrl(rawUrl)) {
        const parsedUrl = new URL(rawUrl);
        if (parsedUrl.username || parsedUrl.password) {
          parsedUrl.username = '';
          parsedUrl.password = '';
          strippedCredentials += 1;
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
            message: `Stripped embedded credentials from URL on "${rawNode.name}". Configure $secretRef in Studio.`,
          });
        }
        const sensitiveQueryKeys: string[] = [];
        for (const [k, v] of parsedUrl.searchParams.entries()) {
          if (isSensitiveKey(k) || scanRawSecrets(v).length > 0) {
            sensitiveQueryKeys.push(k);
          }
        }
        for (const k of new Set(sensitiveQueryKeys)) {
          parsedUrl.searchParams.delete(k);
          strippedCredentials += 1;
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
            message: `Stripped sensitive URL query param "${k}" on "${rawNode.name}". Configure $secretRef in Studio.`,
          });
        }
        const cleanedUrl = parsedUrl.toString();
        if (scanRawSecrets(cleanedUrl).length === 0) {
          url = cleanedUrl;
        } else {
          strippedCredentials += 1;
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
            message: `Stripped URL containing embedded secret on "${rawNode.name}". Configure URL and $secretRef in Studio.`,
          });
        }
      }
      if (url === 'https://api.example.com' && typeof params.url === 'string' && params.url !== url) {
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_HTTP_URL_REVIEW',
          message: `HTTP request "${rawNode.name}" URL could not be imported verbatim; review URL and authentication.`,
        });
      }

      const headersOut: RecordValue = {};
      let promotedIdempotencyKey: RecordValue | undefined;
      if (params.sendHeaders === true && isRecord(params.headerParameters) && Array.isArray(params.headerParameters.parameters)) {
        for (const entry of params.headerParameters.parameters) {
          if (!isRecord(entry) || typeof entry.name !== 'string') continue;
          const hName = entry.name.trim();
          if (!hName || FORBIDDEN_KEYS.has(hName)) continue;
          if (!isReadOnly && hName.toLowerCase() === 'idempotency-key') {
            const candidateKey = translateExpressionValue(entry.value, nodeId);
            if (isRecord(candidateKey) && typeof candidateKey.$expr === 'string' && scanRawSecrets(candidateKey).length === 0) {
              promotedIdempotencyKey = candidateKey;
            }
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_HTTP_IDEMPOTENCY_HEADER_NORMALIZED',
              message: promotedIdempotencyKey
                ? `Promoted dynamic Idempotency-Key header on "${rawNode.name}" to node.idempotencyKey.`
                : `Removed explicit Idempotency-Key header on "${rawNode.name}" in favor of node.idempotencyKey.`,
            });
            continue;
          }
          const hVal = translateExpressionValue(entry.value, nodeId);
          if (isSensitiveKey(hName) || scanRawSecrets(hVal).length > 0) {
            strippedCredentials += 1;
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
              message: `Stripped sensitive HTTP header "${hName}" on "${rawNode.name}". Configure $secretRef in Studio.`,
            });
            continue;
          }
          if (typeof hVal === 'string' || (isRecord(hVal) && typeof hVal.$expr === 'string')) {
            headersOut[hName] = hVal;
          }
        }
      }

      if (params.sendQuery === true) {
        const staticQueryEntries: Array<[string, string]> = [];
        let hasDynamicOrUnsupportedQuery = false;
        if (params.specifyQuery === 'json' || (typeof params.jsonQuery === 'string' && !isRecord(params.queryParameters))) {
          if (typeof params.jsonQuery !== 'string' || !params.jsonQuery.trim() || isN8nExpressionString(params.jsonQuery)) {
            hasDynamicOrUnsupportedQuery = true;
          } else {
            try {
              const parsedQuery: unknown = JSON.parse(params.jsonQuery);
              if (!isRecord(parsedQuery)) {
                hasDynamicOrUnsupportedQuery = true;
              } else {
                for (const [qName, rawQVal] of Object.entries(parsedQuery)) {
                  if (FORBIDDEN_KEYS.has(qName) || isN8nExpressionString(qName) || isN8nExpressionString(rawQVal)) {
                    hasDynamicOrUnsupportedQuery = true;
                    continue;
                  }
                  if (isSensitiveKey(qName) || scanRawSecrets(rawQVal).length > 0) {
                    strippedCredentials += 1;
                    warnings.push({
                      nodeName: rawNode.name,
                      nodeId,
                      code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
                      message: `Stripped sensitive HTTP query param "${qName}" on "${rawNode.name}".`,
                    });
                    continue;
                  }
                  if (typeof rawQVal === 'string' || (typeof rawQVal === 'number' && Number.isFinite(rawQVal)) || typeof rawQVal === 'boolean') {
                    staticQueryEntries.push([qName, String(rawQVal)]);
                  } else {
                    hasDynamicOrUnsupportedQuery = true;
                  }
                }
              }
            } catch {
              hasDynamicOrUnsupportedQuery = true;
            }
          }
        } else if (isRecord(params.queryParameters) && Array.isArray(params.queryParameters.parameters)) {
          for (const entry of params.queryParameters.parameters) {
            if (!isRecord(entry) || typeof entry.name !== 'string') {
              hasDynamicOrUnsupportedQuery = true;
              continue;
            }
            const qName = entry.name.trim();
            if (!qName || FORBIDDEN_KEYS.has(qName)) continue;
            if (isN8nExpressionString(qName) || isN8nExpressionString(entry.value)) {
              hasDynamicOrUnsupportedQuery = true;
              continue;
            }
            const qVal = entry.value;
            if (isSensitiveKey(qName) || scanRawSecrets(qVal).length > 0) {
              strippedCredentials += 1;
              warnings.push({
                nodeName: rawNode.name,
                nodeId,
                code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
                message: `Stripped sensitive HTTP query param "${qName}" on "${rawNode.name}".`,
              });
              continue;
            }
            if (typeof qVal === 'string' || (typeof qVal === 'number' && Number.isFinite(qVal)) || typeof qVal === 'boolean') {
              staticQueryEntries.push([qName, String(qVal)]);
            } else if (qVal !== undefined) {
              hasDynamicOrUnsupportedQuery = true;
            }
          }
        } else {
          hasDynamicOrUnsupportedQuery = true;
        }
        if (hasDynamicOrUnsupportedQuery || (staticQueryEntries.length > 0 && typeof url !== 'string')) {
          pushImportError(
            'N8N_HTTP_QUERY_UNSUPPORTED',
            `$.nodes.${nodeId}.url`,
            `HTTP request "${rawNode.name}" uses dynamic or unsupported query parameters; inline query parameters into the URL expression.`,
            rawNode.name,
            nodeId,
          );
        } else if (staticQueryEntries.length > 0 && typeof url === 'string') {
          const parsedUrl = new URL(url);
          for (const [qName, qVal] of staticQueryEntries) {
            parsedUrl.searchParams.append(qName, qVal);
          }
          url = parsedUrl.toString();
        }
      }

      let bodyOut: unknown;
      if (params.sendBody === true) {
        if (typeof params.jsonBody === 'string' && params.jsonBody.trim()) {
          const translatedBody = translateExpressionValue(params.jsonBody, nodeId);
          if (isRecord(translatedBody) && typeof translatedBody.$expr === 'string') {
            bodyOut = translatedBody;
          } else if (typeof translatedBody === 'string') {
            try {
              const parsedBody: unknown = JSON.parse(translatedBody);
              if (scanRawSecrets(parsedBody).length > 0 || hasSensitiveKeysDeep(parsedBody)) {
                strippedCredentials += 1;
                warnings.push({
                  nodeName: rawNode.name,
                  nodeId,
                  code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
                  message: `Stripped HTTP JSON body containing raw secrets on "${rawNode.name}".`,
                });
              } else {
                bodyOut = parsedBody;
              }
            } catch {
              warnings.push({
                nodeName: rawNode.name,
                nodeId,
                code: 'N8N_HTTP_PARAMS_REVIEW',
                message: `HTTP JSON body on "${rawNode.name}" uses non-JSON syntax or expressions; configure body in Studio.`,
              });
            }
          }
        } else if (isRecord(params.bodyParameters) && Array.isArray(params.bodyParameters.parameters)) {
          const mapBody: RecordValue = {};
          for (const entry of params.bodyParameters.parameters) {
            if (!isRecord(entry) || typeof entry.name !== 'string') continue;
            const bName = entry.name.trim();
            if (!bName || FORBIDDEN_KEYS.has(bName)) continue;
            const bVal = translateExpressionValue(entry.value, nodeId);
            if (isSensitiveKey(bName) || scanRawSecrets(bVal).length > 0) {
              strippedCredentials += 1;
              warnings.push({
                nodeName: rawNode.name,
                nodeId,
                code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
                message: `Stripped sensitive HTTP body field "${bName}" on "${rawNode.name}".`,
              });
              continue;
            }
            mapBody[bName] = bVal;
          }
          if (Object.keys(mapBody).length > 0) bodyOut = mapBody;
        } else {
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_HTTP_PARAMS_REVIEW',
            message: `HTTP request "${rawNode.name}" has sendBody enabled in a format that needs review in Studio.`,
          });
        }
      }

      converted = {
        id: nodeId,
        type: 'http_request',
        title: rawNode.name,
        method,
        url,
        ...(Object.keys(headersOut).length > 0 ? { headers: headersOut } : {}),
        ...(bodyOut !== undefined ? { body: bodyOut } : {}),
        sideEffects: isReadOnly ? 'none' : 'non_idempotent',
        ...(!isReadOnly
          ? {
              idempotencyKey:
                promotedIdempotencyKey ?? {
                  $expr: `concat('${slug}:${nodeId}:', coalesce(trigger.deliveryId, trigger.event_id, trigger.submissionId, trigger.messageId, trigger.executionId, trigger.id, trigger.payload.MessageID, trigger.payload.id, trigger.receivedAt))`,
                },
            }
          : {}),
      };
    } else if (lower === 'n8n-nodes-base.splitout' || lower === 'n8n-nodes-base.itemlists') {
      mappedNodes += 1;
      const field = typeof params.fieldToSplitOut === 'string' && toSafePathSegments(params.fieldToSplitOut)
        ? toSafePathSegments(params.fieldToSplitOut)!
        : 'items';
      converted = {
        id: nodeId,
        type: 'split_out',
        title: rawNode.name,
        input: { $expr: resolveDataSourceBase(nodeId) },
        path: field,
      };
    } else if (lower === 'n8n-nodes-base.sort') {
      mappedNodes += 1;
      converted = {
        id: nodeId,
        type: 'sort',
        title: rawNode.name,
        input: { $expr: resolveDataSourceBase(nodeId) },
        keys: [{ field: 'id', direction: 'asc' }],
      };
    } else if (lower === 'n8n-nodes-base.limit') {
      mappedNodes += 1;
      const maxItems = typeof params.maxItems === 'number' && params.maxItems >= 1 ? Math.min(1000, Math.floor(params.maxItems)) : 10;
      converted = {
        id: nodeId,
        type: 'limit',
        title: rawNode.name,
        input: { $expr: resolveDataSourceBase(nodeId) },
        limit: maxItems,
      };
    } else if (lower === 'n8n-nodes-base.aggregate' || lower === 'n8n-nodes-base.summarize') {
      const aggregateInput = { $expr: resolveDataSourceBase(nodeId) };
      const plan = aggregatePlansById.get(nodeId) ?? planAggregateNode(lower, params);
      if (plan.supported) {
        mappedNodes += 1;
        converted = {
          id: nodeId,
          type: 'aggregate',
          title: rawNode.name,
          input: aggregateInput,
          ...plan.spec,
        };
      } else {
        fallbackNodes += 1;
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_AGGREGATE_UNSUPPORTED',
          message: `Node "${rawNode.name}" (${plan.reason}) converted to noop placeholder; implement with aggregate or code node in Studio.`,
        });
        converted = { id: nodeId, type: 'noop', title: rawNode.name };
      }
    } else if (lower === 'n8n-nodes-base.removeduplicates') {
      mappedNodes += 1;
      converted = {
        id: nodeId,
        type: 'dedupe',
        title: rawNode.name,
        input: { $expr: resolveDataSourceBase(nodeId) },
        field: 'id',
      };
    } else if (lower === 'n8n-nodes-base.comparedatasets') {
      mappedNodes += 1;
      const parents = incomingFrom.get(nodeId) ?? [];
      const leftBase = resolveSourceExpr(resolveDataSourceId(parents[0]), '') ?? 'trigger';
      const rightBase = parents[1]
        ? (resolveSourceExpr(resolveDataSourceId(parents[1]), '') ?? leftBase)
        : leftBase;
      converted = {
        id: nodeId,
        type: 'compare_datasets',
        title: rawNode.name,
        left: { $expr: leftBase },
        right: { $expr: rightBase },
        keyField: 'id',
      };
    } else if (lower === 'n8n-nodes-base.merge') {
      mappedNodes += 1;
      converted = { id: nodeId, type: 'merge', title: rawNode.name, mode: 'wait_all_reachable' };
    } else if (lower === 'n8n-nodes-base.wait') {
      mappedNodes += 1;
      converted = { id: nodeId, type: 'wait', title: rawNode.name, durationSec: mapWaitSeconds(params) };
    } else if (lower === 'n8n-nodes-base.respondtowebhook') {
      mappedNodes += 1;
      const status = typeof params.responseCode === 'number' && params.responseCode >= 200 && params.responseCode <= 599 ? Math.floor(params.responseCode) : 200;
      converted = {
        id: nodeId,
        type: 'respond_to_webhook',
        title: rawNode.name,
        status,
        body: { $expr: resolveDataSourceBase(nodeId) },
      };
    } else if (lower === 'n8n-nodes-base.stopanderror') {
      mappedNodes += 1;
      const message = typeof params.errorMessage === 'string' && params.errorMessage.trim()
        ? params.errorMessage.trim().slice(0, 240)
        : 'Stopped by flow rule';
      converted = { id: nodeId, type: 'stop_and_error', title: rawNode.name, message };
    } else if (lower === 'n8n-nodes-base.noop') {
      mappedNodes += 1;
      converted = { id: nodeId, type: 'noop', title: rawNode.name };
    } else if (lower === '@n8n/n8n-nodes-langchain.agent') {
      mappedNodes += 1;
      const prompt = typeof params.text === 'string' && params.text.trim()
        ? params.text.trim().slice(0, 1000)
        : 'Analyze the incoming payload and return a structured summary.';
      converted = {
        id: nodeId,
        type: 'agent',
        title: rawNode.name,
        instructions: scanRawSecrets(prompt).length === 0 ? prompt : 'Analyze the incoming payload.',
        allowedTools: ['commerce_get_order'],
        maxSteps: 6,
        timeoutMs: 30_000,
        outputSchema: {
          type: 'object',
          properties: { summary: { type: 'string' } },
          required: ['summary'],
          additionalProperties: false,
        },
      };
      warnings.push({
        nodeName: rawNode.name,
        nodeId,
        code: 'N8N_AGENT_TOOLS_REVIEW',
        message: `LangChain Agent "${rawNode.name}" imported with bounded defaults; configure allowedTools and outputSchema in Studio.`,
      });
    } else {
      fallbackNodes += 1;
      const suggested = SAAS_CONNECT_SUGGESTIONS[lower];
      warnings.push({
        nodeName: rawNode.name,
        nodeId,
        code: 'N8N_UNSUPPORTED_NODE',
        message: suggested
          ? `Node "${rawNode.name}" (${rawNode.type}) converted to noop placeholder. Replace with Connect tool "${suggested}".`
          : `Node "${rawNode.name}" (${rawNode.type}) has no direct mapping and was converted to a noop placeholder.`,
        ...(suggested ? { suggestedConnectTool: suggested } : {}),
      });
      converted = { id: nodeId, type: 'noop', title: rawNode.name };
    }

    convertedNodes.push(converted);
  }

  if (convertedNodes.length === 0) {
    const doneId = toSafeNodeId('done', usedIds);
    convertedNodes.push({ id: doneId, type: 'noop', title: 'Done' });
    edges.push({ from: triggerId, port: 'out', to: doneId });
  }

  const ui: RecordValue = {};
  if (Object.keys(positions).length > 0) ui.positions = positions;
  if (stickyNotes.length > 0) ui.notes = stickyNotes;

  const definition: RecordValue = {
    schema: 'archway.flows.definition.v1',
    slug,
    title,
    tenant: { connectProfileSlug },
    trigger,
    nodes: convertedNodes,
    edges,
    ...(Object.keys(ui).length > 0 ? { ui } : {}),
  };

  const baseValidation = validateFlowDefinition(definition, { strict: true });
  const validation: FlowValidationResult = {
    ok: baseValidation.ok && importErrorFindings.length === 0,
    findings: [...baseValidation.findings, ...importErrorFindings],
  };

  return {
    ok: validation.ok,
    definition,
    report: {
      sourceName,
      totalSourceNodes: rawWorkflow.nodes.length,
      mappedNodes,
      fallbackNodes,
      stickyNotes: stickyNotes.length,
      translatedExpressions,
      strippedCredentials,
      droppedCycles,
      warnings,
      validation,
    },
  };
}
