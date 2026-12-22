import { Suspense } from 'react';
import { ConsoleSignInGate } from './_components/ConsoleSignInGate';
import { FlowsDirectory } from './_components/DirectoryPages';
import { readStudioRuntimeConfig } from '../lib/runtime-config';
import { readServerFrameContext } from '../lib/server-frame';

export const dynamic = 'force-dynamic';

export default async function Page() {
  const frame = await readServerFrameContext();
  if (frame.consoleConfigured && !frame.signedIn) {
    return <ConsoleSignInGate frame={frame} returnTo="/" />;
  }
  const { apiEnabled } = readStudioRuntimeConfig();
  return (
    <Suspense fallback={<div className="studio-page">Loading flows</div>}>
      <FlowsDirectory apiEnabled={apiEnabled} />
    </Suspense>
  );
}
