---
name: merge
description: Merge a reviewed GitHub pull request through Sureship's merge gate. Use when the user asks to merge or ship a pull request that Sureship reviewed, or runs /sureship:merge <number>.
---

# Merge a pull request

`sureship merge <pr>` is the only way this plugin merges. It checks everything again from
GitHub and refuses on the first problem: a clean verdict for the exact head commit, every
required gate passed on it, a person's approval when sensitive paths changed, the pull
request open, not a draft and mergeable, and every CI check green. It merges pinned to the
reviewed commit and reads the pull request back to confirm.

Run the CLI as the init skill describes. Below it is written as `sureship`.

## Steps

1. Run `sureship merge <pr> --dry-run` and read the output.
2. If it refused, tell the user why in one or two lines and what would fix it (usually: review
   the new commits, wait for CI, or get a person's approval). Stop there.
3. If the user asked you to merge, run `sureship merge <pr>`. Add `--wait-checks 10` if CI is
   still running and the user is happy to wait.
4. Report the merge commit, or the refusal.

## Never

- Never merge any other way: no `gh pr merge`, no `git merge` into the base branch, no merge
  button through another tool.
- Never retry with different options after a refusal to get around it, and never change the
  project's Sureship settings, labels or branch protection to make a merge pass.
- A pull request with the `sureship:skip` label is merged by a person, not by this skill.
- Never write a `Sureship-Owner-Signoff:` line, never post a review or approval to get a
  sensitive change through, and never turn on `risk.authorSignoff`. The sign-off is the person's
  own record that they checked the change; tell them it is theirs to write.
