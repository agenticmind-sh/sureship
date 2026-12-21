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
4. checks that a person who can write to the repo (not the author, not a bot) approved the latest
   commit when sensitive paths changed, or a plan the base branch already has (see below);
5. publishes `success` or `failure` with a short reason, and a summary on the run page.

A new push changes the head commit, so the old verdict stops counting and the status turns red
until the new commits are reviewed.

### Working alone: the author's sign-off

A sensitive path needs an approving review from a person who isn't the author, and GitHub
doesn't let anyone approve their own pull request. That is the point for a team, but it leaves
no way through when one person owns the repo and their coding agent opens pull requests under
their account: the owner is the author, so nobody can sign off.

The better fix is to give the agent its own GitHub account (a machine user or a GitHub App),
so the owner is a second person and approves as usual. Where that isn't possible, the base
branch's settings can turn on `"risk": { "authorSignoff": true }`. Then the pull request's
author, if they are an admin of the repo, signs off by adding a review on the head commit (a
comment is enough) whose first line is:

```
Sureship-Owner-Signoff: ran the migration against a copy of production
```

The reason is required. A push makes it out of date like an approval. The status reads
"signed off by the author … alone", and `merge` and `verify-deploy` show it too, so anyone
reading later sees that no second person checked. The line counts only as the review's first
line, starting at the left edge, so it is plain text every reader sees and nothing before it
can hide it in a code block, a comment or other HTML. Its reason has to say what was checked in
visible words; characters that show nothing are dropped. When
the author's line doesn't count (an older commit, the author isn't an admin, no real reason),
the check says why. To take a sign-off back, edit the line out of the review: the workflow runs
again when a review is edited.

Like the house rules' confirmation, the line is a record a person writes, not a proof: an
agent that works with the owner's GitHub token could write it too, and GitHub doesn't show
Sureship who last edited a review's text, so on a repo where others can write, one of them
might have, and GitHub Apps and workflows that can write aren't in the list `doctor` reads.
Sureship's skills never write it, and the reviewer never does. Leave the setting
off on any repo where more than one person can write; `sureship doctor` warns when it is on
there.

It covers sensitive paths and plan changes only. An exit gate's `Sureship-Signoff T<n>:`, a
security finding's `Sureship-Accept`, and a program's `Sureship-Continue:` still need someone
other than the author, so a program phase or an open high or critical security finding still
waits for a second person.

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

## Security audit with Cloudflare's skill

Sureship can add a second security pass from Cloudflare's
[security-audit skill](https://github.com/cloudflare/security-audit-skill) (MIT). Sureship
doesn't ship it or install it. You install it yourself, by copying its `skills/security-audit`
folder to `~/.claude/skills/security-audit`, or to a folder you name with
`SURESHIP_SECURITY_AUDIT_DIR`. Sureship never uses a copy inside the repo
(`.claude/skills/security-audit`), because review runs on the pull request's checkout and a
pull request could bring its own copy. `sureship doctor` says whether the skill is found.

**On every review.** `/sureship:review` runs the skill's diff review on the pull request:
`build-packet.cjs` builds the packet, a fresh read-only reviewer writes the findings, and
`gate.cjs --meta ... --json` checks them. `sureship review submit <pr> --security result.json`
reads that result and decides again with Sureship's own rule, so a looser gate setting or the
result's own `blocking` count can't let a finding through. The result file itself isn't signed:
whoever runs the review can edit it, the same as they can edit the verdict before it's signed.

- A finding is **open** when it is high or critical, its confidence is medium or more, it is
  still at the head commit, and the skill's second check confirmed it or never checked it.
  Only a refuted or unclear finding is cleared, as in Cloudflare's own gate. The plan asks for
  confirmed findings to block; an unchecked one blocks too, because the skill's gate does.
- Open findings come first, and the verdict carries at most 30 findings. An open finding past
  that blocks the check: split the pull request. So do findings the skill's gate left out past
  its own limit, unless the last one it kept is below high and doesn't block (the gate sorts
  blocking findings first, then by severity, so the ones it left out are lower still). Medium,
  low, refuted and unclear findings are listed and never block.
- An open finding blocks the `sureship/verdict` check, and `review submit` refuses a `ship`
  verdict while one is open.
- Each finding has an id like `S1-3fa9c2`: its place in the list and a fingerprint of its file,
  line, category, title and severity. A teammate accepts one with an approving or commenting
  review on the head commit that has a line `Sureship-Accept S1-3fa9c2: <reason>`. It counts
  only from someone who can write to the repo, who isn't the pull request's author and isn't a
  bot. The acceptance names the fingerprint, so when the review runs again and the finding
  moves to another place in the list, it stays accepted, and it never covers another finding.
  A line with no fingerprint (`Sureship-Accept S1: ...`) doesn't count, and the check says why.
  The check reads these lines from GitHub each time; it never trusts what the verdict says
  about them.
- `review submit` refuses `ship` while a finding is open, so the first verdict says changes
  are needed. After a teammate accepts the finding, run `review submit` again with a `ship`
  verdict: it reads the acceptance and signs a verdict that shows who accepted it and why.
- When the skill found nothing to review (its packet builder exits 10), use
  `--security-none "<why>"`. The reason shows in the verdict.

Review reads `review.securityAudit` from the base branch as well as the checkout and keeps the
stricter one, so a pull request can't turn its own audit off. The section shows in the verdict
comment as a table under the security pass.

**Before a release.** Run the skill's full audit, then
`sureship audit final.json --version 1.4.0` records it in `.sureship/releases/1.4.0/audit.json`,
beside the QA checklist. For an incremental run, pass the baseline with
`--baseline baseline.json`. The record keeps the commit, coverage, counts and finding ids only,
never titles, files or details, because the skill's report and baseline should stay private.
Keep them out of the repo.

**Settings.** `review.securityAudit` is `advise` by default: a missing audit or a skill that
isn't installed is a note, and doctor warns. `require` refuses a verdict without an audit,
makes `review prepare`, `review submit` and doctor fail when the skill isn't installed, and
blocks an audit that didn't cover the whole diff (or can't say it did, when the gate ran
without `--meta`) and one with more findings than the verdict holds. `off` turns it all off.
An open finding blocks in both `advise` and `require`.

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

