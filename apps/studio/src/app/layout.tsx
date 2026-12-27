import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'Automations | Archway',
  description: 'Design, test, and inspect durable Archway automations.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="en"
      data-ds-surface="app"
      data-ds-theme="archway"
      data-ds-preset="ink"
      data-ds-mode="light"
    >
      <body>{children}</body>
    </html>
  );
}
