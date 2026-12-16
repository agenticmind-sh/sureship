---
title: The three-minute demo
---

# The three-minute demo

One real bug, from a fresh repo to a merged pull request: `npx sureship init`, then
`/sureship:fix "the date shows in UTC"`. The project is
[examples/demo-dates](https://github.com/agenticmind-sh/sureship/tree/main/examples/demo-dates),
an order list whose "Placed" column shows UTC instead of the shop's time zone.

This page is the script for recording it, and a walkthrough to follow yourself.

## Before you record

The demo needs Sureship 0.1 released: `npx sureship` installs it from npm, and the workflow
`init` writes runs the `v0.1` tag of this repo.

Do these off camera, once:

1. Make a fresh repo from `examples/demo-dates` (its README has the commands), on an account
   you are happy to show. Use a private repo, or one with nothing else in it.
2. Install the plugin in Claude Code: `/plugin marketplace add agenticmind-sh/sureship`, then
   `/plugin install sureship@sureship`.
3. Sign in with `gh auth login`, so Sureship can reach GitHub.
4. Make the reviewer key on your own machine with `npx sureship keys new`. The private key
   stays in `~/.config/sureship/signing-key.pem`; never show it, commit it or hand it to the
   agent. `init` finds the key and puts its public key in the settings.
5. Open the order list (`npm start`) in a browser tab, and the repo's pull requests in another.
6. Use a large terminal font and a plain prompt. Turn off notifications.

The branch rule that requires `sureship/verdict` is set in the repo's settings. Set it before
recording, or show it in step 2 for a few seconds.

## The script

Times are a guide; the whole thing fits in three minutes with the slow parts cut.

| Time | On screen | What happens |
|------|-----------|--------------|
| 0:00 | The order list | Order A-1001 was placed at 00:30 in Addis Ababa, and the list says 21:30 the day before. Say: "This is a real bug. Let's fix it, and merge only what's proven." |
| 0:15 | Terminal | `npx sureship init --from-code`. It finds Node, the test command `npm test`, the folders and the naming, and writes `.sureship/`. |
| 0:35 | `.sureship/rules.md` | Fill the four lines only a person can answer: where it runs, the track (Lite), that there is no database, and what is off-limits ([a filled example](https://github.com/agenticmind-sh/sureship/blob/main/examples/rules/demo-dates/rules.md)). Then `npx sureship rules confirm` and type your name. Commit and push. |
| 0:55 | Claude Code | `/sureship:fix "the date shows in UTC"`. The agent starts its own branch and worktree, reads the code and writes a test for an order placed near midnight. The test fails. |
| 1:25 | Claude Code | It fixes `formatPlacedAt` to read the date in the shop's time zone. The tests pass, and it opens pull request #1. |
| 1:45 | Claude Code | `/sureship:merge 1`. It refuses: there is no signed review of the head commit yet. This is the point of Sureship, so let it sit for a second. |
| 2:00 | Claude Code, then GitHub | `/sureship:review 1`. The gates run on the exact head commit, a fresh reviewer reads the diff against your rules, and one signed verdict is posted. The `sureship/verdict` check turns green. |
| 2:30 | Claude Code | `/sureship:merge 1`. It checks everything again on GitHub and merges, pinned to the reviewed commit. |
| 2:45 | The order list | Pull, restart, refresh: A-1001 now says 00:30 on December 16. Close on "Ship only what's proven." and the link to the docs. |

## What to say, and not say

- Say what the viewer sees: the refusal, the signed verdict, the green check, the pinned merge.
- Don't promise what Sureship doesn't do. It doesn't make the agent's code right; it refuses to
  merge code that wasn't reviewed and tested at the exact commit.
- Don't show the private key, a token, or a notification from another project.

## If something goes differently

- **The agent's fix is different from the one above.** That's fine; any fix that reads the
  given time zone and comes with a midnight test works. Keep the take if the test fails first
  and passes after.
- **The review asks for changes.** Keep it if it's short: the agent fixes the finding, the
  next review is clean, and the merge goes through. It shows the loop working.
- **`merge` refuses for another reason.** It says why. The usual one is the branch rule not
  requiring `sureship/verdict` yet; `/sureship:doctor` names it.

## Afterwards

`/sureship:retro 1` turns what the review found into lessons for the next change in the same
files. It makes a good last shot if the review had a finding.
