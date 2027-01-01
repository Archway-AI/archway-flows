import { findSchemaPatternIssue, formatSchemaPatternIssue, validFormInputSchema, type SchemaPatternOptions } from './form-schema.js';
import { scanRawSecrets } from './secret-scanner.js';
import type { FlowValidationFinding } from './validator.js';

export type ReentryPolicy = 'always' | 'once' | { readonly kind: 'cooldown'; readonly seconds: number };
export type NodeRunMode = 'live' | 'manual' | 'draft';

export interface BlobRef {
  readonly $blob: {
    readonly sha256: string;
    readonly contentType: string;
    readonly bytes: number;
    readonly filename?: string;
  };
}

export type LlmProviderKind = 'anthropic' | 'openai' | 'gemini' | 'openrouter' | 'gateway';

export interface LlmNodeConfig {
  readonly provider: LlmProviderKind;
  readonly model: string;
  readonly credentialRef: string;
  readonly endpointUrl?: string;
  readonly systemPrompt?: string;
  readonly maxTokens?: number;
  readonly maxCostUsd?: number;
  readonly temperature?: number;
  readonly responseSchema?: Record<string, unknown>;
}

export type FileTransformOperation =
  | 'csv_parse' | 'csv_generate' | 'xlsx_parse' | 'xml_parse'
  | 'pdf_extract_text' | 'json_to_csv' | 'blob_fetch' | 'blob_put';

export interface ConnectBindingDescriptor {
  readonly profileSlug: string;
  readonly displayName: string;
  readonly url: string;
  readonly authKind: string;
  readonly credentialRef?: string;
  readonly enabled: boolean;
  readonly status: 'connected' | 'degraded' | 'unreachable' | 'unauthorized' | 'unknown';
  readonly lastTestedAt?: string;
  readonly lastError?: string;
  readonly toolCount?: number;
}

export interface NodeAnalyticsSummary {
  readonly nodeId: string;
  readonly waiting: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly skipped: number;
  readonly avgDurationMs: number;
  readonly p95DurationMs: number;
}

export interface TriggerAnomalyReport {
  readonly detected: boolean;
  readonly severity: 'none' | 'warning' | 'critical';
  readonly baselineDailyAvg: number;
  readonly recentDailyAvg: number;
  readonly dropPercent: number;
  readonly message: string;
  readonly windowDays: number;
}

export interface FlowAnalyticsDailyPoint {
  readonly date: string;
  readonly runs: number;
  readonly succeeded: number;
  readonly failed: number;
}

export interface FlowAnalyticsResponse {
  readonly flowSlug: string;
  readonly windowDays: number;
  readonly totalRuns: number;
  readonly nodes: readonly NodeAnalyticsSummary[];
  readonly dailySeries: readonly FlowAnalyticsDailyPoint[];
  readonly anomaly: TriggerAnomalyReport;
}

export interface FlowAuditFinding {
  readonly id: string;
  readonly severity: 'info' | 'warning' | 'error';
  readonly code: string;
  readonly nodeId?: string;
  readonly message: string;
  readonly suggestion: string;
}

export interface FlowAuditReport {
  readonly flowSlug: string;
  readonly score: number;
  readonly findings: readonly FlowAuditFinding[];
  readonly checkedAt: string;
}

export interface FlowOverlapFinding {
  readonly triggerKind: string;
  readonly eventName: string;
  readonly flows: readonly string[];
  readonly severity: 'info' | 'warning';
  readonly reason: string;
}

export interface AgentOpsSummary {
  readonly windowDays: number;
  readonly runs: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly pendingApprovals: number;
  readonly totalTokens: number;
  readonly totalCostUsd: number;
  readonly avgTurns: number;
}

export interface BulkRunOperationResult {
  readonly operation: 'cancel' | 'retry' | 'resume';
  readonly requested: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly results: readonly { readonly runId: string; readonly ok: boolean; readonly error?: string }[];
}

export interface HistoricalBackfillRequest {
  readonly flowSlug: string;
  readonly from: string;
  readonly to: string;
  readonly eventName?: string;
  readonly maxEvents?: number;
  readonly dryRun?: boolean;
  readonly idempotencyKey: string;
}

