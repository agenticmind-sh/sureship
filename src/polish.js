// Polish: screen work, proven with before and after screenshots and checked against the brand.
//
// A polish item is a fix or a build whose work.json names the screens it changes
// (`polish.screens`). For each screen it carries two shots, committed beside the work item in
// `.sureship/work/<name>/shots/`: one of the screen before the change, taken from code that is
// the base's, and one after, taken from the code the pull request ends with. shots.json records
// each shot's git blob, so a shot swapped in later is noticed.
//
// The brand check reads the Brand section of the house rules on the base (the confirmed ones,
// never the pull request's own copy) and every line the change adds to a file that styles a
// screen. A colour that is not a brand colour, or a font that is not a brand font, is a finding.
// The brand colour with another alpha, pure black and pure white count as brand colours. A line
// that says `sureship-brand-ok: <reason>` is accepted with its reason, which the review and the
// check both show.
//
// This module only reads text and bytes. The commands are in src/commands/polish.js, and the
// GitHub side (the required check) is polishOfPull below.

import { validate } from './schema.js';
import { parseRules, visible, checkRules, DEFAULT_RULES_FILE } from './rules.js';
import { WORK_DIR, WORK_FILE, SLUG_PATTERN, polishSchema } from './work.js';

export const SHOTS_DIR = 'shots';
export const SHOTS_FILE = 'shots.json';
export const SCREEN_PATTERN = SLUG_PATTERN;
export const WHEN = Object.freeze(['before', 'after']);
/** A screenshot is at most this big. */
export const MAX_SHOT_BYTES = 5 * 1024 * 1024;
/** A polish names at most this many screens. */
export const MAX_SCREENS = 12;
export const ALLOW_RE = /sureship-brand-ok:[ \t]*(\S[^\n]*)/i;

const SHA_PATTERN = '^[0-9a-f]{40}$';

/** work.json's `polish`: the screens the change touches (src/work.js). */
export { polishSchema };

export const shotSchema = {
  type: 'object',
  required: ['screen', 'when', 'file', 'blob', 'bytes', 'type', 'sha', 'at'],
  additionalProperties: false,
  properties: {
    screen: { type: 'string', pattern: SCREEN_PATTERN },
    when: { type: 'string', enum: WHEN },
    file: { type: 'string', minLength: 1 },
    // the git blob of the image, as `git hash-object` gives it
    blob: { type: 'string', pattern: SHA_PATTERN },
    bytes: { type: 'integer', min: 1 },
    type: { type: 'string', enum: ['png', 'jpeg', 'webp'] },
    // the commit whose code the shot shows
    sha: { type: 'string', pattern: SHA_PATTERN },
    at: { type: 'string', minLength: 1 },
    by: { type: ['string', 'null'] },
  },
};

export const shotsSchema = {
  type: 'object',
  required: ['schema', 'shots'],
  additionalProperties: false,
  properties: {
    schema: { type: 'string', enum: ['sureship/shots@1'] },
    shots: { type: 'array', items: shotSchema },
  },
};

export function shotsFile(slug) {
  return `${WORK_DIR}/${slug}/${SHOTS_FILE}`;
}

export function shotPath(slug, screen, when, type) {
  return `${WORK_DIR}/${slug}/${SHOTS_DIR}/${screen}-${when}.${type === 'jpeg' ? 'jpg' : type}`;
}

/** The image type of a file by its first bytes: png, jpeg, webp, or null. */
export function imageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** Parse "id" or "id=where" from --screen. */
export function parseScreen(raw) {
  const text = String(raw ?? '').trim();
  const at = text.indexOf('=');
  const id = (at === -1 ? text : text.slice(0, at)).trim();
  const where = at === -1 ? null : text.slice(at + 1).trim() || null;
  if (!new RegExp(SCREEN_PATTERN).test(id)) throw new Error(`a screen's name is lower-case letters, digits and dashes, such as "checkout" or "checkout=/cart" (got "${text}")`);
  if (where && where.length > 300) throw new Error(`where to find screen "${id}" is longer than 300 characters`);
  return { id, where };
}

// ---- the brand ----------------------------------------------------------------------------

