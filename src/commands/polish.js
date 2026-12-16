// `sureship polish start <name> --screen <id>[=<where>]...`: screen work as a fix, in its own
// branch and worktree, naming the screens it changes.
// `sureship polish screens <name> --screen ...`: name the screens of a fix or build that has
// started, so its pull request needs their shots.
// `sureship polish shot <name> <screen> --before|--after <image> [--at <commit>]`: record a
// screenshot, committed beside the work item with its git blob and the commit it shows.
// `sureship polish check <name>`: every screen has both shots, they are the ones recorded and
// show the right code, and the colours and fonts the change adds are the brand's.
//
// `fix open` and `build open` run the check for a polish item and put the shots in the pull
// request body; the required check runs it again on GitHub (src/polish.js, polishOfPull).

import { readFileSync, writeFileSync, mkdirSync, unlinkSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { git, tryGit } from '../git.js';
import { loadWork, saveWork, workFile, assertSlug, WORK_FILE } from '../work.js';
import { rulesFileOf } from '../config.js';
import { checkRules } from '../rules.js';
import { runFixStart } from './build.js';
import { parseScreen, imageType, shotPath, shotsFile, readShots, shotProblems, shotOf, brandOf, brandCheck, addedInDiff, codePaths, polishSchema, MAX_SHOT_BYTES, MAX_SCREENS, WHEN } from '../polish.js';
import { validate } from '../schema.js';

const who = (root, by) => (by || tryGit(['config', 'user.name'], root) || '').trim() || null;

/** The screens from --screen values, checked: [{ id, where }]. */
export function screensFrom(values) {
  const list = (Array.isArray(values) ? values : values == null ? [] : [values]).filter((v) => v !== true);
  if (!list.length) throw new Error('name each screen the change touches with --screen <name>, or --screen <name>=<where to find it>');
  const screens = list.map(parseScreen);
  if (screens.length > MAX_SCREENS) throw new Error(`a polish names at most ${MAX_SCREENS} screens: split the work up`);
  const ids = screens.map((s) => s.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) throw new Error(`screen "${dup}" is named twice`);
  return screens;
}

/** Screen work as a fix: `fix start` with the screens recorded in its first commit. */
export async function runPolishStart(root, { slug, title, screens, config = {}, base, by, now = new Date() } = {}) {
  assertSlug(slug);
  const list = screensFrom(screens);
  const r = await runFixStart(root, { slug, title, config, base, by, now, polish: { screens: list } });
  return { ...r, kind: 'fix', screens: list };
}

/** The checkout must be the work item's branch, with the build started. */
function onItemBranch(root, slug) {
  const work = loadWork(root, slug);
  if (!work) throw new Error(`no work item "${slug}" here: run this in its worktree`);
  if (!work.build) throw new Error(`the build of "${slug}" hasn't started: \`sureship polish start\` for screen work as a fix, or \`sureship build start\` from its spec`);
  const here = tryGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], root);
  if (here !== work.build.branch) throw new Error(`this checkout is on ${here ?? 'no branch'}, not ${work.build.branch}: run it in the work item's worktree`);
  return work;
}

/** Name (or rename) the screens of a started fix or build. */
export function runPolishScreens(root, { slug, screens } = {}) {
  assertSlug(slug);
  const work = onItemBranch(root, slug);
  const list = screensFrom(screens);
  const before = JSON.stringify(work.polish ?? null);
  work.polish = { screens: list };
  if (JSON.stringify(work.polish) === before) return { slug, screens: list, changed: false };
  saveWork(root, work);
  git(['add', '--', workFile(slug, WORK_FILE)], root);
  git(['commit', '-q', '-m', `Name the screens of ${slug}`, '--', workFile(slug, WORK_FILE)], root);
  return { slug, screens: list, changed: true };
}

/** Where the branch left its base: the fork point, read from origin/<base> when it is there. */
function forkPoint(root, base) {
  const ref = tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`], root) ? `origin/${base}` : base;
  const fork = tryGit(['merge-base', ref, 'HEAD'], root)?.trim();
  if (!fork) throw new Error(`can't find where this branch left ${ref}: fetch it`);
  return { ref, fork };
}

