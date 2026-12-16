// Steps every project's scenario shares: onboarding, a review round, and the merge and deploy
// checks. Each records its expectations on the world.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BY, answers } from './harness.js';
import { scriptedReview } from './reviewer.js';
import { runRulesConfirm } from '../../src/commands/rules.js';

const PERSON = 'Ana Reviewer';

/**
 * Onboarding: `init --from-code`, the rules check refusing until the house rules are filled in
 * and a person confirmed them, then the setup committed to main and the check required.
 *
 * expect: { stacks: [string], gates: [command], rules: [RegExp] } what init must find.
 * fill: [[RegExp, line]] each line still to fill in, as the agent fills it in.
 * gates: the settings' gates after a person checked them, when they differ from what init found.
 * beforeInit: what happens after the project is pushed and before init runs.
 */
export async function onboard(w, { expect, fill, gates = null, config = null, beforeInit = null }) {
  const keyId = w.makeKey();
  w.commitAll(w.root, 'The project before Sureship');
  w.git(w.root, 'push', '-q', '-u', 'origin', 'main');
  if (beforeInit) await beforeInit(w);

  const init = await w.cli('onboarding', 'init drafts the settings and house rules from the code', ['init', '--from-code'], { must: true });
  const cfg = JSON.parse(w.read(w.root, '.sureship/config.json'));
  const found = cfg.gates.map((g) => g.run);
  for (const s of expect.stacks) w.expect('onboarding', `init detects the stack ${s}`, init.out.includes(`sureship init: `) && init.out.split('\n')[0].includes(s), init.out.split('\n')[0]);
  for (const g of expect.gates) w.expect('onboarding', `init finds the command \`${g}\` and makes it a gate`, found.includes(g), `gates: ${found.join(', ') || 'none'}`);
  w.expect('onboarding', 'init puts the reviewer key made in the temp HOME into reviewers.keys', cfg.reviewers.keys.length === 1, `${cfg.reviewers.keys.length} key(s); key ${keyId}`);
  const rules = w.read(w.root, '.sureship/rules.md');
  for (const re of expect.rules) w.expect('onboarding', `the drafted house rules say ${re}`, re.test(rules), re.test(rules) ? 'found' : 'not in .sureship/rules.md');

  await w.cli('onboarding', 'the rules check refuses while house-rule lines are left to fill in', ['rules', 'check'], { code: 1, match: /still has a line to fill in/ });

  // the agent fills in what only the project can answer
  let text = rules;
  for (const [re, line] of fill) {
    const before = text;
    text = text.replace(new RegExp(`^.*${re.source}.*$`, 'm'), line);
    w.expect('onboarding', `the agent fills in the line ${re}`, text !== before, text !== before ? 'filled' : 'no such line to fill');
  }
  w.write(w.root, '.sureship/rules.md', text);
  await w.cli('onboarding', 'the rules check refuses filled-in rules that no person has confirmed', ['rules', 'check'], { code: 1, match: /not confirmed/ });
  await w.cli('onboarding', '`rules confirm` refuses to run without a person at the terminal', ['rules', 'confirm'], { code: 1, match: /a person confirms the house rules/ });

  // the person, at a terminal: the exported function the CLI calls, with their typed answers
  let confirmed = null;
  try {
    confirmed = await runRulesConfirm(w.root, { interactive: true, ask: answers(PERSON, 'yes'), log: () => {} });
  } catch (e) {
    confirmed = { ok: false, problems: [e.message] };
  }
  w.expect('onboarding', 'a person confirms the house rules (runRulesConfirm, standing in for the person at a terminal)', confirmed.ok, confirmed.ok ? `confirmed by ${PERSON}` : confirmed.problems.join('; '), { by: BY.person, must: true, command: 'sureship rules confirm' });
  await w.cli('onboarding', 'the rules check passes once a person confirmed them', ['rules', 'check'], { code: 0, match: /confirmed by Ana Reviewer/ });

  if (gates || config) {
    // a person checks the gates, as getting started says
    const next = JSON.parse(w.read(w.root, '.sureship/config.json'));
    if (gates) next.gates = gates;
    Object.assign(next, config || {});
    w.write(w.root, '.sureship/config.json', JSON.stringify(next, null, 2) + '\n');
  }
  w.commitAll(w.root, 'Set up Sureship');
  w.git(w.root, 'push', '-q', 'origin', 'main');

  await w.cli('onboarding', 'doctor fails while sureship/verdict is not a required check', ['doctor'], { code: 1, match: /sureship\/verdict is not a required check on main/ });
  w.gh.requireChecks('main', ['sureship/verdict']); // a repository admin, in Settings > Branches
  await w.cli('onboarding', 'doctor passes once the check is required (an admin set it in the fake GitHub)', ['doctor'], { code: 0, match: /sureship\/verdict is a required check on main/ });
}

