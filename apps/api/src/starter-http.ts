import type { StartWorkflowRequest, StartWorkflowResult, WorkflowStarter } from './index.js';
import { signInternalRequest } from './webhook-signature.js';

export interface HttpWorkflowStarterOptions {
  readonly url: string;
  readonly authSecret: string;
  readonly fetch?: typeof fetch;
}

export class HttpWorkflowStarter implements WorkflowStarter {
  constructor(private readonly options: HttpWorkflowStarterOptions) {}

  async startWorkflow(request: StartWorkflowRequest): Promise<StartWorkflowResult> {
    const url = new URL('/workflows/start', this.options.url);
    const body = JSON.stringify(request);
    const signature = signInternalRequest('POST', url.pathname, body, this.options.authSecret, Math.floor(Date.now() / 1000));
    const response = await (this.options.fetch ?? fetch)(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-internal-signature': signature },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Workflow bridge returned HTTP ${response.status}`);
    const result: unknown = await response.json();
    if (!result || typeof result !== 'object' ||
        !('workflowId' in result) || result.workflowId !== request.workflowId ||
        !('runId' in result) || typeof result.runId !== 'string' || !result.runId.trim() ||
        !('alreadyExists' in result) || typeof result.alreadyExists !== 'boolean') {
      throw new Error('Invalid workflow bridge response');
    }
    return { workflowId: result.workflowId, runId: result.runId, alreadyExists: result.alreadyExists };
  }
}
