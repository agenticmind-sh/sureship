// The large project (a generated pnpm workspace of a few thousand files): onboarding, then a
// feature on the full path. A teammate's open pull request already claims the next migration
// number, so the claims check refuses until the spec takes another. The build first changes a
// file the spec doesn't name, which the drift check turns into a major finding that a "ship"
// verdict can't hide. The migration is a sensitive path, so the merge waits for a person.

import { generate } from '../projects/large.js';
import { BY, answers } from '../lib/harness.js';
import { onboard, reviewRound, mergePinned, statusOf } from '../lib/steps.js';
import { runConceptConfirm } from '../../src/commands/concept.js';
import { SPEC_SECTION_NAMES } from '../../src/spec.js';

const SLUG = 'refund-export';
const PERSON = 'Ana Reviewer';
// a generous limit for one command on a project of this size
const STEP_LIMIT_MS = 30000;

const CONCEPT = `---
status: exploring
---

# Export refunds

## Problem

Finance can't get the month's refunds out of the shop: they copy them from the admin by hand.

## What exists

packages/billing/src/refunds.js works out what is left to refund; nothing lists refunds.

## Options

1. A CSV export in the billing package, kept in a new table.
2. A report in the admin app.

## Decisions

1. A CSV export in the billing package, with a table that records each export.

## Invariants

- I1: An export never lists a refund twice. Gate: node scripts/run-tests.mjs
- I2: An export holds only refunds of the month asked for. Gate: node scripts/run-tests.mjs

## Questions ledger

- Who runs the export? Answer: finance, once a month.

## Traps

Refunds made at midnight UTC on the first of the month.

## Breakdown

1. The export function and its test.
2. The table that records each export.

## Parked

- An export from the admin app.
`;

const sections = (anchor, migration) => ({
  'Anchor commit': anchor,
  Objective: "Let finance export a month's refunds as CSV.",
  'Code checks': `- Exists: packages/billing/src/refunds.js has refundable(); nothing lists refunds.
- Safe to add: nothing else reads the billing package's index beyond its exports.
- Fits the architecture: one module per billing concern, exported from src/index.js.
- Still undecided: None.`,
  'Non-negotiables': 'A refund appears in one export at most.',
  Tasks: `1. The export.
   Path: packages/billing/src/index.js, new packages/billing/src/refund-export.js, new packages/billing/test/refund-export.test.js
   Gate: node scripts/run-tests.mjs (I1)
2. The export table.
   Path: new db/migrations/${migration}_refund_exports.sql
   Gate: node scripts/run-tests.mjs (I2)`,
  Verification: `| Id | What is checked | How |
|----|-----------------|-----|
| V1 | A refund is listed once | test "lists each refund once" |
| V2 | Only the month asked for | test "keeps to the month" |`,
  'Review guidance': 'The month boundary.',
  'Out of scope': 'The admin app.',
  Claims: `- Migration: ${migration}\n- File: packages/billing/src/refund-export.js`,
});

function specText(title, s) {
  return `# ${title}: spec\n\n${SPEC_SECTION_NAMES.filter((n) => s[n] != null).map((n) => `## ${n}\n\n${s[n]}\n`).join('\n')}`;
}

const EXPORT = `/** The refunds of one month (YYYY-MM) as CSV, each refund once. */
export function refundExport(refunds, month) {
  const seen = new Set();
  const rows = ['id,day,amount_minor'];
  for (const r of refunds) {
    if (!r.at.startsWith(month) || seen.has(r.id)) continue;
    seen.add(r.id);
    rows.push(\`\${r.id},\${r.at.slice(0, 10)},\${r.amountMinor}\`);
  }
  return rows.join('\\n') + '\\n';
}
`;

const EXPORT_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refundExport } from '../src/refund-export.js';

const refunds = [
  { id: 'r1', at: '2026-11-30T23:59:59Z', amountMinor: 100 },
  { id: 'r2', at: '2026-12-01T00:00:00Z', amountMinor: 250 },
  { id: 'r2', at: '2026-12-01T00:00:00Z', amountMinor: 250 },
];

