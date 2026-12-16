---
title: Writing your project's rules
---

# Writing your project's rules

Sureship's review is generic: tests, security, and whether the change does what it says.
Everything that is true only of your codebase goes in one file, `.sureship/rules.md` (the
`rules` setting can move it). Every stage reads it, and the reviewer checks each pull request
against it.

Start from the template:

```
npx sureship rules template                  # print it, with what goes in each section
npx sureship rules template --out .sureship/rules.md   # write it to a new file
npx sureship rules template --list           # the filled-in examples that ship
npx sureship rules template --example <name> # print one
```

`--out` takes a path from the project's root, ending in `.md`, and writes only a file that
isn't there yet. The guidance in the template is in HTML comments: delete them before you
confirm, because the confirmation covers them too. If you already have a rule file, print the
template and copy what you need; `sureship init` adds any house-rule section a file is missing
and keeps every other line.

## The file in three parts

1. **The house rules**: six fixed sections, Stack, Naming, Folders, Migrations, Brand and
   Off-limits. They say how the project is built. New work waits until every one is filled in
   and a person has confirmed them with `sureship rules confirm`. Editing any of them makes
   them unconfirmed again. The Brand section is what the polish check holds screen work to.
2. **Rules**: the review rules. Each one is a list item, grouped under `###` headings by area.
   Adding one never needs a new confirmation.
3. **Paths that need a person's sign-off**: the `risk.humanSignoff` paths in
   `.sureship/config.json`, written out with why each needs a person. A change there merges
   only after a person approves the pull request on its latest commit.

`sureship retro` adds rules that review keeps finding under a fourth heading, "Rules from
lessons", once a person accepts them.

## A good review rule

Write each rule in three parts:

```
- **Amounts are integers in minor units (cents).** Why: a float on a price field rounds,
  and the error reaches invoices. See: `src/money.ts`.
```

- **The rule**, said plainly enough that a newcomer, person or agent, can follow it.
- **Why**: what goes wrong when it is broken. A reviewer judges cases the rule didn't foresee
  by its reason, so `sureship rules check` notes every rule under `## Rules` that gives none
  (the rules retro adds have their own format). The note never stops work.
- **See**: the file that shows the right way, or the check that enforces it.

Start with the rules that have already cost you something, and keep the file short: every
stage loads it. Put long how-tos in your own guides (CLAUDE.md, AGENTS.md, `docs/`) and point to
them. A rule like "follow best practices" checks nothing.

## Examples

`sureship rules template --list` names the examples that ship with this version. An example is
never confirmed: copy its shape, write what is true of your own code, and confirm your own.
