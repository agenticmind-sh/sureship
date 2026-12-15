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

import { scan, normalize, TO_FILL } from './rules.js';
import { verifyVerdict } from './signing.js';
import { validate } from './schema.js';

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
    slug: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$' },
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
    if (!line.trim() || line === HTML_BLOCK || /^\s*#/.test(line)) continue;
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

// a marker with nothing after it is an item too: its text starts on the next line
const ITEM_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]+(.*)|[ \t]*)$/;

/**
 * The top-level list items of a section body, as reader-visible text (comments and fenced
 * code left out). An item runs until the next top-level item, or until a blank line followed
 * by a line that isn't indented. A list item indented to its parent's text is nested in it,
 * as a reader sees it: it is kept apart in `nested`, so its lines never stand in for the
 * parent's own. Each item: { text, lines, own, nested: [{ text, lines }] }.
 */
export function listItems(body) {
  const lines = visibleLines(body, { breaks: true }).map(expandLead);
  const items = [];
  let cur = null;
  let sub = null;
  let blank = false;
  const head = (m, line) => {
    const text = (m[3] ?? '').trim();
    return { lines: [text], indent: text ? line.length - m[3].length : line.length + 1 };
  };
  // an item whose marker stood alone takes its first text line as its head
  const push = (to, text) => {
    if (to.lines.length === 1 && !to.lines[0]) to.lines[0] = text;
    else to.lines.push(text);
  };
  for (const line of lines) {
    if (line === HTML_BLOCK) {
      cur = null; // a comment block ends the list item above it
      sub = null;
      blank = false;
      continue;
    }
    const quote = /^ *>[ \t>]*(.*)$/.exec(line);
    const m = ANY_ITEM_RE.exec(line) ?? (quote ? ANY_ITEM_RE.exec(quote[1]) : null);
    // any list marker indented past the top level, however deep, is a nested item: the check
    // is stricter than a markdown reader here, so nothing nested can pass as the item's own
    if (m && cur && (quote || leading(line) >= cur.indent || leading(line) > 3)) {
      sub = head(m, line);
      cur.nested.push(sub);
      cur.lines.push(line.trim());
      blank = false;
      continue;
    }
    if (m && !quote && leading(line) <= 3) {
      cur = { ...head(m, line), own: null, nested: [] };
      cur.own = [cur.lines[0]];
      sub = null;
      items.push(cur);
      blank = false;
      continue;
    }
    if (!line.trim()) {
      blank = true;
      continue;
    }
    // a quote at the margin is a block of its own, never part of the item above it
    if (cur && !(quote && leading(line) < cur.indent) && (!blank || /^ {2,}/.test(line))) {
      const text = line.trim();
      if (sub && leading(line) >= sub.indent) push(sub, text);
      else {
        sub = null;
        if (cur.own.length === 1 && !cur.own[0]) {
          cur.own[0] = text;
          cur.lines[0] = text;
        } else {
          cur.own.push(text);
          cur.lines.push(text);
        }
      }
      if (sub) cur.lines.push(text);
      blank = false;
      continue;
    }
    cur = null; // prose after the list
    sub = null;
    blank = false;
  }
  for (const it of items) {
    it.text = it.lines.join('\n');
    for (const n of it.nested) n.text = n.lines.join('\n');
  }
  return items;
}

const ANY_ITEM_RE = /^( *)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*)|[ \t]*)$/;

/** The line with its leading tabs expanded to the next multiple of four columns. */
function expandLead(line) {
  const lead = /^[ \t]*/.exec(line)[0];
  let col = 0;
  for (const ch of lead) col = ch === '\t' ? col + 4 - (col % 4) : col + 1;
  return ' '.repeat(col) + line.slice(lead.length);
}

/** A nested item that is only a `Label: value` line for its parent, such as `- Answer: yes`. */
export function fieldLine(nested, labels) {
  return labels.some((l) => new RegExp(`^(?:\\*\\*|__)?${l}(?:\\*\\*|__)?[ \\t]*:`, 'i').test(nested.lines[0]));
}

function leading(line) {
  return /^ */.exec(line)[0].length;
}

