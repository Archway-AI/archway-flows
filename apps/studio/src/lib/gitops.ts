import { exportFlowsConfig, planApply, revisionFromSha256 } from '@archwayai/flows-config';
import type { StudioFlow } from './types';
export function exportStudioConfig(flow: StudioFlow) {
  const envelope = exportFlowsConfig({ flows: [flow] });
  if (!envelope.content_sha256) throw new Error('Exported config is missing content_sha256');
  return { envelope, revision: revisionFromSha256(envelope.content_sha256) };
}
export function planStudioConfig(flows: readonly StudioFlow[], input: unknown) {
  return planApply({ flows: [...flows] }, input);
}
