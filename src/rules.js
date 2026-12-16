// The house rules: what every stage needs to know about a project before it plans work in
// it. They live at the top of the project's rule file (.sureship/rules.md by default) in six
// fixed sections, Stack, Naming, Folders, Migrations, Brand and Off-limits, and one
// confirmation line that a person writes with `sureship rules confirm`.
//
// The confirmation line carries a digest of the six sections, so editing any of them makes
// the rules unconfirmed again. The review rules below them ("## Rules", the rules that
// `sureship retro accept` adds, the sign-off paths) are not part of the digest: adding a
// review rule never needs a new confirmation.
//
// This module only reads and writes text. The commands that touch files are in
// src/commands/rules.js and src/commands/init.js.

import { createHash } from 'node:crypto';

export const DEFAULT_RULES_FILE = '.sureship/rules.md';

/** The six sections, in order, with what each holds. */
export const HOUSE_SECTIONS = Object.freeze([
  Object.freeze({ name: 'Stack', holds: 'languages, framework, database, where it runs, CI, the track' }),
  Object.freeze({ name: 'Naming', holds: 'how files, folders, functions and types are named' }),
  Object.freeze({ name: 'Folders', holds: 'what lives where' }),
  Object.freeze({ name: 'Migrations', holds: 'how the database schema changes, or that there is none' }),
  Object.freeze({ name: 'Brand', holds: 'colours, logo files and fonts that exist, or that there is no brand yet' }),
  Object.freeze({ name: 'Off-limits', holds: 'what Sureship and its agents must never touch' }),
]);
export const SECTION_NAMES = Object.freeze(HOUSE_SECTIONS.map((s) => s.name));

/** Written where a person still has to decide. A section with it is not filled. */
export const TO_FILL = '(to fill in)';

/** What the Brand section says when the project has no brand yet. */
export const NO_BRAND = 'None yet. Make one with a design tool, then record its colours, logo files and fonts here.';

export const UNCONFIRMED_LINE = 'Not confirmed yet: a person reads the sections below and runs `sureship rules confirm` in a terminal.';

const CONFIRMED_RE = /^Confirmed by (.+) on (\d{4}-\d{2}-\d{2}) \((sha256:[0-9a-f]{64})\)\.?$/;
const STATUS_RE = /^(Confirmed by |Not confirmed yet)/;

export const TRACKS = Object.freeze({ side: 'Lite', team: 'Standard', large: 'Program' });

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^ {0,3}##[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;

/**
 * Walk the file line by line the way a markdown reader does: code fences open and close by
 * CommonMark's rules, and only a `## ` heading outside a fence starts a section.
 * Returns { lines, eol, heads: [index of each section heading], names, unclosedFence, odd }.
 * `odd` lists lines outside fences that look like a house-rule heading but are not one
 * (`# Stack`, or a setext `Stack` underlined with --- or ===), which a reader could take for a
 * section the digest doesn't see. `unclosedComment` is the line of an HTML comment that never
 * closes, which hides everything after it from a reader.
 */
