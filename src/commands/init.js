// `sureship init`: set up a repo with no questions. It detects the stack and commands,
// writes the settings, a project rule file and the GitHub workflow for the required check,
// and prints exactly what it added. It never overwrites a file without --force.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { detect } from '../detect.js';
import { defaultBranch } from '../git.js';
import { CONFIG_FILE, CHECK_CONTEXT, normalizeConfig } from '../config.js';
import { loadSigningKey } from '../signing.js';

export const ACTION_REF = 'agenticmind-sh/sureship@v0.1';
export const WORKFLOW_FILE = '.github/workflows/sureship.yml';

export function buildConfig({ base, gates, mode = 'enforce', keys = [] }) {
  const cfg = {
    $schema: 'https://agenticmind-sh.github.io/sureship/config.html',
    version: 1,
    mode,
    path: 'review-only',
    baseBranches: [base],
    mergeMethod: 'squash',
    rules: '.sureship/rules.md',
    skip: { allowed: true, label: 'sureship:skip' },
    reviewers: { keys },
    risk: {
      humanSignoff: ['**/migrations/**', '**/{auth,login,session,sessions}/**', '**/{payment,payments,billing,checkout}/**'],
    },
    review: { maxRounds: 3, requireSecurityPass: true },
    gates,
  };
  normalizeConfig(cfg); // never write a file the engine would reject
  return cfg;
}

export const RULES_TEMPLATE = `# Review rules for this project

Sureship's reviewer reads this file on every pull request, after its generic checks
(tests, security, whether the change does what it says). Add the rules that are true
for this codebase and that a newcomer would get wrong. Keep each rule short, say why
it matters, and point to the file that shows the right way.

## Rules

<!-- Example:
- Money is stored in minor units (cents) as integers. A float on a price field is a
  blocker, because rounding errors reach invoices. See src/money.ts.
-->

## Paths that need a person's sign-off

The \`risk.humanSignoff\` list in .sureship/config.json names them. Changes there merge
only after a person approves the pull request on its latest commit.
`;

export function workflowYaml(actionRef = ACTION_REF) {
  return `# Publishes the ${CHECK_CONTEXT} status on every pull request.
# Make it a required status check in branch protection to block merges without a clean review.
# It reads settings from the base branch and never checks out or runs pull request code.
name: Sureship

on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review, converted_to_draft, labeled, unlabeled, edited]
  pull_request_review:
    types: [submitted, dismissed]
  issue_comment:
    types: [created, edited, deleted]

permissions:
  contents: read
  pull-requests: read
  issues: read
  statuses: write

concurrency:
  group: sureship-\${{ github.event.pull_request.number || github.event.issue.number }}
  cancel-in-progress: false

jobs:
  verdict:
    if: github.event_name != 'issue_comment' || github.event.issue.pull_request
    runs-on: ubuntu-latest
    steps:
      - uses: ${actionRef}
`;
}

export function planInit(root, { mode = 'enforce', base, env = process.env } = {}) {
  const found = detect(root);
  const branch = base || defaultBranch(root);
  let signing = null;
  try {
    signing = loadSigningKey(env);
  } catch {
    signing = null; // a broken key setting is reported by `keys show`, not here
  }
  const keys = signing ? [{ name: 'reviewer', publicKey: signing.publicKey }] : [];
  const config = buildConfig({ base: branch, gates: found.gates, mode, keys });
  return {
    stacks: found.stacks,
    base: branch,
    signingKey: signing ? signing.keyId : null,
    files: [
      { path: CONFIG_FILE, content: JSON.stringify(config, null, 2) + '\n', what: 'settings: mode, base branch, gates, sensitive paths' },
      { path: '.sureship/rules.md', content: RULES_TEMPLATE, what: "this project's review rules (starts empty)" },
      { path: '.sureship/.gitignore', content: '# local progress cache, never committed\nstate/\n', what: 'keeps the local progress cache out of git' },
      { path: WORKFLOW_FILE, content: workflowYaml(), what: `the workflow that publishes the ${CHECK_CONTEXT} check` },
    ],
  };
}

export function runInit(root, { mode, base, dryRun = false, force = false, env = process.env, log = console.log } = {}) {
  const plan = planInit(root, { mode, base, env });
  log(`sureship init: ${plan.stacks.length ? plan.stacks.join(', ') : 'no known stack found'}; guarding ${plan.base}`);
  const written = [];
  const kept = [];
  for (const f of plan.files) {
    const target = join(root, f.path);
    if (existsSync(target) && !force) {
      kept.push(f.path);
      log(`  kept     ${f.path} (already there; --force replaces it)`);
      continue;
    }
    if (!dryRun) {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.content);
    }
    written.push(f.path);
    log(`  ${dryRun ? 'would add' : 'added   '} ${f.path}: ${f.what}`);
  }
  const gates = JSON.parse(plan.files[0].content).gates;
  if (!gates.length) log('  note: no build or test commands found. Add gates to .sureship/config.json.');
  else log(`  gates: ${gates.map((g) => `${g.name} (${g.run})`).join(', ')}`);
  if (plan.signingKey) log(`  reviewer key: ${plan.signingKey} (verdicts signed with it will count)`);
  const steps = [];
  if (!plan.signingKey) steps.push('Run `sureship keys new` to make the reviewer signing key; it adds the public key to the settings.');
  steps.push('Review and commit these files, and merge them into ' + plan.base + '.');
  steps.push(`In GitHub, Settings > Branches, require the "${CHECK_CONTEXT}" status check on ${plan.base}.`);
  steps.push('Review a pull request with /sureship:review in Claude Code.');
  log(['', 'Next:', ...steps.map((s, i) => `  ${i + 1}. ${s}`)].join('\n'));
  return { ...plan, written, kept };
}
