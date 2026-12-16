// A program: work bigger than one pull request, planned as program.md with phase files in
// phases/. Each phase is one pull request, built, reviewed and merged in turn. This file holds
// the pure rules `sureship program` and the merge gate share: which phase comes next, the
// branch a phase is built on, how many review rounds a phase has used, and the exit gates a
// person signs off instead of a test.

/** Review states that count for a line a person writes in a review. A dismissed one doesn't. */
const COUNTED = new Set(['APPROVED', 'COMMENTED']);

/** A task's gate that a person checks, not a test: `Gate: sign-off: the launch email reads right (I3)`. */
const SIGNOFF_GATE = /^[ \t]*`?sign-?off`?[ \t]*:[ \t]*(\S.*)$/i;

/** What a person signs off for a task whose gate isn't code, or null for a gate a test runs. */
export function signoffOf(gate) {
  const m = SIGNOFF_GATE.exec(String(gate ?? ''));
  return m ? m[1].trim() : null;
}

/** The tasks of a spec (or one phase) whose gates a person signs off: [{ task, text }], task counted from 1. */
export function signoffTasks(tasks) {
  const out = [];
  (tasks || []).forEach((t, i) => {
    const text = signoffOf(t.gate);
    if (text) out.push({ task: i + 1, text });
  });
  return out;
}

export const SIGNOFF_RE = /^[ \t>*-]*sureship-signoff[ \t]+T(\d{1,3})[ \t]*:[ \t]*(\S.*)$/gim;
export const CONTINUE_RE = /^[ \t>*-]*sureship-continue[ \t]*:[ \t]*(\S.*)$/gim;

/** Whether a review carries a sign-off line (so its author's write access is looked up). */
export const hasSignoff = (r) => new RegExp(SIGNOFF_RE.source, 'im').test(String(r.body || ''));
/** Whether a review carries a line that lifts the cap on review rounds. */
export const hasContinue = (r) => new RegExp(CONTINUE_RE.source, 'im').test(String(r.body || ''));

const clean = (text, max) => String(text).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

/** Why a person's line in a review doesn't count, or null when it does. `commit` asks for the head commit. */
function notCounted(r, pr, { commit }) {
  if (!COUNTED.has(r.state)) return `the review is ${String(r.state || 'unknown').toLowerCase().replace(/_/g, ' ')}, and only an approving or commenting review counts`;
  if (commit && r.commitId !== pr.headSha) return 'it is on an older commit';
  if (r.userType === 'Bot') return 'it is from a bot';
  if (!r.login || r.login === pr.author || r.prAuthors?.has(r.login)) return "it is from the pull request's author";
  if (r.writer !== true) return `${r.login} can't write to the repo${r.writerError ? " (their access couldn't be checked)" : ''}`;
  return null;
}

/**
 * The exit gates people signed off: `Sureship-Signoff T2: <what they checked>` in a review on the
 * head commit by someone who can write to the repo, who isn't the pull request's author or a bot.
 * Returns { signed: Map task -> { by, note }, ignored: [lines that didn't count] }.
 */
export function signoffs(reviews, pr) {
  const signed = new Map();
  const ignored = [];
  for (const r of reviews || []) {
    for (const m of String(r.body || '').matchAll(SIGNOFF_RE)) {
      const task = Number(m[1]);
      const why = notCounted(r, pr, { commit: true });
      if (why) ignored.push(`${r.login || 'someone'}'s sign-off of task T${task} doesn't count: ${why}`);
      else if (!signed.has(task)) signed.set(task, { by: r.login, note: clean(m[2], 500) });
    }
  }
  return { signed, ignored };
}

