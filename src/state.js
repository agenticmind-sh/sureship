// The stage state machine. Every piece of work moves through one fixed chain of stages:
// idea, spec, build, review, merge, qa. A path (chosen in the settings) switches stages on or
// off, but never changes their order. A stage may start only when every earlier stage on the
// item's path is done and still holds.
//
// What "still holds" means depends on the stage:
//   - idea, spec and qa each write a file. The stage holds while that file is exactly what
//     passed its check (same digest). Editing the file undoes the stage.
//   - build holds while the work has its pull request.
//   - review and merge hold only for the commit they were done on. A new commit undoes them,
//     so a verdict never outlives the code it reviewed.
//
// Local state in `.sureship/state/` is only a cache. The pull request on GitHub and the
// committed files are the record, and `reconcile` rebuilds the cache from them.

import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { assertValid } from './schema.js';
import { projectTree, insideProject, digestOf as digestBuf } from './tree.js';
import { checkRules, DEFAULT_RULES_FILE } from './rules.js';
import { stageDigest, PHASE_RE } from './spec.js';

/** The whole chain, in order. Every path is this chain with some stages switched off. */
export const STAGES = Object.freeze(['idea', 'spec', 'build', 'review', 'merge', 'qa']);

/**
 * How each stage proves it is done. `binds` is what the stage is tied to; `file` is the file
 * the stage writes (inside the work folder, unless the step records another path).
 */
export const STAGE_INFO = Object.freeze({
  idea: Object.freeze({ binds: 'file', file: 'concept.md', check: 'sureship concept confirm', confirmation: 'confirmation.json' }),
  spec: Object.freeze({ binds: 'file', file: 'spec.md', check: 'sureship spec check' }),
  build: Object.freeze({ binds: 'pr', check: 'a pull request for the work' }),
  review: Object.freeze({ binds: 'commit', check: 'a signed verdict' }),
  merge: Object.freeze({ binds: 'commit', check: 'sureship merge' }),
  qa: Object.freeze({ binds: 'file', file: 'qa.md', check: 'sureship qa', arrives: '0.2' }),
});

export const PATHS = Object.freeze({
  'review-only': Object.freeze(['review', 'merge']),
  'review-qa': Object.freeze(['review', 'merge', 'qa']),
  full: Object.freeze(['idea', 'spec', 'build', 'review', 'merge', 'qa']),
});

/** Paths this version can run end to end. The others arrive in later releases. */
export const SUPPORTED_PATHS = Object.freeze(['review-only']);

export const STEP_STATUS = Object.freeze(['pending', 'done', 'failed', 'skipped']);

const DIGEST_PATTERN = '^sha256:[0-9a-f]{64}$';

export const stepSchema = {
  type: 'object',
  required: ['status', 'at'],
  properties: {
    status: { type: 'string', enum: STEP_STATUS },
    sha: { type: ['string', 'null'] },
    pr: { type: ['integer', 'null'] },
    at: { type: 'string', minLength: 1 },
    file: { type: 'string', minLength: 1 },
    digest: { type: 'string', pattern: DIGEST_PATTERN },
    source: { type: 'string' },
  },
};

export const stateSchema = {
  type: 'object',
  required: ['schema', 'id', 'path', 'steps', 'history'],
  properties: {
    schema: { type: 'string', enum: ['sureship/state@1'] },
    id: { type: 'string', minLength: 1 },
    path: { type: 'string', enum: Object.keys(PATHS) },
    sha: { type: ['string', 'null'] },
    pr: { type: ['integer', 'null'] },
    // a program's phases still to build after the current one (src/program.js)
    phasesLeft: { type: 'array', items: { type: 'string', pattern: PHASE_RE.source } },
    steps: { type: 'object', additionalProperties: false, properties: Object.fromEntries(STAGES.map((st) => [st, stepSchema])) },
    history: { type: 'array', items: { type: 'object', required: ['step', 'status'] } },
  },
};

function prFromId(id) {
  const m = /^pr-(\d+)$/.exec(String(id));
  return m ? Number(m[1]) : null;
}

