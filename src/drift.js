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
import { signoffTasks, phaseState, phasesAfter, phaseBranch } from './program.js';

const ITEM_FILE = /^\.sureship\/work\/([a-z0-9][a-z0-9-]{0,62})\//;
// a build's branch, or a program phase's: sureship/<name>/<phase>
const BRANCH = /^sureship\/([a-z0-9][a-z0-9-]{0,62})(?:\/([a-z0-9][a-z0-9-]{0,62}))?$/;
/** At most this many changed files of another item's folder are looked up on the base. */
const MAX_TOUCHED = 50;
/** At most this many phases of a program are read. */
const MAX_PHASES = 50;

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** A test file by its name or folder: test/a.js, src/a.test.js, a_spec.rb, test_a.py. */
const TEST_DIR = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'e2e']);
const isTest = (t) => t.split('/').slice(0, -1).some((x) => TEST_DIR.has(x.toLowerCase())) || /[._-](test|spec)\.[A-Za-z0-9]{1,6}$/i.test(t) || /(^|\/)test_[^/]+\.[A-Za-z0-9]{1,6}$/i.test(t) || /[a-z0-9](Test|Tests)\.[A-Za-z0-9]{1,6}$/.test(t);

/**
 * The test files a task's `Gate:` line names, such as `test/orders.test.js` in
 * "node --test test/orders.test.js (I1)": the build may change the tests its gates run.
 * A script or a manifest the gate names (scripts/check.js, package.json) isn't one.
 */
