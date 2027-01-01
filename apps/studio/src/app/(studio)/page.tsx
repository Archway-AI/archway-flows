import { FlowsAppFrame } from '../../components/FlowsAppFrame';
import { Suspense } from 'react';
import { ConsoleSignInGate } from '../_components/ConsoleSignInGate';
import { AutomationsPage } from '../_components/AutomationsPage';
import { studioReturnPath, type StudioSearchParams } from '../../lib/studio-return';
import { readStudioRuntimeConfig } from '../../lib/runtime-config';
import { readServerFrameContext } from '../../lib/server-frame';

export const dynamic = 'force-dynamic';

export default async function Page({ searchParams }: { searchParams: Promise<StudioSearchParams> }) {
  const frame = await readServerFrameContext();
  if (frame.consoleConfigured && !frame.signedIn) {
    const returnTo = studioReturnPath('/', await searchParams);
    return <ConsoleSignInGate frame={frame} returnTo={returnTo} />;
  }
  const { apiEnabled } = readStudioRuntimeConfig();
  return (
    <FlowsAppFrame initialContext={frame} apiEnabled={apiEnabled}>
      <Suspense fallback={<div className="studio-page" aria-busy="true"><span className="studio-sr-only">Loading automations</span><div className="studio-loading-rows"><div /><div /><div /><div /></div></div>}>
        <AutomationsPage apiEnabled={apiEnabled} />
      </Suspense>
    </FlowsAppFrame>
  );
}
