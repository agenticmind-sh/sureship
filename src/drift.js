// The spec a pull request is built from, and the drift check: the paths the pull request
// changes against the paths the spec names.
//
// A pull request is spec'd when its work item, read at the pull request's head, is linked to
// it and is on a path with a spec stage, or when its branch is `sureship/<name>` and the base
// branch has that work item on such a path. The verification rows the review must answer are
// the spec's rows at the head, and those of the base branch's copy of the same spec too, so a
// pull request can't drop a row the approved spec has.
//
// Drift is a finding, never a judgement call: a changed file no task's `Path:` line names, and
// a named path that is gone (not in the pull request's head, and not changed by it).

import { PATHS } from './state.js';
import { WORK_DIR, WORK_FILE } from './work.js';
import { SPEC_FILE, PROGRAM_FILE, SPEC_SECTION_NAMES, PROGRAM_SECTION_NAMES, tasksOf, verificationOf, phasesOf } from './spec.js';
import { readSections } from './concept.js';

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

/** The spec's tasks' paths and verification rows, through `read(rel)`. Null when there is no spec. */
async function readSpec(read, slug) {
  const folder = `${WORK_DIR}/${slug}`;
  const take = (text, out) => {
    const s = readSections(text, SPEC_SECTION_NAMES).sections;
    const tasks = s.Tasks != null ? tasksOf(s.Tasks) : { tasks: [], problems: [] };
    const table = s.Verification != null ? verificationOf(s.Verification) : { rows: [], problems: [] };
    for (const t of tasks.tasks) out.paths.push(...t.paths);
    out.rows.push(...table.rows.map((r) => ({ id: r.id, cells: r.cells })));
  };
  const spec = await read(`${folder}/${SPEC_FILE}`);
  if (spec != null) {
    const out = { file: `${folder}/${SPEC_FILE}`, paths: [], rows: [], problems: [] };
    take(spec, out);
    return out;
  }
  const program = await read(`${folder}/${PROGRAM_FILE}`);
  if (program == null) return null;
  const out = { file: `${folder}/${PROGRAM_FILE}`, paths: [], rows: [], problems: [] };
  const phases = phasesOf(readSections(program, PROGRAM_SECTION_NAMES).sections.Phases ?? '').phases;
  if (phases.length > MAX_PHASES) out.problems.push(`${out.file} lists ${phases.length} phases; only the first ${MAX_PHASES} were read`);
  for (const ph of phases.slice(0, MAX_PHASES)) {
    const text = await read(`${folder}/${ph}`);
    if (text == null) out.problems.push(`${folder}/${ph} is listed in ${PROGRAM_FILE} but missing`);
    else take(text, out);
  }
  return out;
}

/**
 * The spec a pull request is built from, read from GitHub. Returns null for a pull request
 * with no spec, or { slug, file, rows, paths, problems }. `rows` are the ids the review must
 * answer, head and base together, each with the text it has at the head (or the base).
 */
export async function specOfPull(gh, pr, files) {
  const slugs = new Set();
  for (const f of files) {
    const m = ITEM_FILE.exec(f);
    if (m) slugs.add(m[1]);
  }
  const fromBranch = BRANCH.exec(pr.headRef || '')?.[1] ?? null;
  if (fromBranch) slugs.add(fromBranch);
  const head = (rel) => gh.getFile(rel, pr.headSha);
  const base = (rel) => gh.getFile(rel, pr.baseRef);
  const found = [];
  for (const slug of [...slugs].sort()) {
    const rel = `${WORK_DIR}/${slug}/${WORK_FILE}`;
    const atHead = parseJson(await head(rel));
    const atBase = parseJson(await base(rel));
    const specced = (w) => Boolean(w && PATHS[w.path]?.includes('spec'));
    const mine = (atHead && atHead.pr === pr.number && specced(atHead)) || (slug === fromBranch && specced(atBase));
    if (mine) found.push({ slug, atHead, atBase });
  }
  if (!found.length) return null;
  if (found.length > 1) {
    return { slug: found.map((f) => f.slug).join(', '), file: null, rows: [], paths: [], problems: [`this pull request carries more than one spec'd work item (${found.map((f) => f.slug).join(', ')}): one pull request builds one spec`] };
  }
  const { slug, atHead, atBase } = found[0];
  const problems = [];
  if (atBase && atHead && atBase.path !== atHead.path) problems.push(`the pull request moves "${slug}" from the ${atBase.path} path to the ${atHead.path} path: a pull request can't change its own path`);
  const now = await readSpec(head, slug);
  const before = atBase ? await readSpec(base, slug) : null;
  if (!now) {
    return { slug, file: before?.file ?? null, rows: before?.rows ?? [], paths: before?.paths ?? [], problems: [...problems, `"${slug}" is on a path with a spec, but its pull request has no ${SPEC_FILE} or ${PROGRAM_FILE}`] };
  }
  problems.push(...now.problems, ...(before?.problems ?? []));
  const rows = [...now.rows];
  for (const r of before?.rows ?? []) if (!rows.some((x) => x.id === r.id)) rows.push(r);
  if (!rows.length) problems.push(`${now.file} has no verification rows at the pull request's head`);
  return { slug, file: now.file, rows, paths: now.paths, problems };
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
    if (file.startsWith(own)) continue;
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
export async function driftOfPull(gh, pr, files) {
  const spec = await specOfPull(gh, pr, files);
  if (!spec) return { spec: null, findings: [], problems: [] };
  const problems = [...spec.problems];
  if (!spec.file) return { spec, findings: [], problems };
  const tree = await gh.listTree(pr.headSha);
  if (tree.truncated) {
    problems.push(`GitHub listed only part of the files at ${pr.headSha.slice(0, 7)}, so the drift check can't tell which named paths are gone`);
    return { spec, findings: driftFindings({ pr: pr.number, spec, files, headPaths: null }), problems };
  }
  return { spec, findings: driftFindings({ pr: pr.number, spec, files, headPaths: tree.paths }), problems };
}

export const driftSchema = {
  type: 'object',
  required: ['schema', 'pr', 'headSha', 'spec', 'findings', 'problems'],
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
  },
};
