// `sureship qa --since <tag>` writes the release QA checklist: every pull request merged since
// the last release, with what to test and how, grouped by area. A QA person runs it top to
// bottom and ticks each box. It reads git, and GitHub when it can, and writes one file:
// .sureship/releases/<version>/qa.md.
//
// "What to test" is the pull request's own test section when it has one, plus the lessons
// whose paths the change touches, as checks to run again. A pull request with no test steps
// says so plainly, rather than guessing.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertValid } from '../schema.js';
import { git, tryGit } from '../git.js';
import { areaFor, loadLessons, matchLessons, oneLine } from '../lessons.js';
import { workForPr } from '../work.js';

export const RELEASES_DIR = '.sureship/releases';
export const QA_FILE = 'qa.md';
export const VERSION_PATTERN = '^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$';
const SHA_PATTERN = '^[0-9a-f]{40}$';

/** Headings that start a pull request's test steps. */
const TEST_HEADING = /^(how (to|do i|can i|we) (test|verify|check|qa)( (it|this|the change))?|testing( (steps|instructions|notes|done))?|test (plan|steps|instructions|notes)|qa( (steps|notes))?|manual (testing|test|checks?)|steps to (test|verify|reproduce the fix)|to test|verification|verify)$/i;
const MAX_STEP_LINES = 25;
const MAX_STEP_CHARS = 2000;

export const releaseSchema = {
  type: 'object',
  required: ['schema', 'version', 'since', 'sinceSha', 'to', 'toSha', 'generatedAt', 'prs', 'direct'],
  additionalProperties: false,
  properties: {
    schema: { type: 'string', enum: ['sureship/release-qa@1'] },
    version: { type: 'string', pattern: VERSION_PATTERN },
    since: { type: 'string', minLength: 1 },
    sinceSha: { type: 'string', pattern: SHA_PATTERN },
    to: { type: 'string', minLength: 1 },
    toSha: { type: 'string', pattern: SHA_PATTERN },
    generatedAt: { type: 'string', minLength: 1 },
    checkedGitHub: { type: 'boolean' },
    prs: {
      type: 'array',
      items: {
        type: 'object',
        required: ['number', 'title', 'commits', 'files', 'area', 'areas', 'steps', 'source', 'regressions'],
        additionalProperties: false,
        properties: {
          number: { type: 'integer', min: 1 },
          title: { type: 'string', minLength: 1 },
          author: { type: ['string', 'null'] },
          url: { type: ['string', 'null'] },
          commits: { type: 'array', items: { type: 'string', pattern: SHA_PATTERN } },
          files: { type: 'array', items: { type: 'string', minLength: 1 } },
          area: { type: 'string', minLength: 1 },
          areas: { type: 'array', items: { type: 'string', minLength: 1 } },
          steps: { type: ['array', 'null'], items: { type: 'string' } },
          source: { type: 'string', enum: ['pull request', 'commit message'] },
          stepsBy: { type: ['string', 'null'], enum: ['author', 'suggested', null] },
          revertedBy: { type: ['string', 'null'] },
          pickedFrom: { type: 'boolean' },
          regressions: {
            type: 'array',
            items: {
              type: 'object',
              required: ['rule', 'area'],
              additionalProperties: false,
              properties: { rule: { type: 'string', minLength: 1 }, area: { type: 'string' }, from: { type: 'array', items: { type: 'integer' } } },
            },
          },
          work: { type: ['string', 'null'] },
        },
      },
    },
    direct: {
      type: 'array',
      items: {
        type: 'object',
        required: ['sha', 'subject', 'files', 'area'],
        additionalProperties: false,
        properties: {
          sha: { type: 'string', pattern: SHA_PATTERN },
          subject: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          revertedBy: { type: ['string', 'null'] },
          area: { type: 'string', minLength: 1 },
        },
      },
    },
  },
};

export const SUGGESTED_FILE = 'suggested.json';

/** Test steps suggested for pull requests that have none, kept beside the checklist. */
export const suggestionsSchema = {
  type: 'object',
  required: ['schema', 'steps'],
  additionalProperties: false,
  properties: {
    schema: { type: 'string', enum: ['sureship/qa-suggestions@1'] },
    by: { type: ['string', 'null'] },
    steps: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string', minLength: 1 } } },
  },
};

