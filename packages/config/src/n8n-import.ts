import { isValidKernelPath } from './kernel-expr.js';
import { scanRawSecrets } from './secret-scanner.js';
import {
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

function deriveCronFromScheduleParams(params: RecordValue): string {
  const rule = isRecord(params.rule) ? params.rule : null;
  const intervals = rule && Array.isArray(rule.interval) ? rule.interval : [];
  const first = intervals.length > 0 && isRecord(intervals[0]) ? intervals[0] : null;
  if (first) {
    if (typeof first.expression === 'string' && first.expression.trim().length >= 5) {
      return first.expression.trim();
    }
    if (first.field === 'minutes' && typeof first.minutesInterval === 'number' && first.minutesInterval >= 1 && first.minutesInterval <= 59) {
      return `*/${Math.floor(first.minutesInterval)} * * * *`;
    }
    if (first.field === 'hours' && typeof first.hoursInterval === 'number' && first.hoursInterval >= 1 && first.hoursInterval <= 23) {
      return `0 */${Math.floor(first.hoursInterval)} * * *`;
    }
    if (first.field === 'days') {
      const hour = typeof first.triggerAtHour === 'number' && first.triggerAtHour >= 0 && first.triggerAtHour <= 23 ? Math.floor(first.triggerAtHour) : 9;
      return `0 ${hour} * * *`;
    }
  }
  if (typeof params.cronExpression === 'string' && params.cronExpression.trim().length >= 5) {
    return params.cronExpression.trim();
  }
  return '0 * * * *';
}

function mapWaitSeconds(params: RecordValue): number {
  const rawAmount = typeof params.amount === 'number' && Number.isFinite(params.amount) && params.amount > 0 ? params.amount : 60;
  const unit = typeof params.unit === 'string' ? params.unit.toLowerCase() : 'seconds';
  const mult = unit === 'days' ? 86_400 : unit === 'hours' ? 3_600 : unit === 'minutes' ? 60 : 1;
  return Math.max(1, Math.min(31_536_000, Math.round(rawAmount * mult)));
}

function isSensitiveKey(key: string): boolean {
  return /(secret|token|password|passwd|api[_-]?key|authorization|bearer|private[_-]?key|credential|cookie)/i.test(key);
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

    if (entry.disabled === true) {
      warnings.push({
        nodeName: entry.name,
        code: 'N8N_DISABLED_NODE',
        message: `Disabled n8n node "${entry.name}" was imported as active; review before publishing.`,
      });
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
  const triggerIndex = rawNodes.findIndex(node => isTriggerNodeType(node.type));
  const triggerRaw = triggerIndex >= 0 ? rawNodes[triggerIndex]! : null;
  const triggerId = triggerRaw ? toSafeNodeId(triggerRaw.name, usedIds) : toSafeNodeId('trigger', usedIds);

  const nameToId = new Map<string, string>();
  if (triggerRaw) nameToId.set(triggerRaw.name, triggerId);
  const actionRawNodes = rawNodes.filter((_, idx) => idx !== triggerIndex);
  const switchCasePortsById = new Map<string, string[]>();
  const nodeTypeById = new Map<string, string>();

  for (const node of actionRawNodes) {
    const id = toSafeNodeId(node.name, usedIds);
    nameToId.set(node.name, id);
    const mappedType = classifyActionNodeType(node.type);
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
    warnings.push({
      nodeId: triggerId,
      code: 'N8N_SYNTHETIC_MANUAL_TRIGGER',
      message: 'No trigger node found in n8n workflow; added a manual trigger.',
    });
  } else {
    const tLower = triggerRaw.type.toLowerCase();
    const provider = SAAS_TRIGGER_PROVIDER_MAP[tLower];
    if (provider) {
      trigger = { id: triggerId, type: 'webhook', provider };
    } else if (tLower === 'n8n-nodes-base.webhook') {
      trigger = { id: triggerId, type: 'webhook' };
    } else if (tLower === 'n8n-nodes-base.scheduletrigger' || tLower === 'n8n-nodes-base.cron') {
      trigger = { id: triggerId, type: 'schedule', cron: deriveCronFromScheduleParams(triggerRaw.parameters), timezone: 'UTC' };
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
  const allActionIds = actionRawNodes.map(n => nameToId.get(n.name)!);
  for (const id of allActionIds) {
    if (!visited.has(id)) {
      dfsBuildDag(id);
    }
  }

  const reachableFromTrigger = new Set<string>();
  const bfsQueue = [triggerId];
  reachableFromTrigger.add(triggerId);
  const dagOut = new Map<string, string[]>();
  for (const edge of edges) {
    const list = dagOut.get(edge.from) ?? [];
    list.push(edge.to);
    dagOut.set(edge.from, list);
  }
  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift()!;
    for (const next of dagOut.get(cur) ?? []) {
      if (!reachableFromTrigger.has(next)) {
        reachableFromTrigger.add(next);
        bfsQueue.push(next);
      }
    }
  }

  const inDegree = new Map<string, number>(allActionIds.map(id => [id, 0]));
  for (const edge of edges) {
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }
  for (const id of allActionIds) {
    if (!reachableFromTrigger.has(id) && (inDegree.get(id) ?? 0) === 0) {
      const key = `${triggerId}:out:${id}`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push({ from: triggerId, port: 'out', to: id });
        const list = dagOut.get(triggerId) ?? [];
        list.push(id);
        dagOut.set(triggerId, list);
        warnings.push({
          nodeId: id,
          code: 'N8N_ORPHAN_CONNECTED',
          message: `Unreachable node "${id}" had no path from the trigger and was connected to "${triggerId}".`,
        });
      }
      const q = [id];
      reachableFromTrigger.add(id);
      while (q.length > 0) {
        const cur = q.shift()!;
        for (const next of dagOut.get(cur) ?? []) {
          if (!reachableFromTrigger.has(next)) {
            reachableFromTrigger.add(next);
            q.push(next);
          }
        }
      }
    }
  }

  const incomingFrom = new Map<string, string[]>();
  for (const edge of edges) {
    const list = incomingFrom.get(edge.to) ?? [];
    if (!list.includes(edge.from)) list.push(edge.from);
    incomingFrom.set(edge.to, list);
  }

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
      if (
        rawSegments === 'fields' ||
        rawSegments.startsWith('fields.') ||
        rawSegments === 'submissionId' ||
        rawSegments === 'submittedAt' ||
        rawSegments === 'metadata' ||
        rawSegments.startsWith('metadata.') ||
        rawSegments === 'actor' ||
        rawSegments.startsWith('actor.')
      ) {
        const full = `trigger.${rawSegments}`;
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
      if (
        combined === 'payload' ||
        combined.startsWith('payload.') ||
        combined === 'provider' ||
        combined === 'eventType' ||
        combined === 'deliveryId' ||
        combined === 'verified' ||
        combined === 'receivedAt'
      ) {
        const full = `trigger.${combined}`;
        return isValidKernelPath(full) ? full : null;
      }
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
      message: `Expression "${value.slice(0, 80)}" could not be automatically translated; review manually.`,
    });
    return value.replace(/^=+/, '');
  };

  const translateBranchCondition = (cond: RecordValue, nodeName: string, nodeId: string): RecordValue => {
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

    const dynamicRight = isN8nExpressionString(rightVal);
    const isStaticPrimitive = (v: unknown): v is string | number | boolean | null =>
      !dynamicRight &&
      (typeof v === 'string' ||
        (typeof v === 'number' && Number.isFinite(v)) ||
        typeof v === 'boolean' ||
        v === null);

    if ((opName === 'equals' || opName === 'equal') && isStaticPrimitive(rightVal)) {
      return { op: 'eq', path: leftPath, value: rightVal };
    }
    if ((opName === 'notEquals' || opName === 'notEqual') && isStaticPrimitive(rightVal)) {
      return { op: 'neq', path: leftPath, value: rightVal };
    }
    if (opName === 'contains' && !dynamicRight && typeof rightVal === 'string') {
      return { op: 'contains', path: leftPath, value: rightVal };
    }
    if (opName === 'notContains' && !dynamicRight && typeof rightVal === 'string') {
      return { op: 'not', child: { op: 'contains', path: leftPath, value: rightVal } };
    }
    if (opName === 'startsWith' && !dynamicRight && typeof rightVal === 'string') {
      return { op: 'starts_with', path: leftPath, value: rightVal };
    }
    if (opName === 'notStartsWith' && !dynamicRight && typeof rightVal === 'string') {
      return { op: 'not', child: { op: 'starts_with', path: leftPath, value: rightVal } };
    }
    if (opName === 'endsWith' && !dynamicRight && typeof rightVal === 'string') {
      return { op: 'ends_with', path: leftPath, value: rightVal };
    }
    if (opName === 'notEndsWith' && !dynamicRight && typeof rightVal === 'string') {
      return { op: 'not', child: { op: 'ends_with', path: leftPath, value: rightVal } };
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

  for (const rawNode of actionRawNodes) {
    const nodeId = nameToId.get(rawNode.name)!;
    if (rawNode.position) {
      positions[nodeId] = { x: rawNode.position[0], y: rawNode.position[1] };
    }
    const lower = rawNode.type.toLowerCase();
    const params = rawNode.parameters;
    let converted: RecordValue;

    if (lower === 'n8n-nodes-base.if') {
      mappedNodes += 1;
      const condObj = isRecord(params.conditions) ? params.conditions : null;
      const condList: RecordValue[] = [];
      if (condObj && Array.isArray(condObj.conditions)) {
        for (const item of condObj.conditions) {
          if (isRecord(item)) condList.push(item);
        }
      } else if (condObj) {
        for (const legacyBucket of ['string', 'number', 'boolean']) {
          const entries = condObj[legacyBucket];
          if (!Array.isArray(entries)) continue;
          for (const item of entries) {
            if (!isRecord(item)) continue;
            condList.push({
              leftValue: item.value1,
              rightValue: item.value2,
              operation: item.operation ?? 'equals',
            });
          }
        }
      }
      const combinator = condObj?.combinator === 'or' || params.combineOperation === 'any' ? 'or' : 'and';
      const translatedConds = condList.map(c => translateBranchCondition(c, rawNode.name, nodeId));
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
      const rawUrl = typeof params.url === 'string' ? translateExpressionValue(params.url, nodeId) : 'https://api.example.com';
      let url: string | RecordValue =
        isRecord(rawUrl) && typeof rawUrl.$expr === 'string'
          ? rawUrl
          : typeof rawUrl === 'string' && isSafeHttpUrl(rawUrl) && scanRawSecrets(rawUrl).length === 0
            ? rawUrl
            : 'https://api.example.com';
      if (url === 'https://api.example.com' && typeof params.url === 'string' && params.url !== url) {
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_HTTP_URL_REVIEW',
          message: `HTTP request "${rawNode.name}" URL could not be imported verbatim; review URL and authentication.`,
        });
      }

      const headersOut: RecordValue = {};
      if (params.sendHeaders === true && isRecord(params.headerParameters) && Array.isArray(params.headerParameters.parameters)) {
        for (const entry of params.headerParameters.parameters) {
          if (!isRecord(entry) || typeof entry.name !== 'string') continue;
          const hName = entry.name.trim();
          if (!hName || FORBIDDEN_KEYS.has(hName)) continue;
          if (!isReadOnly && hName.toLowerCase() === 'idempotency-key') {
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_HTTP_IDEMPOTENCY_HEADER_NORMALIZED',
              message: `Removed explicit Idempotency-Key header on "${rawNode.name}" in favor of node.idempotencyKey.`,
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

      if (params.sendQuery === true && isRecord(params.queryParameters) && Array.isArray(params.queryParameters.parameters)) {
        const staticQueryEntries: Array<[string, string]> = [];
        let hasDynamicOrUnsupportedQuery = false;
        for (const entry of params.queryParameters.parameters) {
          if (!isRecord(entry) || typeof entry.name !== 'string') continue;
          const qName = entry.name.trim();
          if (!qName || FORBIDDEN_KEYS.has(qName)) continue;
          const qVal = translateExpressionValue(entry.value, nodeId);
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
        if (hasDynamicOrUnsupportedQuery || (staticQueryEntries.length > 0 && typeof url !== 'string')) {
          pushImportError(
            'N8N_HTTP_QUERY_UNSUPPORTED',
            `$.nodes.${nodeId}.url`,
            `HTTP request "${rawNode.name}" uses dynamic query parameters or a dynamic URL with query parameters; inline query parameters into the URL expression.`,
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
              if (scanRawSecrets(parsedBody).length > 0) {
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
              idempotencyKey: {
                $expr: `concat('${slug}:${nodeId}:', coalesce(trigger.deliveryId, trigger.event_id, trigger.submissionId, trigger.messageId, trigger.executionId, trigger.id))`,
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
      let builtAggregate: RecordValue | null = null;
      let unsupportedReason: string | null = null;

      if (lower === 'n8n-nodes-base.aggregate') {
        const mode = typeof params.aggregate === 'string' ? params.aggregate : 'aggregateAllItemData';
        if (mode === 'aggregateAllItemData') {
          builtAggregate = { id: nodeId, type: 'aggregate', title: rawNode.name, input: aggregateInput, op: 'collect' };
        } else if (mode === 'aggregateIndividualFields') {
          const list = isRecord(params.fieldsToAggregate) && Array.isArray(params.fieldsToAggregate.fieldToAggregate)
            ? params.fieldsToAggregate.fieldToAggregate.filter(isRecord)
            : [];
          if (list.length === 1 && typeof list[0]!.fieldToAggregate === 'string') {
            const safeField = toSafePathSegments(list[0]!.fieldToAggregate);
            if (safeField) {
              builtAggregate = { id: nodeId, type: 'aggregate', title: rawNode.name, input: aggregateInput, op: 'collect', field: safeField };
            } else {
              unsupportedReason = `field "${list[0]!.fieldToAggregate}" is not a valid dot path`;
            }
          } else {
            unsupportedReason = 'aggregateIndividualFields with multiple or missing fields';
          }
        } else {
          unsupportedReason = `aggregate mode "${mode}"`;
        }
      } else {
        const opMap: Readonly<Record<string, string>> = {
          count: 'count',
          sum: 'sum',
          min: 'min',
          max: 'max',
          append: 'collect',
        };
        const rawVals = isRecord(params.fieldsToSummarize) && Array.isArray(params.fieldsToSummarize.values)
          ? params.fieldsToSummarize.values.filter(isRecord)
          : [];
        const splitRaw = typeof params.fieldsToSplitBy === 'string' ? params.fieldsToSplitBy.trim() : '';
        const splitFields = splitRaw ? splitRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
        if (rawVals.length === 0) {
          unsupportedReason = 'summarize node has no aggregations configured';
        } else if (splitFields.length > 1) {
          unsupportedReason = 'multi-field fieldsToSplitBy grouping';
        } else {
          const translatedSpecs: Array<{ key: string; spec: RecordValue }> = [];
          for (let idx = 0; idx < rawVals.length; idx++) {
            const item = rawVals[idx]!;
            const rawOp = typeof item.aggregation === 'string' ? item.aggregation : '';
            const mappedOp = opMap[rawOp];
            if (!mappedOp) {
              unsupportedReason = `summarize aggregation "${rawOp || 'unknown'}"`;
              break;
            }
            const rawField = typeof item.field === 'string' && item.field.trim() ? item.field.trim() : '';
            const safeField = rawField ? toSafePathSegments(rawField) : '';
            if (rawField && !safeField) {
              unsupportedReason = `field "${rawField}" is not a valid dot path`;
              break;
            }
            const aggKey = safeField ? `${mappedOp}_${safeField.replace(/\./g, '_')}` : `${mappedOp}_${idx}`;
            translatedSpecs.push({
              key: aggKey,
              spec: { op: mappedOp, ...(safeField ? { field: safeField } : {}) },
            });
          }
          if (!unsupportedReason) {
            if (splitFields.length === 1) {
              const safeSplit = toSafePathSegments(splitFields[0]!);
              if (!safeSplit) {
                unsupportedReason = `split field "${splitFields[0]}" is not a valid dot path`;
              } else {
                const aggregations: RecordValue = {};
                for (const entry of translatedSpecs) aggregations[entry.key] = entry.spec;
                builtAggregate = {
                  id: nodeId,
                  type: 'aggregate',
                  title: rawNode.name,
                  input: aggregateInput,
                  op: 'group_by',
                  field: safeSplit,
                  aggregations,
                };
              }
            } else if (translatedSpecs.length === 1) {
              builtAggregate = {
                id: nodeId,
                type: 'aggregate',
                title: rawNode.name,
                input: aggregateInput,
                ...translatedSpecs[0]!.spec,
              };
            } else {
              unsupportedReason = 'multiple summarize aggregations without fieldsToSplitBy';
            }
          }
        }
      }

      if (builtAggregate) {
        mappedNodes += 1;
        converted = builtAggregate;
      } else {
        fallbackNodes += 1;
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_AGGREGATE_UNSUPPORTED',
          message: `Node "${rawNode.name}" (${unsupportedReason ?? 'unsupported aggregate operation'}) converted to noop placeholder; implement with aggregate or code node in Studio.`,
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
