// `sureship audit <final.json>` records a full security audit before a release, beside the QA
// checklist: .sureship/releases/<version>/audit.json. The audit itself is Cloudflare's
// security-audit skill (unit review mode, incremental with --baseline and --stale-only); its
// final report (final.json) is what this reads. The record holds counts, ids and the commit,
// never the findings' text or places, because Cloudflare says to keep the report private.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { validate, assertValid } from '../schema.js';
import { RELEASES_DIR, resolveVersion, VERSION_PATTERN } from './qa.js';
import { SEVERITIES, TOOL, isOpen } from '../security.js';
import { tryGit } from '../git.js';

export const AUDIT_FILE = 'audit.json';
const SHA = '^[0-9a-f]{40}$';

/** The part of the skill's final.json (unit-review/final-report.cjs) that Sureship reads. */
export const fullAuditSchema = {
  type: 'object',
  required: ['findings', 'commit'],
  properties: {
    status: { type: 'string' },
    commit: { type: ['string', 'null'] },
    skill_version: { type: ['string', 'null'] },
    coverage: { type: 'object', properties: { units_reviewed: { type: 'integer', min: 0 }, units_total: { type: 'integer', min: 0 }, runs: { type: 'array' } } },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'severity', 'confidence'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 80 },
          severity: { type: 'string', enum: SEVERITIES },
          confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
          // final-report.cjs writes check: null for a finding with no second check, and its severity can be null
          check: { type: ['object', 'null'], required: ['verdict'], properties: { verdict: { type: 'string', enum: ['confirmed', 'refuted', 'unclear'] }, severity: { type: ['string', 'null'], enum: [...SEVERITIES, null] } } },
        },
      },
    },
    refuted: { type: 'array' },
    gaps: { type: 'array' },
  },
};

const count = { type: 'integer', min: 0 };

/** .sureship/releases/<version>/audit.json */
export const auditRecordSchema = {
  type: 'object',
  required: ['schema', 'version', 'recordedAt', 'tool', 'commit', 'head', 'incremental', 'complete', 'counts', 'open', 'refuted', 'gaps'],
  additionalProperties: false,
  properties: {
    schema: { type: 'string', enum: ['sureship/audit@1'] },
    version: { type: 'string', pattern: VERSION_PATTERN },
    recordedAt: { type: 'string' },
    tool: { type: 'string', enum: [TOOL] },
    skillVersion: { type: ['string', 'null'] },
    commit: { type: ['string', 'null'] },
    head: { type: ['string', 'null'] },
    incremental: { type: 'boolean' },
    baselineDigest: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
    complete: { type: 'boolean' },
    units: { type: 'object', required: ['reviewed', 'total'], additionalProperties: false, properties: { reviewed: count, total: count } },
    counts: { type: 'object', required: SEVERITIES, additionalProperties: false, properties: Object.fromEntries(SEVERITIES.map((s) => [s, count])) },
    open: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'severity', 'check'],
        additionalProperties: false,
        properties: { id: { type: 'string', maxLength: 80 }, severity: { type: 'string', enum: SEVERITIES }, check: { type: 'string', enum: ['confirmed', 'unchecked'] } },
      },
    },
    refuted: count,
    gaps: count,
  },
};

/** Units reviewed: one run's coverage, or for a merged report the most any run reviewed. */
function unitsOf(c) {
  if (!c || typeof c !== 'object') return null;
  const n = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  if (Array.isArray(c.runs)) {
    if (!c.runs.length) return null;
    return { reviewed: Math.max(...c.runs.map((r) => n(r?.units_reviewed))), total: Math.max(...c.runs.map((r) => n(r?.units_total))) };
  }
  return { reviewed: n(c.units_reviewed), total: n(c.units_total) };
}

