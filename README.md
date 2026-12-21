<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/sureship-lockup-dark.svg">
    <img src="docs/assets/sureship-lockup-light.svg" alt="Sureship" width="300">
  </picture>
</p>

<p align="center"><strong>Ship only what's proven.</strong></p>

<p align="center">
  <a href="https://agenticmind-sh.github.io/sureship">Docs</a> ·
  <a href="LICENSE">Apache 2.0</a>
</p>

> **Status: 0.1, not released yet.** The code for the first release is here and tested.
> It is not on npm or tagged yet, so the install commands below work once 0.1 is released.

Sureship is an open-source delivery workflow for coding agents. Version 0.1 does one thing
well: it reviews the pull requests you already write and refuses to merge one until the
evidence says it is ready.

- **Enforced by default.** A `sureship/verdict` check blocks the merge until a clean review
  exists for the pull request's exact head commit. Warn-only and off modes exist when you
  need them, and one pull request can skip the check with a label and a stated reason.
- **An independent reviewer.** The review runs in a fresh subagent that sees the code and the
  spec, not the author's reasoning. Every finding cites a file, a line and how to reproduce it.
- **Skipped is never green.** Your own build and test commands run on the reviewed commit,
  and a required gate that didn't run blocks the merge.
- **A review can't be faked.** Every verdict is signed with the reviewer's key, so pasting a
  clean verdict or editing a real one by hand doesn't pass the check.
- **A merge gate in code, not in a prompt.** `merge` re-checks everything on GitHub and merges
  pinned to the reviewed commit, or refuses.

## How it works

```
your pull request
      │
      ▼
/sureship:review 42 ──► gates on the head commit ──► fresh reviewer ──► signed verdict comment
                                                                         │
      GitHub Action reads it ◄──────────────────────────────────────────┘
      │
      ▼
sureship/verdict status: ✅ or ❌   (required in branch protection)
      │
      ▼
/sureship:merge 42 ──► re-checks verdict, gates, approvals, CI, head commit ──► merge
```

A new push makes the old verdict out of date, and the check goes red until the new commits
are reviewed. Changes to sensitive paths (migrations, login, payments by default) also need an
approving review on the latest commit from a person who can write to the repo.

## Quick start

In Claude Code:

```
/plugin marketplace add agenticmind-sh/sureship
/plugin install sureship@sureship
/sureship:init
```

`init` asks nothing. It detects your stack (Node, Go, Rust, Python, Java, Ruby), at the top of
the repo and in the folders one level down, such as an app in `web/`, and writes:

| File | What it is |
|---|---|
| `.sureship/config.json` | Mode, guarded branches, gates, sensitive paths |
| `.sureship/rules.md` | The house rules (stack, naming, folders, migrations, brand, off-limits), confirmed by a person, then your project's own review rules, read on every review. `sureship rules template` prints the template |
| `.sureship/.gitignore` | Keeps the local progress cache out of git |
| `.github/workflows/sureship.yml` | Publishes the `sureship/verdict` check |

Make the reviewer's signing key with `npx sureship keys new`. It keeps the private key on your
machine and adds the public key to the settings. Commit the files, merge them, then make
`sureship/verdict` a required status check in **Settings > Branches**, and run
`/sureship:doctor` to check the setup. Then:

```
/sureship:review 42
/sureship:merge 42
/sureship:status
```

`status` shows every piece of work, its stage and what it waits on. After a merge,
`/sureship:retro 42` turns what the review found into lessons that later reviews of the same
files read. Before a release, `/sureship:qa v1.3.0` writes a QA checklist of everything merged
since that tag, with what to test and how, grouped by area. A deploy pipeline runs
`npx sureship verify-deploy "$GITHUB_SHA" --branch main` first, so only a reviewed merge ships
([example](examples/deploy.yml)).

The same steps work from a terminal with `npx sureship <command>`; run `npx sureship --help`.

### Optional: Cloudflare's security audit

Sureship can run Cloudflare's [security-audit skill](https://github.com/cloudflare/security-audit-skill)
on every review and block a pull request with an open high or critical finding. Install the skill
yourself by copying its `skills/security-audit` folder to `~/.claude/skills/security-audit`;
`sureship doctor` checks it. See [Security audit](docs/how-it-works.md#security-audit-with-cloudflares-skill).

## Learn more

- [Getting started](docs/getting-started.md)
- [The three-minute demo](docs/demo.md), with its project in [examples/demo-dates](examples/demo-dates)
- [Commands](docs/commands.md)
- [Settings reference](docs/config.md)
- [Writing your project's rules](docs/rules.md)
- [How the check works, and its trust model](docs/how-it-works.md)
- [Evals](docs/evals.md): the stage chain on three projects of different sizes (`npm run evals`)

## What's next

0.2 is complete in the code: `status`, work items, lessons, `doctor`, the QA checklist and the
deploy check. 0.3 adds
`spec`, the clash check, `build` and `fix` (in the code now), and review against the spec with the drift check.
`/sureship:investigate` finds a bug's root cause from evidence the developer gives, without
production access, and hands it to a fix or a spec. 0.4 builds a program phase by phase with
`/sureship:program`: one pull request per phase, a pause after too many review rounds, and exit
gates a person signs off. `/sureship:polish` does screen work with a before and an after
screenshot of every screen, and checks the colours and fonts it adds against the brand. See the
[changelog](CHANGELOG.md).

## Licence

Apache 2.0. See [LICENSE](LICENSE).
