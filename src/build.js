// The build stage's files and rules: where a build runs (its branch and worktree), the
// contradiction report the coding agent writes when the code doesn't match the spec, and the
// pull request body that carries the spec's verification table.
//
// A contradiction is tied to the spec as it was when it was reported (its digest). Fixing the
// spec and passing `spec check` again changes the digest, which closes the report: the build
// goes on only from instructions that match the code.

import { join, isAbsolute, resolve } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync, renameSync } from 'node:fs';
import { assertValid } from './schema.js';
import { workFile } from './work.js';
import { tryGit } from './git.js';
import { screensSection } from './polish.js';

export const CONTRADICTIONS_FILE = 'contradictions.json';
export const DEFAULT_WORKTREES = '.sureship/worktrees';
export const VERIFICATION_MARK = '<!-- sureship:verification -->';
export const BODY_MARK = '<!-- sureship:build -->';

/** A fix stays small: past these, the change wants a spec (the full path). */
export const FIX_LIMITS = Object.freeze({ files: 10, lines: 400 });

const TEXT = { type: 'string', minLength: 1, maxLength: 2000 };

export const contradictionSchema = {
  type: 'object',
  required: ['file', 'symbol', 'expected', 'actual', 'spec', 'at'],
  additionalProperties: false,
  properties: {
    file: { type: 'string', minLength: 1, maxLength: 500 },
    symbol: { type: 'string', minLength: 1, maxLength: 300 },
    expected: TEXT,
    actual: TEXT,
    task: { type: ['integer', 'null'], min: 1 },
    spec: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
    at: { type: 'string', minLength: 1 },
    by: { type: ['string', 'null'] },
  },
};

export const contradictionsSchema = {
  type: 'object',
  required: ['schema', 'items'],
  additionalProperties: false,
  properties: {
    schema: { type: 'string', enum: ['sureship/contradictions@1'] },
    items: { type: 'array', items: contradictionSchema },
  },
};

/** The branch a work item builds on. */
export function branchFor(slug) {
  return `sureship/${slug}`;
}

/** The folder of the work item's worktree: the settings' "worktrees" (inside the project by default). */
export function worktreeFor(root, slug, config = {}) {
  const base = config.worktrees || DEFAULT_WORKTREES;
  return isAbsolute(base) ? join(base, slug) : resolve(root, base, slug);
}

/**
 * Keep a worktree folder inside the project out of git, in this clone only
 * (`.git/info/exclude`), so nothing has to be committed for it.
 */
export function excludeLocally(root, rel) {
  const common = tryGit(['rev-parse', '--git-common-dir'], root);
  if (!common) return false;
  const file = join(isAbsolute(common) ? common : join(root, common), 'info', 'exclude');
  const line = `/${rel.replace(/^\/+|\/+$/g, '')}/`;
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    // no exclude file yet
  }
  if (text.split('\n').includes(line)) return false;
  mkdirSync(join(file, '..'), { recursive: true });
  appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`);
  return true;
}

// ---- contradictions ------------------------------------------------------------

export function contradictionsFile(slug) {
  return workFile(slug, CONTRADICTIONS_FILE);
}

export function loadContradictions(root, slug) {
  const rel = contradictionsFile(slug);
  const full = join(root, rel);
  if (!existsSync(full)) return { schema: 'sureship/contradictions@1', items: [] };
  let data;
  try {
    data = JSON.parse(readFileSync(full, 'utf8'));
  } catch (e) {
    throw new Error(`${rel} is not valid JSON: ${e.message}`);
  }
  assertValid(data, contradictionsSchema, rel);
  return data;
}

export function saveContradictions(root, slug, data) {
  const rel = contradictionsFile(slug);
  assertValid(data, contradictionsSchema, rel);
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  const tmp = `${full}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  renameSync(tmp, full);
  return rel;
}

/**
 * Every report made on this branch: the file as it is now plus every committed version of it.
 * `build stop` commits each report, so deleting or editing the file doesn't take one back.
 */
