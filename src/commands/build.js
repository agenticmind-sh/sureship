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
import { relative, isAbsolute, dirname } from 'node:path';
import { git, tryGit, defaultBranch } from '../git.js';
import { PATHS, assertCanStart, saveItem, syncBuild } from '../state.js';
import { loadWork, saveWork, createWork, linkWork, itemForWork, withSigners, workFile, assertSlug, WORK_FILE, WORK_DIR } from '../work.js';
import { shotsFile, SHOTS_DIR } from '../polish.js';
import { rulesFileOf } from '../config.js';
import { insideProject, writePlainText } from '../tree.js';
import { INVESTIGATIONS_DIR } from '../investigation.js';
import { phaseState, phaseBranch, phaseStem, phasesAfter } from '../program.js';
import { phaseFiles, PROGRAM_FILE } from '../spec.js';
import { signers } from './concept.js';
import { runPolishCheck } from './polish.js';
import { runSpecCheck } from './spec.js';
import { runClaimsCheck } from './claims.js';
import { branchFor, worktreeFor, excludeLocally, loadContradictions, saveContradictions, reportedContradictions, openContradictions, renderContradiction, pullBody, contradictionsFile, FIX_LIMITS, tableMatches, tableInBody, authorText } from '../build.js';

/** A path with a build stage builds from a spec; any other path is a fix. work.json can't say otherwise. */
const kindOf = (work) => (PATHS[work.path].includes('build') ? 'build' : 'fix');

/**
 * The work item's path as the base branch has it. A build's work item is on the base before
 * the build starts, and the branch can't change what the base says; a fix's work item exists
 * only on its branch. Null when the base doesn't have the item.
 */
function pathOnBase(root, base, slug) {
  // where the branch left the base first (the build started there), then the base itself
  const refs = [];
  for (const b of [base, `origin/${base}`]) {
    if (!tryGit(['rev-parse', '--verify', '--quiet', `${b}^{commit}`], root)) continue;
    const fork = tryGit(['merge-base', 'HEAD', b], root);
    if (fork) refs.push(fork.trim());
    refs.push(b);
  }
  for (const ref of refs) {
    const text = tryGit(['show', `${ref}:${workFile(slug, WORK_FILE)}`], root);
    if (text == null) continue;
    try {
      const path = JSON.parse(text).path;
      if (typeof path === 'string') return path;
    } catch {
      // not readable there: try the next
    }
  }
  return null;
}

const who = (root, by) => (by || tryGit(['config', 'user.name'], root) || '').trim() || null;

function baseOf(root, config, base) {
  return base || config?.baseBranches?.[0] || defaultBranch(root);
}

/** What the build stage needs to hold now: the earlier stages, the spec check and the clash check. */
async function checkReady(root, work, { gh, offline, config, env, branch, phase = null }) {
  const problems = [];
  const notes = [];
  const ctx = ctxFor(root, config, env);
  const item = itemForWork(root, work, ctx);
  try {
    assertCanStart(item, 'build', ctx);
  } catch (e) {
    problems.push(e.message);
  }
  let spec = runSpecCheck(root, { slug: work.slug, config, env, record: false });
  if (!spec.ok) problems.push(...spec.problems.map((p) => `spec check: ${p}`));
  else if (spec.phases.length && !phase) problems.push(`${spec.file} is a program: each phase is built in a pull request of its own, started with \`sureship program build ${work.slug}\``);
  else if (!spec.phases.length && phase) problems.push(`the build is for phase ${phase}, but ${spec.file} is one spec, not a program`);
  else if (phase && !spec.phases.includes(phase)) problems.push(`the build is for phase ${phase}, which ${spec.file} doesn't list`);
  else if (work.passed?.spec?.digest !== spec.digest) problems.push(`spec check: ${spec.file} is not the file that passed: run \`sureship spec check ${work.slug}\` again`);
  // a phase's pull request carries its own tasks and rows; the digest stays the program's, phases and all
  if (phase && spec.ok) spec = { ...spec, phase, tasks: spec.tasks.filter((t) => t.phase === phase), rows: spec.rows.filter((r) => r.phase === phase) };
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

/** The build starts from the base branch, so its pull request carries only what it builds. */
function onBase(root, base) {
  const here = tryGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], root);
  return here === base ? null : `this checkout is on ${here ?? 'no branch'}, not ${base}: switch to ${base} first, so the build's pull request carries only what it builds (or pass --base)`;
}

