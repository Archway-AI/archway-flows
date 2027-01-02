import { parseKernelExpr } from '@archwayai/flows-config';
import { signInternalRequest } from './webhook-signature.js';

export interface StartWorkflowRequest {
  readonly workflowId: string;
  readonly orgId: string;
  readonly flowId: string;
  readonly flowSlug: string;
  readonly flowVersionId: string;
  readonly runRecordId?: string;
  readonly definition?: Record<string, unknown>;
  readonly subflows?: Record<string, Record<string, unknown>>;
  readonly triggerEventId: string;
  readonly event: Record<string, unknown>;
  readonly personKey?: string;
  readonly cancelOnWithdrawal?: boolean;
  readonly strictHttpV1?: boolean;
  readonly replay?: { readonly startFromNodeId: string; readonly seededSteps: Record<string, unknown>; readonly overrideNonIdempotent: boolean };
}
export interface StartWorkflowResult {
  readonly workflowId: string;
  readonly runId: string;
  readonly alreadyExists?: boolean;
}
export interface SyncScheduleRequest { readonly orgId: string; readonly scheduleId: string; readonly subflows?: Record<string, Record<string, unknown>>; readonly [key: string]: unknown }
export interface ConsentWithdrawalSignalRequest { readonly orgId: string; readonly workflowId: string; readonly personKey: string; readonly eventId: string; readonly reason?: string }
export interface SyncWebhookResult {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly workflowId?: string;
  readonly runId?: string;
  readonly alreadyExists?: boolean;
  readonly runStatus?: string;
  readonly output?: unknown;
  readonly [key: string]: unknown;
}
export type LedgerDecision = 'approved' | 'declined' | 'cancelled' | 'expired';
export interface DecisionSignalRequest {
  readonly workflowId: string;
  readonly orgId: string;
  readonly actionId: string;
  readonly decision: LedgerDecision;
  readonly warrantToken?: string;
  readonly decidedAt?: string;
  readonly reason?: string;
}
export interface EventSignalRequest {
  readonly workflowId: string;
  readonly orgId: string;
  readonly eventName: string;
  readonly eventId?: string;
  readonly correlationKey?: string;
  readonly payload: Record<string, unknown>;
}
export interface DiscoveredConnectTool {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown> | boolean;
  readonly outputSchema?: Record<string, unknown>;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
  readonly schemaHash: string;
}
export interface ConnectToolsDiscoveryResult {
  readonly liveAvailable: boolean;
  readonly tools: readonly DiscoveredConnectTool[];
  readonly skippedCount: number;
  readonly truncated: boolean;
  readonly reason?: string;
  readonly demoMode?: boolean;
  readonly runtimeMode?: 'demo' | 'live' | string;
}
export interface WorkflowStarter {
  signalDecision?(req: DecisionSignalRequest): Promise<void>;
  signalEvent?(req: EventSignalRequest): Promise<void>;
  startWorkflow(req: StartWorkflowRequest): Promise<StartWorkflowResult>;
  syncSchedule?(req: SyncScheduleRequest): Promise<void>;
  deleteSchedule?(orgId: string, scheduleId: string): Promise<void>;
  signalConsentWithdrawal?(req: ConsentWithdrawalSignalRequest): Promise<void>;
  startSyncWebhook?(req: StartWorkflowRequest & { readonly timeoutMs?: number }): Promise<SyncWebhookResult>;
  listConnectTools?(req: { readonly orgId: string; readonly connectProfileSlug: string }): Promise<ConnectToolsDiscoveryResult>;
  cancelWorkflow?(req: { readonly orgId: string; readonly workflowId: string; readonly reason?: string }): Promise<void>;
  invalidateConnectBindings?(req: { readonly orgId: string }): Promise<void>;
}

export interface HttpWorkflowStarterOptions {
  readonly url: string;
  readonly authSecret: string;
  readonly fetch?: typeof fetch;
}

export class WorkflowBridgeError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly confirmedNotStarted: boolean,
    public readonly confirmedStarted = false,
    public readonly outputRejected = false,
  ) {
    super(message);
    this.name = 'WorkflowBridgeError';
  }
}