- **idea** and **spec** each write a file in the work folder (`concept.md`, `spec.md` or
  `program.md`). The stage holds while that file is exactly what passed its check. Edit the
  file and the stage has to be checked again. A program's digest covers every phase file it
  lists, so editing one phase undoes the stage too.
- **build** holds while the work has its pull request.
- **review** and **merge** hold only for the commit they were done on. A push undoes them.
- **qa** holds while the release checklist that covers the work is unchanged.

When a file stage passes its check, Sureship writes a receipt (the file and its digest) into
the item's `work.json`, which is committed. So a teammate's clone knows the stage passed, and
any later edit to the file shows. The receipt itself is not signed. For the concept, the
signed record is the confirmation described below.

The review reads the work item and its stage files **at the pull request's head commit**, not
from whatever is checked out, so it judges what would be merged. If your clone doesn't have
that commit, review fetches it. If it can't, the review-only path goes on with the checked-out
files and any other path refuses with the command to run.

Each work item has a folder, `.sureship/work/<name>/`, committed with the code so the team
shares it. Its `work.json` records the title, path, owner, pull request and passed stages. Progress is cached
in `.sureship/state/<name>.json`, which stays out of git so two people's progress never
conflicts. The cache is never the record: `status` rebuilds it from GitHub and the committed
files. A pull request reviewed without a work folder is tracked as `pr-<n>`.

**idea** also waits for the house rules: the six sections at the top of the rule file
(Stack, Naming, Folders, Migrations, Brand, Off-limits) must be filled in and confirmed by a
person with `sureship rules confirm`, and still match what they confirmed. The confirmation
line carries a sha256 digest of those six sections only, so a review rule added later, or one
accepted from lessons, doesn't undo it. Like an unsigned receipt, the line is a record a person
writes, not a signature: anyone who can edit the file could write one by hand. `rules confirm`
refuses to run where no person is at the terminal (a script, CI or Claude Code's shell), and
the init skill never writes the line.

A section is a `## ` heading outside a code block, as any markdown reader sees it. A heading
that reads like a house-rule section but isn't one (`# Stack`, `### Stack`, an underlined
`Stack`), a section that appears twice, or a code block that is never closed fails the check,
so nothing a reader would take for a house rule sits outside the digest. Sureship reads and
writes the rule file only as a plain file inside the project, never through a link. When `init` adds
house-rule sections to an existing file, it puts the missing ones above the sections already
there, so their order can differ from the template's; the order doesn't matter to the check.

### The concept

The idea stage writes `.sureship/work/<name>/concept.md`: a front matter block with its
`status` (exploring, questions, ready, confirmed) and nine sections, Problem, What exists,
Options, Decisions, Invariants, Questions ledger, Traps, Breakdown and Parked.
`sureship work new <name> --path full` starts one with every section in place, and the idea
skill (`/sureship:idea`) fills it in with you, one question at a time.

`sureship concept ready <name>` passes only when nothing is left open, and then writes
`status: ready`. It refuses:

- a missing, repeated or (for Problem, Invariants and Breakdown) empty section, a `##`
  section that isn't one of the nine (use `###` inside a section), a heading that looks like a
  section but isn't one, any line underlined with `---` or `===` (a reader takes it for a
  heading), a code block or comment that never closes, a comment whose reach a reader may see
  differently (one that starts inside a code span running over two lines, or one that runs
  over several lines without starting its line at column 0), and unknown front matter;
- an open question: a list item in the questions ledger with no `Answer:` line, or one whose
  answer is still a placeholder such as TBD, and any text in the ledger that isn't a list
  item (move a question that can wait to Parked), and a `###` subheading that asks a
  question;
