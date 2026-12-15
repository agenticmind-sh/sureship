// M11, build and fix: `build start` refuses without a passed spec check and clash check, makes
// the branch and worktree, `build stop` records a contradiction that holds the build until the
// spec is fixed, `build open` opens a pull request whose body has the verification table, and
// `fix` handles a small change with no spec.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runBuildStart, runBuildOpen, runBuildStop, runFixStart, renderBuild } from '../src/commands/build.js';
import { runSpecCheck } from '../src/commands/spec.js';
import { tableInBody, verificationTable, buildResultSchema, contradictionsSchema, VERIFICATION_MARK, FIX_LIMITS } from '../src/build.js';
import { loadWork, saveWork, itemForWork, withSigners } from '../src/work.js';
import { runWorkLink, runWorkNew } from '../src/commands/work.js';
import { stepHolds, loadItem } from '../src/state.js';
import { validate } from '../src/schema.js';
import { config as testConfig, SIGNERS, REPO } from './helpers.js';
import { buildReady, specText, git, commitAll, ENV, NOW, SLUG } from './work-fixture.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const CONFIG = testConfig();

/** GitHub as the build sees it: open pull requests (for the clash check) and the pull request it opens. */
class FakeGitHub {
  constructor(pulls = []) {
    this.pulls = pulls;
    this.opened = [];
  }
  async repoInfo() {
    return { default_branch: 'main', full_name: REPO };
  }
  async listTree() {
    return { paths: [], truncated: false };
  }
  async listOpenPulls() {
    return this.pulls;
  }
  async listFiles(n) {
    return this.pulls.find((p) => p.number === n).files;
  }
  async getFile(path, ref) {
    return this.pulls.find((p) => p.headSha === ref)?.blobs[path] ?? null;
  }
  async findOpenPull(branch) {
    return this.opened.find((p) => p.head === branch) ?? null;
  }
  async updatePullBody(number, body) {
    const pr = this.opened.find((p) => p.number === number);
    pr.body = body;
    return pr;
  }
  async createPull(p) {
    const pr = { ...p, number: 40 + this.opened.length, url: `https://github.com/${REPO}/pull/${40 + this.opened.length}` };
    this.opened.push(pr);
    return pr;
  }
}

/** Another open pull request whose spec claims migration 0042. */
const clashing = () => ({
  number: 12,
  title: 'Refunds',
  author: 'dev12',
  headRef: 'refunds',
  headRepo: REPO,
  headSha: '1'.repeat(40),
  files: ['.sureship/work/refunds/spec.md'],
  blobs: { '.sureship/work/refunds/spec.md': '# Refunds: spec\n\n## Claims\n\n- Migration: 0042\n' },
});

const start = (root, o = {}) => runBuildStart(root, { slug: SLUG, gh: new FakeGitHub(), config: CONFIG, env: ENV, now: NOW, ...o });

/** A push that only records itself and moves the remote-tracking ref, as a real push would. */
function pushes({ failOn = 0 } = {}) {
  const calls = [];
  const push = (root, branch) => {
    calls.push(branch);
    if (calls.length === failOn) throw new Error('remote: rejected');
    git(root, 'update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
  };
  return { calls, push };
}

test('build start refuses without a passed spec check', async () => {
  const { root } = await buildReady({ spec: false });
  const r = await start(root);
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /cannot start build: spec is not done/);
  assert.equal(git(root, 'branch', '--list', 'sureship/*'), '', 'no branch is made');
  assert.deepEqual(validate(r, buildResultSchema), []);
});

test('build start refuses a spec edited after it passed, and one not committed', async () => {
  const { root, anchor } = await buildReady();
  writeFileSync(join(root, `.sureship/work/${SLUG}/spec.md`), specText(anchor, { Objective: 'Something else.' }));
  const r = await start(root);
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /spec\.md, its phases or its concept changed after its check passed/);
  // passed again but not committed: the worktree would start from the old spec
  assert.equal(runSpecCheck(root, { slug: SLUG, env: ENV, now: NOW }).ok, true);
  const u = await start(root);
  assert.equal(u.ok, false);
  assert.match(u.problems.join('\n'), /has changes that aren't committed/);
});

