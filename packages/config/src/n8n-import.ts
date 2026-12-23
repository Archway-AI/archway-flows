import { scanRawSecrets } from './secret-scanner.js';
import { validateFlowDefinition, type FlowValidationResult } from './validator.js';
import type { WebhookProviderId } from './webhook-providers.js';

type RecordValue = Record<string, unknown>;

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_N8N_NODES = 200;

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
  readonly ok: true;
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

function toSafePathSegments(rawPath: string): string | null {
  const cleaned = rawPath
    .replace(/\[['"]([^'"]+)['"]\]/g, '.$1')
    .replace(/\[(\d+)\]/g, '.$1')
    .replace(/^\.+|\.+$/g, '');
  if (!cleaned) return '';
  const parts = cleaned.split('.').filter(Boolean);
  if (parts.length > 16) return null;
  for (const part of parts) {
    if (FORBIDDEN_KEYS.has(part) || !/^[A-Za-z0-9_-]{1,64}$/.test(part)) return null;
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
  return /(secret|token|password|passwd|api[_-]?key|authorization|bearer|private[_-]?key|credential)/i.test(key);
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
  for (const node of actionRawNodes) {
    nameToId.set(node.name, toSafeNodeId(node.name, usedIds));
  }

  const incomingFrom = new Map<string, string[]>();
  const rawConnections = isRecord(rawWorkflow.connections) ? rawWorkflow.connections : {};
  for (const [fromName, connSpec] of Object.entries(rawConnections)) {
    const fromId = nameToId.get(fromName);
    if (!fromId || !isRecord(connSpec) || !Array.isArray(connSpec.main)) continue;
    for (const branchOutputs of connSpec.main) {
      if (!Array.isArray(branchOutputs)) continue;
      for (const target of branchOutputs) {
        if (!isRecord(target) || typeof target.node !== 'string') continue;
        const toId = nameToId.get(target.node);
        if (!toId) continue;
        const list = incomingFrom.get(toId) ?? [];
        if (!list.includes(fromId)) list.push(fromId);
        incomingFrom.set(toId, list);
      }
    }
  }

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

    const resolveUpstreamBase = (): string => {
      const parents = incomingFrom.get(currentNodeId) ?? [];
      const firstParent = parents[0];
      if (!firstParent || firstParent === triggerId) return 'trigger';
      return `steps.${firstParent}.output`;
    };

    const jsonMatch = /^\$json(?:\.([A-Za-z0-9_.\[\]'"]+))?$/.exec(exprBody);
    if (jsonMatch) {
      const segs = jsonMatch[1] ? toSafePathSegments(jsonMatch[1]) : '';
      if (segs !== null) {
        translatedExpressions += 1;
        const base = resolveUpstreamBase();
        return { $expr: segs ? `${base}.${segs}` : base };
      }
    }

    const namedNodeMatch =
      /^\$\(\s*['"]([^'"]+)['"]\s*\)\.(?:item|first\(\))\.json(?:\.([A-Za-z0-9_.\[\]'"]+))?$/.exec(exprBody) ??
      /^\$node\[['"]([^'"]+)['"]\]\.json(?:\.([A-Za-z0-9_.\[\]'"]+))?$/.exec(exprBody);
    if (namedNodeMatch) {
      const targetName = namedNodeMatch[1]!;
      const targetId = nameToId.get(targetName);
      const segs = namedNodeMatch[2] ? toSafePathSegments(namedNodeMatch[2]) : '';
      if (targetId && segs !== null) {
        translatedExpressions += 1;
        const base = targetId === triggerId ? 'trigger' : `steps.${targetId}.output`;
        return { $expr: segs ? `${base}.${segs}` : base };
      }
    }

    warnings.push({
      nodeId: currentNodeId,
      code: 'N8N_UNTRANSLATED_EXPRESSION',
      message: `Expression "${value.slice(0, 80)}" could not be automatically translated; review manually.`,
    });
    return value.replace(/^=+/, '');
  };

  const positions: Record<string, { x: number; y: number }> = {};
  if (triggerRaw?.position) {
    positions[triggerId] = { x: triggerRaw.position[0], y: triggerRaw.position[1] };
  }

  let trigger: RecordValue;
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
      const fields = rawFields
        .filter(isRecord)
        .slice(0, 20)
        .map((field, idx) => {
          const label = typeof field.fieldLabel === 'string' && field.fieldLabel.trim() ? field.fieldLabel.trim().slice(0, 80) : `Field ${idx + 1}`;
          const safeName = toSafeNodeId(label, new Set());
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

  let mappedNodes = triggerRaw ? 1 : 0;
  let fallbackNodes = 0;
  const convertedNodes: RecordValue[] = [];
  const nodeTypeById = new Map<string, string>([[triggerId, String(trigger.type)]]);
  const switchCasePortsById = new Map<string, string[]>();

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
      const condList = condObj && Array.isArray(condObj.conditions) ? condObj.conditions : [];
      const firstCond = condList.length > 0 && isRecord(condList[0]) ? condList[0] : null;
      const leftExpr = firstCond ? translateExpressionValue(firstCond.leftValue, nodeId) : undefined;
      const rightVal = firstCond ? firstCond.rightValue : undefined;
      const leftPath =
        isRecord(leftExpr) && typeof leftExpr.$expr === 'string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,120}$/.test(leftExpr.$expr)
          ? leftExpr.$expr
          : 'trigger';
      const opSpec = firstCond && isRecord(firstCond.operator) ? firstCond.operator : null;
      const opName = typeof opSpec?.operation === 'string' ? opSpec.operation : 'exists';
      let filter: RecordValue;
      if (opName === 'equals' && rightVal !== undefined && !isRecord(rightVal)) {
        filter = { op: 'eq', path: leftPath, value: rightVal };
      } else if (opName === 'notEquals' && rightVal !== undefined && !isRecord(rightVal)) {
        filter = { op: 'neq', path: leftPath, value: rightVal };
      } else if (opName === 'contains' && typeof rightVal === 'string') {
        filter = { op: 'contains', path: leftPath, value: rightVal };
      } else if (opName === 'gt' && typeof rightVal === 'number') {
        filter = { op: 'gt', path: leftPath, value: rightVal };
      } else if (opName === 'lt' && typeof rightVal === 'number') {
        filter = { op: 'lt', path: leftPath, value: rightVal };
      } else {
        filter = { op: 'exists', path: leftPath, value: true };
        if (condList.length > 0) {
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_BRANCH_CONDITION_SIMPLIFIED',
            message: `Branch "${rawNode.name}" condition simplified to exists(${leftPath}); refine filter in Studio.`,
          });
        }
      }
      converted = { id: nodeId, type: 'branch', title: rawNode.name, condition: filter };
    } else if (lower === 'n8n-nodes-base.switch') {
      mappedNodes += 1;
      const rules = isRecord(params.rules) && Array.isArray(params.rules.values) ? params.rules.values : [];
      const caseCount = Math.max(2, Math.min(8, rules.length || 2));
      const ports: string[] = [];
      const cases: RecordValue[] = [];
      for (let c = 0; c < caseCount; c++) {
        const port = `case_${c}`;
        ports.push(port);
        cases.push({ port, condition: { op: 'exists', path: 'trigger', value: true } });
      }
      switchCasePortsById.set(nodeId, ports);
      warnings.push({
        nodeName: rawNode.name,
        nodeId,
        code: 'N8N_SWITCH_CONDITIONS_REVIEW',
        message: `Switch "${rawNode.name}" created ${caseCount} placeholder cases; configure case conditions in Studio.`,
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
        if (!safeKey || isSensitiveKey(safeKey)) continue;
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
      const parents = incomingFrom.get(nodeId) ?? [];
      const inputExpr = parents[0] && parents[0] !== triggerId ? `steps.${parents[0]}.output` : 'trigger';
      converted = {
        id: nodeId,
        type: 'code',
        title: rawNode.name,
        language: 'javascript',
        code: safeCode,
        input: { $expr: inputExpr },
      };
    } else if (lower === 'n8n-nodes-base.httprequest') {
      mappedNodes += 1;
      const rawMethod = typeof params.method === 'string' ? params.method.toUpperCase() : 'GET';
      const method = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(rawMethod) ? rawMethod : 'GET';
      const rawUrl = typeof params.url === 'string' ? translateExpressionValue(params.url, nodeId) : 'https://api.example.com';
      const url =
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
      const isReadOnly = method === 'GET' || method === 'HEAD';
      converted = {
        id: nodeId,
        type: 'http_request',
        title: rawNode.name,
        method,
        url,
        sideEffects: isReadOnly ? 'none' : 'non_idempotent',
        ...(!isReadOnly
          ? {
              idempotencyKey: {
                $expr: `concat('${slug}:${nodeId}:', coalesce(trigger.deliveryId, trigger.event_id, trigger.executionId, trigger.id))`,
              },
            }
          : {}),
      };
    } else if (lower === 'n8n-nodes-base.splitout' || lower === 'n8n-nodes-base.itemlists') {
      mappedNodes += 1;
      const field = typeof params.fieldToSplitOut === 'string' && toSafePathSegments(params.fieldToSplitOut)
        ? toSafePathSegments(params.fieldToSplitOut)!
        : 'items';
      const parents = incomingFrom.get(nodeId) ?? [];
      const base = parents[0] && parents[0] !== triggerId ? `steps.${parents[0]}.output` : 'trigger';
      converted = {
        id: nodeId,
        type: 'split_out',
        title: rawNode.name,
        input: { $expr: base },
        path: field,
      };
    } else if (lower === 'n8n-nodes-base.sort') {
      mappedNodes += 1;
      const parents = incomingFrom.get(nodeId) ?? [];
      const base = parents[0] && parents[0] !== triggerId ? `steps.${parents[0]}.output` : 'trigger';
      converted = {
        id: nodeId,
        type: 'sort',
        title: rawNode.name,
        input: { $expr: base },
        keys: [{ field: 'id', direction: 'asc' }],
      };
    } else if (lower === 'n8n-nodes-base.limit') {
      mappedNodes += 1;
      const maxItems = typeof params.maxItems === 'number' && params.maxItems >= 1 ? Math.min(1000, Math.floor(params.maxItems)) : 10;
      const parents = incomingFrom.get(nodeId) ?? [];
      const base = parents[0] && parents[0] !== triggerId ? `steps.${parents[0]}.output` : 'trigger';
      converted = {
        id: nodeId,
        type: 'limit',
        title: rawNode.name,
        input: { $expr: base },
        limit: maxItems,
      };
    } else if (lower === 'n8n-nodes-base.aggregate' || lower === 'n8n-nodes-base.summarize') {
      mappedNodes += 1;
      const parents = incomingFrom.get(nodeId) ?? [];
      const base = parents[0] && parents[0] !== triggerId ? `steps.${parents[0]}.output` : 'trigger';
      converted = {
        id: nodeId,
        type: 'aggregate',
        title: rawNode.name,
        input: { $expr: base },
        metrics: [{ op: 'count', as: 'total' }],
      };
    } else if (lower === 'n8n-nodes-base.removeduplicates') {
      mappedNodes += 1;
      const parents = incomingFrom.get(nodeId) ?? [];
      const base = parents[0] && parents[0] !== triggerId ? `steps.${parents[0]}.output` : 'trigger';
      converted = {
        id: nodeId,
        type: 'dedupe',
        title: rawNode.name,
        input: { $expr: base },
        field: 'id',
      };
    } else if (lower === 'n8n-nodes-base.comparedatasets') {
      mappedNodes += 1;
      const parents = incomingFrom.get(nodeId) ?? [];
      const leftBase = parents[0] && parents[0] !== triggerId ? `steps.${parents[0]}.output` : 'trigger';
      const rightBase = parents[1] && parents[1] !== triggerId ? `steps.${parents[1]}.output` : leftBase;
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
      const parents = incomingFrom.get(nodeId) ?? [];
      const bodyExpr = parents[0] && parents[0] !== triggerId ? `steps.${parents[0]}.output` : 'trigger';
      converted = {
        id: nodeId,
        type: 'respond_to_webhook',
        title: rawNode.name,
        status,
        body: { $expr: bodyExpr },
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

    nodeTypeById.set(nodeId, String(converted.type));
    convertedNodes.push(converted);
  }

  if (convertedNodes.length === 0) {
    const doneId = toSafeNodeId('done', usedIds);
    convertedNodes.push({ id: doneId, type: 'noop', title: 'Done' });
    nodeTypeById.set(doneId, 'noop');
  }

  const candidateEdges: Array<{ from: string; port: string; to: string }> = [];
  const edgeKeys = new Set<string>();
  const addEdge = (from: string, port: string, to: string) => {
    if (from === to) return;
    const key = `${from}:${port}:${to}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    candidateEdges.push({ from, port, to });
  };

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
        if (!toId || toId === triggerId) continue;
        addEdge(fromId, port, toId);
      }
    }
  }

  const adj = new Map<string, string[]>();
  const edges: Array<{ from: string; port: string; to: string }> = [];
  let droppedCycles = 0;
  const createsCycle = (from: string, to: string): boolean => {
    const stack = [to];
    const visited = new Set<string>();
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === from) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const next of adj.get(cur) ?? []) stack.push(next);
    }
    return false;
  };
  for (const edge of candidateEdges) {
    if (createsCycle(edge.from, edge.to)) {
      droppedCycles += 1;
      warnings.push({
        nodeId: edge.from,
        code: 'N8N_CYCLE_DROPPED',
        message: `Dropped cyclic edge ${edge.from} -> ${edge.to}; use a for_each node for bounded loops.`,
      });
      continue;
    }
    edges.push(edge);
    const list = adj.get(edge.from) ?? [];
    list.push(edge.to);
    adj.set(edge.from, list);
  }

  const inDegree = new Map<string, number>(convertedNodes.map(n => [String(n.id), 0]));
  for (const edge of edges) {
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }
  const hasTriggerOut = edges.some(e => e.from === triggerId);
  for (const node of convertedNodes) {
    const id = String(node.id);
    if ((inDegree.get(id) ?? 0) === 0 && (!hasTriggerOut || !triggerRaw)) {
      edges.push({ from: triggerId, port: 'out', to: id });
    }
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

  const validation = validateFlowDefinition(definition, { strict: false });

  return {
    ok: true,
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
