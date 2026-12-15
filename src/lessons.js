// Lessons are the project's memory of its own mistakes. They live in .sureship/lessons/,
// one Markdown file per area, committed with the code. Each lesson has a date, the paths it
// applies to, what happened and one rule line, and it loads only when a change touches one
// of its paths, so the file can grow without every stage having to read all of it.
//
//   ## 2026-12-15: Dates shown in UTC on the order page
//   - paths: src/ui/**, src/format/**
//   - topic: timezone
//   - from: #12
//   - what: The order page printed dates in UTC, so customers saw the wrong day.
//   - rule: Format dates in the viewer's time zone, never in UTC.
//
// index.md lists the areas, one line each, and is rebuilt from the area files.
// drafts.md holds rules that came up on two or more pull requests and wait for a person.

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { matchesAny, globToRegExp } from './glob.js';
import { projectTree } from './tree.js';

export const LESSONS_DIR = '.sureship/lessons';
export const INDEX_FILE = 'index.md';
export const DRAFTS_FILE = 'drafts.md';
const RESERVED = new Set([INDEX_FILE, DRAFTS_FILE]);
export const AREA_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const TOPIC_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const FIELDS = ['paths', 'topic', 'from', 'what', 'rule'];
const REQUIRED = ['paths', 'what', 'rule'];
const HEADING = /^## (\d{4}-\d{2}-\d{2}): (\S.*)$/;
const FIELD = /^- ([a-z][a-z ]*):\s*(.*)$/;

// Folders that only hold the code, so the area is the folder inside them.
const CONTAINERS = new Set(['src', 'lib', 'app', 'apps', 'packages', 'pkg', 'internal', 'cmd', 'services', 'modules']);

/** A short lowercase name: letters, digits and dashes. */
export function slugify(text, max = 40) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}

