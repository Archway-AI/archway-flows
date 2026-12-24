'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ArrowRight, ExternalLink, FileUp, Plus, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  WEBHOOK_PROVIDERS,
  importN8nWorkflow,
  isN8nWorkflowDocument,
  scanRawSecrets,
  validateFlowDefinition,
  type N8nImportResult,
} from '@archwayai/flows-config';
import { ExtensionRegistry } from '@archwayai/flows-extensions';
import { useFlowsFrame } from '../../components/FlowsAppFrame';
import { ImportFlowModal } from '../../components/ImportFlowModal';
import { appName, categoryName } from '../../lib/app-names';
import { buildActionLedgerUrl } from '../../lib/api-client';
import { ensureBrowserBuffer } from '../../lib/browser-shims/ensure-buffer';
import { validateStudioUiMetadata } from '../../lib/graph';
import {
  createTemplateCopy,
  describeFlowTrigger,
  filterDirectoryEntries,
  filterTemplates,
  isSlugConflictError,
  normalizeDirectoryTab,
  type DirectoryTab,
  summarizeDirectory,
} from '../../lib/overview';
import { listAllStudioTemplates } from '../../lib/standalone-catalog';
import { handleTablistKeyDown } from '../../lib/tabs';
import { getStudioDataSource } from '../../lib/studio-data-source';
import type { ExtensionManifest, StudioFlow, StudioFlowSummary, StudioRun } from '../../lib/types';

const DIRECTORY_TABS: readonly DirectoryTab[] = ['workflows', 'templates'];

ensureBrowserBuffer();

type Resource<T> =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; data: T };

