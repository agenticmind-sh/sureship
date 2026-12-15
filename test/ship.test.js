import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runShip, Refused, readChecks } from '../src/commands/ship.js';
import { FakeGitHub, pr, verdict, comment, SHA, SHA2 } from './helpers.js';
import { renderComment } from '../src/verdict.js';

const quiet = { log: () => {}, pollMs: 1, mergeablePollMs: 1 };

async function refused(gh, re, opts = {}) {
  await assert.rejects(runShip(gh, 7, { ...quiet, ...opts }), (e) => e instanceof Refused && re.test(e.message));
  assert.equal(gh.merges.length, 0, 'nothing merged');
}

test('merges a clean pull request, pinned to the reviewed commit, and confirms it', async () => {
  const gh = new FakeGitHub();
  const r = await runShip(gh, 7, quiet);
  assert.equal(r.merged, true);
  assert.equal(gh.merges.length, 1);
  assert.equal(gh.merges[0].sha, SHA);
  assert.equal(gh.merges[0].method, 'squash');
  assert.match(gh.merges[0].message, new RegExp(`Reviewed-Head: ${SHA}`));
});

test('dry run checks everything and merges nothing', async () => {
  const gh = new FakeGitHub();
  const r = await runShip(gh, 7, { ...quiet, dryRun: true });
  assert.equal(r.dryRun, true);
  assert.equal(gh.merges.length, 0);
});

test('refuses without a verdict, or with a changes verdict', async () => {
  await refused(new FakeGitHub({ comments: [] }), /no Sureship review/);
  const v = verdict({ decision: 'changes', findings: [{ severity: 'blocker', title: 'Breaks', file: 'a.js', line: 2, repro: 'x' }] });
  await refused(new FakeGitHub({ comments: [comment(renderComment(v))] }), /asked for changes/);
});

test('refuses when new commits arrived after the review', async () => {
  await refused(new FakeGitHub({ pr: pr({ headSha: SHA2 }) }), /review is for commit aaaaaaa/);
});

test('never relaxes for warn mode, off mode or the skip label', async () => {
  await refused(new FakeGitHub({ comments: [], configText: '{"version":1,"mode":"warn"}' }), /no Sureship review/);
  await refused(new FakeGitHub({ comments: [], configText: '{"version":1,"mode":"off"}' }), /no Sureship review/);
  await refused(new FakeGitHub({ comments: [], pr: pr({ labels: ['sureship:skip'], body: 'Sureship-Skip-Reason: urgent' }) }), /no Sureship review/);
});

test('refuses a base branch it does not guard', async () => {
  await refused(new FakeGitHub({ pr: pr({ baseRef: 'release/1' }) }), /not one Sureship guards/);
});

test('refuses drafts, conflicts, blocked merges and closed pull requests', async () => {
  await refused(new FakeGitHub({ pr: pr({ draft: true }) }), /draft/);
  await refused(new FakeGitHub({ pr: pr({ mergeable: false, mergeableState: 'dirty' }) }), /resolve the conflicts/);
  await refused(new FakeGitHub({ pr: pr({ mergeableState: 'blocked' }) }), /branch protection still requires/);
  await refused(new FakeGitHub({ pr: pr({ state: 'closed' }) }), /closed/);
});

test('waits for GitHub to work out mergeability, then refuses if it never does', async () => {
  await refused(new FakeGitHub({ pr: pr({ mergeable: null }) }), /has not worked out whether/);
});

test('refuses on failing or pending CI checks', async () => {
  await refused(new FakeGitHub({ checks: [{ name: 'build', state: 'failure' }, { name: 'sureship/verdict', state: 'success' }] }), /CI checks failing: build \(failure\)/);
  await refused(new FakeGitHub({ checks: [{ name: 'e2e', state: 'pending' }] }), /still running: e2e/);
});

test('--wait-checks waits for pending checks to finish', async () => {
  let n = 0;
  const gh = new FakeGitHub({ checks: () => (++n < 3 ? [{ name: 'e2e', state: 'pending' }] : [{ name: 'e2e', state: 'success' }, { name: 'sureship/verdict', state: 'success' }]) });
  const r = await runShip(gh, 7, { ...quiet, waitChecks: 1 });
  assert.equal(r.merged, true);
  assert.ok(n >= 3);
});

test('a merge call that does not leave the pull request merged is reported', async () => {
  await assert.rejects(runShip(new FakeGitHub({ mergeResult: 'not-merged' }), 7, quiet), /not merged: look at it/);
});

test('sensitive paths need a person’s approval before ship', async () => {
  const files = ['src/payments/charge.js'];
  await refused(new FakeGitHub({ files }), /sensitive paths/);
  const ok = new FakeGitHub({ files, reviews: [{ login: 'lead', state: 'APPROVED', commitId: SHA, userType: 'User' }] });
  assert.equal((await runShip(ok, 7, quiet)).merged, true);
});

test('readChecks sorts checks into failing, pending and notes', () => {
  const r = readChecks([
    { name: 'a', state: 'success' },
    { name: 'b', state: 'skipped' },
    { name: 'c', state: 'cancelled' },
    { name: 'd', state: 'queued' },
    { name: 'e', state: 'error' },
  ]);
  assert.deepEqual(r.failing, ['c (cancelled)', 'e (error)']);
  assert.deepEqual(r.pending, ['d']);
  assert.match(r.notes.join(), /"b" was skipped/);
  assert.match(r.notes.join(), /sureship\/verdict check has not run/);
  assert.match(readChecks([]).notes.join(), /no CI checks reported/);
});
