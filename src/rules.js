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

/** Split the file into its title preamble and `## ` sections, keeping every line. */
function split(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const sections = [];
  const preamble = [];
  let cur = null;
  let fence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = !fence && /^## +(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      cur = { name: h[1].trim(), lines: [] };
      sections.push(cur);
    } else if (cur) {
      cur.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  return { preamble, sections };
}

/** A section's body as the digest sees it: no trailing spaces, no blank lines at either end. */
function normalize(lines) {
  const out = lines.map((l) => l.replace(/\s+$/, ''));
  while (out.length && out[0] === '') out.shift();
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

/** What a reader sees: the body without HTML comments. */
function visible(body) {
  return body.replace(/<!--[\s\S]*?(-->|$)/g, '').trim();
}

/**
 * Read the house rules out of a rule file.
 * Returns { sections: {name: body|null}, duplicates, confirmation, statusLines, digest }.
 * confirmation is { by, date, digest } or null; digest is the digest of the six sections now.
 */
export function parseRules(text) {
  const { preamble, sections } = split(text ?? '');
  const bodies = {};
  const duplicates = [];
  for (const s of sections) {
    const name = SECTION_NAMES.find((n) => n.toLowerCase() === s.name.toLowerCase());
    if (!name) continue;
    if (name in bodies) duplicates.push(name);
    else bodies[name] = normalize(s.lines);
  }
  const statusLines = preamble.filter((l) => STATUS_RE.test(l.trim()));
  let confirmation = null;
  const m = statusLines.length === 1 ? CONFIRMED_RE.exec(statusLines[0].trim()) : null;
  if (m) confirmation = { by: m[1].trim(), date: m[2], digest: m[3] };
  return {
    sections: Object.fromEntries(SECTION_NAMES.map((n) => [n, n in bodies ? bodies[n] : null])),
    duplicates,
    confirmation,
    statusLines,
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
  for (const { name, holds } of HOUSE_SECTIONS) {
    const body = parsed.sections[name];
    if (body == null) problems.push(`${name}: the section is missing (## ${name}: ${holds})`);
    else if (!visible(body)) problems.push(`${name}: the section is empty (${holds})`);
    else if (body.includes(TO_FILL)) {
      const line = body.split('\n').find((l) => l.includes(TO_FILL)).trim();
      problems.push(`${name}: still has a line to fill in: ${line.length > 120 ? `${line.slice(0, 117)}...` : line}`);
    }
  }
  if (parsed.sections.Brand != null && /^none yet\b/i.test(visible(parsed.sections.Brand))) {
    notes.push('Brand: there is no brand yet. Make one with a design tool, then record its colours, logo files and fonts in the Brand section.');
  }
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

/** Replace the confirmation line in the preamble, or add it under the title. */
function setStatusLine(text, line) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const firstSection = lines.findIndex((l) => /^## /.test(l));
  const end = firstSection === -1 ? lines.length : firstSection;
  const kept = [];
  let placed = false;
  for (let i = 0; i < lines.length; i++) {
    if (i < end && STATUS_RE.test(lines[i].trim())) {
      if (!placed) kept.push(line);
      placed = true;
    } else kept.push(lines[i]);
  }
  if (!placed) {
    const title = kept.findIndex((l) => /^# /.test(l));
    if (title !== -1 && title < end) kept.splice(title + 1, 0, '', line);
    else kept.unshift(line, '');
  }
  return kept.join('\n');
}

/** The six sections as markdown, from a map of name to body text. */
export function renderHouseSections(bodies) {
  return SECTION_NAMES.map((n) => `## ${n}\n\n${String(bodies[n] ?? `${TO_FILL}: ${HOUSE_SECTIONS.find((s) => s.name === n).holds}`).trim()}\n`).join('\n');
}

const INTRO = `Every Sureship stage reads this file. The six house-rule sections below say how this project
is built. A person confirms them with \`sureship rules confirm\`; editing any of them makes
them unconfirmed again, and new work (the idea stage) waits until they are confirmed.`;

/** A whole new rule file: title, confirmation line, house rules, then the review rules. */
export function renderRulesFile(bodies, reviewPart) {
  return `# Rules for this project\n\n${UNCONFIRMED_LINE}\n\n${INTRO}\n\n${renderHouseSections(bodies)}\n${reviewPart.trim()}\n`;
}

/**
 * Add the house-rule sections an existing rule file is missing, at the top, keeping every
 * line that is there. Returns { text, added: [names] }.
 */
export function addHouseSections(text, bodies) {
  const parsed = parseRules(text);
  const missing = SECTION_NAMES.filter((n) => parsed.sections[n] == null);
  if (!missing.length) return { text, added: [] };
  const block = renderHouseSections(Object.fromEntries(missing.map((n) => [n, bodies[n]])));
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const firstSection = lines.findIndex((l) => /^## /.test(l));
  const at = firstSection === -1 ? lines.length : firstSection;
  const head = lines.slice(0, at);
  if (!head.some((l) => STATUS_RE.test(l.trim()))) {
    const title = head.findIndex((l) => /^# /.test(l));
    head.splice(title === -1 ? 0 : title + 1, 0, ...(title === -1 ? [UNCONFIRMED_LINE, ''] : ['', UNCONFIRMED_LINE]));
  }
  while (head.length && head[head.length - 1].trim() === '') head.pop();
  const rest = lines.slice(at);
  const tail = rest.length ? `\n${rest.join('\n').replace(/\s*$/, '\n')}` : '';
  return { text: `${head.join('\n')}\n\n${block}${tail}`, added: missing };
}
