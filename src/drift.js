// The spec a pull request is built from, and the drift check: the paths the pull request
// changes against the paths the spec names.
//
// A pull request is spec'd when it is a work item's own (see readPull) and the item is on a
// path with a spec stage. The verification rows the review must answer are the spec's rows at
// the head. A change to the plan (spec, program, phases or concept) needs a person's approval,
// so the head's spec is the approved one once the pull request can merge.
//
// Drift is a finding, never a judgement call: a changed file no task's `Path:` line names, and
// a named path that is gone (not in the pull request's head, and not changed by it).

import { PATHS } from './state.js';
import { WORK_DIR, WORK_FILE } from './work.js';
import { SPEC_FILE, PROGRAM_FILE, SPEC_SECTION_NAMES, PROGRAM_SECTION_NAMES, tasksOf, verificationOf, phasesOf } from './spec.js';
import { readSections, CONCEPT_FILE, CONFIRMATION_FILE } from './concept.js';

const ITEM_FILE = /^\.sureship\/work\/([a-z0-9][a-z0-9-]{0,62})\//;
const BRANCH = /^sureship\/([a-z0-9][a-z0-9-]{0,62})$/;
/** At most this many phases of a program are read. */
const MAX_PHASES = 50;

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Whether a work item is on a path with a spec stage. */
const specced = (w) => Boolean(w && typeof w.path === 'string' && Object.hasOwn(PATHS, w.path) && PATHS[w.path].includes('spec'));

/**
 * The spec's tasks' paths and verification rows, through `read(rel)`, with the text of every
 * file it was read from (to tell whether a pull request changed it). Null when there is no spec.
 */
async function readSpec(read, slug) {
  const folder = `${WORK_DIR}/${slug}`;
  const take = (rel, text, out) => {
    out.texts[rel] = text;
    const s = readSections(text, SPEC_SECTION_NAMES).sections;
    const tasks = s.Tasks != null ? tasksOf(s.Tasks) : { tasks: [], problems: [`${rel} has no Tasks section`] };
    const table = s.Verification != null ? verificationOf(s.Verification) : { rows: [], problems: [`${rel} has no Verification section`] };
    for (const t of tasks.tasks) out.paths.push(...t.paths);
    out.rows.push(...table.rows.map((r) => ({ id: r.id, cells: r.cells })));
    for (const p of [...tasks.problems, ...table.problems]) out.problems.push(`${rel}: ${p}`);
  };
  const specRel = `${folder}/${SPEC_FILE}`;
  const spec = await read(specRel);
  if (spec != null) {
    const out = { file: specRel, paths: [], rows: [], problems: [], texts: {} };
    take(specRel, spec, out);
    return out;
  }
  const programRel = `${folder}/${PROGRAM_FILE}`;
  const program = await read(programRel);
  if (program == null) return null;
  const out = { file: programRel, paths: [], rows: [], problems: [], texts: { [programRel]: program } };
  const listed = phasesOf(readSections(program, PROGRAM_SECTION_NAMES).sections.Phases ?? '');
  for (const p of listed.problems) out.problems.push(`${programRel}: ${p}`);
  const phases = listed.phases;
  if (phases.length > MAX_PHASES) out.problems.push(`${out.file} lists ${phases.length} phases; only the first ${MAX_PHASES} were read`);
  for (const ph of phases.slice(0, MAX_PHASES)) {
    const rel = `${folder}/${ph}`;
    const text = await read(rel);
    if (text == null) out.problems.push(`${rel} is listed in ${PROGRAM_FILE} but missing`);
    else take(rel, text, out);
  }
  return out;
}

/** The concept files beside a spec: part of the plan a person approves. */
const CONCEPT_FILES = [CONCEPT_FILE, CONFIRMATION_FILE];

/** The text of every file of an item's plan: its spec (or program and phases) and its concept. */
async function planTexts(read, slug, spec) {
  const texts = { ...(spec?.texts ?? {}) };
  for (const f of CONCEPT_FILES) {
    const rel = `${WORK_DIR}/${slug}/${f}`;
    const text = await read(rel);
    if (text != null) texts[rel] = text;
  }
  return texts;
}

/** The files whose text differs between two plans, sorted. */
function differ(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => a[f] !== b[f]).sort();
}

const listOf = (files) => `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''}`;

