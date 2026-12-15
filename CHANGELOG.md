# Changelog

## Unreleased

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
  the pull request's head commit, and refuse when its earlier stages aren't done. The head
  commit now has to be in the local clone (`git fetch origin pull/<n>/head`).
- A file stage that passes leaves a committed receipt in `work.json`, so the pass survives a
  fresh clone or a deleted cache.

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
