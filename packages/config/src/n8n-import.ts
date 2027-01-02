import { isValidKernelPath, parseKernelExpr } from './kernel-expr.js';
import { canonicalizeJson } from './canonical-json.js';
import { compileSchemaPattern } from './form-schema.js';
import { resolveUnicode16PropertyClassFragment } from './unicode16-properties.js';
import { isValidSecretRef, scanRawSecrets } from './secret-scanner.js';
import {
  isValidFiveFieldCron,
  LLM_NODE_LIMITS,
  validateFlowDefinition,
  type FlowValidationFinding,
  type FlowValidationResult,
  type ToolSchemaPinDescriptor,
} from './validator.js';
import {
  isPublicHttpsUrl,
  isValidLlmModelName,
  LLM_MAX_TOKENS,
  type LlmProviderKind,
} from './wave4-contracts.js';
import type { WebhookProviderId } from './webhook-providers.js';

type RecordValue = Record<string, unknown>;

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_N8N_NODES = 200;
const PASSTHROUGH_NODE_TYPES = new Set(['branch', 'switch', 'wait', 'noop']);
const ARRAY_BODY_NODE_TYPES = new Set(['limit', 'sort', 'dedupe', 'aggregate', 'compare_datasets']);
const ARRAY_OUTPUT_NODE_TYPES = new Set(['http_request', 'split_out', 'sort', 'limit', 'dedupe', 'code']);

export type N8nToolDescriptor = ToolSchemaPinDescriptor & {
  readonly sideEffects?: 'none' | 'idempotent' | 'non_idempotent';
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly destructiveHint?: boolean;
  };
};

export type N8nMigrationStatus = 'complete' | 'partial' | 'blocked';

export type N8nMigrationAssessmentStatus = 'ready' | 'needs_review' | 'blocked';

export type N8nMigrationStepDiffStatus = 'translated' | 'placeholder' | 'manual_review' | 'dropped';

export interface N8nMigrationStepDiff {
  readonly sourceName: string;
  readonly sourceType: string;
  readonly translatedId: string | null;
  readonly translatedType: string | null;
  readonly status: N8nMigrationStepDiffStatus;
  readonly note?: string;
}

export interface N8nMigrationAssessment {
  readonly status: N8nMigrationAssessmentStatus;
  readonly totalSteps: number;
  readonly translatedSteps: number;
  readonly unresolvedPlaceholderCount: number;
  readonly manualReviewCount: number;
  readonly accountsRequired: readonly string[];
  readonly activationBlocked: boolean;
  readonly stepDiffs: readonly N8nMigrationStepDiff[];
}

