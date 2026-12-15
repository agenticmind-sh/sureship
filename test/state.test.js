import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PATHS, newItem, nextStep, remainingSteps, assertCanStart, markDone, markFailed, moveToCommit, reconcile, saveItem, loadItem } from '../src/state.js';
import { SHA, SHA2 } from './helpers.js';

test('each path is a fixed order of steps', () => {
  assert.deepEqual(PATHS['review-only'], ['review', 'merge']);
  assert.deepEqual(PATHS['review-qa'], ['review', 'merge', 'qa']);
  assert.deepEqual(PATHS.full, ['idea', 'spec', 'build', 'review', 'merge', 'qa']);
});

test('merge cannot start before review is done on the same commit', () => {
  const item = newItem('pr-1', 'review-only', SHA);
  assert.equal(nextStep(item), 'review');
  assert.throws(() => assertCanStart(item, 'merge'), /review is not done for commit aaaaaaa/);
  markDone(item, 'review');
  assert.equal(nextStep(item), 'merge');
  assert.doesNotThrow(() => assertCanStart(item, 'merge'));
});

test('a failed review does not open the next step', () => {
  const item = newItem('pr-1', 'review-only', SHA);
  markFailed(item, 'review');
  assert.throws(() => markDone(item, 'merge'), /review is not done/);
});

test('a new commit invalidates every step done on the old one', () => {
  const item = newItem('pr-1', 'review-only', SHA);
  markDone(item, 'review');
  moveToCommit(item, SHA2);
  assert.deepEqual(remainingSteps(item), ['review', 'merge']);
  assert.throws(() => assertCanStart(item, 'merge'), /review is not done for commit bbbbbbb/);
  assert.equal(item.history.at(-1).status, 'invalidated');
});

test('steps not on the path are refused', () => {
  const item = newItem('pr-1', 'review-only', SHA);
  assert.throws(() => assertCanStart(item, 'spec'), /not on the review-only path/);
  assert.throws(() => newItem('x', 'nope', SHA), /unknown path/);
});

test('on the full path, build waits for idea and spec', () => {
  const item = newItem('w', 'full', SHA);
  assert.throws(() => assertCanStart(item, 'build'), /idea is not done/);
  markDone(item, 'idea');
  assert.throws(() => assertCanStart(item, 'build'), /spec is not done/);
  markDone(item, 'spec');
  assert.doesNotThrow(() => assertCanStart(item, 'build'));
});

test('reconcile rebuilds the cache from what GitHub says', () => {
  const item = newItem('pr-1', 'review-only', SHA);
  reconcile(item, { headSha: SHA2, verdict: { headSha: SHA2, decision: 'ship' }, merged: false });
  assert.equal(item.sha, SHA2);
  assert.equal(item.steps.review.status, 'done');
  assert.equal(nextStep(item), 'merge');
  reconcile(item, { headSha: SHA2, verdict: null, merged: true });
  assert.equal(nextStep(item), null);
});

test('reconcile ignores a verdict for an older commit', () => {
  const item = newItem('pr-1', 'review-only', SHA);
  reconcile(item, { headSha: SHA2, verdict: { headSha: SHA, decision: 'ship' } });
  assert.equal(nextStep(item), 'review');
});

test('state saves atomically and loads back', () => {
  const root = mkdtempSync(join(tmpdir(), 'sureship-state-'));
  assert.equal(loadItem(root, 'pr-9'), null);
  const item = newItem('pr-9', 'review-only', SHA);
  markDone(item, 'review');
  saveItem(root, item);
  assert.deepEqual(loadItem(root, 'pr-9'), item);
  assert.deepEqual(readdirSync(join(root, '.sureship/state')), ['pr-9.json']);
});