export function reportedContradictions(root, slug) {
  const rel = contradictionsFile(slug);
  const items = [...loadContradictions(root, slug).items];
  const shas = (tryGit(['log', '--format=%H', '--', rel], root) || '').split('\n').filter(Boolean);
  for (const sha of shas) {
    const text = tryGit(['show', `${sha}:${rel}`], root);
    if (text == null) continue; // the commit that deleted it
    try {
      const data = JSON.parse(text);
      if (Array.isArray(data?.items)) items.push(...data.items.filter((c) => c && typeof c.spec === 'string'));
    } catch {
      // a broken version: the versions around it still count
    }
  }
  const seen = new Set();
  return {
    schema: 'sureship/contradictions@1',
    items: items.filter((c) => {
      const key = JSON.stringify([c.file, c.symbol, c.expected, c.actual, c.task ?? null, c.spec, c.at]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  };
}

/** Reports still open: those made against the spec as it is now. */
export function openContradictions(data, specDigest) {
  return data.items.filter((c) => c.spec === specDigest);
}

/** One line per report: the file, symbol, what the spec expects and what the code has. */
export function renderContradiction(c) {
  const task = c.task ? ` (task ${c.task})` : '';
  return `${c.file}, ${c.symbol}${task}: the spec expects ${c.expected}; the code has ${c.actual}`;
}

// ---- the pull request body -----------------------------------------------------

/** Text from the author or the spec can't carry a marker of ours: one is shown as text. */
const noMarks = (s) => String(s ?? '').replace(/<!--(\s*)sureship:/gi, '&lt;!--$1sureship:');
const cell = (s) => noMarks(s).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();

/**
 * The verification table for the pull request body, one row per spec row, with an empty
 * Result column the review fills in. The rows come from the spec exactly, so the reviewer
 * ticks what the spec asked for.
 */
export function verificationTable(rows) {
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.cells.length));
  const head = ['Id', 'What is checked', 'How', ...Array.from({ length: Math.max(0, width - 3) }, (_, i) => `More ${i + 1}`)].slice(0, width);
  const lines = [`| ${[...head, 'Result'].join(' | ')} |`, `|${[...head, 'Result'].map(() => '---').join('|')}|`];
  for (const r of rows) {
    const cells = [...r.cells, ...Array(width - r.cells.length).fill('')].map(cell);
    lines.push(`| ${[...cells, ''].join(' | ')} |`);
  }
  return lines.join('\n');
}

/**
 * The pull request body: what the work is, where its spec is, and for a build the
 * verification table. `summary` is the author's own words, kept as written.
 */
export function pullBody({ work, kind, specFile = null, specDigest = null, anchor = null, tasks = [], rows = [], phase = null, summary = '', screens = null }) {
  const out = [BODY_MARK];
  if (summary.trim()) out.push(noMarks(summary.trim()), '');
  if (kind === 'build') {
    const from = phase ? `phase \`${phase}\` of \`${specFile}\`` : `\`${specFile}\``;
    out.push(`**Work item:** \`${work.slug}\`, built from ${from} (${specDigest.slice(7, 19)}${anchor ? `, anchored at ${anchor.slice(0, 7)}` : ''}).`, '');
    if (tasks.length) {
      out.push('**Tasks**', '');
      tasks.forEach((t, i) => out.push(`${i + 1}. ${cell(String(t.text ?? '').split('\n')[0])}`));
      out.push('');
    }
    out.push('## Verification', '', VERIFICATION_MARK, verificationTable(rows), '', 'The review fills in Result for every row: pass, or fail with what it found.');
  } else {
    out.push(`**Work item:** \`${work.slug}\`, a small fix with no spec (review-only path).`);
  }
  if (work.investigation) out.push('', `**Root cause:** found in the investigation \`.sureship/investigations/${work.investigation}.md\`.`);
  if (screens) out.push('', screensSection({ slug: work.slug, ...screens }));
  return out.join('\n');
}

/**
 * Whether a body's verification table has the spec's rows, by id, in order. With `empty`,
 * also that no result is filled in yet.
 */
export function tableMatches(body, rows, { empty = true } = {}) {
  const found = tableInBody(body);
  return Boolean(found) && found.length === rows.length && found.every((f, i) => f.id === rows[i].id && (!empty || f.result === ''));
}

/** The author's own words in a body: what comes before any marker of ours. */
export function authorText(body) {
  const text = String(body ?? '');
  const at = Math.min(...[BODY_MARK, VERIFICATION_MARK].map((m) => text.indexOf(m)).filter((i) => i !== -1), text.length);
  return text.slice(0, at).trim();
}

/** The rows of the verification table in a pull request body, or null when it has none. */
export function tableInBody(body) {
  const text = String(body ?? '');
  const at = text.lastIndexOf(VERIFICATION_MARK); // ours comes after the author's words
  if (at === -1) return null;
  const lines = text.slice(at + VERIFICATION_MARK.length).split(/\r?\n/).map((l) => l.trim());
  const start = lines.findIndex((l) => l.startsWith('|'));
  if (start === -1) return [];
  const rows = [];
  for (const l of lines.slice(start + 2)) {
    if (!l.startsWith('|')) break;
    const cells = l.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
    rows.push({ id: cells[0], cells: cells.slice(0, -1), result: cells.at(-1) });
  }
  return rows;
}

/** What `build start`, `fix start` and `build open` print with --json. */
export const buildResultSchema = {
  type: 'object',
  required: ['slug', 'kind', 'ok', 'branch', 'base', 'worktree', 'pr', 'url', 'rows', 'problems', 'notes'],
  additionalProperties: false,
  properties: {
    slug: { type: 'string', minLength: 1 },
    kind: { type: 'string', enum: ['build', 'fix'] },
    ok: { type: 'boolean' },
    branch: { type: ['string', 'null'] },
    base: { type: ['string', 'null'] },
    worktree: { type: ['string', 'null'] },
    pr: { type: ['integer', 'null'] },
    url: { type: ['string', 'null'] },
    rows: { type: 'integer', min: 0 },
    phase: { type: 'string', pattern: '^phases/[a-z0-9][a-z0-9-]{0,62}\\.md$' },
    body: { type: 'string' },
    // polish start: the screens the work changes (src/polish.js)
    screens: { type: 'array', items: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, where: { type: ['string', 'null'] } } } },
    problems: { type: 'array', items: { type: 'string' } },
    notes: { type: 'array', items: { type: 'string' } },
  },
};

/** What `build stop` prints with --json. */
export const buildStopSchema = {
  type: 'object',
  required: ['file', 'contradiction', 'open'],
  additionalProperties: false,
  properties: {
    file: { type: 'string', minLength: 1 },
    contradiction: contradictionSchema,
    open: { type: 'integer', min: 1 },
  },
};
