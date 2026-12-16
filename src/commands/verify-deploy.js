// `sureship verify-deploy <sha> --branch <name>`: the deploy check. A deploy pipeline runs it
// before it ships a commit. It passes only when the commit is on a branch Sureship guards and
// a pull request merged it into that branch through a signed, clean review posted before the
// merge, under the settings the branch had before the merge and the settings it has now.
// A commit pushed straight to the branch, one merged with the skip label, or one whose review
// came after the merge does not pass. Everything is read from GitHub, so the pipeline needs
// no checkout.

import { driftOfPull } from '../drift.js';
import { withWriters, phaseRounds, polishFacts } from '../github.js';
import { evaluate, skipReason } from '../gate.js';
import { loadBaseConfig } from './check.js';
import { findVerdict, findVerdicts } from '../verdict.js';
import { parsePublicKey, keyIdOf } from '../signing.js';
import { short } from '../state.js';
import { oneLine } from '../lessons.js';

export const SHA_ARG = /^[0-9a-f]{7,40}$/i;
const MAX_WALK = 250;
const MAX_UNSEEN = 50;

/**
 * The labels a pull request had when it merged, replayed from its label history. With no
 * history at all (an old pull request), its labels now stand in, which can only make the
 * check stricter.
 */
export function labelsAt(events, at, current = []) {
  const history = events.filter((e) => e.event === 'labeled' || e.event === 'unlabeled');
  if (!history.length || !at) return new Set(current);
  const when = Date.parse(at);
  const labels = new Set();
  for (const e of history) {
    if (Date.parse(e.createdAt) > when) continue;
    if (e.event === 'labeled') labels.add(e.label);
    else labels.delete(e.label);
  }
  return labels;
}

/** Reviewer keys pinned in the deploy job, as the settings hold them. Throws on a bad key. */
export function pinnedKeysFrom(texts) {
  return texts.map((t, i) => {
    let key;
    try {
      key = parsePublicKey(t);
    } catch (e) {
      throw new Error(`pinned reviewer key ${i + 1} ${e.message}`);
    }
    return { name: `pinned key ${i + 1}`, publicKey: t, keyId: keyIdOf(key), key };
  });
}

/** The commit the base branch was at just before the pull request merged. */
async function baseBefore(gh, commit, pr) {
  if (commit.parents.length >= 2) return commit.parents[0]; // a merge commit
  // squash: one commit on top of the base; rebase: one per pull request commit, the last of
  // which keeps the message and author date of the pull request's own last commit
  let steps = 1;
  if (pr.commits > 1) {
    const own = await gh.pullCommits(pr.number);
    if (own.length < pr.commits) return null; // GitHub lists at most 250: can't tell, so fail closed
    const last = own[own.length - 1];
    if (last && last.message === commit.message && last.authorDate && last.authorDate === commit.authorDate) steps = pr.commits;
  }
  if (steps > MAX_WALK) return null;
  let at = commit;
  for (let i = 0; i < steps; i++) {
    if (!at?.parents.length) return null;
    if (i === steps - 1) return at.parents[0];
    at = await gh.getCommit(at.parents[0]);
  }
  return null;
}

/**
 * The reasons a merged pull request was not proven: the skip label on it when it merged, or no
 * signed clean review and sign-off from before the merge under each view of the settings.
 */
async function proveMerge(gh, pr, mergedAt, views, notes, baseSha) {
  const labels = labelsAt(await gh.labelEvents(pr.number), mergedAt, pr.labels);
  for (const { config } of views) {
    if (labels.has(config.skip.label)) {
      const why = skipReason(pr.body);
      return [`#${pr.number} merged with the "${config.skip.label}" label${why ? ` (reason given: ${oneLine(why, 120)})` : ''}, so it was never proven`];
    }
  }
  const [files, comments, allReviews] = await Promise.all([gh.listFiles(pr.number), gh.listComments(pr.number), gh.listReviews(pr.number)]);
  const merged = Date.parse(mergedAt);
  const early = comments.filter((c) => Date.parse(c.updated_at || c.created_at) <= merged);
  const reviews = await withWriters(gh, allReviews.filter((r) => r.submittedAt && Date.parse(r.submittedAt) <= merged));
  // the spec and the drift check, against the base branch as it was just before the merge
  let drift;
  try {
    drift = await driftOfPull(gh, pr, files, { base: baseSha, tip: null });
  } catch (e) {
    drift = { spec: null, findings: [], problems: [`couldn't read the spec #${pr.number} is built from: ${e.message}`], signoff: [], notes: [] };
  }
  // screen work: its shots and the brand, read against the base just before the merge
  const polish = await polishFacts(gh, views[0].config, pr, files, { base: baseSha });
  const reasons = [];
  // a phase's earlier pull requests, as they stood when this one merged
  const roundsOf = drift?.spec?.phase ? await phaseRounds(gh, views[0].config, pr, { comments: early, reviews, before: merged }) : null;
  for (const view of views) {
    const keys = view.config.reviewers.keys;
    const found = findVerdict(early, { repo: gh.repo, keys });
    const { verdicts } = findVerdicts(early, { repo: gh.repo, keys });
    const rounds = roundsOf && { ...roundsOf, verdicts: roundsOf.problem ? [] : findVerdicts(roundsOf.comments || [], { repo: gh.repo, keys }).verdicts };
    const result = evaluate(view.config, { pr, files, reviews, drift, verdicts, rounds, polish, ...found }, { strict: true });
    for (const n of result.notes) if (!notes.includes(n)) notes.push(n);
    if (result.ok) continue;
    if (!found.verdict && findVerdict(comments, { repo: gh.repo, keys }).verdict) {
      reasons.push(`the signed review on #${pr.number} was posted or changed after the merge, so the merge did not go through it`);
    } else {
      for (const p of result.problems) reasons.push(`#${pr.number}, under ${view.label}: ${p}`);
    }
  }
  return [...new Set(reasons)];
}

