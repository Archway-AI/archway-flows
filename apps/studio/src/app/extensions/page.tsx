import { ConsoleSignInGate } from '../_components/ConsoleSignInGate';
import { ExtensionsDirectory } from '../_components/DirectoryPages';
import { readStudioRuntimeConfig } from '../../lib/runtime-config';
import { readServerFrameContext } from '../../lib/server-frame';

export const dynamic = 'force-dynamic';

export default async function Page() {
  const frame = await readServerFrameContext();
  if (frame.consoleConfigured && !frame.signedIn) {
    return <ConsoleSignInGate frame={frame} returnTo="/extensions" />;
  }
  const { apiEnabled } = readStudioRuntimeConfig();
  return <ExtensionsDirectory apiEnabled={apiEnabled} />;
}