export interface RecentTriggerEventSample {
  readonly eventId: string;
  readonly receivedAt: string;
  readonly eventName?: string;
  readonly payload: unknown;
  readonly matchedFilter: boolean;
  readonly runId?: string;
}

export const REENTRY_COOLDOWN_MIN_SECONDS = 60;
export const REENTRY_COOLDOWN_MAX_SECONDS = 31_536_000;
export const BLOB_MAX_BYTES = 52_428_800;
export const EMAIL_MAX_ATTACHMENT_BYTES = 26_214_400;
export const LLM_MAX_TOKENS = 128_000;
export const LLM_MAX_COST_USD = 50;
export const NODE_RUN_MODES: readonly NodeRunMode[] = ['live', 'manual', 'draft'];
export const LLM_PROVIDERS: readonly LlmProviderKind[] = ['anthropic', 'openai', 'gemini', 'openrouter', 'gateway'];
export const FILE_TRANSFORM_OPERATIONS: readonly FileTransformOperation[] = [
  'csv_parse', 'csv_generate', 'xlsx_parse', 'xml_parse', 'pdf_extract_text', 'json_to_csv', 'blob_fetch', 'blob_put',
];

const MAX_URL_CHARS = 2048;
const MAX_HOST_CHARS = 253;
const MAX_SCHEMA_BYTES = 32_768;
const MAX_SCHEMA_DEPTH = 12;
const MAX_SOURCE_DEPTH = 16;
const MAX_SOURCE_NODES = 4096;
const MAX_NODES = 200;
const MAX_CREDENTIAL_REF_TAIL = 161;
const FILE_OPTION_KEYS = ['delimiter', 'sheetName', 'headers', 'contentType', 'filename', 'maxRows'] as const;
const LLM_KEYS = ['provider', 'model', 'credentialRef', 'endpointUrl', 'systemPrompt', 'maxTokens', 'maxCostUsd', 'temperature', 'responseSchema'] as const;
const EMAIL_TRIGGER_FIELDS = ['toAddressPattern', 'fromAllowlist', 'includeAttachments', 'maxAttachmentBytes'] as const;
const RESERVED_TLDS: readonly string[] = ['internal', 'local', 'localhost'];
const SECRET_QUERY_PARAMS: readonly string[] = [
  'key', 'api_key', 'apikey', 'token', 'access_token', 'secret', 'password', 'passwd', 'sig', 'signature',
  'x-amz-signature', 'x-amz-credential', 'x-amz-security-token', 'x-goog-signature', 'auth', 'authorization',
];
const RESERVED_FILENAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const UNSAFE_CHAR = /[\u0000-\u001f\u007f-\u009f\ufeff\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u;
const UNSAFE_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f\ufeff\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u;
const PRINTABLE_ASCII = /^[!-~]*$/;
const DNS_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const MIME_PART = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const CONNECT_SECRET_KEY = /^[A-Za-z][A-Za-z0-9._/-]{0,127}$/;

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value);
const isExpression = (value: unknown): boolean => {
  if (!isObj(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === '$expr' && typeof value.$expr === 'string';
};
const intIn = (value: unknown, min: number, max: number): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0) && value >= min && value <= max;
const charCount = (value: string): number => [...value].length;
const cleanText = (value: string): boolean => !UNSAFE_CHAR.test(value);
const cleanToken = (value: string): boolean => !UNSAFE_OR_SPACE.test(value);
const asciiLower = (value: string): string => value.replace(/[A-Z]/g, c => c.toLowerCase());

export function isValidConnectSecretKey(key: string): boolean {
  return CONNECT_SECRET_KEY.test(key) && !key.includes('..') && !key.endsWith('/') && !key.includes('//');
}

function mimeToken(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 128) return false;
  const parts = value.split('/');
  return parts.length === 2 && parts.every(part => MIME_PART.test(part));
}

function safeFilename(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const length = charCount(value);
  if (length < 1 || length > 255 || /[/\\:]/.test(value) || !cleanText(value)) return false;
  if (/^[\s.]|[\s.]$/u.test(value)) return false;
  return !RESERVED_FILENAME.test(asciiLower((value.split('.')[0] ?? '').trimEnd()));
}

