// The concept: what a piece of work is for, before anyone plans how to build it. It lives in
// .sureship/work/<name>/concept.md with a short front matter block (its status) and nine
// fixed sections: Problem, What exists, Options, Decisions, Invariants, Questions ledger,
// Traps, Breakdown and Parked.
//
// `sureship concept ready` passes only when nothing is left open: every question in the
// ledger has an answer and every invariant names the gate that proves it. A person then
// confirms it with `sureship concept confirm`, which records who, the commit and a digest of
// the file in a signed confirmation. Editing the concept changes its digest, so it is no
// longer confirmed.
//
// This module only reads and writes text. The commands that touch files are in
// src/commands/concept.js.

import { scan, visible, normalize, TO_FILL } from './rules.js';
import { SLUG_PATTERN } from './work.js';

export const CONCEPT_FILE = 'concept.md';
export const CONFIRMATION_FILE = 'confirmation.json';
export const CONFIRMATION_PREFIX = 'sureship/concept-confirmation@1';

/** The statuses, in the order a concept moves through them. */
export const CONCEPT_STATUS = Object.freeze(['exploring', 'questions', 'ready', 'confirmed']);

/** The nine sections, in order, with what each holds. */
export const CONCEPT_SECTIONS = Object.freeze([
  Object.freeze({ name: 'Problem', holds: 'what is wrong or missing, and for whom' }),
  Object.freeze({ name: 'What exists', holds: 'what the code already has that touches this' }),
  Object.freeze({ name: 'Options', holds: 'the ways it could be built, with what each costs' }),
  Object.freeze({ name: 'Decisions', holds: 'what was chosen, by whom and why' }),
  Object.freeze({ name: 'Invariants', holds: 'what must always stay true, each with the gate that proves it' }),
  Object.freeze({ name: 'Questions ledger', holds: 'every question asked, each with its answer' }),
  Object.freeze({ name: 'Traps', holds: 'what could go wrong and how it would show' }),
  Object.freeze({ name: 'Breakdown', holds: 'the pieces of work, in order' }),
  Object.freeze({ name: 'Parked', holds: 'ideas kept for later' }),
]);
export const CONCEPT_SECTION_NAMES = Object.freeze(CONCEPT_SECTIONS.map((s) => s.name));

/** Sections that must say something before the concept is ready. */
const MUST_FILL = Object.freeze(['Problem', 'Breakdown', 'Invariants']);

export const conceptFrontSchema = {
  type: 'object',
  required: ['status'],
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: CONCEPT_STATUS },
  },
};

const SIGNATURE_SCHEMA = {
  type: 'object',
  required: ['alg', 'keyId', 'value'],
  additionalProperties: false,
  properties: {
    alg: { type: 'string', enum: ['ed25519'] },
    keyId: { type: 'string', pattern: '^[0-9a-f]{16}$' },
    value: { type: 'string', minLength: 1, maxLength: 200 },
  },
};

/** The signed record a person's confirmation leaves next to the concept. */
export const confirmationSchema = {
  type: 'object',
  required: ['schema', 'slug', 'file', 'digest', 'commit', 'by', 'at', 'signature'],
  additionalProperties: false,
  properties: {
    schema: { type: 'string', enum: [CONFIRMATION_PREFIX] },
    slug: { type: 'string', pattern: SLUG_PATTERN },
    file: { type: 'string', minLength: 1, maxLength: 300 },
    digest: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
    commit: { type: 'string', pattern: '^([0-9a-f]{40}|[0-9a-f]{64})$' },
    by: { type: 'string', minLength: 1, maxLength: 200, pattern: '^[^\\r\\n]*$' },
    at: { type: 'string', minLength: 1, maxLength: 40 },
    signature: SIGNATURE_SCHEMA,
  },
};

// ---- front matter --------------------------------------------------------------

/**
 * The front matter block: `---`, then `key: value` lines, then `---`, at the very top.
 * Returns { data, problems, start, end } where start/end are the line indexes of the two
 * `---` lines (null when there is no block).
 */
