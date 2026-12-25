'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlowsStudioWorkspace, type StudioQueryState } from '../../components/FlowsStudioWorkspace';
import { getStudioDataSource } from '../../lib/studio-data-source';
import { applyQueryChange } from '../../lib/workspace-guards';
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
          setError(reason instanceof Error ? reason.message : 'Unable to load automation');
        }
      },
    );
    return () => {
      live = false;
    };
  }, [slug, attempt, dataSource]);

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
      <div className="studio-page" aria-busy="true" aria-label="Loading automation">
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
