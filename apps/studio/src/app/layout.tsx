import type { Metadata } from 'next';
import { Geist_Mono, Instrument_Sans } from 'next/font/google';
import type { ReactNode } from 'react';
import { FlowsAppFrame } from '../components/FlowsAppFrame';
import { readServerFrameContext } from '../lib/server-frame';
import './globals.css';

const sans = Instrument_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-instrument-sans',
  display: 'swap',
});
const mono = Geist_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-geist-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'Automations | Archway',
  description: 'Design, test, and inspect durable Archway automations.',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const frameContext = await readServerFrameContext();
  return (
    <html
      lang="en"
      data-ds-surface="app"
      data-ds-theme="archway"
      data-ds-preset="teal"
      data-ds-mode="light"
      className={`${sans.variable} ${mono.variable}`}
    >
      <body>
        <FlowsAppFrame initialContext={frameContext}>{children}</FlowsAppFrame>
      </body>
    </html>
  );
}
