import { createLlmCopilotProvider, resolveLlmGatewayConfigFromEnv, type CopilotProvider } from '@archwayai/flows-extensions';

export function resolveCopilotProviderFromEnv(env: Readonly<Record<string, string | undefined>>): CopilotProvider | undefined {
  const config = resolveLlmGatewayConfigFromEnv(env);
  return config === null ? undefined : createLlmCopilotProvider(config);
}