/**
 * Returns { ok, sha, branch, pr, checks: [what held], reasons: [why not], notes }.
 * opts.branch: the branch being deployed (required). opts.pinnedKeys: reviewer public keys the
 * deploy job trusts on its own, as base64 text; when given, the review must be signed by one.
 */
export async function verifyDeploy(gh, ref, { branch, pinnedKeys = [] } = {}) {
  const checks = [];
  const notes = [];
  let sha = null;
  let prInfo = null;
  const no = (...reasons) => ({ ok: false, sha, branch: typeof branch === 'string' ? branch : null, pr: prInfo, checks, notes, reasons });

  if (typeof ref !== 'string' || !SHA_ARG.test(ref)) {
    return no(`"${oneLine(String(ref ?? ''), 60)}" is not a commit: give its SHA, such as the GITHUB_SHA of the run`);
  }
  if (typeof branch !== 'string' || !branch || branch.startsWith('-')) {
    return no('say which branch is being deployed with --branch <name> (in GitHub Actions it defaults to the branch that started the run)');
  }
  let pinned = [];
  try {
    pinned = pinnedKeysFrom(pinnedKeys);
  } catch (e) {
    return no(e.message);
  }
  const commit = await gh.getCommit(ref);
  if (!commit) return no(`${gh.repo} has no commit ${ref}`);
  sha = commit.sha;

  // 1. the branch: guarded by its settings now, and the commit is on it (both read at one tip)
  const tip = await gh.getCommit(`heads/${branch}`);
  if (!tip) return no(`there is no branch ${branch}`);
  const now = await loadBaseConfig(gh, tip.sha);
  if (!now.config) return no(now.error.replace(` on ${tip.sha}`, ` on ${branch}`));
  if (now.config.mode === 'off') return no("Sureship is off in this repo's settings, so nothing checked the merge");
  if (!now.config.baseBranches.includes(branch)) return no(`${branch} is not a branch Sureship guards (${now.config.baseBranches.join(', ')})`);
  if (!(await gh.onBranch(tip.sha, sha))) return no(`${short(sha)} is not on ${branch}`);
  checks.push(`${short(sha)} is on ${branch}, a branch Sureship guards`);

  // 2. the pull request that merged this exact commit into this branch
  const pulls = (await gh.commitPulls(sha)).filter((p) => p.mergedAt);
  let mergedAs = pulls.filter((p) => p.mergeCommitSha === sha);
  let lookedBack = null;
  if (!mergedAs.length) {
    // GitHub ties commits to merged pull requests only on the default branch
    const found = await gh.findMergedPull(branch, sha);
    if (found.pr) mergedAs = [found.pr];
    else lookedBack = found;
  }
  if (!mergedAs.length) {
    const inside = pulls.find((p) => p.baseRef === branch);
    if (inside) return no(`${short(sha)} is a commit inside #${inside.number}, not the commit it merged as (${short(inside.mergeCommitSha)}): deploy that one`);
    const more = lookedBack?.limitHit ? ` (or it merged long ago: Sureship looked through the ${lookedBack.searched} latest closed pull requests into ${branch})` : '';
    return no(`no pull request merged ${short(sha)}: it was pushed straight to the branch${more}`);
  }
  const pick = mergedAs.find((p) => p.baseRef === branch);
  if (!pick) return no(`#${mergedAs[0].number} merged into ${mergedAs[0].baseRef}, not into ${branch}`);
  const pr = await gh.getPR(pick.number);
  prInfo = { number: pr.number, title: pr.title, url: pr.url };
  const mergedAt = pr.mergedAt || pick.mergedAt;
  if (!pr.merged || pr.mergeCommitSha !== sha || !mergedAt) return no(`GitHub does not show #${pr.number} as merged as ${short(sha)}`);

  // 3. the settings the branch had just before the merge
  const baseSha = await baseBefore(gh, commit, pr);
  if (!baseSha) return no(`could not find where ${branch} was before #${pr.number} merged`);
  const before = await loadBaseConfig(gh, baseSha);
  if (!before.config) return no(`before the merge: ${before.error}`);
  if (before.config.mode === 'off') return no(`Sureship was off in this repo's settings when #${pr.number} merged, so nothing checked the merge`);
  if (!before.config.baseBranches.includes(branch)) return no(`${branch} was not a branch Sureship guarded when #${pr.number} merged`);

  const views = [
    { label: 'the settings before the merge', config: before.config },
    { label: `the settings on ${branch} now`, config: now.config },
  ];
  if (pinned.length) views.push({ label: 'the keys pinned in the deploy job', config: { ...now.config, reviewers: { ...now.config.reviewers, keys: pinned } } });

  // 4. the pull request itself: no skip label when it merged, a signed clean review and a
  // person's sign-off from before the merge, under every set of keys that counts
  const reasons = await proveMerge(gh, pr, mergedAt, views, notes, baseSha);
  if (reasons.length) return no(...reasons);

  // 5. everything the branch gained between the review and the merge came in by a pull
  // request merged into it and proven the same way, not by a straight push nobody reviewed
  const unseen = await gh.commitsBetween(pr.headSha, baseSha);
  if (!unseen) return no(`could not compare the reviewed commit ${short(pr.headSha)} with ${branch} before the merge`);
  if (unseen.total > unseen.commits.length || unseen.total > MAX_UNSEEN) {
    return no(`${branch} gained ${unseen.total} commits that the review of #${pr.number} didn't include; Sureship checks up to ${MAX_UNSEEN}: review it again on top of ${branch}`);
  }
  const inSet = new Map(unseen.commits.map((c) => [c.sha, c]));
  const chain = [];
  for (let at = inSet.get(baseSha); at && chain.length <= MAX_UNSEEN; at = inSet.get(at.parents[0])) chain.push(at.sha);
  const onChain = new Set(chain);
  const proven = new Set();
  const laterViews = views.filter((v) => v.config !== before.config); // its own earlier settings are older still
  for (const at of chain) {
    let by = (await gh.commitPulls(at)).filter((p) => p.mergedAt && p.baseRef === branch);
    if (!by.some((p) => p.mergeCommitSha === at)) {
      const found = (await gh.findMergedPull(branch, at)).pr;
      if (found) by = [found, ...by];
    }
    const own = by.find((p) => p.mergeCommitSha === at);
    if (!own) {
      // a commit of a pull request rebased onto the branch: proven with its last commit
      if (by.some((p) => onChain.has(p.mergeCommitSha))) continue;
      return no(`${short(at)} reached ${branch} before #${pr.number} merged without a pull request, so its code shipped unreviewed`);
    }
    if (proven.has(own.number)) continue;
    if (Date.parse(own.mergedAt) > Date.parse(mergedAt)) return no(`#${own.number} shows as merged after #${pr.number}, which can't be: look at ${short(at)}`);
    const full = await gh.getPR(own.number);
    const why = await proveMerge(gh, full, own.mergedAt, laterViews, notes);
    if (why.length) return no(`${short(at)} came in before #${pr.number} by #${own.number}, which isn't proven: ${why[0]}`);
    proven.add(own.number);
  }
  if (proven.size) checks.push(`the ${proven.size} pull request${proven.size > 1 ? 's' : ''} merged into ${branch} since the review ${proven.size > 1 ? 'were' : 'was'} proven too`);
  checks.push(`merged by #${pr.number} "${oneLine(pr.title, 80)}"`);
  checks.push(`a signed clean review for ${short(pr.headSha)} came before the merge, with every required gate passed`);
  if (pinned.length) checks.push('the review is signed with a key pinned in the deploy job');
  return { ok: true, sha, branch, pr: prInfo, checks, notes, reasons: [] };
}

export function renderVerify(r) {
  const lines = [r.ok ? `sureship verify-deploy: ${short(r.sha)} may be deployed` : `sureship verify-deploy: do not deploy${r.sha ? ` ${short(r.sha)}` : ''}`];
  for (const c of r.checks) lines.push(`  ✓ ${c}`);
  for (const x of r.reasons) lines.push(`  ✗ ${x}`);
  for (const n of r.notes) lines.push(`  · ${n}`);
  return lines.join('\n');
}
