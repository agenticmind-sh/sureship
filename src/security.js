// The security audit, with Cloudflare's security-audit skill (github.com/cloudflare/security-audit-skill,
// MIT, kept by Cloudflare). Sureship doesn't copy the skill: the person installs it, and this file
// only finds it, reads what it writes, and decides what blocks.
//
// On a pull request, the skill's diff review writes a result (its gate's `--json` file). Sureship
// checks that file against its own schema, turns it into the verdict's `securityAudit` section,
// and the check fails while a high or critical finding is open: one the skill's second check
// hasn't refuted or left unclear, as the skill's own gate decides. A person accepts an open
// finding with a reason in a review: a line `Sureship-Accept S1: <reason>`.
//
// Before a release, `sureship audit` records a summary of a full audit beside the QA checklist.

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const SKILL = 'security-audit';
export const SKILL_REPO = 'https://github.com/cloudflare/security-audit-skill';
export const TOOL = 'cloudflare/security-audit';
export const AUDIT_MODES = ['off', 'advise', 'require'];
export const SEVERITIES = ['low', 'medium', 'high', 'critical'];
const CONFIDENCES = ['low', 'medium', 'high'];
const CHECKS = ['confirmed', 'refuted', 'unclear'];
/** The most findings a verdict carries; the skill's report shows at most 30. */
export const MAX_FINDINGS = 30;

/** How to install the skill, for an error or doctor. */
export const INSTALL_HINT =
  `install Cloudflare's security-audit skill from ${SKILL_REPO}: clone it, copy skills/security-audit into ` +
  '~/.claude/skills/security-audit (or .claude/skills/security-audit in the project), then start a new session';

/**
 * Where the skill is installed: $SURESHIP_SECURITY_AUDIT_DIR, the project's .claude/skills, or
 * ~/.claude/skills. Returns { installed, dir, looked } (looked: every folder tried).
 */
export function findSkill({ root, env = process.env, home = env.HOME || homedir() } = {}) {
  const looked = [];
  if (env.SURESHIP_SECURITY_AUDIT_DIR) looked.push(resolve(env.SURESHIP_SECURITY_AUDIT_DIR));
  if (root) looked.push(join(root, '.claude', 'skills', SKILL));
  if (home) looked.push(join(home, '.claude', 'skills', SKILL));
  for (const dir of looked) {
    const has = (rel) => {
      try {
        return statSync(join(dir, rel)).isFile();
      } catch {
        return false;
      }
    };
    if (has('SKILL.md') && has(join('diff-review', 'gate.cjs')) && has(join('diff-review', 'build-packet.cjs'))) return { installed: true, dir, looked };
  }
  return { installed: false, dir: null, looked };
}

const text = (max) => ({ type: 'string', maxLength: max });

/**
 * The part of the skill's diff-review result (`gate.cjs --json`) that Sureship reads. Fields it
 * doesn't name may be there; the named ones must have these shapes.
 */
export const diffAuditSchema = {
  type: 'object',
  required: ['findings', 'summary'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['title', 'severity', 'confidence', 'file', 'line'],
        properties: {
          title: text(400),
          severity: { type: 'string', enum: SEVERITIES },
          confidence: { type: 'string', enum: CONFIDENCES },
          file: text(400),
          line: { type: 'integer', min: 1 },
          category: text(100),
          cwe: text(20),
          impact: text(4000),
          fix: text(4000),
          location: { type: 'string' },
          in_diff: { type: 'string' },
          check: {
            type: 'object',
            required: ['verdict'],
            properties: { verdict: { type: 'string', enum: CHECKS }, severity: { type: 'string', enum: SEVERITIES }, reason: text(2000) },
          },
        },
      },
    },
    hidden: { type: 'array' },
    dropped: { type: 'integer', min: 0 },
    not_reviewed: { type: 'array', items: { type: 'string' } },
    summary: {
      type: 'object',
      required: ['blocking'],
      properties: {
        blocking: { type: 'integer', min: 0 },
        coverage: { type: 'object', properties: { complete: { type: 'boolean' } } },
      },
    },
  },
};

