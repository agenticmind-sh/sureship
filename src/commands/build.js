// `sureship build start <name>`: check the spec and the clash check again, then make the
// build's branch and worktree and record that the build started.
// `sureship build stop <name> --file --symbol --expected --actual`: the coding agent's report
// that the code contradicts the spec. The build can't open its pull request until the spec is
// fixed and passes again.
// `sureship build open <name>`: push the branch and open the pull request, whose body carries
// the spec's verification table, then link the work item to it.
// `sureship fix start <name>`: a small change with no spec, on the review-only path, in its own
// branch and worktree. `fix open` is `build open`, with a size limit instead of the spec.
//
// The build is checked when it starts and again when it opens: the receipt in work.json is not
// signed, so the check itself, run now, is what counts.

import { existsSync } from 'node:fs';
import { relative, isAbsolute } from 'node:path';
import { git, tryGit, defaultBranch } from '../git.js';
import { PATHS, assertCanStart, saveItem, syncBuild } from '../state.js';
import { loadWork, saveWork, createWork, linkWork, itemForWork, withSigners, workFile, assertSlug, WORK_FILE } from '../work.js';
import { rulesFileOf } from '../config.js';
import { insideProject } from '../tree.js';
import { signers } from './concept.js';
import { runSpecCheck } from './spec.js';
import { runClaimsCheck } from './claims.js';
import { branchFor, worktreeFor, excludeLocally, loadContradictions, saveContradictions, openContradictions, renderContradiction, pullBody, contradictionsFile, FIX_LIMITS } from '../build.js';

const who = (root, by) => (by || tryGit(['config', 'user.name'], root) || '').trim() || null;

function baseOf(root, config, base) {
  return base || config?.baseBranches?.[0] || defaultBranch(root);
}

/** What the build stage needs to hold now: the earlier stages, the spec check and the clash check. */
async function checkReady(root, work, { gh, offline, config, env, branch }) {
  const problems = [];
  const notes = [];
  const ctx = withSigners({ root, rulesFile: rulesFileOf(root) }, signers(root, { config, env }));
  const item = itemForWork(root, work, ctx);
  try {
    assertCanStart(item, 'build', ctx);
  } catch (e) {
    problems.push(e.message);
  }
  const spec = runSpecCheck(root, { slug: work.slug, config, env, record: false });
  if (!spec.ok) problems.push(...spec.problems.map((p) => `spec check: ${p}`));
  else if (spec.phases.length) problems.push(`${spec.file} is a program: its phases are built one at a time by \`sureship program\`, which arrives in 0.4. Build a single pull request from a spec.md`);
  else if (work.passed?.spec?.digest !== spec.digest) problems.push(`spec check: ${spec.file} is not the file that passed: run \`sureship spec check ${work.slug}\` again`);
  const claims = await runClaimsCheck(root, { slug: work.slug, gh, offline, env, branch });
  problems.push(...claims.problems.map((p) => `clash check: ${p}`));
  for (const h of claims.clashes) problems.push(`clash check: ${h.kind} ${h.value} is already claimed by ${h.pr == null ? `${h.slug} on ${h.where}` : `#${h.pr} (${h.slug})`}`);
  for (const h of claims.shared) notes.push(`${h.value} is also claimed by #${h.pr} (${h.slug}): agree with its owner who changes it first`);
  notes.push(...claims.notes);
  return { problems, notes, spec, ctx, item };
}

function uncommitted(root, rel) {
  return tryGit(['status', '--porcelain', '--untracked-files=all', '--', rel], root) || '';
}

/** Make the branch and worktree from this checkout's HEAD. Returns { dir, problem }. */
function makeWorktree(root, slug, branch, config) {
  if (tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], root)) {
    return { problem: `the branch ${branch} already exists: the build may have started already (\`git worktree list\`), or delete the branch first` };
  }
  const dir = worktreeFor(root, slug, config);
  if (existsSync(dir)) return { problem: `${dir} already exists: remove it, or set "worktrees" in .sureship/config.json` };
  const rel = relative(root, dir);
  const inside = rel && !rel.startsWith('..') && !isAbsolute(rel);
  git(['worktree', 'add', '--quiet', '-b', branch, dir, 'HEAD'], root);
  if (inside) excludeLocally(root, rel.split('\\').join('/').replace(new RegExp(`/${slug}$`), ''));
  return { dir };
}

