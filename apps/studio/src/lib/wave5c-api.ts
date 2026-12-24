import { REDACTED_VALUE } from './hidden-test-values';

type Row = Record<string, unknown>;
type Fetcher = typeof fetch;

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

const SAFE_SEGMENT_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const HMAC_HEX_RE = /^[0-9a-f]{64}$/;
const KEY_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export const SHADOW_REPLAY_RUN_LIMIT = 20;
export const RECENT_EVENTS_LIMIT = 20;
export const PROVENANCE_SIGNING_KEY_ENV = 'ARCHWAY_FLOWS_PROVENANCE_SIGNING_KEY';

export interface Wave5cFinding {
  readonly rule: string;
  readonly severity: string;
  readonly path: string;
  readonly message: string;
}

export class Wave5cApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly findings: readonly Wave5cFinding[] = [],
  ) {
    super(message);
    this.name = 'Wave5cApiError';
  }
}

const ERROR_CODE_MESSAGES: Readonly<Record<string, string>> = {
  invalid_definition: 'The draft is not a valid flow yet. Fix the problems below and compare again.',
  raw_secrets_forbidden: 'The draft holds a password or key. Move it to Archway Connect or Archway Console, then try again.',
  invalid_version_id: 'The version to compare against is not valid.',
  definition_and_version_conflict: 'Send either a draft or a version, not both.',
  invalid_limit: 'The number of past runs to compare is not valid.',
  invalid_shadow_replay_request: 'The comparison with past runs was not accepted.',
  unknown_field: 'The comparison with past runs included a field the server does not accept.',
  shadow_replay_unsafe: 'The comparison was stopped because it could not make sure that nothing is sent.',
  forbidden: 'This action is not available for your account or this Studio deployment.',
};

export function describeWave5cErrorCode(code: string | undefined, status: number): string {
  return (code && ERROR_CODE_MESSAGES[code]) || describeWave5cError(status);
}

function normalizeFindings(value: unknown): Wave5cFinding[] {
  if (!Array.isArray(value)) return [];
  const findings: Wave5cFinding[] = [];
  for (const item of value) {
    if (!isRow(item)) continue;
    const message = str(item.message);
    if (!message) continue;
    findings.push({
      rule: str(item.rule) ?? str(item.code) ?? 'finding',
      severity: str(item.severity) ?? 'error',
      path: str(item.path) ?? '',
      message: message.slice(0, 300),
    });
    if (findings.length >= 20) break;
  }
  return findings;
}

export function describeWave5cError(status: number): string {
  if (status === 401) return 'Sign in again to continue.';
  if (status === 403) return 'This action is not available for your account or this Studio deployment.';
  if (status === 404) return 'That item could not be found.';
  if (status === 409 || status === 422) return 'The request could not be completed for this run.';
  if (status === 400) return 'The request was not accepted. Check the draft and try again.';
  if (status === 429) return 'Too many requests. Wait a moment and try again.';
  if (status === 0) return 'Network error. Check your connection and try again.';
  return 'Something went wrong. Try again.';
}

function segment(value: string, label: string): string {
  if (!SAFE_SEGMENT_RE.test(value) || value === '.' || value.includes('..')) throw new Wave5cApiError(`Invalid ${label}`, 400);
  return encodeURIComponent(value);
}

export type ShadowRunVerdict = 'matched' | 'diverged' | 'inconclusive' | 'error';

export interface ShadowRunResult {
  readonly runId: string;
  readonly startedAt?: string;
  readonly divergedAt?: string;
  readonly verdict: ShadowRunVerdict;
  readonly reasons: readonly string[];
  readonly addedNodes: readonly string[];
  readonly removedNodes: readonly string[];
  readonly skippedWrites: number;
  readonly baseline: Row;
  readonly candidate: Row;
}

export interface ShadowReplaySummary {
  readonly total: number;
  readonly matched: number;
  readonly diverged: number;
  readonly skippedWrites: number;
  readonly inconclusive: number;
  readonly errors: number;
}

export interface ShadowReplayReport {
  readonly flowSlug: string;
  readonly candidateSource?: string;
  readonly summary: ShadowReplaySummary;
  readonly runs: readonly ShadowRunResult[];
}

export interface ShadowReplayRequest {
  readonly definition?: unknown;
  readonly versionId?: string;
  readonly limit?: number;
}