/** One finding in the verdict's securityAudit section. */
export const securityFindingSchema = {
  type: 'object',
  required: ['id', 'title', 'severity', 'confidence', 'check', 'file', 'line'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', pattern: '^S\\d{1,3}$' },
    title: { type: 'string', minLength: 1, maxLength: 400 },
    severity: { type: 'string', enum: SEVERITIES },
    confidence: { type: 'string', enum: CONFIDENCES },
    check: { type: 'string', enum: [...CHECKS, 'unchecked'] },
    file: { type: 'string', maxLength: 400 },
    line: { type: 'integer', min: 1 },
    category: { type: 'string', maxLength: 100 },
    impact: { type: 'string', maxLength: 4000 },
    fix: { type: 'string', maxLength: 4000 },
    checkReason: { type: 'string', maxLength: 2000 },
    missingAtHead: { type: 'boolean' },
    accepted: {
      type: 'object',
      required: ['by', 'reason'],
      additionalProperties: false,
      properties: { by: { type: 'string', minLength: 1 }, reason: { type: 'string', minLength: 1, maxLength: 500 } },
    },
  },
};

/** The verdict's securityAudit section. */
export const securityAuditSchema = {
  type: 'object',
  required: ['tool', 'status'],
  additionalProperties: false,
  properties: {
    tool: { type: 'string', enum: [TOOL] },
    status: { type: 'string', enum: ['ran', 'nothing-to-review', 'not-run'] },
    reason: { type: 'string', maxLength: 500 },
    complete: { type: 'boolean' },
    more: { type: 'integer', min: 0 },
    notReviewed: { type: 'array', items: { type: 'string', maxLength: 400 } },
    findings: { type: 'array', items: securityFindingSchema },
  },
};

const rank = (list, v) => list.indexOf(v);

/** The severity a finding has: the second check's, when it gave one. */
const severityOf = (f) => f.checkSeverity || f.severity;

/**
 * Whether a finding blocks until a person accepts it: high or critical, with at least medium
 * confidence, at a place the head has, and not refuted or left unclear by the second check. This
 * is the skill's own gate at its defaults, decided again here so a looser run can't lower it.
 */
export function isOpen(f) {
  if (rank(SEVERITIES, f.severity) < rank(SEVERITIES, 'high')) return false;
  if (rank(CONFIDENCES, f.confidence) < rank(CONFIDENCES, 'medium')) return false;
  if (f.missingAtHead) return false;
  return f.check === 'confirmed' || f.check === 'unchecked';
}

const clean = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * The verdict's securityAudit section from the skill's diff-review result. Throws when the
 * result doesn't match diffAuditSchema.
 */
export function fromDiffAudit(result, { validate }) {
  const errors = validate(result, diffAuditSchema);
  if (errors.length) throw new Error(`the security audit result is not the skill's diff-review result (gate.cjs --json):\n  - ${errors.slice(0, 10).join('\n  - ')}`);
  const findings = result.findings.slice(0, MAX_FINDINGS).map((f, i) => {
    const severity = f.check?.severity && f.check.verdict === 'confirmed' ? f.check.severity : f.severity;
    const out = {
      id: `S${i + 1}`,
      title: clean(f.title, 400) || 'untitled',
      severity,
      confidence: f.confidence,
      check: f.check ? f.check.verdict : 'unchecked',
      file: clean(f.file, 400),
      line: f.line,
    };
    if (f.category) out.category = clean(f.category, 100);
    if (f.impact) out.impact = clean(f.impact, 4000);
    if (f.fix) out.fix = clean(f.fix, 4000);
    if (f.check?.reason) out.checkReason = clean(f.check.reason, 2000);
    if (f.location === 'no-such-file' || f.location === 'line-out-of-range') out.missingAtHead = true;
    return out;
  });
  const more = Math.max(0, result.findings.length - MAX_FINDINGS) + (result.dropped || 0);
  const section = { tool: TOOL, status: 'ran', complete: result.summary.coverage?.complete !== false, findings };
  if (more) section.more = more;
  const notReviewed = (result.not_reviewed || []).slice(0, 20).map((s) => clean(s, 400));
  if (notReviewed.length) section.notReviewed = notReviewed;
  return section;
}

