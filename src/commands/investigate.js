// `sureship investigate start <name>` writes a new investigation: .sureship/investigations/<name>.md.
// `sureship investigate check <name>` reads it and says what is missing.
// `sureship investigate done <name>` marks the root cause found, only when it rests on evidence.
// `sureship investigate hand <name> --to fix|spec` starts the fix, or the work item whose concept
// starts from the cause, and records where it went.
//
// The investigating itself (reading code, asking the developer for exact evidence) is done by
// the agent, as the investigate skill describes. The agent never needs production access.

import { readFileSync, existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { readPlainText, writePlainText, plainFile } from '../tree.js';
import { assertSlug, loadWork, saveWork, workFile } from '../work.js';
import { CONCEPT_FILE } from '../concept.js';
import { INVESTIGATIONS_DIR, HAND_TO, checkInvestigation, blankInvestigation, setInvestigationStatus } from '../investigation.js';
import { runFixStart } from './build.js';
import { runWorkNew } from './work.js';

export const investigationFile = (slug) => `${INVESTIGATIONS_DIR}/${slug}.md`;

/** Lines of a project file, or null when it isn't a plain file inside the project. */
export function codeLinesIn(root) {
  return (rel) => {
    try {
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
  if (r.status === 'handed') {
    r.problems.push(`it was already handed to ${r.handedTo}`);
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

/**
 * Hand a found root cause on: `fix` starts a fix (branch and worktree); `spec` makes a work item
 * on the full path whose concept starts from the cause. Refuses until the investigation is found.
 */
export async function runInvestigateHand(root, { slug, to, name, config, base, log = () => {}, now = new Date() } = {}) {
  const { file, text } = read(root, slug);
  const r = { slug, file, ...checkInvestigation(text, { codeLines: codeLinesIn(root) }) };
  if (r.status === 'handed') throw new Error(`${file} was already handed to ${r.handedTo}`);
  if (r.status !== 'found' || !r.ready) {
    throw new Error(`${file} isn't found yet: run \`sureship investigate done ${slug}\` and fix what it lists first${r.problems.length ? ` (${r.problems[0]})` : ''}`);
  }
  const target = to === true || to == null ? r.handTo : String(to);
  if (!HAND_TO.includes(target)) throw new Error('give --to fix or --to spec');
  if (target !== r.handTo) throw new Error(`the Hand-off section says To: ${r.handTo}; change it there (with Why:) if it should be a ${target}`);
  const work = name && name !== true ? String(name) : slug;
  assertSlug(work);
  const title = `${r.rootCause.cause.split(/(?<=[.!?])\s/)[0].slice(0, 120)}`;
  let out;
  if (target === 'fix') {
    const fix = await runFixStart(root, { slug: work, title, config, base, investigation: slug, now });
    if (!fix.ok) return { slug, file, to: target, work, ok: false, problems: fix.problems, notes: [] };
    out = { branch: fix.branch, worktree: fix.worktree };
  } else {
    if (loadWork(root, work)) throw new Error(`work item "${work}" already exists: give --name <another>`);
    const made = runWorkNew(root, config, { slug: work, title, path: 'full', log });
    const w = { ...made.work, investigation: slug };
    saveWork(root, w);
    const concept = workFile(work, CONCEPT_FILE);
    const ctext = readPlainText(root, concept);
    if (ctext != null) {
      const from = `From the investigation \`${file}\`: ${r.rootCause.cause} The evidence is ${r.rootCause.evidence.join(', ')} there${r.rootCause.code.length ? `, and the code is at ${r.rootCause.code.join(', ')}` : ''}.`;
      writePlainText(root, concept, ctext.replace(/## Problem\r?\n/, (m) => `${m}\n${from}\n`));
    }
    out = { concept };
  }
  writePlainText(root, file, setInvestigationStatus(text, 'handed', `${target}:${work}`));
  return { slug, file, to: target, work, ok: true, problems: [], notes: [], ...out };
}

export function renderInvestigation(r, verb) {
  const lines = [];
  if (verb === 'start') return `sureship investigate: started ${r.file}. Fill in the symptom, then ask the developer for exact evidence, one request at a time.`;
  if (verb === 'hand') {
    if (!r.ok) return [`sureship investigate: couldn't hand "${r.slug}" to a ${r.to}:`, ...r.problems.map((p) => `  - ${p}`)].join('\n');
    lines.push(`sureship investigate: handed "${r.slug}" to the ${r.to} "${r.work}".`);
    if (r.to === 'fix') lines.push(`  Branch ${r.branch}, worktree ${r.worktree}. The fix skill takes it from here (/sureship:fix).`);
    else lines.push(`  The concept ${r.concept} starts from the cause. The idea skill takes it from here (/sureship:idea).`);
    lines.push(`  Commit ${r.file} so the team has the report.`);
    return lines.join('\n');
  }
  const head = verb === 'done'
    ? r.problems.length ? `sureship investigate: the root cause of "${r.slug}" isn't proven yet:` : `sureship investigate: the root cause of "${r.slug}" is found (status: found).`
    : r.problems.length ? `sureship investigate: ${r.file} has problems:` : r.ready ? `sureship investigate: ${r.file} is ready: \`sureship investigate done ${r.slug}\`` : `sureship investigate: ${r.file} is ${r.status}, and reads fine so far.`;
  lines.push(head, ...r.problems.map((p) => `  - ${p}`));
  for (const n of r.notes) lines.push(`  note: ${n}`);
  return lines.join('\n');
}
