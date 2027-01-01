import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it } from 'vitest';
import { POST } from '../../app/api/playground/evaluate/route';
import { config as proxyConfig } from '../../proxy';
import {
  detectPlaygroundFormat,
  evaluatePlaygroundWorkflow,
  MAX_PLAYGROUND_DECODED_SOURCE_BYTES,
  MAX_PLAYGROUND_HTTP_BODY_BYTES,
  MAX_PLAYGROUND_PAYLOAD_BYTES,
  MAX_PLAYGROUND_TRIGGER_BYTES,
  PUBLIC_PLAYGROUND_CODE_DISABLED_CODE,
} from '../playground-engine';
import {
  configurePlaygroundRouteLimitsForTest,
  getPlaygroundInFlightCountForTest,
  resetPlaygroundRouteLimitsForTest,
  tryAcquirePlaygroundSlot,
} from '../playground-route-guard';
import { setPlaygroundWorkerScriptOverrideForTest } from '../playground-worker-runner';
import { getPlaygroundSample, PLAYGROUND_SAMPLES } from '../playground-samples';

afterEach(() => {
  resetPlaygroundRouteLimitsForTest();
  delete process.env.ARCHWAY_STUDIO_TRUST_PROXY_HEADERS;
});

describe('Migration Playground engine — 4 realistic samples', () => {
  it('Sample 1 (Shopify VIP Order Tagging): imports checksum .flow, preserves 64-bit order ID losslessly, and verifies strict zero-write dry run', async () => {
    const sample = getPlaygroundSample('shopify-vip-order-tag')!;
    const outcome = await evaluatePlaygroundWorkflow({
      format: 'auto',
      source: sample.source,
      triggerInputJson: sample.triggerInputJson,
    });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body.ok).toBe(true);
    if (!outcome.body.ok) return;

    expect(outcome.body.detectedFormat).toBe('shopify_flow');
    expect(outcome.body.executedExternalWrites).toBe(0);
    expect(outcome.body.liveProviderVerified).toBe(false);
    // Sample 1 compiles Liquid/tag helpers into code nodes; public mode disables node:vm fail-closed.
    expect(outcome.body.codeExecutionDisabled).toBe(true);
    expect(outcome.body.simulatedDecisionPathVerified).toBe(false);
    expect(outcome.body.simulation.codeExecutionWarning).toContain(
      'archway-flows test <file> --dry-run --strict',
    );
    expect(outcome.body.simulation.codeExecutionWarning).not.toMatch(/\bflows\s+dry-run\b/);
    expect(outcome.body.localCliExecutionNote).toContain('archway-flows test <file> --dry-run --strict');
    expect(outcome.body.localCliExecutionNote).toContain('local bounded JS evaluator');
    expect(outcome.body.validation.ok).toBe(true);
    expect(outcome.body.assessment.status).toBe('ready');
    expect(outcome.body.assessment.label).toBe('Migration complete');
    expect(outcome.body.assessment.activationBlocked).toBe(false);
    expect(outcome.body.assessment.blockerCount).toBe(0);

    // Verify lossless 64-bit order ID preservation (> Number.MAX_SAFE_INTEGER = 9007199254740991)
    const serializedTrigger = outcome.body.triggerFixtureJson ?? '';
    expect(serializedTrigger).toContain('9007199254740993');
    expect(serializedTrigger).not.toContain('9007199254740992');

    // Verify suppressed external writes and skipped non-matching branch
    expect(outcome.body.simulation.provenanceCounts.executed).toBeGreaterThanOrEqual(1);
    expect(outcome.body.simulation.provenanceCounts.suppressed).toBeGreaterThanOrEqual(1);
    expect(outcome.body.simulation.provenanceCounts.skipped).toBeGreaterThanOrEqual(1);

    // Pre-activation checklist catches sample placeholder Slack channel #ops-vip
    expect(
      outcome.body.checklist.placeholderDefaults.some(item => item.currentValue === '#ops-vip'),
    ).toBe(true);
    expect(outcome.body.checklist.requiredAccounts).toEqual(
      expect.arrayContaining(['Shopify', 'Slack']),
    );
    expect(outcome.body.exportTriggerFilename).toBe('trigger.json');
    expect(outcome.body.triggerFixtureJson).toBeTruthy();
    expect(outcome.body.cliCommand).toBe(
      `node packages/cli/dist/index.js test ${outcome.body.exportFilename} --trigger ./trigger.json --dry-run --strict`,
    );
    expect(outcome.body.assessment.sourceStepCount).toBe(5);
    expect(outcome.body.assessment.translatedSteps).toBe(5);
    expect(outcome.body.assessment.generatedHelperSteps).toBe(3);
  });

  it('verifies simulatedDecisionPathVerified=true and codeExecutionDisabled=false on a workflow with zero code nodes', async () => {
    const pureFlow = JSON.stringify({
      name: 'Simple Order Tag (No Code Nodes)',
      nodes: [
        {
          id: 't1',
          name: 'Shopify Order Created',
          type: 'n8n-nodes-base.shopifyTrigger',
          typeVersion: 1,
          parameters: { topic: 'orders/create' },
        },
        {
          id: 'n2',
          name: 'Notify Ops Slack',
          type: 'n8n-nodes-base.slack',
          typeVersion: 2,
          parameters: {
            resource: 'message',
            operation: 'post',
            channelId: '#ops-orders',
            text: '={{ $json.payload.name }}',
          },
        },
      ],
      connections: {
        'Shopify Order Created': {
          main: [[{ node: 'Notify Ops Slack', type: 'main', index: 0 }]],
        },
      },
    });
    const outcome = await evaluatePlaygroundWorkflow({
      format: 'n8n',
      source: pureFlow,
      triggerInputJson: JSON.stringify({
        payload: { id: 9007199254740993, name: '#5001' },
      }),
    });
    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body.ok).toBe(true);
    if (!outcome.body.ok) return;
    expect(outcome.body.codeExecutionDisabled).toBe(false);
    expect(outcome.body.simulatedDecisionPathVerified).toBe(true);
    expect(outcome.body.executedExternalWrites).toBe(0);
    expect(outcome.body.assessment.sourceStepCount).toBe(2);
    expect(outcome.body.assessment.translatedSteps).toBe(2);
    expect(outcome.body.assessment.generatedHelperSteps).toBe(0);
  });

  it('Sample 2 (Shopify High-Value Hold + 60m Wait): automatically inserts post-wait refresh_entity, reports generatedHelperSteps separately, and flags unpinned downstream branch honestly', async () => {
    const sample = getPlaygroundSample('shopify-high-value-hold-wait')!;
    const outcome = await evaluatePlaygroundWorkflow({
      format: 'auto',
      source: sample.source,
      triggerInputJson: sample.triggerInputJson,
    });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body.ok).toBe(true);
    if (!outcome.body.ok) return;

    expect(outcome.body.detectedFormat).toBe('shopify_flow');
    expect(outcome.body.executedExternalWrites).toBe(0);
    expect(outcome.body.liveProviderVerified).toBe(false);
    expect(outcome.body.validation.ok).toBe(true);
    expect(outcome.body.assessment.autoInsertedRefreshCount).toBeGreaterThanOrEqual(1);
    expect(outcome.body.assessment.sourceStepCount).toBe(6);
    expect(outcome.body.assessment.translatedSteps).toBe(6);
    expect(outcome.body.assessment.generatedHelperSteps).toBeGreaterThanOrEqual(1);
    expect(outcome.body.assessment.generatedHelperSteps).toBe(5);
    expect(outcome.body.assessment.generatedHelperStepIds).toEqual(
      expect.arrayContaining([...outcome.body.assessment.autoInsertedRefreshIds]),
    );

    const refreshNode = outcome.body.graph.nodes.find(node => node.autoInsertedRefresh);
    expect(refreshNode).toBeDefined();
    expect(refreshNode?.role).toBe('refresh');
    expect(refreshNode?.tool).toBe('shopify_get_order');

    // Downstream condition depends on simulated post-wait refresh_entity -> inconclusive unless pinned
    expect(outcome.body.simulation.inconclusiveSteps.length).toBeGreaterThanOrEqual(1);
    expect(outcome.body.simulatedDecisionPathVerified).toBe(false);
  });

  it('Sample 3 (Shopify Payment Capture Approval Guard): preserves authoritative importer counts without inflating manual_review into translatedSteps', async () => {
    const sample = getPlaygroundSample('shopify-capture-approval-guard')!;
    const outcome = await evaluatePlaygroundWorkflow({
      format: 'auto',
      source: sample.source,
      triggerInputJson: sample.triggerInputJson,
    });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body.ok).toBe(true);
    if (!outcome.body.ok) return;

    expect(outcome.body.detectedFormat).toBe('shopify_flow');
    expect(outcome.body.executedExternalWrites).toBe(0);
    expect(outcome.body.liveProviderVerified).toBe(false);
    expect(outcome.body.assessment.activationBlocked).toBe(true);
    expect(outcome.body.assessment.status).toBe('blocked');
    expect(outcome.body.assessment.label).toBe('Activation blocked');
    expect(outcome.body.assessment.sourceStepCount).toBe(4);
    expect(outcome.body.assessment.totalSteps).toBe(4);
    expect(outcome.body.assessment.translatedSteps).toBe(3);
    expect(outcome.body.assessment.manualReviewSteps).toBe(1);
    expect(outcome.body.assessment.unsupportedSteps).toBe(0);
    expect(outcome.body.assessment.generatedHelperSteps).toBe(2);
    expect(outcome.body.assessment.blockers.length).toBeGreaterThanOrEqual(1);
    expect(
      outcome.body.assessment.blockers.some(
        blocker =>
          blocker.kind === 'manual_review' &&
          blocker.reasons.includes('SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW'),
      ),
    ).toBe(true);

    const blockedGraphNode = outcome.body.graph.nodes.find(node => node.blockerKind === 'manual_review');
    expect(blockedGraphNode).toBeDefined();
    expect(blockedGraphNode?.tool).toBe('shopify_capture_payment');
  });

  it('Sample 4 (n8n Order Paid -> Code -> Slack + Klaviyo): disables untrusted JS code execution in public mode without invoking node:vm, sets codeExecutionDisabled=true and simulatedDecisionPathVerified=false, and suppresses writes', async () => {
    const sample = getPlaygroundSample('n8n-order-paid-code-slack-klaviyo')!;
    const outcome = await evaluatePlaygroundWorkflow({
      format: 'auto',
      source: sample.source,
      triggerInputJson: sample.triggerInputJson,
    });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body.ok).toBe(true);
    if (!outcome.body.ok) return;

    expect(outcome.body.detectedFormat).toBe('n8n');
    expect(outcome.body.executedExternalWrites).toBe(0);
    expect(outcome.body.liveProviderVerified).toBe(false);
    expect(outcome.body.codeExecutionDisabled).toBe(true);
    expect(outcome.body.simulation.codeExecutionDisabled).toBe(true);
    expect(outcome.body.simulatedDecisionPathVerified).toBe(false);
    expect(outcome.body.validation.ok).toBe(true);
    expect(
      outcome.body.assessment.warnings.some(
        w => w.code === PUBLIC_PLAYGROUND_CODE_DISABLED_CODE,
      ),
    ).toBe(true);

    // Explicit steps.<id>.output references compiled (no implicit items[] fan-out)
    expect(outcome.body.definitionJson).toContain('steps.');
    expect(outcome.body.definitionJson).not.toContain('items[]');

    const codeStep = outcome.body.simulation.steps.find(step => step.type === 'code');
    expect(codeStep).toBeDefined();
    expect(codeStep?.status).toBe('succeeded');
    expect(codeStep?.inconclusive).toBe(true);
    expect(codeStep?.output).toMatchObject({
      dryRun: true,
      codeExecutionDisabled: true,
      reason: PUBLIC_PLAYGROUND_CODE_DISABLED_CODE,
    });

    // Slack + Klaviyo writes are still simulated cleanly and suppressed (0 external writes)
    const toolSteps = outcome.body.simulation.steps.filter(step => step.type === 'connect_tool');
    expect(toolSteps.length).toBe(2);
    expect(toolSteps.every(step => step.provenance === 'suppressed')).toBe(true);

    expect(outcome.body.checklist.requiredAccounts).toEqual(
      expect.arrayContaining(['Shopify', 'Slack', 'Klaviyo']),
    );
    expect(
      outcome.body.checklist.placeholderDefaults.some(item => item.currentValue === '#ops-orders'),
    ).toBe(true);
  });

  it('never executes untrusted JS inside code nodes (even code that throws if invoked)', async () => {
    const throwingCodeN8n = JSON.stringify({
      name: 'Untrusted Code Probe',
      nodes: [
        {
          id: 'n1',
          name: 'Webhook',
          type: 'n8n-nodes-base.webhook',
          typeVersion: 1,
          parameters: { path: 'probe' },
        },
        {
          id: 'n2',
          name: 'Exploit Probe',
          type: 'n8n-nodes-base.code',
          typeVersion: 2,
          parameters: {
            jsCode: 'throw new Error("VM_SHOULD_NEVER_EXECUTE");',
          },
        },
      ],
      connections: {
        Webhook: { main: [[{ node: 'Exploit Probe', type: 'main', index: 0 }]] },
      },
    });
    const outcome = await evaluatePlaygroundWorkflow({
      format: 'n8n',
      source: throwingCodeN8n,
    });
    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body.ok).toBe(true);
    if (!outcome.body.ok) return;
    expect(outcome.body.codeExecutionDisabled).toBe(true);
    expect(outcome.body.simulatedDecisionPathVerified).toBe(false);
    expect(outcome.body.simulation.ok).toBe(true);
    expect(outcome.body.simulation.error).toBeUndefined();
    expect(JSON.stringify(outcome.body.simulation)).not.toContain('VM_SHOULD_NEVER_EXECUTE');
  });

  it('validates all 4 shipped samples with WASM kernel when binary is present', async () => {
    for (const sample of PLAYGROUND_SAMPLES) {
      const outcome = await evaluatePlaygroundWorkflow({
        format: 'auto',
        source: sample.source,
        triggerInputJson: sample.triggerInputJson,
      });
      expect(outcome.httpStatus).toBe(200);
      expect(outcome.body.ok).toBe(true);
      if (!outcome.body.ok) continue;
      expect(outcome.body.validation.ok).toBe(true);
      if (outcome.body.validation.wasm.available) {
        expect(outcome.body.validation.wasm.valid).toBe(true);
        expect(outcome.body.validation.wasm.errors).toEqual([]);
      }
    }
  });
});

