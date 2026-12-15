import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PATHS, STAGES, syncBuild, newItem, nextStep, remainingSteps, assertCanStart, markDone, markFailed, moveToCommit, reconcile, saveItem, loadItem } from '../src/state.js';
import { SHA, SHA2, confirmedRules } from './helpers.js';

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

// Files for the file stages, with digests that tests can change to mimic an edit.
function files(over = {}) {
  const map = { '.sureship/work/w/concept.md': 'sha256:' + '1'.repeat(64), '.sureship/work/w/spec.md': 'sha256:' + '2'.repeat(64), '.sureship/releases/r/qa.md': 'sha256:' + '3'.repeat(64), ...over };
  return { map, ctx: { digestOf: (rel) => map[rel] ?? null, rulesText: confirmedRules(), confirmed: () => ({ ok: true }) } };
}
const FILE_OF = { idea: '.sureship/work/w/concept.md', spec: '.sureship/work/w/spec.md', qa: '.sureship/releases/r/qa.md' };

/** Complete `step` on `item` the way its stage proves it. */
function complete(item, step, ctx) {
  if (FILE_OF[step]) return markDone(item, step, { file: FILE_OF[step] }, ctx);
  if (step === 'build' && !item.pr) item.pr = 12;
  return markDone(item, step, {}, ctx);
}

test('the chain is fixed, and every path keeps its order', () => {
  assert.deepEqual(STAGES, ['idea', 'spec', 'build', 'review', 'merge', 'qa']);
  for (const [name, steps] of Object.entries(PATHS)) {
    const idx = steps.map((s) => STAGES.indexOf(s));
    assert.ok(idx.every((i) => i >= 0), `${name} uses only known stages`);
    assert.deepEqual(idx, [...idx].sort((a, b) => a - b), `${name} keeps the chain order`);
  }
});

test('on every path, every stage refuses to start while any earlier stage is missing', () => {
  for (const [path, steps] of Object.entries(PATHS)) {
    steps.forEach((step, i) => {
      for (let missing = 0; missing < i; missing++) {
        const { ctx } = files();
        const item = newItem('w', path, SHA);
        for (const s of steps.slice(0, i)) complete(item, s, ctx);
        delete item.steps[steps[missing]]; // every earlier stage done except this one
        assert.throws(
          () => assertCanStart(item, step, ctx),
          new RegExp(`cannot start ${step}: ${steps[missing]} is not done`),
          `${path}: ${step} without ${steps[missing]}`,
        );
      }
      // and with every earlier stage done, it may start
      const { ctx } = files();
      const item = newItem('w', path, SHA);
      for (const s of steps.slice(0, i)) complete(item, s, ctx);
      assert.doesNotThrow(() => assertCanStart(item, step, ctx), `${path}: ${step} after the earlier stages`);
    });
  }
});

test('on the full path, build waits for idea and spec, and stages outside the path are refused', () => {
  const { ctx } = files();
  const item = newItem('w', 'full', SHA, { pr: 12 });
  assert.throws(() => assertCanStart(item, 'build', ctx), /idea is not done/);
  markDone(item, 'idea', { file: '.sureship/work/w/concept.md' }, ctx);
  assert.throws(() => assertCanStart(item, 'build', ctx), /spec is not done/);
  markDone(item, 'spec', { file: '.sureship/work/w/spec.md' }, ctx);
  assert.doesNotThrow(() => assertCanStart(item, 'build', ctx));
  assert.throws(() => assertCanStart(newItem('x', 'review-qa', SHA), 'idea'), /not on the review-qa path/);
});

test('a file stage is done only with its file, and undone when the file changes', () => {
  const { map, ctx } = files();
  const item = newItem('w', 'full', SHA);
  assert.throws(() => markDone(item, 'idea', {}, ctx), /concept\.md passes its check/);
  assert.throws(() => markDone(item, 'idea', { file: '.sureship/work/w/missing.md' }, ctx), /missing/);
  markDone(item, 'idea', { file: '.sureship/work/w/concept.md' }, ctx);
  assert.equal(item.steps.idea.digest, map['.sureship/work/w/concept.md']);
  assert.equal(nextStep(item, ctx), 'spec');

  map['.sureship/work/w/concept.md'] = 'sha256:' + '9'.repeat(64); // someone edits the concept after it passed
  assert.equal(nextStep(item, ctx), 'idea');
  assert.throws(() => assertCanStart(item, 'spec', ctx), /cannot start spec: idea is not done: \.sureship\/work\/w\/concept\.md changed after its check passed/);

  delete map['.sureship/work/w/concept.md'];
  assert.throws(() => assertCanStart(item, 'spec', ctx), /concept\.md is missing/);
});

