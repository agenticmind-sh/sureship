// M8, concept and idea: the concept file, `concept ready` and its refusals, and the signed
// confirmation a person makes, which editing the concept undoes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  blankConcept,
  checkConceptReady,
  setConceptStatus,
  parseConcept,
  invariantsOf,
  questionsOf,
  confirmationSchema,
  conceptFrontSchema,
  CONCEPT_SECTION_NAMES,
} from '../src/concept.js';
import { runConceptReady, renderConceptReady, runConceptConfirm, conceptConfirmation, conceptFile } from '../src/commands/concept.js';
import { runWorkNew } from '../src/commands/work.js';
import { firstConcept } from '../src/interview.js';
import { loadWork, itemForWork, withSigners } from '../src/work.js';
import { stepHolds, assertCanStart } from '../src/state.js';
import { validate } from '../src/schema.js';
import { signVerdict, verifyVerdict } from '../src/signing.js';
import { renderRulesFile } from '../src/rules.js';
import { KEY, OTHER_KEY, config as testConfig, confirmedRules, REPO, SIGNERS, signConcept } from './helpers.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const NOW = new Date('2026-12-15T12:00:00.000Z');
const PEM = KEY.key.export({ format: 'pem', type: 'pkcs8' });
const ENV = { SURESHIP_SIGNING_KEY: PEM, GITHUB_REPOSITORY: REPO, HOME: tmpdir() };

const fakeAsk = (answers) => {
  const asked = [];
  return { asked, ask: async (prompt) => { asked.push(prompt); return answers.shift(); } };
};

/** A concept with every section filled in and nothing open. */
function readyConcept({ status = 'exploring', invariants, questions } = {}) {
  return `---
status: ${status}
---

# Cancel an order

## Problem

Buyers can't cancel an order themselves, so support does it by hand.

## What exists

src/orders/ has place and ship; nothing cancels.

## Options

1. A cancel button for the buyer.
2. A form to support.

## Decisions

1. A cancel button, until the order ships (Zach, simplest for buyers).

## Invariants

${invariants ?? `- I1: A shipped order is never cancelled.
  Gate: test/orders.test.js, "refuses to cancel a shipped order"
- I2: A cancelled order is refunded once. Gate: test/refunds.test.js`}

## Questions ledger

${questions ?? `- Who can cancel an order?
  Answer: the buyer, until it ships.
- Do we email the shop?
  Answer: none, the shop sees it on the dashboard.`}

## Traps

Refunding twice if the button is pressed twice.

## Breakdown

1. The cancel endpoint and its test.
2. The button.

## Parked

- Partial cancels.
`;
}

