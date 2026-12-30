import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ConsoleSignInGate } from '../../app/_components/ConsoleSignInGate';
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