export function parseFrontMatter(lines) {
  if (lines[0]?.replace(/^﻿/, '').trimEnd() !== '---') {
    return { data: null, problems: ['the file must start with a front matter block: a `---` line, `status: exploring`, then `---`'], start: null, end: null };
  }
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---');
  if (end === -1) return { data: null, problems: ['the front matter block that opens on line 1 never closes with `---`'], start: 0, end: null };
  const data = {};
  const problems = [];
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const m = /^([A-Za-z][\w-]*)[ \t]*:[ \t]*(.*?)[ \t]*$/.exec(line);
    if (!m) {
      problems.push(`front matter line ${i + 1} ("${line.trim().slice(0, 60)}") is not \`key: value\``);
      continue;
    }
    if (m[1] in data) problems.push(`front matter: "${m[1]}" appears more than once`);
    data[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return { data, problems, start: 0, end };
}

// ---- list items ----------------------------------------------------------------

const ITEM_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(.*)$/;

/**
 * The top-level list items of a section body, as reader-visible text (comments and fenced
 * code left out). An item runs until the next top-level item, or until a blank line followed
 * by a line that isn't indented.
 */
export function listItems(body) {
  const lines = visibleLines(body);
  const items = [];
  let cur = null;
  let blank = false;
  for (const line of lines) {
    const m = ITEM_RE.exec(line);
    if (m) {
      cur = { text: m[1].trim(), lines: [m[1].trim()] };
      items.push(cur);
      blank = false;
      continue;
    }
    if (!line.trim()) {
      blank = true;
      continue;
    }
    if (cur && (!blank || /^( {2,}|\t)/.test(line))) {
      cur.lines.push(line.trim());
      cur.text = cur.lines.join('\n');
      blank = false;
      continue;
    }
    cur = null; // prose after the list
    blank = false;
  }
  return items;
}

/** The body as a reader sees it, line by line: no HTML comments, no fenced code. */
function visibleLines(body) {
  const sc = scan(visible(body ?? ''), []);
  return sc.lines.filter((_, i) => !sc.inFence[i]);
}

/**
 * A value that still has to be written: empty, the to-fill marker, or a placeholder. For a
 * gate, "none" and "n/a" are placeholders too; for an answer they can be the answer.
 */
function unsettled(v, { noneCounts = false } = {}) {
  const t = String(v ?? '').trim().replace(/[.!]+$/, '');
  if (!t || t === TO_FILL || /^\(?(tbd|todo|tba|open|pending|unknown|\?+|-+)\)?$/i.test(t)) return true;
  return !noneCounts && /^\(?(n\/?a|none)\)?$/i.test(t);
}

/** The text after `Label:` in an item, or null. Looks at the start of each line of the item. */
function field(item, label) {
  const re = new RegExp(`^(?:[-*+][ \\t]+)?(?:\\*\\*|__)?${label}(?:\\*\\*|__)?[ \\t]*:(?:\\*\\*|__)?[ \\t]*(.*)$`, 'i');
  for (const line of item.lines) {
    const m = re.exec(line);
    if (m) return m[1].trim();
  }
  // `... Answer: x` on the item's first line, after the question itself
  const inline = new RegExp(`(?:^|[\\s(—–-])${label}[ \\t]*:[ \\t]*(.*)$`, 'i').exec(item.lines[0]);
  return inline ? inline[1].trim() : null;
}

/** "None" written as the whole section: the person decided there is nothing to list. */
function saysNone(body) {
  return /^none\b/i.test(visibleLines(body).join('\n').trim());
}

/** A short one-line form of an item for messages. */
function brief(text) {
  const one = String(text).split('\n')[0].trim();
  return one.length > 80 ? `${one.slice(0, 77)}...` : one;
}

// ---- the concept ---------------------------------------------------------------

/**
 * Read a concept file.
 * Returns { front, frontProblems, sections: {name: body|null}, duplicates, unclosedFence,
 * unclosedComment, odd, eol }.
 */
export function parseConcept(text) {
  const sc = scan(text ?? '', CONCEPT_SECTION_NAMES);
  const fm = parseFrontMatter(sc.lines);
  const bodies = {};
  const duplicates = [];
  sc.heads.forEach((h, k) => {
    if (fm.end != null && h <= fm.end) return;
    const name = CONCEPT_SECTION_NAMES.find((n) => n.toLowerCase() === sc.names[k].toLowerCase());
    if (!name) return;
    const body = normalize(sc.lines.slice(h + 1, k + 1 < sc.heads.length ? sc.heads[k + 1] : sc.lines.length));
    if (name in bodies) duplicates.push(name);
    else bodies[name] = body;
  });
  return {
    front: fm.data,
    frontProblems: fm.problems,
    frontEnd: fm.end,
    sections: Object.fromEntries(CONCEPT_SECTION_NAMES.map((n) => [n, n in bodies ? bodies[n] : null])),
    duplicates,
    unclosedFence: sc.unclosedFence,
    unclosedComment: sc.unclosedComment,
    odd: sc.odd,
    eol: sc.eol,
  };
}

/** Each invariant: { id, text, gate }. An id is `I1`, `I2`... at the start of the item. */
export function invariantsOf(body) {
  return listItems(body).map((item) => {
    const m = /^(?:\*\*|__)?(I\d{1,4})(?:\*\*|__)?[ \t]*[:.)\-–—](?:\*\*|__)?[ \t]*/i.exec(item.text);
    const gate = field(item, 'Gate');
    return { id: m ? m[1].toUpperCase() : null, text: item.text, gate: unsettled(gate) ? null : gate };
  });
}

