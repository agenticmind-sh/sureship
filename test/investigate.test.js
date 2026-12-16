// The investigate stage: a root cause from evidence, then handed to a fix or a spec.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkInvestigation, blankInvestigation, setInvestigationStatus, investigationCheckSchema, investigationHandSchema } from '../src/investigation.js';
import { runInvestigateStart, runInvestigateCheck, runInvestigateDone, runInvestigateHand, investigationFile } from '../src/commands/investigate.js';
import { pullBody } from '../src/build.js';
import { loadWork, workSchema } from '../src/work.js';
import { validate } from '../src/schema.js';
import { config as testConfig } from './helpers.js';
import { buildReady, NOW } from './work-fixture.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const CONFIG = testConfig();

/** A report whose root cause is found. `over` replaces whole sections. */
function report(over = {}, status = 'found') {
  const s = {
    Symptom: 'Some buyers are charged twice for one order, since the 12 December release.',
    'Evidence asked for': [
      '- R1: the order service log lines for order 1234 at the time of the payment',
      '  How: `grep "order=1234" /var/log/orders.log`',
      '- R2: the payment provider\'s list of charges for order 1234',
      '  How: the provider dashboard, Payments, filter by order 1234',
    ].join('\n'),
    Evidence: [
      '- E1: two "charge sent" lines for order 1234, 40 ms apart',
      '  From: R1',
      '  Source: orders.log, 12 Dec 14:03, lines the developer pasted',
      '  Kind: reported',
      '- E2: two charges at the provider, both succeeded',
      '  From: R2',
      '  Source: provider dashboard, given by the developer',
      '  Kind: reported',
      '- E3: the retry in charge() runs on a 30 ms timer, before the 2 s call timeout',
      '  Source: src/orders/state.js:1, read in the code',
      '  Kind: observed',
    ].join('\n'),
    Hypotheses: [
      '- H1: the buyer pressed Pay twice',
      '  Status: ruled out',
      '  Evidence: E1 (one request id for both lines)',
      '- H2: the retry fires before the first call times out',
      '  Status: confirmed',
      '  Evidence: E1, E2, E3',
    ].join('\n'),
    'Root cause': ['Cause: charge() retries after 30 ms while the first call is still waiting, so both calls go through.', 'Evidence: E1, E3', 'Code: src/orders/state.js:1'].join('\n'),
    'Hand-off': ['To: fix', 'Why: one timer value and a test; no decision needed.'].join('\n'),
    ...over,
  };
  return ['---', `status: ${status}`, '---', '', '# Charged twice', '', ...Object.entries(s).filter(([, v]) => v !== undefined).flatMap(([k, v]) => [`## ${k}`, '', v, ''])].join('\n');
}

const lines = (files) => (rel) => (rel in files ? files[rel] : null);
const CODE = lines({ 'src/orders/state.js': 3 });

