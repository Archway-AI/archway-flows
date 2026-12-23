'use client';

import { Plus, Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { filterNodePalette } from '../lib/palette';
import type { PaletteItem } from '../lib/types';

interface QuickAddPaletteModalProps {
  open: boolean;
  items: readonly PaletteItem[];
  onSelect: (item: PaletteItem) => void;
  onClose: () => void;
}

export function QuickAddPaletteModal({ open, items, onSelect, onClose }: QuickAddPaletteModalProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLLIElement | null>>([]);

  const matches = useMemo(() => filterNodePalette(items, query, 'All').slice(0, 40), [items, query]);
  const activeOptionId = matches[activeIndex] ? `studio-quick-add-option-${activeIndex}` : undefined;

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (activeIndex >= matches.length) {
      setActiveIndex(matches.length > 0 ? matches.length - 1 : 0);
    }
  }, [activeIndex, matches.length]);

  useEffect(() => {
    if (!open || matches.length === 0) return;
    optionRefs.current[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeIndex, matches.length]);

  if (!open) return null;

  return (
    <div
      className="studio-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Quick add node"
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="studio-cmd-modal">
        <div className="studio-cmd-search">
          <Search size={15} aria-hidden="true" />
          <input
            ref={inputRef}
            className="studio-input"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls="studio-quick-add-listbox"
            aria-activedescendant={activeOptionId}
            aria-label="Search nodes, webhook providers, and Connect tools"
            placeholder="Search nodes, Shopify/Stripe webhooks, or Connect tools..."
            value={query}
            onChange={event => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault();
                onClose();
              } else if (event.key === 'ArrowDown') {
                event.preventDefault();
                if (matches.length > 0) setActiveIndex(idx => (idx + 1) % matches.length);
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                if (matches.length > 0) setActiveIndex(idx => (idx - 1 + matches.length) % matches.length);
              } else if (event.key === 'Enter') {
                event.preventDefault();
                const chosen = matches[activeIndex];
                if (chosen) {
                  onSelect(chosen);
                  onClose();
                }
              }
            }}
          />
          <button
            type="button"
            className="studio-icon-button"
            aria-label="Close quick add"
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <ul id="studio-quick-add-listbox" className="studio-cmd-list" role="listbox" aria-label="Matching nodes">
          {matches.map((item, idx) => (
            <li
              key={item.id}
              id={`studio-quick-add-option-${idx}`}
              ref={el => {
                optionRefs.current[idx] = el;
              }}
              role="option"
              aria-selected={idx === activeIndex}
            >
              <button
                type="button"
                className={`studio-cmd-item${idx === activeIndex ? ' is-active' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => {
                  onSelect(item);
                  onClose();
                }}
              >
                <div className="studio-cmd-item-copy">
                  <strong>{item.title}</strong>
                  <span className="studio-muted">
                    {item.category}
                    {item.toolName ? ` (${item.toolName})` : item.appSlug ? ` (${item.appSlug})` : ''}
                  </span>
                </div>
                <Plus size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
          {matches.length === 0 && (
            <li className="studio-muted studio-cmd-empty">No matching nodes or tools.</li>
          )}
        </ul>
      </div>
    </div>
  );
}
