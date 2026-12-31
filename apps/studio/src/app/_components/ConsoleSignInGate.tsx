import { LonePage } from '@archwayai/ui/ui';
import type { ServerFrameContext } from '../../lib/server-frame';

export const entryPanel = 'studio-entry grid w-[min(25rem,calc(100vw-3rem))] self-center gap-5 text-center text-[0.8125rem] leading-[1.125rem]';
export const entryPrimary = 'flex min-h-11 items-center justify-center rounded-ds-sm bg-ds-foreground sm:min-h-10 text-ds-card px-4 py-2.5 font-medium';
const secondaryAction = 'flex min-h-11 items-center justify-center sm:min-h-10 font-medium text-ds-muted hover:underline';

export function ConsoleSignInPrompt({
  frame,
  signInHref,
  errorMessage,
}: {
  frame: ServerFrameContext;
  signInHref: string;
  errorMessage?: string | null;
}) {
  return (
    <LonePage>
      <section className={entryPanel} aria-label="Sign in">
        <h1 className="text-center text-2xl font-semibold tracking-tight">Sign in to {frame.appName}</h1>
        {errorMessage && <p className="text-ds-danger" role="alert">{errorMessage}</p>}
        {frame.consoleConfigured ? (
          <div className="grid gap-3">
            <a className={entryPrimary} href={signInHref}>
              Sign in with Archway Console
            </a>
            {frame.consoleUrl && (
              <a className={secondaryAction} href={frame.consoleUrl}>
                Open Archway Console
              </a>
            )}
          </div>
        ) : (
          <>
            <p className="text-left text-ds-dim">This installation runs without Console.</p>
            <a className={entryPrimary} href="/">Open automations</a>
          </>
        )}
      </section>
    </LonePage>
  );
}

export function ConsoleSignInGate({
  frame,
  returnTo,
}: {
  frame: ServerFrameContext;
  returnTo: string;
}) {
  const safeReturnTo = returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/';
  const signInHref = `/api/auth/sign-in?returnTo=${encodeURIComponent(safeReturnTo)}`;
  if (!frame.authUnavailable) return <ConsoleSignInPrompt frame={frame} signInHref={signInHref} />;

  const unavailableTitle = frame.consoleUrl ? 'Console temporarily unavailable' : 'Console connection needs attention';
  const unavailableMessage = frame.consoleUrl
    ? 'Archway Console could not verify your session right now. Try reloading in a moment.'
    : 'Ask your administrator to check the Console connection for Automations. Reload this page after it is fixed.';
  return (
    <LonePage>
      <section className={entryPanel} aria-label={unavailableTitle}>
        <h1 className="text-center text-2xl font-semibold tracking-tight">{unavailableTitle}</h1>
        <p className="text-ds-muted">{unavailableMessage}</p>
        <div className="grid gap-3">
          {/* Reload this document and its query without starting sign-in. */}
          <a className={entryPrimary} href="">Reload page</a>
          {frame.consoleUrl && (
            <>
              <a className={secondaryAction} href={signInHref}>Sign in with Archway Console</a>
              <a className={secondaryAction} href={frame.consoleUrl}>Open Console</a>
            </>
          )}
        </div>
      </section>
    </LonePage>
  );
}