function project({ rules = confirmedRules(), remote = true, commit = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sureship-concept-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Zach Owner'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'z@example.com'], { cwd: root });
  if (remote) execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${REPO}.git`], { cwd: root });
  mkdirSync(join(root, '.sureship'), { recursive: true });
  if (rules != null) writeFileSync(join(root, '.sureship/rules.md'), rules);
  writeFileSync(join(root, 'README.md'), '# shop\n');
  if (commit) {
    execFileSync('git', ['add', '-A'], { cwd: root });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root });
  }
  return root;
}

function withConcept(root, text, { slug = 'cancel-order', path = 'full' } = {}) {
  runWorkNew(root, testConfig(), { slug, path, title: 'Cancel an order', log: () => {} });
  writeFileSync(join(root, conceptFile(slug)), text);
  return slug;
}

const read = (root, slug = 'cancel-order') => readFileSync(join(root, conceptFile(slug)), 'utf8');

// ---- the file ------------------------------------------------------------------

test('a filled concept is ready; the blank one and the first concept from init are not', () => {
  const r = checkConceptReady(readyConcept());
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.deepEqual(r.invariants.map((i) => [i.id, i.gate]), [['I1', 'test/orders.test.js, "refuses to cancel a shipped order"'], ['I2', 'test/refunds.test.js']]);
  assert.deepEqual(r.questions.map((q) => q.answer), ['the buyer, until it ships.', 'none, the shop sees it on the dashboard.']);
  const blank = checkConceptReady(blankConcept('New thing'));
  assert.deepEqual(blank.problems, [
    'Problem: the section is empty (what is wrong or missing, and for whom)',
    'Invariants: the section is empty: list what must always stay true, each with `Gate:`, or write "None." if nothing must',
    'Breakdown: the section is empty (the pieces of work, in order)',
  ]);
  // the concept `init --new` writes has the same sections, and only lacks what a person decides
  const first = checkConceptReady(firstConcept({ building: 'A booking page.', users: 'patients' }));
  assert.deepEqual(Object.keys(first.parsed.sections), CONCEPT_SECTION_NAMES);
  assert.deepEqual(first.problems.map((p) => p.split(':')[0]), ['Invariants', 'Breakdown']);
  assert.deepEqual(validate(first.parsed.front, conceptFrontSchema), []);
});

test('ready refuses an open question, in any of the ways it can be left open', () => {
  const open = (questions) => checkConceptReady(readyConcept({ questions })).problems;
  assert.deepEqual(open('- Who can cancel?'), ['Questions ledger: an open question: "Who can cancel?": answer it on a line starting `Answer:`, or move it to Parked']);
  assert.equal(open('- Who can cancel?\n  Answer:').length, 1);
  assert.equal(open('- Who can cancel?\n  Answer: TBD').length, 1);
  assert.ok(open('- Who can cancel?\n  Answer: (to fill in)').some((x) => /open question/.test(x)));
  assert.equal(open('- Who can cancel? Answer: ?').length, 1);
  assert.equal(open('1. Who can cancel?\n2. Who refunds?\n   Answer: the shop').length, 1);
  // answered on the same line, in bold, or after a blank line inside the item
  assert.deepEqual(open('- Who can cancel? Answer: the buyer'), []);
  assert.deepEqual(open('- Who can cancel?\n  **Answer:** the buyer'), []);
  assert.deepEqual(open('- Who can cancel?\n\n  Answer: the buyer'), []);
  // a question hidden in a comment, or shown as code, is not in the ledger
  assert.deepEqual(open('<!-- - Who can cancel? -->'), []);
  assert.deepEqual(open('```\n- Who can cancel?\n```'), []);
  assert.deepEqual(open(''), []);
});

test('ready refuses an invariant with no gate, no id or a repeated id', () => {
  const problems = (invariants) => checkConceptReady(readyConcept({ invariants })).problems;
  assert.deepEqual(problems('- I1: A shipped order is never cancelled.'), ['Invariants: I1 has no gate: add a `Gate:` line naming the test or check that proves it']);
  assert.equal(problems('- I1: Never cancelled.\n  Gate: none').length, 1);
  assert.equal(problems('- I1: Never cancelled. Gate: tbd').length, 1);
  assert.deepEqual(problems('- A shipped order is never cancelled.\n  Gate: test/orders.test.js'), [
    'Invariants: "A shipped order is never cancelled." has no id: start it with I1:, I2: and so on, so the spec can map it to a gate',
  ]);
  assert.deepEqual(problems('- I1: One.\n  Gate: a\n- I1: Two.\n  Gate: b'), ['Invariants: I1 is used twice; give each invariant its own id']);
  assert.deepEqual(problems('Nothing here is a list.'), ['Invariants: write each invariant as a list item (`- I1: ...` with a `Gate:` line), or "None." if nothing must stay true']);
  assert.deepEqual(problems(''), ['Invariants: the section is empty: list what must always stay true, each with `Gate:`, or write "None." if nothing must']);
  // "None." is a decision, and passes with a note
  const none = checkConceptReady(readyConcept({ invariants: 'None.' }));
  assert.equal(none.ok, true);
  assert.match(none.notes[0], /Invariants: none listed/);
  assert.deepEqual(invariantsOf('- **I3:** Bold id\n  Gate: x').map((i) => i.id), ['I3']);
  assert.deepEqual(questionsOf('Prose first.\n\n- Q?\n  Answer: yes').map((q) => q.answer), ['yes']);
});

test('ready refuses a broken file: front matter, sections, fences, comments and look-alike headings', () => {
  const base = readyConcept();
  const p = (text) => checkConceptReady(text).problems;
  assert.match(p(base.replace(/^---\nstatus: exploring\n---\n/, ''))[0], /must start with a front matter block/);
  assert.match(p(base.replace('---\n\n# Cancel', '\n# Cancel'))[0], /never closes with `---`/);
  assert.deepEqual(p(base.replace('status: exploring', 'status: done')), ['front matter: status "done" is not one of exploring, questions, ready, confirmed']);
  assert.deepEqual(p(base.replace('status: exploring', 'status: exploring\nowner: zach')), ['front matter: "owner" is not a known field (only status)']);
  assert.deepEqual(p(base.replace('status: exploring', '')), ['front matter: `status` is missing (one of exploring, questions, ready, confirmed)']);
  assert.deepEqual(p(base.replace('## Traps\n', '')), [
    'Traps: the section is missing (## Traps: what could go wrong and how it would show)',
    'Questions ledger: "Refunding twice if the button is pressed twice." is not a list item: write each question as `- <question>` with an `Answer:` line, so the check can tell whether it is answered',
  ]);
  assert.deepEqual(p(`${base}\n## Problem\n\nAgain.\n`), ['Problem: the section appears more than once; keep one']);
  assert.match(p(base.replace('## Traps', '```\n## Traps'))[0], /code block that opens on line \d+ is never closed/);
  assert.match(p(base.replace('## Parked\n', '## Parked\n\n<!-- later'))[0], /HTML comment that opens on line \d+ is never closed/);
  assert.deepEqual(p(base.replace('## Traps', '# Traps')), [
    'line 37 ("# Traps") looks like a concept heading but isn\'t one: write it as `## Traps` or reword it',
    'Traps: the section is missing (## Traps: what could go wrong and how it would show)',
    'Questions ledger: "# Traps" is not a list item: write each question as `- <question>` with an `Answer:` line, so the check can tell whether it is answered',
  ]);
  assert.match(p(base.replace('Buyers can\'t cancel', '(to fill in) Buyers can\'t cancel'))[0], /^Problem: still has a line to fill in/);
  assert.match(checkConceptReady(null, { file: 'x/concept.md' }).problems[0], /x\/concept\.md is missing/);
  // headings inside a fenced example don't count as sections
  const fenced = base.replace('## Parked\n', '## Parked\n\n```md\n## Problem\n```\n');
  assert.deepEqual(p(fenced), []);
});

test('setting the status keeps the rest of the file and its line endings', () => {
  const crlf = readyConcept().replace(/\n/g, '\r\n');
  const next = setConceptStatus(crlf, 'ready');
  assert.equal(next, crlf.replace('status: exploring', 'status: ready'));
  assert.equal(parseConcept(next).front.status, 'ready');
  assert.throws(() => setConceptStatus(crlf, 'done'), /"done" is not a concept status/);
  assert.throws(() => setConceptStatus('# no front matter', 'ready'), /no front matter block/);
});

