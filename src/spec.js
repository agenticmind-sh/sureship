// The spec: the instructions a build follows, written against one commit of the code.
//
// A work item's spec is `.sureship/work/<slug>/spec.md`, or `program.md` with one spec per
// phase in `phases/` for work bigger than one pull request. The check is strict: anything it
// can't read for certain is refused, never guessed, because the build follows only this file.

import { dirname, posix } from 'node:path';
import { TO_FILL } from './rules.js';
import {
  readSections,
  structureProblems,
  listItems,
  outsideItems,
  visibleLines,
  field,
  fieldLine,
  brief,
  parseConcept,
  HTML_BLOCK,
  invariantsOf,
  stripComments,
  COMMENT_MARK,
} from './concept.js';
import { digestOf, hasCommit, pathKind, insideProject } from './tree.js';
import { tryGit } from './git.js';

export const SPEC_FILE = 'spec.md';
export const PROGRAM_FILE = 'program.md';
export const PHASE_RE = /^phases\/[a-z0-9][a-z0-9-]{0,62}\.md$/;

export const SPEC_SECTIONS = Object.freeze([
  { name: 'Anchor commit', holds: 'the commit these instructions were written against' },
  { name: 'Objective', holds: 'what the work achieves' },
  { name: 'Code checks', holds: 'the four checks against the code: Exists, Safe to add, Fits the architecture, Still undecided' },
  { name: 'Non-negotiables', holds: 'what the build must not change or break' },
  { name: 'Tasks', holds: 'each task with a `Path:` line and a `Gate:` line' },
  { name: 'Verification', holds: 'a table with one row per check: `| V1 | what | how |`' },
  { name: 'Review guidance', holds: 'what the reviewer should look at closely' },
  { name: 'Out of scope', holds: 'what this work leaves alone, or "None."' },
  { name: 'Claims', holds: 'migration numbers, ports, feature flags and files this work takes, or "None."' },
]);
export const SPEC_SECTION_NAMES = Object.freeze(SPEC_SECTIONS.map((s) => s.name));

export const PROGRAM_SECTIONS = Object.freeze([
  { name: 'Anchor commit', holds: 'the commit the program was written against' },
  { name: 'Objective', holds: 'what the whole program achieves' },
  { name: 'Phases', holds: 'one item per phase: `- phases/01-name.md: what it does`' },
  { name: 'Out of scope', holds: 'what the program leaves alone, or "None."' },
]);
export const PROGRAM_SECTION_NAMES = Object.freeze(PROGRAM_SECTIONS.map((s) => s.name));

export const CODE_CHECKS = Object.freeze(['Exists', 'Safe to add', 'Fits the architecture', 'Still undecided']);
export const CLAIM_KINDS = Object.freeze(['Migration', 'Port', 'Flag', 'File']);

const FREE_TEXT = ['Objective', 'Non-negotiables', 'Review guidance', 'Out of scope'];
const MUST_FILL = ['Anchor commit', 'Objective', 'Code checks', 'Non-negotiables', 'Tasks', 'Verification', 'Review guidance', 'Out of scope', 'Claims', 'Phases'];

/**
 * What a passing spec says, as `sureship spec check --json` prints it and later stages read
 * it: the anchor commit, each task with its paths and gate, the verification rows and the
 * claims. A program's tasks, rows and claims carry the phase they come from.
 */
const PHASE = { type: 'string', pattern: '^phases/[a-z0-9][a-z0-9-]{0,62}\\.md$' };
export const specSchema = {
  type: 'object',
  required: ['file', 'ok', 'anchor', 'phases', 'tasks', 'verification', 'claims', 'problems', 'notes'],
  additionalProperties: false,
  properties: {
    file: { type: 'string', pattern: '^\\.sureship/work/[^/]+/(spec|program)\\.md$' },
    ok: { type: 'boolean' },
    passed: { type: 'boolean' },
    anchor: { type: ['string', 'null'], pattern: '^[0-9a-f]{7,64}$' },
    phases: { type: 'array', items: PHASE },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['text', 'paths', 'gate'],
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
          paths: {
            type: 'array',
            items: {
              type: 'object',
              required: ['path', 'isNew', 'dir'],
              additionalProperties: false,
              properties: { path: { type: 'string', minLength: 1 }, isNew: { type: 'boolean' }, dir: { type: 'boolean' } },
            },
          },
          gate: { type: ['string', 'null'] },
          phase: PHASE,
        },
      },
    },
    verification: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'cells'],
        additionalProperties: false,
        properties: { id: { type: 'string', pattern: '^V\\d{1,4}$' }, cells: { type: 'array', items: { type: 'string' } }, phase: PHASE },
      },
    },
    claims: {
      type: 'array',
      items: {
        type: 'object',
        required: ['kind', 'value'],
        additionalProperties: false,
        properties: { kind: { type: 'string', enum: ['migration', 'port', 'flag', 'file'] }, value: { type: 'string', minLength: 1 }, phase: PHASE },
      },
    },
    problems: { type: 'array', items: { type: 'string' } },
    notes: { type: 'array', items: { type: 'string' } },
  },
};

/** The check's result in the form of specSchema. */
export function specReport(r) {
  const tasks = r.tasks.map((t) => ({ text: t.text, paths: t.paths.map(({ path, isNew, dir }) => ({ path, isNew, dir })), gate: t.gate, ...(t.phase ? { phase: t.phase } : {}) }));
  return { file: r.file, ok: r.ok, ...(r.recorded != null ? { passed: r.recorded } : {}), anchor: r.anchor ?? null, phases: r.phases, tasks, verification: r.rows, claims: r.claims, problems: r.problems, notes: r.notes };
}

