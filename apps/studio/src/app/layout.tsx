import type { Metadata } from 'next';
import { Geist_Mono, Instrument_Sans } from 'next/font/google';
import type { ReactNode } from 'react';
import { StudioNav } from '../components/StudioNav';
import './globals.css';

const sans = Instrument_Sans({ subsets: ['latin'], weight: ['400', '500', '600', '700'], variable: '--font-instrument-sans', display: 'swap' });
const mono = Geist_Mono({ subsets: ['latin'], weight: ['400', '500', '600'], variable: '--font-geist-mono', display: 'swap' });
export const metadata: Metadata = { title: 'Flows Studio | Archway', description: 'Design and inspect Archway workflows.' };
export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en" data-ds-surface="app" data-ds-theme="archway" data-ds-preset="ink" data-ds-mode="light" className={`${sans.variable} ${mono.variable}`}><body><div className="studio-shell"><StudioNav />{children}</div></body></html>;
}
