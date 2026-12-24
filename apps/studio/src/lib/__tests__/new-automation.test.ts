import { describe, expect, it } from 'vitest';
import { validateFlowDefinition } from '@archwayai/flows-config';
import { blankAutomation, saveImported } from '../new-automation';
import { createStandaloneDataSource } from '../standalone-catalog';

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
    expect((await saveImported(source, imported, '')).slug).toBe('paid-orders');
    expect((await saveImported(source, imported, '')).slug).toBe('paid-orders-2');
    await expect(saveImported(source, imported, 'paid-orders')).rejects.toMatchObject({ status: 409 });
  });
});
