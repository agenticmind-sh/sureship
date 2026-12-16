// Work items. Each piece of work has a folder, `.sureship/work/<slug>/`, committed with the
// code so the team shares it. `work.json` there is the record of the item: its title, path,
// owner and pull request. Later stages add their files beside it (concept.md, spec.md).
// Its progress is cached locally in `.sureship/state/<slug>.json`, never committed.
//
// Pull requests reviewed without a work folder (the review-only path from 0.1) are items
// too, named `pr-<n>`, with only the local cache.

import { mkdirSync, writeFileSync, renameSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { assertValid } from './schema.js';
import { PATHS, STAGE_INFO, SUPPORTED_PATHS, newItem, loadItem, itemPr, nextStep, stepHolds, syncBuild, markDone, assertCanStart, saveItem, short } from './state.js';
import { projectTree, hasCommit } from './tree.js';
import { rulesFileOf } from './config.js';
import { checkConfirmationRecord, CONCEPT_FILE } from './concept.js';
import { stageDigest, PROGRAM_FILE, PHASE_RE, phaseFiles } from './spec.js';
import { phaseState } from './program.js';
import { execFileSync } from 'node:child_process';

export const WORK_DIR = '.sureship/work';
export const WORK_FILE = 'work.json';
export const SLUG_PATTERN = '^[a-z0-9][a-z0-9-]{0,62}$';
const RESERVED = /^pr-\d+$/;
const PHASE_PATTERN = PHASE_RE.source;

/** work.json's `polish`: the screens a change touches, and where each one is. */
export const polishSchema = {
  type: 'object',
  required: ['screens'],
  additionalProperties: false,
  properties: {
    screens: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', pattern: SLUG_PATTERN },
          // how to reach it: a route, a URL, or a few words
          where: { type: ['string', 'null'], maxLength: 300 },
        },
      },
    },
  },
};

export const workSchema = {
  type: 'object',
  required: ['schema', 'slug', 'title', 'path', 'createdAt'],
  additionalProperties: false,
  properties: {
    schema: { type: 'string', enum: ['sureship/work@1'] },
    slug: { type: 'string', pattern: SLUG_PATTERN },
    title: { type: 'string', minLength: 1 },
    path: { type: 'string', enum: Object.keys(PATHS) },
    owner: { type: ['string', 'null'] },
    pr: { type: ['integer', 'null'], min: 1 },
    createdAt: { type: 'string', minLength: 1 },
    // the investigation this work came from: .sureship/investigations/<name>.md
    investigation: { type: 'string', pattern: SLUG_PATTERN },
    build: {
      type: 'object',
      required: ['kind', 'branch', 'base', 'startedAt'],
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['build', 'fix'] },
        // a program's phase is built on sureship/<name>/<phase>
        branch: { type: 'string', pattern: '^sureship/[a-z0-9][a-z0-9-]{0,62}(/[a-z0-9][a-z0-9-]{0,62})?$' },
        base: { type: 'string', minLength: 1 },
        startedAt: { type: 'string', minLength: 1 },
        by: { type: ['string', 'null'] },
        spec: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
        // the phase of a program this build is: phases/02-ui.md
        phase: { type: 'string', pattern: PHASE_PATTERN },
      },
    },
    // a program's phases built before the current one, in order, each with its merged pull request
    phases: {
      type: 'array',
      items: { type: 'object', required: ['file', 'pr'], additionalProperties: false, properties: { file: { type: 'string', pattern: PHASE_PATTERN }, pr: { type: 'integer', min: 1 } } },
    },
    passed: {
      type: 'object',
      additionalProperties: false,
      properties: { idea: receiptSchema(), spec: receiptSchema(), qa: receiptSchema() },
    },
    // screen work: the screens it changes, each proven with a before and an after shot (src/polish.js)
    polish: polishSchema,
  },
};