function commitIn(dir, files, message) {
  git(['add', '--', ...files], dir);
  git(['commit', '--quiet', '-m', message, '--', ...files], dir);
  return git(['rev-parse', 'HEAD'], dir);
}

function result(slug, kind, over = {}) {
  return { slug, kind, ok: false, branch: null, base: null, worktree: null, pr: null, url: null, rows: 0, problems: [], notes: [], ...over };
}

/** Check, then start the build: branch `sureship/<name>` in its own worktree. */
export async function runBuildStart(root, { slug, gh, offline = null, config = {}, env = process.env, base, by, now = new Date() } = {}) {
  const work = loadWork(root, slug);
  if (!work) throw new Error(`no work item "${slug}": start one with \`sureship work new ${slug} --path full\``);
  const out = result(slug, 'build');
  if (!PATHS[work.path].includes('build')) {
    out.problems.push(`work item "${slug}" is on the ${work.path} path, which has no build stage: a small change with no spec is \`sureship fix start <name>\``);
    return out;
  }
  if (work.pr) out.problems.push(`work item "${slug}" already has pull request #${work.pr}`);
  else if (work.build) out.problems.push(`the build of "${slug}" already started on ${work.build.branch}`);
  if (out.problems.length) return out;
  const branch = branchFor(slug);
  const r = await checkReady(root, work, { gh, offline, config, env, branch });
  out.problems.push(...r.problems);
  out.notes.push(...r.notes);
  const folder = workFile(slug, '').replace(/\/$/, '');
  if (!out.problems.length && uncommitted(root, folder)) out.problems.push(`${folder} has changes that aren't committed: commit them, so the build starts from the spec that passed`);
  if (out.problems.length) return out;
  out.base = baseOf(root, config, base);
  const made = makeWorktree(root, slug, branch, config);
  if (made.problem) {
    out.problems.push(made.problem);
    return out;
  }
  const built = loadWork(made.dir, slug);
  built.build = { kind: 'build', branch, base: out.base, startedAt: now.toISOString(), by: who(root, by), spec: r.spec.digest };
  saveWork(made.dir, built);
  commitIn(made.dir, [workFile(slug, WORK_FILE)], `Start building ${slug}`);
  recordStarted(made.dir, built, r.ctx, now);
  return { ...out, ok: true, branch, worktree: made.dir, rows: r.spec.rows.length };
}

/** The local cache says the build started; the pull request is what finishes it. */
function recordStarted(dir, work, ctx, now) {
  const item = itemForWork(dir, work, { ...ctx, root: dir });
  const at = now.toISOString();
  item.steps.build = { status: 'pending', sha: item.sha, pr: null, at, source: 'build start' };
  item.history.push({ step: 'build', status: 'pending', sha: item.sha, at });
  saveItem(dir, item);
}

/** A small change with no spec: a work item on the review-only path, in its own worktree. */
export async function runFixStart(root, { slug, title, config = {}, base, by, now = new Date() } = {}) {
  assertSlug(slug);
  const out = result(slug, 'fix');
  if (loadWork(root, slug)) {
    out.problems.push(`work item "${slug}" already exists: pick another name for the fix`);
    return out;
  }
  out.base = baseOf(root, config, base);
  const branch = branchFor(slug);
  const made = makeWorktree(root, slug, branch, config);
  if (made.problem) {
    out.problems.push(made.problem);
    return out;
  }
  const { work } = createWork(made.dir, { slug, title, path: 'review-only', owner: who(root, by), now });
  work.build = { kind: 'fix', branch, base: out.base, startedAt: now.toISOString(), by: who(root, by) };
  saveWork(made.dir, work);
  commitIn(made.dir, [workFile(slug, WORK_FILE)], `Start fix ${slug}`);
  return { ...out, ok: true, branch, worktree: made.dir };
}

