import type { JsonSchema, OpenApiConnectorPack, PinnedConnectToolDescriptor, ToolAnnotations } from '@archwayai/flows-extensions';

export type ProviderName =
  | 'shopify'
  | 'slack'
  | 'stripe'
  | 'klaviyo'
  | 'gorgias'
  | 'zendesk'
  | 'resend'
  | 'postmark'
  | 'linear'
  | 'github'
  | 'hubspot'
  | 'google_sheets'
  | 'postgres'
  | 'airtable'
  | 'twilio'
  | 'intercom'
  | 'notion'
  | 'jira'
  | 'salesforce'
  | 'shipstation'
  | 'recharge'
  | 'loop_returns'
  | 'attentive'
  | 'segment'
  | 'http_webhook'
  | 'openapi';

export type CommerceMcpMode = 'demo' | 'live';

export type CommerceMcpErrorCode =
  | 'PROVIDER_UNCONFIGURED'
  | 'INVALID_ARGUMENTS'
  | 'SSRF_BLOCKED'
  | 'HOLD_ID_REQUIRED'
  | 'TOOL_NOT_FOUND'
  | 'UPSTREAM_ERROR'
  | 'UPSTREAM_HTTP_ERROR'
  | 'UPSTREAM_RATE_LIMITED'
  | 'UPSTREAM_GRAPHQL_ERROR'
  | 'SHOPIFY_USER_ERRORS'
  | 'SHOPIFY_PAYMENT_FAILED'
  | 'SHOPIFY_AUTHORIZATION_NOT_FOUND'
  | 'SHOPIFY_AMBIGUOUS_AUTHORIZATION'
  | 'CAPTURE_CURRENCY_MISMATCH'
  | 'CAPTURE_PENDING_EXISTS'
  | 'CAPTURE_EXCEEDS_CAPTURABLE'
  | 'CAPTURE_INCOMPLETE_HISTORY'
  | 'SHOPIFY_MUTATION_EMPTY_PAYLOAD'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_NETWORK_ERROR'
  | 'RESPONSE_TOO_LARGE';

export class CommerceMcpError extends Error {
  readonly code: CommerceMcpErrorCode;
  readonly provider?: ProviderName;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly responseJson?: unknown;

  constructor(
    code: CommerceMcpErrorCode,
    message: string,
    options?: {
      readonly provider?: ProviderName;
      readonly status?: number;
      readonly retryAfterMs?: number;
      readonly responseJson?: unknown;
    },
  ) {
    super(message);
    this.name = 'CommerceMcpError';
    this.code = code;
    this.provider = options?.provider;
    this.status = options?.status;
    this.retryAfterMs = options?.retryAfterMs;
    this.responseJson = options?.responseJson;
  }
}

export interface ShopifyProviderConfig {
  readonly shopDomain: string;
  readonly accessToken?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly apiVersion: string;
  readonly baseUrl?: string;
  readonly jobPollDelayMs?: number;
  readonly nowMs?: () => number;
  readonly monotonicNowMs?: () => number;
  readonly sleepMs?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly maxThrottleAttempts?: number;
}

export interface SlackProviderConfig {
  readonly botToken: string;
  readonly baseUrl: string;
}

export interface StripeProviderConfig {
  readonly secretKey: string;
  readonly baseUrl: string;
}

export interface KlaviyoProviderConfig {
  readonly apiKey: string;
  readonly revision: string;
  readonly baseUrl: string;
}

export interface GorgiasProviderConfig {
  readonly domain: string;
  readonly email: string;
  readonly apiKey: string;
  readonly baseUrl?: string;
}

export interface ZendeskProviderConfig {
  readonly subdomain: string;
  readonly email: string;
  readonly apiToken: string;
  readonly baseUrl?: string;
}

export interface ResendProviderConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
}

export interface HubSpotProviderConfig {
  readonly accessToken: string;
  readonly baseUrl: string;
}

export interface GoogleSheetsProviderConfig {
  readonly accessToken: string;
  readonly baseUrl: string;
}

export interface ShipStationProviderConfig {
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly baseUrl: string;
}

export interface RechargeProviderConfig {
  readonly apiToken: string;
  readonly apiVersion: string;
  readonly baseUrl: string;
}

export interface LoopReturnsProviderConfig {
  readonly apiKey: string;
  readonly apiVersion?: string;
  readonly baseUrl: string;
}

export interface PostmarkProviderConfig {
  readonly serverToken: string;
  readonly baseUrl: string;
}

export interface LinearProviderConfig {
  readonly apiKey: string;
  readonly authorizationHeader: string;
  readonly baseUrl: string;
}

export interface GitHubProviderConfig {
  readonly token: string;
  readonly baseUrl: string;
}

