import { isValidKernelPath, parseKernelExpr } from './kernel-expr.js';
import { canonicalizeJson } from './canonical-json.js';
import { isValidSecretRef, scanRawSecrets } from './secret-scanner.js';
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
const ARRAY_BODY_NODE_TYPES = new Set(['limit', 'sort', 'dedupe', 'aggregate', 'compare_datasets']);
const ARRAY_OUTPUT_NODE_TYPES = new Set(['http_request', 'split_out', 'sort', 'limit', 'dedupe', 'code']);

export interface N8nImportOptions {
  readonly slug?: string;
  readonly title?: string;
  readonly connectProfileSlug?: string;
  readonly timezone?: string;
  readonly now?: number;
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
  readonly credentialMappings: readonly N8nCredentialMapping[];
}

export interface N8nCredentialMapping {
  readonly id: string;
  readonly n8nNodeId: string;
  readonly n8nNodeName: string;
  readonly n8nNodeType: string;
  readonly credentialType: string;
  readonly credentialName: string;
  readonly suggestedConnectProfile: string;
  readonly suggestedCredentialRef: string;
  readonly targetFlowNodeId: string;
  readonly required: boolean;
  readonly resolved: boolean;
}

export type N8nCredentialOverride = Pick<N8nCredentialMapping, 'id' | 'suggestedCredentialRef' | 'targetFlowNodeId' | 'resolved'> & {
  readonly connectProfile: string;
  readonly credentialKey?: string;
};

interface RawN8nNode {
  id: string;
  name: string;
  type: string;
  parameters: RecordValue;
  position?: [number, number];
  credentials?: RecordValue;
  disabled?: boolean;
  typeVersion: number;
  nameRedacted: boolean;
  idRedacted: boolean;
}

interface AiSubNodes {
  tools: RawN8nNode[];
  parsers: RawN8nNode[];
  models: RawN8nNode[];
}

interface WaitPlan {
  readonly kind: 'wait' | 'hold_until';
  readonly resume: string;
}

interface SwitchPlan {
  readonly ports: string[];
  readonly fallbackExtra: boolean;
  readonly rules: RecordValue[];
  readonly structured: boolean;
  readonly malformed: boolean;
}

const MAX_SWITCH_RULES = 32;
const MAX_AGENT_SCHEMA_PROPERTIES = 32;
const MAX_LOOP_ITEMS = 10_000;
const MAX_LOOP_BATCHES = 2_500;
const MAX_LOOP_BODY_BYTES = 512 * 1024;
const MAX_AGENT_INSTRUCTIONS_CHARS = 32_000;
const MAX_AGENT_PATTERN_BYTES = 256;
const HTTP_IDEMPOTENCY_WINDOW_SECONDS = 360 * 86_400;
const SHA256_HELPER_LINES = [
  '  const canon = value => {',
  '    if (Array.isArray(value)) return \'[\' + value.map(canon).join(\',\') + \']\';',
  '    if (value !== null && typeof value === \'object\') return \'{\' + Object.keys(value).sort().map(key => JSON.stringify(key) + \':\' + canon(value[key])).join(\',\') + \'}\';',
  '    const text = JSON.stringify(value);',
  '    return text === undefined ? \'null\' : text;',
  '  };',
  '  const k = new Uint32Array([',
  '    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,',
  '    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,',
  '    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,',
  '    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,',
  '    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,',
  '    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,',
  '    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,',
  '    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,',
  '  ]);',
  '  const hash = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);',
  '  const w = new Uint32Array(64);',
  '  const block = new Uint8Array(64);',
  '  let fill = 0;',
  '  const rotr = (x, n) => (x >>> n) | (x << (32 - n));',
  '  const compress = () => {',
  '    for (let i = 0; i < 16; i++) w[i] = (block[4 * i] << 24) | (block[4 * i + 1] << 16) | (block[4 * i + 2] << 8) | block[4 * i + 3];',
  '    for (let i = 16; i < 64; i++) {',
  '      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);',
  '      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);',
  '      w[i] = w[i - 16] + s0 + w[i - 7] + s1;',
  '    }',
  '    let a = hash[0], b = hash[1], c = hash[2], d = hash[3], e = hash[4], f = hash[5], g = hash[6], h = hash[7];',
  '    for (let i = 0; i < 64; i++) {',
  '      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i]) >>> 0;',
  '      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;',
  '      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;',
  '    }',
  '    hash[0] += a; hash[1] += b; hash[2] += c; hash[3] += d; hash[4] += e; hash[5] += f; hash[6] += g; hash[7] += h;',
  '  };',
  '  const push = byte => {',
  '    block[fill++] = byte;',
  '    if (fill === 64) {',
  '      compress();',
  '      fill = 0;',
  '    }',
  '  };',
  '  const digestOf = text => {',
  '    let total = 0;',
  '    for (let i = 0; i < text.length; i++) {',
  '      let cp = text.charCodeAt(i);',
  '      if (cp >= 0xd800 && cp < 0xdc00 && i + 1 < text.length) {',
  '        const lo = text.charCodeAt(i + 1);',
  '        if (lo >= 0xdc00 && lo < 0xe000) {',
  '          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);',
  '          i++;',
  '        }',
  '      }',
  '      if (cp < 0x80) { push(cp); total += 1; }',
  '      else if (cp < 0x800) { push(0xc0 | (cp >> 6)); push(0x80 | (cp & 63)); total += 2; }',
  '      else if (cp < 0x10000) { push(0xe0 | (cp >> 12)); push(0x80 | ((cp >> 6) & 63)); push(0x80 | (cp & 63)); total += 3; }',
  '      else { push(0xf0 | (cp >> 18)); push(0x80 | ((cp >> 12) & 63)); push(0x80 | ((cp >> 6) & 63)); push(0x80 | (cp & 63)); total += 4; }',
  '    }',
  '    const bitLength = total * 8;',
  '    push(0x80);',
  '    while (fill !== 56) push(0);',
  '    for (const word of [Math.floor(bitLength / 0x100000000), bitLength >>> 0]) {',
  '      push((word >>> 24) & 255); push((word >>> 16) & 255); push((word >>> 8) & 255); push(word & 255);',
  '    }',
  '    return Array.from(hash, value => value.toString(16).padStart(8, \'0\')).join(\'\').slice(0, 32);',
  '  };',
];
const PAYLOAD_DIGEST_CODE = [
  'export default function run(input) {',
  '  const names = [\'deliveryId\', \'delivery_id\', \'event_id\', \'eventId\', \'stripe_event_id\', \'submissionId\', \'messageId\', \'message_id\', \'executionId\', \'request_id\', \'requestId\'];',
  '  const headerNames = [\'x-shopify-webhook-id\', \'x-github-delivery\', \'svix-id\', \'webhook-id\'];',
  '  const isObject = value => value !== null && typeof value === \'object\';',
  '  const nested = isObject(input) && isObject(input.payload) ? input.payload : null;',
  '  const headers = isObject(input) && isObject(input.headers) ? input.headers : null;',
  '  const direct = names.map(name => (isObject(input) ? input[name] : undefined));',
  '  const fromHeaders = headerNames.map(name => {',
  '    if (headers === null) return undefined;',
  '    const key = Object.keys(headers).find(candidate => candidate.toLowerCase() === name);',
  '    return key === undefined ? undefined : headers[key];',
  '  });',
  '  const sources = direct.concat(fromHeaders, [nested === null ? undefined : nested.MessageID]);',
  '  for (const raw of sources) {',
  '    const text = typeof raw === \'string\' ? raw.trim() : typeof raw === \'number\' && Number.isFinite(raw) ? String(raw) : \'\';',
  '    if (text.length > 0 && text.length <= 128) return { digest: text };',
  '  }',
  ...SHA256_HELPER_LINES,
  '  const stable = isObject(input) && !Array.isArray(input) ? (Object.prototype.hasOwnProperty.call(input, \'payload\') ? input.payload : Object.fromEntries(Object.keys(input).filter(key => key !== \'receivedAt\' && key !== \'headers\').map(key => [key, input[key]]))) : input;',
  '  return { digest: digestOf(canon(stable)) };',
  '}',
].join('\n');
const HOLD_CORRELATION_KEY_CODE = [
  'export default function run(input) {',
  ...SHA256_HELPER_LINES,
  '  const names = [\'deliveryId\', \'event_id\', \'submissionId\', \'messageId\', \'executionId\', \'id\', \'receivedAt\'];',
  '  for (const name of names) {',
  '    const raw = input === null || typeof input !== \'object\' ? undefined : input[name];',
  '    const text = typeof raw === \'string\' ? raw.trim() : typeof raw === \'number\' && Number.isFinite(raw) ? String(raw) : \'\';',
  '    if (text.length > 0 && text.length <= 128) return { key: text };',
  '  }',
  '  return { key: digestOf(canon(input)) };',
  '}',
].join('\n');
const DIGEST_CODE_LIMITS = { maxInputBytes: 1_048_576, maxOutputBytes: 1_048_576, maxFuel: 5_000_000, maxMemoryBytes: 16_777_216, timeoutMs: 5_000 };
const HTTP_WRITE_IDENTITY_FIELDS =
  'trigger.deliveryId, trigger.event_id, trigger.eventId, trigger.submissionId, trigger.messageId, trigger.message_id, trigger.executionId, trigger.request_id, trigger.requestId, trigger.payload.MessageID, trigger.receivedAt';

function own<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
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
    case 'n8n-nodes-base.splitinbatches':
      return 'for_each';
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
    const mappedOp = own(opMap, rawOp);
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

const MAX_WAIT_SECONDS = 31_536_000;

const WAIT_UNIT_SECONDS: Readonly<Record<string, number>> = {
  second: 1,
  seconds: 1,
  minute: 60,
  minutes: 60,
  hour: 3_600,
  hours: 3_600,
  day: 86_400,
  days: 86_400,
  week: 604_800,
  weeks: 604_800,
};

function mapWaitSeconds(params: RecordValue): number {
  const rawAmount = typeof params.amount === 'number' && Number.isFinite(params.amount) && params.amount >= 0 ? params.amount : 60;
  const unit = typeof params.unit === 'string' ? params.unit.toLowerCase() : 'seconds';
  const mult = own(WAIT_UNIT_SECONDS, unit) ?? 1;
  return Math.max(1, Math.round(rawAmount * mult));
}

function planWait(params: RecordValue): WaitPlan {
  const resume = typeof params.resume === 'string' ? params.resume : 'timeInterval';
  if (resume === 'webhook' || resume === 'form') return { kind: 'hold_until', resume };
  if (resume === 'specificTime') return { kind: 'wait', resume };
  return { kind: 'wait', resume: 'timeInterval' };
}

const KNOWN_WAIT_RESUME_MODES: ReadonlySet<string> = new Set(['timeInterval', 'specificTime', 'webhook', 'form']);

function waitParamsProblem(params: RecordValue): string | null {
  if (params.resume !== undefined && (typeof params.resume !== 'string' || !KNOWN_WAIT_RESUME_MODES.has(params.resume))) {
    return `resume mode ${JSON.stringify(params.resume)} is unknown or dynamic`;
  }
  if (params.resume !== undefined && params.resume !== 'timeInterval') return null;
  if (params.amount !== undefined && (typeof params.amount !== 'number' || !Number.isFinite(params.amount) || params.amount < 0)) {
    return 'amount is dynamic, non-numeric, non-finite or negative';
  }
  if (params.unit !== undefined && (typeof params.unit !== 'string' || !Object.hasOwn(WAIT_UNIT_SECONDS, params.unit.toLowerCase()))) {
    return 'unit is dynamic or not a recognized static unit';
  }
  return null;
}

const MAX_HOLD_TIMEOUT_SEC = 604_800;

function limitedWaitSource(params: RecordValue): { readonly limited: boolean; readonly source: RecordValue } {
  const options = isRecord(params.options) ? params.options : {};
  const limited = params.limitWaitTime === true || options.limitWaitTime === true;
  const source = params.limitWaitTime === true || params.resumeAmount !== undefined || params.limitType !== undefined ? params : options;
  return { limited, source };
}

function unsupportedHoldTimeoutReason(params: RecordValue): string | null {
  const { limited, source } = limitedWaitSource(params);
  if (!limited) return null;
  if (source.limitType !== undefined && source.limitType !== 'afterTimeInterval') {
    return `limitType ${JSON.stringify(source.limitType)} is an absolute or unsupported timeout mode`;
  }
  if (source.maxDateAndTime !== undefined && source.limitType === undefined) return 'an absolute maxDateAndTime timeout is not supported';
  const amount = source.resumeAmount;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    return 'resumeAmount is dynamic, missing, non-finite or non-positive';
  }
  if (source.resumeUnit !== undefined && (typeof source.resumeUnit !== 'string' || !Object.hasOwn(WAIT_UNIT_SECONDS, source.resumeUnit.toLowerCase()))) {
    return 'resumeUnit is dynamic or not a recognized static unit';
  }
  return null;
}

function requestedHoldTimeoutSec(params: RecordValue): number {
  const { limited, source } = limitedWaitSource(params);
  if (!limited) return MAX_HOLD_TIMEOUT_SEC;
  const amount = typeof source.resumeAmount === 'number' && Number.isFinite(source.resumeAmount) ? source.resumeAmount : 0;
  const unit = typeof source.resumeUnit === 'string' ? source.resumeUnit.toLowerCase() : 'hours';
  const mult = own(WAIT_UNIT_SECONDS, unit) ?? 3_600;
  if (amount <= 0) return MAX_HOLD_TIMEOUT_SEC;
  return Math.max(1, Math.round(amount * mult));
}

function deriveHoldTimeoutSec(params: RecordValue): number {
  return Math.min(MAX_HOLD_TIMEOUT_SEC, requestedHoldTimeoutSec(params));
}

const NAIVE_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/;
const OFFSET_DATETIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

export function isValidIanaTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value.trim() });
    return true;
  } catch {
    return false;
  }
}

function zonedParts(instantMs: number, timeZone: string): readonly [number, number, number, number, number, number] {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instantMs));
  const get = (type: string): number => Number(parts.find(part => part.type === type)?.value ?? '0');
  return [get('year'), get('month'), get('day'), get('hour') % 24, get('minute'), get('second')];
}

function zoneOffsetMs(instantMs: number, timeZone: string): number {
  const [y, mo, d, h, mi, sec] = zonedParts(instantMs, timeZone);
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, sec);
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export type ZonedDatetimeResult =
  | { readonly ok: true; readonly iso: string }
  | { readonly ok: false; readonly reason: 'invalid' | 'timezone_required' };

export function resolveWaitDatetime(raw: string, timeZone: string | null): ZonedDatetimeResult {
  const text = raw.trim();
  if (OFFSET_DATETIME_RE.test(text)) {
    const offsetMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(text);
    if (!offsetMatch) return { ok: false, reason: 'invalid' };
    const [, oy, omo, od, oh, omi, osec = '00'] = offsetMatch;
    if (!validCalendarParts(Number(oy), Number(omo), Number(od), Number(oh), Number(omi), Number(osec))) return { ok: false, reason: 'invalid' };
    const direct = new Date(text.replace(' ', 'T'));
    return Number.isNaN(direct.getTime()) ? { ok: false, reason: 'invalid' } : { ok: true, iso: direct.toISOString() };
  }
  const match = NAIVE_DATETIME_RE.exec(text);
  if (!match) return { ok: false, reason: 'invalid' };
  const [, y, mo, d, h = '00', mi = '00', sec = '00', frac = '0'] = match;
  const parts = [Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(sec)] as const;
  if (!validCalendarParts(...parts)) return { ok: false, reason: 'invalid' };
  if (timeZone === null) return { ok: false, reason: 'timezone_required' };
  if (!isValidIanaTimezone(timeZone)) return { ok: false, reason: 'invalid' };
  const zone = timeZone.trim();
  const local = Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5], Number(frac.padEnd(3, '0')));
  if (Number.isNaN(local)) return { ok: false, reason: 'invalid' };
  let utc = local - zoneOffsetMs(local, zone);
  utc = local - zoneOffsetMs(utc, zone);
  const roundTrip = zonedParts(utc, zone);
  if (roundTrip.some((value, idx) => value !== parts[idx])) return { ok: false, reason: 'invalid' };
  return { ok: true, iso: new Date(utc).toISOString() };
}

function validCalendarParts(year: number, month: number, day: number, hour: number, minute: number, second: number): boolean {
  if (![year, month, day, hour, minute, second].every(Number.isInteger)) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > daysInMonth(year, month)) return false;
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function normalizeSpecificTime(raw: unknown, timeZone: string | null): ZonedDatetimeResult | null {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.trim().startsWith('=')) return null;
  return resolveWaitDatetime(raw, timeZone);
}

function isFullResponseHttp(params: RecordValue): boolean {
  const options = isRecord(params.options) ? params.options : {};
  const response = isRecord(options.response) ? options.response : {};
  const nested = isRecord(response.response) ? response.response : {};
  return nested.fullResponse === true || params.fullResponse === true || params.responseFormat === 'full';
}

function sanitizePort(raw: unknown, used: Set<string>): string | null {
  if (typeof raw !== 'string' || contentHoldsRawSecret(raw)) return null;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(cleaned) || cleaned === 'default' || used.has(cleaned)) return null;
  used.add(cleaned);
  return cleaned;
}

function planSwitch(params: RecordValue): SwitchPlan {
  const rulesObj = isRecord(params.rules) ? params.rules : null;
  const rawRules = rulesObj && Array.isArray(rulesObj.values) ? rulesObj.values : null;
  const malformed = rawRules !== null && rawRules.some(rule => !isRecord(rule));
  const structuredRules = rawRules !== null && !malformed ? (rawRules as RecordValue[]) : null;
  const options = isRecord(params.options) ? params.options : {};
  if (malformed || !structuredRules || structuredRules.length === 0 || params.mode === 'expression') {
    const legacyCount = Math.max(2, Math.min(8, structuredRules?.length || (rulesObj && Array.isArray(rulesObj.rules) ? rulesObj.rules.length : 0) || 2));
    return {
      ports: Array.from({ length: legacyCount }, (_, idx) => `case_${idx}`),
      fallbackExtra: false,
      rules: [],
      structured: false,
      malformed,
    };
  }
  const rules = structuredRules.slice(0, MAX_SWITCH_RULES);
  const used = new Set<string>();
  const ports = rules.map((rule, idx) => {
    const named = rule.renameOutput === true ? sanitizePort(rule.outputKey, used) : null;
    if (named) return named;
    let fallback = `case_${idx}`;
    while (used.has(fallback)) fallback = `${fallback}_x`;
    used.add(fallback);
    return fallback;
  });
  return { ports, fallbackExtra: options.fallbackOutput === 'extra', rules, structured: true, malformed: false };
}

const HTTP_URL_PLACEHOLDER = 'https://api.example.com';
const DYNAMIC_HOST_SECRET_GUIDANCE =
  'The destination host is built from an expression, so a $secretRef header could be delivered to a host chosen by workflow data, even when a named credential is selected; no secret reference was attached. Use a fixed https destination host before attaching credentials.';

function kernelStringLiteral(text: string): string {
  return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}'`;
}

function hasLiteralUrlHost(url: string | RecordValue): boolean {
  if (typeof url === 'string') return isSafeHttpUrl(url);
  if (typeof url.$expr !== 'string') return false;
  try {
    const root = parseKernelExpr(url.$expr).root;
    const head = root.kind === 'concat' ? root.args[0] : root;
    if (head === undefined || head.kind !== 'literal' || typeof head.value !== 'string') return false;
    return root.kind === 'concat' ? /^https?:\/\/[^\/\\?#\s@]+[\/?#]/i.test(head.value) && isSafeHttpUrl(head.value) : isSafeHttpUrl(head.value);
  } catch {
    return false;
  }
}

function isCleartextHttpUrl(url: string | RecordValue): boolean {
  if (typeof url === 'string') return /^http:\/\//i.test(url.trim());
  if (typeof url.$expr !== 'string') return false;
  try {
    const root = parseKernelExpr(url.$expr).root;
    const head = root.kind === 'concat' ? root.args[0] : root;
    return head !== undefined && head.kind === 'literal' && typeof head.value === 'string' && /^http:\/\//i.test(head.value.trim());
  } catch {
    return false;
  }
}

function limitNodeMaxItems(params: RecordValue): number {
  return typeof params.maxItems === 'number' && params.maxItems >= 1 ? Math.min(1000, Math.floor(params.maxItems)) : 10;
}

type HttpAuthPlan =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'header';
      readonly header: string;
      readonly value: RecordValue;
      readonly guidance: string;
    }
  | { readonly kind: 'unsupported'; readonly guidance: string; readonly code?: string };

