import { RETRY_DETAIL, RETRY_MESSAGE } from '../lib/wave5b-forms';

export function PublicRetry({ onRetry }: { onRetry: () => void }) {
  return (
    <main className="w5b-public">
      <section className="w5b-card w5b-center" role="alert">
        <h1 className="w5b-title">{RETRY_MESSAGE}</h1>
        <p className="w5b-muted">{RETRY_DETAIL}</p>
        <button type="button" className="w5b-button w5b-button-customer" onClick={onRetry}>
          Try again
        </button>
      </section>
    </main>
  );
}