describe('Migration Playground engine — binary .flow, secrets, payload cap, and ignorePins', () => {
  it('auto-detects and imports a raw 32-byte binary digest-prefixed Shopify .flow export (both Uint8Array and base64)', async () => {
    const sample = getPlaygroundSample('shopify-vip-order-tag')!;
    const jsonStart = sample.source.indexOf('{');
    const jsonBody = sample.source.slice(jsonStart);

    // Construct a 32-byte non-UTF8 binary digest header matching real Shopify .flow exports.
    const binaryHeader = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) {
      binaryHeader[i] = 0x80 + ((i * 7) % 120);
    }
    const jsonBytes = new TextEncoder().encode(jsonBody);
    const combined = new Uint8Array(binaryHeader.byteLength + jsonBytes.byteLength);
    combined.set(binaryHeader, 0);
    combined.set(jsonBytes, binaryHeader.byteLength);

    expect(detectPlaygroundFormat({ sourceBytes: combined })).toBe('shopify_flow');

    const bytesOutcome = await evaluatePlaygroundWorkflow({
      format: 'auto',
      sourceBytes: combined,
      triggerInputJson: sample.triggerInputJson,
    });
    expect(bytesOutcome.httpStatus).toBe(200);
    expect(bytesOutcome.body.ok).toBe(true);
    if (bytesOutcome.body.ok) {
      expect(bytesOutcome.body.detectedFormat).toBe('shopify_flow');
      expect(bytesOutcome.body.executedExternalWrites).toBe(0);
      expect(bytesOutcome.body.liveProviderVerified).toBe(false);
    }

    const base64Outcome = await evaluatePlaygroundWorkflow({
      format: 'auto',
      sourceBase64: Buffer.from(combined).toString('base64'),
      triggerInputJson: sample.triggerInputJson,
    });
    expect(base64Outcome.httpStatus).toBe(200);
    expect(base64Outcome.body.ok).toBe(true);
  });

  it('fails closed on raw secrets without echoing secret values', async () => {
    const secretLiteral = ['sk', 'live', '51SyntheticTestToken9876543210ABCDE'].join('_');
    const taintedN8n = JSON.stringify({
      name: 'Leaky Workflow',
      nodes: [
        {
          id: 't1',
          name: 'Webhook',
          type: 'n8n-nodes-base.webhook',
          typeVersion: 1,
          parameters: { path: 'orders' },
        },
        {
          id: 'n2',
          name: 'Notify',
          type: 'n8n-nodes-base.slack',
          typeVersion: 2,
          parameters: {
            resource: 'message',
            operation: 'post',
            channelId: '#ops-orders',
            text: `Token ${secretLiteral}`,
          },
        },
      ],
      connections: {
        Webhook: { main: [[{ node: 'Notify', type: 'main', index: 0 }]] },
      },
    });

    const outcome = await evaluatePlaygroundWorkflow({
      format: 'n8n',
      source: taintedN8n,
    });

    expect(outcome.httpStatus).toBe(400);
    expect(outcome.body.ok).toBe(false);
    if (outcome.body.ok) return;
    expect(outcome.body.errorCode).toBe('RAW_SECRET_DETECTED');
    expect(outcome.body.secretFindings.length).toBeGreaterThan(0);
    expect(outcome.body.executedExternalWrites).toBe(0);
    expect(outcome.body.liveProviderVerified).toBe(false);
    expect(JSON.stringify(outcome.body)).not.toContain(secretLiteral);
  });

  it('rejects oversized payloads above 512 KiB with fail-closed HTTP 413', async () => {
    const oversizedSource = 'a'.repeat(MAX_PLAYGROUND_PAYLOAD_BYTES + 128);
    const outcome = await evaluatePlaygroundWorkflow({
      format: 'auto',
      source: oversizedSource,
    });
    expect(outcome.httpStatus).toBe(413);
    expect(outcome.body.ok).toBe(false);
    if (!outcome.body.ok) {
      expect(outcome.body.errorCode).toBe('PAYLOAD_TOO_LARGE');
      expect(outcome.body.executedExternalWrites).toBe(0);
      expect(outcome.body.liveProviderVerified).toBe(false);
    }
  });

  it('forwards ignorePins to dry-run simulation, surfaces pinWarnings when static pins shadow trigger data, and clears them when ignorePins is true', async () => {
    const sample = getPlaygroundSample('shopify-vip-order-tag')!;
    // Send a non-VIP low-value order to exercise the otherwise branch!
    const lowValueTrigger = JSON.stringify({
      id: 9007199254740997,
      name: '#5009',
      total_price: '45.00',
      currency: 'USD',
      customer: { id: 9007199254741299, tags: 'standard' },
    });

    const outcome = await evaluatePlaygroundWorkflow({
      format: 'shopify_flow',
      source: sample.source,
      triggerInputJson: lowValueTrigger,
      ignorePins: true,
    });
    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body.ok).toBe(true);
    if (!outcome.body.ok) return;

    expect(outcome.body.executedExternalWrites).toBe(0);
    expect(outcome.body.liveProviderVerified).toBe(false);
    expect(outcome.body.codeExecutionDisabled).toBe(true);
    expect(outcome.body.simulatedDecisionPathVerified).toBe(false);
    expect(outcome.body.cliCommand).toBe(
      `node packages/cli/dist/index.js test ${outcome.body.exportFilename} --trigger ./trigger.json --ignore-pins --dry-run --strict`,
    );
    // Otherwise branch (update_order_note) was reached and suppressed; VIP tags were unreached/skipped.
    const noteStep = outcome.body.simulation.steps.find(step =>
      step.title.toLowerCase().includes('standard'),
    );
    const vipTagStep = outcome.body.simulation.steps.find(step =>
      step.title.toLowerCase().includes('vip order tags'),
    );
    expect(noteStep?.status).toBe('succeeded');
    expect(noteStep?.provenance).toBe('suppressed');
    expect(vipTagStep?.status).toBe('unreached');
    expect(vipTagStep?.provenance).toBe('skipped');

    // Now test shadowing pinData on a zero-code workflow with a read-only external lookup step.
    const lookupFlow = JSON.stringify({
      name: 'Order Lookup & Slack Alert',
      nodes: [
        {
          id: 'n1',
          name: 'Shopify Order Created',
          type: 'n8n-nodes-base.shopifyTrigger',
          typeVersion: 1,
          parameters: { topic: 'orders/create' },
        },
        {
          id: 'n2',
          name: 'Fetch Order Details',
          type: 'n8n-nodes-base.httpRequest',
          typeVersion: 4,
          parameters: {
            method: 'GET',
            url: 'https://api.store.example/orders/lookup',
          },
        },
        {
          id: 'n3',
          name: 'Notify Ops Slack',
          type: 'n8n-nodes-base.slack',
          typeVersion: 2,
          parameters: {
            resource: 'message',
            operation: 'post',
            channelId: '#ops-orders',
            text: '={{ $json.order_id }}',
          },
        },
      ],
      connections: {
        'Shopify Order Created': {
          main: [[{ node: 'Fetch Order Details', type: 'main', index: 0 }]],
        },
        'Fetch Order Details': {
          main: [[{ node: 'Notify Ops Slack', type: 'main', index: 0 }]],
        },
      },
    });
    const lookupTrigger = JSON.stringify({
      deliveryId: 'deliv-pin-7001',
      receivedAt: '2026-12-27T14:15:00.000Z',
      payload: { id: 9007199254740995, name: '#7001', total_price: '725.00' },
    });
    const baseLookup = await evaluatePlaygroundWorkflow({
      format: 'n8n',
      source: lookupFlow,
      triggerInputJson: lookupTrigger,
    });
    expect(baseLookup.body.ok).toBe(true);
    if (!baseLookup.body.ok) return;
    const lookupId = baseLookup.body.graph.nodes.find(n => n.type === 'http_request')?.id;
    expect(lookupId).toBeTruthy();

    // Pin a mismatched order_id on the lookup step -> pinWarnings emitted when ignorePins: false.
    const shadowed = await evaluatePlaygroundWorkflow({
      format: 'n8n',
      source: lookupFlow,
      triggerInputJson: lookupTrigger,
      pinData: {
        [lookupId!]: {
          order_id: 'gid://shopify/Order/123456',
          fulfillment_status: null,
          total_price: '725.00',
        },
      },
      ignorePins: false,
    });
    expect(shadowed.body.ok).toBe(true);
    if (!shadowed.body.ok) return;
    expect(shadowed.body.simulation.pinWarnings.length).toBeGreaterThan(0);
    expect(shadowed.body.simulatedDecisionPathVerified).toBe(false);
    expect(
      shadowed.body.simulation.steps.find(s => s.nodeId === lookupId)?.provenance,
    ).toBe('pinned');

    // Re-running with ignorePins: true strips the shadowing pin so pinWarnings clears!
    const ignored = await evaluatePlaygroundWorkflow({
      format: 'n8n',
      source: lookupFlow,
      triggerInputJson: lookupTrigger,
      pinData: {
        [lookupId!]: {
          order_id: 'gid://shopify/Order/123456',
          fulfillment_status: null,
          total_price: '725.00',
        },
      },
      ignorePins: true,
    });
    expect(ignored.body.ok).toBe(true);
    if (!ignored.body.ok) return;
    expect(ignored.body.simulation.pinWarnings).toEqual([]);
    expect(
      ignored.body.simulation.steps.find(s => s.nodeId === lookupId)?.provenance,
    ).toBe('simulated');
  });
});

