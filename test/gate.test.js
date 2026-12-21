import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, skipReason, clip, report } from '../src/gate.js';
import { config, verdict, pr, SHA, SHA2 } from './helpers.js';

const facts = (over = {}) => ({ pr: pr(), files: ['src/date.js'], verdict: verdict(), ignored: [], reviews: [], ...over });

test('a clean verdict on the head with passing gates is a success', () => {
  const r = evaluate(config(), facts());
  assert.equal(r.state, 'success');
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
});

test('no verdict fails in enforce mode', () => {
  const r = evaluate(config(), facts({ verdict: null }));
  assert.equal(r.state, 'failure');
  assert.match(r.description, /no Sureship review for commit aaaaaaa/);
});

test('a verdict for an older commit does not count', () => {
  const r = evaluate(config(), facts({ pr: pr({ headSha: SHA2 }) }));
  assert.equal(r.state, 'failure');
  assert.match(r.problems[0], /review is for commit aaaaaaa, but the pull request is now at bbbbbbb/);
});

test('a changes verdict fails and notes when the round limit is reached', () => {
  const v = verdict({ decision: 'changes', round: 3, findings: [{ severity: 'major', title: 'No test', file: 'a.js', line: 1, repro: 'x' }] });
  const r = evaluate(config(), facts({ verdict: v }));
  assert.equal(r.state, 'failure');
  assert.match(r.problems[0], /asked for changes: 0 blocker, 1 major/);
  assert.match(r.notes.join(), /round 3 of 3: a person should look/);
});

test('skipped is never green: a required gate with no result or a failure blocks', () => {
  let r = evaluate(config(), facts({ verdict: verdict({ evidence: [] }) }));
  assert.match(r.problems[0], /required gate "test" has no result/);
  r = evaluate(config(), facts({ verdict: verdict({ evidence: [{ gate: 'test', sha: SHA, status: 'fail' }] }) }));
  assert.match(r.problems[0], /required gate "test" did not pass \(fail\)/);
  r = evaluate(config(), facts({ verdict: verdict({ evidence: [{ gate: 'test', sha: SHA, status: 'not-needed' }] }) }));
  assert.match(r.problems[0], /did not pass \(not-needed\)/);
});

test('gates are required only for the paths a change touches', () => {
  // go-test is required for .go files only
  let r = evaluate(config(), facts({ files: ['cmd/main.go'] }));
  assert.match(r.problems.join(), /required gate "go-test" has no result/);
  r = evaluate(config(), facts({ files: ['README.md'] }));
  assert.equal(r.state, 'success');
});

test('a flaky pass counts, with a note', () => {
  const r = evaluate(config(), facts({ verdict: verdict({ evidence: [{ gate: 'test', sha: SHA, status: 'flaky' }] }) }));
  assert.equal(r.state, 'success');
  assert.match(r.notes.join(), /passed only on retry/);
});

test('optional gates never block', () => {
  const r = evaluate(config(), facts({ verdict: verdict({ evidence: [{ gate: 'test', sha: SHA, status: 'pass' }, { gate: 'lint', sha: SHA, status: 'fail' }] }) }));
  assert.equal(r.state, 'success');
});

test('a skipped security pass blocks unless the repo allows it', () => {
  const v = verdict({ securityPass: { status: 'skipped', note: 'no time' } });
  assert.match(evaluate(config(), facts({ verdict: v })).problems[0], /security pass was skipped/);
  assert.equal(evaluate(config({ review: { requireSecurityPass: false } }), facts({ verdict: v })).state, 'success');
  assert.equal(evaluate(config(), facts({ verdict: verdict({ securityPass: { status: 'not-applicable' } }) })).state, 'success');
});

test('drafts do not pass', () => {
  assert.match(evaluate(config(), facts({ pr: pr({ draft: true }) })).problems[0], /draft/);
});

test('sensitive paths need an approving review from a person on the head commit', () => {
  const files = ['db/migrations/0042_add_index.sql'];
  let r = evaluate(config(), facts({ files }));
  assert.match(r.problems[0], /sensitive paths \(db\/migrations\/0042_add_index.sql\) need an approving review/);
  const approve = (o) => ({ login: 'lead', state: 'APPROVED', commitId: SHA, userType: 'User', writer: true, ...o });
  assert.equal(evaluate(config(), facts({ files, reviews: [approve()] })).state, 'success');
  assert.equal(evaluate(config(), facts({ files, reviews: [approve({ commitId: SHA2 })] })).state, 'failure', 'approval on an old commit');
  assert.equal(evaluate(config(), facts({ files, reviews: [approve({ userType: 'Bot' })] })).state, 'failure', 'bots do not sign off');
  assert.equal(evaluate(config(), facts({ files, reviews: [approve({ login: 'dev' })] })).state, 'failure', 'authors do not sign off their own change');
  assert.equal(evaluate(config(), facts({ files, reviews: [approve({ state: 'COMMENTED' })] })).state, 'failure');
  assert.equal(evaluate(config(), facts({ files, reviews: [approve({ writer: false })] })).state, 'failure', 'only someone who can write to the repo signs off');
  assert.equal(evaluate(config(), facts({ files, reviews: [approve({ writer: undefined })] })).state, 'failure', 'an approval not checked for write access does not count');
});

