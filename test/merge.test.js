import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runMerge, Refused, readChecks } from '../src/commands/merge.js';
import { FakeGitHub, pr, verdict, comment, signed, KEYS_SETTING, OTHER_KEY, SHA, SHA2 } from './helpers.js';
import { renderComment } from '../src/verdict.js';

const quiet = { log: () => {}, pollMs: 1, mergeablePollMs: 1 };

async function refused(gh, re, opts = {}) {
  await assert.rejects(runMerge(gh, 7, { ...quiet, ...opts }), (e) => e instanceof Refused && re.test(e.message));
  assert.equal(gh.merges.length, 0, 'nothing merged');
}

test('merges a clean pull request, pinned to the reviewed commit, and confirms it', async () => {
  const gh = new FakeGitHub();
  const r = await runMerge(gh, 7, quiet);
  assert.equal(r.merged, true);
  assert.equal(gh.merges.length, 1);
  assert.equal(gh.merges[0].sha, SHA);
  assert.equal(gh.merges[0].method, 'squash');
  assert.match(gh.merges[0].message, new RegExp(`Reviewed-Head: ${SHA}`));
});

test('dry run checks everything and merges nothing', async () => {
  const gh = new FakeGitHub();
  const r = await runMerge(gh, 7, { ...quiet, dryRun: true });
  assert.equal(r.dryRun, true);
  assert.equal(gh.merges.length, 0);
});

test('refuses without a verdict, or with a changes verdict', async () => {
  await refused(new FakeGitHub({ comments: [] }), /no Sureship review/);
  const v = verdict({ decision: 'changes', findings: [{ severity: 'blocker', title: 'Breaks', file: 'a.js', line: 2, repro: 'x' }] });
  await refused(new FakeGitHub({ comments: [comment(renderComment(signed(v)))] }), /asked for changes/);
});

test('refuses a verdict that is not signed by a reviewer key, even in warn mode', async () => {
  await refused(new FakeGitHub({ comments: [comment(renderComment(verdict()))] }), /no signed Sureship review.*not signed/);
  await refused(new FakeGitHub({ comments: [comment(renderComment(signed(verdict(), OTHER_KEY)))] }), /not in reviewers\.keys/);
  const warn = JSON.stringify({ version: 1, mode: 'warn', reviewers: { keys: [] } });
  await refused(new FakeGitHub({ configText: warn }), /no reviewer keys/);
});

test('refuses when new commits arrived after the review', async () => {
  await refused(new FakeGitHub({ pr: pr({ headSha: SHA2 }) }), /review is for commit aaaaaaa/);
});

test('never relaxes for warn mode, off mode or the skip label', async () => {
  const withKeys = (mode) => JSON.stringify({ version: 1, mode, reviewers: { keys: KEYS_SETTING } });
  await refused(new FakeGitHub({ comments: [], configText: withKeys('warn') }), /no Sureship review/);
  await refused(new FakeGitHub({ comments: [], configText: withKeys('off') }), /no Sureship review/);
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
  const r = await runMerge(gh, 7, { ...quiet, waitChecks: 1 });
  assert.equal(r.merged, true);
  assert.ok(n >= 3);
});

test('a merge call that does not leave the pull request merged is reported', async () => {
  await assert.rejects(runMerge(new FakeGitHub({ mergeResult: 'not-merged' }), 7, quiet), /not merged: look at it/);
});

test('sensitive paths need a person’s approval before merge', async () => {
  const files = ['src/payments/charge.js'];
  await refused(new FakeGitHub({ files }), /sensitive paths/);
  const ok = new FakeGitHub({ files, reviews: [{ login: 'lead', state: 'APPROVED', commitId: SHA, userType: 'User' }], perms: { dev: 'write', lead: 'write' } });
  assert.equal((await runMerge(ok, 7, quiet)).merged, true);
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
