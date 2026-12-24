# Flows design

This app follows the [Archway app design guide](https://github.com/Archway-AI/archway-ui/blob/main/DESIGN.md). Read that first. This file holds only what is true for Flows.

## Today, 22 December 2026

- Uses `@archwayai/ui` 0.12.0 and wraps every screen in `AppFrame` (`apps/studio/src/components/FlowsAppFrame.tsx`).
- Signs in through Archway Console's OAuth 2.1 PKCE flow (`/api/auth/sign-in`, `/api/auth/callback`, `/api/auth/sign-out`) when `ARCHWAY_CONSOLE_URL` is configured, keeping the access token sealed in an `HttpOnly` server cookie.
- Reads Console frame data from `GET /api/apps/v1/frame` on the server and derives the on-screen app name from Console's data (`Automations` fallback when Console is configured; `Flows` when running standalone with `console="none"`).
- Renders flow steps with distinct shapes by role (dark pill Start, hexagonal Check, neutral pill Wait or rule, Action Ledger Approval, purple Campaigns Message card, neutral Action card with `AppIcon` or service badge, and terminal Done/Exit markers).
- Hydrates live Connect `tools/list` descriptors and observed output schemas into the Studio inspector and data-pill picker, and provides structured HTTP auth (`$secretRef`), pagination, single-step testing, `$blobRef` attachment upload/download, `Cmd+K` quick-add, blank flow creation, n8n workflow import, and inline version diffs.
- The start page lists the organization's own automations first and the starter templates below them. Apps and categories are written by name (`apps/studio/src/lib/app-names.ts`), and amounts in template texts are written as money.
- App steps shows one row per app with what it can start, look up and do. The words come from `apps/studio/src/lib/plain-steps.ts`; a step without them shows its manifest text. IDs and schema hashes appear only under For developers. "Not turned on" shows only to owners and admins, because Console's app list leaves store apps out for others.
- An error says what happened in one sentence. A page from a gateway is never shown as text (`errorMessage` in `apps/studio/src/lib/api-client.ts`).
- The Runs page shows the newest 50 runs: what started each one, its result in words and what a person can do next. Error codes and IDs stay behind "For developers". "Run again" is offered to owners and admins, and asks first.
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
| List pages | `apps/studio/src/app/_components/{AutomationsPage,RunsPage,AppStepsPage}.tsx` |
| Words on the Runs page | `apps/studio/src/lib/run-words.ts` |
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
