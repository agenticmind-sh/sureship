// Polish: screen work, proven with before and after screenshots and checked against the brand.
//
// A polish item is a fix or a build whose work.json names the screens it changes
// (`polish.screens`). For each screen it carries two shots, committed beside the work item in
// `.sureship/work/<name>/shots/`: one of the screen before the change, taken from code that is
// the base's, and one after, taken from the code the pull request ends with. shots.json records
// each shot's git blob, so a shot swapped in later is noticed.
//
// The brand check reads the Brand section of the house rules on the base branch as it stands
// (the confirmed ones, never the pull request's own copy, so a brand colour added in a pull
// request of its own counts once that merges) and every line the change adds to a file that
// styles a screen. A colour that is not a brand colour, or a font that is not a brand font, is a finding.
// The brand colour with another alpha, pure black and pure white count as brand colours. A line
// that says `sureship-brand-ok: <reason>`, with a reason of a few words, is accepted with that
// reason, which the review and the check both show.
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
export const ALLOW_RE = /sureship-brand-ok:[ \t]*([^\n]*)/i;
/** A reason to accept an off-brand value: at least two words of letters. */
const REASON_RE = /\p{L}{2,}[^\p{L}]+\p{L}{2,}/u;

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
    // where the image is committed: shotPath() of its screen, moment and type
    file: { type: 'string', pattern: '^\\.sureship/work/[a-z0-9][a-z0-9-]{0,62}/shots/[a-z0-9][a-z0-9-]{0,62}-(before|after)\\.(png|jpg|webp)$' },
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
export function coloursIn(line, { css = false, script = null } = {}) {
  let text = String(line);
  // a selector before a `{` is no colour: `#add, #face {`. A selector with brackets
  // (`@include tint(#f00) {`) is read, and so is a line that ends with a comma, which may be
  // part of a value (`box-shadow: ... #f00,` or a gradient's stops).
  if (css) {
    // SCSS interpolation (`#{$x}`) is no block: blank it out, keeping the line's length
    for (let prev; prev !== text; ) { prev = text; text = text.replace(/#\{[^{}]*\}/g, (m) => ' '.repeat(m.length)); }
    text = text.replace(/(^|[;{}])([^;{}]*)(?=\{)/g, (all, lead, sel) => {
      // `background:left #f00 {` and `color: #f00 {` are declarations (SCSS nested properties)
      if (/:[\s#\d]/.test(sel) || DECLARED_RE.test(sel.replace(/\/\*.*?\*\/|^\s*[*_]/g, '')) || /^\s*@|[=!<>]=/.test(sel)) return all;
      // ids inside :not(), :is(), :where() and :has() are part of the selector too
      const bare = sel.replace(/::?(?:not|is|where|has|matches|-webkit-any|-moz-any|nth-child|nth-last-child|nth-of-type|nth-last-of-type|lang|dir|host|host-context|part|slotted|state|cue|highlight)\((?:[^()]|\([^()]*\))*\)/gi, ':x');
      // a declaration (`border:solid #f00 {` in SCSS) or a mixin's call is read; a selector,
      // whose every colon starts a pseudo-class or pseudo-element, isn't
      const declaration = [...bare.matchAll(/:(:?)([\w-]*)/g)].some((c) => !c[1] && !PSEUDO.has(c[2].toLowerCase()) && bare[c.index - 1] !== ':');
      return declaration || /[()]/.test(bare) ? all : lead;
    });
  }
  // after a line comment, a `#` and digits is an issue, not a colour: `// fixes #123`. In a
  // script, a `//` outside quotes starts one; in a component, a line that starts with `//`.
  const comment = script === 'code' ? lineCommentAt(text) : script === 'component' && /^\s*\/\//.test(text) ? text.indexOf('//') : -1;
  const out = [];
  for (const m of text.matchAll(HEX_RE)) {
    if (NOT_COLOUR_BEFORE.test(text.slice(0, m.index))) continue;
    if (comment !== -1 && m.index > comment && /^\d+$/.test(m[1]) && issueAt(text, comment, m.index)) continue;
    out.push({ value: m[0], rgb: hexRgb(m[1]), at: m.index });
  }
  for (const m of text.matchAll(RGB_RE)) out.push({ value: m[0], rgb: [channel(m[1]), channel(m[2]), channel(m[3])], at: m.index });
  for (const m of text.matchAll(HSL_RE)) out.push({ value: m[0], rgb: hslRgb(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3])), at: m.index });
  return out.sort((a, b) => a.at - b.at);
}

/** Where a line of code's `// comment` starts, reading quotes so a `//` in a string isn't one; -1 when it has none. */
function lineCommentAt(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '/' && text[i + 1] === '/' && (i === 0 || /\s/.test(text[i - 1])) && !/[(=:,[{]\s*$/.test(text.slice(0, i))) return i;
  }
  return -1;
}

/** A segment that starts with a property that can hold a colour, then a colon: a declaration, whatever follows. */
const DECLARED_RE = /^\s*(?:-[a-z]+-)?(?:color|background(?:-[a-z-]+)?|border(?:-[a-z-]+)?|outline(?:-[a-z-]+)?|box-shadow|text-shadow|fill|stroke|caret-color|accent-color|column-rule(?:-[a-z-]+)?|text-decoration(?:-[a-z-]+)?|text-emphasis(?:-[a-z-]+)?|text-stroke(?:-[a-z-]+)?|text-fill-color|scrollbar-color|flood-color|lighting-color|stop-color|font(?:-[a-z-]+)?|mask(?:-[a-z-]+)?|filter|list-style)\s*:/i;

/** Pseudo-classes and pseudo-elements written with one colon, for telling `a:hover {` from `border:solid #f00 {`. */
const PSEUDO = new Set(['x', 'hover', 'focus', 'focus-visible', 'focus-within', 'active', 'visited', 'link', 'any-link', 'target', 'checked', 'disabled', 'enabled', 'required', 'optional', 'invalid', 'valid', 'placeholder-shown', 'read-only', 'read-write', 'indeterminate', 'default', 'empty', 'root', 'first-child', 'last-child', 'only-child', 'first-of-type', 'last-of-type', 'only-of-type', 'before', 'after', 'first-line', 'first-letter', 'selection', 'placeholder', 'marker', 'backdrop', 'autofill', 'open', 'modal', 'fullscreen', 'defined', 'playing', 'paused', 'popover-open', 'user-invalid', 'user-valid', 'in-range', 'out-of-range', 'scope', 'host', 'global', 'local', 'export', 'deep', 'first', 'left', 'right', 'blank']);

/**
 * Whether a `#` and digits after a `//` reads as an issue number (`// fixes #123`): outside
 * quotes, counted from the `//`, with no `:` or `;` between (which would mean a declaration follows), and not where a value goes (after `=`, `(`, `[`, `,` or `{`).
 */
function issueAt(text, from, at) {
  let quote = null;
  for (let i = from; i < at; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === '`') quote = c;
  }
  if (quote) return false;
  // a declaration after the `//` (`a // b; border: 1px solid #222`) means it isn't a comment
  if (/[:;]/.test(text.slice(from + 2, at))) return false;
  const before = text.slice(from, at).replace(/\s+$/, '').slice(-1);
  return !'=([,{'.includes(before);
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
    // "Fonts: Inter", "- **Fonts:** Inter", "Typography: Inter", "Font family: Inter"
    const m = /^[\s>*+-]*(?:\*\*|__|\*|_)?\s*(?:fonts?|typefaces?|typography|font famil(?:y|ies))\s*(?:\*\*|__|\*|_)?\s*:\s*(?:\*\*|__|\*|_)?\s*(.+)$/i.exec(line);
    if (!m) continue;
    fonts ||= [];
    // "Inter, Space Grotesk (font files in public/fonts/)": names before a note in brackets
    for (const part of m[1].replace(/\([^)]*\)/g, '').split(/[,;]| and /).map((x) => x.replace(/\s+(?:for|in|on)\s[\s\S]*$/i, ''))) {
      const name = cleanFont(part.replace(/`|\*\*|__|^\s*[*_]|[*_]\s*$/g, '')).toLowerCase();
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
const SCRIPT_EXT = /\.(js|jsx|ts|tsx|mjs|cjs|dart|swift|kt)$/i;
const COMPONENT_EXT = /\.(vue|svelte|astro)$/i;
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
    const m = /^\+\+\+ (.+)$/m.exec(part);
    if (!m) continue;
    const name = unquotePath(m[1].replace(/\t.*$/, ''));
    if (name === '/dev/null') continue;
    const body = part.slice(part.search(/^@@/m));
    if (body.startsWith('@@')) out.push(...addedLines(name.replace(/^b\//, ''), body));
  }
  return out;
}

/** A path as git writes it in a diff: "b/caf\303\251.css" in quotes when it has odd characters. */
export function unquotePath(raw) {
  const t = String(raw);
  if (!(t.length >= 2 && t.startsWith('"') && t.endsWith('"'))) return t;
  const bytes = [];
  const ESC = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, '\\': 92 };
  const body = t.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'));
      continue;
    }
    const oct = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (oct) {
      bytes.push(parseInt(oct[0], 8));
      i += 3;
    } else {
      bytes.push(ESC[body[i + 1]] ?? body.charCodeAt(i + 1));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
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
    const reason = allow ? allow[1].replace(/(\*\/|-->|\}|#\}|%\}|\*\/\s*\})[\s\S]*$/, '').trim().slice(0, 200) : '';
    const accepted = REASON_RE.test(reason) ? reason : null;
    const css = CSS_EXT.test(a.file);
    const script = SCRIPT_EXT.test(a.file) ? 'code' : COMPONENT_EXT.test(a.file) ? 'component' : null;
    if (brand.colours) {
      for (const c of coloursIn(a.text, { css, script })) if (!onBrandColour(brand, c.rgb)) findings.push({ file: a.file, line: a.line, kind: 'colour', value: c.value, accepted, marked: Boolean(allow) });
    }
    if (brand.fonts) {
      for (const f of fontsIn(a.text)) if (!onBrandFont(brand, f.value)) findings.push({ file: a.file, line: a.line, kind: 'font', value: f.value, accepted, marked: Boolean(allow) });
    }
  }
  const problems = [];
  for (const f of findings) {
    const what = `${f.kind === 'colour' ? 'colour' : 'font'} ${f.value} at ${f.file}:${f.line}`;
    if (f.accepted) notes.push(`off-brand ${what} is marked sureship-brand-ok: ${f.accepted}`);
    else if (f.marked) problems.push(`off-brand ${what} is marked sureship-brand-ok without a reason: say why in a few words, \`sureship-brand-ok: <why>\``);
    else problems.push(`off-brand ${what}: the Brand section of the house rules doesn't have it. Use a brand ${f.kind}, add it to the Brand section in a pull request of its own (a person confirms the rules again), or mark the line \`sureship-brand-ok: <why>\``);
  }
  return { findings: findings.map(({ marked, ...f }) => f), problems, notes };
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
  const seen = {};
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
    for (const when of WHEN) if (pair[when]) (seen[`${when} ${pair[when].blob}`] ||= []).push(id);
  }
  for (const [key, list] of Object.entries(seen)) if (list.length > 1) problems.push(`the ${key.split(' ')[0]} shots of ${list.map((x) => `"${x}"`).join(' and ')} are the same image: each screen has its own shots`);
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
 * opts.base is the base commit as it stands (the deploy check passes the base just before the
 * merge); without it, the base branch's tip. The house rules are read there; the before shots
 * are checked against where the branch left it.
 */
export async function polishOfPull(gh, config, pr, files, opts = {}) {
  const sameRepo = !pr.headRepo || pr.headRepo === gh.repo;
  const m = sameRepo ? BRANCH.exec(pr.headRef || '') : null;
  const own = m?.[1] ?? null;
  const slugs = new Set(own ? [own] : []);
  for (const f of files) {
    const x = /^\.sureship\/work\/([a-z0-9][a-z0-9-]{0,62})\/(?:work|shots)\.json$/.exec(f);
    if (x) slugs.add(x[1]);
  }
  const baseRef = opts.base || pr.baseRef;
  let fork;
  const forkOf = async () => (fork === undefined ? (fork = (await gh.mergeBase(baseRef, pr.headSha)) || null) : fork);
  let found = null;
  for (const slug of [...slugs].sort()) {
    const text = await gh.getFile(`${WORK_DIR}/${slug}/${WORK_FILE}`, pr.headSha);
    const work = text == null ? null : parseJson(text);
    const mine = slug === own || (sameRepo && work?.pr === pr.number);
    let polish = work?.polish ?? null;
    let gone = null;
    if (polish == null && slug === own) {
      // the item's own branch: it is screen work when it started as one or still has shots,
      // whatever its work.json says now
      if (text != null && work == null) gone = `${WORK_DIR}/${slug}/${WORK_FILE} isn't JSON, so the check can't tell which screens this changes`;
      const shots = await gh.getFile(shotsFile(slug), pr.headSha);
      if (shots != null) gone ||= `${shotsFile(slug)} records shots, but ${WORK_DIR}/${slug}/${WORK_FILE} names no screens: screen work keeps naming its screens`;
      if (!gone) {
        // any commit of this pull request that named screens in work.json makes it screen work
        const file = `${WORK_DIR}/${slug}/${WORK_FILE}`;
        const prCommits = await gh.pullCommits(pr.number);
        // GitHub lists at most 250: with fewer than the pull request has, some went unread
        const listedAll = Array.isArray(prCommits) && (typeof pr.commits === 'number' ? prCommits.length >= pr.commits : prCommits.length > 0 && prCommits.length < 250);
        if (!listedAll) gone = `couldn't read every commit of this pull request, so the check can't tell whether this is screen work`;
        else {
          // every commit, not a listing of the ones that changed the file, which a merge or a
          // long history can leave short
          const shas = prCommits.map((c) => c.sha);
          for (let i = 0; i < shas.length && !gone; i += 10) {
            const batch = shas.slice(i, i + 10);
            const texts = await Promise.all(batch.map((sha) => gh.getFile(file, sha)));
            const hit = texts.findIndex((t) => parseJson(t)?.polish);
            if (hit !== -1) {
              const then = parseJson(texts[hit]);
              gone = `this branch named screens for ${then.polish.screens?.map((x) => x.id).join(', ') || 'its screens'} at ${batch[hit].slice(0, 7)}, but ${file} no longer names them: screen work keeps naming its screens`;
            }
          }
        }
      }
      if (gone) polish = { screens: [] };
    }
    if (polish == null || !mine) continue;
    if (found) return { slug: `${found.slug}, ${slug}`, screens: [], shots: [], findings: [], problems: ['this pull request carries more than one polish item: one pull request polishes one'], notes: [] };
    found = { slug, polish, gone };
  }
  if (!found) return null;
  const { slug, polish, gone } = found;
  if (gone) return { slug, screens: [], shots: [], findings: [], problems: [gone], notes: [] };
  const problems = [];
  const notes = [];
  const read = readShots(await gh.getFile(shotsFile(slug), pr.headSha), slug);
  problems.push(...read.problems);
  // the shots' blobs at the head: one listing of the shots folder
  const folder = await gh.listDir(`${WORK_DIR}/${slug}/${SHOTS_DIR}`, pr.headSha);
  const blobs = Object.fromEntries((folder || []).filter((e) => e.type === 'file').map((e) => [e.path, e.sha]));
  const s = shotProblems({ slug, polish, shots: read.shots, blobAt: (p) => blobs[p] ?? null });
  problems.push(...s.problems);
  notes.push(...s.notes);
  // the code each shot shows: before is the base's code, after is the head's
  const base = await forkOf();
  if (!base) problems.push(`couldn't find where this branch left ${baseRef}, so the before shots weren't checked`);
  for (const screen of polish.screens || []) {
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
        if (!fromBase || !['ahead', 'identical'].includes(fromBase.status)) problems.push(`the before shot of "${screen.id}" was taken at ${shot.sha.slice(0, 7)}, which isn't on top of where the branch left ${baseRef}: take it from the base's code`);
        else if (moved.length) problems.push(`the before shot of "${screen.id}" shows changed code (${moved.slice(0, 3).join(', ')}${moved.length > 3 ? ', ...' : ''}): take it from the base's code`);
      }
    }
  }
  // the brand, from the confirmed house rules on the base as it stands
  const rulesFile = config.rules || DEFAULT_RULES_FILE;
  const rulesText = await gh.getFile(rulesFile, baseRef);
  const rules = checkRules(rulesText, { file: rulesFile });
  let findings = [];
  if (!rules.ok) problems.push(`the house rules on ${baseRef} aren't filled and confirmed (${rules.problems[0]}), so the screens can't be checked against the brand`);
  else {
    const patches = await gh.listPatches(pr.number);
    const added = [];
    for (const p of patches) {
      if (p.status === 'removed' || !styled(p.file)) continue;
      if (p.patch == null) {
        // a file only moved or with its mode changed adds no lines
        if (p.changes === 0) continue;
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
  return { slug, screens: polish.screens || [], shots: read.shots, findings, problems, notes };
}

/**
 * The shots for the review, each with the command that writes its image to a file. Only a shot
 * recorded where shotPath puts it gets a command, built from its screen, moment and type.
 */
export function reviewShots(slug, shots, headSha) {
  return shots.map((x) => {
    const file = shotPath(slug, x.screen, x.when, x.type);
    const ok = x.file === file && WHEN.includes(x.when) && ['png', 'jpeg', 'webp'].includes(x.type) && /^[0-9a-f]{40}$/.test(String(headSha)) && new RegExp(SCREEN_PATTERN).test(x.screen) && new RegExp(SLUG_PATTERN).test(slug);
    return { screen: x.screen, when: x.when, file: x.file, sha: x.sha, show: ok ? `git show ${headSha}:${file} > ${x.screen}-${x.when}.${x.type === 'jpeg' ? 'jpg' : x.type}` : null };
  });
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
