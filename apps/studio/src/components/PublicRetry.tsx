import { TriangleAlert } from 'lucide-react';
import { RETRY_MESSAGE } from '../lib/wave5b-forms';

export function UnavailableComposer() {
  return <div className="w5b-composer w5b-unavailable-composer">
    <input className="w5b-composer-input" aria-label="Message" placeholder="Type your message" disabled />
    <button className="w5b-button w5b-button-customer w5b-composer-send" type="button" disabled>Send</button>
  </div>;
}

export function PublicRetry({ onRetry, chat }: { chat?: boolean; onRetry: () => void }) {
  return (
    <main className={chat ? "w5b-public w5b-chat" : "w5b-public"}>
      <section className={chat ? "w5b-card w5b-chat-shell" : "w5b-card"}>
        <h1 className="w5b-title">{chat ? 'Chat' : 'Form'}</h1>
        <div className="flex items-center gap-2 w5b-muted" role="alert">
          <TriangleAlert size={16} aria-hidden />{RETRY_MESSAGE}
          <button type="button" className="w5b-button ml-auto" onClick={onRetry}>
          Try again
          </button>
        </div>
        {chat && <UnavailableComposer />}
      </section>
    </main>
  );
}
