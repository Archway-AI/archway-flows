import { ConsoleSignInGate } from '../../_components/ConsoleSignInGate';
import { SettingsPanel } from '../../_components/SettingsPanel';
import { readStudioRuntimeConfig } from '../../../lib/runtime-config';
import { readServerFrameContext } from '../../../lib/server-frame';

export const dynamic = 'force-dynamic';

export default async function SettingsPage() {
  const frame = await readServerFrameContext();
  if (frame.consoleConfigured && !frame.signedIn) {
    return <ConsoleSignInGate frame={frame} returnTo="/settings" />;
  }
  const runtime = readStudioRuntimeConfig();
  return (
    <SettingsPanel
      apiEnabled={runtime.apiEnabled}
      actionLedgerUrl={runtime.actionLedgerUrl}
      connectConsoleUrl={runtime.connectConsoleUrl}
    />
  );
}