/**
 * Make the branch and worktree from this checkout's HEAD. Returns { dir, problem }.
 * A folder for worktrees inside the project is kept out of git in this clone, so it must be
 * one git has nothing in: never the project itself, .sureship or a folder of the code.
 */
function makeWorktree(root, slug, branch, config, name = slug) {
  if (tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], root)) {
    return { problem: `the branch ${branch} already exists: the build may have started already (\`git worktree list\`), or delete the branch first` };
  }
  const dir = worktreeFor(root, name, config);
  const folder = relative(root, dirname(dir)).split('\\').join('/');
  const inside = folder !== '..' && !folder.startsWith('../') && !isAbsolute(folder);
  if (inside) {
    const work = workFile('x', '').replace(/\/x\/$/, '');
    const tracked = folder && (tryGit(['ls-files', '--', folder], root) || '').trim();
    const own = folder.startsWith('.sureship/') && folder !== work && !folder.startsWith(`${work}/`);
    if (!own || tracked) {
      return { problem: `"worktrees" in .sureship/config.json is ${folder || 'the project itself'}: inside the project, worktrees go in a folder of their own under .sureship that git keeps no files in, such as .sureship/worktrees, or anywhere outside the project` };
    }
  }
  if (existsSync(dir)) return { problem: `${dir} already exists: remove it, or set "worktrees" in .sureship/config.json` };
  git(['worktree', 'add', '--quiet', '-b', branch, dir, 'HEAD'], root);
  if (inside) excludeLocally(root, folder);
  return { dir };
}

/** Undo a worktree whose start failed half way, so the start can run again. */
function dropWorktree(root, dir, branch) {
  tryGit(['worktree', 'remove', '--force', dir], root);
  tryGit(['branch', '-D', branch], root);
}

/** Remove a work item's shots (an earlier phase's) from the checkout; the paths removed. */
function clearShots(dir, slug) {
  const paths = String(tryGit(['ls-files', '-z', '--', shotsFile(slug), `${WORK_DIR}/${slug}/${SHOTS_DIR}`], dir) ?? '').split('\0').filter(Boolean);
  if (paths.length) git(['rm', '-q', '--', ...paths], dir);
  return paths;
}

function commitIn(dir, files, message, removed = []) {
  git(['add', '--', ...files], dir);
  files = [...files, ...removed];
  git(['commit', '--quiet', '-m', message, '--', ...files], dir);
  return git(['rev-parse', 'HEAD'], dir);
}

function result(slug, kind, over = {}) {
  return { slug, kind, ok: false, branch: null, base: null, worktree: null, pr: null, url: null, rows: 0, problems: [], notes: [], ...over };
}

