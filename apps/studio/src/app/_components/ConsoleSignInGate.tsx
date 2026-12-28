import type { ServerFrameContext } from '../../lib/server-frame';

export function ConsoleSignInGate({
  frame,
  returnTo,
}: {
  frame: ServerFrameContext;
  returnTo: string;
}) {
  const safeReturnTo = returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/';
  return (
    <section className="studio-sign-in-card" aria-label="Sign in required">
      <h2>
        {frame.authUnavailable ? 'Console temporarily unavailable' : `Sign in to ${frame.appName}`}
      </h2>
      <p className="studio-muted">
        {frame.authUnavailable
          ? 'Archway Console could not verify your session right now. Try reloading in a moment.'
          : 'Connect your Archway Console session to view and edit automations for your organization.'}
      </p>
      <div className="studio-sign-in-actions">
        <a
          className="studio-button studio-primary whitespace-nowrap"
          href={`/api/auth/sign-in?returnTo=${encodeURIComponent(safeReturnTo)}`}
        >
          Sign in with Archway Console
        </a>
        {frame.consoleUrl && (
          <a className="studio-button whitespace-nowrap" href={frame.consoleUrl}>
            Open Console
          </a>
        )}
      </div>
    </section>
  );
}