test('build start refuses without the clash check: a clash, or no GitHub', async () => {
  const { root } = await buildReady();
  const r = await start(root, { gh: new FakeGitHub([clashing()]) });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /clash check: migration 0042 is already claimed by #12 \(refunds\)/);
  const o = await start(root, { gh: null, offline: 'no GitHub token' });
  assert.equal(o.ok, false);
  assert.match(o.problems.join('\n'), /clash check: .*no GitHub token.*the clash check needs GitHub/);
  assert.equal(git(root, 'branch', '--list', 'sureship/*'), '');
});

test('build start refuses work with no build stage, and fix start refuses a name in use', async () => {
  const { root } = await buildReady({ path: 'review-only' });
  const r = await start(root);
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /review-only path, which has no build stage: .*sureship fix start/);
  const f = await runFixStart(root, { slug: SLUG, config: CONFIG, now: NOW });
  assert.equal(f.ok, false);
  assert.match(f.problems[0], /already exists/);
});

test('build start makes the branch and worktree and records the build there', async () => {
  const { root } = await buildReady();
  const before = readFileSync(join(root, `.sureship/work/${SLUG}/work.json`), 'utf8');
  const r = await start(root);
  assert.equal(r.ok, true, r.problems.join('\n'));
  assert.equal(r.branch, 'sureship/cancel-order');
  assert.equal(r.base, 'main');
  assert.equal(r.worktree, join(root, '.sureship/worktrees', SLUG));
  assert.equal(r.rows, 2);
  assert.match(renderBuild(r, 'start'), /started on sureship\/cancel-order in .*\.sureship\/worktrees\/cancel-order, to merge into main/);
  assert.equal(git(r.worktree, 'symbolic-ref', '--short', 'HEAD'), 'sureship/cancel-order');
  const work = loadWork(r.worktree, SLUG);
  assert.deepEqual({ ...work.build, startedAt: null }, { kind: 'build', branch: 'sureship/cancel-order', base: 'main', startedAt: null, by: 'Zach Owner', spec: work.passed.spec.digest });
  assert.equal(git(r.worktree, 'log', '-1', '--format=%s'), 'Start building cancel-order');
  assert.equal(git(r.worktree, 'status', '--porcelain'), '', 'the record is committed on the branch');
  assert.equal(readFileSync(join(root, `.sureship/work/${SLUG}/work.json`), 'utf8'), before, 'the main checkout is left alone');
  assert.equal(git(root, 'status', '--porcelain'), '', 'the worktree folder is ignored in this clone');
  assert.match(readFileSync(join(root, '.git/info/exclude'), 'utf8'), /^\/\.sureship\/worktrees\/$/m);
  assert.equal(loadItem(r.worktree, SLUG).steps.build.status, 'pending');
  // a second start is refused
  const again = await start(root);
  assert.equal(again.ok, false);
  assert.match(again.problems[0], /branch sureship\/cancel-order already exists/);
});

test('build stop records a contradiction, and the build waits until the spec is fixed', async () => {
  const { root, anchor } = await buildReady();
  const { worktree: wt } = await start(root);
  assert.throws(() => runBuildStop(wt, { slug: SLUG, file: 'src/orders/state.js', symbol: 'states' }), /give --expected, --actual/);
  const s = runBuildStop(wt, { slug: SLUG, file: 'src/orders/state.js', symbol: 'states', expected: 'a "shipped" state', actual: 'an empty list', task: 1, now: NOW });
  assert.equal(s.open, 1);
  const saved = JSON.parse(readFileSync(join(wt, s.file), 'utf8'));
  assert.deepEqual(validate(saved, contradictionsSchema), []);
  assert.deepEqual(Object.keys(saved.items[0]).sort(), ['actual', 'at', 'by', 'expected', 'file', 'spec', 'symbol', 'task']);
  assert.throws(() => runBuildStop(wt, { slug: SLUG, file: '../x', symbol: 's', expected: 'e', actual: 'a' }), /must be a path inside the project/);
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'export const cancel = () => {};\n');
  commitAll(wt, 'cancel');
  const blocked = await runBuildOpen(wt, { slug: SLUG, gh: new FakeGitHub(), config: CONFIG, env: ENV, push: pushes().push });
  assert.equal(blocked.ok, false);
  assert.match(blocked.problems.join('\n'), /the code contradicts the spec: src\/orders\/state\.js, states \(task 1\): the spec expects a "shipped" state; the code has an empty list/);
  // the owner fixes the spec, and it passes again: the report is closed
  writeFileSync(join(wt, `.sureship/work/${SLUG}/spec.md`), specText(anchor, { 'Non-negotiables': 'A shipped order never changes state again. The states list starts empty.' }));
  assert.equal(runSpecCheck(wt, { slug: SLUG, env: ENV, now: NOW }).ok, true);
  commitAll(wt, 'spec fixed');
  const { calls, push } = pushes();
  const ok = await runBuildOpen(wt, { slug: SLUG, gh: new FakeGitHub(), config: CONFIG, env: ENV, push });
  assert.equal(ok.ok, true, ok.problems.join('\n'));
  assert.equal(calls.length, 2);
});

