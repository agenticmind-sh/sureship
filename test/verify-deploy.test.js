import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { verifyDeploy, renderVerify, labelsAt } from '../src/commands/verify-deploy.js';
import { GitHub } from '../src/github.js';
import { FakeGitHub, pr, comment, signed, verdict, SHA, SHA2, KEYS_SETTING, OTHER_KEY } from './helpers.js';
import { renderComment } from '../src/verdict.js';

const MERGED = 'c'.repeat(40);
const DIRECT = 'd'.repeat(40);
const INSIDE = 'e'.repeat(40);
const MERGED_AT = '2026-12-15T12:00:00Z';

const BASE = '9'.repeat(40);

/** A repo where #7 was reviewed at SHA and squash-merged into main as MERGED, on top of BASE. */
class DeployGitHub extends FakeGitHub {
  constructor({ prOver = {}, pulls, events = [], onMain = [MERGED, DIRECT, INSIDE], branches = ['main'], configs = {}, closed = [], commits, unseen = { total: 0, commits: [] }, own = [], ...rest } = {}) {
    super({ pr: pr({ state: 'closed', merged: true, mergeCommitSha: MERGED, mergedAt: MERGED_AT, commits: 1, ...prOver }), ...rest });
    this.pulls = pulls ?? {
      [MERGED]: [{ ...this.pr }],
      [INSIDE]: [{ ...this.pr }],
    };
    this.events = events;
    this.onMain = onMain;
    this.branches = branches;
    this.configs = configs;
    this.closed = closed;
    this.unseen = unseen;
    this.own = own;
    this.commits = commits ?? {
      [MERGED]: { sha: MERGED, parents: [BASE], message: 'Format dates in local time (#7)' },
      [DIRECT]: { sha: DIRECT, parents: [MERGED], message: 'quick fix' },
      [INSIDE]: { sha: INSIDE, parents: [BASE], message: 'wip' },
    };
  }
  async getCommit(ref) {
    // a branch tip is named after its branch here, so settings read at it are keyed by name
    if (ref.startsWith('heads/')) return this.branches.includes(ref.slice(6)) ? { sha: ref.slice(6), parents: [], message: '' } : null;
    const sha = Object.keys(this.commits).find((s) => s.startsWith(ref.toLowerCase()));
    return sha ? this.commits[sha] : null;
  }
  async getFile(path, ref) {
    this.calls.push(`getFile ${path}@${ref}`);
    return ref in this.configs ? this.configs[ref] : this.configText;
  }
  async commitPulls(sha) {
    return this.pulls[sha] || [];
  }
  async findMergedPull(base, sha) {
    const hit = this.closed.find((p) => p.baseRef === base && p.mergeCommitSha === sha);
    return { pr: hit || null, searched: this.closed.length, limitHit: false };
  }
  async onBranch(branch, sha) {
    if (!this.branches.includes(branch)) return null;
    return this.onMain.includes(sha);
  }
  async commitsBetween() {
    return this.unseen;
  }
  async pullCommits() {
    return this.own;
  }
  async labelEvents() {
    return this.events;
  }
}

const run = (gh, sha = MERGED, opts = {}) => verifyDeploy(gh, sha, { branch: 'main', ...opts });

test('a commit merged through a signed clean review may be deployed', async () => {
  const gh = new DeployGitHub();
  const r = await run(gh, MERGED.slice(0, 7));
  assert.equal(r.ok, true, r.reasons.join('; '));
  assert.equal(r.sha, MERGED);
  assert.equal(r.branch, 'main');
  assert.equal(r.pr.number, 7);
  const text = renderVerify(r);
  assert.match(text, /^sureship verify-deploy: ccccccc may be deployed$/m);
  assert.match(text, /✓ merged by #7 "Format dates in local time"/);
  assert.ok(gh.calls.includes(`getFile .sureship/config.json@${BASE}`), 'the settings from before the merge are read');
  assert.ok(gh.calls.includes('getFile .sureship/config.json@main'), 'and the settings on the branch now');
});

test('a commit pushed straight to the branch fails', async () => {
  const r = await run(new DeployGitHub(), DIRECT);
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /no pull request merged ddddddd: it was pushed straight to the branch$/);
  assert.match(renderVerify(r), /^sureship verify-deploy: do not deploy ddddddd\n  ✓ ddddddd is on main, a branch Sureship guards\n  ✗ no pull request/);
});

