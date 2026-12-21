# Changelog

## 0.1.0 (2026-12-21)

- `risk.authorSignoff` (off by default) lets a repo one person owns sign off a sensitive path
  or a plan change when that person opened the pull request, as happens when a coding agent
  works under the owner's account: GitHub doesn't let an author approve their own pull request,
  so nobody could sign off. The author, an admin of the repo, adds a review on the head commit
  whose first line is `Sureship-Owner-Signoff: <what they checked>`, and the status, `merge` and
  `verify-deploy` say it was signed off by the author alone. `doctor` warns when it is on and
  more than one person can write to the repo, or the workflow doesn't run on edited reviews.
  The workflow `init` writes now also runs when a review is edited, so taking a sign-off back updates the check (add `edited` to the
  `pull_request_review` types in an existing workflow). Found in the first trial on a real
  repo.
- The CLI works behind a web proxy. Node's fetch ignores `HTTPS_PROXY` unless it starts with
  `NODE_USE_ENV_PROXY=1`, so every GitHub call failed or hung; the CLI now starts itself with it
  when a proxy is set (Node 22.21+ or 24+), and on an older Node a failed GitHub call names the
  proxy and the Node version that can use it. Gates keep the person's own environment, a
  signal sent to the CLI reaches the restarted one, and `NODE_USE_ENV_PROXY=0` opts out. Found
  in the first trial on a real repo.
- `init --from-code` leaves test files out of the Brand section: test, fixture, snapshot and
  Storybook folders (`tests/`, `e2e/`, `__fixtures__/`, `testdata/`, Xcode `…Tests/`,
  `androidTest/` and the like) and files named `*.test.*`, `*.spec.*`, `*.stories.*`,
  `*.story.*`, `*.fixture.*` or `*.mock.*`. `stories/`, `examples/`, `samples/`, `demo/`,
  `mocks/` and `specs/` may be product code, so they are kept but read last. Colours come from
  token files (`tokens.css`, `_variables.scss`, a `theme/` folder) and `tailwind.config.*`
  first, then global stylesheets, then the rest. `globals.css` and `application.css` count as
  global anywhere, also in a monorepo's `apps/web/` or `packages/ui/`; other entry names
  (`index`, `app`, `main`, `base`, `root`, `styles`) only at a package's top level or in a
  styles folder such as `src/` or `assets/stylesheets/`, so `components/Avatar/index.css` is not.
  Found in the first trial on a real repo, where test fixtures showed up as the logo.
- `init` also finds projects in the folders one level down, such as a pnpm TypeScript app in
  `web/` beside a Go service at the top, and writes gates that run inside that folder, are
  named after it (`web-lint`) and run only when a file under it changes (`web/**`). Before, it
  looked only at the top, so the first trial on a real repository got Go gates and none for the
  app that held most of its code. Dependency, build, docs, example and test-only folders such
  as `node_modules` and `e2e`, the `android`, `ios`, `macos`, `windows` and `linux` folders of
  a mobile or desktop app, and, in a git repository, folders and files git ignores are
  skipped. A Python folder gets `pytest` only when it has tests; it runs with the top's `uv run` or
  `poetry run` when that reaches the top's environment (no `pyproject.toml` of its own, or a
  uv workspace member), and gets no gate when it is a separate project without a lock. At most eight folders get gates;
  `init` names the folders past the eighth and those it skipped for their name.
- `sureship doctor` says plainly when a private repository's GitHub plan has no branch
  protection or rulesets, so `sureship/verdict` can't be required and only `sureship merge`
  checks the verdict, instead of asking you to check Settings > Rules. Found in the first trial
  on a real repo.
- `sureship init --action-ref <ref>` pins the workflow to another tag or commit of Sureship,
  such as a commit before a release is tagged. Found in the first trial on a real repo, where
  the workflow had to be edited by hand because `v0.1` doesn't exist yet.