export function definitionRequiresV2Bridge(
  definition: Record<string, unknown> | undefined,
  subflows?: Record<string, Record<string, unknown>>,
  options?: { readonly isScheduleInvocation?: boolean },
): boolean {
  if (definition && definition.trigger && typeof definition.trigger === 'object' && !Array.isArray(definition.trigger)) {
    const trig = definition.trigger as Record<string, unknown>;
    if (trig.type === 'poll' && trig.source && typeof trig.source === 'object' && !Array.isArray(trig.source)) {
      const src = trig.source as Record<string, unknown>;
      if (src.kind === 'http_request') {
        if (typeof src.cursorQueryParam === 'string' && (src.cursorQueryParam.includes('[') || src.cursorQueryParam.includes(']'))) {
          return true;
        }
        if (src.headers && typeof src.headers === 'object' && !Array.isArray(src.headers)) {
          for (const val of Object.values(src.headers as Record<string, unknown>)) {
            if (val && typeof val === 'object' && !Array.isArray(val)) {
              const ref = (val as Record<string, unknown>).$secretRef;
              if (typeof ref === 'string' && ref.startsWith('connect:')) return true;
            }
          }
        }
      }
    }
  }
  const stack: unknown[] = [];
  if (definition && Array.isArray(definition.nodes)) stack.push(...definition.nodes);
  if (subflows) {
    for (const sub of Object.values(subflows)) {
      if (sub && Array.isArray(sub.nodes)) stack.push(...sub.nodes);
    }
  }
  let visited = 0;
  while (stack.length > 0) {
    if (++visited > 10_000) return true;
    const raw = stack.pop();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const node = raw as Record<string, unknown>;
    if (node.type === 'http_request') {
      const pag = node.pagination;
      const isExplicitNone =
        pag !== null &&
        typeof pag === 'object' &&
        !Array.isArray(pag) &&
        Object.keys(pag as Record<string, unknown>).length === 1 &&
        (pag as Record<string, unknown>).mode === 'none';
      if (pag !== undefined && pag !== null && !isExplicitNone) {
        return true;
      }
      const headers = node.headers;
      if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
        for (const val of Object.values(headers as Record<string, unknown>)) {
          if (val && typeof val === 'object' && !Array.isArray(val)) {
            const ref = (val as Record<string, unknown>).$secretRef;
            if (typeof ref === 'string' && ref.startsWith('connect:')) return true;
          }
        }
      }
      const method = typeof node.method === 'string' ? node.method : undefined;
      const isReadOnly = method !== undefined && /^(?:GET|HEAD|OPTIONS)$/i.test(method);
      const isIdempotentPutDelete =
        node.sideEffects === 'idempotent' && method !== undefined && /^(?:PUT|DELETE)$/i.test(method);
      const isHttpWrite = node.sideEffects === 'non_idempotent' || (!isReadOnly && !isIdempotentPutDelete);
      if (
        isHttpWrite &&
        node.idempotencyKey &&
        typeof node.idempotencyKey === 'object' &&
        !Array.isArray(node.idempotencyKey) &&
        typeof (node.idempotencyKey as Record<string, unknown>).$expr === 'string'
      ) {
        try {
          const parsed = parseKernelExpr((node.idempotencyKey as Record<string, unknown>).$expr as string);
          const triggerIsSchedule =
            options?.isScheduleInvocation === true ||
            (definition &&
              definition.trigger &&
              typeof definition.trigger === 'object' &&
              !Array.isArray(definition.trigger) &&
              (definition.trigger as Record<string, unknown>).type === 'schedule');
          if (
            parsed.paths.some(
              p =>
                p.length >= 2 &&
                p[0] === 'trigger' &&
                (p[1] === 'executionId' || p[1] === 'scheduledAt' || (triggerIsSchedule && p[1] === 'event_id')),
            )
          ) {
            return true;
          }
        } catch {
          // Invalid expressions fail normal validation.
        }
      }
    } else if (node.type === 'for_each') {
      if (Array.isArray(node.body)) stack.push(...node.body);
      else if (node.body && typeof node.body === 'object' && Array.isArray((node.body as Record<string, unknown>).nodes)) {
        stack.push(...((node.body as Record<string, unknown>).nodes as unknown[]));
      }
    } else if (node.type === 'subflow') {
      const rawFlowSlug = typeof node.flowSlug === 'string' ? node.flowSlug : undefined;
      const rawSlug = typeof node.slug === 'string' ? node.slug : undefined;
      const rawVersion = typeof node.flowVersionId === 'string' ? node.flowVersionId : undefined;
      if (
        (rawFlowSlug !== undefined && (rawFlowSlug.trim().length === 0 || rawFlowSlug.trim() !== rawFlowSlug)) ||
        (rawSlug !== undefined && rawSlug.trim() !== rawSlug) ||
        (rawVersion !== undefined && rawVersion.trim() !== rawVersion)
      ) {
        return true;
      }
      const def = node.definition;
      if (def && typeof def === 'object' && Array.isArray((def as Record<string, unknown>).nodes)) {
        stack.push(...((def as Record<string, unknown>).nodes as unknown[]));
      }
    }
  }
  return false;
}