function publicHost(host: string): boolean {
  if (host.length > MAX_HOST_CHARS) return false;
  const labels = host.split('.');
  const tld = labels.pop() ?? '';
  return labels.length > 0 && labels.every(label => DNS_LABEL.test(label)) && DNS_LABEL.test(tld)
    && /^[A-Za-z]/.test(tld) && !RESERVED_TLDS.includes(asciiLower(tld));
}

function urlPort(port: string): boolean {
  return /^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65_535;
}

function queryValid(query: string): boolean {
  return query.split('&').every(param => {
    const eq = param.indexOf('=');
    const name = eq === -1 ? param : param.slice(0, eq);
    return /^[A-Za-z0-9_.-]{1,64}$/.test(name) && !SECRET_QUERY_PARAMS.includes(asciiLower(name));
  });
}

function httpsUrl(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > MAX_URL_CHARS || !PRINTABLE_ASCII.test(value) || /[\\#]/.test(value)) return false;
  if (!value.startsWith('https://')) return false;
  const rest = value.slice('https://'.length);
  const cut = rest.search(/[/?]/);
  const authority = cut === -1 ? rest : rest.slice(0, cut);
  const tail = cut === -1 ? '' : rest.slice(cut);
  const colon = authority.indexOf(':');
  const host = colon === -1 ? authority : authority.slice(0, colon);
  const port = colon === -1 ? undefined : authority.slice(colon + 1);
  if (!publicHost(host) || (port !== undefined && !urlPort(port))) return false;
  const question = tail.indexOf('?');
  return question === -1 || queryValid(tail.slice(question + 1));
}

function modelName(value: unknown): boolean {
  return typeof value === 'string' && MODEL_NAME.test(value) && scanRawSecrets(value).length === 0;
}

function connectCredentialRef(value: unknown, connectProfileSlug: string): boolean {
  if (typeof value !== 'string' || !value.startsWith('connect:')) return false;
  const rest = value.slice('connect:'.length);
  const slash = rest.indexOf('/');
  if (slash === -1) return false;
  const slug = connectProfileSlug.trim();
  return rest.length <= MAX_CREDENTIAL_REF_TAIL && slug !== '' && rest.slice(0, slash) === slug
    && isValidConnectSecretKey(rest.slice(slash + 1)) && scanRawSecrets(value).length === 0;
}

function envCredentialRef(value: unknown): boolean {
  if (typeof value !== 'string' || !value.startsWith('env:')) return false;
  const name = value.slice('env:'.length);
  return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) && scanRawSecrets(value).length === 0;
}

function sourceValid(value: unknown, depth: number, budget: { remaining: number }): boolean {
  if (depth > MAX_SOURCE_DEPTH || budget.remaining === 0) return false;
  budget.remaining -= 1;
  if (Array.isArray(value)) return value.every(item => sourceValid(item, depth + 1, budget));
  if (!isObj(value)) return true;
  if (Object.hasOwn(value, '$blob')) return isBlobRef(value);
  if (Object.hasOwn(value, '$expr')) return isExpression(value);
  return Object.values(value).every(child => sourceValid(child, depth + 1, budget));
}

export function isBlobRef(value: unknown): value is BlobRef {
  if (!isObj(value) || Object.keys(value).length !== 1 || !isObj(value.$blob)) return false;
  const inner = value.$blob;
  return Object.keys(inner).every(key => ['sha256', 'contentType', 'bytes', 'filename'].includes(key))
    && typeof inner.sha256 === 'string' && /^[0-9a-f]{64}$/.test(inner.sha256)
    && mimeToken(inner.contentType)
    && intIn(inner.bytes, 0, BLOB_MAX_BYTES)
    && (inner.filename === undefined || safeFilename(inner.filename));
}

export function isReentryPolicy(value: unknown): value is ReentryPolicy {
  if (value === 'always' || value === 'once') return true;
  return isObj(value) && Object.keys(value).length === 2 && value.kind === 'cooldown'
    && intIn(value.seconds, REENTRY_COOLDOWN_MIN_SECONDS, REENTRY_COOLDOWN_MAX_SECONDS);
}