/**
 * What a pull request does to the work items it touches. Returns { spec, signoff }.
 *
 * - spec: null for a pull request with no spec, or { slug, file, rows, paths, problems }.
 *   A pull request is an item's own when the item's work.json at the head links it, or when
 *   its branch is `sureship/<name>` in this repository (a fork's branch name says nothing) and
 *   the head has the item's build record. It is spec'd when that item is on a path with a spec
 *   stage at the base or at the head.
 * - signoff: changes a person must approve on the head commit: a change to the item's plan
 *   (its spec, program, phases or concept), and any change to the folder of a spec'd work item
 *   that isn't this pull request's own.
 *
 * opts.base is the commit the head is compared with (where the branch left the base branch,
 * or the base just before a merge); opts.tip, when given, is the base branch now, so a plan
 * that changed there since the branch left it is noticed.
 */
export async function readPull(gh, pr, files, opts = {}) {
  const baseRef = opts.base || pr.baseRef;
  const slugs = new Set();
  for (const f of files) {
    const m = ITEM_FILE.exec(f);
    if (m) slugs.add(m[1]);
  }
  const sameRepo = !pr.headRepo || pr.headRepo === gh.repo;
  const fromBranch = sameRepo ? BRANCH.exec(pr.headRef || '')?.[1] ?? null : null;
  if (fromBranch) slugs.add(fromBranch);
  const head = (rel) => gh.getFile(rel, pr.headSha);
  const base = (rel) => gh.getFile(rel, baseRef);
  const found = [];
  const signoff = [];
  for (const slug of [...slugs].sort()) {
    const folder = `${WORK_DIR}/${slug}`;
    const rel = `${folder}/${WORK_FILE}`;
    const atHead = parseJson(await head(rel));
    const atBase = parseJson(await base(rel));
    const linked = Boolean(atHead && atHead.pr === pr.number);
    // its build branch: the head has the build record, or has dropped the work item the base has
    const building = slug === fromBranch && (atHead?.build?.kind === 'build' || (!atHead && specced(atBase)));
    const mine = linked || building;
    if (mine && (specced(atBase) || specced(atHead))) found.push({ slug, atHead, atBase });
    else if ((specced(atBase) || specced(atHead)) && files.some((f) => f.startsWith(`${folder}/`))) {
      signoff.push(`the pull request changes ${folder}, the plan of a work item built from a spec, outside its build's pull request`);
    }
  }
  if (!found.length) return { spec: null, signoff };
  if (found.length > 1) {
    return { spec: { slug: found.map((f) => f.slug).join(', '), file: null, rows: [], paths: [], problems: [`this pull request carries more than one spec'd work item (${found.map((f) => f.slug).join(', ')}): one pull request builds one spec`] }, signoff };
  }
  const { slug, atHead, atBase } = found[0];
  const rel = `${WORK_DIR}/${slug}/${WORK_FILE}`;
  const problems = [];
  if (atBase && !atHead) problems.push(`the pull request deletes ${rel}, so "${slug}" has no work item at its head`);
  if (atBase && atHead && atBase.path !== atHead.path) problems.push(`the pull request moves "${slug}" from the ${atBase.path} path to the ${atHead.path} path: a pull request can't change its own path`);
  const now = await readSpec(head, slug);
  const before = atBase ? await readSpec(base, slug) : null;
  // a change to the plan goes through a person
  const changed = differ(await planTexts(head, slug, now), atBase ? await planTexts(base, slug, before) : {});
  if (changed.length) signoff.push(`the pull request changes the plan it is built from (${listOf(changed)})`);
  // the plan moved on the base branch after this branch left it: the review would read an old one
  if (opts.tip && opts.tip !== baseRef && atBase) {
    const tip = (r) => gh.getFile(r, opts.tip);
    const moved = differ(await planTexts(tip, slug, await readSpec(tip, slug)), await planTexts(base, slug, before));
    if (moved.length) problems.push(`the plan changed on ${opts.tip} after this branch left it (${listOf(moved)}): bring ${opts.tip} into the branch, so the review reads the current plan`);
  }
  if (!now) {
    return { spec: { slug, file: before?.file ?? null, rows: before?.rows ?? [], paths: before?.paths ?? [], problems: [...problems, `"${slug}" is on a path with a spec, but its pull request has no ${SPEC_FILE} or ${PROGRAM_FILE}`] }, signoff };
  }
  // the head's spec is the one checked: a change to it, rows included, needs a person (above)
  problems.push(...now.problems);
  if (!now.rows.length) problems.push(`${now.file} has no verification rows at the pull request's head`);
  const listed = files.listed ?? files.length;
  if (typeof pr.changedFiles === 'number' && pr.changedFiles > listed) {
    problems.push(`GitHub listed only ${listed} of the ${pr.changedFiles} files this pull request changes, so the drift check can't see them all`);
  }
  return { spec: { slug, file: now.file, rows: now.rows, paths: now.paths, problems }, signoff };
}

/** The spec a pull request is built from: `readPull(...).spec`. */
export async function specOfPull(gh, pr, files, opts) {
  return (await readPull(gh, pr, files, opts)).spec;
}

