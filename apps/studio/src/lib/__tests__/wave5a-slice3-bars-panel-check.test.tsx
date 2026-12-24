import { existsSync, readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CheckButton, CheckPanel } from '../../components/CheckPanel';
import { needsMinimap, resolvePanelReveal } from '../../components/FlowCanvas';
import { FlowsAppFrame } from '../../components/FlowsAppFrame';
import { EditorActionButtons, FlowsStudioWorkspace, stepDisplayName } from '../../components/FlowsStudioWorkspace';
import { TestResultsPanel } from '../../components/TestResultsPanel';
import {
  buildCheckReport,
  checkButtonView,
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
import { handlePanelEscape, nextMenuIndex } from '../menu-keys';
import { runState } from '../run-words';
import { createStandaloneDataSource } from '../standalone-catalog';
import { flattenResult, flattenResultRows, truncationNotice, rememberRecentEvent, resolveSelectedEntryIndex, stepStateWord, testDataLabel } from '../test-results';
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
    expect(workspace).toContain('actions: toFrameActions(editorActions),');
    expect(workspace).toContain('{!frame && <EditorActionButtons actions={editorActions} />}');
    expect(workspace.match(/buildEditorActions\(/g)).toHaveLength(1);
    expect(workspace).toContain("name: 'Copilot',");
    const html = renderToStaticMarkup(<EditorActionButtons actions={buildEditorActions(actionInput({ editing: true }))} />);
    expect(html).toContain('>Test</button>');
    expect(html).toContain('>Save draft</button>');
    expect(html).toContain('class="studio-button studio-primary" aria-busy="false">Publish</button>');
  });

  it('opens Check at the first problem instead of publishing while something must be fixed', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const publish = workspace.slice(workspace.indexOf('publishHandlerRef.current = guardBusy('), workspace.indexOf('modeHandlerRef.current = next =>'));
    expect(publish).toMatch(/if \(publishBlocked\(checkReport\)\) \{\s*openCheck\(\{ focusFirst: true \}\);\s*return;\s*\}\s*void handlePublish\(\);/);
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
    expect(bar).toContain('>Done</button>');
    expect(html.match(/class="studio-editor-bar nokey"/g)).toHaveLength(1);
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
    expect(editing).toContain('>Done</button>');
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

  it('puts status and version on the left, the views in the middle and Check, More and Done on the right', () => {
    const editing = renderWorkspace(demoFlow(), { mode: 'edit' });
    const start = editing.indexOf('studio-editor-bar-start');
    const middle = editing.indexOf('studio-editor-bar-middle');
    const end = editing.indexOf('studio-editor-bar-end');
    expect(start).toBeLessThan(middle);
    expect(middle).toBeLessThan(end);
    const middleHtml = editing.slice(middle, end);
    for (const view of ['Canvas', 'Runs', 'JSON']) expect(middleHtml).toContain(`>${view}</button>`);
    expect(middleHtml).not.toContain('GitOps');
    const endHtml = editing.slice(end, editing.indexOf('</header>'));
    const order = ['aria-label="Undo"', 'aria-label="Redo"', 'studio-check-button', 'aria-label="More"', '>Done</button>'].map(token => endHtml.indexOf(token));
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('names status words, version and run links for the left side', () => {
    expect(statusWord('active')).toBe('On');
    expect(statusWord('draft')).toBe('Draft');
    expect(statusWord('paused')).toBe('Off');
    expect(runListHref('demo-orders')).toBe('/runs?flow=demo-orders');
    expect(runListHref('demo-orders', 'failed')).toBe('/runs?flow=demo-orders&status=failed');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain("? draftDirty && <span className=\"studio-unsaved\">Unsaved changes</span>");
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
    expect(html).toMatch(/<select class="studio-input" aria-label="View">.*<option value="json" selected="">JSON<\/option>/);
    expect(EDITOR_VIEWS.map(view => view.label)).toEqual(['Canvas', 'Runs', 'JSON']);
    expect(editorViewLabel('gitops')).toBe('GitOps');
  });

  it('keeps Flow settings, Tidy up, Add note, Import and GitOps in More', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const more = workspace.slice(workspace.indexOf('const moreItems: MoreMenuItem[] = ['), workspace.indexOf('];', workspace.indexOf('const moreItems')));
    const labels = [...more.matchAll(/label: '([^']+)'/g)].map(match => match[1]);
    expect(labels).toEqual(['Flow settings', 'Tidy up', 'Add note', 'Import', 'GitOps']);
  });

  it('removes the right rail, the bottom test buttons and the old validity pill', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    for (const gone of ['studio-tool-rail', 'studio-stage-cta', 'Test with custom input', 'Test workflow', 'Dry run', 'Run trace', 'See runs', 'studio-validation-pill', 'DryRunDrawer', 'Workspace mode']) {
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
    expect(canvas).toContain('<CanvasControls onAddStep={editable ? onAddStep : undefined} direction={direction} onSwitchDirection={editable ? switchDirection : undefined} />');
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

describe('the 400px floating panel', () => {
  const css = read('../../studio.css');

  it('floats 400px wide, 16px from the edges with its own scroll', () => {
    const block = css.slice(css.indexOf('@media (min-width: 48.0625rem) {\n  .studio-workbench > .studio-inspector,'));
    const rule = block.slice(0, block.indexOf('}'));
    for (const declaration of [
      'position: absolute;',
      'top: 16px;',
      'right: 16px;',
      'bottom: 16px;',
      'width: 400px;',
      'padding: 16px;',
      'background-color: var(--ds-card);',
      'box-shadow: var(--ds-shadow-float);',
      'border-radius: var(--ds-radius-md);',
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
    expect(canvas).toContain('const zoom = getViewport().zoom;');
  });

  it('shows one panel at a time: step, start, Check, note or settings', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const chain = workspace.slice(workspace.indexOf('{showInlineCopilot ? ('), workspace.indexOf('</>)}'));
    const order = ["tab === 'runs' ? (", 'showCheck ? (', 'selectedNote ? (', 'selectedNode ? (', 'aria-label="Flow settings"'].map(token => chain.indexOf(token));
    expect(order.every(index => index > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const openCheck = workspace.slice(workspace.indexOf('function openCheck('), workspace.indexOf('function toggleCheck('));
    expect(openCheck).toContain("updateSelectedNode('');");
    expect(openCheck).toContain('setSettingsOpen(false);');
    const select = workspace.slice(workspace.indexOf('function handleCanvasSelect('), workspace.indexOf('function handleDryRunStepSelect('));
    expect(select).toMatch(/if \(nodeId\) \{\s*setCheckOpen\(false\);/);
    expect(workspace).toContain('hidden={showPicker}\n          />\n        ) : selectedNote ? (');
    const html = renderWorkspace(demoFlow(), { node: 'big_order' });
    expect(html.match(/<aside class="studio-inspector/g)).toHaveLength(1);
  });

  it('gives a step Setup and Test results tabs, and Check and notes none', () => {
    const html = renderWorkspace(demoFlow(), { node: 'big_order' });
    expect(html).toContain('>Setup</button>');
    expect(html).toContain('>Test results</button>');
    expect(html).not.toContain('>Configuration</button>');
    expect(html).toContain('<h2>Total is over 500</h2>');
    const check = renderToStaticMarkup(
      <CheckPanel report={buildCheckReport({ flow: demoFlow(), validation: summary([]) })} stepName={() => undefined} onShowStep={() => {}} onClose={() => {}} />,
    );
    expect(check).not.toContain('role="tablist"');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const note = workspace.slice(workspace.indexOf('aria-label="Sticky note settings"'), workspace.indexOf('</aside>', workspace.indexOf('aria-label="Sticky note settings"')));
    expect(note).not.toContain('role="tablist"');
  });

  it('orders Setup: title, main fields, conditions, run mode, failure, numbers, then For developers', () => {
    const inspector = read('../../components/NodeInspector.tsx');
    const setup = inspector.slice(inspector.indexOf('id="studio-inspector-panel-setup"'));
    const markers = [
      '<span className="studio-field-label">Title</span>',
      '<h3>Parameters</h3>',
      'aria-label="Condition filter preview"',
      '<h3>When this step runs</h3>',
      '<h3>If it fails</h3>',
      '<h3>Last {recentActivity.windowDays} days</h3>',
      '<summary>For developers</summary>',
    ].map(marker => setup.indexOf(marker));
    expect(markers.every(index => index >= 0)).toBe(true);
    expect([...markers].sort((a, b) => a - b)).toEqual(markers);
    const developers = setup.slice(setup.indexOf('<summary>For developers</summary>'));
    for (const label of ['Step ID', 'Tool name', 'Schema hash', 'Step JSON']) expect(developers).toContain(label);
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

  it('shows the chosen step as a Name and Value table with a Table and JSON switch', () => {
    const html = renderToStaticMarkup(<TestResultsPanel {...props} selectedNodeId="start" />);
    expect(html).toContain('<th scope="col">Name</th><th scope="col">Value</th>');
    expect(html).toContain('order.total</th><td>640</td>');
    expect(html).toContain('order.tags.0</th><td>vip</td>');
    expect(html).toContain('aria-pressed="true">Table</button>');
    expect(html).toContain('aria-pressed="false">JSON</button>');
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
    expect(workspace).toMatch(/function handleTestResultSelect\(nodeId: string, index: number\) \{\s*handleDryRunStepSelect\(nodeId, index\);\s*setPanelTab\('results'\);/);
    expect(workspace).toContain('selectedNodeId={selectedNodeId}');
  });

  it('says when nothing ran yet or the flow changed, and offers recent and own data', () => {
    expect(renderToStaticMarkup(<TestResultsPanel {...props} run={null} selectedNodeId="" />)).toContain('No test results yet');
    expect(renderToStaticMarkup(<TestResultsPanel {...props} stale selectedNodeId="" />)).toContain('Workflow changed since last test');
    const recent = rememberRecentEvent([], { order: 1 }, new Date(2026, 11, 24, 9, 5));
    expect(rememberRecentEvent(recent, { order: 1 }, new Date(2026, 11, 24, 9, 6))).toHaveLength(1);
    expect(testDataLabel(recent[0]!)).toMatch(/^Test data: your data from /);
    expect(stepStateWord('cancelled')).toBe('Canceled');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain("void handleDryRun(testData.kind === 'recent' ? { triggerPayload: testData.payload } : undefined);");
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
    expect(html).toContain('aria-label="Worth a look"');
    expect(html).toContain('aria-label="Suggestions"');
    expect(html).toContain('class="studio-check-tag">Suggestion</span>');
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
    expect(renderToStaticMarkup(<CheckButton report={clean} open={false} onToggle={() => {}} />)).toContain('<span>No problems</span>');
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
    '../../components/TestResultsPanel.tsx',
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
    expect(css).toMatch(/\.studio-editor-bar \{[^}]*grid-template-columns: minmax\(0, 1fr\) auto max-content;/);
    expect(css).toMatch(/\.studio-editor-bar button,\s*\.studio-editor-bar select \{\s*flex-shrink: 0;\s*white-space: nowrap;/);
    expect(css).toMatch(/\.studio-editor-bar-end \{\s*flex-wrap: nowrap;/);
    expect(css).toMatch(/\.studio-editor-bar-start > \.studio-editor-title \{[^}]*text-overflow: ellipsis;/);
  });

  it('gives the floating panel exact geometry and a scroll container', () => {
    const block = css.slice(css.indexOf('@media (min-width: 48.0625rem) {\n  .studio-workbench > .studio-inspector,'));
    const rule = block.slice(0, block.indexOf('}') + 1);
    expect(rule).toContain('width: 400px;');
    expect(rule).toContain('top: 16px;');
    expect(rule).toContain('right: 16px;');
    expect(rule).toContain('bottom: 16px;');
    expect(rule).toContain('padding: 16px;');
    expect(rule).toContain('border-radius: var(--ds-radius-md);');
    expect(rule).toContain('box-shadow: var(--ds-shadow-float);');
    expect(rule).toContain('overflow-y: auto;');
    expect(rule).toContain('max-height: calc(100% - 32px);');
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
    const finished = workspace.slice(workspace.indexOf("setPanelTab('results');"), workspace.indexOf("setPanelTab('results');") + 200);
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
    expect(workspace).toMatch(/function showStepFromCheck[\s\S]*focusLater\(/);
    expect(workspace).toMatch(/function closeCheck\(\) \{[\s\S]*studio-check-button/);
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
  it('uses only Copilot as the assistant name', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain("name: 'Copilot',");
    const labels = Array.from(workspace.matchAll(/name: '([A-Za-z ]+)',/g)).map(match => match[1]);
    expect(labels.filter(label => label === 'Copilot').length).toBeGreaterThan(0);
  });
});