export function isNodeRunMode(value: unknown): value is NodeRunMode {
  return typeof value === 'string' && (NODE_RUN_MODES as readonly string[]).includes(value);
}

export function resolveReentryPolicy(trigger: { readonly reentryPolicy?: ReentryPolicy }): ReentryPolicy {
  return trigger.reentryPolicy ?? 'always';
}

export function resolveRunMode(node: { readonly runMode?: NodeRunMode }): NodeRunMode {
  return node.runMode ?? 'live';
}

export function defaultFileTransformOutputMode(operation: FileTransformOperation): 'json' | 'blob' {
  return operation === 'csv_generate' || operation === 'blob_put' ? 'blob' : 'json';
}

function depthBounded(value: unknown, depth: number): boolean {
  if (depth > MAX_SCHEMA_DEPTH) return false;
  if (Array.isArray(value)) return value.every(item => depthBounded(item, depth + 1));
  if (!isObj(value)) return true;
  return Object.values(value).every(child => depthBounded(child, depth + 1));
}

function responseSchemaValid(schema: unknown, options: SchemaPatternOptions = {}): boolean {
  return depthBounded(schema, 0)
    && new TextEncoder().encode(JSON.stringify(schema)).byteLength <= MAX_SCHEMA_BYTES
    && validFormInputSchema(schema, 0, options);
}

function finiteIn(value: unknown, min: number, max: number, minOpen: boolean): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value <= max && (minOpen ? value > min : value >= min);
}

export function isLlmNodeConfig(
  value: unknown,
  connectProfileSlug: string,
  options: SchemaPatternOptions = {},
): value is LlmNodeConfig {
  return llmConfigFields(value, connectProfileSlug, options).length === 0;
}

function llmConfigFields(
  value: unknown,
  connectProfileSlug: string,
  options: SchemaPatternOptions = {},
  requireCredentialRef = true,
): string[] {
  if (!isObj(value)) return [''];
  const bad: string[] = [];
  if (Object.keys(value).some(key => !(LLM_KEYS as readonly string[]).includes(key))) bad.push('');
  if (typeof value.provider !== 'string' || !(LLM_PROVIDERS as readonly string[]).includes(value.provider)) bad.push('provider');
  if (!modelName(value.model)) bad.push('model');
  const credOk = value.credentialRef === undefined
    ? !requireCredentialRef
    : (connectCredentialRef(value.credentialRef, connectProfileSlug) || envCredentialRef(value.credentialRef));
  if (!credOk) bad.push('credentialRef');
  const endpointOk = value.provider === 'gateway' ? httpsUrl(value.endpointUrl) : value.endpointUrl === undefined;
  if (!endpointOk) bad.push('endpointUrl');
  if (value.systemPrompt !== undefined && (typeof value.systemPrompt !== 'string' || charCount(value.systemPrompt) > 16_000)) bad.push('systemPrompt');
  if (value.maxTokens !== undefined && !intIn(value.maxTokens, 1, LLM_MAX_TOKENS)) bad.push('maxTokens');
  if (value.maxCostUsd !== undefined && !finiteIn(value.maxCostUsd, 0, LLM_MAX_COST_USD, true)) bad.push('maxCostUsd');
  if (value.temperature !== undefined && !finiteIn(value.temperature, 0, 2, false)) bad.push('temperature');
  if (value.responseSchema !== undefined && !responseSchemaValid(value.responseSchema, options)) bad.push('responseSchema');
  return bad;
}

export function isFileTransformOption(key: string, value: unknown): boolean {
  return (FILE_OPTION_KEYS as readonly string[]).includes(key) && fileOptionValid(key, value);
}

export function isPublicHttpsUrl(value: unknown): value is string {
  return httpsUrl(value);
}

export function isFileTransformSource(value: unknown): boolean {
  return value !== null && value !== undefined && sourceValid(value, 0, { remaining: MAX_SOURCE_NODES });
}