/** Record that the code contradicts the spec. The build stops here until the spec is fixed. */
export function runBuildStop(root, { slug, file, symbol, expected, actual, task = null, by, now = new Date() } = {}) {
  const work = loadWork(root, slug);
  if (!work) throw new Error(`no work item "${slug}"`);
  if (work.build?.kind !== 'build' || !work.passed?.spec) throw new Error(`work item "${slug}" has no build from a spec: a contradiction is reported against the spec the build follows`);
  const fields = { file, symbol, expected, actual };
  const missing = Object.entries(fields).filter(([, v]) => typeof v !== 'string' || !v.trim()).map(([k]) => `--${k}`);
  if (missing.length) throw new Error(`a contradiction names the file, symbol, expected and actual: give ${missing.join(', ')}`);
  const data = loadContradictions(root, slug);
  const item = {
    file: insideProject(file.trim()),
    symbol: symbol.trim(),
    expected: expected.trim(),
    actual: actual.trim(),
    task: task == null ? null : Number(task),
    spec: work.passed.spec.digest,
    at: now.toISOString(),
    by: who(root, by),
  };
  if (item.task != null && !(Number.isInteger(item.task) && item.task >= 1)) throw new Error(`--task must be a task number from the spec (got "${task}")`);
  data.items.push(item);
  const rel = saveContradictions(root, slug, data);
  return { file: rel, contradiction: item, open: openContradictions(data, work.passed.spec.digest).length };
}

/** Changed files and lines on this branch since `base`, the work folder left out. */
function changes(root, base, slug) {
  const ref = tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`], root) ? `origin/${base}` : base;
  const folder = `${workFile(slug, '')}`;
  const stat = tryGit(['diff', '--numstat', `${ref}...HEAD`], root);
  if (stat == null) return { ref, error: `can't compare with ${ref}: fetch it, or pass --base` };
  const rows = stat
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'))
    .filter(([, , f]) => !f.startsWith(folder));
  const lines = rows.reduce((n, [a, d]) => n + (Number(a) || 0) + (Number(d) || 0), 0);
  return { ref, files: rows.map((r) => r[2]), lines };
}

function pushBranch(root, branch) {
  git(['push', '--quiet', '-u', 'origin', branch], root);
}

