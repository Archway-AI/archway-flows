import type { FlowValidationFinding } from '@archwayai/flows-config';
import type { PreActivationSummary } from './merchant-config-checklist';

export const MAX_PLAYGROUND_DECODED_SOURCE_BYTES = 512 * 1024;
export const MAX_PLAYGROUND_TRIGGER_BYTES = 128 * 1024;
export const MAX_PLAYGROUND_HTTP_BODY_BYTES =
  Math.ceil((MAX_PLAYGROUND_DECODED_SOURCE_BYTES * 4) / 3) +
  MAX_PLAYGROUND_TRIGGER_BYTES * 2 +
  32 * 1024;
/** Backward-compatible alias for the 512 KiB decoded workflow source limit. */
export const MAX_PLAYGROUND_PAYLOAD_BYTES = MAX_PLAYGROUND_DECODED_SOURCE_BYTES;

export type PlaygroundFormat = 'auto' | 'shopify_flow' | 'n8n';
export type PlaygroundDetectedFormat = 'shopify_flow' | 'n8n';

export type PlaygroundNodeRole =
  | 'trigger'
  | 'refresh'
  | 'check'
  | 'wait'
  | 'approval'
  | 'action'
  | 'code'
  | 'done';

export type PlaygroundProvenanceKind =
  | 'executed'
  | 'simulated'
  | 'pinned'
  | 'suppressed'
  | 'skipped';

export type PlaygroundAssessmentStatus = 'ready' | 'needs_review' | 'blocked';

export interface PlaygroundSecretFinding {
  readonly path: string;
  readonly message: string;
}

export interface PlaygroundBlockerItem {
  readonly scope: 'trigger' | 'node';
  readonly nodeId: string;
  readonly kind: 'placeholder' | 'manual_review';
  readonly reasons: readonly string[];
}

export interface PlaygroundWasmValidationIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface PlaygroundValidationSummary {
  readonly ok: boolean;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly findings: readonly FlowValidationFinding[];
  readonly wasm: {
    readonly available: boolean;
    readonly valid: boolean | null;
    readonly errorCount: number;
    readonly warningCount: number;
    readonly errors: readonly PlaygroundWasmValidationIssue[];
    readonly warnings: readonly PlaygroundWasmValidationIssue[];
  };
}

export interface PlaygroundGraphOutgoingEdge {
  readonly to: string;
  readonly port: string;
  readonly label: string;
}

export interface PlaygroundGraphNode {
  readonly id: string;
  readonly title: string;
  readonly type: string;
  readonly role: PlaygroundNodeRole;
  readonly tool?: string;
  readonly appLabel?: string;
  readonly subtitle?: string;
  readonly sideEffects?: string;
  readonly autoInsertedRefresh: boolean;
  readonly blockerKind?: 'placeholder' | 'manual_review';
  readonly blockerReasons?: readonly string[];
  readonly outgoingEdges: readonly PlaygroundGraphOutgoingEdge[];
}

export interface PlaygroundGraphEdge {
  readonly from: string;
  readonly to: string;
  readonly port: string;
  readonly label: string;
}

export interface PlaygroundGraph {
  readonly nodes: readonly PlaygroundGraphNode[];
  readonly edges: readonly PlaygroundGraphEdge[];
}

export interface PlaygroundTraceStep {
  readonly nodeId: string;
  readonly title: string;
  readonly type: string;
  readonly role: PlaygroundNodeRole;
  readonly status: 'succeeded' | 'failed' | 'unreached';
  readonly provenance: PlaygroundProvenanceKind;
  readonly usedPinData: boolean;
  readonly inconclusive: boolean;
  readonly skippedWrite: boolean;
  readonly paused: boolean;
  readonly output?: unknown;
  readonly error?: string;
}

export interface PlaygroundSimulationSummary {
  readonly ok: boolean;
  readonly finalStatus: 'succeeded' | 'failed';
  readonly executedExternalWrites: 0;
  readonly simulatedDecisionPathVerified: boolean;
  readonly liveProviderVerified: false;
  readonly codeExecutionDisabled: boolean;
  readonly codeExecutionWarning?: string;
  readonly inconclusiveSteps: readonly string[];
  readonly pinWarnings: readonly string[];
  readonly provenanceCounts: Readonly<Record<PlaygroundProvenanceKind, number>>;
  readonly steps: readonly PlaygroundTraceStep[];
  readonly error?: string;
}

