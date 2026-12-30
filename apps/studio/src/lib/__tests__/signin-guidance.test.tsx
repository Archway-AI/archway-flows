import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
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

  it('keeps explicit sign-in and organization mismatch separate', async () => {
    expect(await page()).not.toContain('role="alert"');
    expect(await page('organization_mismatch')).toContain('Choose the requested organization in Console');
  });
});