/** Check, then start the build: branch `sureship/<name>` in its own worktree. */
export async function runBuildStart(root, { slug, gh, offline = null, config = {}, env = process.env, base, by, program = false, now = new Date() } = {}) {
  const work = loadWork(root, slug);
  if (!work) throw new Error(`no work item "${slug}": start one with \`sureship work new ${slug} --path full\``);
  const out = result(slug, 'build');
  if (!PATHS[work.path].includes('build')) {
    out.problems.push(`work item "${slug}" is on the ${work.path} path, which has no build stage: a small change with no spec is \`sureship fix start <name>\``);
    return out;
  }
  const listed = programPhases(root, slug);
  let phase = null;
  let branch = branchFor(slug);
  if (listed && program) {
    const next = await nextPhaseToStart(root, work, listed, { gh, offline });
    out.problems.push(...next.problems);
    phase = next.phase;
    if (phase) branch = phaseBranch(slug, phase);
  } else if (program) out.problems.push(`"${slug}" has no ${PROGRAM_FILE}: a single spec is built with \`sureship build start ${slug}\``);
  else if (work.pr) out.problems.push(`work item "${slug}" already has pull request #${work.pr}`);
  else if (work.build) out.problems.push(`the build of "${slug}" already started on ${work.build.branch}`);
  if (out.problems.length) return out;
  const r = await checkReady(root, work, { gh, offline, config, env, branch, phase: listed ? phase : null });
  out.problems.push(...r.problems);
  out.notes.push(...r.notes);
  const folder = workFile(slug, '').replace(/\/$/, '');
  if (!out.problems.length && uncommitted(root, folder)) out.problems.push(`${folder} has changes that aren't committed: commit them, so the build starts from the spec that passed`);
  if (out.problems.length) return out;
  out.base = baseOf(root, config, base);
  const off = onBase(root, out.base);
  // git can't hold the branch sureship/<name> beside the phases' sureship/<name>/<phase>
  const clash = phase ? tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branchFor(slug)}`], root) : null;
  const made = off ? { problem: off } : clash ? { problem: `the branch ${branchFor(slug)} exists, so git can't make ${branch} for the phase: rename or delete ${branchFor(slug)} first` } : makeWorktree(root, slug, branch, config, phase ? `${slug}--${phaseStem(phase)}` : slug);
  if (made.problem) {
    out.problems.push(made.problem);
    return out;
  }
  try {
    const built = loadWork(made.dir, slug);
    const cleared = [];
    if (phase) {
      // the phase before this one is merged: it moves to the list of built phases
      const done = phasesAfter(built);
      if (done.length) built.phases = done;
      built.pr = null;
      // screen work belongs to the phase that did it: the next phase names its own screens
      if (built.polish) delete built.polish;
      cleared.push(...clearShots(made.dir, slug));
    }
    built.build = { kind: 'build', branch, base: out.base, startedAt: now.toISOString(), by: who(root, by), spec: r.spec.digest, ...(phase ? { phase } : {}) };
    saveWork(made.dir, built);
    commitIn(made.dir, [workFile(slug, WORK_FILE)], phase ? `Start building ${slug}, ${phase}` : `Start building ${slug}`, cleared);
    recordStarted(made.dir, built, r.ctx, now);
  } catch (e) {
    dropWorktree(root, made.dir, branch);
    throw e;
  }
  return { ...out, ok: true, branch, worktree: made.dir, rows: r.spec.rows.length, ...(phase ? { phase } : {}) };
}

/** The phases a work item's program lists, read from this checkout, or null when it has none. */
function programPhases(root, slug) {
  const text = tryGit(['show', `HEAD:${workFile(slug, PROGRAM_FILE)}`], root);
  return text == null ? null : phaseFiles(text);
}

/**
 * The phase to start next: the first one this checkout's record hasn't built. The phase before
 * it has to be merged, and GitHub must have no pull request for the next one yet (a merge this
 * checkout hasn't pulled). Returns { phase, problems }.
 */
async function nextPhaseToStart(root, work, listed, { gh, offline }) {
  const problems = [];
  const st = phaseState(listed, work);
  if (!gh) return { phase: null, problems: [`can't start a phase without GitHub${offline ? ` (${offline})` : ''}: it checks the phase before is merged`] };
  if (work.build && !st.current) problems.push(`the build of "${work.slug}" started on ${work.build.branch} as one pull request, not by phase`);
  else if (st.current && !work.pr) problems.push(`phase ${st.current} already started on ${work.build.branch}: open its pull request with \`sureship build open ${work.slug}\` in its worktree`);
  else if (st.current) {
    const pr = await gh.getPR(work.pr);
    if (!pr.merged) problems.push(`phase ${st.current} is pull request #${work.pr}, which isn't merged yet: merge it, pull it into this checkout, then start the next phase`);
  } else if (work.pr) problems.push(`work item "${work.slug}" already has pull request #${work.pr}`);
  if (problems.length) return { phase: null, problems };
  if (!st.next) return { phase: null, problems: [`every phase of "${work.slug}" is built: nothing is left to start`] };
  const earlier = (await gh.findPulls(phaseBranch(work.slug, st.next))).find((p) => p.state === 'open' || p.merged);
  if (earlier) problems.push(`#${earlier.number} is already ${earlier.merged ? 'merged' : 'open'} for ${st.next}: ${earlier.merged ? 'pull the base branch into this checkout' : 'the phase has started'}, then run \`sureship program next ${work.slug}\``);
  return { phase: problems.length ? null : st.next, problems };
}

