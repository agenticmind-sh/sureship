// M12, review against the spec and the drift check: review prepare adds the spec, the verdict
// answers every verification row, the check fails a spec'd pull request with a row missing or
// failed, and `sureship drift` turns changed paths the spec didn't name, and named paths that
// are gone, into findings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runCheck } from '../src/commands/check.js';
import { runDrift, renderDrift } from '../src/commands/drift.js';
import { withDrift, prepareReview } from '../src/commands/review.js';
import { driftFindings, specOfPull, driftSchema, gateFiles } from '../src/drift.js';
import { renderComment, checkVerdict } from '../src/verdict.js';
import { validate } from '../src/schema.js';
import { FakeGitHub, pr, verdict, comment, signed, SHA, KEYS_SETTING, config as testConfig } from './helpers.js';
import { specText, SLUG } from './work-fixture.js';

const ANCHOR = 'c'.repeat(40);
const ITEM = `.sureship/work/${SLUG}`;
const work = (over = {}) => JSON.stringify({ schema: 'sureship/work@1', slug: SLUG, title: 'Cancel an order', path: 'full', owner: 'Zach', createdAt: '2026-12-15T10:00:00Z', ...over });

/** GitHub with files at the pull request's head and on main. */
class SpecGitHub extends FakeGitHub {
  constructor({ head = {}, base = {}, truncated = false, ...o } = {}) {
    super({ pr: pr({ headRef: `sureship/${SLUG}` }), ...o });
    this.blobs = { [SHA]: head, main: base };
    this.truncated = truncated;
  }
  async getFile(path, ref) {
    if (path === '.sureship/config.json') return super.getFile(path, ref);
    this.calls.push(`getFile ${path}@${ref}`);
    return this.blobs[ref]?.[path] ?? null;
  }
  async listTree(ref) {
    return { paths: Object.keys(this.blobs[ref] ?? {}), truncated: this.truncated };
  }
  // the branch left the base where the base's files are
  async mergeBase(base) {
    return base;
  }
}

/** A spec'd pull request: the work item linked to #7 at its head, the spec on both sides. */
function specced({ files = ['src/orders/cancel.js', 'src/orders/state.js', 'test/orders.test.js', `${ITEM}/work.json`], head = {}, base = {}, comments } = {}) {
  const spec = specText(ANCHOR);
  return new SpecGitHub({
    files,
    comments,
    head: { [`${ITEM}/work.json`]: work({ pr: 7, build: { kind: 'build', branch: `sureship/${SLUG}`, base: 'main', startedAt: 'x', by: 'Zach' } }), [`${ITEM}/spec.md`]: spec, 'src/orders/state.js': 'x', 'src/orders/cancel.js': 'x', 'test/orders.test.js': 'x', ...head },
    base: { [`${ITEM}/work.json`]: work(), [`${ITEM}/spec.md`]: spec, 'src/orders/state.js': 'x', 'test/orders.test.js': 'x', ...base },
  });
}

const rows = (...results) => results.map(([id, result, note]) => ({ id, result, ...(note ? { note } : {}) }));
const reviewed = (over) => [comment(renderComment(signed(verdict(over))))];

test('a pull request touching a path the spec does not name gets a drift finding', async () => {
  const gh = specced({ files: ['src/orders/cancel.js', 'src/billing/charge.js', `${ITEM}/work.json`] });
  const r = await runDrift(gh, 7);
  assert.deepEqual(validate(r, driftSchema), []);
  assert.equal(r.spec.file, `${ITEM}/spec.md`);
  assert.deepEqual(r.findings.map((f) => [f.id, f.severity, f.file, f.title]), [['D1', 'major', 'src/billing/charge.js', "src/billing/charge.js is changed, but the spec doesn't name it"]]);
  assert.match(r.findings[0].fix, /add the path to the task it belongs to in \.sureship\/work\/cancel-order\/spec\.md/);
  assert.match(renderDrift(r), /1 finding against .*spec\.md/);
  // the check fails on it, whatever the review says
  gh.comments = reviewed({ verification: rows(['V1', 'pass'], ['V2', 'pass']) });
  const { result } = await runCheck(gh, 7);
  assert.equal(result.state, 'failure');
  assert.ok(result.problems.includes("drift: src/billing/charge.js is changed, but the spec doesn't name it"));
});

