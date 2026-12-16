// The verdict is the review's result for one exact commit. It is posted on the pull request
// as a comment: a readable review on top, and the same verdict as JSON underneath so the
// GitHub check and the merge command can verify it. Only verdicts signed with a reviewer key
// listed in the base branch's settings count, whoever posted the comment (see signing.js).

import { validate, SchemaError } from './schema.js';
import { evidenceEntrySchema } from './evidence.js';
import { VERDICT_MARKER } from './config.js';
import { verifyVerdict } from './signing.js';
import { securityAuditSchema, isOpen } from './security.js';

export const SEVERITIES = Object.freeze(['blocker', 'major', 'minor', 'nit']);
const SHA = '^[0-9a-f]{40}$';

const findingSchema = {
  type: 'object',
  required: ['severity', 'title', 'file', 'line'],
  properties: {
    id: { type: 'string' },
    severity: { type: 'string', enum: SEVERITIES },
    title: { type: 'string', minLength: 3 },
    file: { type: 'string', minLength: 1 },
    line: { type: 'integer', min: 1 },
    problem: { type: 'string' },
    repro: { type: 'string' },
    fix: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
  },
};

export const verdictSchema = {
  type: 'object',
  required: ['schema', 'pr', 'headSha', 'decision', 'summary', 'securityPass', 'findings', 'reviewer'],
  properties: {
    schema: { type: 'string', enum: ['sureship/verdict@1'] },
    pr: { type: 'integer', min: 1 },
    headSha: { type: 'string', pattern: SHA },
    baseRef: { type: 'string' },
    decision: { type: 'string', enum: ['ship', 'changes'] },
    summary: { type: 'string', minLength: 10 },
    risk: { type: 'string', enum: ['low', 'medium', 'high'] },
    round: { type: 'integer', min: 1 },
    securityPass: {
      type: 'object',
      required: ['status'],
      properties: {
        status: { type: 'string', enum: ['ran', 'not-applicable', 'skipped'] },
        note: { type: 'string' },
      },
    },
    findings: { type: 'array', items: findingSchema },
    securityAudit: securityAuditSchema,
    verified: { type: 'array', items: { type: 'string' } },
    verification: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'result'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', pattern: '^V\\d{1,4}$' },
          result: { type: 'string', enum: ['pass', 'fail'] },
          note: { type: 'string', maxLength: 2000 },
        },
      },
    },
    evidence: { type: 'array', items: evidenceEntrySchema },
    reviewer: {
      type: 'object',
      required: ['kind'],
      properties: {
        kind: { type: 'string', enum: ['agent', 'human'] },
        name: { type: 'string' },
        model: { type: 'string' },
        freshContext: { type: 'boolean' },
      },
    },
    createdAt: { type: 'string' },
    signature: {
      type: 'object',
      required: ['alg', 'keyId', 'value'],
      additionalProperties: false,
      properties: {
        alg: { type: 'string' },
        keyId: { type: 'string', pattern: '^[0-9a-f]{16}$' },
        value: { type: 'string', minLength: 1 },
      },
    },
  },
};

export function countFindings(findings = []) {
  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  for (const f of findings) counts[f.severity] += 1;
  return counts;
}

/** Schema errors plus the rules that make a verdict honest. Returns a list of problems. */
export function checkVerdict(v) {
  const errors = validate(v, verdictSchema);
  if (errors.length) return errors;
  const counts = countFindings(v.findings);
  if (v.decision === 'ship' && (counts.blocker > 0 || counts.major > 0)) {
    errors.push(`decision is "ship" but there are ${counts.blocker} blocker(s) and ${counts.major} major finding(s)`);
  }
  v.findings.forEach((f, i) => {
    if ((f.severity === 'blocker' || f.severity === 'major') && !(f.repro && f.repro.trim())) {
      errors.push(`findings[${i}] (${f.severity}) needs "repro": how to see the problem`);
    }
  });
  const ids = new Set();
  for (const [i, r] of (v.verification || []).entries()) {
    if (ids.has(r.id)) errors.push(`verification[${i}]: ${r.id} has more than one result`);
    ids.add(r.id);
    if (r.result === 'fail' && !(r.note && r.note.trim())) errors.push(`verification[${i}] (${r.id}) failed: say in "note" what was found`);
  }
  const sids = new Set();
  for (const [i, f] of (v.securityAudit?.findings || []).entries()) {
    if (sids.has(f.id)) errors.push(`securityAudit.findings[${i}]: ${f.id} is there more than once`);
    sids.add(f.id);
  }
  const failed = (v.verification || []).filter((r) => r.result === 'fail').map((r) => r.id);
  if (v.decision === 'ship' && failed.length) errors.push(`decision is "ship" but verification ${failed.join(', ')} failed`);
  for (const e of v.evidence || []) {
    if (!v.headSha.startsWith(e.sha) && e.sha !== v.headSha) {
      errors.push(`evidence for gate "${e.gate}" was recorded on ${e.sha}, not on the reviewed commit`);
    }
  }
  return errors;
}

