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

vi.mock('../server-frame', () => ({
  readServerFrameContext: async () => ({
    appName: 'Automations',
    consoleConfigured: true,
    consoleState: 'none',
    consoleUrl: 'https://console.example.test',
    organizationName: 'Example team',
    signedIn: false,
  }),
}));

async function page(error?: string) {
  return renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ error, returnTo: '/runs' }) }));
}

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
    expect(html).not.toContain('Sign in required');
    expect(html).toContain('href="/api/auth/sign-in?returnTo=%2Fruns"');
    expect(html.indexOf('Reload page')).toBeLessThan(html.indexOf('Sign in with Archway Console'));
    expect(html).toContain('href="https://console.example.test"');
  });

  it('keeps sign-in for a missing session and avoids dead links when configuration is unavailable', () => {
    const signedOut = gate(false, 'https://console.example.test');
    expect(signedOut).toContain('Sign in required');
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

  it('keeps the selected step and drops ambiguous parameters', async () => {
    const page = await FlowPage({
      params: Promise.resolve({ slug: 'welcome' }),
      searchParams: Promise.resolve({ tab: 'runs', mode: ['view', 'edit'], run: 'r2', node: 'n3' }),
    });
    expect(renderToStaticMarkup(page)).toContain('returnTo=%2Fflows%2Fwelcome%3Ftab%3Druns%26run%3Dr2%26node%3Dn3"');
  });
});
