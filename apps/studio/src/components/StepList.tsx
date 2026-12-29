import { useEffect, useState } from 'react';
import { buildGoesToRows } from '../lib/goes-to';
import { buildCanvasPathView } from '../lib/test-path';
import type { StudioFlow, ValidationSummary } from '../lib/types';
import { classifyFlowStep, describeFlowStep, isStepDisabled, resolveStepState, StepIcon, StepStatePill } from './FlowNodeCard';

export function usePhoneLayout() {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const query = window.matchMedia?.('(max-width: 48rem)');
    if (!query) return;
    const update = () => setPhone(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return phone;
}

type ListProps = {
  flow: StudioFlow;
  changedSteps?: ReadonlySet<string>;
  onSelect: (id: string) => void;
  validation?: ValidationSummary;
  pendingChannelId?: string | undefined;
} & Partial<Omit<Parameters<typeof buildCanvasPathView>[0], 'flow'>>;

export function StepList({ flow, changedSteps, onSelect, validation, pendingChannelId, steps = [], highlightPath = false, runStatus, errorSummary }: ListProps) {
  const path = buildCanvasPathView({ flow, steps, highlightPath, runStatus, errorSummary });
  return <ol className="studio-step-list" aria-label="Automation steps">
    {[flow.trigger, ...flow.nodes].map(node => {
      const kind = node === flow.trigger ? 'trigger' : 'node';
      const terminal = !flow.edges.some(edge => edge.from === node.id);
      if (terminal && node.type === 'noop') return null;
      const visual = classifyFlowStep(kind, node, terminal);
      const words = describeFlowStep(kind, node, terminal, node.id === pendingChannelId);
      const findings = validation?.findingsByNode.get(node.id) ?? [];
      const { step, pathState } = path.nodeDecoration(node.id);
      const state = resolveStepState({
        runStatus: step?.status, pathState,
        errorCount: findings.filter(item => item.severity === 'error').length,
        warningCount: findings.filter(item => item.severity === 'warning').length,
        versionChanged: changedSteps?.has(node.id),
        disabled: isStepDisabled(node), pinned: Object.hasOwn(flow.pinData ?? {}, node.id),
        runMode: node.runMode, nodeType: node.type,
      });
      const paths = ['branch', 'approval', 'switch'].includes(node.type)
        ? buildGoesToRows(flow, node.id).map(row => row.exit + ' → ' + (row.targetTitle ?? 'Ends here')).join(' · ')
        : words.subtitle;
      return <li key={node.id}>
        <button type="button" onClick={() => onSelect(node.id)}>
          <span data-shape={visual.shape} data-channel={visual.channel} data-changed={changedSteps?.has(node.id)} className="studio-small-icon"><StepIcon visual={visual} nodeType={node.type} /></span>
          <span><strong>{words.title}</strong><span className="studio-muted">{paths}</span>{state && <StepStatePill state={state} />}</span>
        </button>
      </li>;
    })}
  </ol>;
}
