'use client';

import { Checkbox } from '@archwayai/ui/ui';
import { ChevronRight, Copy } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  diffJsonTree,
  filterDiffTree,
  formatDiffValue,
  type JsonDiffKind,
  type JsonDiffLimits,
  type JsonDiffNode,
  type JsonDiffResult,
  type JsonValueType,
} from '../lib/json-tree-diff';
import '../wave5c.css';

export interface JsonTreeDiffProps {
  before: unknown;
  after: unknown;
  beforeLabel?: string;
  afterLabel?: string;
  defaultOnlyDifferences?: boolean;
  defaultExpandedDepth?: number;
  limits?: Partial<JsonDiffLimits>;
  onCopyPath?: (path: string) => void;
}

const KIND_ORDER: readonly JsonDiffKind[] = ['added', 'removed', 'changed', 'unchanged', 'not_compared'];
const KIND_GLYPH: Readonly<Record<JsonDiffKind, string>> = { added: '+', removed: '-', changed: '~', unchanged: '=', not_compared: '?' };
const KIND_LABEL: Readonly<Record<JsonDiffKind, string>> = {
  added: 'added',
  removed: 'removed',
  changed: 'changed',
  unchanged: 'unchanged',
  not_compared: 'not compared',
};
const CLIPBOARD_UNAVAILABLE = 'Clipboard access is unavailable in this browser context.';

function displayValue(value: unknown, type: JsonValueType): string {
  if ((type === 'object' || type === 'array') && typeof value === 'string') return value;
  return formatDiffValue(value, Number.POSITIVE_INFINITY);
}

interface TreeContext {
  readonly beforeLabel: string;
  readonly afterLabel: string;
  readonly isExpanded: (path: string, depth: number) => boolean;
  readonly onToggle: (path: string, expanded: boolean) => void;
  readonly onCopy: (path: string) => void;
}

function DiffValue({ node, context }: { node: JsonDiffNode; context: TreeContext }) {
  const before = (
    <del className="w5c-diff-before mono">
      <span className="w5c-diff-sr">{context.beforeLabel}: </span>
      {displayValue(node.before, node.beforeType)}
    </del>
  );
  const after = (
    <ins className="w5c-diff-after mono">
      <span className="w5c-diff-sr">{context.afterLabel}: </span>
      {displayValue(node.after, node.afterType)}
    </ins>
  );
  switch (node.kind) {
    case 'added':
      return after;
    case 'removed':
      return before;
    case 'changed':
      return (
        <span className="w5c-diff-change">
          {before}
          <span className="w5c-diff-arrow" aria-hidden="true">
            →
          </span>
          {after}
        </span>
      );
    case 'unchanged':
      return <span className="w5c-diff-value mono">{displayValue(node.after, node.afterType)}</span>;
    case 'not_compared':
      return <span className="w5c-diff-value mono">{displayValue(node.after, node.afterType)}</span>;
  }
}

function notFullyComparedLabel(result: JsonDiffResult): string {
  const count = result.notCompared;
  return `Not fully compared (${count} ${count === 1 ? 'item' : 'items'} skipped)`;
}

function truncationLabel(node: JsonDiffNode, hasChildren: boolean): string {
  if (node.truncated === 'depth') return 'Not expanded: depth limit';
  return hasChildren ? 'Partly shown: node limit' : 'Not expanded: node limit';
}