export function newItem(id, path, sha = null, { pr } = {}) {
  if (!PATHS[path]) throw new Error(`unknown path "${path}"`);
  return { schema: 'sureship/state@1', id: String(id), path, sha: sha || null, pr: pr ?? prFromId(id), steps: {}, history: [] };
}

/** The item's pull request number: the field, or the number in a `pr-<n>` id from 0.1. */
export function itemPr(item) {
  return item.pr ?? prFromId(item.id);
}

// ---- file digests --------------------------------------------------------------

/** sha256 digest of a project file in the working tree (or at `ref`), or null when it doesn't exist. */
export function fileDigest(root, rel, ref = null) {
  const buf = projectTree(root, ref).read(rel);
  return buf ? digestBuf(buf) : null;
}

/** A stage file must be a plain path under `.sureship/`, never outside the project. */
export function assertStageFile(rel) {
  const p = insideProject(rel);
  if (!p.startsWith('.sureship/')) throw new Error(`stage file "${rel}" must be inside .sureship/`);
  return p;
}

/**
 * ctx says where stage files are read: { tree } (a projectTree, for one commit), { root }
 * (the working tree) or { digestOf(rel) } (tests).
 */
function digester(ctx = {}) {
  if (ctx.digestOf) return ctx.digestOf;
  const read = reader(ctx);
  if (!read) return null;
  // a program's digest covers its phase files too (src/spec.js)
  return (rel) => stageDigest(read, rel);
}

/** Reads a stage file's bytes from where ctx says (null when missing), or null without a place. */
function reader(ctx = {}) {
  if (ctx.readFile) return ctx.readFile;
  const tree = ctx.tree || (ctx.root ? projectTree(ctx.root) : null);
  if (!tree) return null;
  return (rel) => tree.read(assertStageFile(rel));
}

// ---- the machine ---------------------------------------------------------------

/**
 * Whether `step` is done and still holds for the item as it is now.
 * Returns { ok: true } or { ok: false, reason } where reason starts with the step's name.
 * `ctx` is { root } or { digestOf(rel) }; file stages can't be checked without it.
 */
export function stepHolds(item, step, ctx = {}) {
  const info = STAGE_INFO[step];
  if (!info) return { ok: false, reason: `${step} is not a Sureship stage` };
  const s = item.steps[step];
  if (!s) return { ok: false, reason: `${step} is not done${info.binds === 'commit' ? ` for commit ${short(item.sha)}` : ''}` };
  if (s.status !== 'done') {
    if (info.binds === 'commit') {
      return { ok: false, reason: `${step} is not done for commit ${short(item.sha)}${s.sha === item.sha ? ` (it ${s.status})` : ''}` };
    }
    return { ok: false, reason: `${step} is not done (it ${s.status})` };
  }
  if (info.binds === 'commit') {
    if (!item.sha || s.sha !== item.sha) return { ok: false, reason: `${step} is not done for commit ${short(item.sha)}` };
    // a program is merged once its last phase is: until then each merge is one phase
    if (step === 'merge' && item.phasesLeft?.length) {
      const n = item.phasesLeft.length;
      return { ok: false, reason: `merge is not done: the program has ${n} phase${n === 1 ? '' : 's'} left to build (${item.phasesLeft.slice(0, 3).join(', ')}${n > 3 ? ', ...' : ''})` };
    }
    return { ok: true };
  }
  if (info.binds === 'pr') {
    const pr = itemPr(item);
    if (!pr) return { ok: false, reason: `${step} is not done: the work has no pull request` };
    if (s.pr !== pr) return { ok: false, reason: `${step} is not done for pull request #${pr}` };
    return { ok: true };
  }
  // file-bound
  if (!s.file || !s.digest) return { ok: false, reason: `${step} is not done: no checked file is recorded` };
  const digestOf = digester(ctx);
  if (!digestOf) return { ok: false, reason: `${step} can't be checked: Sureship needs the project folder to read ${s.file}` };
  const now = digestOf(s.file);
  if (!now) return { ok: false, reason: `${step} is not done: ${s.file} is missing` };
  if (now !== s.digest) return { ok: false, reason: `${step} is not done: ${s.file}${step === 'spec' ? ', its phases or its concept' : ''} changed after its check passed` };
  if (info.confirmation) {
    // a stage a person confirms holds only with their signed record beside the file. The
    // receipt in work.json is not signed, so on its own it proves nothing.
    if (!ctx.confirmed) return { ok: false, reason: `${step} can't be checked: Sureship needs the reviewer keys to check who confirmed ${s.file}` };
    const rec = s.file.replace(/[^/]*$/, info.confirmation);
    const read = reader(ctx);
    const c = ctx.confirmed({ step, item: item.id, file: s.file, digest: now, record: read ? read(rec) : null });
    if (!c.ok) return { ok: false, reason: `${step} is not done: ${c.reason}` };
  }
  return { ok: true };
}

