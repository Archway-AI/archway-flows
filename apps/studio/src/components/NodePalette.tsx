'use client';

import {
  ArrowLeft,
  Blocks,
  Bot,
  ChevronRight,
  Code2,
  GitBranch,
  Plus,
  Search,
  Shuffle,
  UserCheck,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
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
  items: readonly PaletteItem[];
  onAdd: (item: PaletteItem) => void;
  onClose: () => void;
  focusToken?: number;
  insertAfterLabel?: string;
  excludeTriggers?: boolean;
}

interface PickerRow {
  key: string;
  title: string;
  description: string;
  icon?: LucideIcon;
  mark?: string;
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
          <span className="studio-picker-leaf-copy">
            <strong>{row.title}</strong>
            <span className="studio-picker-leaf-desc">{row.description}</span>
          </span>
          <span className="studio-picker-leaf-end">
            {row.badge && <span className="studio-picker-badge">{row.badge}</span>}
            <Plus size={14} aria-hidden="true" />
          </span>
        </button>
      </li>
    );
  }
  const Icon = row.icon;
  return (
    <li>
      <button
        ref={element => register(index, element)}
        type="button"
        className={`studio-picker-row${active ? ' is-active' : ''}`}
        onFocus={() => onFocusRow(index)}
        onClick={row.onActivate}
      >
        <span className="studio-picker-row-icon" aria-hidden="true">
          {Icon ? <Icon size={16} /> : row.mark}
        </span>
        <span className="studio-picker-row-copy">
          <strong>{row.title}</strong>
          <span>{row.description}</span>
        </span>
        <span className="studio-picker-row-count tabular-nums">{row.count}</span>
        <ChevronRight size={16} aria-hidden="true" />
      </button>
    </li>
  );
}

export function resolvePickerHeading(input: { searching: boolean; groupTitle?: string; categoryTitle?: string; insertAfterLabel?: string }): string {
  if (input.searching) return 'Search results';
  return input.groupTitle ?? input.categoryTitle ?? input.insertAfterLabel ?? 'What happens next?';
}

export function NodePalette({ items, onAdd, onClose, focusToken = 0, insertAfterLabel, excludeTriggers = false }: NodePaletteProps) {
  const [query, setQuery] = useState('');
  const [categoryId, setCategoryId] = useState<PaletteTaxonomyId | null>(null);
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
  const group = category?.groups.find(entry => entry.id === groupId);
  const searching = query.trim().length > 0;
  const depth = group ? 2 : category ? 1 : 0;

  const rows: PickerRow[] = searching
    ? results.map(({ item, badge }) => ({
        key: item.id,
        title: item.title,
        description: item.description ?? item.category,
        ...(badge ? { badge } : {}),
        item,
        onActivate: () => onAdd(item),
      }))
    : !category
      ? taxonomy.map(entry => ({
          key: entry.id,
          title: entry.title,
          description: entry.description,
          icon: CATEGORY_ICONS[entry.id],
          count: entry.count,
          onActivate: () => {
            navigatedRef.current = true;
            setCategoryId(entry.id);
            setGroupId(null);
          },
        }))
      : category.groups.length && !group
        ? category.groups.map(entry => ({
            key: entry.id,
            title: entry.title,
            description: entry.description,
            mark: entry.title.replace(/^Archway /, '').slice(0, 2),
            count: entry.items.length,
            onActivate: () => {
              navigatedRef.current = true;
              setGroupId(entry.id);
            },
          }))
        : (group?.items ?? category.items).map(item => ({
            key: item.id,
            title: item.title,
            description: item.description ?? item.category,
            item,
            onActivate: () => onAdd(item),
          }));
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
      : category.groups.length && !group
        ? `${category.title} groups`
        : `${group?.title ?? category.title} nodes`;

  return (
    <aside ref={asideRef} className="studio-picker nokey" aria-label="What happens next?" onKeyDown={handleKeyDown}>
      <div className="studio-picker-head">
        {!searching && category ? (
          <button ref={backRef} type="button" className="studio-icon-button studio-picker-back" aria-label="Back" onClick={goBack}>
            <ArrowLeft size={15} aria-hidden="true" />
          </button>
        ) : null}
        <h2>{heading}</h2>
        <button type="button" className="studio-icon-button" aria-label="Close node picker" onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      <div className="studio-picker-search">
        <div className="studio-search-box">
          <Search size={15} aria-hidden="true" />
          <input
            ref={searchRef}
            aria-label="Search nodes"
            className="studio-search-input"
            value={query}
            onChange={event => setQuery(event.target.value)}
            onFocus={() => setActiveIndex(-1)}
            placeholder="Search nodes..."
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
              <PickerRowButton
                key={row.key}
                row={row}
                index={index}
                active={index === activeIndex}
                register={registerRow}
                onFocusRow={setActiveIndex}
              />
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
