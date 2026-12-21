---
title: Getting started
---

# Getting started

Sureship 0.1 reviews pull requests and guards the merge. It works on any repo on GitHub.

## 1. Install the plugin

In Claude Code:

```
/plugin marketplace add agenticmind-sh/sureship
/plugin install sureship@sureship
```

Without Claude Code, the command-line tool does the same steps: `npx sureship --help`.
Sureship needs Node 20 or newer, and a GitHub token from `gh auth login`, `GITHUB_TOKEN` or
`GH_TOKEN`. It talks to GitHub through the REST API only.
Behind a web proxy, set `HTTPS_PROXY` (and `NO_PROXY` for hosts to reach directly) as usual:
on Node 22.21 or newer, or Node 24 or newer, Sureship sends its GitHub calls through it. An
older Node can't, and a failed call says so. Your gates still run with the environment you
gave, and `NODE_USE_ENV_PROXY=0` keeps Sureship off the proxy. The GitHub Action runs on
GitHub's runners without a proxy; on a self-hosted runner behind one, set
`NODE_USE_ENV_PROXY: 1` in the workflow's `env`.

## 2. Set up the repo

Run `/sureship:init`, or `npx sureship init`. It detects your build and test commands and
writes four files. It never overwrites an existing file unless you pass `--force`, and
`--dry-run` shows what it would do.

Check the gates in `.sureship/config.json`. These are the commands that must pass on the
reviewed commit before a merge. Then commit the files and merge them into your main branch.

`init` looks for projects at the top of the repository and in the folders one level down. A
project in a folder, such as a TypeScript app in `web/` beside a Go service at the top, gets
gates of its own: they run inside that folder, their names start with its name (`web-lint`),
and they run only when a file under it changes (`"paths": ["web/**"]`). Like the gates at the
top, a folder's gates install nothing: they run on a checkout whose dependencies are set up.
A `Gemfile` in a folder gets `bundle exec rake test` only when the folder has a `Rakefile`,
since a folder's `Gemfile` is often only for a tool such as CocoaPods or fastlane. Likewise a
Python folder gets `pytest` only when it shows signs of tests (a `tests/` or `test/` folder, a
`test_*.py` or `*_test.py` file, `conftest.py`, `pytest.ini`, a `[pytest]` section in
`tox.ini`, `[tool:pytest]` in `setup.cfg` or `[tool.pytest...]` in `pyproject.toml`), since
pytest fails when it finds no tests and a `requirements.txt` in `scripts/` often has none. A
Python folder without a `uv.lock` or `poetry.lock` of its own, in a repository whose top has
one, runs pytest with `uv run` or `poetry run` like the top does when that reaches the top's
environment: the folder has no `pyproject.toml` of its own, or it is a member of the top's uv
workspace. A change to that lock file runs its gate too. A folder with its own
`pyproject.toml` and no lock is a separate project to Poetry and to a plain uv project, so it
gets no gate: add one that fits how you install it.

It never looks deeper than one level, and it skips these folders:

- dependency, build, docs, example and test-only folders: `node_modules`, `vendor`, `dist`,
  `build`, `target`, `third_party`, `testdata`, `fixtures`, `examples`, `docs`, `e2e`,
  `test`, `tests`, `__tests__`, `cypress` and `playwright`;
- the platform folders of a mobile or desktop app: `android`, `ios`, `macos`, `windows` and
  `linux`. In a Flutter or React Native repo they build the app around the code at the top
  and need an Android SDK or Xcode, so a gate there would fail on most review machines;
- folders whose name starts with a dot or `_`, which are left out on purpose, and folders
  whose name has a space or a symbol other than `.`, `_` and `-` in it, because such a name
  isn't safe in a gate's command;
- in a git repository, folders and files that git ignores, such as a scratch clone or a
  generated Gradle wrapper. Only files git tracks, or new files it doesn't ignore, count;
- a project the top's own build already covers: a crate in the top's Cargo workspace, or a
  module the top's `settings.gradle` includes or its `pom.xml` lists under `<modules>`.

It stops after eight folders. `init` prints which folders past the eighth, and which folders
with a project in them that it skipped for their name, got no gates, so you can add gates for
them by hand.

If the top of your repository is a workspace whose scripts already run in every package, such
as `"test": "pnpm -r test"`, the packages in its folders get gates of their own as well, and
their tests run twice. Remove the gates you don't want from `.sureship/config.json`.

### The house rules

`.sureship/rules.md` starts with six house-rule sections that every stage reads: **Stack**,
**Naming**, **Folders**, **Migrations**, **Brand** and **Off-limits**. Reviews work without
them, but new work (the idea stage) waits until a person has filled them in and confirmed them.

- **A new project:** `npx sureship init --new` asks up to ten questions in a terminal, each
  with a recommended answer (press Enter to take it). A team product or a large system gets a
  few more. It writes the house rules from your answers and a first concept in
  `.sureship/work/<name>/concept.md`. `/sureship:init` asks the same questions in chat.
- **A project with code:** `npx sureship init --from-code` drafts the house rules from what is
  there: the stack, its tools and versions, how files and code are named, the folders, the
  migrations, the CI and the brand files (colours, logo files, fonts). It leaves a
  `(to fill in)` line where only you can answer, such as what Sureship must never touch.
- **No brand yet:** the Brand section says so. Make one with a design tool, then record its
  colours, logo files and fonts there.