test('a named path that is gone is a drift finding, and a folder on a Path line covers its files', async () => {
  // test/ is named as a folder; src/orders/cancel.js is new but not in the pull request
  const gh = specced({ files: ['src/orders/state.js', 'test/new.test.js'], head: { 'src/orders/cancel.js': undefined } });
  delete gh.blobs[SHA]['src/orders/cancel.js'];
  const r = await runDrift(gh, 7);
  assert.deepEqual(r.findings.map((f) => f.title), ["src/orders/cancel.js is named in the spec, but it isn't in the pull request"]);
  assert.match(r.findings[0].problem, /says it adds src\/orders\/cancel\.js/);
  // a named file that is gone from the code: the spec is out of date
  const stale = specced({ files: ['src/orders/cancel.js'] });
  delete stale.blobs[SHA]['src/orders/state.js'];
  const s = await runDrift(stale, 7);
  assert.match(s.findings.map((f) => f.problem).join('\n'), /names src\/orders\/state\.js, which the pull request's head doesn't have/);
  // but a named file the pull request deletes is the change itself
  const deleted = specced({ files: ['src/orders/cancel.js', 'src/orders/state.js'] });
  delete deleted.blobs[SHA]['src/orders/state.js'];
  assert.deepEqual((await runDrift(deleted, 7)).findings, []);
});

test('no drift and every row answered: the check passes', async () => {
  const gh = specced({ comments: reviewed({ verification: rows(['V1', 'pass'], ['V2', 'pass']) }) });
  const r = await runDrift(gh, 7);
  assert.deepEqual([r.findings, r.problems], [[], []]);
  assert.match(renderDrift(r), /no drift/);
  const { result } = await runCheck(gh, 7);
  assert.equal(result.state, 'success', result.problems.join('\n'));
});

test('a verdict missing a row fails the check, and so does a failed row', async () => {
  const missing = specced({ comments: reviewed({ verification: rows(['V1', 'pass']) }) });
  let { result } = await runCheck(missing, 7);
  assert.equal(result.state, 'failure');
  assert.ok(result.problems.includes(`the review has no result for verification row V2 of ${ITEM}/spec.md`), result.problems.join('\n'));
  const none = specced({ comments: reviewed() });
  ({ result } = await runCheck(none, 7));
  assert.ok(result.problems.includes(`the review has no result for verification rows V1, V2 of ${ITEM}/spec.md`));
  const failed = specced({ comments: reviewed({ decision: 'changes', verification: rows(['V1', 'pass'], ['V2', 'fail', 'two refunds on a double click']) }) });
  ({ result } = await runCheck(failed, 7));
  assert.ok(result.problems.includes('verification row V2 failed: two refunds on a double click'));
});

test('a pull request drops a row of the approved spec only with a person\'s approval, and can\'t change its own path', async () => {
  const fewer = specText(ANCHOR, { Verification: '| Id | What is checked | How |\n|----|-----------------|-----|\n| V1 | A shipped order can\'t be cancelled | test "refuses shipped" |' });
  const gh = specced({ head: { [`${ITEM}/spec.md`]: fewer }, comments: reviewed({ verification: rows(['V1', 'pass']) }) });
  let { result } = await runCheck(gh, 7);
  assert.deepEqual(result.problems, [`the pull request changes the plan it is built from (${ITEM}/spec.md): it needs an approving review from a person on commit aaaaaaa`]);
  gh.reviews = approved;
  gh.perms.ana = 'write';
  ({ result } = await runCheck(gh, 7));
  assert.equal(result.state, 'success', result.problems.join('\n'));
  const moved = specced({ head: { [`${ITEM}/work.json`]: work({ pr: 7, path: 'review-full' }) } });
  moved.blobs[SHA][`${ITEM}/work.json`] = work({ pr: 7, path: 'review-qa' });
  // review-qa has no spec stage at the head, but the branch's base item does: still spec'd
  const s = await specOfPull(moved, moved.pr, moved.files);
  assert.equal(s.slug, SLUG);
  assert.match(s.problems.join('\n'), /moves "cancel-order" from the full path to the review-qa path/);
});

test('a pull request with no spec is checked as before', async () => {
  const gh = new FakeGitHub();
  assert.equal(await specOfPull(gh, gh.pr, gh.files), null);
  const r = await runDrift(gh, 7);
  assert.equal(r.spec, null);
  assert.match(renderDrift(r), /not built from a spec/);
  assert.equal((await runCheck(gh, 7)).result.state, 'success');
  // a work item at the head linked to another pull request is not this one's spec
  const other = specced();
  other.pr = pr({ headRef: 'other' });
  other.blobs[SHA][`${ITEM}/work.json`] = work({ pr: 99 });
  assert.equal(await specOfPull(other, other.pr, other.files), null);
});

