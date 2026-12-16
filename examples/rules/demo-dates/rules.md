# Rules for this project

Not confirmed yet: a person reads the sections below and runs `sureship rules confirm` in a terminal.

Every Sureship stage reads this file. The six house-rule sections below say how this project
is built. A person confirms them with `sureship rules confirm`; editing any of them makes
them unconfirmed again, and new work (the idea stage) waits until they are confirmed.

## Stack

- JavaScript (ES modules) on Node 20 or newer, with no dependencies and no build step.
- The web page is served by `node:http` in `src/server.js`; there is no framework.
- No database: the orders and the shop's time zone are read from `data/orders.json`.
- Runs on: a developer's machine with `npm start`; it is a demo and is not deployed.
- CI: none yet. `npm test` (Node's own test runner) is the gate and runs locally.
- Track: Lite (a side project).

## Naming

- Files are lower case with dashes: `src/format.js`, `test/format.test.js`.
- Functions are camelCase verbs or nouns that say what they return: `formatPlacedAt`,
  `orderRows`.
- Test files live in `test/` and end in `.test.js`; a test is named for what it checks, such
  as `format.test.js` or `placed.test.js`.

## Folders

- `src/`: the code. `format.js` turns values into text, `orders.js` reads the data,
  `server.js` serves the page. Only `server.js` knows about HTTP.
- `data/`: the sample orders and the shop's settings, as JSON.
- `test/`: the tests, run by `npm test`. `server.js` has none yet; its page is checked by hand.

## Migrations

None: the project has no database. A change to the shape of `data/orders.json` updates every
reader in `src/` and its tests in the same pull request.

## Brand

None yet. Make one with a design tool, then record its colours, logo files and fonts here.

## Off-limits

- Never add a dependency to `package.json`: the demo must run with nothing installed.
- Never edit `data/orders.json` to make a test pass; tests build the data they need.
- After the setup commit, never commit to `main` directly: every change goes through a pull
  request. Never weaken or delete a test to make a change pass.

## Rules

Sureship's reviewer reads these on every pull request, after its generic checks (tests,
security, whether the change does what it says). They are the rules that are true for this
codebase and that a newcomer would get wrong.

### Dates and times

- **Show a time in the shop's time zone, never in UTC or the server's zone.** Why: the server
  and the shop are in different places, so a UTC time puts an order on the wrong day. See:
  the `timeZone` setting in `data/orders.json`, passed to `formatPlacedAt`.
- **A test for a time uses a moment near midnight in the shop's zone.** Why: a time in the
  middle of the day hides an off-by-a-day bug. See: `test/format.test.js`.

### Pages

- **Every value written into the page goes through `escape`.** Why: a customer's name is
  free text, and an unescaped `<` turns it into markup. See: `src/server.js`.

## Paths that need a person's sign-off

The `risk.humanSignoff` list in .sureship/config.json names them. Changes there merge
only after a person approves the pull request on its latest commit.

- `data/**`: the shop's settings live there, and a wrong time zone changes every date shown.

```json
{ "risk": { "humanSignoff": ["data/**"] } }
```
