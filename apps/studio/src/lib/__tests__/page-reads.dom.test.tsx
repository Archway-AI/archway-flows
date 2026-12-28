import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { TemplateRows } from '../../app/_components/TemplatesPage';
import { listAllStudioTemplates } from '../standalone-catalog';
import { AppStepsPage } from '../../app/_components/AppStepsPage';
import { AutomationsPage } from '../../app/_components/AutomationsPage';
import { RunsPage } from '../../app/_components/RunsPage';
import { StandaloneWorkspace } from '../../app/_components/StandaloneWorkspace';
import { SettingsPanel } from '../../app/_components/SettingsPanel';
import { HostedChatRunner } from '../../components/HostedChatRunner';
import { HostedFormRunner } from '../../components/HostedFormRunner';

vi.mock('next/navigation', () => ({
  useRouter: () => ({}),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each([
  ['automations', <AutomationsPage apiEnabled />],
  ['runs', <RunsPage apiEnabled />],
  ['steps', <AppStepsPage apiEnabled />],
  ['editor', <StandaloneWorkspace slug="orders" apiEnabled />],
  ['services', <SettingsPanel apiEnabled services />],
  ['chat', <HostedChatRunner token="tok_abcdefgh" />],
  ['form', <HostedFormRunner token="tok_abcdefgh" />],
] as const)('offers retry without cancelling a slow %s read and ignores late answers', async (_, page) => {
  vi.useFakeTimers();
  const pending: Array<(response: Response) => void> = [];
  const read = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const retry = () => Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Try again');
  try {
    await act(async () => root.render(page));
    expect(retry()).toBeUndefined();
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(retry()).toBeDefined();
    await act(async () => vi.advanceTimersByTimeAsync(45000));
    expect(read.mock.calls.every(([, options]) => !options?.signal?.aborted)).toBe(true);
    read.mockImplementation(async () => new Response('{}', { status: 403 }));
    await act(async () => retry()!.click());
    expect(retry()).toBeDefined();
    const refused = host.textContent;
    await act(async () => {
      for (const resolve of pending) resolve(Response.json({ flows: [], runs: [], bindings: [], extensions: [] }));
    });
    expect(host.textContent).toBe(refused);
    expect(retry()).toBeDefined();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    read.mockRestore();
    vi.useRealTimers();
  }
});

it('reveals the full app catalog and keeps one developer view across open apps', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<AppStepsPage />));
    const show = Array.from(host.querySelectorAll('button')).find(b => /Show all \d+ steps/.test(b.textContent ?? ''));
    expect(show).toBeDefined();
    const initial = host.querySelectorAll('section ul > li').length;
    await act(async () => show!.click());
    expect(host.querySelectorAll('section ul > li').length).toBeGreaterThan(initial);
    const second = host.querySelectorAll<HTMLButtonElement>('h2 button')[1]!;
    await act(async () => second.click());
    const developers = Array.from(host.querySelectorAll('button')).filter(b => b.textContent === 'For developers');
    expect(developers).toHaveLength(1);
    await act(async () => developers[0]!.click());
    const appDetails = (name: string) => {
      const heading = Array.from(host.querySelectorAll('h2 button')).find(b => b.textContent?.startsWith(name))!;
      expect(heading.getAttribute('aria-expanded')).toBe('true');
      return document.getElementById(heading.getAttribute('aria-controls')!)!.querySelector('details')!;
    };
    const commerce = appDetails('Commerce');
    const subscriptions = appDetails('Subscriptions');
    for (const details of [commerce, subscriptions]) {
      await act(async () => details.querySelector('summary')!.click());
      expect(details.open).toBe(true);
    }
    const fact = (details: HTMLDetailsElement) => {
      const label = details.querySelector('dt')!;
      return [label.textContent, label.nextElementSibling?.textContent];
    };
    expect(fact(commerce)).toEqual(['Event', 'order_created']);
    expect(fact(subscriptions)).toEqual(['Event', 'billing_attempt_failed']);

    const step = commerce.querySelector('select')!;
    const lookup = Array.from(step.options).find(option => option.textContent === 'Get order')!;
    await act(async () => {
      step.value = lookup.value;
      step.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(fact(commerce)).toEqual(['Operation', 'commerce_get_order']);
    expect(fact(subscriptions)).toEqual(['Event', 'billing_attempt_failed']);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it.each([
  [{}, 'The server refused this request (403).'],
  [{ message: '' }, 'The server refused this request (403).'],
  [{ code: 'forbidden' }, 'You do not have access to this.'],
])('shows the reason or status when copying a template fails with %j', async (body, expected) => {
  const request = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ flows: [] }))
    .mockResolvedValueOnce(Response.json(body, { status: 403 }));
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<TemplateRows templates={listAllStudioTemplates().slice(0, 1)}
      apiEnabled canCreate heading="h2" />));
    await act(async () => host.querySelector<HTMLButtonElement>('.template-copy')!.click());
    expect(request).toHaveBeenCalledTimes(2);
    const alert = host.querySelector('[role="alert"]')?.textContent;
    expect(alert).toContain('The automation could not be created.');
    expect(alert).toContain(expected);
  } finally {
    await act(async () => root.unmount());
    request.mockRestore();
  }
});
