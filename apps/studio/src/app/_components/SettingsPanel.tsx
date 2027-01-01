'use client';

import { Card, CardContent, CardHeader, CardTitle } from '@archwayai/ui/ui';
import { BindingStatus, ConnectBindingCards, type ConnectBindingCardsProps } from '../../components/ConnectBindingCards';
import { useMemo } from 'react';
import { useFlowsFrame, useFlowsPageHeader } from '../../components/FlowsAppFrame';

export function SettingsPanel({
  services = false,
  apiEnabled,
  actionLedgerUrl,
  connectConsoleUrl,
}: {
  services?: boolean;
  apiEnabled: boolean;
  actionLedgerUrl?: string;
  connectConsoleUrl?: string;
}) {
  const frame = useFlowsFrame();
  useFlowsPageHeader(useMemo(() => services && connectConsoleUrl ? {
    actions: { content: <a className="studio-button service-link" href={connectConsoleUrl} target="_blank" rel="noopener noreferrer">Connected accounts</a> },
  } : null, [services, connectConsoleUrl]));
  const consoleObj = frame && typeof frame.consoleState === 'object' ? frame.consoleState : null;
  const serviceCards: NonNullable<ConnectBindingCardsProps['beforeTools']> = (bindings, loading, error) => <>
      <Card>
        <CardHeader className="flex flex-row flex-wrap justify-between"><CardTitle>Accounts your steps use</CardTitle>
          {(apiEnabled || connectConsoleUrl || frame?.consoleConfigured) && <span className="studio-muted">Passwords, keys and tokens stay in Archway Connect.</span>}
        </CardHeader>
        <div className="empty:hidden">
          {!apiEnabled && !connectConsoleUrl && !frame?.consoleConfigured && (
            <div className="px-4 py-3">
              <strong className="font-medium">Local catalog</strong>
              <p className="text-[0.8125rem] text-ds-muted">You can try steps from the local catalog.</p>
            </div>
          )}
          {loading && <p className="px-4 py-3" role="status">Loading accounts…</p>}
          {error && <p className="px-4 py-3" role="alert">Accounts could not be loaded. Try again under Outside tools.</p>}
          {bindings.map(binding => (
            <div key={binding.profileSlug} className="flex w-full flex-wrap items-center gap-3 not-first:border-t border-ds-line px-4 py-3.5">
              <strong className="mr-auto font-medium [overflow-wrap:anywhere]">{binding.displayName}</strong>
              {binding.enabled ? <BindingStatus binding={binding} /> : <span>Disabled</span>}
              {connectConsoleUrl && <a className="studio-button service-link" href={connectConsoleUrl} target="_blank" rel="noopener noreferrer"
                aria-label={`Change ${binding.displayName} in Connected accounts (opens in a new tab)`}>Change</a>}
            </div>
          ))}

          {!apiEnabled && (connectConsoleUrl || frame?.consoleConfigured) && <p className="px-4 py-3">Account connections are unavailable in the local catalog.</p>}
        </div>
      </Card>
      {(actionLedgerUrl || frame?.consoleConfigured) && (
        <Card>
          <CardHeader><CardTitle>Approvals</CardTitle></CardHeader>
          <CardContent className="flex flex-wrap items-center justify-between gap-3">
            <div><span className="font-medium">Action Ledger</span><p className="studio-muted">{actionLedgerUrl ? 'Steps that ask first send their request there.' : 'No approval service connected.'}</p></div>
            {actionLedgerUrl && <a className="studio-button" href={actionLedgerUrl} target="_blank" rel="noopener noreferrer">Open Action Ledger</a>}
          </CardContent>
        </Card>
      )}
  </>;
  if (services) return (
    <div className="studio-services grid max-w-[47.5rem] gap-5">
      {apiEnabled ? <ConnectBindingCards beforeTools={serviceCards} /> : serviceCards([], false, null)}
    </div>
  );

  return (
    <div className="grid max-w-[47.5rem] gap-5">
    <Card>
      <CardHeader><CardTitle>Organization</CardTitle></CardHeader>
      <CardContent>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><span className="font-medium">{consoleObj?.org.name ?? frame?.organizationName ?? (frame?.consoleConfigured ? 'Unavailable' : apiEnabled ? 'Self-hosted workspace' : 'Local catalog')}</span>
            <p className="studio-muted">{frame?.consoleConfigured ? 'Name, people and roles are kept in Console.' : 'This installation runs without Console.'}</p>
          </div>
          {consoleObj?.links.orgSettings && <a className="studio-button service-link organization-settings-link" href={consoleObj.links.orgSettings}>Organization settings</a>}
        </div>
        {frame?.orgRole && <div className="mt-4 -mx-4 grid gap-1 border-t border-ds-line px-4 pt-4">
          <p className="flex justify-between"><span className="font-medium">Your role</span><span className="capitalize">{frame.orgRole}</span></p>
          <p className="studio-muted">Owners and admins can publish. Editors can save drafts. Viewers can inspect.</p>
        </div>}
        {frame?.consoleConfigured && frame.signedIn && <p className="studio-muted mt-4">Signing out ends your Automations session on this browser without signing out of Archway Console.</p>}
      </CardContent>
    </Card>
    <Card>
      <CardHeader><CardTitle>For developers</CardTitle></CardHeader>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-3 px-4 py-7 text-[0.8125rem] leading-[1.125rem] sm:px-8 [&>dt]:text-ds-muted [&>dd]:text-right [&>dd]:break-words">
        <dt>Deployment</dt><dd>{frame?.consoleConfigured ? 'Console' : 'Standalone'}</dd>
        <dt>Catalog</dt><dd>{apiEnabled ? 'Server' : 'Local catalog'}</dd>
        <dt>Control plane API</dt><dd>{apiEnabled ? <code>/api/flows</code> : 'Unavailable'}</dd>
        <dt>Session</dt><dd>{frame?.consoleConfigured ? frame.signedIn ? 'Signed in' : 'Not signed in' : 'Standalone, no Console session'}</dd>
      </dl>
    </Card>
    </div>
  );
}
