---
title: Settings
---

# Settings reference

Sureship's settings live in `.sureship/config.json`, committed with your code. The GitHub
check always reads them from the pull request's **base branch**, so a pull request can't
turn the check off for itself.

```json
{
  "version": 1,
  "mode": "enforce",
  "path": "review-only",
  "baseBranches": ["main"],
  "mergeMethod": "squash",
  "rules": ".sureship/rules.md",
  "skip": { "allowed": true, "label": "sureship:skip" },
  "reviewers": { "trusted": [], "allowWriteAccess": true, "allowPrAuthor": true },
  "risk": { "humanSignoff": ["**/migrations/**", "**/{auth,login,session,sessions}/**", "**/{payment,payments,billing,checkout}/**"] },
  "review": { "maxRounds": 3, "requireSecurityPass": true },
  "gates": [
    { "name": "test", "run": "npm test" },
    { "name": "go-test", "run": "go test ./...", "paths": ["**/*.go"] },
    { "name": "lint", "run": "npm run lint", "required": false }
  ]
}
```

| Field | Default | Meaning |
|---|---|---|
| `version` | required | Always `1` for now |
| `mode` | `enforce` | `enforce` blocks merges, `warn` reports but stays green, `off` always passes |
| `path` | `review-only` | Steps in order. 0.1 runs `review-only` (review, then ship) |
| `baseBranches` | `["main"]` | Pull requests into these branches are guarded. Others pass with a note |
| `mergeMethod` | `squash` | `merge`, `squash` or `rebase`, used by `ship` |
| `rules` | `.sureship/rules.md` | Your project's review rules |
| `skip.allowed` | `true` | Whether the skip label may be used |
| `skip.label` | `sureship:skip` | The label that skips the check, with a `Sureship-Skip-Reason:` line |
| `reviewers.trusted` | `[]` | Accounts whose verdicts always count, such as a bot account |
| `reviewers.allowWriteAccess` | `true` | Verdicts by anyone with write access count too |
| `reviewers.allowPrAuthor` | `true` | Whether a verdict posted by the pull request's author counts |
| `risk.humanSignoff` | see above | Paths that need an approving review from a person on the head commit |
| `review.maxRounds` | `3` | After this many rounds of changes, a person should look |
| `review.requireSecurityPass` | `true` | A verdict with a skipped security pass blocks the merge |

## Gates

Each gate is one command. Sureship runs the gates whose `paths` match a changed file, on the
reviewed commit, and records the result in the verdict.

| Field | Default | Meaning |
|---|---|---|
| `name` | required | Lower-case letters, digits, `-`, `_`, `.` |
| `run` | required | The shell command |
| `paths` | `["**"]` | Globs: `**` any folders, `*` within a folder, `{a,b}` either |
| `required` | `true` | A required gate must pass. A gate that didn't run is never a pass |
| `retries` | `1` | A failure is retried this many times. Fail then pass is recorded as flaky |
| `timeoutMinutes` | `30` | A gate that runs longer counts as failed |

## Teams

For a team, have reviews posted by a bot account: put it in `reviewers.trusted`, set
`allowWriteAccess` and `allowPrAuthor` to `false`, and give the bot's token to whoever runs
the reviews. Then only the bot's verdicts count, and an author can't approve their own work by
posting a verdict by hand.
