import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runClaimsCheck, actionsPull, renderClaimsCheck } from '../src/commands/claims.js';
import { claimKey, compareClaims, specSlugsIn, claimsSchema } from '../src/claims.js';
import { runWorkNew } from '../src/commands/work.js';
import { validate } from '../src/schema.js';
import { config as testConfig, REPO } from './helpers.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const SLUG = 'cancel-order';
// tests run without the GitHub Actions environment the CI run itself has
const check = (root, o) => runClaimsCheck(root, { env: {}, ...o });

function spec(claims, title = 'Cancel an order') {
  return `# ${title}: spec\n\n## Objective\n\nX.\n\n## Claims\n\n${claims}\n`;
}

function ready(claims = '- Migration: 0042\n- Port: 8080\n- Flag: cancel_orders\n- File: src/orders/state.js') {
  const root = mkdtempSync(join(tmpdir(), 'sureship-claims-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  mkdirSync(join(root, '.sureship'), { recursive: true });
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify({ version: 1, baseBranches: ['main'] }));
  runWorkNew(root, testConfig(), { slug: SLUG, path: 'full', title: 'Cancel an order', log: () => {} });
  if (claims != null) writeFileSync(join(root, `.sureship/work/${SLUG}/spec.md`), spec(claims));
  return root;
}

/** Open pull requests, each with its changed files and the files at its head. */
class FakeGitHub {
  constructor(pulls = [], { me = 'sureship-bot', comments = {}, base = {}, fail = {} } = {}) {
    this.pulls = pulls;
    this.base = base; // path -> text on main
    this.fail = fail;
    this.login = me;
    this.comments = comments;
    this.created = [];
    this.updated = [];
    this.reads = [];
  }
  async repoInfo() {
    return { default_branch: 'main' };
  }
  async listTree(ref) {
    if (this.fail.tree) throw new Error('GitHub GET tree failed (500)');
    return { paths: ref === 'main' ? Object.keys(this.base) : [], truncated: false };
  }
  async listOpenPulls() {
    return this.pulls.map(({ number, title, author, url, headSha, headRef, headRepo }) => ({ number, title, author, url, headSha, headRef, headRepo }));
  }
  async listFiles(n) {
    if (this.fail[n]) throw new Error('GitHub GET files failed (403): rate limit');
    return this.pulls.find((p) => p.number === n).files;
  }
  async getFile(path, ref) {
    this.reads.push(`${path}@${ref}`);
    if (ref === 'main') return this.base[path] ?? null;
    const p = this.pulls.find((x) => x.headSha === ref);
    return p?.blobs[path] ?? null;
  }
  async me() {
    if (this.login === null) throw new Error('GitHub GET /user failed (403)');
    return { login: this.login };
  }
  async listComments(n) {
    return this.comments[n] ?? [];
  }
  async createComment(n, body) {
    this.created.push({ n, body });
  }
  async updateComment(id, body) {
    this.updated.push({ id, body });
  }
}

const other = (number, slug, claims, { kind = 'spec' } = {}) => {
  const folder = `.sureship/work/${slug}`;
  const blobs = kind === 'spec' ? { [`${folder}/spec.md`]: spec(claims, slug) } : {
    [`${folder}/program.md`]: `# P: program\n\n## Phases\n\n- phases/01-a.md: a\n- phases/02-b.md: b\n`,
    [`${folder}/phases/01-a.md`]: spec('None.'),
    [`${folder}/phases/02-b.md`]: spec(claims),
  };
  return { number, headRef: `work/${slug}`, title: `Work ${slug}`, author: `dev${number}`, url: `https://github.com/${REPO}/pull/${number}`, headSha: String(number).repeat(40).slice(0, 40), files: ['src/x.js', ...Object.keys(blobs)], blobs };
};

test('a migration number already claimed on an open pull request is refused', async () => {
  const root = ready();
  const gh = new FakeGitHub([other(12, 'refunds', '- Migration: 42'), other(13, 'quiet', 'None.')]);
  const r = await check(root, { slug: SLUG, gh });
  assert.equal(r.ok, false);
  assert.deepEqual(r.clashes.map((h) => [h.kind, h.value, h.theirs, h.pr, h.author, h.slug]), [['migration', '0042', '42', 12, 'dev12', 'refunds']]);
  assert.deepEqual(r.read, [12, 13]);
  assert.match(renderClaimsCheck(r), /REFUSED\n {2}- migration 0042 is already claimed by #12 "Work refunds" \(@dev12\) for refunds \(as 42\)/);
  assert.deepEqual(validate(r, claimsSchema), []);
});

test('a port and a feature flag are refused too, and a flag ignores case', async () => {
  const root = ready();
  const r = await check(root, { slug: SLUG, gh: new FakeGitHub([other(12, 'a', '- Port: 8080'), other(14, 'b', '- Flag: CANCEL_ORDERS')]) });
  assert.equal(r.ok, false);
  assert.deepEqual(r.clashes.map((h) => `${h.kind} ${h.value} #${h.pr}`), ['port 8080 #12', 'flag cancel_orders #14']);
});

test('a shared file is a warning that names both owners, not a refusal', async () => {
  const root = ready();
  const r = await check(root, { slug: SLUG, gh: new FakeGitHub([other(12, 'refunds', '- File: src/orders/state.js\n- Migration: 0043')]) });
  assert.equal(r.ok, true);
  assert.deepEqual(r.clashes, []);
  assert.deepEqual(r.shared.map((h) => [h.value, h.pr, h.author]), [['src/orders/state.js', 12, 'dev12']]);
  assert.match(renderClaimsCheck(r), /no clash\nShared files \(a warning, not a refusal\):\n {2}- src\/orders\/state\.js is also claimed by #12 "Work refunds" \(@dev12\) for refunds: both owners should agree who changes it first/);
  assert.match(renderClaimsCheck(r), /Compared 4 claims with the specs on main and 1 open pull request\./);
});

test('claims are read from a program and its phases, on either side', async () => {
  const root = ready(null);
  const folder = join(root, `.sureship/work/${SLUG}`);
  mkdirSync(join(folder, 'phases'), { recursive: true });
  writeFileSync(join(folder, 'program.md'), '# P: program\n\n## Phases\n\n- phases/01-api.md: api\n');
  writeFileSync(join(folder, 'phases/01-api.md'), spec('- Port: 9000'));
  const r = await check(root, { slug: SLUG, gh: new FakeGitHub([other(20, 'big', '- Port: 9000', { kind: 'program' })]) });
  assert.deepEqual(r.claims, [{ kind: 'port', value: '9000', file: `.sureship/work/${SLUG}/phases/01-api.md` }]);
  assert.deepEqual(r.clashes.map((h) => `${h.kind} ${h.value} #${h.pr}`), ['port 9000 #20']);
});

test("this work item's own pull request is not a clash with itself, but another item in it is", async () => {
  const root = ready();
  const mine = other(30, SLUG, '- Migration: 0042');
  const both = other(31, 'refunds', '- Migration: 0042');
  mine.files.push(...both.files);
  Object.assign(mine.blobs, both.blobs);
  const r = await check(root, { slug: SLUG, gh: new FakeGitHub([mine]), branch: `work/${SLUG}` });
  assert.deepEqual(r.clashes.map((h) => `${h.slug} #${h.pr}`), ['refunds #30']);
  assert.ok(!r.clashes.some((h) => h.slug === SLUG));
  // someone else's pull request with a work item of the same name is compared, with a note
  const theirs = other(31, SLUG, '- Migration: 0042');
  const t = await check(root, { slug: SLUG, gh: new FakeGitHub([theirs]), branch: 'main', head: 'f'.repeat(40) });
  assert.deepEqual(t.clashes.map((h) => `${h.slug} #${h.pr}`), [`${SLUG} #31`]);
  assert.match(t.notes[0], /#31 also has a work item named cancel-order/);
});

test('only specs a pull request changes count, read at its head commit', async () => {
  const root = ready();
  const p = other(12, 'refunds', '- Migration: 0042');
  p.files = ['src/x.js']; // the pull request changes no spec
  const gh = new FakeGitHub([p]);
  const r = await check(root, { slug: SLUG, gh });
  assert.equal(r.ok, true);
  assert.deepEqual(gh.reads, []);
  assert.deepEqual(specSlugsIn(['.sureship/work/a/spec.md', '.sureship/work/b/phases/01-x.md', '.sureship/work/c/concept.md', '.sureship/work/A/spec.md', 'x/.sureship/work/d/spec.md']), ['a', 'b']);
});

test('the check refuses without a spec, with bad claims, or without GitHub', async () => {
  const none = ready(null);
  assert.match((await check(none, { slug: SLUG, gh: new FakeGitHub() })).problems[0], /has no spec\.md or program\.md/);
  const bad = ready('- Port: 99999');
  const r = await check(bad, { slug: SLUG, gh: new FakeGitHub() });
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /port "99999" is not a port number .*run `sureship spec check cancel-order`/);
  const off = await check(ready(), { slug: SLUG, gh: null, offline: 'no GitHub token' });
  assert.equal(off.ok, false);
  assert.match(off.problems[0], /can't read the open pull requests \(no GitHub token\)/);
  await assert.rejects(runClaimsCheck(ready(), { slug: 'nope', gh: new FakeGitHub() }), /no work item "nope"/);
  // a spec that is a link is not followed
  const link = ready(null);
  writeFileSync(join(link, 'outside.md'), spec('- Port: 1'));
  symlinkSync(join(link, 'outside.md'), join(link, `.sureship/work/${SLUG}/spec.md`));
  const l = await check(link, { slug: SLUG, gh: new FakeGitHub() });
  assert.equal(l.ok, false);
  assert.match(l.problems[0], /is a link/);
});

test('claims on the other side that cannot be read are noted, and the rest compared', async () => {
  const root = ready();
  const r = await check(root, { slug: SLUG, gh: new FakeGitHub([other(12, 'refunds', '- Port: 8080\n- Port: nope')]) });
  assert.deepEqual(r.clashes.map((h) => h.value), ['8080']);
  assert.match(r.notes[0], /#12 \(refunds\): 1 claim line can't be read/);
});

test('--post tells the other pull request once, and updates its own comment after', async () => {
  const root = ready();
  const gh = new FakeGitHub([other(12, 'refunds', '- Migration: 0042\n- File: src/orders/state.js')]);
  const r = await check(root, { slug: SLUG, gh, post: true });
  assert.deepEqual(r.posted, [12]);
  assert.equal(gh.created.length, 1);
  assert.match(gh.created[0].body, /^<!-- sureship:claims:cancel-order -->\n\*\*Sureship clash check\.\*\* The work item `cancel-order` \(not in a pull request yet\)/);
  assert.match(gh.created[0].body, /- migration `0042`: this pull request's `refunds` holds it too/);
  assert.match(gh.created[0].body, /- `src\/orders\/state\.js`: both change it/);
  const older = `${gh.created[0].body}\n(an older run)`;
  const comments = { 12: [{ id: 7, body: older, user: { login: 'someone-else' } }, { id: 9, body: older, user: { login: 'sureship-bot' } }] };
  const again = new FakeGitHub(gh.pulls, { comments });
  await check(root, { slug: SLUG, gh: again, post: true });
  assert.deepEqual(again.updated.map((u) => u.id), [9]);
  assert.equal(again.created.length, 0);
  // once the clash is gone, the comment says so
  const gone = new FakeGitHub([other(12, 'refunds', '- Migration: 0099')], { comments });
  const g = await check(root, { slug: SLUG, gh: gone, post: true });
  assert.deepEqual(g.posted, [12]);
  assert.match(gone.updated[0].body, /Resolved: the work item `cancel-order` no longer claims/);
  // a comment that already says the same is left alone
  const same = new FakeGitHub(gh.pulls, { comments: { 12: [{ id: 9, body: gh.created[0].body, user: { login: 'sureship-bot' } }] } });
  assert.deepEqual((await check(root, { slug: SLUG, gh: same, post: true })).posted, []);
  assert.equal(same.updated.length + same.created.length, 0);
  // with the Actions token, /user can't be read: its bot login is used, and nobody else's comment is edited
  const stale = gh.created[0].body.replace('Run `', 'Then run `');
  const botComments = { 12: [{ id: 4, body: stale, user: { login: 'someone-else' } }, { id: 5, body: stale, user: { login: 'github-actions[bot]' } }] };
  const bot = new FakeGitHub(gh.pulls, { me: null, comments: botComments });
  await runClaimsCheck(root, { slug: SLUG, gh: bot, post: true, env: { GITHUB_ACTIONS: 'true' } });
  assert.deepEqual(bot.updated.map((u) => u.id), [5]);
  // anywhere else, an unknown account posts nothing rather than guess
  const unknown = new FakeGitHub(gh.pulls, { me: null, comments: botComments });
  const u = await check(root, { slug: SLUG, gh: unknown, post: true });
  assert.deepEqual(u.posted, []);
  assert.equal(unknown.updated.length + unknown.created.length, 0);
  assert.match(u.notes.join('\n'), /nothing was posted: GitHub didn't say which account/);
  // a refused comment is a note, and the check still reports
  const ro = new FakeGitHub(gh.pulls);
  ro.createComment = async () => {
    throw new Error('GitHub POST comments failed (403): Resource not accessible by integration');
  };
  const r2 = await check(root, { slug: SLUG, gh: ro, post: true });
  assert.equal(r2.ok, false);
  assert.deepEqual(r2.posted, []);
  assert.match(r2.notes.join('\n'), /#12: couldn't post the comment: .*403/);
  assert.deepEqual(validate(r2, claimsSchema), []);
  // without --post, nothing is written
  const quiet = new FakeGitHub(gh.pulls);
  await check(root, { slug: SLUG, gh: quiet });
  assert.equal(quiet.created.length + quiet.updated.length, 0);
});

test('claim keys: migration numbers ignore leading zeros, named migrations and flags ignore case', () => {
  assert.equal(claimKey({ kind: 'migration', value: '0042' }), claimKey({ kind: 'migration', value: '42' }));
  assert.equal(claimKey({ kind: 'migration', value: '0' }), 'migration:0');
  assert.equal(claimKey({ kind: 'migration', value: '20261215_Add' }), claimKey({ kind: 'migration', value: '20261215_add' }));
  assert.notEqual(claimKey({ kind: 'file', value: 'A.js' }), claimKey({ kind: 'file', value: 'a.js' }));
  assert.notEqual(claimKey({ kind: 'port', value: '42' }), claimKey({ kind: 'migration', value: '42' }));
  const { clashes, shared } = compareClaims([{ kind: 'file', value: 'a.js' }], [{ pr: 1, slug: 'x', claims: [{ kind: 'file', value: 'a.js' }] }, { pr: 2, slug: 'y', claims: [{ kind: 'file', value: 'a.js' }] }]);
  assert.equal(clashes.length, 0);
  assert.deepEqual(shared.map((h) => h.pr), [1, 2]);
});

test('claims check through the CLI: help, exit code without GitHub, and JSON', () => {
  const root = ready();
  const env = { ...process.env, GITHUB_TOKEN: '', GH_TOKEN: '', GITHUB_REPOSITORY: REPO, PATH: '/nonexistent' };
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8', env });
  assert.match(run('--help').stdout, /sureship claims check <name> \[--pr <n>\] \[--post\] \[--json\]/);
  const r = run('claims', 'check', SLUG, '--json');
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(validate(out, claimsSchema), []);
  assert.match(out.problems[0], /no GitHub token/);
  assert.equal(run('claims', 'oops', SLUG).status, 1);
});

test('the base branch holds claims too: a later phase of a merged program, or work already merged', async () => {
  const root = ready();
  const base = other(0, 'big', '- Migration: 0042\n- File: src/orders/state.js', { kind: 'program' }).blobs;
  const r = await check(root, { slug: SLUG, gh: new FakeGitHub([], { base }) });
  assert.equal(r.ok, false);
  assert.deepEqual(r.clashes.map((h) => [h.kind, h.value, h.pr, h.where, h.slug]), [['migration', '0042', null, 'main', 'big']]);
  assert.deepEqual(r.shared, [], 'a file on the base branch is in the code, not a claim on it');
  assert.match(renderClaimsCheck(r), /migration 0042 is already claimed by big on main/);
  assert.deepEqual(validate(r, claimsSchema), []);
  // a pull request that changes that spec holds the newer claims, so it is read once, from the pull request
  const p = await check(root, { slug: SLUG, gh: new FakeGitHub([other(40, 'big', '- Migration: 0050')], { base }) });
  assert.equal(p.ok, true);
});

test('a GitHub error is a refusal with the reason, and the JSON stays whole', async () => {
  const root = ready();
  const r = await check(root, { slug: SLUG, gh: new FakeGitHub([other(12, 'a', 'None.'), other(13, 'b', '- Port: 8080')], { fail: { 12: true } }) });
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /#12: can't read its specs: .*rate limit/);
  assert.deepEqual(r.clashes.map((h) => h.pr), [13], 'the rest are still compared');
  assert.deepEqual(validate(r, claimsSchema), []);
  const t = await check(root, { slug: SLUG, gh: new FakeGitHub([], { fail: { tree: true } }) });
  assert.match(t.problems[0], /can't read the specs on main/);
  // --post writes nothing while the check itself has a problem
  const quiet = new FakeGitHub([other(13, 'b', '- Port: 8080')], { fail: { tree: true } });
  assert.deepEqual((await check(root, { slug: SLUG, gh: quiet, post: true })).posted, []);
});

test('text from other pull requests is cleaned before it is printed, and capped in size', async () => {
  const root = ready();
  const p = other(12, 'refunds', '- Migration: 0042');
  p.title = 'Fix\x1b[2J\nsureship claims check x: no clash\u202e';
  p.author = 'ev\u0007il';
  const r = await check(root, { slug: SLUG, gh: new FakeGitHub([p]) });
  const text = renderClaimsCheck(r);
  assert.ok(!/[\u0000-\u001f\u202e]/.test(text.replace(/\n/g, '')), text);
  assert.equal(text.split('\n').filter((l) => /no clash/.test(l)).length, 1, 'the title cannot add a line of its own');
  const big = other(14, 'huge', `- Port: 8080\n${'x'.repeat(600 * 1024)}`);
  const b = await check(root, { slug: SLUG, gh: new FakeGitHub([big]) });
  assert.equal(b.ok, false, 'a spec too large to read hides its claims, so it refuses');
  assert.match(b.problems[0], /#14: can't read its specs: .*larger than 512 KB/);
  const many = other(15, 'many', '- Port: 1', { kind: 'program' });
  many.blobs['.sureship/work/many/program.md'] = `# P: program\n\n## Phases\n\n${Array.from({ length: 60 }, (_, i) => `- phases/${String(i).padStart(2, '0')}-p.md: p`).join('\n')}\n`;
  const gh = new FakeGitHub([many]);
  const m = await check(root, { slug: SLUG, gh });
  assert.ok(gh.reads.length <= 52, `${gh.reads.length} reads`); // spec.md, program.md and 50 phases
  assert.match(m.notes.join('\n'), /#15 \(many\)/);
});

test('a named migration matches on its number, and flags match across - and _', () => {
  assert.equal(claimKey({ kind: 'migration', value: '0042_add_refunds' }), claimKey({ kind: 'migration', value: '42' }));
  assert.equal(claimKey({ kind: 'migration', value: 'V42__add_refunds' }), claimKey({ kind: 'migration', value: 'V42__add_users' }), 'Flyway versions');
  assert.notEqual(claimKey({ kind: 'migration', value: 'V1_1__a' }), claimKey({ kind: 'migration', value: 'V11__a' }));
  assert.notEqual(
    claimKey({ kind: 'migration', value: '2026_12_15_000000_add_refunds' }),
    claimKey({ kind: 'migration', value: '2026_11_01_000000_add_users' }),
    'Laravel timestamps are not one year',
  );
  assert.equal(claimKey({ kind: 'migration', value: '2026_12_15_000000_a' }), claimKey({ kind: 'migration', value: '2026_12_15_000000_b' }));
  assert.notEqual(claimKey({ kind: 'migration', value: 'V1.1__add_refunds' }), claimKey({ kind: 'migration', value: 'V1.2__add_users' }), 'Flyway dotted versions');
  assert.equal(claimKey({ kind: 'migration', value: 'V1.1__a' }), claimKey({ kind: 'migration', value: 'V1_1__b' }));
  assert.equal(claimKey({ kind: 'migration', value: '0042_2_factor_auth' }), claimKey({ kind: 'migration', value: '0042_add_x' }), 'Django names');
  assert.equal(claimKey({ kind: 'migration', value: 'Vacuum_logs' }), 'migration:vacuum_logs');
  assert.equal(claimKey({ kind: 'flag', value: 'cancel-orders' }), claimKey({ kind: 'flag', value: 'Cancel_Orders' }));
});

test('in a GitHub Actions pull request run, the run says which pull request is this one', async () => {
  const root = ready();
  const mine = other(30, SLUG, '- Migration: 0042\n- Port: 8080');
  mine.headSha = 'a'.repeat(40);
  mine.headRef = 'main';
  mine.headRepo = 'me/sureship-fork';
  // a stranger's fork pull request, also from a branch named main, with the same claim
  const stranger = other(31, SLUG, '- Migration: 0042');
  stranger.headRef = 'main';
  stranger.headRepo = 'stranger/sureship-fork';
  const run = { GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/pull/30/merge', GITHUB_HEAD_REF: 'main' };
  const r = await runClaimsCheck(root, { slug: SLUG, gh: new FakeGitHub([mine, stranger]), head: 'b'.repeat(40), branch: null, env: run });
  assert.deepEqual(r.clashes.map((h) => h.pr), [31], 'only the run\'s own pull request is skipped');
  assert.match(r.notes.join('\n'), /#31 also has a work item named cancel-order/);
  const alone = await runClaimsCheck(root, { slug: SLUG, gh: new FakeGitHub([mine]), head: 'b'.repeat(40), branch: 'other', env: { GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/pull/30/merge' } });
  assert.equal(alone.ok, true, JSON.stringify(alone.clashes));
  // the wrong number does not count as ours, whatever the branch
  const wrong = await runClaimsCheck(root, { slug: SLUG, gh: new FakeGitHub([mine]), head: 'b'.repeat(40), branch: null, env: { ...run, GITHUB_REF: 'refs/pull/99/merge' } });
  assert.equal(wrong.ok, false);
  // --pr does the same by hand
  const p = await check(root, { slug: SLUG, gh: new FakeGitHub([mine]), head: 'b'.repeat(40), branch: 'other', pr: 30 });
  assert.equal(p.ok, true);
  assert.deepEqual(actionsPull({}), {});
  assert.deepEqual(actionsPull({ GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/main' }), {});
  assert.deepEqual(actionsPull(run), { number: 30, headRef: 'main' });
  const dir = mkdtempSync(join(tmpdir(), 'ss-event-'));
  writeFileSync(join(dir, 'event.json'), JSON.stringify({ pull_request: { number: 77 } }));
  assert.deepEqual(actionsPull({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_PATH: join(dir, 'event.json') }), { number: 77 });
});

test('a base branch GitHub cannot list in full refuses, rather than pass blind', async () => {
  const root = ready();
  const gh = new FakeGitHub([]);
  gh.listTree = async () => ({ paths: [], truncated: true });
  const r = await check(root, { slug: SLUG, gh });
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /main has too many files for GitHub to list in one call/);
});

test('a folder is not a claim: claim the files in it', async () => {
  const root = ready('- Migration: 0042\n- File: src/orders/');
  const r = await check(root, { slug: SLUG, gh: new FakeGitHub([]) });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /src\/orders\/ is a folder; claim the files in it/);
});

test('outside Actions, a branch name only marks a pull request from this repository as ours', async () => {
  const root = ready();
  const fork = other(32, SLUG, '- Migration: 0042');
  fork.headRef = 'work/cancel-order';
  fork.headRepo = 'stranger/sureship';
  const gh = new FakeGitHub([fork]);
  gh.repoInfo = async () => ({ default_branch: 'main', full_name: 'me/sureship' });
  const r = await check(root, { slug: SLUG, gh, branch: 'work/cancel-order', head: 'c'.repeat(40) });
  assert.deepEqual(r.clashes.map((h) => h.pr), [32]);
  fork.headRepo = 'me/sureship';
  assert.equal((await check(root, { slug: SLUG, gh, branch: 'work/cancel-order', head: 'c'.repeat(40) })).ok, true);
});
