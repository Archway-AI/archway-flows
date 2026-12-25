import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditFlowAccountRequirements } from '../dist/index.js';

test('walks into for_each body.nodes and finds credentials', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      {
        id: 'loop', type: 'for_each', title: 'Loop',
        body: {
          nodes: [
            { id: 'inner', type: 'noop', title: 'Inner', config: { headers: { Authorization: { $secretRef: 'connect:klaviyo/api_key' } } } },
          ],
        },
      },
    ],
  };
  const findings = auditFlowAccountRequirements(definition, [
    { profileSlug: 'klaviyo', enabled: true, status: 'unauthorized' },
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].nodeId, 'inner');
  assert.equal(findings[0].path, '$.nodes.0.body.nodes.0');
  assert.equal(findings[0].severity, 'error');
  assert.equal(findings[0].reason, 'account_blocked');
});

test('detects credential in trigger config', () => {
  const definition = {
    trigger: { id: 'start', type: 'webhook', title: 'Webhook', config: { secret: { $secretRef: 'connect:shopify/hmac_key' } } },
    nodes: [],
  };
  const findings = auditFlowAccountRequirements(definition, [
    { profileSlug: 'shopify', enabled: false, status: 'connected' },
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].nodeId, 'start');
  assert.equal(findings[0].path, '$.trigger');
  assert.equal(findings[0].severity, 'error');
  assert.equal(findings[0].reason, 'account_blocked');
});

test('open:true blocks publish even when the profile is connected', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'send', type: 'noop', title: 'Send' },
    ],
    ui: {
      credentialMappings: {
        m1: { nodeId: 'send', open: true, connectProfile: 'klaviyo', credentialRef: 'connect:klaviyo/api_key' },
      },
    },
  };
  const findings = auditFlowAccountRequirements(definition, [
    { profileSlug: 'klaviyo', enabled: true, status: 'connected', credentialRef: 'connect:klaviyo/api_key' },
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'error');
  assert.equal(findings[0].reason, 'import_open');
});

test('hand-built flow with no binding row produces warning only', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'send', type: 'noop', title: 'Send', config: { headers: { Authorization: { $secretRef: 'connect:klaviyo/api_key' } } } },
    ],
  };
  const findings = auditFlowAccountRequirements(definition, []);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'warning');
  assert.equal(findings[0].reason, 'account_unknown');
  assert.equal(findings.filter(f => f.severity === 'error').length, 0);
});

test('disabled binding produces error with account_blocked', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'send', type: 'noop', title: 'Send', config: { headers: { Authorization: { $secretRef: 'connect:klaviyo/api_key' } } } },
    ],
  };
  const disabled = auditFlowAccountRequirements(definition, [
    { profileSlug: 'klaviyo', enabled: false, status: 'connected' },
  ]);
  assert.equal(disabled.length, 1);
  assert.equal(disabled[0].severity, 'error');
  assert.equal(disabled[0].reason, 'account_blocked');
});

test('unauthorized binding produces error with account_blocked', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'send', type: 'noop', title: 'Send', config: { headers: { Authorization: { $secretRef: 'connect:klaviyo/api_key' } } } },
    ],
  };
  const unauthorized = auditFlowAccountRequirements(definition, [
    { profileSlug: 'klaviyo', enabled: true, status: 'unauthorized' },
  ]);
  assert.equal(unauthorized.length, 1);
  assert.equal(unauthorized[0].severity, 'error');
  assert.equal(unauthorized[0].reason, 'account_blocked');
});

test('connected account produces no findings', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'send', type: 'noop', title: 'Send', config: { headers: { Authorization: { $secretRef: 'connect:klaviyo/api_key' } } } },
    ],
  };
  const findings = auditFlowAccountRequirements(definition, [
    { profileSlug: 'klaviyo', enabled: true, status: 'connected' },
  ]);
  assert.equal(findings.length, 0);
});

test('null bindings skips everything and produces no findings', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'send', type: 'noop', title: 'Send', config: { headers: { Authorization: { $secretRef: 'connect:klaviyo/api_key' } } } },
    ],
  };
  const findings = auditFlowAccountRequirements(definition, null);
  assert.equal(findings.length, 0);
});

