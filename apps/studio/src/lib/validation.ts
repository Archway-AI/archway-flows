import { validateFlowDefinition, type FlowValidationFinding } from '@archwayai/flows-config';
import { ensureBrowserBuffer } from './browser-shims/ensure-buffer';
import type { StudioFlow, ValidationSummary } from './types';
ensureBrowserBuffer();

export function validateStudioFlow(flow: StudioFlow): ValidationSummary {
  const result = validateFlowDefinition(flow);
  const findingsByNode = new Map<string, FlowValidationFinding[]>();
  const globalFindings: FlowValidationFinding[] = [];
  for (const finding of result.findings) {
    let nodeId: string | undefined;
    if (/^\$\.trigger(?:\.|$)/.test(finding.path)) nodeId = flow.trigger.id;
    const nodeMatch = /^\$\.nodes\.(\d+)(?:\.|$)/.exec(finding.path);
    if (nodeMatch) nodeId = flow.nodes[Number(nodeMatch[1])]?.id;
    const edgeMatch = /^\$\.edges\.(\d+)(?:\.|$)/.exec(finding.path);
    if (edgeMatch) { const edge = flow.edges[Number(edgeMatch[1])]; nodeId = edge && [flow.trigger, ...flow.nodes].some(node => node.id === edge.from) ? edge.from : undefined; }
    if (!nodeId && (finding.rule === 'R02_ACYCLIC_AND_REACHABLE' || finding.rule === 'R11_WAIT_STALE_TRIGGER')) {
      const match = /\bNode ([a-z_][a-z0-9_]*)\b/.exec(finding.message); nodeId = match?.[1];
    }
    if (nodeId) findingsByNode.set(nodeId, [...(findingsByNode.get(nodeId) ?? []), finding]); else globalFindings.push(finding);
  }
  return { ok: result.ok, errorCount: result.findings.filter(f => f.severity === 'error').length, warningCount: result.findings.filter(f => f.severity === 'warning').length, findings: result.findings, findingsByNode, globalFindings };
}
