// `sureship program next <name>`: where a program stands and the one step that comes next,
// read from GitHub before anything is decided. It runs in the main checkout, where the state
// is kept, never only in a build's worktree.
// `sureship program build <name>`: start the next phase, in its own branch and worktree.
//
// A program is program.md with phase files in phases/. Each phase is one pull request: built,
// reviewed and merged before the next one starts. Review rounds are capped: past the cap the
// program stops and asks a person, with what keeps failing. An exit gate a person signs off
// (`Gate: sign-off: ...`) stops it too, until a teammate signs it off in a review.

import { spawnSync } from 'node:child_process';
import { tryGit } from '../git.js';
import { loadWork, itemForWork, withSigners, workFile } from '../work.js';
import { nextStep, saveItem, reconcile, short } from '../state.js';
import { PROGRAM_FILE, phaseFiles } from '../spec.js';
import { rulesFileOf } from '../config.js';
import { projectTree } from '../tree.js';
import { gatherFacts } from '../github.js';
import { evaluate } from '../gate.js';
import { phaseState, phaseBranch, roundCap, failureSummary, signoffProblems } from '../program.js';
import { loadBaseConfig } from './check.js';
import { signers } from './concept.js';
import { runBuildStart } from './build.js';

export const PROGRAM_ACTIONS = ['plan', 'build', 'open', 'review', 'fix', 'merge', 'pull', 'paused-rounds', 'paused-signoff', 'blocked', 'closed', 'done', 'offline', 'refused'];

/** The actions that wait on a person, not on the agent that runs the program. */
export const PERSON_ACTIONS = new Set(['plan', 'paused-rounds', 'paused-signoff', 'blocked', 'closed', 'offline', 'refused']);

export const programNextSchema = {
  type: 'object',
  required: ['schema', 'slug', 'action', 'person', 'phase', 'pr', 'command', 'where', 'waitsOn', 'phases', 'rounds', 'problems', 'notes'],
  additionalProperties: false,
  properties: {
    schema: { type: 'string', enum: ['sureship/program-next@1'] },
    slug: { type: 'string', minLength: 1 },
    action: { type: 'string', enum: PROGRAM_ACTIONS },
    // true when a person has to act before the program goes on
    person: { type: 'boolean' },
    phase: { type: ['string', 'null'] },
    pr: { type: ['integer', 'null'], min: 1 },
    command: { type: ['string', 'null'] },
    where: { type: ['string', 'null'] },
    waitsOn: { type: 'string', minLength: 1 },
    phases: {
      type: 'array',
      items: {
        type: 'object',
        required: ['file', 'state', 'pr'],
        additionalProperties: false,
        properties: { file: { type: 'string' }, state: { type: 'string', enum: ['merged', 'open', 'started', 'todo'] }, pr: { type: ['integer', 'null'] } },
      },
    },
    rounds: {
      type: 'object',
      required: ['failed', 'max'],
      additionalProperties: false,
      properties: { failed: { type: 'integer', min: 0 }, max: { type: 'integer', min: 1 }, continuedBy: { type: 'string' } },
    },
    summary: {
      type: 'object',
      required: ['rounds', 'findings', 'rows', 'last'],
      additionalProperties: false,
      properties: {
        rounds: { type: 'integer', min: 0 },
        findings: { type: 'array', items: { type: 'object', required: ['file', 'title', 'rounds'], additionalProperties: false, properties: { file: { type: 'string' }, title: { type: 'string' }, rounds: { type: 'integer' } } } },
        rows: { type: 'array', items: { type: 'object', required: ['id', 'rounds'], additionalProperties: false, properties: { id: { type: 'string' }, rounds: { type: 'integer' }, note: { type: 'string' } } } },
        last: { type: ['string', 'null'] },
      },
    },
    signoffs: { type: 'array', items: { type: 'string' } },
    problems: { type: 'array', items: { type: 'string' } },
    notes: { type: 'array', items: { type: 'string' } },
  },
};

/** git's answer to whether `a` is an ancestor of `b`: true, false, or null when git can't tell (an unknown commit). */
function isAncestor(root, a, b) {
  const r = spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: root, stdio: 'ignore' });
  return r.status === 0 ? true : r.status === 1 ? false : null;
}

/** The branch was made again: the closed pull request's head and the branch's tip are known, and neither holds the other. */
function unrelated(root, closedHead, ref) {
  return isAncestor(root, closedHead, ref) === false && isAncestor(root, ref, closedHead) === false;
}

/** The worktree a branch is checked out in, from `git worktree list`, or null. */
function worktreeOf(root, branch) {
  const list = tryGit(['worktree', 'list', '--porcelain'], root) || '';
  let dir = null;
  for (const line of list.split('\n')) {
    if (line.startsWith('worktree ')) dir = line.slice(9);
    else if (line === `branch refs/heads/${branch}`) return dir;
  }
  return null;
}

/**
 * Where the program stands and the step that comes next. Returns the programNextSchema shape.
 * opts.max overrides the base branch settings' review.maxRounds (tests).
 */
