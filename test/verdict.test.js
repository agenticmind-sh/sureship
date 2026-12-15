import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkVerdict, assertVerdict, renderComment, parseComment, findVerdict, countFindings } from '../src/verdict.js';
import { verdict, comment, signed, KEY, OTHER_KEY, REPO, SHA, SHA2 } from './helpers.js';
import { normalizeConfig } from '../src/config.js';

const blocker = { severity: 'blocker', title: 'Drops the time zone', file: 'src/date.js', line: 12, problem: 'Uses UTC.', repro: 'Run formatDate at 23:30 in Nairobi.' };

test('a clean verdict is valid', () => {
  assert.deepEqual(checkVerdict(verdict()), []);
});

test('ship with a blocker or major finding is refused', () => {
  assert.match(checkVerdict(verdict({ findings: [blocker] })).join(), /decision is "ship" but there are 1 blocker/);
  assert.deepEqual(checkVerdict(verdict({ decision: 'changes', findings: [blocker] })), []);
});

test('every finding cites a file and line; serious ones say how to reproduce', () => {
  const { repro, ...noRepro } = blocker;
  assert.match(checkVerdict(verdict({ decision: 'changes', findings: [noRepro] })).join(), /needs "repro"/);
  const { line, ...noLine } = blocker;
  assert.match(checkVerdict(verdict({ decision: 'changes', findings: [noLine] })).join(), /line: is required/);
  assert.deepEqual(checkVerdict(verdict({ findings: [{ severity: 'minor', title: 'Name is vague', file: 'a.js', line: 1 }] })), []);
});

test('evidence must be recorded on the reviewed commit', () => {
  const v = verdict({ evidence: [{ gate: 'test', sha: SHA2, status: 'pass' }] });
  assert.match(checkVerdict(v).join(), /recorded on bbbb/);
  assert.deepEqual(checkVerdict(verdict({ evidence: [{ gate: 'test', sha: SHA.slice(0, 7), status: 'pass' }] })), []);
});

test('schema problems are reported, and assertVerdict throws', () => {
  assert.match(checkVerdict({ ...verdict(), headSha: 'abc' }).join(), /headSha: does not match/);
  assert.match(checkVerdict({ ...verdict(), decision: 'lgtm' }).join(), /decision: must be one of/);
  assert.throws(() => assertVerdict({ ...verdict(), securityPass: {} }), /securityPass.status: is required/);
});

test('countFindings counts by severity', () => {
  assert.deepEqual(countFindings([blocker, { ...blocker, severity: 'nit' }]), { blocker: 1, major: 0, minor: 0, nit: 1 });
});

test('a rendered comment parses back to the same verdict', () => {
  const v = verdict({ decision: 'changes', findings: [blocker], verified: ['Tests cover the change'] });
  const body = renderComment(v, { skip: null });
  assert.ok(body.startsWith(`<!-- sureship:verdict v1 head=${SHA} pr=7 -->`));
  assert.match(body, /Changes needed/);
  assert.match(body, /`src\/date.js:12`/);
  assert.match(body, /How to see it:/);
  assert.deepEqual(parseComment(body).verdict, v);
});

test('the skip reason shows in the review', () => {
  assert.match(renderComment(verdict(), { skip: 'hotfix, reviewed on a call' }), /check skipped on this pull request\.\*\* Reason given: hotfix/);
});

test('text inside findings cannot break the data block', () => {
  const v = verdict({ decision: 'changes', findings: [{ ...blocker, problem: 'contains\n```\nand <!-- sureship:data -->' }] });
  assert.deepEqual(parseComment(renderComment(v)).verdict, v);
});

test('tampered or malformed comments are rejected', () => {
  const body = renderComment(verdict());
  assert.match(parseComment(body.replace(`head=${SHA}`, `head=${SHA2}`)).error, /does not match its marker/);
  const withBlocker = body.replace('"findings": []', '"findings": [{"severity": "blocker", "title": "Hidden", "file": "a.js", "line": 1, "repro": "r"}]');
  assert.match(parseComment(withBlocker).error, /verdict data is not valid: decision is "ship" but there are 1 blocker/);
  assert.match(parseComment(body.replace('<!-- sureship:data -->', '')).error, /data block is missing/);
  assert.match(parseComment('hello').error, /not a Sureship verdict/);
});

const keys = () => normalizeConfig({ version: 1, reviewers: { keys: [{ name: 'r', publicKey: KEY.publicKey }] } }).reviewers.keys;

test('findVerdict takes the newest signed verdict, by its signed time, and notes the rest', () => {
  const older = comment(renderComment(signed({ ...verdict({ headSha: SHA2, evidence: [] }), createdAt: '2026-12-15T09:00:00.000Z' })), 'dev', '2026-12-15T09:00:00Z', 1);
  const newer = comment(renderComment(signed({ ...verdict(), createdAt: '2026-12-15T10:00:00.000Z' })), 'dev', '2026-12-15T10:00:00Z', 2);
  // an old signed verdict re-posted later by someone else: its signed time is still old
  const replay = comment(renderComment(signed({ ...verdict({ headSha: SHA2, evidence: [] }), createdAt: '2026-12-15T08:00:00.000Z' })), 'mallory', '2026-12-15T12:00:00Z', 4);
  const forged = comment(renderComment(verdict()), 'stranger', '2026-12-15T11:00:00Z', 3);
  const { verdict: v, comment: c, ignored, rejected } = findVerdict([older, forged, newer, replay], { repo: REPO, keys: keys() });
  assert.equal(v.headSha, SHA);
  assert.equal(c.id, 2);
  assert.equal(rejected, 1);
  assert.match(ignored.join(), /stranger ignored: it is not signed/);
});

test('findVerdict returns null when nothing counts', () => {
  const forged = comment(renderComment(verdict()), 'stranger');
  const wrongKey = comment(renderComment(signed(verdict(), OTHER_KEY)), 'dev');
  const r = findVerdict([forged, wrongKey, comment('just a comment')], { repo: REPO, keys: keys() });
  assert.equal(r.verdict, null);
  assert.equal(r.ignored.length, 2);
  assert.match(r.ignored[1], /not in reviewers\.keys/);
});

test('the comment says whether the verdict is signed', () => {
  assert.match(renderComment(signed()), new RegExp(`Signed with reviewer key \`${KEY.keyId}\``));
  assert.match(renderComment(verdict()), /Not signed/);
});
