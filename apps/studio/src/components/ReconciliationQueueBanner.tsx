'use client';

import { Badge } from '@archwayai/ui/ui';
import { ArrowRight, Info, ShieldAlert, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import type {
  ReconciliationCategory,
  ReconciliationItem,
  ReconciliationQueueSummary,
  ReconciliationSeverity,
} from '../lib/reconciliation-queue';
import { stepName } from '../lib/run-words';

export interface ReconciliationQueueBannerProps {
  readonly queue: ReconciliationQueueSummary;
  readonly activeCategory: ReconciliationCategory | null;
  readonly onSelectCategory: (category: ReconciliationCategory | null) => void;
  readonly onInspectItem?: (item: ReconciliationItem) => void;
  readonly buildInspectHref?: (item: ReconciliationItem) => string | null;
  readonly onResolveItem?: (item: ReconciliationItem, note?: string) => Promise<boolean | void> | boolean | void;
  readonly resolvingItemId?: string | null;
  readonly resolvingItemKey?: string | null;
  readonly resolvingRunId?: string | null;
  readonly onRetryDiscovery?: () => void;
  readonly onLoadMore?: () => Promise<void> | void;
  readonly loadingMore?: boolean;
}

const DEFAULT_VISIBLE_ITEMS = 3;

function severityTone(severity: ReconciliationSeverity): 'bad' | 'warn' | 'info' {
  if (severity === 'critical') return 'bad';
  if (severity === 'attention') return 'warn';
  return 'info';
}

function SeverityIcon({ severity }: { severity: ReconciliationSeverity }) {
  if (severity === 'critical') return <TriangleAlert size={14} aria-hidden="true" />;
  if (severity === 'attention') return <ShieldAlert size={14} aria-hidden="true" />;
  return <Info size={14} aria-hidden="true" />;
}

export function ReconciliationQueueBanner({
  queue,
  activeCategory,
  onSelectCategory,
  onInspectItem,
  buildInspectHref,
  onResolveItem,
  resolvingItemId,
  resolvingItemKey,
  resolvingRunId,
  onRetryDiscovery,
  onLoadMore,
  loadingMore = false,
}: ReconciliationQueueBannerProps) {
  const [expanded, setExpanded] = useState(false);
  const [notesByItemId, setNotesByItemId] = useState<Readonly<Record<string, string>>>({});

  if (queue.isHealthy) return null;

  if (queue.items.length === 0 && queue.discoveryState === 'unavailable') {
    return (
      <section
        className="studio-reconciliation-banner"
        data-reconciliation-queue="unavailable"
        aria-label="Operator reconciliation queue"
        role="alert"
      >
        <div className="studio-reconciliation-head">
          <div className="studio-reconciliation-title">
            <TriangleAlert size={16} aria-hidden="true" />
            <strong>Reconciliation discovery unavailable</strong>
            <span className="studio-muted">
              {queue.discoveryError ??
                'Older unresolved runs could not be checked right now. Recent runs remain visible below.'}
            </span>
          </div>
          <div className="studio-reconciliation-counts">
            <Badge tone="warn">Discovery unavailable</Badge>
            {onRetryDiscovery && (
              <button
                type="button"
                className="studio-button"
                data-reconciliation-retry="true"
                onClick={onRetryDiscovery}
              >
                Retry
              </button>
            )}
          </div>
        </div>
      </section>
    );
  }

  if (
    queue.items.length === 0 &&
    (queue.evidenceState === 'loading' || queue.discoveryState === 'loading')
  ) {
    return (
      <section
        className="studio-reconciliation-banner"
        data-reconciliation-queue="loading"
        aria-label="Operator reconciliation queue"
        role="status"
      >
        <div className="studio-reconciliation-head">
          <div className="studio-reconciliation-title">
            <Info size={16} aria-hidden="true" />
            <strong>Reconciliation &amp; recovery queue</strong>
            <span className="studio-muted">
              Loading persisted reconciliation and provenance summaries…
            </span>
          </div>
        </div>
      </section>
    );
  }

  if (queue.items.length === 0 && queue.discoveryState === 'partial') {
    return (
      <section
        className="studio-reconciliation-banner"
        data-reconciliation-queue="partial"
        aria-label="Operator reconciliation queue"
        role="status"
      >
        <div className="studio-reconciliation-head">
          <div className="studio-reconciliation-title">
            <ShieldAlert size={16} aria-hidden="true" />
            <strong>More unresolved runs may exist</strong>
            <span className="studio-muted">
              The current reconciliation scan reached its batch limit before checking all older runs.
            </span>
          </div>
          <div className="studio-reconciliation-counts">
            <Badge tone="warn">Partial scan</Badge>
            {onLoadMore && (
              <button
                type="button"
                className="studio-button"
                data-reconciliation-load-more="true"
                disabled={loadingMore}
                onClick={() => void onLoadMore()}
              >
                {loadingMore ? 'Loading more…' : 'Load more unresolved runs'}
              </button>
            )}
          </div>
        </div>
      </section>
    );
  }

  if (queue.items.length === 0 && queue.evidenceState === 'incomplete') {
    const missingCount = queue.incompleteRunIds.length;
    return (
      <section
        className="studio-reconciliation-banner"
        data-reconciliation-queue="incomplete"
        aria-label="Operator reconciliation queue"
        role="status"
      >
        <div className="studio-reconciliation-head">
          <div className="studio-reconciliation-title">
            <ShieldAlert size={16} aria-hidden="true" />
            <strong>Reconciliation status incomplete</strong>
            <span className="studio-muted">
              {missingCount}{' '}
              {missingCount === 1 ? 'run is missing' : 'runs are missing'} persisted reconciliation
              summary evidence. Open a run or refresh before assuming all runs are healthy.
            </span>
          </div>
          <div className="studio-reconciliation-counts">
            <Badge tone="warn">Summary unavailable</Badge>
          </div>
        </div>
      </section>
    );
  }

  const matchingItems = activeCategory
    ? queue.items.filter(item => item.category === activeCategory)
    : queue.items;

  const visibleItems =
    expanded || activeCategory !== null
      ? matchingItems
      : matchingItems.slice(0, DEFAULT_VISIBLE_ITEMS);
  const hiddenCount = matchingItems.length - visibleItems.length;

  return (
    <section
      className="studio-reconciliation-banner"
      data-reconciliation-queue="active"
      aria-label="Operator reconciliation queue"
    >
      <div className="studio-reconciliation-head">
        <div className="studio-reconciliation-title">
          <TriangleAlert size={16} aria-hidden="true" />
          <strong>Reconciliation &amp; recovery queue</strong>
          <span className="studio-muted">
            {queue.affectedRunIds.length}{' '}
            {queue.affectedRunIds.length === 1 ? 'run needs' : 'runs need'} operator attention
            {queue.evidenceState === 'incomplete'
              ? ` · ${queue.incompleteRunIds.length} run${queue.incompleteRunIds.length === 1 ? '' : 's'} missing summary evidence`
              : ''}
            {queue.hasMore || queue.scanTruncated || queue.discoveryState === 'partial'
              ? ' · Additional unresolved runs exist beyond this page'
              : ''}
          </span>
        </div>
        <div className="studio-reconciliation-counts">
          {queue.criticalCount > 0 && <Badge tone="bad">{queue.criticalCount} critical</Badge>}
          {queue.attentionCount > 0 && <Badge tone="warn">{queue.attentionCount} attention</Badge>}
          {queue.infoCount > 0 && <Badge tone="info">{queue.infoCount} info</Badge>}
          {activeCategory !== null && (
            <button
              type="button"
              className="studio-link-btn"
              onClick={() => onSelectCategory(null)}
            >
              Show all runs
            </button>
          )}
        </div>
      </div>

      {queue.discoveryState === 'unavailable' && (
        <div
          className="studio-reconciliation-head"
          data-reconciliation-discovery="unavailable"
          role="alert"
        >
          <div className="studio-reconciliation-title">
            <ShieldAlert size={14} aria-hidden="true" />
            <strong>Reconciliation discovery unavailable</strong>
            <span className="studio-muted">
              {queue.discoveryError ?? 'Older unresolved runs could not be checked right now.'}
            </span>
          </div>
          {onRetryDiscovery && (
            <button
              type="button"
              className="studio-button"
              data-reconciliation-retry="true"
              onClick={onRetryDiscovery}
            >
              Retry
            </button>
          )}
        </div>
      )}

      <div
        className="studio-reconciliation-chips"
        role="group"
        aria-label="Filter runs by reconciliation category"
      >
        {queue.activeCategories.map(category => {
          const pressed = activeCategory === category.category;
          return (
            <button
              key={category.category}
              type="button"
              className={`studio-reconciliation-chip${pressed ? ' is-active' : ''}`}
              aria-pressed={pressed}
              data-reconciliation-chip={category.category}
              data-severity={category.severity}
              onClick={() => onSelectCategory(pressed ? null : category.category)}
            >
              <span>{category.chipLabel}</span>
              <span className="studio-reconciliation-chip-count">({category.count})</span>
            </button>
          );
        })}
      </div>

      {visibleItems.length > 0 && (
        <ul className="studio-reconciliation-list" aria-label="Prioritized reconciliation items">
          {visibleItems.map(item => {
            const href = buildInspectHref ? buildInspectHref(item) : null;
            const itemId = item.id;
            const activeBusyId = resolvingItemId ?? resolvingItemKey ?? null;
            const isItemBusy =
              activeBusyId !== null
                ? activeBusyId === itemId
                : resolvingRunId === item.runId;
            return (
              <li
                key={item.id}
                className="studio-reconciliation-item"
                data-reconciliation-item={item.category}
                data-reconciliation-item-id={item.id}
                data-reconciliation-issue-key={item.issueKey}
                data-reconciliation-ledger-action={item.ledgerActionId}
                data-severity={item.severity}
              >
                <div className="studio-reconciliation-item-body">
                  <div className="studio-reconciliation-item-head">
                    <Badge tone={severityTone(item.severity)}>
                      <SeverityIcon severity={item.severity} />
                      <span>{item.categoryLabel}</span>
                    </Badge>
                    <strong>{item.title}</strong>
                  </div>
                  <p className="studio-reconciliation-reason">{item.reason}</p>
                  <p className="studio-reconciliation-next">
                    <span className="studio-field-label">Next step: </span>
                    {item.recoveryNextStep}
                  </p>
                </div>
                <div className="studio-reconciliation-item-actions">
                  {onResolveItem && (
                    <div
                      className="studio-reconciliation-resolve"
                      data-reconciliation-resolve={item.runId}
                      data-reconciliation-resolve-item={item.id}
                      data-reconciliation-resolve-issue={item.issueKey}
                    >
                      <input
                        type="text"
                        className="studio-input studio-reconciliation-note-input"
                        data-reconciliation-note-input={item.id}
                        aria-label={`Reconciliation note for ${item.title}`}
                        placeholder="Optional operator note"
                        disabled={isItemBusy}
                        value={notesByItemId[itemId] ?? ''}
                        onChange={event => {
                          const value = event.target.value;
                          setNotesByItemId(prev => ({ ...prev, [itemId]: value }));
                        }}
                      />
                      <button
                        type="button"
                        className="studio-button studio-reconciliation-resolve-btn"
                        data-reconciliation-resolve-btn={item.runId}
                        data-reconciliation-resolve-item-btn={item.id}
                        data-reconciliation-resolve-issue-btn={item.issueKey}
                        disabled={isItemBusy}
                        onClick={() => {
                          const noteText = (notesByItemId[itemId] ?? '').trim();
                          void Promise.resolve(onResolveItem(item, noteText || undefined))
                            .then(outcome => {
                              if (outcome === false) return;
                              setNotesByItemId(prev => {
                                if (!(itemId in prev)) return prev;
                                const next = { ...prev };
                                delete next[itemId];
                                return next;
                              });
                            })
                            .catch(() => {});
                        }}
                      >
                        {isItemBusy ? 'Reconciling…' : 'Mark reconciled'}
                        <span className="studio-sr-only">: {item.title}</span>
                      </button>
                    </div>
                  )}
                  {onInspectItem && (
                    <button
                      type="button"
                      className="studio-button studio-reconciliation-focus"
                      data-reconciliation-focus-item={item.id}
                      data-reconciliation-focus-action={item.ledgerActionId}
                      onClick={() => onInspectItem(item)}
                    >
                      Review run
                    </button>
                  )}
                  {href && (
                    <Link
                      className="studio-button studio-reconciliation-jump"
                      href={href}
                    >
                      <span>
                        {item.focusStepId
                          ? `Inspect ${stepName(item.focusStepId)}`
                          : 'Inspect trace'}
                      </span>
                      <ArrowRight size={13} aria-hidden="true" />
                    </Link>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {(hiddenCount > 0 ||
        (expanded && activeCategory === null && matchingItems.length > DEFAULT_VISIBLE_ITEMS) ||
        queue.hasMore ||
        queue.scanTruncated ||
        queue.discoveryState === 'partial') && (
        <div className="studio-reconciliation-foot">
          {hiddenCount > 0 && (
            <button
              type="button"
              className="studio-link-btn"
              onClick={() => setExpanded(true)}
            >
              Show {hiddenCount} more {hiddenCount === 1 ? 'item' : 'items'}
            </button>
          )}
          {expanded && activeCategory === null && matchingItems.length > DEFAULT_VISIBLE_ITEMS && (
            <button
              type="button"
              className="studio-link-btn"
              onClick={() => setExpanded(false)}
            >
              Show fewer items
            </button>
          )}
          {(queue.hasMore || queue.scanTruncated || queue.discoveryState === 'partial') && onLoadMore && (
            <button
              type="button"
              className="studio-button"
              data-reconciliation-load-more="true"
              disabled={loadingMore}
              onClick={() => void onLoadMore()}
            >
              {loadingMore ? 'Loading more…' : 'Load more unresolved runs'}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