export interface PlaygroundMigrationWarning {
  readonly code: string;
  readonly message: string;
  readonly nodeId?: string;
}

export interface PlaygroundMigrationAssessment {
  readonly status: PlaygroundAssessmentStatus;
  readonly label: 'Migration complete' | 'Needs review' | 'Activation blocked';
  readonly sourceStepCount: number;
  readonly totalSteps: number;
  readonly translatedSteps: number;
  readonly manualReviewSteps: number;
  readonly unsupportedSteps: number;
  readonly generatedHelperSteps: number;
  readonly generatedHelperStepIds: readonly string[];
  readonly autoInsertedRefreshCount: number;
  readonly autoInsertedRefreshIds: readonly string[];
  readonly unresolvedPlaceholderCount: number;
  readonly manualReviewCount: number;
  readonly blockerCount: number;
  readonly activationBlocked: boolean;
  readonly blockers: readonly PlaygroundBlockerItem[];
  readonly warnings: readonly PlaygroundMigrationWarning[];
  readonly strippedCredentials: number;
  readonly translatedExpressions: number;
}

export interface PlaygroundEvaluationSuccess {
  readonly ok: true;
  readonly detectedFormat: PlaygroundDetectedFormat;
  readonly sourceName: string;
  readonly slug: string;
  readonly executedExternalWrites: 0;
  readonly simulatedDecisionPathVerified: boolean;
  readonly liveProviderVerified: false;
  readonly codeExecutionDisabled: boolean;
  readonly assessment: PlaygroundMigrationAssessment;
  readonly validation: PlaygroundValidationSummary;
  readonly secretFindings: readonly [];
  readonly graph: PlaygroundGraph;
  readonly simulation: PlaygroundSimulationSummary;
  readonly checklist: PreActivationSummary;
  readonly definition: Record<string, unknown>;
  readonly definitionJson: string;
  readonly exportFilename: string;
  readonly exportTriggerFilename?: string;
  readonly triggerFixtureJson?: string;
  readonly cliCommand: string;
  readonly localCliExecutionNote?: string;
}

export interface PlaygroundEvaluationError {
  readonly ok: false;
  readonly errorCode:
    | 'PAYLOAD_TOO_LARGE'
    | 'EMPTY_SOURCE'
    | 'INVALID_FORMAT'
    | 'INVALID_REQUEST'
    | 'INVALID_TRIGGER_JSON'
    | 'RAW_SECRET_DETECTED'
    | 'IMPORT_FAILED'
    | 'SERVICE_BUSY'
    | 'RATE_LIMITED'
    | 'REQUEST_TIMEOUT'
    | 'EVALUATION_TIMEOUT'
    | 'EVALUATION_FAILED';
  readonly error: string;
  readonly detectedFormat?: PlaygroundDetectedFormat;
  readonly executedExternalWrites: 0;
  readonly liveProviderVerified: false;
  readonly secretFindings: readonly PlaygroundSecretFinding[];
}

export type PlaygroundEvaluationResponse =
  | PlaygroundEvaluationSuccess
  | PlaygroundEvaluationError;

export interface PlaygroundSample {
  readonly id: string;
  readonly title: string;
  readonly shortLabel: string;
  readonly format: PlaygroundDetectedFormat;
  readonly badge: string;
  readonly summary: string;
  readonly highlight: string;
  readonly filename: string;
  readonly source: string;
  readonly triggerInputJson: string;
}