/** Reader-visible lines that are not part of any top-level list item, nor a ### subheading (one that asks a question still counts). */
export function outsideItems(body) {
  const loose = [];
  let inItem = false;
  let indent = 0; // the column the current item's text starts at
  let blank = false;
  for (const line of visibleLines(body, { breaks: true }).map(expandLead)) {
    const m = ITEM_RE.exec(line);
    if (line === HTML_BLOCK) {
      inItem = false;
      blank = false;
    } else if (m) {
      inItem = true;
      indent = m[1] ? line.length - m[1].length : line.length + 1;
      blank = false;
    } else if (!line.trim()) blank = true;
    else if (/^ {0,3}>/.test(line) && (!inItem || leading(line) < indent)) {
      inItem = false;
      blank = false;
      loose.push(line.trim());
    }
    else if (/^ {0,3}#{3,6}([ \t]|$)/.test(line) && !/\?[ \t]*#*[ \t]*$/.test(line)) {
      inItem = false;
      blank = false;
    }
    else if (inItem && (!blank || /^( {2,}|\t)/.test(line))) blank = false;
    else {
      inItem = false;
      blank = false;
      loose.push(line.trim());
    }
  }
  return loose;
}

/** The body as a reader sees it, line by line: no fenced code. Comments are already gone. */
export function visibleLines(body, { breaks = false } = {}) {
  const sc = scan(body ?? '', []);
  return sc.lines.filter((l, i) => !sc.inFence[i] && (breaks || l !== HTML_BLOCK));
}

/**
 * What a line hidden by a comment block (one that starts its line at column 0) becomes: a
 * reader sees nothing there, yet the block ends any list item or paragraph above it, so the
 * list reading keeps it as a break while every other reading drops it.
 */
export const HTML_BLOCK = '\u0001';

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * The text with HTML comments blanked out the way a markdown reader hides them, keeping every
 * line (so line numbers stay) and every code block and code span as written: a `<!--` inside
 * fenced code or a `code span` is text, not a comment. Returns { text, unclosed, ambiguous }:
 * unclosed is the line of a comment that never closes, which hides everything after it, and
 * ambiguous { line, why } a comment whose reach a reader may see differently: one that starts
 * inside a code span running over several lines ('span'), or one that runs over several lines
 * without starting its line at column 0 ('multiline'), or one at column 0 with text after its
 * --> on the line that closes it ('trailing').
 *
 * With `mark`, a comment that `keep(comment)` doesn't keep leaves COMMENT_MARK on the line it
 * opened on, so a caller can tell where hidden text was, by the same reading as everything else.
 */
export const COMMENT_MARK = '\u0002';
export function stripComments(text, { mark = false, keep = () => false } = {}) {
  const raw = String(text ?? '');
  const eol = /\r\n/.test(raw) ? '\r\n' : '\n';
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let fence = null;
  let comment = null; // line where the open comment started
  let tick = null; // { line, len }: a backtick run with no close on its own line, so a code span may run on
  let ambiguous = null; // { line, why }
  let commentBlock = false; // the open comment starts its line, so it runs past blank lines
  let blockFrom = null; // the line a column-0 comment block started on
  let cur = null; // { line, text } of the open comment, for `mark`
  const marks = new Set();
  const done = () => {
    if (mark && !keep(cur.text)) marks.add(cur.line);
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (!line.trim()) tick = null; // a code span never crosses a blank line
    if (comment == null && fence) {
      const f = FENCE_OPEN.exec(line);
      if (f && f[1][0] === fence.ch && f[1].length >= fence.len && !f[2].trim()) fence = null;
      out.push(line);
      continue;
    }
    if (comment == null) {
      const f = FENCE_OPEN.exec(line);
      if (f && !(f[1][0] === '`' && f[2].includes('`'))) {
        fence = { ch: f[1][0], len: f[1].length };
        tick = null;
        out.push(line);
        continue;
      }
    }
    let kept = '';
    let k = 0;
    while (k < line.length) {
      if (comment != null) {
        const close = line.indexOf('-->', k);
        if (close === -1) {
          cur.text += `${line.slice(k)}\n`;
          k = line.length;
          break;
        }
        cur.text += line.slice(k, close + 3);
        done();
        comment = null;
        k = close + 3;
        continue;
      }
      if (line[k] === '`') {
        const run = /^`+/.exec(line.slice(k))[0];
        if (tick && run.length === tick.len) {
          tick = null; // closes the span opened on an earlier line
          kept += run;
          k += run.length;
          continue;
        }
        const end = line.indexOf(run, k + run.length);
        // a span closes only on a run of exactly the same length
        let close = end;
        while (close !== -1 && line[close + run.length] === '`') close = line.indexOf(run, close + run.length + 1);
        if (close === -1) {
          tick ??= { line: i + 1, len: run.length };
          kept += run;
          k += run.length;
        } else {
          kept += line.slice(k, close + run.length);
          k = close + run.length;
        }
        continue;
      }
      if (line.startsWith('<!--', k)) {
        if (tick != null) ambiguous ??= { line: i + 1, why: 'span' };
        // a comment that runs over several lines hides them only as a block of its own, starting
        // its line at column 0: a reader then hides everything up to -->. Anywhere else (mid-line,
        // in a list item or a quote, indented) a reader may end it sooner and see what follows.
        commentBlock = k === 0 && !kept;
        if (commentBlock) blockFrom = i;
        comment = i + 1;
        cur = { line: i, text: '<!--' };
        k += 4;
        if (line.startsWith('>', k) || line.startsWith('->', k)) {
          comment = null; // <!--> and <!---> end at once
          cur.text += line.startsWith('>', k) ? '>' : '->';
          done();
          k += line.startsWith('>', k) ? 1 : 2;
        }
        continue;
      }
      kept += line[k];
      k += 1;
    }
    if (comment === i + 1 && !commentBlock) ambiguous ??= { line: i + 1, why: 'multiline' };
    if (blockFrom != null) {
      // a reader treats every line of the block, to the end of the line that closes it, as
      // hidden HTML that ends the list item or paragraph above it. Text after the --> on that
      // line still shows, outside any list: the check can't read it as markdown, so it refuses.
      if (comment == null && kept.trim()) ambiguous ??= { line: i + 1, why: 'trailing' };
      out.push(HTML_BLOCK);
      if (comment == null) blockFrom = null;
      continue;
    }
    out.push(kept);
  }
  if (cur) done(); // never closed: the check refuses it anyway
  for (const i of marks) out[i] = out[i] === HTML_BLOCK ? COMMENT_MARK : `${out[i]}${COMMENT_MARK}`;
  return { text: out.join(eol), unclosed: comment, ambiguous };
}

