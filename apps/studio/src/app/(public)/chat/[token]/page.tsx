import type { Metadata } from 'next';
import '../../../../wave5b.css';
import { HostedChatRunner } from '../../../../components/HostedChatRunner';
import { CHAT_UNAVAILABLE_MESSAGE, TOKEN_PATTERN } from '../../../../lib/wave5b-forms';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Chat',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default async function PublicChatPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!TOKEN_PATTERN.test(token)) {
    return (
      <main className="w5b-public">
        <section className="w5b-card w5b-center" role="alert">
          <h1 className="w5b-title">{CHAT_UNAVAILABLE_MESSAGE}</h1>
        </section>
      </main>
    );
  }
  return <HostedChatRunner token={token} />;
}