function credentialSlug(raw: string): string {
  return raw.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'http';
}

const MAX_SECRET_SCAN_LENGTH = 4_096;
const MAX_SECRET_SCAN_SEGMENTS = 64;
const SECRET_WINDOW_SIZES = [1, 2, 3, 4];

const SECRET_FRAGMENT_SEPARATOR = ';\n';
const REDACTED = '[redacted]';

function fragmentHoldsRawSecret(text: string): boolean {
  const normalized = text.replace(/[^A-Za-z0-9]+/g, '_');
  const segments = normalized.split('_').filter(segment => segment !== '');
  const suffixes = [text, text.replace(/-/g, '_'), normalized].flatMap(form => [
    form,
    ...[...form.matchAll(/[_\-/.:\s]+/g)].map(separator => form.slice(separator.index + separator[0].length)),
  ]);
  const windows = segments.flatMap((_, start) => SECRET_WINDOW_SIZES.map(size => segments.slice(start, start + size).join('_')));
  return scanRawSecrets([...new Set([...suffixes, ...windows])]).length > 0;
}

function percentDecodeForScan(text: string): string {
  const decode = (encoded: string): string =>
    encoded.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  const decoded = decode(text);
  return decoded.includes('%') ? decode(decoded) : decoded;
}

function textHoldsRawSecret(text: string): boolean {
  if (text.length > MAX_SECRET_SCAN_LENGTH) return true;
  if ((text.match(/[A-Za-z0-9]+/g) ?? []).length > MAX_SECRET_SCAN_SEGMENTS) return true;
  return fragmentHoldsRawSecret(text);
}

function contentHoldsRawSecret(text: string): boolean {
  return plainContentHoldsRawSecret(text) || (text.includes('%') && plainContentHoldsRawSecret(percentDecodeForScan(text)));
}

function plainContentHoldsRawSecret(text: string): boolean {
  if (scanRawSecrets(text).length > 0) return true;
  const segments = text.match(/[A-Za-z0-9]+/g) ?? [];
  if (segments.length <= MAX_SECRET_SCAN_SEGMENTS) return fragmentHoldsRawSecret(text);
  const runs = [...text.matchAll(/(?<=_)(?=([^\s"'`;,(){}<>]{1,1024}))/g)].map(run => run[1] ?? '');
  const windows = segments.flatMap((_, start) => SECRET_WINDOW_SIZES.map(size => segments.slice(start, start + size).join('_')));
  return [runs, windows].some(fragments => scanRawSecrets([...new Set(fragments)].join(SECRET_FRAGMENT_SEPARATOR)).length > 0);
}

function holdsRawSecret(...values: readonly unknown[]): boolean {
  return values.some(value => {
    if (typeof value !== 'string') return scanRawSecrets(value).length > 0;
    return textHoldsRawSecret(value) || (value.includes('%') && textHoldsRawSecret(percentDecodeForScan(value)));
  });
}

function valueHoldsRawSecret(value: unknown): boolean {
  if (typeof value === 'string') return contentHoldsRawSecret(value);
  return scanRawSecrets(value).length > 0 || sweepRawSecrets(value).redactions > 0;
}

function isSecretField(name: string, value: unknown): boolean {
  return isSensitiveKey(name) || contentHoldsRawSecret(name) || valueHoldsRawSecret(value);
}

function isSecretHeaderField(name: string, value: unknown): boolean {
  return isSecretField(name, value) || (/\s/.test(name) && isSensitiveKey(name.replace(/\s+/g, '-')));
}

const QUERY_KEY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUERY_KEY_FILE_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{2,5}$/;
const QUERY_KEY_YEAR_SLUG_RE = /^[a-z]+(?:[_-][a-z]+)+[_-](?:19|20)\d{2}$/;

function looksLikeQueryKeySecret(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text.length < 16 || /\s/.test(text) || isN8nExpressionString(text)) return false;
  if (QUERY_KEY_UUID_RE.test(text) || QUERY_KEY_FILE_PATH_RE.test(text) || QUERY_KEY_YEAR_SLUG_RE.test(text)) {
    return false;
  }
  return /[A-Za-z]/.test(text) && /\d/.test(text);
}

function isSecretQueryField(name: string, value: unknown): boolean {
  return (name.trim().toLowerCase() === 'key' && looksLikeQueryKeySecret(value)) || isSecretHeaderField(name, value);
}

function safeLabel(text: string): string {
  return holdsRawSecret(text) ? REDACTED : text;
}

function sweepRawSecrets<T>(root: T): { readonly value: T; readonly redactions: number } {
  let redactions = 0;
  const redact = (replacement: string): string => {
    redactions += 1;
    return replacement;
  };
  const visit = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') return contentHoldsRawSecret(value) ? redact(REDACTED) : value;
    if (value === null || typeof value !== 'object') return value;
    if (depth > 64) return redact(REDACTED);
    if (Array.isArray(value)) return value.map(item => visit(item, depth + 1));
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]): [string, unknown] => {
        const safeKey = contentHoldsRawSecret(key) ? redact(`redacted_${redactions + 1}`) : key;
        const foldedSecret = key === '$expr' && scanRawSecrets({ $expr: inner }).length > 0;
        return [safeKey, foldedSecret ? redact(REDACTED) : visit(inner, depth + 1)];
      }),
    );
  };
  return { value: visit(root, 0) as T, redactions };
}

function fnv1a(text: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function nodeScopedCredentialKey(nodeId: string, credentialType: string): string {
  const scoped = `${nodeId}\0${credentialType}`;
  return `node_${fnv1a(scoped, 0x811c9dc5)}${fnv1a(scoped, 0x9747b28c)}`;
}

function credentialIdentityKey(
  rawNode: RawN8nNode,
  credentialType: string,
  nodeId: string,
  flowSlug: string,
  destinationHost: string | null,
): string | null {
  const entry = isRecord(rawNode.credentials) ? rawNode.credentials[credentialType] : undefined;
  let identity = '';
  if (isRecord(entry)) {
    if (holdsRawSecret(entry.id, entry.name)) return nodeScopedCredentialKey(nodeId, credentialType);
    if (typeof entry.id === 'string' && entry.id.trim()) identity = entry.id.trim();
    else if (typeof entry.id === 'number') identity = String(entry.id);
    else if (typeof entry.name === 'string' && entry.name.trim()) identity = entry.name.trim();
  }
  if (identity) return `${credentialSlug(identity).slice(0, 24)}_${fnv1a(identity, 0x811c9dc5)}`;
  if (destinationHost === null) return null;
  const scoped = `${flowSlug}\0${destinationHost}\0${nodeId}`;
  return `${credentialSlug(nodeId).slice(0, 24)}_${fnv1a(scoped, 0x811c9dc5)}${fnv1a(scoped, 0x9747b28c)}`;
}

const CONNECT_PROFILE_RE = /^[a-z][a-z0-9_-]{1,62}$/;
const CREDENTIAL_SERVICES: ReadonlyArray<readonly [typePrefix: string, profile: string, key: string]> = [
  ['shopify', 'shopify', 'access_token'],
  ['stripe', 'stripe', 'api_key'],
  ['slack', 'slack', 'bot_token'],
  ['github', 'github', 'access_token'],
  ['linear', 'linear', 'api_key'],
  ['hubspot', 'hubspot', 'access_token'],
  ['klaviyo', 'klaviyo', 'api_key'],
  ['gorgias', 'gorgias', 'api_key'],
  ['zendesk', 'zendesk', 'api_token'],
  ['postmark', 'postmark', 'server_token'],
  ['resend', 'resend', 'api_key'],
  ['googlesheets', 'google-sheets', 'access_token'],
  ['google', 'google', 'access_token'],
  ['postgres', 'postgres', 'connection_url'],
  ['openai', 'openai', 'api_key'],
  ['anthropic', 'anthropic', 'api_key'],
];
const HTTP_CREDENTIAL_KEYS: Readonly<Record<string, string>> = {
  httpBearerAuth: 'http_bearer',
  httpBasicAuth: 'http_basic',
  httpHeaderAuth: 'http_header',
  httpQueryAuth: 'http_query',
  httpDigestAuth: 'http_digest',
  httpCustomAuth: 'http_custom',
  oAuth1Api: 'oauth1',
  oAuth2Api: 'oauth2',
};

function suggestConnectCredential(credentialType: string, flowProfile: string): { profile: string; key: string } {
  const httpKey = own(HTTP_CREDENTIAL_KEYS, credentialType);
  if (httpKey !== undefined) return { profile: flowProfile, key: httpKey };
  const normalized = credentialType.toLowerCase().replace(/[^a-z0-9]/g, '');
  const oauth = normalized.includes('oauth');
  const service = CREDENTIAL_SERVICES.find(([prefix]) => normalized.startsWith(prefix));
  if (service !== undefined) return { profile: service[1], key: oauth ? 'access_token' : service[2] };
  const derived = credentialType
    .replace(/(?:OAuth2)?Api$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '')
    .slice(0, 63);
  return { profile: CONNECT_PROFILE_RE.test(derived) ? derived : flowProfile, key: oauth ? 'access_token' : 'api_key' };
}

function httpAuthCredentialType(params: RecordValue): string | null {
  if (params.authentication === 'genericCredentialType') return typeof params.genericAuthType === 'string' ? params.genericAuthType : 'httpHeaderAuth';
  if (params.authentication === 'predefinedCredentialType') return typeof params.nodeCredentialType === 'string' ? params.nodeCredentialType : 'predefinedCredential';
  return null;
}

const VALID_HTTP_HEADER_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function inlineHttpCredentials(params: RecordValue): Array<{ type: string; name: string }> {
  const found: Array<{ type: string; name: string }> = [];
  const entriesOf = (list: unknown): Array<[string, unknown]> =>
    isRecord(list) && Array.isArray(list.parameters)
      ? list.parameters.flatMap((entry): Array<[string, unknown]> => (isRecord(entry) && typeof entry.name === 'string' ? [[entry.name.trim(), entry.value]] : []))
      : [];
  if (params.sendHeaders === true) {
    for (const [name, value] of [...entriesOf(params.headerParameters), ...Object.entries(parseJsonObject(params.jsonHeaders) ?? {})]) {
      if (!isSecretHeaderField(name, value)) continue;
      const scheme = name.toLowerCase() === 'authorization' && typeof value === 'string' ? /^=?\s*(bearer|basic)\s/i.exec(value)?.[1]?.toLowerCase() : undefined;
      found.push({ type: scheme === 'bearer' ? 'httpBearerAuth' : scheme === 'basic' ? 'httpBasicAuth' : 'httpHeaderAuth', name });
    }
  }
  if (params.sendQuery === true) {
    const query = [...entriesOf(params.queryParameters), ...Object.entries(parseJsonObject(params.jsonQuery) ?? {})];
    for (const [name, value] of query) if (isSecretQueryField(name, value)) found.push({ type: 'httpQueryAuth', name });
  }
  if (typeof params.url === 'string') {
    try {
      const url = new URL(params.url.replace(/^=/, '').trim());
      if (url.username || url.password) found.push({ type: 'httpBasicAuth', name: 'URL user info' });
      for (const [name, value] of url.searchParams) if (isSecretQueryField(name, value)) found.push({ type: 'httpQueryAuth', name });
    } catch {
      return found;
    }
  }
  return found;
}

function connectSecretHeaders(node: RecordValue | undefined): Array<RecordValue & { $secretRef: string }> {
  if (node?.type !== 'http_request' || !isRecord(node.headers)) return [];
  return Object.values(node.headers).filter(
    (value): value is RecordValue & { $secretRef: string } => isRecord(value) && typeof value.$secretRef === 'string' && value.$secretRef.startsWith('connect:'),
  );
}

export function applyN8nCredentialMappings(definition: RecordValue, overrides: readonly N8nCredentialOverride[]): RecordValue {
  const next = structuredClone(definition);
  const nodes = (Array.isArray(next.nodes) ? next.nodes : []).filter(isRecord);
  const ids = new Set([...nodes, next.trigger].flatMap(node => (isRecord(node) ? [String(node.id)] : [])));
  const choices: RecordValue = {};
  for (const override of overrides) {
    if (override.targetFlowNodeId === '') continue;
    if (!ids.has(override.targetFlowNodeId)) throw new Error(`Credential mapping "${override.id}" targets a step that is not in this flow.`);
    const key = override.credentialKey ?? override.suggestedCredentialRef.slice(override.suggestedCredentialRef.indexOf('/') + 1);
    const credentialRef = `connect:${override.connectProfile}/${key}`;
    if (!CONNECT_PROFILE_RE.test(override.connectProfile) || !/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(key) || !isValidSecretRef(credentialRef)) {
      throw new Error(`Credential mapping "${override.id}" needs a valid Connect profile and credential key.`);
    }
    if (!override.resolved) {
      if (FORBIDDEN_KEYS.has(override.id)) throw new Error('Credential mapping id is not allowed.');
      choices[override.id] = { nodeId: override.targetFlowNodeId, connectProfile: override.connectProfile, credentialRef };
      continue;
    }
    const headers = connectSecretHeaders(nodes.find(node => node.id === override.targetFlowNodeId));
    if (headers.length !== 1) throw new Error(`Credential mapping "${override.id}" does not match a secret reference on its step.`);
    headers[0]!.$secretRef = credentialRef;
  }
  const profiles = new Set(nodes.flatMap(connectSecretHeaders).map(header => header.$secretRef.slice('connect:'.length, header.$secretRef.indexOf('/'))));
  if (profiles.size > 1) {
    throw new Error(`A flow can use one Connect profile, but its steps reference ${[...profiles].sort().join(', ')}. Choose the same profile for every credential.`);
  }
  const [profile] = profiles;
  if (profile !== undefined) next.tenant = { ...(isRecord(next.tenant) ? next.tenant : {}), connectProfileSlug: profile };
  if (Object.keys(choices).length > 0) {
    const ui = isRecord(next.ui) ? next.ui : {};
    next.ui = { ...ui, credentialMappings: { ...(isRecord(ui.credentialMappings) ? ui.credentialMappings : {}), ...choices } };
  }
  return next;
}

function planHttpAuth(params: RecordValue, connectProfileSlug: string, credKey: string): HttpAuthPlan {
  const mode = params.authentication;
  if (mode !== 'genericCredentialType' && mode !== 'predefinedCredentialType') return { kind: 'none' };
  const credentialType =
    mode === 'genericCredentialType'
      ? typeof params.genericAuthType === 'string'
        ? params.genericAuthType
        : 'httpHeaderAuth'
      : typeof params.nodeCredentialType === 'string'
        ? params.nodeCredentialType
        : 'predefinedCredential';
  switch (credentialType) {
    case 'httpBearerAuth':
      return {
        kind: 'header',
        header: 'Authorization',
        value: { $secretRef: `connect:${connectProfileSlug}/http_bearer_${credKey}`, prefix: 'Bearer ' },
        guidance: `Bind the bearer token in Archway Connect profile "${connectProfileSlug}" as key http_bearer_${credKey}.`,
      };
    case 'httpBasicAuth':
      return {
        kind: 'header',
        header: 'Authorization',
        value: { $secretRef: `connect:${connectProfileSlug}/http_basic_${credKey}`, prefix: 'Basic ' },
        guidance: `Bind base64(user:password) in Archway Connect profile "${connectProfileSlug}" as key http_basic_${credKey}.`,
      };
    case 'httpHeaderAuth':
      return {
        kind: 'header',
        header: 'Authorization',
        value: { $secretRef: `connect:${connectProfileSlug}/http_header_${credKey}` },
        guidance: `Bind the header value in Archway Connect profile "${connectProfileSlug}" as key http_header_${credKey} and rename the header if the n8n credential used a custom header name.`,
      };
    case 'httpQueryAuth':
      return {
        kind: 'unsupported',
        guidance: 'Query-string credentials cannot be stored in the URL; switch the endpoint to header authentication with a $secretRef.',
      };
    default: {
      if (!/oauth2/i.test(credentialType)) {
        return {
          kind: 'unsupported',
          guidance: `n8n credential type "${safeLabel(credentialType)}" has no secret-free header equivalent; no secret reference was invented. Replace this node with an Archway Connect tool or configure supported header authentication in Studio.`,
        };
      }
      const key = `oauth2_${holdsRawSecret(credentialType) ? 'custom' : credentialSlug(credentialType).slice(0, 24)}_${credKey}.access_token`;
      return {
        kind: 'header',
        header: 'Authorization',
        value: { $secretRef: `connect:${connectProfileSlug}/${key}`, prefix: 'Bearer ' },
        guidance: `Connect credential "${safeLabel(credentialType)}" to Archway Connect profile "${connectProfileSlug}" as ${key}, or replace this node with a Connect tool.`,
      };
    }
  }
}

const SCHEMA_KEY_UNSUPPORTED = 'key_unsupported';
type InferredSchema = RecordValue | null | typeof SCHEMA_KEY_UNSUPPORTED;

function inferSchemaFromExample(value: unknown, depth = 0): InferredSchema {
  if (value === null) return { type: 'null' };
  if (typeof value === 'string') return { type: 'string' };
  if (typeof value === 'number') return { type: Number.isInteger(value) ? 'integer' : 'number' };
  if (typeof value === 'boolean') return { type: 'boolean' };
  if (Array.isArray(value)) {
    const first: unknown = value[0];
    if (depth >= 4 || first === undefined) return { type: 'array' };
    const itemSchema = inferSchemaFromExample(first, depth + 1);
    return itemSchema === null || itemSchema === SCHEMA_KEY_UNSUPPORTED ? itemSchema : { type: 'array', items: itemSchema };
  }
  if (isRecord(value) && depth < 4) {
    const properties: RecordValue = {};
    const required: string[] = [];
    const entries = Object.entries(value);
    if (entries.length > MAX_AGENT_SCHEMA_PROPERTIES) return null;
    for (const [key, entry] of entries) {
      if (FORBIDDEN_KEYS.has(key)) return SCHEMA_KEY_UNSUPPORTED;
      const propertySchema = inferSchemaFromExample(entry, depth + 1);
      if (propertySchema === null || propertySchema === SCHEMA_KEY_UNSUPPORTED) return propertySchema;
      properties[key] = propertySchema;
      required.push(key);
    }
    return { type: 'object', properties, required, additionalProperties: false };
  }
  return { type: 'object' };
}

function parseJsonObject(raw: unknown): RecordValue | null {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.trim().startsWith('=')) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const AGENT_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  'type', 'properties', 'required', 'items', 'additionalProperties', 'description', 'title', 'enum', 'const', 'minLength', 'maxLength',
  'minimum', 'maximum', 'minItems', 'maxItems', 'pattern', 'format', 'default', 'examples', '$schema',
]);
const AGENT_SCHEMA_TYPES: ReadonlySet<string> = new Set(['null', 'boolean', 'object', 'array', 'number', 'integer', 'string']);
const AGENT_SCHEMA_FORMATS: ReadonlySet<string> = new Set(['date-time', 'uuid', 'uri']);

const AGENT_PATTERN_ESCAPABLE = /^[dwsDWS.\\[\]{}()*+?^$|\/-]$/;
const AGENT_PATTERN_QUANTIFIER = /^\{(\d{1,4})(,(\d{0,4}))?\}/;
const AGENT_PATTERN_MAX_FIXED_REPEAT = 1_000;
const AGENT_PATTERN_MAX_VARIABLE_REPEAT = 16;
const AGENT_PATTERN_MAX_VARIABLE_QUANTIFIERS = 2;

