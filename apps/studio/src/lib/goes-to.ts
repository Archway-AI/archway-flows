import { describeFlowStep } from '../components/FlowNodeCard';
import { collectNodes } from './check-findings';
import { joinExitLabels, listStepExits } from './edge-layout';
import { listOpenOutputPorts } from './graph';
import type { StudioFlow, StudioNode } from './types';

export interface GoesToRow {
  readonly key: string;
  readonly exit: string;
  readonly targetId: string | null;
  readonly targetTitle: string | null;
}

export const GOES_TO_HEADING = 'Goes to';
export const GOES_TO_OPEN_TEXT = 'Ends here';
export const GOES_TO_PLAIN_EXIT = 'Next step';

function findStep(flow: StudioFlow, nodeId: string): StudioNode | undefined {
  return flow.trigger.id === nodeId ? flow.trigger : collectNodes(flow.nodes).find(entry => entry.id === nodeId);
}

function titleOf(flow: StudioFlow, nodeId: string): string {
  const node = findStep(flow, nodeId);
  if (!node) return 'Removed step';
  const terminal = !flow.edges.some(edge => edge.from === node.id);
  return describeFlowStep(flow.trigger.id === nodeId ? 'trigger' : 'node', node, terminal).title;
}

export function buildGoesToRows(flow: StudioFlow, nodeId: string): GoesToRow[] {
  const node = findStep(flow, nodeId);
  if (!node) return [];
  const outgoing = flow.edges.filter(edge => edge.from === nodeId);
  const exits = listStepExits(node, outgoing.map(edge => edge.port));
  const rank = (port: string) => {
    const index = exits.indexOf(port);
    return index < 0 ? exits.length : index;
  };
  const targets: string[] = [];
  for (const edge of [...outgoing].sort((a, b) => rank(a.port) - rank(b.port))) {
    if (!targets.includes(edge.to)) targets.push(edge.to);
  }
  const rows: GoesToRow[] = targets.map(target => {
    const ports = outgoing
      .filter(edge => edge.to === target)
      .map(edge => edge.port)
      .sort((a, b) => rank(a) - rank(b));
    return {
      key: `line:${target}`,
      exit: joinExitLabels(node, ports) || GOES_TO_PLAIN_EXIT,
      targetId: target,
      targetTitle: titleOf(flow, target),
    };
  });
  for (const port of listOpenOutputPorts(flow, nodeId, exits)) {
    rows.push({
      key: `open:${port}`,
      exit: joinExitLabels(node, [port]) || GOES_TO_PLAIN_EXIT,
      targetId: null,
      targetTitle: null,
    });
  }
  return rows;
}

export function removeLineTo(flow: StudioFlow, nodeId: string, targetId: string): StudioFlow {
  const edges = flow.edges.filter(edge => !(edge.from === nodeId && edge.to === targetId));
  return edges.length === flow.edges.length ? flow : { ...flow, edges };
}
