export type RightPanel = 'none' | 'assistant' | 'runs' | 'check' | 'note' | 'step' | 'settings';

export interface RightPanelInput {
  readonly tab: 'editor' | 'runs' | 'gitops' | 'json';
  readonly assistantInFrameOpen: boolean;
  readonly inlineAssistantOpen: boolean;
  readonly checkOpen: boolean;
  readonly hasNote: boolean;
  readonly hasStep: boolean;
  readonly settingsOpen: boolean;
}

export function resolveRightPanel(input: RightPanelInput): RightPanel {
  if (input.tab === 'runs') return 'runs';
  if (input.tab !== 'editor') return 'none';
  if (input.assistantInFrameOpen) return 'none';
  if (input.inlineAssistantOpen) return 'assistant';
  if (input.checkOpen) return 'check';
  if (input.hasNote) return 'note';
  if (input.hasStep) return 'step';
  if (input.settingsOpen) return 'settings';
  return 'none';
}