/** The skill had nothing to review (its packet builder exits 10: only docs, tests, lockfiles...). */
export const nothingToReview = (reason) => ({ tool: TOOL, status: 'nothing-to-review', reason: clean(reason || 'the change holds nothing the skill reviews', 500), findings: [] });

export const ACCEPT_RE = /^[ \t>*-]*sureship-accept[ \t]+(S\d{1,3})[ \t]*:[ \t]*(\S.*)$/gim;

/**
 * The open findings people accepted: `Sureship-Accept S1: <reason>` in a review on the head
 * commit by someone who can write to the repo, who isn't the pull request's author or a bot.
 * Returns Map id -> { by, reason } (the first acceptance of each id), and the lines that didn't count.
 */
export function acceptances(reviews, pr) {
  const accepted = new Map();
  const ignored = [];
  for (const r of reviews) {
    const body = String(r.body || '');
    for (const m of body.matchAll(ACCEPT_RE)) {
      const [, id, reason] = m;
      const why =
        r.commitId !== pr.headSha ? `it is on an older commit` :
        r.userType === 'Bot' ? `it is from a bot` :
        r.login === pr.author ? `it is from the pull request's author` :
        r.writer !== true ? `${r.login} can't write to the repo${r.writerError ? ' (their access couldn\'t be checked)' : ''}` :
        null;
      if (why) ignored.push(`${r.login || 'someone'}'s acceptance of ${id.toUpperCase()} doesn't count: ${why}`);
      else if (!accepted.has(id.toUpperCase())) accepted.set(id.toUpperCase(), { by: r.login, reason: clean(reason, 500) });
    }
  }
  return { accepted, ignored };
}

/** Whether a review carries an acceptance line (so its author's write access is looked up). */
export const hasAcceptance = (r) => new RegExp(ACCEPT_RE.source, 'im').test(String(r.body || ''));

/**
 * What the security audit means for the gate. mode is review.securityAudit.
 * Returns { problems, notes }.
 */
export function auditProblems(mode, section, accepted = new Map()) {
  const problems = [];
  const notes = [];
  if (mode === 'off') return { problems, notes };
  if (!section || section.status === 'not-run') {
    const why = section?.reason ? `: ${section.reason}` : '';
    if (mode === 'require') problems.push(`the review has no security audit, and this repo requires one${why}. To run it, ${INSTALL_HINT}, and review again`);
    else notes.push(`no security audit with Cloudflare's skill${why}`);
    return { problems, notes };
  }
  if (section.status === 'nothing-to-review') {
    notes.push(`security audit: ${section.reason || 'nothing to review'}`);
    return { problems, notes };
  }
  for (const f of section.findings || []) {
    if (!isOpen(f)) continue;
    const ok = accepted.get(f.id);
    const what = `security finding ${f.id} (${f.severity}, ${f.check === 'confirmed' ? 'confirmed' : 'not checked a second time'}): ${f.title} at ${f.file}:${f.line}`;
    if (ok) notes.push(`${what} was accepted by ${ok.by}: ${ok.reason}`);
    else problems.push(`${what} is open: fix it, or a teammate accepts it with a line "Sureship-Accept ${f.id}: <reason>" in a review of this commit`);
  }
  const rest = (section.findings || []).filter((f) => !isOpen(f)).length;
  if (rest) notes.push(`security audit: ${rest} other finding${rest === 1 ? '' : 's'} (medium, low, refuted or unclear) listed in the review; they don't block`);
  if (section.more) problems.push(`the security audit has ${section.more} more finding${section.more === 1 ? '' : 's'} than the review can carry: split the pull request`);
  if (section.complete === false) {
    const msg = "the security audit didn't read every changed line";
    if (mode === 'require') problems.push(`${msg}: split the pull request, or raise the skill's --max-diff-bytes`);
    else notes.push(msg);
  }
  return { problems, notes };
}
