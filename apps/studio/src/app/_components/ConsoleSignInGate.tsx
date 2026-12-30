import { LonePage } from '@archwayai/ui/ui';
import type { ServerFrameContext } from '../../lib/server-frame';

const primaryAction = 'rounded-ds-sm border border-ds-line px-4 py-2 text-center font-medium';

export function ConsoleSignInGate({
  frame,
  returnTo,
}: {
  frame: ServerFrameContext;
  returnTo: string;
}) {
  const safeReturnTo = returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/';
  const unavailableTitle = frame.consoleUrl ? 'Console temporarily unavailable' : 'Console connection needs attention';
  const unavailableMessage = frame.consoleUrl
    ? 'Archway Console could not verify your session right now. Try reloading in a moment.'
    : 'Ask your administrator to check the Console connection for Automations. Reload this page after it is fixed.';
  return (
    <LonePage><section className="grid gap-4" aria-label={frame.authUnavailable ? unavailableTitle : 'Sign in required'}>
      <h1 className="text-center text-xl font-semibold">
        {frame.authUnavailable ? unavailableTitle : `Sign in to ${frame.appName}`}
      </h1>
      <p className="text-ds-muted">
        {frame.authUnavailable
          ? unavailableMessage
          : 'Connect your Archway Console session to view and edit automations for your organization.'}
      </p>
      <div className="grid gap-3">
        {frame.authUnavailable && (
          // An empty reference reloads this document, including its query, without starting sign-in.
          <a className={primaryAction} href="">Reload page</a>
        )}
        {(!frame.authUnavailable || frame.consoleUrl) && (
          <a
            className={frame.authUnavailable ? 'text-center underline' : primaryAction}
            href={`/api/auth/sign-in?returnTo=${encodeURIComponent(safeReturnTo)}`}
          >
            Sign in with Archway Console
          </a>
        )}
        {frame.consoleUrl && (
          <a className="text-center underline" href={frame.consoleUrl}>
            Open Console
          </a>
        )}
      </div>
    </section></LonePage>
  );
}
