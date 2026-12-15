// The clash check: the shared things a work item claims in its spec (migration numbers, ports,
// feature flags and files) against the claims in the specs on every open pull request.
//
// A migration number, a port or a flag can only be taken once, so a second claim is refused. A
// file can often be changed by two people at once, so a shared file is a warning that names both
// owners, who agree on an order.

import { readSections } from './concept.js';
import { SPEC_FILE, PROGRAM_FILE, SPEC_SECTION_NAMES, PROGRAM_SECTION_NAMES, claimsOf, phasesOf } from './spec.js';

const KINDS = ['migration', 'port', 'flag', 'file'];
/** Kinds that only one work item may hold. */
export const EXCLUSIVE = ['migration', 'port', 'flag'];

const WORK_SPEC = /^\.sureship\/work\/([a-z0-9][a-z0-9-]{0,62})\/(spec\.md|program\.md|phases\/[^/]+\.md)$/;

/** The work items whose spec files a pull request changes, from its list of changed files. */
export function specSlugsIn(files) {
  const slugs = new Set();
  for (const f of files ?? []) {
    const m = WORK_SPEC.exec(f);
    if (m) slugs.add(m[1]);
  }
  return [...slugs].sort();
}

/**
 * How two claims are compared. A migration that starts with a version is that version, each
 * part without leading zeros: a leading number (0042, 42, 0042_add_refunds and Django's
 * 0042_2_factor_auth are 42; Rails' 20261215000000_add is that number), Flyway's version
 * (V42__a and V42__b are 42, V1.1__a and V1_1__a are 1.1) or Laravel's timestamp
 * (2026_12_15_000000_add is 2026.12.15.0). A migration with no version is its name without
 * case. A flag ignores case and `-` against `_`; ports and files are compared as they are.
 */
export function claimKey({ kind, value }) {
  let v = String(value);
  if (kind === 'migration') {
    const parts = migrationVersion(v);
    v = parts ? parts.map((g) => g.replace(/^0+(?=\d)/, '')).join('.') : v.toLowerCase();
  } else if (kind === 'flag') v = v.toLowerCase().replace(/-/g, '_');
  return `${kind}:${v}`;
}

function migrationVersion(v) {
  const flyway = /^[Vv](\d+(?:[._]\d+)*)(?:__|$)/.exec(v);
  if (flyway) return flyway[1].split(/[._]/);
  const laravel = /^(\d{4})_(\d{2})_(\d{2})_(\d{6})(?![0-9A-Za-z])/.exec(v);
  if (laravel) return laravel.slice(1);
  const n = /^(\d+)(?![0-9A-Za-z])/.exec(v);
  return n ? [n[1]] : null;
}

/** The most phases read from one program on someone else's branch, and the largest file. */
export const MAX_PHASES = 50;
export const MAX_SPEC_BYTES = 512 * 1024;

/** Text from someone else's pull request, made safe to print on one line. */
export function plain(text, max = 120) {
  const t = String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

/**
 * The claims of one work item's spec, through `read(rel)` (text or null). Reads spec.md, or
 * program.md and its phases. Returns { file, claims, problems }, or null when there is no spec.
 */
export async function claimsOfWork(read, slug, { maxPhases = Infinity } = {}) {
  const folder = `.sureship/work/${slug}`;
  const problems = [];
  const claims = [];
  const take = (text, where) => {
    const body = readSections(text, SPEC_SECTION_NAMES).sections.Claims;
    if (body == null) {
      problems.push(`${where}: has no Claims section`);
      return;
    }
    const r = claimsOf(body);
    problems.push(...r.problems.map((x) => `${where}: ${x}`));
    claims.push(...r.claims.map((c) => ({ ...c, file: where })));
  };
  const spec = await read(`${folder}/${SPEC_FILE}`);
  if (spec != null) {
    take(spec, `${folder}/${SPEC_FILE}`);
    return { file: `${folder}/${SPEC_FILE}`, claims, problems };
  }
  const program = await read(`${folder}/${PROGRAM_FILE}`);
  if (program == null) return null;
  const phasesBody = readSections(program, PROGRAM_SECTION_NAMES).sections.Phases ?? '';
  const phases = phasesOf(phasesBody);
  problems.push(...phases.problems.map((x) => `${folder}/${PROGRAM_FILE}: ${x}`));
  if (phases.phases.length > maxPhases) problems.push(`${folder}/${PROGRAM_FILE}: lists ${phases.phases.length} phases; only the first ${maxPhases} were read`);
  for (const ph of phases.phases.slice(0, maxPhases)) {
    const text = await read(`${folder}/${ph}`);
    if (text == null) problems.push(`${folder}/${ph}: is listed in program.md but missing`);
    else take(text, `${folder}/${ph}`);
  }
  return { file: `${folder}/${PROGRAM_FILE}`, claims, problems };
}

/**
 * Compare a work item's claims with the claims of others: [{ pr, title, author, url, slug, claims }].
 * Returns { clashes, shared }: an exclusive claim someone else holds, and a file someone else claims.
 */
export function compareClaims(mine, others) {
  const clashes = [];
  const shared = [];
  for (const c of mine) {
    const key = claimKey(c);
    for (const o of others) {
      const theirs = o.claims.find((x) => claimKey(x) === key);
      if (!theirs) continue;
      const hit = { kind: c.kind, value: c.value, theirs: theirs.value, pr: o.pr ?? null, where: o.where, title: o.title ?? '', author: o.author ?? null, url: o.url ?? null, slug: o.slug };
      if (EXCLUSIVE.includes(c.kind)) clashes.push(hit);
      else if (o.pr != null) shared.push(hit); // a file on the base branch is in the code, not a claim on it
    }
  }
  return { clashes, shared };
}

const OWNER = { type: 'object', required: ['kind', 'value', 'pr', 'where', 'author', 'slug'], additionalProperties: false, properties: {
  kind: { type: 'string', enum: KINDS },
  value: { type: 'string', minLength: 1 },
  theirs: { type: 'string', minLength: 1 },
  pr: { type: ['integer', 'null'] },
  where: { type: 'string', minLength: 1 },
  title: { type: 'string' },
  author: { type: ['string', 'null'] },
  url: { type: ['string', 'null'] },
  slug: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$' },
} };

/** The JSON `sureship claims check --json` prints. */
export const claimsSchema = {
  type: 'object',
  required: ['slug', 'ok', 'file', 'claims', 'clashes', 'shared', 'read', 'problems'],
  additionalProperties: false,
  properties: {
    slug: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$' },
    ok: { type: 'boolean' },
    file: { type: ['string', 'null'] },
    claims: {
      type: 'array',
      items: { type: 'object', required: ['kind', 'value'], additionalProperties: false, properties: { kind: { type: 'string', enum: KINDS }, value: { type: 'string', minLength: 1 }, file: { type: 'string' } } },
    },
    clashes: { type: 'array', items: OWNER },
    shared: { type: 'array', items: OWNER },
    read: { type: 'array', items: { type: 'integer' } },
    base: { type: ['string', 'null'] },
    notes: { type: 'array', items: { type: 'string' } },
    posted: { type: 'array', items: { type: 'integer' } },
    problems: { type: 'array', items: { type: 'string' } },
  },
};
