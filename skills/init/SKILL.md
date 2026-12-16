---
name: init
description: Set up Sureship in the current repository, and onboard the project with its house rules. Use when the user asks to set up, install or initialise Sureship, onboard a project, or runs /sureship:init.
---

# Set up Sureship

Sureship needs three things in a repo: its settings, a rule file, and the GitHub workflow
that publishes the `sureship/verdict` check. The rule file starts with the **house rules**:
six sections (Stack, Naming, Folders, Migrations, Brand, Off-limits) that every stage reads,
and a line that says which person confirmed them. New work (the idea stage) waits until a
person has confirmed them. Reviews don't.

## Running the CLI

Every Sureship step calls its command-line tool. Use the first that works:

1. `node "$CLAUDE_PLUGIN_ROOT/src/cli.js"` when `CLAUDE_PLUGIN_ROOT` is set.
2. `npx -y sureship@0.1`.

Below it is written as `sureship`.

## Onboarding: which kind of project

Look at the repository first.

- **No code yet** (a new project): run the interview. Get the questions with
  `sureship init --new --questions`. Ask them in chat one or two at a time, in that order, and
  give the recommended answer with each so the user can just say yes. Ask the questions for
  the size they choose: `sureship init --new --questions --answers <file>` with the answers
  so far lists them (a side project asks nine, a team product or a large system a few more).
  Write the answers to a JSON file outside the repository, with the question keys, and run
  `sureship init --new --answers <file> --dry-run`, then without `--dry-run` once the user
  agrees. It writes the house rules and the first concept in `.sureship/work/<name>/`.
- **Code already there**: run `sureship init --from-code --dry-run`. It drafts the house rules
  from the code: stack, naming, folders, migrations, CI and brand files. Show the user the
  draft and ask only about the lines marked `(to fill in)`: the track (side project, team
  product or large system), where it runs if no deploy files were found, and what Sureship
  must never touch. Edit those lines in the rule file with their answers.
- **Brand**: when the Brand section says there is no brand yet, offer to make one with a
  design tool (such as the designer skill or a design app), then record its colours, logo
  files and fonts in the section. Don't make up a brand.

To see what belongs in a section, run `sureship rules template`: it prints the template with a
note under each section. Then run `sureship rules check` and fix what it lists. **Never confirm the house rules for
the user** and never write the `Confirmed by` line yourself. Tell them to read the house rules
and run `sureship rules confirm` themselves, in their own terminal; it asks them to type their
name, and it refuses to run from your shell.

## Steps

1. Run `sureship init --dry-run` (with `--new --answers <file>` or `--from-code` from the
   onboarding above) and show the user what it would add and which gates it found.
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
6. Tell the user the steps that are theirs:
   - read the house rules and run `sureship rules confirm` in their own terminal;
   - commit the new files and merge them into the base branch;
   - in GitHub, **Settings > Branches**, require the `sureship/verdict` status check on that
     branch. Without this the check reports but doesn't block.

Once both are done, run `sureship doctor` to confirm the setup and report what it finds.

Never change branch protection or repository settings yourself.
