---
title: Evals
---

# Evals

The evals run Sureship's real stage chain on three projects of different sizes, from the
first `init` to the deploy check. Each step runs the command-line tool as a separate process,
the way an agent or a person runs it, and checks what it printed, how it exited and what it
left behind. Every stage is run once where it should pass and at least once where it should
refuse.

## Run them

```
npm run evals              # all three projects
node evals/run.js small    # one project: small, medium or large
node evals/run.js all --json
node evals/run.js large --keep
```

The run prints one line per expectation, with `pass` or `FAIL` and the reason, then the time
each project took, its slowest commands, and how many times each command was seen passing and
refusing. It exits 1 when any expectation fails. A refusal counts only when its output says what it
should, and never when it holds a stack trace: the evals set `SURESHIP_DEBUG=1`, so a bug in
Sureship prints its stack instead of passing for a refusal. `--keep` leaves the temp folder in place, so
you can look at the project, its bare origin and the work it did.

`npm test` runs them too: `test/evals.test.js` runs the three projects side by side and fails
when any expectation fails, when a project takes longer than 90 seconds, or when a command the
evals drive is never seen refusing.

The evals need Node 20 or newer and git 2.38 or newer. They need no network and install nothing. Each
project is made fresh in a temp folder on every run, and so is its home folder: the reviewer
signing key is made there at run time, so your own key and settings are never read.

## The three projects

**small** is a copy of `examples/demo-dates`, a small JavaScript order list with a time-zone
bug. It runs onboarding, then two fixes on the review-only path. The first fix goes through
every refusal on the way to a merge: `fix open` with nothing built and with uncommitted
changes, a merge with no review, a failing test gate under a clean verdict, a push after the
review, and a review that asks for changes. The second fix repeats the first fix's mistake, so
`retro` turns it into a draft rule, which a person accepts. It also checks the deploy check
on a merged commit and on a commit pushed straight to main.

**medium** is generated: a Node and TypeScript order service of about a hundred files, with
modules under `src/`, tests, twelve SQL migrations, an auth folder and a payments folder. Its
team already has a rule file with a code block that never closes, so `init` refuses until a
person closes it. A bug is investigated from evidence: the report first holds a database URL
with a password in it, pasted from a log, and `investigate check` and `investigate done`
refuse it. Once it is redacted and committed, `investigate hand` starts the fix. The fix
first edits `config/production.json`, which the house rules put off-limits, so the review asks
for changes. Then, because payments is a sensitive path, the check stays red after a clean
review, until someone who can write to the repository approves the reviewed commit. An
approval from someone who can only read, and one on an older commit, are checked not to count.
It ends with `retro`, a lesson file broken by hand that `lessons check` and `retro` refuse, and
the deploy check.

**large** is generated: a pnpm workspace of about 3,600 files, with three apps, four packages,
a Go service with its own `go.mod`, and 106 SQL migrations. It runs the full path for one
feature: the concept, its confirmation, the spec, the claims check, the build, the drift
check, the review and the merge. A teammate's open pull request already claims migration 0107,
so the claims check refuses until the spec takes 0108. The build first changes a file the spec
doesn't name, so `drift` refuses and `review submit` refuses a "ship" verdict, because the
drift is a major finding. A "ship" verdict with failing verification rows is refused too. The
migration and the billing package are sensitive paths, so the merge waits for a person. Every
command must finish within 30 seconds on a project this size.

Each project runs in about 10 to 25 seconds. The three take about 50 seconds one after the
other, and about 25 side by side.

## What stands in for what

- **GitHub** is a small REST server on 127.0.0.1, reached through `GITHUB_API_URL` with a
  dummy token. A bare git repository is the project's origin, and the server answers from it:
  pull requests, their files and commits, comments, reviews, statuses, branch protection,
  file contents, trees and comparisons. It implements only the endpoints the commands use,
  and every run checks that nothing asked for any other.
- **The GitHub workflow** is `src/action.js`, run with a pull request event file, as GitHub
  runs it. Its `sureship/verdict` status is what the evals read as the check.
- **The model reviewer** is a scripted reviewer. It reads the context `review prepare` wrote
  and the diff, applies a fixed list of rules (each one a mistake the eval planted), and
  writes a verdict. `review submit` checks, signs and posts that verdict exactly as it does a
  real one.
- **The person at a terminal.** `rules confirm` and `concept confirm` refuse to run from a
  script, and the evals check that. Then they call the function the command runs, with the
  typed answers, and label that step as standing in for the person. Approving a pull request
  and making `sureship/verdict` a required check are done in the fake GitHub and labelled the
  same way.

## What they don't prove

- They don't test the model reviewer. The scripted reviewer finds only what it was told to
  look for. Whether the real reviewer finds a planted mistake is a separate question.
- They don't test the real GitHub API. The fake follows the documented responses for the
  endpoints the commands use, but GitHub's own limits, permissions, paging past one page and
  timing are not exercised.
- The fake GitHub works out whether a pull request merges cleanly, but always reports its
  merge state as clean (never blocked or behind), and its merge doesn't check required
  status checks. Sureship's own refusals are what the evals test; GitHub's branch
  rules on top of them are not.
- Nothing is installed, so commands that need a compiler or a package manager can't run. On
  medium and large a person replaces the gates `init` found (`npm run typecheck`,
  `npm run build`, `pnpm test`) with a test command that runs on plain Node, as getting
  started tells a person to check the gates.
- The Off-limits house rule is enforced only by the reviewer, which reads it from the rules
  file. No command refuses a change to an off-limits path by itself.
- `init` looks for stacks at the top of the repository and one folder down, never deeper. The
  large project's Go service has its own `go.mod` in `services/billing-go/`, two levels down,
  so it gets no Go gate, and its database and frameworks, declared in the apps' own
  `package.json` files, are not listed.
- The full path ends in a QA stage that this version doesn't have yet, so status shows the
  large project's feature at QA after the merge.
- Three generated projects are not every project. They show the chain works end to end at
  three sizes, not that every layout, language or history is handled. The plan asks for a
  run on at least three real projects before announcing, and that is still to do.
