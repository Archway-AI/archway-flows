import { Suspense } from 'react';
import { StandaloneWorkspace } from '../../_components/StandaloneWorkspace';
import { readStudioRuntimeConfig } from '../../../lib/runtime-config';

export const dynamic = 'force-dynamic';

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const runtime = readStudioRuntimeConfig();
  return (
    <Suspense fallback={<main className="studio-page">Loading flow</main>}>
      <StandaloneWorkspace
        slug={slug}
        apiEnabled={runtime.apiEnabled}
        actionLedgerUrl={runtime.actionLedgerUrl}
        connectConsoleUrl={runtime.connectConsoleUrl}
      />
    </Suspense>
  );
}
