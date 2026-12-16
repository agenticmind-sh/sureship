#!/usr/bin/env node
// `node evals/run.js [small|medium|large|all] [--json]`: drive Sureship's real stage chain on
// three projects of different sizes, each made fresh in a temp folder, against a fake GitHub on
// 127.0.0.1 and a scripted reviewer. Prints one line per expectation, the time each project took
// and a total; exits 1 when any expectation fails. --json prints the same as JSON instead.

import { pathToFileURL } from 'node:url';
import { World } from './lib/harness.js';

export const PROJECTS = Object.freeze(['small', 'medium', 'large']);

/** Run one project's scenario in a world of its own. Returns { project, ms, results, slowest }. */
export async function runProject(name, { keep = false } = {}) {
  if (!PROJECTS.includes(name)) throw new Error(`no eval project "${name}": use ${PROJECTS.join(', ')} or all`);
  const { scenario } = await import(`./scenarios/${name}.js`);
  const world = new World(name, { keep });
  return world.run(scenario);
}

export async function runEvals(names, opts = {}) {
  const runs = [];
  for (const n of names) runs.push(await runProject(n, opts));
  const results = runs.flatMap((r) => r.results);
  return { ok: results.every((r) => r.ok), passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, runs };
}

// commands that only report, so there is nothing for them to refuse
export const REPORTS = Object.freeze(['sureship status', 'sureship lessons match']);

/**
 * For each command the evals drive, across every project run: how many expectations saw it pass
 * and how many saw it refuse. Returns [{ command, passes, refusals }], sorted by command.
 */
export function coverage(runs) {
  const by = new Map();
  for (const r of runs.flatMap((x) => x.results)) {
    if (!r.command) continue;
    const c = by.get(r.command) || { command: r.command, passes: 0, refusals: 0 };
    if (r.refusal) c.refusals += 1;
    else c.passes += 1;
    by.set(r.command, c);
  }
  return [...by.values()].sort((a, b) => a.command.localeCompare(b.command));
}

const BY_LABEL = { person: ' [stands in for the person]', github: ' [GitHub]', harness: ' [harness]', cli: '' };

export function render(report) {
  const lines = [];
  for (const run of report.runs) {
    lines.push(`== ${run.project} ==`);
    for (const r of run.results) lines.push(`${r.ok ? 'pass' : 'FAIL'}  ${run.project}  ${r.stage}: ${r.what}${BY_LABEL[r.by] ?? ''}${r.why ? ` -- ${r.why}` : ''}`);
    const failed = run.results.filter((r) => !r.ok).length;
    lines.push(`${run.project}: ${run.results.length - failed} passed, ${failed} failed in ${(run.ms / 1000).toFixed(1)}s (slowest: ${run.slowest.map((s) => `${s.cmd} ${(s.ms / 1000).toFixed(1)}s`).join('; ')})`, '');
  }
  const cov = coverage(report.runs);
  lines.push('commands (passes / refusals):', ...cov.map((c) => `  ${c.command}: ${c.passes} / ${c.refusals}${!c.refusals && !REPORTS.includes(c.command) ? '  (no refusal)' : ''}`), '');
  const ms = report.runs.reduce((n, r) => n + r.ms, 0);
  lines.push(`total: ${report.passed} passed, ${report.failed} failed in ${(ms / 1000).toFixed(1)}s (${report.runs.map((r) => `${r.project} ${(r.ms / 1000).toFixed(1)}s`).join(', ')})`);
  return lines.join('\n');
}

async function main(argv) {
  const json = argv.includes('--json');
  const keep = argv.includes('--keep');
  const named = argv.filter((a) => !a.startsWith('--'));
  if (named.length > 1) throw new Error('name one project, or all');
  const which = named[0] ?? 'all';
  const names = which === 'all' ? [...PROJECTS] : [which];
  const report = await runEvals(names, { keep });
  console.log(json ? JSON.stringify(report, null, 2) : render(report));
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`evals: ${e.message}`);
      process.exit(1);
    },
  );
}
