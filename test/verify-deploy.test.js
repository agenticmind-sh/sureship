import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { verifyDeploy, renderVerify, labelsAt } from '../src/commands/verify-deploy.js';
import { GitHub } from '../src/github.js';
import { FakeGitHub, pr, comment, signed, verdict, SHA, KEYS_SETTING } from './helpers.js';
import { renderComment } from '../src/verdict.js';

const MERGED = 'c'.repeat(40);
const DIRECT = 'd'.repeat(40);
const INSIDE = 'e'.repeat(40);
const MERGED_AT = '2026-12-15T12:00:00Z';

/** A repo where #7 was reviewed at SHA and merged into main as MERGED. */
class DeployGitHub extends FakeGitHub {
  constructor({ prOver = {}, pulls, events = [], onMain = [MERGED, DIRECT, INSIDE], branches = ['main'], ...rest } = {}) {
    super({ pr: pr({ state: 'closed', merged: true, mergeCommitSha: MERGED, ...prOver }), ...rest });
    this.pulls = pulls ?? {
      [MERGED]: [{ ...this.pr, mergedAt: MERGED_AT }],
      [INSIDE]: [{ ...this.pr, mergedAt: MERGED_AT }],
    };
    this.events = events;
    this.onMain = onMain;
    this.branches = branches;
  }
  async commitSha(ref) {
    return [MERGED, DIRECT, INSIDE, SHA].find((s) => s.startsWith(ref.toLowerCase())) || null;
  }
  async commitPulls(sha) {
    return this.pulls[sha] || [];
  }
  async onBranch(branch, sha) {
    if (!this.branches.includes(branch)) return null;
    return this.onMain.includes(sha);
  }
  async labelEvents() {
    return this.events;
  }
}

test('a commit merged through a signed clean review may be deployed', async () => {
  const r = await verifyDeploy(new DeployGitHub(), MERGED.slice(0, 7));
  assert.equal(r.ok, true, r.reasons.join('; '));
  assert.equal(r.sha, MERGED);
  assert.equal(r.branch, 'main');
  assert.equal(r.pr.number, 7);
  const text = renderVerify(r);
  assert.match(text, /^sureship verify-deploy: ccccccc may be deployed$/m);
  assert.match(text, /✓ merged by #7 "Format dates in local time"/);
  assert.equal((await verifyDeploy(new DeployGitHub(), MERGED, { branch: 'main' })).ok, true);
});

test('a commit pushed straight to the branch fails', async () => {
  const r = await verifyDeploy(new DeployGitHub(), DIRECT);
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /was not merged by a pull request: it was pushed straight to the branch/);
  assert.match(renderVerify(r), /^sureship verify-deploy: do not deploy ddddddd\n  ✗ /);
});

test('a commit inside a pull request, not the one it merged as, fails and names the right one', async () => {
  const r = await verifyDeploy(new DeployGitHub(), INSIDE);
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /inside #7, not the commit it merged as \(ccccccc\)/);
});

test('a merge with the skip label fails, even when the label came off after the merge', async () => {
  const labelled = await verifyDeploy(new DeployGitHub({ prOver: { labels: ['sureship:skip'], body: 'Sureship-Skip-Reason: hotfix' }, comments: [] }), MERGED);
  assert.equal(labelled.ok, false);
  assert.match(labelled.reasons[0], /merged with the "sureship:skip" label \(reason given: hotfix\), so it was never proven/);

  const removedLater = new DeployGitHub({
    events: [
      { event: 'labeled', label: 'sureship:skip', createdAt: '2026-12-15T11:00:00Z' },
      { event: 'unlabeled', label: 'sureship:skip', createdAt: '2026-12-15T13:00:00Z' },
    ],
  });
  const r = await verifyDeploy(removedLater, MERGED);
  assert.equal(r.ok, false, 'the label was on when it merged');
  assert.match(r.reasons[0], /skip/);

  // a label taken off before the merge, with a proper review, is fine
  const offBefore = new DeployGitHub({
    events: [
      { event: 'labeled', label: 'sureship:skip', createdAt: '2026-12-15T10:00:00Z' },
      { event: 'unlabeled', label: 'sureship:skip', createdAt: '2026-12-15T10:30:00Z' },
    ],
  });
  assert.equal((await verifyDeploy(offBefore, MERGED)).ok, true);
});

