// The scripted reviewer: it stands in for the model reviewer. It reads the context that
// `sureship review prepare` wrote and the diff at the pull request's head, applies a fixed list of
// rules (each a planted mistake the eval knows about), and writes a verdict file for
// `sureship review submit`, which checks, signs and posts it exactly as it does a real review.
//
// It finds only what its rules describe. It never looks at the gates: whether they passed is the
// check's business, not the reviewer's.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A rule: { id, files: RegExp, added: RegExp, finding: { severity, title, problem, repro, fix, tags } }.
 * It fires on the first added line, in a changed file matching `files`, that matches `added`;
 * or, with `changed: true`, on any change to a file matching `files`.
 */
export function scriptedReview(world, { cwd, number, rules = [], verification = 'pass' }) {
  const context = JSON.parse(readFileSync(join(cwd, '.sureship', 'state', `pr-${number}.context.json`), 'utf8'));
  const base = world.git(cwd, 'merge-base', `origin/${context.baseRef}`, context.headSha);
  const findings = [];
  for (const rule of rules) {
    for (const file of context.files) {
      if (!rule.files.test(file)) continue;
      const hit = rule.changed ? { line: firstChangedLine(world, cwd, base, context.headSha, file) } : addedLine(world, cwd, base, context.headSha, file, rule.added);
      if (!hit) continue;
      findings.push({ id: `F${findings.length + 1}`, file, line: hit.line, ...rule.finding });
      break;
    }
  }
  const blocking = findings.some((f) => f.severity === 'blocker' || f.severity === 'major');
  const verdict = {
    schema: 'sureship/verdict@1',
    pr: number,
    headSha: context.headSha,
    baseRef: context.baseRef,
    decision: blocking ? 'changes' : 'ship',
    summary: blocking ? `The scripted reviewer found ${findings.length} planted problem${findings.length === 1 ? '' : 's'}.` : 'The scripted reviewer found none of the planted problems.',
    risk: blocking ? 'medium' : 'low',
    securityPass: { status: 'ran', note: 'scripted: the eval reviewer checks only its planted rules' },
    findings,
    reviewer: { kind: 'agent', name: 'Sureship eval scripted reviewer', freshContext: true },
  };
  if (context.spec) verdict.verification = context.spec.rows.map((r) => ({ id: r.id, result: verification, note: `scripted: ${r.id} ${verification === 'pass' ? 'holds' : 'fails'} in the eval` }));
  const file = join(cwd, '.sureship', 'state', `pr-${number}.verdict.json`);
  writeFileSync(file, JSON.stringify(verdict, null, 2) + '\n');
  return { verdict, file, context };
}

/** The first added line in `file` between two commits that matches `re`, as { line }, or null. */
function addedLine(world, cwd, base, head, file, re) {
  const diff = world.git(cwd, 'diff', '-U0', '--no-color', base, head, '--', file);
  let line = 0;
  for (const l of diff.split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) {
      line = Number(h[1]);
      continue;
    }
    if (l.startsWith('+++')) continue;
    if (l.startsWith('+')) {
      if (re.test(l.slice(1))) return { line: Math.max(line, 1) };
      line += 1;
    }
  }
  return null;
}

function firstChangedLine(world, cwd, base, head, file) {
  const diff = world.git(cwd, 'diff', '-U0', '--no-color', base, head, '--', file);
  const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/m.exec(diff);
  return h ? Math.max(Number(h[1]), 1) : diff ? 1 : null;
}