test('degraded, unknown, and unreachable statuses produce warnings', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'a', type: 'noop', title: 'A', config: { key: { $secretRef: 'connect:alpha/k' } } },
      { id: 'b', type: 'noop', title: 'B', config: { key: { $secretRef: 'connect:beta/k' } } },
      { id: 'c', type: 'noop', title: 'C', config: { key: { $secretRef: 'connect:gamma/k' } } },
    ],
  };
  const findings = auditFlowAccountRequirements(definition, [
    { profileSlug: 'alpha', enabled: true, status: 'degraded' },
    { profileSlug: 'beta', enabled: true, status: 'unknown' },
    { profileSlug: 'gamma', enabled: true, status: 'unreachable' },
  ]);
  assert.equal(findings.length, 3);
  for (const f of findings) {
    assert.equal(f.severity, 'warning');
    assert.equal(f.reason, 'account_degraded');
  }
});

test('http_request with empty connectProfile but connected credentialRef is not blocked', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'fetch', type: 'http_request', title: 'Fetch', config: { headers: { Authorization: { $secretRef: 'connect:api-service/token' } } } },
    ],
    ui: {
      credentialMappings: {
        m1: { nodeId: 'fetch', open: false, connectProfile: '' },
      },
    },
  };
  const findings = auditFlowAccountRequirements(definition, [
    { profileSlug: 'api-service', enabled: true, status: 'connected', credentialRef: 'connect:api-service/token' },
  ]);
  assert.equal(findings.filter(f => f.reason === 'import_open').length, 0);
});

test('authentication None after import clears import_open and allows publish', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'send', type: 'http_request', title: 'Send' },
    ],
    ui: {
      credentialMappings: {
        'open:m1': { nodeId: 'send', connectProfile: 'klaviyo', credentialRef: 'connect:klaviyo/api_key', open: true },
      },
    },
  };
  const findings = auditFlowAccountRequirements(definition, [
    { profileSlug: 'klaviyo', enabled: true, status: 'connected', credentialRef: 'connect:klaviyo/api_key' },
  ]);
  assert.equal(findings.filter(f => f.reason === 'import_open').length, 0);
});

test('typing a new account+key on imported HTTP step clears import_open even if old note remains', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'send', type: 'http_request', title: 'Send', headers: { Authorization: { $secretRef: 'connect:new-account/new_key' } } },
    ],
    ui: {
      credentialMappings: {
        'open:m1': { nodeId: 'send', connectProfile: 'klaviyo', credentialRef: 'connect:klaviyo/old_key', open: true },
      },
    },
  };
  const findings = auditFlowAccountRequirements(definition, [
    { profileSlug: 'new-account', enabled: true, status: 'connected', credentialRef: 'connect:new-account/new_key' },
  ]);
  assert.equal(findings.filter(f => f.reason === 'import_open').length, 0);
});

test('non-open note in credentialMappings counts for nothing even if its profile is disabled', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'send', type: 'http_request', title: 'Send', headers: { Authorization: { $secretRef: 'connect:good/api_key' } } },
    ],
    ui: {
      credentialMappings: {
        m1: { nodeId: 'send', connectProfile: 'disabled', credentialRef: 'connect:disabled/api_key', open: false },
      },
    },
  };
  const findings = auditFlowAccountRequirements(definition, [
    { profileSlug: 'good', enabled: true, status: 'connected', credentialRef: 'connect:good/api_key' },
    { profileSlug: 'disabled', enabled: false, status: 'connected', credentialRef: 'connect:disabled/api_key' },
  ]);
  assert.equal(findings.length, 0);
});

test('app steps (connect_tool, query, refresh_entity) check tenant.connectProfileSlug', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 'tool', type: 'connect_tool', title: 'Tool Step' },
      { id: 'query', type: 'query', title: 'Query Step' },
      { id: 'refresh', type: 'refresh_entity', title: 'Refresh Step' },
    ],
    tenant: { connectProfileSlug: 'acme' },
  };
  const findings = auditFlowAccountRequirements(definition, [
    { profileSlug: 'acme', enabled: false, status: 'connected' },
  ]);
  assert.equal(findings.length, 3);
  for (const f of findings) {
    assert.equal(f.severity, 'error');
    assert.equal(f.reason, 'account_blocked');
  }
});

