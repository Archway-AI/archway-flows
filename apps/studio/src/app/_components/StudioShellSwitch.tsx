'use client';

import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { FlowsAppFrame } from '../../components/FlowsAppFrame';
import { isPublicHostedPath } from '../../lib/public-paths';
import type { ServerFrameContext } from '../../lib/server-frame';

export function StudioShellSwitch({ initialContext, children }: { initialContext: ServerFrameContext; children: ReactNode }) {
  const pathname = usePathname() || '/';
  if (isPublicHostedPath(pathname)) return <>{children}</>;
  return <FlowsAppFrame initialContext={initialContext}>{children}</FlowsAppFrame>;
}