function fileOptionValid(key: string, value: unknown): boolean {
  if (isExpression(value)) return true;
  const text = (min: number, max: number): boolean =>
    typeof value === 'string' && charCount(value) >= min && charCount(value) <= max && cleanText(value);
  switch (key) {
    case 'delimiter': return text(1, 1);
    case 'sheetName': return text(1, 64);
    case 'headers':
      return typeof value === 'boolean' || (Array.isArray(value) && value.length <= 256
        && value.every(item => typeof item === 'string' && charCount(item) >= 1 && charCount(item) <= 128 && cleanText(item)));
    case 'contentType': return mimeToken(value);
    case 'filename': return safeFilename(value);
    case 'maxRows': return intIn(value, 1, 1_000_000);
    default: return false;
  }
}

type Report = (rule: string, path: string, message: string) => void;

function checkReentryPolicy(trigger: Obj, report: Report): void {
  if (Object.hasOwn(trigger, 'reentryPolicy') && !isReentryPolicy(trigger.reentryPolicy)) {
    report('INVALID_REENTRY_POLICY', '$.trigger.reentryPolicy', 'reentryPolicy must be always, once, or {kind: cooldown, seconds: 60..=31536000}.');
  }
}

function checkEmailTrigger(trigger: Obj, isEmail: boolean, report: Report): void {
  const reject = (field: string, message: string): void => report('INVALID_EMAIL_TRIGGER', `$.trigger.${field}`, message);
  if (!isEmail) {
    for (const field of EMAIL_TRIGGER_FIELDS) {
      if (trigger[field] !== undefined) reject(field, 'Email trigger fields are only valid on email triggers.');
    }
    return;
  }
  const address = (value: unknown): value is string =>
    typeof value === 'string' && charCount(value) >= 1 && charCount(value) <= 254 && cleanToken(value);
  if (trigger.toAddressPattern !== undefined && !address(trigger.toAddressPattern)) {
    reject('toAddressPattern', 'toAddressPattern must be 1..=254 characters without whitespace.');
  }
  if (trigger.fromAllowlist !== undefined
    && !(Array.isArray(trigger.fromAllowlist) && trigger.fromAllowlist.length >= 1 && trigger.fromAllowlist.length <= 100
      && trigger.fromAllowlist.every(item => address(item) && item.includes('@')))) {
    reject('fromAllowlist', 'fromAllowlist must hold 1..=100 addresses or @domain entries.');
  }
  if (trigger.includeAttachments !== undefined && typeof trigger.includeAttachments !== 'boolean') {
    reject('includeAttachments', 'includeAttachments must be a boolean.');
  }
  if (trigger.maxAttachmentBytes !== undefined && !intIn(trigger.maxAttachmentBytes, 1, EMAIL_MAX_ATTACHMENT_BYTES)) {
    reject('maxAttachmentBytes', 'maxAttachmentBytes must be an integer between 1 and 26214400.');
  }
}

function checkFileTransform(node: Obj, path: string, connectProfileSlug: string, report: Report): void {
  const reject = (field: string, message: string): void => report('INVALID_FILE_TRANSFORM', `${path}.${field}`, message);
  const operation = node.operation;
  if (typeof operation !== 'string' || !(FILE_TRANSFORM_OPERATIONS as readonly string[]).includes(operation)) {
    reject('operation', 'Expected a supported file_transform operation.');
  }
  const remote = operation === 'blob_fetch' || operation === 'blob_put';
  const source = node.source;
  if (operation === 'blob_fetch') {
    if (source !== undefined) reject('source', 'blob_fetch reads from url, not source.');
  } else if (source === undefined) {
    reject('source', 'source is required.');
  } else if (!isFileTransformSource(source)) {
    reject('source', 'source must be a value, one $expr, or a valid $blob reference.');
  }
  const url = node.url;
  if (url === undefined) {
    if (remote) reject('url', 'url is required for blob_fetch and blob_put.');
  } else if (!remote) {
    reject('url', 'url is only valid for blob_fetch and blob_put.');
  } else if (!(isExpression(url) || httpsUrl(url))) {
    reject('url', 'url must be a public https URL without credentials or secret query parameters, or one $expr.');
  }
  if (node.credentialRef !== undefined) {
    if (!remote) reject('credentialRef', 'credentialRef is only valid for blob_fetch and blob_put.');
    else if (!connectCredentialRef(node.credentialRef, connectProfileSlug)) {
      reject('credentialRef', 'credentialRef must be connect:<tenant.connectProfileSlug>/<key>, never a raw credential.');
    }
  }
  if (node.options !== undefined
    && !(isObj(node.options) && Object.entries(node.options).every(([key, value]) =>
      isFileTransformOption(key, value)))) {
    reject('options', 'options accepts only delimiter, sheetName, headers, contentType, filename and maxRows with valid values.');
  }
  if (node.outputMode !== undefined && node.outputMode !== 'json' && node.outputMode !== 'blob') {
    reject('outputMode', 'outputMode must be json or blob.');
  }
  for (const field of ['maxInputBytes', 'maxOutputBytes']) {
    if (node[field] !== undefined && !intIn(node[field], 1, BLOB_MAX_BYTES)) reject(field, 'Expected an integer between 1 and 52428800.');
  }
}

