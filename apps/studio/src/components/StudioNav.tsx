'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ArchwayMark } from '@archwayai/ui/brand';
import { Moon, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';

const links = [
  { href: '/', label: 'Flows' },
  { href: '/runs', label: 'Runs' },
  { href: '/extensions', label: 'Extensions' },
];

export function StudioNav({ embedded = false }: { embedded?: boolean }) {
  const pathname = usePathname();
  const [mode, setMode] = useState<'light' | 'dark'>('light');

  useEffect(() => {
    const saved = sessionStorage.getItem('flows-studio-mode');
    if (saved === 'light' || saved === 'dark') {
      setMode(saved);
      document.documentElement.dataset.dsMode = saved;
    }
  }, []);

  function toggleMode() {
    const next = mode === 'light' ? 'dark' : 'light';
    setMode(next);
    document.documentElement.dataset.dsMode = next;
    sessionStorage.setItem('flows-studio-mode', next);
  }

  return (
    <header className="studio-nav">
      <Link href="/" className="studio-brand">
        <span aria-hidden="true">
          <ArchwayMark size={22} />
        </span>
        <strong>Flows Studio</strong>
      </Link>
      <nav aria-label="Primary navigation" className="studio-nav-links">
        {links.map(({ href, label }) => {
          const active =
            href === '/'
              ? pathname === '/' || pathname.startsWith('/flows/')
              : pathname.startsWith(href);
          return (
            <Link
              key={href}
              href={href}
              aria-current={active ? 'page' : undefined}
            >
              {label}
            </Link>
          );
        })}
      </nav>
      <div className="studio-nav-end">
        <span className="studio-env-badge">{embedded ? 'Console' : 'Standalone'}</span>
        <button
          type="button"
          className="studio-icon-button"
          aria-label={mode === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
          onClick={toggleMode}
        >
          {mode === 'light' ? (
            <Moon size={16} aria-hidden="true" />
          ) : (
            <Sun size={16} aria-hidden="true" />
          )}
        </button>
      </div>
    </header>
  );
}
