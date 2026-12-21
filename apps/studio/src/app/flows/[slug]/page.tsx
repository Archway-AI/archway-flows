import { Suspense } from 'react';
import { StandaloneWorkspace } from '../../_components/StandaloneWorkspace';
export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <Suspense fallback={<main className="studio-page">Loading flow…</main>}><StandaloneWorkspace slug={slug} /></Suspense>;
}