export interface DiscoveryRuntimeModeMetadata {
  readonly demoMode?: boolean;
  readonly runtimeMode?: 'demo' | 'live' | string;
}

function normalizeNonEmptyModeString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function extractDiscoveryRuntimeMode(envelope: Record<string, unknown>): DiscoveryRuntimeModeMetadata {
  const rawMeta = envelope._meta;
  const meta =
    rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
      ? (rawMeta as Record<string, unknown>)
      : undefined;

  const booleanMarkers = [
    envelope.demoMode,
    envelope.demo_mode,
    meta?.demoMode,
    meta?.demo_mode,
    meta?.simulated,
  ].filter((value): value is boolean => typeof value === 'boolean');

  const stringModes = [
    normalizeNonEmptyModeString(envelope.runtimeMode),
    normalizeNonEmptyModeString(envelope.runtime_mode),
    normalizeNonEmptyModeString(meta?.runtimeMode),
    normalizeNonEmptyModeString(meta?.runtime_mode),
    normalizeNonEmptyModeString(meta?.mode),
  ].filter((value): value is string => value !== undefined);

  const anyBooleanDemoTrue = booleanMarkers.some(flag => flag === true);
  const anyBooleanDemoFalse = booleanMarkers.some(flag => flag === false);
  const anyStringDemo = stringModes.some(mode => {
    const lower = mode.toLowerCase();
    return lower === 'demo' || lower === 'simulated';
  });
  const anyStringLive = stringModes.some(mode => mode.toLowerCase() === 'live');
  const firstStringMode = stringModes[0];

  if (anyBooleanDemoTrue || anyStringDemo) {
    const lowerFirst = firstStringMode?.toLowerCase();
    const runtimeMode =
      firstStringMode && lowerFirst !== 'live' && lowerFirst !== 'demo' && lowerFirst !== 'simulated'
        ? firstStringMode
        : 'demo';
    return { demoMode: true, runtimeMode };
  }

  if (anyStringLive) {
    const runtimeMode =
      firstStringMode && firstStringMode.toLowerCase() !== 'live'
        ? firstStringMode
        : 'live';
    return { demoMode: false, runtimeMode };
  }

  if (anyBooleanDemoFalse) {
    return firstStringMode !== undefined
      ? { demoMode: false, runtimeMode: firstStringMode }
      : { demoMode: false };
  }

  if (firstStringMode !== undefined) {
    return { runtimeMode: firstStringMode };
  }

  return {};
}

export class HttpWorkflowStarter implements WorkflowStarter {
  constructor(private readonly options: HttpWorkflowStarterOptions) {}

