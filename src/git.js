import { execFileSync } from 'node:child_process';

export function git(args, cwd = process.cwd()) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function tryGit(args, cwd) {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

export function repoRoot(cwd = process.cwd()) {
  return tryGit(['rev-parse', '--show-toplevel'], cwd) || cwd;
}

export function headSha(cwd) {
  return git(['rev-parse', 'HEAD'], cwd);
}

/** True when tracked files have uncommitted changes (untracked files are ignored). */
export function isDirty(cwd) {
  return git(['status', '--porcelain', '--untracked-files=no'], cwd) !== '';
}

/** Files changed between the merge base with `base` and HEAD. */
export function changedFiles(base, cwd) {
  const out = git(['diff', '--name-only', `${base}...HEAD`], cwd);
  return out ? out.split('\n') : [];
}

export function defaultBranch(cwd) {
  const ref = tryGit(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], cwd);
  if (ref) return ref.replace('refs/remotes/origin/', '');
  for (const b of ['main', 'master', 'trunk', 'develop']) {
    if (tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`], cwd) || tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`], cwd)) return b;
  }
  // a brand-new repo: the branch it is on is the only one there is
  return tryGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd) || 'main';
}
