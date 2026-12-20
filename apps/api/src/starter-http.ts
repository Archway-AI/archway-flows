import type { DecisionSignalRequest, ConsentWithdrawalSignalRequest, StartWorkflowRequest, StartWorkflowResult, SyncScheduleRequest, SyncWebhookResult, WorkflowStarter } from './index.js';
import { signInternalRequest } from './webhook-signature.js';

export interface HttpWorkflowStarterOptions {
  readonly url: string;
  readonly authSecret: string;
  readonly fetch?: typeof fetch;
}

export class HttpWorkflowStarter implements WorkflowStarter {
  constructor(private readonly options: HttpWorkflowStarterOptions) {}

  private async send(method: 'POST' | 'DELETE', path: string, orgId: string, request?: unknown, timeoutMs = 15_000): Promise<Response> {
    const url = new URL(path, this.options.url);
    const body = request === undefined ? '' : JSON.stringify(request);
    const signature = signInternalRequest(method, url.pathname, body, this.options.authSecret, Math.floor(Date.now() / 1000));
    const response = await (this.options.fetch ?? fetch)(url, {
      method,
      headers: { 'content-type': 'application/json', 'x-archway-internal-signature': signature, 'x-archway-org-id': orgId },
      ...(method === 'POST' ? { body } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok && !(method === 'DELETE' && response.status === 404)) throw new Error(`Workflow bridge returned HTTP ${response.status}`);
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
    if (!result || typeof result !== 'object' || !('status' in result) || typeof result.status !== 'number' || !Number.isInteger(result.status) || result.status < 200 || result.status > 599 || !('headers' in result) || !result.headers || typeof result.headers !== 'object' || Array.isArray(result.headers) || Object.values(result.headers).some(value => typeof value !== 'string') || !('body' in result)) throw new Error('Invalid workflow bridge response');
    return result as SyncWebhookResult;
  }
}