test('app poll trigger (source.kind === connect_tool) checks tenant.connectProfileSlug', () => {
  const definition = {
    trigger: { id: 'poll', type: 'poll', title: 'Poll', source: { kind: 'connect_tool', tool: 'acme_list' } },
    nodes: [],
    tenant: { connectProfileSlug: 'acme' },
  };
  const findings = auditFlowAccountRequirements(definition, [
    { profileSlug: 'acme', enabled: true, status: 'unauthorized' },
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].nodeId, 'poll');
  assert.equal(findings[0].severity, 'error');
  assert.equal(findings[0].reason, 'account_blocked');
});

test('app steps inside for_each check tenant.connectProfileSlug', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      {
        id: 'loop', type: 'for_each', title: 'Loop',
        body: {
          nodes: [
            { id: 'inner_tool', type: 'connect_tool', title: 'Inner Tool' },
          ],
        },
      },
    ],
    tenant: { connectProfileSlug: 'acme' },
  };
  const findings = auditFlowAccountRequirements(definition, [
    { profileSlug: 'acme', enabled: false, status: 'connected' },
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].nodeId, 'inner_tool');
  assert.equal(findings[0].severity, 'error');
});

test('app steps inside embedded subflow check inner tenant', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      {
        id: 'sub', type: 'subflow', title: 'Subflow',
        definition: {
          tenant: { connectProfileSlug: 'inner-acme' },
          nodes: [
            { id: 'inner_query', type: 'query', title: 'Inner Query' },
          ],
        },
      },
    ],
    tenant: { connectProfileSlug: 'outer' },
  };
  const findings = auditFlowAccountRequirements(definition, [
    { profileSlug: 'outer', enabled: true, status: 'connected' },
    { profileSlug: 'inner-acme', enabled: true, status: 'unauthorized' },
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].nodeId, 'inner_query');
  assert.equal(findings[0].reason, 'account_blocked');
});

test('no row, default, degraded, and unreachable produce warnings only (never error)', () => {
  const makeFlow = (profile) => ({
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [
      { id: 's', type: 'noop', title: 'S', config: { key: { $secretRef: `connect:${profile}/k` } } },
    ],
  });
  const noRow = auditFlowAccountRequirements(makeFlow('nope'), []);
  assert.equal(noRow.length, 1);
  assert.equal(noRow[0].severity, 'warning');
  assert.equal(noRow[0].reason, 'account_unknown');

  const def = auditFlowAccountRequirements(makeFlow('d'), [
    { profileSlug: 'd', enabled: true, status: 'connected', credentialRef: 'connect:d/k' },
  ]);
  assert.equal(def.length, 0);

  const degraded = auditFlowAccountRequirements(makeFlow('d'), [
    { profileSlug: 'd', enabled: true, status: 'degraded' },
  ]);
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].severity, 'warning');
  assert.equal(degraded[0].reason, 'account_degraded');

  const unreachable = auditFlowAccountRequirements(makeFlow('d'), [
    { profileSlug: 'd', enabled: true, status: 'unreachable' },
  ]);
  assert.equal(unreachable.length, 1);
  assert.equal(unreachable[0].severity, 'warning');
  assert.equal(unreachable[0].reason, 'account_degraded');
});

const connected = [{ profileSlug: 'api-service', enabled: true, status: 'connected', credentialRef: 'connect:api-service/token' }];

test('a mark flagged unresolved with no secret on the step no longer blocks a web request', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [{ id: 'send', type: 'http_request', title: 'Send' }],
    ui: { credentialMappings: { 'open:m1': { nodeId: 'send', credentialRef: 'connect:api-service/used', open: true, resolved: false } } },
  };
  assert.equal(auditFlowAccountRequirements(definition, connected).filter(f => f.reason === 'import_open').length, 0);
});