const LLM_NODE_FORBIDDEN_KEYS = ['allowedTools', 'mutationPolicy', 'allowGovernedWrites', 'warrantRef', 'warrant', 'warrants'] as const;

function llmInstructionValid(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0 && charCount(value) <= 16_000;
  return isExpression(value);
}

function checkStandaloneLlmNode(
  node: Obj,
  path: string,
  connectProfileSlug: string,
  options: SchemaPatternOptions,
  report: Report,
): void {
  if (node.sideEffects !== undefined && node.sideEffects !== 'none') {
    report('INVALID_SIDE_EFFECTS', `${path}.sideEffects`, 'LLM nodes are pure generation and must declare sideEffects none if provided.');
  }
  for (const forbidden of LLM_NODE_FORBIDDEN_KEYS) {
    if (Object.hasOwn(node, forbidden)) {
      report('INVALID_LLM_CONFIG', `${path}.${forbidden}`, 'LLM nodes are pure generation and do not accept tool or warrant fields.');
    }
  }
  if (!llmInstructionValid(node.instructions)) {
    report('INVALID_LLM_CONFIG', `${path}.instructions`, 'Expected non-empty instructions of at most 16000 characters or one $expr.');
  }
  if (node.outputSchema !== undefined && !responseSchemaValid(node.outputSchema, options)) {
    const patternIssue = findSchemaPatternIssue(node.outputSchema, options);
    report('INVALID_LLM_CONFIG', `${path}.outputSchema`, patternIssue ? formatSchemaPatternIssue(patternIssue) : 'Invalid outputSchema on llm node.');
  }
  if (node.timeoutMs !== undefined && !intIn(node.timeoutMs, 1_000, 300_000)) {
    report('INVALID_LLM_CONFIG', `${path}.timeoutMs`, 'Expected an integer timeout from 1000 to 300000 milliseconds.');
  }
  if (Object.hasOwn(node, 'system') && Object.hasOwn(node, 'systemPrompt')) {
    report('INVALID_LLM_CONFIG', `${path}.system`, 'Set system or systemPrompt, never both.');
  }
  if (Object.hasOwn(node, 'baseUrl') && Object.hasOwn(node, 'endpointUrl')) {
    report('INVALID_LLM_CONFIG', `${path}.baseUrl`, 'Set baseUrl or endpointUrl, never both.');
  }
  if (Object.hasOwn(node, 'llm')) {
    const llm = node.llm;
    if (!isObj(llm)) {
      report('INVALID_LLM_CONFIG', `${path}.llm`, 'llm must be an object.');
      return;
    }
    if (Object.hasOwn(llm, 'system') && Object.hasOwn(llm, 'systemPrompt')) {
      report('INVALID_LLM_CONFIG', `${path}.llm.system`, 'Set system or systemPrompt, never both.');
    }
    if (Object.hasOwn(llm, 'baseUrl') && Object.hasOwn(llm, 'endpointUrl')) {
      report('INVALID_LLM_CONFIG', `${path}.llm.baseUrl`, 'Set baseUrl or endpointUrl, never both.');
    }
    const normalized: Obj = { ...llm };
    const usedNestedBaseUrl = !Object.hasOwn(normalized, 'endpointUrl') && Object.hasOwn(normalized, 'baseUrl');
    if (usedNestedBaseUrl) {
      normalized.endpointUrl = normalized.baseUrl;
      delete normalized.baseUrl;
    }
    const usedNestedSystem = !Object.hasOwn(normalized, 'systemPrompt') && Object.hasOwn(normalized, 'system');
    if (usedNestedSystem) {
      normalized.systemPrompt = normalized.system;
      delete normalized.system;
    }
    for (const field of llmConfigFields(normalized, connectProfileSlug, options, false)) {
      const reported = field === 'endpointUrl' && usedNestedBaseUrl ? 'baseUrl'
        : field === 'systemPrompt' && usedNestedSystem ? 'system'
        : field;
      const patternIssue = field === 'responseSchema'
        ? findSchemaPatternIssue(normalized.responseSchema, options)
        : null;
      report('INVALID_LLM_CONFIG', reported === '' ? `${path}.llm` : `${path}.llm.${reported}`,
        reported === '' ? 'llm contains an unsupported key.'
          : patternIssue ? formatSchemaPatternIssue(patternIssue)
          : 'Invalid or missing llm field. credentialRef must be connect:<tenant.connectProfileSlug>/<key> or env:<NAME>, never a raw API key.');
    }
    for (const field of ['provider', 'model', 'credentialRef', 'endpointUrl', 'baseUrl']) {
      if (Object.hasOwn(node, field)) {
        report('INVALID_LLM_CONFIG', `${path}.${field}`, 'Set provider, model, credentialRef, and endpointUrl/baseUrl either inside llm or at the top level, never both.');
      }
    }
    const pairs: Array<[string, string]> = [
      ['maxTokens', 'maxTokens'],
      ['temperature', 'temperature'],
      ['maxCostUsd', 'maxCostUsd'],
      ['responseSchema', 'responseSchema'],
      ['systemPrompt', 'systemPrompt'],
      ['system', 'systemPrompt'],
    ];
    for (const [topField, llmField] of pairs) {
      if (!Object.hasOwn(node, topField)) continue;
      if (Object.hasOwn(llm, llmField) || (llmField === 'systemPrompt' && Object.hasOwn(llm, 'system'))) {
        report('INVALID_LLM_CONFIG', `${path}.${topField}`, 'Set optional LLM parameters either on the llm node or inside llm, never both.');
        continue;
      }
      const val = node[topField];
      const ok = topField === 'maxTokens' ? intIn(val, 1, LLM_MAX_TOKENS)
        : topField === 'temperature' ? finiteIn(val, 0, 2, false)
        : topField === 'maxCostUsd' ? finiteIn(val, 0, LLM_MAX_COST_USD, true)
        : topField === 'system' || topField === 'systemPrompt' ? typeof val === 'string' && charCount(val) <= 16_000
        : topField === 'responseSchema' ? responseSchemaValid(val, options)
        : true;
      if (!ok) {
        const patternIssue = topField === 'responseSchema' ? findSchemaPatternIssue(val, options) : null;
        report('INVALID_LLM_CONFIG', `${path}.${topField}`, patternIssue ? formatSchemaPatternIssue(patternIssue) : 'Invalid LLM parameter on llm node.');
      }
    }
    return;
  }
  const synthetic: Obj = {};
  for (const key of LLM_KEYS) {
    if (Object.hasOwn(node, key)) synthetic[key] = node[key];
  }
  const usedSystemAlias = !Object.hasOwn(node, 'systemPrompt') && Object.hasOwn(node, 'system');
  if (usedSystemAlias) synthetic.systemPrompt = node.system;
  const usedBaseUrlAlias = !Object.hasOwn(node, 'endpointUrl') && Object.hasOwn(node, 'baseUrl');
  if (usedBaseUrlAlias) synthetic.endpointUrl = node.baseUrl;
  for (const field of llmConfigFields(synthetic, connectProfileSlug, options, false)) {
    const reportedField = field === 'systemPrompt' && usedSystemAlias ? 'system'
      : field === 'endpointUrl' && usedBaseUrlAlias ? 'baseUrl'
      : field;
    const patternIssue = field === 'responseSchema'
      ? findSchemaPatternIssue(synthetic.responseSchema, options)
      : null;
    report('INVALID_LLM_CONFIG', reportedField === '' ? path : `${path}.${reportedField}`,
      patternIssue ? formatSchemaPatternIssue(patternIssue)
        : 'Invalid or missing llm field. credentialRef must be connect:<tenant.connectProfileSlug>/<key> or env:<NAME>, never a raw API key.');
  }
}

