// Shared test helpers: a fake GitHub with the same methods as the real REST client.
import { normalizeConfig } from '../src/config.js';
import { renderComment } from '../src/verdict.js';

export const SHA = 'a'.repeat(40);
export const SHA2 = 'b'.repeat(40);

export function config(over = {}) {
  return normalizeConfig({
    version: 1,
    baseBranches: ['main'],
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
    this.pr = p;
    this.files = files;
    this.comments = comments ?? [comment(renderComment(verdict()))];
    this.reviews = reviews;
    this.perms = perms;
    this.configText = configText === undefined ? JSON.stringify({ version: 1, baseBranches: ['main'], gates: [{ name: 'test', run: 'npm test' }] }) : configText;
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