/**
 * One review round on pull request `number`, in the checkout `cwd` at its head: the gates, the
 * context, the scripted reviewer's verdict and `review submit`. `gates` is the gates' expected exit.
 * Returns the verdict that was submitted.
 */
export async function reviewRound(w, stage, { cwd, number, rules = [], gates = 0, submit = 0, submitMatch = null, decision = null, verification }) {
  await w.cli(stage, gates === 0 ? `the gates pass on #${number}'s head` : `a failing gate shows on #${number}'s head`, ['gates', '--pr', String(number)], { cwd, code: gates, match: gates === 0 ? null : /\|?\s*fail\s+test\b/ });
  await w.cli(stage, `review prepare gathers the context for #${number}`, ['review', 'prepare', String(number)], { cwd, must: true });
  const { verdict, file, context } = scriptedReview(w, { cwd, number, rules, verification });
  if (decision) w.expect(stage, `the scripted reviewer's verdict on #${number} is "${decision}"`, verdict.decision === decision, `${verdict.decision}, ${verdict.findings.length} finding(s)${verdict.findings[0] ? `: ${verdict.findings[0].title}` : ''}`, { by: BY.harness });
  const r = await w.cli(stage, submit === 0 ? `review submit signs and posts the ${verdict.decision} verdict` : 'review submit refuses the verdict', ['review', 'submit', String(number), '--verdict', file], { cwd, code: submit, match: submitMatch });
  return { verdict, context, posted: r.code === 0 };
}

/** The newest signed verdict comment on a pull request, as the fake GitHub holds it. */
export function postedVerdicts(w, number) {
  return (w.gh.comments.get(number) || []).filter((c) => c.body.includes('<!-- sureship:verdict v1'));
}

/** Merge through `sureship merge` and check it was pinned to the reviewed commit. */
export async function mergePinned(w, stage, number, reviewedSha) {
  await w.cli(stage, `merge merges #${number}`, ['merge', String(number)], { code: 0, match: /merged #\d+ into main/, must: true });
  const pr = w.gh.pull(number);
  const tip = w.git(w.bare, 'rev-parse', 'refs/heads/main');
  w.expect(stage, `#${number} merged pinned to the reviewed commit`, pr.merged && pr.headSha === reviewedSha && tip === pr.mergeCommitSha, `merged ${pr.merged}, head ${pr.headSha.slice(0, 7)}, reviewed ${reviewedSha.slice(0, 7)}, main at ${tip.slice(0, 7)}`, { by: BY.github });
  const message = w.git(w.bare, 'log', '-1', '--format=%B', pr.mergeCommitSha);
  w.expect(stage, `the merge commit of #${number} names the reviewed head`, message.includes(`Reviewed-Head: ${reviewedSha}`), message.split('\n').find((l) => l.startsWith('Reviewed-Head')) || 'no Reviewed-Head line');
  return pr.mergeCommitSha;
}

/** `status --json`, and the row of one work item. */
export async function statusOf(w, stage, id, { cwd = w.root, want }) {
  const r = await w.cli(stage, `status lists ${id}`, ['status', '--json'], { cwd });
  let row = null;
  try {
    row = JSON.parse(r.out).items.find((x) => x.id === id) || null;
  } catch {
    row = null;
  }
  w.expect(stage, `status shows ${id} at the ${want.stage} stage`, row && row.stage === want.stage && (!want.waits || want.waits.test(row.waitsOn)), row ? `${row.stage}: ${row.waitsOn}` : 'no such row');
  return row;
}

export function readJson(cwd, rel) {
  return JSON.parse(readFileSync(join(cwd, rel), 'utf8'));
}