/** Each question in the ledger: { text, answer }. answer is null while it is open. */
export function questionsOf(body) {
  return listItems(body).map((item) => {
    const answer = field(item, 'Answer');
    return { text: item.text, answer: unsettled(answer, { noneCounts: true }) ? null : answer };
  });
}

/**
 * Whether the concept is ready for a person to confirm.
 * Returns { ok, problems, notes, parsed, invariants, questions }.
 */
export function checkConceptReady(text, { file = CONCEPT_FILE } = {}) {
  if (text == null) {
    const missing = `${file} is missing: write it with the idea skill (/sureship:idea), or start the work with \`sureship work new <name> --path full\``;
    return { ok: false, problems: [missing], notes: [], parsed: null, invariants: [], questions: [] };
  }
  const parsed = parseConcept(text);
  const problems = [...parsed.frontProblems];
  const notes = [];
  if (parsed.front) {
    for (const e of validateFront(parsed.front)) problems.push(e);
  }
  for (const name of parsed.duplicates) problems.push(`${name}: the section appears more than once; keep one`);
  if (parsed.unclosedFence) problems.push(`the code block that opens on line ${parsed.unclosedFence} is never closed, so everything after it reads as code; close it`);
  if (parsed.unclosedComment) problems.push(`the HTML comment that opens on line ${parsed.unclosedComment} is never closed, so a reader sees nothing after it; close it with -->`);
  for (const o of parsed.odd) {
    const name = CONCEPT_SECTION_NAMES.find((n) => o.text.toLowerCase().includes(n.toLowerCase())) ?? 'Name';
    problems.push(`line ${o.line} ("${o.text.slice(0, 60)}") looks like a concept heading but isn't one: write it as \`## ${name}\` or reword it`);
  }
  for (const { name, holds } of CONCEPT_SECTIONS) {
    const body = parsed.sections[name];
    if (body == null) problems.push(`${name}: the section is missing (## ${name}: ${holds})`);
    else if (MUST_FILL.includes(name) && !visibleLines(body).join('\n').trim()) {
      problems.push(name === 'Invariants'
        ? 'Invariants: the section is empty: list what must always stay true, each with `Gate:`, or write "None." if nothing must'
        : `${name}: the section is empty (${holds})`);
    } else if (visibleLines(body).some((l) => l.includes(TO_FILL))) {
      problems.push(`${name}: still has a line to fill in: ${brief(visibleLines(body).find((l) => l.includes(TO_FILL)))}`);
    }
  }

  const questions = parsed.sections['Questions ledger'] == null ? [] : questionsOf(parsed.sections['Questions ledger']);
  for (const q of questions.filter((x) => !x.answer)) {
    problems.push(`Questions ledger: an open question: "${brief(q.text)}": answer it on a line starting \`Answer:\`, or move it to Parked`);
  }

  const invBody = parsed.sections.Invariants;
  const invariants = invBody == null ? [] : invariantsOf(invBody);
  if (invBody != null && !invariants.length && visibleLines(invBody).join('\n').trim() && !saysNone(invBody)) {
    problems.push('Invariants: write each invariant as a list item (`- I1: ...` with a `Gate:` line), or "None." if nothing must stay true');
  }
  const seen = new Set();
  for (const inv of invariants) {
    if (!inv.id) problems.push(`Invariants: "${brief(inv.text)}" has no id: start it with I1:, I2: and so on, so the spec can map it to a gate`);
    else if (seen.has(inv.id)) problems.push(`Invariants: ${inv.id} is used twice; give each invariant its own id`);
    else seen.add(inv.id);
    if (!inv.gate) problems.push(`Invariants: ${inv.id ?? `"${brief(inv.text)}"`} has no gate: add a \`Gate:\` line naming the test or check that proves it`);
  }
  if (invBody != null && saysNone(invBody) && !invariants.length) notes.push('Invariants: none listed. The spec will have no invariant to map to a gate.');

  return { ok: !problems.length, problems, notes, parsed, invariants, questions };
}

