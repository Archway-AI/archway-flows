import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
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
    expect(host.textContent).toContain('Operation');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