/** Font names that are a kind of font, not a font: they never break the brand. */
const GENERIC = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded', 'math', 'emoji', 'fangsong', 'inherit', 'initial', 'unset', 'revert', 'revert-layer', '-apple-system', 'blinkmacsystemfont']);

const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));

function channel(raw) {
  const t = String(raw).trim();
  return t.endsWith('%') ? clamp((parseFloat(t) / 100) * 255) : clamp(parseFloat(t));
}

function hexRgb(hex) {
  let h = hex.toLowerCase();
  if (h.length === 3 || h.length === 4) h = [...h.slice(0, 3)].map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}

function hslRgb(h, s, l) {
  const hue = (((h % 360) + 360) % 360) / 360;
  const sat = Math.max(0, Math.min(1, s / 100));
  const lig = Math.max(0, Math.min(1, l / 100));
  if (!sat) return [clamp(lig * 255), clamp(lig * 255), clamp(lig * 255)];
  const q = lig < 0.5 ? lig * (1 + sat) : lig + sat - lig * sat;
  const p = 2 * lig - q;
  const f = (t) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return [clamp(f(hue + 1 / 3) * 255), clamp(f(hue) * 255), clamp(f(hue - 1 / 3) * 255)];
}

const HEX_RE = /#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g;
const RGB_RE = /\brgba?\(\s*(-?[\d.]+%?)\s*[,\s]\s*(-?[\d.]+%?)\s*[,\s]\s*(-?[\d.]+%?)\s*(?:[,/]\s*[\d.]+%?\s*)?\)/gi;
const HSL_RE = /\bhsla?\(\s*(-?[\d.]+)(?:deg)?\s*[,\s]\s*([\d.]+)%\s*[,\s]\s*([\d.]+)%\s*(?:[,/]\s*[\d.]+%?\s*)?\)/gi;
// a `#` that is a link's fragment or an entity, not a colour
const NOT_COLOUR_BEFORE = /(?:[\w&#/\\-]|(?:href|to|xlink:href|src|action)\s*=\s*["'{]?\s*|url\(\s*["']?)$/i;

/**
 * The colours written in a line, as [{ value, rgb: [r, g, b], at }]. With `css`, a line that
 * opens or continues a selector is skipped, so `#add {` is an id, not a colour.
 */
export function coloursIn(line, { css = false } = {}) {
  const text = String(line);
  if (css && /[{,]\s*$/.test(text.replace(/\/\*.*?\*\//g, '').trimEnd()) && !/:\s*[^{]*;/.test(text)) return [];
  const out = [];
  for (const m of text.matchAll(HEX_RE)) {
    if (NOT_COLOUR_BEFORE.test(text.slice(0, m.index))) continue;
    out.push({ value: m[0], rgb: hexRgb(m[1]), at: m.index });
  }
  for (const m of text.matchAll(RGB_RE)) out.push({ value: m[0], rgb: [channel(m[1]), channel(m[2]), channel(m[3])], at: m.index });
  for (const m of text.matchAll(HSL_RE)) out.push({ value: m[0], rgb: hslRgb(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3])), at: m.index });
  return out.sort((a, b) => a.at - b.at);
}

function cleanFont(raw) {
  return String(raw).trim().replace(/^["'`]+|["'`]+$/g, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

/** The first font of each font declaration in a line: `font-family: X, Y`, `fontFamily: ['X']`, `font-['X']`. */
export function fontsIn(line) {
  const text = String(line);
  const out = [];
  for (const m of text.matchAll(/font-family\s*:\s*([^;{}\n]+)/gi)) out.push({ value: cleanFont(m[1].split(',')[0]), at: m.index });
  for (const m of text.matchAll(/fontFamily\s*[:=]\s*(?:\[\s*)?(["'`])([^"'`]+)\1/g)) out.push({ value: cleanFont(m[2].split(',')[0]), at: m.index });
  for (const m of text.matchAll(/\bfont-\[\s*(["']?)([^\]"']+)\1\s*\]/g)) out.push({ value: cleanFont(m[2].split(',')[0]), at: m.index });
  return out.filter((f) => f.value && !/^(var|calc)\(|^\$|^\{/.test(f.value) && !f.value.includes('${')).sort((a, b) => a.at - b.at);
}

/**
 * What the Brand section of the house rules says, as { none, colours, fonts }. `colours` is a
 * list of [r, g, b] (null when the section names none), `fonts` lower-case names (null when it
 * has no Fonts line).
 */
export function brandOf(rulesText) {
  const body = parseRules(rulesText ?? '').sections.Brand;
  const text = body == null ? '' : visible(body);
  if (!text || /^none yet\b/i.test(text)) return { none: true, colours: null, fonts: null, text };
  const colours = coloursIn(text).map((c) => c.rgb);
  let fonts = null;
  for (const line of text.split('\n')) {
    const m = /^[\s>*-]*\**fonts?\**\s*:\s*(.+)$/i.exec(line);
    if (!m) continue;
    fonts ||= [];
    // "Inter, Space Grotesk (font files in public/fonts/)": names before a note in brackets
    for (const part of m[1].replace(/\([^)]*\)/g, '').split(/[,;]| and /)) {
      const name = cleanFont(part.replace(/`/g, '')).toLowerCase();
      if (name && !GENERIC.has(name)) fonts.push(name);
    }
  }
  return { none: false, colours: colours.length ? colours : null, fonts: fonts && fonts.length ? [...new Set(fonts)] : null, text };
}

const NEUTRAL = [[0, 0, 0], [255, 255, 255]];
const sameRgb = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

export function onBrandColour(brand, rgb) {
  return [...NEUTRAL, ...(brand.colours || [])].some((c) => sameRgb(c, rgb));
}

export function onBrandFont(brand, name) {
  const n = name.toLowerCase();
  if (GENERIC.has(n)) return true;
  return (brand.fonts || []).some((f) => n === f || n.startsWith(`${f} `));
}

const STYLE_EXT = /\.(css|scss|sass|less|styl|pcss|postcss|js|jsx|ts|tsx|mjs|cjs|vue|svelte|astro|html?|erb|hbs|handlebars|ejs|liquid|njk|twig|svg|dart|swift|kt|xml)$/i;
const CSS_EXT = /\.(css|scss|sass|less|styl|pcss|postcss)$/i;
const SKIP_DIR = new Set(['node_modules', 'vendor', 'dist', 'build', 'out', 'coverage', '.sureship', '.git', 'test', 'tests', '__tests__', 'spec', 'specs', 'e2e', 'fixtures']);

/** Whether a changed file is one the brand check reads. */
export function styled(file) {
  const parts = String(file).split('/');
  if (parts.slice(0, -1).some((p) => SKIP_DIR.has(p.toLowerCase()))) return false;
  const name = parts.at(-1);
  if (/\.min\.[a-z]+$/i.test(name) || /[._-](test|spec|stories)\.[A-Za-z0-9]+$/i.test(name) || /\.d\.ts$/.test(name)) return false;
  return STYLE_EXT.test(name);
}

/** The lines a unified diff of one file adds, as [{ file, line, text }]. */
export function addedLines(file, patch) {
  const out = [];
  let line = 0;
  for (const raw of String(patch ?? '').split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (h) {
      line = Number(h[1]);
      continue;
    }
    if (!line) continue;
    if (raw.startsWith('+')) {
      out.push({ file, line, text: raw.slice(1) });
      line++;
    } else if (raw.startsWith(' ')) line++;
    // a '-' line or "\ No newline" doesn't move the new side
  }
  return out;
}

/** The added lines of a whole `git diff` (many files), as addedLines gives them. */
export function addedInDiff(text) {
  const out = [];
  for (const part of String(text ?? '').split(/^diff --git /m).slice(1)) {
    const m = /^\+\+\+ (?:b\/)?(.+)$/m.exec(part);
    if (!m || m[1] === '/dev/null') continue;
    const body = part.slice(part.search(/^@@/m));
    if (body.startsWith('@@')) out.push(...addedLines(m[1].replace(/\t.*$/, ''), body));
  }
  return out;
}

/**
 * The brand check: every colour and font the added lines bring, against the brand.
 * Returns { findings: [{ file, line, kind, value, accepted }], problems, notes }.
 */
export function brandCheck(brand, added) {
  const findings = [];
  const notes = [];
  if (brand.none) return { findings, problems: [], notes: ['there is no brand yet in the house rules, so the screens were not checked against one'] };
  if (!brand.colours) notes.push('the Brand section names no colours, so colours were not checked');
  if (!brand.fonts) notes.push('the Brand section has no Fonts line, so fonts were not checked');
  for (const a of added) {
    if (!styled(a.file)) continue;
    const allow = ALLOW_RE.exec(a.text);
    const accepted = allow ? allow[1].replace(/\s*(\*\/|-->|\}\s*$)\s*$/, '').trim().slice(0, 200) || null : null;
    const css = CSS_EXT.test(a.file);
    if (brand.colours) {
      for (const c of coloursIn(a.text, { css })) if (!onBrandColour(brand, c.rgb)) findings.push({ file: a.file, line: a.line, kind: 'colour', value: c.value, accepted });
    }
    if (brand.fonts) {
      for (const f of fontsIn(a.text)) if (!onBrandFont(brand, f.value)) findings.push({ file: a.file, line: a.line, kind: 'font', value: f.value, accepted });
    }
  }
  const problems = [];
  for (const f of findings) {
    const what = `${f.kind === 'colour' ? 'colour' : 'font'} ${f.value} at ${f.file}:${f.line}`;
    if (f.accepted) notes.push(`off-brand ${what} is marked sureship-brand-ok: ${f.accepted}`);
    else problems.push(`off-brand ${what}: the Brand section of the house rules doesn't have it. Use a brand ${f.kind}, add it to the Brand section in a pull request of its own (a person confirms the rules again), or mark the line \`sureship-brand-ok: <why>\``);
  }
  return { findings, problems, notes };
}

// ---- the shots ----------------------------------------------------------------------------

/** shots.json parsed and checked: { shots, problems }. A missing file is no shots. */
export function readShots(text, slug) {
  if (text == null) return { shots: [], problems: [] };
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { shots: [], problems: [`${shotsFile(slug)} isn't JSON: ${e.message}`] };
  }
  const errors = validate(data, shotsSchema);
  if (errors.length) return { shots: [], problems: [`${shotsFile(slug)} doesn't match the shots format: ${errors.slice(0, 3).join('; ')}`] };
  return { shots: data.shots, problems: [] };
}

/** The newest shot of a screen at a moment. */
export function shotOf(shots, screen, when) {
  return [...shots].reverse().find((s) => s.screen === screen && s.when === when) ?? null;
}

/**
 * What is wrong with the shots of a polish: a screen without both shots, a shot whose file
 * isn't the recorded image, or an after shot that is the before shot.
 * `blobAt(path)` gives a file's git blob at the head, or null.
 */
export function shotProblems({ slug, polish, shots, blobAt }) {
  const problems = [];
  const notes = [];
  const errors = validate(polish, polishSchema);
  if (errors.length) return { problems: [`${WORK_DIR}/${slug}/${WORK_FILE} has a polish record that doesn't match its format: ${errors.slice(0, 3).join('; ')}`], notes };
  if (!polish.screens.length) return { problems: ['the polish names no screens: name each screen it changes with --screen'], notes };
  const ids = polish.screens.map((s) => s.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) problems.push(`the polish names screen "${dup}" twice`);
  const folder = `${WORK_DIR}/${slug}/${SHOTS_DIR}/`;
  for (const id of ids) {
    const pair = {};
    for (const when of WHEN) {
      const s = shotOf(shots, id, when);
      if (!s) {
        problems.push(`screen "${id}" has no ${when} shot: \`sureship polish shot ${slug} ${id} --${when} <image>\``);
        continue;
      }
      if (s.file !== shotPath(slug, id, when, s.type) || !s.file.startsWith(folder)) {
        problems.push(`the ${when} shot of "${id}" is recorded at ${s.file}, not in ${folder}`);
        continue;
      }
      const blob = blobAt(s.file);
      if (!blob) problems.push(`the ${when} shot of "${id}" (${s.file}) isn't in the pull request's head`);
      else if (blob !== s.blob) problems.push(`${s.file} isn't the ${when} shot that was recorded: take it again with \`sureship polish shot\``);
      else pair[when] = s;
    }
    if (pair.before && pair.after && pair.before.blob === pair.after.blob) problems.push(`the before and after shots of "${id}" are the same image: the after shot shows the screen once the change is made`);
  }
  for (const s of shots) if (!ids.includes(s.screen)) notes.push(`a shot of "${s.screen}" is recorded, but the polish doesn't name that screen`);
  return { problems, notes };
}

/** Changed paths that are code, not the work item's own record. */
export function codePaths(files, slug) {
  const own = `${WORK_DIR}/${slug}/`;
  return files.filter((f) => !f.startsWith(own) && !f.startsWith('.sureship/investigations/'));
}

/** The Markdown the pull request body carries for the screens: each screen's two shots side by side. */
export function screensSection({ slug, polish, shots, repo, sha }) {
  const out = ['## Screens', ''];
  const url = (file) => (repo && sha ? `https://github.com/${repo}/blob/${sha}/${file.split('/').map(encodeURIComponent).join('/')}?raw=true` : file);
  for (const s of polish.screens) {
    out.push(`**${s.id}**${s.where ? ` (${s.where.replace(/[\r\n|]+/g, ' ')})` : ''}`, '', '| Before | After |', '|---|---|');
    const cell = (when) => {
      const shot = shotOf(shots, s.id, when);
      return shot ? `![${s.id} ${when}](${url(shot.file)})` : `no ${when} shot`;
    };
    out.push(`| ${cell('before')} | ${cell('after')} |`, '');
  }
  out.push('The colours and fonts these changes add are checked against the Brand section of the house rules.');
  return out.join('\n');
}

// ---- the pull request on GitHub -----------------------------------------------------------

const BRANCH = /^sureship\/([a-z0-9][a-z0-9-]{0,62})(?:\/([a-z0-9][a-z0-9-]{0,62}))?$/;

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The polish of a pull request, read from GitHub: null when it isn't a polish item's own pull
 * request, otherwise { slug, screens, shots, findings, problems, notes }.
 * opts.base is the base commit to read the house rules from (default: where the branch left).
 */
export async function polishOfPull(gh, config, pr, files, opts = {}) {
  const sameRepo = !pr.headRepo || pr.headRepo === gh.repo;
  const m = sameRepo ? BRANCH.exec(pr.headRef || '') : null;
  const slugs = new Set(m ? [m[1]] : []);
  for (const f of files) {
    const x = /^\.sureship\/work\/([a-z0-9][a-z0-9-]{0,62})\/work\.json$/.exec(f);
    if (x) slugs.add(x[1]);
  }
  let found = null;
  for (const slug of [...slugs].sort()) {
    const work = parseJson(await gh.getFile(`${WORK_DIR}/${slug}/${WORK_FILE}`, pr.headSha));
    if (!work || work.polish == null) continue;
    if (!(slug === m?.[1] || (sameRepo && work.pr === pr.number))) continue;
    if (found) return { slug: `${found.slug}, ${slug}`, screens: [], shots: [], findings: [], problems: ['this pull request carries more than one polish item: one pull request polishes one'], notes: [] };
    found = { slug, work };
  }
  if (!found) return null;
  const { slug, work } = found;
  const problems = [];
  const notes = [];
  const read = readShots(await gh.getFile(shotsFile(slug), pr.headSha), slug);
  problems.push(...read.problems);
  const tree = await gh.listTree(pr.headSha);
  const blobs = tree.shas || {};
  if (!tree.shas) problems.push(`couldn't read the files at ${pr.headSha.slice(0, 7)}, so the shots weren't checked`);
  const s = shotProblems({ slug, polish: work.polish, shots: read.shots, blobAt: (p) => blobs[p] ?? null });
  if (tree.shas) problems.push(...s.problems);
  notes.push(...s.notes);
  // the code each shot shows: before is the base's code, after is the head's
  const base = opts.base || (await gh.mergeBase?.(pr.baseRef, pr.headSha)) || null;
  for (const screen of work.polish.screens || []) {
    for (const when of WHEN) {
      const shot = shotOf(read.shots, screen.id, when);
      if (!shot) continue;
      const toHead = await gh.changedBetween(shot.sha, pr.headSha);
      if (!toHead || !['ahead', 'identical'].includes(toHead.status)) {
        problems.push(`the ${when} shot of "${screen.id}" was taken at ${shot.sha.slice(0, 7)}, which isn't in this pull request's branch: take it again`);
        continue;
      }
      if (when === 'after') {
        const moved = codePaths(toHead.files, slug);
        if (moved.length) problems.push(`the code changed after the after shot of "${screen.id}" was taken (${moved.slice(0, 3).join(', ')}${moved.length > 3 ? ', ...' : ''}): take it again`);
      } else if (base) {
        const fromBase = await gh.changedBetween(base, shot.sha);
        const moved = fromBase ? codePaths(fromBase.files, slug) : null;
        if (!fromBase || !['ahead', 'identical'].includes(fromBase.status)) problems.push(`the before shot of "${screen.id}" was taken at ${shot.sha.slice(0, 7)}, which isn't on top of the base: take it from the base's code`);
        else if (moved.length) problems.push(`the before shot of "${screen.id}" shows changed code (${moved.slice(0, 3).join(', ')}${moved.length > 3 ? ', ...' : ''}): take it from the base's code`);
      }
    }
  }
  // the brand, from the confirmed house rules on the base
  const rulesFile = config.rules || DEFAULT_RULES_FILE;
  const rulesText = base ? await gh.getFile(rulesFile, base) : null;
  const rules = checkRules(rulesText, { file: rulesFile });
  let findings = [];
  if (!base) problems.push('couldn\'t find where the branch left the base, so the screens weren\'t checked against the brand');
  else if (!rules.ok) problems.push(`the house rules on the base aren't filled and confirmed (${rules.problems[0]}), so the screens can't be checked against the brand`);
  else {
    const patches = await gh.listPatches(pr.number);
    const added = [];
    for (const p of patches) {
      if (p.status === 'removed' || !styled(p.file)) continue;
      if (p.patch == null) {
        problems.push(`GitHub didn't show the change to ${p.file}, so its colours and fonts weren't checked: split the change up`);
        continue;
      }
      added.push(...addedLines(p.file, p.patch));
    }
    const b = brandCheck(brandOf(rulesText), added);
    findings = b.findings;
    problems.push(...b.problems);
    notes.push(...b.notes);
  }
  return { slug, screens: work.polish.screens || [], shots: read.shots, findings, problems, notes };
}

export const polishShotSchema = {
  type: 'object',
  required: ['slug', 'screen', 'when', 'file', 'blob', 'sha', 'type', 'bytes'],
  additionalProperties: false,
  properties: {
    slug: { type: 'string' },
    screen: { type: 'string', pattern: SCREEN_PATTERN },
    when: { type: 'string', enum: WHEN },
    file: { type: 'string' },
    blob: { type: 'string', pattern: SHA_PATTERN },
    sha: { type: 'string', pattern: SHA_PATTERN },
    type: { type: 'string', enum: ['png', 'jpeg', 'webp'] },
    bytes: { type: 'integer', min: 1 },
  },
};

export const polishScreensSchema = {
  type: 'object',
  required: ['slug', 'screens', 'changed'],
  additionalProperties: false,
  properties: { slug: { type: 'string' }, screens: polishSchema.properties.screens, changed: { type: 'boolean' } },
};

export const polishCheckSchema = {
  type: 'object',
  required: ['schema', 'ok', 'slug', 'screens', 'shots', 'findings', 'problems', 'notes'],
  additionalProperties: false,
  properties: {
    schema: { type: 'string', enum: ['sureship/polish-check@1'] },
    ok: { type: 'boolean' },
    slug: { type: 'string' },
    screens: polishSchema.properties.screens,
    shots: { type: 'array', items: shotSchema },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['file', 'line', 'kind', 'value', 'accepted'],
        additionalProperties: false,
        properties: { file: { type: 'string' }, line: { type: 'integer', min: 1 }, kind: { type: 'string', enum: ['colour', 'font'] }, value: { type: 'string' }, accepted: { type: ['string', 'null'] } },
      },
    },
    problems: { type: 'array', items: { type: 'string' } },
    notes: { type: 'array', items: { type: 'string' } },
  },
};
