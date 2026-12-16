# Rules for this project

Not confirmed yet: a person reads the sections below and runs `sureship rules confirm` in a terminal.

Every Sureship stage reads this file. The six house-rule sections below say how this project
is built. A person confirms them with `sureship rules confirm`; editing any of them makes
them unconfirmed again, and new work (the idea stage) waits until they are confirmed.

## Stack

- A made-up online shop, written as an example of a filled-in rule file.
- TypeScript 5 on Node 22; Remix 2 for the web app in `apps/web`.
- PostgreSQL 16 through Prisma 5; one database for all shops, with a `shopId` on every table.
- Payments go through a card processor's hosted checkout; the shop never sees a card number.
- Runs on: two app servers behind a load balancer, deployed by the `deploy` GitHub workflow
  after a merge to `main`.
- CI: GitHub Actions runs `pnpm typecheck`, `pnpm test` and `pnpm prisma migrate diff` on
  every pull request.
- Track: Standard (a team product).

## Naming

- Route files follow Remix's flat routes: `apps/web/app/routes/orders.$id.tsx`.
- Server-only modules end in `.server.ts`; nothing in a `.server.ts` file is imported by a
  component.
- Database tables are plural snake_case (`order_items`); Prisma models are singular
  PascalCase (`OrderItem`).
- Branches are `feat/<slug>` and `fix/<slug>`.

## Folders

- `apps/web/`: the Remix app. `app/routes/` are pages, `app/lib/` is shared server code.
- `packages/db/`: the Prisma schema, migrations and the database client. Only
  `app/lib/*.server.ts` imports it.
- `packages/money/`: amounts and currencies. Every price calculation goes through it.
- `packages/` never imports from `apps/`.

## Migrations

- Prisma migrations in `packages/db/prisma/migrations`, made with
  `pnpm prisma migrate dev --name <what>`.
- A migration that has shipped is never edited; a fix is a new migration.
- A new NOT NULL column ships with a default or with a backfill in the same migration.
- Migrations run in the deploy workflow before the new app starts, so the old app must still
  work with the new schema.

## Brand

- Colours: #1D4ED8, #F59E0B, #0F172A, #F8FAFC, #FFFFFF
- Logo files: apps/web/public/logo.svg, apps/web/public/logo-dark.svg
- Fonts: Inter for text, JetBrains Mono for order numbers and code

## Off-limits

- Never commit `.env` files, keys, or anything from a customer's order.
- Never edit a shipped migration, and never run a migration against production by hand.
- Never change `apps/web/app/lib/checkout.server.ts` without a person's sign-off (see below).
- Never commit to `main` directly, and never weaken or delete a test or a CI step to make a
  change pass.

## Rules

Sureship's reviewer reads these on every pull request, after its generic checks (tests,
security, whether the change does what it says). They are the rules that are true for this
codebase and that a newcomer would get wrong.

### Money

- **Amounts are integers in minor units (cents), with their currency.** Why: a float rounds,
  and the error reaches invoices and refunds. See: `packages/money/src/amount.ts`.
- **A refund never exceeds what was paid on that order, minus earlier refunds.** Why: the
  processor allows it, so only our check stops a double refund. See:
  `apps/web/app/lib/refunds.server.ts` and its tests.

### Data and shops

- **Every query filters by `shopId`.** Why: all shops share one database, so a missing
  filter shows one shop's orders to another. See: `packages/db/src/scoped.ts`, which adds it.
- **Customer emails and addresses never go into logs or error messages.** Why: logs are kept
  for a year and read by more people than the orders are. See: `apps/web/app/lib/log.server.ts`.

### Security

- **Every action that changes an order checks the signed-in user's role on that shop.** Why:
  a route that only checks that someone is signed in lets any customer change any order.
  See: `requireShopRole` in `apps/web/app/lib/auth.server.ts`.

### Process

- **A change to what a page shows comes with a before and an after screenshot.** Why: the
  reviewer can't see the page from the diff. See: `/sureship:polish`.

## Paths that need a person's sign-off

The `risk.humanSignoff` list in .sureship/config.json names them. Changes there merge
only after a person approves the pull request on its latest commit.

- `packages/db/prisma/migrations/**`: a migration runs once on every shop's data and can't
  be taken back.
- `apps/web/app/lib/checkout.server.ts` and `apps/web/app/lib/refunds.server.ts`: money moves.
- `apps/web/app/lib/auth.server.ts` and `apps/web/app/lib/session.server.ts`: who can do what.

```json
{
  "risk": {
    "humanSignoff": [
      "packages/db/prisma/migrations/**",
      "apps/web/app/lib/checkout.server.ts",
      "apps/web/app/lib/refunds.server.ts",
      "apps/web/app/lib/auth.server.ts",
      "apps/web/app/lib/session.server.ts"
    ]
  }
}
```
