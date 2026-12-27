import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectBindingCards } from '../../components/ConnectBindingCards';
import { HostedFormRunner } from '../../components/HostedFormRunner';
import { emptyBindingDraft } from '../connect-bindings';
import { createWave5bClient } from '../wave5b-api';
import { normalizeFormMeta, type PublicFormMeta } from '../wave5b-forms';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let active: { root: Root; host: HTMLElement } | null = null;

afterEach(async () => {
  if (active) {
    const current = active;
    active = null;
    await act(async () => current.root.unmount());
    current.host.remove();
  }
});

describe('HostedFormRunner focus management in DOM', () => {
  const meta = normalizeFormMeta({
    title: 'Back in stock',
    fields: [
      { name: 'name', label: 'Name', type: 'text', required: false },
      { name: 'email', label: 'Email', type: 'email', required: true },
    ],
  }) as PublicFormMeta;

  it('moves focus to the first invalid field on client validation failure and to the alert on server failure', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    active = { root, host };

    const client = createWave5bClient({
      fetch: (async () =>
        new Response(JSON.stringify({ message: 'Server unavailable right now.' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    });

    await act(async () => {
      root.render(
        <HostedFormRunner
          token="tok_abcdefgh"
          initialLoad={{ status: 'ready', meta }}
          client={client}
        />,
      );
    });

    const form = host.querySelector('form')!;
    expect(form).not.toBeNull();

    // 1. Submit with missing required email -> focus moves to #w5b-form-email
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(document.activeElement?.id).toBe('w5b-form-email');
    expect(host.querySelector('#w5b-form-email-error')?.getAttribute('role')).toBe('alert');

    // 2. Fill valid email and submit against failing server -> focus moves to failure alert
    const emailInput = host.querySelector('#w5b-form-email') as HTMLInputElement;
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      valueSetter.call(emailInput, 'ada@example.com');
      emailInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    const failureEl = host.querySelector('p.w5b-error[role="alert"]');
    expect(failureEl).not.toBeNull();
    expect(failureEl?.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(failureEl);
  });
});

describe('ConnectBindingCards dialog focus and Escape handling in DOM', () => {
  it('uses the shared panel in the binding editor so Escape closes the modal and restores focus', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    active = { root, host };

    const trigger = document.createElement('button');
    trigger.textContent = 'External trigger';
    document.body.appendChild(trigger);
    trigger.focus();

    const client = createWave5bClient({
      fetch: vi.fn(async () => new Response('[]', { status: 200 })) as unknown as typeof fetch,
    });

    await act(async () => {
      root.render(
        <ConnectBindingCards
          client={client}
          initialBindings={[]}
          initialEditor={{ mode: 'add', draft: emptyBindingDraft() }}
        />,
      );
    });

    const dialogForm = document.querySelector('[role="dialog"]');
    expect(dialogForm).not.toBeNull();
    expect(dialogForm?.contains(document.activeElement)).toBe(true);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});

it('starts a new outside tool with sign-in managed in Connected accounts', () => {
  expect(emptyBindingDraft().authKind).toBe('connect_managed');
});
