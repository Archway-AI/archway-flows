import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { auditFlowAccountRequirements, type N8nCredentialMapping } from '@archwayai/flows-config';
import { CredentialMappingChecklist, ImportReachList } from '../../components/ImportFlowModal';
import { NodeInspector } from '../../components/NodeInspector';
import { runCodePreviewGuarded, tokenizeCode } from '../code-editor-utils';
import {
  applyHiddenOverrides,
  evaluateTestCondition,
  formatTestValue,
  isHiddenValue,
  maskHiddenValues,
  withHiddenOverride,
  NO_HIDDEN_OVERRIDES,
} from '../hidden-test-values';
import {
  applyImportAccounts,
  chooseImportAccount,
  clearInlineUnbroughtForNode,
  describeImportIssue,
  findStepsNeedingAccount,
  fittingAccounts,
  groupImportAccountNeeds,
  importNodeTypes,
  plainImportText,
  previewStudioImport,
  pruneStaleCredentialMappings,
  resolveImportAccounts,
  seedImportAccountDrafts,
  summarizeImportReach,
} from '../import-flow';
import type { StudioDataSource, StudioFlow } from '../types';
import { validateStudioFlow } from '../validation';
import type { ConnectedAccount } from '../wave5c-api';

const noop = () => undefined;

const account = (profileSlug: string, displayName: string, extra: Partial<ConnectedAccount> = {}): ConnectedAccount => ({
  profileSlug,
  displayName,
  url: `https://${profileSlug}.example.com/mcp`,
  authKind: 'header_ref',
  credentialRef: `connect:${profileSlug}/real_key`,
  enabled: true,
  status: 'connected',
  ...extra,
});

const mapping = (id: string, credentialType: string, credentialName: string, profile: string, extra: Partial<N8nCredentialMapping> = {}): N8nCredentialMapping => ({
  id,
  n8nNodeId: id,
  n8nNodeName: `Step ${id}`,
  n8nNodeType: 'n8n-nodes-base.httpRequest',
  credentialType,
  credentialName,
  suggestedConnectProfile: profile,
  suggestedCredentialRef: `connect:${profile}/file_key_${id}`,
  targetFlowNodeId: `node_${id}`,
  required: true,
  resolved: false,
  ...extra,
});

const checklist = (state: ReturnType<typeof resolveImportAccounts>, accounts: readonly ConnectedAccount[]) =>
  renderToStaticMarkup(
    <CredentialMappingChecklist
      rows={state.rows}
      developerRows={state.developerRows}
      accountsState={{ phase: 'ok', accounts }}
      connectionsHref="https://console.example.com/connect"
      blockingError={state.blockingError}
      onChooseAccount={noop}
      onDeveloperChange={noop}
    />,
  );

describe('Review 43 imports: accounts', () => {
  const two = [
    mapping('a', 'klaviyoApi', 'Shop Klaviyo', 'klaviyo', { resolved: true }),
    mapping('b', 'zendeskApi', 'Support Zendesk', 'zendesk', { resolved: true }),
  ];

  it('keeps placeholder repair separate from account and trigger setup', () => {
    const mappings = [
      mapping('notice', 'slackApi', 'Alerts', 'slack'),
      mapping('lookup', 'slackApi', 'Alerts', 'slack'),
      mapping('start', 'webhookAuth', 'Trigger', 'shopify'),
    ];
    const render = (accounts: ConnectedAccount[], placeholderId = 'node_notice') => {
      const drafts = seedImportAccountDrafts(mappings, accounts, undefined, 'node_start');
      const state = resolveImportAccounts(mappings, accounts, drafts, 'node_start');
      return renderToStaticMarkup(
        <CredentialMappingChecklist
          rows={state.rows}
          developerRows={[]}
          placeholderWarnings={[{ nodeId: placeholderId, title: 'Step notice', message: 'Not translated' }]}
          triggerSignInExcluded={state.triggerSignInExcluded}
          accountsState={{ phase: 'ok', accounts }}
          onChooseAccount={noop}
          onDeveloperChange={noop}
        />,
      );
    };

    const missing = render([]);
    expect(missing).toContain('“Step notice” is a placeholder');
    expect(render([], 'node_unrelated')).not.toContain('is a placeholder');
    expect(missing).toContain('Connect Slack');
    expect(missing).toContain('2 steps still need an account');
    expect(missing).toContain('sign-in is not brought in');
    const connected = render([account('slack', 'Slack')]);
    expect(connected).toContain('Connected');
    expect(connected).toContain('Choosing an account won’t make it run');
    expect(connected).not.toContain('still need an account');
    const expired = render([account('slack', 'Slack', { status: 'unauthorized' })]);
    expect(expired).toContain('Sign in again in Connections');
    expect(expired).toContain('Replace or remove it before publishing');
  });

  it('gives every credential its own row and never joins two services', () => {
    const needs = groupImportAccountNeeds(two);
    expect(needs.map(need => need.serviceLabel)).toEqual(['Klaviyo', 'Zendesk']);
    expect(needs.map(need => need.steps.map(step => step.title))).toEqual([['Step a'], ['Step b']]);
    const accounts = [account('klaviyo', 'Klaviyo', { status: 'unauthorized' })];
    const state = resolveImportAccounts(two, accounts, seedImportAccountDrafts(two, accounts));
    expect(state.rows).toHaveLength(2);
    expect(state.rows.map(row => row.chosen)).toEqual(['', '']);
    expect(state.rows.every(row => !row.connected)).toBe(true);
    expect(state.stepsNeedingAccount.map(step => step.title)).toEqual(['Step a', 'Step b']);
  });

  it('writes Connected only for a connected account and otherwise says Needs a new sign-in with the Connections link', () => {
    const single = [mapping('a', 'klaviyoApi', 'Shop Klaviyo', 'klaviyo', { resolved: true })];
    const expired = [account('klaviyo', 'Klaviyo', { status: 'unauthorized' })];
    const singleState = resolveImportAccounts(single, expired, seedImportAccountDrafts(single, expired));
    const singleHtml = checklist(singleState, expired);
    expect(singleHtml).toContain('Needs a new sign-in');
    expect(singleHtml).toContain('href="https://console.example.com/connect"');
    const healthy = [account('klaviyo', 'Klaviyo'), account('zendesk', 'Zendesk')];
    const twoState = resolveImportAccounts(two, healthy, seedImportAccountDrafts(two, healthy));
    const ok = checklist(twoState, healthy);
    expect(ok).toContain('0 of 2 chosen');
    expect(ok).toContain('An automation can use one account for its web requests.');
  });

  it('matches an account only on its whole name, never on a part of a name or an address', () => {
    const generic = [mapping('c', 'httpHeaderAuth', 'com', 'com')];
    const [need] = groupImportAccountNeeds(generic);
    const lookalikes = [
      account('example-site', 'example.com', { url: 'https://example.com/mcp' }),
      account('comms', 'Comms'),
      account('klaviyo-eu', 'Klaviyo EU'),
    ];
    expect(fittingAccounts(need!, lookalikes)).toEqual([]);
    const exact = [account('com', 'com')];
    expect(fittingAccounts(need!, exact).map(item => item.profileSlug)).toEqual(['com']);
    const klaviyo = groupImportAccountNeeds([two[0]!])[0]!;
    expect(fittingAccounts(klaviyo, lookalikes)).toEqual([]);
    expect(fittingAccounts(klaviyo, [account('klaviyo', 'Klaviyo')]).map(item => item.profileSlug)).toEqual(['klaviyo']);
  });

  it('uses the chosen account\'s own reference and not a key made from the file', () => {
    const accounts = [account('klaviyo', 'Klaviyo')];
    const [need] = groupImportAccountNeeds([two[0]!]);
    const drafts = chooseImportAccount({}, need!, two, accounts[0]!);
    expect(drafts.a).toEqual({ id: 'a', connectProfile: 'klaviyo', credentialRef: 'connect:klaviyo/real_key' });
    const state = resolveImportAccounts(two, accounts, { ...seedImportAccountDrafts(two, accounts), ...drafts });
    expect(state.rows[0]!.connected).toBe(true);
    const fabricated = { ...drafts, a: { id: 'a', connectProfile: 'klaviyo', credentialRef: 'connect:klaviyo/file_key_a' } };
    expect(resolveImportAccounts(two, accounts, fabricated).rows[0]!.chosen).toBe('');
    const withoutRef = [account('klaviyo', 'Klaviyo', { credentialRef: undefined })];
    expect(fittingAccounts(need!, withoutRef)).toEqual([]);
  });

  it('keeps the account step list for Check and Publish in step with what the window promises', () => {
    const definition = {
      nodes: [
        { id: 'node_a', title: 'Send to Klaviyo', headers: { Authorization: { $secretRef: 'connect:klaviyo/real_key' } } },
        { id: 'node_b', title: 'Send to Zendesk', headers: { Authorization: { $secretRef: 'connect:zendesk/real_key' } } },
        { id: 'node_c', title: 'Plain step' },
      ],
    };
    const accounts = [account('klaviyo', 'Klaviyo'), account('zendesk', 'Zendesk', { status: 'unauthorized' })];
    expect(findStepsNeedingAccount(definition as unknown as StudioFlow, accounts).map(step => step.title)).toEqual(['Send to Zendesk']);
    expect(findStepsNeedingAccount(definition as unknown as StudioFlow, [])).toHaveLength(0);
    const applied = applyImportAccounts(
      definition as unknown as StudioFlow,
      [],
      accounts,
      {},
    );
    expect(applied.ok).toBe(true);
  });
});

