// `sureship gates`: run the gates a change needs on the current checkout and record the
// evidence for this exact commit in `.sureship/state/`. With --pr, the checkout must be
// the pull request's head, so the evidence can't describe a different commit.

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runGates } from '../evidence.js';
import { headSha, isDirty, changedFiles, tryGit } from '../git.js';
import { short } from '../state.js';

export function evidencePath(root, number) {
  return join(root, '.sureship', 'state', `pr-${number}.evidence.json`);
}

export async function runGatesCommand({ root, config, gh, number, base, only, log = console.log }) {
  if (isDirty(root)) throw new Error('the working tree has uncommitted changes: commit or stash them, so the evidence matches a commit');
  const sha = headSha(root);
  let files;
  if (number) {
    const pr = await gh.getPR(number);
    if (pr.headSha !== sha) throw new Error(`this checkout is at ${short(sha)}, but #${number} is at ${short(pr.headSha)}: check out the pull request's head first`);
    files = await gh.listFiles(number);
  } else {
    const ref = base || `origin/${config.baseBranches[0]}`;
    // a clone that never fetched the base branch has nothing to compare with: say so plainly
    if (!tryGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], root)) {
      throw new Error(base
        ? `there is no commit "${base}" in this clone to compare with: pass a branch or commit that exists`
        : `there is no ${ref} in this clone to compare with: run \`git fetch origin ${config.baseBranches[0]}\`, or pass --base <branch or commit>`);
    }
    // a shallow clone (CI's usual depth of 1) has the branch but not the commit both grew from
    if (!tryGit(['merge-base', ref, 'HEAD'], root)) {
      throw new Error(`this clone has no commit that ${ref} and HEAD share, so the changed files can't be worked out: fetch more history (\`git fetch --unshallow\`, or fetch-depth: 0 in GitHub Actions)`);
    }
    files = changedFiles(ref, root);
  }
  log(`sureship gates: ${files.length} changed file(s) at ${short(sha)}`);
  const evidence = runGates(config, files, {
    cwd: root,
    sha,
    only,
    onResult: (e) => log(`  ${e.status.padEnd(10)} ${e.gate}${e.durationMs != null ? ` (${Math.round(e.durationMs / 1000)}s)` : ''}`),
  });
  const file = evidencePath(root, number || 'local');
  mkdirSync(join(root, '.sureship', 'state'), { recursive: true });
  writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n');
  const failed = evidence.gates.filter((g) => g.required && !['pass', 'flaky', 'not-needed'].includes(g.status));
  return { evidence, file, failed };
}
