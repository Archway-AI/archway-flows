import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowTemplateDescriptor } from '@archwayai/flows-extensions';

const routerPush = vi.fn();
const mockDataSource = {
  listFlowSummaries: vi.fn(async () => []),
  createFlowFromTemplate: vi.fn(),
};

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: routerPush }),
  usePathname: () => '/templates',
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('../studio-data-source', () => ({
  getStudioDataSource: () => mockDataSource,
}));

import { TemplateRows } from '../../app/_components/TemplatesPage';
import { ConnectBindingCards } from '../../components/ConnectBindingCards';
import { HostedChatRunner } from '../../components/HostedChatRunner';
import type { ConnectBinding } from '../connect-bindings';
import { createWave5bClient, Wave5bApiError } from '../wave5b-api';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let active: { root: Root; host: HTMLElement } | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  routerPush.mockReset();
  mockDataSource.listFlowSummaries.mockReset();
  mockDataSource.listFlowSummaries.mockResolvedValue([]);
  mockDataSource.createFlowFromTemplate.mockReset();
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

describe('ConnectBindingCards, HostedChatRunner, and TemplatesPage polish', () => {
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

  it('guards delete, toggle, and concurrent tests while keeping switch focus via aria-disabled', async () => {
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
    const alphaToggle = disableButtons[0]!;
    alphaToggle.focus();
    await act(async () => {
      alphaToggle.click();
    });
    expect(putBinding).toHaveBeenCalledTimes(1);
    expect(alphaToggle.disabled).toBe(false);
    expect(alphaToggle.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(alphaToggle);
    await act(async () => {
      alphaToggle.click();
    });
    expect(putBinding).toHaveBeenCalledTimes(1);
    await act(async () => {
      finishToggle!({ ...binding('alpha', 'Alpha'), enabled: false });
    });
    expect(alphaToggle.getAttribute('aria-disabled')).toBeNull();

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

  it('keeps errors scoped per card when another card succeeds', async () => {
    const deleteBinding = vi.fn(async () => {
      throw new Wave5bApiError('Delete refused on alpha', 500);
    });
    const putBinding = vi.fn(async (draft: { profileSlug: string }, enabled: boolean) => ({
      ...binding(draft.profileSlug, 'Beta'),
      enabled,
    }));
    const client = {
      listBindings: vi.fn(async () => []),
      putBinding,
      deleteBinding,
      testBinding: vi.fn(),
    } as unknown as ReturnType<typeof createWave5bClient>;

    const host = renderDom(
      <ConnectBindingCards
        client={client}
        initialBindings={[binding('alpha', 'Alpha'), binding('beta', 'Beta')]}
      />,
    );

    const cards = Array.from(host.querySelectorAll<HTMLLIElement>('.w5b-binding'));
    await act(async () => {
      buttonByText(cards[0]!, 'Delete').click();
    });
    await act(async () => {
      buttonByText(cards[0]!, 'Confirm delete').click();
    });
    expect(cards[0]!.textContent).toContain('Delete refused on alpha');
    expect(cards[1]!.textContent).not.toContain('Delete refused on alpha');

    await act(async () => {
      buttonByText(cards[1]!, 'Disable').click();
    });
    expect(cards[0]!.textContent).toContain('Delete refused on alpha');
  });

  it('locks duplicate saves, allows closing the save modal while waiting, and times out stalled requests', async () => {
    let finishSave: ((b: ConnectBinding) => void) | null = null;
    const putBinding = vi.fn(() => new Promise<ConnectBinding>(resolve => { finishSave = resolve; }));
    const client = {
      listBindings: vi.fn(async () => []),
      putBinding,
      deleteBinding: vi.fn(),
      testBinding: vi.fn(),
    } as unknown as ReturnType<typeof createWave5bClient>;

    const host = renderDom(
      <ConnectBindingCards
        client={client}
        initialBindings={[]}
        initialEditor={{
          mode: 'add',
          draft: {
            profileSlug: 'crm-new',
            displayName: 'CRM',
            url: 'https://crm.example.com/mcp',
            authKind: 'console_oauth',
            credentialRef: '',
          },
        }}
      />,
    );

    const form = host.querySelector<HTMLFormElement>('form.w5b-modal')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(putBinding).toHaveBeenCalledTimes(1);

    const cancelBtn = buttonByText(host, 'Cancel');
    expect(cancelBtn.disabled).toBe(false);
    await act(async () => {
      cancelBtn.click();
    });
    expect(host.querySelector('form.w5b-modal')).toBeNull();

    await act(async () => {
      finishSave!(binding('crm-new', 'CRM'));
    });
    expect(host.textContent).toContain('CRM');

    const hangingClient = createWave5bClient({
      timeoutMs: 25,
      fetch: (() => new Promise<Response>(() => {})) as unknown as typeof fetch,
    });
    await expect(hangingClient.listBindings()).rejects.toMatchObject({ status: 408 });
  });

  it('returns focus to the chat composer after Send unless text is selected', async () => {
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

    await act(async () => {
      setter.call(input, 'Thanks');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn2 = buttonByText(host, 'Send');
    sendBtn2.focus();
    const selectionSpy = vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => 'On the way.' } as Selection);
    await act(async () => {
      sendBtn2.click();
    });
    await act(async () => {
      finishSend!({ reply: 'Anytime.' });
    });
    expect(document.activeElement).not.toBe(input);
    selectionSpy.mockRestore();
  });

  it('shows Creating and updates the spoken button label while a template copy is running', async () => {
    let finishCreate: ((flow: { slug: string }) => void) | null = null;
    mockDataSource.createFlowFromTemplate.mockImplementation(
      () => new Promise<{ slug: string }>(resolve => { finishCreate = resolve; }),
    );
    const templates = [
      {
        slug: 'vip-hold',
        title: 'VIP hold',
        description: 'Hold big orders',
        apps: ['shopify'],
        definition: { nodes: [] },
      },
    ] as unknown as FlowTemplateDescriptor[];

    const host = renderDom(
      <TemplateRows templates={templates} apiEnabled canCreate heading="h2" />,
    );
    const btn = buttonByText(host, 'Use template');
    expect(btn.getAttribute('aria-label')).toBe('Use template: VIP hold');

    await act(async () => {
      btn.click();
    });
    expect(btn.textContent).toBe('Creating…');
    expect(btn.getAttribute('aria-label')).toBe('Creating VIP hold');
    expect(btn.disabled).toBe(true);

    await act(async () => {
      finishCreate!({ slug: 'vip-hold-copy' });
    });
    expect(routerPush).toHaveBeenCalledWith('/flows/vip-hold-copy?mode=edit');
  });
});