test('build open opens a pull request whose body has the verification table, and links the work', async () => {
  const { root } = await buildReady();
  const { worktree: wt } = await start(root);
  const gh = new FakeGitHub();
  const { calls, push } = pushes();
  // nothing built yet
  const empty = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  assert.equal(empty.ok, false);
  assert.match(empty.problems.join('\n'), /nothing is built yet/);
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'export const cancel = () => {};\n');
  // not committed
  const dirty = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  assert.match(dirty.problems.join('\n'), /new files that aren't committed/);
  commitAll(wt, 'cancel');
  // not from the main checkout
  const elsewhere = await runBuildOpen(root, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  assert.match(elsewhere.problems[0], /hasn't started/);
  assert.deepEqual(calls, []);

  const r = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push, summary: 'Adds cancel.' });
  assert.equal(r.ok, true, r.problems.join('\n'));
  assert.equal(r.pr, 40);
  assert.deepEqual(validate(r, buildResultSchema), []);
  const opened = gh.opened[0];
  assert.deepEqual([opened.title, opened.head, opened.base, opened.draft], ['Cancel an order', 'sureship/cancel-order', 'main', false]);
  assert.ok(opened.body.includes(VERIFICATION_MARK));
  assert.match(opened.body, /^Adds cancel\.$/m);
  assert.match(opened.body, /\*\*Work item:\*\* `cancel-order`, built from `\.sureship\/work\/cancel-order\/spec\.md`/);
  assert.match(opened.body, /\| V1 \| A shipped order can't be cancelled \| test "refuses shipped" \| {2}\|/);
  assert.deepEqual(tableInBody(opened.body).map((x) => [x.id, x.result]), [['V1', ''], ['V2', '']]);
  // linked, committed and pushed
  assert.equal(loadWork(wt, SLUG).pr, 40);
  assert.equal(git(wt, 'log', '-1', '--format=%s'), 'Link cancel-order to #40');
  assert.deepEqual(calls, ['sureship/cancel-order', 'sureship/cancel-order']);
  const ctx = withSigners({ root: wt }, SIGNERS);
  assert.equal(stepHolds(itemForWork(wt, loadWork(wt, SLUG), ctx), 'build', ctx).ok, true);
  // opened once only
  const again = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  assert.match(again.problems[0], /already has pull request #40/);
});

test('build open checks the clash check again', async () => {
  const { root } = await buildReady();
  const { worktree: wt } = await start(root);
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'x\n');
  commitAll(wt, 'cancel');
  const gh = new FakeGitHub([clashing()]);
  const r = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push: pushes().push });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /clash check: migration 0042/);
  assert.equal(gh.opened.length, 0);
});

