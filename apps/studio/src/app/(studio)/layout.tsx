import type { ReactNode } from 'react';
import { FlowsAppFrame } from '../../components/FlowsAppFrame';
import { readServerFrameContext } from '../../lib/server-frame';

export default async function StudioLayout({ children }: { children: ReactNode }) {
  const frameContext = await readServerFrameContext();
  return <FlowsAppFrame initialContext={frameContext}>{children}</FlowsAppFrame>;
}