/** The gate's problems for exit gates nobody signed off. `spec` is the drift check's spec. */
export function signoffProblems(spec, reviews, pr) {
  const need = spec?.signoffs || [];
  if (!need.length) return { problems: [], notes: [] };
  const { signed, ignored } = signoffs(reviews, pr);
  const problems = [];
  for (const s of need) {
    if (signed.has(s.task)) continue;
    problems.push(`task T${s.task} of ${spec.phase ? `${spec.phase} in ` : ''}${spec.file} is signed off by a person, not a test ("${clip(s.text, 80)}"): someone who can write to the repo, not the author, adds "Sureship-Signoff T${s.task}: <what they checked>" to a review on commit ${String(pr.headSha).slice(0, 7)}`);
  }
  const notes = [...signed].map(([t, s]) => `task T${t} signed off by ${s.by}: ${clip(s.note, 100)}`);
  return { problems, notes: [...notes, ...ignored] };
}

const clip = (t, n) => (t.length <= n ? t : `${t.slice(0, n - 1)}…`);

/**
 * The latest line a person wrote to lift the cap on review rounds: `Sureship-Continue: <why>` in
 * an approving or commenting review by someone who can write to the repo, who isn't the pull
 * request's author or a bot. Returns { at, by, reason } or null, and the lines that didn't count.
 */
export function continueLine(reviews, pr) {
  let best = null;
  const ignored = [];
  for (const r of reviews || []) {
    for (const m of String(r.body || '').matchAll(CONTINUE_RE)) {
      const why = notCounted(r, pr, { commit: false }) ?? (Date.parse(r.submittedAt || '') ? null : 'the review has no time');
      if (why) {
        ignored.push(`${r.login || 'someone'}'s Sureship-Continue doesn't count: ${why}`);
        continue;
      }
      const at = Date.parse(r.submittedAt);
      if (!best || at > best.at) best = { at, by: r.login, reason: clean(m[1], 300) };
    }
  }
  return { line: best, ignored };
}

// GitHub's time for the comment first: the continue line is placed by GitHub's time too, and the
// reviewer's own clock may be wrong
const verdictTime = (v) => Date.parse(v.comment?.created_at || '') || Date.parse(v.verdict.createdAt || '') || 0;
// two copies of one signature: the same bytes, however the base64 is written
const sigId = (v) => {
  const raw = v.verdict.signature?.value;
  if (typeof raw !== 'string') return JSON.stringify(v.verdict);
  return Buffer.from(raw, 'base64').toString('base64');
};

/**
 * The review rounds of a pull request, from its signed verdicts (`prNumbers`: its number, or
 * the numbers of every pull request of the same phase). Each signed verdict counts once, at the
 * time GitHub first got it: a copy of it is the same verdict. Only verdicts after `since` (ms)
 * count, by GitHub's time and by the time it was signed, so an old verdict posted again after a
 * continue line doesn't count. A commit is a failed round when any of its verdicts asked for
 * changes: reviewing it again, or going back to it, doesn't undo that.
 * Returns { rounds: [failed round's verdict], reviewed: [commit], failed: n, latest: verdict | null, ignored }.
 */
export function roundsOf(verdicts, prNumbers, since = 0) {
  const prs = new Set([prNumbers].flat());
  const ignored = [];
  const seen = new Set();
  const failing = new Map();
  const reviewed = [];
  let latest = null;
  for (const v of [...(verdicts || [])].sort((a, b) => verdictTime(a) - verdictTime(b))) {
    if (!prs.has(v.verdict.pr)) continue;
    const id = sigId(v);
    if (seen.has(id)) continue;
    seen.add(id);
    const signedAt = Date.parse(v.verdict.createdAt || '') || 0;
    if (verdictTime(v) <= since) continue;
    if (since && signedAt && signedAt <= since) {
      ignored.push(`the verdict for ${String(v.verdict.headSha).slice(0, 7)} posted by ${v.comment?.user?.login || 'someone'} was signed before the review round count started again, so it doesn't count`);
      continue;
    }
    if (!reviewed.includes(v.verdict.headSha)) reviewed.push(v.verdict.headSha);
    if (v.verdict.decision !== 'ship') {
      failing.delete(v.verdict.headSha);
      failing.set(v.verdict.headSha, v.verdict);
    }
    latest = v.verdict;
  }
  const rounds = [...failing.values()];
  return { rounds, reviewed, failed: rounds.length, latest, ignored };
}