// ---- the commands --------------------------------------------------------------

test('concept ready writes status: ready only when it passes', () => {
  const root = project();
  const slug = withConcept(root, readyConcept({ questions: '- Who can cancel?' }));
  const refused = runConceptReady(root, { slug, log: null });
  assert.equal(refused.ok, false);
  assert.match(refused.problems[0], /open question/);
  assert.match(read(root), /^---\nstatus: exploring\n/);
  writeFileSync(join(root, conceptFile(slug)), readyConcept());
  const r = runConceptReady(root, { slug, log: null });
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.match(read(root), /^---\nstatus: ready\n/);
  assert.equal(runConceptReady(root, { slug, log: null }).changed, false);
  assert.throws(() => runConceptReady(root, { slug: 'nope', log: null }), /no work item "nope"/);
});

test('only a person at a terminal confirms, and only a ready concept', async () => {
  const root = project();
  const slug = withConcept(root, readyConcept());
  const config = testConfig();
  await assert.rejects(runConceptConfirm(root, { slug, config, env: ENV, interactive: false, ask: async () => 'yes' }), /a person confirms the concept: run `sureship concept confirm cancel-order` yourself in a terminal/);
  const none = fakeAsk([]);
  await assert.rejects(runConceptConfirm(root, { slug, config, env: ENV, interactive: true, ask: none.ask, log: () => {} }), /says `status: exploring`: run `sureship concept ready cancel-order` first/);
  writeFileSync(join(root, conceptFile(slug)), readyConcept({ status: 'ready', invariants: '- I1: never cancelled' }));
  await assert.rejects(runConceptConfirm(root, { slug, config, env: ENV, interactive: true, ask: none.ask, log: () => {} }), /not ready to confirm:\n {2}- Invariants: I1 has no gate/);
  assert.equal(none.asked.length, 0, 'nobody is asked about a concept that is not ready');
  writeFileSync(join(root, conceptFile(slug)), readyConcept({ status: 'ready' }));
  await assert.rejects(runConceptConfirm(root, { slug, config, env: ENV, interactive: true, ask: fakeAsk(['Ana', 'no']).ask, log: () => {} }), /nothing was confirmed/);
  await assert.rejects(runConceptConfirm(root, { slug, config, env: ENV, interactive: true, ask: fakeAsk(['Ana\nEvil', 'yes']).ask, log: () => {} }), /one line/);
  assert.equal(existsSync(join(root, '.sureship/work/cancel-order/confirmation.json')), false);
  assert.match(read(root), /^---\nstatus: ready\n/);
});

test('confirm refuses before asking: no reviewer key, a key the settings do not list, no commit, no repository, unconfirmed rules', async () => {
  const cases = [
    [{ env: { GITHUB_REPOSITORY: REPO, HOME: mkdtempSync(join(tmpdir(), 'home-')) } }, /signed with the reviewer key, and there is none here/],
    [{ env: { ...ENV, SURESHIP_SIGNING_KEY: OTHER_KEY.key.export({ format: 'pem', type: 'pkcs8' }) } }, new RegExp(`reviewer key here \\(${OTHER_KEY.keyId}\\) is not in reviewers.keys`)],
    [{ project: { commit: false } }, /this repository has no commit yet/],
    [{ project: { remote: false }, env: { SURESHIP_SIGNING_KEY: PEM, HOME: tmpdir() } }, /cannot tell which it is: add an origin remote/],
    [{ project: { rules: renderRulesFile({ Stack: 'x' }, '## Rules\n') } }, /cannot start idea: the house rules in \.sureship\/rules\.md are not ready/],
  ];
  for (const [c, expected] of cases) {
    const root = project(c.project);
    const slug = withConcept(root, readyConcept({ status: 'ready' }));
    const none = fakeAsk([]);
    await assert.rejects(runConceptConfirm(root, { slug, config: testConfig(), env: c.env ?? ENV, interactive: true, ask: none.ask, log: () => {} }), expected);
    assert.equal(none.asked.length, 0);
    assert.match(read(root), /^---\nstatus: ready\n/);
  }
});

