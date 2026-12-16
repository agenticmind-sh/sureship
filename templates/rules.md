# Rules for this project

Not confirmed yet: a person reads the sections below and runs `sureship rules confirm` in a terminal.

Every Sureship stage reads this file. The six house-rule sections below say how this project
is built. A person confirms them with `sureship rules confirm`; editing any of them makes
them unconfirmed again, and new work (the idea stage) waits until they are confirmed.

<!--
How to use this template (`sureship rules template` prints it):
- Replace every "(to fill in)" line with what is true of this codebase today, not what you
  plan. Sureship refuses new work while any line is left to fill in.
- Write for a newcomer, person or agent, who has never seen the code. Name real paths and
  real commands. A rule that says "follow best practices" checks nothing.
- Keep it short. Every stage loads this file, so put long how-tos in your own guides
  (CLAUDE.md, AGENTS.md, docs/) and point to them.
- Comments like this one are for the person filling the file in, and readers don't see
  them. Delete them before you confirm: the confirmation covers the sections as written,
  comments included, so deleting one later counts as an edit.
-->

## Stack

(to fill in): languages, framework, database, where it runs, CI, the track

<!--
Name versions where they matter and the command that proves each part works.
- Languages and framework: "TypeScript 5 and Remix 2 for the web app; Go 1.25 for the API."
- Database: "PostgreSQL 16, one schema per customer."
- Where it runs: "Two servers behind a load balancer; the API is deployed by hand."
- CI: "GitHub Actions: unit tests and a migration check on every pull request. CI does not
  build the web app, so `pnpm build` is a local gate."
- The track: Lite, Standard or Program (see docs/config.md).
-->

## Naming

(to fill in): how files, folders, functions and types are named

<!--
Only what a newcomer would get wrong: "Routes are flat files named by URL
(`app/routes/orders.$id.tsx`); services end in `.service.ts`; Go packages are one word in
lower case; branches are `feat/<slug>` and `fix/<slug>`."
-->

## Folders

(to fill in): what lives where

<!--
A short map, one line per top folder, and which folder must never import which:
"`apps/` are deployable apps; `packages/` are shared libraries and never import from
`apps/`; `docs/` is internal and never published."
-->

## Migrations

(to fill in): how the database schema changes, or that there is none

<!--
How a schema change is written, numbered, tested and deployed, and what is forbidden:
"SQL files in `db/migrations`, numbered by `pnpm db:next`. A shipped migration is never
edited. A new NOT NULL column ships with a default or a backfill. Migrations run before the
app is deployed." If there is no database, say so.
-->

## Brand

(to fill in): colours, logo files and fonts that exist, or that there is no brand yet

<!--
Colours as hex values, logo files by path, and fonts by name. The polish check refuses a
screen change that adds a colour or a font that isn't listed here:
- Colours: #0F172A, #22C55E, #FFFFFF
- Logo files: public/logo.svg, public/logo-dark.svg
- Fonts: Inter for text, JetBrains Mono for code
If there is no brand yet, write: None yet. Make one with a design tool, then record its
colours, logo files and fonts here.
-->

## Off-limits

(to fill in): what Sureship and its agents must never touch

<!--
Files, folders, branches and actions that are never changed by an agent:
"Never commit `.env` files, keys or build output (`dist/`, `app.css`). Never edit a shipped
migration. Never commit to `main` directly. Never weaken or delete a test or a CI guard to
make a change pass."
-->

## Rules

Sureship's reviewer reads these on every pull request, after its generic checks (tests,
security, whether the change does what it says). They are the rules that are true for this
codebase and that a newcomer would get wrong.

<!--
Write each rule as one list item in three parts:
- **The rule**, said plainly. **Why:** what goes wrong when it's broken, so a reviewer can
  judge a case the rule didn't foresee. **See:** the file that shows the right way, or the
  check that enforces it.

Group rules under ### headings by area (Money, Data, Security, Process...). Start with the
rules that have already cost you something. `sureship retro` adds rules that review keeps
finding, under "Rules from lessons" below, once a person accepts them.

Example:
### Money
- **Amounts are integers in minor units (cents).** Why: a float on a price field rounds,
  and the error reaches invoices. See: `src/money.ts`.
-->

## Paths that need a person's sign-off

The `risk.humanSignoff` list in .sureship/config.json names them. Changes there merge
only after a person approves the pull request on its latest commit.

<!--
List them here too, with why each one needs a person, so the reviewer and the team read
the same list: payments, login and sessions, permissions, and database migrations are
the usual ones.
-->