/** The audit record for a final.json. Throws when it isn't the skill's final report. */
export function auditRecord(report, { version, head = null, baseline = null, now = new Date() }) {
  const errors = validate(report, fullAuditSchema);
  if (errors.length) throw new Error(`this is not the final report of a full audit with Cloudflare's skill (final.json from unit-review/final-report.cjs):\n  - ${errors.slice(0, 10).join('\n  - ')}`);
  if (report.commit != null && !new RegExp(SHA).test(report.commit)) throw new Error(`final.json names commit "${String(report.commit).slice(0, 60)}", which isn't a full commit id`);
  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  const open = [];
  for (const f of report.findings) {
    const severity = f.check?.verdict === 'confirmed' && f.check.severity ? f.check.severity : f.severity;
    counts[severity] += 1;
    const check = f.check ? f.check.verdict : 'unchecked';
    if (isOpen({ severity, confidence: f.confidence, check })) open.push({ id: String(f.id).slice(0, 80), severity, check });
  }
  const gaps = Array.isArray(report.gaps) ? report.gaps.length : 0;
  const record = {
    schema: 'sureship/audit@1',
    version,
    recordedAt: now.toISOString(),
    tool: TOOL,
    skillVersion: typeof report.skill_version === 'string' ? report.skill_version.slice(0, 60) : null,
    commit: report.commit ?? null,
    head,
    incremental: baseline != null,
    ...(baseline != null ? { baselineDigest: `sha256:${createHash('sha256').update(baseline).digest('hex')}` } : {}),
    complete: report.status === 'complete' && gaps === 0,
    ...(unitsOf(report.coverage) ? { units: unitsOf(report.coverage) } : {}),
    counts,
    open,
    refuted: Array.isArray(report.refuted) ? report.refuted.length : 0,
    gaps,
  };
  return assertValid(record, auditRecordSchema, AUDIT_FILE);
}

/** The whole command: read final.json, write .sureship/releases/<version>/audit.json. */
export function runAudit({ root, report: reportFile, version, baseline: baselineFile, force = false, now = new Date() }) {
  if (!reportFile || reportFile === true) throw new Error('give the final report of the audit: `sureship audit <final.json>` (the skill writes it with unit-review/final-report.cjs)');
  if (baselineFile === true) throw new Error('--baseline needs the baseline.json the audit started from');
  let v;
  try {
    v = resolveVersion(root, null, version);
  } catch (e) {
    throw new Error(version == null ? 'give the version this audit is for: `sureship audit <final.json> --version 1.4.0`' : e.message);
  }
  let report;
  try {
    report = JSON.parse(readFileSync(reportFile, 'utf8'));
  } catch (e) {
    throw new Error(`can't read ${reportFile}: ${e.message}`);
  }
  let baseline = null;
  if (baselineFile) {
    try {
      baseline = readFileSync(baselineFile);
    } catch (e) {
      throw new Error(`can't read the baseline ${baselineFile}: ${e.message}`);
    }
  }
  const head = tryGit(['rev-parse', 'HEAD'], root);
  const record = auditRecord(report, { version: v, head, baseline, now });
  const dir = join(root, RELEASES_DIR, v);
  const rel = `${RELEASES_DIR}/${v}/${AUDIT_FILE}`;
  if (existsSync(join(dir, AUDIT_FILE)) && !force) throw new Error(`${rel} is already there: give --force to record this audit in its place`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, AUDIT_FILE), JSON.stringify(record, null, 2) + '\n');
  return { file: rel, record };
}

/** One paragraph for the terminal. */
export function renderAudit({ file, record: r }) {
  const lines = [`sureship audit: recorded the audit for ${r.version} in ${file}.`];
  const c = r.counts;
  lines.push(`  ${c.critical} critical, ${c.high} high, ${c.medium} medium, ${c.low} low; ${r.refuted} refuted. ${r.incremental ? 'Incremental, from a baseline.' : 'A whole audit, with no baseline.'}`);
  if (r.open.length) lines.push(`  ${r.open.length} high or critical finding${r.open.length === 1 ? ' is' : 's are'} open: ${r.open.map((o) => o.id).join(', ')}. Fix them, or a person decides before the release.`);
  if (!r.complete) lines.push(`  The audit is incomplete (${r.gaps} gap${r.gaps === 1 ? '' : 's'} in its report): read its Gaps before you rely on it.`);
  if (r.commit && r.head && r.commit !== r.head) lines.push(`  The audit read commit ${r.commit.slice(0, 7)}, and this checkout is at ${r.head.slice(0, 7)}.`);
  lines.push('  The record holds counts and ids only; keep the report and the baseline private, as Cloudflare says.');
  return lines.join('\n');
}