export async function runProgramNext(root, { slug, gh, offline = null, config: localConfig = {}, env = process.env } = {}) {
  const work = loadWork(root, slug);
  if (!work) throw new Error(`no work item "${slug}"`);
  const out = { schema: 'sureship/program-next@1', slug, action: 'refused', person: true, phase: null, pr: null, command: null, where: null, waitsOn: '', phases: [], rounds: { failed: 0, max: localConfig.review?.maxRounds ?? 3 }, problems: [], notes: [] };
  const finish = (action, waitsOn, over = {}) => Object.assign(out, { action, person: PERSON_ACTIONS.has(action), waitsOn, ...over });
  // the committed program, as `program build` reads it: an edit that isn't committed doesn't count yet
  const programText = tryGit(['show', `HEAD:${workFile(slug, PROGRAM_FILE)}`], root);
  if (programText == null) {
    out.problems.push(`"${slug}" has no ${PROGRAM_FILE}: a single spec is built with \`sureship build start ${slug}\``);
    return finish('refused', out.problems[0]);
  }
  const here = tryGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], root);
  if (here && here.startsWith('sureship/')) {
    out.problems.push(`this checkout is on ${here}, a build's branch: run \`sureship program next\` in the main checkout, where the program's state is kept`);
    return finish('refused', out.problems[0]);
  }
  const listed = phaseFiles(programText);
  const onDisk = projectTree(root).read(workFile(slug, PROGRAM_FILE));
  if (onDisk && onDisk.toString('utf8').trim() !== programText.trim()) out.notes.push(`${workFile(slug, PROGRAM_FILE)} has changes that aren't committed: the committed program counts`);
  const st = phaseState(listed, work);
  const merged = new Map([...st.done, ...(st.current ? [{ file: st.current, pr: st.currentPr }] : [])].map((p) => [p.file, p.pr]));
  out.phases = listed.map((file) => ({ file, state: merged.has(file) ? 'merged' : 'todo', pr: merged.get(file) ?? null }));
  const mark = (file, state, pr) => Object.assign(out.phases.find((p) => p.file === file), { state, pr });

  // the concept and the spec come first
  const ctx = withSigners({ root, rulesFile: rulesFileOf(root) }, signers(root, { config: localConfig, env }));
  const item = itemForWork(root, work, ctx);
  const first = nextStep(item, ctx);
  if (first === 'idea' || first === 'spec') return finish('plan', `the ${first === 'idea' ? 'concept' : 'program'} first: \`sureship status\` says what it waits on`, { command: 'sureship status' });

  if (!gh) {
    out.problems.push(`can't read the program's pull requests without GitHub${offline ? ` (${offline})` : ''}`);
    return finish('offline', out.problems[0]);
  }
  // the record on this checkout says the current phase is merged; GitHub has the last word
  if (st.current && st.currentPr) {
    const pr = await gh.getPR(st.currentPr);
    if (!pr.merged) out.notes.push(`this checkout's record has ${st.current} built in #${st.currentPr}, which GitHub doesn't show as merged`);
  }
  if (!st.next) return finish('done', 'nothing: every phase of the program is merged');
  const phase = st.next;
  const branch = phaseBranch(slug, phase);
  out.phase = phase;
  const pulls = await gh.findPulls(branch);
  const mergedPr = pulls.find((p) => p.merged);
  const open = pulls.find((p) => p.state === 'open');
  if (mergedPr) {
    mark(phase, 'merged', mergedPr.number);
    const base = mergedPr.baseRef || 'the base branch';
    return finish('pull', `${phase} is merged in #${mergedPr.number}, but this checkout doesn't have it yet: pull ${base}`, { pr: mergedPr.number, command: `git pull --ff-only origin ${base}` });
  }
  if (!open) {
    // a pull request closed without a merge stops the program, until a person builds the phase
    // again: a branch that no longer holds the closed pull request's head is a new build
    const hasBranch = tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], root) != null;
    const rebuilt = (p) => hasBranch && Boolean(p.headSha) && unrelated(root, p.headSha, `refs/heads/${branch}`);
    const closed = pulls.find((p) => p.state === 'closed' && !rebuilt(p));
    if (closed && hasBranch && closed.headSha && isAncestor(root, closed.headSha, `refs/heads/${branch}`) === null) {
      out.notes.push(`this checkout doesn't have ${short(closed.headSha)}, the head of #${closed.number}, so it can't tell whether ${branch} was built again: \`git fetch origin pull/${closed.number}/head\``);
    }
    const dir = worktreeOf(root, branch);
    if (closed && !dir) return finish('closed', `#${closed.number} for ${phase} was closed without a merge: a person decides whether to build the phase again`, { pr: closed.number });
    if (hasBranch) {
      mark(phase, 'started', null);
      if (closed) return finish('closed', `#${closed.number} for ${phase} was closed without a merge: a person decides whether to reopen it or build the phase again`, { pr: closed.number, where: dir });
      return finish('open', `${phase} to be built on ${branch} and its pull request opened`, { command: `sureship build open ${slug}`, where: dir });
    }
    return finish('build', `${phase} to start`, { command: `sureship program build ${slug}` });
  }

  // an open phase: read its review rounds, its sign-offs and the merge gate from GitHub
  mark(phase, 'open', open.number);
  out.pr = open.number;
  const dir = worktreeOf(root, branch);
  const { config, error } = await loadBaseConfig(gh, open.baseRef);
  if (!config) {
    out.problems.push(error);
    return finish('blocked', error, { pr: open.number });
  }
  out.rounds.max = config.review.maxRounds;
  const facts = await gatherFacts(gh, config, open.number, open);
  out.notes.push(...(facts.ignored || []));
  const all = facts.rounds || { prs: [open.number], verdicts: facts.verdicts || [], reviews: facts.reviews };
  const rounds = roundCap(all.verdicts, all.reviews, open, out.rounds.max, all.prs);
  out.notes.push(...rounds.ignored);
  if (all.problem) {
    out.problems.push(all.problem);
    return finish('blocked', all.problem, { where: worktreeOf(root, branch) });
  }
  if (rounds.continuedBy) out.rounds.continuedBy = rounds.continuedBy;
  out.rounds.failed = rounds.failed;
  const head = open.headSha;
  // the head's verdict as the check and the merge read it
  const latest = facts.verdict?.headSha === head && facts.verdict?.pr === open.number ? facts.verdict : null;
  // the cache in this checkout follows the phase's pull request
  item.pr = open.number;
  reconcile(item, { pr: open.number, headSha: head, merged: false, verdict: latest }, ctx);
  saveItem(root, item);

  if (rounds.capped) {
    out.summary = failureSummary(rounds.rounds);
    const what = [...out.summary.findings.slice(0, 2).map((f) => `${f.file}: ${f.title}`), ...out.summary.rows.slice(0, 2).map((r) => `row ${r.id}`)];
    return finish('paused-rounds', `a person: ${rounds.failed} review rounds of #${open.number} asked for changes (the cap is ${out.rounds.max})${what.length ? `; still failing: ${what.join('; ')}` : ''}. To go on, a teammate adds "Sureship-Continue: <why>" to a review`, { where: dir });
  }
  if (!latest) return finish('review', `a fresh review of #${open.number} at ${short(head)}`, { command: `sureship review prepare ${open.number}`, where: dir });
  if (latest.decision !== 'ship') return finish('fix', `fixes for what the review of ${short(head)} found (round ${rounds.failed} of ${out.rounds.max}), pushed to ${branch}, then a new review: \`sureship review prepare ${open.number}\``, { where: dir });
  const signed = signoffProblems(facts.drift?.spec, facts.reviews, open);
  if (signed.problems.length) {
    out.signoffs = signed.problems;
    return finish('paused-signoff', `a person to sign off ${signed.problems.length === 1 ? 'an exit gate' : `${signed.problems.length} exit gates`} of ${phase} that a test can't check, on #${open.number}`, { where: dir });
  }
  const gate = evaluate(config, facts, { strict: true });
  if (!gate.ok) {
    out.problems.push(...gate.problems);
    return finish('blocked', `#${open.number} can't merge yet: ${gate.problems[0]}`, { where: dir });
  }
  return finish('merge', `the merge of #${open.number} (${phase})`, { command: `sureship merge ${open.number}` });
}

