import { Suspense } from 'react';
import { ConsoleSignInGate } from '../../_components/ConsoleSignInGate';
import { TemplatesPage } from '../../_components/TemplatesPage';
import { readStudioRuntimeConfig } from '../../../lib/runtime-config';
import { readServerFrameContext } from '../../../lib/server-frame';

export const dynamic = 'force-dynamic';

export default async function Page() {
  const frame = await readServerFrameContext();
  if (frame.consoleConfigured && !frame.signedIn) {
    return <ConsoleSignInGate frame={frame} returnTo="/templates" />;
  }
  const { apiEnabled } = readStudioRuntimeConfig();
  return (
    <Suspense fallback={<div className="studio-page" aria-busy="true"><span className="studio-sr-only">Loading templates</span><div className="studio-loading-rows"><div /><div /><div /><div /></div></div>}>
      <TemplatesPage apiEnabled={apiEnabled} />
    </Suspense>
  );
}
