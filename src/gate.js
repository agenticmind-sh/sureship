// The merge gate. One pure function decides whether a pull request may merge, from facts
// read off GitHub. The GitHub check and the merge command both use it, so they can never
// disagree. Being pure makes every rule easy to test.

import { requiredGatesFor, isPassing } from './evidence.js';
import { filterFiles } from './glob.js';
import { countFindings } from './verdict.js';
import { short } from './state.js';
import { acceptances, auditProblems } from './security.js';
import { signoffProblems, roundCap, capProblem } from './program.js';

export const SKIP_REASON_RE = /^[ \t>*-]*sureship-skip-reason:[ \t]*(\S.*)$/im;

/**
 * The author's own sign-off on a sensitive change, for a repo where one person both opens the
 * pull requests and owns the repo (risk.authorSignoff). GitHub doesn't let an author approve
 * their own pull request, so it is a line in a review: `Sureship-Owner-Signoff: <reason>`.
 * It counts only as the review's first line, at the start of the line, so it is plain text every
 * reader sees: nothing before it can hide it in a code block, an HTML comment or other raw HTML.
 */
export const OWNER_SIGNOFF_RE = /^sureship-owner-signoff[ \t]*:(.*)$/i;
const firstLine = (body) => {
  const text = String(body || '').replace(/^\uFEFF/, '');
  const at = text.search(/\S/);
  if (at < 0) return '';
  const start = text.lastIndexOf('\n', at) + 1; // the line's own start, so an indented line stays indented
  const end = text.indexOf('\n', at);
  return text.slice(start, end < 0 ? undefined : end).replace(/\r$/, '');
};
const ownerLine = (r) => OWNER_SIGNOFF_RE.exec(firstLine(r.body));
export const hasOwnerSignoff = (r) => Boolean(ownerLine(r));
// characters that show nothing or change how text around them reads: control and format
// characters, private-use, combining joiners, variation selectors, tags and blank fillers
const HIDDEN = /[\p{C}\u034F\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0000}-\u{E01EF}]/gu;
const cleanReason = (text) => {
  const plain = String(text).replace(HIDDEN, '').replace(/\p{Z}+/gu, ' ').trim();
  return [...plain].slice(0, 200).join('').trim();
};
const realReason = (reason) => !/<[^<>]*>/.test(reason) && (reason.match(/[\p{L}\p{N}]/gu) || []).length >= 8;

/**
 * The author's sign-off that counts on this commit: { login, reason } or null, and why the
 * author's own lines didn't count (`ignored`). A line counts when it is in a review (approving or
 * a comment) on the head commit, by the pull request's author, not a bot, who is an admin of the
 * repo, with a real reason. Only when the base branch's settings turn risk.authorSignoff on.
 */
export function ownerSignoff(reviews, pr, config) {
  const ignored = [];
  if (config.risk.authorSignoff !== true || !pr.author) return { signoff: null, ignored };
  for (const r of [...reviews].reverse()) {
    if (r.login !== pr.author || r.userType === 'Bot') continue;
    if (r.state !== 'APPROVED' && r.state !== 'COMMENTED') continue;
    const m = ownerLine(r);
    if (!m) continue;
    const reason = cleanReason(m[1]);
    let why = null;
    if (r.commitId !== pr.headSha) why = `it is on commit ${short(r.commitId || '')}, not ${short(pr.headSha)}`;
    else if (r.role !== 'admin') why = r.writerError ? `${r.login}'s access couldn't be checked` : `${r.login} isn't an admin of the repo`;
    else if (!realReason(reason)) why = 'it needs a real reason: say what was checked';
    if (!why) return { signoff: { login: r.login, reason }, ignored };
    if (ignored.length < 3) ignored.push(`the author's Sureship-Owner-Signoff line doesn't count: ${why}`);
  }
  return { signoff: null, ignored };
}

export function skipReason(body) {
  const m = String(body || '').match(SKIP_REASON_RE);
  return m ? m[1].trim().slice(0, 300) : null;
}

/** Status descriptions on GitHub are limited to 140 characters. */
export function clip(text, max = 140) {
  return text.length <= max ? text : text.slice(0, max - 1) + '…';
}

/**
 * facts = {
 *   pr: { number, draft, baseRef, headSha, author, labels: [names], body },
 *   files: [changed paths],
 *   verdict: verdict object or null (already filtered to ones signed with a reviewer key),
 *   ignored: [notes about verdict comments that did not count],
 *   rejected: how many verdict comments did not count,
 *   reviews: [{ login, state, commitId, userType, writer }] (writer: the author can write to the repo),
 *   drift: what the spec and the drift check found (src/drift.js), or null,
 *   polish: the screens, shots and brand check of screen work (src/polish.js), or null,
 * }
 * opts.strict: ignore mode and the skip label (used by merge, which never relaxes).
 */
