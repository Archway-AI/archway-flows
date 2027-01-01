# Flows design

This app follows the [Archway app design guide](https://github.com/Archway-AI/archway-ui/blob/main/DESIGN.md). Read that first. This file holds only what is true for Flows.

## Today, 27 December 2026

- Uses `@archwayai/ui` 0.15.0 and wraps the signed-in workspace in `AppFrame` (`apps/studio/src/components/FlowsAppFrame.tsx`).
- The title row holds editor checks, testing, draft and publish controls. The run inspector can use the full workspace for the trace and selected step. Outside tools open in a shared side panel.
- The run list uses regular result words and muted column labels. A failed run opens above the filtered list. Its stop reason and the effect of running again stay visible.
- The step panel keeps its actions at the foot. Required keys, validation failures and warnings stay visible. Advanced settings keep the full values available under For developers.
- Empty search shows recent automations from the current frame and actions the user can take. Search results use the shared frame and group matches by kind.
- Signs in through Archway Console's OAuth 2.1 PKCE flow (`/api/auth/sign-in`, `/api/auth/callback`, `/api/auth/sign-out`) when `ARCHWAY_CONSOLE_URL` is configured, keeping the access token sealed in an `HttpOnly` server cookie.
- “Sign in with Archway Console” returns to the requested page. A link for a different organization starts sign-in once. If the organization still differs, the app asks the person to choose it in Console.
- Each signed-in frame keeps its drafts, pins, versions, and test runs for the verified organization, person, and store. If another tab changes the account or organization, the page asks the operator to switch back or reload. Reloading discards unsaved changes.
- When the browser blocks tab storage, theme changes still apply in the open frame.
- Reads Console frame data from `GET /api/apps/v1/frame` on the server and derives the on-screen app name from Console's data (`Automations` when Console says nothing, and when running standalone with `console="none"`).
- Renders flow steps with distinct shapes by role (dark Start, hexagonal Check, round Wait or rule, Action Ledger Approval, purple Campaigns Message, neutral Action tile with `AppIcon` or service badge, and terminal Done/Exit markers).
- Renders Automations steps as 72 × 72 px icon steps with their words outside the icon (see "Icon steps" below).
- Hydrates live Connect `tools/list` descriptors and observed output schemas into the Studio inspector and data-pill picker, and provides structured HTTP auth (`$secretRef`), request body/query/headers editors, pagination, single-step testing, `$blobRef` attachment upload/download, `Cmd+K` quick-add, blank flow creation (including email triggers), syntax-highlighted `CodeNodeEditor` with isolated preview and WebAssembly/TransformSpec + timeout controls, visual inspectors for every core/data/llm/agent node type (including standalone `LLM call` steps with zero `allowedTools` and read-only `sideEffects: "none"`), form fields CRUD, webhook signing-secret and live endpoint URL minting, side-by-side two-run diff and past-run shadow comparison with collapsible `JsonTreeDiff` trees, 1-click step replay with explicit non-idempotent override confirmation, inline Approve/Decline controls for `waiting_approval` runs, manual Run now, Pause/Resume/Delete lifecycle controls, inline synthetic + recorded trigger testing (`fetchRecentEvents`), live extension picker `loadOptions`, and unified import (n8n v1/v2 and Shopify Flow with bundled + live Connect tool descriptors, OpenAPI 3.x Connect packs), plus inline version diffs.
- When connected to a self-hosted API without Console (`apiEnabled` true, `consoleConfigured` false), Settings displays `"Self-hosted workspace"` and omits empty Console/Action Ledger links. In offline standalone mode (`apiEnabled` false), the workspace skips `/api/flows/v1/connect/bindings` requests. In production single-tenant Docker quickstart (`ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY=1`), loopback requests (`127.0.0.1` / `localhost`) forward `/api/public/*` forms and chat directly while non-loopback production hosts remain fail-closed unless trusted proxy headers are configured.
- The AI Assistant preview plainly states whether a draft was generated with the configured LLM or offline built-in templates (`draft.mode`).
- The start page (`/`) lists only the organization's own automations: what starts each one in words, its state (`On`, `Paused`, `Draft`) and how the last run ended. A run that failed tints its row and links to that run on the Runs page. The raw error stays on the run. Without a server a last run is a test run, and the row says so.
- "Never run" means the server said the automation never ran. When the server says nothing about runs, the cell is empty.
- One action, `New automation`, opens a dialog: start empty, start from a template, or import from n8n or a file. A person who may only look sees no action and a note that says why.
- Templates have their own page (`/templates`), chosen by app and purpose. Each copy opens as a draft. An empty start page offers three of them.
- Apps and purposes are written by name (`apps/studio/src/lib/app-names.ts`), and amounts in template texts are written as money. Developer words (address name, error codes) sit under `For developers`.
- App steps shows one row per app with what it can start, look up and do. The words come from `apps/studio/src/lib/plain-steps.ts`; a step without them shows its manifest text. IDs and schema hashes appear only under For developers. An app that is on says `On`, or names the store or the number of stores when that is not all of them. "Not turned on" shows only to owners and admins, because Console's app list leaves store apps out for others.
- An error says what happened in one sentence. A page from a gateway is never shown as text (`errorMessage` in `apps/studio/src/lib/api-client.ts`).
- The Runs page shows up to 50 runs, newest first: what started each one, its result in words and what a person can do next. Error codes, IDs and the technical trace stay behind "For developers". "Run again" is offered to owners and admins, and asks first; after the server refuses, focus is on Cancel and "Run again anyway" waits a moment.
- The server decides which runs wait for approval, and both lists use its answer. The menu counts failed runs and pending approvals in the newest 50, excluding tests. The worker ignores the editor’s on/off switch on ordinary and repeated runs.
- When a replay has no confirmed result, Runs and the editor offer `Retry this request`. Reloading or reopening the dialog sends nothing. A retry uses the original request and asks for permission again if steps may repeat real actions. After confirmation the next replay starts a separate run.
- The tab keeps only a random request key under a digest scoped to the Console person, organization, store, run and step, or to a configured standalone single-tenant API, run and step. The tab forgets it after a valid receipt. Without tab storage, retry in the current view before leaving.
- A number on a filter shows only when every run is here to be counted. Otherwise the server is asked for the matching runs and the page says when it shows only the newest.
- `/runs?run=<id>` opens one run, also one the list does not reach.
- A control that repeats on every row names its run or automation for a screen reader, and a link that opens a new tab says so.
- The account shows the person's name from Console's token, or "Your account" when the token has none.
- Attention items (`archway.console-attention.v1`) are not reported by Flows yet.
- The frame title bar carries Check and its open count. The second row shows draft version, save state, Undo, Redo and More. Readers see View only. The Automations link returns to the list through the unsaved changes guard.
- In the standalone editor, Check lists unavailable optional steps under Must fix. The draft stays editable. Show step carries the repair advice into Settings. An incomplete Connect result asks the operator to check again.
- In the JSON editor, the SHA-256 value wraps on narrow screens so Discard JSON and Apply JSON stay visible without sideways scrolling.
- With Versions open, Save draft and Publish refresh version history and clear previous feedback. Test does the same when it saves a draft, even if the test then fails. Text entered in Paste JSON stays in place.
- Versions wraps long hashes in the version history and export. A rollback clears the previous result and announces which version was published or why the attempt failed. After confirmation, focus returns to the Versions heading or the status message in the shared frame.

## Where it is in the code

| Part | Path |
| --- | --- |
| Frame shell | `apps/studio/src/components/FlowsAppFrame.tsx` |
| Server frame loader | `apps/studio/src/lib/server-frame.ts` |
| Console PKCE sign-in and frame client | `apps/studio/src/lib/console-session.ts` |
| Auth routes | `apps/studio/src/app/api/auth/{sign-in,callback,sign-out}/route.ts` |
| Root layout | `apps/studio/src/app/layout.tsx` |
| Signed-in frame layout (reads the session) | `apps/studio/src/app/(studio)/layout.tsx` |
| Public form and chat layout (no session, no Console call) | `apps/studio/src/app/(public)/layout.tsx` |
| List pages | `apps/studio/src/app/_components/{AutomationsPage,TemplatesPage,RunsPage,AppStepsPage}.tsx` |
| New automation dialog (empty, template, import) | `apps/studio/src/app/_components/NewAutomationDialog.tsx`, `apps/studio/src/lib/new-automation.ts` |
| Words for state and what starts an automation | `apps/studio/src/lib/automations.ts` |
| Words for a run: its result, why it stopped, when and how long | `apps/studio/src/lib/run-words.ts` |
| Search, filters, status and icons of a list | `apps/studio/src/components/list-parts.tsx` |
| Step shapes, icon steps and step words | `apps/studio/src/components/FlowNodeCard.tsx` |
| Canvas, fit, direction switch and Arrange | `apps/studio/src/components/FlowCanvas.tsx`, `apps/studio/src/lib/graph.ts` |
| Layout in both directions, line routing, labels and `+` spots | `apps/studio/src/lib/edge-layout.ts` |
| Lines, label pills, `+` buttons and open exits | `apps/studio/src/components/FlowEdge.tsx` |
| Studio tokens | `apps/studio/src/studio.css` |
| Node inspector (HTTP auth/body/query/headers, pagination, live Connect tools, code/WASM editor, form/email/webhook/data/llm/agent inspectors) | `apps/studio/src/components/NodeInspector.tsx`, `apps/studio/src/components/ExtendedNodeFields.tsx`, `apps/studio/src/components/CodeNodeEditor.tsx`, `apps/studio/src/components/TriggerEndpointShare.tsx` |
| Past runs shadow comparison and structured JSON tree diff | `apps/studio/src/components/PastRunsComparisonPanel.tsx`, `apps/studio/src/components/JsonTreeDiff.tsx` |
| Inline approval controls | `apps/studio/src/components/InlineApprovalControls.tsx` |
| Condition builder (branch, switch cases, trigger filter, `hold_until` filter) | `apps/studio/src/components/ConditionBuilder.tsx`, `apps/studio/src/lib/condition-builder.ts`, `apps/studio/src/lib/condition-row.ts` |
| Run trace, side-by-side diff and step replay | `apps/studio/src/components/RunInspector.tsx`, `apps/studio/src/lib/run-diff.ts`, `apps/studio/src/lib/run-replay.ts` |
| Synthetic trigger tester modal | `apps/studio/src/components/TriggerTesterModal.tsx`, `apps/studio/src/lib/trigger-tester.ts` |
| Unified workflow and OpenAPI pack import | `apps/studio/src/components/ImportFlowModal.tsx`, `apps/studio/src/lib/import-flow.ts` |
| Automation editor | `apps/studio/src/components/FlowsStudioWorkspace.tsx` |
| Title bar and editor bar actions, views, status words | `apps/studio/src/lib/editor-actions.ts` |
| Check button and panel, with the server audit and same start | `apps/studio/src/components/CheckPanel.tsx`, `apps/studio/src/lib/check-findings.ts`, `apps/studio/src/lib/audit-draft.ts`, `apps/studio/src/lib/insights-api.ts` |
| Test results panel (test data, steps in order, table and raw output) | `apps/studio/src/components/TestResultsPanel.tsx`, `apps/studio/src/lib/test-results.ts` |
| Numbers, anomaly line and chart, elapsed time | `apps/studio/src/lib/flow-analytics.ts`, `apps/studio/src/lib/elapsed-time.ts`, `apps/studio/src/components/StepWords.tsx`, `StepMetricsPanel.tsx`, `TriggerAnomalyChart.tsx` |
| Run mode and how often an automation can start | `apps/studio/src/lib/run-mode.ts`, `apps/studio/src/lib/reentry-policy.ts`, `RunModeField.tsx`, `ReentryPolicyField.tsx` |

## The design for this app

What the shared design asks of this app and not of every app.

- The app's name on screen comes from Console's data. The repository, the slug, and the packages stay `flows`.
- A store is optional; organizations without stores run automations at organization scope.
- Each kind of step has its own shape. Purple marks only what a customer receives; connected outside services keep a neutral white tile.
- It also runs standalone without Console by passing `console="none"`.

## Icon steps

Automations steps are icons with their words outside. Message flows in Campaigns keep their cards.

- For React Flow every step is an exact 72 × 72 px box. The words sit outside it with `position: absolute`, so a long title never moves the box or a line. Left to right, the words sit 10 px under the icon, centered and 164 px wide. Top to bottom, they sit 12 px beside the icon, 190 px wide and centered on the icon's height. Both are on the canvas color (`--ds-subtle`), so a line that passes there runs behind them. The icon is the same in both directions.
- The title is 14/19 semibold, sentence case, at most two lines. The full title is in `title`. It uses the step's `title`, then `name`, then a title built from the step, such as "Wait 2 days", "Total is over 500" or the tool's own name. A step ID is never shown. The second line is 12/16 `--ds-muted` and names the app, never the tool. Start names the app that sends the event, such as "Commerce". A Check, a Wait or rule and an End have no second line. A condition that says the opposite reads that way: "Discount code is not set". A message says "Email · Campaigns", "Text message · Campaigns", "App notification · Campaigns" or "Flow in Campaigns".
- `classifyFlowStep` sorts every step into one of seven shapes:

| Shape | Step types | Look |
| --- | --- | --- |
| Start | the trigger | `--studio-start`, round on the side where the flow begins (36 px): the left side left to right (`36px 16px 16px 36px`), the top top to bottom (`36px 36px 16px 16px`). Other corners 16 px, 30 px icon in `--studio-start-icon`. Without a chosen trigger its title is "Choose what starts this" |
| Check | `branch`, `switch` | Hexagon outline, 1.25 px `--ds-line-strong`, filled with `--ds-card`, 28 px icon |
| Wait or rule | `wait`, `hold_until`, `dedupe`, `limit`, `sort`, `split_out`, `aggregate`, `compare_datasets` | Circle in `--studio-rule`, 30 px icon. The clock is only for `wait` and `hold_until` |
| Message | Campaigns steps a customer receives, and a step that starts a flow in Campaigns | 16 px radius tile in `--studio-channel-email`, `--studio-channel-text` or `--studio-channel-push`, white 30 px icon, dark icon on push. A step that starts a flow in Campaigns is always the `--studio-channel-email` tile with the flow icon. When the channel is unclear, the Campaigns icon on a white tile |
| Action | everything else | White `--ds-card` tile, 16 px radius, `--ds-line` border, the app's colored 38 px icon |
| Approval | `approval` | White tile with the 44 px Action Ledger icon in the package colors |
| End | last `noop`, `stop_and_error` | No tile. An 8 px square at the incoming edge, so the line ends at the square, and the word right beside it at 14/19: filled for "Done", outlined for "Exit" |

- The 16 outside services in `EXTERNAL_SERVICE_PREFIXES` show their two-letter mark, such as "Sl", at 22 px semibold in the white tile. Flows ships no brand logo files.
- States: selected is a 2 px `--ds-accent` outline 2 px away, which follows the hexagon on a Check. Ran in the test is a 2 px `--ds-brand` border, Failed a 2 px `--ds-danger` border, Canceled a 2 px solid `--ds-warning` border, Waiting a 2 px `--ds-warning` border, Running a 2 px `--ds-brand` border with a `--ds-brand` word, and pinned output shows "Pinned" with no border. Skipped, and any other run status the editor does not know, shows its own word in `--ds-muted` on `--ds-subtle` with no state border. Switched off dims only the icon tile to 55%, so the words and the "Off" pill keep full contrast. On a Check every state is drawn on the hexagon stroke, never as a box around it.
- Changed in this version is a dashed outline kept by the independent `is-version-changed` class, so it still shows beside a higher-priority pill. It is wired and lights up when a version comparison marks a step changed; until a comparison supplies that mark, no step shows it.
- No dots stand along the edge of a step, neither while editing nor while viewing. An open exit carries its drag-to-connect handle on its own `+` at the end of its stub, and an exit that has a line is changed at that line. Each step keeps React Flow's anchor handles in the middle of its near and far edge so lines attach there, but they are invisible and take no pointer (`opacity: 0`, `pointer-events: none`, 1 px, no border, transparent). There is no `+` beside the step.
- A message colors its tile only when the tool names its channel (email or mail, SMS or text message, push notification). Anything unclear shows the Campaigns icon on a white tile.
- An End step shows one word.
- A dashed outline means "changed in this version" and nothing else, so lines between steps are solid too.
- One word shows as an 18 px, 11 px semibold pill in the soft color above the icon in horizontal flows and after the title in vertical flows. Only one shows, in this order: Failed, Canceled, Waiting, Running, problems ("2 problems"), Changed, Still runs, a run comparison difference, Pinned, Done, then the run mode ("Asks first" for `manual`, "Skipped" for `draft`). The soft colors are see-through in dark mode, so every pill has `--ds-card` under its soft color.
- Each step's accessible name is its title, its app and its state word.

### Studio tokens

`studio.css` adds seven tokens on `.studio-canvas`. Components use token names only, never hex values. The token blocks are top-level rules, because `data-ds-mode` is set on `<html>` in the app with its frame, and a rule nested below another block never sees it.

| Token | Light | Dark |
| --- | --- | --- |
| `--studio-start` | #1c1917 | #09090b, with a `--ds-line-strong` border |
| `--studio-start-icon` | #ffffff | #fafaf9 |
| `--studio-rule` | `color-mix(in srgb, var(--ds-line-strong) 16%, var(--ds-card))` | same |
| `--studio-channel-email` | `var(--ds-app-campaigns)` | same |
| `--studio-channel-text` | #b75787 | same |
| `--studio-channel-push` | #d9ccf2 | same |

The push tile always has a `--ds-line-strong` border. In dark mode all three channel tiles have it.

### Canvas

- The canvas is plain `--ds-subtle`, with no dot grid.
- Fit never zooms past 100% and keeps 6% padding, so a short flow does not blow up and the outer steps are not cut off. It fits the steps with their words, every line, label and `+`, and every open end with its "Ends here", not only the steps. The installed `@xyflow/react` reads a plain number as pixels, so the padding is worked out in pixels from the canvas size.
- Dragging a step leaves the inspector closed and preserves every other step’s coordinates. The editor keeps saved coordinates even when the file has no direction. New steps without positions follow the selected direction, which defaults to top to bottom. Arrange recalculates positions in one undoable edit.
- Steps snap to an 8 px grid while dragged (`snapToGrid`, `snapGrid={[8, 8]}`, kept in `SNAP_GRID`).

### Layout in both directions

A flow runs left to right or top to bottom. "Along" is the way it runs and "across" is sideways to it. One function in `edge-layout.ts` lays out both and swaps x and y at the end.

| | Left to right | Top to bottom |
| --- | --- | --- |
| From one lane to the next | 184 px | 304 px |
| Gap after a step, plain line | 98 px | 48 px |
| Gap after a step whose exits have labels | 48 + 10 + longest label + 10 + 24 + 10 | 24 + 10 + 22 + 10 + 24 + 10 |
| Where a side exit turns, after the step | 48 px | 24 px |

- Rows come from the longest path from the start. A loop back is left out of the rows, so it cannot pull a step backward. The gaps keep room for the `+` while viewing too, so nothing moves when someone presses Edit.
- The first exit goes straight on in its parent's lane. Following first exits from the start gives the main path, lane 0. Every other exit takes the nearest lane further across that is free on every row its path needs, the side paths of the lowest step first.
- Exits are ordered and named as follows. The error route is always last, in red with an icon. A switch case shows the name a person typed.

| Step | Straight on | To the side, in this order |
| --- | --- | --- |
| `branch` | `true` "Yes" | `false` "No" |
| `approval` | `approved` "Approved" | `rejected` "Declined", `expired` "No answer" |
| `hold_until` | `matched` "It happened" | `timeout` "Time ran out" |
| `switch` | first case | other cases, then `default` "Anything else" |
| `parallel` | first branch | other branches |
| `for_each` | `done` or `after_loop` "When all are done" | `item` "Each item" |
| any step with an error route | its usual exit | `error` "If it fails" |

- The flow stores `ui.direction` as `right` or `down`. With no direction, existing steps keep their coordinates. Lines run left to right when most connected pairs are horizontal and top to bottom otherwise. Dragging a step saves its position and leaves the inferred direction unset. A template copy starts vertically and drops the template’s positions.

### Lines, labels and `+`

- `FlowEdge` is a custom React Flow edge. Lines are 1.25 px `--ds-line-strong`, at right angles with an 8 px corner radius. They have no arrowheads and are never dashed.
- All exits of a step leave from one point, the middle of its far edge. All lines enter at the middle of the near edge. A line to a step further on in the same lane, or in an earlier lane, goes around past the target's words and comes back into its lane just before the target.
- Two exits of one step into the same next step share one line and one label, such as "Declined or no answer". Two steps that lead into the same step with the same word share one label.
- A label takes the first free spot on a part of the line that only this exit uses, looking from the last piece back to the first and starting 10 px after the turn. Free means no step, no words, no other line and no other label. The label is a 22 px pill on `--ds-card` with a `--ds-line` border and 12 px text. The port's real name stays in `title` and in the JSON.
- The `+` is a 24 px `--ds-card` circle with a `--ds-line-strong` border inside a 32 px click area. It fills with `--ds-brand` on hover and focus. It looks for a free spot the same way, from the far end on a labeled line and in the middle of an unlabeled one. A line without a free spot gets no `+`; **Add step** still works there. The `+` shows only while editing and at 60% zoom or more. Its accessible name says where it adds, for example "Add a step after Total is over 500, Yes".
- Clicking `+` on a line from A to B adds the picked step between them: A's exit goes to the new step and the new step's first exit goes to B, in one undo step. On a shared line every exit of that line moves to the new step. The picker leaves out triggers and steps without an exit. In a tidy flow the steps are arranged again. In a flow someone arranged by hand, the new step goes on the line and only the steps after it move along, by the room it needs.
- An exit without a next step still shows its line and label, turned off into the nearest free lane further across: down when the flow runs left to right, right when it runs top to bottom, never up or to the left. Open exits keep the order of the table, so "Anything else" comes last. Its label and `+` stand past the turn on a part only this exit uses, and never on another line of the same step, so the `+` under one name always adds to that exit. While editing it ends in a `+`: a click adds a step on that exit, and a drag to a step that exists connects it with that exit's port as the source handle, such as `false`, `rejected`, `expired`, `case_2`, `default` or `error`. Each open exit has its own stub, so two open exits never share a `+`. The stub, its label, its `+` and "Ends here" take a free lane clear of every step and its words, in both directions. While viewing it ends in a small outlined 8 px square and "Ends here". An empty flow shows the start, one line, a `+` and "Add the first step".
- After a step is moved by hand, its lines, labels and `+` buttons find free spots again.
- Removing a line: a click selects it and puts the focus on the canvas, so `Backspace` and `Delete` remove it. While editing, a selected line also shows a small "Remove line" button beside its `+`, because a tablet has no such key. Both remove every exit on that line in one undo step.
- `Escape` in the picker opened from a `+` closes it and returns the focus to that `+`.
- `Tab` from before the canvas lands on Start, then goes through steps and `+` buttons in the order of the flow in both directions. Lines are not `Tab` stops. After the last item, `Tab` goes on to the canvas controls and then out of the canvas. `Shift+Tab` walks the same order back: the canvas controls, the last item, back to Start and then out. It never loops back into the canvas. `Enter` opens a step. `Escape` closes the step panel and returns focus to the step, also from a field in the panel, unless an open suggestion list in that field takes the `Escape`.

### Direction and Arrange

- In view mode, switching direction changes only the local preview. In edit mode, the control group at the bottom left adds `→` ("Left to right") and `↓` ("Top to bottom"). Switching stores `ui.direction`, arranges the steps again in one undo step and says "Steps arranged top to bottom" or "Steps arranged left to right" with an **Undo** button. The message sits at the top center edge of the canvas, and the fit after a switch leaves room above the flow for it, so it never covers Start. There is no question before it. It counts as a change to the flow. Every step's handles move, so React Flow's node internals are updated for every step.
- `Arrange` in the editor bar's `More` menu arranges the flow again in its direction in one undo step. Sticky notes stay where they are.

## Title bar, editor bar, panel and Check

- **Title bar.** The editor fills `AppFrame`'s slots and draws no bar of its own. The app's left menu stays. `back` goes to the list, `title` is the flow's title and the store is plain text. The Store menu is only on list pages.
- Check appears alongside the title actions. Viewing offers Test and, when permitted, an outlined Edit. Editing offers Test, Save draft and, when permitted, a filled Publish.
- `assistant` is the one AI Copilot, the last control before the initials.
- The title bar disables `Publish` until validation finishes and `Must fix` is empty. The confirmation warns about outside actions and explains that runs in progress keep their version. While publishing it says `Publishing…` and more clicks do nothing. `Test` and `Save draft` say `Testing…` and `Saving…` the same way. `Publish` is ignored for 600 ms after `Edit` (mouse or `Enter`, framed or not), so a double click or a held key on `Edit` never publishes.
- **Without the frame** there is no title bar. The editor bar shows the flow's title on the left and the same actions on the right, from the same list (`buildEditorActions`). The AI Copilot button is then the last button in the editor bar.
- **Editor bar.** 44px high, `--ds-card` background, a `--ds-line` border below.
  - The left side identifies the draft or published version and view restrictions. The save state includes unapplied JSON edits.
  - More offers alternate views and editor tools. Undo and Redo remain available while editing.
  - Runs opens a dedicated detail view with a link back to the automation, run facts, recorded steps, selected step values and proof. Stop run warns about completed work and checks the result after confirmation.
- **Nothing typed gets lost.** While there is text in `JSON` that is not applied, every action that would change the flow elsewhere is off and says `Apply or discard your JSON first`: `Arrange`, `Add note`, Undo, Redo, `Add step`, the direction switch, every edit on the canvas and in the panel, and `Apply to draft` in the assistant. `JSON` has `Apply JSON` and `Discard JSON`. A change that gets past a control is refused by `commitFlow`, so typed text is never cleared by another action.
- **One guard for every way out.** With unsaved changes, a click on a link (runs, held, failed, the back arrow, the left menu, another flow, a link in Check, opening an imported flow) opens a dialog with `Save draft and leave`, `Leave without saving` and `Stay`, and does not navigate until one is chosen. `Stay` is the first focus and `Escape`. `Save draft and leave` leaves only after the draft is saved. When it cannot be saved, for example while `JSON` is not applied, the dialog stays and says why. Closing or reloading the tab asks through the browser (`beforeunload`). Links with a modifier key, a new tab target, or the same address are left alone.
- `Save draft` by keyboard keeps the focus on the button, also while its label says `Saving…`.
- There is no tool rail on the right of the canvas, no `Test workflow` or `Test with custom input` buttons at the bottom and no View and Edit switch.
- **Bottom left on the canvas.** One small group, in this order: `−`, the zoom (`100%`, a click shows the flow at 100%), `+` and `Fit`. While editing, `→` and `↓` follow (see "Direction and Arrange"). Then comes `Numbers`, when the server can answer, and while editing `Add step`, which opens the same picker as `Cmd+K`. The minimap shows only when `Fit` would need less than 50% zoom, and never on a phone (767 px and narrower).
- The canvas and inspector or step picker occupy separate columns. On small screens the panel fills the canvas area.
- One panel at a time: a step, the start, Check, a note or This automation’s settings. The picker hides the panel without closing it.
- The panel belongs to `Canvas`. It stays hidden in `JSON` and `Versions` and returns with the canvas. `Runs` shows only its own run panel. While the assistant drawer is open in the frame, the panel is hidden too and comes back when the assistant closes.
- **Assistant drawer.** It sits in the frame's drawer, outside `.studio-workspace`, so its content is wrapped in `studio-frame-body`. Inside the frame it shows no title and no close button of its own, and the card fills the drawer (`width: 100%`, no border, radius or shadow) instead of sitting at 380px with a gap on the left.
- **Focus.** When a panel opens (step, start, Check, This automation’s settings, a note), the focus moves to its title (`tabIndex={-1}`), also when `Enter` opens a step. When the panel closes, the focus goes back to where it came from: the step, the `Check` button or the `More` button. `Escape` closes the innermost thing first: a menu, then the panel.
- On open, fit the steps to the space available. Recalculate the visible canvas when a panel changes its width.
- Settings includes step fields, failure handling and run mode where supported. Input groups sample values by source and shows fields used by this step first. Show all reveals other values. Output holds test results.
- The Goes to disclosure near the foot of Settings lists destinations. Remove line is keyboard accessible and undoable. For developers holds identifiers, schema information and raw values.
- After a test, open the Test results panel with the steps in order. Select a row to see its output below the list. Keep Test again and the input menu at the foot. Recent events come from successful custom tests in this session.
- Output lets someone test one step with the chosen input. Changing that input or the draft makes the old result stale. Raw output stays under For developers.
- Versions has its own title and actions. The run page groups the selected step’s input, output and proof together. Keep verification warnings with the proof.
- **Test results.** Each entry keeps its duration, `Pinned data` and `Not reached` (steps that did not run are listed after the ones that did). An entry from inside a loop selects the loop on the canvas, keeps the chosen pass and says which one (`Pass 3 of 10`), so the panel stays open on it. Choosing an entry brings its step into view at the current zoom. When a test did something outside Archway, or it is not known that it did not, a red notice at the top says so. The `Test` button in the run panel uses the chosen test data too.
- **Check.** The button starts at `Check`. After validation it says `No problems` or shows the count, such as `Check, 2`. Check again refreshes validation, account status and available server checks. It counts errors and warnings only, never suggestions and never `Same start`. It never says `No problems` when the local validation has not run or failed, and it never shows a score.
- The Check panel has four parts. `Must fix`: validation errors and findings marked as errors. They stop publishing. `Worth a look`: warnings. A step that sends an email or text message directly, including inside a loop (for example `resend.send_email` or `twilio.send_sms`), gets a warning here: messages to customers go through a flow in Campaigns, which checks consent. Steps that only read (`gmail.search_email`, `resend.get_email`) and every `campaigns` tool never warn. A step that reads the result of a step set to `Skipped` gets a warning too, unless the server already named it. `Suggestions`: findings marked as information, labelled `Suggestion`. `Same start`: other automations that start on the same event, with links. The server audit can add suggestions and shared starts. Local checks also flag a declined approval with no next step and suggest naming an untitled step after a decline. Check sends the open draft to the server when a person may edit and the draft is open or has unsaved changes, without `pinData`, and never sends a draft that holds a raw secret: that shows under `Must fix` instead. A finding the server repeats from the local check shows once, with the local `Show step`. `Suggestions are not available right now` shows only when the server did not answer.
- When editing, `Connect` opens the step’s account settings, `Add step` opens the picker on the declined path and `Name it` opens the next step. For other step findings, `Show step` selects that step and centers it at the same zoom. The advice fits the error: a bad schedule says to fix the schedule expression on the start step, a missing Connect profile says to pick one in This automation’s settings (with `Open flow settings`), a step that cannot be reached says to connect or remove it. An error inside a loop names its own step (`Inner check in Each order`) and `Show step` selects the loop.
- Input in a panel that cannot be saved, such as broken JSON in a code step or an unfinished filter, is listed under `Must fix` and names its step. Unresolved migration placeholder steps (`migrationPlaceholder: true` or `placeholder: true`) also render as placeholder action steps rather than `Done` markers, appear as `Blocks publishing` in the import preview, and are listed under `Must fix` to block publishing until replaced or removed. `No problems` and a `Publish` that refuses never happen together.

## Studio canvas, picker and overview

- Wider than 768px, the editor locks to the viewport. The canvas runs full bleed and only the side panels scroll.
- Adding a step opens the "What happens next?" slide-over picker from `Add step` at the bottom left, a `+` on a line or open exit, or `Cmd+K`. It sorts every step into seven categories. They are AI, Action in an app, Data transformation, Flow, Core, Human review and Triggers. Within AI, standalone `LLM call` (`type: "llm"`) sits above `Agent` and `Agent loop` with default `openai` / `gpt-4o-mini` settings, `sideEffects: "none"`, and zero `allowedTools`; on the canvas it uses a neutral Action tile with a Sparkles icon and shows `provider · model` on the subtitle line, and its inspector edits `provider`, `model`, `endpointUrl` (when `gateway`), `credentialRef`, `system`, `instructions`, `input`, `maxTokens`, `temperature`, `maxCostUsd`, `timeoutMs`, and `outputSchema` (reading legacy nested `llm` configs cleanly and normalizing on edit) while keeping `sideEffects` fixed to `none` and omitting `allowedTools` and `mutationPolicy`. A `+` on the canvas hides Triggers, because a workflow has one trigger, and the picker heading says where the step goes, for example "After Total is over 500, Yes".
- In the picker, the arrow keys move through rows, `Enter` opens a category or adds a step, and `Escape` steps back a level, then closes the picker and returns focus to whatever opened it. `Tab` keeps its normal focus order. Opening the picker hides the inspector without closing it, so the selected step and any unsaved drafts are still there after `Escape`. At 768px and narrower, the picker docks below the canvas and stays at least 220px tall. The workbench keeps at least 440px of height, and the workspace and stage scroll, so both stay reachable when the keyboard is open.
- A selected step opens a scrollable panel. Closing the panel restores the available canvas width. The picker groups workspace apps, common flow actions and the rest of the catalog. Search spans all groups.
- During a test run, the trigger, the steps that ran and the edges they took turn teal. A condition lights only the port it took, a switch only its chosen case (neither lights when its output is missing or truncated), and a failed step only its `error` route, or its normal route when it is set to continue on error. A failed `for_each` still lights its `item` edge into any body step that ran. Failed steps get a red border. A cancelled step gets a solid amber border: its incoming edge lights because the run reached it, but its outgoing edges stay dark because it never finished. The inspector shows an `On path`, `Failed`, `Cancelled` or `Not reached` badge.
- `Output` shows each step's state, any error, its result and a button to pin the output of the chosen step. Before any test run it says to press `Test`. Testing an unchanged workflow saves no new version. Once the workflow changes after a test, the path highlight goes away, pinning is turned off and `Output` says `Workflow changed since last test`. Past runs light the canvas only when they ran the version that is open now and that version has no unsaved changes. In view mode with unsaved changes, `Test` asks you to save or discard them first.
- Workflow cards open in view mode. Without the Flows frame, the whole workspace (editor bar, canvas, picker and panel) follows the host page's light or dark theme. Backspace and Delete remove canvas steps only while focus is on the canvas in the `Canvas` view, never from the editor bar, banners, panels or the `Runs` view. Pressing `Enter` or `Space` on a focused step opens its panel. Fixture edits stay in the local draft and mark the workflow unsaved. Save, Publish and Test write the definition first, then reconcile fixtures with the server's fixture store, read fresh when its state is unknown. View mode refuses to test while those fixtures differ. A single-step result goes stale once the step or anything upstream changes and can no longer be pinned. A fixture recorded for an HTTP step stays valid until that step's URL, method or pagination changes. On load, an HTTP fixture counts only when it matches the fixture saved in the loaded version; any other server fixture is treated as stale. Single-step tests are refused until Save removes cleared fixtures on the server, and View mode refuses them while the workflow has unsaved changes. Deleting a step drops its fixture, and Undo restores both.
- Every labeled exit shows its word in a pill on its line, open or connected (see "Lines, labels and `+`").
- `New automation` on the start page reads an n8n export or an Archway file in its own dialog, and leads to the OpenAPI tab of the unified import modal under `For developers`. `Import` in the editor bar's `More` menu opens that modal too.
- Conditions are edited in one component, `ConditionBuilder`, for the `branch` condition, each `switch` case, the trigger `filter` and the `hold_until` filter. A sentence leads each one: `Go on with "Yes" when` (branch), `Use this path when` (switch), `Start only when` (trigger) and `Stop waiting when` (`hold_until`). A group has an `all` (`and`) or `any` (`or`) menu and the builder shows one level of groups, with `+ Add condition` and `+ Add group`. Each condition is a box in `--ds-subtle` with a radius of `--ds-radius-sm`. The field has its own row, the operator and value share the second row, inputs are 36px high, and the styles use design tokens only.
- Operators depend on the field type and keep this order. Text: `is` (`eq`), `is not` (`neq`), `is one of` (`in`), `is not one of` (`not_in`), `contains`, `starts with` (`starts_with`), `ends with` (`ends_with`). Number: `is`, `is not`, `is more than` (`gt`), `is at least` (`gte`), `is less than` (`lt`), `is at most` (`lte`), `is one of`, `is not one of`. Yes or no: `is` with `true` or `false`. List of texts: `contains`, which matches a whole entry. Every type adds `has a value` and `has no value` (`exists` with `true` or `false`). An unknown type offers every operator and a type menu (`Text`, `Number`, `Yes or no`) beside the value. There are no date operators. The value box shows the stored value exactly as it is: a stored text `"500"` on a number field or `"false"` on a Yes or no field stays text, with the type menu beside it. The field is a menu of our own that shows the source and the name, such as `order Total price`, with the raw path as quiet help in the open menu, and a last entry `Other field` that takes a typed path. Every typed path is checked against the kernel's path rule in the row (valid parts, at most 8, no spaces, no list positions, no empty parts). Picking a field converts the value to the field type where it fits; leaving a typed path unchanged touches nothing. Where a value does not fit after a change of field, operator or type, nothing is written, the value stays in the box and the row says why, for example `2 of 3 choices are not numbers`. `Ignore capitals` shows for `contains`, `starts with` and `ends with`, on text and list fields alike. It switches on and stores `caseInsensitive: true` whenever the operator becomes a text match, whether or not a value is typed; a stored condition keeps its own value, and unticking it stores `false`. The type menu keeps the operator, the value and itself on one row. `is` and `is not` keep an explicit `null` when you switch between them. `is not` and `is not one of` show a help line saying they are also true when the field is empty, except when the value is `null`.
- The kernel limits are enforced in the inputs with a line that says why: 32 conditions in a group, 64 filter nodes in all, 64 choices in `is one of` and `is not one of` (the box stops taking lines at 64), 512 characters in a value, 256 characters in a text match and 8 parts in a field path.
- Nothing gets lost. Opening a step never rewrites its condition, and the builder calls `onChange` only after the user changes something. A single condition stored without an `and` or `or` wrapper stays without one until a second condition or a group is added. The builder shows a single condition, or an `and` or `or` group of conditions and one level of sub-groups. For `not`, `any`, `all`, `none`, deeper groups or any shape it cannot show in full, it says `This condition has more detail than this view can show`, prints a read-only plain-English summary and offers `Edit as JSON`. It never shows a partial view. Of the 35 conditions in the shipped templates, 30 fit the builder and 5 fall back. Choice lists with an empty entry or an entry that has a line break also fall back. An unfinished row says so itself and blocks Save: no field, a path the kernel refuses, a value of the wrong type, a number or a list of choices without a value, or a text match you emptied. `is` and `is not` with an empty text may be saved and the row says `Matches only an empty text`. Only plain decimal numbers count. Groups are numbered by their own ordinal. Removing a condition moves focus to the next condition, the previous one or `+ Add condition`. Removing the last condition on a trigger or on `hold_until` removes `filter` and the section says `Every event counts`; in `branch` and `switch` it keeps an empty row that says `Choose a field`. Focus stays inside the builder after the first `Add condition`, `Edit as JSON`, `Replace with conditions` and the 32nd condition.
- Start with source, field, operator and value. A menu under `For developers` switches between `Conditions`, `Formula` and `JSON`. `branch` and `switch` show all three, and `Formula` replaces the whole condition with one `$expr`. `trigger` and `hold_until` show only `Conditions` and `JSON`. Switching modes changes nothing that is stored, and the `Conditions`, `Formula` and `JSON` versions you left are kept in the workspace beside the other drafts, by step and path, so they come back after you look at another step and are cleared when the flow is saved. When the stored condition is a formula, `Conditions` says `This condition is currently a formula` and offers `Replace with conditions` instead of showing old conditions. When the stored value changes from outside, for example on undo or redo, the unwritten row drafts and the view reset, while the older versions stay. One source decides whether Save is on, and every view shows the reason: broken JSON in any `switch` path or in a trigger filter, and any unfinished row, block Save until fixed, and undo on another step never lifts the block. A trigger with no filter shows an empty JSON box with a `{}` hint.
- With test or pinned data, the builder runs the condition in the browser kernel and prints `True for the test data` or `False for the test data` under it, in the `Conditions` and `JSON` views and for conditions it cannot show in full. A `hold_until` filter uses its own pinned event. The trigger filter and the `hold_until` filter list the fields of their own event in the field picker. `Start only when` shows for `connections_event`, `webhook`, `form`, `chat`, `poll` and `email` triggers (only `schedule` has none), and for any other trigger that already has a `filter`.
- The unified import modal switches between `n8n (v1/v2)`, `Shopify Flow`, and `OpenAPI Connect Pack`, accepts paste or file drop up to 1 MiB, strips raw credentials, and keeps `Create workflow` disabled while any validation error or secret finding remains (`ok === false`). OpenAPI specs preview generated tool counts, read/write classification, and schema hashes with 1-click JSON copy and download.
- `Your own data…` in the `Test data` menu of `Output` opens a synthetic trigger tester modal tailored to `Webhook`, `Form`, `Poll`, and `Manual / Event` triggers. It blocks raw secret literals client-side before sending payloads to dry-run simulation or pinning them on `pinData[flow.trigger.id]`.
- In the `Runs` view, operators can pick a second run under `Compare with run` to view a two-column diff summary, per-step status and duration deltas, expandable side-by-side output/error JSON, and divergence badges directly on canvas nodes. Recorded run rows offer a 1-click `Replay from here` action that always sends `overridePolicy: false` first; an HTTP 409 refusal opens a confirmation modal listing every non-idempotent `blockedNode` and sends `overridePolicy: true` only after explicit confirmation.

## Numbers, time, run mode and re-entry

- `Numbers` is in the canvas control group at the bottom left, pressed state in `--ds-accent-soft`. It is off until pressed, and the choice is remembered in the browser, even where storage is blocked. It shows only when the server can answer. Numbers are a line in each step's words, so turning them on moves no step and covers no line. Start reads `1,310 started`, or `No runs in the last 14 days` (the window from the server) when there are none. Other steps then show no `0 checked`, `0 done` or `Done 0`, and a step with people waiting still shows `12 waiting`. A check reads `1,310 checked`, a wait or `hold_until` `12 waiting`, a rule `1,298 done`, a message or action `1,204 done` and `8 failed` when any, and an approval `3 waiting` and `41 done`. An end puts its count (`failed` for an Exit, `succeeded` for a Done) in a suffix placed beside its word, so neither the square nor the word moves. Failed is `--ds-danger`, a person waiting is `--ds-warning`, both semibold, the rest `--ds-muted`.
- While numbers load, a gray bar of the same height stands where the line goes. If the server does not answer, steps show nothing and the editor bar says `Numbers are not available right now`. A step never shows zeros that were not counted. A flow that was never saved has no numbers yet and the bar says `Numbers start after you publish.` instead. The server gets 10 seconds to answer.
- The step panel names the window from the answer, `Last 14 days`, and lists `Waiting now`, done, failed, skipped, average time and `95 of 100 finish within`. The failure percent is `failed / (done + failed)`, never counts skipped, and shows only from 20 finished runs. Average time and `95 of 100 finish within` show only from 20 finished runs too. A share under 0.1% reads `under 0.1%`, over 99.9% reads `over 99.9%`. There is no share per exit.
- `Fewer starts than usual` shows in the start's words, above the count, only for a detected drop. `warning` uses `--ds-warning` and `critical` uses `--ds-danger`. A click opens the start panel with the server's message and a 56 px line of starts per day with a thin `Usual: 44 a day` line. Hover or the left and right arrow keys read one day aloud, and `Show as table` gives the same counts.
- A `wait` or `hold_until` shows when the flow goes on as its second line, for example `Day 2 from the start`, only when the flow has a fixed wait of an hour or more. Under a day it counts hours, `Day 0` is never shown, a `hold_until` adds a range such as `Day 2 to 5`, and after an approval or a wait until a date nothing is shown. When the shortest time is 0 it reads `Up to Day 5 from the start` or `Up to 4 hours from the start`. Nothing is shown after a step set to `Asks first`, after a merge that does not wait for every input, after a split into two or more lines from the same exit, after a loop or `subflow` that holds a wait or approval, and a skipped wait adds nothing. A merge that waits for all inputs takes the longer time.
- Older steps marked off still run. Check and the step panel warn about the mark. “Skip this step” removes the mark and sets Skipped in one edit. For a branch, switch, parallel fork or its join, remove the step or change its lines instead.
- `When this step runs` is offered on messages and actions, and on any step that already has a value. The panel says `Runs by itself`, `Asks first` or `Skipped`, and the stored values stay `live`, `manual` and `draft`. `branch` and `switch` have no `Skipped`: they always run, in the editor and in the dry run. The pill on the icon (`Asks first`, `Skipped`) comes last in the order of one word and shows only when the step is not live.
- The start panel asks `How often can the same person or item start this?` with `Every time` (stored as nothing), `Only once` and `Again after` with a number and minutes, hours or days. The wait is from 1 minute to 365 days, and a value outside it is not stored.

## Editor and run details

- On phones the open step panel takes the canvas area. Back returns to the flow. Keep account warnings, saved input, required fields and recovery actions visible outside For developers.
- Both account selectors explain when a change affects the entire automation. Polling keeps Items path, the duplicate field and tool inputs visible.
- Waits use whole seconds, minutes, hours or days, or switch to an ISO-8601 `waitUntil` date/time. Show the event name, matching field, filter and timeout together. Keep approval risk, amount, currency and expiry visible. The approval account is Action Ledger, and waiting runs offer inline Approve and Decline controls alongside the optional Action Ledger link.
- Run another automation keeps its saved reference until a version is chosen and exposes an optional JSON or expression input editor. Repeat uses list fields from earlier steps and supports configurable max concurrency (1–20). A parallel join explains that it still runs in draft without confirmation. Custom values stay intact with a note and a link to the automation JSON under For developers.
- Published manual automations offer Run now from the view bar and More menu. Published webhook, form, chat and email automations offer Share to mint and copy live endpoint URLs. Pause, Resume and Delete confirmations focus Cancel first.
- Show day and time for simple schedules. Preserve the schedule expression for intervals that the controls cannot represent.
- In an import preview, distinguish mapped steps from placeholders and list unresolved accounts before applying changes. Show the current and proposed versions together.
- Run details use recorded values. Keep missing data distinct from zero and label proof that has yet to be verified. Compare steps by their IDs.
- Place Filter beside search. Keep controls available during loading and on an empty result. Use a neutral action to open a destructive confirmation and focus Cancel first.

## Look at it

`pnpm --filter ./apps/studio dev`, then open port 4102.

Change this file in the same pull request as the screens.

Keep cents in field names until the value shows its unit. Approval limits use grouped digits and the currency’s decimal places.

After five seconds of loading, offer Try again alongside the current read. Only the latest attempt updates the page.

Use shared disclosures and studio choices. Keep the public form’s required native input with a custom check in the customer action color. Use neutral notices with a side mark and keep warning text visible.

On phones, fit the whole graph on open. Keep the saved direction and coordinates. App steps previews up to three entries per kind and shows all search hits. Each open app keeps its own Show all and Show fewer control in its heading row. Developer facts can be opened across all apps. Keep the service address and credential reference together and reveal errors in that group.

Show outgoing paths under a plain heading. Keep required keys and signing requirements visible. On phones, keep the graph hidden behind the step list until the user selects the canvas or its controls.

Keep Save draft and Publish unavailable while the automation JSON has a syntax error. Show the error next to the editor and keep Discard JSON available.

Keep required step keys and their expression controls beside the settings they protect.
Connected tools put optional technical editors under For developers. A broken expression links to its repair.
Use the published definition for changed-step outlines and the run's pinned version
for record titles. The run record opens below the frame bar with both download and
verification actions available.
