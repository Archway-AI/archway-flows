import { Suspense } from 'react';
import { RunsDirectory } from '../_components/DirectoryPages';
import { readStudioRuntimeConfig } from '../../lib/runtime-config';

export const dynamic = 'force-dynamic';

export default function Page() {
  const runtime = readStudioRuntimeConfig();
  return (
    <Suspense fallback={<main className="studio-page">Loading runs</main>}>
      <RunsDirectory apiEnabled={runtime.apiEnabled} actionLedgerUrl={runtime.actionLedgerUrl} />
    </Suspense>
  );
}
