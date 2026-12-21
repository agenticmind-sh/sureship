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
  "reviewers": { "keys": [{ "name": "review machine", "publicKey": "MCowBQYDK2VwAyEA…" }] },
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
| `path` | `review-only` | Steps in order. 0.1 runs `review-only` (review, then merge) |
| `baseBranches` | `["main"]` | Pull requests into these branches are guarded. Others pass with a note |
| `mergeMethod` | `squash` | `merge`, `squash` or `rebase`, used by `merge` |
| `rules` | `.sureship/rules.md` | The house rules and your project's review rules |
| `worktrees` | `.sureship/worktrees` | Where `build start` and `fix start` make each build's worktree, one folder per work item. A path inside the project is kept out of git in that clone, so there it must be a folder of its own under `.sureship` that git keeps no files in |
| `skip.allowed` | `true` | Whether the skip label may be used |
| `skip.label` | `sureship:skip` | The label that skips the check, with a `Sureship-Skip-Reason:` line |
| `reviewers.keys` | `[]` | Public keys of the reviewers. Only verdicts signed with one of them count. With none, nothing can pass in `enforce` mode |
| `risk.humanSignoff` | see above | Paths that need an approving review on the head commit from a person who can write to the repo (not the author, not a bot) |
| `risk.authorSignoff` | `false` | For a repo one person owns and works in alone: the pull request's author, when they are an admin of the repo, may sign off a sensitive path or a plan change with a review on the head commit whose first line is `Sureship-Owner-Signoff: <what they checked>`. The status and the merge say it was signed off by the author alone. See [Working alone](how-it-works.md#working-alone-the-authors-sign-off) |
| `review.maxRounds` | `3` | After this many review rounds of a program phase ask for changes, the program pauses until a teammate adds a `Sureship-Continue:` line |
| `review.requireSecurityPass` | `true` | A verdict with a skipped security pass blocks the merge |
| `review.planSignoff` | `true` | A change to a plan the base branch already has (a spec, its phases or the concept) needs an approving review from someone who can write to the repo. Turn it off when you work alone |
| `review.securityAudit` | `advise` | Cloudflare's security audit on each review: `off`, `advise` (missing audit is a note) or `require` (no verdict without it). An open high or critical finding blocks unless a teammate accepts it. See [Security audit](how-it-works.md#security-audit-with-cloudflares-skill) |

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

## Reviewer keys

`sureship keys new` makes a signing key and adds its public half to `reviewers.keys`:

```
npx sureship keys new --name "review machine"
```

The private key goes to `~/.config/sureship/signing-key.pem` (or `--out <file>`). `review
submit` signs with, in order: `SURESHIP_SIGNING_KEY` (the key itself, PEM or base64), the file
in `SURESHIP_SIGNING_KEY_FILE`, then that default file. `sureship keys show` prints the public
key of the key in use, to add it to another repo.

Each entry has a `name` for people and the `publicKey`. List more than one key when reviews
run in more than one place, and remove a key to stop it counting. Changes count once they are
merged into the base branch.

Earlier builds of 0.1 trusted accounts instead (`reviewers.trusted`, `allowWriteAccess`,
`allowPrAuthor`). Those fields are refused now with a message saying what to do, because the
account that posted or last edited a comment can't be relied on. See
[Why verdicts are signed](how-it-works.md#why-verdicts-are-signed).
