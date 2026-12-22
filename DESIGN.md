# Flows design

This app follows the [Archway app design guide](https://github.com/Archway-AI/archway-ui/blob/main/DESIGN.md). Read that first. This file holds only what is true for Flows.

## Today, 22 December 2026

- `StudioNav` draws its own menu. It is not in the shared frame yet.
- The app calls itself "Flows Studio".
- It uses `@archwayai/ui` 0.11.1. The frame needs 0.12.0 or later. Update first.
- There is no sign-in page. The Studio calls its server without a token, so a hosted person sees "unauthorized".

## Where it is in the code

| Part                     | Path                                       |
| ------------------------ | ------------------------------------------ |
| Frame today              | `apps/studio/src/components/StudioNav.tsx` |
| Where it wraps the pages | `apps/studio/src/app/layout.tsx`           |

## The design for this app

What the shared design asks of this app and not of every app. It is not a list of what exists. That is under Today.

- The app's name on screen comes from Console's data. The repository, the slug and the packages stay `flows`.
- A store is optional.
- Each kind of step has its own shape. Connected services keep their own logo inside a neutral card.
- It also runs without Console. Then it passes `console="none"`.

## Look at it

`pnpm --filter ./apps/studio dev`, then open port 4102.

Change this file in the same pull request as the screens.