export function gateFiles(gate) {
  const out = [];
  for (const raw of String(gate ?? '').split(/[\s`'"(),;]+/)) {
    const t = raw.replace(/[.:]+$/, '');
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/.test(t)) continue;
    if (!t.includes('/') && !/\.[A-Za-z0-9]{1,6}$/.test(t)) continue; // a word, not a file
    if (t.split('/').some((x) => x === '..' || x === '.git' || x === '.sureship')) continue;
    if (!/\.[A-Za-z0-9]{1,6}$/.test(t.split('/').pop())) continue; // a file, never a folder
    if (!isTest(t)) continue;
    out.push(t);
  }
  return out;
}

/** Whether a work.json at the head differs from the base's only by stage receipts the base doesn't have. */
function onlyNewReceipts(was, now) {
  if (!was || !now || typeof was !== 'object' || typeof now !== 'object') return false;
  const passedWas = was.passed && typeof was.passed === 'object' ? was.passed : {};
  const passedNow = now.passed && typeof now.passed === 'object' ? now.passed : {};
  for (const [k, v] of Object.entries(passedWas)) if (JSON.stringify(passedNow[k]) !== JSON.stringify(v)) return false;
  const rest = (w) => JSON.stringify(Object.fromEntries(Object.entries(w).filter(([k]) => k !== 'passed').sort(([a], [b]) => (a < b ? -1 : 1))));
  return rest(was) === rest(now);
}

/** Whether a work item is on a path with a spec stage. */
const specced = (w) => Boolean(w && typeof w.path === 'string' && Object.hasOwn(PATHS, w.path) && PATHS[w.path].includes('spec'));

/**
 * The spec's tasks' paths and verification rows, through `read(rel)`, with the text of every
 * file it was read from (to tell whether a pull request changed it). Null when there is no spec.
 */
async function readSpec(read, slug, { phase = null } = {}) {
  const folder = `${WORK_DIR}/${slug}`;
  const seen = new Set(); // row ids of every phase read so far
  const take = (rel, text, out, own = true) => {
    out.texts[rel] = text;
    const s = readSections(text, SPEC_SECTION_NAMES).sections;
    const tasks = s.Tasks != null ? tasksOf(s.Tasks) : { tasks: [], problems: [`${rel} has no Tasks section`] };
    const table = s.Verification != null ? verificationOf(s.Verification) : { rows: [], problems: [`${rel} has no Verification section`] };
    // a phase's pull request is checked against its own phase; the others are only read for their problems
    if (own) {
      for (const t of tasks.tasks) {
        out.paths.push(...t.paths);
        out.gateFiles.push(...gateFiles(t.gate));
      }
      out.signoffs.push(...signoffTasks(tasks.tasks));
    }
    const earlier = new Set(seen); // rows from the phases before this one
    for (const r of table.rows) {
      if (earlier.has(r.id)) out.problems.push(`${rel}: verification row ${r.id} is already in an earlier phase: number the rows across the whole program`);
      else {
        seen.add(r.id);
        if (own) out.rows.push({ id: r.id, cells: r.cells });
      }
    }
    for (const p of [...tasks.problems, ...table.problems]) out.problems.push(`${rel}: ${p}`);
  };
  const specRel = `${folder}/${SPEC_FILE}`;
  const programRel = `${folder}/${PROGRAM_FILE}`;
  const spec = await read(specRel);
  const program = await read(programRel);
  if (spec != null) {
    const out = { file: specRel, phase: null, phases: [], paths: [], gateFiles: [], rows: [], signoffs: [], problems: [], texts: {} };
    take(specRel, spec, out);
    if (program != null) {
      out.texts[programRel] = program;
      out.problems.push(`${folder} has both ${SPEC_FILE} and ${PROGRAM_FILE}: keep one`);
    }
    return out;
  }
  if (program == null) return null;
  const listed = phasesOf(readSections(program, PROGRAM_SECTION_NAMES).sections.Phases ?? '');
  const out = { file: programRel, phase, phases: listed.phases, paths: [], gateFiles: [], rows: [], signoffs: [], problems: [], texts: { [programRel]: program } };
  for (const p of listed.problems) out.problems.push(`${programRel}: ${p}`);
  const phases = listed.phases;
  if (phases.length > MAX_PHASES) out.problems.push(`${out.file} lists ${phases.length} phases; only the first ${MAX_PHASES} were read`);
  for (const ph of phases.slice(0, MAX_PHASES)) {
    const rel = `${folder}/${ph}`;
    const text = await read(rel);
    if (text == null) out.problems.push(`${rel} is listed in ${PROGRAM_FILE} but missing`);
    else take(rel, text, out, !phase || ph === phase);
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
  const slugs = new Set();
  for (const f of files) {
    const m = ITEM_FILE.exec(f);
    if (m) slugs.add(m[1]);
  }
  const sameRepo = !pr.headRepo || pr.headRepo === gh.repo;
  const branch = sameRepo ? BRANCH.exec(pr.headRef || '') : null;
  const fromBranch = branch?.[1] ?? null;
  if (fromBranch) slugs.add(fromBranch);
  if (!slugs.size) return { spec: null, signoff: [] };
  // where the branch left the base branch, looked up only for a pull request that touches a work item
  const baseRef = opts.base || (opts.findBase && (await gh.mergeBase?.(pr.baseRef, pr.headSha))) || pr.baseRef;
  const head = (rel) => gh.getFile(rel, pr.headSha);
  const base = (rel) => gh.getFile(rel, baseRef);
  const found = [];
  const signoff = [];
  for (const slug of [...slugs].sort()) {
    const folder = `${WORK_DIR}/${slug}`;
    const rel = `${folder}/${WORK_FILE}`;
    const atHead = parseJson(await head(rel));
    const atBase = parseJson(await base(rel));
    // a build's pull request comes from this repository, never a fork
    const linked = sameRepo && Boolean(atHead && atHead.pr === pr.number);
    // its build branch: the head has the build record, or has dropped the work item the base has
    const building = slug === fromBranch && (atHead?.build?.kind === 'build' || (!atHead && specced(atBase)));
    if ((linked || building) && (specced(atBase) || specced(atHead))) found.push({ slug, atHead, atBase });
    else if (specced(atBase)) {
      // outside its build, a change to what the base already has for a spec'd item is a change of
      // course; once the item has a plan, so is any new file beside it (a spec beside a program)
      const touched = files.filter((f) => f.startsWith(`${folder}/`)).sort();
      let existing = touched.length > MAX_TOUCHED;
      if (touched.length && !existing) existing = (await base(`${folder}/${SPEC_FILE}`)) != null || (await base(`${folder}/${PROGRAM_FILE}`)) != null;
      for (const f of touched.slice(0, MAX_TOUCHED)) {
        if (existing) break;
        const was = await base(f);
        // a stage check that passes records a new receipt in work.json: landing the plan's first version
        existing = was != null && !(f === rel && onlyNewReceipts(parseJson(was), atHead));
      }
      if (existing) signoff.push(`the pull request changes ${folder}, the record of a work item built from a spec, outside its build's pull request`);
    }
  }
  if (!found.length) return { spec: null, signoff };
  if (found.length > 1) {
    return { spec: { slug: found.map((f) => f.slug).join(', '), file: null, rows: [], paths: [], gateFiles: [], problems: [`this pull request carries more than one spec'd work item (${found.map((f) => f.slug).join(', ')}): one pull request builds one spec`] }, signoff };
  }
  const { slug, atHead, atBase } = found[0];
  const folder = `${WORK_DIR}/${slug}`;
  const rel = `${folder}/${WORK_FILE}`;
  const problems = [];
  if (atBase && !atHead) problems.push(`the pull request deletes ${rel}, so "${slug}" has no work item at its head`);
  if (atBase && atHead && atBase.path !== atHead.path) problems.push(`the pull request moves "${slug}" from the ${atBase.path} path to the ${atHead.path} path: a pull request can't change its own path`);
  // a program's pull request builds one phase: the one its build record names
  const headPhase = typeof atHead?.build?.phase === 'string' ? atHead.build.phase : null;
  const now = await readSpec(head, slug, { phase: headPhase });
  const before = atBase ? await readSpec(base, slug) : null;
  if (now?.file?.endsWith(`/${PROGRAM_FILE}`)) problems.push(...phaseProblems({ slug, now, headPhase, atHead, atBase, headRef: pr.headRef || '' }));
  else if (headPhase) problems.push(`${rel} says this pull request builds ${headPhase}, but "${slug}" has no ${PROGRAM_FILE}`);
  else if (slug === fromBranch && branch?.[2]) problems.push(`the branch is for a phase (${branch[2]}), but "${slug}" is built from one ${SPEC_FILE}: its branch is sureship/${slug}`);
  const headPlan = await planTexts(head, slug, now);
  const basePlan = atBase ? await planTexts(base, slug, before) : {};
  // a change to a plan the base already has goes through a teammate, a new file beside it included
  // (a phase the base was missing); a new plan where the base had none is its first version
  const changed = before ? differ(headPlan, basePlan) : Object.keys(basePlan).filter((f) => headPlan[f] !== basePlan[f]).sort();
  if (changed.length) signoff.push(`the pull request changes the plan it is built from (${listOf(changed)})`);
  // the plan moved on the base branch after this branch left it: the review would read an old one
  if (opts.tip && opts.tip !== baseRef && atBase) {
    const tip = (r) => gh.getFile(r, opts.tip);
    const moved = differ(await planTexts(tip, slug, await readSpec(tip, slug)), basePlan);
    if (moved.length) problems.push(`the plan changed on ${opts.tip} after this branch left it (${listOf(moved)}): bring ${opts.tip} into the branch, so the review reads the current plan`);
  }
  if (!now) {
    return { spec: { slug, file: before?.file ?? null, phase: null, rows: before?.rows ?? [], paths: before?.paths ?? [], gateFiles: before?.gateFiles ?? [], signoffs: [], problems: [...problems, `"${slug}" is on a path with a spec, but its pull request has no ${SPEC_FILE} or ${PROGRAM_FILE}`] }, signoff };
  }
  // the head's spec is the one checked: a change to it, rows included, needs a teammate (above)
  problems.push(...now.problems);
  if (!now.rows.length) problems.push(`${now.phase ? `${folder}/${now.phase}` : now.file} has no verification rows at the pull request's head`);
  return { spec: { slug, file: now.file, phase: now.phase, rows: now.rows, paths: now.paths, gateFiles: now.gateFiles, signoffs: now.signoffs, problems }, signoff };
}

/**
 * The problems of a program's pull request: it builds one phase, the next one the base hasn't
 * built, on that phase's branch, and its record of the phases before it is the base's.
 */
function phaseProblems({ slug, now, headPhase, atHead, atBase, headRef }) {
  const rel = `${WORK_DIR}/${slug}/${WORK_FILE}`;
  if (!headPhase) return [`"${slug}" is a program: each phase is built in a pull request of its own, started with \`sureship program build ${slug}\``];
  const out = [];
  if (!now.phases.includes(headPhase)) return [`${rel} says this pull request builds ${headPhase}, which ${PROGRAM_FILE} doesn't list`];
  const expected = phaseState(now.phases, atBase).next;
  if (headPhase !== expected) {
    out.push(expected
      ? `this pull request builds ${headPhase}, but the next phase of the program on the base is ${expected}: phases are built in the order ${PROGRAM_FILE} lists them`
      : `this pull request builds ${headPhase}, but the base has already built every phase of the program`);
  }
  if (JSON.stringify(atHead.phases ?? []) !== JSON.stringify(phasesAfter(atBase))) out.push(`${rel} lists the phases built before this one differently from the base: a phase's pull request can't change what earlier phases did`);
  // the phase's own branch, so `program next` and `program build` find its pull request
  const want = phaseBranch(slug, headPhase);
  if (headRef !== want) out.push(`the branch is ${headRef || 'unknown'}, but ${rel} says this pull request builds ${headPhase}, whose branch is ${want}`);
  return out;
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
export function driftFindings({ pr, spec: whole, files, headPaths }) {
  const findings = [];
  // a phase's findings name its own file, where its tasks are
  const spec = whole.phase ? { ...whole, file: `${WORK_DIR}/${whole.slug}/${whole.phase}` } : whole;
  const own = `${WORK_DIR}/${spec.slug}/`;
  const add = (f) => findings.push({ id: `D${findings.length + 1}`, severity: 'major', line: 1, tags: ['drift'], repro: `sureship drift ${pr}`, ...f });
  for (const file of [...files].sort()) {
    // the work item's own records (markdown and JSON) are the plan, not the build
    if (file.startsWith(own) && /\.(md|json)$/.test(file)) continue;
    if (spec.paths.some((p) => covers(p, file))) continue;
    if ((spec.gateFiles || []).includes(file)) continue; // a test a task's gate runs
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
        gateFiles: { type: 'array', items: { type: 'string' } },
        // the phase of a program the pull request builds
        phase: { type: ['string', 'null'] },
        // tasks whose exit gate a person signs off (src/program.js), numbered in their spec or phase
        signoffs: { type: 'array', items: { type: 'object', required: ['task', 'text'], properties: { task: { type: 'integer', min: 1 }, text: { type: 'string' } } } },
      },
    },
    findings: { type: 'array', items: { type: 'object', required: ['id', 'severity', 'title', 'file', 'line'] } },
    problems: { type: 'array', items: { type: 'string' } },
    signoff: { type: 'array', items: { type: 'string' } },
    notes: { type: 'array', items: { type: 'string' } },
  },
};
