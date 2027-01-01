import { FlowsAppFrame } from '../../../../components/FlowsAppFrame';
import { Suspense } from 'react';
import { ConsoleSignInGate } from '../../../_components/ConsoleSignInGate';
import { StandaloneWorkspace } from '../../../_components/StandaloneWorkspace';
import { studioReturnPath, type StudioSearchParams } from '../../../../lib/studio-return';
import { readStudioRuntimeConfig } from '../../../../lib/runtime-config';
import { readServerFrameContext } from '../../../../lib/server-frame';

export const dynamic = 'force-dynamic';

export default async function Page({ params, searchParams }: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<StudioSearchParams>;
}) {
  const frame = await readServerFrameContext();
  const { slug } = await params;
  if (frame.consoleConfigured && !frame.signedIn) {
    const returnTo = studioReturnPath(`/flows/${encodeURIComponent(slug)}`, await searchParams);
    return <ConsoleSignInGate frame={frame} returnTo={returnTo} />;
  }
  const runtime = readStudioRuntimeConfig();
  return (
    <FlowsAppFrame initialContext={frame} apiEnabled={runtime.apiEnabled}>
      <Suspense fallback={<div className="studio-page" aria-busy="true"><span className="studio-sr-only">Loading automation</span><div className="studio-loading-rows"><div /><div /><div /><div /></div></div>}>
        <StandaloneWorkspace
          slug={slug}
          apiEnabled={runtime.apiEnabled}
          apiPublicUrl={runtime.apiPublicUrl}
          actionLedgerUrl={runtime.actionLedgerUrl}
          connectConsoleUrl={runtime.connectConsoleUrl}
        />
      </Suspense>
    </FlowsAppFrame>
  );
}