export function assertVerdict(v) {
  const errors = checkVerdict(v);
  if (errors.length) throw new SchemaError('verdict', errors);
  return v;
}

// ---- the comment ---------------------------------------------------------------

const DATA_MARK = '<!-- sureship:data -->';

export function markerLine(v) {
  return `<!-- ${VERDICT_MARKER} v1 head=${v.headSha} pr=${v.pr} -->`;
}

const ICON = { blocker: '🔴', major: '🟠', minor: '🟡', nit: '⚪' };
const GATE_ICON = { pass: '✅ pass', flaky: '⚠️ passed on retry', fail: '❌ fail', timeout: '⏱️ timed out', 'not-needed': '➖ not needed' };

function fmtFinding(f, i) {
  const id = f.id || `${f.severity[0].toUpperCase()}${i + 1}`;
  const lines = [`#### ${ICON[f.severity]} ${id}. ${f.title}`, `\`${f.file}:${f.line}\``];
  if (f.problem) lines.push(`**What's wrong:** ${f.problem}`);
  if (f.repro) lines.push(`**How to see it:** ${f.repro}`);
  if (f.fix) lines.push(`**Fix:** ${f.fix}`);
  return lines.join('\n');
}

/** The full comment body: readable review plus machine-readable data. */
const cell = (t) => String(t ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');

/** The security audit's part of the comment. */
function renderAudit(a) {
  const out = ["### 🛡️ Security audit (Cloudflare's security-audit skill)"];
  if (a.status !== 'ran') return [...out, `${a.status}${a.reason ? `: ${a.reason}` : ''}`];
  const list = a.findings || [];
  out.push(list.length ? `${list.length} finding${list.length === 1 ? '' : 's'}, ${list.filter(isOpen).length} open high or critical` : 'no findings');
  if (a.complete === false) out.push('', "The audit didn't read every changed line, or couldn't say it did.");
  if (list.length) {
    out.push('', '| Id | Severity | Second check | Where | Finding |', '|---|---|---|---|---|');
    for (const f of list) {
      const state = f.accepted ? `accepted by ${f.accepted.by}: ${f.accepted.reason}` : f.check;
      out.push(`| ${f.id} | ${f.severity} (${f.confidence} confidence) | ${cell(state)} | \`${cell(f.file)}:${f.line}\` | ${cell(f.title)} |`);
    }
  }
  if (a.more) out.push('', `${a.more} more finding${a.more === 1 ? '' : 's'} didn't fit in this review${a.moreOpen ? `, ${a.moreOpen} of them open high or critical` : ''}${a.moreMaybeOpen ? ', and some the skill left out may be open' : ''}.`);
  return out;
}

export function renderComment(v, { skip } = {}) {
  const c = countFindings(v.findings);
  const head = v.decision === 'ship' ? '✅ Ready to ship' : '❌ Changes needed';
  const out = [
    markerLine(v),
    `## Sureship review: ${head}`,
    '',
    `**Commit:** \`${v.headSha.slice(0, 7)}\` · **Risk:** ${v.risk || 'not set'} · **Round:** ${v.round || 1} · ` +
      `${c.blocker} blocker, ${c.major} major, ${c.minor} minor, ${c.nit} nit`,
    '',
    v.summary,
  ];
  if (skip) out.push('', `> ⏭️ **Sureship check skipped on this pull request.** Reason given: ${skip}`);
  for (const sev of SEVERITIES) {
    const list = v.findings.filter((f) => f.severity === sev);
    if (!list.length) continue;
    out.push('', `### ${ICON[sev]} ${sev[0].toUpperCase() + sev.slice(1)}`);
    list.forEach((f, i) => out.push('', fmtFinding(f, i)));
  }
  out.push('', '### 🔐 Security pass', `${v.securityPass.status}${v.securityPass.note ? `: ${v.securityPass.note}` : ''}`);
  if (v.securityAudit) out.push('', ...renderAudit(v.securityAudit));
  if (v.verification?.length) {
    out.push('', '### 📋 Verification against the spec', '', '| Row | Result | What was found |', '|---|---|---|');
    for (const r of v.verification) out.push(`| ${r.id} | ${r.result === 'pass' ? '✅ pass' : '❌ fail'} | ${String(r.note ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')} |`);
  }
  if (v.verified?.length) {
    out.push('', '### Checked and sound');
    for (const s of v.verified) out.push(`- ${s}`);
  }
  if (v.evidence?.length) {
    out.push('', '### 🧪 Gates on this commit', '', '| Gate | Result | Time |', '|---|---|---|');
    for (const e of v.evidence) {
      const t = e.durationMs != null ? `${Math.round(e.durationMs / 1000)}s` : '';
      out.push(`| ${e.gate}${e.required ? '' : ' (optional)'} | ${GATE_ICON[e.status] || e.status} | ${t} |`);
    }
  }
  out.push(
    '',
    v.signature ? `<sub>🔏 Signed with reviewer key \`${v.signature.keyId}\`. Any change to this comment voids the signature.</sub>` : '<sub>⚠️ Not signed: the sureship/verdict check will not count this review.</sub>',
    '',
    '<details><summary>Verdict data (read by the sureship/verdict check)</summary>',
    '',
    DATA_MARK,
    '```json',
    JSON.stringify(v, null, 2),
    '```',
    '',
    '</details>',
    '',
    `<sub>Posted by Sureship. A new commit makes this review out of date.</sub>`,
  );
  return out.join('\n');
}

export function isVerdictComment(body) {
  return typeof body === 'string' && body.startsWith(`<!-- ${VERDICT_MARKER} v1 `);
}

/** Parse a comment body. Returns { verdict } or { error }. Never throws. */
export function parseComment(body) {
  if (!isVerdictComment(body)) return { error: 'not a Sureship verdict comment' };
  const first = body.split('\n', 1)[0];
  const m = first.match(/ head=([0-9a-f]{40}) pr=(\d+) -->$/);
  if (!m) return { error: 'verdict marker line is malformed' };
  const lines = body.split('\n');
  const at = lines.indexOf(DATA_MARK);
  if (at === -1 || lines[at + 1] !== '```json') return { error: 'verdict data block is missing' };
  const end = lines.indexOf('```', at + 2);
  if (end === -1) return { error: 'verdict data block is not closed' };
  let v;
  try {
    v = JSON.parse(lines.slice(at + 2, end).join('\n'));
  } catch (e) {
    return { error: `verdict data is not valid JSON: ${e.message}` };
  }
  if (v?.headSha !== m[1] || String(v?.pr) !== m[2]) return { error: 'verdict data does not match its marker line' };
  const errors = checkVerdict(v);
  if (errors.length) return { error: `verdict data is not valid: ${errors.join('; ')}` };
  return { verdict: v };
}

/**
 * From a pull request's comments, find the newest verdict that is well formed and signed
 * with one of the reviewer keys. Who posted the comment does not matter: anyone with write
 * access can post or edit a comment, but only the reviewer's private key can sign.
 * "Newest" goes by the signed createdAt time, so re-posting an old signed verdict can't
 * override a later one. Returns { verdict, comment, ignored: [reasons], rejected: count }.
 */
export function findVerdict(comments, { repo, keys }) {
  const ignored = [];
  let best = null;
  const at = (c, v) => Date.parse(v.createdAt || '') || Date.parse(c.updated_at || c.created_at) || 0;
  for (const c of comments.filter((x) => isVerdictComment(x.body))) {
    const login = c.user?.login || 'unknown';
    const parsed = parseComment(c.body);
    if (parsed.error) {
      ignored.push(`verdict comment by ${login} ignored: ${parsed.error}`);
      continue;
    }
    const check = verifyVerdict(parsed.verdict, repo, keys);
    if (!check.ok) {
      ignored.push(`verdict comment by ${login} ignored: ${check.reason}`);
      continue;
    }
    const t = at(c, parsed.verdict);
    if (!best || t > best.t) best = { verdict: parsed.verdict, comment: c, t };
  }
  return { verdict: best?.verdict || null, comment: best?.comment || null, ignored, rejected: ignored.length };
}

/**
 * Every verdict on the pull request that is well formed and signed with a reviewer key,
 * oldest first: one per review round. Returns { verdicts: [{ verdict, comment }], ignored }.
 */
export function findVerdicts(comments, { repo, keys }) {
  const ignored = [];
  const out = [];
  for (const c of comments.filter((x) => isVerdictComment(x.body))) {
    const login = c.user?.login || 'unknown';
    const parsed = parseComment(c.body);
    if (parsed.error) {
      ignored.push(`verdict comment by ${login} ignored: ${parsed.error}`);
      continue;
    }
    const check = verifyVerdict(parsed.verdict, repo, keys);
    if (!check.ok) {
      ignored.push(`verdict comment by ${login} ignored: ${check.reason}`);
      continue;
    }
    out.push({ verdict: parsed.verdict, comment: c, t: Date.parse(parsed.verdict.createdAt || '') || Date.parse(c.created_at) || 0 });
  }
  out.sort((a, b) => a.t - b.t);
  return { verdicts: out.map(({ verdict, comment }) => ({ verdict, comment })), ignored };
}