export interface PostgresProviderConfig {
  readonly connectionString: string;
  readonly views?: Readonly<Record<string, string>>;
  readonly allowedViews?: readonly string[];
  readonly maxRows?: number;
}

export interface AirtableProviderConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
}

export interface TwilioProviderConfig {
  readonly accountSid: string;
  readonly authToken: string;
  readonly baseUrl: string;
}

export interface IntercomProviderConfig {
  readonly accessToken: string;
  readonly apiVersion: string;
  readonly adminId?: string;
  readonly baseUrl: string;
}

export interface NotionProviderConfig {
  readonly apiKey: string;
  readonly notionVersion: string;
  readonly baseUrl: string;
}

export interface JiraProviderConfig {
  readonly baseUrl: string;
  readonly apiToken: string;
  readonly email?: string;
}

export interface SalesforceProviderConfig {
  readonly instanceUrl: string;
  readonly accessToken: string;
  readonly apiVersion: string;
  readonly caseExternalIdField: string;
  readonly activityExternalIdField: string;
}

export interface AttentiveProviderConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
}

export interface SegmentProviderConfig {
  readonly writeKey: string;
  readonly baseUrl: string;
}

export interface HttpWebhookProviderConfig {
  readonly signingSecret?: string;
  readonly feeds?: Readonly<Record<string, string>>;
  readonly destinations?: Readonly<Record<string, string>>;
  readonly feedBaseUrl?: string;
  readonly destinationBaseUrl?: string;
  readonly allowedHosts?: readonly string[];
  readonly allowLoopbackForTest?: boolean;
  readonly resolveHostIps?: (hostname: string) => Promise<readonly string[]>;
  readonly nowMs?: () => number;
}

export interface ProviderConfigs {
  readonly shopify?: ShopifyProviderConfig;
  readonly slack?: SlackProviderConfig;
  readonly stripe?: StripeProviderConfig;
  readonly klaviyo?: KlaviyoProviderConfig;
  readonly gorgias?: GorgiasProviderConfig;
  readonly zendesk?: ZendeskProviderConfig;
  readonly resend?: ResendProviderConfig;
  readonly postmark?: PostmarkProviderConfig;
  readonly linear?: LinearProviderConfig;
  readonly github?: GitHubProviderConfig;
  readonly hubspot?: HubSpotProviderConfig;
  readonly google_sheets?: GoogleSheetsProviderConfig;
  readonly postgres?: PostgresProviderConfig;
  readonly airtable?: AirtableProviderConfig;
  readonly twilio?: TwilioProviderConfig;
  readonly intercom?: IntercomProviderConfig;
  readonly notion?: NotionProviderConfig;
  readonly jira?: JiraProviderConfig;
  readonly salesforce?: SalesforceProviderConfig;
  readonly shipstation?: ShipStationProviderConfig;
  readonly recharge?: RechargeProviderConfig;
  readonly loop_returns?: LoopReturnsProviderConfig;
  readonly attentive?: AttentiveProviderConfig;
  readonly segment?: SegmentProviderConfig;
  readonly http_webhook?: HttpWebhookProviderConfig;
}

export interface OpenApiPackAuthConfig {
  readonly headerName: string;
  readonly prefix?: string;
  readonly value: string;
}

export interface CredentialBrokerEntry {
  readonly profileSlug?: string;
  readonly credentialKey: string;
  readonly value: string;
  readonly allowedHosts: readonly string[];
}

export interface CommerceMcpConfig {
  readonly host: string;
  readonly port: number;
  readonly bearerToken: string;
  readonly mode: CommerceMcpMode;
  readonly demoMode: boolean;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly maxRequestBytes: number;
  readonly providers: ProviderConfigs;
  readonly openApiPacks: readonly OpenApiConnectorPack[];
  readonly openApiAuth: Readonly<Record<string, OpenApiPackAuthConfig>>;
  readonly credentials: readonly CredentialBrokerEntry[];
  readonly fetchImpl?: typeof fetch;
}

export interface ToolCallContext {
  readonly orgId: string;
  readonly profileSlug: string;
  readonly idempotencyKey?: string;
  readonly signal: AbortSignal;
  readonly fetchImpl: typeof fetch;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
}

export interface RegisteredToolDescriptor extends PinnedConnectToolDescriptor {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly outputSchema?: JsonSchema;
  readonly annotations: ToolAnnotations;
}

export interface RegisteredTool {
  readonly descriptor: RegisteredToolDescriptor;
  readonly connectorSlug: string;
  readonly provider: ProviderName;
  readonly schemaHash: string;
  readonly execute: (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<Record<string, unknown>>;
}