export function scan(text, lookAlike = SECTION_NAMES) {
  const raw = String(text);
  const eol = /\r\n/.test(raw) ? '\r\n' : '\n';
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const heads = [];
  const names = [];
  const inFence = [];
  const odd = [];
  let fence = null; // { ch, len, line }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = FENCE_RE.exec(line);
    if (fence) {
      inFence.push(true);
      if (f && f[1][0] === fence.ch && f[1].length >= fence.len && !f[2].trim()) fence = null;
      continue;
    }
    if (f && !(f[1][0] === '`' && f[2].includes('`'))) {
      fence = { ch: f[1][0], len: f[1].length, line: i + 1 };
      inFence.push(true);
      continue;
    }
    inFence.push(false);
    const h = HEADING_RE.exec(line);
    if (h) {
      heads.push(i);
      names.push(h[1].trim());
      continue;
    }
    // headings a reader takes for a house-rule section: `# Stack` or a setext `Stack` over ---/===.
    // Deeper headings (### Stack) are subheadings inside a section, and indented lines are code.
    if (/^ {0,3}\S/.test(line)) {
      const h1 = /^ {0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
      // a setext heading's text is its whole paragraph, so only a one-line paragraph counts
      const startsParagraph = i === 0 || !lines[i - 1].trim() || /^ {0,3}(#|`{3}|~{3})/.test(lines[i - 1]);
      const setext = !h1 && startsParagraph && /^ {0,3}(=+|-+)[ \t]*$/.test(lines[i + 1] ?? '') && !/^ {0,3}([-*+]|\d+[.)])[ \t]/.test(line) ? line.trim() : null;
      const text = (h1 ? h1[1] : setext ?? '').trim().toLowerCase();
      if (text && lookAlike.some((n) => n.toLowerCase() === text)) odd.push({ line: i + 1, text: line.trim() });
    }
  }
  // an HTML comment hides the rest of the file only when `<!--` starts a line outside code
  let unclosedComment = null;
  for (let i = 0; i < lines.length && !unclosedComment; i++) {
    if (inFence[i] || !/^ {0,3}<!--/.test(lines[i])) continue;
    const rest = [lines[i].slice(lines[i].indexOf('<!--') + 2), ...lines.slice(i + 1)].join('\n');
    const c = rest.indexOf('-->');
    if (c === -1) unclosedComment = i + 1;
    else i += rest.slice(0, c).split('\n').length - 1; // skip to the line that closes it
  }
  return { lines, eol, heads, names, inFence, unclosedFence: fence ? fence.line : null, unclosedComment, odd };
}

/** Split the file into its title preamble and `## ` sections, keeping every line. */
function split(text) {
  const sc = scan(text);
  const end = sc.heads.length ? sc.heads[0] : sc.lines.length;
  const preamble = sc.lines.slice(0, end).filter((_, i) => !sc.inFence[i]);
  const sections = sc.heads.map((h, k) => ({ name: sc.names[k], start: h, lines: sc.lines.slice(h + 1, k + 1 < sc.heads.length ? sc.heads[k + 1] : sc.lines.length) }));
  return { preamble, sections, scan: sc };
}

