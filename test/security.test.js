import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { evaluate } from '../src/gate.js';
import { fromDiffAudit, isOpen, acceptances, findSkill, findingPrint, printOf, diffAuditSchema, securityAuditSchema } from '../src/security.js';
import { withAudit, auditPlan, auditModeFor, submitReview } from '../src/commands/review.js';
import { runAudit, auditRecord, auditRecordSchema } from '../src/commands/audit.js';
import { renderComment, checkVerdict } from '../src/verdict.js';
import { validate } from '../src/schema.js';
import { runCheck } from '../src/commands/check.js';
import { config, verdict, pr, signed, comment, FakeGitHub, fakeSkill, SHA, SHA2, KEYS_SETTING } from './helpers.js';

/** A finding as the skill's gate writes it in its --json result. */
const cf = (over = {}) => ({ title: 'SQL built from the order id', severity: 'high', confidence: 'high', change: 'introduced', category: 'injection', file: 'src/orders.js', line: 12, impact: 'Reads every order.', fix: 'Use a bound parameter.', location: 'ok', in_diff: 'hunk', blocking: true, ...over });
const result = (findings, over = {}) => JSON.parse(JSON.stringify({ findings, not_reviewed: [], notes: '', known: [], dropped: 0, hidden: [], summary: { findings: findings.length, blocking: findings.filter((f) => f.blocking).length, coverage: { complete: true } }, ...over }));
const section = (findings, over) => fromDiffAudit(result(findings, over), { validate });

const facts = (over = {}) => ({ pr: pr(), files: ['src/date.js'], verdict: verdict(), ignored: [], reviews: [], ...over });
const teammate = (body, over = {}) => ({ login: 'sam', userType: 'User', state: 'COMMENTED', commitId: SHA, body, writer: true, ...over });

