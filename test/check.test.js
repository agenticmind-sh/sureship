import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCheck } from '../src/commands/check.js';
import { renderComment } from '../src/verdict.js';
import { FakeGitHub, pr, verdict, comment, SHA, SHA2 } from './helpers.js';

test('posts success on the head commit for a clean, trusted verdict', async () => {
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

test('a verdict pasted by an account without write access does not count', async () => {
  const gh = new FakeGitHub({ comments: [comment(renderComment(verdict()), 'drive-by')] });
  const { result } = await runCheck(gh, 7);
  assert.equal(result.state, 'failure');
  assert.match(result.notes.join(), /drive-by ignored/);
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
  const gh = new FakeGitHub({ comments: [], configText: '{"version":1,"mode":"warn"}' });
  const { result } = await runCheck(gh, 7, { post: true });
  assert.equal(gh.statuses[0].state, 'success');
  assert.match(result.description, /^Warn only/);
});

test('closed pull requests are left alone', async () => {
  const gh = new FakeGitHub({ pr: pr({ state: 'closed', merged: true }) });
  const { result, posted } = await runCheck(gh, 7, { post: true });
  assert.equal(result, null);
  assert.equal(posted, false);
  assert.equal(gh.statuses.length, 0);
});
