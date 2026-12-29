import { existsSync, readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CheckButton, CheckPanel } from '../../components/CheckPanel';
import { LeaveDialog } from '../../components/LeaveDialog';
import { isEscapeOwnedByPopup, needsMinimap, resolvePanelReveal } from '../../components/FlowCanvas';
import { FlowsAppFrame } from '../../components/FlowsAppFrame';
import { EditorActionButtons, FlowsStudioWorkspace, stepDisplayName } from '../../components/FlowsStudioWorkspace';
import { TestResultsPanel } from '../../components/TestResultsPanel';
import {
  adviceForFinding,
  buildCheckReport,
  checkButtonView,
  resolveFindingNodes,
  selectableStepId,
  findDirectMessageSteps,
  publishBlocked,
  suggestionForRule,
} from '../check-findings';
import {
  buildEditorActions,
  EDITOR_VIEWS,
  editorViewLabel,
  guardBusy,
  runListHref,
  statusWord,
  toFrameActions,
  type EditorActionInput,
} from '../editor-actions';
import { handleMenuKeyDown, handlePanelEscape, nextMenuIndex } from '../menu-keys';
import { runState } from '../run-words';
import { createStandaloneDataSource } from '../standalone-catalog';
import {
  externalEffectMessage,
  externalEffectOf,
  flattenResult,
  flattenResultRows,
  loopPassLabel,
  rememberRecentEvent,
  resolveSelectedEntryIndex,
  selectTestResult,
  stepDurationLabel,
  stepsNotReached,
  stepStateWord,
  testDataLabel,
  truncationNotice,
  type TestDataChoice,
} from '../test-results';
import { derivePendingCodeInputErrors, formatCodeInputLiteral } from '../code-input-draft';
import { createPanelFocus, focusButtonByLabel, focusLost, focusPanelTitle } from '../panel-focus';
import { resolveRightPanel } from '../right-panel';
import { resolveSelectedStep } from '../test-path';
import {
  applyQueryChange,
  createCommitGate,
  createLeaveGuard,
  createLeaveLinkHandler,
  editingControls,
  hasUnsavedWork,
  JSON_BLOCK_MESSAGE,
  LEAVE_CHOICES,
  resolveLeaveHref,
  type LeaveGuardState,
  type LinkAnchor,
} from '../workspace-guards';
import type { StudioFlow, StudioRun, ValidationSummary } from '../types';
import { validateStudioFlow } from '../validation';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

function demoFlow(overrides: Partial<StudioFlow> = {}): StudioFlow {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'demo-orders',
    title: 'Tag big orders',
    tenant: { connectProfileSlug: 'demo-store' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'big_order', type: 'branch', title: 'Total is over 500', condition: { path: 'trigger.total', op: 'gt', value: 500 } },
      { id: 'done', type: 'noop', title: 'Done' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'big_order' },
      { from: 'big_order', port: 'true', to: 'done' },
    ],
    ...overrides,
  };
}

function actionInput(overrides: Partial<EditorActionInput> = {}): EditorActionInput {
  return {
    editing: false,
    canEdit: true,
    canPublish: true,
    busyAction: null,
    onTest: vi.fn(),
    onSaveDraft: vi.fn(),
    onPublish: vi.fn(),
    onEdit: vi.fn(),
    ...overrides,
  };
}

function summary(findings: ValidationSummary['findings'], byNode: Record<string, number[]> = {}): ValidationSummary {
  const findingsByNode = new Map(Object.entries(byNode).map(([id, indexes]) => [id, indexes.map(index => findings[index]!)]));
  const errorCount = findings.filter(finding => finding.severity === 'error').length;
  return {
    ok: errorCount === 0,
    errorCount,
    warningCount: findings.length - errorCount,
    findings,
    findingsByNode,
    globalFindings: [],
  };
}

function renderWorkspace(flow: StudioFlow, query: { mode?: string; node?: string; tab?: string } = {}) {
  return renderToStaticMarkup(
    <FlowsStudioWorkspace initialFlow={flow} dataSource={createStandaloneDataSource()} initialQuery={query} />,
  );
}

describe('title bar slots from one action list', () => {
  it('maps viewing to Test and Edit and editing to Test, Save draft and Publish', () => {
    const viewing = toFrameActions(buildEditorActions(actionInput()));
    expect(viewing.secondary?.map(action => action.label)).toEqual(['Test']);
    expect(viewing.primary?.label).toBe('Edit');

    const editing = toFrameActions(buildEditorActions(actionInput({ editing: true })));
    expect(editing.secondary?.map(action => action.label)).toEqual(['Test', 'Save draft']);
    expect(editing.primary?.label).toBe('Publish');
    expect(JSON.stringify(editing)).not.toContain('Done');
  });

  it('leaves out Edit for people who may only look and Publish for people who may not publish', () => {
    const looker = buildEditorActions(actionInput({ canEdit: false }));
    expect(looker.secondary.map(action => action.id)).toEqual(['test']);
    expect(looker.primary).toBeUndefined();
    const editor = buildEditorActions(actionInput({ editing: true, canPublish: false }));
    expect(editor.secondary.map(action => action.id)).toEqual(['test', 'save']);
    expect(editor.primary).toBeUndefined();
  });

  it('says Publishing… while busy and ignores extra clicks', () => {
    const busy = buildEditorActions(actionInput({ editing: true, busyAction: 'publish' }));
    expect(busy.primary?.label).toBe('Publishing…');
    expect(busy.primary?.busy).toBe(true);
    expect(buildEditorActions(actionInput({ busyAction: 'simulate' })).secondary[0]?.label).toBe('Testing…');
    expect(buildEditorActions(actionInput({ editing: true, busyAction: 'save' })).secondary[1]?.label).toBe('Saving…');

    let publishing = false;
    let publishCalls = 0;
    const onPublish = guardBusy(
      () => publishing,
      () => {
        publishCalls += 1;
        publishing = true;
      },
    );
    onPublish();
    onPublish();
    onPublish();
    expect(publishCalls).toBe(1);
  });

  it('hands the frame the same action list the frameless editor bar renders', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('<EditorActionButtons actions={editorActions} publishDisabled={Boolean(jsonProblem) || needsChannel || publishBlocked(checkReport)}');
    expect(workspace).toContain('{!frame && <EditorActionButtons actions={editorActions} publishDisabled={Boolean(jsonProblem)} />}');
    expect(workspace.match(/buildEditorActions\(/g)).toHaveLength(1);
    expect(workspace).toContain("name: 'Assistant',");
    const html = renderToStaticMarkup(<EditorActionButtons actions={buildEditorActions(actionInput({ editing: true }))} />);
    expect(html).toContain('>Test</button>');
    expect(html).toContain('>Save draft</button>');
    expect(html).toMatch(/data-slot="button"[^>]*aria-busy="false"[^>]*>Publish<\/button>/);
  });

  it('opens Check at the first problem instead of publishing while something must be fixed', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const publish = workspace.slice(workspace.indexOf('publishHandlerRef.current = guardBusy('), workspace.indexOf('modeHandlerRef.current = next =>'));
    expect(publish).toMatch(/if \(publishBlocked\(checkReport\)\) \{\s*openCheck\(\{ focusFirst: true \}\);\s*return;\s*\}\s*setConfirmPublish\(true\);/);
    const blocked = buildCheckReport({
      flow: demoFlow(),
      validation: summary([{ rule: 'R01_GRAPH_IDS_AND_PORTS', severity: 'error', path: '$.edges.0', message: 'Edge points to a missing step' }]),
    });
    expect(publishBlocked(blocked)).toBe(true);
    expect(publishBlocked(buildCheckReport({ flow: demoFlow(), validation: null }))).toBe(true);
    const warningsOnly = buildCheckReport({
      flow: demoFlow(),
      validation: summary([{ rule: 'R11_WAIT_STALE_TRIGGER', severity: 'warning', path: '$.nodes.0', message: 'Data may be old' }]),
    });
    expect(publishBlocked(warningsOnly)).toBe(false);
  });

  it('draws no title bar of its own inside the frame', () => {
    const html = renderToStaticMarkup(
      <FlowsAppFrame initialContext={{ consoleConfigured: false, consoleState: 'none', appName: 'Automations', signedIn: false }}>
        <FlowsStudioWorkspace initialFlow={demoFlow()} dataSource={createStandaloneDataSource()} initialQuery={{ mode: 'edit' }} />
      </FlowsAppFrame>,
    );
    const bar = html.slice(html.indexOf('<header class="studio-editor-bar nokey">'), html.indexOf('</header>', html.indexOf('studio-editor-bar')));
    expect(bar).not.toContain('studio-editor-title');
    expect(bar).not.toContain('Save draft');
    expect(bar).not.toContain('AI Copilot');
    expect(bar).not.toContain('>Done</button>');
    expect(html.match(/class="studio-editor-bar nokey"/g)).toHaveLength(1);
  });

  it('draws Edit outlined and Publish filled', () => {
    const viewing = renderWorkspace(demoFlow());
    const editing = renderWorkspace(demoFlow(), { mode: 'edit' });
    const button = (html: string, label: string) => html.match(new RegExp(`<button[^>]*>${label}</button>`))?.[0] ?? '';
    expect(button(viewing, 'Edit')).toContain('data-variant="secondary"');
    expect(button(editing, 'Publish')).toContain('data-variant="primary"');
    expect(viewing).toContain('data-outline-primary');
    expect(editing).not.toContain('data-outline-primary');
  });

  it('shows the title and the same actions in the editor bar without the frame', () => {
    const viewing = renderWorkspace(demoFlow());
    expect(viewing).toContain('<h1 class="studio-editor-title">Tag big orders</h1>');
    const viewActions = viewing.slice(viewing.indexOf('aria-label="Flow actions"'));
    expect(viewActions).toContain('>Test</button>');
    expect(viewActions).toContain('>Edit</button>');
    expect(viewing).not.toContain('>Done</button>');
    expect(viewing).not.toContain('aria-label="Undo"');

    const editing = renderWorkspace(demoFlow(), { mode: 'edit' });
    const editActions = editing.slice(editing.indexOf('aria-label="Flow actions"'));
    expect(editActions).toContain('>Save draft</button>');
    expect(editActions).toContain('>Publish</button>');
    expect(editing).not.toContain('>Done</button>');
    expect(editing).not.toContain('aria-label="Workspace mode"');
  });
});

