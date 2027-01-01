import StudioLayout from '../../app/(studio)/layout';
import { readServerFrameContext } from '../server-frame';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ConsoleSignInGate } from '../../app/_components/ConsoleSignInGate';
import { studioRetryPath } from '../studio-return';
import StepsPage from '../../app/(studio)/app-steps/page';
import TemplatesPage from '../../app/(studio)/templates/page';
import HomePage from '../../app/(studio)/page';
import FlowPage from '../../app/(studio)/flows/[slug]/page';
import RunsPage from '../../app/(studio)/runs/page';
import SignInPage from '../../app/(studio)/sign-in/page';

vi.mock('next/navigation', () => ({
  usePathname: () => '/flows/order-hold',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('../server-frame', () => ({
  readServerFrameContext: vi.fn(async () => ({
    appName: 'Automations',
    consoleConfigured: true,
    consoleState: 'none',
    consoleUrl: 'https://console.example.test',
    organizationName: 'Example team',
    signedIn: false,
  })),
}));

async function page(error?: string) {
  return renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ error, returnTo: '/runs' }) }));
}

describe('plain Automations sign-in', () => {
  const signedIn = {
    appName: 'Automations',
    consoleConfigured: true,
    consoleState: 'unavailable',
    signedIn: true,
    consoleUrl: 'https://console.example.test',
    accountName: 'Example operator',
  } as const;

  it('offers a local link without another sign-in when the session is confirmed', async () => {
    vi.mocked(readServerFrameContext).mockResolvedValueOnce(signedIn);
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('You’re signed in');
    expect(html).toMatch(/<a [^>]*href="\/"[^>]*>Open Automations<\/a>/);
    expect(html).not.toContain('/api/auth/');
    expect(html).not.toContain('Example operator');
    expect(html).not.toContain('Sign in to Automations');
  });

  it.each([
    { returnTo: '/runs?run=24' },
    { retryOrg: 'org_fieldwork' },
    { retryStore: 'store_1' },
    { error: 'expired_sign_in' },
    { error: '' },
    { node: 'get_order' },
  ])('keeps the existing sign-in flow for %j', async (params: Record<string, string | undefined>) => {
    vi.mocked(readServerFrameContext).mockResolvedValueOnce(signedIn);
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve(params) }));
    expect(html).toContain('Sign in with Archway Console');
    expect(html).not.toContain('You’re signed in');
  });

  it('keeps a wrong organization separate even with an existing session', async () => {
    vi.mocked(readServerFrameContext).mockResolvedValueOnce(signedIn);
    const html = await page('organization_mismatch');
    expect(html).toContain('Check your organization');
    expect(html).not.toContain('You’re signed in');
  });

  it.each([false, true])('offers reload first if verification fails, even with signedIn=%s', async wasSignedIn => {
    vi.mocked(readServerFrameContext).mockResolvedValueOnce({ ...signedIn, signedIn: wasSignedIn, authUnavailable: true });
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('Console temporarily unavailable');
    expect(html).toContain('href="">Reload page</a>');
    expect(html.indexOf('Reload page')).toBeLessThan(html.indexOf('Sign in with Archway Console'));
    expect(html).toContain('href="/api/auth/sign-in?returnTo=%2F"');
    expect(html).toContain('href="https://console.example.test"');
    expect(html).not.toContain('Sign in to Automations');
    expect(html).not.toContain('You’re signed in');
  });

  it('keeps a return link and offers a reload when the session check fails', async () => {
    const returnTo = '/flows/order-hold?mode=edit&tab=editor&node=get_order';
    vi.mocked(readServerFrameContext).mockResolvedValueOnce({ ...signedIn, signedIn: false, authUnavailable: true });
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ returnTo }) }));
    expect(html).toContain('Console temporarily unavailable');
    expect(html).toContain('href="">Reload page</a>');
    expect(html.indexOf('Reload page')).toBeLessThan(html.indexOf('Sign in with Archway Console'));
    expect(html).toContain('href="/api/auth/sign-in?returnTo=' + encodeURIComponent(returnTo) + '"');
    expect(html).not.toContain('Sign in to Automations');
    expect(html).not.toContain('Example operator');
    const headingClass = (page: string) => page.match(/<h1 class="([^"]+)"/)?.[1];
    const ordinary = await page();
    expect(headingClass(ordinary)).toBeDefined();
    expect(headingClass(html)).toBe(headingClass(ordinary));
  });

  it('keeps the local fallback when the return address is not a Studio path', async () => {
    vi.mocked(readServerFrameContext).mockResolvedValueOnce({ ...signedIn, signedIn: false, authUnavailable: true });
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ returnTo: '//other.example' }) }));
    expect(html).toContain('href="/api/auth/sign-in?returnTo=%2F"');
    expect(html).not.toContain('other.example');
  });

  it.each([{}, { error: 'console_unavailable', returnTo: '/runs' }])('keeps configuration guidance without a dead Console link for %j', async params => {
    vi.mocked(readServerFrameContext).mockResolvedValueOnce({
      appName: 'Automations', consoleConfigured: true, consoleState: 'unavailable', signedIn: false, authUnavailable: true,
    });
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve(params) }));
    expect(html).toContain('Console connection needs attention');
    expect(html).toContain('Ask your administrator');
    expect(html).toContain('href="">Reload page</a>');
    expect(html).not.toContain('/api/auth/');
    expect(html).not.toContain('Open Console');
  });

  it('leaves a named retry intact during a verification outage', async () => {
    vi.mocked(readServerFrameContext).mockResolvedValueOnce({ ...signedIn, signedIn: false, authUnavailable: true });
    const html = renderToStaticMarkup(await SignInPage({
      searchParams: Promise.resolve({ error: 'console_unavailable', returnTo: '/runs?run=24', retryOrg: 'team_a', retryStore: 'north' }),
    }));
    expect(html).toContain('role="alert"');
    expect(html).toContain('href="/api/auth/sign-in?returnTo=%2Fruns%3Frun%3D24&amp;org_id=team_a&amp;store_id=north"');
    expect(html).not.toContain('Reload page');
  });

  it.each([
    { signedIn: false },
    { consoleConfigured: false },
  ])('does not claim a signed-in Console session for %j', async state => {
    vi.mocked(readServerFrameContext).mockResolvedValueOnce({ ...signedIn, ...state });
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({}) }));
    expect(html).not.toContain('You’re signed in');
    expect(html).toContain('Sign in to Automations');
  });
});