test('fails without a signed clean review for the merged head, or with a review posted after the merge', async () => {
  const none = await verifyDeploy(new DeployGitHub({ comments: [] }), MERGED);
  assert.equal(none.ok, false);
  assert.match(none.reasons[0], /#7: no Sureship review for commit aaaaaaa/);

  const unsigned = await verifyDeploy(new DeployGitHub({ comments: [comment(renderComment(verdict()))] }), MERGED);
  assert.match(unsigned.reasons[0], /no signed Sureship review/);

  const changes = signed(verdict({ decision: 'changes', findings: [{ severity: 'blocker', title: 'Breaks', file: 'a.js', line: 2, repro: 'x' }] }));
  const asked = await verifyDeploy(new DeployGitHub({ comments: [comment(renderComment(changes))] }), MERGED);
  assert.match(asked.reasons[0], /asked for changes/);

  const late = await verifyDeploy(new DeployGitHub({ comments: [comment(renderComment(signed()), 'dev', '2026-12-15T12:30:00Z')] }), MERGED);
  assert.equal(late.ok, false);
  assert.match(late.reasons[0], /posted after the merge/);

  // new commits after the review: the merged head was never reviewed
  const moved = await verifyDeploy(new DeployGitHub({ prOver: { headSha: 'f'.repeat(40) } }), MERGED);
  assert.match(moved.reasons[0], /review is for commit aaaaaaa/);
});

test('fails on a branch Sureship does not guard, a branch the merge did not go into, or a commit not on it', async () => {
  const off = await verifyDeploy(new DeployGitHub({ prOver: { baseRef: 'release/1' } }), MERGED);
  assert.match(off.reasons[0], /release\/1 is not a branch Sureship guards \(main\)/);

  const other = await verifyDeploy(new DeployGitHub(), MERGED, { branch: 'staging' });
  assert.match(other.reasons[0], /staging is not a branch Sureship guards/);

  const twoBranches = JSON.stringify({ version: 1, baseBranches: ['main', 'prod'], reviewers: { keys: KEYS_SETTING } });
  const wrongInto = await verifyDeploy(new DeployGitHub({ configText: twoBranches, branches: ['main', 'prod'] }), MERGED, { branch: 'prod' });
  assert.match(wrongInto.reasons[0], /#7 merged into main, not into prod/);

  const gone = await verifyDeploy(new DeployGitHub({ onMain: [] }), MERGED);
  assert.match(gone.reasons[0], /ccccccc is not on main/);
});

test('fails when Sureship is off or not set up', async () => {
  const off = JSON.stringify({ version: 1, mode: 'off', reviewers: { keys: KEYS_SETTING } });
  assert.match((await verifyDeploy(new DeployGitHub({ configText: off }), MERGED)).reasons[0], /Sureship is off/);
  assert.match((await verifyDeploy(new DeployGitHub({ configText: null }), MERGED)).reasons[0], /no \.sureship\/config\.json on main/);
  // warn mode doesn't relax the deploy check
  const warn = JSON.stringify({ version: 1, mode: 'warn', reviewers: { keys: KEYS_SETTING } });
  assert.equal((await verifyDeploy(new DeployGitHub({ configText: warn, comments: [] }), MERGED)).ok, false);
});

test('refuses what is not a commit', async () => {
  for (const bad of [undefined, '', '--all', 'main', 'abc', 'g'.repeat(40)]) {
    const r = await verifyDeploy(new DeployGitHub(), bad);
    assert.equal(r.ok, false);
    assert.match(r.reasons[0], /is not a commit/);
  }
  assert.match((await verifyDeploy(new DeployGitHub(), '1234567')).reasons[0], /has no commit 1234567/);
  assert.match((await verifyDeploy(new DeployGitHub(), MERGED, { branch: true })).reasons[0], /--branch needs/);
});

test('labelsAt replays the label history up to the merge', () => {
  const ev = [
    { event: 'labeled', label: 'a', createdAt: '2026-01-01T00:00:00Z' },
    { event: 'labeled', label: 'b', createdAt: '2026-01-02T00:00:00Z' },
    { event: 'unlabeled', label: 'a', createdAt: '2026-01-03T00:00:00Z' },
  ];
  assert.deepEqual([...labelsAt(ev, '2026-01-02T12:00:00Z')].sort(), ['a', 'b']);
  assert.deepEqual([...labelsAt(ev, '2026-01-04T00:00:00Z')], ['b']);
  assert.deepEqual([...labelsAt([], '2026-01-04T00:00:00Z', ['c'])], ['c'], 'with no history, the current labels count');
});

test('the REST calls: commit, compare and label events', async () => {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const json = (status, body) => ({ status, ok: status < 300, json: async () => body, text: async () => JSON.stringify(body), statusText: '' });
    if (url.includes('/commits/abc1234')) return json(200, { sha: MERGED });
    if (url.includes('/commits/nope')) return json(422, { message: 'No commit found' });
    if (url.includes('/compare/release/1...')) return json(200, { status: 'behind' });
    if (url.includes('/compare/main...')) return json(200, { status: 'diverged' });
    if (url.includes('/compare/')) return json(404, { message: 'Not Found' });
    if (url.includes('/issues/7/events')) {
      return json(200, [
        { event: 'labeled', label: { name: 'sureship:skip' }, created_at: '2026-12-15T11:00:00Z' },
        { event: 'commented', created_at: '2026-12-15T11:30:00Z' },
      ]);
    }
    return json(404, {});
  };
  const gh = new GitHub({ token: 't', repo: 'o/r', fetch });
  assert.equal(await gh.commitSha('abc1234'), MERGED);
  assert.equal(await gh.commitSha('nope'), null);
  assert.equal(await gh.onBranch('release/1', MERGED), true);
  assert.equal(await gh.onBranch('main', MERGED), false);
  assert.equal(await gh.onBranch('gone', MERGED), null);
  assert.deepEqual(await gh.labelEvents(7), [{ event: 'labeled', label: 'sureship:skip', createdAt: '2026-12-15T11:00:00Z' }]);
  assert.ok(calls.some((u) => u.endsWith('/repos/o/r/compare/release/1...' + MERGED)));
});

test('the CLI exits 1 with the reason, and the example deploy step calls it', () => {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  let code = 0;
  let err = '';
  try {
    const env = { ...process.env, GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 'x' };
    delete env.GITHUB_SHA;
    execFileSync(process.execPath, [cli, 'verify-deploy', 'main'], { env, encoding: 'utf8', stdio: 'pipe' });
  } catch (e) {
    code = e.status;
    err = e.stderr;
  }
  assert.equal(code, 1);
  assert.match(err, /do not deploy\n  ✗ "main" is not a commit/);
  const example = readFileSync(new URL('../examples/deploy.yml', import.meta.url), 'utf8');
  assert.match(example, /sureship(@[\w.]+)? verify-deploy "\$GITHUB_SHA" --branch "\$GITHUB_REF_NAME"/);
  assert.match(example, /contents: read/);
});
