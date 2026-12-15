import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCheck } from '../src/commands/check.js';
import { renderComment } from '../src/verdict.js';
import { FakeGitHub, pr, verdict, comment, signed, KEYS_SETTING, OTHER_KEY, SHA, SHA2 } from './helpers.js';

test('posts success on the head commit for a clean, signed verdict', async () => {
  const gh = new FakeGitHub();
  const { result, posted } = await runCheck(gh, 7, { post: true, targetUrl: 'https://run' });
  assert.equal(result.state, 'success');
  assert.equal(posted, true);
  assert.deepEqual(gh.statuses, [{ sha: SHA, state: 'success', context: 'sureship/verdict', description: 'Reviewed and every required gate passed', targetUrl: 'https://run' }]);
});

test('reads settings from the base branch, never the pull request', async () => {
  const gh = new FakeGitHub({ pr: pr({ baseRef: 'main' }) });
  await runCheck(gh, 7);
  assert.ok(gh.calls.includes('getFile .sureship/config.json@main'));
});

test('a new push makes the old verdict stale', async () => {
  const gh = new FakeGitHub({ pr: pr({ headSha: SHA2 }) });
  const { result } = await runCheck(gh, 7, { post: true });
  assert.equal(result.state, 'failure');
  assert.equal(gh.statuses[0].sha, SHA2);
  assert.match(gh.statuses[0].description, /review is for commit aaaaaaa/);
});

test('a forged verdict does not count, whoever posts it, and the status says why', async () => {
  // an admin pastes a clean verdict by hand: well formed, right commit, but not signed
  const gh = new FakeGitHub({ comments: [comment(renderComment(verdict()), 'repo-admin')] });
  const { result } = await runCheck(gh, 7, { post: true });
  assert.equal(result.state, 'failure');
  assert.match(gh.statuses[0].description, /^no signed Sureship review for commit aaaaaaa\. The verdict comment by repo-admin was ignored: it is not signed/);
});

test('a verdict signed with a key the settings do not list does not count', async () => {
  const gh = new FakeGitHub({ comments: [comment(renderComment(signed(verdict(), OTHER_KEY)), 'dev')] });
  const { result } = await runCheck(gh, 7);
  assert.equal(result.state, 'failure');
  assert.match(result.problems[0], /signed with key [0-9a-f]{16}, which is not in reviewers\.keys/);
});

test('editing a signed verdict voids it', async () => {
  const v = signed(verdict({ decision: 'changes', findings: [{ severity: 'major', title: 'No test', file: 'a.js', line: 1, repro: 'x' }] }));
  // someone with write access edits the comment: drops the finding and flips the decision
  const body = renderComment(v).replace('"decision": "changes"', '"decision": "ship"').replace(/"findings": \[[\s\S]*?\n  \],/, '"findings": [],');
  const gh = new FakeGitHub({ comments: [comment(body, 'dev')] });
  const { result } = await runCheck(gh, 7);
  assert.equal(result.state, 'failure');
  assert.match(result.problems[0], /signature does not match/);
});

test('a signed verdict from another repository does not count here', async () => {
  const gh = new FakeGitHub({ comments: [comment(renderComment(signed(verdict(), undefined, 'o/other')))] });
  const { result } = await runCheck(gh, 7);
  assert.equal(result.state, 'failure');
  assert.match(result.problems[0], /signature does not match/);
});

test('a forged verdict posted after a real one does not replace it', async () => {
  const real = comment(renderComment(signed(verdict({ decision: 'changes', findings: [{ severity: 'major', title: 'No test', file: 'a.js', line: 1, repro: 'x' }] }))), 'dev', '2026-12-15T10:00:00Z', 1);
  const forged = comment(renderComment(verdict()), 'dev', '2026-12-15T11:00:00Z', 2);
  const { result } = await runCheck(new FakeGitHub({ comments: [real, forged] }), 7);
  assert.equal(result.state, 'failure');
  assert.match(result.problems[0], /asked for changes/);
  assert.match(result.notes.join(), /by dev ignored: it is not signed/);
});

test('with no reviewer keys in the settings nothing can pass, and the status says how to fix it', async () => {
  const gh = new FakeGitHub({ configText: '{"version":1}' });
  const { result } = await runCheck(gh, 7, { post: true });
  assert.equal(result.state, 'failure');
  assert.match(gh.statuses[0].description, /no reviewer keys in the base branch settings/);
});

test('the skip label with a reason still works without a review', async () => {
  const gh = new FakeGitHub({ comments: [], pr: pr({ labels: ['sureship:skip'], body: 'Sureship-Skip-Reason: docs typo, checked by hand' }) });
  const { result } = await runCheck(gh, 7, { post: true });
  assert.equal(gh.statuses[0].state, 'success');
  assert.match(result.description, /Skipped by label: docs typo/);
});

test('off mode passes without any keys', async () => {
  const gh = new FakeGitHub({ comments: [], configText: '{"version":1,"mode":"off"}' });
  const { result } = await runCheck(gh, 7, { post: true });
  assert.equal(gh.statuses[0].state, 'success');
  assert.equal(result.off, true);
});

test('fails closed when the base branch has no settings or bad settings', async () => {
  let gh = new FakeGitHub({ configText: null });
  let { result } = await runCheck(gh, 7, { post: true });
  assert.equal(result.state, 'failure');
  assert.match(result.description, /no \.sureship\/config\.json on main/);
  gh = new FakeGitHub({ configText: '{"version":1,"mode":"lol"}' });
  ({ result } = await runCheck(gh, 7));
  assert.equal(result.state, 'failure');
  assert.match(result.description, /mode: must be one of/);
});

test('warn mode in the base settings posts success with the problems', async () => {
  const gh = new FakeGitHub({ comments: [comment(renderComment(verdict()), 'dev')], configText: JSON.stringify({ version: 1, mode: 'warn', reviewers: { keys: KEYS_SETTING } }) });
  const { result } = await runCheck(gh, 7, { post: true });
  assert.equal(gh.statuses[0].state, 'success');
  assert.match(result.description, /^Warn only, 1 problem: no signed Sureship review/);
});

test('closed pull requests are left alone', async () => {
  const gh = new FakeGitHub({ pr: pr({ state: 'closed', merged: true }) });
  const { result, posted } = await runCheck(gh, 7, { post: true });
  assert.equal(result, null);
  assert.equal(posted, false);
  assert.equal(gh.statuses.length, 0);
});