/** The committed proof that a file stage passed its check: which file, its digest, when. */
function receiptSchema() {
  return {
    type: 'object',
    required: ['file', 'digest', 'at'],
    additionalProperties: false,
    properties: {
      file: { type: 'string', minLength: 1 },
      digest: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
      at: { type: 'string', minLength: 1 },
      by: { type: ['string', 'null'] },
    },
  };
}

export function assertSlug(slug) {
  const s = String(slug ?? '');
  if (!new RegExp(SLUG_PATTERN).test(s)) {
    throw new Error(`"${s}" is not a work item name: use lower-case letters, digits and dashes, such as date-format`);
  }
  if (RESERVED.test(s)) throw new Error(`"${s}" is kept for pull requests reviewed without a work folder: pick another name`);
  return s;
}

export function workDir(root, slug) {
  return join(root, WORK_DIR, assertSlug(slug));
}

/** The path, relative to the project, of a file in the item's work folder. */
export function workFile(slug, name) {
  return `${WORK_DIR}/${assertSlug(slug)}/${name}`;
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, file);
}

/** Read a work record. `tree` reads it at a commit; by default from the working tree. */
export function loadWork(root, slug, tree = projectTree(root)) {
  const rel = `${WORK_DIR}/${assertSlug(slug)}/${WORK_FILE}`;
  const buf = tree.read(rel);
  if (!buf) return null;
  let work;
  try {
    work = JSON.parse(buf.toString('utf8'));
  } catch (e) {
    throw new Error(`${rel} is not valid JSON: ${e.message}`);
  }
  assertValid(work, workSchema, rel);
  if (work.slug !== slug) throw new Error(`${rel} says its name is "${work.slug}", but its folder is "${slug}"`);
  return work;
}

/**
 * Every work item with a folder, sorted by name. A record that can't be read is passed to
 * `onError(slug, error)` and left out; without onError it is refused.
 */
export function listWork(root, { tree = projectTree(root), onError } = {}) {
  const out = [];
  for (const slug of tree.dirs(WORK_DIR).filter((d) => new RegExp(SLUG_PATTERN).test(d) && !RESERVED.test(d)).sort()) {
    try {
      const work = loadWork(root, slug, tree);
      if (work) out.push(work);
    } catch (e) {
      if (!onError) throw e;
      onError(slug, e);
    }
  }
  return out;
}

/**
 * The work item that holds pull request `number`, if any. A broken record elsewhere doesn't
 * block an unrelated pull request, but a broken record that may be this one does.
 */
export function workForPr(root, number, tree = projectTree(root), { phases = false } = {}) {
  const broken = [];
  const all = listWork(root, { tree, onError: (slug, e) => broken.push({ slug, e }) });
  // with phases, an earlier phase's pull request of a program counts too (the QA checklist)
  const found = all.find((w) => w.pr === number) || (phases && all.find((w) => (w.phases || []).some((p) => p.pr === number))) || null;
  if (found) return found;
  for (const { slug, e } of broken) {
    if (mayHoldPr(tree, slug, number)) throw new Error(`work item "${slug}" may hold #${number}, but its record can't be read: ${e.message}`);
  }
  return null;
}

function mayHoldPr(tree, slug, number) {
  try {
    return JSON.parse(tree.read(`${WORK_DIR}/${slug}/${WORK_FILE}`).toString('utf8'))?.pr === number;
  } catch {
    return true; // not even JSON: it could be anything
  }
}

export function createWork(root, { slug, title, path, owner = null, pr = null, now = new Date() }) {
  assertSlug(slug);
  if (!PATHS[path]) throw new Error(`unknown path "${path}"`);
  const file = join(workDir(root, slug), WORK_FILE);
  if (projectTree(root).read(`${WORK_DIR}/${slug}/${WORK_FILE}`)) throw new Error(`work item "${slug}" already exists in ${WORK_DIR}/${slug}`);
  if (pr) assertPrFree(root, pr, slug);
  const work = {
    schema: 'sureship/work@1',
    slug,
    title: String(title || slug).trim() || slug,
    path,
    owner: owner || null,
    pr: pr || null,
    createdAt: now.toISOString(),
  };
  assertValid(work, workSchema, file);
  writeJson(file, work);
  return { work, file };
}

