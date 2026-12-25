import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { ImportFlowModal } from '../../components/ImportFlowModal';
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
