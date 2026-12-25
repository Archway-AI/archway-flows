import type { Metadata } from 'next';
import '../../../../wave5b.css';
import { HostedFormRunner } from '../../../../components/HostedFormRunner';
import { TOKEN_PATTERN, UNAVAILABLE_MESSAGE } from '../../../../lib/wave5b-forms';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Form',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default async function PublicFormPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!TOKEN_PATTERN.test(token)) {
    return (
      <main className="w5b-public">
        <section className="w5b-card w5b-center" role="alert">
          <h1 className="w5b-title">{UNAVAILABLE_MESSAGE}</h1>
        </section>
      </main>
    );
  }
  return <HostedFormRunner token={token} />;
}
