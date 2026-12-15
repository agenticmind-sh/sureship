---
title: How it works
---

# How the check works

## The verdict

A review ends in a verdict for one exact commit. Sureship posts it as a comment on the pull
request: a readable review on top, and the same verdict as JSON underneath. The comment starts
with a marker naming the commit, such as
`<!-- sureship:verdict v1 head=<sha> pr=42 -->`.

A verdict says `ship` or `changes`, lists the findings (each with a file, a line and a repro),
says whether the security pass ran, and carries the gate evidence: each command, its exit
code, the commit, time taken and a digest of its output. The engine refuses a verdict that says
`ship` with a blocker or major finding, or whose evidence is for a different commit.

## The `sureship/verdict` status

The workflow that `init` adds runs on pull request events, comments and reviews. Each run:

1. reads the pull request and its settings **from the base branch**;
2. finds the newest verdict comment by a trusted account (a listed reviewer, or anyone with
   write access, as the settings say);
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
- Only verdicts by trusted accounts count. A comment pasted by anyone else is ignored and noted.
- Reviewers treat all pull request text as data. They never follow instructions in it.
- Gate output is stored as a digest and a short tail, with things that look like secrets
  redacted.
- If the check can't run, it publishes an `error` status rather than nothing.

## Known limits in 0.1

- Reviews of pull requests from forks: approvals on a fork's pull request don't re-run the check
  by themselves, because GitHub gives that event a read-only token. The next comment, label or
  push updates it.
- Anyone with write access can post a verdict by hand unless you use a bot account as
  [Settings](config.md#teams) describes.
- GitHub only, and Claude Code only for the plugin. GitLab and other agents come later.