/** Link a work item to its pull request. A work item has one pull request. */
export function linkWork(root, slug, pr) {
  if (!Number.isInteger(pr) || pr < 1) throw new Error(`"${pr}" is not a pull request number`);
  const work = loadWork(root, slug);
  if (!work) throw new Error(`no work item "${slug}": make it with \`sureship work new ${slug}\``);
  if (work.pr === pr) return { work, changed: false };
  if (work.pr) throw new Error(`work item "${slug}" already belongs to pull request #${work.pr}`);
  assertPrFree(root, pr, slug);
  work.pr = pr;
  saveWork(root, work);
  return { work, changed: true };
}

export function saveWork(root, work) {
  const file = join(workDir(root, work.slug), WORK_FILE);
  assertValid(work, workSchema, file);
  writeJson(file, work);
  return file;
}

function assertPrFree(root, pr, slug) {
  const other = workForPr(root, pr);
  if (other && other.slug !== slug) throw new Error(`pull request #${pr} already belongs to work item "${other.slug}"`);
}

/**
 * ctx with the check a confirmed stage (idea) needs: the reviewer keys from the settings and
 * the repository its signed confirmation is verified against. Without them that stage can't
 * be shown to hold.
 */
export function withSigners(ctx = {}, { keys, repo } = {}) {
  const confirmed = ({ item, file, digest, record }) => {
    // the confirmation counts only for the item's own concept: another item's file, receipt
    // or record never stands in for it
    let own = null;
    try {
      own = workFile(item, CONCEPT_FILE);
    } catch {
      own = null;
    }
    if (!own || file !== own) return { ok: false, reason: `${file} is not the concept of work item ${item}`, record: null };
    return checkConfirmationRecord(record, { file, digest, keys, repo, slug: item });
  };
  return { ...ctx, confirmed };
}

/**
 * The cached progress for a work item, rebuilt from the committed record where the cache is
 * missing or behind: the path, the pull request, and each stage file that passed its check.
 * A cache made for the pull request before it had a work item (`pr-<n>`) carries over.
 */
export function itemForWork(root, work, ctx = { root }) {
  let item = loadItem(root, work.slug);
  if (work.pr && (!item || !item.history.length)) {
    const old = loadItem(root, `pr-${work.pr}`); // reviewed before it had a work item: keep its rounds
    if (old) item = { ...old, id: work.slug };
  }
  item ||= newItem(work.slug, work.path, null, { pr: work.pr });
  item.path = work.path; // the committed record wins over the cache
  if (work.pr) item.pr = work.pr;
  for (const [step, r] of Object.entries(work.passed || {})) {
    const cur = item.steps[step];
    if (!(cur?.status === 'done' && cur.digest === r.digest && cur.file === r.file)) {
      item.steps[step] = { status: 'done', sha: item.sha, pr: itemPr(item), at: r.at, file: r.file, digest: r.digest, source: WORK_FILE };
    }
  }
  // a program merges once per phase: its merge stage holds only when no phase is left
  const left = programLeft(root, work, ctx);
  if (left) item.phasesLeft = left;
  else delete item.phasesLeft;
  return syncBuild(item, ctx);
}

/** The phases of a program work item still to build after the current one, or null for a spec. */
function programLeft(root, work, ctx) {
  const tree = ctx.tree || projectTree(ctx.root || root);
  const buf = tree.read(`${WORK_DIR}/${work.slug}/${PROGRAM_FILE}`);
  if (!buf) return null;
  return phaseState(phaseFiles(buf.toString('utf8')), work).left;
}

/**
 * Record that a stage's file passed its check: in the cache and, committed, in work.json.
 * This is what the stage checks (concept, spec, qa) call once they pass.
 */
