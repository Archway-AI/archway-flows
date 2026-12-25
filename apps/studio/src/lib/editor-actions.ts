import type { FrameAction, FrameActions } from '@archwayai/ui/frame';

export type EditorActionId = 'test' | 'save' | 'publish' | 'edit';

export interface EditorAction {
  readonly id: EditorActionId;
  readonly label: string;
  readonly busy: boolean;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

export interface EditorActionList {
  readonly secondary: readonly EditorAction[];
  readonly primary?: EditorAction;
}

export interface EditorActionInput {
  readonly editing: boolean;
  readonly canEdit: boolean;
  readonly canPublish: boolean;
  readonly busyAction: string | null;
  readonly draftsBlocked?: boolean;
  readonly onTest: () => void;
  readonly onSaveDraft: () => void;
  readonly onPublish: () => void;
  readonly onEdit: () => void;
}

export function buildEditorActions(input: EditorActionInput): EditorActionList {
  const testing = input.busyAction === 'simulate';
  const saving = input.busyAction === 'save';
  const publishing = input.busyAction === 'publish';
  const test: EditorAction = { id: 'test', label: testing ? 'Testing…' : 'Test', busy: testing, onSelect: input.onTest };
  if (input.editing && input.canEdit) {
    const save: EditorAction = { id: 'save', label: saving ? 'Saving…' : 'Save draft', busy: saving, disabled: input.draftsBlocked === true, onSelect: input.onSaveDraft };
    return {
      secondary: [test, save],
      ...(input.canPublish
        ? { primary: { id: 'publish', label: publishing ? 'Publishing…' : 'Publish', busy: publishing, onSelect: input.onPublish } }
        : {}),
    };
  }
  const edit: EditorAction = { id: 'edit', label: 'Edit', busy: false, onSelect: input.onEdit };
  return { secondary: input.canEdit ? [test, edit] : [test] };
}

function toFrameAction(action: EditorAction): FrameAction {
  return { label: action.label, onSelect: action.onSelect };
}

export function toFrameActions(list: EditorActionList): FrameActions {
  return {
    secondary: list.secondary.map(toFrameAction),
    ...(list.primary ? { primary: toFrameAction(list.primary) } : {}),
  };
}

export const PUBLISH_AFTER_EDIT_QUIET_MS = 600;
export const PUBLISH_WAIT_MESSAGE = 'Wait a moment, then press Publish again.';

export type PublishBlockReason = 'edit' | 'repeat' | null;

export interface EditPublishGuard {
  markEdit: () => void;
  markRepeat: () => void;
  allowsPublish: () => boolean;
  publishBlockReason: () => PublishBlockReason;
  remainingWaitMs: () => number;
}

export function createEditPublishGuard(now: () => number = () => Date.now()): EditPublishGuard {
  let editedAt: number | null = null;
  let repeatedAt: number | null = null;
  const remaining = (at: number | null): number =>
    at === null ? 0 : Math.max(0, PUBLISH_AFTER_EDIT_QUIET_MS - (now() - at));
  const publishBlockReason = (): PublishBlockReason => {
    if (remaining(repeatedAt) > 0) return 'repeat';
    if (remaining(editedAt) > 0) return 'edit';
    return null;
  };
  return {
    markEdit: () => {
      editedAt = now();
    },
    markRepeat: () => {
      repeatedAt = now();
    },
    allowsPublish: () => publishBlockReason() === null,
    publishBlockReason,
    remainingWaitMs: () => Math.max(remaining(editedAt), remaining(repeatedAt)),
  };
}

export function guardBusy(isBusy: () => boolean, run: () => void): () => void {
  return () => {
    if (isBusy()) return;
    run();
  };
}

export type EditorView = 'editor' | 'runs' | 'json' | 'gitops';

export const EDITOR_VIEWS: readonly { readonly id: Exclude<EditorView, 'gitops'>; readonly label: string }[] = [
  { id: 'editor', label: 'Canvas' },
  { id: 'runs', label: 'Runs' },
  { id: 'json', label: 'JSON' },
];

export function editorViewLabel(view: EditorView): string {
  return view === 'gitops' ? 'GitOps' : EDITOR_VIEWS.find(entry => entry.id === view)?.label ?? 'Canvas';
}

export function statusWord(status: string): 'On' | 'Paused' | 'Draft' {
  if (status === 'active') return 'On';
  if (status === 'draft') return 'Draft';
  return 'Paused';
}

export function runListHref(slug: string, status?: string): string {
  const params = new URLSearchParams({ flow: slug });
  if (status) params.set('status', status);
  return `/runs?${params.toString()}`;
}