  private async send(method: 'POST' | 'DELETE', path: string, orgId: string, request?: unknown, timeoutMs = 15_000): Promise<Response> {
    const url = new URL(path, this.options.url);
    const body = request === undefined ? '' : JSON.stringify(request);
    const signature = signInternalRequest(method, url.pathname, body, this.options.authSecret, Math.floor(Date.now() / 1000));
    const response = await (this.options.fetch ?? ((input, init) => globalThis.fetch(input, init)))(url, {
      method,
      headers: { 'content-type': 'application/json', 'x-archway-internal-signature': signature, 'x-archway-org-id': orgId },
      ...(method === 'POST' ? { body } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const startedHeader = response.headers.get('x-archway-workflow-started');
      const notStartedHeader = response.headers.get('x-archway-workflow-not-started');
      const confirmedStarted = startedHeader === '1';
      let confirmedNotStarted = false;
      if (confirmedStarted) {
        confirmedNotStarted = false;
      } else if (notStartedHeader === '1') {
        confirmedNotStarted = true;
      } else {
        const isV2Start = path === '/workflows/start-v2' || path === '/workflows/start-sync-v2';
        confirmedNotStarted =
          response.status === 400 ||
          response.status === 401 ||
          response.status === 403 ||
          response.status === 413 ||
          (isV2Start && response.status === 404);
      }
      const outputRejected = response.headers.get('x-archway-output-rejected') === '1';
      throw new WorkflowBridgeError(`Workflow bridge returned HTTP ${response.status}`, response.status, confirmedNotStarted, confirmedStarted, outputRejected);
    }
    return response;
  }

  async startWorkflow(request: StartWorkflowRequest): Promise<StartWorkflowResult> {
    const useV2 = request.strictHttpV1 === true || definitionRequiresV2Bridge(request.definition, request.subflows);
    const wireRequest = useV2
      ? request
      : (() => {
          const { strictHttpV1: _omitted, ...legacy } = request;
          return legacy;
        })();
    const response = await this.send('POST', useV2 ? '/workflows/start-v2' : '/workflows/start', request.orgId, wireRequest);
    const result: unknown = await response.json();
    if (!result || typeof result !== 'object' ||
        !('workflowId' in result) || result.workflowId !== request.workflowId ||
        !('runId' in result) || typeof result.runId !== 'string' || !result.runId.trim() ||
        !('alreadyExists' in result) || typeof result.alreadyExists !== 'boolean') {
      throw new Error('Invalid workflow bridge response');
    }
    return { workflowId: result.workflowId, runId: result.runId, alreadyExists: result.alreadyExists };
  }

  async syncSchedule(request: SyncScheduleRequest): Promise<void> {
    const actionVersion = typeof request.actionVersion === 'number' ? request.actionVersion : 0;
    const isPoll = typeof request.scheduleId === 'string' && request.scheduleId.startsWith('poll.');
    const def = request.definition && typeof request.definition === 'object' && !Array.isArray(request.definition)
      ? (request.definition as Record<string, unknown>)
      : undefined;
    const useV2 =
      (isPoll && actionVersion >= 2) ||
      (!isPoll && actionVersion >= 3) ||
      definitionRequiresV2Bridge(def, request.subflows);
    await this.send('POST', useV2 ? '/schedules/sync-v2' : '/schedules/sync', request.orgId, request);
  }

  async deleteSchedule(orgId: string, scheduleId: string): Promise<void> {
    await this.send('DELETE', `/schedules/${encodeURIComponent(scheduleId)}`, orgId);
  }

  async signalConsentWithdrawal(request: ConsentWithdrawalSignalRequest): Promise<void> {
    await this.send('POST', `/workflows/${encodeURIComponent(request.workflowId)}/signal/consent-withdrawal`, request.orgId, request);
  }

  async cancelWorkflow(request: { readonly orgId: string; readonly workflowId: string; readonly reason?: string }): Promise<void> {
    await this.send('POST', `/workflows/${encodeURIComponent(request.workflowId)}/cancel`, request.orgId, request);
  }

  async invalidateConnectBindings(request: { readonly orgId: string }): Promise<void> {
    await this.send('POST', '/internal/connect-bindings/invalidate', request.orgId, { orgId: request.orgId }, 5_000);
  }

  async signalEvent(request: EventSignalRequest): Promise<void> {
    await this.send('POST', `/workflows/${encodeURIComponent(request.workflowId)}/signal/event`, request.orgId, {
      orgId: request.orgId,
      eventName: request.eventName,
      ...(request.eventId !== undefined ? { eventId: request.eventId } : {}),
      ...(request.correlationKey !== undefined ? { correlationKey: request.correlationKey } : {}),
      payload: request.payload,
    });
  }

  async signalDecision(request: DecisionSignalRequest): Promise<void> {
    const decision = request.decision === 'declined' ? 'rejected' : request.decision;
    const warrant = request.decision === 'approved' && request.warrantToken !== undefined ? request.warrantToken : undefined;
    await this.send('POST', `/workflows/${encodeURIComponent(request.workflowId)}/signal/decision`, request.orgId, {
      orgId: request.orgId, actionId: request.actionId, decision,
      ...(warrant !== undefined ? { warrant } : {}),
      ...(request.reason !== undefined ? { reason: request.reason } : {}),
    });
  }

  async startSyncWebhook(request: StartWorkflowRequest & { readonly timeoutMs?: number }): Promise<SyncWebhookResult> {
    const timeoutMs = Math.max(15_000, (request.timeoutMs ?? 15_000) + 5_000);
    const useV2 = request.strictHttpV1 === true || definitionRequiresV2Bridge(request.definition, request.subflows);
    const wireRequest = useV2
      ? request
      : (() => {
          const { strictHttpV1: _omitted, ...legacy } = request;
          return legacy;
        })();
    const response = await this.send('POST', useV2 ? '/workflows/start-sync-v2' : '/workflows/start-sync', request.orgId, wireRequest, timeoutMs);
    const result: unknown = await response.json();
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new Error('Invalid workflow bridge response');
    }
    const envelope = result as Record<string, unknown>;
    if (envelope.workflowId !== request.workflowId || typeof envelope.runId !== 'string' || !envelope.runId.trim() || typeof envelope.alreadyExists !== 'boolean') {
      throw new Error('Invalid workflow bridge response');
    }
    const inner = envelope.response;
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
      throw new Error('Invalid workflow bridge response');
    }
    const payload = inner as Record<string, unknown>;
    if (
      typeof payload.status !== 'number' || !Number.isInteger(payload.status) || payload.status < 200 || payload.status > 599 ||
      !payload.headers || typeof payload.headers !== 'object' || Array.isArray(payload.headers) ||
      Object.values(payload.headers).some(value => typeof value !== 'string') ||
      !Object.hasOwn(payload, 'body')
    ) {
      throw new Error('Invalid workflow bridge response');
    }
    if (envelope.runStatus !== undefined && typeof envelope.runStatus !== 'string') {
      throw new Error('Invalid workflow bridge response');
    }
    return {
      status: payload.status,
      headers: payload.headers as Record<string, string>,
      body: payload.body,
      workflowId: envelope.workflowId,
      runId: envelope.runId,
      alreadyExists: envelope.alreadyExists,
      ...(typeof envelope.runStatus === 'string' ? { runStatus: envelope.runStatus } : {}),
      ...(Object.hasOwn(envelope, 'output') ? { output: envelope.output } : {}),
    };
  }

