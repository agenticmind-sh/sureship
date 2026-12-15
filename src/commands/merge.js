// `sureship merge <pr>`: the merge gate. It re-checks everything itself from GitHub and
// refuses on the first problem: a clean verdict for the exact head commit, every required
// gate passed on that commit, sign-off on sensitive paths, the pull request open and
// mergeable, and every CI check green. It never relaxes for warn mode or the skip label:
// a skipped pull request is merged by a person.

import { evaluate } from '../gate.js';
import { gatherFacts } from '../github.js';
import { loadBaseConfig } from './check.js';
import { CHECK_CONTEXT } from '../config.js';
import { short } from '../state.js';

export class Refused extends Error {
  constructor(message) {
    super(message);
    this.name = 'Refused';
  }
}

const OK_CHECK = new Set(['success', 'neutral', 'skipped']);
const PENDING = new Set(['pending', 'queued', 'in_progress', 'expected', 'waiting', 'requested']);
const BLOCKING_MERGE_STATES = { dirty: 'it has merge conflicts', blocked: 'branch protection still requires something (an approval or a required check)', draft: 'it is a draft' };

/** Pure: decide from the live checks. Returns { failing, pending, notes }. */
export function readChecks(checks) {
  const failing = [];
  const pending = [];
  const notes = [];
  for (const c of checks) {
    if (OK_CHECK.has(c.state)) {
      if (c.state === 'skipped') notes.push(`check "${c.name}" was skipped`);
    } else if (PENDING.has(c.state)) pending.push(c.name);
    else failing.push(`${c.name} (${c.state})`);
  }
  if (!checks.length) notes.push('no CI checks reported on this commit');
  if (!checks.some((c) => c.name === CHECK_CONTEXT)) notes.push(`the ${CHECK_CONTEXT} check has not run on this commit (is the Sureship workflow installed?)`);
  return { failing, pending, notes };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runMerge(gh, number, { dryRun = false, waitChecks = 0, log = console.log, pollMs = 30000, mergeablePollMs = 3000 } = {}) {
  const ok = (m) => log(`  ✓ ${m}`);
  log(`sureship merge: #${number}, checking everything before the merge`);

  let pr = await gh.getPR(number);
  const { config, error } = await loadBaseConfig(gh, pr.baseRef);
  if (!config) throw new Refused(error);

  // 1. the verdict, gates and sign-off, evaluated strictly
  const facts = await gatherFacts(gh, config, number, pr);
  const verdictResult = evaluate(config, facts, { strict: true });
  for (const n of verdictResult.notes) log(`  · ${n}`);
  if (verdictResult.notGuarded) throw new Refused(`base branch ${pr.baseRef} is not one Sureship guards (${config.baseBranches.join(', ')})`);
  if (!verdictResult.ok) throw new Refused(verdictResult.problems.join('; '));
  const reviewed = facts.verdict.headSha;
  ok(`clean review for ${short(reviewed)}, required gates passed`);

  // 2. live pull request state; GitHub may need a moment to compute mergeability
  for (let i = 0; i < 5 && pr.mergeable === null; i++) {
    await sleep(mergeablePollMs);
    pr = await gh.getPR(number);
  }
  if (pr.state !== 'open') throw new Refused(`the pull request is ${pr.merged ? 'already merged' : 'closed'}`);
  if (pr.draft) throw new Refused('the pull request is a draft');
  if (pr.headSha !== reviewed) throw new Refused(`new commits since the review (${short(pr.headSha)} is not ${short(reviewed)}): review again`);
  if (pr.mergeable === false) throw new Refused(`the pull request cannot merge into ${pr.baseRef}: resolve the conflicts first`);
  if (pr.mergeable === null) throw new Refused('GitHub has not worked out whether the pull request can merge yet: try again in a minute');
  if (BLOCKING_MERGE_STATES[pr.mergeableState]) throw new Refused(`GitHub won't merge it yet: ${BLOCKING_MERGE_STATES[pr.mergeableState]}`);
  ok(`pull request open, at ${short(reviewed)}, mergeable into ${pr.baseRef}`);

  // 3. every CI check on the reviewed commit
  let checks = readChecks(await gh.listChecks(reviewed));
  const deadline = Date.now() + waitChecks * 60 * 1000;
  while (checks.pending.length && !checks.failing.length && Date.now() < deadline) {
    log(`  … waiting for ${checks.pending.join(', ')}`);
    await sleep(pollMs);
    checks = readChecks(await gh.listChecks(reviewed));
  }
  for (const n of checks.notes) log(`  · ${n}`);
  if (checks.failing.length) throw new Refused(`CI checks failing: ${checks.failing.join(', ')}`);
  if (checks.pending.length) throw new Refused(`CI checks still running: ${checks.pending.join(', ')} (use --wait-checks <minutes>)`);
  ok('CI checks on the reviewed commit all passed');

  const title = `${pr.title} (#${number})`;
  const message = `Reviewed-Head: ${reviewed}\nReviewed-By: Sureship (${facts.verdictComment?.html_url || 'verdict comment'})`;
  if (dryRun) {
    log(`dry run: would merge #${number} into ${pr.baseRef} with ${config.mergeMethod} at ${short(reviewed)}`);
    return { merged: false, dryRun: true };
  }

  // 4. merge, pinned to the reviewed commit, then read the pull request back
  await gh.merge(number, { sha: reviewed, method: config.mergeMethod, title: config.mergeMethod === 'rebase' ? undefined : title, message: config.mergeMethod === 'rebase' ? undefined : message });
  const after = await gh.getPR(number);
  if (!after.merged) throw new Refused('GitHub answered the merge call, but the pull request is not merged: look at it before doing anything else');
  log(`sureship merge: merged #${number} into ${after.baseRef} as ${short(after.mergeCommitSha)}`);
  return { merged: true, mergeCommitSha: after.mergeCommitSha };
}
