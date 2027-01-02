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

const BUILTIN_TOOL_PROVIDER = new Map<string, Exclude<ProviderName, 'openapi'>>();
for (const connector of TOP25_CONNECTOR_PACK) {
  if (!BUILTIN_SET.has(connector.slug)) continue;
  const provider = connector.slug as Exclude<ProviderName, 'openapi'>;
  for (const tool of connector.tools) {
    BUILTIN_TOOL_PROVIDER.set(tool.name, provider);
  }
}

function hasNonEmptyString(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasNonEmptyRecord(record: Readonly<Record<string, string>> | undefined): boolean {
  return Boolean(record && Object.keys(record).length > 0);
}

/**
 * Per-tool live readiness predicate across all 25 built-in providers (88 tools)
 * and configured OpenAPI packs. Ensures live `tools/list` and `/health` only
 * advertise tools whose required configuration is actually present.
 */
export function isToolConfigured(toolName: string, config: CommerceMcpConfig): boolean {
  const provider = BUILTIN_TOOL_PROVIDER.get(toolName);
  if (provider) {
    const p = config.providers;
    switch (provider) {
      case 'shopify': {
        const cfg = p.shopify;
        return Boolean(
          cfg &&
          (hasNonEmptyString(cfg.shopDomain) || hasNonEmptyString(cfg.baseUrl)) &&
          (hasNonEmptyString(cfg.accessToken) || (hasNonEmptyString(cfg.clientId) && hasNonEmptyString(cfg.clientSecret))),
        );
      }
      case 'slack':
        return Boolean(p.slack && hasNonEmptyString(p.slack.botToken));
      case 'stripe':
        return Boolean(p.stripe && hasNonEmptyString(p.stripe.secretKey));
      case 'klaviyo':
        return Boolean(p.klaviyo && hasNonEmptyString(p.klaviyo.apiKey));
      case 'gorgias': {
        const cfg = p.gorgias;
        return Boolean(
          cfg &&
          (hasNonEmptyString(cfg.domain) || hasNonEmptyString(cfg.baseUrl)) &&
          hasNonEmptyString(cfg.email) &&
          hasNonEmptyString(cfg.apiKey),
        );
      }
      case 'zendesk': {
        const cfg = p.zendesk;
        return Boolean(
          cfg &&
          (hasNonEmptyString(cfg.subdomain) || hasNonEmptyString(cfg.baseUrl)) &&
          hasNonEmptyString(cfg.email) &&
          hasNonEmptyString(cfg.apiToken),
        );
      }
      case 'resend':
        return Boolean(p.resend && hasNonEmptyString(p.resend.apiKey));
      case 'postmark':
        return Boolean(p.postmark && hasNonEmptyString(p.postmark.serverToken));
      case 'linear':
        return Boolean(p.linear && hasNonEmptyString(p.linear.apiKey) && hasNonEmptyString(p.linear.authorizationHeader));
      case 'github':
        return Boolean(p.github && hasNonEmptyString(p.github.token));
      case 'hubspot':
        return Boolean(p.hubspot && hasNonEmptyString(p.hubspot.accessToken));
      case 'google_sheets':
        return Boolean(p.google_sheets && hasNonEmptyString(p.google_sheets.accessToken));
      case 'postgres':
        return Boolean(p.postgres && hasNonEmptyString(p.postgres.connectionString));
      case 'airtable':
        return Boolean(p.airtable && hasNonEmptyString(p.airtable.apiKey));
      case 'twilio':
        return Boolean(p.twilio && hasNonEmptyString(p.twilio.accountSid) && hasNonEmptyString(p.twilio.authToken));
      case 'intercom': {
        const cfg = p.intercom;
        if (!cfg || !hasNonEmptyString(cfg.accessToken)) return false;
        if (toolName === 'intercom_reply_conversation') {
          return hasNonEmptyString(cfg.adminId);
        }
        return true;
      }
      case 'notion':
        return Boolean(p.notion && hasNonEmptyString(p.notion.apiKey));
      case 'jira':
        return Boolean(p.jira && hasNonEmptyString(p.jira.baseUrl) && hasNonEmptyString(p.jira.apiToken));
      case 'salesforce':
        return Boolean(p.salesforce && hasNonEmptyString(p.salesforce.instanceUrl) && hasNonEmptyString(p.salesforce.accessToken));
      case 'shipstation':
        return Boolean(p.shipstation && hasNonEmptyString(p.shipstation.apiKey) && hasNonEmptyString(p.shipstation.apiSecret));
      case 'recharge':
        return Boolean(p.recharge && hasNonEmptyString(p.recharge.apiToken));
      case 'loop_returns':
        return Boolean(p.loop_returns && hasNonEmptyString(p.loop_returns.apiKey));
      case 'attentive':
        return Boolean(p.attentive && hasNonEmptyString(p.attentive.apiKey));
      case 'segment':
        return Boolean(p.segment && hasNonEmptyString(p.segment.writeKey));
      case 'http_webhook': {
        const cfg = p.http_webhook;
        if (!cfg) return false;
        if (toolName === 'http_webhook_fetch_feed') {
          return hasNonEmptyRecord(cfg.feeds) || hasNonEmptyString(cfg.feedBaseUrl);
        }
        if (toolName === 'http_webhook_post_signed') {
          return (
            hasNonEmptyString(cfg.signingSecret) &&
            (hasNonEmptyRecord(cfg.destinations) || hasNonEmptyString(cfg.destinationBaseUrl))
          );
        }
        return false;
      }
    }
  }

  for (const pack of config.openApiPacks) {
    for (const tool of pack.tools) {
      if (tool.name === toolName) {
        return hasNonEmptyString(tool.http.baseUrl ?? pack.baseUrl);
      }
    }
  }
  return false;
}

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
  const handlers: Record<string, ToolHandler> = {};

  if (mode === 'live') {
    if (config.providers.shopify) {
      Object.assign(handlers, createShopifyHandlers(config.providers.shopify));
    }
    if (config.providers.slack) {
      Object.assign(handlers, createSlackHandlers(config.providers.slack));
    }
    if (config.providers.stripe) {
      Object.assign(handlers, createStripeHandlers(config.providers.stripe));
    }
    if (config.providers.klaviyo) {
      Object.assign(handlers, createKlaviyoHandlers(config.providers.klaviyo));
    }
    if (config.providers.gorgias) {
      Object.assign(handlers, createGorgiasHandlers(config.providers.gorgias));
    }
    if (config.providers.zendesk) {
      Object.assign(handlers, createZendeskHandlers(config.providers.zendesk));
    }
    if (config.providers.resend) {
      Object.assign(handlers, createResendHandlers(config.providers.resend));
    }
    if (config.providers.postmark) {
      Object.assign(handlers, createPostmarkHandlers(config.providers.postmark));
    }
    if (config.providers.linear) {
      Object.assign(handlers, createLinearHandlers(config.providers.linear));
    }
    if (config.providers.github) {
      Object.assign(handlers, createGitHubHandlers(config.providers.github));
    }
    if (config.providers.hubspot) {
      Object.assign(handlers, createHubSpotHandlers(config.providers.hubspot));
    }
    if (config.providers.google_sheets) {
      Object.assign(handlers, createGoogleSheetsHandlers(config.providers.google_sheets));
    }
    if (config.providers.postgres) {
      Object.assign(handlers, createPostgresHandlers(config.providers.postgres));
    }
    if (config.providers.airtable) {
      Object.assign(handlers, createAirtableHandlers(config.providers.airtable));
    }
    if (config.providers.twilio) {
      Object.assign(handlers, createTwilioHandlers(config.providers.twilio));
    }
    if (config.providers.intercom) {
      Object.assign(handlers, createIntercomHandlers(config.providers.intercom));
    }
    if (config.providers.notion) {
      Object.assign(handlers, createNotionHandlers(config.providers.notion));
    }
    if (config.providers.jira) {
      Object.assign(handlers, createJiraHandlers(config.providers.jira));
    }
    if (config.providers.salesforce) {
      Object.assign(handlers, createSalesforceHandlers(config.providers.salesforce));
    }
    if (config.providers.shipstation) {
      Object.assign(handlers, createShipStationHandlers(config.providers.shipstation));
    }
    if (config.providers.recharge) {
      Object.assign(handlers, createRechargeHandlers(config.providers.recharge));
    }
    if (config.providers.loop_returns) {
      Object.assign(handlers, createLoopReturnsHandlers(config.providers.loop_returns));
    }
    if (config.providers.attentive) {
      Object.assign(handlers, createAttentiveHandlers(config.providers.attentive));
    }
    if (config.providers.segment) {
      Object.assign(handlers, createSegmentHandlers(config.providers.segment));
    }
    if (config.providers.http_webhook) {
      Object.assign(handlers, createHttpWebhookHandlers(config.providers.http_webhook));
    }
  }

  const tools = new Map<string, RegisteredTool>();
  const readyToolNames = new Set<string>();
  const readyProviders = new Set<ProviderName>();

  for (const connector of TOP25_CONNECTOR_PACK) {
    if (!BUILTIN_SET.has(connector.slug)) continue;
    const provider = connector.slug as Exclude<ProviderName, 'openapi'>;
    for (const tool of connector.tools) {
      const liveHandler = handlers[tool.name];
      if (mode === 'live' && config.providers[provider] && !liveHandler) {
        throw new Error(`Missing live handler for configured built-in provider "${provider}" tool "${tool.name}"`);
      }
      const ready = mode === 'live' && Boolean(liveHandler) && isToolConfigured(tool.name, config);
      if (ready) {
        readyToolNames.add(tool.name);
        readyProviders.add(provider);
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
          if (ready && liveHandler) {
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
        const openApiReady = isToolConfigured(openApiTool.descriptor.name, config);
        if (openApiReady) {
          readyToolNames.add(openApiTool.descriptor.name);
          readyProviders.add('openapi');
        }
        tools.set(openApiTool.descriptor.name, openApiTool);
      }
    }
  }

  const configuredProviders: ProviderName[] = [
    ...BUILTIN_COMMERCE_PROVIDERS.filter(p => readyProviders.has(p)),
    ...(readyProviders.has('openapi') ? (['openapi'] as const) : []),
  ];
  const unconfiguredProviders = BUILTIN_COMMERCE_PROVIDERS.filter(p => !readyProviders.has(p));

  const advertised = [...tools.values()]
    .filter(item => (mode === 'demo' ? item.provider !== 'openapi' : readyToolNames.has(item.descriptor.name)))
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
