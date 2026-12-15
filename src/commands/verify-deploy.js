// `sureship verify-deploy <sha>`: the deploy check. A deploy pipeline runs it before it ships a
// commit. It passes only when the commit is on a branch Sureship guards and a pull request
// merged it there through a signed, clean review, with the same rules `sureship merge` uses.
// A commit pushed straight to the branch, one merged with the skip label, or one whose review
// was signed after the merge does not pass. Everything is read from GitHub, so the pipeline
// needs no checkout.

import { evaluate, skipReason } from '../gate.js';
import { gatherFacts } from '../github.js';
import { loadBaseConfig } from './check.js';
import { short } from '../state.js';
import { oneLine } from '../lessons.js';

export const SHA_ARG = /^[0-9a-f]{7,40}$/i;

/** The labels a pull request had when it merged, replayed from its label events. */
export function labelsAt(events, at, current = []) {
  if (!at) return new Set(current);
  const when = Date.parse(at);
  const labels = new Set();
  let seen = false;
  for (const e of events) {
    if (e.event !== 'labeled' && e.event !== 'unlabeled') continue;
    if (Date.parse(e.createdAt) > when) continue;
    seen = true;
    if (e.event === 'labeled') labels.add(e.label);
    else labels.delete(e.label);
  }
  // a label added before the events were kept still shows on the pull request
  if (!seen) for (const l of current) labels.add(l);
  return labels;
}

/**
 * Returns { ok, sha, branch, pr, checks: [what held], reasons: [why not], notes }.
 * `branch` is the branch being deployed; it defaults to the one the pull request merged into.
 */
export async function verifyDeploy(gh, ref, { branch } = {}) {
  const checks = [];
  const notes = [];
  const out = (extra) => ({ ok: false, sha: null, branch: branch || null, pr: null, checks, notes, reasons: [], ...extra });
  const no = (reason, extra = {}) => out({ ...extra, reasons: [reason] });

  if (typeof ref !== 'string' || !SHA_ARG.test(ref)) {
    return no(`"${oneLine(String(ref ?? ''), 60)}" is not a commit: give its SHA, such as the GITHUB_SHA of the run`);
  }
  if (branch !== undefined && (typeof branch !== 'string' || !branch || branch.startsWith('-'))) {
    return no('--branch needs the name of the branch being deployed');
  }
  const sha = await gh.commitSha(ref);
  if (!sha) return no(`${gh.repo} has no commit ${ref}`);

  // 1. the pull request that merged this exact commit
  const pulls = (await gh.commitPulls(sha)).filter((p) => p.mergedAt);
  const mergedAs = pulls.filter((p) => p.mergeCommitSha === sha);
  if (!mergedAs.length) {
    const inside = pulls[0];
    return no(
      inside
        ? `${short(sha)} is a commit inside #${inside.number}, not the commit it merged as (${short(inside.mergeCommitSha || '')}): deploy that one`
        : `${short(sha)} was not merged by a pull request: it was pushed straight to the branch`,
      { sha },
    );
  }
  const target = branch || mergedAs[0].baseRef;
  const pick = mergedAs.find((p) => p.baseRef === target) || mergedAs[0];

  // 2. the settings on the branch, and that it is guarded
  const { config, error } = await loadBaseConfig(gh, target);
  if (!config) return no(error, { sha });
  if (config.mode === 'off') return no("Sureship is off in this repo's settings, so nothing checked the merge", { sha });
  if (!config.baseBranches.includes(target)) {
    return no(`${target} is not a branch Sureship guards (${config.baseBranches.join(', ')})`, { sha });
  }
  if (pick.baseRef !== target) {
    return no(`#${pick.number} merged into ${pick.baseRef}, not into ${target}`, { sha });
  }
  const on = await gh.onBranch(target, sha);
  if (on === null) return no(`there is no branch ${target}`, { sha });
  if (!on) return no(`${short(sha)} is not on ${target}`, { sha });
  checks.push(`${short(sha)} is on ${target}, a branch Sureship guards`);

  // 3. the pull request: merged without the skip label, through a signed clean review
  const pr = await gh.getPR(pick.number);
  const prInfo = { number: pr.number, title: pr.title, url: pr.url };
  if (!pr.merged || pr.mergeCommitSha !== sha) {
    return no(`GitHub does not show #${pr.number} as merged as ${short(sha)}`, { sha, pr: prInfo });
  }
  const mergedAt = pick.mergedAt;
  const labels = labelsAt(await gh.labelEvents(pr.number), mergedAt, pr.labels);
  if (labels.has(config.skip.label) || pr.labels.includes(config.skip.label)) {
    const why = skipReason(pr.body);
    return no(`#${pr.number} merged with the "${config.skip.label}" label${why ? ` (reason given: ${oneLine(why, 120)})` : ''}, so it was never proven`, { sha, pr: prInfo });
  }
  const facts = await gatherFacts(gh, config, pr.number, pr);
  const result = evaluate(config, facts, { strict: true });
  notes.push(...result.notes);
  if (!result.ok) return out({ sha, pr: prInfo, reasons: result.problems.map((p) => `#${pr.number}: ${p}`) });
  const c = facts.verdictComment;
  const signedAt = c?.updated_at || c?.created_at;
  if (!signedAt || !mergedAt || Date.parse(signedAt) > Date.parse(mergedAt)) {
    return no(`the signed review on #${pr.number} was posted after the merge, so the merge did not go through it`, { sha, pr: prInfo });
  }
  checks.push(`merged by #${pr.number} "${oneLine(pr.title, 80)}"`);
  checks.push(`a signed clean review for ${short(pr.headSha)} came before the merge, with every required gate passed`);
  return { ok: true, sha, branch: target, pr: prInfo, checks, notes, reasons: [] };
}

export function renderVerify(r) {
  const lines = [];
  if (r.ok) lines.push(`sureship verify-deploy: ${short(r.sha)} may be deployed`);
  else lines.push(`sureship verify-deploy: do not deploy${r.sha ? ` ${short(r.sha)}` : ''}`);
  for (const c of r.checks) lines.push(`  ✓ ${c}`);
  for (const x of r.reasons) lines.push(`  ✗ ${x}`);
  for (const n of r.notes) lines.push(`  · ${n}`);
  return lines.join('\n');
}