// ---- reading the parts ---------------------------------------------------------

/** A value still to be written: empty, the to-fill marker, or nothing but a placeholder word. */
const ONLY_PLACEHOLDER = /^[(\[]?\s*(tbd|tba|todo|to ?do|to be (decided|determined|confirmed|agreed|defined)|pending|unknown|undecided|unsure|not (yet|decided|sure|known)|none (yet|for now|so far)|open|later|n\/?a|\?+|-+|…|\.\.\.)\s*[)\]]?[.!]?$/i;
export function blankValue(v) {
  const t = String(v ?? '').replace(/\*\*|__/g, '').trim();
  return !t || t.includes(TO_FILL) || ONLY_PLACEHOLDER.test(t);
}

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/;
/** Sections whose every line the check reads: a code block there would hide what it holds. */
const NO_CODE = ['Anchor commit', 'Code checks', 'Tasks', 'Verification', 'Claims', 'Phases'];
function codeBlockProblems(sections) {
  const out = [];
  for (const name of NO_CODE) {
    const body = sections[name];
    if (body == null) continue;
    const lines = body.split(/\r?\n/);
    if (lines.some((l) => FENCE_LINE.test(l))) {
      out.push(`${name}: has a code block, which the check doesn't read: write what it holds as plain lines, or move it to Review guidance`);
    }
    const heading = visibleLines(body).find((l) => /^ {0,3}#{3,6}(\s|$)/.test(l));
    if (heading) out.push(`${name}: "${brief(heading.trim())}" is a heading, which a reader sees as its own part of the page and the check doesn't: remove it, or write it as a plain line`);
  }
  return out;
}

let templateComments = null;
/**
 * A comment in a section the check reads line by line: a page hides it, but an agent building
 * from the file reads it. Only the template's own hints (from `spec new`) may stay. Comments are
 * found the way the rest of the check reads them, so `<!--` in a code span is text.
 */
function commentProblems(text, names) {
  templateComments ??= new Set(blankSpec('x').match(/<!--[\s\S]*?-->/g));
  const marked = stripComments(String(text ?? '').replace(/^\ufeff/, ''), { mark: true, keep: (c) => templateComments.has(c) });
  if (!marked.text.includes(COMMENT_MARK)) return [];
  const parsed = readSections(marked.text, names);
  return NO_CODE.filter((n) => parsed.sections[n]?.includes(COMMENT_MARK)).map(
    (n) => `${n}: has a comment (<!-- -->), which a page hides but an agent building from the file reads: write what it holds as a plain line, move it to Review guidance, or remove it`,
  );
}

/** Only the `# ` title (and blank lines or comments) may come before the first section. */
function preludeProblems(parsed) {
  const out = [];
  let titles = 0;
  for (const l of parsed.prelude ?? []) {
    if (!l.code && (!l.text.trim() || l.text === HTML_BLOCK)) continue;
    const text = l.text.replace(/^\ufeff/, '');
    if (!l.code && (!text.trim() || text === HTML_BLOCK)) continue;
    if (!l.code && /^# \S/.test(text) && ++titles === 1) continue;
    out.push(`line ${l.line}: "${brief(l.text.trim())}" comes before the first section, where the check doesn't read it: move it under a section (only the \`# \` title goes above them)`);
    break;
  }
  return out;
}

/** The commit sha the section holds, alone (7 to 64 hex characters, backticks allowed), or the reason it doesn't. */
export function anchorOf(body) {
  const text = visibleLines(body ?? '').join('\n').trim().replace(/^`([^`\n]*)`$/, '$1').trim();
  if (/^[0-9a-f]{7,64}$/i.test(text)) return { sha: text.toLowerCase(), problem: null };
  return { sha: null, problem: 'Anchor commit: write only the commit the spec was written against (`git rev-parse HEAD`), with nothing else in the section' };
}

/** `Label: value` at the start of an item's first line, with the rest of its own lines. */
function labelled(item, labels) {
  const m = /^(?:\*\*|__)?([A-Za-z][A-Za-z ]{0,30}?)(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*(.*)$/.exec(item.own[0] ?? '');
  if (!m) return null;
  const label = labels.find((l) => l.toLowerCase() === m[1].trim().toLowerCase());
  if (!label) return { label: null, raw: m[1].trim(), value: null };
  return { label, value: [m[2], ...item.own.slice(1)].join(' ').trim() };
}

function nestedProblems(section, items, allowed, hint) {
  const out = [];
  for (const item of items) {
    const other = item.nested.find((n) => !fieldLine(n, allowed));
    if (other) out.push(`${section}: "${brief(other.text)}" is a list item nested under "${brief(item.own[0])}": ${hint}`);
  }
  return out;
}

function looseProblem(section, body, hint) {
  const loose = outsideItems(body);
  return loose.length ? `${section}: "${brief(loose[0])}" is not a list item: ${hint}` : null;
}

/** The four code checks: { checks: {label: value}, problems }. */
export function codeChecksOf(body) {
  const problems = [];
  const items = listItems(body);
  const checks = {};
  const hint = 'write each check as `- Exists: <what the code shows>`';
  const loose = looseProblem('Code checks', body, hint);
  if (loose) problems.push(loose);
  problems.push(...nestedProblems('Code checks', items, [], 'write each check on its own `- Label:` item, with its finding as plain lines under it'));
  for (const item of items) {
    const l = labelled(item, CODE_CHECKS);
    if (!l?.label) {
      problems.push(`Code checks: "${brief(item.own[0])}" is not one of the four checks (${CODE_CHECKS.join(', ')}): ${hint}`);
      continue;
    }
    if (l.label in checks) problems.push(`Code checks: ${l.label} appears more than once; keep one`);
    else checks[l.label] = l.value;
  }
  for (const label of CODE_CHECKS) {
    const v = checks[label];
    if (v === undefined) problems.push(`Code checks: ${label} is missing (\`- ${label}: ...\`)`);
    else if (label === 'Still undecided') {
      if (!/^(none|nothing)\.?$/i.test(v.replace(/\*\*|__/g, '').trim())) {
        problems.push(`Code checks: something is still undecided ("${brief(v)}"): settle it in the concept, or with the person, before the spec passes, then write "None."`);
      }
    } else if (blankValue(v)) problems.push(`Code checks: ${label} has no finding yet: write what the code shows`);
  }
  return { checks, problems };
}