test('one used and one old login with Authentication None clears the mark and a typed-in key clears it too', () => {
  const marks = {
    'open:used': { nodeId: 'send', credentialRef: 'connect:api-service/used', open: true, resolved: true },
    'open:old': { nodeId: 'send', credentialRef: 'connect:api-service/old', open: true, resolved: false },
  };
  const none = { trigger: { id: 'start', type: 'manual', title: 'Start' }, nodes: [{ id: 'send', type: 'http_request', title: 'Send' }], ui: { credentialMappings: marks } };
  assert.equal(auditFlowAccountRequirements(none, connected).filter(f => f.severity === 'error').length, 0);
  const typed = { ...none, nodes: [{ id: 'send', type: 'http_request', title: 'Send', headers: { 'X-Api-Key': { $secretRef: 'connect:api-service/typed' } } }] };
  assert.equal(auditFlowAccountRequirements(typed, connected).filter(f => f.severity === 'error').length, 0);
});

test('a mark still counts while the step holds the key the import wrote', () => {
  const definition = {
    trigger: { id: 'start', type: 'manual', title: 'Start' },
    nodes: [{ id: 'send', type: 'http_request', title: 'Send', headers: { 'X-Api-Key': { $secretRef: 'connect:api-service/placeholder' } } }],
    ui: { credentialMappings: { 'open:m1': { nodeId: 'send', credentialRef: 'connect:api-service/placeholder', open: true, resolved: true } } },
  };
  const findings = auditFlowAccountRequirements(definition, connected);
  assert.deepEqual(findings.map(f => f.reason), ['import_open']);
});

test('a placeholder step only counts a mark that was written for a placeholder', () => {
  const nodes = [{ id: 'send', type: 'noop', title: 'Send' }];
  const trigger = { id: 'start', type: 'manual', title: 'Start' };
  const mark = nodeType => ({ nodeId: 'send', credentialRef: 'connect:api-service/x', open: true, ...(nodeType ? { nodeType } : {}) });
  const reasons = note => auditFlowAccountRequirements({ trigger, nodes, ui: { credentialMappings: { a: note } } }, connected).map(f => f.reason);
  assert.deepEqual(reasons(mark()), ['import_open']);
  assert.deepEqual(reasons(mark('noop')), ['import_open']);
  assert.deepEqual(reasons(mark('http_request')), []);
});

test('an unbrought typed-in key warns without blocking and clears once the step holds a sign-in', () => {
  const trigger = { id: 'start', type: 'manual', title: 'Start' };
  const ui = { credentialMappings: { 'unbrought:m1': { nodeId: 'send', nodeType: 'http_request', inlineUnbrought: true } } };
  const bare = auditFlowAccountRequirements({ trigger, nodes: [{ id: 'send', type: 'http_request', title: 'Send' }], ui }, connected);
  assert.deepEqual(bare.map(f => [f.reason, f.severity]), [['import_unbrought', 'warning']]);
  const signedIn = auditFlowAccountRequirements({ trigger, nodes: [{ id: 'send', type: 'http_request', title: 'Send', headers: { Authorization: { $secretRef: 'connect:api-service/token' } } }], ui }, connected);
  assert.deepEqual(signedIn, []);
  const asCode = auditFlowAccountRequirements({ trigger, nodes: [{ id: 'send', type: 'code', title: 'Send' }], ui }, connected);
  assert.deepEqual(asCode, []);

  const withLoginAndSecondTypedKey = {
    trigger,
    nodes: [{ id: 'send', type: 'http_request', title: 'Send', headers: { Authorization: { $secretRef: 'connect:api-service/token' } } }],
    ui: {
      credentialMappings: {
        'unbrought:m2': {
          nodeId: 'send',
          nodeType: 'http_request',
          inlineUnbrought: true,
          baselineRefs: ['connect:api-service/token'],
        },
      },
    },
  };
  const both = auditFlowAccountRequirements(withLoginAndSecondTypedKey, connected);
  assert.deepEqual(both.map(f => [f.reason, f.severity]), [['import_unbrought', 'warning']]);

  const signedOut = [{ profileSlug: 'api-service', enabled: true, status: 'unauthorized' }];
  const disabled = [{ profileSlug: 'api-service', enabled: false, status: 'connected' }];
  for (const state of [signedOut, disabled]) {
    const blockedAndUnbrought = auditFlowAccountRequirements(withLoginAndSecondTypedKey, state);
    assert.deepEqual(
      blockedAndUnbrought.map(f => [f.reason, f.severity]),
      [['account_blocked', 'error'], ['import_unbrought', 'warning']],
    );
  }
});