test('fix: a small change with no spec, refused when it grows past a fix', async () => {
  const { root } = await buildReady({ spec: false });
  const f = await runFixStart(root, { slug: 'typo', title: 'Fix a typo', config: CONFIG, now: NOW });
  assert.equal(f.ok, true, f.problems.join('\n'));
  const work = loadWork(f.worktree, 'typo');
  assert.equal(work.path, 'review-only');
  assert.equal(work.build.kind, 'fix');
  assert.equal(loadWork(root, 'typo'), null, 'the work item lives on its branch');
  writeFileSync(join(f.worktree, 'src/orders/state.js'), 'export const states = ["placed"];\n');
  commitAll(f.worktree, 'typo');
  const gh = new FakeGitHub();
  const r = await runBuildOpen(f.worktree, { slug: 'typo', gh, config: CONFIG, env: ENV, push: pushes().push });
  assert.equal(r.ok, true, r.problems.join('\n'));
  assert.equal(r.kind, 'fix');
  assert.ok(!gh.opened[0].body.includes(VERIFICATION_MARK));
  assert.match(gh.opened[0].body, /a small fix with no spec/);

  const big = await runFixStart(root, { slug: 'big', config: CONFIG, now: NOW });
  mkdirSync(join(big.worktree, 'src/many'), { recursive: true });
  for (let i = 0; i <= FIX_LIMITS.files; i++) writeFileSync(join(big.worktree, `src/many/f${i}.js`), 'x\n');
  commitAll(big.worktree, 'many');
  const refused = await runBuildOpen(big.worktree, { slug: 'big', gh, config: CONFIG, env: ENV, push: pushes().push });
  assert.equal(refused.ok, false);
  assert.match(refused.problems[0], /bigger than a fix \(11 files, 11 lines changed/);
});

test('the verification table survives pipes and line breaks in its cells', () => {
  const table = verificationTable([{ id: 'V1', cells: ['V1', 'a | b', 'line\nbreak'] }]);
  assert.equal(table.split('\n')[2], '| V1 | a \\| b | line break |  |');
  const rows = tableInBody(`x\n${VERIFICATION_MARK}\n${table}\n\nafter`);
  assert.deepEqual(rows, [{ id: 'V1', cells: ['V1', 'a | b', 'line break'], result: '' }]);
  assert.equal(tableInBody('no table'), null);
});

test('build and fix through the CLI: help, refusal with JSON, and stop', async () => {
  const { root } = await buildReady({ spec: false });
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, ...ENV, GITHUB_TOKEN: '', GH_TOKEN: '', GITHUB_ACTIONS: '', PATH: '' } });
  const help = run('--help').stdout;
  assert.match(help, /sureship build start <name>/);
  assert.match(help, /sureship fix open <name>/);
  const r = run('build', 'start', SLUG, '--json');
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(validate(out, buildResultSchema), []);
  assert.equal(out.ok, false);
  const stop = run('build', 'stop', SLUG, '--file', 'a.js', '--symbol', 'x', '--expected', 'e', '--actual', 'a');
  assert.equal(stop.status, 1);
  assert.match(stop.stderr, /has no build from a spec/);
  assert.ok(!existsSync(join(root, '.sureship/worktrees')));
});

test('build open goes by the path, not by what work.json says the build is', async () => {
  const { root } = await buildReady();
  const { worktree: wt } = await start(root);
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'x\n');
  const work = loadWork(wt, SLUG);
  work.build.kind = 'fix'; // a hand edit, to skip the spec and clash checks
  saveWork(wt, work);
  commitAll(wt, 'call it a fix');
  const gh = new FakeGitHub([clashing()]);
  const r = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push: pushes().push });
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'build');
  assert.match(r.problems[0], /says this is a fix, but on the full path it is a build/);
  // in the worktree too, a pull request can't be linked by hand in place of build open
  assert.throws(() => runWorkLink(wt, { slug: SLUG, pr: 77, log: () => {} }), /the pull request comes from the build/);
  // and the path too: the base branch says what it is
  work.path = 'review-only';
  saveWork(wt, work);
  commitAll(wt, 'call it review-only');
  const p = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push: pushes().push });
  assert.equal(p.ok, false);
  assert.equal(p.kind, 'build');
  assert.match(p.problems[0], /puts "cancel-order" on the review-only path, but main has it on the full path/);
  // even when origin's main doesn't have the item yet: the branch point does
  git(wt, 'update-ref', 'refs/remotes/origin/main', git(wt, 'rev-list', '--max-parents=0', 'HEAD'));
  const behind = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push: pushes().push });
  assert.match(behind.problems[0], /but main has it on the full path/);
  assert.equal(gh.opened.length, 0);
  // and a pull request can't be linked by hand in place of the build
  const { root: other } = await buildReady();
  assert.throws(() => runWorkLink(other, { slug: SLUG, pr: 9, log: () => {} }), /the pull request comes from the build: `sureship build start cancel-order`/);
  assert.throws(() => runWorkNew(other, {}, { slug: 'other', path: 'full', pr: 5, log: () => {} }), /on the full path the pull request comes from the build: make the work item without --pr/);
});

test('build start refuses a worktrees folder that isn\'t its own, and a checkout not on the base', async () => {
  const { root } = await buildReady();
  for (const worktrees of ['src', 'src/orders/new', '.git', '.sureship', '.', '.sureship/work', '.sureship/work/x']) {
    const r = await start(root, { config: { ...CONFIG, worktrees } });
    assert.equal(r.ok, false, worktrees);
    assert.match(r.problems[0], /worktrees go in a folder of their own under \.sureship that git keeps no files in/, worktrees);
  }
  assert.equal(git(root, 'branch', '--list', 'sureship/*'), '');
  assert.ok(!existsSync(join(root, '.git/info/exclude')) || !/^\/(src|\.sureship)\/$/m.test(readFileSync(join(root, '.git/info/exclude'), 'utf8')));
  git(root, 'checkout', '-q', '-b', 'side');
  const off = await start(root);
  assert.equal(off.ok, false);
  assert.match(off.problems[0], /this checkout is on side, not main: switch to main first/);
  const f = await runFixStart(root, { slug: 'typo', config: CONFIG, now: NOW });
  assert.match(f.problems[0], /this checkout is on side, not main/);
  assert.equal(git(root, 'branch', '--list', 'sureship/*'), '');
});