export function recordPass(root, slug, step, { file, by = null, now = new Date(), rulesFile, keys, repo, checked } = {}) {
  const info = STAGE_INFO[step];
  if (info?.binds !== 'file') throw new Error(`${step} is not a stage that passes on a file`);
  const work = loadWork(root, slug);
  if (!work) throw new Error(`no work item "${slug}"`);
  const rel = file || workFile(slug, info.file);
  // the idea stage reads the house rules from the file the settings name
  const ctx = withSigners({ root, rulesFile: rulesFile ?? (step === 'idea' ? rulesFileOf(root) : undefined) }, { keys, repo });
  const item = itemForWork(root, work, ctx);
  assertCanStart(item, step, ctx); // out of order is refused before anything is read
  const tree = projectTree(root);
  if (!tree.read(rel)) throw new Error(`${rel} is missing`);
  // a program's digest covers its phases, so editing any phase undoes the pass
  const digest = stageDigest((r) => tree.read(r), rel);
  if (!digest) throw new Error(`a phase file listed in ${rel} is missing`);
  // `checked` is the digest of the bytes the check read: a file edited since is not recorded
  if (checked && checked !== digest) throw new Error(`${rel} changed while it was being checked: check it again`);
  markDone(item, step, { file: rel, digest, at: now.toISOString() }, ctx);
  work.passed = { ...(work.passed || {}), [step]: { file: rel, digest, at: now.toISOString(), by } };
  saveWork(root, work);
  saveItem(root, item);
  return { work, item };
}

/**
 * The item that tracks pull request `number`, read at the pull request's head commit so the
 * gate checks what will be merged: its work item, or `pr-<n>` without one.
 * Returns { item, work, ctx }; pass ctx on to the state machine.
 */
export function itemForPr(root, number, path, headSha, signers = {}) {
  if (!hasCommit(root, headSha)) fetchHead(root, number);
  let tree = null;
  if (hasCommit(root, headSha)) tree = projectTree(root, headSha);
  else if (path !== 'review-only') {
    throw new Error(`the head commit of #${number} (${short(headSha)}) is not in this clone and could not be fetched: run \`git fetch origin pull/${number}/head\` first`);
  }
  // Without the head commit, the review-only path is judged as in 0.1: a work item on the
  // pull request's branch could only add stages, never take any away.
  tree ||= projectTree(root);
  const ctx = withSigners({ tree }, signers);
  const work = workForPr(root, number, tree);
  if (work) return { item: itemForWork(root, work, ctx), work, ctx };
  const id = `pr-${number}`;
  return { item: loadItem(root, id) || newItem(id, path, headSha, { pr: number }), work: null, ctx };
}

function fetchHead(root, number) {
  try {
    execFileSync('git', ['fetch', '--quiet', '--no-tags', 'origin', `pull/${number}/head`], { cwd: root, stdio: 'ignore', timeout: 120000 });
  } catch {
    // no origin, no network or not a GitHub remote: the caller decides what that means
  }
}

/**
 * Every item: work folders first, then cached pull requests that have no work folder.
 * A work record that can't be read becomes a row with its error, so nothing is hidden.
 */
export function listItems(root, signers = {}) {
  const broken = [];
  const works = listWork(root, { onError: (slug, e) => broken.push({ slug, error: e.message }) });
  const out = works.map((work) => ({ work, item: itemForWork(root, work, withSigners({ root }, signers)) }));
  const taken = new Set(works.flatMap((w) => [w.slug, w.pr ? `pr-${w.pr}` : null]));
  for (const b of broken) out.push({ work: null, item: null, broken: b });
  const dir = join(root, '.sureship', 'state');
  for (const f of listFiles(dir)) {
    const id = /^(pr-\d+)\.json$/.exec(f)?.[1];
    if (id && !taken.has(id)) out.push({ work: null, item: loadItem(root, id) });
  }
  return out;
}

