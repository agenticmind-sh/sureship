// The small project (examples/demo-dates): onboarding, then two fixes on the review-only path.
// The first fix shows every refusal on the way to a pinned merge, and the deploy check; the
// second repeats the first one's mistake, so retro turns it into a draft rule.

import { generate } from '../projects/small.js';
import { BY } from '../lib/harness.js';
import { onboard, reviewRound, mergePinned, statusOf, postedVerdicts } from '../lib/steps.js';

// The mistake planted in both fixes: a date formatted in whatever locale the machine has.
const LOCALE = {
  id: 'date-locale',
  files: /^src\/.*\.js$/,
  added: /(DateTimeFormat|toLocale\w*String)\(\s*undefined\b/,
  finding: {
    severity: 'major',
    title: "The date's format depends on the machine's locale",
    problem: 'The formatter is given no locale, so a server with another locale shows other digits and another order of day and month.',
    repro: 'LANG=ar_EG.UTF-8 node -e "import(\'./src/format.js\').then((m) => console.log(m.formatPlacedAt(\'2026-12-15T21:30:00Z\', \'Africa/Addis_Ababa\')))"',
    fix: 'Pass a fixed locale (en-US) to every date formatter.',
    tags: ['date-locale'],
  },
};

const MIDNIGHT_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatPlacedAt } from '../src/format.js';

test("an order placed near midnight shows the shop's local date and time", () => {
  assert.equal(formatPlacedAt('2026-12-15T21:30:00Z', 'Africa/Addis_Ababa'), '2026-12-16 00:30');
});
`;

const placedAt = (locale) => `export function formatPlacedAt(iso, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat(${locale}, { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(iso))
      .map((p) => [p.type, p.value]),
  );
  return \`\${parts.year}-\${parts.month}-\${parts.day} \${parts.hour}:\${parts.minute}\`;
}
`;

const placedDay = (locale) => `
/** The day an order was placed, for its detail page: "Dec 16, 2026", in the shop's time zone. */
export function formatPlacedDay(iso, timeZone) {
  return new Date(iso).toLocaleDateString(${locale}, { timeZone, month: 'short', day: 'numeric', year: 'numeric' });
}
`;

const DAY_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatPlacedDay } from '../src/format.js';

