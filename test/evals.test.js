// The evals: Sureship's stage chain driven through the CLI on three generated projects (see
// docs/evals.md). Every expectation of every project must pass, and every command the evals
// drive must be seen both passing and refusing. The three projects run side by side, each in
// its own temp folder with its own fake GitHub, to keep this file near half a minute.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROJECTS, REPORTS, runProject, coverage } from '../evals/run.js';

// a project that takes longer than this has got slow enough to look at
const BUDGET_MS = 90000;

test('the evals pass on all three projects, and every command refuses as well as passes', { concurrency: true, timeout: 300000 }, async (t) => {
  const runs = [];
  await Promise.all(
    PROJECTS.map((name) =>
      t.test(name, async () => {
        const run = await runProject(name);
        runs.push(run);
        const failed = run.results.filter((r) => !r.ok);
        assert.deepEqual(failed.map((r) => `${r.stage}: ${r.what} -- ${r.why}`), [], `${failed.length} of ${run.results.length} expectations failed on ${name}`);
        assert.ok(run.results.length >= 50, `only ${run.results.length} expectations ran on ${name}`);
        assert.ok(run.ms < BUDGET_MS, `${name} took ${(run.ms / 1000).toFixed(1)}s, over the ${BUDGET_MS / 1000}s budget`);
      }),
    ),
  );
  assert.equal(runs.length, PROJECTS.length);
  const missing = coverage(runs).filter((c) => !REPORTS.includes(c.command) && (!c.passes || !c.refusals));
  assert.deepEqual(missing.map((c) => `${c.command}: ${c.passes} passes, ${c.refusals} refusals`), []);
  for (const stage of ['sureship init', 'sureship rules check', 'sureship fix open', 'sureship investigate check', 'sureship concept ready', 'sureship spec check', 'sureship claims check', 'sureship build start', 'sureship drift', 'sureship review submit', 'sureship merge', 'sureship retro', 'sureship doctor', 'sureship verify-deploy', 'the sureship/verdict check']) {
    assert.ok(coverage(runs).some((c) => c.command === stage), `the evals never ran ${stage}`);
  }
});