function useResource<T>(load: () => Promise<T>) {
  const [value, setValue] = useState<Resource<T>>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setValue({ state: 'loading' });
    load().then(
      data => {
        if (live) setValue({ state: 'ready', data });
      },
      error => {
        if (live) {
          setValue({
            state: 'error',
            message: error instanceof Error ? error.message : 'Unable to load data',
          });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [load, attempt]);

  return [value, () => setAttempt(count => count + 1)] as const;
}

function ResourceView<T>({
  value,
  retry,
  children,
}: {
  value: Resource<T>;
  retry: () => void;
  children: (data: T) => ReactNode;
}) {
  if (value.state === 'loading') {
    return (
      <div aria-busy="true" aria-label="Loading">
        <div className="studio-skeleton" />
        <div className="studio-skeleton" />
        <div className="studio-skeleton" />
      </div>
    );
  }
  if (value.state === 'error') {
    return (
      <div className="studio-error" role="alert">
        <p>{value.message}</p>
        <button type="button" className="studio-button" onClick={retry}>
          Try again
        </button>
      </div>
    );
  }
  return children(value.data);
}

function useUrlFilters() {
  const search = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  function setParam(updates: Record<string, string>) {
    const params = new URLSearchParams(search.toString());
    for (const [key, value] of Object.entries(updates)) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    router.replace(`${pathname}${params.size ? `?${params}` : ''}`, { scroll: false });
  }

  return { search, setParam };
}

interface FlowDirectoryEntry {
  flow: StudioFlow;
  status: string;
}

export function FlowsDirectory({ apiEnabled = false }: { apiEnabled?: boolean }) {
  const frame = useFlowsFrame();
  const canCreateFlow =
    !frame?.consoleConfigured ||
    frame.orgRole === 'owner' ||
    frame.orgRole === 'admin' ||
    frame.orgRole === 'editor';
  const dataSource = useMemo(() => getStudioDataSource(apiEnabled), [apiEnabled]);
  const loadFlows = useCallback(async (): Promise<FlowDirectoryEntry[]> => {
    const [flows, summaries] = await Promise.all([
      dataSource.listFlows(),
      dataSource.listFlowSummaries(),
    ]);
    const statusBySlug = new Map<string, StudioFlowSummary>(
      summaries.map(summary => [summary.slug, summary]),
    );
    return flows.map(flow => ({
      flow,
      status: statusBySlug.get(flow.slug)?.status ?? 'draft',
    }));
  }, [dataSource]);

  const [resource, retry] = useResource(loadFlows);
  const { search, setParam } = useUrlFilters();
  const query = search.get('q') ?? '';
  const statusFilter = search.get('status') ?? '';
  const category = search.get('category') ?? '';
  const app = search.get('app') ?? '';
  const router = useRouter();
  const templates = useMemo(() => listAllStudioTemplates(), []);
  const [templateError, setTemplateError] = useState('');
  const [cloningSlug, setCloningSlug] = useState<string | null>(null);
  const [createMode, setCreateMode] = useState<'blank' | 'import' | null>(null);
  const [blankTitle, setBlankTitle] = useState('');
  const [blankSlug, setBlankSlug] = useState('');
  const [blankTrigger, setBlankTrigger] = useState('manual');
  const [blankBusy, setBlankBusy] = useState(false);
  const [importText, setImportText] = useState('');
  const [importSlug, setImportSlug] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [importModalOpen, setImportModalOpen] = useState(false);

  const importPreview = useMemo<{ kind: 'n8n'; result: N8nImportResult } | { kind: 'native'; definition: StudioFlow } | { kind: 'error'; message: string } | null>(() => {
    if (!importText.trim()) return null;
    try {
      const parsed: unknown = JSON.parse(importText);
      if (isN8nWorkflowDocument(parsed)) {
        const result = importN8nWorkflow(parsed, {
          ...(importSlug.trim() ? { slug: importSlug.trim() } : {}),
        });
        return { kind: 'n8n', result };
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as Record<string, unknown>).schema === 'archway.flows.definition.v1') {
        const rec = parsed as Record<string, unknown>;
        if (
          typeof rec.slug !== 'string' ||
          typeof rec.title !== 'string' ||
          !rec.trigger ||
          typeof rec.trigger !== 'object' ||
          Array.isArray(rec.trigger) ||
          !Array.isArray(rec.nodes) ||
          !Array.isArray(rec.edges)
        ) {
          return { kind: 'error', message: 'Flow JSON must include slug, title, trigger, nodes, and edges.' };
        }
        if (scanRawSecrets(parsed).length > 0) {
          return { kind: 'error', message: 'Raw secrets are forbidden in imported flow definitions.' };
        }
        const uiError = validateStudioUiMetadata(rec.ui);
        if (uiError) {
          return { kind: 'error', message: uiError };
        }
        const def = structuredClone(parsed as StudioFlow);
        if (importSlug.trim()) def.slug = importSlug.trim();
        const check = validateFlowDefinition(def, { strict: true });
        if (!check.ok) {
          const firstError = check.findings.find(f => f.severity === 'error')?.message ?? 'Invalid flow definition.';
          return { kind: 'error', message: firstError };
        }
        return { kind: 'native', definition: def };
      }
      return { kind: 'error', message: 'Paste an n8n workflow export JSON or an archway.flows.definition.v1 JSON.' };
    } catch (reason) {
      return { kind: 'error', message: reason instanceof Error ? reason.message : 'Invalid JSON' };
    }
  }, [importText, importSlug]);

  async function createBlankFlow() {
    if (blankBusy) return;
    const title = blankTitle.trim() || 'Untitled automation';
    const rawSlug = blankSlug.trim() || title.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    const slug = /^[a-z][a-z0-9-]{1,62}$/.test(rawSlug) ? rawSlug : `flow-${Date.now().toString(36)}`;
    setBlankBusy(true);
    setTemplateError('');
    try {
      const trigger: StudioFlow['trigger'] = blankTrigger.startsWith('webhook:')
        ? { id: 'start', type: 'webhook', provider: blankTrigger.slice('webhook:'.length) }
        : blankTrigger === 'schedule'
          ? { id: 'start', type: 'schedule', cron: '0 9 * * *', timezone: 'UTC' }
          : blankTrigger === 'form'
            ? { id: 'start', type: 'form', authMode: 'public_signed', title, submitLabel: 'Submit', fields: [{ name: 'summary', label: 'Summary', type: 'string', required: true }] }
            : blankTrigger === 'chat'
              ? { id: 'start', type: 'chat', authMode: 'public_signed', welcomeMessage: 'How can I help?', maxMessageBytes: 4096 }
              : { id: 'start', type: blankTrigger };
      const draft: StudioFlow = {
        schema: 'archway.flows.definition.v1',
        slug,
        title,
        tenant: { connectProfileSlug: 'default' },
        trigger,
        nodes: [{ id: 'done', type: 'noop', title: 'Done' }],
        edges: [{ from: 'start', port: 'out', to: 'done' }],
      };
      const saved = dataSource.createNewFlow
        ? await dataSource.createNewFlow(draft)
        : await dataSource.saveDraft(draft);
      router.push(`/flows/${encodeURIComponent(saved.slug)}?mode=edit`);
    } catch (reason) {
      setTemplateError(
        isSlugConflictError(reason)
          ? `An automation with the slug "${slug}" already exists.`
          : reason instanceof Error
            ? reason.message
            : 'Unable to create the automation',
      );
    } finally {
      setBlankBusy(false);
    }
  }

  async function commitImportedFlow() {
    if (
      importBusy ||
      !importPreview ||
      importPreview.kind === 'error' ||
      (importPreview.kind === 'n8n' && !importPreview.result.ok)
    ) {
      return;
    }
    setImportBusy(true);
    setTemplateError('');
    const explicitSlug = importSlug.trim();
    try {
      const baseCandidate = structuredClone(
        importPreview.kind === 'n8n'
          ? (importPreview.result.definition as unknown as StudioFlow)
          : importPreview.definition,
      );
      if (!dataSource.createNewFlow) {
        const saved = await dataSource.saveDraft(baseCandidate);
        router.push(`/flows/${encodeURIComponent(saved.slug)}?mode=edit`);
        return;
      }
      if (explicitSlug) {
        baseCandidate.slug = explicitSlug;
        const saved = await dataSource.createNewFlow(baseCandidate);
        router.push(`/flows/${encodeURIComponent(saved.slug)}?mode=edit`);
        return;
      }
      const existing = new Set((await dataSource.listFlowSummaries()).map(f => f.slug));
      let suffix = 1;
      let nextSlug = baseCandidate.slug;
      while (existing.has(nextSlug)) {
        suffix += 1;
        nextSlug = `${baseCandidate.slug.slice(0, 56)}-${suffix}`;
      }
      for (let attempt = 0; attempt < 10; attempt++) {
        const attemptCandidate = structuredClone(baseCandidate);
        attemptCandidate.slug = nextSlug;
        try {
          const saved = await dataSource.createNewFlow(attemptCandidate);
          router.push(`/flows/${encodeURIComponent(saved.slug)}?mode=edit`);
          return;
        } catch (err) {
          if (!isSlugConflictError(err)) throw err;
          suffix += 1;
          nextSlug = `${baseCandidate.slug.slice(0, 56)}-${suffix}`;
        }
      }
      throw new Error(`Unable to allocate a unique slug for "${baseCandidate.slug}".`);
    } catch (reason) {
      setTemplateError(
        isSlugConflictError(reason) && explicitSlug
          ? `An automation with the slug "${explicitSlug}" already exists.`
          : reason instanceof Error
            ? reason.message
            : 'Unable to import the automation',
      );
    } finally {
      setImportBusy(false);
    }
  }

  async function cloneTemplate(slug: string, title: string) {
    if (cloningSlug) return;
    setCloningSlug(slug);
    setTemplateError('');
    try {
      if (!dataSource.createFlowFromTemplate) throw new Error('Template cloning is unavailable from this data source.');
      const createFromTemplate = dataSource.createFlowFromTemplate;
      const existing = (await dataSource.listFlowSummaries()).map(flow => flow.slug);
      const flow = await createTemplateCopy(slug, existing, newSlug => createFromTemplate(slug, newSlug, `${title} copy`));
      router.push(`/flows/${encodeURIComponent(flow.slug)}?mode=edit`);
    } catch (reason) {
      setTemplateError(
        reason instanceof Error && reason.message
          ? `Could not create an automation from “${title}”: ${reason.message}`
          : `Could not create an automation from “${title}”.`,
      );
    } finally {
      setCloningSlug(null);
    }
  }

  const tab = normalizeDirectoryTab(search.get('tab'));

  function selectDirectoryTab(next: DirectoryTab) {
    setParam({ tab: next === 'templates' ? 'templates' : '' });
  }
  const entries = resource.state === 'ready' ? resource.data : [];
  const summary = summarizeDirectory(entries, templates.length);
  const visibleTemplates = filterTemplates(templates, category, app);
  const templateCategories = [...new Set(templates.map(template => categoryName(template.category)))].sort((a, b) =>
    a.localeCompare(b),
  );
  const templateApps = [...new Set(templates.flatMap(template => [...template.apps]))].sort((a, b) =>
    appName(a).localeCompare(appName(b)),
  );
  const kpiValue = (value: number) => (resource.state === 'ready' ? value : '–');

  function selectCreateMode(next: 'blank' | 'import') {
    setCreateMode(current => (current === next ? null : next));
    setTemplateError('');
  }

  function renderTemplateCard(template: (typeof templates)[number], compact = false) {
    return (
      <li key={template.slug} className={`studio-template-card${compact ? ' is-compact' : ''}`}>
        <div className="studio-template-card-head">
          <span className="studio-template-category">{categoryName(template.category)}</span>
          <strong>{template.title}</strong>
        </div>
        {!compact && <p className="studio-muted">{template.description}</p>}
        <div className="studio-template-card-foot">
          <span className="studio-template-apps">{template.apps.map(appName).join(' · ')}</span>
          {canCreateFlow ? (
            <button
              type="button"
              className="studio-button"
              disabled={cloningSlug !== null}
              onClick={() => void cloneTemplate(template.slug, template.title)}
            >
              {cloningSlug === template.slug ? 'Creating…' : 'Use template'}
            </button>
          ) : (
            <span className="studio-muted">Read-only</span>
          )}
        </div>
      </li>
    );
  }

  return (
    <div className="studio-page studio-overview">
      <div className="studio-overview-head">
        <p className="studio-page-lead">Inspect, validate, and edit automations in this organization.</p>
        {canCreateFlow && (
          <div className="studio-toolbar-group">
            <button
              type="button"
              className="studio-button"
              onClick={() => {
                setImportModalOpen(true);
                setTemplateError('');
              }}
            >
              <FileUp size={14} aria-hidden="true" />
              <span>Import workflow</span>
            </button>
            <button
              type="button"
              className="studio-button studio-primary"
              aria-expanded={createMode !== null}
              onClick={() => {
                setCreateMode(current => (current ? null : 'blank'));
                setTemplateError('');
              }}
            >
              <Plus size={14} aria-hidden="true" />
              <span>New automation</span>
            </button>
          </div>
        )}
      </div>

      <ImportFlowModal
        open={importModalOpen}
        dataSource={dataSource}
        onClose={() => setImportModalOpen(false)}
        onImportedFlow={saved => {
          router.push(`/flows/${encodeURIComponent(saved.slug)}?mode=edit`);
        }}
      />

      {canCreateFlow && createMode !== null && (
        <section className="studio-create-panel" aria-label="New automation">
          <div className="studio-create-panel-head">
            <div className="studio-segmented" role="group" aria-label="Start from">
              <button
                type="button"
                className="studio-segment-btn"
                aria-pressed={createMode === 'blank'}
                onClick={() => selectCreateMode('blank')}
              >
                <Plus size={13} aria-hidden="true" />
                <span>Start empty</span>
              </button>
              <button
                type="button"
                className="studio-segment-btn"
                aria-pressed={createMode === 'import'}
                onClick={() => selectCreateMode('import')}
              >
                <FileUp size={13} aria-hidden="true" />
                <span>Import n8n / JSON</span>
              </button>
            </div>
            <button type="button" className="studio-icon-button" aria-label="Close new automation" onClick={() => setCreateMode(null)}>
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        {canCreateFlow && createMode === 'blank' && (
          <section className="studio-card-panel" aria-label="Create an automation">
            <h2>New automation</h2>
            <div className="studio-filters">
              <input
                className="studio-input"
                aria-label="New automation title"
                placeholder="Order escalation"
                value={blankTitle}
                onChange={event => setBlankTitle(event.target.value)}
              />
              <input
                className="studio-input mono"
                aria-label="New automation slug"
                placeholder="order-escalation (auto if empty)"
                value={blankSlug}
                onChange={event => setBlankSlug(event.target.value)}
              />
              <select
                className="studio-input"
                aria-label="Initial trigger"
                value={blankTrigger}
                onChange={event => setBlankTrigger(event.target.value)}
              >
                <option value="manual">Manual trigger</option>
                <option value="webhook">Webhook trigger (Archway)</option>
                {WEBHOOK_PROVIDERS.filter(p => p.id !== 'archway').map(provider => (
                  <option key={provider.id} value={`webhook:${provider.id}`}>
                    {provider.name} webhook ({provider.category})
                  </option>
                ))}
                <option value="schedule">Schedule trigger (cron)</option>
                <option value="form">Form trigger</option>
                <option value="chat">Chat trigger</option>
              </select>
              <button
                type="button"
                className="studio-button studio-primary"
                disabled={blankBusy}
                onClick={() => void createBlankFlow()}
              >
                {blankBusy ? 'Creating…' : 'Create & open'}
              </button>
            </div>
          </section>
        )}

        {canCreateFlow && createMode === 'import' && (
          <section className="studio-card-panel" aria-label="Import n8n or Flow JSON">
            <h2>Import n8n workflow or Flow JSON</h2>
            <p className="studio-muted">
              Paste an n8n export JSON (nodes + connections) or native archway.flows.definition.v1 JSON. Raw n8n credentials are stripped automatically.
            </p>
            <div className="studio-filters">
              <input
                type="file"
                accept="application/json,.json"
                aria-label="Upload n8n or Flow JSON file"
                onChange={event => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) {
                    void file.text().then(text => setImportText(text)).catch(() => setTemplateError('Unable to read file'));
                  }
                }}
              />
              <input
                className="studio-input mono"
                aria-label="Override imported flow slug"
                placeholder="Optional custom slug"
                value={importSlug}
                onChange={event => setImportSlug(event.target.value)}
              />
            </div>
            <textarea
              className="studio-input mono"
              rows={7}
              aria-label="Workflow JSON to import"
              placeholder='{"name": "Shopify Paid Orders", "nodes": [...], "connections": {...}}'
              value={importText}
              onChange={event => setImportText(event.target.value)}
            />
            {importPreview?.kind === 'error' && (
              <p className="studio-error" role="alert">{importPreview.message}</p>
            )}
            {importPreview?.kind === 'n8n' && (
              <div className="studio-diff-box">
                <p>
                  <strong>{importPreview.result.report.sourceName}</strong> (n8n workflow)
                </p>
                <div className="studio-chip-row">
                  <span className="studio-badge">{importPreview.result.report.mappedNodes} mapped</span>
                  <span className="studio-badge">{importPreview.result.report.fallbackNodes} placeholder</span>
                  <span className="studio-badge">{importPreview.result.report.translatedExpressions} expressions</span>
                  <span className="studio-badge">{importPreview.result.report.strippedCredentials} credentials stripped</span>
                </div>
                {!importPreview.result.ok && (
                  <div className="studio-error" role="alert">
                    <p>Imported draft has validation errors that must be resolved before saving:</p>
                    <ul>
                      {importPreview.result.report.validation.findings
                        .filter(finding => finding.severity === 'error')
                        .slice(0, 8)
                        .map((finding, idx) => (
                          <li key={`${finding.rule}-${idx}`}>
                            <code className="mono">{finding.rule}</code>: {finding.message}
                          </li>
                        ))}
                    </ul>
                  </div>
                )}
                {importPreview.result.report.warnings.length > 0 && (
                  <ul>
                    {importPreview.result.report.warnings.slice(0, 8).map((warning, idx) => (
                      <li key={`${warning.code}-${idx}`} className="studio-muted">
                        <code className="mono">{warning.code}</code>: {warning.message}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {importPreview?.kind === 'native' && (
              <p className="studio-muted">
                Native Archway Flow detected: <code className="mono">{importPreview.definition.slug}</code> ({importPreview.definition.nodes.length} nodes).
              </p>
            )}
            <div className="studio-toolbar-group">
              <button
                type="button"
                className="studio-button studio-primary"
                disabled={
                  importBusy ||
                  !importPreview ||
                  importPreview.kind === 'error' ||
                  (importPreview.kind === 'n8n' && !importPreview.result.ok)
                }
                onClick={() => void commitImportedFlow()}
              >
                {importBusy ? 'Importing…' : 'Import & open in Studio'}
              </button>
            </div>
          </section>
        )}

        </section>
      )}

      <dl className="studio-kpi-bar" aria-label="Automation summary">
        <div className="studio-kpi-card">
          <dt>Automations</dt>
          <dd className="mono">{kpiValue(summary.total)}</dd>
        </div>
        <div className="studio-kpi-card">
          <dt>Active</dt>
          <dd className="mono">{kpiValue(summary.active)}</dd>
        </div>
        <div className="studio-kpi-card">
          <dt>Drafts</dt>
          <dd className="mono">{kpiValue(summary.drafts)}</dd>
        </div>
        <div className="studio-kpi-card">
          <dt>Starter templates</dt>
          <dd className="mono">{summary.templates}</dd>
        </div>
      </dl>

      <div
        className="studio-segmented studio-overview-tabs"
        role="tablist"
        aria-label="Overview sections"
        onKeyDown={event => handleTablistKeyDown(event, DIRECTORY_TABS, tab, selectDirectoryTab)}
      >
        <button
          type="button"
          role="tab"
          id="studio-overview-tab-workflows"
          aria-controls="studio-overview-panel-workflows"
          className="studio-segment-btn"
          aria-selected={tab === 'workflows'}
          tabIndex={tab === 'workflows' ? 0 : -1}
          onClick={() => selectDirectoryTab('workflows')}
        >
          Automations <span className="studio-count mono">{kpiValue(entries.length)}</span>
        </button>
        <button
          type="button"
          role="tab"
          id="studio-overview-tab-templates"
          aria-controls="studio-overview-panel-templates"
          className="studio-segment-btn"
          aria-selected={tab === 'templates'}
          tabIndex={tab === 'templates' ? 0 : -1}
          onClick={() => selectDirectoryTab('templates')}
        >
          Templates <span className="studio-count mono">{templates.length}</span>
        </button>
      </div>

      {templateError && (
        <div className="studio-banner is-error studio-overview-alert" role="alert">
          <span>{templateError}</span>
          <button type="button" className="studio-button" onClick={() => setTemplateError('')}>
            Dismiss
          </button>
        </div>
      )}

      <section
        role="tabpanel"
        id="studio-overview-panel-templates"
        aria-labelledby="studio-overview-tab-templates"
        hidden={tab !== 'templates'}
      >
        <div className="studio-filters">
          <select className="studio-input" aria-label="Template category" value={category} onChange={event => setParam({ category: event.target.value })}>
            <option value="">All categories</option>
            {templateCategories.map(value => (
              <option key={value}>{value}</option>
            ))}
          </select>
          <select className="studio-input" aria-label="Template app" value={app} onChange={event => setParam({ app: event.target.value })}>
            <option value="">All apps</option>
            {templateApps.map(slug => (
              <option key={slug} value={slug}>
                {appName(slug)}
              </option>
            ))}
          </select>
        </div>
        {visibleTemplates.length ? (
          <ul className="studio-template-grid">{visibleTemplates.map(template => renderTemplateCard(template))}</ul>
        ) : (
          <div className="studio-empty">
            <p>No templates match the active filters.</p>
            <button type="button" className="studio-button" onClick={() => setParam({ category: '', app: '' })}>
              Clear filters
            </button>
          </div>
        )}
      </section>
      <section
        role="tabpanel"
        id="studio-overview-panel-workflows"
        aria-labelledby="studio-overview-tab-workflows"
        hidden={tab !== 'workflows'}
      >
        <div className="studio-filters">
          <input
            className="studio-input"
            aria-label="Search automations"
            placeholder="Search automations"
            value={query}
            onChange={event => setParam({ q: event.target.value })}
          />
          <select
            className="studio-input"
            aria-label="Automation status"
            value={statusFilter}
            onChange={event => setParam({ status: event.target.value })}
          >
            <option value="">All statuses</option>
            <option value="active">Active</option>
            <option value="draft">Draft</option>
            <option value="inactive">Inactive</option>
          </select>
        </div>

        <ResourceView value={resource} retry={retry}>
          {loaded => {
            if (!loaded.length) {
              return (
                <div className="studio-empty studio-overview-empty">
                  <p>
                    {canCreateFlow
                      ? 'No automations yet. Start from a template, or make a new one.'
                      : 'No automations in this organization yet.'}
                  </p>
                  {canCreateFlow && (
                    <>
                      <h2 className="studio-overview-subhead">Start from a template</h2>
                      <ul className="studio-template-grid is-strip">
                        {templates.slice(0, 4).map(template => renderTemplateCard(template, true))}
                      </ul>
                    </>
                  )}
                  <button type="button" className="studio-button" onClick={() => setParam({ tab: 'templates' })}>
                    <span>Browse all {templates.length} templates</span>
                    <ArrowRight size={14} aria-hidden="true" />
                  </button>
                </div>
              );
            }

            const filtered = filterDirectoryEntries(loaded, query, statusFilter);
            if (!filtered.length) {
              return (
                <div className="studio-empty">
                  <p>No automations match the active filters.</p>
                  <button type="button" className="studio-button" onClick={() => setParam({ q: '', status: '' })}>
                    Clear filters
                  </button>
                </div>
              );
            }

            return (
              <ul className="studio-flow-cards" aria-label="Automations">
                {filtered.map(({ flow, status }) => (
                  <li key={flow.slug}>
                    <Link className="studio-flow-card" href={`/flows/${encodeURIComponent(flow.slug)}`}>
                      <span className="studio-flow-card-copy">
                        <strong>{flow.title}</strong>
                        <span className="studio-flow-card-meta">
                          <span className="mono">{flow.slug}</span>
                          <span className="studio-trigger-badge">{describeFlowTrigger(flow)}</span>
                          <span>
                            {flow.nodes.length} step{flow.nodes.length === 1 ? '' : 's'}
                          </span>
                        </span>
                        {flow.description && <span className="studio-muted">{flow.description}</span>}
                      </span>
                      <span className={`studio-live-pill${status === 'active' ? ' is-on' : ''}`}>
                        <span className="studio-live-dot" aria-hidden="true" />
                        <span>{status === 'active' ? 'Active' : status === 'draft' ? 'Draft' : status.charAt(0).toUpperCase() + status.slice(1)}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            );
          }}
        </ResourceView>
      </section>
    </div>
  );
}

export function RunsDirectory({
  apiEnabled = false,
  actionLedgerUrl,
}: {
  apiEnabled?: boolean;
  actionLedgerUrl?: string;
}) {
  const dataSource = useMemo(() => getStudioDataSource(apiEnabled), [apiEnabled]);
  const [resource, retry] = useResource(
    useCallback(() => dataSource.listRuns(), [dataSource]),
  );
  const { search, setParam } = useUrlFilters();
  const statusFilter = search.get('status') ?? '';
  const flowFilter = search.get('flow') ?? '';

  return (
    <div className="studio-page">
      <p className="studio-page-lead">
        Inspect automation executions, step traces, and Action Ledger receipts.
      </p>

      <div className="studio-filters">
        <input
          className="studio-input"
          aria-label="Filter by flow slug"
          placeholder="Filter by flow slug"
          value={flowFilter}
          onChange={event => setParam({ flow: event.target.value })}
        />
        <select
          className="studio-input"
          aria-label="Run status"
          value={statusFilter}
          onChange={event => setParam({ status: event.target.value })}
        >
          <option value="">All statuses</option>
          {['succeeded', 'failed', 'running', 'waiting_approval', 'cancelled'].map(status => (
            <option key={status} value={status}>
              {status.replaceAll('_', ' ')}
            </option>
          ))}
        </select>
      </div>

      <ResourceView value={resource} retry={retry}>
        {(runs: StudioRun[]) => {
          const filtered = runs.filter(
            run =>
              (!statusFilter || run.status === statusFilter) &&
              (!flowFilter || run.flowSlug.toLowerCase().includes(flowFilter.toLowerCase())),
          );

          if (!runs.length) {
            return (
              <div className="studio-empty">
                <p>No runs yet. Open an automation and start a test run to see one here.</p>
                <Link className="studio-button" href="/">
                  See automations
                </Link>
              </div>
            );
          }

          if (!filtered.length) {
            return (
              <div className="studio-empty">
                <p>No runs match the active filters.</p>
                <button
                  type="button"
                  className="studio-button"
                  onClick={() => setParam({ flow: '', status: '' })}
                >
                  Clear filters
                </button>
              </div>
            );
          }

          return (
            <div className="studio-table-wrap">
              <table className="studio-table">
                <thead>
                  <tr>
                    <th>Run</th>
                    <th>Automation</th>
                    <th>Status</th>
                    <th>Started</th>
                    <th>Duration</th>
                    <th>Action Ledger</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(run => {
                    const actionStep = run.steps?.find(step => Boolean(step.actionId));
                    const ledgerHref =
                      actionStep?.actionId && actionLedgerUrl
                        ? buildActionLedgerUrl(actionLedgerUrl, actionStep.actionId)
                        : null;
                    return (
                      <tr key={run.id}>
                        <td>
                          <Link
                            href={`/flows/${encodeURIComponent(run.flowSlug)}?tab=runs&run=${encodeURIComponent(run.id)}`}
                            className="mono"
                          >
                            {run.id}
                          </Link>
                        </td>
                        <td className="mono">{run.flowSlug}</td>
                        <td>{run.status.replaceAll('_', ' ')}</td>
                        <td className="mono">{run.startedAt ?? 'Pending'}</td>
                        <td className="mono">
                          {run.durationMs === undefined ? 'Pending' : `${run.durationMs} ms`}
                        </td>
                        <td>
                          {ledgerHref ? (
                            <a
                              className="studio-inline-link"
                              href={ledgerHref}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              <span>Inspect request</span>
                              <ExternalLink size={13} aria-hidden="true" />
                            </a>
                          ) : (
                            <span className="studio-muted">None</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          );
        }}
      </ResourceView>
    </div>
  );
}

export function ExtensionsDirectory({ apiEnabled = false }: { apiEnabled?: boolean }) {
  const dataSource = useMemo(() => getStudioDataSource(apiEnabled), [apiEnabled]);
  const [resource, retry] = useResource(
    useCallback(() => dataSource.listExtensions(), [dataSource]),
  );

  return (
    <div className="studio-page">
      <p className="studio-page-lead">
        Registered estate manifests, operations, pickers, and pinned schema hashes.
      </p>

      <ResourceView value={resource} retry={retry}>
        {(manifests: ExtensionManifest[]) => {
          if (!manifests.length) {
            return (
              <div className="studio-empty">
                <p>No extensions are registered.</p>
                <button type="button" className="studio-button" onClick={retry}>
                  Refresh catalog
                </button>
              </div>
            );
          }

          const registry = new ExtensionRegistry();
          manifests.forEach(manifest => registry.register(manifest));
          const descriptors = registry.exportConnectToolDescriptors();

          return (
            <div className="studio-table-wrap">
              <table className="studio-table">
                <thead>
                  <tr>
                    <th>Extension</th>
                    <th>Kind</th>
                    <th>Operation</th>
                    <th>Schema hash</th>
                  </tr>
                </thead>
                <tbody>
                  {manifests.flatMap(manifest =>
                    (['triggers', 'queries', 'actions', 'pickers'] as const).flatMap(kind =>
                      manifest[kind].map(item => (
                        <tr key={`${manifest.appSlug}-${item.id}`}>
                          <td>{manifest.title}</td>
                          <td>{kind}</td>
                          <td>
                            <strong>{item.title}</strong>
                            <p className="studio-muted mono">{item.id}</p>
                          </td>
                          <td className="mono studio-hash-cell">
                            {'toolOrOperation' in item
                              ? descriptors[item.connectToolName ?? item.toolOrOperation]
                                  ?.schemaHash ?? 'Not pinned'
                              : 'Not applicable'}
                          </td>
                        </tr>
                      )),
                    ),
                  )}
                </tbody>
              </table>
            </div>
          );
        }}
      </ResourceView>
    </div>
  );
}