/** The pull request a first-parent commit on the release branch came from, by its subject. */
export function prFromCommit(subject, body = '') {
  const merge = /^Merge pull request #(\d+) from \S+/.exec(subject);
  if (merge) {
    const title = body.split('\n').map((l) => l.trim()).find(Boolean) || subject;
    return { number: Number(merge[1]), title, body: body.split('\n').slice(1).join('\n') };
  }
  const squash = /^(.*?)\s*\(#(\d+)\)\s*$/.exec(subject);
  if (squash && squash[1]) return { number: Number(squash[2]), title: squash[1], body };
  return null;
}

/**
 * The test steps in a pull request description: the section under a heading such as
 * "How to test", "Testing" or "QA", up to the next heading at the same level or above.
 * Returns the lines, or null when there is no such section or it is empty.
 */
export function testSteps(text) {
  if (!text) return null;
  const lines = setextToAtx(cleanText(text).split('\n'));
  const heading = (l) => {
    const h = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
    if (h) return { level: h[1].length, text: h[2] };
    const b = /^\s{0,3}\*\*([^*]+?):?\*\*:?\s*$/.exec(l);
    return b ? { level: 7, text: b[1] } : null; // a bold line counts as the lowest heading
  };
  const label = (t) => t.replace(/[^\p{L}\p{N}\s?]/gu, ' ').replace(/\?/g, '').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < lines.length; i++) {
    const h = heading(lines[i]);
    if (!h || !TEST_HEADING.test(label(h.text))) continue;
    const out = [];
    let fence = false;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*(```|~~~)/.test(lines[j])) fence = !fence;
      const next = fence ? null : heading(lines[j]);
      if (next && next.level <= h.level) break;
      out.push(next ? `**${oneLine(next.text, 120)}**` : lines[j]);
    }
    while (out.length && !out[0].trim()) out.shift();
    while (out.length && !out.at(-1).trim()) out.pop();
    if (!out.length) return null;
    return safeSteps(out);
  }
  return null;
}

function cleanText(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/<!--[\s\S]*?(-->|$)/g, '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}

const FENCE = /^\s*(```|~~~)/;

/** "Title" over "-----" or "=====" is a heading too: rewrite it as "## Title" or "# Title". */
function setextToAtx(lines) {
  const out = [];
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (FENCE.test(l)) fence = !fence;
    const under = !fence && i + 1 < lines.length ? /^\s{0,3}(=+|-+)\s*$/.exec(lines[i + 1]) : null;
    if (under && l.trim() && !/^\s{0,3}([-*+>#]|\d+[.)])\s/.test(l) && !/^\s{0,3}(=+|-+)\s*$/.test(l) && !/^\s{4}/.test(l)) {
      out.push(`${under[1][0] === '=' ? '#' : '##'} ${l.trim()}`);
      i++;
      continue;
    }
    out.push(l);
  }
  return out;
}

/** Make copied lines safe in the checklist: ticks cleared, HTML escaped outside code, length capped. */
function safeSteps(lines) {
  // every line is escaped, code blocks too: telling a real code block from a look-alike is
  // where raw HTML slips through, and a QA person reads "&lt;" in code as well as "<"
  return capSteps(lines.map((raw) => escapeHtml(raw.replace(/\s+$/, '').replace(/^(\s*[-*+]\s+)\[[xX]\]/, '$1[ ]'))));
}

/** Keep raw HTML (a <details>, a <script>) from changing how the checklist renders. */
export function escapeHtml(text) {
  return String(text).replace(/&(?![a-zA-Z]+;|#\d+;)/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function capSteps(lines) {
  const out = [];
  let chars = 0;
  for (const l of lines) {
    if (out.length >= MAX_STEP_LINES || chars + l.length > MAX_STEP_CHARS) {
      out.push('(cut here: the rest is in the pull request)');
      break;
    }
    out.push(l);
    chars += l.length + 1;
  }
  const fences = out.filter((l) => /^\s*(```|~~~)/.test(l)).length;
  if (fences % 2) out.push('```'); // never leave a code block open in the checklist
  return out;
}

const SHA_RE = new RegExp(SHA_PATTERN);

/** The release branch's own commits after `sinceSha`, oldest first. Messages are read one at a time, never split from a stream. */
function commitsBetween(root, sinceSha, toSha) {
  const shas = git(['rev-list', '--first-parent', '--reverse', `${sinceSha}..${toSha}`], root).split('\n').filter(Boolean);
  return shas.map((sha) => {
    if (!SHA_RE.test(sha)) throw new Error(`git listed "${oneLine(sha, 60)}", which is not a commit`);
    const raw = git(['log', '-1', '--no-show-signature', '--format=%P%x00%s%x00%b', '--end-of-options', sha], root);
    const [parents = '', subject = '', ...rest] = raw.split('\0');
    return { sha, subject, body: rest.join(' ').trim(), parents: parents.split(' ').filter(Boolean) };
  });
}

function filesOf(root, sha) {
  const out = git(['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', '-z', '--end-of-options', `${sha}^1`, sha], root);
  return out.split('\0').filter(Boolean);
}

/** The pull request or commit a revert commit undoes, from `Revert "..."` and "This reverts commit <sha>". */
function revertOf(subject, body) {
  const m = /^Revert "(.*)"(?:\s*\(#\d+\))?\s*$/.exec(subject);
  if (!m) return null;
  const sha = /This reverts commit ([0-9a-f]{40})/.exec(body)?.[1] || null;
  return { pr: prFromCommit(m[1])?.number ?? null, sha };
}

function resolveCommit(root, ref, what) {
  if (!ref || ref === true) throw new Error(`${what} needs a tag or commit`);
  if (typeof ref !== 'string' || ref.startsWith('-')) throw new Error(`"${oneLine(String(ref), 60)}" is not a tag or commit`);
  const sha = tryGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], root);
  if (!sha) throw new Error(`there is no tag or commit "${ref}" here (fetch tags with \`git fetch --tags\`)`);
  return sha;
}

/** The area most of these files fall in, and every area they touch. */
function areasOf(files, lessons) {
  const counts = new Map();
  for (const f of files) {
    const a = areaFor(f, lessons).area;
    counts.set(a, (counts.get(a) || 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([a]) => a);
  return { area: sorted[0] || 'general', areas: sorted };
}

/** The version this checklist is for: --version, or package.json when it is past the tag. */
export function resolveVersion(root, since, given) {
  if (given === true) throw new Error('--version needs a value, such as --version 1.4.0');
  if (given !== undefined && given !== null) {
    const v = String(given);
    if (!new RegExp(VERSION_PATTERN).test(v)) throw new Error(`"${oneLine(v, 60)}" is not a version: use letters, digits, dots and dashes, such as 1.4.0`);
    return v;
  }
  let pkg = null;
  try {
    pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  } catch {
    pkg = null;
  }
  if (typeof pkg !== 'string' || !new RegExp(VERSION_PATTERN).test(pkg)) {
    throw new Error('give the version this checklist is for: `sureship qa --since <tag> --version 1.4.0`');
  }
  if (pkg === since || `v${pkg}` === since) {
    throw new Error(`package.json still says ${pkg}, the version of ${since}: give the new version with --version`);
  }
  return pkg;
}

/** Everything merged between `since` and `to`, read from git and, when it can, GitHub. */
export async function collectRelease({ root, gh = null, since, to = 'HEAD', version, suggestions = null, now = new Date() }) {
  const sinceSha = resolveCommit(root, since, 'the last release (--since <tag>)');
  const toSha = resolveCommit(root, to, 'the release commit (--to)');
  if (tryGit(['merge-base', '--is-ancestor', sinceSha, toSha], root) === null) {
    throw new Error(`${since} is not an earlier commit of ${to}, so "merged since" means nothing here`);
  }
  const inRelease = (sha) => sha && tryGit(['merge-base', '--is-ancestor', sha, toSha], root) !== null && tryGit(['merge-base', '--is-ancestor', sha, sinceSha], root) === null;
  const { lessons } = loadLessons(root);
  const byNumber = new Map();
  const direct = [];
  const reverts = [];
  const prOfSha = new Map();
  for (const c of commitsBetween(root, sinceSha, toSha)) {
    // a merge of a branch that was already released (a release branch merged back) brings nothing new
    if (c.parents.length > 1 && c.parents.slice(1).every((p) => tryGit(['merge-base', '--is-ancestor', p, sinceSha], root) !== null)) continue;
    let pr = prFromCommit(c.subject, c.body);
    if (!pr && gh) {
      // a rebase merge leaves no number in the subject: ask GitHub which pull request it came from
      // only a pull request whose merge landed in this release, which rules out a sync or backport that also holds the commit
      const merged = (await gh.commitPulls(c.sha)).filter((p) => p.mergedAt && inRelease(p.mergeCommitSha));
      if (merged.length === 1) pr = { number: merged[0].number, title: merged[0].title, body: '', viaGitHub: true };
    }
    const files = filesOf(root, c.sha);
    const revert = revertOf(pr?.title ?? c.subject, c.body);
    if (revert) reverts.push({ ...revert, by: pr ? `#${pr.number}` : `\`${c.sha.slice(0, 7)}\`` });
    if (!pr) {
      direct.push({ sha: c.sha, subject: oneLine(c.subject, 200), files, area: areasOf(files, lessons).area, revertedBy: null });
      continue;
    }
    prOfSha.set(c.sha, pr.number);
    const seen = byNumber.get(pr.number);
    if (seen) {
      seen.commits.push(c.sha);
      for (const f of files) seen.files.add(f);
    } else {
      byNumber.set(pr.number, { number: pr.number, title: pr.title, body: pr.body, commits: [c.sha], files: new Set(files), subject: c.subject });
    }
  }
  const prs = [];
  for (const p of [...byNumber.values()].sort((a, b) => a.number - b.number)) {
    let { title, body } = p;
    let author = null;
    let url = null;
    let source = 'commit message';
    let live = null;
    if (gh) {
      try {
        live = await gh.getPR(p.number);
      } catch (e) {
        if (e.status !== 404) throw e; // a number that isn't a pull request here: go by the commit
      }
    }
    const pickedFrom = Boolean(live?.merged && !(inRelease(live.mergeCommitSha) || p.commits.includes(live.mergeCommitSha)));
    if (gh && (!live || !live.merged)) {
      // "(#12)" in a subject, but #12 isn't a merged pull request here: the commit stands on its own
      for (const sha of p.commits) {
        const files = filesOf(root, sha);
        direct.push({ sha, subject: oneLine(p.subject, 200), files, area: areasOf(files, lessons).area, revertedBy: null });
        prOfSha.delete(sha);
      }
      continue;
    }
    if (live) {
      title = live.title || title;
      body = live.body;
      author = live.author || null;
      url = live.url || null;
      source = 'pull request';
    }
    const files = [...p.files].sort();
    let steps = testSteps(body);
    let stepsBy = steps ? 'author' : null;
    const suggested = suggestions?.steps?.[String(p.number)];
    if (!steps && suggested) {
      steps = safeSteps(cleanText(suggested.join('\n')).split('\n'));
      stepsBy = 'suggested';
    }
    const regressions = [];
    for (const l of matchLessons(lessons, files)) {
      if (!regressions.some((r) => r.rule === l.rule)) regressions.push({ rule: escapeHtml(oneLine(l.rule, 240)), area: l.area, from: l.from || [] });
    }
    let work = null;
    try {
      work = workForPr(root, p.number, undefined, { phases: true })?.slug || null;
    } catch {
      work = null; // a broken work record doesn't stop the checklist; status reports it
    }
    prs.push({
      number: p.number,
      title: escapeHtml(oneLine(title, 200)) || `Pull request #${p.number}`,
      author,
      url,
      commits: p.commits,
      files,
      ...areasOf(files, lessons),
      steps,
      source,
      stepsBy,
      revertedBy: null,
      pickedFrom,
      regressions,
      work,
    });
  }
  // a change reverted in the same release: there is nothing to test but that it's gone
  for (const r of reverts) {
    const number = r.pr ?? (r.sha ? prOfSha.get(r.sha) : undefined);
    const target =
      (number && prs.find((p) => p.number === number)) ||
      direct.find((d) => d.sha === r.sha) ||
      (number && direct.find((d) => prFromCommit(d.subject)?.number === number)) ||
      null;
    if (target && !target.revertedBy) target.revertedBy = r.by;
  }
  if (suggestions) {
    const stray = Object.keys(suggestions.steps).filter((n) => !prs.some((p) => String(p.number) === n));
    if (stray.length) throw new Error(`${SUGGESTED_FILE} has steps for ${stray.map((n) => `#${n}`).join(', ')}, which ${stray.length === 1 ? "isn't" : "aren't"} in this release`);
  }
  for (const d of direct) d.subject = escapeHtml(d.subject);
  const release = {
    schema: 'sureship/release-qa@1',
    version,
    since,
    sinceSha,
    to,
    toSha,
    generatedAt: now.toISOString(),
    checkedGitHub: Boolean(gh),
    prs,
    direct,
  };
  assertValid(release, releaseSchema, 'release QA');
  return release;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const fileList = (files) => {
  if (!files.length) return 'no files';
  const shown = files.slice(0, 3).map((f) => `\`${oneLine(f, 200).replace(/`/g, '')}\``).join(', ');
  return files.length > 3 ? `${shown} and ${files.length - 3} more` : shown;
};

export function renderChecklist(r) {
  const areas = [...new Set(r.prs.map((p) => p.area))].sort();
  const lines = [
    `# QA checklist: ${r.version}`,
    '',
    `${plural(r.prs.length, 'pull request')} merged since ${r.since}, in ${plural(areas.length, 'area')}, up to \`${r.toSha.slice(0, 7)}\`` +
      (r.direct.length ? `, and ${plural(r.direct.length, 'commit')} pushed without one.` : '.'),
    `Made by \`sureship qa --since ${r.since}\` on ${r.generatedAt.slice(0, 10)}${r.checkedGitHub ? '' : ', from git only'}.`,
    '',
    'Tick each box once it is checked. Test steps are copied as their authors wrote them, unless',
    'they are marked as suggested. "Check again" lines are rules from lessons in',
    '`.sureship/lessons/` whose paths the change touches.',
  ];
  for (const area of areas) {
    const prs = r.prs.filter((p) => p.area === area);
    if (!prs.length) continue;
    lines.push('', `## ${area}`);
    for (const p of prs) {
      const who = p.author ? ` (@${p.author})` : '';
      lines.push('', `- [ ] #${p.number} ${p.title}${who}`);
      lines.push(`  - Changed: ${fileList(p.files)}`);
      const others = p.areas.filter((a) => a !== area);
      if (others.length) lines.push(`  - Also touches: ${others.join(', ')}`);
      if (p.work) lines.push(`  - Work item: ${p.work}`);
      if (p.pickedFrom) lines.push(`  - Merged on another branch and brought here as a copy of its commits: check it here too.`);
      if (p.revertedBy) {
        lines.push(`  - Reverted in this release by ${p.revertedBy}: check that the change is gone.`);
        continue;
      }
      if (p.steps) {
        const head = p.stepsBy === 'suggested' ? `suggested from the change, since the ${p.source} gives none` : `from the ${p.source}`;
        lines.push(`  - How to test, ${head}:`, '');
        for (const s of p.steps) lines.push(s.trim() ? `    ${s}` : '');
        lines.push('');
      } else {
        lines.push(`  - How to test: the ${p.source} gives no test steps. Read the change and check the behaviour it affects.`);
      }
      for (const g of p.regressions) {
        const from = g.from.length ? ` (lesson from ${g.from.map((n) => `#${n}`).join(', ')})` : ` (lesson in ${g.area})`;
        lines.push(`  - [ ] Check again: ${g.rule}${from}`);
      }
    }
  }
  if (r.direct.length) {
    const why = r.checkedGitHub
      ? 'GitHub ties these commits to no pull request merged here, so they were not reviewed through one. Check each one.'
      : 'These commits name no pull request. Some may be rebase merges, which only GitHub can tell; run qa with GitHub access to know. Check each one.';
    lines.push('', '## Pushed without a pull request', '', why, '');
    for (const d of r.direct) {
      const rev = d.revertedBy ? ` Reverted in this release by ${d.revertedBy}: check that it is gone.` : '';
      lines.push(`- [ ] \`${d.sha.slice(0, 7)}\` ${d.subject.replace(/`/g, '')} (${d.area}): ${fileList(d.files)}.${rev}`);
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n') + '\n';
}

/** Suggested steps for this release, written by the qa skill, or null when there are none. */
export function loadSuggestions(root, version) {
  const rel = `${RELEASES_DIR}/${version}/${SUGGESTED_FILE}`;
  let text;
  try {
    text = readFileSync(join(root, rel), 'utf8');
  } catch {
    return null;
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new Error(`${rel} is not valid JSON: ${e.message}`);
  }
  assertValid(value, suggestionsSchema, rel);
  const bad = Object.keys(value.steps).find((k) => !/^[1-9]\d*$/.test(k));
  if (bad) throw new Error(`${rel}: "${oneLine(bad, 40)}" is not a pull request number`);
  return value;
}

/** The whole command: collect, render and write .sureship/releases/<version>/qa.md. */
export async function runQa({ root, gh = null, since, to = 'HEAD', version, force = false, dryRun = false, now = new Date() }) {
  if (!since || since === true) throw new Error('give the last release: `sureship qa --since v1.3.0`');
  if (to === true) throw new Error('--to needs a tag or commit, such as --to v1.4.0-rc.1');
  const v = resolveVersion(root, since, version);
  const suggestions = loadSuggestions(root, v);
  const rel = `${RELEASES_DIR}/${v}/${QA_FILE}`;
  const file = join(root, rel);
  if (!dryRun && !force && existsSync(file)) {
    throw new Error(`${rel} already exists, and rewriting it would lose its ticks: use --force to rewrite it`);
  }
  const release = await collectRelease({ root, gh, since, to, version: v, suggestions, now });
  if (!release.prs.length && !release.direct.length) throw new Error(`nothing was merged between ${since} and ${to}`);
  const text = renderChecklist(release);
  if (!dryRun) {
    mkdirSync(join(root, RELEASES_DIR, v), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, text);
    renameSync(tmp, file);
  }
  return { release, file: rel, text, written: !dryRun };
}
