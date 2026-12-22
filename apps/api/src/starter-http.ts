import type { DecisionSignalRequest, ConsentWithdrawalSignalRequest, EventSignalRequest, StartWorkflowRequest, StartWorkflowResult, SyncScheduleRequest, SyncWebhookResult, WorkflowStarter } from './index.js';
import { signInternalRequest } from './webhook-signature.js';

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
  ) {
    super(message);
    this.name = 'WorkflowBridgeError';
  }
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
        confirmedNotStarted = response.status === 400 || response.status === 401 || response.status === 403 || response.status === 413;
      }
      throw new WorkflowBridgeError(`Workflow bridge returned HTTP ${response.status}`, response.status, confirmedNotStarted, confirmedStarted);
    }
    return response;
  }

  async startWorkflow(request: StartWorkflowRequest): Promise<StartWorkflowResult> {
    const response = await this.send('POST', '/workflows/start', request.orgId, request);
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
    await this.send('POST', '/schedules/sync', request.orgId, request);
  }

  async deleteSchedule(orgId: string, scheduleId: string): Promise<void> {
    await this.send('DELETE', `/schedules/${encodeURIComponent(scheduleId)}`, orgId);
  }

  async signalConsentWithdrawal(request: ConsentWithdrawalSignalRequest): Promise<void> {
    await this.send('POST', `/workflows/${encodeURIComponent(request.workflowId)}/signal/consent-withdrawal`, request.orgId, request);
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
    const response = await this.send('POST', '/workflows/start-sync', request.orgId, request, timeoutMs);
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
}