To write the file yourself, start from `npx sureship rules template`, which shows what goes in
each section. [Writing your project's rules](rules.md) covers the review rules too.

`init` never replaces an existing rule file: it adds the house-rule sections it is missing
and keeps every other line, so a rule file from 0.2 keeps its review rules.

Then read the house rules and confirm them yourself, in a terminal:

```
npx sureship rules check     # what is missing, if anything
npx sureship rules confirm   # asks you to type your name
```

`rules confirm` writes a `Confirmed by <name> on <date>` line with a digest of the six
sections. Editing any of them makes the rules unconfirmed again; adding a review rule doesn't.
It refuses to run from a plain script, CI or Claude Code's shell, so an agent drafts the rules
and you confirm them. The line is a record a person writes, not a proof: someone who can edit
the file could write it by hand.

Make the reviewer's signing key, on the machine or in the environment that runs reviews:

```
npx sureship keys new
```

It keeps the private key in `~/.config/sureship/signing-key.pem` and adds the public key to
`.sureship/config.json`. Only verdicts signed with that key count, so a review can't be faked
by pasting or editing a comment. Never commit the private key. A cloud agent can read it from
a `SURESHIP_SIGNING_KEY` secret instead. See
[Keeping the key safe](how-it-works.md#keeping-the-key-safe).

Want to try it without blocking anyone? Use `init --mode warn`. The check then reports
problems but stays green.

## 3. Require the check

In GitHub, open **Settings > Branches**, edit the rule for your main branch, turn on
**Require status checks to pass** and add `sureship/verdict`. Until you do, the check reports
but doesn't block.

GitHub offers branch protection and rulesets for private repositories only on paid plans
(Pro, Team or Enterprise). On a private repository on the free plan the check can't be
required, so it reports but never blocks, and only `sureship merge` checks the verdict.
`doctor` says so.

Then check the whole setup:

```
/sureship:doctor
```

`doctor` checks the settings, the reviewer key, the workflow, and that `sureship/verdict` is
required on each guarded branch, including the copies of the settings and workflow on that
branch, since the check goes by those. Each problem comes with its reason and the fix. It
changes nothing. It exits 1 when there is a problem, and 2 when it found none but could not
confirm on GitHub that the check is required (no token, or no access to the branch rules).

Doctor sees which checks branch protection and rulesets require, and warns when branch
protection leaves admins out. It can't see a ruleset's bypass list, so check in
Settings > Rules that nobody who merges is on it. A checkout step in the workflow is a
warning, and a problem when it checks out the pull request's code.

## 4. Review a pull request

```
/sureship:review 42
```

Sureship checks out the head commit, runs the gates, has a fresh reviewer read the diff and
your rules, and posts one review comment with a verdict for that exact commit, signed with your
reviewer key. The check turns
green when the verdict is clean and every required gate passed.

## 5. Merge it

```
/sureship:merge 42
```

`merge` checks everything again from GitHub and merges pinned to the reviewed commit. If
anything changed since the review, it refuses and says why.

## 6. See where everything stands

```
/sureship:status
```

`status` lists every piece of work, the stage it's at and what it waits on, such as "a signed
review of 1a2b3c4" or "`sureship merge 42`". It checks each pull request on GitHub first, so you
pick up where you left off after a break. To track a piece of work by name before it has a
pull request, start it with `npx sureship work new date-format --title "Show dates in local
time"`, commit `.sureship/work/date-format/`, and link it once the pull request exists with
`npx sureship work link date-format 42`.

## 7. Learn from the review

```
/sureship:retro 42
```

`retro` turns what the review found into lessons in `.sureship/lessons/`, one file per area.
Later reviews of the same files read them, so the same mistake gets caught. When a mistake
shows up on a second pull request, it becomes a draft rule, and you decide whether it joins the
review rules: `npx sureship retro accept <topic>` or `npx sureship retro reject <topic>`.

## 8. Check a release

```
/sureship:qa v1.3.0
```

`qa` writes `.sureship/releases/<version>/qa.md`: every pull request merged since the tag, one
box each, grouped by area, with the test steps from its description and a "Check again" box
for each lesson it touches. Commits pushed without a pull request get their own section. The
version comes from `package.json`, or give it with `--version`. Write a "How to test" section
in pull request descriptions and it lands in the checklist as written; for one without, the
skill suggests steps from the change.

## 9. Deploy only what was reviewed

Add one step to your deploy pipeline, before the step that ships:

```
npx sureship verify-deploy "$GITHUB_SHA" --branch "$GITHUB_REF_NAME"
```

It exits 0 only when the commit is on a branch Sureship guards and a pull request merged it
there through a signed, clean review posted before the merge. A commit pushed straight to the
branch, a merge with the skip label, or a commit that isn't the one the pull request merged
as stops the deploy, with the reason. In GitHub Actions the commit and branch default to the
run's. It reads everything from GitHub with a token that can read the repo, so it needs no
checkout. To trust only your own reviewer keys whatever the settings say, put their public
keys in the `SURESHIP_DEPLOY_KEYS` secret of the deploy job. [examples/deploy.yml](https://github.com/agenticmind-sh/sureship/blob/main/examples/deploy.yml)
is a whole workflow to copy from.

## Skipping one pull request

Sometimes a person needs to merge without a review, such as a hotfix during an outage. Add the
`sureship:skip` label and a line in the pull request description:

```
Sureship-Skip-Reason: hotfix for the checkout outage, reviewed on a call with Sam
```

The check passes and shows the reason. `merge` still refuses: a skipped pull request is merged
by a person. A repo can turn skipping off with `"skip": { "allowed": false }`.
