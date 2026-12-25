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
  assert.equal(findings.length, 2);
  const inner = findings.find(f => f.nodeId === 'inner');
  assert.ok(inner);
  assert.equal(inner.path, '$.nodes.0.body.nodes.0');
  assert.equal(inner.severity, 'error');
  assert.equal(inner.reason, 'account_blocked');
  assert.equal(findings[0].nodeId, 'loop');
  assert.equal(findings[0].path, '$.nodes.0');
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