/** One line of plain text, safe to put in a lesson field: no line breaks, no Markdown heading. */
export function oneLine(text, max = 400) {
  const s = String(text || '').replace(/\s+/g, ' ').trim().replace(/^#+\s*/, '');
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

/** Split a paths field on commas, but not on the commas inside a `{a,b}` group. */
export function splitPaths(value) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const c of String(value)) {
    if (c === '{') depth += 1;
    if (c === '}') depth = Math.max(0, depth - 1);
    if (c === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((p) => p.trim().replace(/^`|`$/g, '').trim()).filter(Boolean);
}

/** A reason the glob can't be used as a lesson path, or null when it's fine. */
export function badPath(glob) {
  const g = String(glob);
  if (!g || /[\u0000-\u001f\u007f`]/.test(g)) return 'has a control character or backtick';
  if (g.startsWith('/') || g.split('/').includes('..')) return 'must be relative to the project root';
  try {
    globToRegExp(g);
  } catch {
    return 'is not a valid pattern';
  }
  return null;
}

/** A finding's file, if it is a plain path inside the project that is safe to make a lesson path from. */
export function plainFile(file) {
  const f = String(file ?? '').replace(/^\.\//, '');
  if (!f || /[\u0000-\u001f\u007f`,{}*?[\]]/.test(f) || f.startsWith('/') || f.split('/').some((p) => p === '..' || p.trim() !== p || p === '')) return null;
  return f;
}

function prNumbers(value) {
  return [...String(value || '').matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
}

/** Parse one area file. Returns { lessons, errors }; a broken lesson is reported, never dropped silently. */
export function parseArea(text, { area, file = `${LESSONS_DIR}/${area}.md` } = {}) {
  const lessons = [];
  const errors = [];
  const lines = text.split(/\r?\n/);
  let cur = null;
  let lastField = null;
  const finish = () => {
    if (!cur) return;
    const missing = REQUIRED.filter((f) => !cur.fields[f]);
    if (missing.length) {
      errors.push(`${file}:${cur.line}: lesson "${cur.title}" has no ${missing.join(', ')}`);
    } else {
      const paths = splitPaths(cur.fields.paths);
      const topic = cur.fields.topic ? cur.fields.topic.trim() : null;
      const bad = paths.map((p) => [p, badPath(p)]).find(([, why]) => why);
      if (!paths.length) errors.push(`${file}:${cur.line}: lesson "${cur.title}" has no paths`);
      else if (bad) errors.push(`${file}:${cur.line}: lesson "${cur.title}" has path "${oneLine(bad[0], 80)}", which ${bad[1]}`);
      else if (topic && !TOPIC_PATTERN.test(topic)) errors.push(`${file}:${cur.line}: lesson "${cur.title}" has topic "${topic}": use lowercase letters, digits and dashes`);
      else {
        lessons.push({
          area,
          file,
          line: cur.line,
          date: cur.date,
          title: cur.title,
          paths,
          topic,
          from: prNumbers(cur.fields.from),
          what: cur.fields.what.trim(),
          rule: cur.fields.rule.trim(),
        });
      }
    }
    cur = null;
    lastField = null;
  };
  lines.forEach((raw, i) => {
    const line = raw.trimEnd();
    if (line.startsWith('## ')) {
      finish();
      const m = line.match(HEADING);
      if (!m) {
        errors.push(`${file}:${i + 1}: lesson heading should be "## YYYY-MM-DD: what went wrong", got "${oneLine(line, 80)}"`);
        return;
      }
      cur = { line: i + 1, date: m[1], title: m[2].trim(), fields: {} };
      return;
    }
    if (!cur) return; // the title and any intro above the first lesson
    const f = line.match(FIELD);
    if (f && FIELDS.includes(f[1])) {
      if (cur.fields[f[1]] !== undefined) errors.push(`${file}:${i + 1}: lesson "${cur.title}" has "${f[1]}" twice`);
      cur.fields[f[1]] = f[2];
      lastField = f[1];
      return;
    }
    if (f) {
      errors.push(`${file}:${i + 1}: lesson "${cur.title}" has an unknown field "${f[1]}" (use ${FIELDS.join(', ')})`);
      lastField = null;
      return;
    }
    // an indented line carries on the field above it
    if (/^\s+\S/.test(raw) && lastField) cur.fields[lastField] += ' ' + line.trim();
  });
  finish();
  return { lessons, errors };
}

/** Every area file in .sureship/lessons/. Returns { areas: [{ area, file, lessons }], lessons, errors }. */
export function loadLessons(root, { tree = projectTree(root) } = {}) {
  const areas = [];
  const errors = [];
  for (const name of tree.files(LESSONS_DIR)) {
    if (!name.endsWith('.md') || RESERVED.has(name)) continue;
    const area = name.slice(0, -3);
    const file = `${LESSONS_DIR}/${name}`;
    if (!AREA_PATTERN.test(area)) {
      errors.push(`${file}: area file names use lowercase letters, digits and dashes`);
      continue;
    }
    let text;
    try {
      text = tree.read(file).toString('utf8');
    } catch (e) {
      errors.push(`${file}: ${e.message}`);
      continue;
    }
    const parsed = parseArea(text, { area, file });
    areas.push({ area, file, lessons: parsed.lessons });
    errors.push(...parsed.errors);
  }
  return { areas, lessons: areas.flatMap((a) => a.lessons), errors };
}

/** The lessons whose paths match at least one of the changed files, with the files that matched. */
export function matchLessons(lessons, files) {
  const clean = files.map((f) => f.replace(/^\.\//, '')).filter(Boolean);
  const out = [];
  for (const l of lessons) {
    const hit = clean.filter((f) => matchesAny(f, l.paths));
    if (hit.length) out.push({ ...l, matched: hit });
  }
  return out;
}

/** The area a file belongs to when no lesson covers it yet, and the paths a new lesson there gets. */
export function defaultArea(file) {
  const parts = file.replace(/^\.\//, '').split('/');
  const dirs = parts.slice(0, -1);
  if (!dirs.length) return { area: 'root', paths: [file] };
  const name = CONTAINERS.has(dirs[0]) && dirs[1] ? dirs[1] : dirs[0];
  let area = slugify(name.replace(/^\./, 'dot-')) || 'general';
  if (RESERVED.has(`${area}.md`)) area = `${area}-area`; // index.md and drafts.md aren't areas
  return { area, paths: [`${dirs.join('/')}/**`] };
}

/** Pick the area for a finding on `file`: the area whose lessons cover it most, else the default. */
export function areaFor(file, lessons) {
  const counts = new Map();
  for (const l of lessons) if (matchesAny(file, l.paths)) counts.set(l.area, (counts.get(l.area) || 0) + 1);
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  const fallback = defaultArea(file);
  return best ? { area: best[0], paths: fallback.paths } : fallback;
}

export function renderLesson(l) {
  const bad = l.paths.map((p) => [p, badPath(p) || (p.includes(',') && !p.includes('{') ? 'has a comma' : null)]).find(([, why]) => why);
  if (!l.paths.length || bad) throw new Error(`lesson "${oneLine(l.title, 80)}" has ${bad ? `path "${oneLine(bad[0], 80)}", which ${bad[1]}` : 'no paths'}`);
  if (l.topic && !TOPIC_PATTERN.test(l.topic)) throw new Error(`lesson "${oneLine(l.title, 80)}" has topic "${oneLine(l.topic, 60)}"`);
  const lines = [`## ${l.date}: ${oneLine(l.title, 120)}`, `- paths: ${l.paths.join(', ')}`];
  if (l.topic) lines.push(`- topic: ${l.topic}`);
  if (l.from?.length) lines.push(`- from: ${l.from.map((n) => `#${n}`).join(', ')}`);
  lines.push(`- what: ${oneLine(l.what)}`, `- rule: ${oneLine(l.rule, 240)}`);
  return lines.join('\n') + '\n';
}

export function areaHeader(area) {
  return `# Lessons: ${area}\n\nEach lesson is a mistake made here and the rule it taught. A lesson loads only when a change\ntouches one of its paths. Keep each rule to one line.\n`;
}

function atomicWrite(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/** Add lessons to their area files, creating a file for a new area. */
export function appendLessons(root, lessons) {
  const dir = join(root, LESSONS_DIR);
  mkdirSync(dir, { recursive: true });
  const byArea = new Map();
  for (const l of lessons) {
    if (!AREA_PATTERN.test(l.area) || RESERVED.has(`${l.area}.md`)) throw new Error(`"${l.area}" is not a valid area name`);
    if (!byArea.has(l.area)) byArea.set(l.area, []);
    byArea.get(l.area).push(l);
  }
  for (const [area, list] of byArea) {
    const path = join(dir, `${area}.md`);
    let text = existsSync(path) ? readFileSync(path, 'utf8') : areaHeader(area);
    if (!text.endsWith('\n')) text += '\n';
    for (const l of list) text += '\n' + renderLesson(l);
    atomicWrite(path, text);
  }
}

/** The text of index.md for the areas as they are now. */
export function renderIndex(areas) {
  const head =
    '# Lessons\n\nOne line per area. A lesson loads only when a change touches one of its paths:\n' +
    '`sureship lessons match <paths>` lists the ones that apply. This file is rebuilt by\n' +
    '`sureship lessons index` and `sureship retro`; edit the area files, not this one.\n';
  if (!areas.length) return head + '\nNo lessons yet.\n';
  const rows = areas.map((a) => {
    const paths = [...new Set(a.lessons.flatMap((l) => l.paths))];
    const shown = paths.slice(0, 5).join(', ') + (paths.length > 5 ? `, and ${paths.length - 5} more` : '');
    const n = a.lessons.length;
    return `- [${a.area}](${a.area}.md): ${n} lesson${n === 1 ? '' : 's'}${shown ? `, for ${shown}` : ''}`;
  });
  return head + '\n' + rows.join('\n') + '\n';
}

export function indexIsCurrent(root, areas) {
  const path = join(root, LESSONS_DIR, INDEX_FILE);
  return existsSync(path) && readFileSync(path, 'utf8') === renderIndex(areas);
}

export function writeIndex(root) {
  const { areas, errors } = loadLessons(root);
  mkdirSync(join(root, LESSONS_DIR), { recursive: true });
  atomicWrite(join(root, LESSONS_DIR, INDEX_FILE), renderIndex(areas));
  return { areas, errors };
}

// ---- draft rules -------------------------------------------------------------------------

const DRAFT_HEADING = /^## ([a-z0-9][a-z0-9-]*)$/;
const DRAFT_FIELD = /^- (status|seen on|paths|rule|decided):\s*(.*)$/;
export const DRAFT_STATUSES = ['draft', 'accepted', 'rejected'];

/** Parse drafts.md. Returns { drafts, errors }. */
export function parseDrafts(text, file = `${LESSONS_DIR}/${DRAFTS_FILE}`) {
  const drafts = [];
  const errors = [];
  let cur = null;
  const finish = () => {
    if (!cur) return;
    const f = cur.fields;
    if (!f.rule || !f.status) errors.push(`${file}:${cur.line}: draft rule "${cur.topic}" needs a status and a rule`);
    else if (!DRAFT_STATUSES.includes(f.status.trim())) errors.push(`${file}:${cur.line}: draft rule "${cur.topic}" has status "${f.status}": use ${DRAFT_STATUSES.join(', ')}`);
    else {
      drafts.push({
        topic: cur.topic,
        line: cur.line,
        status: f.status.trim(),
        seenOn: prNumbers(f['seen on']),
        paths: splitPaths(f.paths || ''),
        rule: f.rule.trim(),
        decided: f.decided ? f.decided.trim() : null,
      });
    }
    cur = null;
  };
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trimEnd();
    if (line.startsWith('## ')) {
      finish();
      const m = line.match(DRAFT_HEADING);
      if (!m) errors.push(`${file}:${i + 1}: a draft rule heading is "## <topic>", got "${oneLine(line, 80)}"`);
      else if (drafts.some((d) => d.topic === m[1])) errors.push(`${file}:${i + 1}: draft rule "${m[1]}" is listed twice`);
      else cur = { topic: m[1], line: i + 1, fields: {} };
      return;
    }
    if (!cur) {
      if (line.trim() && !HEADER_LINES.has(line.trim())) errors.push(`${file}:${i + 1}: text above the first draft rule would be lost, because Sureship rebuilds this file: move it into a lesson`);
      return;
    }
    const f = line.match(DRAFT_FIELD);
    if (f) cur.fields[f[1]] = f[2];
    else if (line.trim()) errors.push(`${file}:${i + 1}: draft rule "${cur.topic}" has a line Sureship doesn't know, which would be lost when it rebuilds this file`);
  });
  finish();
  return { drafts, errors };
}

export function loadDrafts(root) {
  const path = join(root, LESSONS_DIR, DRAFTS_FILE);
  if (!existsSync(path)) return { drafts: [], errors: [] };
  return parseDrafts(readFileSync(path, 'utf8'));
}

const DRAFTS_HEAD =
  '# Draft rules\n\nA mistake that review found on two or more pull requests becomes a draft rule here.\n' +
  'A person decides each one: `sureship retro accept <topic>` adds it to the review rules,\n' +
  '`sureship retro reject <topic>` keeps it out. Agents never decide these on their own.\n';
const HEADER_LINES = new Set(DRAFTS_HEAD.split('\n').map((l) => l.trim()).filter(Boolean));

export function renderDrafts(drafts) {
  const head = DRAFTS_HEAD;
  if (!drafts.length) return head;
  const body = drafts.map((d) => {
    const lines = [`## ${d.topic}`, `- status: ${d.status}`, `- seen on: ${d.seenOn.map((n) => `#${n}`).join(', ')}`];
    if (d.paths.length) lines.push(`- paths: ${d.paths.join(', ')}`);
    lines.push(`- rule: ${oneLine(d.rule, 240)}`);
    if (d.decided) lines.push(`- decided: ${oneLine(d.decided, 120)}`);
    return lines.join('\n');
  });
  return head + '\n' + body.join('\n\n') + '\n';
}

export function saveDrafts(root, drafts) {
  mkdirSync(join(root, LESSONS_DIR), { recursive: true });
  atomicWrite(join(root, LESSONS_DIR, DRAFTS_FILE), renderDrafts(drafts));
}
