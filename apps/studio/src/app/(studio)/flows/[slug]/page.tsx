import { Suspense } from 'react';
import { ConsoleSignInGate } from '../../../_components/ConsoleSignInGate';
import { StandaloneWorkspace } from '../../../_components/StandaloneWorkspace';
import { readStudioRuntimeConfig } from '../../../../lib/runtime-config';
import { readServerFrameContext } from '../../../../lib/server-frame';

export const dynamic = 'force-dynamic';

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const frame = await readServerFrameContext();
  const { slug } = await params;
  if (frame.consoleConfigured && !frame.signedIn) {
    return <ConsoleSignInGate frame={frame} returnTo={`/flows/${encodeURIComponent(slug)}`} />;
  }
  const runtime = readStudioRuntimeConfig();
  return (
    <Suspense fallback={<div className="studio-page" aria-busy="true"><span className="studio-sr-only">Loading automation</span><div className="studio-loading-rows"><div /><div /><div /><div /></div></div>}>
      <StandaloneWorkspace
        slug={slug}
        apiEnabled={runtime.apiEnabled}
        apiPublicUrl={runtime.apiPublicUrl}
        actionLedgerUrl={runtime.actionLedgerUrl}
        connectConsoleUrl={runtime.connectConsoleUrl}
      />
    </Suspense>
  );
}