- `examples/rules/field-service` is a third filled-in rule file, for a larger made-up
  product on the Program track (an API, a dashboard, a mobile app, background jobs and many
  companies in one database). `sureship rules template --example field-service` prints it.
- **Docs and proof.** The docs site gains a Commands page (what `sureship --help` prints), the
  three-minute demo script, and an Evals page. `examples/demo-dates` is the demo's project, an
  order list whose dates show in UTC, and `examples/rules/` has filled-in rule files
  (`sureship rules template --list`). `npm run evals` runs the whole stage chain, from `init`
  to the deploy check, on three projects of different sizes, each stage once passing and once
  refusing, against a local stand-in for GitHub; `npm test` runs it too. A test keeps every
  link in the docs and examples pointing at a file and heading that exist.
- `sureship status` says what a reviewed pull request still waits on before the merge, such as
  a person's approval on a sensitive path, going by the base branch's settings as `merge`
  does, instead of only `sureship merge`.
- `sureship gates` with no `--pr` says plainly when the clone has no copy of the base branch to
  compare with (run `git fetch origin main`, or pass `--base`), or when a shallow clone lacks
  the commit both share (`git fetch --unshallow`), instead of a raw git error. `--base` is in
  the help, and `--pr` with `--base` is refused.
- `SURESHIP_DEBUG=1` prints the stack of an error that is a bug in Sureship itself (a
  TypeError, ReferenceError or RangeError), for a bug report. The evals set it, so a crash
  never passes for a refusal.
- `sureship rules check` and `init` list every house-rule line left to fill in, not only the
  first one in each section.

- **Rule-file template.** `sureship rules template` prints the template for a project's rule
  file, with what goes in each house-rule section and how to write a review rule (the rule,
  why, and where to look). `--out <file>` writes it to a new file and never over one;
  `--list` and `--example <name>` show the filled-in examples. `sureship rules check` now notes
  each review rule that gives no reason; the note never stops work. New docs page: Writing
  your project's rules.