test('the verdict answers each row once, says what a failed row found, and never ships one', () => {
  const v = (verification, decision = 'ship') => checkVerdict(verdict({ decision, verification, ...(decision === 'changes' ? {} : {}) }));
  assert.deepEqual(v(rows(['V1', 'pass'], ['V2', 'pass'])), []);
  assert.match(v(rows(['V1', 'pass'], ['V1', 'pass'])).join('\n'), /V1 has more than one result/);
  assert.match(v(rows(['V1', 'fail']), 'changes').join('\n'), /\(V1\) failed: say in "note" what was found/);
  assert.match(v(rows(['V1', 'fail', 'broke'])).join('\n'), /decision is "ship" but verification V1 failed/);
  assert.match(v([{ id: 'X1', result: 'pass' }]).join('\n'), /verification/);
  const body = renderComment(verdict({ verification: rows(['V1', 'pass'], ['V2', 'pass', 'a | b']) }));
  assert.match(body, /### 📋 Verification against the spec/);
  assert.match(body, /\| V2 \| ✅ pass \| a \\\| b \|/);
});

test('review submit carries the drift findings into the verdict and wants every row', () => {
  const drift = { spec: { slug: SLUG, file: `${ITEM}/spec.md`, rows: [{ id: 'V1', cells: [] }, { id: 'V2', cells: [] }], paths: [] }, problems: [], findings: driftFindings({ pr: 7, spec: { slug: SLUG, file: `${ITEM}/spec.md`, paths: [] }, files: ['src/x.js'], headPaths: ['src/x.js'] }) };
  assert.throws(() => withDrift(verdict({ verification: rows(['V1', 'pass']) }), drift), /no result for verification row V2/);
  assert.throws(() => withDrift(verdict({ verification: rows(['V1', 'pass'], ['V2', 'pass'], ['V9', 'pass']) }), drift), /results for V9, which .* doesn't have/);
  const v = withDrift(verdict({ verification: rows(['V1', 'pass'], ['V2', 'pass']) }), drift);
  assert.deepEqual(v.findings.map((f) => [f.severity, f.file]), [['major', 'src/x.js']]);
  assert.match(checkVerdict(v).join('\n'), /decision is "ship" but there are 0 blocker\(s\) and 1 major/);
  // no spec: the verdict is left as it is
  const plain = verdict();
  assert.equal(withDrift(plain, { spec: null, findings: [], problems: [] }), plain);
});

test('review prepare puts the spec and the drift check in the reviewer\'s context', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sureship-drift-'));
  const gh = specced({ files: ['src/orders/cancel.js', 'src/billing/charge.js'] });
  gh.listTree = async (ref) => ({ paths: Object.keys(gh.blobs[ref] ?? {}), truncated: false });
  const lines = [];
  const { context, file } = await prepareReview({ root, config: testConfig(), gh, number: 7, log: (l) => lines.push(l) });
  assert.equal(context.spec.file, `${ITEM}/spec.md`);
  assert.deepEqual(context.spec.rows.map((r) => r.id), ['V1', 'V2']);
  assert.deepEqual(context.drift.findings.map((f) => f.file), ['src/billing/charge.js']);
  assert.match(lines[0], /built from .*spec\.md \(2 verification rows, 1 drift finding\)/);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).spec.slug, SLUG);
});

test('the CLI lists `sureship drift` and refuses a pull request that is not a number', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const env = { ...process.env, GITHUB_TOKEN: '', GH_TOKEN: '' };
  const run = (args) => spawnSync(process.execPath, [bin, ...args], { cwd: tmpdir(), encoding: 'utf8', env });
  assert.match(run(['--help']).stdout, /sureship drift <pr> \[--json\]/);
  const bad = run(['drift', 'seven']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /pull request|number/i);
});

const approved = [{ login: 'ana', state: 'APPROVED', commitId: SHA, userType: 'User' }];
const passing = () => reviewed({ verification: rows(['V1', 'pass'], ['V2', 'pass']) });

test('a pull request that changes its own spec needs a person: paths and rows are the approved plan', async () => {
  // widen a task's Path: line to cover a new file, and change it
  const wider = specText(ANCHOR).replace('Path: test/', 'Path: test/, src/billing/charge.js');
  const gh = specced({ files: ['src/orders/cancel.js', 'src/billing/charge.js', `${ITEM}/spec.md`], head: { [`${ITEM}/spec.md`]: wider, 'src/billing/charge.js': 'x' }, comments: passing() });
  const r = await runDrift(gh, 7);
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.signoff, [`the pull request changes the plan it is built from (${ITEM}/spec.md)`]);
  assert.match(renderDrift(r), /A person must approve: the pull request changes the plan/);
  let { result } = await runCheck(gh, 7);
  assert.equal(result.state, 'failure');
  assert.ok(result.problems.some((p) => /changes the plan it is built from .*needs an approving review from a person on commit aaaaaaa/.test(p)), result.problems.join('\n'));
  // a teammate's approval on the head commit is the approval of the new plan
  gh.reviews = approved;
  ({ result } = await runCheck(gh, 7));
  assert.equal(result.state, 'failure', 'someone who can\'t write to the repo doesn\'t approve the plan');
  gh.perms.ana = 'write';
  ({ result } = await runCheck(gh, 7));
  assert.equal(result.state, 'success', result.problems.join('\n'));
  // the author's own approval doesn't count
  gh.reviews = [{ ...approved[0], login: 'dev' }];
  assert.equal((await runCheck(gh, 7)).result.state, 'failure');
  // a row weakened at the head is a spec change too
  const weak = specced({ head: { [`${ITEM}/spec.md`]: specText(ANCHOR).replace('One refund per cancel', 'The file exists') }, comments: passing() });
  assert.equal((await runCheck(weak, 7)).result.state, 'failure');
});