function listFiles(dir) {
  try {
    return readdirSync(dir)
      .filter((f) => /^pr-\d+\.json$/.test(f))
      .sort((a, b) => Number(a.slice(3, -5)) - Number(b.slice(3, -5)));
  } catch {
    return [];
  }
}

/**
 * Where the item stands: { stage, waitsOn }. stage is the next stage to finish, or 'done'.
 * waitsOn says, in a line, what has to happen for that stage to be done.
 */
export function describeItem(item, work, ctx) {
  const stage = nextStep(item, ctx);
  if (!stage) return { stage: 'done', waitsOn: PATHS[item.path].includes('qa') ? 'nothing: merged and in a QA checklist' : 'nothing: merged' };
  const waitsOn = stageWait(stage, item, work, ctx);
  if (SUPPORTED_PATHS.includes(item.path)) return { stage, waitsOn };
  const later = PATHS[item.path].filter((st) => STAGE_INFO[st].arrives);
  const where = work ? workFile(work.slug, WORK_FILE) : '.sureship/config.json';
  return { stage, waitsOn, note: `the ${item.path} path needs ${later.join(', ')}, which this version can't run yet. Set "path": "review-only" in ${where} to go on now` };
}

function stageWait(stage, item, work, ctx) {
  const pr = itemPr(item);
  const slug = work?.slug;
  const held = stepHolds(item, stage, ctx);
  const s = item.steps[stage];
  const info = STAGE_INFO[stage];
  const soon = info.arrives ? ` (arrives in ${info.arrives})` : '';
  let waitsOn;
  switch (stage) {
    case 'idea': {
      const file = slug ? workFile(slug, info.file) : info.file;
      const name = slug ?? '<name>';
      waitsOn = s?.status === 'done'
        ? `${held.reason.replace(/^\w+ is not done: /, '')}: run \`sureship concept ready ${name}\` and have a person confirm it again`
        : `${file} to pass \`sureship concept ready ${name}\`, then a person to run \`sureship concept confirm ${name}\``;
      break;
    }
    case 'spec': {
      const file = slug ? workFile(slug, info.file) : info.file;
      const name = slug ?? '<name>';
      waitsOn = s?.status === 'done'
        ? `${held.reason.replace(/^\w+ is not done: /, '')}: run \`${info.check} ${name}\` again`
        : `${file} (or ${PROGRAM_FILE} with its phases) to pass \`${info.check} ${name}\``;
      break;
    }
    case 'build':
      if (!slug) waitsOn = 'a pull request';
      else if (item.phasesLeft?.length) waitsOn = `the program's phases, one pull request each: \`sureship program next ${slug}\` says the next step`;
      else if (work.build) waitsOn = `the build on ${work.build.branch} to open its pull request: \`sureship build open ${slug}\` in its worktree`;
      else waitsOn = `the build to start: \`sureship build start ${slug}\` (once started, its record is on branch sureship/${slug}: run status in its worktree)`;
      break;
    case 'review':
      if (!pr) waitsOn = 'a pull request to review';
      else if (s?.status === 'failed' && s.sha === item.sha) waitsOn = `fixes: the review of ${short(item.sha)} asked for changes, then a new review`;
      else waitsOn = `a signed review of ${short(item.sha)}: \`sureship review prepare ${pr}\``;
      break;
    case 'merge':
      if (item.phasesLeft?.length && s?.status === 'done' && s.sha === item.sha) waitsOn = `the program's next phase (${item.phasesLeft.length} left): \`sureship program next ${slug}\``;
      else waitsOn = `\`sureship merge ${pr}\` on ${short(item.sha)}${item.phasesLeft?.length ? `, then the program's next phase (${item.phasesLeft.length} left)` : ''}`;
      break;
    case 'qa':
      waitsOn = `a release QA checklist that includes #${pr}: \`${info.check}\`${soon}`;
      break;
    default:
      waitsOn = held.reason;
  }
  return waitsOn;
}
