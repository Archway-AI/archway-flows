import { FlowsAppFrame } from '../../../components/FlowsAppFrame';
import { ConsoleSignInGate } from '../../_components/ConsoleSignInGate';
import { AppStepsPage } from '../../_components/AppStepsPage';
import { studioReturnPath, type StudioSearchParams } from '../../../lib/studio-return';
import { readStudioRuntimeConfig } from '../../../lib/runtime-config';
import { readServerFrameContext } from '../../../lib/server-frame';

export const dynamic = 'force-dynamic';

export default async function Page({ searchParams }: { searchParams: Promise<StudioSearchParams> }) {
  const frame = await readServerFrameContext();
  if (frame.consoleConfigured && !frame.signedIn) {
    const returnTo = studioReturnPath('/app-steps', await searchParams);
    return <ConsoleSignInGate frame={frame} returnTo={returnTo} />;
  }
  const { apiEnabled } = readStudioRuntimeConfig();
  return (
    <FlowsAppFrame initialContext={frame} apiEnabled={apiEnabled}>
      <AppStepsPage apiEnabled={apiEnabled} />
    </FlowsAppFrame>
  );
}