/** Start the program's next phase: `build start` for one phase. */
export function runProgramBuild(root, opts) {
  return runBuildStart(root, { ...opts, program: true });
}

export function renderProgramNext(r) {
  const lines = [];
  const step = r.person ? 'Waits on a person' : 'Next';
  lines.push(`sureship program ${r.slug}: ${step}: ${r.waitsOn}`);
  for (const p of r.phases) lines.push(`  ${p.state === 'merged' ? '✓' : p.state === 'todo' ? '·' : '›'} ${p.file} ${p.state}${p.pr ? ` (#${p.pr})` : ''}`);
  if (r.pr) lines.push(`  Review rounds that asked for changes: ${r.rounds.failed} of ${r.rounds.max}${r.rounds.continuedBy ? ` (counted since ${r.rounds.continuedBy} said to go on)` : ''}`);
  if (r.summary) {
    for (const f of r.summary.findings) lines.push(`  - ${f.file}: ${f.title} (in ${f.rounds} rounds)`);
    for (const x of r.summary.rows) lines.push(`  - verification row ${x.id} failed in ${x.rounds} rounds${x.note ? `: ${x.note}` : ''}`);
    if (r.summary.last) lines.push(`  Last review: ${r.summary.last}`);
  }
  for (const s of r.signoffs || []) lines.push(`  - ${s}`);
  if (r.command) lines.push(`  Run: ${r.command}${r.where ? ` (in ${r.where})` : ''}`);
  else if (r.where) lines.push(`  Worktree: ${r.where}`);
  for (const p of r.problems) if (p !== r.waitsOn) lines.push(`  - ${p}`);
  for (const n of r.notes) lines.push(`  Note: ${n}`);
  return lines.join('\n');
}