test('the skill\'s result becomes the verdict\'s security audit, and a result of another shape is refused', () => {
  const s = section([cf(), cf({ title: 'A log line', severity: 'low', confidence: 'medium', check: undefined }), cf({ title: 'Maybe SSRF', severity: 'critical', check: { verdict: 'refuted', reason: 'the host is a constant' } })]);
  assert.deepEqual(validate(s, securityAuditSchema), []);
  // open findings first, then the rest in the skill's order; each id carries a fingerprint
  assert.deepEqual(s.findings.map((f) => [f.id.split('-')[0], f.severity, f.check]), [['S1', 'high', 'unchecked'], ['S2', 'low', 'unchecked'], ['S3', 'critical', 'refuted']]);
  assert.ok(s.findings.every((f) => f.id === `${f.id.split('-')[0]}-${findingPrint(f)}`));
  assert.equal(s.findings[2].checkReason, 'the host is a constant');
  // as the gate writes it: a second check with no severity, its evidence, and check null
  const real = section([cf({ check: { verdict: 'confirmed', severity: null, reason: '', evidence: 'line 12' }, check_id: 'F1-abcdef', fingerprint: 'x' }), cf({ title: 'b', check: null })]);
  assert.deepEqual(real.findings.map((f) => [f.severity, f.check]), [['high', 'confirmed'], ['high', 'unchecked']]);
  // a place the head doesn't have
  assert.equal(section([cf({ location: 'no-such-file' })]).findings[0].missingAtHead, true);
  // no coverage in the result (the gate ran without --meta): not known to be complete
  assert.equal(fromDiffAudit({ ...result([]), summary: { blocking: 0 } }, { validate }).complete, false);
  assert.throws(() => fromDiffAudit({ findings: [{ title: 'x' }], summary: { blocking: 0 } }, { validate }), /not the skill's diff-review result .*findings\[0\]\.severity: is required/s);
  assert.throws(() => fromDiffAudit({ verdicts: [] }, { validate }), /\$\.findings: is required/);
  assert.ok(diffAuditSchema.required.includes('summary'));
  // the second check's own severity counts when it confirms
  assert.equal(section([cf({ check: { verdict: 'confirmed', severity: 'medium' } })]).findings[0].severity, 'medium');
});

test('open means high or critical, at least medium confidence, at a place the head has, and not refuted or unclear', () => {
  const f = (over) => ({ severity: 'high', confidence: 'medium', check: 'unchecked', ...over });
  assert.equal(isOpen(f()), true);
  assert.equal(isOpen(f({ severity: 'critical', check: 'confirmed' })), true);
  assert.equal(isOpen(f({ severity: 'medium' })), false);
  assert.equal(isOpen(f({ confidence: 'low' })), false);
  assert.equal(isOpen(f({ check: 'refuted' })), false);
  assert.equal(isOpen(f({ check: 'unclear' })), false);
  assert.equal(isOpen(f({ missingAtHead: true })), false);
});

test('a confirmed high finding fails the check; a teammate\'s acceptance passes it with the reason', () => {
  const audit = section([cf({ check: { verdict: 'confirmed', reason: 'the id comes from the URL' } }), cf({ title: 'Verbose error', severity: 'medium' })]);
  const v = verdict({ securityAudit: audit });
  const S1 = audit.findings[0].id;
  let r = evaluate(config(), facts({ verdict: v }));
  assert.equal(r.state, 'failure');
  assert.deepEqual(r.problems, [`security finding ${S1} (high, confirmed): SQL built from the order id at src/orders.js:12 is open: fix it, or a teammate accepts it with a line "Sureship-Accept ${S1}: <reason>" in a review of this commit`]);
  assert.ok(r.notes.some((n) => /1 other finding .* don't block/.test(n)));
  // accepted by someone who can write, on this commit
  r = evaluate(config(), facts({ verdict: v, reviews: [teammate(`Looked at it.\nSureship-Accept ${S1.toUpperCase()}: internal admin tool, ids are not secret`)] }));
  assert.equal(r.state, 'success', r.problems.join('\n'));
  assert.ok(r.notes.includes(`security finding ${S1} (high, confirmed): SQL built from the order id at src/orders.js:12 was accepted by sam: internal admin tool, ids are not secret`));
  // an acceptance names one finding by its fingerprint: run again with another finding first, and
  // it still accepts the same finding (now S2) and not the new S1
  const again = section([cf({ title: 'Path from the upload name', severity: 'critical' }), cf({ check: { verdict: 'confirmed' } })]);
  assert.equal(again.findings[1].id, `S2-${printOf(S1)}`);
  r = evaluate(config(), facts({ verdict: verdict({ securityAudit: again }), reviews: [teammate(`Sureship-Accept ${S1}: fine`)] }));
  assert.deepEqual(r.problems.map((p) => p.split(' (')[0]), [`security finding ${again.findings[0].id}`]);
  // the same finding on another line is another finding
  const moved = section([cf({ line: 80, check: { verdict: 'confirmed' } })]);
  assert.notEqual(printOf(moved.findings[0].id), printOf(S1));
  assert.equal(evaluate(config(), facts({ verdict: verdict({ securityAudit: moved }), reviews: [teammate(`Sureship-Accept ${S1}: fine`)] })).state, 'failure');
  // a bare place number isn't an acceptance, and the check says why
  r = evaluate(config(), facts({ verdict: v, reviews: [teammate('Sureship-Accept S1: fine')] }));
  assert.equal(r.state, 'failure');
  assert.ok(r.notes.some((n) => /gives no fingerprint: name the finding by its whole id/.test(n)), r.notes.join('\n'));
  // the author, an outsider, a bot or an old commit can't accept
  for (const [who, why] of [[{ login: 'dev' }, /from the pull request's author/], [{ writer: false }, /sam can't write to the repo/], [{ userType: 'Bot' }, /from a bot/], [{ commitId: SHA2 }, /on an older commit/], [{ state: 'DISMISSED' }, /the review is dismissed/], [{ state: 'CHANGES_REQUESTED' }, /the review is changes requested, and only an approving or commenting review counts/]]) {
    r = evaluate(config(), facts({ verdict: v, reviews: [teammate(`Sureship-Accept ${S1}: fine`, who)] }));
    assert.equal(r.state, 'failure');
    assert.ok(r.notes.some((n) => why.test(n)), r.notes.join('\n'));
  }
});

test('review.securityAudit: off ignores the audit, advise notes a missing one, require fails without it', () => {
  const open = verdict({ securityAudit: section([cf()]) });
  assert.equal(evaluate(config({ review: { securityAudit: 'off' } }), facts({ verdict: open })).state, 'success');
  let r = evaluate(config(), facts());
  assert.equal(r.state, 'success');
  assert.ok(r.notes.some((n) => /no security audit with Cloudflare's skill/.test(n)));
  r = evaluate(config({ review: { securityAudit: 'require' } }), facts());
  assert.equal(r.state, 'failure');
  assert.match(r.problems[0], /has no security audit, and this repo requires one.*github\.com\/cloudflare\/security-audit-skill/);
  // a partial read: a note under advise, a problem under require
  const partial = verdict({ securityAudit: section([], { summary: { blocking: 0, coverage: { complete: false } } }) });
  assert.ok(evaluate(config(), facts({ verdict: partial })).notes.some((n) => /didn't read every changed line/.test(n)));
  assert.equal(evaluate(config({ review: { securityAudit: 'require' } }), facts({ verdict: partial })).state, 'failure');
  // more findings than the verdict carries: low ones are a note under advise, a problem under require
  const many = verdict({ securityAudit: section(Array.from({ length: 32 }, (_, i) => cf({ severity: 'low', blocking: false, title: `t${i}` }))) });
  r = evaluate(config(), facts({ verdict: many }));
  assert.equal(r.state, 'success', r.problems.join('\n'));
  assert.ok(r.notes.some((n) => /2 more findings than the review can carry; none of them is high or critical and open/.test(n)));
  assert.match(evaluate(config({ review: { securityAudit: 'require' } }), facts({ verdict: many })).problems.join('\n'), /2 more findings than the review can carry: split/);
  // open ones always come first, and an open one past the limit blocks in advise too, even with the 30 accepted
  const highs = section([cf({ severity: 'low', blocking: false, title: 'low' }), ...Array.from({ length: 31 }, (_, i) => cf({ title: `h${i}` }))]);
  assert.equal(highs.findings.length, 30);
  assert.ok(highs.findings.every((f) => f.severity === 'high'));
  assert.equal(highs.moreOpen, 1);
  assert.match(evaluate(config(), facts({ verdict: verdict({ securityAudit: highs }), reviews: highs.findings.map((f) => teammate(`Sureship-Accept ${f.id}: ok`)) })).problems.join('\n'), /1 more open high or critical finding than the review can carry/);
  // the gate dropped findings past its own limit: they may be open, unless the last one it kept
  // doesn't block and is below high (it sorts blocking first, then by severity)
  const cutByGate = section([cf()], { dropped: 4 });
  assert.equal(cutByGate.moreMaybeOpen, true);
  assert.match(evaluate(config(), facts({ verdict: verdict({ securityAudit: cutByGate }) })).problems.join('\n'), /left out findings past its limit, and some may be open/);
  assert.equal(section([cf(), cf({ title: 'm', severity: 'medium', blocking: false })], { dropped: 4 }).moreMaybeOpen, undefined);
  assert.equal(section([cf(), cf({ title: 'h', severity: 'high', blocking: false })], { dropped: 4 }).moreMaybeOpen, true);
  r = evaluate(config(), facts({ verdict: verdict({ securityAudit: section([cf({ title: 'm', severity: 'medium', blocking: false })], { dropped: 4 }) }) }));
  assert.equal(r.state, 'success', r.problems.join('\n'));
});

test('submit builds the section from the skill\'s file, refuses "ship" with an open finding, and records acceptances', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sureship-sec-'));
  const file = join(dir, 'review-result.json');
  writeFileSync(file, JSON.stringify(result([cf()])));
  assert.throws(() => withAudit(verdict(), { mode: 'advise', securityFile: file }), /says "ship", but security finding S1-[0-9a-f]{6} .* is open/);
  const changes = withAudit(verdict({ decision: 'changes', findings: [] }), { mode: 'advise', securityFile: file });
  const S1 = changes.securityAudit.findings[0].id;
  assert.match(S1, /^S1-[0-9a-f]{6}$/);
  const accepted = new Map([[printOf(S1), { by: 'sam', reason: 'admin only', id: S1 }]]);
  const ok = withAudit(verdict(), { mode: 'require', securityFile: file, accepted });
  assert.deepEqual(ok.securityAudit.findings[0].accepted, { by: 'sam', reason: 'admin only' });
  assert.deepEqual(checkVerdict(ok), []);
  assert.match(renderComment(ok), /Security audit \(Cloudflare's security-audit skill\)[\s\S]*\| S1-[0-9a-f]{6} \| high \(high confidence\) \| accepted by sam: admin only \|/);
  assert.throws(() => withAudit(verdict(), { mode: 'require' }), /requires a security audit: run the skill's diff review/);
  assert.equal(withAudit(verdict(), { mode: 'require', securityNone: 'only docs changed' }).securityAudit.status, 'nothing-to-review');
  assert.throws(() => withAudit(verdict(), { mode: 'advise', securityFile: file, securityNone: 'x' }), /not both/);
  // under require, a ship whose audit didn't read everything is refused
  writeFileSync(file, JSON.stringify(result([], { summary: { blocking: 0, coverage: { complete: false } } })));
  assert.throws(() => withAudit(verdict(), { mode: 'require', securityFile: file }), /says "ship", but the security audit didn't read every changed line/);
  assert.equal(withAudit(verdict(), { mode: 'advise', securityFile: file }).securityAudit.complete, false);
  writeFileSync(file, JSON.stringify(result([cf()])));
  assert.equal(withAudit(verdict(), { mode: 'advise' }).securityAudit.status, 'not-run');
  assert.equal(withAudit(verdict(), { mode: 'off', securityFile: file }).securityAudit, undefined);
  assert.throws(() => withAudit(verdict({ securityAudit: { tool: 'cloudflare/security-audit', status: 'ran', findings: [] } }), { mode: 'advise' }), /carries its own "securityAudit"/);
  writeFileSync(file, '{"findings": 3}');
  assert.throws(() => withAudit(verdict(), { mode: 'advise', securityFile: file }), /not the skill's diff-review result/);
});

test('require without the skill installed stops review prepare with how to install it', () => {
  const root = mkdtempSync(join(tmpdir(), 'sureship-sec-'));
  const home = mkdtempSync(join(tmpdir(), 'sureship-home-'));
  assert.throws(() => auditPlan(root, config({ review: { securityAudit: 'require' } }), {}, home), /requires a security audit with Cloudflare's skill, and it isn't installed .*clone it, copy skills\/security-audit into ~\/\.claude\/skills\/security-audit/);
  const plan = auditPlan(root, config(), {}, home);
  assert.equal(plan.installed, false);
  assert.match(plan.note, /isn't installed/);
  fakeSkill(join(home, '.claude', 'skills'));
  assert.equal(auditPlan(root, config({ review: { securityAudit: 'require' } }), {}, home).installed, true);
  // a folder named like the skill, without its scripts, isn't it
  const half = join(root, 'half', 'security-audit');
  mkdirSync(half, { recursive: true });
  writeFileSync(join(half, 'SKILL.md'), 'x');
  assert.equal(findSkill({ env: { SURESHIP_SECURITY_AUDIT_DIR: half }, home: mkdtempSync(join(tmpdir(), 'h-')) }).installed, false);
  // the project's own .claude/skills is never used: a pull request could put its own copy there
  fakeSkill(join(root, '.claude', 'skills'));
  const empty = mkdtempSync(join(tmpdir(), 'h-'));
  assert.equal(findSkill({ root, env: {}, home: empty }).installed, false);
  assert.throws(() => auditPlan(root, config({ review: { securityAudit: 'require' } }), {}, empty), /isn't installed/);
  // a folder you name
  fakeSkill(join(root, 'mine'));
  assert.equal(findSkill({ env: { SURESHIP_SECURITY_AUDIT_DIR: join(root, 'mine', 'security-audit') }, home: empty }).installed, true);
});

test('review takes the stricter of the base branch\'s audit setting and the checked-out one', () => {
  const baseWith = (mode) => ({ tree: { ref: 'abc', read: () => Buffer.from(JSON.stringify({ version: 1, review: mode ? { securityAudit: mode } : {} })) } });
  assert.equal(auditModeFor(config({ review: { securityAudit: 'off' } }), baseWith('require')), 'require');
  assert.equal(auditModeFor(config({ review: { securityAudit: 'off' } }), baseWith(null)), 'advise');
  assert.equal(auditModeFor(config({ review: { securityAudit: 'require' } }), baseWith('off')), 'require');
  // no base in the clone: the checked-out setting
  assert.equal(auditModeFor(config({ review: { securityAudit: 'off' } }), { tree: { ref: null, read: () => null } }), 'off');
  assert.equal(auditModeFor(config({ review: { securityAudit: 'off' } }), { tree: { ref: 'abc', read: () => Buffer.from('{bad') } }), 'off');
});

test('the check reads acceptances from the reviews on GitHub, from teammates only', async () => {
  const audit = section([cf({ check: { verdict: 'confirmed' } })]);
  const body = renderComment(signed(verdict({ decision: 'ship', securityAudit: { ...audit, findings: audit.findings.map((f) => ({ ...f, accepted: { by: 'sam', reason: 'r' } })) } })));
  const configText = JSON.stringify({ version: 1, baseBranches: ['main'], reviewers: { keys: KEYS_SETTING }, review: { securityAudit: 'require' } });
  // the verdict's own "accepted" isn't proof: only a review counts
  const gh = new FakeGitHub({ comments: [comment(body)], configText, reviews: [] });
  let { result: r } = await runCheck(gh, 7);
  assert.equal(r.state, 'failure');
  gh.reviews = [{ login: 'sam', userType: 'User', state: 'COMMENTED', commitId: SHA, body: `Sureship-Accept ${audit.findings[0].id}: admin only` }];
  gh.perms = { sam: 'write' };
  ({ result: r } = await runCheck(gh, 7));
  assert.equal(r.state, 'success', r.problems.join('\n'));
  gh.perms = { sam: 'read' };
  ({ result: r } = await runCheck(gh, 7));
  assert.equal(r.state, 'failure');
});

/** A final.json as the skill's final report writes it. */
const finalReport = (over = {}) => ({
  version: 1, status: 'complete', commit: 'c'.repeat(40), model: 'm', skill_version: '2.1.0', coverage: { units_reviewed: 40, units_total: 40 },
  findings: [
    { id: 'U3-1a2b', title: 'secret', file: 'src/a.js', line: 3, severity: 'critical', confidence: 'high', check: { verdict: 'confirmed' } },
    { id: 'U4-ffff', title: 'secret', file: 'src/b.js', line: 9, severity: 'high', confidence: 'medium', check: null },
    { id: 'U5-0000', title: 'secret', file: 'src/c.js', line: 1, severity: 'high', confidence: 'high', check: { verdict: 'unclear', severity: null } },
    { id: 'U6-0000', title: 'secret', file: 'src/d.js', line: 1, severity: 'medium', confidence: 'high' },
  ],
  refuted: [{ id: 'U7' }], gaps: [], ...over,
});

test('sureship audit records a full audit beside the QA checklist: counts and ids, never the text', () => {
  const root = mkdtempSync(join(tmpdir(), 'sureship-audit-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  const report = join(root, '..', `final-${Date.now()}.json`);
  writeFileSync(report, JSON.stringify(finalReport()));
  const base = join(root, '..', `baseline-${Date.now()}.json`);
  writeFileSync(base, '{"files": {}}');
  const r = runAudit({ root, report, version: '0.4.0', baseline: base });
  assert.equal(r.file, '.sureship/releases/0.4.0/audit.json');
  const saved = JSON.parse(readFileSync(join(root, r.file), 'utf8'));
  assert.deepEqual(validate(saved, auditRecordSchema), []);
  assert.deepEqual(saved.counts, { low: 0, medium: 1, high: 2, critical: 1 });
  assert.deepEqual(saved.open, [{ id: 'U3-1a2b', severity: 'critical', check: 'confirmed' }, { id: 'U4-ffff', severity: 'high', check: 'unchecked' }]);
  assert.equal(saved.incremental, true);
  assert.match(saved.baselineDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(saved.refuted, 1);
  assert.doesNotMatch(readFileSync(join(root, r.file), 'utf8'), /secret|src\/a\.js/, 'the report stays private');
  assert.throws(() => runAudit({ root, report, version: '0.4.0' }), /already there: give --force/);
  assert.equal(runAudit({ root, report, version: '0.4.0', force: true }).record.incremental, false);
  assert.throws(() => auditRecord({ findings: [{ id: 'x' }] }, { version: '1' }), /not the final report of a full audit .*commit: is required/s);
  assert.throws(() => auditRecord(finalReport({ commit: 'main' }), { version: '1' }), /isn't a full commit id/);
  assert.equal(auditRecord(finalReport({ status: 'incomplete', gaps: ['unit 3 not reviewed'] }), { version: '1' }).complete, false);
  assert.throws(() => runAudit({ root, report }), /give the version this audit is for/);
  // from a terminal: --version is the release, not Sureship's own version
  const cli = join(import.meta.dirname, '..', 'src', 'cli.js');
  const out = execFileSync(process.execPath, [cli, 'audit', report, '--version', '0.5.0', '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(JSON.parse(out).file, '.sureship/releases/0.5.0/audit.json');
  assert.equal(JSON.parse(readFileSync(join(root, '.sureship/releases/0.5.0/audit.json'), 'utf8')).open.length, 2);
  // a merged report (several runs) gives its coverage per run
  const merged = auditRecord(finalReport({ coverage: { runs: [{ run: 1, units_reviewed: 38, units_total: 40 }, { run: 2, units_reviewed: 40, units_total: 40 }] } }), { version: '1' });
  assert.deepEqual(merged.units, { reviewed: 40, total: 40 });
});

test('under require, review submit refuses when the skill isn\'t installed, even with --security-none', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sureship-home-'));
  const root = mkdtempSync(join(tmpdir(), 'sureship-sub-'));
  const dir = mkdtempSync(join(tmpdir(), 'sureship-v-'));
  const vfile = join(dir, 'v.json');
  writeFileSync(vfile, JSON.stringify(verdict()));
  const gh = new FakeGitHub({});
  await assert.rejects(
    submitReview({ root, config: config({ review: { securityAudit: 'require' } }), gh, number: 7, verdictFile: vfile, signingKey: { keyId: 'x' }, securityNone: 'only docs', env: {}, home, log: () => {} }),
    /requires a security audit with Cloudflare's skill, and it isn't installed/,
  );
});