test('a file stage can not be trusted without a way to read the file', () => {
  const { ctx } = files();
  const item = newItem('w', 'full', SHA);
  markDone(item, 'idea', { file: '.sureship/work/w/concept.md' }, ctx);
  assert.throws(() => assertCanStart(item, 'spec'), /needs the project folder/);
});

test('a new commit undoes review and merge, but not idea, spec or build', () => {
  const { ctx } = files();
  const item = newItem('w', 'full', SHA, { pr: 12 });
  for (const s of ['idea', 'spec', 'build', 'review']) complete(item, s, ctx);
  assert.equal(nextStep(item, ctx), 'merge');
  moveToCommit(item, SHA2);
  assert.deepEqual(remainingSteps(item, ctx), ['review', 'merge', 'qa']);
});

test('build needs a pull request, and the pull request is the build once spec holds', () => {
  const { ctx } = files();
  const item = newItem('w', 'full', null);
  markDone(item, 'idea', { file: '.sureship/work/w/concept.md' }, ctx);
  syncBuild(item, ctx);
  assert.equal(item.steps.build, undefined, 'no build before spec');
  markDone(item, 'spec', { file: '.sureship/work/w/spec.md' }, ctx);
  assert.throws(() => markDone(item, 'build', {}, ctx), /only once the work has a pull request/);
  syncBuild(item, ctx);
  assert.equal(item.steps.build, undefined, 'no pull request yet');
  item.pr = 12;
  syncBuild(item, ctx);
  assert.equal(item.steps.build.status, 'done');
  assert.equal(nextStep(item, ctx), 'review');
  assert.throws(() => markDone(item, 'review', {}, ctx), /needs a commit/);
});

test('reconcile marks build from the pull request on the full path, only in order', () => {
  const { ctx } = files();
  const item = newItem('w', 'full', null);
  reconcile(item, { pr: 12, headSha: SHA, verdict: null, merged: false }, ctx);
  assert.equal(item.steps.build, undefined);
  assert.equal(nextStep(item, ctx), 'idea');
});

test('reconcile reads a merge as done on the merged commit', () => {
  const item = newItem('pr-3', 'review-only', SHA);
  reconcile(item, { headSha: SHA, verdict: { headSha: SHA, decision: 'ship' }, merged: true });
  assert.equal(nextStep(item), null);
});

test('a cache that is not valid is refused with a way out', () => {
  const root = mkdtempSync(join(tmpdir(), 'sureship-state-bad-'));
  mkdirSync(join(root, '.sureship/state'), { recursive: true });
  writeFileSync(join(root, '.sureship/state/pr-1.json'), '{nope');
  assert.throws(() => loadItem(root, 'pr-1'), /only a cache: delete it/);
  writeFileSync(join(root, '.sureship/state/pr-2.json'), JSON.stringify({ schema: 'sureship/state@1', id: 'pr-2', path: 'sideways', steps: {}, history: [] }));
  assert.throws(() => loadItem(root, 'pr-2'), /path: must be one of/);
});

test('a cache from 0.1 loads, with its pull request read from the id', () => {
  const root = mkdtempSync(join(tmpdir(), 'sureship-state-old-'));
  mkdirSync(join(root, '.sureship/state'), { recursive: true });
  writeFileSync(join(root, '.sureship/state/pr-4.json'), JSON.stringify({ schema: 'sureship/state@1', id: 'pr-4', path: 'review-only', sha: SHA, steps: { review: { status: 'done', sha: SHA, at: 'x' } }, history: [] }));
  const item = loadItem(root, 'pr-4');
  assert.equal(item.pr, 4);
  assert.equal(nextStep(item), 'merge');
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

test('idea refuses to start until the house rules are filled in and confirmed', () => {
  const { ctx } = files();
  const item = newItem('w', 'full', SHA);
  const unconfirmed = confirmedRules().replace(/^Confirmed by .*$/m, 'Not confirmed yet.');
  assert.throws(() => assertCanStart(item, 'idea', { ...ctx, rulesText: unconfirmed }), /cannot start idea: the house rules in \.sureship\/rules\.md are not ready: not confirmed/);
  assert.throws(() => markDone(item, 'idea', { file: FILE_OF.idea }, { ...ctx, rulesText: null }), /rules\.md is missing/);
  assert.throws(() => assertCanStart(item, 'idea', { ...ctx, rulesText: confirmedRules().replace('PostgreSQL', 'SQLite') }), /changed after Ana confirmed them/);
  assert.throws(() => assertCanStart(item, 'idea'), /needs the project folder to read the house rules/);
  assert.doesNotThrow(() => assertCanStart(item, 'idea', ctx));
});
