import { TOP25_CONNECTOR_PACK } from '@archwayai/flows-extensions';
import { createAirtableHandlers } from './connectors/airtable.js';
import { createAttentiveHandlers } from './connectors/attentive.js';
import { createGitHubHandlers } from './connectors/github.js';
import { createGoogleSheetsHandlers } from './connectors/google-sheets.js';
import { createGorgiasHandlers } from './connectors/gorgias.js';
import { createHttpWebhookHandlers } from './connectors/http-webhook.js';
import { createHubSpotHandlers } from './connectors/hubspot.js';
import { createIntercomHandlers } from './connectors/intercom.js';
import { createJiraHandlers } from './connectors/jira.js';
import { createKlaviyoHandlers } from './connectors/klaviyo.js';
import { createLinearHandlers } from './connectors/linear.js';
import { createLoopReturnsHandlers } from './connectors/loop-returns.js';
import { createNotionHandlers } from './connectors/notion.js';
import { registerOpenApiPackTools } from './connectors/openapi-runtime.js';
import { createPostgresHandlers } from './connectors/postgres.js';
import { createPostmarkHandlers } from './connectors/postmark.js';
import { createRechargeHandlers } from './connectors/recharge.js';
import { createResendHandlers } from './connectors/resend.js';
import { createSalesforceHandlers } from './connectors/salesforce.js';
import { createSegmentHandlers } from './connectors/segment.js';
import { createShipStationHandlers } from './connectors/shipstation.js';
import { createShopifyHandlers, type ToolHandler } from './connectors/shopify.js';
import { createSlackHandlers } from './connectors/slack.js';
import { createStripeHandlers } from './connectors/stripe.js';
import { createTwilioHandlers } from './connectors/twilio.js';
import { createZendeskHandlers } from './connectors/zendesk.js';
import { executeDemoToolFixture } from './demo-fixtures.js';
import {
  CommerceMcpError,
  type CommerceMcpConfig,
  type CommerceMcpMode,
  type ProviderName,
  type RegisteredTool,
} from './types.js';

export const BUILTIN_COMMERCE_PROVIDERS: readonly Exclude<ProviderName, 'openapi'>[] = [
  'shopify',
  'slack',
  'stripe',
  'klaviyo',
  'gorgias',
  'zendesk',
  'resend',
  'postmark',
  'linear',
  'github',
  'hubspot',
  'google_sheets',
  'postgres',
  'airtable',
  'twilio',
  'intercom',
  'notion',
  'jira',
  'salesforce',
  'shipstation',
  'recharge',
  'loop_returns',
  'attentive',
  'segment',
  'http_webhook',
];

const BUILTIN_SET = new Set<string>(BUILTIN_COMMERCE_PROVIDERS);

export interface CommerceToolRegistry {
  readonly mode: CommerceMcpMode;
  readonly tools: ReadonlyMap<string, RegisteredTool>;
  readonly configuredProviders: readonly ProviderName[];
  readonly unconfiguredProviders: readonly Exclude<ProviderName, 'openapi'>[];
  readonly availableToolCount: number;
  readonly catalogToolCount: number;
  listSorted(): readonly RegisteredTool[];
}

