// An investigation: finding the root cause of a bug from evidence, before anyone changes code.
// It lives in .sureship/investigations/<name>.md: a front matter block with its status, then six
// fixed sections. The agent has no access to production, so it asks the developer for exact
// evidence (a log line, a query result, the steps that reproduce it), records what each piece
// shows, and rules hypotheses in or out by citing it.
//
//   ## Symptom              what is seen, where and since when
//   ## Evidence asked for   - R1: what exactly, with `How:` the exact command or place
//   ## Evidence             - E1: what it shows, with `From: R1`, `Source:` and `Kind:`
//   ## Hypotheses           - H1: a possible cause, with `Status:` and `Evidence: E1, E2`
//   ## Root cause           `Cause:`, `Evidence: E1`, `Code: src/file.js:42`
//   ## Hand-off             `To: fix` or `To: spec`, and `Why:`
//
// `sureship investigate done` passes only when the cause rests on evidence: one hypothesis is
// confirmed, none is left open, each request was answered or skipped with a reason, and the
// root cause cites evidence and a place in the code that exists. Then `investigate hand` starts a
// fix, or a work item whose concept starts from the cause.
//
// The reports are for the team, never published: they can hold excerpts of logs, so the check
// refuses text that looks like a secret.
//
// This module only reads text. The commands that touch files are in src/commands/investigate.js.

import { readSections, structureProblems, listItems, field, unsettled, brief, visibleLines } from './concept.js';
import { SLUG_PATTERN } from './work.js';
import { validate } from './schema.js';

export const INVESTIGATIONS_DIR = '.sureship/investigations';
export const INVESTIGATION_STATUS = Object.freeze(['open', 'found', 'handed']);
export const EVIDENCE_KINDS = Object.freeze(['observed', 'reported']);
export const HYPOTHESIS_STATUS = Object.freeze(['open', 'ruled out', 'confirmed']);
export const HAND_TO = Object.freeze(['fix', 'spec']);

export const INVESTIGATION_SECTIONS = Object.freeze([
  Object.freeze({ name: 'Symptom', holds: 'what is seen, where and since when' }),
  Object.freeze({ name: 'Evidence asked for', holds: 'each piece of evidence asked of the developer, with the exact command or place to get it' }),
  Object.freeze({ name: 'Evidence', holds: 'what each piece shows, where it came from, and whether you saw it or were told it' }),
  Object.freeze({ name: 'Hypotheses', holds: 'each possible cause, ruled out or confirmed by evidence' }),
  Object.freeze({ name: 'Root cause', holds: 'the cause, the evidence that proves it, and where in the code it is' }),
  Object.freeze({ name: 'Hand-off', holds: 'fix (small, clear) or spec (needs decisions), and why' }),
]);
export const INVESTIGATION_SECTION_NAMES = Object.freeze(INVESTIGATION_SECTIONS.map((s) => s.name));

export const investigationFrontSchema = {
  type: 'object',
  required: ['status'],
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: INVESTIGATION_STATUS },
    handedTo: { type: 'string', pattern: `^(fix|spec):${SLUG_PATTERN.replace(/^\^|\$$/g, '')}$` },
  },
};

/** What `investigate start` reports. */
export const investigationStartSchema = {
  type: 'object',
  required: ['slug', 'file'],
  additionalProperties: false,
  properties: { slug: { type: 'string', pattern: SLUG_PATTERN }, file: { type: 'string' } },
};

// Secrets as they show up in pasted logs and quoted code. Words, code and settings that only
// name a secret (max_tokens=4096, const token = req.headers.x) are not secrets.
const SECRET_LINE_PATTERNS = [
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}/,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/,
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![0-9A-Z])/,
  /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/,
  /(?<![A-Za-z0-9])sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/,
  /(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/, // Stripe secret and restricted keys
  // a password in a URL; a port alone (host:8080@) is not one
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/]{0,100}:(?=[^\s@/]*[^\d\s@/]|\d{6})[^\s@/]{1,200}@/i,
  /\bbearer\s+[A-Za-z0-9._~+/-]{16,}/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // a JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
