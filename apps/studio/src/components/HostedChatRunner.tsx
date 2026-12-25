'use client';

import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createWave5bClient, Wave5bApiError, type PublicLoad } from '../lib/wave5b-api';
import {
  CHAT_ACCEPTED_MESSAGE,
  CHAT_EXPIRED_MESSAGE,
  CHAT_PLACEHOLDER,
  CHAT_SIGNATURE_REQUIRED_MESSAGE,
  CHAT_UNAVAILABLE_MESSAGE,
  createAttemptTracker,
  ensureCsrfToken,
  parseSafeMarkdown,
  readOrCreateSessionId,
  shouldSubmitOnKey,
  type MarkdownInline,
  type PublicChatMeta,
} from '../lib/wave5b-forms';
import '../wave5b.css';
import { PublicBrandHeader } from './PublicBrandHeader';
import { PublicRetry } from './PublicRetry';

export interface ChatMessage {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  failed?: boolean;
}

export interface HostedChatRunnerProps {
  token: string;
  initialLoad?: PublicLoad<PublicChatMeta>;
  initialMessages?: ChatMessage[];
  initialTyping?: boolean;
  client?: ReturnType<typeof createWave5bClient>;
}

function renderInline(parts: MarkdownInline[]): ReactNode[] {
  return parts.map((part, index) => {
    switch (part.kind) {
      case 'bold':
        return <strong key={index}>{part.value}</strong>;
      case 'code':
        return <code key={index}>{part.value}</code>;
      case 'link':
        return (
          <a key={index} href={part.href} target="_blank" rel="noopener noreferrer nofollow">
            {part.value}
          </a>
        );
      default:
        return <span key={index}>{part.value}</span>;
    }
  });
}

export const SafeMarkdown = memo(function SafeMarkdown({ source }: { source: string }) {
  const blocks = useMemo(() => parseSafeMarkdown(source), [source]);
  return (
    <div className="w5b-markdown">
      {blocks.map((block, index) =>
        block.kind === 'list' ? (
          <ul key={index}>
            {block.items.map((item, itemIndex) => (
              <li key={itemIndex}>{renderInline(item)}</li>
            ))}
          </ul>
        ) : (
          <p key={index}>{renderInline(block.inline)}</p>
        ),
      )}
    </div>
  );
});

export function PlainText({ source }: { source: string }) {
  return <p className="w5b-plain">{source}</p>;
}