function isSupportedAgentPattern(pattern: string): boolean {
  if (new TextEncoder().encode(pattern).byteLength > MAX_AGENT_PATTERN_BYTES) return false;
  const chars = [...pattern];
  let index = chars[0] === '^' ? 1 : 0;
  let variable = 0;
  let unbounded = 0;
  while (index < chars.length) {
    const current = chars[index]!;
    if (current === '$') {
      if (index !== chars.length - 1) return false;
      index += 1;
      continue;
    }
    if (current === '\\') {
      const escaped = chars[index + 1];
      if (escaped === undefined || !AGENT_PATTERN_ESCAPABLE.test(escaped)) return false;
      index += 2;
    } else if (current === '[') {
      index += 1;
      if (chars[index] === '^') index += 1;
      let members = 0;
      for (;;) {
        const member = chars[index];
        if (member === undefined || member === '[') return false;
        if (member === ']') {
          index += 1;
          break;
        }
        if (member === '\\') {
          const escaped = chars[index + 1];
          if (escaped === undefined || !AGENT_PATTERN_ESCAPABLE.test(escaped)) return false;
          index += 2;
        } else {
          index += 1;
        }
        members += 1;
      }
      if (members === 0) return false;
    } else if ('()|*+?{}]^'.includes(current)) {
      return false;
    } else {
      index += 1;
    }
    const quantifier = chars[index];
    if (quantifier === '*' || quantifier === '+') {
      index += 1;
      unbounded += 1;
      variable += 1;
    } else if (quantifier === '?') {
      index += 1;
      variable += 1;
    } else if (quantifier === '{') {
      const match = AGENT_PATTERN_QUANTIFIER.exec(chars.slice(index, index + 12).join(''));
      if (match === null) return false;
      const min = Number(match[1]);
      if (min > AGENT_PATTERN_MAX_FIXED_REPEAT) return false;
      if (match[2] === undefined) {
        index += match[0].length;
        continue;
      }
      if (match[3] === '') {
        unbounded += 1;
        variable += 1;
      } else {
        const max = Number(match[3]);
        if (max < min || max > AGENT_PATTERN_MAX_FIXED_REPEAT) return false;
        if (max > min) {
          if (max > AGENT_PATTERN_MAX_VARIABLE_REPEAT) return false;
          variable += 1;
        }
      }
      index += match[0].length;
    }
  }
  if (unbounded > 1 || variable > AGENT_PATTERN_MAX_VARIABLE_QUANTIFIERS) return false;
  try {
    new RegExp(pattern, 'u');
    return true;
  } catch {
    return false;
  }
}

function hasUnsafeSchemaPattern(value: unknown, depth = 0): boolean {
  if (depth > 64) return true;
  if (Array.isArray(value)) return value.some(entry => hasUnsafeSchemaPattern(entry, depth + 1));
  if (!isRecord(value)) return false;
  if (typeof value.pattern === 'string' && !isSupportedAgentPattern(value.pattern)) return true;
  return Object.values(value).some(entry => hasUnsafeSchemaPattern(entry, depth + 1));
}

function matchesAgentFormat(value: string, format: string): boolean {
  if (format === 'uuid') return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
  if (format === 'uri') {
    if (!/^[A-Za-z][A-Za-z0-9+.-]*:\S+$/.test(value) || /%(?![0-9a-f]{2})/i.test(value)) return false;
    try {
      const url = new URL(value);
      return Boolean(url.hostname || (!value.slice(value.indexOf(':') + 1).startsWith('//') && url.pathname));
    } catch {
      return false;
    }
  }
  if (format === 'date-time') {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.exec(value);
    if (!m) return false;
    const [, y, mo, d, h, mi, s, zone] = m;
    const year = Number(y);
    const month = Number(mo);
    const day = Number(d);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return (
      month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]! &&
      Number(h) <= 23 && Number(mi) <= 59 && Number(s) <= 59 &&
      (zone!.toUpperCase() === 'Z' || (Number(zone!.slice(1, 3)) <= 23 && Number(zone!.slice(4, 6)) <= 59))
    );
  }
  return false;
}

function matchesAgentSchema(value: unknown, schema: RecordValue, depth = 0): boolean {
  if (depth > 64) return false;
  const matchesKind = (kind: unknown): boolean => {
    switch (kind) {
      case 'null': return value === null;
      case 'boolean': return typeof value === 'boolean';
      case 'string': return typeof value === 'string';
      case 'number': return typeof value === 'number' && Number.isFinite(value);
      case 'integer': return typeof value === 'number' && Number.isSafeInteger(value);
      case 'array': return Array.isArray(value);
      case 'object': return isRecord(value) && !Array.isArray(value);
      default: return false;
    }
  };
  if (schema.type !== undefined && !(Array.isArray(schema.type) ? schema.type : [schema.type]).some(matchesKind)) return false;
  const same = (other: unknown): boolean => {
    try {
      return canonicalizeJson(value) === canonicalizeJson(other);
    } catch {
      return false;
    }
  };
  if (Array.isArray(schema.enum) && !schema.enum.some(same)) return false;
  if (Object.hasOwn(schema, 'const') && !same(schema.const)) return false;
  if (typeof value === 'string') {
    const length = [...value].length;
    if ((typeof schema.minLength === 'number' && length < schema.minLength) || (typeof schema.maxLength === 'number' && length > schema.maxLength)) return false;
    if (typeof schema.pattern === 'string' && (length > 4096 || !isSupportedAgentPattern(schema.pattern) || !new RegExp(schema.pattern, 'u').test(value))) return false;
    if (typeof schema.format === 'string' && !matchesAgentFormat(value, schema.format)) return false;
  }
  if (typeof value === 'number' && ((typeof schema.minimum === 'number' && value < schema.minimum) || (typeof schema.maximum === 'number' && value > schema.maximum))) return false;
  if (Array.isArray(value)) {
    if ((typeof schema.minItems === 'number' && value.length < schema.minItems) || (typeof schema.maxItems === 'number' && value.length > schema.maxItems)) return false;
    const items = schema.items;
    if (isRecord(items) && value.some(entry => !matchesAgentSchema(entry, items, depth + 1))) return false;
  }
  if (isRecord(value) && !Array.isArray(value)) {
    if (Array.isArray(schema.required) && schema.required.some(key => !Object.hasOwn(value, key as string))) return false;
    const props = isRecord(schema.properties) ? schema.properties : {};
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) return false;
      if (Object.hasOwn(props, key)) {
        if (!matchesAgentSchema(child, props[key] as RecordValue, depth + 1)) return false;
      } else if (schema.additionalProperties === false || (isRecord(schema.additionalProperties) && !matchesAgentSchema(child, schema.additionalProperties, depth + 1))) {
        return false;
      }
    }
  }
  return true;
}

function isSupportedAgentSchema(schema: unknown, depth = 0): boolean {
  if (depth > 32 || !isRecord(schema) || Array.isArray(schema)) return false;
  if (Object.keys(schema).some(key => !AGENT_SCHEMA_KEYWORDS.has(key) || FORBIDDEN_KEYS.has(key))) return false;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.length === 0 || types.some(t => typeof t !== 'string' || !AGENT_SCHEMA_TYPES.has(t)) || new Set(types).size !== types.length) return false;
  }
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(k => typeof k !== 'string' || FORBIDDEN_KEYS.has(k)) || new Set(schema.required).size !== schema.required.length)) return false;
  if (schema.properties !== undefined) {
    if (!isRecord(schema.properties)) return false;
    for (const [key, value] of Object.entries(schema.properties)) if (FORBIDDEN_KEYS.has(key) || !isSupportedAgentSchema(value, depth + 1)) return false;
  }
  if (schema.items !== undefined && !isSupportedAgentSchema(schema.items, depth + 1)) return false;
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean' && !isSupportedAgentSchema(schema.additionalProperties, depth + 1)) return false;
  for (const key of ['minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems']) {
    const value = schema[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || (key !== 'minimum' && key !== 'maximum' && (value as number) < 0))) return false;
  }
  for (const [min, max] of [['minimum', 'maximum'], ['minLength', 'maxLength'], ['minItems', 'maxItems']] as const) {
    if (typeof schema[min] === 'number' && typeof schema[max] === 'number' && (schema[min] as number) > (schema[max] as number)) return false;
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) return false;
  if (schema.pattern !== undefined && (typeof schema.pattern !== 'string' || !isSupportedAgentPattern(schema.pattern))) return false;
  for (const key of ['description', 'title', 'format', '$schema']) if (schema[key] !== undefined && typeof schema[key] !== 'string') return false;
  if (schema.format !== undefined && !AGENT_SCHEMA_FORMATS.has(schema.format as string)) return false;
  if (schema.additionalProperties === false && Array.isArray(schema.required) && schema.required.some(k => !isRecord(schema.properties) || !Object.hasOwn(schema.properties, k))) return false;
  const { enum: enumValues, const: constValue, ...constraints } = schema;
  try {
    if (Array.isArray(enumValues) && enumValues.some(entry => !matchesAgentSchema(entry, constraints))) return false;
    if (Object.hasOwn(schema, 'const') && !matchesAgentSchema(constValue, constraints)) return false;
  } catch {
    return false;
  }
  if (depth === 0) {
    try {
      canonicalizeJson(schema);
    } catch {
      return false;
    }
  }
  return true;
}

interface AgentOutputSchemaPlan {
  readonly schema: RecordValue | null;
  readonly unsupported: boolean;
  readonly tooLarge?: boolean;
  readonly keyUnsupported?: boolean;
  readonly invalid?: boolean;
  readonly patternUnsafe?: boolean;
}

function hasUnsafeSchemaNumber(value: unknown): boolean {
  if (typeof value === 'number') return !Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.some(hasUnsafeSchemaNumber);
  if (isRecord(value)) return Object.values(value).some(hasUnsafeSchemaNumber);
  return false;
}

function hasSensitivePropertyDefaults(schema: unknown): boolean {
  const sensitiveValues: Array<Record<string, unknown>> = [];
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(collect);
      return;
    }
    if (!isRecord(value)) return;
    if (isRecord(value.properties)) {
      for (const [key, child] of Object.entries(value.properties)) {
        if (!isRecord(child)) continue;
        for (const field of ['default', 'const', 'enum', 'examples']) {
          if (Object.hasOwn(child, field)) sensitiveValues.push({ [key]: child[field] });
        }
      }
    }
    Object.values(value).forEach(collect);
  };
  collect(schema);
  return scanRawSecrets(sensitiveValues).length > 0;
}

function planAgentOutputSchema(parsers: readonly RawN8nNode[]): AgentOutputSchemaPlan {
  for (const parser of parsers) {
    const params = parser.parameters;
    const manualRaw = params.inputSchema ?? params.manualSchema;
    const manual = params.schemaType === 'manual' ? parseJsonObject(manualRaw) : null;
    if (params.schemaType === 'manual' && typeof manualRaw === 'string' && manualRaw.trim().length > 0 && !manual) {
      return { schema: null, unsupported: true };
    }
    const exampleRaw = params.jsonSchemaExample;
    if (typeof exampleRaw === 'string' && exampleRaw.trim().length > 0 && !exampleRaw.trim().startsWith('=') && !parseJsonObject(exampleRaw)) {
      return { schema: null, unsupported: true };
    }
    if (manual) {
      if (hasUnsafeSchemaPattern(manual)) return { schema: null, unsupported: false, patternUnsafe: true };
      if (hasUnsafeSchemaNumber(manual)) return { schema: null, unsupported: false, invalid: true };
      if (hasSensitivePropertyDefaults(manual)) return { schema: null, unsupported: true };
      if (manual.type === 'object' && !valueHoldsRawSecret(manual) && isSupportedAgentSchema(manual)) return { schema: manual, unsupported: false };
      return { schema: null, unsupported: !valueHoldsRawSecret(manual) };
    }
    const example = parseJsonObject(params.jsonSchemaExample);
    if (example && scanRawSecrets(example).some(finding => finding.message === 'Forbidden property name')) {
      return { schema: null, unsupported: false, keyUnsupported: true };
    }
    if (example && !valueHoldsRawSecret(example)) {
      const inferred = inferSchemaFromExample(example);
      if (inferred === SCHEMA_KEY_UNSUPPORTED) return { schema: null, unsupported: false, keyUnsupported: true };
      return inferred === null ? { schema: null, unsupported: false, tooLarge: true } : { schema: inferred, unsupported: false };
    }
  }
  return { schema: null, unsupported: false };
}

const AGENT_TOOL_GENERIC_PARAMETERS: ReadonlySet<string> = new Set([
  'resource', 'operation', 'descriptionType', 'toolDescription', 'authentication', 'nodeCredentialType', 'mode', 'simple',
]);

function isBareFromAiCall(expression: string): boolean {
  const match = /^\$fromAI\s*\(/.exec(expression);
  if (!match || !expression.endsWith(')')) return false;
  const inner = expression.slice(match[0].length, -1);
  const args: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === '`') {
      quote = c;
    } else if (c === '(' || c === ')' || c === '{' || c === '}' || c === '[' || c === ']') {
      return false;
    } else if (c === ',') {
      args.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quote) return false;
  args.push(inner.slice(start).trim());
  if (args.length > 3 && args.slice(3).some(arg => arg.length > 0)) return false;
  return args.slice(0, 3).every(arg => /^(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")$/.test(arg) || arg.length === 0);
}

function isUnrestrictedFromAi(value: string): boolean {
  const match = /^=\s*\{\{([\s\S]*)\}\}$/.exec(value);
  return match !== null && isBareFromAiCall(match[1]!.trim());
}

const RESOURCE_LOCATOR_KEYS: ReadonlySet<string> = new Set(['__rl', 'value', 'mode', 'cachedResultName', 'cachedResultUrl']);

function isFixedToolParameter(value: unknown, depth = 0): boolean {
  if (value === undefined || value === null) return false;
  if (depth > 4) return true;
  if (typeof value === 'string') return value.trim().length > 0 && !isUnrestrictedFromAi(value.trim());
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.some(entry => isFixedToolParameter(entry, depth + 1));
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (Object.hasOwn(value, 'value') && keys.every(key => RESOURCE_LOCATOR_KEYS.has(key))) return isFixedToolParameter(value.value, depth + 1);
    return Object.values(value).some(entry => isFixedToolParameter(entry, depth + 1));
  }
  return false;
}

function fixedToolRestrictions(tool: RawN8nNode): string[] {
  return Object.entries(tool.parameters)
    .filter(([key, value]) => {
      if (key === 'returnAll') return value !== true;
      if (AGENT_TOOL_GENERIC_PARAMETERS.has(key)) return false;
      return isFixedToolParameter(value);
    })
    .map(([key]) => key);
}

const AGENT_TOOL_OPERATIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'n8n-nodes-base.slack': { 'message/post': 'slack_post_message', 'message/getAll': 'slack_list_channel_messages' },
  'n8n-nodes-base.shopify': { 'order/get': 'shopify_get_order', 'order/getAll': 'shopify_list_orders' },
  'n8n-nodes-base.stripe': { 'customer/get': 'stripe_get_customer' },
  'n8n-nodes-base.github': { 'issue/create': 'github_create_issue' },
  'n8n-nodes-base.linear': { 'issue/create': 'linear_create_issue' },
  'n8n-nodes-base.hubspot': { 'contact/upsert': 'hubspot_upsert_contact' },
  'n8n-nodes-base.zendesk': { 'ticket/create': 'zendesk_create_ticket' },
  'n8n-nodes-base.gorgias': { 'ticket/create': 'gorgias_create_ticket' },
  'n8n-nodes-base.intercom': { 'conversation/reply': 'intercom_reply_conversation' },
  'n8n-nodes-base.klaviyo': { 'event/create': 'klaviyo_track_event' },
  'n8n-nodes-base.resend': { 'email/send': 'resend_send_email' },
  'n8n-nodes-base.postmark': { 'email/send': 'postmark_send_email' },
  'n8n-nodes-base.twilio': { 'sms/send': 'twilio_send_sms' },
  'n8n-nodes-base.googlesheets': { 'sheet/append': 'google_sheets_append_row', 'sheet/read': 'google_sheets_read_range' },
  'n8n-nodes-base.postgres': { '/executeQuery': 'postgres_query' },
  'n8n-nodes-base.notion': { 'page/create': 'notion_create_page' },
  'n8n-nodes-base.jira': { 'issue/create': 'jira_create_issue' },
};

const AGENT_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'shopify_get_order',
  'shopify_list_orders',
  'stripe_get_customer',
  'slack_list_channel_messages',
  'google_sheets_read_range',
]);

const AGENT_TOOL_DEFAULT_OPERATION: Readonly<Record<string, string>> = {
  'n8n-nodes-base.slack': 'message/post',
};

function agentToolKey(tool: RawN8nNode, base: string): string {
  const resource = typeof tool.parameters.resource === 'string' ? tool.parameters.resource : undefined;
  const operation = typeof tool.parameters.operation === 'string' ? tool.parameters.operation : undefined;
  if (resource === undefined && operation === undefined) return own(AGENT_TOOL_DEFAULT_OPERATION, base) ?? '/';
  return `${resource ?? ''}/${operation ?? ''}`;
}

function agentToolName(tool: RawN8nNode): string | null {
  const lower = tool.type.toLowerCase();
  if (!lower.startsWith('n8n-nodes-base.') || !lower.endsWith('tool')) return null;
  const base = lower.slice(0, -'tool'.length);
  return own(own(AGENT_TOOL_OPERATIONS, base) ?? {}, agentToolKey(tool, base)) ?? null;
}

