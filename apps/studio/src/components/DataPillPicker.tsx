'use client';

import { useMemo, useState } from 'react';
import type { UpstreamPath } from '../lib/upstream-schema';
import { formatPreviewValue } from '../lib/wasm-preview';

interface DataPillPickerProps {
  paths: readonly UpstreamPath[];
  onPick: (path: string) => void;
  disabled?: boolean;
  includeFunctions?: boolean;
  label?: string;
}

interface PillGroup {
  key: string;
  label: string;
  items: UpstreamPath[];
}

export function DataPillPicker({
  paths,
  onPick,
  disabled,
  includeFunctions = false,
  label = 'Upstream data pills',
}: DataPillPickerProps) {
  const [filter, setFilter] = useState('');

  const groups = useMemo<PillGroup[]>(() => {
    const query = filter.trim().toLowerCase();
    const bySource = new Map<string, PillGroup>();
    const seenPaths = new Set<string>();

    for (const item of paths) {
      if (!includeFunctions && item.group === 'functions') continue;
      if (seenPaths.has(item.path)) continue;
      if (
        query &&
        !item.path.toLowerCase().includes(query) &&
        !(item.fieldLabel?.toLowerCase().includes(query) ?? false) &&
        !(item.sourceLabel?.toLowerCase().includes(query) ?? false)
      ) {
        continue;
      }
      seenPaths.add(item.path);
      const sourceKey =
        item.group === 'functions'
          ? '__functions__'
          : item.sourceId ?? (item.path.startsWith('trigger') ? 'trigger' : 'upstream');
      const sourceLabel =
        item.group === 'functions'
          ? 'Functions'
          : item.sourceLabel ?? (item.path.startsWith('trigger') ? 'Trigger' : sourceKey);
      const existing = bySource.get(sourceKey);
      if (existing) {
        existing.items.push(item);
      } else {
        bySource.set(sourceKey, { key: sourceKey, label: sourceLabel, items: [item] });
      }
    }
    return [...bySource.values()];
  }, [paths, includeFunctions, filter]);

  const totalFields = useMemo(
    () => paths.filter(item => includeFunctions || item.group !== 'functions').length,
    [paths, includeFunctions],
  );

  if (totalFields === 0) {
    return <p className="studio-help">No upstream fields available to map yet.</p>;
  }

  return (
    <div className="studio-pill-picker" role="region" aria-label={label}>
      {totalFields > 6 && (
        <input
          type="search"
          aria-label="Filter upstream fields"
          className="studio-input studio-pill-search"
          placeholder="Filter fields..."
          value={filter}
          disabled={disabled}
          onChange={event => setFilter(event.target.value)}
        />
      )}
      {groups.length === 0 ? (
        <p className="studio-help">No matching upstream fields.</p>
      ) : (
        groups.map(group => (
          <div key={group.key} className="studio-pill-group">
            <span className="studio-pill-group-title">{group.label}</span>
            <div className="studio-pill-list">
              {group.items.map(item => (
                <button
                  key={item.path}
                  type="button"
                  className="studio-data-pill"
                  disabled={disabled}
                  title={item.description ? `${item.path} — ${item.description}` : item.path}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => onPick(item.path)}
                >
                  <span className="studio-data-pill-path mono">{item.fieldLabel ?? item.path}</span>
                  {item.type && <span className="studio-data-pill-type mono">{item.type}</span>}
                  {item.sampleValue !== undefined && (
                    <span className="studio-data-pill-sample mono">
                      {formatPreviewValue(item.sampleValue, 32)}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        ))
      )}
    </div>
  );
}