const SAMPLE_VIP_ORDER_TAG_SOURCE = `4f9e8c7b6a5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c9b
{
  "__metadata": {
    "version": 0.1,
    "name": "VIP Order Tagging & Slack Alert"
  },
  "root": {
    "steps": [
      {
        "step_id": "11111111-1111-4111-8111-111111111101",
        "task_id": "shopify::admin::order_created",
        "task_type": "TRIGGER",
        "task_version": "0.1",
        "name": "Order created",
        "config_field_values": []
      },
      {
        "step_id": "11111111-1111-4111-8111-111111111102",
        "task_id": "shopify::flow::condition",
        "task_type": "CONDITION",
        "task_version": "0.1",
        "name": "High value VIP order",
        "config_field_values": [
          {
            "config_field_id": "condition",
            "value": "{\\"operator\\":\\"AND\\",\\"conditions\\":[{\\"field\\":\\"order.totalPriceSet.shopMoney.amount\\",\\"operator\\":\\"GREATER_THAN\\",\\"value\\":\\"250\\"},{\\"field\\":\\"customer.tags\\",\\"operator\\":\\"INCLUDES\\",\\"value\\":\\"VIP\\"}]}"
          }
        ]
      },
      {
        "step_id": "11111111-1111-4111-8111-111111111103",
        "task_id": "shopify::admin::add_order_tags",
        "task_type": "ACTION",
        "task_version": "0.1",
        "name": "Add VIP order tags",
        "config_field_values": [
          {
            "config_field_id": "tags",
            "value": "[\\"VIP-Order\\", \\"Priority\\"]"
          }
        ]
      },
      {
        "step_id": "11111111-1111-4111-8111-111111111104",
        "task_id": "slack::send_slack_message",
        "task_type": "ACTION",
        "task_version": "0.1",
        "name": "Notify VIP channel",
        "config_field_values": [
          {
            "config_field_id": "channel",
            "value": "#ops-vip"
          },
          {
            "config_field_id": "message",
            "value": "{% if order.note != blank %}VIP {{ order.name }} ({{ order.totalPriceSet.shopMoney.amount | money }}) - Note: {{ order.note }}{% else %}VIP {{ order.name }} ({{ order.totalPriceSet.shopMoney.amount | money }}){% endif %}"
          }
        ]
      },
      {
        "step_id": "11111111-1111-4111-8111-111111111105",
        "task_id": "shopify::admin::update_order_note",
        "task_type": "ACTION",
        "task_version": "0.1",
        "name": "Mark standard order",
        "config_field_values": [
          {
            "config_field_id": "note",
            "value": "Standard order {{ order.name }}"
          }
        ]
      }
    ],
    "links": [
      {
        "from_step_id": "11111111-1111-4111-8111-111111111101",
        "from_port_id": "output",
        "to_step_id": "11111111-1111-4111-8111-111111111102",
        "to_port_id": "input"
      },
      {
        "from_step_id": "11111111-1111-4111-8111-111111111102",
        "from_port_id": "then",
        "to_step_id": "11111111-1111-4111-8111-111111111103",
        "to_port_id": "input"
      },
      {
        "from_step_id": "11111111-1111-4111-8111-111111111103",
        "from_port_id": "output",
        "to_step_id": "11111111-1111-4111-8111-111111111104",
        "to_port_id": "input"
      },
      {
        "from_step_id": "11111111-1111-4111-8111-111111111102",
        "from_port_id": "otherwise",
        "to_step_id": "11111111-1111-4111-8111-111111111105",
        "to_port_id": "input"
      }
    ]
  }
}`;

const SAMPLE_VIP_ORDER_TAG_TRIGGER = `{
  "deliveryId": "deliv-vip-5001",
  "receivedAt": "2026-12-27T14:00:00.000Z",
  "payload": {
    "id": 9007199254740993,
    "name": "#5001",
    "total_price": "349.50",
    "currency": "USD",
    "note": "Expedite gift wrap",
    "customer": {
      "id": 9007199254741201,
      "email": "vip.member@store.example",
      "tags": "VIP, returning"
    }
  }
}`;

