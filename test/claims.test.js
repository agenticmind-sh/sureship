import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runClaimsCheck, renderClaimsCheck } from '../src/commands/claims.js';
import { claimKey, compareClaims, specSlugsIn, claimsSchema } from '../src/claims.js';
import { runWorkNew } from '../src/commands/work.js';
import { validate } from '../src/schema.js';
import { config as testConfig, REPO } from './helpers.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const SLUG = 'cancel-order';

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
  constructor(pulls = [], { me = 'sureship-bot', comments = {} } = {}) {
    this.pulls = pulls;
    this.login = me;
    this.comments = comments;
    this.created = [];
    this.updated = [];
    this.reads = [];
  }
  async listOpenPulls() {
    return this.pulls.map(({ number, title, author, url, headSha }) => ({ number, title, author, url, headSha }));
  }
  async listFiles(n) {
    return this.pulls.find((p) => p.number === n).files;
  }
  async getFile(path, ref) {
    this.reads.push(`${path}@${ref}`);
    const p = this.pulls.find((x) => x.headSha === ref);
    return p?.blobs[path] ?? null;
  }
  async me() {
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
  return { number, title: `Work ${slug}`, author: `dev${number}`, url: `https://github.com/${REPO}/pull/${number}`, headSha: String(number).repeat(40).slice(0, 40), files: ['src/x.js', ...Object.keys(blobs)], blobs };
};

