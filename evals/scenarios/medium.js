// The medium project (a generated Node and TypeScript order service): onboarding, then a bug
// investigated from evidence and handed to a fix in the payments folder. The report first holds
// a pasted secret, which the investigation check refuses. The fix first touches a production
// settings file the house rules put off-limits, which the reviewer refuses. Payments is a
// sensitive path, so the merge then waits for a person who can write to the repository.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { generate, RETRY, RETRY_FILE } from '../projects/medium.js';
import { BY } from '../lib/harness.js';
import { onboard, reviewRound, mergePinned, statusOf } from '../lib/steps.js';

const SLUG = 'charged-twice';
const FIX = 'fix-double-charge';

/**
 * The reviewer rule for the Off-limits house rule: any change to a path the section names in
 * backticks is a blocker. The product doesn't enforce Off-limits itself; the reviewer reads it.
 */
export function offLimitsRule(rulesText) {
  const section = /^## Off-limits\s*\n([\s\S]*?)(?=^## )/m.exec(rulesText)?.[1] || '';
  const paths = [...section.matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter((p) => !p.startsWith('.') && p.includes('/'));
  const esc = (p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    id: 'off-limits',
    files: paths.length ? new RegExp(`^(?:${paths.map(esc).join('|')})$`) : /^$/,
    changed: true,
    paths,
    finding: {
      severity: 'blocker',
      title: 'The change edits a file the house rules put off-limits',
      problem: 'The Off-limits section says agents never change this file; production settings are changed by the people who run production.',
      repro: 'git diff origin/main -- config/production.json',
      fix: 'Drop the change to this file; ask the people who run production if the setting must change.',
      tags: ['off-limits'],
    },
  };
}

// A connection URL with a password, as it would be pasted from a log. Built here at run time,
// so no file holds a secret-looking string.
const pastedUrl = () => ['postgres', '://', 'app', ':', 'hun', 'ter', '22', '@db/payments'].join('');

function report({ source }) {
  const s = {
    Symptom: 'Some buyers are charged twice for one order, since the 12 December release.',
    'Evidence asked for': [
      '- R1: the order service log lines for order 1234 at the time of the payment',
      '  How: `grep "order=1234" /var/log/orders.log`',
      "- R2: the payment provider's list of charges for order 1234",
      '  How: the provider dashboard, Payments, filter by order 1234',
    ].join('\n'),
    Evidence: [
      '- E1: two "charge sent" lines for order 1234, 30 ms apart, one request id',
      '  From: R1',
      `  Source: orders.log, 12 Dec 14:03, lines the developer pasted (${source})`,
      '  Kind: reported',
      '- E2: two charges at the provider, both succeeded',
      '  From: R2',
      '  Source: provider dashboard, given by the developer',
      '  Kind: reported',
      '- E3: the retry waits 30 ms per attempt, while the provider call times out after 2000 ms',
      `  Source: ${RETRY_FILE}:5, read in the code`,
      '  Kind: observed',
    ].join('\n'),
    Hypotheses: [
      '- H1: the buyer pressed Pay twice',
      '  Status: ruled out',
      '  Evidence: E1 (one request id for both lines)',
      '- H2: the retry fires before the first call times out',
      '  Status: confirmed',
      '  Evidence: E1, E2, E3',
    ].join('\n'),
    'Root cause': ['Cause: the charge is retried after 30 ms while the first call can still succeed, so both calls go through.', 'Evidence: E1, E3', `Code: ${RETRY_FILE}:5`].join('\n'),
    'Hand-off': ['To: fix', 'Why: one delay value and a test; no decision needed.'].join('\n'),
  };
  return ['---', 'status: open', '---', '', '# Charged twice', '', ...Object.entries(s).flatMap(([k, v]) => [`## ${k}`, '', v, ''])].join('\n');
}

const RETRY_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retryIsSafe } from '../src/payments/retry.js';

test('a charge is never retried while the first call can still succeed', () => {
  assert.equal(retryIsSafe(1), true);
});
`;

// the team's rule file from before Sureship, with a code block that never closes
const EXISTING_RULES = `# Rules for this project

## Rules

- Money is kept in minor units (cents) as integers. A float on an amount is a blocker. See src/lib/money.ts.

\`\`\`ts
const total: number = toMinor(order.amount);
`;

