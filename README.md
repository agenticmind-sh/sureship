<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/sureship-lockup-dark.svg">
    <img src="docs/assets/sureship-lockup-light.svg" alt="Sureship" width="300">
  </picture>
</p>

<p align="center"><strong>Ship only what's proven.</strong></p>

<p align="center">
  <a href="https://agenticmind-sh.github.io/sureship">Docs</a> ·
  <a href="LICENSE">Apache 2.0</a>
</p>

> **Status: pre-release.** Sureship is being designed in the open. There is no code to install yet.

Sureship is an open-source delivery workflow for coding agents. It takes work
from an idea to a spec, a build, a review and a merge, and it only lets a change
land when a required GitHub check confirms every gate passed.

- **Enforced by default.** A `sureship/verdict` check blocks the merge until the
  review is clean. Warn-only and off modes exist when you need them.
- **An independent reviewer.** The reviewer sees only the code and the spec, and
  every finding cites a file, a line and how to reproduce it.
- **Learns your codebase.** Lessons from reviews are kept by area and loaded only
  when they apply.
- **Any size of project.** Review only, review plus QA, or the full flow from idea
  to merge.

## Planned first release

Version 0.1 covers review and ship on pull requests you already write, as a
Claude Code plugin:

```
/plugin marketplace add agenticmind-sh/sureship
/plugin install sureship@sureship
```

These commands will work once 0.1 is released.

## Licence

Apache 2.0. See [LICENSE](LICENSE).
