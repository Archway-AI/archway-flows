import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { POST } from '../../app/api/playground/evaluate/route';
import { config as proxyConfig } from '../../proxy';
import {
  detectPlaygroundFormat,
  evaluatePlaygroundWorkflow,
  MAX_PLAYGROUND_PAYLOAD_BYTES,
} from '../playground-engine';
import { getPlaygroundSample, PLAYGROUND_SAMPLES } from '../playground-samples';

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
    expect(outcome.body.simulatedDecisionPathVerified).toBe(true);
    expect(outcome.body.validation.ok).toBe(true);
    expect(outcome.body.assessment.status).toBe('ready');
    expect(outcome.body.assessment.label).toBe('Migration complete');
    expect(outcome.body.assessment.activationBlocked).toBe(false);
    expect(outcome.body.assessment.blockerCount).toBe(0);

    // Verify lossless 64-bit order ID preservation (> Number.MAX_SAFE_INTEGER = 9007199254740991)
    const serializedSteps = JSON.stringify(outcome.body.simulation.steps);
    expect(serializedSteps).toContain('9007199254740993');
    expect(serializedSteps).not.toContain('9007199254740992');

    // Verify suppressed external writes and skipped non-matching branch
    expect(outcome.body.simulation.provenanceCounts.executed).toBeGreaterThanOrEqual(1);
    expect(outcome.body.simulation.provenanceCounts.suppressed).toBeGreaterThanOrEqual(2);
    expect(outcome.body.simulation.provenanceCounts.skipped).toBeGreaterThanOrEqual(1);

    // Pre-activation checklist catches sample placeholder Slack channel #ops-vip
    expect(
      outcome.body.checklist.placeholderDefaults.some(item => item.currentValue === '#ops-vip'),
    ).toBe(true);
    expect(outcome.body.checklist.requiredAccounts).toEqual(
      expect.arrayContaining(['Shopify', 'Slack']),
    );
    expect(outcome.body.cliCommand).toBe(
      `node packages/cli/dist/index.js test ${outcome.body.exportFilename} --dry-run --strict`,
    );
  });

  it('Sample 2 (Shopify High-Value Hold + 60m Wait): automatically inserts post-wait refresh_entity and flags unpinned downstream branch honestly', async () => {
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

    const refreshNode = outcome.body.graph.nodes.find(node => node.autoInsertedRefresh);
    expect(refreshNode).toBeDefined();
    expect(refreshNode?.role).toBe('refresh');
    expect(refreshNode?.tool).toBe('shopify_get_order');

    // Downstream condition depends on simulated post-wait refresh_entity -> inconclusive unless pinned
    expect(outcome.body.simulation.inconclusiveSteps.length).toBeGreaterThanOrEqual(1);
    expect(outcome.body.simulatedDecisionPathVerified).toBe(false);
  });

  it('Sample 3 (Shopify Payment Capture Approval Guard): surfaces durable manualReviewRequired blocker and blocks activation', async () => {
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

  it('Sample 4 (n8n Order Paid -> Code -> Slack + Klaviyo): compiles explicit data context, executes JS in bounded sandbox, suppresses writes', async () => {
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
    expect(outcome.body.simulatedDecisionPathVerified).toBe(true);
    expect(outcome.body.validation.ok).toBe(true);

    // Explicit steps.<id>.output references compiled (no implicit items[] fan-out)
    expect(outcome.body.definitionJson).toContain('steps.');
    expect(outcome.body.definitionJson).not.toContain('items[]');

    const codeStep = outcome.body.simulation.steps.find(step => step.type === 'code');
    expect(codeStep).toBeDefined();
    expect(codeStep?.status).toBe('succeeded');
    expect(codeStep?.provenance).toBe('executed');
    expect(codeStep?.output).toMatchObject({
      orderId: '9007199254741888',
      orderName: '#8812',
      customerEmail: 'vip.buyer@store.example',
      totalUsd: 640,
      tier: 'platinum',
      dedupeKey: 'order-paid:9007199254741888',
    });

    // Slack + Klaviyo writes are suppressed (0 external writes)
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

    expect(outcome.body.simulatedDecisionPathVerified).toBe(true);
    expect(outcome.body.executedExternalWrites).toBe(0);
    expect(outcome.body.liveProviderVerified).toBe(false);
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

    // Now test shadowing pinData on Sample 2's auto-inserted post-wait refresh_entity step.
    const holdSample = getPlaygroundSample('shopify-high-value-hold-wait')!;
    const baseHold = await evaluatePlaygroundWorkflow({
      format: 'shopify_flow',
      source: holdSample.source,
      triggerInputJson: holdSample.triggerInputJson,
    });
    expect(baseHold.body.ok).toBe(true);
    if (!baseHold.body.ok) return;
    const refreshId = baseHold.body.assessment.autoInsertedRefreshIds[0]!;
    expect(refreshId).toBeTruthy();

    // Pin a mismatched order_id on the refresh step -> pinWarnings emitted when ignorePins: false.
    const shadowed = await evaluatePlaygroundWorkflow({
      format: 'shopify_flow',
      source: holdSample.source,
      triggerInputJson: holdSample.triggerInputJson,
      pinData: {
        [refreshId]: {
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
      shadowed.body.simulation.steps.find(s => s.nodeId === refreshId)?.provenance,
    ).toBe('pinned');

    // Re-running with ignorePins: true strips the shadowing pin so pinWarnings clears!
    const ignored = await evaluatePlaygroundWorkflow({
      format: 'shopify_flow',
      source: holdSample.source,
      triggerInputJson: holdSample.triggerInputJson,
      pinData: {
        [refreshId]: {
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
      ignored.body.simulation.steps.find(s => s.nodeId === refreshId)?.provenance,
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
    expect(json.simulatedDecisionPathVerified).toBe(true);
  });

  it('fails closed with HTTP 413 on oversize request body and HTTP 400 on malformed/empty body', async () => {
    const hugeReq = new NextRequest('http://127.0.0.1:4102/api/playground/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        format: 'auto',
        source: 'x'.repeat(MAX_PLAYGROUND_PAYLOAD_BYTES + 20_000),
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
});