function validateFront(front) {
  const errors = [];
  if (!('status' in front)) errors.push('front matter: `status` is missing (one of exploring, questions, ready, confirmed)');
  else if (!CONCEPT_STATUS.includes(front.status)) errors.push(`front matter: status "${front.status}" is not one of ${CONCEPT_STATUS.join(', ')}`);
  for (const k of Object.keys(front)) if (!(k in conceptFrontSchema.properties)) errors.push(`front matter: "${k}" is not a known field (only status)`);
  return errors;
}

/** The concept with its front matter status set, keeping the file's line endings. */
export function setConceptStatus(text, status) {
  if (!CONCEPT_STATUS.includes(status)) throw new Error(`"${status}" is not a concept status`);
  const sc = scan(text, []);
  const fm = parseFrontMatter(sc.lines);
  if (fm.end == null) throw new Error('the concept has no front matter block to record its status in');
  const lines = [...sc.lines];
  const at = lines.slice(1, fm.end).findIndex((l) => /^status[ \t]*:/.test(l));
  if (at === -1) lines.splice(1, 0, `status: ${status}`);
  else lines[at + 1] = `status: ${status}`;
  return lines.join(sc.eol);
}

/** An empty concept for a new work item, with the sections to fill. */
export function blankConcept(title) {
  const t = String(title || '').replace(/\s+/g, ' ').trim() || 'New work';
  return `---
status: exploring
---

# ${t}

## Problem

<!-- What is wrong or missing, and for whom. -->

## What exists

<!-- What the code already has that touches this. Read the code before writing it. -->

## Options

<!-- The ways this could be built, with what each costs. -->

## Decisions

<!-- Numbered: what was chosen, by whom and why. -->

## Invariants

<!-- What must always stay true, each with the gate that proves it:
- I1: A paid order is never charged twice.
  Gate: test/payments.test.js, "charges once"
Write "None." if nothing must. -->

## Questions ledger

<!-- Every question asked, each with its answer:
- Who can cancel an order?
  Answer: the buyer, until it ships.
An open question blocks \`sureship concept ready\`; move one that can wait to Parked. -->

## Traps

<!-- What could go wrong and how it would show. -->

## Breakdown

<!-- The pieces of work, in order. -->

## Parked

<!-- Ideas and questions kept for later. -->
`;
}