describe('Review 43 Check: a step without a connected account', () => {
  const flow = {
    schema: 'archway.flows.definition.v1',
    slug: 'sync',
    title: 'Sync',
    tenant: { connectProfileSlug: 'test' },
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'send', type: 'noop', title: 'Send', config: { headers: { Authorization: { $secretRef: 'connect:klaviyo/real_key' } } } },
    ],
    edges: [{ from: 'start', to: 'send', port: 'out' }],
  } as unknown as StudioFlow;

  it('lists the step under Must fix and stops publishing, but only when the accounts are known', () => {
    const unknown = validateStudioFlow(flow, undefined, { connectedAccounts: null });
    expect(unknown.findings.some(finding => finding.rule === 'ACCOUNT_REQUIRED')).toBe(false);
    const missing = validateStudioFlow(flow, undefined, { connectedAccounts: [] });
    const warning = missing.findings.find(item => item.rule === 'ACCOUNT_STATUS_WARNING');
    expect(warning).toMatchObject({ severity: 'warning', path: '$.nodes.0' });
    expect(missing.ok).toBe(true);
    const expired = validateStudioFlow(flow, undefined, { connectedAccounts: [{ profileSlug: 'klaviyo', enabled: true, status: 'unauthorized' }] });
    expect(expired.findings.some(item => item.rule === 'ACCOUNT_REQUIRED')).toBe(true);
    const connected = validateStudioFlow(flow, undefined, { connectedAccounts: [{ profileSlug: 'klaviyo', enabled: true, status: 'connected' }] });
    expect(connected.findings.some(item => item.rule === 'ACCOUNT_REQUIRED')).toBe(false);
  });
});

describe('Review 43 imports: where data goes and plain words', () => {
  const definition = {
    nodes: [
      { id: 'post', type: 'http_request', title: 'Tell the CRM', url: 'https://hooks.partner.example/orders?x=1' },
      { id: 'again', type: 'http_request', title: 'Tell the CRM again', url: 'https://hooks.partner.example/other' },
      { id: 'inside', type: 'http_request', title: 'Call Archway', url: 'https://api.archwayai.com/v1/x' },
      { id: 'dynamic', type: 'http_request', title: 'Built address', url: { $expr: 'trigger.url' } },
      { id: 'js', type: 'code', title: 'Tidy the order', language: 'javascript', code: 'return input;' },
      { id: 'wasm', type: 'code', title: 'Compiled', wasmBase64: 'AA==' },
      { id: 'shell', type: 'cli', title: 'Run the exporter' },
      { id: 'noop', type: 'noop', title: 'Nothing' },
    ],
  };

  it('names each outside host once and each step that holds code', () => {
    const reach = summarizeImportReach(definition);
    expect(reach.hosts).toEqual(['hooks.partner.example']);
    expect(reach.openDestinations).toEqual(['Built address']);
    expect(reach.codeSteps).toEqual(['Tidy the order', 'Run the exporter']);
    expect(summarizeImportReach(null)).toEqual({ hosts: [], openDestinations: [], codeSteps: [] });
    const html = renderToStaticMarkup(<ImportReachList reach={reach} />);
    expect(html).toContain('Sends data to hooks.partner.example');
    expect(html).toContain('Contains code: Tidy the order');
    expect(html).toContain('Contains code: Run the exporter');
    expect(renderToStaticMarkup(<ImportReachList reach={summarizeImportReach({ nodes: [] })} />)).toBe('');
  });

  it('turns technical messages into plain ones', () => {
    expect(describeImportIssue({ code: 'INVALID_JSON', message: 'Unexpected token } in JSON at position 4' }, 'error')).toBe('This file could not be read. Check that you copied all of it.');
    expect(describeImportIssue({ code: 'SOME_NEW_CODE', message: 'Imported as a noop placeholder using $secretRef' }, 'warning')).toBe('Part of this file needs a look before you publish.');
    expect(describeImportIssue({ code: 'SOME_NEW_CODE', message: 'The Slack step has no channel.' }, 'warning')).toBe('The Slack step has no channel.');
    expect(describeImportIssue({ code: 'N8N_HTTP_AUTH_MAPPED', message: 'Mapped to a header' }, 'warning')).toContain('Connected accounts');
    expect(describeImportIssue({ code: 'N8N_CREDENTIALS_STRIPPED', message: 'Credentials removed' }, 'warning')).toContain('sign-in');
    expect(describeImportIssue({ code: 'N8N_UNSUPPORTED_NODE', message: 'Node converted to noop' }, 'warning')).toContain('placeholder');
    expect(describeImportIssue({ code: 'OPENAPI_WARNING', message: 'no supported security scheme found; authKind defaulted to api_key' }, 'warning')).toContain('API key');
    expect(summarizeImportReach({ nodes: [{ id: 'shell_step_42', type: 'cli' }] }).codeSteps).toEqual(['Shell step 42']);
    expect(plainImportText('2 nodes mapped', 'Fallback')).toBe('Fallback');
    expect(plainImportText('Left empty on purpose.', 'Fallback')).toBe('Left empty on purpose.');
  });
});