test('a commit inside a pull request, not the one it merged as, fails and names the right one', async () => {
  const r = await run(new DeployGitHub(), INSIDE);
  assert.match(r.reasons[0], /inside #7, not the commit it merged as \(ccccccc\)/);
});

test('the branch must be named, and the settings it trusts are never the pull request\'s pick', async () => {
  assert.match((await verifyDeploy(new DeployGitHub(), MERGED)).reasons[0], /say which branch is being deployed/);
  // a pull request merged into a side branch whose own settings trust another key, then main
  // fast-forwarded to it: main's settings decide, and the merge did not go into main
  const evil = JSON.stringify({ version: 1, baseBranches: ['evil'], reviewers: { keys: KEYS_SETTING } });
  const gh = new DeployGitHub({ prOver: { baseRef: 'evil' }, configs: { evil } });
  const r = await run(gh);
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /#7 merged into evil, not into main/);
});

test('settings changed by the pull request itself do not count: a key it added signs nothing', async () => {
  const noKeysBefore = JSON.stringify({ version: 1, baseBranches: ['main'], reviewers: { keys: [] } });
  const r = await run(new DeployGitHub({ configs: { [BASE]: noKeysBefore } }));
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /under the settings before the merge: no reviewer keys/);
  // and a key taken out since the merge no longer counts either
  const r2 = await run(new DeployGitHub({ configs: { main: noKeysBefore } }));
  assert.match(r2.reasons[0], /under the settings on main now: no reviewer keys/);
  // a rebase merge of three commits reads the settings from before all three
  const B1 = '1'.repeat(40);
  const B2 = '2'.repeat(40);
  const commits = {
    [MERGED]: { sha: MERGED, parents: [B2], message: 'third', authorDate: '2026-12-14T09:00:00Z' },
    [B2]: { sha: B2, parents: [B1], message: 'second' },
    [B1]: { sha: B1, parents: [BASE], message: 'first' },
  };
  const own = [{ message: 'first' }, { message: 'second' }, { message: 'third', authorDate: '2026-12-14T09:00:00Z' }];
  const rebased = new DeployGitHub({ prOver: { commits: 3 }, commits, own, configs: { [B1]: noKeysBefore, [B2]: noKeysBefore } });
  assert.equal((await run(rebased)).ok, true, 'the commits of the pull request itself are skipped');
  assert.ok(rebased.calls.includes(`getFile .sureship/config.json@${BASE}`));
  // a merge commit reads its first parent
  const mergeCommit = new DeployGitHub({ commits: { [MERGED]: { sha: MERGED, parents: [BASE, SHA], message: 'Merge pull request #7 from dev/fix' } }, prOver: { commits: 4 } });
  assert.equal((await run(mergeCommit)).ok, true);
});

test('a squash with an edited title is read as a squash, not a rebase', async () => {
  const gh = new DeployGitHub({
    prOver: { commits: 3 },
    commits: { [MERGED]: { sha: MERGED, parents: [BASE], message: 'feat: local dates', authorDate: '2026-12-15T11:59:00Z' } },
    own: [{ message: 'a' }, { message: 'b' }, { message: 'c', authorDate: '2026-12-14T09:00:00Z' }],
  });
  const r = await run(gh);
  assert.equal(r.ok, true, r.reasons.join('; '));
  assert.ok(gh.calls.includes(`getFile .sureship/config.json@${BASE}`), 'the settings one commit back');
});

