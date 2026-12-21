---
title: Commands
---

# Commands

Every command of the `sureship` command-line tool, as `sureship --help` prints it. The
skills in Claude Code (`/sureship:init`, `/sureship:fix` and the rest) run these same commands.
Run it with `npx sureship <command>`, or `node src/cli.js <command>` from a clone.

```
sureship 0.1.0: ship only what's proven

Usage:
  sureship init [--mode enforce|warn|off] [--base <branch>] [--action-ref <ref>] [--dry-run] [--force]
      Set up this repo: settings, the rule file and the GitHub workflow. --action-ref pins the
      workflow to another tag or commit of Sureship (the default is v0.1).
  sureship init --new [--answers <file.json>] [--slug <name>] [--dry-run]
      A new project: ask up to ten questions (more for a team product or a large system),
      write the house rules from the answers and the first concept. --answers reads them
      from a file instead; `init --new --questions` prints the questions as JSON.
  sureship init --from-code [--dry-run]
      A project with code: draft the house rules (stack, naming, folders, migrations, brand,
      off-limits) from what is there, for a person to read and confirm.
  sureship rules check [--json]
      Exits 0 only when every house-rule section is filled in and a person confirmed them.
  sureship rules confirm [--by <name>]
      Confirm the house rules as they are now. Asks at a terminal; never from a script.
  sureship rules template [--example <name> | --list] [--out <file>]
      Print the template for a project's rule file, with what goes in each section, or a
      filled-in example (--list names them). --out writes it to a new file in the project.
  sureship concept ready <name> [--json]
      Exits 0 only when the work item's concept has every section, no open question and a
      gate for every invariant. Records `status: ready` when it passes.
  sureship concept confirm <name> [--by <name>]
      A person confirms the concept: who, the commit and a digest of the file, signed with
      the reviewer key. Asks at a terminal; never from a script. Passes the idea stage.
  sureship spec new <name> [--program]
      Start the work item's spec.md (or program.md with phases/ for work bigger than one
      pull request), anchored at the current commit. Needs a confirmed concept.
  sureship spec check <name> [--json]
      Exits 0 only when the spec has every section, its four code checks, a path and a gate
      for every task, a gate for every concept invariant, and paths that match the code at
      its anchor commit. Passes the spec stage.
  sureship claims check <name> [--pr <n>] [--post] [--json]
      Compares the spec's claims with the specs on the base branch and on every open pull
      request. Exits 1 when a migration number, port or feature flag is already claimed; a
      file shared with an open pull request is a warning that names both owners. --pr names
      this work item's own pull request (found from the branch, or the Actions run, by
      default). --post also tells the other pull request in a comment.
  sureship build start <name> [--base <branch>] [--json]
      Checks the spec and the clash check again, then makes branch sureship/<name> in its own
      worktree (.sureship/worktrees/<name>, or the settings' "worktrees") and records that the
      build started. Refuses without a passed spec check and clash check.
  sureship build stop <name> --file <f> --symbol <s> --expected <e> --actual <a> [--task <n>] [--json]
      The code contradicts the spec: record it. The build can't open its pull request until
      the spec is fixed and passes again.
  sureship build open <name> [--title <t>] [--summary <text>] [--draft] [--json]
      In the build's worktree: check again, push the branch and open the pull request, its
      body carrying the spec's verification table, then link the work item to it.
  sureship fix start <name> [--title <t>] [--base <branch>] [--json]
  sureship fix open <name> [--title <t>] [--summary <text>] [--draft] [--json]
      A small change with no spec (review-only path), in its own branch and worktree. Refused
      past 10 files or 400 changed lines: bigger work gets a spec.
  sureship program next <name> [--json]
      In the main checkout: read the program's phases and their pull requests from GitHub,
      and say the one step that comes next (build, open, review, fix, merge, pull) or what a
      person must do (a phase past its review rounds, an exit gate to sign off). Exits 0 when
      the program can go on, 2 when it waits on a person, 1 when it is refused.
  sureship program build <name> [--base <branch>] [--json]
      Start the program's next phase: branch sureship/<name>/<phase> in its own worktree,
      once the phase before it is merged and pulled. Then build it and `sureship build open`.
  sureship polish start <name> --screen <screen>[=<where>]... [--title <t>] [--base <branch>] [--json]
  sureship polish screens <name> --screen <screen>[=<where>]... [--json]
  sureship polish shot <name> <screen> --before|--after <image> [--at <commit>] [--json]
  sureship polish check <name> [--json]
      Screen work: start makes a fix that names the screens it changes (screens names them for
      a fix or build that has started). Each screen gets a before shot of the code as the base
      has it and an after shot of the committed change, recorded in the work folder. check,
      which `fix open` and `build open` run too, passes when every screen has both shots and
      the colours and fonts the change adds are in the Brand section of the house rules.
  sureship investigate start <name> --title <the symptom>
  sureship investigate check <name> [--json]
  sureship investigate done <name> [--json]
  sureship investigate hand <name> [--to fix|spec] [--name <work>] [--base <branch>] [--json]
      Find a bug's root cause from evidence, in .sureship/investigations/<name>.md. done passes
      only when one hypothesis is confirmed by evidence, none is open, every request for
      evidence is answered or skipped, and the root cause names evidence and a place in the
      code. hand then starts the fix, or a work item whose concept starts from the cause.
  sureship review prepare <pr>
      Gather what a fresh reviewer needs into .sureship/state/pr-<n>.context.json.
  sureship gates [--pr <n> | --base <ref>] [--only a,b]
      Run the gates this change needs on the current commit and record the evidence. Without
      --pr it compares with --base, or with origin/<the first guarded branch>.
  sureship review submit <pr> --verdict <file.json> [--security <result.json> | --security-none <why>]
      Check the verdict, attach the evidence, sign it and post the review on the pull request.
      --security is the result of Cloudflare's security-audit skill (its gate's --json file).
  sureship audit <final.json> [--version <v>] [--baseline <baseline.json>] [--force] [--json]
      Before a release: record a summary of a full audit with Cloudflare's skill in
      .sureship/releases/<version>/audit.json, beside the QA checklist.
  sureship keys new [--name <name>] [--out <file>] [--force]
      Make the reviewer signing key and add its public key to .sureship/config.json.
  sureship keys show
      Print the public key of the signing key in use.
  sureship drift <pr> [--json]
      For a pull request built from a spec: every changed file a task names, and every path
      the spec names still there. Each miss is a finding.
  sureship check <pr> [--post]
      Work out the sureship/verdict result. --post publishes it as a commit status.
  sureship merge <pr> [--dry-run] [--wait-checks <minutes>]
      Merge only if every rule holds on the reviewed commit. Refuses otherwise.
  sureship doctor [--offline] [--json]
      Check the settings, the reviewer key, the workflow and that the check is required.
  sureship qa --since <tag> [--version <v>] [--to <ref>] [--offline] [--dry-run] [--force] [--json]
      Write .sureship/releases/<version>/qa.md: each pull request merged since the tag, with
      what to test and how, grouped by area. Steps in suggested.json beside it fill the gaps.
  sureship verify-deploy [<sha>] --branch <name> [--json]
      For a deploy pipeline: exits 0 only when the commit is on a guarded branch and a pull
      request merged it there through a signed review. Exits 1 with the reason otherwise.
      In GitHub Actions the SHA and branch default to the run's. SURESHIP_DEPLOY_KEYS pins
      the reviewer keys the deploy trusts. Needs no checkout.
  sureship work new <name> [--title <text>] [--pr <n>] [--owner <name>] [--path review-only|full]
      Start a work item in .sureship/work/<name>/, committed with the code. On the full
      path it starts with a concept to fill in.
  sureship work link <name> <pr>
      Tie a work item to its pull request.
  sureship status [--offline] [--json]
      Every work item, its stage and what it waits on, checked against GitHub when it can.
  sureship lessons match <path>... [--json]
      The lessons in .sureship/lessons/ that apply to these files.
  sureship lessons index | lessons check
      Rebuild the lessons index, or check every lesson file and the draft rules.
  sureship retro <pr>
      Turn the signed review findings on a pull request into lessons. A mistake found on
      two pull requests becomes a draft rule in .sureship/lessons/drafts.md.
  sureship retro accept <topic> [--by <name>] | retro reject <topic> [--by <name>]
      A person's decision on a draft rule. Accepting adds it to the review rules.

GitHub access uses GITHUB_TOKEN, GH_TOKEN or `gh auth token`, through the REST API.
Verdicts are signed with SURESHIP_SIGNING_KEY, SURESHIP_SIGNING_KEY_FILE or
~/.config/sureship/signing-key.pem. Only signed verdicts count.

```
