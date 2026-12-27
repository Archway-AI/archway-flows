'use client';

import {
  ArrowLeft,
  Package,
  Blocks,
  Bot,
  ChevronRight,
  Code2,
  GitBranch,
  Clock,
  Search,
  Shuffle,
  UserCheck,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { ServiceIcon } from './list-parts';
import { stepName } from '../lib/run-words';
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  buildPaletteTaxonomy,
  isImeComposingKeyEvent,
  nextPickerIndex,
  resolvePickerEscape,
  resolvePickerOpener,
  searchPaletteItems,
  type PaletteTaxonomyId,
} from '../lib/palette';
import type { PaletteItem } from '../lib/types';

const CATEGORY_ICONS: Record<PaletteTaxonomyId, LucideIcon> = {
  ai: Bot,
  apps: Blocks,
  data: Shuffle,
  flow: GitBranch,
  core: Code2,
  human: UserCheck,
  triggers: Zap,
};

interface NodePaletteProps {
  liveTools?: ReadonlySet<string>;
  items: readonly PaletteItem[];
  onAdd: (item: PaletteItem) => void;
  onClose: () => void;
  focusToken?: number;
  insertAfterLabel?: string;
  excludeTriggers?: boolean;
  replaceStart?: boolean;
}

interface PickerRow {
  section?: string;
  key: string;
  title: string;
  description: string;
  icon?: LucideIcon;
  mark?: string;
  slug?: string;
  count?: number;
  badge?: string;
  item?: PaletteItem;
  onActivate: () => void;
}

function PickerRowButton({
  row,
  index,
  active,
  register,
  onFocusRow,
}: {
  row: PickerRow;
  index: number;
  active: boolean;
  register: (index: number, element: HTMLButtonElement | null) => void;
  onFocusRow: (index: number) => void;
}) {
  const item = row.item;
  const Icon = row.icon ?? (item?.type === 'wait' ? Clock : item?.type === 'approval' ? UserCheck : item?.type === 'branch' ? GitBranch : undefined);
  if (item) {
    return (
      <li>
        <button
          ref={element => register(index, element)}
          type="button"
          className={`studio-picker-leaf${active ? ' is-active' : ''}`}
          draggable
          onFocus={() => onFocusRow(index)}
          onDragStart={event => {
            event.dataTransfer.setData('application/flows-palette', item.id);
            event.dataTransfer.effectAllowed = 'copy';
          }}
          onClick={row.onActivate}
        >
          {Icon && <span className="studio-picker-row-icon"><Icon size={16} /></span>}
          <span className="studio-picker-leaf-copy">
            <strong>{row.title}</strong>
            <span className="studio-picker-leaf-desc">{row.description}</span>
          </span>
          <span className="studio-picker-leaf-end">
            {row.badge && <span className="studio-picker-badge">{row.badge}</span>}
            <ChevronRight size={14} aria-hidden="true" />
          </span>
        </button>
      </li>
    );
  }
  return (
    <li>
      <button
        ref={element => register(index, element)}
        type="button"
        className={`studio-picker-row${active ? ' is-active' : ''}`}
        onFocus={() => onFocusRow(index)}
        onClick={row.onActivate}
      >
        {(row.slug || Icon || row.mark) && <span className="studio-picker-row-icon" aria-hidden="true">
          {row.slug ? <ServiceIcon slug={row.slug} /> : Icon ? <Icon size={16} /> : row.mark}
        </span>}
        <span className="studio-picker-row-copy">
          <strong>{row.title}</strong>
          <span>{row.description}</span>
        </span>

        <ChevronRight size={16} aria-hidden="true" />
      </button>
    </li>
  );
}

export function resolvePickerHeading(input: { searching: boolean; groupTitle?: string; categoryTitle?: string; insertAfterLabel?: string }): string {
  if (input.searching) return 'Search results';
  return input.groupTitle ?? input.categoryTitle ?? input.insertAfterLabel ?? 'What happens next?';
}

