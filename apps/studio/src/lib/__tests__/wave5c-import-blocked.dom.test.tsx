import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { ImportFlowModal, PlaceholderStepList } from '../../components/ImportFlowModal';
import { previewStudioImport } from '../import-flow';
import type { StudioDataSource } from '../types';
import type { ConnectedAccount } from '../wave5c-api';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const blockedFile = JSON.stringify({
  name: 'Blocked Sync',
  nodes: [
    { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {}, position: [0, 0] },
    {
      name: 'Fetch',
      type: 'n8n-nodes-base.httpRequest',
      parameters: { method: 'GET', url: '={{ $json.host }}/orders', authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' },
      credentials: { httpBearerAuth: { id: '1', name: 'Orders' } },
      position: [200, 0],
    },
  ],
  connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
});

const accounts: ConnectedAccount[] = [
  { profileSlug: 'orders', displayName: 'Orders', url: 'https://orders.example.com/mcp', authKind: 'header_ref', credentialRef: 'connect:orders/real_key', enabled: true, status: 'connected' },
];

let mounted: { root: Root; host: HTMLElement } | null = null;

afterEach(async () => {
  if (mounted) {
    const current = mounted;
    mounted = null;
    await act(async () => current.root.unmount());
    current.host.remove();
  }
});

describe('a blocked import file', () => {
  it('shows Blocked without the account checklist or any Connected label', async () => {
    const preview = previewStudioImport({ tab: 'n8n', rawText: blockedFile, slug: 'blocked-sync' });
    expect(preview.ok).toBe(false);
    expect(preview.kind === 'flow' && preview.credentialMappings.length).toBeGreaterThan(0);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mounted = { root, host };
    await act(async () => {
      root.render(
        <ImportFlowModal
          open
          dataSource={{} as StudioDataSource}
          onClose={() => undefined}
          onImportedFlow={() => undefined}
          loadConnectedAccounts={async () => ({ status: 'ok', accounts })}
        />,
      );
    });
    const area = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea');
    expect(area).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(area, blockedFile);
      area?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Blocked');
    expect(dialog.textContent).not.toContain('Connected');
    expect(dialog.textContent).not.toContain('chosen');
    expect(dialog.querySelector('select')).toBeNull();
  });
});

describe('import preview step names', () => {
  it('keeps the source step distinct from its translation and any missing account', async () => {
    const source = JSON.stringify({
      name: 'Inventory alert',
      nodes: [
        { name: 'New stock', type: 'n8n-nodes-base.shopifyTrigger', parameters: { topic: 'products/update' }, position: [0, 0] },
        {
          name: 'Check inventory',
          type: 'n8n-nodes-base.if',
          parameters: { conditions: { number: [{ value1: '={{ $json.stock }}', operation: 'smaller', value2: 10 }] } },
          position: [200, 0],
        },
        {
          name: 'Alert team',
          type: 'n8n-nodes-base.slack',
          parameters: { resource: 'message', operation: 'post', channel: 'example', text: 'Example' },
          credentials: { slackApi: { name: 'Example' } },
          position: [400, 0],
        },
        { name: 'noop', type: 'example.unsupported', parameters: {}, position: [400, 100] },
      ],
      connections: {
        'New stock': { main: [[{ node: 'Check inventory', type: 'main', index: 0 }]] },
        'Check inventory': { main: [[{ node: 'Alert team', type: 'main', index: 0 }], [{ node: 'noop', type: 'main', index: 0 }]] },
      },
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mounted = { root, host };
    await act(async () => {
      root.render(
        <ImportFlowModal
          open
          initialText={source}
          initialAddress="inventory-alert"
          dataSource={{} as StudioDataSource}
          onClose={() => undefined}
          onImportedFlow={() => undefined}
          loadConnectedAccounts={async () => ({ status: 'ok', accounts: [] })}
        />,
      );
    });
    const dialog = document.querySelector('[role="dialog"]')!;
    const rows = Array.from(dialog.querySelectorAll('.studio-import-steps tbody tr'), row =>
      Array.from(row.querySelectorAll('td'), cell => cell.textContent?.trim()),
    );
    expect(rows).toEqual([
      ['Shopify trigger', 'Webhook', 'Brought in'],
      ['Check inventory', 'Check', 'Brought in'],
      ['Alert team', 'Placeholder', 'Not translated'],
      ['noop', 'Placeholder', 'Not translated'],
    ]);
    expect(dialog.textContent).toContain('Needs an account');
    expect(dialog.textContent).toContain('Choosing an account');
  });

  it('counts the original Shopify step once and marks both generated rows as untranslated', async () => {
    const source = JSON.stringify({
      name: 'Review order',
      steps: [
        { id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create', next: 'tag' },
        { id: 'tag', type: 'ACTION', action: 'add_order_tags', properties: { tags: ['vip', 'review'] } },
      ],
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mounted = { root, host };
    await act(async () => {
      root.render(
        <ImportFlowModal
          open
          initialTab="shopify"
          initialText={source}
          initialAddress="review-order"
          dataSource={{} as StudioDataSource}
          onClose={() => undefined}
          onImportedFlow={() => undefined}
          loadConnectedAccounts={async () => ({ status: 'ok', accounts: [] })}
        />,
      );
    });
    const dialog = document.querySelector('[role="dialog"]')!;
    const summary = Array.from(dialog.querySelectorAll('.studio-run-facts dt'))
      .find(label => label.textContent === 'Steps brought in')?.parentElement;
    expect(summary?.querySelector('dd')?.textContent).toBe('1 of 2');
    expect(summary?.querySelector('span')?.textContent).toBe('1 not translated');
    const rows = dialog.querySelectorAll('.studio-import-steps tbody tr');
    expect(Array.from(rows, row => row.lastElementChild?.textContent?.trim())).toEqual([
      'Brought in', 'Not translated', 'Not translated',
    ]);
  });
});

it('distinguishes a long list of generated placeholders from original step counts', async () => {
  const warnings = Array.from({ length: 22 }, (_, index) => ({
    nodeId: String(index), title: 'Order tag', message: 'Needs setup.',
  }));
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => { root.render(<PlaceholderStepList warnings={warnings} />); });
  expect(host.querySelectorAll('li')).toHaveLength(20);
  expect(host.textContent).toContain('Showing the first 20 of 22 placeholders');
  expect(host.textContent).not.toContain('22 steps');
});