export function HostedChatRunner({ token, initialLoad, initialMessages, initialTyping, client }: HostedChatRunnerProps) {
  const api = useMemo(() => client ?? createWave5bClient({ csrfToken: () => ensureCsrfToken(document) }), [client]);
  const [load, setLoad] = useState<PublicLoad<PublicChatMeta> | 'loading'>(initialLoad ?? 'loading');
  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages ?? []);
  const [draft, setDraft] = useState('');
  const [typing, setTyping] = useState(initialTyping === true);
  const sessionRef = useRef<string>('');
  const attempts = useRef(createAttemptTracker());
  const nextId = useRef(initialMessages?.length ?? 0);
  const endRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    sessionRef.current = readOrCreateSessionId(typeof window === 'undefined' ? null : window.sessionStorage, token);
  }, [token]);

  useEffect(() => {
    if (initialLoad && loadAttempt === 0) return;
    let active = true;
    void api.loadPublicChat(token).then(result => {
      if (active) setLoad(result);
    });
    return () => {
      active = false;
    };
  }, [api, token, initialLoad, loadAttempt]);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [messages, typing]);

  if (load === 'loading') {
    return (
      <main className="w5b-public" aria-busy="true">
        <p className="w5b-muted" role="status">
          Loading chat
        </p>
      </main>
    );
  }
  if (load.status === 'retry') {
    return (
      <PublicRetry
        onRetry={() => {
          setLoad('loading');
          setLoadAttempt(current => current + 1);
        }}
      />
    );
  }
  if (load.status === 'unavailable') {
    return (
      <main className="w5b-public">
        <section className="w5b-card w5b-center" role="alert">
          <h1 className="w5b-title">{CHAT_UNAVAILABLE_MESSAGE}</h1>
        </section>
      </main>
    );
  }

  const meta = load.meta;
  if (meta.requiresSignature) {
    return (
      <main className="w5b-public">
        <section className="w5b-card w5b-center">
          <PublicBrandHeader brand={meta.brand} />
          <h1 className="w5b-title">{meta.title}</h1>
          <p role="alert">{CHAT_SIGNATURE_REQUIRED_MESSAGE}</p>
        </section>
      </main>
    );
  }
  const speakerName = meta.brand?.name ?? 'Assistant';

  const send = async (): Promise<void> => {
    const text = draft.trim();
    if (!text || typing) return;
    const messageId = attempts.current.idFor(text);
    const userId = nextId.current++;
    setMessages(current => [...current, { id: userId, role: 'user', text }]);
    setDraft('');
    setTyping(true);
    try {
      const result = await api.sendChatMessage(token, sessionRef.current || readOrCreateSessionId(null, token), text, messageId);
      attempts.current.settle();
      const reply = result.reply ?? CHAT_ACCEPTED_MESSAGE;
      setMessages(current => [...current, { id: nextId.current++, role: 'assistant', text: reply }]);
    } catch (error) {
      const message =
        error instanceof Wave5bApiError ? (error.status === 404 ? CHAT_EXPIRED_MESSAGE : error.message) : 'Something went wrong. Please try again.';
      setMessages(current => [...current, { id: nextId.current++, role: 'assistant', text: message, failed: true }]);
      setDraft(current => current || text);
    } finally {
      setTyping(false);
      const active = typeof document === 'undefined' ? null : document.activeElement;
      const hasSelection = typeof window !== 'undefined' && Boolean(window.getSelection?.()?.toString());
      if (!hasSelection && (!active || active === document.body || (active instanceof HTMLButtonElement && active.disabled))) {
        composerRef.current?.focus();
      }
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (shouldSubmitOnKey({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing })) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <main className="w5b-public w5b-chat">
      <section className="w5b-card w5b-chat-shell" aria-label={meta.title}>
        <PublicBrandHeader brand={meta.brand} />
        <h1 className="w5b-title">{meta.title}</h1>
        <div className="w5b-chat-log" role="log" aria-live="polite">
          <div className="w5b-bubble w5b-bubble-assistant">
            <span className="w5b-visually-hidden">{speakerName}: </span>
            <PlainText source={meta.welcomeMessage} />
          </div>
          {messages.map(message => (
            <div
              key={message.id}
              className={`w5b-bubble ${message.role === 'user' ? 'w5b-bubble-user' : 'w5b-bubble-assistant'}${message.failed ? ' w5b-bubble-error' : ''}`}
            >
              <span className="w5b-visually-hidden">{message.role === 'user' ? 'You: ' : `${speakerName}: `}</span>
              {message.role === 'user' ? <PlainText source={message.text} /> : <SafeMarkdown source={message.text} />}
            </div>
          ))}
          {typing && (
            <div className="w5b-bubble w5b-bubble-assistant w5b-typing" role="status" aria-label="Assistant is typing">
              <span className="w5b-dot" />
              <span className="w5b-dot" />
              <span className="w5b-dot" />
            </div>
          )}
          <div ref={endRef} />
        </div>
        <form
          className="w5b-chat-form w5b-composer"
          onSubmit={event => {
            event.preventDefault();
            void send();
          }}
        >
          <label htmlFor="w5b-chat-input" className="w5b-visually-hidden">
            Your message
          </label>
          <textarea
            ref={composerRef}
            id="w5b-chat-input"
            className="w5b-composer-input"
            rows={1}
            maxLength={4000}
            placeholder={CHAT_PLACEHOLDER}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <button type="submit" className="w5b-button w5b-button-customer w5b-composer-send" disabled={typing || draft.trim() === ''}>
            Send
          </button>
        </form>
      </section>
    </main>
  );
}