test('confirm signs who, the commit and the digest, passes idea, and an edit makes it unconfirmed again', async () => {
  const root = project();
  const slug = withConcept(root, readyConcept());
  runConceptReady(root, { slug, log: null });
  const config = testConfig();
  const { ask, asked } = fakeAsk(['', 'yes']);
  const logs = [];
  const r = await runConceptConfirm(root, { slug, config, env: ENV, interactive: true, ask, now: NOW, log: (l) => logs.push(l) });
  assert.match(asked[0], /Type your name to confirm this concept \(Enter for Zach Owner\)/);
  assert.match(read(root), /^---\nstatus: confirmed\n/);
  const rec = JSON.parse(readFileSync(join(root, r.recFile), 'utf8'));
  assert.deepEqual(validate(rec, confirmationSchema), []);
  assert.equal(rec.by, 'Zach Owner');
  assert.equal(rec.commit, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim());
  assert.equal(rec.at, NOW.toISOString());
  assert.equal(rec.signature.keyId, KEY.keyId);
  assert.match(logs.join('\n'), /confirmed by Zach Owner on [0-9a-f]{7}\. Commit/);
  // the signature counts for this repository and these keys, and only as a concept confirmation
  const keys = config.reviewers.keys;
  assert.equal(conceptConfirmation(root, slug, { keys, repo: REPO }).confirmed, true);
  assert.match(conceptConfirmation(root, slug, { keys, repo: 'o/other' }).reason, /does not count: its signature does not match/);
  assert.equal(verifyVerdict(rec, REPO, keys).ok, false, 'a confirmation signature is not a verdict signature');
  // the idea stage passed and holds
  const work = loadWork(root, slug);
  assert.equal(work.passed.idea.by, 'Zach Owner');
  const ctx = withSigners({ root }, SIGNERS);
  assert.equal(stepHolds(itemForWork(root, work, ctx), 'idea', ctx).ok, true);
  assert.equal(runConceptReady(root, { slug, config, env: ENV, log: null }).notes.at(-1), 'confirmed by Zach Owner and unchanged since');
  // without the keys to check it, ready reports it and leaves it as it is
  const unchecked = runConceptReady(root, { slug, env: {}, log: null });
  assert.equal(unchecked.changed, false);
  assert.equal(unchecked.verified, false);
  assert.match(unchecked.notes.at(-1), /says it was confirmed by Zach Owner, but that doesn't check out here: the signature on confirmation\.json can't be checked/);
  assert.match(renderConceptReady(unchecked), /is ready, and its confirmation is unverified/);
  assert.doesNotMatch(renderConceptReady(unchecked), /is confirmed\./);
  // a wrong repository here doesn't wipe the confirmation either
  const elsewhere = runConceptReady(root, { slug, config, env: { ...ENV, GITHUB_REPOSITORY: 'o/other' }, log: null });
  assert.equal(elsewhere.changed, false);
  assert.equal(elsewhere.verified, false);
  assert.equal(parseConcept(read(root)).front.status, 'confirmed');
  await assert.rejects(runConceptConfirm(root, { slug, config, env: ENV, interactive: true, ask: fakeAsk([]).ask, log: () => {} }), /hasn't changed since: nothing to confirm/);

  // editing the confirmed concept undoes the confirmation and the idea stage
  writeFileSync(join(root, conceptFile(slug)), read(root).replace('Partial cancels.', 'Partial cancels, and gift orders.'));
  const after = conceptConfirmation(root, slug, { keys, repo: REPO });
  assert.equal(after.confirmed, false);
  assert.match(after.reason, /changed after Zach Owner confirmed it/);
  const held = stepHolds(itemForWork(root, loadWork(root, slug), ctx), 'idea', ctx);
  assert.equal(held.ok, false);
  assert.match(held.reason, /concept\.md changed after its check passed/);
  await assert.rejects(runConceptConfirm(root, { slug, config, env: ENV, interactive: true, ask: fakeAsk([]).ask, log: () => {} }), /changed after Zach Owner confirmed it.*: run `sureship concept ready cancel-order` first/);
  // ready again, then a new confirmation
  const again = runConceptReady(root, { slug, log: null });
  assert.equal(again.changed, true);
  assert.match(read(root), /^---\nstatus: ready\n/);
  await runConceptConfirm(root, { slug, config, env: ENV, interactive: true, ask: fakeAsk(['Ana', 'y']).ask, now: NOW, log: () => {} });
  assert.equal(conceptConfirmation(root, slug, { keys, repo: REPO }).record.by, 'Ana');
  assert.equal(stepHolds(itemForWork(root, loadWork(root, slug), ctx), 'idea', ctx).ok, true);
});

test('a confirmation that was edited, forged or moved does not count', async () => {
  const root = project();
  const slug = withConcept(root, readyConcept({ status: 'ready' }));
  const config = testConfig();
  const keys = config.reviewers.keys;
  await runConceptConfirm(root, { slug, config, env: ENV, interactive: true, ask: fakeAsk(['Ana', 'yes']).ask, now: NOW, log: () => {} });
  const recPath = join(root, '.sureship/work/cancel-order/confirmation.json');
  const good = JSON.parse(readFileSync(recPath, 'utf8'));
  const write = (rec) => writeFileSync(recPath, JSON.stringify(rec));
  write({ ...good, by: 'Mallory' });
  assert.match(conceptConfirmation(root, slug, { keys, repo: REPO }).reason, /the confirmation was edited after signing/);
  write(signVerdict({ ...good, by: 'Mallory' }, REPO, OTHER_KEY, 'sureship/concept-confirmation@1'));
  assert.match(conceptConfirmation(root, slug, { keys, repo: REPO }).reason, /not in reviewers\.keys/);
  write({ ...good, extra: 1 });
  assert.match(conceptConfirmation(root, slug, { keys, repo: REPO }).reason, /not a valid confirmation: .*extra: is not a known field/);
  write({ ...good, file: '.sureship/work/other/concept.md' });
  assert.match(conceptConfirmation(root, slug, { keys, repo: REPO }).reason, /confirms \.sureship\/work\/other\/concept\.md, not/);
  writeFileSync(recPath, '{');
  assert.match(conceptConfirmation(root, slug).reason, /is not valid JSON/);
  write(good);
  assert.equal(conceptConfirmation(root, slug, { keys, repo: REPO }).confirmed, true);
  // a person who sets `status: confirmed` by hand confirms nothing: the digest no longer matches
  const hand = withConcept(root, readyConcept({ status: 'confirmed' }), { slug: 'by-hand' });
  assert.match(conceptConfirmation(root, hand).reason, /no person has confirmed it yet/);
  assert.equal(runConceptReady(root, { slug: hand, log: null }).status, 'ready');
});

test('confirm and ready never write through a link', async () => {
  const root = project();
  const slug = withConcept(root, readyConcept({ status: 'ready' }));
  const outside = join(mkdtempSync(join(tmpdir(), 'outside-')), 'concept.md');
  writeFileSync(outside, readyConcept());
  const file = join(root, conceptFile(slug));
  execFileSync('rm', [file]);
  symlinkSync(outside, file);
  assert.match(runConceptReady(root, { slug, log: null }).problems[0], /not a plain file/);
  await assert.rejects(runConceptConfirm(root, { slug, config: testConfig(), env: ENV, interactive: true, ask: fakeAsk([]).ask, log: () => {} }), /not a plain file/);
  assert.match(readFileSync(outside, 'utf8'), /^---\nstatus: exploring\n/);
});

test('a work item on a path without the idea stage keeps the confirmation as a record only', async () => {
  const root = project();
  const slug = withConcept(root, readyConcept({ status: 'ready' }), { path: 'review-only' });
  const r = await runConceptConfirm(root, { slug, config: testConfig(), env: ENV, interactive: true, ask: fakeAsk(['Ana', 'yes']).ask, now: NOW, log: () => {} });
  assert.equal(r.ideaPassed, false);
  assert.equal(loadWork(root, slug).passed, undefined);
  assert.equal(conceptConfirmation(root, slug, SIGNERS).confirmed, true);
});

test('concept ready and confirm through the CLI', () => {
  const root = project();
  const slug = withConcept(root, readyConcept({ questions: '- Open?' }));
  const env = { ...process.env, GITHUB_REPOSITORY: REPO, CLAUDECODE: '', CI: '' };
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8', env });
  const bad = run('concept', 'ready', slug);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /is not ready:\n {2}- Questions ledger: an open question: "Open\?"/);
  const json = JSON.parse(run('concept', 'ready', slug, '--json').stdout);
  assert.equal(json.ok, false);
  writeFileSync(join(root, conceptFile(slug)), readyConcept());
  const good = run('concept', 'ready', slug);
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /is ready to confirm/);
  // a confirmation that doesn't check out is never reported as confirmed in the JSON
  writeFileSync(join(root, conceptFile(slug)), setConceptStatus(readyConcept(), 'confirmed'));
  const fileNow = conceptFile(slug);
  const digest = 'sha256:' + createHash('sha256').update(readFileSync(join(root, fileNow))).digest('hex');
  writeFileSync(join(root, '.sureship/work', slug, 'confirmation.json'), JSON.stringify({ schema: 'sureship/concept-confirmation@1', slug, file: fileNow, digest, commit: 'c'.repeat(40), by: 'Zach', at: NOW.toISOString(), signature: { alg: 'ed25519', keyId: KEY.keyId, value: 'AAAA' } }));
  const forged = JSON.parse(run('concept', 'ready', slug, '--json').stdout);
  assert.equal(forged.confirmed, false);
  assert.equal(forged.status, 'unverified');
  assert.equal(forged.verified, false);
  assert.match(run('concept', 'ready', slug).stdout, /its confirmation is unverified/);
  writeFileSync(join(root, conceptFile(slug)), readyConcept({ status: 'ready' }));
  // no terminal here, so nobody can confirm
  const confirm = run('concept', 'confirm', slug);
  assert.equal(confirm.status, 1);
  assert.match(confirm.stderr, /a person confirms the concept/);
  assert.match(run('concept', 'nope').stderr, /use `sureship concept ready <name>`/);
  assert.match(run('help').stdout, /sureship concept ready <name>/);
  // a full-path work item starts with a concept, and its idea stage can't start before it passes
  const work = loadWork(root, slug);
  const ctx = { root };
  assert.doesNotThrow(() => assertCanStart(itemForWork(root, work, ctx), 'idea', ctx));
  assert.match(stepHolds(itemForWork(root, work, ctx), 'idea', ctx).reason, /idea is not done/);
});