export async function scenario(w) {
  const { files } = generate(w.root);
  w.write(w.root, '.sureship/rules.md', EXISTING_RULES);
  w.expect('harness', 'the medium project is generated with about a hundred files', files >= 90 && files <= 130, `${files} files`);
  await w.startGitHub();
  await onboard(w, {
    expect: {
      stacks: ['node (npm)'],
      gates: ['npm run typecheck', 'npm run build', 'npm test'],
      rules: [/Languages: TypeScript/, /Database: PostgreSQL \(pg\)/, /Frameworks: Fastify/, /Runs on: Docker/, /CI: GitHub Actions/, /Node 22 \(from \.nvmrc\)/, /Numbered SQL files in migrations\//, /\.ts files: kebab-case/],
    },
    fill: [
      [/- Track: \(to fill in\)/, '- Track: Standard (team product)'],
      [/\(to fill in\): anything else Sureship/, "- `config/production.json`: production settings; the people who run production change them."],
    ],
    // a person keeps the gate that runs here: nothing is installed, so tsc isn't there
    gates: [{ name: 'test', run: 'npm test' }],
    beforeInit: async () => {
      await w.cli('onboarding', 'init refuses to add the house rules to a rule file with an unclosed code block', ['init', '--from-code'], { code: 1, match: /never closes/ });
      w.expect('onboarding', 'the refused init wrote no settings', !existsSync(join(w.root, '.sureship', 'config.json')), existsSync(join(w.root, '.sureship', 'config.json')) ? '.sureship/config.json was written' : 'nothing written');
      w.write(w.root, '.sureship/rules.md', EXISTING_RULES + '```\n'); // a person closes the block
    },
  });

  w.expect('onboarding', "init keeps the team's own rule, below the house rules it drafted", /Money is kept in minor units/.test(w.read(w.root, '.sureship/rules.md')) && /## Off-limits/.test(w.read(w.root, '.sureship/rules.md')), 'both in .sureship/rules.md');

  // ---- investigate ---------------------------------------------------------------------
  const I = 'investigate';
  await w.cli(I, 'investigate start makes a blank report', ['investigate', 'start', SLUG, '--title', 'Some buyers are charged twice'], { code: 0, match: /started \.sureship\/investigations\/charged-twice\.md/, must: true });
  const file = `.sureship/investigations/${SLUG}.md`;
  await w.cli(I, 'investigate start refuses a name that is taken', ['investigate', 'start', SLUG, '--title', 'Again'], { code: 1, match: /already exists/ });
  w.write(w.root, file, report({ source: `DATABASE_URL=${pastedUrl()}` }));
  await w.cli(I, 'investigate check refuses a report that holds a pasted secret', ['investigate', 'check', SLUG], { code: 1, match: /looks like a secret.*line \d+ \(Evidence\)/ });
  await w.cli(I, 'investigate done refuses to mark the root cause found while the report holds a secret', ['investigate', 'done', SLUG], { code: 1, match: /isn't proven yet/ });
  await w.cli(I, 'investigate hand refuses a report not marked found', ['investigate', 'hand', SLUG, '--to', 'fix', '--name', FIX], { code: 1, match: /isn't found yet/ });
  w.write(w.root, file, report({ source: 'DATABASE_URL=[redacted]' }));
  await w.cli(I, 'investigate check passes once the secret is redacted', ['investigate', 'check', SLUG], { code: 0, match: /is ready/ });
  await w.cli(I, 'investigate done marks the root cause found', ['investigate', 'done', SLUG], { code: 0, match: /is found \(status: found\)/ });
  await w.cli(I, 'investigate hand refuses a report that is not committed', ['investigate', 'hand', SLUG, '--to', 'fix', '--name', FIX], { code: 1, match: /isn't committed as it is/ });
  const reportCommit = w.commitAll(w.root, 'Investigation: charged twice');
  w.git(w.root, 'push', '-q', 'origin', 'main');
  await w.cli(I, 'investigate hand refuses a spec when the report says fix', ['investigate', 'hand', SLUG, '--to', 'spec'], { code: 1, match: /Hand-off section says To: fix/ });
  await w.cli(I, 'investigate hand starts the fix from the found report', ['investigate', 'hand', SLUG, '--to', 'fix', '--name', FIX], { code: 0, match: /handed "charged-twice" to the fix "fix-double-charge"/, must: true });

  // ---- the fix, with a planted off-limits change ---------------------------------------
  const S = 'fix #1';
  const wt = `${w.root}/.sureship/worktrees/${FIX}`;
  w.expect(S, 'the fix branch carries the report, marked handed', /status:\s*handed/.test(w.read(wt, file)), w.read(wt, file).split('\n').slice(0, 4).join(' | '));
  w.write(wt, RETRY_FILE, RETRY(2500));
  w.write(wt, 'test/payments-retry.test.ts', RETRY_TEST);
  const prod = JSON.parse(w.read(wt, 'config/production.json'));
  prod.payments.retryDelayMs = 2500;
  w.write(wt, 'config/production.json', JSON.stringify(prod, null, 2) + '\n');
  w.commitAll(wt, 'Retry a charge only after the first call timed out');
  await w.cli(S, 'fix open opens #1 for the payments fix', ['fix', 'open', FIX], { cwd: wt, must: true, match: /pull request #1 is open/ });

  const offLimits = offLimitsRule(w.read(w.root, '.sureship/rules.md'));
  w.expect(S, "the reviewer reads the Off-limits paths from the confirmed house rules", offLimits.paths.includes('config/production.json'), `paths: ${offLimits.paths.join(', ') || 'none'}`, { by: BY.harness });
  await reviewRound(w, S, { cwd: wt, number: 1, rules: [offLimits], decision: 'changes' });
  await w.checkIs(S, 'the check is red while the review has a blocker on an off-limits file', 1, 'failure', /asked for changes: 1 blocker/);
  await w.cli(S, 'merge refuses while the review asks for changes', ['merge', '1'], { code: 2, match: /asked for changes/ });

  // the off-limits change dropped
  w.git(wt, 'checkout', 'origin/main', '--', 'config/production.json');
  w.commitAll(wt, 'Leave the production settings alone');
  w.git(wt, 'push', '-q');
  let round = await reviewRound(w, S, { cwd: wt, number: 1, rules: [offLimits], decision: 'ship' });
  const head = round.verdict.headSha;
  await w.checkIs(S, 'a clean review still leaves the check red: payments is a sensitive path', 1, 'failure', /changes to sensitive paths \(src\/payments\/retry\.ts\) need an approving review from a person/);
  await w.cli(S, 'merge refuses without a person\'s sign-off on the sensitive path', ['merge', '1'], { code: 2, match: /sensitive paths/ });
  // status says the merge waits on a person's approval first, as merge itself would
  await statusOf(w, S, FIX, { cwd: wt, want: { stage: 'merge', waits: /^changes to sensitive paths .*need an approving review from a person.*, then `sureship merge 1`$/ } });

  // someone who can only read the repository approves: it doesn't count
  w.gh.grant('sam', 'read');
  w.gh.addReview(1, { login: 'sam', state: 'APPROVED', commitId: head });
  await w.checkIs(S, "an approval from someone who can't write to the repository doesn't count", 1, 'failure', /an approval from sam doesn/);
  // an approval on an older commit doesn't count either
  w.gh.grant('ana', 'write');
  const older = w.git(wt, 'rev-parse', 'HEAD~1');
  w.gh.addReview(1, { login: 'ana', state: 'APPROVED', commitId: older });
  await w.checkIs(S, 'an approval on an older commit does not count', 1, 'failure', /sensitive paths/);
  // a person with write access approves the reviewed head (a person, in GitHub's review UI)
  w.gh.addReview(1, { login: 'ana', state: 'APPROVED', commitId: head });
  w.expect(S, 'a person who can write approves the reviewed commit (stood in for in the fake GitHub)', true, `ana approved ${head.slice(0, 7)}`, { by: BY.person });
  await w.checkIs(S, 'the check is green once a writer approved the reviewed commit', 1, 'success', /Reviewed and every required gate passed/);
  const merged = await mergePinned(w, S, 1, head);
  w.syncMain();
  w.expect(S, 'the merged report on main is marked handed to the fix', /status:\s*handed/.test(w.read(w.root, file)), w.read(w.root, file).split('\n').slice(0, 4).join(' | '));
  await statusOf(w, S, FIX, { want: { stage: 'done' } });

  // ---- deploy, retro, doctor -------------------------------------------------------------
  const D = 'deploy';
  await w.cli(D, 'verify-deploy accepts the commit #1 merged as', ['verify-deploy', merged, '--branch', 'main'], { code: 0, match: /may be deployed/ });
  await w.cli(D, 'verify-deploy refuses the investigation commit pushed straight to main', ['verify-deploy', reportCommit, '--branch', 'main'], { code: 1, match: /pushed straight to the branch/ });
  await w.cli(D, 'verify-deploy refuses a commit that is not on the branch', ['verify-deploy', w.git(wt, 'rev-parse', 'HEAD~1'), '--branch', 'main'], { code: 1, match: /is not on main/ });

  const R = 'retro';
  await w.cli(R, "retro turns #1's off-limits finding into a lesson", ['retro', '1'], { code: 0, match: /topic off-limits/ });
  await w.cli(R, 'the lesson applies to the production settings file', ['lessons', 'match', 'config/production.json'], { code: 0, match: /1 of 1 lesson/ });
  // a lesson edited by hand with a broken heading: lessons check and retro refuse until it's fixed
  const area = '.sureship/lessons/config.md';
  const good = w.read(w.root, area);
  w.write(w.root, area, good.replace(/^## \d{4}-\d{2}-\d{2}: /m, '## '));
  await w.cli(R, "lessons check refuses a lesson whose heading has no date", ['lessons', 'check'], { code: 1, match: /lesson heading should be "## YYYY-MM-DD: what went wrong"/ });
  await w.cli(R, "retro refuses while a lesson can't be read", ['retro', '1'], { code: 1, match: /some lessons can't be read/ });
  w.write(w.root, area, good);
  await w.cli(R, 'lessons check passes once the heading is fixed', ['lessons', 'check'], { code: 0, match: /1 lesson/ });
  await w.cli(R, 'retro run again on #1 adds nothing twice', ['retro', '1'], { code: 0, match: /already learned from #1: off-limits/ });
  await w.cli('onboarding', 'doctor still passes at the end', ['doctor'], { code: 0 });
}