/** The local cache says the build started; the pull request is what finishes it. */
function recordStarted(dir, work, ctx, now) {
  const item = itemForWork(dir, work, { ...ctx, root: dir });
  const at = now.toISOString();
  item.steps.build = { status: 'pending', sha: item.sha, pr: null, at, source: 'build start' };
  item.history.push({ step: 'build', status: 'pending', sha: item.sha, at });
  saveItem(dir, item);
}

/**
 * A small change with no spec: a work item on the review-only path, in its own branch and worktree. `carry` is { path: text } of files to add to the
 * fix's first commit, such as the investigation that found its cause.
 */
export async function runFixStart(root, { slug, title, config = {}, base, by, investigation = null, carry = {}, polish = null, now = new Date() } = {}) {
  assertSlug(slug);
  const out = result(slug, 'fix');
  if (loadWork(root, slug)) {
    out.problems.push(`work item "${slug}" already exists: pick another name for the fix`);
    return out;
  }
  out.base = baseOf(root, config, base);
  const branch = branchFor(slug);
  const off = onBase(root, out.base);
  const made = off ? { problem: off } : makeWorktree(root, slug, branch, config);
  if (made.problem) {
    out.problems.push(made.problem);
    return out;
  }
  try {
    const { work } = createWork(made.dir, { slug, title, path: 'review-only', owner: who(root, by), now });
    work.build = { kind: 'fix', branch, base: out.base, startedAt: now.toISOString(), by: who(root, by) };
    if (investigation) work.investigation = investigation;
    if (polish) work.polish = polish;
    saveWork(made.dir, work);
    for (const [rel, text] of Object.entries(carry)) writePlainText(made.dir, rel, text);
    commitIn(made.dir, [workFile(slug, WORK_FILE), ...Object.keys(carry)], `Start fix ${slug}`);
  } catch (e) {
    dropWorktree(root, made.dir, branch);
    throw e;
  }
  return { ...out, ok: true, branch, worktree: made.dir };
}

/** Record that the code contradicts the spec. The build stops here until the spec is fixed. */
export function runBuildStop(root, { slug, file, symbol, expected, actual, task = null, by, now = new Date() } = {}) {
  const work = loadWork(root, slug);
  if (!work) throw new Error(`no work item "${slug}"`);
  if (kindOf(work) !== 'build' || work.build?.kind !== 'build' || !work.passed?.spec) throw new Error(`work item "${slug}" has no build from a spec: a contradiction is reported against the spec the build follows`);
  if (task === true || task === '') throw new Error('--task needs a task number from the spec');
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
  // committed, so the report stays on the branch's history whatever happens to the file
  commitIn(root, [rel], `Report a contradiction in ${slug}: ${item.symbol}`);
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
    // the work folder and investigation reports are records, not the change
    .filter(([, , f]) => !f.startsWith(folder) && !f.startsWith(`${INVESTIGATIONS_DIR}/`));
  const lines = rows.reduce((n, [a, d]) => n + (Number(a) || 0) + (Number(d) || 0), 0);
  const binary = rows.filter(([a]) => a === '-').length;
  return { ref, files: rows.map((r) => r[2]), lines, binary };
}

function pushBranch(root, branch) {
  git(['push', '--quiet', '-u', 'origin', branch], root);
}

/** The one commit the remote doesn't have is the link to #pr, and it changes only work.json. */
function onlyTheLink(root, branch, slug, pr) {
  const remote = `refs/remotes/origin/${branch}`;
  if (!tryGit(['rev-parse', '--verify', '--quiet', remote], root)) return false;
  const shas = (tryGit(['rev-list', `${remote}..HEAD`], root) || '').split('\n').filter(Boolean);
  if (shas.length !== 1) return false;
  const subject = (tryGit(['log', '-1', '--format=%s', shas[0]], root) || '').trim();
  const files = (tryGit(['diff-tree', '--no-commit-id', '--name-only', '-r', shas[0]], root) || '').split('\n').filter(Boolean);
  return subject === `Link ${slug} to #${pr}` && files.length === 1 && files[0] === workFile(slug, WORK_FILE);
}