/** Steps on the item's path that are not done and holding, in order. */
export function remainingSteps(item, ctx) {
  return PATHS[item.path].filter((s) => !stepHolds(item, s, ctx).ok);
}

export function nextStep(item, ctx) {
  return remainingSteps(item, ctx)[0] || null;
}

/**
 * The house rules as the stage sees them: { text, file }, or null when they can't be read.
 * ctx.rulesText gives the text directly (tests); otherwise it is read from ctx.tree or
 * ctx.root at ctx.rulesFile (the settings' "rules", .sureship/rules.md by default).
 */
function rulesFor(ctx = {}) {
  const file = ctx.rulesFile || DEFAULT_RULES_FILE;
  if ('rulesText' in ctx) return { text: ctx.rulesText, file };
  const tree = ctx.tree || (ctx.root ? projectTree(ctx.root) : null);
  if (!tree) return null;
  const buf = tree.read(insideProject(file));
  return { text: buf ? buf.toString('utf8') : null, file };
}

/** Throws unless the house rules are filled in and confirmed by a person: new work starts only then. */
export function assertRulesConfirmed(ctx) {
  const r = rulesFor(ctx);
  if (!r) throw new Error('cannot start idea: Sureship needs the project folder to read the house rules');
  const check = checkRules(r.text, { file: r.file });
  if (check.ok) return check;
  const more = check.problems.length > 1 ? ` (and ${check.problems.length - 1} more: run \`sureship rules check\`)` : '';
  throw new Error(`cannot start idea: the house rules in ${r.file} are not ready: ${check.problems[0]}${more}`);
}

/** Throws unless `step` may start now. */
export function assertCanStart(item, step, ctx) {
  const order = PATHS[item.path];
  const idx = order.indexOf(step);
  if (idx === -1) throw new Error(`step "${step}" is not on the ${item.path} path (${order.join(' → ')})`);
  for (const before of order.slice(0, idx)) {
    const held = stepHolds(item, before, ctx);
    if (!held.ok) throw new Error(`cannot start ${step}: ${held.reason}`);
  }
  if (step === 'idea') assertRulesConfirmed(ctx);
}

export function canStart(item, step, ctx) {
  try {
    assertCanStart(item, step, ctx);
    return true;
  } catch {
    return false;
  }
}

function record(item, step, status, extra = {}) {
  const at = extra.at || new Date().toISOString();
  item.steps[step] = { status, sha: item.sha, pr: itemPr(item), at, ...extra };
  item.history.push({ step, status, sha: item.sha, at });
  return item;
}

function bindingFor(item, step, extra, ctx) {
  const info = STAGE_INFO[step];
  if (info.binds === 'file') {
    if (!extra.file) throw new Error(`${step} is done only once ${info.file} passes its check: record the file`);
    assertStageFile(extra.file);
    const digest = extra.digest || digester(ctx)?.(extra.file);
    if (!digest) throw new Error(`${step} is done only once its file exists: ${extra.file} is missing`);
    return { ...extra, digest };
  }
  if (info.binds === 'pr' && !itemPr(item)) throw new Error(`${step} is done only once the work has a pull request`);
  if (info.binds === 'commit' && !item.sha) throw new Error(`${step} needs a commit: the work has none yet`);
  return extra;
}

