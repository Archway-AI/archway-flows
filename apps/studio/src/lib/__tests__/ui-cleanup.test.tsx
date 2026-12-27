import { describe, expect, it, vi } from 'vitest';
import { buildEditorActions } from '../editor-actions';
import { buildNodePalette, filterNodePalette } from '../palette';

describe('step search keeps the old subflow words', () => {
  const items = buildNodePalette();
  const found = (query: string) => filterNodePalette(items, query).map(item => `${item.category}: ${item.title}`);

  it('finds the renamed steps by their old names without showing them', () => {
    expect(found('run subflow')).toEqual(['Control flow: Run another automation']);
    expect(found('subflow trigger')).toEqual(['Triggers: Run by another automation']);
    expect(items.filter(item => /subflow/i.test(item.title))).toEqual([]);
  });
});

describe('Edit is only drawn differently', () => {
  it('stays the primary title bar action with its own handler', () => {
    const onEdit = vi.fn();
    const actions = buildEditorActions({
      editing: false, canEdit: true, canPublish: true, busyAction: null,
      onTest: vi.fn(), onSaveDraft: vi.fn(), onPublish: vi.fn(), onEdit,
    });
    expect(actions.primary?.id).toBe('edit');
    expect(actions.primary?.onSelect).toBe(onEdit);
  });
});