function checkLlm(
  node: Obj,
  path: string,
  connectProfileSlug: string,
  options: SchemaPatternOptions,
  report: Report,
): void {
  if (node.type === 'llm') {
    checkStandaloneLlmNode(node, path, connectProfileSlug, options, report);
    return;
  }
  if (!Object.hasOwn(node, 'llm')) return;
  const llm = node.llm;
  if (node.type !== 'agent' && node.type !== 'agent_loop') {
    report('INVALID_LLM_CONFIG', `${path}.llm`, 'llm is only valid on agent, agent_loop, and llm nodes.');
    return;
  }
  if (!isObj(llm)) {
    report('INVALID_LLM_CONFIG', `${path}.llm`, 'llm must be an object.');
    return;
  }
  for (const field of llmConfigFields(llm, connectProfileSlug, options)) {
    const patternIssue = field === 'responseSchema'
      ? findSchemaPatternIssue(llm.responseSchema, options)
      : null;
    report('INVALID_LLM_CONFIG', field === '' ? `${path}.llm` : `${path}.llm.${field}`,
      field === '' ? 'llm contains an unsupported key.'
        : patternIssue ? formatSchemaPatternIssue(patternIssue)
        : 'Invalid or missing llm field. credentialRef must be connect:<tenant.connectProfileSlug>/<key> or env:<NAME>, never a raw API key.');
  }
  if (node.type === 'agent_loop') {
    for (const field of ['maxTokens', 'temperature']) {
      if (Object.hasOwn(llm, field) && node[field] !== undefined) {
        report('INVALID_LLM_CONFIG', `${path}.llm.${field}`, 'Set maxTokens and temperature on the agent_loop or on llm, never both.');
      }
    }
  }
}

