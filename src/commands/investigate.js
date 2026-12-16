// `sureship investigate start <name>` writes a new investigation: .sureship/investigations/<name>.md.
// `sureship investigate check <name>` reads it and says what is missing.
// `sureship investigate done <name>` marks the root cause found, only when it rests on evidence.
// `sureship investigate hand <name> --to fix|spec` starts the fix, or the work item whose concept
// starts from the cause, and records where it went.
//
// The investigating itself (reading code, asking the developer for exact evidence) is done by
// the agent, as the investigate skill describes. The agent never needs production access.

import { readFileSync, existsSync, lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readPlainText, writePlainText, plainFile } from '../tree.js';
import { assertSlug, loadWork, saveWork, workFile, WORK_DIR, SLUG_PATTERN } from '../work.js';
import { tryGit } from '../git.js';
import { CONCEPT_FILE } from '../concept.js';
import { INVESTIGATIONS_DIR, HAND_TO, checkInvestigation, blankInvestigation, setInvestigationStatus } from '../investigation.js';
import { runFixStart } from './build.js';
import { runWorkNew } from './work.js';

export const investigationFile = (slug) => `${INVESTIGATIONS_DIR}/${slug}.md`;

/**
 * Lines of a project file, or null when it isn't a plain file git tracks inside the project:
 * never in .git or .sureship, never ignored or untracked.
 */
