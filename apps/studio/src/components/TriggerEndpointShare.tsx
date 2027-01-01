'use client';

import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Disclosure } from '@archwayai/ui/ui';
import { Check, Copy, ExternalLink, Link2 } from 'lucide-react';
import { useState } from 'react';
import { FlowsApiError } from '../lib/api-client';
import type { MintedTriggerEndpoint, StudioDataSource, TriggerEndpointKind } from '../lib/types';

export function isShareableTriggerType(type: string): type is TriggerEndpointKind {
  return type === 'webhook' || type === 'form' || type === 'chat' || type === 'email';
}

function normalizePublicApiBase(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.username || url.password || url.search || url.hash) return null;
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export function buildHostedTriggerUrl(
  endpoint: MintedTriggerEndpoint,
  origin: string,
  apiPublicUrl?: string,
): string {
  const studioBase = origin.replace(/\/+$/, '');
  if (endpoint.kind === 'form') return `${studioBase}/forms/${encodeURIComponent(endpoint.token)}`;
  if (endpoint.kind === 'chat') return `${studioBase}/chat/${encodeURIComponent(endpoint.token)}`;
  if (endpoint.ingressPath.startsWith('http://') || endpoint.ingressPath.startsWith('https://')) {
    return endpoint.ingressPath;
  }
  const normalizedPath = `${endpoint.ingressPath.startsWith('/') ? '' : '/'}${endpoint.ingressPath}`;
  const apiBase = normalizePublicApiBase(apiPublicUrl);
  return apiBase ? `${apiBase}${normalizedPath}` : normalizedPath;
}

function describeEndpointError(reason: unknown, kind: TriggerEndpointKind): string {
  if (reason instanceof FlowsApiError) {
    if (reason.status === 404 || reason.status === 405 || reason.status === 501) {
      return 'Publish this automation on a connected server before generating a live URL.';
    }
    const body = reason.body && typeof reason.body === 'object' ? (reason.body as Record<string, unknown>) : null;
    if (body?.error === 'webhook_secret_ref_required') {
      return kind === 'email'
        ? 'Set a signing secret reference before generating an email ingress URL.'
        : 'Set a webhook signing secret reference before generating a webhook URL.';
    }
    if (body?.error === 'webhook_secret_ref_unresolvable') {
      return 'The configured signing secret reference could not be resolved on the server.';
    }
  }
  return reason instanceof Error && reason.message ? reason.message : 'Unable to generate an endpoint URL.';
}

const KIND_LABELS: Readonly<Record<TriggerEndpointKind, { readonly heading: string; readonly action: string; readonly urlLabel: string }>> = {
  webhook: { heading: 'Webhook URL', action: 'Generate webhook URL', urlLabel: 'Webhook ingress URL' },
  form: { heading: 'Hosted form link', action: 'Generate form link', urlLabel: 'Shareable form URL' },
  chat: { heading: 'Hosted chat link', action: 'Generate chat link', urlLabel: 'Shareable chat URL' },
  email: { heading: 'Inbound email endpoint', action: 'Generate email endpoint', urlLabel: 'Inbound email URL' },
};

export interface TriggerEndpointShareProps {
  flowSlug: string;
  kind: TriggerEndpointKind;
  webhookSecretRef?: string;
  dataSource: StudioDataSource;
  published?: boolean;
  disabled?: boolean;
  apiPublicUrl?: string;
}