/** One path entry of a task: { path, isNew } or { problem }. */
export function pathEntry(raw) {
  let p = String(raw).trim().replace(/^`(.*)`$/, '$1').trim();
  let isNew = false;
  const m = /^new[ \t]+(.+)$/i.exec(p);
  if (m) {
    isNew = true;
    p = m[1].trim().replace(/^`(.*)`$/, '$1').trim();
  }
  if (!p) return { problem: 'an empty path' };
  if (/[*?[\]{}]/.test(p)) return { problem: `"${p}" is a pattern; name each file or folder` };
  if (/\s/.test(p)) return { problem: `"${p}" has a space; separate paths with commas` };
  if (/[\\`"'<>|:&\u0000-\u001f\u007f]/.test(p)) return { problem: `"${p}" has a character a plain project path doesn't (\\ \` " ' < > | : &)` };
  if (/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(p)) return { problem: `"${p}" has an invisible character; type the path again` };
  if (p.normalize('NFKC') !== p.normalize('NFC') || /[\u2044\u2215\u29f8\u2571]/.test(p)) return { problem: `"${p}" has a character that looks like another (a full-width letter or a look-alike slash); type the path in plain characters` };
  if (p.split(/[/._-]/).some((part) => /[A-Za-z]/.test(part) && /[\u0370-\u052f]/.test(part))) return { problem: `"${p}" mixes Latin letters with Greek or Cyrillic ones in one name, which a reader can't tell apart; type the path again` };
  if (p === '.' || p === './') return { problem: 'a path of "." names the whole project; name each file or folder' };
  if (p.startsWith('~')) return { problem: `"${p}" starts with ~; name a path inside the project` };
  if (p.split('/').some((part) => part.toLowerCase() === '.git')) return { problem: `"${p}" is inside .git, which no task changes` };
  if (/^(\.\/)*\.sureship(\/|$)/i.test(p)) return { problem: `"${p}" is in .sureship/, which holds the house rules, the keys and the work records: no task changes them` };
  let rel;
  try {
    rel = insideProject(p);
  } catch (e) {
    return { problem: `"${p}": ${e.message}` };
  }
  if (posix.normalize(rel).replace(/\/$/, '') !== rel.replace(/\/$/, '') || rel.split('/').includes('..')) return { problem: `"${p}" is not a plain project path` };
  return { path: rel.replace(/\/$/, ''), isNew, dir: /\/$/.test(p) };
}

/** Letters from other scripts that look like the ones in `path` and `gate`. */
const LOOK_ALIKE = { ᴀ: 'a', ᴇ: 'e', ɢ: 'g', ʜ: 'h', ᴘ: 'p', ᴛ: 't', ꜱ: 's', р: 'p', Р: 'P', а: 'a', А: 'A', т: 't', Т: 'T', һ: 'h', Һ: 'H', ѕ: 's', Ѕ: 'S', е: 'e', Е: 'E', ԍ: 'G', ɡ: 'g', ց: 'g', Ρ: 'P', ρ: 'p', Α: 'A', α: 'a', Τ: 'T', τ: 't', Η: 'H', Ε: 'E', ε: 'e', ı: 'i' };
const INVISIBLE = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
/** A line as a reader takes it in: compatibility forms folded, look-alikes mapped, emphasis and code marks dropped. */
function asRead(line) {
  return String(line)
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(/[\p{M}\p{Cf}]/gu, '')
    .replace(/[\ua789\u2236\ufe13\ufe55\u02d0\u0589\u05c3\u0703\u0704\u16ec\u1365\u205a\u2e2c\u0a83\u0903]/g, ':')
    .replace(/[\u0370-\u03ff\u0400-\u052f\u0561-\u0587\u0261\u0262\u029c\u0131\u1d00-\u1d2b\ua731]/g, (c) => LOOK_ALIKE[c] ?? c)
    .replace(/[*_`]/g, '');
}
/** A `Path:` or `Gate:` label that starts a line (after list markers or a quote mark). */
const LABEL_START = /^(?:[-*+>][ \t]+)*(paths?|gate)[ \t]*:/i;
/** The words anywhere, as a reader would take them for a label. */
const LABEL_ANY = /(?<![A-Za-z0-9./?=-])(paths?|gate)[ \t]*:/gi;
/** A word with Latin letters and letters of another script, which a reader can't tell apart. */
const MIXED_WORD = /[\p{L}\p{M}]+/gu;
function mixedWord(line) {
  for (const [w] of String(line).matchAll(MIXED_WORD)) {
    if (/\p{Script=Latin}/u.test(w) && /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(w)) return w;
  }
  return null;
}

/**
 * One `Path:` and one `Gate:` per task, each on one line, and nothing after them but each
 * other. A reader takes "path:" or "gate:" anywhere in a task for a label, in bold, in a code
 * span or with a look-alike letter, so the check counts every one, and a second is refused
 * even in prose: a path or gate the check doesn't read is one the build would follow unchecked.
 */
function labelProblems(item, where) {
  const out = [];
  let paths = 0;
  let gates = 0;
  const raw = item.text.split('\n');
  const lines = raw.map(asRead);
  const mixed = raw.map(mixedWord).find(Boolean);
  if (mixed) out.push(`${where}: "${mixed}" mixes Latin letters with letters of another script, which a reader can't tell apart: type it again in one script`);
  let first = -1;
  lines.forEach((l, i) => {
    const found = [...l.matchAll(LABEL_ANY)];
    for (const m of found) m[1].toLowerCase() === 'gate' ? gates++ : paths++;
    if (first < 0 && (LABEL_START.test(l.trim()) || (i === 0 && found.length))) first = i;
  });
  const reword = '(a "path:" or "gate:" anywhere in a task counts, so reword one in prose)';
  if (paths > 1) out.push(`${where} has more than one \`Path:\` line: put every path on one line, separated by commas ${reword}`);
  if (gates > 1) out.push(`${where} has more than one \`Gate:\` line: name every check on one line ${reword}`);
  if (first >= 0) {
    const at = lines.findIndex((l, i) => i > first && l.trim() && l !== HTML_BLOCK && !LABEL_START.test(l.trim()));
    const after = at < 0 ? null : raw[at];
    if (after) out.push(`${where}: "${brief(after.trim())}" runs on after its \`Path:\` or \`Gate:\` line, so the check can't tell what it belongs to: write each of those on one line, and say what the task does above them`);
  }
  return out;
}

/** Each task: { text, paths: [{path, isNew}], gate } and problems. */
export function tasksOf(body) {
  const problems = [];
  const items = listItems(body);
  const loose = looseProblem('Tasks', body, 'write each task as a list item with a `Path:` line and a `Gate:` line');
  if (loose) problems.push(loose);
  problems.push(...nestedProblems('Tasks', items, ['Path', 'Paths', 'Gate'], 'give it its own task, or write it as plain lines under the task'));
  const tasks = items.map((item, n) => {
    if (!(item.own[0] ?? '').trim()) {
      problems.push(`Tasks: task ${n + 1} is empty: say what the task does on its first line`);
      return { text: item.text, paths: [], gate: null };
    }
    const where = `Tasks: task ${n + 1} ("${brief(item.own[0])}")`;
    problems.push(...labelProblems(item, where));
    const pathText = field(item, 'Path') ?? field(item, 'Paths');
    const gate = field(item, 'Gate');
    const paths = [];
    if (blankValue(pathText)) problems.push(`${where} has no \`Path:\` line naming the files or folders it changes`);
    else {
      for (const raw of pathText.split(',')) {
        const e = pathEntry(raw);
        if (e.problem) problems.push(`${where}: ${e.problem}`);
        else paths.push(e);
      }
    }
    // what is left once the invariant ids are taken out must name a test or check
    const rest = String(gate ?? '').replace(INVARIANT_REF, ' ').replace(/\*\*|__|[(),;&]|\band\b/gi, ' ').replace(/\s+/g, ' ').trim();
    const weak = !blankValue(gate) && (!rest.replace(/[.\s]/g, '') || blankValue(rest));
    if (blankValue(gate)) problems.push(`${where} has no \`Gate:\` line naming the test or check that shows it is done`);
    else if (/(?<![A-Za-z0-9])I\d+\s*(?:[-\u2013\u2014]|\.\.|to)\s*I?\d+\b/.test(gate.replace(INVARIANT_REF_FILE, ''))) problems.push(`${where}: its gate names a range of invariants ("${brief(gate)}"): write each id (I1, I2, I3)`);
    else if (weak) problems.push(`${where}: its gate ("${brief(gate)}") doesn't name a test or check yet: say what is run and what it shows, with the invariant ids it covers`);
    return { text: item.text, paths, gate: blankValue(gate) ? null : gate };
  });
  if (!items.length && !problems.length) problems.push('Tasks: no tasks: list each task with `Path:` and `Gate:`');
  return { tasks, problems };
}

function cells(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.trim());
}

/** The verification table: { rows: [{ id, cells }], problems }. Nothing but the table. */
export function verificationOf(body) {
  const problems = [];
  const all = visibleLines(body ?? '', { breaks: true });
  const used = all.map((l) => Boolean(l.trim()) && l !== HTML_BLOCK);
  const first = used.indexOf(true);
  const last = used.lastIndexOf(true);
  const rows = [];
  const lines = all.filter((l, i) => used[i]);
  const other = lines.find((l) => !/^ {0,3}\|/.test(l));
  if (!other && first >= 0 && used.slice(first, last + 1).includes(false)) {
    problems.push('Verification: the table is broken by a blank line or a comment, and a reader sees the rows after it as a paragraph: keep the table in one piece');
    return { rows, problems };
  }
  if (other) problems.push(`Verification: "${brief(other.trim())}" is outside the table: the section holds only the table, so the reviewer ticks every check (one row each)`);
  const table = lines.filter((l) => /^ {0,3}\|/.test(l));
  if (table.length < 3) {
    problems.push('Verification: write a table with a header row, a `|---|` row and one row per check, each starting with its id: `| V1 | what is checked | how |`');
    return { rows, problems };
  }
  const head = cells(table[0]);
  const sep = cells(table[1]);
  if (!sep.every((c) => /^:?-{3,}:?$/.test(c)) || sep.length !== head.length) {
    problems.push('Verification: the second row of the table must be the `|---|---|---|` row, one cell per column');
    return { rows, problems };
  }
  if (head.length < 3) problems.push('Verification: the table needs at least three columns: the id, what is checked and how');
  const seen = new Set();
  for (const line of table.slice(2)) {
    const c = cells(line);
    const id = (c[0] || '').replace(/^(\*\*|__)(.*)\1$/, '$2').toUpperCase();
    if (!/^V\d{1,4}$/.test(id)) {
      problems.push(`Verification: the row "${brief(line.trim())}" doesn't start with its id (V1, V2...)`);
      continue;
    }
    if (seen.has(id)) problems.push(`Verification: ${id} is used twice; give each row its own id`);
    seen.add(id);
    if (c.length !== head.length) problems.push(`Verification: ${id} has ${c.length} cells, but the table has ${head.length} columns`);
    else if (c.slice(1).some((x) => blankValue(x))) problems.push(`Verification: ${id} has an empty or unsettled cell`);
    rows.push({ id, cells: c });
  }
  if (!rows.length && !problems.length) problems.push('Verification: the table has no rows');
  return { rows, problems };
}

/** The claims: [{ kind, value }] and problems. "None." is no claims. */
export function claimsOf(body) {
  const problems = [];
  const items = listItems(body);
  if (!items.length && /^(\*\*|__)?none\.?(\*\*|__)?$/i.test(visibleLines(body).join('\n').trim())) return { claims: [], problems };
  const loose = looseProblem('Claims', body, 'write each claim as `- Migration: 0042`, `- Port: 8080`, `- Flag: name` or `- File: path`, or "None."');
  if (loose) problems.push(loose);
  problems.push(...nestedProblems('Claims', items, [], 'give each claim its own item'));
  const claims = [];
  const seen = new Set();
  for (const item of items) {
    const l = labelled(item, CLAIM_KINDS);
    if (!l?.label) {
      problems.push(`Claims: "${brief(item.own[0])}" is not a claim: start it with ${CLAIM_KINDS.join(', ')}`);
      continue;
    }
    let value = l.value.replace(/^`(.*)`$/, '$1').trim();
    if (l.label === 'Port') {
      if (!/^\d{1,5}$/.test(value) || +value < 1 || +value > 65535) {
        problems.push(`Claims: port "${brief(value)}" is not a port number (1 to 65535)`);
        continue;
      }
      value = String(+value);
    } else if (l.label === 'File') {
      const e = pathEntry(value);
      if (e.problem || e.isNew) {
        problems.push(`Claims: file ${e.problem ?? `"${value}": name the file without "new"`}`);
        continue;
      }
      if (e.dir) {
        problems.push(`Claims: ${e.path}/ is a folder; claim the files in it`);
        continue;
      }
      value = e.path;
    } else if (!/^[A-Za-z0-9_][\w.:-]{0,99}$/.test(value) || value.includes('..')) {
      problems.push(`Claims: ${l.label.toLowerCase()} "${brief(value)}" must be one word (letters, digits, . : _ -)`);
      continue;
    }
    const key = `${l.label}:${value}`;
    if (seen.has(key)) problems.push(`Claims: ${l.label.toLowerCase()} ${value} is claimed twice`);
    seen.add(key);
    claims.push({ kind: l.label.toLowerCase(), value });
  }
  return { claims, problems };
}

/** The phase files a program lists, relative to its work folder, in order. */
export function phasesOf(body) {
  const problems = [];
  const items = listItems(body ?? '');
  const loose = looseProblem('Phases', body ?? '', 'write each phase as `- phases/01-name.md: what it does`');
  if (loose) problems.push(loose);
  problems.push(...nestedProblems('Phases', items, [], 'write each phase as its own item'));
  const phases = [];
  for (const item of items) {
    const m = /^`?(phases\/[^\s:`]+)`?(?:[ \t]*:.*)?$/.exec(item.own[0] ?? '');
    if (!m || !PHASE_RE.test(m[1])) {
      problems.push(`Phases: "${brief(item.own[0])}" doesn't start with a phase file such as phases/01-api.md (lower case letters, digits and -)`);
      continue;
    }
    if (phases.includes(m[1])) problems.push(`Phases: ${m[1]} is listed twice`);
    else phases.push(m[1]);
  }
  if (!items.length && !problems.length) problems.push('Phases: no phases: list each one as `- phases/01-name.md: what it does`');
  return { phases, problems };
}

