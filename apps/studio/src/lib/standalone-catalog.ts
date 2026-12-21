import { scanRawSecrets, simulateFlowDryRun, validateFlowDefinition } from '@archwayai/flows-config';
import { BUILTIN_ESTATE_MANIFESTS, type ExtensionManifest } from '@archwayai/flows-extensions';
import commerce from '../../../../examples/commerce-order-review.flow.json';
import followup from '../../../../examples/extensions/commerce-unfulfilled-order-followup.flow.json';
import dunning from '../../../../examples/extensions/subscriptions-dunning-escalation.flow.json';
import reviews from '../../../../examples/extensions/reviews-sla-escalation.flow.json';
import { ensureBrowserBuffer } from './browser-shims/ensure-buffer';
import type { StudioDataSource, StudioFlow, StudioRun, StudioRunStep } from './types';

ensureBrowserBuffer();
const initialFlows = [commerce, followup, dunning, reviews] as unknown as StudioFlow[];
export const STANDALONE_FLOWS: readonly StudioFlow[] = initialFlows;
export function createStandaloneDataSource(): StudioDataSource {
  const flows = new Map(initialFlows.map(flow => [flow.slug, structuredClone(flow)]));
  const published = new Map<string, StudioFlow>();
  const runs = new Map<string, StudioRun>();
  let sequence = 0;
  const get = (slug: string): StudioFlow => { const flow = flows.get(slug); if (!flow) throw new Error(`Flow not found: ${slug}`); return flow; };
  const run = (id: string): StudioRun => { const value = runs.get(id); if (!value) throw new Error(`Run not found: ${id}`); return value; };
  return {
    async listFlowSummaries() { return [...flows.values()].map(flow => ({ slug: flow.slug, title: flow.title, ...(flow.description ? { description: flow.description } : {}), status: published.has(flow.slug) ? 'active' : 'draft' })); },
    async listFlows() { return structuredClone([...flows.values()]); },
    async getFlow(slug) { return structuredClone(get(slug)); },
    async saveDraft(flow) {
      if (scanRawSecrets(flow).length) throw new Error('Raw secrets are forbidden in flow definitions');
      flows.set(flow.slug, structuredClone(flow)); return structuredClone(flow);
    },
    async publishFlow(slug) {
      const flow = get(slug); const validation = validateFlowDefinition(flow);
      if (!validation.ok) throw new Error(`Cannot publish invalid flow: ${validation.findings.map(f => f.message).join('; ')}`);
      published.set(slug, structuredClone(flow));
    },
    async listRuns(filters = {}) { return structuredClone([...runs.values()].filter(item => (!filters.flow || item.flowSlug === filters.flow) && (!filters.status || item.status === filters.status)).reverse()); },
    async getRun(id) { return structuredClone(run(id)); },
    async getRunSteps(id) { return structuredClone(run(id).steps ?? []); },
    async replayRun() { throw new Error('Step replay requires a connected Flows API'); },
    async simulateFlow(slug) {
      const started = new Date(); const result = await simulateFlowDryRun(get(slug)); const finished = new Date();
      const steps: StudioRunStep[] = result.steps.map(step => ({ nodeId: step.nodeId, type: step.type, status: step.status, ...(step.output !== undefined ? { output: step.output } : {}), ...(step.error ? { error: step.error } : {}) }));
      const value: StudioRun = { id: `dry-run-${++sequence}`, flowSlug: slug, status: result.finalStatus, startedAt: started.toISOString(), finishedAt: finished.toISOString(), durationMs: finished.getTime() - started.getTime(), dryRun: true, steps, ...(result.error ? { errorSummary: result.error } : {}) };
      runs.set(value.id, value); return structuredClone(value);
    },
    async listExtensions() { return structuredClone(BUILTIN_ESTATE_MANIFESTS) as unknown as ExtensionManifest[]; },
  };
}
export const standaloneDataSource = createStandaloneDataSource();