function DiffTreeItem({ node, depth, context }: { node: JsonDiffNode; depth: number; context: TreeContext }) {
  const children = node.children ?? [];
  const hasChildren = children.length > 0;
  const expanded = hasChildren && context.isExpanded(node.path, depth);
  const containerType = node.kind === 'added' ? node.afterType : node.beforeType;
  return (
    <li
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={hasChildren ? expanded : undefined}
      aria-selected={false}
      className={`w5c-diff-item is-${node.kind}`}
    >
      <div className="w5c-diff-row">
        {hasChildren ? (
          <button
            type="button"
            className="w5c-diff-toggle"
            aria-expanded={expanded}
            aria-label={`${expanded ? 'Collapse' : 'Expand'} ${node.path}`}
            onClick={() => context.onToggle(node.path, expanded)}
          >
            <ChevronRight size={13} aria-hidden="true" />
          </button>
        ) : (
          <span className="w5c-diff-toggle-spacer" aria-hidden="true" />
        )}
        <span className="w5c-diff-key mono">{node.key}</span>
        {node.kind !== 'unchanged' && (
          <span className={`w5c-diff-badge is-${node.kind}`}>
            {`${KIND_GLYPH[node.kind]} ${KIND_LABEL[node.kind]}`}
          </span>
        )}
        {hasChildren ? <span className="w5c-diff-type">{containerType}</span> : <DiffValue node={node} context={context} />}
        {node.truncated && <span className="w5c-diff-truncated">{truncationLabel(node, hasChildren)}</span>}
        <button
          type="button"
          className="w5c-diff-copy"
          aria-label={`Copy path ${node.path}`}
          title={`Copy path ${node.path}`}
          onClick={() => context.onCopy(node.path)}
        >
          <Copy size={12} aria-hidden="true" />
        </button>
      </div>
      {expanded && (
        <ul role="group" className="w5c-diff-group">
          {children.map((child, index) => (
            <DiffTreeItem key={`${index}:${child.path}`} node={child} depth={depth + 1} context={context} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function JsonTreeDiff({
  before,
  after,
  beforeLabel = 'Before',
  afterLabel = 'After',
  defaultOnlyDifferences,
  defaultExpandedDepth = 2,
  limits,
  onCopyPath,
}: JsonTreeDiffProps) {
  const result = useMemo(() => diffJsonTree(before, after, limits), [before, after, limits]);
  const [onlyDifferences, setOnlyDifferences] = useState(defaultOnlyDifferences ?? result.root.kind !== 'unchanged');
  const [expansion, setExpansion] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [copyNotice, setCopyNotice] = useState('');
  const visible = useMemo(() => filterDiffTree(result.root, onlyDifferences), [result, onlyDifferences]);
  const summaryKinds = result.truncated ? KIND_ORDER.filter(kind => kind !== 'not_compared' && result.stats[kind] > 0) : KIND_ORDER;

  function copyPath(path: string) {
    if (onCopyPath) {
      onCopyPath(path);
      setCopyNotice(`Copied ${path}`);
      return;
    }
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (!clipboard) {
      setCopyNotice(CLIPBOARD_UNAVAILABLE);
      return;
    }
    clipboard.writeText(path).then(
      () => setCopyNotice(`Copied ${path}`),
      () => setCopyNotice(CLIPBOARD_UNAVAILABLE),
    );
  }

  const context: TreeContext = {
    beforeLabel,
    afterLabel,
    isExpanded: (path, depth) => expansion.get(path) ?? depth < defaultExpandedDepth,
    onToggle: (path, expanded) => setExpansion(previous => new Map(previous).set(path, !expanded)),
    onCopy: copyPath,
  };

  return (
    <div className="w5c-diff">
      <div className="w5c-diff-header">
        <p className="w5c-diff-legend">
          <del className="w5c-diff-before">{beforeLabel}</del>
          <span className="w5c-diff-arrow" aria-hidden="true">
            →
          </span>
          <ins className="w5c-diff-after">{afterLabel}</ins>
        </p>
        <ul className="w5c-diff-summary" aria-label="Difference summary">
          {summaryKinds.map(kind => (
            <li key={kind} className={`w5c-diff-count is-${kind}`}>
              <span aria-hidden="true">{KIND_GLYPH[kind]}</span>
              <span>{`${result.stats[kind]} ${KIND_LABEL[kind]}`}</span>
            </li>
          ))}
          {result.truncated && (
            <li className="w5c-diff-count is-not_compared">
              <span aria-hidden="true">{KIND_GLYPH.not_compared}</span>
              <span>{notFullyComparedLabel(result)}</span>
            </li>
          )}
        </ul>
        <label className="w5c-diff-filter">
          <Checkbox
            checked={onlyDifferences}
            onCheckedChange={checked => setOnlyDifferences(checked === true)}
          />
          <span>Show only differences</span>
        </label>
      </div>
      {result.truncated && (
        <p className="w5c-diff-notice">
          {`${notFullyComparedLabel(result)}. Showing first ${result.nodeCount} nodes. Larger or deeper values are summarized.${
            result.root.kind === 'changed' && result.stats.added + result.stats.removed + result.stats.changed === 0
              ? ' The values differ in items that were not shown.'
              : ''
          }`}
        </p>
      )}
      {visible ? (
        <ul role="tree" className="w5c-diff-tree" aria-label={`${beforeLabel} compared to ${afterLabel}`}>
          <DiffTreeItem node={visible} depth={0} context={context} />
        </ul>
      ) : (
        <p className="w5c-diff-empty">No differences</p>
      )}
      {copyNotice && (
        <p className="w5c-diff-status" role="status">
          {copyNotice}
        </p>
      )}
    </div>
  );
}