/** The phase files of a program's text, or [] when it lists none it can read. */
export function phaseFiles(text) {
  const parsed = readSections(text, PROGRAM_SECTION_NAMES);
  return phasesOf(parsed.sections.Phases ?? '').phases;
}

// ---- the file on its own --------------------------------------------------------

/** A section that is there, has reader-visible text and no line still to fill in. */
function filled(body) {
  if (body == null) return false;
  const text = visibleLines(body).join('\n');
  return !!text.trim() && !text.includes(TO_FILL);
}

function sectionProblems(parsed, sections) {
  const problems = [];
  for (const { name, holds } of sections) {
    const body = parsed.sections[name];
    const text = body == null ? '' : visibleLines(body).join('\n');
    if (body == null) problems.push(`${name}: the section is missing (## ${name}: ${holds})`);
    else if (MUST_FILL.includes(name) && !text.trim()) problems.push(`${name}: the section is empty (${holds})`);
    else if (text.includes(TO_FILL)) problems.push(`${name}: still has a line to fill in: ${brief(visibleLines(body).find((l) => l.includes(TO_FILL)))}`);
    else if (FREE_TEXT.includes(name) && blankValue(text)) problems.push(`${name}: "${brief(text.trim())}" is a placeholder, not ${holds}`);
  }
  return problems;
}

