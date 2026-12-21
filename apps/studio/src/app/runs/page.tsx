import { Suspense } from 'react';
import { RunsDirectory } from '../_components/DirectoryPages';

export default function Page() {
  return (
    <Suspense fallback={<main className="studio-page">Loading runs</main>}>
      <RunsDirectory actionLedgerUrl={process.env.NEXT_PUBLIC_ACTION_LEDGER_URL} />
    </Suspense>
  );
}
