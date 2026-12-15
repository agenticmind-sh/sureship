// `sureship spec new <name> [--program]`: start the work item's spec (or program) to fill in.
// `sureship spec check <name>`: is the spec complete, does it match the code at its anchor
// commit, and does every concept invariant have a gate? When it passes, the spec stage passes,
// tied to the exact file (and, for a program, every phase file).
//
// The spec starts only from a confirmed concept: a spec written before a person agreed on what
// to build is a guess.

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { writePlainText, pathKind, projectTree } from '../tree.js';
import { tryGit } from '../git.js';
import { PATHS } from '../state.js';
import { loadWork, workFile, recordPass } from '../work.js';
import { conceptConfirmation, conceptFile, signers } from './concept.js';
import { SPEC_FILE, PROGRAM_FILE, checkSpecFiles, blankSpec, stageDigest } from '../spec.js';
import { TO_FILL } from '../rules.js';

function workForSpec(root, slug) {
  const work = loadWork(root, slug);
  if (!work) throw new Error(`no work item "${slug}": start one with \`sureship work new ${slug} --path full\``);
  if (!PATHS[work.path]?.includes('spec')) {
    throw new Error(`work item "${slug}" is on the ${work.path} path, which has no spec stage: use the full path for work that needs a spec`);
  }
  return work;
}

/** The concept's text when it is confirmed as it is, read once through `read`. */
function confirmedConcept(root, slug, { config, env, read }) {
  let text;
  try {
    const buf = read(conceptFile(slug));
    text = buf == null ? null : buf.toString('utf8');
  } catch (e) {
    return { text: null, problem: e.message };
  }
  const c = text == null ? { confirmed: false, reason: `${conceptFile(slug)} is missing` } : conceptConfirmation(root, slug, { text, ...signers(root, { config, env }) });
  if (!c.confirmed) {
    return { text: null, problem: `the concept is not confirmed (${c.reason}): a spec starts from a confirmed concept. Run \`sureship concept ready ${slug}\`, then a person runs \`sureship concept confirm ${slug}\`` };
  }
  return { text, problem: null };
}

/** Reads each project file once, so what is checked is exactly what is recorded. */
function onceReader(root) {
  const tree = projectTree(root);
  const seen = new Map();
  return (rel) => {
    if (!seen.has(rel)) {
      try {
        seen.set(rel, { buf: tree.read(rel) });
      } catch (e) {
        seen.set(rel, { error: e });
      }
    }
    const got = seen.get(rel);
    if (got.error) throw got.error;
    return got.buf;
  };
}

/** Write a blank spec.md, or program.md with a first phase, for the person or agent to fill in. */
export function runSpecNew(root, { slug, program = false, config, env = process.env, log = console.log } = {}) {
  const work = workForSpec(root, slug);
  const concept = confirmedConcept(root, slug, { config, env, read: onceReader(root) });
  if (concept.problem) throw new Error(concept.problem);
  for (const name of [SPEC_FILE, PROGRAM_FILE, ...(program ? ['phases/01-first.md'] : [])]) {
    const rel = workFile(slug, name);
    if (pathKind(root, rel)) throw new Error(`${rel} already exists: edit it, or remove it first`);
  }
  const head = tryGit(['rev-parse', '--verify', 'HEAD'], root) || '';
  const title = work.title || slug;
  const written = [];
  if (!program) {
    const rel = workFile(slug, SPEC_FILE);
    writePlainText(root, rel, blankSpec(title, head));
    written.push(rel);
  } else {
    const rel = workFile(slug, PROGRAM_FILE);
    writePlainText(root, rel, blankProgram(title, head));
    const phase = workFile(slug, 'phases/01-first.md');
    writePlainText(root, phase, blankSpec(`${title}, phase 1`, head));
    written.push(rel, phase);
  }
  log?.(`sureship spec: wrote ${written.join(' and ')}. Fill it in from the concept and the code at ${head ? head.slice(0, 7) : 'the anchor commit'}, then run \`sureship spec check ${slug}\`.`);
  return { files: written, anchor: head || null };
}