describe('Automations sign-in guidance', () => {
  it('keeps retry and Console available without assuming a permission problem', async () => {
    const html = await page('token_refused');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Try signing in again');
    expect(html).toContain('ask an owner or admin');
    expect(html).not.toContain('does not have access');
    expect(html).toContain('href="/api/auth/sign-in?returnTo=%2Fruns"');
    expect(html).toContain('href="https://console.example.test"');
  });

  it('keeps the requested workspace and store on the manual retry button', async () => {
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({
      error: 'console_unavailable',
      returnTo: '/runs?run=24',
      retryOrg: 'org_fieldwork',
      retryStore: 'store_1',
    }) }));
    expect(html).toContain('href="/api/auth/sign-in?returnTo=%2Fruns%3Frun%3D24&amp;org_id=org_fieldwork&amp;store_id=store_1"');
    expect(html).toContain('role="alert"');
  });

  it('keeps explicit sign-in and organization mismatch separate', async () => {
    const ordinary = await page();
    expect(ordinary).not.toContain('role="alert"');
    expect(ordinary).toContain('href="/api/auth/sign-in?returnTo=%2Fruns"');

    const mismatch = await page('organization_mismatch');
    expect(mismatch).toContain('Choose the requested organization in Console');
    expect(mismatch).toContain('href="https://console.example.test"');
    expect(mismatch).not.toContain('/api/auth/sign-in');
    expect(mismatch).not.toContain('Sign in to Automations');
  });
});

describe('Automations entry', () => {
  function gate(unavailable: boolean, consoleUrl?: string) {
    return renderToStaticMarkup(
      <ConsoleSignInGate
        frame={{
          appName: 'Automations',
          consoleConfigured: true,
          consoleState: unavailable ? 'unavailable' : 'none',
          signedIn: false,
          authUnavailable: unavailable,
          consoleUrl,
        }}
        returnTo="/runs"
      />,
    );
  }

  it('offers to reload the current page before asking for another sign-in during an outage', () => {
    const html = gate(true, 'https://console.example.test');
    expect(html).toContain('Console temporarily unavailable');
    expect(html).toContain('Try reloading in a moment.');
    expect(html).toContain('href="">Reload page</a>');
    expect(html).not.toContain('aria-label="Sign in"');
    expect(html).toContain('href="/api/auth/sign-in?returnTo=%2Fruns"');
    expect(html.indexOf('Reload page')).toBeLessThan(html.indexOf('Sign in with Archway Console'));
    expect(html).toContain('href="https://console.example.test"');
  });

  it('keeps sign-in for a missing session and avoids dead links when configuration is unavailable', () => {
    const signedOut = gate(false, 'https://console.example.test');
    expect(signedOut).toContain('aria-label="Sign in"');
    expect(signedOut).toContain('href="/api/auth/sign-in?returnTo=%2Fruns"');
    expect(signedOut).not.toContain('Reload page');
    const unavailable = gate(true);
    expect(unavailable).toContain('Console connection needs attention');
    expect(unavailable).not.toContain('temporarily unavailable');
    expect(unavailable).toContain('Ask your administrator to check the Console connection');
    expect(unavailable).not.toContain('Try reloading in a moment.');
    expect(unavailable).toContain('Reload page');
    expect(unavailable).not.toContain('/api/auth/sign-in');
    expect(unavailable).not.toContain('Open Console');
  });
});

