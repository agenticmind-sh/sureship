// Shared test helpers: a fake GitHub with the same methods as the real REST client.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { renderComment } from '../src/verdict.js';
import { generateSigningKey, signingKeyFrom, signVerdict } from '../src/signing.js';
import { confirmRulesText, renderRulesFile } from '../src/rules.js';

export const SHA = 'a'.repeat(40);
export const SHA2 = 'b'.repeat(40);
export const REPO = 'o/r';

// One reviewer key for the whole test run, and a second one that the settings don't list.
const made = generateSigningKey();
export const KEY = signingKeyFrom(made.privatePem, 'test key');
export const OTHER_KEY = signingKeyFrom(generateSigningKey().privatePem, 'stranger key');
export const KEYS_SETTING = [{ name: 'test reviewer', publicKey: KEY.publicKey }];

/** A verdict signed with the test reviewer key (or another key) for the test repo. */
export function signed(v = verdict(), key = KEY, repo = REPO) {
  return signVerdict({ createdAt: '2026-12-15T10:00:00.000Z', ...v }, repo, key);
}

export function config(over = {}) {
  return normalizeConfig({
    version: 1,
    baseBranches: ['main'],
    reviewers: { keys: KEYS_SETTING },
    gates: [
      { name: 'test', run: 'npm test' },
      { name: 'go-test', run: 'go test ./...', paths: ['**/*.go'] },
      { name: 'lint', run: 'npm run lint', required: false },
    ],
    ...over,
  });
}

export function verdict(over = {}) {
  return {
    schema: 'sureship/verdict@1',
    pr: 7,
    headSha: SHA,
    decision: 'ship',
    summary: 'Adds a date formatter and its tests. Matches the issue.',
    risk: 'low',
    securityPass: { status: 'ran' },
    findings: [],
    reviewer: { kind: 'agent', freshContext: true },
    evidence: [{ gate: 'test', sha: SHA, status: 'pass', required: true, exitCode: 0, durationMs: 1200 }],
    ...over,
  };
}

export function pr(over = {}) {
  return {
    number: 7,
    title: 'Format dates in local time',
    body: '',
    state: 'open',
    draft: false,
    merged: false,
    mergeCommitSha: null,
    mergeable: true,
    mergeableState: 'clean',
    baseRef: 'main',
    headRef: 'fix/dates',
    headSha: SHA,
    author: 'dev',
    labels: [],
    url: 'https://github.com/o/r/pull/7',
    ...over,
  };
}

export function comment(body, login = 'dev', at = '2026-12-15T10:00:00Z', id = 1) {
  return { id, body, user: { login }, created_at: at, updated_at: at, html_url: `https://github.com/o/r/pull/7#issuecomment-${id}` };
}

export class FakeGitHub {
  constructor({ pr: p = pr(), files = ['src/date.js'], comments, reviews = [], perms = { dev: 'write' }, configText, checks, mergeResult } = {}) {
    this.repo = REPO;
    this.pr = p;
    this.files = files;
    this.comments = comments ?? [comment(renderComment(signed()))];
    this.reviews = reviews;
    this.perms = perms;
    this.configText = configText === undefined ? JSON.stringify({ version: 1, baseBranches: ['main'], reviewers: { keys: KEYS_SETTING }, gates: [{ name: 'test', run: 'npm test' }] }) : configText;
    this.checks = checks ?? [
      { name: 'ci / test', kind: 'check', state: 'success' },
      { name: 'sureship/verdict', kind: 'status', state: 'success' },
    ];
    this.mergeResult = mergeResult;
    this.statuses = [];
    this.created = [];
    this.merges = [];
    this.calls = [];
  }
  async getPR() {
    this.calls.push('getPR');
    return { ...this.pr };
  }
  async listFiles() {
    return this.files;
  }
  async listComments() {
    return this.comments;
  }
  async listReviews() {
    return this.reviews;
  }
  async permission(login) {
    return this.perms[login] || 'none';
  }
  async getFile(path, ref) {
    this.calls.push(`getFile ${path}@${ref}`);
    return this.configText;
  }
  // what lies between two commits: nothing, unless a test says
  async changedBetween() {
    return { status: 'ahead', files: [], commits: [] };
  }
  async listDir() {
    return null;
  }
  async pullCommits() {
    return [];
  }
  async pathCommits() {
    return [];
  }
  async listChecks() {
    return typeof this.checks === 'function' ? this.checks() : this.checks;
  }
  async createStatus(sha, s) {
    this.statuses.push({ sha, ...s });
  }
  async createComment(number, body) {
    const c = comment(body, 'dev', new Date().toISOString(), 100 + this.created.length);
    this.created.push(c);
    return c;
  }
  async merge(number, opts) {
    this.merges.push({ number, ...opts });
    if (this.mergeResult !== 'not-merged') this.pr = { ...this.pr, state: 'closed', merged: true, mergeCommitSha: 'c'.repeat(40) };
    return { merged: true };
  }
}

/** A rule file whose house rules are filled in and confirmed by a person. */
export function confirmedRules(by = 'Ana') {
  const bodies = {
    Stack: '- TypeScript on Node.js 22\n- Database: PostgreSQL',
    Naming: 'Files in kebab-case; functions in camelCase.',
    Folders: 'src/ for code; test/ for tests.',
    Migrations: 'Numbered SQL files in migrations/.',
    Brand: 'None yet. Make one with a design tool, then record its colours, logo files and fonts here.',
    'Off-limits': '- Secrets and .env files',
  };
  return confirmRulesText(renderRulesFile(bodies, '## Rules\n'), { by, date: '2026-12-15' });
}

/**
 * A person's signed confirmation of a work item's concept as it is now, as
 * `sureship concept confirm` writes it (without the terminal), for tests of later stages.
 */
export async function signConcept(root, slug, { key = KEY, repo = REPO, by = 'Ana' } = {}) {
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const file = `.sureship/work/${slug}/concept.md`;
  const digest = 'sha256:' + createHash('sha256').update(readFileSync(join(root, file))).digest('hex');
  const record = signVerdict(
    { schema: 'sureship/concept-confirmation@1', slug, file, digest, commit: 'c'.repeat(40), by, at: '2026-12-15T12:00:00.000Z' },
    repo,
    key,
    'sureship/concept-confirmation@1',
  );
  writeFileSync(join(root, `.sureship/work/${slug}/confirmation.json`), JSON.stringify(record, null, 2) + '\n');
  return record;
}

/** The reviewer keys and repository a confirmed stage is checked against in tests. */
export const SIGNERS = Object.freeze({ keys: normalizeConfig({ version: 1, reviewers: { keys: KEYS_SETTING } }).reviewers.keys, repo: REPO });

/** A stand-in for Cloudflare's security-audit skill: the files Sureship looks for, in `<dir>/security-audit`. */
export function fakeSkill(dir) {
  const skill = join(dir, 'security-audit');
  mkdirSync(join(skill, 'diff-review'), { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: security-audit\n---\n');
  writeFileSync(join(skill, 'diff-review', 'gate.cjs'), '');
  writeFileSync(join(skill, 'diff-review', 'build-packet.cjs'), '');
  return skill;
}