/** Whether a named path covers a changed file: the file itself, or a file in that folder. */
function covers(named, file) {
  return file === named.path || file.startsWith(`${named.path}/`);
}

/**
 * The drift findings, in the verdict's finding shape: a changed file the spec doesn't name,
 * and a named path that isn't in the head and isn't changed by the pull request.
 * `headPaths` is every file in the pull request's head, or null when it isn't known (then
 * only the changed files are checked).
 */
export function driftFindings({ pr, spec, files, headPaths }) {
  const findings = [];
  const own = `${WORK_DIR}/${spec.slug}/`;
  const add = (f) => findings.push({ id: `D${findings.length + 1}`, severity: 'major', line: 1, tags: ['drift'], repro: `sureship drift ${pr}`, ...f });
  for (const file of [...files].sort()) {
    // the work item's own records (markdown and JSON) are the plan, not the build
    if (file.startsWith(own) && /\.(md|json)$/.test(file)) continue;
    if (spec.paths.some((p) => covers(p, file))) continue;
    add({
      title: `${file} is changed, but the spec doesn't name it`,
      file,
      problem: `No task in ${spec.file} has ${file} (or a folder it is in) on its \`Path:\` line, so the approved instructions don't cover this change.`,
      fix: `Take the change out, or add the path to the task it belongs to in ${spec.file}, pass \`sureship spec check ${spec.slug}\` again and get the change approved.`,
    });
  }
  if (!headPaths) return findings;
  const present = new Set(headPaths);
  const seen = new Set();
  for (const p of spec.paths) {
    if (seen.has(p.path)) continue;
    seen.add(p.path);
    const there = present.has(p.path) || headPaths.some((h) => h.startsWith(`${p.path}/`));
    const changed = files.some((f) => covers(p, f));
    if (there || changed) continue;
    add({
      title: `${p.path} is named in the spec, but it isn't in the pull request`,
      file: spec.file,
      problem: p.isNew
        ? `A task in ${spec.file} says it adds ${p.path}, but the pull request doesn't have it.`
        : `A task in ${spec.file} names ${p.path}, which the pull request's head doesn't have and the pull request doesn't change: the spec is out of date.`,
      fix: p.isNew ? `Add ${p.path}, or take it out of the task in ${spec.file}.` : `Put the right path in ${spec.file} and pass \`sureship spec check ${spec.slug}\` again.`,
    });
  }
  return findings;
}

/**
 * The drift check for a pull request, read from GitHub. Returns { spec, findings, problems }:
 * spec is null for a pull request with no spec, and then there are no findings.
 */
export async function driftOfPull(gh, pr, files, opts = {}) {
  const { spec, signoff } = await readPull(gh, pr, files, opts);
  if (!spec) return { spec: null, findings: [], problems: [], signoff, notes: [] };
  const problems = [...spec.problems];
  if (!spec.file) return { spec, findings: [], problems, signoff, notes: [] };
  const tree = await gh.listTree(pr.headSha);
  if (tree.truncated) {
    const notes = [`GitHub listed only part of the files at ${pr.headSha.slice(0, 7)}, so the drift check didn't look for named paths that are gone`];
    return { spec, findings: driftFindings({ pr: pr.number, spec, files, headPaths: null }), problems, signoff, notes };
  }
  return { spec, findings: driftFindings({ pr: pr.number, spec, files, headPaths: tree.paths }), problems, signoff, notes: [] };
}

export const driftSchema = {
  type: 'object',
  required: ['schema', 'pr', 'headSha', 'spec', 'findings', 'problems', 'signoff', 'notes'],
  additionalProperties: false,
  properties: {
    schema: { type: 'string', enum: ['sureship/drift@1'] },
    pr: { type: 'integer', min: 1 },
    headSha: { type: 'string', pattern: '^[0-9a-f]{40}$' },
    spec: {
      type: ['object', 'null'],
      required: ['slug', 'file', 'rows', 'paths'],
      properties: {
        slug: { type: 'string' },
        file: { type: ['string', 'null'] },
        rows: { type: 'array', items: { type: 'object', required: ['id', 'cells'], properties: { id: { type: 'string' }, cells: { type: 'array', items: { type: 'string' } } } } },
        paths: { type: 'array', items: { type: 'object', required: ['path'], properties: { path: { type: 'string' }, isNew: { type: 'boolean' }, dir: { type: 'boolean' } } } },
      },
    },
    findings: { type: 'array', items: { type: 'object', required: ['id', 'severity', 'title', 'file', 'line'] } },
    problems: { type: 'array', items: { type: 'string' } },
    signoff: { type: 'array', items: { type: 'string' } },
    notes: { type: 'array', items: { type: 'string' } },
  },
};