/**
 * Check a spec's text on its own, with the concept's invariant ids.
 * Returns { ok, problems, anchor, tasks, rows, claims, gatesFor: {I1: [task numbers]} }.
 */
export function checkSpecText(text, { invariants = [], everyInvariant = true } = {}) {
  const parsed = readSections(text ?? '', SPEC_SECTION_NAMES);
  const problems = [...preludeProblems(parsed), ...structureProblems(parsed, SPEC_SECTION_NAMES, 'spec'), ...sectionProblems(parsed, SPEC_SECTIONS), ...codeBlockProblems(parsed.sections), ...commentProblems(text, SPEC_SECTION_NAMES)];
  const s = parsed.sections;
  const has = (name) => filled(s[name]);
  const anchor = has('Anchor commit') ? anchorOf(s['Anchor commit']) : { sha: null };
  if (anchor.problem) problems.push(anchor.problem);
  const checks = has('Code checks') ? codeChecksOf(s['Code checks']) : { problems: [] };
  const tasks = has('Tasks') ? tasksOf(s.Tasks) : { tasks: [], problems: [] };
  const table = has('Verification') ? verificationOf(s.Verification) : { rows: [], problems: [] };
  const claims = has('Claims') ? claimsOf(s.Claims) : { claims: [], problems: [] };
  for (const part of [checks, tasks, table, claims]) problems.push(...part.problems);
  const gatesFor = mapInvariants(tasks.tasks, invariants, problems);
  // a spec maps every invariant; a program maps them across its phases (checkSpecFiles)
  if (everyInvariant && tasks.tasks.length) {
    for (const [id, nums] of Object.entries(gatesFor)) {
      if (!nums.length) problems.push(`Tasks: invariant ${id} from the concept is not in any task's gate: name it in the \`Gate:\` line of the task that proves it (e.g. "test/x.test.js (${id})")`);
    }
  }
  return { ok: !problems.length, problems, anchor: anchor.sha, tasks: tasks.tasks, rows: table.rows, claims: claims.claims, gatesFor };
}