/** Commits on the branch that its remote copy doesn't have yet (or no remote copy at all). */
function unpushed(root, branch) {
  const remote = `refs/remotes/origin/${branch}`;
  if (!tryGit(['rev-parse', '--verify', '--quiet', remote], root)) return true;
  return Number(tryGit(['rev-list', '--count', `${remote}..HEAD`], root) || 0) > 0;
}

function pushFailed(pr, branch, e) {
  return `pull request #${pr} is open and linked, but pushing ${branch} failed (${String(e.message || e).split('\n')[0]}): run \`sureship build open\` again to push it`;
}

function ctxFor(root, config, env) {
  return withSigners({ root, rulesFile: rulesFileOf(root) }, signers(root, { config, env }));
}

/** Push the branch and open its pull request (or find the one already open), then link the work item. */
export async function runBuildOpen(root, { slug, gh, offline = null, config = {}, env = process.env, title, summary = '', draft = false, push = pushBranch } = {}) {
  const work = loadWork(root, slug);
  if (!work) throw new Error(`no work item "${slug}"`);
  const onBaseBranch = work.build?.base ? pathOnBase(root, work.build.base, slug) : null;
  if (onBaseBranch && PATHS[onBaseBranch] && onBaseBranch !== work.path) {
    const out = result(slug, kindOf({ path: onBaseBranch }), { branch: work.build.branch, base: work.build.base });
    out.problems.push(`${workFile(slug, WORK_FILE)} puts "${slug}" on the ${work.path} path, but ${work.build.base} has it on the ${onBaseBranch} path: a build can't change its own path`);
    return out;
  }
  const kind = kindOf(work);
  const out = result(slug, kind);
  if (!work.build) {
    out.problems.push(`the build of "${slug}" hasn't started: run \`sureship ${kind} start ${slug}\` and work in its worktree`);
    return out;
  }
  if (work.build.kind !== kind) {
    out.problems.push(`${workFile(slug, WORK_FILE)} says this is a ${work.build.kind}, but on the ${work.path} path it is a ${kind}: ${kind === 'build' ? 'a build follows its spec' : 'a fix has no spec'}`);
    return out;
  }
  out.branch = work.build.branch;
  out.base = work.build.base;
  const here = tryGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], root);
  if (here !== out.branch) {
    out.problems.push(`this checkout is on ${here ?? 'no branch'}, not ${out.branch}: run it in the build's worktree`);
    return out;
  }
  if (work.pr) {
    // opened before: only the link commit, which the last run couldn't push, may be left to do
    if (!onlyTheLink(root, out.branch, slug, work.pr)) {
      out.problems.push(`work item "${slug}" already has pull request #${work.pr}${unpushed(root, out.branch) ? ': push later commits with `git push`; the review checks them' : ''}`);
      return out;
    }
    const open = gh ? await gh.findOpenPull(out.branch) : null;
    if (!open || open.number !== work.pr) {
      out.problems.push(gh
        ? `work item "${slug}" is linked to #${work.pr}, but ${open ? `#${open.number}` : 'no pull request'} is open for ${out.branch}: a build's pull request comes from \`build open\`, so remove the link from ${workFile(slug, WORK_FILE)} and run it again`
        : `can't check pull request #${work.pr} without GitHub${offline ? ` (${offline})` : ''}`);
      return out;
    }
    // the link commit can be written by hand too: the checks still have to hold
    if (kind === 'build') {
      const r = await checkReady(root, work, { gh, offline, config, env, branch: out.branch, phase: work.build.phase ?? null });
      out.problems.push(...r.problems);
      for (const c of openContradictions(reportedContradictions(root, slug), work.passed?.spec?.digest)) out.problems.push(`the code contradicts the spec: ${renderContradiction(c)}. Fix the spec, pass \`sureship spec check ${slug}\` again, then go on`);
      if (!r.problems.length && !tableMatches(open.body, r.spec.rows, { empty: false })) out.problems.push(`#${work.pr}'s body doesn't carry the spec's verification table: a build's pull request comes from \`build open\``);
      if (out.problems.length) return out;
    }
    try {
      push(root, out.branch);
    } catch (e) {
      out.pr = work.pr;
      out.problems.push(pushFailed(work.pr, out.branch, e));
      return out;
    }
    const ctx = ctxFor(root, config, env);
    saveItem(root, syncBuild(itemForWork(root, work, ctx), ctx, 'build open'));
    out.notes.push(`pull request #${work.pr} was already open: pushed ${out.branch}`);
    return { ...out, ok: true, pr: work.pr };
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
    r = await checkReady(root, work, { gh, offline, config, env, branch: out.branch, phase: work.build.phase ?? null });
    out.problems.push(...r.problems);
    out.notes.push(...r.notes);
    const open = openContradictions(reportedContradictions(root, slug), work.passed?.spec?.digest);
    for (const c of open) out.problems.push(`the code contradicts the spec: ${renderContradiction(c)}. Fix the spec, pass \`sureship spec check ${slug}\` again, then go on`);
  } else if (diff.files?.length && (diff.files.length > FIX_LIMITS.files || diff.lines > FIX_LIMITS.lines)) {
    out.problems.push(`this is bigger than a fix (${diff.files.length} files, ${diff.lines} lines changed; a fix is at most ${FIX_LIMITS.files} files and ${FIX_LIMITS.lines} lines): give it a spec on the full path instead`);
  } else if (diff.binary) {
    out.notes.push(`${diff.binary} binary file${diff.binary === 1 ? '' : 's'} changed: their size isn't counted in the fix's lines`);
  }
  // screen work: a before and an after shot of every screen, and nothing off the brand
  let polished = null;
  if (work.polish) {
    polished = runPolishCheck(root, { slug });
    out.problems.push(...polished.problems.map((p) => `polish: ${p}`));
    out.notes.push(...polished.notes.map((n) => `polish: ${n}`));
  }
  if (out.problems.length) return out;

  let pr = await gh.findOpenPull(out.branch);
  if (pr?.baseRef && pr.baseRef !== out.base) {
    out.problems.push(`#${pr.number} is already open for ${out.branch}, but into ${pr.baseRef}, not ${out.base}: change its base on GitHub, or close it, then run this again`);
    return out;
  }
  if (pr && kind === 'build' && !tableMatches(pr.body, r.spec.rows) && (tableInBody(pr.body) || []).some((row) => row.result)) {
    out.problems.push(`#${pr.number} is already open for ${out.branch}, and its verification table has results filled in that don't match the spec's rows: put the spec's table back in its body, or close it, then run this again`);
    return out;
  }
  push(root, out.branch);
  const screens = polished && { polish: work.polish, shots: polished.shots, repo: gh.repo ?? null, sha: tryGit(['rev-parse', 'HEAD'], root) };
  const body = pullBody({ work, kind, specFile: r?.spec.file, specDigest: r?.spec.digest, anchor: r?.spec.anchor, tasks: r?.spec.tasks ?? [], rows: r?.spec.rows ?? [], phase: r?.spec.phase ?? null, summary, screens });
  if (pr) {
    if (kind === 'build' && !tableMatches(pr.body, r.spec.rows)) {
      // opened by hand: the body gets the spec's table, the author's words kept above it
      const own = [authorText(pr.body), summary.trim()].filter(Boolean).join('\n\n');
      const fresh = pullBody({ work, kind, specFile: r.spec.file, specDigest: r.spec.digest, anchor: r.spec.anchor, tasks: r.spec.tasks, rows: r.spec.rows, phase: r.spec.phase ?? null, summary: own, screens });
      await gh.updatePullBody(pr.number, fresh);
      out.notes.push(`#${pr.number} was already open for ${out.branch}: linked it, and put the spec's verification table in its body`);
    } else out.notes.push(`#${pr.number} was already open for ${out.branch}: linked it, and left its body as it is`);
  } else pr = await gh.createPull({ title: String(title || (work.build.phase ? `${work.title}: ${phaseStem(work.build.phase)}` : work.title)), head: out.branch, base: out.base, body, draft: Boolean(draft) });
  linkWork(root, slug, pr.number);
  commitIn(root, [workFile(slug, WORK_FILE)], `Link ${slug} to #${pr.number}`);
  try {
    push(root, out.branch);
  } catch (e) {
    out.pr = pr.number;
    out.url = pr.url ?? null;
    out.problems.push(pushFailed(pr.number, out.branch, e));
    return out;
  }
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