test('a spec\'d work item stays spec\'d whatever the pull request says about it', async () => {
  // from another branch, relink the item to this pull request and move it off the spec path
  const moved = specced({ comments: passing() });
  moved.pr = pr({ headRef: 'feature' });
  moved.blobs[SHA][`${ITEM}/work.json`] = work({ pr: 7, path: 'review-only' });
  let { result } = await runCheck(moved, 7);
  assert.ok(result.problems.some((p) => /moves "cancel-order" from the full path to the review-only path/.test(p)), result.problems.join('\n'));
  // from another branch, delete the approved spec and the work item
  const gone = specced({ files: ['src/x.js', `${ITEM}/work.json`, `${ITEM}/spec.md`], comments: [comment(renderComment(signed()))] });
  gone.pr = pr({ headRef: 'feature' });
  delete gone.blobs[SHA][`${ITEM}/work.json`];
  delete gone.blobs[SHA][`${ITEM}/spec.md`];
  ({ result } = await runCheck(gone, 7));
  assert.ok(result.problems.some((p) => /changes \.sureship\/work\/cancel-order, the record of a work item built from a spec, outside its build's pull request: it needs an approving review/.test(p)), result.problems.join('\n'));
  gone.reviews = approved;
  gone.perms.ana = 'write';
  assert.equal((await runCheck(gone, 7)).result.state, 'success');
  // on its own branch, deleting the work item is refused
  const own = specced({ comments: passing() });
  delete own.blobs[SHA][`${ITEM}/work.json`];
  ({ result } = await runCheck(own, 7));
  assert.ok(result.problems.includes(`spec: the pull request deletes ${ITEM}/work.json, so "cancel-order" has no work item at its head`), result.problems.join('\n'));
});

test('a partial file list fails a spec\'d pull request; a partial tree is only a note', async () => {
  const many = specced({ comments: passing() });
  many.pr = pr({ headRef: `sureship/${SLUG}`, changedFiles: 3001 });
  let { result } = await runCheck(many, 7);
  assert.ok(result.problems.some((p) => /GitHub listed only 4 of the 3001 files/.test(p)), result.problems.join('\n'));
  const big = specced({ comments: passing() });
  big.truncated = true;
  ({ result } = await runCheck(big, 7));
  assert.equal(result.state, 'success', result.problems.join('\n'));
  assert.ok(result.notes.some((n) => /didn't look for named paths that are gone/.test(n)));
});

test('odd work items and broken specs are problems, never a crash', async () => {
  for (const path of ['constructor', '__proto__', 'toString', 7]) {
    const gh = specced();
    gh.blobs.main[`${ITEM}/work.json`] = work({ path });
    gh.blobs[SHA][`${ITEM}/work.json`] = work({ path });
    assert.equal(await specOfPull(gh, gh.pr, gh.files), null);
  }
  const broken = specText(ANCHOR).replace('cancelled | test "refuses shipped" |\n', 'cancelled | test "refuses shipped" |\n\n');
  const gh = specced({ head: { [`${ITEM}/spec.md`]: broken } });
  const s = await specOfPull(gh, gh.pr, gh.files);
  assert.match(s.problems.join('\n'), /spec\.md: Verification: the table is broken/);
});

test('only the work item\'s own records are left out of the drift check', async () => {
  const gh = specced({ files: ['src/orders/cancel.js', `${ITEM}/payload.js`, `${ITEM}/notes.md`] });
  gh.blobs[SHA][`${ITEM}/payload.js`] = 'x';
  assert.deepEqual((await runDrift(gh, 7)).findings.map((f) => f.file), [`${ITEM}/payload.js`]);
});

test('review submit keeps drift findings major and won\'t ship a spec it can\'t check', () => {
  const spec = { slug: SLUG, file: `${ITEM}/spec.md`, rows: [{ id: 'V1', cells: [] }], paths: [] };
  const findings = driftFindings({ pr: 7, spec, files: ['src/x.js'], headPaths: ['src/x.js'] });
  const soft = verdict({ verification: rows(['V1', 'pass']), findings: [{ ...findings[0], severity: 'minor' }] });
  const v = withDrift(soft, { spec, findings, problems: [] });
  assert.deepEqual(v.findings.map((f) => f.severity), ['major']);
  assert.match(checkVerdict(v).join('\n'), /decision is "ship"/);
  assert.throws(() => withDrift(verdict(), { spec: null, findings: [], problems: ['couldn\'t read the spec this pull request is built from: boom'] }), /can't be checked: couldn't read the spec/);
  const changes = verdict({ decision: 'changes', findings: [{ ...findings[0] }] });
  assert.equal(withDrift(changes, { spec: null, findings: [], problems: ['x'] }), changes);
});

test('the file-list guard counts GitHub\'s entries, not names padded by renames', async () => {
  const gh = specced({ comments: passing() });
  const names = ['src/orders/cancel.js', ...Array.from({ length: 3599 }, (_, i) => `test/t${i}.js`)];
  gh.files = Object.defineProperty(names, 'listed', { value: 3000 });
  gh.pr = pr({ headRef: `sureship/${SLUG}`, changedFiles: 3500 });
  const { result } = await runCheck(gh, 7);
  assert.ok(result.problems.some((p) => /GitHub listed only 3000 of the 3500 files/.test(p)), result.problems.join('\n'));
});

test('the head is compared with where the branch left the base, and a plan that moved on there is noticed', async () => {
  const gh = specced({ comments: passing() });
  gh.blobs.left = { ...gh.blobs.main };
  gh.mergeBase = async () => 'left';
  gh.blobs.main = { ...gh.blobs.main, [`${ITEM}/spec.md`]: specText(ANCHOR).replace('Path: test/', 'Path: test/, src/billing/') };
  const { result } = await runCheck(gh, 7);
  assert.deepEqual(result.problems, [`spec: the plan changed on main after this branch left it (${ITEM}/spec.md): bring main into the branch, so the review reads the current plan`]);
});

test('a fork\'s branch name, or a branch with no build, doesn\'t make a pull request the build\'s own', async () => {
  // a fork's pull request from a branch named like the build, rewriting the concept
  const forked = specced({ files: ['src/orders/cancel.js', `${ITEM}/concept.md`], head: { [`${ITEM}/concept.md`]: 'rewritten' }, base: { [`${ITEM}/concept.md`]: 'confirmed' }, comments: passing() });
  forked.blobs[SHA][`${ITEM}/work.json`] = work({ build: { kind: 'build', branch: `sureship/${SLUG}`, base: 'main', startedAt: 'x', by: 'Zach' } });
  forked.pr = pr({ headRef: `sureship/${SLUG}`, headRepo: 'someone/r' });
  const r = await runDrift(forked, 7);
  assert.equal(r.spec, null);
  assert.deepEqual(r.signoff, [`the pull request changes ${ITEM}, the record of a work item built from a spec, outside its build's pull request`]);
  // a spec pull request on the build's branch name, before any build
  const early = specced({ files: [`${ITEM}/spec.md`] });
  early.blobs[SHA][`${ITEM}/work.json`] = work();
  assert.equal((await runDrift(early, 7)).spec, null);
  // in the build's own pull request, a change to the concept is a change to the plan
  const own = specced({ files: ['src/orders/cancel.js', `${ITEM}/concept.md`], head: { [`${ITEM}/concept.md`]: 'rewritten' }, base: { [`${ITEM}/concept.md`]: 'confirmed' } });
  assert.deepEqual((await runDrift(own, 7)).signoff, [`the pull request changes the plan it is built from (${ITEM}/concept.md)`]);
});

test('a program\'s phases give the paths and rows, and a broken phase list is a problem', async () => {
  const program = (phases) => `# Cancel an order: program\n\n## Anchor commit\n\n${ANCHOR}\n\n## Objective\n\nLet a buyer cancel.\n\n## Phases\n\n${phases}\n\n## Out of scope\n\nNone.\n`;
  const one = specText(ANCHOR, { Tasks: '1. The handler.\n   Path: new src/orders/cancel.js\n   Gate: node --test test/orders.test.js (I1)' });
  const two = specText(ANCHOR, { Tasks: '1. The button.\n   Path: src/ui/\n   Gate: test/ui.test.js (I2)', Verification: '| Id | What is checked | How |\n|----|-----------------|-----|\n| V3 | The button shows | test "button" |' });
  const files = { [`${ITEM}/program.md`]: program('- phases/01-api.md: the handler\n- phases/02-ui.md: the button'), [`${ITEM}/phases/01-api.md`]: one, [`${ITEM}/phases/02-ui.md`]: two, [`${ITEM}/spec.md`]: undefined };
  const gh = specced({ files: ['src/orders/cancel.js', 'src/ui/button.js', 'src/other.js'], head: files, base: files });
  for (const side of [SHA, 'main']) delete gh.blobs[side][`${ITEM}/spec.md`];
  gh.blobs[SHA]['src/ui/button.js'] = 'x';
  // the second phase, after the first merged as #5: checked against its own tasks and rows
  gh.pr = pr({ headRef: `sureship/${SLUG}/02-ui` });
  gh.blobs.main[`${ITEM}/work.json`] = work({ pr: 5, build: { kind: 'build', branch: `sureship/${SLUG}/01-api`, base: 'main', startedAt: 'x', by: 'Zach', phase: 'phases/01-api.md' } });
  gh.blobs[SHA][`${ITEM}/work.json`] = work({ pr: 7, phases: [{ file: 'phases/01-api.md', pr: 5 }], build: { kind: 'build', branch: `sureship/${SLUG}/02-ui`, base: 'main', startedAt: 'x', by: 'Zach', phase: 'phases/02-ui.md' } });
  const r = await runDrift(gh, 7);
  assert.equal(r.spec.file, `${ITEM}/program.md`);
  assert.equal(r.spec.phase, 'phases/02-ui.md');
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.spec.rows.map((x) => x.id), ['V3']);
  // the first phase's file is the first phase's: in the second it is drift, named against the phase file
  assert.deepEqual(r.findings.map((f) => f.file), ['src/orders/cancel.js', 'src/other.js']);
  assert.match(r.findings[0].problem, /No task in \.sureship\/work\/cancel-order\/phases\/02-ui\.md has src\/orders\/cancel\.js/);
  gh.blobs[SHA][`${ITEM}/program.md`] = program('- phases/01-api.md: the handler\n- nonsense');
  assert.match((await runDrift(gh, 7)).problems.join('\n'), /program\.md: Phases: "nonsense" doesn't start with a phase file/);
});

test('a submodule a task names is there when the head\'s tree has it', async () => {
  const f = async (url) => ({ status: 200, ok: true, json: async () => ({ truncated: false, tree: [{ path: 'src/a.js', type: 'blob' }, { path: 'vendor/lib', type: 'commit' }, { path: 'src', type: 'tree' }] }) });
  const { GitHub } = await import('../src/github.js');
  assert.deepEqual((await new GitHub({ repo: 'o/r', fetch: f }).listTree('abc')).paths, ['src/a.js', 'vendor/lib']);
});

test('review submit says what "verification" must be', () => {
  const spec = { slug: SLUG, file: `${ITEM}/spec.md`, rows: [{ id: 'V1', cells: [] }], paths: [] };
  assert.throws(() => withDrift(verdict({ verification: { V1: 'pass' } }), { spec, findings: [], problems: [] }), /"verification" is a list/);
});

test('a fork can\'t link itself to the build, and the first version of a plan needs no teammate', async () => {
  // a fork links the item to its own pull request and edits the item's records
  const fork = specced({ files: ['src/orders/cancel.js', `${ITEM}/work.json`], comments: passing() });
  fork.pr = pr({ headRef: 'whatever', headRepo: 'mallory/r' });
  fork.blobs[SHA][`${ITEM}/work.json`] = work({ pr: 7, owner: 'mallory' });
  let { result } = await runCheck(fork, 7);
  assert.ok(result.problems.some((p) => /changes \.sureship\/work\/cancel-order, the record of a work item built from a spec, outside its build's pull request/.test(p)), result.problems.join('\n'));
  // a pull request that lands the first spec of an item on the base asks nobody
  const first = specced({ files: [`${ITEM}/spec.md`], comments: [comment(renderComment(signed()))] });
  first.pr = pr({ headRef: 'spec-cancel' });
  delete first.blobs.main[`${ITEM}/spec.md`];
  first.blobs[SHA][`${ITEM}/work.json`] = work();
  ({ result } = await runCheck(first, 7));
  assert.equal(result.state, 'success', result.problems.join('\n'));
  // but rewriting the spec the base already has does
  const again = specced({ files: [`${ITEM}/spec.md`], head: { [`${ITEM}/spec.md`]: 'rewritten' }, comments: [comment(renderComment(signed()))] });
  again.pr = pr({ headRef: 'spec-cancel' });
  again.blobs[SHA][`${ITEM}/work.json`] = work();
  assert.equal((await runCheck(again, 7)).result.state, 'failure');
});

test('a repo can turn the plan sign-off off, and a short file list fails any pull request', async () => {
  const wider = specText(ANCHOR).replace('Path: test/', 'Path: test/, src/orders/notice.js');
  const gh = specced({ files: ['src/orders/cancel.js', 'src/orders/notice.js', `${ITEM}/spec.md`], head: { [`${ITEM}/spec.md`]: wider, 'src/orders/notice.js': 'x' }, comments: passing() });
  gh.configText = JSON.stringify({ version: 1, baseBranches: ['main'], reviewers: { keys: KEYS_SETTING }, gates: [{ name: 'test', run: 'npm test' }], review: { planSignoff: false } });
  const off = (await runCheck(gh, 7)).result;
  assert.equal(off.state, 'success', off.problems.join('\n'));
  // a plain pull request whose list GitHub cut short
  const plain = new FakeGitHub({ pr: pr({ changedFiles: 3001 }) });
  plain.files = Object.defineProperty(Array.from({ length: 3000 }, (_, i) => `-pad/${i}.txt`), 'listed', { value: 3000 });
  const { result } = await runCheck(plain, 7);
  assert.ok(result.problems.some((p) => /GitHub listed only 3000 of the 3001 files .*split it up/.test(p)), result.problems.join('\n'));
});

test('the build may change the test files its gates run', async () => {
  const spec = specText(ANCHOR, { Tasks: '1. The cancel handler.\n   Path: src/orders/state.js, new src/orders/cancel.js\n   Gate: node --test test/orders.test.js (I1)\n2. The refund.\n   Path: src/orders/refund.js\n   Gate: `test/refunds.test.js` and npm run lint (I2)' });
  const gh = specced({ files: ['src/orders/cancel.js', 'src/orders/state.js', 'src/orders/refund.js', 'test/orders.test.js', 'test/refunds.test.js', 'test/other.test.js'], head: { [`${ITEM}/spec.md`]: spec, 'src/orders/refund.js': 'x' }, base: { [`${ITEM}/spec.md`]: spec, 'src/orders/refund.js': 'x' } });
  const r = await runDrift(gh, 7);
  assert.deepEqual(r.spec.gateFiles, ['test/orders.test.js', 'test/refunds.test.js']);
  assert.deepEqual(r.findings.map((f) => f.file), ['test/other.test.js']);
  assert.deepEqual(gateFiles('npm test'), []);
  assert.deepEqual(gateFiles('go test ./... and ../x.js, .git/hooks/a.sh'), []);
});

test('a plain pull request never looks up the merge base, so a GitHub error there can\'t fail it', async () => {
  const gh = new FakeGitHub();
  gh.mergeBase = async () => { throw new Error('GitHub 500'); };
  assert.equal((await runCheck(gh, 7)).result.state, 'success');
  assert.throws(() => withDrift(verdict({ verification: [null] }), { spec: { slug: SLUG, file: 'x', rows: [], paths: [] }, findings: [], problems: [] }), /each entry of "verification"/);
});

test('an approval from someone who can\'t write says why it doesn\'t count', async () => {
  const gh = specced({ head: { [`${ITEM}/spec.md`]: specText(ANCHOR).replace('Path: test/', 'Path: test/, src/x.js') }, comments: passing() });
  gh.reviews = approved;
  gh.permission = async () => { throw new Error('403'); };
  const { result } = await runCheck(gh, 7);
  assert.ok(result.problems.some((p) => /an approval from ana doesn't count: only someone who can write to the repo signs off, and their access couldn't be checked/.test(p)), result.problems.join('\n'));
});

test('sureship merge refuses a spec\'d pull request with drift', async () => {
  const { runMerge } = await import('../src/commands/merge.js');
  const gh = specced({ files: ['src/orders/cancel.js', 'src/billing/charge.js'], comments: passing() });
  gh.checks = [{ name: 'ci / test', kind: 'check', state: 'success' }, { name: 'sureship/verdict', kind: 'status', state: 'success' }];
  const r = await runMerge(gh, 7, {}).catch((e) => ({ error: e.message }));
  assert.equal(gh.merges.length, 0);
  assert.match(JSON.stringify(r), /drift: src\/billing\/charge\.js is changed/);
});

test('a gate\'s scripts and manifests aren\'t tests, so changing them is drift', () => {
  assert.deepEqual(gateFiles('node scripts/check-migrations.js && npm test (package.json) (I1)'), []);
  assert.deepEqual(gateFiles('node --test src/orders/cancel.test.js, pytest tests/api.py test_refund.py spec/a_spec.rb'), ['src/orders/cancel.test.js', 'tests/api.py', 'test_refund.py', 'spec/a_spec.rb']);
});

const PROGRAM_TEXT = (phases) => `# Cancel an order: program\n\n## Anchor commit\n\n${ANCHOR}\n\n## Objective\n\nLet a buyer cancel.\n\n## Phases\n\n${phases}\n\n## Out of scope\n\nNone.\n`;

/** A spec'd item planned as a program of two phases, on both sides. */
function programmed({ second = specText(ANCHOR, { Tasks: '1. The button.\n   Path: src/ui/\n   Gate: test/ui.test.js (I2)', Verification: '| Id | What is checked | How |\n|----|-----------------|-----|\n| V3 | The button shows | test "button" |' }), files = ['src/orders/cancel.js'] } = {}) {
  const plan = { [`${ITEM}/program.md`]: PROGRAM_TEXT('- phases/01-api.md: the handler\n- phases/02-ui.md: the button'), [`${ITEM}/phases/01-api.md`]: specText(ANCHOR, { Tasks: '1. The handler.\n   Path: new src/orders/cancel.js\n   Gate: node --test test/orders.test.js (I1)' }), [`${ITEM}/phases/02-ui.md`]: second };
  const gh = specced({ files, head: plan, base: plan });
  for (const side of [SHA, 'main']) delete gh.blobs[side][`${ITEM}/spec.md`];
  // the build of its first phase
  gh.pr = pr({ headRef: `sureship/${SLUG}/01-api` });
  gh.blobs[SHA][`${ITEM}/work.json`] = work({ pr: 7, build: { kind: 'build', branch: `sureship/${SLUG}/01-api`, base: 'main', startedAt: 'x', by: 'Zach', phase: 'phases/01-api.md' } });
  return gh;
}

test('a program whose phases reuse a row id is a spec problem, so one answer can\'t cover two checks', async () => {
  const gh = programmed({ second: specText(ANCHOR, { Tasks: '1. The button.\n   Path: src/ui/\n   Gate: test/ui.test.js (I2)' }) });
  const r = await runDrift(gh, 7);
  assert.deepEqual(r.spec.rows.map((x) => x.id), ['V1', 'V2']);
  assert.deepEqual(r.problems, [`${ITEM}/phases/02-ui.md: verification row V1 is already in an earlier phase: number the rows across the whole program`, `${ITEM}/phases/02-ui.md: verification row V2 is already in an earlier phase: number the rows across the whole program`]);
});

test('once an item has a plan, a new file beside it is a change of course, in its build or outside it', async () => {
  // outside the build: a plain pull request adds spec.md beside the approved program
  const plain = programmed({ files: [`${ITEM}/spec.md`] });
  plain.pr = pr({ headRef: 'feature/x' });
  plain.blobs[SHA][`${ITEM}/spec.md`] = specText(ANCHOR, { Tasks: '1. Anything.\n   Path: src/\n   Gate: test/a.test.js (I1)' });
  plain.blobs[SHA][`${ITEM}/work.json`] = work();
  const p = await runDrift(plain, 7);
  assert.equal(p.spec, null);
  assert.deepEqual(p.signoff, [`the pull request changes ${ITEM}, the record of a work item built from a spec, outside its build's pull request`]);
  // but a first spec for an item with no plan yet asks nobody
  const first = specced({ files: [`${ITEM}/spec.md`] });
  first.pr = pr({ headRef: 'feature/x' });
  first.blobs[SHA][`${ITEM}/work.json`] = work();
  delete first.blobs.main[`${ITEM}/spec.md`];
  assert.deepEqual((await runDrift(first, 7)).signoff, []);
  // in the build: a phase the program lists but the base was missing
  const own = programmed();
  delete own.blobs.main[`${ITEM}/phases/02-ui.md`];
  assert.deepEqual((await runDrift(own, 7)).signoff, [`the pull request changes the plan it is built from (${ITEM}/phases/02-ui.md)`]);
  // and spec.md beside the program at the head
  const both = programmed();
  both.blobs[SHA][`${ITEM}/spec.md`] = specText(ANCHOR);
  const b = await runDrift(both, 7);
  assert.ok(b.problems.includes(`${ITEM} has both spec.md and program.md: keep one`), b.problems.join('\n'));
  assert.equal(b.signoff.length, 1);
});

test('landing a first spec records its pass in work.json, which asks nobody; any other work.json change does', async () => {
  const land = (headWork) => {
    const gh = specced({ files: [`${ITEM}/spec.md`, `${ITEM}/work.json`] });
    gh.pr = pr({ headRef: 'feature/spec' });
    delete gh.blobs.main[`${ITEM}/spec.md`];
    gh.blobs.main[`${ITEM}/work.json`] = work({ passed: { idea: { file: `${ITEM}/concept.md`, digest: 'a', at: 'x', by: null } } });
    gh.blobs[SHA][`${ITEM}/work.json`] = headWork;
    return gh;
  };
  const idea = { file: `${ITEM}/concept.md`, digest: 'a', at: 'x', by: null };
  const spec = { file: `${ITEM}/spec.md`, digest: 'b', at: 'y', by: null };
  assert.deepEqual((await runDrift(land(work({ passed: { idea, spec } })), 7)).signoff, []);
  const outside = [`the pull request changes ${ITEM}, the record of a work item built from a spec, outside its build's pull request`];
  // a changed earlier receipt, or another field, is a change to the record
  assert.deepEqual((await runDrift(land(work({ passed: { idea: { ...idea, digest: 'z' }, spec } })), 7)).signoff, outside);
  assert.deepEqual((await runDrift(land(work({ path: 'review-only', passed: { idea, spec } })), 7)).signoff, outside);
});

test('a spec that uses a row id twice gets its own message, not the phases\' one', async () => {
  const twice = specText(ANCHOR, { Verification: '| Id | What is checked | How |\n|----|-----------------|-----|\n| V1 | a | b |\n| V1 | c | d |' });
  const gh = specced({ head: { [`${ITEM}/spec.md`]: twice }, base: { [`${ITEM}/spec.md`]: twice } });
  assert.doesNotMatch((await runDrift(gh, 7)).problems.join('\n'), /earlier phase/);
  assert.deepEqual(gateFiles('mvn test src/main/FooTest.java Tests/a.cs'), ['src/main/FooTest.java', 'Tests/a.cs']);
});
