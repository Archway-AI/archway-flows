'use client';

import { Plus, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { filterNodePalette } from '../lib/palette';
import type { PaletteCategory, PaletteItem } from '../lib/types';

interface NodePaletteProps {
  items: readonly PaletteItem[];
  onAdd: (item: PaletteItem) => void;
}

export function NodePalette({ items, onAdd }: NodePaletteProps) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<PaletteCategory | 'All'>('All');
  const categories = useMemo(
    () => [...new Set(items.map(item => item.category))],
    [items],
  );
  const filtered = useMemo(
    () => filterNodePalette(items, query, category),
    [items, query, category],
  );

  return (
    <aside className="studio-palette studio-panel" aria-label="Node palette">
      <div className="studio-panel-header">
        <h2>Nodes</h2>
        <span className="studio-count mono">{filtered.length}</span>
      </div>
      <div className="studio-palette-controls">
        <div className="studio-search-box">
          <Search size={15} aria-hidden="true" />
          <input
            aria-label="Search nodes"
            className="studio-search-input"
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder="Search nodes or tools"
          />
        </div>
        <select
          aria-label="Node category"
          className="studio-input"
          value={category}
          onChange={event => setCategory(event.target.value as PaletteCategory | 'All')}
        >
          <option value="All">All categories</option>
          {categories.map(value => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </div>
      <div className="studio-palette-list">
        {filtered.length ? (
          filtered.map(item => (
            <button
              type="button"
              className="studio-palette-item"
              key={item.id}
              draggable
              onDragStart={event => {
                event.dataTransfer.setData('application/flows-palette', item.id);
                event.dataTransfer.effectAllowed = 'copy';
              }}
              onClick={() => onAdd(item)}
            >
              <div className="studio-palette-item-head">
                <strong>{item.title}</strong>
                <Plus size={14} aria-hidden="true" />
              </div>
              <span className="studio-palette-item-desc">
                {item.description ?? item.category}
              </span>
              {item.schemaHash && (
                <span className="studio-palette-pin mono">
                  {item.toolName ?? item.type}
                </span>
              )}
            </button>
          ))
        ) : (
          <div className="studio-inline-empty">
            <p className="studio-muted">No nodes match this filter.</p>
            <button
              type="button"
              className="studio-button"
              onClick={() => {
                setQuery('');
                setCategory('All');
              }}
            >
              Reset filter
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
