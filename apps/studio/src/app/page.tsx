import { Suspense } from 'react';
import { FlowsDirectory } from './_components/DirectoryPages';
export default function Page() { return <Suspense fallback={<main className="studio-page">Loading flows…</main>}><FlowsDirectory /></Suspense>; }
