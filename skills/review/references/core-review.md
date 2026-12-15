# Core review checklist

Generic questions for every pull request, in any language. The project's own rule file adds
what is specific to it. A finding still needs "what breaks, for whom, when"; style alone is not
a finding.

## 1. Does it do what it says

- Read the linked issue or spec, if any. Every acceptance point is met, or the gap is a finding.
- Look for what the change should have touched but didn't: other callers of a changed function,
  other places that copy the same logic, docs, config, migrations.
- A guide or README that the change makes wrong is a finding.

## 2. Correctness

- Edge cases: empty, one, many, very large; missing or null values; time zones and calendar
  days versus instants; rounding of money; text in other scripts.
- Errors: failures are handled or passed up with their cause, never swallowed on a write path.
  Cleanup runs on every path (finally, defer, using).
- Concurrency: shared state, retries that repeat a write, two requests at once, ordering
  assumptions.
- Data changes: migrations are reversible or say why not, run safely on a large table, and
  match the code that uses them.

## 3. Tests and evidence

- New behaviour has a test, and that test fails without the change.
- A bug fix comes with a test that reproduces the bug.
- No test was deleted, skipped or weakened to make the build pass.
- Required gates passed on the reviewed commit. A gate that didn't run is never a pass.

## 4. Security pass

Run this on every change that handles input, identity, money, files, network or secrets.
Mark it `not-applicable` only for changes with none of these (docs, tests only, styles).

- Input: validated at the boundary; no injection into SQL, shell, HTML, file paths or URLs.
- Identity: every new route or action checks who is asking and what they may touch;
  one user can't reach another user's or tenant's data by changing an id.
- Secrets: none in code, logs, error messages or client bundles.
- Dependencies: new packages are well known, pinned, and needed.
- Outbound requests and redirects: no user-controlled destination without an allow list.

## 5. Change hygiene

- The pull request does one thing. Unrelated changes are a minor finding.
- Generated files, lock files and formatting changes are expected, not noise in the logic.
- No debug output, commented-out code or leftover TODOs on the changed lines.
