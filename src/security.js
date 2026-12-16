// The security audit, with Cloudflare's security-audit skill (github.com/cloudflare/security-audit-skill,
// MIT, kept by Cloudflare). Sureship doesn't copy the skill: the person installs it, and this file
// only finds it, reads what it writes, and decides what blocks.
//
// On a pull request, the skill's diff review writes a result (its gate's `--json` file). Sureship
// checks that file against its own schema, turns it into the verdict's `securityAudit` section,
// and the check fails while a high or critical finding is open: one the skill's second check
// hasn't refuted or left unclear, as the skill's own gate decides. A person accepts an open
// finding with a reason in a review: a line `Sureship-Accept S1-3fa9c2: <reason>`.
//
// Before a release, `sureship audit` records a summary of a full audit beside the QA checklist.

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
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
  '~/.claude/skills/security-audit (or a folder you name with SURESHIP_SECURITY_AUDIT_DIR), then start a new session';

/**
 * Where the skill is installed: $SURESHIP_SECURITY_AUDIT_DIR or ~/.claude/skills. Never the
 * project's own .claude/skills: review runs on the pull request's checkout, so a pull request
 * could put its own copy there and choose what audits it. Returns { installed, dir, looked }.
 */
export function findSkill({ env = process.env, home = env.HOME || homedir() } = {}) {
  const looked = [];
  if (env.SURESHIP_SECURITY_AUDIT_DIR) looked.push(resolve(env.SURESHIP_SECURITY_AUDIT_DIR));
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
          blocking: { type: 'boolean' },
          check: {
            type: ['object', 'null'],
            required: ['verdict'],
            // the gate writes severity null when the second check gave none, and adds `evidence`
            properties: { verdict: { type: 'string', enum: CHECKS }, severity: { type: ['string', 'null'], enum: [...SEVERITIES, null] }, reason: { type: ['string', 'null'], maxLength: 2000 } },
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
    // S<n>-<6 hex>: its place in this review and a fingerprint of its file, line, category, title
    // and severity. An acceptance names the fingerprint, so it never moves to another finding
    id: { type: 'string', pattern: '^S\\d{1,3}-[0-9a-f]{6}$' },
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
    moreOpen: { type: 'integer', min: 0 },
    moreMaybeOpen: { type: 'boolean' },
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
  const all = result.findings.map((f) => {
    const severity = f.check?.severity && f.check.verdict === 'confirmed' ? f.check.severity : f.severity;
    const out = {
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
  // open findings first, so the cut to MAX_FINDINGS never drops one that blocks
  const ordered = [...all.filter(isOpen), ...all.filter((f) => !isOpen(f))];
  const findings = ordered.slice(0, MAX_FINDINGS).map((f, i) => ({ id: `S${i + 1}-${findingPrint(f)}`, ...f }));
  const cut = ordered.slice(MAX_FINDINGS);
  const moreOpen = cut.filter(isOpen).length;
  // the gate's own cut: it sorts blocking findings first, then by severity, and drops the rest past
  // its limit. Those can be open by Sureship's rule unless the last one it kept doesn't block and
  // is below high: then every dropped one is too, whatever --fail-on the gate ran with.
  const last = result.findings[result.findings.length - 1];
  const moreMaybeOpen = (result.dropped || 0) > 0 && !(last && last.blocking === false && rank(SEVERITIES, last.severity) < rank(SEVERITIES, 'high'));
  const more = cut.length + (result.dropped || 0);
  // no coverage in the result means the gate had no --meta, so it can't say it read everything
  const section = { tool: TOOL, status: 'ran', complete: result.summary.coverage ? result.summary.coverage.complete !== false : false, findings };
  if (more) section.more = more;
  if (moreOpen) section.moreOpen = moreOpen;
  if (moreMaybeOpen) section.moreMaybeOpen = true;
  const notReviewed = (result.not_reviewed || []).slice(0, 20).map((s) => clean(s, 400));
  if (notReviewed.length) section.notReviewed = notReviewed;
  return section;
}

/** A short fingerprint of a finding: file, line, category, title and severity. */
export function findingPrint(f) {
  return createHash('sha256').update(`${f.file}\n${f.line}\n${f.category || ''}\n${String(f.title).toLowerCase()}\n${f.severity}`).digest('hex').slice(0, 6);
}

/** The fingerprint part of a finding's id (S1-3fa9c2 -> 3fa9c2): what an acceptance names. */
export const printOf = (id) => String(id).split('-')[1] || '';

/** The skill had nothing to review (its packet builder exits 10: only docs, tests, lockfiles...). */
export const nothingToReview = (reason) => ({ tool: TOOL, status: 'nothing-to-review', reason: clean(reason || 'the change holds nothing the skill reviews', 500), findings: [] });

export const ACCEPT_RE = /^[ \t>*-]*sureship-accept[ \t]+(S\d{1,3}(?:-[0-9a-f]{6})?)[ \t]*:[ \t]*(\S.*)$/gim;
const COUNTED = new Set(['APPROVED', 'COMMENTED']);

/**
 * The open findings people accepted: `Sureship-Accept S1-3fa9c2: <reason>` in a review on the head
 * commit by someone who can write to the repo, who isn't the pull request's author or a bot. A
 * dismissed review doesn't count.
 * Only approving and commenting reviews count. Returns Map fingerprint -> { by, reason, id } (the
 * first acceptance of each), and the lines that didn't count.
 */
export function acceptances(reviews, pr) {
  const accepted = new Map();
  const ignored = [];
  for (const r of reviews) {
    const body = String(r.body || '');
    for (const m of body.matchAll(ACCEPT_RE)) {
      const [, raw, reason] = m;
      const id = `S${raw.slice(1).toLowerCase()}`;
      const why =
        !/-/.test(id) ? `it gives no fingerprint: name the finding by its whole id, like ${id}-3fa9c2, from the review` :
        r.state && !COUNTED.has(r.state) ? `the review is ${String(r.state).toLowerCase().replace(/_/g, ' ')}, and only an approving or commenting review counts` :
        r.commitId !== pr.headSha ? `it is on an older commit` :
        r.userType === 'Bot' ? `it is from a bot` :
        r.login === pr.author ? `it is from the pull request's author` :
        r.writer !== true ? `${r.login} can't write to the repo${r.writerError ? ' (their access couldn\'t be checked)' : ''}` :
        null;
      if (why) ignored.push(`${r.login || 'someone'}'s acceptance of ${id} doesn't count: ${why}`);
      else if (!accepted.has(printOf(id))) accepted.set(printOf(id), { by: r.login, reason: clean(reason, 500), id });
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
    const ok = accepted.get(printOf(f.id));
    const what = `security finding ${f.id} (${f.severity}, ${f.check === 'confirmed' ? 'confirmed' : 'not checked a second time'}): ${f.title} at ${f.file}:${f.line}`;
    if (ok) notes.push(`${what} was accepted by ${ok.by}: ${ok.reason}`);
    else problems.push(`${what} is open: fix it, or a teammate accepts it with a line "Sureship-Accept ${f.id}: <reason>" in a review of this commit`);
  }
  const rest = (section.findings || []).filter((f) => !isOpen(f)).length;
  if (rest) notes.push(`security audit: ${rest} other finding${rest === 1 ? '' : 's'} (medium, low, refuted or unclear) listed in the review; they don't block`);
  if (section.moreMaybeOpen) problems.push(`the skill's gate left out findings past its limit, and some may be open high or critical ones: split the pull request`);
  if (section.moreOpen) problems.push(`the security audit has ${section.moreOpen} more open high or critical finding${section.moreOpen === 1 ? '' : 's'} than the review can carry: split the pull request`);
  else if (section.more && !section.moreMaybeOpen) {
    const msg = `the security audit has ${section.more} more finding${section.more === 1 ? '' : 's'} than the review can carry`;
    if (mode === 'require') problems.push(`${msg}: split the pull request`);
    else notes.push(`${msg}; none of them is high or critical and open`);
  }
  if (section.complete === false) {
    const msg = "the security audit didn't read every changed line, or can't say it did (give the gate --meta)";
    if (mode === 'require') problems.push(`${msg}: split the pull request, or raise the skill's --max-diff-bytes`);
    else notes.push(msg);
  }
  return { problems, notes };
}
