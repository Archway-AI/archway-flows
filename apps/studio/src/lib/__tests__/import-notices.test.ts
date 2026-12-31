import { expect, it } from 'vitest';
import { importNotices, previewStudioImport } from '../import-flow';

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
  expect(preview.placeholderWarnings.map(warning => warning.title)).toEqual(['Off']);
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

it('counts a Shopify action needing a tool once even if it creates two placeholders', () => {
  const preview = previewStudioImport({
    tab: 'shopify',
    rawText: JSON.stringify({
      name: 'Review order',
      steps: [
        { id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create', next: 'tag' },
        { id: 'tag', type: 'ACTION', action: 'add_order_tags', properties: { tags: ['vip', 'review'] }, next: 'notify' },
        { id: 'notify', type: 'ACTION', action: 'send_sms' },
      ],
    }),
  });
  if (preview.kind !== 'flow' || !preview.ok) throw new Error('Expected a flow preview');
  expect(preview.graph?.nodes.filter(node => node.role === 'placeholder')).toHaveLength(3);
  expect(preview.mappedNodes).toBe(1);
  expect(preview.fallbackNodes).toBe(2);
});
