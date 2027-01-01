import { FlowsAppFrame } from '../../../components/FlowsAppFrame';
import { Suspense } from 'react';
import { ConsoleSignInGate } from '../../_components/ConsoleSignInGate';
import { RunsPage } from '../../_components/RunsPage';
import { studioReturnPath, type StudioSearchParams } from '../../../lib/studio-return';
import { readStudioRuntimeConfig } from '../../../lib/runtime-config';
import { readServerFrameContext } from '../../../lib/server-frame';

export const dynamic = 'force-dynamic';

export default async function Page({ searchParams }: { searchParams: Promise<StudioSearchParams> }) {
  const frame = await readServerFrameContext();
  if (frame.consoleConfigured && !frame.signedIn) {
    const returnTo = studioReturnPath('/runs', await searchParams);
    return <ConsoleSignInGate frame={frame} returnTo={returnTo} />;
  }
  const runtime = readStudioRuntimeConfig();
  return (
    <FlowsAppFrame initialContext={frame} apiEnabled={runtime.apiEnabled}>
      <Suspense fallback={<div className="studio-page" aria-busy="true"><span className="studio-sr-only">Loading runs</span><div className="studio-loading-rows"><div /><div /><div /><div /></div></div>}>
        <RunsPage apiEnabled={runtime.apiEnabled} actionLedgerUrl={runtime.actionLedgerUrl} />
      </Suspense>
    </FlowsAppFrame>
  );
}