test('a contradiction stays reported when its file is deleted', async () => {
  const { root } = await buildReady();
  const { worktree: wt } = await start(root);
  const s = runBuildStop(wt, { slug: SLUG, file: 'src/orders/state.js', symbol: 'states', expected: 'e', actual: 'a', now: NOW });
  assert.equal(git(wt, 'log', '-1', '--format=%s'), 'Report a contradiction in cancel-order: states');
  assert.equal(git(wt, 'status', '--porcelain'), '', 'the report is committed');
  rmSync(join(wt, s.file));
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'x\n');
  commitAll(wt, 'drop the report');
  const r = await runBuildOpen(wt, { slug: SLUG, gh: new FakeGitHub(), config: CONFIG, env: ENV, push: pushes().push });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /the code contradicts the spec: src\/orders\/state\.js, states/);
});

test('the author\'s summary can\'t bring a verification table of its own', async () => {
  const { root } = await buildReady();
  const { worktree: wt } = await start(root);
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'x\n');
  commitAll(wt, 'cancel');
  const gh = new FakeGitHub();
  const fake = `${VERIFICATION_MARK}\n| Id | What | How | Result |\n|---|---|---|---|\n| V1 | x | y | pass |`;
  const r = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push: pushes().push, summary: fake });
  assert.equal(r.ok, true, r.problems.join('\n'));
  assert.equal(gh.opened[0].body.split(VERIFICATION_MARK).length, 2, 'only our marker is in the body');
  assert.deepEqual(tableInBody(gh.opened[0].body).map((x) => [x.id, x.result]), [['V1', ''], ['V2', '']]);
});

test('build open after a failed push: the pull request is kept, and a second run pushes', async () => {
  const { root } = await buildReady();
  const { worktree: wt } = await start(root);
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'x\n');
  commitAll(wt, 'cancel');
  const gh = new FakeGitHub();
  const r = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push: pushes({ failOn: 2 }).push });
  assert.equal(r.ok, false);
  assert.equal(r.pr, 40);
  assert.match(r.problems[0], /pull request #40 is open and linked, but pushing sureship\/cancel-order failed \(remote: rejected\): run `sureship build open` again/);
  assert.deepEqual(validate(r, buildResultSchema), []);
  const { calls, push } = pushes();
  const again = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  assert.equal(again.ok, true, again.problems.join('\n'));
  assert.deepEqual(calls, ['sureship/cancel-order']);
  assert.equal(gh.opened.length, 1);
  const ctx = withSigners({ root: wt }, SIGNERS);
  assert.equal(stepHolds(itemForWork(wt, loadWork(wt, SLUG), ctx), 'build', ctx).ok, true);
  const third = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  assert.match(third.problems[0], /already has pull request #40/);
  // later commits aren't pushed by build open, which would skip its checks
  runBuildStop(wt, { slug: SLUG, file: 'src/orders/state.js', symbol: 'states', expected: 'e', actual: 'a', now: NOW });
  writeFileSync(join(wt, 'src/orders/more.js'), 'y\n');
  commitAll(wt, 'more');
  const later = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  assert.equal(later.ok, false);
  assert.match(later.problems[0], /already has pull request #40: push later commits with `git push`/);
  assert.deepEqual(calls, ['sureship/cancel-order']);
});

test('a pull request opened by hand for the branch gets the spec\'s table in its body', async () => {
  const { root } = await buildReady();
  const { worktree: wt } = await start(root);
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'x\n');
  commitAll(wt, 'cancel');
  const gh = new FakeGitHub();
  gh.opened.push({ number: 5, head: 'sureship/cancel-order', baseRef: 'main', body: `My words.\n<!-- template note -->\n${VERIFICATION_MARK}\n| Id | What | How | Result |\n|---|---|---|---|\n| V1 | x | y | pass |` });
  // a table with results that don't fit the spec is not wiped
  const { calls, push } = pushes();
  const kept = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  assert.equal(kept.ok, false);
  assert.match(kept.problems[0], /its verification table has results filled in that don't match the spec's rows/);
  assert.deepEqual(calls, []);
  gh.opened[0].body = `My words.\n<!-- template note -->\n${VERIFICATION_MARK}\n| Id | What | How | Result |\n|---|---|---|---|\n| V1 | x | y |  |`;
  const r = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push, summary: 'Mine too.' });
  assert.equal(r.ok, true, r.problems.join('\n'));
  assert.equal(r.pr, 5);
  assert.match(r.notes.join('\n'), /put the spec's verification table in its body/);
  assert.deepEqual(tableInBody(gh.opened[0].body).map((x) => [x.id, x.result]), [['V1', ''], ['V2', '']]);
  assert.match(gh.opened[0].body, /^My words\.\n<!-- template note -->\n\nMine too\.$/m);
  assert.equal(gh.opened[0].body.split(VERIFICATION_MARK).length, 2);
  assert.ok(!gh.opened[0].body.includes('| x | y |'), 'the old table is gone');
});