function normalizeShadowRun(raw: Row): ShadowRunResult | null {
  const runId = str(raw.runId);
  if (!runId) return null;
  const route = isRow(raw.branchRouteDiff) ? raw.branchRouteDiff : {};
  const status = isRow(raw.statusDiff) ? raw.statusDiff : {};
  const candidateErrors = Array.isArray(status.candidateErrors) ? status.candidateErrors : [];
  const inconclusive = raw.inconclusive === true || route.routesMatch === null || route.routesMatch === undefined;
  const verdict: ShadowRunVerdict =
    status.newError === true || status.candidateStatus === 'failed'
      ? 'error'
      : route.routesMatch === false
        ? 'diverged'
        : inconclusive
          ? 'inconclusive'
          : status.resolvedError === true
            ? 'diverged'
            : 'matched';
  const startedAt = str(raw.startedAt);
  const divergedAt = str(route.divergedAtNodeId);
  return {
    runId,
    ...(startedAt ? { startedAt } : {}),
    ...(divergedAt && verdict !== 'matched' ? { divergedAt } : {}),
    verdict,
    addedNodes: strings(route.addedNodes),
    removedNodes: strings(route.removedNodes),
    reasons: [
      ...strings(raw.inconclusiveReasons),
      ...(raw.triggerFilteredOut === true ? ['TRIGGER_FILTERED_OUT'] : []),
      ...(divergedAt && verdict !== 'matched' ? [`DIVERGED_AT:${divergedAt}`] : []),
    ],
    skippedWrites: count(raw.blockedExternalWrites),
    baseline: {
      status: str(status.historicalStatus) ?? 'unknown',
      route: strings(route.historicalNodes),
      ...(raw.baselineOutput !== undefined ? { output: raw.baselineOutput } : {}),
    },
    candidate: {
      status: str(status.candidateStatus) ?? 'unknown',
      route: strings(route.candidateNodes),
      ...(candidateErrors.length > 0 ? { errors: candidateErrors } : {}),
      ...(Array.isArray(raw.predictedSideEffects) && raw.predictedSideEffects.length > 0 ? { predictedSideEffects: raw.predictedSideEffects } : {}),
      ...(raw.candidateOutput !== undefined ? { output: raw.candidateOutput } : {}),
    },
  };
}