describe('the 44px editor bar', () => {
  const css = read('../../studio.css');

  it('is 44px high on the card color with a line below', () => {
    const rule = css.slice(css.indexOf('.studio-editor-bar {'), css.indexOf('}', css.indexOf('.studio-editor-bar {')));
    expect(rule).toContain('height: 44px;');
    expect(rule).toContain('background-color: var(--ds-card);');
    expect(rule).toContain('border-bottom: 1px solid var(--ds-line);');
  });

  it('puts status and version on the left, the views in the middle and Check, More on the right', () => {
    const editing = renderWorkspace(demoFlow(), { mode: 'edit' });
    const start = editing.indexOf('studio-editor-bar-start');
    const middle = editing.indexOf('studio-editor-bar-middle');
    const end = editing.indexOf('studio-editor-bar-end');
    expect(start).toBeLessThan(middle);
    expect(middle).toBeLessThan(end);
    const middleHtml = editing.slice(middle, end);
    for (const view of ['Canvas', 'Runs', 'Versions', 'For developers']) expect(middleHtml).toContain(`>${view}</button>`);
    expect(middleHtml).not.toContain('GitOps');
    const endHtml = editing.slice(end, editing.indexOf('</header>'));
    const order = ['aria-label="Undo"', 'aria-label="Redo"', 'studio-check-button', 'aria-label="More"'].map(token => endHtml.indexOf(token));
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('names status words, version and run links for the left side', () => {
    expect(statusWord('active')).toBe('On');
    expect(statusWord('draft')).toBe('Draft');
    expect(statusWord('paused')).toBe('Paused');
    expect(runListHref('demo-orders')).toBe('/runs?flow=demo-orders');
    expect(runListHref('demo-orders', 'failed')).toBe('/runs?flow=demo-orders&status=failed');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain("{unsaved ? 'Not saved' : 'Saved'}");
    expect(workspace).toContain("<a href={runListHref(flow.slug, 'waiting_approval')}>{flowMeta.heldRuns} held</a>");
    expect(workspace).toContain("<a href={runListHref(flow.slug, 'failed')}>{flowMeta.failedRuns} failed</a>");
  });

  it('turns the middle into a menu named after the view at 1024px and keeps the right side', () => {
    const narrow = css.slice(css.indexOf('@media (max-width: 64rem) {\n  .studio-editor-bar .studio-view-tabs'));
    expect(narrow).toMatch(/^@media \(max-width: 64rem\) \{\s*\.studio-editor-bar \.studio-view-tabs,\s*\.studio-editor-bar \.studio-segmented\.studio-view-tabs \{\s*display: none;\s*\}\s*\.studio-view-menu \{\s*display: inline-flex;/);
    const block = narrow.slice(0, narrow.indexOf('\n}\n'));
    expect(block).not.toContain('studio-editor-bar-end');
    expect(block).not.toContain('studio-check-button');
    const html = renderWorkspace(demoFlow(), { tab: 'json' });
    expect(html).toMatch(/aria-label="View".*For developers/);
    expect(EDITOR_VIEWS.map(view => view.label)).toEqual(['Canvas', 'Runs', 'Versions']);
    expect(editorViewLabel('gitops')).toBe('Versions');
  });

  it('keeps Flow settings, Arrange, Add note, Import in More', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const more = workspace.slice(workspace.indexOf('const moreItems: MoreMenuItem[] = ['), workspace.indexOf('];', workspace.indexOf('const moreItems')));
    const labels = [...more.matchAll(/label: (?:'([^']+)'|"([^"]+)")/g)].map(match => match[1] ?? match[2]);
    expect(labels).toEqual(['For developers', 'Flow settings', 'Check', 'Test', 'Arrange', 'View automation', 'Add note', 'Import', 'Keyboard shortcuts']);
  });

  it('removes the right rail, the bottom test buttons and the old validity pill', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    for (const gone of ['studio-tool-rail', 'studio-stage-cta', 'Test with custom input', 'Test workflow', 'Dry run', 'Run trace', 'studio-validation-pill', 'DryRunDrawer', 'Workspace mode']) {
      expect(workspace).not.toContain(gone);
    }
    expect(existsSync(new URL('../../components/DryRunDrawer.tsx', import.meta.url))).toBe(false);
  });

  it('keeps compact canvas controls at the bottom left with Add step while editing', () => {
    const canvas = read('../../components/FlowCanvas.tsx');
    expect(canvas).not.toContain('<Controls');
    expect(canvas).toContain('aria-label="Zoom out"');
    expect(canvas).toContain('aria-label="Zoom in"');
    expect(canvas).toContain('{Math.round(zoom * 100)}%');
    expect(canvas).toMatch(/>\s*Fit\s*</);
    expect(canvas).toContain('<span>Add step</span>');
    expect(canvas).toContain('<CanvasControls onFit={() => fitFlow({ animate: true, withToast: toastCurrent })} onAddStep={editable ? onAddStep : undefined} direction={direction} onSwitchDirection={switchDirection} numbersOn={numbers ? numbers.status !== \'off\' && numbers.status !== \'none\' : undefined} numbersHint={numbers?.status === \'none\' ? NUMBERS_AFTER_PUBLISH_MESSAGE : undefined} onToggleNumbers={numbers ? onToggleNumbers : undefined} />');
    const rule = css.slice(css.indexOf('.studio-canvas-controls {'), css.indexOf('}', css.indexOf('.studio-canvas-controls {')));
    expect(rule).toContain('left: 16px;');
    expect(rule).toContain('bottom: 16px;');
    expect(renderWorkspace(demoFlow(), { mode: 'edit' })).toContain('<span>Add step</span>');
    expect(renderWorkspace(demoFlow())).not.toContain('<span>Add step</span>');
  });

  it('shows the minimap only when Fit would need less than 50% zoom', () => {
    expect(needsMinimap(0.49)).toBe(true);
    expect(needsMinimap(0.5)).toBe(false);
    expect(needsMinimap(1)).toBe(false);
    expect(read('../../components/FlowCanvas.tsx')).toContain('{showMinimap && (');
  });
});

describe('the docked panel', () => {
  const css = read('../../studio.css');

  it('reserves up to 400px beside the canvas with its own scroll', () => {
    const block = css.slice(css.indexOf('@media (min-width: 48.0625rem) {\n  .studio-workbench > .studio-inspector,'));
    const rule = block.slice(0, block.indexOf('}'));
    for (const declaration of [
      'position: static;',
      'flex: 0 0 min(400px, 45%);',
      'border-left: 1px solid var(--ds-line);',
      'height: 100%;',
      'width: min(400px, 45%);',
      'padding: 16px;',
      'background-color: var(--ds-card);',
      'box-sizing: border-box;',
      'overflow-y: auto;',
    ]) {
      expect(rule).toContain(declaration);
    }
    expect(css).toMatch(/\.studio-inspector input\.studio-input,\n\.studio-inspector select\.studio-input \{\s*min-height: 36px;\s*height: 36px;/);
  });

  it('pans at the current zoom only when the step would sit under the panel', () => {
    const viewport = { x: 0, y: 0, zoom: 0.8 };
    const visible = resolvePanelReveal({ node: { x: 100, y: 100, width: 72, height: 72 }, viewport, canvasWidth: 1200, panelInset: 416 });
    expect(visible).toBeNull();
    const covered = resolvePanelReveal({ node: { x: 1100, y: 200, width: 72, height: 72 }, viewport, canvasWidth: 1200, panelInset: 416 });
    expect(covered).not.toBeNull();
    expect(covered!.zoom).toBe(0.8);
    expect(covered!.x).toBeCloseTo(1100 + 36 + 416 / 1.6);
    expect(covered!.y).toBe(236);
    expect(resolvePanelReveal({ node: { x: 1100, y: 200, width: 72, height: 72 }, viewport, canvasWidth: 1200, panelInset: 0 })).toBeNull();
    const canvas = read('../../components/FlowCanvas.tsx');
    expect(canvas).not.toContain('Math.max(getZoom(), 0.85)');
    expect(canvas).toContain('const zoom = Math.max(0.8, getViewport().zoom);');
  });

  it('shows one panel at a time: step, start, Check, note or settings', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const chain = workspace.slice(workspace.indexOf('{showInlineCopilot ? ('), workspace.indexOf('</>)}'));
    const order = ["rightPanel === 'runs' ? (", 'showCheck ? (', "rightPanel === 'note' && selectedNote ? (", "rightPanel === 'step' && selectedNode ? (", 'aria-label="Flow settings"'].map(token => chain.indexOf(token));
    expect(order.every(index => index > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const openCheck = workspace.slice(workspace.indexOf('function openCheck('), workspace.indexOf('function toggleCheck('));
    expect(openCheck).toContain("updateSelectedNode('');");
    expect(openCheck).toContain('setSettingsOpen(false);');
    const select = workspace.slice(workspace.indexOf('function handleCanvasSelect('), workspace.indexOf('function handleDryRunStepSelect('));
    expect(select).toMatch(/if \(nodeId\) \{\s*panelFocus\.remember\(\);\s*setCheckOpen\(false\);/);
    expect(workspace).toContain("hidden={showPicker}\n          />\n        ) : rightPanel === 'note' && selectedNote ? (");
    const html = renderWorkspace(demoFlow(), { node: 'big_order' });
    expect(html.match(/<aside class="studio-inspector/g)).toHaveLength(1);
  });

  it('gives a step Settings, Input and Output tabs, and Check and notes none', () => {
    const html = renderWorkspace(demoFlow(), { node: 'big_order' });
    expect(html).toContain('>Settings</button>');
    expect(html).toContain('>Input</button>');
    expect(html).toContain('>Output</button>');
    expect(html).not.toContain('>Configuration</button>');
    expect(html).toContain('<h2 tabindex="-1" data-panel-title="true">Total is over 500</h2>');
    const check = renderToStaticMarkup(
      <CheckPanel report={buildCheckReport({ flow: demoFlow(), validation: summary([]) })} stepName={() => undefined} onShowStep={() => {}} onClose={() => {}} />,
    );
    expect(check).not.toContain('role="tablist"');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const note = workspace.slice(workspace.indexOf('aria-label="Sticky note settings"'), workspace.indexOf('</aside>', workspace.indexOf('aria-label="Sticky note settings"')));
    expect(note).not.toContain('role="tablist"');
  });

  it('orders Setup: title, main fields, conditions, failure, run mode, numbers, then For developers', () => {
    const inspector = read('../../components/NodeInspector.tsx');
    const setup = inspector.slice(inspector.indexOf('id="studio-inspector-panel-setup"'));
    const markers = [
      '{stepNameField}',
      '<p>{MARKED_OFF_WARNING}</p>',
      'label="Arguments"',
      'aria-label="Condition filter preview"',
      '&& failureOptions}',
      '{!defaultControlMode && runModeField}',
      '<StepMetricsPanel numbers={numbers}',
      'studio-developer-details',
    ].map(marker => setup.indexOf(marker));
    expect(markers.every(index => index >= 0)).toBe(true);
    expect([...markers].sort((a, b) => a - b)).toEqual(markers);
    const developers = setup.slice(setup.indexOf('studio-developer-details'));
    expect(developers).toContain('{stepTools}');
    const tools = inspector.slice(inspector.indexOf('const stepJson ='), inspector.indexOf('const stepNameField ='));
    for (const label of ['Step ID', 'Tool name', 'Schema hash', 'Step JSON']) expect(tools).toContain(label);
    expect(inspector).not.toContain('<details open');
  });
});

describe('Test results replace the drawer', () => {
  const run: StudioRun = {
    id: 'run_demo',
    flowSlug: 'demo-orders',
    status: 'succeeded',
    dryRun: true,
    executedExternalWrites: 0,
    steps: [
      { nodeId: 'start', status: 'succeeded', output: { order: { total: 640, tags: ['vip'] } } },
      { nodeId: 'big_order', status: 'succeeded', output: { matched: true } },
      { nodeId: 'done', status: 'skipped' },
    ],
  };
  const props = {
    run,
    stale: false,
    busy: false,
    selectedIndex: null,
    stepName: (id: string) => stepDisplayName(demoFlow(), id),
    onSelectStep: () => {},
    testData: { kind: 'sample' } as const,
    recentEvents: [],
    onChooseTestData: () => {},
    onOpenCustomData: () => {},
    editable: true,
  };

  it('starts with the test data menu and lists steps in the order they ran with state words', () => {
    const html = renderToStaticMarkup(<TestResultsPanel {...props} selectedNodeId="big_order" />);
    expect(html).toContain('Test data: sample event');
    const names = [...html.matchAll(/class="studio-test-step-name">([^<]+)</g)].map(match => match[1]);
    expect(names).toEqual(['Start', 'Total is over 500', 'Done']);
    expect(html).toContain('>Done</span>');
    expect(html).toContain('>Skipped</span>');
    expect(html).not.toContain('big_order');
  });

  it('shows the chosen step as a Name and Value table with the full JSON under For developers', () => {
    const html = renderToStaticMarkup(<TestResultsPanel {...props} selectedNodeId="start" />);
    expect(html).toContain('<th scope="col">Name</th><th scope="col">Value</th>');
    expect(html.indexOf('studio-test-step-detail')).toBeGreaterThan(html.indexOf('</ol>'));
    expect(html).toContain('Order total</th><td>640</td>');
    expect(html).toContain('Order tags 0</th><td>vip</td>');
    expect(html).toMatch(/<details data-slot="disclosure"><summary><span>For developers<\/span>.*?<\/summary><pre[^>]*>.*&quot;order&quot;.*&quot;total&quot;: 640.*&quot;vip&quot;.*<\/pre><\/details>/s);
    expect(html.match(/Nothing outside Archway was changed\./g)).toHaveLength(1);
    expect(html).not.toContain('No action outside Archway was carried out.');
    expect(html).toContain('<pre class="studio-test-output mono">');
    expect(flattenResult({ a: { b: 1 }, list: [] })).toEqual([
      { name: 'a.b', value: '1' },
      { name: 'list', value: 'No items' },
    ]);
  });

  it('keeps the canvas selection and the list in step', () => {
    expect(resolveSelectedEntryIndex(run.steps!, 'big_order', null)).toBe(1);
    expect(resolveSelectedEntryIndex(run.steps!, 'big_order', 0)).toBe(1);
    expect(resolveSelectedEntryIndex(run.steps!, 'start', 0)).toBe(0);
    expect(resolveSelectedEntryIndex(run.steps!, 'missing', null)).toBeNull();
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('onSelectStep={handleTestResultSelect}');
    expect(workspace).toMatch(/function handleTestResultSelect\(nodeId: string, index: number\) \{\s*handleDryRunStepSelect\(nodeId, index\);\s*\}/);
    expect(workspace).toContain("setPanelTab(selection.panelTab === 'results' ? 'test' : selection.panelTab);");
    expect(workspace).toContain('selectedNodeId={selectedNodeId}');
  });

  it('says when nothing ran yet or the flow changed, and offers recent and own data', () => {
    expect(renderToStaticMarkup(<TestResultsPanel {...props} run={null} selectedNodeId="" />)).toContain('No test results yet');
    expect(renderToStaticMarkup(<TestResultsPanel {...props} stale selectedNodeId="" />)).toContain('Automation changed since last test');
    const recent = rememberRecentEvent([], { order: 1 }, new Date(2026, 11, 24, 9, 5));
    expect(rememberRecentEvent(recent, { order: 1 }, new Date(2026, 11, 24, 9, 6))).toHaveLength(1);
    expect(testDataLabel(recent[0]!)).toMatch(/^Test data: your data from /);
    expect(stepStateWord('cancelled')).toBe('Canceled');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain("void handleDryRun(testData.kind === 'recent' ? { triggerPayload: testData.payload } : undefined)");
  });

  it('has no drawer under the canvas', () => {
    const html = renderWorkspace(demoFlow());
    expect(html).not.toContain('studio-dryrun-dock');
    expect(html).not.toContain('Dry run trace');
    expect(read('../../studio.css')).not.toContain('studio-dryrun-dock');
  });
});

describe('Check', () => {
  const errors: ValidationSummary['findings'] = [
    { rule: 'R04_FILTER_AST', severity: 'error', path: '$.nodes.0.condition', message: 'Condition has no field' },
    { rule: 'R11_WAIT_STALE_TRIGGER', severity: 'warning', path: '$.nodes.0', message: 'Data may be old after the wait' },
  ];

  it('counts errors and warnings only, never suggestions or Same start', () => {
    const report = buildCheckReport({
      flow: demoFlow(),
      validation: summary(errors, { big_order: [0, 1] }),
      audit: {
        findings: [
          { id: 'a1', severity: 'info', code: 'SLOW_PATH', message: 'Two lookups could be one', suggestion: 'Merge the lookups.' },
          { id: 'a2', severity: 'warning', code: 'NO_LIMIT', nodeId: 'big_order', message: 'No limit set', suggestion: 'Add a limit.' },
        ],
      },
      overlaps: [{ triggerKind: 'connections_event', eventName: 'order_created', flows: ['other-flow', 'third-flow'], severity: 'info', reason: 'Both start on new orders.' }],
    });
    expect(report.mustFix).toHaveLength(1);
    expect(report.worthALook).toHaveLength(2);
    expect(report.suggestions).toHaveLength(1);
    expect(report.sameStart).toHaveLength(1);
    expect(report.problemCount).toBe(3);
    expect(checkButtonView(report)).toEqual({ label: '3 problems', tone: 'error' });
    const html = renderToStaticMarkup(
      <CheckPanel report={report} stepName={id => stepDisplayName(demoFlow(), id)} onShowStep={() => {}} onClose={() => {}} />,
    );
    expect(html).toContain('aria-label="Must fix"');
    expect(html).toContain("These stop the flow from being published.");
    expect(html).toContain('aria-label="Worth a look"');
    expect(html).toContain('aria-label="Suggestions"');
    expect(html).toContain('<strong class="studio-check-message">');
    expect(html).toContain('aria-label="Same start"');
    expect(html).toContain('2 other automations also start on this event');
    expect(html).toContain('href="/flows/other-flow"');
    expect(html).not.toMatch(/score/i);
  });

  it('says No problems only after a clean local validation', () => {
    const clean = buildCheckReport({ flow: demoFlow(), validation: summary([]) });
    expect(checkButtonView(clean).label).toBe('No problems');
    const suggestionsOnly = buildCheckReport({
      flow: demoFlow(),
      validation: summary([]),
      audit: { findings: [{ id: 's', severity: 'info', code: 'IDEA', message: 'An idea', suggestion: 'Try it.' }] },
    });
    expect(checkButtonView(suggestionsOnly)).toEqual({ label: 'No problems', tone: 'ok' });
    const notRun = buildCheckReport({ flow: demoFlow(), validation: null });
    expect(checkButtonView(notRun).label).not.toBe('No problems');
    const failed = buildCheckReport({ flow: demoFlow(), validation: null, validationFailed: true });
    expect(checkButtonView(failed).label).not.toBe('No problems');
    for (const report of [notRun, failed]) {
      expect(renderToStaticMarkup(<CheckButton report={report} open={false} onToggle={() => {}} />)).not.toContain('No problems');
      expect(renderToStaticMarkup(<CheckPanel report={report} stepName={() => undefined} onShowStep={() => {}} onClose={() => {}} />)).not.toContain('No problems');
    }
    expect(renderToStaticMarkup(<CheckButton report={clean} open={false} onToggle={() => {}} />)).toContain('<span>Check</span>');
    const unavailable = buildCheckReport({ flow: demoFlow(), validation: summary([]), audit: 'unavailable' });
    expect(renderToStaticMarkup(<CheckPanel report={unavailable} stepName={() => undefined} onShowStep={() => {}} onClose={() => {}} />)).toContain('Suggestions are not available right now.');
  });

  it('warns under Worth a look when a step sends an email or text directly', () => {
    const flow = demoFlow({
      nodes: [
        ...demoFlow().nodes,
        { id: 'mail', type: 'connect_tool', tool: 'resend_send_email', title: 'Email the buyer' },
        { id: 'text', type: 'connect_tool', tool: 'twilio.send_sms' },
        { id: 'note', type: 'connect_tool', tool: 'slack_post_message' },
        { id: 'own', type: 'connect_tool', tool: 'acme_send_email' },
      ],
    });
    expect(findDirectMessageSteps(flow).map(node => node.id)).toEqual(['mail', 'text', 'own']);
    const report = buildCheckReport({ flow, validation: summary([]) });
    expect(report.mustFix).toHaveLength(0);
    expect(report.worthALook.map(finding => finding.nodeId)).toEqual(['mail', 'text', 'own']);
    expect(publishBlocked(report)).toBe(false);
    const html = renderToStaticMarkup(
      <CheckPanel report={report} stepName={id => stepDisplayName(flow, id)} onShowStep={() => {}} onClose={() => {}} />,
    );
    expect(html).toContain('Email the buyer');
    expect(html).toContain('Campaigns checks that the customer agreed to get messages.');
  });

  it('gives every finding what is wrong, what to do and Show step', () => {
    const report = buildCheckReport({ flow: demoFlow(), validation: summary(errors, { big_order: [0] }) });
    const html = renderToStaticMarkup(
      <CheckPanel report={report} stepName={id => stepDisplayName(demoFlow(), id)} onShowStep={() => {}} onClose={() => {}} focusFirstProblem />,
    );
    expect(html).toContain('Condition has no field');
    expect(html).toContain(suggestionForRule('R04_FILTER_AST'));
    expect(html.match(/>Show step<\/button>/g)).toHaveLength(1);
    expect(suggestionForRule('UNKNOWN')).toBe('Open the step and change the setting this names.');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const show = workspace.slice(workspace.indexOf('function showStepFromCheck('), workspace.indexOf('function openFlowSettings('));
    expect(show).toContain('updateSelectedNode(targetId);');
    expect(show).toContain('setFocusNodeRequest(previous => ({ id: targetId, seq: (previous?.seq ?? 0) + 1 }));');
    expect(workspace).toContain('onShowStep={showStepFromCheck}');
  });

  it('replaces the validity pill in the editor bar with the Check button', () => {
    const broken = demoFlow({ edges: [{ from: 'start', port: 'out', to: 'missing_step' }] });
    expect(validateStudioFlow(broken).ok).toBe(false);
    const html = renderWorkspace(broken);
    expect(html).toMatch(/class="studio-check-button is-error"[^>]*aria-label="Check: \d+ problems?"/);
    expect(html).not.toContain('studio-validation-pill');
    expect(renderWorkspace(demoFlow())).toContain('aria-label="Check: No problems"');
  });
});

describe('hygiene', () => {
  const files = [
    '../../components/CheckPanel.tsx',
    '../../components/TestResultsPanel.tsx',
    '../../components/FlowsStudioWorkspace.tsx',
    '../../components/FlowCanvas.tsx',
    '../../components/NodeInspector.tsx',
    '../check-findings.ts',
    '../editor-actions.ts',
    '../test-results.ts',
    '../menu-keys.ts',
    '../workspace-guards.ts',
    '../right-panel.ts',
    '../panel-focus.ts',
    '../../components/LeaveDialog.tsx',
    '../../components/CopilotPanel.tsx',
    '../../app/_components/StandaloneWorkspace.tsx',
  ];

  it('has no comments, suppressions, TODOs or hex colors in the slice files', () => {
    for (const file of files) {
      const source = read(file);
      const withoutStrings = source.replace(/(['"`])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');
      expect(withoutStrings, file).not.toMatch(/(^|[^:])\/\/(?!\/)/m);
      expect(withoutStrings, file).not.toMatch(/\/\*/);
      expect(source, file).not.toMatch(/\{\s*\/\*/);
      expect(source, file).not.toMatch(/TODO|FIXME|@ts-ignore|@ts-expect-error|eslint-disable/);
      if (file.endsWith('.tsx')) expect(source, file).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
  });
});


function depthAt(css: string, marker: string): number {
  const index = css.indexOf(marker);
  expect(index).toBeGreaterThan(-1);
  let depth = 0;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (css[cursor] === '{') depth += 1;
    if (css[cursor] === '}') depth -= 1;
  }
  return depth;
}

describe('layout audit fixes', () => {
  const css = read('../../studio.css');
  const outerDepth = depthAt(css, '.studio-inspector.is-floating {');

  it('keeps every Slice 3 rule in the same nested block as the older rules', () => {
    for (const marker of ['.studio-editor-bar {', '.studio-view-menu {', '.studio-check-button {', '.studio-menu {', '.studio-check-finding {']) {
      expect(depthAt(css, marker), marker).toBe(outerDepth);
    }
    expect(depthAt(css, '@keyframes studio-spin')).toBe(0);
  });

  it('hides the view tabs at 1024px and below and shows the view menu', () => {
    expect(css).toMatch(/@media \(max-width: 64rem\) \{\s*\.studio-editor-bar \.studio-view-tabs,[^}]*\{\s*display: none;/);
    expect(css).toMatch(/\.studio-editor-bar \.studio-toolbar-group,[^}]*\{\s*flex-wrap: nowrap;/);
    expect(css).toMatch(/\.studio-editor-actions \{[^}]*flex-wrap: nowrap;/);
  });

  it('keeps every bar control on one line so the 44px bar never wraps or overlaps', () => {
    expect(css).toMatch(/\.studio-editor-bar \{[^}]*grid-template-columns: minmax\(0, 1fr\) auto minmax\(max-content, 1fr\);/);
    expect(css).toMatch(/\.studio-editor-bar button,\s*\.studio-editor-bar select \{\s*flex-shrink: 0;\s*white-space: nowrap;/);
    expect(css).toMatch(/\.studio-editor-bar-end \{\s*flex-wrap: nowrap;/);
    expect(css).toMatch(/\.studio-editor-bar-start > \.studio-editor-title \{[^}]*text-overflow: ellipsis;/);
  });

  it('gives the docked panel exact geometry and a scroll container', () => {
    const block = css.slice(css.indexOf('@media (min-width: 48.0625rem) {\n  .studio-workbench > .studio-inspector,'));
    const rule = block.slice(0, block.indexOf('}') + 1);
    expect(rule).toContain('width: min(400px, 45%);');
    expect(rule).toContain('flex: 0 0 min(400px, 45%);');
    expect(rule).toContain('border-left: 1px solid var(--ds-line);');
    expect(rule).toContain('height: 100%;');
    expect(rule).toContain('padding: 16px;');
    expect(rule).toContain('box-sizing: border-box;');
    expect(rule).toContain('background-color: var(--ds-card);');
    expect(rule).toContain('overflow-y: auto;');
    expect(rule).toContain('position: static;');
  });
});

describe('Check on nested steps', () => {
  const nested = demoFlow({
    nodes: [
      {
        id: 'loop',
        type: 'for_each',
        title: 'Each order',
        body: { nodes: [{ id: 'mail', type: 'tool', tool: 'resend.send_email', title: 'Email buyer' }] },
      },
    ],
  });

  it('finds direct messages inside for_each bodies', () => {
    expect(findDirectMessageSteps(nested).map(node => node.id)).toEqual(['mail']);
    const arrayBody = demoFlow({
      nodes: [{ id: 'loop', type: 'for_each', body: [{ id: 'text', type: 'tool', tool: 'twilio.send_sms' }] }],
    });
    expect(findDirectMessageSteps(arrayBody).map(node => node.id)).toEqual(['text']);
  });

  it('names nested steps and selects their owning step', () => {
    expect(stepDisplayName(nested, 'mail')).toBe('Email buyer');
    expect(stepDisplayName(nested, 'mail')).not.toBe('Removed step');
    expect(stepDisplayName(nested, 'gone')).toBe('Removed step');
    expect(selectableStepId(nested, 'mail')).toBe('loop');
    expect(selectableStepId(nested, 'loop')).toBe('loop');
  });
});

describe('Runs counts match the linked list', () => {
  it('counts held and failed by the same states the Runs filters use', () => {
    const states = (statuses: string[], filter: string) => statuses.filter(status => runState({ status }).filter === filter);
    expect(states(['waiting_approval', 'waiting', 'running'], 'waiting_approval')).toEqual(['waiting_approval']);
    expect(states(['failed', 'timed_out', 'start_failed', 'succeeded'], 'failed')).toEqual(['failed', 'timed_out', 'start_failed']);
    expect(runState({ status: 'running', awaitingApproval: true }).filter).toBe('waiting_approval');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain("runState(r).filter === 'waiting_approval'");
    expect(workspace).toContain("runState(r).filter === 'failed'");
  });
});

describe('panel exclusivity', () => {
  const workspace = read('../../components/FlowsStudioWorkspace.tsx');
  const body = (name: string) => {
    const start = workspace.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    return workspace.slice(start, start + 900);
  };

  it('closes Check and Copilot when a note is added', () => {
    const note = body('handleAddStickyNote');
    expect(note).toContain('setCheckOpen(false)');
    expect(note).toContain('setCopilotOpen(false)');
  });

  it('closes Copilot when settings, Check, a step or a finished test opens', () => {
    for (const name of ['openFlowSettings', 'openCheck', 'showStepFromCheck', 'handleDryRunStepSelect', 'handleCanvasSelect']) {
      expect(body(name), name).toContain('setCopilotOpen(false)');
    }
    const finished = workspace.slice(workspace.indexOf("setPanelTab('test');"), workspace.indexOf("setPanelTab('test');") + 200);
    expect(finished).toContain('setCopilotOpen(false)');
  });
});

describe('Escape and focus', () => {
  const fakeEvent = (key: string, target: { closest: (selector: string) => unknown }, inside = true) => {
    const stopPropagation = vi.fn();
    return {
      key,
      defaultPrevented: false,
      target,
      currentTarget: { contains: () => inside },
      stopPropagation,
    } as unknown as Parameters<typeof handlePanelEscape>[0];
  };

  it('closes the panel on Escape unless a nested popup owns the key', () => {
    const onClose = vi.fn();
    handlePanelEscape(fakeEvent('Escape', { closest: () => null }), onClose);
    expect(onClose).toHaveBeenCalledTimes(1);
    handlePanelEscape(fakeEvent('Escape', { closest: () => ({}) }), onClose);
    handlePanelEscape(fakeEvent('Enter', { closest: () => null }), onClose);
    handlePanelEscape(fakeEvent('Escape', { closest: () => null }, false), onClose);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('wires Escape and focus restoration into every right panel', () => {
    expect(read('../../components/CheckPanel.tsx')).toContain('handlePanelEscape(event, onClose)');
    expect(read('../../components/NodeInspector.tsx')).toContain('handlePanelEscape(event, onClose)');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('handlePanelEscape(event, closeSelectedPanel)');
    expect(workspace).toContain('onClose={closeCheck}');
    expect(workspace).toContain('onClose={closeSelectedPanel}');
    expect(workspace).toMatch(/function showStepFromCheck[\s\S]*requestPanelFocus\(\)/);
    expect(workspace).toMatch(/function closeCheck\(\) \{[\s\S]*panelFocus\.restore[\s\S]*studio-check-button/);
  });
});

describe('menu keyboard behavior', () => {
  it('cycles with arrows, Home and End', () => {
    expect(nextMenuIndex('ArrowDown', -1, 3)).toBe(0);
    expect(nextMenuIndex('ArrowDown', 2, 3)).toBe(0);
    expect(nextMenuIndex('ArrowUp', 0, 3)).toBe(2);
    expect(nextMenuIndex('Home', 2, 3)).toBe(0);
    expect(nextMenuIndex('End', 0, 3)).toBe(2);
    expect(nextMenuIndex('a', 0, 3)).toBeNull();
    expect(nextMenuIndex('ArrowDown', 0, 0)).toBeNull();
  });

  it('focuses the first item on open and returns focus on Escape in both menus', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const results = read('../../components/TestResultsPanel.tsx');
    for (const source of [workspace, results]) {
      expect(source).toContain('focusFirstMenuItem(rootRef.current)');
      expect(source).toContain('handleMenuKeyDown(event');
      expect(source).toContain('restoreFocus: () => buttonRef.current?.focus()');
    }
  });
});

describe('long test results', () => {
  it('reports when rows are capped and says how to see everything', () => {
    const big = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`field${index}`, index]));
    const result = flattenResultRows(big);
    expect(result.rows).toHaveLength(200);
    expect(result.truncated).toBe(true);
    expect(result.totalCount).toBe(500);
    expect(truncationNotice(result)).toBe('Showing first 200 of 500 fields. Switch to JSON to see everything.');
    expect(flattenResult(big)).toHaveLength(200);
    const small = flattenResultRows({ a: 1 });
    expect(small.truncated).toBe(false);
    expect(truncationNotice(small)).toBeNull();
    expect(read('../../components/TestResultsPanel.tsx')).toContain('truncationNotice(flattened)');
  });
});

describe('public naming', () => {
  it('uses only Assistant as the assistant name', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain("name: 'Assistant',");
    const labels = Array.from(workspace.matchAll(/name: '([A-Za-z ]+)',/g)).map(match => match[1]);
    expect(labels.filter(label => label === 'Assistant').length).toBeGreaterThan(0);
  });
});


function loopFlow(): StudioFlow {
  return demoFlow({
    nodes: [
      { id: 'each', type: 'for_each', title: 'Each order', body: { nodes: [{ id: 'tag', type: 'noop', title: 'Tag order' }] } },
      { id: 'done', type: 'noop', title: 'Done' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'each' },
      { from: 'each', port: 'done', to: 'done' },
    ],
  });
}

function loopRun(passes = 10): StudioRun {
  return {
    id: 'run-loop',
    flowSlug: 'demo-orders',
    status: 'succeeded',
    dryRun: true,
    executedExternalWrites: 0,
    steps: [
      { nodeId: 'start', status: 'succeeded', output: { total: 3 } },
      { nodeId: 'each', status: 'succeeded', output: { count: passes } },
      ...Array.from({ length: passes }, (_, pass) => ({ nodeId: 'tag', status: 'succeeded' as const, output: { pass: pass + 1 }, durationMs: 12 })),
      { nodeId: 'done', status: 'succeeded', output: {} },
    ],
  };
}

function fakeElement(connected = true) {
  return { isConnected: connected, focus: vi.fn() };
}

function leaveHarness(options: { unsaved: boolean; saveResult?: boolean }) {
  const states: LeaveGuardState[] = [];
  const navigate = vi.fn();
  const save = vi.fn(async () => options.saveResult ?? true);
  const guard = createLeaveGuard({
    isUnsaved: () => options.unsaved,
    save,
    onChange: state => states.push(state),
    saveFailedMessage: () => 'Fix unresolved JSON input errors before saving.',
  });
  return { guard, navigate, save, states };
}

function anchorEvent(href: string, overrides: Partial<{ button: number; metaKey: boolean; target: string | null }> = {}) {
  const anchor: LinkAnchor = {
    getAttribute: (name: string) => (name === 'href' ? href : name === 'target' ? (overrides.target ?? null) : null),
    hasAttribute: () => false,
  };
  return {
    target: { closest: (selector: string) => (selector === 'a[href]' ? anchor : null) },
    button: overrides.button ?? 0,
    metaKey: overrides.metaKey ?? false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    preventDefault: vi.fn(),
    stopImmediatePropagation: vi.fn(),
  };
}

const PAGE = { href: 'https://flows.example.test/flows/demo-orders?mode=view', origin: 'https://flows.example.test' };

describe('review 41 item 1: typed JSON is never thrown away', () => {
  it('blocks every change from elsewhere while JSON is not applied, and says why', () => {
    const blocked = vi.fn();
    const gate = createCommitGate({ isJsonDirty: () => true, onBlocked: blocked });
    expect(gate()).toBe(false);
    expect(blocked).toHaveBeenCalledWith('Apply or discard your JSON first');
    expect(gate({ applyingJson: true })).toBe(true);
    const clean = createCommitGate({ isJsonDirty: () => false, onBlocked: blocked });
    expect(clean()).toBe(true);
    expect(blocked).toHaveBeenCalledTimes(1);
  });

  it('turns off Arrange, Add note, Undo, Redo, Add step, the direction switch and the assistant Apply with the reason', () => {
    const typed = editingControls({ editable: true, jsonDirty: true, canUndo: true, canRedo: true });
    for (const control of Object.values(typed)) expect(control).toEqual({ disabled: true, reason: JSON_BLOCK_MESSAGE });
    const free = editingControls({ editable: true, jsonDirty: false, canUndo: true, canRedo: false });
    expect(free.tidyUp.disabled).toBe(false);
    expect(free.undo.disabled).toBe(false);
    expect(free.redo.disabled).toBe(true);
  });

  it('keeps the typed text when Arrange and Add note are pressed: nothing reaches the flow', () => {
    const state = { jsonDraft: '{ "typed": true }', jsonDirty: true, commits: 0, error: '' };
    const gate = createCommitGate({ isJsonDirty: () => state.jsonDirty, onBlocked: message => (state.error = message) });
    const commit = (options?: { applyingJson?: boolean }) => {
      if (!gate(options)) return;
      state.commits += 1;
      state.jsonDirty = false;
      state.jsonDraft = '{}';
    };
    commit();
    commit();
    expect(state).toMatchObject({ jsonDraft: '{ "typed": true }', jsonDirty: true, commits: 0, error: JSON_BLOCK_MESSAGE });
    commit({ applyingJson: true });
    expect(state).toMatchObject({ jsonDirty: false, commits: 1 });
  });

  it('wires the gate into commit, undo, redo, the picker and the assistant, and offers Discard JSON', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('if (!commitGate(options)) return;');
    expect(workspace).toContain('commitFlow(nextFlow, { applyingJson: true });');
    expect(workspace.match(/if \(jsonDirtyRef\.current\) \{\s*setErrorMessage\(JSON_BLOCK_MESSAGE\);\s*return;\s*\}/g)?.length).toBeGreaterThanOrEqual(5);
    expect(workspace).toContain('disabled={controls.undo.disabled}');
    expect(workspace).toContain('editable={contentEditable}');
    expect(workspace).toContain('Discard JSON');
    const html = renderWorkspace(demoFlow(), { mode: 'edit', tab: 'json' });
    expect(html).toContain('Apply JSON');
    expect(html).toContain('Discard JSON');
  });
});

describe('review 41 item 2: results of steps inside a loop open', () => {
  const flow = loopFlow();
  const owner = (id: string) => selectableStepId(flow, id);

  it('selects the enclosing loop and keeps the chosen pass', () => {
    const steps = loopRun().steps!;
    const third = steps.findIndex(step => step.nodeId === 'tag') + 2;
    const selection = selectTestResult({ nodeId: 'tag', index: third, owner });
    expect(selection).toEqual({ selectedNodeId: 'each', index: third, panelTab: 'results', focusNodeId: 'each' });
    expect(flow.nodes.some(node => node.id === selection.selectedNodeId)).toBe(true);
    expect(resolveSelectedEntryIndex(steps, selection.selectedNodeId, selection.index, owner)).toBe(third);
    expect(resolveSelectedStep(steps, selection.selectedNodeId, selection.index, owner)).toBe(steps[third]);
    expect(resolveRightPanel({ tab: 'editor', assistantInFrameOpen: false, inlineAssistantOpen: false, checkOpen: false, hasNote: false, hasStep: true, settingsOpen: false })).toBe('step');
  });

  it('says which pass an entry is, and nothing for steps outside a loop', () => {
    const steps = loopRun().steps!;
    const first = steps.findIndex(step => step.nodeId === 'tag');
    expect(loopPassLabel(steps, first + 2, owner)).toBe('Pass 3 of 10');
    expect(loopPassLabel(steps, first + 9, owner)).toBe('Pass 10 of 10');
    expect(loopPassLabel(steps, 0, owner)).toBeNull();
    const html = renderToStaticMarkup(
      <TestResultsPanel
        run={loopRun()}
        stale={false}
        busy={false}
        selectedNodeId="each"
        selectedIndex={first + 2}
        stepName={id => stepDisplayName(flow, id)}
        onSelectStep={() => {}}
        stepOwner={owner}
        testData={{ kind: 'sample' }}
        recentEvents={[]}
        onChooseTestData={() => {}}
        onOpenCustomData={() => {}}
        editable
      />,
    );
    expect(html).toContain('Pass 3 of 10');
    expect(html.match(/class="is-selected"/g)).toHaveLength(1);
    expect(html).toMatch(/<th scope="row">Pass<\/th><td>3<\/td>/);
  });

  it('wires the loop owner through the workspace selection', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('const selection = selectTestResult({ nodeId, index, owner: stepOwner });');
    expect(workspace).toContain('resolveSelectedStep(dryRun?.steps ?? [], selectedNodeId, selectedDryRunStepIndex, stepOwner)');
    expect(workspace).toContain('stepOwner={stepOwner}');
  });
});

describe('review 41 item 3: one guard for every way out', () => {
  it('shows Unsaved changes whenever anything is unsaved, while editing and while viewing', () => {
    expect(hasUnsavedWork({ dirty: true, jsonDirty: false })).toBe(true);
    expect(hasUnsavedWork({ dirty: false, jsonDirty: true })).toBe(true);
    expect(hasUnsavedWork({ dirty: false, jsonDirty: false, pendingInspectorErrors: true })).toBe(true);
    expect(hasUnsavedWork({ dirty: false, jsonDirty: false })).toBe(false);
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain("{unsaved ? 'Not saved' : 'Saved'}");
    expect(workspace).toContain('{!editable && canEditFlow && flowMeta && (');
  });

  it('opens the three-choice guard on a run, held or failed link after Done and does not navigate', () => {
    const { guard, navigate, states } = leaveHarness({ unsaved: true });
    const onClick = createLeaveLinkHandler({ guard, isUnsaved: () => true, location: PAGE, navigate });
    for (const href of [runListHref('demo-orders'), runListHref('demo-orders', 'waiting_approval'), runListHref('demo-orders', 'failed')]) {
      const event = anchorEvent(href);
      expect(onClick(event)).toBe(true);
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(event.stopImmediatePropagation).toHaveBeenCalledTimes(1);
      expect(guard.state().open).toBe(true);
      void guard.choose('stay');
    }
    expect(navigate).not.toHaveBeenCalled();
    expect(states.at(-1)).toEqual({ open: false, saving: false, error: '' });
    const html = renderToStaticMarkup(<LeaveDialog state={{ open: true, saving: false, error: '' }} onChoose={() => {}} />);
    const labels = [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(match => match[1]);
    expect(labels).toEqual(['Stay', 'Leave without saving', 'Save draft and leave']);
    expect(LEAVE_CHOICES.map(choice => choice.label)).toEqual(labels);
    expect(html).toContain('role="alertdialog"');
  });

  it('leaves only after a choice: Stay keeps the page, Leave goes, Save goes after a saved draft', async () => {
    const stay = leaveHarness({ unsaved: true });
    stay.guard.request(() => stay.navigate('/runs'));
    await stay.guard.choose('stay');
    expect(stay.navigate).not.toHaveBeenCalled();

    const leave = leaveHarness({ unsaved: true });
    leave.guard.request(() => leave.navigate('/runs'));
    await leave.guard.choose('leave');
    expect(leave.navigate).toHaveBeenCalledWith('/runs');
    expect(leave.save).not.toHaveBeenCalled();

    const save = leaveHarness({ unsaved: true, saveResult: true });
    save.guard.request(() => save.navigate('/runs'));
    await save.guard.choose('save');
    expect(save.save).toHaveBeenCalledTimes(1);
    expect(save.navigate).toHaveBeenCalledWith('/runs');
  });

  it('stays open with the reason when the draft cannot be saved, for example unapplied JSON', async () => {
    const failed = leaveHarness({ unsaved: true, saveResult: false });
    failed.guard.request(() => failed.navigate('/runs'));
    await failed.guard.choose('save');
    expect(failed.navigate).not.toHaveBeenCalled();
    expect(failed.guard.state()).toEqual({ open: true, saving: false, error: 'Fix unresolved JSON input errors before saving.' });
  });

  it('goes straight through when nothing is unsaved', () => {
    const clean = leaveHarness({ unsaved: false });
    expect(clean.guard.request(() => clean.navigate('/runs'))).toBe(true);
    expect(clean.navigate).toHaveBeenCalledTimes(1);
    expect(clean.guard.state().open).toBe(false);
  });

  it('guards the back arrow, other flows and routes, and leaves modified clicks and same-page links alone', () => {
    const { guard, navigate } = leaveHarness({ unsaved: true });
    const onClick = createLeaveLinkHandler({ guard, isUnsaved: () => true, location: PAGE, navigate });
    expect(onClick(anchorEvent('/'))).toBe(true);
    expect(onClick(anchorEvent('/flows/another-flow'))).toBe(true);
    expect(onClick(anchorEvent('/flows/demo-orders?mode=view', { metaKey: true }))).toBe(false);
    expect(onClick(anchorEvent('/flows/demo-orders?mode=view'))).toBe(false);
    expect(onClick(anchorEvent('#panel'))).toBe(false);
    expect(onClick(anchorEvent('/runs', { target: '_blank' }))).toBe(false);
    expect(onClick(anchorEvent('mailto:team@example.test'))).toBe(false);
    expect(resolveLeaveHref({ href: '/runs?flow=a', origin: PAGE.origin, currentUrl: PAGE.href, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, target: null, download: false })).toBe('https://flows.example.test/runs?flow=a');
    const clean = createLeaveLinkHandler({ guard, isUnsaved: () => false, location: PAGE, navigate });
    expect(clean(anchorEvent('/runs'))).toBe(false);
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain("window.addEventListener('beforeunload', onBeforeUnload);");
    expect(workspace).toContain("document.addEventListener('click', onClick, true);");
    expect(workspace).toContain('leaveGuard.request(open);');
    expect(workspace).not.toContain('window.confirm');
  });
});

describe('review 41 item 4: Check never says No problems while Publish refuses', () => {
  it('lists unfinished step input under Must fix', () => {
    const flow = demoFlow({ nodes: [{ id: 'script', type: 'code', title: 'Format order', input: { total: 1 } }, { id: 'done', type: 'noop', title: 'Done' }] });
    const drafts = { script: { raw: '{', syncedFrom: formatCodeInputLiteral({ total: 1 }), error: 'Input must be valid JSON' } };
    const pending = derivePendingCodeInputErrors(flow.nodes, drafts);
    expect(pending).toEqual({ script: 'Input must be valid JSON' });
    const clean = buildCheckReport({ flow, validation: summary([]) });
    expect(checkButtonView(clean).label).toBe('No problems');
    const report = buildCheckReport({ flow, validation: summary([]), pendingInspectorErrors: pending });
    expect(report.state).toBe('ready');
    expect(report.mustFix.map(finding => [finding.code, finding.nodeId, finding.message])).toEqual([['UNSAVED_INPUT', 'script', 'Input must be valid JSON']]);
    expect(checkButtonView(report)).toEqual({ label: '1 problem', tone: 'error' });
    expect(publishBlocked(report)).toBe(true);
    expect(report.firstProblem?.id).toBe('pending:script');
    const html = renderToStaticMarkup(<CheckPanel report={report} stepName={id => stepDisplayName(flow, id)} onShowStep={() => {}} onClose={() => {}} />);
    expect(html).not.toContain('No problems');
    expect(html).toContain('Input must be valid JSON');
    expect(html).toContain('Format order');
  });

  it('feeds the workspace report from the same pending errors Publish checks', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toMatch(/buildCheckReport\(\{\s*flow,\s*validation: validationResult\.summary,\s*validationFailed: validationResult\.failed,\s*pendingInspectorErrors,/);
  });
});

describe('review 41 item 5: the right panel belongs to Canvas', () => {
  const base = { assistantInFrameOpen: false, inlineAssistantOpen: false, checkOpen: false, hasNote: false, hasStep: true, settingsOpen: false };

  it('hides the step, Check, note and settings panels on JSON and GitOps and brings them back on Canvas', () => {
    expect(resolveRightPanel({ ...base, tab: 'editor' })).toBe('step');
    expect(resolveRightPanel({ ...base, tab: 'json' })).toBe('none');
    expect(resolveRightPanel({ ...base, tab: 'gitops' })).toBe('none');
    expect(resolveRightPanel({ ...base, tab: 'json', checkOpen: true, settingsOpen: true, hasNote: true })).toBe('none');
    expect(resolveRightPanel({ ...base, tab: 'gitops', checkOpen: true })).toBe('none');
    expect(resolveRightPanel({ ...base, tab: 'editor', checkOpen: true })).toBe('check');
  });

  it('shows only the run inspector of Runs, never the step panel', () => {
    expect(resolveRightPanel({ ...base, tab: 'runs' })).toBe('runs');
    expect(resolveRightPanel({ ...base, tab: 'runs', checkOpen: true, hasNote: true })).toBe('runs');
  });

  it('hides the panel while the assistant drawer is open and returns it after', () => {
    expect(resolveRightPanel({ ...base, tab: 'editor', assistantInFrameOpen: true })).toBe('none');
    expect(resolveRightPanel({ ...base, tab: 'editor', assistantInFrameOpen: false })).toBe('step');
    expect(resolveRightPanel({ ...base, tab: 'editor', inlineAssistantOpen: true })).toBe('assistant');
  });

  it('renders no panel markup on JSON even with a step in the address', () => {
    const json = renderWorkspace(demoFlow(), { mode: 'edit', tab: 'json', node: 'big_order' });
    expect(json).not.toContain('aria-label="Node inspector"');
    const canvas = renderWorkspace(demoFlow(), { mode: 'edit', node: 'big_order' });
    expect(canvas).toContain('aria-label="Node inspector"');
  });
});

describe('review 41 item 7: Escape in the Test data menu closes only the menu', () => {
  function target(matches: string[]) {
    return { closest: (selector: string) => (matches.some(token => selector.includes(token)) ? {} : null) };
  }

  it('lets menus, lists and open popups own the key, but not a plain panel', () => {
    expect(isEscapeOwnedByPopup(target(['[role="menu"]']))).toBe(true);
    expect(isEscapeOwnedByPopup(target(['[role="listbox"]']))).toBe(true);
    expect(isEscapeOwnedByPopup(target(['[aria-expanded="true"]']))).toBe(true);
    expect(isEscapeOwnedByPopup(target([]))).toBe(false);
    const canvas = read('../../components/FlowCanvas.tsx');
    expect(canvas).toContain('if (!target || isEscapeOwnedByPopup(target)) return;');
  });

  it('closes the menu and returns focus to the Test data button, and the panel handler ignores that Escape', () => {
    const close = vi.fn();
    const restoreFocus = vi.fn();
    const items = [{ focus: vi.fn() }, { focus: vi.fn() }];
    const event = { key: 'Escape', stopPropagation: vi.fn(), preventDefault: vi.fn(), defaultPrevented: false } as unknown as Parameters<typeof handleMenuKeyDown>[0];
    vi.stubGlobal('document', { activeElement: items[1] });
    try {
      handleMenuKeyDown(event, { open: true, root: { querySelectorAll: () => items } as unknown as ParentNode, close, restoreFocus });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(close).toHaveBeenCalledTimes(1);
    expect(restoreFocus).toHaveBeenCalledTimes(1);
    expect(event.stopPropagation).toHaveBeenCalled();
    expect(event.preventDefault).toHaveBeenCalled();
    const onClose = vi.fn();
    const menuItem = { closest: (selector: string) => (selector.includes('role="menu"') ? {} : null) };
    const panelEvent = { key: 'Escape', defaultPrevented: false, target: menuItem, currentTarget: { contains: () => true }, stopPropagation: vi.fn() } as unknown as Parameters<typeof handlePanelEscape>[0];
    handlePanelEscape(panelEvent, onClose);
    expect(onClose).not.toHaveBeenCalled();
    const plain = { key: 'Escape', defaultPrevented: false, target: { closest: () => null }, currentTarget: { contains: () => true }, stopPropagation: vi.fn() } as unknown as Parameters<typeof handlePanelEscape>[0];
    handlePanelEscape(plain, onClose);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('review 41 item 8: focus goes into a panel and back', () => {
  function fakeRoot(title: ReturnType<typeof fakeElement> | null) {
    return { querySelector: (selector: string) => (selector === '[data-panel-title]' ? title : null) };
  }

  it('moves focus to the panel title when a step, Flow settings, Check or a note opens', () => {
    const title = fakeElement();
    expect(focusPanelTitle(fakeRoot(title))).toBe(true);
    expect(title.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(focusPanelTitle(fakeRoot(null))).toBe(false);
    const step = renderWorkspace(demoFlow(), { mode: 'edit', node: 'big_order' });
    expect(step).toContain('<h2 tabindex="-1" data-panel-title="true">Total is over 500</h2>');
    const check = renderToStaticMarkup(<CheckPanel report={buildCheckReport({ flow: demoFlow(), validation: summary([]) })} stepName={() => undefined} onShowStep={() => {}} onClose={() => {}} />);
    expect(check).toContain('<h2 tabindex="-1" data-panel-title="true">Check</h2>');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace.match(/data-panel-title/g)).toHaveLength(2);
    for (const opener of ['function openCheck(', 'function openFlowSettings(', 'function handleAddStickyNote(', 'function handleCanvasSelect(']) {
      const body = workspace.slice(workspace.indexOf(opener), workspace.indexOf('\n  }\n', workspace.indexOf(opener)));
      expect(body, opener).toContain('requestPanelFocus()');
    }
  });

  it('puts focus back on the step, button or menu the panel came from when it closes', () => {
    const step = fakeElement();
    const body = fakeElement();
    const focus = createPanelFocus({ active: () => step, body: () => body });
    focus.remember();
    focus.remember(fakeElement());
    const fallback = vi.fn(() => fakeElement());
    expect(focus.restore(fallback)).toBe(true);
    expect(step.focus).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('falls back when the origin is gone and never lands on the page body', () => {
    const body = fakeElement();
    const gone = fakeElement(false);
    const focus = createPanelFocus({ active: () => body, body: () => body });
    focus.remember();
    expect(focus.hasOrigin()).toBe(false);
    focus.remember(gone);
    const fallbackTarget = fakeElement();
    expect(focus.restore(() => fallbackTarget)).toBe(true);
    expect(fallbackTarget.focus).toHaveBeenCalledTimes(1);
    expect(focus.restore(() => null)).toBe(false);
    expect(focusLost(body, body)).toBe(true);
    expect(focusLost(gone, body)).toBe(true);
    expect(focusLost(fakeElement(), body)).toBe(false);
  });

  it('opens Flow settings from the More menu and returns to the More button on Escape', () => {
    const more = fakeElement();
    const body = fakeElement();
    const focus = createPanelFocus({ active: () => body, body: () => body });
    focus.remember(more);
    const settingsTitle = fakeElement();
    expect(focusPanelTitle(fakeRoot(settingsTitle))).toBe(true);
    const onClose = vi.fn(() => focus.restore(() => null));
    const escape = { key: 'Escape', defaultPrevented: false, target: { closest: () => null }, currentTarget: { contains: () => true }, stopPropagation: vi.fn() } as unknown as Parameters<typeof handlePanelEscape>[0];
    handlePanelEscape(escape, onClose);
    expect(more.focus).toHaveBeenCalledTimes(1);
  });

  it('keeps Save draft focused by keyboard', () => {
    const save = fakeElement();
    const other = fakeElement();
    const buttons = [{ ...other, textContent: 'Test' }, { ...save, textContent: 'Save draft' }];
    expect(focusButtonByLabel({ querySelectorAll: () => buttons }, ['Saving…', 'Save draft'])).toBe(true);
    expect(other.focus).not.toHaveBeenCalled();
    expect(save.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(focusButtonByLabel({ querySelectorAll: () => [] }, ['Save draft'])).toBe(false);
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain("focusButtonByLabel(document, ['Save draft', 'Saving…'])");
  });
});

describe('review 41 should-fix 6: advice that fits the error', () => {
  const scheduled = demoFlow({ trigger: { id: 'start', type: 'schedule', cron: 'bad' }, tenant: { connectProfileSlug: '' } });

  it('says to fix the schedule on the start step and to pick a Connect profile in Flow settings', () => {
    const report = buildCheckReport({ flow: scheduled, validation: validateStudioFlow(scheduled) });
    const cron = report.mustFix.find(finding => finding.message.includes('at least 5'))!;
    expect(cron.suggestion).toBe('Fix the schedule expression on the start step. It needs five parts, such as 0 9 * * 1.');
    expect(cron.nodeId).toBe('start');
    const profile = report.mustFix.find(finding => finding.suggestion.includes('Connect profile'))!;
    expect(profile.suggestion).toBe("Pick a Connect profile in this automation's settings.");
    expect(profile.action).toBe('flow-settings');
    expect(report.mustFix.every(finding => !finding.suggestion.includes('connect each exit'))).toBe(true);
    const html = renderToStaticMarkup(<CheckPanel report={report} stepName={() => 'Start'} onShowStep={() => {}} onOpenSettings={() => {}} onClose={() => {}} />);
    expect(html).toContain('Open this automation&#x27;s settings');
  });

  it('gives each graph error its own words', () => {
    const advice = (rule: string, path: string, message: string) => adviceForFinding({ rule, path, message });
    expect(advice('R01_GRAPH_IDS_AND_PORTS', '$.edges.0', 'Edge endpoint does not exist')).toBe('Connect the line to a step that exists, or remove the line.');
    expect(advice('R01_GRAPH_IDS_AND_PORTS', '$.edges.0.port', 'Invalid source port')).toBe('Reconnect the line to one of the exits this step has.');
    expect(advice('R02_ACYCLIC_AND_REACHABLE', '$.nodes', 'Node orphan is unreachable')).toBe('Connect this step to the automation, or remove it.');
    expect(advice('R02_ACYCLIC_AND_REACHABLE', '$.edges', 'Graph contains a cycle')).toBe('Remove a line so the automation never goes back to an earlier step.');
  });

  it('gives ACCOUNT_REQUIRED, ACCOUNT_STATUS_WARNING, and ACCOUNT_LIST_UNAVAILABLE their own advice', () => {
    const advice = (rule: string, path: string, message: string) => adviceForFinding({ rule, path, message });
    expect(advice('ACCOUNT_REQUIRED', '$.nodes.0', 'Step needs a connected account')).toBe('Connect the account or choose another one.');
    expect(advice('ACCOUNT_STATUS_WARNING', '$.nodes.0', 'Account status is unknown')).toBe('Check the account in Connected accounts, or publish if it is set on the server.');
    expect(advice('ACCOUNT_STATUS_WARNING', '$.nodes.0', 'The key typed into this step is not brought in. Set the sign-in in the step.')).toBe('Open the step and set the sign-in, or keep it without that key.');
    expect(advice('ACCOUNT_LIST_UNAVAILABLE', '$.tenant', 'Connected accounts could not be loaded')).toBe('Refresh the page or check your connection to check accounts.');
  });

  it('names a step inside a loop and keeps a working Show step on its loop', () => {
    const flow = demoFlow({
      nodes: [
        { id: 'each', type: 'for_each', title: 'Each order', body: { nodes: [{ id: 'inner', type: 'branch', title: 'Inner check' }] } },
        { id: 'done', type: 'noop', title: 'Done' },
      ],
      edges: [{ from: 'start', port: 'out', to: 'each' }],
    });
    const validation = validateStudioFlow(flow);
    const report = buildCheckReport({ flow, validation });
    const nested = report.mustFix.find(finding => finding.innerNodeId === 'inner')!;
    expect(nested.nodeId).toBe('each');
    const shown: string[] = [];
    const html = renderToStaticMarkup(<CheckPanel report={report} stepName={id => stepDisplayName(flow, id)} onShowStep={id => shown.push(id)} onClose={() => {}} />);
    expect(html).toContain('>Inner check in Each order<');
    expect(html).toContain('>Show step</button>');
    expect(resolveFindingNodes(flow, '$.nodes.0.body.nodes.0.condition')).toEqual({ ownerId: 'each', innerId: 'inner' });
    expect(resolveFindingNodes(flow, '$.nodes.1')).toEqual({ ownerId: 'done', innerId: 'done' });
    expect(resolveFindingNodes(flow, '$.trigger.cron')).toEqual({});
  });
});

describe('review 41 should-fix 9 and 10: the bar and the outside warning', () => {
  const css = read('../../studio.css');

  it('gives way to Unsaved changes and the run counts: the title shrinks first, then the version', () => {
    expect(css).toMatch(/\.studio-editor-bar-start > \* \{\s*flex: none;/);
    expect(css).toMatch(/\.studio-editor-bar-start > \.studio-editor-title \{\s*flex: 0 100 auto;\s*min-width: 3ch;/);
    expect(css).toMatch(/\.studio-editor-bar-start > \.studio-version-label \{\s*flex: 0 1 auto;\s*min-width: 0;/);
  });

  it('centers the views between two equal sides', () => {
    expect(css).toMatch(/\.studio-editor-bar \{[^}]*grid-template-columns: minmax\(0, 1fr\) auto minmax\(max-content, 1fr\);/);
  });

  it('lines the panel header up with its content', () => {
    expect(css).toContain('.studio-workbench > .studio-inspector .studio-inspector-head > .studio-panel-header,');
  });

  it('warns in red when a test did something outside, or may have', () => {
    expect(externalEffectOf({ executedExternalWrites: 0 })).toBeNull();
    expect(externalEffectOf({ executedExternalWrites: 2 })).toBe('performed');
    expect(externalEffectOf({})).toBe('unknown');
    expect(externalEffectMessage('performed', 2)).toContain('2 actions ran for real');
    const render = (run: StudioRun) =>
      renderToStaticMarkup(
        <TestResultsPanel run={run} stale={false} busy={false} selectedNodeId="" selectedIndex={null} stepName={id => id} onSelectStep={() => {}} testData={{ kind: 'sample' }} recentEvents={[]} onChooseTestData={() => {}} onOpenCustomData={() => {}} editable />,
      );
    const safe = render({ ...loopRun(), executedExternalWrites: 0 });
    expect(safe).not.toContain('studio-test-warning');
    const risky = render({ ...loopRun(), executedExternalWrites: 1 });
    expect(risky).toContain('class="studio-test-warning" role="alert"');
    expect(risky.indexOf('studio-test-warning')).toBeLessThan(risky.indexOf('studio-test-steps'));
    const unknown = render({ ...loopRun(), executedExternalWrites: undefined });
    expect(unknown).toContain('may have done something outside Archway');
    expect(css).toMatch(/\.studio-test-warning \{[^}]*border-inline-start: 3px solid var\(--ds-danger\);[^}]*color: var\(--ds-danger\);/);
  });
});

describe('review 41 small items', () => {
  it('replaces the address in one pass so a stale tab never stays', () => {
    const afterTab = applyQueryChange('tab=json&mode=edit&node=a', { tab: 'editor' });
    const afterNode = applyQueryChange(afterTab.toString(), { node: undefined });
    expect(afterNode.toString()).toBe('tab=editor&mode=edit');
    const stale = applyQueryChange('tab=json&mode=edit&node=a', { node: undefined });
    expect(stale.get('tab')).toBe('json');
    const standalone = read('../../app/_components/StandaloneWorkspace.tsx');
    expect(standalone).toContain('const next = applyQueryChange(searchRef.current, query);');
    expect(standalone).toContain('searchRef.current = next.toString();');
  });

  it('brings an off-screen result into view and keeps duration, Pinned data and Not reached', () => {
    const flow = loopFlow();
    const steps = [{ nodeId: 'start', status: 'succeeded' as const, usedPinData: true, durationMs: 1500 }, { nodeId: 'each', status: 'succeeded' as const, durationMs: 40 }];
    expect(stepsNotReached(['each', 'done'], steps.slice(0, 1), id => selectableStepId(flow, id))).toEqual(['each', 'done']);
    expect(stepsNotReached(['each', 'done'], steps, id => selectableStepId(flow, id))).toEqual(['done']);
    expect(stepDurationLabel(40)).toBe('40 ms');
    expect(stepDurationLabel(1500)).toBe('1.5 s');
    expect(stepDurationLabel(undefined)).toBeNull();
    const html = renderToStaticMarkup(
      <TestResultsPanel run={{ ...loopRun(1), steps }} stale={false} busy={false} selectedNodeId="start" selectedIndex={0} stepName={id => id} onSelectStep={() => {}} notReached={['done']} testData={{ kind: 'sample' }} recentEvents={[]} onChooseTestData={() => {}} onOpenCustomData={() => {}} editable />,
    );
    expect(html).toContain('Pinned data');
    expect(html).toContain('1.5 s');
    expect(html).toContain('Not reached');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('setFocusNodeRequest(previous => ({ id: selection.focusNodeId, seq: (previous?.seq ?? 0) + 1 }));');
  });

  it('runs the Test in the run panel with the chosen test data', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('onRunDrySimulation={() => dryRunHandlerRef.current()}');
    expect(workspace).toContain("void handleDryRun(testData.kind === 'recent' ? { triggerPayload: testData.payload } : undefined)");
    const chosen: TestDataChoice = { kind: 'recent', id: '1', label: 'your data', payload: { total: 9 } };
    expect(testDataLabel(chosen)).toBe('Test data: your data');
  });

  it('marks Versions active and keeps Flow settings in More without duplicating the button on Start', () => {
    const gitops = renderWorkspace(demoFlow(), { tab: 'gitops' });
    expect(gitops).toMatch(/aria-selected="true"[^>]*>Versions<\/button>/);
    const start = renderWorkspace(demoFlow(), { mode: 'edit', node: 'start' });
    expect(start).not.toContain('Open this automation&#x27;s settings');
    const step = renderWorkspace(demoFlow(), { mode: 'edit', node: 'big_order' });
    expect(step).not.toContain('Open this automation&#x27;s settings');
  });
});

describe('review 41 item 0: the assistant drawer', () => {
  it('wraps the drawer content in studio-frame-body and fills the drawer without its own title or close', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('<div className="studio-frame-body">');
    expect(workspace).toMatch(/<CopilotPanel\s+inFrame/);
    const copilot = read('../../components/CopilotPanel.tsx');
    expect(copilot).toContain('{!inFrame && (');
    const css = read('../../studio.css');
    expect(css).toMatch(/\.studio-inspector\[data-in-frame\] \{[^}]*width: 100%;[^}]*max-width: none;[^}]*border: 0;[^}]*border-radius: 0;[^}]*box-shadow: none;/);
  });
});

describe('schema pattern advice in check findings', () => {
  it('gives pattern-specific advice instead of generic AI turns advice on R08 and form findings', () => {
    for (const rule of ['R08_AGENT_LOOP_BOUNDS', 'R08_AGENT_BOUNDS', 'INVALID_FORM_TRIGGER', 'INVALID_MCP_TOOL_TRIGGER', 'INVALID_LLM_CONFIG']) {
      expect(
        adviceForFinding({
          rule,
          path: '$.nodes.0.outputSchema',
          message: 'The pattern for `code` must start with ^, such as ^\\d+$.',
        }),
      ).toBe('Open the step and start the field pattern with ^, or remove the pattern.');
      expect(
        adviceForFinding({
          rule,
          path: '$.nodes.0.outputSchema',
          message: 'The pattern for `code` has too many variable repeats. Simplify or bound the repetition.',
        }),
      ).toBe('Open the step and simplify the field pattern, or remove it.');
    }
    expect(
      adviceForFinding({
        rule: 'R08_AGENT_BOUNDS',
        path: '$.nodes.0.outputSchema',
        message: 'Agent outputSchema uses a JSON Schema keyword that Flows does not support.',
      }),
    ).toBe('Open the step and simplify the output schema to supported JSON Schema fields.');
  });
});

vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/' }));

it('blocks publishing for each invalid deadline and missing approval field', () => {
  const flow = demoFlow();
  flow.nodes = [
    { id: 'hold', type: 'hold_until', eventName: 'paid', timeoutSec: 999999 },
    { id: 'ask', type: 'approval', expiresInSec: 604801 },
    { id: 'ok', type: 'approval', expiresInSec: 604800, ledgerAction: 'review', target: { $expr: 'trigger.order' } },
  ];
  const report = buildCheckReport({ flow, validation: summary([]) });
  expect(report.mustFix.map(item => item.nodeId).sort()).toEqual(['ask', 'ask', 'ask', 'hold']);
  expect(publishBlocked(report)).toBe(true);
});

it.each([
  { type: 'approval' },
  { type: 'hold_until', timeoutSec: 999999 },
  { type: 'for_each', body: [{ id: 'child', type: 'approval' }] },
])('keeps invalid $type settings visible without blocking a skipped step', fields => {
  const flow = demoFlow();
  flow.edges = [{ from: flow.trigger.id, port: 'out', to: 'step' }];
  for (const runMode of ['draft', 'live', 'manual']) {
    flow.nodes = [{ id: 'step', ...fields, runMode, disabled: true }];
    const report = buildCheckReport({ flow, validation: summary([]) });
    expect(publishBlocked(report)).toBe(runMode !== 'draft');
    if (runMode === 'draft') expect(report.worthALook.some(item =>
      item.message.includes('This step is skipped. It will fail when you turn it on.'))).toBe(true);
  }
});

it('keeps a blocked path advisory unless another route can run it', () => {
  const flow = demoFlow();
  flow.nodes = [{ id: 'ask', type: 'approval', runMode: 'draft' }, { id: 'hold', type: 'hold_until', timeoutSec: 999999 }];
  flow.edges = [{ from: flow.trigger.id, port: 'out', to: 'ask' }, { from: 'ask', port: 'approved', to: 'hold' }];
  const check = () => buildCheckReport({ flow, validation: summary([]) });
  expect(check().worthALook.some(item => item.nodeId === 'hold' && item.message.includes('999999'))).toBe(true);
  expect(publishBlocked(check())).toBe(false);
  flow.edges.push({ from: flow.trigger.id, port: 'out', to: 'hold' });
  expect(publishBlocked(check())).toBe(true);
});

it.each([-1, 0, 10_000_000_000, 10_000_000_001])('checks Ledger bounds for %s minor units', amountCents => {
  const flow = demoFlow();
  flow.edges = [{ from: flow.trigger.id, port: 'out', to: 'ask' }];
  const invalid = amountCents < 0 || amountCents > 10_000_000_000;
  for (const runMode of ['live', 'draft']) {
    flow.nodes = [{ id: 'ask', type: 'approval', ledgerAction: 'review', target: 'order', amountCents, runMode }];
    const report = buildCheckReport({ flow, validation: summary([]) });
    expect(publishBlocked(report)).toBe(invalid && runMode === 'live');
    expect(report.worthALook.some(item => item.code === 'INVALID_AMOUNT')).toBe(invalid && runMode === 'draft');
  }
});
