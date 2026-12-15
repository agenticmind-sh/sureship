---
name: status
description: Show every Sureship work item, the stage it is at and what it waits on. Use when the user asks where their work stands, what is left to do, or runs /sureship:status.
---

# Where the work stands

`sureship status` lists every work item in `.sureship/work/` and every pull request Sureship
reviewed without one. For each it shows the stage it is at and what that stage waits on.
With GitHub access it first brings the local progress cache up to date from each pull
request (head commit, signed verdict, merged). A review whose verdict is gone from GitHub
counts as not done.

Run the CLI as the init skill describes. Below it is written as `sureship`.

## Steps

1. Run `sureship status`. Add `--json` if you need to read the result in a script.
2. If it says "local cache only", tell the user GitHub wasn't checked and why, in one line.
3. Report each item in one line: its name, its stage, and what it waits on. Lead with the
   items that wait on the user, such as a merge or a fix after a review asked for changes.
4. If the user wants to start a new piece of work, run
   `sureship work new <name> --title "<what it is>"`, and `sureship work link <name> <pr>`
   once its pull request exists. Tell them to commit `.sureship/work/<name>/`.

## Never

- Never edit `.sureship/state/` by hand to move an item on. It is a cache: the pull request
  on GitHub and the committed files are the record.
- Never mark a stage done that its own command didn't check.