const SAMPLE_HIGH_VALUE_HOLD_WAIT_SOURCE = `7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b
{
  "__metadata": {
    "version": 0.1,
    "name": "High-Value Order Hold + 60m Wait"
  },
  "root": {
    "steps": [
      {
        "step_id": "22222222-2222-4222-8222-222222222201",
        "task_id": "shopify::admin::order_created",
        "task_type": "TRIGGER",
        "task_version": "0.1",
        "name": "Order created",
        "config_field_values": []
      },
      {
        "step_id": "22222222-2222-4222-8222-222222222202",
        "task_id": "shopify::flow::condition",
        "task_type": "CONDITION",
        "task_version": "0.1",
        "name": "Order total at least 500",
        "config_field_values": [
          {
            "config_field_id": "condition",
            "value": "{\\"lhs\\":{\\"type\\":\\"variable\\",\\"value\\":\\"order.totalPriceSet.shopMoney.amount\\"},\\"operator\\":\\"GREATER_THAN_OR_EQUAL_TO\\",\\"rhs\\":{\\"type\\":\\"literal\\",\\"value\\":\\"500\\"}}"
          }
        ]
      },
      {
        "step_id": "22222222-2222-4222-8222-222222222203",
        "task_id": "shopify::flow::wait",
        "task_type": "ACTION",
        "task_version": "0.1",
        "name": "Wait 60 minutes",
        "config_field_values": [
          {
            "config_field_id": "duration",
            "value": "60"
          },
          {
            "config_field_id": "unit",
            "value": "MINUTES"
          }
        ]
      },
      {
        "step_id": "22222222-2222-4222-8222-222222222204",
        "task_id": "shopify::flow::condition",
        "task_type": "CONDITION",
        "task_version": "0.1",
        "name": "Still unfulfilled after wait",
        "config_field_values": [
          {
            "config_field_id": "condition",
            "value": "{\\"lhs\\":{\\"type\\":\\"variable\\",\\"value\\":\\"order.displayFulfillmentStatus\\"},\\"operator\\":\\"EQUAL_TO\\",\\"rhs\\":{\\"type\\":\\"literal\\",\\"value\\":\\"UNFULFILLED\\"}}"
          }
        ]
      },
      {
        "step_id": "22222222-2222-4222-8222-222222222205",
        "task_id": "shopify::admin::hold_fulfillment_order",
        "task_type": "ACTION",
        "task_version": "0.1",
        "name": "Hold fulfillment order",
        "config_field_values": [
          {
            "config_field_id": "fulfillmentOrderId",
            "value": "gid://shopify/FulfillmentOrder/9007199254745501"
          },
          {
            "config_field_id": "reason",
            "value": "HIGH_RISK_OF_FRAUD"
          },
          {
            "config_field_id": "reasonNotes",
            "value": "Hold {{ order.name }} ({{ order.totalPriceSet.shopMoney.amount | money }}) after 60m check"
          }
        ]
      },
      {
        "step_id": "22222222-2222-4222-8222-222222222206",
        "task_id": "slack::send_slack_message",
        "task_type": "ACTION",
        "task_version": "0.1",
        "name": "Alert fulfillment team",
        "config_field_values": [
          {
            "config_field_id": "channel",
            "value": "#ops-fulfillment"
          },
          {
            "config_field_id": "message",
            "value": "Held high-value order {{ order.name }} ({{ order.totalPriceSet.shopMoney.amount | money }}) after 60m refresh."
          }
        ]
      }
    ],
    "links": [
      {
        "from_step_id": "22222222-2222-4222-8222-222222222201",
        "from_port_id": "output",
        "to_step_id": "22222222-2222-4222-8222-222222222202",
        "to_port_id": "input"
      },
      {
        "from_step_id": "22222222-2222-4222-8222-222222222202",
        "from_port_id": "then",
        "to_step_id": "22222222-2222-4222-8222-222222222203",
        "to_port_id": "input"
      },
      {
        "from_step_id": "22222222-2222-4222-8222-222222222203",
        "from_port_id": "output",
        "to_step_id": "22222222-2222-4222-8222-222222222204",
        "to_port_id": "input"
      },
      {
        "from_step_id": "22222222-2222-4222-8222-222222222204",
        "from_port_id": "then",
        "to_step_id": "22222222-2222-4222-8222-222222222205",
        "to_port_id": "input"
      },
      {
        "from_step_id": "22222222-2222-4222-8222-222222222205",
        "from_port_id": "output",
        "to_step_id": "22222222-2222-4222-8222-222222222206",
        "to_port_id": "input"
      }
    ]
  }
}`;

const SAMPLE_HIGH_VALUE_HOLD_WAIT_TRIGGER = `{
  "deliveryId": "deliv-hold-7001",
  "receivedAt": "2026-12-27T14:15:00.000Z",
  "payload": {
    "id": 9007199254740995,
    "name": "#7001",
    "total_price": "725.00",
    "currency": "USD",
    "fulfillment_status": null,
    "tags": "high-value"
  }
}`;

