'use client';

import { Disclosure, Button } from '@archwayai/ui/ui';
import { Search, TriangleAlert } from 'lucide-react';
import { stepName } from '../../lib/run-words';
import { useFlowsPageHeader } from '../../components/FlowsAppFrame';
import { SlowRetry } from '../../components/SlowRetry';
import Link from 'next/link';
import { FlowsApiError } from '../../lib/api-client';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlowsStudioWorkspace, type StudioQueryState } from '../../components/FlowsStudioWorkspace';
import { useStudioDataSource } from '../../lib/studio-session';
import { applyQueryChange } from '../../lib/workspace-guards';
import type { StudioFlow } from '../../lib/types';

function OpeningTitle({ name }: { name: string }) {
  useFlowsPageHeader(useMemo(() => ({ title: name, back: { label: 'Automations', href: '/' } }), [name]));
  return null;
}

export function StandaloneWorkspace({
  slug,
  apiEnabled = false,
  apiPublicUrl,
  actionLedgerUrl,
  connectConsoleUrl,
}: {
  slug: string;
  apiEnabled?: boolean;
  apiPublicUrl?: string;
  actionLedgerUrl?: string;
  connectConsoleUrl?: string;
}) {
  const dataSource = useStudioDataSource(apiEnabled);
  const [flow, setFlow] = useState<StudioFlow>();
  const [error, setError] = useState<{ message: string; missing: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    let live = true;
    setFlow(undefined);
    setError(undefined);
    dataSource.getFlow(slug).then(
      value => {
        if (live) setFlow(value);
      },
      reason => {
        if (live) {
          const message = reason instanceof Error ? reason.message : 'Unable to load automation';
          setError({ message, missing: reason instanceof FlowsApiError ? reason.status === 404 : !apiEnabled && message === `Flow not found: ${slug}` });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [slug, attempt, dataSource, apiEnabled]);

  const searchRef = useRef(params.toString());
  const paramsKey = params.toString();
  useEffect(() => {
    searchRef.current = paramsKey;
  }, [paramsKey]);

  const handleQueryChange = useCallback(
    (query: Partial<StudioQueryState>) => {
      const next = applyQueryChange(searchRef.current, query);
      searchRef.current = next.toString();
      router.replace(`${pathname}${next.size ? `?${next}` : ''}`, { scroll: false });
    },
    [pathname, router],
  );

  const name = stepName(slug);

  if (error) {
    return (
      <div className="studio-page">
        <OpeningTitle name={name} />
        <div className="opening-status" aria-hidden />
        {error.missing ? <div role="alert" className="grid justify-items-center gap-4 py-24">
          <Search className="rounded bg-ds-subtle p-3" size={40} aria-hidden />
          <h1 className="text-[15px] font-semibold">{name} was not found</h1>
          <p className="text-ds-muted">Check the address or return to your automations.</p>
          <div className="flex items-center gap-2">
          <Button variant="primary" onClick={() => router.push('/')}>Back to Automations</Button>
          <button type="button" className="studio-button" onClick={() => setAttempt(count => count + 1)}>Try again</button>
          </div>
        </div> : <div role="alert" className="runs-notice">
          <TriangleAlert size={16} className="text-ds-danger" aria-hidden />
          <span className="mr-auto">{name} could not be opened. {error.message}</span>
          <button type="button" className="studio-button" onClick={() => setAttempt(count => count + 1)}>Try again</button>
          <Button onClick={() => router.push('/')}>Back to Automations</Button>
        </div>}
        <Disclosure summary="For developers"><p>{slug}</p><p>{error.message}</p></Disclosure>
      </div>
    );
  }

  if (!flow) {
    return (
      <div className="studio-page" aria-busy="true" aria-label="Loading automation">
        <OpeningTitle name={name} />
        <div className="opening-status" aria-hidden />
        <p role="status">Opening {name}…</p>
        <SlowRetry retry={() => setAttempt(current => current + 1)} />
        <div className="studio-skeleton" style={{ height: '55vh' }} />
      </div>
    );
  }

  return (
    <FlowsStudioWorkspace
      initialFlow={flow}
      dataSource={dataSource}
      apiEnabled={apiEnabled}
      apiPublicUrl={apiPublicUrl}
      actionLedgerUrl={actionLedgerUrl}
      connectConsoleUrl={connectConsoleUrl}
      initialQuery={{
        tab: params.get('tab') ?? undefined,
        mode: params.get('mode') ?? undefined,
        run: params.get('run') ?? undefined,
        node: params.get('node') ?? undefined,
      }}
      onQueryChange={handleQueryChange}
      onNavigateToFlow={nextSlug => router.push(`/flows/${encodeURIComponent(nextSlug)}?mode=edit`)}
    />
  );
}
