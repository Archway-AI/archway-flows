'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { FlowsStudioWorkspace, type StudioQueryState } from '../../components/FlowsStudioWorkspace';
import { standaloneDataSource } from '../../lib/standalone-catalog';
import type { StudioFlow } from '../../lib/types';

export function StandaloneWorkspace({ slug }: { slug: string }) {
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
    standaloneDataSource.getFlow(slug).then(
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
  }, [slug, attempt]);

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
      <main className="studio-page">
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
      </main>
    );
  }

  if (!flow) {
    return (
      <main className="studio-page" aria-busy="true" aria-label="Loading flow">
        <div className="studio-skeleton" />
        <div className="studio-skeleton" />
      </main>
    );
  }

  return (
    <FlowsStudioWorkspace
      initialFlow={flow}
      dataSource={standaloneDataSource}
      actionLedgerUrl={process.env.NEXT_PUBLIC_ACTION_LEDGER_URL}
      connectConsoleUrl={process.env.NEXT_PUBLIC_CONNECT_CONSOLE_URL}
      initialQuery={{
        tab: params.get('tab') ?? undefined,
        mode: params.get('mode') ?? undefined,
        run: params.get('run') ?? undefined,
        node: params.get('node') ?? undefined,
      }}
      onQueryChange={handleQueryChange}
    />
  );
}