test("the detail page shows the day in the shop's time zone", () => {
  assert.equal(formatPlacedDay('2026-12-15T21:30:00Z', 'Africa/Addis_Ababa'), 'Dec 16, 2026');
});
`;

function setPlacedAt(w, cwd, locale) {
  const src = w.read(cwd, 'src/format.js');
  const start = src.indexOf('export function formatPlacedAt');
  w.write(cwd, 'src/format.js', src.slice(0, start) + placedAt(locale));
}

export async function scenario(w) {
  generate(w.root);
  await w.startGitHub();
  await onboard(w, {
    expect: { stacks: ['node (npm)'], gates: ['npm test'], rules: [/Languages: JavaScript/, /`src\/`: source code/, /camelCase/] },
    fill: [
      [/- Runs on: \(to fill in\)/, '- Runs on: one Node process (`npm start`), behind the shop\'s proxy.'],
      [/- Track: \(to fill in\)/, '- Track: Lite (side project)'],
      [/\(to fill in\): no migrations were found/, '- None: the project has no database; orders are read from data/orders.json.'],
      [/\(to fill in\): anything else Sureship/, '- `data/orders.json`: the shop\'s real orders; tests use their own copies.'],
    ],
  });

  // ---- fix 1: the placed time in the shop's time zone -----------------------------------
  const S = 'fix #1';
  await w.cli(S, 'fix start makes a branch and worktree for the fix', ['fix', 'start', 'date-tz', '--title', "Show the placed time in the shop's time zone"], { must: true, match: /started on sureship\/date-tz/ });
  const wt = `${w.root}/.sureship/worktrees/date-tz`;
  await w.cli(S, 'fix start refuses a name that is taken', ['fix', 'start', 'date-tz', '--title', 'Again'], { code: 1, match: /already exists/ });
  await w.cli(S, 'fix open refuses a branch that changes nothing yet', ['fix', 'open', 'date-tz'], { cwd: wt, code: 1, match: /nothing is built yet/ });
  w.write(wt, 'test/placed.test.js', MIDNIGHT_TEST);
  await w.cli(S, 'fix open refuses changes that are not committed', ['fix', 'open', 'date-tz'], { cwd: wt, code: 1, match: /aren't committed/ });
  w.commitAll(wt, 'Test an order placed near midnight');
  await w.cli(S, 'fix open pushes the branch and opens the pull request', ['fix', 'open', 'date-tz'], { cwd: wt, must: true, match: /pull request #1 is open/ });

  await w.cli(S, 'review prepare refuses a pull request that does not exist', ['review', 'prepare', '99'], { cwd: wt, code: 1, match: /pulls\/99 failed \(404\)/ });
  await w.cli(S, 'merge refuses before any review', ['merge', '1'], { code: 2, match: /no Sureship review for commit/ });
  await w.checkIs(S, 'the check is red before any review', 1, 'failure', /no Sureship review/);

  // round 1: only the failing test is there; the reviewer finds nothing it was told to look for
  let round = await reviewRound(w, S, { cwd: wt, number: 1, rules: [LOCALE], gates: 1, decision: 'ship' });
  await w.checkIs(S, 'a failing gate keeps the check red under a clean verdict', 1, 'failure', /required gate "test" did not pass/);
  await w.cli(S, 'merge refuses while a required gate failed', ['merge', '1'], { code: 2, match: /required gate "test" did not pass/ });

  // round 2: the fix, with the planted locale mistake
  setPlacedAt(w, wt, 'undefined');
  w.commitAll(wt, "Read the placed time in the shop's time zone");
  w.git(wt, 'push', '-q');
  await w.cli(S, 'merge refuses after the head moved past the reviewed commit', ['merge', '1'], { code: 2, match: /the review is for commit \w+, but the pull request is now at/ });
  round = await reviewRound(w, S, { cwd: wt, number: 1, rules: [LOCALE], decision: 'changes' });
  await w.checkIs(S, "the check is red while the review asks for changes", 1, 'failure', /asked for changes: 0 blocker, 1 major/);
  await w.cli(S, 'merge refuses while the review asks for changes', ['merge', '1'], { code: 2, match: /asked for changes/ });

  // round 3: the finding fixed
  setPlacedAt(w, wt, "'en-US'");
  w.commitAll(wt, 'Format the placed time in a fixed locale');
  w.git(wt, 'push', '-q');
  round = await reviewRound(w, S, { cwd: wt, number: 1, rules: [LOCALE], decision: 'ship' });
  w.expect(S, 'three signed verdicts are posted on #1, one per round', postedVerdicts(w, 1).length === 3, `${postedVerdicts(w, 1).length} verdict comments`);
  await w.checkIs(S, 'the check is green on a clean review with every gate passed', 1, 'success', /Reviewed and every required gate passed/);
  await statusOf(w, S, 'date-tz', { cwd: wt, want: { stage: 'merge', waits: /sureship merge 1/ } });
  const merged1 = await mergePinned(w, S, 1, round.verdict.headSha);
  w.syncMain();
  await w.cli(S, 'the order list shows the shop\'s time after the merge (npm test on main)', ['gates', '--base', 'HEAD~1'], { code: 0 });
  await statusOf(w, S, 'date-tz', { want: { stage: 'done' } });

  // ---- deploy check -----------------------------------------------------------------
  const D = 'deploy';
  await w.cli(D, 'verify-deploy accepts the commit #1 merged as', ['verify-deploy', merged1, '--branch', 'main'], { code: 0, match: /may be deployed/ });

  // ---- retro ----------------------------------------------------------------------
  const R = 'retro';
  await w.cli(R, "retro turns #1's finding into a lesson", ['retro', '1'], { code: 0, match: /added to \.sureship\/lessons\/.*topic date-locale/ });
  await w.cli(R, 'the lesson applies to the file it came from', ['lessons', 'match', 'src/format.js'], { code: 0, match: /1 of 1 lesson applies/ });
  // a person commits the lessons straight to main: the deploy check must not pass that commit
  const direct = w.commitAll(w.root, 'Lessons from #1');
  w.git(w.root, 'push', '-q', 'origin', 'main');
  await w.cli(D, 'verify-deploy refuses a commit pushed straight to main', ['verify-deploy', direct, '--branch', 'main'], { code: 1, match: /pushed straight to the branch/ });

  // ---- fix 2: the same mistake on a second pull request -------------------------------
  const T = 'fix #2';
  await w.cli(T, 'fix start makes the second fix', ['fix', 'start', 'placed-day', '--title', 'Show the day an order was placed'], { must: true });
  const wt2 = `${w.root}/.sureship/worktrees/placed-day`;
  w.write(wt2, 'src/format.js', w.read(wt2, 'src/format.js') + placedDay('undefined'));
  w.write(wt2, 'test/day.test.js', DAY_TEST);
  w.commitAll(wt2, 'Show the day an order was placed');
  await w.cli(T, 'fix open opens #2', ['fix', 'open', 'placed-day'], { cwd: wt2, must: true, match: /pull request #2 is open/ });
  round = await reviewRound(w, T, { cwd: wt2, number: 2, rules: [LOCALE], decision: 'changes' });
  w.expect(T, "the review context for #2 carries the lesson from #1, read from main", round.context.lessons.some((l) => l.topic === 'date-locale' && l.matched.includes('src/format.js')), `${round.context.lessons.length} lesson(s) from ${round.context.lessonsFrom}`);
  w.write(wt2, 'src/format.js', w.read(wt2, 'src/format.js').replace("toLocaleDateString(undefined", "toLocaleDateString('en-US'"));
  w.commitAll(wt2, 'Format the day in a fixed locale');
  w.git(wt2, 'push', '-q');
  round = await reviewRound(w, T, { cwd: wt2, number: 2, rules: [LOCALE], decision: 'ship' });
  await w.checkIs(T, 'the check is green on the clean second round', 2, 'success');
  const merged2 = await mergePinned(w, T, 2, round.verdict.headSha);
  w.syncMain();
  await w.cli(D, 'verify-deploy accepts the commit #2 merged as, on top of the direct push it was built on', ['verify-deploy', merged2, '--branch', 'main'], { code: 0, match: /may be deployed/ });

  await w.cli(R, 'retro on #2 makes the repeated mistake a draft rule', ['retro', '2'], { code: 0, match: /draft rule "date-locale": found on #1, #2/ });
  const drafts = w.read(w.root, '.sureship/lessons/drafts.md');
  w.expect(R, 'drafts.md holds the draft rule, waiting for a person', /date-locale/.test(drafts) && /draft/.test(drafts), drafts.split('\n').find((l) => /date-locale/.test(l)) || 'no line for date-locale');
  await w.cli(R, 'a person accepts the draft rule (the CLI command a person runs)', ['retro', 'accept', 'date-locale', '--by', 'Ana Reviewer'], { code: 0, match: /accepted "date-locale"/, by: BY.person });
  await w.cli(R, 'retro accept refuses a draft rule that is already accepted', ['retro', 'accept', 'date-locale', '--by', 'Ana Reviewer'], { code: 1, match: /already accepted/, by: BY.person });
  await w.cli(R, 'retro accept refuses a topic with no draft rule', ['retro', 'accept', 'no-such-topic', '--by', 'Ana Reviewer'], { code: 1, match: /no draft rule "no-such-topic"/, by: BY.person });
  await w.cli(R, 'the accepted review rule leaves the house rules confirmed', ['rules', 'check'], { code: 0 });
  await w.cli(R, 'lessons check finds every lesson file and the index in order', ['lessons', 'check'], { code: 0, match: /2 lessons in 1 area/ });
  await w.cli('onboarding', 'doctor still passes at the end', ['doctor'], { code: 0 });
}