/** Words in a gate that are file names, which may hold an id-like part (`test/I1-2.test.js`). */
const INVARIANT_REF_FILE = /\S*(?:\/|[A-Za-z0-9]\.[A-Za-z]{1,5}\b)\S*/g;

/** Invariant ids a gate names: `I3`, not a file name like `test/I3.test.js` or `I3a`. */
const INVARIANT_REF = /(?<![A-Za-z0-9_\/.-])I\d{1,4}(?![A-Za-z0-9_-])(?!\.[A-Za-z0-9])/g;
function invariantRefs(text) {
  return String(text ?? '').match(INVARIANT_REF) || [];
}

/** Every concept invariant needs a task whose gate names it (`I1`), and a gate names only real ones. */
function mapInvariants(tasks, invariants, problems) {
  const ids = new Set(invariants);
  const gatesFor = Object.fromEntries(invariants.map((id) => [id, []]));
  tasks.forEach((t, n) => {
    for (const ref of new Set(invariantRefs(t.gate) || [])) {
      if (ids.has(ref)) gatesFor[ref].push(n + 1);
      else problems.push(`Tasks: task ${n + 1}'s gate names ${ref}, which is not an invariant in the concept`);
    }
  });
  return gatesFor;
}

/** Check a program's own text. Returns { ok, problems, anchor, phases }. */
export function checkProgramText(text) {
  const parsed = readSections(text ?? '', PROGRAM_SECTION_NAMES);
  const problems = [...preludeProblems(parsed), ...structureProblems(parsed, PROGRAM_SECTION_NAMES, 'program'), ...sectionProblems(parsed, PROGRAM_SECTIONS), ...codeBlockProblems(parsed.sections), ...commentProblems(text, PROGRAM_SECTION_NAMES)];
  const anchor = filled(parsed.sections['Anchor commit']) ? anchorOf(parsed.sections['Anchor commit']) : { sha: null };
  if (anchor.problem) problems.push(anchor.problem);
  const phases = filled(parsed.sections.Phases) ? phasesOf(parsed.sections.Phases) : { phases: [], problems: [] };
  problems.push(...phases.problems);
  return { ok: !problems.length, problems, anchor: anchor.sha, phases: phases.phases };
}

// ---- against the code -----------------------------------------------------------

/** The full sha of `sha` when it names a commit in this clone, or null. */
export function resolveCommit(root, sha) {
  if (!hasCommit(root, sha)) return null;
  const full = tryGit(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], root);
  return full && full.startsWith(sha) ? full : null;
}

/** The nearest folder above a path that is a submodule, or null. */
function submoduleAbove(path, kindAt) {
  for (let d = dirname(path); d !== '.' && d !== '/'; d = dirname(d)) {
    const k = kindAt(d);
    if (k === 'submodule') return d;
    if (k) return null;
  }
  return null;
}

/**
 * Problems with the anchor and every task path, read at the anchor commit, in task order:
 * `created` holds the paths earlier tasks (or phases) make, so a later task can change them.
 * Returns { problems, at } with the full anchor sha.
 */
