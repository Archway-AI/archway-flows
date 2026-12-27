import {
  BUILTIN_ESTATE_MANIFESTS,
  createEstateExtensionRegistry,
  type ExtensionManifest,
} from '@archwayai/flows-extensions';
import type { FrameConsole } from '@archwayai/ui/frame';
import { describe, expect, it } from 'vitest';
import { appStatus, findAppSteps, listAppSteps, stepSummary } from '../app-steps';
import { PLAIN_STEPS } from '../plain-steps';

const builtIn = BUILTIN_ESTATE_MANIFESTS as unknown as ExtensionManifest[];
const apps = listAppSteps(builtIn);
const found = (query: string, kind: Parameters<typeof findAppSteps>[2] = '') =>
  findAppSteps(apps, query, kind).map(app => [app.name, app.hits.map(step => step.name)]);

const ownPack: ExtensionManifest = {
  schema: 'archway.flow-extension.v1',
  appSlug: 'warehouse',
  version: '1.0.0',
  title: 'Warehouse',
  description: 'Imported from OpenAPI.',
  triggers: [],
  queries: [],
  actions: [
    {
      id: 'warehouse.print_label',
      title: 'Print label',
      toolOrOperation: 'warehouse_print_label',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      sideEffects: 'idempotent',
      defaultRisk: 'low',
    },
  ],
  pickers: [],
};

const STORES = ['Fieldwork Goods', 'Harbor Supply', 'North Shop'].map((name, index) => ({ id: `s${index + 1}`, name }));
const console_ = (role: string, on: string[], storeIds: string[] = []) =>
  ({ org: { id: 'org_1', name: 'Org', role }, stores: STORES, apps: on.map(slug => ({ slug, storeIds })) }) as unknown as FrameConsole;

describe('App steps', () => {
  it('has a plain name and sentence for every built-in step, and for nothing else', () => {
    const ids = builtIn.flatMap(manifest =>
      [...manifest.triggers, ...manifest.queries, ...manifest.actions].map(item => item.id),
    );
    expect(Object.keys(PLAIN_STEPS).sort()).toEqual(ids.sort());
    for (const { name, text } of Object.values(PLAIN_STEPS)) {
      expect(name).not.toMatch(/[_—]/);
      expect(text).toMatch(/^[A-Z][^_—]*\.$/);
    }
    for (const app of apps) {
      const names = app.steps.map(step => step.name);
      expect(new Set(names).size, app.name).toBe(names.length);
    }
  });

  it('counts events, lookups and actions for each app and leaves pickers out', () => {
    expect(apps.map(app => `${app.name}: ${stepSummary(app.steps)}`)).toEqual([
      'Commerce: 7 events, 6 lookups, 2 actions',
      'Subscriptions: 6 events, 25 lookups, 4 actions',
      'Reviews: 5 events, 4 lookups, 2 actions',
      'Campaigns: 5 events, 4 lookups, 5 actions',
      'Convert: 5 events, 4 lookups, 3 actions',
      'Help Desk: 5 events, 3 lookups, 6 actions',
      'CRM: 7 events, 8 lookups, 9 actions',
    ]);
  });

  it('shows the hash that automations pin, for lookups and actions only', () => {
    const tools = createEstateExtensionRegistry().exportConnectToolDescriptors();
    for (const step of apps.flatMap(app => app.steps)) {
      if (step.kind === 'event') expect(step.schemaHash).toBeUndefined();
      else expect(step.schemaHash).toBe(tools[step.operation]!.schemaHash);
    }
  });

  it('returns only the steps that match a search or a type', () => {
    expect(found('hold fulfil')).toEqual([['Commerce', ['Hold fulfillment']]]);
    expect(found('billing attempt')).toEqual([['Subscriptions', ['Payment failed']]]);
    expect(found('help desk', 'lookup')).toEqual([['Help Desk', ['Get ticket', 'Get customer history', 'Get ticket deadline']]]);
    expect(found('recovery email reservations', 'lookup')).toEqual([['Subscriptions', [
      'Review recovery email reservations', 'Review recovery email reservations in Connect',
    ]]]);
    expect(found('recovery email reservations', 'action')).toEqual([]);
    expect(found('consolidation status', 'lookup')).toEqual([['Subscriptions', [
      'Check consolidation status', 'Check consolidation status in Connect',
    ]]]);
    expect(found('consolidation', 'action')).toEqual([]);
    expect(found('gift checkout decisions', 'lookup')).toEqual([['Subscriptions', [
      'Review gift checkout decisions', 'Review gift checkout decisions in Connect',
    ]]]);
    expect(found('gift checkout', 'action')).toEqual([]);
    expect(found('payment recovery by horizon', 'lookup')).toEqual([['Subscriptions', [
      'Review payment recovery by horizon', 'Review payment recovery by horizon in Connect',
    ]]]);
    expect(found('payment recovery by horizon', 'action')).toEqual([]);
    expect(found('paid retention after a save offer', 'lookup')).toEqual([['Subscriptions', [
      'Review paid retention after a save offer', 'Review paid retention after a save offer in Connect',
    ]]]);
    expect(found('paid retention after a save offer', 'action')).toEqual([]);
    expect(found('no such thing')).toEqual([]);
  });

  it('uses the manifest text for a pack of the organization', () => {
    const [app] = listAppSteps([ownPack]);
    expect(app!.name).toBe('Warehouse');
    expect(app!.steps.map(step => [step.name, step.text])).toEqual([['Print label', '']]);
    expect(app!.steps[0]!.schemaHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('says an app is not turned on only when Console can tell', () => {
    expect(appStatus('convert', 'none')).toBeUndefined();
    expect(appStatus('convert', 'unavailable')).toBeUndefined();
    expect(appStatus('convert', console_('owner', ['convert']))).toEqual({ on: true, words: 'On' });
    expect(appStatus('convert', console_('owner', []))).toEqual({ on: false, words: 'Not turned on' });
    expect(appStatus('convert', console_('admin', []))).toEqual({ on: false, words: 'Not turned on' });
    expect(appStatus('convert', console_('member', []))).toBeUndefined();
    expect(appStatus('warehouse', console_('owner', []))).toBeUndefined();
  });

  it('says which stores an app is on in when those are not all of them', () => {
    const words = (storeIds: string[]) => appStatus('convert', console_('member', ['convert'], storeIds))?.words;
    expect(words([])).toBe('On');
    expect(words(['s1'])).toBe('On in Fieldwork Goods');
    expect(words(['s1', 's3'])).toBe('On in 2 stores');
    expect(words(['s1', 's2', 's3'])).toBe('On');
  });
});