/**
 * Record `step` as done. For a file stage pass { file } (a path inside the project) and a
 * `ctx` to read it, or the digest the check computed.
 */
export function markDone(item, step, extra = {}, ctx) {
  assertCanStart(item, step, ctx);
  return record(item, step, 'done', bindingFor(item, step, extra, ctx));
}

export function markFailed(item, step, extra = {}, ctx) {
  assertCanStart(item, step, ctx);
  return record(item, step, 'failed', extra);
}

/** Move the item to a new commit. Review and merge recorded for the old commit stop counting. */
export function moveToCommit(item, sha) {
  if (sha && sha !== item.sha) {
    if (item.sha) item.history.push({ step: '*', status: 'invalidated', sha: item.sha, at: new Date().toISOString(), newSha: sha });
    item.sha = sha;
  }
  return item;
}

/** When the work has a pull request and build may start, the pull request is the build. */
export function syncBuild(item, ctx, source = 'pull-request') {
  if (!PATHS[item.path].includes('build') || !itemPr(item)) return item;
  if (stepHolds(item, 'build', ctx).ok || !canStart(item, 'build', ctx)) return item;
  return record(item, 'build', 'done', { source });
}

/**
 * Rebuild the cache from the git host. `facts` is what GitHub says now:
 * { headSha, merged, verdict, pr } where verdict is the signed verdict for headSha, or null.
 */
export function reconcile(item, facts, ctx) {
  if (facts.pr && !item.pr) item.pr = facts.pr;
  moveToCommit(item, facts.headSha);
  syncBuild(item, ctx, 'github');
  const cur = item.steps.review;
  if (facts.verdict && facts.verdict.headSha === item.sha) {
    const ok = facts.verdict.decision === 'ship';
    if (!cur || cur.sha !== item.sha || cur.status !== (ok ? 'done' : 'failed')) {
      record(item, 'review', ok ? 'done' : 'failed', { source: 'github' });
    }
  } else if (cur && cur.sha === item.sha && cur.status !== 'pending' && !facts.merged) {
    // the cache says reviewed, but GitHub has no signed verdict for this commit (deleted, or its key removed)
    record(item, 'review', 'pending', { source: 'github' });
  }
  if (facts.merged && !(item.steps.merge?.status === 'done' && item.steps.merge.sha === item.sha)) {
    record(item, 'merge', 'done', { source: 'github' });
  }
  return item;
}

export function short(sha) {
  return sha ? String(sha).slice(0, 7) : '(none)';
}

// ---- cache on disk -------------------------------------------------------------

export function statePath(root, id) {
  return join(root, '.sureship', 'state', `${String(id).replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
}

export function loadItem(root, id) {
  const file = statePath(root, id);
  if (!existsSync(file)) return null;
  let item;
  try {
    item = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file} is not valid JSON (${e.message}). It is only a cache: delete it and run \`sureship status\` to rebuild it.`);
  }
  try {
    assertValid(item, stateSchema, file);
  } catch (e) {
    throw new Error(`${e.message}\nIt is only a cache: delete it and run \`sureship status\` to rebuild it.`);
  }
  if (item.id !== String(id)) throw new Error(`${file} is for "${item.id}", not "${id}". It is only a cache: delete it and run \`sureship status\` to rebuild it.`);
  for (const [step, st] of Object.entries(item.steps)) {
    if (st.file) {
      try {
        assertStageFile(st.file);
      } catch (e) {
        throw new Error(`${file}: steps.${step}.file ${e.message}. It is only a cache: delete it and run \`sureship status\` to rebuild it.`);
      }
    }
  }
  if (item.sha === undefined) item.sha = null;
  if (item.pr === undefined) item.pr = prFromId(item.id);
  return item;
}

export function saveItem(root, item) {
  const file = statePath(root, item.id);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(item, null, 2) + '\n');
  renameSync(tmp, file); // atomic, so an interrupted write never leaves half a file
  return file;
}