export function summarizeShadowRuns(runs: readonly ShadowRunResult[], server?: unknown): ShadowReplaySummary {
  const tally = (verdict: ShadowRunVerdict) => runs.filter(run => run.verdict === verdict).length;
  const reported = isRow(server) ? server : {};
  const pick = (key: string, fallback: number): number => {
    const value = reported[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
  };
  const total = Math.max(runs.length, pick('totalReplayed', runs.length));
  return {
    total,
    matched: tally('matched'),
    diverged: tally('diverged'),
    skippedWrites: pick('totalBlockedExternalWrites', runs.reduce((sum, run) => sum + run.skippedWrites, 0)),
    inconclusive: tally('inconclusive') + (total - runs.length),
    errors: tally('error'),
  };
}

export function normalizeShadowReplayResponse(raw: unknown, fallbackSlug = ''): ShadowReplayReport {
  if (!isRow(raw) || raw.ok === false || !Array.isArray(raw.results)) {
    throw new Wave5cApiError('The comparison with past runs returned an unexpected response.', 502, 'invalid_shadow_replay_response');
  }
  const runs = raw.results
    .filter(isRow)
    .map(normalizeShadowRun)
    .filter((run): run is ShadowRunResult => run !== null)
    .slice(0, SHADOW_REPLAY_RUN_LIMIT);
  const candidateSource = str(raw.candidateSource);
  return {
    flowSlug: str(raw.flowSlug) ?? fallbackSlug,
    ...(candidateSource ? { candidateSource } : {}),
    summary: summarizeShadowRuns(runs, raw.summary),
    runs,
  };
}

export interface ProvenanceSignature {
  readonly algorithm: string;
  readonly keyId: string;
  readonly digest: string;
}

export interface ProvenanceTimelineEntry {
  readonly seq: number;
  readonly nodeId: string;
  readonly nodeType?: string;
  readonly status: string;
  readonly attempt: number;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly outputSha256?: string;
  readonly receiptHash?: string;
  readonly actionId?: string;
  readonly warrantId?: string;
  readonly chainHash?: string;
}

export type ProvenanceVerification = 'verified' | 'unverified';

export interface ProvenanceView {
  readonly runId: string;
  readonly flowSlug: string;
  readonly flowVersionId: string;
  readonly runStatus: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly definitionSha256: string;
  readonly bundleDigest: string;
  readonly signature?: ProvenanceSignature;
  readonly verification: ProvenanceVerification;
  readonly timeline: readonly ProvenanceTimelineEntry[];
  readonly bundle: Row;
}

function normalizeSignature(raw: unknown): ProvenanceSignature | undefined {
  if (!isRow(raw)) return undefined;
  const algorithm = str(raw.algorithm);
  const keyId = str(raw.keyId);
  const digest = str(raw.digest);
  if (algorithm !== 'hmac-sha256' || !keyId || !KEY_ID_RE.test(keyId) || !digest || !HMAC_HEX_RE.test(digest)) return undefined;
  return { algorithm, keyId, digest };
}

function normalizeTimelineEntry(raw: Row, index: number): ProvenanceTimelineEntry | null {
  const nodeId = str(raw.nodeId);
  if (!nodeId) return null;
  const optional = (key: 'nodeType' | 'startedAt' | 'finishedAt' | 'outputSha256' | 'receiptHash' | 'actionId' | 'warrantId' | 'chainHash') => {
    const value = str(raw[key]);
    return value ? { [key]: value } : {};
  };
  return {
    seq: typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? raw.seq : index,
    nodeId,
    status: str(raw.status) ?? 'unknown',
    attempt: count(raw.attempt) || 1,
    ...optional('nodeType'),
    ...optional('startedAt'),
    ...optional('finishedAt'),
    ...optional('outputSha256'),
    ...optional('receiptHash'),
    ...optional('actionId'),
    ...optional('warrantId'),
    ...optional('chainHash'),
  };
}

export function normalizeProvenanceBundle(raw: unknown): ProvenanceView {
  const bundle = isRow(raw) && isRow(raw.bundle) ? raw.bundle : raw;
  const invalid = () => new Wave5cApiError('Provenance bundle is missing required fields.', 502, 'invalid_provenance_bundle');
  if (!isRow(bundle)) throw invalid();
  const runId = str(bundle.runId);
  const bundleDigest = str(bundle.bundleDigest);
  const definitionSha256 = str(bundle.definitionSha256);
  if (!runId || !bundleDigest || !definitionSha256 || !Array.isArray(bundle.steps)) throw invalid();
  const signature = normalizeSignature(bundle.signature);
  const startedAt = str(bundle.startedAt);
  const finishedAt = str(bundle.finishedAt);
  const timeline = bundle.steps
    .filter(isRow)
    .map(normalizeTimelineEntry)
    .filter((entry): entry is ProvenanceTimelineEntry => entry !== null)
    .sort((a, b) => a.seq - b.seq);
  return {
    runId,
    flowSlug: str(bundle.flowSlug) ?? '',
    flowVersionId: str(bundle.flowVersionId) ?? '',
    runStatus: str(bundle.runStatus) ?? 'unknown',
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    definitionSha256,
    bundleDigest,
    ...(signature ? { signature } : {}),
    verification: signature && SHA256_DIGEST_RE.test(bundleDigest) ? 'verified' : 'unverified',
    timeline,
    bundle,
  };
}

export function provenanceBundleFileName(runId: string): string {
  return `run-${runId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 128)}.provenance.json`;
}

export function buildVerifyBundleCommand(view: Pick<ProvenanceView, 'runId' | 'signature'>): string {
  const file = provenanceBundleFileName(view.runId);
  if (!view.signature) return `archway-flows verify-bundle ${file} --allow-unsigned`;
  return `archway-flows verify-bundle ${file} --hmac-key-env ${PROVENANCE_SIGNING_KEY_ENV} --expected-key-id ${view.signature.keyId}`;
}

export interface BlobDownloadEnvironment {
  readonly document: Pick<Document, 'createElement'> & { readonly body: Pick<HTMLElement, 'appendChild' | 'removeChild'> };
  readonly createObjectURL: (blob: Blob) => string;
  readonly revokeObjectURL: (url: string) => void;
}

export function downloadJsonBlob(fileName: string, value: unknown, environment?: BlobDownloadEnvironment): boolean {
  const env = environment ?? (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function'
    ? null
    : { document, createObjectURL: (blob: Blob) => URL.createObjectURL(blob), revokeObjectURL: (url: string) => URL.revokeObjectURL(url) });
  if (!env) return false;
  const url = env.createObjectURL(new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' }));
  try {
    const anchor = env.document.createElement('a');
    anchor.href = url;
    anchor.download = fileName.replace(/[^A-Za-z0-9_.-]/g, '_');
    anchor.rel = 'noopener';
    env.document.body.appendChild(anchor);
    anchor.click();
    env.document.body.removeChild(anchor);
    return true;
  } finally {
    env.revokeObjectURL(url);
  }
}

export interface RecentTriggerEvent {
  readonly eventId: string;
  readonly receivedAt: string;
  readonly eventName?: string;
  readonly topic?: string;
  readonly shopDomain?: string;
  readonly shopId?: string;
  readonly personKey?: string;
  readonly orderName?: string;
  readonly payload: Row;
  readonly matchedFilter?: boolean;
  readonly runId?: string;
}

export type RecentEventsResult =
  | { readonly status: 'ok'; readonly events: readonly RecentTriggerEvent[]; readonly eventName?: string; readonly provider?: string }
  | { readonly status: 'unavailable'; readonly reason: string };

function hasForbiddenKey(value: unknown, depth = 0): boolean {
  if (depth > 64) return true;
  if (Array.isArray(value)) return value.some(item => hasForbiddenKey(item, depth + 1));
  if (!isRow(value)) return false;
  return Object.keys(value).some(key => FORBIDDEN_KEYS.has(key) || hasForbiddenKey(value[key], depth + 1));
}

const ORDER_NAME_RE = /^#?[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

function orderNameFrom(value: unknown, needsHash: boolean): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return `#${value}`;
  if (typeof value !== 'string' || value === REDACTED_VALUE) return undefined;
  const name = value.trim();
  if (!ORDER_NAME_RE.test(name) || (needsHash && !name.startsWith('#'))) return undefined;
  return name.startsWith('#') ? name : `#${name}`;
}

export function recentEventOrderName(item: Row, payload: Row): string | undefined {
  const inner = isRow(payload.properties) ? payload.properties : isRow(payload.payload) ? payload.payload : {};
  const candidates: ReadonlyArray<readonly [unknown, boolean]> = [
    [item.orderName, false],
    [payload.name, true],
    [inner.name, true],
    [item.orderNumber, false],
    [payload.order_number, false],
    [inner.order_number, false],
  ];
  for (const [value, needsHash] of candidates) {
    const name = orderNameFrom(value, needsHash);
    if (name) return name;
  }
  return undefined;
}

export function normalizeRecentEvents(raw: unknown): RecentEventsResult {
  if (!isRow(raw) || raw.ok === false || !Array.isArray(raw.events)) {
    return { status: 'unavailable', reason: 'Recent events returned an unexpected response.' };
  }
  const flowEventName = str(raw.eventName) ?? str(raw.topic);
  const provider = str(raw.provider);
  const events: RecentTriggerEvent[] = [];
  for (const item of raw.events) {
    if (events.length >= RECENT_EVENTS_LIMIT) break;
    if (!isRow(item) || !isRow(item.payload) || hasForbiddenKey(item.payload)) continue;
    const eventId = str(item.eventId);
    if (!eventId) continue;
    const eventName = str(item.eventName) ?? str(item.topic) ?? flowEventName;
    const runId = str(item.runId);
    const topic = str(item.topic);
    const shopDomain = str(item.shopDomain);
    const shopId = str(item.shopId) ?? (typeof item.shopId === 'number' && Number.isFinite(item.shopId) ? String(item.shopId) : undefined);
    const personKey = str(item.personKey);
    const orderName = recentEventOrderName(item, item.payload);
    events.push({
      eventId,
      receivedAt: str(item.receivedAt) ?? '',
      ...(eventName ? { eventName } : {}),
      ...(topic ? { topic } : {}),
      ...(shopDomain ? { shopDomain } : {}),
      ...(shopId ? { shopId } : {}),
      ...(personKey ? { personKey } : {}),
      ...(orderName ? { orderName } : {}),
      payload: item.payload,
      ...(typeof item.matchedFilter === 'boolean' ? { matchedFilter: item.matchedFilter } : {}),
      ...(runId ? { runId } : {}),
    });
  }
  return {
    status: 'ok',
    events,
    ...(flowEventName ? { eventName: flowEventName } : {}),
    ...(provider ? { provider } : {}),
  };
}

export interface ConnectedAccount {
  readonly profileSlug: string;
  readonly displayName: string;
  readonly url: string;
  readonly authKind: string;
  readonly credentialRef?: string;
  readonly enabled: boolean;
  readonly status: string;
}

export type ConnectedAccountsResult =
  | { readonly status: 'ok'; readonly accounts: readonly ConnectedAccount[] }
  | { readonly status: 'unavailable'; readonly reason: string };

const PROFILE_SLUG_RE = /^[a-z][a-z0-9_-]{1,62}$/;

export function normalizeConnectedAccounts(raw: unknown): ConnectedAccountsResult {
  if (!isRow(raw) || raw.ok === false || !Array.isArray(raw.bindings)) {
    return { status: 'unavailable', reason: 'Connected accounts returned an unexpected response.' };
  }
  const accounts: ConnectedAccount[] = [];
  for (const item of raw.bindings) {
    if (!isRow(item)) continue;
    const profileSlug = str(item.profileSlug);
    if (!profileSlug || !PROFILE_SLUG_RE.test(profileSlug)) continue;
    const credentialRef = str(item.credentialRef);
    accounts.push({
      profileSlug,
      displayName: (str(item.displayName) ?? profileSlug).slice(0, 120),
      url: str(item.url) ?? '',
      authKind: str(item.authKind) ?? '',
      ...(credentialRef ? { credentialRef } : {}),
      enabled: item.enabled !== false,
      status: str(item.status) ?? 'unknown',
    });
    if (accounts.length >= 200) break;
  }
  return { status: 'ok', accounts };
}

export interface Wave5cClientOptions {
  readonly basePath?: string;
  readonly fetch?: Fetcher;
}

export interface Wave5cClient {
  runShadowReplay(slug: string, request?: ShadowReplayRequest): Promise<ShadowReplayReport>;
  fetchRunProvenance(runId: string): Promise<ProvenanceView>;
  fetchRecentEvents(slug: string): Promise<RecentEventsResult>;
  fetchConnectedAccounts(): Promise<ConnectedAccountsResult>;
}

export function createWave5cClient(options: Wave5cClientOptions = {}): Wave5cClient {
  const basePath = (options.basePath ?? '/api/flows').replace(/\/+$/, '');
  const fetcher: Fetcher = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function request(path: string, method: 'GET' | 'POST', body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await fetcher(`${basePath}${path}`, {
        method,
        credentials: 'same-origin',
        headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new Wave5cApiError(describeWave5cError(0), 0);
    }
    let parsed: unknown = null;
    try {
      const text = await response.text();
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const code = isRow(parsed) ? str(parsed.error) ?? str(parsed.code) : undefined;
      const findings = isRow(parsed) ? normalizeFindings(parsed.findings) : [];
      throw new Wave5cApiError(describeWave5cErrorCode(code, response.status), response.status, code, findings);
    }
    return parsed;
  }

  return {
    async runShadowReplay(slug, replay = {}) {
      const limit = Math.min(Math.max(Math.floor(replay.limit ?? SHADOW_REPLAY_RUN_LIMIT), 1), SHADOW_REPLAY_RUN_LIMIT);
      const body = {
        limit,
        ...(replay.definition !== undefined ? { definition: replay.definition } : replay.versionId ? { versionId: replay.versionId } : {}),
      };
      return normalizeShadowReplayResponse(await request(`/v1/flows/${segment(slug, 'slug')}/shadow-replay`, 'POST', body), slug);
    },
    async fetchRunProvenance(runId) {
      return normalizeProvenanceBundle(await request(`/v1/runs/${segment(runId, 'runId')}/bundle`, 'GET'));
    },
    async fetchRecentEvents(slug) {
      let raw: unknown;
      try {
        raw = await request(`/v1/flows/${segment(slug, 'slug')}/recent-events`, 'GET');
      } catch (reason) {
        return {
          status: 'unavailable',
          reason: reason instanceof Wave5cApiError && (reason.status === 403 || reason.status === 404 || reason.status === 503)
            ? 'Recent events are not available on this deployment yet.'
            : reason instanceof Error ? reason.message : describeWave5cError(0),
        };
      }
      return normalizeRecentEvents(raw);
    },
    async fetchConnectedAccounts() {
      try {
        return normalizeConnectedAccounts(await request('/v1/connect/bindings', 'GET'));
      } catch (reason) {
        return {
          status: 'unavailable',
          reason: reason instanceof Wave5cApiError && (reason.status === 403 || reason.status === 404 || reason.status === 503)
            ? 'Connected accounts are not available on this deployment yet.'
            : reason instanceof Error ? reason.message : describeWave5cError(0),
        };
      }
    },
  };
}

let defaultClient: Wave5cClient | null = null;

export function getDefaultWave5cClient(): Wave5cClient {
  defaultClient ??= createWave5cClient();
  return defaultClient;
}
