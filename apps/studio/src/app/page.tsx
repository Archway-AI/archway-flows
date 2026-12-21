import { Suspense } from 'react';
import { FlowsDirectory } from './_components/DirectoryPages';
import { readStudioRuntimeConfig } from '../lib/runtime-config';

export const dynamic = 'force-dynamic';

export default function Page() {
  const { apiEnabled } = readStudioRuntimeConfig();
  return (
    <Suspense fallback={<main className="studio-page">Loading flows</main>}>
      <FlowsDirectory apiEnabled={apiEnabled} />
    </Suspense>
  );
}