export function TriggerEndpointShare({
  flowSlug,
  kind,
  webhookSecretRef,
  dataSource,
  published = true,
  disabled = false,
  apiPublicUrl,
}: TriggerEndpointShareProps) {
  const [busy, setBusy] = useState(false);
  const [endpoint, setEndpoint] = useState<MintedTriggerEndpoint | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  const labels = KIND_LABELS[kind];
  const canMint = Boolean(dataSource.mintTriggerEndpoint) && !disabled;

  async function handleGenerate() {
    if (!dataSource.mintTriggerEndpoint || busy) return;
    setBusy(true);
    setError('');
    setCopied(false);
    try {
      const secret = webhookSecretRef?.trim();
      const minted = await dataSource.mintTriggerEndpoint(flowSlug, kind, secret ? { webhookSecretRef: secret } : undefined);
      setEndpoint(minted);
    } catch (reason) {
      setError(describeEndpointError(reason, kind));
    } finally {
      setBusy(false);
    }
  }

  const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
  const configuredApiBase =
    apiPublicUrl ?? (typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_FLOWS_API_URL : undefined);
  const shareUrl = endpoint ? buildHostedTriggerUrl(endpoint, origin, configuredApiBase) : '';
  const isApiIngress = kind === 'webhook' || kind === 'email';
  const hasAbsoluteUrl = shareUrl.startsWith('http://') || shareUrl.startsWith('https://');
  const hostedLink = endpoint && (kind === 'form' || kind === 'chat') ? shareUrl : null;

  function handleCopy(value: string) {
    if (!value || typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(value).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
      },
      () => setError('Copy is not available in this browser.'),
    );
  }

  return (
    <div className="studio-meta-block">
      <div className="studio-field-heading">
        <span className="studio-field-label">{labels.heading}</span>
        <Button type="button" disabled={!canMint || busy || !published} onClick={() => void handleGenerate()}>
          <Link2 size={13} aria-hidden="true" />
          <span>{busy ? 'Generating…' : endpoint ? 'Rotate URL' : labels.action}</span>
        </Button>
      </div>
      {!dataSource.mintTriggerEndpoint && (
        <p className="studio-muted">Connect a Flows API server to generate live endpoint URLs.</p>
      )}
      {dataSource.mintTriggerEndpoint && !published && (
        <p className="studio-muted">Publish this automation to generate a live URL.</p>
      )}
      {endpoint && (
        <>
          <label className="studio-field">
            <span className="studio-field-label">{labels.urlLabel}</span>
            <div className="flex gap-2">
              <input className="studio-input mono" readOnly value={shareUrl} aria-label={labels.urlLabel} />
              <button type="button" className="studio-button" onClick={() => handleCopy(shareUrl)}>
                {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </label>
          {hostedLink && (
            <a className="studio-inline-link" href={hostedLink} target="_blank" rel="noopener noreferrer">
              <span>Open hosted {kind}</span>
              <ExternalLink size={13} aria-hidden="true" />
            </a>
          )}
          <p className="studio-help">
            {isApiIngress && !hasAbsoluteUrl
              ? 'This path targets your Flows API host (prepend your Flows API base URL, not the Studio address). Copy it now — generating a new URL replaces the previous token.'
              : isApiIngress
                ? 'This URL targets your Flows API host. Copy it now — generating a new URL replaces the previous token.'
                : 'Copy this URL now. Generating a new URL replaces the previous token.'}
          </p>
          <Disclosure summary="For developers">
            <dl className="studio-developer-list">
              <dt>Ingress path</dt>
              <dd className="mono">{endpoint.ingressPath}</dd>
              {endpoint.signatureHeader && (
                <>
                  <dt>Signature header</dt>
                  <dd className="mono">{endpoint.signatureHeader}</dd>
                </>
              )}
              {endpoint.subscriptionId && (
                <>
                  <dt>Subscription ID</dt>
                  <dd className="mono">{endpoint.subscriptionId}</dd>
                </>
              )}
            </dl>
          </Disclosure>
        </>
      )}
      {error && (
        <p className="studio-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function ShareEndpointDialog({
  open,
  onOpenChange,
  flowSlug,
  flowTitle,
  kind,
  webhookSecretRef,
  dataSource,
  published,
  apiPublicUrl,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  flowSlug: string;
  flowTitle: string;
  kind: TriggerEndpointKind;
  webhookSecretRef?: string;
  dataSource: StudioDataSource;
  published: boolean;
  apiPublicUrl?: string;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Share “{flowTitle}”</DialogTitle>
          <DialogDescription>Generate and copy a live URL for this published automation.</DialogDescription>
        </DialogHeader>
        <div className="studio-frame-body">
          <TriggerEndpointShare
            flowSlug={flowSlug}
            kind={kind}
            webhookSecretRef={webhookSecretRef}
            dataSource={dataSource}
            published={published}
            apiPublicUrl={apiPublicUrl}
          />
        </div>
        <DialogFooter>
          <Button type="button" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
