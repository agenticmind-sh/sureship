// `sureship init`: set up a repo. It detects the stack and commands (at the root and in the
// folders one level down, see src/detect.js), writes the settings, the project's rule file and
// the GitHub workflow for the required check, and prints exactly what it added. It never
// overwrites a file without --force, and never replaces the rule file: it only adds the
// house-rule sections the file is missing.
//
// Plain `init` asks nothing and leaves the house rules to fill in. `init --new` takes the
// answers of the onboarding interview (src/interview.js) and also writes the first concept.
// `init --from-code` drafts the house rules from the code that is already there.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { detect, MAX_SUBFOLDER_PROJECTS } from '../detect.js';
import { defaultBranch, tryGit } from '../git.js';
import { CONFIG_FILE, CHECK_CONTEXT, normalizeConfig, loadConfig } from '../config.js';
import { loadSigningKey } from '../signing.js';
import { insideProject, readPlainText, writePlainText, plainFile } from '../tree.js';
import { DEFAULT_RULES_FILE, renderRulesFile, addHouseSections, checkRules, parseRules } from '../rules.js';
import { houseRulesFromAnswers, firstConcept, slugFrom } from '../interview.js';
import { draftFromCode } from '../draft.js';
import { workSchema, assertSlug, WORK_DIR, WORK_FILE } from '../work.js';
import { assertValid } from '../schema.js';

export const ACTION_REPO = 'agenticmind-sh/sureship';
export const ACTION_REF = `${ACTION_REPO}@v0.1`;

/**
 * The action the workflow uses. `ref` pins another tag, branch or commit of Sureship, such as a
 * commit before a release is tagged. Only the characters a git ref or commit can hold are taken,
 * so the value can't add lines to the workflow.
 */
export function actionRefFor(ref) {
  if (ref === undefined || ref === null) return ACTION_REF;
  if (typeof ref !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref) || ref.includes('..')) {
    throw new Error(`--action-ref takes a tag, branch or commit of ${ACTION_REPO}, such as v0.1 or a 40-character commit (got "${ref}")`);
  }
  return `${ACTION_REPO}@${ref}`;
}
export const WORKFLOW_FILE = '.github/workflows/sureship.yml';