const SAMPLE_CAPTURE_GUARD_SOURCE = `8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b
{
  "__metadata": {
    "version": 0.1,
    "name": "Payment Capture Approval Guard"
  },
  "root": {
    "steps": [
      {
        "step_id": "33333333-3333-4333-8333-333333333301",
        "task_id": "shopify::admin::order_created",
        "task_type": "TRIGGER",
        "task_version": "0.1",
        "name": "Order created",
        "config_field_values": []
      },
      {
        "step_id": "33333333-3333-4333-8333-333333333302",
        "task_id": "shopify::flow::condition",
        "task_type": "CONDITION",
        "task_version": "0.1",
        "name": "Authorized high-value order",
        "config_field_values": [
          {
            "config_field_id": "condition",
            "value": "{\\"operator\\":\\"AND\\",\\"conditions\\":[{\\"field\\":\\"order.displayFinancialStatus\\",\\"operator\\":\\"EQUAL_TO\\",\\"value\\":\\"AUTHORIZED\\"},{\\"field\\":\\"order.totalPriceSet.shopMoney.amount\\",\\"operator\\":\\"GREATER_THAN_OR_EQUAL_TO\\",\\"value\\":\\"300\\"}]}"
          }
        ]
      },
      {
        "step_id": "33333333-3333-4333-8333-333333333303",
        "task_id": "shopify::admin::capture_payment",
        "task_type": "ACTION",
        "task_version": "0.1",
        "name": "Capture order payment",
        "config_field_values": [
          {
            "config_field_id": "amount",
            "value": "{{ order.totalPriceSet.shopMoney.amount }}"
          },
          {
            "config_field_id": "currency",
            "value": "{{ order.currencyCode }}"
          }
        ]
      },
      {
        "step_id": "33333333-3333-4333-8333-333333333304",
        "task_id": "slack::send_slack_message",
        "task_type": "ACTION",
        "task_version": "0.1",
        "name": "Notify billing ops",
        "config_field_values": [
          {
            "config_field_id": "channel",
            "value": "#ops-billing"
          },
          {
            "config_field_id": "message",
            "value": "Captured {{ order.name }} ({{ order.totalPriceSet.shopMoney.amount | money }})"
          }
        ]
      }
    ],
    "links": [
      {
        "from_step_id": "33333333-3333-4333-8333-333333333301",
        "from_port_id": "output",
        "to_step_id": "33333333-3333-4333-8333-333333333302",
        "to_port_id": "input"
      },
      {
        "from_step_id": "33333333-3333-4333-8333-333333333302",
        "from_port_id": "then",
        "to_step_id": "33333333-3333-4333-8333-333333333303",
        "to_port_id": "input"
      },
      {
        "from_step_id": "33333333-3333-4333-8333-333333333303",
        "from_port_id": "output",
        "to_step_id": "33333333-3333-4333-8333-333333333304",
        "to_port_id": "input"
      }
    ]
  }
}`;

const SAMPLE_CAPTURE_GUARD_TRIGGER = `{
  "deliveryId": "deliv-capture-9004",
  "receivedAt": "2026-12-27T14:30:00.000Z",
  "payload": {
    "id": 9007199254740999,
    "name": "#9004",
    "financial_status": "authorized",
    "total_price": "420.00",
    "currency": "USD"
  }
}`;

const SAMPLE_N8N_ORDER_PAID_SOURCE = JSON.stringify(
  {
    name: 'Order Paid -> Code Transform -> Slack + Klaviyo',
    nodes: [
      {
        id: 'n1',
        name: 'Shopify Order Paid',
        type: 'n8n-nodes-base.shopifyTrigger',
        typeVersion: 1,
        position: [120, 240],
        parameters: {
          topic: 'orders/paid',
        },
      },
      {
        id: 'n2',
        name: 'Score Order Tier',
        type: 'n8n-nodes-base.code',
        typeVersion: 2,
        position: [360, 240],
        parameters: {
          mode: 'runOnceForAllItems',
          jsCode: [
            'const order = ($json && $json.payload) ? $json.payload : ($json || {});',
            'const totalUsd = Number(order.total_price || 0);',
            'const tier = totalUsd >= 500 ? "platinum" : totalUsd >= 200 ? "gold" : "standard";',
            'const orderId = String(order.id || "");',
            'const orderName = String(order.name || "#unknown");',
            'const customerEmail = String(order.email || "buyer@store.example");',
            'return {',
            '  orderId,',
            '  orderName,',
            '  customerEmail,',
            '  totalUsd,',
            '  tier,',
            '  dedupeKey: "order-paid:" + orderId,',
            '  summary: "Paid " + orderName + " (" + tier.toUpperCase() + ") — $" + totalUsd.toFixed(2)',
            '};',
          ].join('\n'),
        },
      },
      {
        id: 'n3',
        name: 'Notify Ops Slack',
        type: 'n8n-nodes-base.slack',
        typeVersion: 2,
        position: [640, 140],
        parameters: {
          resource: 'message',
          operation: 'post',
          channelId: '#ops-orders',
          text: '={{ $json.summary }}',
        },
      },
      {
        id: 'n4',
        name: 'Track Klaviyo Event',
        type: 'n8n-nodes-base.klaviyo',
        typeVersion: 1,
        position: [640, 340],
        parameters: {
          resource: 'event',
          operation: 'create',
          profileId: '={{ $json.customerEmail }}',
          metricName: 'High Value Order Paid',
          eventId: '={{ $json.dedupeKey }}',
        },
      },
    ],
    connections: {
      'Shopify Order Paid': {
        main: [[{ node: 'Score Order Tier', type: 'main', index: 0 }]],
      },
      'Score Order Tier': {
        main: [
          [
            { node: 'Notify Ops Slack', type: 'main', index: 0 },
            { node: 'Track Klaviyo Event', type: 'main', index: 0 },
          ],
        ],
      },
    },
  },
  null,
  2,
);

