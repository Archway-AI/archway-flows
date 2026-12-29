import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowTemplateDescriptor } from '@archwayai/flows-extensions';

vi.mock('../../components/EditorSelect', { spy: true });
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
import { EditorSelect } from '../../components/EditorSelect';
import { DUPLICATE_SLUG_MESSAGE, validateBindingDraft, type ConnectBinding } from '../connect-bindings';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createWave5bClient, DEFAULT_WAVE5B_TIMEOUT_MS, safeErrorMessage, Wave5bApiError } from '../wave5b-api';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let active: { root: Root; host: HTMLElement } | null = null;

afterEach(async () => {
  vi.useRealTimers();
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
  it('renders the editor with inline validation errors', () => {
    vi.mocked(EditorSelect).mockClear();
    const draft = { ...binding('alpha', 'Alpha'), credentialRef: '', url: 'http://x.test' };
    renderDom(<ConnectBindingCards initialBindings={[]}
      initialEditor={{ mode: 'add', draft, errors: validateBindingDraft(draft) }} />);
    const panel = document.querySelector('[role=dialog]')!;
    expect(panel.querySelector('label')?.textContent).toBe('Name');
    expect(panel.querySelector('#w5b-binding-slug')?.closest('details')?.open).toBe(true);
    expect(panel.querySelector('label[for=w5b-binding-url]')?.textContent).toBe('Server address');
    expect(panel.textContent).toContain('URL must use HTTPS');
    expect(panel.querySelector('#w5b-binding-ref')?.getAttribute('placeholder')).toBe('connect:profile/key');
    const labels = vi.mocked(EditorSelect).mock.calls.flatMap(([props]) => props.options.map(option => option.label));
    expect(labels).toContain('Console sign-in');
    expect(labels).toContain('Saved credential');
  });

  it('shows the duplicate slug error inline next to the slug field', () => {
    const existing = binding('alpha', 'Alpha');
    renderDom(<ConnectBindingCards initialBindings={[existing]}
      initialEditor={{ mode: 'add', draft: { ...existing, credentialRef: 'connect:alpha/token' }, errors: { profileSlug: DUPLICATE_SLUG_MESSAGE } }} />);
    const panel = document.querySelector('[role=dialog]')!;
    expect(panel.querySelector('#w5b-binding-slug')?.getAttribute('aria-describedby')).toBe('w5b-binding-slug-error');
    expect(panel.querySelector('#w5b-binding-slug-error.w5b-error[role=alert]')?.textContent).toBe(DUPLICATE_SLUG_MESSAGE);
  });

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
    expect(document.querySelector('#w5b-binding-name')?.getAttribute('aria-describedby')).toBe('w5b-binding-name-error');
    expect(document.querySelector('#w5b-binding-name-error')?.textContent).toBe('Name required');
    expect(document.querySelector('#w5b-binding-url')?.getAttribute('aria-describedby')).toBe('w5b-binding-url-error');
    expect(document.querySelector('#w5b-binding-url-error')?.textContent).toBe('HTTPS required');
    expect(document.querySelector('#w5b-binding-ref')?.getAttribute('aria-describedby')).toBe('w5b-binding-ref-error');
    expect(document.querySelector('#w5b-binding-ref-error')?.textContent).toBe('Use $secretRef');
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
    const confirmBtn = buttonByText(host, 'Delete');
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
      buttonByText(cards[0]!, 'Delete').click();
    });
    expect(host.querySelector('.runs-notice[role=alert]')?.textContent).toContain('Alpha could not be deleted. Delete refused on alpha');
    expect(cards[1]!.textContent).not.toContain('Delete refused on alpha');

    await act(async () => {
      buttonByText(cards[1]!, 'Disable').click();
    });
    expect(host.querySelector('.runs-notice[role=alert]')?.textContent).toContain('Alpha could not be deleted. Delete refused on alpha');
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

    const form = document.querySelector<HTMLFormElement>('form.w5b-modal')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(putBinding).toHaveBeenCalledTimes(1);

    const cancelBtn = buttonByText(document.querySelector('form.w5b-modal')!, 'Cancel');
    expect(cancelBtn.disabled).toBe(false);
    await act(async () => {
      cancelBtn.click();
    });
    expect(document.querySelector('form.w5b-modal')).toBeNull();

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

  it('waits past 20 s for slow answers under the default client timeout and aborts at 45 s', async () => {
    vi.useFakeTimers();
    expect(DEFAULT_WAVE5B_TIMEOUT_MS).toBe(45_000);
    const slowClient = createWave5bClient({
      fetch: ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(new Response(JSON.stringify({ ok: true, reply: 'Delayed answer.' }), { status: 200 }));
          }, 20_000);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        })) as typeof fetch,
    });

    const slowPromise = slowClient.sendChatMessage('tok_slow', 'sess_slow', 'Hello', 'msg_slow');
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(slowPromise).resolves.toEqual({ reply: 'Delayed answer.' });

    const hangingClient = createWave5bClient({
      fetch: ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        })) as typeof fetch,
    });
    const hangingPromise = hangingClient.testBinding('inventory');
    const caught = hangingPromise.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(44_999);
    let settled = false;
    void hangingPromise.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(caught).resolves.toMatchObject({ status: 408 });
  });

  it('shows save failure on the card or above the list after the editor closes', async () => {
    let failEdit: ((err: unknown) => void) | null = null;
    const putBinding = vi.fn(() => new Promise<ConnectBinding>((_resolve, reject) => { failEdit = reject; }));
    const client = {
      putBinding,
      listBindings: vi.fn(async () => [binding('alpha', 'Alpha')]),
    } as unknown as ReturnType<typeof createWave5bClient>;

    const host = renderDom(
      <ConnectBindingCards
        client={client}
        initialBindings={[binding('alpha', 'Alpha')]}
        initialEditor={{
          mode: 'edit',
          draft: {
            profileSlug: 'alpha',
            displayName: 'Alpha Updated',
            url: 'https://alpha.example.com/mcp',
            authKind: 'console_oauth',
            credentialRef: '',
          },
        }}
      />,
    );

    const form = document.querySelector<HTMLFormElement>('form.w5b-modal')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      buttonByText(document.querySelector('form.w5b-modal')!, 'Cancel').click();
    });
    expect(document.querySelector('form.w5b-modal')).toBeNull();
    await act(async () => {
      failEdit!(new Wave5bApiError('Could not save Alpha.', 500));
    });
    const card = host.querySelector('li.w5b-binding')!;
    expect(card.textContent).toContain('Could not save Alpha.');

    let failAdd: ((err: unknown) => void) | null = null;
    putBinding.mockImplementationOnce(() => new Promise<ConnectBinding>((_resolve, reject) => { failAdd = reject; }));
    await act(async () => {
      buttonByText(host, 'Add outside tool').click();
    });
    const addForm = document.querySelector<HTMLFormElement>('form.w5b-modal')!;
    const setInput = (id: string, val: string) => {
      const el = addForm.querySelector<HTMLInputElement>(`#${id}`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => {
      setInput('w5b-binding-slug', 'beta-new');
      setInput('w5b-binding-name', 'Beta New');
      setInput('w5b-binding-url', 'https://beta.example.com/mcp');
    });
    await act(async () => {
      addForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      buttonByText(document.querySelector('form.w5b-modal')!, 'Cancel').click();
    });
    await act(async () => {
      failAdd!(new Wave5bApiError('Could not add Beta.', 500));
    });
    const topAlerts = Array.from(host.querySelectorAll('section.w5b-card > p.w5b-error[role="alert"]'));
    expect(topAlerts.map(el => el.textContent)).toContain('Could not add Beta.');
  });

  it('reloads bindings after a 408 timeout from save, toggle, or delete', async () => {
    const timeoutErr = () => new Wave5bApiError(safeErrorMessage(408), 408);
    const savedOnServer = binding('alpha', 'Alpha Saved');
    const toggledOnServer = { ...savedOnServer, enabled: false };
    const listBindings = vi.fn<() => Promise<ConnectBinding[]>>()
      .mockResolvedValueOnce([savedOnServer])
      .mockResolvedValueOnce([toggledOnServer])
      .mockResolvedValueOnce([]);
    const putBinding = vi.fn<() => Promise<ConnectBinding>>().mockRejectedValue(timeoutErr());
    const deleteBinding = vi.fn<() => Promise<void>>().mockRejectedValue(timeoutErr());
    const client = {
      listBindings,
      putBinding,
      deleteBinding,
    } as unknown as ReturnType<typeof createWave5bClient>;

    const host = renderDom(
      <ConnectBindingCards
        client={client}
        initialBindings={[binding('alpha', 'Alpha')]}
        initialEditor={{
          mode: 'edit',
          draft: {
            profileSlug: 'alpha',
            displayName: 'Alpha Saved',
            url: 'https://alpha.example.com/mcp',
            authKind: 'console_oauth',
            credentialRef: '',
          },
        }}
      />,
    );

    const form = document.querySelector<HTMLFormElement>('form.w5b-modal')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(listBindings).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Alpha Saved');
    expect(form.textContent).toContain(safeErrorMessage(408));

    await act(async () => {
      buttonByText(document.querySelector('form.w5b-modal')!, 'Cancel').click();
    });
    await act(async () => {
      buttonByText(host, 'Disable').click();
    });
    expect(listBindings).toHaveBeenCalledTimes(2);
    expect(host.querySelector('li.w5b-binding')?.getAttribute('data-enabled')).toBe('false');
    expect(host.querySelector('li.w5b-binding')?.textContent).toContain(safeErrorMessage(408));

    await act(async () => {
      buttonByText(host, 'Delete').click();
    });
    await act(async () => {
      buttonByText(host, 'Delete').click();
    });
    expect(listBindings).toHaveBeenCalledTimes(3);
    expect(host.querySelectorAll('li.w5b-binding')).toHaveLength(0);
  });

  it('styles aria-disabled buttons the same as disabled buttons in wave5b.css', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/wave5b.css'), 'utf8');
    expect(css).toMatch(/\.w5b-button:disabled,\s*\.w5b-button\[aria-disabled='true'\]\s*\{/);
  });

  it('locks Edit, Delete, Test connection, and toggle together per card while another card stays interactive', async () => {
    let finishToggle: ((b: ConnectBinding) => void) | null = null;
    let finishTest: ((res: { status: 'connected'; toolCount: number }) => void) | null = null;
    let finishEdit: ((b: ConnectBinding) => void) | null = null;
    const putBinding = vi.fn(() => new Promise<ConnectBinding>(resolve => { finishToggle = resolve; }));
    const testBinding = vi.fn(() => new Promise<{ status: 'connected'; toolCount: number }>(resolve => { finishTest = resolve; }));
    const deleteBinding = vi.fn(async () => {});
    const client = {
      putBinding,
      testBinding,
      deleteBinding,
      listBindings: vi.fn(async () => []),
    } as unknown as ReturnType<typeof createWave5bClient>;

    const host = renderDom(
      <ConnectBindingCards
        client={client}
        initialBindings={[binding('alpha', 'Alpha'), binding('beta', 'Beta')]}
      />,
    );

    const cards = () => Array.from(host.querySelectorAll('li.w5b-binding'));
    const btnIn = (card: Element, label: string) =>
      Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.trim() === label)!;

    await act(async () => {
      btnIn(cards()[0]!, 'Disable').click();
    });
    expect(btnIn(cards()[0]!, 'Test connection').disabled).toBe(true);
    expect(btnIn(cards()[0]!, 'Enable').getAttribute('aria-disabled')).toBe('true');
    expect(btnIn(cards()[0]!, 'Edit').disabled).toBe(true);
    expect(btnIn(cards()[0]!, 'Delete').disabled).toBe(true);
    expect(btnIn(cards()[1]!, 'Edit').disabled).toBe(false);
    expect(btnIn(cards()[1]!, 'Delete').disabled).toBe(false);

    await act(async () => {
      finishToggle!({ ...binding('alpha', 'Alpha'), enabled: false });
    });
    expect(btnIn(cards()[0]!, 'Edit').disabled).toBe(false);

    await act(async () => {
      btnIn(cards()[0]!, 'Test connection').click();
    });
    expect(btnIn(cards()[0]!, 'Testing…').disabled).toBe(true);
    expect(btnIn(cards()[0]!, 'Enable').getAttribute('aria-disabled')).toBe('true');
    expect(btnIn(cards()[0]!, 'Edit').disabled).toBe(true);
    expect(btnIn(cards()[0]!, 'Delete').disabled).toBe(true);

    await act(async () => {
      finishTest!({ status: 'connected', toolCount: 3 });
    });
    expect(btnIn(cards()[0]!, 'Edit').disabled).toBe(false);

    putBinding.mockImplementationOnce(() => new Promise<ConnectBinding>(resolve => { finishEdit = resolve; }));
    await act(async () => {
      btnIn(cards()[0]!, 'Edit').click();
    });
    const form = document.querySelector<HTMLFormElement>('form.w5b-modal')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      buttonByText(document.querySelector('form.w5b-modal')!, 'Cancel').click();
    });
    expect(btnIn(cards()[0]!, 'Edit').disabled).toBe(true);
    expect(btnIn(cards()[0]!, 'Delete').disabled).toBe(true);
    expect(btnIn(cards()[0]!, 'Test connection').disabled).toBe(true);
    expect(btnIn(cards()[0]!, 'Enable').getAttribute('aria-disabled')).toBe('true');

    await act(async () => {
      finishEdit!({ ...binding('alpha', 'Alpha Edited'), enabled: false });
    });
    expect(btnIn(cards()[0]!, 'Edit').disabled).toBe(false);
  });

  it('tracks concurrent deletes independently without freeing another deleting card', async () => {
    const resolvers = new Map<string, () => void>();
    const deleteBinding = vi.fn(
      (slug: string) => new Promise<void>(resolve => { resolvers.set(slug, resolve); }),
    );
    const client = {
      deleteBinding,
      listBindings: vi.fn(async () => []),
    } as unknown as ReturnType<typeof createWave5bClient>;

    const host = renderDom(
      <ConnectBindingCards
        client={client}
        initialBindings={[binding('alpha', 'Alpha'), binding('beta', 'Beta'), binding('gamma', 'Gamma')]}
      />,
    );

    const cardBySlug = (slug: string) =>
      Array.from(host.querySelectorAll('li.w5b-binding')).find(el => el.getAttribute('data-profile') === slug)!;
    const btnIn = (card: Element, label: string) =>
      Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.trim() === label)!;

    await act(async () => {
      btnIn(cardBySlug('alpha'), 'Delete').click();
    });
    await act(async () => {
      btnIn(cardBySlug('alpha'), 'Delete').click();
    });
    await act(async () => {
      btnIn(cardBySlug('beta'), 'Delete').click();
    });
    await act(async () => {
      btnIn(cardBySlug('beta'), 'Delete').click();
    });
    await act(async () => {
      btnIn(cardBySlug('gamma'), 'Delete').click();
    });

    expect(btnIn(cardBySlug('alpha'), 'Edit').disabled).toBe(true);
    expect(btnIn(cardBySlug('beta'), 'Edit').disabled).toBe(true);
    expect(btnIn(cardBySlug('gamma'), 'Delete').disabled).toBe(false);

    await act(async () => {
      resolvers.get('beta')!();
    });
    expect(host.textContent).not.toContain('Beta');
    expect(btnIn(cardBySlug('alpha'), 'Edit').disabled).toBe(true);
    expect(btnIn(cardBySlug('alpha'), 'Test connection').disabled).toBe(true);
    expect(btnIn(cardBySlug('alpha'), 'Disable').getAttribute('aria-disabled')).toBe('true');
    expect(btnIn(cardBySlug('gamma'), 'Delete').disabled).toBe(false);

    await act(async () => {
      resolvers.get('alpha')!();
    });
    expect(host.textContent).not.toContain('Alpha');
    expect(btnIn(cardBySlug('gamma'), 'Delete').disabled).toBe(false);
  });

  it('moves keyboard focus through delete confirmation, cancel, next card, and Add outside tool', async () => {
    const deleteBinding = vi.fn(async () => {});
    const client = {
      deleteBinding,
      listBindings: vi.fn(async () => []),
    } as unknown as ReturnType<typeof createWave5bClient>;

    const host = renderDom(
      <ConnectBindingCards
        client={client}
        initialBindings={[binding('alpha', 'Alpha'), binding('beta', 'Beta')]}
      />,
    );

    const cardBySlug = (slug: string) =>
      Array.from(host.querySelectorAll('li.w5b-binding')).find(el => el.getAttribute('data-profile') === slug)!;
    const btnIn = (card: Element, label: string) =>
      Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.trim() === label)!;

    await act(async () => {
      btnIn(cardBySlug('alpha'), 'Delete').click();
    });
    expect(document.activeElement).toBe(btnIn(cardBySlug('alpha'), 'Cancel'));

    await act(async () => {
      btnIn(cardBySlug('alpha'), 'Cancel').click();
    });
    expect(document.activeElement).toBe(btnIn(cardBySlug('alpha'), 'Delete'));

    await act(async () => {
      btnIn(cardBySlug('alpha'), 'Delete').click();
    });
    await act(async () => {
      btnIn(cardBySlug('alpha'), 'Delete').click();
    });
    expect(document.activeElement).toBe(btnIn(cardBySlug('beta'), 'Delete'));

    await act(async () => {
      btnIn(cardBySlug('beta'), 'Delete').click();
    });
    await act(async () => {
      btnIn(cardBySlug('beta'), 'Delete').click();
    });
    expect(document.activeElement).toBe(buttonByText(host, 'Add outside tool'));
  });

  it('clears a stale card error after a successful test and keeps a card busy until 408 reload finishes', async () => {
    let finishReload: ((list: ConnectBinding[]) => void) | undefined;
    const listBindings = vi.fn(() => new Promise<ConnectBinding[]>(resolve => { finishReload = resolve; }));
    const deleteBinding = vi.fn(async () => {
      throw new Wave5bApiError('Delete timed out.', 408);
    });
    const testBinding = vi.fn(async () => ({ ok: true, status: 'connected' as const, toolCount: 4, latencyMs: 18 }));
    const client = {
      deleteBinding,
      testBinding,
      listBindings,
    } as unknown as ReturnType<typeof createWave5bClient>;

    const host = renderDom(
      <ConnectBindingCards client={client} initialBindings={[binding('alpha', 'Alpha')]} />,
    );
    const card = () => host.querySelector('li.w5b-binding')!;
    const btnIn = (label: string) =>
      Array.from(card().querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.trim() === label)!;

    await act(async () => {
      btnIn('Delete').click();
    });
    await act(async () => {
      btnIn('Delete').click();
    });
    expect(host.textContent).toContain('Delete timed out.');
    expect(btnIn('Test connection').disabled).toBe(true);
    expect(btnIn('Edit').disabled).toBe(true);

    await act(async () => {
      finishReload!([binding('alpha', 'Alpha')]);
    });
    expect(btnIn('Test connection').disabled).toBe(false);

    await act(async () => {
      btnIn('Test connection').click();
    });
    expect(host.textContent).not.toContain('Delete timed out.');
  });
});