// ---- found in review ----------------------------------------------------------

test('a forged confirmation and a hand-written receipt never pass the idea stage', async () => {
  const root = project();
  const slug = withConcept(root, readyConcept({ status: 'confirmed' }));
  const file = conceptFile(slug);
  const digest = 'sha256:' + (await import('node:crypto')).createHash('sha256').update(readFileSync(join(root, file))).digest('hex');
  // a receipt in work.json, written by hand
  const workPath = join(root, '.sureship/work/cancel-order/work.json');
  const work = JSON.parse(readFileSync(workPath, 'utf8'));
  work.passed = { idea: { file, digest, at: NOW.toISOString(), by: 'Zach' } };
  writeFileSync(workPath, JSON.stringify(work));
  const ctx = withSigners({ root }, SIGNERS);
  const holds = () => stepHolds(itemForWork(root, loadWork(root, slug), ctx), 'idea', ctx);
  assert.match(holds().reason, /idea is not done: no person has confirmed it yet/);
  // plus a record that passes the schema but carries a made-up signature
  const forged = { schema: 'sureship/concept-confirmation@1', slug, file, digest, commit: 'c'.repeat(40), by: 'Zach', at: NOW.toISOString(), signature: { alg: 'ed25519', keyId: '0123456789abcdef', value: 'AAAA' } };
  writeFileSync(join(root, '.sureship/work/cancel-order/confirmation.json'), JSON.stringify(forged));
  assert.match(holds().reason, /the confirmation does not count: it is signed with key 0123456789abcdef, which is not in reviewers\.keys/);
  forged.signature.keyId = KEY.keyId;
  writeFileSync(join(root, '.sureship/work/cancel-order/confirmation.json'), JSON.stringify(forged));
  assert.match(holds().reason, /its signature does not match/);
  // without the keys, nothing can say it holds
  assert.match(stepHolds(itemForWork(root, loadWork(root, slug), { root }), 'idea', { root }).reason, /needs the reviewer keys/);
  // and ready doesn't call it confirmed: it says the confirmation doesn't check out
  const r = runConceptReady(root, { slug, config: testConfig(), env: ENV, log: null });
  assert.equal(r.verified, false);
  assert.match(r.notes.at(-1), /doesn't check out here: the confirmation does not count/);
  assert.match(renderConceptReady(r), /unverified/);
  // a person can confirm it again over the forged record, which then holds
  const { ask } = fakeAsk(['Zach Owner', 'yes']);
  const logs = [];
  await runConceptConfirm(root, { slug, config: testConfig(), env: ENV, interactive: true, ask, now: NOW, log: (m) => logs.push(m) });
  assert.ok(logs.some((m) => /replaces a confirmation that doesn't check out here/.test(m)));
  assert.equal(holds().ok, true);
});

test('ready refuses a question or invariant written so the check would miss it', () => {
  const q = (questions) => checkConceptReady(readyConcept({ questions })).problems;
  assert.match(q('Should buyers be able to cancel after shipping?')[0], /Questions ledger: "Should buyers be able to cancel after shipping\?" is not a list item/);
  assert.deepEqual(q('None.'), []);
  // a comment marker in code is text, and a comment hides only what it covers
  assert.match(q('Questions about the `<!--` marker:\n\n- Should we strip comments?').join('\n'), /open question: "Should we strip comments\?"/);
  assert.match(q('```html\n<!--\n```\n\n- Do we need X?\n\n<!-- end -->').join('\n'), /open question: "Do we need X\?"/);
  assert.match(q('- Q1? Answer: keep `<!--` as is\n- Q2: do we refund shipping?').join('\n'), /open question: "Q2: do we refund shipping\?"/);
  assert.match(q('- Q1? Answer: yes <!-- hidden\n- Q2? -->\n- Q3?').join('\n'), /open question: "Q3\?"/);
  // "answer:" inside the question is not an answer, and an id is not a gate
  assert.match(q('- Should the API answer: 404 or 410?')[0], /open question/);
  const inv = (invariants) => checkConceptReady(readyConcept({ invariants })).problems;
  assert.match(inv('- I1: Gate: the merge gate must stay closed')[0], /I1 has no gate/);
  // placeholders with more words after them
  assert.match(q('- Who pays?\n  Answer: TBD later')[0], /open question/);
  assert.match(q('- Who pays?\n  Answer: not decided yet')[0], /open question/);
  assert.match(inv('- I1: Never twice.\n  Gate: none yet')[0], /I1 has no gate/);
  assert.match(inv('None yet, still thinking.')[0], /write each invariant as a list item/);
  assert.match(inv('- I1: Never twice.\n  Gate: test/a.test.js\n\nSome prose after the list.')[0], /write each invariant as a list item/);
});

test('a section the check does not know is refused, and confirm shows the whole file', async () => {
  const extra = `${readyConcept({ status: 'ready' })}\n## Open questions\n\n- Who pays the refund fee?\n`;
  assert.match(checkConceptReady(extra).problems[0], /line \d+: "## Open questions" is not one of the nine concept sections/);
  // ### headings inside a section are fine
  assert.deepEqual(checkConceptReady(readyConcept().replace('## Parked\n', '## Parked\n\n### Someday\n')).problems, []);
  const root = project();
  const slug = withConcept(root, readyConcept({ status: 'ready' }).replace('- Partial cancels.', '- Partial cancels.\n\n<!-- a note for the reader -->'));
  const logs = [];
  await runConceptConfirm(root, { slug, config: testConfig(), env: ENV, interactive: true, ask: fakeAsk(['Ana', 'yes']).ask, now: NOW, log: (l) => logs.push(l) });
  assert.ok(logs.some((l) => l.includes('<!-- a note for the reader -->') && l.includes('# Cancel an order')), 'the person sees the whole file they sign');
});

test('one item never passes idea with another item\'s concept, receipt or confirmation', async () => {
  const root = project();
  const a = withConcept(root, readyConcept({ status: 'ready' }), { slug: 'item-a' });
  const b = withConcept(root, readyConcept({ status: 'confirmed' }), { slug: 'item-b' });
  await signConcept(root, b, { by: 'Zach' });
  const ctx = withSigners({ root }, SIGNERS);
  // b holds on its own
  const bWork = loadWork(root, b);
  const bFile = conceptFile(b);
  const digest = 'sha256:' + (await import('node:crypto')).createHash('sha256').update(readFileSync(join(root, bFile))).digest('hex');
  bWork.passed = { idea: { file: bFile, digest, at: NOW.toISOString(), by: 'Zach' } };
  writeFileSync(join(root, '.sureship/work/item-b/work.json'), JSON.stringify(bWork));
  assert.equal(stepHolds(itemForWork(root, loadWork(root, b), ctx), 'idea', ctx).ok, true);
  // a's receipt pointing at b's concept doesn't hold for a
  const aWork = loadWork(root, a);
  aWork.passed = { idea: { file: bFile, digest, at: NOW.toISOString(), by: 'Zach' } };
  writeFileSync(join(root, '.sureship/work/item-a/work.json'), JSON.stringify(aWork));
  assert.match(stepHolds(itemForWork(root, loadWork(root, a), ctx), 'idea', ctx).reason, /idea is not done: \.sureship\/work\/item-b\/concept\.md is not the concept of work item item-a/);
  // nor does b's record copied beside a's identical concept
  writeFileSync(join(root, conceptFile(a)), readFileSync(join(root, bFile)));
  writeFileSync(join(root, '.sureship/work/item-a/confirmation.json'), readFileSync(join(root, '.sureship/work/item-b/confirmation.json')));
  aWork.passed = { idea: { file: conceptFile(a), digest, at: NOW.toISOString(), by: 'Zach' } };
  writeFileSync(join(root, '.sureship/work/item-a/work.json'), JSON.stringify(aWork));
  assert.match(stepHolds(itemForWork(root, loadWork(root, a), ctx), 'idea', ctx).reason, /idea is not done: its confirmation\.json confirms \.sureship\/work\/item-b\/concept\.md, not \.sureship\/work\/item-a\/concept\.md/);
  assert.equal(conceptConfirmation(root, a, SIGNERS).confirmed, false);
});

test('ready refuses markdown that hides text from the check', () => {
  const problems = (t) => checkConceptReady(t).problems;
  // a code span that runs over two lines makes `<!--` text to a reader
  const span = readyConcept({ status: 'ready' }).replace('Refunding twice if the button is pressed twice.', 'Refunding twice with `retry\n<!-- x` and the rest -->');
  assert.match(problems(span).join('\n'), /an HTML comment starts where a `code span` may still be open/);
  // a code span closed on its own line is fine
  assert.deepEqual(problems(readyConcept({ status: 'ready' }).replace('Refunding twice', 'Refunding `twice` <!-- note -->')), []);
  // a heading written over --- that isn't a section name
  const setext = readyConcept({ status: 'ready' }).replace('## Parked\n', 'Open problems\n---\n\n- Who pays?\n\n## Parked\n');
  assert.match(problems(setext).join('\n'), /line \d+ \("Open problems"\) reads as a heading because of the --- or === line under it/);
  // a ### subheading in the ledger is fine, and a nested Answer counts
  const sub = readyConcept({ status: 'ready', questions: '### Buyers\n\n- Who can cancel an order?\n  - Answer: the buyer, until it ships.' });
  assert.deepEqual(problems(sub), []);
  assert.equal(questionsOf('- Who can cancel?\n  - Answer: the buyer.').length, 1);
  // any other item nested in a question or an invariant is refused, and never lends its lines
  const qs = (questions) => problems(readyConcept({ status: 'ready', questions })).join('\n');
  assert.match(qs('- Who can cancel an order?\n  Answer: the buyer.\n  - And after it ships?'), /"And after it ships\?" is a list item nested under "Who can cancel an order\?"/);
  assert.match(qs('- Who cancels?\n  Answer: buyer.\n  - Refund window: 14 or 30 days?'), /"Refund window: 14 or 30 days\?" is a list item nested/);
  assert.match(qs('- Who cancels?\n  Answer: buyer.\n  - And after it ships? (ask finance)'), /is a list item nested/);
  assert.match(qs('- Who cancels?\n  - Sub point\n    Answer: buyer.'), /an open question: "Who cancels\?"/);
  const inv = (invariants) => problems(readyConcept({ status: 'ready', invariants })).join('\n');
  assert.match(inv('- I1: x\n  Gate: t\n  - I2: y'), /Invariants: "I2: y" is a list item nested under "I1: x"/);
  assert.match(inv('- I1: x\n  - I2: y\n    Gate: t'), /Invariants: I1 has no gate/);
  assert.deepEqual(inv('- I1: x\n  - Gate: t'), '');
  // a subheading that asks a question is an open question
  assert.match(qs('### Who pays for return shipping?\n\n- Who can cancel an order?\n  Answer: the buyer.'), /"### Who pays for return shipping\?" is not a list item/);
  // a heading over === whose text runs over an indented line, or a tab
  const two = readyConcept({ status: 'ready' }).replace('Refunding twice if the button is pressed twice.', 'Refunding twice.\n\nQuestions\n    ledger\n===\n\n- Who pays?');
  assert.match(problems(two).join('\n'), /\("Questions ledger"\) reads as a heading/);
  const tab = readyConcept({ status: 'ready' }).replace('Refunding twice if the button is pressed twice.', 'Refunding twice.\n\nOpen\n\tthings\n---');
  assert.match(problems(tab).join('\n'), /\("Open things"\) reads as a heading/);
  // a list or quote followed by a rule is ordinary markdown
  assert.deepEqual(problems(readyConcept({ status: 'ready' }).replace('- Partial cancels.\n', '- Partial cancels.\n  and more\n---\n\n> a quote\n---\n')), []);
  // a code span closed on a later line doesn't make a later comment ambiguous
  assert.deepEqual(problems(readyConcept({ status: 'ready' }).replace('Refunding twice if the button is pressed twice.', 'Use `retry\nnow` here.\nSee <!-- n --> it.')), []);
  // a comment over several lines counts only when it starts its line at column 0
  const multi = /runs over several lines without starting its line at column 0/;
  const traps = (t) => problems(readyConcept({ status: 'ready' }).replace('Refunding twice if the button is pressed twice.', t)).join('\n');
  assert.match(qs('- Who can cancel an order?\n  Answer: the buyer. <!-- n\n\n- Who pays?\n\n-->'), multi);
  assert.match(traps('Refunding twice.\n\n    <!-- in code\n\n- Who pays?\n\n-->'), multi);
  assert.match(qs('- Who?\n  Answer: me.\n  <!-- note\n- Why?\n  -->'), multi);
  assert.match(qs('- Who?\n  Answer: me <!--\n- Why?\n  -->'), multi);
  assert.match(traps('Text <!--\n## Questions ledger\n- Why?\n-->'), multi);
  assert.deepEqual(traps('Refunding twice.\n\n<!-- a note\nover two lines -->'), '');
  assert.deepEqual(traps('Refunding twice.\n<!-- a -->\n<!-- b\nc -->'), '');
  // an empty marker starts an item whose text is on the next line
  assert.match(qs('- Who?\n  Answer: me.\n-\n  Why?'), /an open question: "Why\?"/);
  assert.match(inv('- I1: A.\n  Gate: x\n-\n  I2: B.'), /Invariants: I2 has no gate/);
  assert.match(qs('- Who?\n  Answer: me.\n  -\n    Why?'), /"Why\?" is a list item nested/);
  assert.match(qs('1. Who?\n   Answer: me.\n2.\n   Why?'), /an open question: "Why\?"/);
  // the blank template filled in by typing under each heading, with its comments left in place
  let filled = blankConcept('Cancel an order').replace('status: exploring', 'status: ready');
  for (const [h, t] of [['Problem', 'Support cancels by hand.'], ['What exists', 'src/orders/.'], ['Options', '1. A button.'], ['Decisions', '1. A button.'], ['Invariants', '- I1: A. Gate: test/a.test.js'], ['Questions ledger', '- Who cancels? Answer: the buyer.'], ['Traps', 'Refunding twice.'], ['Breakdown', '1. The endpoint.'], ['Parked', 'Nothing.']]) {
    filled = filled.replace(`## ${h}\n`, `## ${h}\n${t}\n`);
  }
  assert.deepEqual(problems(filled), []);
  // a long item is read in linear time
  const t0 = Date.now();
  questionsOf(`- Who?\n  Answer: me.\n${'  more text\n'.repeat(20000)}`);
  assert.ok(Date.now() - t0 < 2000);
  // a comment block at column 0 ends the item above it, so nothing after it lends an answer
  assert.match(qs('- Why?\n<!-- note\nmore -->\n  Answer: me.'), /an open question: "Why\?"/);
  assert.match(qs('- Why?\n<!-- note -->\n  Answer: me.'), /an open question: "Why\?"/);
  assert.match(inv('- I1: A.\n<!-- note -->\n  Gate: x'), /Invariants: I1 has no gate/);
  // text after a column-0 comment's --> is refused
  assert.match(qs('<!-- note --> - Should we refund twice?'), /has text after its -->/);
  assert.match(qs('- Who?\n  Answer: me.\n<!-- a\nb --> Why not refund?'), /has text after its -->/);
  assert.match(inv('- I1: A.\n  Gate: t\n<!-- n --> - I2: B.'), /has text after its -->/);
  // a quote indented less than the item's text is outside the item
  assert.match(qs('1. Who?\n   Answer: me.\n  > Why not refund?'), /"> Why not refund\?" is not a list item/);
  assert.match(qs('-   Who?\n    Answer: me.\n  > Why not refund?'), /"> Why not refund\?" is not a list item/);
  // a comment in the front matter is fine
  assert.deepEqual(problems(readyConcept({ status: 'ready' }).replace('status: ready\n', 'status: ready\n<!-- note -->\n')), []);
  // a quote inside an item is fine, a quoted list item is not
  assert.deepEqual(qs('- Who?\n  > note\n\n  Answer: x'), '');
  assert.match(qs('- Who?\n  Answer: me.\n    > - Why?'), /"Why\?" is a list item nested/);
  // a quote is never part of the item above it
  assert.match(qs('- Who?\n  Answer: me.\n> - Why?'), /"> - Why\?" is not a list item/);
  // a one-line comment in a list item is fine wherever it is indented
  assert.deepEqual(qs('1. Who can cancel an order?\n    <!-- note -->\n   Answer: the buyer.'), '');
  assert.deepEqual(traps('1. Use X.\n\n    <!-- why -->'), '');
  // nested markers at any depth, or after a tab, are nested items
  for (const q of ['- Who?\n  Answer: me.\n    - Why?', '- Who?\n  Answer: me.\n\t- Why?', '- Who?\n\t- Why?\n\tAnswer: me.', '10. Who?\n    - Why?\n    Answer: me.', '- Who?\n  Answer: me.\n  - Answer: x\n    - c?']) {
    assert.match(qs(q), /is a list item nested under/, q);
  }
  assert.match(inv('- I1: A.\n\t- I2: B.\n\t  Gate: x'), /"I2: B\." is a list item nested/);
  // a nested Answer or Gate may wrap
  assert.deepEqual(qs('- Who cancels?\n  - Answer: the buyer,\n    until it ships.'), '');
  assert.deepEqual(inv('- I1: A.\n  - Gate: a,\n    "b"'), '');
});

test('confirm refuses a linked confirmation.json before it asks or writes anything', async () => {
  const root = project();
  const slug = withConcept(root, readyConcept({ status: 'ready' }));
  const before = read(root);
  const elsewhere = join(root, 'elsewhere.json');
  writeFileSync(elsewhere, '{}');
  symlinkSync(elsewhere, join(root, '.sureship/work/cancel-order/confirmation.json'));
  const { ask, asked } = fakeAsk(['Zach Owner', 'yes']);
  await assert.rejects(runConceptConfirm(root, { slug, config: testConfig(), env: ENV, interactive: true, ask, now: NOW, log: () => {} }), /confirmation\.json is not a plain file/);
  assert.equal(asked.length, 0);
  assert.equal(read(root), before);
  assert.equal(readFileSync(elsewhere, 'utf8'), '{}');
});