// a setting: a name, then = or :, then a value (quoted or not)
const SETTING = /(?<![A-Za-z0-9_$.-])["']?([A-Za-z][A-Za-z0-9_-]{0,80})["']?[ \t]*(?:=|:)[ \t]*(?=["']?([^\s"',;&()[\]{}]+)(.?))/g; // the value is a lookahead, so `E1: password=x` reads both
// a name that ends in a secret's name: DB_PASSWORD, dbPassword, DBPASSWORD, MYSQL_PWD, SECRET_KEY_BASE
const SECRET_NAME = /(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|access[_-]?key|secret[_-]?key(?:[_-]?base)?|private[_-]?key|client[_-]?secret|credentials?)$/i;
const PASSWORD_NAME = /(?:password|passwd|passphrase|pwd)$/i;
// words a secret setting often holds that aren't the secret
const NOT_SECRET = /^(?:\[redacted\]|redacted|\*+.*|x{3,}|<.*|\$.*|%.*|true|false|null|none|nil|undefined|yes|no|on|off|set|unset|required|missing|expired|invalid\d*|incorrect|wrong|mismatch|ok|valid|correct|accepted|rejected|sent|provided|given|supplied|default|unknown|empty|hidden|changed|reset|plain|plaintext|bcrypt|scrypt|argon2(?:id|i|d)?|pbkdf2|sha\d+|md5|base64|hex|bearer|basic|jwt|string|text|secret|password|token)$/i;

/** A setting's value that could be the secret itself, not a word, a number, a time or code. */
function secretValue(name, raw, next) {
  if (!SECRET_NAME.test(name)) return false;
  if (next === '(' || next === '[' || next === '.') return false; // a call or an index: code
  const v = raw.replace(/[.:!?]+$/, '');
  if (NOT_SECRET.test(v) || /^\d+$/.test(v) || /^\d{4}-\d{2}-\d{2}/.test(v) || /^[~.]{0,2}\//.test(v)) return false; // a word, a number, a time, a path
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(v)) return false; // process.env.X, req.headers.authorization
  // a password can be a plain word; other secrets are long or mix letters and digits
  if (PASSWORD_NAME.test(name)) return v.length >= 4 && !/^[A-Za-z_$][\w$]*$/.test(v) || v.length >= 6;
  return v.length >= 16 || (v.length >= 6 && /[A-Za-z]/.test(v) && /\d/.test(v));
}

/** Where the report holds something that looks like a secret: "line 12 (Evidence)". */
function secretsIn(text) {
  const out = [];
  let section = 'the top';
  String(text).split(/\r?\n/).forEach((line, i) => {
    const h = /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    if (h) section = h[1];
    // a long pasted line is read in overlapping pieces, so no pattern runs on all of it at once
    const pieces = [];
    for (let at = 0; at < line.length; at += 1500) pieces.push(line.slice(at, at + 2000));
    const found = pieces.some((p) => SECRET_LINE_PATTERNS.some((re) => re.test(p)) || [...p.matchAll(SETTING)].some((m) => secretValue(m[1], m[2], m[3])));
    if (found) out.push(`line ${i + 1} (${section})`);
  });
  return out;
}

/** What `investigate check` reports. */
export const investigationCheckSchema = {
  type: 'object',
  required: ['slug', 'file', 'status', 'ready', 'problems', 'notes'],
  additionalProperties: false,
  properties: {
    slug: { type: 'string', pattern: SLUG_PATTERN },
    file: { type: 'string' },
    status: { type: ['string', 'null'] },
    ready: { type: 'boolean' },
    problems: { type: 'array', items: { type: 'string' } },
    notes: { type: 'array', items: { type: 'string' } },
    rootCause: {
      type: 'object',
      required: ['cause', 'evidence', 'code'],
      additionalProperties: false,
      properties: {
        cause: { type: 'string' },
        evidence: { type: 'array', items: { type: 'string', pattern: '^E\\d{1,3}$' } },
        code: { type: 'array', items: { type: 'string' } },
      },
    },
    handTo: { type: ['string', 'null'], enum: [...HAND_TO, null] },
    handedTo: { type: ['string', 'null'] },
  },
};

/** What `investigate hand` reports. */
export const investigationHandSchema = {
  type: 'object',
  required: ['slug', 'file', 'to', 'work', 'ok', 'problems', 'notes'],
  additionalProperties: false,
  properties: {
    slug: { type: 'string', pattern: SLUG_PATTERN },
    file: { type: 'string' },
    to: { type: 'string', enum: HAND_TO },
    work: { type: 'string', pattern: SLUG_PATTERN },
    ok: { type: 'boolean' },
    problems: { type: 'array', items: { type: 'string' } },
    notes: { type: 'array', items: { type: 'string' } },
    branch: { type: 'string' },
    worktree: { type: 'string' },
    concept: { type: 'string' },
  },
};

const ID_RE = { R: /^(R\d{1,3})[ \t]*[:.)][ \t]*(.*)$/, E: /^(E\d{1,3})[ \t]*[:.)][ \t]*(.*)$/, H: /^(H\d{1,3})[ \t]*[:.)][ \t]*(.*)$/ };