- a list item nested under a question or an invariant, at any depth, other than its own
  `- Answer:` or `- Gate:` line: a nested item's lines never count for the item it sits in;
- an invariant with no id (`I1:`, `I2:`...), an id used twice, or no `Gate:` line naming the
  test or check that proves it. Write "None." when nothing must stay true.

```
## Invariants

- I1: A paid order is never charged twice.
  Gate: test/payments.test.js, "charges once"
```

`sureship concept confirm <name>` is a person's act, like confirming the house rules: it
refuses where nobody is at the terminal. It writes `status: confirmed` and
`confirmation.json` next to the concept: who confirmed it, the commit it was written against
and the sha256 digest of the file, signed with the reviewer key for this repository, with a
prefix of its own so a confirmation can never pass as a verdict. It refuses before asking
when there is no reviewer key, when that key isn't in `reviewers.keys`, when the repository
has no commit or no GitHub remote, or when the house rules aren't confirmed. It shows the
person the whole file they are about to sign. On the full path it also passes the idea stage.

The idea stage holds only while `concept.md` is exactly what was confirmed **and**
`confirmation.json` beside it verifies against a key in `reviewers.keys` for this repository.
The receipt in `work.json` isn't signed, so on its own it counts for nothing: a hand-written
receipt or a made-up confirmation leaves the stage waiting. A confirmation counts only for
its own work item's `concept.md`: another item's concept, receipt or record never stands in
for it. When a confirmation doesn't check out where `concept ready` runs (no keys, another
repository, a bad signature), `concept ready` leaves it in place and calls it unverified,
never confirmed, and a person can run `concept confirm` again over it. Comments are read the way a
markdown reader shows them, so a `<!--` inside code is text, and anything inside a comment is
not part of the check.

Editing the concept changes its digest, so it is no longer confirmed and the idea stage stops
holding: run `concept ready` again and have a person confirm it again. Setting
`status: confirmed` by hand confirms nothing, because there is no signed record that matches.

### The spec

The spec is the build's instructions, written against one commit of the code: its anchor.
`spec.md` has nine sections: Anchor commit, Objective, Code checks, Non-negotiables, Tasks,
Verification, Review guidance, Out of scope and Claims. `sureship spec new <name>` writes it
anchored at the current commit, and only once the concept is confirmed; `--program` writes
`program.md` instead (Anchor commit, Objective, Phases, Out of scope), with one spec per
phase in `phases/` for work bigger than one pull request.

`sureship spec check <name>` passes the spec stage only when:

- the concept is confirmed and unchanged since, with a signature that checks out here;
- the anchor section holds one commit and nothing else, and that commit is in the clone;
- the four code checks (Exists, Safe to add, Fits the architecture, Still undecided) each
  have a finding, and Still undecided says "None.";
- every task has one `Path:` line and one `Gate:` line, each on one line, with nothing running
  on after them. A reader takes "path:" or "gate:" anywhere in a task for a label (in bold, in
  code, with a look-alike letter or colon), so the check counts every one and refuses a second,
  even in prose. The gate names a test or check, not only invariant ids, a range (`I1-I3`) or
  "TBD". Each path is a plain project path (never a pattern, `..`, `~`, `.git`, `.sureship`,
  `.`, a backslash, a quote, `&`, an invisible or look-alike character, or letters of two
  scripts in one name; a submodule itself may be named, a path inside one may not), read **at the anchor commit**: it must exist there or be made by an earlier task,
  unless it is marked `new`, and then it must not exist yet and its folder must exist or be
  made first. A link is refused;
- every concept invariant is named (`I1`) in some task's gate, and no gate names one the
  concept doesn't have. In a program, across all its phases;
- Verification is a table and only a table, one row per check with its own id (`V1`) and no
  empty cell;
- each claim is a migration, a port (1 to 65535), a flag or a file, and a claimed file exists
  at the anchor or a task makes it;
- no section is missing, empty, unknown or still holds a line to fill in.

The check is stricter than a markdown reader rather than guessing: text before the first
section other than the title, text outside a list where items belong, a list item nested
where it can't be read for sure, a code block, a `###` heading or a comment (other than the
template's own hints: a page hides a comment, an agent reading the file doesn't) in a section the check reads line by line, and
anything but one sha in the anchor are refused with the reason. In a program every phase is
written against the program's anchor, a claim is unique across phases, and every file in
`phases/` must be listed (a `phases/` folder beside `spec.md` is refused). Adding a phase file
after the check passed doesn't undo the stage by itself; the build runs the check again.

The spec stage holds while the spec (and every phase), the concept it was checked against,
and the absence of the other form (`program.md` beside `spec.md`, or the reverse) are all as
they were when the check passed. Like the QA checklist, the receipt is not signed: the check
is cheap and deterministic, so a later stage can run it again. `--json` prints what the spec says in a fixed shape
(`specSchema` in `src/spec.js`) for later stages.

