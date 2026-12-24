import { describeFlowStep } from '../components/FlowNodeCard';
import { collectNodes } from './check-findings';
import type { StudioFlow } from './types';

const TYPE_WORDS: Readonly<Record<string, string>> = {
  for_each: 'loop',
  hold_until: 'wait for an event',
  http_request: 'web request',
  connect_tool: 'app action',
  refresh_entity: 'data refresh',
  stop_and_error: 'stop',
  split_out: 'split out',
  compare_datasets: 'compare lists',
  file_transform: 'file step',
  respond_to_webhook: 'webhook reply',
  agent_loop: 'AI loop',
};

const RULE_CODE = /\bR\d{2}_[A-Z0-9_]+\b/g;

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stepTitleFor(flow: StudioFlow, nodeId: string): string | undefined {
  if (flow.trigger.id === nodeId) return describeFlowStep('trigger', flow.trigger, false).title;
  const node = collectNodes(flow.nodes).find(entry => entry.id === nodeId);
  if (!node) return undefined;
  return describeFlowStep('node', node, !flow.edges.some(edge => edge.from === node.id)).title;
}

export function friendlyStepText(flow: StudioFlow, text: string): string {
  let result = text.replace(RULE_CODE, '').replace(/\s{2,}/g, ' ').replace(/\s+([.,:;])/g, '$1').trim();
  const ids = [flow.trigger.id, ...collectNodes(flow.nodes).map(node => node.id)]
    .filter((id, index, all) => id.length > 0 && all.indexOf(id) === index)
    .sort((a, b) => b.length - a.length);
  for (const id of ids) {
    const title = stepTitleFor(flow, id);
    if (!title || title === id) continue;
    const technical = /[_\d]/.test(id);
    const pattern = technical
      ? new RegExp(`(?<![\\w."'-])${escapePattern(id)}(?![\\w"'-])`, 'g')
      : new RegExp(`\\bNode ${escapePattern(id)}\\b`, 'g');
    result = result.replace(pattern, `"${title}"`);
  }
  for (const [type, word] of Object.entries(TYPE_WORDS)) {
    result = result.replace(new RegExp(`(?<![\\w"'-])${type}(?![\\w"'-])`, 'g'), word);
  }
  return result;
}