describe('Studio entry destinations', () => {
  it('keeps the active status filter on the opening list', async () => {
    const page = await HomePage({ searchParams: Promise.resolve({ status: 'active', q: 'example' }) });
    expect(renderToStaticMarkup(page)).toContain('returnTo=%2F%3Fstatus%3Dactive"');
  });

  it.each([
    [HomePage, { start: 'When an order is paid', new: '1' }, '/?start=When+an+order+is+paid&new=1'],
    [TemplatesPage, { app: 'commerce', purpose: 'Orders & shipping' }, '/templates?app=commerce&purpose=Orders+%26+shipping'],
    [StepsPage, { app: 'reviews', kind: 'lookup' }, '/app-steps?app=reviews&kind=lookup'],
  ] as const)('preserves preset filters through the page prompt and retry for %s', async (render, filters, path) => {
    const page = await render({ searchParams: Promise.resolve({ ...filters, q: 'private' }) });
    expect(renderToStaticMarkup(page)).toContain('returnTo=' + encodeURIComponent(path) + '"');
    expect(studioRetryPath(new URL(path + '&q=private', 'https://flows.example.test'))).toBe(path);
  });

  it('drops unknown labels, ambiguous choices and unsupported actions', () => {
    const retry = (path: string) => studioRetryPath(new URL(path, 'https://flows.example.test'));
    expect(retry('/?start=private+words&new=2')).toBe('/');
    expect(retry('/?new=1&new=1&start=On+a+schedule')).toBe('/?start=On+a+schedule');
    expect(retry('/templates?purpose=private&app=a&app=b')).toBe('/templates');
    expect(retry('/app-steps?kind=private&new=1')).toBe('/app-steps');
  });

  it('shows only Studio routes and supported, unambiguous selections on the error page', () => {
    const studio = 'https://flows.example.test';
    const editor = new URL('/flows/welcome?run=24&node=a&node=b&tab=runs&q=example#editor', studio);
    expect(studioRetryPath(editor)).toBe('/flows/welcome?tab=runs&run=24');
    expect(studioRetryPath(new URL('/settings/services', studio))).toBe('/settings/services');
    expect(studioRetryPath(new URL('/sign-in', studio))).toBe('/');
  });

  it('keeps run selection without forwarding free text or framework parameters', async () => {
    const page = await RunsPage({
      searchParams: Promise.resolve({ flow: 'welcome', run: '24', status: 'failed', q: 'test', _rsc: 'internal' }),
    });
    expect(renderToStaticMarkup(page)).toContain('returnTo=%2Fruns%3Fflow%3Dwelcome%26run%3D24%26status%3Dfailed"');
  });

  it('uses the same sign-in page on a signed-out editor link and keeps the selected step', async () => {
    const editor = await FlowPage({
      params: Promise.resolve({ slug: 'order-hold' }),
      searchParams: Promise.resolve({ mode: 'edit', tab: 'editor', node: 'get_order' }),
    });
    const signIn = await SignInPage({
      searchParams: Promise.resolve({ returnTo: '/flows/order-hold?tab=editor&mode=edit&node=get_order' }),
    });
    const html = renderToStaticMarkup(editor);
    expect(html).toEqual(renderToStaticMarkup(signIn));
    expect(html).toContain('Sign in with Archway Console');
    expect(html).toContain('Open Archway Console');
    expect(html).toContain('returnTo=%2Fflows%2Forder-hold%3Ftab%3Deditor%26mode%3Dedit%26node%3Dget_order');
    expect(html).not.toContain('Example team');
  });

  it('keeps a retained signed-in layout off an expired editor link', async () => {
    const children = await FlowPage({
      params: Promise.resolve({ slug: 'order-hold' }),
      searchParams: Promise.resolve({ mode: 'edit', tab: 'editor', node: 'get_order' }),
    });
    vi.mocked(readServerFrameContext).mockResolvedValueOnce({
      appName: 'Automations',
      consoleConfigured: true,
      consoleState: 'unavailable',
      signedIn: true,
      accountName: 'Previous operator',
      replayScope: 'previous',
      orgId: 'previous-team',
    });
    const layout = await StudioLayout({ children });
    expect(renderToStaticMarkup(layout)).toEqual(renderToStaticMarkup(children));
  });

  it('keeps the selected step and drops ambiguous parameters', async () => {
    const page = await FlowPage({
      params: Promise.resolve({ slug: 'welcome' }),
      searchParams: Promise.resolve({ tab: 'runs', mode: ['view', 'edit'], run: 'r2', node: 'n3' }),
    });
    expect(renderToStaticMarkup(page)).toContain('returnTo=%2Fflows%2Fwelcome%3Ftab%3Druns%26run%3Dr2%26node%3Dn3"');
  });
});