function blankProgram(title, anchor) {
  return `# ${String(title).replace(/\s+/g, ' ').trim()}: program

## Anchor commit

${anchor || TO_FILL}

## Objective

<!-- What the whole program achieves, from the confirmed concept. -->

## Phases

- phases/01-first.md: ${TO_FILL}

## Out of scope

<!-- What the program leaves alone, or "None." -->
`;
}

/**
 * Check the work item's spec and, when it passes, pass the spec stage.
 * Returns { file, ok, problems, notes, anchor, tasks, rows, claims, phases, recorded }. With
 * `record: false` it only checks, and returns the digest it checked as `digest`.
 */
export function runSpecCheck(root, { slug, config, env = process.env, by, now = new Date(), record = true } = {}) {
  workForSpec(root, slug);
  const folder = workFile(slug, '').replace(/\/$/, '');
  const empty = { file: workFile(slug, SPEC_FILE), ok: false, notes: [], anchor: null, tasks: [], rows: [], claims: [], phases: [], recorded: false };
  const once = onceReader(root);
  const concept = confirmedConcept(root, slug, { config, env, read: once });
  if (concept.problem) return { ...empty, problems: [concept.problem] };
  const readProblems = [];
  const read = (rel) => {
    try {
      return once(rel);
    } catch (e) {
      readProblems.push(e.message);
      return null;
    }
  };
  // everything in phases/ but dotfiles, links included: a phase there that program.md doesn't list is never read
  const listPhases = () => {
    try {
      return readdirSync(join(root, folder, 'phases'), { withFileTypes: true }).filter((e) => !e.name.startsWith('.')).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    } catch {
      return [];
    }
  };
  const r = checkSpecFiles({ root, read, folder, conceptText: concept.text, listPhases });
  const problems = [...new Set([...readProblems, ...r.problems])];
  const notes = [];
  if (r.anchor && !problems.length) {
    const head = tryGit(['rev-parse', '--verify', 'HEAD'], root);
    const full = tryGit(['rev-parse', '--verify', `${r.anchor}^{commit}`], root);
    if (head && full && head !== full && tryGit(['merge-base', '--is-ancestor', full, head], root) === null) {
      notes.push(`the anchor commit ${r.anchor.slice(0, 7)} is not in the history of this checkout: check the paths still hold on the branch the build starts from`);
    }
  }
  const out = { ...r, problems, notes, ok: !problems.length, recorded: false };
  if (!out.ok) return out;
  // the build checks again before it starts, without writing anything
  if (!record) return { ...out, digest: stageDigest(once, r.file) };
  const { keys, repo } = signers(root, { config, env });
  try {
    const checked = stageDigest(once, r.file);
    recordPass(root, slug, 'spec', { file: r.file, by: (by || tryGit(['config', 'user.name'], root) || '').trim() || null, now, keys, repo, checked });
  } catch (e) {
    return { ...out, ok: false, problems: [e.message] };
  }
  return { ...out, recorded: true };
}

export function renderSpecCheck(r) {
  const out = [];
  if (r.ok) {
    const what = r.phases.length ? `${r.phases.length} phase${r.phases.length === 1 ? '' : 's'}, ` : '';
    out.push(`sureship spec: ${r.file} passes (${what}${r.tasks.length} task${r.tasks.length === 1 ? '' : 's'}, ${r.rows.length} verification row${r.rows.length === 1 ? '' : 's'}, anchored at ${r.anchor.slice(0, 7)}). The spec stage holds while it stays exactly as it is.`);
  } else {
    out.push(`sureship spec: ${r.file} does not pass:`);
    for (const p of r.problems) out.push(`  - ${p}`);
  }
  for (const n of r.notes) out.push(`  ${n}`);
  return out.join('\n');
}
