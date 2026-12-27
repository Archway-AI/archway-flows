'use client';

import { useEffect, type ReactNode } from 'react';
import '../../wave5b.css';

export default function PublicLayout({ children }: { children: ReactNode }) {
  useEffect(() => {
    const root = document.documentElement;
    const previous = root.dataset.dsMode;
    const scheme = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => { root.dataset.dsMode = scheme.matches ? 'dark' : 'light'; };
    sync();
    scheme.addEventListener('change', sync);
    return () => {
      scheme.removeEventListener('change', sync);
      root.dataset.dsMode = previous ?? 'light';
    };
  }, []);
  return <>{children}</>;
}
