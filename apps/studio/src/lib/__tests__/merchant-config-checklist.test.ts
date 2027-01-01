import { describe, expect, it } from 'vitest';
import {
  buildPreActivationSummary,
  SAMPLE_SLACK_CHANNELS,
  scanMerchantPlaceholderDefaults,
} from '../merchant-config-checklist';
import type { StudioFlow } from '../types';

function makeSlackFlow(nodes: StudioFlow['nodes']): StudioFlow {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'slack-channel-check',
    title: 'Slack channel check',
    trigger: { id: 'start', type: 'manual' },
    nodes,
    edges: nodes.length > 0 ? [{ from: 'start', port: 'out', to: nodes[0]!.id }] : [],
  };
}

describe('merchant-config-checklist Slack sample channel detection', () => {
  it('detects generic #ops-* placeholder channels outside SAMPLE_SLACK_CHANNELS', () => {
    expect(SAMPLE_SLACK_CHANNELS.has('#ops-custom-queue')).toBe(false);
    expect(SAMPLE_SLACK_CHANNELS.has('#ops-fraud-review')).toBe(false);

    const flow = makeSlackFlow([
      {
        id: 'notify_custom',
        type: 'connect_tool',
        title: 'Notify custom queue',
        tool: 'slack_post_message',
        sideEffects: 'idempotent',
        args: {
          channel: '#ops-custom-queue',
          text: 'Order needs review',
        },
      },
      {
        id: 'notify_fraud',
        type: 'connect_tool',
        title: 'Notify fraud review',
        tool: 'slack_post_message',
        sideEffects: 'idempotent',
        args: {
          channel: '#ops-fraud-review',
          fallbackTarget: '#OPS-Deliverability_2',
          text: 'Flagged order',
        },
      },
    ]);

    const detected = scanMerchantPlaceholderDefaults(flow);
    expect(detected).toEqual([
      expect.objectContaining({
        nodeId: 'notify_custom',
        fieldPath: 'args.channel',
        fieldLabel: 'Slack channel',
        currentValue: '#ops-custom-queue',
        category: 'slack_channel',
      }),
      expect.objectContaining({
        nodeId: 'notify_fraud',
        fieldPath: 'args.channel',
        fieldLabel: 'Slack channel',
        currentValue: '#ops-fraud-review',
        category: 'slack_channel',
      }),
      expect.objectContaining({
        nodeId: 'notify_fraud',
        fieldPath: 'args.fallbackTarget',
        currentValue: '#OPS-Deliverability_2',
        category: 'slack_channel',
      }),
    ]);

    const summary = buildPreActivationSummary(flow, null);
    expect(summary.placeholderDefaults.map(item => item.currentValue)).toEqual([
      '#ops-custom-queue',
      '#ops-fraud-review',
      '#OPS-Deliverability_2',
    ]);
  });

  it('detects unprefixed ops-* values only on channel-like keys and preserves explicit SAMPLE_SLACK_CHANNELS', () => {
    const flow = makeSlackFlow([
      {
        id: 'notify_channels',
        type: 'connect_tool',
        title: 'Notify ops channels',
        tool: 'slack_post_message',
        sideEffects: 'idempotent',
        args: {
          channel: 'ops-custom-queue',
          slack_channel: 'ops-fraud-review',
          channelName: 'alerts',
          fallbackChannel: '#ops',
          backupTarget: '#alerts',
          text: 'ops-custom-queue',
          note: 'ops-fraud-review',
        },
      },
    ]);

    expect(scanMerchantPlaceholderDefaults(flow).map(item => ({
      fieldPath: item.fieldPath,
      currentValue: item.currentValue,
      category: item.category,
    }))).toEqual([
      { fieldPath: 'args.channel', currentValue: 'ops-custom-queue', category: 'slack_channel' },
      { fieldPath: 'args.slack_channel', currentValue: 'ops-fraud-review', category: 'slack_channel' },
      { fieldPath: 'args.channelName', currentValue: 'alerts', category: 'slack_channel' },
      { fieldPath: 'args.fallbackChannel', currentValue: '#ops', category: 'slack_channel' },
      { fieldPath: 'args.backupTarget', currentValue: '#alerts', category: 'slack_channel' },
    ]);
  });

  it('does not flag real merchant channels or malformed #ops- strings', () => {
    const flow = makeSlackFlow([
      {
        id: 'notify_real',
        type: 'connect_tool',
        title: 'Notify real channels',
        tool: 'slack_post_message',
        sideEffects: 'idempotent',
        args: {
          channel: '#merchant-orders',
          vipChannel: '#vip-concierge',
          fulfillmentChannel: '#fulfillment-team',
          alertChannel: '#merchant-alerts',
          prodChannel: '#shopify-prod',
          plainChannel: 'merchant-orders',
          vipPlainChannel: 'vip-concierge',
          trailingDash: '#ops-',
          doubleDash: '#ops--invalid',
          spaced: '#ops-custom queue',
          operationsChannel: '#operations-team',
        },
      },
    ]);

    expect(scanMerchantPlaceholderDefaults(flow)).toEqual([]);
  });
});