const lines = (text) => String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);

/** Changed code (outside the work item's record) between two commits. */
function codeBetween(root, a, b, slug) {
  return codePaths(lines(tryGit(['diff', '--name-only', a, b], root)), slug);
}

/**
 * Changed or new code in the checkout that isn't committed. A screenshot saved in the checkout
 * isn't a change to the code: `except` (the image being recorded) and new files that are copies
 * of a recorded shot are left out.
 */
function uncommittedCode(root, slug, except = null) {
  const rows = lines(tryGit(['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=all'], root));
  const shots = readShots(tryGit(['show', `HEAD:${shotsFile(slug)}`], root), slug).shots;
  const blobs = new Set(shots.map((x) => x.blob));
  const files = [];
  for (const row of rows) {
    const file = row.replace(/^\S+\s+/, '').replace(/^"|"$/g, '').split(' -> ').pop();
    if (row.startsWith('??') && file === except) continue;
    if (row.startsWith('??') && blobs.size && blobs.has(tryGit(['hash-object', '--', file], root)?.trim())) continue;
    files.push(file);
  }
  return codePaths(files, slug);
}

const isAncestor = (root, a, b) => tryGit(['merge-base', '--is-ancestor', a, b], root) !== null;

const list3 = (files) => `${files.slice(0, 3).join(', ')}${files.length > 3 ? ', ...' : ''}`;

/**
 * Record a screenshot of one screen. A before shot shows the base's code: HEAD while the
 * branch hasn't changed any code, or --at a commit of the branch that hasn't. An after shot
 * shows HEAD, with everything committed.
 */
export function runPolishShot(root, { slug, screen, when, image, at = null, by, now = new Date() } = {}) {
  assertSlug(slug);
  if (!WHEN.includes(when)) throw new Error('say which shot it is: --before or --after');
  const work = onItemBranch(root, slug);
  if (!work.polish) throw new Error(`"${slug}" names no screens: \`sureship polish screens ${slug} --screen <name>\` first`);
  if (!work.polish.screens.some((s) => s.id === screen)) throw new Error(`"${slug}" doesn't name screen "${screen}" (it names ${work.polish.screens.map((s) => s.id).join(', ')}): add it with \`sureship polish screens\``);
  if (typeof image !== 'string' || !image) throw new Error(`give the screenshot's file: --${when} <image>`);
  const abs = resolve(image);
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`no image at ${image}`);
  const size = statSync(abs).size;
  if (size > MAX_SHOT_BYTES) throw new Error(`${image} is ${Math.round(size / 1024)} KB; a shot is at most ${MAX_SHOT_BYTES / 1024 / 1024} MB: take it smaller, or as JPEG or WebP`);
  const buf = readFileSync(abs);
  // a screenshot saved inside the checkout isn't a change to the code
  const inside = relative(resolve(root), abs);
  const self = inside && !inside.startsWith('..') && !inside.startsWith(sep) ? inside.split(sep).join('/') : null;
  const type = imageType(buf);
  if (!type) throw new Error(`${image} isn't a PNG, JPEG or WebP image`);
  const { fork, ref } = forkPoint(root, work.build.base);
  const head = git(['rev-parse', 'HEAD'], root).trim();
  let sha;
  if (when === 'before') {
    const target = at ? tryGit(['rev-parse', '--verify', '--quiet', `${at}^{commit}`], root)?.trim() : head;
    if (!target) throw new Error(`no commit "${at}" here`);
    if (!isAncestor(root, target, head)) throw new Error(`${at} isn't in this branch's history: a before shot shows a commit the branch is built on`);
    if (!isAncestor(root, fork, target)) throw new Error(`${at ?? 'HEAD'} is older than where the branch left ${ref}: take the before shot from ${fork.slice(0, 7)} or later`);
    const changed = codeBetween(root, fork, target, slug);
    if (changed.length) {
      throw new Error(at
        ? `${at} already changes code (${list3(changed)}): a before shot shows the screen as ${ref} has it`
        : `this branch already changes code (${list3(changed)}), so HEAD isn't the screen before the change. Run the app from ${fork.slice(0, 7)} (where the branch left ${ref}, for example in another worktree), take the shot there, and record it with --at ${fork.slice(0, 7)}`);
    }
    if (!at) {
      const dirty = uncommittedCode(root, slug, self);
      if (dirty.length) throw new Error(`there are changes that aren't committed (${list3(dirty)}), so the screen may already show them: take the before shot from the base's code, then make the change`);
    }
    sha = target;
  } else {
    if (at) throw new Error('an after shot shows HEAD: --at is only for a before shot');
    const dirty = uncommittedCode(root, slug, self);
    if (dirty.length) throw new Error(`there are changes that aren't committed (${list3(dirty)}): commit the change, then take the after shot of what is committed`);
    if (!codeBetween(root, fork, head, slug).length) throw new Error(`the branch doesn't change any code yet: make the change and commit it, then take the after shot`);
    sha = head;
  }
  const file = shotPath(slug, screen, when, type);
  const rel = shotsFile(slug);
  const read = readShots(existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : null, slug);
  if (read.problems.length) throw new Error(read.problems[0]);
  const old = shotOf(read.shots, screen, when);
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), buf);
  const stale = [];
  if (old && old.file !== file && existsSync(join(root, old.file))) {
    unlinkSync(join(root, old.file));
    stale.push(old.file);
  }
  const blob = git(['hash-object', '--', file], root).trim();
  const shot = { screen, when, file, blob, bytes: size, type, sha, at: now.toISOString(), by: who(root, by) };
  const data = { schema: 'sureship/shots@1', shots: [...read.shots.filter((s) => !(s.screen === screen && s.when === when)), shot] };
  writeFileSync(join(root, rel), JSON.stringify(data, null, 2) + '\n');
  git(['add', '-A', '--', file, rel, ...stale], root);
  git(['commit', '-q', '-m', `Record the ${when} shot of ${screen} in ${slug}`, '--', file, rel, ...stale], root);
  return { slug, screen, when, file, blob, sha, type, bytes: size };
}

