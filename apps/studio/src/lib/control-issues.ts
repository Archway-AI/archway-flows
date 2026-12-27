import { amountRange, validApprovalAmount } from './money';
import { descendantsOf } from './edge-layout';
import { readRunMode } from './run-mode';
import type { StudioFlow, StudioNode } from './types';

export const MAX_EXPIRY = 604800;

// A skipped step emits only "out". Keep all possible data-dependent routes.
export function pathsBlockedBySkip(flow: StudioFlow) {
  const skipped = new Set(flow.nodes.filter(node => readRunMode(node) === 'draft').map(node => node.id));
  if (!skipped.size) return new Set<string>();
  const edges = flow.edges.filter(edge => !skipped.has(edge.from) || edge.port === 'out');
  const reachable = descendantsOf({ ...flow, edges }, flow.trigger.id);
  const blocked = descendantsOf(flow, flow.trigger.id);
  for (const id of reachable) blocked.delete(id);
  return blocked;
}

export function controlIssues(node: StudioNode, blocked = false, skipped = readRunMode(node) === 'draft') {
  const issues: { code: string; message: string }[] = [];
  if (node.type !== 'approval' && node.type !== 'hold_until') return [];
  const warning = skipped ? 'This step is skipped. It will fail when you turn it on.' :
    blocked ? 'This path is skipped. It will fail if reached.' : 'The run will fail.';
  const expiry = node.type === 'approval' ? node.expiresInSec : node.timeoutSec;
  if (expiry !== undefined && (typeof expiry !== 'number' || !Number.isInteger(expiry) || expiry < 1 || expiry > MAX_EXPIRY)) {
    const detail = typeof expiry === 'number' ? ` (${expiry} seconds)` : '';
    issues.push({ code: 'INVALID_EXPIRY', message: `${warning} The deadline${detail} must be whole seconds from 1 to 604800.` });
  }
  if (node.type === 'approval') {
    if (typeof node.amountCents === 'number' && !validApprovalAmount(node.amountCents)) {
      issues.push({ code: 'INVALID_AMOUNT', message: warning + ' ' + amountRange(node.currency) });
    }
    if (typeof node.ledgerAction !== 'string' || !node.ledgerAction.trim()) {
      issues.push({ code: 'MISSING_ACTION', message: warning + ' Set the approval action under For developers.' });
    }
    if (node.target == null || (typeof node.target === 'string' && !node.target.trim())) {
      issues.push({ code: 'MISSING_TARGET', message: warning + ' Choose a target for this approval.' });
    }
  }
  return issues.map(issue => ({ ...issue, advisory: blocked || skipped }));
}
