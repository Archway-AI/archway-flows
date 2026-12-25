import { describeFlowStep } from '../components/FlowNodeCard';
import { collectNodes } from './check-findings';
import { joinExitLabels, listStepExits } from './edge-layout';
import { listOpenOutputPorts } from './graph';
import type { StudioFlow, StudioNode } from './types';

export interface GoesToRow {
  readonly key: string;
  readonly exit: string;
  readonly port: string;
  readonly targetId: string | null;
  readonly targetTitle: string | null;
}

export const GOES_TO_HEADING = 'Goes to';
export const GOES_TO_OPEN_TEXT = 'Ends here';
export const GOES_TO_PLAIN_EXIT = 'Next step';
export const GOES_TO_REMOVED_EXIT = 'Exit no longer used';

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
  const open = listOpenOutputPorts(flow, nodeId, exits);
  const ports = listStepExits(node, [...new Set([...outgoing.map(edge => edge.port), ...exits, ...open])]);
  const leftover = [...new Set(outgoing.map(edge => edge.port).filter(port => !ports.includes(port)))];
  const rows: GoesToRow[] = [];
  for (const port of ports) {
    const label = joinExitLabels(node, [port]) || GOES_TO_PLAIN_EXIT;
    const lines = outgoing.filter(edge => edge.port === port);
    for (const edge of lines) {
      rows.push({
        key: `line:${port}:${edge.to}`,
        exit: label,
        port,
        targetId: edge.to,
        targetTitle: titleOf(flow, edge.to),
      });
    }
    if (lines.length === 0 && open.includes(port)) {
      rows.push({ key: `open:${port}`, exit: label, port, targetId: null, targetTitle: null });
    }
  }
  for (const port of leftover) {
    for (const edge of outgoing.filter(item => item.port === port)) {
      rows.push({
        key: `line:${port}:${edge.to}`,
        exit: GOES_TO_REMOVED_EXIT,
        port,
        targetId: edge.to,
        targetTitle: titleOf(flow, edge.to),
      });
    }
  }
  return rows;
}

export function removeLineTo(flow: StudioFlow, nodeId: string, targetId: string, port?: string): StudioFlow {
  const edges = flow.edges.filter(edge => !(edge.from === nodeId && edge.to === targetId && (port === undefined || edge.port === port)));
  return edges.length === flow.edges.length ? flow : { ...flow, edges };
}