export function buildConfig({ base, gates, mode = 'enforce', keys = [], rules = DEFAULT_RULES_FILE }) {
  const cfg = {
    $schema: 'https://agenticmind-sh.github.io/sureship/config.html',
    version: 1,
    mode,
    path: 'review-only',
    baseBranches: [base],
    mergeMethod: 'squash',
    rules,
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

/** The review part of the rule file, below the house rules. */
export const REVIEW_RULES = `## Rules

Sureship's reviewer reads this file on every pull request, after its generic checks
(tests, security, whether the change does what it says). Add the rules that are true
for this codebase and that a newcomer would get wrong. Keep each rule short, say why
it matters, and point to the file that shows the right way.

<!-- Example:
- Money is stored in minor units (cents) as integers. A float on a price field is a
  blocker, because rounding errors reach invoices. See src/money.ts.
-->

## Paths that need a person's sign-off

The \`risk.humanSignoff\` list in .sureship/config.json names them. Changes there merge
only after a person approves the pull request on its latest commit.
`;

/** The rule file plain `init` writes: the house rules left to fill in, then the review rules. */
export const RULES_TEMPLATE = renderRulesFile({}, REVIEW_RULES);

export function workflowYaml(actionRef = ACTION_REF) {
  return `# Publishes the ${CHECK_CONTEXT} status on every pull request.
# Make it a required status check in branch protection to block merges without a clean review.
# It reads settings from the base branch and never checks out or runs pull request code.
name: Sureship

on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review, converted_to_draft, labeled, unlabeled, edited]
  pull_request_review:
    types: [submitted, edited, dismissed]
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

/**
 * The rule file this project uses: the settings' "rules" when they can be read, else the default.
 * Unlike rulesFileOf in config.js, broken settings fall back to the default here, because init
 * is how a project gets working settings; doctor reports the broken file.
 */
function rulesPath(root) {
  if (!existsSync(join(root, CONFIG_FILE))) return DEFAULT_RULES_FILE;
  try {
    return insideProject(loadConfig(root).rules || DEFAULT_RULES_FILE);
  } catch {
    return DEFAULT_RULES_FILE; // a broken settings file is reported by doctor; init won't follow it
  }
}

/**
 * What init would write. `answers` (from the interview) makes it a new project with a first
 * concept; `fromCode` drafts the house rules from the code. Returns { stacks, base, files, ... }.
 * A file entry with `merge` adds sections to an existing file instead of replacing it.
 */
export function planInit(root, { mode = 'enforce', base, env = process.env, answers = null, fromCode = false, slug, now = new Date(), actionRef } = {}) {
  const uses = actionRefFor(actionRef);
  if (answers && fromCode) throw new Error('use --new for a new project or --from-code for one with code, not both');
  const found = detect(root);
  const branch = base || defaultBranch(root);
  let signing = null;
  try {
    signing = loadSigningKey(env);
  } catch {
    signing = null; // a broken key setting is reported by `keys show`, not here
  }
  const keys = signing ? [{ name: 'reviewer', publicKey: signing.publicKey }] : [];
  const rulesFile = rulesPath(root);
  const config = buildConfig({ base: branch, gates: found.gates, mode, keys, rules: rulesFile });
  let house = {};
  let drafted = null;
  if (answers) house = houseRulesFromAnswers(answers);
  else if (fromCode) {
    drafted = draftFromCode(root);
    house = drafted.bodies;
  }
  const rulesEntry = { path: rulesFile, content: renderRulesFile(house, REVIEW_RULES), what: answers ? 'the house rules from your answers, then the review rules' : fromCode ? 'the house rules drafted from the code, then the review rules' : 'the house rules to fill in, then the review rules' };
  const existing = readPlainText(root, rulesFile); // refuses a link: init never writes through one
  if (existing != null) {
    const p = parseRules(existing);
    if (p.unclosedFence || p.unclosedComment) {
      throw new Error(`${rulesFile} has ${p.unclosedFence ? `a code block that opens on line ${p.unclosedFence}` : `an HTML comment that opens on line ${p.unclosedComment}`} and never closes; close it first, so init adds the house rules where a reader sees them`);
    }
    const merged = addHouseSections(existing, house);
    rulesEntry.merge = true;
    rulesEntry.content = merged.text;
    rulesEntry.added = [...merged.filled, ...merged.added];
    const did = [];
    if (merged.filled.length) did.push(`filled the sections that still held only the placeholder (${merged.filled.join(', ')})`);
    if (merged.added.length) did.push(`added the house-rule sections it was missing (${merged.added.join(', ')})`);
    rulesEntry.what = did.length ? `${did.join('; ')}; every other line is kept` : 'already has every house-rule section; nothing in it was replaced';
  }
  const files = [
    { path: CONFIG_FILE, content: JSON.stringify(config, null, 2) + '\n', what: 'settings: mode, base branch, gates, sensitive paths' },
    rulesEntry,
    { path: '.sureship/.gitignore', content: '# local progress cache, never committed\nstate/\n', what: 'keeps the local progress cache out of git' },
    { path: WORKFLOW_FILE, content: workflowYaml(uses), what: `the workflow that publishes the ${CHECK_CONTEXT} check (uses ${uses})` },
  ];
  let concept = null;
  if (answers) {
    const name = assertSlug(slug || answers.slug || slugFrom(answers.building));
    if (existsSync(join(root, WORK_DIR, name))) {
      throw new Error(`the work item "${name}" already exists, and init never replaces one: pass --slug to start a different one`);
    }
    const work = {
      schema: 'sureship/work@1',
      slug: name,
      title: String(answers.building).replace(/\s+/g, ' ').trim().replace(/\.$/, ''),
      path: 'full',
      owner: tryGit(['config', 'user.name'], root) || null,
      pr: null,
      createdAt: now.toISOString(),
    };
    assertValid(work, workSchema, `${WORK_DIR}/${name}/${WORK_FILE}`);
    concept = `${WORK_DIR}/${name}/concept.md`;
    files.push(
      { path: concept, content: firstConcept(answers), what: 'the first concept, for the idea stage' },
      { path: `${WORK_DIR}/${name}/${WORK_FILE}`, content: JSON.stringify(work, null, 2) + '\n', what: `the work item "${name}" on the full path` },
    );
  }
  return { stacks: found.stacks, capped: found.capped, skipped: found.skipped, base: branch, signingKey: signing ? signing.keyId : null, files, rulesFile, concept, drafted, answers };
}

export function runInit(root, { mode, base, dryRun = false, force = false, env = process.env, log = console.log, answers = null, fromCode = false, slug, now, actionRef } = {}) {
  const plan = planInit(root, { mode, base, env, answers, fromCode, slug, now, actionRef });
  log(`sureship init: ${plan.stacks.length ? plan.stacks.join(', ') : 'no known stack found'}; guarding ${plan.base}`);
  const written = [];
  const kept = [];
  for (const f of plan.files) plainFile(root, f.path); // refuse a link anywhere before writing anything
  for (const f of plan.files) {
    const target = join(root, f.path);
    if (f.merge) {
      if (!f.added.length) {
        kept.push(f.path);
        log(`  kept     ${f.path} (${f.what})`);
        continue;
      }
    } else if (existsSync(target) && !force) {
      kept.push(f.path);
      log(`  kept     ${f.path} (already there; --force replaces it)`);
      continue;
    }
    if (!dryRun) writePlainText(root, f.path, f.content);
    written.push(f.path);
    log(`  ${dryRun ? (f.merge ? 'would update' : 'would add') : f.merge ? 'updated ' : 'added   '} ${f.path}: ${f.what}`);
  }
  const gates = JSON.parse(plan.files[0].content).gates;
  if (!gates.length) log('  note: no build or test commands found. Add gates to .sureship/config.json.');
  else log(`  gates: ${gates.map((g) => `${g.name} (${g.run})`).join(', ')}`);
  if (plan.skipped.length) {
    const policy = plan.skipped.some((s) => /^[._]/.test(s.dir));
    const unsafe = plan.skipped.some((s) => !/^[._]/.test(s.dir));
    const why = [policy && 'a folder whose name starts with a dot or _ is left out on purpose', unsafe && "a name with a space or a symbol in it isn't safe in a gate's command"].filter(Boolean).join(', and ');
    log(`  note: no gates for ${plan.skipped.map((s) => JSON.stringify(`${s.dir}/`)).join(', ')}: skipped for ${plan.skipped.length === 1 ? 'its' : 'their'} name (${why}); add gates for ${plan.skipped.length === 1 ? 'it' : 'them'} by hand if you need them.`);
  }
  if (plan.capped.length) log(`  note: only the first ${MAX_SUBFOLDER_PROJECTS} subfolders with a project got gates; add any you need for ${plan.capped.map((d) => `${d}/`).join(', ')} by hand.`);
  if (plan.signingKey) log(`  reviewer key: ${plan.signingKey} (verdicts signed with it will count)`);
  const rules = checkRules(plan.files.find((f) => f.path === plan.rulesFile).content, { file: plan.rulesFile });
  const toFill = rules.fillProblems;
  if (toFill.length) log(`  house rules: ${toFill.length} line${toFill.length === 1 ? '' : 's'} to fill in or fix:\n${toFill.map((p) => `    - ${p}`).join('\n')}`);
  for (const n of rules.notes) log(`  ${n}`);
  const steps = [];
  if (toFill.length) steps.push(`Fill in the house rules in ${plan.rulesFile}.`);
  if (!rules.confirmed) steps.push(`Read the house rules in ${plan.rulesFile}, then confirm them yourself in a terminal: \`sureship rules confirm\`. New work waits for this.`);
  if (!plan.signingKey) steps.push('Run `sureship keys new` to make the reviewer signing key; it adds the public key to the settings.');
  steps.push('Review and commit these files, and merge them into ' + plan.base + '.');
  steps.push(`In GitHub, Settings > Branches, require the "${CHECK_CONTEXT}" status check on ${plan.base}.`);
  steps.push('Review a pull request with /sureship:review in Claude Code.');
  log(['', 'Next:', ...steps.map((s, i) => `  ${i + 1}. ${s}`)].join('\n'));
  return { ...plan, written, kept, rules };
}
