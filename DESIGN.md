# Flows design

This app follows the [Archway app design guide](https://github.com/Archway-AI/archway-ui/blob/main/DESIGN.md). Read that first. This file holds only what is true for Flows.

## Today, 23 December 2026

- Uses `@archwayai/ui` 0.12.0 and wraps every screen in `AppFrame` (`apps/studio/src/components/FlowsAppFrame.tsx`).
- Signs in through Archway Console's OAuth 2.1 PKCE flow (`/api/auth/sign-in`, `/api/auth/callback`, `/api/auth/sign-out`) when `ARCHWAY_CONSOLE_URL` is configured, keeping the access token sealed in an `HttpOnly` server cookie.
- Reads Console frame data from `GET /api/apps/v1/frame` on the server and derives the on-screen app name from Console's data (`Automations` when Console says nothing, and when running standalone with `console="none"`).
- Renders flow steps with distinct shapes by role (dark pill Start, hexagonal Check, neutral pill Wait or rule, Action Ledger Approval, purple Campaigns Message card, neutral Action card with `AppIcon` or service badge, and terminal Done/Exit markers).
- Hydrates live Connect `tools/list` descriptors and observed output schemas into the Studio inspector and data-pill picker, and provides structured HTTP auth (`$secretRef`), pagination, single-step testing, `$blobRef` attachment upload/download, `Cmd+K` quick-add, blank flow creation, n8n workflow import, and inline version diffs.
- The start page (`/`) lists only the organization's own automations: what starts each one in words, its state (`On`, `Paused`, `Draft`) and how the last run ended. A run that failed tints its row and links to that run on the Runs page. The raw error stays on the run. Without a server a last run is a test run, and the row says so.
- "Never run" means the server said the automation never ran. When the server says nothing about runs, the cell is empty.
- One action, `New automation`, opens a dialog: start empty, start from a template, or import from n8n or a file. A person who may only look sees no action and a note that says why.
- Templates have their own page (`/templates`), chosen by app and purpose. An empty start page offers three of them.
- Apps and purposes are written by name (`apps/studio/src/lib/app-names.ts`), and amounts in template texts are written as money. Developer words (address name, error codes) sit under `For developers`.
- App steps shows one row per app with what it can start, look up and do. The words come from `apps/studio/src/lib/plain-steps.ts`; a step without them shows its manifest text. IDs and schema hashes appear only under For developers. An app that is on says `On`, or names the store or the number of stores when that is not all of them. "Not turned on" shows only to owners and admins, because Console's app list leaves store apps out for others.
- An error says what happened in one sentence. A page from a gateway is never shown as text (`errorMessage` in `apps/studio/src/lib/api-client.ts`).
- The Runs page shows up to 50 runs, newest first: what started each one, its result in words and what a person can do next. Error codes, IDs and the technical trace stay behind "For developers". "Run again" is offered to owners and admins, and asks first; after the server refuses, focus is on Cancel and "Run again anyway" waits a moment.
- The server decides which runs wait for approval, and both lists use its answer.
- A number on a filter shows only when every run is here to be counted. Otherwise the server is asked for the matching runs and the page says when it shows only the newest.
- `/runs?run=<id>` opens one run, also one the list does not reach.
- A control that repeats on every row names its run or automation for a screen reader, and a link that opens a new tab says so.
- The account shows the person's name from Console's token, or "Your account" when the token has none.
- Attention items (`archway.console-attention.v1`) are not reported by Flows yet.

## Where it is in the code

| Part | Path |
| --- | --- |
| Frame shell | `apps/studio/src/components/FlowsAppFrame.tsx` |
| Server frame loader | `apps/studio/src/lib/server-frame.ts` |
| Console PKCE sign-in and frame client | `apps/studio/src/lib/console-session.ts` |
| Auth routes | `apps/studio/src/app/api/auth/{sign-in,callback,sign-out}/route.ts` |
| Root layout | `apps/studio/src/app/layout.tsx` |
| List pages | `apps/studio/src/app/_components/{AutomationsPage,TemplatesPage,RunsPage,AppStepsPage}.tsx` |
| New automation dialog (empty, template, import) | `apps/studio/src/app/_components/NewAutomationDialog.tsx`, `apps/studio/src/lib/new-automation.ts` |
| Words for state and what starts an automation | `apps/studio/src/lib/automations.ts` |
| Words for a run: its result, why it stopped, when and how long | `apps/studio/src/lib/run-words.ts` |
| Search, filters, status and icons of a list | `apps/studio/src/components/list-parts.tsx` |
| Step shapes | `apps/studio/src/components/FlowNodeCard.tsx` |
| Node inspector (HTTP auth, pagination, live Connect tools) | `apps/studio/src/components/NodeInspector.tsx` |
| Automation editor | `apps/studio/src/components/FlowsStudioWorkspace.tsx` |

## The design for this app

What the shared design asks of this app and not of every app.

- The app's name on screen comes from Console's data. The repository, the slug, and the packages stay `flows`.
- A store is optional; organizations without stores run automations at organization scope.
- Each kind of step has its own shape. Purple marks Archway Campaigns customer-facing message steps; connected third-party services keep a neutral card.
- It also runs standalone without Console by passing `console="none"`.

## Look at it

`pnpm --filter ./apps/studio dev`, then open port 4102.

Change this file in the same pull request as the screens.
