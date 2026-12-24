'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { FlowsStudioWorkspace, type StudioQueryState } from '../../components/FlowsStudioWorkspace';
import { getStudioDataSource } from '../../lib/studio-data-source';
import type { StudioFlow } from '../../lib/types';

export function StandaloneWorkspace({
  slug,
  apiEnabled = false,
  actionLedgerUrl,
  connectConsoleUrl,
}: {
  slug: string;
  apiEnabled?: boolean;
  actionLedgerUrl?: string;
  connectConsoleUrl?: string;
}) {
  const dataSource = useMemo(() => getStudioDataSource(apiEnabled), [apiEnabled]);
  const [flow, setFlow] = useState<StudioFlow>();
  const [error, setError] = useState<string>();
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
          setError(reason instanceof Error ? reason.message : 'Unable to load flow');
        }
      },
    );
    return () => {
      live = false;
    };
  }, [slug, attempt, dataSource]);

  const handleQueryChange = useCallback(
    (query: Partial<StudioQueryState>) => {
      const next = new URLSearchParams(params.toString());
      for (const [key, value] of Object.entries(query)) {
        if (value) next.set(key, String(value));
        else next.delete(key);
      }
      router.replace(`${pathname}${next.size ? `?${next}` : ''}`, { scroll: false });
    },
    [params, pathname, router],
  );

  if (error) {
    return (
      <div className="studio-page">
        <div role="alert" className="studio-error">
          <p>{error}</p>
          <button
            type="button"
            className="studio-button"
            onClick={() => setAttempt(count => count + 1)}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (!flow) {
    return (
      <div className="studio-page" aria-busy="true" aria-label="Loading flow">
        <div className="studio-skeleton" />
        <div className="studio-skeleton" />
      </div>
    );
  }

  return (
    <FlowsStudioWorkspace
      initialFlow={flow}
      dataSource={dataSource}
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