function codeProblems(root, r, { label = '', created = new Map() } = {}) {
  const problems = [];
  if (!r.anchor) return { problems, at: null };
  const at = resolveCommit(root, r.anchor);
  if (!at) {
    problems.push(`${label}Anchor commit: ${r.anchor} is not a commit in this repository: write the commit the spec was written against (\`git rev-parse HEAD\`), and fetch it if it is on another branch`);
    return { problems, at: null };
  }
  const short = at.slice(0, 7);
  const kindAt = (p) => pathKind(root, p, at);
  r.tasks.forEach((t, n) => {
    const where = `${label}Tasks: task ${n + 1}`;
    for (const p of t.paths) {
      const kind = kindAt(p.path);
      const made = created.get(p.path);
      const sub = kind || made ? null : submoduleAbove(p.path, kindAt);
      if (sub) problems.push(`${where}: ${p.path} is inside ${sub}, a submodule at ${short}, which a task here doesn't change: change it in that repository`);
      else if (kind === 'link') problems.push(`${where}: ${p.path} is a link at ${short}; name the file it points to`);
      else if (p.isNew) {
        if (kind) problems.push(`${where}: ${p.path} is marked new, but it already exists at ${short}`);
        else if (made) problems.push(`${where}: ${p.path} is marked new, but ${made.by} already makes it: name it without \`new\` here`);
        else {
          const parent = dirname(p.path);
          const pk = parent === '.' ? 'dir' : kindAt(parent);
          const parentMade = created.get(parent);
          if (pk === 'link') problems.push(`${where}: new ${p.path} goes in ${parent}, which is a link at ${short}: name the folder it points to`);
          else if (pk === 'file') problems.push(`${where}: new ${p.path} goes in ${parent}, which is a file`);
          else if (parentMade?.dir === false) problems.push(`${where}: new ${p.path} goes in ${parent}, which an earlier task makes as a file: if it is a folder, write it with a trailing slash (\`new ${parent}/\`)`);
          else if (pk !== 'dir' && !parentMade) problems.push(`${where}: new ${p.path} goes in ${parent}/, which doesn't exist at ${short}, and no earlier task makes it: list the folder as new first, or fix the path`);
          created.set(p.path, { by: `${label}task ${n + 1}`, dir: p.dir });
        }
      } else if (!kind && !made) problems.push(`${where}: ${p.path} doesn't exist at ${short}, and no earlier task makes it: fix the path, or mark it \`new\` if this task creates it`);
      else if (p.dir && (kind ? kind === 'file' : made.dir === false)) problems.push(`${where}: ${p.path}/ is a file, not a folder`);
    }
  });
  for (const c of r.claims.filter((x) => x.kind === 'file')) {
    const kind = kindAt(c.value);
    const made = created.get(c.value);
    if (kind === 'link') problems.push(`${label}Claims: file ${c.value} is a link at ${short}`);
    else if (kind === 'dir' || kind === 'submodule' || made?.dir) problems.push(`${label}Claims: ${c.value} is a folder; claim the files in it`);
    else if (!kind && !made) problems.push(`${label}Claims: file ${c.value} doesn't exist at ${short} and no task creates it`);
  }
  return { problems, at };
}

/** Every phase file in phases/ must be one the program lists. */
function unlistedPhases(list, phases) {
  if (!list) return [];
  return list().filter((name) => !phases.includes(`phases/${name}`)).map((name) => `Phases: phases/${name} is in the folder but not listed in program.md, so the check doesn't read it: list it, or remove it`);
}

/**
 * Check a work item's spec or program against the concept and the code.
 * `read(rel)` reads project files (a Buffer or null), `root` is the git repository,
 * `conceptText` is the confirmed concept and `listPhases()` names what is in phases/.
 * Returns { ok, file, problems, notes, anchor (the full sha), tasks, rows, claims, phases }.
 */