  async listConnectTools(request: { readonly orgId: string; readonly connectProfileSlug: string }): Promise<ConnectToolsDiscoveryResult> {
    const response = await this.send(
      'POST',
      '/connect/tools',
      request.orgId,
      { orgId: request.orgId, connectProfileSlug: request.connectProfileSlug },
      15_000,
    );
    const result: unknown = await response.json();
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new Error('Invalid Connect discovery response');
    }
    const envelope = result as Record<string, unknown>;
    if (
      envelope.ok !== true ||
      typeof envelope.liveAvailable !== 'boolean' ||
      !Array.isArray(envelope.tools)
    ) {
      throw new Error('Invalid Connect discovery response');
    }
    const mode = extractDiscoveryRuntimeMode(envelope);
    return {
      liveAvailable: envelope.liveAvailable,
      tools: envelope.tools as ConnectToolsDiscoveryResult['tools'],
      skippedCount: typeof envelope.skippedCount === 'number' ? envelope.skippedCount : 0,
      truncated: envelope.truncated === true,
      ...(typeof envelope.reason === 'string' ? { reason: envelope.reason } : {}),
      ...(mode.demoMode !== undefined ? { demoMode: mode.demoMode } : {}),
      ...(mode.runtimeMode !== undefined ? { runtimeMode: mode.runtimeMode } : {}),
    };
  }
}
