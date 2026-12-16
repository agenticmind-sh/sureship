// `sureship drift <pr>`: the drift check. For a pull request built from a spec, every changed
// file must be on a task's `Path:` line, and every path the spec names must still be there.
// Each miss is a finding; the review carries them and the sureship/verdict check fails on them.

import { driftOfPull } from '../drift.js';

export async function runDrift(gh, number) {
  const pr = await gh.getPR(number);
  const files = await gh.listFiles(number);
  const { spec, findings, problems, signoff, notes } = await driftOfPull(gh, pr, files, { findBase: true, tip: pr.baseRef });
  return {
    schema: 'sureship/drift@1',
    pr: number,
    headSha: pr.headSha,
    spec: spec && { slug: spec.slug, file: spec.file, rows: spec.rows, paths: spec.paths, gateFiles: spec.gateFiles || [], phase: spec.phase ?? null, signoffs: spec.signoffs || [] },
    findings,
    problems,
    signoff,
    notes,
  };
}

export function renderDrift(r) {
  const at = r.headSha.slice(0, 7);
  const lines = [];
  if (!r.spec) lines.push(`sureship drift #${r.pr}: not built from a spec, so there is nothing to compare (at ${at}).`);
  else if (!r.findings.length && !r.problems.length) {
    lines.push(`sureship drift #${r.pr}: no drift. Every changed file is named in ${r.spec.phase ? `${r.spec.phase} of ` : ''}${r.spec.file}, and every path it names is there (at ${at}).`);
  } else {
    lines.push(`sureship drift #${r.pr}: ${r.findings.length} finding${r.findings.length === 1 ? '' : 's'} against ${r.spec.file ?? `"${r.spec.slug}"`} (at ${at}).`);
    for (const p of r.problems) lines.push(`  - ${p}`);
    for (const f of r.findings) lines.push(`  ${f.id}. ${f.title}. ${f.fix}`);
  }
  for (const s of r.signoff) lines.push(`  A person must approve: ${s}.`);
  for (const n of r.notes) lines.push(`  Note: ${n}.`);
  return lines.join('\n');
}
