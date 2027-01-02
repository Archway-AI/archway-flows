import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { scanRawSecrets } from '@archwayai/flows-config';

export type McpClientKind = 'claude' | 'cursor' | 'codex';
export type McpDeployMode = 'standalone' | 'estate';

export const MCP_CLIENT_KINDS: readonly McpClientKind[] = ['claude', 'cursor', 'codex'];
export const MCP_DEPLOY_MODES: readonly McpDeployMode[] = ['standalone', 'estate'];

export interface McpClientConfigOptions {
  readonly client: McpClientKind;
  readonly mode?: McpDeployMode;
  readonly apiUrl?: string;
}

export interface GeneratedMcpClientConfig {
  readonly client: McpClientKind;
  readonly mode: McpDeployMode;
  readonly format: 'json' | 'toml';
  readonly targetPathHint: string;
  readonly requiredEnvVars: readonly string[];
  readonly optionalEnvVars: readonly string[];
  readonly estateInteroperability?: {
    readonly connectUrlEnv: 'ARCHWAY_CONNECT_URL';
    readonly connectTokenEnv: 'ARCHWAY_CONNECT_TOKEN';
    readonly actionLedgerUrlEnv: 'ACTION_LEDGER_URL';
    readonly actionLedgerApiKeyEnv: 'ACTION_LEDGER_API_KEY';
    readonly credentialBoundary: string;
  };
  readonly config: Record<string, unknown>;
  readonly content: string;
  readonly notes: readonly string[];
}

const DEFAULT_API_BASE_URL = 'http://127.0.0.1:4101';
const DEFAULT_COMMERCE_MCP_URL = 'http://127.0.0.1:4105/api/mcp';

export function isMcpClientKind(value: string): value is McpClientKind {
  return value === 'claude' || value === 'cursor' || value === 'codex';
}

export function isMcpDeployMode(value: string): value is McpDeployMode {
  return value === 'standalone' || value === 'estate';
}

function normalizeHttpBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (/[\r\n"\\]/.test(trimmed)) {
    throw new Error('Invalid --api URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('--api must be a valid HTTP or HTTPS URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('API URL must use HTTP or HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new Error('API URL must not contain embedded credentials');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function buildFlowsControlPlaneUrl(mode: McpDeployMode, apiUrl: string | undefined, envSyntax: 'shell' | 'cursor'): string {
  if (apiUrl) {
    return `${normalizeHttpBaseUrl(apiUrl)}/v1/mcp/control-plane`;
  }
  if (mode === 'estate') {
    return envSyntax === 'cursor'
      ? '${env:ARCHWAY_FLOWS_API_URL}/v1/mcp/control-plane'
      : '${ARCHWAY_FLOWS_API_URL}/v1/mcp/control-plane';
  }
  return `${DEFAULT_API_BASE_URL}/v1/mcp/control-plane`;
}

function buildCommerceUrl(mode: McpDeployMode, envSyntax: 'shell' | 'cursor'): string {
  if (mode === 'estate') {
    return envSyntax === 'cursor' ? '${env:ARCHWAY_CONNECT_URL}' : '${ARCHWAY_CONNECT_URL}';
  }
  return DEFAULT_COMMERCE_MCP_URL;
}

function envPlaceholder(name: string, envSyntax: 'shell' | 'cursor'): string {
  return envSyntax === 'cursor' ? `\${env:${name}}` : `\${${name}}`;
}

function renderCodexToml(
  mode: McpDeployMode,
  commerceUrl: string,
  flowsUrl: string,
  commerceTokenEnv: string,
  flowsTokenEnv: string,
): string {
  const lines: string[] = [
    '# Archway Flows MCP configuration for Codex (~/.codex/config.toml)',
    mode === 'standalone'
      ? '# Mode: standalone (archway-commerce-mcp 88/88 tools + Archway Flows MCP control plane)'
      : '# Mode: estate (paired Archway Connect + Archway Flows MCP control plane + Action Ledger governance)',
    '# Security: References environment variable names only; store third-party credentials in Archway Connect or commerce-mcp.',
  ];
  if (mode === 'estate') {
    lines.push(
      '# Estate interoperability:',
      '#   - Set ARCHWAY_CONNECT_URL (e.g. https://connect.example.com/api/mcp) and ARCHWAY_CONNECT_TOKEN for Archway Connect.',
      '#   - Set ACTION_LEDGER_URL and ACTION_LEDGER_API_KEY on flows-worker for centralized approvals, spend caps, and kill switches.',
      '#   - Set ARCHWAY_FLOWS_API_URL and ARCHWAY_FLOWS_TOKEN for the Archway Flows control plane.',
    );
  }
  lines.push(
    '',
    '[mcp_servers.archway_commerce]',
    `url = "${commerceUrl}"`,
    `bearer_token_env_var = "${commerceTokenEnv}"`,
    '',
    '[mcp_servers.archway_flows]',
    `url = "${flowsUrl}"`,
    `bearer_token_env_var = "${flowsTokenEnv}"`,
    '',
  );
  return lines.join('\n');
}

export function generateMcpClientConfig(options: McpClientConfigOptions): GeneratedMcpClientConfig {
  const mode: McpDeployMode = options.mode ?? 'standalone';
  const client = options.client;
  const envSyntax: 'shell' | 'cursor' = client === 'cursor' ? 'cursor' : 'shell';
  const commerceUrl = buildCommerceUrl(mode, envSyntax);
  const flowsUrl = buildFlowsControlPlaneUrl(mode, options.apiUrl, envSyntax);
  const commerceTokenEnv = mode === 'estate' ? 'ARCHWAY_CONNECT_TOKEN' : 'COMMERCE_MCP_TOKEN';
  const flowsTokenEnv = 'ARCHWAY_FLOWS_TOKEN';

  const requiredEnvVars =
    mode === 'estate'
      ? [
          'ARCHWAY_CONNECT_URL',
          'ARCHWAY_CONNECT_TOKEN',
          ...(options.apiUrl ? [] : ['ARCHWAY_FLOWS_API_URL']),
          'ARCHWAY_FLOWS_TOKEN',
        ]
      : ['COMMERCE_MCP_TOKEN', 'ARCHWAY_FLOWS_TOKEN'];
  const optionalEnvVars =
    mode === 'estate'
      ? ['ACTION_LEDGER_URL', 'ACTION_LEDGER_API_KEY']
      : ['ARCHWAY_FLOWS_API_URL'];

  const credentialBoundary =
    'Store third-party OAuth and API credentials in Archway Connect (mcp-server) or Archway Console (or the standalone commerce-mcp vault), never in Archway Flows or client MCP config files.';

  const notes: string[] = [
    credentialBoundary,
    `Export required environment variables before launching ${client}: ${requiredEnvVars.join(', ')}.`,
  ];
  if (mode === 'estate') {
    notes.push(
      'Archway Estate interoperability: point ARCHWAY_CONNECT_URL at Archway Connect (mcp-server) and configure ACTION_LEDGER_URL + ACTION_LEDGER_API_KEY on flows-worker for centralized approvals and spend caps.',
    );
  } else {
    notes.push(
      'Standalone mode connects to local archway-commerce-mcp (88/88 commerce tools at http://127.0.0.1:4105/api/mcp) and Archway Flows MCP control plane (http://127.0.0.1:4101/v1/mcp/control-plane).',
    );
  }

  const estateInteroperability =
    mode === 'estate'
      ? {
          connectUrlEnv: 'ARCHWAY_CONNECT_URL' as const,
          connectTokenEnv: 'ARCHWAY_CONNECT_TOKEN' as const,
          actionLedgerUrlEnv: 'ACTION_LEDGER_URL' as const,
          actionLedgerApiKeyEnv: 'ACTION_LEDGER_API_KEY' as const,
          credentialBoundary,
        }
      : undefined;

  let config: Record<string, unknown>;
  let content: string;
  let format: 'json' | 'toml';
  let targetPathHint: string;

  if (client === 'codex') {
    format = 'toml';
    targetPathHint = '~/.codex/config.toml';
    config = {
      mcp_servers: {
        archway_commerce: {
          url: commerceUrl,
          bearer_token_env_var: commerceTokenEnv,
        },
        archway_flows: {
          url: flowsUrl,
          bearer_token_env_var: flowsTokenEnv,
        },
      },
    };
    content = renderCodexToml(mode, commerceUrl, flowsUrl, commerceTokenEnv, flowsTokenEnv);
  } else {
    format = 'json';
    targetPathHint = client === 'claude' ? '.mcp.json' : '.cursor/mcp.json';
    const commerceServer =
      client === 'claude'
        ? {
            type: 'http',
            url: commerceUrl,
            headers: {
              Authorization: `Bearer ${envPlaceholder(commerceTokenEnv, envSyntax)}`,
            },
          }
        : {
            url: commerceUrl,
            headers: {
              Authorization: `Bearer ${envPlaceholder(commerceTokenEnv, envSyntax)}`,
            },
          };
    const flowsServer =
      client === 'claude'
        ? {
            type: 'http',
            url: flowsUrl,
            headers: {
              Authorization: `Bearer ${envPlaceholder(flowsTokenEnv, envSyntax)}`,
            },
          }
        : {
            url: flowsUrl,
            headers: {
              Authorization: `Bearer ${envPlaceholder(flowsTokenEnv, envSyntax)}`,
            },
          };
    config = {
      mcpServers: {
        'archway-commerce-mcp': commerceServer,
        'archway-flows': flowsServer,
      },
    };
    content = `${JSON.stringify(config, null, 2)}\n`;
  }

  if (scanRawSecrets(content).length > 0) {
    throw new Error('Refused to emit MCP client config containing raw secrets');
  }
  if (client !== 'codex') {
    const servers = (config.mcpServers ?? {}) as Record<string, { readonly headers?: Record<string, string> }>;
    const placeholderAuthRe = /^Bearer \$\{(?:env:)?[A-Z][A-Z0-9_]*\}$/;
    for (const server of Object.values(servers)) {
      const auth = server.headers?.Authorization;
      if (auth !== undefined && !placeholderAuthRe.test(auth)) {
        throw new Error('Refused to emit MCP client config with non-placeholder Authorization header');
      }
    }
  }

  return {
    client,
    mode,
    format,
    targetPathHint,
    requiredEnvVars,
    optionalEnvVars,
    ...(estateInteroperability ? { estateInteroperability } : {}),
    config,
    content,
    notes,
  };
}

export async function writeMcpClientConfigFile(
  outPath: string,
  content: string,
  options: { readonly force?: boolean } = {},
): Promise<void> {
  if (!options.force) {
    try {
      await stat(outPath);
      throw new Error(`Refusing to overwrite existing file ${outPath} (pass --force to overwrite)`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
  }
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, content, { flag: options.force ? 'w' : 'wx' });
}
