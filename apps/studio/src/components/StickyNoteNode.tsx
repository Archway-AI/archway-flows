'use client';

import type { Node, NodeProps } from '@xyflow/react';
import { StickyNote } from 'lucide-react';

type StickyNoteViewData = Record<string, unknown> & {
  note?: Record<string, unknown>;
};

export function StickyNoteNode({ data, selected }: NodeProps<Node<StickyNoteViewData>>) {
  return (
    <div className={`studio-note${selected ? ' is-selected' : ''}`}>
      <div className="studio-note-head">
        <StickyNote size={13} aria-hidden="true" />
        <span>Note</span>
      </div>
      <p className="studio-note-body">{String(data.note?.text ?? data.note?.content ?? 'New note')}</p>
    </div>
  );
}