describe('Review 43 hidden values', () => {
  const tags = { op: 'contains', path: 'customer.tags', value: 'vip' };

  it('cannot tell when a hidden mark sits inside a text, an object or a cut list', () => {
    expect(isHiddenValue('Hello [redacted]')).toBe(true);
    expect(isHiddenValue('long text…[truncated]')).toBe(true);
    expect(isHiddenValue({ a: { b: ['x', '[redacted]'] } })).toBe(true);
    expect(isHiddenValue({ items: [1, 2], __archwayTruncated: '[truncated]' })).toBe(true);
    expect(isHiddenValue({ id: 5, tags: ['a'] })).toBe(false);
    expect(evaluateTestCondition({ op: 'eq', path: 'greeting', value: 'Hello Ada' }, { greeting: 'Hello [redacted]' }).status).toBe('cant_tell');
    expect(evaluateTestCondition({ op: 'exists', path: 'customer', value: true }, { customer: { id: 1, email: '[redacted]' } }).status).toBe('cant_tell');
    expect(evaluateTestCondition({ op: 'exists', path: 'customer.id', value: true }, { customer: { id: 1, email: '[redacted]' } })).toEqual({ status: 'decided', value: true });
    expect(evaluateTestCondition({ op: 'any', path: 'items', where: { op: 'eq', path: 'sku', value: 'z' } }, { items: [{ sku: 'a' }, '[truncated]'] }).status).toBe('cant_tell');
    expect(evaluateTestCondition({ op: 'any', path: 'items', where: { op: 'eq', path: 'sku', value: 'a' } }, { items: [{ sku: 'a' }] })).toEqual({ status: 'decided', value: true });
    expect(evaluateTestCondition({ op: 'exists', path: 'wide.field_150', value: true }, { wide: { field_1: 1, __archwayTruncated: '[truncated]' } }).status).toBe('cant_tell');
    expect(evaluateTestCondition({ op: 'exists', path: 'checkout_token', value: true }, { checkout_token: '[redacted]' }).status).toBe('cant_tell');
  });

  it('checks a formula that reads a whole object holding hidden keys', () => {
    const trigger = { customer: { id: 1, tags: '[redacted]' }, order_number: 1042 };
    expect(evaluateTestCondition({ $expr: 'jsonLength(trigger.customer) > 1' }, { trigger }).status).toBe('cant_tell');
    expect(evaluateTestCondition({ $expr: 'trigger.order_number > 1000' }, { trigger })).toEqual({ status: 'formula' });
  });

  it('shows Hidden and Cut short in place of the marks, inside texts too', () => {
    expect(formatTestValue('Hello [redacted]')).toBe('Hello Hidden');
    expect(formatTestValue('abc[truncated]')).toBe('abcCut short');
    expect(maskHiddenValues({ list: ['[redacted]', 'x', '[truncated]'] })).toEqual({ list: ['Hidden', 'x', 'Cut short'] });
  });

  it('lets your own data fill fields inside lists', () => {
    const data = { lines: [{ sku: 'a', name: '[redacted]' }, { sku: 'b', name: '[redacted]' }] };
    const condition = { op: 'any', path: 'lines', where: { op: 'eq', path: 'name', value: 'Mug' } };
    const blocked = evaluateTestCondition(condition, data);
    if (blocked.status !== 'cant_tell') throw new Error('Expected cant_tell');
    expect(blocked.hiddenPaths).toEqual(['lines.name']);
    const overrides = withHiddenOverride(NO_HIDDEN_OVERRIDES, 'lines.name', 'Mug');
    expect(evaluateTestCondition(condition, data, overrides)).toEqual({ status: 'decided', value: true });
    expect(evaluateTestCondition({ op: 'all', path: 'lines', where: { op: 'eq', path: 'name', value: 'Cup' } }, data, overrides)).toEqual({ status: 'decided', value: false });
    const filled = applyHiddenOverrides(data, overrides, condition);
    expect(filled.lines.map(line => line.name)).toEqual(['Mug', 'Mug']);
    expect(data.lines[0]!.name).toBe('[redacted]');
  });

  it('reads your own data in the type the condition compares with', () => {
    const data = { customer: { orders_count: '[redacted]', tags: '[redacted]', vip: '[redacted]' } };
    const bigger = { op: 'gt', path: 'customer.orders_count', value: 5 };
    expect(evaluateTestCondition(bigger, data, withHiddenOverride(NO_HIDDEN_OVERRIDES, 'customer.orders_count', '7'))).toEqual({ status: 'decided', value: true });
    expect(evaluateTestCondition(bigger, data, withHiddenOverride(NO_HIDDEN_OVERRIDES, 'customer.orders_count', '3'))).toEqual({ status: 'decided', value: false });
    expect(evaluateTestCondition(bigger, data, withHiddenOverride(NO_HIDDEN_OVERRIDES, 'customer.orders_count', 'many'))).toEqual({ status: 'decided', value: false });
    expect(evaluateTestCondition({ op: 'eq', path: 'customer.vip', value: true }, data, withHiddenOverride(NO_HIDDEN_OVERRIDES, 'customer.vip', 'true'))).toEqual({ status: 'decided', value: true });
    expect(evaluateTestCondition({ op: 'in', path: 'customer.orders_count', values: [3, 7] }, data, withHiddenOverride(NO_HIDDEN_OVERRIDES, 'customer.orders_count', '7'))).toEqual({ status: 'decided', value: true });
    expect(evaluateTestCondition(tags, data, withHiddenOverride(NO_HIDDEN_OVERRIDES, 'customer.tags', 'vip, wholesale'))).toEqual({ status: 'decided', value: true });
    expect(evaluateTestCondition(tags, data, withHiddenOverride(NO_HIDDEN_OVERRIDES, 'customer.tags', ['wholesale']))).toEqual({ status: 'decided', value: false });
  });

  it('turns a typed list into a list when the hidden field is a list', () => {
    const data = { customer: { tags: ['[redacted]'] } };
    const result = (text: string) => evaluateTestCondition(tags, data, withHiddenOverride(NO_HIDDEN_OVERRIDES, 'customer.tags', text));
    expect(result('vip, wholesale')).toEqual({ status: 'decided', value: true });
    expect(result('vipers')).toEqual({ status: 'decided', value: false });
    expect(applyHiddenOverrides(data, withHiddenOverride(NO_HIDDEN_OVERRIDES, 'customer.tags', '3, 4'), { op: 'contains', path: 'customer.tags', value: 3 }).customer.tags).toEqual([3, 4]);
  });
});

describe('Review 43-2 import reach: loop body, host filter, and account walk', () => {
  it('walks for_each body.nodes to find hosts, code, and account credentials', () => {
    const definition = {
      nodes: [
        {
          id: 'loop', type: 'for_each', title: 'Each item',
          body: {
            nodes: [
              { id: 'inner_web', type: 'http_request', title: 'Post to partner', url: 'https://partner.example.com/api' },
              { id: 'inner_code', type: 'code', title: 'Transform', code: 'return input;' },
              { id: 'inner_cli', type: 'cli', title: 'Shell step' },
              { id: 'inner_cred', type: 'noop', title: 'Needs key', config: { headers: { Authorization: { $secretRef: 'connect:klaviyo/key' } } } },
            ],
          },
        },
      ],
    };
    const reach = summarizeImportReach(definition);
    expect(reach.hosts).toEqual(['partner.example.com']);
    expect(reach.codeSteps).toEqual(['Transform', 'Shell step']);

    const findings = auditFlowAccountRequirements(definition, []);
    expect(findings.some(f => f.nodeId === 'inner_cred' && f.severity === 'warning')).toBe(true);
    expect(findings.find(f => f.nodeId === 'inner_cred')!.path).toBe('$.nodes.0.body.nodes.3');
  });

  it('treats only archwayai.com as ours and lists archway.ai and archwayai.dev as external hosts', () => {
    const reach = summarizeImportReach({
      nodes: [
        { id: 'a', type: 'http_request', title: 'Our API', url: 'https://api.archwayai.com/v1/flows' },
        { id: 'b', type: 'http_request', title: 'Old domain', url: 'https://api.archway.ai/v1/x' },
        { id: 'c', type: 'http_request', title: 'Dev', url: 'https://api.archwayai.dev/v1/y' },
        { id: 'd', type: 'http_request', title: 'Partner', url: 'https://hooks.partner.example/orders' },
      ],
    });
    expect(reach.hosts).not.toContain('api.archwayai.com');
    expect(reach.hosts).toContain('api.archway.ai');
    expect(reach.hosts).toContain('api.archwayai.dev');
    expect(reach.hosts).toContain('hooks.partner.example');
  });

  it('skips web-request preselection when two resolved services are present', () => {
    const two = [
      mapping('a', 'klaviyoApi', 'Shop Klaviyo', 'klaviyo', { resolved: true }),
      mapping('b', 'zendeskApi', 'Support Zendesk', 'zendesk', { resolved: true }),
    ];
    const accounts = [account('klaviyo', 'Klaviyo'), account('zendesk', 'Zendesk')];
    const drafts = seedImportAccountDrafts(two, accounts);
    const state = resolveImportAccounts(two, accounts, drafts);
    expect(state.rows.map(r => r.chosen)).toEqual(['', '']);
    expect(state.rows.every(r => !r.connected)).toBe(true);
  });

  it('writes open:true credential mappings for unconnected steps in applyImportAccounts', () => {
    const defs = {
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [{ id: 'node_a', type: 'http_request', title: 'Post' }],
      edges: [],
    } as unknown as StudioFlow;
    const maps = [mapping('a', 'slackOAuth2Api', 'Slack Token', 'slack', { resolved: true, targetFlowNodeId: 'node_a' })];
    const applied = applyImportAccounts(defs, maps, [], seedImportAccountDrafts(maps, []));
    if (!applied.ok) throw new Error(applied.error);
    const ui = applied.definition.ui as Record<string, unknown>;
    const creds = ui.credentialMappings as Record<string, Record<string, unknown>>;
    const openEntries = Object.values(creds).filter(e => e.open === true);
    expect(openEntries.length).toBeGreaterThanOrEqual(1);
    expect(openEntries[0]!.nodeId).toBe('node_a');
  });

  it('removes open:true when a connected account is applied', () => {
    const defs = {
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [{ id: 'node_a', type: 'http_request', title: 'Post', headers: { Authorization: { $secretRef: 'connect:slack/access_token' } } }],
      edges: [],
    } as unknown as StudioFlow;
    const maps = [mapping('a', 'slackOAuth2Api', 'Slack Token', 'slack', { resolved: true })];
    const accounts = [account('slack', 'Slack', { credentialRef: 'connect:slack/api_key' })];
    const drafts = seedImportAccountDrafts(maps, accounts);
    const chosen = chooseImportAccount(drafts, groupImportAccountNeeds(maps)[0]!, maps, accounts[0]!);
    const state = resolveImportAccounts(maps, accounts, chosen);
    expect(state.rows[0]!.connected).toBe(true);
    const applied = applyImportAccounts(defs, maps, accounts, chosen);
    if (!applied.ok) throw new Error(applied.error);
    const ui = applied.definition.ui as Record<string, unknown>;
    const creds = ui.credentialMappings as Record<string, Record<string, unknown>>;
    const openEntries = Object.values(creds).filter(e => e.open === true);
    expect(openEntries).toHaveLength(0);
  });
});

