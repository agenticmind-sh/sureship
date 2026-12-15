// Work items, their folders, `sureship status` and how review uses them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createWork, linkWork, loadWork, listWork, listItems, workForPr, itemForWork, describeItem, assertSlug, workFile } from '../src/work.js';
import { newItem, saveItem, loadItem, markDone, markFailed, moveToCommit } from '../src/state.js';
import { statusRows, renderStatus } from '../src/commands/status.js';
import { runWorkNew } from '../src/commands/work.js';
import { prepareReview } from '../src/commands/review.js';
import { config as testConfig, FakeGitHub, pr, SHA, SHA2, KEYS_SETTING } from './helpers.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const NOW = new Date('2026-12-15T12:00:00Z');

function project() {
  const root = mkdtempSync(join(tmpdir(), 'sureship-work-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test Owner'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: root });
  mkdirSync(join(root, '.sureship'));
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify({ version: 1, reviewers: { keys: KEYS_SETTING } }));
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
  assert.throws(() => runWorkNew(root, cfg, { slug: 'big', path: 'full', log: () => {} }), /planned but not in this version yet/);
  assert.equal(existsSync(join(root, '.sureship/work/big')), false);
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

test('on the full path, status waits on the concept, then on the spec, and notices an edited file', () => {
  const root = project();
  createWork(root, { slug: 'big', path: 'full' }); // the engine knows the path; the CLI waits for 0.3
  const work = loadWork(root, 'big');
  const item = itemForWork(root, work);
  assert.deepEqual(describeItem(item, work, { root }), { stage: 'idea', waitsOn: '.sureship/work/big/concept.md to pass `sureship concept ready` (arrives in 0.3)' });
  writeFileSync(join(root, '.sureship/work/big/concept.md'), '# Concept\n');
  markDone(item, 'idea', { file: workFile('big', 'concept.md') }, { root });
  assert.equal(describeItem(item, work, { root }).stage, 'spec');
  writeFileSync(join(root, '.sureship/work/big/concept.md'), '# Concept, edited\n');
  assert.deepEqual(describeItem(item, work, { root }), { stage: 'idea', waitsOn: '.sureship/work/big/concept.md changed after its check passed: check it again' });
});

test('review uses the work item for its pull request, and refuses on the full path before the earlier stages', async () => {
  const root = project();
  createWork(root, { slug: 'dates', path: 'review-only', pr: 7 });
  const gh = new FakeGitHub({ pr: pr({ headSha: SHA }) });
  await prepareReview({ root, config: testConfig(), gh, number: 7, log: () => {} });
  assert.equal(loadItem(root, 'dates').sha, SHA);
  assert.equal(loadItem(root, 'pr-7'), null, 'no second item for the same work');

  createWork(root, { slug: 'big', path: 'full', pr: 8 });
  const gh8 = new FakeGitHub({ pr: pr({ number: 8, headSha: SHA }) });
  await assert.rejects(prepareReview({ root, config: testConfig(), gh: gh8, number: 8, log: () => {} }), /cannot start review: idea is not done/);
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
