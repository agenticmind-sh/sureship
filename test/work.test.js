// Work items, their folders, `sureship status` and how review uses them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createWork, linkWork, loadWork, listWork, listItems, workForPr, itemForWork, itemForPr, describeItem, assertSlug, workFile, recordPass, withSigners } from '../src/work.js';
import { insideProject } from '../src/tree.js';
import { newItem, saveItem, loadItem, markDone, markFailed, moveToCommit, assertCanStart } from '../src/state.js';
import { statusRows, renderStatus } from '../src/commands/status.js';
import { runWorkNew } from '../src/commands/work.js';
import { prepareReview, submitReview } from '../src/commands/review.js';
import { config as testConfig, FakeGitHub, pr, SHA, SHA2, KEY, OTHER_KEY, KEYS_SETTING, comment, signed as signedVerdict, verdict, confirmedRules, signConcept, SIGNERS } from './helpers.js';
import { renderComment } from '../src/verdict.js';

const signed = (root) => withSigners({ root }, SIGNERS);

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const NOW = new Date('2026-12-15T12:00:00Z');

function project() {
  const root = mkdtempSync(join(tmpdir(), 'sureship-work-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test Owner'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: root });
  mkdirSync(join(root, '.sureship'));
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify({ version: 1, reviewers: { keys: KEYS_SETTING } }));
  writeFileSync(join(root, '.sureship/rules.md'), confirmedRules());
  return root;
}

test('a work item gets a committed folder with its record', () => {
  const root = project();
  const { work, file } = createWork(root, { slug: 'date-format', title: 'Show dates in local time', path: 'review-only', owner: 'Ana', now: NOW });
  assert.equal(file, join(root, '.sureship/work/date-format/work.json'));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), work);
  assert.deepEqual(loadWork(root, 'date-format'), {
    schema: 'sureship/work@1', slug: 'date-format', title: 'Show dates in local time', path: 'review-only', owner: 'Ana', pr: null, createdAt: '2026-12-15T12:00:00.000Z',
  });
  assert.equal(workFile('date-format', 'concept.md'), '.sureship/work/date-format/concept.md');
  assert.throws(() => createWork(root, { slug: 'date-format', path: 'review-only' }), /already exists/);
});

test('work item names are plain, and pr-<n> is kept for pull requests without a folder', () => {
  assert.equal(assertSlug('fix-login-2'), 'fix-login-2');
  for (const bad of ['', 'Date', 'has space', '-lead', '../up', 'a/b', 'x'.repeat(70)]) {
    assert.throws(() => assertSlug(bad), /is not a work item name/, bad);
  }
  assert.throws(() => assertSlug('pr-12'), /kept for pull requests/);
});

test('a work folder with a broken or mismatched record is refused, not guessed at', () => {
  const root = project();
  mkdirSync(join(root, '.sureship/work/a'), { recursive: true });
  writeFileSync(join(root, '.sureship/work/a/work.json'), JSON.stringify({ schema: 'sureship/work@1', slug: 'b', title: 'x', path: 'review-only', createdAt: 'x' }));
  assert.throws(() => loadWork(root, 'a'), /its folder is "a"/);
  writeFileSync(join(root, '.sureship/work/a/work.json'), JSON.stringify({ schema: 'sureship/work@1', slug: 'a', title: 'x', path: 'review-only', createdAt: 'x', extra: 1 }));
  assert.throws(() => loadWork(root, 'a'), /extra: is not a known field/);
});