describe('Review 43-2 unified Check and Publish account semantics', () => {
  const flow = {
    schema: 'archway.flows.definition.v1',
    slug: 'sync',
    title: 'Sync',
    tenant: { connectProfileSlug: 'test' },
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'send', type: 'noop', title: 'Send', config: { headers: { Authorization: { $secretRef: 'connect:klaviyo/real_key' } } } },
    ],
    edges: [{ from: 'start', to: 'send', port: 'out' }],
  } as unknown as StudioFlow;

  it('open:true import marker blocks publish even when the matching account is connected', () => {
    const withOpen = {
      ...flow,
      ui: { credentialMappings: { 'open:m1': { nodeId: 'send', connectProfile: 'klaviyo', open: true } } },
    } as unknown as StudioFlow;
    const findings = auditFlowAccountRequirements(withOpen, [
      { profileSlug: 'klaviyo', enabled: true, status: 'connected', credentialRef: 'connect:klaviyo/real_key' },
    ]);
    expect(findings.some(f => f.severity === 'error' && f.reason === 'import_open')).toBe(true);
  });

  it('a hand-built flow with no saved binding row produces warning, not error', () => {
    const result = validateStudioFlow(flow, undefined, { connectedAccounts: [] });
    const errors = result.findings.filter(f => f.rule === 'ACCOUNT_REQUIRED');
    const warnings = result.findings.filter(f => f.rule === 'ACCOUNT_STATUS_WARNING');
    expect(errors).toHaveLength(0);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(result.ok).toBe(true);
  });

  it('disabled or unauthorized binding produces error that blocks publish', () => {
    const unauthorized = validateStudioFlow(flow, undefined, {
      connectedAccounts: [{ profileSlug: 'klaviyo', enabled: true, status: 'unauthorized' }],
    });
    expect(unauthorized.findings.some(f => f.rule === 'ACCOUNT_REQUIRED')).toBe(true);
    expect(unauthorized.ok).toBe(false);

    const disabled = validateStudioFlow(flow, undefined, {
      connectedAccounts: [{ profileSlug: 'klaviyo', enabled: false, status: 'connected' }],
    });
    expect(disabled.findings.some(f => f.rule === 'ACCOUNT_REQUIRED')).toBe(true);
    expect(disabled.ok).toBe(false);
  });

  it('connected account clears all account findings', () => {
    const result = validateStudioFlow(flow, undefined, {
      connectedAccounts: [{ profileSlug: 'klaviyo', enabled: true, status: 'connected' }],
    });
    expect(result.findings.filter(f => f.rule === 'ACCOUNT_REQUIRED')).toHaveLength(0);
    expect(result.findings.filter(f => f.rule === 'ACCOUNT_STATUS_WARNING')).toHaveLength(0);
  });

  it('null connectedAccounts skips account audit entirely', () => {
    const result = validateStudioFlow(flow, undefined, { connectedAccounts: null });
    expect(result.findings.filter(f => f.rule === 'ACCOUNT_REQUIRED')).toHaveLength(0);
    expect(result.findings.filter(f => f.rule === 'ACCOUNT_STATUS_WARNING')).toHaveLength(0);
  });

  it('degraded binding produces warning but allows publish', () => {
    const result = validateStudioFlow(flow, undefined, {
      connectedAccounts: [{ profileSlug: 'klaviyo', enabled: true, status: 'degraded' }],
    });
    expect(result.findings.some(f => f.rule === 'ACCOUNT_STATUS_WARNING')).toBe(true);
    expect(result.findings.some(f => f.rule === 'ACCOUNT_REQUIRED')).toBe(false);
    expect(result.ok).toBe(true);
  });

  it('trigger credentials are audited too', () => {
    const triggerFlow = {
      ...flow,
      trigger: { id: 'start', type: 'webhook', title: 'Webhook', config: { auth: { $secretRef: 'connect:shopify/hmac' } } },
    } as unknown as StudioFlow;
    const result = validateStudioFlow(triggerFlow, undefined, {
      connectedAccounts: [{ profileSlug: 'shopify', enabled: true, status: 'unauthorized' }],
    });
    expect(result.findings.some(f => f.rule === 'ACCOUNT_REQUIRED' && f.path === '$.trigger')).toBe(true);
  });
});

describe('Review 43 code editor', () => {
  it('never throws on deeply nested template text and falls back to plain text', () => {
    const nested = `${'`${'.repeat(5000)}x${'}`'.repeat(5000)}`;
    expect(nested.length).toBeGreaterThan(20000);
    const tokens = tokenizeCode(nested);
    expect(tokens).toEqual([{ kind: 'whitespace', text: nested, start: 0 }]);
    expect(tokenizeCode('')).toEqual([]);
    const shallow = tokenizeCode('const a = `x${1}y`;');
    expect(shallow.some(token => token.kind === 'keyword')).toBe(true);
  });

  it('keeps the draft before a run and shows a message when TypeScript does not load', async () => {
    const flushed: string[] = [];
    const result = await runCodePreviewGuarded('const a: number = 1; return a;', 'typescript', {}, {
      flush: source => flushed.push(source),
      runner: async () => ({ ok: true, logs: [], returned: false, durationMs: 1, truncated: false }),
      loadTypeScript: async () => {
        throw new Error('chunk failed');
      },
    });
    expect(flushed).toEqual(['const a: number = 1; return a;']);
    expect(result).toEqual({
      stage: 'unavailable',
      ok: false,
      error: 'The TypeScript part could not be loaded, so the preview could not run. Try again, or switch to JavaScript.',
    });
    const plain = await runCodePreviewGuarded('return 1;', 'javascript', {}, {
      flush: source => flushed.push(source),
      runner: async () => {
        throw new Error('boom');
      },
    });
    expect(plain).toMatchObject({ stage: 'unavailable', ok: false, error: 'This code could not be read, so the preview could not run.' });
    expect(flushed).toHaveLength(2);
  });

  it('says the code is nested too deeply instead of showing nothing', async () => {
    const nested = `export default () => ${'`${'.repeat(200)}1${'}`'.repeat(200)};`;
    const result = await runCodePreviewGuarded(nested, 'javascript', {}, { flush: noop, runner: async () => ({ ok: true, logs: [], returned: false, durationMs: 1, truncated: false }) });
    expect(result).toMatchObject({ stage: 'compile', ok: false, error: 'This code is nested too deeply to preview.' });
  });
});

