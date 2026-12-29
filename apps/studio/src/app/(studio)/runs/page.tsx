import { Suspense } from 'react';
import { ConsoleSignInGate } from '../../_components/ConsoleSignInGate';
import { RunsPage } from '../../_components/RunsPage';
import { readStudioRuntimeConfig } from '../../../lib/runtime-config';
import { readServerFrameContext } from '../../../lib/server-frame';

export const dynamic = 'force-dynamic';

export default async function Page() {
  const frame = await readServerFrameContext();
  if (frame.consoleConfigured && !frame.signedIn) {
    return <ConsoleSignInGate frame={frame} returnTo="/runs" />;
  }
  const runtime = readStudioRuntimeConfig();
  return (
    <Suspense fallback={<div className="studio-page" aria-busy="true"><span className="studio-sr-only">Loading runs</span><div className="studio-loading-rows"><div /><div /><div /><div /></div></div>}>
      <RunsPage apiEnabled={runtime.apiEnabled} actionLedgerUrl={runtime.actionLedgerUrl} />
    </Suspense>
  );
}