export function evaluate(config, facts, opts = {}) {
  const { pr, files = [], verdict = null, ignored = [], rejected = ignored.length, reviews = [], drift = null } = facts;
  const mode = opts.strict ? 'enforce' : config.mode;
  const problems = [];
  const notes = [...ignored];
  const result = (extra) => finish(mode, problems, notes, extra);

  if (mode === 'off') {
    return result({ description: "Sureship is off in this repo's settings", off: true });
  }

  if (!config.baseBranches.includes(pr.baseRef)) {
    notes.push(`base branch ${pr.baseRef} is not one Sureship guards (${config.baseBranches.join(', ')})`);
    return result({ description: `Not checked: ${pr.baseRef} is not a guarded branch`, notGuarded: true });
  }

  if (!opts.strict && (pr.labels || []).includes(config.skip.label)) {
    if (!config.skip.allowed) {
      problems.push(`the "${config.skip.label}" label is on this pull request, but skipping is turned off in this repo's settings`);
    } else {
      const reason = skipReason(pr.body);
      if (!reason) {
        problems.push(`the "${config.skip.label}" label needs a reason: add a line "Sureship-Skip-Reason: <why>" to the pull request description`);
      } else {
        notes.push(`skipped by label, reason: ${reason}`);
        return result({ description: `Skipped by label: ${reason}`, skipped: reason });
      }
    }
  }

  if (pr.draft) problems.push('the pull request is a draft');

  const head = pr.headSha;
  if (!config.reviewers.keys.length) {
    problems.push('no reviewer keys in the base branch settings, so no review can count: run `sureship keys new` and add the key to reviewers.keys');
  } else if (!verdict) {
    problems.push(
      rejected
        ? `no signed Sureship review for commit ${short(head)}. ${ignored[0].replace(/^verdict comment (by \S+) ignored:/, 'The verdict comment $1 was ignored:')}${rejected > 1 ? ` (and ${rejected - 1} more ignored)` : ''}`
        : `no Sureship review for commit ${short(head)} yet`,
    );
  } else if (verdict.headSha !== head) {
    problems.push(`the review is for commit ${short(verdict.headSha)}, but the pull request is now at ${short(head)}: review the new commits`);
  } else if (verdict.pr !== pr.number) {
    problems.push(`the review names pull request #${verdict.pr}, not #${pr.number}`);
  } else {
    const c = countFindings(verdict.findings);
    if (verdict.decision !== 'ship') {
      problems.push(`the review asked for changes: ${c.blocker} blocker, ${c.major} major`);
      if (verdict.round && verdict.round >= config.review.maxRounds) {
        notes.push(`this is review round ${verdict.round} of ${config.review.maxRounds}: a person should look at what keeps failing`);
      }
    }
    if (config.review.requireSecurityPass && verdict.securityPass.status === 'skipped') {
      problems.push('the security pass was skipped, and this repo requires it');
    }
    // the security audit with Cloudflare's skill: an open high or critical finding blocks until a teammate accepts it
    const { accepted, ignored: notCounted } = acceptances(reviews, pr);
    const audit = auditProblems(config.review.securityAudit || 'off', verdict.securityAudit, accepted);
    problems.push(...audit.problems);
    notes.push(...audit.notes, ...(config.review.securityAudit === 'off' ? [] : notCounted));
    if (drift?.spec) {
      // a spec'd pull request: the review answers every row of the spec's verification table
      const results = new Map((verdict.verification || []).map((r) => [r.id, r]));
      const missing = drift.spec.rows.filter((r) => !results.has(r.id)).map((r) => r.id);
      if (missing.length) problems.push(`the review has no result for verification ${missing.length === 1 ? 'row' : 'rows'} ${missing.join(', ')} of ${drift.spec.file}`);
      for (const r of drift.spec.rows) {
        const got = results.get(r.id);
        if (got?.result === 'fail') problems.push(`verification row ${r.id} failed: ${clip(got.note || 'no note')}`);
      }
    }
    for (const gate of requiredGatesFor(config, files)) {
      const ev = (verdict.evidence || []).find((e) => e.gate === gate.name && head.startsWith(e.sha));
      if (!ev) problems.push(`required gate "${gate.name}" has no result on commit ${short(head)}`);
      else if (!isPassing(ev.status)) problems.push(`required gate "${gate.name}" did not pass (${ev.status})`);
      else if (ev.status === 'flaky') notes.push(`gate "${gate.name}" passed only on retry`);
    }
  }

  if (drift) {
    problems.push(...(drift.problems || []).map((p) => `spec: ${p}`));
    for (const f of drift.findings || []) problems.push(`drift: ${f.title}`);
    notes.push(...(drift.notes || []));
    // an exit gate that isn't code: a person signs it off on the head commit
    const signed = signoffProblems(drift.spec, reviews, pr);
    problems.push(...signed.problems);
    notes.push(...signed.notes);
  }
  if (facts.polish) {
    // screen work: a before and an after shot of every screen, and nothing off the brand
    problems.push(...facts.polish.problems.map((p) => `polish: ${p}`));
    notes.push(...facts.polish.notes.map((n) => `polish: ${n}`));
  }
  if (drift?.spec?.phase) {
    // a program phase: past review.maxRounds rounds of changes, only a teammate's continue line goes on
    const max = config.review.maxRounds;
    const all = facts.rounds || { prs: [pr.number], verdicts: facts.verdicts || [], reviews };
    const cap = roundCap(all.verdicts, all.reviews, pr, max, all.prs);
    if (all.problem) problems.push(all.problem);
    const p = capProblem(cap, max, cap.rounds.length ? [...new Set(cap.rounds.map((v) => v.pr))] : all.prs);
    if (p) problems.push(p);
    if (cap.continuedBy) notes.push(`the round cap was lifted by ${cap.continuedBy}`);
  }

  // GitHub lists at most 3000 changed files: past that, a sensitive path or a plan change could hide
  const listed = files.listed ?? files.length;
  if (typeof pr.changedFiles === 'number' && pr.changedFiles > listed) {
    problems.push(`GitHub listed only ${listed} of the ${pr.changedFiles} files this pull request changes, so Sureship can't check them all: split it up`);
  }

  const approvals = reviews.filter((r) => r.state === 'APPROVED' && r.commitId === head && r.userType !== 'Bot' && r.login !== pr.author);
  const byTeammate = approvals.some((r) => r.writer === true);
  const outsiders = approvals.filter((r) => r.writer !== true).map((r) => r.login);
  const byOwner = byTeammate ? { signoff: null, ignored: [] } : ownerSignoff(reviews, pr, config);
  const owner = byOwner.signoff;
  const signedOff = byTeammate || Boolean(owner);
  let hint = outsiders.length ? ` (an approval from ${outsiders.slice(0, 3).join(', ')} doesn't count: only someone who can write to the repo signs off${approvals.some((r) => r.writerError) ? ', and their access couldn\'t be checked' : ''})` : '';
  if (config.risk.authorSignoff === true) hint += `${hint ? ';' : ','} or the author, an admin of the repo, starts a review of it with a line "Sureship-Owner-Signoff: <what they checked>"`;
  const risky = filterFiles(files, config.risk.humanSignoff);
  const needs = [];
  if (risky.length) needs.push(`changes to sensitive paths (${risky.slice(0, 3).join(', ') + (risky.length > 3 ? ` and ${risky.length - 3} more` : '')}) need`);
  // a change of course goes through a teammate, like a sensitive path (unless the repo turned it off)
  if (config.review.planSignoff !== false) for (const reason of drift?.signoff || []) needs.push(`${reason}: it needs`);
  if (!signedOff) {
    for (const what of needs) problems.push(`${what} an approving review from a person on commit ${short(head)}${hint}`);
    if (needs.length) notes.push(...byOwner.ignored);
  } else if (owner && needs.length) {
    // shown on the status and in the summary, so whoever reads it sees no second person checked
    notes.push(`signed off by the author ${owner.login} alone, as an admin of the repo (risk.authorSignoff): ${owner.reason}`);
    return result({ description: `Reviewed; signed off by the author ${owner.login} alone: ${owner.reason}`, ownerSignoff: owner });
  }

  return result({});
}

function finish(mode, problems, notes, extra) {
  const ok = problems.length === 0;
  let state;
  let description = extra.description;
  if (ok) {
    state = 'success';
    description ||= 'Reviewed and every required gate passed';
  } else if (mode === 'warn') {
    state = 'success';
    description = `Warn only, ${problems.length} problem${problems.length > 1 ? 's' : ''}: ${problems[0]}`;
  } else {
    state = 'failure';
    description = problems.length > 1 ? `${problems.length} problems. First: ${problems[0]}` : problems[0];
  }
  return { mode, ok, state, description: clip(description), problems, notes, ...extra };
}

/** A short Markdown report of a gate result, for logs and the Actions job summary. */
export function report(prNumber, r) {
  const icon = r.state === 'success' ? (r.ok ? '✅' : '⚠️') : '❌';
  const lines = [`### ${icon} sureship/verdict for #${prNumber}`, '', r.description];
  if (r.problems.length) {
    lines.push('', '**What blocks the merge:**');
    for (const p of r.problems) lines.push(`- ${p}`);
  }
  if (r.notes.length) {
    lines.push('', '**Notes:**');
    for (const n of r.notes) lines.push(`- ${n}`);
  }
  return lines.join('\n');
}