test('a migration number already claimed on an open pull request is refused', async () => {
  const root = ready();
  const gh = new FakeGitHub([other(12, 'refunds', '- Migration: 42'), other(13, 'quiet', 'None.')]);
  const r = await runClaimsCheck(root, { slug: SLUG, gh });
  assert.equal(r.ok, false);
  assert.deepEqual(r.clashes.map((h) => [h.kind, h.value, h.theirs, h.pr, h.author, h.slug]), [['migration', '0042', '42', 12, 'dev12', 'refunds']]);
  assert.deepEqual(r.read, [12, 13]);
  assert.match(renderClaimsCheck(r), /REFUSED\n {2}- migration 0042 is already claimed by #12 "Work refunds" \(@dev12\) for refunds/);
  assert.deepEqual(validate(r, claimsSchema), []);
});

test('a port and a feature flag are refused too, and a flag ignores case', async () => {
  const root = ready();
  const r = await runClaimsCheck(root, { slug: SLUG, gh: new FakeGitHub([other(12, 'a', '- Port: 8080'), other(14, 'b', '- Flag: CANCEL_ORDERS')]) });
  assert.equal(r.ok, false);
  assert.deepEqual(r.clashes.map((h) => `${h.kind} ${h.value} #${h.pr}`), ['port 8080 #12', 'flag cancel_orders #14']);
});

test('a shared file is a warning that names both owners, not a refusal', async () => {
  const root = ready();
  const r = await runClaimsCheck(root, { slug: SLUG, gh: new FakeGitHub([other(12, 'refunds', '- File: src/orders/state.js\n- Migration: 0043')]) });
  assert.equal(r.ok, true);
  assert.deepEqual(r.clashes, []);
  assert.deepEqual(r.shared.map((h) => [h.value, h.pr, h.author]), [['src/orders/state.js', 12, 'dev12']]);
  assert.match(renderClaimsCheck(r), /no clash\nShared files \(a warning, not a refusal\):\n {2}- src\/orders\/state\.js is also claimed by #12 "Work refunds" \(@dev12\) for refunds: both owners should agree who changes it first/);
});

test('claims are read from a program and its phases, on either side', async () => {
  const root = ready(null);
  const folder = join(root, `.sureship/work/${SLUG}`);
  mkdirSync(join(folder, 'phases'), { recursive: true });
  writeFileSync(join(folder, 'program.md'), '# P: program\n\n## Phases\n\n- phases/01-api.md: api\n');
  writeFileSync(join(folder, 'phases/01-api.md'), spec('- Port: 9000'));
  const r = await runClaimsCheck(root, { slug: SLUG, gh: new FakeGitHub([other(20, 'big', '- Port: 9000', { kind: 'program' })]) });
  assert.deepEqual(r.claims, [{ kind: 'port', value: '9000', file: `.sureship/work/${SLUG}/phases/01-api.md` }]);
  assert.deepEqual(r.clashes.map((h) => `${h.kind} ${h.value} #${h.pr}`), ['port 9000 #20']);
});

test("this work item's own pull request is not a clash with itself, but another item in it is", async () => {
  const root = ready();
  const mine = other(30, SLUG, '- Migration: 0042');
  const both = other(31, 'refunds', '- Migration: 0042');
  mine.files.push(...both.files);
  Object.assign(mine.blobs, both.blobs);
  const r = await runClaimsCheck(root, { slug: SLUG, gh: new FakeGitHub([mine]) });
  assert.deepEqual(r.clashes.map((h) => `${h.slug} #${h.pr}`), ['refunds #30']);
  assert.ok(!r.clashes.some((h) => h.slug === SLUG));
});

test('only specs a pull request changes count, read at its head commit', async () => {
  const root = ready();
  const p = other(12, 'refunds', '- Migration: 0042');
  p.files = ['src/x.js']; // the spec is only on main, not changed here
  const gh = new FakeGitHub([p]);
  const r = await runClaimsCheck(root, { slug: SLUG, gh });
  assert.equal(r.ok, true);
  assert.deepEqual(gh.reads, []);
  assert.deepEqual(specSlugsIn(['.sureship/work/a/spec.md', '.sureship/work/b/phases/01-x.md', '.sureship/work/c/concept.md', '.sureship/work/A/spec.md', 'x/.sureship/work/d/spec.md']), ['a', 'b']);
});

test('the check refuses without a spec, with bad claims, or without GitHub', async () => {
  const none = ready(null);
  assert.match((await runClaimsCheck(none, { slug: SLUG, gh: new FakeGitHub() })).problems[0], /has no spec\.md or program\.md/);
  const bad = ready('- Port: 99999');
  const r = await runClaimsCheck(bad, { slug: SLUG, gh: new FakeGitHub() });
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /port "99999" is not a port number .*run `sureship spec check cancel-order`/);
  const off = await runClaimsCheck(ready(), { slug: SLUG, gh: null, offline: 'no GitHub token' });
  assert.equal(off.ok, false);
  assert.match(off.problems[0], /can't read the open pull requests \(no GitHub token\)/);
  await assert.rejects(runClaimsCheck(ready(), { slug: 'nope', gh: new FakeGitHub() }), /no work item "nope"/);
  // a spec that is a link is not followed
  const link = ready(null);
  writeFileSync(join(link, 'outside.md'), spec('- Port: 1'));
  symlinkSync(join(link, 'outside.md'), join(link, `.sureship/work/${SLUG}/spec.md`));
  const l = await runClaimsCheck(link, { slug: SLUG, gh: new FakeGitHub() });
  assert.equal(l.ok, false);
  assert.match(l.problems[0], /is a link/);
});

test('claims on the other side that cannot be read are noted, and the rest compared', async () => {
  const root = ready();
  const r = await runClaimsCheck(root, { slug: SLUG, gh: new FakeGitHub([other(12, 'refunds', '- Port: 8080\n- Port: nope')]) });
  assert.deepEqual(r.clashes.map((h) => h.value), ['8080']);
  assert.match(r.notes[0], /#12 \(refunds\): 1 claim line can't be read/);
});

test('--post tells the other pull request once, and updates its own comment after', async () => {
  const root = ready();
  const gh = new FakeGitHub([other(12, 'refunds', '- Migration: 0042\n- File: src/orders/state.js')]);
  const r = await runClaimsCheck(root, { slug: SLUG, gh, post: true });
  assert.deepEqual(r.posted, [12]);
  assert.equal(gh.created.length, 1);
  assert.match(gh.created[0].body, /^<!-- sureship:claims:cancel-order -->\n\*\*Sureship clash check\.\*\* The work item `cancel-order` \(not in a pull request yet\)/);
  assert.match(gh.created[0].body, /- migration 0042: this pull request's `refunds` holds it too/);
  assert.match(gh.created[0].body, /- src\/orders\/state\.js: both change it/);
  const again = new FakeGitHub(gh.pulls, { comments: { 12: [{ id: 7, body: gh.created[0].body, user: { login: 'someone-else' } }, { id: 9, body: gh.created[0].body, user: { login: 'sureship-bot' } }] } });
  await runClaimsCheck(root, { slug: SLUG, gh: again, post: true });
  assert.deepEqual(again.updated.map((u) => u.id), [9]);
  assert.equal(again.created.length, 0);
  // without --post, nothing is written
  const quiet = new FakeGitHub(gh.pulls);
  await runClaimsCheck(root, { slug: SLUG, gh: quiet });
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
  assert.match(run('--help').stdout, /sureship claims check <name> \[--post\] \[--json\]/);
  const r = run('claims', 'check', SLUG, '--json');
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(validate(out, claimsSchema), []);
  assert.match(out.problems[0], /no GitHub token/);
  assert.equal(run('claims', 'oops', SLUG).status, 1);
});