- **Polish.** Screen work with before and after screenshots, checked against the brand.
  `sureship polish start <name> --screen <screen>[=<where>]` starts screen work as a fix
  (`polish screens` names the screens of a spec'd build). `sureship polish shot <name> <screen>
  --before|--after <image>` records each shot with its git blob and the commit it shows: a
  before shot of the base's code, an after shot of the committed change. `sureship polish
  check` passes when every screen has both shots and every colour and font the change adds is
  in the Brand section of the confirmed house rules on the base (or marked
  `sureship-brand-ok: <why>`). `fix open` and `build open` refuse until it passes and put the
  shots in the pull request body, and the `sureship/verdict` check, `sureship merge` and the
  deploy check run it again. The `/sureship:polish` skill runs the loop, and review prepare
  gives the reviewer the shots.

- **Programs.** Work bigger than one pull request is built phase by phase.
  `sureship program build <name>` starts the next phase on `sureship/<name>/<phase>` once the
  phase before is merged, and its pull request carries only that phase's paths and rows.
  `sureship program next <name>` says what the program needs now (build, open, review, fix,
  merge, pull, a pause for a person, or done) and exits 2 when it waits on a person. After
  `review.maxRounds` rounds of changes the program pauses with what keeps failing, and the
  check and `sureship merge` refuse the phase, until a teammate adds `Sureship-Continue: <why>`
  to a review. A task whose gate is
  `sign-off: <what>` blocks the check and the merge until a teammate adds
  `Sureship-Signoff T<n>: <what they checked>` to a review on the head commit. The
  `/sureship:program` skill runs the loop. `build start` refuses a program and points to
  `program build`.

- **Investigations.** `sureship investigate start <name>` writes a root-cause report in
  `.sureship/investigations/`, `investigate done` marks the cause found only when it rests on
  evidence (every request answered or skipped, one hypothesis confirmed and none open, a place
  in the code that exists), and `investigate hand` starts a fix or a spec from it, linked in
  the work item and the pull request. The `/sureship:investigate` skill asks the developer for
  exact evidence one request at a time, with no production access.
- **Security audit with Cloudflare's skill.** `/sureship:review` runs Cloudflare's
  security-audit skill (installed by you, not shipped) on the diff, and
  `review submit --security <result.json>` adds its findings to the verdict. An open high or
  critical finding blocks the check until a teammate accepts it with a
  `Sureship-Accept S1-3fa9c2: <reason>` line in a review on the head commit. `sureship audit
  <final.json> --version <v>` records a full audit before a release, with counts and ids only.
  `doctor` checks the skill is installed. New setting `review.securityAudit` (`advise` by
  default). Existing projects get `advise`: a review with no audit shows a note and still passes.
- **Review against the spec, and the drift check.** For a pull request built from a spec,
  `sureship review prepare` adds the spec and its verification rows to the context, and the
  verdict gains a `verification` section with one pass or fail per row. `sureship drift <pr>`
  turns a changed path the spec doesn't name, and a named path that is gone, into findings.
  The `sureship/verdict` check fails such a pull request with a missing or failed row, or any
  drift finding, and so do `sureship merge` and the deploy check. A pull request that changes
  a plan the base already has (spec, phases or concept), or a spec'd item's records outside
  its build's pull request, needs an approving review from a teammate; new setting
  `review.planSignoff`. Test files a task's gate names may change. `review submit` carries the
  drift findings into the verdict. `--json` prints `driftSchema`.
- A program numbers its verification rows across its phases: `spec check` and the drift check
  refuse a row id one phase reuses from another. A program already merged with repeated ids
  fails its build's check until the rows are renumbered (a plan change, so a teammate approves).
- A blank line inside a spec's Verification table is refused, as the docs said; it wasn't.
- A person's sign-off (sensitive paths, a change to the plan) counts only from someone who can
  write to the repo. A pull request whose file list GitHub cuts short fails the check.
- **The build.** `sureship build start <name>` runs the spec check and the clash check again
  and refuses unless both pass, then makes branch `sureship/<name>` in its own worktree and
  records the build. `sureship build stop <name>` records a contradiction between the code and
  the spec (file, symbol, expected, actual), and the build waits until the spec is fixed.
  `sureship build open <name>` pushes the branch and opens the pull request, its body carrying
  the spec's verification table. Contradiction reports are committed and can't be
  taken back by deleting the file. On a path with a build stage, `sureship work link` and
  `work new --pr` refuse: the pull request comes from the build. New skill `/sureship:build`; new setting `worktrees`.
- **Fixes.** `sureship fix start <name>` and `fix open <name>` handle a small change with no
  spec on the review-only path, refused past 10 files or 400 changed lines. New skill
  `/sureship:fix`.
- A spec's claims refuse a folder (`- File: src/orders/`): claim the files in it.
- **The clash check.** `sureship claims check <name>` compares the spec's claims with the
  specs on the base branch and on every open pull request: a migration number, port or
  feature flag already claimed is refused, and a file shared with an open pull request is a
  warning naming both owners. `--post` tells the other
  pull request in a comment, kept up to date. `--json` prints `claimsSchema`.
- **The spec stage.** `sureship spec new <name>` starts `.sureship/work/<name>/spec.md`,
  anchored at the current commit, once the concept is confirmed; `--program` starts
  `program.md` with one spec per phase in `phases/` for work bigger than one pull request.
  `sureship spec check <name>` refuses a missing or empty section, a code check with no
  finding, anything still undecided, a task with no path or gate, a path that doesn't match
  the code at the anchor commit, a concept invariant that no gate names, and a verification
  row that isn't a full table row. When it passes, it passes the spec stage, tied to the
  exact file and, for a program, every phase. `--json` prints the spec's tasks, gates,
  verification rows and claims in a fixed shape. The new `/sureship:spec` skill writes the
  spec with you from the concept, the house rules, the lessons and the code.
- **The concept and the idea stage.** A work item on the full path starts with
  `.sureship/work/<name>/concept.md`: front matter with its status and nine sections, from the
  problem to what is parked. `sureship concept ready <name>` refuses a missing or empty
  section, an open question in the ledger, and an invariant with no id or no gate, and writes
  `status: ready` when it passes. `sureship concept confirm <name>` is a person's act at a
  terminal: it records who confirmed it, the commit and a digest of the file in
  `confirmation.json`, signed with the reviewer key, and passes the idea stage. Editing a
  confirmed concept makes it unconfirmed again. The new `/sureship:idea` skill writes the
  concept with you, one question at a time, after reading the code.
- `sureship work new <name> --path full` now starts a work item on the full path.

- **Onboarding and the house rules.** The rule file now starts with six house-rule sections
  every stage reads: Stack, Naming, Folders, Migrations, Brand and Off-limits, and a line that
  says which person confirmed them. `sureship init --new` asks up to ten questions for a new
  project (a few more for a team product or a large system), each with a recommended answer,
  and writes the house rules and a first concept; `--answers <file>` takes them from a file
  and `--questions` prints them. `sureship init --from-code` drafts the house rules from the
  code: stack, tools and versions, how files and code are named, folders, migrations, CI and
  brand files. `init` never replaces an existing rule file: it adds the sections it lacks and
  fills the ones that still hold only the placeholder `init` or the template wrote (comments aside). It never replaces a
  work item, even with `--force`, and never writes through a link.
- **`sureship rules check`** passes only when every section is filled in and a person
  confirmed them; **`sureship rules confirm`** asks the person at a terminal and refuses from a
  script, CI or an agent's shell. The confirmation carries a digest of the six sections, so
  editing one makes the rules unconfirmed again. The idea stage refuses to start without them,
  and `doctor` reports them.
- Reading a stage file from the working tree now refuses a path that goes through a linked
  folder, as reading it from a commit already did, and so do every write and read of the rule
  file (init, `rules`, `retro accept`, doctor, the review context).
- `npm test` now runs `test/*.test.js`, so the fixture repositories under `test/fixtures/`
  aren't run as tests.
- **New logo, the forged seal.** A wax seal with an anvil struck into it replaces the
  hull-check mark in the plugin icon, the README and the docs, with a small version for 64 px
  and below.
- **Work items and stages.** Each piece of work can have a folder, `.sureship/work/<name>/`,
  committed with the code, with a `work.json` record (title, path, owner, pull request).
  `sureship work new <name>` makes one and `sureship work link <name> <pr>` ties it to its pull
  request. Progress stays in the local cache, `.sureship/state/<name>.json`.
- **The full chain in the engine.** The state machine now knows every stage (idea, spec,
  build, review, merge, qa) and refuses any stage whose earlier stages aren't done and still
  holding. idea, spec and qa are tied to the exact file that passed their check, build to the
  pull request, and review and merge to the commit, as before. The full and review-plus-QA
  paths still wait for their commands.
- **`sureship status`** (and `/sureship:status`) lists every work item, its stage and what it
  waits on. It updates the cache from GitHub first, or says when it couldn't.
- `review prepare` and `review submit` use the work item that holds the pull request, read at
  the pull request's head commit, and refuse when its earlier stages aren't done. Review
  fetches the head commit if the clone doesn't have it.
- A file stage that passes leaves a committed receipt in `work.json`, so the pass survives a
  fresh clone or a deleted cache.
- **Lessons by area.** `.sureship/lessons/<area>.md` holds dated lessons, each with the paths
  it applies to, what happened and one rule line, and `index.md` lists the areas.
  `sureship lessons match <paths>` lists the lessons for those files, `lessons index` rebuilds
  the index and `lessons check` checks every file. `review prepare` gives the reviewer only
  the lessons for the files the change touches.
- **`sureship retro <pr>`** (and `/sureship:retro`) turns the signed review findings on a pull
  request into lessons. A mistake found on two pull requests becomes a draft rule in
  `drafts.md`, which a person accepts into the review rules with `sureship retro accept
  <topic>` or keeps out with `sureship retro reject <topic>`.
- **`sureship doctor`** (and `/sureship:doctor`) checks the setup and changes nothing: the
  settings, and that the same settings and workflow are on each guarded branch; the reviewer
  keys and this machine's signing key (listed, readable, not readable by other users); the
  workflow (runs the action on `pull_request_target`, can post statuses, checks out no code);
  that `sureship/verdict` is a required check, from branch protection or rulesets; that the
  progress cache is ignored; and that the lessons can be read. Each problem has one plain
  reason and the fix. It exits 1 when there is a problem, and 2 when it found none but could
  not verify on GitHub that the check is required.
- **`sureship verify-deploy <sha> --branch <name>`**, the deploy check. A deploy pipeline runs
  it first: it exits 0 only when the commit is on a guarded branch and a pull request merged it
  there through a signed, clean review posted before the merge, under the settings from before
  the merge and now. It exits 1 with the reason otherwise (a direct push, the skip label, a
  review after the merge). `SURESHIP_DEPLOY_KEYS` pins the reviewer keys the deploy trusts.
  `examples/deploy.yml` shows the step.
- **`sureship qa --since <tag>`** (and `/sureship:qa`) writes the release QA checklist,
  `.sureship/releases/<version>/qa.md`: each pull request merged since the tag, grouped by area,
  with the files it changed, its own test steps and a "Check again" box for each lesson whose
  paths it touches, plus any commit pushed without a pull request. It finds pull requests from
  merge and squash commits, and rebase merges through GitHub, skips a released branch merged
  back, and marks a change reverted in the same release. Suggested steps for pull requests with
  none go in `suggested.json` beside the checklist. It never overwrites a checklist without
  `--force`. `--version` now takes a value for `qa`; `sureship --version` still prints
  Sureship's own.
- Review findings can carry a topic in `tags`. The review skill asks for one, reusing a
  lesson's topic for the same mistake.

## 0.1.0 (unreleased)

First release: review and merge on pull requests you already write.

- **Engine** with its own tests: the stage state machine (review, then merge, on the same
  commit), schemas for the settings, the verdict and gate evidence, the gate runner (retry
  once, flaky runs recorded, secrets redacted) and the merge gate.
- **`init`** detects Node (npm, pnpm, yarn, bun), Go, Rust, Python (uv, poetry, pip),
  Java (Gradle, Maven) and Ruby, and writes the settings, a rule file and the workflow.
- **`review prepare` / `gates` / `review submit`** gather context, run gates on the head
  commit and post a verdict comment that the check can verify.
- **`check`** and the **GitHub Action** publish the `sureship/verdict` status. Settings are read
  from the base branch. Modes: enforce (default), warn, off. Skip one pull request with the
  `sureship:skip` label and a `Sureship-Skip-Reason:` line.
- **`merge`** re-checks the verdict, gates, sign-off, pull request state and CI, then merges
  pinned to the reviewed commit and confirms it.
- **Claude Code plugin** with `init`, `review` and `merge` skills, the `sureship-reviewer`
  subagent and a generic core review checklist.
- **Ready for the Claude plugin directory**: a square plugin icon (`.claude-plugin/icon.png`,
  drawn from the hull-check mark), a marketplace description, and the hosts the plugin reaches.
  The command-line tool moved from `bin/sureship.js` to `src/cli.js`, because claude.ai refuses
  plugins with files in `bin/`; `npx sureship` and the plugin skills work as before.
- **Signed verdicts.** A verdict counts only when it is signed with a reviewer key listed in
  `reviewers.keys` on the base branch (Ed25519). The signature covers the repository, pull
  request, head commit and the whole verdict, so a pasted, edited, copied or replayed verdict
  is ignored, and the status says why. `sureship keys new` and `keys show` manage the key.
  This replaces the account-based `reviewers.trusted`, `allowWriteAccess` and
  `allowPrAuthor`, which are now refused, because anyone with write access can post or edit a
  comment.
- Only the review-only path. Review plus QA and the full flow come later.
