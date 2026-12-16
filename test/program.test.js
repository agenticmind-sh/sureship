// M14, program: each phase of a program is its own pull request, built, reviewed and merged in
// turn; review rounds are capped, then the program stops and asks a person with what keeps
// failing; an exit gate a person signs off stops it until a teammate signs it off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runProgramNext, runProgramBuild, programNextSchema, renderProgramNext } from '../src/commands/program.js';
import { runBuildStart, runBuildOpen } from '../src/commands/build.js';
import { runSpecCheck } from '../src/commands/spec.js';
import { signoffOf, signoffs, signoffTasks, continueLine, roundsOf, failureSummary, phaseState, phaseBranch, phasesAfter } from '../src/program.js';
import { evaluate } from '../src/gate.js';
import { stepHolds, newItem } from '../src/state.js';
import { loadWork, workSchema, itemForWork, withSigners, describeItem } from '../src/work.js';
import { tableInBody, buildResultSchema } from '../src/build.js';
import { renderComment } from '../src/verdict.js';
import { validate } from '../src/schema.js';
import { config as testConfig, signed, verdict, comment, pr as prOf, REPO, SIGNERS } from './helpers.js';
import { buildReady, specText, commitAll, git, ENV, NOW, SLUG } from './work-fixture.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const CONFIG = testConfig();
const ITEM = `.sureship/work/${SLUG}`;
const TABLE = (rows) => `| Id | What is checked | How |\n|----|-----------------|-----|\n${rows}`;

/** A project whose work item is a program of two phases that passed the spec check. */
async function programReady() {
  const { root, anchor } = await buildReady({ spec: false });
  const dir = join(root, ITEM);
  mkdirSync(join(dir, 'phases'), { recursive: true });
  writeFileSync(join(dir, 'program.md'), `# Cancel an order: program\n\n## Anchor commit\n\n${anchor}\n\n## Objective\n\nLet a buyer cancel.\n\n## Phases\n\n- phases/01-api.md: the handler\n- phases/02-refund.md: the refund\n\n## Out of scope\n\nNone.\n`);
  writeFileSync(join(dir, 'phases/01-api.md'), specText(anchor, { Tasks: '1. The cancel handler.\n   Path: src/orders/state.js, new src/orders/cancel.js\n   Gate: node --test test/orders.test.js (I1)', Verification: TABLE('| V1 | A shipped order can\'t be cancelled | test "refuses shipped" |'), Claims: '- Migration: 0042' }));
  writeFileSync(join(dir, 'phases/02-refund.md'), specText(anchor, { Tasks: '1. The refund.\n   Path: new src/orders/refund.js\n   Gate: test/refunds.test.js (I2)\n2. The refund email.\n   Path: new src/orders/email.txt\n   Gate: sign-off: a person reads the refund email (I2)', Verification: TABLE('| V2 | One refund per cancel | test "refunds once" |'), Claims: '- Port: 8080' }));
  const r = runSpecCheck(root, { slug: SLUG, env: ENV, now: NOW });
  if (!r.ok) throw new Error(r.problems.join('; '));
  commitAll(root, 'program');
  return { root, anchor };
}