function boundedNumber(raw: unknown, min: number, max: number): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= min && raw <= max ? raw : null;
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

  const rawSourceName = typeof rawWorkflow.name === 'string' ? rawWorkflow.name.trim() : '';
  const sourceNameRedacted = holdsRawSecret(rawSourceName);
  const sourceName = sourceNameRedacted ? 'Imported workflow' : rawSourceName.slice(0, 160) || 'Imported n8n workflow';
  const requestedTitle = options.title?.trim() ?? '';
  const titleRedacted = holdsRawSecret(requestedTitle);
  const title = (titleRedacted ? '' : requestedTitle.slice(0, 160)) || sourceName;
  const requestedSlug = options.slug?.trim() ?? '';
  const slugRedacted = holdsRawSecret(requestedSlug);
  const slug = toSafeSlug((slugRedacted ? '' : requestedSlug) || sourceName);
  const connectProfileSlug =
    options.connectProfileSlug && /^[a-z][a-z0-9_-]{1,62}$/.test(options.connectProfileSlug) && !holdsRawSecret(options.connectProfileSlug)
      ? options.connectProfileSlug
      : 'default';

  const workflowSettings: RecordValue = isRecord(rawWorkflow.settings) ? rawWorkflow.settings : {};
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
  if (sourceNameRedacted || titleRedacted || slugRedacted) {
    warnings.push({
      code: 'N8N_SECRET_REDACTED',
      message: 'The workflow name, title or slug looked like a raw credential or was too long to check, so a safe name was used instead.',
    });
  }

  const reservedNames = new Set(rawWorkflow.nodes.flatMap((entry): string[] => (isRecord(entry) && typeof entry.name === 'string' ? [entry.name] : [])));
  const redactedNames = new Map<string, string>();
  for (const name of [...reservedNames]) {
    if (!holdsRawSecret(name, toSafeNodeId(name, new Set()))) continue;
    let alias = REDACTED;
    for (let position = 2; reservedNames.has(alias); position += 1) alias = `${REDACTED} ${position}`;
    reservedNames.add(alias);
    redactedNames.set(name, alias);
  }
  const nodeNameFor = (rawName: string): string => redactedNames.get(rawName) ?? rawName;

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
    const nodeName = nodeNameFor(entry.name);
    const nameRedacted = redactedNames.has(entry.name);

    if (entry.type.toLowerCase() === 'n8n-nodes-base.stickynote') {
      const contentRedacted = typeof params.content === 'string' && contentHoldsRawSecret(params.content);
      const text = contentRedacted ? REDACTED : typeof params.content === 'string' ? params.content.slice(0, 2000) : nodeName;
      if (contentRedacted) {
        strippedCredentials += 1;
        warnings.push({
          nodeName,
          code: 'N8N_SECRET_REDACTED',
          message: `Sticky note "${nodeName}" contained a raw credential and its text was redacted.`,
        });
      }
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
        nodeName,
        code: 'N8N_CREDENTIALS_STRIPPED',
        message: `Stripped n8n credential bindings on "${nodeName}". Configure Archway Connect or $secretRef before publishing.`,
      });
    }

    const rawId = typeof entry.id === 'string' ? entry.id.trim() : '';
    const idRedacted = holdsRawSecret(rawId);
    const type = safeLabel(entry.type);
    if (nameRedacted || idRedacted || type !== entry.type) {
      warnings.push({
        nodeName,
        code: 'N8N_SECRET_REDACTED',
        message: `The name, id or type of node "${nodeName}" looked like a raw credential or was too long to check, so it was redacted.`,
      });
    }

    rawNodes.push({
      id: idRedacted ? REDACTED : rawId || nodeName,
      name: nodeName,
      type,
      nameRedacted,
      idRedacted,
      parameters: params,
      position: pos,
      credentials: isRecord(entry.credentials) ? entry.credentials : undefined,
      disabled: entry.disabled === true,
      typeVersion: typeof entry.typeVersion === 'number' && Number.isFinite(entry.typeVersion) ? entry.typeVersion : 1,
    });
  }

  const rawByName = new Map<string, RawN8nNode>();
  for (const node of rawNodes) rawByName.set(node.name, node);
  const aiSubNodesByAgent = new Map<string, AiSubNodes>();
  const consumedAiNames = new Set<string>();
  const aiParentByName = new Map<string, string>();
  const rawConnectionMap = isRecord(rawWorkflow.connections) ? rawWorkflow.connections : {};
  for (const [rawSubName, subSpec] of Object.entries(rawConnectionMap)) {
    const subName = nodeNameFor(rawSubName);
    const subNode = rawByName.get(subName);
    if (!subNode || !isRecord(subSpec)) continue;
    for (const [channel, groups] of Object.entries(subSpec)) {
      if (!channel.startsWith('ai_') || !Array.isArray(groups)) continue;
      for (const group of groups) {
        if (!Array.isArray(group)) continue;
        for (const target of group) {
          if (!isRecord(target) || typeof target.node !== 'string') continue;
          const agentName = nodeNameFor(target.node);
          const agentNode = rawByName.get(agentName);
          if (!agentNode) continue;
          consumedAiNames.add(subName);
          if (!aiParentByName.has(subName)) aiParentByName.set(subName, agentName);
          const bucket = aiSubNodesByAgent.get(agentName) ?? { tools: [], parsers: [], models: [] };
          if (subNode.disabled === true) {
            warnings.push({
              nodeName: subNode.name,
              code: 'N8N_AGENT_SUBNODE_DISABLED',
              message: `Disabled n8n sub-node "${subNode.name}" (${subNode.type}) was not wired into agent "${agentNode.name}".`,
            });
          } else if (channel === 'ai_tool') bucket.tools.push(subNode);
          else if (channel === 'ai_outputParser') bucket.parsers.push(subNode);
          else if (channel === 'ai_languageModel') bucket.models.push(subNode);
          aiSubNodesByAgent.set(agentName, bucket);
        }
      }
    }
  }

  const usedIds = new Set<string>();
  const triggerIndex = rawNodes.findIndex(node => isTriggerNodeType(node.type) && node.disabled !== true);
  const disabledTriggerNode =
    triggerIndex < 0 ? rawNodes.find(node => isTriggerNodeType(node.type) && node.disabled === true) : undefined;
  const triggerRaw = triggerIndex >= 0 ? rawNodes[triggerIndex]! : null;
  const flowIdFor = (node: RawN8nNode): string =>
    toSafeNodeId(node.nameRedacted ? `node_${rawNodes.indexOf(node)}` : node.name, usedIds);
  const triggerId = triggerRaw ? flowIdFor(triggerRaw) : toSafeNodeId('trigger', usedIds);

  const nameToId = new Map<string, string>();
  if (triggerRaw) nameToId.set(triggerRaw.name, triggerId);
  const actionRawNodes = rawNodes.filter((_, idx) => idx !== triggerIndex);
  const switchPlansById = new Map<string, SwitchPlan>();
  const waitPlansById = new Map<string, WaitPlan>();
  const nodeTypeById = new Map<string, string>();
  const fullResponseHttpIds = new Set<string>();
  const aggregatePlansById = new Map<string, PlannedAggregate>();
  const scalarAggregateOutputKeys = new Map<string, Set<string>>();
  const structuredAgentIds = new Set<string>();

  for (const node of actionRawNodes) {
    const id = flowIdFor(node);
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
    if (mappedType === 'wait') {
      const waitPlan = planWait(node.parameters);
      waitPlansById.set(id, waitPlan);
      mappedType = waitPlan.kind;
    }
    nodeTypeById.set(id, mappedType);
    if (lower === '@n8n/n8n-nodes-langchain.agent' && planAgentOutputSchema(aiSubNodesByAgent.get(node.name)?.parsers ?? []).schema) {
      structuredAgentIds.add(id);
    }
    if (lower === 'n8n-nodes-base.httprequest' && mappedType === 'http_request' && isFullResponseHttp(node.parameters)) fullResponseHttpIds.add(id);
    if (mappedType === 'switch') {
      switchPlansById.set(id, planSwitch(node.parameters));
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
    const provider = own(SAAS_TRIGGER_PROVIDER_MAP, tLower);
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
          const rawLabel = typeof field.fieldLabel === 'string' ? field.fieldLabel.trim() : '';
          const label = (contentHoldsRawSecret(rawLabel) ? '' : rawLabel.slice(0, 80)) || `Field ${idx + 1}`;
          const safeName = toSafeNodeId(label, usedFormFieldNames);
          if (rawLabel) formFieldByRawKey.set(rawLabel, safeName);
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
        title: typeof triggerRaw.parameters.formTitle === 'string' && triggerRaw.parameters.formTitle.trim() && !contentHoldsRawSecret(triggerRaw.parameters.formTitle)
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
  const hasProviderDeliveryIdentity =
    trigger.type === 'form' || trigger.type === 'chat' || (trigger.type === 'webhook' && typeof trigger.provider === 'string');
  const skipPayloadDigest = hasProviderDeliveryIdentity || trigger.type === 'schedule' || trigger.type === 'poll';

  const rawOutgoing = new Map<string, Array<{ port: string; to: string }>>();
  const rawEdgeKeys = new Set<string>();
  const rawConnections = isRecord(rawWorkflow.connections) ? rawWorkflow.connections : {};
  for (const [rawFromName, connSpec] of Object.entries(rawConnections)) {
    const fromName = nodeNameFor(rawFromName);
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
        const plan = switchPlansById.get(fromId);
        const ports = plan?.ports ?? [];
        if (plan?.structured) {
          if (branchIdx < ports.length) port = ports[branchIdx]!;
          else if (branchIdx === ports.length && plan.fallbackExtra) port = 'default';
          else continue;
        } else {
          port = ports[branchIdx] ?? 'default';
        }
      } else if (fromType === 'for_each') {
        const modern = (rawByName.get(fromName)?.typeVersion ?? 1) >= 3;
        const bodyIdx = modern ? 1 : 0;
        const doneIdx = modern ? 0 : 1;
        if (branchIdx === bodyIdx) port = 'item';
        else if (branchIdx === doneIdx) port = 'after_loop';
        else continue;
      } else if (fromType === 'hold_until') {
        port = branchIdx === 0 ? 'matched' : 'timeout';
      }
      for (const target of branchOutputs) {
        if (!isRecord(target) || typeof target.node !== 'string') continue;
        const toId = nameToId.get(nodeNameFor(target.node));
        if (!toId || toId === triggerId || toId === fromId) continue;
        const holdLimited = fromType === 'hold_until' && limitedWaitSource(rawByName.get(fromName)?.parameters ?? {}).limited;
        const explicitTimeout = connSpec.main.slice(1).some(branch => Array.isArray(branch) && branch.length > 0);
        const ports = fromType === 'hold_until' && branchIdx === 0 ? (holdLimited && !explicitTimeout ? ['matched', 'timeout'] : ['matched']) : [port];
        for (const edgePort of ports) {
          const key = `${fromId}:${edgePort}:${toId}`;
          if (rawEdgeKeys.has(key)) continue;
          rawEdgeKeys.add(key);
          const list = rawOutgoing.get(fromId) ?? [];
          list.push({ port: edgePort, to: toId });
          rawOutgoing.set(fromId, list);
        }
      }
    }
  }

  const edges: Array<{ from: string; port: string; to: string }> = [];
  const edgeKeys = new Set<string>();
  const visited = new Set<string>();
  const onStack = new Set<string>();
  let droppedCycles = 0;
  const loopBackTargets = new Set<string>();

  const dfsBuildDag = (current: string) => {
    visited.add(current);
    onStack.add(current);
    for (const outEdge of rawOutgoing.get(current) ?? []) {
      if (onStack.has(outEdge.to)) {
        droppedCycles += 1;
        if (nodeTypeById.get(outEdge.to) === 'for_each') {
          loopBackTargets.add(outEdge.to);
          warnings.push({
            nodeId: current,
            code: 'N8N_LOOP_FLATTENED',
            message: `Flattened n8n loop-back edge ${current} to for_each ${outEdge.to}; the for_each node iterates its body once per item without a cycle edge.`,
          });
        } else {
          warnings.push({
            nodeId: current,
            code: 'N8N_CYCLE_DROPPED',
            message: `Dropped cyclic edge ${current} to ${outEdge.to}; use a for_each node for bounded loops.`,
          });
        }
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

  const unlimitedHoldIds = new Set<string>();
  for (const rawNode of rawNodes) {
    const id = nameToId.get(rawNode.name);
    if (id && nodeTypeById.get(id) === 'hold_until' && !limitedWaitSource(rawNode.parameters).limited) unlimitedHoldIds.add(id);
  }
  const requiredPorts = (nodeId: string): readonly string[] => {
    const type = nodeTypeById.get(nodeId);
    if (type === 'branch') return ['true', 'false'];
    if (type === 'switch') {
      const plan = switchPlansById.get(nodeId);
      const ports = plan?.ports ?? [];
      return plan?.structured && plan.fallbackExtra ? [...ports, 'default'] : ports;
    }
    if (type === 'hold_until') return unlimitedHoldIds.has(nodeId) ? ['matched'] : ['matched', 'timeout'];
    if (type === 'for_each') return ['after_loop'];
    return ['out'];
  };
  const switchDropsUnmatched = (nodeId: string): boolean => {
    if (nodeTypeById.get(nodeId) !== 'switch') return false;
    const plan = switchPlansById.get(nodeId);
    return !(plan?.structured && plan.fallbackExtra);
  };
  const loopBodyAlwaysLoopsBack = (loopId: string, droppingSwitches: Set<string>, internalCycles: Set<string>): boolean => {
    const memo = new Map<string, boolean>();
    const returns = (nodeId: string, active: Set<string>): boolean => {
      if (nodeId === loopId) return true;
      const known = memo.get(nodeId);
      if (known !== undefined) return known;
      if (active.has(nodeId)) {
        internalCycles.add(nodeId);
        return false;
      }
      if (switchDropsUnmatched(nodeId)) {
        droppingSwitches.add(nodeId);
        memo.set(nodeId, false);
        return false;
      }
      active.add(nodeId);
      const outgoing = rawOutgoing.get(nodeId) ?? [];
      const result = requiredPorts(nodeId).every(port => {
        const targets = outgoing.filter(edge => edge.port === port);
        return targets.length > 0 && targets.every(edge => returns(edge.to, active));
      });
      active.delete(nodeId);
      memo.set(nodeId, result);
      return result;
    };
    const bodyTargets = (rawOutgoing.get(loopId) ?? []).filter(edge => edge.port === 'item');
    return bodyTargets.length > 0 && bodyTargets.map(edge => returns(edge.to, new Set<string>())).every(Boolean);
  };

  const reachableFromTrigger = new Set<string>(visited);
  const reachableActionRawNodes: RawN8nNode[] = [];
  for (const rawNode of actionRawNodes) {
    const id = nameToId.get(rawNode.name)!;
    if (reachableFromTrigger.has(id)) {
      reachableActionRawNodes.push(rawNode);
    } else if (consumedAiNames.has(rawNode.name)) {
      continue;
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

  const loopOfNode = new Map<string, string>();
  for (const [loopId, loopType] of nodeTypeById) {
    if (loopType !== 'for_each') continue;
    const pending = edges.filter(edge => edge.from === loopId && edge.port === 'item').map(edge => edge.to);
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (current === loopId || loopOfNode.has(current)) continue;
      loopOfNode.set(current, loopId);
      const isNestedLoop = nodeTypeById.get(current) === 'for_each';
      for (const edge of edges) if (edge.from === current && !(isNestedLoop && edge.port === 'item')) pending.push(edge.to);
    }
  }

  const loopDepthOf = (startId: string): number => {
    const seen = new Set<string>();
    let depth = 0;
    let cursor = loopOfNode.get(startId);
    while (cursor !== undefined && !seen.has(cursor)) {
      seen.add(cursor);
      depth += 1;
      cursor = loopOfNode.get(cursor);
    }
    return depth;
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

  interface HttpFieldPlan {
    readonly id: string;
    readonly path: string;
    readonly root: boolean;
  }
  const httpExtracts = new Map<string, Map<string, HttpFieldPlan>>();
  const httpWholeExtracts = new Map<string, string>();
  let httpForwardDepth = 0;
  const httpBodyExtracts = new Map<string, string>();
  const httpRouteExtracts = new Map<string, Map<string, { readonly id: string; readonly path: string }>>();
  let routingDepth = 0;
  const httpExtractRef = (httpId: string, fullPath: string): string => {
    if (routingDepth > 0 && fullPath !== `steps.${httpId}.output.body`) {
      let routes = httpRouteExtracts.get(httpId);
      if (routes === undefined) {
        routes = new Map();
        httpRouteExtracts.set(httpId, routes);
      }
      let route = routes.get(fullPath);
      if (route === undefined) {
        route = { id: toSafeNodeId(`${httpId}_route`, usedIds), path: fullPath };
        routes.set(fullPath, route);
      }
      return `steps.${route.id}.output.v`;
    }
    if (fullPath === `steps.${httpId}.output.body`) {
      let bodyId = httpBodyExtracts.get(httpId);
      if (bodyId === undefined) {
        bodyId = toSafeNodeId(`${httpId}_body`, usedIds);
        httpBodyExtracts.set(httpId, bodyId);
      }
      return `steps.${bodyId}.output`;
    }
    let fields = httpExtracts.get(httpId);
    if (fields === undefined) {
      fields = new Map<string, HttpFieldPlan>();
      httpExtracts.set(httpId, fields);
    }
    const root = httpForwardDepth > 0;
    const fieldKey = root ? `${fullPath}\u0000root` : fullPath;
    let field = fields.get(fieldKey);
    if (field === undefined) {
      field = { id: toSafeNodeId(`${httpId}_f${fields.size}`, usedIds), path: fullPath, root };
      fields.set(fieldKey, field);
    }
    return root ? `steps.${field.id}.output` : `steps.${field.id}.output.v`;
  };

  interface HoldResolvePlan {
    readonly holdId: string;
    readonly matchedId: string;
    readonly timeoutId: string;
    readonly resolvedId: string;
    readonly preWaitExpr: string;
    readonly fields: Map<string, { key: string; matchedExpr: string; timeoutExpr: string; combined: string }>;
    whole: boolean;
  }
  const holdResolvePlans = new Map<string, HoldResolvePlan>();
  const holdPortReach = (holdId: string, consumerId: string | undefined): 'matched' | 'timeout' | 'both' => {
    if (consumerId === undefined) return 'both';
    const reach = (port: string): Set<string> => {
      const seen = new Set<string>();
      const queue = edges.filter(edge => edge.from === holdId && edge.port === port).map(edge => edge.to);
      while (queue.length > 0) {
        const next = queue.pop()!;
        if (seen.has(next)) continue;
        seen.add(next);
        for (const edge of edges) if (edge.from === next) queue.push(edge.to);
      }
      return seen;
    };
    const viaMatched = reach('matched').has(consumerId);
    const viaTimeout = reach('timeout').has(consumerId);
    if (viaMatched && !viaTimeout) return 'matched';
    if (viaTimeout && !viaMatched) return 'timeout';
    return 'both';
  };
  const holdPortsConverge = (holdId: string): boolean => {
    const targets = (port: string): string => JSON.stringify(edges.filter(edge => edge.from === holdId && edge.port === port).map(edge => edge.to).sort());
    return targets('matched') === targets('timeout');
  };

  const resolveSourceExpr = (
    sourceId: string,
    rawSegments: string,
    leadingBracketKey?: string,
    consumerId?: string,
  ): string | null => {
    if (sourceId === triggerId) {
      return resolveTriggerPath(rawSegments, leadingBracketKey);
    }
    const combined = leadingBracketKey
      ? toSafePathSegments(rawSegments ? `${leadingBracketKey}.${rawSegments}` : leadingBracketKey)
      : rawSegments;
    if (combined === null) return null;
    if (consumerId !== undefined && nodeTypeById.get(sourceId) === 'for_each' && loopOfNode.get(consumerId) === sourceId) {
      const loopPath = combined ? `loop.item.${combined}` : 'loop.item';
      return isValidKernelPath(loopPath) ? loopPath : null;
    }
    if (consumerId !== undefined && nodeTypeById.get(sourceId) === 'for_each') {
      if (!doneConsumerIds.has(consumerId)) {
        doneConsumerIds.add(consumerId);
        pushImportError(
          'N8N_SPLIT_IN_BATCHES_DONE_UNSUPPORTED',
          `$.nodes.${consumerId}`,
          `Node "${consumerId}" consumes the completion branch of Split In Batches "${sourceId}"; n8n emits every processed item there and runs downstream nodes per item, while for_each cannot reproduce that cardinality, so it was replaced with a noop placeholder and the nodes after it were disconnected. Move the node into the loop body or aggregate the items explicitly.`,
          undefined,
          consumerId,
        );
      }
      return null;
    }
    if (nodeTypeById.get(sourceId) === 'hold_until') {
      const held = combined ? `steps.${sourceId}.output.payload.${combined}` : `steps.${sourceId}.output.payload`;
      if (!isValidKernelPath(held)) return null;
      if (unlimitedHoldIds.has(sourceId)) return held;
      const reach = holdPortReach(sourceId, consumerId);
      if (reach === 'matched') return held;
      const preWaitSource = resolveDataSourceId((incomingFrom.get(sourceId) ?? [])[0]);
      if (reach === 'timeout') return resolveSourceExpr(preWaitSource, rawSegments, leadingBracketKey, sourceId);
      if (!holdPortsConverge(sourceId)) return null;
      const planKey = routingDepth > 0 && combined ? `${sourceId}\u0000route` : sourceId;
      let plan = holdResolvePlans.get(planKey);
      if (plan === undefined) {
        const preWaitExpr = resolveSourceExpr(preWaitSource, '', undefined, sourceId);
        if (preWaitExpr === null) return null;
        plan = {
          holdId: sourceId,
          matchedId: toSafeNodeId(`${sourceId}_matched_payload`, usedIds),
          timeoutId: toSafeNodeId(`${sourceId}_timeout_payload`, usedIds),
          resolvedId: toSafeNodeId(`${sourceId}_resolved`, usedIds),
          preWaitExpr,
          fields: new Map(),
          whole: false,
        };
        holdResolvePlans.set(planKey, plan);
      }
      if (!combined) {
        plan.whole = true;
        return `steps.${plan.resolvedId}.output`;
      }
      let field = plan.fields.get(combined);
      if (field === undefined) {
        const timeoutExpr = resolveSourceExpr(preWaitSource, rawSegments, leadingBracketKey, sourceId);
        if (timeoutExpr === null) return null;
        field = { key: `f${plan.fields.size}`, matchedExpr: held, timeoutExpr, combined };
        plan.fields.set(combined, field);
      }
      const resolved = `steps.${plan.resolvedId}.output.${field.key}`;
      return isValidKernelPath(resolved) ? resolved : null;
    }
    const scalarKeys = scalarAggregateOutputKeys.get(sourceId);
    if (scalarKeys) {
      if (!combined || scalarKeys.has(combined)) {
        return `steps.${sourceId}.output`;
      }
      return null;
    }
    if (fullResponseHttpIds.has(sourceId)) {
      if (!combined) {
        let wholeId = httpWholeExtracts.get(sourceId);
        if (wholeId === undefined) {
          wholeId = toSafeNodeId(`${sourceId}_full`, usedIds);
          httpWholeExtracts.set(sourceId, wholeId);
        }
        return `steps.${wholeId}.output`;
      }
      const [head = '', ...tail] = combined.split('.');
      const rest = tail.length > 0 ? `.${tail.join('.')}` : '';
      const mapped = head === 'statusCode' && tail.length === 0
        ? `steps.${sourceId}.output.status`
        : head === 'body' || head === 'headers' || head.startsWith('body[') || head.startsWith('headers[')
          ? `steps.${sourceId}.output.${head}${rest}`
          : null;
      if (mapped === null || !isValidKernelPath(mapped)) return null;
      return httpExtractRef(sourceId, mapped);
    }
    if (structuredAgentIds.has(sourceId)) {
      const structuredMatch = /^output(?:\.(.+)|(\[.+))?$/.exec(combined);
      if (structuredMatch) {
        const rest = structuredMatch[1] !== undefined ? `.${structuredMatch[1]}` : (structuredMatch[2] ?? '');
        const structured = `steps.${sourceId}.output${rest}`;
        return isValidKernelPath(structured) ? structured : null;
      }
    }
    if (nodeTypeById.get(sourceId) === 'agent' && !structuredAgentIds.has(sourceId)) {
      if (!combined) return `steps.${sourceId}.output`;
      if (combined === 'output') return `steps.${sourceId}.output.summary`;
      const consumer = consumerId ?? sourceId;
      pushImportError(
        'N8N_AGENT_OUTPUT_FIELD_UNKNOWN',
        `$.nodes.${consumer}`,
        `Node "${consumer}" reads "$json.${safeLabel(combined)}" from agent "${sourceId}", which has no structured output parser; its output is only { summary: string }, so use $json.output or add a structured output parser that declares the field.`,
      );
      return null;
    }
    const outputRoot = nodeTypeById.get(sourceId) === 'http_request' ? `steps.${sourceId}.output.body` : `steps.${sourceId}.output`;
    const full = combined ? `${outputRoot}.${combined}` : outputRoot;
    if (!isValidKernelPath(full)) return null;
    return nodeTypeById.get(sourceId) === 'http_request' ? httpExtractRef(sourceId, full) : full;
  };

  const arrayConsumerExtracts = new Map<string, { readonly id: string; readonly httpId: string }>();
  const resolveDataSourceBase = (currentNodeId: string): string => {
    const parent = (incomingFrom.get(currentNodeId) ?? [])[0];
    const sourceId = resolveDataSourceId(parent);
    if (
      nodeTypeById.get(sourceId) === 'http_request' &&
      !fullResponseHttpIds.has(sourceId) &&
      ARRAY_BODY_NODE_TYPES.has(nodeTypeById.get(currentNodeId) ?? '')
    ) {
      let extract = arrayConsumerExtracts.get(currentNodeId);
      if (extract === undefined) {
        extract = { id: toSafeNodeId(`${currentNodeId}_items`, usedIds), httpId: sourceId };
        arrayConsumerExtracts.set(currentNodeId, extract);
      }
      return `steps.${extract.id}.output`;
    }
    return resolveSourceExpr(sourceId, '', undefined, currentNodeId) ?? 'trigger';
  };

  let translatedExpressions = 0;
  let payloadDigestId: string | undefined;
  const holdKeyIds = Object.create(null) as Record<string, string>;
  const loopItemsExtractIds = Object.create(null) as Record<string, string>;
  const doneConsumerIds = new Set<string>();
  const loopItemsSourceIds = Object.create(null) as Record<string, string>;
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
        const expr = resolveSourceExpr(sourceId, segs, leadingBracket, currentNodeId);
        if (expr) {
          translatedExpressions += 1;
          return { $expr: expr };
        }
      }
    }

    const namedNodeMatch =
      /^\$\(\s*['"]([^'"]+)['"]\s*\)\.(item|first\(\))\.json(?:\.([A-Za-z0-9_.\[\]'"]+)|\[['"]([^'"]+)['"]\](?:\.([A-Za-z0-9_.\[\]'"]+))?)?$/.exec(exprBody) ??
      /^\$node\[['"]([^'"]+)['"]\]\.json(?:\.([A-Za-z0-9_.\[\]'"]+)|\[['"]([^'"]+)['"]\](?:\.([A-Za-z0-9_.\[\]'"]+))?)?$/.exec(exprBody);
    if (namedNodeMatch) {
      const accessorOffset = namedNodeMatch[0].startsWith('$(') ? 1 : 0;
      const targetName = nodeNameFor(namedNodeMatch[1]!);
      const targetId = nameToId.get(targetName);
      const leadingBracket = namedNodeMatch[3 + accessorOffset];
      const rawTail = leadingBracket ? (namedNodeMatch[4 + accessorOffset] ?? '') : (namedNodeMatch[2 + accessorOffset] ?? '');
      const segs = rawTail ? toSafePathSegments(rawTail) : '';
      if (targetId && segs !== null) {
        const resolvedId = resolveDataSourceId(targetId);
        if (accessorOffset === 1 && namedNodeMatch[2] === 'first()' && nodeTypeById.get(resolvedId) === 'for_each' && loopOfNode.get(currentNodeId) === resolvedId) {
          pushImportError(
            'N8N_LOOP_FIRST_UNSUPPORTED',
            `$.nodes.${currentNodeId}`,
            `Node "${currentNodeId}" reads $('${targetName}').first() inside its own Split In Batches loop; first() is the first item of the current batch, not the current item, and has no exact for_each equivalent. Use $('${targetName}').item or $json for the current item.`,
          );
          return value.replace(/^=+/, '');
        }
        const expr = resolveSourceExpr(resolvedId, segs, leadingBracket, currentNodeId);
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
    routingDepth += 1;
    try {
      return translateBranchConditionInner(cond, nodeName, nodeId, inheritedCaseInsensitive);
    } finally {
      routingDepth -= 1;
    }
  };

  const translateBranchConditionInner = (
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
    const rawOpName = typeof opSpec?.operation === 'string' && opSpec.operation.trim() !== ''
      ? opSpec.operation
      : typeof cond.operation === 'string' && cond.operation.trim() !== ''
        ? cond.operation
        : '';
    if (rawOpName === '') {
      pushImportError(
        'N8N_CONDITION_OPERATOR_INVALID',
        `$.nodes.${nodeId}.condition`,
        `Branch "${nodeName}" has a condition with a missing or empty operator.operation; it cannot be translated faithfully, so the node was not imported as a live router.`,
        nodeName,
        nodeId,
      );
      return { op: 'exists', path: leftPath, value: true };
    }
    const opName = rawOpName;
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
        ? `Branch "${nodeName}" compares against a dynamic right-hand expression for "${safeLabel(opName)}"; compute the boolean in a code node before branching.`
        : `Branch "${nodeName}" comparison "${safeLabel(`${opType ? `${opType}.` : ''}${opName}`)}" cannot be represented exactly as a static filter; replace with a code node or edit in Studio.`,
      nodeName,
      nodeId,
    );
    return { op: 'exists', path: leftPath, value: true };
  };

  const buildConditionFilter = (
    condObj: RecordValue | null,
    combinatorFallback: 'and' | 'or',
    ignoreCase: boolean,
    nodeName: string,
    nodeId: string,
    tracker?: { invalid: boolean },
  ): RecordValue => {
    const errorsBefore = importErrorFindings.length;
    const inheritedCaseInsensitive =
      (isRecord(condObj?.options) && condObj.options.caseSensitive === false) || ignoreCase;
    const condList: RecordValue[] = [];
    let unsupportedLegacyBucket = false;
    if (condObj && Array.isArray(condObj.conditions)) {
      for (const item of condObj.conditions) {
        if (isRecord(item)) condList.push(item);
        else {
          pushImportError(
            'N8N_IF_CONDITION_INVALID',
            `$.nodes.${nodeId}.condition`,
            `Branch "${nodeName}" has a malformed condition entry; dropping it would change routing, so the node was not imported.`,
            nodeName,
            nodeId,
          );
        }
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
            `Branch "${nodeName}" uses unsupported legacy condition type "${safeLabel(bucket)}"; replace with a code node or edit in Studio.`,
            nodeName,
            nodeId,
          );
          continue;
        }
        for (const item of entries) {
          if (!isRecord(item)) {
            pushImportError(
              'N8N_IF_CONDITION_INVALID',
              `$.nodes.${nodeId}.condition`,
              `Branch "${nodeName}" has a malformed condition entry; dropping it would change routing, so the node was not imported.`,
              nodeName,
              nodeId,
            );
            continue;
          }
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
        `Branch "${nodeName}" has no translatable conditions; configure the branch filter in Studio.`,
        nodeName,
        nodeId,
      );
    }
    const combinator = condObj?.combinator === 'or' ? 'or' : combinatorFallback;
    const translatedConds = condList.map(c =>
      translateBranchCondition(c, nodeName, nodeId, inheritedCaseInsensitive),
    );
    const filter: RecordValue =
      translatedConds.length === 0
        ? { op: 'exists', path: 'trigger', value: true }
        : translatedConds.length === 1
          ? translatedConds[0]!
          : { op: combinator, children: translatedConds };
    if (tracker && importErrorFindings.length > errorsBefore) tracker.invalid = true;
    return filter;
  };

  let mappedNodes = triggerRaw ? 1 : 0;
  let fallbackNodes = 0;
  const convertedNodes: RecordValue[] = [];
  const rejectedLoopIds = new Set<string>();
  const severedNodeIds = new Set<string>();
  const upstreamItemBound = (sourceId: string): number => {
    const seen = new Set<string>();
    let cursor = sourceId;
    while (!seen.has(cursor)) {
      seen.add(cursor);
      const type = nodeTypeById.get(cursor);
      if (type === 'limit') {
        const limitNode = reachableActionRawNodes.find(candidate => nameToId.get(candidate.name) === cursor);
        return limitNode === undefined ? Number.POSITIVE_INFINITY : limitNodeMaxItems(limitNode.parameters);
      }
      if (type !== 'sort' && type !== 'dedupe') break;
      cursor = resolveDataSourceId((incomingFrom.get(cursor) ?? [])[0]);
    }
    return Number.POSITIVE_INFINITY;
  };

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
      const ifTracker = { invalid: false };
      const filter = buildConditionFilter(
        condObj,
        params.combineOperation === 'any' ? 'or' : 'and',
        isRecord(params.options) && params.options.ignoreCase === true,
        rawNode.name,
        nodeId,
        ifTracker,
      );
      if (ifTracker.invalid) {
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = { id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } };
      } else {
        converted = { id: nodeId, type: 'branch', title: rawNode.name, condition: filter };
      }
    } else if (lower === 'n8n-nodes-base.switch') {
      mappedNodes += 1;
      const plan = switchPlansById.get(nodeId) ?? planSwitch(params);
      const switchOptions = isRecord(params.options) ? params.options : {};
      if (plan.malformed) {
        pushImportError(
          'N8N_SWITCH_RULE_MALFORMED',
          `$.nodes.${nodeId}.cases`,
          `Switch "${rawNode.name}" has a malformed rule entry; dropping it would shift later output ports and misroute connections, so the node was not imported.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = { id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } };
      } else if (plan.structured) {
        const allMatching = switchOptions.allMatchingOutputs === true;
        const conditionTracker = { invalid: false };
        const cases: RecordValue[] = plan.rules.map((rule, idx) => ({
          port: plan.ports[idx]!,
          condition: buildConditionFilter(
            isRecord(rule.conditions) ? rule.conditions : null,
            'and',
            switchOptions.ignoreCase === true,
            rawNode.name,
            nodeId,
            conditionTracker,
          ),
        }));
        let unsupportedMode = false;
        const overflow = isRecord(params.rules) && Array.isArray(params.rules.values) && params.rules.values.length > MAX_SWITCH_RULES;
        if (overflow) {
          unsupportedMode = true;
          pushImportError(
            'N8N_SWITCH_RULES_UNSUPPORTED',
            `$.nodes.${nodeId}.cases`,
            `Switch "${rawNode.name}" defines more than ${MAX_SWITCH_RULES} rules; split it into several switch nodes.`,
            rawNode.name,
            nodeId,
          );
        }
        if (allMatching) {
          unsupportedMode = true;
          pushImportError(
            'N8N_SWITCH_ALL_MATCHING_UNSUPPORTED',
            `$.nodes.${nodeId}.cases`,
            `Switch "${rawNode.name}" sends items to every matching output; Archway switch routes to the first matching case only. Use parallel branches for fan-out.`,
            rawNode.name,
            nodeId,
          );
        }
        const fallback = switchOptions.fallbackOutput;
        if (fallback !== undefined && fallback !== 'none' && fallback !== 'extra') {
          unsupportedMode = true;
          pushImportError(
            'N8N_SWITCH_FALLBACK_UNSUPPORTED',
            `$.nodes.${nodeId}.cases`,
            `Switch "${rawNode.name}" routes unmatched items to rule output "${String(fallback)}"; connect the default port explicitly in Studio.`,
            rawNode.name,
            nodeId,
          );
        }
        if (conditionTracker.invalid || unsupportedMode) {
          if (conditionTracker.invalid) pushImportError(
            'N8N_SWITCH_CONDITION_INVALID',
            `$.nodes.${nodeId}.cases`,
            `Switch "${rawNode.name}" has a malformed or unsupported condition inside a rule; keeping the remaining sibling conditions would route on a partial match, so it was replaced with a noop placeholder and its outgoing connections were disconnected.`,
            rawNode.name,
            nodeId,
          );
          mappedNodes -= 1;
          fallbackNodes += 1;
          severedNodeIds.add(nodeId);
          converted = { id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } };
        } else {
          converted = { id: nodeId, type: 'switch', title: rawNode.name, cases };
        }
      } else if (params.mode === 'expression') {
        pushImportError(
          'N8N_SWITCH_EXPRESSION_UNSUPPORTED',
          `$.nodes.${nodeId}.cases`,
          `Switch "${rawNode.name}" selects its output with a dynamic expression that cannot be translated to static case predicates; it was replaced with a noop placeholder and its outgoing connections were disconnected so no output runs by default.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = { id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } };
      } else {
        pushImportError(
          'N8N_SWITCH_UNSUPPORTED',
          `$.nodes.${nodeId}.cases`,
          `Switch "${rawNode.name}" has no supported rules.values entries, and placeholder cases would route every item to every output; it was replaced with a noop placeholder and its outgoing connections were disconnected.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = { id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } };
      }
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
        if (!isSecretField(item.name, translated)) {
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
      const codeHoldsSecret = contentHoldsRawSecret(rawJs);
      const safeCode =
        codeHoldsSecret
          ? 'export default function run(input) {\n  return input;\n}'
          : `export default function run(input) {\n  const $json = input;\n  ${rawJs.trim()}\n}`;
      if (codeHoldsSecret) {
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
            : null;
      let url: string | RecordValue = HTTP_URL_PLACEHOLDER;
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
        const sensitiveQueryEntries: Array<readonly [string, string]> = [];
        for (const [k, v] of parsedUrl.searchParams.entries()) {
          if (isSecretQueryField(k, v)) {
            sensitiveQueryEntries.push([k, v]);
          }
        }
        const warnedKeys = new Set<string>();
        for (const [k, v] of sensitiveQueryEntries) {
          parsedUrl.searchParams.delete(k, v);
          strippedCredentials += 1;
          if (!warnedKeys.has(k)) {
            warnedKeys.add(k);
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
              message: `Stripped sensitive URL query param "${safeLabel(k)}" on "${rawNode.name}". Configure $secretRef in Studio.`,
            });
          }
        }
        const cleanedUrl = parsedUrl.toString();
        if (!contentHoldsRawSecret(cleanedUrl)) {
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
      let urlPreserved = url !== HTTP_URL_PLACEHOLDER;
      if (!urlPreserved) {
        if (!hasInlineTemplate) {
          pushImportError(
            'N8N_HTTP_URL_UNSUPPORTED',
            `$.nodes.${nodeId}.url`,
            `HTTP request "${rawNode.name}" has a missing, invalid or unconvertible URL; it was replaced with a noop placeholder and no credentials were attached. Configure the destination URL and authentication in Studio.`,
            rawNode.name,
            nodeId,
          );
        }
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_HTTP_URL_PLACEHOLDER',
          message: `HTTP request "${rawNode.name}" converted to a noop placeholder because its destination URL could not be preserved.`,
        });
      }
      const authCredentialType = httpAuthCredentialType(params) ?? 'predefinedCredential';
      let authPlan: HttpAuthPlan = { kind: 'none' };
      const attachesSecretHeader = planHttpAuth(params, connectProfileSlug, 'probe').kind === 'header';
      const templateHostDynamic =
        hasInlineTemplate && !/^https?:\/\/[^\/\\?#\s@{}]+(?:[\/?#]|$)/i.test(rawParamUrl.replace(/^=+/, '').trim());
      if (!urlPreserved && attachesSecretHeader && templateHostDynamic) {
        authPlan = {
          kind: 'unsupported',
          code: 'N8N_HTTP_DYNAMIC_HOST_SECRET_FORBIDDEN',
          guidance: DYNAMIC_HOST_SECRET_GUIDANCE,
        };
      }
      if (urlPreserved) {
        let destinationHost: string | null = null;
        if (typeof url === 'string') {
          try {
            destinationHost = new URL(url).hostname.toLowerCase() || null;
          } catch {
            destinationHost = null;
          }
        }
        const credKey = credentialIdentityKey(rawNode, authCredentialType, nodeId, slug, destinationHost);
        authPlan =
          attachesSecretHeader && !hasLiteralUrlHost(url)
            ? {
                kind: 'unsupported',
                code: 'N8N_HTTP_DYNAMIC_HOST_SECRET_FORBIDDEN',
                guidance: DYNAMIC_HOST_SECRET_GUIDANCE,
              }
            : credKey === null && attachesSecretHeader
            ? {
                kind: 'unsupported',
                code: 'N8N_HTTP_CREDENTIAL_AMBIGUOUS',
                guidance: 'The node names no credential id or name and its destination host is dynamic, so a shared secret reference cannot be scoped to one destination; select the credential and a fixed destination host in Studio.',
              }
            : planHttpAuth(params, connectProfileSlug, credKey ?? 'probe');
      }
      if (authPlan.kind === 'header' && isCleartextHttpUrl(url)) {
        authPlan = {
          kind: 'unsupported',
          code: 'N8N_HTTP_INSECURE_SECRET_URL',
          guidance: 'A secret reference cannot be attached to a cleartext http:// destination; switch the endpoint to https:// before binding credentials.',
        };
      }
      if (authPlan.kind === 'unsupported') {
        urlPreserved = false;
        severedNodeIds.add(nodeId);
      }

      const headersOut: RecordValue = {};
      let promotedIdempotencyKey: RecordValue | undefined;
      if (params.sendHeaders === true && isRecord(params.headerParameters) && Array.isArray(params.headerParameters.parameters)) {
        for (const entry of params.headerParameters.parameters) {
          if (!isRecord(entry) || typeof entry.name !== 'string') continue;
          const hName = entry.name.trim();
          if (!hName || FORBIDDEN_KEYS.has(hName)) continue;
          if (!VALID_HTTP_HEADER_RE.test(hName)) {
            const rawVal = translateExpressionValue(entry.value, nodeId);
            if (isSecretHeaderField(hName, rawVal)) strippedCredentials += 1;
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_HTTP_INVALID_HEADER_NAME',
              message: `Skipped invalid HTTP header "${safeLabel(hName)}" on "${rawNode.name}". Review the step headers in Studio.`,
            });
            continue;
          }
          if (!isReadOnly && hName.toLowerCase() === 'idempotency-key') {
            const candidateKey = translateExpressionValue(entry.value, nodeId);
            if (isRecord(candidateKey) && typeof candidateKey.$expr === 'string' && !valueHoldsRawSecret(candidateKey)) {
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
          if (isSecretHeaderField(hName, hVal)) {
            strippedCredentials += 1;
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
              message: `Stripped sensitive HTTP header "${safeLabel(hName)}" on "${rawNode.name}". Configure $secretRef in Studio.`,
            });
            continue;
          }
          if (typeof hVal === 'string' || (isRecord(hVal) && typeof hVal.$expr === 'string')) {
            headersOut[hName] = hVal;
          }
        }
      }

      if (authPlan.kind === 'header') {
        for (const existing of Object.keys(headersOut)) {
          if (existing.toLowerCase() === authPlan.header.toLowerCase()) delete headersOut[existing];
        }
        headersOut[authPlan.header] = authPlan.value;
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_HTTP_AUTH_MAPPED',
          message: `HTTP request "${rawNode.name}" authentication mapped to a $secretRef header. ${authPlan.guidance}`,
        });
      } else if (authPlan.kind === 'unsupported') {
        pushImportError(
          authPlan.code ?? 'N8N_HTTP_AUTH_UNSUPPORTED',
          `$.nodes.${nodeId}.headers`,
          `HTTP request "${rawNode.name}" uses credentials that cannot be expressed as a secret-free header. ${authPlan.guidance}`,
          rawNode.name,
          nodeId,
        );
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
                  if (isSecretQueryField(qName, rawQVal)) {
                    strippedCredentials += 1;
                    warnings.push({
                      nodeName: rawNode.name,
                      nodeId,
                      code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
                      message: `Stripped sensitive HTTP query param "${safeLabel(qName)}" on "${rawNode.name}".`,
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
            if (isSecretQueryField(qName, qVal)) {
              strippedCredentials += 1;
              warnings.push({
                nodeName: rawNode.name,
                nodeId,
                code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
                message: `Stripped sensitive HTTP query param "${safeLabel(qName)}" on "${rawNode.name}".`,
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
          httpForwardDepth += 1;
          const translatedBody = (() => {
            try {
              return translateExpressionValue(params.jsonBody, nodeId);
            } finally {
              httpForwardDepth -= 1;
            }
          })();
          if (isRecord(translatedBody) && typeof translatedBody.$expr === 'string') {
            bodyOut = translatedBody;
          } else if (typeof translatedBody === 'string') {
            try {
              const parsedBody: unknown = JSON.parse(translatedBody);
              if (valueHoldsRawSecret(parsedBody) || hasSensitiveKeysDeep(parsedBody)) {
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
            if (isSecretField(bName, bVal)) {
              strippedCredentials += 1;
              warnings.push({
                nodeName: rawNode.name,
                nodeId,
                code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
                message: `Stripped sensitive HTTP body field "${safeLabel(bName)}" on "${rawNode.name}".`,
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

      if (urlPreserved && !isReadOnly && loopDepthOf(nodeId) >= 2) {
        pushImportError(
          'N8N_NESTED_LOOP_WRITE_UNSUPPORTED',
          `$.nodes.${nodeId}.idempotencyKey`,
          `HTTP write "${rawNode.name}" runs inside nested Split In Batches loops, and only the innermost loop.index is available, so its idempotency key would collide across outer iterations; it was replaced with a noop placeholder and the nodes after it were disconnected. Move the write out of the nested loop.`,
          rawNode.name,
          nodeId,
        );
        urlPreserved = false;
        severedNodeIds.add(nodeId);
      }
      if (!urlPreserved) {
        mappedNodes -= 1;
        fallbackNodes += 1;
        converted = { id: nodeId, type: 'noop', title: rawNode.name };
      } else {
        if (!isReadOnly && !promotedIdempotencyKey && !skipPayloadDigest) {
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_HTTP_IDEMPOTENCY_CONTENT_KEY',
            message: loopOfNode.has(nodeId)
              ? `HTTP write "${rawNode.name}" runs on a trigger without a guaranteed delivery id, so its idempotency key falls back to a SHA-256 digest of the trigger payload plus loop.index; identical payloads are deduplicated. Send a stable deliveryId or id on the trigger to key writes per delivery.`
              : `HTTP write "${rawNode.name}" runs on a trigger without a guaranteed delivery id, so its idempotency key falls back to a SHA-256 digest of the trigger payload; identical payloads are deduplicated. Send a stable deliveryId or id on the trigger to key writes per delivery.`,
          });
        }
        const identityRef = skipPayloadDigest
          ? HTTP_WRITE_IDENTITY_FIELDS
          : `steps.${(payloadDigestId ??= toSafeNodeId('idempotency_digest', usedIds))}.output.digest, ${HTTP_WRITE_IDENTITY_FIELDS}`;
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
                    $expr: loopOfNode.has(nodeId)
                      ? `concat('${slug}:${nodeId}:', coalesce(${identityRef}), ':', loop.index)`
                      : `concat('${slug}:${nodeId}:', coalesce(${identityRef}))`,
                  },
              }
            : {}),
        };
      }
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
      converted = {
        id: nodeId,
        type: 'limit',
        title: rawNode.name,
        input: { $expr: resolveDataSourceBase(nodeId) },
        limit: limitNodeMaxItems(params),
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
      const leftBase = resolveSourceExpr(resolveDataSourceId(parents[0]), '', undefined, nodeId) ?? 'trigger';
      const rightBase = parents[1]
        ? (resolveSourceExpr(resolveDataSourceId(parents[1]), '', undefined, nodeId) ?? leftBase)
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
      const waitPlan = waitPlansById.get(nodeId) ?? planWait(params);
      const unsupportedTimeout = waitPlan.kind === 'hold_until' ? unsupportedHoldTimeoutReason(params) : null;
      const invalidWaitParams = waitParamsProblem(params);
      if (invalidWaitParams !== null) {
        pushImportError(
          'N8N_WAIT_UNSUPPORTED',
          `$.nodes.${nodeId}`,
          `n8n Wait "${rawNode.name}" cannot be translated because its ${invalidWaitParams}; substituting a fixed delay would silently change timing, so it was replaced with a noop placeholder and the nodes after it were disconnected.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = { id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } };
      } else if (waitPlan.kind === 'hold_until' && !limitedWaitSource(params).limited) {
        pushImportError(
          'N8N_WAIT_TIMEOUT_REQUIRED',
          `$.nodes.${nodeId}.timeoutSec`,
          `n8n Wait "${rawNode.name}" waits for a ${waitPlan.resume} with no time limit, but hold_until expires after at most ${MAX_HOLD_TIMEOUT_SEC} seconds (7 days) so the imported workflow would silently time out; it was replaced with a noop placeholder and the nodes after it were disconnected. Enable "Limit Wait Time" with an explicit timeout of at most 7 days.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = { id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } };
      } else if (unsupportedTimeout !== null) {
        pushImportError(
          'N8N_WAIT_TIMEOUT_UNSUPPORTED',
          `$.nodes.${nodeId}.timeoutSec`,
          `n8n Wait "${rawNode.name}" limits its ${waitPlan.resume} wait but ${unsupportedTimeout}; it was replaced with a noop placeholder and the nodes after it were disconnected instead of substituting the 7 day maximum hold.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = { id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } };
      } else if (waitPlan.kind === 'hold_until' && requestedHoldTimeoutSec(params) > MAX_HOLD_TIMEOUT_SEC) {
        pushImportError(
          'N8N_WAIT_TIMEOUT_EXCEEDS_MAX',
          `$.nodes.${nodeId}.timeoutSec`,
          `n8n Wait "${rawNode.name}" requests a ${requestedHoldTimeoutSec(params)} second ${waitPlan.resume} timeout, which exceeds the maximum hold_until timeout of ${MAX_HOLD_TIMEOUT_SEC} seconds (7 days); it was replaced with a noop placeholder and the nodes after it were disconnected instead of shortening the wait.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = { id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } };
      } else if (waitPlan.kind === 'hold_until' && loopOfNode.has(nodeId)) {
        pushImportError(
          'N8N_LOOP_HOLD_WAIT_UNSUPPORTED',
          `$.nodes.${nodeId}`,
          `n8n Wait "${rawNode.name}" waits for a ${waitPlan.resume} inside a Split In Batches loop; the loop body runs as a child workflow that does not receive the parent's human-input signals, so the wait would never resume and could only time out. It was replaced with a noop placeholder and the nodes after it were disconnected. Move the wait outside the loop.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = { id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } };
      } else if (waitPlan.kind === 'hold_until') {
        const eventName = `n8n_${waitPlan.resume}_resume_${nodeId}`.slice(0, 120);
        converted = {
          id: nodeId,
          type: 'hold_until',
          title: rawNode.name,
          eventName,
          correlationKey: { $expr: `steps.${(holdKeyIds[nodeId] ??= toSafeNodeId(`${nodeId}_correlation_key`, usedIds))}.output.key` },
          timeoutSec: deriveHoldTimeoutSec(params),
        };
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_WAIT_RESUME_MIGRATION',
          message: `n8n Wait "${rawNode.name}" resumes on a ${waitPlan.resume}; converted to hold_until on event "${eventName}". Deliver that Connections event with the run identity as correlation key to resume, and handle the timeout port.`,
        });
      } else if (waitPlan.resume === 'specificTime') {
        const waitOptions = isRecord(params.options) ? params.options : {};
        const waitZoneCandidates = [params.timezone, waitOptions.timezone, workflowSettings.timezone, options.timezone];
        const waitZone = waitZoneCandidates.find(isValidIanaTimezone)?.trim() ?? null;
        const zoned = normalizeSpecificTime(params.dateTime, waitZone);
        const untilIso = zoned && zoned.ok ? zoned.iso : null;
        const dynamicUntil = isN8nExpressionString(params.dateTime) ? translateExpressionValue(params.dateTime, nodeId) : null;
        if (zoned && !zoned.ok && zoned.reason === 'timezone_required') {
          converted = { id: nodeId, type: 'wait', title: rawNode.name, durationSec: 60 };
          pushImportError(
            'N8N_WAIT_TIMEZONE_AMBIGUOUS',
            `$.nodes.${nodeId}.waitUntil`,
            `n8n Wait "${rawNode.name}" specific time has no UTC offset and no IANA timezone is configured (workflow settings.timezone, node options.timezone or import options.timezone); add an explicit offset or a timezone instead of relying on the host timezone.`,
            rawNode.name,
            nodeId,
          );
        } else if (untilIso) {
          converted = { id: nodeId, type: 'wait', title: rawNode.name, waitUntil: untilIso };
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_WAIT_SPECIFIC_TIME_ABSOLUTE',
            message: `n8n Wait "${rawNode.name}" targets the fixed instant ${untilIso}; a past instant resumes immediately.`,
          });
        } else if (isRecord(dynamicUntil) && typeof dynamicUntil.$expr === 'string') {
          converted = { id: nodeId, type: 'wait', title: rawNode.name, waitUntil: dynamicUntil };
        } else {
          converted = { id: nodeId, type: 'wait', title: rawNode.name, durationSec: 60 };
          pushImportError(
            'N8N_WAIT_TIME_UNSUPPORTED',
            `$.nodes.${nodeId}.waitUntil`,
            `n8n Wait "${rawNode.name}" specific time could not be translated; set waitUntil to an ISO-8601 instant in Studio.`,
            rawNode.name,
            nodeId,
          );
        }
      } else if (mapWaitSeconds(params) > MAX_WAIT_SECONDS) {
        pushImportError(
          'N8N_WAIT_DURATION_EXCEEDS_MAX',
          `$.nodes.${nodeId}.durationSec`,
          `n8n Wait "${rawNode.name}" requests ${mapWaitSeconds(params)} seconds, which exceeds the worker maximum wait of ${MAX_WAIT_SECONDS} seconds (365 days); it was replaced with a noop placeholder and the nodes after it were disconnected instead of shortening the wait.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = { id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } };
      } else {
        converted = { id: nodeId, type: 'wait', title: rawNode.name, durationSec: mapWaitSeconds(params) };
      }
    } else if (lower === 'n8n-nodes-base.splitinbatches') {
      const droppingSwitches = new Set<string>();
      const internalCycles = new Set<string>();
      const hasLoopBack = loopBackTargets.has(nodeId);
      const emptyBody = !(rawOutgoing.get(nodeId) ?? []).some(edge => edge.port === 'item');
      const loopsBackEverywhere = hasLoopBack && !emptyBody && loopBodyAlwaysLoopsBack(nodeId, droppingSwitches, internalCycles);
      const batchOptions = isRecord(params.options) ? params.options : {};
      const rawBatchSize: unknown = params.batchSize;
      const invalidBatchSize =
        rawBatchSize !== undefined &&
        (typeof rawBatchSize !== 'number' || !Number.isInteger(rawBatchSize) || rawBatchSize < 1 || rawBatchSize > 100);
      const unsupportedReset = batchOptions.reset !== undefined && batchOptions.reset !== false;
      if (invalidBatchSize || unsupportedReset) {
        pushImportError(
          'N8N_SPLIT_IN_BATCHES_OPTIONS_UNSUPPORTED',
          `$.nodes.${nodeId}`,
          `Split In Batches "${rawNode.name}" ${invalidBatchSize ? `has a batchSize ${JSON.stringify(rawBatchSize)} that is dynamic, non-integer or outside 1 to 100` : 'enables the reset option'}; ${invalidBatchSize ? 'substituting the default batch size would silently change how items are grouped' : 'for_each cannot restart its iteration'}, so the loop was not imported.`,
          rawNode.name,
          nodeId,
        );
        rejectedLoopIds.add(nodeId);
        fallbackNodes += 1;
        convertedNodes.push({ id: nodeId, type: 'noop', title: rawNode.name });
        continue;
      }
      let bodyUnsupported = false;
      const effectiveBatchSize = typeof rawBatchSize === 'number' ? rawBatchSize : 10;
      for (const [bodyId, bodyLoopId] of loopOfNode) {
        if (bodyLoopId !== nodeId) continue;
        const bodyType = nodeTypeById.get(bodyId);
        if (bodyType === undefined) continue;
        const fedDirectly = (incomingFrom.get(bodyId) ?? []).some(parentId => resolveDataSourceId(parentId) === nodeId);
        if (fedDirectly && ARRAY_BODY_NODE_TYPES.has(bodyType)) {
          pushImportError(
            'N8N_SPLIT_IN_BATCHES_BODY_UNSUPPORTED',
            `$.nodes.${bodyId}`,
            `Node "${bodyId}" (${bodyType}) inside Split In Batches "${rawNode.name}" is fed directly by loop.item, a single object, but ${bodyType} expects an array, so it would fail with DATA_ERROR; the loop was not imported. Move the node after the loop or shape the data before it.`,
            rawNode.name,
            nodeId,
          );
          bodyUnsupported = true;
        }
        if (bodyType === 'wait' && effectiveBatchSize > 1) {
          pushImportError(
            'N8N_SPLIT_IN_BATCHES_BODY_UNSUPPORTED',
            `$.nodes.${bodyId}`,
            `Wait "${bodyId}" inside Split In Batches "${rawNode.name}" with batchSize ${effectiveBatchSize} would run once per item instead of once per batch, multiplying the delay; the loop was not imported. Use batchSize 1 or move the wait out of the loop.`,
            rawNode.name,
            nodeId,
          );
          bodyUnsupported = true;
        }
      }
      const alwaysLoopsBack = loopsBackEverywhere && !bodyUnsupported;
      if (emptyBody) {
        pushImportError(
          'N8N_SPLIT_IN_BATCHES_EMPTY_BODY',
          `$.nodes.${nodeId}`,
          `Split In Batches "${rawNode.name}" has nothing connected to its loop (item) output, so it has no loop body; a loop-back edge from the completion branch does not make it a loop. Connect the loop body to the loop output and return it to the node, or remove the node.`,
          rawNode.name,
          nodeId,
        );
      } else if (hasLoopBack && !loopsBackEverywhere) {
        for (const switchId of droppingSwitches) {
          pushImportError(
            'N8N_SPLIT_IN_BATCHES_SWITCH_FALLBACK_TERMINATES',
            `$.nodes.${switchId}`,
            `Switch "${switchId}" inside Split In Batches "${rawNode.name}" has no routed fallback output (fallbackOutput "none"), so an unmatched item ends the n8n loop instead of returning to it; for_each would keep processing later items and reach the completion branch. Route the fallback output back into the loop or move the Switch after the loop.`,
            rawNode.name,
            nodeId,
          );
        }
        for (const cycleId of internalCycles) {
          pushImportError(
            'N8N_SPLIT_IN_BATCHES_INTERNAL_CYCLE',
            `$.nodes.${cycleId}`,
            `Node "${cycleId}" inside Split In Batches "${rawNode.name}" is part of a cycle that returns to an earlier body node instead of the Split In Batches node (for example a retry branch); for_each bodies must be acyclic, so the loop was not imported. Replace the retry cycle with HTTP retry settings or move it out of the loop.`,
            rawNode.name,
            nodeId,
          );
        }
        if (internalCycles.size === 0) {
          pushImportError(
            'N8N_SPLIT_IN_BATCHES_CONDITIONAL_LOOPBACK',
            `$.nodes.${nodeId}`,
            `Split In Batches "${rawNode.name}" has a loop-body branch that ends without returning to the node (for example an IF or Switch path that exits early); for_each runs every batch through the whole body, so importing it would change behavior. Make every body branch loop back or move the exit after the loop.`,
            rawNode.name,
            nodeId,
          );
        }
      }
      if (!hasLoopBack && !emptyBody) {
        pushImportError(
          'N8N_SPLIT_IN_BATCHES_NO_LOOPBACK',
          `$.nodes.${nodeId}`,
          `Split In Batches "${rawNode.name}" has no loop-back edge into it, so n8n runs only one batch and never reaches the completion branch; importing it as a full for_each would change behavior. Connect the loop body back to the node or remove it.`,
          rawNode.name,
          nodeId,
        );
      }
      if (!alwaysLoopsBack) {
        rejectedLoopIds.add(nodeId);
        fallbackNodes += 1;
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_SPLIT_IN_BATCHES_REPLACED',
          message: `Split In Batches "${rawNode.name}" could not be converted safely and was replaced with a noop placeholder; its loop body and completion branch were not imported.`,
        });
        convertedNodes.push({ id: nodeId, type: 'noop', title: rawNode.name });
        continue;
      }
      const loopSourceId = resolveDataSourceId((incomingFrom.get(nodeId) ?? [])[0]);
      const loopSourceType = loopSourceId === triggerId ? 'trigger' : (nodeTypeById.get(loopSourceId) ?? 'noop');
      const nonArrayTrigger = loopSourceType === 'trigger';
      if (nonArrayTrigger || !ARRAY_OUTPUT_NODE_TYPES.has(loopSourceType)) {
        const enclosingLoopItem = loopSourceType === 'for_each' && loopOfNode.get(nodeId) === loopSourceId;
        pushImportError(
          'N8N_SPLIT_IN_BATCHES_SOURCE_NOT_ARRAY',
          `$.nodes.${nodeId}.items`,
          `Split In Batches "${rawNode.name}" ${enclosingLoopItem ? `is fed directly by the single loop.item of its enclosing loop "${loopSourceId}", which` : `follows a ${nonArrayTrigger ? `${String(trigger.type)} trigger` : `${loopSourceType} node`} whose output`} is an object, not an array, so for_each would fail with INVALID_FOREACH or iterate an arbitrary payload field; route it through a Split Out node or a Code node that returns the array, and the loop was not imported.`,
          rawNode.name,
          nodeId,
        );
        rejectedLoopIds.add(nodeId);
        fallbackNodes += 1;
        convertedNodes.push({ id: nodeId, type: 'noop', title: rawNode.name });
        continue;
      }
      const loopBatchSize = effectiveBatchSize;
      const loopMaxItems = Math.min(MAX_LOOP_ITEMS, loopBatchSize * MAX_LOOP_BATCHES);
      if (loopMaxItems < MAX_LOOP_ITEMS && upstreamItemBound(loopSourceId) > loopMaxItems) {
        pushImportError(
          'N8N_SPLIT_IN_BATCHES_BATCH_SIZE_TOO_SMALL',
          `$.nodes.${nodeId}.batchSize`,
          `Split In Batches "${rawNode.name}" uses batchSize ${loopBatchSize}, so for_each can process at most ${loopMaxItems} items (${MAX_LOOP_BATCHES} batches) while n8n would process every item; importing it would silently drop the items after ${loopMaxItems}, so the loop was not imported. Raise batchSize to at least ${Math.ceil(MAX_LOOP_ITEMS / MAX_LOOP_BATCHES)} or add a Limit node of at most ${loopMaxItems} items directly before the loop.`,
          rawNode.name,
          nodeId,
        );
        rejectedLoopIds.add(nodeId);
        fallbackNodes += 1;
        convertedNodes.push({ id: nodeId, type: 'noop', title: rawNode.name });
        continue;
      }
      mappedNodes += 1;
      const extractsHttpBody = loopSourceType === 'http_request';
      const baseSourceExpr = extractsHttpBody ? '' : resolveDataSourceBase(nodeId);
      if (extractsHttpBody) loopItemsSourceIds[nodeId] = loopSourceId;
      const sourceExpr = extractsHttpBody
        ? `steps.${(loopItemsExtractIds[nodeId] ??= toSafeNodeId(`${nodeId}_items`, usedIds))}.output`
        : baseSourceExpr;
      const itemsExpr = sourceExpr;
      converted = {
        id: nodeId,
        type: 'for_each',
        title: rawNode.name,
        items: { $expr: itemsExpr },
        maxItems: loopMaxItems,
        maxConcurrency: 1,
        batchSize: loopBatchSize,
      };
      warnings.push({
        nodeName: rawNode.name,
        nodeId,
        code: 'N8N_LOOP_ITEMS_REVIEW',
        message: `Split In Batches "${rawNode.name}" iterates ${itemsExpr}; confirm that expression resolves to an array (at most ${loopMaxItems} items).`,
      });
      if (loopMaxItems < MAX_LOOP_ITEMS) {
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_LOOP_ITEMS_CAPPED',
          message: `Split In Batches "${rawNode.name}" uses batchSize ${loopBatchSize}, so the loop is capped at ${loopMaxItems} items (${MAX_LOOP_BATCHES} batches): more batches would overflow the 512 KiB partition envelope the worker enforces. Raise batchSize to at least ${Math.ceil(MAX_LOOP_ITEMS / MAX_LOOP_BATCHES)} to iterate ${MAX_LOOP_ITEMS} items.`,
        });
      }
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
      const sub = aiSubNodesByAgent.get(rawNode.name) ?? { tools: [], parsers: [], models: [] };
      const agentOptions = isRecord(params.options) ? params.options : {};
      const rawText = typeof params.text === 'string' && params.text.trim() ? params.text.trim() : '';
      const explicitDynamic = rawText.startsWith('=');
      const autoPrompt = !rawText || params.promptType === 'auto';
      const dynamicInput = explicitDynamic
        ? translateExpressionValue(rawText, nodeId)
        : autoPrompt
          ? (() => {
              const autoExpr = resolveSourceExpr(resolveDataSourceId((incomingFrom.get(nodeId) ?? [])[0]), 'chatInput', undefined, nodeId);
              return autoExpr === null ? null : { $expr: autoExpr };
            })()
          : null;
      const inputResolved = isRecord(dynamicInput) && typeof dynamicInput.$expr === 'string';
      if ((explicitDynamic || autoPrompt) && !inputResolved) {
        pushImportError(
          'N8N_AGENT_PROMPT_UNSUPPORTED',
          `$.nodes.${nodeId}.input`,
          `Agent "${rawNode.name}" prompt could not be translated to an input expression; the agent would receive null input, so set its input in Studio.`,
          rawNode.name,
          nodeId,
        );
      }
      const promptText = rawText && !rawText.startsWith('=') ? rawText : '';
      const rawSystem = typeof agentOptions.systemMessage === 'string' ? agentOptions.systemMessage.trim() : '';
      const dynamicSystem = rawSystem.startsWith('=');
      const systemText = rawSystem && !dynamicSystem ? rawSystem : '';
      const joined = [systemText, promptText].filter(Boolean).join('\n\n');
      if (joined.length > MAX_AGENT_INSTRUCTIONS_CHARS) {
        pushImportError(
          'N8N_AGENT_INSTRUCTIONS_TOO_LONG',
          `$.nodes.${nodeId}.instructions`,
          `Agent "${rawNode.name}" static instructions are ${joined.length} characters, above the ${MAX_AGENT_INSTRUCTIONS_CHARS} character limit; truncating them would silently change the agent's behavior, so it was replaced with a noop placeholder and the nodes after it were disconnected. Shorten the system message and prompt.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        convertedNodes.push({ id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } });
        continue;
      }
      if (contentHoldsRawSecret(joined)) {
        strippedCredentials += 1;
        pushImportError(
          'N8N_AGENT_SECRET_IN_INSTRUCTIONS',
          `$.nodes.${nodeId}.instructions`,
          `Agent "${rawNode.name}" static instructions contain a raw credential; replacing them with generic text would silently change the agent's behavior, so the instructions were not imported, the agent was replaced with a noop placeholder and the nodes after it were disconnected. Remove the secret from the system message and prompt and store it in Archway Connect.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        convertedNodes.push({ id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } });
        continue;
      }
      let instructions: string | RecordValue = joined || 'Analyze the incoming payload and return a structured summary.';
      if (dynamicSystem) {
        const translatedSystem = translateExpressionValue(rawSystem, nodeId);
        const systemExpr = isRecord(translatedSystem) && typeof translatedSystem.$expr === 'string' ? translatedSystem.$expr : null;
        if (systemExpr === null || valueHoldsRawSecret(translatedSystem) || (promptText && contentHoldsRawSecret(promptText))) {
          pushImportError(
            'N8N_AGENT_INSTRUCTIONS_UNSUPPORTED',
            `$.nodes.${nodeId}.instructions`,
            `Agent "${rawNode.name}" uses a dynamic system message that could not be translated into an instructions expression; it was converted to a noop placeholder instead of running with substitute instructions. Set its instructions in Studio.`,
            rawNode.name,
            nodeId,
          );
          mappedNodes -= 1;
          fallbackNodes += 1;
          convertedNodes.push({ id: nodeId, type: 'noop', title: rawNode.name });
          continue;
        }
        instructions = promptText
          ? { $expr: `concat(${systemExpr}, ${kernelStringLiteral(`\n\n${promptText}`)})` }
          : { $expr: systemExpr };
      }
      const mappedTools: string[] = [];
      for (const tool of sub.tools) {
        const mappedTool = agentToolName(tool);
        const restrictions = mappedTool && AGENT_READ_ONLY_TOOLS.has(mappedTool) ? fixedToolRestrictions(tool) : [];
        if (restrictions.length > 0) {
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_AGENT_TOOL_SCOPE_RESTRICTIONS_UNSUPPORTED',
            message: `AI tool "${tool.name}" pins ${restrictions.map(key => `"${safeLabel(key)}"`).join(', ')} on "${mappedTool}", and allowedTools cannot enforce fixed resource restrictions; it was not added. Use a dedicated wrapped tool or a Connect profile scope that pins the resource.`,
          });
        } else if (mappedTool && AGENT_READ_ONLY_TOOLS.has(mappedTool)) {
          if (!mappedTools.includes(mappedTool)) mappedTools.push(mappedTool);
        } else if (mappedTool) {
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_AGENT_WRITE_TOOL_REQUIRES_GOVERNANCE',
            message: `AI tool "${tool.name}" maps to write tool "${mappedTool}", which needs warrant and governance wiring; it was not added to allowedTools.`,
          });
        } else {
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_AGENT_TOOL_UNMAPPED',
            message: `AI tool "${tool.name}" (${tool.type}, resource "${safeLabel(String(tool.parameters.resource ?? ''))}", operation "${safeLabel(String(tool.parameters.operation ?? ''))}") has no exact Archway Connect equivalent and was not added to allowedTools.`,
          });
        }
      }
      const schemaPlan = planAgentOutputSchema(sub.parsers);
      const parsedSchema = schemaPlan.schema;
      if (schemaPlan.unsupported) {
        pushImportError(
          'N8N_AGENT_OUTPUT_SCHEMA_UNSUPPORTED',
          `$.nodes.${nodeId}.outputSchema`,
          `Agent "${rawNode.name}" output parser schema is not valid JSON or uses keywords or types the Archway agent worker does not support (for example oneOf, anyOf, allOf or $ref); rewrite it with plain types, properties and required.`,
          rawNode.name,
          nodeId,
        );
      }
      if (schemaPlan.invalid === true) {
        pushImportError(
          'N8N_AGENT_SCHEMA_INVALID',
          `$.nodes.${nodeId}.outputSchema`,
          `Agent "${rawNode.name}" output parser schema contains a non-integer or unsafe number the Archway agent worker rejects (for example enum: [0.5, 1]); it was replaced with a noop placeholder and the nodes after it were disconnected.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        convertedNodes.push({ id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } });
        continue;
      }
      if (schemaPlan.patternUnsafe === true) {
        pushImportError(
          'N8N_AGENT_SCHEMA_PATTERN_UNSAFE',
          `$.nodes.${nodeId}.outputSchema`,
          `Agent "${rawNode.name}" output parser schema has a pattern that is not a simple linear-time regular expression (nested or repeated quantifiers, alternation, groups, lookarounds, backreferences or more than ${MAX_AGENT_PATTERN_BYTES} bytes), so it was never compiled; it was replaced with a noop placeholder and the nodes after it were disconnected.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        convertedNodes.push({ id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } });
        continue;
      }
      if (schemaPlan.keyUnsupported === true) {
        pushImportError(
          'N8N_AGENT_SCHEMA_KEY_UNSUPPORTED',
          `$.nodes.${nodeId}.outputSchema`,
          `Agent "${rawNode.name}" output example has a property name the Archway agent worker cannot represent in a closed schema; inferring one would silently drop the field, so it was replaced with a noop placeholder and the nodes after it were disconnected.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        convertedNodes.push({ id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } });
        continue;
      }
      if (schemaPlan.tooLarge === true) {
        pushImportError(
          'N8N_AGENT_SCHEMA_TOO_LARGE',
          `$.nodes.${nodeId}.outputSchema`,
          `Agent "${rawNode.name}" output example has more than ${MAX_AGENT_SCHEMA_PROPERTIES} properties in one object; inferring a closed schema would silently drop the extra fields, so it was replaced with a noop placeholder and the nodes after it were disconnected.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        convertedNodes.push({ id: nodeId, type: 'noop', title: rawNode.name, config: { migrationPlaceholder: true } });
        continue;
      }
      if (mappedTools.length === 0) {
        pushImportError(
          'N8N_AGENT_NO_USABLE_TOOLS',
          `$.nodes.${nodeId}.allowedTools`,
          `Agent "${rawNode.name}" has no usable read-only tool after disabled, restricted, write and unsupported AI tools were excluded; it was converted to a noop placeholder and no tool was granted.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        convertedNodes.push({ id: nodeId, type: 'noop', title: rawNode.name });
        continue;
      }
      const maxSteps = boundedNumber(agentOptions.maxIterations, 1, 20);
      const modelOptions = sub.models
        .map(model => (isRecord(model.parameters.options) ? model.parameters.options : {}))
        .find(opts => Object.keys(opts).length > 0);
      const maxOutputTokens = boundedNumber(modelOptions?.maxTokens ?? modelOptions?.maxTokensToSample, 1, 8192);
      const temperature = boundedNumber(modelOptions?.temperature, 0, 2);
      converted = {
        id: nodeId,
        type: 'agent',
        title: rawNode.name,
        instructions,
        ...(inputResolved ? { input: dynamicInput } : {}),
        allowedTools: mappedTools,
        maxSteps: maxSteps === null ? 6 : Math.floor(maxSteps),
        timeoutMs: 30_000,
        ...(maxOutputTokens === null ? {} : { maxOutputTokens: Math.floor(maxOutputTokens) }),
        ...(temperature === null ? {} : { temperature }),
        outputSchema: parsedSchema ?? {
          type: 'object',
          properties: { summary: { type: 'string' } },
          required: ['summary'],
          additionalProperties: false,
        },
      };
      if (!parsedSchema) {
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_AGENT_TOOLS_REVIEW',
          message: `LangChain Agent "${rawNode.name}" imported with a bounded default outputSchema; configure it in Studio.`,
        });
      }
    } else {
      fallbackNodes += 1;
      const suggested = own(SAAS_CONNECT_SUGGESTIONS, lower);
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

  {
    const convertedById = new Map<string, RecordValue>(convertedNodes.map(node => [String(node.id), node]));
    for (const loopNode of convertedNodes) {
      if (loopNode.type !== 'for_each') continue;
      const pendingDone = edges.filter(edge => edge.from === String(loopNode.id) && edge.port === 'after_loop').map(edge => edge.to);
      const seenDone = new Set<string>();
      while (pendingDone.length > 0) {
        const doneId = pendingDone.pop()!;
        if (seenDone.has(doneId)) continue;
        seenDone.add(doneId);
        const doneNode = convertedById.get(doneId);
        if (doneNode === undefined) continue;
        if (doneNode.type === 'noop') {
          for (const edge of edges) if (edge.from === doneId) pendingDone.push(edge.to);
          continue;
        }
        if (doneConsumerIds.has(doneId)) continue;
        doneConsumerIds.add(doneId);
        pushImportError(
          'N8N_SPLIT_IN_BATCHES_DONE_UNSUPPORTED',
          `$.nodes.${doneId}`,
          `Node "${doneId}" is wired to the completion branch of Split In Batches "${String(loopNode.id)}"; n8n emits every processed item there and runs downstream nodes per item, while for_each cannot reproduce that cardinality, so it was replaced with a noop placeholder and the nodes after it were disconnected. Move the node into the loop body or aggregate the items explicitly.`,
          undefined,
          doneId,
        );
      }
    }
  }

  for (const consumerId of doneConsumerIds) {
    const index = convertedNodes.findIndex(node => String(node.id) === consumerId);
    if (index < 0 || convertedNodes[index]!.type === 'noop') continue;
    mappedNodes -= 1;
    fallbackNodes += 1;
    severedNodeIds.add(consumerId);
    convertedNodes[index] = { id: consumerId, type: 'noop', title: convertedNodes[index]!.title, config: { migrationPlaceholder: true } };
  }

  {
    const importNowMs = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
    const nodeById = new Map<string, RecordValue>(convertedNodes.map(node => [String(node.id), node]));
    const ownWaitSeconds = (node: RecordValue): number => {
      if (node.type === 'wait') {
        if (typeof node.durationSec === 'number' && Number.isFinite(node.durationSec)) return Math.max(0, node.durationSec);
        if (typeof node.waitUntil === 'string') {
          const target = Date.parse(node.waitUntil);
          return Number.isFinite(target) ? Math.max(0, Math.ceil((target - importNowMs) / 1000)) : Number.POSITIVE_INFINITY;
        }
        return Number.POSITIVE_INFINITY;
      }
      if (node.type === 'hold_until') {
        return typeof node.timeoutSec === 'number' && Number.isFinite(node.timeoutSec) ? Math.max(0, node.timeoutSec) : Number.POSITIVE_INFINITY;
      }
      return 0;
    };
    const isAbsoluteWait = (node: RecordValue): boolean =>
      node.type === 'wait' && !(typeof node.durationSec === 'number' && Number.isFinite(node.durationSec));
    const loopIterations = (loopNode: RecordValue): number => {
      const maxItems = typeof loopNode.maxItems === 'number' && loopNode.maxItems > 0 ? loopNode.maxItems : MAX_LOOP_ITEMS;
      const batch = typeof loopNode.batchSize === 'number' && loopNode.batchSize > 0 ? loopNode.batchSize : 1;
      return Math.ceil(maxItems / batch);
    };
    const bodyMembers = new Map<string, string[]>();
    for (const [memberId, ownerId] of loopOfNode) {
      if (!nodeById.has(memberId) || nodeById.get(ownerId)?.type !== 'for_each') continue;
      bodyMembers.set(ownerId, [...(bodyMembers.get(ownerId) ?? []), memberId]);
    }
    interface WaitSpan {
      readonly relative: number;
      readonly absolute: number;
    }
    const bodyWaitCache = new Map<string, WaitSpan>();
    const loopBodyWait = (loopId: string, trail: ReadonlySet<string>): WaitSpan => {
      const cached = bodyWaitCache.get(loopId);
      if (cached !== undefined) return cached;
      if (trail.has(loopId)) return { relative: Number.POSITIVE_INFINITY, absolute: Number.POSITIVE_INFINITY };
      const nextTrail = new Set(trail).add(loopId);
      let relative = 0;
      let absolute = 0;
      for (const memberId of bodyMembers.get(loopId) ?? []) {
        const member = nodeById.get(memberId)!;
        if (member.type === 'for_each') {
          const inner = loopBodyWait(memberId, nextTrail);
          relative += inner.relative > 0 ? inner.relative * loopIterations(member) : 0;
          absolute = Math.max(absolute, inner.absolute);
        } else if (isAbsoluteWait(member)) {
          absolute = Math.max(absolute, ownWaitSeconds(member));
        } else {
          relative += ownWaitSeconds(member);
        }
      }
      const span = { relative, absolute };
      bodyWaitCache.set(loopId, span);
      return span;
    };
    const exitWait = (node: RecordValue, port: string): WaitSpan => {
      if (node.type !== 'for_each') {
        return isAbsoluteWait(node)
          ? { relative: 0, absolute: ownWaitSeconds(node) }
          : { relative: ownWaitSeconds(node), absolute: 0 };
      }
      const body = loopBodyWait(String(node.id), new Set());
      const iterations = loopIterations(node);
      const passes = port === 'item' ? iterations - 1 : iterations;
      return { relative: body.relative > 0 && passes > 0 ? body.relative * passes : 0, absolute: body.absolute };
    };
    const waitedBefore = new Map<string, number>([[triggerId, 0]]);
    for (let pass = 0; pass <= convertedNodes.length + 1; pass += 1) {
      let changed = false;
      for (const edge of edges) {
        const from = edge.from === triggerId ? undefined : nodeById.get(edge.from);
        const base = waitedBefore.get(edge.from);
        if (base === undefined || (edge.from !== triggerId && from === undefined)) continue;
        const span = from === undefined ? { relative: 0, absolute: 0 } : exitWait(from, edge.port);
        const candidate = Math.max(base, span.absolute) + span.relative;
        if (candidate > (waitedBefore.get(edge.to) ?? -1)) {
          waitedBefore.set(edge.to, candidate);
          changed = true;
        }
      }
      if (!changed) break;
      if (pass === convertedNodes.length + 1) for (const [id] of waitedBefore) waitedBefore.set(id, Number.POSITIVE_INFINITY);
    }
    for (const node of [...convertedNodes]) {
      if (node.type !== 'http_request') continue;
      const method = typeof node.method === 'string' ? node.method.toUpperCase() : 'GET';
      if (method === 'GET' || method === 'HEAD') continue;
      const nodeId = String(node.id);
      const waited = waitedBefore.get(nodeId) ?? 0;
      if (waited < HTTP_IDEMPOTENCY_WINDOW_SECONDS) continue;
      pushImportError(
        'N8N_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW',
        `$.nodes.${nodeId}`,
        `HTTP write "${String(node.title ?? nodeId)}" runs after ${Number.isFinite(waited) ? `waits totalling ${waited} seconds` : 'a wait that cannot be bounded (a dynamic or unparseable wait-until, an unlimited hold, or a runaway loop)'}, which can reach the ${HTTP_IDEMPOTENCY_WINDOW_SECONDS} second (360 day) idempotency window the worker enforces, so the write would fail with IDEMPOTENCY_WINDOW_EXCEEDED; it was replaced with a noop placeholder and the nodes after it were disconnected. Shorten the waits or split the workflow.`,
        String(node.title ?? nodeId),
        nodeId,
      );
      mappedNodes -= 1;
      fallbackNodes += 1;
      severedNodeIds.add(nodeId);
      const index = convertedNodes.indexOf(node);
      convertedNodes[index] = { id: nodeId, type: 'noop', title: node.title, config: { migrationPlaceholder: true } };
    }
  }

  const pruneUnreachable = (): void => {
    const liveEdges = edges.filter(edge => !rejectedLoopIds.has(edge.from) && !severedNodeIds.has(edge.from));
    const live = new Set<string>([triggerId]);
    const pending = [triggerId];
    while (pending.length > 0) {
      const current = pending.pop()!;
      for (const edge of liveEdges) {
        if (edge.from !== current || live.has(edge.to)) continue;
        live.add(edge.to);
        pending.push(edge.to);
      }
    }
    const dropped = convertedNodes.filter(node => !live.has(String(node.id))).map(node => String(node.id));
    convertedNodes.splice(0, convertedNodes.length, ...convertedNodes.filter(node => live.has(String(node.id))));
    edges.splice(0, edges.length, ...liveEdges.filter(edge => live.has(edge.from) && live.has(edge.to)));
    for (const id of dropped) delete positions[id];
    if (dropped.length > 0 && severedNodeIds.size > 0 && rejectedLoopIds.size === 0) {
      warnings.push({
        code: 'N8N_UNREACHABLE_NODES_PRUNED',
        message: `Dropped ${dropped.length} node(s) that only ran after a disconnected placeholder: ${dropped.join(', ')}.`,
      });
    } else if (dropped.length > 0) {
      warnings.push({
        code: 'N8N_SPLIT_IN_BATCHES_BODY_DROPPED',
        message: `Dropped ${dropped.length} node(s) that only ran inside or after a rejected Split In Batches loop: ${dropped.join(', ')}.`,
      });
    }
  };

  if (rejectedLoopIds.size > 0 || severedNodeIds.size > 0) pruneUnreachable();

  if (convertedNodes.length === 0) {
    const doneId = toSafeNodeId('done', usedIds);
    convertedNodes.push({ id: doneId, type: 'noop', title: 'Done' });
    edges.push({ from: triggerId, port: 'out', to: doneId });
  }

  for (const [loopId, extractId] of Object.entries(loopItemsExtractIds)) {
    if (!convertedNodes.some(node => node.id === loopId)) continue;
    const extractSource = convertedNodes.find(node => node.type === 'for_each' && node.id === loopId);
    const sourceExpr = isRecord(extractSource?.items) ? String(extractSource.items.$expr) : '';
    if (!sourceExpr.startsWith(`steps.${extractId}.`)) continue;
    const feeders = edges.filter(edge => edge.to === loopId && loopOfNode.get(edge.from) !== loopId);
    const httpFeeder = loopItemsSourceIds[loopId];
    if (httpFeeder === undefined || feeders.length === 0) continue;
    for (const edge of feeders) edge.to = extractId;
    convertedNodes.push({
      id: extractId,
      type: 'split_out',
      title: 'Extract response body',
      input: { $expr: `steps.${httpFeeder}.output` },
      path: 'body',
      maxItems: MAX_LOOP_ITEMS,
    });
    edges.push({ from: extractId, port: 'out', to: loopId });
  }

  for (const [consumerId, extract] of arrayConsumerExtracts) {
    const consumer = convertedNodes.find(node => String(node.id) === consumerId);
    if (consumer === undefined || !isRecord(consumer.input) || !String(consumer.input.$expr).startsWith(`steps.${extract.id}.`)) continue;
    const feeders = edges.filter(edge => edge.to === consumerId);
    if (feeders.length === 0) continue;
    for (const edge of feeders) edge.to = extract.id;
    convertedNodes.push({
      id: extract.id,
      type: 'split_out',
      title: 'Extract response array',
      input: { $expr: `steps.${extract.httpId}.output` },
      path: 'body',
      maxItems: MAX_LOOP_ITEMS,
    });
    edges.push({ from: extract.id, port: 'out', to: consumerId });
  }

  const httpBodyChainTail = new Map<string, string>();
  for (const [httpId, bodyId] of httpBodyExtracts) {
    if (!convertedNodes.some(node => node.id === httpId && node.type === 'http_request')) continue;
    for (const edge of edges) {
      if (edge.from === httpId && edge.port === 'out') edge.from = bodyId;
    }
    convertedNodes.push({
      id: bodyId,
      type: 'transform',
      title: 'Extract response body',
      merge: [{ $expr: `steps.${httpId}.output.body` }],
    });
    warnings.push({
      nodeName: httpId,
      nodeId: httpId,
      code: 'N8N_HTTP_BODY_OBJECT_REQUIRED',
      message: `The whole response body of "${httpId}" is forwarded through a native transform so responses up to 4 MiB are hydrated without the 1 MiB code sandbox limit; the response body must be a JSON object. Use a Split Out node for array bodies.`,
    });
    edges.push({ from: httpId, port: 'out', to: bodyId });
    httpBodyChainTail.set(httpId, bodyId);
  }

  for (const [httpId, fields] of httpExtracts) {
    if (!convertedNodes.some(node => node.id === httpId && node.type === 'http_request')) continue;
    for (const field of fields.values()) {
      const upstream = httpBodyChainTail.get(httpId) ?? httpId;
      for (const edge of edges) {
        if (edge.from === upstream && edge.port === 'out') edge.from = field.id;
      }
      convertedNodes.push({
        id: field.id,
        type: 'transform',
        title: 'Extract response field',
        input: { $expr: `steps.${httpId}.output` },
        pick: [],
        ...(field.root ? { merge: [{ $expr: field.path }] } : { fields: { v: { $expr: field.path } } }),
      });
      if (field.root) {
        warnings.push({
          nodeName: httpId,
          nodeId: httpId,
          code: 'N8N_HTTP_FORWARDED_FIELD_OBJECT_REQUIRED',
          message: `The response field ${field.path} of "${httpId}" is forwarded as a whole request body through a native transform so a large value is not wrapped into a sibling envelope; the field must be a JSON object.`,
        });
      }
      edges.push({ from: upstream, port: 'out', to: field.id });
      httpBodyChainTail.set(httpId, field.id);
    }
  }

  for (const [httpId, wholeId] of httpWholeExtracts) {
    if (!convertedNodes.some(node => node.id === httpId && node.type === 'http_request')) continue;
    const upstream = httpBodyChainTail.get(httpId) ?? httpId;
    for (const edge of edges) {
      if (edge.from === upstream && edge.port === 'out') edge.from = wholeId;
    }
    convertedNodes.push({
      id: wholeId,
      type: 'transform',
      title: 'Shape full response',
      input: { $expr: `steps.${httpId}.output` },
      pick: [],
      fields: {
        statusCode: { $expr: `steps.${httpId}.output.status` },
        headers: { $expr: `steps.${httpId}.output.headers` },
        body: { $expr: `steps.${httpId}.output.body` },
      },
    });
    edges.push({ from: upstream, port: 'out', to: wholeId });
    httpBodyChainTail.set(httpId, wholeId);
  }

  for (const [httpId, routes] of httpRouteExtracts) {
    if (!convertedNodes.some(node => node.id === httpId && node.type === 'http_request')) continue;
    for (const route of routes.values()) {
      const upstream = httpBodyChainTail.get(httpId) ?? httpId;
      for (const edge of edges) {
        if (edge.from === upstream && edge.port === 'out') edge.from = route.id;
      }
      convertedNodes.push({
        id: route.id,
        type: 'transform',
        title: 'Extract routing field',
        input: { $expr: `steps.${httpId}.output` },
        pick: [],
        fields: { v: { $expr: route.path } },
      });
      edges.push({ from: upstream, port: 'out', to: route.id });
      httpBodyChainTail.set(httpId, route.id);
    }
  }

  const holdPlansByHold = new Map<string, HoldResolvePlan[]>();
  for (const plan of holdResolvePlans.values()) {
    holdPlansByHold.set(plan.holdId, [...(holdPlansByHold.get(plan.holdId) ?? []), plan]);
  }
  const wholeRewrites: Array<{ readonly resolvedId: string; readonly keyToPath: ReadonlyMap<string, string> }> = [];
  for (const [holdId, plans] of holdPlansByHold) {
    if (!convertedNodes.some(node => node.id === holdId && node.type === 'hold_until')) continue;
    const targets = [...new Set(edges.filter(edge => edge.from === holdId && (edge.port === 'matched' || edge.port === 'timeout')).map(edge => edge.to))];
    edges.splice(0, edges.length, ...edges.filter(edge => !(edge.from === holdId && (edge.port === 'matched' || edge.port === 'timeout'))));
    const rootCode = (body: string): string => ['export default function run(input) {', `  return ${body};`, '}'].join('\n');
    let previousResolvedId: string | null = null;
    for (const plan of plans) {
      if (plan.whole) {
        wholeRewrites.push({ resolvedId: plan.resolvedId, keyToPath: new Map([...plan.fields.values()].map(field => [field.key, field.combined])) });
        convertedNodes.push(
          { id: plan.matchedId, type: 'code', title: 'Matched wait payload', language: 'javascript', code: rootCode('input.payload'), input: { $expr: `steps.${holdId}.output` }, limits: DIGEST_CODE_LIMITS, sideEffects: 'none' },
          { id: plan.timeoutId, type: 'code', title: 'Timed out wait payload', language: 'javascript', code: rootCode('input'), input: { $expr: plan.preWaitExpr }, limits: DIGEST_CODE_LIMITS, sideEffects: 'none' },
          { id: plan.resolvedId, type: 'code', title: 'Resolved wait payload', language: 'javascript', code: rootCode('input'), input: { $expr: `coalesce(steps.${plan.matchedId}.output, steps.${plan.timeoutId}.output)` }, limits: DIGEST_CODE_LIMITS, sideEffects: 'none' },
        );
      } else {
        convertedNodes.push(
          {
            id: plan.matchedId,
            type: 'transform',
            title: 'Matched wait payload',
            input: { $expr: `steps.${holdId}.output` },
            pick: [],
            fields: { matched: true, ...Object.fromEntries([...plan.fields.values()].map(field => [field.key, { $expr: field.matchedExpr }])) },
          },
          {
            id: plan.timeoutId,
            type: 'transform',
            title: 'Timed out wait payload',
            input: { $expr: plan.preWaitExpr },
            pick: [],
            fields: { matched: false, ...Object.fromEntries([...plan.fields.values()].map(field => [field.key, { $expr: field.timeoutExpr }])) },
          },
          { id: plan.resolvedId, type: 'transform', title: 'Resolved wait payload', input: { $expr: `coalesce(steps.${plan.matchedId}.output, steps.${plan.timeoutId}.output)` } },
        );
      }
      if (previousResolvedId === null) {
        edges.push(
          { from: holdId, port: 'matched', to: plan.matchedId },
          { from: holdId, port: 'timeout', to: plan.timeoutId },
        );
      } else {
        const gateId = toSafeNodeId(`${holdId}_resolve_gate`, usedIds);
        convertedNodes.push({
          id: gateId,
          type: 'branch',
          title: 'Wait outcome',
          condition: { op: 'eq', path: `steps.${holdId}.output.matched`, value: true },
        });
        edges.push(
          { from: previousResolvedId, port: 'out', to: gateId },
          { from: gateId, port: 'true', to: plan.matchedId },
          { from: gateId, port: 'false', to: plan.timeoutId },
        );
      }
      edges.push(
        { from: plan.matchedId, port: 'out', to: plan.resolvedId },
        { from: plan.timeoutId, port: 'out', to: plan.resolvedId },
      );
      previousResolvedId = plan.resolvedId;
    }
    if (previousResolvedId !== null) {
      const finalResolvedId = previousResolvedId;
      edges.push(...targets.map(to => ({ from: finalResolvedId, port: 'out', to })));
    }
  }

  for (const { resolvedId, keyToPath } of wholeRewrites) {
    const alias = new RegExp(`(steps\\.${resolvedId.replace(/[^A-Za-z0-9_]/g, '\\$&')}\\.output\\.)(f\\d+)(?![A-Za-z0-9_])`, 'g');
    const rewriteReference = (text: string): string =>
      text.replace(alias, (_whole, prefix: string, key: string) => `${prefix}${keyToPath.get(key) ?? key}`);
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (!isRecord(value)) return;
      for (const [name, inner] of Object.entries(value)) {
        if (typeof inner === 'string' && (name === '$expr' || name === 'path')) value[name] = rewriteReference(inner);
        else visit(inner);
      }
    };
    visit(convertedNodes);
  }

  for (const [holdId, keyId] of Object.entries(holdKeyIds)) {
    if (!convertedNodes.some(node => node.id === holdId && node.type === 'hold_until')) continue;
    for (const edge of edges) {
      if (edge.to === holdId) edge.to = keyId;
    }
    convertedNodes.push({
      id: keyId,
      type: 'code',
      title: 'Hold correlation key',
      language: 'javascript',
      code: HOLD_CORRELATION_KEY_CODE,
      input: { $expr: 'trigger' },
      limits: DIGEST_CODE_LIMITS,
      sideEffects: 'none',
    });
    edges.push({ from: keyId, port: 'out', to: holdId });
  }

  const digestRef = payloadDigestId === undefined ? null : `steps.${payloadDigestId}.output.digest`;
  if (payloadDigestId !== undefined && digestRef !== null && convertedNodes.some(node => isRecord(node.idempotencyKey) && String(node.idempotencyKey.$expr).includes(digestRef))) {
    const consumerIds = new Set(
      convertedNodes.filter(node => isRecord(node.idempotencyKey) && String(node.idempotencyKey.$expr).includes(digestRef)).map(node => String(node.id)),
    );
    const reachesConsumer = (start: string): boolean => {
      const seen = new Set<string>();
      const pending = [start];
      while (pending.length > 0) {
        const current = pending.pop()!;
        if (seen.has(current)) continue;
        seen.add(current);
        if (consumerIds.has(current)) return true;
        for (const edge of edges) if (edge.from === current) pending.push(edge.to);
      }
      return false;
    };
    const gatedTargets = [...new Set(edges.filter(edge => edge.from === triggerId && reachesConsumer(edge.to)).map(edge => edge.to))];
    edges.splice(0, edges.length, ...edges.filter(edge => !(edge.from === triggerId && gatedTargets.includes(edge.to))));
    convertedNodes.push({
      id: payloadDigestId,
      type: 'code',
      title: 'Idempotency payload digest',
      language: 'javascript',
      code: PAYLOAD_DIGEST_CODE,
      input: { $expr: 'trigger' },
      limits: DIGEST_CODE_LIMITS,
      sideEffects: 'none',
    });
    edges.push({ from: triggerId, port: 'out', to: payloadDigestId });
    for (const target of gatedTargets) edges.push({ from: payloadDigestId, port: 'out', to: target });
  }

  const rejectedBeforeSizing = rejectedLoopIds.size;
  for (const loopNode of [...convertedNodes]) {
    if (loopNode.type !== 'for_each') continue;
    const loopId = String(loopNode.id);
    const bodyIds = new Set<string>();
    const pendingBody = edges.filter(edge => edge.from === loopId && edge.port === 'item').map(edge => edge.to);
    while (pendingBody.length > 0) {
      const bodyId = pendingBody.pop()!;
      if (bodyId === loopId || bodyIds.has(bodyId)) continue;
      bodyIds.add(bodyId);
      for (const edge of edges) if (edge.from === bodyId) pendingBody.push(edge.to);
    }
    const body = {
      nodes: convertedNodes.filter(node => bodyIds.has(String(node.id))),
      edges: edges.filter(edge => bodyIds.has(edge.from) || bodyIds.has(edge.to)),
    };
    const bytes = new TextEncoder().encode(JSON.stringify(body)).byteLength;
    if (bytes <= MAX_LOOP_BODY_BYTES) continue;
    pushImportError(
      'N8N_SPLIT_IN_BATCHES_BODY_TOO_LARGE',
      `$.nodes.${loopId}`,
      `The body of Split In Batches "${String(loopNode.title ?? loopId)}" serializes to ${bytes} UTF-8 bytes including its helper nodes and edges, above the ${MAX_LOOP_BODY_BYTES} byte ceiling that keeps it under the 1 MiB batch input the worker accepts per child run; the loop was not imported. Split the body into smaller loops or move large static data out of it.`,
    );
    rejectedLoopIds.add(loopId);
    mappedNodes -= 1;
    fallbackNodes += 1;
    convertedNodes[convertedNodes.indexOf(loopNode)] = { id: loopId, type: 'noop', title: loopNode.title };
  }
  if (rejectedLoopIds.size > rejectedBeforeSizing) pruneUnreachable();

  const ui: RecordValue = {};
  if (Object.keys(positions).length > 0) ui.positions = positions;
  if (stickyNotes.length > 0) ui.notes = stickyNotes;

  const sweptDefinition = sweepRawSecrets<RecordValue>({
    schema: 'archway.flows.definition.v1',
    slug,
    title,
    tenant: { connectProfileSlug },
    trigger,
    nodes: convertedNodes,
    edges,
    ...(Object.keys(ui).length > 0 ? { ui } : {}),
  });
  const definition = sweptDefinition.value;
  if (sweptDefinition.redactions > 0) {
    strippedCredentials += sweptDefinition.redactions;
    pushImportError(
      'N8N_SECRET_REDACTED',
      '$',
      `Redacted ${sweptDefinition.redactions} imported value(s) that contained a raw credential. Remove the credential from the n8n workflow and store it in Archway Connect.`,
    );
  }

  const credentialMappings: N8nCredentialMapping[] = [];
  const finalNodes = new Map<string, RecordValue>([[triggerId, trigger], ...convertedNodes.map((node): [string, RecordValue] => [String(node.id), node])]);
  const mappingIds = new Set<string>();
  for (const rawNode of rawNodes) {
    const lineage = new Set<string>();
    let ownerName = rawNode.name;
    while (aiParentByName.has(ownerName) && !lineage.has(ownerName)) {
      lineage.add(ownerName);
      ownerName = aiParentByName.get(ownerName)!;
    }
    const sourceNodeId = nameToId.get(rawNode.name)!;
    const targetId = nameToId.get(ownerName)!;
    const target = finalNodes.get(targetId);
    const isHttp = rawNode.type.toLowerCase() === 'n8n-nodes-base.httprequest';
    const activeHttpType = isHttp ? httpAuthCredentialType(rawNode.parameters) : null;
    const declared = Object.entries(rawNode.credentials ?? {}).filter(([type]) => !FORBIDDEN_KEYS.has(type));
    const nameOf = (value: unknown): string => (typeof value === 'string' ? value : isRecord(value) && typeof value.name === 'string' ? value.name : '').trim();
    const sources = declared.map(([type, value]) => ({ type, name: nameOf(value), inline: false }));
    if (activeHttpType !== null && !sources.some(source => source.type === activeHttpType)) sources.push({ type: activeHttpType, name: '', inline: false });
    if (isHttp) for (const inline of inlineHttpCredentials(rawNode.parameters)) sources.push({ ...inline, inline: true });
    for (const source of sources) {
      const active = source.inline || !isHttp || source.type === activeHttpType;
      const boundRef = !source.inline && source.type === activeHttpType ? connectSecretHeaders(target)[0]?.$secretRef : undefined;
      const declaredCredential = source.inline ? undefined : rawNode.credentials?.[source.type];
      const credentialId = isRecord(declaredCredential) ? declaredCredential.id : undefined;
      const typeHoldsSecret = holdsRawSecret(source.type, `${sourceNodeId}:${source.type}`);
      const holdsSecret = typeHoldsSecret || rawNode.nameRedacted || rawNode.idRedacted || holdsRawSecret(sourceNodeId, source.name, credentialId);
      const scrub = (value: string): string => (holdsSecret ? REDACTED : value.slice(0, 160));
      const credentialType = scrub(source.type);
      const suggestion = suggestConnectCredential(typeHoldsSecret ? '' : source.type, connectProfileSlug);
      const baseId = `${sourceNodeId}:${credentialType}`;
      let id = baseId;
      let position = 1;
      for (; mappingIds.has(id); id = `${baseId}:${position}`) position += 1;
      mappingIds.add(id);
      const identity = source.inline ? null : credentialIdentityKey(rawNode, source.type, sourceNodeId, slug, null);
      const suffix = holdsSecret
        ? `cred_${credentialMappings.length}`
        : (identity ?? `${credentialSlug(sourceNodeId).slice(0, 24)}_${fnv1a(`${slug}\0${sourceNodeId}\0${source.type}\0${source.name}`, 0x811c9dc5)}`);
      const isLive = active && target !== undefined && rawNode.disabled !== true;
      credentialMappings.push({
        id,
        n8nNodeId: scrub(rawNode.id),
        n8nNodeName: scrub(rawNode.name),
        n8nNodeType: rawNode.type.slice(0, 160),
        credentialType,
        credentialName: scrub(source.name) || credentialType,
        suggestedConnectProfile: boundRef === undefined ? suggestion.profile : connectProfileSlug,
        suggestedCredentialRef: boundRef ?? `connect:${suggestion.profile}/${suggestion.key}_${suffix}`,
        targetFlowNodeId: target === undefined ? '' : targetId,
        required: isLive,
        resolved: boundRef !== undefined,
      });
    }
  }

  const baseValidation = validateFlowDefinition(definition, { strict: true });
  const validation: FlowValidationResult = {
    ok: baseValidation.ok && importErrorFindings.length === 0,
    findings: [...baseValidation.findings, ...importErrorFindings],
  };

  const outcome = sweepRawSecrets({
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
    credentialMappings,
  }).value;
  return { ok: validation.ok, definition, ...outcome };
}
