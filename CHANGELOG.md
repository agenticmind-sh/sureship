# Changelog

## 0.1.0 (unreleased)

First release: review and ship on pull requests you already write.

- **Engine** with its own tests: the stage state machine (review, then ship, on the same
  commit), schemas for the settings, the verdict and gate evidence, the gate runner (retry
  once, flaky runs recorded, secrets redacted) and the merge gate.
- **`init`** detects Node (npm, pnpm, yarn, bun), Go, Rust, Python (uv, poetry, pip),
  Java (Gradle, Maven) and Ruby, and writes the settings, a rule file and the workflow.
- **`review prepare` / `gates` / `review submit`** gather context, run gates on the head
  commit and post a verdict comment that the check can verify.
- **`check`** and the **GitHub Action** publish the `sureship/verdict` status. Settings are read
  from the base branch. Modes: enforce (default), warn, off. Skip one pull request with the
  `sureship:skip` label and a `Sureship-Skip-Reason:` line.
- **`ship`** re-checks the verdict, gates, sign-off, pull request state and CI, then merges
  pinned to the reviewed commit and confirms it.
- **Claude Code plugin** with `init`, `review` and `ship` skills, the `sureship-reviewer`
  subagent and a generic core review checklist.
- Only the review-only path. Review plus QA and the full flow come later.