/**
 * The round cap of a program phase's pull request: the rounds after the latest continue line from
 * a teammate, and whether `max` of them asked for changes. Once capped, a later `ship` doesn't
 * lift it: only a teammate's `Sureship-Continue:` line does. `verdicts` and `reviews` cover every
 * pull request of the phase (`prNumbers`), so closing one and opening another resets nothing.
 * Returns { rounds, failed, latest, capped, continuedBy, ignored }.
 */
export function roundCap(verdicts, reviews, pr, max, prNumbers = [pr.number]) {
  const cont = continueLine(reviews, pr);
  const r = roundsOf(verdicts, prNumbers, cont.line?.at ?? 0);
  return { ...r, capped: r.failed >= max, continuedBy: cont.line?.by ?? null, ignored: [...cont.ignored, ...r.ignored] };
}

/** The gate's problem for a capped phase, or null. */
export function capProblem(cap, max, numbers) {
  if (!cap.capped) return null;
  const which = [numbers].flat().sort((a, b) => a - b).map((n) => `#${n}`).join(', ');
  return `${cap.failed} review round${cap.failed === 1 ? '' : 's'} of ${which} asked for changes (the cap is ${max}): a person looks at what keeps failing, and a teammate who can write to the repo adds "Sureship-Continue: <why>" to a review to go on`;
}

/**
 * What keeps failing across review rounds that asked for changes: findings raised in more than
 * one round (by file and title), verification rows failed in more than one, and the last summary.
 */
export function failureSummary(rounds) {
  const failed = rounds.filter((v) => v.decision !== 'ship');
  const findings = new Map();
  const rows = new Map();
  for (const v of failed) {
    const seen = new Set();
    for (const f of v.findings || []) {
      if (f.severity !== 'blocker' && f.severity !== 'major') continue;
      const key = `${f.file}\n${String(f.title).toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const e = findings.get(key) || { file: f.file, title: f.title, rounds: 0 };
      e.rounds++;
      findings.set(key, e);
    }
    for (const r of v.verification || []) {
      if (r.result !== 'fail') continue;
      const e = rows.get(r.id) || { id: r.id, rounds: 0, note: '' };
      e.rounds++;
      e.note = clean(r.note || '', 200);
      rows.set(r.id, e);
    }
  }
  const again = (m) => [...m.values()].filter((e) => e.rounds > 1).sort((a, b) => b.rounds - a.rounds);
  return { rounds: failed.length, findings: again(findings), rows: again(rows), last: failed.at(-1)?.summary ? clean(failed.at(-1).summary, 500) : null };
}

/** The phase's name in a branch: phases/02-ui.md -> 02-ui. */
export const phaseStem = (phase) => String(phase).replace(/^phases\//, '').replace(/\.md$/, '');

/** The branch a phase is built on: `sureship/<name>/<phase>`, such as sureship/cancel-order/02-ui. */
export function phaseBranch(slug, phase) {
  return `sureship/${slug}/${phaseStem(phase)}`;
}

/**
 * Where a program stands in a work record: the phases with a pull request before the current
 * one (`done`), the current phase and its pull request, and the phases still to build (`left`,
 * the current one not included). On the base branch, the current phase is merged: its build
 * record arrives only with its merge.
 */
export function phaseState(listed, work) {
  const done = Array.isArray(work?.phases) ? work.phases.map((p) => ({ file: p.file, pr: p.pr })) : [];
  const current = work?.build?.phase ?? null;
  const finished = new Set([...done.map((p) => p.file), ...(current ? [current] : [])]);
  return { done, current, currentPr: current ? work.pr ?? null : null, left: listed.filter((p) => !finished.has(p)), next: listed.find((p) => !finished.has(p)) ?? null };
}

/** The finished phases a build record should carry once `work`'s current phase is merged. */
export function phasesAfter(work) {
  const done = Array.isArray(work?.phases) ? work.phases.map((p) => ({ file: p.file, pr: p.pr })) : [];
  if (work?.build?.phase) done.push({ file: work.build.phase, pr: work.pr ?? null });
  return done;
}
