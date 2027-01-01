import type { JsonSchema, OpenApiConnectorPack, PinnedConnectToolDescriptor, ToolAnnotations } from '@archwayai/flows-extensions';

export type ProviderName =
  | 'shopify'
  | 'slack'
  | 'stripe'
  | 'klaviyo'
  | 'gorgias'
  | 'zendesk'
  | 'resend'
  | 'hubspot'
  | 'google_sheets'
  | 'shipstation'
  | 'recharge'
  | 'loop_returns'
  | 'openapi';

export type CommerceMcpMode = 'demo' | 'live';

export type CommerceMcpErrorCode =
  | 'PROVIDER_UNCONFIGURED'
  | 'INVALID_ARGUMENTS'
  | 'HOLD_ID_REQUIRED'
  | 'TOOL_NOT_FOUND'
  | 'UPSTREAM_ERROR'
  | 'UPSTREAM_HTTP_ERROR'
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

  constructor(
    code: CommerceMcpErrorCode,
    message: string,
    options?: { readonly provider?: ProviderName; readonly status?: number },
  ) {
    super(message);
    this.name = 'CommerceMcpError';
    this.code = code;
    this.provider = options?.provider;
    this.status = options?.status;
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

export interface ProviderConfigs {
  readonly shopify?: ShopifyProviderConfig;
  readonly slack?: SlackProviderConfig;
  readonly stripe?: StripeProviderConfig;
  readonly klaviyo?: KlaviyoProviderConfig;
  readonly gorgias?: GorgiasProviderConfig;
  readonly zendesk?: ZendeskProviderConfig;
  readonly resend?: ResendProviderConfig;
  readonly hubspot?: HubSpotProviderConfig;
  readonly google_sheets?: GoogleSheetsProviderConfig;
  readonly shipstation?: ShipStationProviderConfig;
  readonly recharge?: RechargeProviderConfig;
  readonly loop_returns?: LoopReturnsProviderConfig;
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