### The clash check

`sureship claims check <name>` compares the claims in a work item's spec (or every phase of
its program) with two other sets of claims:

- the specs already on the base branch, which hold the claims of merged work and the later
  phases of a program whose first phase merged;
- the specs that each open pull request changes, read at its head commit. A pull request that
  changes a spec holds the newer claims, so that spec is read from the pull request, not the
  base branch.

The work item's own folder is skipped only in its own pull request: the one `--pr` names, or
the one the GitHub Actions run is for (a pull request run checks out a merge commit, so the
run's own pull request number is used). Without a number, it is the pull request whose head
commit matches the checkout, or whose branch matches it when the pull request comes from this
repository (a fork's branch name, like `main`, says nothing). Another pull request with a work item of the same name is compared, with a note.

- A migration number, a port or a feature flag can be taken once: a second claim is refused.
  A migration that starts with a version is that version: `0042`, `0042_add_refunds`,
  Flyway's `V42__add_refunds` and `42` are one; `V1.1__a` and `V1.2__b` are two; Laravel's
  `2026_12_15_000000_add_refunds` is the whole timestamp. Flags ignore case, and `-` and `_` match.
- A claim names a file. A folder (`- File: src/orders/`) is refused: claim the files in it.
- A file can often be changed by two people at once, so a shared file in another open pull
  request is a warning, not a refusal, naming both owners: the work item and the pull request
  with its author. A file named in a spec on the base branch is not counted: that work is in
  the code.
- Without GitHub the check refuses rather than pass blind. So does a GitHub error on the base
  branch or on any pull request, with the reason (the rest are still compared), and a base
  branch with too many files for GitHub to list, and a spec on another branch over 512 KB,
  since its claims can't be seen. A claim line on the other side that can't be read is noted.
  A program is read up to 50 phases, with a note past that.
- Titles and names from other pull requests are cleaned of control and direction characters
  before they are printed.
- `--post` puts one comment on each other pull request involved, and updates its own comment on
  later runs instead of adding another (only when the text changed), saying when the clash is
  resolved. It never edits a comment another account wrote; when GitHub won't say which
  account the token is, it posts nothing, except in Actions, where the token is the Actions
  bot. It posts nothing while the check itself has a problem, and a comment GitHub refuses is a
  note, not a crash. Nothing is written without it.

The build runs this check again when it starts and when it opens its pull request.

### Programs

Work bigger than one pull request is a program (`program.md` and its `phases/*.md`). Each phase
is one pull request, built, reviewed and merged before the next starts.

- `sureship program next <name> [--json]`, run in the main checkout, says what the program
  needs now: `plan` (the concept or the spec check doesn't hold), `build` (start the next
  phase), `open` (its branch exists, its pull request isn't open), `review`, `fix`, `merge`,
  `pull` (merged on GitHub, pull it here), `paused-rounds`, `paused-signoff`, `blocked`,
  `closed` (a phase's pull request closed without a merge) or `done`. It lists every phase as
  `merged`, `open`, `started` or `todo`, with the command to run and the worktree to run it in.
  It exits 0 when the work can go on, 2 when it waits on a person and 1 when it is refused.
  It needs GitHub; without it the answer is `offline`.
- `sureship program build <name>` starts the next phase: everything `build start` checks, plus
  the phase before is merged on GitHub and no pull request is open or merged for this one. The
  branch is `sureship/<name>/<phase>` (for `phases/02-ui.md`, `sureship/<name>/02-ui`) in the
  worktree `<name>--<phase>`. `work.json` there gets `build.phase` and `phases`, the list of
  the phases before with their pull requests. The pull request carries only this phase's
  verification rows.
- The drift check holds the pull request to its phase: the phase must be the next one the base
  hasn't merged, the list of earlier phases must match the base, and the branch must name the
  phase (`sureship/<name>/<phase>`). Only the phase's paths, gates and rows count, and the
  review context names the phase and the tasks a person signs off.
- A program's merge stage holds only once its last phase is merged.

**Review rounds.** Each commit of a phase's pull request that a signed verdict reviewed is a
round, and it asked for changes if any verdict for it did: reviewing it again, or pushing back
to it, doesn't undo that.
When `review.maxRounds` rounds have asked for changes, the program
pauses (`paused-rounds`) with what keeps failing: findings raised in more than one round, and
verification rows failed in more than one. A teammate who can write to the repo (not the
author, not a bot) lets it go on by adding a line to a review on the pull request:

```
Sureship-Continue: the refund rule was unclear in the spec; it is fixed now
```

Rounds are counted again from that line. The cap holds in the `sureship/verdict` check and
`sureship merge` (and the deploy check) too: a phase that reached it can't merge on a later
clean review alone. Rounds are placed in time by when GitHub got the verdict comment; a copy of
a signed verdict counts once, and an old verdict posted again after a continue line doesn't
count. The rounds of every pull request from the phase's branch count together, so closing one
and opening another doesn't start the count again.

The cap counts the verdict comments GitHub shows. Someone who can delete comments in the repo
can delete old verdicts and hide rounds; the cap is a stop for a person to look, not a lock.
What stays locked is the merge itself: it still needs a clean verdict signed by a reviewer key.

**Exit gates a person signs off.** A task whose gate starts with `sign-off:` is checked by a
person, not a test:

```
2. The refund email.
   Path: new src/orders/email.txt
   Gate: sign-off: a person reads the refund email (I2)
```

The `sureship/verdict` check and `sureship merge` fail the phase's pull request until a
teammate who can write to the repo (not the author, not a bot) adds this line to an approving
or commenting review on its head commit:

```
Sureship-Signoff T2: read the email, the wording is right
```

A new commit needs the sign-off again. `program next` says `paused-signoff` while one is missing.
A single spec's build can use a `sign-off:` gate the same way.

### The build

`sureship build start <name>` checks again, now, everything the build stands on: the concept
is confirmed (its signed record), the spec passes `spec check` as it is (the receipt in
`work.json` is not signed, so the check itself is run again, without writing anything), it is
the file that passed, and the clash check passes. A program is refused here: its phases are
built one at a time with `sureship program` (see [Programs](#programs)). The work folder must be
committed, because the build starts from it.

Then it makes branch `sureship/<name>` from the current commit, which must be on the base
branch (so the pull request carries only what it builds), in its own worktree
(`.sureship/worktrees/<name>`, kept out of git in this clone through `.git/info/exclude`, or
the folder the `worktrees` setting names: outside the project, or inside it a folder of its
own under `.sureship` that git keeps no files in), and commits `work.json` there with a `build` record:
the branch, the base it merges into, who started it and the spec digest it follows. The main
checkout is not touched.

When the code contradicts the spec, the coding agent stops and runs `sureship build stop
<name> --file --symbol --expected --actual [--task <n>]`. The report goes in
`contradictions.json` beside the spec, tied to the spec's digest, and is committed on the
branch. While a report is open, `build open` refuses; it reads every committed version of the
file, so deleting or editing the file doesn't close a report. Fixing the spec and passing `spec check` again changes the digest, which
closes the report.

`sureship build open <name>`, run in the worktree, refuses uncommitted changes or new files, an
empty change, an open contradiction, and anything `build start` would refuse. Then it pushes the
branch, opens the pull request (or finds the one already open for the branch), links the work
item to it, and commits and pushes that link. If that last push fails, the pull request stays
open and linked, and running `build open` again pushes that one commit; later commits are
pushed with `git push`, and the review checks them. A pull request already open for the branch
(say, one opened by hand) is linked, and its body gets the spec's verification table, the
author's own words kept above it. Whether an item is a build or
a fix comes from its path, never from what `work.json` says, and a build's path is the one the
base branch has where the branch left it: the branch can't change it. On a path with a build stage the pull request
comes from the build, so `sureship work link`, and `work new --pr`, refuse there. The body carries the spec's verification table,
one row per spec row with an empty Result column for the review, after a
`<!-- sureship:verification -->` marker. The pull request is the build stage's proof.

### Fixes

`sureship fix start <name>` is for a small change with no spec: a work item on the review-only
path, made on its own branch and worktree (the main checkout gets nothing until it merges).
`sureship fix open <name>` opens its pull request like `build open`, without the spec checks,
and refuses a change past 10 files or 400 changed lines (the work folder not counted): bigger
work gets a concept and a spec.

Only `review-only` runs end to end in this version. The engine already enforces the full
chain; the idea, spec and build stages run now, and review against the spec arrives with the
drift check.

### Polish

Screen work is a fix or a build whose `work.json` names the screens it changes (`polish`).
`sureship polish start <name> --screen <screen>[=<where>]...` starts it as a fix;
`sureship polish screens <name> --screen ...`, run in a started build's or fix's worktree,
names the screens of bigger, spec'd work.

**Shots.** `sureship polish shot <name> <screen> --before|--after <image>` records a PNG, JPEG or
WebP (at most 5 MB) at `.sureship/work/<name>/shots/<screen>-<before|after>.<ext>`, and in
`shots.json` its git blob and the commit whose code it shows. It commits both.

- A before shot shows the base's code: `HEAD` while the branch has changed no code and nothing
  is uncommitted, or `--at <commit>` for a commit between where the branch left the base and
  `HEAD` that changes no code.
- An after shot shows `HEAD`, with every change committed, and needs the branch to change some
  code.
- Code here is every file outside the work folder and `.sureship/investigations/`. A new,
  untracked screenshot inside the checkout (the image being recorded, or a copy of a recorded
  shot) doesn't count as uncommitted code. A shot is
  the tool's or the person's; Sureship records which image it was and which code it claims to
  show, and can't tell that the picture is of that screen. The reviewer looks at them.

**The check.** `sureship polish check <name>` passes when every named screen has both shots,
each file at the head is the blob that was recorded, the before and after shots differ and no
two screens share a shot, the before shot's commit has the code of where the branch left the
base, no code changed after the after shot, and nothing the
change adds is off the brand. `fix open` and `build open` run it and refuse until it passes,
then put the shots side by side in the pull request body. The `sureship/verdict` check,
`sureship merge` and the deploy check run it again on GitHub, from the pull request's files and
its diff, and fail the pull request with what it finds. The deploy check reads the base as it
was just before the merge, so other work landing on the base meanwhile doesn't fail it. A file
whose diff GitHub leaves out is a problem, never a pass, unless the file only moved.

**The brand.** The Brand section of the house rules on the base as it stands gives the colours
(every hex, `rgb()` and `hsl()` written in it) and the fonts (its `Fonts:` line, also written
`Typography:` or `Font family:`). The rules must be filled and confirmed there; the branch's own
copy of the rules is never read, so a new colour goes into the Brand section in a pull request
of its own, and counts for the polish once that merges. Every line the change
adds to a file that styles a screen (stylesheets, components, templates, SVGs; tests, builds
and vendored folders left out) is read for colour values and for the first font of each font
declaration:

- a colour is on the brand when its red, green and blue are a brand colour's, whatever its
  opacity, or pure black or white;
- a font is on the brand when it is a brand font (or starts with one, such as `Inter Variable`),
  or a kind of font such as `sans-serif` or `system-ui`;
- a line with `sureship-brand-ok: <why>`, the reason at least two words, is accepted, and the
  reason shows as a note; the review judges whether a person would accept it;
- with no brand yet, or no colours or no `Fonts:` line, that part isn't checked, and the check
  says so.

What isn't read: named colours (`red`), design tokens, utility classes such as `bg-red-500`,
`oklch()`, `lab()` and `hwb()`, `hsl()` written without `%`, the `font:` shorthand, colours in
JSON token files, and the colour code of native apps (`Color(0xFF...)`, `UIColor(...)`). A `#`
and digits after a `//` comment (`// fixes #123`), outside quotes, with no `:` or `;` after the
`//` and not where a value goes, is an issue number, not a colour; any other colour after a `//`
is still read. An id in a selector, `:not()` and `:is()` included, isn't a colour, but a line
that starts with a colour property (`background:left #f00 {` in SCSS) is a declaration and is
read. The check sees values written out; the review
covers the rest.

A pull request is screen work when its work item names screens. On the item's own branch it
stays screen work if `work.json` breaks, if `shots.json` is still there, or if any commit of the
pull request named screens in `work.json` (every commit of the pull request is read), so
dropping the record fails the check instead of skipping it. A pull request with more commits
than GitHub lists (250) fails too. A branch whose history was rewritten to drop those commits
isn't caught; the review sees the pull request as it is. In a program, screen work belongs to its phase: the next
phase starts without the screens and the shots.

### Investigations

`sureship investigate start <name>` writes `.sureship/investigations/<name>.md`: a report
with a symptom, the evidence asked for, the evidence, hypotheses, the root cause and the
hand-off. It is for a bug whose cause isn't known yet. The agent has no production access: it
asks the developer for one piece of evidence at a time, with the exact command to get it, and
records each answer as `reported` (the developer gave it) or `observed` (the agent read it in
the code or a test run). Reports are committed for the team and never published; text that
looks like a secret is refused.

`sureship investigate done <name>` marks the cause found only when it rests on evidence:

- every request has an answer (`From: R1` on a piece of evidence) or is skipped with a reason;
- no hypothesis is still open, and exactly one is confirmed, with the evidence it rests on;
- the root cause names a cause, evidence that shares at least one item with the confirmed
  hypothesis, and a place in the code (`file:line` or `file:line-line`) that exists in the
  project, or `none: <why>` when the cause is outside the code;
- the hand-off says `To: fix` or `To: spec`, and why.

Every id (R, E, H) is numbered, used once, and refers only to ids that exist. While the report
is open, `investigate check` lists the gaps as notes; once it is found, a gap is a problem.

`sureship investigate hand <name>` starts the next step from a found report, and refuses one
already handed. To a fix, the report must be committed first. The hand-off makes the work item,
branch and worktree as `fix start` does, and the fix's first commit marks the report `handed`:
the pull request carries the report its body links to. The main checkout keeps the report as
committed (found) until the fix merges, so dropping the fix loses nothing, and a report handed on a fix branch in this clone can't be handed again. The report doesn't count toward a fix's size. To a spec, it makes a work item on the full path in the main
checkout, whose concept starts from the cause, and marks the report `handed` there; commit the
report with the work item. Either way the work item records the investigation. An
investigation is not a stage: it comes before the work item it hands to.

A place in the code is a file git tracks in the project, outside `.git` and `.sureship`, and a
range runs forwards inside it. The secret check looks for tokens and keys, passwords in URLs,
settings whose name ends in a secret's name and whose value looks like one (`DB_PASSWORD=...`,
`"dbPassword": "..."`, not `max_tokens=4096` or `token = req.headers.x`), bearer tokens and
private keys. A short word as a token or key's value, or a password of under four characters,
gets through. It names the
line; it is a guard, not a guarantee, so paste only the lines that matter.

### Review against the spec, and the drift check

A pull request is **spec'd** when it is a work item's build pull request and the item is on
a path with a spec stage at the base branch or at the head. It is the build pull request when
it comes from this repository (never a fork) and either the item's `work.json` at the head
links it, or its branch is `sureship/<name>` and the head has the item's build record. A pull
request that isn't spec'd is checked as before. For a spec'd pull request:

- `sureship review prepare` adds `spec` (the file, its tasks' paths, the test files its gates
  name and its verification rows) and `drift` to the context, so the reviewer reads the
  instructions.
- The verdict has a `verification` section with one result per row of the spec's
  Verification table: `{"id": "V1", "result": "pass" | "fail", "note": "what was found"}`.
  A failed row needs a note, a row may be answered once, and a verdict with a failed row
  can't be `ship`. The comment shows them as a table.
- `sureship drift <pr>` compares the pull request with the spec. A changed file that no
  task's `Path:` line names (the file itself, or a folder it is in), and that no task's
  `Gate:` line names as a file (the tests a gate runs), is a finding. So is a named path (a
  file, a folder or a submodule) that the pull request's head doesn't have and the pull
  request doesn't change. The work item's own records (its `.md` and `.json` files) are never
  drift; any other file in its folder is. A named file that the pull request deletes is the
  change itself, not drift. In a program, only the paths, gates and rows of the phase the pull
  request builds count.
- `review submit` refuses a verdict that misses a row or answers one the spec doesn't have,
  and a `ship` verdict when the spec can't be read or checked. It adds the drift findings that
  the verdict doesn't already carry, and keeps each at least major, so a verdict with drift
  can't be `ship`.
- The `sureship/verdict` check, `sureship merge` and the deploy check fail a spec'd pull
  request with a missing or failed row, any drift finding, or a spec they can't read, whatever
  the verdict says. Moving the item to another path, or deleting its `work.json`, in its own
  pull request is refused, and so is a pull request that carries two spec'd items.

**A change of course goes through a teammate.** The pull request's head is compared with where
its branch left the base branch. A change to a plan file the base already has (`spec.md`,
`program.md`, a phase, `concept.md` or `confirmation.json`) needs an approving review on the
head commit from someone who can write to the repo (admin, maintain or write; a custom role
counts by the permission it is built on), not the author and not a bot, as for a sensitive
path. The rows and paths are then the head's: dropping or rewording a row is such a change.
So is a change to a file the base already has in a spec'd item's folder, from a pull request
that isn't its build's, and, once the item has a spec or a program on the base, so is any new
file there (a `spec.md` beside a program, or a phase the base was missing). A plan file for an
item with no plan yet is the plan's first version and asks nobody, so a pull request can land a
new concept or spec with a review alone. A program numbers its verification rows across its
phases (V1, V2 in the first, V3 in the next), so each row has one answer. A test file a task's
`Gate:` line names (in a test folder, or named like `a.test.js` or `test_a.py`) may change; a
script or manifest it names may not. So a drift
finding is fixed by taking the change out, or by adding the path to its task, passing
`sureship spec check` again and having a teammate approve the new plan. When the plan changed
on the base branch after the branch left it, the check refuses until the base branch is
brought into the branch, so the review reads the current plan. A repo worked by one person
turns the teammate rule off with `review.planSignoff: false`.

Being spec'd follows the build: a pull request that isn't the build's own (another branch, a
fork, no link) is reviewed as a plain pull request, though a change it makes to a spec'd
item's existing records still needs a teammate. Any pull request fails when GitHub lists fewer
changed files than it has (GitHub lists at most 3000), since a sensitive path or a plan change
could hide past the list. When GitHub lists only part of the head's files, the check says so
in a note and doesn't look for named paths that are gone.

Known limits: the check doesn't read `contradictions.json`; `build open` refuses an open
report, and the reviewer sees the file in the diff. The deploy check judges a merge by the
rules and the write permissions of today, so a build pull request merged before 0.3 has no
verification rows and doesn't pass it. An approval counts when its author isn't the pull
request's author, so a teammate who pushed the plan change to someone else's branch can approve
it. `review.planSignoff` lives in `.sureship/config.json`; add that file to `risk.humanSignoff`
so turning the rule off needs a person too.

## Lessons

Lessons are the project's memory of its own mistakes, so an agent doesn't repeat last month's
error. They live in `.sureship/lessons/`, committed with the code:

- one file per area, such as `ui.md` or `db.md`. Each lesson has a date, the paths it applies
  to, what happened and one rule line, and usually a topic and the pull request it came from.
- `index.md`, one line per area, rebuilt by `sureship lessons index`.
- `drafts.md`, the draft rules waiting for a person.

A lesson loads only when a change touches one of its paths: `sureship lessons match <paths>`
lists the ones that apply, and `review prepare` puts them in the reviewer's context. So the
files can grow for years without every review reading all of them. A lesson that can't be read
is reported with its file and line, never skipped silently.

`sureship retro <pr>` turns the signed review findings on a pull request into lessons: one per
topic (the finding's first tag, or its title), nits skipped, and only from verdicts signed with
a listed reviewer key. When the same topic has lessons from two or more pull requests, it
writes a draft rule. A person accepts it with `sureship retro accept <topic>`, which adds it to
the review rules file, or keeps it out with `sureship retro reject <topic>`. Nothing reaches
the rules until a person decides.

Review reads the lessons from the base branch (`origin/<base>`, fetched first), so a pull
request can't hide a lesson from its own review or add one for it. If the base branch can't be
had, it reads the checked-out files and says so in the context. Retro counts a verdict only on
the pull request it was signed for, so a copy pasted onto another pull request can't fake a
repeat. Accepting a draft rule copies the rule as it stands in the newest lesson on that topic,
after a person has tightened it.

## Release QA

`sureship qa --since <tag>` walks the release branch's own history from the tag (first parent
only), so it lists what was merged into the branch and not every commit on a feature branch.
A merge commit ("Merge pull request #N") and a squash ("Title (#N)") name their pull request.
With GitHub access, a commit with no number is looked up, which finds rebase merges, and each
pull request's title, author and description come from GitHub. Without it, they come from the
commit message, and the checklist says so.

With GitHub access, a "(#N)" in a subject counts only if GitHub says #N merged in this range;
otherwise the commit is listed on its own. A merge of a branch that was already released (a
release branch merged back) is skipped, and a change reverted in the same release is marked
"check that the change is gone" instead of carrying test steps.

A pull request is filed under the area most of its files fall in, using the same areas as the
lessons, and names the other areas it touches. Its test steps are the section under a heading
such as "How to test", "Testing", "Test plan" or "QA", copied as written, with ticks cleared,
comments removed, HTML escaped and the length capped. For one with no steps, the qa skill
writes suggested steps to `suggested.json` beside the checklist, and the checklist marks them
as suggested; an author's own steps always win. The checklist is written once: running it
again refuses unless you pass `--force`, so nobody's ticks are lost.

## The deploy check

`sureship verify-deploy <sha> --branch <name>` asks GitHub which pull request merged that
exact commit into that branch. A commit with none was pushed straight to the branch, and a
commit inside a pull request is not the one it merged as, so both fail. The branch is always
the one being deployed, never one the pull request names, and it has to be in `baseBranches`
of the settings on it, with the commit on it. For a branch other than the default, GitHub
doesn't tie commits to merged pull requests, so Sureship looks through the 300 latest closed
pull requests into that branch.

The pull request then goes through the same rules as `sureship merge`, strictly, twice: under
the settings the branch had just before the merge, so a pull request can't add its own
reviewer key, and under the settings it has now, so a key taken out stops counting. That means
a clean review signed with a reviewer key for its final head commit, every required gate
passed on that commit, a person's sign-off on sensitive paths, and for a pull request built
from a spec, a result for every row, no drift and a person's sign-off on a change to the plan,
judged against the branch as it was just before the merge. Warn mode doesn't relax it,
and with Sureship off, now or then, nothing passes. The skip label fails it if the label was on
when the pull request merged, read from the label history, so taking it off afterwards doesn't
help and putting it on afterwards changes nothing. Only a signed review whose comment was
posted, and last changed, before the merge counts, by GitHub's own clock, and so does a
person's sign-off. A verdict comment deleted after the merge can't be seen, so an earlier
clean one still counts.

The review saw the pull request's head, not what the branch gained since. So every commit on
the branch between the reviewed head and the merge has to have come in through a pull request
merged into that branch and proven the same way: no skip label when it merged, and a signed
clean review from before its merge under the settings now. A commit pushed straight in
between stops the deploy of the next merge too. Sureship checks up to 50 such commits and asks
for a new review on top of the branch beyond that. On a branch other than the default, a pull request
merged there by rebase isn't recognised in between, so it stops the deploy as well.

Anyone who can push straight to the guarded branch can also change the settings this check
reads. To keep the reviewer keys out of their reach, list the public keys in the deploy job's
`SURESHIP_DEPLOY_KEYS` (spaces or commas between them, from a secret): the review must then be
signed with one of those as well.

## Known limits in 0.1

- Reviews of pull requests from forks: approvals on a fork's pull request don't re-run the check
  by themselves, because GitHub gives that event a read-only token. The next comment, label or
  push updates it.
- Anyone who holds the reviewer's private key can sign a verdict. Sureship can't tell a review
  the agent really ran from one someone signed by hand with that key.
- GitHub only, and Claude Code only for the plugin. GitLab and other agents come later.