describe('POST /api/playground/evaluate route boundary & proxy exclusion', () => {
  it('returns HTTP 200 with Cache-Control: no-store and X-Content-Type-Options: nosniff for a valid sample', async () => {
    const sample = getPlaygroundSample('shopify-vip-order-tag')!;
    const req = new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        format: 'auto',
        source: sample.source,
        triggerInputJson: sample.triggerInputJson,
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');

    const json = (await res.json()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.executedExternalWrites).toBe(0);
    expect(json.liveProviderVerified).toBe(false);
    expect(json.codeExecutionDisabled).toBe(true);
    expect(json.simulatedDecisionPathVerified).toBe(false);
  });

  it('fails closed with HTTP 413 on oversize request body and HTTP 400 on malformed/empty body', async () => {
    const hugeReq = new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        format: 'auto',
        source: 'x'.repeat(MAX_PLAYGROUND_HTTP_BODY_BYTES + 20_000),
      }),
    });
    const hugeRes = await POST(hugeReq);
    expect(hugeRes.status).toBe(413);
    expect(hugeRes.headers.get('cache-control')).toBe('no-store');
    expect(hugeRes.headers.get('x-content-type-options')).toBe('nosniff');

    const badJsonReq = new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not valid json',
    });
    const badJsonRes = await POST(badJsonReq);
    expect(badJsonRes.status).toBe(400);
    expect(badJsonRes.headers.get('x-content-type-options')).toBe('nosniff');

    const emptySourceReq = new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'auto', source: '   ' }),
    });
    const emptySourceRes = await POST(emptySourceReq);
    expect(emptySourceRes.status).toBe(400);
  });

  it('allows a ~450 KiB base64-encoded binary .flow through HTTP transport while rejecting a >512 KiB decoded .flow with HTTP 413 (P2-08)', async () => {
    const sample = getPlaygroundSample('shopify-vip-order-tag')!;
    const jsonStart = sample.source.indexOf('{');
    const jsonBody = sample.source.slice(jsonStart);

    // Pad with trailing spaces inside JSON whitespace so the decoded binary .flow is ~450 KiB (~600 KiB base64!)
    const binaryHeader = new Uint8Array(32).fill(0x9a);
    const jsonBytes = new TextEncoder().encode(jsonBody);
    const target450KiB = 450 * 1024;
    const padded450 = new Uint8Array(target450KiB);
    padded450.set(binaryHeader, 0);
    padded450.set(jsonBytes, binaryHeader.byteLength);
    padded450.fill(0x20, binaryHeader.byteLength + jsonBytes.byteLength);

    const req450 = new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        format: 'auto',
        sourceBase64: Buffer.from(padded450).toString('base64'),
        triggerInputJson: sample.triggerInputJson,
      }),
    });
    const res450 = await POST(req450);
    expect(res450.status).toBe(200);
    const body450 = (await res450.json()) as Record<string, unknown>;
    expect(body450.ok).toBe(true);
    expect(body450.detectedFormat).toBe('shopify_flow');
    expect(body450.executedExternalWrites).toBe(0);

    // Now send 513 KiB decoded binary .flow (fits under MAX_PLAYGROUND_HTTP_BODY_BYTES as base64, MUST fail closed with 413 at decoded check)
    const target513KiB = MAX_PLAYGROUND_DECODED_SOURCE_BYTES + 1024;
    const padded513 = new Uint8Array(target513KiB);
    padded513.set(binaryHeader, 0);
    padded513.set(jsonBytes, binaryHeader.byteLength);
    padded513.fill(0x20, binaryHeader.byteLength + jsonBytes.byteLength);

    const req513 = new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        format: 'auto',
        sourceBase64: Buffer.from(padded513).toString('base64'),
      }),
    });
    const res513 = await POST(req513);
    expect(res513.status).toBe(413);
    const body513 = (await res513.json()) as Record<string, unknown>;
    expect(body513.ok).toBe(false);
    expect(body513.errorCode).toBe('PAYLOAD_TOO_LARGE');

    // Trigger JSON > 128 KiB also fails closed with HTTP 413
    const hugeTriggerRes = await evaluatePlaygroundWorkflow({
      format: 'auto',
      source: sample.source,
      triggerInputJson: JSON.stringify({ pad: 'x'.repeat(MAX_PLAYGROUND_TRIGGER_BYTES + 512) }),
    });
    expect(hugeTriggerRes.httpStatus).toBe(413);
  });

  it('enforces bounded in-flight concurrency (503) and conservative rate limits (429) without trusting spoofed x-forwarded-for headers (P1-03)', async () => {
    const sample = getPlaygroundSample('shopify-vip-order-tag')!;
    const makeReq = (xff: string) =>
      new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': xff,
        },
        body: JSON.stringify({
          format: 'auto',
          source: sample.source,
        }),
      });

    // 1. Concurrency cap -> HTTP 503 with Retry-After: 2
    configurePlaygroundRouteLimitsForTest({ maxInFlight: 1, maxRequestsPerWindow: 20 });
    const release = tryAcquirePlaygroundSlot();
    expect(release).not.toBeNull();
    try {
      const busyRes = await POST(makeReq('198.51.100.1'));
      expect(busyRes.status).toBe(503);
      expect(busyRes.headers.get('retry-after')).toBe('2');
      expect(busyRes.headers.get('cache-control')).toBe('no-store');
      expect(busyRes.headers.get('x-content-type-options')).toBe('nosniff');
      const busyBody = (await busyRes.json()) as Record<string, unknown>;
      expect(busyBody.errorCode).toBe('SERVICE_BUSY');
    } finally {
      release?.();
    }

    // 2. Conservative shared bucket ignores rotating x-forwarded-for when ARCHWAY_STUDIO_TRUST_PROXY_HEADERS is unset
    configurePlaygroundRouteLimitsForTest({ maxInFlight: 4, maxRequestsPerWindow: 2, windowMs: 60_000 });
    expect((await POST(makeReq('203.0.113.1'))).status).toBe(200);
    expect((await POST(makeReq('203.0.113.2'))).status).toBe(200);
    const limited = await POST(makeReq('203.0.113.3'));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(limited.headers.get('cache-control')).toBe('no-store');
    expect(limited.headers.get('x-content-type-options')).toBe('nosniff');

    // 3. When ARCHWAY_STUDIO_TRUST_PROXY_HEADERS=1, separate client IPs get separate buckets
    process.env.ARCHWAY_STUDIO_TRUST_PROXY_HEADERS = '1';
    configurePlaygroundRouteLimitsForTest({ maxInFlight: 4, maxRequestsPerWindow: 1, windowMs: 60_000 });
    expect((await POST(makeReq('198.51.100.10'))).status).toBe(200);
    expect((await POST(makeReq('198.51.100.10'))).status).toBe(429);
    expect((await POST(makeReq('198.51.100.11'))).status).toBe(200);
  });

  it('excludes /playground and /playground/* from the proxy org_id gate', () => {
    const sourcePattern = proxyConfig.matcher[0]!.source;
    const matcherRegex = new RegExp(`^${sourcePattern}$`);
    expect(matcherRegex.test('/playground')).toBe(false);
    expect(matcherRegex.test('/playground/')).toBe(false);
    expect(matcherRegex.test('/playground/share')).toBe(false);
    expect(matcherRegex.test('/forms/abc')).toBe(false);
    expect(matcherRegex.test('/chat/abc')).toBe(false);
    expect(matcherRegex.test('/')).toBe(true);
    expect(matcherRegex.test('/flows/order-hold')).toBe(true);
  });

  it('hard-terminates a synchronous infinite CPU loop in the isolated worker at timeout, releases capacity only after settlement, and recovers cleanly (P1)', async () => {
    const sample = getPlaygroundSample('shopify-vip-order-tag')!;
    const makeReq = () =>
      new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          format: 'auto',
          source: sample.source,
          triggerInputJson: sample.triggerInputJson,
        }),
      });

    configurePlaygroundRouteLimitsForTest({
      maxInFlight: 1,
      maxRequestsPerWindow: 20,
      timeoutMs: 180,
    });
    setPlaygroundWorkerScriptOverrideForTest('while (true) {}');

    const startedAt = performance.now();
    const hungPromise = POST(makeReq());

    // While the infinite CPU loop runs inside the worker, the single evaluation slot is held (HTTP 503 for concurrent callers).
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(getPlaygroundInFlightCountForTest()).toBe(1);
    const busyRes = await POST(makeReq());
    expect(busyRes.status).toBe(503);
    expect(busyRes.headers.get('retry-after')).toBe('2');

    // Timeout hard-terminates the worker thread and returns HTTP 504 EVALUATION_TIMEOUT.
    const timedOutRes = await hungPromise;
    const elapsedMs = performance.now() - startedAt;
    expect(timedOutRes.status).toBe(504);
    expect(elapsedMs).toBeLessThan(2000);
    expect(timedOutRes.headers.get('cache-control')).toBe('no-store');
    expect(timedOutRes.headers.get('x-content-type-options')).toBe('nosniff');
    const timedOutBody = (await timedOutRes.json()) as Record<string, unknown>;
    expect(timedOutBody.ok).toBe(false);
    expect(timedOutBody.errorCode).toBe('EVALUATION_TIMEOUT');

    // Concurrency slot is cleanly back at 0 after worker.terminate() settles.
    expect(getPlaygroundInFlightCountForTest()).toBe(0);

    // Restore real evaluator and confirm immediate recovery with HTTP 200.
    setPlaygroundWorkerScriptOverrideForTest(null);
    configurePlaygroundRouteLimitsForTest({
      maxInFlight: 1,
      maxRequestsPerWindow: 20,
      timeoutMs: 5_000,
    });
    const recoveredRes = await POST(makeReq());
    expect(recoveredRes.status).toBe(200);
    const recoveredBody = (await recoveredRes.json()) as {
      ok: boolean;
      executedExternalWrites: number;
      validation?: { wasm?: { available: boolean; valid: boolean | null } };
    };
    expect(recoveredBody.ok).toBe(true);
    expect(recoveredBody.executedExternalWrites).toBe(0);
    expect(recoveredBody.validation?.wasm?.available).toBe(true);
    expect(recoveredBody.validation?.wasm?.valid).toBe(true);
    expect(getPlaygroundInFlightCountForTest()).toBe(0);
  });

  it('reads and times out stalled HTTP request bodies BEFORE acquiring an evaluation concurrency slot (P1)', async () => {
    const sample = getPlaygroundSample('shopify-vip-order-tag')!;
    configurePlaygroundRouteLimitsForTest({
      maxInFlight: 1,
      maxRequestsPerWindow: 20,
      bodyReadTimeoutMs: 160,
      timeoutMs: 5_000,
    });

    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"format":"auto","source":"'));
        // Deliberately never close or enqueue further bytes.
      },
    });
    const slowReq = new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stalledStream,
      duplex: 'half',
    } as ConstructorParameters<typeof NextRequest>[1]);

    const slowPromise = POST(slowReq);
    await new Promise(resolve => setTimeout(resolve, 25));

    // Stalled HTTP body read MUST NOT hold an evaluation slot, so a concurrent valid request succeeds even with maxInFlight=1.
    expect(getPlaygroundInFlightCountForTest()).toBe(0);
    const fastReq = new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        format: 'auto',
        source: sample.source,
        triggerInputJson: sample.triggerInputJson,
      }),
    });
    const fastRes = await POST(fastReq);
    expect(fastRes.status).toBe(200);
    const fastBody = (await fastRes.json()) as Record<string, unknown>;
    expect(fastBody.ok).toBe(true);

    // The stalled body fails closed with HTTP 408 REQUEST_TIMEOUT and zero leaked slots.
    const slowRes = await slowPromise;
    expect(slowRes.status).toBe(408);
    expect(slowRes.headers.get('cache-control')).toBe('no-store');
    expect(slowRes.headers.get('x-content-type-options')).toBe('nosniff');
    const slowBody = (await slowRes.json()) as Record<string, unknown>;
    expect(slowBody.ok).toBe(false);
    expect(slowBody.errorCode).toBe('REQUEST_TIMEOUT');
    expect(getPlaygroundInFlightCountForTest()).toBe(0);
  });

  it('accepts an exact 524,288-byte decoded binary .flow combined with a 128,010-byte quote-heavy trigger JSON while failing closed at 524,289 source or 131,073 trigger bytes (P2-08)', async () => {
    const sample = getPlaygroundSample('shopify-vip-order-tag')!;
    const jsonStart = sample.source.indexOf('{');
    const jsonBytes = new TextEncoder().encode(sample.source.slice(jsonStart));
    const binaryHeader = new Uint8Array(32);
    for (let i = 0; i < binaryHeader.length; i += 1) {
      binaryHeader[i] = 0x80 + (i % 64);
    }

    const exact512KiB = new Uint8Array(MAX_PLAYGROUND_DECODED_SOURCE_BYTES); // 524,288 bytes
    exact512KiB.set(binaryHeader, 0);
    exact512KiB.set(jsonBytes, binaryHeader.byteLength);
    exact512KiB.fill(0x20, binaryHeader.byteLength + jsonBytes.byteLength);

    // Build a quote-heavy trigger JSON of exactly 128,010 bytes whose outer JSON escaping expands well past the old 862,891-byte cap.
    const baseTriggerObj = {
      deliveryId: 'deliv-boundary-512k-128k-1',
      receivedAt: '2026-12-27T14:00:00.000Z',
      payload: {
        id: 9007199254740993,
        name: '#5001',
        total_price: '349.50',
        currency: 'USD',
        items: Array.from({ length: 31_957 }, () => 'a'),
      },
    };
    const triggerJson = JSON.stringify(baseTriggerObj);
    const triggerBytes = Buffer.byteLength(triggerJson, 'utf8');
    expect(triggerBytes).toBe(128_010);
    expect(triggerBytes).toBeLessThanOrEqual(MAX_PLAYGROUND_TRIGGER_BYTES);

    const combinedBody = JSON.stringify({
      format: 'auto',
      sourceBase64: Buffer.from(exact512KiB).toString('base64'),
      triggerInputJson: triggerJson,
    });
    const serializedHttpBytes = Buffer.byteLength(combinedBody, 'utf8');
    // Reproduces Astra's exact combined payload (> old 862,891 cap, <= new transport cap).
    expect(serializedHttpBytes).toBeGreaterThan(862_891);
    expect(serializedHttpBytes).toBeLessThanOrEqual(MAX_PLAYGROUND_HTTP_BODY_BYTES);

    const okRes = await POST(
      new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: combinedBody,
      }),
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as Record<string, unknown>;
    expect(okJson.ok).toBe(true);
    expect(okJson.executedExternalWrites).toBe(0);

    // 524,289 decoded source bytes (512 KiB + 1) -> HTTP 413 PAYLOAD_TOO_LARGE
    const overSource = new Uint8Array(MAX_PLAYGROUND_DECODED_SOURCE_BYTES + 1);
    overSource.set(exact512KiB, 0);
    overSource[MAX_PLAYGROUND_DECODED_SOURCE_BYTES] = 0x20;
    const overSourceRes = await POST(
      new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          format: 'auto',
          sourceBase64: Buffer.from(overSource).toString('base64'),
        }),
      }),
    );
    expect(overSourceRes.status).toBe(413);
    expect(((await overSourceRes.json()) as Record<string, unknown>).errorCode).toBe('PAYLOAD_TOO_LARGE');

    // 131,073 trigger bytes (128 KiB + 1) -> HTTP 413 PAYLOAD_TOO_LARGE
    const prefix = '{"pad":"';
    const suffix = '"}';
    const overTriggerJson =
      prefix + 'x'.repeat(MAX_PLAYGROUND_TRIGGER_BYTES + 1 - prefix.length - suffix.length) + suffix;
    expect(Buffer.byteLength(overTriggerJson, 'utf8')).toBe(MAX_PLAYGROUND_TRIGGER_BYTES + 1);
    const overTriggerRes = await POST(
      new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          format: 'auto',
          source: sample.source,
          triggerInputJson: overTriggerJson,
        }),
      }),
    );
    expect(overTriggerRes.status).toBe(413);
    expect(((await overTriggerRes.json()) as Record<string, unknown>).errorCode).toBe('PAYLOAD_TOO_LARGE');
  });

  it('accepts an exact 524,288-byte escape-heavy textual workflow whose JSON-serialized HTTP body exceeds the old 993,963-byte cap while failing closed at 524,289 decoded text bytes (P2-08 residual)', async () => {
    const sample = getPlaygroundSample('shopify-vip-order-tag')!;
    const baseSourceBytes = Buffer.byteLength(sample.source, 'utf8');
    const padLength = MAX_PLAYGROUND_DECODED_SOURCE_BYTES - baseSourceBytes;
    expect(padLength).toBeGreaterThan(0);

    // Valid trailing JSON newline whitespace: 1 byte decoded, 2 bytes ("\n") inside outer JSON request body.
    const exact512KiBText = sample.source + '\n'.repeat(padLength);
    expect(Buffer.byteLength(exact512KiBText, 'utf8')).toBe(MAX_PLAYGROUND_DECODED_SOURCE_BYTES);

    const serializedBody = JSON.stringify({
      format: 'auto',
      source: exact512KiBText,
      triggerInputJson: sample.triggerInputJson,
    });
    const serializedHttpBytes = Buffer.byteLength(serializedBody, 'utf8');
    expect(serializedHttpBytes).toBeGreaterThan(993_963);
    expect(serializedHttpBytes).toBeLessThanOrEqual(MAX_PLAYGROUND_HTTP_BODY_BYTES);

    const okRes = await POST(
      new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: serializedBody,
      }),
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as Record<string, unknown>;
    expect(okJson.ok).toBe(true);
    expect(okJson.executedExternalWrites).toBe(0);

    // 524,289 decoded text bytes (512 KiB + 1) -> fails closed with HTTP 413 PAYLOAD_TOO_LARGE
    const overTextSource = exact512KiBText + '\n';
    expect(Buffer.byteLength(overTextSource, 'utf8')).toBe(MAX_PLAYGROUND_DECODED_SOURCE_BYTES + 1);
    const overTextRes = await POST(
      new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          format: 'auto',
          source: overTextSource,
          triggerInputJson: sample.triggerInputJson,
        }),
      }),
    );
    expect(overTextRes.status).toBe(413);
    expect(((await overTextRes.json()) as Record<string, unknown>).errorCode).toBe('PAYLOAD_TOO_LARGE');
  });

  it('exports effective simulated pinData in definitionJson and round-trips through the real built CLI binary with matching outcomes (P2-09)', async () => {
    const repoRoot = path.resolve(process.cwd(), '../..');
    const cliDist = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js');
    const workDir = mkdtempSync(path.join(tmpdir(), 'archway-pg-cli-roundtrip-'));

    try {
      const lookupFlow = JSON.stringify({
        name: 'Order Lookup and Slack Alert',
        nodes: [
          {
            id: 't1',
            name: 'Shopify Order Created',
            type: 'n8n-nodes-base.shopifyTrigger',
            typeVersion: 1,
            parameters: { topic: 'orders/create' },
          },
          {
            id: 'h1',
            name: 'Fetch Order Details',
            type: 'n8n-nodes-base.httpRequest',
            typeVersion: 4,
            parameters: {
              method: 'GET',
              url: 'https://ops.store.example/orders/lookup',
            },
          },
          {
            id: 's1',
            name: 'Notify Ops Slack',
            type: 'n8n-nodes-base.slack',
            typeVersion: 2,
            parameters: {
              channelId: '#ops-orders',
              text: 'Order {{ $json.name }} checked',
            },
          },
        ],
        connections: {
          'Shopify Order Created': {
            main: [[{ node: 'Fetch Order Details', type: 'main', index: 0 }]],
          },
          'Fetch Order Details': {
            main: [[{ node: 'Notify Ops Slack', type: 'main', index: 0 }]],
          },
        },
      });
      const triggerJson = JSON.stringify({
        deliveryId: 'deliv-roundtrip-9001',
        receivedAt: '2026-12-27T14:15:00.000Z',
        payload: { id: '9007199254740995', name: '#9001', total_price: '725.00' },
      });

      // Discover trigger & lookup node IDs once.
      const base = await evaluatePlaygroundWorkflow({
        format: 'n8n',
        source: lookupFlow,
        triggerInputJson: triggerJson,
      });
      expect(base.body.ok).toBe(true);
      if (!base.body.ok) return;
      const triggerId = (base.body.definition.trigger as { id?: string } | undefined)?.id;
      const lookupId = base.body.graph.nodes.find(n => n.type === 'http_request')?.id;
      expect(triggerId).toBeTruthy();
      expect(lookupId).toBeTruthy();

      // 1. Custom pinData (consistent trigger + lookup pin bundle, ignorePins: false) MUST appear in
      //    exported definitionJson and round-trip cleanly through the real built CLI with exit code 0
      //    and matching pinned step output.
      const parsedTrigger = JSON.parse(triggerJson) as Record<string, unknown>;
      const pinnedOutput = {
        order_id: '9007199254740995',
        tier: 'platinum',
        total_price: '725.00',
      };
      const pinnedEval = await evaluatePlaygroundWorkflow({
        format: 'n8n',
        source: lookupFlow,
        triggerInputJson: triggerJson,
        pinData: {
          [triggerId!]: parsedTrigger,
          [lookupId!]: pinnedOutput,
        },
        ignorePins: false,
      });
      expect(pinnedEval.body.ok).toBe(true);
      if (!pinnedEval.body.ok) return;
      expect(pinnedEval.body.simulatedDecisionPathVerified).toBe(true);
      expect(pinnedEval.body.localCliExecutionNote).toBeUndefined();
      const exportedPinnedDef = JSON.parse(pinnedEval.body.definitionJson) as {
        pinData?: Record<string, unknown>;
      };
      expect(exportedPinnedDef.pinData?.[lookupId!]).toEqual(pinnedOutput);

      const pinnedFlowPath = path.join(workDir, pinnedEval.body.exportFilename);
      writeFileSync(pinnedFlowPath, pinnedEval.body.definitionJson, 'utf8');

      expect(pinnedEval.body.cliCommand).toBe(
        `node packages/cli/dist/index.js test ${pinnedEval.body.exportFilename} --dry-run --strict`,
      );
      const pinnedCli = spawnSync(
        process.execPath,
        [cliDist, 'test', pinnedFlowPath, '--dry-run', '--strict'],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      expect(pinnedCli.status, pinnedCli.stderr || pinnedCli.stdout).toBe(0);
      const pinnedCliJson = JSON.parse(pinnedCli.stdout) as {
        ok: boolean;
        executedExternalWrites: number;
        liveProviderVerified: boolean;
        simulatedDecisionPathVerified: boolean;
        steps: Array<{ nodeId: string; usedPinData?: boolean; output?: unknown }>;
      };
      expect(pinnedCliJson.ok).toBe(true);
      expect(pinnedCliJson.executedExternalWrites).toBe(0);
      expect(pinnedCliJson.liveProviderVerified).toBe(false);
      expect(pinnedCliJson.simulatedDecisionPathVerified).toBe(true);
      const cliPinnedStep = pinnedCliJson.steps.find(s => s.nodeId === lookupId);
      expect(cliPinnedStep?.usedPinData).toBe(true);
      expect(cliPinnedStep?.output).toEqual(pinnedOutput);

      // 1b. Shadowed custom pinData with ignorePins: false is preserved in exported definitionJson,
      //     so the real CLI reproduces the exact same pin-shadowing failure under --strict.
      const shadowedEval = await evaluatePlaygroundWorkflow({
        format: 'n8n',
        source: lookupFlow,
        triggerInputJson: triggerJson,
        pinData: { [lookupId!]: { order_id: 'gid://shopify/Order/123456', tier: 'stale' } },
        ignorePins: false,
      });
      expect(shadowedEval.body.ok).toBe(true);
      if (!shadowedEval.body.ok) return;
      expect(shadowedEval.body.simulatedDecisionPathVerified).toBe(false);
      expect(shadowedEval.body.simulation.pinWarnings.length).toBeGreaterThan(0);
      const shadowedFlowPath = path.join(workDir, 'shadowed-pins.flow.json');
      const shadowedTriggerPath = path.join(workDir, 'shadowed-pins.trigger.json');
      writeFileSync(shadowedFlowPath, shadowedEval.body.definitionJson, 'utf8');
      writeFileSync(shadowedTriggerPath, shadowedEval.body.triggerFixtureJson!, 'utf8');
      const shadowedCli = spawnSync(
        process.execPath,
        [cliDist, 'test', shadowedFlowPath, '--dry-run', '--strict', '--trigger', shadowedTriggerPath],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      expect(shadowedCli.status).not.toBe(0);
      const shadowedCliJson = JSON.parse(shadowedCli.stdout) as {
        simulatedDecisionPathVerified: boolean;
        pinWarnings?: string[];
      };
      expect(shadowedCliJson.simulatedDecisionPathVerified).toBe(false);
      expect((shadowedCliJson.pinWarnings ?? []).length).toBeGreaterThan(0);

      // 2. Shadowed pinData with ignorePins: true exports the effective pinData + --ignore-pins CLI flag,
      //    and running the real CLI with --ignore-pins exits 0 with simulated provenance matching the playground.
      const ignoredEval = await evaluatePlaygroundWorkflow({
        format: 'n8n',
        source: lookupFlow,
        triggerInputJson: triggerJson,
        pinData: { [lookupId!]: { order_id: 'gid://shopify/Order/123456', tier: 'stale' } },
        ignorePins: true,
      });
      expect(ignoredEval.body.ok).toBe(true);
      if (!ignoredEval.body.ok) return;
      expect(ignoredEval.body.cliCommand).toContain('--ignore-pins');
      expect(ignoredEval.body.simulatedDecisionPathVerified).toBe(true);

      const ignoredFlowPath = path.join(workDir, 'ignored-pins.flow.json');
      const ignoredTriggerPath = path.join(workDir, 'ignored-pins.trigger.json');
      writeFileSync(ignoredFlowPath, ignoredEval.body.definitionJson, 'utf8');
      writeFileSync(ignoredTriggerPath, ignoredEval.body.triggerFixtureJson!, 'utf8');

      const ignoredCli = spawnSync(
        process.execPath,
        [
          cliDist,
          'test',
          ignoredFlowPath,
          '--dry-run',
          '--strict',
          '--trigger',
          ignoredTriggerPath,
          '--ignore-pins',
        ],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      expect(ignoredCli.status, ignoredCli.stderr || ignoredCli.stdout).toBe(0);
      const ignoredCliJson = JSON.parse(ignoredCli.stdout) as {
        ok: boolean;
        executedExternalWrites: number;
        simulatedDecisionPathVerified: boolean;
        pinWarnings?: string[];
        steps: Array<{ nodeId: string; usedPinData?: boolean }>;
      };
      expect(ignoredCliJson.ok).toBe(true);
      expect(ignoredCliJson.executedExternalWrites).toBe(0);
      expect(ignoredCliJson.simulatedDecisionPathVerified).toBe(true);
      expect(ignoredCliJson.pinWarnings ?? []).toEqual([]);
      expect(ignoredCliJson.steps.find(s => s.nodeId === lookupId)?.usedPinData).not.toBe(true);

      // 3. Code-node workflow (Sample 4) emits explicit localCliExecutionNote and succeeds under local CLI bounded JS evaluation.
      const codeSample = getPlaygroundSample('n8n-order-paid-code-slack-klaviyo')!;
      const codeEval = await evaluatePlaygroundWorkflow({
        format: 'auto',
        source: codeSample.source,
        triggerInputJson: codeSample.triggerInputJson,
      });
      expect(codeEval.body.ok).toBe(true);
      if (!codeEval.body.ok) return;
      expect(codeEval.body.codeExecutionDisabled).toBe(true);
      expect(codeEval.body.simulatedDecisionPathVerified).toBe(false);
      expect(codeEval.body.localCliExecutionNote).toContain('local bounded JS evaluator');

      const codeFlowPath = path.join(workDir, codeEval.body.exportFilename);
      const codeTriggerPath = path.join(workDir, 'code-sample.trigger.json');
      writeFileSync(codeFlowPath, codeEval.body.definitionJson, 'utf8');
      writeFileSync(codeTriggerPath, codeEval.body.triggerFixtureJson!, 'utf8');

      const codeCli = spawnSync(
        process.execPath,
        [cliDist, 'test', codeFlowPath, '--dry-run', '--strict', '--trigger', codeTriggerPath],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      expect(codeCli.status, codeCli.stderr || codeCli.stdout).toBe(0);
      const codeCliJson = JSON.parse(codeCli.stdout) as {
        ok: boolean;
        executedExternalWrites: number;
        simulatedDecisionPathVerified: boolean;
      };
      expect(codeCliJson.ok).toBe(true);
      expect(codeCliJson.executedExternalWrites).toBe(0);
      expect(codeCliJson.simulatedDecisionPathVerified).toBe(true);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('emits --trigger ./trigger.json whenever custom trigger differs from embedded trigger pin and reproduces the exact skipped-lookup branch through the real compiled CLI (P2-14-04 / P2-09)', async () => {
    const repoRoot = path.resolve(process.cwd(), '../..');
    const cliDist = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js');
    const workDir = mkdtempSync(path.join(tmpdir(), 'archway-pg-cli-trigger-parity-'));

    try {
      // Astra v14 counterexample: n8n high-value conditional workflow (threshold 250) with HTTP lookup on true branch and zero code nodes.
      const conditionalLookupFlow = JSON.stringify({
        name: 'High Value Conditional Lookup',
        nodes: [
          {
            id: 't1',
            name: 'Shopify Order Created',
            type: 'n8n-nodes-base.shopifyTrigger',
            typeVersion: 1,
            parameters: { topic: 'orders/create' },
          },
          {
            id: 'c1',
            name: 'Check High Value',
            type: 'n8n-nodes-base.if',
            typeVersion: 2,
            parameters: {
              conditions: {
                combinator: 'and',
                conditions: [
                  {
                    leftValue: '={{ $json.total_price }}',
                    rightValue: 250,
                    operator: { type: 'number', operation: 'gte' },
                  },
                ],
              },
            },
          },
          {
            id: 'h1',
            name: 'Fetch Order Details',
            type: 'n8n-nodes-base.httpRequest',
            typeVersion: 4,
            parameters: {
              method: 'GET',
              url: 'https://ops.store.example/orders/lookup',
            },
          },
          {
            id: 's1',
            name: 'Notify Ops Slack',
            type: 'n8n-nodes-base.slack',
            typeVersion: 2,
            parameters: {
              channelId: '#ops-orders',
              text: 'VIP order checked',
            },
          },
        ],
        connections: {
          'Shopify Order Created': {
            main: [[{ node: 'Check High Value', type: 'main', index: 0 }]],
          },
          'Check High Value': {
            main: [[{ node: 'Fetch Order Details', type: 'main', index: 0 }], []],
          },
          'Fetch Order Details': {
            main: [[{ node: 'Notify Ops Slack', type: 'main', index: 0 }]],
          },
        },
      });

      const embeddedTriggerPin = {
        deliveryId: 'deliv-embedded-340',
        receivedAt: '2026-12-27T14:15:00.000Z',
        payload: { id: '9007199254740996', name: '#3400', total_price: 340 },
      };
      const customLowValueTrigger = {
        deliveryId: 'deliv-custom-5',
        receivedAt: '2026-12-27T14:16:00.000Z',
        payload: { id: '9007199254740997', name: '#500', total_price: 5 },
      };

      const discover = await evaluatePlaygroundWorkflow({
        format: 'n8n',
        source: conditionalLookupFlow,
        triggerInputJson: JSON.stringify(customLowValueTrigger),
      });
      expect(discover.body.ok).toBe(true);
      if (!discover.body.ok) return;
      const triggerId = (discover.body.definition.trigger as { id?: string } | undefined)?.id;
      const lookupId = discover.body.graph.nodes.find(n => n.type === 'http_request')?.id;
      expect(triggerId).toBeTruthy();
      expect(lookupId).toBeTruthy();

      const pinnedLookupOutput = { order_id: '9007199254740996', tier: 'vip' };

      // 1. Custom trigger (order total 5 < 250) differs from embedded trigger pin (order total 340 >= 250).
      //    Lookup is skipped in playground -> zero pinWarnings -> cliCommand MUST STILL include --trigger ./trigger.json!
      const evalOutcome = await evaluatePlaygroundWorkflow({
        format: 'n8n',
        source: conditionalLookupFlow,
        triggerInputJson: JSON.stringify(customLowValueTrigger),
        pinData: {
          [triggerId!]: embeddedTriggerPin,
          [lookupId!]: pinnedLookupOutput,
        },
        ignorePins: false,
      });
      expect(evalOutcome.body.ok).toBe(true);
      if (!evalOutcome.body.ok) return;
      expect(evalOutcome.body.codeExecutionDisabled).toBe(false);
      expect(evalOutcome.body.simulatedDecisionPathVerified).toBe(true);
      expect(evalOutcome.body.simulation.pinWarnings).toEqual([]);
      const pgLookupStep = evalOutcome.body.simulation.steps.find(s => s.nodeId === lookupId);
      expect(pgLookupStep?.status).toBe('unreached');
      expect(pgLookupStep?.provenance).toBe('skipped');
      expect(evalOutcome.body.cliCommand).toContain('--trigger ./trigger.json');
      expect(evalOutcome.body.cliCommand).toBe(
        `node packages/cli/dist/index.js test ${evalOutcome.body.exportFilename} --trigger ./trigger.json --dry-run --strict`,
      );

      // Write exported flow + trigger to tmpdir and execute the real compiled CLI with the exact generated flags.
      const flowPath = path.join(workDir, evalOutcome.body.exportFilename);
      const triggerPath = path.join(workDir, evalOutcome.body.exportTriggerFilename!);
      writeFileSync(flowPath, evalOutcome.body.definitionJson, 'utf8');
      writeFileSync(triggerPath, evalOutcome.body.triggerFixtureJson!, 'utf8');

      const generatedArgs = evalOutcome.body.cliCommand
        .replace(/^node packages\/cli\/dist\/index\.js\s+/, '')
        .split(/\s+/);
      const cliRun = spawnSync(process.execPath, [cliDist, ...generatedArgs], {
        cwd: workDir,
        encoding: 'utf8',
      });
      expect(cliRun.status, cliRun.stderr || cliRun.stdout).toBe(0);
      const cliJson = JSON.parse(cliRun.stdout) as {
        ok: boolean;
        executedExternalWrites: number;
        liveProviderVerified: boolean;
        simulatedDecisionPathVerified: boolean;
        pinWarnings?: string[];
        steps: Array<{ nodeId: string; usedPinData?: boolean }>;
      };
      expect(cliJson.ok).toBe(true);
      expect(cliJson.executedExternalWrites).toBe(0);
      expect(cliJson.liveProviderVerified).toBe(false);
      expect(cliJson.simulatedDecisionPathVerified).toBe(true);
      expect(cliJson.pinWarnings).toBeUndefined();
      // Identical branch outcome: HTTP lookup is skipped in CLI too!
      expect(cliJson.steps.some(s => s.nodeId === lookupId)).toBe(false);

      // Control proof: omitting --trigger on the same exported flow takes the embedded 340 branch and executes lookupId!
      const withoutTriggerCli = spawnSync(
        process.execPath,
        [cliDist, 'test', evalOutcome.body.exportFilename, '--dry-run', '--strict'],
        { cwd: workDir, encoding: 'utf8' },
      );
      expect(withoutTriggerCli.status, withoutTriggerCli.stderr || withoutTriggerCli.stdout).toBe(0);
      const withoutTriggerJson = JSON.parse(withoutTriggerCli.stdout) as {
        steps: Array<{ nodeId: string; usedPinData?: boolean }>;
      };
      expect(withoutTriggerJson.steps.find(s => s.nodeId === lookupId)?.usedPinData).toBe(true);

      // 2. When submitted trigger IS deep-equal to embedded trigger pin (even with reversed key order),
      //    --trigger ./trigger.json is safely omitted and the real CLI reproduces the exact pinned lookup branch.
      const reorderedMatchingTrigger = {
        payload: { total_price: 340, name: '#3400', id: '9007199254740996' },
        receivedAt: '2026-12-27T14:15:00.000Z',
        deliveryId: 'deliv-embedded-340',
      };
      const equalTriggerOutcome = await evaluatePlaygroundWorkflow({
        format: 'n8n',
        source: conditionalLookupFlow,
        triggerInputJson: JSON.stringify(reorderedMatchingTrigger),
        pinData: {
          [triggerId!]: embeddedTriggerPin,
          [lookupId!]: pinnedLookupOutput,
        },
        ignorePins: false,
      });
      expect(equalTriggerOutcome.body.ok).toBe(true);
      if (!equalTriggerOutcome.body.ok) return;
      expect(equalTriggerOutcome.body.cliCommand).toBe(
        `node packages/cli/dist/index.js test ${equalTriggerOutcome.body.exportFilename} --dry-run --strict`,
      );
      expect(
        equalTriggerOutcome.body.simulation.steps.find(s => s.nodeId === lookupId)?.usedPinData,
      ).toBe(true);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
