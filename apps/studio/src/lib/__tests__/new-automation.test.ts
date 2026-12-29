import { describe, expect, it } from 'vitest';
import { validateFlowDefinition } from '@archwayai/flows-config';
import { commitImportedStudioFlow } from '../import-flow';
import { blankAutomation, readImport } from '../new-automation';
import { createStandaloneDataSource } from '../standalone-catalog';
import { validateStudioFlow } from '../validation';

describe('a new empty automation', () => {
  it('is a draft the server accepts, whichever way it starts', () => {
    for (const choice of ['manual', 'schedule', 'form', 'chat', 'webhook', 'webhook:stripe']) {
      const draft = blankAutomation('Order check', '', choice);
      expect(draft.slug).toBe('order-check');
      expect(validateFlowDefinition(draft, { strict: false }).findings.filter(f => f.severity === 'error'), choice).toEqual([]);
    }
    expect(blankAutomation('', '', 'webhook:stripe').trigger).toEqual({ id: 'start', type: 'webhook', provider: 'stripe' });
  });

  it('takes the chosen address name, and makes one when the name gives none', () => {
    expect(blankAutomation('Order check', 'mine', 'manual').slug).toBe('mine');
    expect(blankAutomation('!!!', '', 'manual').slug).toMatch(/^flow-/);
    expect(blankAutomation('  ', '', 'manual').title).toBe('Untitled automation');
  });
});

describe('saving an imported automation', () => {
  it('takes the next free address name, unless one was chosen', async () => {
    const source = createStandaloneDataSource();
    const imported = blankAutomation('Paid orders', '', 'manual');
    expect((await commitImportedStudioFlow(source, imported, '')).slug).toBe('paid-orders');
    expect((await commitImportedStudioFlow(source, imported, '')).slug).toBe('paid-orders-2');
    await expect(commitImportedStudioFlow(source, imported, 'paid-orders')).rejects.toMatchObject({ status: 409 });
  });

  it('says without a server what starts an automation and how its last test run ended', async () => {
    const source = createStandaloneDataSource();
    const { slug } = await commitImportedStudioFlow(source, blankAutomation('Paid orders', '', 'manual'), '');
    const summary = async () => (await source.listFlowSummaries()).find(item => item.slug === slug);
    expect(await summary()).toMatchObject({ trigger: { type: 'manual' }, lastRun: null });
    const run = await source.simulateFlow(slug);
    expect((await summary())?.lastRun).toMatchObject({ id: run.id, status: run.status, dryRun: true });
    expect((await source.listRuns({ status: `failed,${run.status}` })).map(item => item.id)).toEqual([run.id]);
    expect(await source.listRuns({ status: 'cancelled' })).toEqual([]);
  });
});

describe('reading a file', () => {
  const shopify = {
    name: 'Tag big orders',
    steps: [
      { id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create', next: 'w1' },
      { id: 'w1', type: 'WAIT', properties: { duration: 'PT1H' } },
    ],
  };

  it('knows an Archway file, an n8n export and a Shopify Flow export apart', () => {
    const own = readImport(JSON.stringify(blankAutomation('Order check', '', 'manual')), '');
    expect(own).toMatchObject({ kind: 'native', definition: { slug: 'order-check' } });
    expect(readImport(JSON.stringify({ name: 'Paid', nodes: [{ id: '1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} }], connections: {} }), '')).toMatchObject({ kind: 'flow', source: 'n8n' });
    expect(readImport(JSON.stringify(shopify), 'mine')).toMatchObject({ kind: 'flow', source: 'shopify', ok: true, definition: { slug: 'mine' } });
  });

  it('keeps every step of a Shopify Flow export that lists named steps as nodes', () => {
    const named = { name: shopify.name, nodes: shopify.steps.map(step => ({ ...step, name: step.id })) };
    expect(readImport(JSON.stringify(named), '')).toMatchObject({ kind: 'flow', source: 'shopify', mappedNodes: 2 });
  });

  it('refuses in words what is none of these, is too large, or has an address name that cannot be used', () => {
    expect(readImport('{"nodes": [', '')).toMatchObject({ kind: 'error', message: 'Finish the JSON before importing.' });
    for (const text of ['[]', '7', '{"hello":"world"}']) {
      expect(readImport(text, ''), text).toMatchObject({ kind: 'error', message: 'Use an n8n, Shopify Flow or Archway definition.' });
    }
    expect(readImport(' '.repeat(2_000_000) + '{}', '')).toMatchObject({ kind: 'error', message: 'Choose a readable file no larger than 1 MiB.' });
    expect(readImport(JSON.stringify(shopify), 'NOT GOOD')).toMatchObject({ kind: 'error', message: 'This address name cannot be used.' });
    expect(readImport('   ', '')).toBeNull();
  });

  it('keeps the Check warning when an n8n export imported from New automation had a typed-in key left out', () => {
    const withInlineKey = {
      name: 'Fetch orders',
      nodes: [
        { id: '1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
        {
          id: '2',
          name: 'Fetch',
          type: 'n8n-nodes-base.httpRequest',
          typeVersion: 4,
          position: [200, 0],
          parameters: {
            method: 'GET',
            url: 'https://api.example.com/v1/orders',
            sendHeaders: true,
            headerParameters: { parameters: [{ name: 'X-API-Key', value: 'inline_demo_key_1234567890' }] },
          },
        },
      ],
      connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
    };
    const imported = readImport(JSON.stringify(withInlineKey), '');
    expect(imported).toMatchObject({ kind: 'flow', source: 'n8n', ok: true });
    if (!imported || imported.kind !== 'flow' || !imported.definition) throw new Error('expected flow import');
    const summary = validateStudioFlow(imported.definition, undefined, { connectedAccounts: [] });
    expect(
      summary.findings.some(
        f => f.rule === 'ACCOUNT_STATUS_WARNING' && f.message === 'The key typed into this step is not brought in. Set the sign-in in the step.',
      ),
    ).toBe(true);
  });
});
