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

## 2. Set up the repo

Run `/sureship:init`, or `npx sureship init`. It detects your build and test commands and
writes four files. It never overwrites an existing file unless you pass `--force`, and
`--dry-run` shows what it would do.

Check the gates in `.sureship/config.json`. These are the commands that must pass on the
reviewed commit before a merge. Then commit the files and merge them into your main branch.

Want to try it without blocking anyone? Use `init --mode warn`. The check then reports
problems but stays green.

## 3. Require the check

In GitHub, open **Settings > Branches**, edit the rule for your main branch, turn on
**Require status checks to pass** and add `sureship/verdict`. Until you do, the check reports
but doesn't block.

## 4. Review a pull request

```
/sureship:review 42
```

Sureship checks out the head commit, runs the gates, has a fresh reviewer read the diff and
your rules, and posts one review comment with a verdict for that exact commit. The check turns
green when the verdict is clean and every required gate passed.

## 5. Ship it

```
/sureship:ship 42
```

`ship` checks everything again from GitHub and merges pinned to the reviewed commit. If
anything changed since the review, it refuses and says why.

## Skipping one pull request

Sometimes a person needs to merge without a review, such as a hotfix during an outage. Add the
`sureship:skip` label and a line in the pull request description:

```
Sureship-Skip-Reason: hotfix for the checkout outage, reviewed on a call with Sam
```

The check passes and shows the reason. `ship` still refuses: a skipped pull request is merged
by a person. A repo can turn skipping off with `"skip": { "allowed": false }`.