test('a work item links to one pull request, and a pull request to one work item', () => {
  const root = project();
  createWork(root, { slug: 'one', path: 'review-only' });
  createWork(root, { slug: 'two', path: 'review-only' });
  assert.equal(linkWork(root, 'one', 7).changed, true);
  assert.equal(linkWork(root, 'one', 7).changed, false);
  assert.throws(() => linkWork(root, 'one', 8), /already belongs to pull request #7/);
  assert.throws(() => linkWork(root, 'two', 7), /already belongs to work item "one"/);
  assert.throws(() => createWork(root, { slug: 'three', path: 'review-only', pr: 7 }), /already belongs to work item "one"/);
  assert.throws(() => linkWork(root, 'nope', 9), /no work item "nope"/);
  assert.equal(workForPr(root, 7).slug, 'one');
  assert.equal(workForPr(root, 9), null);
});

test('work new uses the project path and the git user, and refuses paths not in this version', () => {
  const root = project();
  const cfg = testConfig();
  const { work } = runWorkNew(root, cfg, { slug: 'dates', log: () => {} });
  assert.equal(work.path, 'review-only');
  assert.equal(work.owner, 'Test Owner');
  assert.equal(work.title, 'dates');
  assert.throws(() => runWorkNew(root, cfg, { slug: 'big', path: 'review-qa', log: () => {} }), /planned but not in this version yet/);
  assert.equal(existsSync(join(root, '.sureship/work/big')), false);
  // the full path starts with the idea stage, and gets an empty concept to fill in
  const full = runWorkNew(root, cfg, { slug: 'big', path: 'full', title: 'Big change', log: () => {} });
  assert.equal(full.work.path, 'full');
  assert.equal(full.concept, '.sureship/work/big/concept.md');
  assert.match(readFileSync(join(root, full.concept), 'utf8'), /^---\nstatus: exploring\n---\n\n# Big change\n/);
});

test('status lists work folders and pull requests reviewed without one', () => {
  const root = project();
  createWork(root, { slug: 'zeta', path: 'review-only', pr: 3 });
  createWork(root, { slug: 'alpha', path: 'review-only' });
  const old = newItem('pr-9', 'review-only', SHA);
  saveItem(root, old);
  saveItem(root, newItem('pr-3', 'review-only', SHA)); // a cache from before the work item was linked
  writeFileSync(join(root, '.sureship/state/pr-9.context.json'), '{}'); // not an item
  const ids = listItems(root).map((x) => x.item.id);
  assert.deepEqual(ids, ['alpha', 'zeta', 'pr-9']);
  assert.deepEqual(listWork(root).map((w) => w.slug), ['alpha', 'zeta']);
});

test('status says each stage and what it waits on, offline', async () => {
  const root = project();
  createWork(root, { slug: 'no-pr', title: 'Not started', path: 'review-only', owner: 'Ana' });
  createWork(root, { slug: 'fixed', path: 'review-only', pr: 5 });
  const fixed = itemForWork(root, loadWork(root, 'fixed'));
  moveToCommit(fixed, SHA);
  markFailed(fixed, 'review');
  saveItem(root, fixed);
  const reviewed = newItem('pr-9', 'review-only', SHA);
  markDone(reviewed, 'review');
  saveItem(root, reviewed);
  const merged = newItem('pr-10', 'review-only', SHA);
  markDone(merged, 'review');
  markDone(merged, 'merge');
  saveItem(root, merged);

  const rows = await statusRows({ root, config: testConfig() });
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(by['no-pr'].stage, 'review');
  assert.equal(by['no-pr'].waitsOn, 'a pull request to review');
  assert.equal(by['no-pr'].owner, 'Ana');
  assert.equal(by.fixed.stage, 'review');
  assert.match(by.fixed.waitsOn, /review of aaaaaaa asked for changes/);
  assert.equal(by['pr-9'].stage, 'merge');
  assert.equal(by['pr-9'].waitsOn, '`sureship merge 9` on aaaaaaa');
  assert.equal(by['pr-10'].stage, 'done');

  const text = renderStatus(rows, { checkedGitHub: false, reason: 'asked for --offline' });
  assert.match(text, /^sureship status: 4 work items \(local cache only: asked for --offline\)/);
  assert.match(text, /no-pr "Not started"  \(review-only, no pull request, owner Ana\)\n  stage: review\n  waits on: a pull request to review/);
  assert.match(renderStatus([], {}), /no work items yet/);
});

test('status brings the cache up to date from GitHub before it reports', async () => {
  const root = project();
  createWork(root, { slug: 'dates', path: 'review-only', pr: 7 });
  const stale = itemForWork(root, loadWork(root, 'dates'));
  moveToCommit(stale, SHA2); // the cache saw an older head
  saveItem(root, stale);
  const gh = new FakeGitHub(); // head SHA with a signed clean verdict for it
  let [row] = await statusRows({ root, config: testConfig(), gh });
  assert.equal(row.sha, SHA);
  assert.equal(row.stage, 'merge', 'the signed verdict on GitHub counts');
  assert.equal(loadItem(root, 'dates').steps.review.source, 'github', 'cache rewritten');

  gh.pr = { ...gh.pr, state: 'closed', merged: true };
  [row] = await statusRows({ root, config: testConfig(), gh });
  assert.equal(row.stage, 'done');

  const broken = new FakeGitHub();
  broken.getPR = async () => {
    throw new Error('Not Found');
  };
  [row] = await statusRows({ root, config: testConfig(), gh: broken });
  assert.match(row.note, /GitHub could not be read for #7: Not Found/);
  assert.equal(row.stage, 'done', 'the cache still answers');
});

function commit(root, msg = 'c') {
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['commit', '-qm', msg, '--allow-empty'], { cwd: root });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

test('on the full path, status waits on the concept, then on the spec, and notices an edited file', async () => {
  const root = project();
  createWork(root, { slug: 'big', path: 'full' }); // the engine knows the path; the CLI waits for 0.3
  const work = loadWork(root, 'big');
  const d = describeItem(itemForWork(root, work), work, { root });
  assert.equal(d.stage, 'idea');
  assert.equal(d.waitsOn, '.sureship/work/big/concept.md to pass `sureship concept ready big`, then a person to run `sureship concept confirm big`');
  assert.match(d.note, /full path needs qa, which this version can't run yet/);
  assert.throws(() => recordPass(root, 'big', 'idea'), /concept\.md is missing/);
  writeFileSync(join(root, '.sureship/work/big/concept.md'), '# Concept\n');
  assert.throws(() => recordPass(root, 'big', 'spec'), /cannot start spec: idea is not done/, 'spec refuses before idea');
  recordPass(root, 'big', 'idea', { now: NOW });
  // the receipt alone is not enough: idea holds only with a person's signed confirmation
  assert.equal(describeItem(itemForWork(root, loadWork(root, 'big')), work, signed(root)).stage, 'idea');
  assert.match(describeItem(itemForWork(root, loadWork(root, 'big')), work, signed(root)).waitsOn, /no person has confirmed it yet/);
  assert.match(describeItem(itemForWork(root, loadWork(root, 'big')), work, { root }).waitsOn, /needs the reviewer keys/);
  await signConcept(root, 'big');
  assert.equal(describeItem(itemForWork(root, loadWork(root, 'big')), work, signed(root)).stage, 'spec');
  writeFileSync(join(root, '.sureship/work/big/concept.md'), '# Concept, edited\n');
  assert.equal(describeItem(itemForWork(root, loadWork(root, 'big')), work, signed(root)).waitsOn, '.sureship/work/big/concept.md changed after its check passed: run `sureship concept ready big` and have a person confirm it again');
  assert.throws(() => recordPass(root, 'big', 'build'), /not a stage that passes on a file/);
});

test('a passed stage is committed in work.json, so a fresh clone or a deleted cache keeps it', async () => {
  const root = project();
  createWork(root, { slug: 'big', path: 'full' });
  writeFileSync(join(root, '.sureship/work/big/concept.md'), '# Concept\n');
  recordPass(root, 'big', 'idea', { by: 'Ana', now: NOW });
  const receipt = loadWork(root, 'big').passed.idea;
  assert.equal(receipt.file, '.sureship/work/big/concept.md');
  assert.match(receipt.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(receipt.by, 'Ana');
  await signConcept(root, 'big');
  rmSync(join(root, '.sureship/state'), { recursive: true, force: true }); // as on a teammate's machine
  const item = itemForWork(root, loadWork(root, 'big'), signed(root));
  assert.equal(describeItem(item, loadWork(root, 'big'), signed(root)).stage, 'spec');
});

test('review reads the work item and its files at the pull request head, not the checkout', async () => {
  const root = project();
  commit(root, 'base');
  execFileSync('git', ['checkout', '-qb', 'feature'], { cwd: root });
  createWork(root, { slug: 'big', path: 'full', pr: 8 }); // exists only on the pull request's branch
  const head = commit(root, 'work item');
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: root });
  assert.equal(existsSync(join(root, '.sureship/work/big')), false, 'not in the checkout');
  const gh = new FakeGitHub({ pr: pr({ number: 8, headSha: head }) });
  await assert.rejects(prepareReview({ root, config: testConfig(), gh, number: 8, log: () => {} }), /cannot start review: idea is not done/);
  assert.equal(existsSync(join(root, '.sureship/state/pr-8.context.json')), false, 'nothing written on a refusal');

});

test('without the head commit, review-only works as in 0.1 and other paths refuse', async () => {
  const root = project();
  commit(root, 'base');
  const gone = 'd'.repeat(40);
  const gh = new FakeGitHub({ pr: pr({ number: 8, headSha: gone }) });
  await prepareReview({ root, config: testConfig(), gh, number: 8, log: () => {} });
  assert.equal(loadItem(root, 'pr-8').sha, gone);
  assert.throws(() => itemForPr(root, 8, 'full', gone), /not in this clone and could not be fetched: run `git fetch origin pull\/8\/head`/);
});

test('rounds carry over when a work item is linked after status already cached it', () => {
  const root = project();
  const early = newItem('pr-12', 'review-only', SHA);
  markFailed(early, 'review');
  saveItem(root, early);
  createWork(root, { slug: 'foo', path: 'review-only' });
  saveItem(root, itemForWork(root, loadWork(root, 'foo'))); // what status saves before the link
  linkWork(root, 'foo', 12);
  assert.equal(itemForWork(root, loadWork(root, 'foo')).history.length, 1);
});

test('a concept edited on the pull request branch undoes idea there, whatever the checkout holds', async () => {
  const root = project();
  createWork(root, { slug: 'big', path: 'full', pr: 8 });
  writeFileSync(join(root, '.sureship/work/big/concept.md'), '# Concept\n');
  recordPass(root, 'big', 'idea');
  await signConcept(root, 'big');
  const good = commit(root, 'concept');
  writeFileSync(join(root, '.sureship/work/big/concept.md'), '# Concept, changed on the branch\n');
  const edited = commit(root, 'edit');
  execFileSync('git', ['checkout', '-q', good], { cwd: root });
  const at = (sha) => itemForPr(root, 8, 'review-only', sha, SIGNERS);
  assert.equal(describeItem(at(good).item, at(good).work, at(good).ctx).stage, 'spec');
  const e = at(edited);
  assert.equal(describeItem(e.item, e.work, e.ctx).stage, 'idea');
});

test('review uses the work item for its pull request, carries over its earlier rounds, and submit refuses out of order', async () => {
  const root = project();
  const first = commit(root, 'base');
  const early = newItem('pr-7', 'review-only', first); // reviewed once before it had a work item
  markFailed(early, 'review');
  saveItem(root, early);
  createWork(root, { slug: 'dates', path: 'review-only', pr: 7 });
  const head = commit(root, 'work');
  const gh = new FakeGitHub({ pr: pr({ headSha: head }) });
  await prepareReview({ root, config: testConfig(), gh, number: 7, log: () => {} });
  const item = loadItem(root, 'dates');
  assert.equal(item.sha, head);
  assert.equal(item.history.filter((h) => h.step === 'review').length, 1, 'the round from before the link is kept');

  createWork(root, { slug: 'big', path: 'full', pr: 8 });
  const head8 = commit(root, 'big');
  const vf = join(root, 'v.json');
  writeFileSync(vf, JSON.stringify({ headSha: head8, decision: 'ship', summary: 'Looks fine to me overall.', securityPass: { status: 'ran' }, findings: [], reviewer: { kind: 'agent' } }));
  const gh8 = new FakeGitHub({ pr: pr({ number: 8, headSha: head8 }), comments: [] });
  await assert.rejects(submitReview({ root, config: testConfig(), gh: gh8, number: 8, verdictFile: vf, signingKey: KEY, log: () => {} }), /cannot start review: idea is not done/);
  assert.equal(gh8.created.length, 0, 'nothing posted');
});

test('one broken work record does not block an unrelated pull request, but blocks the one it may hold', () => {
  const root = project();
  createWork(root, { slug: 'good', path: 'review-only', pr: 3 });
  mkdirSync(join(root, '.sureship/work/bad'), { recursive: true });
  writeFileSync(join(root, '.sureship/work/bad/work.json'), JSON.stringify({ schema: 'sureship/work@1', slug: 'bad', title: 'x', path: 'review-only', createdAt: 'x', pr: 9, oops: true }));
  assert.equal(workForPr(root, 3).slug, 'good');
  assert.equal(workForPr(root, 4), null);
  assert.throws(() => workForPr(root, 9), /work item "bad" may hold #9, but its record can't be read/);
  assert.throws(() => linkWork(root, 'good', 0), /is not a pull request number/);
  const rows = listItems(root);
  assert.deepEqual(rows.find((r) => r.broken)?.broken.slug, 'bad');
});

test('status shows a broken record as a row, and a review GitHub no longer has as undone', async () => {
  const root = project();
  mkdirSync(join(root, '.sureship/work/bad'), { recursive: true });
  writeFileSync(join(root, '.sureship/work/bad/work.json'), '{');
  const reviewed = newItem('pr-7', 'review-only', SHA);
  markDone(reviewed, 'review');
  saveItem(root, reviewed);
  const gh = new FakeGitHub({ comments: [] }); // the verdict comment is gone
  const rows = await statusRows({ root, config: testConfig(), gh });
  assert.equal(rows.find((r) => r.id === 'bad').stage, 'unknown');
  assert.match(rows.find((r) => r.id === 'bad').note, /not valid JSON/);
  assert.equal(rows.find((r) => r.id === 'pr-7').stage, 'review');
});

test('stage files are read only inside the project, and never through a link', () => {
  for (const bad of ['../x', '/etc/passwd', 'a/../../x', '']) assert.throws(() => insideProject(bad), /must be a path inside the project/, bad);
  const root = project();
  createWork(root, { slug: 'big', path: 'full' });
  symlinkSync('/etc/hostname', join(root, '.sureship/work/big/concept.md'));
  assert.throws(() => recordPass(root, 'big', 'idea'), /not a plain file/);
  const item = newItem('big', 'full', null);
  assert.throws(() => markDone(item, 'idea', { file: 'concept.md', digest: 'sha256:' + '1'.repeat(64) }, { rulesText: confirmedRules() }), /must be inside \.sureship\//);
});

test('idea refuses to start until the house rules are filled in and confirmed', async () => {
  const root = project();
  createWork(root, { slug: 'big', path: 'full' });
  writeFileSync(join(root, '.sureship/work/big/concept.md'), '# Concept\n');
  const rules = join(root, '.sureship/rules.md');
  const good = readFileSync(rules, 'utf8');
  writeFileSync(rules, good.replace(/^Confirmed by .*$/m, 'Not confirmed yet.'));
  assert.throws(() => recordPass(root, 'big', 'idea'), /cannot start idea: the house rules in \.sureship\/rules\.md are not ready: not confirmed/);
  writeFileSync(rules, good.replace('PostgreSQL', 'MySQL')); // edited after it was confirmed
  assert.throws(() => recordPass(root, 'big', 'idea'), /changed after Ana confirmed them/);
  rmSync(rules);
  assert.throws(() => recordPass(root, 'big', 'idea'), /rules\.md is missing/);
  // the settings can name another rule file
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs/house.md'), good);
  assert.throws(() => recordPass(root, 'big', 'idea'), /rules\.md is missing/);
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify({ version: 1, reviewers: { keys: KEYS_SETTING }, rules: 'docs/house.md' }));
  recordPass(root, 'big', 'idea', { now: NOW });
  assert.equal(loadWork(root, 'big').passed.idea.file, '.sureship/work/big/concept.md');
  // and nothing later on the chain asks for them
  writeFileSync(join(root, '.sureship/work/big/spec.md'), '# Spec\n');
  await signConcept(root, 'big');
  assert.throws(() => recordPass(root, 'big', 'spec'), /cannot start spec: idea is not done: the signature on confirmation\.json can't be checked without the reviewer keys/);
  assert.doesNotThrow(() => recordPass(root, 'big', 'spec', SIGNERS));
});

test('a review needs no house rules: review-only work runs without a rule file', () => {
  const root = project();
  rmSync(join(root, '.sureship/rules.md'));
  const { work } = createWork(root, { slug: 'small-fix', path: 'review-only', now: NOW });
  const ctx = { root };
  const item = itemForWork(root, work, ctx);
  assert.doesNotThrow(() => assertCanStart(item, 'review', ctx));
  // and the idea gate reads nothing it isn't asked for: a full-path item still needs them
  assert.throws(() => assertCanStart(newItem('big', 'full', null), 'idea', ctx), /rules\.md is missing/);
});

test('work and status through the CLI', () => {
  const root = project();
  const env = { ...process.env, GITHUB_TOKEN: '', GH_TOKEN: '', GITHUB_REPOSITORY: '', PATH: process.env.PATH };
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8', env });
  let r = run('work', 'new', 'dates', '--title', 'Local dates');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /made "dates" on the review-only path/);
  r = run('work', 'link', 'dates', '#7');
  assert.equal(r.status, 0, r.stderr);
  r = run('work', 'new', 'Bad Name');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /is not a work item name/);
  r = run('status', '--offline');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dates "Local dates"  \(review-only, #7, owner Test Owner\)/);
  assert.match(r.stdout, /local cache only: asked for --offline/);
  r = run('status', '--json', '--offline');
  const json = JSON.parse(r.stdout);
  assert.equal(json.checkedGitHub, false);
  assert.deepEqual(json.items.map((i) => [i.id, i.stage, i.pr]), [['dates', 'review', 7]]);
  assert.match(run('--help').stdout, /sureship status/);
});

test('reviewed but held at the merge: status waits on what merge would refuse for', async () => {
  const root = project();
  createWork(root, { slug: 'pay', path: 'review-only', pr: 7 });
  saveItem(root, itemForWork(root, loadWork(root, 'pay')));
  const cfg = testConfig({ risk: { humanSignoff: ['src/payments/**'] } });
  const gh = new FakeGitHub({ files: ['src/payments/charge.js'] });
  let [row] = await statusRows({ root, config: cfg, gh });
  assert.equal(row.stage, 'merge');
  assert.match(row.waitsOn, /^changes to sensitive paths \(src\/payments\/charge\.js\) need an approving review from a person on commit aaaaaaa, then `sureship merge 7`$/);

  // a writer's approval on the head: it waits on the merge alone again
  gh.reviews = [{ state: 'APPROVED', commitId: gh.pr.headSha, login: 'sam', userType: 'User' }];
  gh.perms = { sam: 'write' };
  [row] = await statusRows({ root, config: cfg, gh });
  assert.equal(row.waitsOn, '`sureship merge 7` on aaaaaaa');
});

test('status goes by the base branch settings, and says when the base is not guarded', async () => {
  const root = project();
  createWork(root, { slug: 'side', path: 'review-only', pr: 7 });
  saveItem(root, itemForWork(root, loadWork(root, 'side')));
  // the local settings name no sensitive path; the base branch's settings do
  const local = testConfig({ risk: { humanSignoff: [] } });
  const gh = new FakeGitHub({ files: ['src/billing/plan.js'] });
  gh.configText = JSON.stringify({ version: 1, baseBranches: ['main'], reviewers: { keys: KEYS_SETTING }, gates: [{ name: 'test', run: 'npm test' }], risk: { humanSignoff: ['src/billing/**'] } });
  let [row] = await statusRows({ root, config: local, gh });
  assert.match(row.waitsOn, /^changes to sensitive paths \(src\/billing\/plan\.js\)/);

  gh.files = ['src/date.js'];
  gh.pr = { ...gh.pr, baseRef: 'release' };
  [row] = await statusRows({ root, config: local, gh });
  assert.equal(row.waitsOn, 'nothing Sureship can merge: base branch release is not one Sureship guards (main)');

  gh.configText = null;
  [row] = await statusRows({ root, config: local, gh });
  assert.equal(row.waitsOn, 'no .sureship/config.json on release: run `npx sureship init` and merge it first');
});

test('status finds the verdict with the base branch keys, as merge does, and says when the pull request is closed', async () => {
  const root = project();
  createWork(root, { slug: 'keys', path: 'review-only', pr: 7 });
  saveItem(root, itemForWork(root, loadWork(root, 'keys')));
  // the branch's own settings trust a key the base branch doesn't: the verdict is signed with it
  const local = testConfig({ reviewers: { keys: [{ name: 'branch key', publicKey: OTHER_KEY.publicKey }] } });
  const gh = new FakeGitHub({ comments: [comment(renderComment(signedVerdict(verdict(), OTHER_KEY)))] });
  let [row] = await statusRows({ root, config: local, gh });
  assert.equal(row.stage, 'merge', 'the local settings accept the verdict');
  assert.match(row.waitsOn, /no Sureship review|no signed/i, `merge reads the base keys and refuses: ${row.waitsOn}`);

  gh.pr = { ...gh.pr, state: 'closed', merged: false };
  [row] = await statusRows({ root, config: local, gh });
  assert.equal(row.waitsOn, 'the pull request to be reopened: it is closed without a merge');
});
