import { LonePage } from '@archwayai/ui/ui';
import { ConsoleSignInGate } from '../../_components/ConsoleSignInGate';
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
  if (params.error === 'organization_mismatch' && ctx.consoleConfigured) {
    if (!ctx.consoleUrl) return <ConsoleSignInGate frame={ctx} returnTo="/" />;

    return (
      <LonePage>
        <section className="grid w-[min(25rem,calc(100vw-3rem))] justify-self-center gap-5 text-center" aria-labelledby="organization-title">
          <h1 id="organization-title" className="text-2xl font-semibold tracking-tight">Check your organization</h1>
          <p className="text-ds-muted" role="alert">
            Choose the requested organization in Console and open Automations again.
          </p>
          <a className="rounded-ds-sm bg-ds-foreground text-ds-card px-4 py-2.5 font-medium" href={ctx.consoleUrl}>
            Open Archway Console
          </a>
        </section>
      </LonePage>
    );
  }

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

  const signIn = new URLSearchParams({ returnTo });
  if (params.error === 'console_unavailable' || params.error === 'token_exchange_failed' || params.error === 'token_refused') {
    if (isStudioSelection(params.retryOrg)) signIn.set('org_id', params.retryOrg);
    if (isStudioSelection(params.retryStore)) signIn.set('store_id', params.retryStore);
  }

  return (
    <LonePage><section className="grid w-[min(25rem,calc(100vw-3rem))] justify-self-center gap-5 text-[0.8125rem] leading-[1.125rem]" aria-label="Sign in">
      <h1 className="text-center text-2xl font-semibold tracking-tight">Sign in to {ctx.appName}</h1>
      {errorMessage && (
        <p className="text-ds-danger" role="alert">
          {errorMessage}
        </p>
      )}
      {ctx.consoleConfigured ? (
        <>
          <div className="grid gap-5">
            <a
              className="rounded-ds-sm bg-ds-foreground text-ds-card px-4 py-2.5 text-center font-medium"
              href={`/api/auth/sign-in?${signIn}`}
            >
              Sign in with Archway Console
            </a>
            {ctx.consoleUrl && (
              <a className="text-center font-medium text-ds-muted hover:underline" href={ctx.consoleUrl}>
                Open Archway Console
              </a>
            )}
          </div>
        </>
      ) : (
        <>
          <p className="text-left text-ds-dim">This installation runs without Console.</p>
          <a className="rounded-ds-sm bg-ds-foreground px-4 py-2 text-center font-medium text-ds-card" href="/">Open automations</a>
        </>
      )}
    </section></LonePage>
  );
}