/**
 * The polish check, run in the work item's worktree: the shots and the brand.
 * Returns { schema, ok, slug, screens, shots, findings, problems, notes }.
 */
export function runPolishCheck(root, { slug } = {}) {
  assertSlug(slug);
  const work = onItemBranch(root, slug);
  const out = { schema: 'sureship/polish-check@1', ok: false, slug, screens: work.polish?.screens ?? [], shots: [], findings: [], problems: [], notes: [] };
  if (!work.polish) {
    out.problems.push(`"${slug}" names no screens: screen work names them with \`sureship polish screens ${slug} --screen <name>\``);
    return out;
  }
  const errors = validate(work.polish, polishSchema);
  if (errors.length) {
    out.problems.push(`${workFile(slug, WORK_FILE)} has a polish record that doesn't match its format: ${errors[0]}`);
    return out;
  }
  const { fork, ref } = forkPoint(root, work.build.base);
  const head = git(['rev-parse', 'HEAD'], root).trim();
  const rel = shotsFile(slug);
  const text = tryGit(['show', `HEAD:${rel}`], root);
  const read = readShots(text, slug);
  out.shots = read.shots;
  out.problems.push(...read.problems);
  const dirty = uncommittedCode(root, slug);
  if (dirty.length) out.problems.push(`there are changes that aren't committed (${list3(dirty)}): the check reads what is committed`);
  const s = shotProblems({ slug, polish: work.polish, shots: read.shots, blobAt: (p) => tryGit(['rev-parse', '--verify', '--quiet', `HEAD:${p}`], root)?.trim() || null });
  out.problems.push(...s.problems);
  out.notes.push(...s.notes);
  for (const screen of work.polish.screens) {
    for (const when of WHEN) {
      const shot = shotOf(read.shots, screen.id, when);
      if (!shot) continue;
      if (!tryGit(['rev-parse', '--verify', '--quiet', `${shot.sha}^{commit}`], root) || !isAncestor(root, shot.sha, head)) {
        out.problems.push(`the ${when} shot of "${screen.id}" was taken at ${shot.sha.slice(0, 7)}, which isn't in this branch's history: take it again`);
        continue;
      }
      if (when === 'after') {
        const moved = codeBetween(root, shot.sha, head, slug);
        if (moved.length) out.problems.push(`the code changed after the after shot of "${screen.id}" was taken (${list3(moved)}): take it again`);
      } else {
        const moved = isAncestor(root, fork, shot.sha) ? codeBetween(root, fork, shot.sha, slug) : null;
        if (moved == null) out.problems.push(`the before shot of "${screen.id}" was taken at ${shot.sha.slice(0, 7)}, which is older than where the branch left ${ref}: take it again`);
        else if (moved.length) out.problems.push(`the before shot of "${screen.id}" shows changed code (${list3(moved)}): take it from the base's code`);
      }
    }
  }
  // the brand: the confirmed house rules on the base as it stands, never the branch's own
  const rulesFile = rulesFileOf(root);
  const rulesText = tryGit(['show', `${ref}:${rulesFile}`], root);
  const rules = checkRules(rulesText, { file: rulesFile });
  if (!rules.ok) out.problems.push(`the house rules on ${ref} aren't filled and confirmed (${rules.problems[0]}), so the screens can't be checked against the brand`);
  else {
    let diff = null;
    try {
      // renames found, so a file that only moved adds nothing; paths written as they are
      diff = execFileSync('git', ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '-M', fork, head], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      out.problems.push(`couldn't read what this branch changes (${String(e.message).split('\n')[0]}), so the brand wasn't checked`);
    }
    if (diff != null) {
      const b = brandCheck(brandOf(rulesText), addedInDiff(diff));
      out.findings = b.findings;
      out.problems.push(...b.problems);
      out.notes.push(...b.notes);
    }
  }
  if (tryGit(['diff', '--quiet', fork, head, '--', rulesFile], root) === null) out.notes.push(`this branch changes ${rulesFile}; the screens are checked against the rules on ${ref}`);
  out.ok = !out.problems.length;
  return out;
}