/**
 * A value that still has to be written: empty, the to-fill marker, or a placeholder such as
 * TBD, "pending" or "not yet". For a gate, "none" and "n/a" are placeholders too; for an
 * answer they can be the answer.
 */
const PLACEHOLDER = /^[(\[]?\s*(tbd|tba|todo|to ?do|to be (decided|determined|confirmed|agreed|defined)|pending|unknown|undecided|unsure|not (yet|decided|sure|known)|open|later|\?+|-+|…|\.\.\.)(?![a-z])/i;
export function unsettled(v, { noneCounts = false } = {}) {
  const t = String(v ?? '').trim();
  if (!t || t.includes(TO_FILL) || PLACEHOLDER.test(t)) return true;
  if (/^(none|n\/?a)\s+(yet|for now|so far)\b/i.test(t)) return true;
  return !noneCounts && /^[(\[]?\s*(n\/?a|none)(?![a-z])/i.test(t);
}

/**
 * The text after `Label:` in an item, or null. It counts at the start of a line after the
 * item's first, or on the first line after the question or statement has ended (`?`, `.`,
 * `!`, `)`), so "Should the API answer: 404 or 410?" is a question, not an answer.
 */
export function field(item, label) {
  const deco = '(?:\\*\\*|__)?';
  const start = new RegExp(`^${deco}${label}${deco}[ \\t]*:${deco}[ \\t]*(.*)$`, 'i');
  // the item's own lines, then a nested item that is only this field: never a line that
  // belongs to another nested item
  for (const line of item.own.slice(1)) {
    const m = start.exec(line);
    if (m) return m[1].trim();
  }
  for (const n of item.nested) {
    const m = fieldLine(n, [label]) ? start.exec(n.lines[0]) : null;
    if (m) return [m[1], ...n.lines.slice(1)].join(' ').trim();
  }
  const inline = new RegExp(`[?.!)][ \\t]+(?:[—–-][ \\t]+)?${deco}${label}${deco}[ \\t]*:${deco}[ \\t]*(.*)$`, 'i').exec(item.own[0]);
  return inline ? inline[1].trim() : null;
}

/** "None" written as the whole section: the person decided there is nothing to list. */
export function saysNone(body) {
  const t = visibleLines(body).join('\n').trim();
  return /^none\b/i.test(t) && !/^none\s+(yet|for now|so far)\b/i.test(t) && !/^none\b[^\n]*\b(still|tbd|later)\b/i.test(t);
}

/** A short one-line form of an item for messages. */
export function brief(text) {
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
  return readSections(text, CONCEPT_SECTION_NAMES, { frontMatter: true });
}

/**
 * Read a markdown file of fixed `## ` sections the way a reader sees it: comments gone, code
 * left alone. With frontMatter, the file starts with a `---` block. Returns { front,
 * frontProblems, frontEnd, sections: {name: body|null}, duplicates, unknown, setext,
 * ambiguousComment, unclosedFence, unclosedComment, odd, eol }.
 */
export function readSections(text, names, { frontMatter = false } = {}) {
  const stripped = stripComments(String(text ?? '').replace(/^\ufeff/, ''));
  const sc = scan(stripped.text, names);
  const fm = frontMatter ? parseFrontMatter(sc.lines) : { data: null, problems: [], end: null };
  const bodies = {};
  const duplicates = [];
  const unknown = [];
  sc.heads.forEach((h, k) => {
    if (fm.end != null && h <= fm.end) return;
    const name = names.find((n) => n.toLowerCase() === sc.names[k].toLowerCase());
    if (!name) {
      unknown.push({ line: h + 1, name: sc.names[k] });
      return;
    }
    const body = normalize(sc.lines.slice(h + 1, k + 1 < sc.heads.length ? sc.heads[k + 1] : sc.lines.length));
    if (name in bodies) duplicates.push(name);
    else bodies[name] = body;
  });
  // a line over a --- or === line is a heading to a reader, whatever its text: the check
  // only reads ## sections, so any such heading would hide what follows from it
  const setext = [];
  for (let i = 1; i < sc.lines.length; i++) {
    if (fm.end != null && i <= fm.end) continue;
    if (sc.inFence[i] || !/^ {0,3}(=+|-+)[ \t]*$/.test(sc.lines[i])) continue;
    // the paragraph the underline sits under: every line back to a blank line, a fence, a
    // heading or a rule. Its text is the heading, whatever the indentation of its lines.
    let j = i - 1;
    const run = [];
    while (j >= 0 && !(fm.end != null && j <= fm.end) && !sc.inFence[j] && sc.lines[j].trim() && sc.lines[j] !== HTML_BLOCK && !/^ {0,3}(#{1,6}([ \t]|$)|(=+|-+|\*+|_+)[ \t]*$)/.test(sc.lines[j])) {
      run.unshift(sc.lines[j]);
      j -= 1;
    }
    if (!run.length) continue;
    // under a list item or a quote, --- is a rule and === plain text; indented 4 or more
    // after a blank line, the run is code. A table's header row over its --- row is a table.
    if (run.some((l) => ITEM_RE.test(l) || /^ {0,3}>/.test(l)) || /^( {4,}|\t)/.test(run[0])) continue;
    setext.push({ line: i - run.length + 1, text: run.map((l) => l.trim()).join(' ') });
  }
  // what comes before the first section, as raw lines (a spec allows only its title there)
  const start = fm.end != null ? fm.end + 1 : 0;
  const firstHead = sc.heads.find((h) => fm.end == null || h > fm.end) ?? sc.lines.length;
  const prelude = sc.lines.slice(start, firstHead).map((text, i) => ({ text, line: start + i + 1, code: Boolean(sc.inFence[start + i]) }));
  return {
    front: fm.data,
    frontProblems: fm.problems,
    prelude,
    setext,
    ambiguousComment: stripped.ambiguous,
    frontEnd: fm.end,
    sections: Object.fromEntries(names.map((n) => [n, n in bodies ? bodies[n] : null])),
    duplicates,
    unknown,
    unclosedFence: sc.unclosedFence,
    unclosedComment: stripped.unclosed,
    odd: sc.odd,
    eol: sc.eol,
  };
}

/**
 * Problems with the shape of a file read by readSections: a repeated or unknown section, a
 * heading the check can't see, a code block or comment a reader sees differently. `kind`
 * names the file in messages ("concept", "spec").
 */
export function structureProblems(parsed, names, kind) {
  const problems = [];
  for (const name of parsed.duplicates) problems.push(`${name}: the section appears more than once; keep one`);
  for (const u of parsed.unknown) {
    problems.push(`line ${u.line}: "## ${brief(u.name)}" is not one of the ${kind} sections, so the check doesn't read it: move its text under one of them (### headings are fine inside a section)`);
  }
  if (parsed.unclosedFence) problems.push(`the code block that opens on line ${parsed.unclosedFence} is never closed, so everything after it reads as code; close it`);
  if (parsed.unclosedComment) problems.push(`the HTML comment that opens on line ${parsed.unclosedComment} is never closed, so a reader sees nothing after it; close it with -->`);
  if (parsed.ambiguousComment) {
    const { line, why } = parsed.ambiguousComment;
    const what = {
      span: 'starts where a `code span` may still be open from an earlier line',
      trailing: 'starts its line and has text after its -->, which a reader sees as raw text outside any list',
      multiline: 'runs over several lines without starting its line at column 0, so a reader may end it sooner',
    }[why];
    problems.push(`line ${line}: an HTML comment ${what}, so it's unclear what a reader sees: close the comment on the line it opens, or start it at column 0, and keep code spans on one line`);
  }
  const oddLines = new Set(parsed.odd.map((o) => o.line));
  for (const h of parsed.setext) {
    if (oddLines.has(h.line)) continue;
    problems.push(`line ${h.line} ("${brief(h.text)}") reads as a heading because of the --- or === line under it, and the check reads only \`## \` sections: use \`### \` for a subheading, or leave a blank line before the line`);
  }
  for (const o of parsed.odd) {
    const name = names.find((n) => o.text.toLowerCase().includes(n.toLowerCase())) ?? 'Name';
    problems.push(`line ${o.line} ("${o.text.slice(0, 60)}") looks like a ${kind} heading but isn't one: write it as \`## ${name}\` or reword it`);
  }
  return problems;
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
  problems.push(...structureProblems(parsed, CONCEPT_SECTION_NAMES, 'concept'));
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

  const ledger = parsed.sections['Questions ledger'];
  const questions = ledger == null ? [] : questionsOf(ledger);
  if (ledger != null) {
    const loose = outsideItems(ledger);
    if (loose.length && !(saysNone(ledger) && !questions.length)) {
      problems.push(`Questions ledger: "${brief(loose[0])}" is not a list item: write each question as \`- <question>\` with an \`Answer:\` line, so the check can tell whether it is answered`);
    }
  }
  for (const item of ledger == null ? [] : listItems(ledger)) {
    const other = item.nested.find((n) => !fieldLine(n, ['Answer']));
    if (other) problems.push(`Questions ledger: "${brief(other.text)}" is a list item nested under "${brief(item.own[0])}", so the check can't tell whether it is answered: give it its own \`- \` item with its own \`Answer:\` line, or write it as part of the answer without a list marker`);
  }
  for (const q of questions.filter((x) => !x.answer)) {
    problems.push(`Questions ledger: an open question: "${brief(q.text)}": answer it on a line starting \`Answer:\`, or move it to Parked`);
  }

  const invBody = parsed.sections.Invariants;
  const invariants = invBody == null ? [] : invariantsOf(invBody);
  if (invBody != null && visibleLines(invBody).join('\n').trim() && !(saysNone(invBody) && !invariants.length) && outsideItems(invBody).length) {
    problems.push('Invariants: write each invariant as a list item (`- I1: ...` with a `Gate:` line), or "None." if nothing must stay true');
  }
  for (const item of invBody == null ? [] : listItems(invBody)) {
    const other = item.nested.find((n) => !fieldLine(n, ['Gate']));
    if (other) problems.push(`Invariants: "${brief(other.text)}" is a list item nested under "${brief(item.own[0])}": give each invariant its own \`- I<n>:\` item with its own \`Gate:\` line`);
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

/**
 * Whether a confirmation record counts for this concept as it is now: `raw` is the text of
 * confirmation.json (or null), and it must be a valid record for `file`, with the file's
 * current `digest`, signed by one of `keys` (the reviewer keys from the settings) for `repo`.
 * Returns { ok, reason, record }.
 */
export function checkConfirmationRecord(raw, { file, digest, keys, repo, slug } = {}) {
  if (raw == null) return { ok: false, reason: 'no person has confirmed it yet', record: null };
  let record;
  try {
    record = JSON.parse(String(raw));
  } catch {
    return { ok: false, reason: `its ${CONFIRMATION_FILE} is not valid JSON`, record: null };
  }
  const errors = validate(record, confirmationSchema, CONFIRMATION_FILE);
  if (errors.length) return { ok: false, reason: `its ${CONFIRMATION_FILE} is not a valid confirmation: ${errors[0]}`, record: null };
  if (record.file !== file) return { ok: false, reason: `its ${CONFIRMATION_FILE} confirms ${record.file}, not ${file}`, record };
  if (slug && record.slug !== slug) return { ok: false, reason: `its ${CONFIRMATION_FILE} confirms work item ${record.slug}, not ${slug}`, record };
  if (record.digest !== digest) return { ok: false, reason: `${file} changed after ${record.by} confirmed it, so it needs \`sureship concept ready\` and a new confirmation`, record };
  if (!keys || !repo) return { ok: false, reason: `the signature on ${CONFIRMATION_FILE} can't be checked without the reviewer keys and the repository`, record };
  const v = verifyVerdict(record, repo, keys, CONFIRMATION_PREFIX, { changed: 'the confirmation was edited after signing, or it was signed for another repository' });
  if (!v.ok) return { ok: false, reason: `the confirmation does not count: ${v.reason}`, record };
  return { ok: true, reason: null, record };
}
