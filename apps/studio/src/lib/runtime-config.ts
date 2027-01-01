export interface StudioRuntimeConfig {
  readonly apiEnabled: boolean;
  readonly apiPublicUrl?: string;
  readonly actionLedgerUrl?: string;
  readonly connectConsoleUrl?: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function readStudioRuntimeConfig(): StudioRuntimeConfig {
  const apiUrl = nonEmpty(process.env.ARCHWAY_FLOWS_API_URL);
  const apiPublicUrl =
    nonEmpty(process.env.ARCHWAY_FLOWS_PUBLIC_URL) ??
    nonEmpty(process.env.FLOWS_API_PUBLIC_URL) ??
    nonEmpty(process.env.NEXT_PUBLIC_FLOWS_API_URL);
  const actionLedgerUrl = nonEmpty(process.env.ACTION_LEDGER_PUBLIC_URL) ?? nonEmpty(process.env.NEXT_PUBLIC_ACTION_LEDGER_URL);
  const connectConsoleUrl = nonEmpty(process.env.CONNECT_CONSOLE_PUBLIC_URL) ?? nonEmpty(process.env.NEXT_PUBLIC_CONNECT_CONSOLE_URL);
  return {
    apiEnabled: Boolean(apiUrl),
    ...(apiPublicUrl ? { apiPublicUrl } : {}),
    ...(actionLedgerUrl ? { actionLedgerUrl } : {}),
    ...(connectConsoleUrl ? { connectConsoleUrl } : {}),
  };
}