export function renderPolish(r, verb) {
  const out = [];
  if (verb === 'start') {
    if (!r.ok) {
      out.push(`sureship polish start ${r.slug}: REFUSED`);
      for (const p of r.problems) out.push(`  - ${p}`);
    } else {
      out.push(`sureship polish start ${r.slug}: started on ${r.branch} in ${r.worktree}, to merge into ${r.base}, for ${r.screens.length} screen${r.screens.length === 1 ? '' : 's'} (${r.screens.map((s) => s.id).join(', ')}).`);
      out.push(`First take each screen's before shot from the code as it is: \`sureship polish shot ${r.slug} <screen> --before <image>\`. Then change it, commit, take the after shots (--after), and \`sureship fix open ${r.slug}\`.`);
    }
  } else if (verb === 'screens') {
    out.push(`sureship polish screens ${r.slug}: ${r.changed ? 'recorded' : 'already records'} ${r.screens.map((s) => s.id).join(', ')}.`);
  } else if (verb === 'shot') {
    out.push(`sureship polish shot ${r.slug}: recorded the ${r.when} shot of ${r.screen} (${r.type}, ${Math.max(1, Math.round(r.bytes / 1024))} KB) at ${r.file}, showing ${r.sha.slice(0, 7)}.`);
  } else {
    out.push(`sureship polish check ${r.slug}: ${r.ok ? 'PASSED' : 'REFUSED'}`);
    for (const p of r.problems) out.push(`  - ${p}`);
    if (r.ok) out.push(`${r.screens.length} screen${r.screens.length === 1 ? '' : 's'} with before and after shots; ${r.findings.filter((f) => !f.accepted).length} off-brand colour or font.`);
  }
  for (const n of r.notes ?? []) out.push(`Note: ${n}`);
  return out.join('\n');
}