export function NodePalette({ items, liveTools, onAdd, onClose, focusToken = 0, insertAfterLabel, replaceStart, excludeTriggers = false }: NodePaletteProps) {
  const [query, setQuery] = useState('');
  const [categoryId, setCategoryId] = useState<PaletteTaxonomyId | null>(replaceStart ? 'triggers' : null);
  const [groupId, setGroupId] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const searchRef = useRef<HTMLInputElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const navigatedRef = useRef(false);
  const taxonomy = useMemo(() => buildPaletteTaxonomy(items, { excludeTriggers }), [items, excludeTriggers]);
  const results = useMemo(() => searchPaletteItems(items, query), [items, query]);
  const category = taxonomy.find(entry => entry.id === categoryId);
  const groups = useMemo(() => {
    if (!category) return [];
    if (!replaceStart) return category.groups;
    const events = category.groups.filter(entry => entry.id.startsWith('triggers:app:'));
    if (!events.length) return category.groups;
    return [
      ...category.groups.filter(entry => !events.includes(entry)),
      { id: 'app-events', title: 'App events', description: '', items: events.flatMap(entry => entry.items) },
    ];
  }, [category, replaceStart]);
  const group = groups.find(entry => entry.id === groupId);
  const searching = query.trim().length > 0;
  const depth = group ? 2 : category ? 1 : 0;

  const apps = taxonomy.find(entry => entry.id === 'apps');
  const shortcuts = ['branch', 'wait', 'approval'].flatMap(type => items.filter(item => item.type === type && item.id.startsWith('core:')));
  const home: PickerRow[] = [];
  for (const entry of apps?.groups ?? []) {
    if (entry.items.every(item => item.category === 'Connect tools') &&
        !entry.items.some(item => item.toolName && liveTools?.has(item.toolName))) continue;
    const description: Record<string, string> = {
      inventory: 'Stock levels and availability', commerce: 'Orders, products and customers', helpdesk: 'Tickets and replies',
      campaigns: 'Message flows', subscriptions: 'Plans, skips and payments',
    };
    home.push({
      section: 'Apps', key: entry.id, title: entry.title.replace(/^Archway /, ''),
      description: (description[entry.appSlug ?? ''] ?? entry.items[0]?.description ?? entry.items[0]?.title ?? entry.title) + connection(entry.items),
      slug: entry.appSlug === 'inventory' ? undefined : entry.appSlug,
      icon: entry.appSlug === 'inventory' ? Package : undefined,
      onActivate: () => {
        navigatedRef.current = true;
        setCategoryId('apps');
        setGroupId(entry.id);
      },
    });
  }
  for (const item of shortcuts) {
    home.push({ section: 'Flow', key: item.id, item, title: item.type === 'branch' ? 'Check' : item.type === 'approval' ? 'Ask for approval' : 'Wait',
      description: item.type === 'branch' ? 'Go one way or another' : item.type === 'wait' ? 'For a time or an event' : 'A person decides first',
      onActivate: () => onAdd(item) });
  }
  for (const entry of taxonomy) {
    if (!entry.items.some(item => !shortcuts.includes(item))) continue;
    home.push({
      section: 'More steps', key: entry.id,
      title: entry.id === 'apps' ? 'All apps and outside tools' : entry.id === 'flow' ? 'Other paths' : entry.title,
      description: entry.description, icon: CATEGORY_ICONS[entry.id], count: entry.count,
      onActivate: () => {
        navigatedRef.current = true;
        setCategoryId(entry.id);
        setGroupId(null);
      },
    });
  }
  function connection(items: readonly PaletteItem[]) {
    if (!items.every(item => item.category === 'Connect tools')) return '';
    if (!liveTools) return ' · Connection unknown';
    return items.some(item => item.toolName && liveTools.has(item.toolName)) ? '' : ' · Not connected';
  }

  const triggerLabels: Record<string, string> = {
    manual: 'Manual', schedule: 'Schedule', webhook: 'Webhook', poll: 'Polling', form: 'Form',
    chat: 'Chat', connections_event: 'Connections event', subflow: 'Start from another automation', mcp_tool: 'Outside tool trigger',
  };
  const rows: PickerRow[] = searching
    ? results.map(({ item, badge }) => ({
        key: item.id,
        title: item.title === item.toolName ? stepName(item.title) : item.title,
        description: (item.description ?? item.category) + connection([item]),
        ...(badge ? { badge } : {}),
        item,
        onActivate: () => onAdd(item),
      }))
    : !category
      ? home
      : groups.length && !group
        ? groups.flatMap<PickerRow>(entry => replaceStart && entry.id === 'triggers:core'
          ? entry.items.map(item => ({
              key: item.id, title: triggerLabels[item.type] ?? item.title, item,
              description: '',
              onActivate: () => onAdd(item),
            }))
          : ({
            key: entry.id,
            title: entry.title,
            description: replaceStart ? '' : entry.description + connection(entry.items),
            mark: replaceStart ? '' : entry.title.replace(/^Archway /, '').slice(0, 2),
            ...(replaceStart ? {} : { count: entry.items.length }),
            onActivate: () => {
              navigatedRef.current = true;
              setGroupId(entry.id);
            },
          }))
        : (group?.items ?? category.items).map(item => ({
            key: item.id,
            title: item.title === item.toolName ? stepName(item.title) : item.title,
            description: (item.description ?? item.category) + connection([item]),
            item,
            onActivate: () => onAdd(item),
          }));
  if (replaceStart && !searching && !group) {
    const rank = (row: PickerRow) => row.item ? Object.keys(triggerLabels).indexOf(row.item.type) * 2
      : row.key === 'triggers:webhook-providers' ? 5 : 1;
    rows.sort((a, b) => rank(a) - rank(b));
  }
  const rowCount = rows.length;

  useEffect(() => {
    const aside = asideRef.current;
    return () => {
      const previous = previousFocusRef.current;
      const current = document.activeElement;
      const focusLost = !current || current === document.body || Boolean(aside?.contains(current));
      if (previous?.isConnected && focusLost) previous.focus();
    };
  }, []);

  useEffect(() => {
    const active = document.activeElement;
    previousFocusRef.current = resolvePickerOpener(
      previousFocusRef.current,
      active instanceof HTMLElement ? active : null,
      { isBody: active === document.body, insidePicker: Boolean(active && asideRef.current?.contains(active)) },
    );
    searchRef.current?.focus();
  }, [focusToken]);

  useEffect(() => {
    setActiveIndex(-1);
    if (!navigatedRef.current) return;
    navigatedRef.current = false;
    (backRef.current ?? searchRef.current)?.focus();
  }, [categoryId, groupId]);

  useEffect(() => {
    setActiveIndex(-1);
  }, [query]);

  function goBack() {
    navigatedRef.current = true;
    if (groupId) setGroupId(null);
    else if (replaceStart) onClose();
    else setCategoryId(null);
  }

  function handleEscape() {
    const action = resolvePickerEscape({ searching, depth });
    if (action === 'clear-search') {
      setQuery('');
      searchRef.current?.focus();
    } else if (action === 'back') {
      goBack();
    } else {
      onClose();
    }
  }

  function focusRow(index: number) {
    setActiveIndex(index);
    if (index < 0) searchRef.current?.focus();
    else rowRefs.current[index]?.focus();
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === 'Escape') {
      if (event.defaultPrevented) return;
      event.preventDefault();
      handleEscape();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      focusRow(nextPickerIndex(activeIndex, event.key === 'ArrowDown' ? 1 : -1, rowCount));
      return;
    }
    if (event.key === 'Enter' && event.target === searchRef.current && rowCount > 0) {
      event.preventDefault();
      rows[activeIndex >= 0 && activeIndex < rowCount ? activeIndex : 0]!.onActivate();
    }
  }

  function registerRow(index: number, element: HTMLButtonElement | null) {
    rowRefs.current[index] = element;
  }

  const heading = resolvePickerHeading({
    searching,
    ...(group ? { groupTitle: group.title } : {}),
    ...(category ? { categoryTitle: category.title } : {}),
    ...(insertAfterLabel ? { insertAfterLabel } : {}),
  });
  const listLabel = searching
    ? 'Matching nodes'
    : !category
      ? 'Node categories'
      : groups.length && !group
        ? `${category.title} groups`
        : `${group?.title ?? category.title} nodes`;

  return (
    <aside ref={asideRef} className="studio-picker nokey" data-replacing={replaceStart || undefined} aria-label="What happens next?" onKeyDown={handleKeyDown}>
      <div className="studio-picker-head">
        {!searching && category && !replaceStart ? (
          <button ref={backRef} type="button" className="studio-icon-button studio-picker-back" aria-label="Back" onClick={goBack}>
            <ArrowLeft size={15} aria-hidden="true" />
          </button>
        ) : null}
        <div className="min-w-0 flex-1">
          <h2>{replaceStart && !group ? 'Replace start' : depth === 0 && !searching ? 'What happens next?' : heading}</h2>
          {insertAfterLabel && <p className="studio-muted">{insertAfterLabel}</p>}
        </div>
        {!replaceStart && <button type="button" className="studio-icon-button" aria-label="Close node picker" onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </button>}
      </div>
      <div className="studio-picker-search">
        <div className="studio-search-box">
          <Search size={15} aria-hidden="true" />
          <input
            ref={searchRef}
            aria-label={replaceStart ? 'Search for a trigger' : 'Search steps'}
            className="studio-search-input"
            value={query}
            onChange={event => setQuery(event.target.value)}
            onFocus={() => setActiveIndex(-1)}
            placeholder={replaceStart ? 'Search for a trigger' : 'Search steps'}
          />
        </div>
      </div>
      <div className="studio-picker-body">
        {searching && !rowCount ? (
          <div className="studio-inline-empty">
            <p className="studio-muted">No nodes match “{query.trim()}”.</p>
            <button
              type="button"
              className="studio-button"
              onClick={() => {
                setQuery('');
                searchRef.current?.focus();
              }}
            >
              Clear search
            </button>
          </div>
        ) : (
          <ul className="studio-picker-list" aria-label={listLabel}>
            {rows.map((row, index) => (
              <Fragment key={row.key}>
              {row.section && rows[index - 1]?.section !== row.section && <li className="picker-group-title"><h3 className="pt-3 pb-1">{row.section}</h3></li>}
              <PickerRowButton
                row={row}
                index={index}
                active={index === activeIndex}
                register={registerRow}
                onFocusRow={setActiveIndex}
              />
              </Fragment>
            ))}
          </ul>
        )}
      </div>
      {replaceStart && <div className="studio-inspector-footer"><button type="button" className="studio-button" ref={backRef} onClick={goBack}>Back</button></div>}
    </aside>
  );
}
