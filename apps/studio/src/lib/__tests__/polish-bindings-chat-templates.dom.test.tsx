import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectBindingCards } from '../../components/ConnectBindingCards';
import { HostedChatRunner } from '../../components/HostedChatRunner';
import type { ConnectBinding } from '../connect-bindings';
import type { createWave5bClient } from '../wave5b-api';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let active: { root: Root; host: HTMLElement } | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  if (active) {
    const current = active;
    active = null;
    await act(async () => current.root.unmount());
    current.host.remove();
  }
});

function renderDom(element: React.ReactNode): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  active = { root, host };
  act(() => {
    root.render(element);
  });
  return host;
}

function binding(slug: string, name: string): ConnectBinding {
  return {
    profileSlug: slug,
    displayName: name,
    url: `https://${slug}.example.com/mcp`,
    authKind: 'header_ref',
    credentialRef: `connect:${slug}/token`,
    enabled: true,
    status: 'connected',
  };
}

function buttonByText(host: ParentNode, text: string): HTMLButtonElement {
  const match = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
    btn => (btn.textContent ?? '').trim() === text,
  );
  if (!match) throw new Error(`Missing button ${text}`);
  return match;
}

describe('ConnectBindingCards and HostedChatRunner polish', () => {
  it('links display name, URL, and credential errors with aria-describedby', () => {
    const host = renderDom(
      <ConnectBindingCards
        initialBindings={[]}
        initialEditor={{
          mode: 'add',
          draft: { profileSlug: '', displayName: '', url: 'http://bad', authKind: 'header_ref', credentialRef: 'raw' },
          errors: {
            profileSlug: 'Bad slug',
            displayName: 'Name required',
            url: 'HTTPS required',
            credentialRef: 'Use $secretRef',
          },
        }}
      />,
    );
    expect(host.querySelector('#w5b-binding-name')?.getAttribute('aria-describedby')).toBe('w5b-binding-name-error');
    expect(host.querySelector('#w5b-binding-name-error')?.textContent).toBe('Name required');
    expect(host.querySelector('#w5b-binding-url')?.getAttribute('aria-describedby')).toBe('w5b-binding-url-error');
    expect(host.querySelector('#w5b-binding-url-error')?.textContent).toBe('HTTPS required');
    expect(host.querySelector('#w5b-binding-ref')?.getAttribute('aria-describedby')).toBe('w5b-binding-ref-error');
    expect(host.querySelector('#w5b-binding-ref-error')?.textContent).toBe('Use $secretRef');
  });

  it('guards delete, toggle, and concurrent test actions against double clicks and state overwrites', async () => {
    let finishDelete: (() => void) | null = null;
    let finishToggle: ((b: ConnectBinding) => void) | null = null;
    const testResolvers = new Map<string, (res: { ok: boolean; status: 'connected' }) => void>();
    const deleteBinding = vi.fn(() => new Promise<void>(resolve => { finishDelete = resolve; }));
    const putBinding = vi.fn(() => new Promise<ConnectBinding>(resolve => { finishToggle = resolve; }));
    const testBinding = vi.fn((slug: string) => new Promise<{ ok: boolean; status: 'connected' }>(resolve => {
      testResolvers.set(slug, resolve);
    }));
    const client = {
      listBindings: vi.fn(async () => []),
      putBinding,
      deleteBinding,
      testBinding,
    } as unknown as ReturnType<typeof createWave5bClient>;

    const host = renderDom(
      <ConnectBindingCards
        client={client}
        initialBindings={[binding('alpha', 'Alpha'), binding('beta', 'Beta')]}
      />,
    );

    const testButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).filter(b => b.textContent === 'Test connection');
    await act(async () => {
      testButtons[0]!.click();
      testButtons[1]!.click();
    });
    expect(testBinding).toHaveBeenCalledTimes(2);
    expect(testButtons[0]!.disabled).toBe(true);
    expect(testButtons[1]!.disabled).toBe(true);
    await act(async () => {
      testResolvers.get('alpha')!({ ok: true, status: 'connected' });
    });
    expect(testButtons[0]!.disabled).toBe(false);
    expect(testButtons[1]!.disabled).toBe(true);
    await act(async () => {
      testResolvers.get('beta')!({ ok: true, status: 'connected' });
    });
    expect(testButtons[1]!.disabled).toBe(false);

    const disableButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).filter(b => b.textContent === 'Disable');
    await act(async () => {
      disableButtons[0]!.click();
    });
    expect(putBinding).toHaveBeenCalledTimes(1);
    const enableBtn = buttonByText(host, 'Enable');
    expect(enableBtn.disabled).toBe(true);
    await act(async () => {
      enableBtn.click();
    });
    expect(putBinding).toHaveBeenCalledTimes(1);
    await act(async () => {
      finishToggle!({ ...binding('alpha', 'Alpha'), enabled: false });
    });
    expect(buttonByText(host, 'Enable').disabled).toBe(false);

    const deleteButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).filter(b => b.textContent === 'Delete');
    await act(async () => {
      deleteButtons[0]!.click();
    });
    const confirmBtn = buttonByText(host, 'Confirm delete');
    await act(async () => {
      confirmBtn.click();
    });
    expect(deleteBinding).toHaveBeenCalledTimes(1);
    expect(confirmBtn.textContent).toBe('Deleting…');
    expect(confirmBtn.disabled).toBe(true);
    await act(async () => {
      confirmBtn.click();
    });
    expect(deleteBinding).toHaveBeenCalledTimes(1);
    await act(async () => {
      finishDelete!();
    });
    expect(host.textContent).not.toContain('Alpha');
  });

  it('returns focus to the chat composer after sending a message via the Send button', async () => {
    let finishSend: ((res: { reply: string }) => void) | null = null;
    const sendChatMessage = vi.fn(() => new Promise<{ reply: string }>(resolve => { finishSend = resolve; }));
    const client = {
      sendChatMessage,
    } as unknown as ReturnType<typeof createWave5bClient>;
    const host = renderDom(
      <HostedChatRunner
        token="tok_chat_focus"
        client={client}
        initialLoad={{ status: 'ready', meta: { title: 'Support', welcomeMessage: 'Hi!' } }}
      />,
    );
    const input = host.querySelector<HTMLTextAreaElement>('#w5b-chat-input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, 'Where is my order?');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = buttonByText(host, 'Send');
    sendBtn.focus();
    await act(async () => {
      sendBtn.click();
    });
    await act(async () => {
      finishSend!({ reply: 'On the way.' });
    });
    expect(document.activeElement).toBe(input);
  });
});
