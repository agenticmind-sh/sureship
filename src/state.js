// The stage state machine. Each path is a fixed order of steps. A step may start only when
// every earlier step on the path is done for the same commit. A new commit invalidates
// everything recorded for the old one, so a verdict never outlives the code it reviewed.
//
// Local state in `.sureship/state/` is only a cache. The pull request on GitHub and the
// committed files are the record, and `reconcile` rebuilds the cache from them.

import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';

export const PATHS = Object.freeze({
  'review-only': ['review', 'merge'],
  'review-qa': ['review', 'merge', 'qa'],
  full: ['idea', 'spec', 'build', 'review', 'merge', 'qa'],
});

/** Paths this version can run end to end. The others arrive in later releases. */
export const SUPPORTED_PATHS = Object.freeze(['review-only']);

export const STEP_STATUS = Object.freeze(['pending', 'done', 'failed', 'skipped']);

export function newItem(id, path, sha) {
  if (!PATHS[path]) throw new Error(`unknown path "${path}"`);
  return { schema: 'sureship/state@1', id: String(id), path, sha, steps: {}, history: [] };
}

/** Steps on the item's path that are not done for its current commit, in order. */
export function remainingSteps(item) {
  return PATHS[item.path].filter((s) => item.steps[s]?.status !== 'done' || item.steps[s]?.sha !== item.sha);
}

export function nextStep(item) {
  return remainingSteps(item)[0] || null;
}

/** Throws unless `step` may start now. */
export function assertCanStart(item, step) {
  const order = PATHS[item.path];
  const idx = order.indexOf(step);
  if (idx === -1) throw new Error(`step "${step}" is not on the ${item.path} path (${order.join(' → ')})`);
  for (const before of order.slice(0, idx)) {
    const s = item.steps[before];
    if (!s || s.status !== 'done' || s.sha !== item.sha) {
      throw new Error(`cannot start ${step}: ${before} is not done for commit ${short(item.sha)}`);
    }
  }
}

function record(item, step, status, extra = {}) {
  const at = extra.at || new Date().toISOString();
  item.steps[step] = { status, sha: item.sha, at, ...extra };
  item.history.push({ step, status, sha: item.sha, at });
  return item;
}

export function markDone(item, step, extra) {
  assertCanStart(item, step);
  return record(item, step, 'done', extra);
}

export function markFailed(item, step, extra) {
  assertCanStart(item, step);
  return record(item, step, 'failed', extra);
}

/** Move the item to a new commit. Steps recorded for the old commit stop counting. */
export function moveToCommit(item, sha) {
  if (sha && sha !== item.sha) {
    item.history.push({ step: '*', status: 'invalidated', sha: item.sha, at: new Date().toISOString(), newSha: sha });
    item.sha = sha;
  }
  return item;
}

/**
 * Rebuild the cache from the git host. `facts` is what GitHub says now:
 * { headSha, merged, verdict } where verdict is the signed verdict for headSha, or null.
 */
export function reconcile(item, facts) {
  moveToCommit(item, facts.headSha);
  if (facts.verdict && facts.verdict.headSha === item.sha) {
    const ok = facts.verdict.decision === 'ship';
    const cur = item.steps.review;
    if (!cur || cur.sha !== item.sha || cur.status !== (ok ? 'done' : 'failed')) {
      record(item, 'review', ok ? 'done' : 'failed', { source: 'github' });
    }
  }
  if (facts.merged && item.steps.merge?.status !== 'done') {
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
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function saveItem(root, item) {
  const file = statePath(root, item.id);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(item, null, 2) + '\n');
  renameSync(tmp, file); // atomic, so an interrupted write never leaves half a file
  return file;
}
