'use client';

import { TriangleAlert } from 'lucide-react';
import { SlowRetry } from '../../components/SlowRetry';
import { usePathname, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

export type Resource<T> =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; data: T };

export function useResource<T>(load: () => Promise<T>) {
  const [value, setValue] = useState<Resource<T>>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const asked = useRef<() => Promise<T>>(undefined);

  useEffect(() => {
    let live = true;
    // Asking the same thing again keeps the answer on screen until the new one is here.
    const again = asked.current === load;
    asked.current = load;
    setValue(current => (again && current.state === 'ready' ? current : { state: 'loading' }));
    load().then(
      data => {
        if (live) setValue({ state: 'ready', data });
      },
      error => {
        if (live) {
          setValue({
            state: 'error',
            message: error instanceof Error ? error.message : 'Unable to load data',
          });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [load, attempt]);

  return [value, () => setAttempt(count => count + 1)] as const;
}

export function ResourceView<T>({
  value,
  retry,
  failure,
  children,
}: {
  value: Resource<T>;
  retry: () => void;
  failure?: string;
  children: (data: T) => ReactNode;
}) {
  if (value.state === 'loading') {
    return (
      <>
        <SlowRetry retry={retry} />
        <div aria-busy="true" aria-label="Loading" className="studio-loading-rows">
          <div /><div />
          <div /><div />
          <div /><div />
        </div>
      </>
    );
  }
  if (value.state === 'error') {
    return (
      <div className="runs-notice" role="alert">
        <TriangleAlert size={16} className="text-ds-danger" aria-hidden />
        <span className="mr-auto">{failure} {value.message}</span>
        <button type="button" className="studio-button" onClick={retry}>
          Try again
        </button>
      </div>
    );
  }
  return children(value.data);
}

export function useUrlFilters() {
  const search = useSearchParams();
  const pathname = usePathname();

  function setParam(updates: Record<string, string>) {
    const params = new URLSearchParams(search.toString());
    for (const [key, value] of Object.entries(updates)) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    // Not router.replace: that reads the page from the server again on every change.
    window.history.replaceState(null, '', `${pathname}${params.size ? `?${params}` : ''}`);
  }

  return { search, setParam };
}