test('lists each refund once', () => {
  assert.equal(refundExport(refunds, '2026-12').split('\\n').filter((l) => l.startsWith('r2')).length, 1);
});

test('keeps to the month', () => {
  assert.equal(refundExport(refunds, '2026-12'), 'id,day,amount_minor\\nr2,2026-12-01,250\\n');
});
`;

export async function scenario(w) {
  const { files } = generate(w.root);
  w.expect('harness', 'the large project is generated with several thousand files', files >= 3000, `${files} files`);
  await w.startGitHub();
  await onboard(w, {
    expect: {
      stacks: ['node (pnpm)'],
      gates: ['pnpm test'],
      rules: [/Languages: TypeScript \(\d+ files\), Go \(\d+ files\)/, /Numbered SQL files in db\/migrations\/.*106 so far/, /\.go files: snake_case/, /\.tsx files: kebab-case/, /CI: GitHub Actions/],
    },
    fill: [
      [/- Runs on: \(to fill in\)/, '- Runs on: Kubernetes; the apps as Node containers, billing-go as its own service.'],
      [/- Track: \(to fill in\)/, '- Track: Program (large system)'],
      [/\(to fill in\): anything else Sureship/, '- `services/billing-go/internal/ledger/`: the ledger; the payments team changes it.'],
    ],
    // a person checks the gates: pnpm isn't installed here, the root test script runs every package's tests
    gates: [{ name: 'test', run: 'node scripts/run-tests.mjs' }],
  });

  // ---- a teammate's open pull request, claiming the next migration -------------------------
  const T = 'claims';
  w.git(w.root, 'checkout', '-q', '-b', 'sureship/report-cache');
  w.write(w.root, '.sureship/work/report-cache/spec.md', specText('Cache the daily report', { ...sections('0000000', '0107'), Claims: '- Migration: 0107\n- Port: 9300' }));
  w.commitAll(w.root, 'Spec: cache the daily report');
  w.git(w.root, 'push', '-q', 'origin', 'sureship/report-cache');
  w.git(w.root, 'checkout', '-q', 'main');
  const theirs = w.gh.openPull({ title: 'Cache the daily report', head: 'sureship/report-cache', base: 'main', author: 'sam' });
  w.expect(T, "a teammate's pull request claiming migration 0107 is open (made by the harness)", theirs.number === 1, `#${theirs.number} by sam`, { by: BY.harness });

  // ---- idea: the concept ----------------------------------------------------------------
  const I = 'idea';
  await w.cli(I, 'work new makes a work item on the full path', ['work', 'new', SLUG, '--title', 'Export refunds', '--path', 'full'], { code: 0, match: /made "refund-export" on the full path/, must: true });
  const conceptRel = `.sureship/work/${SLUG}/concept.md`;
  await w.cli(I, 'work new refuses a name that is taken', ['work', 'new', SLUG, '--title', 'Export refunds', '--path', 'full'], { code: 1, match: /already exists/ });
  await w.cli(I, 'concept ready refuses the blank concept', ['concept', 'ready', SLUG], { code: 1, match: /is not ready:[\s\S]*Problem: the section is empty/ });
  w.write(w.root, conceptRel, CONCEPT);
  await w.cli(I, 'concept ready passes the filled-in concept', ['concept', 'ready', SLUG], { code: 0 });
  await w.cli(I, '`concept confirm` refuses to run without a person at the terminal', ['concept', 'confirm', SLUG], { code: 1, match: /a person confirms the concept/ });
  await w.cli('spec', 'spec new refuses before a person confirmed the concept', ['spec', 'new', SLUG], { code: 1, match: /confirm/ });
  w.commitAll(w.root, 'Concept: export refunds');
  let confirmed;
  try {
    await runConceptConfirm(w.root, { slug: SLUG, by: PERSON, interactive: true, ask: answers(PERSON, 'yes'), env: w.env, log: () => {} });
    confirmed = { ok: true };
  } catch (e) {
    confirmed = { ok: false, why: e.message };
  }
  w.expect(I, 'a person confirms the concept (runConceptConfirm, standing in for the person at a terminal)', confirmed.ok, confirmed.ok ? `confirmed by ${PERSON}, signed with the reviewer key` : confirmed.why, { by: BY.person, must: true, command: 'sureship concept confirm' });
  w.commitAll(w.root, 'Confirm the concept');
  w.git(w.root, 'push', '-q', 'origin', 'main');
  await statusOf(w, I, SLUG, { want: { stage: 'spec' } });

  // ---- spec and claims ----------------------------------------------------------------------
  const S = 'spec';
  await w.cli(S, 'spec new writes the spec, anchored at the current commit', ['spec', 'new', SLUG], { code: 0, must: true });
  const specRel = `.sureship/work/${SLUG}/spec.md`;
  const anchor = w.git(w.root, 'rev-parse', 'HEAD');
  await w.cli(S, 'spec check refuses the blank spec', ['spec', 'check', SLUG], { code: 1, match: /does not pass:[\s\S]*Objective: the section is empty/ });
  w.write(w.root, specRel, specText('Export refunds', { ...sections(anchor, '0107'), Tasks: sections(anchor, '0107').Tasks.replace('new packages/billing/src/refund-export.js', 'new packages/billing/src/refund-export.js, packages/billing/src/no-such-file.js') }));
  await w.cli(S, "spec check refuses a task path that isn't in the code at the anchor", ['spec', 'check', SLUG], { code: 1, match: /no-such-file\.js/ });
  w.write(w.root, specRel, specText('Export refunds', sections(anchor, '0107')));
  await w.cli(S, 'spec check passes the filled-in spec', ['spec', 'check', SLUG], { code: 0 });
  await w.cli(T, "claims check refuses a migration number the teammate's pull request holds", ['claims', 'check', SLUG], { code: 1, match: /migration 0107 is already claimed by #1/ });
  w.write(w.root, specRel, specText('Export refunds', sections(anchor, '0108')));
  await w.cli(S, 'spec check passes the spec with the next free number', ['spec', 'check', SLUG], { code: 0 });
  await w.cli(T, 'claims check passes once the spec takes 0108', ['claims', 'check', SLUG], { code: 0, match: /no clash/ });

  // ---- build ---------------------------------------------------------------------------------
  const B = 'build';
  await w.cli(B, 'build start refuses while the spec is not committed', ['build', 'start', SLUG], { code: 1, match: /REFUSED[\s\S]*has changes that aren't committed/ });
  w.commitAll(w.root, 'Spec: export refunds');
  w.git(w.root, 'push', '-q', 'origin', 'main');
  await w.cli(B, 'build start makes the branch and worktree once the spec is committed', ['build', 'start', SLUG], { code: 0, must: true });
  const wt = `${w.root}/.sureship/worktrees/${SLUG}`;
  w.write(wt, 'packages/billing/src/refund-export.js', EXPORT);
  w.write(wt, 'packages/billing/test/refund-export.test.js', EXPORT_TEST);
  w.write(wt, 'packages/billing/src/index.js', w.read(wt, 'packages/billing/src/index.js') + "export * from './refund-export.js';\n");
  w.write(wt, 'db/migrations/0108_refund_exports.sql', 'CREATE TABLE refund_exports (id bigserial PRIMARY KEY, month text NOT NULL, made_at timestamptz NOT NULL);\n');
  // the planted drift: a change the spec names nowhere
  const drifted = 'apps/web/src/components/refund/refund-list-002.tsx';
  w.write(wt, drifted, w.read(wt, drifted) + '\nexport const SHOW_EXPORT = true;\n');
  await w.cli(B, 'build open refuses a build that is not committed', ['build', 'open', SLUG], { cwd: wt, code: 1, match: /aren't committed/ });
  w.commitAll(wt, 'Export refunds as CSV');
  await w.cli(B, 'build open opens #2 with the verification table', ['build', 'open', SLUG], { cwd: wt, code: 0, match: /pull request #2 is open/, must: true });
  const body = w.gh.pull(2).body;
  w.expect(B, "#2's body carries the spec's verification table", /\| V1 \|/.test(body) && /\| V2 \|/.test(body), /\| V1 \|/.test(body) ? 'V1 and V2 rows' : body.slice(0, 120));

  // ---- drift ---------------------------------------------------------------------------------
  const D = 'drift';
  await w.cli(D, "drift refuses a change to a file the spec doesn't name", ['drift', '2'], { cwd: wt, code: 1, match: /refund-list-002\.tsx is changed, but the spec doesn't name it/ });
  await reviewRound(w, D, { cwd: wt, number: 2, submit: 1, submitMatch: /decision is "ship" but there are 0 blocker\(s\) and 1 major/ });
  await w.checkIs(D, 'the check is red: no review was posted for the drifted head', 2, 'failure', /no Sureship review/);
  w.git(wt, 'checkout', 'origin/main', '--', drifted);
  w.commitAll(wt, 'Leave the order list alone');
  w.git(wt, 'push', '-q');
  await w.cli(D, 'drift passes once the change keeps to the spec', ['drift', '2'], { cwd: wt, code: 0 });

  // ---- review --------------------------------------------------------------------------------
  const R = 'review';
  await reviewRound(w, R, { cwd: wt, number: 2, verification: 'fail', submit: 1, submitMatch: /decision is "ship" but verification V1, V2 failed/ });
  const round = await reviewRound(w, R, { cwd: wt, number: 2, decision: 'ship' });
  w.expect(R, "the review context for #2 carries the spec's verification rows", (round.context.spec?.rows || []).map((r) => r.id).join(',') === 'V1,V2', (round.context.spec?.rows || []).map((r) => r.id).join(', ') || 'no spec in the context');
  const head = round.verdict.headSha;
  await w.checkIs(R, 'a clean review leaves the check red: the migration and billing are sensitive paths', 2, 'failure', /changes to sensitive paths \(db\/migrations\/0108_refund_exports\.sql, packages\/billing\//);
  await w.cli(R, "merge refuses without a person's sign-off on the migration", ['merge', '2'], { code: 2, match: /sensitive paths/ });
  await statusOf(w, R, SLUG, { cwd: wt, want: { stage: 'merge', waits: /^changes to sensitive paths .*, then `sureship merge 2`$/ } });
  w.gh.grant('ana', 'write');
  w.gh.addReview(2, { login: 'ana', state: 'APPROVED', commitId: head });
  w.expect(R, 'a person who can write approves the reviewed commit (stood in for in the fake GitHub)', true, `ana approved ${head.slice(0, 7)}`, { by: BY.person });
  await w.checkIs(R, 'the check is green once a writer approved', 2, 'success', /Reviewed and every required gate passed/);

  // ---- merge and deploy ----------------------------------------------------------------------
  const M = 'merge';
  const merged = await mergePinned(w, M, 2, head);
  w.syncMain();
  // the full path's last stage, QA, is not in this version: status says so
  await statusOf(w, M, SLUG, { want: { stage: 'qa', waits: /arrives in/ } });
  await w.cli('deploy', 'verify-deploy accepts the commit #2 merged as', ['verify-deploy', merged, '--branch', 'main'], { code: 0, match: /may be deployed/ });
  await w.cli('deploy', 'verify-deploy refuses the spec commit pushed straight to main', ['verify-deploy', w.git(w.root, 'rev-parse', `${merged}~1`), '--branch', 'main'], { code: 1, match: /pushed straight to the branch/ });
  await w.cli('onboarding', 'doctor still passes at the end', ['doctor'], { code: 0 });

  const slowest = [...w.steps].sort((a, b) => b.ms - a.ms)[0];
  w.expect('harness', `every command finishes within ${STEP_LIMIT_MS / 1000} s on ${files} files`, slowest.ms <= STEP_LIMIT_MS, `slowest: ${slowest.cmd} ${(slowest.ms / 1000).toFixed(1)}s`);
}