/** The ids a field names: "E1, E3 and E4" -> ['E1', 'E3', 'E4']. */
const refs = (text, letter) => [...String(text || '').matchAll(new RegExp(`\\b${letter}\\d{1,3}\\b`, 'g'))].map((m) => m[0]);

/** `Label: value` among a section's visible lines that aren't list items. */
function lineField(body, label) {
  const re = new RegExp(`^[ \\t]*(?:[-*+][ \\t]+)?(?:\\*\\*|__)?${label}(?:\\*\\*|__)?[ \\t]*:(?:\\*\\*|__)?[ \\t]*(.*)$`, 'i');
  for (const line of visibleLines(body ?? '')) {
    const m = re.exec(line);
    if (m) return m[1].trim();
  }
  return null;
}

/** The numbered items of one section: { id, text, item } each, with problems for the rest. */
function numbered(body, letter, section, problems) {
  const out = [];
  const seen = new Set();
  for (const item of listItems(body ?? '')) {
    const m = ID_RE[letter].exec(item.own[0] ?? '');
    if (!m) {
      problems.push(`${section}: "${brief(item.text)}" has no id: start it with ${letter}1:, ${letter}2: and so on`);
      continue;
    }
    if (seen.has(m[1])) problems.push(`${section}: ${m[1]} is used twice; give each its own number`);
    seen.add(m[1]);
    out.push({ id: m[1], text: m[2].trim(), item });
  }
  return out;
}

/**
 * Read and check an investigation. `codeLines(path)` gives the number of lines of a file in the
 * project, or null when there is no such file. Returns { status, ready, problems, notes,
 * rootCause, handTo }: problems that keep it from being found, notes that don't.
 */
