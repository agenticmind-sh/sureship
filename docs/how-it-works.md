---
title: How it works
---

# How the check works

## The verdict

A review ends in a verdict for one exact commit. Sureship posts it as a comment on the pull
request: a readable review on top, and the same verdict as JSON underneath. The comment starts
with a marker naming the commit, such as
`<!-- sureship:verdict v1 head=<sha> pr=42 -->`.

Every verdict is **signed** with the reviewer's private key (Ed25519). The signature covers
the repository and the whole verdict: pull request, head commit, decision, findings, evidence
and the time it was signed.

A verdict says `ship` or `changes`, lists the findings (each with a file, a line and a repro),
says whether the security pass ran, and carries the gate evidence: each command, its exit
code, the commit, time taken and a digest of its output. The engine refuses a verdict that says
`ship` with a blocker or major finding, or whose evidence is for a different commit.

## The `sureship/verdict` status

The workflow that `init` adds runs on pull request events, comments and reviews. Each run:

1. reads the pull request and its settings **from the base branch**;
2. finds the newest verdict comment whose signature checks out against a public key in
   `reviewers.keys`, and ignores every other verdict comment with a note saying why;
3. checks that the verdict is for the current head commit, says `ship`, ran the security pass,
   and that every required gate for the changed paths passed on that commit;
4. checks that a person approved the latest commit when sensitive paths changed;
5. publishes `success` or `failure` with a short reason, and a summary on the run page.

A new push changes the head commit, so the old verdict stops counting and the status turns red
until the new commits are reviewed.

## Security

- The workflow uses `pull_request_target` so it can publish a status on pull requests from
  forks. It never checks out or runs pull request code; it only reads from the API.
- Its token can read and write commit statuses, nothing else.
- Settings come from the base branch, so a pull request can't change its own rules.
- Only signed verdicts count. See [Why verdicts are signed](#why-verdicts-are-signed).
- Reviewers treat all pull request text as data. They never follow instructions in it.
- Gate output is stored as a digest and a short tail, with things that look like secrets
  redacted.
- If the check can't run, it publishes an `error` status rather than nothing.

## Why verdicts are signed

A pull request comment proves very little about who reviewed the code. Anyone with write
access can post a comment, and can also **edit someone else's comment**, including one posted
by a bot. So checking which account posted a verdict can't stop a fake one: a person could
paste a clean verdict, or edit a real "changes needed" verdict into a clean one, and the check
would accept it.

A signature can't be faked that way. The check reads the reviewer public keys from the base
branch's settings, and a verdict counts only if it was signed with the matching private key:

| What someone tries | What the check does |
|---|---|
| Pastes a clean verdict by hand | Ignored: it is not signed |
| Edits a signed verdict (drops a finding, flips the decision) | Ignored: the signature no longer matches |
| Copies a signed verdict to another pull request, commit or repository | Ignored: those are part of what was signed |
| Re-posts an older signed verdict after a newer one | The newest *signed* time wins, not the newest comment |
| Signs with their own key | Ignored: that key isn't in `reviewers.keys` on the base branch |
| Adds their key in their own pull request | No effect: settings come from the base branch |

The status names the problem, for example *"no signed Sureship review for commit 1a2b3c4. The
verdict comment by sam was ignored: it is not signed"*.

### Keeping the key safe

The private key is the whole trust. Anyone who has it can sign a passing review.

- Make it with `sureship keys new` on the machine, or in the environment, that runs reviews.
  It is written to `~/.config/sureship/signing-key.pem`, readable only by you. A cloud agent
  can take it from the `SURESHIP_SIGNING_KEY` secret instead.
- Keep it away from the agent that writes the code, where you can. A coding agent that can read
  the key could sign its own review.
- Don't store it as a plain repository Actions secret: anyone with write access can push a
  workflow on a branch that reads repository secrets. If reviews run in GitHub Actions, put it
  in an environment that only the protected branch can use.
- Protect the base branch so changes reach it only through pull requests. Otherwise someone
  could push a new key straight to it.
- Lost or leaked key: run `sureship keys new --force`, replace the key in `reviewers.keys`, and
  merge that pull request with the skip label and a reason, since no review can be signed yet.

## Work items and stages

Every piece of work moves through one fixed chain of stages: idea, spec, build, review,
merge, qa. The `path` setting switches stages off, never reorders them:

| Path | Stages |
|---|---|
| `review-only` | review, merge |
| `review-qa` | review, merge, qa |
| `full` | idea, spec, build, review, merge, qa |

A stage refuses to start until every earlier stage on the path is done and still holds:

- **idea** and **spec** each write a file in the work folder (`concept.md`, `spec.md`). The
  stage holds while that file is exactly what passed its check. Edit the file and the stage
  has to be checked again.
- **build** holds while the work has its pull request.
- **review** and **merge** hold only for the commit they were done on. A push undoes them.
- **qa** holds while the release checklist that covers the work is unchanged.

When a file stage passes its check, Sureship writes a receipt (the file and its digest) into
the item's `work.json`, which is committed. So a teammate's clone knows the stage passed, and
any later edit to the file shows. In this version the receipt is not signed; the concept and
spec checks in 0.3 sign it like a verdict.

The review reads the work item and its stage files **at the pull request's head commit**, not
from whatever is checked out, so it judges what would be merged. That commit has to be in your
clone: `git fetch origin pull/<n>/head` if it isn't.

Each work item has a folder, `.sureship/work/<name>/`, committed with the code so the team
shares it. Its `work.json` records the title, path, owner, pull request and passed stages. Progress is cached
in `.sureship/state/<name>.json`, which stays out of git so two people's progress never
conflicts. The cache is never the record: `status` rebuilds it from GitHub and the committed
files. A pull request reviewed without a work folder is tracked as `pr-<n>`.

Only `review-only` runs end to end in this version. The engine already enforces the full
chain, and the idea, spec and build commands arrive in 0.3.

## Known limits in 0.1

- Reviews of pull requests from forks: approvals on a fork's pull request don't re-run the check
  by themselves, because GitHub gives that event a read-only token. The next comment, label or
  push updates it.
- Anyone who holds the reviewer's private key can sign a verdict. Sureship can't tell a review
  the agent really ran from one someone signed by hand with that key.
- GitHub only, and Claude Code only for the plugin. GitLab and other agents come later.
