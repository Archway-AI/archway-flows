import { readStudioRuntimeConfig } from '../../lib/runtime-config';
import type { ReactNode } from 'react';
import { StudioSessionBoundary } from '../../components/FlowsAppFrame';
import { readServerFrameContext } from '../../lib/server-frame';

export default async function StudioLayout({ children }: { children: ReactNode }) {
  const frameContext = await readServerFrameContext();
  return <StudioSessionBoundary apiEnabled={readStudioRuntimeConfig().apiEnabled} initialContext={frameContext}>{children}</StudioSessionBoundary>;
}