test('a root cause that rests on evidence is ready; each gap is named', () => {
  let r = checkInvestigation(report(), { codeLines: CODE });
  assert.deepEqual(r.problems, []);
  assert.equal(r.ready, true);
  assert.deepEqual(r.rootCause, { cause: 'charge() retries after 30 ms while the first call is still waiting, so both calls go through.', evidence: ['E1', 'E3'], code: ['src/orders/state.js:1'] });
  assert.equal(r.handTo, 'fix');
  assert.deepEqual(validate({ slug: 'charged-twice', file: 'x', ...r }, investigationCheckSchema), []);

  const fails = (over, re) => {
    const x = checkInvestigation(report(over), { codeLines: CODE });
    assert.equal(x.ready, false);
    assert.match(x.problems.join('\n'), re);
  };
  // a hypothesis left open, none confirmed, or two confirmed
  fails({ Hypotheses: '- H1: the retry\n  Status: open' }, /H1 is still open: rule it out or confirm it with evidence/);
  fails({ Hypotheses: '- H1: the retry\n  Status: ruled out\n  Evidence: E1' }, /no hypothesis is confirmed/);
  fails({ Hypotheses: '- H1: a\n  Status: confirmed\n  Evidence: E1\n- H2: b\n  Status: confirmed\n  Evidence: E3' }, /H1 and H2 are all confirmed/);
  // a confirmed or ruled out hypothesis without evidence, or citing evidence that isn't there
  fails({ Hypotheses: '- H1: the retry\n  Status: confirmed' }, /H1 is confirmed: give Evidence:/);
  fails({ Hypotheses: '- H1: the retry\n  Status: confirmed\n  Evidence: E9' }, /H1: Evidence: names E9, which isn't in Evidence/);
  // a request with no answer, unless skipped with a reason
  fails({ 'Evidence asked for': '- R1: log lines\n  How: `grep x`\n- R3: the database row\n  How: `select * from orders where id = 1234`' }, /R3 has no answer/);
  assert.equal(checkInvestigation(report({ 'Evidence asked for': '- R1: log lines\n  How: `grep x`\n- R2: charges\n  How: dashboard\n- R3: the row\n  How: `select 1`\n  Status: skipped: the developer has no database access' }), { codeLines: CODE }).ready, true);
  // a request with no exact How
  fails({ 'Evidence asked for': '- R1: log lines\n- R2: charges\n  How: dashboard' }, /R1: give How: the exact command/);
  // evidence with no source or kind
  fails({ Evidence: '- E1: two lines\n  From: R1\n  Kind: reported\n- E2: two charges\n  From: R2\n  Source: x\n  Kind: told\n- E3: timer\n  Source: code\n  Kind: observed' }, /E1: give Source:[\s\S]*E2: give Kind: observed/);
  // the root cause without evidence, or with evidence the confirmed hypothesis doesn't share
  fails({ 'Root cause': 'Cause: the retry.\nCode: src/orders/state.js:1' }, /Root cause: give Evidence:/);
  fails({ 'Root cause': 'Cause: the retry.\nEvidence: E2\nCode: src/orders/state.js:1', Hypotheses: '- H1: retry\n  Status: confirmed\n  Evidence: E1, E3' }, /shares nothing with H1/);
  // a place in the code that isn't there
  fails({ 'Root cause': 'Cause: the retry.\nEvidence: E1\nCode: src/orders/gone.js:4' }, /src\/orders\/gone\.js isn't in the project/);
  fails({ 'Root cause': 'Cause: the retry.\nEvidence: E1\nCode: src/orders/state.js:40' }, /has 3 lines, so src\/orders\/state\.js:40 isn't in it/);
  fails({ 'Root cause': 'Cause: the retry.\nEvidence: E1\nCode: somewhere in orders' }, /is not a file and line/);
  // outside the code is allowed, with a reason
  r = checkInvestigation(report({ 'Root cause': 'Cause: the provider retries on its side.\nEvidence: E1, E3\nCode: none: the provider\'s retry setting' }), { codeLines: CODE });
  assert.equal(r.ready, true, r.problems.join('\n'));
  assert.ok(r.notes.some((n) => /outside the code/.test(n)));
  // a hand-off that isn't fix or spec
  fails({ 'Hand-off': 'To: later\nWhy: x' }, /Hand-off: give To: fix/);
  // ids
  fails({ Evidence: '- two lines\n  Source: x\n  Kind: reported' }, /has no id: start it with E1:/);
  fails({ Hypotheses: '- H1: a\n  Status: confirmed\n  Evidence: E1\n- H1: b\n  Status: ruled out\n  Evidence: E3' }, /H1 is used twice/);
  // a missing section, a secret
  fails({ Symptom: 'x', 'Hand-off': undefined }, /## Hand-off is missing/);
  fails({ Evidence: '- E1: the line\n  From: R1\n  Source: DATABASE_URL=postgres://app:hunter22@db/orders\n  Kind: reported' }, /looks like a secret/);
});

test('while open, the gaps are notes; found or handed makes them problems', () => {
  const open = checkInvestigation(report({ Hypotheses: '- H1: retry\n  Status: open' }, 'open'), { codeLines: CODE });
  assert.deepEqual(open.problems, []);
  assert.equal(open.ready, false);
  assert.ok(open.notes.some((n) => /^not found yet: H1 is still open/.test(n)));
  const blank = checkInvestigation(blankInvestigation('Charged twice'), { codeLines: CODE });
  assert.deepEqual(blank.problems, []);
  assert.equal(blank.status, 'open');
  assert.ok(blank.notes.some((n) => /Symptom: say what is seen/.test(n)));
  // a status that isn't one
  assert.match(checkInvestigation(report({}, 'solved'), { codeLines: CODE }).problems.join('\n'), /status is "solved"/);
  assert.match(setInvestigationStatus(report({}, 'open'), 'handed', 'fix:charge-retry'), /^---\nstatus: handed\nhandedTo: fix:charge-retry\n---/);
});

test('investigate start, done and hand to a fix, from the CLI functions', async () => {
  const { root } = await buildReady({ spec: false });
  assert.throws(() => runInvestigateStart(root, { slug: 'charged-twice' }), /give --title/);
  const s = runInvestigateStart(root, { slug: 'charged-twice', title: 'Buyers charged twice' });
  assert.equal(s.file, investigationFile('charged-twice'));
  assert.throws(() => runInvestigateStart(root, { slug: 'charged-twice', title: 'x' }), /already exists/);
  assert.equal(runInvestigateCheck(root, { slug: 'charged-twice' }).status, 'open');
  // done refuses until it rests on evidence, and leaves the status alone
  let d = runInvestigateDone(root, { slug: 'charged-twice' });
  assert.notEqual(d.status, 'found');
  assert.match(d.problems.join('\n'), /Symptom: say what is seen/);
  // hand refuses before it's found
  await assert.rejects(runInvestigateHand(root, { slug: 'charged-twice', to: 'fix', config: CONFIG }), /isn't found yet/);
  writeFileSync(join(root, s.file), report({}, 'open'));
  d = runInvestigateDone(root, { slug: 'charged-twice' });
  assert.deepEqual(d.problems, []);
  assert.equal(d.status, 'found');
  assert.match(readFileSync(join(root, s.file), 'utf8'), /^---\nstatus: found\n/);
  // the hand-off says fix: asking for a spec is refused
  await assert.rejects(runInvestigateHand(root, { slug: 'charged-twice', to: 'spec', config: CONFIG }), /Hand-off section says To: fix/);
  const h = await runInvestigateHand(root, { slug: 'charged-twice', to: 'fix', name: 'charge-retry', config: CONFIG, now: NOW });
  assert.equal(h.ok, true, h.problems.join('\n'));
  assert.deepEqual(validate(h, investigationHandSchema), []);
  const work = loadWork(h.worktree, 'charge-retry');
  assert.equal(work.investigation, 'charged-twice');
  assert.equal(work.build.kind, 'fix');
  assert.deepEqual(validate(work, workSchema), []);
  assert.match(pullBody({ work, kind: 'fix' }), /Root cause:\*\* found in the investigation `\.sureship\/investigations\/charged-twice\.md`/);
  assert.match(readFileSync(join(root, s.file), 'utf8'), /^---\nstatus: handed\nhandedTo: fix:charge-retry\n---/);
  // once handed, it can't be handed again or marked found again
  await assert.rejects(runInvestigateHand(root, { slug: 'charged-twice', to: 'fix', config: CONFIG }), /already handed to fix:charge-retry/);
  assert.match(runInvestigateDone(root, { slug: 'charged-twice' }).problems.join('\n'), /already handed/);
});

test('hand to a spec makes a work item on the full path whose concept starts from the cause', async () => {
  const { root } = await buildReady({ spec: false });
  runInvestigateStart(root, { slug: 'slow-search', title: 'Search is slow' });
  const file = join(root, investigationFile('slow-search'));
  writeFileSync(file, report({ 'Hand-off': 'To: spec\nWhy: it needs an index and a choice of how to page results.' }, 'open'));
  assert.deepEqual(runInvestigateDone(root, { slug: 'slow-search' }).problems, []);
  const h = await runInvestigateHand(root, { slug: 'slow-search', config: CONFIG });
  assert.equal(h.ok, true);
  assert.equal(h.to, 'spec');
  const work = loadWork(root, 'slow-search');
  assert.equal(work.path, 'full');
  assert.equal(work.investigation, 'slow-search');
  const concept = readFileSync(join(root, h.concept), 'utf8');
  assert.match(concept, /## Problem\n\nFrom the investigation `\.sureship\/investigations\/slow-search\.md`: charge\(\) retries .* The evidence is E1, E3 there, and the code is at src\/orders\/state\.js:1\./);
  // the person still writes the problem: the concept isn't ready just from the cause
  assert.match(concept, /What is wrong or missing/);
});

test('the investigate commands from a terminal', async () => {
  const { root } = await buildReady({ spec: false });
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8' });
  let r = run('investigate', 'start', 'charged-twice', '--title', 'Buyers charged twice');
  assert.equal(r.status, 0, r.stderr);
  r = run('investigate', 'check', 'charged-twice', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ready, false);
  r = run('investigate', 'done', 'charged-twice');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /isn't proven yet/);
  writeFileSync(join(root, investigationFile('charged-twice')), report({}, 'open'));
  r = run('investigate', 'done', 'charged-twice', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).status, 'found');
  r = run('investigate', 'check', 'nope');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no investigation "nope"/);
  r = run('investigate', 'what', 'x');
  assert.match(r.stderr, /use `sureship investigate start\|check\|done\|hand <name>`/);
});