test('a link commit written by hand still meets the checks before build open pushes', async () => {
  const { root } = await buildReady();
  const { worktree: wt } = await start(root);
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'x\n');
  commitAll(wt, 'cancel');
  git(wt, 'update-ref', 'refs/remotes/origin/sureship/cancel-order', 'HEAD');
  const linkByHand = (n) => {
    const work = loadWork(wt, SLUG);
    work.pr = n;
    saveWork(wt, work);
    git(wt, 'commit', '-q', '-m', `Link ${SLUG} to #${n}`, '--', `.sureship/work/${SLUG}/work.json`);
  };
  linkByHand(9);
  const { calls, push } = pushes();
  const gh = new FakeGitHub();
  const none = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  assert.match(none.problems[0], /linked to #9, but no pull request is open for sureship\/cancel-order/);
  gh.opened.push({ number: 9, head: 'sureship/cancel-order', baseRef: 'main', body: 'opened by hand' });
  const bare = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  assert.match(bare.problems.join('\n'), /#9's body doesn't carry the spec's verification table/);
  const clash = await runBuildOpen(wt, { slug: SLUG, gh: Object.assign(new FakeGitHub([clashing()]), { opened: gh.opened }), config: CONFIG, env: ENV, push });
  assert.match(clash.problems.join('\n'), /clash check: migration 0042/);
  assert.deepEqual(calls, []);
});

test('a retried build open pushes only for the pull request GitHub has open for the branch', async () => {
  const { root } = await buildReady();
  const { worktree: wt } = await start(root);
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'x\n');
  const work = loadWork(wt, SLUG);
  work.pr = 77; // linked by hand, not by build open
  saveWork(wt, work);
  commitAll(wt, 'link by hand');
  const { calls, push } = pushes();
  const r = await runBuildOpen(wt, { slug: SLUG, gh: new FakeGitHub(), config: CONFIG, env: ENV, push });
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /already has pull request #77: push later commits with `git push`/);
  assert.deepEqual(calls, []);
});

test('build open refuses a pull request already open into another base before it pushes', async () => {
  const { root } = await buildReady();
  const { worktree: wt } = await start(root);
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'x\n');
  commitAll(wt, 'cancel');
  const gh = new FakeGitHub();
  gh.opened.push({ number: 3, head: 'sureship/cancel-order', baseRef: 'release' });
  const { calls, push } = pushes();
  const r = await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /#3 is already open for sureship\/cancel-order, but into release, not main/);
  assert.deepEqual(calls, []);
  assert.throws(() => runBuildStop(wt, { slug: SLUG, file: 'a.js', symbol: 's', expected: 'e', actual: 'a', task: true }), /--task needs a task number/);
});

test('a relative worktrees folder outside the project is fine', async () => {
  const { root } = await buildReady();
  const name = `../${root.split(/[\\/]/).pop()}-wt`;
  const r = await start(root, { config: { ...CONFIG, worktrees: name } });
  assert.equal(r.ok, true, r.problems.join('\n'));
  assert.equal(r.worktree, join(root, name, SLUG));
  assert.ok(!existsSync(join(root, '.git/info/exclude')) || !readFileSync(join(root, '.git/info/exclude'), 'utf8').includes('..'));
  git(root, 'worktree', 'remove', '--force', r.worktree);
  rmSync(join(root, name), { recursive: true, force: true });
});