export interface N8nImportOptions {
  readonly slug?: string;
  readonly title?: string;
  readonly connectProfileSlug?: string;
  readonly timezone?: string;
  readonly now?: number;
  readonly toolDescriptors?:
    | ReadonlyMap<string, N8nToolDescriptor>
    | Readonly<Record<string, N8nToolDescriptor>>
    | ReadonlyArray<N8nToolDescriptor>;
  readonly strictUnmappedSaas?: boolean;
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
  readonly notes: readonly string[];
  readonly validation: FlowValidationResult;
  readonly migrationStatus: N8nMigrationStatus;
  readonly unresolvedPlaceholderIds: readonly string[];
  readonly manualReviewNodeIds: readonly string[];
  readonly migrationAssessment: N8nMigrationAssessment;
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

function classifyItemListsOperation(params: RecordValue): string {
  const op = typeof params.operation === 'string' ? params.operation : 'splitOutItems';
  switch (op) {
    case 'splitOutItems':
      return 'split_out';
    case 'sort':
      return 'sort';
    case 'limit':
      return 'limit';
    case 'removeDuplicates':
      return 'dedupe';
    case 'concatenateItems':
    case 'summarize':
      return 'aggregate';
    default:
      return 'noop';
  }
}

type SingleShotLlmKind = 'openai' | 'anthropic' | 'gemini' | 'chainllm';

function classifySingleShotLlmKind(lower: string, params: RecordValue): SingleShotLlmKind | null {
  if (lower === '@n8n/n8n-nodes-langchain.chainllm') return 'chainllm';
  const resource = typeof params.resource === 'string' ? params.resource.trim().toLowerCase() : '';
  const operation = typeof params.operation === 'string' ? params.operation.trim().toLowerCase() : '';
  if (lower === 'n8n-nodes-base.openai' || lower === '@n8n/n8n-nodes-langchain.openai') {
    const okResource = resource === '' || resource === 'text' || resource === 'chat' || resource === 'message' || resource === 'response';
    const okOperation = operation === '' || operation === 'message' || operation === 'complete' || operation === 'chat' || operation === 'response' || operation === 'create';
    return okResource && okOperation ? 'openai' : null;
  }
  if (lower === 'n8n-nodes-base.anthropic' || lower === '@n8n/n8n-nodes-langchain.anthropic') {
    const okResource = resource === '' || resource === 'text' || resource === 'message';
    const okOperation = operation === '' || operation === 'message' || operation === 'complete' || operation === 'create';
    return okResource && okOperation ? 'anthropic' : null;
  }
  if (lower === '@n8n/n8n-nodes-langchain.googlegemini') {
    const okResource = resource === '' || resource === 'text' || resource === 'message';
    const okOperation = operation === '' || operation === 'message' || operation === 'complete' || operation === 'create';
    return okResource && okOperation ? 'gemini' : null;
  }
  return null;
}

function classifyActionNodeType(rawType: string, params?: RecordValue): string {
  const lower = rawType.toLowerCase();
  if (classifySingleShotLlmKind(lower, params ?? {}) !== null) {
    return 'llm';
  }
  switch (lower) {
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
      return 'split_out';
    case 'n8n-nodes-base.itemlists':
      return classifyItemListsOperation(params ?? {});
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
    case 'n8n-nodes-base.executeworkflow':
      return 'subflow';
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
  if (lower === 'n8n-nodes-base.aggregate' || (lower === 'n8n-nodes-base.itemlists' && params.operation === 'concatenateItems')) {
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

function looksLikeQueryKeySecret(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text.length < 16 || /\s/.test(text) || isN8nExpressionString(text)) return false;
  return /[A-Za-z]/.test(text) && /\d/.test(text);
}

function isSecretQueryField(name: string, value: unknown): boolean {
  return (name.trim().toLowerCase() === 'key' && looksLikeQueryKeySecret(value)) || isSecretHeaderField(name, value);
}

function safeLabel(text: string): string {
  return holdsRawSecret(text) ? REDACTED : text;
}

function buildMigrationPlaceholderNode(
  id: string,
  title: unknown,
  sourceNodeType: string,
  placeholderReason: string,
  extraConfig?: RecordValue,
): RecordValue {
  const safeType = safeLabel(sourceNodeType).slice(0, 160);
  const safeReason = safeLabel(placeholderReason).slice(0, 512);
  const config: RecordValue = {
    migrationPlaceholder: true,
    placeholderReason: safeReason,
    sourceNodeType: safeType,
    ...(extraConfig ?? {}),
  };
  return {
    id,
    type: 'noop',
    title,
    migrationPlaceholder: true,
    placeholderReason: safeReason,
    sourceNodeType: safeType,
    config,
  };
}

function isMigrationPlaceholderNode(node: RecordValue): boolean {
  return (
    node.type === 'noop' &&
    (node.migrationPlaceholder === true || (isRecord(node.config) && node.config.migrationPlaceholder === true))
  );
}

function detectUnsupportedN8nCodeHelpers(rawJs: string): string[] {
  const found: string[] = [];
  let matchedSpecificInput = false;
  if (/\$input\s*\.\s*all\s*\(/.test(rawJs)) {
    found.push('$input.all()');
    matchedSpecificInput = true;
  }
  if (/\$input\s*\.\s*first\s*\(/.test(rawJs)) {
    found.push('$input.first()');
    matchedSpecificInput = true;
  }
  if (/\$input\s*\.\s*last\s*\(/.test(rawJs)) {
    found.push('$input.last()');
    matchedSpecificInput = true;
  }
  if (/\$input\s*\.\s*item\b/.test(rawJs)) {
    found.push('$input.item');
    matchedSpecificInput = true;
  }
  if (!matchedSpecificInput && /\$input\b/.test(rawJs)) {
    found.push('$input');
  }
  if (/\$items\b/.test(rawJs)) {
    found.push('$items');
  }
  if (/\$node\s*\[/.test(rawJs)) {
    found.push('$node[...]');
  } else if (/\$node\b/.test(rawJs)) {
    found.push('$node');
  }
  if (/(?<![A-Za-z0-9_$])\$\s*\(\s*['"`]/.test(rawJs)) {
    found.push("$('...')");
  }
  return found;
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
  ['openrouter', 'openrouter', 'api_key'],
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

const CUSTOM_HEADER_TOKEN_RE = /^(?:X-[A-Za-z0-9-]+|Api-Key|Authorization)$/i;

function resolveCustomHttpHeaderName(rawNode: RawN8nNode): string | null {
  const params = rawNode.parameters;
  const opts = isRecord(params.options) ? params.options : {};
  const credEntry = isRecord(rawNode.credentials) && isRecord(rawNode.credentials.httpHeaderAuth)
    ? rawNode.credentials.httpHeaderAuth
    : null;
  const credData = credEntry && isRecord(credEntry.data) ? credEntry.data : null;
  const explicitCandidates: unknown[] = [
    params.headerName,
    params.authHeaderName,
    opts.headerName,
    opts.authHeaderName,
    credEntry?.headerName,
    credData?.name,
  ];
  for (const candidate of explicitCandidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (trimmed && !FORBIDDEN_KEYS.has(trimmed) && VALID_HTTP_HEADER_RE.test(trimmed) && !holdsRawSecret(trimmed)) {
      return trimmed;
    }
  }
  if (credEntry && typeof credEntry.name === 'string') {
    const trimmed = credEntry.name.trim();
    if (CUSTOM_HEADER_TOKEN_RE.test(trimmed) && VALID_HTTP_HEADER_RE.test(trimmed) && !holdsRawSecret(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

function planHttpAuth(
  params: RecordValue,
  connectProfileSlug: string,
  credKey: string,
  customHeaderName?: string | null,
): HttpAuthPlan {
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
    case 'httpHeaderAuth': {
      const header = customHeaderName && VALID_HTTP_HEADER_RE.test(customHeaderName) ? customHeaderName : 'Authorization';
      return {
        kind: 'header',
        header,
        value: { $secretRef: `connect:${connectProfileSlug}/http_header_${credKey}` },
        guidance:
          header === 'Authorization'
            ? `Bind the header value in Archway Connect profile "${connectProfileSlug}" as key http_header_${credKey} and rename the header if the n8n credential used a custom header name.`
            : `Bind the ${header} value in Archway Connect profile "${connectProfileSlug}" as key http_header_${credKey}.`,
      };
    }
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

function consumeUnicodePropertyEscape(chars: readonly string[], startIndex: number): number | null {
  const kind = chars[startIndex + 1];
  if ((kind !== 'p' && kind !== 'P') || chars[startIndex + 2] !== '{') return null;
  let end = startIndex + 3;
  while (end < chars.length && chars[end] !== '}') {
    end += 1;
  }
  if (end >= chars.length || end === startIndex + 3) return null;
  const spec = chars.slice(startIndex + 3, end).join('');
  if (resolveUnicode16PropertyClassFragment(spec, kind === 'P') === null) return null;
  return end + 1;
}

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
      if (escaped === 'p' || escaped === 'P') {
        const nextIndex = consumeUnicodePropertyEscape(chars, index);
        if (nextIndex === null) return false;
        index = nextIndex;
      } else {
        if (escaped === undefined || !AGENT_PATTERN_ESCAPABLE.test(escaped)) return false;
        index += 2;
      }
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
          if (escaped === 'p' || escaped === 'P') {
            const nextIndex = consumeUnicodePropertyEscape(chars, index);
            if (nextIndex === null) return false;
            index = nextIndex;
          } else {
            if (escaped === undefined || !AGENT_PATTERN_ESCAPABLE.test(escaped)) return false;
            index += 2;
          }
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
  return compileSchemaPattern(pattern, { allowLegacyPatterns: true }) !== null;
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
    if (typeof schema.pattern === 'string') {
      if (length > 4096 || !isSupportedAgentPattern(schema.pattern)) return false;
      const compiled = compileSchemaPattern(schema.pattern, { allowLegacyPatterns: true });
      if (compiled === null || !compiled.test(value)) return false;
    }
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

function unwrapResourceLocator(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const keys = Object.keys(value);
  if (Object.hasOwn(value, 'value') && keys.every(k => RESOURCE_LOCATOR_KEYS.has(k))) {
    return value.value;
  }
  return value;
}

function resolveToolDescriptor(
  descriptors: N8nImportOptions['toolDescriptors'],
  toolName: string,
): N8nToolDescriptor | undefined {
  if (!descriptors) return undefined;
  if (descriptors instanceof Map) return descriptors.get(toolName);
  if (Array.isArray(descriptors)) return descriptors.find(entry => entry && entry.name === toolName);
  return Object.hasOwn(descriptors, toolName) ? (descriptors as Record<string, N8nToolDescriptor>)[toolName] : undefined;
}

type PlannedSort =
  | { readonly supported: true; readonly keys: Array<{ field: string; direction: 'asc' | 'desc' }>; readonly defaulted: boolean }
  | { readonly supported: false; readonly reason: string };

function planSortNode(params: RecordValue): PlannedSort {
  if (params.type === 'random' || params.type === 'code') {
    return { supported: false, reason: `sort mode "${String(params.type)}" cannot be expressed as deterministic field sorting` };
  }
  const sortUi = isRecord(params.sortFieldsUi) ? params.sortFieldsUi : null;
  const rawFields = sortUi && Array.isArray(sortUi.sortField) ? sortUi.sortField : null;
  if (rawFields === null || rawFields.length === 0) {
    return { supported: true, keys: [], defaulted: true };
  }
  const keys: Array<{ field: string; direction: 'asc' | 'desc' }> = [];
  for (const entry of rawFields) {
    if (!isRecord(entry) || typeof entry.fieldName !== 'string' || !entry.fieldName.trim()) {
      return { supported: false, reason: 'sort field entry is missing fieldName' };
    }
    const safeField = toSafePathSegments(entry.fieldName.trim());
    if (!safeField) {
      return { supported: false, reason: `sort field "${safeLabel(entry.fieldName)}" is not a valid dot path` };
    }
    const rawOrder = typeof entry.order === 'string' ? entry.order.toLowerCase() : 'ascending';
    if (rawOrder !== 'ascending' && rawOrder !== 'asc' && rawOrder !== 'descending' && rawOrder !== 'desc') {
      return { supported: false, reason: `unsupported sort order "${safeLabel(rawOrder)}"` };
    }
    keys.push({ field: safeField, direction: rawOrder === 'descending' || rawOrder === 'desc' ? 'desc' : 'asc' });
  }
  return { supported: true, keys, defaulted: false };
}

type PlannedDedupe =
  | { readonly supported: true; readonly field?: string; readonly keyExpr?: string; readonly scopeKey?: string }
  | { readonly supported: false; readonly reason: string };

function extractDedupeFields(raw: unknown): string[] {
  if (typeof raw === 'string') {
    return raw.split(',').map(part => part.trim()).filter(Boolean);
  }
  if (Array.isArray(raw)) {
    return raw.flatMap((entry): string[] => {
      if (typeof entry === 'string' && entry.trim()) return [entry.trim()];
      if (isRecord(entry) && typeof entry.fieldName === 'string' && entry.fieldName.trim()) return [entry.fieldName.trim()];
      return [];
    });
  }
  if (isRecord(raw) && typeof raw.value === 'string') {
    return extractDedupeFields(raw.value);
  }
  if (isRecord(raw) && Array.isArray(raw.fields)) {
    return extractDedupeFields(raw.fields);
  }
  return [];
}

function planDedupeNode(params: RecordValue, slug: string, nodeId: string): PlannedDedupe {
  const scopeKey =
    params.operation === 'removeItemsSeenInPreviousExecutions' ? `${slug}:${nodeId}` : undefined;
  const hasExplicitFields = params.fieldsToCompare !== undefined && extractDedupeFields(params.fieldsToCompare).length > 0;
  const compare =
    typeof params.compare === 'string'
      ? params.compare
      : hasExplicitFields
        ? 'selectedFields'
        : 'allFields';
  if (compare === 'allFields') {
    return { supported: true, keyExpr: 'loop.item', ...(scopeKey ? { scopeKey } : {}) };
  }
  if (compare === 'selectedFields') {
    const rawFields = extractDedupeFields(params.fieldsToCompare);
    if (rawFields.length === 0) {
      return { supported: false, reason: 'removeDuplicates compare="selectedFields" has no fieldsToCompare configured' };
    }
    const safeFields: string[] = [];
    for (const f of rawFields) {
      const safe = toSafePathSegments(f);
      if (!safe || !isValidKernelPath(`loop.item.${safe}`)) {
        return { supported: false, reason: `removeDuplicates field "${safeLabel(f)}" is not a valid dot path` };
      }
      safeFields.push(safe);
    }
    if (safeFields.length === 1) {
      const only = safeFields[0]!;
      const plainField = !only.includes('-') && only.split('.').every(seg => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(seg));
      return plainField
        ? { supported: true, field: only, ...(scopeKey ? { scopeKey } : {}) }
        : { supported: true, keyExpr: `loop.item.${only}`, ...(scopeKey ? { scopeKey } : {}) };
    }
    const parts = safeFields.map(
      f => `str(len(str(coalesce(loop.item.${f}, '__null__')))), ':', str(coalesce(loop.item.${f}, '__null__'))`,
    );
    const keyExpr = `concat(${parts.join(", '|', ")})`;
    try {
      parseKernelExpr(keyExpr);
    } catch {
      return { supported: false, reason: 'removeDuplicates selectedFields exceeds expression limits' };
    }
    return { supported: true, keyExpr, ...(scopeKey ? { scopeKey } : {}) };
  }
  return { supported: false, reason: `removeDuplicates compare mode "${safeLabel(compare)}" is not supported` };
}

type PlannedCompareDatasets =
  | { readonly supported: true; readonly keyField: string }
  | { readonly supported: false; readonly reason: string };

function planCompareDatasetsNode(params: RecordValue): PlannedCompareDatasets {
  const mergeBy = isRecord(params.mergeByFields) ? params.mergeByFields : null;
  const rawValues = mergeBy && Array.isArray(mergeBy.values) ? mergeBy.values.filter(isRecord) : [];
  if (rawValues.length === 0) {
    return { supported: false, reason: 'compareDatasets has no mergeByFields.values configured' };
  }
  if (rawValues.length > 1) {
    return { supported: false, reason: 'compareDatasets with multiple join fields is not supported by single-key compare_datasets' };
  }
  const pair = rawValues[0]!;
  const rawF1 = typeof pair.field1 === 'string' ? pair.field1.trim() : '';
  const rawF2 = typeof pair.field2 === 'string' && pair.field2.trim() ? pair.field2.trim() : rawF1;
  const safe1 = rawF1 ? toSafePathSegments(rawF1) : null;
  const safe2 = rawF2 ? toSafePathSegments(rawF2) : null;
  if (!safe1) {
    return { supported: false, reason: `compareDatasets field1 "${safeLabel(rawF1)}" is missing or invalid` };
  }
  if (safe2 && safe2 !== safe1) {
    return { supported: false, reason: `compareDatasets joins mismatched field names "${safeLabel(safe1)}" vs "${safeLabel(safe2)}"` };
  }
  return { supported: true, keyField: safe1 };
}

type PlannedMerge =
  | { readonly supported: true; readonly mode: 'wait_all_reachable' | 'first_completed' | 'join_by_key'; readonly joinKey?: string }
  | { readonly supported: false; readonly code: string; readonly reason: string };

function planMergeNode(params: RecordValue): PlannedMerge {
  const mode = typeof params.mode === 'string' ? params.mode : 'append';
  if (mode === 'append') {
    return { supported: true, mode: 'wait_all_reachable' };
  }
  if (mode === 'chooseBranch') {
    return { supported: true, mode: 'first_completed' };
  }
  if (mode === 'sqlQuery' || mode === 'combineBySql') {
    return {
      supported: false,
      code: 'N8N_MERGE_SQL_UNSUPPORTED',
      reason: 'SQL query merge mode cannot be translated to a native Flows merge node; use a code node or SQL query step instead.',
    };
  }
  if (mode === 'combine' || mode === 'mergeByKey' || mode === 'mergeByFields') {
    const combineBy = typeof params.combineBy === 'string'
      ? params.combineBy
      : typeof params.combinationMode === 'string'
        ? params.combinationMode
        : 'combineByFields';
    if (combineBy === 'combineBySql' || combineBy === 'sqlQuery') {
      return {
        supported: false,
        code: 'N8N_MERGE_SQL_UNSUPPORTED',
        reason: 'SQL query merge mode cannot be translated to a native Flows merge node; use a code node instead.',
      };
    }
    if (combineBy !== 'combineByFields' && combineBy !== 'mergeByFields' && combineBy !== 'fields') {
      return {
        supported: false,
        code: 'N8N_MERGE_MODE_UNSUPPORTED',
        reason: `merge combine mode "${safeLabel(combineBy)}" cannot be translated to a native Flows merge mode`,
      };
    }
    const mergeBy = isRecord(params.mergeByFields) ? params.mergeByFields : null;
    const values = mergeBy && Array.isArray(mergeBy.values) ? mergeBy.values.filter(isRecord) : [];
    let f1 = '';
    let f2 = '';
    if (values.length === 1) {
      f1 = typeof values[0]!.field1 === 'string' ? values[0]!.field1.trim() : '';
      f2 = typeof values[0]!.field2 === 'string' && values[0]!.field2.trim() ? values[0]!.field2.trim() : f1;
    } else if (values.length > 1) {
      return {
        supported: false,
        code: 'N8N_MERGE_MODE_UNSUPPORTED',
        reason: 'combine merge with multiple join keys is not supported by join_by_key',
      };
    } else if (typeof params.propertyName1 === 'string' && params.propertyName1.trim()) {
      f1 = params.propertyName1.trim();
      f2 = typeof params.propertyName2 === 'string' && params.propertyName2.trim() ? params.propertyName2.trim() : f1;
    }
    const safe1 = f1 ? toSafePathSegments(f1) : null;
    const safe2 = f2 ? toSafePathSegments(f2) : null;
    if (!safe1) {
      return {
        supported: false,
        code: 'N8N_MERGE_MODE_UNSUPPORTED',
        reason: 'combine merge requires a valid mergeByFields key',
      };
    }
    if (safe2 && safe2 !== safe1) {
      return {
        supported: false,
        code: 'N8N_MERGE_MODE_UNSUPPORTED',
        reason: `combine merge joins mismatched field names "${safeLabel(safe1)}" vs "${safeLabel(safe2)}"`,
      };
    }
    return { supported: true, mode: 'join_by_key', joinKey: safe1 };
  }
  return {
    supported: false,
    code: 'N8N_MERGE_MODE_UNSUPPORTED',
    reason: `merge mode "${safeLabel(mode)}" is not supported`,
  };
}

type PlannedHttpPagination =
  | { readonly kind: 'none' }
  | { readonly kind: 'mapped'; readonly pagination: RecordValue; readonly clampedMaxPages?: number }
  | { readonly kind: 'unsupported'; readonly reason: string };

const PAGINATION_QUERY_PARAM_RE = /^[A-Za-z0-9_.\[\]-]{1,64}$/;

function validPaginationDotPath(path: string, allowRoot: boolean): boolean {
  if (allowRoot && path === '$') return true;
  const parts = path.split('.');
  return parts.length >= 1 && parts.length <= 8 && parts.every(p => p.length >= 1 && p.length <= 64 && !FORBIDDEN_KEYS.has(p));
}

function planHttpPagination(params: RecordValue): PlannedHttpPagination {
  const opts = isRecord(params.options) ? params.options : null;
  const rawPag = opts && isRecord(opts.pagination) ? opts.pagination : null;
  const pag = rawPag && isRecord(rawPag.parameters) ? rawPag.parameters : rawPag;
  if (!pag) return { kind: 'none' };
  const mode = typeof pag.paginationMode === 'string' ? pag.paginationMode : '';
  if (!mode || mode === 'off') return { kind: 'none' };

  let maxPages: number | undefined;
  let clampedMaxPages: number | undefined;
  const rawMax = pag.maxRequests;
  if (typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 1) {
    const floored = Math.floor(rawMax);
    if (floored > 10) {
      maxPages = 10;
      clampedMaxPages = floored;
    } else {
      maxPages = floored;
    }
  }

  if (mode === 'responseContainsNextURL') {
    const nextUrl = typeof pag.nextURL === 'string' ? pag.nextURL.trim() : '';
    if (!nextUrl) {
      return { kind: 'unsupported', reason: 'responseContainsNextURL pagination has no nextURL expression' };
    }
    if (/\$response\.headers(?:\.link|\[['"]link['"]\])/i.test(nextUrl)) {
      return {
        kind: 'mapped',
        pagination: { mode: 'link_header', ...(maxPages !== undefined ? { maxPages } : {}) },
        ...(clampedMaxPages !== undefined ? { clampedMaxPages } : {}),
      };
    }
    const cursorMatch = /[?&]([A-Za-z0-9_.\[\]-]{1,64})=\{\{\s*\$response\.body\.([A-Za-z0-9_.-]+)\s*\}\}/.exec(nextUrl);
    if (cursorMatch && PAGINATION_QUERY_PARAM_RE.test(cursorMatch[1]!) && validPaginationDotPath(cursorMatch[2]!, false)) {
      return {
        kind: 'mapped',
        pagination: {
          mode: 'json_cursor',
          cursorPath: cursorMatch[2]!,
          queryParam: cursorMatch[1]!,
          ...(maxPages !== undefined ? { maxPages } : {}),
        },
        ...(clampedMaxPages !== undefined ? { clampedMaxPages } : {}),
      };
    }
    const bareBodyCursor = /^\s*=?\s*\{\{\s*\$response\.body\.([A-Za-z0-9_.-]+)\s*\}\}\s*$/.exec(nextUrl);
    if (bareBodyCursor && validPaginationDotPath(bareBodyCursor[1]!, false)) {
      return {
        kind: 'mapped',
        pagination: {
          mode: 'json_cursor',
          cursorPath: bareBodyCursor[1]!,
          queryParam: 'cursor',
          ...(maxPages !== undefined ? { maxPages } : {}),
        },
        ...(clampedMaxPages !== undefined ? { clampedMaxPages } : {}),
      };
    }
    return { kind: 'unsupported', reason: 'responseContainsNextURL expression could not be mapped to link_header or json_cursor' };
  }

  if (mode === 'updateParameterInEachRequest') {
    const paramList = isRecord(pag.parameters) && Array.isArray(pag.parameters.parameters)
      ? pag.parameters.parameters.filter(isRecord)
      : [];
    const qsParams = paramList.filter(p => (p.type === undefined || p.type === 'qs') && typeof p.name === 'string' && PAGINATION_QUERY_PARAM_RE.test(p.name.trim()));
    for (const entry of qsParams) {
      const pName = (entry.name as string).trim();
      const val = typeof entry.value === 'string' ? entry.value.trim() : '';
      const cursorMatch = /\$response\.body\.([A-Za-z0-9_.-]+)/.exec(val);
      if (cursorMatch && validPaginationDotPath(cursorMatch[1]!, false)) {
        return {
          kind: 'mapped',
          pagination: {
            mode: 'json_cursor',
            cursorPath: cursorMatch[1]!,
            queryParam: pName,
            ...(maxPages !== undefined ? { maxPages } : {}),
          },
          ...(clampedMaxPages !== undefined ? { clampedMaxPages } : {}),
        };
      }
      if (/\$pageCount\b/.test(val)) {
        const multMatch = /\$pageCount\s*\*\s*(\d+)/.exec(val) ?? /(\d+)\s*\*\s*\$pageCount/.exec(val);
        let limit = multMatch ? Number(multMatch[1]) : 50;
        let limitParam: string | undefined;
        if (isRecord(params.queryParameters) && Array.isArray(params.queryParameters.parameters)) {
          for (const qp of params.queryParameters.parameters) {
            if (!isRecord(qp) || typeof qp.name !== 'string') continue;
            const qn = qp.name.trim();
            if (/^(?:limit|per_page|page_size|pageSize|count)$/i.test(qn) && qn !== pName && PAGINATION_QUERY_PARAM_RE.test(qn)) {
              const parsedLimit = Number(qp.value);
              if (Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 10_000) {
                limit = parsedLimit;
                limitParam = qn;
              }
            }
          }
        }
        if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) limit = 50;
        const startOffset = /\$pageCount\s*\+\s*1\b/.test(val) ? 1 : 0;
        const itemsMatch = typeof pag.completeExpression === 'string'
          ? /\$response\.body\.([A-Za-z0-9_.-]+)\.length/.exec(pag.completeExpression)
          : null;
        const itemsPath = itemsMatch && validPaginationDotPath(itemsMatch[1]!, false) ? itemsMatch[1]! : '$';
        return {
          kind: 'mapped',
          pagination: {
            mode: 'offset',
            offsetParam: pName,
            ...(limitParam ? { limitParam } : {}),
            limit,
            startOffset,
            itemsPath,
            ...(maxPages !== undefined ? { maxPages } : {}),
          },
          ...(clampedMaxPages !== undefined ? { clampedMaxPages } : {}),
        };
      }
    }
    return { kind: 'unsupported', reason: 'updateParameterInEachRequest pagination could not be mapped to json_cursor or offset' };
  }

  return { kind: 'unsupported', reason: `pagination mode "${safeLabel(mode)}" is not supported` };
}

interface SaasOperationSpec {
  readonly tool: string;
  readonly alternateTools?: readonly string[];
  readonly returnsCollection?: boolean;
  readonly collectionField?: string;
  readonly maxSinglePageLimit?: number;
  readonly consumedParams?: readonly string[];
  readonly consumedNestedParams?: Readonly<Record<string, readonly string[]>>;
  readonly extractArgs: (params: RecordValue) => RecordValue;
}

const SAAS_STRUCTURAL_PARAMS = new Set(['resource', 'operation', 'authentication', 'notice']);
const SAAS_NESTED_PARAM_CONTAINERS = new Set(['options', 'additionalFields', 'updateFields', 'otherOptions', 'filters']);

function isMeaningfulSaasParamValue(value: unknown): boolean {
  if (value === undefined || value === null || value === '' || value === false) return false;
  if (Array.isArray(value)) return value.some(isMeaningfulSaasParamValue);
  if (isRecord(value)) {
    return Object.values(value).some(isMeaningfulSaasParamValue);
  }
  return true;
}

function detectDroppedSaasParameters(spec: SaasOperationSpec, params: RecordValue): string[] {
  const dropped: string[] = [];
  const consumedTop = new Set(spec.consumedParams ?? []);
  const consumedNested = spec.consumedNestedParams ?? {};

  for (const [key, val] of Object.entries(params)) {
    if (FORBIDDEN_KEYS.has(key) || SAAS_STRUCTURAL_PARAMS.has(key)) continue;
    if (SAAS_NESTED_PARAM_CONTAINERS.has(key) && isRecord(val)) {
      const allowedSub = new Set(own(consumedNested, key) ?? []);
      for (const [subKey, subVal] of Object.entries(val)) {
        if (FORBIDDEN_KEYS.has(subKey)) continue;
        if (allowedSub.has(subKey)) continue;
        if (isMeaningfulSaasParamValue(subVal)) {
          dropped.push(`${key}.${subKey}`);
        }
      }
      continue;
    }
    if (consumedTop.has(key)) continue;
    if (isMeaningfulSaasParamValue(val)) {
      dropped.push(key);
    }
  }

  if (spec.maxSinglePageLimit !== undefined) {
    const rawLimit = params.limit ?? (isRecord(params.options) ? params.options.limit : undefined);
    if (typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > spec.maxSinglePageLimit) {
      dropped.push(`limit (${rawLimit} exceeds single-page max ${spec.maxSinglePageLimit})`);
    }
  }

  return dropped;
}

const SHOPIFY_TOPIC_ENUM_ALIASES: Readonly<Record<string, string>> = {
  orders_paid: 'orders/paid',
  orders_create: 'orders/create',
  orders_created: 'orders/create',
  orders_cancelled: 'orders/cancelled',
  orders_canceled: 'orders/cancelled',
  orders_updated: 'orders/updated',
  orders_update: 'orders/updated',
  orders_fulfilled: 'orders/fulfilled',
  orders_partially_fulfilled: 'orders/partially_fulfilled',
  orders_delete: 'orders/delete',
  orders_edited: 'orders/edited',
  customers_create: 'customers/create',
  customers_update: 'customers/update',
  customers_delete: 'customers/delete',
  customers_enable: 'customers/enable',
  customers_disable: 'customers/disable',
  products_create: 'products/create',
  products_update: 'products/update',
  products_delete: 'products/delete',
  refunds_create: 'refunds/create',
  checkouts_create: 'checkouts/create',
  checkouts_update: 'checkouts/update',
  checkouts_delete: 'checkouts/delete',
  fulfillments_create: 'fulfillments/create',
  fulfillments_update: 'fulfillments/update',
  inventory_levels_update: 'inventory_levels/update',
  inventory_items_create: 'inventory_items/create',
  inventory_items_update: 'inventory_items/update',
  app_uninstalled: 'app/uninstalled',
};

const WEBHOOK_EVENT_TYPE_RE = /^[A-Za-z0-9._:/-]+$/;

function resolveShopifyTriggerEventTypes(params: RecordValue): {
  readonly eventTypes: string[];
  readonly unresolvedReason?: string;
} {
  const rawTopic = params.topic !== undefined ? params.topic : params.topics;
  if (rawTopic === undefined || rawTopic === null) {
    return { eventTypes: [], unresolvedReason: 'missing Shopify trigger topic parameter' };
  }
  const entries = Array.isArray(rawTopic) ? rawTopic : [rawTopic];
  if (entries.length === 0) {
    return { eventTypes: [], unresolvedReason: 'empty Shopify trigger topic list' };
  }
  const resolved: string[] = [];
  const seen = new Set<string>();
  let unresolvedReason: string | undefined;
  for (const entry of entries) {
    if (typeof entry !== 'string') {
      unresolvedReason ??= 'Shopify trigger topic is not a static string';
      continue;
    }
    const trimmed = entry.trim();
    if (!trimmed) {
      unresolvedReason ??= 'Shopify trigger topic is empty';
      continue;
    }
    if (trimmed.startsWith('=') || trimmed.includes('{{') || trimmed.includes('}}')) {
      unresolvedReason ??= `Shopify trigger topic "${safeLabel(trimmed)}" is a dynamic expression that cannot be resolved statically`;
      continue;
    }
    if (contentHoldsRawSecret(trimmed)) {
      unresolvedReason ??= 'Shopify trigger topic contained sensitive content and was stripped';
      continue;
    }
    const lower = trimmed.toLowerCase();
    const normalized = own(SHOPIFY_TOPIC_ENUM_ALIASES, lower) ?? lower;
    if (normalized.length > 128 || !WEBHOOK_EVENT_TYPE_RE.test(normalized)) {
      unresolvedReason ??= `Shopify trigger topic "${safeLabel(trimmed)}" is not a valid webhook event type`;
      continue;
    }
    if (!seen.has(normalized) && resolved.length < 50) {
      seen.add(normalized);
      resolved.push(normalized);
    }
  }
  if (resolved.length === 0 && !unresolvedReason) {
    unresolvedReason = 'Shopify trigger topic could not be resolved statically';
  }
  return { eventTypes: resolved, ...(unresolvedReason ? { unresolvedReason } : {}) };
}

const COLLECTION_ENVELOPE_FIELDS = new Set([
  'orders', 'products', 'messages', 'items', 'data', 'results', 'records', 'values', 'rows', 'entries', 'list',
  'next_cursor', 'nextCursor', 'cursor', 'count', 'total', 'has_more', 'hasMore', 'length', 'pageInfo', 'page_info',
]);

function collectStepOutputFieldAccesses(value: unknown, targetStepId: string, out = new Set<string>(), depth = 0): Set<string> {
  if (depth > 24 || value === null || value === undefined) return out;
  const escapedId = targetStepId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const dotRe = new RegExp(`\\bsteps\\.${escapedId}\\.output\\.([A-Za-z_][A-Za-z0-9_-]*)`, 'g');
  const bracketRe = new RegExp(`\\bsteps\\.${escapedId}\\.output\\[['"]([A-Za-z_][A-Za-z0-9_-]*)['"]\\]`, 'g');
  const scanStr = (text: string) => {
    let m: RegExpExecArray | null;
    dotRe.lastIndex = 0;
    while ((m = dotRe.exec(text)) !== null) {
      if (m[1]) out.add(m[1]);
    }
    bracketRe.lastIndex = 0;
    while ((m = bracketRe.exec(text)) !== null) {
      if (m[1]) out.add(m[1]);
    }
  };
  if (typeof value === 'string') {
    scanStr(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStepOutputFieldAccesses(item, targetStepId, out, depth + 1);
    return out;
  }
  if (isRecord(value)) {
    for (const child of Object.values(value)) {
      collectStepOutputFieldAccesses(child, targetStepId, out, depth + 1);
    }
  }
  return out;
}

function collectRawN8nJsonFieldAccesses(
  value: unknown,
  collectionSourceName: string,
  includeDirectJson: boolean,
  out = new Set<string>(),
  depth = 0,
): Set<string> {
  if (depth > 24 || value === null || value === undefined) return out;
  const escapedName = collectionSourceName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const namedDotRe = new RegExp(`\\$\\(\\s*['"]${escapedName}['"]\\s*\\)\\.(?:item|first\\(\\))\\.json\\.([A-Za-z_][A-Za-z0-9_-]*)`, 'g');
  const namedBracketRe = new RegExp(`\\$\\(\\s*['"]${escapedName}['"]\\s*\\)\\.(?:item|first\\(\\))\\.json\\[['"]([A-Za-z_][A-Za-z0-9_-]*)['"]\\]`, 'g');
  const directDotRe = /\$json\.([A-Za-z_][A-Za-z0-9_-]*)/g;
  const directBracketRe = /\$json\[['"]([A-Za-z_][A-Za-z0-9_-]*)['"]\]/g;
  const scanStr = (text: string) => {
    let m: RegExpExecArray | null;
    namedDotRe.lastIndex = 0;
    while ((m = namedDotRe.exec(text)) !== null) if (m[1]) out.add(m[1]);
    namedBracketRe.lastIndex = 0;
    while ((m = namedBracketRe.exec(text)) !== null) if (m[1]) out.add(m[1]);
    if (includeDirectJson) {
      directDotRe.lastIndex = 0;
      while ((m = directDotRe.exec(text)) !== null) if (m[1]) out.add(m[1]);
      directBracketRe.lastIndex = 0;
      while ((m = directBracketRe.exec(text)) !== null) if (m[1]) out.add(m[1]);
    }
  };
  if (typeof value === 'string') {
    scanStr(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectRawN8nJsonFieldAccesses(item, collectionSourceName, includeDirectJson, out, depth + 1);
    return out;
  }
  if (isRecord(value)) {
    for (const child of Object.values(value)) {
      collectRawN8nJsonFieldAccesses(child, collectionSourceName, includeDirectJson, out, depth + 1);
    }
  }
  return out;
}

const SAAS_NODE_SPECS: Readonly<Record<string, { readonly defaultKey: string; readonly operations: Readonly<Record<string, SaasOperationSpec>> }>> = {
  'n8n-nodes-base.shopify': {
    defaultKey: 'order/get',
    operations: {
      'order/get': {
        tool: 'shopify_get_order',
        consumedParams: ['orderId', 'order_id'],
        extractArgs: p => {
          const orderId = unwrapResourceLocator(p.orderId ?? p.order_id);
          return { ...(orderId !== undefined ? { order_id: orderId } : {}) };
        },
      },
      'order/getAll': {
        tool: 'shopify_list_orders',
        alternateTools: ['shopify_get_order_data'],
        returnsCollection: true,
        collectionField: 'orders',
        maxSinglePageLimit: 250,
        consumedParams: ['cursor', 'limit', 'status', 'financialStatus', 'financial_status', 'fulfillmentStatus', 'fulfillment_status'],
        consumedNestedParams: {
          options: ['cursor', 'limit', 'status', 'financialStatus', 'financial_status', 'fulfillmentStatus', 'fulfillment_status'],
        },
        extractArgs: p => {
          const opts = isRecord(p.options) ? p.options : {};
          const cursor = p.cursor ?? opts.cursor;
          const limit = p.limit ?? opts.limit;
          const status = opts.status ?? p.status;
          const financialStatus = opts.financialStatus ?? opts.financial_status ?? p.financialStatus ?? p.financial_status;
          const fulfillmentStatus = opts.fulfillmentStatus ?? opts.fulfillment_status ?? p.fulfillmentStatus ?? p.fulfillment_status;
          return {
            ...(cursor !== undefined ? { cursor } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(financialStatus !== undefined ? { financial_status: financialStatus } : {}),
            ...(fulfillmentStatus !== undefined ? { fulfillment_status: fulfillmentStatus } : {}),
          };
        },
      },
      'order/create': {
        tool: 'shopify_create_order',
        consumedParams: ['email', 'lineItemsUi'],
        consumedNestedParams: { additionalFields: ['email', 'tags', 'note'] },
        extractArgs: p => {
          const extra = isRecord(p.additionalFields) ? p.additionalFields : {};
          return {
            ...(p.email !== undefined ? { email: p.email } : extra.email !== undefined ? { email: extra.email } : {}),
            ...(p.lineItemsUi !== undefined ? { line_items: p.lineItemsUi } : {}),
            ...(extra.tags !== undefined ? { tags: extra.tags } : {}),
            ...(extra.note !== undefined ? { note: extra.note } : {}),
          };
        },
      },
      'order/update': {
        tool: 'shopify_update_order',
        consumedParams: ['orderId', 'order_id', 'tags', 'note'],
        consumedNestedParams: { updateFields: ['tags', 'note', 'email'] },
        extractArgs: p => {
          const upd = isRecord(p.updateFields) ? p.updateFields : {};
          const orderId = unwrapResourceLocator(p.orderId ?? p.order_id);
          return {
            ...(orderId !== undefined ? { order_id: orderId } : {}),
            ...(upd.tags !== undefined ? { tags: upd.tags } : p.tags !== undefined ? { tags: p.tags } : {}),
            ...(upd.note !== undefined ? { note: upd.note } : p.note !== undefined ? { note: p.note } : {}),
            ...(upd.email !== undefined ? { email: upd.email } : {}),
          };
        },
      },
      'customer/get': {
        tool: 'shopify_get_customer',
        consumedParams: ['customerId', 'customer_id'],
        extractArgs: p => {
          const customerId = unwrapResourceLocator(p.customerId ?? p.customer_id);
          return { ...(customerId !== undefined ? { customer_id: customerId } : {}) };
        },
      },
      'product/get': {
        tool: 'shopify_get_product',
        consumedParams: ['productId', 'product_id'],
        extractArgs: p => {
          const productId = unwrapResourceLocator(p.productId ?? p.product_id);
          return { ...(productId !== undefined ? { product_id: productId } : {}) };
        },
      },
      'product/getAll': {
        tool: 'shopify_list_products',
        alternateTools: ['shopify_get_product_data'],
        returnsCollection: true,
        collectionField: 'products',
        maxSinglePageLimit: 250,
        consumedParams: ['cursor', 'limit', 'status'],
        consumedNestedParams: {
          options: ['cursor', 'limit', 'status'],
        },
        extractArgs: p => {
          const opts = isRecord(p.options) ? p.options : {};
          const cursor = p.cursor ?? opts.cursor;
          const limit = p.limit ?? opts.limit;
          const status = opts.status ?? p.status;
          return {
            ...(cursor !== undefined ? { cursor } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(status !== undefined ? { status } : {}),
          };
        },
      },
      'product/update': {
        tool: 'shopify_update_product',
        consumedParams: ['productId', 'product_id'],
        consumedNestedParams: { updateFields: ['title', 'tags'] },
        extractArgs: p => {
          const upd = isRecord(p.updateFields) ? p.updateFields : {};
          const productId = unwrapResourceLocator(p.productId ?? p.product_id);
          return {
            ...(productId !== undefined ? { product_id: productId } : {}),
            ...(upd.title !== undefined ? { title: upd.title } : {}),
            ...(upd.tags !== undefined ? { tags: upd.tags } : {}),
          };
        },
      },
    },
  },
  'n8n-nodes-base.slack': {
    defaultKey: 'message/post',
    operations: {
      'message/post': {
        tool: 'slack_post_message',
        consumedParams: ['channelId', 'channel', 'text', 'thread_ts', 'threadTs', 'select', 'messageType'],
        consumedNestedParams: { otherOptions: ['thread_ts'] },
        extractArgs: p => {
          const channel = unwrapResourceLocator(p.channelId ?? p.channel);
          const other = isRecord(p.otherOptions) ? p.otherOptions : {};
          const threadTs = p.thread_ts ?? p.threadTs ?? other.thread_ts;
          return {
            ...(channel !== undefined ? { channel } : {}),
            ...(p.text !== undefined ? { text: p.text } : {}),
            ...(threadTs !== undefined ? { thread_ts: threadTs } : {}),
          };
        },
      },
      'message/getAll': {
        tool: 'slack_list_channel_messages',
        returnsCollection: true,
        collectionField: 'messages',
        consumedParams: ['channelId', 'channel', 'cursor', 'limit', 'select'],
        extractArgs: p => {
          const channel = unwrapResourceLocator(p.channelId ?? p.channel);
          return {
            ...(channel !== undefined ? { channel } : {}),
            ...(p.cursor !== undefined ? { cursor: p.cursor } : {}),
            ...(p.limit !== undefined ? { limit: p.limit } : {}),
          };
        },
      },
    },
  },
  'n8n-nodes-base.stripe': {
    defaultKey: 'customer/get',
    operations: {
      'customer/get': {
        tool: 'stripe_get_customer',
        consumedParams: ['customerId', 'customer_id'],
        extractArgs: p => {
          const customerId = p.customerId ?? p.customer_id;
          return { ...(customerId !== undefined ? { customer_id: customerId } : {}) };
        },
      },
      'customer/create': {
        tool: 'stripe_create_customer',
        consumedParams: ['name', 'email'],
        consumedNestedParams: { additionalFields: ['email'] },
        extractArgs: p => {
          const extra = isRecord(p.additionalFields) ? p.additionalFields : {};
          return {
            ...(p.name !== undefined ? { name: p.name } : {}),
            ...(p.email !== undefined ? { email: p.email } : extra.email !== undefined ? { email: extra.email } : {}),
          };
        },
      },
      'charge/create': {
        tool: 'stripe_create_charge',
        consumedParams: ['customerId', 'amount', 'currency'],
        extractArgs: p => ({
          ...(p.customerId !== undefined ? { customer: p.customerId } : {}),
          ...(p.amount !== undefined ? { amount: p.amount } : {}),
          ...(p.currency !== undefined ? { currency: p.currency } : {}),
        }),
      },
      'refund/create': {
        tool: 'stripe_create_refund',
        consumedParams: ['paymentIntentId', 'payment_intent_id', 'amountCents', 'amount_cents', 'amount', 'reason'],
        extractArgs: p => {
          const paymentIntentId = p.paymentIntentId ?? p.payment_intent_id;
          const amountCents = p.amountCents ?? p.amount_cents ?? p.amount;
          return {
            ...(paymentIntentId !== undefined ? { payment_intent_id: paymentIntentId } : {}),
            ...(amountCents !== undefined ? { amount_cents: amountCents } : {}),
            ...(p.reason !== undefined ? { reason: p.reason } : {}),
          };
        },
      },
    },
  },
  'n8n-nodes-base.klaviyo': {
    defaultKey: 'event/create',
    operations: {
      'event/create': {
        tool: 'klaviyo_track_event',
        consumedParams: ['profileId', 'profile_id', 'email', 'metricName', 'metric_name', 'metric', 'event', 'eventId', 'event_id'],
        extractArgs: p => {
          const profileId = p.profileId ?? p.profile_id ?? p.email;
          const metricName = p.metricName ?? p.metric_name ?? p.metric ?? p.event;
          const eventId = p.eventId ?? p.event_id;
          return {
            ...(profileId !== undefined ? { profile_id: profileId } : {}),
            ...(metricName !== undefined ? { metric_name: metricName } : {}),
            ...(eventId !== undefined ? { event_id: eventId } : {}),
          };
        },
      },
      'profile/create': {
        tool: 'klaviyo_upsert_profile',
        consumedParams: ['email', 'firstName', 'first_name', 'lastName', 'last_name'],
        extractArgs: p => ({
          ...(p.email !== undefined ? { email: p.email } : {}),
          ...(p.firstName !== undefined ? { first_name: p.firstName } : p.first_name !== undefined ? { first_name: p.first_name } : {}),
          ...(p.lastName !== undefined ? { last_name: p.lastName } : p.last_name !== undefined ? { last_name: p.last_name } : {}),
        }),
      },
      'profile/upsert': {
        tool: 'klaviyo_upsert_profile',
        consumedParams: ['email', 'firstName', 'first_name', 'lastName', 'last_name'],
        extractArgs: p => ({
          ...(p.email !== undefined ? { email: p.email } : {}),
          ...(p.firstName !== undefined ? { first_name: p.firstName } : p.first_name !== undefined ? { first_name: p.first_name } : {}),
          ...(p.lastName !== undefined ? { last_name: p.lastName } : p.last_name !== undefined ? { last_name: p.last_name } : {}),
        }),
      },
    },
  },
  'n8n-nodes-base.gorgias': {
    defaultKey: 'ticket/create',
    operations: {
      'ticket/create': {
        tool: 'gorgias_create_ticket',
        consumedParams: ['customerEmail', 'customer_email', 'email', 'subject', 'body', 'message', 'channel', 'priority'],
        extractArgs: p => {
          const customerEmail = p.customerEmail ?? p.customer_email ?? p.email;
          const body = p.body ?? p.message;
          return {
            ...(customerEmail !== undefined ? { customer_email: customerEmail } : {}),
            ...(p.subject !== undefined ? { subject: p.subject } : {}),
            ...(body !== undefined ? { body } : {}),
            ...(p.channel !== undefined ? { channel: p.channel } : {}),
            ...(p.priority !== undefined ? { priority: p.priority } : {}),
          };
        },
      },
      'ticket/get': {
        tool: 'gorgias_get_ticket',
        consumedParams: ['ticketId', 'ticket_id'],
        extractArgs: p => {
          const ticketId = p.ticketId ?? p.ticket_id;
          return { ...(ticketId !== undefined ? { ticket_id: ticketId } : {}) };
        },
      },
    },
  },
  'n8n-nodes-base.zendesk': {
    defaultKey: 'ticket/create',
    operations: {
      'ticket/create': {
        tool: 'zendesk_create_ticket',
        consumedParams: ['subject', 'comment', 'description', 'requesterEmail', 'requester_email', 'email', 'priority', 'tags'],
        consumedNestedParams: { additionalFields: ['subject', 'requesterEmail', 'requester_email', 'priority', 'tags'] },
        extractArgs: p => {
          const extra = isRecord(p.additionalFields) ? p.additionalFields : {};
          const subject = p.subject ?? extra.subject;
          const comment = p.comment ?? p.description;
          const requesterEmail = p.requesterEmail ?? p.requester_email ?? extra.requesterEmail ?? extra.requester_email ?? p.email;
          const priority = extra.priority ?? p.priority;
          const tags = extra.tags ?? p.tags;
          return {
            ...(subject !== undefined ? { subject } : {}),
            ...(comment !== undefined ? { comment } : {}),
            ...(requesterEmail !== undefined ? { requester_email: requesterEmail } : {}),
            ...(priority !== undefined ? { priority } : {}),
            ...(tags !== undefined ? { tags } : {}),
          };
        },
      },
      'ticket/update': {
        tool: 'zendesk_update_ticket',
        consumedParams: ['id', 'ticketId', 'ticket_id'],
        consumedNestedParams: { updateFields: ['status', 'comment', 'tags'] },
        extractArgs: p => {
          const upd = isRecord(p.updateFields) ? p.updateFields : {};
          const ticketId = p.id ?? p.ticketId ?? p.ticket_id;
          return {
            ...(ticketId !== undefined ? { ticket_id: ticketId } : {}),
            ...(upd.status !== undefined ? { status: upd.status } : {}),
            ...(upd.comment !== undefined ? { comment: upd.comment } : {}),
            ...(upd.tags !== undefined ? { tags: upd.tags } : {}),
          };
        },
      },
      'ticket/get': {
        tool: 'zendesk_get_ticket',
        consumedParams: ['id', 'ticketId', 'ticket_id'],
        extractArgs: p => {
          const ticketId = p.id ?? p.ticketId ?? p.ticket_id;
          return { ...(ticketId !== undefined ? { ticket_id: ticketId } : {}) };
        },
      },
    },
  },
  'n8n-nodes-base.hubspot': {
    defaultKey: 'contact/upsert',
    operations: {
      'contact/upsert': {
        tool: 'hubspot_upsert_contact',
        consumedParams: ['email', 'firstName', 'first_name', 'lastName', 'last_name'],
        consumedNestedParams: { additionalFields: ['firstName', 'lastName', 'companyName'] },
        extractArgs: p => {
          const extra = isRecord(p.additionalFields) ? p.additionalFields : {};
          const firstName = extra.firstName ?? p.firstName ?? p.first_name;
          const lastName = extra.lastName ?? p.lastName ?? p.last_name;
          return {
            ...(p.email !== undefined ? { email: p.email } : {}),
            ...(firstName !== undefined ? { first_name: firstName } : {}),
            ...(lastName !== undefined ? { last_name: lastName } : {}),
            ...(extra.companyName !== undefined ? { company: extra.companyName } : {}),
          };
        },
      },
      'contact/create': {
        tool: 'hubspot_upsert_contact',
        consumedParams: ['email', 'firstName', 'first_name', 'lastName', 'last_name'],
        consumedNestedParams: { additionalFields: ['firstName', 'lastName'] },
        extractArgs: p => {
          const extra = isRecord(p.additionalFields) ? p.additionalFields : {};
          const firstName = extra.firstName ?? p.firstName ?? p.first_name;
          const lastName = extra.lastName ?? p.lastName ?? p.last_name;
          return {
            ...(p.email !== undefined ? { email: p.email } : {}),
            ...(firstName !== undefined ? { first_name: firstName } : {}),
            ...(lastName !== undefined ? { last_name: lastName } : {}),
          };
        },
      },
      'contact/get': {
        tool: 'hubspot_get_contact',
        consumedParams: ['contactId', 'contact_id'],
        extractArgs: p => {
          const contactId = p.contactId ?? p.contact_id;
          return { ...(contactId !== undefined ? { contact_id: contactId } : {}) };
        },
      },
      'deal/create': {
        tool: 'hubspot_create_deal',
        consumedParams: ['dealName', 'deal_name', 'stage', 'amount'],
        consumedNestedParams: { additionalFields: ['dealName', 'amount'] },
        extractArgs: p => {
          const extra = isRecord(p.additionalFields) ? p.additionalFields : {};
          const dealName = extra.dealName ?? p.dealName ?? p.deal_name;
          return {
            ...(dealName !== undefined ? { deal_name: dealName } : {}),
            ...(p.stage !== undefined ? { stage: p.stage } : {}),
            ...(extra.amount !== undefined ? { amount: extra.amount } : p.amount !== undefined ? { amount: p.amount } : {}),
          };
        },
      },
    },
  },
  'n8n-nodes-base.resend': {
    defaultKey: 'email/send',
    operations: {
      'email/send': {
        tool: 'resend_send_email',
        consumedParams: ['from', 'to', 'subject', 'text', 'html'],
        extractArgs: p => {
          const text = p.text ?? p.html;
          return {
            ...(p.from !== undefined ? { from: p.from } : {}),
            ...(p.to !== undefined ? { to: p.to } : {}),
            ...(p.subject !== undefined ? { subject: p.subject } : {}),
            ...(text !== undefined ? { text } : {}),
          };
        },
      },
    },
  },
  'n8n-nodes-base.googlesheets': {
    defaultKey: 'sheet/append',
    operations: {
      'sheet/append': {
        tool: 'google_sheets_append_row',
        consumedParams: ['documentId', 'spreadsheetId', 'spreadsheet_id', 'range', 'sheetName', 'columns', 'values'],
        extractArgs: p => {
          const spreadsheetId = unwrapResourceLocator(p.documentId ?? p.spreadsheetId ?? p.spreadsheet_id);
          const range = p.range !== undefined ? p.range : unwrapResourceLocator(p.sheetName);
          return {
            ...(spreadsheetId !== undefined ? { spreadsheet_id: spreadsheetId } : {}),
            ...(range !== undefined ? { range } : {}),
            ...(isRecord(p.columns) && isRecord(p.columns.value) ? { values: p.columns.value } : p.values !== undefined ? { values: p.values } : {}),
          };
        },
      },
      'sheet/appendOrUpdate': {
        tool: 'google_sheets_append_row',
        consumedParams: ['documentId', 'spreadsheetId', 'spreadsheet_id', 'range', 'sheetName', 'columns', 'values'],
        extractArgs: p => {
          const spreadsheetId = unwrapResourceLocator(p.documentId ?? p.spreadsheetId ?? p.spreadsheet_id);
          const range = p.range !== undefined ? p.range : unwrapResourceLocator(p.sheetName);
          return {
            ...(spreadsheetId !== undefined ? { spreadsheet_id: spreadsheetId } : {}),
            ...(range !== undefined ? { range } : {}),
            ...(isRecord(p.columns) && isRecord(p.columns.value) ? { values: p.columns.value } : p.values !== undefined ? { values: p.values } : {}),
          };
        },
      },
      'sheet/read': {
        tool: 'google_sheets_read_range',
        returnsCollection: true,
        collectionField: 'values',
        consumedParams: ['documentId', 'spreadsheetId', 'spreadsheet_id', 'range', 'sheetName'],
        extractArgs: p => {
          const spreadsheetId = unwrapResourceLocator(p.documentId ?? p.spreadsheetId ?? p.spreadsheet_id);
          const range = p.range !== undefined ? p.range : unwrapResourceLocator(p.sheetName);
          return {
            ...(spreadsheetId !== undefined ? { spreadsheet_id: spreadsheetId } : {}),
            ...(range !== undefined ? { range } : {}),
          };
        },
      },
    },
  },
};

function resolveSaasSpec(lower: string, params: RecordValue): SaasOperationSpec | null {
  const service = own(SAAS_NODE_SPECS, lower);
  if (!service) return null;
  const resource = typeof params.resource === 'string' && params.resource.trim() ? params.resource.trim() : undefined;
  const operation = typeof params.operation === 'string' && params.operation.trim() ? params.operation.trim() : undefined;
  const key = resource === undefined && operation === undefined ? service.defaultKey : `${resource ?? ''}/${operation ?? ''}`;
  return own(service.operations, key) ?? null;
}

function resolveSaasDescriptor(
  descriptors: N8nImportOptions['toolDescriptors'],
  spec: SaasOperationSpec,
): N8nToolDescriptor | undefined {
  const primary = resolveToolDescriptor(descriptors, spec.tool);
  if (primary) return primary;
  if (spec.alternateTools) {
    for (const alt of spec.alternateTools) {
      const found = resolveToolDescriptor(descriptors, alt);
      if (found) return found;
    }
  }
  return undefined;
}

const CANONICAL_STRING_ID_ARGS: ReadonlySet<string> = new Set([
  'order_id',
  'customer_id',
  'product_id',
  'ticket_id',
  'profile_id',
  'contact_id',
  'payment_intent_id',
  'event_id',
]);

const CONNECT_TOOL_OUTPUT_FIELD_ALIASES: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  shopify_get_order: {
    id: ['order_id'],
    name: ['order_number'],
    order_number: ['order_number'],
    total_price: ['total_price'],
    currency: ['currency'],
    fulfillment_status: ['fulfillment_status'],
    financial_status: ['financial_status'],
    email: ['email', 'customer_email'],
    note: ['note'],
    tags: ['tags'],
  },
  shopify_get_customer: {
    id: ['customer_id'],
  },
  shopify_get_product: {
    id: ['product_id'],
  },
};

function expectsStringToolParam(descriptor: N8nToolDescriptor, argKey: string): boolean {
  const inputSchema = isRecord(descriptor.inputSchema) ? descriptor.inputSchema : null;
  const props = inputSchema && isRecord(inputSchema.properties) ? inputSchema.properties : null;
  if (props && Object.hasOwn(props, argKey)) {
    const propSchema = props[argKey];
    if (!isRecord(propSchema)) return false;
    if (propSchema.type === 'string') return true;
    if (Array.isArray(propSchema.type)) {
      return (
        propSchema.type.includes('string') &&
        !propSchema.type.includes('number') &&
        !propSchema.type.includes('integer')
      );
    }
    return false;
  }
  return CANONICAL_STRING_ID_ARGS.has(argKey);
}

function isPotentiallyNumericFieldPath(segments: readonly string[]): boolean {
  if (segments.length === 0) return false;
  if (segments[0] === 'loop' && segments[1] === 'index') return true;
  const last = segments[segments.length - 1]!;
  if (last === 'admin_graphql_api_id') return false;
  return (
    last === 'id' ||
    last.endsWith('_id') ||
    last === 'number' ||
    last === 'order_number'
  );
}

function schemaRejectsOutputPath(schema: RecordValue, dotPath: string): boolean {
  if (schema.additionalProperties !== false || !isRecord(schema.properties)) return false;
  let current: unknown = schema;
  for (const seg of dotPath.split('.')) {
    if (!isRecord(current)) return true;
    const typeVal = current.type;
    const allowsObject =
      typeVal === undefined ||
      typeVal === 'object' ||
      (Array.isArray(typeVal) && typeVal.includes('object'));
    if (!allowsObject) return true;
    const props = isRecord(current.properties) ? current.properties : null;
    if (props && Object.hasOwn(props, seg)) {
      current = props[seg];
    } else if (current.additionalProperties === false) {
      return true;
    } else if (isRecord(current.additionalProperties)) {
      current = current.additionalProperties;
    } else {
      return false;
    }
  }
  return false;
}

function outputPathGuaranteedString(schema: RecordValue, dotPath: string): boolean {
  let current: unknown = schema;
  for (const seg of dotPath.split('.')) {
    if (!isRecord(current)) return false;
    const props = isRecord(current.properties) ? current.properties : null;
    if (!props || !Object.hasOwn(props, seg)) return false;
    current = props[seg];
  }
  return isRecord(current) && current.type === 'string';
}

type MustacheSegment = { readonly kind: 'text'; readonly text: string } | { readonly kind: 'expr'; readonly code: string };

function splitMustacheTemplate(text: string): { readonly ok: true; readonly segments: MustacheSegment[] } | { readonly ok: false } {
  const segments: MustacheSegment[] = [];
  let cursor = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === '{' && text[i + 1] === '{') {
      if (i > cursor) segments.push({ kind: 'text', text: text.slice(cursor, i) });
      i += 2;
      const start = i;
      let braceDepth = 0;
      let quote: string | null = null;
      let closed = false;
      while (i < text.length) {
        const ch = text[i]!;
        if (quote !== null) {
          if (ch === '\\') { i += 2; continue; }
          if (ch === quote) quote = null;
          i += 1;
          continue;
        }
        if (ch === '\'' || ch === '"' || ch === '`') {
          quote = ch;
          i += 1;
          continue;
        }
        if (ch === '{') {
          braceDepth += 1;
          i += 1;
          continue;
        }
        if (ch === '}') {
          if (braceDepth === 0 && text[i + 1] === '}') {
            const code = text.slice(start, i).trim();
            if (!code) return { ok: false };
            segments.push({ kind: 'expr', code });
            i += 2;
            cursor = i;
            closed = true;
            break;
          }
          if (braceDepth === 0) return { ok: false };
          braceDepth -= 1;
          i += 1;
          continue;
        }
        i += 1;
      }
      if (!closed) return { ok: false };
      continue;
    }
    i += 1;
  }
  if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) });
  return { ok: true, segments };
}

type N8nRefTarget =
  | { readonly kind: 'json'; readonly rawTail: string; readonly leadingBracket?: string }
  | { readonly kind: 'named'; readonly nodeName: string; readonly accessor: 'item' | 'first'; readonly rawTail: string; readonly leadingBracket?: string };

const SAFE_JS_METHODS: ReadonlySet<string> = new Set([
  'trim', 'trimStart', 'trimEnd', 'toLowerCase', 'toUpperCase', 'slice', 'substring', 'split',
  'replace', 'replaceAll', 'includes', 'startsWith', 'endsWith', 'padStart', 'padEnd',
  'indexOf', 'lastIndexOf', 'charAt', 'repeat', 'toFixed', 'toString', 'join', 'at',
  'concat', 'flat', 'toISO', 'toISODate', 'toMillis', 'toSeconds',
]);
const SAFE_MATH_METHODS: ReadonlySet<string> = new Set(['round', 'floor', 'ceil', 'abs', 'min', 'max', 'trunc', 'pow']);
const SAFE_OBJECT_METHODS: ReadonlySet<string> = new Set(['keys', 'values', 'entries']);
const SAFE_GLOBAL_FNS: ReadonlySet<string> = new Set([
  'Number', 'String', 'Boolean', 'parseInt', 'parseFloat', 'encodeURIComponent', 'decodeURIComponent',
]);

interface JsToken {
  readonly kind: 'num' | 'str' | 'id' | 'op';
  readonly value: string;
}

function tokenizeSafeJs(source: string): JsToken[] | null {
  const tokens: JsToken[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (/\s/.test(ch)) { i += 1; continue; }
    if (tokens.length >= 256) return null;
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      let out = '';
      i += 1;
      let closed = false;
      while (i < source.length) {
        const c = source[i]!;
        if (c === quote) { i += 1; closed = true; break; }
        if (c === '\\') {
          const next = source[i + 1];
          if (next === undefined) return null;
          if (next === 'n') out += '\n';
          else if (next === 'r') out += '\r';
          else if (next === 't') out += '\t';
          else if (next === '\\' || next === '\'' || next === '"') out += next;
          else out += next;
          i += 2;
        } else {
          out += c;
          i += 1;
        }
      }
      if (!closed) return null;
      tokens.push({ kind: 'str', value: out });
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      const match = /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(i));
      if (!match) return null;
      tokens.push({ kind: 'num', value: match[0] });
      i += match[0].length;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const match = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(source.slice(i));
      if (!match) return null;
      tokens.push({ kind: 'id', value: match[0] });
      i += match[0].length;
      continue;
    }
    const three = source.slice(i, i + 3);
    if (three === '===' || three === '!==') {
      tokens.push({ kind: 'op', value: three });
      i += 3;
      continue;
    }
    const two = source.slice(i, i + 2);
    if (two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||' || two === '??' || two === '?.') {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if ('+-*/%!<>?:()[]{},.'.includes(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i += 1;
      continue;
    }
    return null;
  }
  return tokens;
}

interface CompiledN8nJsResult {
  readonly ok: true;
  readonly js: string;
  readonly usesDate: boolean;
}

function compileN8nJsExpr(
  source: string,
  resolveRef: (ref: N8nRefTarget) => string | null,
  bindPath: (kernelPath: string) => string,
): CompiledN8nJsResult | { readonly ok: false } {
  const tokens = tokenizeSafeJs(source);
  if (!tokens || tokens.length === 0) return { ok: false };
  let pos = 0;
  let depth = 0;
  let nodes = 0;
  let usesDate = false;
  const peek = (): JsToken | undefined => tokens[pos];
  const next = (): JsToken | undefined => tokens[pos++];
  const acceptOp = (op: string): boolean => {
    if (tokens[pos]?.kind === 'op' && tokens[pos]!.value === op) { pos += 1; return true; }
    return false;
  };
  const fail: () => never = () => { throw new Error('UNSUPPORTED_JS_EXPR'); };

  const parseBindingChain = (
    refBase: { kind: 'json' } | { kind: 'named'; nodeName: string; accessor: 'item' | 'first' },
  ): string => {
    const staticSegs: string[] = [];
    let leadingBracket: string | undefined;
    while (pos < tokens.length) {
      if (tokens[pos]?.kind === 'op' && tokens[pos]!.value === '.') {
        const prop = tokens[pos + 1];
        const after = tokens[pos + 2];
        if (!prop || prop.kind !== 'id') fail();
        if (FORBIDDEN_KEYS.has(prop.value)) fail();
        if (after?.kind === 'op' && after.value === '(') break;
        if (prop.value === 'length') break;
        pos += 2;
        staticSegs.push(prop.value);
      } else if (
        tokens[pos]?.kind === 'op' &&
        tokens[pos]!.value === '[' &&
        tokens[pos + 1]?.kind === 'str' &&
        tokens[pos + 2]?.kind === 'op' &&
        tokens[pos + 2]!.value === ']'
      ) {
        const key = tokens[pos + 1]!.value;
        if (FORBIDDEN_KEYS.has(key)) fail();
        if (staticSegs.length === 0 && leadingBracket === undefined) {
          leadingBracket = key;
          pos += 3;
        } else {
          const safeSeg = toSafePathSegments(key);
          if (!safeSeg) break;
          staticSegs.push(safeSeg);
          pos += 3;
        }
      } else {
        break;
      }
    }
    const rawTail = staticSegs.join('.');
    const resolved =
      refBase.kind === 'json'
        ? resolveRef({ kind: 'json', rawTail, ...(leadingBracket !== undefined ? { leadingBracket } : {}) })
        : resolveRef({ kind: 'named', nodeName: refBase.nodeName, accessor: refBase.accessor, rawTail, ...(leadingBracket !== undefined ? { leadingBracket } : {}) });
    if (resolved !== null) {
      return bindPath(resolved);
    }
    const rootResolved =
      refBase.kind === 'json'
        ? resolveRef({ kind: 'json', rawTail: '' })
        : resolveRef({ kind: 'named', nodeName: refBase.nodeName, accessor: refBase.accessor, rawTail: '' });
    if (rootResolved === null) fail();
    let expr = bindPath(rootResolved);
    if (leadingBracket !== undefined) expr = `${expr}?.[${JSON.stringify(leadingBracket)}]`;
    for (const seg of staticSegs) expr = `${expr}?.[${JSON.stringify(seg)}]`;
    return expr;
  };

  const parseArgList = (): string[] => {
    const args: string[] = [];
    if (!acceptOp(')')) {
      do {
        args.push(parseTernary());
      } while (acceptOp(','));
      if (!acceptOp(')')) fail();
    }
    return args;
  };

  const parsePrimary = (): string => {
    if (++depth > 32 || ++nodes > 128) fail();
    try {
      if (acceptOp('(')) {
        const inner = parseTernary();
        if (!acceptOp(')')) fail();
        return `(${inner})`;
      }
      if (acceptOp('[')) {
        const items: string[] = [];
        if (!acceptOp(']')) {
          do {
            if (peek()?.kind === 'op' && peek()!.value === ']') break;
            items.push(parseTernary());
          } while (acceptOp(','));
          if (!acceptOp(']')) fail();
        }
        return `[${items.join(', ')}]`;
      }
      if (acceptOp('{')) {
        const props: string[] = [];
        if (!acceptOp('}')) {
          do {
            if (peek()?.kind === 'op' && peek()!.value === '}') break;
            const keyTok = next();
            if (!keyTok || (keyTok.kind !== 'id' && keyTok.kind !== 'str')) fail();
            if (FORBIDDEN_KEYS.has(keyTok.value)) fail();
            if (!acceptOp(':')) fail();
            const valExpr = parseTernary();
            props.push(`${JSON.stringify(keyTok.value)}: ${valExpr}`);
          } while (acceptOp(','));
          if (!acceptOp('}')) fail();
        }
        return `({ ${props.join(', ')} })`;
      }
      const tok = next();
      if (!tok) fail();
      if (tok.kind === 'num') {
        const parsed = Number(tok.value);
        if (!Number.isFinite(parsed)) fail();
        return tok.value;
      }
      if (tok.kind === 'str') return JSON.stringify(tok.value);
      if (tok.kind !== 'id') fail();
      if (tok.value === 'true' || tok.value === 'false' || tok.value === 'null') return tok.value;
      if (tok.value === '$now') {
        usesDate = true;
        const nowVar = bindPath('trigger.receivedAt');
        return `__mkDate(__resolveNow(${nowVar}))`;
      }
      if (tok.value === '$today') {
        usesDate = true;
        const nowVar = bindPath('trigger.receivedAt');
        return `__mkDate(__resolveNow(${nowVar}).slice(0, 10) + 'T00:00:00.000Z')`;
      }
      if (tok.value === '$json') {
        return parseBindingChain({ kind: 'json' });
      }
      if (tok.value === '$input') {
        if (!acceptOp('.')) fail();
        const member = next();
        if (!member || member.kind !== 'id') fail();
        if (member.value === 'item') {
          if (!acceptOp('.')) fail();
          const jsonTok = next();
          if (!jsonTok || jsonTok.kind !== 'id' || jsonTok.value !== 'json') fail();
          return parseBindingChain({ kind: 'json' });
        }
        if (member.value === 'first') {
          if (!acceptOp('(') || !acceptOp(')') || !acceptOp('.')) fail();
          const jsonTok = next();
          if (!jsonTok || jsonTok.kind !== 'id' || jsonTok.value !== 'json') fail();
          return parseBindingChain({ kind: 'json' });
        }
        fail();
      }
      if (tok.value === '$') {
        if (!acceptOp('(')) fail();
        const nameTok = next();
        if (!nameTok || nameTok.kind !== 'str' || !acceptOp(')') || !acceptOp('.')) fail();
        const acc = next();
        if (!acc || acc.kind !== 'id') fail();
        let accessor: 'item' | 'first';
        if (acc.value === 'item') {
          accessor = 'item';
        } else if (acc.value === 'first') {
          if (!acceptOp('(') || !acceptOp(')')) fail();
          accessor = 'first';
        } else {
          fail();
        }
        if (!acceptOp('.')) fail();
        const jsonTok = next();
        if (!jsonTok || jsonTok.kind !== 'id' || jsonTok.value !== 'json') fail();
        return parseBindingChain({ kind: 'named', nodeName: nameTok.value, accessor });
      }
      if (tok.value === '$node') {
        if (!acceptOp('[')) fail();
        const nameTok = next();
        if (!nameTok || nameTok.kind !== 'str' || !acceptOp(']') || !acceptOp('.')) fail();
        const jsonTok = next();
        if (!jsonTok || jsonTok.kind !== 'id' || jsonTok.value !== 'json') fail();
        return parseBindingChain({ kind: 'named', nodeName: nameTok.value, accessor: 'item' });
      }
      if (tok.value === 'Math') {
        if (!acceptOp('.')) fail();
        const fn = next();
        if (!fn || fn.kind !== 'id' || !SAFE_MATH_METHODS.has(fn.value) || !acceptOp('(')) fail();
        const args = parseArgList();
        return `Math.${fn.value}(${args.join(', ')})`;
      }
      if (tok.value === 'JSON') {
        if (!acceptOp('.')) fail();
        const fn = next();
        if (!fn || fn.kind !== 'id' || fn.value !== 'stringify' || !acceptOp('(')) fail();
        const args = parseArgList();
        if (args.length < 1 || args.length > 2) fail();
        return `JSON.stringify(${args.join(', ')})`;
      }
      if (tok.value === 'Array') {
        if (!acceptOp('.')) fail();
        const fn = next();
        if (!fn || fn.kind !== 'id' || fn.value !== 'isArray' || !acceptOp('(')) fail();
        const args = parseArgList();
        if (args.length !== 1) fail();
        return `Array.isArray(${args[0]})`;
      }
      if (tok.value === 'Object') {
        if (!acceptOp('.')) fail();
        const fn = next();
        if (!fn || fn.kind !== 'id' || !SAFE_OBJECT_METHODS.has(fn.value) || !acceptOp('(')) fail();
        const args = parseArgList();
        if (args.length !== 1) fail();
        return `Object.${fn.value}(${args[0]} ?? {})`;
      }
      if (SAFE_GLOBAL_FNS.has(tok.value) && acceptOp('(')) {
        const args = parseArgList();
        if (args.length < 1 || args.length > 2) fail();
        return `${tok.value}(${args.join(', ')})`;
      }
      fail();
    } finally {
      depth -= 1;
    }
  };

  const parsePostfix = (): string => {
    let expr = parsePrimary();
    while (pos < tokens.length) {
      const opt = acceptOp('?.');
      if (opt || acceptOp('.')) {
        const prop = next();
        if (!prop || prop.kind !== 'id' || FORBIDDEN_KEYS.has(prop.value)) fail();
        if (acceptOp('(')) {
          if (!SAFE_JS_METHODS.has(prop.value)) fail();
          const args = parseArgList();
          expr = `${expr}?.${prop.value}(${args.join(', ')})`;
        } else {
          expr = `${expr}?.[${JSON.stringify(prop.value)}]`;
        }
      } else if (acceptOp('[')) {
        const idxExpr = parseTernary();
        if (!acceptOp(']')) fail();
        expr = `${expr}?.[${idxExpr}]`;
      } else {
        break;
      }
    }
    return expr;
  };

  const parseUnary = (): string => {
    if (acceptOp('!')) return `(!(${parseUnary()}))`;
    if (acceptOp('-')) return `(-(${parseUnary()}))`;
    if (acceptOp('+')) return `(+(${parseUnary()}))`;
    return parsePostfix();
  };

  const parseMul = (): string => {
    let left = parseUnary();
    while (peek()?.kind === 'op' && (peek()!.value === '*' || peek()!.value === '/' || peek()!.value === '%')) {
      const op = next()!.value;
      left = `(${left} ${op} ${parseUnary()})`;
    }
    return left;
  };

  const parseAdd = (): string => {
    let left = parseMul();
    while (peek()?.kind === 'op' && (peek()!.value === '+' || peek()!.value === '-')) {
      const op = next()!.value;
      left = `(${left} ${op} ${parseMul()})`;
    }
    return left;
  };

  const parseRel = (): string => {
    let left = parseAdd();
    while (peek()?.kind === 'op' && ['<', '<=', '>', '>='].includes(peek()!.value)) {
      const op = next()!.value;
      left = `(${left} ${op} ${parseAdd()})`;
    }
    return left;
  };

  const parseEq = (): string => {
    let left = parseRel();
    while (peek()?.kind === 'op' && ['===', '!==', '==', '!='].includes(peek()!.value)) {
      const op = next()!.value;
      left = `(${left} ${op} ${parseRel()})`;
    }
    return left;
  };

  const parseAnd = (): string => {
    let left = parseEq();
    while (acceptOp('&&')) left = `(${left} && ${parseEq()})`;
    return left;
  };

  const parseOr = (): string => {
    let left = parseAnd();
    while (acceptOp('||')) left = `(${left} || ${parseAnd()})`;
    return left;
  };

  const parseNullish = (): string => {
    let left = parseOr();
    while (acceptOp('??')) left = `(${left} ?? ${parseOr()})`;
    return left;
  };

  const parseTernary = (): string => {
    const cond = parseNullish();
    if (!acceptOp('?')) return cond;
    const yes = parseTernary();
    if (!acceptOp(':')) fail();
    const no = parseTernary();
    return `((${cond}) ? (${yes}) : (${no}))`;
  };

  try {
    const js = parseTernary();
    if (pos !== tokens.length) return { ok: false };
    return { ok: true, js, usesDate };
  } catch {
    return { ok: false };
  }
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
  const notes: string[] = [];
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
  const activeTriggerNodes = rawNodes.filter(node => isTriggerNodeType(node.type) && node.disabled !== true);
  const triggerIndex = rawNodes.findIndex(node => isTriggerNodeType(node.type) && node.disabled !== true);
  const disabledTriggerNode =
    triggerIndex < 0 ? rawNodes.find(node => isTriggerNodeType(node.type) && node.disabled === true) : undefined;
  const triggerRaw = triggerIndex >= 0 ? rawNodes[triggerIndex]! : null;
  if (activeTriggerNodes.length > 1 && triggerRaw) {
    const ignoredNames = activeTriggerNodes.slice(1).map(n => n.name).join(', ');
    warnings.push({
      nodeName: triggerRaw.name,
      code: 'N8N_MULTIPLE_TRIGGERS',
      message: `n8n workflow defines ${activeTriggerNodes.length} active triggers; kept "${triggerRaw.name}" and ignored secondary trigger(s): ${ignoredNames}. Split secondary triggers into separate Flows.`,
    });
  }
  const flowIdFor = (node: RawN8nNode): string =>
    toSafeNodeId(node.nameRedacted ? `node_${rawNodes.indexOf(node)}` : node.name, usedIds);
  const triggerId = triggerRaw ? flowIdFor(triggerRaw) : toSafeNodeId('trigger', usedIds);

  const nameToId = new Map<string, string>();
  const idToName = new Map<string, string>();
  if (triggerRaw) {
    nameToId.set(triggerRaw.name, triggerId);
    idToName.set(triggerId, triggerRaw.name);
  }
  const actionRawNodes = rawNodes.filter((_, idx) => idx !== triggerIndex);
  const switchPlansById = new Map<string, SwitchPlan>();
  const waitPlansById = new Map<string, WaitPlan>();
  const nodeTypeById = new Map<string, string>();
  const rawTypeById = new Map<string, string>();
  const fullResponseHttpIds = new Set<string>();
  const aggregatePlansById = new Map<string, PlannedAggregate>();
  const scalarAggregateOutputKeys = new Map<string, Set<string>>();
  const structuredAgentIds = new Set<string>();
  const connectToolMetaById = new Map<
    string,
    {
      readonly toolName: string;
      readonly descriptor: N8nToolDescriptor;
      readonly returnsCollection: boolean;
      readonly sourceName: string;
    }
  >();

  for (const node of actionRawNodes) {
    const id = flowIdFor(node);
    nameToId.set(node.name, id);
    idToName.set(id, node.name);
    rawTypeById.set(id, node.type);
    if (node.disabled === true) {
      nodeTypeById.set(id, 'noop');
      continue;
    }
    const lower = node.type.toLowerCase();
    let mappedType = classifyActionNodeType(node.type, node.parameters);
    const isItemListsAggregate =
      lower === 'n8n-nodes-base.itemlists' &&
      (node.parameters.operation === 'concatenateItems' || node.parameters.operation === 'summarize');
    if (lower === 'n8n-nodes-base.aggregate' || lower === 'n8n-nodes-base.summarize' || isItemListsAggregate) {
      const plan = planAggregateNode(lower, node.parameters);
      aggregatePlansById.set(id, plan);
      if (!plan.supported) {
        mappedType = 'noop';
      } else if (plan.scalarOutputKeys && plan.scalarOutputKeys.length > 0) {
        scalarAggregateOutputKeys.set(id, new Set(plan.scalarOutputKeys));
      }
    }
    if (mappedType === 'noop') {
      const saasSpec = resolveSaasSpec(lower, node.parameters);
      const saasDescriptor = saasSpec ? resolveSaasDescriptor(options.toolDescriptors, saasSpec) : undefined;
      if (saasSpec && saasDescriptor) {
        mappedType = 'connect_tool';
        const rawOp = typeof node.parameters.operation === 'string' ? node.parameters.operation.trim() : '';
        const returnsCollection =
          saasSpec.returnsCollection === true ||
          rawOp === 'getAll' ||
          rawOp === 'list' ||
          saasDescriptor.name.includes('_list_') ||
          saasDescriptor.name.endsWith('_list');
        connectToolMetaById.set(id, {
          toolName: saasDescriptor.name,
          descriptor: saasDescriptor,
          returnsCollection,
          sourceName: node.name,
        });
      }
    }
    if (mappedType === 'wait') {
      const waitPlan = planWait(node.parameters);
      waitPlansById.set(id, waitPlan);
      mappedType = waitPlan.kind;
    }
    nodeTypeById.set(id, mappedType);
    if (
      (lower === '@n8n/n8n-nodes-langchain.agent' || lower === '@n8n/n8n-nodes-langchain.chainllm') &&
      planAgentOutputSchema(aiSubNodesByAgent.get(node.name)?.parsers ?? []).schema
    ) {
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

  const manualReviewNodeIds = new Set<string>();
  const appendManualReviewReason = (target: RecordValue, reason: string): void => {
    const safeReason = safeLabel(reason).trim();
    if (!safeReason) return;
    if (typeof target.manualReviewReason === 'string' && target.manualReviewReason.trim().length > 0) {
      if (!target.manualReviewReason.includes(safeReason)) {
        target.manualReviewReason = `${target.manualReviewReason} ${safeReason}`;
      }
    } else {
      target.manualReviewReason = safeReason;
    }
  };
  const markManualReview = (node: RecordValue, nodeId: string, reason: string): void => {
    manualReviewNodeIds.add(nodeId);
    const safeReason = safeLabel(reason).trim();
    node.manualReviewRequired = true;
    appendManualReviewReason(node, safeReason);
    const cfg: RecordValue = isRecord(node.config) ? { ...node.config } : {};
    cfg.manualReviewRequired = true;
    const reasons = Array.isArray(cfg.manualReviewReasons)
      ? cfg.manualReviewReasons.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : [];
    if (safeReason && !reasons.includes(safeReason)) {
      reasons.push(safeReason);
    }
    cfg.manualReviewReasons = reasons;
    node.config = cfg;
  };
  const stampTriggerManualReview = (target: RecordValue, reason: string): void => {
    const safeReason = safeLabel(reason).trim();
    target.manualReviewRequired = true;
    appendManualReviewReason(target, safeReason);
    const reasons = Array.isArray(target.manualReviewReasons)
      ? target.manualReviewReasons.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : [];
    if (safeReason && !reasons.includes(safeReason)) {
      reasons.push(safeReason);
    }
    target.manualReviewReasons = reasons;
  };
  const markTriggerManualReview = (target: RecordValue, reason: string): void => {
    manualReviewNodeIds.add('trigger');
    stampTriggerManualReview(target, reason);
  };

  let trigger: RecordValue;
  const formFieldByRawKey = new Map<string, string>();
  if (!triggerRaw) {
    trigger = { id: triggerId, type: 'manual' };
    if (disabledTriggerNode) {
      const disabledReason = `Trigger "${disabledTriggerNode.name}" is disabled in n8n and cannot be imported as an active trigger; enable it or replace the trigger in Studio.`;
      stampTriggerManualReview(trigger, disabledReason);
      pushImportError(
        'N8N_DISABLED_TRIGGER',
        '$.trigger',
        disabledReason,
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
      if (tLower === 'n8n-nodes-base.shopifytrigger') {
        const topicCheck = resolveShopifyTriggerEventTypes(triggerRaw.parameters);
        trigger = {
          id: triggerId,
          type: 'webhook',
          provider,
          ...(topicCheck.eventTypes.length > 0 ? { eventTypes: topicCheck.eventTypes } : {}),
        };
        if (topicCheck.unresolvedReason !== undefined) {
          const topicReason = `Shopify trigger "${triggerRaw.name}" topic could not be resolved statically (${topicCheck.unresolvedReason}); configure eventTypes explicitly in Studio before activation.`;
          markTriggerManualReview(trigger, topicReason);
          warnings.push({
            nodeName: triggerRaw.name,
            nodeId: triggerId,
            code: 'N8N_TRIGGER_TOPIC_UNRESOLVED',
            message: topicReason,
          });
        }
      } else {
        trigger = { id: triggerId, type: 'webhook', provider };
      }
    } else if (tLower === 'n8n-nodes-base.webhook') {
      trigger = { id: triggerId, type: 'webhook' };
    } else if (tLower === 'n8n-nodes-base.scheduletrigger' || tLower === 'n8n-nodes-base.cron') {
      const derived = deriveCronFromScheduleParams(triggerRaw.parameters);
      const schedOpts = isRecord(triggerRaw.parameters.options) ? triggerRaw.parameters.options : {};
      const rawTzCandidates = [
        triggerRaw.parameters.timezone,
        schedOpts.timezone,
        workflowSettings.timezone,
        options.timezone,
      ];
      let resolvedTimezone = 'UTC';
      const firstConfiguredTz = rawTzCandidates.find(c => typeof c === 'string' && c.trim().length > 0) as string | undefined;
      if (firstConfiguredTz !== undefined) {
        if (isValidIanaTimezone(firstConfiguredTz) && [...firstConfiguredTz.trim()].length <= 64) {
          resolvedTimezone = firstConfiguredTz.trim();
        } else {
          warnings.push({
            nodeName: triggerRaw.name,
            nodeId: triggerId,
            code: 'N8N_SCHEDULE_TIMEZONE_INVALID',
            message: `Schedule trigger "${triggerRaw.name}" specified invalid timezone "${safeLabel(firstConfiguredTz)}"; defaulted to UTC.`,
          });
        }
      }
      trigger = { id: triggerId, type: 'schedule', cron: derived.cron, timezone: resolvedTimezone };
      if (!derived.supported) {
        const schedReason = `Schedule trigger "${triggerRaw.name}" could not be converted accurately (${derived.reason ?? 'unsupported schedule'}); configure a 5-field cron expression in Studio.`;
        stampTriggerManualReview(trigger, schedReason);
        pushImportError(
          'N8N_SCHEDULE_UNSUPPORTED',
          '$.trigger.cron',
          schedReason,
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

  interface AutoSplitLoopPlan {
    readonly loopId: string;
    readonly splitId: string;
    readonly splitTitle: string;
    readonly arraySourceId: string;
    readonly chainIds: readonly string[];
  }
  const autoSplitLoops: AutoSplitLoopPlan[] = [];
  const autoSplitLoopByArraySource = new Map<string, AutoSplitLoopPlan>();
  const autoSplitLoopBySplitId = new Map<string, AutoSplitLoopPlan>();
  const autoWrapSourceToLoop = new Map<string, string>();
  const autoWrapLoopByMemberId = new Map<string, AutoSplitLoopPlan>();
  {
    const rawById = new Map<string, RawN8nNode>();
    for (const rawNode of reachableActionRawNodes) {
      const id = nameToId.get(rawNode.name);
      if (id) rawById.set(id, rawNode);
    }
    const autoWrapActionTypes = new Set(['http_request', 'connect_tool', 'transform', 'llm', 'code']);
    const arrayPassthroughTypes = new Set(['limit', 'sort', 'dedupe']);
    const hasUnsupportedSplitLoopHelper = (value: unknown, depth = 0): boolean => {
      if (depth > 24 || value === null || value === undefined) return false;
      if (typeof value === 'string') {
        if (!value.includes('$input') && !value.includes('$(')) return false;
        if (/\$input\s*\.\s*(?:all|last|first|params)\b/.test(value)) return true;
        if (/\$\(\s*['"][^'"]+['"]\s*\)\s*\.\s*(?:all|last|first)\s*\(/.test(value)) return true;
        return false;
      }
      if (Array.isArray(value)) {
        return value.some(entry => hasUnsupportedSplitLoopHelper(entry, depth + 1));
      }
      if (isRecord(value)) {
        return Object.values(value).some(entry => hasUnsupportedSplitLoopHelper(entry, depth + 1));
      }
      return false;
    };

    for (const rawNode of reachableActionRawNodes) {
      if (rawNode.disabled === true) continue;
      const lower = rawNode.type.toLowerCase();
      const isSplitOutNode =
        lower === 'n8n-nodes-base.splitout' ||
        (lower === 'n8n-nodes-base.itemlists' && classifyItemListsOperation(rawNode.parameters) === 'split_out');
      if (!isSplitOutNode) continue;
      const splitId = nameToId.get(rawNode.name)!;
      if (loopOfNode.has(splitId)) continue;

      let arraySourceId = splitId;
      const passthroughPrefix: string[] = [];
      const seenPrefix = new Set<string>([splitId]);
      while (true) {
        const outs = edges.filter(edge => edge.from === arraySourceId);
        if (outs.length !== 1 || outs[0]!.port !== 'out') break;
        const nextId = outs[0]!.to;
        if (seenPrefix.has(nextId) || loopOfNode.has(nextId)) break;
        if ((incomingFrom.get(nextId) ?? []).length !== 1) break;
        const nextRaw = rawById.get(nextId);
        if (!nextRaw || nextRaw.disabled === true) break;
        const nextType = nodeTypeById.get(nextId);
        if (!nextType || !arrayPassthroughTypes.has(nextType)) break;
        if (nextType === 'sort' && !planSortNode(nextRaw.parameters).supported) break;
        if (nextType === 'dedupe' && !planDedupeNode(nextRaw.parameters, slug, nextId).supported) break;
        seenPrefix.add(nextId);
        passthroughPrefix.push(nextId);
        arraySourceId = nextId;
      }

      const sourceOuts = edges.filter(edge => edge.from === arraySourceId);
      if (sourceOuts.length !== 1 || sourceOuts[0]!.port !== 'out') continue;
      const firstId = sourceOuts[0]!.to;

      const chainIds: string[] = [];
      const seenChain = new Set<string>();
      let currId: string | null = firstId;
      let chainValid = false;
      while (currId !== null) {
        if (seenChain.has(currId) || loopOfNode.has(currId)) break;
        const currRaw = rawById.get(currId);
        if (!currRaw || currRaw.disabled === true) break;
        const expectedParent = chainIds.length === 0 ? arraySourceId : chainIds[chainIds.length - 1]!;
        const parents = incomingFrom.get(currId) ?? [];
        if (parents.length !== 1 || parents[0] !== expectedParent) break;
        const currType = nodeTypeById.get(currId);
        if (!currType || !autoWrapActionTypes.has(currType)) break;
        if (currType === 'code') {
          const codeParams = currRaw.parameters;
          const isPython =
            codeParams.language === 'python' ||
            codeParams.language === 'pythonNative' ||
            (typeof codeParams.pythonCode === 'string' &&
              codeParams.pythonCode.trim().length > 0 &&
              typeof codeParams.jsCode !== 'string');
          const rawJs =
            typeof codeParams.jsCode === 'string'
              ? codeParams.jsCode
              : typeof codeParams.functionCode === 'string'
                ? codeParams.functionCode
                : '';
          const isPerItemCode =
            codeParams.mode === 'runOnceForEachItem' ||
            currRaw.type.toLowerCase() === 'n8n-nodes-base.functionitem';
          if (
            isPython ||
            !isPerItemCode ||
            contentHoldsRawSecret(rawJs) ||
            detectUnsupportedN8nCodeHelpers(rawJs).length > 0
          ) {
            break;
          }
        }
        if (hasUnsupportedSplitLoopHelper(currRaw.parameters)) break;

        seenChain.add(currId);
        chainIds.push(currId);

        const currOuts = edges.filter(edge => edge.from === currId);
        if (currOuts.length === 0) {
          chainValid = true;
          break;
        }
        if (currOuts.length === 1 && currOuts[0]!.port === 'out' && chainIds.length < 3) {
          currId = currOuts[0]!.to;
        } else {
          break;
        }
      }

      if (!chainValid || chainIds.length === 0) continue;
      if (reachableActionRawNodes.length + autoSplitLoops.length + 1 >= MAX_N8N_NODES) continue;

      const autoLoopId = toSafeNodeId(`${splitId}_for_each`, usedIds);
      nodeTypeById.set(autoLoopId, 'for_each');

      const entryEdgeIdx = edges.findIndex(
        edge => edge.from === arraySourceId && edge.port === 'out' && edge.to === firstId,
      );
      if (entryEdgeIdx < 0) continue;
      edges.splice(
        entryEdgeIdx,
        1,
        { from: arraySourceId, port: 'out', to: autoLoopId },
        { from: autoLoopId, port: 'item', to: firstId },
      );

      incomingFrom.set(autoLoopId, [arraySourceId]);
      incomingFrom.set(firstId, [autoLoopId]);

      const plan: AutoSplitLoopPlan = {
        loopId: autoLoopId,
        splitId,
        splitTitle: rawNode.name,
        arraySourceId,
        chainIds,
      };
      for (const memberId of chainIds) {
        loopOfNode.set(memberId, autoLoopId);
        autoWrapLoopByMemberId.set(memberId, plan);
      }
      autoWrapSourceToLoop.set(splitId, autoLoopId);
      for (const passId of passthroughPrefix) {
        autoWrapSourceToLoop.set(passId, autoLoopId);
      }
      autoSplitLoops.push(plan);
      autoSplitLoopByArraySource.set(arraySourceId, plan);
      autoSplitLoopBySplitId.set(splitId, plan);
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
  const httpExtractOriginalPath = new Map<string, string>();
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
        httpExtractOriginalPath.set(route.id, fullPath);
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
      httpExtractOriginalPath.set(field.id, fullPath);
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

  const pendingManualReviewReasons = new Map<string, string[]>();
  const warnedUnknownOutputFields = new Set<string>();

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
    const mappedAutoLoopId = autoWrapSourceToLoop.get(sourceId);
    if (
      consumerId !== undefined &&
      ((nodeTypeById.get(sourceId) === 'for_each' && loopOfNode.get(consumerId) === sourceId) ||
        (mappedAutoLoopId !== undefined && loopOfNode.get(consumerId) === mappedAutoLoopId))
    ) {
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
    if (nodeTypeById.get(sourceId) === 'connect_tool' && combined) {
      const toolMeta = connectToolMetaById.get(sourceId);
      if (toolMeta) {
        const outputSchema = isRecord(toolMeta.descriptor.outputSchema) ? toolMeta.descriptor.outputSchema : null;
        const outputProps = outputSchema && isRecord(outputSchema.properties) ? outputSchema.properties : null;
        const dotIdx = combined.indexOf('.');
        const rawTopField = dotIdx >= 0 ? combined.slice(0, dotIdx) : combined;
        const restPath = dotIdx >= 0 ? combined.slice(dotIdx + 1) : '';
        const toolAliases = own(CONNECT_TOOL_OUTPUT_FIELD_ALIASES, toolMeta.toolName);
        const aliasCandidates = toolAliases ? own(toolAliases, rawTopField) : undefined;
        let resolvedTopField = rawTopField;
        if (aliasCandidates && aliasCandidates.length > 0) {
          const schemaMatch = outputProps
            ? aliasCandidates.find(candidate => Object.hasOwn(outputProps, candidate))
            : undefined;
          resolvedTopField = schemaMatch ?? aliasCandidates[0]!;
        }
        const resolvedCombined = restPath ? `${resolvedTopField}.${restPath}` : resolvedTopField;
        const full = `steps.${sourceId}.output.${resolvedCombined}`;
        if (!isValidKernelPath(full)) return null;
        if (
          !toolMeta.returnsCollection &&
          outputSchema !== null &&
          schemaRejectsOutputPath(outputSchema, resolvedCombined)
        ) {
          const targetConsumerId = consumerId ?? sourceId;
          const warnKey = `${targetConsumerId}\u0000${sourceId}\u0000${resolvedCombined}`;
          if (!warnedUnknownOutputFields.has(warnKey)) {
            warnedUnknownOutputFields.add(warnKey);
            const consumerName = idToName.get(targetConsumerId) ?? targetConsumerId;
            const available = outputProps ? Object.keys(outputProps).sort().slice(0, 10).join(', ') : '';
            const reason = `Node "${consumerName}" references "$json.${safeLabel(combined)}" from "${toolMeta.sourceName}" (${toolMeta.toolName}), whose outputSchema does not declare "${safeLabel(resolvedCombined)}"${available ? ` (declared properties: ${available})` : ''}. Update the field reference before activation.`;
            warnings.push({
              nodeName: consumerName,
              nodeId: targetConsumerId,
              code: 'N8N_UNKNOWN_OUTPUT_FIELD',
              message: reason,
            });
            manualReviewNodeIds.add(targetConsumerId);
            const existingReasons = pendingManualReviewReasons.get(targetConsumerId);
            if (existingReasons) {
              existingReasons.push(reason);
            } else {
              pendingManualReviewReasons.set(targetConsumerId, [reason]);
            }
          }
        }
        return full;
      }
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

  interface ExprHelperPlan {
    readonly helperId: string;
    readonly bindings: Record<string, { readonly $expr: string }>;
    readonly pathToVar: Map<string, string>;
    readonly fields: Array<{ readonly key: string; readonly jsExpr: string }>;
    readonly exprToKey: Map<string, string>;
    usesDate: boolean;
    usesStr: boolean;
  }
  const exprHelpers = new Map<string, ExprHelperPlan>();

  const registerExprHelper = (
    consumerId: string,
    jsExpr: string,
    localBindings: ReadonlyMap<string, string>,
    usesDate: boolean,
    usesStr: boolean,
  ): string => {
    let plan = exprHelpers.get(consumerId);
    if (!plan) {
      plan = {
        helperId: toSafeNodeId(`${consumerId}_expr`, usedIds),
        bindings: {},
        pathToVar: new Map(),
        fields: [],
        exprToKey: new Map(),
        usesDate: false,
        usesStr: false,
      };
      exprHelpers.set(consumerId, plan);
    }
    if (usesDate) plan.usesDate = true;
    if (usesStr) plan.usesStr = true;
    let rewritten = jsExpr;
    const replacements: Array<readonly [string, string]> = [];
    for (const [tempVar, kernelPath] of localBindings) {
      let varName = plan.pathToVar.get(kernelPath);
      if (!varName) {
        varName = `v${plan.pathToVar.size}`;
        plan.pathToVar.set(kernelPath, varName);
        plan.bindings[varName] = { $expr: kernelPath };
      }
      replacements.push([tempVar, `input.${varName}`]);
    }
    for (const [placeholder, target] of replacements) {
      rewritten = rewritten.split(placeholder).join(target);
    }
    const existingKey = plan.exprToKey.get(rewritten);
    if (existingKey) return `steps.${plan.helperId}.output.${existingKey}`;
    const key = `e${plan.fields.length}`;
    plan.exprToKey.set(rewritten, key);
    plan.fields.push({ key, jsExpr: rewritten });
    return `steps.${plan.helperId}.output.${key}`;
  };

  let translatedExpressions = 0;
  let payloadDigestId: string | undefined;
  const holdKeyIds = Object.create(null) as Record<string, string>;
  const loopItemsExtractIds = Object.create(null) as Record<string, string>;
  const doneConsumerIds = new Set<string>();
  const loopItemsSourceIds = Object.create(null) as Record<string, string>;

  const resolveSimpleRefExpr = (
    ref: N8nRefTarget,
    currentNodeId: string,
    emitLoopFirstError: boolean,
  ): { readonly expr: string | null; readonly loopFirstBlocked?: boolean } => {
    if (ref.kind === 'json') {
      const segs = ref.rawTail ? toSafePathSegments(ref.rawTail) : '';
      if (segs === null) return { expr: null };
      const parent = (incomingFrom.get(currentNodeId) ?? [])[0];
      const sourceId = resolveDataSourceId(parent);
      return { expr: resolveSourceExpr(sourceId, segs, ref.leadingBracket, currentNodeId) };
    }
    const targetName = nodeNameFor(ref.nodeName);
    const targetId = nameToId.get(targetName);
    const segs = ref.rawTail ? toSafePathSegments(ref.rawTail) : '';
    if (!targetId || segs === null) return { expr: null };
    const resolvedId = resolveDataSourceId(targetId);
    if (ref.accessor === 'first' && nodeTypeById.get(resolvedId) === 'for_each' && loopOfNode.get(currentNodeId) === resolvedId) {
      if (emitLoopFirstError) {
        pushImportError(
          'N8N_LOOP_FIRST_UNSUPPORTED',
          `$.nodes.${currentNodeId}`,
          `Node "${currentNodeId}" reads $('${targetName}').first() inside its own Split In Batches loop; first() is the first item of the current batch, not the current item, and has no exact for_each equivalent. Use $('${targetName}').item or $json for the current item.`,
        );
      }
      return { expr: null, loopFirstBlocked: true };
    }
    return { expr: resolveSourceExpr(resolvedId, segs, ref.leadingBracket, currentNodeId) };
  };

  const tryDirectKernelExpr = (
    exprBody: string,
    currentNodeId: string,
  ): { readonly expr: string | null; readonly blocked?: boolean } => {
    const jsonMatch =
      /^(?:\$json|\$input\.(?:item|first\(\))\.json)(?:\.([A-Za-z0-9_.\[\]'"]+)|\[['"]([^'"]+)['"]\](?:\.([A-Za-z0-9_.\[\]'"]+))?)?$/.exec(exprBody);
    if (jsonMatch) {
      const leadingBracket = jsonMatch[2];
      const rawTail = leadingBracket ? (jsonMatch[3] ?? '') : (jsonMatch[1] ?? '');
      const res = resolveSimpleRefExpr({ kind: 'json', rawTail, ...(leadingBracket !== undefined ? { leadingBracket } : {}) }, currentNodeId, true);
      return { expr: res.expr };
    }

    const namedNodeMatch =
      /^\$\(\s*['"]([^'"]+)['"]\s*\)\.(item|first\(\))\.json(?:\.([A-Za-z0-9_.\[\]'"]+)|\[['"]([^'"]+)['"]\](?:\.([A-Za-z0-9_.\[\]'"]+))?)?$/.exec(exprBody) ??
      /^\$node\[['"]([^'"]+)['"]\]\.json(?:\.([A-Za-z0-9_.\[\]'"]+)|\[['"]([^'"]+)['"]\](?:\.([A-Za-z0-9_.\[\]'"]+))?)?$/.exec(exprBody);
    if (namedNodeMatch) {
      const accessorOffset = namedNodeMatch[0].startsWith('$(') ? 1 : 0;
      const accessor = accessorOffset === 1 && namedNodeMatch[2] === 'first()' ? 'first' : 'item';
      const leadingBracket = namedNodeMatch[3 + accessorOffset];
      const rawTail = leadingBracket ? (namedNodeMatch[4 + accessorOffset] ?? '') : (namedNodeMatch[2 + accessorOffset] ?? '');
      const res = resolveSimpleRefExpr(
        { kind: 'named', nodeName: namedNodeMatch[1]!, accessor, rawTail, ...(leadingBracket !== undefined ? { leadingBracket } : {}) },
        currentNodeId,
        true,
      );
      return { expr: res.expr, blocked: res.loopFirstBlocked };
    }

    const methodMatch = /^(.+?)\.(toLowerCase|toUpperCase)\(\)$/.exec(exprBody);
    if (methodMatch) {
      const inner = tryDirectKernelExpr(methodMatch[1]!.trim(), currentNodeId);
      if (inner.blocked) return { expr: null, blocked: true };
      if (inner.expr) {
        const fn = methodMatch[2] === 'toLowerCase' ? 'lower' : 'upper';
        const candidate = `${fn}(${inner.expr})`;
        try {
          parseKernelExpr(candidate);
          return { expr: candidate };
        } catch {
          return { expr: null };
        }
      }
    }

    return { expr: null };
  };

  const compileSingleExpr = (
    exprBody: string,
    currentNodeId: string,
    allowCodeHelper: boolean,
  ): { readonly expr: string | null; readonly blocked?: boolean } => {
    const direct = tryDirectKernelExpr(exprBody, currentNodeId);
    if (direct.blocked) return { expr: null, blocked: true };
    if (direct.expr) return { expr: direct.expr };
    if (!allowCodeHelper || contentHoldsRawSecret(exprBody)) return { expr: null };

    const localBindings = new Map<string, string>();
    const pathToTemp = new Map<string, string>();
    let loopFirstBlocked = false;
    const compiled = compileN8nJsExpr(
      exprBody,
      ref => {
        const res = resolveSimpleRefExpr(ref, currentNodeId, true);
        if (res.loopFirstBlocked) loopFirstBlocked = true;
        return res.expr;
      },
      kernelPath => {
        let temp = pathToTemp.get(kernelPath);
        if (!temp) {
          temp = `__BIND_${pathToTemp.size}__`;
          pathToTemp.set(kernelPath, temp);
          localBindings.set(temp, kernelPath);
        }
        return temp;
      },
    );
    if (loopFirstBlocked) return { expr: null, blocked: true };
    if (!compiled.ok) return { expr: null };
    const helperExpr = registerExprHelper(currentNodeId, compiled.js, localBindings, compiled.usesDate, false);
    return { expr: helperExpr };
  };

  const translateExpressionValue = (
    value: unknown,
    currentNodeId: string,
    opts?: { readonly allowCodeHelper?: boolean; readonly keepLeadingPrefixInConcat?: boolean; readonly silent?: boolean },
  ): unknown => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed.startsWith('=')) return value;
    const allowCodeHelper = opts?.allowCodeHelper !== false;
    const rawAfterEq = value.slice(value.indexOf('=') + 1);

    if (rawAfterEq.includes('{{')) {
      const parsed = splitMustacheTemplate(rawAfterEq);
      if (parsed.ok && parsed.segments.length > 0) {
        if (parsed.segments.length === 1 && parsed.segments[0]!.kind === 'expr') {
          const single = compileSingleExpr(parsed.segments[0]!.code, currentNodeId, allowCodeHelper);
          if (single.expr) {
            translatedExpressions += 1;
            return { $expr: single.expr };
          }
          if (single.blocked) return value.replace(/^=+/, '');
        } else {
          const concatParts: string[] = [];
          let allKernel = true;
          let anyBlocked = false;
          for (const seg of parsed.segments) {
            if (seg.kind === 'text') {
              if (seg.text.length > 0) concatParts.push(kernelStringLiteral(seg.text));
              continue;
            }
            const part = compileSingleExpr(seg.code, currentNodeId, allowCodeHelper && opts?.keepLeadingPrefixInConcat === true);
            if (part.blocked) { anyBlocked = true; allKernel = false; break; }
            if (!part.expr) { allKernel = false; break; }
            concatParts.push(part.expr);
          }
          if (anyBlocked) return value.replace(/^=+/, '');
          if (allKernel && concatParts.length > 0) {
            const candidate = concatParts.length === 1 ? concatParts[0]! : `concat(${concatParts.join(', ')})`;
            try {
              parseKernelExpr(candidate);
              translatedExpressions += 1;
              return { $expr: candidate };
            } catch {
              // Fall through to helper code compilation if concat exceeds kernel limits.
            }
          }
          if (allowCodeHelper && !contentHoldsRawSecret(rawAfterEq) && opts?.keepLeadingPrefixInConcat !== true) {
            const localBindings = new Map<string, string>();
            const pathToTemp = new Map<string, string>();
            let usesDate = false;
            let allJsOk = true;
            const jsParts: string[] = [];
            for (const seg of parsed.segments) {
              if (seg.kind === 'text') {
                if (seg.text.length > 0) jsParts.push(JSON.stringify(seg.text));
                continue;
              }
              const compiled = compileN8nJsExpr(
                seg.code,
                ref => {
                  const res = resolveSimpleRefExpr(ref, currentNodeId, true);
                  if (res.loopFirstBlocked) anyBlocked = true;
                  return res.expr;
                },
                kernelPath => {
                  let temp = pathToTemp.get(kernelPath);
                  if (!temp) {
                    temp = `__BIND_${pathToTemp.size}__`;
                    pathToTemp.set(kernelPath, temp);
                    localBindings.set(temp, kernelPath);
                  }
                  return temp;
                },
              );
              if (!compiled.ok) { allJsOk = false; break; }
              if (compiled.usesDate) usesDate = true;
              jsParts.push(`__str(${compiled.js})`);
            }
            if (anyBlocked) return value.replace(/^=+/, '');
            if (allJsOk && jsParts.length > 0) {
              const helperExpr = registerExprHelper(currentNodeId, `[${jsParts.join(', ')}].join('')`, localBindings, usesDate, true);
              translatedExpressions += 1;
              return { $expr: helperExpr };
            }
          }
        }
      }
    } else {
      const exprBody = rawAfterEq.trim();
      if (!exprBody) return value;
      const single = compileSingleExpr(exprBody, currentNodeId, allowCodeHelper);
      if (single.expr) {
        translatedExpressions += 1;
        return { $expr: single.expr };
      }
      if (single.blocked) return value.replace(/^=+/, '');
    }

    if (!opts?.silent) {
      warnings.push({
        nodeId: currentNodeId,
        code: 'N8N_UNTRANSLATED_EXPRESSION',
        message: `Expression on node "${currentNodeId}" could not be automatically translated; review manually.`,
      });
    }
    return value.replace(/^=+/, '');
  };

  const translateJsonValueTree = (value: unknown, currentNodeId: string, depth = 0): unknown => {
    if (depth > 32) return value;
    if (typeof value === 'string') {
      return isN8nExpressionString(value) ? translateExpressionValue(value, currentNodeId) : value;
    }
    if (Array.isArray(value)) {
      return value.map(item => translateJsonValueTree(item, currentNodeId, depth + 1));
    }
    if (isRecord(value)) {
      const out: RecordValue = {};
      for (const [k, v] of Object.entries(value)) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        out[k] = translateJsonValueTree(v, currentNodeId, depth + 1);
      }
      return out;
    }
    return value;
  };

  const translateJsonTemplateBody = (
    rawJson: string,
    currentNodeId: string,
  ): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: 'secret' | 'invalid' } => {
    const trimmed = rawJson.trim();
    if (!trimmed) return { ok: false, reason: 'invalid' };
    if (contentHoldsRawSecret(trimmed)) return { ok: false, reason: 'secret' };
    const afterEq = trimmed.startsWith('=') ? trimmed.slice(1).trim() : trimmed;
    if (trimmed.startsWith('=') && afterEq.startsWith('{{')) {
      const split = splitMustacheTemplate(afterEq);
      if (split.ok && split.segments.length === 1 && split.segments[0]!.kind === 'expr') {
        const translated = translateExpressionValue(trimmed, currentNodeId, { silent: true });
        if (isRecord(translated) && typeof translated.$expr === 'string') {
          return { ok: true, value: translated };
        }
        return { ok: false, reason: 'invalid' };
      }
    }
    if ((afterEq.startsWith('{') || afterEq.startsWith('[')) && afterEq.includes('{{')) {
      const split = splitMustacheTemplate(afterEq);
      if (!split.ok) return { ok: false, reason: 'invalid' };
      const exprBySentinel = new Map<string, RecordValue>();
      let templateStr = '';
      let inString = false;
      let escaped = false;
      const updateQuoteState = (chunk: string) => {
        for (let ci = 0; ci < chunk.length; ci += 1) {
          const ch = chunk[ci]!;
          if (escaped) { escaped = false; continue; }
          if (inString && ch === '\\') { escaped = true; continue; }
          if (ch === '"') inString = !inString;
        }
      };
      for (let si = 0; si < split.segments.length; si += 1) {
        const seg = split.segments[si]!;
        if (seg.kind === 'text') {
          templateStr += seg.text;
          updateQuoteState(seg.text);
        } else {
          const compiled = compileSingleExpr(seg.code, currentNodeId, true);
          if (!compiled.expr) return { ok: false, reason: 'invalid' };
          translatedExpressions += 1;
          const sentinel = `__N8N_EXPR_SLOT_${exprBySentinel.size}__`;
          exprBySentinel.set(sentinel, { $expr: compiled.expr });
          templateStr += inString ? sentinel : JSON.stringify(sentinel);
        }
      }
      try {
        const parsed: unknown = JSON.parse(templateStr);
        if (valueHoldsRawSecret(parsed) || hasSensitiveKeysDeep(parsed)) return { ok: false, reason: 'secret' };
        const hydrate = (node: unknown, depth = 0): unknown => {
          if (depth > 32) return node;
          if (typeof node === 'string') {
            const exact = exprBySentinel.get(node);
            if (exact) return exact;
            let foundAny = false;
            const pieces: string[] = [];
            let rest = node;
            while (rest.length > 0) {
              const match = /__N8N_EXPR_SLOT_(\d+)__/.exec(rest);
              if (!match) {
                pieces.push(kernelStringLiteral(rest));
                break;
              }
              foundAny = true;
              if (match.index > 0) pieces.push(kernelStringLiteral(rest.slice(0, match.index)));
              const slot = exprBySentinel.get(match[0]);
              if (slot) pieces.push(`str(${String(slot.$expr)})`);
              rest = rest.slice(match.index + match[0].length);
            }
            if (foundAny && pieces.length > 0) {
              const concatExpr = pieces.length === 1 ? pieces[0]! : `concat(${pieces.join(', ')})`;
              try {
                parseKernelExpr(concatExpr);
                return { $expr: concatExpr };
              } catch {
                return node;
              }
            }
            return node;
          }
          if (Array.isArray(node)) return node.map(item => hydrate(item, depth + 1));
          if (isRecord(node)) {
            const out: RecordValue = {};
            for (const [k, v] of Object.entries(node)) {
              if (FORBIDDEN_KEYS.has(k)) continue;
              out[k] = hydrate(v, depth + 1);
            }
            return out;
          }
          return node;
        };
        return { ok: true, value: hydrate(parsed) };
      } catch {
        return { ok: false, reason: 'invalid' };
      }
    }
    if (trimmed.startsWith('=')) {
      const single = translateExpressionValue(trimmed, currentNodeId, { silent: true });
      if (isRecord(single) && typeof single.$expr === 'string') return { ok: true, value: single };
      if (typeof single === 'string') {
        try {
          const parsed: unknown = JSON.parse(single);
          if (valueHoldsRawSecret(parsed) || hasSensitiveKeysDeep(parsed)) return { ok: false, reason: 'secret' };
          return { ok: true, value: translateJsonValueTree(parsed, currentNodeId) };
        } catch {
          return { ok: false, reason: 'invalid' };
        }
      }
      return { ok: false, reason: 'invalid' };
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (valueHoldsRawSecret(parsed) || hasSensitiveKeysDeep(parsed)) return { ok: false, reason: 'secret' };
      return { ok: true, value: translateJsonValueTree(parsed, currentNodeId) };
    } catch {
      return { ok: false, reason: 'invalid' };
    }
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
  const sourceSplitOutNodeIds = new Set<string>();
  const perItemCodeNodeIds = new Set<string>();
  const collectionSaasNodes = new Map<string, { readonly sourceName: string; readonly toolName: string; readonly collectionField?: string }>();
  const rawActionById = new Map<string, RawN8nNode>();
  for (const rawNode of reachableActionRawNodes) {
    const id = nameToId.get(rawNode.name);
    if (id) rawActionById.set(id, rawNode);
  }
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
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'if_condition_unsupported');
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
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'switch_rule_malformed');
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
          converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'switch_mode_or_condition_unsupported');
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
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'switch_expression_unsupported');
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
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'switch_rules_missing');
      }
    } else if (lower === 'n8n-nodes-base.set') {
      mappedNodes += 1;
      const setMap: RecordValue = {};
      let rawExprObject: RecordValue | null = null;
      const addSetField = (rawName: string, rawVal: unknown, explicitType?: string): void => {
        const safeKey = toSafePathSegments(rawName);
        if (!safeKey || isSensitiveKey(safeKey)) {
          if (safeKey && isSensitiveKey(safeKey)) strippedCredentials += 1;
          return;
        }
        let translated: unknown;
        if (typeof rawVal === 'string' && (explicitType === 'object' || explicitType === 'array')) {
          const parsedStructured = translateJsonTemplateBody(rawVal, nodeId);
          if (parsedStructured.ok) {
            translated = parsedStructured.value;
          } else if (parsedStructured.reason === 'secret') {
            strippedCredentials += 1;
            return;
          } else {
            translated = translateExpressionValue(rawVal, nodeId);
          }
        } else {
          translated = translateExpressionValue(rawVal, nodeId);
        }
        if (typeof translated === 'string' && explicitType === 'number' && /^-?\d+(?:\.\d+)?$/.test(translated.trim())) {
          const coerced = Number(translated.trim());
          if (Number.isFinite(coerced)) translated = coerced;
        } else if (typeof translated === 'string' && explicitType === 'boolean') {
          if (translated.trim().toLowerCase() === 'true') translated = true;
          else if (translated.trim().toLowerCase() === 'false') translated = false;
        }
        if (!isSecretField(rawName, translated)) {
          setMap[safeKey] = translated;
        } else {
          strippedCredentials += 1;
        }
      };

      const isRawMode = params.mode === 'raw';
      const hasV3Assignments = isRecord(params.assignments) && Array.isArray(params.assignments.assignments);
      const hasV1Values = isRecord(params.values);

      if (isRawMode && params.jsonOutput !== undefined) {
        if (typeof params.jsonOutput === 'string') {
          const parsedRaw = translateJsonTemplateBody(params.jsonOutput, nodeId);
          if (parsedRaw.ok) {
            if (isRecord(parsedRaw.value) && Object.keys(parsedRaw.value).length === 1 && typeof parsedRaw.value.$expr === 'string') {
              rawExprObject = parsedRaw.value;
            } else if (isRecord(parsedRaw.value)) {
              for (const [k, v] of Object.entries(parsedRaw.value)) {
                const safeKey = toSafePathSegments(k);
                if (!safeKey || isSensitiveKey(safeKey)) {
                  if (safeKey && isSensitiveKey(safeKey)) strippedCredentials += 1;
                  continue;
                }
                if (!isSecretField(k, v)) setMap[safeKey] = v;
                else strippedCredentials += 1;
              }
            }
          } else if (parsedRaw.reason === 'secret') {
            strippedCredentials += 1;
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_SECRET_REDACTED',
              message: `Set node "${rawNode.name}" raw JSON output contained raw credentials or sensitive keys and was stripped.`,
            });
          } else {
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_SET_RAW_JSON_REVIEW',
              message: `Set node "${rawNode.name}" raw jsonOutput could not be parsed cleanly; review its transform fields in Studio.`,
            });
          }
        } else if (isRecord(params.jsonOutput)) {
          if (valueHoldsRawSecret(params.jsonOutput) || hasSensitiveKeysDeep(params.jsonOutput)) {
            strippedCredentials += 1;
          } else {
            for (const [k, v] of Object.entries(params.jsonOutput)) {
              addSetField(k, v);
            }
          }
        }
      }

      if (hasV3Assignments && isRecord(params.assignments) && Array.isArray(params.assignments.assignments)) {
        for (const item of params.assignments.assignments) {
          if (!isRecord(item) || typeof item.name !== 'string') continue;
          addSetField(item.name, item.value, typeof item.type === 'string' ? item.type : undefined);
        }
      }

      if (hasV1Values) {
        const vals = params.values as RecordValue;
        for (const bucket of ['string', 'number', 'boolean'] as const) {
          const entries = vals[bucket];
          if (!Array.isArray(entries)) continue;
          for (const item of entries) {
            if (!isRecord(item) || typeof item.name !== 'string') continue;
            addSetField(item.name, item.value, bucket);
          }
        }
      }

      const keepOtherFields =
        params.includeOtherFields === true ||
        params.keepOnlySet === false ||
        (hasV1Values && !hasV3Assignments && !isRawMode && params.keepOnlySet !== true);
      const transformInput: RecordValue = keepOtherFields
        ? { $expr: resolveDataSourceBase(nodeId) }
        : rawExprObject && Object.keys(setMap).length === 0
          ? rawExprObject
          : {};
      const pickFields =
        keepOtherFields && params.include === 'selected' && typeof params.includeFields === 'string'
          ? params.includeFields.split(',').map(s => toSafePathSegments(s.trim())).filter((s): s is string => Boolean(s))
          : [];
      const omitFields =
        keepOtherFields && params.include === 'except' && typeof params.excludeFields === 'string'
          ? params.excludeFields.split(',').map(s => toSafePathSegments(s.trim())).filter((s): s is string => Boolean(s))
          : [];
      const hasFields = Object.keys(setMap).length > 0;
      if (!hasFields && !keepOtherFields && !rawExprObject) {
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_SET_EMPTY',
          message: `Set node "${rawNode.name}" defined no fields; imported as an empty transform.`,
        });
      }
      converted = {
        id: nodeId,
        type: 'transform',
        title: rawNode.name,
        input: transformInput,
        ...(pickFields.length > 0 ? { pick: pickFields } : {}),
        ...(omitFields.length > 0 ? { omit: omitFields } : {}),
        ...(keepOtherFields && rawExprObject ? { merge: [rawExprObject] } : {}),
        ...(hasFields ? { fields: setMap } : !keepOtherFields && !rawExprObject ? { fields: {} } : {}),
      };
    } else if (
      lower === 'n8n-nodes-base.code' ||
      lower === 'n8n-nodes-base.function' ||
      lower === 'n8n-nodes-base.functionitem'
    ) {
      const isPythonCode =
        params.language === 'python' ||
        params.language === 'pythonNative' ||
        (typeof params.pythonCode === 'string' && params.pythonCode.trim().length > 0 && typeof params.jsCode !== 'string');
      if (isPythonCode) {
        pushImportError(
          'N8N_PYTHON_CODE_UNSUPPORTED',
          `$.nodes.${nodeId}`,
          `Code node "${rawNode.name}" uses Python, which Archway Flows QuickJS sandbox cannot execute; it was replaced with a noop placeholder and downstream nodes were disconnected. Rewrite it in JavaScript or run it via an isolated CLI runner.`,
          rawNode.name,
          nodeId,
        );
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'python_code_unsupported');
      } else {
        mappedNodes += 1;
        if (params.mode === 'runOnceForEachItem' || lower === 'n8n-nodes-base.functionitem') {
          perItemCodeNodeIds.add(nodeId);
        }
        const rawJs =
          typeof params.jsCode === 'string'
            ? params.jsCode
            : typeof params.functionCode === 'string'
              ? params.functionCode
              : 'return input;';
        const codeHoldsSecret = contentHoldsRawSecret(rawJs);
        const unsupportedHelpers = codeHoldsSecret ? [] : detectUnsupportedN8nCodeHelpers(rawJs);
        const safeCode =
          codeHoldsSecret
            ? 'export default function run(input) {\n  return input;\n}'
            : `export default function run(input) {\n  const $json = input;\n  ${rawJs.trim()}\n}`;
        let manualReviewReason: string | undefined;
        if (codeHoldsSecret) {
          strippedCredentials += 1;
          manualReviewNodeIds.add(nodeId);
          manualReviewReason = 'Code node contained a raw secret literal and was reset to a safe stub; review before activation.';
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_CODE_SECRET_REDACTED',
            message: `Code node "${rawNode.name}" contained a raw secret literal and was reset to a safe stub.`,
          });
        } else if (unsupportedHelpers.length > 0) {
          manualReviewNodeIds.add(nodeId);
          manualReviewReason = `Code node uses n8n runtime helper(s) (${unsupportedHelpers.join(', ')}) unavailable in QuickJS; adapt to run(input) before activation.`;
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_CODE_ADAPT_HELPERS',
            message: `Code node "${rawNode.name}" references n8n helper(s) (${unsupportedHelpers.join(', ')}) that do not exist in the Archway Flows QuickJS sandbox; manual review is required to adapt the script to run(input) before activation.`,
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
        if (manualReviewReason !== undefined) {
          markManualReview(converted, nodeId, manualReviewReason);
        }
      }
    } else if (lower === 'n8n-nodes-base.httprequest') {
      mappedNodes += 1;
      const rawMethod = typeof params.method === 'string' ? params.method.toUpperCase() : 'GET';
      const method = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(rawMethod) ? rawMethod : 'GET';
      const isReadOnly = method === 'GET' || method === 'HEAD';
      const rawParamUrl = typeof params.url === 'string' ? params.url : undefined;
      const rawUrlAfterEq = rawParamUrl !== undefined && isN8nExpressionString(rawParamUrl)
        ? rawParamUrl.slice(rawParamUrl.indexOf('=') + 1)
        : undefined;
      const staticPrefixedUrl =
        rawParamUrl !== undefined &&
        isN8nExpressionString(rawParamUrl) &&
        !/\{\{[\s\S]*?\}\}/.test(rawParamUrl) &&
        isSafeHttpUrl(rawParamUrl.replace(/^=+/, '').trim())
          ? rawParamUrl.replace(/^=+/, '').trim()
          : undefined;
      let hasSecretQueryInUrlTemplate = false;
      if (rawUrlAfterEq !== undefined && rawUrlAfterEq.includes('?') && rawUrlAfterEq.includes('{{')) {
        const qs = rawUrlAfterEq.slice(rawUrlAfterEq.indexOf('?') + 1);
        for (const pair of qs.split('&')) {
          const eq = pair.indexOf('=');
          const qk = (eq >= 0 ? pair.slice(0, eq) : pair).trim();
          const qv = eq >= 0 ? pair.slice(eq + 1).trim() : '';
          if (qk && (isSecretQueryField(qk, qv) || isSensitiveKey(qk))) {
            hasSecretQueryInUrlTemplate = true;
            break;
          }
        }
      }
      const isMultiPartUrlTemplate =
        rawUrlAfterEq !== undefined &&
        rawUrlAfterEq.includes('{{') &&
        !(rawUrlAfterEq.trim().startsWith('{{') && rawUrlAfterEq.trim().endsWith('}}') && splitMustacheTemplate(rawUrlAfterEq.trim()).ok && (splitMustacheTemplate(rawUrlAfterEq.trim()) as { ok: true; segments: MustacheSegment[] }).segments.length === 1);
      const urlTemplateHasScheme = rawUrlAfterEq !== undefined && /^https?:\/\//i.test(rawUrlAfterEq.trim());
      const rawUrl =
        staticPrefixedUrl !== undefined
          ? staticPrefixedUrl
          : hasSecretQueryInUrlTemplate
            ? null
            : rawParamUrl !== undefined && (!isMultiPartUrlTemplate || urlTemplateHasScheme)
              ? translateExpressionValue(rawParamUrl, nodeId, {
                  allowCodeHelper: true,
                  keepLeadingPrefixInConcat: true,
                  silent: isMultiPartUrlTemplate,
                })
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
          hasSecretQueryInUrlTemplate
            ? `HTTP request "${rawNode.name}" embeds a sensitive query parameter in a URL template; move credentials to $secretRef headers.`
            : hasQueryTemplate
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
          if (!warnedKeys.has(k)) {
            warnedKeys.add(k);
            strippedCredentials += 1;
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
      const customHeaderName = resolveCustomHttpHeaderName(rawNode);
      let authPlan: HttpAuthPlan = { kind: 'none' };
      const attachesSecretHeader = planHttpAuth(params, connectProfileSlug, 'probe', customHeaderName).kind === 'header';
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
        } else if (isRecord(url) && typeof url.$expr === 'string') {
          try {
            const root = parseKernelExpr(url.$expr).root;
            const head = root.kind === 'concat' ? root.args[0] : root;
            if (head?.kind === 'literal' && typeof head.value === 'string' && isSafeHttpUrl(head.value)) {
              destinationHost = new URL(head.value).hostname.toLowerCase() || null;
            }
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
            : planHttpAuth(params, connectProfileSlug, credKey ?? 'probe', customHeaderName);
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

      if (params.sendQuery === true && urlPreserved) {
        const staticQueryEntries: Array<[string, string]> = [];
        const dynamicQueryEntries: Array<[string, string]> = [];
        let hasUnsupportedQuery = false;
        if (params.specifyQuery === 'json' || (typeof params.jsonQuery === 'string' && !isRecord(params.queryParameters))) {
          if (typeof params.jsonQuery !== 'string' || !params.jsonQuery.trim() || isN8nExpressionString(params.jsonQuery)) {
            hasUnsupportedQuery = true;
          } else {
            try {
              const parsedQuery: unknown = JSON.parse(params.jsonQuery);
              if (!isRecord(parsedQuery)) {
                hasUnsupportedQuery = true;
              } else {
                for (const [qName, rawQVal] of Object.entries(parsedQuery)) {
                  if (FORBIDDEN_KEYS.has(qName) || isN8nExpressionString(qName)) {
                    hasUnsupportedQuery = true;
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
                  if (isN8nExpressionString(rawQVal)) {
                    const translatedQ = translateExpressionValue(rawQVal, nodeId, { allowCodeHelper: true, silent: true });
                    if (isRecord(translatedQ) && typeof translatedQ.$expr === 'string') {
                      dynamicQueryEntries.push([qName, translatedQ.$expr]);
                    } else {
                      hasUnsupportedQuery = true;
                    }
                  } else if (typeof rawQVal === 'string' || (typeof rawQVal === 'number' && Number.isFinite(rawQVal)) || typeof rawQVal === 'boolean') {
                    staticQueryEntries.push([qName, String(rawQVal)]);
                  } else {
                    hasUnsupportedQuery = true;
                  }
                }
              }
            } catch {
              hasUnsupportedQuery = true;
            }
          }
        } else if (isRecord(params.queryParameters) && Array.isArray(params.queryParameters.parameters)) {
          for (const entry of params.queryParameters.parameters) {
            if (!isRecord(entry) || typeof entry.name !== 'string') {
              hasUnsupportedQuery = true;
              continue;
            }
            const qName = entry.name.trim();
            if (!qName || FORBIDDEN_KEYS.has(qName)) continue;
            if (isN8nExpressionString(qName)) {
              hasUnsupportedQuery = true;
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
            if (isN8nExpressionString(qVal)) {
              const translatedQ = translateExpressionValue(qVal, nodeId, { allowCodeHelper: true, silent: true });
              if (isRecord(translatedQ) && typeof translatedQ.$expr === 'string') {
                dynamicQueryEntries.push([qName, translatedQ.$expr]);
              } else {
                hasUnsupportedQuery = true;
              }
            } else if (typeof qVal === 'string' || (typeof qVal === 'number' && Number.isFinite(qVal)) || typeof qVal === 'boolean') {
              staticQueryEntries.push([qName, String(qVal)]);
            } else if (qVal !== undefined) {
              hasUnsupportedQuery = true;
            }
          }
        } else {
          hasUnsupportedQuery = true;
        }
        if (hasUnsupportedQuery) {
          pushImportError(
            'N8N_HTTP_QUERY_UNSUPPORTED',
            `$.nodes.${nodeId}.url`,
            `HTTP request "${rawNode.name}" uses dynamic query keys or unsupported query parameters; inline query parameters into the URL expression.`,
            rawNode.name,
            nodeId,
          );
        } else if (dynamicQueryEntries.length === 0 && staticQueryEntries.length > 0 && typeof url === 'string') {
          const parsedUrl = new URL(url);
          for (const [qName, qVal] of staticQueryEntries) {
            parsedUrl.searchParams.append(qName, qVal);
          }
          url = parsedUrl.toString();
        } else if (staticQueryEntries.length > 0 || dynamicQueryEntries.length > 0) {
          let baseUrlStr: string | null = null;
          let baseHash = '';
          let baseExprParts: string[] = [];
          let hasQueryAlready = false;
          if (typeof url === 'string') {
            const parsedUrl = new URL(url);
            baseHash = parsedUrl.hash;
            parsedUrl.hash = '';
            for (const [qName, qVal] of staticQueryEntries) {
              parsedUrl.searchParams.append(qName, qVal);
            }
            baseUrlStr = parsedUrl.toString();
            hasQueryAlready = baseUrlStr.includes('?');
            baseExprParts = [kernelStringLiteral(baseUrlStr)];
          } else if (isRecord(url) && typeof url.$expr === 'string') {
            try {
              const parsedExpr = parseKernelExpr(url.$expr);
              if (parsedExpr.root.kind === 'concat') {
                const rawInner = url.$expr.trim();
                for (const arg of parsedExpr.root.args) {
                  if (arg.kind === 'literal' && typeof arg.value === 'string' && arg.value.includes('?')) {
                    hasQueryAlready = true;
                    break;
                  }
                }
                baseExprParts = [rawInner.slice('concat('.length, -1)];
              } else {
                baseExprParts = [url.$expr];
              }
              for (const [qName, qVal] of staticQueryEntries) {
                const sep = hasQueryAlready ? '&' : '?';
                hasQueryAlready = true;
                baseExprParts.push(kernelStringLiteral(`${sep}${encodeURIComponent(qName)}=${encodeURIComponent(qVal)}`));
              }
            } catch {
              baseExprParts = [];
            }
          }
          for (const [qName, qExpr] of dynamicQueryEntries) {
            const sep = hasQueryAlready ? '&' : '?';
            hasQueryAlready = true;
            baseExprParts.push(kernelStringLiteral(`${sep}${encodeURIComponent(qName)}=`));
            baseExprParts.push(`str(${qExpr})`);
          }
          if (baseHash) {
            baseExprParts.push(kernelStringLiteral(baseHash));
          }
          const combinedUrlExpr = baseExprParts.length > 0 ? `concat(${baseExprParts.join(', ')})` : '';
          let validCombined = false;
          if (combinedUrlExpr) {
            try {
              parseKernelExpr(combinedUrlExpr);
              validCombined = true;
            } catch {
              validCombined = false;
            }
          }
          if (validCombined) {
            url = { $expr: combinedUrlExpr };
          } else {
            pushImportError(
              'N8N_HTTP_QUERY_UNSUPPORTED',
              `$.nodes.${nodeId}.url`,
              `HTTP request "${rawNode.name}" query parameters could not be compiled into a URL expression; inline them in Studio.`,
              rawNode.name,
              nodeId,
            );
          }
        }
      }

      const hasContentTypeHeader = (): boolean =>
        Object.keys(headersOut).some(k => k.toLowerCase() === 'content-type');

      let bodyOut: unknown;
      if (params.sendBody === true) {
        const contentType = typeof params.contentType === 'string' ? params.contentType.toLowerCase() : '';
        if (contentType === 'form-urlencoded') {
          if (!hasContentTypeHeader()) headersOut['Content-Type'] = 'application/x-www-form-urlencoded';
          const formBody: RecordValue = {};
          const formParams = isRecord(params.bodyParameters) && Array.isArray(params.bodyParameters.parameters)
            ? params.bodyParameters.parameters
            : [];
          for (const entry of formParams) {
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
                message: `Stripped sensitive HTTP form field "${safeLabel(bName)}" on "${rawNode.name}".`,
              });
              continue;
            }
            formBody[bName] = bVal;
          }
          if (Object.keys(formBody).length > 0) bodyOut = formBody;
        } else if (contentType === 'raw') {
          const rawMime = typeof params.rawContentType === 'string' ? params.rawContentType.trim() : '';
          if (rawMime && !hasContentTypeHeader() && !/[\x00-\x1f\x7f]/.test(rawMime) && !holdsRawSecret(rawMime)) {
            headersOut['Content-Type'] = rawMime;
          }
          if (typeof params.body === 'string' && params.body.length > 0) {
            const translatedRaw = translateExpressionValue(params.body, nodeId);
            if (valueHoldsRawSecret(translatedRaw)) {
              strippedCredentials += 1;
              warnings.push({
                nodeName: rawNode.name,
                nodeId,
                code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
                message: `Stripped raw HTTP body containing secrets on "${rawNode.name}".`,
              });
            } else {
              bodyOut = translatedRaw;
            }
          }
        } else if (typeof params.jsonBody === 'string' && params.jsonBody.trim()) {
          httpForwardDepth += 1;
          const parsedJsonBody = (() => {
            try {
              return translateJsonTemplateBody(params.jsonBody, nodeId);
            } finally {
              httpForwardDepth -= 1;
            }
          })();
          if (parsedJsonBody.ok) {
            bodyOut = parsedJsonBody.value;
          } else if (parsedJsonBody.reason === 'secret') {
            strippedCredentials += 1;
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
              message: `Stripped HTTP JSON body containing raw secrets on "${rawNode.name}".`,
            });
          } else {
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_HTTP_PARAMS_REVIEW',
              message: `HTTP JSON body on "${rawNode.name}" uses non-JSON syntax or expressions; configure body in Studio.`,
            });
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

      const paginationPlan = planHttpPagination(params);
      let paginationOut: RecordValue | undefined;
      if (paginationPlan.kind === 'mapped') {
        if (!isReadOnly) {
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_HTTP_PAGINATION_UNSUPPORTED',
            message: `HTTP request "${rawNode.name}" defines pagination on a non-read-only ${method} request; pagination is only supported on read-only methods in Flows.`,
          });
        } else if (method === 'HEAD' && paginationPlan.pagination.mode !== 'link_header') {
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_HTTP_PAGINATION_UNSUPPORTED',
            message: `HTTP request "${rawNode.name}" defines body-based pagination on a HEAD request; use link_header or GET.`,
          });
        } else {
          paginationOut = paginationPlan.pagination;
          if (paginationPlan.clampedMaxPages !== undefined) {
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_HTTP_PAGINATION_MAX_PAGES_CLAMPED',
              message: `HTTP request "${rawNode.name}" pagination maxRequests (${paginationPlan.clampedMaxPages}) was clamped to Flows maximum of 10 pages.`,
            });
          }
        }
      } else if (paginationPlan.kind === 'unsupported') {
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_HTTP_PAGINATION_UNSUPPORTED',
          message: `HTTP request "${rawNode.name}" pagination could not be mapped (${paginationPlan.reason}); configure pagination in Studio.`,
        });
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
        exprHelpers.delete(nodeId);
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'http_request_unsupported');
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
          ...(paginationOut !== undefined ? { pagination: paginationOut } : {}),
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
    } else if (
      lower === 'n8n-nodes-base.splitout' ||
      (lower === 'n8n-nodes-base.itemlists' && classifyItemListsOperation(params) === 'split_out')
    ) {
      mappedNodes += 1;
      sourceSplitOutNodeIds.add(nodeId);
      const field = typeof params.fieldToSplitOut === 'string' && toSafePathSegments(params.fieldToSplitOut)
        ? toSafePathSegments(params.fieldToSplitOut)!
        : 'items';
      const includeParentFields =
        params.include === 'selectedOtherFields' && typeof params.fieldsToInclude === 'string'
          ? params.fieldsToInclude.split(',').map(s => toSafePathSegments(s.trim())).filter((s): s is string => Boolean(s))
          : [];
      converted = {
        id: nodeId,
        type: 'split_out',
        title: rawNode.name,
        input: { $expr: resolveDataSourceBase(nodeId) },
        path: field,
        ...(includeParentFields.length > 0 ? { includeParentFields } : {}),
      };
    } else if (
      lower === 'n8n-nodes-base.sort' ||
      (lower === 'n8n-nodes-base.itemlists' && classifyItemListsOperation(params) === 'sort')
    ) {
      const sortPlan = planSortNode(params);
      if (sortPlan.supported) {
        mappedNodes += 1;
        if (sortPlan.defaulted) {
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_SORT_DEFAULT_ORDER',
            message: `Sort node "${rawNode.name}" had no sortFieldsUi.sortField entries; imported with default value ordering (keys: []).`,
          });
        }
        converted = {
          id: nodeId,
          type: 'sort',
          title: rawNode.name,
          input: { $expr: resolveDataSourceBase(nodeId) },
          keys: sortPlan.keys,
        };
      } else {
        pushImportError(
          'N8N_SORT_UNSUPPORTED',
          `$.nodes.${nodeId}`,
          `Sort node "${rawNode.name}" could not be converted (${sortPlan.reason}); it was replaced with a noop placeholder.`,
          rawNode.name,
          nodeId,
        );
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, sortPlan.reason);
      }
    } else if (
      lower === 'n8n-nodes-base.limit' ||
      (lower === 'n8n-nodes-base.itemlists' && classifyItemListsOperation(params) === 'limit')
    ) {
      mappedNodes += 1;
      converted = {
        id: nodeId,
        type: 'limit',
        title: rawNode.name,
        input: { $expr: resolveDataSourceBase(nodeId) },
        limit: limitNodeMaxItems(params),
      };
    } else if (
      lower === 'n8n-nodes-base.aggregate' ||
      lower === 'n8n-nodes-base.summarize' ||
      (lower === 'n8n-nodes-base.itemlists' && classifyItemListsOperation(params) === 'aggregate')
    ) {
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
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, plan.reason);
      }
    } else if (
      lower === 'n8n-nodes-base.removeduplicates' ||
      (lower === 'n8n-nodes-base.itemlists' && classifyItemListsOperation(params) === 'dedupe')
    ) {
      const dedupePlan = planDedupeNode(params, slug, nodeId);
      if (dedupePlan.supported) {
        mappedNodes += 1;
        converted = {
          id: nodeId,
          type: 'dedupe',
          title: rawNode.name,
          input: { $expr: resolveDataSourceBase(nodeId) },
          ...(dedupePlan.field !== undefined ? { field: dedupePlan.field } : {}),
          ...(dedupePlan.keyExpr !== undefined ? { keyExpr: dedupePlan.keyExpr } : {}),
          ...(dedupePlan.scopeKey !== undefined ? { scopeKey: dedupePlan.scopeKey } : {}),
        };
      } else {
        pushImportError(
          'N8N_DEDUPE_UNSUPPORTED',
          `$.nodes.${nodeId}`,
          `Remove Duplicates node "${rawNode.name}" could not be converted (${dedupePlan.reason}); it was replaced with a noop placeholder.`,
          rawNode.name,
          nodeId,
        );
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, dedupePlan.reason);
      }
    } else if (lower === 'n8n-nodes-base.itemlists') {
      fallbackNodes += 1;
      const opLabel = safeLabel(String(params.operation ?? 'unknown'));
      warnings.push({
        nodeName: rawNode.name,
        nodeId,
        code: 'N8N_ITEMLISTS_OPERATION_UNSUPPORTED',
        message: `Item Lists node "${rawNode.name}" operation "${opLabel}" has no direct Flows mapping and was converted to a noop placeholder.`,
      });
      converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, `itemlists_operation_unsupported:${opLabel}`);
    } else if (lower === 'n8n-nodes-base.comparedatasets') {
      const cmpPlan = planCompareDatasetsNode(params);
      if (cmpPlan.supported) {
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
          keyField: cmpPlan.keyField,
        };
      } else {
        pushImportError(
          'N8N_COMPARE_DATASETS_UNSUPPORTED',
          `$.nodes.${nodeId}`,
          `Compare Datasets node "${rawNode.name}" could not be converted (${cmpPlan.reason}); it was replaced with a noop placeholder.`,
          rawNode.name,
          nodeId,
        );
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, cmpPlan.reason);
      }
    } else if (lower === 'n8n-nodes-base.merge') {
      const mergePlan = planMergeNode(params);
      if (mergePlan.supported) {
        mappedNodes += 1;
        converted = {
          id: nodeId,
          type: 'merge',
          title: rawNode.name,
          mode: mergePlan.mode,
          ...(mergePlan.joinKey !== undefined ? { joinKey: mergePlan.joinKey } : {}),
        };
      } else {
        pushImportError(
          mergePlan.code,
          `$.nodes.${nodeId}`,
          `Merge node "${rawNode.name}" could not be converted (${mergePlan.reason}); it was replaced with a noop placeholder.`,
          rawNode.name,
          nodeId,
        );
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, mergePlan.reason);
      }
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
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, invalidWaitParams);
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
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'wait_timeout_required');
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
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, unsupportedTimeout);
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
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'wait_timeout_exceeds_max');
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
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'loop_hold_wait_unsupported');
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
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'wait_duration_exceeds_max');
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
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'split_in_batches_options_unsupported'));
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
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'split_in_batches_unsupported'));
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
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'split_in_batches_source_not_array'));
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
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'split_in_batches_batch_size_too_small'));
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
      const respOpts = isRecord(params.options) ? params.options : {};
      const rawCode = params.responseCode ?? respOpts.responseCode;
      const parsedCode =
        typeof rawCode === 'number' && Number.isFinite(rawCode)
          ? Math.floor(rawCode)
          : typeof rawCode === 'string' && /^\d{3}$/.test(rawCode.trim())
            ? Number(rawCode.trim())
            : 200;
      const status = parsedCode >= 200 && parsedCode <= 599 ? parsedCode : 200;
      const respondWith = typeof params.respondWith === 'string' ? params.respondWith : 'firstIncomingItem';
      let respBody: unknown = { $expr: resolveDataSourceBase(nodeId) };
      let respUnsupported = false;
      if (respondWith === 'noData') {
        respBody = null;
      } else if (respondWith === 'firstIncomingItem' || respondWith === 'allIncomingItems') {
        respBody = { $expr: resolveDataSourceBase(nodeId) };
      } else if (respondWith === 'json') {
        if (typeof params.responseBody === 'string' && params.responseBody.trim()) {
          const parsedBody = translateJsonTemplateBody(params.responseBody, nodeId);
          if (parsedBody.ok) {
            respBody = parsedBody.value;
          } else if (parsedBody.reason === 'secret') {
            strippedCredentials += 1;
            pushImportError(
              'N8N_SECRET_REDACTED',
              `$.nodes.${nodeId}.body`,
              `Respond to Webhook "${rawNode.name}" JSON responseBody contained raw credentials and was not imported.`,
              rawNode.name,
              nodeId,
            );
            respUnsupported = true;
          } else {
            pushImportError(
              'N8N_RESPOND_TO_WEBHOOK_INVALID_BODY',
              `$.nodes.${nodeId}.body`,
              `Respond to Webhook "${rawNode.name}" responseBody is not valid JSON or translatable expression; configure the response body in Studio.`,
              rawNode.name,
              nodeId,
            );
            respUnsupported = true;
          }
        } else {
          respBody = {};
        }
      } else if (respondWith === 'text') {
        const rawTextBody = typeof params.responseBody === 'string' ? params.responseBody : '';
        const translatedText = translateExpressionValue(rawTextBody, nodeId);
        if (valueHoldsRawSecret(translatedText)) {
          strippedCredentials += 1;
          pushImportError(
            'N8N_SECRET_REDACTED',
            `$.nodes.${nodeId}.body`,
            `Respond to Webhook "${rawNode.name}" text responseBody contained raw credentials and was not imported.`,
            rawNode.name,
            nodeId,
          );
          respUnsupported = true;
        } else {
          respBody = translatedText;
        }
      } else {
        pushImportError(
          'N8N_RESPOND_TO_WEBHOOK_UNSUPPORTED',
          `$.nodes.${nodeId}`,
          `Respond to Webhook "${rawNode.name}" respondWith="${safeLabel(respondWith)}" is not supported; use json, text, noData, firstIncomingItem, or allIncomingItems.`,
          rawNode.name,
          nodeId,
        );
        respUnsupported = true;
      }

      const respHeadersOut: RecordValue = {};
      const forbiddenWebhookRespHeaders = new Set([
        'content-length', 'transfer-encoding', 'cookie', 'set-cookie', 'connection',
        'keep-alive', 'upgrade', 'te', 'trailer', 'location', 'refresh',
      ]);
      const headerEntries = isRecord(respOpts.responseHeaders) && Array.isArray(respOpts.responseHeaders.entries)
        ? respOpts.responseHeaders.entries
        : [];
      for (const entry of headerEntries) {
        if (!isRecord(entry) || typeof entry.name !== 'string') continue;
        const hName = entry.name.trim();
        const hLower = hName.toLowerCase();
        if (!hName || FORBIDDEN_KEYS.has(hName) || !VALID_HTTP_HEADER_RE.test(hName)) continue;
        if (
          forbiddenWebhookRespHeaders.has(hLower) ||
          hLower.startsWith('proxy-') ||
          hLower.startsWith('access-control-') ||
          hLower.startsWith('x-forwarded-')
        ) {
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_HTTP_INVALID_HEADER_NAME',
            message: `Skipped restricted webhook response header "${safeLabel(hName)}" on "${rawNode.name}".`,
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
            message: `Stripped sensitive webhook response header "${safeLabel(hName)}" on "${rawNode.name}".`,
          });
          continue;
        }
        if (typeof hVal === 'string' || (isRecord(hVal) && typeof hVal.$expr === 'string')) {
          respHeadersOut[hName] = hVal;
        }
      }

      if (respUnsupported) {
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'respond_to_webhook_unsupported');
      } else {
        mappedNodes += 1;
        converted = {
          id: nodeId,
          type: 'respond_to_webhook',
          title: rawNode.name,
          status,
          ...(Object.keys(respHeadersOut).length > 0 ? { headers: respHeadersOut } : {}),
          body: respBody,
        };
      }
    } else if (lower === 'n8n-nodes-base.executeworkflow') {
      mappedNodes += 1;
      const rawTarget = unwrapResourceLocator(params.workflowId);
      const targetStr = typeof rawTarget === 'string' ? rawTarget.trim() : '';
      const flowSlug = targetStr && !contentHoldsRawSecret(targetStr) ? toSafeSlug(targetStr) : toSafeSlug(rawNode.name);
      let subInput: unknown = { $expr: resolveDataSourceBase(nodeId) };
      if (isRecord(params.workflowInputs) && isRecord(params.workflowInputs.value)) {
        const mappedIn: RecordValue = {};
        for (const [k, v] of Object.entries(params.workflowInputs.value)) {
          if (FORBIDDEN_KEYS.has(k)) continue;
          const translated = translateExpressionValue(v, nodeId);
          if (isSecretField(k, translated)) {
            strippedCredentials += 1;
            continue;
          }
          mappedIn[k] = translated;
        }
        if (Object.keys(mappedIn).length > 0) subInput = mappedIn;
      }
      warnings.push({
        nodeName: rawNode.name,
        nodeId,
        code: 'N8N_SUBFLOW_PIN_VERSION',
        message: `Execute Workflow "${rawNode.name}" mapped to subflow "${flowSlug}"; pin flowVersionId before publishing.`,
      });
      converted = {
        id: nodeId,
        type: 'subflow',
        title: rawNode.name,
        flowSlug,
        input: subInput,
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
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'agent_instructions_too_long'));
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
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'agent_secret_in_instructions'));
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
          convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'agent_instructions_unsupported'));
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
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'agent_schema_invalid'));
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
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'agent_schema_pattern_unsafe'));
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
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'agent_schema_key_unsupported'));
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
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'agent_schema_too_large'));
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
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'agent_no_usable_tools'));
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
    } else if (classifySingleShotLlmKind(lower, params) !== null) {
      mappedNodes += 1;
      const llmKind = classifySingleShotLlmKind(lower, params)!;
      const sub = aiSubNodesByAgent.get(rawNode.name) ?? { tools: [], parsers: [], models: [] };
      const nodeOptions = isRecord(params.options) ? params.options : {};

      const normalizeModelString = (raw: unknown, prov: LlmProviderKind): string | null => {
        const unwrapped = unwrapResourceLocator(raw);
        if (typeof unwrapped !== 'string') return null;
        const trimmed = unwrapped.trim();
        if (!trimmed) return null;
        if (prov === 'gemini' && trimmed.startsWith('models/')) return trimmed.slice('models/'.length);
        return trimmed;
      };

      const readMaxTokens = (opts: RecordValue, container: RecordValue): number | null =>
        boundedNumber(
          opts.maxTokens ?? opts.maxTokensToSample ?? opts.max_tokens ?? opts.maxCompletionTokens ?? opts.maxOutputTokens ?? container.maxTokens,
          1,
          LLM_MAX_TOKENS,
        );
      const readTemperature = (opts: RecordValue, container: RecordValue): number | null =>
        boundedNumber(opts.temperature ?? container.temperature, 0, 2);

      let provider: LlmProviderKind = llmKind === 'anthropic' ? 'anthropic' : llmKind === 'gemini' ? 'gemini' : 'openai';
      let defaultModel = provider === 'anthropic' ? 'claude-sonnet-4-20250514' : provider === 'gemini' ? 'gemini-2.5-flash' : 'gpt-4o-mini';
      let rawModel: unknown = params.modelId ?? params.model ?? params.modelName ?? nodeOptions.model;
      let endpointUrl: string | undefined;
      let temperature = readTemperature(nodeOptions, params);
      let maxTokens = readMaxTokens(nodeOptions, params);
      let defaultedModel = false;
      let invalidEndpointUrl: string | null = null;
      let secretInLlmConfig = false;

      if (llmKind === 'chainllm') {
        const modelNode = sub.models[0];
        if (!modelNode) {
          defaultedModel = true;
          rawModel = undefined;
        } else {
          const mLower = modelNode.type.toLowerCase();
          const mParams = modelNode.parameters;
          const mOpts = isRecord(mParams.options) ? mParams.options : {};
          if (mLower === '@n8n/n8n-nodes-langchain.lmchatopenai' || mLower === '@n8n/n8n-nodes-langchain.lmopenai') {
            provider = 'openai';
            defaultModel = 'gpt-4o-mini';
            rawModel = mParams.model ?? mParams.modelId ?? mOpts.model;
            const rawBase = typeof mOpts.baseURL === 'string' && mOpts.baseURL.trim()
              ? mOpts.baseURL.trim()
              : typeof mOpts.baseUrl === 'string' && mOpts.baseUrl.trim()
                ? mOpts.baseUrl.trim()
                : '';
            if (rawBase) {
              if (contentHoldsRawSecret(rawBase)) {
                secretInLlmConfig = true;
              } else {
                let isOpenAiHost = false;
                try {
                  isOpenAiHost = new URL(rawBase).hostname.toLowerCase() === 'api.openai.com';
                } catch {
                  isOpenAiHost = false;
                }
                if (!isOpenAiHost) {
                  if (isPublicHttpsUrl(rawBase)) {
                    provider = 'gateway';
                    endpointUrl = rawBase;
                  } else {
                    invalidEndpointUrl = safeLabel(rawBase);
                  }
                }
              }
            }
          } else if (mLower === '@n8n/n8n-nodes-langchain.lmchatanthropic' || mLower === '@n8n/n8n-nodes-langchain.lmanthropic') {
            provider = 'anthropic';
            defaultModel = 'claude-sonnet-4-20250514';
            rawModel = mParams.model ?? mParams.modelId ?? mOpts.model;
          } else if (
            mLower === '@n8n/n8n-nodes-langchain.lmchatgooglegemini' ||
            mLower === '@n8n/n8n-nodes-langchain.lmchatgooglevertex' ||
            mLower === '@n8n/n8n-nodes-langchain.lmchatgooglepalm'
          ) {
            provider = 'gemini';
            defaultModel = 'gemini-2.5-flash';
            rawModel = mParams.modelName ?? mParams.model ?? mParams.modelId ?? mOpts.model;
          } else if (mLower === '@n8n/n8n-nodes-langchain.lmchatopenrouter') {
            provider = 'openrouter';
            defaultModel = 'openai/gpt-4o-mini';
            rawModel = mParams.model ?? mParams.modelId ?? mOpts.model;
          } else {
            defaultedModel = true;
            rawModel = mParams.model ?? mParams.modelId ?? mParams.modelName ?? mOpts.model;
          }
          temperature = readTemperature(mOpts, mParams) ?? temperature;
          maxTokens = readMaxTokens(mOpts, mParams) ?? maxTokens;
        }
      }

      const candidateModel = normalizeModelString(rawModel, provider);
      if (candidateModel !== null && contentHoldsRawSecret(candidateModel)) {
        secretInLlmConfig = true;
      }
      if (secretInLlmConfig) {
        strippedCredentials += 1;
        pushImportError(
          'N8N_LLM_SECRET_IN_CONFIG',
          `$.nodes.${nodeId}`,
          `LLM node "${rawNode.name}" contains a raw credential in its model or base URL configuration; it was replaced with a noop placeholder and disconnected. Store credentials in Archway Connect.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'llm_secret_in_config'));
        continue;
      }
      if (invalidEndpointUrl !== null) {
        pushImportError(
          'N8N_LLM_ENDPOINT_UNSUPPORTED',
          `$.nodes.${nodeId}.endpointUrl`,
          `LLM node "${rawNode.name}" specifies a non-public or non-HTTPS base URL ("${invalidEndpointUrl}"); configure a public HTTPS gateway endpointUrl in Studio.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'llm_endpoint_unsupported'));
        continue;
      }
      let model = defaultModel;
      if (candidateModel !== null) {
        if (isValidLlmModelName(candidateModel)) {
          model = candidateModel;
        } else {
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_LLM_MODEL_REVIEW',
            message: `LLM node "${rawNode.name}" model "${safeLabel(candidateModel)}" is dynamic or unsupported; defaulted to "${defaultModel}" — configure the model in Studio.`,
          });
        }
      } else if (defaultedModel) {
        warnings.push({
          nodeName: rawNode.name,
          nodeId,
          code: 'N8N_LLM_MODEL_REVIEW',
          message: `LLM node "${rawNode.name}" had no recognized language model sub-node; defaulted to ${provider}/${defaultModel} — verify provider and model in Studio.`,
        });
      }

      const systemParts: string[] = [];
      const userParts: string[] = [];
      const pushIfText = (bucket: string[], raw: unknown, prefix = ''): void => {
        if (typeof raw !== 'string') return;
        const trimmed = raw.trim();
        if (!trimmed) return;
        bucket.push(prefix && !trimmed.startsWith('=') ? `${prefix}${trimmed}` : trimmed);
      };

      pushIfText(systemParts, nodeOptions.system ?? nodeOptions.systemMessage ?? params.system ?? params.systemMessage);

      const collectMessageEntries = (list: unknown): void => {
        if (!Array.isArray(list)) return;
        for (const entry of list) {
          if (!isRecord(entry)) continue;
          const rawRole = typeof entry.role === 'string'
            ? entry.role.toLowerCase()
            : typeof entry.type === 'string'
              ? entry.type.toLowerCase()
              : 'user';
          const content = entry.content ?? entry.message ?? entry.text;
          if (rawRole === 'system' || rawRole.includes('system')) {
            pushIfText(systemParts, content);
          } else if (rawRole === 'assistant' || rawRole.includes('ai')) {
            pushIfText(userParts, content, 'Assistant: ');
          } else {
            pushIfText(userParts, content);
          }
        }
      };

      if (isRecord(params.messages)) {
        collectMessageEntries(params.messages.values);
        collectMessageEntries(params.messages.messageValues);
      }
      if (isRecord(params.prompt)) {
        collectMessageEntries(params.prompt.messages);
      } else {
        pushIfText(userParts, params.prompt);
      }
      if (isRecord(params.responses)) {
        collectMessageEntries(params.responses.values);
      }
      pushIfText(userParts, params.text);
      pushIfText(userParts, params.input);

      const compileLlmTextParts = (
        parts: readonly string[],
        maxChars: number,
      ):
        | { readonly ok: true; readonly value: string | RecordValue }
        | { readonly ok: false; readonly reason: 'secret' | 'too_long' | 'unsupported' } => {
        for (const part of parts) {
          if (!part.startsWith('=') && contentHoldsRawSecret(part)) {
            return { ok: false, reason: 'secret' };
          }
        }
        if (parts.every(part => !part.startsWith('='))) {
          const joined = parts.join('\n\n');
          if (contentHoldsRawSecret(joined)) return { ok: false, reason: 'secret' };
          if ([...joined].length > maxChars) return { ok: false, reason: 'too_long' };
          return { ok: true, value: joined };
        }
        const segments: Array<{ readonly kind: 'expr'; readonly expr: string } | { readonly kind: 'lit'; readonly lit: string }> = [];
        for (const part of parts) {
          if (part.startsWith('=')) {
            const translated = translateExpressionValue(part, nodeId);
            if (valueHoldsRawSecret(translated)) return { ok: false, reason: 'secret' };
            if (isRecord(translated) && typeof translated.$expr === 'string') {
              segments.push({ kind: 'expr', expr: translated.$expr });
            } else {
              return { ok: false, reason: 'unsupported' };
            }
          } else {
            segments.push({ kind: 'lit', lit: part });
          }
        }
        if (segments.length === 1) {
          const only = segments[0]!;
          if (only.kind === 'expr') return { ok: true, value: { $expr: only.expr } };
          if ([...only.lit].length > maxChars) return { ok: false, reason: 'too_long' };
          return { ok: true, value: only.lit };
        }
        const concatArgs: string[] = [];
        for (let idx = 0; idx < segments.length; idx++) {
          if (idx > 0) concatArgs.push(kernelStringLiteral('\n\n'));
          const seg = segments[idx]!;
          concatArgs.push(seg.kind === 'expr' ? seg.expr : kernelStringLiteral(seg.lit));
        }
        const combinedExpr = `concat(${concatArgs.join(', ')})`;
        try {
          parseKernelExpr(combinedExpr);
        } catch {
          return { ok: false, reason: 'unsupported' };
        }
        return { ok: true, value: { $expr: combinedExpr } };
      };

      let systemValue: string | RecordValue | undefined;
      if (systemParts.length > 0) {
        const compiledSystem = compileLlmTextParts(systemParts, LLM_NODE_LIMITS.maxSystemChars);
        if (!compiledSystem.ok) {
          if (compiledSystem.reason === 'secret') {
            strippedCredentials += 1;
            pushImportError(
              'N8N_LLM_SECRET_IN_INSTRUCTIONS',
              `$.nodes.${nodeId}.system`,
              `LLM node "${rawNode.name}" system prompt contains a raw credential; it was replaced with a noop placeholder and disconnected. Remove the secret and store it in Archway Connect.`,
              rawNode.name,
              nodeId,
            );
          } else if (compiledSystem.reason === 'too_long') {
            pushImportError(
              'N8N_LLM_INSTRUCTIONS_TOO_LONG',
              `$.nodes.${nodeId}.system`,
              `LLM node "${rawNode.name}" system prompt exceeds ${LLM_NODE_LIMITS.maxSystemChars} characters; it was replaced with a noop placeholder and disconnected.`,
              rawNode.name,
              nodeId,
            );
          } else {
            pushImportError(
              'N8N_LLM_PROMPT_UNSUPPORTED',
              `$.nodes.${nodeId}.system`,
              `LLM node "${rawNode.name}" uses a dynamic system prompt that could not be translated; it was replaced with a noop placeholder and disconnected.`,
              rawNode.name,
              nodeId,
            );
          }
          mappedNodes -= 1;
          fallbackNodes += 1;
          severedNodeIds.add(nodeId);
          convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, `llm_system_${compiledSystem.reason}`));
          continue;
        }
        systemValue = compiledSystem.value;
      }

      let instructionsValue: string | RecordValue;
      let dynamicInput: RecordValue | undefined;
      if (userParts.length > 0) {
        const compiledPrompt = compileLlmTextParts(userParts, LLM_NODE_LIMITS.maxInstructionChars);
        if (!compiledPrompt.ok) {
          if (compiledPrompt.reason === 'secret') {
            strippedCredentials += 1;
            pushImportError(
              'N8N_LLM_SECRET_IN_INSTRUCTIONS',
              `$.nodes.${nodeId}.instructions`,
              `LLM node "${rawNode.name}" prompt contains a raw credential; it was replaced with a noop placeholder and disconnected. Remove the secret and store it in Archway Connect.`,
              rawNode.name,
              nodeId,
            );
          } else if (compiledPrompt.reason === 'too_long') {
            pushImportError(
              'N8N_LLM_INSTRUCTIONS_TOO_LONG',
              `$.nodes.${nodeId}.instructions`,
              `LLM node "${rawNode.name}" prompt exceeds ${LLM_NODE_LIMITS.maxInstructionChars} characters; it was replaced with a noop placeholder and disconnected.`,
              rawNode.name,
              nodeId,
            );
          } else {
            pushImportError(
              'N8N_LLM_PROMPT_UNSUPPORTED',
              `$.nodes.${nodeId}.instructions`,
              `LLM node "${rawNode.name}" prompt expression could not be translated; it was replaced with a noop placeholder and disconnected.`,
              rawNode.name,
              nodeId,
            );
          }
          mappedNodes -= 1;
          fallbackNodes += 1;
          severedNodeIds.add(nodeId);
          convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, `llm_prompt_${compiledPrompt.reason}`));
          continue;
        }
        instructionsValue = compiledPrompt.value;
      } else {
        const sourceId = resolveDataSourceId((incomingFrom.get(nodeId) ?? [])[0]);
        const autoPath = trigger.type === 'chat' && sourceId === triggerId ? 'chatInput' : '';
        const autoExpr = resolveSourceExpr(sourceId, autoPath, undefined, nodeId);
        if (autoExpr !== null) {
          dynamicInput = { $expr: autoExpr };
        }
        instructionsValue = 'Respond to the provided input.';
      }

      const schemaPlan = llmKind === 'chainllm' ? planAgentOutputSchema(sub.parsers) : { schema: null, unsupported: false };
      const parsedSchema = schemaPlan.schema;
      if (schemaPlan.unsupported) {
        pushImportError(
          'N8N_LLM_OUTPUT_SCHEMA_UNSUPPORTED',
          `$.nodes.${nodeId}.outputSchema`,
          `LLM node "${rawNode.name}" output parser schema is not valid JSON or uses unsupported keywords; rewrite it with plain types, properties and required.`,
          rawNode.name,
          nodeId,
        );
      }
      if (schemaPlan.invalid === true || schemaPlan.patternUnsafe === true || schemaPlan.keyUnsupported === true || schemaPlan.tooLarge === true) {
        pushImportError(
          'N8N_LLM_OUTPUT_SCHEMA_UNSUPPORTED',
          `$.nodes.${nodeId}.outputSchema`,
          `LLM node "${rawNode.name}" output parser schema is incompatible with Archway Flows schema constraints; it was replaced with a noop placeholder and disconnected.`,
          rawNode.name,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        severedNodeIds.add(nodeId);
        convertedNodes.push(buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'llm_output_schema_unsupported'));
        continue;
      }

      converted = {
        id: nodeId,
        type: 'llm',
        title: rawNode.name,
        provider,
        model,
        ...(endpointUrl !== undefined ? { endpointUrl } : {}),
        instructions: instructionsValue,
        ...(systemValue !== undefined ? { system: systemValue } : {}),
        ...(dynamicInput !== undefined ? { input: dynamicInput } : {}),
        ...(temperature === null ? {} : { temperature }),
        ...(maxTokens === null ? {} : { maxTokens: Math.floor(maxTokens) }),
        ...(parsedSchema ? { outputSchema: parsedSchema } : {}),
        sideEffects: 'none',
      };
    } else {
      const saasSpec = resolveSaasSpec(lower, params);
      const descriptor = saasSpec ? resolveSaasDescriptor(options.toolDescriptors, saasSpec) : undefined;
      const droppedSaasParams = saasSpec ? detectDroppedSaasParameters(saasSpec, params) : [];
      const rawOperation = typeof params.operation === 'string' ? params.operation.trim() : '';
      const isCollectionSaasOp =
        saasSpec?.returnsCollection === true ||
        rawOperation === 'getAll' ||
        rawOperation === 'list' ||
        (descriptor !== undefined && (descriptor.name.includes('_list_') || descriptor.name.endsWith('_list')));
      if (isCollectionSaasOp) {
        collectionSaasNodes.set(nodeId, {
          sourceName: rawNode.name,
          toolName: descriptor?.name ?? saasSpec?.tool ?? rawNode.type,
          ...(saasSpec?.collectionField ? { collectionField: saasSpec.collectionField } : {}),
        });
      }
      if (saasSpec && descriptor) {
        const isShopifyWebhookTrigger = trigger.type === 'webhook' && trigger.provider === 'shopify';
        const coerceConnectToolStringArg = (argKey: string, value: unknown): unknown => {
          if (!expectsStringToolParam(descriptor, argKey)) return value;
          if (typeof value === 'number' && Number.isFinite(value)) return String(value);
          if (!isRecord(value) || typeof value.$expr !== 'string') return value;
          const expr = value.$expr.trim();
          let parsed: ReturnType<typeof parseKernelExpr>;
          try {
            parsed = parseKernelExpr(expr);
          } catch {
            return value;
          }
          const root = parsed.root;
          if (
            root.kind === 'concat' ||
            (root.kind === 'unary' && (root.fn === 'str' || root.fn === 'lower' || root.fn === 'upper')) ||
            (root.kind === 'literal' && typeof root.value === 'string')
          ) {
            return value;
          }
          let coercedExpr: string | null = null;
          if (root.kind === 'path') {
            if (
              isShopifyWebhookTrigger &&
              expr === 'trigger.payload.id' &&
              (descriptor.name.startsWith('shopify_') ||
                argKey === 'order_id' ||
                argKey === 'customer_id' ||
                argKey === 'product_id')
            ) {
              coercedExpr = 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))';
            } else {
              const originalHttpPath =
                root.segments[0] === 'steps' && root.segments.length >= 2
                  ? httpExtractOriginalPath.get(root.segments[1]!)
                  : undefined;
              const effectiveSegments = originalHttpPath ? originalHttpPath.split('.') : root.segments;
              if (isPotentiallyNumericFieldPath(effectiveSegments)) {
                const isGuaranteedStringStepField =
                  originalHttpPath === undefined &&
                  root.segments[0] === 'steps' &&
                  root.segments[2] === 'output' &&
                  root.segments.length >= 4 &&
                  (() => {
                    const meta = connectToolMetaById.get(root.segments[1]!);
                    const outSchema = meta && isRecord(meta.descriptor.outputSchema) ? meta.descriptor.outputSchema : null;
                    return outSchema !== null && outputPathGuaranteedString(outSchema, root.segments.slice(3).join('.'));
                  })();
                if (!isGuaranteedStringStepField) {
                  coercedExpr = `str(${expr})`;
                }
              }
            }
          } else if (
            (root.kind === 'literal' && typeof root.value === 'number') ||
            (root.kind === 'unary' && (root.fn === 'int' || root.fn === 'len')) ||
            (root.kind === 'call' &&
              (root.fn === 'add' ||
                root.fn === 'sub' ||
                root.fn === 'mul' ||
                root.fn === 'div' ||
                root.fn === 'round' ||
                root.fn === 'parse_float'))
          ) {
            coercedExpr = `str(${expr})`;
          }
          if (coercedExpr !== null) {
            try {
              parseKernelExpr(coercedExpr);
              return { $expr: coercedExpr };
            } catch {
              return value;
            }
          }
          return value;
        };
        const rawArgs = saasSpec.extractArgs(params);
        const mappedArgs: RecordValue = {};
        for (const [argKey, rawArgVal] of Object.entries(rawArgs)) {
          if (FORBIDDEN_KEYS.has(argKey)) continue;
          const translatedArg = translateJsonValueTree(rawArgVal, nodeId);
          if (isSecretField(argKey, translatedArg)) {
            strippedCredentials += 1;
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED',
              message: `Stripped sensitive argument "${safeLabel(argKey)}" on "${rawNode.name}".`,
            });
            continue;
          }
          mappedArgs[argKey] = coerceConnectToolStringArg(argKey, translatedArg);
        }
        const sideEffects: 'none' | 'idempotent' | 'non_idempotent' =
          descriptor.readOnly === true ||
          (descriptor.readOnly === undefined &&
            (descriptor.sideEffects === 'none' || descriptor.annotations?.readOnlyHint === true))
            ? 'none'
            : (descriptor.idempotent === true ||
                  (descriptor.idempotent === undefined &&
                    (descriptor.sideEffects === 'idempotent' ||
                      (descriptor.sideEffects === undefined && descriptor.annotations?.idempotentHint === true)))) &&
                descriptor.nonIdempotent !== true &&
                descriptor.sideEffects !== 'non_idempotent'
              ? 'idempotent'
              : 'non_idempotent';
        if (sideEffects === 'non_idempotent' && loopDepthOf(nodeId) >= 2) {
          pushImportError(
            'N8N_NESTED_LOOP_WRITE_UNSUPPORTED',
            `$.nodes.${nodeId}.idempotencyKey`,
            `Connect tool write "${rawNode.name}" runs inside nested Split In Batches loops where inner loop.index collides across outer iterations; it was replaced with a noop placeholder.`,
            rawNode.name,
            nodeId,
          );
          fallbackNodes += 1;
          severedNodeIds.add(nodeId);
          converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, 'nested_loop_write_unsupported');
        } else {
          mappedNodes += 1;
          const identityRef = skipPayloadDigest
            ? HTTP_WRITE_IDENTITY_FIELDS
            : `steps.${(payloadDigestId ??= toSafeNodeId('idempotency_digest', usedIds))}.output.digest, ${HTTP_WRITE_IDENTITY_FIELDS}`;
          converted = {
            id: nodeId,
            type: 'connect_tool',
            title: rawNode.name,
            tool: descriptor.name,
            schemaHash: descriptor.schemaHash,
            args: mappedArgs,
            sideEffects,
            ...(sideEffects === 'non_idempotent'
              ? {
                  idempotencyKey: {
                    $expr: loopOfNode.has(nodeId)
                      ? `concat('${slug}:${nodeId}:', coalesce(${identityRef}), ':', loop.index)`
                      : `concat('${slug}:${nodeId}:', coalesce(${identityRef}))`,
                  },
                }
              : {}),
          };
          if (droppedSaasParams.length > 0) {
            const droppedList = droppedSaasParams.map(safeLabel).join(', ');
            const reason = `Node "${rawNode.name}" (${descriptor.name}) dropped unsupported source parameter(s): ${droppedList}; review pagination/filter behavior before activation.`;
            markManualReview(converted, nodeId, reason);
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_PARAMETER_DROPPED',
              message: reason,
            });
          }
        }
      } else {
        fallbackNodes += 1;
        const suggested = saasSpec?.tool ?? own(SAAS_CONNECT_SUGGESTIONS, lower);
        const placeholderReason = suggested
          ? `Missing Connect tool descriptor for "${suggested}"; pass toolDescriptors or replace with Connect tool "${suggested}".`
          : `Unsupported n8n node type "${rawNode.type}" has no direct Archway Flows mapping.`;
        if (options.strictUnmappedSaas === true && suggested) {
          pushImportError(
            'N8N_SAAS_DESCRIPTOR_REQUIRED',
            `$.nodes.${nodeId}`,
            `SaaS action "${rawNode.name}" (${rawNode.type}) requires Connect tool descriptor "${suggested}" in toolDescriptors to import as a live connect_tool step.`,
            rawNode.name,
            nodeId,
          );
          severedNodeIds.add(nodeId);
          converted = buildMigrationPlaceholderNode(nodeId, rawNode.name, rawNode.type, placeholderReason, {
            suggestedConnectTool: suggested,
          });
        } else {
          warnings.push({
            nodeName: rawNode.name,
            nodeId,
            code: 'N8N_UNSUPPORTED_NODE',
            message: suggested
              ? `Node "${rawNode.name}" (${rawNode.type}) converted to migration placeholder. Replace with Connect tool "${suggested}".`
              : `Node "${rawNode.name}" (${rawNode.type}) has no direct mapping and was converted to a migration placeholder.`,
            ...(suggested ? { suggestedConnectTool: suggested } : {}),
          });
          if (droppedSaasParams.length > 0) {
            const droppedList = droppedSaasParams.map(safeLabel).join(', ');
            warnings.push({
              nodeName: rawNode.name,
              nodeId,
              code: 'N8N_PARAMETER_DROPPED',
              message: `Node "${rawNode.name}" (${suggested ?? rawNode.type}) has unsupported source parameter(s) that cannot be reproduced automatically: ${droppedList}.`,
            });
          }
          converted = buildMigrationPlaceholderNode(
            nodeId,
            rawNode.name,
            rawNode.type,
            placeholderReason,
            suggested ? { suggestedConnectTool: suggested } : undefined,
          );
        }
      }
    }

    convertedNodes.push(converted);
    const autoLoopPlan = autoSplitLoopByArraySource.get(nodeId);
    if (autoLoopPlan && !severedNodeIds.has(nodeId)) {
      const upstreamBound = upstreamItemBound(autoLoopPlan.arraySourceId);
      const loopMaxItems = Number.isFinite(upstreamBound)
        ? Math.max(1, Math.min(MAX_LOOP_ITEMS, Math.trunc(upstreamBound)))
        : MAX_LOOP_ITEMS;
      convertedNodes.push({
        id: autoLoopPlan.loopId,
        type: 'for_each',
        title: `For Each (${safeLabel(autoLoopPlan.splitTitle)})`,
        items: { $expr: `steps.${autoLoopPlan.arraySourceId}.output` },
        maxItems: loopMaxItems,
        maxConcurrency: 1,
        batchSize: Math.min(25, loopMaxItems),
      });
      const sourcePos = positions[autoLoopPlan.arraySourceId];
      if (sourcePos) {
        positions[autoLoopPlan.loopId] = { x: sourcePos.x + 120, y: sourcePos.y };
      }
      const note = `Compiled implicit n8n per-item fan-out from Split Out "${safeLabel(autoLoopPlan.splitTitle)}" over steps.${autoLoopPlan.arraySourceId}.output into explicit for_each loop "${autoLoopPlan.loopId}" wrapping ${autoLoopPlan.chainIds.join(' -> ')} with explicit loop.item bindings.`;
      notes.push(note);
      warnings.push({
        nodeName: safeLabel(autoLoopPlan.splitTitle),
        nodeId: autoLoopPlan.loopId,
        code: 'N8N_SPLIT_OUT_AUTO_LOOPED',
        message: note,
      });
    }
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
    convertedNodes[index] = buildMigrationPlaceholderNode(
      consumerId,
      convertedNodes[index]!.title,
      rawTypeById.get(consumerId) ?? String(convertedNodes[index]!.type ?? 'unknown'),
      'split_in_batches_done_unsupported',
    );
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
      convertedNodes[index] = buildMigrationPlaceholderNode(
        nodeId,
        node.title,
        rawTypeById.get(nodeId) ?? String(node.type ?? 'unknown'),
        'wait_exceeds_idempotency_window',
      );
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

  if (pendingManualReviewReasons.size > 0) {
    const convertedById = new Map<string, RecordValue>(convertedNodes.map(node => [String(node.id), node]));
    for (const [targetId, reasons] of pendingManualReviewReasons) {
      if (targetId === 'trigger' || targetId === triggerId) {
        for (const reason of reasons) {
          markTriggerManualReview(trigger, reason);
        }
        continue;
      }
      const targetNode = convertedById.get(targetId);
      if (!targetNode || isMigrationPlaceholderNode(targetNode)) continue;
      for (const reason of reasons) {
        markManualReview(targetNode, targetId, reason);
      }
    }
  }

  if (sourceSplitOutNodeIds.size > 0) {
    const convertedById = new Map<string, RecordValue>(convertedNodes.map(node => [String(node.id), node]));
    const arrayPassthroughTypes = new Set(['limit', 'sort', 'dedupe']);
    const arrayConsumingTypes = new Set(['for_each', 'aggregate', 'compare_datasets', 'split_out']);
    const flaggedFanoutPairs = new Set<string>();
    for (const splitId of sourceSplitOutNodeIds) {
      const splitNode = convertedById.get(splitId);
      if (!splitNode || splitNode.type !== 'split_out') continue;
      const splitScope = loopOfNode.get(splitId);
      const splitTitle = String(splitNode.title ?? splitId);
      const visited = new Set<string>([splitId]);
      const queue: string[] = [splitId];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const edge of edges) {
          if (edge.from !== current) continue;
          const targetId = edge.to;
          if (visited.has(targetId)) continue;
          visited.add(targetId);
          if (rejectedLoopIds.has(targetId)) continue;
          const targetNode = convertedById.get(targetId);
          if (!targetNode) continue;
          if (loopOfNode.get(targetId) !== splitScope) continue;
          const targetType = String(targetNode.type);
          if (arrayConsumingTypes.has(targetType)) continue;
          if (arrayPassthroughTypes.has(targetType)) {
            queue.push(targetId);
            continue;
          }
          if (targetType === 'code' && !perItemCodeNodeIds.has(targetId)) continue;
          if (targetType === 'noop' && !isMigrationPlaceholderNode(targetNode)) continue;
          const pairKey = `${splitId}->${targetId}`;
          if (flaggedFanoutPairs.has(pairKey)) continue;
          flaggedFanoutPairs.add(pairKey);
          const targetTitle = String(targetNode.title ?? targetId);
          const fanoutReason = `Split Out "${splitTitle}" feeds "${targetTitle}" directly without a for_each loop; wrap in a for_each node over steps.${splitId}.output before activation.`;
          markManualReview(targetNode, targetId, fanoutReason);
          warnings.push({
            nodeName: targetTitle,
            nodeId: targetId,
            code: 'N8N_SPLIT_OUT_IMPLICIT_FANOUT',
            message: `Split Out "${splitTitle}" feeds "${targetTitle}" directly without a for_each loop; n8n fans out per item implicitly whereas Archway Flows passes steps.${splitId}.output explicitly as an array. Wrap "${targetTitle}" in a for_each node over steps.${splitId}.output before activation.`,
          });
        }
      }
    }
  }

  if (collectionSaasNodes.size > 0) {
    const convertedById = new Map<string, RecordValue>(convertedNodes.map(node => [String(node.id), node]));
    const collectionBarrierTypes = new Set(['for_each', 'split_out', 'aggregate', 'compare_datasets']);
    const flaggedCardinalityPairs = new Set<string>();
    for (const [colId, colInfo] of collectionSaasNodes) {
      const colNode = convertedById.get(colId);
      if (!colNode) continue;
      const colScope = loopOfNode.get(colId);
      const envelopeKeys = new Set(COLLECTION_ENVELOPE_FIELDS);
      if (colInfo.collectionField) envelopeKeys.add(colInfo.collectionField);
      const visited = new Set<string>([colId]);
      const queue: string[] = [colId];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const edge of edges) {
          if (edge.from !== current) continue;
          const targetId = edge.to;
          if (visited.has(targetId)) continue;
          visited.add(targetId);
          if (rejectedLoopIds.has(targetId)) continue;
          const targetNode = convertedById.get(targetId);
          if (!targetNode) continue;
          if (loopOfNode.get(targetId) !== colScope) continue;
          const targetType = String(targetNode.type);
          if (collectionBarrierTypes.has(targetType)) continue;

          const scalarFields = new Set<string>();
          for (const fieldName of collectStepOutputFieldAccesses(targetNode, colId)) {
            if (!envelopeKeys.has(fieldName)) scalarFields.add(fieldName);
          }
          const rawTarget = rawActionById.get(targetId);
          if (rawTarget) {
            const directIncoming = incomingFrom.get(targetId) ?? [];
            const primaryUpstream = resolveDataSourceId(directIncoming[0]);
            const includeDirectJson = primaryUpstream === colId || directIncoming.includes(colId);
            for (const fieldName of collectRawN8nJsonFieldAccesses(rawTarget.parameters, colInfo.sourceName, includeDirectJson)) {
              if (!envelopeKeys.has(fieldName)) scalarFields.add(fieldName);
            }
          }

          if (scalarFields.size > 0) {
            const pairKey = `${colId}->${targetId}`;
            if (!flaggedCardinalityPairs.has(pairKey)) {
              flaggedCardinalityPairs.add(pairKey);
              const targetTitle = String(targetNode.title ?? targetId);
              const fieldList = [...scalarFields].sort().slice(0, 6).join(', ');
              const collectionRef = colInfo.collectionField
                ? `steps.${colId}.output.${colInfo.collectionField}`
                : `steps.${colId}.output`;
              const reason = `Collection step "${colInfo.sourceName}" (${colInfo.toolName}) returns a collection, but downstream step "${targetTitle}" references scalar item field(s) (${fieldList}) without an intervening split_out or for_each loop over ${collectionRef}.`;
              if (!isMigrationPlaceholderNode(targetNode)) {
                markManualReview(targetNode, targetId, reason);
              }
              warnings.push({
                nodeName: targetTitle,
                nodeId: targetId,
                code: 'N8N_COLLECTION_CARDINALITY_MISMATCH',
                message: reason,
              });
            }
          }
          queue.push(targetId);
        }
      }
    }
  }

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

  for (const [consumerId, plan] of exprHelpers) {
    if (plan.fields.length === 0) continue;
    const consumerNode = convertedNodes.find(node => String(node.id) === consumerId);
    if (!consumerNode || consumerNode.type === 'merge') continue;
    if (!JSON.stringify(consumerNode).includes(`steps.${plan.helperId}.output.`)) continue;
    const incomingToConsumer = edges.filter(edge => edge.to === consumerId);
    if (incomingToConsumer.length === 0) continue;
    for (const edge of incomingToConsumer) edge.to = plan.helperId;
    const helperLines: string[] = ['export default function run(input) {'];
    if (plan.usesDate) {
      helperLines.push(
        "  const __resolveNow = raw => (typeof raw === 'string' && raw.trim() ? raw.trim() : '1970-01-01T00:00:00.000Z');",
        '  const __mkDate = iso => ({',
        '    toISO: () => iso,',
        '    toISODate: () => iso.slice(0, 10),',
        '    toMillis: () => Date.parse(iso),',
        '    toSeconds: () => Math.floor(Date.parse(iso) / 1000),',
        '    toString: () => iso,',
        '    valueOf: () => iso,',
        '  });',
      );
    }
    if (plan.usesStr) {
      helperLines.push(
        "  const __str = v => (v === null || v === undefined ? '' : typeof v === 'object' && typeof v.toISO === 'function' ? v.toISO() : typeof v === 'object' ? JSON.stringify(v) : String(v));",
      );
    }
    helperLines.push(
      '  const __out = v => (v === undefined ? null : v !== null && typeof v === \'object\' && typeof v.toISO === \'function\' ? v.toISO() : v);',
      '  return {',
      ...plan.fields.map(field => `    ${JSON.stringify(field.key)}: __out(${field.jsExpr}),`),
      '  };',
      '}',
    );
    convertedNodes.push({
      id: plan.helperId,
      type: 'code',
      title: `Evaluate expressions for ${String(consumerNode.title ?? consumerId)}`,
      language: 'javascript',
      code: helperLines.join('\n'),
      input: plan.bindings,
      limits: DIGEST_CODE_LIMITS,
      sideEffects: 'none',
    });
    edges.push({ from: plan.helperId, port: 'out', to: consumerId });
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
    convertedNodes[convertedNodes.indexOf(loopNode)] = buildMigrationPlaceholderNode(
      loopId,
      loopNode.title,
      rawTypeById.get(loopId) ?? 'n8n-nodes-base.splitInBatches',
      'split_in_batches_body_too_large',
    );
  }
  if (rejectedLoopIds.size > rejectedBeforeSizing) pruneUnreachable();

  {
    const convertedById = new Map<string, RecordValue>(convertedNodes.map(node => [String(node.id), node]));
    const warningMessageByNodeId = new Map<string, string>();
    for (const w of warnings) {
      if (w.nodeId && !warningMessageByNodeId.has(w.nodeId)) {
        warningMessageByNodeId.set(w.nodeId, w.message);
      }
    }
    for (const reviewId of manualReviewNodeIds) {
      if (reviewId === 'trigger' || reviewId === triggerId) {
        if (trigger.manualReviewRequired !== true) {
          stampTriggerManualReview(
            trigger,
            warningMessageByNodeId.get(triggerId) ?? 'Trigger requires manual review before activation.',
          );
        }
        continue;
      }
      const node = convertedById.get(reviewId);
      if (!node || isMigrationPlaceholderNode(node)) continue;
      const cfg = isRecord(node.config) ? node.config : null;
      if (node.manualReviewRequired !== true || cfg?.manualReviewRequired !== true) {
        markManualReview(
          node,
          reviewId,
          typeof node.manualReviewReason === 'string' && node.manualReviewReason.trim().length > 0
            ? node.manualReviewReason
            : (warningMessageByNodeId.get(reviewId) ?? 'Step requires manual review before activation.'),
        );
      }
    }
  }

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

  const finalNodesList = Array.isArray(definition.nodes) ? (definition.nodes as RecordValue[]) : [];
  const finalNodeById = new Map<string, RecordValue>(
    finalNodesList.filter(isRecord).map(node => [String(node.id), node]),
  );
  const unresolvedPlaceholderIds = finalNodesList
    .filter(node => isRecord(node) && isMigrationPlaceholderNode(node))
    .map(node => String(node.id));
  const liveNodeIds = new Set(finalNodeById.keys());
  const finalManualReviewNodeIds = [...manualReviewNodeIds].filter(id => liveNodeIds.has(id) || id === 'trigger');
  const finalManualReviewSet = new Set(finalManualReviewNodeIds);
  const migrationStatus: N8nMigrationStatus = !validation.ok
    ? 'blocked'
    : unresolvedPlaceholderIds.length > 0 || finalManualReviewNodeIds.length > 0
      ? 'partial'
      : 'complete';

  const warningByNodeId = new Map<string, N8nImportWarning>();
  for (const w of warnings) {
    if (w.nodeId && !warningByNodeId.has(w.nodeId)) {
      warningByNodeId.set(w.nodeId, w);
    }
  }
  const triggerHasImportError = importErrorFindings.some(f => f.path === '$.trigger' || f.path.startsWith('$.trigger.'));

  const stepDiffs: N8nMigrationStepDiff[] = [];
  for (const rawNode of rawNodes) {
    const sourceNodeName = rawNode.name;
    const sourceNodeType = rawNode.type.slice(0, 160);
    if (triggerRaw !== null && rawNode === triggerRaw) {
      const trigWarn = warningByNodeId.get(triggerId);
      const status: N8nMigrationStepDiffStatus =
        triggerHasImportError || finalManualReviewSet.has('trigger') || finalManualReviewSet.has(triggerId)
          ? 'manual_review'
          : 'translated';
      stepDiffs.push({
        sourceName: sourceNodeName,
        sourceType: sourceNodeType,
        translatedId: triggerId,
        translatedType: String(trigger.type),
        status,
        ...(trigWarn ? { note: trigWarn.message } : {}),
      });
      continue;
    }
    if (isTriggerNodeType(rawNode.type)) {
      stepDiffs.push({
        sourceName: sourceNodeName,
        sourceType: sourceNodeType,
        translatedId: null,
        translatedType: null,
        status: 'dropped',
        note: rawNode.disabled === true
          ? 'Disabled n8n trigger could not be imported as an active trigger.'
          : 'Secondary trigger ignored; split secondary triggers into separate Flows.',
      });
      continue;
    }
    if (consumedAiNames.has(rawNode.name)) {
      const lineage = new Set<string>();
      let ownerName = rawNode.name;
      while (aiParentByName.has(ownerName) && !lineage.has(ownerName)) {
        lineage.add(ownerName);
        ownerName = aiParentByName.get(ownerName)!;
      }
      const ownerId = nameToId.get(ownerName);
      const ownerNode = ownerId ? finalNodeById.get(ownerId) : undefined;
      if (rawNode.disabled === true || !ownerId || !ownerNode) {
        stepDiffs.push({
          sourceName: sourceNodeName,
          sourceType: sourceNodeType,
          translatedId: null,
          translatedType: null,
          status: 'dropped',
          note: rawNode.disabled === true
            ? 'Disabled AI sub-node was not wired into its parent node.'
            : 'Parent AI node was not imported.',
        });
      } else {
        stepDiffs.push({
          sourceName: sourceNodeName,
          sourceType: sourceNodeType,
          translatedId: ownerId,
          translatedType: String(ownerNode.type),
          status: 'translated',
          note: `Folded into parent ${String(ownerNode.type)} node "${ownerId}".`,
        });
      }
      continue;
    }

    const nodeId = nameToId.get(rawNode.name);
    const finalNode = nodeId ? finalNodeById.get(nodeId) : undefined;
    if (!nodeId || !finalNode) {
      const droppedWarn = nodeId ? warningByNodeId.get(nodeId) : undefined;
      stepDiffs.push({
        sourceName: sourceNodeName,
        sourceType: sourceNodeType,
        translatedId: null,
        translatedType: null,
        status: 'dropped',
        note: droppedWarn?.message ?? 'Node was unreachable or pruned during import.',
      });
      continue;
    }
    if (isMigrationPlaceholderNode(finalNode)) {
      stepDiffs.push({
        sourceName: sourceNodeName,
        sourceType: sourceNodeType,
        translatedId: nodeId,
        translatedType: 'noop',
        status: 'placeholder',
        ...(typeof finalNode.placeholderReason === 'string' ? { note: finalNode.placeholderReason } : {}),
      });
      continue;
    }
    if (finalManualReviewSet.has(nodeId)) {
      const reason =
        typeof finalNode.manualReviewReason === 'string'
          ? finalNode.manualReviewReason
          : warningByNodeId.get(nodeId)?.message;
      stepDiffs.push({
        sourceName: sourceNodeName,
        sourceType: sourceNodeType,
        translatedId: nodeId,
        translatedType: String(finalNode.type),
        status: 'manual_review',
        ...(reason ? { note: reason } : {}),
      });
      continue;
    }
    if (rawNode.disabled === true) {
      stepDiffs.push({
        sourceName: sourceNodeName,
        sourceType: sourceNodeType,
        translatedId: nodeId,
        translatedType: String(finalNode.type),
        status: 'dropped',
        note: 'Disabled n8n node converted to noop so it will not execute.',
      });
      continue;
    }

    const autoLoopForMember = autoWrapLoopByMemberId.get(nodeId);
    const autoLoopForSplit = autoSplitLoopBySplitId.get(nodeId);
    const infoNote = autoLoopForMember
      ? `Wrapped inside explicit for_each loop "${autoLoopForMember.loopId}" over steps.${autoLoopForMember.arraySourceId}.output.`
      : autoLoopForSplit
        ? `Auto-compiled downstream linear chain (${autoLoopForSplit.chainIds.join(' -> ')}) into explicit for_each loop "${autoLoopForSplit.loopId}".`
        : warningByNodeId.get(nodeId)?.message;
    stepDiffs.push({
      sourceName: sourceNodeName,
      sourceType: sourceNodeType,
      translatedId: nodeId,
      translatedType: String(finalNode.type),
      status: 'translated',
      ...(infoNote ? { note: infoNote } : {}),
    });
  }

  const accountsRequiredSet = new Set<string>();
  const mappedAccountNodeIds = new Set<string>();
  for (const mapping of credentialMappings) {
    if (!mapping.required) continue;
    if (mapping.suggestedConnectProfile) {
      accountsRequiredSet.add(mapping.suggestedConnectProfile);
    }
    if (mapping.targetFlowNodeId) {
      mappedAccountNodeIds.add(mapping.targetFlowNodeId);
    }
  }
  const collectConnectProfilesFromSecrets = (value: unknown, depth = 0): void => {
    if (depth > 24 || value === null || typeof value !== 'object') return;
    if (isRecord(value) && typeof value.$secretRef === 'string') {
      const match = /^connect:([^/]+)\//.exec(value.$secretRef);
      if (match?.[1]) accountsRequiredSet.add(match[1]);
      return;
    }
    for (const child of Object.values(value)) collectConnectProfilesFromSecrets(child, depth + 1);
  };
  collectConnectProfilesFromSecrets(trigger);
  for (const node of finalNodesList) {
    if (!isRecord(node)) continue;
    collectConnectProfilesFromSecrets(node);
    const nodeId = String(node.id);
    const isAppNode = node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity';
    if (isAppNode && !mappedAccountNodeIds.has(nodeId)) {
      const profile =
        typeof node.connectProfileSlug === 'string' && node.connectProfileSlug.trim()
          ? node.connectProfileSlug.trim()
          : connectProfileSlug;
      accountsRequiredSet.add(profile);
    }
  }

  const assessmentStatus: N8nMigrationAssessmentStatus = !validation.ok
    ? 'blocked'
    : unresolvedPlaceholderIds.length > 0 || finalManualReviewNodeIds.length > 0
      ? 'needs_review'
      : 'ready';

  const migrationAssessment: N8nMigrationAssessment = {
    status: assessmentStatus,
    totalSteps: stepDiffs.length,
    translatedSteps: stepDiffs.filter(diff => diff.status === 'translated').length,
    unresolvedPlaceholderCount: unresolvedPlaceholderIds.length,
    manualReviewCount: finalManualReviewNodeIds.length,
    accountsRequired: [...accountsRequiredSet],
    activationBlocked: assessmentStatus !== 'ready',
    stepDiffs,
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
      notes,
      validation,
      migrationStatus,
      unresolvedPlaceholderIds,
      manualReviewNodeIds: finalManualReviewNodeIds,
      migrationAssessment,
    },
    credentialMappings,
  }).value;
  return { ok: validation.ok, definition, ...outcome };
}
