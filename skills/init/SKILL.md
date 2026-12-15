---
name: init
description: Set up Sureship in the current repository. Use when the user asks to set up, install or initialise Sureship, or runs /sureship:init.
---

# Set up Sureship

Sureship needs three things in a repo: its settings, a rule file for the reviewer, and the
GitHub workflow that publishes the `sureship/verdict` check.

## Running the CLI

Every Sureship step calls its command-line tool. Use the first that works:

1. `node "$CLAUDE_PLUGIN_ROOT/src/cli.js"` when `CLAUDE_PLUGIN_ROOT` is set.
2. `npx -y sureship@0.1`.

Below it is written as `sureship`.

## Steps

1. Run `sureship init --dry-run` and show the user what it would add and which gates it found.
2. If the gates look wrong or empty, say so and suggest the commands that build and test
   this project. Don't guess: read `package.json`, `Makefile`, the CI workflows or the
   README to find them.
3. Ask before writing anything if the user hasn't said to go ahead. Then run `sureship init`
   (add `--mode warn` if they want to try it without blocking merges, or `--base <branch>` if
   their pull requests go somewhere other than the default branch).
4. Fix the gates in `.sureship/config.json` if step 2 found better commands.
5. If `init` did not report a reviewer key, tell the user that verdicts only count when signed,
   and that `sureship keys new` makes the key on the machine that runs reviews and adds its
   public half to the settings. Run it only if they say so. Never print, copy or commit the
   private key.
6. Tell the user the two steps that are theirs:
   - commit the new files and merge them into the base branch;
   - in GitHub, **Settings > Branches**, require the `sureship/verdict` status check on that
     branch. Without this the check reports but doesn't block.

Once both are done, run `sureship doctor` to confirm the setup and report what it finds.

Never change branch protection or repository settings yourself.
