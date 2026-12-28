import { readServerFrameContext } from '../../../lib/server-frame';

export const dynamic = 'force-dynamic';

const ERROR_COPY: Record<string, string> = {
  organization_mismatch: 'Choose the requested organization in Console and open Automations again.',
  console_denied: 'Archway Console declined the sign-in request.',
  invalid_callback: 'The sign-in callback was incomplete. Try signing in again.',
  expired_sign_in: 'That sign-in attempt expired. Start a fresh sign-in below.',
  console_unavailable: 'Archway Console could not be reached. Try again in a moment.',
  token_exchange_failed: 'Archway Console rejected the authorization code.',
  token_refused: 'Your session token did not grant access to this organization.',
};

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; returnTo?: string }>;
}) {
  const params = await searchParams;
  const ctx = await readServerFrameContext();
  const errorMessage =
    typeof params.error === 'string' && params.error.length > 0
      ? Object.hasOwn(ERROR_COPY, params.error)
        ? ERROR_COPY[params.error]
        : 'Sign-in could not be completed.'
      : null;
  const returnTo =
    typeof params.returnTo === 'string' &&
    params.returnTo.startsWith('/') &&
    !params.returnTo.startsWith('//')
      ? params.returnTo
      : '/';

  return (
    <section className="studio-sign-in-card" aria-label="Sign in">
      <h2>Sign in to {ctx.appName}</h2>
      {errorMessage && (
        <p className="studio-error" role="alert">
          {errorMessage}
        </p>
      )}
      {ctx.consoleConfigured ? (
        <>
          <p className="studio-muted">
            Use your Archway Console account to manage automations for your organization.
          </p>
          <div className="studio-sign-in-actions">
            <a
              className="studio-button studio-primary whitespace-nowrap"
              href={`/api/auth/sign-in?returnTo=${encodeURIComponent(returnTo)}`}
            >
              Sign in with Archway Console
            </a>
            {ctx.consoleUrl && (
              <a className="studio-button" href={ctx.consoleUrl}>
                Open Archway Console
              </a>
            )}
          </div>
        </>
      ) : (
        <p className="studio-muted">
          Console sign-in is not enabled on this server. This instance is running in standalone mode.
        </p>
      )}
    </section>
  );
}
