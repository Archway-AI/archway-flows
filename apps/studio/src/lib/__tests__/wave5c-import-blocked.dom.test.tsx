import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { ImportSummary } from '../../app/_components/NewAutomationDialog';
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
        {
          name: 'Add channel',
          type: 'n8n-nodes-base.slack',
          parameters: { resource: 'channel', operation: 'create', channel: 'example' },
          credentials: { slackApi: { name: 'Example' } },
          position: [600, 0],
        },
      ],
      connections: {
        'New stock': { main: [[{ node: 'Check inventory', type: 'main', index: 0 }]] },
        'Check inventory': { main: [[{ node: 'Alert team', type: 'main', index: 0 }], [{ node: 'noop', type: 'main', index: 0 }]] },
        'Alert team': { main: [[{ node: 'Add channel', type: 'main', index: 0 }]] },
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
      ['Alert team', 'Outside tool', 'Needs an account'],
      ['noop', 'Placeholder', 'Blocks publishing'],
      ['Add channel', 'Placeholder', 'Blocks publishing'],
    ]);
    expect(dialog.textContent).toContain('“Add channel” is a placeholder. Choosing an account won’t make it run.');
  });

  it('counts the original Shopify step once and marks its row as untranslated', async () => {
    const source = JSON.stringify({
      name: 'Review order',
      steps: [
        { id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create', next: 'lookup' },
        { id: 'lookup', type: 'ACTION', action: 'get_customer_data' },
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
      'Brought in', 'Blocks publishing',
    ]);
  });
});

