import { describe, expect, it } from 'vitest';
import {
  applyCodeInputEdit,
  derivePendingCodeInputErrors,
  pruneRecordByNodeIds,
  resolveCodeInputView,
  switchCodeInputMode,
  type CodeInputDraftEntry,
  type CodeInputModeCache,
} from '../code-input-draft';

describe('code input draft state', () => {
  it('reconciles displayed JSON immediately after external Undo/Redo changes', () => {
    const initial = { total: 1 };
    const edited = applyCodeInputEdit('{"total":2}', JSON.stringify(initial, null, 2));
    expect(edited.ok).toBe(true);
    if (!edited.ok) return;

    const activeView = resolveCodeInputView(edited.parsed, edited.entry);
    expect(activeView.raw).toBe('{"total":2}');
    expect(activeView.error).toBe('');

    const undoneView = resolveCodeInputView(initial, edited.entry);
    expect(undoneView.raw).toBe(JSON.stringify(initial, null, 2));
    expect(undoneView.error).toBe('');
  });

  it('retains derived pending error when Undo restores an unrelated field while invalid JSON remains visible', () => {
    // Reproduces the exact Undo-source-after-invalid-JSON scenario:
    // 1. Node starts with input 7 and code 'return 1;'
    // 2. User edits code to 'return 2;' (input stays 7)
    // 3. User enters invalid JSON '{'
    // 4. User undoes the code edit -> node.input is STILL 7, so invalid JSON '{' remains visible
    //    and derived pending errors MUST stay active so Save/Publish/DryRun remain blocked.
    const bad = applyCodeInputEdit('{', '7');
    expect(bad.ok).toBe(false);
    const drafts: Record<string, CodeInputDraftEntry> = { step_code: bad.entry };

    const nodesBeforeUndo = [{ id: 'step_code', type: 'code', code: 'return 2;', input: 7 }];
    expect(derivePendingCodeInputErrors(nodesBeforeUndo, drafts)).toEqual({
      step_code: 'Enter valid JSON (for example null, {}, [], true, or a string).',
    });

    const nodesAfterCodeUndo = [{ id: 'step_code', type: 'code', code: 'return 1;', input: 7 }];
    expect(derivePendingCodeInputErrors(nodesAfterCodeUndo, drafts)).toEqual({
      step_code: 'Enter valid JSON (for example null, {}, [], true, or a string).',
    });

    // If Undo instead changed node.input to 6, the stale draft reconciles and error clears.
    const nodesAfterInputUndo = [{ id: 'step_code', type: 'code', code: 'return 1;', input: 6 }];
    expect(derivePendingCodeInputErrors(nodesAfterInputUndo, drafts)).toEqual({});

    // Deleting the node prunes both drafts and derived errors.
    expect(derivePendingCodeInputErrors([], drafts)).toEqual({});
    expect(pruneRecordByNodeIds(drafts, [])).toEqual({});
  });

  it('tracks parse errors per node without leaking across nodes', () => {
    const nodeAInput = { total: 1 };
    const bad = applyCodeInputEdit('{"total":', JSON.stringify(nodeAInput, null, 2));
    expect(bad.ok).toBe(false);

    const drafts: Record<string, CodeInputDraftEntry> = { node_a: bad.entry };
    expect(resolveCodeInputView(nodeAInput, drafts.node_a).error).toContain('Enter valid JSON');
    expect(resolveCodeInputView(null, drafts.node_b).error).toBe('');
    expect(resolveCodeInputView(null, drafts.node_b).raw).toBe('null');
  });

  it('preserves both JSON literal and $expr values across mode toggles and node reselection', () => {
    const modes: Record<string, CodeInputModeCache> = {};
    const literal = { orderId: 'ord_1', active: true };

    const toExpr = switchCodeInputMode(literal, 'expr', modes.step_a);
    modes.step_a = toExpr.nextCache;
    expect(toExpr.nextInput).toEqual({ $expr: 'trigger' });

    // Workspace-owned mode cache survives deselect/reselect of step_a.
    const backToJson = switchCodeInputMode({ $expr: 'steps.lookup.output' }, 'json', modes.step_a);
    modes.step_a = backToJson.nextCache;
    expect(backToJson.nextInput).toEqual(literal);

    const backToExpr = switchCodeInputMode(literal, 'expr', modes.step_a);
    expect(backToExpr.nextInput).toEqual({ $expr: 'steps.lookup.output' });
  });

  it('prunes mode caches and drafts across canvas node deletion so replacement IDs start clean', () => {
    let modes: Record<string, CodeInputModeCache> = {};
    const stepA = switchCodeInputMode(42, 'expr', modes.code);
    modes.code = stepA.nextCache;
    expect(modes.code.literal).toBe(42);

    // Canvas deletion calls commitFlow with the deleted node absent -> prunes all draft maps.
    modes = pruneRecordByNodeIds(modes, []);
    expect(modes.code).toBeUndefined();

    // New Code node reusing id "code" starts cleanly with null instead of stale 42.
    const replacement = switchCodeInputMode({ $expr: 'trigger' }, 'json', modes.code);
    expect(replacement.nextInput).toBeNull();
  });
});