test('warn mode reports problems but does not block', () => {
  const r = evaluate(config({ mode: 'warn' }), facts({ verdict: null }));
  assert.equal(r.state, 'success');
  assert.equal(r.ok, false);
  assert.match(r.description, /^Warn only, 1 problem: no Sureship review/);
});

test('off mode always passes', () => {
  const r = evaluate(config({ mode: 'off' }), facts({ verdict: null }));
  assert.equal(r.state, 'success');
  assert.match(r.description, /off in this repo's settings/);
});

test('the skip label passes with its reason, and the reason is required', () => {
  const labelled = (body) => facts({ verdict: null, pr: pr({ labels: ['sureship:skip'], body }) });
  let r = evaluate(config(), labelled('Fixes prod.\n\nSureship-Skip-Reason: hotfix for the outage, reviewed on a call'));
  assert.equal(r.state, 'success');
  assert.equal(r.skipped, 'hotfix for the outage, reviewed on a call');
  assert.match(r.description, /^Skipped by label: hotfix/);
  r = evaluate(config(), labelled('no reason here'));
  assert.equal(r.state, 'failure');
  assert.match(r.problems[0], /needs a reason/);
});

test('the skip label is refused when the repo turns skipping off', () => {
  const r = evaluate(config({ skip: { allowed: false } }), facts({ pr: pr({ labels: ['sureship:skip'], body: 'Sureship-Skip-Reason: x' }) }));
  assert.equal(r.state, 'failure');
  assert.match(r.problems[0], /skipping is turned off/);
});

test('strict mode ignores warn, off and the skip label', () => {
  const skipFacts = facts({ verdict: null, pr: pr({ labels: ['sureship:skip'], body: 'Sureship-Skip-Reason: x' }) });
  assert.equal(evaluate(config({ mode: 'off' }), skipFacts, { strict: true }).state, 'failure');
  assert.equal(evaluate(config({ mode: 'warn' }), skipFacts, { strict: true }).state, 'failure');
});

test('pull requests into branches Sureship does not guard pass with a note', () => {
  const r = evaluate(config(), facts({ verdict: null, pr: pr({ baseRef: 'feature/x' }) }));
  assert.equal(r.state, 'success');
  assert.equal(r.notGuarded, true);
});

test('skipReason reads the line in many shapes', () => {
  assert.equal(skipReason('Sureship-Skip-Reason: a'), 'a');
  assert.equal(skipReason('x\n- sureship-skip-reason:   b c  \ny'), 'b c');
  assert.equal(skipReason('> Sureship-Skip-Reason: quoted'), 'quoted');
  assert.equal(skipReason('Sureship-Skip-Reason:   '), null);
  assert.equal(skipReason(null), null);
});

test('descriptions fit GitHub’s 140 characters', () => {
  assert.equal(clip('x'.repeat(200)).length, 140);
  const r = evaluate(config(), facts({ verdict: null, files: ['a/migrations/' + 'x'.repeat(200) + '.sql'] }));
  assert.ok(r.description.length <= 140);
});

test('report lists what blocks the merge', () => {
  const md = report(7, evaluate(config(), facts({ verdict: null })));
  assert.match(md, /### ❌ sureship\/verdict for #7/);
  assert.match(md, /What blocks the merge/);
});

test("with risk.authorSignoff, the repo's admin who opened the pull request can sign off a sensitive change alone", () => {
  const files = ['db/migrations/0042_add_index.sql'];
  const owner = (o) => ({ login: 'dev', state: 'COMMENTED', commitId: SHA, userType: 'User', writer: true, role: 'admin', body: 'Sureship-Owner-Signoff: ran the migration on a copy of production', ...o });
  const on = config({ risk: { humanSignoff: ['**/migrations/**'], authorSignoff: true } });
  // off by default: the author's line counts for nothing, and the problem doesn't mention it
  let r = evaluate(config(), facts({ files, reviews: [owner()] }));
  assert.equal(r.state, 'failure');
  assert.doesNotMatch(r.problems[0], /Sureship-Owner-Signoff/);
  // on: the author's line on the head commit signs off, and the status says no second person checked
  r = evaluate(on, facts({ files, reviews: [owner()] }));
  assert.equal(r.state, 'success', r.problems.join('; '));
  assert.match(r.description, /^Reviewed; signed off by the author dev alone: ran the migration on a copy of production/);
  assert.match(r.notes.join('\n'), /signed off by the author dev alone, as an admin of the repo \(risk\.authorSignoff\)/);
  assert.deepEqual(r.ownerSignoff, { login: 'dev', reason: 'ran the migration on a copy of production' });
  assert.equal(evaluate(on, facts({ files, reviews: [owner({ state: 'APPROVED' })] })).state, 'success');
  // what doesn't count
  const fails = (o, why) => {
    const x = evaluate(on, facts({ files, reviews: [owner(o)] }));
    assert.equal(x.state, 'failure', why);
    assert.match(x.problems[0], /or the author, an admin of the repo, starts a review of it with a line "Sureship-Owner-Signoff: <what they checked>"/, why);
    return x;
  };
  // the author's own lines that don't count say why
  assert.match(fails({ commitId: SHA2 }, 'a sign-off on an older commit').notes.join('\n'), /the author's Sureship-Owner-Signoff line doesn't count: it is on commit /);
  assert.match(fails({ role: 'write' }, 'the author can write but is not an admin').notes.join('\n'), /dev isn't an admin of the repo/);
  assert.match(fails({ role: 'none', writerError: 'timed out' }, 'access not checked').notes.join('\n'), /dev's access couldn't be checked/);
  fails({ role: undefined }, 'access not checked');
  assert.match(fails({ body: 'Sureship-Owner-Signoff: <what they checked>' }, 'the placeholder').notes.join('\n'), /needs a real reason/);
  fails({ body: 'Sureship-Owner-Signoff: ok' }, 'a reason too short to say what was checked');
  fails({ body: 'Notes:\n```\nSureship-Owner-Signoff: ran the migration on a copy\n```' }, 'a line in a code block');
  fails({ body: '<!--\nSureship-Owner-Signoff: ran the migration on a copy\n-->' }, 'a line in an HTML comment the review does not show');
  // only the review's first line counts, at the start of the line, so nothing can hide it
  for (const body of [
    '```\nx\n```\nSureship-Owner-Signoff: ran the migration on a copy',
    '<!x\nSureship-Owner-Signoff: ran the migration on a copy\n>',
    '<style>\nSureship-Owner-Signoff: ran the migration on a copy\n</style>',
    '    Sureship-Owner-Signoff: ran the migration on a copy',
    '> Sureship-Owner-Signoff: ran the migration on a copy',
    'Looks good.\nSureship-Owner-Signoff: ran the migration on a copy',
  ]) fails({ body }, JSON.stringify(body));
  assert.equal(evaluate(on, facts({ files, reviews: [owner({ body: '\n\nSureship-Owner-Signoff: ran the migration on a copy\n\nMore notes below.' })] })).state, 'success', 'the first line, after blank lines, with more text after it');
  // a reason has to say something a reader can see
  assert.match(fails({ body: 'Sureship-Owner-Signoff: \u00a0\u200b\u3164\u{E0041}\u{E0042}' }, 'an invisible reason').notes.join('\n'), /needs a real reason/);
  fails({ body: 'Sureship-Owner-Signoff: <what I checked> ok fine' }, 'a placeholder left in');
  fails({ body: 'Sureship-Owner-Signoff: checked everything here <!--' }, 'an unclosed tag that would hide the rest of the status page');
  const tagged = evaluate(on, facts({ files, reviews: [owner({ body: 'Sureship-Owner-Signoff: ran the migration\u{E0049}\u{E0047} on a copy' })] }));
  assert.equal(tagged.state, 'success');
  assert.doesNotMatch(tagged.description, /[\u{E0000}-\u{E007F}]/u, 'hidden tag characters are dropped');
  // a hostile body is read in linear time
  const started = Date.now();
  for (const body of ['`'.repeat(65536), '~'.repeat(65536), '<!--'.repeat(16384), ' '.repeat(65535) + 'x']) evaluate(on, facts({ files, reviews: [owner({ body })] }));
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  assert.equal(evaluate(on, facts({ files, reviews: [owner({ body: 'Sureship-Owner-Signoff: ran it\u202e on a copy of prod' })] })).description.includes('\u202e'), false, 'control and direction characters are dropped');
  fails({ login: 'someone' }, 'another person writes the line: they approve instead');
  fails({ userType: 'Bot' }, 'a bot');
  fails({ body: 'Sureship-Owner-Signoff:' }, 'no reason');
  fails({ body: 'looks fine' }, 'no line');
  fails({ state: 'CHANGES_REQUESTED' }, 'a review asking for changes');
  // a teammate's approval still counts the usual way, with no owner note
  const lead = { login: 'lead', state: 'APPROVED', commitId: SHA, userType: 'User', writer: true };
  r = evaluate(on, facts({ files, reviews: [owner(), lead] }));
  assert.equal(r.state, 'success');
  assert.equal(r.ownerSignoff, undefined);
  // with nothing sensitive in the change, the line changes nothing
  r = evaluate(on, facts({ reviews: [owner()] }));
  assert.equal(r.state, 'success');
  assert.equal(r.ownerSignoff, undefined);
  // the setting comes from the base branch's settings like every other: a pull request can't turn it on
  assert.throws(() => config({ risk: { authorSignoff: 'yes' } }), /authorSignoff/);
});