/** A section's body as the digest sees it: no trailing spaces, no blank lines at either end. */
export function normalize(lines) {
  const out = lines.map((l) => l.replace(/\s+$/, ''));
  while (out.length && out[0] === '') out.shift();
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

/** What a reader sees: the body without HTML comments. */
export function visible(body) {
  return body.replace(/<!--[\s\S]*?(-->|$)/g, '').trim();
}

/**
 * Read the house rules out of a rule file.
 * Returns { sections: {name: body|null}, duplicates, confirmation, statusLines, digest }.
 * confirmation is { by, date, digest } or null; digest is the digest of the six sections now.
 */
export function parseRules(text) {
  const { preamble, sections, scan: sc } = split(text ?? '');
  const bodies = {};
  const duplicates = [];
  for (const s of sections) {
    const name = SECTION_NAMES.find((n) => n.toLowerCase() === s.name.toLowerCase());
    if (!name) continue;
    if (name in bodies) duplicates.push(name);
    else bodies[name] = normalize(s.lines);
  }
  const statusLines = preamble.filter((l) => /^ {0,3}\S/.test(l) && STATUS_RE.test(l.trim()));
  let confirmation = null;
  const m = statusLines.length === 1 ? CONFIRMED_RE.exec(statusLines[0].trim()) : null;
  if (m) confirmation = { by: m[1].trim(), date: m[2], digest: m[3] };
  return {
    sections: Object.fromEntries(SECTION_NAMES.map((n) => [n, n in bodies ? bodies[n] : null])),
    duplicates,
    confirmation,
    statusLines,
    unclosedFence: sc.unclosedFence,
    unclosedComment: sc.unclosedComment,
    odd: sc.odd,
    digest: houseDigest(bodies),
  };
}

/** The digest a confirmation binds to: the six sections, by name, as text. */
export function houseDigest(bodies) {
  const canon = JSON.stringify(SECTION_NAMES.map((n) => [n, bodies[n] ?? null]));
  return 'sha256:' + createHash('sha256').update(canon).digest('hex');
}

/**
 * Whether the house rules are filled and confirmed.
 * Returns { ok, filled, confirmed, problems: [..], notes: [..], parsed }.
 */
export function checkRules(text, { file = DEFAULT_RULES_FILE } = {}) {
  if (text == null) {
    const missing = `${file} is missing: run \`sureship init --new\` for a new project or \`sureship init --from-code\` for one with code`;
    return { ok: false, filled: false, confirmed: false, fillProblems: [missing], problems: [missing], notes: [], parsed: null };
  }
  const parsed = parseRules(text);
  const problems = [];
  const notes = [];
  for (const name of parsed.duplicates) problems.push(`${name}: the section appears more than once; keep one`);
  if (parsed.unclosedFence) problems.push(`the code block that opens on line ${parsed.unclosedFence} is never closed, so everything after it reads as code; close it`);
  if (parsed.unclosedComment) problems.push(`the HTML comment that opens on line ${parsed.unclosedComment} is never closed, so a reader sees nothing after it; close it with -->`);
  for (const o of parsed.odd) problems.push(`line ${o.line} ("${o.text.slice(0, 60)}") looks like a house-rule heading but isn't one: write it as \`## ${SECTION_NAMES.find((n) => o.text.toLowerCase().includes(n.toLowerCase())) ?? 'Name'}\` or reword it`);
  for (const { name, holds } of HOUSE_SECTIONS) {
    const body = parsed.sections[name];
    if (body == null) problems.push(`${name}: the section is missing (## ${name}: ${holds})`);
    else if (!visible(body)) problems.push(`${name}: the section is empty (${holds})`);
    else {
      // every line left to fill in, so a person sees all of them at once
      for (const raw of visible(body).split('\n').filter((l) => l.includes(TO_FILL))) {
        const line = raw.trim();
        problems.push(`${name}: still has a line to fill in: ${line.length > 120 ? `${line.slice(0, 117)}...` : line}`);
      }
    }
  }
  if (parsed.sections.Brand != null && /^none yet\b/i.test(visible(parsed.sections.Brand))) {
    notes.push('Brand: there is no brand yet. Make one with a design tool, then record its colours, logo files and fonts in the Brand section.');
  }
  notes.push(...reviewRuleNotes(text));
  const filled = !problems.length;
  const fillProblems = [...problems];
  let confirmed = false;
  if (parsed.statusLines.length > 1) problems.push('the file has more than one confirmation line; keep only the newest');
  else if (!parsed.confirmation) problems.push('not confirmed: a person reads the house rules and runs `sureship rules confirm` in a terminal');
  else if (parsed.confirmation.digest !== parsed.digest) problems.push(`the house rules changed after ${parsed.confirmation.by} confirmed them on ${parsed.confirmation.date}: a person reads them again and runs \`sureship rules confirm\``);
  else confirmed = true;
  return { ok: filled && confirmed, filled, confirmed, problems, fillProblems, notes, parsed };
}

/** Write the confirmation line for the house rules as they are now. Refuses unless every section is filled. */
export function confirmRulesText(text, { by, date }) {
  const who = String(by ?? '').replace(/\s+/g, ' ').trim();
  if (!who) throw new Error('say who confirms the house rules');
  if (/[()]/.test(who) || / on \d{4}-/.test(who)) throw new Error('a name can not hold brackets or " on <date>"');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`"${date}" is not a date like 2026-12-15`);
  const check = checkRules(text);
  if (!check.filled) throw new Error(`the house rules are not ready to confirm:\n${check.fillProblems.map((p) => `  - ${p}`).join('\n')}`);
  const line = `Confirmed by ${who} on ${date} (${check.parsed.digest}).`;
  return setStatusLine(text, line);
}

