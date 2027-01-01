import { expect, it } from 'vitest';
import { buildCheckReport, publishBlocked } from '../check-findings';
import { importNotices, previewStudioImport } from '../import-flow';
import { isMigrationPlaceholderNode } from '../migration-placeholders';
import { validateStudioFlow } from '../validation';

function previewChain(...steps: readonly Record<string, unknown>[]) {
  const nodes = [{ name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} }, ...steps];
  const connections = Object.fromEntries(
    nodes.slice(1).map((node, index) => [nodes[index]!.name, { main: [[{ node: node.name, type: 'main', index: 0 }]] }]),
  );
  const preview = previewStudioImport({ tab: 'n8n', rawText: JSON.stringify({ name: 'Chain', nodes, connections }) });
  if (preview.kind !== 'flow' || !preview.ok || !preview.definition) throw new Error('Expected a flow preview');
  const definition = preview.definition;
  const check = buildCheckReport({ flow: definition, validation: validateStudioFlow(definition) });
  const step = (title: string) => definition.nodes.find(node => node.title === title)!;
  return { preview, check, step };
}

const turnedOff = { name: 'Off', type: 'n8n-nodes-base.set', disabled: true, parameters: {} };

it('omits only warnings already explained by the preview', () => {
  const warnings = ['N8N_UNSUPPORTED_NODE', 'N8N_CREDENTIALS_STRIPPED', 'N8N_SECRET_REDACTED', 'UNKNOWN']
    .map(code => ({ code, message: code }));
  expect(importNotices(warnings, { replacements: true, accounts: true })).toEqual(warnings.slice(2));
  expect(importNotices(warnings, { replacements: false, accounts: false })).toEqual(warnings);
});

it('distinguishes a disabled n8n step from a deliberate no-action step', () => {
  const preview = previewStudioImport({
    tab: 'n8n',
    rawText: JSON.stringify({
      name: 'Three steps',
      nodes: [
        { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
        { name: 'Off', type: 'n8n-nodes-base.set', disabled: true, parameters: {} },
        { name: 'No change', type: 'n8n-nodes-base.noOp', parameters: {} },
      ],
      connections: {
        Start: { main: [[{ node: 'Off', type: 'main', index: 0 }]] },
        Off: { main: [[{ node: 'No change', type: 'main', index: 0 }]] },
      },
    }),
  });
  if (preview.kind !== 'flow' || !preview.ok) throw new Error('Expected a flow preview');
  expect(preview.fallbackNodes).toBe(1);
  expect(preview.graph?.nodes.filter(node => node.type === 'noop').map(node => [node.label, node.role])).toEqual([
    ['Off', 'placeholder'],
    ['No change', 'step'],
  ]);
  expect(preview.placeholderWarnings).toEqual([]);
  expect(preview.turnedOffSteps.map(step => step.title)).toEqual(['Off']);
});

it('saves a file whose only finding is a turned-off step without marking it', () => {
  const { preview, check, step } = previewChain(turnedOff);
  expect(preview.warnings.map(warning => warning.code)).toEqual(['N8N_DISABLED_NODE']);
  expect(isMigrationPlaceholderNode(step('Off'))).toBe(false);
  expect(check.mustFix).toEqual([]);
  expect(publishBlocked(check)).toBe(false);
  expect(preview.migrationAssessment.activationBlocked).toBe(false);
  expect(preview.migrationAssessment.unresolvedPlaceholderCount).toBe(0);
});

const getOrders = {
  name: 'Get orders',
  type: 'n8n-nodes-base.shopify',
  parameters: { resource: 'order', operation: 'getAll', returnAll: false, limit: 25 },
};
const turnedOffReader = {
  name: 'Reader',
  type: 'n8n-nodes-base.set',
  disabled: true,
  parameters: { values: { string: [{ name: 'to', value: '={{ $json.email }}' }] } },
};

it('names the review that blocks a turned-off step after a list step, as Check does', () => {
  const { preview, check, step } = previewChain(getOrders, turnedOffReader, turnedOff);
  expect(check.mustFix.map(finding => [finding.code, finding.nodeId])).toEqual([['MIGRATION_REVIEW_REQUIRED', step('Reader').id]]);
  expect(publishBlocked(check)).toBe(true);
  expect(preview.placeholderWarnings).toEqual([]);
  expect(preview.turnedOffSteps.filter(off => off.reviewReason).map(off => off.nodeId))
    .toEqual(check.mustFix.map(finding => finding.nodeId));
  expect(preview.turnedOffSteps.map(off => off.title)).toEqual(['Reader', 'Off']);
  expect(preview.turnedOffSteps[0]!.reviewReason).toContain('(email)');
});

it('still marks and blocks an unsupported step beside a turned-off one', () => {
  const { preview, check, step } = previewChain(turnedOff, { name: 'Mystery', type: 'example.unsupported', parameters: {} });
  expect(preview.placeholderWarnings.map(warning => warning.title)).toEqual(['Mystery']);
  expect(isMigrationPlaceholderNode(step('Mystery'))).toBe(true);
  expect(isMigrationPlaceholderNode(step('Off'))).toBe(false);
  expect(check.mustFix.filter(finding => finding.code === 'MIGRATION_PLACEHOLDER_UNRESOLVED').map(finding => finding.nodeId))
    .toEqual([step('Mystery').id]);
  expect(publishBlocked(check)).toBe(true);
  expect(preview.migrationAssessment.activationBlocked).toBe(true);
  expect(preview.migrationAssessment.unresolvedPlaceholderCount).toBe(1);
});

it('identifies both an unsupported Shopify action and an unknown step in a successful preview', () => {
  const preview = previewStudioImport({
    tab: 'shopify',
    rawText: JSON.stringify({
      name: 'Order follow up',
      steps: [
        { id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create', next: 'notify' },
        { id: 'notify', type: 'ACTION', title: 'Notify team', action: 'send_sms', next: 'other' },
        { id: 'other', type: 'MYSTERY', title: 'Other step' },
      ],
    }),
  });
  if (preview.kind !== 'flow' || !preview.ok) throw new Error('Expected a flow preview');
  expect(preview.fallbackNodes).toBe(2);
  expect(preview.graph?.nodes.filter(node => node.role === 'placeholder').map(node => node.label)).toEqual([
    'Notify team', 'Other step',
  ]);
});

it('counts a Shopify action needing a tool once beside an unsupported action', () => {
  const preview = previewStudioImport({
    tab: 'shopify',
    rawText: JSON.stringify({
      name: 'Review order',
      steps: [
        { id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create', next: 'lookup' },
        { id: 'lookup', type: 'ACTION', action: 'get_customer_data', next: 'notify' },
        { id: 'notify', type: 'ACTION', action: 'send_sms' },
      ],
    }),
  });
  if (preview.kind !== 'flow' || !preview.ok) throw new Error('Expected a flow preview');
  expect(preview.graph?.nodes.filter(node => node.role === 'placeholder')).toHaveLength(2);
  expect(preview.mappedNodes).toBe(1);
  expect(preview.fallbackNodes).toBe(2);
});