function checkNode(
  node: Obj,
  base: string,
  connectProfileSlug: string,
  options: SchemaPatternOptions,
  report: Report,
): void {
  if (Object.hasOwn(node, 'runMode') && !isNodeRunMode(node.runMode)) {
    report('INVALID_RUN_MODE', `${base}.runMode`, 'runMode must be live, manual, or draft.');
  }
  if (node.type === 'file_transform') checkFileTransform(node, base, connectProfileSlug, report);
  checkLlm(node, base, connectProfileSlug, options, report);
}

function checkNodes(
  root: unknown,
  connectProfileSlug: string,
  options: SchemaPatternOptions,
  report: Report,
): void {
  const pending: Array<{ nodes: unknown; path: string }> = [{ nodes: root, path: '$.nodes' }];
  let count = 0;
  for (let group = pending.pop(); group !== undefined; group = pending.pop()) {
    if (!Array.isArray(group.nodes)) continue;
    count += group.nodes.length;
    if (count > MAX_NODES) return;
    group.nodes.forEach((node, index) => {
      if (!isObj(node)) return;
      const base = `${group.path}.${index}`;
      checkNode(node, base, connectProfileSlug, options, report);
      if (node.type === 'for_each' && node.body !== undefined) {
        const body = node.body;
        pending.push(Array.isArray(body)
          ? { nodes: body, path: `${base}.body` }
          : { nodes: isObj(body) ? body.nodes : undefined, path: `${base}.body.nodes` });
      }
    });
  }
}

export function validateWave4Contracts(
  definition: unknown,
  options: SchemaPatternOptions = {},
): FlowValidationFinding[] {
  const findings: FlowValidationFinding[] = [];
  const report: Report = (rule, path, message) => { findings.push({ rule, severity: 'error', path, message }); };
  if (!isObj(definition)) return findings;
  if (isObj(definition.trigger)) {
    checkReentryPolicy(definition.trigger, report);
    checkEmailTrigger(definition.trigger, definition.trigger.type === 'email', report);
  }
  const slug = isObj(definition.tenant) && typeof definition.tenant.connectProfileSlug === 'string' ? definition.tenant.connectProfileSlug : '';
  checkNodes(definition.nodes, slug, options, report);
  return findings;
}