const SAMPLE_N8N_ORDER_PAID_TRIGGER = `{
  "deliveryId": "deliv-n8n-8812",
  "receivedAt": "2026-12-27T15:00:00.000Z",
  "payload": {
    "id": 9007199254741888,
    "name": "#8812",
    "total_price": "640.00",
    "currency": "USD",
    "email": "vip.buyer@store.example"
  }
}`;

export const PLAYGROUND_SAMPLES: readonly PlaygroundSample[] = [
  {
    id: 'shopify-vip-order-tag',
    title: 'Shopify Flow — VIP Order Tagging (.flow)',
    shortLabel: 'VIP Order Tagging',
    format: 'shopify_flow',
    badge: 'Shopify .flow',
    summary:
      'Checksum-prefixed Shopify .flow export with lossless 64-bit order IDs, Liquid compilation, and strict zero-write dry run.',
    highlight: 'Lossless 64-bit ID + clean dry run',
    filename: 'vip-order-tagging.flow',
    source: SAMPLE_VIP_ORDER_TAG_SOURCE,
    triggerInputJson: SAMPLE_VIP_ORDER_TAG_TRIGGER,
  },
  {
    id: 'shopify-high-value-hold-wait',
    title: 'Shopify Flow — High-Value Order Hold + 60m Wait (.flow)',
    shortLabel: 'High-Value Hold + 60m Wait',
    format: 'shopify_flow',
    badge: 'Shopify .flow',
    summary:
      'Waits 60 minutes then checks fulfillment status. Archway automatically inserts a post-wait refresh_entity step so conditions never read stale webhook data.',
    highlight: 'Auto-inserted post-wait refresh_entity',
    filename: 'high-value-order-hold-wait.flow',
    source: SAMPLE_HIGH_VALUE_HOLD_WAIT_SOURCE,
    triggerInputJson: SAMPLE_HIGH_VALUE_HOLD_WAIT_TRIGGER,
  },
  {
    id: 'shopify-capture-approval-guard',
    title: 'Shopify Flow — Payment Capture Approval Guard (.flow)',
    shortLabel: 'Payment Capture Guard',
    format: 'shopify_flow',
    badge: 'Shopify .flow',
    summary:
      'Flags shop-money payment capture with a durable manualReviewRequired blocker so multi-currency presentment risk is reviewed before activation.',
    highlight: 'Durable manualReviewRequired blocker',
    filename: 'payment-capture-guard.flow',
    source: SAMPLE_CAPTURE_GUARD_SOURCE,
    triggerInputJson: SAMPLE_CAPTURE_GUARD_TRIGGER,
  },
  {
    id: 'n8n-order-paid-code-slack-klaviyo',
    title: 'n8n — Order Paid -> Code Transform -> Slack + Klaviyo (.json)',
    shortLabel: 'n8n Order Paid + Code',
    format: 'n8n',
    badge: 'n8n .json',
    summary:
      'Compiles n8n expressions to explicit steps.<id>.output references, suppresses Slack + Klaviyo writes, and skips custom JS execution in public mode (run locally with CLI --dry-run --strict to execute code nodes).',
    highlight: 'Explicit context + CLI JS dry-run',
    filename: 'n8n-order-paid-slack-klaviyo.json',
    source: SAMPLE_N8N_ORDER_PAID_SOURCE,
    triggerInputJson: SAMPLE_N8N_ORDER_PAID_TRIGGER,
  },
];

export function getPlaygroundSample(id: string): PlaygroundSample | undefined {
  return PLAYGROUND_SAMPLES.find(sample => sample.id === id);
}