test('a pull request too long for GitHub to list in full fails closed on where the branch was', async () => {
  const gh = new DeployGitHub({ prOver: { commits: 300 }, own: [{ message: 'x' }] });
  assert.match((await run(gh)).reasons[0], /could not find where main was before #7 merged/);
});

test('code pushed straight to the branch before a good merge stops the deploy of that merge', async () => {
  const ZERO = '0'.repeat(40);
  const unseen = { total: 1, commits: [{ sha: BASE, parents: [ZERO] }] };
  const pushed = await run(new DeployGitHub({ unseen }));
  assert.equal(pushed.ok, false);
  assert.match(pushed.reasons[0], /9999999 reached main before #7 merged without a pull request, so its code shipped unreviewed/);

  const other = { ...pr({ number: 5, baseRef: 'main', state: 'closed', merged: true, mergeCommitSha: BASE, headSha: SHA2 }), mergedAt: '2026-12-15T09:00:00Z' };
  const fiveReview = comment(renderComment(signed(verdict({ pr: 5, headSha: SHA2, evidence: [{ gate: 'test', sha: SHA2, status: 'pass', required: true, exitCode: 0, durationMs: 1 }] }))), 'dev', '2026-12-15T08:00:00Z', 5);
  const withFive = ({ fiveComments = [fiveReview], fiveEvents = [], fiveLabels = [] } = {}) => {
    const gh = new DeployGitHub({ unseen });
    const five = { ...other, labels: fiveLabels };
    gh.pulls[BASE] = [five];
    const base = { getPR: gh.getPR.bind(gh), listComments: gh.listComments.bind(gh), labelEvents: gh.labelEvents.bind(gh) };
    gh.getPR = async (n) => (n === 5 ? { ...five } : base.getPR(n));
    gh.listComments = async (n) => (n === 5 ? fiveComments : base.listComments(n));
    gh.labelEvents = async (n) => (n === 5 ? fiveEvents : base.labelEvents(n));
    return gh;
  };
  const ok = await run(withFive());
  assert.equal(ok.ok, true, ok.reasons.join('; '));
  assert.match(renderVerify(ok), /the 1 pull request merged into main since the review was proven too/);

  assert.match((await run(withFive({ fiveComments: [] }))).reasons[0], /9999999 came in before #7 by #5, which isn't proven: #5, under the settings on main now: no Sureship review/);
  assert.match((await run(withFive({ fiveLabels: ['sureship:skip'] }))).reasons[0], /by #5, which isn't proven: #5 merged with the "sureship:skip" label/);
  const takenOff = [
    { event: 'labeled', label: 'sureship:skip', createdAt: '2026-12-15T08:30:00Z' },
    { event: 'unlabeled', label: 'sureship:skip', createdAt: '2026-12-15T10:00:00Z' },
  ];
  assert.match((await run(withFive({ fiveEvents: takenOff }))).reasons[0], /#5 merged with the "sureship:skip" label/, 'judged by its label history too');

  const far = await run(new DeployGitHub({ unseen: { total: 60, commits: [] } }));
  assert.match(far.reasons[0], /main gained 60 commits that the review of #7 didn't include/);
});

test('a person\'s sign-off on sensitive paths counts only from before the merge', async () => {
  const signoff = (at) => [{ login: 'sam', userType: 'User', state: 'APPROVED', commitId: SHA, submittedAt: at }];
  const files = ['db/migrations/001.sql'];
  const perms = { dev: 'write', sam: 'write' };
  const late = await run(new DeployGitHub({ files, perms, reviews: signoff('2026-12-15T13:00:00Z') }));
  assert.match(late.reasons[0], /sensitive paths .* need an approving review from a person/);
  assert.equal((await run(new DeployGitHub({ files, perms, reviews: signoff('2026-12-15T11:00:00Z') }))).ok, true);
  const outsider = await run(new DeployGitHub({ files, perms: { dev: 'write' }, reviews: signoff('2026-12-15T11:00:00Z') }));
  assert.match(outsider.reasons[0], /sensitive paths .* need an approving review from a person/, 'only a teammate signs off');
});

test('a commit inside a pull request into another branch is reported as not merged here', async () => {
  const gh = new DeployGitHub();
  gh.pulls[INSIDE] = [{ ...gh.pr, baseRef: 'develop' }];
  assert.match((await run(gh, INSIDE)).reasons[0], /no pull request merged eeeeeee/);
});

test('keys pinned in the deploy job must have signed the review', async () => {
  const pinned = await run(new DeployGitHub(), MERGED, { pinnedKeys: [KEYS_SETTING[0].publicKey] });
  assert.equal(pinned.ok, true, pinned.reasons.join('; '));
  const stranger = OTHER_KEY.publicKey;
  const r = await run(new DeployGitHub(), MERGED, { pinnedKeys: [stranger] });
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /under the keys pinned in the deploy job: no signed Sureship review/);
  assert.match((await run(new DeployGitHub(), MERGED, { pinnedKeys: ['nonsense'] })).reasons[0], /pinned reviewer key 1 is not a valid public key/);
});

test('a merge with the skip label fails, by the label history at the merge', async () => {
  const labelled = await run(new DeployGitHub({ prOver: { labels: ['sureship:skip'], body: 'Sureship-Skip-Reason: hotfix' }, comments: [] }));
  assert.match(labelled.reasons[0], /merged with the "sureship:skip" label \(reason given: hotfix\), so it was never proven/);

  const removedLater = new DeployGitHub({
    events: [
      { event: 'labeled', label: 'sureship:skip', createdAt: '2026-12-15T11:00:00Z' },
      { event: 'unlabeled', label: 'sureship:skip', createdAt: '2026-12-15T13:00:00Z' },
    ],
  });
  assert.match((await run(removedLater)).reasons[0], /skip/, 'the label was on when it merged');

  const offBefore = new DeployGitHub({
    events: [
      { event: 'labeled', label: 'sureship:skip', createdAt: '2026-12-15T10:00:00Z' },
      { event: 'unlabeled', label: 'sureship:skip', createdAt: '2026-12-15T10:30:00Z' },
    ],
  });
  assert.equal((await run(offBefore)).ok, true, 'a label taken off before a reviewed merge is fine');

  const addedAfter = new DeployGitHub({
    prOver: { labels: ['sureship:skip'] },
    events: [{ event: 'labeled', label: 'sureship:skip', createdAt: '2026-12-15T13:00:00Z' }],
  });
  assert.equal((await run(addedAfter)).ok, true, 'a label put on after the merge changes nothing');
});

test('fails without a signed clean review for the merged head from before the merge', async () => {
  assert.match((await run(new DeployGitHub({ comments: [] }))).reasons[0], /#7, under the settings before the merge: no Sureship review for commit aaaaaaa/);
  assert.match((await run(new DeployGitHub({ comments: [comment(renderComment(verdict()))] }))).reasons[0], /no signed Sureship review/);
  const changes = signed(verdict({ decision: 'changes', findings: [{ severity: 'blocker', title: 'Breaks', file: 'a.js', line: 2, repro: 'x' }] }));
  assert.match((await run(new DeployGitHub({ comments: [comment(renderComment(changes))] }))).reasons[0], /asked for changes/);

  const late = await run(new DeployGitHub({ comments: [comment(renderComment(signed()), 'dev', '2026-12-15T12:30:00Z')] }));
  assert.match(late.reasons[0], /posted or changed after the merge/);
  const edited = { ...comment(renderComment(signed())), updated_at: '2026-12-15T12:30:00Z' };
  assert.match((await run(new DeployGitHub({ comments: [edited] }))).reasons[0], /posted or changed after the merge/);
  // an earlier good review still counts when a later one was posted after the merge
  const both = [comment(renderComment(signed()), 'dev', '2026-12-15T10:00:00Z', 1), comment(renderComment(signed()), 'dev', '2026-12-15T12:30:00Z', 2)];
  assert.equal((await run(new DeployGitHub({ comments: both }))).ok, true);

  const moved = await run(new DeployGitHub({ prOver: { headSha: 'f'.repeat(40) } }));
  assert.match(moved.reasons[0], /review is for commit aaaaaaa/);
});

test('fails on a branch Sureship does not guard, a missing branch, or a commit not on it', async () => {
  assert.match((await run(new DeployGitHub({ branches: ['main', 'staging'] }), MERGED, { branch: 'staging' })).reasons[0], /staging is not a branch Sureship guards \(main\)/);
  assert.match((await run(new DeployGitHub(), MERGED, { branch: 'staging' })).reasons[0], /there is no branch staging/);
  const twoBranches = JSON.stringify({ version: 1, baseBranches: ['main', 'prod'], reviewers: { keys: KEYS_SETTING } });
  assert.match((await run(new DeployGitHub({ configText: twoBranches }), MERGED, { branch: 'prod' })).reasons[0], /there is no branch prod/);
  assert.match((await run(new DeployGitHub({ configText: twoBranches, branches: ['main', 'prod'] }), MERGED, { branch: 'prod' })).reasons[0], /#7 merged into main, not into prod/);
  assert.match((await run(new DeployGitHub({ onMain: [] }))).reasons[0], /ccccccc is not on main/);
  const notGuardedThen = JSON.stringify({ version: 1, baseBranches: ['develop'], reviewers: { keys: KEYS_SETTING } });
  assert.match((await run(new DeployGitHub({ configs: { [BASE]: notGuardedThen } }))).reasons[0], /main was not a branch Sureship guarded when #7 merged/);
});

test('a merge into a guarded branch other than the default is found among closed pull requests', async () => {
  const prodCfg = JSON.stringify({ version: 1, baseBranches: ['main', 'prod'], reviewers: { keys: KEYS_SETTING } });
  const gh = new DeployGitHub({ configText: prodCfg, branches: ['prod'], pulls: {}, prOver: { baseRef: 'prod' } });
  gh.closed = [{ ...gh.pr }];
  const r = await run(gh, MERGED, { branch: 'prod' });
  assert.equal(r.ok, true, r.reasons.join('; '));
});

test('fails when Sureship is off, now or at the merge, or not set up', async () => {
  const off = JSON.stringify({ version: 1, mode: 'off', reviewers: { keys: KEYS_SETTING } });
  assert.match((await run(new DeployGitHub({ configText: off }))).reasons[0], /Sureship is off/);
  assert.match((await run(new DeployGitHub({ configs: { [BASE]: off } }))).reasons[0], /Sureship was off .* when #7 merged/);
  assert.match((await run(new DeployGitHub({ configText: null }))).reasons[0], /no \.sureship\/config\.json on main/);
  const warn = JSON.stringify({ version: 1, mode: 'warn', reviewers: { keys: KEYS_SETTING } });
  assert.equal((await run(new DeployGitHub({ configText: warn, comments: [] }))).ok, false, 'warn mode does not relax it');
});

test('refuses what is not a commit', async () => {
  for (const bad of [undefined, '', '--all', 'main', 'abc', 'g'.repeat(40)]) {
    const r = await verifyDeploy(new DeployGitHub(), bad, { branch: 'main' });
    assert.equal(r.ok, false);
    assert.match(r.reasons[0], /is not a commit/);
  }
  assert.match((await run(new DeployGitHub(), '1234567')).reasons[0], /has no commit 1234567/);
  assert.match((await run(new DeployGitHub(), MERGED, { branch: true })).reasons[0], /say which branch/);
  assert.match((await run(new DeployGitHub(), MERGED, { branch: '--x' })).reasons[0], /say which branch/);
});

test('labelsAt replays the label history up to the merge', () => {
  const ev = [
    { event: 'labeled', label: 'a', createdAt: '2026-01-01T00:00:00Z' },
    { event: 'labeled', label: 'b', createdAt: '2026-01-02T00:00:00Z' },
    { event: 'unlabeled', label: 'a', createdAt: '2026-01-03T00:00:00Z' },
  ];
  assert.deepEqual([...labelsAt(ev, '2026-01-02T12:00:00Z')].sort(), ['a', 'b']);
  assert.deepEqual([...labelsAt(ev, '2026-01-04T00:00:00Z')], ['b']);
  assert.deepEqual([...labelsAt([], '2026-01-04T00:00:00Z', ['c'])], ['c'], 'with no history, the current labels count');
  assert.deepEqual([...labelsAt([{ event: 'labeled', label: 'c', createdAt: '2026-01-05T00:00:00Z' }], '2026-01-04T00:00:00Z', ['c'])], [], 'a label added after the merge was not on it');
});

test('the REST calls: commit, compare and label events', async () => {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const json = (status, body) => ({ status, ok: status < 300, json: async () => body, text: async () => JSON.stringify(body), statusText: '' });
    if (url.includes('/commits/abc1234')) return json(200, { sha: MERGED, parents: [{ sha: BASE }], commit: { message: 'x (#7)' } });
    if (url.includes('/pulls?state=closed&base=prod') && url.includes('page=1')) return json(200, [{ number: 9, merged_at: null, merge_commit_sha: MERGED }, { number: 8, merged_at: MERGED_AT, merge_commit_sha: MERGED, base: { ref: 'prod' } }]);
    if (url.includes('/commits/nope')) return json(422, { message: 'No commit found' });
    if (url.includes('/compare/release/1...')) return json(200, { status: 'behind' });
    if (url.includes('/compare/main...')) return json(200, { status: 'diverged' });
    if (url.includes('/compare/')) return json(404, { message: 'Not Found' });
    if (url.includes('/issues/7/events')) {
      return json(200, [
        { event: 'labeled', label: { name: 'sureship:skip' }, created_at: '2026-12-15T11:00:00Z' },
        { event: 'commented', created_at: '2026-12-15T11:30:00Z' },
      ]);
    }
    return json(404, {});
  };
  const gh = new GitHub({ token: 't', repo: 'o/r', fetch });
  assert.deepEqual(await gh.getCommit('abc1234'), { sha: MERGED, parents: [BASE], message: 'x (#7)', authorDate: null });
  assert.equal(await gh.getCommit('nope'), null);
  const found = await gh.findMergedPull('prod', MERGED);
  assert.equal(found.pr.number, 8);
  assert.equal(found.pr.mergedAt, MERGED_AT);
  assert.equal(await gh.onBranch('release/1', MERGED), true);
  assert.equal(await gh.onBranch('main', MERGED), false);
  assert.equal(await gh.onBranch('gone', MERGED), null);
  assert.deepEqual(await gh.labelEvents(7), [{ event: 'labeled', label: 'sureship:skip', createdAt: '2026-12-15T11:00:00Z' }]);
  assert.ok(calls.some((u) => u.endsWith('/repos/o/r/compare/release/1...' + MERGED + '?per_page=1')));
});

test('the CLI exits 1 with the reason, and the example deploy step calls it', () => {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  let code = 0;
  let err = '';
  try {
    const env = { ...process.env, GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 'x' };
    delete env.GITHUB_SHA;
    execFileSync(process.execPath, [cli, 'verify-deploy', 'main'], { env, encoding: 'utf8', stdio: 'pipe' });
  } catch (e) {
    code = e.status;
    err = e.stderr;
  }
  assert.equal(code, 1);
  assert.match(err, /do not deploy\n  ✗ "main" is not a commit/);
  // outside a branch run (a tag), the branch must be given
  let tagErr = '';
  try {
    const env = { ...process.env, GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 'x', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v1.0.0' };
    execFileSync(process.execPath, [cli, 'verify-deploy', MERGED], { env, encoding: 'utf8', stdio: 'pipe' });
  } catch (e) {
    tagErr = e.stderr;
  }
  assert.match(tagErr, /say which branch is being deployed/);
  const example = readFileSync(new URL('../examples/deploy.yml', import.meta.url), 'utf8');
  assert.match(example, /sureship(@[\w.]+)? verify-deploy "\$GITHUB_SHA" --branch "\$GITHUB_REF_NAME"/);
  assert.match(example, /contents: read/);
});

test('a merged pull request built from a spec is held to its rows and its plan, against the base before the merge', async () => {
  const { specText, SLUG } = await import('./work-fixture.js');
  const item = `.sureship/work/${SLUG}`;
  const spec = specText('c'.repeat(40));
  const work = (over) => JSON.stringify({ schema: 'sureship/work@1', slug: SLUG, title: 'Cancel', path: 'full', owner: 'Zach', createdAt: 'x', ...over });
  class SpecDeploy extends DeployGitHub {
    async getFile(path, ref) {
      if (path === '.sureship/config.json') return super.getFile(path, ref);
      this.calls.push(`getFile ${path}@${ref}`);
      const at = { [SHA]: { [`${item}/work.json`]: work({ pr: 7 }), [`${item}/spec.md`]: this.headSpec ?? spec }, [BASE]: { [`${item}/work.json`]: work(), [`${item}/spec.md`]: spec } };
      return at[ref]?.[path] ?? null;
    }
    async listTree() {
      return { paths: ['src/orders/state.js', 'src/orders/cancel.js', 'test/orders.test.js'], truncated: false };
    }
  }
  const files = ['src/orders/cancel.js', `${item}/work.json`];
  const plain = await run(new SpecDeploy({ files }));
  assert.ok(plain.reasons.some((r) => /no result for verification rows V1, V2/.test(r)), plain.reasons.join('\n'));
  const answered = [comment(renderComment(signed(verdict({ verification: [{ id: 'V1', result: 'pass' }, { id: 'V2', result: 'pass' }] }))), 'dev', '2026-12-15T11:00:00Z')];
  const ok = await run(new SpecDeploy({ files, comments: answered }));
  assert.equal(ok.ok, true, ok.reasons.join('\n'));
  const changed = new SpecDeploy({ files: [...files, `${item}/spec.md`], comments: answered });
  changed.headSpec = spec.replace('Path: test/', 'Path: test/, src/billing/');
  const r = await run(changed);
  assert.ok(r.reasons.some((x) => /changes the plan it is built from .*needs an approving review from a person/.test(x)), r.reasons.join('\n'));
  assert.ok(changed.calls.includes(`getFile ${item}/spec.md@${BASE}`), 'compared with the base before the merge');
});

test('a merged polish whose screens were dropped fails the deploy check, against the base before the merge', async () => {
  const item = '.sureship/work/cart';
  class PolishDeploy extends DeployGitHub {
    async getFile(path, ref) {
      if (path === '.sureship/config.json') return super.getFile(path, ref);
      this.calls.push(`getFile ${path}@${ref}`);
      if (ref === SHA && path === `${item}/shots.json`) return '{"schema":"sureship/shots@1","shots":[]}';
      if (ref === SHA && path === `${item}/work.json`) return JSON.stringify({ schema: 'sureship/work@1', slug: 'cart', title: 'Cart', path: 'fix', owner: 'Zach', createdAt: 'x', pr: 7 });
      return null;
    }
    async mergeBase(base) {
      this.calls.push(`mergeBase ${base}`);
      return BASE;
    }
  }
  const gh = new PolishDeploy({ prOver: { headRef: 'sureship/cart' }, files: ['src/ui/cart.css'] });
  const r = await run(gh);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => /polish: .*shots\.json records shots, but .*names no screens/.test(x)), r.reasons.join('\n'));
});