export function checkSpecFiles({ root, read, folder, conceptText, listPhases = null }) {
  const specRel = `${folder}/${SPEC_FILE}`;
  const programRel = `${folder}/${PROGRAM_FILE}`;
  const text = (rel) => {
    const b = read(rel);
    return b == null ? null : b.toString('utf8');
  };
  const spec = text(specRel);
  const program = text(programRel);
  const invariants = conceptText == null ? [] : invariantsOf(parseConcept(conceptText).sections.Invariants ?? '').map((i) => i.id).filter(Boolean);
  const base = { ok: false, problems: [], notes: [], anchor: null, tasks: [], rows: [], claims: [], phases: [] };
  if (spec != null && program != null) return { ...base, file: specRel, problems: [`${folder} has both ${SPEC_FILE} and ${PROGRAM_FILE}: keep spec.md for one pull request, or program.md with phases/ for more`] };
  if (spec == null && program == null) return { ...base, file: specRel, problems: [`${specRel} is missing: write it with the spec skill (/sureship:spec), or start it with \`sureship spec new <name>\``] };

  if (spec != null) {
    const r = checkSpecText(spec, { invariants });
    const code = codeProblems(root, r);
    const stray = listPhases?.() ?? [];
    const problems = [...r.problems, ...code.problems];
    if (stray.length) problems.push(`${folder}/phases/ is beside ${SPEC_FILE}, so its files are never read: for phases, use program.md; otherwise remove the folder`);
    return { ...base, ...r, anchor: code.at ?? r.anchor, file: specRel, ok: !problems.length, problems };
  }

  const p = checkProgramText(program);
  const problems = [...p.problems, ...unlistedPhases(listPhases, p.phases)];
  const at = p.anchor ? resolveCommit(root, p.anchor) : null;
  if (p.anchor && !at) problems.push(`Anchor commit: ${p.anchor} is not a commit in this repository`);
  const all = { tasks: [], rows: [], claims: [] };
  const mapped = new Set();
  const created = new Map();
  const claimed = new Map();
  let allRead = p.phases.length > 0;
  for (const ph of p.phases) {
    const t = text(`${folder}/${ph}`);
    if (t == null) {
      problems.push(`Phases: ${folder}/${ph} is missing`);
      allRead = false;
      continue;
    }
    const r = checkSpecText(t, { invariants, everyInvariant: false });
    problems.push(...r.problems.map((x) => `${ph}: ${x}`));
    if (at && r.anchor && resolveCommit(root, r.anchor) !== at) {
      problems.push(`${ph}: Anchor commit: ${r.anchor} is not the program's anchor ${at.slice(0, 7)}: every phase is written against the same commit`);
    } else {
      problems.push(...codeProblems(root, r, { label: `${ph}: `, created }).problems);
    }
    for (const c of r.claims) {
      const key = `${c.kind}:${c.value}`;
      if (claimed.has(key)) problems.push(`${ph}: Claims: ${c.kind} ${c.value} is already claimed by ${claimed.get(key)}`);
      else claimed.set(key, ph);
    }
    for (const [id, tasks] of Object.entries(r.gatesFor)) if (tasks.length) mapped.add(id);
    for (const row of r.rows) {
      const earlier = all.rows.find((x) => x.id === row.id);
      if (earlier) problems.push(`${ph}: Verification: row ${row.id} is already in ${earlier.phase}: number the rows across the whole program, so the review answers each one`);
    }
    all.tasks.push(...r.tasks.map((x) => ({ ...x, phase: ph })));
    all.rows.push(...r.rows.map((x) => ({ ...x, phase: ph })));
    all.claims.push(...r.claims.map((x) => ({ ...x, phase: ph })));
  }
  for (const id of allRead ? invariants : []) {
    if (!mapped.has(id)) problems.push(`Phases: invariant ${id} from the concept is not in any phase's task gate: name it in the \`Gate:\` line of the task that proves it`);
  }
  return { ...base, ...all, file: programRel, anchor: at ?? p.anchor, phases: p.phases, ok: !problems.length, problems };
}

/**
 * The digest the spec stage is held to. For a spec, one digest over the file, the concept it
 * was checked against and whether a program sits beside it; for a program, over program.md,
 * every phase it lists, the concept and whether a spec sits beside it. So editing the spec,
 * any phase or the concept, or adding the other form, undoes the stage. Any other stage file
 * is held to its own digest. Null when a file is missing.
 */
export function stageDigest(read, rel) {
  const buf = read(rel);
  if (!buf) return null;
  const base = posix.basename(rel);
  const folder = posix.dirname(rel);
  if (!/^\.sureship\/work\/[^/]+$/.test(folder) || (base !== SPEC_FILE && base !== PROGRAM_FILE)) return digestOf(buf);
  const parts = [`${rel}\0${digestOf(buf)}`];
  if (base === PROGRAM_FILE) {
    for (const ph of phaseFiles(buf.toString('utf8'))) {
      const b = read(`${folder}/${ph}`);
      if (!b) return null;
      parts.push(`${folder}/${ph}\0${digestOf(b)}`);
    }
  }
  const quiet = (r) => {
    try {
      return read(r);
    } catch {
      return Buffer.from('unreadable');
    }
  };
  const concept = quiet(`${folder}/concept.md`);
  parts.push(`${folder}/concept.md\0${concept ? digestOf(concept) : 'missing'}`);
  const other = `${folder}/${base === SPEC_FILE ? PROGRAM_FILE : SPEC_FILE}`;
  parts.push(`${other}\0${quiet(other) ? 'present' : 'absent'}`);
  return digestOf(Buffer.from(parts.join('\n'), 'utf8'));
}

/** A blank spec with every section, to fill in. */
export function blankSpec(title, anchor = '') {
  const t = String(title || '').replace(/\s+/g, ' ').trim() || 'New work';
  return `# ${t}: spec

## Anchor commit

${anchor || TO_FILL}

## Objective

<!-- What the work achieves, in a sentence or two, from the confirmed concept. -->

## Code checks

<!-- Read the code at the anchor commit, then write what it shows:
- Exists: whether the feature, or part of it, is already there, and where.
- Safe to add: what else touches the same data or code, and why this won't break it.
- Fits the architecture: which existing pattern it follows.
- Still undecided: None. (anything else stops the check: settle it first) -->

## Non-negotiables

<!-- What the build must not change or break: the concept's invariants and the house rules that apply. -->

## Tasks

<!-- One item per task, in order:
1. The cancel endpoint.
   Path: src/orders/cancel.js, new src/orders/cancel.test.js
   Gate: node --test src/orders/cancel.test.js (I1)
Name every concept invariant (I1, I2...) in the gate of the task that proves it. -->

## Verification

<!-- One row per check the reviewer ticks:
| Id | What is checked | How |
|----|-----------------|-----|
| V1 | A shipped order can't be cancelled | test "refuses to cancel a shipped order" |
-->

## Review guidance

<!-- What the reviewer should look at closely. -->

## Out of scope

<!-- What this work leaves alone, or "None." -->

## Claims

<!-- Migration numbers, ports, feature flags and files this work takes, or "None.":
- Migration: 0042
- File: src/orders/cancel.js -->
`;
}

