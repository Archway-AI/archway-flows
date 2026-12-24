'use client';

import { ConnectBindingCards } from '../../components/ConnectBindingCards';
import { useFlowsFrame } from '../../components/FlowsAppFrame';

export function SettingsPanel({
  apiEnabled,
  actionLedgerUrl,
  connectConsoleUrl,
}: {
  apiEnabled: boolean;
  actionLedgerUrl?: string;
  connectConsoleUrl?: string;
}) {
  const frame = useFlowsFrame();
  const consoleObj = frame && typeof frame.consoleState === 'object' ? frame.consoleState : null;
  const appName = frame?.appName ?? 'Automations';

  return (
    <div className="studio-page">
      <p className="studio-muted">
        Manage how {appName} connects to your organization, Action Ledger approvals, and external connectors.
      </p>

      <div className="studio-settings-grid">
        <section className="studio-settings-card" aria-label="Organization connection">
          <h2>Organization</h2>
          <dl className="studio-settings-dl">
            <dt>Mode</dt>
            <dd>{frame?.consoleConfigured ? 'Archway Console' : 'Standalone'}</dd>
            <dt>Organization</dt>
            <dd>{consoleObj?.org.name ?? (frame?.consoleConfigured ? 'Unavailable' : 'Local catalog')}</dd>
            {frame?.orgRole && (
              <>
                <dt>Your role</dt>
                <dd>{frame.orgRole}</dd>
              </>
            )}
            <dt>Control plane API</dt>
            <dd>{apiEnabled ? 'Configured' : 'In-memory standalone catalog'}</dd>
          </dl>
          {consoleObj?.links.orgSettings && (
            <p>
              <a className="studio-button whitespace-nowrap" href={consoleObj.links.orgSettings}>
                Organization settings
              </a>
            </p>
          )}
        </section>

        <section className="studio-settings-card" aria-label="Connected services">
          <h2>Connected services</h2>
          <p className="studio-muted">
            Provider credentials stay in Archway Connect and approvals stay in Action Ledger.
          </p>
          <div className="studio-sign-in-actions">
            {connectConsoleUrl && (
              <a
                className="studio-button whitespace-nowrap"
                href={connectConsoleUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                Connected accounts
              </a>
            )}
            {actionLedgerUrl && (
              <a
                className="studio-button"
                href={actionLedgerUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open Action Ledger
              </a>
            )}
          </div>
        </section>

        {apiEnabled && <ConnectBindingCards />}

        {frame?.consoleConfigured && frame.signedIn && (
          <section className="studio-settings-card" aria-label="Session">
            <h2>Session</h2>
            <p className="studio-muted">
              Signing out ends your {appName} session on this browser without signing out of Archway Console.
            </p>
            <form method="post" action="/api/auth/sign-out">
              <button type="submit" className="studio-button">
                Sign out
              </button>
            </form>
          </section>
        )}
      </div>
    </div>
  );
}
