import { ConsoleSignInGate } from '../../_components/ConsoleSignInGate';
import { AppStepsPage } from '../../_components/AppStepsPage';
import { readStudioRuntimeConfig } from '../../../lib/runtime-config';
import { readServerFrameContext } from '../../../lib/server-frame';

export const dynamic = 'force-dynamic';

export default async function Page() {
  const frame = await readServerFrameContext();
  if (frame.consoleConfigured && !frame.signedIn) {
    return <ConsoleSignInGate frame={frame} returnTo="/app-steps" />;
  }
  const { apiEnabled } = readStudioRuntimeConfig();
  return <AppStepsPage apiEnabled={apiEnabled} />;
}