const show = (root, ref, path) => {
  try {
    return execFileSync('git', ['show', `${ref}:${path}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
};

/** GitHub backed by the test repository itself: pull requests are its branches. */
class RepoGitHub {
  constructor(root) {
    this.root = root;
    this.repo = REPO;
    this.pulls = [];
    this.comments = {};
    this.reviews = {};
    this.perms = { ana: 'write', dev: 'write' };
  }
  head(p) {
    return git(this.root, 'rev-parse', `refs/heads/${p.headRef}`);
  }
  view(p) {
    return { ...p, headSha: p.state === 'open' ? this.head(p) : p.headSha };
  }
  async repoInfo() {
    return { default_branch: 'main', full_name: REPO };
  }
  async listOpenPulls() {
    return this.pulls.filter((p) => p.state === 'open').map((p) => this.view(p));
  }
  async getPR(n) {
    return this.view(this.pulls.find((p) => p.number === n));
  }
  async findOpenPull(branch) {
    const p = this.pulls.find((x) => x.headRef === branch && x.state === 'open');
    return p ? this.view(p) : null;
  }
  async findPulls(branch) {
    return this.pulls.filter((x) => x.headRef === branch).reverse().map((p) => this.view(p));
  }
  async createPull({ title, head, base, body }) {
    const p = prOf({ number: 40 + this.pulls.length, title, body, headRef: head, baseRef: base, author: 'dev', headSha: null, url: `https://github.com/${REPO}/pull/${40 + this.pulls.length}` });
    this.pulls.push(p);
    return this.view(p);
  }
  async updatePullBody(n, body) {
    this.pulls.find((p) => p.number === n).body = body;
  }
  async listFiles(n) {
    const p = this.pulls.find((x) => x.number === n);
    const head = this.view(p).headSha;
    const fork = git(this.root, 'merge-base', p.baseRef, head);
    return git(this.root, 'diff', '--name-only', fork, head).split('\n').filter(Boolean);
  }
  async mergeBase(base, head) {
    return git(this.root, 'merge-base', base, head);
  }
  async changedBetween(base, head) {
    const files = git(this.root, 'diff', '--name-only', `${base}...${head}`).split('\n').filter(Boolean);
    const commits = git(this.root, 'rev-list', '--reverse', `${base}..${head}`).split('\n').filter(Boolean);
    return { status: commits.length ? 'ahead' : 'identical', files, commits };
  }
  async listDir() {
    return null;
  }
  async pullCommits(n) {
    const p = this.pulls.find((x) => x.number === n);
    const head = this.view(p).headSha;
    const fork = git(this.root, 'merge-base', p.baseRef, head);
    return git(this.root, 'rev-list', '--reverse', '--parents', `${fork}..${head}`).split('\n').filter(Boolean).map((l) => {
      const [sha, ...parents] = l.split(' ');
      return { sha, parents };
    });
  }
  async pathCommits(path, ref) {
    return git(this.root, 'rev-list', ref, '--', path).split('\n').filter(Boolean);
  }
  async getFile(path, ref) {
    return show(this.root, ref, path);
  }
  async listTree(ref) {
    return { paths: git(this.root, 'ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean), truncated: false };
  }
  async listComments(n) {
    return this.comments[n] || [];
  }
  async listReviews(n) {
    return this.reviews[n] || [];
  }
  async permission(login) {
    return this.perms[login] || 'none';
  }
  /** A merge on GitHub: the base gets the branch, the pull request is merged. */
  merge(n, { pull = true } = {}) {
    const p = this.pulls.find((x) => x.number === n);
    p.headSha = this.head(p);
    p.state = 'closed';
    p.merged = true;
    if (pull) git(this.root, 'merge', '-q', '--no-ff', '-m', `Merge #${n}`, p.headRef);
  }
  /** A signed verdict on the pull request's head. */
  review(n, over = {}, at) {
    const p = this.pulls.find((x) => x.number === n);
    const v = signed(verdict({ pr: n, headSha: this.head(p), evidence: [], createdAt: at, ...over }));
    (this.comments[n] ||= []).push(comment(renderComment(v), 'reviewer-bot', at, Object.keys(this.comments).length * 100 + (this.comments[n]?.length ?? 0) + 1));
  }
  says(n, login, body, { state = 'COMMENTED', at = '2026-12-15T12:00:00Z', commit } = {}) {
    const p = this.pulls.find((x) => x.number === n);
    (this.reviews[n] ||= []).push({ login, userType: 'User', state, commitId: commit ?? this.head(p), submittedAt: at, body });
  }
}

const push = (root, branch) => git(root, 'update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
const next = (root, gh, o = {}) => runProgramNext(root, { slug: SLUG, gh, config: CONFIG, env: ENV, ...o });
const failing = (title = 'The cancel handler refunds twice') => ({ decision: 'changes', findings: [{ id: 'F1', severity: 'major', title, file: 'src/orders/cancel.js', line: 3, problem: 'It refunds twice.', repro: 'Cancel a paid order twice.', fix: 'Refund once.' }], verification: [{ id: 'V1', result: 'fail', note: 'refunds twice' }] });

test('sign-off gates, the lines that sign them off, and the rounds they count, as pure rules', () => {
  assert.equal(signoffOf('sign-off: the email reads right (I2)'), 'the email reads right (I2)');
  assert.equal(signoffOf('Signoff: a person checks it'), 'a person checks it');
  assert.equal(signoffOf('node --test test/a.test.js (I1)'), null);
  assert.deepEqual(signoffTasks([{ gate: 'test/a.test.js (I1)' }, { gate: 'sign-off: read it (I2)' }]), [{ task: 2, text: 'read it (I2)' }]);
  const pr = { headSha: 'a'.repeat(40), author: 'dev' };
  const review = (o) => ({ login: 'ana', userType: 'User', state: 'APPROVED', commitId: pr.headSha, writer: true, body: 'Sureship-Signoff T2: read the email, it is right', ...o });
  assert.deepEqual([...signoffs([review()], pr).signed], [[2, { by: 'ana', note: 'read the email, it is right' }]]);
  // refusals: an older commit, the author, a bot, someone who can't write, a dismissed review
  for (const [o, why] of [[{ commitId: 'b'.repeat(40) }, /older commit/], [{ login: 'dev' }, /author/], [{ userType: 'Bot' }, /bot/], [{ writer: false }, /can't write/], [{ state: 'DISMISSED' }, /dismissed/]]) {
    const r = signoffs([review(o)], pr);
    assert.equal(r.signed.size, 0);
    assert.match(r.ignored[0], why);
  }
  // the latest line that lifts the round cap, from a teammate only
  const c = continueLine([review({ body: 'Sureship-Continue: one more try', submittedAt: '2026-12-15T11:00:00Z' }), review({ login: 'dev', body: 'Sureship-Continue: me', submittedAt: '2026-12-15T13:00:00Z' })], pr);
  assert.deepEqual([c.line.by, c.line.reason], ['ana', 'one more try']);
  assert.match(c.ignored[0], /author/);
  // rounds: each commit once, and only after the line that lifted the cap
  const v = (sha, decision, at) => ({ verdict: { pr: 7, headSha: sha.repeat(40), decision, createdAt: at, findings: [], summary: 'x'.repeat(12) }, comment: {} });
  const all = [v('1', 'changes', '2026-12-15T10:00:00Z'), v('1', 'changes', '2026-12-15T10:05:00Z'), v('2', 'changes', '2026-12-15T10:10:00Z'), v('3', 'ship', '2026-12-15T12:00:00Z'), { verdict: { pr: 8, headSha: '4'.repeat(40), decision: 'changes', createdAt: '2026-12-15T10:00:00Z' } }];
  assert.deepEqual([roundsOf(all, 7).reviewed.length, roundsOf(all, 7).failed, roundsOf(all, 7).latest.decision], [3, 2, 'ship']);
  assert.equal(roundsOf(all, 7, Date.parse('2026-12-15T11:00:00Z')).failed, 0);
  // reviewing a failed commit again, clean this time, doesn't undo its round
  const again = [...all, v('2', 'ship', '2026-12-15T12:30:00Z')];
  assert.deepEqual([roundsOf(again, 7).failed, roundsOf(again, 7).latest.headSha], [2, '2'.repeat(40)]);
  // a copy of a signed verdict is the same verdict, at the time GitHub first got it
  const signedV = (sha, decision, signedAt, postedAt, sig) => ({ verdict: { pr: 7, headSha: sha.repeat(40), decision, createdAt: signedAt, signature: { value: sig } }, comment: { created_at: postedAt, user: { login: 'eve' } } });
  const copies = [signedV('1', 'changes', '2026-12-15T10:00:00Z', '2026-12-15T10:00:05Z', 'QUFB'), signedV('1', 'changes', '2026-12-15T10:00:00Z', '2026-12-15T10:20:00Z', 'QUFB')];
  assert.equal(roundsOf(copies, 7, Date.parse('2026-12-15T10:10:00Z')).failed, 0);
  // a copy written with the other base64 alphabet is the same signature
  const alt = [signedV('1', 'changes', '2026-12-15T10:00:00Z', '2026-12-15T10:00:05Z', 'ab+/cd=='), signedV('1', 'changes', '2026-12-15T10:00:00Z', '2026-12-15T10:20:00Z', 'ab-_cd==')];
  assert.equal(roundsOf(alt, 7, Date.parse('2026-12-15T10:10:00Z')).failed, 0);
  // an old verdict posted after the count started again doesn't count; one signed late but before it does
  const late = roundsOf([signedV('1', 'changes', '2026-12-15T10:00:00Z', '2026-12-15T12:00:00Z', 'QkJC')], 7, Date.parse('2026-12-15T11:00:00Z'));
  assert.equal(late.failed, 0);
  assert.match(late.ignored[0], /signed before the review round count started again/);
  assert.equal(roundsOf([signedV('1', 'changes', '2026-12-15T07:00:00Z', '2026-12-15T12:00:00Z', 'RUVF')], 7).failed, 1);
  // rounds across the pull requests of one phase
  assert.equal(roundsOf([v('1', 'changes', '2026-12-15T10:00:00Z'), { ...v('2', 'changes', '2026-12-15T10:10:00Z'), verdict: { ...v('2', 'changes', '2026-12-15T10:10:00Z').verdict, pr: 9 } }], [7, 9]).failed, 2);
  // GitHub's time places a verdict, not the reviewer's clock
  const skewed = [signedV('1', 'changes', '2026-12-15T09:00:00Z', '2026-12-15T09:00:10Z', 'Q0ND'), signedV('2', 'ship', '2026-12-15T08:00:00Z', '2026-12-15T08:30:00Z', 'RERE')];
  assert.equal(roundsOf(skewed, 7).latest.headSha, '1'.repeat(40));
  // what keeps failing: a finding raised in two rounds, a row failed in two
  const f = (title, row) => ({ decision: 'changes', summary: `round about ${title}`, findings: [{ severity: 'major', title, file: 'a.js', line: 1 }, { severity: 'nit', title: 'style', file: 'a.js', line: 2 }], verification: [{ id: row, result: 'fail', note: 'no' }] });
  const s = failureSummary([f('Refunds twice', 'V1'), f('refunds twice', 'V1'), f('Other', 'V2')]);
  assert.deepEqual(s.findings, [{ file: 'a.js', title: 'Refunds twice', rounds: 2 }]);
  assert.deepEqual(s.rows.map((r) => [r.id, r.rounds]), [['V1', 2]]);
  assert.equal(s.last, 'round about Other');
  // phases
  const listed = ['phases/01-a.md', 'phases/02-b.md', 'phases/03-c.md'];
  assert.deepEqual(phaseState(listed, {}).next, 'phases/01-a.md');
  const after1 = { pr: 5, build: { phase: 'phases/01-a.md' } };
  assert.deepEqual(phaseState(listed, after1), { done: [], current: 'phases/01-a.md', currentPr: 5, left: ['phases/02-b.md', 'phases/03-c.md'], next: 'phases/02-b.md' });
  assert.deepEqual(phasesAfter({ ...after1, phases: [] }), [{ file: 'phases/01-a.md', pr: 5 }]);
  assert.equal(phaseBranch('cancel-order', 'phases/02-b.md'), 'sureship/cancel-order/02-b');
});

test('the gate fails a phase whose exit gate nobody signed off, and passes it once a teammate does', () => {
  const head = 'a'.repeat(40);
  const facts = (reviews) => ({
    pr: prOf({ headSha: head }),
    verdict: verdict({ verification: [{ id: 'V2', result: 'pass' }] }),
    reviews,
    drift: { spec: { slug: SLUG, file: `${ITEM}/program.md`, phase: 'phases/02-refund.md', rows: [{ id: 'V2', cells: [] }], paths: [], signoffs: [{ task: 2, text: 'a person reads the refund email (I2)' }] }, findings: [], problems: [], signoff: [], notes: [] },
  });
  const cfg = testConfig({ gates: [] });
  const none = evaluate(cfg, facts([]));
  assert.equal(none.state, 'failure');
  assert.match(none.problems.join('\n'), /task T2 of phases\/02-refund\.md in \.sureship\/work\/cancel-order\/program\.md is signed off by a person, not a test \("a person reads the refund email \(I2\)"\): .*"Sureship-Signoff T2: <what they checked>"/);
  const byAuthor = evaluate(cfg, facts([{ login: 'dev', state: 'COMMENTED', commitId: head, writer: true, body: 'Sureship-Signoff T2: fine' }]));
  assert.equal(byAuthor.state, 'failure');
  assert.ok(byAuthor.notes.some((n) => /author/.test(n)));
  const ok = evaluate(cfg, facts([{ login: 'ana', state: 'COMMENTED', commitId: head, writer: true, body: 'Sureship-Signoff T2: read it, it is right' }]));
  assert.equal(ok.state, 'success', ok.problems.join('\n'));
  assert.ok(ok.notes.includes('task T2 signed off by ana: read it, it is right'));
});

test('a program merges once its last phase is merged', () => {
  const item = newItem(SLUG, 'full', 'a'.repeat(40), { pr: 40 });
  item.steps.merge = { status: 'done', sha: item.sha, pr: 40, at: 'x' };
  item.phasesLeft = ['phases/02-refund.md'];
  assert.deepEqual(stepHolds(item, 'merge'), { ok: false, reason: 'merge is not done: the program has 1 phase left to build (phases/02-refund.md)' });
  item.phasesLeft = [];
  assert.equal(stepHolds(item, 'merge').ok, true);
});

test('build start refuses a program, and program build refuses a spec, without GitHub, and a phase already open', async () => {
  const { root } = await programReady();
  const gh = new RepoGitHub(root);
  const plain = await runBuildStart(root, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  assert.match(plain.problems.join('\n'), /program\.md is a program: each phase is built in a pull request of its own, started with `sureship program build cancel-order`/);
  const offline = await runProgramBuild(root, { slug: SLUG, gh: null, offline: 'no token', config: CONFIG, env: ENV, now: NOW });
  assert.deepEqual(offline.problems, ["can't start a phase without GitHub (no token): it checks the phase before is merged"]);
  const spec = await buildReady();
  const one = await runProgramBuild(spec.root, { slug: SLUG, gh: new RepoGitHub(spec.root), config: CONFIG, env: ENV, now: NOW });
  assert.deepEqual(one.problems, ['"cancel-order" has no program.md: a single spec is built with `sureship build start cancel-order`']);
  // the branch sureship/<name> leaves git no room for the phases' branches
  git(root, 'branch', `sureship/${SLUG}`);
  const clash = await runProgramBuild(root, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  assert.match(clash.problems[0], /the branch sureship\/cancel-order exists, so git can't make sureship\/cancel-order\/01-api/);
});

test('a program runs phase by phase: build, open, review, the round cap, sign-off, merge and pull', async () => {
  const { root } = await programReady();
  const gh = new RepoGitHub(root);
  let r = await next(root, gh);
  assert.deepEqual(validate(r, programNextSchema), []);
  assert.deepEqual([r.action, r.person, r.phase, r.command], ['build', false, 'phases/01-api.md', 'sureship program build cancel-order']);
  assert.deepEqual(r.phases.map((p) => p.state), ['todo', 'todo']);

  // phase 1: its own branch and worktree, and a record that names the phase
  const s1 = await runProgramBuild(root, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  assert.equal(s1.ok, true, s1.problems.join('\n'));
  assert.deepEqual(validate(s1, buildResultSchema), []);
  assert.deepEqual([s1.branch, s1.phase, s1.rows], ['sureship/cancel-order/01-api', 'phases/01-api.md', 1]);
  assert.match(s1.worktree, /cancel-order--01-api$/);
  const wt1 = s1.worktree;
  const w1 = loadWork(wt1, SLUG);
  assert.deepEqual(validate(w1, workSchema), []);
  assert.deepEqual([w1.build.phase, w1.build.branch, w1.pr, w1.phases], ['phases/01-api.md', 'sureship/cancel-order/01-api', null, undefined]);
  r = await next(root, gh);
  assert.deepEqual([r.action, r.where, r.phases[0].state], ['open', wt1, 'started']);
  // in the worktree, the program's state isn't kept
  const inside = await next(wt1, gh);
  assert.equal(inside.action, 'refused');
  assert.match(inside.problems[0], /a build's branch: run `sureship program next` in the main checkout/);

  writeFileSync(join(wt1, 'src/orders/cancel.js'), 'export const cancel = () => {};\n');
  commitAll(wt1, 'cancel');
  const o1 = await runBuildOpen(wt1, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  assert.equal(o1.ok, true, o1.problems.join('\n'));
  assert.equal(o1.pr, 40);
  const pr1 = gh.pulls[0];
  assert.equal(pr1.title, 'Cancel an order: 01-api');
  assert.deepEqual(tableInBody(pr1.body).map((x) => x.id), ['V1']);
  assert.match(pr1.body, /built from phase `phases\/01-api\.md` of `\.sureship\/work\/cancel-order\/program\.md`/);
  // the review context names the phase and the tasks a person signs off
  const { prepareReview } = await import('../src/commands/review.js');
  const { context } = await prepareReview({ root, config: CONFIG, gh, number: 40, log: () => {}, env: ENV });
  assert.deepEqual([context.spec.phase, context.spec.rows.map((x) => x.id), context.spec.signoffs], ['phases/01-api.md', ['V1'], []]);
  // the next phase can't start while this one is open
  const early = await runProgramBuild(root, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  assert.match(early.problems[0], /#40 is already open for phases\/01-api\.md/);

  r = await next(root, gh);
  assert.deepEqual([r.action, r.pr, r.command, r.phases[0].state], ['review', 40, 'sureship review prepare 40', 'open']);
  // three rounds that asked for changes, each on a new commit
  for (let i = 1; i <= 3; i++) {
    gh.review(40, failing(), `2026-12-15T1${i}:00:00Z`);
    r = await next(root, gh);
    assert.equal(r.rounds.failed, i, JSON.stringify([r.action, r.notes, r.problems]));
    if (i < 3) assert.equal(r.action, 'fix');
    if (i < 3) {
      writeFileSync(join(wt1, 'src/orders/cancel.js'), `export const cancel = () => ${i};\n`);
      commitAll(wt1, `fix ${i}`);
    }
  }
  assert.deepEqual(validate(r, programNextSchema), []);
  assert.deepEqual([r.action, r.person], ['paused-rounds', true]);
  assert.deepEqual(r.summary.findings, [{ file: 'src/orders/cancel.js', title: 'The cancel handler refunds twice', rounds: 3 }]);
  assert.deepEqual(r.summary.rows.map((x) => [x.id, x.rounds]), [['V1', 3]]);
  assert.match(r.waitsOn, /3 review rounds of #40 asked for changes \(the cap is 3\); still failing: src\/orders\/cancel\.js: The cancel handler refunds twice; row V1\. To go on, a teammate adds "Sureship-Continue: <why>"/);
  assert.match(renderProgramNext(r), /verification row V1 failed in 3 rounds: refunds twice/);
  // the author can't lift the cap; a teammate can
  gh.says(40, 'dev', 'Sureship-Continue: let me try', { at: '2026-12-15T14:00:00Z' });
  assert.equal((await next(root, gh)).action, 'paused-rounds');
  gh.says(40, 'ana', 'Sureship-Continue: the refund rule was unclear, it is fixed now', { at: '2026-12-15T14:10:00Z' });
  writeFileSync(join(wt1, 'src/orders/cancel.js'), 'export const cancel = () => 4;\n');
  commitAll(wt1, 'fix 3');
  r = await next(root, gh);
  assert.deepEqual([r.action, r.rounds.failed, r.rounds.continuedBy], ['review', 0, 'ana']);
  gh.review(40, { verification: [{ id: 'V1', result: 'pass' }] }, '2026-12-15T15:00:00Z');
  r = await next(root, gh);
  assert.deepEqual([r.action, r.command, r.person], ['merge', 'sureship merge 40', false], r.problems.join('\n'));

  // merged on GitHub, not pulled here yet
  gh.merge(40, { pull: false });
  r = await next(root, gh);
  assert.deepEqual([r.action, r.command, r.phases[0].state], ['pull', 'git pull --ff-only origin main', 'merged']);
  const notPulled = await runProgramBuild(root, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  assert.match(notPulled.problems[0], /#40 is already merged for phases\/01-api\.md: pull the base branch into this checkout/);
  git(root, 'merge', '-q', '--no-ff', '-m', 'Merge #40', pr1.headRef);
  // the program's merge stage waits for the last phase
  const ctx = withSigners({ root }, SIGNERS);
  const onMain = itemForWork(root, loadWork(root, SLUG), ctx);
  assert.deepEqual(onMain.phasesLeft, ['phases/02-refund.md']);
  r = await next(root, gh);
  assert.deepEqual([r.action, r.phase, r.phases.map((p) => [p.state, p.pr])], ['build', 'phases/02-refund.md', [['merged', 40], ['todo', null]]]);

  // phase 2 starts from the merged phase 1: the record carries it
  const s2 = await runProgramBuild(root, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  assert.equal(s2.ok, true, s2.problems.join('\n'));
  const wt2 = s2.worktree;
  const w2 = loadWork(wt2, SLUG);
  assert.deepEqual([w2.build.phase, w2.pr, w2.phases], ['phases/02-refund.md', null, [{ file: 'phases/01-api.md', pr: 40 }]]);
  writeFileSync(join(wt2, 'src/orders/refund.js'), 'export const refund = () => {};\n');
  writeFileSync(join(wt2, 'src/orders/email.txt'), 'Your order was cancelled.\n');
  commitAll(wt2, 'refund');
  const o2 = await runBuildOpen(wt2, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  assert.equal(o2.ok, true, o2.problems.join('\n'));
  assert.deepEqual(tableInBody(gh.pulls[1].body).map((x) => x.id), ['V2']);
  gh.review(41, { verification: [{ id: 'V2', result: 'pass' }] }, '2026-12-15T16:00:00Z');
  // the refund email is an exit gate a person signs off
  r = await next(root, gh);
  assert.deepEqual([r.action, r.person], ['paused-signoff', true], r.problems.join('\n'));
  assert.match(r.signoffs[0], /task T2 of phases\/02-refund\.md .*"a person reads the refund email \(I2\)"/);
  gh.says(41, 'dev', 'Sureship-Signoff T2: looks fine');
  assert.equal((await next(root, gh)).action, 'paused-signoff');
  gh.says(41, 'ana', 'Sureship-Signoff T2: read the email, the wording is right');
  r = await next(root, gh);
  assert.deepEqual([r.action, r.command], ['merge', 'sureship merge 41'], r.problems.join('\n'));
  gh.merge(41);
  r = await next(root, gh);
  assert.deepEqual([r.action, r.person, r.phases.map((p) => p.state)], ['done', false, ['merged', 'merged']]);
  assert.deepEqual(itemForWork(root, loadWork(root, SLUG), ctx).phasesLeft, []);
});

test('the drift check holds a phase to its order and to the record of the phases before it', async () => {
  const { root } = await programReady();
  const gh = new RepoGitHub(root);
  const { runDrift } = await import('../src/commands/drift.js');
  const s1 = await runProgramBuild(root, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  const wt = s1.worktree;
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'x\n');
  commitAll(wt, 'cancel');
  await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  let d = await runDrift(gh, 40);
  assert.deepEqual([d.spec.phase, d.problems, d.findings], ['phases/01-api.md', [], []]);
  // the head claims to build the second phase first
  const w = loadWork(wt, SLUG);
  writeFileSync(join(wt, ITEM, 'work.json'), JSON.stringify({ ...w, build: { ...w.build, phase: 'phases/02-refund.md' }, phases: [{ file: 'phases/01-api.md', pr: 39 }] }, null, 2));
  commitAll(wt, 'skip ahead');
  d = await runDrift(gh, 40);
  assert.deepEqual(d.problems, [
    'this pull request builds phases/02-refund.md, but the next phase of the program on the base is phases/01-api.md: phases are built in the order program.md lists them',
    '.sureship/work/cancel-order/work.json lists the phases built before this one differently from the base: a phase\'s pull request can\'t change what earlier phases did',
    'the branch is sureship/cancel-order/01-api, but .sureship/work/cancel-order/work.json says this pull request builds phases/02-refund.md, whose branch is sureship/cancel-order/02-refund',
  ]);
  // a program's pull request with no phase in its record
  writeFileSync(join(wt, ITEM, 'work.json'), JSON.stringify({ ...w, build: { ...w.build, phase: undefined } }, null, 2));
  commitAll(wt, 'no phase');
  d = await runDrift(gh, 40);
  assert.ok(d.problems.includes('"cancel-order" is a program: each phase is built in a pull request of its own, started with `sureship program build cancel-order`'), d.problems.join('\n'));
});

test('program next and build through the CLI: JSON, exit codes, and status', async () => {
  const { root } = await programReady();
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, ...ENV, GITHUB_TOKEN: '', GH_TOKEN: '' } });
  const help = run('--help');
  assert.match(help.stdout, /sureship program next <name> \[--json\]/);
  // without GitHub the program can't be read, and a person has to connect it
  const r = run('program', 'next', SLUG, '--json');
  const out = JSON.parse(r.stdout);
  assert.deepEqual(validate(out, programNextSchema), []);
  assert.deepEqual([out.action, out.person, r.status], ['offline', true, 2]);
  const b = run('program', 'build', SLUG, '--json');
  assert.equal(b.status, 1);
  assert.match(JSON.parse(b.stdout).problems[0], /can't start a phase without GitHub/);
  assert.match(run('program', 'nope', SLUG).stderr, /use `sureship program next\|build <name>`/);
  // status says where the program's build stands
  const ctx = withSigners({ root }, SIGNERS);
  const item = itemForWork(root, loadWork(root, SLUG), ctx);
  assert.match(describeItem(item, loadWork(root, SLUG), ctx).waitsOn, /`sureship program next cancel-order` says the next step/);
  assert.ok(readFileSync(join(root, ITEM, 'program.md'), 'utf8').includes('phases/02-refund.md'));
});

test('the round cap holds after a clean review, in program next and in the merge gate, until a teammate lifts it', async () => {
  const { root } = await programReady();
  const gh = new RepoGitHub(root);
  const { gatherFacts } = await import('../src/github.js');
  const { loadBaseConfig } = await import('../src/commands/check.js');
  const s1 = await runProgramBuild(root, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  const wt = s1.worktree;
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'export const cancel = () => 0;\n');
  commitAll(wt, 'cancel');
  await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  for (let i = 1; i <= 3; i++) {
    gh.review(40, failing(), `2026-12-15T1${i}:00:00Z`);
    writeFileSync(join(wt, 'src/orders/cancel.js'), `export const cancel = () => ${i};\n`);
    commitAll(wt, `fix ${i}`);
  }
  // a clean review of the next commit doesn't lift the cap
  gh.review(40, { verification: [{ id: 'V1', result: 'pass' }] }, '2026-12-15T14:00:00Z');
  let r = await next(root, gh);
  assert.deepEqual([r.action, r.rounds.failed], ['paused-rounds', 3]);
  const gate = async () => {
    const pr = await gh.getPR(40);
    const { config } = await loadBaseConfig(gh, 'main');
    return evaluate(config, await gatherFacts(gh, config, 40, pr), { strict: true });
  };
  let g = await gate();
  assert.equal(g.ok, false);
  assert.ok(g.problems.includes('3 review rounds of #40 asked for changes (the cap is 3): a person looks at what keeps failing, and a teammate who can write to the repo adds "Sureship-Continue: <why>" to a review to go on'), g.problems.join('\n'));
  // closing the pull request and opening another for the phase keeps the count
  Object.assign(gh.pulls[0], { headSha: gh.head(gh.pulls[0]), state: 'closed' });
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'export const cancel = () => 9;\n');
  commitAll(wt, 'amend');
  // the author's own line on the closed pull request, then opening another under a different account
  gh.says(40, 'dev', 'Sureship-Continue: me', { at: '2026-12-15T14:20:00Z', commit: gh.pulls[0].headSha });
  const reopened = await gh.createPull({ title: 't', head: 'sureship/cancel-order/01-api', base: 'main', body: gh.pulls[0].body });
  reopened.author = gh.pulls.at(-1).author = 'ci-bot';
  gh.review(reopened.number, { verification: [{ id: 'V1', result: 'pass' }] }, '2026-12-15T14:30:00Z');
  const pr41 = await next(root, gh);
  assert.deepEqual([pr41.action, pr41.pr, pr41.rounds.failed], ['paused-rounds', 41, 3]);
  const g41 = await (async () => {
    const { config } = await loadBaseConfig(gh, 'main');
    return evaluate(config, await gatherFacts(gh, config, 41, await gh.getPR(41)), { strict: true });
  })();
  assert.equal(g41.ok, false);
  assert.ok(g41.problems.some((p) => /3 review rounds of #40 asked for changes/.test(p)), g41.problems.join('\n'));
  // when the earlier pull requests can't be read, the gate fails closed
  const listComments = gh.listComments.bind(gh);
  gh.listComments = async (n) => {
    if (n === 40) throw new Error('rate limited');
    return listComments(n);
  };
  const { config: cfg } = await loadBaseConfig(gh, 'main');
  const unread = evaluate(cfg, await gatherFacts(gh, cfg, 41, await gh.getPR(41)), { strict: true });
  assert.ok(unread.problems.includes("couldn't read the earlier pull requests of this phase to count its review rounds: rate limited"), unread.problems.join('\n'));
  gh.listComments = listComments;
  gh.reviews[40].pop();
  // back to #40 for the rest
  gh.pulls.pop();
  Object.assign(gh.pulls[0], { state: 'open' });
  // refusals: a bot, someone who can't write, a dismissed review, the author
  gh.perms.eve = 'read';
  gh.says(40, 'ana', 'Sureship-Continue: bot says go', { at: '2026-12-15T15:00:00Z' });
  gh.reviews[40].at(-1).userType = 'Bot';
  gh.says(40, 'eve', 'Sureship-Continue: let me', { at: '2026-12-15T15:01:00Z' });
  gh.says(40, 'ana', 'Sureship-Continue: dismissed', { at: '2026-12-15T15:02:00Z', state: 'DISMISSED' });
  gh.says(40, 'dev', 'Sureship-Continue: mine', { at: '2026-12-15T15:03:00Z' });
  r = await next(root, gh);
  assert.equal(r.action, 'paused-rounds');
  assert.equal(r.notes.filter((n) => /Sureship-Continue doesn't count/.test(n)).length, 4, r.notes.join('\n'));
  assert.equal((await gate()).ok, false);
  // reviewing the capped head again, clean, doesn't lift it either
  gh.review(40, { verification: [{ id: 'V1', result: 'pass' }] }, '2026-12-15T15:05:00Z');
  assert.equal((await next(root, gh)).action, 'paused-rounds');
  assert.equal((await gate()).ok, false);
  // a teammate's line lifts it: the head's clean review then lets it merge
  gh.says(40, 'ana', 'Sureship-Continue: the spec was unclear, fixed', { at: '2026-12-15T15:10:00Z' });
  r = await next(root, gh);
  assert.deepEqual([r.action, r.rounds.failed, r.rounds.continuedBy], ['merge', 0, 'ana'], r.problems.join('\n'));
  g = await gate();
  assert.equal(g.ok, true, g.problems.join('\n'));
  assert.ok(g.notes.includes('the round cap was lifted by ana'));
});

test('program next: plan before the spec check, blocked at the gate, closed without a merge, and a rebuilt phase', async () => {
  // the program's spec check hasn't passed: the plan comes first
  const early = await buildReady({ spec: false });
  mkdirSync(join(early.root, ITEM, 'phases'), { recursive: true });
  writeFileSync(join(early.root, ITEM, 'program.md'), '# p\n\n## Phases\n\n- phases/01-api.md: x\n');
  commitAll(early.root, 'program');
  const plan = await next(early.root, new RepoGitHub(early.root));
  assert.deepEqual([plan.action, plan.person, plan.command], ['plan', true, 'sureship status']);

  const { root } = await programReady();
  const gh = new RepoGitHub(root);
  // an uncommitted edit to program.md doesn't count yet
  writeFileSync(join(root, ITEM, 'program.md'), readFileSync(join(root, ITEM, 'program.md'), 'utf8') + '\nEdited.\n');
  let r = await next(root, gh);
  assert.ok(r.notes.includes('.sureship/work/cancel-order/program.md has changes that aren\'t committed: the committed program counts'));
  git(root, 'checkout', '--', ITEM);
  const s1 = await runProgramBuild(root, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  const wt = s1.worktree;
  // started, not opened: starting again refuses
  const again = await runProgramBuild(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  assert.ok(again.problems.some((p) => /phase phases\/01-api\.md already started on sureship\/cancel-order\/01-api/.test(p)), again.problems.join('\n'));
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'x\n');
  commitAll(wt, 'cancel');
  await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  // the record names #40, which isn't merged
  const open = await runProgramBuild(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  assert.ok(open.problems.some((p) => /phase phases\/01-api\.md is pull request #40, which isn't merged yet/.test(p)), open.problems.join('\n'));
  // a pull request for the phase on a branch that doesn't name it
  git(root, 'branch', 'feature/x', 'sureship/cancel-order/01-api');
  gh.pulls[0].headRef = 'feature/x';
  const { runDrift } = await import('../src/commands/drift.js');
  assert.ok((await runDrift(gh, 40)).problems.includes('the branch is feature/x, but .sureship/work/cancel-order/work.json says this pull request builds phases/01-api.md, whose branch is sureship/cancel-order/01-api'));
  gh.pulls[0].headRef = 'sureship/cancel-order/01-api';
  // a clean review that misses a verification row: the gate blocks it
  gh.review(40, { verification: [] }, '2026-12-15T11:00:00Z');
  r = await next(root, gh);
  assert.deepEqual([r.action, r.person], ['blocked', true]);
  assert.match(r.problems.join('\n'), /V1/);
  // closed without a merge, with the branch still here
  Object.assign(gh.pulls[0], { headSha: gh.head(gh.pulls[0]), state: 'closed' });
  r = await next(root, gh);
  assert.deepEqual([r.action, r.pr, r.where], ['closed', 40, wt]);
  assert.match(r.waitsOn, /reopen it or build the phase again/);
  // a closed head this checkout doesn't have: it can't tell the branch was made again, so it stays closed
  const real = gh.pulls[0].headSha;
  gh.pulls[0].headSha = 'f'.repeat(40);
  r = await next(root, gh);
  assert.equal(r.action, 'closed');
  assert.ok(r.notes.some((n) => /this checkout doesn't have fffffff, the head of #40, .*git fetch origin pull\/40\/head/.test(n)), r.notes.join('\n'));
  gh.pulls[0].headSha = real;
  // the worktree removed, the branch kept
  git(root, 'worktree', 'remove', '--force', wt);
  r = await next(root, gh);
  assert.deepEqual([r.action, r.where], ['closed', null]);
  assert.match(r.waitsOn, /a person decides whether to build the phase again/);
  // the person builds it again: the old pull request's commits aren't on the new branch
  git(root, 'branch', '-D', 'sureship/cancel-order/01-api');
  writeFileSync(join(root, 'NOTES.md'), 'main moved on\n');
  commitAll(root, 'main moves on');
  const rebuilt = await runProgramBuild(root, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  assert.equal(rebuilt.ok, true, rebuilt.problems.join('\n'));
  r = await next(root, gh);
  assert.deepEqual([r.action, r.command], ['open', 'sureship build open cancel-order']);
});

test('the drift check refuses a phase the program doesn\'t list, and one past the last', async () => {
  const { runDrift } = await import('../src/commands/drift.js');
  const { root } = await programReady();
  const gh = new RepoGitHub(root);
  const s1 = await runProgramBuild(root, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  const wt = s1.worktree;
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'x\n');
  commitAll(wt, 'cancel');
  await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  const w = loadWork(wt, SLUG);
  const rec = (o) => {
    writeFileSync(join(wt, ITEM, 'work.json'), JSON.stringify({ ...w, ...o, build: { ...w.build, ...(o.build || {}) } }, null, 2));
    commitAll(wt, 'record');
  };
  rec({ build: { phase: 'phases/09-none.md' } });
  assert.ok((await runDrift(gh, 40)).problems.includes('.sureship/work/cancel-order/work.json says this pull request builds phases/09-none.md, which program.md doesn\'t list'));
  // the base has every phase: the record on main says the last is merged
  git(root, 'checkout', '-q', 'main');
  const base = loadWork(root, SLUG);
  writeFileSync(join(root, ITEM, 'work.json'), JSON.stringify({ ...base, pr: 39, build: { ...w.build, branch: 'sureship/cancel-order/02-refund', phase: 'phases/02-refund.md' }, phases: [{ file: 'phases/01-api.md', pr: 38 }] }, null, 2));
  const bad = validate(JSON.parse(readFileSync(join(root, ITEM, 'work.json'), 'utf8')), workSchema);
  if (bad.length) throw new Error(bad.join('; '));
  commitAll(root, 'every phase merged');
  git(wt, 'merge', '-q', '-X', 'ours', '-m', 'base', 'main');
  rec({ build: { phase: 'phases/02-refund.md' }, phases: [{ file: 'phases/01-api.md', pr: 38 }, { file: 'phases/02-refund.md', pr: 39 }] });
  assert.ok((await runDrift(gh, 40)).problems.includes('this pull request builds phases/02-refund.md, but the base has already built every phase of the program'));
});

test('the drift check refuses a phase on a single spec, and a phase branch for a single spec', async () => {
  const { runDrift } = await import('../src/commands/drift.js');
  const { root, worktree } = await buildReady();
  const gh = new RepoGitHub(root);
  const s = await runBuildStart(root, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  const wt = s.worktree ?? worktree;
  writeFileSync(join(wt, 'src/orders/cancel.js'), 'x\n');
  commitAll(wt, 'cancel');
  await runBuildOpen(wt, { slug: SLUG, gh, config: CONFIG, env: ENV, push });
  const w = loadWork(wt, SLUG);
  writeFileSync(join(wt, ITEM, 'work.json'), JSON.stringify({ ...w, build: { ...w.build, phase: 'phases/01-api.md' } }, null, 2));
  commitAll(wt, 'phase');
  assert.ok((await runDrift(gh, 40)).problems.includes('.sureship/work/cancel-order/work.json says this pull request builds phases/01-api.md, but "cancel-order" has no program.md'));
  writeFileSync(join(wt, ITEM, 'work.json'), JSON.stringify(w, null, 2));
  commitAll(wt, 'no phase');
  git(wt, 'branch', '-m', 'sureship/cancel-order', 'sureship/x/01-api');
  git(root, 'branch', 'sureship/cancel-order/01-api', 'sureship/x/01-api');
  gh.pulls[0].headRef = 'sureship/cancel-order/01-api';
  assert.ok((await runDrift(gh, 40)).problems.includes('the branch is for a phase (01-api), but "cancel-order" is built from one spec.md: its branch is sureship/cancel-order'));
});

test('screen work belongs to its phase: the next phase starts without the screens or the shots', async () => {
  const { root } = await programReady();
  // as if an earlier phase was screen work and merged
  const file = join(root, ITEM, 'work.json');
  const w = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...w, polish: { screens: [{ id: 'cart', where: null }] } }, null, 2) + '\n');
  mkdirSync(join(root, ITEM, 'shots'), { recursive: true });
  writeFileSync(join(root, ITEM, 'shots/cart-before.png'), 'png');
  writeFileSync(join(root, ITEM, 'shots.json'), '{"schema":"sureship/shots@1","shots":[]}\n');
  commitAll(root, 'an earlier phase polished the cart');
  const gh = new RepoGitHub(root);
  const s = await runProgramBuild(root, { slug: SLUG, gh, config: CONFIG, env: ENV, now: NOW });
  assert.equal(s.ok, true, s.problems.join('\n'));
  assert.equal(loadWork(s.worktree, SLUG).polish, undefined);
  assert.equal(git(s.worktree, 'ls-files', '--', `${ITEM}/shots.json`, `${ITEM}/shots`), '');
  assert.equal(git(s.worktree, 'status', '--porcelain'), '', 'the start commit holds the removal');
});