describe('Import and publish account requirements', () => {
  it('unknown account chosen in import sets NO open:true mark and produces warning only', () => {
    const defs = {
      schema: 'archway.flows.definition.v1',
      slug: 'test-import',
      title: 'Test',
      tenant: { connectProfileSlug: 'slack' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [{ id: 'node_a', type: 'http_request', title: 'Post', headers: { Authorization: { $secretRef: 'connect:slack/api_key' } } }],
      edges: [{ from: 'start', to: 'node_a', port: 'out' }],
    } as unknown as StudioFlow;
    const maps = [mapping('a', 'slackOAuth2Api', 'Slack Token', 'slack', { resolved: true })];
    const unknownAcct = [account('slack', 'Slack', { status: 'unknown' as 'connected' })];
    const drafts = seedImportAccountDrafts(maps, unknownAcct);
    const need = groupImportAccountNeeds(maps)[0]!;
    const chosen = chooseImportAccount(drafts, need, maps, unknownAcct[0]!);
    const applied = applyImportAccounts(defs, maps, unknownAcct, chosen);
    if (!applied.ok) throw new Error(applied.error);
    const ui = applied.definition.ui as Record<string, unknown>;
    const creds = ui.credentialMappings as Record<string, Record<string, unknown>>;
    const openEntries = Object.values(creds).filter(e => e.open === true);
    expect(openEntries).toHaveLength(0);
    const findings = auditFlowAccountRequirements(applied.definition, [
      { profileSlug: 'slack', enabled: true, status: 'unknown', credentialRef: 'connect:slack/api_key' },
    ]);
    expect(findings.some(f => f.reason === 'account_blocked')).toBe(false);
    expect(findings.some(f => f.reason === 'import_open')).toBe(false);
    expect(findings.some(f => f.reason === 'account_degraded')).toBe(true);
    expect(findings.every(f => f.severity === 'warning')).toBe(true);
  });

  it('webhook trigger with own sign-in excluded from rows, shows notice, no Check errors', () => {
    const webhookTriggerMapping = mapping('trig', 'webhookAuth', 'Webhook Auth', 'shopify', {
      resolved: false,
      targetFlowNodeId: 'webhook_start',
    });
    const stepMapping = mapping('a', 'slackOAuth2Api', 'Slack Token', 'slack', {
      resolved: true,
      targetFlowNodeId: 'node_a',
    });
    const allMappings = [webhookTriggerMapping, stepMapping];
    const needs = groupImportAccountNeeds(allMappings, 'webhook_start');
    expect(needs.every(n => n.steps.every(s => s.nodeId !== 'webhook_start'))).toBe(true);
    const accounts = [account('slack', 'Slack')];
    const state = resolveImportAccounts(allMappings, accounts, seedImportAccountDrafts(allMappings, accounts), 'webhook_start');
    expect(state.triggerSignInExcluded).toBe(true);
    expect(state.rows.every(r => r.need.steps.every(s => s.nodeId !== 'webhook_start'))).toBe(true);
    const html = renderToStaticMarkup(
      <CredentialMappingChecklist
        rows={state.rows}
        developerRows={state.developerRows}
        accountsState={{ phase: 'ok', accounts }}
        connectionsHref="/connect"
        blockingError={state.blockingError}
        triggerSignInExcluded={state.triggerSignInExcluded}
        onChooseAccount={noop}
        onDeveloperChange={noop}
      />,
    );
    expect(html).toContain("sign-in is not brought in");
  });

  it('app step on disabled/unauthorized account refused by Check with ACCOUNT_REQUIRED', () => {
    const appFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'app-flow',
      title: 'App',
      tenant: { connectProfileSlug: 'hubspot' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        { id: 'query1', type: 'query', title: 'Query leads' },
      ],
      edges: [{ from: 'start', to: 'query1', port: 'out' }],
    } as unknown as StudioFlow;
    const disabled = validateStudioFlow(appFlow, undefined, {
      connectedAccounts: [{ profileSlug: 'hubspot', enabled: false, status: 'connected' }],
    });
    expect(disabled.findings.some(f => f.rule === 'ACCOUNT_REQUIRED')).toBe(true);
    expect(disabled.ok).toBe(false);
    const unauthed = validateStudioFlow(appFlow, undefined, {
      connectedAccounts: [{ profileSlug: 'hubspot', enabled: true, status: 'unauthorized' }],
    });
    expect(unauthed.findings.some(f => f.rule === 'ACCOUNT_REQUIRED')).toBe(true);
    expect(unauthed.ok).toBe(false);
    const connected = validateStudioFlow(appFlow, undefined, {
      connectedAccounts: [{ profileSlug: 'hubspot', enabled: true, status: 'connected' }],
    });
    expect(connected.findings.some(f => f.rule === 'ACCOUNT_REQUIRED')).toBe(false);
  });

  it('connectedAccountsUnavailable: true emits one ACCOUNT_LIST_UNAVAILABLE warning', () => {
    const flow = {
      schema: 'archway.flows.definition.v1',
      slug: 'sync',
      title: 'Sync',
      tenant: { connectProfileSlug: 'test' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        { id: 'send', type: 'noop', title: 'Send', config: { headers: { Authorization: { $secretRef: 'connect:klaviyo/real_key' } } } },
      ],
      edges: [{ from: 'start', to: 'send', port: 'out' }],
    } as unknown as StudioFlow;
    const result = validateStudioFlow(flow, undefined, { connectedAccountsUnavailable: true });
    const unavail = result.findings.filter(f => f.rule === 'ACCOUNT_LIST_UNAVAILABLE');
    expect(unavail).toHaveLength(1);
    expect(unavail[0]!.severity).toBe('warning');
    expect(result.findings.some(f => f.rule === 'ACCOUNT_REQUIRED')).toBe(false);
    expect(result.ok).toBe(true);
  });

  it('marks unauthorized chosen account as attention while counting unknown chosen account as ready', () => {
    const maps = [mapping('a', 'slackOAuth2Api', 'Slack Token', 'slack', { resolved: true })];
    const unauth = [account('slack', 'Slack', { status: 'unauthorized' as 'connected' })];
    const need = groupImportAccountNeeds(maps)[0]!;
    const unauthDrafts = chooseImportAccount(seedImportAccountDrafts(maps, unauth), need, maps, unauth[0]!);
    const unauthState = resolveImportAccounts(maps, unauth, unauthDrafts);
    const unauthHtml = renderToStaticMarkup(
      <CredentialMappingChecklist
        rows={unauthState.rows}
        developerRows={unauthState.developerRows}
        accountsState={{ phase: 'ok', accounts: unauth }}
        connectionsHref="/connect/federation"
        blockingError={unauthState.blockingError}
        onChooseAccount={noop}
        onDeveloperChange={noop}
      />,
    );
    expect(unauthHtml).toContain('is-attention');
    expect(unauthHtml).toContain('Needs a new sign-in');
    expect(unauthHtml).toContain('Sign in again in Connections');
    expect(unauthHtml).toContain('1 of 1 chosen, 1 needs a new sign-in');

    const unknownAcct = [account('slack', 'Slack', { status: 'unknown' as 'connected' })];
    const unknownDrafts = chooseImportAccount(seedImportAccountDrafts(maps, unknownAcct), need, maps, unknownAcct[0]!);
    const unknownState = resolveImportAccounts(maps, unknownAcct, unknownDrafts);
    const unknownHtml = renderToStaticMarkup(
      <CredentialMappingChecklist
        rows={unknownState.rows}
        developerRows={unknownState.developerRows}
        accountsState={{ phase: 'ok', accounts: unknownAcct }}
        connectionsHref="/connect/federation"
        blockingError={unknownState.blockingError}
        onChooseAccount={noop}
        onDeveloperChange={noop}
      />,
    );
    expect(unknownHtml).toContain('is-ready');
    expect(unknownHtml).toContain('Not checked yet');
    expect(unknownHtml).toContain('1 of 1 chosen');
  });

  it('omits 0 of 0 chosen when only the webhook trigger had sign-in', () => {
    const trigOnly = [mapping('trig', 'webhookAuth', 'Webhook Auth', 'shopify', { resolved: false, targetFlowNodeId: 'webhook_start' })];
    const accounts = [account('slack', 'Slack')];
    const drafts = seedImportAccountDrafts(trigOnly, accounts, undefined, 'webhook_start');
    const state = resolveImportAccounts(trigOnly, accounts, drafts, 'webhook_start');
    expect(state.rows).toHaveLength(0);
    expect(state.developerRows).toHaveLength(0);
    expect(state.triggerSignInExcluded).toBe(true);
    const html = renderToStaticMarkup(
      <CredentialMappingChecklist
        rows={state.rows}
        developerRows={state.developerRows}
        accountsState={{ phase: 'ok', accounts }}
        connectionsHref="/connect/federation"
        blockingError={state.blockingError}
        triggerSignInExcluded={state.triggerSignInExcluded}
        onChooseAccount={noop}
        onDeveloperChange={noop}
      />,
    );
    expect(html).toContain("sign-in is not brought in");
    expect(html).not.toContain('0 of 0 chosen');
  });
});

