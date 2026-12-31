import { LonePage } from '@archwayai/ui/ui';
import { ConsoleSignInGate, ConsoleSignInPrompt, entryPanel, entryPrimary } from '../../_components/ConsoleSignInGate';
import { isStudioSelection } from '../../../lib/studio-return';
import { readServerFrameContext } from '../../../lib/server-frame';

export const dynamic = 'force-dynamic';

const ERROR_COPY: Record<string, string> = {
  console_denied: 'Archway Console declined the sign-in request.',
  invalid_callback: 'We could not finish signing you in. Start again.',
  expired_sign_in: 'That sign-in took too long. Start again.',
  console_unavailable: 'Archway Console could not verify your session. Try again.',
  token_exchange_failed: 'Archway Console did not accept this sign-in.',
  token_refused: 'We could not complete sign-in. Try signing in again. If you need access, ask an owner or admin of your organization.',
};

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; returnTo?: string; retryOrg?: string; retryStore?: string }>;
}) {
  const params = await searchParams;
  const ctx = await readServerFrameContext();

  const returnTo =
    typeof params.returnTo === 'string' &&
    params.returnTo.startsWith('/') &&
    !params.returnTo.startsWith('//')
      ? params.returnTo
      : '/';
  const error = typeof params.error === 'string' ? params.error : '';
  if (ctx.consoleConfigured && ctx.authUnavailable && (!ctx.consoleUrl || !error)) {
    return <ConsoleSignInGate frame={ctx} returnTo={returnTo} />;
  }

  const plainVisit = ctx.consoleConfigured && Object.keys(params).length === 0;
  if (plainVisit && ctx.signedIn) {
    return (
      <LonePage>
        <section className={entryPanel} aria-labelledby="signed-in-title">
          <h1 id="signed-in-title" className="text-2xl font-semibold tracking-tight">You’re signed in</h1>
          <a className={entryPrimary} href="/">
            Open Automations
          </a>
        </section>
      </LonePage>
    );
  }

  if (error === 'organization_mismatch' && ctx.consoleConfigured) {
    if (!ctx.consoleUrl) return <ConsoleSignInGate frame={ctx} returnTo="/" />;

    return (
      <LonePage>
        <section className={entryPanel} aria-labelledby="organization-title">
          <h1 id="organization-title" className="text-2xl font-semibold tracking-tight">Check your organization</h1>
          <p className="text-ds-muted" role="alert">
            Choose the requested organization in Console and open Automations again.
          </p>
          <a className={entryPrimary} href={ctx.consoleUrl}>
            Open Archway Console
          </a>
        </section>
      </LonePage>
    );
  }

  const errorMessage = error
    ? Object.hasOwn(ERROR_COPY, error) ? ERROR_COPY[error] : 'Sign-in could not be completed.'
    : null;
  const signIn = new URLSearchParams({ returnTo });
  if (error === 'console_unavailable' || error === 'token_exchange_failed' || error === 'token_refused') {
    if (isStudioSelection(params.retryOrg)) signIn.set('org_id', params.retryOrg);
    if (isStudioSelection(params.retryStore)) signIn.set('store_id', params.retryStore);
  }

  return <ConsoleSignInPrompt frame={ctx} signInHref={`/api/auth/sign-in?${signIn}`} errorMessage={errorMessage} />;
}