/** Push the branch and open its pull request (or find the one already open), then link the work item. */
export async function runBuildOpen(root, { slug, gh, offline = null, config = {}, env = process.env, title, summary = '', draft = false, push = pushBranch } = {}) {
  const work = loadWork(root, slug);
  if (!work) throw new Error(`no work item "${slug}"`);
  const kind = work.build?.kind ?? (PATHS[work.path].includes('build') ? 'build' : 'fix');
  const out = result(slug, kind);
  if (!work.build) {
    out.problems.push(`the build of "${slug}" hasn't started: run \`sureship ${kind} start ${slug}\` and work in its worktree`);
    return out;
  }
  out.branch = work.build.branch;
  out.base = work.build.base;
  if (work.pr) {
    out.problems.push(`work item "${slug}" already has pull request #${work.pr}`);
    return out;
  }
  const here = tryGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], root);
  if (here !== out.branch) {
    out.problems.push(`this checkout is on ${here ?? 'no branch'}, not ${out.branch}: run it in the build's worktree`);
    return out;
  }
  if (!gh) {
    out.problems.push(`can't open a pull request without GitHub${offline ? ` (${offline})` : ''}`);
    return out;
  }
  if (uncommitted(root, '.')) out.problems.push('there are changes or new files that aren\'t committed: commit them first, so the pull request has what was built');
  const diff = changes(root, out.base, slug);
  if (diff.error) out.problems.push(diff.error);
  else if (!diff.files.length) out.problems.push(`nothing is built yet: the branch changes no file outside ${workFile(slug, '')} since ${diff.ref}`);
  let r = null;
  if (kind === 'build') {
    r = await checkReady(root, work, { gh, offline, config, env, branch: out.branch });
    out.problems.push(...r.problems);
    out.notes.push(...r.notes);
    const open = openContradictions(loadContradictions(root, slug), work.passed?.spec?.digest);
    for (const c of open) out.problems.push(`the code contradicts the spec: ${renderContradiction(c)}. Fix the spec, pass \`sureship spec check ${slug}\` again, then go on`);
  } else if (diff.files?.length && (diff.files.length > FIX_LIMITS.files || diff.lines > FIX_LIMITS.lines)) {
    out.problems.push(`this is bigger than a fix (${diff.files.length} files, ${diff.lines} lines changed; a fix is at most ${FIX_LIMITS.files} files and ${FIX_LIMITS.lines} lines): give it a spec on the full path instead`);
  }
  if (out.problems.length) return out;

  push(root, out.branch);
  const body = pullBody({ work, kind, specFile: r?.spec.file, specDigest: r?.spec.digest, anchor: r?.spec.anchor, tasks: r?.spec.tasks ?? [], rows: r?.spec.rows ?? [], summary });
  let pr = await gh.findOpenPull(out.branch);
  if (pr) out.notes.push(`#${pr.number} was already open for ${out.branch}: linked it, and left its body as it is`);
  else pr = await gh.createPull({ title: String(title || work.title), head: out.branch, base: out.base, body, draft: Boolean(draft) });
  linkWork(root, slug, pr.number);
  commitIn(root, [workFile(slug, WORK_FILE)], `Link ${slug} to #${pr.number}`);
  push(root, out.branch);
  const linked = loadWork(root, slug);
  const ctx = r?.ctx ?? { root };
  saveItem(root, syncBuild(itemForWork(root, linked, ctx), ctx, 'build open'));
  return { ...out, ok: true, pr: pr.number, url: pr.url ?? null, rows: r?.spec.rows.length ?? 0, body };
}

export function renderBuild(r, verb) {
  const lines = [];
  if (!r.ok) {
    lines.push(`sureship ${r.kind} ${verb} ${r.slug}: REFUSED`);
    for (const p of r.problems) lines.push(`  - ${p}`);
  } else if (verb === 'start') {
    lines.push(`sureship ${r.kind} start ${r.slug}: started on ${r.branch} in ${r.worktree}, to merge into ${r.base}.`);
    lines.push(r.kind === 'build'
      ? `Build what the spec says, in that worktree. If the code contradicts it, stop and run \`sureship build stop ${r.slug} --file <f> --symbol <s> --expected <e> --actual <a>\`. Then \`sureship build open ${r.slug}\`.`
      : `Make the change in that worktree, commit it, then \`sureship fix open ${r.slug}\`.`);
  } else {
    lines.push(`sureship ${r.kind} open ${r.slug}: pull request #${r.pr} is open${r.url ? ` (${r.url})` : ''}${r.rows ? ` with ${r.rows} verification row${r.rows === 1 ? '' : 's'} for the review` : ''}.`);
  }
  for (const n of r.notes) lines.push(`Note: ${n}`);
  return lines.join('\n');
}

export function renderStop(r, slug) {
  return `sureship build stop ${slug}: recorded in ${r.file}: ${renderContradiction(r.contradiction)}.\nThe build waits on the spec: fix ${workFile(slug, 'spec.md')} (or the concept), pass \`sureship spec check ${slug}\` again, then go on. ${r.open} open report${r.open === 1 ? '' : 's'}.`;
}

export { contradictionsFile };