export function codeLinesIn(root) {
  let tracked = null;
  return (rel) => {
    try {
      if (/^\.?\//.test(rel) || /(^|\/)\.\.?(\/|$)/.test(rel) || /^(\.git|\.sureship)(\/|$)/.test(rel)) return null;
      tracked ??= new Set((tryGit(['ls-files', '-z'], root) || '').split('\0').filter(Boolean));
      if (!tracked.has(rel)) return null;
      const file = plainFile(root, rel);
      if (!file || !existsSync(file) || !lstatSync(file).isFile()) return null;
      const text = readFileSync(file, 'utf8');
      return text.length === 0 ? 0 : text.replace(/\n$/, '').split('\n').length;
    } catch {
      return null;
    }
  };
}

function read(root, slug) {
  assertSlug(slug);
  const file = investigationFile(slug);
  const text = readPlainText(root, file);
  if (text == null) {
    const handed = handedOnBranch(root, file);
    if (handed) throw new Error(`${file} was already handed to ${handed}`);
  }
  if (text == null) throw new Error(`no investigation "${slug}": start it with \`sureship investigate start ${slug} --title "<the symptom>"\``);
  return { file, text };
}

export function runInvestigateStart(root, { slug, title } = {}) {
  assertSlug(slug);
  const file = investigationFile(slug);
  if (readPlainText(root, file) != null) throw new Error(`${file} already exists: pick another name, or go on with that one`);
  if (!title || title === true) throw new Error('give --title "<the symptom, in a few words>"');
  writePlainText(root, file, blankInvestigation(title));
  return { slug, file };
}

export function runInvestigateCheck(root, { slug } = {}) {
  const { file, text } = read(root, slug);
  return { slug, file, ...checkInvestigation(text, { codeLines: codeLinesIn(root) }) };
}

/** Mark the root cause found: the whole check must pass. */
export function runInvestigateDone(root, { slug } = {}) {
  const { file, text } = read(root, slug);
  const r = { slug, file, ...checkInvestigation(text, { codeLines: codeLinesIn(root) }) };
  const already = r.status === 'handed' ? r.handedTo : handedOnBranch(root, file);
  if (already) {
    r.problems.push(`it was already handed to ${already}`);
    return r;
  }
  if (!r.ready) {
    r.problems.push(...r.notes.filter((n) => n.startsWith('not found yet: ')).map((n) => n.slice('not found yet: '.length)));
    r.notes = r.notes.filter((n) => !n.startsWith('not found yet: '));
    return r;
  }
  if (r.status !== 'found') writePlainText(root, file, setInvestigationStatus(text, 'found'));
  return { ...r, status: 'found' };
}

/** The fix branch that already carries this report as handed, if any. */
function handedOnBranch(root, file) {
  const refs = (tryGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads/sureship/'], root) || '').split('\n').filter(Boolean);
  for (const ref of refs) {
    const m = /^status:[ \t]*handed[ \t]*$[\s\S]*?^handedTo:[ \t]*(\S+)/m.exec(tryGit(['show', `${ref}:${file}`], root) || '');
    if (m) return m[1];
  }
  return null;
}

/**
 * Hand a found root cause on: `fix` starts a fix (branch and worktree) whose first commit carries
 * the report, marked handed; `spec` makes a work item on the full path, in this checkout, whose
 * concept starts from the cause. Refuses until the investigation is found.
 */
export async function runInvestigateHand(root, opts = {}) {
  const { slug, to, name } = opts;
  const asked = HAND_TO.includes(String(to)) ? String(to) : 'fix';
  const work = name && name !== true ? String(name) : slug;
  try {
    return await hand(root, opts);
  } catch (e) {
    if (e instanceof TypeError || e instanceof ReferenceError || e instanceof SyntaxError) throw e; // a bug, not a refusal
    // a refusal is a result, so `--json` always prints one
    const ok = (v) => typeof v === 'string' && new RegExp(SLUG_PATTERN).test(v);
    if (!ok(slug)) throw e;
    return { slug, file: investigationFile(slug), to: asked, work: ok(work) ? work : slug, ok: false, problems: [e.message], notes: [] };
  }
}

async function hand(root, { slug, to, name, config, base, log = () => {}, now = new Date() } = {}) {
  const { file, text } = read(root, slug);
  const r = { slug, file, ...checkInvestigation(text, { codeLines: codeLinesIn(root) }) };
  const target = to === true || to == null ? r.handTo : String(to);
  const work = name && name !== true ? String(name) : slug;
  assertSlug(work);
  const out = { slug, file, to: HAND_TO.includes(target) ? target : (r.handTo ?? 'fix'), work, ok: false, problems: [], notes: [] };
  const already = r.status === 'handed' ? r.handedTo : handedOnBranch(root, file);
  if (already) out.problems.push(`${file} was already handed to ${already}`);
  else if (r.status !== 'found' || !r.ready) {
    out.problems.push(`${file} isn't found yet: run \`sureship investigate done ${slug}\` and fix what it lists first${r.problems.length ? ` (${r.problems[0]})` : ''}`);
  } else if (!HAND_TO.includes(target)) out.problems.push('give --to fix or --to spec');
  else if (target !== r.handTo) out.problems.push(`the Hand-off section says To: ${r.handTo}; change it there (with Why:) if it should be a ${target}`);
  if (out.problems.length) return out;

  const title = `${r.rootCause.cause.split(/(?<=[.!?])\s/)[0].slice(0, 120)}`;
  const handed = setInvestigationStatus(text, 'handed', `${target}:${work}`);
  if (target === 'fix') {
    // The fix's branch starts from the last commit, and its first commit marks the report handed,
    // so its pull request carries the report it links to. This checkout keeps the report as
    // committed (found), so nothing is lost if the fix is dropped, and the merge brings the change.
    if (tryGit(['ls-files', '--error-unmatch', '--', file], root) == null || (tryGit(['status', '--porcelain', '--', file], root) || '').trim()) {
      out.problems.push(`${file} isn't committed as it is: commit it, so the fix starts from the report as it is`);
      return out;
    }
    const fix = await runFixStart(root, { slug: work, title, config, base, investigation: slug, carry: { [file]: handed }, now });
    if (!fix.ok) return { ...out, problems: fix.problems, notes: fix.notes };
    return { ...out, ok: true, notes: [...fix.notes, `the report is on ${fix.branch} now, marked handed; it reaches ${fix.base} when the fix merges`], branch: fix.branch, worktree: fix.worktree };
  }
  if (loadWork(root, work) || existsSync(join(root, WORK_DIR, work))) {
    out.problems.push(`work item "${work}" already exists: give --name <another>`);
    return out;
  }
  let concept;
  try {
    const made = runWorkNew(root, config, { slug: work, title, path: 'full', log });
    saveWork(root, { ...made.work, investigation: slug });
    concept = workFile(work, CONCEPT_FILE);
    const ctext = readPlainText(root, concept);
    if (ctext == null) throw new Error(`${concept} wasn't made`);
    const from = `From the investigation \`${file}\`: ${r.rootCause.cause} The evidence is ${r.rootCause.evidence.join(', ')} there${r.rootCause.code.length ? `, and the code is at ${r.rootCause.code.join(', ')}` : ''}.`;
    writePlainText(root, concept, ctext.replace(/## Problem\r?\n/, (m) => `${m}\n${from}\n`));
    writePlainText(root, file, handed);
  } catch (e) {
    // nothing half-done: the work item goes, and the report stays found
    rmSync(join(root, WORK_DIR, work), { recursive: true, force: true });
    writePlainText(root, file, text);
    throw e;
  }
  return { ...out, ok: true, notes: [`commit ${file} with ${WORK_DIR}/${work}/`], concept };
}

export function renderInvestigation(r, verb) {
  const lines = [];
  if (verb === 'start') return `sureship investigate: started ${r.file}. Fill in the symptom, then ask the developer for exact evidence, one request at a time.`;
  if (verb === 'hand') {
    if (!r.ok) return [`sureship investigate: couldn't hand "${r.slug}" on:`, ...r.problems.map((p) => `  - ${p}`), ...r.notes.map((n) => `  note: ${n}`)].join('\n');
    lines.push(`sureship investigate: handed "${r.slug}" to the ${r.to} "${r.work}".`);
    if (r.to === 'fix') lines.push(`  Branch ${r.branch}, worktree ${r.worktree}. The fix skill takes it from here (/sureship:fix).`);
    else lines.push(`  The concept ${r.concept} starts from the cause. The idea skill takes it from here (/sureship:idea).`);
    for (const n of r.notes) lines.push(`  note: ${n}`);
    return lines.join('\n');
  }
  const head = verb === 'done'
    ? r.problems.length ? `sureship investigate: the root cause of "${r.slug}" isn't proven yet:` : `sureship investigate: the root cause of "${r.slug}" is found (status: found).`
    : r.problems.length ? `sureship investigate: ${r.file} has problems:` : r.ready ? `sureship investigate: ${r.file} is ready: \`sureship investigate done ${r.slug}\`` : `sureship investigate: ${r.file} is ${r.status}, and reads fine so far.`;
  lines.push(head, ...r.problems.map((p) => `  - ${p}`));
  for (const n of r.notes) lines.push(`  note: ${n}`);
  return lines.join('\n');
}