export function buildCommerceToolRegistry(config: CommerceMcpConfig): CommerceToolRegistry {
  const mode: CommerceMcpMode = config.mode ?? (config.demoMode ? 'demo' : 'live');
  const configuredProviders: ProviderName[] = [];
  const handlers: Record<string, ToolHandler> = {};

  if (mode === 'live') {
    if (config.providers.shopify) {
      configuredProviders.push('shopify');
      Object.assign(handlers, createShopifyHandlers(config.providers.shopify));
    }
    if (config.providers.slack) {
      configuredProviders.push('slack');
      Object.assign(handlers, createSlackHandlers(config.providers.slack));
    }
    if (config.providers.stripe) {
      configuredProviders.push('stripe');
      Object.assign(handlers, createStripeHandlers(config.providers.stripe));
    }
    if (config.providers.klaviyo) {
      configuredProviders.push('klaviyo');
      Object.assign(handlers, createKlaviyoHandlers(config.providers.klaviyo));
    }
    if (config.providers.gorgias) {
      configuredProviders.push('gorgias');
      Object.assign(handlers, createGorgiasHandlers(config.providers.gorgias));
    }
    if (config.providers.zendesk) {
      configuredProviders.push('zendesk');
      Object.assign(handlers, createZendeskHandlers(config.providers.zendesk));
    }
    if (config.providers.resend) {
      configuredProviders.push('resend');
      Object.assign(handlers, createResendHandlers(config.providers.resend));
    }
    if (config.providers.postmark) {
      configuredProviders.push('postmark');
      Object.assign(handlers, createPostmarkHandlers(config.providers.postmark));
    }
    if (config.providers.linear) {
      configuredProviders.push('linear');
      Object.assign(handlers, createLinearHandlers(config.providers.linear));
    }
    if (config.providers.github) {
      configuredProviders.push('github');
      Object.assign(handlers, createGitHubHandlers(config.providers.github));
    }
    if (config.providers.hubspot) {
      configuredProviders.push('hubspot');
      Object.assign(handlers, createHubSpotHandlers(config.providers.hubspot));
    }
    if (config.providers.google_sheets) {
      configuredProviders.push('google_sheets');
      Object.assign(handlers, createGoogleSheetsHandlers(config.providers.google_sheets));
    }
    if (config.providers.postgres) {
      configuredProviders.push('postgres');
      Object.assign(handlers, createPostgresHandlers(config.providers.postgres));
    }
    if (config.providers.airtable) {
      configuredProviders.push('airtable');
      Object.assign(handlers, createAirtableHandlers(config.providers.airtable));
    }
    if (config.providers.twilio) {
      configuredProviders.push('twilio');
      Object.assign(handlers, createTwilioHandlers(config.providers.twilio));
    }
    if (config.providers.intercom) {
      configuredProviders.push('intercom');
      Object.assign(handlers, createIntercomHandlers(config.providers.intercom));
    }
    if (config.providers.notion) {
      configuredProviders.push('notion');
      Object.assign(handlers, createNotionHandlers(config.providers.notion));
    }
    if (config.providers.jira) {
      configuredProviders.push('jira');
      Object.assign(handlers, createJiraHandlers(config.providers.jira));
    }
    if (config.providers.salesforce) {
      configuredProviders.push('salesforce');
      Object.assign(handlers, createSalesforceHandlers(config.providers.salesforce));
    }
    if (config.providers.shipstation) {
      configuredProviders.push('shipstation');
      Object.assign(handlers, createShipStationHandlers(config.providers.shipstation));
    }
    if (config.providers.recharge) {
      configuredProviders.push('recharge');
      Object.assign(handlers, createRechargeHandlers(config.providers.recharge));
    }
    if (config.providers.loop_returns) {
      configuredProviders.push('loop_returns');
      Object.assign(handlers, createLoopReturnsHandlers(config.providers.loop_returns));
    }
    if (config.providers.attentive) {
      configuredProviders.push('attentive');
      Object.assign(handlers, createAttentiveHandlers(config.providers.attentive));
    }
    if (config.providers.segment) {
      configuredProviders.push('segment');
      Object.assign(handlers, createSegmentHandlers(config.providers.segment));
    }
    if (config.providers.http_webhook) {
      configuredProviders.push('http_webhook');
      Object.assign(handlers, createHttpWebhookHandlers(config.providers.http_webhook));
    }
  }

  const tools = new Map<string, RegisteredTool>();

  for (const connector of TOP25_CONNECTOR_PACK) {
    if (!BUILTIN_SET.has(connector.slug)) continue;
    const provider = connector.slug as Exclude<ProviderName, 'openapi'>;
    for (const tool of connector.tools) {
      const liveHandler = handlers[tool.name];
      if (mode === 'live' && config.providers[provider] && !liveHandler) {
        throw new Error(`Missing live handler for configured built-in provider "${provider}" tool "${tool.name}"`);
      }
      const descriptor = {
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: structuredClone(tool.inputSchema),
        outputSchema: structuredClone(tool.outputSchema),
        annotations: { ...tool.annotations },
      };
      tools.set(tool.name, {
        descriptor,
        connectorSlug: connector.slug,
        provider,
        schemaHash: tool.schemaHash,
        async execute(args, ctx) {
          if (mode === 'demo') {
            const fixture = executeDemoToolFixture(tool.name, args);
            if (fixture) return fixture;
            throw new CommerceMcpError(
              'PROVIDER_UNCONFIGURED',
              `Demo fixture is not available for tool "${tool.name}"`,
              { provider, status: 503 },
            );
          }
          if (liveHandler) {
            return liveHandler(args, ctx);
          }
          throw new CommerceMcpError(
            'PROVIDER_UNCONFIGURED',
            `Provider "${provider}" is not configured for tool "${tool.name}"`,
            { provider, status: 503 },
          );
        },
      });
    }
  }

  if (mode === 'live' && config.openApiPacks.length > 0) {
    configuredProviders.push('openapi');
  }
  for (const pack of config.openApiPacks) {
    const auth = config.openApiAuth[pack.slug];
    for (const openApiTool of registerOpenApiPackTools(pack, auth)) {
      if (tools.has(openApiTool.descriptor.name)) {
        throw new Error(`Duplicate MCP tool name from OpenAPI pack "${pack.slug}": ${openApiTool.descriptor.name}`);
      }
      if (mode === 'demo') {
        tools.set(openApiTool.descriptor.name, {
          ...openApiTool,
          async execute() {
            throw new CommerceMcpError(
              'PROVIDER_UNCONFIGURED',
              `OpenAPI tool "${openApiTool.descriptor.name}" is disabled in pure demo mode`,
              { provider: 'openapi', status: 503 },
            );
          },
        });
      } else {
        tools.set(openApiTool.descriptor.name, openApiTool);
      }
    }
  }

  const configuredSet = new Set<ProviderName>(configuredProviders);
  const unconfiguredProviders = BUILTIN_COMMERCE_PROVIDERS.filter(p => !configuredSet.has(p));

  const advertised = [...tools.values()]
    .filter(item => (mode === 'demo' ? item.provider !== 'openapi' : configuredSet.has(item.provider)))
    .sort((a, b) =>
      a.descriptor.name < b.descriptor.name ? -1 : a.descriptor.name > b.descriptor.name ? 1 : 0,
    );

  return {
    mode,
    tools,
    configuredProviders,
    unconfiguredProviders,
    availableToolCount: advertised.length,
    catalogToolCount: tools.size,
    listSorted: () => advertised,
  };
}