export function checkInvestigation(text, { codeLines = () => null } = {}) {
  const parsed = readSections(text, INVESTIGATION_SECTION_NAMES, { frontMatter: true });
  const frontProblems = parsed.front
    ? parsed.frontProblems
    : ['the file must start with a front matter block: a `---` line, `status: open`, then `---`'];
  const problems = [...frontProblems, ...structureProblems(parsed, INVESTIGATION_SECTION_NAMES, 'investigation')];
  const notes = [];
  const front = parsed.front || {};
  const status = INVESTIGATION_STATUS.includes(front.status) ? front.status : null;
  if (parsed.front && !status) problems.push(`front matter: status is "${front.status ?? ''}"; it is one of ${INVESTIGATION_STATUS.join(', ')}`);
  if (parsed.front) {
    for (const k of Object.keys(front)) if (!['status', 'handedTo'].includes(k)) problems.push(`front matter: "${k}" is not a field of an investigation`);
    if (front.handedTo != null && validate({ handedTo: front.handedTo }, { type: 'object', properties: { handedTo: investigationFrontSchema.properties.handedTo } }).length) {
      problems.push(`front matter: handedTo is "${brief(String(front.handedTo))}"; it is fix:<name> or spec:<name>, as \`investigate hand\` writes it`);
    }
    if (status === 'handed' && front.handedTo == null) problems.push('front matter: status is handed, so handedTo says where (fix:<name> or spec:<name>)');
    if (status && status !== 'handed' && front.handedTo != null) problems.push(`front matter: handedTo is set but status is ${status}`);
  }
  for (const name of INVESTIGATION_SECTION_NAMES) if (parsed.sections[name] == null) problems.push(`## ${name} is missing`);
  const secrets = secretsIn(text);
  if (secrets.length) problems.push(`text that looks like a secret (a token, a key, or a password in a URL or a setting) at ${secrets.slice(0, 5).join(', ')}${secrets.length > 5 ? ` and ${secrets.length - 5} more` : ''}: take it out, and keep only the part of the log that matters`);

  const s = parsed.sections;
  const requests = numbered(s['Evidence asked for'], 'R', 'Evidence asked for', problems);
  const evidence = numbered(s.Evidence, 'E', 'Evidence', problems);
  const hypotheses = numbered(s.Hypotheses, 'H', 'Hypotheses', problems);
  const rIds = new Set(requests.map((r) => r.id));
  const eIds = new Set(evidence.map((e) => e.id));

  for (const r of requests) {
    if (unsettled(r.text)) problems.push(`${r.id}: say exactly what evidence is needed`);
    if (unsettled(field(r.item, 'How'))) problems.push(`${r.id}: give How: the exact command to run or the place to look, so the developer brings back exactly that`);
  }
  for (const e of evidence) {
    if (unsettled(e.text)) problems.push(`${e.id}: say what it shows`);
    if (unsettled(field(e.item, 'Source'))) problems.push(`${e.id}: give Source: where it came from (a log, a command and its output, a file and line, a screenshot)`);
    const kind = String(field(e.item, 'Kind') || '').toLowerCase();
    if (!EVIDENCE_KINDS.includes(kind)) problems.push(`${e.id}: give Kind: observed (you saw it: you ran it or read it) or reported (the developer gave it)`);
    for (const r of refs(field(e.item, 'From'), 'R')) if (!rIds.has(r)) problems.push(`${e.id}: From: names ${r}, which isn't asked for`);
  }
  let confirmed = [];
  for (const h of hypotheses) {
    if (unsettled(h.text)) problems.push(`${h.id}: say what the possible cause is`);
    const st = String(field(h.item, 'Status') || '').toLowerCase().replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim();
    const cites = refs(field(h.item, 'Evidence'), 'E');
    if (!HYPOTHESIS_STATUS.includes(st)) problems.push(`${h.id}: give Status: open, ruled out or confirmed`);
    else if (st !== 'open' && !cites.length) problems.push(`${h.id} is ${st}: give Evidence: the evidence that shows it (E1, E2)`);
    for (const e of cites) if (!eIds.has(e)) problems.push(`${h.id}: Evidence: names ${e}, which isn't in Evidence`);
    h.status = st;
    h.cites = cites;
    if (st === 'confirmed') confirmed.push(h);
  }
  if (confirmed.length > 1) problems.push(`${confirmed.map((h) => h.id).join(' and ')} are all confirmed: one cause is confirmed; rule out the others or merge them into one`);

  // ready: what `investigate done` asks before the cause counts as found
  const gaps = [];
  if (unsettled(visibleLines(s.Symptom ?? '').join(' '))) gaps.push('Symptom: say what is seen, where and since when');
  if (!evidence.length) gaps.push('Evidence: nothing is recorded yet; ask the developer for exact evidence first');
  for (const r of requests) {
    const answered = evidence.some((e) => refs(field(e.item, 'From'), 'R').includes(r.id));
    const skipped = /^skipped\b\s*[:,-]?\s*\S/i.test(field(r.item, 'Status') || '');
    if (!answered && !skipped) gaps.push(`${r.id} has no answer: record what came back as evidence with From: ${r.id}, or give it Status: skipped: <why>`);
  }
  if (!hypotheses.length) gaps.push('Hypotheses: write down each possible cause you considered, and what ruled it in or out');
  for (const h of hypotheses) if (h.status === 'open') gaps.push(`${h.id} is still open: rule it out or confirm it with evidence`);
  if (!confirmed.length && hypotheses.length) gaps.push('no hypothesis is confirmed: the root cause is the one the evidence confirms');
  const cause = lineField(s['Root cause'], 'Cause');
  const causeEvidence = refs(lineField(s['Root cause'], 'Evidence'), 'E');
  const codeText = lineField(s['Root cause'], 'Code');
  const code = [];
  if (unsettled(cause)) gaps.push('Root cause: give Cause: what goes wrong, in one or two sentences');
  if (!causeEvidence.length) gaps.push('Root cause: give Evidence: the evidence that proves it (E1, E2)');
  for (const e of causeEvidence) if (!eIds.has(e)) problems.push(`Root cause: Evidence: names ${e}, which isn't in Evidence`);
  if (confirmed.length === 1 && causeEvidence.length && !confirmed[0].cites.some((e) => causeEvidence.includes(e))) {
    gaps.push(`Root cause: its evidence shares nothing with ${confirmed[0].id}, the confirmed hypothesis: cite what confirmed it`);
  }
  if (codeText == null || unsettled(codeText, { noneCounts: true })) {
    gaps.push('Root cause: give Code: the file and line where it goes wrong (src/orders.js:42), or Code: none: <why> when the cause is outside the code');
  } else if (/^none\b/i.test(codeText)) {
    if (/^none\b\s*[:,-]?\s*\S/i.test(codeText)) notes.push(`the root cause is outside the code: ${codeText.replace(/^none\b\s*[:,-]?\s*/i, '')}`);
    else gaps.push('Root cause: Code: none needs a reason: Code: none: <where the cause is instead>');
  } else {
    // a place can carry a note, which may hold commas: src/orders.js:42 (the retry, then the charge)
    let places = codeText;
    for (let before = ''; before !== places; ) [before, places] = [places, places.replace(/\s*\([^()]*\)/g, '')];
    places = places.replace(/[.]\s*$/, '');
    for (const raw of places.split(/[,;]\s*(?:and\s+)?|\s+and\s+/).map((p) => p.trim()).filter(Boolean)) {
      const place = raw.replace(/^`|`$/g, '');
      const m = /^([^\s:`]+):(\d+)(?:-(\d+))?$/.exec(place);
      if (!m) {
        gaps.push(`Root cause: Code: "${brief(raw)}" is not a file and line, like src/orders.js:42`);
        continue;
      }
      const [from, to] = [Number(m[2]), Number(m[3] || m[2])];
      const lines = codeLines(m[1]);
      if (lines == null) gaps.push(`Root cause: Code: ${m[1]} isn't a file git tracks in the project (outside .git and .sureship)`);
      else if (from < 1) gaps.push(`Root cause: Code: ${place}: lines are counted from 1`);
      else if (to < from) gaps.push(`Root cause: Code: ${place} isn't a range of lines: the first line comes first`);
      else if (to > lines) gaps.push(`Root cause: Code: ${m[1]} has ${lines} lines, so ${place} isn't in it`);
      else code.push(place);
    }
  }
  const handText = String(lineField(s['Hand-off'], 'To') || '').toLowerCase().replace(/[`*_]/g, '').trim();
  // it starts with the choice: "fix or spec" hasn't chosen
  const undecided = /^(?:fix|spec)\b(?:[\s\S]*?)(?:\bor\b|\bvs\.?|\bversus\b|\/|\|)[\s\S]*?\b(?:fix|spec)\b/.test(handText);
  const handTo = undecided ? null : HAND_TO.find((h) => new RegExp(`^${h}\\b`).test(handText)) || null;
  if (!handTo) gaps.push('Hand-off: give To: fix (a small, clear change) or To: spec (it needs decisions)');
  if (unsettled(lineField(s['Hand-off'], 'Why'))) gaps.push('Hand-off: give Why: what makes it a fix or a spec');

  const ready = !problems.length && !gaps.length;
  if (status !== 'open') problems.push(...gaps);
  else notes.push(...gaps.map((g) => `not found yet: ${g}`));
  return {
    status,
    ready,
    problems,
    notes,
    ...(cause && causeEvidence.length ? { rootCause: { cause, evidence: causeEvidence, code } } : {}),
    handTo,
    handedTo: front.handedTo || null,
  };
}

/** A new investigation, status open, with each section's prompt. */
export function blankInvestigation(title) {
  const t = String(title || '').replace(/[\r\n]+/g, ' ').trim() || 'Investigation';
  return [
    '---',
    'status: open',
    '---',
    '',
    `# ${t}`,
    '',
    '## Symptom',
    '',
    '(to fill in) What is seen, where, for whom and since when.',
    '',
    '## Evidence asked for',
    '',
    '<!-- One exact request at a time. Example:',
    '- R1: the error line from the order service at the time of the failed payment',
    '  How: `grep "order 1234" /var/log/orders.log`',
    '-->',
    '',
    '## Evidence',
    '',
    '<!-- Example:',
    '- E1: the charge is sent twice, 40 ms apart',
    '  From: R1',
    '  Source: orders.log, 12 Dec 14:03, lines given by the developer',
    '  Kind: reported',
    '-->',
    '',
    '## Hypotheses',
    '',
    '<!-- Example:',
    '- H1: the retry fires before the first call times out',
    '  Status: confirmed',
    '  Evidence: E1, E2',
    '-->',
    '',
    '## Root cause',
    '',
    'Cause: (to fill in)',
    'Evidence: (to fill in)',
    'Code: (to fill in)',
    '',
    '## Hand-off',
    '',
    'To: (to fill in: fix or spec)',
    'Why: (to fill in)',
    '',
  ].join('\n');
}

/** The text with its front matter's status (and handedTo) set. */
export function setInvestigationStatus(text, status, handedTo = null) {
  const lines = String(text).split(/\r?\n/);
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---');
  if (lines[0]?.replace(/^﻿/, '').trimEnd() !== '---' || end === -1) throw new Error('the investigation has no front matter block to set its status in');
  const keep = lines.slice(1, end).filter((l) => !/^(status|handedTo)[ \t]*:/.test(l));
  const head = [`status: ${status}`, ...(handedTo ? [`handedTo: ${handedTo}`] : []), ...keep];
  return [lines[0], ...head, ...lines.slice(end)].join('\n');
}
