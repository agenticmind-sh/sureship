---
name: doctor
description: Check that Sureship is set up so it really guards merges - the settings, the reviewer signing key, the workflow and whether sureship/verdict is a required check. Use when the user asks whether Sureship is set up right, when a review or merge fails for a setup reason, after init, or runs /sureship:doctor.
---

# Check the setup

`sureship doctor` checks everything the gate depends on and changes nothing:

- the settings in `.sureship/config.json`, and that the same settings are on each guarded
  branch, since the check reads them from there;
- the reviewer keys in the settings, and the signing key on this machine;
- the workflow that publishes `sureship/verdict`, and that it is on the guarded branch;
- that `sureship/verdict` is a required check on each guarded branch;
- that the progress cache stays out of git, and that the lessons can be read.

Run the CLI as the init skill describes. Below it is written as `sureship`.

## Steps

1. Run `sureship doctor`. Without GitHub access it says what it skipped; tell the user.
2. Report the problems (`FAIL`) first, each with its reason and fix, in the words doctor
   gives. Then the warnings. If there are none and the first line says everything is set up,
   say so in one line. If the first line says "Not verified" (exit code 2), say what was
   not verified, plainly: the setup is not confirmed until doctor can read it on GitHub.
   Doctor can't see a ruleset's bypass list, so mention that the user should check it.
3. Fix what is the user's to ask you for, once they say so: a broken settings file, a missing
   workflow (`sureship init` adds only what is missing), a gitignore line, a lesson's format.
4. Leave these to the user, and say so:
   - making a signing key (`sureship keys new`) or changing `reviewers.keys`;
   - fixing a key file's permissions;
   - requiring the check in GitHub's branch settings, which needs a repository admin;
   - merging settings or workflow changes into the guarded branch.
5. Run doctor again after a fix and report the result.

## Never

- Never change branch protection, rulesets or repository settings yourself.
- Never make, copy, print or move a signing key.
- Never set `mode` to `warn` or `off` to make a problem go away.