/** Replace the confirmation line in the preamble, or add it under the title. Keeps the file's line endings. */
function setStatusLine(text, line) {
  const sc = scan(text);
  const { lines } = sc;
  const end = sc.heads.length ? sc.heads[0] : lines.length;
  const kept = [];
  let placed = false;
  for (let i = 0; i < lines.length; i++) {
    if (i < end && !sc.inFence[i] && /^ {0,3}\S/.test(lines[i]) && STATUS_RE.test(lines[i].trim())) {
      if (!placed) kept.push(line);
      placed = true;
    } else kept.push(lines[i]);
  }
  if (!placed) {
    const title = lines.findIndex((l, i) => i < end && !sc.inFence[i] && /^ {0,3}# /.test(l));
    if (title !== -1) kept.splice(title + 1, 0, '', line);
    else kept.unshift(line, '');
  }
  return kept.join(sc.eol);
}

/** The house-rule sections as markdown (all six unless `names` says which), from a map of name to body text. */
export function renderHouseSections(bodies, names = SECTION_NAMES) {
  return names.map((n) => `## ${n}\n\n${String(bodies[n] ?? placeholderFor(n)).trim()}\n`).join('\n');
}

const INTRO = `Every Sureship stage reads this file. The six house-rule sections below say how this project
is built. A person confirms them with \`sureship rules confirm\`; editing any of them makes
them unconfirmed again, and new work (the idea stage) waits until they are confirmed.`;

/** A whole new rule file: title, confirmation line, house rules, then the review rules. */
export function renderRulesFile(bodies, reviewPart) {
  return `# Rules for this project\n\n${UNCONFIRMED_LINE}\n\n${INTRO}\n\n${renderHouseSections(bodies)}\n${reviewPart.trim()}\n`;
}

/** The index of the line in lines[from, to) that is the placeholder outside any comment, or -1. */
function placeholderLine(lines, from, to, placeholder) {
  let inComment = false;
  for (let i = from; i < to; i++) {
    let rest = lines[i];
    let outside = '';
    while (rest) {
      if (inComment) {
        const end = rest.indexOf('-->');
        if (end === -1) rest = '';
        else {
          rest = rest.slice(end + 3);
          inComment = false;
        }
      } else {
        const open = rest.indexOf('<!--');
        if (open === -1) {
          outside += rest;
          rest = '';
        } else {
          outside += rest.slice(0, open);
          rest = rest.slice(open + 4);
          inComment = true;
        }
      }
    }
    if (outside.trim() === placeholder && outside.trim() === lines[i].trim()) return i;
  }
  return -1;
}

/** What a section says before anyone wrote in it. */
export function placeholderFor(name) {
  return `${TO_FILL}: ${HOUSE_SECTIONS.find((s) => s.name === name).holds}`;
}

/**
 * Add the house-rule sections an existing rule file is missing, at the top, keeping every
 * line that is there. A section that still holds only the placeholder `init` or the template
 * wrote (comments aside) has that one line replaced from `bodies` where it has one, and keeps
 * its comments; a section anyone wrote in outside a comment is never touched.
 * Keeps the file's line endings. Returns { text, added: [names], filled: [names] }.
 */
export function addHouseSections(text, bodies) {
  const parsed = parseRules(text);
  const sc = scan(text);
  const lines = [...sc.lines];
  // fill untouched placeholders in place, from the bottom up so earlier indexes hold
  const filled = [];
  for (let k = sc.heads.length - 1; k >= 0; k--) {
    const name = SECTION_NAMES.find((n) => n.toLowerCase() === sc.names[k].toLowerCase());
    if (!name || !bodies[name] || !String(bodies[name]).trim()) continue;
    if (parsed.duplicates.includes(name)) continue;
    // untouched: only the placeholder, with or without the template's guidance comment
    if (visible(parsed.sections[name]) !== placeholderFor(name)) continue;
    const from = sc.heads[k] + 1;
    const to = k + 1 < sc.heads.length ? sc.heads[k + 1] : lines.length;
    // replace the placeholder line alone: every comment, the template's and a person's, stays
    const at = placeholderLine(lines, from, to, placeholderFor(name));
    if (at === -1) continue;
    lines.splice(at, 1, ...String(bodies[name]).trim().split('\n'));
    filled.unshift(name);
  }
  const missing = SECTION_NAMES.filter((n) => parsed.sections[n] == null);
  if (!missing.length && !filled.length) return { text, added: [], filled: [] };
  if (!missing.length) return { text: lines.join(sc.eol), added: [], filled };
  const block = renderHouseSections(bodies, missing);
  const firstHead = filled.length ? scan(lines.join('\n')).heads[0] : sc.heads[0];
  const at = firstHead === undefined ? lines.length : firstHead;
  const head = lines.slice(0, at);
  const headScan = scan(head.join('\n'));
  if (!head.some((l, i) => !headScan.inFence[i] && /^ {0,3}\S/.test(l) && STATUS_RE.test(l.trim()))) {
    const title = head.findIndex((l, i) => !headScan.inFence[i] && /^ {0,3}# /.test(l));
    head.splice(title === -1 ? 0 : title + 1, 0, ...(title === -1 ? [UNCONFIRMED_LINE, ''] : ['', UNCONFIRMED_LINE]));
  }
  while (head.length && head[head.length - 1].trim() === '') head.pop();
  const rest = lines.slice(at);
  const tail = rest.length ? `\n${rest.join('\n').replace(/\s*$/, '\n')}` : '';
  const out = `${head.length ? `${head.join('\n')}\n\n` : ''}${block}${tail}`;
  return { text: sc.eol === '\n' ? out : out.replace(/\n/g, sc.eol), added: missing, filled };
}

/** Words that give a rule its reason. */
const REASON_WORDS = /\b(why|because|since|so that|otherwise|or else)\b/i;

/**
 * The review rules (the list items under `## Rules` and its `###` groups) that give no reason.
 * A rule without its why can't be judged on a case it didn't foresee, so `sureship rules check`
 * notes each one. Notes only: they never stop work.
 */
export function reviewRuleNotes(text) {
  const { sections, scan: sc } = split(text ?? '');
  const out = [];
  for (const s of sections) {
    if (s.name.toLowerCase() !== 'rules') continue;
    // code blocks and comments are no rules: blank the one, drop the other, then read the list
    const body = s.lines
      .map((line, k) => (sc.inFence[s.start + 1 + k] ? '' : line))
      .join('\n')
      .replace(/<!--[\s\S]*?(-->|$)/g, (c) => c.replace(/[^\n]/g, ''))
      .replace(/^[ \t]+/gm, (lead) => lead.replace(/ {0,3}\t/g, '    ')); // tabs to 4-column stops
    const items = [];
    let open = null; // the item being read: { lines, indent } where indent is where its text starts
    let blank = false;
    for (const line of body.split('\n')) {
      const marker = /^( {0,3})([-*+]|\d+[.)])([ \t]+)\S/.exec(line);
      const indent = line.length - line.trimStart().length;
      if (!line.trim()) {
        blank = true;
        continue;
      }
      if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line) || /^ {0,3}#{1,6}([ \t]|$)/.test(line)) {
        open = null; // a thematic break or a heading ends the list
      } else if (open && indent >= open.indent) {
        open.lines.push(line); // a nested item or a continuation belongs to the item it is under
      } else if (marker) {
        // five spaces or more after the marker: the text starts one space after it (the rest is code)
        open = { lines: [line], indent: marker[1].length + marker[2].length + (marker[3].length > 4 ? 1 : marker[3].length) };
        items.push(open.lines);
      } else if (open && !blank) {
        open.lines.push(line); // a lazy continuation of the item's paragraph
      } else {
        open = null;
      }
      blank = false;
    }
    for (const item of items) {
      const said = item.join('\n').replace(/\s+/g, ' ').trim().replace(/^([-*+]|\d+[.)]) (\[[ xX]\] )?/, '').trim();
      if (!said || REASON_WORDS.test(said)) continue;
      out.push(`Rules: "${said.length > 70 ? `${said.slice(0, 67)}...` : said}" gives no reason. Say why it matters (Why: ...), so the reviewer can judge a case the rule didn't foresee.`);
    }
  }
  return out;
}