describe('a turned-off step in the preview', () => {
  const chainOf = (...steps: readonly Record<string, unknown>[]) => {
    const nodes = [{ name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} }, ...steps];
    const connections = Object.fromEntries(
      nodes.slice(1).map((node, index) => [nodes[index]!.name, { main: [[{ node: node.name, type: 'main', index: 0 }]] }]),
    );
    return JSON.stringify({ name: 'Chain', nodes, connections });
  };
  const quiet = (name: string) => ({ name, type: 'n8n-nodes-base.set', disabled: true, parameters: {} });
  const reader = (name: string, field: string) => ({
    ...quiet(name),
    parameters: { values: { string: [{ name: 'to', value: `={{ $json.${field} }}` }] } },
  });
  const chain = (...extra: readonly Record<string, unknown>[]) => chainOf(quiet('Off'), ...extra);
  const getOrders = {
    name: 'Get orders',
    type: 'n8n-nodes-base.shopify',
    parameters: { resource: 'order', operation: 'getAll', returnAll: false, limit: 25 },
  };

  async function open(source: string) {
    const preview = previewStudioImport({ tab: 'n8n', rawText: source });
    if (preview.kind !== 'flow') throw new Error('Expected a flow preview');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mounted = { root, host };
    await act(async () => {
      root.render(
        <>
          <ImportFlowModal
            open
            initialText={source}
            initialAddress="chain"
            dataSource={{} as StudioDataSource}
            onClose={() => undefined}
            onImportedFlow={() => undefined}
            loadConnectedAccounts={async () => ({ status: 'ok', accounts: [] })}
          />
          <section data-summary>
            <ImportSummary preview={preview} />
          </section>
        </>,
      );
    });
    const dialog = document.querySelector('[role="dialog"]')!;
    const states = Array.from(dialog.querySelectorAll('.studio-import-steps tbody tr'), row =>
      Array.from(row.querySelectorAll('td'), cell => cell.textContent?.trim()),
    );
    const turnedOffList = Array.from(dialog.querySelectorAll('section'))
      .find(section => section.querySelector('.studio-field-label')?.textContent === 'Turned-off steps');
    const listed = Array.from(turnedOffList?.querySelectorAll('li') ?? [], item => item.textContent);
    return { dialog: dialog.textContent, summary: host.querySelector('[data-summary]')!.textContent, states, listed };
  }

  it('is shown as blocking, with the reason, when it reads one field after a list step', async () => {
    const { dialog, summary, states, listed } = await open(chainOf(getOrders, reader('Reader', 'email')));
    expect(states).toContainEqual(['Reader', 'Placeholder', 'Blocks publishing']);
    expect(dialog).toContain('Activation blocked');
    expect(dialog).toContain('One turned-off step needs review, so it blocks publishing. Replace it or remove it before publishing.');
    expect(dialog).not.toContain('not block publishing');
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatch(/^Reader: This step was turned off in the file, but it needs review, so it blocks publishing\. .*\(email\).* Replace it or remove it before publishing\.$/);
    expect(summary).toContain('1 turned-off step needs review and blocks publishing. Replace it or remove it before publishing.');
    expect(summary).not.toContain('stays as a placeholder');
    expect(summary).not.toContain('setting up');
  });

  it('counts two of each kind apart in one file', async () => {
    const { dialog, summary, states, listed } = await open(
      chainOf(getOrders, quiet('Quiet'), reader('Reader', 'email'), quiet('Still'), reader('Also', 'name')),
    );
    expect(states.filter(row => row[2] === 'Blocks publishing').map(row => row[0])).toEqual(['Reader', 'Also']);
    expect(states.filter(row => row[2] === 'Not translated').map(row => row[0])).toEqual(['Quiet', 'Still']);
    expect(dialog).toContain('2 turned-off steps need review, so they block publishing. Replace or remove them before publishing.');
    expect(dialog).toContain('2 turned-off steps stay as placeholders that do nothing. They do not block publishing.');
    expect(listed.map(item => item!.split(':')[0])).toEqual(['Reader', 'Also', 'Quiet', 'Still']);
    expect(listed[2]).toBe('Quiet: A step was turned off in the file. It stays as a placeholder.');
    expect(summary).toContain('2 turned-off steps need review and block publishing. Replace or remove them before publishing.');
    expect(summary).toContain('2 turned-off steps stay as placeholders');
    expect(summary).not.toContain('setting up');
  });

  it('uses the plural sentence for two that do not block', async () => {
    const { dialog, summary, listed } = await open(chain(quiet('Still')));
    expect(dialog).toContain('2 turned-off steps stay as placeholders that do nothing. They do not block publishing.');
    expect(dialog).not.toContain('needs review, so');
    expect(dialog).not.toContain('need review, so');
    expect(listed).toEqual([]);
    expect(summary).toContain('2 turned-off steps stay as placeholders');
    expect(summary).not.toContain('block publishing');
  });

  it('is still said to block beside a real placeholder', async () => {
    const { dialog, summary } = await open(
      chainOf(getOrders, reader('Reader', 'email'), { name: 'Mystery', type: 'example.unsupported', parameters: {} }),
    );
    expect(dialog).toContain('1 step stays as an unresolved migration placeholder. Publishing is blocked until you replace or remove it.');
    expect(dialog).toContain('One turned-off step needs review, so it blocks publishing.');
    expect(dialog).not.toContain('not block publishing');
    expect(summary).toContain('1 unresolved migration placeholder blocks publishing until replaced or removed');
    expect(summary).toContain('1 turned-off step needs review and blocks publishing.');
  });

  it('is listed ahead of a long run of steps that do not block', async () => {
    const many = Array.from({ length: 20 }, (_, index) => quiet(`Quiet ${index + 1}`));
    const { listed } = await open(chainOf(getOrders, ...many, reader('Reader', 'email')));
    expect(listed).toHaveLength(20);
    expect(listed[0]).toMatch(/^Reader: .*needs review, so it blocks publishing/);
  });

  it('is not said to stay as a placeholder in the short list of a refused file', async () => {
    const agent = { name: 'Agent', type: '@n8n/n8n-nodes-langchain.agent', parameters: { promptType: 'define', text: 'hi' } };
    const { dialog, listed } = await open(chainOf(getOrders, reader('Reader', 'email'), quiet('Quiet'), agent));
    expect(dialog).toContain('Blocked');
    expect(listed).toEqual([
      'Reader: This step was turned off in the file. Nothing from this file is saved.',
      'Quiet: This step was turned off in the file. Nothing from this file is saved.',
    ]);
  });

  it('is listed as a placeholder and is not said to block', async () => {
    const { dialog, summary, states } = await open(chain());
    expect(states).toContainEqual(['Off', 'Placeholder', 'Not translated']);
    expect(dialog).toContain('A step was turned off in the file. It stays as a placeholder.');
    expect(dialog).toContain('One turned-off step stays as a placeholder that does nothing. It does not block publishing.');
    expect(dialog).not.toContain('Blocks publishing');
    expect(dialog).not.toContain('Activation blocked');
    expect(dialog).not.toContain('Replace');
    expect(summary).toContain('1 turned-off step stays as a placeholder');
    expect(summary).not.toContain('setting up');
    expect(summary).not.toContain('publishing until');
  });

  it('is not counted with the steps that do block', async () => {
    const { dialog, summary, states } = await open(chain({ name: 'Mystery', type: 'example.unsupported', parameters: {} }));
    expect(states.map(row => row[2]).filter(state => state === 'Blocks publishing')).toHaveLength(1);
    expect(states).toContainEqual(['Off', 'Placeholder', 'Not translated']);
    expect(dialog).toContain('1 step stays as an unresolved migration placeholder.');
    expect(summary).toContain('1 unresolved migration placeholder blocks publishing');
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