describe('Import accounts for unused logins, typed-in keys and AI steps', () => {
  const typedKey = ['sk', 'live', 'ABCDEFGHIJKLMNOP1234567890'].join('_');
  const doc = (callParams: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    name: 'Order Sync',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {}, position: [0, 0] },
      {
        name: 'Fetch',
        type: 'n8n-nodes-base.httpRequest',
        parameters: { method: 'GET', url: 'https://api.example.com/orders', ...callParams },
        position: [200, 0],
        ...extra,
      },
    ],
    connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
  });
  const importDoc = (value: unknown) => {
    const preview = previewStudioImport({ tab: 'n8n', rawText: JSON.stringify(value), slug: 'order-sync' });
    if (preview.kind !== 'flow' || !preview.definition) throw new Error('expected a flow preview');
    return { preview, definition: preview.definition as StudioFlow };
  };
  const render = (state: ReturnType<typeof resolveImportAccounts>, accounts: readonly ConnectedAccount[]) =>
    renderToStaticMarkup(
      <CredentialMappingChecklist
        rows={state.rows}
        otherNeeds={state.otherNeeds}
        developerRows={state.developerRows}
        accountsState={{ phase: 'ok', accounts }}
        connectionsHref="/connect/federation"
        blockingError={state.blockingError}
        onChooseAccount={noop}
        onDeveloperChange={noop}
      />,
    );
  const marksOf = (definition: StudioFlow) =>
    Object.values(((definition.ui as Record<string, unknown> | undefined)?.credentialMappings ?? {}) as Record<string, Record<string, unknown>>);
  const audit = (definition: StudioFlow) =>
    auditFlowAccountRequirements(definition, [{ profileSlug: 'orders', enabled: true, status: 'connected', credentialRef: 'connect:orders/orders_key' }]);

  it('lists the login of a disabled step as not used and never counts, selects or marks it', () => {
    const { preview, definition } = importDoc(
      doc(
        { authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' },
        { disabled: true, credentials: { httpBearerAuth: { id: '1', name: 'Orders' } } },
      ),
    );
    const maps = preview.kind === 'flow' ? preview.credentialMappings : [];
    expect(maps.map(m => m.required)).toEqual([false]);
    const accounts = [account('orders', 'Orders')];
    const drafts = seedImportAccountDrafts(maps, accounts);
    const state = resolveImportAccounts(maps, accounts, drafts, undefined, importNodeTypes(definition));
    expect(state.rows).toHaveLength(0);
    expect(state.otherNeeds.map(n => [n.kind, n.required])).toEqual([['unused', false]]);
    expect(state.stepsNeedingAccount).toEqual([]);
    expect(state.blockingError).toBe('');
    const html = render(state, accounts);
    expect(html).toContain('Not used');
    expect(html).not.toContain('<select');
    expect(html).not.toContain('Connect ');
    expect(html).not.toContain('chosen');
    const applied = applyImportAccounts(definition, maps, accounts, drafts);
    if (!applied.ok) throw new Error(applied.error);
    expect(marksOf(applied.definition).some(mark => mark.open === true)).toBe(false);
    expect(applied.stepsNeedingAccount).toEqual([]);
    expect(findStepsNeedingAccount(applied.definition, accounts)).toEqual([]);
  });

  it('keeps an old unused login out of the count when Authentication is None with a used login', () => {
    const { preview, definition } = importDoc(
      doc(
        { authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' },
        { credentials: { httpBearerAuth: { id: '1', name: 'Orders' }, httpHeaderAuth: { id: '2', name: 'Old key' } } },
      ),
    );
    const maps = preview.kind === 'flow' ? preview.credentialMappings : [];
    expect(maps.map(m => m.required).sort()).toEqual([false, true]);
    const accounts = [account('orders', 'Orders')];
    const state = resolveImportAccounts(maps, accounts, seedImportAccountDrafts(maps, accounts, undefined, undefined, importNodeTypes(definition)), undefined, importNodeTypes(definition));
    expect(state.rows).toHaveLength(1);
    expect(state.otherNeeds.map(n => n.kind)).toEqual(['unused']);
    const left = applyImportAccounts(definition, maps, [], {});
    if (!left.ok) throw new Error(left.error);
    expect(marksOf(left.definition).filter(mark => mark.open === true)).toHaveLength(1);
    const step = left.definition.nodes.find(n => n.id === 'fetch') as Record<string, unknown>;
    const { headers: _removed, ...none } = step;
    const noAuth = { ...left.definition, nodes: left.definition.nodes.map(n => (n.id === 'fetch' ? none : n)) } as unknown as StudioFlow;
    expect(audit(noAuth).filter(f => f.severity === 'error')).toEqual([]);
  });

  it('leaves a typed-in Authorization header out on fixed and computed addresses, warns in window and Check, and clears when set or dismissed', () => {
    const fixedDoc = doc({ sendHeaders: true, headerParameters: { parameters: [{ name: 'Authorization', value: `Bearer ${typedKey}` }] } });
    const computedDoc = {
      ...fixedDoc,
      nodes: [
        fixedDoc.nodes[0],
        {
          ...fixedDoc.nodes[1],
          parameters: { ...(fixedDoc.nodes[1]!.parameters as Record<string, unknown>), url: '={{ $json.body.url }}' },
        },
      ],
    };
    const accounts = [account('orders', 'Orders')];
    for (const sample of [fixedDoc, computedDoc]) {
      const { preview, definition } = importDoc(sample);
      const maps = preview.kind === 'flow' ? preview.credentialMappings : [];
      expect(maps).toHaveLength(1);
      expect(maps[0]!.resolved).toBe(false);
      const types = importNodeTypes(definition);
      const drafts = seedImportAccountDrafts(maps, accounts, undefined, undefined, types);
      const state = resolveImportAccounts(maps, accounts, drafts, undefined, types);
      expect(state.rows).toHaveLength(0);
      expect(state.otherNeeds.map(n => n.kind)).toEqual(['unbrought']);
      const html = render(state, accounts);
      expect(html).toContain('The key typed into this step is not brought in. Set the sign-in in the step.');
      expect(html).not.toContain('Connected');
      expect(html).not.toContain('<select');

      const applied = applyImportAccounts(definition, maps, accounts, drafts);
      if (!applied.ok) throw new Error(applied.error);
      const saved = applied.definition.nodes.find(n => n.id === 'fetch') as Record<string, unknown>;
      expect(JSON.stringify(saved.headers ?? {})).not.toContain('$secretRef');
      expect(JSON.stringify(applied.definition)).not.toContain(typedKey);
      expect(marksOf(applied.definition).some(m => m.open === true)).toBe(false);

      const checkBefore = validateStudioFlow(applied.definition, undefined, { connectedAccounts: accounts });
      expect(checkBefore.findings.some(f => f.rule === 'ACCOUNT_REQUIRED')).toBe(false);
      expect(checkBefore.findings.some(f => f.rule === 'ACCOUNT_STATUS_WARNING' && f.message === 'The key typed into this step is not brought in. Set the sign-in in the step.')).toBe(true);

      const withSignIn = {
        ...applied.definition,
        tenant: { connectProfileSlug: 'orders' },
        nodes: applied.definition.nodes.map(n =>
          n.id === 'fetch' ? { ...n, headers: { Authorization: { $secretRef: 'connect:orders/real_key' } } } : n,
        ),
      } as unknown as StudioFlow;
      expect(validateStudioFlow(withSignIn, undefined, { connectedAccounts: accounts }).findings.some(f => f.rule === 'ACCOUNT_STATUS_WARNING')).toBe(false);

      const keptNone = clearInlineUnbroughtForNode(applied.definition, 'fetch');
      expect(validateStudioFlow(keptNone, undefined, { connectedAccounts: accounts }).findings.some(f => f.rule === 'ACCOUNT_STATUS_WARNING')).toBe(false);
    }
  });

  it('opens the draft when one of two real logins is chosen, keeps the other open, and refuses two different chosen accounts', () => {
    const twoLoginsDoc = {
      name: 'Two Logins',
      nodes: [
        { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {}, position: [0, 0] },
        {
          name: 'Send Klaviyo',
          type: 'n8n-nodes-base.httpRequest',
          parameters: { method: 'GET', url: 'https://a.klaviyo.com/api/profiles', authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' },
          credentials: { httpBearerAuth: { id: '1', name: 'Klaviyo' } },
          position: [200, 0],
        },
        {
          name: 'Send Zendesk',
          type: 'n8n-nodes-base.httpRequest',
          parameters: { method: 'GET', url: 'https://example.zendesk.com/api/v2/tickets', authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth' },
          credentials: { httpHeaderAuth: { id: '2', name: 'Zendesk' } },
          position: [400, 0],
        },
      ],
      connections: {
        Start: { main: [[{ node: 'Send Klaviyo', type: 'main', index: 0 }]] },
        'Send Klaviyo': { main: [[{ node: 'Send Zendesk', type: 'main', index: 0 }]] },
      },
    };
    const { preview, definition } = importDoc(twoLoginsDoc);
    const maps = preview.kind === 'flow' ? preview.credentialMappings : [];
    const types = importNodeTypes(definition);
    const accounts = [account('klaviyo', 'Klaviyo'), account('zendesk', 'Zendesk')];
    const needs = groupImportAccountNeeds(maps, undefined, types);
    expect(needs).toHaveLength(2);

    const oneChosen = chooseImportAccount({}, needs[0]!, maps, accounts[0]!);
    const oneResult = applyImportAccounts(definition, maps, accounts, oneChosen);
    expect(oneResult.ok).toBe(true);
    if (!oneResult.ok) return;
    expect(oneResult.definition.tenant?.connectProfileSlug).toBe('klaviyo');
    expect(oneResult.stepsNeedingAccount.map(s => s.nodeId)).toEqual(['send_zendesk']);
    expect(findStepsNeedingAccount(oneResult.definition, accounts).map(s => s.nodeId)).toEqual(['send_zendesk']);
    const checkOne = validateStudioFlow(oneResult.definition, undefined, { connectedAccounts: accounts });
    expect(checkOne.findings.some(f => f.rule === 'ACCOUNT_REQUIRED')).toBe(true);

    const twoDifferent = chooseImportAccount(oneChosen, needs[1]!, maps, accounts[1]!);
    const refused = applyImportAccounts(definition, maps, accounts, twoDifferent);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error).toContain('one connection');
    }
  });

  it('warns about a second typed-in key even on a step that also has a real login', () => {
    const comboDoc = doc(
      {
        authentication: 'genericCredentialType',
        genericAuthType: 'httpBearerAuth',
        sendHeaders: true,
        headerParameters: { parameters: [{ name: 'X-API-Key', value: typedKey }] },
      },
      { credentials: { httpBearerAuth: { id: '1', name: 'Orders' } } },
    );
    const { preview, definition } = importDoc(comboDoc);
    const maps = preview.kind === 'flow' ? preview.credentialMappings : [];
    const types = importNodeTypes(definition);
    const accounts = [account('orders', 'Orders')];
    const needs = groupImportAccountNeeds(maps, undefined, types);
    const accountNeed = needs.find(n => n.kind === 'account')!;
    const chosen = chooseImportAccount({}, accountNeed, maps, accounts[0]!);
    const applied = applyImportAccounts(definition, maps, accounts, chosen);
    if (!applied.ok) throw new Error(applied.error);
    const summary = validateStudioFlow(applied.definition, undefined, { connectedAccounts: accounts });
    expect(summary.findings.some(f => f.rule === 'ACCOUNT_REQUIRED')).toBe(false);
    expect(summary.findings.some(f => f.rule === 'ACCOUNT_STATUS_WARNING' && f.message === 'The key typed into this step is not brought in. Set the sign-in in the step.')).toBe(true);

    const signedOutAccounts = [account('orders', 'Orders', { status: 'unauthorized' })];
    const blockedSummary = validateStudioFlow(applied.definition, undefined, { connectedAccounts: signedOutAccounts });
    expect(blockedSummary.findings.some(f => f.rule === 'ACCOUNT_REQUIRED' && f.severity === 'error')).toBe(true);
    expect(blockedSummary.findings.some(f => f.rule === 'ACCOUNT_STATUS_WARNING' && f.message === 'The key typed into this step is not brought in. Set the sign-in in the step.')).toBe(true);
  });

  it('strips space-named and key-shaped query secrets while keeping bodies and key=size intact', () => {
    const plainKey = 'plain_demo_value_987654';
    const cases = [
      doc({ sendQuery: true, queryParameters: { parameters: [{ name: 'api key', value: plainKey }, { name: 'page', value: '1' }] } }),
      doc({ url: `https://api.example.com/v1/orders?access%20key=${plainKey}&page=1` }),
      doc({ sendHeaders: true, headerParameters: { parameters: [{ name: 'private key', value: plainKey }] } }),
      doc({ sendQuery: true, queryParameters: { parameters: [{ name: 'key', value: plainKey }, { name: 'page', value: '1' }] } }),
      doc({ url: `https://api.example.com/v1/orders?key=${plainKey}&page=1` }),
    ];
    for (const sample of cases) {
      const { preview, definition } = importDoc(sample);
      const maps = preview.kind === 'flow' ? preview.credentialMappings : [];
      const types = importNodeTypes(definition);
      const state = resolveImportAccounts(maps, [], {}, undefined, types);
      const html = render(state, []);
      expect(html).toContain('The key typed into this step is not brought in. Set the sign-in in the step.');
      const applied = applyImportAccounts(definition, maps, [], {});
      if (!applied.ok) throw new Error(applied.error);
      expect(JSON.stringify(applied.definition)).not.toContain(plainKey);
    }
    for (const keepSample of [
      doc({ sendQuery: true, queryParameters: { parameters: [{ name: 'namespace', value: 'custom' }, { name: 'key', value: 'size' }] } }),
      doc({ sendQuery: true, specifyQuery: 'json', jsonQuery: JSON.stringify({ namespace: 'custom', key: 'size' }) }),
      doc({ url: 'https://api.example.com/v1/metafields?namespace=custom&key=size' }),
    ]) {
      const kept = importDoc(keepSample);
      const maps = kept.preview.kind === 'flow' ? kept.preview.credentialMappings : [];
      expect(maps).toHaveLength(0);
      const saved = kept.definition.nodes.find(n => n.id === 'fetch') as unknown as { url?: string };
      expect(String(saved.url)).toContain('key=size');
    }
    for (const bodySample of [
      doc({ method: 'POST', sendBody: true, specifyBody: 'json', jsonBody: JSON.stringify({ Name: 'Laptop 7', 'Access key name': 'main door' }) }),
      doc({
        method: 'POST',
        sendBody: true,
        bodyParameters: { parameters: [{ name: 'Name', value: 'Laptop 7' }, { name: 'Access key name', value: 'main door' }] },
      }),
    ]) {
      const keptBody = importDoc(bodySample);
      const maps = keptBody.preview.kind === 'flow' ? keptBody.preview.credentialMappings : [];
      expect(maps).toHaveLength(0);
      const saved = keptBody.definition.nodes.find(n => n.id === 'fetch') as unknown as { body?: unknown };
      expect(saved.body).toEqual({ Name: 'Laptop 7', 'Access key name': 'main door' });
    }
  });

  it('says a key typed into several headers or a query is not brought in and warns in Check', () => {
    for (const params of [
      { sendHeaders: true, headerParameters: { parameters: [{ name: 'Authorization', value: `Bearer ${typedKey}` }, { name: 'X-API-Key', value: typedKey }] } },
      { sendQuery: true, queryParameters: { parameters: [{ name: 'api_key', value: typedKey }] } },
    ]) {
      const { preview, definition } = importDoc(doc(params));
      const maps = preview.kind === 'flow' ? preview.credentialMappings : [];
      const accounts = [account('orders', 'Orders')];
      const types = importNodeTypes(definition);
      const drafts = seedImportAccountDrafts(maps, accounts, undefined, undefined, types);
      const state = resolveImportAccounts(maps, accounts, drafts, undefined, types);
      expect(state.rows).toHaveLength(0);
      expect(state.otherNeeds.length).toBeGreaterThan(0);
      expect(state.otherNeeds.every(n => n.kind === 'unbrought')).toBe(true);
      const html = render(state, accounts);
      expect(html).toContain('The key typed into this step is not brought in. Set the sign-in in the step.');
      expect(html).not.toContain('Connected');
      expect(html).not.toContain('<select');
      const applied = applyImportAccounts(definition, maps, accounts, drafts);
      if (!applied.ok) throw new Error(applied.error);
      expect(marksOf(applied.definition).some(mark => mark.open === true)).toBe(false);
      expect(findStepsNeedingAccount(applied.definition, accounts)).toEqual([]);
      const summary = validateStudioFlow(applied.definition, undefined, { connectedAccounts: accounts });
      const warning = summary.findings.find(f => f.rule === 'ACCOUNT_STATUS_WARNING');
      expect(warning?.severity).toBe('warning');
      expect(warning?.message).toBe('The key typed into this step is not brought in. Set the sign-in in the step.');
      expect(summary.findings.some(f => f.rule === 'ACCOUNT_REQUIRED')).toBe(false);
    }
  });

  it('tells the user that AI steps use the flow account and neither blocks nor marks them', () => {
    const maps = [mapping('ai1', 'openAiApi', 'OpenAI account', 'openai', { targetFlowNodeId: 'assistant', n8nNodeName: 'Assistant' })];
    const definition = {
      schema: 'archway.flows.definition.v1',
      slug: 'ai-flow',
      title: 'AI',
      tenant: { connectProfileSlug: 'openai' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [{ id: 'assistant', type: 'agent', title: 'Assistant' }],
      edges: [{ from: 'start', to: 'assistant', port: 'out' }],
    } as unknown as StudioFlow;
    const accounts = [account('openai', 'OpenAI')];
    const types = importNodeTypes(definition);
    const drafts = seedImportAccountDrafts(maps, accounts, undefined, undefined, types);
    const state = resolveImportAccounts(maps, accounts, drafts, undefined, types);
    expect(state.rows).toHaveLength(0);
    expect(state.otherNeeds.map(n => n.kind)).toEqual(['ai']);
    expect(state.stepsNeedingAccount).toEqual([]);
    expect(state.blockingError).toBe('');
    const html = render(state, accounts);
    expect(html).toContain("AI steps use the automation&#x27;s account. Set it in this automation&#x27;s settings.");
    expect(html).not.toContain('Connected');
    expect(html).not.toContain('<select');
    const applied = applyImportAccounts(definition, maps, accounts, drafts);
    if (!applied.ok) throw new Error(applied.error);
    expect(marksOf(applied.definition)).toEqual([]);
    expect(validateStudioFlow(applied.definition, undefined, { connectedAccounts: accounts }).findings.some(f => f.rule === 'ACCOUNT_REQUIRED')).toBe(false);
  });

  it('records the step type on open marks and prunes marks for deleted or retyped steps', () => {
    const { preview, definition } = importDoc(
      doc(
        { authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' },
        { credentials: { httpBearerAuth: { id: '1', name: 'Orders' } } },
      ),
    );
    const maps = preview.kind === 'flow' ? preview.credentialMappings : [];
    const left = applyImportAccounts(definition, maps, [], {});
    if (!left.ok) throw new Error(left.error);
    const marks = marksOf(left.definition).filter(mark => mark.open === true);
    expect(marks.map(mark => mark.nodeType)).toEqual(['http_request']);
    expect(pruneStaleCredentialMappings(left.definition)).toBe(left.definition);

    const reused = { ...left.definition, nodes: left.definition.nodes.map(n => (n.id === 'fetch' ? { id: 'fetch', type: 'noop', title: 'Fresh step' } : n)) } as unknown as StudioFlow;
    const prunedReuse = pruneStaleCredentialMappings(reused);
    expect(marksOf(prunedReuse)).toEqual([]);
    expect(audit(prunedReuse).filter(f => f.severity === 'error')).toEqual([]);

    const asCode = { ...left.definition, nodes: left.definition.nodes.map(n => (n.id === 'fetch' ? { id: 'fetch', type: 'code', title: 'Fetch' } : n)) } as unknown as StudioFlow;
    expect(marksOf(pruneStaleCredentialMappings(asCode))).toEqual([]);

    const deleted = { ...left.definition, nodes: left.definition.nodes.filter(n => n.id !== 'fetch') } as unknown as StudioFlow;
    expect(marksOf(pruneStaleCredentialMappings(deleted))).toEqual([]);
  });

  it('counts a signed-out chosen account and says it needs a new sign-in', () => {
    const maps = [mapping('a', 'slackOAuth2Api', 'Slack', 'slack', { resolved: false })];
    const signedOut = [account('slack', 'Slack', { status: 'unauthorized' })];
    const need = groupImportAccountNeeds(maps)[0]!;
    const drafts = chooseImportAccount(seedImportAccountDrafts(maps, signedOut), need, maps, signedOut[0]!);
    const state = resolveImportAccounts(maps, signedOut, drafts);
    expect(render(state, signedOut)).toContain('1 of 1 chosen, 1 needs a new sign-in');
  });

  it('keeps the typed-in key warning when changing accounts or fixing only one of two keys, and shows a Keep button with a login', () => {
    const comboDoc = doc(
      {
        authentication: 'genericCredentialType',
        genericAuthType: 'httpBearerAuth',
        sendHeaders: true,
        headerParameters: { parameters: [{ name: 'X-API-Key', value: typedKey }] },
      },
      { credentials: { httpBearerAuth: { id: '1', name: 'Orders' } } },
    );
    const { preview, definition } = importDoc(comboDoc);
    const maps = preview.kind === 'flow' ? preview.credentialMappings : [];
    const types = importNodeTypes(definition);
    const accounts = [account('orders', 'Orders'), account('billing', 'Billing')];
    const accountNeed = groupImportAccountNeeds(maps, undefined, types).find(n => n.kind === 'account')!;
    const applied = applyImportAccounts(definition, maps, accounts, chooseImportAccount({}, accountNeed, maps, accounts[0]!));
    if (!applied.ok) throw new Error(applied.error);

    const switchedAccount = {
      ...applied.definition,
      tenant: { connectProfileSlug: 'billing' },
      nodes: applied.definition.nodes.map(n =>
        n.id === 'fetch' ? { ...n, headers: { Authorization: { $secretRef: 'connect:billing/real_key' } } } : n,
      ),
    } as unknown as StudioFlow;
    const afterSwitch = validateStudioFlow(switchedAccount, undefined, { connectedAccounts: accounts });
    expect(afterSwitch.findings.some(f => f.rule === 'ACCOUNT_STATUS_WARNING' && f.message === 'The key typed into this step is not brought in. Set the sign-in in the step.')).toBe(true);

    const fetchNode = switchedAccount.nodes.find(n => n.id === 'fetch')!;
    const inspectorHtml = renderToStaticMarkup(
      <NodeInspector
        flow={switchedAccount}
        node={fetchNode}
        dataSource={{} as StudioDataSource}
        manifests={[]}
        runSteps={[]}
        commitFlow={() => {}}
        isTrigger={false}
        palette={[]}
        pickers={[]}
        findings={afterSwitch.findings}
        disabled={false}
        onChange={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(inspectorHtml).toContain('Keep without that key');

    const dismissed = clearInlineUnbroughtForNode(switchedAccount, 'fetch');
    expect(validateStudioFlow(dismissed, undefined, { connectedAccounts: accounts }).findings.some(f => f.rule === 'ACCOUNT_STATUS_WARNING')).toBe(false);

    const twoKeysDoc = doc({
      sendHeaders: true,
      headerParameters: {
        parameters: [
          { name: 'Authorization', value: `Bearer ${typedKey}` },
          { name: 'X-API-Key', value: 'second_raw_secret_value_999' },
        ],
      },
    });
    const twoRes = importDoc(twoKeysDoc);
    const twoMaps = twoRes.preview.kind === 'flow' ? twoRes.preview.credentialMappings : [];
    const twoApplied = applyImportAccounts(twoRes.definition, twoMaps, accounts, {});
    if (!twoApplied.ok) throw new Error(twoApplied.error);

    const oneSignIn = {
      ...twoApplied.definition,
      tenant: { connectProfileSlug: 'orders' },
      nodes: twoApplied.definition.nodes.map(n =>
        n.id === 'fetch' ? { ...n, headers: { Authorization: { $secretRef: 'connect:orders/key_one' } } } : n,
      ),
    } as unknown as StudioFlow;
    expect(validateStudioFlow(oneSignIn, undefined, { connectedAccounts: accounts }).findings.some(f => f.rule === 'ACCOUNT_STATUS_WARNING')).toBe(true);

    const twoSignIns = {
      ...oneSignIn,
      nodes: oneSignIn.nodes.map(n =>
        n.id === 'fetch'
          ? { ...n, headers: { Authorization: { $secretRef: 'connect:orders/key_one' }, 'X-API-Key': { $secretRef: 'connect:orders/key_two' } } }
          : n,
      ),
    } as unknown as StudioFlow;
    expect(validateStudioFlow(twoSignIns, undefined, { connectedAccounts: accounts }).findings.some(f => f.rule === 'ACCOUNT_STATUS_WARNING')).toBe(false);
  });
});
